// scripts/keep-pictures.mjs: the one-time step that takes the old expiry off pictures made before they were kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { keepPictures } from "../scripts/keep-pictures.mjs";
import { memoryDb } from "../src/db.mjs";
import { mediaKey, sharedMediaKey } from "../src/media.mjs";
import { fakeS3, fixedClock } from "./fakes.mjs";

const BUCKET = "test-bucket";
const APP = "app-a";
const DID_A = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const DID_B = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const ID = (n) => String(n).padStart(32, "0");
const SHARED = "shared#portrait#0123456789abcdef#0123456789abcdef#bafkreiabc";
const SOON = 1_800_000_000 + 20 * 86400;

async function world() {
  const clock = fixedClock();
  const db = memoryDb({ clock });
  const s3 = fakeS3();
  const pkA = `app#${APP}/player#${DID_A}`;
  const pkB = `app#${APP}/player#${DID_B}`;
  const sharedPk = `app#${APP}/shared`;
  const png = (key) => (s3.objects[`${BUCKET}/${key}`] = Buffer.from("png"));
  // A's own picture: media, job, gen, all with the old expiry.
  png(mediaKey(APP, DID_A, ID(1)));
  await db.put({ pk: pkA, sk: `media#${ID(1)}`, ref: "r", key: mediaKey(APP, DID_A, ID(1)), expires_at: SOON });
  await db.put({ pk: pkA, sk: `job#${ID(1)}`, status: "done", media: ID(1), gen: "gen#creature#h#r#p", expires_at: SOON });
  await db.put({ pk: pkA, sk: "gen#creature#h#r#p", job: ID(1), expires_at: SOON });
  // A shared picture, held by A and B.
  png(sharedMediaKey(APP, SHARED));
  await db.put({ pk: sharedPk, sk: SHARED, status: "done", job: ID(2), media_key: sharedMediaKey(APP, SHARED), expires_at: SOON });
  for (const [pk, n] of [[pkA, 2], [pkB, 3]]) {
    await db.put({ pk, sk: `media#${ID(n)}`, ref: "r", shared: SHARED, key: sharedMediaKey(APP, SHARED), expires_at: SOON });
    await db.put({ pk, sk: `job#${ID(n)}`, status: "done", media: ID(n), gen: `gen#portrait#h#r#p${n}`, expires_at: SOON });
    await db.put({ pk, sk: `gen#portrait#h#r#p${n}`, job: ID(n), expires_at: SOON });
  }
  // Things that must keep their expiry: a text job and its gen, a session, a counter.
  await db.put({ pk: pkA, sk: `job#${ID(4)}`, status: "done", text: "words", gen: "gen#sign#h#-#p", expires_at: SOON });
  await db.put({ pk: pkA, sk: "gen#sign#h#-#p", job: ID(4), expires_at: SOON });
  await db.put({ pk: pkA, sk: "meter#day#2027-01-15", spent_micro: 5, expires_at: SOON });
  await db.put({ pk: "session#abc", sk: "session", app: APP, did: DID_A, expires_at: SOON });
  return { db, s3, pkA, pkB, sharedPk };
}

const expiry = async (w) => {
  const out = {};
  for (const [pk, sk] of [[w.pkA, `media#${ID(1)}`], [w.pkA, `job#${ID(1)}`], [w.pkA, "gen#creature#h#r#p"], [w.sharedPk, SHARED], [w.pkA, `media#${ID(2)}`], [w.pkB, `job#${ID(3)}`], [w.pkB, "gen#portrait#h#r#p3"],
    [w.pkA, `job#${ID(4)}`], [w.pkA, "gen#sign#h#-#p"], [w.pkA, "meter#day#2027-01-15"], ["session#abc", "session"]]) out[pk.startsWith("session#") ? pk : sk] = (await w.db.get(pk, sk))?.expires_at;
  return out;
};

test("a dry run counts and writes nothing", async () => {
  const w = await world();
  const before = await expiry(w);
  const lines = [];
  const c = await keepPictures({ ...w, bucket: BUCKET, print: (l) => lines.push(l) });
  assert.deepEqual(c, { pictures: 3, jobs: 3, gens: 3, shared: 1, already: 0, missing: 0, mismatch: 0, objects: 2, unreferenced: 0, gone: 0 });
  assert.deepEqual(await expiry(w), before);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^DRY RUN/);
});

test("--apply takes the expiry off pictures and their records, and only those", async () => {
  const w = await world();
  w.s3.mediaExpires = async () => false;
  const lines = [];
  const c = await keepPictures({ ...w, bucket: BUCKET, apply: true, print: (l) => lines.push(l) });
  assert.deepEqual([c.pictures, c.jobs, c.gens, c.shared, c.gone], [3, 3, 3, 1, 0]);
  const got = await expiry(w);
  for (const k of [`media#${ID(1)}`, `job#${ID(1)}`, "gen#creature#h#r#p", SHARED, `media#${ID(2)}`, `job#${ID(3)}`, "gen#portrait#h#r#p3"]) assert.equal(got[k], undefined, k);
  for (const k of [`job#${ID(4)}`, "gen#sign#h#-#p", "meter#day#2027-01-15", "session#abc"]) assert.equal(got[k], SOON, k);
  // The records are otherwise as they were.
  assert.equal((await w.db.get(w.pkA, `job#${ID(1)}`)).media, ID(1));
  assert.match(lines[0], /^APPLIED/);
  // Again: nothing left to do, nothing changes.
  const again = await keepPictures({ ...w, bucket: BUCKET, apply: true, print: () => {} });
  assert.deepEqual([again.pictures, again.jobs, again.gens, again.shared, again.already], [0, 0, 0, 0, 10]);
  // Counts only: no key, id, DID or hash in what it printed.
  for (const secret of [DID_A, DID_B, ID(1), "bafkreiabc", "0123456789abcdef"]) assert.ok(!lines.join("\n").includes(secret), secret);
});

test("a picture without its object, or with a key the platform would not derive, is left alone", async () => {
  const w = await world();
  delete w.s3.objects[`${BUCKET}/${mediaKey(APP, DID_A, ID(1))}`];
  await w.db.put({ ...(await w.db.get(w.pkB, `media#${ID(3)}`)), key: "media/app-a/other/x.png" });
  w.s3.mediaExpires = async () => false;
  const c = await keepPictures({ ...w, bucket: BUCKET, apply: true, print: () => {} });
  assert.equal(c.missing, 1);
  assert.equal(c.mismatch, 1);
  const got = await expiry(w);
  assert.equal(got[`media#${ID(1)}`], SOON);
  assert.equal(got[`job#${ID(1)}`], SOON);
  assert.equal((await w.db.get(w.pkB, `media#${ID(3)}`)).expires_at, SOON);
  assert.equal(got[SHARED], undefined);
});

test("a record erased between the scan and the write is not made again", async () => {
  const w = await world();
  w.s3.mediaExpires = async () => false;
  const real = w.db.addWithCaps;
  w.db.addWithCaps = async (ops) => {
    await w.db.delete(w.pkA, `job#${ID(1)}`);
    w.db.addWithCaps = real;
    return real(ops);
  };
  const c = await keepPictures({ ...w, bucket: BUCKET, apply: true, print: () => {} });
  assert.equal(c.gone, 1);
  assert.equal(await w.db.get(w.pkA, `job#${ID(1)}`), null);
});

test("--apply refuses while the bucket's lifecycle can still expire media", async () => {
  const w = await world();
  const before = await expiry(w);
  w.s3.mediaExpires = async () => true;
  await assert.rejects(keepPictures({ ...w, bucket: BUCKET, apply: true, print: () => {} }), /lifecycle/);
  assert.deepEqual(await expiry(w), before);
  // A dry run does not need the lifecycle; a person who checked by hand says so.
  assert.equal((await keepPictures({ ...w, bucket: BUCKET, print: () => {} })).pictures, 3);
  assert.equal((await keepPictures({ ...w, bucket: BUCKET, apply: true, lifecycleChecked: true, print: () => {} })).pictures, 3);
});

test("objects no live record names are counted", async () => {
  const w = await world();
  w.s3.objects[`${BUCKET}/media/${APP}/0123456789abcdef/${ID(9)}.png`] = Buffer.from("png");
  assert.equal((await keepPictures({ ...w, bucket: BUCKET, print: () => {} })).unreferenced, 1);
});
