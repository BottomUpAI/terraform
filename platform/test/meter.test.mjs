import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryDb, dynamoDb } from "../src/db.mjs";
import { CEILINGS, appSettings, loadConfig } from "../src/config.mjs";
import { playerPk } from "../src/app.mjs";
import {
  RESERVE_OUTPUT_TOKENS,
  TRIPPED_KEY,
  capsFor,
  effectiveCaps,
  loadPrices,
  remaining,
  reserve,
  REFERENCE_IMAGE_INPUT_TOKENS,
  reserveUsd,
  settle,
  toMicro,
  utcDay,
  utcMonth,
} from "../src/meter.mjs";
import { fakeDocClient } from "./fake-doc-client.mjs";
import { APP, DID_A, DID_B, fakeSsm, fixedClock } from "./fakes.mjs";

// The prices in apps.tf, dollars per million tokens.
const PRICES = { text_in: 0.1, text_out: 0.5, image_in: 5, image_out: 30 };
const DAY = "2026-12-22";
const MONTH = "2026-12";
const FULL = { month_usd: CEILINGS.month_usd, app_month_usd: CEILINGS.app_month_usd, player_day_usd: CEILINGS.player_day_usd };
const OTHER_APP = "moot-garden";
// Noon on DAY: the meter items are live (reads hide an item past its expires_at).
const NOW = Date.UTC(2026, 11, 22, 12) / 1000;
const clock = () => fixedClock(NOW);

const monthAll = (month = MONTH) => ({ pk: `meter#month#${month}`, sk: "all" });
const monthApp = (app = APP, month = MONTH) => ({ pk: `meter#month#${month}`, sk: `app#${app}` });
const playerDay = (app = APP, did = DID_A, day = DAY) => ({ pk: playerPk(app, did), sk: `meter#day#${day}` });

async function field(db, { pk, sk }, f) {
  return (await db.get(pk, sk))?.[f] ?? 0;
}

// Seed a counter as if earlier calls had spent it.
async function seed(db, key, add) {
  assert.equal(await db.addWithCaps([{ ...key, add }]), true);
}

const args = (over = {}) => ({ app: APP, did: DID_A, kind: "image", usd: 0.25, caps: FULL, day: DAY, month: MONTH, ...over });

// The reserve/settle tests, run on every Db adapter.
function runMeter(label, makeDb) {
  const name = (s) => `${label}: ${s}`;

  test(name("lowest cap wins"), async () => {
    const db = await makeDb();
    const caps = { month_usd: 50, app_month_usd: 10, player_day_usd: 5 };
    await seed(db, playerDay(), { spent_micro: 4_700_000 }); // $0.30 left for the player today
    const r = await reserve(db, args({ usd: 0.4, caps }));
    assert.deepEqual(r, { ok: false, reason: "budget" });
    assert.equal(await field(db, playerDay(), "spent_micro"), 4_700_000);
    assert.equal(await field(db, monthApp(), "spent_micro"), 0);
    assert.equal(await field(db, monthAll(), "spent_micro"), 0);
    // A reserve that fits all three still goes through.
    assert.equal((await reserve(db, args({ usd: 0.3, caps }))).ok, true);
    assert.equal(await field(db, playerDay(), "spent_micro"), 5_000_000);
  });

  test(name("month cap across apps refuses"), async () => {
    const db = await makeDb();
    await seed(db, monthAll(), { spent_micro: 99_800_000 }); // other apps spent $99.80 this month
    await seed(db, monthApp(OTHER_APP), { spent_micro: 19_800_000 });
    const r = await reserve(db, args({ usd: 0.25, did: DID_B }));
    assert.deepEqual(r, { ok: false, reason: "budget" });
    assert.equal(await field(db, monthApp(), "spent_micro"), 0);
    assert.equal(await field(db, playerDay(APP, DID_B), "spent_micro"), 0);
    assert.equal(await field(db, playerDay(APP, DID_B), "images"), 0);
  });

  test(name("101st image in a day is refused count"), async () => {
    const db = await makeDb();
    for (let i = 0; i < CEILINGS.images_per_player_day; i++) {
      assert.equal((await reserve(db, args({ usd: 0.01 }))).ok, true, `image ${i + 1}`);
    }
    assert.deepEqual(await reserve(db, args({ usd: 0.01 })), { ok: false, reason: "count" });
    assert.equal(await field(db, playerDay(), "images"), 100);
    assert.equal(await field(db, playerDay(), "spent_micro"), 1_000_000);
    // Texts are counted apart, and so is another player.
    assert.equal((await reserve(db, args({ kind: "text", usd: 0.001 }))).ok, true);
    assert.equal((await reserve(db, args({ did: DID_B, usd: 0.01 }))).ok, true);
  });

  test(name("201st text call is refused count"), async () => {
    const db = await makeDb();
    for (let i = 0; i < CEILINGS.texts_per_player_day; i++) {
      assert.equal((await reserve(db, args({ kind: "text", usd: 0.001 }))).ok, true, `text ${i + 1}`);
    }
    assert.deepEqual(await reserve(db, args({ kind: "text", usd: 0.001 })), { ok: false, reason: "count" });
    assert.equal(await field(db, playerDay(), "texts"), 200);
    assert.equal(await field(db, playerDay(), "images"), 0);
    // A new UTC day starts again.
    assert.equal((await reserve(db, args({ kind: "text", usd: 0.001, day: "2026-12-23" }))).ok, true);
  });

  test(name("config unreadable refuses"), async () => {
    const db = await makeDb();
    const config = await loadConfig(fakeSsm({}), fixedClock(), "/apps/config");
    assert.equal(config, null);
    const caps = capsFor(config, APP, { ai_usd_per_player_day: 1 });
    assert.equal(caps, null);
    assert.deepEqual(await reserve(db, args({ caps })), { ok: false, reason: "unavailable" });
    assert.deepEqual(await reserve(db, args({ caps: undefined })), { ok: false, reason: "unavailable" });
    assert.deepEqual(await reserve(db, args({ caps: { month_usd: 50, app_month_usd: NaN, player_day_usd: 5 } })), { ok: false, reason: "unavailable" });
    assert.equal(await db.get(playerDay().pk, playerDay().sk), null);
    assert.equal(await db.get(monthAll().pk, monthAll().sk), null);
    assert.deepEqual(await remaining(db, { app: APP, did: DID_A, caps, day: DAY, month: MONTH, prices: PRICES }), { images: 0, texts: 0 });
  });

  test(name("failed call keeps its reserve"), async () => {
    const db = await makeDb();
    const r = await reserve(db, args({ usd: 0.245 }));
    assert.equal(r.ok, true);
    assert.equal(r.reservation.reserved_micro, 245_000);
    const s = await settle(db, r.reservation, null);
    assert.equal(s.ok, true);
    assert.equal(s.charged_micro, 245_000);
    for (const k of [playerDay(), monthApp(), monthAll()]) assert.equal(await field(db, k, "spent_micro"), 245_000);
    assert.equal(await db.get(TRIPPED_KEY.pk, TRIPPED_KEY.sk), null);
  });

  test(name("settle lowers spend to actual"), async () => {
    const db = await makeDb();
    await seed(db, monthAll(), { spent_micro: 1_000_000 }); // another app's spend stays
    const r = await reserve(db, args({ usd: 0.25 }));
    const s = await settle(db, r.reservation, 0.0400001); // rounded up to 40,001
    assert.equal(s.ok, true);
    assert.equal(s.charged_micro, 40_001);
    assert.equal(await field(db, playerDay(), "spent_micro"), 40_001);
    assert.equal(await field(db, monthApp(), "spent_micro"), 40_001);
    assert.equal(await field(db, monthAll(), "spent_micro"), 1_040_001);
    assert.equal(await field(db, playerDay(), "images"), 1); // the call still counts
    assert.equal(await db.get(TRIPPED_KEY.pk, TRIPPED_KEY.sk), null);
    // Settling twice changes nothing.
    assert.equal((await settle(db, r.reservation, 0)).ok, false);
    assert.equal(await field(db, playerDay(), "spent_micro"), 40_001);
  });

  test(name("over-reserve trips the meter"), async () => {
    const db = await makeDb();
    const r = await reserve(db, args({ usd: 0.25 }));
    const s = await settle(db, r.reservation, 0.4);
    assert.equal(s.ok, true);
    assert.equal(s.charged_micro, 400_000);
    assert.equal(s.tripped, true);
    for (const k of [playerDay(), monthApp(), monthAll()]) assert.equal(await field(db, k, "spent_micro"), 400_000);
    const flag = await db.get(TRIPPED_KEY.pk, TRIPPED_KEY.sk);
    assert.ok(flag);
    assert.equal(flag.expires_at, undefined);
    // Every app and player is refused from now on, and nothing more is charged.
    assert.deepEqual(await reserve(db, args({ usd: 0.01 })), { ok: false, reason: "tripped" });
    assert.deepEqual(await reserve(db, args({ app: OTHER_APP, did: DID_B, kind: "text", usd: 0.001 })), { ok: false, reason: "tripped" });
    assert.equal(await field(db, monthAll(), "spent_micro"), 400_000);
    assert.deepEqual(await remaining(db, { app: APP, did: DID_A, caps: FULL, day: DAY, month: MONTH, prices: PRICES }), { images: 0, texts: 0 });
  });

  test(name("meter items carry a TTL past their period"), async () => {
    const db = await makeDb();
    await reserve(db, args());
    const day = await db.get(playerDay().pk, playerDay().sk);
    const month = await db.get(monthAll().pk, monthAll().sk);
    const app = await db.get(monthApp().pk, monthApp().sk);
    const endOfDay = Date.UTC(2026, 11, 23) / 1000;
    const endOfMonth = Date.UTC(2027, 0, 1) / 1000;
    assert.equal(day.expires_at, endOfDay + 3 * 86400);
    assert.equal(month.expires_at, endOfMonth + 40 * 86400);
    assert.equal(app.expires_at, endOfMonth + 40 * 86400);
  });

  test(name("remaining is calls left at the lowest level, rounded down"), async () => {
    const db = await makeDb();
    const q = (over = {}) => remaining(db, { app: APP, did: DID_A, caps: FULL, day: DAY, month: MONTH, prices: PRICES, ...over });
    // $5 a day / $0.245 nominal image = 20.4 -> 20; text $5 / $0.00065 -> far past 200.
    assert.deepEqual(await q(), { images: 20, texts: 200 });
    await reserve(db, args({ usd: 0.245 }));
    await reserve(db, args({ kind: "text", usd: 0.00065 }));
    assert.deepEqual(await q(), { images: 19, texts: 199 });
    // The month across apps is the lowest level now: $0.50 left -> 2 images.
    await seed(db, monthAll(), { spent_micro: 100_000_000 - 500_000 - 245_000 - 650 });
    assert.deepEqual(await q(), { images: 2, texts: 199 });
    // The app's cap of 0 (not in config) allows nothing.
    assert.deepEqual(await q({ caps: { ...FULL, app_month_usd: 0 } }), { images: 0, texts: 0 });
    // Prices that can't be read allow nothing.
    assert.deepEqual(await q({ prices: null }), { images: 0, texts: 0 });
  });
}

runMeter("memoryDb", async () => memoryDb({ clock: clock() }));
runMeter("dynamoDb (stand-in client)", async () => dynamoDb({ client: fakeDocClient(), table: "t", clock: clock() }));

if (process.env.DDB_ENDPOINT) {
  const { DynamoDBClient, CreateTableCommand } = await import("@aws-sdk/client-dynamodb");
  const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
  const raw = new DynamoDBClient({
    endpoint: process.env.DDB_ENDPOINT,
    region: "us-east-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  const client = DynamoDBDocumentClient.from(raw);
  let n = 0;
  runMeter("dynamoDb (dynamodb-local)", async () => {
    const table = `meter-${process.pid}-${Date.now()}-${n++}`;
    await raw.send(new CreateTableCommand({
      TableName: table,
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }],
      AttributeDefinitions: [
        { AttributeName: "pk", AttributeType: "S" },
        { AttributeName: "sk", AttributeType: "S" },
      ],
    }));
    return dynamoDb({ client, table, clock: clock() });
  });
}

test("db error refuses", async () => {
  const failing = (err) => ({ get: async () => null, addWithCaps: async () => { throw err; } });
  // A generic failure, from the get or from the write.
  assert.deepEqual(await reserve(failing(new Error("network")), args()), { ok: false, reason: "unavailable" });
  const getFails = { get: async () => { throw new Error("throttled"); }, addWithCaps: async () => true };
  assert.deepEqual(await reserve(getFails, args()), { ok: false, reason: "unavailable" });

  // A cancelled transaction (a conflict, not a cap) through the real dynamoDb adapter.
  const cancelled = () => Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: [{ Code: "None" }, { Code: "TransactionConflict" }, { Code: "None" }],
  });
  const client = {
    async send(cmd) {
      if (cmd.constructor.name === "GetCommand") return {};
      throw cancelled();
    },
  };
  // A conflict that outlasts the adapter's retries refuses, and says "busy" (the table, not the AI, is the trouble).
  const db = dynamoDb({ client, table: "t", clock: clock(), sleep: async () => {} });
  await assert.rejects(db.addWithCaps([{ pk: "p", sk: "s", add: { n: 1 } }]), { name: "TransactionCanceledException" });
  assert.deepEqual(await reserve(db, args()), { ok: false, reason: "busy" });
  assert.deepEqual(await reserve(db, args({ kind: "text", usd: 0.001 })), { ok: false, reason: "busy" });
  // Throttling on the write.
  const throttled = dynamoDb({
    client: { async send(cmd) { if (cmd.constructor.name === "GetCommand") return {}; throw Object.assign(new Error("slow down"), { name: "ThrottlingException" }); } },
    table: "t",
    clock: clock(),
    sleep: async () => {},
  });
  assert.deepEqual(await reserve(throttled, args()), { ok: false, reason: "busy" });

  // A failed settle never throws: it says so, and an over-reserve still tries to trip the meter.
  const puts = [];
  const settleFails = { addWithCaps: async () => { throw cancelled(); }, put: async (item) => { puts.push(item); return true; } };
  const reservation = (await reserve(memoryDb({ clock: clock() }), args())).reservation;
  const s = await settle(settleFails, reservation, 1);
  assert.equal(s.ok, false);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].pk, TRIPPED_KEY.pk);
  assert.equal(puts[0].sk, TRIPPED_KEY.sk);

  // remaining fails closed too.
  assert.deepEqual(await remaining(getFails, { app: APP, did: DID_A, caps: FULL, day: DAY, month: MONTH, prices: PRICES }), { images: 0, texts: 0 });
});

test("manifest cap above ceiling is clamped", () => {
  const cfg = { caps: { app_month_usd: 100, player_day_usd: 5 } };
  assert.deepEqual(effectiveCaps(cfg, { ai_usd_per_player_day: 9, ai_usd_per_app_month: 200 }), FULL);
  // Config is clamped as well, even if it skipped appSettings.
  assert.deepEqual(effectiveCaps({ caps: { month_usd: 180, app_month_usd: 160, player_day_usd: 6 } }, undefined), FULL);
  // The lowest of the three wins.
  assert.deepEqual(effectiveCaps(cfg, { ai_usd_per_player_day: 0.5 }), { ...FULL, player_day_usd: 0.5 });
  assert.deepEqual(effectiveCaps({ caps: { app_month_usd: 3, player_day_usd: 1 } }, { ai_usd_per_player_day: 2, ai_usd_per_app_month: 4 }), {
    month_usd: 100, app_month_usd: 3, player_day_usd: 1,
  });
});

test("effectiveCaps: null config, missing app, missing caps", () => {
  // Unreadable config: no caps at all, never the ceilings.
  assert.equal(effectiveCaps(null, {}), null);
  assert.equal(effectiveCaps(undefined, {}), null);
  assert.equal(capsFor(null, APP, undefined), null);
  // App config without caps: the month across apps is the ceiling, the app and its players get 0.
  assert.deepEqual(effectiveCaps({}, undefined), { month_usd: 100, app_month_usd: 0, player_day_usd: 0 });
  assert.deepEqual(effectiveCaps({ caps: {} }, { ai_usd_per_player_day: 1 }), { month_usd: 100, app_month_usd: 0, player_day_usd: 0 });
  // An app the config doesn't name (appSettings: caps 0).
  const config = { platform_enabled: true, apps: { "other-app": { enabled: true, allowlist_dids: [], caps: { ai_usd_per_app_month: 5, ai_usd_per_player_day: 1 } } } };
  assert.deepEqual(capsFor(config, APP, undefined), { month_usd: 100, app_month_usd: 0, player_day_usd: 0 });
  assert.deepEqual(capsFor(config, "other-app", { ai_usd_per_player_day: 0.25 }), { month_usd: 100, app_month_usd: 5, player_day_usd: 0.25 });
  assert.deepEqual(effectiveCaps(appSettings(config, "other-app"), {}), { month_usd: 100, app_month_usd: 5, player_day_usd: 1 });
  // A bad value anywhere counts as 0, not as no cap.
  assert.deepEqual(effectiveCaps({ caps: { app_month_usd: -1, player_day_usd: "5" } }, { ai_usd_per_app_month: NaN }), { month_usd: 100, app_month_usd: 0, player_day_usd: 0 });
});

test("reserveUsd: image and text reserves", () => {
  // Image: 1000 prompt bytes at the dearer input price ($5) + 8000 output tokens at $30.
  assert.equal(RESERVE_OUTPUT_TOKENS.medium, 8000);
  assert.equal(toMicro(reserveUsd("image", { promptChars: 1000, quality: "medium", prices: PRICES })), 245_000);
  assert.equal(toMicro(reserveUsd("image", { promptChars: 1000, quality: "medium", prices: { ...PRICES, text_in: 9 } })), 249_000);
  assert.equal(toMicro(reserveUsd("image", { promptChars: 0, quality: "high", prices: PRICES })), 750_000);
  // Text: (2000 bytes + 1500 for the image input) at $0.10 + 600 output tokens at $0.50.
  assert.equal(toMicro(reserveUsd("text", { promptChars: 2000, maxTokens: 600, prices: PRICES })), 650);
  // Fractions of a micro-dollar round up, never down.
  assert.equal(toMicro(reserveUsd("text", { promptChars: 1, maxTokens: 1, prices: PRICES })), 151);
  assert.equal(toMicro(0.0000001), 1);
  assert.equal(toMicro(0.1), 100_000);
  assert.throws(() => reserveUsd("video", { promptChars: 1, prices: PRICES }), TypeError);
  assert.throws(() => reserveUsd("image", { promptChars: 1, quality: "auto", prices: PRICES }), TypeError);
  assert.throws(() => reserveUsd("text", { promptChars: 1, maxTokens: 1, prices: null }), TypeError);
});

test("reserveUsd: an image call's input image adds REFERENCE_IMAGE_INPUT_TOKENS at image_in", () => {
  assert.equal(REFERENCE_IMAGE_INPUT_TOKENS, 8000);
  // 245,000 as above, + 8000 tokens at $5.
  assert.equal(toMicro(reserveUsd("image", { promptChars: 1000, quality: "medium", inputImages: 1, prices: PRICES })), 285_000);
  assert.equal(toMicro(reserveUsd("image", { promptChars: 1000, quality: "medium", inputImages: 0, prices: PRICES })), 245_000);
  for (const bad of [-1, 1.5, "1", null, NaN]) {
    assert.throws(() => reserveUsd("image", { promptChars: 1, inputImages: bad, prices: PRICES }), TypeError, String(bad));
  }
});

test("loadPrices and the UTC period strings", () => {
  assert.deepEqual(loadPrices({ PRICES: JSON.stringify(PRICES) }), PRICES);
  assert.equal(loadPrices({}), null);
  assert.equal(loadPrices({ PRICES: "{" }), null);
  assert.equal(loadPrices({ PRICES: JSON.stringify({ ...PRICES, image_out: -1 }) }), null);
  assert.equal(loadPrices({ PRICES: JSON.stringify({ text_in: 1 }) }), null);
  const t = Date.UTC(2026, 11, 31, 23, 59, 59) / 1000;
  assert.equal(utcDay(t), "2026-12-31");
  assert.equal(utcMonth(t), "2026-12");
  assert.equal(utcDay(t + 1), "2027-01-01");
  assert.equal(utcMonth(t + 1), "2027-01");
});

test("zero prices are refused", async () => {
  for (const k of ["text_in", "text_out", "image_in", "image_out"]) {
    const zero = { ...PRICES, [k]: 0 };
    assert.equal(loadPrices({ PRICES: JSON.stringify(zero) }), null, k);
    assert.throws(() => reserveUsd("image", { promptChars: 1, prices: zero }), TypeError, k);
    assert.throws(() => reserveUsd("text", { promptChars: 1, maxTokens: 1, prices: zero }), TypeError, k);
    const db = memoryDb({ clock: clock() });
    assert.deepEqual(await remaining(db, { app: APP, did: DID_A, caps: FULL, day: DAY, month: MONTH, prices: zero }), { images: 0, texts: 0 }, k);
  }
});

test("reserve refuses a zero or negative amount, even under a $0 cap", async () => {
  const db = memoryDb({ clock: clock() });
  const none = { month_usd: 0, app_month_usd: 0, player_day_usd: 0 };
  for (const usd of [0, -0, -1, 1e-12]) {
    assert.deepEqual(await reserve(db, args({ usd, caps: none })), { ok: false, reason: usd > 0 ? "budget" : "unavailable" }, String(usd));
  }
  assert.deepEqual(await reserve(db, args({ usd: 0 })), { ok: false, reason: "unavailable" });
  assert.equal(await db.get(playerDay().pk, playerDay().sk), null);
});
