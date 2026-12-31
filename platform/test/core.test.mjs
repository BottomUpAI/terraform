import { test } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { CEILINGS, appSettings, dataStatus, loadConfig, loadManifest } from "../src/config.mjs";
import { REASONS, log, setLogKey } from "../src/log.mjs";
import { playerPk } from "../src/app.mjs";
import { rateKey } from "../src/ratelimit.mjs";
import {
  APP,
  BUCKET,
  DID_A,
  DID_B,
  ENV,
  NIGHT_SHIFT_MANIFEST,
  ORIGIN_SECRET,
  SAME_SITE,
  fakeS3,
  fakeSsm,
  fixedClock,
  request as baseRequest,
  signIn,
  testConfig,
  testPlatform,
} from "./fakes.mjs";

const body = (res) => JSON.parse(res.body);
// The platform's own /v1/me answers more than these tests need, so they use a test route.
const WHOAMI = "/_platform/v1/whoami";
const request = (o = {}) => baseRequest({ path: WHOAMI, ...o });
const quietly = (t) => t.mock.method(console, "log", () => {});

// A platform with one open route, one auth route, and one mutating auth route.
function withRoutes(opts) {
  const p = testPlatform(opts);
  p.platform.route("GET", "/_platform/v1/ping", async (req) => ({ status: 200, body: { app: req.app } }), { auth: false });
  p.platform.route("GET", WHOAMI, async (req) => ({ status: 200, body: { did: req.player.did } }), { auth: true });
  p.platform.route("POST", "/_platform/v1/store/:key", async (req) => ({ status: 200, body: { key: req.params.key } }), {
    auth: true,
    mutating: true,
  });
  return p;
}

// --- The order of checks -------------------------------------------------------

test("missing origin secret is 403", async (t) => {
  quietly(t);
  const { platform, ssm } = withRoutes();
  const noHeader = request({ path: "/_platform/v1/ping" });
  delete noHeader.headers["x-origin-verify"];
  let r = await platform.handle(noHeader);
  assert.equal(r.status, 403);
  assert.equal(r.headers["content-type"], "application/json");
  assert.equal(typeof body(r).error, "string");
  r = await platform.handle(request({ path: "/_platform/v1/ping", headers: { "x-origin-verify": "wrong" } }));
  assert.equal(r.status, 403);
  // The secret itself, one character longer, is not the secret.
  r = await platform.handle(request({ path: "/_platform/v1/ping", headers: { "x-origin-verify": `${ssm.params[ENV.ORIGIN_SECRET_PARAM]}x` } }));
  assert.equal(r.status, 403);
  r = await platform.handle(request({ path: "/_platform/v1/ping" }));
  assert.equal(r.status, 200);
  assert.equal(r.headers.server, undefined);
});

test("origin secret unreadable is 503", async (t) => {
  quietly(t);
  const { platform, ssm } = withRoutes();
  ssm.params[ENV.ORIGIN_SECRET_PARAM] = new Error("throttled");
  const r = await platform.handle(request({ path: "/_platform/v1/ping" }));
  assert.equal(r.status, 503);
});

test("config unreadable is 503", async (t) => {
  quietly(t);
  for (const bad of [new Error("access denied"), "{not json", JSON.stringify({ apps: {} }), JSON.stringify({ platform_enabled: "yes", apps: {} })]) {
    const { platform, ssm } = withRoutes();
    ssm.params[ENV.CONFIG_PARAM] = bad;
    const r = await platform.handle(request({ path: "/_platform/v1/ping" }));
    assert.equal(r.status, 503);
    assert.deepEqual(body(r), { error: "platform unavailable" });
  }
});

test("platform flag off is 503", async (t) => {
  quietly(t);
  const { platform } = withRoutes({ config: testConfig({ platform_enabled: false }) });
  const r = await platform.handle(request({ path: "/_platform/v1/ping" }));
  assert.equal(r.status, 503);
  assert.deepEqual(body(r), { error: "closed" });
});

test("not an app is 404", async (t) => {
  quietly(t);
  const { platform } = withRoutes();
  for (const app of ["other-app", "", "Night-Shift", "night_shift", "-x", "a", "x".repeat(33), "../registry"]) {
    const r = await platform.handle(request({ path: "/_platform/v1/ping", headers: { "x-akmon-app": app } }));
    assert.equal(r.status, 404, app);
  }
  const missing = request({ path: "/_platform/v1/ping" });
  delete missing.headers["x-akmon-app"];
  assert.equal((await platform.handle(missing)).status, 404);
});

test("invalid registry manifest is 404", async (t) => {
  quietly(t);
  const bad = JSON.stringify({ platform: 2, title: "Night Shift", uses: ["auth"] });
  for (const manifest of [bad, "{oops", Buffer.alloc(40 * 1024, 0x20)]) {
    const { platform } = withRoutes({ manifest });
    const r = await platform.handle(request({ path: "/_platform/v1/ping" }));
    assert.equal(r.status, 404);
  }
  const { platform, s3 } = withRoutes();
  delete s3.objects[`${BUCKET}/registry/${APP}.json`];
  const r = await platform.handle(request({ path: "/_platform/v1/ping" }));
  assert.equal(r.status, 404);
  assert.deepEqual(body(r), { error: "not found" });
});

test("registry read error is 503", async (t) => {
  quietly(t);
  const { platform, s3 } = withRoutes();
  const key = `${BUCKET}/registry/${APP}.json`;
  const good = s3.objects[key];
  s3.objects[key] = Object.assign(new Error("slow down"), { name: "SlowDown", $metadata: { httpStatusCode: 503 } });
  const r = await platform.handle(request({ path: "/_platform/v1/ping" }));
  assert.equal(r.status, 503);
  assert.deepEqual(body(r), { error: "platform unavailable" });
  // The failure is not cached: the next request reads again and succeeds.
  s3.objects[key] = good;
  assert.equal((await platform.handle(request({ path: "/_platform/v1/ping" }))).status, 200);
});

test("disabled app is 410", async (t) => {
  quietly(t);
  const config = testConfig();
  config.apps[APP].enabled = false;
  const { platform } = withRoutes({ config });
  const r = await platform.handle(request({ path: "/_platform/v1/ping" }));
  assert.equal(r.status, 410);
  assert.deepEqual(body(r), { error: "closed" });
});

test("app comes from x-akmon-app only", async (t) => {
  quietly(t);
  const { platform } = withRoutes();
  const r = await platform.handle(
    request({ path: "/_platform/v1/ping", query: { app: "other" }, body: JSON.stringify({ app: "other" }), headers: { "content-type": "application/json" } }),
  );
  assert.equal(r.status, 200);
  assert.deepEqual(body(r), { app: APP });
});

test("state-changing call without X-Platform is 403", async (t) => {
  quietly(t);
  const { platform, db, clock } = withRoutes();
  const cookies = await signIn(db, clock);
  const path = "/_platform/v1/store/notes";
  let r = await platform.handle(request({ method: "POST", path, cookies, headers: { origin: SAME_SITE.origin } }));
  assert.equal(r.status, 403);
  r = await platform.handle(request({ method: "POST", path, cookies, headers: { ...SAME_SITE, "x-platform": "true" } }));
  assert.equal(r.status, 403);
  r = await platform.handle(request({ method: "POST", path, cookies, headers: SAME_SITE }));
  assert.equal(r.status, 200);
  assert.deepEqual(body(r), { key: "notes" });
});

test("sibling Origin is 403", async (t) => {
  quietly(t);
  const { platform, db, clock } = withRoutes();
  const cookies = await signIn(db, clock);
  for (const origin of ["https://evil.build.bitterbridge.net", "http://night-shift.build.bitterbridge.net", "https://night-shift.build.bitterbridge.net.evil.test", "null"]) {
    const r = await platform.handle(request({ method: "POST", path: "/_platform/v1/store/notes", cookies, headers: { ...SAME_SITE, origin } }));
    assert.equal(r.status, 403, origin);
  }
});

test("missing Origin is 403", async (t) => {
  quietly(t);
  const { platform, db, clock } = withRoutes();
  const cookies = await signIn(db, clock);
  const r = await platform.handle(request({ method: "POST", path: "/_platform/v1/store/notes", cookies, headers: { "x-platform": "1" } }));
  assert.equal(r.status, 403);
});

test("a POST route can't opt out of the Origin check", async (t) => {
  quietly(t);
  const { platform } = testPlatform();
  platform.route("POST", "/_platform/v1/open", async () => ({ status: 200, body: {} }), { auth: false, mutating: false });
  const r = await platform.handle(request({ method: "POST", path: "/_platform/v1/open" }));
  assert.equal(r.status, 403);
});

test("a session from another app is 401", async (t) => {
  quietly(t);
  const { platform, db, clock } = withRoutes();
  const cookies = await signIn(db, clock, { app: "other-app" });
  const r = await platform.handle(request({ cookies }));
  assert.equal(r.status, 401);
  assert.equal((await platform.handle(request())).status, 401, "no cookie");
  assert.equal((await platform.handle(request({ cookies: { "__Host-akmon_session": "made-up" } }))).status, 401, "unknown cookie");
});

test("expired session is 401", async (t) => {
  quietly(t);
  const { platform, db, clock } = withRoutes();
  const cookies = await signIn(db, clock, { ttl: 60 });
  let r = await platform.handle(request({ cookies }));
  assert.equal(r.status, 200);
  assert.deepEqual(body(r), { did: DID_A });
  clock.advance(60);
  r = await platform.handle(request({ cookies }));
  assert.equal(r.status, 401);
});

test("121st request in a minute is 429", async (t) => {
  quietly(t);
  const { platform, db, clock } = withRoutes();
  clock.set(1_800_000_000 - (1_800_000_000 % 60)); // the start of a minute
  const a = await signIn(db, clock);
  const b = await signIn(db, clock, { cookie: "cookie-value-2", did: DID_B });
  for (let i = 0; i < 120; i++) assert.equal((await platform.handle(request({ cookies: a }))).status, 200, `request ${i + 1}`);
  const r = await platform.handle(request({ cookies: a }));
  assert.equal(r.status, 429);
  assert.equal(typeof body(r).error, "string");
  // Per player: another player is not limited.
  assert.equal((await platform.handle(request({ cookies: b }))).status, 200);
  // The next minute starts over.
  clock.advance(60);
  assert.equal((await platform.handle(request({ cookies: a }))).status, 200);
});

test("11th login from one IP in a minute is 429", async (t) => {
  quietly(t);
  const login = "/_platform/v1/auth/login";
  // The limit sits on the path, before the route (auth.mjs) runs, whatever it answers.
  const { platform, db, clock } = withRoutes();
  clock.set(1_800_000_000 - (1_800_000_000 % 60));
  for (let i = 0; i < 10; i++) {
    const r = await platform.handle(request({ path: login, ip: "2001:db8::7" }));
    assert.notEqual(r.status, 429, `login ${i + 1}`);
  }
  assert.equal((await platform.handle(request({ path: login, ip: "2001:db8::7" }))).status, 429);
  assert.notEqual((await platform.handle(request({ path: login, ip: "198.51.100.4" }))).status, 429, "another IP");
  // Raw IPs are never stored: the counter's key is a keyed hash of the IP.
  const items = (await Promise.all(["2001:db8::7", "198.51.100.4"].map((ip) => db.query(rateKey("ip", ip, ORIGIN_SECRET))))).flat();
  assert.ok(items.length > 0, "the limiter stored counters");
  const dump = JSON.stringify(items);
  assert.ok(!dump.includes("2001:db8") && !dump.includes("198.51.100.4"));
});

test("a limiter that can't count refuses", async (t) => {
  quietly(t);
  const { platform, db, clock } = withRoutes();
  const cookies = await signIn(db, clock);
  db.addWithCaps = async () => {
    throw new Error("throttled");
  };
  assert.equal((await platform.handle(request({ cookies }))).status, 503);
  assert.equal((await platform.handle(request({ path: "/_platform/v1/auth/login" }))).status, 503);
});

test("log drops unknown fields", (t) => {
  const lines = [];
  t.mock.method(console, "log", (s) => lines.push(s));
  setLogKey(ORIGIN_SECRET);
  log({ app: "a", prompt: "x", posts: ["p"] });
  log({ at: "2026-12-22T00:00:00.000Z", app: "a", did: DID_A, call: "GET /x", status: 200, ms: 3, cost_usd: 0.01, outcome: "ok", handle: "h", who: "forged" });
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), { app: "a" });
  assert.deepEqual(Object.keys(JSON.parse(lines[1])).sort(), ["app", "at", "call", "cost_usd", "ms", "outcome", "status", "who"]);
  assert.notEqual(JSON.parse(lines[1]).who, "forged");
});

test("a DID is never logged: a keyed per-day pseudonym stands in, or nothing without the key", (t) => {
  const lines = [];
  t.mock.method(console, "log", (s) => lines.push(JSON.parse(s)));
  const day1 = "2026-12-22T01:00:00.000Z";
  const day2 = "2026-12-23T01:00:00.000Z";
  setLogKey(ORIGIN_SECRET);
  log({ at: day1, did: DID_A });
  log({ at: day1.replace("01:", "23:"), did: DID_A });
  log({ at: day1, did: DID_B });
  log({ at: day2, did: DID_A });
  setLogKey("another-origin-secret-0123456789");
  log({ at: day1, did: DID_A });
  setLogKey(null);
  log({ at: day1, did: DID_A });
  log({ at: day1, call: `GET ${DID_A}`, outcome: `failed for ${DID_B}` });
  const [a1, a1b, b1, a2, other, none, text] = lines;
  assert.match(a1.who, /^[0-9a-f]{12}$/);
  assert.equal(a1.who, a1b.who, "one player, one day: the same");
  assert.notEqual(a1.who, b1.who);
  assert.notEqual(a1.who, a2.who, "the next day differs");
  assert.notEqual(a1.who, other.who, "another key differs");
  // Anyone with the logs and the public DID list, but not the key, can't recompute it.
  for (const guess of [createHash("sha256").update(DID_A).digest("hex"), createHash("sha256").update(`2026-12-22\0${DID_A}`).digest("hex")]) {
    assert.ok(!guess.startsWith(a1.who));
  }
  assert.equal(none.who, undefined);
  assert.equal(text.call, "GET [did]");
  assert.equal(text.outcome, "failed for [did]");
  assert.ok(!JSON.stringify(lines).includes("did:plc"));
  log({ reason: `failed for player-a.test ${DID_A}` });
  assert.equal(lines.at(-1).reason, "internal", "a reason outside the table is never text");
});

test("a worker that crashes is logged with its pseudonym and its fixed code, never the error's text", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (s) => lines.push(s));
  const { platform } = withRoutes();
  platform.worker("boom", async () => {
    throw new Error(`crash for ${DID_A} player-a.test`);
  });
  await platform.work({ worker: "boom", did: DID_A });
  await platform.work({ worker: "ai", did: DID_A, app: APP, job: "missing" });
  assert.equal(lines.length >= 1, true);
  const all = lines.join("\n");
  assert.ok(!all.includes(DID_A) && !all.includes("player-a.test") && !all.includes("crash for"));
  const first = JSON.parse(lines[0]);
  assert.equal(first.outcome, "error");
  assert.match(first.who, /^[0-9a-f]{12}$/);
});

// --- More of the core ----------------------------------------------------------

test("each request is logged with only the whitelisted fields", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (s) => lines.push(s));
  const { platform, db, clock } = withRoutes();
  const cookies = await signIn(db, clock);
  await platform.handle(request({ cookies, query: { prompt: "secret" } }));
  const line = JSON.parse(lines.at(-1));
  assert.deepEqual(Object.keys(line).sort(), ["app", "at", "call", "ms", "status", "who"]);
  assert.equal(line.app, APP);
  assert.match(line.who, /^[0-9a-f]{12}$/);
  assert.ok(!lines.at(-1).includes(DID_A));
  assert.equal(line.call, `GET ${WHOAMI}`);
  assert.equal(line.status, 200);
});

test("unknown route is 404, wrong method 405, a throwing route 500", async (t) => {
  quietly(t);
  const { platform } = withRoutes();
  platform.route("GET", "/_platform/v1/boom", async () => {
    throw new Error("boom with details");
  });
  assert.equal((await platform.handle(request({ path: "/_platform/v1/nope" }))).status, 404);
  assert.equal((await platform.handle(request({ method: "DELETE", path: "/_platform/v1/ping", headers: SAME_SITE }))).status, 405);
  const r = await platform.handle(request({ path: "/_platform/v1/boom" }));
  assert.equal(r.status, 500);
  assert.ok(!r.body.includes("details"));
  platform.route("GET", "/_platform/v1/nothing", async () => undefined);
  assert.equal((await platform.handle(request({ path: "/_platform/v1/nothing" }))).status, 500);
});

test("playerPk", () => {
  assert.equal(playerPk(APP, DID_A), `app#${APP}/player#${DID_A}`);
});

test("appSettings: config caps, never past the ceilings; an absent app has none", () => {
  const config = testConfig();
  config.apps["big"] = { enabled: false, allowlist_dids: [DID_A], caps: { ai_usd_per_app_month: 999, ai_usd_per_player_day: 99 } };
  const s = appSettings(config, APP);
  assert.equal(s.enabled, true);
  assert.ok(s.allowlist instanceof Set && s.allowlist.has(DID_A) && s.allowlist.has(DID_B));
  assert.deepEqual(s.caps, { app_month_usd: 10, player_day_usd: 1 });
  const big = appSettings(config, "big");
  assert.equal(big.enabled, false);
  assert.deepEqual(big.caps, { app_month_usd: CEILINGS.app_month_usd, player_day_usd: CEILINGS.player_day_usd });
  for (const name of ["absent", "constructor", "__proto__"]) {
    const none = appSettings(config, name);
    assert.equal(none.enabled, true);
    assert.equal(none.allowlist.size, 0);
    assert.deepEqual(none.caps, { app_month_usd: 0, player_day_usd: 0 });
  }
});

test("appSettings: an app the config names without a cap has the household budget, not zero", () => {
  const config = testConfig();
  const full = { app_month_usd: CEILINGS.app_month_usd, player_day_usd: CEILINGS.player_day_usd };
  config.apps["plain"] = { enabled: true, allowlist_dids: [DID_A] };
  config.apps["empty"] = { enabled: true, allowlist_dids: [DID_A], caps: {} };
  config.apps["one"] = { enabled: true, allowlist_dids: [DID_A], caps: { ai_usd_per_player_day: 2 } };
  config.apps["zero"] = { enabled: true, allowlist_dids: [DID_A], caps: { ai_usd_per_app_month: 0, ai_usd_per_player_day: 0 } };
  config.apps["odd"] = { enabled: true, allowlist_dids: [DID_A], caps: { ai_usd_per_app_month: "5", ai_usd_per_player_day: null } };
  assert.deepEqual(appSettings(config, "plain").caps, full);
  assert.deepEqual(appSettings(config, "empty").caps, full);
  assert.deepEqual(appSettings(config, "one").caps, { app_month_usd: CEILINGS.app_month_usd, player_day_usd: 2 });
  assert.deepEqual(appSettings(config, "zero").caps, { app_month_usd: 0, player_day_usd: 0 });
  assert.deepEqual(appSettings(config, "odd").caps, { app_month_usd: 0, player_day_usd: 0 });
  config.apps["typo"] = { enabled: true, allowlist_dids: [DID_A], caps: { ai_usd_per_app_mnth: 5 } };
  assert.deepEqual(appSettings(config, "typo").caps, { app_month_usd: 0, player_day_usd: 0 });
});

test("appSettings: the default entry holds for every app the config doesn't name, but never for interview", () => {
  const config = testConfig();
  config.apps["default"] = { enabled: true, allowlist_dids: [DID_B], audience: { lists: ["x"] } };
  const s = appSettings(config, "brand-new");
  assert.equal(s.audience_key, "default");
  assert.ok(s.allowlist.has(DID_B));
  assert.deepEqual(s.audience, { lists: ["x"] });
  assert.deepEqual(s.caps, { app_month_usd: CEILINGS.app_month_usd, player_day_usd: CEILINGS.player_day_usd });
  assert.equal(appSettings(config, APP).audience_key, APP);
  assert.equal(appSettings(config, APP).audience, null);
  for (const name of ["constructor", "__proto__"]) assert.equal(appSettings(config, name).audience_key, "default");
  // Switching the default off closes every app on it, its live data too; an app with its own entry stays open.
  const off = { platform_enabled: true, apps: { default: { enabled: false, allowlist_dids: [] }, named: { enabled: true, allowlist_dids: [] } }, data_registry: true, data_apps: ["brand-new"], data_deny: [] };
  assert.equal(appSettings(off, "brand-new").enabled, false);
  assert.equal(dataStatus(off, "brand-new"), "app_disabled");
  assert.equal(dataStatus(off, "named"), "registry");
  const page = appSettings(config, "interview");
  assert.equal(page.allowlist.size, 0);
  assert.equal(page.audience, null);
  assert.deepEqual(page.caps, { app_month_usd: 0, player_day_usd: 0 });
});

test("loadConfig caches a good read for 60 s and never caches a failure", async () => {
  const clock = fixedClock();
  const ssm = fakeSsm({ [ENV.CONFIG_PARAM]: new Error("down") });
  assert.equal(await loadConfig(ssm, clock, ENV.CONFIG_PARAM), null);
  ssm.params[ENV.CONFIG_PARAM] = JSON.stringify(testConfig());
  const c = await loadConfig(ssm, clock, ENV.CONFIG_PARAM);
  assert.equal(c.platform_enabled, true);
  assert.ok(c.apps[APP]);
  const calls = ssm.calls;
  ssm.params[ENV.CONFIG_PARAM] = JSON.stringify(testConfig({ platform_enabled: false }));
  clock.advance(59);
  assert.equal((await loadConfig(ssm, clock, ENV.CONFIG_PARAM)).platform_enabled, true);
  assert.equal(ssm.calls, calls);
  clock.advance(1);
  assert.equal((await loadConfig(ssm, clock, ENV.CONFIG_PARAM)).platform_enabled, false);
});

test("loadManifest validates and caches for 60 s", async () => {
  const clock = fixedClock();
  const s3 = fakeS3({ [`${BUCKET}/registry/${APP}.json`]: NIGHT_SHIFT_MANIFEST });
  const m = await loadManifest(s3, APP, clock, BUCKET);
  assert.equal(m.title, "Night Shift");
  await loadManifest(s3, APP, clock, BUCKET);
  assert.equal(s3.calls, 1);
  assert.equal(await loadManifest(s3, "other-app", clock, BUCKET), null);
  assert.equal(await loadManifest(s3, "../x", clock, BUCKET), null);
});

test("the metric filters in apps.tf count words the platform really logs (the three counted outcomes)", () => {
  const tf = readFileSync(new URL("../../apps.tf", import.meta.url), "utf8");
  const source = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  for (const [word, metric, file] of [["login_refused", "LoginRefused", "auth.mjs"], ["login_allowed", "LoginAllowed", "auth.mjs"], ["ai_failed", "PictureFailed", "ai.mjs"]]) {
    assert.ok(tf.includes(`pattern        = "\\"${word}\\""`), `${word} is a filter pattern`);
    assert.ok(tf.includes(`name          = "${metric}"`), metric);
    assert.ok(source(file).includes(`"${word}"`), `${file} logs ${word}`);
    assert.ok(!REASONS.has(word), "a reason code must not look like a counted outcome");
  }
  assert.ok(source("app.mjs").includes('new Set(["login_refused", "login_allowed"])'));
});
