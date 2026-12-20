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
    "tide-clock.build.bottomuplabs.ai": "/tide-clock/index.html",
    "ab.build.bottomuplabs.ai": "/ab/index.html",
    "Tide-Clock.Build.BottomUpLabs.ai": "/tide-clock/index.html",
    "a1-2-3.build.bottomuplabs.ai": "/a1-2-3/index.html",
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
    assert.equal(handler(ev("x1.build.bottomuplabs.ai", uri)).uri, want, uri);
  }
});

test("any other host is a 404 and never reaches the bucket", () => {
  for (const host of [
    "build.bottomuplabs.ai",
    "a.build.bottomuplabs.ai",
    "-ab.build.bottomuplabs.ai",
    "ab-.build.bottomuplabs.ai",
    "a_b.build.bottomuplabs.ai",
    "x.y.build.bottomuplabs.ai",
    "abcdefghijklmnopqrstuvwxyz0123456.build.bottomuplabs.ai",
    "ab.build.bottomuplabs.ai.evil.example",
    "pr-82.preview.bottomuplabs.ai",
    "d111111abcdef8.cloudfront.net",
    "",
  ]) {
    assert.equal(handler(ev(host, "/")).statusCode, 404, host);
  }
});
