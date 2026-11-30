// WhatsApp channel via the Twilio WhatsApp Sandbox.
// Same pipeline as the web chat. At most 2 outgoing messages per incoming message
// (Twilio trial limits). Phone numbers live only in memory (the session) and are never logged.
const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const twilio = require("twilio");
const config = require("./config");
const pipeline = require("./pipeline");
const sessions = require("./sessions");
const safety = require("./safety");
const copy = require("./copy");
const { TMP_DIR } = require("./audio");

const MEDIA_DIR = path.join(TMP_DIR, "media");
const MEDIA_TTL_MS = 60 * 60 * 1000;
const PUBLIC_AUDIO = path.join(__dirname, "..", "public");
const WINDOW_MS = 24 * 60 * 60 * 1000; // WhatsApp free-form reply window
const NO_VOICE = "(awaaz abhi uplabdh nahi)";

const enabled = () => config.twilio.enabled;
const client = enabled() ? twilio(config.twilio.accountSid, config.twilio.authToken) : null;
const fromNumber = () => `whatsapp:${String(config.twilio.whatsappNumber).replace(/^whatsapp:/, "")}`;

/** Public details for the web "Try on WhatsApp" sheet and /api/health. */
function info() {
  if (!enabled()) return { enabled: false, liveUrl: config.publicBaseUrl };
  return {
    enabled: true,
    number: String(config.twilio.whatsappNumber).replace(/^whatsapp:/, ""),
    joinCode: config.twilio.sandboxCode,
    liveUrl: config.publicBaseUrl,
  };
}

// ---- Media -------------------------------------------------------------------------------

/** Save an MP3 for Twilio to fetch; deleted after 1 h. Returns its public URL. */
async function publishMp3(buffer) {
  await fsp.mkdir(MEDIA_DIR, { recursive: true });
  const id = crypto.randomBytes(16).toString("hex");
  const file = path.join(MEDIA_DIR, `${id}.mp3`);
  await fsp.writeFile(file, buffer);
  setTimeout(() => fsp.unlink(file).catch(() => {}), MEDIA_TTL_MS).unref();
  return `${config.publicBaseUrl}/media/${id}.mp3`;
}

/** Path of a published media file, or null (ids are hex only — no path tricks). */
function mediaPath(id) {
  return /^[a-f0-9]{32}$/.test(id) ? path.join(MEDIA_DIR, `${id}.mp3`) : null;
}

/** Public URL for a reply's voice: pre-generated fixed-line file or freshly synthesised audio. */
async function voiceUrl(reply) {
  if (reply?.audio?.base64) return publishMp3(Buffer.from(reply.audio.base64, "base64"));
  if (reply?.audioUrl && fs.existsSync(path.join(PUBLIC_AUDIO, reply.audioUrl))) {
    return `${config.publicBaseUrl}${reply.audioUrl}`;
  }
  return null;
}

/** Download incoming media from Twilio (HTTP basic auth with the account credentials). */
async function downloadMedia(url) {
  const auth = Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString("base64");
  const res = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`media download ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// ---- Sending -------------------------------------------------------------------------------

async function send(to, { body, mediaUrl }) {
  const msg = { from: fromNumber(), to };
  if (body) msg.body = body;
  if (mediaUrl) msg.mediaUrl = [mediaUrl];
  await client.messages.create(msg);
}

/**
 * Send a reply as a voice note (+ optional text) — max 2 messages.
 * If no voice is available, send the text with "(awaaz abhi uplabdh nahi)".
 */
async function sendReply(to, reply, { withText = false, extraText = null } = {}) {
  const url = await voiceUrl(reply);
  if (url) {
    await send(to, { mediaUrl: url });
    const text = extraText || (withText ? reply.text : null);
    if (text) await send(to, { body: text });
  } else {
    await send(to, { body: `${extraText || reply.text}\n${NO_VOICE}` });
  }
}

const sendLine = (to, key, lang, opts) => sendReply(to, copy.fixedReply(key, lang), opts);

// ---- Reminders -------------------------------------------------------------------------------

const reminders = new Map(); // sessionId → timeout

/** 7 pm IST on the evening before `date` (YYYY-MM-DD), as epoch ms. */
function reminderTime(dateIso) {
  const [y, m, d] = dateIso.split("-").map(Number);
  // 19:00 IST = 13:30 UTC, the day before.
  return Date.UTC(y, m - 1, d - 1, 13, 30, 0);
}

function scheduleReminder(session) {
  const date = session.instructions?.follow_up?.date;
  clearTimeout(reminders.get(session.id));
  if (!date) return;
  const delay = reminderTime(date) - Date.now();
  if (delay <= 0 || delay > 2 ** 31 - 1) return;
  reminders.set(session.id, setTimeout(() => sendReminder(session.id).catch(() => {}), delay));
}

async function sendReminder(sessionId, { force = false } = {}) {
  const s = sessions.peek(sessionId);
  if (!s?.waFrom) return;
  // Free-form messages are only allowed within 24 h of the user's last message.
  if (!force && Date.now() - (s.waLastInbound || 0) > WINDOW_MS) {
    console.log("[whatsapp] reminder_skipped_outside_window");
    return;
  }
  await sendLine(s.waFrom, "reminder", s.language, { withText: true });
}

// ---- Commands ---------------------------------------------------------------------------------

/** "language english", "bhasha hindi", "language தமிழ்" → ISO code, or null. */
function languageCommand(text) {
  const m = /^\s*(language|bhasha|bhaasha|भाषा)\s+(.+)$/i.exec(text);
  if (!m) return null;
  const want = safety.normalize(m[2]);
  for (const [code, l] of Object.entries(copy.languages)) {
    if ([code, l.name, l.nativeName].some((x) => safety.normalize(x) === want)) return code;
  }
  return null;
}

// ---- Incoming messages --------------------------------------------------------------------------

/**
 * Handle one incoming Twilio webhook (already validated). Runs after we have replied
 * to Twilio, so it can take as long as the pipeline needs.
 */
async function handleIncoming(p) {
  const from = p.From;
  const sessionId = "wa-" + crypto.createHash("sha256").update(String(from)).digest("hex").slice(0, 40);
  const s = sessions.get(sessionId, "whatsapp");
  s.waFrom = from;
  s.waLastInbound = Date.now();
  const text = String(p.Body || "").trim();
  const numMedia = Number.parseInt(p.NumMedia || "0", 10);
  const mediaType = String(p.MediaContentType0 || "").toLowerCase();
  const lang = () => s.language || "hi";

  // The inner function's promise is awaited so every failure reaches the catch below.
  try {
    await (async () => {
    // --- Text commands (any state) ---
    if (text && !numMedia) {
      if (safety.isEmergency(text)) {
        return sendLine(from, "emergency", lang(), { withText: true, extraText: `🚨 ${copy.line("emergency", lang())} 📞 108` });
      }
      const n = safety.normalize(text);
      if (/^(sab delete karo|delete my data|delete)$/.test(n)) {
        sessions.remove(sessionId);
        clearTimeout(reminders.get(sessionId));
        return send(from, { body: copy.line("deleted", lang()) });
      }
      if (/^(naya|new|restart|naya consultation)$/.test(n)) {
        sessions.clearConsultation(s);
        s.waState = "awaiting_consultation";
        return sendLine(from, "greeting", lang(), { withText: true });
      }
      if (n === "reminder test") return sendReminder(sessionId, { force: true });
      const code = languageCommand(text);
      if (code) {
        s.language = code;
        s.languageChosen = true;
        return sendLine(from, "greeting", code, { withText: true });
      }
    }

    // --- First contact: greet in the user's language (unless they already sent a recording) ---
    if (s.waState === "new" && !(numMedia && mediaType.startsWith("audio/"))) {
      if (!s.language) s.language = pipeline.detectTextLanguage(text);
      s.waState = "awaiting_consultation";
      return sendLine(from, "greeting", lang(), { withText: true });
    }

    // --- Confirming a possible new consultation ---
    if (s.waState === "confirm_new" && s.waPendingAudio) {
      const pending = s.waPendingAudio;
      if ((text && safety.isYes(text)) || (text && safety.isNo(text))) {
        s.waPendingAudio = null;
        s.waState = "explained";
        if (safety.isYes(text)) return runConsultation(from, s, pending);
        return sendLine(from, "ask_again", lang());
      }
    }

    // --- Photo ---
    if (numMedia && mediaType.startsWith("image/")) {
      const image = await downloadMedia(p.MediaUrl0);
      const res = await pipeline.checkStrip({
        sessionId, imageBase64: image.toString("base64"), mimeType: mediaType.split(";")[0], channel: "whatsapp",
      });
      return sendReply(from, res.reply, { withText: true, extraText: res.warning ? `⚠️ ${res.reply.text}` : null });
    }

    // --- Voice note ---
    if (numMedia && mediaType.startsWith("audio/")) {
      const audio = { base64: (await downloadMedia(p.MediaUrl0)).toString("base64"), mimeType: mediaType.split(";")[0] };
      if (!s.instructions) return runConsultation(from, s, audio);
      return runQuestion(from, s, { audio });
    }

    // --- Text ---
    if (text) {
      if (!s.instructions) {
        return send(from, { body: "Doctor ki baat record karke bhejiye. Mic dabakar upar slide kijiye taaki recording chalti rahe." });
      }
      return runQuestion(from, s, { text });
    }

    return sendLine(from, "photo_unclear", lang());
    })();
  } catch (err) {
    await sendError(from, s, err);
  }
}

async function runConsultation(from, s, audio) {
  const res = await pipeline.processConsultation({
    sessionId: s.id, audioBase64: audio.base64, mimeType: audio.mimeType, channel: "whatsapp",
  });
  s.waState = s.instructions ? "explained" : "awaiting_consultation";
  if (res.messageType && res.messageType !== "consultation") return sendReply(from, res.reply, { withText: true });
  if (res.needsRetry) {
    return send(from, { body: "Doctor ki baat record karke bhejiye. Mic dabakar upar slide kijiye taaki recording chalti rahe." });
  }
  const card = [
    "💊 Dawaiyon ki list",
    ...res.card.lines,
    res.card.follow_up_line,
    "",
    "Ye app doctor ki salah ka vikalp nahi hai. Sirf doctor ki kahi baat dohrata hai.",
  ].filter((l) => l !== null && l !== undefined).join("\n");
  scheduleReminder(s);
  return sendReply(from, { text: res.explanation.script, audio: res.explanation.audio }, { extraText: card });
}

async function runQuestion(from, s, { text, audio }) {
  const res = await pipeline.answerQuestion({
    sessionId: s.id, text, audioBase64: audio?.base64, mimeType: audio?.mimeType, channel: "whatsapp",
  });
  if (res.suggestNewConsultation && audio) {
    s.waPendingAudio = audio;
    s.waState = "confirm_new";
    return sendReply(from, res.reply, { withText: true });
  }
  if (res.emergency) {
    return sendReply(from, res.reply, { extraText: `🚨 ${res.reply.text} 📞 108` });
  }
  return sendReply(from, res.reply);
}

async function sendError(from, s, err) {
  const code = err?.code || err?.status || err?.name;
  console.warn(`[whatsapp] step failed: ${code}`);
  try {
    if (code === "daily_limit") {
      const link = config.publicBaseUrl ? `\n${config.publicBaseUrl}/chat` : "";
      return await send(from, { body: copy.line("daily_limit", s.language) + link });
    }
    if (err instanceof pipeline.PipelineError) {
      if (err.code === "audio_too_short") return await send(from, { body: "Doctor ki baat record karke bhejiye. Mic dabakar upar slide kijiye taaki recording chalti rahe." });
      if (err.code === "image_too_large" || err.code === "bad_image") return await sendLine(from, "photo_unclear", s.language);
    }
    return await send(from, { body: copy.line("busy", s.language) });
  } catch (sendErr) {
    console.warn(`[whatsapp] could not send error message: ${sendErr?.code || sendErr?.status}`);
  }
}

/** Twilio signature check. */
function validSignature(req) {
  const signature = req.get("X-Twilio-Signature") || "";
  return twilio.validateRequest(config.twilio.authToken, signature, `${config.publicBaseUrl}/whatsapp/webhook`, req.body || {});
}

module.exports = { enabled, info, handleIncoming, validSignature, mediaPath, sendReminder };
