// Code-side checks on model output. The model is never trusted
// on its own: every instruction must be backed by a quote that really is in the
// transcript, names are checked against our medicine list, and the card is built here.
const { normalize } = require("./safety");
const { medicines: KNOWN_MEDICINES } = require("./data/medicines.json");
const copy = require("./copy");

const MAX_SCRIPT_WORDS = 110;
const QUOTE_OVERLAP = 0.8;
const NAME_SIMILARITY = 0.8;
const STRIP_SIMILARITY = 0.75;

// ---- String similarity ---------------------------------------------------------

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/** Normalised Levenshtein similarity in [0, 1]. */
function similarity(a, b) {
  if (!a && !b) return 1;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

const tokens = (text) => normalize(text).split(" ").filter(Boolean);

// ---- Source quotes -----------------------------------------------------------------

/**
 * True if ≥ 80% of the quote's words appear in the transcript (fuzzy per word, so
 * small spelling differences between quote and transcript are tolerated).
 */
function quoteFound(quote, transcript) {
  const q = tokens(quote);
  if (!q.length) return false;
  const t = new Set(tokens(transcript));
  const tList = [...t];
  let hits = 0;
  for (const w of q) {
    if (t.has(w)) hits++;
    else if (w.length >= 4 && tList.some((x) => Math.abs(x.length - w.length) <= 2 && similarity(x, w) >= 0.8)) hits++;
  }
  return hits / q.length >= QUOTE_OVERLAP;
}

// ---- Medicines -----------------------------------------------------------------------

const FREQUENCY = [
  [/\b(od|once|ek baar|ek bar|once daily|once a day)\b/, 1],
  [/\b(bd|bid|twice|do baar|do bar|two times)\b/, 2],
  [/\b(tds|tid|thrice|teen baar|teen bar|three times)\b/, 3],
  [/\b(qid|chaar baar|char baar|four times)\b/, 4],
];

const TIME_WORDS = {
  morning: /(subah|subha|savere|morning|breakfast|nashta|nashte|सुबह|नाश्ते)/,
  afternoon: /(dopahar|dophar|afternoon|lunch|दोपहर)/,
  evening: /(shaam|sham|evening|शाम)/,
  night: /(raat|rat ko|night|dinner|sone se pehle|sote samay|bedtime|\bhs\b|रात|सोने)/,
};

/** Fill times_per_day / when_needed from shorthand in the doctor's own words if the model didn't. */
function normaliseFrequency(med) {
  const q = normalize(med.source_quote);
  if (!Number.isInteger(med.times_per_day) || med.times_per_day < 1) {
    med.times_per_day = null;
    for (const [re, n] of FREQUENCY) {
      if (re.test(q)) { med.times_per_day = n; break; }
    }
  }
  if (/\bsos\b/.test(q)) med.when_needed = true;
  med.when_needed = Boolean(med.when_needed);
  if (!Array.isArray(med.timing)) med.timing = [];
  // A time of day is kept only if the doctor's own words name it
  // ("twice a day" alone must NOT become "morning and evening").
  med.timing = med.timing.filter((t) => TIME_WORDS[t]?.test(q));
  if (!["before", "after"].includes(med.food)) med.food = null;
  if (!Number.isInteger(med.days) || med.days < 1) med.days = null;
  return med;
}

const compact = (s) => normalize(s).replace(/\s+/g, "");
const KNOWN = KNOWN_MEDICINES.map(compact);

/** Best similarity of a name to our known-medicines list (with and without strength numbers). */
function knownNameScore(name) {
  const full = compact(name);
  const bare = compact(String(name).replace(/\d+/g, ""));
  let best = 0;
  for (const k of KNOWN) {
    best = Math.max(best, similarity(full, k), similarity(bare, k.replace(/\d+/g, "")));
  }
  return best;
}

// ---- Dates -------------------------------------------------------------------------------

/** Today's date in India as YYYY-MM-DD, plus N days. */
function istDatePlus(days, now = new Date()) {
  const today = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  today.setHours(12, 0, 0, 0);
  today.setDate(today.getDate() + days);
  const y = today.getFullYear(), m = today.getMonth() + 1, d = today.getDate();
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function shortDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

// ---- Card + script templates ------------------------------------------------------------

const ICON = { morning: "☀️", afternoon: "🌤️", evening: "🌤️", night: "🌙" };
const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ""));

/** Card words in the patient's language (data/ui.json + data/i18n/). */
function cardWords(lang) {
  const c = copy.cardWords(lang);
  return {
    after: c.after, before: c.before, sos: c.sos, unclear: c.unclear,
    days: (n) => fill(c.days, { n }),
    followUp: (date, n, when) => (date && n ? fill(c.followUpDate, { date: shortDate(date), n }) : fill(c.followUpWhen, { when })),
  };
}

function buildCard(ins, lang) {
  const w = cardWords(lang);
  const lines = ins.medicines.map((m) => {
    const icons = [...new Set(m.timing.map((t) => ICON[t]).filter(Boolean))].join("");
    const parts = [`${icons ? icons + " " : ""}${m.name}${m.confidence === "low" ? " " + w.unclear : ""}`];
    // Dose only when the doctor said it (checked against the quote earlier), e.g. "5 ml" for syrups.
    if (m.dose) parts.push(`💧 ${m.dose}`);
    if (m.food) parts.push(w[m.food]);
    if (m.when_needed) parts.push(w.sos + (m.notes ? ` · ${m.notes}` : ""));
    if (m.days) parts.push(w.days(m.days));
    return parts.join(" · ");
  });
  for (const o of ins.other_instructions || []) lines.push(`📝 ${o.text}`);
  const f = ins.follow_up;
  return { lines, follow_up_line: f ? w.followUp(f.date, f.days_from_today, f.when) : null };
}

const TIMING_WORDS = {
  hi: { morning: "subah", afternoon: "dopahar", evening: "shaam", night: "raat" },
  en: { morning: "morning", afternoon: "afternoon", evening: "evening", night: "night" },
};

/** Deterministic script from validated instructions (used when model items were dropped). */
function templateScript(ins, lang) {
  const en = lang === "en";
  const tw = TIMING_WORDS[en ? "en" : "hi"];
  const out = [en ? "The doctor said:" : "Doctor ne bola —"];
  for (const m of ins.medicines) {
    const name = m.confidence === "low" ? (en ? `a medicine I heard as '${m.spoken_as}'` : `ek dawai jiska naam maine '${m.spoken_as}' suna`) : m.name;
    if (m.when_needed) {
      out.push(en ? `${name}, only when needed${m.notes ? ` — ${m.notes}` : ""}.` : `${name}, sirf zaroorat par${m.notes ? ` — ${m.notes}` : ""}.`);
      continue;
    }
    const bits = [name];
    if (m.description) bits.push(m.description);
    if (m.times_per_day) bits.push(en ? `${m.times_per_day} times a day` : `din mein ${m.times_per_day} baar`);
    if (m.timing.length) bits.push(m.timing.map((t) => tw[t] || t).join(en ? " and " : " aur "));
    if (m.food) bits.push(en ? `${m.food} food` : m.food === "after" ? "khaane ke baad" : "khaane se pehle");
    if (m.days) bits.push(en ? `${m.days} days` : `${m.days} din`);
    out.push(bits.join(", ") + ".");
  }
  for (const o of ins.other_instructions || []) out.push(`${o.text.replace(/[.।]\s*$/, "")}.`);
  for (const a of ins.avoid) out.push(en ? `Avoid: ${a.text}.` : `Ye na lijiye: ${a.text}.`);
  for (const ws of ins.warning_signs) out.push(en ? `If ${ws.text}, go back to the doctor right away.` : `Agar ${ws.text}, toh turant wapas aaiye.`);
  if (ins.follow_up) out.push(en ? `Follow-up: ${ins.follow_up.when}.` : `${ins.follow_up.when} dobara dikhana hai.`);
  return out.join(" ");
}

const wordCount = (s) => s.trim().split(/\s+/).filter(Boolean).length;

/** Cut to at most `max` words, at a sentence boundary when possible. */
function truncateWords(text, max) {
  const words = text.trim().split(/\s+/);
  if (words.length <= max) return text.trim();
  const cut = words.slice(0, max).join(" ");
  const lastStop = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("।"), cut.lastIndexOf("?"));
  return lastStop > cut.length * 0.5 ? cut.slice(0, lastStop + 1) : cut + "…";
}

/** Remove a fixed line from the script (normalised match), so it can be re-appended once. */
function stripLine(script, lineText) {
  const sentences = script.split(/(?<=[.?!।])\s+/);
  const target = normalize(lineText);
  return sentences.filter((s) => {
    const n = normalize(s);
    return n && !(n.length >= 10 && target.includes(n));
  }).join(" ").trim();
}

/**
 * Final script: body ≤ 110 words total including the closing lines.
 * Languages with our fixed lines (Hindi, English, and the translated ones): closing lines
 * are enforced from i18n. Others: the model's translated closing is kept; we only cap length.
 */
function finaliseScript(script, ins, lang, closing = "") {
  const hasLow = ins.medicines.some((m) => m.confidence === "low");
  if (copy.lineLang(lang) !== lang) {
    const end = closing ? ` ${closing}` : "";
    let s = truncateWords(script, MAX_SCRIPT_WORDS - wordCount(end)) + end;
    if (hasLow && !ins.medicines.filter((m) => m.confidence === "low").every((m) => s.includes(m.spoken_as))) {
      const low = copy.line("low_confidence", lang);
      s = truncateWords(s, MAX_SCRIPT_WORDS - wordCount(low)) + " " + low;
    }
    return s;
  }
  const L = (k) => copy.line(k, lang);
  const endings = hasLow ? [L("low_confidence"), L("ask_question")] : [L("send_strip"), L("ask_question")];
  let body = script;
  for (const k of ["low_confidence", "send_strip", "ask_question"]) body = stripLine(body, L(k));
  const budget = MAX_SCRIPT_WORDS - wordCount(endings.join(" "));
  return `${truncateWords(body, budget)} ${endings.join(" ")}`.trim();
}

// ---- Consultation -------------------------------------------------------------------------

/**
 * Validate and clean a consultation result from Gemini.
 * @returns {{ result: object, dropped: number }}
 */
function validateConsultation(raw, patientLanguage, { voicedSecs = null } = {}) {
  const transcript = String(raw.transcript || "");
  const plausible = transcriptPlausible(transcript, voicedSecs);
  if (!plausible) console.warn("[validate] transcript longer than the audio could hold; treating as not heard");
  const ins = raw.instructions || {};
  const lang = patientLanguage || raw.explanation?.language || "hi";
  let dropped = 0;
  const keep = (item) => {
    const ok = item && typeof item.source_quote === "string" && quoteFound(item.source_quote, transcript);
    if (!ok) dropped++;
    return ok;
  };

  const medicines = (Array.isArray(ins.medicines) ? ins.medicines : [])
    .filter((m) => m && typeof m.name === "string" && m.name.trim())
    .filter(keep)
    .map((m) => {
      normaliseFrequency(m);
      m.name = m.name.trim();
      // Never let a name get shorter than what the doctor said: "Pan" → "Pan D" when the
      // doctor's own words contain a longer known name that starts with it.
      const nc = compact(m.name);
      const qc = compact(m.source_quote);
      const fuller = KNOWN_MEDICINES
        .filter((k) => { const kc = compact(k); return kc.length > nc.length && kc.startsWith(nc) && qc.includes(kc); })
        .sort((a, b) => b.length - a.length)[0];
      if (fuller) m.name = fuller;
      m.spoken_as = m.spoken_as || m.name;
      // A dose is kept only if the doctor's own words contain it (models like to fill in "1 tablet").
      if (m.dose && !quoteFound(m.dose, m.source_quote)) m.dose = null;
      // Unknown names are never trusted as "high".
      m.confidence = m.confidence === "high" && knownNameScore(m.name) >= NAME_SIMILARITY ? "high" : "low";
      return m;
    });
  const avoid = (Array.isArray(ins.avoid) ? ins.avoid : []).filter(keep);
  const otherInstructions = (Array.isArray(ins.other_instructions) ? ins.other_instructions : []).filter(keep);
  const warningSigns = (Array.isArray(ins.warning_signs) ? ins.warning_signs : []).filter(keep);
  let followUp = ins.follow_up && ins.follow_up.when ? ins.follow_up : null;
  if (followUp && !keep(followUp)) followUp = null;
  if (followUp) {
    const n = followUp.days_from_today;
    followUp.days_from_today = Number.isInteger(n) && n > 0 && n <= 365 ? n : null;
    followUp.date = followUp.days_from_today ? istDatePlus(followUp.days_from_today) : null;
  }

  const instructions = {
    medicines, avoid, warning_signs: warningSigns, follow_up: followUp, other_instructions: otherInstructions,
    unclear: Array.isArray(ins.unclear) ? ins.unclear.filter((u) => typeof u === "string") : [],
  };

  if (!medicines.length || !plausible) {
    const empty = { medicines: [], avoid: [], warning_signs: [], follow_up: null, unclear: [] };
    return {
      dropped,
      result: {
        transcript: plausible ? transcript : "",
        detectedLanguage: raw.detectedLanguage || null,
        instructions: plausible ? instructions : empty,
        explanation: { language: lang, script: copy.line("retry", lang) },
        card: { lines: [], follow_up_line: null },
        needsRetry: true,
      },
    };
  }

  // The voice-note script comes as sentences, each with the doctor's words it is based on.
  // A sentence whose quote isn't in the transcript is dropped (it could be invented advice).
  const sentences = Array.isArray(raw.explanation?.sentences) ? raw.explanation.sentences : [];
  let droppedSentences = 0;
  const kept = sentences.filter((s) => {
    const ok = s && typeof s.text === "string" && s.text.trim() && typeof s.source_quote === "string" && quoteFound(s.source_quote, transcript);
    if (!ok) droppedSentences++;
    return ok;
  });
  if (droppedSentences) console.log(`[validate] dropped ${droppedSentences} script sentence(s) without a source`);
  const modelScript = kept.map((s) => s.text.trim()).join(" ").trim();

  // If any instruction was dropped, the model's script may mention it: rebuild from validated data.
  const rebuild = dropped > 0 || !modelScript;
  const baseScript = rebuild ? templateScript(instructions, lang) : modelScript;
  const scriptLang = rebuild && lang !== "en" ? "hi" : lang;
  const closing = typeof raw.explanation?.closing === "string" ? raw.explanation.closing.trim() : "";

  return {
    dropped,
    result: {
      transcript,
      detectedLanguage: raw.detectedLanguage || null,
      instructions,
      explanation: { language: scriptLang, script: finaliseScript(baseScript, instructions, scriptLang, closing) },
      card: buildCard(instructions, lang),
      needsRetry: false,
    },
  };
}

/**
 * Hallucination guard: people speak at most ~3 words per second. A transcript with far
 * more words than the voiced audio could hold was not heard — it was invented.
 */
function transcriptPlausible(transcript, voicedSecs) {
  if (voicedSecs == null) return true;
  const words = wordCount(String(transcript || "").replace(/\b(Doctor|Patient):/g, ""));
  return words <= Math.max(8, voicedSecs * 4.5);
}

// ---- Strip names ----------------------------------------------------------------------------

/** "Augmentin 625 Duo" → "augmentin", "Pan-D" → "pand" */
function stripKey(name) {
  return normalize(name)
    .replace(/\b\d+(\.\d+)?\s*(mg|ml|mcg|g)?\b/g, " ")
    .replace(/\b(duo|forte|plus|tablets?|tabs?|capsules?|caps?|ip|sr|er|xr|mr|ds)\b/g, " ")
    .replace(/[\s-]+/g, "");
}

/** Does a name read from a photo match a prescribed name? */
function namesMatch(read, prescribed) {
  const a = stripKey(read), b = stripKey(prescribed);
  if (!a || !b) return false;
  if (a === b) return true;
  // Short prefix pairs like "pan" vs "pand" (Pan 40 vs Pan D) are different medicines.
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (l.startsWith(s) && s.length < 5) return false;
  return similarity(a, b) >= STRIP_SIMILARITY;
}

/** Split names read from a photo into matched / unmatched against the prescription. */
function matchStripNames(namesRead, prescribedMeds) {
  const matched = [];
  const unmatched = [];
  for (const read of namesRead) {
    const med = prescribedMeds.find((m) => namesMatch(read, m.name) || namesMatch(read, m.spoken_as || ""));
    if (med) matched.push({ read, prescribed: med.name, medicine: med });
    else unmatched.push(read);
  }
  return { matched, unmatched };
}

module.exports = {
  similarity, quoteFound, normaliseFrequency, knownNameScore, validateConsultation,
  buildCard, templateScript, finaliseScript, truncateWords, istDatePlus, shortDate,
  namesMatch, matchStripNames, wordCount, transcriptPlausible, MIN_VOICED_SECONDS: 1.5,
};
