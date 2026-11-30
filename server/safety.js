// Code-only safety checks that run BEFORE any AI call.
const { phrases } = require("./data/emergency.json");

/**
 * Lower-case, strip Latin accents, drop Devanagari nukta, chandrabindu → anusvara,
 * remove punctuation and collapse spaces. Mirrors public/js/offline.js normalize().
 */
function normalize(text) {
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

const EMERGENCY = phrases.map(normalize);

/** True if the text contains any emergency phrase. */
function isEmergency(text) {
  const t = ` ${normalize(text)} `;
  return EMERGENCY.some((p) => t.includes(p));
}

const YES = ["haan", "haa", "ha", "han", "ji", "ji haan", "yes", "sahi", "हाँ", "हां", "जी", "सही"].map(normalize);
const NO = ["nahi", "nahin", "na", "no", "नहीं", "ना"].map(normalize);
const firstWords = (text) => normalize(text).split(" ").slice(0, 2);

function isYes(text) {
  const w = firstWords(text);
  return YES.includes(w[0]) || YES.includes(w.join(" "));
}
function isNo(text) {
  return NO.includes(firstWords(text)[0]);
}

/** "sab delete karo" / "delete my data" */
function isDeleteRequest(text) {
  return /\b(sab delete|delete my data|delete karo|data delete|delete)\b/.test(normalize(text));
}

module.exports = { normalize, isEmergency, isYes, isNo, isDeleteRequest };
