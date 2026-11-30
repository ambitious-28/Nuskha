// Speech-to-text entry point: Wispr Flow (if a key is set) → Gemini.
// Note: consultations normally skip this and send audio straight to
// gemini.processConsultation (one call instead of two). See pipeline.js.
const wispr = require("./wispr");
const gemini = require("./gemini");

/**
 * @param {Buffer} wav 16 kHz mono WAV
 * @param {{ kind: "consultation"|"question", languages: string[] }} opts
 * @returns {Promise<{ text: string, detectedLanguage: string|null, provider: string }>}
 */
async function transcribe(wav, { kind = "question", languages = ["hi", "en"] } = {}) {
  if (wispr.enabled()) {
    try {
      const out = await wispr.transcribe(wav, languages);
      return { ...out, provider: "wispr" };
    } catch (err) {
      console.warn(`[stt] wispr failed for ${kind} (${err.status || err.name}); falling back to gemini`);
    }
  }
  const out = await gemini.transcribe(wav, languages);
  return { text: out.text, detectedLanguage: out.detectedLanguage || null, provider: "gemini" };
}

function provider() {
  return wispr.enabled() ? "wispr" : "gemini";
}

module.exports = { transcribe, provider };
