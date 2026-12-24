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
test("64 are allowed, 65 switch data off (the config itself stays)", async () => {
  const names = (n) => Array.from({ length: n }, (_, i) => `app-${String(i).padStart(3, "0")}`);
  const ok = await load(cfg({ data_apps: names(64) }));
  assert.equal(ok.data_apps.length, 64);
  assert.equal(ok.data_apps_ok, true);
  const big = await load(cfg({ data_apps: names(65) }));
  assert.notEqual(big, null);
  assert.deepEqual(big.data_apps, []);
  assert.equal(big.data_apps_ok, false);
});
test("a malformed data_apps only switches data off: the config is kept, data_apps is [] and data_apps_ok is false (review 2)", async () => {
  for (const bad of ["aurora-desk", null, {}, 5, true, [1], [12], [true], [null], ["Aurora"], ["a"], ["-ab"], ["ab-"], ["a/b"], ["aurora-desk", "aurora-desk"], [["x1"]], [""], ["__proto__"], ["x".repeat(40)]]) {
    const c = await load(cfg({ apps: { "my-app": app() }, data_apps: bad }));
    assert.notEqual(c, null, JSON.stringify(bad));
    assert.deepEqual(c.data_apps, [], JSON.stringify(bad));
    assert.ok(Object.isFrozen(c.data_apps));
    assert.equal(c.data_apps_ok, false, JSON.stringify(bad));
    assert.deepEqual(Object.keys(c.apps), ["my-app"]);
    assert.equal(dataStatus(c, "my-app"), "data_config_bad");
  }
  assert.equal((await load(cfg())).data_apps_ok, true, "absent is fine");
});
test("a config whose data_apps is bad but whose other parts are bad too is still null", async () => {
  assert.equal(await load(cfg({ apps: { "my-app": { enabled: "yes", allowlist_dids: [] } }, data_apps: [12] })), null);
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
  assert.equal(dataStatus(c({ data_apps_ok: false }), "a1"), "data_config_bad");
  assert.equal(dataStatus(c({ data_apps_ok: false, platform_enabled: false }), "a1"), "platform_disabled");
  assert.equal(dataStatus(c({ data_apps_ok: false, apps: { a1: app({ enabled: false }) } }), "a1"), "app_disabled");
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

// --- data_registry and data_deny (plans/live-data-switch.md) ---
test("data_registry and data_deny absent: registry mode off, deny list empty and frozen, config ok", async () => {
  const c = await load(cfg());
  assert.equal(c.data_registry, false);
  assert.deepEqual(c.data_deny, []);
  assert.ok(Object.isFrozen(c.data_deny));
  assert.equal(c.data_apps_ok, true);
});
test("data_registry true or false is read; data_deny is read like data_apps", async () => {
  assert.equal((await load(cfg({ data_registry: true }))).data_registry, true);
  const off = await load(cfg({ data_registry: false }));
  assert.equal(off.data_registry, false);
  assert.equal(off.data_apps_ok, true);
  const c = await load(cfg({ data_registry: true, data_deny: ["bad-app", "other-app"] }));
  assert.deepEqual(c.data_deny, ["bad-app", "other-app"]);
  assert.ok(Object.isFrozen(c.data_deny));
});
test("a data_registry that is not a boolean switches data OFF everywhere, the config stays (never read as on)", async () => {
  for (const bad of ["true", "yes", 1, 0, null, {}, [], [true], "on", "false", ""]) {
    const c = await load(cfg({ apps: { "my-app": app() }, data_apps: ["my-app"], data_registry: bad }));
    assert.notEqual(c, null, JSON.stringify(bad));
    assert.equal(c.data_registry, false, JSON.stringify(bad));
    assert.equal(c.data_apps_ok, false, JSON.stringify(bad));
    assert.equal(dataStatus(c, "my-app"), "data_config_bad", "even an app listed by name is off");
    assert.equal(dataStatus(c, "other-app"), "data_config_bad");
    assert.equal(c.platform_enabled, true);
    assert.deepEqual(Object.keys(c.apps), ["my-app"]);
  }
});
test("a malformed data_deny switches data OFF everywhere (the deny list cannot be trusted), the config stays", async () => {
  const names = (n) => Array.from({ length: n }, (_, i) => `app-${String(i).padStart(3, "0")}`);
  assert.equal((await load(cfg({ data_deny: names(64) }))).data_apps_ok, true);
  for (const bad of ["bad-app", null, {}, 5, true, [1], [null], ["Bad"], ["a"], ["bad-app", "bad-app"], [[ "x1" ]], [""], ["__proto__"], names(65)]) {
    const c = await load(cfg({ data_apps: ["my-app"], data_registry: true, data_deny: bad }));
    assert.notEqual(c, null, JSON.stringify(bad));
    assert.deepEqual(c.data_deny, []);
    assert.equal(c.data_registry, false, "registry mode is not left on beside a deny list that failed");
    assert.equal(c.data_apps_ok, false);
    assert.equal(dataStatus(c, "my-app"), "data_config_bad");
    assert.equal(dataStatus(c, "bad-app"), "data_config_bad");
  }
});
test("the data keys never turn a good config into null; a bad rest of the config still does", async () => {
  assert.notEqual(await load(cfg({ data_registry: "x", data_deny: 3, data_apps: 4 })), null);
  assert.equal(await load(cfg({ apps: { "my-app": { enabled: "yes", allowlist_dids: [] } }, data_registry: true })), null);
});
test("dataStatus with the registry switch: deny beats list beats registry; the platform and app switches beat all", () => {
  const c = (o) => ({ platform_enabled: true, apps: {}, data_apps: ["a1"], data_deny: [], data_registry: false, ...o });
  assert.equal(dataStatus(c({ data_registry: true }), "b1"), "registry");
  assert.equal(dataStatus(c({ data_registry: false }), "b1"), "not_listed");
  assert.equal(dataStatus(c({ data_registry: true }), "a1"), "ok", "a listed app is ok, no registry-mode lookup budget needed");
  assert.equal(dataStatus(c({ data_registry: true, data_deny: ["b1"] }), "b1"), "denied");
  assert.equal(dataStatus(c({ data_registry: true, data_deny: ["a1"] }), "a1"), "denied", "deny beats data_apps");
  assert.equal(dataStatus(c({ data_deny: ["a1"] }), "a1"), "denied", "deny works without the registry switch");
  assert.equal(dataStatus(c({ data_registry: true, data_deny: ["b1"] }), "c1"), "registry");
  assert.equal(dataStatus(c({ data_registry: true, platform_enabled: false }), "b1"), "platform_disabled");
  assert.equal(dataStatus(c({ data_registry: true, apps: { b1: app({ enabled: false }) } }), "b1"), "app_disabled");
  assert.equal(dataStatus(c({ data_registry: true, data_apps_ok: false }), "b1"), "data_config_bad");
  assert.equal(dataStatus(c({ data_registry: true, data_deny: ["__proto__"] }), "constructor"), "registry");
  assert.equal(dataStatus({ platform_enabled: true, apps: {}, data_registry: true }, "b1"), "registry", "no data_apps key at all");
  assert.equal(dataStatus({ platform_enabled: true, apps: {}, data_registry: "true" }, "b1"), "not_listed", "only the boolean true counts");
  assert.equal(dataStatus(null, "b1"), "platform_disabled");
});
test("dataEnabledFor stays true only for a name in data_apps that is not denied", () => {
  const c = { platform_enabled: true, apps: {}, data_apps: ["a1"], data_registry: true };
  assert.equal(dataEnabledFor(c, "a1"), true);
  assert.equal(dataEnabledFor(c, "b1"), false, "registry mode alone is not enough for this predicate");
  assert.equal(dataEnabledFor({ ...c, data_deny: ["a1"] }, "a1"), false);
});
test("a top-level key that looks like a data switch but is not one turns data off for everyone, the config stays", async () => {
  for (const key of ["data_denny", "Data_registry", "data_app", "data", "DATA_DENY", "data_registry2", "data_registry ", "dataDeny", "datadeny", "data.deny", " data_deny", "deny_apps", "registry_on", "\tdata_apps", "\u00a0data_apps", "\ufeffdata_deny", "\u2003data_registry", "\u000bdata_apps", "data-deny", "DATA-APPS", "metadata", "database"]) {
    const c = await load(cfg({ apps: { "my-app": app() }, data_apps: ["my-app"], data_registry: true, [key]: ["bad-app"] }));
    assert.notEqual(c, null, key);
    assert.equal(c.data_apps_ok, false, key);
    assert.equal(c.data_registry, false, key);
    assert.equal(dataStatus(c, "my-app"), "data_config_bad", key);
    assert.deepEqual(Object.keys(c.apps), ["my-app"]);
  }
  for (const key of ["ceilings", "platform_note"]) {
    assert.equal((await load(cfg({ [key]: 1 }))).data_apps_ok, true, `${key} is not a data key`);
  }
});
test("dataStatus: the documented order holds between the older switches and the deny list (410, 503, 403)", () => {
  const c = (o) => ({ platform_enabled: true, apps: {}, data_apps: ["a1"], data_deny: ["a1"], data_registry: true, ...o });
  assert.equal(dataStatus(c({ apps: { a1: app({ enabled: false }) } }), "a1"), "app_disabled", "410 before the deny's 403");
  assert.equal(dataStatus(c({ data_apps_ok: false }), "a1"), "data_config_bad", "503 before the deny's 403");
  assert.equal(dataStatus(c({ platform_enabled: false }), "a1"), "platform_disabled");
  assert.equal(dataStatus(c(), "a1"), "denied");
});
test("a bad data key empties every data list it came with (nothing is half-read)", async () => {
  const c = await load(cfg({ data_apps: ["my-app"], data_deny: ["x1-app"], data_registry: "yes" }));
  assert.deepEqual([c.data_apps, c.data_deny, c.data_registry, c.data_apps_ok], [[], [], false, false]);
});
