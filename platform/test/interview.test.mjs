// The interview page's public half: sign-in, the carry to and from lefford, and what a stranger or a taken-over lefford can and cannot do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { BASE, MAX_BODY, RET_COOKIE, strictCsp } from "../src/interview.mjs";
import { BUCKET, DID_A, DID_B, ENV, request, signIn, testConfig, testPlatform } from "./fakes.mjs";

const APP = "interview";
const HOST = `https://${APP}.build.bitterbridge.net`;
const KEY = "k".repeat(40);
const TOKEN = "T".repeat(43);
const H = "A".repeat(43) + "=";
const mac = (key, parts) => createHmac("sha256", key).update(parts.join("\n")).digest("hex");
const UP = mac(KEY, ["lefford-to-aws"]);
const DOWN = mac(KEY, ["aws-to-lefford"]);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const body = (res) => JSON.parse(res.body);
const MANIFEST = JSON.stringify({ platform: 1, title: "The interview", uses: ["auth", "interview"] });

async function setup(over = {}) {
  const config = testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [DID_A] } } });
  const p = testPlatform({ config, manifest: null, env: { ...ENV, INTERVIEW_KEY_PARAM: "/apps/interview-key" }, ...over });
  p.s3.objects[`${BUCKET}/registry/${APP}.json`] = MANIFEST;
  p.ssm.params["/apps/interview-key"] = KEY;
  p.deps.interview = { gapMs: 0, polls: 3, sleep: async () => {} };
  const cookies = await signIn(p.db, p.clock, { app: APP });
  const hdr = { "x-akmon-app": APP };
  const page = (method, path, { c = cookies, headers = {}, b = "" } = {}) =>
    p.platform.handle(request({ method, path: `${BASE}/${path}`, cookies: c, body: b, headers: { ...hdr, ...(method === "GET" ? {} : { origin: HOST, "content-type": "application/x-www-form-urlencoded" }), ...headers } }));
  let nonce = 0;
  const signed = (path, b = "", { ts = p.clock.now(), n = `nonce-${++nonce}-abcdefghij`, sig } = {}) => {
    const buf = Buffer.from(b);
    return request({ method: "POST", path: `${BASE}/${path}`, body: b, headers: { ...hdr, origin: HOST, "x-iv-ts": String(ts), "x-iv-nonce": n, "x-iv-sig": sig ?? mac(UP, ["POST", `${BASE}/${path}`, String(ts), n, sha(buf)]) } });
  };
  // Lefford answering the next request it finds, as the bridge does.
  const lefford = (reply) => async () => {
    const got = body(await p.platform.handle(signed("lefford/pull")));
    for (const it of got.items) {
      const ok = it.sig === mac(DOWN, [it.id, it.did, it.exp, it.method, it.tail, sha(Buffer.from(it.body, "base64"))]);
      assert.ok(ok, "what lefford is handed is signed");
      const out = await reply(it);
      if (out) await p.platform.handle(signed("lefford/push", JSON.stringify({ id: it.id, ...out })));
    }
  };
  return { ...p, cookies, page, signed, lefford };
}
const quiet = (t) => t.mock.method(console, "log", () => {});
const html = (s) => Buffer.from(s).toString("base64");

test("not signed in: the same sign-in page for a good link and a wrong one, and it remembers which for ten minutes", async (t) => {
  quiet(t);
  const p = await setup();
  const a = await p.page("GET", `s/${TOKEN}`, { c: {} });
  const b = await p.page("GET", `s/${"x".repeat(43)}`, { c: {} });
  const c = await p.page("GET", "s/short", { c: {} });
  assert.equal(a.status, 200);
  assert.equal(a.body, c.body);
  assert.match(a.body, /Sign in with Bluesky/);
  assert.equal(a.body.replaceAll("bitterbridge", ""), a.body);
  assert.equal(a.cookies?.length, 1);
  assert.match(a.cookies[0], new RegExp(`^${RET_COOKIE}=${TOKEN}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$`));
  assert.equal(b.cookies?.length, 1);
  assert.equal(c.cookies, undefined, "a link of the wrong shape sets nothing");
  assert.match(a.headers["content-security-policy"], /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; base-uri 'none'; frame-ancestors 'none'; script-src 'sha256-[A-Za-z0-9+/=]+'; connect-src 'self'; img-src https:\/\/cdn\.bsky\.app$/);
  assert.equal(a.headers["cache-control"], "no-store");
});

test("signed in: the page is carried to lefford and its answer comes back with our headers", async (t) => {
  quiet(t);
  const p = await setup();
  const seen = [];
  p.deps.interview.sleep = p.lefford((it) => {
    seen.push(it);
    return { status: 200, csp: "default-src 'none'; style-src 'sha256-" + H + "'; form-action 'self'; frame-ancestors 'none'", body: html("<p>the page</p>") };
  });
  const r = await p.page("GET", `s/${TOKEN}`);
  assert.equal(r.status, 200);
  assert.equal(r.body, "<p>the page</p>");
  assert.equal(r.headers["content-security-policy"], "default-src 'none'; style-src 'sha256-" + H + "'; form-action 'self'; frame-ancestors 'none'");
  assert.equal(r.headers["x-frame-options"], "DENY");
  assert.equal(r.headers["referrer-policy"], "same-origin", "no-referrer makes browsers post forms with Origin: null, which we refuse");
  assert.equal(r.cookies, undefined);
  assert.deepEqual(seen.map((i) => [i.method, i.tail, i.did]), [["GET", `/${TOKEN}`, DID_A]]);
  assert.equal(await p.db.get(`iv#r#${seen[0].id}`, "r"), null, "the answer is deleted once fetched");
});

test("a form post carries its body; Origin must be exact, the link is the token, and it must be a form", async (t) => {
  quiet(t);
  const p = await setup();
  const got = [];
  p.deps.interview.sleep = p.lefford((it) => (got.push(it), { status: 303, body: "" }));
  const r = await p.page("POST", `s/${TOKEN}/go`, { b: "ph=ask1&do=next" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, `${BASE}/s/${TOKEN}`);
  assert.equal(Buffer.from(got[0].body, "base64").toString(), "ph=ask1&do=next");
  assert.equal(got[0].method, "POST");
  for (const origin of [undefined, "null", "https://other.build.bitterbridge.net", `${HOST}.evil.test`, "http://interview.build.bitterbridge.net"]) {
    const bad = await p.page("POST", `s/${TOKEN}/go`, { b: "x=1", headers: origin === undefined ? { origin: "" } : { origin } });
    assert.equal(bad.status, 403, String(origin));
  }
  assert.equal((await p.page("POST", `s/${TOKEN}/go`, { b: "{}", headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await p.page("POST", `s/${TOKEN}/go`, { b: "x".repeat(MAX_BODY + 1) })).status, 413);
});

test("nothing from lefford is taken as given: a redirect is always to the same link, a loose policy is replaced, an odd status is not shown", async (t) => {
  quiet(t);
  const p = await setup();
  const ask = async (out) => {
    p.deps.interview.sleep = p.lefford(() => out);
    return p.page("GET", `s/${TOKEN}`);
  };
  const r = await ask({ status: 303, csp: "default-src *", headers: { location: "https://evil.test" }, location: "https://evil.test", body: "" });
  assert.equal(r.headers.location, `${BASE}/s/${TOKEN}`);
  for (const csp of ["default-src 'none'; script-src 'unsafe-inline'", "default-src 'none'; img-src *", "default-src 'none'; connect-src https://evil.test", "default-src *", "", undefined, "default-src 'none'; " + "a".repeat(700)]) {
    const x = await ask({ status: 200, csp, body: html("x") });
    assert.equal(x.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'", String(csp));
  }
  const odd = await ask({ status: 302, body: "" });
  assert.equal(odd.status, 504);
  assert.doesNotMatch(odd.body, /302/);
});

test("lefford gone: the visitor gets a short, kind page and nothing is left waiting forever", async (t) => {
  quiet(t);
  const p = await setup();
  const r = await p.page("GET", `s/${TOKEN}`);
  assert.equal(r.status, 504);
  assert.match(r.body, /Nothing was lost/);
});

test("only the interview app, with the interview use; a session of a DID off the list is just the sign-in page", async (t) => {
  quiet(t);
  const p = await setup();
  p.s3.objects[`${BUCKET}/registry/night-shift.json`] = MANIFEST;
  const other = await p.platform.handle(request({ method: "GET", path: `${BASE}/s/${TOKEN}`, cookies: p.cookies, headers: { "x-akmon-app": "night-shift" } }));
  assert.equal(other.status, 404);
  p.s3.objects[`${BUCKET}/registry/${APP}.json`] = JSON.stringify({ platform: 1, title: "x", uses: ["auth"] });
  p.clock.advance(61);
  assert.equal((await p.page("GET", `s/${TOKEN}`)).status, 404);
  p.s3.objects[`${BUCKET}/registry/${APP}.json`] = MANIFEST;
  p.ssm.params[ENV.CONFIG_PARAM] = JSON.stringify(testConfig({ apps: { [APP]: { enabled: true, allowlist_dids: [DID_B] } } }));
  p.clock.advance(61);
  const off = await p.page("GET", `s/${TOKEN}`);
  assert.equal(off.status, 200);
  assert.match(off.body, /Sign in/);
});

test("resume: back to the link that was open, never anywhere else", async (t) => {
  quiet(t);
  const p = await setup();
  const ok = await p.page("GET", "resume", { headers: { cookie: "" }, c: { ...p.cookies, [RET_COOKIE]: TOKEN } });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.location, `${BASE}/s/${TOKEN}`);
  assert.match(ok.cookies[0], new RegExp(`^${RET_COOKIE}=; .*Max-Age=0`));
  for (const bad of ["https://evil.test", "../../x", `${TOKEN}/../x`, "a".repeat(44), ""]) {
    const r = await p.page("GET", "resume", { c: { ...p.cookies, [RET_COOKIE]: bad } });
    assert.equal(r.status, 200, bad);
    assert.equal(r.headers.location, undefined);
  }
  const out = await p.page("GET", "resume", { c: { [RET_COOKIE]: TOKEN } });
  assert.equal(out.status, 200);
  assert.match(out.body, /Sign in/);
});

test("strangers can't flood it: the sign-in page is limited per address and writes nothing else", async (t) => {
  quiet(t);
  const p = await setup();
  let last;
  for (let i = 0; i < 31; i++) last = await p.page("GET", `s/${TOKEN}`, { c: {} });
  assert.equal(last.status, 429);
  const posted = await p.page("POST", `s/${TOKEN}/go`, { c: {}, b: "a=1" });
  assert.ok([401, 429].includes(posted.status));
  assert.equal(await p.db.query("iv#q", { limit: 5 }).then((q) => q.length), 0, "nothing was queued for lefford");
});

test("lefford's calls: right key, near time, a nonce used once", async (t) => {
  quiet(t);
  const p = await setup();
  assert.equal((await p.platform.handle(p.signed("lefford/pull"))).status, 200);
  const replay = p.signed("lefford/pull", "", { n: "same-nonce-aaaaaaaaaa" });
  assert.equal((await p.platform.handle(replay)).status, 200);
  assert.equal((await p.platform.handle(replay)).status, 403, "the same call again");
  const t0 = p.clock.now();
  assert.equal((await p.platform.handle(p.signed("lefford/pull", "", { ts: t0 - 61 }))).status, 403);
  assert.equal((await p.platform.handle(p.signed("lefford/pull", "", { ts: t0 + 61 }))).status, 403);
  assert.equal((await p.platform.handle(p.signed("lefford/pull", "", { sig: "0".repeat(64) }))).status, 403);
  assert.equal((await p.platform.handle(p.signed("lefford/pull", "", { sig: "" }))).status, 403);
  const other = p.signed("lefford/pull");
  other.body = Buffer.from("{}");
  assert.equal((await p.platform.handle(other)).status, 403, "the body is part of what is signed");
  const wrongPath = p.signed("lefford/pull");
  wrongPath.path = `${BASE}/lefford/push`;
  assert.equal((await p.platform.handle(wrongPath)).status, 403, "so is the path");
  const down = p.signed("lefford/pull", "", { sig: mac(DOWN, ["POST", `${BASE}/lefford/pull`, String(t0), "nonce-x-abcdefghijk", sha(Buffer.alloc(0))]), n: "nonce-x-abcdefghijk" });
  assert.equal((await p.platform.handle(down)).status, 403, "a message made for the other direction is no good in this one");
  const noOrigin = p.signed("lefford/pull");
  delete noOrigin.headers.origin;
  assert.equal((await p.platform.handle(noOrigin)).status, 403);
});

test("a pull takes at most five, hands each over once, and leaves out what ran out", async (t) => {
  quiet(t);
  const p = await setup();
  const now = p.clock.now();
  for (let i = 0; i < 7; i++) await p.db.put({ pk: "iv#q", sk: `${String(now + 30 + i).padStart(12, "0")}#id${i}`, id: `id${i}aaaaaaaaaaaaaa`, did: DID_A, exp: now + 30 + i, method: "GET", tail: "/x", body: "", sig: "s", expires_at: now + 30 + i });
  const first = body(await p.platform.handle(p.signed("lefford/pull")));
  assert.equal(first.items.length, 5);
  const second = body(await p.platform.handle(p.signed("lefford/pull")));
  assert.equal(second.items.length, 2);
  assert.equal(body(await p.platform.handle(p.signed("lefford/pull"))).items.length, 0);
});

test("a push is checked, kept briefly, and the first answer for an id wins", async (t) => {
  quiet(t);
  const p = await setup();
  const id = "A".repeat(16);
  for (const bad of ["not json", JSON.stringify({ id: "short", status: 200, body: "" }), JSON.stringify({ id, status: "200", body: "" }), JSON.stringify({ id, status: 200, body: 5 }), JSON.stringify({ id, status: 200, body: "x".repeat(200001) })]) {
    assert.equal((await p.platform.handle(p.signed("lefford/push", bad))).status, 400);
  }
  assert.equal((await p.platform.handle(p.signed("lefford/push", JSON.stringify({ id, status: 200, body: "Zmly" })))).status, 204);
  await p.platform.handle(p.signed("lefford/push", JSON.stringify({ id, status: 404, body: "" })));
  const kept = await p.db.get(`iv#r#${id}`, "r");
  assert.equal(kept.status, 200);
  assert.equal(kept.expires_at, p.clock.now() + 60);
});

test("without the key the page is closed, and nothing is carried", async (t) => {
  quiet(t);
  const p = await setup({ env: { ...ENV } });
  assert.equal((await p.page("GET", `s/${TOKEN}`)).status, 503);
  assert.equal((await p.platform.handle(p.signed("lefford/pull"))).status, 503);
  const short = await setup();
  short.ssm.params["/apps/interview-key"] = "short";
  short.clock.advance(61);
  assert.equal((await short.page("GET", `s/${TOKEN}`)).status, 503);
});

test("nothing it says about a link depends on the link", async (t) => {
  quiet(t);
  const p = await setup();
  p.deps.interview.sleep = p.lefford((it) => (it.tail.startsWith(`/${TOKEN}`) ? { status: 200, body: html("<p>yes</p>") } : { status: 404, body: "" }));
  const r = await p.page("GET", `s/${TOKEN}`);
  assert.equal(r.status, 200);
  const w = await p.page("GET", `s/${"y".repeat(43)}`);
  assert.equal(w.status, 404);
  assert.ok(!JSON.stringify(w).includes(TOKEN));
});

test("a policy from lefford is passed only if it is nothing but none, self, hashes and data: for images", () => {
  const page = `default-src 'none'; style-src 'sha256-${H}'; script-src 'sha256-${H}'; img-src data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
  assert.equal(strictCsp(page), true);
  for (const bad of ["default-src 'none'; script-src evil.example", "default-src 'none'; script-src 'UNSAFE-INLINE'", "default-src 'none'; img-src HTTPS:", "default-src 'none'; script-src data:",
    "default-src 'none'; style-src 'self'; style-src 'self'", "default-src 'none'; ", "default-src 'none'; report-uri /x", "default-src 'none'; img-src *", "default-src 'none'; style-src 'sha256-short'",
    "default-src 'self'", "script-src 'none'; default-src 'none'", "default-src 'none'; connect-src 'self' https://x.test", "default-src 'none'\nscript-src 'self'"]) {
    assert.equal(strictCsp(bad), false, bad);
  }
});

test("a request from another site or a sibling build in the background is refused; his own page and a tap on the link are not", async (t) => {
  quiet(t);
  const p = await setup();
  p.deps.interview.sleep = p.lefford(() => ({ status: 200, body: html("x") }));
  const get = (h) => p.page("GET", `s/${TOKEN}`, { headers: h });
  assert.equal((await get({})).status, 200, "no Sec-Fetch headers: an old browser, passes");
  assert.equal((await get({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status, 200);
  assert.equal((await get({ "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status, 200, "typed or tapped from outside the browser");
  assert.equal((await get({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status, 200, "the tap on the link in a message");
  for (const h of [{ "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }, { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
    { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" }, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }]) {
    const r = await get(h);
    assert.equal(r.status, 403, JSON.stringify(h));
  }
  assert.equal((await p.db.query("iv#q", { limit: 5 })).length, 0, "none of those reached lefford");
  assert.equal((await p.page("GET", "resume", { headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" } })).status, 403);
  assert.equal((await p.page("POST", `s/${TOKEN}/go`, { b: "x=1", headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } })).status, 403);
});

test("sign out: the session is gone, the cookie cleared, and it needs his own page's post", async (t) => {
  quiet(t);
  const p = await setup();
  const bad = await p.page("POST", "signout", { headers: { origin: "https://other.build.bitterbridge.net" } });
  assert.equal(bad.status, 403);
  const r = await p.page("POST", "signout");
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, `${BASE}/resume`);
  assert.match(r.cookies[0], /Max-Age=0/);
  const after = await p.page("GET", `s/${TOKEN}`);
  assert.match(after.body, /Sign in/, "the old cookie no longer opens anything");
});

test("the sign-in form: its one script is pinned by hash, it may ask only this host, and pictures come only from Bluesky", async (t) => {
  quiet(t);
  const p = await setup();
  const r = await p.page("GET", `s/${TOKEN}`, { c: {} });
  const csp = r.headers["content-security-policy"];
  const scripts = [...r.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  assert.ok(csp.includes(`script-src 'sha256-${createHash("sha256").update(scripts[0]).digest("base64")}'`));
  assert.match(csp, /^default-src 'none'; .*connect-src 'self'; img-src https:\/\/cdn\.bsky\.app$/);
  assert.ok(!/unsafe|innerHTML|\son[a-z]+=/.test(csp + r.body.replace(scripts[0], "")) && !scripts[0].includes("innerHTML"));
  assert.match(r.body, /<input id=h name=handle [^>]*required>/);
  const signedIn = await p.page("GET", "resume");
  assert.ok(!signedIn.headers["content-security-policy"].includes("script-src"), "the page after it keeps the bare policy");
});
