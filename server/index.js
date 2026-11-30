// Doctor Ne Kya Bola — server entry point.
// Serves the landing page (/), the web chat (/chat) and the JSON API (/api/*).
const path = require("path");
const express = require("express");
const config = require("./config");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "12mb" }));

// --- Health -----------------------------------------------------------------
// Must be fast and make no external provider calls. Never includes key values.
const gemini = require("./gemini");
const sarvam = require("./sarvam");
const stt = require("./stt");
const tts = require("./tts");
const mode = require("./mode");
const limits = require("./limits");
const gateway = require("./gateway");

if (config.gemini.keys.length && !config.gemini.textModel) {
  console.error("[startup] GEMINI_TEXT_MODEL is not set — live AI calls will fail. Set it in .env.");
}

// First gateway check runs in the background; API calls that arrive meanwhile wait for it.
const modeReady = mode.start();
let modeChecking = true;
modeReady.finally(() => { modeChecking = false; });

const whatsapp = require("./whatsapp");

/** WhatsApp details for the web sheet: ours (direct) or the hosted server's (gateway). */
function whatsappInfo() {
  if (mode.current() === "gateway") return mode.gatewayHealth()?.whatsapp || { enabled: false };
  return whatsapp.info();
}

app.get("/api/health", (req, res) => {
  const m = mode.current();
  const g = gemini.counts();
  const s = sarvam.counts();
  const body = {
    ok: true,
    mode: m,
    version: config.version,
    providers: {
      stt: g.total ? stt.provider() : "none",
      llm: g.total ? (config.gemini.textModel ? "gemini" : "model not set") : "none",
      tts: tts.provider(),
      wispr: Boolean(config.wispr.key),
    },
    keys: { gemini: g.total, geminiAvailable: g.available, sarvam: s.total, sarvamAvailable: s.available },
    whatsapp: whatsappInfo(),
  };
  if (m === "direct") body.dailyLimit = limits.dailyLimitReached();
  if (m === "gateway") {
    // Report the hosted server's providers; WhatsApp comes from whatsappInfo().
    body.providers = mode.gatewayHealth()?.providers || body.providers;
  }
  if (modeChecking) body.checking = true;
  res.json(body);
});

// --- Static data for the web client -------------------------------------------
// Served by the local server in every mode (GETs are never forwarded to the gateway).
const languages = require("./data/languages.json");
const i18n = require("./i18n");
app.get("/api/languages", (req, res) => res.json(languages));
// All words in every supported language: { lines, ui, card, supported }.
app.get("/api/copy", (req, res) => res.json({ ...i18n.bundle, supported: i18n.supported }));
app.get("/api/emergency", (req, res) => res.json(require("./data/emergency.json")));

// Landing page text: English source + translations in data/i18n-landing/<lang>.json.
const landing = { en: require("./data/landing.json") };
{
  const dir = path.join(__dirname, "data", "i18n-landing");
  const fs = require("fs");
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
      try { landing[path.basename(f, ".json")] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { /* skip */ }
    }
  }
}
const LANDING_ORDER = ["en", "hi", "bn", "ta", "te", "kn", "ml", "mr", "gu", "pa", "or"];
app.get("/api/landing", (req, res) => res.json({ available: LANDING_ORDER.filter((c) => landing[c]) }));
app.get("/api/landing/:lang", (req, res) => {
  // Missing keys fall back to English, key by key.
  const merge = (base, over) => Object.fromEntries(Object.entries(base).map(([k, v]) =>
    [k, typeof v === "object" ? merge(v, over?.[k] || {}) : (typeof over?.[k] === "string" ? over[k] : v)]));
  res.json(merge(landing.en, landing[req.params.lang] || {}));
});

// QR code (SVG) of the wa.me join link for the "Try on WhatsApp" sheet.
const QRCode = require("qrcode");
app.get("/api/whatsapp-qr.svg", async (req, res) => {
  const wa = whatsappInfo();
  if (!wa.enabled || !wa.number || !wa.joinCode) return res.status(404).end();
  const link = `https://wa.me/${wa.number.replace(/\D/g, "")}?text=${encodeURIComponent(wa.joinCode)}`;
  res.type("image/svg+xml").send(await QRCode.toString(link, { type: "svg", margin: 1, color: { dark: "#075E54" } }));
});

// Twilio webhook + voice-note media (direct mode only; 404 when Twilio isn't configured).
app.use(require("./routes/whatsapp"));

// --- API ----------------------------------------------------------------------
//   direct:  rate limits + daily cap, then the pipeline runs here.
//   gateway: our own endpoints are forwarded to GATEWAY_URL.
//   offline: 503 so the browser completes the step with bundled samples.
app.use("/api", async (req, res, next) => {
  if (req.method !== "POST") return next();
  if (modeChecking) await modeReady;
  const m = mode.current();
  if (m === "gateway" && gateway.isForwarded(req.path)) return gateway.forward(req, res);
  if (m !== "direct") {
    return res.status(503).json({ error: "offline", message: "Live AI is not available on this server." });
  }
  next();
});
app.use("/api", limits.rateLimits);
app.use("/api", require("./routes/api"));

// --- Pages ------------------------------------------------------------------
app.get("/chat", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "chat.html")));
app.use(express.static(PUBLIC_DIR, { extensions: ["html"] }));

// --- Fallbacks --------------------------------------------------------------
app.use("/api", (req, res) => {
  res.status(404).json({ error: "not_found", message: "Unknown API endpoint." });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // Log only the error type/code — never request bodies (they may contain audio or photos).
  console.error(`[error] ${req.method} ${req.path}: ${err.type || err.code || err.name}`);
  const status = err.status || err.statusCode || 500;
  if (err.type === "entity.too.large") {
    return res.status(413).json({ error: "too_large", message: "File is too large." });
  }
  res.status(status).json({ error: "server_error", message: "Something went wrong." });
});

app.listen(config.port, () => {
  console.log(`Doctor Ne Kya Bola v${config.version} listening on http://localhost:${config.port}`);
});
