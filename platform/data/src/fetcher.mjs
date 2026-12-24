// The fetcher: refreshes one cache row of one reviewed source. It trusts nothing
// it is told: the source must be in its own catalog, the parameters are parsed
// again by the same rules as the gate, and the URL comes only from the
// reviewed template (params.mjs). The order is fixed (plans/live-data.md,
// "Safety", and the contract's "Fetching rules"):
//   lock -> variant room -> min interval / back-off -> budget token -> fetch.
// A refused step never fetches. A fetch that is attempted spends its token
// whether it works or not. A row is replaced only by a complete, trimmed,
// size-checked success; a failure keeps the last good row and backs off.
// Every attempt logs one line: source, outcome, reason code, fetch_ms; never a
// URL, a parameter or any upstream text.
import { log as platformLog } from "../../src/log.mjs";
import * as realPick from "./pick.mjs";
import { buildUrl, canonicalParams, makeMacros, splitCanonical } from "./params.mjs";
import { freeLock, rowExpiry, readRow, takeFetchToken, takeLock, variantRoom, writeFailure, writeRow } from "./cachedb.mjs";

export const HARD_TIMEOUT_MS = 3000; // the whole fetch, all parts, whatever the source file says
export const CONNECT_TIMEOUT_MS = 1500;
export const MAX_PARTS = 3;
const MAX_BACKOFF_FACTOR = 4;

// What safeFetch may fail with; anything else is "internal" so no foreign text is ever logged or returned.
const FETCH_REASONS = new Set(["address_refused", "dns_failed", "connect_failed", "timeout", "status", "redirect", "type_refused", "too_large", "bad_json", "no_match"]);

const defaultSleep = (ms) => new Promise((res) => setTimeout(res, ms).unref?.());

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function createFetcher({ catalog, db, clock, safeFetch, pick, sleep = defaultSleep, nowMs = Date.now, log = platformLog }) {
  const pickApi = pick ?? realPick; // the real pick language unless a test injects one
  const compiled = new WeakMap(); // part -> compiled pick

  // One part: URL, guarded GET, trim. Never throws: every outcome is {ok, ...}.
  async function fetchPart(src, part, values, macros, signal, p) {
    try {
      const url = buildUrl(part, values, macros);
      const timeoutMs = Math.min(HARD_TIMEOUT_MS, src.limits.timeout_s * 1000);
      const r = await safeFetch({
        url,
        hosts: part.hosts,
        accept: part.accept,
        maxBytes: src.limits.max_bytes,
        timeoutMs,
        connectMs: Math.min(CONNECT_TIMEOUT_MS, timeoutMs),
        userAgent: src.client.user_agent,
        signal,
      });
      if (!r || r.ok !== true) return { ok: false, reason: FETCH_REASONS.has(r?.reason) ? r.reason : "internal" };
      let c = compiled.get(part);
      if (c === undefined) {
        c = p.compilePick(part.pick);
        compiled.set(part, c);
      }
      const got = p.pickDocument(c, r.json);
      if (!got || got.ok !== true) return { ok: false, reason: "no_match" };
      return { ok: true, value: got.value };
    } catch {
      return { ok: false, reason: "internal" };
    }
  }

  // All parts in parallel under one deadline. The first failure ends the whole fetch (no half rows).
  async function fetchAll(src, values, now) {
    const p = pickApi;
    const macros = makeMacros(now);
    const parts = src.parts;
    if (!Array.isArray(parts) || parts.length < 1 || parts.length > MAX_PARTS) return { ok: false, reason: "internal" };
    const ac = new AbortController();
    const limitMs = Math.min(HARD_TIMEOUT_MS, src.limits.timeout_s * 1000);
    // An optional part (only ever after the first) that fails, or is still running at the deadline, gives nulls for
    // the keys it declares; a required part's failure ends the whole fetch at once (no half rows).
    const nulls = (part) => {
      const o = Object.create(null);
      for (const k of Object.keys(part.pick)) o[k] = null;
      return o;
    };
    const results = new Array(parts.length);
    let optionalFailure = null; // the first optional part's fixed failure code, kept for the log
    const done = new Array(parts.length).fill(false);
    const overall = new Promise((resolve) => {
      const check = () => {
        if (done.every(Boolean)) resolve({ ok: true, values: results });
      };
      parts.forEach((part, i) => {
        fetchPart(src, part, values, macros, ac.signal, p).then((r) => {
          if (r.ok) results[i] = r.value;
          else if (part.optional === true) {
            results[i] = nulls(part);
            optionalFailure ??= r.reason;
          }
          else return resolve(r);
          done[i] = true;
          check();
        });
      });
    });
    const deadline = sleep(limitMs).then(() => {
      // Time is up: fine only when every required part is in and what is missing is optional.
      for (let i = 0; i < parts.length; i++) {
        if (done[i]) continue;
        if (parts[i].optional !== true) return { ok: false, reason: "timeout" };
        results[i] = nulls(parts[i]);
        optionalFailure ??= "timeout";
      }
      return { ok: true, values: results };
    });
    try {
      const r = await Promise.race([overall, deadline]);
      if (!r.ok) return r;
      const merged = r.values.length === 1 ? r.values[0] : p.mergeParts(r.values);
      if (!isPlainObject(merged)) return { ok: false, reason: "no_match" };
      return { ok: true, data: merged, optionalFailure };
    } finally {
      ac.abort(); // stop whatever is still running after a deadline or an early failure
    }
  }

  async function attempt(req, state) {
    const { source: id, params, member } = req ?? {};
    const src = typeof id === "string" ? catalog.sources.get(id) : undefined;
    if (!src) return { ok: false, reason: "not_listed" };
    state.source = id;
    const pairs = splitCanonical(params);
    const parsed = pairs === null ? null : canonicalParams(src, catalog, pairs);
    // The event must carry exactly the canonical form; the row key is built from the re-parsed one.
    if (!parsed || !parsed.ok || parsed.canonical !== params) return { ok: false, reason: "bad_params" };
    const { canonical, values } = parsed;
    state.canonical = canonical;

    if (!(await takeLock(db, clock, id, canonical))) return { ok: false, reason: "lock_held" };
    try {
      if (!(await variantRoom(db, id, canonical, src.limits.max_variants))) return { ok: false, reason: "no_variant_room" };
      const row = await readRow(db, id, canonical);
      const now = clock.now();
      if (row) {
        const since = Number.isFinite(row.fetched_at) ? row.fetched_at + src.limits.min_interval_s : 0;
        const next = Number.isFinite(row.next_try_at) ? row.next_try_at : 0;
        if (now < since || now < next) return { ok: false, reason: "too_soon" };
      }
      if (!(await takeFetchToken(db, clock, { source: id, member: member === true }))) return { ok: false, reason: "no_budget" };
      state.tokenTaken = true; // from here on an attempt spent a token: logged as failed, not refused

      const startedMs = nowMs();
      state.fetching = true;
      const fetchedAt = clock.now();
      const r = await fetchAll(src, values, fetchedAt);
      state.fetch_ms = Math.max(0, nowMs() - startedMs);

      let reason = r.ok ? null : r.reason;
      if (r.ok) {
        if (r.optionalFailure) state.optionalFailure = r.optionalFailure;
        // The write is not conditional, so look again first: a fetch that ran past its lock must not replace a row
        // that a newer fetch wrote meanwhile (its member_at is the newer one too).
        const latest = await readRow(db, id, canonical);
        if (latest && Number.isFinite(latest.fetched_at) && latest.fetched_at > fetchedAt) return { ok: false, reason: "superseded" };
        const wrote = await writeRow(db, id, canonical, {
          data: r.data,
          fetched_at: fetchedAt,
          expires_at: rowExpiry(fetchedAt, src.cache.max_stale_s),
          member_at: latest?.member_at ?? row?.member_at,
        });
        if (wrote) return { ok: true, fetched_at: fetchedAt };
        reason = "too_large"; // a trimmed answer that will not fit a row is a failure, not a truncation
      }
      try {
        await recordFailure(src, id, canonical, row);
      } catch {
        // The fetch's own reason is the one worth reporting; the next attempt will try to record again.
      }
      return { ok: false, reason };
    } finally {
      try {
        await freeLock(db, id, canonical);
      } catch {
        // The lock expires by itself in 10 s. But say so: a role that cannot free its lock would otherwise be silent.
        state.lockNotFreed = true;
      }
    }
  }

  // next_try_at = now + ttl * min(4, 2^(fails-1)), never less than min_interval_s from now.
  async function recordFailure(src, id, canonical, row) {
    const now = clock.now();
    const fails = (Number.isSafeInteger(row?.fails) ? row.fails : 0) + 1;
    const wait = Math.max(src.limits.min_interval_s, Math.round(src.cache.ttl_s * Math.min(MAX_BACKOFF_FACTOR, 2 ** (fails - 1))));
    const next_try_at = now + wait;
    await writeFailure(db, id, canonical, { fails, next_try_at, expires_at: Math.max(Number.isFinite(row?.expires_at) ? row.expires_at : 0, next_try_at + 3600) });
  }

  /** refresh({source, params, member}) -> {ok:true, fetched_at} | {ok:false, reason} (a fixed code). */
  async function refresh(req) {
    const state = {};
    let result;
    try {
      result = await attempt(req, state);
    } catch {
      result = { ok: false, reason: "internal" };
    }
    const fields = { at: new Date(clock.now() * 1000).toISOString(), call: "data fetch", outcome: result.ok ? "fetched" : state.tokenTaken ? "failed" : "refused" };
    if (state.source !== undefined) fields.source = state.source;
    if (!result.ok) fields.reason = result.reason;
    else if (state.optionalFailure) fields.reason = state.optionalFailure; // fetched, but an optional part failed: leave the trace
    if (state.fetch_ms !== undefined) fields.fetch_ms = state.fetch_ms;
    try {
      log(fields);
      // Once per invocation, a fixed reason (never the error's text).
      if (state.lockNotFreed) log({ at: fields.at, call: "data fetch", outcome: "lock_not_freed", reason: "lock_stuck", ...(state.source !== undefined ? { source: state.source } : {}) });
    } catch {
      // logging never changes the answer
    }
    return result;
  }

  return { refresh };
}
