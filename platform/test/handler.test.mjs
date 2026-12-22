// The Lambda entry point, from the source and from the committed bundle: the
// function URL event in, the result out, and worker events kept apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as src from "../src/handler.mjs";
import * as dist from "../dist/handler.mjs";
import { APP, ORIGIN_SECRET, testPlatform } from "./fakes.mjs";

const urlEvent = ({ method = "GET", path = "/_platform/v1/me", headers = {}, cookies, body, isBase64Encoded = false, rawQueryString = "" } = {}) => ({
  version: "2.0",
  rawPath: path,
  rawQueryString,
  headers,
  cookies,
  body,
  isBase64Encoded,
  requestContext: { http: { method, path } },
});

for (const [name, mod] of [["src", src], ["dist", dist]]) {
  test(`${name}: exports the Lambda handler`, () => {
    assert.equal(typeof mod.handler, "function");
  });

  test(`${name}: a function URL event becomes a platform request, and the response a URL result`, async () => {
    const seen = [];
    const fake = {
      async handle(req) {
        seen.push(req);
        return { status: 201, headers: { "content-type": "image/png" }, body: Buffer.from([1, 2, 3]), cookies: ["a=b; Secure"] };
      },
      async work() {
        throw new Error("not a worker event");
      },
    };
    const handler = mod.createHandler(() => fake);
    const r = await handler(
      urlEvent({
        method: "post",
        path: "/_platform/v1/store/k",
        headers: { "x-akmon-app": APP, "cloudfront-viewer-address": "2001:db8::7:51234" },
        cookies: ["__Host-akmon_session=abc", "__Host-akmon_session=second", "other=1"],
        body: Buffer.from("{\"v\":1}").toString("base64"),
        isBase64Encoded: true,
        rawQueryString: "a=1&b=two%20words&a=2",
      }),
    );
    assert.deepEqual(r, {
      statusCode: 201,
      headers: { "content-type": "image/png" },
      body: Buffer.from([1, 2, 3]).toString("base64"),
      isBase64Encoded: true,
      cookies: ["a=b; Secure"],
    });
    const req = seen[0];
    assert.equal(req.method, "POST");
    assert.equal(req.path, "/_platform/v1/store/k");
    assert.deepEqual({ ...req.query }, { a: "1", b: "two words" });
    assert.equal(req.headers["x-akmon-app"], APP);
    assert.deepEqual({ ...req.cookies }, { "__Host-akmon_session": "abc", other: "1" });
    assert.equal(req.body.toString(), "{\"v\":1}");
    assert.equal(req.ip, "2001:db8::7");
  });

  test(`${name}: the bundled core answers through the handler`, async (t) => {
    t.mock.method(console, "log", () => {});
    const { platform } = testPlatform({ create: mod.createPlatform });
    platform.route("GET", "/_platform/v1/ping", async () => ({ status: 200, body: { ok: true } }));
    const handler = mod.createHandler(() => platform);
    let r = await handler(urlEvent({ path: "/_platform/v1/ping", headers: { "x-akmon-app": APP } }));
    assert.equal(r.statusCode, 403);
    assert.equal(r.headers["content-type"], "application/json");
    assert.equal(r.headers.server, undefined);
    assert.equal(r.isBase64Encoded, false);
    r = await handler(urlEvent({ path: "/_platform/v1/ping", headers: { "x-akmon-app": APP, "x-origin-verify": ORIGIN_SECRET } }));
    assert.equal(r.statusCode, 200);
    assert.deepEqual(JSON.parse(r.body), { ok: true });
  });

  test(`${name}: worker events go to work, never to handle; URL events never to work`, async () => {
    const calls = [];
    const fake = {
      async handle() {
        calls.push("handle");
        return { status: 404, headers: {}, body: "" };
      },
      async work(e) {
        calls.push(`work:${e.worker}`);
      },
    };
    const handler = mod.createHandler(() => fake);
    assert.equal(await handler({ worker: "ai" }), undefined);
    // A URL event that also carries a worker field is still a URL request.
    await handler({ ...urlEvent(), worker: "ai" });
    assert.equal(await handler({ something: "else" }), undefined);
    assert.deepEqual(calls, ["work:ai", "handle"]);
  });
}
