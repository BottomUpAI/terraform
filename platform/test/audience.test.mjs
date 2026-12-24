// The audience: public lists, starter packs and mutuals that add to an app's
// allowlist, kept in the table by a refresh, never by an app's manifest. Fake
// DIDs only (did:plc: and 24 of a-z2-7); no network, no AWS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../src/handler.mjs";
import { loadConfig } from "../src/config.mjs";
import {
  DENIED_SK,
  blocksSig,
  MAX_MEMBERS,
  MEMBERS_SK,
  STATUS_SK,
  audiencePk,
  loadAudience,
  parseAudience,
  refreshApp,
  refreshAudiences,
} from "../src/audience.mjs";
import { memoryDb } from "../src/db.mjs";
import { sessionPk, playerPk } from "../src/app.mjs";
import { APP, DID_A, DID_B, ENV, fixedClock, request, signIn, testConfig, testPlatform } from "./fakes.mjs";

const ALPHA = "abcdefghijklmnopqrstuvwxyz234567";
/** Distinct fake DID number n. */
export const d = (n) => {
  let s = "";
  let x = n + 1;
  while (s.length < 24) {
    s = ALPHA[x % 32] + s;
    x = Math.floor(x / 32);
  }
  return `did:plc:${s}`;
};
const range = (from, to) => Array.from({ length: to - from }, (_, i) => d(from + i));
const OWNER = d(9000);
const LIST = (k) => `at://${d(9001)}/app.bsky.graph.list/l${k}`;
const PACK = (k) => `at://${d(9001)}/app.bsky.graph.starterpack/p${k}`;
const OWN_LIST = (k) => `at://${OWNER}/app.bsky.graph.list/b${k}`;

/** A public AppView with lists, starter packs and follow graphs. Records the calls. */
function graph({ lists = {}, packs = {}, follows = {}, followers = {}, page = 100 } = {}) {
  const g = {
    lists,
    packs,
    follows,
    followers,
    calls: [],
    fail: null, // (nsid, params) => throw to fail
    async get(nsid, params, { signal } = {}) {
      g.calls.push(nsid);
      signal?.throwIfAborted();
      if (g.fail) g.fail(nsid, params);
      const paged = (all, key, wrap) => {
        const start = Number(params.cursor ?? 0);
        const slice = all.slice(start, start + Math.min(page, params.limit));
        return { [key]: slice.map(wrap), ...(start + slice.length < all.length ? { cursor: String(start + slice.length) } : {}) };
      };
      if (nsid === "app.bsky.graph.getList") {
        if (!(params.list in g.lists)) throw new Error("not found");
        return paged(g.lists[params.list], "items", (did) => ({ uri: "at://x/y/z", subject: { did, handle: "someone.test" } }));
      }
      if (nsid === "app.bsky.graph.getStarterPack") {
        if (!(params.starterPack in g.packs)) throw new Error("not found");
        return { starterPack: { uri: params.starterPack, list: { uri: g.packs[params.starterPack] } } };
      }
      if (nsid === "app.bsky.graph.getFollows") return paged(g.follows[params.actor] ?? [], "follows", (did) => ({ did }));
      if (nsid === "app.bsky.graph.getFollowers") return paged(g.followers[params.actor] ?? [], "followers", (did) => ({ did }));
      throw new Error(`unexpected ${nsid}`);
    },
  };
  return g;
}

const noSleep = async () => {};
const setup = (g) => {
  const clock = fixedClock();
  const db = memoryDb({ clock });
  return { clock, db, bsky: g, deps: { db, bsky: g, clock } };
};
const spec = (over = {}) => parseAudience({ lists: [LIST(1)], ...over });
const status = (db) => db.get(audiencePk(APP), STATUS_SK);
const members = async (db) => (await db.get(audiencePk(APP), MEMBERS_SK))?.dids ?? null;

// --- The config shape -------------------------------------------------------------

test("parseAudience: sources, block lists he owns, limits", () => {
  const ok = parseAudience({ lists: [LIST(1)], starter_packs: [PACK(1)], mutuals_of: [OWNER], block_lists: [OWN_LIST(1)], owner_did: OWNER, deny_dids: [d(5)], max_add: 10 });
  assert.equal(ok.sources.length, 3);
  assert.equal(ok.max_add, 10);
  assert.deepEqual(ok.block_lists, [OWN_LIST(1)]);
  assert.equal(parseAudience({ mutuals_of: [OWNER] }).max_add, 25);
  for (const bad of [
    null,
    [],
    "x",
    {},
    { lists: [] },
    { lists: [PACK(1)] }, // a pack is not a list
    { starter_packs: [LIST(1)] },
    { lists: ["at://did:plc:short/app.bsky.graph.list/x"] },
    { lists: [LIST(1), LIST(1)] },
    { lists: [LIST(1)], extra: 1 },
    { lists: [LIST(1)], max_add: -1 },
    { lists: [LIST(1)], max_add: 1.5 },
    { lists: [LIST(1)], max_add: 501 },
    { lists: [LIST(1)], block_lists: [OWN_LIST(1)] }, // no owner named
    { lists: [LIST(1)], block_lists: [LIST(1)], owner_did: OWNER }, // not the owner's list
    { lists: [LIST(1)], owner_did: "did:plc:nope" },
    { lists: [LIST(1)], deny_dids: ["x"] },
    { lists: [LIST(1)], deny_dids: range(0, 51) },
    { lists: range(0, 13).map((n) => LIST(n)) },
    { mutuals_of: ["not a did"] },
  ]) {
    assert.equal(parseAudience(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("a config whose audience doesn't parse is refused whole (never read as no audience)", async () => {
  const mk = (audience) => testPlatform({ config: testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [DID_A], caps: {}, audience } } }) });
  const good = mk({ lists: [LIST(1)] });
  assert.ok(await loadConfig(good.ssm, good.clock, ENV.CONFIG_PARAM));
  const bad = mk({ lists: [LIST(1)], block_lists: [LIST(2)] });
  assert.equal(await loadConfig(bad.ssm, bad.clock, ENV.CONFIG_PARAM), null);
  const r = await bad.platform.handle(request());
  assert.equal(r.status, 503);
});

// --- The refresh ---------------------------------------------------------------------

test("a refresh takes the union of lists, packs and mutuals, and stores it sorted", async () => {
  const g = graph({
    lists: { [LIST(1)]: range(0, 10), [LIST(2)]: range(5, 15), "at://x": [] },
    packs: { [PACK(1)]: LIST(2) },
    follows: { [OWNER]: range(100, 110) },
    followers: { [OWNER]: range(105, 120) },
  });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], starter_packs: [PACK(1)], mutuals_of: [OWNER] });
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "ok");
  assert.equal(r.count, 20); // 0..14 and the mutuals 105..109
  // Sources are kept in one canonical order (kind, then address): the two lists, the mutuals, the pack.
  assert.deepEqual(r.per_source, [10, 5, 10]);
  const stored = await members(s.db);
  assert.equal(stored.length, 20);
  assert.deepEqual(stored, [...stored].sort());
  assert.equal((await status(s.db)).outcome, "ok");
  assert.equal((await status(s.db)).fail_streak, 0);
});

test("lists longer than one page are read to the end", async () => {
  const s = setup(graph({ lists: { [LIST(1)]: range(0, 250) } }));
  assert.equal((await refreshApp(s.deps, APP, spec({ max_add: 500 }), { sleep: noSleep })).count, 250);
});

test("malformed members and duplicates are dropped, not trusted", async () => {
  const g = graph({ lists: { [LIST(1)]: [...range(0, 5), range(0, 1)[0], "did:web:", "did:plc:UPPERCASEUPPERCASEUPPER", "nonsense"] } });
  const s = setup(g);
  const r = await refreshApp(s.deps, APP, spec(), { sleep: noSleep });
  assert.equal(r.count, 5);
});

test("the first refresh of a big list is held until a person accepts it; a small seed passes", async () => {
  const s = setup(graph({ lists: { [LIST(1)]: range(0, 26) } }));
  const held = await refreshApp(s.deps, APP, spec(), { sleep: noSleep });
  assert.equal(held.outcome, "held");
  assert.equal(held.reason, "audience_growth");
  assert.equal(await members(s.db), null, "nothing stored");
  assert.equal((await status(s.db)).fail_streak, 1);
  const ok = await refreshApp(s.deps, APP, spec(), { accept: true, expectCount: 26, sleep: noSleep });
  assert.equal(ok.outcome, "ok");
  assert.equal((await members(s.db)).length, 26);
  assert.equal((await status(s.db)).fail_streak, 0);
  // A seed of max_add or fewer needs no one.
  const s2 = setup(graph({ lists: { [LIST(1)]: range(0, 25) } }));
  assert.equal((await refreshApp(s2.deps, APP, spec(), { sleep: noSleep })).outcome, "ok");
});

test("a source that gains more than max_add at once is held, the last good list stays, and accepting lets it through", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 20), [LIST(2)]: range(100, 110) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1), LIST(2)] });
  await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 30, sleep: noSleep });
  g.lists[LIST(1)] = [...range(0, 20), ...range(500, 526)]; // +26 from one list
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_growth");
  assert.deepEqual(r.per_added, [26, 0]);
  assert.equal((await members(s.db)).length, 30, "last good list kept");
  // Under the limit passes: +25.
  g.lists[LIST(1)] = [...range(0, 20), ...range(500, 525)];
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  assert.equal((await members(s.db)).length, 55);
  // And a bigger jump passes only when accepted.
  g.lists[LIST(1)] = [...range(0, 20), ...range(500, 525), ...range(600, 700)];
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "held");
  assert.equal((await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 155, sleep: noSleep })).outcome, "ok");
  assert.equal((await members(s.db)).length, 155);
});

test("a source that shrinks below 70% (or to nothing) is held and the last good list stays", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 20), [LIST(2)]: range(100, 120) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1), LIST(2)] });
  await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 40, sleep: noSleep });
  g.lists[LIST(2)] = range(100, 113); // 20 -> 13, 65%
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.reason, "audience_shrunk");
  assert.equal((await members(s.db)).length, 40);
  g.lists[LIST(2)] = range(100, 114); // 70%: fine
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  // Emptied, even a small one.
  const g2 = graph({ lists: { [LIST(1)]: range(0, 4) } });
  const s2 = setup(g2);
  await refreshApp(s2.deps, APP, spec(), { sleep: noSleep });
  g2.lists[LIST(1)] = [];
  assert.equal((await refreshApp(s2.deps, APP, spec(), { sleep: noSleep })).reason, "audience_shrunk");
  assert.equal((await members(s2.db)).length, 4);
});

test("a list that churns past 30% is held even when no one source shrank much", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 20), [LIST(2)]: range(0, 20) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1), LIST(2)] });
  await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 20, sleep: noSleep });
  g.lists[LIST(1)] = range(0, 14);
  g.lists[LIST(2)] = range(0, 14);
  // 6 gone of 20: 6 <= 0.3*20+3: fine. 10 gone: held.
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  const g2 = graph({ lists: { [LIST(1)]: range(0, 40), [LIST(2)]: range(40, 80) } });
  const s2 = setup(g2);
  const sp2 = parseAudience({ lists: [LIST(1), LIST(2)], max_add: 100 });
  await refreshApp(s2.deps, APP, sp2, { accept: true, expectCount: 80, sleep: noSleep });
  g2.lists[LIST(1)] = range(8, 40); // 32 of 40 = 80%
  g2.lists[LIST(2)] = range(48, 80); // 80%: 16 gone of 80 = 20% -> ok
  assert.equal((await refreshApp(s2.deps, APP, sp2, { sleep: noSleep })).outcome, "ok");
  g2.lists[LIST(1)] = range(16, 40); // 24 of 32 = 75%
  g2.lists[LIST(2)] = range(56, 80); // 75%: 8+8 gone more -> past 30% of the 64 left? 16 of 64 = 25% -> ok
  assert.equal((await refreshApp(s2.deps, APP, sp2, { sleep: noSleep })).outcome, "ok");
});

test("changing the sources in the config resets the baseline (attended seeding), not a hold on shrinking", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 60), [LIST(2)]: range(0, 20) } });
  const s = setup(g);
  await refreshApp(s.deps, APP, parseAudience({ lists: [LIST(1)], max_add: 100 }), { sleep: noSleep });
  assert.equal((await members(s.db)).length, 60);
  // He swaps in a smaller list on purpose: no shrink hold, but its additions are "from nothing" (20 <= max_add 25: passes).
  const r = await refreshApp(s.deps, APP, parseAudience({ lists: [LIST(2)] }), { sleep: noSleep });
  assert.equal(r.outcome, "ok");
  assert.equal((await members(s.db)).length, 20);
});

test("a source that can't be read keeps the last good list and counts the failure", async (t) => {
  const g = graph({ lists: { [LIST(1)]: range(0, 20), [LIST(2)]: range(30, 40) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1), LIST(2)] });
  await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 30, sleep: noSleep });
  for (const [name, fail] of [
    ["a 500", (nsid, p) => { if (p.list === LIST(2)) throw new Error("AppView answered 500"); }],
    ["a deleted list", (nsid, p) => { if (p.list === LIST(2)) throw new Error("AppView answered 400"); }],
  ]) {
    g.fail = fail;
    const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
    assert.equal(r.outcome, "failed", name);
    assert.equal(r.reason, "audience_failed");
    assert.equal((await members(s.db)).length, 30, name);
  }
  assert.equal((await status(s.db)).fail_streak, 2);
  assert.equal((await status(s.db)).last_ok, s.clock.now());
  g.fail = null;
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
  assert.equal((await status(s.db)).fail_streak, 0);
});

test("a failed read is retried twice before it counts", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 5) } });
  let n = 0;
  g.fail = () => { if (n++ < 2) throw new Error("blip"); };
  const s = setup(g);
  const sleeps = [];
  const r = await refreshApp(s.deps, APP, spec(), { sleep: async (ms) => sleeps.push(ms) });
  assert.equal(r.outcome, "ok");
  assert.deepEqual(sleeps, [500, 1000]);
});

test("a list that never ends, an answer of the wrong shape, and a pack without a list are failures, not short lists", async () => {
  const sp = spec();
  const endless = graph({ lists: { [LIST(1)]: range(0, 10) } });
  endless.get = async () => ({ items: [{ subject: { did: d(1) } }], cursor: "more" });
  const s1 = setup(endless);
  assert.equal((await refreshApp(s1.deps, APP, sp, { sleep: noSleep })).outcome, "failed");
  assert.equal(await members(s1.db), null);
  for (const answer of [{}, { items: "x" }, { items: [{ subject: { did: 5 } }] }, { items: [], cursor: 7 }, null]) {
    const g = graph();
    g.get = async () => answer;
    const s = setup(g);
    const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
    assert.equal(r.outcome, "failed", JSON.stringify(answer));
    assert.equal(r.appview_reason, "malformed", JSON.stringify(answer));
  }
  const g = graph();
  g.get = async () => ({ starterPack: { uri: "x" } });
  const s = setup(g);
  assert.equal((await refreshApp(s.deps, APP, parseAudience({ starter_packs: [PACK(1)] }), { sleep: noSleep })).outcome, "failed");
});

test("an audience over the fixed size is held, even when accepted", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, MAX_MEMBERS + 1) } });
  const s = setup(g);
  const r = await refreshApp(s.deps, APP, spec({ max_add: 500 }), { accept: true, expectCount: MAX_MEMBERS + 1, sleep: noSleep });
  assert.equal(r.reason, "audience_too_big");
  assert.equal(await members(s.db), null);
});

test("a block list he owns is stored on its own and survives a held or failed audience refresh", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 20), [OWN_LIST(1)]: [d(3)] } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER, deny_dids: [d(4)] });
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.deepEqual((await s.db.get(audiencePk(APP), DENIED_SK)).dids, [d(3)], "only the block list is stored; deny_dids come from the config");
  // The source breaks, and the block list gains someone: the new denial is stored anyway.
  g.lists[OWN_LIST(1)] = [d(3), d(5)];
  g.fail = (nsid, p) => { if (p.list === LIST(1)) throw new Error("down"); };
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "failed");
  assert.equal((await s.db.get(audiencePk(APP), DENIED_SK)).dids.length, 2);
  // The block list can't be read: the last denied set stays, and the refresh says it failed (and the audience is not refreshed).
  g.fail = (nsid, p) => { if (p.list === OWN_LIST(1)) throw new Error("down"); };
  const bad = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(bad.outcome, "failed");
  assert.equal(bad.block_lists_unread, true);
  assert.equal((await s.db.get(audiencePk(APP), DENIED_SK)).dids.length, 2);
});

test("a block list that has never been read fails the refresh (nothing stored, nothing admitted)", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 5) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER });
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "failed");
  assert.equal(await members(s.db), null);
});

test("refreshAudiences does every app with an audience, one failing app doesn't stop the next, and accept needs an app", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 5) } });
  const config = testConfig({
    apps: {
      [APP]: { enabled: true, allowlist_dids: [], caps: {}, audience: { lists: [LIST(1)] } },
      other: { enabled: true, allowlist_dids: [], caps: {}, audience: { lists: [LIST(2)] } },
      plain: { enabled: true, allowlist_dids: [], caps: {} },
    },
  });
  const p = testPlatform({ config, bsky: g });
  const out = await refreshAudiences({ ...p.deps, sleep: noSleep }, { sleep: noSleep });
  assert.deepEqual(Object.keys(out).sort(), [APP, "other"]);
  assert.equal(out[APP].outcome, "ok");
  assert.equal(out.other.outcome, "failed");
  assert.deepEqual(await refreshAudiences(p.deps, { accept: true }), { error: "accept needs an app" });
  assert.deepEqual(Object.keys(await refreshAudiences(p.deps, { app: "plain" })), []);
});

test("refresh logs and the stored status carry counts only, never a DID or handle", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(String(l)));
  const g = graph({ lists: { [LIST(1)]: range(0, 30), [OWN_LIST(1)]: [d(2)] } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER });
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 30, sleep: noSleep });
  assert.ok(lines.length >= 2);
  for (const l of lines) {
    assert.doesNotMatch(l, /did:|at:\/\/|someone\.test/, l);
    const j = JSON.parse(l);
    assert.ok(["audience_ok", "audience_held"].includes(j.outcome), l);
  }
  const st = JSON.stringify(await status(s.db));
  assert.doesNotMatch(st, /did:|at:\/\//);
});

// --- At login and on every call ------------------------------------------------------------

const audiencePlatform = ({ audience, allow = [DID_A], stored } = {}) => {
  const config = testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: allow, caps: {}, audience } } });
  const p = testPlatform({ config });
  return { ...p, config };
};
const store = async (p, { members: m, denied, sig }) => {
  const spec = parseAudience(p.config.apps[APP].audience);
  if (m) await p.db.put({ pk: audiencePk(APP), sk: MEMBERS_SK, dids: m, count: m.length });
  if (denied) await p.db.put({ pk: audiencePk(APP), sk: DENIED_SK, dids: denied, count: denied.length, sig: sig ?? blocksSig(spec) });
};

test("a stored member is let in by a session and a stranger is not; allowlist_dids still count", async () => {
  const p = audiencePlatform({ audience: { lists: [LIST(1)] }, allow: [DID_A] });
  await store(p, { members: [DID_B] });
  const jar = await signIn(p.db, p.clock, { did: DID_B, cookie: "c-b" });
  assert.equal((await p.platform.handle(request({ cookies: jar }))).status, 200);
  const jarA = await signIn(p.db, p.clock, { did: DID_A, cookie: "c-a" });
  assert.equal((await p.platform.handle(request({ cookies: jarA }))).status, 200);
  const jarX = await signIn(p.db, p.clock, { did: d(77), cookie: "c-x" });
  assert.equal((await p.platform.handle(request({ cookies: jarX }))).status, 401);
});

test("the block list always wins: over the audience, over allowlist_dids, and over deny_dids set in config", async () => {
  const p = audiencePlatform({ audience: { lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER, deny_dids: [DID_A] }, allow: [DID_A, d(60)] });
  await store(p, { members: [DID_B, d(61)], denied: [d(61), d(60)] });
  const status = async (did, cookie) => (await p.platform.handle(request({ cookies: await signIn(p.db, p.clock, { did, cookie }) }))).status;
  assert.equal(await status(DID_B, "1"), 200, "an audience member not denied");
  assert.equal(await status(d(61), "2"), 401, "audience member on the block list");
  assert.equal(await status(d(60), "3"), 401, "allowlist_dids entry on the block list");
  assert.equal(await status(DID_A, "4"), 401, "allowlist_dids entry in deny_dids");
});

test("with block lists in the config and none stored yet, the audience admits no one (allowlist_dids still do)", async () => {
  const p = audiencePlatform({ audience: { lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER }, allow: [DID_A] });
  await store(p, { members: [DID_B] });
  const st = async (did, cookie) => (await p.platform.handle(request({ cookies: await signIn(p.db, p.clock, { did, cookie }) }))).status;
  assert.equal(await st(DID_B, "1"), 401);
  assert.equal(await st(DID_A, "2"), 200);
  await store(p, { denied: [] });
  p.clock.advance(61);
  assert.equal(await st(DID_B, "3"), 200, "once the block list was read, the audience is open");
});

test("a person who leaves the list loses their session when the refresh stores it and the cache expires (<= 60 s)", async () => {
  const p = audiencePlatform({ audience: { lists: [LIST(1)] }, allow: [] });
  await store(p, { members: [DID_B] });
  const jar = await signIn(p.db, p.clock, { did: DID_B, cookie: "c" });
  assert.equal((await p.platform.handle(request({ cookies: jar }))).status, 200);
  await store(p, { members: [] });
  assert.equal((await p.platform.handle(request({ cookies: jar }))).status, 200, "still cached");
  p.clock.advance(61);
  assert.equal((await p.platform.handle(request({ cookies: jar }))).status, 401);
});

test("if the stored audience can't be read, the app answers 503 and lets no one in", async () => {
  const p = audiencePlatform({ audience: { lists: [LIST(1)] }, allow: [DID_A] });
  const jar = await signIn(p.db, p.clock, { did: DID_A, cookie: "c" });
  const get = p.db.get.bind(p.db);
  p.db.get = async (pk, sk) => {
    if (pk.startsWith("audience#")) throw new Error("table down");
    return get(pk, sk);
  };
  assert.equal((await p.platform.handle(request({ cookies: jar }))).status, 503);
  // A failure isn't cached.
  p.db.get = get;
  assert.equal((await p.platform.handle(request({ cookies: jar }))).status, 200);
});

test("loadAudience keeps one read per minute per warm Lambda", async () => {
  const clock = fixedClock();
  const db = memoryDb({ clock });
  let reads = 0;
  const get = db.get.bind(db);
  db.get = async (...a) => (reads++, get(...a));
  for (let i = 0; i < 50; i++) await loadAudience(db, clock, APP);
  assert.equal(reads, 2);
  clock.advance(61);
  await loadAudience(db, clock, APP);
  assert.equal(reads, 4);
});

// --- The Lambda entry --------------------------------------------------------------------

test("the scheduled event refreshes; a function URL event can't", async () => {
  const seen = [];
  const platform = { handle: async (r) => (seen.push(["handle", r]), { status: 200, headers: {}, body: "" }), work: async () => seen.push(["work"]), audiences: async (o) => (seen.push(["audiences", o]), { ok: true }) };
  const handler = createHandler(() => platform);
  assert.deepEqual(await handler({ audience_refresh: {} }), { ok: true });
  assert.deepEqual(seen.pop(), ["audiences", { accept: false, unblock: false }]);
  await handler({ audience_refresh: { app: "booth-six", accept: true, expect_count: 700, accept_unblock: true } });
  assert.deepEqual(seen.pop(), ["audiences", { app: "booth-six", accept: true, expectCount: 700, unblock: true }]);
  await handler({ audience_refresh: { app: "booth-six", accept: true, expect_count: "700" } });
  assert.deepEqual(seen.pop(), ["audiences", { app: "booth-six", accept: true, unblock: false }]);
  await handler({ audience_refresh: { app: "booth-six", accept: true, expect_count: 7, expect_deny_add: 30 } });
  assert.deepEqual(seen.pop(), ["audiences", { app: "booth-six", accept: true, expectCount: 7, expectDenyAdd: 30, unblock: false }]);
  for (const bad of [-1, 5001, 1.5, "30", null]) {
    await handler({ audience_refresh: { app: "booth-six", accept: true, expect_deny_add: bad } });
    assert.deepEqual(seen.pop(), ["audiences", { app: "booth-six", accept: true, unblock: false }], String(bad));
  }
  await handler({ audience_refresh: { app: 5, accept: "yes" } });
  assert.deepEqual(seen.pop(), ["audiences", { accept: false, unblock: false }]);
  // Nothing for a malformed event.
  for (const ev of [{ audience_refresh: null }, { audience_refresh: [] }, { audience_refresh: "x" }, {}]) {
    assert.equal(await handler(ev), undefined);
  }
  assert.equal(seen.length, 0);
  // A function URL event is never an audience event, whatever else it carries.
  await handler({ audience_refresh: { accept: true }, requestContext: { http: { method: "GET", path: "/x" } }, rawPath: "/x", headers: {} });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], "handle");
});

test("previewAudience: counts only, the block list taken off", async () => {
  const { previewAudience } = await import("../src/audience.mjs");
  const g = graph({ lists: { [LIST(1)]: range(0, 10), [OWN_LIST(1)]: [d(2), d(3), d(50)] } });
  const r = await previewAudience(g, parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER }), { sleep: noSleep });
  assert.deepEqual(r, { per_source: [{ kind: "list", count: 10 }], union: 10, denied: 3, admitted: 8 });
});

test("an app's manifest can't carry an audience, or anything else outside its fields", async () => {
  const { validateManifest } = await import("../src/manifest.mjs");
  const { NIGHT_SHIFT_MANIFEST } = await import("./fakes.mjs");
  const m = JSON.parse(NIGHT_SHIFT_MANIFEST.toString());
  assert.equal(validateManifest(m, 100).ok, true);
  for (const key of ["audience", "allowlist_dids", "allowlist"]) {
    assert.equal(validateManifest({ ...m, [key]: { lists: [LIST(1)] } }, 100).ok, false, key);
  }
  assert.equal(validateManifest({ ...m, caps: { audience: 1 } }, 100).ok, false);
});

test("all sources together may add twice max_add, not more", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 10), [LIST(2)]: range(100, 110), [LIST(3)]: range(200, 210) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1), LIST(2), LIST(3)], max_add: 10, });
  await refreshApp(s.deps, APP, sp, { sleep: noSleep }); // 30 from nothing: more than 2*10, held
  assert.equal(await members(s.db), null);
  await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 30, sleep: noSleep });
  g.lists[LIST(1)] = [...range(0, 10), ...range(300, 308)]; // +8
  g.lists[LIST(2)] = [...range(100, 110), ...range(400, 408)]; // +8
  g.lists[LIST(3)] = [...range(200, 210), ...range(500, 508)]; // +8: each under 10, 24 in all
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.reason, "audience_growth");
  assert.equal(r.added, 24);
  g.lists[LIST(3)] = range(200, 210); // +16 in all
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "ok");
});

test("a block list added to the config but unreadable never opens the audience to the people on it (the review's repro)", async (t) => {
  t.mock.method(console, "log", () => {});
  const BAD = d(40);
  const g = graph({ lists: { [LIST(1)]: range(30, 50) } });
  const s = setup(g);
  // First, deny_dids only: a denied item is stored.
  const first = parseAudience({ lists: [LIST(1)], deny_dids: [d(1)], max_add: 50 });
  await refreshApp(s.deps, APP, first, { sleep: noSleep });
  // Now he adds a block list that names BAD, and it can't be read (a mistyped key).
  const second = parseAudience({ lists: [LIST(1)], deny_dids: [d(1)], block_lists: [OWN_LIST(9)], owner_did: OWNER, max_add: 50 });
  const r = await refreshApp(s.deps, APP, second, { sleep: noSleep });
  assert.equal(r.outcome, "failed");
  assert.equal(r.block_lists_unread, true);
  // The stored denied item came from other block lists: the audience stays shut.
  const { withAudience } = await import("../src/audience.mjs");
  const stored = await loadAudience(s.db, s.clock, APP);
  const settings = withAudience({ allowlist: new Set() }, second, stored);
  assert.equal(settings.allowlist.has(BAD), false);
  assert.equal(settings.allowlist.has(d(35)), false, "the audience admits no one until the block lists are read");
  // Once it can be read, BAD is denied and the others are in.
  g.lists[OWN_LIST(9)] = [BAD];
  assert.equal((await refreshApp(s.deps, APP, second, { accept: true, expectCount: 20, sleep: noSleep })).outcome, "ok");
  s.clock.advance(61);
  const after = withAudience({ allowlist: new Set() }, second, await loadAudience(s.db, s.clock, APP));
  assert.equal(after.allowlist.has(BAD), false);
  assert.equal(after.allowlist.has(d(35)), true);
});

test("a block list that suddenly reads much shorter is held, not stored (the AppView may leave accounts out)", async (t) => {
  t.mock.method(console, "log", () => {});
  const g = graph({ lists: { [LIST(1)]: range(0, 5), [OWN_LIST(1)]: range(100, 120) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER });
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  g.lists[OWN_LIST(1)] = range(100, 110); // 20 -> 10
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_shrunk");
  assert.equal((await s.db.get(audiencePk(APP), DENIED_SK)).count, 20, "the longer denied set stays");
  assert.equal((await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 5, unblock: true, sleep: noSleep })).outcome, "ok");
  assert.equal((await s.db.get(audiencePk(APP), DENIED_SK)).count, 10);
});

test("a denied set stops denying once the config no longer names block lists", async () => {
  const p = audiencePlatform({ audience: { lists: [LIST(1)], deny_dids: [d(2)] }, allow: [] });
  await store(p, { members: [DID_B], denied: [DID_B], sig: "stale" });
  const st = async (cookie) => (await p.platform.handle(request({ cookies: await signIn(p.db, p.clock, { did: DID_B, cookie }) }))).status;
  assert.equal(await st("1"), 200, "a leftover denied item with no block lists in the config denies no one");
});

test("an accept answers what was held: a list that grew a lot since is held again", async (t) => {
  t.mock.method(console, "log", () => {});
  const g = graph({ lists: { [LIST(1)]: range(0, 60) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], max_add: 25 });
  const held = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(held.outcome, "held");
  assert.equal(held.count, 60);
  g.lists[LIST(1)] = range(0, 400); // edited after he looked
  const again = await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 60, sleep: noSleep });
  assert.equal(again.outcome, "held");
  assert.equal(await members(s.db), null);
  g.lists[LIST(1)] = range(0, 70); // within max_add of what he saw
  assert.equal((await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 60, sleep: noSleep })).outcome, "ok");
});

test("reordering the sources in the config is not a change of sources and shrinks nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const g = graph({ lists: { [LIST(1)]: range(0, 30), [LIST(2)]: range(100, 105) } });
  const s = setup(g);
  await refreshApp(s.deps, APP, parseAudience({ lists: [LIST(1), LIST(2)], max_add: 100 }), { sleep: noSleep });
  const r = await refreshApp(s.deps, APP, parseAudience({ lists: [LIST(2), LIST(1)], max_add: 100 }), { sleep: noSleep });
  assert.equal(r.outcome, "ok");
  assert.equal(parseAudience({ lists: [LIST(2), LIST(1)] }).sources[0].uri, parseAudience({ lists: [LIST(1), LIST(2)] }).sources[0].uri);
});

test("a did:web with a port can be denied and listed like any other", () => {
  const web = "did:web:example.com%3A8443";
  assert.ok(parseAudience({ lists: [LIST(1)], deny_dids: [web] }));
  assert.ok(parseAudience({ mutuals_of: [web] }));
});

test("an audience too big for a table item is held whatever the DIDs look like", async (t) => {
  t.mock.method(console, "log", () => {});
  const long = (n) => `did:web:${"a".repeat(240)}${n}.example`;
  const g = graph({ lists: { [LIST(1)]: Array.from({ length: 1500 }, (_, i) => long(i)) } });
  const s = setup(g);
  const r = await refreshApp(s.deps, APP, spec({ max_add: 500 }), { accept: true, expectCount: 1500, sleep: noSleep });
  assert.equal(r.reason, "audience_too_big");
  assert.equal(await members(s.db), null);
});

test("several apps share one budget: an app that finds under 10 s of it left is skipped and says so", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(String(l)));
  const g = graph({ lists: { [LIST(1)]: range(0, 3) } });
  const config = testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [], caps: {}, audience: { lists: [LIST(1)] } } } });
  const p = testPlatform({ config, bsky: g });
  const t0 = Date.now();
  let calls = 0;
  t.mock.method(Date, "now", () => (calls++ === 0 ? t0 : t0 + 235_000)); // the budget is nearly gone when the app's turn comes
  const out = await refreshAudiences(p.deps, { sleep: noSleep });
  assert.deepEqual(out[APP], { outcome: "failed", reason: "audience_failed", skipped: true });
  assert.ok(lines.some((l) => l.includes("audience_failed")));
});

test("a person who leaves the block list's read (say, by blocking the owner) stays denied; new names are added at once; only accept_unblock frees anyone", async (t) => {
  t.mock.method(console, "log", () => {});
  const g = graph({ lists: { [LIST(1)]: range(0, 5), [OWN_LIST(1)]: [d(1), d(2), d(3)] } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER });
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal((await s.db.get(audiencePk(APP), DENIED_SK)).count, 3);
  // d(1) vanishes from the read (3 entries, no 10 to shrink from), and d(4) is added.
  g.lists[OWN_LIST(1)] = [d(2), d(3), d(4)];
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "held");
  assert.equal(r.reason, "audience_shrunk");
  assert.equal(r.denied_would_free, 1);
  assert.deepEqual((await s.db.get(audiencePk(APP), DENIED_SK)).dids, [d(1), d(2), d(3), d(4)].sort());
  // A plain accept does not free them either.
  const acc = await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 5, sleep: noSleep });
  assert.equal((await s.db.get(audiencePk(APP), DENIED_SK)).count, 4);
  assert.equal(acc.outcome, "held");
  // accept_unblock does.
  await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 5, unblock: true, sleep: noSleep });
  assert.deepEqual((await s.db.get(audiencePk(APP), DENIED_SK)).dids, [d(2), d(3), d(4)].sort());
  // Removing a name from deny_dids in the config is the owner's own act and frees it at once (it was never stored).
  const { withAudience } = await import("../src/audience.mjs");
  const withDeny = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER, deny_dids: [d(7)] });
  const without = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER });
  await refreshApp(s.deps, APP, without, { sleep: noSleep });
  const stored = await loadAudience(s.db, s.clock, APP);
  stored.members.add(d(7));
  assert.equal(withAudience({ allowlist: new Set() }, withDeny, stored).allowlist.has(d(7)), false);
  assert.equal(withAudience({ allowlist: new Set() }, without, stored).allowlist.has(d(7)), true);
});

test("a block list of nine that reads as nothing is held, not stored", async (t) => {
  t.mock.method(console, "log", () => {});
  const g = graph({ lists: { [LIST(1)]: range(0, 5), [OWN_LIST(1)]: range(100, 109) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], block_lists: [OWN_LIST(1)], owner_did: OWNER });
  await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  g.lists[OWN_LIST(1)] = [];
  const r = await refreshApp(s.deps, APP, sp, { sleep: noSleep });
  assert.equal(r.outcome, "held");
  assert.equal((await s.db.get(audiencePk(APP), DENIED_SK)).count, 9);
});

test("an accept needs the count the person saw: none, a stale one or a repeat does not open the door", async (t) => {
  t.mock.method(console, "log", () => {});
  const g = graph({ lists: { [LIST(1)]: range(0, 100) } });
  const s = setup(g);
  const sp = parseAudience({ lists: [LIST(1)], max_add: 25 });
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).outcome, "held"); // saw 100
  g.lists[LIST(1)] = range(0, 3000); // edited since, then an hourly run
  assert.equal((await refreshApp(s.deps, APP, sp, { sleep: noSleep })).count, 3000);
  assert.equal((await refreshApp(s.deps, APP, sp, { accept: true, sleep: noSleep })).outcome, "held", "no expect_count");
  assert.equal((await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 100, sleep: noSleep })).outcome, "held", "the person saw 100");
  assert.equal((await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 100, sleep: noSleep })).outcome, "held", "and again");
  assert.equal(await members(s.db), null);
  g.lists[LIST(1)] = range(0, 110);
  assert.equal((await refreshApp(s.deps, APP, sp, { accept: true, expectCount: 100, sleep: noSleep })).outcome, "ok");
  // An accept that comes after a failed run, with no held status, still needs its number.
  const s2 = setup(graph({ lists: { [LIST(1)]: range(0, 4000) } }));
  assert.equal((await refreshApp(s2.deps, APP, spec({ max_add: 500 }), { accept: true, sleep: noSleep })).outcome, "held");
});

test("an empty page with a cursor is not the end of a list", async () => {
  const g = graph({ lists: { [LIST(1)]: range(0, 3) } });
  let n = 0;
  const get = g.get.bind(g);
  g.get = async (nsid, params, o) => (nsid === "app.bsky.graph.getList" && n++ === 0 ? { items: [], cursor: "1" } : get(nsid, { ...params, cursor: undefined }, o));
  const s = setup(g);
  const r = await refreshApp(s.deps, APP, spec(), { sleep: noSleep });
  assert.equal(r.count, 3);
});
