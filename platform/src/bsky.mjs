// Bluesky: the player's moots and own posts, read from the public AppView.
//
// The AppView client (deps.bsky) has one call:
//
//   bsky.get(nsid, params, { signal }?) -> parsed JSON
//
// It throws on a non-2xx answer, a timeout, or an NSID not in APPVIEW_CALLS.
// An array param repeats (actors=a&actors=b). handler.mjs builds the real one
// with publicAppView(); tests use a fake. No call carries a token.
//
// What is kept, per player per app (playerPk):
//   bsky#moots    { moots: [{ ref, did, handle, display_name, avatar }] }   24 h
//   bsky#posts    { posts: [{ text }] }                                    24 h
//   bsky#me       { did, handle, display_name, avatar }                    24 h
//   hidden#<ref>  { hidden_at }                                            no expiry
// `avatar` is a https://cdn.bsky.app/ URL or null, never the image. Block
// state is used once, at login, and never stored. Mutes are private to the
// player and never read; instead a player hides a moot (POST
// /bsky/moots/<ref>/hide), which keeps a hidden#<ref> item (the ref only,
// no DID and no hash of one) until DELETE /bsky/moots/hidden or DELETE /me.
// The hidden items are what decides: GET /bsky/moots and resolveRef leave
// out a hidden ref whatever the stored list says, so no stale write of the
// list (two hides at once, a login during a hide) brings one back. GET
// /bsky/moots answers only { ref, handle, display_name }; a ref is opaque and
// per app.
//
// At login (auth.mjs's callback):
//   1. { ids, truncated, profiles } = await candidateMoots(deps.bsky, did)
//   2. at once:
//      blockedDids = await blockedMoots(deps.bsky, did, ids)   (getRelationships, 30 a call)
//      { ids, profiles } = await closeness(deps.repos, did, ...)   (closeness.mjs: closest first)
//   3. await refreshMoots(deps, { app, did, candidates: ids, truncated, profiles, blockedDids })
// Closeness only orders the candidates, from the player's own public records
// (likes, reposts, replies, quotes, mentions); ties keep the follows order,
// and when it can't read them the order is the follows order. It never fails
// the login, and no score is kept. So the stored list is the 50 closest that
// can be shown, and GET /bsky/moots answers them closest first.
// The profiles are the follows answer's own profile views (handle, display
// name, avatar, labels); nothing else is read for them. An AppView answer
// that isn't the expected shape is an error, never an empty list:
// candidateMoots, blockedMoots and fetchOwnPosts throw (with reason
// "appview_malformed"), so nothing is dropped and nothing is cached. When a
// list stops at the page bound with more to read (`truncated`), absence from
// it proves nothing, and refreshMoots drops only the candidates seen blocked,
// not found or hidden. refreshMoots throws when it can't finish (ref secret
// unreadable, Db or S3 failing); the login must then fail closed (503) and
// set no session.
import { createHash, createHmac } from "node:crypto";
import { failure } from "./http.mjs";
import { playerPk } from "./app.mjs";

export const APPVIEW = "https://public.api.bsky.app/xrpc/";
export const APPVIEW_CALLS = new Set([
  "app.bsky.graph.getFollows",
  "app.bsky.graph.getFollowers",
  "app.bsky.actor.getProfiles",
  "app.bsky.feed.getAuthorFeed",
  "app.bsky.graph.getRelationships",
  "app.bsky.graph.getList",
  "app.bsky.graph.getStarterPack",
]);
export const MOOTS_SK = "bsky#moots";
// The player's own profile, for the reserved ref "me" (a shared image recipe run for the player).
export const ME_SK = "bsky#me";
export const ME_REF = "me";
export const HIDDEN_PREFIX = "hidden#";
export const MAX_HIDDEN = 2000;
export const POSTS_SK = "bsky#posts";
export const MAX_MOOTS = 50;
export const MAX_POSTS = 50;
export const CACHE_SECONDS = 24 * 3600;
const PAGE = 100;
const MAX_PAGES = 20;
const POST_PAGES = 3;
const RELATIONSHIPS_PER_CALL = 30; // getRelationships' own limit on `others`
const RELATIONSHIP_CALLS_AT_ONCE = 4;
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
 * Every page of one list, at most MAX_PAGES of PAGE each: { items, truncated }.
 * `truncated` is true when the last page read still had a cursor. An answer
 * without the list, or with an item that has no DID, throws.
 */
async function allPages(bsky, nsid, key, actor) {
  const items = [];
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
      items.push(it);
    }
    if (r.cursor != null && typeof r.cursor !== "string") throw malformed(nsid);
    cursor = typeof r.cursor === "string" && r.cursor !== "" ? r.cursor : undefined;
    if (!cursor || r[key].length === 0) return { items, truncated: false };
  }
  return { items, truncated: true };
}

/**
 * The player's mutuals, follows that also follow back, in the player's follows
 * order: { ids, truncated, profiles }. `truncated` is true when either list
 * was cut at the page bound, so a mutual may be missing from `ids`.
 * `profiles` are the follows answer's profile views for `ids`.
 */
export async function candidateMoots(bsky, did) {
  const follows = await allPages(bsky, "app.bsky.graph.getFollows", "follows", did);
  const followers = await allPages(bsky, "app.bsky.graph.getFollowers", "followers", did);
  const back = new Set(followers.items.map((it) => it.did));
  const seen = new Set();
  const ids = [];
  const profiles = [];
  for (const p of follows.items) {
    const d = p.did;
    if (d === did || seen.has(d) || !back.has(d)) continue;
    seen.add(d);
    ids.push(d);
    profiles.push(p);
  }
  return { ids, truncated: follows.truncated || followers.truncated, profiles };
}

const BLOCK_FIELDS = ["blocking", "blockedBy", "blockingByList", "blockedByList"];
const relFailed = (err) => (err?.reason ? err : Object.assign(new Error("getRelationships failed"), { reason: "relationships_failed", cause: err }));

/**
 * The candidates that can't be shown: blocked either way, directly or by a
 * list, or not found. Read from the public getRelationships, 30 a call and
 * RELATIONSHIP_CALLS_AT_ONCE at once, for every candidate, each call bounded
 * by `signal`. Fails closed: a failed call throws "relationships_failed", and
 * an answer about another actor, with an item of neither shape or a block
 * field that isn't a string, with a DID not asked, missing a DID asked, or
 * with the player not found, throws "appview_malformed". A DID answered twice
 * is accepted; a block in either copy excludes it.
 */
export async function blockedMoots(bsky, did, candidates, { signal } = {}) {
  const batches = [];
  for (let i = 0; i < candidates.length; i += RELATIONSHIPS_PER_CALL) batches.push(candidates.slice(i, i + RELATIONSHIPS_PER_CALL));
  const out = [];
  for (let i = 0; i < batches.length; i += RELATIONSHIP_CALLS_AT_ONCE) {
    signal?.throwIfAborted();
    const round = batches.slice(i, i + RELATIONSHIP_CALLS_AT_ONCE);
    let answers;
    try {
      answers = await Promise.all(round.map((others) => bsky.get("app.bsky.graph.getRelationships", { actor: did, others }, { signal })));
    } catch (err) {
      throw relFailed(err);
    }
    for (const [j, r] of answers.entries()) out.push(...checkRelationships(r, did, round[j]));
  }
  return out;
}

// One getRelationships answer for `asked`: the DIDs in it that are blocked or not found.
function checkRelationships(r, did, asked) {
  const bad = () => malformed("getRelationships");
  if (!isObject(r) || r.actor !== did || !Array.isArray(r.relationships)) throw bad();
  const want = new Set(asked);
  const got = new Set();
  const out = [];
  for (const it of r.relationships) {
    if (!isObject(it)) throw bad();
    if (it.notFound === true) {
      if (it.$type !== undefined && it.$type !== "app.bsky.graph.defs#notFoundActor") throw bad();
      // The player not found is never "no blocks".
      if (typeof it.actor !== "string" || !want.has(it.actor)) throw bad();
      got.add(it.actor);
      out.push(it.actor);
      continue;
    }
    if (it.$type !== undefined && it.$type !== "app.bsky.graph.defs#relationship") throw bad();
    if (typeof it.did !== "string" || !want.has(it.did)) throw bad();
    for (const f of BLOCK_FIELDS) if (it[f] !== undefined && typeof it[f] !== "string") throw bad();
    got.add(it.did);
    if (BLOCK_FIELDS.some((f) => it[f] !== undefined)) out.push(it.did);
  }
  for (const d of want) if (!got.has(d)) throw bad();
  return out;
}

/** An opaque, per-app ID for a moot: the first 16 characters of base64url(HMAC-SHA256(secret, "app|did")). */
export const mootRef = (refSecret, app, did) => createHmac("sha256", refSecret).update(`${app}|${did}`).digest("base64url").slice(0, 16);

const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * The moot list: at most 50, without anyone blocked either way, not found,
 * hidden by the player, without a profile or a valid handle, or labeled
 * !no-unauthenticated. With `candidates` (at login, closest first), the order is theirs and a candidate
 * with no profile is left out; without it, the order is the profiles'.
 */
export function buildMootList({ candidates, profiles, blockedDids = [], hiddenDids = [] }, refSecret, app) {
  if (typeof refSecret !== "string" || refSecret === "") throw new Error("no ref secret");
  const excluded = new Set([...blockedDids, ...hiddenDids]);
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
    const view = shownProfile(byDid.get(did));
    if (view) out.push({ ref: mootRef(refSecret, app, did), did, ...view });
  }
  return out;
}

// What a profile view shows of someone (handle, display name, avatar), or null when it
// can't be shown: no valid handle, or a label asking not to be. One rule for a moot and for
// the player's own picture, so both are made from the same fields.
function shownProfile(p) {
  if (!p || typeof p.handle !== "string" || p.handle === "" || p.handle === "handle.invalid") return null;
  if (Array.isArray(p.labels) && p.labels.some((l) => HIDDEN_LABELS.has(l?.val))) return null;
  return {
    handle: text(p.handle, 253),
    display_name: text(p.displayName, 640),
    avatar: typeof p.avatar === "string" && p.avatar.startsWith(AVATAR_PREFIX) ? p.avatar : null,
  };
}

/**
 * The login step for the reserved ref "me": keeps the player's own profile (the AppView's
 * answer for their DID) at bsky#me for 24 h, as a moot is kept, under the same rules: a
 * profile that couldn't be shown as a moot is not kept, and an older copy goes.
 */
export async function refreshOwn(deps, { app, did, profile }) {
  const pk = playerPk(app, did);
  const view = profile?.did === did ? shownProfile(profile) : null;
  if (view) await deps.db.put({ pk, sk: ME_SK, did, ...view, expires_at: deps.clock.now() + CACHE_SECONDS });
  else {
    // Nothing to be made from: the profile goes, and so do the player's own pictures made for "me" (a shared one stays: it is every player's).
    await deps.db.delete(pk, ME_SK);
    await dropWhere(deps.db, deps.s3, app, did, deps.env?.BUCKET, () => false, () => false, true);
  }
}

/**
 * Whose creatures stay at login: every mutual (each of `candidates`) that is
 * not blocked either way, not found, or hidden. Being past the 50-cap, or
 * left out of the list for any other reason (no profile, a label, an invalid
 * handle), does not drop creatures. Returns [{ ref, did }] for dropStale.
 */
export function keptMoots({ candidates, blockedDids = [], hiddenDids = [] }, refSecret, app) {
  if (typeof refSecret !== "string" || refSecret === "") throw new Error("no ref secret");
  const excluded = new Set([...blockedDids, ...hiddenDids]);
  const out = [];
  const seen = new Set();
  for (const did of Array.isArray(candidates) ? candidates : []) {
    if (typeof did !== "string" || !DID_RE.test(did) || seen.has(did) || excluded.has(did)) continue;
    seen.add(did);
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
 * The candidates seen blocked, not found or hidden ([{ ref, did }]). When a
 * list was truncated, only these lose their creatures (dropOnly).
 */
export function excludedMoots({ candidates, blockedDids = [], hiddenDids = [] }, refSecret, app) {
  if (typeof refSecret !== "string" || refSecret === "") throw new Error("no ref secret");
  const excluded = new Set([...blockedDids, ...hiddenDids]);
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
 * keptMoots: still a mutual, not blocked or hidden): motif#<sha256(did)[:16]> items, gen#<recipe>#<hash>#<ref>#<p16>
 * items, job#<id> items with a moot `ref` (a text job keeps its text there; a
 * running one then writes nothing back, see ai.mjs), and media#<id> items with
 * a moot `ref` (not "-"), with their S3 objects. It works
 * from what is in the partition, not from the old list, so it holds even when
 * the old list has expired. Media objects are deleted only under the player's
 * own media/<app>/<sha256(did)[:16]>/ prefix: a media item for a shared image
 * (`shared`, see media.mjs) loses only the player's item, never the shared object.
 */
export async function dropStale(db, s3, app, did, kept, bucket) {
  const keptRefs = new Set(kept.map((m) => m.ref));
  const keptMotifs = new Set(kept.map((m) => `motif#${sha16(m.did)}`));
  return dropWhere(db, s3, app, did, bucket, (ref) => !keptRefs.has(ref), (sk) => !keptMotifs.has(sk));
}

/**
 * The same deletions as dropStale, for only the moots in `gone` ([{ ref, did }]).
 * Used when a list was truncated: absence from it is no proof, so only those
 * seen blocked, not found or hidden go.
 */
export async function dropOnly(db, s3, app, did, gone, bucket) {
  const goneRefs = new Set(gone.map((m) => m.ref));
  const goneMotifs = new Set(gone.map((m) => `motif#${sha16(m.did)}`));
  return dropWhere(db, s3, app, did, bucket, (ref) => goneRefs.has(ref), (sk) => goneMotifs.has(sk));
}

async function dropWhere(db, s3, app, did, bucket, dropRefOf, dropMotif, own = false) {
  const pk = playerPk(app, did);
  const mediaDir = `media/${app}/${sha16(did)}/`;

  // The player's own picture (ref "me") and its motif stay: the profile is refreshed at login.
  const dropRef = own ? (ref) => ref === ME_REF : (ref) => ref !== ME_REF && dropRefOf(ref);
  for (const it of await db.query(pk, { skPrefix: "motif#" })) {
    if (it.sk !== `motif#${sha16(did)}` && dropMotif(it.sk)) await db.delete(pk, it.sk);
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
    // A shared image's object is every player's, and stays (its key is under
    // media/<app>/shared/ anyway, never the player's own folder).
    if (it.shared === undefined && typeof it.key === "string" && it.key.startsWith(mediaDir) && !it.key.includes("..")) {
      if (!bucket) throw new Error("no bucket");
      await s3.deleteObject(bucket, it.key);
    }
    await db.delete(pk, it.sk);
  }
}

/** The refs the player has hidden in this app (a Set). */
export async function hiddenRefs(db, pk) {
  return new Set((await db.query(pk, { skPrefix: HIDDEN_PREFIX })).map((it) => it.sk.slice(HIDDEN_PREFIX.length)));
}

/**
 * The login step: builds the moot list, drops what belonged to moots that
 * are no longer mutuals, are blocked either way, not found, or hidden
 * (keptMoots), then stores it at bsky#moots for 24 h. With `truncated` (a
 * list cut at the page bound), it drops only what belonged to candidates seen
 * blocked, not found or hidden (excludedMoots). Returns how many moots it
 * kept. Throws when any part fails.
 */
export async function refreshMoots(deps, { app, did, candidates, truncated = false, profiles, blockedDids }) {
  const { db, s3, ssm, clock, env } = deps;
  const secret = await refSecret(ssm, env.REF_SECRET_PARAM);
  const pk = playerPk(app, did);
  const hidden = await hiddenRefs(db, pk);
  const hiddenDids = (Array.isArray(candidates) ? candidates : []).filter((d) => typeof d === "string" && hidden.has(mootRef(secret, app, d)));
  const lists = { candidates, profiles, blockedDids, hiddenDids };
  const moots = buildMootList(lists, secret, app);
  if (truncated) await dropOnly(db, s3, app, did, excludedMoots(lists, secret, app), env.BUCKET);
  else await dropStale(db, s3, app, did, keptMoots(lists, secret, app), env.BUCKET);
  await db.put({ pk, sk: MOOTS_SK, moots, expires_at: clock.now() + CACHE_SECONDS });
  return moots.length;
}

/** The stored moot for a ref, or null (no list, expired, not in it, or hidden). ai.mjs uses it. */
export async function resolveRef(db, pk, ref) {
  if (ref === ME_REF) {
    // The player's own profile, as a moot-shaped value. It is never in the list and can't be hidden.
    const me = await db.get(pk, ME_SK);
    return typeof me?.did === "string" ? { ref: ME_REF, did: me.did, handle: me.handle, display_name: me.display_name, avatar: me.avatar } : null;
  }
  if (typeof ref !== "string" || !REF_RE.test(ref)) return null;
  const item = await db.get(pk, MOOTS_SK);
  if (!Array.isArray(item?.moots)) return null;
  const moot = item.moots.find((m) => m.ref === ref);
  if (!moot) return null;
  // The hidden item decides, whatever the list says.
  if (await db.get(pk, `${HIDDEN_PREFIX}${ref}`)) return null;
  return moot;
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
  const hidden = await hiddenRefs(deps.db, req.player.pk);
  return { status: 200, body: item.moots.filter((m) => !hidden.has(m.ref)).slice(0, limit).map(({ ref, handle, display_name }) => ({ ref, handle, display_name })) };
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

const unavailable = () => ({ ...failure(503, "platform unavailable"), reason: "store_failed" });

/**
 * POST /bsky/moots/<ref>/hide: 204. A hidden#<ref> item is written first, and
 * from then on GET /bsky/moots and resolveRef leave the moot out (the stored
 * list itself is left as it is until the next login). Then its creatures,
 * jobs, media and motif go (as dropStale deletes them), and every later login
 * leaves it out until DELETE /bsky/moots/hidden. Hiding a hidden ref again is
 * 204 and deletes again (the motif too while the stored list still holds the
 * moot; a later login has dropped it already). 404 unknown ref (not in the
 * list, not hidden), 401 { relogin: true } (no list), 409 too many hidden
 * (MAX_HIDDEN already), 503 (Db or S3 failing).
 */
async function hideMoot(req, deps) {
  if (!uses(req, "bsky.moots")) return failure(403, "forbidden");
  const ref = req.params?.ref;
  if (typeof ref !== "string" || !REF_RE.test(ref)) return failure(404, "unknown ref");
  const { db, s3, clock, env } = deps;
  const pk = req.player.pk;
  const sk = `${HIDDEN_PREFIX}${ref}`;
  try {
    const item = await db.get(pk, MOOTS_SK);
    if (!Array.isArray(item?.moots)) return { status: 401, body: { relogin: true } };
    const moot = item.moots.find((m) => m.ref === ref);
    if (!(await db.get(pk, sk))) {
      if (!moot) return failure(404, "unknown ref");
      if ((await db.query(pk, { skPrefix: HIDDEN_PREFIX })).length >= MAX_HIDDEN) return failure(409, "too many hidden");
      // First: from here on no answer lists it and no run can name it.
      await db.put({ pk, sk, hidden_at: clock.now() });
    }
    // The stored list is never written here (only a login writes it), so a
    // login that runs meanwhile keeps what it dropped. The moot stays in the
    // stored list until the next login, so a re-hide still knows its motif key.
    const motif = moot && typeof moot.did === "string" ? `motif#${sha16(moot.did)}` : null;
    await dropWhere(db, s3, req.app, req.player.did, env.BUCKET, (r) => r === ref, (m) => m === motif);
  } catch {
    return unavailable();
  }
  return { status: 204 };
}

/** DELETE /bsky/moots/hidden: 204, every hidden#<ref> gone; the moots come back at the next login. 503 (Db failing). */
async function unhideAll(req, deps) {
  if (!uses(req, "bsky.moots")) return failure(403, "forbidden");
  try {
    for (const it of await deps.db.query(req.player.pk, { skPrefix: HIDDEN_PREFIX })) await deps.db.delete(req.player.pk, it.sk);
  } catch {
    return unavailable();
  }
  return { status: 204 };
}

/** Registers GET /_platform/v1/bsky/moots and /bsky/posts, POST /bsky/moots/:ref/hide and DELETE /bsky/moots/hidden (signed-in calls). */
export function registerBsky(platform) {
  platform.route("GET", "/_platform/v1/bsky/moots", getMoots, { auth: true });
  platform.route("GET", "/_platform/v1/bsky/posts", getPosts, { auth: true });
  platform.route("POST", "/_platform/v1/bsky/moots/:ref/hide", hideMoot, { auth: true });
  platform.route("DELETE", "/_platform/v1/bsky/moots/hidden", unhideAll, { auth: true });
}
