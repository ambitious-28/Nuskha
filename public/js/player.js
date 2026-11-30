// Audio playback for voice bubbles. Only one voice note plays at a time (like WhatsApp).
// Plays real audio files/blobs, or speaks text with the browser's speechSynthesis
// when no audio exists (offline mode / TTS unavailable).

let current = null; // { stop() }

/** Stop whatever is playing right now. */
export function stopAll() {
  if (current) {
    const c = current;
    current = null;
    c.stop();
  }
}

/** Rough spoken length of a text, used for device-voice bubbles. */
export function estimateSeconds(text) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  return Math.max(2, Math.round(words / 2.3));
}

/**
 * Play an audio URL.
 * @returns {{stop(): void, setRate(r: number): void}}
 */
export function playAudio(src, { rate = 1, onProgress, onEnd, onError, onDuration } = {}) {
  stopAll();
  const audio = new Audio(src);
  audio.playbackRate = rate;
  let finished = false;

  const finish = (fn) => {
    if (finished) return;
    finished = true;
    audio.pause();
    if (current === handle) current = null;
    fn?.();
  };

  audio.addEventListener("loadedmetadata", () => {
    if (Number.isFinite(audio.duration)) onDuration?.(audio.duration);
  });
  audio.addEventListener("timeupdate", () => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) onProgress?.(audio.currentTime / audio.duration);
  });
  audio.addEventListener("ended", () => { onProgress?.(1); finish(onEnd); });
  audio.addEventListener("error", () => finish(onError));

  const handle = {
    stop: () => finish(onEnd),
    setRate: (r) => { audio.playbackRate = r; },
  };
  current = handle;
  audio.play().catch(() => finish(onError));
  return handle;
}

// speechSynthesis voices load asynchronously in Chrome.
let voicesReady = null;
function loadVoices() {
  if (!("speechSynthesis" in window)) return Promise.resolve([]);
  if (voicesReady) return voicesReady;
  voicesReady = new Promise((resolve) => {
    const have = speechSynthesis.getVoices();
    if (have.length) return resolve(have);
    const done = () => resolve(speechSynthesis.getVoices());
    speechSynthesis.addEventListener("voiceschanged", done, { once: true });
    setTimeout(done, 1500);
  });
  return voicesReady;
}

function pickVoice(voices, langCode) {
  const lc = langCode.toLowerCase();
  const base = lc.split("-")[0];
  return (
    voices.find((v) => v.lang.toLowerCase() === lc) ||
    voices.find((v) => v.lang.toLowerCase().startsWith(base + "-")) ||
    (base === "hi" ? null : voices.find((v) => v.lang.toLowerCase() === "en-in")) ||
    null
  );
}

export function canSpeak() {
  return "speechSynthesis" in window;
}

/**
 * Speak text with the device voice.
 * @param {string} langCode BCP-47 code, e.g. "hi-IN"
 */
export function speak(text, langCode, { rate = 1, onProgress, onEnd, onError } = {}) {
  stopAll();
  if (!canSpeak()) {
    onError?.();
    return { stop() {}, setRate() {} };
  }
  let finished = false;
  let timer = null;
  const started = Date.now();
  const expectedMs = (estimateSeconds(text) * 1000) / rate;

  const finish = (fn) => {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    speechSynthesis.cancel();
    if (current === handle) current = null;
    fn?.();
  };

  const handle = { stop: () => finish(onEnd), setRate() {} };
  current = handle;

  loadVoices().then((voices) => {
    if (finished) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = langCode;
    const voice = pickVoice(voices, langCode);
    if (voice) u.voice = voice;
    u.rate = rate * 0.95;
    let boundaryFrac = 0;
    u.onboundary = (e) => { boundaryFrac = Math.min(1, e.charIndex / text.length); };
    u.onend = () => { onProgress?.(1); finish(onEnd); };
    u.onerror = (e) => finish(e.error === "interrupted" || e.error === "canceled" ? onEnd : onError);
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
    // Progress: prefer word boundaries; otherwise estimate from elapsed time.
    timer = setInterval(() => {
      const timeFrac = Math.min(0.98, (Date.now() - started) / expectedMs);
      onProgress?.(Math.max(boundaryFrac, timeFrac));
    }, 150);
  });
  return handle;
}
