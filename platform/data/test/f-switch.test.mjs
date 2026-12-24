// The registry switch (plans/live-data-switch.md): with data_registry on, an app whose registry manifest names a source is
// on without being in data_apps; data_deny, the global switch and every older switch still turn it off; a malformed value
// turns data off and never the platform; made-up host names cannot cost more than the lookup budget.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, ENV, ORIGIN_SECRET, bodyOf, manifestOf, req, world } from "./c-helpers.mjs";
import { LOOKUP_BURST, LOOKUP_PER_SECOND } from "../src/gate.mjs";

const NEW = "fresh-page";
const cfg = (over = {}) => ({ platform_enabled: true, apps: {}, data_apps: [], data_registry: true, ...over });
const asApp = (app, over = {}) => req({ headers: { "x-akmon-app": app }, ...over });
const refused = (r, status, error) => {
  assert.equal(r.status, status);
  assert.deepEqual(bodyOf(r), { error });
  assert.equal(r.headers["cache-control"], "no-store");
};
const manifests = (extra = {}) => ({ [NEW]: ["data.quakes"], ...extra });
const withLog = async (fn) => {
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(JSON.parse(String(s)));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
};

test("registry switch on: an app not in data_apps whose manifest names the source gets its data", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  await w.setRow({ age: 10 });
  const r = await w.gate.handle(asApp(NEW));
  assert.equal(r.status, 200);
  assert.equal(bodyOf(r).ok, true);
  assert.equal(bodyOf(r).source, "quakes");
});

test("registry switch absent or false: the same app is 403 (the default is off, data_apps still decides)", async () => {
  for (const config of [{ platform_enabled: true, apps: {}, data_apps: [] }, cfg({ data_registry: false }), { platform_enabled: true, apps: {} }]) {
    const w = world({ config, manifests: manifests() });
    await w.setRow({ age: 10 });
    refused(await w.gate.handle(asApp(NEW)), 403, "data not enabled");
    assert.equal(w.s3.calls, 0, "no registry read when the app is off");
  }
});

test("the manifest still decides: no data.<id>, another source, a list needs some data.*, no entry at all", async () => {
  const w = world({ config: cfg(), manifests: manifests({ "no-data": ["auth"], "wrong-one": ["data.space-kp"], "only-list": ["data.space-kp"] }) });
  await w.setRow({ age: 10 });
  refused(await w.gate.handle(asApp("no-data")), 403, "data not enabled");
  refused(await w.gate.handle(asApp("wrong-one")), 403, "data not enabled");
  refused(await w.gate.handle(asApp("nobody-home")), 403, "data not enabled");
  assert.equal((await w.gate.handle(asApp("only-list", { source: "stations" }))).status, 200, "a list needs any data.*");
  refused(await w.gate.handle(asApp("no-data", { source: "stations" })), 403, "data not enabled");
});

test("data_deny turns one app off, beats data_apps and beats the registry, and reads no registry", async () => {
  const w = world({ config: cfg({ data_apps: [APP], data_deny: [NEW, APP] }), manifests: manifests({ [APP]: ["data.quakes"] }) });
  await w.setRow({ age: 10 });
  const lines = await withLog(async () => {
    refused(await w.gate.handle(asApp(NEW)), 403, "data not enabled");
    refused(await w.gate.handle(asApp(APP)), 403, "data not enabled");
  });
  assert.equal(w.s3.calls, 0);
  assert.deepEqual(lines.map((l) => l.reason), ["data_denied", "data_denied"]);
  // another registered app is unaffected
  w.s3.objects[`${ENV.BUCKET}/registry/other-page.json`] = manifestOf(["data.quakes"]);
  assert.equal((await w.gate.handle(asApp("other-page"))).status, 200);
});

test("data_deny also works with the registry switch off, and takes effect when the config cache lapses", async () => {
  const w = world({ config: { platform_enabled: true, apps: {}, data_apps: [APP] }, manifests: { [APP]: ["data.quakes"] } });
  await w.setRow({ age: 10 });
  assert.equal((await w.gate.handle(req())).status, 200);
  w.ssmConfig({ platform_enabled: true, apps: {}, data_apps: [APP], data_deny: [APP] });
  assert.equal((await w.gate.handle(req())).status, 200, "the config is cached for 60 s");
  w.vt.ms += 61_000;
  await w.setRow({ age: 10 });
  refused(await w.gate.handle(req()), 403, "data not enabled");
});

test("the global switch: flipping data_registry off turns every registry-only app off after the config cache, listed apps stay", async () => {
  const w = world({ config: cfg({ data_apps: [APP] }), manifests: manifests({ [APP]: ["data.quakes"] }) });
  await w.setRow({ age: 10 });
  assert.equal((await w.gate.handle(asApp(NEW))).status, 200);
  assert.equal((await w.gate.handle(asApp(APP))).status, 200);
  w.ssmConfig(cfg({ data_apps: [APP], data_registry: false }));
  w.vt.ms += 61_000;
  await w.setRow({ age: 10 });
  refused(await w.gate.handle(asApp(NEW)), 403, "data not enabled");
  assert.equal((await w.gate.handle(asApp(APP))).status, 200);
});

test("the older switches still win with the registry on: platform_enabled false 503, app enabled:false 410, config unreadable 503", async () => {
  const closed = world({ config: cfg({ platform_enabled: false }), manifests: manifests() });
  refused(await closed.gate.handle(asApp(NEW)), 503, "closed");
  const off = world({ config: cfg({ apps: { [NEW]: { enabled: false, allowlist_dids: [] } } }), manifests: manifests() });
  refused(await off.gate.handle(asApp(NEW)), 410, "closed");
  assert.equal(off.s3.calls, 0);
  const gone = world({ config: cfg(), manifests: manifests() });
  gone.ssm.params[ENV.CONFIG_PARAM] = "{not json";
  refused(await gone.gate.handle(asApp(NEW)), 503, "platform unavailable");
});

test("a malformed data key turns data off for every app (503), listed ones too, and reads nothing else", async () => {
  const bads = [{ data_registry: "true" }, { data_registry: 1 }, { data_registry: null }, { data_deny: "x" }, { data_deny: [3] }, { data_deny: [APP, APP] }, { data_apps: "x" }];
  for (const bad of bads) {
    const w = world({ config: cfg({ data_apps: [APP], ...bad }), manifests: manifests({ [APP]: ["data.quakes"] }) });
    await w.setRow({ age: 10 });
    refused(await w.gate.handle(asApp(NEW)), 503, "platform unavailable");
    refused(await w.gate.handle(asApp(APP)), 503, "platform unavailable");
    assert.equal(w.s3.calls, 0, JSON.stringify(bad));
    assert.equal(w.invokes.length, 0);
  }
});

test("log lines say via:registry or via:listed once the manifest allowed the call; a refusal says neither", async () => {
  const w = world({ config: cfg({ data_apps: [APP] }), manifests: manifests({ [APP]: ["data.quakes"] }) });
  await w.setRow({ age: 10 });
  const lines = await withLog(async () => {
    await w.gate.handle(asApp(NEW));
    await w.gate.handle(asApp(APP));
    await w.gate.handle(asApp("nobody-home"));
  });
  assert.deepEqual(lines.map((l) => [l.app, l.status, l.via]), [[NEW, 200, "registry"], [APP, 200, "listed"], ["nobody-home", 403, undefined]]);
});

test("an unregistered name with the registry on logs no registry_missing line (a stranger's host name is routine); a listed one still does", async () => {
  const w = world({ config: cfg({ data_apps: ["typo-app"] }), manifests: manifests() });
  const lines = await withLog(async () => {
    await w.gate.handle(asApp("nobody-home"));
    await w.gate.handle(asApp("typo-app"));
  });
  const missing = lines.filter((l) => l.reason === "registry_missing");
  assert.equal(missing.length, 1);
  assert.equal(missing[0].app, "typo-app");
});

test("made-up host names: S3 reads are capped by the lookup budget, the rest are 429, and a name is remembered missing for 15 s", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  const results = [];
  for (let i = 0; i < 200; i++) results.push((await w.gate.handle(asApp(`made-up-${i}`))).status);
  assert.equal(w.s3.calls, LOOKUP_BURST, "at most the burst");
  assert.equal(results.filter((s) => s === 403).length, LOOKUP_BURST);
  assert.equal(results.filter((s) => s === 429).length, 200 - LOOKUP_BURST);
  const r = await w.gate.handle(asApp("made-up-250"));
  refused(r, 429, "busy");
  assert.equal(r.headers["retry-after"], "2");
  // remembered: asking again for a name that was looked up costs no read
  const calls = w.s3.calls;
  refused(await w.gate.handle(asApp("made-up-0")), 403, "data not enabled");
  assert.equal(w.s3.calls, calls);
  // the budget refills at LOOKUP_PER_SECOND
  w.vt.ms += 2000;
  const before = w.s3.calls;
  for (let i = 300; i < 340; i++) await w.gate.handle(asApp(`made-up-${i}`));
  assert.equal(w.s3.calls - before, 2 * LOOKUP_PER_SECOND);
});

test("a real app is still served while strangers use up the lookup budget (its manifest is cached)", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  await w.setRow({ age: 10 });
  assert.equal((await w.gate.handle(asApp(NEW))).status, 200);
  for (let i = 0; i < 100; i++) await w.gate.handle(asApp(`made-up-${i}`));
  assert.equal((await w.gate.handle(asApp(NEW))).status, 200, "served from the cached manifest, no token needed");
  // after the cache lapses it needs one token: 429 until one is back, then fine
  w.vt.ms += 61_000;
  await w.setRow({ age: 10 });
  for (let i = 100; i < 200; i++) await w.gate.handle(asApp(`made-up-${i}`));
  const r = await w.gate.handle(asApp(NEW));
  refused(r, 429, "busy");
  w.vt.ms += 1000;
  assert.equal((await w.gate.handle(asApp(NEW))).status, 200);
});

test("a 429 for a busy lookup is not remembered as 'missing' and not cached", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  for (let i = 0; i < 40; i++) await w.gate.handle(asApp(`made-up-${i}`));
  refused(await w.gate.handle(asApp(NEW)), 429, "busy");
  w.vt.ms += 1000;
  await w.setRow({ age: 10 });
  assert.equal((await w.gate.handle(asApp(NEW))).status, 200);
});

test("concurrent first requests for one app share one registry read and one token", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  await w.setRow({ age: 10 });
  const rs = await Promise.all(Array.from({ length: 60 }, () => w.gate.handle(asApp(NEW))));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(w.s3.calls, 1);
});

test("a registry read that fails other than by 403/404 is 503, not remembered, and spends its token once", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  w.s3.objects[`${ENV.BUCKET}/registry/${NEW}.json`] = Object.assign(new Error("slow down"), { name: "SlowDown", $metadata: { httpStatusCode: 503 } });
  refused(await w.gate.handle(asApp(NEW)), 503, "platform unavailable");
  w.s3.objects[`${ENV.BUCKET}/registry/${NEW}.json`] = manifestOf(["data.quakes"]);
  await w.setRow({ age: 10 });
  assert.equal((await w.gate.handle(asApp(NEW))).status, 200);
});

test("the app still comes only from the verified header and the origin secret is still required", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  await w.setRow({ age: 10 });
  refused(await w.gate.handle(asApp(NEW, { headers: { "x-origin-verify": "wrong", "x-akmon-app": NEW } })), 403, "forbidden");
  refused(await w.gate.handle(asApp("Bad_Name")), 403, "data not enabled");
  assert.equal(ORIGIN_SECRET.length > 0, true);
  assert.equal(w.s3.calls, 0);
});

test("a registry-only name that is missing is remembered 15 s (a page just published gets a second look soon); a listed one 60 s", async () => {
  const w = world({ config: cfg({ data_apps: ["typo-app"] }), manifests: manifests() });
  await w.gate.handle(asApp("later-page"));
  await w.gate.handle(asApp("typo-app"));
  assert.equal(w.s3.calls, 2);
  w.vt.ms += 16_000;
  await w.gate.handle(asApp("later-page"));
  await w.gate.handle(asApp("typo-app"));
  assert.equal(w.s3.calls, 3, "the registry-only name was looked up again, the listed one was not");
  // the page appears in the registry: a lookup after 15 s finds it
  w.s3.objects[`${ENV.BUCKET}/registry/later-page.json`] = manifestOf(["data.quakes"]);
  await w.setRow({ age: 10 });
  w.vt.ms += 16_000;
  assert.equal((await w.gate.handle(asApp("later-page"))).status, 200);
  w.vt.ms += 45_000;
  await w.gate.handle(asApp("typo-app"));
  assert.equal(w.s3.calls, 5);
});

test("an app named in data_apps spends no lookup token: strangers using the budget up cannot make it 429", async () => {
  const w = world({ config: cfg({ data_apps: [APP] }), manifests: manifests({ [APP]: ["data.quakes"] }) });
  await w.setRow({ age: 10 });
  for (let i = 0; i < 100; i++) await w.gate.handle(asApp(`made-up-${i}`));
  assert.equal((await w.gate.handle(asApp(APP))).status, 200, "its manifest is read without a token");
  w.vt.ms += 61_000;
  await w.setRow({ age: 10 });
  for (let i = 100; i < 200; i++) await w.gate.handle(asApp(`made-up-${i}`));
  assert.equal((await w.gate.handle(asApp(APP))).status, 200, "also after its cached manifest lapsed");
});

test("the container remembers at most maxMissing missing names, dropping lapsed ones first and then the oldest", async () => {
  const w = world({ config: cfg(), manifests: manifests(), gateOpts: { maxMissing: 4 } });
  for (let i = 0; i < 4; i++) await w.gate.handle(asApp(`made-up-${i}`));
  assert.equal(w.gate.stats().missing, 4);
  await w.gate.handle(asApp("made-up-4"));
  assert.equal(w.gate.stats().missing, 4, "the oldest went, not the newest");
  const calls = w.s3.calls;
  await w.gate.handle(asApp("made-up-4"));
  assert.equal(w.s3.calls, calls, "the newest is still remembered");
  await w.gate.handle(asApp("made-up-0"));
  assert.equal(w.s3.calls, calls + 1, "the oldest was forgotten");
  w.vt.ms += 16_000;
  await w.gate.handle(asApp("made-up-9"));
  assert.ok(w.gate.stats().missing <= 4);
  for (let i = 10; i < 20; i++) await w.gate.handle(asApp(`made-up-${i}`));
  assert.ok(w.gate.stats().missing <= 4);
});

test("a refusal for a busy lookup is logged as data_limited, and a stranger asking for an unknown source says via nothing", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  const lines = await withLog(async () => {
    for (let i = 0; i < LOOKUP_BURST + 1; i++) await w.gate.handle(asApp(`made-up-${i}`));
    await w.gate.handle(asApp("someone", { source: "no-such-source" }));
  });
  const busy = lines.filter((l) => l.status === 429);
  assert.equal(busy.length, 1);
  assert.equal(busy[0].reason, "data_limited");
  assert.ok(lines.every((l) => l.via === undefined), "nothing was allowed, so no via");
});

test("the lookup budget does not open when the clock goes backwards, and does not lock out for an hour afterwards either", async () => {
  const w = world({ config: cfg(), manifests: manifests() });
  for (let i = 0; i < LOOKUP_BURST; i++) await w.gate.handle(asApp(`made-up-${i}`));
  w.vt.ms -= 3_600_000;
  refused(await w.gate.handle(asApp("made-up-x1")), 429, "busy");
  w.vt.ms += 1000;
  assert.equal((await w.gate.handle(asApp("made-up-x2"))).status, 403, "a second later a token is back: the step back did not cost an hour");
});

test("via is not logged when the manifest does not name the source asked for", async () => {
  const w = world({ config: cfg(), manifests: manifests({ "other-page": ["data.space-kp"] }) });
  const lines = await withLog(async () => {
    refused(await w.gate.handle(asApp("other-page")), 403, "data not enabled");
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].via, undefined);
  assert.equal(lines[0].reason, "data_not_enabled");
});

test("eviction drops lapsed names first and keeps live ones", async () => {
  const w = world({ config: cfg(), manifests: manifests(), gateOpts: { maxMissing: 4 } });
  await w.gate.handle(asApp("made-up-0"));
  await w.gate.handle(asApp("made-up-1"));
  w.vt.ms += 16_000; // those two have lapsed
  await w.gate.handle(asApp("made-up-2"));
  await w.gate.handle(asApp("made-up-3"));
  assert.equal(w.gate.stats().missing, 4);
  await w.gate.handle(asApp("made-up-4"));
  assert.equal(w.gate.stats().missing, 3, "the two lapsed went, the three live ones stay");
  const calls = w.s3.calls;
  await w.gate.handle(asApp("made-up-2"));
  await w.gate.handle(asApp("made-up-3"));
  await w.gate.handle(asApp("made-up-4"));
  assert.equal(w.s3.calls, calls, "all three live ones are still remembered");
});
