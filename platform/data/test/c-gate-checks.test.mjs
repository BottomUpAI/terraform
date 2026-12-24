import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, ENV, ORIGIN_SECRET, bodyOf, req, world } from "./c-helpers.mjs";
import { createLimiter } from "../src/limiter.mjs";

const isNoStore = (r) => assert.equal(r.headers["cache-control"], "no-store");
const refused = (r, status, error) => {
  assert.equal(r.status, status);
  assert.deepEqual(bodyOf(r), { error });
  isNoStore(r);
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["set-cookie"], undefined);
};
const configOf = (over = {}) => ({ platform_enabled: true, apps: {}, data_apps: [APP], ...over });

test("405: only GET and HEAD", async () => {
  const w = world();
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", ""]) refused(await w.gate.handle(req({ method })), 405, "method");
  assert.deepEqual(w.reads, [], "nothing was read");
});

test("404 unknown source: bad paths, nothing echoed", async () => {
  const w = world();
  const paths = [
    "/_platform/v1/data/",
    "/_platform/v1/data",
    "/_platform/v1/data/quakes/",
    "/_platform/v1/data/quakes/extra",
    "/_platform/v1/data/%71uakes",
    "/_platform/v1/data/qu%akes",
    "/_platform/v1/data/__proto__",
    "/_platform/v1/data/..",
    "/_platform/v1/data/.",
    "/_platform/v1/data/Quakes",
    "/_platform/v1/data/-quakes",
    "/_platform/v1/data/" + "a".repeat(32),
    "/_platform/v1/data/quakes;x",
    "/_platform/v1/data/quakes?x=1",
    "/_platform/v1/data//quakes",
    "/_platform/v1/dat/quakes",
    "/_platform/v1/data/quakes\n",
    "/x/_platform/v1/data/quakes",
    "",
  ];
  for (const path of paths) {
    const r = await w.gate.handle(req({ path }));
    refused(r, 404, "unknown source");
    assert.equal(JSON.stringify(r).includes("proto"), false);
  }
  assert.deepEqual(w.reads, []);
  // Syntactically fine but not in the catalog (Maps, so no prototype name can match): 404 after the checks.
  for (const id of ["constructor", "tostring", "hasownproperty", "valueof"]) refused(await w.gate.handle(req({ source: id })), 404, "unknown source");
});

test("the origin secret comes first: wrong or missing -> the same 403, no config or registry read", async () => {
  for (const headers of [{ "x-origin-verify": "nope" }, { "x-origin-verify": "" }, { "x-origin-verify": undefined }, { "x-origin-verify": ORIGIN_SECRET + "x" }, { "x-origin-verify": ORIGIN_SECRET.slice(1) }]) {
    const w = world();
    const r = await w.gate.handle(req({ headers }));
    refused(r, 403, "forbidden");
    assert.deepEqual(w.reads, [ENV.ORIGIN_SECRET_PARAM]);
    assert.equal(w.s3.calls, 0);
    // an unknown app, an off app and an unknown source look the same to a stranger
    refused(await w.gate.handle(req({ headers: { ...headers, "x-akmon-app": "other" } })), 403, "forbidden");
    refused(await w.gate.handle(req({ headers: { ...headers, "x-akmon-app": "__proto__" }, source: "nope-x" })), 403, "forbidden");
  }
  const w = world();
  const h = { ...req().headers };
  delete h["x-origin-verify"];
  refused(await w.gate.handle({ ...req(), headers: h }), 403, "forbidden");
});

test("503 platform unavailable when the secret cannot be read, and nothing else is read", async () => {
  const w = world();
  w.ssm.params[ENV.ORIGIN_SECRET_PARAM] = new Error("denied");
  refused(await w.gate.handle(req()), 503, "platform unavailable");
  assert.deepEqual(w.reads, [ENV.ORIGIN_SECRET_PARAM]);
  w.ssm.params[ENV.ORIGIN_SECRET_PARAM] = "";
  refused(await w.gate.handle(req()), 503, "platform unavailable");
});

test("the secret is cached 60 s", async () => {
  const w = world();
  await w.gate.handle(req());
  await w.gate.handle(req());
  assert.equal(w.reads.filter((n) => n === ENV.ORIGIN_SECRET_PARAM).length, 1);
  w.vt.ms += 61_000;
  await w.gate.handle(req());
  assert.equal(w.reads.filter((n) => n === ENV.ORIGIN_SECRET_PARAM).length, 2);
});

test("hostile x-akmon-app values are 403 data not enabled", async () => {
  const w = world();
  for (const app of ["__proto__", "constructor", "toString", "a".repeat(200), "TIDE-CLOCK", "Tide-Clock", "../tide-clock", "tide-clock/x", "tide-clock\n", "tide clock", "", "x", "-tide", "tide-", "tide.clock", "%74ide-clock", undefined, null, 42]) {
    refused(await w.gate.handle(req({ headers: { "x-akmon-app": app } })), 403, "data not enabled");
  }
  assert.equal(w.invokes.length, 0);
  assert.equal(w.s3.calls, 0);
});

test("the app comes only from x-akmon-app: a ?app= query or a Host header changes nothing", async () => {
  const w = world({ config: configOf({ data_apps: [APP] }), manifests: { [APP]: ["data.quakes"], other: ["data.quakes"] } });
  await w.setRow({ age: 10 });
  // header names an app that is off: a query naming the good app or a Host does not rescue it
  const off = { "x-akmon-app": "other", host: `${APP}.build.bitterbridge.net`, "x-forwarded-host": APP };
  refused(await w.gate.handle(req({ headers: off, query: `app=${APP}` })), 403, "data not enabled");
  refused(await w.gate.handle({ ...req({ headers: off }), query: { app: APP } }), 403, "data not enabled");
  // header names the good app: ?app=other is just an unknown parameter
  refused(await w.gate.handle(req({ headers: { host: "other.example" }, query: "app=other" })), 400, "bad params");
  assert.equal((await w.gate.handle(req({ headers: { host: "other.example" } }))).status, 200);
});

test("403 data not enabled: app not in data_apps (also with data_apps absent or empty)", async () => {
  for (const config of [configOf({ data_apps: [] }), configOf({ data_apps: ["someone-else"] }), { platform_enabled: true, apps: {} }]) {
    const w = world({ config });
    refused(await w.gate.handle(req()), 403, "data not enabled");
    // an unknown source and a list look the same: no enumeration
    refused(await w.gate.handle(req({ source: "nope" })), 403, "data not enabled");
    refused(await w.gate.handle(req({ source: "stations" })), 403, "data not enabled");
    assert.equal(w.s3.calls, 0, "no registry read for an app that is off");
  }
});

test("403 when the manifest lacks the exact data.<id>, or the app is not in the registry", async () => {
  const w = world({ manifests: { [APP]: ["data.space-kp"] } });
  refused(await w.gate.handle(req()), 403, "data not enabled");
  await w.setRow({ source: "space-kp", canonical: "", age: 5 });
  assert.equal((await w.gate.handle(req({ source: "space-kp" }))).status, 200);
  const auth = world({ manifests: { [APP]: ["auth"] } });
  refused(await auth.gate.handle(req()), 403, "data not enabled");
  const none = world({ manifests: { other: ["data.quakes"] } });
  refused(await none.gate.handle(req()), 403, "data not enabled");
  const invalid = world({ manifests: { [APP]: ["data.nonesuch"] } });
  refused(await invalid.gate.handle(req()), 403, "data not enabled");
  for (const x of [w, auth, none, invalid]) assert.equal(x.invokes.length, 0);
});

test("404 only for an app that has data on: unknown source", async () => {
  const w = world();
  refused(await w.gate.handle(req({ source: "nonesuch" })), 404, "unknown source");
});

test("503 when the registry cannot be read, 503 when the config cannot", async () => {
  const w = world();
  w.s3.objects[`${ENV.BUCKET}/registry/${APP}.json`] = new Error("denied");
  refused(await w.gate.handle(req()), 503, "platform unavailable");
  for (const bad of [new Error("x"), "{not json", JSON.stringify({ platform_enabled: true, apps: {}, data_apps: "yes" })]) {
    const w2 = world();
    w2.ssm.params[ENV.CONFIG_PARAM] = bad;
    refused(await w2.gate.handle(req()), 503, "platform unavailable");
    assert.equal(w2.invokes.length, 0);
  }
});

test("503 closed when platform_enabled is false; 410 closed when the app is enabled:false", async () => {
  const closed = world({ config: configOf({ platform_enabled: false }) });
  refused(await closed.gate.handle(req()), 503, "closed");
  const off = world({ config: configOf({ apps: { [APP]: { enabled: false, allowlist_dids: [] } } }) });
  refused(await off.gate.handle(req()), 410, "closed");
  // 410 needs no data_apps entry to be told apart from "off": the app is named in the config
  const off2 = world({ config: configOf({ data_apps: [], apps: { [APP]: { enabled: false, allowlist_dids: [] } } }) });
  refused(await off2.gate.handle(req()), 410, "closed");
});

test("each off switch flips an app dark within the 60 s config cache", async () => {
  const w = world();
  await w.setRow({ age: 10 });
  assert.equal((await w.gate.handle(req())).status, 200);
  const flips = [
    [configOf({ data_apps: [] }), 403],
    [configOf({ apps: { [APP]: { enabled: false, allowlist_dids: [] } } }), 410],
    [configOf({ platform_enabled: false }), 503],
    [configOf(), 200],
  ];
  let prev = 200;
  for (const [cfg, expect] of flips) {
    w.ssmConfig(cfg);
    assert.equal((await w.gate.handle(req())).status, prev, "the old answer holds inside the 60 s cache");
    w.vt.ms += 61_000;
    assert.equal((await w.gate.handle(req())).status, expect);
    prev = expect;
  }
});

test("an app enabled:true (named in config) with data_apps listing it works", async () => {
  const w = world({ config: configOf({ apps: { [APP]: { enabled: true, allowlist_dids: [] } } }) });
  await w.setRow({ age: 10 });
  assert.equal((await w.gate.handle(req())).status, 200);
});

test("400 bad params: unknown, duplicate, invalid and hostile values; never fetched, never echoed", async () => {
  const w = world();
  const bads = [
    "nope=1",
    "window=day&window=hour",
    "window=day&window=day",
    "window=decade",
    "window=",
    "window",
    "min=2.5&min=",
    "window=day%2F..%2Fx",
    "window=..",
    "window=.",
    "window=%2e%2e",
    "window=day%00",
    "window=day%0d%0aSet-Cookie:x=1",
    "window[]=day",
    "__proto__=1",
    "constructor=1",
    "window=" + "a".repeat(5000),
    "window=%F0%9F%98%80",
    "window=DAY",
    "window=day+",
    "window=day%20",
    "window=day#x",
    "window=day&" + Array.from({ length: 100 }, (_, i) => `p${i}=1`).join("&"),
    "=day",
  ];
  for (const q of bads) {
    const r = await w.gate.handle(req({ query: q }));
    assert.equal(r.status, 400, q);
    assert.deepEqual(bodyOf(r), { error: "bad params" });
    isNoStore(r);
  }
  assert.equal(w.invokes.length, 0);
  assert.deepEqual(w.writes, []);
  // object-shaped queries (no queryPairs) cannot smuggle an array or a prototype either
  const q = Object.create(null);
  q.window = ["day", "hour"];
  assert.equal((await w.gate.handle({ ...req(), queryPairs: undefined, query: q })).status, 400);
  // a real own property named __proto__ (as JSON.parse makes) is an unknown parameter
  assert.equal((await w.gate.handle({ ...req(), queryPairs: undefined, query: JSON.parse('{"__proto__":"x"}') })).status, 400);
});

test("429 busy from the limiter: retry-after 2, no-store; checked before config", async () => {
  const w = world({ limiter: { take: () => false } });
  const r = await w.gate.handle(req());
  refused(r, 429, "busy");
  assert.equal(r.headers["retry-after"], "2");
  assert.deepEqual(w.reads, [ENV.ORIGIN_SECRET_PARAM], "the config was not read");
  // but a stranger with no secret does not even spend a token
  let taken = 0;
  const w2 = world({ limiter: { take: () => (taken++, true) } });
  await w2.gate.handle(req({ headers: { "x-origin-verify": "bad" } }));
  assert.equal(taken, 0);
});

test("the real default limiter: a burst of one app is cut at its bucket, another app is unaffected", async () => {
  const w = world({ limiter: createLimiter({ nowMs: () => 0 }), config: configOf({ data_apps: [APP, "other-app"] }), manifests: { [APP]: ["data.quakes"], "other-app": ["data.quakes"] } });
  await w.setRow({ age: 10 });
  let ok = 0;
  let limited = 0;
  for (let i = 0; i < 60; i++) {
    const r = await w.gate.handle(req());
    if (r.status === 200) ok++;
    else if (r.status === 429) limited++;
  }
  assert.equal(ok, 40);
  assert.equal(limited, 20);
  assert.equal((await w.gate.handle(req({ headers: { "x-akmon-app": "other-app" } }))).status, 200);
});

test("flood: 10,000 requests with junk queries cause no writes, no invokes and no 5xx", async () => {
  const w = world();
  await w.setRow({ age: 10 });
  w.writes.length = 0;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789=&%._-/[]+;:@#?\\ ";
  const junk = Array.from({ length: 100 }, () => {
    let s = "";
    const n = 1 + Math.floor(rnd() * 60);
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    return s;
  });
  const statuses = new Map();
  for (let i = 0; i < 10_000; i++) {
    const q = junk[i % 100];
    const r = await w.gate.handle(req({ query: q }));
    statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
    assert.ok(r.status < 500);
  }
  assert.equal(w.invokes.length, 0, "no fetcher invoke for invalid params");
  assert.deepEqual(w.writes, [], "no table write at all");
  assert.ok(statuses.get(400) > 9000, JSON.stringify([...statuses]));
});

test("a missing row with a fetcher that fails: one invoke per 10 s lock window, not one per request", async () => {
  const w = world({ lambda: async () => ({ ok: false }) });
  await Promise.all(Array.from({ length: 5 }, () => w.gate.handle(req())));
  assert.equal(w.invokes.length, 1);
  w.vt.ms += 11_000;
  await w.gate.handle(req());
  assert.equal(w.invokes.length, 2);
});
