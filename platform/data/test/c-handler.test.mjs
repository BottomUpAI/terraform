import { test } from "node:test";
import assert from "node:assert/strict";
import { createGateHandler, fetcherInvoker, toGateRequest } from "../src/gate-handler.mjs";

const event = (over = {}) => ({
  rawPath: "/_platform/v1/data/quakes",
  rawQueryString: "window=day&window=hour",
  headers: { "X-Origin-Verify": "s", "X-Akmon-App": "app-x" },
  cookies: ["a=b"],
  requestContext: { http: { method: "GET" } },
  ...over,
});

test("only function URL events are answered; anything else returns undefined and builds nothing", async () => {
  let built = 0;
  const h = createGateHandler(() => (built++, { handle: async () => ({ status: 200, headers: {}, body: "{}" }) }));
  for (const e of [undefined, null, {}, { worker: "ai" }, { data_fetch: {} }, { audience_refresh: {} }, { rawPath: "/x" }, "str", 5]) assert.equal(await h(e), undefined);
  assert.equal(built, 0);
});

test("a URL event goes to gate.handle as a platform request with every query pair kept; the result is the URL result", async () => {
  let seen;
  let built = 0;
  const h = createGateHandler(() => (built++, { handle: async (r) => ((seen = r), { status: 200, headers: { "x-a": "1" }, body: '{"ok":1}' }) }));
  const out = await h(event());
  await h(event());
  assert.equal(built, 1, "built once, on first use");
  assert.deepEqual(out, { statusCode: 200, headers: { "x-a": "1" }, body: '{"ok":1}', isBase64Encoded: false });
  assert.equal(seen.method, "GET");
  assert.equal(seen.path, "/_platform/v1/data/quakes");
  assert.equal(seen.headers["x-akmon-app"], "app-x");
  assert.deepEqual(seen.queryPairs, [["window", "day"], ["window", "hour"]]);
});

test("toGateRequest: no query string -> no pairs", () => {
  assert.deepEqual(toGateRequest(event({ rawQueryString: undefined })).queryPairs, []);
});

test("fetcherInvoker: RequestResponse with a 4 s abort signal when waiting, Event when not", async () => {
  const sent = [];
  const client = {
    async send(cmd, opts) {
      sent.push({ input: cmd.input, opts });
      return { Payload: Buffer.from(JSON.stringify({ ok: true, fetched_at: 5 })) };
    },
  };
  const inv = fetcherInvoker({ client, functionName: "fetcher-fn" });
  const payload = { data_fetch: { source: "quakes", params: "", member: false, wait: true } };
  assert.deepEqual(await inv.invokeFetcher(payload, { wait: true }), { ok: true, fetched_at: 5 });
  assert.equal(await inv.invokeFetcher(payload, { wait: false }), undefined);
  assert.equal(sent[0].input.FunctionName, "fetcher-fn");
  assert.equal(sent[0].input.InvocationType, "RequestResponse");
  assert.equal(sent[1].input.InvocationType, "Event");
  assert.deepEqual(JSON.parse(Buffer.from(sent[0].input.Payload).toString()), payload);
  assert.ok(sent[0].opts.abortSignal instanceof AbortSignal);
});

test("fetcherInvoker: no function name throws; an unparseable payload is undefined; an abort rejects", async () => {
  await assert.rejects(fetcherInvoker({ client: {}, functionName: undefined }).invokeFetcher({}, { wait: true }));
  const bad = fetcherInvoker({ client: { send: async () => ({ Payload: Buffer.from("not json") }) }, functionName: "f" });
  assert.equal(await bad.invokeFetcher({}, { wait: true }), undefined);
  const hang = fetcherInvoker({ client: { send: (c, { abortSignal }) => new Promise((_, rej) => abortSignal.addEventListener("abort", () => rej(new Error("aborted")))) }, functionName: "f", timeoutMs: 10 });
  const keep = setTimeout(() => {}, 1000); // AbortSignal.timeout's timer is unref'd; the real request's socket keeps the loop alive
  await assert.rejects(hang.invokeFetcher({}, { wait: true }));
  clearTimeout(keep);
});
