import { test } from "node:test";
import assert from "node:assert/strict";
import { cachedRead, dataEnabledFor, dataStatus, loadConfig } from "../src/config.mjs";
import { fakeSsm, fixedClock } from "./fakes.mjs";

const load = async (cfg) => loadConfig(fakeSsm({ "/c": typeof cfg === "string" ? cfg : JSON.stringify(cfg) }), fixedClock(), "/c");
const app = (over = {}) => ({ enabled: true, allowlist_dids: [], ...over });
const cfg = (over = {}) => ({ platform_enabled: true, apps: {}, ...over });

test("data_apps absent -> frozen empty array", async () => {
  const c = await load(cfg());
  assert.deepEqual(c.data_apps, []);
  assert.ok(Object.isFrozen(c.data_apps));
});
test("data_apps parsed: valid distinct names, frozen", async () => {
  const c = await load(cfg({ data_apps: ["aurora-desk", "rattle-shelf"] }));
  assert.deepEqual(c.data_apps, ["aurora-desk", "rattle-shelf"]);
  assert.ok(Object.isFrozen(c.data_apps));
});
test("64 are allowed, 65 fail the whole config closed", async () => {
  const names = (n) => Array.from({ length: n }, (_, i) => `app-${String(i).padStart(3, "0")}`);
  assert.equal((await load(cfg({ data_apps: names(64) }))).data_apps.length, 64);
  assert.equal(await load(cfg({ data_apps: names(65) })), null);
});
test("any malformed data_apps makes the config null", async () => {
  for (const bad of ["aurora-desk", null, {}, 5, true, [1], [null], ["Aurora"], ["a"], ["-ab"], ["ab-"], ["a/b"], ["aurora-desk", "aurora-desk"], [["x1"]], [""], ["__proto__"], ["x".repeat(40)]]) {
    assert.equal(await load(cfg({ data_apps: bad })), null, JSON.stringify(bad));
  }
});
test("the rest of the config is unchanged", async () => {
  const c = await load(cfg({ apps: { "my-app": app() }, data_apps: [] }));
  assert.equal(c.platform_enabled, true);
  assert.deepEqual(Object.keys(c.apps), ["my-app"]);
});

test("dataStatus gives the reason in the gate's order", () => {
  const c = (o) => ({ platform_enabled: true, apps: {}, data_apps: ["a1"], ...o });
  assert.equal(dataStatus(c(), "a1"), "ok");
  assert.equal(dataStatus(c(), "b1"), "not_listed");
  assert.equal(dataStatus(c({ data_apps: [] }), "a1"), "not_listed");
  assert.equal(dataStatus(c({ platform_enabled: false }), "a1"), "platform_disabled");
  assert.equal(dataStatus(c({ platform_enabled: false }), "zz"), "platform_disabled");
  assert.equal(dataStatus(c({ apps: { a1: app({ enabled: false }) } }), "a1"), "app_disabled");
  assert.equal(dataStatus(c({ apps: { a1: app({ enabled: false }), }, data_apps: [] }), "a1"), "app_disabled");
  assert.equal(dataStatus(c({ apps: { a1: app() } }), "a1"), "ok");
  assert.equal(dataStatus(c(), "__proto__"), "not_listed");
  assert.equal(dataStatus(c(), "constructor"), "not_listed");
  assert.equal(dataStatus({ platform_enabled: true, apps: {} }, "a1"), "not_listed", "a config without data_apps");
  assert.equal(dataStatus(null, "a1"), "platform_disabled");
});
test("dataEnabledFor is true only for ok", () => {
  assert.equal(dataEnabledFor({ platform_enabled: true, apps: {}, data_apps: ["a1"] }, "a1"), true);
  assert.equal(dataEnabledFor({ platform_enabled: true, apps: {}, data_apps: [] }, "a1"), false);
  assert.equal(dataEnabledFor({ platform_enabled: false, apps: {}, data_apps: ["a1"] }, "a1"), false);
});

test("cachedRead: 60 s cache per client, a failure or null is not cached", async () => {
  const client = {};
  const clock = fixedClock();
  let n = 0;
  const read = async () => ++n;
  assert.equal(await cachedRead(client, "k", clock, read), 1);
  assert.equal(await cachedRead(client, "k", clock, read), 1);
  clock.advance(61);
  assert.equal(await cachedRead(client, "k", clock, read), 2);
  await assert.rejects(cachedRead(client, "e", clock, async () => { throw new Error("x"); }));
  assert.equal(await cachedRead(client, "e", clock, async () => 9), 9);
  assert.equal(await cachedRead({}, "k", clock, read), 3, "another client has its own cache");
});
