// In-memory sessions with a 24 h TTL. No database; nothing is written to disk.
const TTL_MS = 24 * 60 * 60 * 1000;
const SWEEP_MS = 10 * 60 * 1000;

const sessions = new Map();

/**
 * @typedef {object} Session
 * @property {string} id
 * @property {"web"|"whatsapp"} channel
 * @property {string|null} language
 * @property {string|null} transcript
 * @property {object|null} instructions
 * @property {number|null} consultationAt
 * @property {object|null} pendingQuestion
 * @property {number} lastActivity
 * @property {string} waState
 */

/** Get (or create) a session and mark it active. */
function get(id, channel = "web") {
  let s = sessions.get(id);
  if (!s) {
    s = {
      id, channel, language: null, languageChosen: false, transcript: null, instructions: null,
      consultationAt: null, pendingQuestion: null, lastActivity: Date.now(), waState: "new",
    };
    sessions.set(id, s);
  }
  s.lastActivity = Date.now();
  return s;
}

function peek(id) {
  return sessions.get(id) || null;
}

/** Forget the consultation but keep language/channel (used for "naya consultation"). */
function clearConsultation(s) {
  s.transcript = null;
  s.instructions = null;
  s.consultationAt = null;
  s.pendingQuestion = null;
}

/** Delete everything about this session immediately. */
function remove(id) {
  return sessions.delete(id);
}

function sweep() {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, s] of sessions) if (s.lastActivity < cutoff) sessions.delete(id);
}
setInterval(sweep, SWEEP_MS).unref();

function count() {
  return sessions.size;
}

module.exports = { get, peek, remove, clearConsultation, count, TTL_MS };
