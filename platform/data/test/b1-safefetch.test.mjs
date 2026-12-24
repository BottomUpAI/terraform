import { test, before } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createSafeFetch } from "../src/safefetch.mjs";

const HOST = "test.example";
let cert = null;
let skipWhy = null;
// Without openssl these tests cannot run, and a CI box that quietly skips the transport tests is a CI box that does not
// test the transport. So: FAIL, unless LIVE_DATA_NO_OPENSSL=1 says "I know, skip them".
const NO_OPENSSL_OK = process.env.LIVE_DATA_NO_OPENSSL === "1";

before(() => {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b1-sf-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem"),
      "-days", "2", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`], { stdio: "ignore" });
    cert = { key: fs.readFileSync(path.join(dir, "k.pem")), cert: fs.readFileSync(path.join(dir, "c.pem")) };
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    skipWhy = "openssl missing or failed: the safefetch tests that need a local TLS server are SKIPPED (LIVE_DATA_NO_OPENSSL=1)";
    if (!NO_OPENSSL_OK) throw new Error("openssl is needed to make a test certificate for b1-safefetch (set LIVE_DATA_NO_OPENSSL=1 to skip those tests knowingly)");
    console.error(`\n!!!! ${skipWhy} !!!!\n`);
  }
});
const t = (name, fn) => test(name, { skip: undefined }, async (ctx) => {
  if (!cert) {
    if (!NO_OPENSSL_OK) assert.fail("no test certificate (openssl missing or failed)");
    return ctx.skip(skipWhy ?? "no cert");
  }
  return fn(ctx);
});

/** A real local https server; handler(req,res,state). */
async function serve(handler) {
  const state = { conns: new Set(), connections: 0, requests: 0, last: null };
  const server = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    state.requests++;
    state.last = req;
    handler(req, res, state);
  });
  server.on("connection", (s) => {
    state.connections++;
    state.conns.add(s);
    s.on("close", () => state.conns.delete(s));
    s.on("error", () => {});
  });
  server.on("tlsClientError", () => {});
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.port = server.address().port;
  state.close = () => {
    for (const s of state.conns) s.destroy();
    server.close();
  };
  /** The server must see every socket closed shortly after the fetch settles. */
  state.allClosed = async () => {
    for (let i = 0; i < 100; i++) {
      if (state.conns.size === 0) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  return state;
}

const baseReq = (over = {}) => ({ url: `https://${HOST}/data.json?a=1`, hosts: [HOST], accept: ["application/json"], maxBytes: 4096, timeoutMs: 2000, connectMs: 1000, userAgent: "akmon-platform/1", ...over });
const mk = (srv, over = {}) => {
  const calls = { lookups: 0 };
  const sf = createSafeFetch({
    lookup: async () => { calls.lookups++; return [{ address: "127.0.0.1", family: 4 }]; },
    addressAllowed: () => true, port: srv.port, tlsOptions: { ca: cert.cert }, ...over,
  });
  sf.calls = calls;
  return sf;
};
const json = (res, body, headers = {}) => { res.writeHead(200, { "content-type": "application/json", ...headers }); res.end(body); };

/** Run one fetch against a server, assert reason, and that the server sees its socket closed. */
async function expectFail(handler, reason, reqOver = {}, fetchOver = {}) {
  const srv = await serve(handler);
  try {
    const r = await mk(srv, fetchOver)(baseReq(reqOver));
    assert.deepEqual(r.ok ? { ok: true } : r, { ok: false, reason }); // (never diff a huge accepted document)
    assert.equal(await srv.allClosed(), true, "socket left open after failure");
    return srv;
  } finally {
    srv.close();
  }
}

t("success: json, bytes, contentType; one lookup; exact request headers", async () => {
  const srv = await serve((req, res) => json(res, '{"a":[1,2,{"b":null}]}'));
  const sf = mk(srv);
  const r = await sf(baseReq());
  assert.equal(r.ok, true);
  assert.deepEqual(r.json, { a: [1, 2, { b: null }] });
  assert.equal(r.bytes, 22);
  assert.equal(r.contentType, "application/json");
  assert.equal(sf.calls.lookups, 1);
  const h = srv.last.headers;
  assert.deepEqual(Object.keys(h).sort(), ["accept", "accept-encoding", "connection", "host", "user-agent"]);
  assert.equal(h.host, HOST);
  assert.equal(h["user-agent"], "akmon-platform/1");
  assert.equal(h.accept, "application/json");
  assert.equal(h["accept-encoding"], "gzip, identity");
  assert.equal(srv.last.method, "GET");
  assert.equal(srv.last.url, "/data.json?a=1");
  assert.equal(await srv.allClosed(), true);
  srv.close();
});

t("content-type forms", async () => {
  for (const [ct, ok] of [["application/json; charset=utf-8", true], ["APPLICATION/JSON", true], [" application/json ;x=y", true], ["text/html", false], ["application/jsonp", false], ["application/json,text/html", false]]) {
    const srv = await serve((q, res) => json(res, "{}", { "content-type": ct }));
    const r = await mk(srv)(baseReq());
    assert.equal(r.ok, ok, ct);
    if (!ok) assert.equal(r.reason, "type_refused");
    else assert.equal(r.contentType, "application/json");
    srv.close();
  }
  await expectFail((q, res) => { res.writeHead(200); res.end("{}"); }, "type_refused");
  const srv = await serve((q, res) => json(res, "{}", { "content-type": "application/geo+json" }));
  assert.equal((await mk(srv)(baseReq({ accept: ["application/json", "application/geo+json"] }))).contentType, "application/geo+json");
  srv.close();
});

t("redirect is not followed and the body is not read", async () => {
  const srv = await expectFail((q, res) => { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); res.end("{}"); }, "redirect");
  assert.equal(srv.requests, 1);
  for (const code of [301, 303, 307, 308]) await expectFail((q, res) => { res.writeHead(code, { location: "https://test.example/x" }); res.end(); }, "redirect");
});

t("non-200 statuses", async () => {
  for (const code of [500, 404, 204, 304, 201, 206, 403, 429]) await expectFail((q, res) => { res.writeHead(code, { "content-type": "application/json" }); res.end(code === 204 || code === 304 ? undefined : "{}"); }, "status");
});

t("too large: with content-length, chunked, exact boundary", async () => {
  await expectFail((q, res) => json(res, "x".repeat(5000), { "content-length": "5000" }), "too_large");
  await expectFail((q, res) => { res.writeHead(200, { "content-type": "application/json" }); for (let i = 0; i < 10; i++) res.write("[" + "0,".repeat(400) + "0]"); res.end(); }, "too_large");
  const body = JSON.stringify({ a: "x".repeat(4096 - 8) });
  assert.equal(body.length, 4096);
  const srv = await serve((q, res) => json(res, body));
  assert.equal((await mk(srv)(baseReq())).ok, true);
  srv.close();
  const srv2 = await serve((q, res) => json(res, body + " "));
  assert.equal((await mk(srv2)(baseReq())).reason, "too_large");
  srv2.close();
});

t("lying content-length: too long (server closes early) and too short", async () => {
  await expectFail((q, res) => { res.writeHead(200, { "content-type": "application/json", "content-length": "100" }); res.write('{"a":'); setTimeout(() => res.destroy(), 30); }, "connect_failed");
  // Declared shorter than sent: the parser stops at the declared length; what is returned is only that prefix, and a prefix cut mid-document is bad_json.
  // (Node's parser may also flag the trailing bytes as a second, broken response: either way a failure.)
  const srvShort = await serve((q, res) => { res.socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 5\r\nconnection: close\r\n\r\n" + '{"a":1,"b":2}'); setTimeout(() => res.socket.end(), 20); });
  const rShort = await mk(srvShort)(baseReq());
  assert.equal(rShort.ok, false);
  assert.ok(["bad_json", "connect_failed"].includes(rShort.reason));
  assert.equal(await srvShort.allClosed(), true);
  srvShort.close();
});

t("gzip: ok, bomb of 1 GB with bounded memory, truncated, corrupt, over compressed cap, unknown encoding", async () => {
  const gz = zlib.gzipSync('{"z":[1,2,3]}');
  const srv = await serve((q, res) => json(res, gz, { "content-encoding": "gzip" }));
  const r = await mk(srv)(baseReq());
  assert.equal(r.ok, true);
  assert.deepEqual(r.json, { z: [1, 2, 3] });
  assert.equal(r.bytes, 13);
  srv.close();
  await expectFail((q, res) => json(res, gz.subarray(0, gz.length - 6), { "content-encoding": "gzip" }), "bad_json");
  await expectFail((q, res) => json(res, Buffer.from("not gzip at all"), { "content-encoding": "gzip" }), "bad_json");
  await expectFail((q, res) => json(res, "{}", { "content-encoding": "br" }), "type_refused");
  await expectFail((q, res) => json(res, "{}", { "content-encoding": "gzip, br" }), "type_refused");
  await expectFail((q, res) => json(res, gz, { "content-encoding": "deflate" }), "type_refused");
  // identity header explicitly
  const srv2 = await serve((q, res) => json(res, "{}", { "content-encoding": "identity" }));
  assert.equal((await mk(srv2)(baseReq())).ok, true);
  srv2.close();
  // compressed bytes over the cap
  const noise = zlib.gzipSync(Buffer.from(Array.from({ length: 6000 }, (_, i) => (i * 2654435761) >>> 24)));
  await expectFail((q, res) => json(res, noise, { "content-encoding": "gzip" }), "too_large");
  // 1 GB of zeros
  const parts = [];
  const g = zlib.createGzip({ level: 9 });
  g.on("data", (c) => parts.push(c));
  const zeros = Buffer.alloc(1 << 20);
  await new Promise((resolve) => {
    let n = 0;
    const pump = () => {
      while (n < 1024) {
        n++;
        if (!g.write(zeros)) return g.once("drain", pump);
      }
      g.end();
    };
    g.on("end", resolve);
    pump();
  });
  const bomb = Buffer.concat(parts);
  assert.ok(bomb.length < 2 * 1024 * 1024, `bomb is ${bomb.length} bytes compressed`);
  const before = process.memoryUsage();
  const t0 = Date.now();
  await expectFail((q, res) => json(res, bomb, { "content-encoding": "gzip" }), "too_large", { maxBytes: 2 * 1024 * 1024 });
  const after = process.memoryUsage();
  assert.ok(Date.now() - t0 < 1500, "bomb took too long");
  assert.ok(after.rss - before.rss < 150 * 1024 * 1024 && after.arrayBuffers - before.arrayBuffers < 64 * 1024 * 1024, "memory not bounded");
});

t("timeouts: slow drip, silent server, hung connect, server closing mid-body", async () => {
  const t0 = Date.now();
  await expectFail((q, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("[");
    const iv = setInterval(() => res.write("0,"), 100);
    res.on("close", () => clearInterval(iv));
  }, "timeout", { timeoutMs: 700, connectMs: 500 });
  assert.ok(Date.now() - t0 < 1800);
  await expectFail(() => {}, "timeout", { timeoutMs: 500, connectMs: 300 });
  await expectFail((q, res) => { res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" }); res.write("[1,"); setTimeout(() => res.socket.destroy(), 50); }, "connect_failed");
  // a TCP server that accepts and never speaks TLS
  const conns = new Set();
  const tcp = net.createServer((s) => { s.resume(); conns.add(s); s.on("close", () => conns.delete(s)); s.on("error", () => {}); });
  await new Promise((r) => tcp.listen(0, "127.0.0.1", r));
  const t1 = Date.now();
  const r = await createSafeFetch({ lookup: async () => ["127.0.0.1"], addressAllowed: () => true, port: tcp.address().port, tlsOptions: { ca: cert.cert } })(baseReq({ timeoutMs: 3000, connectMs: 300 }));
  assert.deepEqual(r, { ok: false, reason: "timeout" });
  assert.ok(Date.now() - t1 < 1000);
  for (let i = 0; i < 50 && conns.size; i++) await new Promise((r2) => setTimeout(r2, 20));
  assert.equal(conns.size, 0, "hung-connect socket left open");
  tcp.close();
  // connection refused
  const closed = net.createServer();
  await new Promise((r2) => closed.listen(0, "127.0.0.1", r2));
  const p = closed.address().port;
  await new Promise((r2) => closed.close(r2));
  assert.deepEqual(await createSafeFetch({ lookup: async () => ["127.0.0.1"], addressAllowed: () => true, port: p })(baseReq()), { ok: false, reason: "connect_failed" });
});

t("lookup failures", async () => {
  const srv = await serve((q, res) => json(res, "{}"));
  for (const lookup of [async () => { throw new Error("ENOTFOUND secret-host"); }, async () => [], async () => null, () => { throw new Error("sync"); }, async () => "127.0.0.1"]) {
    const r = await createSafeFetch({ lookup, addressAllowed: () => true, port: srv.port, tlsOptions: { ca: cert.cert } })(baseReq());
    assert.deepEqual(r, { ok: false, reason: "dns_failed" });
  }
  const r = await createSafeFetch({ lookup: () => new Promise(() => {}), addressAllowed: () => true, port: srv.port })(baseReq({ connectMs: 200, timeoutMs: 1000 }));
  assert.deepEqual(r, { ok: false, reason: "timeout" });
  assert.equal(srv.connections, 0);
  srv.close();
});

t("default address guard refuses loopback, ::1, metadata address, private; no connection attempted", async () => {
  const srv = await serve((q, res) => json(res, "{}"));
  for (const addrs of [["127.0.0.1"], ["::1"], ["169.254.169.254"], ["10.0.0.1", "192.168.1.1", "::ffff:127.0.0.1"], [{ address: "127.0.0.1", family: 4 }], ["0x7f.1"], ["127.1"], ["fe80::1%lo"]]) {
    let n = 0;
    const sf = createSafeFetch({ lookup: async () => { n++; return addrs; }, port: srv.port, tlsOptions: { ca: cert.cert } });
    assert.deepEqual(await sf(baseReq()), { ok: false, reason: "address_refused" }, JSON.stringify(addrs));
    assert.equal(n, 1);
  }
  assert.equal(srv.connections, 0);
  srv.close();
});

t("[private, public]: only the public address is ever connected to; lookup called once", async () => {
  const srv = await serve((q, res) => json(res, '{"ok":1}'));
  const attempted = [];
  const request = (opts, cb) => { attempted.push(opts.host); return https.request({ ...opts, host: "127.0.0.1" }, cb); }; // 8.8.8.8 stands in for a public address
  let lookups = 0;
  const sf = createSafeFetch({
    lookup: async () => { lookups++; return [{ address: "10.0.0.1" }, { address: "127.0.0.1" }, { address: "8.8.8.8" }]; },
    addressAllowed: (ip) => ip === "8.8.8.8", // the real remote (127.0.0.1) is not allowed: the re-check must refuse
    port: srv.port, tlsOptions: { ca: cert.cert }, request,
  });
  assert.deepEqual(await sf(baseReq()), { ok: false, reason: "address_refused" });
  assert.deepEqual(attempted, ["8.8.8.8"]);
  assert.equal(lookups, 1);
  // With the stand-in's real address allowed too, it succeeds, still only the public one attempted.
  attempted.length = 0;
  const sf2 = createSafeFetch({
    lookup: async () => ["10.0.0.1", "192.168.0.9", "8.8.8.8"],
    addressAllowed: (ip) => ip === "8.8.8.8" || ip === "127.0.0.1",
    port: srv.port, tlsOptions: { ca: cert.cert }, request,
  });
  assert.equal((await sf2(baseReq())).ok, true);
  assert.deepEqual(attempted, ["8.8.8.8"]);
  assert.equal(srv.connections, 2);
  srv.close();
});

t("falls back to the next allowed address when the first refuses the connection, never to a refused one", async () => {
  const srv = await serve((q, res) => json(res, "{}"));
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  const attempted = [];
  const request = (opts, cb) => {
    attempted.push(opts.host);
    return https.request({ ...opts, host: "127.0.0.1", port: opts.host === "1.1.1.1" ? deadPort : srv.port }, cb);
  };
  const sf = createSafeFetch({ lookup: async () => ["10.1.1.1", "1.1.1.1", "192.168.1.1", "8.8.8.8"], addressAllowed: (ip) => ["1.1.1.1", "8.8.8.8", "127.0.0.1"].includes(ip), port: srv.port, tlsOptions: { ca: cert.cert }, request });
  assert.equal((await sf(baseReq())).ok, true);
  assert.deepEqual(attempted, ["1.1.1.1", "8.8.8.8"]);
  srv.close();
});

t("socket remoteAddress is re-checked after connect", async () => {
  const srv = await serve((q, res) => json(res, "{}"));
  const request = (opts, cb) => {
    const creq = https.request(opts, cb);
    creq.on("socket", (s) => Object.defineProperty(s, "remoteAddress", { value: "10.9.9.9" }));
    return creq;
  };
  const sf = createSafeFetch({ lookup: async () => ["127.0.0.1"], addressAllowed: (ip) => ip === "127.0.0.1", port: srv.port, tlsOptions: { ca: cert.cert }, request });
  assert.deepEqual(await sf(baseReq()), { ok: false, reason: "address_refused" });
  assert.equal(await srv.allClosed(), true);
  srv.close();
});

t("certificate checks stay on", async () => {
  const srv = await serve((q, res) => json(res, "{}"));
  // unknown CA
  assert.deepEqual(await createSafeFetch({ lookup: async () => ["127.0.0.1"], addressAllowed: () => true, port: srv.port })(baseReq()), { ok: false, reason: "connect_failed" });
  // name not on the certificate
  assert.deepEqual(await mk(srv)(baseReq({ url: "https://other.example/x", hosts: ["other.example"] })), { ok: false, reason: "connect_failed" });
  // a tlsOptions attempt to turn verification off is overridden
  assert.deepEqual(await createSafeFetch({ lookup: async () => ["127.0.0.1"], addressAllowed: () => true, port: srv.port, tlsOptions: { rejectUnauthorized: false, checkServerIdentity: () => undefined } })(baseReq()), { ok: false, reason: "connect_failed" });
  assert.equal(await srv.allClosed(), true);
  srv.close();
});

t("request validation: bad urls and numbers are refused before any lookup", async () => {
  const srv = await serve((q, res) => json(res, "{}"));
  let lookups = 0;
  const sf = createSafeFetch({ lookup: async () => { lookups++; return ["127.0.0.1"]; }, addressAllowed: () => true, port: srv.port, tlsOptions: { ca: cert.cert } });
  const badUrls = [
    "http://test.example/x", "ftp://test.example/", "//test.example/", "test.example/x", "https://user@test.example/x", "https://user:pw@test.example/x",
    "https://test.example:8443/x", "https://test.example:80/x", "https://test.example:/x", "https://TEST.example/x", "https://other.example/x", "https://test.example./x",
    "https://sub.test.example/x", "https://test.example/x#frag", "https://test.example/x y", "https://test.example/x\\y", "https://test.example/x\ty", "https://test.example/x\ny",
    "https://test.example/x\u0000", "https://test.example/../x", "https://test.example/a/../x", "https://test.example/./x", "https://test.example/%2e%2e/x", "https://test.example/%2E/x",
    "https://test.example/a%2fb", "https://test.example/a%5cb", "https://test.example/%zz", "https://test.example/%", "https://test.example/x?a=\"b\"", "https://test.example/x?a=<b>",
    "https://test.example/x?a={b}", "https://test.example/é", "https://test.example/x|y", "https://127.0.0.1/x", "https://[::1]/x", "https://test.example@evil.example/", "https://evil.example\\@test.example/",
    "https://test.example/" + "a".repeat(3000), "", null, undefined, 5, {}, ["https://test.example/"], "https://test.example:443@other.example/",
    "https://test.example:0443/x", "https://test.example:00443/x",
  ];
  for (const url of badUrls) assert.deepEqual(await sf(baseReq({ url })), { ok: false, reason: "internal" }, String(url));
  const badOther = [{ hosts: [] }, { hosts: ["other.example"] }, { hosts: "test.example" }, { hosts: [5] }, { accept: [] }, { accept: ["json"] }, { accept: "application/json" },
    { maxBytes: 0 }, { maxBytes: 1.5 }, { maxBytes: "10" }, { maxBytes: 1e12 }, { timeoutMs: 0 }, { timeoutMs: NaN }, { timeoutMs: 1e9 }, { connectMs: 0 }, { connectMs: 5000, timeoutMs: 2000 },
    { userAgent: "" }, { userAgent: "a\r\nX-Evil: 1" }, { userAgent: 5 }];
  for (const o of badOther) assert.deepEqual(await sf(baseReq(o)), { ok: false, reason: "internal" }, JSON.stringify(o));
  assert.deepEqual(await sf(null), { ok: false, reason: "internal" });
  assert.equal(lookups, 0);
  assert.equal(srv.connections, 0);
  // allowed shapes
  for (const url of [`https://${HOST}`, `https://${HOST}/`, `https://${HOST}:443/x`, `https://${HOST}/a/b.json?x=1&y=2,3`, `https://${HOST}?q=1`, `https://${HOST}/x?a=%20b`]) {
    const r = await sf(baseReq({ url }));
    assert.equal(r.ok, true, url);
  }
  assert.equal(srv.last.url.length > 0, true);
  srv.close();
});

t("hostile bodies: invalid UTF-8, BOM, non-JSON, empty, scalars, truncated JSON", async () => {
  await expectFail((q, res) => json(res, Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d])), "bad_json");
  await expectFail((q, res) => json(res, Buffer.from('{"a":"\xc3\x28"}', "latin1")), "bad_json");
  await expectFail((q, res) => json(res, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")])), "bad_json");
  await expectFail((q, res) => json(res, "<html>hello</html>"), "bad_json");
  await expectFail((q, res) => json(res, ""), "bad_json");
  await expectFail((q, res) => json(res, "5"), "bad_json");
  await expectFail((q, res) => json(res, '"str"'), "bad_json");
  await expectFail((q, res) => json(res, "null"), "bad_json");
  await expectFail((q, res) => json(res, "true"), "bad_json");
  await expectFail((q, res) => json(res, '{"a":'), "bad_json");
  await expectFail((q, res) => json(res, "{} {}"), "bad_json");
  await expectFail((q, res) => json(res, "{'a':1}"), "bad_json");
  await expectFail((q, res) => json(res, "[NaN]"), "bad_json");
  const srv = await serve((q, res) => json(res, "  [1]\n"));
  assert.equal((await mk(srv)(baseReq())).ok, true);
  srv.close();
});

t("depth and node limits; no stack overflow", async () => {
  await expectFail((q, res) => json(res, "[".repeat(100000)), "bad_json", { maxBytes: 1 << 20 });
  await expectFail((q, res) => json(res, "[".repeat(100000) + "]".repeat(100000)), "bad_json", { maxBytes: 1 << 20 });
  await expectFail((q, res) => json(res, '{"a":'.repeat(40) + "1" + "}".repeat(40)), "bad_json", { maxBytes: 1 << 20 });
  // flat and shallow (depth 1), only too many nodes: this one must be refused by the node-count guard, not the depth guard
  await expectFail((q, res) => json(res, "[" + "0,".repeat(250000) + "0]"), "bad_json", { maxBytes: 4 << 20 });
  const ok = (n) => "[".repeat(n) + "]".repeat(n);
  const srv = await serve((q, res) => json(res, ok(32)));
  assert.equal((await mk(srv)(baseReq())).ok, true);
  srv.close();
  const srv2 = await serve((q, res) => json(res, ok(33)));
  assert.equal((await mk(srv2)(baseReq())).reason, "bad_json");
  srv2.close();
  // brackets inside strings do not count
  const srv3 = await serve((q, res) => json(res, JSON.stringify({ s: "[".repeat(1000) + '\\"[[[' })));
  assert.equal((await mk(srv3)(baseReq({ maxBytes: 1 << 20 }))).ok, true);
  srv3.close();
  // big but within limits
  const srv4 = await serve((q, res) => json(res, "[" + "0,".repeat(150000) + "0]"));
  assert.equal((await mk(srv4)(baseReq({ maxBytes: 1 << 20 }))).ok, true);
  srv4.close();
});

t("__proto__ keys are returned as data and Object.prototype stays clean", async () => {
  const srv = await serve((q, res) => json(res, '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"a":1}'));
  const r = await mk(srv)(baseReq());
  assert.equal(r.ok, true);
  assert.equal(Object.hasOwn(r.json, "__proto__"), true);
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).x, undefined);
  assert.equal(Object.getPrototypeOf(r.json), Object.prototype);
  srv.close();
});

t("header flood ends in failure, not a hang", async () => {
  const t0 = Date.now();
  const r1 = await expectFail((q, res) => { res.setHeader("x-flood", "a".repeat(200000)); json(res, "{}"); }, "connect_failed");
  assert.ok(r1);
  await expectFail((q, res) => { for (let i = 0; i < 5000; i++) res.setHeader("x-h" + i, "v".repeat(20)); json(res, "{}"); }, "connect_failed");
  assert.ok(Date.now() - t0 < 4000);
});

t("failure reasons and thrown text never carry the url, address or upstream bytes", async () => {
  const srv = await serve((q, res) => json(res, "SECRET-UPSTREAM-TEXT 127.0.0.1 test.example"));
  const r = await mk(srv)(baseReq());
  assert.ok(!JSON.stringify(r).match(/SECRET|127\.0|test\.example/));
  const r2 = await createSafeFetch({ lookup: async () => { throw new Error("leak test.example 127.0.0.1"); } })(baseReq());
  assert.ok(!JSON.stringify(r2).match(/leak|127\.0|test\.example/));
  srv.close();
});

t("many concurrent fetches finish and leave no sockets", async () => {
  const srv = await serve((q, res) => json(res, '{"n":1}'));
  const sf = mk(srv);
  const rs = await Promise.all(Array.from({ length: 20 }, () => sf(baseReq())));
  assert.ok(rs.every((r) => r.ok));
  assert.equal(srv.connections, 20);
  assert.equal(await srv.allClosed(), true);
  srv.close();
});

t("a connection that fails AFTER the TLS handshake is not retried on the next address (the request may have been sent)", async () => {
  const srv = await serve((q, res) => res.socket.destroy());
  const sf = mk(srv, { lookup: async () => [{ address: "127.0.0.1", family: 4 }, { address: "127.0.0.1", family: 4 }] });
  const r = await sf(baseReq());
  assert.deepEqual(r, { ok: false, reason: "connect_failed" });
  assert.equal(srv.connections, 1, "one connection, not two");
  assert.equal(srv.requests, 1);
  srv.close();
});

t("a body that stops short of its content-length is a failure, not a smaller answer", async () => {
  const srv = await serve((q, res) => { res.writeHead(200, { "content-type": "application/json", "content-length": "100" }); res.write('{"a":1'); setTimeout(() => res.socket.destroy(), 20); });
  const r = await mk(srv)(baseReq());
  assert.deepEqual(r, { ok: false, reason: "connect_failed" });
  srv.close();
});
