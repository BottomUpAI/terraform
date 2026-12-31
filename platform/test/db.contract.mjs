// The contract every Db implementation must meet. db.test.mjs runs it on
// memoryDb, on dynamoDb against a stand-in client, and on dynamoDb against
// dynamodb-local when DDB_ENDPOINT is set.
import { test } from "node:test";
import assert from "node:assert/strict";

// makeDb({ clock }) -> Promise<Db>, a fresh empty store each call.
// clock.now() is epoch seconds; the tests move it with clock.set(seconds).
export function runContract(label, makeDb) {
  const fresh = async () => {
    let t = 1_000_000;
    const clock = { now: () => t, set: (s) => { t = s; } };
    return { db: await makeDb({ clock }), clock };
  };
  const name = (s) => `${label}: ${s}`;

  test(name("put then get round-trips"), async () => {
    const { db } = await fresh();
    const item = { pk: "app#a/player#p", sk: "session#1", n: 3, tags: ["x"], nested: { k: true } };
    assert.equal(await db.put(item), true);
    assert.deepEqual(await db.get("app#a/player#p", "session#1"), item);
    assert.equal(await db.get("app#a/player#p", "nope"), null);
    assert.equal(await db.get("app#b/player#p", "session#1"), null);
  });

  test(name("put overwrites without ifAbsent"), async () => {
    const { db } = await fresh();
    await db.put({ pk: "p", sk: "s", v: 1 });
    assert.equal(await db.put({ pk: "p", sk: "s", v: 2 }), true);
    assert.equal((await db.get("p", "s")).v, 2);
  });

  test(name("put ifAbsent refuses an existing item"), async () => {
    const { db } = await fresh();
    assert.equal(await db.put({ pk: "p", sk: "s", v: 1 }, { ifAbsent: true }), true);
    assert.equal(await db.put({ pk: "p", sk: "s", v: 2 }, { ifAbsent: true }), false);
    assert.equal((await db.get("p", "s")).v, 1);
  });

  test(name("put ifAbsent succeeds over an expired item"), async () => {
    const { db, clock } = await fresh();
    await db.put({ pk: "p", sk: "s", v: 1, expires_at: clock.now() + 10 });
    clock.set(clock.now() + 10);
    assert.equal(await db.put({ pk: "p", sk: "s", v: 2 }, { ifAbsent: true }), true);
    assert.equal((await db.get("p", "s")).v, 2);
  });

  test(name("expired items read as absent"), async () => {
    const { db, clock } = await fresh();
    const t0 = clock.now();
    await db.put({ pk: "p", sk: "a", expires_at: t0 + 100 });
    await db.put({ pk: "p", sk: "b" });
    assert.notEqual(await db.get("p", "a"), null);
    assert.equal((await db.query("p")).length, 2);
    clock.set(t0 + 99);
    assert.notEqual(await db.get("p", "a"), null);
    clock.set(t0 + 100); // expires_at <= now is expired
    assert.equal(await db.get("p", "a"), null);
    assert.deepEqual((await db.query("p")).map((i) => i.sk), ["b"]);
    await db.delete("p", "b");
    clock.set(t0 + 1000);
    assert.deepEqual(await db.query("p"), []);
  });

  test(name("query by skPrefix in order"), async () => {
    const { db } = await fresh();
    for (const sk of ["moot#c", "post#2", "moot#a", "post#1", "moot#b", "post#3"]) {
      await db.put({ pk: "p", sk });
    }
    await db.put({ pk: "other", sk: "moot#z" });
    assert.deepEqual((await db.query("p", { skPrefix: "moot#" })).map((i) => i.sk), ["moot#a", "moot#b", "moot#c"]);
    assert.deepEqual((await db.query("p")).map((i) => i.sk), [
      "moot#a", "moot#b", "moot#c", "post#1", "post#2", "post#3",
    ]);
    assert.deepEqual((await db.query("p", { skPrefix: "post#", limit: 2 })).map((i) => i.sk), ["post#1", "post#2"]);
    assert.deepEqual(await db.query("nobody"), []);
  });

  test(name("query limit counts live items only"), async () => {
    const { db, clock } = await fresh();
    const t0 = clock.now();
    for (const sk of ["a", "b", "c"]) await db.put({ pk: "p", sk, expires_at: t0 + 5 });
    for (const sk of ["d", "e", "f"]) await db.put({ pk: "p", sk });
    clock.set(t0 + 5);
    assert.deepEqual((await db.query("p", { limit: 2 })).map((i) => i.sk), ["d", "e"]);
  });

  test(name("query refuses a limit that is not an integer of at least 1"), async () => {
    const { db } = await fresh();
    await db.put({ pk: "p", sk: "a" });
    for (const limit of [0, -1, 1.5, NaN, "2", null]) {
      await assert.rejects(db.query("p", { limit }), /limit/, `limit ${String(limit)}`);
    }
    assert.equal((await db.query("p", { limit: 1 })).length, 1);
    assert.equal((await db.query("p", { limit: undefined })).length, 1);
  });

  test(name("query pages past one response"), async () => {
    const { db } = await fresh();
    const big = "x".repeat(20_000);
    const sks = [];
    for (let i = 0; i < 80; i++) sks.push(`k${String(i).padStart(3, "0")}`);
    for (const sk of sks) await db.put({ pk: "p", sk, pad: big });
    assert.deepEqual((await db.query("p")).map((i) => i.sk), sks);
  });

  test(name("delete removes one item and is quiet when absent"), async () => {
    const { db } = await fresh();
    await db.put({ pk: "p", sk: "a" });
    await db.put({ pk: "p", sk: "b" });
    await db.delete("p", "a");
    await db.delete("p", "never");
    assert.equal(await db.get("p", "a"), null);
    assert.notEqual(await db.get("p", "b"), null);
  });

  test(name("deletePartition removes every item and returns the count"), async () => {
    const { db, clock } = await fresh();
    for (let i = 0; i < 30; i++) await db.put({ pk: "p", sk: `k${i}` });
    await db.put({ pk: "p", sk: "old", expires_at: clock.now() - 1 });
    await db.put({ pk: "q", sk: "keep" });
    assert.equal(await db.deletePartition("p"), 31);
    assert.deepEqual(await db.query("p"), []);
    assert.notEqual(await db.get("q", "keep"), null);
    assert.equal(await db.deletePartition("p"), 0);
  });

  test(name("deletePartition leaves the items `keep` names"), async () => {
    const { db } = await fresh();
    for (let i = 0; i < 30; i++) await db.put({ pk: "p", sk: `k${i}` });
    await db.put({ pk: "p", sk: "meter#day#2027-01-01", images: 3 });
    await db.put({ pk: "p", sk: "lock#ai", job: "j" });
    assert.equal(await db.deletePartition("p", { keep: (sk) => sk.startsWith("meter#day#") || sk === "lock#ai" }), 30);
    assert.deepEqual((await db.query("p")).map((it) => it.sk), ["lock#ai", "meter#day#2027-01-01"]);
    assert.equal((await db.get("p", "meter#day#2027-01-01")).images, 3);
  });

  test(name("addWithCaps adds all or nothing"), async () => {
    const { db } = await fresh();
    const ok = await db.addWithCaps([
      { pk: "m", sk: "day", add: { images: 1 }, caps: { images: 20 } },
      { pk: "m", sk: "month", add: { micro: 500 }, caps: { micro: 1000 }, set: { expires_at: 2_000_000 } },
    ]);
    assert.equal(ok, true);
    assert.deepEqual(await db.get("m", "day"), { pk: "m", sk: "day", images: 1 });
    assert.deepEqual(await db.get("m", "month"), { pk: "m", sk: "month", micro: 500, expires_at: 2_000_000 });

    // The second op would pass its cap (500 + 600 > 1000), so the first must not apply.
    const refused = await db.addWithCaps([
      { pk: "m", sk: "day", add: { images: 1 }, caps: { images: 20 } },
      { pk: "m", sk: "month", add: { micro: 600 }, caps: { micro: 1000 } },
    ]);
    assert.equal(refused, false);
    assert.equal((await db.get("m", "day")).images, 1);
    assert.equal((await db.get("m", "month")).micro, 500);
  });

  test(name("addWithCaps allows up to the cap and refuses one past it"), async () => {
    const { db } = await fresh();
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", add: { n: 5 }, caps: { n: 5 } }]), true);
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", add: { n: 1 }, caps: { n: 5 } }]), false);
    assert.equal((await db.get("m", "d")).n, 5);
  });

  test(name("addWithCaps refuses a first add that is already past its cap"), async () => {
    const { db } = await fresh();
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", add: { n: 6 }, caps: { n: 5 } }]), false);
    assert.equal(await db.get("m", "d"), null);
  });

  test(name("addWithCaps checks every capped field"), async () => {
    const { db } = await fresh();
    await db.addWithCaps([{ pk: "m", sk: "d", add: { a: 1, b: 9 } }]);
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", add: { a: 1, b: 2 }, caps: { a: 10, b: 10 } }]), false);
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", add: { a: 1, b: 1 }, caps: { a: 10, b: 10 } }]), true);
    const it = await db.get("m", "d");
    assert.equal(it.a, 2);
    assert.equal(it.b, 10);
  });

  test(name("addWithCaps with negative add (settle) is allowed without caps"), async () => {
    const { db } = await fresh();
    await db.addWithCaps([{ pk: "m", sk: "d", add: { micro: 900 }, caps: { micro: 1000 } }]);
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", add: { micro: -400 } }]), true);
    assert.equal((await db.get("m", "d")).micro, 500);
    // Settling past zero is still allowed: it is the caller's number.
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", add: { micro: -600 } }]), true);
    assert.equal((await db.get("m", "d")).micro, -100);
  });

  test(name("addWithCaps set overwrites other fields"), async () => {
    const { db } = await fresh();
    await db.addWithCaps([{ pk: "m", sk: "d", add: { n: 1 }, set: { note: "a" } }]);
    await db.addWithCaps([{ pk: "m", sk: "d", add: { n: 1 }, set: { note: "b" } }]);
    const it = await db.get("m", "d");
    assert.equal(it.n, 2);
    assert.equal(it.note, "b");
  });

  test(name("addWithCaps with exists refuses a missing item and writes nothing"), async () => {
    const { db } = await fresh();
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "gone", add: { n: 1 }, caps: { n: 1 }, exists: true }]), false);
    assert.equal(await db.get("m", "gone"), null);
    // All or nothing: the other op does not land either.
    await db.put({ pk: "m", sk: "here", n: 0 });
    assert.equal(await db.addWithCaps([
      { pk: "m", sk: "here", add: { n: 1 }, exists: true },
      { pk: "m", sk: "gone", add: { n: 1 }, exists: true },
    ]), false);
    assert.equal((await db.get("m", "here")).n, 0);
    assert.equal(await db.get("m", "gone"), null);
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "here", add: { n: 1 }, caps: { n: 1 }, exists: true }]), true);
    assert.equal((await db.get("m", "here")).n, 1);
    // Its caps still hold.
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "here", add: { n: 1 }, caps: { n: 1 }, exists: true }]), false);
  });

  test(name("addWithCaps with set only changes fields and adds nothing"), async () => {
    const { db } = await fresh();
    await db.put({ pk: "m", sk: "d", v: "x", n: 2, expires_at: 2_000_000 });
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", set: { expires_at: 3_000_000 }, exists: true }]), true);
    assert.deepEqual(await db.get("m", "d"), { pk: "m", sk: "d", v: "x", n: 2, expires_at: 3_000_000 });
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "nope", set: { expires_at: 3_000_000 }, exists: true }]), false);
    assert.equal(await db.get("m", "nope"), null);
    await assert.rejects(db.addWithCaps([{ pk: "m", sk: "d" }]), /add, a set or an unset/);
  });

  test(name("addWithCaps unset takes a field away, alone or with a set"), async () => {
    const { db } = await fresh();
    await db.put({ pk: "m", sk: "d", v: "x", expires_at: 2_000_000 });
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "d", unset: ["expires_at"], exists: true }]), true);
    assert.deepEqual(await db.get("m", "d"), { pk: "m", sk: "d", v: "x" });
    await db.put({ pk: "m", sk: "e", v: "x", expires_at: 2_000_000 });
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "e", set: { v: "y" }, unset: ["expires_at"], exists: true }]), true);
    assert.deepEqual(await db.get("m", "e"), { pk: "m", sk: "e", v: "y" });
    assert.equal(await db.addWithCaps([{ pk: "m", sk: "nope", unset: ["expires_at"], exists: true }]), false);
    assert.equal(await db.get("m", "nope"), null);
    await assert.rejects(db.addWithCaps([{ pk: "m", sk: "d", unset: ["pk"] }]), /cannot unset/);
  });

  test(name("scan finds live items by pk prefix, across pages"), async () => {
    const { db, clock } = await fresh();
    const big = "x".repeat(20_000);
    const want = [];
    for (let i = 0; i < 60; i++) {
      const pk = `app#night-shift/player#did:plc:${String(i % 3)}`;
      await db.put({ pk, sk: `k${String(i).padStart(3, "0")}`, pad: big });
      want.push(`${pk}|k${String(i).padStart(3, "0")}`);
    }
    await db.put({ pk: "app#night-shift-two/player#x", sk: "a" });
    await db.put({ pk: "app#night/player#x", sk: "a" });
    await db.put({ pk: "session#1", sk: "session", app: "night-shift" });
    await db.put({ pk: "app#night-shift/player#old", sk: "a", expires_at: clock.now() - 1 });
    const got = (await db.scan({ pkPrefix: "app#night-shift/player#" })).map((i) => `${i.pk}|${i.sk}`).sort();
    assert.deepEqual(got, want.sort());
    const s = await db.scan({ pkPrefix: "session#" });
    assert.deepEqual(s, [{ pk: "session#1", sk: "session", app: "night-shift" }]);
    assert.deepEqual(await db.scan({ pkPrefix: "nothing#" }), []);
    for (const bad of [undefined, "", 3]) await assert.rejects(db.scan({ pkPrefix: bad }), /pkPrefix/);
  });

  test(name("addWithCaps refuses two ops on one item"), async () => {
    const { db } = await fresh();
    await assert.rejects(
      db.addWithCaps([
        { pk: "m", sk: "d", add: { n: 1 } },
        { pk: "m", sk: "d", add: { n: 1 } },
      ]),
      /same item/,
    );
    assert.equal(await db.get("m", "d"), null);
  });
}
