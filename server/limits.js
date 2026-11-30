// Protection for our hosted server (direct mode): per-IP rate limits + a daily cap on
// provider calls so the free tiers can't be drained.
const { rateLimit } = require("express-rate-limit");
const config = require("./config");
const gemini = require("./gemini");
const sarvam = require("./sarvam");

const HOUR = 60 * 60 * 1000;

function limiter(perHour) {
  return rateLimit({
    windowMs: HOUR,
    limit: perHour,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({
      error: "rate_limited", message: "Too many requests from your network. Please try again later.",
    }),
  });
}

/** Per-IP limits for the expensive endpoints (POST only). */
const perRoute = {
  "/consultation": limiter(15),
  "/question": limiter(60),
  "/check-strip": limiter(20),
  "/tts": limiter(30),
  "/greet": limiter(30),
};

function rateLimits(req, res, next) {
  const l = req.method === "POST" && perRoute[req.path];
  return l ? l(req, res, next) : next();
}

// ---- Daily cap -------------------------------------------------------------------

class DailyCapReached extends Error {
  constructor() {
    super("daily provider call cap reached");
    this.code = "daily_limit";
  }
}

const istDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
let day = istDay();
let calls = 0;

function rollDay() {
  const today = istDay();
  if (today !== day) {
    day = today;
    calls = 0;
  }
}

/** Called before every provider call (Gemini, Gemini TTS, Sarvam). */
function countCall() {
  rollDay();
  if (calls >= config.dailyCallCap) throw new DailyCapReached();
  calls++;
}

gemini.hooks.beforeCall = countCall;
sarvam.hooks.beforeCall = countCall;

/** True when this server can't serve live AI today (cap hit or no Gemini key left). */
function dailyLimitReached() {
  rollDay();
  return calls >= config.dailyCallCap || (gemini.counts().total > 0 && gemini.counts().available === 0);
}

function usage() {
  rollDay();
  return { day, calls, cap: config.dailyCallCap };
}

module.exports = { rateLimits, dailyLimitReached, usage, DailyCapReached };
