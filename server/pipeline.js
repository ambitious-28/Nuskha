// All business logic, shared by the web API (routes/api.js) and WhatsApp (whatsapp.js).
// Safety rules are enforced HERE in code, not left to the model:
//   - emergency words are checked before/after every AI step,
//   - nothing reaches the user without a source quote found in the transcript,
//   - fixed lines are used for everything the doctor didn't cover.
const crypto = require("crypto");
const audio = require("./audio");
const gemini = require("./gemini");
const stt = require("./stt");
const wispr = require("./wispr");
const tts = require("./tts");
const sessions = require("./sessions");
const safety = require("./safety");
const validate = require("./validate");
const copy = require("./copy");

const MAX_SECONDS = 6 * 60;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Error with an HTTP status and a stable code for the client. */
class PipelineError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// Small in-memory result caches (the sample consultation/photos hit these and cost no quota).
const consultationCache = new Map(); // sha256(wav)+lang → validated result (without audio)
const stripReadCache = new Map();    // sha256(image) → raw readStrip output
function remember(map, key, value, max = 200) {
  if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
}

// ---- Pre-computed sample (scripts/generate-samples.js) -----------------------------------
// The "Use sample consultation" flow is answered from committed files: no AI quota is used.
const fs = require("fs");
const path = require("path");
const SAMPLES_DIR = path.join(__dirname, "..", "public", "samples");
const sample = { result: null, answers: new Map() };

function loadJsonFile(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(SAMPLES_DIR, name), "utf8"));
  } catch {
    return null;
  }
}

function seedSamples() {
  if (process.env.DNKB_NO_SEED) return;
  const r = loadJsonFile("sample-result.json");
  if (r?.inputSha256 && r.explanation?.audioUrl) sample.result = r;
  for (const kind of ["correct", "wrong"]) {
    const s = loadJsonFile(`strip-${kind}.json`);
    if (s?.imageSha256 && s.read) stripReadCache.set(s.imageSha256, s.read);
  }
  for (const a of loadJsonFile("sample-answers.json") || []) {
    // Confirmation questions need a live follow-up (Haan/Nahi), so they are not pre-computed.
    if (a?.question && a.text && !a.needsConfirmation) sample.answers.set(safety.normalize(a.question), a);
  }
  if (sample.result) console.log(`[samples] seeded: consultation, ${stripReadCache.size} strip photo(s), ${sample.answers.size} answer(s)`);
}

/** Helpers for the sample generator. */
function peekStripRead(sha) {
  return stripReadCache.get(sha) || null;
}
function sessionMedicine(sessionId, name) {
  return sessions.peek(sessionId)?.instructions?.medicines.find((m) => m.name === name) || null;
}

// ---- Helpers ------------------------------------------------------------------------

/** Base64 + mime → Buffer, with basic checks. */
function decode(b64, what = "audio") {
  if (typeof b64 !== "string" || !b64) throw new PipelineError(400, `missing_${what}`, `No ${what} received.`);
  const buf = Buffer.from(b64, "base64");
  if (!buf.length) throw new PipelineError(400, `bad_${what}`, `Could not read the ${what}.`);
  return buf;
}

/** Any recording → validated 16 kHz WAV + durations. */
async function prepareAudio(b64, mimeType, { minSeconds = 1 } = {}) {
  let wav;
  try {
    wav = await audio.toWav16k(decode(b64, "audio"), mimeType);
  } catch (err) {
    if (err instanceof PipelineError) throw err;
    throw new PipelineError(400, "bad_audio", "Could not play this recording.");
  }
  const seconds = await audio.durationSeconds(wav);
  if (seconds > MAX_SECONDS) throw new PipelineError(400, "audio_too_long", "Recording is longer than 6 minutes.");
  if (seconds < minSeconds) throw new PipelineError(400, "audio_too_short", "Recording is too short.");
  return { wav, seconds, voiced: audio.voicedSeconds(wav) };
}

/** Attach TTS audio to a dynamic reply: { text } → { text, audio: { base64, mimeType } | null }. */
async function withVoice(text, language) {
  const fixed = copy.findFixedLine(text);
  if (fixed) return copy.fixedReply(fixed.key, fixed.lang); // pre-generated file, never a provider
  const out = await tts.synthesize(text, language);
  return { text, audio: out ? { base64: out.buffer.toString("base64"), mimeType: out.mimeType } : null };
}

/** Script-based language guess for typed text. Roman script → Hindi (Hinglish default). */
function detectTextLanguage(text) {
  const t = String(text || "");
  const ranges = [
    [/[ঀ-৿]/, "bn"], [/[਀-੿]/, "pa"], [/[઀-૿]/, "gu"],
    [/[଀-୿]/, "or"], [/[஀-௿]/, "ta"], [/[ఀ-౿]/, "te"],
    [/[ಀ-೿]/, "kn"], [/[ഀ-ൿ]/, "ml"], [/[؀-ۿ]/, "ur"],
    [/[ऀ-ॿ]/, "hi"],
  ];
  for (const [re, code] of ranges) if (re.test(t)) return code;
  return "hi";
}

function normaliseLanguage(code) {
  const c = String(code || "").toLowerCase().split(/[-_]/)[0];
  return copy.languages[c] ? c : null;
}

const emergencyReply = (language) => ({ emergency: true, reply: copy.fixedReply("emergency", language) });

// Unicode script of each language (for checking a reply is really written in it).
const SCRIPT = {
  bn: /[ঀ-৿]/, pa: /[਀-੿]/, gu: /[઀-૿]/, or: /[଀-୿]/,
  ta: /[஀-௿]/, te: /[ఀ-౿]/, kn: /[ಀ-೿]/, ml: /[ഀ-ൿ]/,
  mr: /[ऀ-ॿ]/, ur: /[؀-ۿ]/,
};
const HINDI_WORDS = /\b(hai|hain|ki|ka|ke|nahi|leni|lena|mein|aap|tha|kaunsi|goli|dawai)\b/i;

/**
 * Models often answer in the transcript's language instead of the language the patient
 * asked in. If the reply isn't in `language`, translate it faithfully (one small call).
 */
async function inLanguage(text, language) {
  const needs = language === "en" ? HINDI_WORDS.test(text) : SCRIPT[language] ? !SCRIPT[language].test(text) : false;
  if (!needs) return text;
  try {
    return await gemini.translate(text, language);
  } catch {
    return text;
  }
}

/**
 * True if this text should be in `re`'s script but is written in Roman letters or in
 * another Indian script (e.g. Devanagari inside a Punjabi card).
 */
function wrongScript(text, re) {
  if (typeof text !== "string" || re.test(text)) return false;
  return /[a-z]{3,}/i.test(text) || /[ऀ-෿]/.test(text);
}

/**
 * Patients who chose e.g. Punjabi must get Gurmukhi, not Romanised Punjabi. Any explanation
 * sentence or card text still in Roman letters is translated (one batched, faithful call).
 * Medicine names stay in English; the doctor's meaning is unchanged.
 */
async function fixScript(result, lang) {
  const re = SCRIPT[lang];
  if (!re) return result;
  const ins = result.instructions;
  const sentences = result.explanation.script.split(/(?<=[.?!।])\s+/);
  const todo = {};
  sentences.forEach((s, i) => { if (wrongScript(s, re)) todo[`s${i}`] = s; });
  ins.medicines.forEach((m, i) => { if (wrongScript(m.notes, re)) todo[`n${i}`] = m.notes; });
  for (const [g, list] of [["a", ins.avoid], ["w", ins.warning_signs], ["o", ins.other_instructions || []]]) {
    list.forEach((x, i) => { if (wrongScript(x.text, re)) todo[`${g}${i}`] = x.text; });
  }
  if (ins.follow_up && wrongScript(ins.follow_up.when, re)) todo.f = ins.follow_up.when;
  if (!Object.keys(todo).length) return result;

  let tr;
  try {
    tr = await gemini.translateJson(todo, lang, { script: re });
  } catch {
    return result; // keep the original text rather than fail the whole step
  }
  sentences.forEach((s, i) => { if (tr[`s${i}`]) sentences[i] = tr[`s${i}`]; });
  ins.medicines.forEach((m, i) => { if (tr[`n${i}`]) m.notes = tr[`n${i}`]; });
  for (const [g, list] of [["a", ins.avoid], ["w", ins.warning_signs], ["o", ins.other_instructions || []]]) {
    list.forEach((x, i) => { if (tr[`${g}${i}`]) x.text = tr[`${g}${i}`]; });
  }
  if (tr.f) ins.follow_up.when = tr.f;
  console.log(`[consultation] ${Object.keys(todo).length} text(s) rewritten in ${lang} script`);
  result.explanation.script = sentences.join(" ");
  result.card = validate.buildCard(ins, lang);
  return result;
}

/** Keep at most two sentences. */
function twoSentences(text) {
  const parts = String(text || "").trim().split(/(?<=[.?!।])\s+/).filter(Boolean);
  return parts.slice(0, 2).join(" ");
}

// ---- Greeting -------------------------------------------------------------------------

/** First message: detect language, reply with the greeting (fixed line). */
async function greet({ sessionId, audioBase64, mimeType, text, channel = "web" }) {
  const session = sessions.get(sessionId, channel);
  let language = session.language;
  let heard = text || "";
  if (!language) {
    if (audioBase64) {
      const { wav, voiced } = await prepareAudio(audioBase64, mimeType, { minSeconds: 0.5 });
      if (voiced >= 0.5) {
        const out = await stt.transcribe(wav, { kind: "question", languages: ["hi", "en", "bn", "ta", "te", "mr", "gu", "kn", "ml", "pa"] });
        heard = out.text;
        language = normaliseLanguage(out.detectedLanguage);
      }
    } else if (text) {
      language = detectTextLanguage(text);
    }
    session.language = language || "hi";
  }
  if (heard && safety.isEmergency(heard)) return { language: session.language, ...emergencyReply(session.language) };
  return { language: session.language, reply: copy.fixedReply("greeting", session.language) };
}

// ---- Consultation ------------------------------------------------------------------------

/** Remember the patient's explicit language choice (language chip / WhatsApp command). */
function applyLanguageChoice(session, patientLanguage) {
  const chosen = normaliseLanguage(patientLanguage);
  if (chosen) {
    session.language = chosen;
    session.languageChosen = true;
  }
  return session.languageChosen ? session.language : null;
}

/** Follow the language the person actually spoke, unless they explicitly chose one. */
function followSpokenLanguage(session, detected) {
  const d = normaliseLanguage(detected);
  if (d && !session.languageChosen) session.language = d;
  return session.language || "hi";
}

/**
 * Any voice message sent before (or instead of) a consultation. The AI decides what it
 * is: a consultation is explained; a greeting or a question gets the right guidance.
 */
async function processConsultation({ sessionId, audioBase64, mimeType, patientLanguage, channel = "web" }) {
  const session = sessions.get(sessionId, channel);
  const chosen = applyLanguageChoice(session, patientLanguage);
  let language = chosen || session.language || "hi";

  // The committed sample recording: answer from the pre-computed result (no AI call).
  const s = sample.result;
  if (s && (!chosen || chosen === s.explanation.language) && sha256(decode(audioBase64, "audio")) === s.inputSha256) {
    console.log("[consultation] sample recording → pre-computed result");
    session.transcript = s.transcript;
    session.instructions = s.instructions;
    session.consultationAt = Date.now();
    session.pendingQuestion = null;
    if (!chosen) session.language = s.explanation.language;
    const date = s.instructions.follow_up?.days_from_today ? validate.istDatePlus(s.instructions.follow_up.days_from_today) : null;
    return {
      messageType: "consultation", language: session.language,
      transcript: s.transcript, detectedLanguage: s.detectedLanguage, instructions: s.instructions,
      explanation: { script: s.explanation.script, language: s.explanation.language, audioUrl: s.explanation.audioUrl },
      card: { ...s.card, follow_up_line: s.card.follow_up_line && date ? s.card.follow_up_line.replace("{date}", validate.shortDate(date)) : s.card.follow_up_line },
      needsRetry: false, source: "sample",
    };
  }

  const { wav, voiced } = await prepareAudio(audioBase64, mimeType, { minSeconds: 1 });
  const reply = (key, messageType = "other") => ({
    messageType, language,
    transcript: "", detectedLanguage: null,
    instructions: { medicines: [], avoid: [], warning_signs: [], follow_up: null, unclear: [] },
    explanation: { script: copy.line(key, language), language, ...copy.fixedReply(key, language) },
    reply: copy.fixedReply(key, language),
    card: { lines: [], follow_up_line: null },
    needsRetry: key === "retry", source: "live",
  });

  // Silence / no speech: answer without any AI call (models invent consultations from silence).
  if (voiced != null && voiced < validate.MIN_VOICED_SECONDS) {
    console.log("[consultation] no speech detected; retry without AI call");
    return reply("retry");
  }

  const cacheKey = `${sha256(wav)}:${chosen || "auto"}`;
  let result = consultationCache.get(cacheKey);
  if (result) {
    console.log("[consultation] cache hit");
  } else {
    let raw;
    if (wispr.enabled()) {
      // Wispr transcript → Gemini on text.
      const heard = await stt.transcribe(wav, { kind: "consultation", languages: ["hi", "en"] });
      raw = await gemini.processConsultation({ transcript: heard.text, patientLanguage: chosen });
      raw.transcript = heard.text;
    } else {
      raw = await gemini.processConsultation({ wav, patientLanguage: chosen });
    }
    const spoken = normaliseLanguage(raw.detectedLanguage);

    // Not a consultation (a greeting, a question, …): guide the person instead of "not heard".
    const meds = raw.instructions?.medicines || [];
    if (raw.messageType && raw.messageType !== "consultation" && !meds.length) {
      language = followSpokenLanguage(session, spoken);
      console.log(`[consultation] message understood as ${raw.messageType}`);
      if (raw.messageType === "question") return reply("no_consultation", "question");
      if (raw.messageType === "greeting") return reply("greeting", "greeting");
      return reply("retry");
    }

    const outLang = chosen || normaliseLanguage(raw.explanation?.language) || spoken || language;
    const checked = validate.validateConsultation(raw, outLang, { voicedSecs: voiced });
    if (checked.dropped) console.log(`[consultation] validation dropped ${checked.dropped} item(s)`);
    result = checked.result;
    if (!result.needsRetry) result = await fixScript(result, result.explanation.language || outLang);
    if (!result.needsRetry) remember(consultationCache, cacheKey, result);
  }

  if (result.needsRetry) return reply("retry");

  // Save to session (only the doctor's validated instructions + transcript; 24 h, memory only).
  language = chosen || followSpokenLanguage(session, result.explanation.language);
  session.transcript = result.transcript;
  session.instructions = result.instructions;
  session.consultationAt = Date.now();
  session.pendingQuestion = null;

  const voice = await withVoice(result.explanation.script, result.explanation.language);
  return {
    messageType: "consultation",
    language,
    transcript: result.transcript,
    detectedLanguage: result.detectedLanguage,
    instructions: result.instructions,
    explanation: { script: result.explanation.script, language: result.explanation.language, audio: voice.audio || null },
    card: result.card,
    needsRetry: false,
    source: "live",
  };
}

// ---- Questions ------------------------------------------------------------------------------

async function answerQuestion({ sessionId, audioBase64, mimeType, text, patientLanguage, channel = "web" }) {
  const session = sessions.get(sessionId, channel);
  applyLanguageChoice(session, patientLanguage);
  let language = session.language || "hi";
  const fixed = (key, extra = {}) => ({
    questionText: extra.questionText ?? (text || ""), reply: copy.fixedReply(key, language), language,
    needsConfirmation: false, emergency: key === "emergency", covered: false, ...extra,
  });

  // Typed/recognised text: emergency check in code FIRST, before anything else.
  if (text && safety.isEmergency(text)) return fixed("emergency", { questionText: text });
  if (!session.instructions) return fixed("no_consultation");

  // Get the question as text when we must look at it before the model (pending yes/no, Wispr).
  let wav = null;
  if (audioBase64) {
    ({ wav } = await prepareAudio(audioBase64, mimeType, { minSeconds: 0.5 }));
    if (session.pendingQuestion || wispr.enabled()) {
      text = (await stt.transcribe(wav, { kind: "question", languages: [language, "en"] })).text;
      wav = null;
      if (safety.isEmergency(text)) return fixed("emergency", { questionText: text });
    }
  }

  // A sample question about the sample consultation: pre-computed answer (no AI call).
  const seeded = text && !session.pendingQuestion && sample.result && session.transcript === sample.result.transcript
    && sample.answers.get(safety.normalize(text));
  if (seeded && !session.languageChosen) {
    return {
      questionText: text, language,
      reply: { text: seeded.text, audioUrl: seeded.audioUrl },
      needsConfirmation: false, emergency: Boolean(seeded.emergency), covered: Boolean(seeded.covered),
    };
  }

  // Pending confirmation ("Aap ye pooch rahe hain ki…?").
  let confirmed = false;
  if (session.pendingQuestion && text) {
    const pending = session.pendingQuestion;
    session.pendingQuestion = null;
    if (safety.isYes(text)) {
      text = pending.text;
      confirmed = true;
    } else if (safety.isNo(text)) {
      return fixed("ask_again", { questionText: text });
    }
  }

  const out = await gemini.answerQuestion({
    wav, text, transcript: session.transcript, instructions: session.instructions,
    language: session.languageChosen ? session.language : null,
  });
  const questionText = out.questionText || text || "";
  language = followSpokenLanguage(session, out.detectedLanguage);

  // Code rules after the call.
  if (safety.isEmergency(questionText)) return fixed("emergency", { questionText });

  // Understand what the message is before treating it as a question.
  if (out.messageType === "new_consultation") {
    return fixed("new_consultation_confirm", { questionText, suggestNewConsultation: true });
  }
  if (!confirmed && ["greeting", "yes", "no", "other"].includes(out.messageType)) {
    return fixed("ask_question", { questionText });
  }

  if (out.clarity === "unclear" && !confirmed && out.confirmQuestion) {
    session.pendingQuestion = { text: questionText, at: Date.now() };
    return {
      questionText, language, reply: await withVoice(await inLanguage(twoSentences(out.confirmQuestion), language), language),
      needsConfirmation: true, emergency: false, covered: false,
    };
  }

  const sourceOk = out.covered && out.source_quote && validate.quoteFound(out.source_quote, session.transcript);
  if (!sourceOk || !String(out.answer || "").trim()) {
    if (out.covered && !sourceOk) console.log("[question] model answer rejected: source quote not in transcript");
    return fixed("not_covered", { questionText });
  }

  return {
    questionText, language,
    reply: await withVoice(await inLanguage(twoSentences(out.answer), language), language),
    needsConfirmation: false, emergency: false, covered: true,
  };
}

// ---- Strip photo -----------------------------------------------------------------------------

async function checkStrip({ sessionId, imageBase64, mimeType, channel = "web" }) {
  const session = sessions.get(sessionId, channel);
  const language = session.language || "hi";
  if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(String(mimeType || ""))) {
    throw new PipelineError(400, "bad_image", "Please send a photo (JPG or PNG).");
  }
  const image = decode(imageBase64, "image");
  if (image.length > MAX_IMAGE_BYTES) throw new PipelineError(400, "image_too_large", "Photo is larger than 5 MB.");

  const base = { photoType: null, namesRead: [], matched: [], unmatched: [], allMatch: false, warning: false };
  if (!session.instructions) return { ...base, reply: copy.fixedReply("no_consultation", language) };

  const meds = session.instructions.medicines;
  const key = sha256(image);
  let read = stripReadCache.get(key);
  if (!read) {
    read = await gemini.readStrip({ image, mimeType, prescribedNames: meds.map((m) => m.name) });
    remember(stripReadCache, key, read);
  }
  const names = (read.names_read || []).map((n) => String(n).trim()).filter(Boolean);
  const photo = { ...base, photoType: read.photo_type, namesRead: names };

  // The code decides the result, not the model.
  if (read.photo_type === "handwritten_prescription" && (!read.readable || !names.length)) {
    return { ...photo, reply: copy.fixedReply("handwritten_unreadable", language) };
  }
  if (read.photo_type === "other" || !names.length) {
    return { ...photo, reply: copy.fixedReply("photo_unclear", language) };
  }

  const { matched, unmatched } = validate.matchStripNames(names, meds);
  const matchedOut = matched.map((m) => ({ read: m.read, prescribed: m.prescribed }));

  let text;
  if (unmatched.length) {
    text = copy.stripMismatchText(unmatched, language);
  } else {
    // Unique prescribed medicines seen in the photo, in prescription order.
    const seen = meds.filter((m) => matched.some((x) => x.medicine === m));
    text = copy.stripCorrectText(seen, language);
  }
  // The "sahi hain" template exists in Hindi/English: translate it for other languages
  // (the mismatch warning already uses the translated fixed line).
  if (!unmatched.length && language !== "hi" && language !== "en") {
    try {
      text = await gemini.translate(text, language);
    } catch {
      /* keep the Hindi sentence */
    }
  }
  return {
    ...photo, matched: matchedOut, unmatched, allMatch: unmatched.length === 0,
    warning: unmatched.length > 0,
    reply: await withVoice(text, language),
  };
}

// ---- Misc -----------------------------------------------------------------------------------

async function speak({ text, language }) {
  const t = String(text || "").trim().slice(0, 1200);
  if (!t) throw new PipelineError(400, "missing_text", "No text given.");
  const out = await tts.synthesize(t, normaliseLanguage(language) || "hi");
  return out ? { audioBase64: out.buffer.toString("base64"), mimeType: out.mimeType } : { audioBase64: null };
}

function reminderPreview({ sessionId }) {
  const session = sessions.peek(sessionId);
  return copy.fixedReply("reminder", session?.language || "hi");
}

function reset({ sessionId }) {
  sessions.remove(sessionId);
  return { ok: true };
}

seedSamples();

module.exports = {
  greet, processConsultation, answerQuestion, checkStrip, speak, reminderPreview, reset,
  detectTextLanguage, normaliseLanguage, PipelineError, withVoice, peekStripRead, sessionMedicine,
};
