// Fixed assistant lines and small reply templates, in every supported
// language (see i18n.js). Medicine names always stay in English.
const { bundle, textLang, languages } = require("./i18n");

/** Language our fixed words are shown/spoken in for this patient language. */
function lineLang(language) {
  return textLang(language);
}

/** Fixed line text. */
function line(key, language) {
  const l = bundle.lines[key];
  if (!l) throw new Error(`unknown line ${key}`);
  return l[lineLang(language)] ?? l.hi;
}

/** Pre-generated audio file for a fixed line (served from public/audio). */
function lineAudioUrl(key, language) {
  return `/audio/${lineLang(language)}/${key}.mp3`;
}

/** Reply object for a fixed line: { text, audioUrl, key } — never sent to a TTS provider. */
function fixedReply(key, language) {
  return { text: line(key, language), audioUrl: lineAudioUrl(key, language), key };
}

/** Reverse lookup: is this exact text one of our fixed lines? Returns { key, lang } or null. */
function findFixedLine(text) {
  const t = String(text || "").trim();
  for (const [key, l] of Object.entries(bundle.lines)) {
    for (const [lang, v] of Object.entries(l)) if (v === t) return { key, lang };
  }
  return null;
}

/** Card words for a language ({n}, {date}, {when} placeholders). */
function cardWords(language) {
  return bundle.card[lineLang(language)] || bundle.card.hi;
}

// ---- Templates for strip-check replies (Hindi + English; other languages are
//      translated from the Hindi sentence by the pipeline) ------------------------------

const TIMING = {
  hi: { morning: "subah", afternoon: "dopahar", evening: "shaam", night: "raat" },
  en: { morning: "morning", afternoon: "afternoon", evening: "evening", night: "night" },
};

/** "Augmentin 625 — subah aur raat, khaane ke baad" from validated instructions. */
function medicineTiming(med, language) {
  const en = language === "en";
  const t = TIMING[en ? "en" : "hi"];
  const bits = [];
  if (med.when_needed) bits.push(en ? "only when needed" : "sirf zaroorat par");
  else if (med.timing?.length) bits.push(med.timing.map((x) => t[x] || x).join(en ? " and " : " aur "));
  else if (med.times_per_day) bits.push(en ? `${med.times_per_day} times a day` : `din mein ${med.times_per_day} baar`);
  if (med.food) bits.push(en ? `${med.food} food` : med.food === "after" ? "khaane ke baad" : "khaane se pehle");
  return bits.length ? `${med.name} — ${bits.join(", ")}` : med.name;
}

/** "sahi hain" reply listing each matched medicine with its timing (Hindi or English). */
function stripCorrectText(matchedMeds, language) {
  const en = language === "en";
  const list = matchedMeds.map((m) => medicineTiming(m, language)).join(". ");
  return en ? `These medicines are correct. ${list}.` : `Ye dawaiyan sahi hain. ${list}.`;
}

/** Mismatch warning naming the unmatched medicine(s). */
function stripMismatchText(unmatched, language) {
  return `${unmatched.join(", ")}: ${line("strip_mismatch", language)}`;
}

function languageInfo(code) {
  return languages[code] || languages.hi;
}

module.exports = {
  bundle, line, lineAudioUrl, fixedReply, findFixedLine, lineLang, cardWords,
  stripCorrectText, stripMismatchText, medicineTiming, languageInfo, languages,
};
