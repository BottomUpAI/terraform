import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifest } from "../src/manifest.mjs";
import { loadManifest } from "../src/config.mjs";
import { BUCKET, APP, fakeS3, fixedClock, request, testPlatform } from "./fakes.mjs";

const valid = JSON.parse(readFileSync(new URL("./fixtures/manifests/case-1-valid.json", import.meta.url), "utf8"));
const base = (uses, extra = {}) => ({ platform: 1, title: "Live", uses, ...extra });
const ok = (m, opts) => {
  const r = validateManifest(m, 500, opts);
  assert.equal(r.ok, true, r.problems?.join("; "));
  return r.manifest;
};
const bad = (m, opts) => {
  const r = validateManifest(m, 500, opts);
  assert.equal(r.ok, false);
  assert.ok(r.problems.every((p) => typeof p === "string"));
  return r.problems;
};

test("data.* alone is valid without auth", () => {
  assert.deepEqual(ok(base(["data.quakes"])).uses, ["data.quakes"]);
  ok(base(["data.quakes", "data.space-kp", "data.tides-now", "data.river-now"]));
});
test("data.* with auth, and with the others, is valid", () => {
  ok(base(["auth", "data.quakes"]));
  ok(base(["data.quakes", "auth", "bsky.moots", "store"], { store_version: 1, store_since: 1 }));
  const m = structuredClone(valid);
  m.uses = [...m.uses, "data.space-kp"];
  ok(m);
});
test("at most 4 distinct data sources; duplicates refused", () => {
  bad(base(["data.quakes", "data.space-kp", "data.tides-now", "data.river-now", "data.weather-now"]));
  bad(base(["data.quakes", "data.quakes"]));
});
test("an id not in the list is refused (including prototype-ish and malformed ids)", () => {
  for (const id of ["data.nonesuch", "data.", "data", "data.__proto__", "data.constructor", "data.Quakes", "data.quakes ", "data.quakes/x", "data.*", "data.quakes.x", "Data.quakes"]) bad(base([id]));
  bad(base([1]));
  bad(base([null]));
  bad(base([["data.quakes"]]));
});
test("the other uses still need auth, with or without data", () => {
  for (const uses of [["bsky.moots"], ["bsky.posts"], ["ai"], ["store"], ["data.quakes", "ai"], ["data.quakes", "bsky.moots"], ["data.quakes", "store"]]) {
    const p = bad(base(uses, { recipes: undefined }));
    assert.ok(p.some((x) => x.includes("auth")), uses.join());
  }
});
test("data does not unlock recipes or store keys", () => {
  bad(base(["data.quakes"], { recipes: { r: { kind: "text", input: "none", template: "hi" } } }));
  bad(base(["data.quakes"], { store_version: 1, store_since: 1 }));
  bad(base(["auth", "data.quakes"], { recipes: {} }));
});
test("empty, missing and non-array uses are still refused", () => {
  bad(base([]));
  bad({ platform: 1, title: "x" });
  bad(base("data.quakes"));
});
test("an injected id list is used (the default is the committed DATA_IDS)", () => {
  ok(base(["data.zzz"]), { dataIds: ["zzz"] });
  bad(base(["data.quakes"]), { dataIds: ["zzz"] });
});
test("existing manifests are unchanged by the new rules", () => {
  const m = ok(valid);
  assert.deepEqual(m.uses, valid.uses);
});

test("loadManifest (the main Lambda's path) accepts a data-only manifest and a mixed one", async () => {
  const s3 = fakeS3({
    [`${BUCKET}/registry/only-data.json`]: Buffer.from(JSON.stringify(base(["data.quakes"]))),
    [`${BUCKET}/registry/mixed.json`]: Buffer.from(JSON.stringify(base(["auth", "data.quakes"]))),
    [`${BUCKET}/registry/wrong.json`]: Buffer.from(JSON.stringify(base(["data.nonesuch"]))),
  });
  const clock = fixedClock();
  assert.deepEqual((await loadManifest(s3, "only-data", clock, BUCKET)).uses, ["data.quakes"]);
  assert.deepEqual((await loadManifest(s3, "mixed", clock, BUCKET)).uses, ["auth", "data.quakes"]);
  assert.equal(await loadManifest(s3, "wrong", clock, BUCKET), null);
});

test("the main Lambda on a data-only app: every platform route fails closed, none crashes", async () => {
  const manifest = Buffer.from(JSON.stringify(base(["data.quakes"])));
  const { platform } = testPlatform({ manifest });
  const same = { origin: `https://${APP}.build.bitterbridge.net`, "x-platform": "1" };
  const calls = [
    ["GET", "/_platform/v1/me"],
    ["DELETE", "/_platform/v1/me"],
    ["GET", "/_platform/v1/auth/login"],
    ["GET", "/_platform/v1/auth/logout"],
    ["POST", "/_platform/v1/auth/logout"],
    ["GET", "/_platform/v1/bsky/moots"],
    ["GET", "/_platform/v1/bsky/posts"],
    ["POST", "/_platform/v1/ai/run"],
    ["GET", "/_platform/v1/ai/budget"],
    ["GET", "/_platform/v1/ai/jobs/abc"],
    ["GET", "/_platform/v1/media/abc"],
    ["GET", "/_platform/v1/store"],
    ["GET", "/_platform/v1/store/k"],
    ["PUT", "/_platform/v1/store/k"],
    ["GET", "/_platform/v1/data/quakes"],
  ];
  for (const [method, path] of calls) {
    const res = await platform.handle(request({ method, path, headers: method === "GET" ? {} : same, body: method === "GET" ? "" : "{}" }));
    assert.ok(res.status >= 400 && res.status < 500, `${method} ${path} -> ${res.status}`);
  }
});
