// Generic API-key pool with cooldowns, used for Gemini and Sarvam.
// Free-tier limits are per project/account, so each key should come from a different one.
// Logs only "<pool> key #N …" — never key values.

class AllKeysExhausted extends Error {
  constructor(pool) {
    super(`All ${pool} keys are exhausted or invalid`);
    this.code = "daily_limit";
  }
}

/** Epoch ms of the next midnight in US Pacific time (when Gemini daily quotas reset). */
function nextPacificMidnight(now = new Date()) {
  const pt = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const offsetMs = pt.getTime() - now.getTime();
  const midnight = new Date(pt);
  midnight.setHours(24, 0, 0, 0);
  return midnight.getTime() - offsetMs;
}

class KeyPool {
  /**
   * @param {string} name        label for logs ("gemini", "sarvam")
   * @param {string[]} keys
   * @param {object} opts
   * @param {(key: string) => any} [opts.makeClient]  build a client per key (default: the key itself)
   * @param {(err: any) => "rate_day"|"rate"|"invalid"|"credits"|"other"} opts.classify
   */
  constructor(name, keys, { makeClient = (k) => k, classify }) {
    this.name = name;
    this.classify = classify;
    this.entries = keys.map((key, i) => ({
      index: i + 1, client: makeClient(key), cooldownUntil: 0, disabled: false,
    }));
  }

  get size() {
    return this.entries.length;
  }

  isAvailable(e, now = Date.now()) {
    return !e.disabled && e.cooldownUntil <= now;
  }

  counts() {
    const now = Date.now();
    return { total: this.entries.length, available: this.entries.filter((e) => this.isAvailable(e, now)).length };
  }

  /**
   * Run fn(client) with the first available key. On a rate limit, cool that key down
   * and retry once with the next key; invalid / out-of-credit keys are disabled and skipped.
   */
  async call(fn) {
    const tried = new Set();
    let rateRetries = 0;
    for (;;) {
      const entry = this.entries.find((e) => !tried.has(e) && this.isAvailable(e));
      if (!entry) throw new AllKeysExhausted(this.name);
      tried.add(entry);
      try {
        return await fn(entry.client);
      } catch (err) {
        const kind = this.classify(err);
        if (kind === "rate_day") {
          entry.cooldownUntil = nextPacificMidnight();
          console.warn(`[${this.name}] key #${entry.index} daily quota used; cooling down until Pacific midnight`);
        } else if (kind === "rate") {
          entry.cooldownUntil = Date.now() + 60_000;
          console.warn(`[${this.name}] key #${entry.index} rate limited; cooling down 60 s`);
        } else if (kind === "invalid") {
          entry.disabled = true;
          console.warn(`[${this.name}] key #${entry.index} invalid`);
        } else if (kind === "credits") {
          entry.disabled = true;
          console.warn(`[${this.name}] key #${entry.index} out of credits`);
        } else {
          throw err;
        }
        if (kind === "rate" || kind === "rate_day") {
          if (rateRetries >= 1) throw new AllKeysExhausted(this.name);
          rateRetries++;
        }
      }
    }
  }
}

module.exports = { KeyPool, AllKeysExhausted, nextPacificMidnight };
