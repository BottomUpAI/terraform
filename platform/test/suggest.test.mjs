// Handle suggestions for the login field: the route's checks, its limits (separate from the login's), what leaves
// (handle and displayName only, cleaned), hostile names, a slow or failing upstream, and that nothing typed is logged
// or stored. Nothing here touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { LOGIN_PATH } from "../src/app.mjs";
import { APP_MISSES_PER_MINUTE, IP_PER_MINUTE, addressKey, SUGGEST_PATH, TYPEAHEAD, cleanName, clean, normalizeQuery, publicTypeahead, thumbnail } from "../src/suggest.mjs";
import { APP, DOMAIN, ENV, SAME_SITE, request, testPlatform } from "./fakes.mjs";

const body = (res) => JSON.parse(res.body);
const PAGE = { "x-platform": "1" }; // what the game's own fetch sends
const ask = (platform, q, { headers, ...over } = {}) => platform.handle(request({ path: SUGGEST_PATH, query: q === undefined ? {} : { q }, headers: { ...PAGE, ...headers }, ...over }));
const actor = (handle, displayName, extra = {}) => ({ did: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz", handle, displayName, avatar: "https://cdn.bsky.app/x", labels: [], ...extra });

function fakeTypeahead(answer) {
  const t = {
    calls: [],
    async search(q) {
      t.calls.push(q);
      return typeof answer === "function" ? answer(q) : answer;
    },
  };
  return t;
}
function setup(answer = { actors: [actor("amy.test", "Amy")] }, opts) {
  const t = testPlatform(opts);
  t.deps.typeahead = fakeTypeahead(answer);
  return t;
}

test("an answer is at most 6 of {handle, displayName}, nothing else, in Bluesky's order", async () => {
  const actors = Array.from({ length: 10 }, (_, i) => actor(`user${i}.test`, `User ${i}`, { banner: "b", description: "secret", associated: {}, status: { x: 1 } }));
  const { platform } = setup({ actors });
  const res = await ask(platform, "user");
  assert.equal(res.status, 200);
  const b = body(res);
  assert.deepEqual(Object.keys(b), ["suggestions"]);
  assert.equal(b.suggestions.length, 6);
  assert.deepEqual(b.suggestions[0], { handle: "user0.test", displayName: "User 0" });
  for (const s of b.suggestions) assert.deepEqual(Object.keys(s).sort(), ["displayName", "handle"]);
  assert.ok(!res.body.includes("did:") && !res.body.includes("cdn.bsky.app"));
});

test("it needs no session and no origin header, and sets no CORS header", async () => {
  const { platform } = setup();
  const res = await ask(platform, "amy");
  assert.equal(res.status, 200);
  assert.equal(res.headers["access-control-allow-origin"], undefined);
  assert.equal(res.headers["cache-control"], "no-store");
});

test("what it sends upstream: the checked q alone, lowercased, with a leading @ dropped", async () => {
  const { platform, deps } = setup();
  await ask(platform, "  @AmY.Test ");
  assert.deepEqual(deps.typeahead.calls, ["amy.test"]);
});

test("bad q is an empty list and never reaches Bluesky", async () => {
  const { platform, deps } = setup();
  const bad = [undefined, "", "a", "@a", " a ", "x".repeat(65), "a b", "a/b", "a?b=1", "a&limit=100", "a#b", "ä.test", "a\u0000b", "@@ab", "-ab", ".ab", "ab%20cd", "../x", "a\nb", "é".repeat(5), "x".repeat(5000)];
  for (const q of bad) {
    const res = await ask(platform, q);
    assert.equal(res.status, 200, JSON.stringify(q));
    assert.deepEqual(body(res), { suggestions: [] }, JSON.stringify(q));
  }
  assert.deepEqual(deps.typeahead.calls, []);
  // Two characters is the least; an array (q=a&q=b) never gets through either.
  assert.equal(normalizeQuery("ab"), "ab");
  assert.equal(normalizeQuery(["ab"]), null);
  assert.equal(normalizeQuery({ toString: () => "ab" }), null);
});

test("hostile names: markup stays text; control, bidi, zero-width and separator characters are removed; lengths are capped", async () => {
  const long = "N".repeat(500);
  const { platform } = setup({
    actors: [
      actor("a1.test", '<img src=x onerror=alert(1)>"\'`'),
      actor("a2.test", "ev\u202eil\u2066x\u200b\u200d\ufeff\u2028\u2029\u0007\u0000end"),
      actor("a3.test", "line\r\nbreak\tand   spaces"),
      actor("a4.test", long),
      actor("a5.test", "😀".repeat(100)),
      actor("a6.test", { not: "a string" }),
    ],
  });
  const s = body(await ask(platform, "a")).suggestions;
  assert.equal(s.length, 0, "one character is too short");
  const out = body(await ask(platform, "aa")).suggestions;
  assert.equal(out[0].displayName, '<img src=x onerror=alert(1)>"\'`'); // data, not markup: the page uses textContent
  assert.equal(out[1].displayName, "evilx end");
  assert.ok(!/[\p{C}\p{Zl}\p{Zp}]/u.test(out[1].displayName));
  assert.equal(out[2].displayName, "line break and spaces");
  assert.equal(out[3].displayName.length, 64);
  assert.equal(Array.from(out[4].displayName).length, 64);
  assert.equal(out[5].displayName, "");
});

test("hostile handles are dropped, not repaired: markup, lookalikes, .invalid, too long, duplicates, non-objects", async () => {
  const { platform } = setup({
    actors: [
      actor("<script>.test", "x"),
      actor("ok.test", "Ok"),
      actor("OK.test", "Same handle again"),
      actor("handle.invalid", "failed verification"),
      actor("a".repeat(120) + ".test", "too long"),
      actor("exa mple.test", "space"),
      actor("ünï.test", "unicode"),
      actor(42, "number"),
      null,
      "string",
      [1],
      { handle: null },
      actor("fine.example.com", "Fine"),
    ],
  });
  const s = body(await ask(platform, "ok")).suggestions;
  assert.deepEqual(s, [{ handle: "ok.test", displayName: "Ok" }, { handle: "fine.example.com", displayName: "Fine" }]);
});

test("accounts that asked not to be shown or were taken down are left out; the guest list plays no part", async () => {
  const { platform } = setup({
    actors: [
      actor("hidden.test", "H", { labels: [{ val: "!no-unauthenticated" }] }),
      actor("gone.test", "G", { labels: [{ val: "!takedown" }] }),
      actor("shown.test", "S", { labels: [{ val: "porn" }] }),
    ],
  });
  assert.deepEqual(body(await ask(platform, "te")).suggestions, [{ handle: "shown.test", displayName: "S" }]);
});

test("it does not say who is on the guest list: an invited and a stranger's handle look the same, and no marker is added", async () => {
  const { platform } = setup({ actors: [actor("player-a.test", "A"), actor("stranger.test", "S")] });
  const res = await ask(platform, "pl");
  assert.deepEqual(body(res).suggestions, [{ handle: "player-a.test", displayName: "A" }, { handle: "stranger.test", displayName: "S" }]);
  assert.ok(!/invite|allow|guest|member/i.test(res.body));
});

test("wrong upstream shapes and failures are an empty list with status 200", async () => {
  const shapes = [null, "text", 5, [], {}, { actors: "no" }, { actors: null }];
  for (const answer of shapes) {
    const { platform } = setup(answer);
    const res = await ask(platform, "zz");
    assert.equal(res.status, 200);
    assert.deepEqual(body(res), { suggestions: [] });
  }
  for (const err of [new Error("boom"), Object.assign(new Error("x"), { name: "TimeoutError" })]) {
    const { platform } = setup(() => {
      throw err;
    });
    const res = await ask(platform, "zz");
    assert.equal(res.status, 200);
    assert.deepEqual(body(res), { suggestions: [] });
  }
  const none = testPlatform(); // no typeahead client at all
  assert.deepEqual(body(await ask(none.platform, "zz")), { suggestions: [] });
});

test("a failing upstream is not asked again for 15 s, whatever q; a good answer is kept for 30 s", async () => {
  let fail = true;
  const t = setup(() => {
    if (fail) throw new Error("down");
    return { actors: [actor("back.test", "Back")] };
  });
  await ask(t.platform, "ba");
  await ask(t.platform, "ba");
  await ask(t.platform, "other-q"); // a different q is held back too: the upstream is struggling
  assert.equal(t.deps.typeahead.calls.length, 1);
  fail = false;
  t.clock.advance(16);
  assert.equal(body(await ask(t.platform, "ba")).suggestions.length, 1);
  assert.equal(t.deps.typeahead.calls.length, 2);
  await ask(t.platform, "ba");
  t.clock.advance(20);
  await ask(t.platform, "ba");
  assert.equal(t.deps.typeahead.calls.length, 2);
  t.clock.advance(11);
  await ask(t.platform, "ba");
  assert.equal(t.deps.typeahead.calls.length, 3);
});

test("one visitor's two requests for one q at once share one upstream call", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const t = setup(async () => {
    await gate;
    return { actors: [actor("one.test", "One")] };
  });
  const both = Promise.all([ask(t.platform, "on"), ask(t.platform, "on")]);
  await new Promise((r) => setImmediate(r));
  release();
  const [a, b] = await both;
  assert.equal(t.deps.typeahead.calls.length, 1);
  assert.deepEqual(body(a), body(b));
});

test("an answer is kept 30 s, then asked for again; the cache holds at most 300 entries (and the per-app limit lets in far fewer in 30 s)", async () => {
  const t = setup((q) => ({ actors: [actor(`${q}.test`, q)] }));
  await ask(t.platform, "q0");
  t.clock.advance(29);
  await ask(t.platform, "q0");
  assert.equal(t.deps.typeahead.calls.length, 1);
  t.clock.advance(2);
  await ask(t.platform, "q0");
  assert.equal(t.deps.typeahead.calls.length, 2);
});

test("its own per-address limit: past it, an empty list (200) and no upstream call; another address is unaffected", async () => {
  const t = setup();
  for (let i = 0; i < IP_PER_MINUTE; i++) assert.equal(body(await ask(t.platform, `a${i}`)).suggestions.length, 1);
  const calls = t.deps.typeahead.calls.length;
  const over = await ask(t.platform, "over");
  assert.equal(over.status, 200);
  assert.deepEqual(body(over), { suggestions: [] });
  assert.equal(t.deps.typeahead.calls.length, calls);
  assert.equal(body(await ask(t.platform, "other", { ip: "192.0.2.99" })).suggestions.length, 1);
  t.clock.advance(61);
  assert.equal(body(await ask(t.platform, "later")).suggestions.length, 1);
});

test("the suggest counters never use up the login route's limit, and the login's never use up the suggest's", async () => {
  const t = setup();
  for (let i = 0; i < IP_PER_MINUTE + 5; i++) await ask(t.platform, `a${i}`);
  // The same address can still reach login, which has its own 10 a minute.
  const login = await t.platform.handle(request({ path: LOGIN_PATH, query: { handle: "player-a.test" } }));
  assert.notEqual(login.status, 429);
  const t2 = setup();
  for (let i = 0; i < 12; i++) await t2.platform.handle(request({ path: LOGIN_PATH, query: { handle: "player-a.test" } }));
  const lim = await t2.platform.handle(request({ path: LOGIN_PATH, query: { handle: "player-a.test" } }));
  assert.equal(lim.status, 429);
  assert.equal(body(await ask(t2.platform, "free")).suggestions.length, 1);
});

test("a per-app limit on upstream calls: many addresses can't make Bluesky work harder, and a visitor's cached answers cost nothing against it", async () => {
  const t = setup((q) => ({ actors: [actor(`${q}.test`, q)] }));
  const addr = (i) => `10.${i % 250}.${Math.floor(i / 250)}.1`;
  let served = 0;
  for (let i = 0; i < APP_MISSES_PER_MINUTE + 20; i++) {
    if (body(await ask(t.platform, `x${i}`, { ip: addr(i) })).suggestions.length) served++;
  }
  assert.equal(served, APP_MISSES_PER_MINUTE);
  assert.equal(t.deps.typeahead.calls.length, APP_MISSES_PER_MINUTE);
  // Past the limit, the visitor's own cached answer is still served; another visitor gets nothing for it.
  assert.equal(body(await ask(t.platform, "x0", { ip: addr(0) })).suggestions.length, 1);
  assert.equal(body(await ask(t.platform, "x0", { ip: "203.0.113.5" })).suggestions.length, 0);
  assert.deepEqual(body(await ask(t.platform, "never-asked", { ip: "203.0.113.6" })), { suggestions: [] });
  assert.equal(t.deps.typeahead.calls.length, APP_MISSES_PER_MINUTE);
});

test("an IPv6 address is counted by its /64", async () => {
  assert.equal(addressKey("192.0.2.10"), "192.0.2.10");
  assert.equal(addressKey("::ffff:192.0.2.10"), "192.0.2.10");
  assert.equal(addressKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), addressKey("2001:DB8:1:2::1"));
  assert.equal(addressKey("2001:db8:1:2::"), "2001:db8:1:2:0:0:0:0".split(":").slice(0, 4).join(":") + "::/64");
  assert.notEqual(addressKey("2001:db8:1:2::1"), addressKey("2001:db8:1:3::1"));
  const t = setup();
  for (let i = 0; i < IP_PER_MINUTE; i++) await ask(t.platform, `v${i}`, { ip: `2001:db8:1:2:${i.toString(16)}::1` });
  assert.deepEqual(body(await ask(t.platform, "over", { ip: "2001:db8:1:2:ffff::9" })), { suggestions: [] });
  assert.equal(body(await ask(t.platform, "fine", { ip: "2001:db8:1:3::9" })).suggestions.length, 1);
});

test("without X-Platform: 1, or with DOMAIN unset, an empty list", async () => {
  const t = setup();
  const bare = await t.platform.handle(request({ path: SUGGEST_PATH, query: { q: "amy" } }));
  assert.deepEqual(body(bare), { suggestions: [] });
  assert.equal(t.deps.typeahead.calls.length, 0);
  const noDomain = setup(undefined, { env: { ...ENV, DOMAIN: undefined } });
  const res = await ask(noDomain.platform, "amy");
  assert.ok(res.status === 200 ? body(res).suggestions.length === 0 : true);
  assert.equal(noDomain.deps.typeahead.calls.length, 0);
});

test("a Db failure at the limiter is an empty list, and Bluesky isn't asked", async () => {
  const t = setup();
  t.db.addWithCaps = async () => {
    throw new Error("table down");
  };
  const res = await ask(t.platform, "amy");
  assert.equal(res.status, 200);
  assert.deepEqual(body(res), { suggestions: [] });
  assert.equal(t.deps.typeahead.calls.length, 0);
});

test("no address, no answer: nothing to count against, so no upstream call", async () => {
  const t = setup();
  const res = await ask(t.platform, "amy", { ip: null });
  assert.deepEqual(body(res), { suggestions: [] });
  assert.equal(t.deps.typeahead.calls.length, 0);
});

test("a page on another site gets an empty list; the app's own origin is fine", async () => {
  const t = setup();
  assert.deepEqual(body(await ask(t.platform, "amy", { headers: { origin: "https://evil.example" } })), { suggestions: [] });
  assert.deepEqual(body(await ask(t.platform, "amy", { headers: { origin: `https://other-app.${DOMAIN}` } })), { suggestions: [] });
  assert.equal(body(await ask(t.platform, "amy", { headers: SAME_SITE })).suggestions.length, 1);
  assert.equal(t.deps.typeahead.calls.length, 1);
});

test("nobody learns what another visitor typed: a q someone else asked is not answered from the cache, whatever the counters say", async () => {
  const t = setup((q) => ({ actors: [actor(`${q}.test`, q)] }));
  await ask(t.platform, "alice", { ip: "192.0.2.1" });
  assert.equal(t.deps.typeahead.calls.length, 1);
  await ask(t.platform, "alice", { ip: "192.0.2.2" }); // another visitor: its own upstream call, not alice's cached answer
  assert.equal(t.deps.typeahead.calls.length, 2);
  // With the app's upstream allowance spent, a q only another visitor asked gets nothing, same as a q nobody asked.
  for (let i = 0; i < APP_MISSES_PER_MINUTE; i++) await ask(t.platform, `fill${i}`, { ip: `10.1.${i % 250}.${Math.floor(i / 250)}` });
  const asked = body(await ask(t.platform, "alice", { ip: "192.0.2.3" }));
  const never = body(await ask(t.platform, "zebra", { ip: "192.0.2.4" }));
  assert.deepEqual(asked, never);
  assert.deepEqual(asked, { suggestions: [] });
});

test("a bad body from Bluesky does not switch suggestions off; a failing status does", async () => {
  const bad = setup({ nope: 1 });
  await ask(bad.platform, "aa");
  await ask(bad.platform, "bb");
  assert.equal(bad.deps.typeahead.calls.length, 2);
  const t = testPlatform();
  t.deps.typeahead = publicTypeahead({ fetch: async () => new Response("{not json", { status: 200 }) });
  assert.deepEqual(body(await ask(t.platform, "aa")), { suggestions: [] });
  const t2 = testPlatform();
  let calls = 0;
  t2.deps.typeahead = publicTypeahead({ fetch: async () => { calls++; return new Response("{}", { status: 429 }); } });
  await ask(t2.platform, "aa");
  await ask(t2.platform, "bb");
  assert.equal(calls, 1);
});

test("the platform's off switches apply: closed, app disabled, no origin secret, unknown app; and only GET", async () => {
  const closed = setup(undefined, { config: { platform_enabled: false, apps: {} } });
  assert.equal((await ask(closed.platform, "amy")).status, 503);
  assert.equal(closed.deps.typeahead.calls.length, 0);
  const off = setup(undefined, { config: { platform_enabled: true, apps: { [APP]: { enabled: false, allowlist_dids: [] } } } });
  assert.equal((await ask(off.platform, "amy")).status, 410);
  assert.equal(off.deps.typeahead.calls.length, 0);
  const t = setup();
  assert.equal((await ask(t.platform, "amy", { headers: { "x-origin-verify": "wrong" } })).status, 403);
  assert.equal((await ask(t.platform, "amy", { headers: { "x-akmon-app": "no-such-app" } })).status, 404);
  assert.equal((await t.platform.handle(request({ method: "POST", path: SUGGEST_PATH, headers: SAME_SITE, query: { q: "amy" } }))).status, 405);
  assert.equal(t.deps.typeahead.calls.length, 0);
});

test("an app that doesn't use login has no such route", async () => {
  const manifest = JSON.stringify({ ...JSON.parse(testPlatform().deps.s3.objects[`${"apps.build.bitterbridge.net"}/registry/${APP}.json`]), uses: [] });
  const t = setup(undefined, { manifest });
  const res = await ask(t.platform, "amy");
  assert.ok([404, 503].includes(res.status));
  assert.equal(t.deps.typeahead.calls.length, 0);
});

test("nothing typed or returned is logged or put in the Db", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(l));
  const s = setup({ actors: [actor("secret-handle.test", "Secret Name")] });
  await ask(s.platform, "secret-handle");
  await ask(s.platform, "nothing-here");
  const logged = lines.join("\n");
  assert.ok(lines.length >= 2);
  for (const needle of ["secret-handle", "Secret Name", "nothing-here", "192.0.2.10"]) assert.ok(!logged.includes(needle), needle);
  assert.ok(logged.includes(SUGGEST_PATH));
  const items = [...(await s.db.scan({ pkPrefix: "rate#" })), ...(await s.db.scan({ pkPrefix: "app#" })), ...(await s.db.scan({ pkPrefix: "session#" }))];
  assert.ok(items.length >= 2, "the hashed counters are there");
  const stored = JSON.stringify(items);
  for (const needle of ["secret-handle", "Secret Name", "nothing-here", "192.0.2.10"]) assert.ok(!stored.includes(needle), needle);
});

// --- the real upstream client, against a local server ------------------------------------------------------

function server(handler) {
  return new Promise((resolve) => {
    const s = createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ s, base: `http://127.0.0.1:${s.address().port}/xrpc/x` }));
  });
}

test("the client asks only the fixed host, with q and limit, and refuses to follow a redirect", async () => {
  assert.equal(new URL(TYPEAHEAD).host, "public.api.bsky.app");
  const seen = [];
  const f = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify({ actors: [] }), { status: 200 });
  };
  await publicTypeahead({ fetch: f }).search("amy&limit=100#x");
  assert.equal(seen[0].url, "https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead?q=amy%26limit%3D100%23x&limit=10");
  assert.equal(seen[0].init.redirect, "error");
  assert.equal(seen[0].init.method, "GET");
  assert.equal(Object.keys(seen[0].init.headers).join(), "accept");
});

test("the client gives up on a slow upstream, refuses a non-200, and cuts off a huge answer", async () => {
  const slow = await server(() => {});
  const t0 = Date.now();
  await assert.rejects(publicTypeahead({ base: slow.base, timeoutMs: 150 }).search("amy"));
  assert.ok(Date.now() - t0 < 2000);
  slow.s.closeAllConnections();
  slow.s.close();

  const err = await server((_q, r) => r.writeHead(500).end("{}"));
  await assert.rejects(publicTypeahead({ base: err.base }).search("amy"));
  err.s.close();

  const redirect = await server((_q, r) => r.writeHead(302, { location: "http://127.0.0.1:1/" }).end());
  await assert.rejects(publicTypeahead({ base: redirect.base }).search("amy"));
  redirect.s.close();

  // No content-length: the cap counts bytes as they arrive.
  const huge = await server((_q, r) => {
    r.writeHead(200, { "content-type": "application/json" });
    r.write('{"actors":[{"handle":"a.test","displayName":"');
    const chunk = "x".repeat(64 * 1024);
    let n = 0;
    const iv = setInterval(() => {
      if (r.destroyed || ++n > 200) return clearInterval(iv);
      r.write(chunk);
    }, 1);
    r.on("close", () => clearInterval(iv));
  });
  await assert.rejects(publicTypeahead({ base: huge.base }).search("amy"), /too large/);
  huge.s.closeAllConnections();
  huge.s.close();

  const ok = await server((_q, r) => r.writeHead(200).end('{"actors":[{"handle":"a.test"}]}'));
  assert.deepEqual(await publicTypeahead({ base: ok.base }).search("amy"), { actors: [{ handle: "a.test" }] });
  ok.s.close();
});

test("a hanging upstream through the route is an empty list within the timeout, not an error", async () => {
  const slow = await server(() => {});
  const t = testPlatform();
  t.deps.typeahead = publicTypeahead({ base: slow.base, timeoutMs: 200 });
  const t0 = Date.now();
  const res = await ask(t.platform, "amy");
  assert.equal(res.status, 200);
  assert.deepEqual(body(res), { suggestions: [] });
  assert.ok(Date.now() - t0 < 2000);
  slow.s.closeAllConnections();
  slow.s.close();
});

test("cleanName and clean on their own", () => {
  assert.equal(cleanName("  a\u200bb  "), "ab");
  assert.equal(cleanName(undefined), "");
  assert.equal(cleanName("\u202e\u202e"), "");
  // Names that look empty or stack accents without end.
  for (const blank of ["\u3164", "\u115f\u1160", "\u2800\u2800", "\uffa0 \u3164"]) assert.equal(cleanName(blank), "", JSON.stringify(blank));
  assert.equal(cleanName("x" + "\u0301".repeat(500)), "x\u0301\u0301");
  assert.deepEqual(clean({ actors: [] }), []);
  assert.throws(() => clean({}));
});

const DID = "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz";
const PIC = `https://cdn.bsky.app/img/avatar/plain/${DID}/bafkreihwihm6kpd6zuwhhlro75p5qks5qtrcu55jp3gddbfjsieiv7wuka`;

test("a thumbnail address is Bluesky's own shape or nothing", () => {
  assert.equal(thumbnail(PIC), PIC.replace("/avatar/", "/avatar_thumbnail/"));
  assert.equal(thumbnail(`${PIC}@jpeg`), `${PIC}@jpeg`.replace("/avatar/", "/avatar_thumbnail/"));
  for (const bad of [undefined, 7, "", "https://cdn.bsky.app/x", PIC.replace("cdn.bsky.app", "cdn.bsky.app.evil.example"), PIC.replace("https", "http"), `${PIC}?x=1`, `${PIC}/../a`, `${PIC}" onerror="x`, PIC + "a".repeat(400)])
    assert.equal(thumbnail(bad), undefined, String(bad).slice(0, 60));
});

test("pictures go to the interview page's form alone; every other app still gets two fields", () => {
  const answer = { actors: [actor("amy.test", "Amy", { avatar: PIC }), actor("bob.test", "Bob")] };
  assert.deepEqual(clean(answer, true), [{ handle: "amy.test", displayName: "Amy", avatar: thumbnail(PIC) }, { handle: "bob.test", displayName: "Bob" }]);
  assert.deepEqual(clean(answer), [{ handle: "amy.test", displayName: "Amy" }, { handle: "bob.test", displayName: "Bob" }]);
});
