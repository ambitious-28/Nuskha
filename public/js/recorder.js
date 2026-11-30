// Microphone recording with MediaRecorder.
// Chrome/Edge/Firefox record audio/webm (opus); Safari records audio/mp4.

const MAX_SECONDS = 6 * 60;
const AUTO_STOP_SECONDS = 5 * 60 + 55; // stop a little before the server's 6-minute limit
export const MIN_SECONDS = 1;

function pickMimeType() {
  const options = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  if (typeof MediaRecorder === "undefined") return null;
  return options.find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
}

export function isSupported() {
  return Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined";
}

/** Format seconds as M:SS. */
export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export class RecorderError extends Error {
  /** @param {"permission"|"no_mic"|"unsupported"|"failed"} code */
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export class Recorder {
  constructor({ onTick, onAutoStop } = {}) {
    this.onTick = onTick;
    this.onAutoStop = onAutoStop;
    this.media = null;
    this.stream = null;
    this.chunks = [];
    this.startedAt = 0;
    this.timer = null;
    this.cancelled = false;
    this.stopPromise = null;
  }

  get active() {
    return Boolean(this.media);
  }

  async start() {
    if (!isSupported()) throw new RecorderError("unsupported");
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
    } catch (err) {
      if (err.name === "NotAllowedError" || err.name === "SecurityError") throw new RecorderError("permission");
      if (err.name === "NotFoundError" || err.name === "OverconstrainedError") throw new RecorderError("no_mic");
      throw new RecorderError("failed");
    }

    const mimeType = pickMimeType();
    this.media = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined);
    this.chunks = [];
    this.cancelled = false;
    this.media.addEventListener("dataavailable", (e) => {
      if (e.data && e.data.size) this.chunks.push(e.data);
    });

    this.stopPromise = new Promise((resolve) => {
      this.media.addEventListener("stop", () => {
        const durationSec = (Date.now() - this.startedAt) / 1000;
        const type = this.media.mimeType || mimeType || "audio/webm";
        const blob = new Blob(this.chunks, { type });
        this.cleanup();
        resolve(this.cancelled ? null : { blob, mimeType: type.split(";")[0], durationSec });
      });
    });

    this.media.start(250);
    this.startedAt = Date.now();
    this.onTick?.(0);
    this.timer = setInterval(() => {
      const elapsed = (Date.now() - this.startedAt) / 1000;
      this.onTick?.(elapsed);
      if (elapsed >= AUTO_STOP_SECONDS) {
        this.onAutoStop?.();
      }
    }, 250);
  }

  /** Stop and return { blob, mimeType, durationSec }, or null if cancelled. */
  async stop() {
    if (!this.media) return null;
    const p = this.stopPromise;
    if (this.media.state !== "inactive") this.media.stop();
    return p;
  }

  async cancel() {
    this.cancelled = true;
    return this.stop();
  }

  cleanup() {
    clearInterval(this.timer);
    this.timer = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.media = null;
  }
}

export { MAX_SECONDS };
