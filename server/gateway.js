// Gateway mode: forward our own /api/* POST endpoints to GATEWAY_URL (our hosted server).
// Only these endpoints are forwarded — never a generic proxy.
const config = require("./config");

const FORWARDED = new Set([
  "/session", "/greet", "/consultation", "/check-strip", "/question", "/tts", "/reminder-preview", "/reset",
]);
const TIMEOUT_MS = 90_000;

function isForwarded(path) {
  return FORWARDED.has(path);
}

/** Express handler (mounted under /api). */
async function forward(req, res) {
  const started = Date.now();
  let upstream;
  try {
    upstream = await fetch(`${config.gatewayUrl}/api${req.path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client": `nuskha-local/${config.version}` },
      body: JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.warn(`[gateway] ${req.path} unreachable (${err.name})`);
    return res.status(503).json({ error: "gateway_unavailable", message: "Our AI server is not reachable right now." });
  }

  const data = await upstream.json().catch(() => null);
  console.log(`[gateway] ${req.path} → ${upstream.status} in ${Date.now() - started} ms`);

  if (upstream.status === 429 && data?.error === "daily_limit") {
    return res.status(429).json({ error: "daily_limit", message: "Today's free AI limit is used up." });
  }
  if (upstream.ok && data) return res.status(upstream.status).json(data);
  // Bad input errors (400/413) are meaningful to the user; pass them through.
  if ((upstream.status === 400 || upstream.status === 413) && data?.error) return res.status(upstream.status).json(data);
  // Timeouts, 5xx, rate limits: let the browser finish this step offline.
  return res.status(503).json({ error: "gateway_unavailable", message: "Our AI server is busy right now." });
}

module.exports = { forward, isForwarded };
