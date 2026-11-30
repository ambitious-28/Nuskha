// Wispr Flow REST API — used only when WISPR_API_KEY is set (the API is invite-only).
// Docs (checked 29 Nov 2026): https://api-docs.wisprflow.ai/rest_api_transcribe.md
//   POST https://platform-api.wisprflow.ai/api/v1/dash/api, Authorization: Bearer <key>
//   body: { audio: base64 16 kHz WAV (≤25 MB / 6 min), language: [ISO 639-1], context: {...} }
//   200:  { id, text, detected_language, total_time, generated_tokens }
const config = require("./config");
const { medicines, shorthand } = require("./data/medicines.json");

const ENDPOINT = "https://platform-api.wisprflow.ai/api/v1/dash/api";
const DICTIONARY = [...medicines, ...Object.keys(shorthand)];

class WisprError extends Error {
  constructor(status) {
    super(`Wispr API error ${status}`);
    this.status = status;
  }
}

function enabled() {
  return Boolean(config.wispr.key);
}

/**
 * @param {Buffer} wav 16 kHz mono WAV
 * @param {string[]} languages ISO 639-1 codes the speaker is expected to use
 * @returns {Promise<{text: string, detectedLanguage: string|null}>}
 */
async function transcribe(wav, languages) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.wispr.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      audio: wav.toString("base64"),
      language: languages,
      context: {
        app: { name: "Doctor Ne Kya Bola", type: "other" },
        dictionary_context: DICTIONARY,
      },
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new WisprError(res.status);
  const data = await res.json();
  return { text: String(data.text || ""), detectedLanguage: data.detected_language || null };
}

module.exports = { enabled, transcribe, WisprError };
