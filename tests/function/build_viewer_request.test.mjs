// Tests for the build sites' viewer-request function (build/viewer_request.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../build/viewer_request.js", import.meta.url), "utf8");
const handler = new Function(`${src}\nreturn handler;`)();

function ev(host, uri) {
  return { request: { method: "GET", uri, querystring: {}, headers: { host: { value: host } }, cookies: {} } };
}

test("each build's host maps to its own prefix", () => {
  const cases = {
    "tide-clock.build.bitterbridge.net": "/tide-clock/index.html",
    "ab.build.bitterbridge.net": "/ab/index.html",
    "Tide-Clock.Build.BitterBridge.net": "/tide-clock/index.html",
    "a1-2-3.build.bitterbridge.net": "/a1-2-3/index.html",
  };
  for (const [host, uri] of Object.entries(cases)) {
    assert.equal(handler(ev(host, "/")).uri, uri, host);
  }
});

test("directory index rewrite, and files kept as they are", () => {
  const cases = {
    "/": "/x1/index.html",
    "/about": "/x1/about/index.html",
    "/about/": "/x1/about/index.html",
    "/assets/app.4f2.js": "/x1/assets/app.4f2.js",
    "/.build-id": "/x1/.build-id",
  };
  for (const [uri, want] of Object.entries(cases)) {
    assert.equal(handler(ev("x1.build.bitterbridge.net", uri)).uri, want, uri);
  }
});

test("any other host is a 404 and never reaches the bucket", () => {
  for (const host of [
    "build.bitterbridge.net",
    "a.build.bitterbridge.net",
    "-ab.build.bitterbridge.net",
    "ab-.build.bitterbridge.net",
    "a_b.build.bitterbridge.net",
    "x.y.build.bitterbridge.net",
    "abcdefghijklmnopqrstuvwxyz0123456.build.bitterbridge.net",
    "ab.build.bitterbridge.net.evil.example",
    "ab.build.bottomuplabs.ai",
    "pr-82.preview.bottomuplabs.ai",
    "d111111abcdef8.cloudfront.net",
    "",
  ]) {
    assert.equal(handler(ev(host, "/")).statusCode, 404, host);
  }
});

test("the interview's own host sends its root to the page's way back, and serves no file of any kind", () => {
  const r = handler(ev("interview.build.bitterbridge.net", "/"));
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location.value, "/_platform/v1/interview/resume");
  for (const uri of ["/about", "/index.html", "/app.js", "/x/"]) assert.equal(handler(ev("interview.build.bitterbridge.net", uri)).statusCode, 404, uri);
  assert.equal(handler(ev("tide-clock.build.bitterbridge.net", "/")).uri, "/tide-clock/index.html");
  assert.equal(handler(ev("Interview.Build.BitterBridge.net", "/")).statusCode, 302);
});
