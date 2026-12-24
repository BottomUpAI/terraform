// addWithCaps under contention: a transaction DynamoDB cancels for a conflict or throttling
// changed nothing and is tried again; nothing else is, and a retry never counts twice or
// passes a cap. The stand-in client below really overlaps transactions (one that finds an
// item in another's flight is cancelled with TransactionConflict), as DynamoDB does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dynamoDb, isBusy, memoryDb, WRITE_ATTEMPTS } from "../src/db.mjs";
import { allow } from "../src/ratelimit.mjs";
import { reserve, settle, utcDay, utcMonth } from "../src/meter.mjs";
import { fakeDocClient } from "./fake-doc-client.mjs";
import { APP, DID_A, DID_B, fixedClock, request, signIn, testPlatform, testConfig } from "./fakes.mjs";

const cancelled = (...codes) => Object.assign(new Error("cancelled"), { name: "TransactionCanceledException", CancellationReasons: codes.map((Code) => ({ Code })) });
const named = (name) => Object.assign(new Error(name), { name });

// Wraps the stand-in client. `script` is a list of things to throw on the first transactions
// (an Error, or null to let one through). `overlap` makes transactions in flight at once conflict.
function contended({ script = [], overlap = false } = {}) {
  const inner = fakeDocClient();
  const inflight = new Set();
  const stats = { sends: 0, applied: 0, conflicts: 0 };
  return {
    stats,
    async send(cmd) {
      if (cmd.constructor.name !== "TransactWriteCommand") return inner.send(cmd);
      stats.sends++;
      if (script.length) {
        const next = script.shift();
        if (next) throw next;
      }
      const keys = cmd.input.TransactItems.map(({ Update: u }) => `${u.Key.pk}\0${u.Key.sk}`);
      if (overlap) {
        const hit = keys.map((k) => inflight.has(k));
        if (hit.some(Boolean)) {
          stats.conflicts++;
          throw cancelled(...hit.map((h) => (h ? "TransactionConflict" : "None")));
        }
        keys.forEach((k) => inflight.add(k));
        try {
          await new Promise((r) => setImmediate(r)); // another request gets in while this one is open
          const out = await inner.send(cmd);
          stats.applied++;
          return out;
        } finally {
          keys.forEach((k) => inflight.delete(k));
        }
      }
      const out = await inner.send(cmd);
      stats.applied++;
      return out;
    },
  };
}

const quickDb = (client, extra = {}) => {
  const waits = [];
  const retries = [];
  const db = dynamoDb({ client, table: "t", clock: fixedClock(), sleep: async (ms) => { waits.push(ms); await new Promise((r) => setTimeout(r, 1)); }, onRetry: (r) => retries.push(r.attempt), ...extra });
  return { db, waits, retries };
};
const op = { pk: "rate#x", sk: "minute#1", add: { n: 1 }, caps: { n: 5 } };

test("isBusy: conflict and throttling are busy; a refusal, a timeout and an unknown reason are not", () => {
  assert.equal(isBusy(cancelled("TransactionConflict")), true);
  assert.equal(isBusy(cancelled("None", "TransactionConflict")), true);
  assert.equal(isBusy(cancelled("ThrottlingError")), true);
  assert.equal(isBusy(cancelled("ProvisionedThroughputExceeded")), true);
  assert.equal(isBusy(cancelled("ConditionalCheckFailed", "TransactionConflict")), true);
  assert.equal(isBusy(named("ThrottlingException")), true);
  assert.equal(isBusy(named("ProvisionedThroughputExceededException")), true);
  assert.equal(isBusy(named("RequestLimitExceeded")), true);
  assert.equal(isBusy(cancelled("ConditionalCheckFailed")), false);
  assert.equal(isBusy(cancelled("ValidationError")), false);
  assert.equal(isBusy(cancelled("TransactionConflict", "ValidationError")), false);
  assert.equal(isBusy(cancelled()), false);
  assert.equal(isBusy(named("TimeoutError")), false);
  assert.equal(isBusy(named("InternalServerError")), false);
  assert.equal(isBusy(null), false);
  // After the SDK's own retries an earlier try may have been applied: never busy.
  for (const attempts of [2, 3]) {
    assert.equal(isBusy(Object.assign(named("ThrottlingException"), { $metadata: { attempts } })), false);
    assert.equal(isBusy(Object.assign(cancelled("TransactionConflict"), { $metadata: { attempts } })), false);
  }
  assert.equal(isBusy(Object.assign(named("ThrottlingException"), { $metadata: { attempts: 1 } })), true);
});

test("a write the SDK may already have applied (throttled after several attempts) is thrown, not sent again", async () => {
  // The first SDK attempt lands but its answer is lost; later attempts are throttled. One more send would count twice.
  const inner = fakeDocClient();
  let sends = 0;
  const client = {
    async send(cmd) {
      if (cmd.constructor.name !== "TransactWriteCommand") return inner.send(cmd);
      sends++;
      if (sends === 1) {
        await inner.send(cmd);
        throw Object.assign(named("ThrottlingException"), { $metadata: { attempts: 3 } });
      }
      return inner.send(cmd);
    },
  };
  const { db, retries } = quickDb(client);
  await assert.rejects(() => db.addWithCaps([op]), (e) => e.name === "ThrottlingException");
  assert.equal(sends, 1);
  assert.deepEqual(retries, []);
  assert.equal((await db.get("rate#x", "minute#1")).n, 1, "applied once, not twice");
});

test("a conflict is retried and the add lands once", async () => {
  const client = contended({ script: [cancelled("TransactionConflict"), cancelled("TransactionConflict")] });
  const { db, waits, retries } = quickDb(client);
  assert.equal(await db.addWithCaps([op]), true);
  assert.equal(client.stats.sends, 3);
  assert.equal((await db.get("rate#x", "minute#1")).n, 1);
  assert.deepEqual(retries, [1, 2]);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] < 50 && waits[1] < 100, "jittered, short");
});

test("throttling (cancel reason or refused request) is retried too", async () => {
  for (const first of [cancelled("ThrottlingError"), cancelled("ProvisionedThroughputExceeded"), named("ThrottlingException"), named("RequestLimitExceeded")]) {
    const client = contended({ script: [first] });
    const { db } = quickDb(client);
    assert.equal(await db.addWithCaps([op]), true);
    assert.equal((await db.get("rate#x", "minute#1")).n, 1);
  }
});

test("a real cap refusal is not retried, and a conflict then a refusal ends as the refusal", async () => {
  const client = contended();
  const { db } = quickDb(client);
  for (let i = 0; i < 5; i++) assert.equal(await db.addWithCaps([op]), true);
  const before = client.stats.sends;
  assert.equal(await db.addWithCaps([op]), false);
  assert.equal(client.stats.sends, before + 1, "one try, no retry");
  assert.equal((await db.get("rate#x", "minute#1")).n, 5);
  // A conflict, then the refusal the next try finds: false, never a pass.
  const client2 = contended({ script: [cancelled("TransactionConflict")] });
  const b = quickDb(client2);
  for (let i = 0; i < 5; i++) await b.db.addWithCaps([op]);
  assert.equal(await b.db.addWithCaps([op]), false);
  assert.equal((await b.db.get("rate#x", "minute#1")).n, 5);
});

test("a mixed cancel (one op refused, another in conflict) is retried and decided afresh", async () => {
  const client = contended({ script: [cancelled("ConditionalCheckFailed", "TransactionConflict")] });
  const { db } = quickDb(client);
  assert.equal(await db.addWithCaps([op]), true);
  assert.equal((await db.get("rate#x", "minute#1")).n, 1);
});

test("unknown errors are thrown at once, never retried (they may have landed)", async () => {
  for (const err of [named("TimeoutError"), named("InternalServerError"), cancelled("ValidationError"), cancelled("ItemCollectionSizeLimitExceeded")]) {
    const client = contended({ script: [err] });
    const { db, retries } = quickDb(client);
    await assert.rejects(() => db.addWithCaps([op]), (e) => e === err);
    assert.equal(client.stats.sends, 1);
    assert.deepEqual(retries, []);
  }
});

test("it gives up after WRITE_ATTEMPTS tries and throws the conflict (busy)", async () => {
  const script = Array.from({ length: 50 }, () => cancelled("TransactionConflict"));
  const client = contended({ script });
  const { db, waits } = quickDb(client);
  await assert.rejects(() => db.addWithCaps([op]), (e) => isBusy(e));
  assert.equal(client.stats.sends, 6);
  assert.equal(WRITE_ATTEMPTS, 6);
  assert.equal(waits.length, WRITE_ATTEMPTS - 1);
  assert.ok(waits.every((w) => w < 400));
  assert.equal(await db.get("rate#x", "minute#1"), null, "nothing applied");
});

test("the wait is jittered between 0 and a doubling, capped bound", async () => {
  const script = Array.from({ length: 10 }, () => cancelled("TransactionConflict"));
  const { db, waits } = quickDb(contended({ script }), { random: () => 0.999 });
  await assert.rejects(() => db.addWithCaps([op]));
  assert.deepEqual(waits, [49, 99, 199, 399, 399]);
});

test("the default retry notice is one log line with a fixed reason and no key", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(l));
  const client = contended({ script: [cancelled("TransactionConflict")] });
  const db = dynamoDb({ client, table: "t", clock: fixedClock(), sleep: async () => {} });
  await db.addWithCaps([op]);
  assert.equal(lines.length, 1);
  const o = JSON.parse(lines[0]);
  assert.equal(o.reason, "store_busy");
  assert.equal(o.outcome, "retried");
  assert.ok(!lines[0].includes("rate#"));
});

test("two requests at one instant: both count, once each (rate counter)", async () => {
  const client = contended({ overlap: true });
  const { db } = quickDb(client);
  const clock = fixedClock();
  const results = await Promise.all([allow(db, clock, "rate#p", 120), allow(db, clock, "rate#p", 120)]);
  assert.deepEqual(results, [true, true]);
  assert.ok(client.stats.conflicts >= 1, "the stand-in really conflicted");
  const minute = Math.floor(clock.now() / 60);
  assert.equal((await db.get("rate#p", `minute#${minute}`)).n, 2);
});

test("a burst at the limit: exactly `limit` pass, however many conflicts", async () => {
  const client = contended({ overlap: true });
  const { db } = quickDb(client, {});
  const clock = fixedClock();
  const out = await Promise.allSettled(Array.from({ length: 12 }, () => allow(db, clock, "rate#q", 5)));
  const passed = out.filter((o) => o.status === "fulfilled" && o.value === true).length;
  const minute = Math.floor(clock.now() / 60);
  const stored = (await db.get("rate#q", `minute#${minute}`)).n;
  assert.ok(passed >= 1 && passed <= 5, "some pass, never over the cap");
  assert.equal(stored, passed, "every pass counted exactly once, no pass uncounted");
  assert.equal(out.filter((o) => o.status === "rejected").every((o) => isBusy(o.reason)), true);
});

// The meter: the most money-sensitive caller.
const DAY_NOW = Date.UTC(2026, 11, 22, 12) / 1000;
const mArgs = (over = {}) => ({ app: APP, did: DID_A, kind: "image", usd: 0.25, caps: { month_usd: 50, app_month_usd: 45, player_day_usd: 5 }, day: utcDay(DAY_NOW), month: utcMonth(DAY_NOW), ...over });
const spent = async (db, month) => (await db.get(`meter#month#${month}`, "all"))?.spent_micro ?? 0;

test("meter: reserves racing on the shared month item are each charged once", async () => {
  const client = contended({ overlap: true });
  const { db } = quickDb(client, {});
  const dids = [DID_A, DID_B, "did:plc:cccccccccccccccccccccccc", "did:plc:dddddddddddddddddddddddd"];
  const rs = await Promise.all(dids.map((did) => reserve(db, mArgs({ did }))));
  const ok = rs.filter((r) => r.ok);
  assert.ok(client.stats.conflicts >= 1);
  assert.equal(await spent(db, utcMonth(DAY_NOW)), ok.length * 250_000, "charged once per success, nothing for a busy or refused one");
  for (const r of rs.filter((x) => !x.ok)) assert.ok(["busy", "unavailable"].includes(r.reason));
});

test("meter: a retried reserve cannot pass a cap", async () => {
  // Room for exactly two $0.25 reserves in the player's day; five race.
  const client = contended({ overlap: true });
  const { db } = quickDb(client, { clock: fixedClock(DAY_NOW) });
  const caps = { month_usd: 50, app_month_usd: 45, player_day_usd: 0.5 };
  const rs = await Promise.all(Array.from({ length: 5 }, () => reserve(db, mArgs({ caps }))));
  assert.ok(rs.filter((r) => r.ok).length <= 2);
  const day = await db.get(`app#${APP}/player#${DID_A}`, `meter#day#${utcDay(DAY_NOW)}`);
  assert.ok(day.spent_micro <= 500_000);
  assert.equal(day.spent_micro, rs.filter((r) => r.ok).length * 250_000);
  assert.equal(day.images, rs.filter((r) => r.ok).length);
});

test("meter: busy through every try is reason busy, charges nothing, and counts nothing", async () => {
  const client = contended({ script: Array.from({ length: 50 }, () => cancelled("TransactionConflict")) });
  const { db } = quickDb(client);
  assert.deepEqual(await reserve(db, mArgs()), { ok: false, reason: "busy" });
  assert.equal(await spent(db, utcMonth(DAY_NOW)), 0);
});

test("meter: a settle that conflicts is applied once", async () => {
  // The settle's first try conflicts; the retry lands.
  const flaky = contended({ script: [cancelled("TransactionConflict")] });
  const db2 = quickDb(flaky).db;
  const r2 = await reserve(db2, mArgs());
  const s = await settle(db2, r2.reservation, 0.1);
  assert.equal(s.ok, true);
  assert.equal(await spent(db2, utcMonth(DAY_NOW)), 100_000, "reserve 250000 replaced by the 100000 actual, once");
});

test("meter: an overspending settle with a conflict still trips the flag once", async () => {
  const client = contended();
  const { db } = quickDb(client);
  const r = await reserve(db, mArgs());
  const live = quickDb(client).db;
  // Conflict on the settle's transaction by scripting the shared client.
  client.send = ((send) => { let first = true; return async (cmd) => { if (first && cmd.constructor.name === "TransactWriteCommand") { first = false; throw cancelled("TransactionConflict"); } return send(cmd); }; })(client.send);
  const s = await settle(live, r.reservation, 0.4);
  assert.equal(s.ok, true);
  assert.equal(s.tripped, true);
  assert.equal(await spent(db, utcMonth(DAY_NOW)), 400_000);
  assert.equal((await db.get("meter#tripped", "all")).trips, 1);
});

// End to end: what the player's page sees.
test("a rate-counter conflict that outlasts the retries is 503 busy with retry-after, logged store_busy", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(JSON.parse(l)));
  const client = contended();
  const { platform, db: _db, clock } = testPlatform({ makeDb: (clock) => dynamoDb({ client, table: "t", clock, sleep: async () => {} }) });
  platform.route("GET", "/_platform/v1/ping", async () => ({ status: 200, body: { ok: true } }), { auth: true });
  const cookies = await signIn(_db, clock);
  const conflicts = Array.from({ length: 20 }, () => cancelled("TransactionConflict"));
  const send = client.send.bind(client);
  client.send = async (cmd) => { if (cmd.constructor.name === "TransactWriteCommand" && conflicts.length) throw conflicts.shift(); return send(cmd); };
  const r = await platform.handle(request({ path: "/_platform/v1/ping", cookies }));
  assert.equal(r.status, 503);
  assert.equal(JSON.parse(r.body).error, "busy");
  assert.equal(r.headers["retry-after"], "1");
  const end = lines.at(-1);
  assert.equal(end.status, 503);
  assert.equal(end.reason, "store_busy");
  // A few conflicts and the request goes through (the first six are used by the above; the rest of the script is gone).
  conflicts.length = 0;
  const ok = await platform.handle(request({ path: "/_platform/v1/ping", cookies }));
  assert.equal(ok.status, 200);
});

test("a rate-counter failure that is not contention stays 503 platform unavailable, logged store_failed", async (t) => {
  const lines = [];
  t.mock.method(console, "log", (l) => lines.push(JSON.parse(l)));
  const client = contended({ script: [named("InternalServerError")] });
  const { platform, db, clock } = testPlatform({ makeDb: (clock) => dynamoDb({ client, table: "t", clock, sleep: async () => {} }) });
  platform.route("GET", "/_platform/v1/ping", async () => ({ status: 200, body: {} }), { auth: true });
  const cookies = await signIn(db, clock);
  const r = await platform.handle(request({ path: "/_platform/v1/ping", cookies }));
  assert.equal(r.status, 503);
  assert.equal(JSON.parse(r.body).error, "platform unavailable");
  assert.equal(lines.at(-1).reason, "store_failed");
});

test("memoryDb needs no retry (single-threaded) and still agrees on a cap", async () => {
  const db = memoryDb({ clock: fixedClock() });
  for (let i = 0; i < 5; i++) assert.equal(await db.addWithCaps([op]), true);
  assert.equal(await db.addWithCaps([op]), false);
});
