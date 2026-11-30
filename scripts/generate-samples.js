// M7: generate the sample results and pre-recorded audio.
// Run ONCE with real keys, inside Docker so ffmpeg is available:
//
//   docker compose run --rm -v "<repo>/public:/app/public" app npm run generate-samples [-- --force]
//
// Writes (and the team commits):
//   public/samples/sample-result.json, strip-correct.json, strip-wrong.json, sample-answers.json
//   public/audio/{hi,en}/<fixed line>.mp3, public/audio/hi/sample-explanation.mp3,
//   public/audio/hi/strip-correct.mp3, strip-wrong.mp3, public/audio/hi/answers/<n>.mp3
// Never writes keys anywhere. --force regenerates existing audio files.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

require("dotenv").config();
process.env.DNKB_NO_SEED = "1"; // always compute fresh results, never reuse old sample files
const config = require("../server/config");
const pipeline = require("../server/pipeline");
const gemini = require("../server/gemini");
const tts = require("../server/tts");
const copy = require("../server/copy");
const i18n = require("../server/i18n");

const PUBLIC = path.join(__dirname, "..", "public");
const SAMPLES = path.join(PUBLIC, "samples");
const AUDIO = path.join(PUBLIC, "audio");
const FORCE = process.argv.includes("--force");
const SESSION = "sample-generator";

const QUESTIONS = [
  "Badi goli khaane se pehle ya baad?",
  "Kitne din leni hai?",
  "Pan D kab leni hai?",
  "Kya khana mana hai?",
  "Dobara kab aana hai?",
  "Kya dawai band kar doon?",
];

// Devanagari spellings Chrome's hi-IN recognition may return (offline matcher only).
const ALIASES = {
  "augmentin": ["ऑगमेंटिन", "ऑग्मेंटिन", "अगमेंटिन", "augmentine"],
  "pan d": ["पैन डी", "पेन डी", "पैनडी", "pan-d", "pand"],
  "dolo": ["डोलो"],
  "azithral": ["एज़िथ्रल", "अज़ीथ्राल"],
  "calpol": ["कैलपोल"],
  "cetzine": ["सेटज़ीन"],
};

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const rel = (p) => path.relative(PUBLIC, p).replace(/\\/g, "/");
const summary = [];

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  summary.push(`wrote ${rel(file)}`);
}

function writeAudio(file, buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buffer);
  summary.push(`wrote ${rel(file)} (${Math.round(buffer.length / 1024)} KB)`);
  return "/" + rel(file);
}

/** Audio for a reply: fixed line file, inline audio from the pipeline, or a fresh synthesis. */
async function saveReplyAudio(reply, file, language = "hi") {
  if (reply.audioUrl) return reply.audioUrl; // fixed line → pre-generated file
  if (reply.audio?.base64) return writeAudio(file, Buffer.from(reply.audio.base64, "base64"));
  const out = await tts.synthesize(reply.text, language);
  return out ? writeAudio(file, out.buffer) : null;
}

async function toEnglish(text) {
  if (!text) return null;
  try {
    return await gemini.translate(text, "en");
  } catch {
    return null;
  }
}

async function fixedLines() {
  for (const lang of i18n.supported) {
    for (const [key, l] of Object.entries(copy.bundle.lines)) {
      const file = path.join(AUDIO, lang, `${key}.mp3`);
      if (fs.existsSync(file) && !FORCE) continue;
      const out = await tts.synthesize(l[lang], lang);
      if (!out) throw new Error(`TTS failed for ${lang}/${key}`);
      writeAudio(file, out.buffer);
    }
  }
}

async function consultation() {
  const file = path.join(SAMPLES, "consultation.mp3");
  const bytes = fs.readFileSync(file);
  const res = await pipeline.processConsultation({ sessionId: SESSION, audioBase64: bytes.toString("base64"), mimeType: "audio/mpeg" });
  if (res.messageType !== "consultation" || res.needsRetry) throw new Error("the sample recording was not understood as a consultation");

  const audioUrl = res.explanation.audio
    ? writeAudio(path.join(AUDIO, "hi", "sample-explanation.mp3"), Buffer.from(res.explanation.audio.base64, "base64"))
    : null;

  // English versions of the free-text items, for the offline matcher's English templates.
  const ins = res.instructions;
  for (const m of ins.medicines) {
    m.notes_en = await toEnglish(m.notes);
    const key = Object.keys(ALIASES).find((k) => m.name.toLowerCase().startsWith(k));
    m.aliases = key ? ALIASES[key] : [];
  }
  for (const a of ins.avoid) a.text_en = await toEnglish(a.text);
  for (const w of ins.warning_signs) w.text_en = await toEnglish(w.text);
  if (ins.follow_up) ins.follow_up.when_en = await toEnglish(ins.follow_up.when);

  const card = { ...res.card };
  if (card.follow_up_line && ins.follow_up?.date) {
    // The offline demo fills in a date relative to "today" when it is shown.
    card.follow_up_line = card.follow_up_line.replace(/:\s.*?\(/, ": {date} (");
  }
  const result = {
    inputSha256: sha256(bytes),
    messageType: "consultation",
    transcript: res.transcript,
    detectedLanguage: res.detectedLanguage,
    instructions: ins,
    explanation: { language: res.explanation.language, script: res.explanation.script, audioUrl },
    card,
    needsRetry: false,
    source: "sample",
  };
  writeJson(path.join(SAMPLES, "sample-result.json"), result);
  return result;
}

async function strip(kind) {
  const file = path.join(SAMPLES, `strip-${kind}.jpg`);
  const bytes = fs.readFileSync(file);
  const res = await pipeline.checkStrip({ sessionId: SESSION, imageBase64: bytes.toString("base64"), mimeType: "image/jpeg" });
  const audioUrl = await saveReplyAudio(res.reply, path.join(AUDIO, "hi", `strip-${kind}.mp3`));
  const meds = res.matched.map((m) => pipeline.sessionMedicine(SESSION, m.prescribed)).filter(Boolean);
  const textEn = res.allMatch ? copy.stripCorrectText(meds, "en") : res.unmatched.length ? copy.stripMismatchText(res.unmatched, "en") : copy.line(res.reply.key || "photo_unclear", "en");
  writeJson(path.join(SAMPLES, `strip-${kind}.json`), {
    imageSha256: sha256(bytes),
    read: pipeline.peekStripRead(sha256(bytes)),
    photoType: res.photoType, namesRead: res.namesRead, matched: res.matched, unmatched: res.unmatched,
    allMatch: res.allMatch, warning: res.warning,
    reply: { text: res.reply.text, text_en: textEn, audioUrl },
    source: "sample",
  });
}

async function answers() {
  const out = [];
  for (const [i, q] of QUESTIONS.entries()) {
    const res = await pipeline.answerQuestion({ sessionId: SESSION, text: q });
    const audioUrl = await saveReplyAudio(res.reply, path.join(AUDIO, "hi", "answers", `${i + 1}.mp3`));
    out.push({
      question: q, text: res.reply.text, audioUrl,
      covered: res.covered, emergency: res.emergency, needsConfirmation: res.needsConfirmation,
    });
  }
  writeJson(path.join(SAMPLES, "sample-answers.json"), out);
}

(async () => {
  if (!config.gemini.keys.length) throw new Error("No Gemini keys: put them in .env first");
  console.log(`1/4 fixed lines (${i18n.supported.join(", ")})…`);
  await fixedLines();
  if (process.argv.includes("--lines-only")) {
    console.log(`\nDone (TTS: ${tts.provider()}):\n  ${summary.join("\n  ") || "nothing new"}`);
    process.exit(0);
  }
  console.log("2/4 sample consultation…");
  await consultation();
  console.log("3/4 sample strips…");
  await strip("correct");
  await strip("wrong");
  console.log("4/4 sample answers…");
  await answers();
  console.log(`\nDone (TTS: ${tts.provider()}):\n  ${summary.join("\n  ")}`);
  process.exit(0);
})().catch((err) => {
  console.error(`FAILED: ${err.code || err.name}: ${err.message}`);
  process.exit(1);
});
