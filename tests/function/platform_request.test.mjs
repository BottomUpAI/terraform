// Tests for the platform viewer-request function (build/platform_request.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../build/platform_request.js", import.meta.url), "utf8");
const handler = new Function(`${src}\nreturn handler;`)();

function ev(host, uri, extra) {
  const headers = Object.assign({ host: { value: host } }, extra || {});
  return { request: { method: "GET", uri, querystring: { a: { value: "1" } }, headers, cookies: {} } };
}

test("app name comes from the host", () => {
  const r = handler(ev("Night-Shift.build.bitterbridge.net", "/_platform/v1/me"));
  assert.equal(r.headers["x-akmon-app"].value, "night-shift");
  assert.equal(r.uri, "/_platform/v1/me");
  assert.deepEqual(r.querystring, { a: { value: "1" } });
});

test("client x-akmon-app is overwritten", () => {
  const r = handler(ev("night-shift.build.bitterbridge.net", "/_platform/v1/me", {
    "x-akmon-app": { value: "other-app" },
  }));
  assert.equal(r.headers["x-akmon-app"].value, "night-shift");
});

test("client x-origin-verify is removed", () => {
  const r = handler(ev("night-shift.build.bitterbridge.net", "/_platform/v1/me", {
    "x-origin-verify": { value: "guess" },
  }));
  assert.equal(r.headers["x-origin-verify"], undefined);
});

test("other hosts are 404", () => {
  for (const h of [
    "build.bitterbridge.net",
    "a.b.build.bitterbridge.net",
    "x.build.bitterbridge.net.evil.com",
    "-a.build.bitterbridge.net",
    "",
  ]) {
    assert.equal(handler(ev(h, "/_platform/v1/me")).statusCode, 404, h);
  }
});

test("a missing host header is a 404", () => {
  const e = ev("x", "/_platform/v1/me");
  delete e.request.headers.host;
  assert.equal(handler(e).statusCode, 404);
});
