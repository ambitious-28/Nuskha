// Sarvam AI Bulbul text-to-speech (free sign-up credits), via plain fetch.
// Docs (checked 29 Nov 2026): https://docs.sarvam.ai/api-reference-docs/text-to-speech/convert
//   POST https://api.sarvam.ai/text-to-speech, header `api-subscription-key`
//   body: { text (≤2500 chars), language_code, model, speaker, pace, output_audio_codec }
//   200:  { request_id, audios: [base64] }   errors: 402 no credits, 429 rate limit, 403 bad key
const config = require("./config");
const { KeyPool } = require("./keyPool");

const ENDPOINT = "https://api.sarvam.ai/text-to-speech";
const MODEL = "bulbul:v3";
// Male voice: the assistant's fixed lines use masculine verb forms ("doonga", "raha hoon").
const SPEAKER = "shubh";
const MAX_CHARS = 2500;
const SUPPORTED = new Set(["hi-IN", "bn-IN", "ta-IN", "te-IN", "kn-IN", "ml-IN", "mr-IN", "gu-IN", "pa-IN", "od-IN", "en-IN"]);

class SarvamError extends Error {
  constructor(status, code) {
    super(`Sarvam API error ${status}${code ? ` (${code})` : ""}`);
    this.status = status;
    this.code = code;
  }
}

function classify(err) {
  if (err?.status === 402) return "credits";
  if (err?.status === 429) return "rate";
  if (err?.status === 401 || err?.status === 403) return "invalid";
  return "other";
}

const pool = new KeyPool("sarvam", config.sarvam.keys, { classify });

/** Split text into ≤ MAX_CHARS chunks at sentence boundaries. */
function chunks(text) {
  if (text.length <= MAX_CHARS) return [text];
  const out = [];
  let cur = "";
  for (const sentence of text.split(/(?<=[.?!।])\s+/)) {
    if ((cur + " " + sentence).trim().length > MAX_CHARS && cur) {
      out.push(cur.trim());
      cur = "";
    }
    cur += " " + sentence;
  }
  if (cur.trim()) out.push(cur.trim().slice(0, MAX_CHARS));
  return out;
}

async function requestOnce(apiKey, text, languageCode) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "api-subscription-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      language_code: languageCode,
      model: MODEL,
      speaker: SPEAKER,
      pace: 0.9,
      output_audio_codec: "mp3",
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new SarvamError(res.status, body?.error?.code);
  }
  const data = await res.json();
  const b64 = data?.audios?.[0];
  if (!b64) throw new SarvamError(502, "no_audio");
  return Buffer.from(b64, "base64");
}

/** Hooks set by limits.js (M6) to count provider calls. */
const hooks = { beforeCall: null };

/**
 * @param {string} text
 * @param {string} ttsCode e.g. "hi-IN"; unsupported codes are spoken in hi-IN
 * @returns {Promise<Buffer>} MP3 bytes
 */
async function synthesize(text, ttsCode) {
  const languageCode = SUPPORTED.has(ttsCode) ? ttsCode : "hi-IN";
  const parts = [];
  for (const chunk of chunks(text)) {
    hooks.beforeCall?.("sarvam");
    parts.push(await pool.call((key) => requestOnce(key, chunk, languageCode)));
  }
  return Buffer.concat(parts);
}

function enabled() {
  return pool.counts().available > 0;
}

function counts() {
  return pool.counts();
}

module.exports = { synthesize, enabled, counts, hooks, SarvamError };
