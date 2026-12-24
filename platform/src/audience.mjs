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
//     audience_files: ["audience/<app>.json"],   Simcluster files in the apps bucket (OFF unless named)
//     max_add:       25                     the most one source may add in one refresh
//   }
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
// An audience file (audience-file.mjs; its format is the Simcluster's FORMAT.md) is one more source, read
// from the apps bucket, not from Bluesky, and only when the config names one: with none, nothing here reads
// S3. A file that is missing (or that the role may not read), unreadable, too big, malformed, for another
// app, expired, older than FILE_MAX_AGE_SECONDS or older than the last file accepted (a rollback) is a source
// that "can't be read completely": the last good list stays. A file that moved a lot is held like a pack
// (shrink under 70%, or growth over max_add, needs an attended accept). The file's `deny` is stored apart
// (FILE_DENIED_SK) and, like the block lists' denied set, only grows by itself: accept_unblock frees it.
//
// Nothing here logs or stores a handle, and logs carry counts only.
import { createHash } from "node:crypto";
import { MAX_FILE_BYTES, parseAudienceFile } from "./audience-file.mjs";
import { loadConfig } from "./config.mjs";
import { log } from "./log.mjs";

export const MAX_MEMBERS = 5000;
export const MAX_SOURCES = 12;
export const FILE_MAX_AGE_SECONDS = 4 * 86400; // a daily job missing two runs is stale
export const FILE_SKEW_SECONDS = 3600; // a file dated further ahead than this is not believed
export const FILE_DENY_GROWTH = 25; // a file may add this many denied people (or 10%) in one refresh unattended
export const FILE_DENY_BASE_SECONDS = 7 * 86400; // unattended deny growth is counted over this long, then the count starts again
export const MAX_FILE_DENIED = 5000; // the stored denied set from files, which must fit a table item
const FILE_TIMEOUT_MS = 20_000;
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
const FILE_KEY_RE = /^audience\/([a-z0-9][a-z0-9-]{0,30}[a-z0-9])\.json$/;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isDid = (v) => typeof v === "string" && DID_RE.test(v);

export const audiencePk = (app) => `audience#${app}`;
export const MEMBERS_SK = "members";
export const DENIED_SK = "denied";
export const STATUS_SK = "status";
export const FILE_DENIED_SK = "filedenied";
export const SUPERSEDED_SK = "superseded"; // how many refreshes in a row lost a race (counts only)
export const FILE_SET_SK = "fileset"; // who the files named at the last accepted refresh

/**
 * The audience part of an app's config, checked and normalised, or null when it
 * isn't valid. `app` is the app it belongs to: audience_files, if named, is exactly ["audience/<app>.json"]
 * (at most one entry, that app's own), and without an `app` it is refused. Config that names an audience that doesn't parse is refused
 * whole (config.mjs), so a typo can never silently turn a block list off.
 */
export function parseAudience(raw, app) {
  if (!isObject(raw)) return null;
  const known = new Set(["lists", "starter_packs", "mutuals_of", "block_lists", "owner_did", "deny_dids", "max_add", "audience_files"]);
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
  const files = arr("audience_files", (k) => typeof k === "string" && FILE_KEY_RE.test(k) && k === `audience/${app}.json`, 1);
  if (!lists || !packs || !mutuals || !blocks || !deny || !files) return null;
  if (lists.length + packs.length + mutuals.length + files.length > MAX_SOURCES) return null;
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
    ...files.map((key) => ({ kind: "file", key })),
  ];
  // One canonical order, so reordering the config never looks like a change of sources.
  sources.sort((a, b) => (a.kind + (a.uri ?? a.did ?? a.key)).localeCompare(b.kind + (b.uri ?? b.did ?? b.key)));
  // An audience with nothing to admit and nothing to refuse is a typo, not a choice.
  if (sources.length === 0 && blocks.length === 0 && deny.length === 0) return null;
  return { sources, block_lists: blocks, owner_did: ownerDid, deny_dids: deny, max_add: maxAdd };
}

/** Identifies the sources as the config names them, so a change of sources is seen. */
export const blocksSig = (spec) => createHash("sha256").update(JSON.stringify([...spec.block_lists].sort())).digest("hex").slice(0, 16);

/** Identifies the audience files named, so removing one stops its deny at once. */
export const filesOf = (spec) => spec.sources.filter((s) => s.kind === "file");

export function sourcesSig(spec) {
  const parts = spec.sources.map((s) => `${s.kind}:${s.uri ?? s.did ?? s.key}`).sort();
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
  s.kind === "file" ? Promise.reject(new Error("a file is not read from Bluesky")) : s.kind === "list" ? listMembers(bsky, s.uri, ctx) : s.kind === "pack" ? packMembers(bsky, s.uri, ctx) : mutualsOf(bsky, s.did, ctx);

// --- Reading an audience file (the apps bucket, not Bluesky) ------------------------------

// Missing: S3 says NoSuchKey/404, or 403 AccessDenied when the role can't list the bucket (it can't, here).
// All three are the same "not there" and say nothing more.
const isMissing = (err) => err?.name === "NoSuchKey" || err?.name === "AccessDenied" || err?.name === "NotFound" || [403, 404].includes(err?.$metadata?.httpStatusCode);

/**
 * Judges one file's bytes, counts and codes only. Returns { outcome, ... }:
 *   "ok" (dids, deny, gen), or a source that can't be read completely:
 *   "malformed" | "too_big" | "stale" (expired, or generated more than FILE_MAX_AGE_SECONDS ago) | "rollback"
 *   (generated before the last accepted file). A stale or rolled-back file still carries its `deny`, which only
 *   ever adds people to the denied set; a malformed one carries nothing.
 */
export function judgeFile(bytes, app, now, lastGen) {
  if (bytes.length > MAX_FILE_BYTES) return { outcome: "too_big" };
  const p = parseAudienceFile(bytes, app, now, { allowExpired: true });
  if (!p) return { outcome: "malformed" };
  if (p.generatedAt > now + FILE_SKEW_SECONDS) return { outcome: "malformed" };
  if (p.deny.size > MAX_FILE_DENIED || itemBytes([...p.deny]) > MAX_ITEM_BYTES) return { outcome: "too_big" };
  const base = { deny: p.deny, gen: p.generatedAt };
  if (p.expired || now - p.generatedAt > FILE_MAX_AGE_SECONDS) return { outcome: "stale", ...base };
  if (Number.isSafeInteger(lastGen) && p.generatedAt < lastGen) return { outcome: "rollback", ...base };
  return { outcome: "ok", dids: p.dids, ...base };
}

// One S3 read of an audience file, then judged. Never throws: a read that fails is "missing" (not there, or not
// allowed, which look the same) or "read" (anything else, including the deadline).
async function readFile(deps, app, key, lastGen, now, ctx) {
  const bucket = deps.env?.BUCKET;
  if (!deps.s3 || !bucket) return { outcome: "read" };
  let bytes;
  try {
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(FILE_TIMEOUT_MS)]);
    bytes = await deps.s3.getObjectLimited(bucket, key, { maxBytes: MAX_FILE_BYTES, signal });
  } catch (err) {
    if (err?.reason === "too_big") return { outcome: "too_big" };
    return { outcome: isMissing(err) ? "missing" : "read" };
  }
  if (!Buffer.isBuffer(bytes)) return { outcome: "read" };
  return judgeFile(bytes, app, now, lastGen);
}

/**
 * What a refresh would read, counts only and nothing stored: { per_source, union, denied, admitted }
 * (admitted: the union minus the denied). For the attended session (scripts/audience.mjs).
 */
export async function previewAudience(bsky, spec, { sleep = defaultSleep, app, files, now = Math.floor(Date.now() / 1000) } = {}) {
  const ctx = { signal: AbortSignal.timeout(REFRESH_DEADLINE_MS), sleep };
  const denied = new Set(spec.deny_dids);
  for (const uri of spec.block_lists) for (const d of await listMembers(bsky, uri, ctx)) denied.add(d);
  const per = [];
  const outcomes = [];
  for (const s of spec.sources) {
    if (s.kind !== "file") {
      per.push(await sourceMembers(bsky, s, ctx));
      outcomes.push(undefined);
      continue;
    }
    // A file is read from a local copy a person fetched (this script touches no AWS); none given: not checked.
    const bytes = files?.[s.key];
    const r = Buffer.isBuffer(bytes) ? judgeFile(bytes, app, now, undefined) : { outcome: files ? "missing" : "not_checked" };
    for (const d of r.deny ?? []) denied.add(d);
    per.push(r.outcome === "ok" ? r.dids : new Set());
    outcomes.push(r.outcome);
  }
  const union = new Set(per.flatMap((x) => [...x]));
  return {
    per_source: spec.sources.map((s, i) => ({ kind: s.kind, count: per[i].size, ...(outcomes[i] ? { outcome: outcomes[i] } : {}) })),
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
export async function refreshApp(deps, app, spec, { accept = false, expectCount, expectDenyAdd, unblock = false, sleep = defaultSleep, deadlineMs = REFRESH_DEADLINE_MS } = {}) {
  const { db, bsky, clock } = deps;
  const at = clock.now();
  const ctx = { signal: AbortSignal.timeout(deadlineMs), sleep };
  const prevStatus = await db.get(audiencePk(app), STATUS_SK);
  const failStreak = Number.isSafeInteger(prevStatus?.fail_streak) ? prevStatus.fail_streak : 0;
  const result = { at, outcome: "ok" };
  // Audience files (none unless the config names one: then nothing below touches S3). All are read first, so
  // the status says what became of each, in the order of the sources, as codes and never a name.
  const files = filesOf(spec);
  const fileRes = new Map();
  // Everything this refresh will write conditionally is read here, before any slow read of a source: the list, the
  // block lists' denied set and the files' denied set, each with its revision. A person's accept or accept_unblock
  // that lands during the (slow) reads then makes the matching write fail the condition, never be undone by it.
  const prevMembers = await db.get(audiencePk(app), MEMBERS_SK);
  const prevDenied = spec.block_lists.length > 0 ? await db.get(audiencePk(app), DENIED_SK) : undefined;
  const prevFD = files.length > 0 ? await db.get(audiencePk(app), FILE_DENIED_SK) : undefined;
  const prevSetItem = files.length > 0 ? await db.get(audiencePk(app), FILE_SET_SK) : undefined;
  let knownRev = prevMembers?.rev ?? null; // the list's revision as this refresh last saw or wrote it
  let noRecheck = false;
  let extra = {};
  if (files.length > 0) {
    for (const f of files) fileRes.set(f.key, await readFile(deps, app, f.key, prevMembers?.file_gen?.[f.key], at, ctx));
    extra = { file_outcomes: files.map((f) => fileRes.get(f.key).outcome) };
  }
  const finish = async (outcome, reason, over = {}) => {
    // A refresh that is about to report something other than success, having written nothing of the list, first looks
    // again at the list's revision: if it moved (an accept, a newer refresh), its picture is old and the status the
    // winner wrote must stand.
    if (!noRecheck && outcome !== "ok") {
      const cur = await db.get(audiencePk(app), MEMBERS_SK);
      if ((cur?.rev ?? null) !== knownRev) return superseded();
    }
    const counts = { ...extra, ...over };
    const streak = outcome === "ok" ? 0 : failStreak + 1;
    const status = { pk: audiencePk(app), sk: STATUS_SK, at, outcome, fail_streak: streak, ...counts, ...(reason ? { reason } : {}) };
    if (outcome === "ok") status.last_ok = at;
    else if (Number.isSafeInteger(prevStatus?.last_ok)) status.last_ok = prevStatus.last_ok;
    status.rev = (prevStatus?.rev ?? 0) + 1;
    // Conditional on the status as this refresh read it: another refresh (or an accept) that wrote one meanwhile wins.
    if (!(await db.put(status, { ifRev: prevStatus?.rev ?? null }))) {
      log({ at: new Date(at * 1000).toISOString(), app, call: "audience refresh", outcome: "audience_superseded" });
      return { ...result, outcome: "superseded" };
    }
    log({ at: new Date(at * 1000).toISOString(), app, call: "audience refresh", outcome: outcome === "ok" ? "audience_ok" : `audience_${outcome}`, reason, members: counts.count, added: counts.added, removed: counts.removed, files: extra.file_outcomes?.join(",") });
    return { ...result, outcome, ...(reason ? { reason } : {}), ...counts };
  };

  // A write that lost a race (a person's accept or accept_unblock, or a newer refresh, wrote the item after this one
  // read it): this refresh stops, writes nothing more and leaves the status the winner wrote. It is not a failure:
  // no alarm counts it and it is not in fail_streak.
  // A lost race twice in a row (nothing wrote a status in between) is a failure, so a refresh that can never win
  // (a stuck revision) can't hide as "superseded" for ever.
  const superseded = async () => {
    const cur = await db.get(audiencePk(app), STATUS_SK);
    const seenRev = (await db.get(audiencePk(app), MEMBERS_SK))?.rev ?? null;
    const was = await db.get(audiencePk(app), SUPERSEDED_SK);
    const n = was && was.status_at === (cur?.at ?? 0) && Number.isSafeInteger(was.n) ? was.n + 1 : 1;
    await db.put({ pk: audiencePk(app), sk: SUPERSEDED_SK, n, status_at: cur?.at ?? 0, at });
    if (n >= 2) {
      // Just before turning it into a failure: the list and the status must still be what they were a moment ago,
      // or someone just wrote and this is not a streak any more.
      const stillStatus = (await db.get(audiencePk(app), STATUS_SK))?.at ?? 0;
      const stillRev = (await db.get(audiencePk(app), MEMBERS_SK))?.rev ?? null;
      if (stillStatus === (cur?.at ?? 0) && stillRev === seenRev) {
        noRecheck = true;
        return finish("failed", "audience_failed", { superseded_streak: n });
      }
    }
    log({ at: new Date(at * 1000).toISOString(), app, call: "audience refresh", outcome: "audience_superseded" });
    return { ...result, outcome: "superseded" };
  };
  // A stored revision that is not a whole number (an item edited by hand, a null) can never be matched by a
  // conditional write: say so loudly (failed, reason bad_rev) instead of losing every race for ever.
  const badRev = (item) => item && typeof item === "object" && Object.hasOwn(item, "rev") && !(Number.isSafeInteger(item.rev) && item.rev >= 0);
  if ([prevMembers, prevDenied, prevFD, prevSetItem, prevStatus].some(badRev)) {
    noRecheck = true;
    return finish("failed", "bad_rev");
  }

  // A person the audience *files* dropped (an opt-out, a block of the owner: simply absent from `dids`) must not stay
  // for the days a hold or a failed read may last. removeDropped() removes, and only removes, a person who
  //  (1) was named by a file at the last accepted refresh (FILE_SET_SK, which belongs to the stored list: its revision
  //      must be the list's `fset_rev`, and its
  //      source signature and file generations must match, else it is ignored),
  //  (2) is absent now from every file, all read completely, and not named by any other source read this hour
  //      (`otherNow`; callers with other sources that were not all read pass none and don't call it),
  //  (3) in total, with the people already removed since the last accept, is within 30% + 3 of what the files
  //      named then, and the files themselves did not shrink under 70% (or to nothing): that is a likely writer
  //      fault and waits for the attended accept.
  // The write is conditional on the revision of the members item that was read (a concurrent accept wins; a lost
  // race returns null and the refresh is superseded). FILE_SET_SK is not rewritten here: the baseline is the accept's.
  const removeDropped = async (otherNow = new Set()) => {
    if (files.length === 0 || !prevMembers || !files.every((f) => fileRes.get(f.key).outcome === "ok")) return 0;
    const prevSet = new Set(Array.isArray(prevMembers.dids) ? prevMembers.dids : []);
    const setItem = prevSetItem;
    const fg = (x) => JSON.stringify(Object.entries(x ?? {}).sort());
    if (!setItem || setItem.sig !== sourcesSig(spec) || setItem.rev !== prevMembers.fset_rev || fg(setItem.file_gen) !== fg(prevMembers.file_gen) || !Array.isArray(setItem.dids)) return 0;
    const was = new Set(setItem.dids);
    const fileNow = new Set(files.flatMap((f) => [...fileRes.get(f.key).dids]));
    const gone = [...was].filter((x) => prevSet.has(x) && !fileNow.has(x) && !otherNow.has(x));
    const already = [...was].filter((x) => !prevSet.has(x)).length;
    const limit = was.size * REMOVED_SHARE + REMOVED_SLACK;
    const fault = fileNow.size === 0 || (was.size >= 10 && fileNow.size < Math.ceil(was.size * SHRINK_FLOOR)) || already + gone.length > limit;
    if (fault || gone.length === 0) return 0;
    const out = new Set(gone);
    const kept = [...prevSet].filter((x) => !out.has(x));
    const ok = await db.put({ ...prevMembers, dids: sorted(kept), count: kept.length, built_at: at, rev: (prevMembers.rev ?? 0) + 1 }, { ifRev: prevMembers.rev ?? null });
    if (!ok) return null; // lost the race: the caller answers superseded
    knownRev = (prevMembers.rev ?? 0) + 1;
    return gone.length;
  };
  const fileOnly = files.length > 0 && files.length === spec.sources.length;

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
      if (!(await db.put({ pk: audiencePk(app), sk: DENIED_SK, dids: sorted(kept), count: kept.size, sig: blocksSig(spec), built_at: at, rev: (prevDenied?.rev ?? 0) + 1 }, { ifRev: prevDenied?.rev ?? null }))) return superseded();
      deniedCount = kept.size;
      if (freed > 0) blocksTrouble = ["held", "audience_shrunk", { denied: kept.size, denied_would_free: freed }];
      deniedHeld = blocksTrouble;
      blocksTrouble = null;
    }
  }
  // 1b. The denied people the audience files name. Stored on their own like the block lists' (so a held or failed
  // refresh never delays them); a file that was read at all (even a stale one) adds its `deny`. The set only grows by
  // itself: when every file was read and someone is no longer denied, they stay denied and a person frees them
  // with accept_unblock (held, audience_shrunk).
  let fileDeniedCount;
  let denyHold = null; // the file's deny grew too much for an unattended refresh: waits for an accept that carries the count
  let denyPending = null; // ... and released by such an accept: stored below, once the accept has passed every check
  if (files.length > 0) {
    const read = files.filter((f) => fileRes.get(f.key).deny);
    const fresh = new Set(read.flatMap((f) => [...fileRes.get(f.key).deny]));
    // A file never denies the owner's own DID (when one is configured): he is the one who decides who is denied.
    if (spec.owner_did) fresh.delete(spec.owner_did);
    // (An owner stored by an earlier version is dropped too, or it would read as "freed" every hour.)
    const prevIds = Array.isArray(prevFD?.dids) ? prevFD.dids.filter((x) => x !== spec.owner_did) : [];
    if (read.length > 0) {
      const kept = new Set(fresh);
      let freed = 0;
      if (!unblock) for (const d of prevIds) if (!kept.has(d)) (kept.add(d), freed++);
      // A file that denies many more people at once than before (more than 25, or 10% of the denied set, whichever
      // is larger) is held for a person: the denied set only grows by itself, so it can't be undone unattended. That
      // goes for a stale file's deny too. An accept releases it only if it carries `expect_deny_add`, the number of
      // newly denied people the held status showed (`file_denied_would_add`), and this refresh adds no more than
      // that plus the usual 25; the deny is stored only after the accept has passed every other check.
      // The room is counted from `base`, the size of the denied set when a person last released or unblocked it (or
      // when it was first written), and growth is the whole growth since: 25 new names an hour for a day is not "room".
      // An item stored before there was a base counts from what it holds.
      const had = new Set(prevIds);
      // The base moves up on its own once a week (to what was stored a week on), so a slow honest drip of denials
      // never needs a person but a flood is held: at most one room of unattended growth a week.
      let base = Number.isSafeInteger(prevFD?.base) && prevFD.base >= 0 ? prevFD.base : prevIds.length;
      let baseAt = Number.isSafeInteger(prevFD?.base_at) ? prevFD.base_at : at;
      if (at - baseAt > FILE_DENY_BASE_SECONDS) (base = prevIds.length, baseAt = at);
      // (The same number whether or not this is an unblock: the union of what is stored and what the file names, less the base: so the hold shows the figure an accept_unblock must carry.)
      const grew = Math.max(0, new Set([...fresh, ...had]).size - base);
      const room = Math.max(FILE_DENY_GROWTH, Math.ceil(base * 0.1));
      const over = grew > room;
      // (The accept mirrors expect_count: a whole number, 0 to MAX_FILE_DENIED, within 25 of what the file adds.)
      const released = over && (accept || unblock) && Number.isSafeInteger(expectDenyAdd) && expectDenyAdd >= 0 && expectDenyAdd <= MAX_FILE_DENIED && Math.abs(grew - expectDenyAdd) <= FILE_DENY_GROWTH;
      if (over) Object.assign(extra, { file_denied_would_add: grew, ...(prevFD ? { file_denied: prevIds.length } : {}) });
      if (over && !released) {
        denyHold = { file_denied_would_add: grew, ...(prevFD ? { file_denied: prevIds.length } : {}) };
        fileDeniedCount = prevFD ? prevIds.length : undefined;
      } else if (kept.size > MAX_FILE_DENIED || itemBytes([...kept]) > MAX_ITEM_BYTES) {
        if (!blocksTrouble) blocksTrouble = ["failed", "audience_too_big", { file_denied: kept.size }];
      } else {
        const item = { pk: audiencePk(app), sk: FILE_DENIED_SK, dids: sorted(kept), count: kept.size, base: released || unblock ? kept.size : Math.min(base, kept.size), base_at: released || unblock ? at : baseAt, built_at: at, rev: (prevFD?.rev ?? 0) + 1 };
        if (released) denyPending = item;
        else if (!(await db.put(item, { ifRev: prevFD?.rev ?? null }))) return superseded();
        fileDeniedCount = kept.size;
        // Only a read of every file can say someone is freed: a file that can't be read says nothing.
        if (freed > 0 && read.length === files.length) {
          const h = ["held", "audience_shrunk", { file_denied_would_free: freed }];
          deniedHeld = deniedHeld ? [deniedHeld[0], deniedHeld[1], { ...deniedHeld[2], ...h[2] }] : h;
        }
      }
    } else if (prevFD) fileDeniedCount = prevIds.length;
  }
  // A deny growth a person released (an accept that carried both numbers) is stored on the way out of every path
  // that got past the accept's own checks, even one that then fails only because a file isn't ok or a block list can't
  // be read: more people denied is the safe side. Not on a refused accept or an oversize list (they return earlier).
  const storeReleased = async () => {
    if (!denyPending) return true;
    const item = denyPending;
    denyPending = null;
    return db.put(item, { ifRev: prevFD?.rev ?? null });
  };
  const blockCounts = { ...(deniedCount === undefined ? {} : { denied: deniedCount }), ...(fileDeniedCount === undefined ? {} : { file_denied: fileDeniedCount }) };
  // The audience itself is not refreshed while a block list is in trouble; the last good list stays.
  if (blocksTrouble) {
    if (blocksTrouble[1] !== "audience_too_big" && !(await storeReleased())) return superseded();
    const n = fileOnly ? await removeDropped() : undefined;
    if (n === null) return superseded();
    return finish(blocksTrouble[0], blocksTrouble[1], { ...blocksTrouble[2], ...(n === undefined ? {} : { removed_now: n }) });
  }

  if (spec.sources.length === 0) return deniedHeld ? finish(deniedHeld[0], deniedHeld[1], { count: 0, ...blockCounts, ...deniedHeld[2] }) : finish("ok", undefined, { count: 0, ...blockCounts });

  // 2. The sources: all of them, or the last good list stays. A file that is missing, stale, rolled back,
  // malformed or too big is a source that can't be read completely: the list stays and the status says which.
  if (files.some((f) => fileRes.get(f.key).outcome !== "ok")) {
    if (!(await storeReleased())) return superseded();
    return finish("failed", "audience_failed", { ...blockCounts });
  }
  const perSource = [];
  try {
    for (const s of spec.sources) perSource.push(s.kind === "file" ? fileRes.get(s.key).dids : await sourceMembers(bsky, s, ctx));
  } catch (err) {
    // With other sources some of which were not read, only a file-only config can still say who was dropped.
    if (!(await storeReleased())) return superseded();
    const n = fileOnly ? await removeDropped() : undefined;
    if (n === null) return superseded();
    return finish("failed", "audience_failed", { ...blockCounts, appview_reason: err?.reason === "appview_malformed" ? "malformed" : "read", ...(n === undefined ? {} : { removed_now: n }) });
  }
  const union = new Set(perSource.flatMap((s) => [...s]));
  const counts = perSource.map((s) => s.size);
  const sig = sourcesSig(spec);
  const prev = prevMembers;
  const prevSet = new Set(Array.isArray(prev?.dids) ? prev.dids : []);
  const sameSources = prev?.sig === sig && Array.isArray(prev.per_source) && prev.per_source.length === counts.length;
  const added = [...union].filter((d) => !prevSet.has(d)).length;
  const removed = prev ? [...prevSet].filter((d) => !union.has(d)).length : 0;
  const perAdded = perSource.map((s) => [...s].filter((d) => !prevSet.has(d)).length);
  const info = { ...blockCounts, count: union.size, added, removed, per_source: counts, per_added: perAdded };

  // A hold keeps the last good list whole, with one exception, removeDropped() above: people the audience *files*
  // dropped. It is not used when a non-file source itself tripped the hold (a shrunken or flooding pack is the
  // AppView's doing, and a hold on it removes no one, even someone a file also dropped). A hold that only the file
  // caused (its own growth, its deny growth, its shrink, which removeDropped() refuses as a writer fault) still
  // removes. A hold no one source can be blamed for (too big, a refused accept, list churn) removes no one when
  // there are other sources.
  const tripped = (i) => perAdded[i] > spec.max_add || (sameSources && prev.per_source[i] > 0 && (counts[i] === 0 || (prev.per_source[i] >= 10 && counts[i] < Math.ceil(prev.per_source[i] * SHRINK_FLOOR))));
  const heldKeepingRemovals = async (reason, over) => {
    const others = spec.sources.map((s, i) => (s.kind === "file" ? -1 : i)).filter((i) => i >= 0);
    const anyTripped = spec.sources.some((_, i) => tripped(i));
    // (A hold for the file's deny growth is blamed on the file, whatever else was read.)
    const fileBlamed = over.file_denied_would_add !== undefined;
    const otherTripped = others.some(tripped) || (others.length > 0 && !anyTripped && !fileBlamed) || (others.length > 0 && over.accept_refused === true);
    let removedNow = 0;
    if (files.length > 0 && !otherTripped) {
      const n = await removeDropped(new Set(others.flatMap((i) => [...perSource[i]])));
      if (n === null) return superseded();
      removedNow = n;
    }
    return finish("held", reason, { ...over, ...(files.length > 0 ? { removed_now: removedNow } : {}) });
  };
  if (union.size > MAX_MEMBERS || itemBytes([...union]) > MAX_ITEM_BYTES) return heldKeepingRemovals("audience_too_big", info);
  // An accept answers the count a person saw held (expect_count), not whatever the lists say a minute later:
  // a result more than max_add away from it, or an accept without it, is held again.
  if (accept && (!Number.isSafeInteger(expectCount) || Math.abs(union.size - expectCount) > spec.max_add)) {
    return heldKeepingRemovals("audience_growth", { ...info, accept_refused: true });
  }

  if (!accept) {
    // Shrinking: against the same sources only.
    if (sameSources) {
      const shrunk = counts.some((n, i) => prev.per_source[i] > 0 && (n === 0 || (prev.per_source[i] >= 10 && n < Math.ceil(prev.per_source[i] * SHRINK_FLOOR))));
      if (shrunk || (prevSet.size > 0 && removed > prevSet.size * REMOVED_SHARE + REMOVED_SLACK)) return heldKeepingRemovals("audience_shrunk", info);
    }
    // Growing: from nothing, or from other sources, every DID is "added", so only a small seed passes alone.
    // Each source may add max_add; all of them together twice that, so five lists can't each add the limit.
    if (perAdded.some((n) => n > spec.max_add) || added > spec.max_add * 2) return heldKeepingRemovals("audience_growth", info);
  }
  if (union.size === 0 && prevSet.size > 0 && !accept) return heldKeepingRemovals("audience_shrunk", info);

  // A file whose deny grew a lot (1b) is held here, after every other hold, with the count an accept needs.
  if (denyHold) return heldKeepingRemovals("audience_growth", { ...info, ...denyHold });
  // The accept has passed: now the deny growth it released is stored (before the list, so a failure in between can
  // only mean more people denied than admitted, never fewer).
  if (!(await storeReleased())) return superseded();

  const fileGen = files.length > 0 ? Object.fromEntries(files.map((f) => [f.key, fileRes.get(f.key).gen])) : undefined;
  const rev = (prev?.rev ?? 0) + 1;
  // Conditional on the revision read: an accept (or a newer refresh) that wrote meanwhile wins, and this one is
  // "superseded", not failed. (For an app with no file this is the one change: two overlapping refreshes used to
  // both write, the later one winning; now the later-reading one stops. Nothing else about such an app changes.)
  const stored = await db.put(
    { pk: audiencePk(app), sk: MEMBERS_SK, dids: sorted(union), count: union.size, sig, per_source: counts, built_at: at, rev, ...(fileGen ? { file_gen: fileGen, fset_rev: rev } : {}) },
    { ifRev: prev?.rev ?? null },
  );
  if (!stored) return superseded();
  knownRev = rev;
  if (files.length > 0) {
    // Who the files named, tied to this list by its revision (`fset_rev`) and conditional on the fileset's own
    // revision: a late write from an older refresh fails instead of flipping the tie (removeDropped() then
    // ignores a fileset that isn't this list's, which only ever means fewer removals).
    const named = new Set(files.flatMap((f) => [...fileRes.get(f.key).dids]));
    // A failed fileset write is reported, not ignored: until the next accepted refresh heals it, the removals above
    // are off (the tie doesn't match), which only ever means fewer removals.
    try {
      const curSet = await db.get(audiencePk(app), FILE_SET_SK);
      const wrote = !badRev(curSet) && (await db.put({ pk: audiencePk(app), sk: FILE_SET_SK, dids: sorted(named), count: named.size, sig, file_gen: fileGen, built_at: at, rev }, { ifRev: curSet?.rev ?? null }));
      // Losing to a newer list's own fileset is no failure.
      if (!wrote && !((await db.get(audiencePk(app), FILE_SET_SK))?.rev >= rev)) extra.fileset_write_failed = true;
    } catch {
      extra.fileset_write_failed = true;
    }
  }
  // A fileset that could not be written is a failed refresh (counted, and the alarm sees it), though the list is stored.
  if (extra.fileset_write_failed) return finish("failed", "store_failed", info);
  // A held denied set (a block list that read shorter) is still a hold for the alarm, though the audience was refreshed.
  if (deniedHeld) return finish(deniedHeld[0], deniedHeld[1], { ...info, ...deniedHeld[2] });
  return finish("ok", undefined, info);
}

/**
 * Refreshes every app whose config has an audience, or only `app`. One app's
 * failure never stops the next. Returns { <app>: result } (counts only).
 */
export async function refreshAudiences(deps, { app, accept = false, expectCount, expectDenyAdd, unblock = false, sleep } = {}) {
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
      out[name] = await refreshApp(deps, name, a.audience, { accept: accept === true, expectCount, expectDenyAdd, unblock: unblock === true, sleep, deadlineMs: left });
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
 * The stored audience: { members: Set, denied: Set, fileDenied: Set, deniedKnown }. Cached 60 s
 * per warm Lambda, per Db. A failed read throws and is not cached.
 */
export async function loadAudience(db, clock, app, spec) {
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const now = clock.now();
  const hit = cache.get(app);
  if (hit && now - hit.at < CACHE_SECONDS) return hit.value;
  // The denied people from audience files are read only when the config names a file (otherwise: no extra read).
  const [m, d, fd] = await Promise.all([db.get(audiencePk(app), MEMBERS_SK), db.get(audiencePk(app), DENIED_SK), spec && filesOf(spec).length > 0 ? db.get(audiencePk(app), FILE_DENIED_SK) : undefined]);
  const value = {
    members: new Set(Array.isArray(m?.dids) ? m.dids.filter(isDid) : []),
    denied: new Set(Array.isArray(d?.dids) ? d.dids.filter(isDid) : []),
    fileDenied: new Set(Array.isArray(fd?.dids) ? fd.dids.filter(isDid) : []),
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
  // The people audience files deny count only while the config still names a file; they never shut the audience.
  const filesNamed = filesOf(spec).length > 0;
  const open = !blocks || (stored.deniedKnown && stored.deniedSig === blocksSig(spec));
  return {
    ...settings,
    allowlist: {
      has: (did) => typeof did === "string" && !deny.has(did) && !(blocks && stored.denied.has(did)) && !(filesNamed && did !== spec.owner_did && stored.fileDenied?.has(did)) && (base.has(did) || (open && stored.members.has(did))),
    },
  };
}
