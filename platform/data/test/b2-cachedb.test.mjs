import { test } from "node:test";
import assert from "node:assert/strict";
import * as C from "../src/cachedb.mjs";
import { newDb } from "./b2-util.mjs";

test("row keys, write and read; data is stored as a string", async () => {
  const { db, clock } = newDb();
  const t = clock.now();
  assert.equal(await C.readRow(db, "quakes", "min=2.5&window=day"), null);
  assert.equal(await C.writeRow(db, "quakes", "min=2.5&window=day", { data: { events: [1] }, fetched_at: t, expires_at: t + 100 }), true);
  const row = await C.readRow(db, "quakes", "min=2.5&window=day");
  assert.equal(row.pk, "data#quakes");
  assert.equal(row.sk, "row#min=2.5&window=day");
  assert.equal(typeof row.data, "string");
  assert.deepEqual(C.rowData(row), { events: [1] });
  assert.equal(row.fails, 0);
  assert.equal(C.ageOf(row, t + 42), 42);
  assert.equal(C.ageOf(null, t), null);
  assert.equal(C.rowData({ fails: 1 }), null);
  assert.equal(C.rowData({ data: "{bad" }), null);
  clock.advance(101);
  assert.equal(await C.readRow(db, "quakes", "min=2.5&window=day"), null, "expired rows are hidden");
});

test("an oversize row is refused and nothing is written", async () => {
  const { db, clock } = newDb();
  const t = clock.now();
  assert.equal(await C.writeRow(db, "s", "", { data: { x: "a".repeat(100_000) }, fetched_at: t, expires_at: t + 9 }), false);
  assert.equal(await C.readRow(db, "s", ""), null);
  assert.equal(await C.writeRow(db, "s", "", { data: { x: "a".repeat(99_000) }, fetched_at: t, expires_at: t + 9 }), true);
});

test("writeFailure keeps data on an existing row, else leaves a marker", async () => {
  const { db, clock } = newDb();
  const t = clock.now();
  await C.writeFailure(db, "s", "a=1", { fails: 1, next_try_at: t + 5, expires_at: t + 50 });
  let row = await C.readRow(db, "s", "a=1");
  assert.equal(row.data, undefined);
  assert.equal(row.fails, 1);
  await C.writeRow(db, "s", "a=1", { data: { ok: 1 }, fetched_at: t, expires_at: t + 900 });
  await C.writeFailure(db, "s", "a=1", { fails: 2, next_try_at: t + 9, expires_at: t + 900 }); // the caller passes max(row.expires_at, next_try_at + 1 h): review 4
  row = await C.readRow(db, "s", "a=1");
  assert.deepEqual(C.rowData(row), { ok: 1 });
  assert.equal(row.fails, 2);
  assert.equal(row.next_try_at, t + 9);
  assert.equal(row.expires_at, t + 900);
});

test("markMember only on an existing row, at most once a minute", async () => {
  const { db, clock } = newDb();
  const t = clock.now();
  assert.equal(await C.markMember(db, clock, "s", "a=1"), false);
  assert.equal(await C.readRow(db, "s", "a=1"), null, "a conditional update never makes a row");
  await C.writeRow(db, "s", "a=1", { data: {}, fetched_at: t, expires_at: t + 9999 });
  assert.equal(await C.markMember(db, clock, "s", "a=1"), true);
  assert.equal((await C.readRow(db, "s", "a=1")).member_at, t);
  clock.advance(30);
  assert.equal(await C.markMember(db, clock, "s", "a=1"), false);
  clock.advance(31);
  assert.equal(await C.markMember(db, clock, "s", "a=1", await C.readRow(db, "s", "a=1")), true);
  assert.equal((await C.readRow(db, "s", "a=1")).member_at, t + 61);
  // a row kept across a rewrite keeps member_at when the caller passes it
  await C.writeRow(db, "s", "a=1", { data: {}, fetched_at: t, expires_at: t + 9999, member_at: t + 61 });
  assert.equal((await C.readRow(db, "s", "a=1")).member_at, t + 61);
});

test("lock: exactly one winner among 50 racers; frees; expires", async () => {
  const { db, clock } = newDb();
  const wins = (await Promise.all(Array.from({ length: 50 }, () => C.takeLock(db, clock, "s", "a=1")))).filter(Boolean);
  assert.equal(wins.length, 1);
  assert.equal(await C.takeLock(db, clock, "s", "a=1"), false);
  assert.equal(await C.takeLock(db, clock, "s", "a=2"), true, "other rows lock separately");
  await C.freeLock(db, "s", "a=1");
  assert.equal(await C.takeLock(db, clock, "s", "a=1"), true);
  clock.advance(10);
  assert.equal(await C.takeLock(db, clock, "s", "a=1"), true, "a lock lapses after 10 s");
});

test("tokens: 6 a minute, 2 per source, all or nothing", async () => {
  const { db, clock } = newDb();
  const take = (source, member) => C.takeFetchToken(db, clock, { source, member });
  assert.equal(await take("a", true), true);
  assert.equal(await take("a", true), true);
  assert.equal(await take("a", true), false, "third for one source");
  // the refused source cap must not have burned a platform token: 4 more are left
  for (const s of ["b", "b", "c", "c"]) assert.equal(await take(s, true), true, s);
  assert.equal(await take("d", true), false, "seventh in the minute");
  clock.advance(60);
  assert.equal(await take("d", true), true, "next minute");
});

test("tokens under 200 racers never pass the caps", async () => {
  const { db, clock } = newDb();
  const srcs = ["a", "b", "c", "d", "e"];
  const res = await Promise.all(Array.from({ length: 200 }, (_, i) => C.takeFetchToken(db, clock, { source: srcs[i % 5], member: i % 2 === 0 })));
  const n = res.filter(Boolean).length;
  assert.ok(n <= 6 && n >= 1);
  const all = await db.get("data#budget", `all#${Math.floor(clock.now() / 60)}`);
  assert.equal(all.n, n);
  for (const s of srcs) {
    const it = await db.get("data#budget", `src#${s}#${Math.floor(clock.now() / 60)}`);
    assert.ok((it?.n ?? 0) <= 2);
  }
});

test("reserve: a non-member can never take tokens 4..6, a member can", async () => {
  const { db, clock } = newDb();
  const take = (source, member) => C.takeFetchToken(db, clock, { source, member });
  assert.equal(await take("a", false), true);
  assert.equal(await take("a", false), true);
  assert.equal(await take("b", false), true);
  for (const s of ["c", "d", "e", "f"]) assert.equal(await take(s, false), false, "non-member past 3");
  assert.equal(await take("c", true), true);
  assert.equal(await take("d", true), true);
  assert.equal(await take("e", true), true);
  assert.equal(await take("f", true), false);
  // concurrent mix: 100 non-members cannot get past 3 even when members are absent
  const k = newDb();
  const r = await Promise.all(Array.from({ length: 100 }, (_, i) => C.takeFetchToken(k.db, k.clock, { source: `s${i}`, member: false })));
  assert.equal(r.filter(Boolean).length, 3);
});

test("variantRoom: counts live rows under the source", async () => {
  const { db, clock } = newDb();
  const t = clock.now();
  const put = (c) => C.writeRow(db, "s", c, { data: {}, fetched_at: t, expires_at: t + 100 });
  assert.equal(await C.variantRoom(db, "s", "a=1", 2), true);
  await put("a=1");
  await put("a=2");
  assert.equal(await C.variantRoom(db, "s", "a=3", 2), false);
  assert.equal(await C.variantRoom(db, "s", "a=2", 2), true, "an existing variant is always fine");
  assert.equal(await C.variantRoom(db, "other", "a=3", 2), true);
  clock.advance(101);
  assert.equal(await C.variantRoom(db, "s", "a=3", 2), true, "expired rows do not count");
});
