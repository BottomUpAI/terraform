// Closeness: which mutuals the player interacts with most, read at login from
// the player's own public records on their PDS. It only orders the moot list
// (closest first); a score is never stored, returned or logged.
//
// The repo client (deps.repos) has one call:
//
//   repos.get(url, { signal }?) -> parsed JSON
//
// It reads only two kinds of URL (allowedUrl): a DID document
// (https://plc.directory/<did:plc> or https://<host>/.well-known/did.json)
// and com.atproto.repo.listRecords for the three collections below. Every
// fetch goes through the SSRF guard (https only, public unicast addresses,
// no redirects, a timeout and a 4 MiB cap) and carries no token. handler.mjs
// builds the real one with publicRepos(); tests use a fake.
//
// Per record in the last 180 days (by its createdAt), times its recency
// (up to 30 days x1, to 90 x0.5, to 180 x0.25):
//   app.bsky.feed.like     subject.uri's DID                          1
//   app.bsky.feed.repost   subject.uri's DID                          2
//   app.bsky.feed.post     reply.parent.uri's DID                     3
//                          reply.root.uri's DID, if not the parent's  1
//                          a quoted record's DID                      2
//                          each DID mentioned, once a post            3
// Only mutuals score, never the player. Each collection is read newest
// first, 100 a page, at most 10 pages, and stops after a page with nothing
// in the window. A record of any other shape is skipped (players write
// them). A read that fails or answers malformed ends that collection, and
// what was read still counts; closeness() then says it wasn't complete.
import { createSafeFetch } from "@atproto-labs/fetch-node";

export const PLC = "https://plc.directory/";
export const COLLECTIONS = new Set(["app.bsky.feed.like", "app.bsky.feed.repost", "app.bsky.feed.post"]);
export const CLOSENESS_PAGES = 10;
export const CLOSENESS_BUDGET_MS = 15000;
const PAGE = 100;
const WINDOW_DAYS = 180;
// createdAt is set by the client: a little ahead of our clock is fine.
export const FUTURE_SKEW_SECONDS = 600;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const DAY = 86400;
const LIST_RECORDS = "/xrpc/com.atproto.repo.listRecords";
const DID_DOC = "/.well-known/did.json";
const PLC_RE = /^did:plc:[a-z2-7]{24}$/;
// did:web on a plain host only (no port, no path).
const WEB_RE = /^did:web:([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DID_RE = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2000}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}T/;
const LIST_PARAMS = new Set(["repo", "collection", "limit", "cursor"]);
const LIMIT_RE = /^(100|[1-9][0-9]?)$/;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** True when `url` is one of the two reads the repo client may make. */
export function allowedUrl(url) {
  if (!(url instanceof URL) || url.protocol !== "https:" || url.username || url.password || url.hash) return false;
  if (url.origin === new URL(PLC).origin) return PLC_RE.test(url.pathname.slice(1)) && url.search === "";
  if (url.pathname === DID_DOC) return url.search === "";
  if (url.pathname === LIST_RECORDS) {
    // Exactly repo, collection and limit, and maybe a cursor, each once.
    const q = url.searchParams;
    const keys = [...q.keys()];
    if (keys.some((k) => !LIST_PARAMS.has(k)) || keys.length !== new Set(keys).size) return false;
    return COLLECTIONS.has(q.get("collection")) && DID_RE.test(q.get("repo") ?? "") && LIMIT_RE.test(q.get("limit") ?? "");
  }
  return false;
}

/**
 * The fetch the repo client uses: the library's SSRF guard (public unicast
 * addresses only, https only, no custom port), no implicit redirects (each
 * call says redirect: "error"), a timeout and the AppView's size cap, cut
 * while the body streams. `fetch` is the one underneath (tests stub it).
 */
export function guardedRepoFetch({ fetch = globalThis.fetch } = {}) {
  return createSafeFetch({
    fetch,
    ssrfProtection: true,
    allowImplicitRedirect: false,
    timeout: REQUEST_TIMEOUT_MS,
    responseMaxSize: MAX_ANSWER_BYTES,
  });
}

/** The real repo client: GET over the guarded fetch, allowed URLs only, bounded by a timeout and a size limit. */
export function publicRepos({ fetch = guardedRepoFetch(), timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return {
    async get(input, { signal } = {}) {
      const url = new URL(input);
      if (!allowedUrl(url)) throw new Error("not an allowed repo read");
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, {
        method: "GET",
        headers: { accept: "application/json, application/did+ld+json" },
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`repo read answered ${res.status}`);
      }
      const text = await res.text();
      if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) throw new Error("repo answer too large");
      return JSON.parse(text);
    },
  };
}

/** The URL of the DID's document, or null (not did:plc, or not a plain-host did:web). */
export function didDocumentUrl(did) {
  if (typeof did !== "string") return null;
  if (PLC_RE.test(did)) return new URL(`${PLC}${did}`);
  if (WEB_RE.test(did)) return new URL(`https://${did.slice("did:web:".length)}${DID_DOC}`);
  return null;
}

/** The PDS origin a DID document names (#atproto_pds, AtprotoPersonalDataServer, https), or null. */
export function pdsEndpoint(doc, did) {
  if (!isObject(doc) || doc.id !== did || !Array.isArray(doc.service)) return null;
  const s = doc.service.find((x) => isObject(x) && (x.id === "#atproto_pds" || x.id === `${did}#atproto_pds`) && x.type === "AtprotoPersonalDataServer");
  if (typeof s?.serviceEndpoint !== "string") return null;
  let url;
  try {
    url = new URL(s.serviceEndpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.origin;
}

// The DID an at:// URI names, or null.
function uriDid(uri) {
  if (typeof uri !== "string" || !uri.startsWith("at://")) return null;
  const rest = uri.slice(5);
  const end = rest.indexOf("/");
  const authority = end === -1 ? rest : rest.slice(0, end);
  return DID_RE.test(authority) ? authority : null;
}

/** A record's recency weight at `now` (seconds): 1, 0.5, 0.25, or 0 (outside the window, or no valid createdAt). */
export function recency(createdAt, now) {
  if (typeof createdAt !== "string" || !DATE_RE.test(createdAt)) return 0;
  const t = Date.parse(createdAt);
  if (!Number.isFinite(t)) return 0;
  const age = now - t / 1000;
  if (age < -FUTURE_SKEW_SECONDS) return 0;
  if (age <= 30 * DAY) return 1;
  if (age <= 90 * DAY) return 0.5;
  if (age <= WINDOW_DAYS * DAY) return 0.25;
  return 0;
}

// What one record gives: [[did, weight]], before recency.
function weights(collection, v) {
  const out = [];
  if (collection === "app.bsky.feed.like") out.push([uriDid(v.subject?.uri), 1]);
  else if (collection === "app.bsky.feed.repost") out.push([uriDid(v.subject?.uri), 2]);
  else if (collection === "app.bsky.feed.post") {
    if (isObject(v.reply)) {
      const parent = uriDid(v.reply.parent?.uri);
      const root = uriDid(v.reply.root?.uri);
      out.push([parent, 3]);
      if (root !== parent) out.push([root, 1]);
    }
    if (isObject(v.embed)) {
      if (v.embed.$type === "app.bsky.embed.record") out.push([uriDid(v.embed.record?.uri), 2]);
      else if (v.embed.$type === "app.bsky.embed.recordWithMedia") out.push([uriDid(v.embed.record?.record?.uri), 2]);
    }
    if (Array.isArray(v.facets)) {
      const mentioned = new Set();
      for (const f of v.facets) {
        if (!isObject(f) || !Array.isArray(f.features)) continue;
        for (const x of f.features) {
          if (isObject(x) && x.$type === "app.bsky.richtext.facet#mention" && typeof x.did === "string" && DID_RE.test(x.did)) mentioned.add(x.did);
        }
      }
      for (const d of mentioned) out.push([d, 3]);
    }
  }
  return out;
}

// One collection, newest first, into `add`. False when a read failed or was malformed.
async function readCollection(repos, pds, did, collection, now, add, signal) {
  let cursor;
  for (let i = 0; i < CLOSENESS_PAGES; i++) {
    if (signal.aborted) return false;
    const url = new URL(LIST_RECORDS, pds);
    url.searchParams.set("repo", did);
    url.searchParams.set("collection", collection);
    url.searchParams.set("limit", String(PAGE));
    if (cursor) url.searchParams.set("cursor", cursor);
    let r;
    try {
      r = await repos.get(url, { signal });
    } catch {
      return false;
    }
    if (!isObject(r) || !Array.isArray(r.records) || (r.cursor != null && typeof r.cursor !== "string")) return false;
    let inWindow = false;
    for (const rec of r.records) {
      const v = isObject(rec) ? rec.value : null;
      if (!isObject(v)) continue;
      const w = recency(v.createdAt, now);
      if (w === 0) continue;
      inWindow = true;
      for (const [d, n] of weights(collection, v)) add(d, n * w);
    }
    cursor = typeof r.cursor === "string" && r.cursor !== "" ? r.cursor : undefined;
    if (!inWindow || !cursor) return true;
  }
  return true;
}

/**
 * Each mutual's score from the player's records: { scores: Map<did, number>,
 * complete }. `complete` is false when the PDS didn't resolve, a read failed
 * or was malformed, or `signal` ended; what was read before still counts.
 * The three collections are read at once, the pages of each one by one.
 * Scores go into `scores` as they are read. Never throws.
 */
export async function closenessScores(repos, did, candidates, { now, signal, scores = new Map() }) {
  const mutuals = new Set(candidates);
  mutuals.delete(did);
  const add = (d, n) => {
    if (d && d !== did && mutuals.has(d)) scores.set(d, (scores.get(d) ?? 0) + n);
  };
  try {
    const docUrl = didDocumentUrl(did);
    if (!docUrl || mutuals.size === 0) return { scores, complete: Boolean(docUrl) };
    const pds = pdsEndpoint(await repos.get(docUrl, { signal }), did);
    if (!pds) return { scores, complete: false };
    const done = await Promise.all([...COLLECTIONS].map((c) => readCollection(repos, pds, did, c, now, add, signal)));
    return { scores, complete: done.every(Boolean) && !signal.aborted };
  } catch {
    return { scores, complete: false };
  }
}

/**
 * The candidates closest first: { ids, profiles }, sorted by score, highest
 * first; ties (every mutual with no score among them) keep the follows order.
 */
export function closestFirst({ ids, profiles }, scores) {
  const byDid = new Map();
  for (const p of Array.isArray(profiles) ? profiles : []) if (p && typeof p.did === "string" && !byDid.has(p.did)) byDid.set(p.did, p);
  const sorted = ids.map((d, i) => [d, i]).sort((a, b) => (scores.get(b[0]) ?? 0) - (scores.get(a[0]) ?? 0) || a[1] - b[1]).map(([d]) => d);
  return { ids: sorted, profiles: sorted.map((d) => byDid.get(d)).filter(Boolean) };
}

/**
 * The login step: the candidates closest first, and whether closeness was
 * complete. It ends when its reads do, or when `signal` (the login's) or its
 * own `budgetMs` ends, whichever is first, even if the client ignores the
 * signal: then the order is from the scores read so far, and nothing read
 * later changes it. Never throws: without a score the order is the follows
 * order.
 */
export async function closeness(repos, did, found, { now, signal, budgetMs = CLOSENESS_BUDGET_MS }) {
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(new Error("closeness budget")), budgetMs);
  const ends = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
  let stop;
  const ended = new Promise((resolve) => (stop = resolve));
  ends.addEventListener("abort", stop, { once: true });
  if (ends.aborted) stop();
  const scores = new Map();
  try {
    // closenessScores never rejects; the catch is so an abandoned run can't either.
    const run = closenessScores(repos, did, found.ids, { now, signal: ends, scores }).catch(() => ({ complete: false }));
    const done = await Promise.race([run, ended.then(() => null)]);
    // A copy: what an abandoned read adds later must not change this order.
    return { ...closestFirst(found, new Map(scores)), complete: Boolean(done?.complete) && !ends.aborted };
  } catch {
    return { ids: found.ids, profiles: found.profiles, complete: false };
  } finally {
    clearTimeout(timer);
    ends.removeEventListener("abort", stop);
  }
}
