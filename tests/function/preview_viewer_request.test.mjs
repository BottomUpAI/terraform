// Tests for the PR preview viewer-request function (preview/viewer_request.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../preview/viewer_request.js", import.meta.url), "utf8");
const handler = new Function(`${src}\nreturn handler;`)();

function ev(host, uri) {
  return { request: { method: "GET", uri, querystring: {}, headers: { host: { value: host } }, cookies: {} } };
}

test("each site's host maps to its PR's prefix", () => {
  const cases = {
    "pr-82.preview.bottomuplabs.ai": "/pr-82/apex/learning/index.html",
    "pr-82-blog.preview.bottomuplabs.ai": "/pr-82/blog/learning/index.html",
    "pr-82-wiki.preview.bottomuplabs.ai": "/pr-82/wiki/learning/index.html",
    "pr-82-notebooks.preview.bottomuplabs.ai": "/pr-82/notebooks/learning/index.html",
    "PR-7.Preview.BottomUpLabs.ai": "/pr-7/apex/learning/index.html",
  };
  for (const [host, uri] of Object.entries(cases)) {
    assert.equal(handler(ev(host, "/learning/")).uri, uri, host);
  }
});

test("directory index rewrite, and files kept as they are", () => {
  const cases = {
    "/": "/pr-1/apex/index.html",
    "/about": "/pr-1/apex/about/index.html",
    "/about/": "/pr-1/apex/about/index.html",
    "/_astro/a.b1c2.css": "/pr-1/apex/_astro/a.b1c2.css",
    "/about.md": "/pr-1/apex/about.md",
  };
  for (const [uri, want] of Object.entries(cases)) {
    assert.equal(handler(ev("pr-1.preview.bottomuplabs.ai", uri)).uri, want, uri);
  }
});

test("any other host is a 404 and never reaches the bucket", () => {
  for (const host of [
    "preview.bottomuplabs.ai",
    "pr-.preview.bottomuplabs.ai",
    "pr-0.preview.bottomuplabs.ai",
    "pr-82-other.preview.bottomuplabs.ai",
    "pr-82.preview.bottomuplabs.ai.evil.example",
    "x.pr-82.preview.bottomuplabs.ai",
    "d111111abcdef8.cloudfront.net",
    "",
  ]) {
    const res = handler(ev(host, "/"));
    assert.equal(res.statusCode, 404, host);
  }
});
