// /api/* POST handlers: validate the request, call the pipeline, map errors.
// Thin on purpose — all logic lives in pipeline.js.
const express = require("express");
const crypto = require("crypto");
const pipeline = require("../pipeline");
const { AllKeysExhausted } = require("../keyPool");

const router = express.Router();

const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;

function requireSession(req) {
  const id = req.body?.sessionId;
  if (typeof id !== "string" || !SESSION_ID.test(id)) {
    throw new pipeline.PipelineError(400, "bad_session", "Missing or invalid sessionId.");
  }
  return id;
}

/** Wrap a handler: JSON in, JSON out, errors mapped to { error, message }. */
const handle = (name, fn) => async (req, res) => {
  const started = Date.now();
  try {
    const out = await fn(req.body || {}, req);
    console.log(`[api] ${name} ok in ${Date.now() - started} ms`);
    res.json(out);
  } catch (err) {
    if (err instanceof pipeline.PipelineError) {
      console.log(`[api] ${name} ${err.status} ${err.code}`);
      return res.status(err.status).json({ error: err.code, message: err.message });
    }
    if (err instanceof AllKeysExhausted || err?.code === "daily_limit") {
      console.warn(`[api] ${name} 429 daily_limit`);
      return res.status(429).json({ error: "daily_limit", message: "Today's free AI limit is used up." });
    }
    // Provider/network/model failure: never expose details.
    console.error(`[api] ${name} failed: ${err?.code || err?.status || err?.name}`);
    res.status(503).json({ error: "busy", message: "The AI service is busy. Please try again in a minute." });
  }
};

router.post("/session", (req, res) => res.json({ sessionId: crypto.randomUUID() }));

router.post("/greet", handle("greet", (b) => pipeline.greet({
  sessionId: requireSession({ body: b }), audioBase64: b.audioBase64, mimeType: b.mimeType, text: b.text,
})));

router.post("/consultation", handle("consultation", (b) => pipeline.processConsultation({
  sessionId: requireSession({ body: b }), audioBase64: b.audioBase64, mimeType: b.mimeType, patientLanguage: b.patientLanguage,
})));

router.post("/check-strip", handle("check-strip", (b) => pipeline.checkStrip({
  sessionId: requireSession({ body: b }), imageBase64: b.imageBase64, mimeType: b.mimeType,
})));

router.post("/question", handle("question", (b) => {
  if (!b.audioBase64 && !(typeof b.text === "string" && b.text.trim())) {
    throw new pipeline.PipelineError(400, "missing_question", "Send audio or text.");
  }
  return pipeline.answerQuestion({
    sessionId: requireSession({ body: b }), audioBase64: b.audioBase64, mimeType: b.mimeType,
    text: typeof b.text === "string" ? b.text.trim().slice(0, 500) : undefined,
    patientLanguage: b.patientLanguage,
  });
}));

router.post("/tts", handle("tts", (b) => pipeline.speak({ text: b.text, language: b.language })));

router.post("/reminder-preview", handle("reminder-preview", (b) => pipeline.reminderPreview({ sessionId: requireSession({ body: b }) })));

router.post("/reset", handle("reset", (b) => pipeline.reset({ sessionId: requireSession({ body: b }) })));

module.exports = router;
