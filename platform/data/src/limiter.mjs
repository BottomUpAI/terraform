// The data gate's own rate limit. The gate's endpoint is public (no login, no WAF: plans/live-data.md,
// "Public calls cannot be capped for free"), and the edge cache absorbs repeats, so this only has to
// stop one hot container, or one app's page gone wrong, from turning into Lambda time and table reads.
//
// A token bucket held in the container's memory, one global and one per app name. It is per
// container: each warm container allows its own share, so the whole-fleet ceiling is
// (reserved concurrency) x (rate), and the gate's reserved concurrency is 10 (apps.tf), i.e. at most
// 10 x 40 = 400 requests a second sustained (10 x 80 = 800 in a first burst) can pass. Beyond that the
// Lambda itself answers 429 and the edge serves what it has. The numbers are far above what a game
// polling every minute needs; they are a seat belt, not a quota.
export const GLOBAL_PER_SECOND = 40;
export const GLOBAL_BURST = 80;
export const APP_PER_SECOND = 20;
export const APP_BURST = 40;
// Names come from a validated header, but there are still unboundedly many valid ones: past this many
// live buckets, new names share one bucket, so a flood of made-up names cannot grow memory.
const MAX_APP_BUCKETS = 256;
const OVERFLOW = "\0overflow";

/** createLimiter({ nowMs }) -> { take(app) -> boolean }. nowMs() is a monotonic-ish millisecond count. */
export function createLimiter({ nowMs = () => Date.now(), globalRate = GLOBAL_PER_SECOND, globalBurst = GLOBAL_BURST, appRate = APP_PER_SECOND, appBurst = APP_BURST } = {}) {
  const global = { tokens: globalBurst, at: nowMs() };
  const apps = new Map();

  const refill = (b, rate, burst, now) => {
    const dt = Math.max(0, now - b.at);
    b.tokens = Math.min(burst, b.tokens + (dt / 1000) * rate);
    b.at = now;
  };

  return {
    take(app) {
      const now = nowMs();
      refill(global, globalRate, globalBurst, now);
      let key = String(app);
      if (!apps.has(key) && apps.size >= MAX_APP_BUCKETS) {
        // Forget buckets that have refilled completely: they are the same as new ones.
        for (const [k, b] of apps) {
          refill(b, appRate, appBurst, now);
          if (b.tokens >= appBurst) apps.delete(k);
        }
        if (apps.size >= MAX_APP_BUCKETS) key = OVERFLOW;
      }
      let b = apps.get(key);
      if (!b) apps.set(key, (b = { tokens: appBurst, at: now }));
      refill(b, appRate, appBurst, now);
      // Both buckets must have a token; a refusal by one spends nothing from the other.
      if (global.tokens < 1 || b.tokens < 1) return false;
      global.tokens -= 1;
      b.tokens -= 1;
      return true;
    },
  };
}
