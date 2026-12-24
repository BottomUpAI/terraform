import { test } from "node:test";
import assert from "node:assert/strict";
import { createFetcherHandler } from "../src/fetcher-handler.mjs";

function setup(refresh = async () => ({ ok: true, fetched_at: 5, row: { secret: 1 } })) {
  const calls = [];
  let made = 0;
  const handler = createFetcherHandler({ makeFetcher: () => { made++; return { refresh: async (r) => { calls.push(r); return refresh(r); } }; } });
  return { handler, calls, made: () => made };
}

test("a data_fetch event reaches the fetcher; only the fixed answer comes back", async () => {
  const s = setup();
  const r = await s.handler({ data_fetch: { source: "quakes", params: "min=2.5&window=day", member: true, wait: true, extra: "x" } });
  assert.deepEqual(r, { ok: true, fetched_at: 5 });
  assert.deepEqual(s.calls, [{ source: "quakes", params: "min=2.5&window=day", member: true }]);
});

test("member is true only for the boolean true; failures pass the reason only", async () => {
  const s = setup(async () => ({ ok: false, reason: "too_soon", detail: "x" }));
  assert.deepEqual(await s.handler({ data_fetch: { source: "q", params: "", member: "true" } }), { ok: false, reason: "too_soon" });
  assert.equal(s.calls[0].member, false);
});

test("anything else is not_listed and never builds or calls the fetcher", async () => {
  const s = setup();
  const bad = [
    undefined, null, 5, "x", [], {}, { audience_refresh: {} }, { worker: "x" },
    { data_fetch: null }, { data_fetch: [] }, { data_fetch: "quakes" }, { data_fetch: {} }, { data_fetch: { source: 5 } },
    { data_fetch: { source: "quakes", params: "" }, requestContext: { http: { method: "GET" } } },
    { data_fetch: { source: "quakes", params: "" }, requestContext: undefined },
    { requestContext: { http: {} }, rawPath: "/data_fetch" },
    { body: JSON.stringify({ data_fetch: { source: "quakes", params: "" } }), requestContext: { http: {} } },
  ];
  for (const e of bad) assert.deepEqual(await s.handler(e), { ok: false, reason: "not_listed" }, JSON.stringify(e));
  assert.equal(s.calls.length, 0);
  assert.equal(s.made(), 0);
});

test("the fetcher is built once; a throw becomes internal without text", async () => {
  const s = setup(async () => { throw new Error("secret"); });
  const e = { data_fetch: { source: "quakes", params: "" } };
  assert.deepEqual(await s.handler(e), { ok: false, reason: "internal" });
  await s.handler(e);
  assert.equal(s.made(), 1);
});

test("a non-string params reaches the fetcher as undefined (it will refuse it)", async () => {
  const s = setup();
  await s.handler({ data_fetch: { source: "quakes", params: { a: 1 } } });
  assert.equal(s.calls[0].params, undefined);
});
