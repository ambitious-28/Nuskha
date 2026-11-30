// Text-to-speech for DYNAMIC text (explanations, answers, strip replies).
// Order: disk cache → Sarvam (key pool) → Gemini TTS (if GEMINI_TTS_MODEL set) → null.
// Fixed lines (§12.1) never come here: they are served from public/audio/ (see copy.fixedReply).
// When this returns null, the web client speaks the text with the browser's voice.
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const config = require("./config");
const sarvam = require("./sarvam");
const gemini = require("./gemini");
const audio = require("./audio");
const { languageInfo } = require("./copy");

const CACHE_DIR = path.join(audio.TMP_DIR, "tts-cache");
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function cacheFile(text, language, provider) {
  const hash = crypto.createHash("sha256").update(`${provider}\n${language}\n${text}`).digest("hex");
  return path.join(CACHE_DIR, `${hash}.mp3`);
}

async function readCache(file) {
  try {
    const st = await fs.stat(file);
    if (Date.now() - st.mtimeMs > CACHE_TTL_MS) {
      await fs.unlink(file).catch(() => {});
      return null;
    }
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

async function writeCache(file, buffer) {
  try {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(file, buffer);
  } catch (err) {
    console.warn(`[tts] cache write failed: ${err.code}`);
  }
}

/** Which provider would be used right now (for /api/health). */
function provider() {
  if (sarvam.enabled()) return "sarvam";
  if (config.gemini.ttsModel && gemini.counts().available > 0) return "gemini";
  return "none";
}

/**
 * @param {string} text
 * @param {string} language ISO 639-1 (e.g. "hi")
 * @returns {Promise<{ buffer: Buffer, mimeType: "audio/mpeg", provider: string } | null>}
 */
async function synthesize(text, language = "hi") {
  text = String(text || "").trim();
  if (!text) return null;
  const ttsCode = languageInfo(language).ttsCode;

  const providers = [];
  if (sarvam.enabled()) providers.push("sarvam");
  if (config.gemini.ttsModel) providers.push("gemini");

  // Any cached copy (from either provider) is fine.
  for (const p of providers) {
    const cached = await readCache(cacheFile(text, ttsCode, p));
    if (cached) return { buffer: cached, mimeType: "audio/mpeg", provider: `${p}-cache` };
  }

  for (const p of providers) {
    const started = Date.now();
    try {
      let mp3 = null;
      if (p === "sarvam") {
        mp3 = await sarvam.synthesize(text, ttsCode);
      } else {
        const wav = await gemini.speak(text);
        if (wav) {
          // Normally a full WAV; wrap it if a raw PCM stream ever comes back.
          const isWav = wav.toString("ascii", 0, 4) === "RIFF";
          mp3 = await audio.toMp3(isWav ? wav : audio.pcmToWav(wav, 24000, 1), "wav");
        }
      }
      if (mp3?.length) {
        console.log(`[tts] ${p} ok in ${Date.now() - started} ms`);
        await writeCache(cacheFile(text, ttsCode, p), mp3);
        return { buffer: mp3, mimeType: "audio/mpeg", provider: p };
      }
    } catch (err) {
      console.warn(`[tts] ${p} failed (${err.status || err.code || err.name}); trying next`);
    }
  }
  return null;
}

module.exports = { synthesize, provider };
