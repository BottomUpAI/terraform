// Moots and posts: the exclusions, the per-app refs, the 24 h cache, and the
// clean-up at login. Bluesky is a fake AppView; nothing here touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { playerPk } from "../src/app.mjs";
import { purgeApp } from "../scripts/purge-app.mjs";
import {
  MAX_HIDDEN,
  MOOTS_SK,
  POSTS_SK,
  blockedMoots,
  buildMootList,
  candidateMoots,
  dropStale,
  mootRef,
  publicAppView,
  refreshMoots,
  refreshOwn,
  resolveRef,
} from "../src/bsky.mjs";
import { APP, BUCKET, DID_A, DID_B, ENV, SAME_SITE, request, signIn, testPlatform } from "./fakes.mjs";

const REF_SECRET = "test-ref-secret-0123456789";
const DAY = 86400;
const body = (res) => JSON.parse(res.body);
const quietly = (t) => t.mock.method(console, "log", () => {});
const hash16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

// Obviously fake DIDs: did:plc: and 24 letters spelling out n.
function fakeDid(n) {
  let s = "";
  for (let i = 0, x = n; i < 24; i++, x = Math.floor(x / 26)) s = String.fromCharCode(97 + (x % 26)) + s;
  return `did:plc:${s}`;
}

const profile = (n, over = {}) => ({
  did: fakeDid(n),
  handle: `moot-${n}.test`,
  displayName: `Moot ${n}`,
  avatar: `https://cdn.bsky.app/img/avatar/plain/${fakeDid(n)}/x@jpeg`,
  labels: [],
  ...over,
});

const lists = (over = {}) => ({ blockedDids: [], ...over });

// A public AppView over fixed data: follows and followers of the player (as
// DIDs, in order), the player's feed, and profiles. Pages of `limit`, with a
// numeric cursor. Records every call.
function fakeAppView({ follows = [], followers = [], feed = [], profiles = [] } = {}) {
  const calls = [];
  const page = (all, params, key) => {
    const start = Number(params.cursor ?? 0);
    const limit = Number(params.limit ?? 50);
    const slice = all.slice(start, start + limit).map((did) => ({ did, handle: "x.test" }));
    const next = start + limit < all.length ? String(start + limit) : undefined;
    return { [key]: slice, ...(next ? { cursor: next } : {}) };
  };
  return {
    calls,
    async get(nsid, params) {
      calls.push({ nsid, params });
      if (nsid === "app.bsky.graph.getFollows") return page(follows, params, "follows");
      if (nsid === "app.bsky.graph.getFollowers") return page(followers, params, "followers");
      if (nsid === "app.bsky.feed.getAuthorFeed") {
        const start = Number(params.cursor ?? 0);
        const slice = feed.slice(start, start + Number(params.limit));
        const next = start + slice.length < feed.length ? String(start + slice.length) : undefined;
        return { feed: slice, ...(next ? { cursor: next } : {}) };
      }
      if (nsid === "app.bsky.actor.getProfiles") return { profiles: profiles.filter((p) => params.actors.includes(p.did)) };
      throw new Error(`unexpected ${nsid}`);
    },
  };
}

function bskyPlatform({ appView = fakeAppView(), refSecret = REF_SECRET } = {}) {
  const p = testPlatform({ bsky: appView });
  p.ssm.params[ENV.REF_SECRET_PARAM] = refSecret;
  return p;
}

// --- candidateMoots -------------------------------------------------------------

test("moots are mutuals only", async () => {
  const follows = [1, 2, 3, 4, 5].map(fakeDid);
  const followers = [5, 3, 9, 1].map(fakeDid);
  const { ids, truncated, profiles } = await candidateMoots(fakeAppView({ follows, followers }), DID_A);
  // The intersection, in the player's follows order.
  assert.deepEqual(ids, [1, 3, 5].map(fakeDid));
  assert.equal(truncated, false);
  // With the follows answer's own profile views, for the moot list's names.
  assert.deepEqual(profiles, [1, 3, 5].map((n) => ({ did: fakeDid(n), handle: "x.test" })));

  // A profile that came back for someone not in the candidates is not a moot.
  const list = buildMootList(
    { candidates: ids, profiles: [profile(1), profile(2), profile(3), profile(5)], ...lists() },
    REF_SECRET,
    APP,
  );
  assert.deepEqual(list.map((m) => m.did), [1, 3, 5].map(fakeDid));
});

test("blocked and hidden are left out", () => {
  const candidates = [1, 2, 3, 4, 5].map(fakeDid);
  const profiles = candidates.map((_, i) => profile(i + 1));
  const list = buildMootList({ candidates, profiles, blockedDids: [fakeDid(2), fakeDid(3)], hiddenDids: [fakeDid(4)] }, REF_SECRET, APP);
  // 2 and 3 blocked (either way), 4 hidden by the player.
  assert.deepEqual(list.map((m) => m.did), [fakeDid(1), fakeDid(5)]);
});

test("no-unauthenticated label is left out", () => {
  const candidates = [1, 2].map(fakeDid);
  const profiles = [profile(1), profile(2, { labels: [{ src: fakeDid(2), val: "!no-unauthenticated" }] })];
  const list = buildMootList({ candidates, profiles, ...lists() }, REF_SECRET, APP);
  assert.deepEqual(list.map((m) => m.did), [fakeDid(1)]);
});

test("deactivated is left out", () => {
  // getProfiles leaves deactivated accounts out of its answer: a candidate with no profile.
  const candidates = [1, 2, 3].map(fakeDid);
  const profiles = [profile(1), profile(3), null, { did: fakeDid(9) }];
  const list = buildMootList({ candidates, profiles, ...lists() }, REF_SECRET, APP);
  assert.deepEqual(list.map((m) => m.did), [fakeDid(1), fakeDid(3)]);
  // Without candidates, a malformed profile is still left out.
  const loose = buildMootList({ profiles: [profile(1), null, { did: fakeDid(9) }, { handle: "x.test" }], ...lists() }, REF_SECRET, APP);
  assert.deepEqual(loose.map((m) => m.did), [fakeDid(1)]);
});

test("at most 50", () => {
  const n = Array.from({ length: 80 }, (_, i) => i + 1);
  const list = buildMootList({ candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() }, REF_SECRET, APP);
  assert.equal(list.length, 50);
  assert.deepEqual(list.map((m) => m.did), n.slice(0, 50).map(fakeDid));
  // Each entry is exactly these fields; the avatar is a cdn.bsky.app URL or null.
  assert.deepEqual(Object.keys(list[0]).sort(), ["avatar", "did", "display_name", "handle", "ref"]);
  const odd = buildMootList(
    {
      candidates: [1, 2, 3].map(fakeDid),
      profiles: [profile(1, { avatar: "https://evil.test/a.jpg" }), profile(2, { avatar: "https://cdn.bsky.app.evil.test/a" }), profile(3, { avatar: undefined, displayName: undefined })],
      ...lists(),
    },
    REF_SECRET,
    APP,
  );
  assert.deepEqual(odd.map((m) => m.avatar), [null, null, null]);
  assert.equal(odd[2].display_name, "");
});

test("big follow lists are bounded", async () => {
  const many = Array.from({ length: 5000 }, (_, i) => fakeDid(i + 1));
  const appView = fakeAppView({ follows: many, followers: many });
  const { ids, truncated } = await candidateMoots(appView, DID_A);
  const count = (nsid) => appView.calls.filter((c) => c.nsid === nsid).length;
  assert.ok(count("app.bsky.graph.getFollows") <= 20);
  assert.ok(count("app.bsky.graph.getFollowers") <= 20);
  assert.ok(appView.calls.every((c) => c.params.limit === 100));
  assert.equal(ids.length, 2000);
  // Page 20 still had a cursor: the lists were cut, and that is said.
  assert.equal(truncated, true);
  // Exactly 2,000 is read in full and is not cut.
  const exact = Array.from({ length: 2000 }, (_, i) => fakeDid(i + 1));
  assert.equal((await candidateMoots(fakeAppView({ follows: exact, followers: exact }), DID_A)).truncated, false);
  // Either list cut is enough.
  assert.equal((await candidateMoots(fakeAppView({ follows: exact, followers: many }), DID_A)).truncated, true);
});

test("a malformed follows or followers answer is an error, never an empty list", async () => {
  const follows = [1, 2].map(fakeDid);
  const bad = [
    {},
    { follows: "nope" },
    { follows: null },
    { follows: [{ handle: "no-did.test" }] },
    { follows: [null] },
    { follows: [{ did: fakeDid(1) }], cursor: 5 },
    null,
  ];
  for (const nsid of ["app.bsky.graph.getFollows", "app.bsky.graph.getFollowers"]) {
    const key = nsid === "app.bsky.graph.getFollows" ? "follows" : "followers";
    for (const answer of bad) {
      const appView = fakeAppView({ follows, followers: follows });
      const real = appView.get;
      appView.get = async (n, params) => {
        if (n !== nsid) return real(n, params);
        if (answer === null) return null;
        const shaped = { ...answer };
        if ("follows" in shaped && key === "followers") {
          shaped.followers = shaped.follows;
          delete shaped.follows;
        }
        return shaped;
      };
      await assert.rejects(candidateMoots(appView, DID_A), (err) => err.reason === "appview_malformed", `${nsid} ${JSON.stringify(answer)}`);
    }
  }
  // A failed read is an error too, with its own code.
  const down = { async get() { throw new Error("appview 500"); } };
  await assert.rejects(candidateMoots(down, DID_A), (err) => err.reason === "appview_failed");
});

test("ref is stable per app and differs across apps", () => {
  const input = { candidates: [fakeDid(1)], profiles: [profile(1)], ...lists() };
  const [a1] = buildMootList(input, REF_SECRET, APP);
  const [a2] = buildMootList(input, REF_SECRET, APP);
  const [b] = buildMootList(input, REF_SECRET, "other-app");
  assert.equal(a1.ref, a2.ref);
  assert.notEqual(a1.ref, b.ref);
  assert.match(a1.ref, /^[A-Za-z0-9_-]{16}$/);
  const want = createHmac("sha256", REF_SECRET).update(`${APP}|${fakeDid(1)}`).digest("base64url").slice(0, 16);
  assert.equal(a1.ref, want);
});

// --- GET /bsky/moots, the stored list, and login -----------------------------------

test("moots expire after 24 h and ask for relogin", async (t) => {
  quietly(t);
  const { platform, db, clock, deps } = bskyPlatform();
  const cookies = await signIn(db, clock, { ttl: 7 * DAY });
  const get = (query = {}) => platform.handle(request({ path: "/_platform/v1/bsky/moots", query, cookies }));

  // Nothing stored yet: log in again.
  let r = await get();
  assert.equal(r.status, 401);
  assert.deepEqual(body(r), { relogin: true });

  const n = [1, 2, 3];
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  const stored = await db.get(playerPk(APP, DID_A), MOOTS_SK);
  assert.equal(stored.expires_at, clock.now() + DAY);

  r = await get();
  assert.equal(r.status, 200);
  assert.equal(body(r).length, 3);
  // Only ref, handle and display name: no DIDs, no avatar URLs.
  for (const m of body(r)) assert.deepEqual(Object.keys(m).sort(), ["display_name", "handle", "ref"]);
  assert.ok(!r.body.includes("did:"));
  assert.ok(!r.body.includes("cdn.bsky.app"));
  assert.deepEqual(await resolveRef(db, playerPk(APP, DID_A), body(r)[1].ref), stored.moots[1]);
  assert.equal(await resolveRef(db, playerPk(APP, DID_A), "AAAAAAAAAAAAAAAA"), null);

  clock.advance(DAY - 1);
  assert.equal((await get()).status, 200);
  clock.advance(1);
  r = await get();
  assert.equal(r.status, 401);
  assert.deepEqual(body(r), { relogin: true });
  assert.equal(await resolveRef(db, playerPk(APP, DID_A), stored.moots[0].ref), null);
});

test("an app that doesn't use bsky gets 403", async (t) => {
  quietly(t);
  const manifest = JSON.stringify({ platform: 1, title: "Plain", uses: ["auth"] });
  const p = testPlatform({ manifest, bsky: fakeAppView() });
  const cookies = await signIn(p.db, p.clock);
  for (const path of ["/_platform/v1/bsky/moots", "/_platform/v1/bsky/posts"]) {
    const r = await p.platform.handle(request({ path, cookies }));
    assert.equal(r.status, 403, path);
  }
  // Not signed in is 401 before anything else.
  assert.equal((await p.platform.handle(request({ path: "/_platform/v1/bsky/moots" }))).status, 401);
});

test("ref secret unreadable fails the login step closed", async () => {
  const { deps, ssm, db } = bskyPlatform();
  ssm.params[ENV.REF_SECRET_PARAM] = new Error("access denied");
  await assert.rejects(refreshMoots(deps, { app: APP, did: DID_A, candidates: [fakeDid(1)], profiles: [profile(1)], ...lists() }));
  assert.equal(await db.get(playerPk(APP, DID_A), MOOTS_SK), null);
});

test("creatures of dropped moots are deleted at login", async () => {
  const { deps, db, s3, clock } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  const n = [1, 2, 3];
  const first = await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  assert.equal(first, 3);
  const moots = (await db.get(pk, MOOTS_SK)).moots;
  const [keep, blocked, gone] = moots;

  // What Task 9 makes for each moot: motifs, a generated creature, its media.
  const dir = `media/${APP}/${hash16(DID_A)}`;
  for (const [i, m] of moots.entries()) {
    await db.put({ pk, sk: `motif#${hash16(m.did)}`, motifs: "palette", expires_at: clock.now() + 30 * DAY });
    await db.put({ pk, sk: `gen#creature#tmplhash#${m.ref}#p16p16p16p16p16p`, media: `m${i}`, expires_at: clock.now() + 30 * DAY });
    await db.put({ pk, sk: `media#m${i}`, ref: m.ref, key: `${dir}/m${i}.png`, expires_at: clock.now() + 30 * DAY });
    s3.objects[`${BUCKET}/${dir}/m${i}.png`] = Buffer.from("png");
  }
  // Something not tied to a moot stays.
  await db.put({ pk, sk: "gen#room#tmplhash#-#p16p16p16p16p16p", text: "room" });
  await db.put({ pk, sk: "media#room", ref: "-", key: `${dir}/room.png` });
  s3.objects[`${BUCKET}/${dir}/room.png`] = Buffer.from("png");

  // Next login, a day later: 2 is blocked now and 3 is no longer a mutual.
  clock.advance(DAY + 60);
  assert.equal(await db.get(pk, MOOTS_SK), null);
  const second = await refreshMoots(deps, {
    app: APP,
    did: DID_A,
    candidates: [1, 2].map(fakeDid),
    profiles: [1, 2].map((i) => profile(i)),
    ...lists({ blockedDids: [fakeDid(2)] }),
  });
  assert.equal(second, 1);

  const sks = (await db.query(pk)).map((it) => it.sk).sort();
  assert.deepEqual(
    sks,
    [MOOTS_SK, "gen#creature#tmplhash#" + keep.ref + "#p16p16p16p16p16p", "gen#room#tmplhash#-#p16p16p16p16p16p", "media#m0", "media#room", `motif#${hash16(keep.did)}`].sort(),
  );
  assert.deepEqual(Object.keys(s3.objects).filter((k) => k.includes("/media/")).sort(), [`${BUCKET}/${dir}/m0.png`, `${BUCKET}/${dir}/room.png`].sort());
  assert.ok(!sks.some((sk) => sk.includes(blocked.ref) || sk.includes(gone.ref)));

  // Blocks are never stored: no item holds the blocked DID.
  const everything = JSON.stringify(await db.query(pk));
  assert.ok(!everything.includes(fakeDid(2)));
  assert.ok(!everything.includes(fakeDid(3)));
});

// What Task 9 makes for a moot, with its media object.
async function seedCreature(db, s3, pk, m, i) {
  const dir = `media/${APP}/${hash16(DID_A)}`;
  await db.put({ pk, sk: `motif#${hash16(m.did)}`, motifs: "palette" });
  await db.put({ pk, sk: `gen#creature#tmplhash#${m.ref}#p16p16p16p16p16p`, media: `m${i}` });
  await db.put({ pk, sk: `media#m${i}`, ref: m.ref, key: `${dir}/m${i}.png` });
  s3.objects[`${BUCKET}/${dir}/m${i}.png`] = Buffer.from("png");
}
const hasCreature = async (db, s3, pk, m, i) =>
  Boolean(
    (await db.get(pk, `motif#${hash16(m.did)}`)) &&
      (await db.get(pk, `gen#creature#tmplhash#${m.ref}#p16p16p16p16p16p`)) &&
      (await db.get(pk, `media#m${i}`)) &&
      s3.objects[`${BUCKET}/media/${APP}/${hash16(DID_A)}/m${i}.png`],
  );

test("a truncated list keeps absent moots' creatures and still drops blocked ones", async () => {
  const { deps, db, s3 } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  const n = [1, 2, 3, 4, 5, 6];
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  const moots = (await db.get(pk, MOOTS_SK)).moots;
  for (const [i, m] of moots.entries()) await seedCreature(db, s3, pk, m, i);

  // The next login's lists were cut at the page bound: 3 and 4 fell out of the
  // window, and 2, 5 and 6 are blocked (either way, or not found).
  await refreshMoots(deps, {
    app: APP,
    did: DID_A,
    candidates: [1, 2, 5, 6].map(fakeDid),
    truncated: true,
    profiles: [1, 2, 5, 6].map((i) => profile(i)),
    ...lists({ blockedDids: [2, 5, 6].map(fakeDid) }),
  });
  const kept = [];
  for (const [i, m] of moots.entries()) if (await hasCreature(db, s3, pk, m, i)) kept.push(i + 1);
  assert.deepEqual(kept, [1, 3, 4]);
  // The same login with whole lists drops the absent ones too.
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: [1].map(fakeDid), profiles: [profile(1)], ...lists() });
  const after = [];
  for (const [i, m] of moots.entries()) if (await hasCreature(db, s3, pk, m, i)) after.push(i + 1);
  assert.deepEqual(after, [1]);
});

test("still-mutual moots past the 50 cap keep their creatures", async () => {
  const { deps, db, s3 } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  const n = Array.from({ length: 50 }, (_, i) => i + 1);
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  const moots = (await db.get(pk, MOOTS_SK)).moots;
  for (const [i, m] of moots.entries()) await seedCreature(db, s3, pk, m, i);

  // A new mutual comes first and pushes the 50th past the cap.
  const m2 = [100, ...n];
  const count = await refreshMoots(deps, { app: APP, did: DID_A, candidates: m2.map(fakeDid), profiles: m2.map((i) => profile(i)), ...lists() });
  assert.equal(count, 50);
  const listed = (await db.get(pk, MOOTS_SK)).moots;
  assert.ok(!listed.some((m) => m.did === fakeDid(50)));
  for (const [i, m] of moots.entries()) assert.ok(await hasCreature(db, s3, pk, m, i), `moot ${i + 1} kept`);
});

test("a moot with no profile keeps its creature; a blocked one loses it", async () => {
  const { deps, db, s3 } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  const n = [1, 2, 3];
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  const moots = (await db.get(pk, MOOTS_SK)).moots;
  for (const [i, m] of moots.entries()) await seedCreature(db, s3, pk, m, i);

  // 2 has no profile now; 3 is blocked.
  const count = await refreshMoots(deps, {
    app: APP,
    did: DID_A,
    candidates: n.map(fakeDid),
    profiles: [profile(1), profile(3)],
    ...lists({ blockedDids: [fakeDid(3)] }),
  });
  assert.equal(count, 1);
  assert.ok(await hasCreature(db, s3, pk, moots[0], 0));
  assert.ok(await hasCreature(db, s3, pk, moots[1], 1));
  assert.equal(await db.get(pk, `motif#${hash16(moots[2].did)}`), null);
  assert.equal(await db.get(pk, "media#m2"), null);
  assert.equal(s3.objects[`${BUCKET}/media/${APP}/${hash16(DID_A)}/m2.png`], undefined);
});

test("dropStale only deletes media objects under the player's own prefix", async () => {
  const { db, s3 } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  await db.put({ pk, sk: "media#x", ref: "DROPPEDREF000000", key: "registry/night-shift.json" });
  s3.objects[`${BUCKET}/registry/night-shift.json`] = Buffer.from("{}");
  await dropStale(db, s3, APP, DID_A, [], BUCKET);
  assert.equal(await db.get(pk, "media#x"), null);
  assert.ok(s3.objects[`${BUCKET}/registry/night-shift.json`]);
});

test("dropStale drops a dropped moot's jobs, text ones included", async () => {
  const { db, s3 } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  const kept = { ref: "KEPTREF000000000", did: fakeDid(1) };
  await db.put({ pk, sk: "job#aaaa", ref: "DROPPEDREF000000", kind: "text", status: "done", text: "about the dropped moot" });
  await db.put({ pk, sk: "job#bbbb", ref: kept.ref, kind: "text", status: "done", text: "about a kept moot" });
  await db.put({ pk, sk: "job#cccc", ref: "-", kind: "text", status: "done", text: "a room" });
  await dropStale(db, s3, APP, DID_A, [kept], BUCKET);
  assert.deepEqual((await db.query(pk, { skPrefix: "job#" })).map((i) => i.sk), ["job#bbbb", "job#cccc"]);
});

test("blockedMoots bounds every call with its own signal", async () => {
  const calls = [];
  const bsky = {
    async get(nsid, params, opts) {
      calls.push(opts?.signal);
      return { actor: DID_A, relationships: params.others.map((did) => ({ did })) };
    },
  };
  const deadline = new AbortController();
  const candidates = Array.from({ length: 65 }, (_, i) => fakeDid(i + 1));
  assert.deepEqual(await blockedMoots(bsky, DID_A, candidates, { signal: deadline.signal }), []);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((s) => s === deadline.signal), "each call gets the signal");
  // Once it has fired, no further round starts.
  deadline.abort(new Error("deadline"));
  await assert.rejects(blockedMoots(bsky, DID_A, candidates, { signal: deadline.signal }), /deadline/);
  assert.equal(calls.length, 3);
});

// --- Hiding a moot -------------------------------------------------------------------

const HIDE = (ref) => `/_platform/v1/bsky/moots/${ref}/hide`;
const HIDDEN = "/_platform/v1/bsky/moots/hidden";

// A signed-in player with moots 1..n stored and a creature seeded for each.
async function hidePlatform(n = 3, opts = {}) {
  const p = bskyPlatform(opts);
  const cookies = await signIn(p.db, p.clock);
  const pk = playerPk(APP, DID_A);
  const ids = Array.from({ length: n }, (_, i) => i + 1);
  await refreshMoots(p.deps, { app: APP, did: DID_A, candidates: ids.map(fakeDid), profiles: ids.map((i) => profile(i)), ...lists() });
  const moots = (await p.db.get(pk, MOOTS_SK)).moots;
  for (const [i, m] of moots.entries()) await seedCreature(p.db, p.s3, pk, m, i);
  const hide = (ref, { headers = SAME_SITE, jar = cookies } = {}) => p.platform.handle(request({ method: "POST", path: HIDE(ref), headers, cookies: jar }));
  const unhide = ({ headers = SAME_SITE, jar = cookies } = {}) => p.platform.handle(request({ method: "DELETE", path: HIDDEN, headers, cookies: jar }));
  const listed = async () => body(await p.platform.handle(request({ path: "/_platform/v1/bsky/moots", cookies }))).map((m) => m.ref);
  return { ...p, cookies, pk, ids, moots, hide, unhide, listed };
}

test("hide takes the moot off the list at once and deletes only its creatures", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  const [one, two, three] = h.moots;
  const r = await h.hide(two.ref);
  assert.equal(r.status, 204);
  assert.equal(r.body, "");
  assert.deepEqual(await h.listed(), [one.ref, three.ref]);
  assert.ok(await hasCreature(h.db, h.s3, h.pk, one, 0));
  assert.ok(await hasCreature(h.db, h.s3, h.pk, three, 2));
  assert.equal(await h.db.get(h.pk, `motif#${hash16(two.did)}`), null);
  assert.equal(await h.db.get(h.pk, `gen#creature#tmplhash#${two.ref}#p16p16p16p16p16p`), null);
  assert.equal(await h.db.get(h.pk, "media#m1"), null);
  assert.equal(h.s3.objects[`${BUCKET}/media/${APP}/${hash16(DID_A)}/m1.png`], undefined);
  // An AI run can't name it any more.
  assert.equal(await resolveRef(h.db, h.pk, two.ref), null);
  // Kept by ref only, with no expiry: no DID and no hash of one.
  const item = await h.db.get(h.pk, `hidden#${two.ref}`);
  assert.deepEqual(Object.keys(item).sort(), ["hidden_at", "pk", "sk"]);
  assert.equal(item.expires_at, undefined);
  assert.ok(!JSON.stringify(item).includes(two.did));
  assert.ok(!JSON.stringify(item).includes(hash16(two.did)));
  // Hiding it again is 204, and the list stays as it is.
  assert.equal((await h.hide(two.ref)).status, 204);
  assert.deepEqual(await h.listed(), [one.ref, three.ref]);
  assert.equal((await h.db.query(h.pk, { skPrefix: "hidden#" })).length, 1);
});

test("two hides at once both stay hidden", async (t) => {
  quietly(t);
  const h = await hidePlatform(4);
  const [one, two, three, four] = h.moots;
  const rs = await Promise.all([h.hide(one.ref), h.hide(two.ref), h.hide(three.ref)]);
  assert.deepEqual(rs.map((r) => r.status), [204, 204, 204]);
  assert.deepEqual(await h.listed(), [four.ref]);
  for (const m of [one, two, three]) assert.equal(await resolveRef(h.db, h.pk, m.ref), null, m.handle);
  assert.deepEqual(await resolveRef(h.db, h.pk, four.ref), four);
  for (const [i, m] of [one, two, three].entries()) assert.ok(!(await hasCreature(h.db, h.s3, h.pk, m, i)), m.handle);
  assert.ok(await hasCreature(h.db, h.s3, h.pk, four, 3));
});

test("a hidden ref is never listed or resolved, whatever the stored list says", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  const [one, two] = h.moots;
  // A stale write: the list still holds a moot whose hidden item exists.
  await h.db.put({ pk: h.pk, sk: `hidden#${two.ref}`, hidden_at: 1 });
  assert.ok((await h.db.get(h.pk, MOOTS_SK)).moots.some((m) => m.ref === two.ref));
  assert.ok(!(await h.listed()).includes(two.ref));
  assert.equal(await resolveRef(h.db, h.pk, two.ref), null);
  assert.deepEqual(await resolveRef(h.db, h.pk, one.ref), one);
  // ?limit= counts what is shown.
  const r = await h.platform.handle(request({ path: "/_platform/v1/bsky/moots", query: { limit: "2" }, cookies: h.cookies }));
  assert.deepEqual(body(r).map((m) => m.ref), [one.ref, h.moots[2].ref]);
});

test("a login that races a hide can't bring the hidden moot back", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  const two = h.moots[1];
  // The login reads the hidden list first; the whole hide runs right after that read,
  // and the login then writes its list, made without the new hidden item.
  const query = h.db.query.bind(h.db);
  let raced = false;
  h.db.query = async (pk, opts) => {
    const out = await query(pk, opts);
    if (!raced && opts?.skPrefix === "hidden#") {
      raced = true;
      assert.equal((await h.hide(two.ref)).status, 204);
    }
    return out;
  };
  h.clock.advance(60);
  await refreshMoots(h.deps, { app: APP, did: DID_A, candidates: h.ids.map(fakeDid), profiles: h.ids.map((i) => profile(i)), ...lists() });
  assert.ok(raced, "the hide ran inside the login");
  assert.ok((await h.db.get(h.pk, MOOTS_SK)).moots.some((m) => m.ref === two.ref), "the login's stale list holds it");
  assert.ok(!(await h.listed()).includes(two.ref));
  assert.equal(await resolveRef(h.db, h.pk, two.ref), null);
  // An AI run can't name it either.
  const run = await h.platform.handle(request({ method: "POST", path: "/_platform/v1/ai/run", headers: SAME_SITE, cookies: h.cookies, body: JSON.stringify({ recipe: "creature", ref: two.ref, params: {} }) }));
  assert.equal(run.status, 404);
  assert.deepEqual(body(run), { error: "unknown ref" });
});

test("a hide never puts back a moot that a login running meanwhile dropped as blocked", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  const [one, two, three] = h.moots;
  // The hide of 1 has read the stored list; a whole login, in which 3 now
  // blocks the player, runs inside its read of hidden#<ref>.
  const get = h.db.get.bind(h.db);
  let raced = false;
  h.db.get = async (pk, sk) => {
    if (!raced && sk === `hidden#${one.ref}`) {
      raced = true;
      h.clock.advance(60);
      await refreshMoots(h.deps, { app: APP, did: DID_A, candidates: h.ids.map(fakeDid), profiles: h.ids.map((i) => profile(i)), ...lists({ blockedDids: [fakeDid(3)] }) });
    }
    return get(pk, sk);
  };
  assert.equal((await h.hide(one.ref)).status, 204);
  assert.ok(raced, "the login ran inside the hide");
  assert.deepEqual((await h.db.get(h.pk, MOOTS_SK)).moots.map((m) => m.ref), [one.ref, two.ref], "the login's list stands");
  assert.deepEqual(await h.listed(), [two.ref]);
  assert.equal(await resolveRef(h.db, h.pk, three.ref), null, "the blocked moot stays out");
  assert.equal(await resolveRef(h.db, h.pk, one.ref), null, "the hidden moot stays out");
  assert.ok(!(await hasCreature(h.db, h.s3, h.pk, three, 2)));
  assert.ok(!(await hasCreature(h.db, h.s3, h.pk, one, 0)));
  assert.ok(await hasCreature(h.db, h.s3, h.pk, two, 1));
});

test("a re-hide deletes a motif written after the first hide", async (t) => {
  quietly(t);
  const h = await hidePlatform(2);
  const [one] = h.moots;
  assert.equal((await h.hide(one.ref)).status, 204);
  // A job that died before taking back its write left the motif.
  await h.db.put({ pk: h.pk, sk: `motif#${hash16(one.did)}`, motifs: "late" });
  assert.equal((await h.hide(one.ref)).status, 204);
  assert.equal(await h.db.get(h.pk, `motif#${hash16(one.did)}`), null);
});

test("a hidden moot stays out of later logins until unhide-all", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  const [, two] = h.moots;
  assert.equal((await h.hide(two.ref)).status, 204);
  // Its creature is made again somehow (an old job), then the next login, cache expired.
  await seedCreature(h.db, h.s3, h.pk, two, 1);
  h.clock.advance(DAY + 60);
  const again = { app: APP, did: DID_A, candidates: h.ids.map(fakeDid), profiles: h.ids.map((i) => profile(i)), ...lists() };
  assert.equal(await refreshMoots(h.deps, again), 2);
  assert.ok(!(await h.listed()).includes(two.ref));
  assert.equal(await h.db.get(h.pk, `motif#${hash16(two.did)}`), null, "a hidden moot's creatures go at login too");
  // With lists cut at the page bound too.
  await seedCreature(h.db, h.s3, h.pk, two, 1);
  assert.equal(await refreshMoots(h.deps, { ...again, truncated: true }), 2);
  assert.equal(await h.db.get(h.pk, `motif#${hash16(two.did)}`), null);
  // Unhide-all: the list is unchanged until the next login, which brings it back.
  const r = await h.unhide();
  assert.equal(r.status, 204);
  assert.equal(r.body, "");
  assert.deepEqual(await h.db.query(h.pk, { skPrefix: "hidden#" }), []);
  assert.ok(!(await h.listed()).includes(two.ref));
  assert.equal(await refreshMoots(h.deps, again), 3);
  assert.ok((await h.listed()).includes(two.ref));
  // Unhide-all with nothing hidden is 204 too.
  assert.equal((await h.unhide()).status, 204);
});

test("a hidden moot past the 50 is kept out before the 50 are picked", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  assert.equal((await h.hide(h.moots[0].ref)).status, 204);
  const n = Array.from({ length: 60 }, (_, i) => i + 1);
  assert.equal(await refreshMoots(h.deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() }), 50);
  const stored = (await h.db.get(h.pk, MOOTS_SK)).moots;
  assert.deepEqual(stored.map((m) => m.did), n.slice(1, 51).map(fakeDid));
});

test("hide answers: unknown ref, relogin, the cap, forbidden, not signed in, failures", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  // Not in the list and not hidden; or not a ref at all.
  for (const ref of ["AAAAAAAAAAAAAAAA", "short", "x".repeat(17), mootRef(REF_SECRET, APP, fakeDid(99))]) {
    const r = await h.hide(ref);
    assert.equal(r.status, 404, ref);
    assert.deepEqual(body(r), { error: "unknown ref" }, ref);
  }
  // Not from the app's own page: refused before anything else.
  for (const headers of [{}, { origin: SAME_SITE.origin }, { "x-platform": "1" }, { origin: "https://evil.test", "x-platform": "1" }]) {
    assert.equal((await h.hide(h.moots[0].ref, { headers })).status, 403);
    assert.equal((await h.unhide({ headers })).status, 403);
  }
  // Not signed in.
  for (const r of [await h.hide(h.moots[0].ref, { jar: {} }), await h.unhide({ jar: {} })]) {
    assert.equal(r.status, 401);
    assert.deepEqual(body(r), { error: "not signed in" });
  }
  // The wrong method on either path.
  assert.equal((await h.platform.handle(request({ path: HIDE(h.moots[0].ref), cookies: h.cookies }))).status, 405);
  assert.equal((await h.platform.handle(request({ method: "POST", path: HIDDEN, headers: SAME_SITE, cookies: h.cookies }))).status, 405);
  assert.deepEqual(await h.listed(), h.moots.map((m) => m.ref), "nothing hidden yet");
  // The list expired: log in again.
  h.clock.advance(DAY);
  const r = await h.hide(h.moots[0].ref);
  assert.equal(r.status, 401);
  assert.deepEqual(body(r), { relogin: true });
  assert.equal(await h.db.get(h.pk, `hidden#${h.moots[0].ref}`), null);
});

test("hide refuses the 2001st hidden moot", async (t) => {
  quietly(t);
  const h = await hidePlatform(3);
  assert.equal(MAX_HIDDEN, 2000);
  for (let i = 0; i < MAX_HIDDEN - 1; i++) await h.db.put({ pk: h.pk, sk: `hidden#${String(i).padStart(16, "0")}`, hidden_at: 1 });
  assert.equal((await h.hide(h.moots[0].ref)).status, 204, "the 2000th");
  const r = await h.hide(h.moots[1].ref);
  assert.equal(r.status, 409);
  assert.deepEqual(body(r), { error: "too many hidden" });
  assert.ok((await h.listed()).includes(h.moots[1].ref), "still listed");
  assert.ok(await hasCreature(h.db, h.s3, h.pk, h.moots[1], 1), "nothing deleted");
  // Already hidden is not a new one: still 204 at the cap.
  assert.equal((await h.hide(h.moots[0].ref)).status, 204);
});

test("an app that doesn't use bsky.moots can't hide or unhide", async (t) => {
  quietly(t);
  const manifest = JSON.stringify({ platform: 1, title: "Plain", uses: ["auth", "bsky.posts"] });
  const p = testPlatform({ manifest, bsky: fakeAppView() });
  const cookies = await signIn(p.db, p.clock);
  for (const [method, path] of [["GET", "/_platform/v1/bsky/moots"], ["POST", HIDE("AAAAAAAAAAAAAAAA")], ["DELETE", HIDDEN]]) {
    const r = await p.platform.handle(request({ method, path, headers: SAME_SITE, cookies }));
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.deepEqual(body(r), { error: "forbidden" }, `${method} ${path}`);
  }
});

test("a failing table or bucket is 503 for hide and unhide", async (t) => {
  quietly(t);
  // Only the route's own calls, in the player's partition, fail; the session and rate limit still work.
  const inPartition = (h, name) => {
    const real = h.db[name].bind(h.db);
    h.db[name] = async (...args) => {
      const pk = typeof args[0] === "string" ? args[0] : args[0]?.pk;
      if (pk === h.pk) throw new Error("db down");
      return real(...args);
    };
  };
  for (const [name, breakIt, call] of [
    ["db get", (h) => inPartition(h, "get"), (h) => h.hide(h.moots[0].ref)],
    ["db put", (h) => inPartition(h, "put"), (h) => h.hide(h.moots[0].ref)],
    ["db query", (h) => inPartition(h, "query"), (h) => h.hide(h.moots[0].ref)],
    ["s3 delete", (h) => (h.s3.deleteObject = async () => { throw new Error("s3 down"); }), (h) => h.hide(h.moots[0].ref)],
    ["unhide query", (h) => inPartition(h, "query"), (h) => h.unhide()],
    ["unhide delete", (h) => inPartition(h, "delete"), (h) => h.unhide()],
  ]) {
    const h = await hidePlatform(2);
    // Something hidden, for unhide to fail on.
    await h.db.put({ pk: h.pk, sk: "hidden#BBBBBBBBBBBBBBBB", hidden_at: 1 });
    breakIt(h);
    const r = await call(h);
    assert.equal(r.status, 503, name);
    assert.deepEqual(body(r), { error: "platform unavailable" }, name);
  }
});

test("DELETE /me and purge-app remove the hidden list", async (t) => {
  quietly(t);
  const h = await hidePlatform(2);
  assert.equal((await h.hide(h.moots[0].ref)).status, 204);
  assert.equal((await h.platform.handle(request({ method: "DELETE", path: "/_platform/v1/me", headers: SAME_SITE, cookies: h.cookies }))).status, 204);
  assert.deepEqual(await h.db.query(h.pk, { skPrefix: "hidden#" }), []);
  // Another player's hidden item in the same app goes with a purge.
  const other = playerPk(APP, DID_B);
  await h.db.put({ pk: other, sk: "hidden#CCCCCCCCCCCCCCCC", hidden_at: 1 });
  await purgeApp({ db: h.db, s3: h.s3, bucket: BUCKET, print: () => {} }, APP);
  assert.deepEqual(await h.db.query(other), []);
});

// --- GET /bsky/posts ---------------------------------------------------------------

const feedItem = (n, over = {}) => ({
  post: {
    uri: `at://${DID_A}/app.bsky.feed.post/p${n}`,
    cid: `cid${n}`,
    author: { did: DID_A, handle: "player-a.test" },
    record: { $type: "app.bsky.feed.post", text: `my post ${n}`, createdAt: "2026-12-01T00:00:00.000Z" },
  },
  ...over,
});

test("posts are the player's own text only", async (t) => {
  quietly(t);
  const other = fakeDid(7);
  const feed = [
    feedItem(1),
    // A repost of someone else's post.
    {
      post: { uri: `at://${other}/app.bsky.feed.post/r1`, author: { did: other, handle: "moot-7.test" }, record: { $type: "app.bsky.feed.post", text: "not mine" } },
      reason: { $type: "app.bsky.feed.defs#reasonRepost", by: { did: DID_A } },
    },
    // A repost of the player's own post: the original is already in the feed.
    feedItem(1, { reason: { $type: "app.bsky.feed.defs#reasonRepost", by: { did: DID_A } } }),
    // A reply, even though the filter should have kept it out.
    feedItem(2, { post: { ...feedItem(2).post, record: { ...feedItem(2).post.record, text: "a reply", reply: { root: {}, parent: {} } } } }),
    feedItem(3),
    // Someone else's post, however it got here.
    { post: { uri: `at://${other}/app.bsky.feed.post/o1`, author: { did: other }, record: { $type: "app.bsky.feed.post", text: "also not mine" } } },
    // Empty text (an image-only post).
    feedItem(4, { post: { ...feedItem(4).post, record: { ...feedItem(4).post.record, text: "" } } }),
  ];
  const appView = fakeAppView({ feed });
  const { platform, db, clock } = bskyPlatform({ appView });
  const cookies = await signIn(db, clock);
  const r = await platform.handle(request({ path: "/_platform/v1/bsky/posts", cookies }));
  assert.equal(r.status, 200);
  assert.deepEqual(body(r), [{ text: "my post 1" }, { text: "my post 3" }]);
  assert.ok(!r.body.includes("at://"));
  assert.ok(!r.body.includes("did:"));
  const call = appView.calls.find((c) => c.nsid === "app.bsky.feed.getAuthorFeed");
  assert.equal(call.params.actor, DID_A);
  assert.equal(call.params.filter, "posts_no_replies");

  // Cached 24 h at bsky#posts, as text only.
  const stored = await db.get(playerPk(APP, DID_A), POSTS_SK);
  assert.equal(stored.expires_at, clock.now() + DAY);
  assert.ok(!JSON.stringify(stored).includes("at://"));
  const before = appView.calls.length;
  await platform.handle(request({ path: "/_platform/v1/bsky/posts", cookies }));
  assert.equal(appView.calls.length, before);
  clock.advance(DAY);
  await platform.handle(request({ path: "/_platform/v1/bsky/posts", cookies }));
  assert.ok(appView.calls.length > before);
});

test("posts: an AppView failure is 502 and nothing is cached", async (t) => {
  quietly(t);
  const appView = { calls: [], async get() { throw new Error("appview 500"); } };
  const { platform, db, clock } = bskyPlatform({ appView });
  const cookies = await signIn(db, clock);
  const r = await platform.handle(request({ path: "/_platform/v1/bsky/posts", cookies }));
  assert.equal(r.status, 502);
  assert.equal(await db.get(playerPk(APP, DID_A), POSTS_SK), null);
});

test("posts: a malformed 200 is 502 and nothing is cached", async (t) => {
  quietly(t);
  for (const answer of [{}, { feed: "x" }, { feed: null }, { feed: [null] }, { feed: [{ reason: {} }] }, { feed: [feedItem(1)], cursor: 3 }, null, "text"]) {
    const appView = { calls: [], async get() { return answer; } };
    const { platform, db, clock } = bskyPlatform({ appView });
    const cookies = await signIn(db, clock);
    const r = await platform.handle(request({ path: "/_platform/v1/bsky/posts", cookies }));
    assert.equal(r.status, 502, JSON.stringify(answer));
    assert.equal(await db.get(playerPk(APP, DID_A), POSTS_SK), null, JSON.stringify(answer));
  }
  // An empty feed that is well formed is an empty list, and is cached.
  const empty = { calls: [], async get() { return { feed: [] }; } };
  const { platform, db, clock } = bskyPlatform({ appView: empty });
  const cookies = await signIn(db, clock);
  const r = await platform.handle(request({ path: "/_platform/v1/bsky/posts", cookies }));
  assert.equal(r.status, 200);
  assert.deepEqual(body(r), []);
  assert.deepEqual((await db.get(playerPk(APP, DID_A), POSTS_SK)).posts, []);
});

test("limit is clamped to 50", async (t) => {
  quietly(t);
  const feed = Array.from({ length: 120 }, (_, i) => feedItem(i));
  const { platform, db, clock, deps } = bskyPlatform({ appView: fakeAppView({ feed }) });
  const cookies = await signIn(db, clock);
  const n = Array.from({ length: 70 }, (_, i) => i);
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  for (const path of ["/_platform/v1/bsky/moots", "/_platform/v1/bsky/posts"]) {
    const get = (limit) => platform.handle(request({ path, query: limit === undefined ? {} : { limit }, cookies }));
    assert.equal(body(await get()).length, 50, path);
    assert.equal(body(await get("500")).length, 50, path);
    assert.equal(body(await get("7")).length, 7, path);
    assert.equal(body(await get("0")).length, 1, path);
    for (const bad of ["x", "-1", "1.5", "1e3", ""]) assert.equal((await get(bad)).status, 400, `${path} ${bad}`);
  }
});

// --- The AppView client --------------------------------------------------------------

test("the AppView client asks only for known calls, with a timeout, and throws on non-2xx", async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    if (String(url).includes("fail")) return new Response("{}", { status: 500 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const appView = publicAppView({ fetch, timeoutMs: 1000 });
  assert.deepEqual(await appView.get("app.bsky.graph.getFollows", { actor: DID_A, limit: 100 }), { ok: true });
  assert.equal(seen[0].url, `https://public.api.bsky.app/xrpc/app.bsky.graph.getFollows?actor=${encodeURIComponent(DID_A)}&limit=100`);
  assert.ok(seen[0].init.signal instanceof AbortSignal);
  await assert.rejects(appView.get("app.bsky.graph.getFollows", { actor: "fail" }));
  await assert.rejects(appView.get("com.atproto.server.createSession", {}));
  // Array params repeat, as XRPC expects.
  await appView.get("app.bsky.actor.getProfiles", { actors: [fakeDid(1), fakeDid(2)] });
  assert.equal(new URL(seen.at(-1).url).searchParams.getAll("actors").length, 2);
  // The block read, unauthenticated: no authorization header, ever.
  await appView.get("app.bsky.graph.getRelationships", { actor: DID_A, others: [fakeDid(1), fakeDid(2)] });
  const rel = new URL(seen.at(-1).url);
  assert.equal(rel.pathname, "/xrpc/app.bsky.graph.getRelationships");
  assert.deepEqual(rel.searchParams.getAll("others"), [fakeDid(1), fakeDid(2)]);
  assert.ok(seen.every((c) => !Object.keys(c.init.headers).some((h) => h.toLowerCase() === "authorization")));

  // A call that hangs is cut off.
  // (The timeout's timer is unref'd, as a real fetch's socket keeps the loop alive; this one holds a timer instead.)
  const hangingFetch = (url, init) =>
    new Promise((_, reject) => {
      const alive = setTimeout(() => {}, 10_000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(alive);
        reject(init.signal.reason);
      });
    });
  const hang = publicAppView({ fetch: hangingFetch, timeoutMs: 20 });
  await assert.rejects(hang.get("app.bsky.graph.getFollows", { actor: DID_A }));
  // So is one whose caller's signal (the login's deadline) ends first.
  const caller = new AbortController();
  const slow = publicAppView({ fetch: hangingFetch, timeoutMs: 60_000 });
  const pending = slow.get("app.bsky.graph.getFollows", { actor: DID_A }, { signal: caller.signal });
  caller.abort(new Error("deadline"));
  await assert.rejects(pending, /deadline/);
});

test("the player's own profile is kept with the same fields a moot's list would show of them", async (t) => {
  quietly(t);
  const profile = { did: DID_A, handle: "  Player-A.test ", displayName: " Player A ", avatar: `https://cdn.bsky.app/img/avatar/plain/${DID_A}/bafkreiabcdefghijklmnop@jpeg` };
  const [asMoot] = buildMootList({ candidates: [DID_A], profiles: [profile] }, REF_SECRET, APP);
  const clock = { now: () => 1000 };
  const db = (await import("../src/db.mjs")).memoryDb({ clock });
  await refreshOwn({ db, clock }, { app: APP, did: DID_A, profile });
  const me = await resolveRef(db, playerPk(APP, DID_A), "me");
  assert.deepEqual(me, { ...asMoot, ref: "me" });
  // Someone else's profile is never kept as the player's own.
  await refreshOwn({ db, clock }, { app: APP, did: DID_A, profile: { ...profile, did: DID_B } });
  assert.equal(await resolveRef(db, playerPk(APP, DID_A), "me"), null);
});
