// Bluesky: the player's moots and own posts, read from the public AppView.
//
// The AppView client (deps.bsky) has one call:
//
//   bsky.get(nsid, params, { signal }?) -> parsed JSON
//
// It throws on a non-2xx answer, a timeout, or an NSID not in APPVIEW_CALLS.
// An array param repeats (actors=a&actors=b). handler.mjs builds the real one
// with publicAppView(); tests use a fake.
//
// What is kept, per player per app (playerPk):
//   bsky#moots  { moots: [{ ref, did, handle, display_name, avatar }] }   24 h
//   bsky#posts  { posts: [{ text }] }                                    24 h
// `avatar` is a https://cdn.bsky.app/ URL or null, never the image. Mute and
// block lists are used once, at login, and never stored. GET /bsky/moots
// answers only { ref, handle, display_name }; a ref is opaque and per app.
//
// At login (Task 6's callback):
//   1. { ids, truncated } = await candidateMoots(deps.bsky, did)
//   2. fetch the authenticated getProfiles for ids (viewer.muted and the block fields)
//   3. await refreshMoots(deps, { app, did, candidates: ids, truncated, profiles, mutedDids, blockedByDids, blockingDids })
// An AppView answer that isn't the expected shape is an error, never an empty
// list: candidateMoots and fetchOwnPosts throw (with reason
// "appview_malformed"), so nothing is dropped and nothing is cached. When a
// list stops at the page bound with more to read (`truncated`), absence from
// it proves nothing, and refreshMoots drops only the candidates seen muted or
// blocked. refreshMoots throws when it can't finish (ref secret unreadable, Db
// or S3 failing); the login must then fail closed (503) and set no session.
import { createHash, createHmac } from "node:crypto";
import { failure } from "./http.mjs";
import { playerPk } from "./app.mjs";

export const APPVIEW = "https://public.api.bsky.app/xrpc/";
export const APPVIEW_CALLS = new Set([
  "app.bsky.graph.getFollows",
  "app.bsky.graph.getFollowers",
  "app.bsky.actor.getProfiles",
  "app.bsky.feed.getAuthorFeed",
]);
export const MOOTS_SK = "bsky#moots";
export const POSTS_SK = "bsky#posts";
export const MAX_MOOTS = 50;
export const MAX_POSTS = 50;
export const CACHE_SECONDS = 24 * 3600;
const PAGE = 100;
const MAX_PAGES = 20;
const POST_PAGES = 3;
const APPVIEW_TIMEOUT_MS = 5000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const AVATAR_PREFIX = "https://cdn.bsky.app/";
// Accounts that ask not to be shown, or that the network has taken down.
const HIDDEN_LABELS = new Set(["!no-unauthenticated", "!takedown", "!suspend"]);
const DID_RE = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2000}$/;
const REF_RE = /^[A-Za-z0-9_-]{16}$/;

const sha16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The real AppView client: GET over fetch, bounded by a timeout and a size limit. */
export function publicAppView({ fetch = globalThis.fetch, base = APPVIEW, timeoutMs = APPVIEW_TIMEOUT_MS } = {}) {
  return {
    async get(nsid, params = {}, { signal } = {}) {
      if (!APPVIEW_CALLS.has(nsid)) throw new Error("not an allowed AppView call");
      const url = new URL(nsid, base);
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(one));
      }
      const res = await fetch(url, { method: "GET", headers: { accept: "application/json" }, redirect: "error", signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`AppView answered ${res.status}`);
      const text = await res.text();
      if (text.length > MAX_ANSWER_BYTES) throw new Error("AppView answer too large");
      return JSON.parse(text);
    },
  };
}

// An AppView answer that isn't what the lexicon says. It carries a reason code (log.mjs).
const malformed = (what) => Object.assign(new Error(`${what} answer malformed`), { reason: "appview_malformed" });
const failed = (err) => (err?.reason ? err : Object.assign(new Error("AppView failed"), { reason: "appview_failed", cause: err }));
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Every page of one list, at most MAX_PAGES of PAGE each: { dids, truncated }.
 * `truncated` is true when the last page read still had a cursor. An answer
 * without the list, or with an item that has no DID, throws.
 */
async function allPages(bsky, nsid, key, actor) {
  const dids = [];
  let cursor;
  for (let i = 0; i < MAX_PAGES; i++) {
    let r;
    try {
      r = await bsky.get(nsid, { actor, limit: PAGE, ...(cursor ? { cursor } : {}) });
    } catch (err) {
      throw failed(err);
    }
    if (!isObject(r) || !Array.isArray(r[key])) throw malformed(nsid);
    for (const it of r[key]) {
      if (!isObject(it) || typeof it.did !== "string") throw malformed(nsid);
      dids.push(it.did);
    }
    if (r.cursor != null && typeof r.cursor !== "string") throw malformed(nsid);
    cursor = typeof r.cursor === "string" && r.cursor !== "" ? r.cursor : undefined;
    if (!cursor || r[key].length === 0) return { dids, truncated: false };
  }
  return { dids, truncated: true };
}

/**
 * The player's mutuals, follows that also follow back, in the player's follows
 * order: { ids, truncated }. `truncated` is true when either list was cut at
 * the page bound, so a mutual may be missing from `ids`.
 */
export async function candidateMoots(bsky, did) {
  const follows = await allPages(bsky, "app.bsky.graph.getFollows", "follows", did);
  const followers = await allPages(bsky, "app.bsky.graph.getFollowers", "followers", did);
  const back = new Set(followers.dids);
  const seen = new Set();
  const ids = [];
  for (const d of follows.dids) {
    if (d === did || seen.has(d) || !back.has(d)) continue;
    seen.add(d);
    ids.push(d);
  }
  return { ids, truncated: follows.truncated || followers.truncated };
}

/** An opaque, per-app ID for a moot: the first 16 characters of base64url(HMAC-SHA256(secret, "app|did")). */
export const mootRef = (refSecret, app, did) => createHmac("sha256", refSecret).update(`${app}|${did}`).digest("base64url").slice(0, 16);

const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * The moot list: at most 50, without anyone muted, blocking or blocked by the
 * player, deactivated (no profile), or labeled !no-unauthenticated. With
 * `candidates`, the order is theirs and a candidate with no profile is left
 * out; without it, the order is the profiles'.
 */
export function buildMootList({ candidates, profiles, mutedDids = [], blockedByDids = [], blockingDids = [] }, refSecret, app) {
  if (typeof refSecret !== "string" || refSecret === "") throw new Error("no ref secret");
  const excluded = new Set([...mutedDids, ...blockedByDids, ...blockingDids]);
  const byDid = new Map();
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (p && typeof p.did === "string" && !byDid.has(p.did)) byDid.set(p.did, p);
  }
  const order = Array.isArray(candidates) ? candidates : [...byDid.keys()];
  const out = [];
  const seen = new Set();
  for (const did of order) {
    if (out.length >= MAX_MOOTS) break;
    if (typeof did !== "string" || !DID_RE.test(did) || seen.has(did) || excluded.has(did)) continue;
    seen.add(did);
    const p = byDid.get(did);
    if (!p || typeof p.handle !== "string" || p.handle === "" || p.handle === "handle.invalid") continue;
    if (p.viewer?.muted || p.viewer?.blockedBy || p.viewer?.blocking) continue;
    if (Array.isArray(p.labels) && p.labels.some((l) => HIDDEN_LABELS.has(l?.val))) continue;
    out.push({
      ref: mootRef(refSecret, app, did),
      did,
      handle: text(p.handle, 253),
      display_name: text(p.displayName, 640),
      avatar: typeof p.avatar === "string" && p.avatar.startsWith(AVATAR_PREFIX) ? p.avatar : null,
    });
  }
  return out;
}

/**
 * Whose creatures stay at login: every mutual (each of `candidates`, or each
 * profile without it) that is not muted, blocking or blocked by the player.
 * Being past the 50-cap, or left out of the list for any other reason (no
 * profile, a label, an invalid handle), does not drop creatures. Returns
 * [{ ref, did }] for dropStale.
 */
export function keptMoots({ candidates, profiles, mutedDids = [], blockedByDids = [], blockingDids = [] }, refSecret, app) {
  if (typeof refSecret !== "string" || refSecret === "") throw new Error("no ref secret");
  const excluded = new Set([...mutedDids, ...blockedByDids, ...blockingDids]);
  const byDid = new Map();
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (p && typeof p.did === "string" && !byDid.has(p.did)) byDid.set(p.did, p);
  }
  const order = Array.isArray(candidates) ? candidates : [...byDid.keys()];
  const out = [];
  const seen = new Set();
  for (const did of order) {
    if (typeof did !== "string" || !DID_RE.test(did) || seen.has(did) || excluded.has(did)) continue;
    seen.add(did);
    const v = byDid.get(did)?.viewer;
    if (v?.muted || v?.blockedBy || v?.blocking) continue;
    out.push({ ref: mootRef(refSecret, app, did), did });
  }
  return out;
}

// The ref secret, read once per warm Lambda (per SSM client). A failed read is not kept.
const refSecrets = new WeakMap();
export async function refSecret(ssm, param) {
  const hit = refSecrets.get(ssm);
  if (hit) return hit;
  if (!param) throw new Error("no ref secret parameter");
  const value = await ssm.getParameter(param);
  if (typeof value !== "string" || value === "") throw new Error("empty ref secret");
  refSecrets.set(ssm, value);
  return value;
}

/**
 * The candidates the player's own view marks as muted or blocked ([{ ref, did }]).
 * When a list was truncated, only these lose their creatures (dropOnly).
 */
export function excludedMoots({ candidates, profiles, mutedDids = [], blockedByDids = [], blockingDids = [] }, refSecret, app) {
  if (typeof refSecret !== "string" || refSecret === "") throw new Error("no ref secret");
  const excluded = new Set([...mutedDids, ...blockedByDids, ...blockingDids]);
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (p && typeof p.did === "string" && (p.viewer?.muted || p.viewer?.blockedBy || p.viewer?.blocking)) excluded.add(p.did);
  }
  const out = [];
  const seen = new Set();
  for (const did of Array.isArray(candidates) ? candidates : []) {
    if (typeof did !== "string" || !DID_RE.test(did) || seen.has(did) || !excluded.has(did)) continue;
    seen.add(did);
    out.push({ ref: mootRef(refSecret, app, did), did });
  }
  return out;
}

/**
 * Deletes what the player has for moots not in `kept` ([{ ref, did }], from
 * keptMoots: still a mutual, not muted or blocked): motif#<sha256(did)[:16]> items, gen#<recipe>#<hash>#<ref>#<p16>
 * items, job#<id> items with a moot `ref` (a text job keeps its text there; a
 * running one then writes nothing back, see ai.mjs), and media#<id> items with
 * a moot `ref` (not "-"), with their S3 objects. It works
 * from what is in the partition, not from the old list, so it holds even when
 * the old list has expired. Media objects are deleted only under the player's
 * own media/<app>/<sha256(did)[:16]>/ prefix.
 */
export async function dropStale(db, s3, app, did, kept, bucket) {
  const keptRefs = new Set(kept.map((m) => m.ref));
  const keptMotifs = new Set(kept.map((m) => `motif#${sha16(m.did)}`));
  return dropWhere(db, s3, app, did, bucket, (ref) => !keptRefs.has(ref), (sk) => !keptMotifs.has(sk));
}

/**
 * The same deletions as dropStale, for only the moots in `gone` ([{ ref, did }]).
 * Used when a list was truncated: absence from it is no proof, so only those
 * seen muted or blocked go.
 */
export async function dropOnly(db, s3, app, did, gone, bucket) {
  const goneRefs = new Set(gone.map((m) => m.ref));
  const goneMotifs = new Set(gone.map((m) => `motif#${sha16(m.did)}`));
  return dropWhere(db, s3, app, did, bucket, (ref) => goneRefs.has(ref), (sk) => goneMotifs.has(sk));
}

async function dropWhere(db, s3, app, did, bucket, dropRef, dropMotif) {
  const pk = playerPk(app, did);
  const mediaDir = `media/${app}/${sha16(did)}/`;

  for (const it of await db.query(pk, { skPrefix: "motif#" })) {
    if (dropMotif(it.sk)) await db.delete(pk, it.sk);
  }
  for (const it of await db.query(pk, { skPrefix: "gen#" })) {
    const parts = it.sk.split("#");
    const ref = parts.length >= 5 ? parts[parts.length - 2] : "-";
    if (ref !== "-" && dropRef(ref)) await db.delete(pk, it.sk);
  }
  for (const it of await db.query(pk, { skPrefix: "job#" })) {
    if (typeof it.ref === "string" && it.ref !== "-" && dropRef(it.ref)) await db.delete(pk, it.sk);
  }
  for (const it of await db.query(pk, { skPrefix: "media#" })) {
    if (typeof it.ref !== "string" || it.ref === "-" || !dropRef(it.ref)) continue;
    // The object first, so a failure leaves the item to find again next login.
    if (typeof it.key === "string" && it.key.startsWith(mediaDir) && !it.key.includes("..")) {
      if (!bucket) throw new Error("no bucket");
      await s3.deleteObject(bucket, it.key);
    }
    await db.delete(pk, it.sk);
  }
}

/**
 * The login step: builds the moot list, drops what belonged to moots that
 * are no longer mutuals or are now muted or blocked (keptMoots), then stores
 * it at bsky#moots for 24 h. With `truncated` (a list cut at the page bound),
 * it drops only what belonged to candidates seen muted or blocked
 * (excludedMoots). Returns how many moots it kept. Throws when any part fails.
 */
export async function refreshMoots(deps, { app, did, candidates, truncated = false, profiles, mutedDids, blockedByDids, blockingDids }) {
  const { db, s3, ssm, clock, env } = deps;
  const secret = await refSecret(ssm, env.REF_SECRET_PARAM);
  const lists = { candidates, profiles, mutedDids, blockedByDids, blockingDids };
  const moots = buildMootList(lists, secret, app);
  if (truncated) await dropOnly(db, s3, app, did, excludedMoots(lists, secret, app), env.BUCKET);
  else await dropStale(db, s3, app, did, keptMoots(lists, secret, app), env.BUCKET);
  await db.put({ pk: playerPk(app, did), sk: MOOTS_SK, moots, expires_at: clock.now() + CACHE_SECONDS });
  return moots.length;
}

/** The stored moot for a ref, or null (no list, expired, or not in it). Task 9 uses it. */
export async function resolveRef(db, pk, ref) {
  if (typeof ref !== "string" || !REF_RE.test(ref)) return null;
  const item = await db.get(pk, MOOTS_SK);
  if (!Array.isArray(item?.moots)) return null;
  return item.moots.find((m) => m.ref === ref) ?? null;
}

// ?limit=: absent means the most; digits only, then 1 to max. null is a bad limit.
function parseLimit(query, max) {
  const raw = query?.limit;
  if (raw === undefined) return max;
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw)) return null;
  return Math.min(max, Math.max(1, Number(raw)));
}

const uses = (req, what) => Array.isArray(req.manifest?.uses) && req.manifest.uses.includes(what);

/**
 * The player's own recent public posts, as text: no reposts, replies or other
 * authors. An answer without a `feed` array, or with an item that isn't a
 * feed item with a post, throws (never an empty list).
 */
export async function fetchOwnPosts(bsky, did) {
  const out = [];
  const seen = new Set();
  let cursor;
  for (let i = 0; i < POST_PAGES && out.length < MAX_POSTS; i++) {
    const r = await bsky.get("app.bsky.feed.getAuthorFeed", { actor: did, limit: PAGE, filter: "posts_no_replies", ...(cursor ? { cursor } : {}) });
    if (!isObject(r) || !Array.isArray(r.feed)) throw malformed("getAuthorFeed");
    if (r.feed.some((item) => !isObject(item) || !isObject(item.post))) throw malformed("getAuthorFeed");
    if (r.cursor != null && typeof r.cursor !== "string") throw malformed("getAuthorFeed");
    const feed = r.feed;
    for (const item of feed) {
      const post = item.post;
      const record = post?.record;
      if (item.reason && item.reason.$type !== "app.bsky.feed.defs#reasonPin") continue;
      if (post?.author?.did !== did || record?.$type !== "app.bsky.feed.post" || record.reply) continue;
      if (typeof post.uri !== "string" || seen.has(post.uri)) continue;
      seen.add(post.uri);
      const t = text(record.text, 3000);
      if (t === "") continue;
      out.push({ text: t });
      if (out.length >= MAX_POSTS) break;
    }
    cursor = typeof r?.cursor === "string" && r.cursor !== "" ? r.cursor : undefined;
    if (!cursor || feed.length === 0) break;
  }
  return out;
}

async function getMoots(req, deps) {
  if (!uses(req, "bsky.moots")) return failure(403, "forbidden");
  const limit = parseLimit(req.query, MAX_MOOTS);
  if (limit === null) return failure(400, "bad limit");
  const item = await deps.db.get(req.player.pk, MOOTS_SK);
  if (!Array.isArray(item?.moots)) return { status: 401, body: { relogin: true } };
  return { status: 200, body: item.moots.slice(0, limit).map(({ ref, handle, display_name }) => ({ ref, handle, display_name })) };
}

/**
 * The player's posts ([{ text }]): from bsky#posts, or fetched and kept 24 h.
 * Throws when it can't: an error with status 503 (no AppView client) or 502
 * (the AppView failed); a Db failure is thrown as it is. GET /bsky/posts and
 * the AI themes step (ai.mjs) both read posts through here.
 */
export async function playerPosts({ db, bsky, clock }, pk, did) {
  const cached = (await db.get(pk, POSTS_SK))?.posts;
  if (Array.isArray(cached)) return cached;
  if (!bsky) throw Object.assign(new Error("no AppView client"), { status: 503 });
  let posts;
  try {
    posts = await fetchOwnPosts(bsky, did);
  } catch {
    throw Object.assign(new Error("AppView failed"), { status: 502 });
  }
  await db.put({ pk, sk: POSTS_SK, posts, expires_at: clock.now() + CACHE_SECONDS });
  return posts;
}

async function getPosts(req, deps) {
  if (!uses(req, "bsky.posts")) return failure(403, "forbidden");
  const limit = parseLimit(req.query, MAX_POSTS);
  if (limit === null) return failure(400, "bad limit");
  let posts;
  try {
    posts = await playerPosts(deps, req.player.pk, req.player.did);
  } catch (err) {
    if (err?.status === 503) return failure(503, "platform unavailable");
    if (err?.status === 502) return failure(502, "bluesky unavailable");
    throw err;
  }
  return { status: 200, body: posts.slice(0, limit).map(({ text: t }) => ({ text: t })) };
}

/** Registers GET /_platform/v1/bsky/moots and /bsky/posts (signed-in calls). */
export function registerBsky(platform) {
  platform.route("GET", "/_platform/v1/bsky/moots", getMoots, { auth: true });
  platform.route("GET", "/_platform/v1/bsky/posts", getPosts, { auth: true });
}
