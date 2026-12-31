// An app's audience: people who may play because they are in the public
// Bluesky lists or starter packs Nathan names, or are mutuals of an account he
// names, as well as the DIDs in allowlist_dids. It is set only by his config
// (APPS_CONFIG, apps.<name>.audience) and never by an app's manifest.
//
// Why a stored list, refreshed on a schedule, and not a live check at login:
// Bluesky has no public "is this DID in that list" call, so a live check pages
// the whole list for every login and every session check (a mutuals list is
// two full follow lists), and a Bluesky outage or rate limit would lock
// everyone out. The stored list is one DynamoDB read per 60 s per warm Lambda,
// the refresh is the only thing that talks to the lists, and a bad refresh
// leaves the last good list in place. The price is lag: someone removed from a
// list stays for up to the refresh interval (one hour). A block list he controls
// is stricter: it is read by the same refresh, and a DID in it is refused at
// once the refresh has stored it, whatever else says yes.
//
// Config (all optional but one source; at most 12 sources):
//   audience: {
//     lists:         ["at://<did>/app.bsky.graph.list/<rkey>"],          public lists
//     starter_packs: ["at://<did>/app.bsky.graph.starterpack/<rkey>"],   public packs
//     mutuals_of:    ["did:plc:..."],       accounts that follow back, of an account
//     block_lists:   ["at://<owner_did>/app.bsky.graph.list/<rkey>"],    lists he owns
//     owner_did:     "did:plc:...",         required with block_lists, owns every one
//     deny_dids:     ["did:plc:..."],       at most 50
//     max_add:       25                     the most one source may add in one refresh
//   }
//
// Every app the config does not name uses the `default` entry (config.mjs), whose list is stored once, under audience#default.
//
// Stored (table items, no TTL), partition audience#<app>:
//   members  { dids (sorted), count, sig, per_source: [n...], built_at }
//   denied   { dids (sorted), count, sig (of the block lists read), built_at }
//   status   { at, outcome, reason?, fail_streak, ... counts only }
//
// A refresh never replaces a good list with a worse one by itself:
//   - any source that can't be read completely (an error, a malformed answer, a
//     list cut at the page bound, a deleted pack) keeps the last good list;
//   - while the sources are unchanged in the config, a source that shrank to under
//     70% of what it had (or to nothing), or a list that lost over 30% of its
//     members (and more than 3), is held;
//   - a source that adds more than max_add DIDs that were not in the list before
//     is held, and so is a refresh that adds more than twice max_add in all (a list
//     someone else edits can't flood the audience);
//   - more than MAX_MEMBERS is held.
// A held refresh keeps the last good list, records its counts in `status`, logs
// outcome "audience_held" (the alarm in apps.tf watches that) and changes nothing.
// A person looks at the sources and accepts it with { audience_refresh: { app,
// accept: true, expect_count: <the count it showed> } }, which re-reads the sources
// and passes only a result within max_add of that count (an accept without one is held). The first refresh of an app has no list to
// compare with, so every member counts as added: it is held unless it is small (at
// most max_add DIDs in all) or accepted: that is the attended seeding. After the
// sources change in the config, additions are counted against the people already
// listed and the shrink check is skipped (the sources are not the same ones).
// The block lists are read first and stored on their own: a held or failed
// audience refresh never delays them. A block list that can't be read, is too big,
// or reads much shorter than before (the AppView leaves some accounts out) keeps
// the last denied set, stops the refresh (outcome failed or held) and, until a
// denied set has been read from these very block lists, the audience admits no one.
//
// Nothing here logs or stores a handle, and logs carry counts only.
import { createHash } from "node:crypto";
import { loadConfig } from "./config.mjs";
import { log } from "./log.mjs";

export const MAX_MEMBERS = 5000;
export const MAX_SOURCES = 12;
export const MAX_DENY = 50;
export const MAX_ADD_DEFAULT = 25;
export const MAX_ADD_CEILING = 500;
export const SHRINK_FLOOR = 0.7;
export const REMOVED_SHARE = 0.3;
export const REMOVED_SLACK = 3;
const PAGE = 100;
const MAX_PAGES = 100;
const CACHE_SECONDS = 60;
const RETRIES = 2;
const REFRESH_DEADLINE_MS = 150_000;
// A table item is at most 400 KB; stay well under it whatever the DIDs look like.
const MAX_ITEM_BYTES = 300_000;
const itemBytes = (dids) => dids.reduce((n, d) => n + d.length + 3, 0);

const DID_RE = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)$/;
const LIST_URI_RE = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(?:%3[aA][0-9]{1,5})?))\/app\.bsky\.graph\.list\/([A-Za-z0-9._~:-]{1,512})$/;
const PACK_URI_RE = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(?:%3[aA][0-9]{1,5})?))\/app\.bsky\.graph\.starterpack\/([A-Za-z0-9._~:-]{1,512})$/;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isDid = (v) => typeof v === "string" && DID_RE.test(v);

export const audiencePk = (app) => `audience#${app}`;
export const MEMBERS_SK = "members";
export const DENIED_SK = "denied";
export const STATUS_SK = "status";

/**
 * The audience part of an app's config, checked and normalised, or null when it
 * isn't valid. Config that names an audience that doesn't parse is refused
 * whole (config.mjs), so a typo can never silently turn a block list off.
 */
export function parseAudience(raw) {
  if (!isObject(raw)) return null;
  const known = new Set(["lists", "starter_packs", "mutuals_of", "block_lists", "owner_did", "deny_dids", "max_add"]);
  if (!Object.keys(raw).every((k) => known.has(k))) return null;
  const arr = (k, ok, max) => {
    const v = raw[k] ?? [];
    return Array.isArray(v) && v.length <= max && v.every(ok) && new Set(v).size === v.length ? [...v] : null;
  };
  const lists = arr("lists", (u) => typeof u === "string" && LIST_URI_RE.test(u), MAX_SOURCES);
  const packs = arr("starter_packs", (u) => typeof u === "string" && PACK_URI_RE.test(u), MAX_SOURCES);
  const mutuals = arr("mutuals_of", isDid, MAX_SOURCES);
  const blocks = arr("block_lists", (u) => typeof u === "string" && LIST_URI_RE.test(u), MAX_SOURCES);
  const deny = arr("deny_dids", isDid, MAX_DENY);
  if (!lists || !packs || !mutuals || !blocks || !deny) return null;
  if (lists.length + packs.length + mutuals.length > MAX_SOURCES) return null;
  let ownerDid = null;
  if (raw.owner_did !== undefined) {
    if (!isDid(raw.owner_did)) return null;
    ownerDid = raw.owner_did;
  }
  // A block list wins over everything, so it must be one the owner controls.
  if (blocks.length > 0 && (ownerDid === null || !blocks.every((u) => LIST_URI_RE.exec(u)[1] === ownerDid))) return null;
  let maxAdd = MAX_ADD_DEFAULT;
  if (raw.max_add !== undefined) {
    if (!Number.isSafeInteger(raw.max_add) || raw.max_add < 0 || raw.max_add > MAX_ADD_CEILING) return null;
    maxAdd = raw.max_add;
  }
  const sources = [
    ...lists.map((uri) => ({ kind: "list", uri })),
    ...packs.map((uri) => ({ kind: "pack", uri })),
    ...mutuals.map((did) => ({ kind: "mutuals", did })),
  ];
  // One canonical order, so reordering the config never looks like a change of sources.
  sources.sort((a, b) => (a.kind + (a.uri ?? a.did)).localeCompare(b.kind + (b.uri ?? b.did)));
  // An audience with nothing to admit and nothing to refuse is a typo, not a choice.
  if (sources.length === 0 && blocks.length === 0 && deny.length === 0) return null;
  return { sources, block_lists: blocks, owner_did: ownerDid, deny_dids: deny, max_add: maxAdd };
}

/** Identifies the sources as the config names them, so a change of sources is seen. */
export const blocksSig = (spec) => createHash("sha256").update(JSON.stringify([...spec.block_lists].sort())).digest("hex").slice(0, 16);

export function sourcesSig(spec) {
  const parts = spec.sources.map((s) => `${s.kind}:${s.uri ?? s.did}`).sort();
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

// --- Reading Bluesky (public, no token) ---------------------------------------------

const malformed = (what) => Object.assign(new Error(`${what} answer malformed`), { reason: "appview_malformed" });
const failed = (err) => (err?.reason ? err : Object.assign(new Error("AppView failed"), { reason: "appview_failed", cause: err }));
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(bsky, nsid, params, { signal, sleep }) {
  let last;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    signal?.throwIfAborted();
    try {
      return await bsky.get(nsid, params, { signal });
    } catch (err) {
      last = err;
      if (signal?.aborted) break;
      if (attempt < RETRIES) await sleep(500 * (attempt + 1));
    }
  }
  throw failed(last);
}

// Every page of one paged answer: the DIDs of its items, or a throw (a cut list is a throw).
async function pages(bsky, nsid, params, pick, ctx) {
  const dids = new Set();
  let cursor;
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await get(bsky, nsid, { ...params, limit: PAGE, ...(cursor ? { cursor } : {}) }, ctx);
    const items = pick(r);
    if (!Array.isArray(items)) throw malformed(nsid);
    for (const it of items) {
      if (!isObject(it) || typeof it.did !== "string") throw malformed(nsid);
      // Not a DID we could admit (a malformed one) is dropped, never an error.
      if (DID_RE.test(it.did)) dids.add(it.did);
    }
    if (r.cursor != null && typeof r.cursor !== "string") throw malformed(nsid);
    cursor = typeof r.cursor === "string" && r.cursor !== "" ? r.cursor : undefined;
    // An empty page with a cursor is not the end: the AppView filters after paging (taken-down accounts).
    if (!cursor) return dids;
  }
  throw Object.assign(new Error("list too long"), { reason: "appview_failed" });
}

const listMembers = (bsky, uri, ctx) =>
  pages(bsky, "app.bsky.graph.getList", { list: uri }, (r) => (isObject(r) && Array.isArray(r.items) ? r.items.map((i) => (isObject(i) ? i.subject : null)).map((s) => (isObject(s) ? s : {})) : null), ctx);

async function packMembers(bsky, uri, ctx) {
  const r = await get(bsky, "app.bsky.graph.getStarterPack", { starterPack: uri }, ctx);
  const list = isObject(r) && isObject(r.starterPack) ? (r.starterPack.list?.uri ?? r.starterPack.record?.list) : null;
  if (typeof list !== "string" || !LIST_URI_RE.test(list)) throw malformed("getStarterPack");
  return listMembers(bsky, list, ctx);
}

async function mutualsOf(bsky, did, ctx) {
  const follows = await pages(bsky, "app.bsky.graph.getFollows", { actor: did }, (r) => (isObject(r) ? r.follows : null), ctx);
  const followers = await pages(bsky, "app.bsky.graph.getFollowers", { actor: did }, (r) => (isObject(r) ? r.followers : null), ctx);
  return new Set([...follows].filter((d) => followers.has(d)));
}

const sourceMembers = (bsky, s, ctx) =>
  s.kind === "list" ? listMembers(bsky, s.uri, ctx) : s.kind === "pack" ? packMembers(bsky, s.uri, ctx) : mutualsOf(bsky, s.did, ctx);

/**
 * What a refresh would read, counts only and nothing stored: { per_source, union, denied, admitted }
 * (admitted: the union minus the denied). For the attended session (scripts/audience.mjs).
 */
export async function previewAudience(bsky, spec, { sleep = defaultSleep } = {}) {
  const ctx = { signal: AbortSignal.timeout(REFRESH_DEADLINE_MS), sleep };
  const denied = new Set(spec.deny_dids);
  for (const uri of spec.block_lists) for (const d of await listMembers(bsky, uri, ctx)) denied.add(d);
  const per = [];
  for (const s of spec.sources) per.push(await sourceMembers(bsky, s, ctx));
  const union = new Set(per.flatMap((x) => [...x]));
  return {
    per_source: spec.sources.map((s, i) => ({ kind: s.kind, count: per[i].size })),
    union: union.size,
    denied: denied.size,
    admitted: [...union].filter((d) => !denied.has(d)).length,
  };
}

// --- Refresh ---------------------------------------------------------------------------

const sorted = (set) => [...set].sort();

/**
 * Refreshes one app's audience. Returns { outcome, ... counts } and never throws
 * on a Bluesky problem. `outcome` is "ok", "held" or "failed". A table failure
 * throws (the caller logs it). `accept` (with `expectCount`, the count the person saw held) lets a person's decision through a
 * growth or shrink hold; it never lets through a failed read or an oversize list.
 */
export async function refreshApp(deps, app, spec, { accept = false, expectCount, unblock = false, sleep = defaultSleep, deadlineMs = REFRESH_DEADLINE_MS } = {}) {
  const { db, bsky, clock } = deps;
  const at = clock.now();
  const ctx = { signal: AbortSignal.timeout(deadlineMs), sleep };
  const prevStatus = await db.get(audiencePk(app), STATUS_SK);
  const failStreak = Number.isSafeInteger(prevStatus?.fail_streak) ? prevStatus.fail_streak : 0;
  const result = { at, outcome: "ok" };
  const finish = async (outcome, reason, counts = {}) => {
    const streak = outcome === "ok" ? 0 : failStreak + 1;
    const status = { pk: audiencePk(app), sk: STATUS_SK, at, outcome, fail_streak: streak, ...counts, ...(reason ? { reason } : {}) };
    if (outcome === "ok") status.last_ok = at;
    else if (Number.isSafeInteger(prevStatus?.last_ok)) status.last_ok = prevStatus.last_ok;
    await db.put(status);
    log({ at: new Date(at * 1000).toISOString(), app, call: "audience refresh", outcome: outcome === "ok" ? "audience_ok" : `audience_${outcome}`, reason, members: counts.count, added: counts.added, removed: counts.removed });
    return { ...result, outcome, ...(reason ? { reason } : {}), ...counts };
  };

  // 1. The block lists, stored on their own, whatever happens to the rest. A block list
  // that can't be read, or was read in a smaller shape than before, never lets anyone
  // through: the last denied set stays (and the audience stays shut until a denied set
  // read from these very block lists exists), and the refresh is reported as failed or held.
  let deniedCount;
  let blocksTrouble = null;
  let deniedHeld = null;
  // (deny_dids are applied from the config itself at sign-in; only the block lists are stored.)
  if (spec.block_lists.length > 0) {
    const denied = new Set();
    let denyOk = true;
    for (const uri of spec.block_lists) {
      try {
        // The owner is checked again here: a block list is only trusted from the account that owns it.
        if (LIST_URI_RE.exec(uri)?.[1] !== spec.owner_did) throw new Error("not the owner's list");
        for (const d of await listMembers(bsky, uri, ctx)) denied.add(d);
      } catch {
        denyOk = false;
      }
    }
    const prevDenied = await db.get(audiencePk(app), DENIED_SK);
    if (!denyOk) {
      blocksTrouble = ["failed", "audience_failed", { block_lists_unread: true }];
    } else if (itemBytes([...denied]) > MAX_ITEM_BYTES) {
      blocksTrouble = ["failed", "audience_too_big", { denied: denied.size }];
    } else {
      // The denied set only grows by itself. The public AppView may leave an account out of a list it blocks (a block
      // either way, a deletion), so a shorter read never frees anyone: the people already denied stay denied, new ones
      // are added at once, and the shortfall is held for a person, who frees them with accept_unblock.
      const kept = new Set(denied);
      let freed = 0;
      if (!unblock && prevDenied?.sig === blocksSig(spec) && Array.isArray(prevDenied.dids)) {
        for (const d of prevDenied.dids) if (!kept.has(d)) (kept.add(d), freed++);
      }
      await db.put({ pk: audiencePk(app), sk: DENIED_SK, dids: sorted(kept), count: kept.size, sig: blocksSig(spec), built_at: at });
      deniedCount = kept.size;
      if (freed > 0) blocksTrouble = ["held", "audience_shrunk", { denied: kept.size, denied_would_free: freed }];
      deniedHeld = blocksTrouble;
      blocksTrouble = null;
    }
  }
  const blockCounts = deniedCount === undefined ? {} : { denied: deniedCount };
  // The audience itself is not refreshed while a block list is in trouble; the last good list stays.
  if (blocksTrouble) return finish(blocksTrouble[0], blocksTrouble[1], blocksTrouble[2]);

  if (spec.sources.length === 0) return deniedHeld ? finish(deniedHeld[0], deniedHeld[1], { count: 0, ...blockCounts, ...deniedHeld[2] }) : finish("ok", undefined, { count: 0, ...blockCounts });

  // 2. The sources: all of them, or the last good list stays.
  const perSource = [];
  try {
    for (const s of spec.sources) perSource.push(await sourceMembers(bsky, s, ctx));
  } catch (err) {
    return finish("failed", "audience_failed", { ...blockCounts, appview_reason: err?.reason === "appview_malformed" ? "malformed" : "read" });
  }
  const union = new Set(perSource.flatMap((s) => [...s]));
  const counts = perSource.map((s) => s.size);
  const sig = sourcesSig(spec);
  const prev = await db.get(audiencePk(app), MEMBERS_SK);
  const prevSet = new Set(Array.isArray(prev?.dids) ? prev.dids : []);
  const sameSources = prev?.sig === sig && Array.isArray(prev.per_source) && prev.per_source.length === counts.length;
  const added = [...union].filter((d) => !prevSet.has(d)).length;
  const removed = prev ? [...prevSet].filter((d) => !union.has(d)).length : 0;
  const perAdded = perSource.map((s) => [...s].filter((d) => !prevSet.has(d)).length);
  const info = { ...blockCounts, count: union.size, added, removed, per_source: counts, per_added: perAdded };

  if (union.size > MAX_MEMBERS || itemBytes([...union]) > MAX_ITEM_BYTES) return finish("held", "audience_too_big", info);
  // An accept answers the count a person saw held (expect_count), not whatever the lists say a minute later:
  // a result more than max_add away from it, or an accept without it, is held again.
  if (accept && (!Number.isSafeInteger(expectCount) || Math.abs(union.size - expectCount) > spec.max_add)) {
    return finish("held", "audience_growth", { ...info, accept_refused: true });
  }

  if (!accept) {
    // Shrinking: against the same sources only.
    if (sameSources) {
      const shrunk = counts.some((n, i) => prev.per_source[i] > 0 && (n === 0 || (prev.per_source[i] >= 10 && n < Math.ceil(prev.per_source[i] * SHRINK_FLOOR))));
      if (shrunk || (prevSet.size > 0 && removed > prevSet.size * REMOVED_SHARE + REMOVED_SLACK)) return finish("held", "audience_shrunk", info);
    }
    // Growing: from nothing, or from other sources, every DID is "added", so only a small seed passes alone.
    // Each source may add max_add; all of them together twice that, so five lists can't each add the limit.
    if (perAdded.some((n) => n > spec.max_add) || added > spec.max_add * 2) return finish("held", "audience_growth", info);
  }
  if (union.size === 0 && prevSet.size > 0 && !accept) return finish("held", "audience_shrunk", info);

  await db.put({ pk: audiencePk(app), sk: MEMBERS_SK, dids: sorted(union), count: union.size, sig, per_source: counts, built_at: at });
  // A held denied set (a block list that read shorter) is still a hold for the alarm, though the audience was refreshed.
  if (deniedHeld) return finish(deniedHeld[0], deniedHeld[1], { ...info, ...deniedHeld[2] });
  return finish("ok", undefined, info);
}

/**
 * Refreshes every app whose config has an audience, or only `app`. One app's
 * failure never stops the next. Returns { <app>: result } (counts only).
 */
export async function refreshAudiences(deps, { app, accept = false, expectCount, unblock = false, sleep } = {}) {
  const config = await loadConfig(deps.ssm, deps.clock, deps.env.CONFIG_PARAM);
  const out = {};
  if (!config) return { error: "config unreadable" };
  if ((accept || unblock) && typeof app !== "string") return { error: "accept needs an app" };
  // One budget for all apps, under the Lambda's 300 s: an app that gets under 10 s of it is skipped and says so.
  const end = Date.now() + 240_000;
  for (const [name, a] of Object.entries(config.apps)) {
    if ((app !== undefined && name !== app) || !a.audience) continue;
    const left = Math.min(REFRESH_DEADLINE_MS, end - Date.now());
    if (left < 10_000) {
      log({ at: new Date(deps.clock.now() * 1000).toISOString(), app: name, call: "audience refresh", outcome: "audience_failed", reason: "audience_failed" });
      out[name] = { outcome: "failed", reason: "audience_failed", skipped: true };
      continue;
    }
    try {
      out[name] = await refreshApp(deps, name, a.audience, { accept: accept === true, expectCount, unblock: unblock === true, sleep, deadlineMs: left });
    } catch {
      log({ at: new Date(deps.clock.now() * 1000).toISOString(), app: name, call: "audience refresh", outcome: "audience_failed", reason: "store_failed" });
      out[name] = { outcome: "failed", reason: "store_failed" };
    }
  }
  return out;
}

// --- Reading the stored list (every request) ----------------------------------------

const caches = new WeakMap();

/**
 * The stored audience: { members: Set, denied: Set, deniedKnown }. Cached 60 s
 * per warm Lambda, per Db. A failed read throws and is not cached.
 */
export async function loadAudience(db, clock, app) {
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const now = clock.now();
  const hit = cache.get(app);
  if (hit && now - hit.at < CACHE_SECONDS) return hit.value;
  const [m, d] = await Promise.all([db.get(audiencePk(app), MEMBERS_SK), db.get(audiencePk(app), DENIED_SK)]);
  const value = {
    members: new Set(Array.isArray(m?.dids) ? m.dids.filter(isDid) : []),
    denied: new Set(Array.isArray(d?.dids) ? d.dids.filter(isDid) : []),
    deniedKnown: Boolean(d),
    deniedSig: typeof d?.sig === "string" ? d.sig : null,
  };
  cache.set(app, { value, at: now });
  return value;
}

/**
 * The settings with the audience applied: `allowlist.has(did)` is true for a DID
 * in allowlist_dids or in the stored audience, unless it is denied. With
 * block lists in the config and none read from exactly those lists yet, the audience
 * admits no one (allowlist_dids still do): a block list never read is not "empty".
 */
export function withAudience(settings, spec, stored) {
  const base = settings.allowlist;
  const deny = new Set(spec.deny_dids);
  // The stored denied set counts only while the config still names block lists (a removed block list stops denying),
  // and the audience opens only once a denied set read from exactly these block lists is stored.
  const blocks = spec.block_lists.length > 0;
  const open = !blocks || (stored.deniedKnown && stored.deniedSig === blocksSig(spec));
  return {
    ...settings,
    allowlist: {
      has: (did) => typeof did === "string" && !deny.has(did) && !(blocks && stored.denied.has(did)) && (base.has(did) || (open && stored.members.has(did))),
    },
  };
}
