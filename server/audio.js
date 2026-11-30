// ffmpeg helpers. Every temp file gets a random name in tmp/ and is deleted in `finally`.
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const TMP_DIR = path.join(__dirname, "..", "tmp");

const EXT = {
  "audio/webm": "webm", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp3": "mp3",
  "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/aac": "aac", "audio/wav": "wav",
  "audio/x-wav": "wav", "audio/wave": "wav", "audio/flac": "flac", "audio/amr": "amr",
};

class AudioError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code; // "bad_audio"
  }
}

function tmpPath(ext) {
  return path.join(TMP_DIR, `${crypto.randomBytes(12).toString("hex")}.${ext}`);
}

function run(cmd, args, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new AudioError("bad_audio", `${cmd} exited with ${code}: ${err.split("\n").slice(-3).join(" ")}`));
    });
  });
}

/** Run ffmpeg on an input buffer and return the output file's bytes. */
async function transcode(buffer, inExt, outExt, ffmpegArgs) {
  await fs.mkdir(TMP_DIR, { recursive: true });
  const inFile = tmpPath(inExt);
  const outFile = tmpPath(outExt);
  try {
    await fs.writeFile(inFile, buffer);
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", inFile, ...ffmpegArgs, outFile]);
    return await fs.readFile(outFile);
  } finally {
    await Promise.allSettled([fs.unlink(inFile), fs.unlink(outFile)]);
  }
}

/** Any supported audio → 16 kHz mono 16-bit WAV (what Gemini and Wispr expect). */
function toWav16k(buffer, mimeType) {
  const ext = EXT[String(mimeType || "").split(";")[0].trim().toLowerCase()] || "bin";
  return transcode(buffer, ext, "wav", ["-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", "-f", "wav"]);
}

/** Any audio (WAV/PCM-wrapped) → MP3 64 kbps. */
function toMp3(buffer, inExt = "wav") {
  return transcode(buffer, inExt, "mp3", ["-vn", "-codec:a", "libmp3lame", "-b:a", "64k"]);
}

/**
 * Duration of a 16-bit PCM WAV, read from its header (no process needed).
 * Falls back to ffprobe for anything else.
 */
async function durationSeconds(buffer) {
  if (buffer.length > 44 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WAVE") {
    // Walk chunks to find "fmt " and "data".
    let offset = 12;
    let byteRate = 0;
    while (offset + 8 <= buffer.length) {
      const id = buffer.toString("ascii", offset, offset + 4);
      const size = buffer.readUInt32LE(offset + 4);
      if (id === "fmt ") byteRate = buffer.readUInt32LE(offset + 16);
      if (id === "data" && byteRate) return Math.min(size, buffer.length - offset - 8) / byteRate;
      offset += 8 + size + (size % 2);
    }
  }
  await fs.mkdir(TMP_DIR, { recursive: true });
  const file = tmpPath("bin");
  try {
    await fs.writeFile(file, buffer);
    const out = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
    const d = Number.parseFloat(out);
    return Number.isFinite(d) ? d : 0;
  } finally {
    await fs.unlink(file).catch(() => {});
  }
}

/**
 * Seconds of the recording that contain sound loud enough to be speech
 * (50 ms frames with RMS above -45 dBFS). Reads 16-bit mono PCM WAV directly.
 * Used to reject silent/empty recordings BEFORE any AI call — models will
 * otherwise happily "transcribe" silence into an invented consultation.
 */
function voicedSeconds(wav) {
  if (wav.toString("ascii", 0, 4) !== "RIFF") return null;
  let offset = 12;
  let rate = 16000;
  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === "fmt ") rate = wav.readUInt32LE(offset + 12);
    if (id === "data") {
      const start = offset + 8;
      const end = Math.min(wav.length, start + size);
      const frame = Math.max(1, Math.round(rate * 0.05)) * 2; // bytes per 50 ms
      const threshold = 32768 * Math.pow(10, -45 / 20);
      let voiced = 0;
      for (let f = start; f + frame <= end; f += frame) {
        let sum = 0;
        for (let i = f; i < f + frame; i += 2) {
          const s = wav.readInt16LE(i);
          sum += s * s;
        }
        if (Math.sqrt(sum / (frame / 2)) > threshold) voiced++;
      }
      return voiced * 0.05;
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** Wrap raw 16-bit little-endian PCM in a WAV header (Gemini TTS returns raw PCM). */
function pcmToWav(pcm, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

module.exports = { toWav16k, toMp3, durationSeconds, voicedSeconds, pcmToWav, AudioError, TMP_DIR };
