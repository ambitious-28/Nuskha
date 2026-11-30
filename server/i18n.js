// All user-facing words, per language, merged from:
//   data/copy.json   — the fixed assistant lines
//   data/ui.json     — interface words and card words (Hindi + English)
//   data/i18n/<lang>.json — the same three groups for other languages
//                      (generated once by scripts/translate-copy.js, then committed)
const fs = require("fs");
const path = require("path");
const languages = require("./data/languages.json");
const { lines: baseLines } = require("./data/copy.json");
const { ui: baseUi, card: baseCard } = require("./data/ui.json");

const DIR = path.join(__dirname, "data", "i18n");

const bundle = {
  lines: JSON.parse(JSON.stringify(baseLines)), // { key: { hi, en, ta, … } }
  ui: { ...baseUi },                            // { hi: {…}, en: {…}, ta: {…} }
  card: { ...baseCard },                        // { hi: {…}, en: {…}, ta: {…} }
};

if (fs.existsSync(DIR)) {
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith(".json"))) {
    const code = path.basename(file, ".json");
    try {
      const t = JSON.parse(fs.readFileSync(path.join(DIR, file), "utf8"));
      // Use a language only if it is complete, so nothing falls back mid-sentence.
      if (!t.ui || !t.card || !t.lines || Object.keys(baseLines).some((k) => !t.lines[k])) continue;
      for (const [k, v] of Object.entries(t.lines)) if (bundle.lines[k]) bundle.lines[k][code] = v;
      bundle.ui[code] = t.ui;
      bundle.card[code] = t.card;
    } catch (err) {
      console.warn(`[i18n] skipped ${file}: ${err.message}`);
    }
  }
}

/** Languages with a full set of words (fixed lines, UI, card). */
const supported = Object.keys(bundle.ui);

/**
 * The language our fixed words are shown in for `code`: itself if fully translated,
 * else its declared fallback (Bhojpuri/Maithili/Urdu → Hindi), else Hindi.
 */
function textLang(code) {
  if (supported.includes(code)) return code;
  const fb = languages[code]?.fallback;
  return fb && supported.includes(fb) ? fb : "hi";
}

module.exports = { bundle, supported, textLang, languages };
