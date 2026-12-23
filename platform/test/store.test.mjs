// The per-player store and its versions, GET /me's data_version, DELETE /me
// and the purge script. Everything is a fake; nothing here touches AWS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { playerPk, sessionPk } from "../src/app.mjs";
import { MOOTS_SK, POSTS_SK } from "../src/bsky.mjs";
import { mediaKey } from "../src/media.mjs";
import { purgeApp } from "../scripts/purge-app.mjs";
import { APP, BUCKET, DID_A, DID_B, SAME_SITE, request, signIn, testConfig, testPlatform } from "./fakes.mjs";

const DAY = 86400;
const OTHER_APP = "day-shift";
const body = (res) => JSON.parse(res.body);
const quietly = (t) => t.mock.method(console, "log", () => {});
const hash16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

const manifest = (over = {}) => ({
  platform: 1,
  title: "Night Shift",
  uses: ["auth", "store"],
  store_version: 1,
  store_since: 1,
  ...over,
});

function storeConfig() {
  const c = testConfig();
  c.apps[OTHER_APP] = { enabled: true, allowlist_dids: [DID_A, DID_B] };
  return c;
}

async function storePlatform(m = manifest()) {
  const p = testPlatform({ config: storeConfig(), manifest: JSON.stringify(m) });
  p.s3.objects[`${BUCKET}/registry/${OTHER_APP}.json`] = JSON.stringify(m);
  // A session long enough for the tests that move the clock by months.
  const cookies = await signIn(p.db, p.clock, { ttl: 1000 * DAY });
  // `b` is sent as JSON, `raw` as it is.
  const call = (method, path, { b, raw, c = cookies, app = APP } = {}) =>
    p.platform.handle(request({
      method,
      path: `/_platform/v1/${path}`,
      cookies: c,
      body: raw ?? (b === undefined ? "" : JSON.stringify(b)),
      headers: { "x-akmon-app": app, ...(method === "GET" ? {} : { ...SAME_SITE, origin: `https://${app}.build.bitterbridge.net` }) },
    }));
  // A new manifest, read once the 60 s registry cache is over.
  const publish = (next) => {
    p.s3.objects[`${BUCKET}/registry/${APP}.json`] = JSON.stringify(next);
    p.clock.advance(61);
  };
  return { ...p, cookies, call, publish, pk: playerPk(APP, DID_A) };
}

// --- the brief's tests ---------------------------------------------------------

test("store is per app and per player", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const cookiesB = await signIn(p.db, p.clock, { cookie: "cookie-value-b", did: DID_B, handle: "player-b.test" });
  const cookiesOther = await signIn(p.db, p.clock, { cookie: "cookie-value-other", app: OTHER_APP });
  assert.equal((await p.call("PUT", "store/save", { b: { level: 3 } })).status, 200);
  assert.deepEqual(body(await p.call("GET", "store/save")), { level: 3 });
  assert.deepEqual(body(await p.call("GET", "store")), { save: { level: 3 } });
  // Another player in the same app, and the same player in another app, see nothing.
  assert.equal((await p.call("GET", "store/save", { c: cookiesB })).status, 404);
  assert.deepEqual(body(await p.call("GET", "store", { c: cookiesB })), {});
  assert.equal((await p.call("GET", "store/save", { c: cookiesOther, app: OTHER_APP })).status, 404);
  assert.equal((await p.call("PUT", "store/save", { b: "b's", c: cookiesB })).status, 200);
  assert.deepEqual(body(await p.call("GET", "store/save")), { level: 3 });
  assert.equal(body(await p.call("GET", "store/save", { c: cookiesB })), "b's");
  // The item is the player's, at the version, for 90 days.
  const item = await p.db.get(p.pk, "store#save#v0001");
  assert.equal(item.expires_at, p.clock.now() + 90 * DAY);
  assert.equal(item.bytes, Buffer.byteLength(JSON.stringify({ level: 3 })));
  // DELETE removes it.
  assert.equal((await p.call("DELETE", "store/save")).status, 204);
  assert.equal((await p.call("GET", "store/save")).status, 404);
  assert.equal(body(await p.call("GET", "store/save", { c: cookiesB })), "b's");
  // Not signed in, or without the Origin check: refused.
  assert.equal((await p.call("GET", "store/save", { c: {} })).status, 401);
  const r = await p.platform.handle(request({ method: "PUT", path: "/_platform/v1/store/save", cookies: p.cookies, body: "1" }));
  assert.equal(r.status, 403);
});

test("bad key is 400", async (t) => {
  quietly(t);
  const p = await storePlatform();
  for (const key of ["Upper", "has.dot", "a%23b", "x".repeat(65), "sp%20ace", "%E2%82%AC"]) {
    assert.equal((await p.call("PUT", `store/${key}`, { b: 1 })).status, 400, key);
    assert.equal((await p.call("GET", `store/${key}`)).status, 400, key);
    assert.equal((await p.call("DELETE", `store/${key}`)).status, 400, key);
  }
  // A value that isn't JSON is 400 too.
  assert.equal((await p.call("PUT", "store/ok", { raw: "{nope" })).status, 400);
  assert.equal((await p.call("PUT", "store/ok", { raw: "" })).status, 400);
  assert.equal((await p.call("PUT", `store/${"x".repeat(64)}`, { b: 1 })).status, 200);
  assert.equal((await p.call("PUT", "store/a_b-9", { b: null })).status, 200);
  assert.equal(body(await p.call("GET", "store/a_b-9")), null);
});

test("value over 64 KB is 413", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const fits = JSON.stringify("x".repeat(64 * 1024 - 2));
  assert.equal(Buffer.byteLength(fits), 64 * 1024);
  assert.equal((await p.call("PUT", "store/big", { raw: fits })).status, 200);
  const over = JSON.stringify("x".repeat(64 * 1024 - 1));
  assert.equal((await p.call("PUT", "store/big", { raw: over })).status, 413);
  assert.equal(body(await p.call("GET", "store/big")).length, 64 * 1024 - 2);
});

test("201st key is 413", async (t) => {
  quietly(t);
  const p = await storePlatform();
  for (let i = 0; i < 200; i++) {
    p.clock.advance(1); // under 120 requests a minute
    assert.equal((await p.call("PUT", `store/k${i}`, { b: i })).status, 200);
  }
  assert.equal((await p.call("PUT", "store/k200", { b: 200 })).status, 413);
  // Overwriting a key it has is fine.
  assert.equal((await p.call("PUT", "store/k5", { b: "five" })).status, 200);
  assert.equal(Object.keys(body(await p.call("GET", "store"))).length, 200);
  assert.equal((await p.call("DELETE", "store/k0")).status, 204);
  assert.equal((await p.call("PUT", "store/k200", { b: 200 })).status, 200);
});

test("over 1 MB per player is 413", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const value = JSON.stringify("y".repeat(60_000)); // 60,002 bytes
  for (let i = 0; i < 17; i++) assert.equal((await p.call("PUT", `store/v${i}`, { raw: value })).status, 200);
  // 17 x 60,002 = 1,020,034; one more would pass 1,048,576.
  assert.equal((await p.call("PUT", "store/v17", { raw: value })).status, 413);
  // Overwriting counts the new value in place of the old one.
  assert.equal((await p.call("PUT", "store/v0", { raw: value })).status, 200);
  assert.equal((await p.call("PUT", "store/small", { raw: JSON.stringify("z".repeat(28_000)) })).status, 200);
  assert.equal((await p.call("PUT", "store/small2", { raw: JSON.stringify("z".repeat(1_000)) })).status, 413);
  // The count is from the stored items: another app's or player's items don't count, deleted ones don't either.
  assert.equal((await p.call("DELETE", "store/v1")).status, 204);
  assert.equal((await p.call("PUT", "store/small2", { raw: JSON.stringify("z".repeat(1_000)) })).status, 200);
});

test("reset hides older versions", async (t) => {
  quietly(t);
  const p = await storePlatform();
  assert.equal((await p.call("PUT", "store/save", { b: "v1 value" })).status, 200);
  p.publish(manifest({ store_version: 2, store_since: 2, store_change: "reset" }));
  assert.equal((await p.call("GET", "store/save")).status, 404);
  assert.deepEqual(body(await p.call("GET", "store")), {});
  // Hidden, not deleted, and kept only 30 days from the read that saw it.
  const hidden = await p.db.get(p.pk, "store#save#v0001");
  assert.notEqual(hidden, null);
  assert.ok(hidden.expires_at <= p.clock.now() + 30 * DAY);
  assert.equal((await p.call("PUT", "store/save", { b: "v2 value" })).status, 200);
  assert.equal(body(await p.call("GET", "store/save")), "v2 value");
  // A later read never raises it.
  const lowered = (await p.db.get(p.pk, "store#save#v0001")).expires_at;
  p.clock.advance(DAY);
  assert.equal((await p.call("GET", "store")).status, 200);
  assert.equal((await p.db.get(p.pk, "store#save#v0001")).expires_at, lowered);
  // Rolled back to since 1 within 30 days: the v1 value is visible again, for 90 days.
  p.clock.advance(10 * DAY);
  p.publish(manifest());
  assert.equal(body(await p.call("GET", "store/save")), "v1 value");
  assert.equal((await p.db.get(p.pk, "store#save#v0001")).expires_at, p.clock.now() + 90 * DAY);
});

test("migrate keeps older versions readable", async (t) => {
  quietly(t);
  const p = await storePlatform();
  assert.equal((await p.call("PUT", "store/save", { b: { old: true } })).status, 200);
  p.publish(manifest({ store_version: 2, store_since: 1, store_change: "migrate" }));
  assert.deepEqual(body(await p.call("GET", "store/save")), { old: true });
  assert.equal((await p.call("PUT", "store/save", { b: { shape: 2 } })).status, 200);
  assert.notEqual(await p.db.get(p.pk, "store#save#v0002"), null);
  assert.deepEqual((await p.db.get(p.pk, "store#save#v0001")).value, JSON.stringify({ old: true }));
  assert.deepEqual(body(await p.call("GET", "store/save")), { shape: 2 });
  assert.deepEqual(body(await p.call("GET", "store")), { save: { shape: 2 } });
  // DELETE removes the visible version only: the v1 value shows through, and a second DELETE removes it.
  assert.equal((await p.call("DELETE", "store/save")).status, 204);
  assert.equal(await p.db.get(p.pk, "store#save#v0002"), null);
  assert.deepEqual(body(await p.call("GET", "store/save")), { old: true });
  assert.equal((await p.call("DELETE", "store/save")).status, 204);
  assert.equal((await p.call("GET", "store/save")).status, 404);
  assert.equal(await p.db.get(p.pk, "store#save#v0001"), null);
});

test("rollback across a bump hides newer values for 30 days", async (t) => {
  quietly(t);
  const p = await storePlatform(manifest({ store_version: 2, store_since: 1 }));
  assert.equal((await p.call("PUT", "store/save", { b: "two" })).status, 200);
  // Rolled back to version 1.
  p.publish(manifest());
  assert.equal((await p.call("GET", "store/save")).status, 404);
  const hidden = await p.db.get(p.pk, "store#save#v0002");
  assert.notEqual(hidden, null, "not deleted");
  assert.ok(hidden.expires_at <= p.clock.now() + 30 * DAY);
  // A write at version 1 meanwhile is its own value.
  assert.equal((await p.call("PUT", "store/save", { b: "one" })).status, 200);
  assert.equal(body(await p.call("GET", "store/save")), "one");
  // Forward to 2 again within 30 days: the newer value is back.
  p.clock.advance(10 * DAY);
  p.publish(manifest({ store_version: 2, store_since: 1 }));
  assert.equal(body(await p.call("GET", "store/save")), "two");
  // Seen again, it is idle-timed for 90 days once more.
  assert.equal((await p.db.get(p.pk, "store#save#v0002")).expires_at, p.clock.now() + 90 * DAY);
  // Rolled back and left there: gone after 30 days.
  p.publish(manifest());
  assert.equal(body(await p.call("GET", "store")).save, "one");
  p.clock.advance(30 * DAY);
  p.publish(manifest({ store_version: 2, store_since: 1 }));
  assert.equal(body(await p.call("GET", "store/save")), "one");
});

test("reads and writes keep a value for 90 days idle", async (t) => {
  quietly(t);
  const p = await storePlatform();
  assert.equal((await p.call("PUT", "store/save", { b: 1 })).status, 200);
  p.clock.advance(80 * DAY);
  assert.equal(body(await p.call("GET", "store/save")), 1);
  assert.equal((await p.db.get(p.pk, "store#save#v0001")).expires_at, p.clock.now() + 90 * DAY);
  p.clock.advance(80 * DAY);
  assert.deepEqual(body(await p.call("GET", "store")), { save: 1 });
  p.clock.advance(89 * DAY);
  assert.equal(body(await p.call("GET", "store/save")), 1);
  p.clock.advance(91 * DAY);
  assert.equal((await p.call("GET", "store/save")).status, 404);
});

test("a store that can't be read or written is 503", async (t) => {
  quietly(t);
  const p = await storePlatform();
  assert.equal((await p.call("PUT", "store/save", { b: 1 })).status, 200);
  const failing = async (method, fn) => {
    const real = p.db[method];
    p.db[method] = async () => { throw new Error("throttled"); };
    try {
      return await fn();
    } finally {
      p.db[method] = real;
    }
  };
  for (const [m, path, opts] of [["GET", "store/save"], ["GET", "store"], ["PUT", "store/save", { b: 2 }], ["DELETE", "store/save"], ["GET", "me"]]) {
    assert.equal((await failing("query", () => p.call(m, path, opts))).status, 503, `${m} ${path}`);
  }
  assert.equal((await failing("put", () => p.call("PUT", "store/other", { b: 2 }))).status, 503);
  assert.equal((await failing("delete", () => p.call("DELETE", "store/save"))).status, 503);
  // A read that moves the expiry on and can't: 503 too.
  p.clock.advance(2 * DAY);
  assert.equal((await failing("addWithCaps", () => p.call("GET", "store/save"))).status, 503);
  // Nothing changed.
  assert.equal(body(await p.call("GET", "store/save")), 1);
  assert.equal((await p.call("GET", "store/other")).status, 404);
});

test("an app that doesn't use store gets 403", async (t) => {
  quietly(t);
  const p = await storePlatform({ platform: 1, title: "No Store", uses: ["auth"] });
  assert.equal((await p.call("GET", "store/save")).status, 403);
  assert.equal((await p.call("PUT", "store/save", { b: 1 })).status, 403);
  assert.equal((await p.call("GET", "store")).status, 403);
  const me = body(await p.call("GET", "me"));
  assert.equal(me.store_version, null);
  assert.equal(me.data_version, 0);
});

test("me reports data_version", async (t) => {
  quietly(t);
  const p = await storePlatform(manifest({ store_version: 2, store_since: 1 }));
  assert.equal(body(await p.call("GET", "me")).data_version, 0);
  await p.db.put({ pk: p.pk, sk: "store#save#v0001", value: "1", bytes: 1, expires_at: p.clock.now() + 90 * DAY });
  let me = body(await p.call("GET", "me"));
  assert.equal(me.store_version, 2);
  assert.equal(me.data_version, 1);
  assert.equal((await p.call("PUT", "store/other", { b: 2 })).status, 200);
  assert.equal(body(await p.call("GET", "me")).data_version, 2);
  // Rolled back to 1: the version-2 data is hidden, so the player's data is version 1.
  p.publish(manifest());
  me = body(await p.call("GET", "me"));
  assert.equal(me.store_version, 1);
  assert.equal(me.data_version, 1);
  // A reset to 3 since 3: nothing visible.
  p.publish(manifest({ store_version: 3, store_since: 3 }));
  assert.equal(body(await p.call("GET", "me")).data_version, 0);
});

test("GET /store lists a key named __proto__", async (t) => {
  quietly(t);
  const p = await storePlatform();
  assert.equal((await p.call("PUT", "store/__proto__", { b: { level: 1 } })).status, 200);
  assert.equal((await p.call("PUT", "store/save", { b: 2 })).status, 200);
  assert.deepEqual(body(await p.call("GET", "store/__proto__")), { level: 1 });
  const all = await p.call("GET", "store");
  assert.ok(all.body.includes('"__proto__":{"level":1}'), all.body);
  const listed = body(all);
  assert.deepEqual(Object.keys(listed).sort(), ["__proto__", "save"]);
  assert.deepEqual(listed.__proto__, { level: 1 });
});

// --- DELETE /me ----------------------------------------------------------------

// Everything a player can have in one app: store, account, moots, posts, a job,
// a creature with its object, a motif, two sessions (two browsers).
async function seedPlayer(p, { app = APP, did = DID_A, cookie = "seed" } = {}) {
  const pk = playerPk(app, did);
  const until = p.clock.now() + DAY;
  const media = "0123456789abcdef0123456789abcdef";
  await p.db.put({ pk, sk: "account", did, handle: "someone.test" });
  await p.db.put({ pk, sk: "store#save#v0001", value: "1", bytes: 1, expires_at: until });
  await p.db.put({ pk, sk: MOOTS_SK, moots: [{ ref: "mootRefAAAAAAAA1", did: "did:plc:mmmmmmmmmmmmmmmmmmmmmmmm" }], expires_at: until });
  await p.db.put({ pk, sk: POSTS_SK, posts: [{ text: "hello" }], expires_at: until });
  await p.db.put({ pk, sk: `job#${media}`, status: "done", ref: "mootRefAAAAAAAA1", media, expires_at: until });
  await p.db.put({ pk, sk: `media#${media}`, ref: "mootRefAAAAAAAA1", key: mediaKey(app, did, media), expires_at: until });
  await p.db.put({ pk, sk: "motif#0000000000000000", motifs: {}, expires_at: until });
  p.s3.objects[`${BUCKET}/${mediaKey(app, did, media)}`] = Buffer.from("png");
  const c1 = await signIn(p.db, p.clock, { app, did, cookie: `${cookie}-browser-1` });
  const c2 = await signIn(p.db, p.clock, { app, did, cookie: `${cookie}-browser-2` });
  return { pk, c1, c2, mediaDir: `media/${app}/${hash16(did)}/` };
}

const objectsUnder = (s3, prefix) => Object.keys(s3.objects).filter((k) => k.startsWith(`${BUCKET}/${prefix}`));

test("DELETE /me removes store, media, moots and sessions", async (t) => {
  quietly(t);
  const p = await storePlatform(manifest({ uses: ["auth", "bsky.moots", "store"] }));
  const a = await seedPlayer(p, { cookie: "a" });
  const b = await seedPlayer(p, { did: DID_B, cookie: "b" });
  const other = await seedPlayer(p, { app: OTHER_APP, cookie: "other" });
  assert.equal((await p.call("PUT", "store/more", { b: 2, c: a.c1 })).status, 200);

  // Not from the app's own page: refused, nothing gone.
  const forged = await p.platform.handle(request({ method: "DELETE", path: "/_platform/v1/me", cookies: a.c1 }));
  assert.equal(forged.status, 403);
  assert.equal((await p.db.query(a.pk)).length > 0, true);

  const r = await p.call("DELETE", "me", { c: a.c1 });
  assert.equal(r.status, 204);
  const c = r.cookies[0].toLowerCase();
  assert.ok(c.startsWith("__host-akmon_session=;") && c.includes("max-age=0"));
  // Nothing left for that player in this app: no items, no objects, no sessions (either browser).
  assert.deepEqual(await p.db.query(a.pk), []);
  assert.deepEqual(objectsUnder(p.s3, a.mediaDir), []);
  for (const cookie of [a.c1, a.c2]) {
    assert.equal(await p.db.get(sessionPk(cookie["__Host-akmon_session"]), "session"), null);
    assert.equal((await p.call("GET", "me", { c: cookie })).status, 401);
  }
  // Another player, and the same player in another app, untouched.
  for (const x of [b, other]) {
    assert.equal((await p.db.query(x.pk)).length, 9);
    assert.equal(objectsUnder(p.s3, x.mediaDir).length, 1);
    assert.notEqual(await p.db.get(sessionPk(x.c1["__Host-akmon_session"]), "session"), null);
    assert.notEqual(await p.db.get(sessionPk(x.c2["__Host-akmon_session"]), "session"), null);
  }
  assert.equal((await p.call("GET", "me", { c: b.c2 })).status, 200);
  // The registry is not the player's.
  assert.ok(p.s3.objects[`${BUCKET}/registry/${APP}.json`]);
});

test("DELETE /me keeps the day's meter and the job lock", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const a = await seedPlayer(p, { cookie: "a" });
  await p.db.put({ pk: a.pk, sk: "meter#day#2027-01-15", spent_micro: 4_000_000, images: 19, texts: 2, expires_at: p.clock.now() + 3 * DAY });
  await p.db.put({ pk: a.pk, sk: "lock#ai", job: "0123456789abcdef0123456789abcdef", expires_at: p.clock.now() + 600 });
  assert.equal((await p.call("DELETE", "me", { c: a.c1 })).status, 204);
  // Erasing is not a way round the day's caps or the one running job.
  assert.deepEqual((await p.db.query(a.pk)).map((i) => i.sk), ["lock#ai", "meter#day#2027-01-15"]);
  const day = await p.db.get(a.pk, "meter#day#2027-01-15");
  assert.equal(day.spent_micro, 4_000_000);
  assert.equal(day.images, 19);
  assert.equal(day.texts, 2);
});

test("concurrent or failing erases can't reset the day's meter or the lock", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const a = await seedPlayer(p, { cookie: "a" });
  const day = { pk: a.pk, sk: "meter#day#2027-01-15", spent_micro: 4_000_000, images: 19, texts: 2, expires_at: p.clock.now() + 3 * DAY };
  const lock = { pk: a.pk, sk: "lock#ai", job: "0123456789abcdef0123456789abcdef", expires_at: p.clock.now() + 600 };
  await p.db.put(day);
  await p.db.put(lock);
  // Nothing an erase does touches them: no delete, no put, no add.
  const touched = [];
  for (const m of ["put", "delete", "addWithCaps"]) {
    const real = p.db[m].bind(p.db);
    p.db[m] = async (...args) => {
      const keys = m === "addWithCaps" ? args[0].map((op) => op.sk) : [m === "put" ? args[0].sk : args[1]];
      for (const sk of keys) if (sk === day.sk || sk === lock.sk) touched.push(`${m} ${sk}`);
      return real(...args);
    };
  }
  // Two erases at once, interleaved at the partition delete.
  const realDelete = p.db.deletePartition.bind(p.db);
  let waiting = [];
  p.db.deletePartition = async (...args) => {
    await new Promise((res) => {
      waiting.push(res);
      if (waiting.length === 2) waiting.forEach((r) => r());
    });
    return realDelete(...args);
  };
  const [r1, r2] = await Promise.all([p.call("DELETE", "me", { c: a.c1 }), p.call("DELETE", "me", { c: a.c2 })]);
  assert.deepEqual([r1.status, r2.status], [204, 204]);
  p.db.deletePartition = realDelete;
  // An erase that fails after the partition delete.
  const b = await seedPlayer(p, { cookie: "again" });
  const realGet = p.db.get.bind(p.db);
  p.db.get = async (pk, sk) => {
    if (sk === "session") throw new Error("table down");
    return realGet(pk, sk);
  };
  assert.equal((await p.call("DELETE", "me", { c: b.c1 })).status, 503);
  p.db.get = realGet;
  assert.deepEqual(touched, []);
  assert.deepEqual({ ...(await p.db.get(a.pk, day.sk)) }, day);
  assert.deepEqual({ ...(await p.db.get(a.pk, lock.sk)) }, lock);
});

test("DELETE /me that can't finish is 503 and keeps the session", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const a = await seedPlayer(p, { cookie: "a" });
  p.s3.objects[`${BUCKET}/${a.mediaDir}0123456789abcdef0123456789abcdef.png`] = new Error("access denied");
  assert.equal((await p.call("DELETE", "me", { c: a.c1 })).status, 503);
  assert.equal((await p.call("GET", "me", { c: a.c1 })).status, 200);
});

test("logout deletes the session's pointer too", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const a = await seedPlayer(p, { cookie: "a" });
  const ptr = sessionPk(a.c1["__Host-akmon_session"]);
  assert.notEqual(await p.db.get(a.pk, ptr), null);
  assert.equal((await p.call("POST", "auth/logout", { c: a.c1 })).status, 204);
  assert.equal(await p.db.get(a.pk, ptr), null);
  assert.notEqual(await p.db.get(a.pk, sessionPk(a.c2["__Host-akmon_session"])), null);
});

// --- purge ---------------------------------------------------------------------

test("purge removes one app only", async (t) => {
  quietly(t);
  const p = await storePlatform();
  const a = await seedPlayer(p, { cookie: "a" });
  const b = await seedPlayer(p, { did: DID_B, cookie: "b" });
  const other = await seedPlayer(p, { app: OTHER_APP, cookie: "other" });
  // A prefix of the name is another app.
  const night = await seedPlayer(p, { app: "night", cookie: "night" });
  await p.db.put({ pk: `oauth#state#s1`, sk: `app#${APP}`, value: "{}", expires_at: p.clock.now() + 600 });
  await p.db.put({ pk: `oauth#state#s2`, sk: `app#${OTHER_APP}`, value: "{}", expires_at: p.clock.now() + 600 });
  await p.db.put({ pk: `oauth#session#${APP}#${DID_A}`, sk: "oauth", value: "{}", expires_at: p.clock.now() + 600 });
  await p.db.put({ pk: `oauth#session#${OTHER_APP}#${DID_A}`, sk: "oauth", value: "{}", expires_at: p.clock.now() + 600 });
  await p.db.put({ pk: "meter#month#2027-01", sk: `app#${APP}`, spent_micro: 5 });
  // A media object with no item.
  p.s3.objects[`${BUCKET}/media/${APP}/ffffffffffffffff/orphan.png`] = Buffer.from("png");

  const lines = [];
  const counts = await purgeApp({ db: p.db, s3: p.s3, bucket: BUCKET, print: (s) => lines.push(s) }, APP);
  // Player A also has the session storePlatform signed in: 10 items and 3 sessions.
  assert.deepEqual(counts, { partitions: 2, items: 10 + 9, shared: 0, sessions: 5, oauth: 2, objects: 3 });
  assert.ok(lines.some((l) => l.includes("19 items")));

  for (const x of [a, b]) {
    assert.deepEqual(await p.db.query(x.pk), []);
    assert.equal(await p.db.get(sessionPk(x.c1["__Host-akmon_session"]), "session"), null);
  }
  assert.deepEqual(objectsUnder(p.s3, `media/${APP}/`), []);
  assert.equal(await p.db.get("oauth#state#s1", `app#${APP}`), null);
  assert.equal(await p.db.get(`oauth#session#${APP}#${DID_A}`, "oauth"), null);
  // The registry entry and the month's accounting stay.
  assert.ok(p.s3.objects[`${BUCKET}/registry/${APP}.json`]);
  assert.notEqual(await p.db.get("meter#month#2027-01", `app#${APP}`), null);
  // Every other app is untouched.
  for (const x of [other, night]) {
    assert.equal((await p.db.query(x.pk)).length, 9);
    assert.equal(objectsUnder(p.s3, x.mediaDir).length, 1);
    assert.notEqual(await p.db.get(sessionPk(x.c1["__Host-akmon_session"]), "session"), null);
  }
  assert.notEqual(await p.db.get("oauth#state#s2", `app#${OTHER_APP}`), null);
  assert.notEqual(await p.db.get(`oauth#session#${OTHER_APP}#${DID_A}`, "oauth"), null);

  // A name that isn't an app name is refused before anything is read.
  for (const bad of ["", "Night", "a", "../x", "night-shift/", "x".repeat(33)]) {
    await assert.rejects(purgeApp({ db: p.db, s3: p.s3, bucket: BUCKET, print: () => {} }, bad), /name/);
  }
  // Run again: nothing left to do.
  assert.deepEqual(await purgeApp({ db: p.db, s3: p.s3, bucket: BUCKET, print: () => {} }, APP), { partitions: 0, items: 0, shared: 0, sessions: 0, oauth: 0, objects: 0 });
});
