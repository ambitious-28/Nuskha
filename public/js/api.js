// API client. Every step either returns live data or throws a Fallback that tells
// the chat to complete the step with offline behaviour (or show a friendly error).

const TIMEOUT_MS = 90_000;

export class Fallback extends Error {
  /**
   * @param {"offline"|"busy"|"daily_limit"|"client"} kind
   * @param {string} [code] server error code for "client" errors (e.g. audio_too_short)
   */
  constructor(kind, code) {
    super(kind);
    this.kind = kind;
    this.code = code;
  }
}

/** POST JSON to /api/*. In offline mode, no request is made at all. */
export async function post(path, body, mode) {
  if (mode === "offline") throw new Fallback("offline");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch {
    throw new Fallback("busy"); // network error or timeout
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status === 429 && data.error === "daily_limit") throw new Fallback("daily_limit");
  if (res.status === 503 && data.error === "offline") throw new Fallback("offline");
  if (res.status === 400 || res.status === 413) throw new Fallback("client", data.error);
  throw new Fallback("busy");
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Turn `{ audio: { base64, mimeType } }` or `{ audioUrl }` into something an <audio> can play. */
export function audioSrcOf(obj) {
  if (!obj) return null;
  if (obj.audio?.base64) {
    const bytes = Uint8Array.from(atob(obj.audio.base64), (c) => c.charCodeAt(0));
    return URL.createObjectURL(new Blob([bytes], { type: obj.audio.mimeType || "audio/mpeg" }));
  }
  return obj.audioUrl || null;
}
