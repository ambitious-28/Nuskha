// Reads environment variables once at startup and exports clean settings.
// Never log or export key values anywhere except to the modules that call providers.
require("dotenv").config();

const pkg = require("../package.json");

// Values copied unchanged from .env.example are placeholders, not real settings.
const PLACEHOLDER = /^(your-|key-from-project|sarvam-key-|copy-current|optional-|ACx{8,}$|join your-|https?:\/\/your-)/i;
const real = (v) => Boolean(v) && !PLACEHOLDER.test(v);

/** Split a comma-separated env var into a de-duplicated list of trimmed, real values. */
function list(value) {
  return [...new Set(String(value || "").split(",").map((s) => s.trim()).filter(real))];
}

function str(value) {
  const v = String(value || "").trim();
  return real(v) ? v : null;
}

function int(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Placeholder gateway URLs (from docker-compose / .env.example) count as "not set".
function gatewayUrl(value) {
  const v = str(value);
  if (!v || /REPLACE-WITH|example\.com/i.test(v)) return null;
  return v.replace(/\/+$/, "");
}

const geminiKeys = list([process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY].filter(Boolean).join(","));

const config = {
  version: pkg.version,
  port: int(process.env.PORT, 3000),
  gatewayUrl: gatewayUrl(process.env.GATEWAY_URL),
  publicBaseUrl: str(process.env.PUBLIC_BASE_URL)?.replace(/\/+$/, "") || null,
  dailyCallCap: int(process.env.DAILY_CALL_CAP, 1500),

  gemini: {
    keys: geminiKeys,
    textModel: str(process.env.GEMINI_TEXT_MODEL),
    // Optional: used only when the main model keeps answering 503 "high demand".
    fallbackModel: str(process.env.GEMINI_FALLBACK_MODEL),
    ttsModel: str(process.env.GEMINI_TTS_MODEL),
  },
  sarvam: { keys: list(process.env.SARVAM_API_KEYS) },
  wispr: { key: str(process.env.WISPR_API_KEY) },
  twilio: {
    accountSid: str(process.env.TWILIO_ACCOUNT_SID),
    authToken: str(process.env.TWILIO_AUTH_TOKEN),
    whatsappNumber: str(process.env.TWILIO_WHATSAPP_NUMBER),
    sandboxCode: str(process.env.TWILIO_SANDBOX_CODE),
  },
};

// WhatsApp is off unless WHATSAPP_ENABLED=true (Twilio's free trial only allows template
// messages, and health information must not go over shared trial numbers).
config.twilio.enabled = Boolean(
  /^(1|true|yes)$/i.test(String(process.env.WHATSAPP_ENABLED || "")) &&
  config.twilio.accountSid && config.twilio.authToken && config.twilio.whatsappNumber && config.publicBaseUrl
);

module.exports = config;
