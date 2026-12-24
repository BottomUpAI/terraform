// The live-data gate: GET /_platform/v1/data/<source>?<params> (plans/live-data.md, "How a request goes").
// A small Lambda of its own behind its own function URL; it makes no outbound call except one Invoke of
// the fetcher. Every check fails closed, in this order, and an earlier "no" never reveals what a later
// check would say:
//
//   1. method is GET or HEAD                                  else 405
//   2. path is exactly /_platform/v1/data/<id>                else 404 (nothing from the path is echoed)
//   3. X-Origin-Verify is the origin secret (constant time)   else 403 (secret unreadable: 503)
//   4. x-akmon-app is a valid app name (the ONLY source of the app: never a query or Host)   else 403
//   5. the in-container limiter has a token                   else 429 busy
//   6. config readable; platform_enabled (503 closed); the app not enabled:false (410 closed); the data keys well formed
//      (else 503); the app not in data_deny (403); the app in data_apps, or data_registry on (else 403)
//      -- so a stranger cannot tell whether an app exists. (The list of sources is not secret: the builder's prompt shows it, so
//      an unknown source id is a plain 404 for any host name that gets this far; step 6 runs before it for every other refusal.)
//   7. the source (or list) is in the catalog                 else 404
//   8. the registry manifest has data.<id> (any data.* for a list)   else 403. The registry is written only by the builds
//      deploy role, so with data_registry on this line is what switches an app's data on; a registry read that is
//      not already cached spends one of the gate's few lookup tokens (429 when none is left).
//   9. the raw query has no %, + or non-ASCII, and the params are valid (unknown, duplicate or bad value)  else 400
//  10. the cache row: fresh -> serve; stale -> serve now and refresh in the background;
//      none, or past max_stale -> take the lock, invoke the fetcher and wait up to 4 s, then answer
//      from what the row holds, or ok:false. A row in back-off (next_try_at ahead) is never invoked for; a loser
//      polls only while a fetch is in flight, and only one poller per row per container.
//
// The gate ignores cookies entirely and never sets one. Nothing from the request is echoed in any answer, and
// nothing from upstream reaches an answer except the row's trimmed `data`.
import { createHash, timingSafeEqual } from "node:crypto";
import { NAME_RE, cachedRead, dataStatus, loadConfig, loadManifest } from "../../src/config.mjs";
import { failure, respond } from "../../src/http.mjs";
import { log } from "../../src/log.mjs";
import { LOCK_SECONDS, ageOf, lockPk, lockSk, markMember, readRow, rowData } from "./cachedb.mjs";
import { createLimiter } from "./limiter.mjs";
import { canonicalParams } from "./params.mjs";

export const PREFIX = "/_platform/v1/data/";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
// The whole answer is due by here: the fetch is held to 3 s by the fetcher, the gate gives up at 4 s,
// and the margin to the Lambda's own 5 s timeout is for the final read and the response.
export const DEADLINE_MS = 4000;
export const POLL_MS = 250;
const MAX_CACHE_S = 300; // an off switch or a cost trip reaches every edge cache within 5 minutes
const STALE_CACHE_S = 15;
const LIST_CACHE_S = 300; // a list change or an off switch reaches every edge within 5 minutes too
const SHORT_LOCK_S = 2; // the gate lock after its own fetch returned: no new invoke for the same row for a moment
const MEMBER_WINDOW_S = 3600; // a row read by a member app this recently still gets the member reserve
const NEGATIVE_MS = 60_000; // a missing registry entry of an app named in data_apps is remembered this long
// With data_registry on, a name that is not in the registry is the ordinary stranger's host name, and a page the builder has
// just published may not have its registry entry yet (the builder's own check retries): remember that one only briefly.
const NEGATIVE_REGISTRY_MS = 15_000;
const MAX_MISSING = 512; // how many missing names a container remembers: made-up host names cannot grow its memory
// Registry reads that miss the 60 s cache (a name never seen, or seen more than a minute ago) cost an S3 request and are
// the one thing a stranger's made-up host name can cause once data_registry is on, so they are a small budget of their own,
// per container: at most 10 containers (reserved concurrency), so at most 50 a second, about $0.07 an hour, at most.
// An app named in data_apps (at most 64) is not made-up and spends no token.
export const LOOKUP_PER_SECOND = 5;
export const LOOKUP_BURST = 20;
// Nothing from the request is allowed to make more than one edge key per row: no %-escapes, no +, nothing but printable ASCII.
const RAW_QUERY_REFUSED = /[%+]|[^\x20-\x7e]/;
// A non-empty raw query is segments joined by "&", every one name=value with a non-empty name (no "=") and a non-empty value:
// no "&&", no leading or trailing "&", no bare "x", "=v" or "a=". Each such spelling would be one more edge key for one row.
const RAW_QUERY_SHAPE = /^[^=&]+=[^&]+(&[^=&]+=[^&]+)*$/;

const sha256 = (s) => createHash("sha256").update(s).digest();
const sameSecret = (given, secret) => typeof given === "string" && given !== "" && timingSafeEqual(sha256(given), sha256(secret));
const defaultSleep = (ms) => new Promise((res) => setTimeout(res, ms).unref?.());
const iso = (s) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * createGate({ catalog, db, ssm, s3, lambda, clock, env, limiter?, sleep?, nowMs? }).handle(req) -> response.
 * lambda.invokeFetcher(payload, { wait }) -> Promise<result | void>. `sleep(ms)` and `nowMs()` are the
 * deadline's timers (tests inject fakes; the defaults are real and unref'd).
 */
export function createGate(deps) {
  const { catalog, db, ssm, s3, lambda, clock, env } = deps;
  const maxMissing = deps.maxMissing ?? MAX_MISSING;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const limiter = deps.limiter ?? createLimiter({ nowMs });

  async function originSecret() {
    try {
      const v = await cachedRead(ssm, `secret:${env.ORIGIN_SECRET_PARAM}`, clock, async () => {
        const value = await ssm.getParameter(env.ORIGIN_SECRET_PARAM);
        if (typeof value !== "string" || value === "") throw new Error("empty origin secret");
        return value;
      });
      return typeof v === "string" && v !== "" ? v : null;
    } catch {
      return null;
    }
  }

  // The gate's own single-flight lock: one caller per row per 10 s sends an invoke. It is NOT cachedb's
  // takeLock: the fetcher takes that one itself, so the gate holding it would make every fetch answer
  // lock_held. Same partition (lock items), its own sort-key prefix, so the two never collide.
  const gateLockSk = (source, canonical) => `gate#${source}#${canonical}`;
  const takeGateLock = (source, canonical) => db.put({ pk: lockPk, sk: gateLockSk(source, canonical), expires_at: clock.now() + LOCK_SECONDS }, { ifAbsent: true });
  // The winner's own fetch has returned: mark the lock done and let it lapse in a moment (a landed fetch lets it lapse
  // at once). Losers poll only while a lock is not done. A plain put: the gate role has no DeleteItem and needs none.
  const endGateLock = (source, canonical, landed) => db.put({ pk: lockPk, sk: gateLockSk(source, canonical), expires_at: clock.now() + (landed ? 0 : SHORT_LOCK_S), done: true }).catch(() => {});

  // At most one poller per row in this container: the others answer at once, so strangers cycling edge keys for one
  // row cannot hold more than one gate slot for the poll.
  const pollers = new Set();
  // The registry reads, behind their own budget. The adapter is made once, so config.mjs's per-client cache keeps working:
  // only a read that misses that cache reaches getObject and spends a token.
  const lookup = { tokens: LOOKUP_BURST, at: nowMs() };
  const lookupToken = () => {
    const now = nowMs();
    lookup.tokens = Math.min(LOOKUP_BURST, lookup.tokens + (Math.max(0, now - lookup.at) / 1000) * LOOKUP_PER_SECOND);
    lookup.at = now;
    if (!(lookup.tokens >= 1)) return false; // also false for a NaN, so a broken clock closes the budget, never opens it
    lookup.tokens -= 1;
    return true;
  };
  const lookupBusy = Object.assign(new Error("lookup budget"), { name: "LookupBusy" });
  // Concurrent reads of one key share one S3 request (and one token). Two adapters, made once each so config.mjs's per-client
  // cache keeps working: `registryFree` for an app named in data_apps, `registry` (budgeted) for a name found only by the switch.
  const inflightReads = new Map();
  const reader = (spend) => ({
    getObject(bucket, key) {
      const id = `${bucket}/${key}`;
      const pending = inflightReads.get(id);
      if (pending) return pending;
      if (spend && !lookupToken()) return Promise.reject(lookupBusy);
      const p = Promise.resolve()
        .then(() => s3.getObject(bucket, key))
        .finally(() => inflightReads.delete(id));
      inflightReads.set(id, p);
      return p;
    },
  });
  const registry = reader(true);
  const registryFree = reader(false);
  const remember = (app, value) => {
    if (!missing.has(app) && missing.size >= maxMissing) {
      for (const [k, v] of missing) if (nowMs() >= v.until) missing.delete(k);
      if (missing.size >= maxMissing) missing.delete(missing.keys().next().value);
    }
    missing.set(app, value);
  };
  // Registry entries known to be missing (or refused by S3 with 403, which is what a role without ListBucket sees).
  const missing = new Map(); // app -> { until, logged }

  // The row, parsed: { row, data, age } with data a plain object, or null when there is no usable value.
  async function readUsable(source, canonical) {
    const row = await readRow(db, source, canonical);
    const data = rowData(row);
    const age = ageOf(row, clock.now());
    if (data === null || typeof data !== "object" || Array.isArray(data) || age === null) return { row, usable: null };
    return { row, usable: { data, age, fetchedAt: row.fetched_at } };
  }

  // Ask the fetcher to refresh; never throws. The invoke is always awaited (a Lambda is frozen once its handler returns,
  // so an un-awaited Event invoke may never be sent), but never past `remainingMs`. Resolves with the fetcher's answer;
  // entry.settled says whether the invoke itself ended (answered or failed) before the deadline.
  async function invoke(source, canonical, member, wait, remainingMs, entry) {
    const payload = { data_fetch: { source: source.id, params: canonical, member, wait } };
    let p;
    try {
      p = Promise.resolve(lambda.invokeFetcher(payload, { wait }));
    } catch {
      entry.reason = "data_unavailable";
      entry.settled = true;
      return null;
    }
    const started = nowMs();
    const result = await Promise.race([
      p.then((r) => {
        entry.settled = true;
        return wait ? r : null;
      }, () => {
        entry.settled = true;
        entry.reason = "data_unavailable";
        return null;
      }),
      sleep(Math.max(0, remainingMs)).then(() => {
        entry.reason = "data_unavailable";
        return null;
      }),
    ]);
    if (wait) entry.fetch_ms = Math.round(nowMs() - started);
    return result;
  }

  // Is a fetch for this row still on its way: the winner's gate lock not yet marked done, or the fetcher's own lock held?
  async function inFlight(source, canonical) {
    const gl = await db.get(lockPk, gateLockSk(source, canonical));
    if (gl && gl.done !== true) return true;
    // The fetcher's lock item has expires_at = take time + LOCK_SECONDS, so its age is known: a lock older than the gate's
    // own deadline is a fetch that has already been given up on (or a lock that could not be freed), not one in flight.
    const fl = await db.get(lockPk, lockSk(source, canonical));
    return fl !== null && clock.now() - (fl.expires_at - LOCK_SECONDS) <= DEADLINE_MS / 1000;
  }

  // Poll for a row newer than `baseline` (the one the caller saw), only while a fetch is in flight and the row shows no
  // newer failed attempt, and not past the deadline. Lock first, then row: if the lock is gone, the row read after it
  // already includes whatever that fetch wrote.
  async function pollForNewer(source, canonical, baseline, t0) {
    const key = `${source.id}\u0000${canonical}`;
    if (pollers.has(key)) return null;
    pollers.add(key);
    try {
      for (;;) {
        const flying = await inFlight(source.id, canonical);
        const { row, usable } = await readUsable(source.id, canonical);
        if (usable && usable.fetchedAt > baseline) return usable;
        if (row && Number.isFinite(row.next_try_at) && row.next_try_at > clock.now()) return null; // a newer attempt failed
        if (!flying) return null;
        const left = DEADLINE_MS - (nowMs() - t0);
        if (left <= 0) return null;
        await sleep(Math.min(POLL_MS, left));
      }
    } finally {
      pollers.delete(key);
    }
  }

  function answer(source, usable, entry, fromRefresh) {
    const ttl = source.cache.ttl_s;
    const maxStale = source.cache.max_stale_s;
    const base = { source: source.id };
    const tail = { credit: source.licence.credit, ...(source.licence.notice ? { notice: source.licence.notice } : {}), licence: { name: source.licence.name, url: source.licence.url } };
    if (usable === null) {
      entry.age_s = undefined;
      return json(200, { ...base, ok: false, stale: true, fetched_at: null, age_s: null, next_check_s: STALE_CACHE_S, ...tail, data: null }, `public, max-age=${STALE_CACHE_S}`);
    }
    const age = usable.age;
    entry.age_s = age;
    if (age > maxStale) {
      return json(200, { ...base, ok: false, stale: true, fetched_at: iso(usable.fetchedAt), age_s: age, next_check_s: STALE_CACHE_S, ...tail, data: null }, `public, max-age=${STALE_CACHE_S}`);
    }
    if (age <= ttl) {
      // next_check_s: seconds until this row is next due, at least 1 and at most 300 (the edge's ceiling too).
      const next = Math.max(1, Math.min(MAX_CACHE_S, ttl - age));
      return json(200, { ...base, ok: true, stale: false, fetched_at: iso(usable.fetchedAt), age_s: age, next_check_s: next, ...tail, data: usable.data }, `public, max-age=${next}`);
    }
    return json(200, { ...base, ok: true, stale: true, fetched_at: iso(usable.fetchedAt), age_s: age, next_check_s: STALE_CACHE_S, ...tail, data: usable.data }, `public, max-age=${STALE_CACHE_S}`);
  }

  // stale-if-error=0: CloudFront would otherwise serve an expired object when the origin answers 5xx (and the default is
  // generous), which would mask a closed platform (503) or unreadable config for as long as the edge holds the object.
  const json = (status, body, cacheControl) => ({ status, body, headers: { "cache-control": `${cacheControl}, stale-if-error=0`, "content-type": "application/json" } });
  const fail = (status, error, entry, reason, headers) => {
    if (reason) entry.reason = reason;
    return { status, body: { error }, headers: { "cache-control": "no-store", "content-type": "application/json", ...headers } };
  };

  async function run(req, entry, t0) {
    if (req.method !== "GET" && req.method !== "HEAD") return fail(405, "method", entry);
    const path = typeof req.path === "string" ? req.path : "";
    const id = path.startsWith(PREFIX) ? path.slice(PREFIX.length) : null;
    if (id === null || !ID_RE.test(id)) return fail(404, "unknown source", entry);

    const secret = await originSecret();
    if (secret === null) return fail(503, "platform unavailable", entry, "data_unavailable");
    if (!sameSecret(req.headers?.["x-origin-verify"], secret)) return fail(403, "forbidden", entry);

    const app = req.headers["x-akmon-app"];
    if (typeof app !== "string" || !NAME_RE.test(app)) return fail(403, "data not enabled", entry, "data_not_enabled");
    entry.app = app;

    if (!limiter.take(app)) return fail(429, "busy", entry, "data_limited", { "retry-after": "2" });

    const config = await loadConfig(ssm, clock, env.CONFIG_PARAM);
    if (!config) return fail(503, "platform unavailable", entry, "data_unavailable");
    const status = dataStatus(config, app);
    if (status === "platform_disabled") return fail(503, "closed", entry, "data_closed");
    if (status === "app_disabled") return fail(410, "closed", entry, "data_closed");
    if (status === "data_config_bad") return fail(503, "platform unavailable", entry, "data_unavailable");
    if (status === "denied") return fail(403, "data not enabled", entry, "data_denied");
    if (status === "not_listed") return fail(403, "data not enabled", entry, "data_not_enabled");

    const source = catalog.sources.get(id);
    const list = source ? undefined : catalog.lists.get(id);
    if (!source && !list) return fail(404, "unknown source", entry);

    // A registry entry that is missing, or that S3 refuses with 403 (the gate's role cannot list the bucket, so S3 says
    // 403 for a key that is not there), is "no data": remembered 60 s, so a data_apps entry with no registry entry costs
    // one S3 read a minute, not one per request. Any other failure is 503 and is never remembered.
    const gone = missing.get(app);
    if (gone && nowMs() < gone.until) return fail(403, "data not enabled", entry, "data_not_enabled");
    let manifest;
    try {
      manifest = await loadManifest(status === "ok" ? registryFree : registry, app, clock, env.BUCKET);
    } catch (err) {
      if (err === lookupBusy) return fail(429, "busy", entry, "data_limited", { "retry-after": "2" });
      if (err?.name !== "AccessDenied" && err?.$metadata?.httpStatusCode !== 403) return fail(503, "platform unavailable", entry, "data_unavailable");
      manifest = null;
    }
    if (manifest === null || manifest === undefined) {
      // A listed app with no entry is worth a line (a typo in data_apps, a build not yet deployed); with data_registry on,
      // an app with no entry is the ordinary stranger's host name, and its 403 line is all there is.
      const logged = gone?.logged ?? -Infinity;
      const hold = status === "ok" ? NEGATIVE_MS : NEGATIVE_REGISTRY_MS;
      if (status === "ok" && nowMs() - logged >= NEGATIVE_MS) {
        log({ at: new Date(clock.now() * 1000).toISOString(), app, call: "data registry", outcome: "failed", reason: "registry_missing" });
        remember(app, { until: nowMs() + hold, logged: nowMs() });
      } else {
        remember(app, { until: nowMs() + hold, logged });
      }
      return fail(403, "data not enabled", entry, "data_not_enabled");
    }
    missing.delete(app);
    const uses = Array.isArray(manifest?.uses) ? manifest.uses : [];
    const allowed = source ? uses.includes(`data.${id}`) : uses.some((u) => u.startsWith("data."));
    if (!allowed) return fail(403, "data not enabled", entry, "data_not_enabled");
    const member = uses.includes("auth");
    entry.via = status === "ok" ? "listed" : "registry"; // how data came to be on, set only once the manifest has said yes

    // The edge keys on the raw query, so only one spelling of a value may reach the cache: no %-escapes, no +, no non-ASCII
    // (a stranger could otherwise mint endless edge keys for one row). The handler always sets rawQuery.
    const rawBad = typeof req.rawQuery === "string" && (RAW_QUERY_REFUSED.test(req.rawQuery) || (req.rawQuery !== "" && !RAW_QUERY_SHAPE.test(req.rawQuery)));

    if (list) {
      if (rawBad || (req.queryPairs ?? Object.keys(req.query ?? {})).length > 0) return fail(400, "bad params", entry, "data_bad_params");
      entry.source = id;
      const items = (list.items ?? []).map((i) => ({ id: i.id, name: i.name, lat: Number.isFinite(i.lat) ? i.lat : null, lon: Number.isFinite(i.lon) ? i.lon : null }));
      return json(200, { list: id, title: list.title, items }, `public, max-age=${LIST_CACHE_S}`);
    }

    // req.queryPairs (the handler adds it) keeps duplicates, which req.query drops.
    if (rawBad) return fail(400, "bad params", entry, "data_bad_params");
    const params = canonicalParams(source, catalog, req.queryPairs ?? req.query);
    if (!params.ok) return fail(400, "bad params", entry, "data_bad_params");
    const canonical = params.canonical;
    entry.source = id;

    try {
      const { row, usable } = await readUsable(id, canonical);
      const maxStale = source.cache.max_stale_s;
      const fresh = usable !== null && usable.age <= source.cache.ttl_s;
      const servable = usable !== null && usable.age <= maxStale;
      // The reserve follows the row, not whoever triggers the refresh: a row an app with login read in the last hour keeps
      // the member reserve even when a public app's request is the one that finds it stale.
      const fetchMember = member || (Boolean(row) && Number.isFinite(row.member_at) && clock.now() - row.member_at <= MEMBER_WINDOW_S);
      if (member && row && usable) await markMember(db, clock, id, canonical, row).catch(() => {});

      if (fresh) return answer(source, usable, entry);
      // A row in back-off (its last attempt failed and next_try_at is ahead): nothing to ask for, no lock, no invoke.
      const backoff = row && Number.isFinite(row.next_try_at) && row.next_try_at > clock.now();
      if (servable) {
        // Stale: answer now; the one caller that wins the lock asks for a refresh (the invoke is sent before the answer
        // returns, but its result is not waited for).
        if (!backoff && (await takeGateLock(id, canonical))) await invoke(source, canonical, fetchMember, false, DEADLINE_MS - (nowMs() - t0), entry);
        return answer(source, usable, entry);
      }
      if (backoff) {
        entry.reason = "data_unavailable";
        return answer(source, usable, entry);
      }

      // No value, or past max_stale: one caller fetches and everyone waits for the row, at most until the deadline.
      const baseline = row && Number.isFinite(row.fetched_at) ? row.fetched_at : -1;
      let after = null;
      if (await takeGateLock(id, canonical)) {
        await invoke(source, canonical, fetchMember, true, DEADLINE_MS - (nowMs() - t0), entry);
        const again = await readUsable(id, canonical);
        if (again.usable && again.usable.fetchedAt > baseline) after = again.usable;
        // Its own fetch returned: free the lock (landed) or shorten it (refused or failed), so losers stop polling.
        if (entry.settled) await endGateLock(id, canonical, after !== null);
      } else {
        after = await pollForNewer(source, canonical, baseline, t0);
      }
      if (after && after.age <= maxStale) {
        if (member) await markMember(db, clock, id, canonical).catch(() => {});
        return answer(source, after, entry);
      }
      entry.reason ??= "data_unavailable";
      return answer(source, usable ?? after, entry);
    } catch {
      return fail(503, "platform unavailable", entry, "data_unavailable");
    }
  }

  return {
    // For tests: how many missing names the container remembers.
    stats: () => ({ missing: missing.size }),
    async handle(req) {
      const t0 = nowMs();
      const entry = {};
      let res;
      try {
        res = await run(req, entry, t0);
      } catch {
        res = fail(503, "platform unavailable", entry, "data_unavailable");
      }
      const out = respond(req.method === "HEAD" ? { ...res, body: "" } : res);
      log({
        at: new Date(clock.now() * 1000).toISOString(),
        app: entry.app,
        call: entry.source ? `GET data/${entry.source}` : "GET data",
        status: out.status,
        ms: Math.round(nowMs() - t0),
        reason: entry.reason,
        source: entry.source,
        age_s: entry.age_s,
        fetch_ms: entry.fetch_ms,
        via: entry.via,
      });
      return out;
    },
  };
}
