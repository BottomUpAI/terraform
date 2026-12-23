import { test } from "node:test";
import assert from "node:assert/strict";
import { main, buildAllowlist, verifyHandle, normalise, parseFile, DID_RE } from "../scripts/allowlist.mjs";

const D1 = "did:plc:" + "a".repeat(24);
const D2 = "did:plc:" + "b".repeat(24);
const jsonRes = (body, status = 200) => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

// world: { handles: {handle: did}, docs: {url: doc} }
function fakeFetch(world, calls = []) {
  return async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    if (u.host === "public.api.bsky.app") {
      const h = u.searchParams.get("handle");
      if (world.handles[h] === "throw") throw new Error("boom");
      if (world.handles[h] === "timeout") throw new DOMException("timed out", "TimeoutError");
      return world.handles[h] ? jsonRes({ did: world.handles[h] }) : jsonRes({ error: "x" }, 400);
    }
    return world.docs[url] ? jsonRes(world.docs[url]) : jsonRes({}, 404);
  };
}
const plcDoc = (did, ...aka) => ({ id: did, alsoKnownAs: aka });
const run = async (argv, world, extra = {}) => {
  const out = [], err = [];
  const code = await main(argv, { fetch: fakeFetch(world), out: (s) => out.push(s), err: (s) => err.push(s), ...extra });
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const good = () => ({
  handles: { "alice.example.com": D1 },
  docs: { [`https://plc.directory/${D1}`]: plcDoc(D1, "at://alice.example.com") },
});

test("good pair passes and prints the fragment", async () => {
  const r = await run(["alice.example.com"], good());
  assert.equal(r.code, 0);
  assert.match(r.out, new RegExp(`alice.example.com\t${D1}\tOK`));
  assert.ok(r.out.includes(`"allowlist_dids": [\n  "${D1}"\n]`));
});

test("handle resolves but doc lacks the handle: rejected, no fragment", async () => {
  const w = good();
  w.docs[`https://plc.directory/${D1}`] = plcDoc(D1);
  const r = await run(["alice.example.com"], w);
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL: DID document's first at:\/\/ entry is not this handle/);
  assert.ok(!r.out.includes("allowlist_dids"));
  assert.ok(!r.out.split("\n").some((l) => l.includes(`\t${D1}\t`)), "bad DID not shown as usable");
});

test("doc lists a different handle: rejected", async () => {
  const w = good();
  w.docs[`https://plc.directory/${D1}`] = plcDoc(D1, "at://bob.example.com");
  const r = await run(["alice.example.com"], w);
  assert.equal(r.code, 1);
  assert.ok(!r.out.includes("allowlist_dids"));
});

test("doc id mismatch rejected", async () => {
  const w = good();
  w.docs[`https://plc.directory/${D1}`] = plcDoc(D2, "at://alice.example.com");
  assert.equal((await run(["alice.example.com"], w)).code, 1);
});

test("invalid handle syntax rejected without any fetch", async () => {
  const calls = [];
  for (const h of ["alice", "-a.example.com", "alice..example.com", "a b.example.com", "alice.example.com/x", "alice.123"]) {
    const r = await verifyHandle(h, { fetch: fakeFetch(good(), calls) });
    assert.equal(r.ok, false, h);
    assert.equal(r.status, "invalid handle syntax");
  }
  assert.equal(calls.length, 0);
});

test("resolved DID not matching the regex is rejected", async () => {
  for (const bad of ["did:plc:short", "did:key:abc", "did:plc:" + "A".repeat(24), "did:web:Example.com", "did:web:example.com:path", "nonsense"]) {
    const w = { handles: { "alice.example.com": bad }, docs: {} };
    const r = await run(["alice.example.com"], w);
    assert.equal(r.code, 1, bad);
    assert.match(r.out, /not did:plc or did:web syntax/);
  }
  assert.ok(DID_RE.test(D1));
});

test("resolve error, HTTP failure and timeout are per-handle failures", async () => {
  const w = good();
  w.handles["err.example.com"] = "throw";
  w.handles["slow.example.com"] = "timeout";
  const r = await run(["alice.example.com", "err.example.com", "slow.example.com", "gone.example.com"], w);
  assert.equal(r.code, 1);
  assert.match(r.out, /err.example.com\t-\tFAIL: resolve failed: boom/);
  assert.match(r.out, /slow.example.com\t-\tFAIL: resolve failed: timed out/);
  assert.match(r.out, /gone.example.com\t-\tFAIL: resolve failed: HTTP 400/);
  assert.match(r.out, new RegExp(`alice.example.com\t${D1}\tOK`));
  assert.ok(!r.out.includes("allowlist_dids"));
});

test("DID document fetch failure rejected", async () => {
  const w = good();
  delete w.docs[`https://plc.directory/${D1}`];
  const r = await run(["alice.example.com"], w);
  assert.equal(r.code, 1);
  assert.match(r.out, /DID document failed: HTTP 404/);
});

test("duplicates, case and @ collapse to one lookup", async () => {
  assert.deepEqual(normalise(["@Alice.Example.com", "alice.example.com", " ALICE.example.COM "]), ["alice.example.com"]);
  const calls = [];
  const out = [];
  const code = await main(["@Alice.Example.com", "alice.example.com"], { fetch: fakeFetch(good(), calls), out: (s) => out.push(s), err() {} });
  assert.equal(code, 0);
  assert.equal(calls.filter((c) => c.includes("resolveHandle")).length, 1);
  assert.equal(out.join("\n").match(new RegExp(D1, "g")).length, 2, "one table row and one fragment entry");
});

test("a second handle for the same DID is refused (only the first at:// entry is the handle)", async () => {
  const w = good();
  w.handles["alias.example.com"] = D1;
  w.docs[`https://plc.directory/${D1}`] = plcDoc(D1, "at://alice.example.com", "at://alias.example.com");
  const r = await buildAllowlist(["alice.example.com", "alias.example.com"], { fetch: fakeFetch(w) });
  assert.equal(r.ok, false);
  assert.equal(r.fragment, null);
  assert.deepEqual(r.results.map((x) => x.ok), [true, false]);
});

test("file input: comments and blanks ignored, mixed with args", async () => {
  assert.deepEqual(parseFile("# hi\n\n@alice.example.com\r\n  \nbob.example.com\n"), ["@alice.example.com", "bob.example.com"]);
  const w = good();
  w.handles["bob.example.com"] = D2;
  w.docs[`https://plc.directory/${D2}`] = plcDoc(D2, "at://bob.example.com");
  const r = await run(["--file", "list.txt", "alice.example.com"], w, { readFile: () => "# allow\n\n@Alice.example.com\nbob.example.com\n" });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(`{${r.out.slice(r.out.indexOf('"allowlist_dids"'))}}`).allowlist_dids, [D1, D2]);
});

test("usage errors exit 2: no handles, unreadable file, unknown flag", async () => {
  assert.equal((await run([], good())).code, 2);
  assert.equal((await run(["--file"], good())).code, 2);
  assert.equal((await run(["--bogus"], good())).code, 2);
  const r = await run(["--file", "nope.txt"], good(), { readFile: () => { throw new Error("ENOENT"); } });
  assert.equal(r.code, 2);
  assert.match(r.err, /cannot read nope.txt/);
});

test("did:web resolves via .well-known/did.json", async () => {
  const web = "did:web:alice.example.com";
  const w = {
    handles: { "alice.example.com": web },
    docs: { "https://alice.example.com/.well-known/did.json": plcDoc(web, "at://alice.example.com") },
  };
  const r = await run(["alice.example.com"], w);
  assert.equal(r.code, 0);
  assert.ok(r.out.includes(`"${web}"`));
});

test("only GETs with a timeout signal are made", async () => {
  const seen = [];
  const f = async (url, init) => { seen.push(init); return fakeFetch(good())(url); };
  await verifyHandle("alice.example.com", { fetch: f });
  assert.equal(seen.length, 2);
  for (const i of seen) { assert.equal(i.method, "GET"); assert.ok(i.signal); assert.equal(i.headers.authorization, undefined); }
});

test("only the first at:// entry counts as the handle", async () => {
  const w = good();
  w.docs[`https://plc.directory/${D1}`] = plcDoc(D1, "at://other.example.com", "at://alice.example.com");
  const r = await run(["alice.example.com"], w);
  assert.equal(r.code, 1);
  assert.ok(!r.out.includes("allowlist_dids"));
  w.docs[`https://plc.directory/${D1}`] = plcDoc(D1, "https://x.example.com", "at://Alice.Example.com");
  assert.equal((await run(["alice.example.com"], w)).code, 0);
});

test("reserved TLDs, local did:web hosts and oversize answers are refused", async () => {
  for (const h of ["alice.local", "alice.invalid", "alice.onion", "alice.localhost", "alice.example", "alice.test"]) {
    const r = await run([h], { handles: {}, docs: {} });
    assert.equal(r.code, 1, h);
    assert.match(r.out, /reserved top-level domain/);
  }
  for (const host of ["localhost", "127.0.0.1", "intranet", "box.internal"]) {
    const r = await run(["alice.example.com"], { handles: { "alice.example.com": `did:web:${host}` }, docs: {} });
    assert.equal(r.code, 1, host);
    assert.match(r.out, /not a public DNS name/);
  }
  const big = good();
  big.docs[`https://plc.directory/${D1}`] = "x".repeat(300 * 1024);
  const r = await run(["alice.example.com"], big);
  assert.equal(r.code, 1);
  assert.match(r.out, /answer too large/);
});

test("a streamed answer over 256 KiB is cut off, not buffered", async () => {
  let cancelled = false, sent = 0;
  const big = { ok: true, status: 200, body: { getReader: () => ({
    async read() { sent += 64 * 1024; return sent > 1024 * 1024 ? { done: true } : { done: false, value: new Uint8Array(64 * 1024) }; },
    async cancel() { cancelled = true; },
  }) } };
  const f = async (url) => (String(url).includes("resolveHandle") ? jsonRes({ did: D1 }) : big);
  const r = await buildAllowlist(["alice.example.com"], { fetch: f });
  assert.equal(r.ok, false);
  assert.match(r.results[0].status, /answer too large/);
  assert.equal(cancelled, true);
  assert.ok(sent <= 320 * 1024, "stopped reading near the cap");
});
