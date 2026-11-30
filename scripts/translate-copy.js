// Translate the chat interface, fixed lines and landing page into more Indian languages.
// Run once (and again when the English text changes), then commit the output.
//
//   docker compose run --rm -v "<repo>/server/data:/app/server/data" app node scripts/translate-copy.js [--force] [--only=lines,ui,card,landing]
//
// Chat source: English (data/copy.json lines + data/ui.json). Hindi and English chat text is
// hand-written and never touched. Output: server/data/i18n/<lang>.json
// Landing source: data/landing.json (English). Output: server/data/i18n-landing/<lang>.json
// (Hindi included, in Devanagari). Afterwards: `generate-samples --lines-only` for voices.
const fs = require("fs");
const path = require("path");

require("dotenv").config();
const gemini = require("../server/gemini");
const { lines } = require("../server/data/copy.json");
const { ui, card } = require("../server/data/ui.json");
const landing = require("../server/data/landing.json");

// Languages Sarvam can speak (besides Hindi/English). Bhojpuri, Maithili, Urdu use Hindi.
const CHAT_TARGETS = ["bn", "ta", "te", "kn", "ml", "mr", "gu", "pa", "or"];
const LANDING_TARGETS = ["hi", ...CHAT_TARGETS];
const DATA = path.join(__dirname, "..", "server", "data");
const FORCE = process.argv.includes("--force");
const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const ONLY = onlyArg ? onlyArg.slice(7).split(",") : ["lines", "ui", "card", "landing"];

// Native script of each language: translations must actually use it.
const SCRIPT = {
  hi: /[ऀ-ॿ]/, mr: /[ऀ-ॿ]/, bn: /[ঀ-৿]/, pa: /[਀-੿]/,
  gu: /[઀-૿]/, or: /[଀-୿]/, ta: /[஀-௿]/, te: /[ఀ-౿]/,
  kn: /[ಀ-೿]/, ml: /[ഀ-ൿ]/,
};

const chatSource = {
  lines: Object.fromEntries(Object.entries(lines).map(([k, v]) => [k, v.en])),
  ui: ui.en,
  card: card.en,
};

const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {});
const FOREIGN = /[؀-ۿऀ-ॣ०-෿]/g;
const getPath = (o, p) => p.reduce((x, k) => x?.[k], o);
const setPath = (o, p, v) => { p.slice(0, -1).reduce((x, k) => x[k], o)[p.at(-1)] = v; };

/** Paths of strings that contain letters from another script. */
function badPaths(obj, lang, prefix = []) {
  return Object.entries(obj).flatMap(([k, v]) => (typeof v === "object"
    ? badPaths(v, lang, [...prefix, k])
    : [...v.matchAll(FOREIGN)].some((m) => !SCRIPT[lang].test(m[0])) ? [[...prefix, k]] : []));
}

/**
 * --repair: re-translate only the strings with mixed scripts, from the English source.
 * Prints the fixed-line keys whose recorded audio must be regenerated.
 */
async function repair() {
  const redo = [];
  const jobs = [
    ...CHAT_TARGETS.map((l) => [l, path.join(DATA, "i18n", `${l}.json`), chatSource]),
    ...LANDING_TARGETS.map((l) => [l, path.join(DATA, "i18n-landing", `${l}.json`), landing]),
  ];
  for (const [lang, file, source] of jobs) {
    if (!fs.existsSync(file)) continue;
    const data = readJson(file);
    const bad = badPaths(data, lang);
    if (!bad.length) continue;
    // One string at a time, a few attempts each; if it still mixes scripts, use the clean
    // English text rather than show a garbled word.
    for (const p of bad) {
      const english = getPath(source, p);
      let fixed = null;
      for (let attempt = 0; attempt < 3 && !fixed; attempt++) {
        try {
          fixed = (await gemini.translateJson({ text: english }, lang, { script: SCRIPT[lang] })).text;
        } catch { /* try again */ }
      }
      if (!fixed) console.warn(`  ${lang} ${p.join(".")}: kept English`);
      setPath(data, p, fixed || english);
    }
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
    console.log(`repaired ${path.basename(path.dirname(file))}/${lang}: ${bad.map((p) => p.join(".")).join(", ")}`);
    for (const p of bad) if (p[0] === "lines" && file.includes(`${path.sep}i18n${path.sep}`)) redo.push(`${lang}/${p[1]}`);
  }
  console.log(`audio to regenerate: ${redo.join(" ") || "none"}`);
}

/** --fill: translate only landing strings that a language doesn't have yet (new English text). */
async function fill() {
  const leafPaths = (o, pre = []) => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? leafPaths(v, [...pre, k]) : [[...pre, k]]));
  for (const lang of LANDING_TARGETS) {
    const file = path.join(DATA, "i18n-landing", `${lang}.json`);
    const data = readJson(file);
    const missing = leafPaths(landing).filter((p) => typeof getPath(data, p) !== "string");
    if (!missing.length) continue;
    const tr = await gemini.translateJson(Object.fromEntries(missing.map((p, i) => [`k${i}`, getPath(landing, p)])), lang, { script: SCRIPT[lang] });
    for (const [i, p] of missing.entries()) {
      p.slice(0, -1).reduce((o, k) => (o[k] ??= {}), data);
      setPath(data, p, tr[`k${i}`]);
    }
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
    console.log(`filled landing ${lang}: ${missing.map((p) => p.join(".")).join(", ")}`);
  }
}

(async () => {
  if (process.argv.includes("--fill")) {
    await fill();
    process.exit(0);
  }
  if (process.argv.includes("--repair")) {
    await repair();
    process.exit(0);
  }
  // Chat: lines / ui / card per language.
  const chatParts = ONLY.filter((p) => ["lines", "ui", "card"].includes(p));
  if (chatParts.length) {
    fs.mkdirSync(path.join(DATA, "i18n"), { recursive: true });
    for (const lang of CHAT_TARGETS) {
      const file = path.join(DATA, "i18n", `${lang}.json`);
      const out = readJson(file);
      const todo = chatParts.filter((p) => FORCE || onlyArg || !out[p]);
      if (!todo.length) { console.log(`chat ${lang}: up to date`); continue; }
      const t = Date.now();
      for (const part of todo) out[part] = await gemini.translateJson(chatSource[part], lang, { script: SCRIPT[lang] });
      fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
      console.log(`chat ${lang}: ${todo.join(", ")} in ${Date.now() - t} ms`);
    }
  }

  // Landing page: one call per top-level section (smaller calls are more reliable).
  if (ONLY.includes("landing")) {
    fs.mkdirSync(path.join(DATA, "i18n-landing"), { recursive: true });
    for (const lang of LANDING_TARGETS) {
      const file = path.join(DATA, "i18n-landing", `${lang}.json`);
      if (fs.existsSync(file) && !FORCE) { console.log(`landing ${lang}: exists, skipped`); continue; }
      const t = Date.now();
      const out = {};
      for (const [section, strings] of Object.entries(landing)) {
        try {
          out[section] = await gemini.translateJson(strings, lang, { script: SCRIPT[lang] });
        } catch (err) {
          // Usually one short string (e.g. "online") kept in another script: accept it as is.
          console.warn(`landing ${lang}.${section}: ${err.message}; retrying without the script check`);
          out[section] = await gemini.translateJson(strings, lang);
        }
      }
      fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
      console.log(`landing ${lang}: written in ${Date.now() - t} ms`);
    }
  }
  process.exit(0);
})().catch((err) => {
  console.error(`FAILED: ${err.code || err.name}: ${err.message}`);
  process.exit(1);
});
