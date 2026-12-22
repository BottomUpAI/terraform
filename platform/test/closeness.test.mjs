// Closeness: the weights, the recency tiers and the window, the page bounds,
// the order it gives, how it fails, and the guarded client. The PDS is a
// fake; nothing here touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLOSENESS_PAGES,
  FUTURE_SKEW_SECONDS,
  allowedUrl,
  closeness,
  closenessScores,
  closestFirst,
  didDocumentUrl,
  guardedRepoFetch,
  pdsEndpoint,
  publicRepos,
  recency,
} from "../src/closeness.mjs";
import { DID_A, PDS, didDoc, fakeRepos } from "./fakes.mjs";

const NOW = 1_800_000_000;
const DAY = 86400;
const LIKE = "app.bsky.feed.like";
const REPOST = "app.bsky.feed.repost";
const POST = "app.bsky.feed.post";
const iso = (s) => new Date(s * 1000).toISOString();
const ago = (days) => iso(NOW - days * DAY);

function fakeDid(n) {
  let s = "";
  for (let i = 0, x = n; i < 24; i++, x = Math.floor(x / 26)) s = String.fromCharCode(97 + (x % 26)) + s;
  return `did:plc:${s}`;
}
const M = [0, 1, 2, 3, 4, 5].map((n) => fakeDid(n + 100));
const post = (n) => `at://${M[n]}/app.bsky.feed.post/3k${n}`;
const like = (n, days = 1) => ({ $type: LIKE, subject: { uri: post(n), cid: "bafy" }, createdAt: ago(days) });
const repost = (n, days = 1) => ({ $type: REPOST, subject: { uri: post(n), cid: "bafy" }, createdAt: ago(days) });
const text = (over = {}, days = 1) => ({ $type: POST, text: "hi", createdAt: ago(days), ...over });
const mention = (...ns) => ({ facets: ns.map((n) => ({ index: { byteStart: 0, byteEnd: 1 }, features: [{ $type: "app.bsky.richtext.facet#mention", did: M[n] }] })) });

async function scores(records, { candidates = M, did = DID_A, repos } = {}) {
  const r = repos ?? fakeRepos({ did, records });
  const out = await closenessScores(r, did, candidates, { now: NOW, signal: new AbortController().signal });
  return { ...out, map: Object.fromEntries(out.scores), repos: r };
}

// --- The weights ---------------------------------------------------------------------

test("each kind of record has its weight", async () => {
  assert.deepEqual((await scores({ [LIKE]: [like(1)] })).map, { [M[1]]: 1 });
  assert.deepEqual((await scores({ [REPOST]: [repost(1)] })).map, { [M[1]]: 2 });
  // A reply: the parent 3, the root 1 when it is someone else.
  assert.deepEqual((await scores({ [POST]: [text({ reply: { parent: { uri: post(1) }, root: { uri: post(2) } } })] })).map, { [M[1]]: 3, [M[2]]: 1 });
  assert.deepEqual((await scores({ [POST]: [text({ reply: { parent: { uri: post(1) }, root: { uri: post(1) } } })] })).map, { [M[1]]: 3 });
  // A quote, both embed forms.
  assert.deepEqual((await scores({ [POST]: [text({ embed: { $type: "app.bsky.embed.record", record: { uri: post(3), cid: "bafy" } } })] })).map, { [M[3]]: 2 });
  assert.deepEqual(
    (await scores({ [POST]: [text({ embed: { $type: "app.bsky.embed.recordWithMedia", record: { record: { uri: post(3), cid: "bafy" } }, media: {} } })] })).map,
    { [M[3]]: 2 },
  );
  // An image embed says nothing.
  assert.deepEqual((await scores({ [POST]: [text({ embed: { $type: "app.bsky.embed.images", images: [] } })] })).map, {});
  // Mentions: 3 for each DID, once a post however often it is mentioned.
  assert.deepEqual((await scores({ [POST]: [text(mention(4, 4, 5))] })).map, { [M[4]]: 3, [M[5]]: 3 });
  assert.deepEqual((await scores({ [POST]: [text(mention(4)), text(mention(4))] })).map, { [M[4]]: 6 });
  // Everything at once adds up.
  const all = await scores({
    [LIKE]: [like(1), like(1), like(2)],
    [REPOST]: [repost(2)],
    [POST]: [text({ reply: { parent: { uri: post(1) }, root: { uri: post(2) } }, ...mention(1) })],
  });
  assert.deepEqual(all.map, { [M[1]]: 1 + 1 + 3 + 3, [M[2]]: 1 + 2 + 1 });
  assert.equal(all.complete, true);
});

test("recency: up to 30 days x1, to 90 x0.5, to 180 x0.25, then nothing", async () => {
  for (const [days, w] of [[0, 1], [30, 1], [30.01, 0.5], [31, 0.5], [90, 0.5], [90.01, 0.25], [91, 0.25], [180, 0.25], [180.01, 0], [181, 0]]) {
    assert.equal(recency(ago(days), NOW), w, `${days} days`);
    assert.deepEqual((await scores({ [REPOST]: [repost(1, days)] })).map, w ? { [M[1]]: 2 * w } : {}, `${days} days`);
  }
  // A little ahead of our clock counts as now; further ahead is skipped.
  assert.equal(recency(iso(NOW + FUTURE_SKEW_SECONDS), NOW), 1);
  assert.equal(recency(iso(NOW + FUTURE_SKEW_SECONDS + 1), NOW), 0);
  assert.equal(FUTURE_SKEW_SECONDS, 600);
});

test("records without a valid createdAt, or out of the window, are skipped", async () => {
  const bad = [undefined, null, 1_799_000_000, "", "yesterday", "2027-02-30", "2026-13-45T00:00:00Z", "not 2026-12-01T00:00:00Z", iso(NOW + 3600), ago(200)];
  for (const createdAt of bad) {
    assert.deepEqual((await scores({ [LIKE]: [{ ...like(1), createdAt }] })).map, {}, String(createdAt));
  }
});

test("only mutuals score, the player never, and what doesn't parse is skipped", async () => {
  const self = `at://${DID_A}/app.bsky.feed.post/1`;
  const stranger = `at://${fakeDid(9999)}/app.bsky.feed.post/1`;
  const r = await scores(
    {
      [LIKE]: [
        { ...like(1), subject: { uri: self } },
        { ...like(1), subject: { uri: stranger } },
        { ...like(1), subject: { uri: "at://moot-1.test/app.bsky.feed.post/1" } },
        { ...like(1), subject: { uri: `https://bsky.app/profile/${M[1]}` } },
        { ...like(1), subject: { uri: 42 } },
        { ...like(1), subject: "nope" },
        { ...like(1), subject: null },
        like(2),
      ],
      [POST]: [
        text({ reply: { parent: { uri: self }, root: { uri: self } } }),
        text({ reply: "x", embed: { $type: "app.bsky.embed.record", record: null }, facets: [null, { features: "x" }, { features: [null, { $type: "app.bsky.richtext.facet#mention", did: "not a did" }] }] }),
        text({ facets: [{ features: [{ $type: "app.bsky.richtext.facet#mention", did: DID_A }] }] }),
      ],
      [REPOST]: [null, "x", { value: 1 }, [], repost(3)],
    },
    // The player is listed too, as a candidate can't be; it still never scores.
    { candidates: [...M, DID_A] },
  );
  assert.deepEqual(r.map, { [M[2]]: 1, [M[3]]: 2 });
  assert.equal(r.complete, true, "a record of another shape is not a failure");
});

// --- Pages ---------------------------------------------------------------------------

test("each collection reads at most 10 pages of 100, newest first, never reversed", async () => {
  // 15 full pages, every record in the window.
  const r = await scores({ [LIKE]: Array.from({ length: 1500 }, () => like(1)) });
  assert.equal(r.repos.pages(LIKE), CLOSENESS_PAGES);
  assert.equal(CLOSENESS_PAGES, 10);
  assert.equal(r.map[M[1]], 1000);
  assert.equal(r.complete, true, "the page bound is not a failure");
  for (const u of r.repos.calls.filter((x) => x.pathname === "/xrpc/com.atproto.repo.listRecords")) {
    assert.equal(u.origin, PDS);
    assert.equal(u.searchParams.get("repo"), DID_A);
    assert.equal(u.searchParams.get("limit"), "100");
    assert.equal(u.searchParams.has("reverse"), false);
  }
  // Each collection is read, and the DID document first.
  assert.equal(r.repos.calls[0].href, `https://plc.directory/${DID_A}`);
  assert.equal(r.repos.pages(REPOST), 1);
  assert.equal(r.repos.pages(POST), 1);
});

test("a collection stops after a page with nothing in the window, not at the first old record", async () => {
  // Page 1: one old record among new ones. Page 2: all old. Page 3: new again (never read).
  const records = [...Array.from({ length: 99 }, () => like(1)), like(1, 400), ...Array.from({ length: 100 }, () => like(1, 400)), ...Array.from({ length: 100 }, () => like(1))];
  const r = await scores({ [LIKE]: records });
  assert.equal(r.repos.pages(LIKE), 2);
  assert.equal(r.map[M[1]], 99);
  assert.equal(r.complete, true);
  // A page of only bad dates stops it as well.
  const b = await scores({ [LIKE]: [...Array.from({ length: 100 }, () => ({ ...like(1), createdAt: "x" })), like(1)] });
  assert.equal(b.repos.pages(LIKE), 1);
  assert.deepEqual(b.map, {});
});

// --- The order -----------------------------------------------------------------------

test("closest first; ties and no score keep the follows order", () => {
  const ids = [1, 2, 3, 4, 5, 6].map(fakeDid);
  const profiles = ids.map((did) => ({ did, handle: `${did.slice(-4)}.test` }));
  const s = new Map([[ids[4], 2], [ids[2], 5], [ids[5], 2]]);
  const out = closestFirst({ ids, profiles }, s);
  assert.deepEqual(out.ids, [ids[2], ids[4], ids[5], ids[0], ids[1], ids[3]]);
  assert.deepEqual(out.profiles.map((p) => p.did), out.ids);
  // No scores: the same order.
  assert.deepEqual(closestFirst({ ids, profiles }, new Map()).ids, ids);
});

// --- Failure -------------------------------------------------------------------------

test("an unresolvable PDS gives no scores and says so", async () => {
  const cases = {
    "PLC failing": { answer: async (u) => { if (u.pathname !== "/xrpc/com.atproto.repo.listRecords") throw new Error("plc 500"); } },
    "no PDS service": { doc: { id: DID_A, service: [] } },
    "no service at all": { doc: { id: DID_A } },
    "an http: endpoint": { doc: didDoc(DID_A, "http://pds.example.com") },
    "an endpoint that isn't a URL": { doc: didDoc(DID_A, "pds.example.com") },
    "another type": { doc: { id: DID_A, service: [{ id: "#atproto_pds", type: "Other", serviceEndpoint: PDS }] } },
    "another id": { doc: { id: DID_A, service: [{ id: "#atproto_labeler", type: "AtprotoPersonalDataServer", serviceEndpoint: PDS }] } },
    "id mismatch": { doc: didDoc(fakeDid(1)) },
    "not an object": { doc: "nope" },
  };
  for (const [name, opts] of Object.entries(cases)) {
    const repos = fakeRepos({ records: { [LIKE]: [like(1)] }, ...opts });
    const r = await scores(null, { repos });
    assert.deepEqual(r.map, {}, name);
    assert.equal(r.complete, false, name);
    assert.equal(repos.calls.filter((u) => u.pathname === "/xrpc/com.atproto.repo.listRecords").length, 0, name);
  }
  // The full form of the service id is fine too.
  const full = await scores(null, { repos: fakeRepos({ doc: { id: DID_A, service: [{ id: `${DID_A}#atproto_pds`, type: "AtprotoPersonalDataServer", serviceEndpoint: `${PDS}/` }] }, records: { [LIKE]: [like(1)] } }) });
  assert.deepEqual(full.map, { [M[1]]: 1 });
  // A did:web with a port, or a DID of another method, isn't resolved at all.
  for (const did of ["did:web:example.com%3A8443", "did:key:z6Mkabc", "did:web:"]) {
    const repos = fakeRepos({ did });
    const r = await scores(null, { did, repos });
    assert.equal(r.complete, false, did);
    assert.equal(repos.calls.length, 0, did);
  }
});

test("the DID document's URL: plc.directory, or a plain-host did:web's well-known", () => {
  assert.equal(didDocumentUrl(DID_A).href, `https://plc.directory/${DID_A}`);
  assert.equal(didDocumentUrl("did:web:example.com").href, "https://example.com/.well-known/did.json");
  for (const bad of ["did:web:example.com%3A8443", "did:web:example.com:user:alice", "did:plc:short", "did:web:-x.com", null]) assert.equal(didDocumentUrl(bad), null, String(bad));
  assert.equal(pdsEndpoint(didDoc("did:web:example.com", "https://pds.example.com/some/path"), "did:web:example.com"), "https://pds.example.com");
});

test("a failed read ends its collection; what was read still counts", async () => {
  // listRecords throws on page 1 of likes; reposts read fine.
  const first = await scores(null, {
    repos: fakeRepos({
      records: { [LIKE]: [like(1)], [REPOST]: [repost(2)] },
      answer: async (u) => {
        if (u.searchParams.get("collection") === LIKE) throw new Error("pds 502");
      },
    }),
  });
  assert.deepEqual(first.map, { [M[2]]: 2 });
  assert.equal(first.complete, false);
  // A malformed page 3: pages 1 and 2 count, and nothing after.
  for (const bad of ["nope", null, [], { records: {} }, { cursor: "300" }, { records: [], cursor: 3 }]) {
    const repos = fakeRepos({
      records: { [LIKE]: Array.from({ length: 500 }, () => like(1)) },
      answer: async (u) => (u.searchParams.get("collection") === LIKE && u.searchParams.get("cursor") === "200" ? bad : undefined),
    });
    const r = await scores(null, { repos });
    assert.deepEqual(r.map, { [M[1]]: 200 }, JSON.stringify(bad));
    assert.equal(r.complete, false, JSON.stringify(bad));
    assert.equal(repos.pages(LIKE), 3);
  }
});

test("closeness has its own budget, and the login's signal ends it too", async () => {
  // Every listRecords hangs until its signal ends.
  const hang = (u, signal) =>
    u.pathname === "/xrpc/com.atproto.repo.listRecords"
      ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
      : undefined;
  const ids = M.slice(1);
  const found = { ids, profiles: ids.map((did) => ({ did })) };
  const started = Date.now();
  const out = await closeness(fakeRepos({ answer: hang }), DID_A, found, { now: NOW, signal: new AbortController().signal, budgetMs: 30 });
  assert.ok(Date.now() - started < 5000);
  assert.equal(out.complete, false);
  assert.deepEqual(out.ids, ids, "the follows order");
  // The login's deadline, ending first.
  const deadline = new AbortController();
  const repos = fakeRepos({ answer: hang });
  const pending = closeness(repos, DID_A, found, { now: NOW, signal: deadline.signal, budgetMs: 60_000 });
  await new Promise((r) => setImmediate(r));
  deadline.abort(new Error("deadline"));
  const cut = await pending;
  assert.equal(cut.complete, false);
  assert.deepEqual(cut.ids, ids);
  assert.ok(repos.signals.every((s) => s.aborted));
  // A client that ignores the signal: closeness still ends at its budget,
  // with what was read by then, and a read that lands later changes nothing.
  let late;
  const deaf = fakeRepos({
    records: { [LIKE]: [like(2)], [REPOST]: [repost(3)] },
    answer: (u) => {
      const c = u.searchParams.get("collection");
      if (c === REPOST) return new Promise((resolve) => (late = resolve));
      if (c === POST) return new Promise((_, reject) => setTimeout(() => reject(new Error("late failure")), 50));
      return undefined;
    },
  });
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const t0 = Date.now();
  const got = await closeness(deaf, DID_A, found, { now: NOW, signal: new AbortController().signal, budgetMs: 20 });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(got.complete, false);
  assert.deepEqual(got.ids, [M[2], ...ids.filter((d) => d !== M[2])]);
  // The late answers: 3 would now lead, but the order given is kept.
  late({ records: Array.from({ length: 5 }, (_, i) => ({ uri: `at://${DID_A}/x/${i}`, value: repost(3) })) });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(got.ids, [M[2], ...ids.filter((d) => d !== M[2])]);
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
  // A repo client that throws outright is the same.
  const broken = { get: () => { throw new Error("boom"); } };
  assert.deepEqual(await closeness(broken, DID_A, found, { now: NOW, signal: new AbortController().signal }), { ...found, complete: false });
});

// --- The guarded client --------------------------------------------------------------

test("the repo client reads only DID documents and three collections, https, no redirects, no token, capped", async () => {
  const seen = [];
  let body = JSON.stringify({ records: [] });
  const fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response(body, { status: String(url).includes("fail") ? 500 : 200 });
  };
  const repos = publicRepos({ fetch, timeoutMs: 1000 });
  const list = (over = {}) => {
    const u = new URL("/xrpc/com.atproto.repo.listRecords", PDS);
    for (const [k, v] of Object.entries({ repo: DID_A, collection: LIKE, limit: "100", ...over })) u.searchParams.set(k, v);
    return u;
  };
  assert.deepEqual(await repos.get(list()), { records: [] });
  await repos.get(`https://plc.directory/${DID_A}`);
  await repos.get("https://example.com/.well-known/did.json");
  await repos.get(list({ cursor: "3kabc" }));
  assert.equal(seen.length, 4);
  for (const c of seen) {
    assert.equal(c.init.redirect, "error");
    assert.equal(c.init.method, "GET");
    assert.ok(c.init.signal instanceof AbortSignal);
    assert.ok(!Object.keys(c.init.headers).some((h) => h.toLowerCase() === "authorization"));
  }
  // Refused before any fetch.
  const refused = [
    "http://plc.directory/" + DID_A,
    `http://pds.example.com/xrpc/com.atproto.repo.listRecords?repo=${DID_A}&collection=${LIKE}`,
    list({ collection: "app.bsky.graph.follow" }),
    list({ collection: "chat.bsky.convo.message" }),
    list({ reverse: "true" }),
    list({ repo: "alice.test" }),
    new URL("/xrpc/com.atproto.repo.getRecord?repo=x", PDS),
    new URL("/xrpc/com.atproto.server.createSession", PDS),
    "https://plc.directory/did:plc:short",
    `https://plc.directory/${DID_A}/log`,
    "https://example.com/.well-known/did.json?x=1",
    "https://user:pw@example.com/.well-known/did.json",
    "https://example.com/did.json",
    "file:///etc/passwd",
    // Exactly repo, collection, limit and maybe cursor, each once.
    `${list()}&collection=chat.bsky.convo.message`,
    `${list()}&repo=${fakeDid(1)}`,
    `${list()}&limit=100`,
    `${list({ cursor: "a" })}&cursor=b`,
    list({ rkeyStart: "x" }),
    list({ limit: "100000" }),
    list({ limit: "0" }),
    (() => {
      const u = list();
      u.searchParams.delete("limit");
      return u;
    })(),
  ];
  for (const u of refused) {
    await assert.rejects(repos.get(u), /not an allowed repo read/, String(u));
    assert.equal(allowedUrl(new URL(u)), false, String(u));
  }
  assert.equal(seen.length, 4);
  await assert.rejects(repos.get(list({ cursor: "fail" })), /500/);
  // The size cap.
  body = "x".repeat(4 * 1024 * 1024 + 1);
  await assert.rejects(repos.get(list()), /too large/);
});

test("the repo client over the real guard: a stub network underneath, the cap cut mid-stream, no custom port", async () => {
  const seen = [];
  let pulls = 0;
  const network = async (input, init) => {
    seen.push({ url: String(input?.url ?? input), redirect: init?.redirect ?? input?.redirect });
    if (String(input?.url ?? input).startsWith("https://big.")) {
      // 64 MiB, 1 MiB at a time, if anyone reads it all.
      return new Response(new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(1024 * 1024).fill(32)); if (pulls >= 64) c.close(); } }), { status: 200 });
    }
    return new Response(JSON.stringify(didDoc(DID_A)), { status: 200 });
  };
  const repos = publicRepos({ fetch: guardedRepoFetch({ fetch: network }) });
  // A made-up host the stub answers; nothing is resolved.
  assert.deepEqual(await repos.get("https://pds.test/.well-known/did.json"), didDoc(DID_A));
  assert.equal(seen[0].redirect, "error");
  await assert.rejects(repos.get("https://big.pds.test/.well-known/did.json"), /too large/i);
  assert.ok(pulls < 16, `cut after ${pulls} MiB`);
  await assert.rejects(repos.get("https://pds.test:8443/.well-known/did.json"), /port/i);
  assert.equal(seen.length, 2, "the custom port never reached the network");
  // (Private addresses are refused where the guard connects, which this stub stands in for; the next test has them.)
});

test("the guarded fetch refuses http:, private addresses and implicit redirects", async () => {
  const f = guardedRepoFetch();
  await assert.rejects(f("http://example.com/.well-known/did.json", { redirect: "error" }));
  for (const u of ["https://127.0.0.1/.well-known/did.json", "https://[::1]/.well-known/did.json", "https://10.0.0.1/.well-known/did.json", "https://169.254.169.254/.well-known/did.json"]) {
    await assert.rejects(f(u, { redirect: "error" }), (err) => /url policy|unicast/i.test(`${err.message} ${err.cause?.message}`), u);
  }
  await assert.rejects(f("https://127.0.0.1/.well-known/did.json"), /redirect/);
});
