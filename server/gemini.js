// Gemini (free tier) via the official @google/genai SDK and the key pool.
// Every call uses structured output (responseMimeType JSON + responseSchema) and
// validates the parsed JSON in code; invalid output is retried once.
const fs = require("fs");
const path = require("path");
const { GoogleGenAI, Type } = require("@google/genai");
const config = require("./config");
const { KeyPool } = require("./keyPool");
const languages = require("./data/languages.json");

const PROMPTS = Object.fromEntries(["consultation", "question", "strip", "translate"].map((name) =>
  [name, fs.readFileSync(path.join(__dirname, "prompts", `${name}.md`), "utf8")]));

class ModelOutputError extends Error {
  constructor(message) {
    super(message);
    this.code = "bad_model_output";
  }
}

/** Map an SDK error to a pool action. */
function classify(err) {
  const status = err?.status ?? err?.code;
  const msg = String(err?.message || "");
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(msg)) {
    return /per.?day|PerDay|daily/i.test(msg) ? "rate_day" : "rate";
  }
  if ((status === 400 && /API key not valid|API_KEY_INVALID/i.test(msg)) || status === 401 || status === 403) {
    return "invalid";
  }
  return "other";
}

const pool = new KeyPool("gemini", config.gemini.keys, {
  makeClient: (apiKey) => new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } }),
  classify,
});

/** Set by limits.js (M6) to count provider calls against the daily cap. */
const hooks = { beforeCall: null };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Gemini sometimes answers 503 "high demand" / 500 for a few seconds. Those are not quota
 * problems: wait briefly and try again (up to 2 more times) before giving up.
 */
async function withOverloadRetry(fn) {
  const delays = [1500, 4000];
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const status = err?.status;
      const transient = status === 503 || status === 500 || /UNAVAILABLE|overloaded|high demand/i.test(String(err?.message));
      if (!transient || i >= delays.length) throw err;
      console.warn(`[gemini] temporary ${status || "error"}; retrying in ${delays[i]} ms`);
      await sleep(delays[i]);
    }
  }
}

function langName(code) {
  const l = languages[code];
  return l ? `${l.name} (${code})` : code;
}

/**
 * One structured-output call. `check(obj)` returns an error string or null.
 * @returns parsed + validated object
 */
async function generateJson({ prompt, parts, schema, check, model = config.gemini.textModel }) {
  if (!model) throw new ModelOutputError("GEMINI_TEXT_MODEL is not set");
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    hooks.beforeCall?.("gemini");
    const started = Date.now();
    const request = (m) => pool.call((client) => client.models.generateContent({
      model: m,
      contents: [{ role: "user", parts }],
      config: {
        systemInstruction: prompt,
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema: schema,
      },
    }));
    let res;
    try {
      res = await withOverloadRetry(() => request(model));
    } catch (err) {
      // Main model still overloaded after retries: try the optional fallback model once.
      const fallback = config.gemini.fallbackModel;
      if (!fallback || fallback === model || !(err?.status === 503 || err?.status === 500)) throw err;
      console.warn(`[gemini] ${model} overloaded; using fallback model`);
      res = await request(fallback);
    }
    console.log(`[gemini] ${model} ok in ${Date.now() - started} ms`);
    try {
      const obj = JSON.parse(res.text || "");
      const problem = check ? check(obj) : null;
      if (!problem) return obj;
      lastError = problem;
    } catch {
      lastError = "invalid JSON";
    }
    console.warn(`[gemini] output rejected (${lastError}); ${attempt === 0 ? "retrying once" : "giving up"}`);
  }
  throw new ModelOutputError(lastError);
}

// ---- Schemas ------------------------------------------------------------------

const S = (type, extra = {}) => ({ type, ...extra });
const str = (nullable = false) => S(Type.STRING, nullable ? { nullable: true } : {});
const int = () => S(Type.INTEGER, { nullable: true });
/** { text, source_quote } — every fact carries the doctor's exact words. */
const sourced = S(Type.OBJECT, {
  properties: { text: str(), source_quote: str() },
  required: ["text", "source_quote"],
});

const CONSULTATION_SCHEMA = S(Type.OBJECT, {
  properties: {
    messageType: S(Type.STRING, { enum: ["consultation", "question", "greeting", "other"] }),
    transcript: str(),
    detectedLanguage: str(),
    instructions: S(Type.OBJECT, {
      properties: {
        medicines: S(Type.ARRAY, {
          items: S(Type.OBJECT, {
            properties: {
              name: str(), spoken_as: str(), description: str(true), dose: str(true),
              times_per_day: int(),
              timing: S(Type.ARRAY, { items: S(Type.STRING, { enum: ["morning", "afternoon", "evening", "night"] }) }),
              food: S(Type.STRING, { enum: ["before", "after"], nullable: true }),
              days: int(), when_needed: S(Type.BOOLEAN), notes: str(true),
              source_quote: str(), confidence: S(Type.STRING, { enum: ["high", "low"] }),
            },
            required: ["name", "spoken_as", "times_per_day", "timing", "food", "days", "when_needed", "source_quote", "confidence"],
            propertyOrdering: ["name", "spoken_as", "description", "dose", "times_per_day", "timing", "food", "days", "when_needed", "notes", "source_quote", "confidence"],
          }),
        }),
        avoid: S(Type.ARRAY, { items: sourced }),
        warning_signs: S(Type.ARRAY, { items: sourced }),
        follow_up: S(Type.OBJECT, {
          nullable: true,
          properties: { when: str(), days_from_today: int(), source_quote: str() },
          required: ["when", "source_quote"],
        }),
        other_instructions: S(Type.ARRAY, { items: sourced }),
        unclear: S(Type.ARRAY, { items: str() }),
      },
      required: ["medicines", "avoid", "warning_signs", "follow_up", "other_instructions", "unclear"],
    }),
    explanation: S(Type.OBJECT, {
      properties: {
        language: str(),
        sentences: S(Type.ARRAY, { items: sourced }),
        closing: S(Type.STRING, {
          description: "Only if the patient's language is not Hindi or English: these two lines translated into it — 'Dawai lene ke baad patte ki photo bhejiye, main mila doonga. Kuch poochna ho toh mic dabakar boliye.'",
        }),
      },
      required: ["language", "sentences"],
    }),
    card: S(Type.OBJECT, {
      properties: { lines: S(Type.ARRAY, { items: str() }), follow_up_line: str(true) },
      required: ["lines"],
    }),
  },
  required: ["messageType", "transcript", "detectedLanguage", "instructions", "explanation", "card"],
  propertyOrdering: ["messageType", "transcript", "detectedLanguage", "instructions", "explanation", "card"],
});

function checkConsultation(o) {
  if (typeof o?.transcript !== "string") return "missing transcript";
  if (!Array.isArray(o?.instructions?.medicines)) return "missing medicines";
  if (!Array.isArray(o?.explanation?.sentences)) return "missing script sentences";
  return null;
}

const QUESTION_SCHEMA = S(Type.OBJECT, {
  properties: {
    messageType: S(Type.STRING, { enum: ["question", "new_consultation", "yes", "no", "greeting", "other"] }),
    questionText: str(), detectedLanguage: str(),
    clarity: S(Type.STRING, { enum: ["clear", "unclear"] }),
    covered: S(Type.BOOLEAN), answer: str(), source_quote: str(), confirmQuestion: str(true),
  },
  required: ["messageType", "questionText", "detectedLanguage", "clarity", "covered", "answer", "source_quote"],
  propertyOrdering: ["messageType", "questionText", "detectedLanguage", "clarity", "covered", "answer", "source_quote", "confirmQuestion"],
});

const STRIP_SCHEMA = S(Type.OBJECT, {
  properties: {
    photo_type: S(Type.STRING, { enum: ["medicine_strip", "medicine_box", "handwritten_prescription", "other"] }),
    readable: S(Type.BOOLEAN),
    names_read: S(Type.ARRAY, { items: str() }),
  },
  required: ["photo_type", "readable", "names_read"],
});

const TRANSLATE_SCHEMA = S(Type.OBJECT, { properties: { text: str() }, required: ["text"] });
const TRANSCRIBE_SCHEMA = S(Type.OBJECT, {
  properties: { text: str(), detectedLanguage: str() },
  required: ["text", "detectedLanguage"],
});

// ---- Calls ----------------------------------------------------------------------

const audioPart = (wav) => ({ inlineData: { mimeType: "audio/wav", data: wav.toString("base64") } });

/**
 * Transcript + extraction + explanation in ONE call (quota saver).
 * Pass `wav` (16 kHz mono WAV) or `transcript` (from Wispr).
 */
function processConsultation({ wav, transcript, patientLanguage = null }) {
  const langNote = patientLanguage
    ? `Patient's language (chosen by the patient): ${langName(patientLanguage)}. Write explanation sentences, card lines, notes and avoid/warning/other texts in this language${patientLanguage === "hi" || patientLanguage === "en" ? "" : ", in its native script (not Roman letters)"}, and set explanation.language to "${patientLanguage}".`
    : "The patient has not chosen a language: write explanation sentences, card lines, notes and avoid/warning/other texts in the language the PATIENT speaks in the recording (Hindi/Hinglish in Roman script; any other Indian language in its native script), and set explanation.language to that ISO 639-1 code.";
  const parts = [
    { text: langNote },
    wav ? audioPart(wav) : { text: `Consultation transcript:\n${transcript}\n\n(Use this transcript as-is for the "transcript" field.)` },
  ];
  return generateJson({ prompt: PROMPTS.consultation, parts, schema: CONSULTATION_SCHEMA, check: checkConsultation });
}

/** Answer a patient's question from the consultation only. Pass `wav` or `text`. */
function answerQuestion({ wav, text, transcript, instructions, language = null }) {
  const parts = [
    { text: `${language ? `The patient chose ${langName(language)}: write answer and confirmQuestion in ${langName(language)}.` : "Write answer and confirmQuestion in the same language the patient used for this question."}\n\nConsultation transcript:\n${transcript}\n\nDoctor's instructions (extracted, JSON):\n${JSON.stringify(instructions)}` },
    wav ? { text: "The patient's question is in this audio:" } : { text: `The patient's question: ${text}` },
  ];
  if (wav) parts.push(audioPart(wav));
  return generateJson({
    prompt: PROMPTS.question, parts, schema: QUESTION_SCHEMA,
    check: (o) => (typeof o?.covered === "boolean" && typeof o?.questionText === "string" ? null : "missing fields"),
  });
}

/** Read printed medicine names from a strip/box photo. */
function readStrip({ image, mimeType, prescribedNames }) {
  const parts = [
    { text: `Medicines the doctor prescribed (for reference only): ${prescribedNames.join(", ") || "none"}` },
    { inlineData: { mimeType, data: image.toString("base64") } },
  ];
  return generateJson({
    prompt: PROMPTS.strip, parts, schema: STRIP_SCHEMA,
    check: (o) => (Array.isArray(o?.names_read) ? null : "missing names_read"),
  });
}

/** Faithful translation of a composed Hindi sentence into another language. */
async function translate(text, language) {
  const out = await generateJson({
    prompt: PROMPTS.translate,
    parts: [{ text: `Target language: ${langName(language)}\n\nText:\n${text}` }],
    schema: TRANSLATE_SCHEMA,
    check: (o) => (typeof o?.text === "string" && o.text.trim() ? null : "empty translation"),
  });
  return out.text.trim();
}

/** Letters of Arabic and Indian scripts (the shared danda । ॥ excluded). */
const FOREIGN = /[؀-ۿऀ-ॣ०-෿]/g;

/** Response schema mirroring a JSON object whose leaves are strings. */
function stringTreeSchema(v) {
  if (typeof v === "string") return S(Type.STRING);
  const keys = Object.keys(v);
  return S(Type.OBJECT, {
    properties: Object.fromEntries(keys.map((k) => [k, stringTreeSchema(v[k])])),
    required: keys,
    propertyOrdering: keys,
  });
}

/** Every string leaf, with its path (for checks). */
function leaves(v, p = "") {
  return typeof v === "string" ? [[p, v]] : Object.entries(v).flatMap(([k, x]) => leaves(x, `${p}.${k}`));
}

/**
 * Translate every string in a JSON object (used once, offline, by scripts/translate-copy.js
 * to produce the interface in more Indian languages). Placeholders must survive.
 */
async function translateJson(obj, language, { script = null } = {}) {
  const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  const scriptName = { hi: "Devanagari", pa: "Gurmukhi", ta: "Tamil", bn: "Bengali", te: "Telugu", kn: "Kannada", ml: "Malayalam", gu: "Gujarati", mr: "Devanagari", or: "Odia" }[language];
  return generateJson({
    prompt: PROMPTS.translate,
    parts: [{
      text: `Target language: ${langName(language)}${scriptName ? ` — write it in the ${scriptName} script only` : ""}\n\nTranslate EVERY string value in this JSON into the target language, in its own script, keeping the same friendly and respectful tone. Do not translate or change: the keys, emojis, numbers, medicine names, placeholders like {n} {date} {when}, and the words 108, Chrome, Edge, WhatsApp, AI, MB, Live AI. Return the same JSON structure.\n\n${JSON.stringify(obj)}`,
    }],
    schema: stringTreeSchema(obj),
    check: (o) => {
      const want = new Map(leaves(obj));
      for (const [p, s] of leaves(o)) {
        if (!s.trim()) return `empty ${p}`;
        if (placeholders(s) !== placeholders(want.get(p) || "")) return `placeholder changed in ${p}`;
        // Text with letters must actually be in the target script, with no letters from any
        // other Indian or Arabic script mixed in (a common translation glitch). Retried once.
        if (script && /\p{L}{3,}/u.test(s.replace(/[A-Za-z0-9]+/g, "")) && !script.test(s)) return `wrong script in ${p}`;
        if (script && [...s.matchAll(FOREIGN)].some((m) => !script.test(m[0]))) return `mixed script in ${p}`;
      }
      return null;
    },
  });
}

/** Standalone transcription (only used when needed; consultations use processConsultation). */
function transcribe(wav, languageCodes = ["hi", "en"]) {
  return generateJson({
    prompt: `Transcribe the audio exactly as spoken. Expected languages: ${languageCodes.join(", ")}. Write Hindi/Hinglish in Roman script and keep English medicine names in English. Return { "text", "detectedLanguage" } where detectedLanguage is an ISO 639-1 code.`,
    parts: [audioPart(wav)],
    schema: TRANSCRIBE_SCHEMA,
    check: (o) => (typeof o?.text === "string" ? null : "missing text"),
  });
}

/**
 * Gemini TTS (only if GEMINI_TTS_MODEL is set). Returns a WAV file (24 kHz mono 16-bit).
 * Gemini 3.8 TTS models use the Interactions API (docs checked 29 Nov 2026:
 * https://aistudio.google.com/docs/speech-generation) — the older
 * generateContent + speechConfig shape is rejected with 400.
 * Voice "Charon" (male), matching the assistant's masculine verb forms ("doonga").
 */
async function speak(text) {
  if (!config.gemini.ttsModel) return null;
  hooks.beforeCall?.("gemini-tts");
  const res = await pool.call((client) => client.interactions.create({
    model: config.gemini.ttsModel,
    input: [{ type: "user_input", content: [{ type: "text", text }] }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice: "Charon" }] },
  }));
  const data = res.output_audio?.data;
  return data ? Buffer.from(data, "base64") : null;
}

function counts() {
  return pool.counts();
}

module.exports = {
  processConsultation, answerQuestion, readStrip, translate, translateJson, transcribe, speak,
  counts, hooks, ModelOutputError, classify,
};
