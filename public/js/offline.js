// Offline demo: used when the live AI is unreachable (mode "offline") or a step fails.
// Everything here works from bundled sample data and is rule-based. Like the live
// pipeline, it ONLY repeats what the doctor said in the sample consultation, and
// answers anything else with the fixed "not covered" line.

const cache = new Map();
async function loadJson(url) {
  if (!cache.has(url)) {
    cache.set(url, fetch(url).then((r) => {
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      return r.json();
    }).catch((err) => { cache.delete(url); throw err; }));
  }
  return cache.get(url);
}

/** Fixed lines exist in Hindi and English; other languages fall back to Hindi. */
const lineLang = (lang) => (lang === "en" ? "en" : "hi");

// ---- Text normalisation ----------------------------------------------------

/**
 * Lower-case, strip Latin accents, collapse spaces. Devanagari vowel signs are kept;
 * nukta is dropped (ड़ → ड) and chandrabindu becomes anusvara (साँस → सांस) so that
 * spelling variants from speech recognition still match.
 */
export function normalize(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/़/g, "").replace(/ँ/g, "ं")
    .normalize("NFC")
    .replace(/[’']/g, "'")
    .replace(/[^\p{L}\p{N}\p{M}'\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Standard Levenshtein similarity in [0, 1]. */
export function similarity(a, b) {
  a = normalize(a); b = normalize(b);
  if (!a && !b) return 1;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

// ---- Safety ----------------------------------------------------------------

let emergencyPhrases = null;
export async function loadSafety() {
  if (!emergencyPhrases) {
    const data = await loadJson("/api/emergency");
    emergencyPhrases = data.phrases.map(normalize);
  }
}
/** True if the text contains any emergency phrase (checked before anything else). */
export function isEmergency(text) {
  const t = ` ${normalize(text)} `;
  return (emergencyPhrases || []).some((p) => t.includes(p));
}

const YES = ["haan", "haa", "ha", "han", "ji", "ji haan", "yes", "sahi", "हाँ", "हां", "जी", "सही"].map(normalize);
const NO = ["nahi", "nahin", "na", "no", "नहीं", "ना"].map(normalize);
const firstWords = (text) => normalize(text).split(" ").slice(0, 2);
export const isYes = (text) => { const w = firstWords(text); return YES.includes(w[0]) || YES.includes(w.join(" ")); };
export const isNo = (text) => NO.includes(firstWords(text)[0]);

// ---- Consultation & strips ---------------------------------------------------

function formatDate(date) {
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}

export function followUpDate(instructions, from = new Date()) {
  const days = instructions?.follow_up?.days_from_today;
  if (!Number.isFinite(days)) return null;
  return new Date(from.getTime() + days * 86400000);
}

/** The bundled sample consultation result, with the follow-up date filled in. */
export async function consultation() {
  const res = structuredClone(await loadJson("/samples/sample-result.json"));
  const date = followUpDate(res.instructions);
  if (res.card?.follow_up_line) res.card.follow_up_line = res.card.follow_up_line.replace("{date}", date ? formatDate(date) : "");
  res.explanation.audioUrl = "/audio/hi/sample-explanation.mp3";
  res.source = "offline";
  return res;
}

// Answers to the sample questions, generated with the real pipeline (with recorded audio).
let sampleAnswers = new Map();
export async function loadSampleAnswers() {
  try {
    const list = await loadJson("/samples/sample-answers.json");
    sampleAnswers = new Map(list.filter((a) => !a.needsConfirmation).map((a) => [normalize(a.question), a]));
  } catch { /* not generated yet: the rule-based matcher handles everything */ }
}

/** Pre-computed result for a sample strip photo ("correct" | "wrong"). */
export async function strip(kind, lang) {
  const res = structuredClone(await loadJson(`/samples/strip-${kind}.json`));
  if (lang === "en" && res.reply.text_en) res.reply.text = res.reply.text_en;
  res.source = "offline";
  return res;
}

// ---- Question matcher ----------------------------------------------------------

// Roman (Hinglish/English) keywords use word boundaries; Devanagari keywords (what
// Chrome's hi-IN recognition returns) are matched as substrings, written without nukta.
const INTENTS = [
  // Order matters: the first match wins.
  ["stop", /\b(band|chhod|chod|chhodu|stop)\b|बंद|छोड/],
  ["avoid", /(kya na khaun|kya na khau|parhez|parhej|avoid|kya nahi|mana hai|nahi khana)|परहेज|क्या न खा|क्या नहीं|मना/],
  ["follow_up", /(dobara|dubara|wapas|vapas|kab aana|kab aaun|follow)|दोबारा|दुबारा|वापस|कब आना|फॉलो/],
  ["duration", /(kitne din|kab tak|days|how long)|कितने दिन|कब तक/],
  ["food", /\b(pehle|pahle|baad|khaane|khane|khana|before|after|food)\b|पहले|बाद|खाने|खाना/],
  ["timing", /\b(kab|subah|raat|shaam|sham|time|kitni baar|when|morning|night|how many times)\b|कब|सुबह|रात|शाम|कितनी बार/],
];

function detectIntent(q) {
  return INTENTS.find(([, re]) => re.test(q))?.[0] || null;
}

/** Find which prescribed medicine the question is about (by name, then by description words). */
function findMedicine(q, medicines) {
  const words = q.split(" ");
  // By name: any significant word of the medicine name appears (fuzzy) in the question.
  for (const m of medicines) {
    const nameWords = normalize(m.name).split(" ").filter((w) => w.length >= 3 && !/^\d+$/.test(w));
    if (nameWords.some((nw) => words.some((w) => w.length >= 3 && similarity(w, nw) >= 0.8))) return m;
    // Exact name or a known spelling, e.g. Devanagari "पैन डी" for Pan D.
    if ([m.name, ...(m.aliases || [])].some((a) => q.includes(normalize(a)))) return m;
  }
  // By the doctor's own description ("badi safed goli"). Each entry: [word in question, word in description].
  const DESC = [
    ["badi", "badi"], ["बडी", "badi"], ["big", "badi"],
    ["chhoti", "chhoti"], ["choti", "chhoti"], ["छोटी", "chhoti"], ["small", "chhoti"],
    ["safed", "safed"], ["सफेद", "safed"], ["white", "safed"],
    ["peeli", "peeli"], ["pili", "peeli"], ["पीली", "peeli"], ["yellow", "peeli"],
  ];
  const asked = DESC.filter(([w]) => words.includes(w) || (/[^\x00-\x7F]/.test(w) && q.includes(w))).map(([, d]) => d);
  if (asked.length) {
    const m = medicines.find((med) => med.description && asked.some((d) => normalize(med.description).includes(d)));
    return m || "unknown_description";
  }
  return medicines.length === 1 ? medicines[0] : null;
}

// --- Answer templates (Hindi + English; other languages use Hindi) ---
const TIMING = {
  hi: { morning: "subah", afternoon: "dopahar", evening: "shaam", night: "raat" },
  en: { morning: "morning", afternoon: "afternoon", evening: "evening", night: "night" },
};
const T = {
  hi: {
    prefix: "Doctor ne bola tha, ",
    food: (m) => `${m.name} khaane ${m.food === "after" ? "ke baad" : "se pehle"} leni hai.`,
    timing: (m) => {
      const when = m.timing.map((t) => TIMING.hi[t] || t).join(" aur ");
      const food = m.food ? `, khaane ${m.food === "after" ? "ke baad" : "se pehle"}` : "";
      return `${m.name} din mein ${m.times_per_day} baar leni hai${when ? ` — ${when}` : ""}${food}.`;
    },
    whenNeeded: (m) => `${m.name} sirf zaroorat par leni hai${m.notes ? ` — ${m.notes}` : ""}.`,
    duration: (m) => `${m.name} ${m.days} din leni hai.`,
    durationMany: (names, days) => `${names.join(" aur ")} ${days} din leni hai.`,
    avoid: (items) => `${items.map((a) => a.text).join(", ")} mat khaiye.`,
    followUp: (f, date) => `${f.when} dobara dikhana hai${date ? ` (${date})` : ""}.`,
    confirm: (m) => `Aap ye pooch rahe hain ki ${m.name} kab leni hai?`,
  },
  en: {
    prefix: "The doctor said: ",
    food: (m) => `take ${m.name} ${m.food === "after" ? "after" : "before"} food.`,
    timing: (m) => {
      const when = m.timing.map((t) => TIMING.en[t] || t).join(" and ");
      const food = m.food ? `, ${m.food === "after" ? "after" : "before"} food` : "";
      return `take ${m.name} ${m.times_per_day === 1 ? "once" : m.times_per_day === 2 ? "twice" : `${m.times_per_day} times`} a day${when ? ` — ${when}` : ""}${food}.`;
    },
    whenNeeded: (m) => `take ${m.name} only when needed${m.notes_en ? ` — ${m.notes_en}` : ""}.`,
    duration: (m) => `take ${m.name} for ${m.days} days.`,
    durationMany: (names, days) => `take ${names.join(" and ")} for ${days} days.`,
    avoid: (items) => `avoid ${items.map((a) => a.text_en || a.text).join(", ")}.`,
    followUp: (f, date) => `come back ${f.when_en || f.when}${date ? ` (${date})` : ""}.`,
    confirm: (m) => `Are you asking when to take ${m.name}?`,
  },
};

function fixedReply(key, lines, tl) {
  const l = lines[key][tl] ? tl : "hi";
  return { text: lines[key][l], audioUrl: `/audio/${l}/${key}.mp3`, key };
}

/** Build the answer sentence for one intent. Returns null when the doctor didn't cover it. */
function compose(intent, med, ins, lang, consultationAt) {
  const t = T[lineLang(lang)];
  const meds = ins.medicines;
  const one = (m) => {
    if (intent === "food") return m.food ? t.food(m) : m.when_needed ? t.whenNeeded(m) : null;
    if (intent === "timing") return m.when_needed ? t.whenNeeded(m) : m.times_per_day ? t.timing(m) : null;
    if (intent === "duration") return m.when_needed ? t.whenNeeded(m) : m.days ? t.duration(m) : null;
    return null;
  };

  if (intent === "avoid") return ins.avoid?.length ? t.avoid(ins.avoid) : null;
  if (intent === "follow_up") {
    const f = ins.follow_up;
    if (!f) return null;
    const date = followUpDate(ins, consultationAt);
    return t.followUp(f, date ? formatDate(date) : null);
  }
  if (med && med !== "unknown_description") return one(med);
  if (med === "unknown_description") return null;

  // No specific medicine named: answer for all medicines (max 2 sentences).
  if (intent === "duration") {
    const byDays = new Map();
    for (const m of meds) if (m.days) byDays.set(m.days, [...(byDays.get(m.days) || []), m.name]);
    const parts = [...byDays].map(([days, names]) => t.durationMany(names, days));
    const sos = meds.filter((m) => m.when_needed).map((m) => t.whenNeeded(m));
    const all = [...parts, ...sos].slice(0, 2);
    return all.length ? all.join(" ") : null;
  }
  const parts = meds.map(one).filter(Boolean).slice(0, 2);
  return parts.length ? parts.join(" ") : null;
}

/**
 * Rule-based answer from the sample consultation.
 * @param {string} question  recognised or typed text
 * @param {object} ctx { consultation, lang, lines, pending, consultationAt }
 * @returns {{questionText, reply, needsConfirmation, emergency, covered, pending}}
 */
export function answer(question, { consultation: c, lang, lines, pending, consultationAt, textLang }) {
  const tl = textLang || lineLang(lang); // language of our fixed lines
  const q = normalize(question);
  const base = { questionText: question, needsConfirmation: false, emergency: false, covered: false, pending: null };

  if (isEmergency(q)) return { ...base, emergency: true, reply: fixedReply("emergency", lines, tl) };

  const ins = c.instructions;
  const answerWith = (sentence) => ({
    ...base, covered: true,
    reply: { text: lineLang(lang) === "en" ? T.en.prefix + sentence : T.hi.prefix + sentence },
  });

  // Pending confirmation from the previous turn ("Aap ye pooch rahe hain…?").
  if (pending) {
    if (isYes(q)) {
      const med = ins.medicines.find((m) => m.name === pending.medicine);
      const sentence = med && compose(pending.intent, med, ins, lang, consultationAt);
      return sentence ? answerWith(sentence) : { ...base, reply: fixedReply("not_covered", lines, tl) };
    }
    if (isNo(q)) return { ...base, reply: fixedReply("ask_again", lines, tl) };
  }

  // Exactly one of the sample questions (Hindi): use the answer generated by the live pipeline.
  const pre = lineLang(lang) === "hi" && sampleAnswers.get(q);
  if (pre) {
    return { ...base, covered: Boolean(pre.covered), emergency: Boolean(pre.emergency), reply: { text: pre.text, audioUrl: pre.audioUrl } };
  }

  const intent = detectIntent(q);
  const med = findMedicine(q, ins.medicines);

  if (intent === "stop") return { ...base, reply: fixedReply("not_covered", lines, tl) };

  if (!intent) {
    // A medicine was named but not what about it → confirm before answering.
    if (med && med !== "unknown_description") {
      const t = T[lineLang(lang)];
      return {
        ...base, needsConfirmation: true,
        pending: { medicine: med.name, intent: "timing" },
        reply: { text: t.confirm(med) },
      };
    }
    return { ...base, reply: fixedReply("not_covered", lines, tl) };
  }

  const sentence = compose(intent, med, ins, lang, consultationAt);
  if (!sentence) return { ...base, reply: fixedReply("not_covered", lines, tl) };
  return answerWith(sentence);
}

// ---- Browser speech recognition --------------------------------------------

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const recognitionSupported = Boolean(SR);

/**
 * Start listening in parallel with the MediaRecorder.
 * @returns {{ stop(): Promise<string>, abort(): void } | null}
 */
export function startRecognition(langCode) {
  if (!SR) return null;
  const rec = new SR();
  rec.lang = langCode;
  rec.interimResults = false;
  rec.continuous = true;
  rec.maxAlternatives = 1;
  const parts = [];
  let ended = false;
  let resolveEnd;
  const endPromise = new Promise((r) => { resolveEnd = r; });
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) parts.push(e.results[i][0].transcript);
    }
  };
  rec.onend = () => { ended = true; resolveEnd(); };
  rec.onerror = () => {};
  try { rec.start(); } catch { return null; }
  return {
    async stop() {
      if (!ended) {
        try { rec.stop(); } catch { /* already stopped */ }
        await Promise.race([endPromise, new Promise((r) => setTimeout(r, 2500))]);
      }
      return parts.join(" ").trim();
    },
    abort() { try { rec.abort(); } catch { /* ignore */ } },
  };
}
