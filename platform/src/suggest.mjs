// Handle suggestions for the login field.
//
//   GET /_platform/v1/auth/suggest?q=<what the player has typed>
//     200 { "suggestions": [ { "handle", "displayName" } ] }    at most 6
//
// Signed out and public, so it is written for strangers: the page asks the
// platform and the platform asks Bluesky's public typeahead (the page's CSP
// only allows its own host). Rules:
//   - one fixed upstream host and call; q is checked first (2-64 characters of
//     a handle's alphabet, one leading @ ignored) and is the only thing sent;
//   - a short timeout, a byte cap on the answer, redirects refused;
//   - only handle and displayName leave, both cleaned and capped; no DID, no
//     avatar, nothing else. The one exception is the interview page, whose sign-in form
//     shows pictures: it also gets the address of Bluesky's own thumbnail (which names
//     the account's DID), and only if it has exactly that shape;
//   - the results are Bluesky's, not filtered by the guest list and not marked
//     in any way, so the answer says nothing about who is invited;
//   - its own counters (never the login's): per address (IPv6 by its /64) before anything
//     is done, and per app on upstream calls only (a cached answer costs nothing there);
//     after a failed upstream call (429, 5xx, a timeout) no call goes out for 15 s, so
//     strangers can't push the shared Bluesky address past its own limits;
//   - any failure (a bad q, a limit, a Db or upstream error) is 200 with an
//     empty list, never an error the page shows. The platform's off switches
//     (app.mjs checks 1-4) apply before this runs.
// What was typed is never logged or stored: the Db holds only the hashed
// per-address counters, and a warm Lambda keeps answers in memory for 30 seconds.
import { normalizeHandle } from "./auth.mjs";
import { failure, readCapped } from "./http.mjs";

export const SUGGEST_PATH = "/_platform/v1/auth/suggest";
export const TYPEAHEAD = "https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead";
export const MAX_RESULTS = 6;
export const IP_PER_MINUTE = 60;
export const APP_MISSES_PER_MINUTE = 200; // upstream calls (cache misses) per app per minute
const ASK_FOR = 10; // a few spare: some answers are not usable handles
const TIMEOUT_MS = 1500;
const BACKOFF_SECONDS = 15; // after an upstream failure, no call goes out for this long
const MAX_ANSWER_BYTES = 128 * 1024;
const MAX_NAME = 64; // characters
const Q_RE = /^[a-z0-9][a-z0-9.-]{1,63}$/;
const AVATAR_RE = /^https:\/\/cdn\.bsky\.app\/img\/avatar(?:_thumbnail)?\/plain\/(did:[a-z0-9:%._-]{5,120}\/[a-z0-9]{20,100}(?:@[a-z]{3,5})?)$/i;
const WITH_PICTURES = new Set(["interview"]);
const HIDDEN_LABELS = new Set(["!no-unauthenticated", "!takedown", "!suspend"]);
const CACHE_SECONDS = 30;
const FAILURE_CACHE_SECONDS = 5;
const CACHE_MAX = 300;

/** The typed text as a query, or null: trimmed, one leading @ dropped, lowercase, 2-64 handle characters. */
export function normalizeQuery(raw) {
  if (typeof raw !== "string" || raw.length > 200) return null;
  const q = raw.trim().replace(/^@/, "").toLowerCase();
  return Q_RE.test(q) ? q : null;
}

/** A display name as plain text: format (bidi, zero-width), private-use and unassigned characters removed; control and line characters turned into spaces; one line; at most 64 characters. */
export function cleanName(v) {
  if (typeof v !== "string") return "";
  const text = v.slice(0, 2000).normalize("NFC").replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cs}\u115f\u1160\u2800\u3164\uffa0]/gu, "").replace(/(\p{M}{2})\p{M}+/gu, "$1").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, MAX_NAME).join("").trim();
}

/** Bluesky's thumbnail for an avatar address, or undefined for anything that is not one. */
export function thumbnail(v) {
  const m = typeof v === "string" && v.length < 300 ? AVATAR_RE.exec(v) : null;
  return m ? `https://cdn.bsky.app/img/avatar_thumbnail/plain/${m[1]}` : undefined;
}

/** What an upstream answer is worth: at most MAX_RESULTS of { handle, displayName } (and avatar, when asked for), in Bluesky's order. Throws on a wrong shape. */
export function clean(answer, pictures = false) {
  if (typeof answer !== "object" || answer === null || !Array.isArray(answer.actors)) throw Object.assign(new Error("malformed"), { noBackoff: true });
  const out = [];
  const seen = new Set();
  for (const a of answer.actors.slice(0, ASK_FOR * 2)) {
    if (typeof a !== "object" || a === null) continue;
    if (Array.isArray(a.labels) && a.labels.some((l) => HIDDEN_LABELS.has(l?.val))) continue;
    const handle = normalizeHandle(a.handle);
    if (!handle || handle.length > 100 || seen.has(handle)) continue;
    seen.add(handle);
    const avatar = pictures ? thumbnail(a.avatar) : undefined;
    out.push({ handle, displayName: cleanName(a.displayName), ...(avatar ? { avatar } : {}) });
    if (out.length === MAX_RESULTS) break;
  }
  return out;
}

/** The real upstream (handler.mjs): typeahead.search(q) -> parsed JSON; throws on anything but a small 200. */
export function publicTypeahead({ fetch = globalThis.fetch, base = TYPEAHEAD, timeoutMs = TIMEOUT_MS } = {}) {
  return {
    async search(q) {
      const url = new URL(base);
      url.searchParams.set("q", q);
      url.searchParams.set("limit", String(ASK_FOR));
      const res = await fetch(url, { method: "GET", headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error("typeahead failed");
      }
      const text = (await readCapped(res, MAX_ANSWER_BYTES)).toString("utf8");
      try {
        return JSON.parse(text);
      } catch {
        throw Object.assign(new Error("malformed"), { noBackoff: true });
      }
    },
  };
}

/** The counter's address: an IPv4 address whole, an IPv6 one by its /64 (one household or one rented range is one address). */
export function addressKey(ip) {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const a = head.split(":").filter(Boolean);
  const b = tail.split(":").filter(Boolean);
  const groups = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

const empty = () => ({ status: 200, body: { suggestions: [] } });

// One cache per typeahead client (so each warm Lambda keeps its own, and each test its own):
// q -> { at, ttl, promise }. Two askers of one q share one upstream call.
const caches = new WeakMap();

const backoff = new WeakMap(); // typeahead -> second until which no call goes out

/** The list for q: from the cache, or one upstream call (`allowCall()` says whether the app may make one). */
async function lookup(typeahead, clock, who, q, allowCall, pictures) {
  let cache = caches.get(typeahead);
  if (!cache) caches.set(typeahead, (cache = new Map()));
  const now = clock.now();
  // Per visitor: what one visitor typed is never answered faster (or at all) to another.
  const key = `${who}\0${q}${pictures ? "\0p" : ""}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < hit.ttl) return hit.promise;
  cache.delete(key);
  if ((backoff.get(typeahead) ?? 0) > now || !(await allowCall())) return [];
  const again = cache.get(key); // the same visitor's earlier request got here while the counter was read
  if (again && clock.now() - again.at < again.ttl) return again.promise;
  if ((backoff.get(typeahead) ?? 0) > clock.now()) return [];
  for (const [k, v] of cache) if (now - v.at >= v.ttl) cache.delete(k);
  while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  const entry = { at: now, ttl: CACHE_SECONDS, promise: null };
  entry.promise = Promise.resolve()
    .then(() => typeahead.search(q))
    .then((answer) => clean(answer, pictures))
    .catch((err) => {
      entry.ttl = FAILURE_CACHE_SECONDS;
      // A refusal, an error status, a timeout or a network failure means the upstream is struggling; a bad body is no reason to stop asking.
      if (!err?.noBackoff) backoff.set(typeahead, clock.now() + BACKOFF_SECONDS);
      return [];
    });
  cache.set(key, entry);
  return entry.promise;
}

async function suggestRoute(req, deps) {
  if (!Array.isArray(req.manifest?.uses) || !req.manifest.uses.includes("auth")) return failure(404, "not found");
  const q = normalizeQuery(req.query?.q);
  // A page on another site gets nothing (and no CORS header lets it read the answer anyway).
  const origin = req.headers?.origin;
  if (!q || !deps.typeahead || !req.ip || !deps.env?.DOMAIN || typeof req.limit !== "function") return empty();
  // The page sends X-Platform: 1, which a page on another site can't add without a CORS preflight that fails.
  if (req.headers?.["x-platform"] !== "1") return empty();
  if (origin !== undefined && origin !== `https://${req.app}.${deps.env.DOMAIN}`) return empty();
  try {
    if (!(await req.limit("suggest-ip", addressKey(req.ip), IP_PER_MINUTE))) return empty();
    const allowCall = async () => {
      try {
        return await req.limit("suggest-app", req.app, APP_MISSES_PER_MINUTE);
      } catch {
        return false;
      }
    };
    return { status: 200, body: { suggestions: await lookup(deps.typeahead, deps.clock, addressKey(req.ip), q, allowCall, WITH_PICTURES.has(req.app)) } };
  } catch {
    return empty();
  }
}

export function registerSuggest(platform) {
  platform.route("GET", SUGGEST_PATH, suggestRoute, {});
}
