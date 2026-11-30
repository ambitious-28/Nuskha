// Runtime mode, decided at startup and re-checked every 60 s.
//   direct  — at least one Gemini key is set: call providers here (our hosted server).
//   gateway — no key, but GATEWAY_URL's /api/health says { ok: true }: forward /api/* there.
//   offline — no key and no usable gateway: API POSTs answer 503 and the browser uses samples.
const config = require("./config");

const FIRST_CHECK_TIMEOUT_MS = 20_000; // free hosts may be waking up
const CHECK_TIMEOUT_MS = 8_000;
const RECHECK_MS = 60_000;

const state = {
  mode: config.gemini.keys.length > 0 ? "direct" : "offline",
  gatewayHealth: null, // last good /api/health from the gateway (providers, whatsapp, …)
  lastCheck: null,
};

async function checkGateway(timeoutMs) {
  if (!config.gatewayUrl) return null;
  try {
    const res = await fetch(`${config.gatewayUrl}/api/health`, {
      headers: { "X-Client": `nuskha-local/${config.version}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const h = await res.json();
    // The gateway must itself be live (direct) and not out of quota for the day.
    if (h?.ok !== true || h.mode !== "direct" || h.dailyLimit) return null;
    return h;
  } catch {
    return null;
  }
}

async function refresh(timeoutMs = CHECK_TIMEOUT_MS) {
  if (config.gemini.keys.length > 0) {
    state.mode = "direct";
    return state.mode;
  }
  const h = await checkGateway(timeoutMs);
  const prev = state.mode;
  state.gatewayHealth = h;
  state.mode = h ? "gateway" : "offline";
  state.lastCheck = Date.now();
  if (prev !== state.mode) console.log(`[mode] ${prev} → ${state.mode}`);
  return state.mode;
}

/** Start-up check (20 s timeout) and the 60 s re-check loop. */
async function start() {
  if (config.gemini.keys.length > 0) {
    console.log("[mode] direct (Gemini keys set)");
    return state.mode;
  }
  if (!config.gatewayUrl) {
    console.log("[mode] offline (no keys, no GATEWAY_URL)");
  } else {
    console.log("[mode] checking gateway…");
    await refresh(FIRST_CHECK_TIMEOUT_MS);
    console.log(`[mode] ${state.mode}`);
  }
  setInterval(() => refresh().catch(() => {}), RECHECK_MS).unref();
  return state.mode;
}

function current() {
  return state.mode;
}

function gatewayHealth() {
  return state.gatewayHealth;
}

module.exports = { start, refresh, current, gatewayHealth };
