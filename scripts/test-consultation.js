// M4 check: run one consultation recording through Gemini + validation and print the JSON.
//
//   node scripts/test-consultation.js [audio-file] [--rotation] [--all]
//
//   --rotation  put a deliberately invalid key first in the pool (tests key rotation)
//   --all       also ask one question and check the sample strip photo
//
// Needs keys in .env (run inside Docker: docker compose run --rm app node scripts/test-consultation.js)
const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--")) || path.join(__dirname, "..", "public", "samples", "consultation.mp3");

require("dotenv").config();
if (args.includes("--rotation")) {
  // Fake key, clearly not real: must be rejected and skipped by the pool.
  process.env.GEMINI_API_KEYS = ["invalid-test-key-for-rotation-check", process.env.GEMINI_API_KEYS].filter(Boolean).join(",");
}

const audio = require("../server/audio");
const gemini = require("../server/gemini");
const { validateConsultation, MIN_VOICED_SECONDS } = require("../server/validate");

const MIME = { ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".webm": "audio/webm", ".m4a": "audio/mp4" };

(async () => {
  console.log(`keys: ${JSON.stringify(gemini.counts())}`);
  const input = fs.readFileSync(file);
  const wav = await audio.toWav16k(input, MIME[path.extname(file).toLowerCase()] || "audio/mpeg");
  const seconds = await audio.durationSeconds(wav);
  const voiced = audio.voicedSeconds(wav);
  console.log(`audio: ${path.basename(file)} → ${seconds.toFixed(1)} s WAV, ${voiced?.toFixed(1)} s voiced`);
  if (voiced != null && voiced < MIN_VOICED_SECONDS) {
    console.log("no speech detected → needsRetry, no AI call made");
    return;
  }

  let t = Date.now();
  const raw = await gemini.processConsultation({ wav, patientLanguage: "hi" });
  const { result, dropped } = validateConsultation(raw, "hi", { voicedSecs: voiced });
  console.log(`consultation: ${Date.now() - t} ms, ${dropped} item(s) dropped by validation`);
  console.log(JSON.stringify(result, null, 2));
  console.log(`keys after: ${JSON.stringify(gemini.counts())}`);

  if (args.includes("--all") && !result.needsRetry) {
    t = Date.now();
    const q = await gemini.answerQuestion({
      text: "Badi goli khaane se pehle ya baad?",
      transcript: result.transcript, instructions: result.instructions, language: "hi",
    });
    console.log(`\nquestion: ${Date.now() - t} ms\n${JSON.stringify(q, null, 2)}`);

    const img = path.join(__dirname, "..", "public", "samples", "strip-correct.jpg");
    t = Date.now();
    const s = await gemini.readStrip({
      image: fs.readFileSync(img), mimeType: "image/jpeg",
      prescribedNames: result.instructions.medicines.map((m) => m.name),
    });
    console.log(`\nstrip: ${Date.now() - t} ms\n${JSON.stringify(s, null, 2)}`);
  }
})().catch((err) => {
  console.error(`FAILED: ${err.code || err.name}: ${err.message}`);
  process.exit(1);
});
