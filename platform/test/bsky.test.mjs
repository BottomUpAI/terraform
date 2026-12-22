// Moots and posts: the exclusions, the per-app refs, the 24 h cache, and the
// clean-up at login. Bluesky is a fake AppView; nothing here touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { playerPk } from "../src/app.mjs";
import {
  MOOTS_SK,
  POSTS_SK,
  buildMootList,
  candidateMoots,
  dropStale,
  publicAppView,
  refreshMoots,
  resolveRef,
} from "../src/bsky.mjs";
import { APP, BUCKET, DID_A, ENV, request, signIn, testPlatform } from "./fakes.mjs";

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

const lists = (over = {}) => ({ mutedDids: [], blockedByDids: [], blockingDids: [], ...over });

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
  const { ids, truncated } = await candidateMoots(fakeAppView({ follows, followers }), DID_A);
  // The intersection, in the player's follows order.
  assert.deepEqual(ids, [1, 3, 5].map(fakeDid));
  assert.equal(truncated, false);

  // A profile that came back for someone not in the candidates is not a moot.
  const list = buildMootList(
    { candidates: ids, profiles: [profile(1), profile(2), profile(3), profile(5)], ...lists() },
    REF_SECRET,
    APP,
  );
  assert.deepEqual(list.map((m) => m.did), [1, 3, 5].map(fakeDid));
});

test("muted, blocking and blocked-by are left out", () => {
  const candidates = [1, 2, 3, 4, 5, 6].map(fakeDid);
  const profiles = [
    profile(1),
    profile(2),
    profile(3),
    profile(4),
    profile(5, { viewer: { blockedBy: true } }),
    profile(6, { viewer: { blocking: "at://did:plc:fake/app.bsky.graph.block/x" } }),
  ];
  const list = buildMootList(
    { candidates, profiles, mutedDids: [fakeDid(2)], blockedByDids: [fakeDid(3)], blockingDids: [fakeDid(4)] },
    REF_SECRET,
    APP,
  );
  // 2 muted, 3 blocks the player, 4 blocked by the player, and the viewer flags on 5 and 6 count too.
  assert.deepEqual(list.map((m) => m.did), [fakeDid(1)]);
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
  const [keep, muted, gone] = moots;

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

  // Next login, a day later: 2 is muted now and 3 is no longer a mutual.
  clock.advance(DAY + 60);
  assert.equal(await db.get(pk, MOOTS_SK), null);
  const second = await refreshMoots(deps, {
    app: APP,
    did: DID_A,
    candidates: [1, 2].map(fakeDid),
    profiles: [1, 2].map((i) => profile(i)),
    ...lists({ mutedDids: [fakeDid(2)] }),
  });
  assert.equal(second, 1);

  const sks = (await db.query(pk)).map((it) => it.sk).sort();
  assert.deepEqual(
    sks,
    [MOOTS_SK, "gen#creature#tmplhash#" + keep.ref + "#p16p16p16p16p16p", "gen#room#tmplhash#-#p16p16p16p16p16p", "media#m0", "media#room", `motif#${hash16(keep.did)}`].sort(),
  );
  assert.deepEqual(Object.keys(s3.objects).filter((k) => k.includes("/media/")).sort(), [`${BUCKET}/${dir}/m0.png`, `${BUCKET}/${dir}/room.png`].sort());
  assert.ok(!sks.some((sk) => sk.includes(muted.ref) || sk.includes(gone.ref)));

  // Mute and block lists are never stored: no item holds the muted DID except as nothing at all.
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

test("a truncated list keeps absent moots' creatures and still drops muted or blocked ones", async () => {
  const { deps, db, s3 } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  const n = [1, 2, 3, 4, 5, 6];
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  const moots = (await db.get(pk, MOOTS_SK)).moots;
  for (const [i, m] of moots.entries()) await seedCreature(db, s3, pk, m, i);

  // The next login's lists were cut at the page bound: 3 and 4 fell out of the
  // window, 2 is muted in the player's own view, 5 blocks the player, 6 is
  // blocked through the lists the callback passes.
  await refreshMoots(deps, {
    app: APP,
    did: DID_A,
    candidates: [1, 2, 5, 6].map(fakeDid),
    truncated: true,
    profiles: [profile(1, { viewer: { muted: false, blockedBy: false } }), profile(2, { viewer: { muted: true, blockedBy: false } }), profile(5, { viewer: { muted: false, blockedBy: true } }), profile(6)],
    ...lists({ blockingDids: [fakeDid(6)] }),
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

test("a moot with no profile keeps its creature; a muted one loses it", async () => {
  const { deps, db, s3 } = bskyPlatform();
  const pk = playerPk(APP, DID_A);
  const n = [1, 2, 3];
  await refreshMoots(deps, { app: APP, did: DID_A, candidates: n.map(fakeDid), profiles: n.map((i) => profile(i)), ...lists() });
  const moots = (await db.get(pk, MOOTS_SK)).moots;
  for (const [i, m] of moots.entries()) await seedCreature(db, s3, pk, m, i);

  // 2 has no profile now (deactivated); 3 is muted (through the profile's viewer flag).
  const count = await refreshMoots(deps, {
    app: APP,
    did: DID_A,
    candidates: n.map(fakeDid),
    profiles: [profile(1), profile(3, { viewer: { muted: true } })],
    ...lists(),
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
