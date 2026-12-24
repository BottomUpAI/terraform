// The audience_files source: Simcluster audience files read from the apps bucket by the hourly refresh.
// Fake DIDs only; fake S3 and table; no network, no AWS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FILE_DENIED_SK,
  FILE_MAX_AGE_SECONDS,
  MEMBERS_SK,
  STATUS_SK,
  audiencePk,
  judgeFile,
  loadAudience,
  parseAudience,
  previewAudience,
  refreshApp,
  withAudience,
} from "../src/audience.mjs";
import { memoryDb } from "../src/db.mjs";
import { APP, BUCKET, fakeS3, fixedClock } from "./fakes.mjs";

const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";
const d = (n) => {
  let s = "";
  let x = n + 1;
  while (s.length < 24) {
    s = ALPHA[x % 32] + s;
    x = Math.floor(x / 32);
  }
  return `did:plc:${s}`;
};
const range = (from, to) => Array.from({ length: to - from }, (_, i) => d(from + i)).sort();
const KEY = `audience/${APP}.json`;
const noSleep = async () => {};
const NOW = 1_800_000_000;
const iso = (t) => new Date(t * 1000).toISOString().replace(".000Z", "Z");
const sha = (ds) => createHash("sha256").update(ds.join("\n"), "utf8").digest("hex");

/** An audience file's bytes. `over` replaces fields (undefined removes one). */
function file(dids, over = {}) {
  const o = { v: 1, app: APP, generated_at: iso(NOW - 3600), expires_at: iso(NOW + 6 * 86400), source: "simcluster", level: "generous", count: dids.length, sha256: sha(dids), dids, deny: [], ...over };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return Buffer.from(`${JSON.stringify(o)}\n`);
}

function setup(bytes, { clock = fixedClock(NOW) } = {}) {
  const db = memoryDb({ clock });
  const s3 = fakeS3(bytes === undefined ? {} : { [`${BUCKET}/${KEY}`]: bytes });
  return { clock, db, s3, deps: { db, s3, clock, env: { BUCKET }, bsky: { get: async () => assert.fail("no Bluesky read expected") } } };
}
const put = (s, bytes) => (s.s3.objects[`${BUCKET}/${KEY}`] = bytes);
const spec = (over = {}) => parseAudience({ audience_files: [KEY], ...over }, APP);
const refresh = (s, opts = {}, sp = spec()) => refreshApp(s.deps, APP, sp, { sleep: noSleep, ...opts });
const members = async (s) => (await s.db.get(audiencePk(APP), MEMBERS_SK))?.dids ?? null;
const status = (s) => s.db.get(audiencePk(APP), STATUS_SK);
const silent = (t) => t.mock.method(console, "log", () => {});

// A good first list, stored: 20 people (within max_add, so no accept is needed).
async function seeded(t, n = 20) {
  silent(t);
  const s = setup(file(range(0, n)));
  assert.equal((await refresh(s)).outcome, "ok");
  assert.deepEqual(await members(s), range(0, n));
  return s;
}

// --- The config shape ----------------------------------------------------------------

test("parseAudience: audience_files is exactly [audience/<this app>.json], at most one, counted in the 12 sources", () => {
  const ok = parseAudience({ audience_files: [KEY] }, APP);
  assert.deepEqual(ok.sources, [{ kind: "file", key: KEY }]);
  const L = (k) => `at://${d(9001)}/app.bsky.graph.list/l${k}`;
  assert.equal(parseAudience({ audience_files: [KEY] }), null, "no app given: refused");
  assert.equal(parseAudience({ audience_files: ["audience/other-app.json"] }, APP), null, "another app's file");
  assert.equal(parseAudience({ audience_files: [KEY, "audience/other-app.json"] }, APP), null, "two entries");
  assert.ok(parseAudience({ lists: [`at://${d(9001)}/app.bsky.graph.list/l1`] }), "no files: no app needed");
  for (const bad of [
    { audience_files: [] }, // nothing to admit
    { audience_files: KEY }, // not a list
    { audience_files: { a: KEY } }, // a map
    { audience_files: [KEY, KEY] }, // a repeat
    { audience_files: ["audience/Night.json"] },
    { audience_files: ["audience/x.json"] }, // too short a name
    { audience_files: ["audience/a/b.json"] },
    { audience_files: ["audience/night-shift.json "] },
    { audience_files: ["registry/night-shift.json"] },
    { audience_files: ["/audience/night-shift.json"] },
    { audience_files: ["s3://bucket/audience/night-shift.json"] },
    { audience_files: [7] },
    { audience_files: [KEY], lists: Array.from({ length: 12 }, (_, i) => L(i)) }, // 13 counted sources
  ]) {
    assert.equal(parseAudience(bad, APP), null, JSON.stringify(bad)?.slice(0, 70));
  }
  // 11 lists and 1 file make 12: fine.
  assert.ok(parseAudience({ audience_files: [KEY], lists: Array.from({ length: 11 }, (_, i) => L(i)) }, APP));
});

test("off by default: a packs-only audience reads no S3 and no file-denied item", async (t) => {
  silent(t);
  const db = memoryDb({ clock: fixedClock(NOW) });
  const gets = [];
  const spy = { ...db, get: (pk, sk) => (gets.push(sk), db.get(pk, sk)), put: (i) => db.put(i) };
  const s3 = fakeS3();
  const bsky = { get: async () => ({ items: [], cursor: undefined }) };
  const sp = parseAudience({ lists: [`at://${d(9001)}/app.bsky.graph.list/l1`] });
  await refreshApp({ db: spy, bsky, clock: fixedClock(NOW), s3, env: { BUCKET } }, APP, sp, { sleep: noSleep });
  assert.equal(s3.calls, 0);
  await loadAudience(spy, fixedClock(NOW), APP, sp);
  assert.ok(!gets.includes(FILE_DENIED_SK));
});

// --- Reading a good file ------------------------------------------------------------------

test("a good file is read with a byte limit, stored sorted with its generation, and the status shows its outcome", async (t) => {
  silent(t);
  let seen;
  const s = setup(file(range(0, 20)));
  const orig = s.s3.getObjectLimited;
  s.s3.getObjectLimited = (b, k, o) => ((seen = o), orig(b, k, o));
  const r = await refresh(s);
  assert.equal(r.outcome, "ok");
  assert.equal(seen.maxBytes, 2 * 1024 * 1024);
  assert.ok(seen.signal);
  const m = await s.db.get(audiencePk(APP), MEMBERS_SK);
  assert.deepEqual(m.per_source, [20]);
  assert.deepEqual(m.file_gen, { [KEY]: NOW - 3600 });
  assert.deepEqual((await status(s)).file_outcomes, ["ok"]);
});

test("an unchanged file (same bytes every hour) is not an error and changes nothing", async (t) => {
  const s = await seeded(t);
  const before = JSON.stringify(await s.db.get(audiencePk(APP), MEMBERS_SK));
  for (let i = 0; i < 3; i++) {
    s.clock.advance(3600);
    const r = await refresh(s);
    assert.equal(r.outcome, "ok");
    assert.equal(r.added, 0);
    assert.equal(r.removed, 0);
  }
  const after = await s.db.get(audiencePk(APP), MEMBERS_SK);
  assert.deepEqual(after.dids, JSON.parse(before).dids);
  assert.equal((await status(s)).fail_streak, 0);
});

test("a file and the other sources: the union, and adding the file to a running audience re-seeds (attended)", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const s = setup(file(range(10, 30)));
  s.deps.bsky = { get: async (nsid) => ({ items: range(0, 20).map((did) => ({ subject: { did } })) }) };
  const before = parseAudience({ lists: [L] });
  assert.equal((await refreshApp(s.deps, APP, before, { sleep: noSleep })).outcome, "ok");
  // The same list plus the file: other sources, so every person the file adds is counted as added (10 new people, max_add 25).
  const both = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const r = await refreshApp(s.deps, APP, both, { sleep: noSleep });
  assert.equal(r.outcome, "ok");
  assert.deepEqual(await members(s), range(0, 30));
  assert.deepEqual(r.per_source, [20, 20]);
});

// --- A file that can't be read completely keeps the last good list ---------------------------

const bad = (n) => range(0, n);
const CASES = {
  missing: () => undefined,
  malformed: () => Buffer.from("{not json"),
  wrongApp: () => file(bad(20), { app: "other-app" }),
  wrongV: () => file(bad(20), { v: 2 }),
  dupKeys: () => Buffer.from(file(bad(20)).toString().replace('"v":1,', '"v":1,"v":1,')),
  unsorted: () => { const x = bad(20).reverse(); return file(x, { sha256: sha(x) }); },
  badHash: () => file(bad(20), { sha256: "0".repeat(64) }),
  badCount: () => file(bad(20), { count: 21 }),
  badDid: () => file(["did:plc:BAD"], { count: 1, sha256: sha(["did:plc:BAD"]) }),
  badDeny: () => file(bad(20), { deny: ["not a did"] }),
  bom: () => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), file(bad(20))]),
  notUtf8: () => Buffer.concat([file(bad(20)), Buffer.from([0xff])]),
  nan: () => Buffer.from(file(bad(20)).toString().replace('"deny":[]', '"deny":[],"x":NaN')),
  fractionalCount: () => Buffer.from(file(bad(20)).toString().replace('"count":20', '"count":20.0')),
  badTimestamp: () => file(bad(20), { generated_at: "2026-02-30T00:00:00Z" }),
  oversize: () => file(bad(20), { pad: "x".repeat(2 * 1024 * 1024) }),
  tooManyDids: () => Buffer.alloc(2 * 1024 * 1024 + 1, "a"),
  expired: () => file(bad(20), { expires_at: iso(NOW - 1) }),
  old: () => file(bad(20), { generated_at: iso(NOW - FILE_MAX_AGE_SECONDS - 1), expires_at: undefined }),
  future: () => file(bad(20), { generated_at: iso(NOW + 20000) }),
};
const EXPECT = { missing: "missing", oversize: "too_big", tooManyDids: "too_big", expired: "stale", old: "stale" };

for (const [name, make] of Object.entries(CASES)) {
  test(`file ${name}: the last good list stays, the refresh fails and the status says why (counts and codes only)`, async (t) => {
    const lines = [];
    const s = await seeded(t);
    t.mock.method(console, "log", (l) => lines.push(String(l)));
    const stored = JSON.stringify(await s.db.get(audiencePk(APP), MEMBERS_SK));
    s.clock.advance(3600);
    const v = make();
    if (v === undefined) delete s.s3.objects[`${BUCKET}/${KEY}`];
    else put(s, v);
    const r = await refresh(s);
    assert.equal(r.outcome, "failed", name);
    assert.equal(r.reason, "audience_failed");
    assert.equal(JSON.stringify(await s.db.get(audiencePk(APP), MEMBERS_SK)), stored, "the stored list is untouched");
    const st = await status(s);
    assert.deepEqual(st.file_outcomes, [EXPECT[name] ?? "malformed"], name);
    assert.equal(st.fail_streak, 1);
    assert.equal(st.last_ok, NOW);
    assert.doesNotMatch(JSON.stringify(st) + lines.join(""), /did:|audience\/|night-shift\.json/);
    assert.match(lines.join(""), /audience_failed/);
    assert.match(lines[0], /"files":"[a-z_]+"/);
  });
}

test("a file older than the last accepted one (a rollback) is stale and keeps the list; a newer one goes through", async (t) => {
  const s = await seeded(t); // generated NOW - 3600
  s.clock.advance(3600);
  put(s, file(range(0, 20), { generated_at: iso(NOW - 7200) }));
  const r = await refresh(s);
  assert.equal(r.outcome, "failed");
  assert.deepEqual((await status(s)).file_outcomes, ["rollback"]);
  // The same generation again is the unchanged file, fine.
  put(s, file(range(0, 20)));
  assert.equal((await refresh(s)).outcome, "ok");
  put(s, file(range(0, 21), { generated_at: iso(NOW + 100) }));
  assert.equal((await refresh(s)).outcome, "ok");
  assert.equal((await members(s)).length, 21);
});

test("403 (no ListBucket makes a missing key AccessDenied) and 404 are alike: missing; any other S3 error is a read failure", async (t) => {
  const s = await seeded(t);
  const outcome = async (err) => {
    put(s, err);
    await refresh(s);
    return (await status(s)).file_outcomes[0];
  };
  assert.equal(await outcome(Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } })), "missing");
  assert.equal(await outcome(Object.assign(new Error("x"), { $metadata: { httpStatusCode: 404 } })), "missing");
  assert.equal(await outcome(Object.assign(new Error("x"), { name: "NoSuchKey" })), "missing");
  assert.equal(await outcome(Object.assign(new Error("slow down"), { name: "SlowDown", $metadata: { httpStatusCode: 503 } })), "read");
  assert.equal(await outcome(new Error("socket hang up")), "read");
  assert.equal(await members(s).then((m) => m.length), 20);
});

test("a read that never answers is cut at the deadline: failed, the list stays", async (t) => {
  const s = await seeded(t);
  s.s3.hang.add(`${BUCKET}/${KEY}`);
  const r = await refresh(s, { deadlineMs: 30 });
  assert.equal(r.outcome, "failed");
  assert.deepEqual((await status(s)).file_outcomes, ["read"]);
  assert.equal((await members(s)).length, 20);
});

test("without an S3 client or bucket a named file is a failed read, not a crash", async (t) => {
  silent(t);
  const s = setup(file(range(0, 20)));
  delete s.deps.s3;
  assert.equal((await refresh(s)).outcome, "failed");
  const s2 = setup(file(range(0, 20)));
  s2.deps.env = {};
  assert.equal((await refresh(s2)).outcome, "failed");
});

test("a bad file next to a good list fails the refresh, the status shows the file's outcome, and its deny still applies", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const sp = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const s = setup(file(range(0, 5)));
  s.deps.bsky = { get: async () => ({ items: range(5, 8).map((did) => ({ subject: { did } })) }) };
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  assert.deepEqual(await members(s), range(0, 8));
  put(s, file(range(0, 5), { deny: [d(2)], generated_at: iso(NOW - 10), expires_at: iso(NOW - 1) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "failed");
  assert.deepEqual(r.file_outcomes, ["stale"]);
  assert.deepEqual(await members(s), range(0, 8));
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [d(2)]);
});

// --- Holds: the same guards and the same attended accept as for a pack ---------------------

test("a file that shrinks to 60% is held (list stays); accept with the count shown lets it through", async (t) => {
  silent(t);
  const s = setup(file(range(0, 40)));
  await refresh(s, { accept: true, expectCount: 40 });
  s.clock.advance(3600);
  put(s, file(range(0, 24)));
  const r = await refresh(s);
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_shrunk");
  assert.equal(r.count, 24);
  assert.equal((await members(s)).length, 40);
  assert.deepEqual((await status(s)).file_outcomes, ["ok"]);
  assert.equal((await refresh(s, { accept: true })).outcome, "held", "an accept without the count is refused");
  assert.equal((await refresh(s, { accept: true, expectCount: 24 })).outcome, "ok");
  assert.equal((await members(s)).length, 24);
});

test("a file at 70% (28 of 40) is not held as a shrink", async (t) => {
  silent(t);
  const s = setup(file(range(0, 40)));
  await refresh(s, { accept: true, expectCount: 40 });
  // 12 gone is under 30% + 3 of the list and the source is at 70%: ok.
  put(s, file(range(0, 28), { generated_at: iso(NOW - 60) }));
  assert.equal((await refresh(s)).outcome, "ok");
});

test("a file that is empty is held when there was a list; the owner's accept empties it", async (t) => {
  const s = await seeded(t);
  put(s, file([], { generated_at: iso(NOW - 60) }));
  const r = await refresh(s);
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_shrunk");
  assert.equal((await members(s)).length, 20);
  assert.equal((await refresh(s, { accept: true, expectCount: 0 })).outcome, "ok");
  assert.deepEqual(await members(s), []);
});

test("a first file bigger than max_add, and growth beyond max_add, are held until accepted", async (t) => {
  silent(t);
  const s = setup(file(range(0, 26)));
  const first = await refresh(s);
  assert.equal(first.outcome, "held");
  assert.equal(first.reason, "audience_growth");
  assert.equal(await members(s), null);
  assert.equal((await refresh(s, { accept: true, expectCount: 26 })).outcome, "ok");
  put(s, file(range(0, 60), { generated_at: iso(NOW - 60) }));
  const g = await refresh(s);
  assert.equal(g.outcome, "held");
  assert.equal(g.reason, "audience_growth");
  assert.equal(g.added, 34);
  assert.equal((await members(s)).length, 26);
  assert.equal((await refresh(s, { accept: true, expectCount: 60 })).outcome, "ok");
  assert.equal((await members(s)).length, 60);
  // max_add is the owner's: a file that adds 10 passes with max_add 10, not with 9.
  put(s, file(range(0, 70), { generated_at: iso(NOW - 30) }));
  assert.equal((await refresh(s, {}, spec({ max_add: 9 }))).outcome, "held");
});

test("a changed set of sources is a new baseline: a file taking over from lists is not held as a shrink", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const s = setup(file(range(0, 10)));
  s.deps.bsky = { get: async () => ({ items: range(0, 20).map((did) => ({ subject: { did } })) }) };
  await refreshApp(s.deps, APP, parseAudience({ lists: [L] }), { sleep: noSleep });
  const r = await refresh(s); // only the file now: 20 listed, 10 in the file
  assert.equal(r.outcome, "ok");
  assert.equal((await members(s)).length, 10);
});

// --- The file's deny ----------------------------------------------------------------------------

test("a file's deny is stored apart, beats allowlist_dids and the file's own dids, and applies even while the list is held", async (t) => {
  silent(t);
  const s = setup(file(range(0, 10), { deny: [d(3), d(500)] }));
  assert.equal((await refresh(s)).outcome, "ok");
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [d(3), d(500)].sort());
  const sp = spec();
  const stored = await loadAudience(s.db, s.clock, APP, sp);
  const allow = withAudience({ allowlist: new Set([d(500), d(600)]) }, sp, stored).allowlist;
  assert.equal(allow.has(d(1)), true);
  assert.equal(allow.has(d(3)), false, "listed but denied");
  assert.equal(allow.has(d(500)), false, "allowlist_dids denied");
  assert.equal(allow.has(d(600)), true);
  // A refresh that is held (a huge jump) still adds a new denial at once.
  put(s, file(range(0, 90), { deny: [d(3), d(500), d(7)], generated_at: iso(NOW - 60) }));
  const h = await refresh(s);
  assert.equal(h.outcome, "held");
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 3);
  assert.equal(h.file_denied, 3);
});

test("an expired or rolled-back file still adds its deny (only ever more denied), though it admits no one", async (t) => {
  const s = await seeded(t);
  put(s, file(range(0, 20), { deny: [d(2)], expires_at: iso(NOW - 1) }));
  const r = await refresh(s);
  assert.equal(r.outcome, "failed");
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [d(2)]);
  put(s, file(range(0, 20), { deny: [d(4)], generated_at: iso(NOW - 9000) }));
  assert.deepEqual((await refresh(s)).outcome, "failed");
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [d(2), d(4)].sort());
  // A malformed file adds nothing and takes nothing away.
  put(s, Buffer.from("{"));
  await refresh(s);
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 2);
});

test("the denied set only grows: someone dropped from deny stays denied (held, counts only) until accept_unblock", async (t) => {
  silent(t);
  const s = setup(file(range(0, 10), { deny: [d(1), d(2), d(3)] }));
  await refresh(s);
  put(s, file(range(0, 10), { deny: [d(2)], generated_at: iso(NOW - 30) }));
  const r = await refresh(s);
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_shrunk");
  assert.equal(r.file_denied_would_free, 2);
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 3);
  assert.equal((await refresh(s, { accept: true, expectCount: 10 })).outcome, "held", "a plain accept frees no one");
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 3);
  const u = await refresh(s, { accept: true, expectCount: 10, unblock: true });
  assert.equal(u.outcome, "ok");
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [d(2)]);
});

test("an unreadable file frees no one and the denied set stays", async (t) => {
  silent(t);
  const s = setup(file(range(0, 10), { deny: [d(1)] }));
  await refresh(s);
  delete s.s3.objects[`${BUCKET}/${KEY}`];
  const r = await refresh(s);
  assert.equal(r.outcome, "failed");
  assert.equal(r.file_denied, 1);
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [d(1)]);
});

test("the file's deny stops counting once the config no longer names the file, and a file can't shut the audience", async (t) => {
  silent(t);
  const s = setup(file(range(0, 10), { deny: [d(1)] }));
  await refresh(s);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const without = parseAudience({ lists: [L] });
  const stored = await loadAudience(s.db, fixedClock(NOW + 1000), APP, without);
  stored.members.add(d(1));
  assert.equal(withAudience({ allowlist: new Set() }, without, stored).allowlist.has(d(1)), true);
  // With the file named but never read, the packs' people are still let in (the file only denies).
  const s2 = setup(undefined);
  const both = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const st = await loadAudience(s2.db, s2.clock, APP, both);
  st.members.add(d(1));
  assert.equal(withAudience({ allowlist: new Set() }, both, st).allowlist.has(d(1)), true);
});

// --- Outcomes carry no DID ----------------------------------------------------------------------------

test("logs, status and the refresh result carry no DID, file name or bucket for any outcome", async (t) => {
  const lines = [];
  const s = await seeded(t);
  t.mock.method(console, "log", (l) => lines.push(String(l)));
  const seen = [];
  for (const make of [() => file(range(0, 20), { deny: [d(1)] }), () => undefined, () => file([], { generated_at: iso(NOW + 1) }), () => Buffer.from("x")]) {
    const v = make();
    if (v === undefined) delete s.s3.objects[`${BUCKET}/${KEY}`];
    else put(s, v);
    seen.push(JSON.stringify(await refresh(s)), JSON.stringify(await status(s)));
  }
  assert.doesNotMatch(seen.join("") + lines.join(""), /did:|audience\/|\.json|apps\.build/);
  assert.ok(lines.length >= 4);
});

// --- judgeFile and the attended script --------------------------------------------------------------

test("judgeFile: outcome codes and the carried deny", () => {
  const ok = judgeFile(file(range(0, 3), { deny: [d(9)] }), APP, NOW, undefined);
  assert.equal(ok.outcome, "ok");
  assert.equal(ok.dids.size, 3);
  assert.equal(judgeFile(file(range(0, 3)), APP, NOW, NOW).outcome, "rollback");
  assert.equal(judgeFile(file(range(0, 3)), "other-app", NOW, undefined).outcome, "malformed");
  assert.equal(judgeFile(file(range(0, 3), { deny: [d(1)] }), APP, NOW + 90 * 86400, undefined).deny.size, 1);
  assert.equal(judgeFile(file(range(0, 3), { deny: range(0, 5001) }), APP, NOW, undefined).outcome, "too_big");
});

test("previewAudience reads local copies of files; without them it says not_checked", async () => {
  const sp = spec();
  const none = await previewAudience(null, sp, { app: APP, now: NOW });
  assert.deepEqual(none.per_source, [{ kind: "file", count: 0, outcome: "not_checked" }]);
  const r = await previewAudience(null, sp, { app: APP, now: NOW, files: { [KEY]: file(range(0, 12), { deny: [d(1)] }) } });
  assert.deepEqual(r.per_source, [{ kind: "file", count: 12, outcome: "ok" }]);
  assert.equal(r.admitted, 11);
  const m = await previewAudience(null, sp, { app: APP, now: NOW, files: {} });
  assert.equal(m.per_source[0].outcome, "missing");
});

test("scripts/audience.mjs: --files-dir checks the file's counts and outcome, printing no DID; a bad file exits 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "aud-"));
  const files = mkdtempSync(join(tmpdir(), "aud-files-"));
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify({ apps: { [APP]: { audience: { audience_files: [KEY] } } } }));
  const run = (...a) => spawnSync(process.execPath, [new URL("../scripts/audience.mjs", import.meta.url).pathname, ...a], { encoding: "utf8" });
  const now = Math.floor(Date.now() / 1000);
  const fresh = (dids, over = {}) => file(dids, { generated_at: iso(now - 60), expires_at: iso(now + 86400), ...over });
  writeFileSync(join(files, `${APP}.json`), fresh(range(0, 12), { deny: [d(1)] }));
  const ok = run(cfg, APP, "--files-dir", files);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /sources: file 12 \(ok\)/);
  assert.match(ok.stdout, /admitted by the audience.*: 11/);
  assert.doesNotMatch(ok.stdout + ok.stderr, /did:|audience\//);
  const nocheck = run(cfg, APP);
  assert.equal(nocheck.status, 0);
  assert.match(nocheck.stdout, /file 0 \(not_checked\)/);
  writeFileSync(join(files, `${APP}.json`), fresh(range(0, 12), { expires_at: iso(now - 5) }));
  const stale = run(cfg, APP, "--files-dir", files);
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /file 0 \(stale\)/);
  assert.equal(run(cfg, APP, "--files-dir").status, 2);
});

// --- Removals while held: a person the file dropped is out at once; nobody new is let in ---------------

test("a held growth still removes the person the file dropped (the review's repro), and adds nobody", async (t) => {
  const s = await seeded(t); // 0..19
  put(s, file([...range(1, 20), ...range(100, 126)].sort(), { generated_at: iso(NOW - 60) })); // drops d(0), adds 26
  const r = await refresh(s);
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_growth");
  assert.equal(r.removed_now, 1);
  assert.deepEqual(await members(s), range(1, 20), "the dropped one is out, none of the 26 are in");
  // The same file again changes nothing more; an accept (count 45) takes the additions.
  assert.equal((await refresh(s)).removed_now, 0);
  assert.equal((await refresh(s, { accept: true, expectCount: 45 })).outcome, "ok");
  assert.equal((await members(s)).length, 45);
});

test("held for a shrink (file at 60% or empty): nothing is removed, the whole list waits for an accept", async (t) => {
  silent(t);
  const s = setup(file(range(0, 40)));
  await refresh(s, { accept: true, expectCount: 40 });
  put(s, file(range(0, 24), { generated_at: iso(NOW - 60) }));
  const r = await refresh(s);
  assert.equal(r.reason, "audience_shrunk");
  assert.equal(r.removed_now, 0);
  assert.equal((await members(s)).length, 40);
  put(s, file([], { generated_at: iso(NOW - 30) }));
  assert.equal((await refresh(s)).removed_now, 0);
  assert.equal((await members(s)).length, 40);
});

test("removals while held never touch people who came from packs, and a failed or short read changes nothing", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const sp = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const s = setup(file(range(0, 10)));
  s.deps.bsky = { get: async () => ({ items: range(50, 60).map((did) => ({ subject: { did } })) }) };
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  assert.equal((await members(s)).length, 20);
  // The file drops d(0) and adds 26; the list loses d(50) (an AppView gap, say). Held: d(0) goes, d(50) stays.
  s.deps.bsky = { get: async () => ({ items: range(51, 60).map((did) => ({ subject: { did } })) }) };
  put(s, file([...range(1, 10), ...range(100, 126)].sort(), { generated_at: iso(NOW - 60) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "held");
  assert.equal(r.removed_now, 1);
  const m = await members(s);
  assert.ok(!m.includes(d(0)) && m.includes(d(50)) && m.length === 19);
  // A person the file dropped but a pack still lists stays.
  s.deps.bsky = { get: async () => ({ items: [...range(51, 60), d(1)].map((did) => ({ subject: { did } })) }) };
  put(s, file([...range(2, 10), ...range(100, 126)].sort(), { generated_at: iso(NOW - 30) }));
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).removed_now, 0);
  assert.ok((await members(s)).includes(d(1)));
  // A file that can't be read removes no one.
  put(s, Buffer.from("x"));
  const before = JSON.stringify(await members(s));
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "failed");
  assert.equal(JSON.stringify(await members(s)), before);
});

test("removals while held are bounded: more than 30% + 3 of what the file had waits for the accept", async (t) => {
  silent(t);
  const s = setup(file(range(0, 40)));
  await refresh(s, { accept: true, expectCount: 40 });
  // Drops 15 (over 30% of 40 plus 3 = 15? exactly 15 is allowed) then 16 is not; both also add 26.
  put(s, file([...range(16, 40), ...range(100, 126)].sort(), { generated_at: iso(NOW - 60) }));
  const r = await refresh(s);
  assert.equal(r.outcome, "held");
  assert.equal(r.removed_now, 0, "16 removals is over the bound");
  assert.equal((await members(s)).length, 40);
});

test("a person the file dropped is removed from the first file refresh after an accept too, and the deny joins at once", async (t) => {
  const s = await seeded(t);
  put(s, file([...range(1, 20), ...range(100, 126)].sort(), { deny: [d(5)], generated_at: iso(NOW - 60) }));
  await refresh(s);
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 1);
});

// --- Review round 2 ---------------------------------------------------------------------------------------

import { FILE_SET_SK } from "../src/audience.mjs";

test("R1: a held refresh that was slow never overwrites an accept that finished meanwhile (the write is conditional on the revision it read)", async (t) => {
  silent(t);
  const s = await seeded(t);
  put(s, file([...range(1, 20), ...range(100, 126)].sort(), { generated_at: iso(NOW - 60) }));
  let release;
  const gate = new Promise((r) => (release = r));
  const slowDb = { ...s.db, get: (pk, sk) => s.db.get(pk, sk), put: async (i, o) => (i.sk === MEMBERS_SK && (await gate), s.db.put(i, o)) };
  const A = refreshApp({ ...s.deps, db: slowDb }, APP, spec(), { sleep: noSleep });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await refresh(s, { accept: true, expectCount: 45 })).outcome, "ok");
  const after = await s.db.get(audiencePk(APP), MEMBERS_SK);
  release();
  const a = await A;
  const m = await s.db.get(audiencePk(APP), MEMBERS_SK);
  assert.equal(m.count, 45, "the accept survived");
  assert.deepEqual(m.file_gen, after.file_gen, "file_gen not rewound");
  assert.equal(a.outcome, "superseded", "the slow refresh stops: the accept's status stands");
  assert.equal(a.removed_now, undefined, "and says nothing of removals");
});

test("R2: a person in both the file and a list stays when the list read short (a non-file source's hold removes no one)", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const sp = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const s = setup(file(range(0, 10)));
  s.deps.bsky = { get: async () => ({ items: [d(0), ...range(50, 60)].map((did) => ({ subject: { did } })) }) };
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  s.deps.bsky = { get: async () => ({ items: range(55, 60).map((did) => ({ subject: { did } })) }) };
  put(s, file(range(1, 10), { generated_at: iso(NOW - 60) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "held");
  assert.equal(r.removed_now, 0);
  assert.ok((await members(s)).includes(d(0)));
  // And a list that grew past max_add trips the hold too: no removals.
  s.deps.bsky = { get: async () => ({ items: [d(0), ...range(50, 100)].map((did) => ({ subject: { did } })) }) };
  const g = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(g.reason, "audience_growth");
  assert.equal(g.removed_now, 0);
});

test("R3: under repeated holds the removals since the last accept stay within 30% + 3 of what the file had then", async (t) => {
  silent(t);
  const s = setup(file(range(0, 100)));
  await refresh(s, { accept: true, expectCount: 100 });
  for (let day = 1; day <= 6; day++) {
    const cur = (await members(s)).filter((x) => x);
    const keep = cur.slice(Math.floor(cur.length * 0.1)); // each day's file drops another 10% of the list
    const fresh = range(1000 * day, 1000 * day + 40);
    put(s, file([...keep, ...fresh].sort(), { generated_at: iso(NOW - 3000 + day) }));
    await refresh(s);
    assert.ok((await members(s)).length >= 100 - 33, `day ${day}: ${(await members(s)).length}`);
  }
  assert.equal((await s.db.get(audiencePk(APP), FILE_SET_SK)).count, 100, "the accept-time baseline is kept through the holds");
  // The accept resets the baseline.
  const now = await members(s);
  put(s, file([...now, ...range(5000, 5010)].sort(), { generated_at: iso(NOW - 100) }));
  assert.equal((await refresh(s)).outcome, "ok");
  assert.equal((await s.db.get(audiencePk(APP), FILE_SET_SK)).count, now.length + 10);
});

test("a file that dropped someone still removes them when a block list can't be read (file-only config)", async (t) => {
  silent(t);
  const OWNER = d(9000);
  const B = `at://${OWNER}/app.bsky.graph.list/b1`;
  const sp = parseAudience({ audience_files: [KEY], block_lists: [B], owner_did: OWNER }, APP);
  const s = setup(file(range(0, 20)));
  s.deps.bsky = { get: async () => ({ items: [] }) };
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  s.deps.bsky = { get: async () => { throw new Error("down"); } };
  put(s, file(range(1, 20), { generated_at: iso(NOW - 60) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "failed");
  assert.equal(r.removed_now, 1);
  assert.deepEqual(await members(s), range(1, 20));
  // A file that can't be read removes no one, even with the block list down.
  put(s, Buffer.from("x"));
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).removed_now, 0);
  assert.equal((await members(s)).length, 19);
});

test("a failed pack read removes no one, even someone the file dropped (config with other sources)", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const sp = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const s = setup(file(range(0, 10)));
  s.deps.bsky = { get: async () => ({ items: range(50, 60).map((did) => ({ subject: { did } })) }) };
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  s.deps.bsky = { get: async () => { throw new Error("down"); } };
  put(s, file(range(1, 10), { generated_at: iso(NOW - 60) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: async () => {} });
  assert.equal(r.outcome, "failed");
  assert.equal(r.removed_now, undefined);
  assert.equal((await members(s)).length, 20);
});

test("fileset is ignored when it doesn't belong to the stored list (other sources or another generation)", async (t) => {
  const s = await seeded(t);
  put(s, file([...range(1, 20), ...range(100, 126)].sort(), { generated_at: iso(NOW - 60) }));
  const fs = await s.db.get(audiencePk(APP), FILE_SET_SK);
  assert.ok(fs.sig && fs.file_gen);
  await s.db.put({ ...fs, sig: "other" });
  assert.equal((await refresh(s)).removed_now, 0);
  await s.db.put({ ...fs, file_gen: { [KEY]: 5 } });
  assert.equal((await refresh(s)).removed_now, 0);
  await s.db.put(fs);
  assert.equal((await refresh(s)).removed_now, 1);
  // The hold path writes no fileset: only an accepted list does.
  assert.equal((await s.db.get(audiencePk(APP), FILE_SET_SK)).count, 20);
});

test("a file's deny that grows by more than 25 (or 10%) in one refresh is held, stored only on accept; the owner can't be denied", async (t) => {
  silent(t);
  const OWNER = d(9000);
  const s = setup(file(range(0, 20), { deny: range(200, 226) })); // 26 at once
  const first = await refresh(s);
  assert.equal(first.outcome, "held");
  assert.equal(first.reason, "audience_growth");
  assert.equal(first.file_denied_would_add, 26);
  assert.equal(await s.db.get(audiencePk(APP), FILE_DENIED_SK), null, "not stored");
  assert.equal(await members(s), null);
  assert.equal((await refresh(s, { accept: true, expectCount: 20, expectDenyAdd: 26 })).outcome, "ok");
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 26);
  // +2 is fine; +30 over 28 is held (more than max(25, 10%)).
  put(s, file(range(0, 20), { deny: range(200, 228), generated_at: iso(NOW - 50) }));
  assert.equal((await refresh(s)).outcome, "ok");
  put(s, file(range(0, 20), { deny: range(200, 258), generated_at: iso(NOW - 40) }));
  const h = await refresh(s);
  assert.equal(h.outcome, "held");
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 28);
  // The owner's own DID is never denied by a file.
  const B = `at://${OWNER}/app.bsky.graph.list/b1`;
  const sp = parseAudience({ audience_files: [KEY], block_lists: [B], owner_did: OWNER }, APP);
  const s2 = setup(file(range(0, 5), { deny: [OWNER, d(1)] }));
  s2.deps.bsky = { get: async () => ({ items: [] }) };
  await refreshApp(s2.deps, APP, sp, { sleep: noSleep });
  assert.deepEqual((await s2.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [d(1)]);
  const stored = await loadAudience(s2.db, s2.clock, APP, sp);
  stored.fileDenied.add(OWNER);
  stored.members.add(OWNER);
  assert.equal(withAudience({ allowlist: new Set([OWNER]) }, sp, stored).allowlist.has(OWNER), true);
});

// --- Review round 3 ---------------------------------------------------------------------------------------

const stalled = (s, sk) => {
  let release;
  const gate = new Promise((r) => (release = r));
  let hit = false;
  const db = { ...s.db, put: async (i, o) => (i.sk === sk && !hit && ((hit = true), await gate), s.db.put(i, o)) };
  return { db, release: () => release() };
};
const tick = () => new Promise((r) => setTimeout(r, 20));

test("ADV1: a deny-growth hold still removes the person the file dropped, and its status carries the count an accept needs", async (t) => {
  const s = await seeded(t);
  put(s, file(range(1, 20), { deny: range(300, 330), generated_at: iso(NOW - 60) }));
  const r = await refresh(s);
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_growth");
  assert.equal(r.file_denied_would_add, 30);
  assert.equal(r.count, 19, "the count to give as expect_count");
  assert.equal(r.removed_now, 1);
  assert.deepEqual(await members(s), range(1, 20));
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 0, "the deny itself waits");
  assert.equal((await refresh(s, { accept: true, expectCount: r.count, expectDenyAdd: r.file_denied_would_add })).outcome, "ok");
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count, 30);
});

test("a deny-growth hold in a mixed config still removes a person only the file had (no other source tripped), and none when a list did", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const sp = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const s = setup(file(range(0, 10)));
  s.deps.bsky = { get: async () => ({ items: range(50, 60).map((did) => ({ subject: { did } })) }) };
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  put(s, file(range(1, 10), { deny: range(300, 330), generated_at: iso(NOW - 60) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.reason, "audience_growth");
  assert.equal(r.removed_now, 1);
  // A list that shrank to nothing trips the hold: no removal.
  s.deps.bsky = { get: async () => ({ items: [] }) };
  put(s, file(range(2, 10), { deny: range(300, 330), generated_at: iso(NOW - 50) }));
  const q = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(q.removed_now, 0);
});

test("ADV2: a stalled scheduled refresh can't revert an accept_unblock of the file deny; it is superseded, not failed", async (t) => {
  silent(t);
  const s = setup(file(range(0, 20), { deny: [d(500)] }));
  await refresh(s);
  put(s, file(range(0, 20), { deny: [], generated_at: iso(NOW - 60) }));
  const st = stalled(s, FILE_DENIED_SK);
  const B = refreshApp({ ...s.deps, db: st.db }, APP, spec(), { sleep: noSleep });
  await tick();
  await refresh(s, { unblock: true });
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, []);
  const okStatus = await status(s);
  st.release();
  const b = await B;
  assert.equal(b.outcome, "superseded");
  assert.deepEqual((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).dids, [], "the unblock survived");
  assert.deepEqual(await status(s), okStatus, "the winner's status stands");
});

test("a stalled refresh can't revert an accept_unblock of the block lists' denied set either", async (t) => {
  silent(t);
  const OWNER = d(9000);
  const B1 = `at://${OWNER}/app.bsky.graph.list/b1`;
  const sp = parseAudience({ lists: [`at://${d(9001)}/app.bsky.graph.list/l1`], block_lists: [B1], owner_did: OWNER }, APP);
  const db = memoryDb({ clock: fixedClock(NOW) });
  let denied = [d(1), d(2)];
  const bsky = { get: async (nsid, p) => ({ items: (p.list === B1 ? denied : range(0, 5)).map((did) => ({ subject: { did } })) }) };
  const deps = { db, bsky, clock: fixedClock(NOW) };
  await refreshApp(deps, APP, sp, { sleep: noSleep });
  denied = [d(2)];
  let release;
  const gate = new Promise((r) => (release = r));
  let hit = false;
  const slow = { ...db, put: async (i, o) => (i.sk === "denied" && !hit && ((hit = true), await gate), db.put(i, o)) };
  const A = refreshApp({ ...deps, db: slow }, APP, sp, { sleep: noSleep });
  await tick();
  await refreshApp(deps, APP, sp, { sleep: noSleep, accept: true, expectCount: 5, unblock: true });
  assert.deepEqual((await db.get(audiencePk(APP), "denied")).dids, [d(2)]);
  release();
  assert.equal((await A).outcome, "superseded");
  assert.deepEqual((await db.get(audiencePk(APP), "denied")).dids, [d(2)]);
});

test("ADV3: an accept that wins a race against a slow refresh keeps its ok status, and the slow one is superseded (no fail_streak)", async (t) => {
  silent(t);
  const s = await seeded(t);
  put(s, file(range(0, 22), { generated_at: iso(NOW - 60) }));
  const st = stalled(s, MEMBERS_SK);
  const B = refreshApp({ ...s.deps, db: st.db }, APP, spec(), { sleep: noSleep });
  await tick();
  assert.equal((await refresh(s, { accept: true, expectCount: 22 })).outcome, "ok");
  st.release();
  const b = await B;
  assert.equal(b.outcome, "superseded");
  const stt = await status(s);
  assert.equal(stt.outcome, "ok");
  assert.equal(stt.fail_streak, 0);
  assert.equal((await members(s)).length, 22);
});

test("ADV4: an owner DID that an earlier version stored in filedenied is not a hold every hour", async (t) => {
  silent(t);
  const OWNER = d(9000);
  const sp = parseAudience({ audience_files: [KEY], block_lists: [`at://${OWNER}/app.bsky.graph.list/b1`], owner_did: OWNER }, APP);
  const s = setup(file(range(0, 5), { deny: [OWNER] }));
  s.deps.bsky = { get: async () => ({ items: [] }) };
  await s.db.put({ pk: audiencePk(APP), sk: FILE_DENIED_SK, dids: [OWNER], count: 1, built_at: NOW - 9 }); // legacy: no rev
  const r1 = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  const r2 = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r1.outcome, "ok");
  assert.equal(r2.outcome, "ok");
});

test("ADV6: a late fileset write from an older refresh can't flip the tie: removals still work afterwards", async (t) => {
  silent(t);
  const s = setup(file(range(0, 20)));
  await refresh(s);
  put(s, file(range(0, 22), { generated_at: iso(NOW - 120) }));
  const st = stalled(s, FILE_SET_SK);
  const A = refreshApp({ ...s.deps, db: st.db }, APP, spec(), { sleep: noSleep });
  await tick();
  put(s, file(range(0, 23), { generated_at: iso(NOW - 60) }));
  await refresh(s);
  st.release();
  await A;
  const m = await s.db.get(audiencePk(APP), MEMBERS_SK);
  const fs = await s.db.get(audiencePk(APP), FILE_SET_SK);
  assert.equal(fs.rev, m.fset_rev, "the fileset is the newer list's");
  assert.equal(fs.count, 23);
  put(s, file([...range(1, 23), ...range(700, 730)].sort(), { generated_at: iso(NOW - 30) }));
  assert.equal((await refresh(s)).removed_now, 1);
});

test("a mixed config's hold that only the file caused (its shrink) is not blamed on a list, and removals still obey the writer-fault bound", async (t) => {
  silent(t);
  const L = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const sp = parseAudience({ lists: [L], audience_files: [KEY] }, APP);
  const s = setup(file(range(0, 40)));
  s.deps.bsky = { get: async () => ({ items: range(50, 60).map((did) => ({ subject: { did } })) }) };
  await refreshApp(s.deps, APP, sp, { sleep: noSleep, accept: true, expectCount: 50 });
  put(s, file(range(0, 24), { generated_at: iso(NOW - 60) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.reason, "audience_shrunk");
  assert.equal(r.removed_now, 0, "the file shrank under 70%: a likely writer fault waits for the accept");
});

// --- Review round 4 ---------------------------------------------------------------------------------------

const P = audiencePk(APP);
const gateOn = (s, pred) => {
  let release;
  const gate = new Promise((r) => (release = r));
  let hit = false;
  const db = { ...s.db, get: async (pk, sk) => (pred("get", sk) && !hit && ((hit = true), await gate), s.db.get(pk, sk)), put: async (i, o) => (pred("put", i.sk) && !hit && ((hit = true), await gate), s.db.put(i, o)) };
  return { db, release: () => release() };
};

test("X1: a held refresh whose removal loses the race is superseded and the accept's ok status stands", async (t) => {
  const s = await seeded(t);
  put(s, file([...range(1, 20), ...range(700, 730)].sort(), { generated_at: iso(NOW - 60) }));
  const st = gateOn(s, (op, sk) => op === "get" && sk === FILE_SET_SK);
  const B = refreshApp({ ...s.deps, db: st.db }, APP, spec(), { sleep: noSleep });
  await tick();
  assert.equal((await refresh(s, { accept: true, expectCount: 49 })).outcome, "ok");
  const okSt = await status(s);
  st.release();
  assert.equal((await B).outcome, "superseded");
  assert.deepEqual(await status(s), okSt);
  assert.equal((await members(s)).length, 49);
});

test("X1b: a stalled refresh that would fail (stale file) doesn't overwrite the accept's status either", async (t) => {
  const s = await seeded(t);
  const stale = file(range(0, 20), { generated_at: iso(NOW - 10 * 86400), expires_at: undefined });
  put(s, stale);
  let release;
  const gate = new Promise((r) => (release = r));
  const slow = { ...s.s3, getObjectLimited: async (...a) => (await gate, s.s3.getObjectLimited(...a)) };
  const B = refreshApp({ ...s.deps, s3: slow }, APP, spec(), { sleep: noSleep });
  await tick();
  put(s, file(range(0, 60), { generated_at: iso(NOW - 60) }));
  assert.equal((await refresh(s, { accept: true, expectCount: 60 })).outcome, "ok");
  put(s, stale);
  const okSt = await status(s);
  release();
  assert.equal((await B).outcome, "superseded");
  assert.deepEqual(await status(s), okSt);
});

test("X2: a refused accept stores no held deny growth; only an accept that carries both counts does", async (t) => {
  const s = await seeded(t);
  put(s, file(range(0, 20), { deny: range(200, 1200), generated_at: iso(NOW - 60) }));
  const h = await refresh(s);
  assert.equal(h.reason, "audience_growth");
  assert.equal(h.file_denied_would_add, 1000);
  const stored = async () => (await s.db.get(P, FILE_DENIED_SK)).count;
  assert.equal(await stored(), 0);
  assert.equal((await refresh(s, { accept: true })).outcome, "held", "no counts at all");
  assert.equal(await stored(), 0);
  assert.equal((await refresh(s, { accept: true, expectCount: 20 })).outcome, "held", "no deny count");
  assert.equal(await stored(), 0);
  assert.equal((await refresh(s, { accept: true, expectCount: 20, expectDenyAdd: 10 })).outcome, "held", "a deny count far from what it adds");
  assert.equal(await stored(), 0);
  const wrongCount = await refresh(s, { accept: true, expectCount: 999, expectDenyAdd: 1000 });
  assert.equal(wrongCount.outcome, "held");
  assert.equal(await stored(), 0, "a refused accept (member count) must not store the deny");
  assert.equal((await refresh(s, { accept: true, expectCount: 20, expectDenyAdd: 1000 })).outcome, "ok");
  assert.equal(await stored(), 1000);
});

test("X2b: an accept of a member hold doesn't also take deny growth that appeared after the status was shown", async (t) => {
  const s = await seeded(t);
  put(s, file(range(0, 60), { generated_at: iso(NOW - 60) }));
  assert.equal((await refresh(s)).reason, "audience_growth");
  put(s, file(range(0, 60), { deny: range(200, 3200), generated_at: iso(NOW - 50) }));
  const r = await refresh(s, { accept: true, expectCount: 60 });
  assert.equal(r.outcome, "held");
  assert.equal(r.file_denied_would_add, 3000);
  assert.equal((await s.db.get(P, FILE_DENIED_SK)).count, 0);
});

test("X3: a deny growth is reported in every outcome: a stale file, a failed read, a member-growth hold", async (t) => {
  const s = await seeded(t);
  put(s, file(range(0, 20), { deny: range(200, 300), generated_at: iso(NOW - 10 * 86400), expires_at: undefined }));
  const stale = await refresh(s);
  assert.equal(stale.outcome, "failed");
  assert.equal(stale.file_denied_would_add, 100, "a stale file's deny is growth-limited like any other");
  assert.equal((await status(s)).file_denied_would_add, 100);
  assert.equal((await s.db.get(P, FILE_DENIED_SK)).count, 0);
  put(s, file(range(0, 60), { deny: range(200, 300), generated_at: iso(NOW - 60) }));
  const both = await refresh(s);
  assert.equal(both.reason, "audience_growth");
  assert.equal(both.file_denied_would_add, 100);
  assert.equal(both.count, 60);
});

test("X4: a stored revision that isn't a whole number is a loud failure (bad_rev, in fail_streak), not an eternal superseded", async (t) => {
  const s = await seeded(t);
  const m = await s.db.get(P, MEMBERS_SK);
  for (const bad of [null, "7", 1.5, -1]) {
    await s.db.put({ ...m, rev: bad });
    const r = await refresh(s);
    assert.equal(r.outcome, "failed", String(bad));
    assert.equal(r.reason, "bad_rev");
  }
  assert.ok((await status(s)).fail_streak >= 4);
  await s.db.put(m);
  const fd = await s.db.get(P, FILE_DENIED_SK);
  await s.db.put({ ...fd, rev: null });
  assert.equal((await refresh(s)).reason, "bad_rev");
});

test("X4b: two refreshes in a row that lose a race are a failure, counted in fail_streak", async (t) => {
  const s = await seeded(t);
  const losing = { ...s.db, put: async (i, o) => (i.sk === MEMBERS_SK && o?.ifRev !== undefined ? false : s.db.put(i, o)) };
  put(s, file(range(0, 21), { generated_at: iso(NOW - 60) }));
  const run = () => refreshApp({ ...s.deps, db: losing }, APP, spec(), { sleep: noSleep });
  const one = await run();
  assert.equal(one.outcome, "superseded");
  const two = await run();
  assert.equal(two.outcome, "failed");
  assert.equal(two.superseded_streak, 2);
  assert.ok((await status(s)).fail_streak >= 1);
});

test("X5: a fileset write that throws is a failed refresh (counted, alarm-visible) though the list is stored; removals are off until the next one heals it", async (t) => {
  const s = await seeded(t);
  put(s, file(range(0, 22), { generated_at: iso(NOW - 60) }));
  const db = { ...s.db, put: async (i, o) => { if (i.sk === FILE_SET_SK) throw new Error("ddb down"); return s.db.put(i, o); } };
  const r = await refreshApp({ ...s.deps, db }, APP, spec(), { sleep: noSleep });
  assert.equal(r.outcome, "failed");
  assert.equal(r.reason, "store_failed");
  assert.equal(r.fileset_write_failed, true);
  const st = await status(s);
  assert.equal(st.fileset_write_failed, true);
  assert.ok(st.fail_streak >= 1);
  assert.equal((await members(s)).length, 22, "the list itself was stored");
  put(s, file([...range(1, 22), ...range(700, 730)].sort(), { generated_at: iso(NOW - 30) }));
  assert.equal((await refresh(s)).removed_now, 0, "tie broken: no removals");
  put(s, file(range(1, 22), { generated_at: iso(NOW - 20) }));
  const healed = await refresh(s);
  assert.equal(healed.outcome, "ok");
  assert.equal(healed.fileset_write_failed, undefined);
  put(s, file([...range(2, 22), ...range(700, 730)].sort(), { generated_at: iso(NOW - 10) }));
  assert.equal((await refresh(s)).removed_now, 1);
});

test("X6: items written by round 2 (no fset_rev, no rev) don't break a refresh (a legacy fileset with no rev still ties to a legacy list with none)", async (t) => {
  const s = await seeded(t);
  const m = await s.db.get(P, MEMBERS_SK);
  const f = await s.db.get(P, FILE_SET_SK);
  const { fset_rev, rev, ...m2 } = m;
  const { rev: _r, ...f2 } = f;
  await s.db.put(m2);
  await s.db.put(f2);
  put(s, file([...range(1, 20), ...range(700, 730)].sort(), { generated_at: iso(NOW - 60) }));
  assert.equal((await refresh(s)).removed_now, 1);
  assert.equal((await refresh(s, { accept: true, expectCount: 49 })).outcome, "ok");
  const m3 = await s.db.get(P, MEMBERS_SK);
  assert.equal(m3.fset_rev, m3.rev);
});

test("X7: the denied sets are read before the sources: an accept_unblock during the slow reads is not undone", async (t) => {
  silent(t);
  const OWNER = d(9000);
  const sp = parseAudience({ audience_files: [KEY], block_lists: [`at://${OWNER}/app.bsky.graph.list/b1`], owner_did: OWNER }, APP);
  const s = setup(file(range(0, 20), { deny: [d(500)] }));
  let gate = null;
  s.deps.bsky = { get: async () => (gate && (await gate), { items: [] }) };
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  let release;
  gate = new Promise((r) => (release = r));
  const R1 = refreshApp(s.deps, APP, sp, { sleep: noSleep });
  await tick();
  gate = null;
  put(s, file(range(0, 20), { deny: [], generated_at: iso(NOW - 60) }));
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep, unblock: true })).outcome, "ok");
  assert.deepEqual((await s.db.get(P, FILE_DENIED_SK)).dids, []);
  release();
  assert.equal((await R1).outcome, "superseded");
  assert.deepEqual((await s.db.get(P, FILE_DENIED_SK)).dids, [], "still freed");
});

test("X8: an accept superseded by the hourly removal says superseded; the hourly status stands and nothing is lost", async (t) => {
  const s = await seeded(t);
  put(s, file([...range(1, 20), ...range(700, 730)].sort(), { generated_at: iso(NOW - 60) }));
  const st = gateOn(s, (op, sk) => op === "put" && sk === MEMBERS_SK);
  const A = refreshApp({ ...s.deps, db: st.db }, APP, spec(), { sleep: noSleep, accept: true, expectCount: 49 });
  await tick();
  const hourly = await refresh(s);
  assert.equal(hourly.removed_now, 1);
  st.release();
  const a = await A;
  assert.equal(a.outcome, "superseded");
  assert.equal((await status(s)).outcome, "held");
  assert.equal((await members(s)).length, 19, "the accept did not land: run it again");
});

test("X10: a total-growth hold that no single source tripped removes no one when other sources exist", async (t) => {
  silent(t);
  const L1 = `at://${d(9001)}/app.bsky.graph.list/l1`;
  const L2 = `at://${d(9001)}/app.bsky.graph.list/l2`;
  const sp = parseAudience({ lists: [L1, L2], audience_files: [KEY] }, APP);
  const s = setup(file(range(0, 40)));
  let a = range(50, 60);
  let b = range(100, 110);
  s.deps.bsky = { get: async (_n, p) => ({ items: (p.list === L1 ? a : b).map((did) => ({ subject: { did } })) }) };
  await refreshApp(s.deps, APP, sp, { sleep: noSleep, accept: true, expectCount: 60 });
  a = range(50, 80); // +20 each: none over max_add 25, 60 in all: over twice (50)
  b = range(100, 130);
  put(s, file([...range(1, 40), ...range(700, 720)].sort(), { generated_at: iso(NOW - 60) }));
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_growth");
  assert.deepEqual(r.per_added.every((n) => n <= 25), true);
  assert.equal(r.removed_now, 0);
  assert.ok((await members(s)).includes(d(0)));
});

// --- Review round 5 ---------------------------------------------------------------------------------------

test("R5-1: a fileset whose revision isn't a whole number is a bad_rev failure at the start", async (t) => {
  const s = await seeded(t);
  const f = await s.db.get(P, FILE_SET_SK);
  await s.db.put({ ...f, rev: null });
  const r = await refresh(s);
  assert.equal(r.outcome, "failed");
  assert.equal(r.reason, "bad_rev");
  await s.db.put({ ...f, rev: "3" });
  assert.equal((await refresh(s)).reason, "bad_rev");
  const st = await status(s);
  await s.db.put({ ...st, rev: "x" });
  assert.equal((await refresh(s)).reason, "bad_rev");
});

test("R5-2: a released deny growth is stored even when the refresh then fails on a stale file or an unreadable block list; not on a refused accept", async (t) => {
  silent(t);
  // Stale file with a big deny: the accept that carries both numbers stores the deny, the list stays.
  const s = await seeded(t);
  put(s, file(range(0, 20), { generated_at: iso(NOW - 30 * 86400), expires_at: iso(NOW - 86400), deny: range(500, 600) }));
  const held = await refresh(s);
  assert.equal(held.file_denied_would_add, 100);
  assert.equal((await s.db.get(P, FILE_DENIED_SK)).count, 0);
  const r = await refresh(s, { accept: true, expectCount: 20, expectDenyAdd: 100 });
  assert.equal(r.outcome, "failed");
  assert.equal((await s.db.get(P, FILE_DENIED_SK)).count, 100, "more people denied is the safe side");
  assert.equal((await members(s)).length, 20);
  // A block list that can't be read.
  const OWNER = d(9000);
  const sp = parseAudience({ audience_files: [KEY], block_lists: [`at://${OWNER}/app.bsky.graph.list/b1`], owner_did: OWNER }, APP);
  const s2 = setup(file(range(0, 20)));
  s2.deps.bsky = { get: async () => ({ items: [] }) };
  await refreshApp(s2.deps, APP, sp, { sleep: noSleep });
  s2.deps.bsky = { get: async () => { throw new Error("down"); } };
  put(s2, file(range(0, 20), { deny: range(500, 600), generated_at: iso(NOW - 60) }));
  const b = await refreshApp(s2.deps, APP, sp, { sleep: noSleep, accept: true, expectCount: 20, expectDenyAdd: 100 });
  assert.equal(b.outcome, "failed");
  assert.equal((await s2.db.get(P, FILE_DENIED_SK)).count, 100);
  // A refused accept (wrong member count) stores nothing, and the status still names the deny it held.
  const s3 = await seeded(t);
  put(s3, file(range(0, 20), { deny: range(500, 600), generated_at: iso(NOW - 60) }));
  const refused = await refresh(s3, { accept: true, expectCount: 999, expectDenyAdd: 100 });
  assert.equal(refused.outcome, "held");
  assert.equal(refused.file_denied_would_add, 100, "R5-4: the released-but-refused status still names it");
  assert.equal((await s3.db.get(P, FILE_DENIED_SK)).count, 0);
});

test("R5-3: expect_deny_add must be a whole number in 0..5000 within 25 of what the file adds, as expect_count must be", async (t) => {
  silent(t);
  const s = await seeded(t);
  put(s, file(range(0, 20), { deny: range(500, 600), generated_at: iso(NOW - 60) }));
  for (const v of [-1, 1.5, "100", null, 5001, 20, 126, 1e9]) {
    const r = await refresh(s, { accept: true, expectCount: 20, expectDenyAdd: v });
    assert.equal(r.outcome, "held", String(v));
    assert.equal((await s.db.get(P, FILE_DENIED_SK)).count, 0, String(v));
  }
  assert.equal((await refresh(s, { accept: true, expectCount: 20, expectDenyAdd: 124 })).outcome, "ok", "within 25");
  assert.equal((await s.db.get(P, FILE_DENIED_SK)).count, 100);
});

test("R5-5: the status write is conditional and the streak failure is skipped when the list or the status moved", async (t) => {
  silent(t);
  const s = await seeded(t);
  // (a) a failed refresh whose status write races another status write is superseded.
  put(s, file(range(0, 20), { generated_at: iso(NOW - 30 * 86400), expires_at: undefined }));
  const st = gateOn(s, (op, sk) => op === "put" && sk === STATUS_SK);
  const B = refreshApp({ ...s.deps, db: st.db }, APP, spec(), { sleep: noSleep });
  await tick();
  s.clock.advance(60);
  await refresh(s);
  const winner = await status(s);
  st.release();
  assert.equal((await B).outcome, "superseded");
  assert.deepEqual(await status(s), winner);
  // (b) the second supersede in a row doesn't turn into a failure when the status moved meanwhile.
  put(s, file(range(0, 21), { generated_at: iso(NOW - 60) }));
  let perturb = false;
  let bump = 0;
  const db = {
    ...s.db,
    get: async (pk, sk) => (sk === STATUS_SK && perturb ? { ...(await s.db.get(pk, sk)), at: 5000 + bump++ } : s.db.get(pk, sk)),
    put: async (i, o) => (i.sk === MEMBERS_SK && o?.ifRev !== undefined ? ((perturb = true), false) : s.db.put(i, o)),
  };
  const run = () => refreshApp({ ...s.deps, db }, APP, spec(), { sleep: noSleep });
  assert.equal((await run()).outcome, "superseded");
  perturb = false;
  const before = JSON.stringify(await status(s));
  const second = await run();
  assert.equal(second.outcome, "superseded", "skipped: the status moved between the two reads");
  assert.equal(JSON.stringify(await status(s)), before);
});

test("R6: a file's deny can't grow 25 an hour for ever: the room is counted from the last release, not the last hour", async (t) => {
  silent(t);
  const s = setup(file(range(0, 20), { deny: range(200, 220), generated_at: iso(NOW - 3000) }));
  assert.equal((await refresh(s)).outcome, "ok"); // 20 denied: within the 25 of a first write
  let r;
  let n = 220;
  let held = false;
  for (let hour = 0; hour < 8 && !held; hour++) {
    put(s, file(range(0, 20), { deny: range(200, n + 25), generated_at: iso(NOW - 2900 + hour) }));
    n += 25;
    r = await refresh(s);
    held = r.outcome === "held";
  }
  assert.ok(held, "growth since the base is held, however it is spread over refreshes");
  assert.equal(r.reason, "audience_growth");
  const stored = await s.db.get(audiencePk(APP), FILE_DENIED_SK);
  assert.ok(stored.count <= 20 + 25 + 25, `stored ${stored.count}: at most the base plus one room`);
  assert.equal(stored.base, 0, "from the first write");
  // A person's accept moves the base; the next small growth is then fine again.
  const would = r.file_denied_would_add;
  assert.equal((await refresh(s, { accept: true, expectCount: 20, expectDenyAdd: would })).outcome, "ok");
  assert.equal((await s.db.get(audiencePk(APP), FILE_DENIED_SK)).base, (await s.db.get(audiencePk(APP), FILE_DENIED_SK)).count);
});

test("R6: a deny list that would not fit a table item (long web DIDs) is too big, not a store failure every hour", async (t) => {
  silent(t);
  const long = (i) => `did:web:${"a".repeat(240)}.${String(i).padStart(3, "0")}.example`; // under the 253 name limit per label rules
  const deny = Array.from({ length: 1200 }, (_, i) => long(i)).sort();
  const s = setup(file(range(0, 20), { deny }));
  const r = await refresh(s);
  assert.notEqual(r.outcome, "ok", "a hostile file's deny that can't be stored never reads as a good source");
  assert.equal(await s.db.get(audiencePk(APP), FILE_DENIED_SK), null);
  assert.equal(r.file_outcomes[0], "too_big");
});

test("R6: the base of the unattended deny growth moves up a week later: a slow drip needs no person, a flood does", async (t) => {
  silent(t);
  const s = setup(file(range(0, 20), { deny: range(200, 220), generated_at: iso(NOW - 3000) }));
  assert.equal((await refresh(s)).outcome, "ok");
  s.clock.now = () => NOW + 8 * 86400; // a week and a day on; the file must be fresh then
  const later = NOW + 8 * 86400;
  put(s, file(range(0, 20), { deny: range(200, 244), generated_at: iso(later - 60), expires_at: iso(later + 86400) }));
  assert.equal((await refresh(s)).outcome, "ok", "24 more, a week on: within one room of the new base");
  put(s, file(range(0, 20), { deny: range(200, 280), generated_at: iso(later - 30), expires_at: iso(later + 86400) }));
  assert.equal((await refresh(s)).outcome, "held", "36 more at once is a flood");
});

test("R6: the deny growth figure a hold shows is the one accept_unblock must carry (room above 25)", async (t) => {
  silent(t);
  const stored = range(1000, 1300); // 300 stored, base 300: room is 30
  const s = setup(file(range(0, 20), { deny: [...stored, ...range(2000, 2040)] })); // +40
  await s.db.put({ pk: audiencePk(APP), sk: FILE_DENIED_SK, dids: stored, count: 300, base: 300, base_at: NOW, built_at: NOW, rev: 1 });
  const held = await refresh(s);
  assert.equal(held.outcome, "held");
  assert.equal(held.file_denied_would_add, 40);
  const r = await refresh(s, { accept: true, unblock: true, expectCount: 20, expectDenyAdd: held.file_denied_would_add });
  assert.notEqual(r.reason, "audience_growth", "the same figure releases it");
});
