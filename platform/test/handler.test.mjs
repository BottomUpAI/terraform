import { test } from "node:test";
import assert from "node:assert/strict";
import { handler as srcHandler } from "../src/handler.mjs";
import { handler as distHandler } from "../dist/handler.mjs";

const urlEvent = (method, path) => ({
  version: "2.0",
  rawPath: path,
  headers: { "x-akmon-app": "night-shift" },
  requestContext: { http: { method, path } },
});

for (const [name, handler] of [["src", srcHandler], ["dist", distHandler]]) {
  test(`${name}: every request is 503 platform off`, async () => {
    for (const [method, path] of [
      ["GET", "/_platform/v1/me"],
      ["POST", "/_platform/v1/ai/jobs"],
      ["GET", "/_platform/oauth/jwks.json"],
    ]) {
      const r = await handler(urlEvent(method, path));
      assert.equal(r.statusCode, 503);
      assert.equal(r.headers["content-type"], "application/json");
      assert.deepEqual(JSON.parse(r.body), { error: "platform off" });
    }
  });
}
