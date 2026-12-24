// One guarded GET for the live-data fetcher. Everything the plan's "Safety"
// section says about a single upstream call lives here; the fetcher decides
// nothing about the network.
//
//   const safeFetch = createSafeFetch({ lookup, addressAllowed, port, tlsOptions, request });
//   const r = await safeFetch({ url, hosts, accept, maxBytes, timeoutMs, connectMs, userAgent, signal? });
//   (an aborted `signal` ends the fetch at once as `timeout` and destroys the socket)
//   r = { ok: true, json, bytes, contentType } | { ok: false, reason }
//
// Reasons (the contract's list, nothing else; never the url, an address, an
// error text or an upstream byte):
//   internal        the request object itself was refused (url not https/exact host/safe chars, bad numbers)
//   dns_failed      lookup threw or returned nothing usable (a lookup that hangs ends as `timeout`)
//   address_refused no resolved address passed addressAllowed (no connection was attempted),
//                   or the connected socket's remote address failed the re-check
//   connect_failed  TCP/TLS failure (incl. certificate or name mismatch), any socket error before
//                   or while reading the response, or the server closing mid-body
//   timeout         `connectMs` (DNS + TCP + TLS until secure-connected) or `timeoutMs` (everything,
//                   until the body is fully read) ran out
//   redirect        any 3xx except 304 (the body is never read, Location never looked at)
//   status          any other non-200 (204 and 304 too)
//   type_refused    media type (before ";", lower-cased) not in `accept`, missing, or a
//                   Content-Encoding other than gzip/identity
//   too_large       over `maxBytes`: declared Content-Length, bytes received, or bytes after gunzip
//   bad_json        not UTF-8, not JSON, top level not object/array, depth > 32, nodes > 200000,
//                   corrupt or truncated gzip
//
// Why the connection is made the way it is: one lookup per fetch, every address
// tested with the allow test, then the request goes to the checked IP itself
// (`host: ip`, `servername` and `Host` the original name, certificate verified
// against that name) on a fresh socket (`agent: false`, so nothing is reused and
// a second lookup can never swap the address). The socket's real remoteAddress
// is checked again once connected and once more when the response starts.

import https from "node:https";
import dns from "node:dns";
import zlib from "node:zlib";
import { addressAllowed as defaultAllowed } from "./netguard.mjs";

const MAX_DEPTH = 32;
const MAX_NODES = 200000;
const MAX_ATTEMPTS = 3; // addresses actually connected to, at most
const MAX_HEADER_BYTES = 16384;

const defaultLookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

// Path+query characters we pass on. The URL builder encodes already; anything
// outside this set (control chars, space, backslash, quotes, <>, braces, ...) is refused.
const SAFE_TARGET = /^\/[A-Za-z0-9._~\-/?&=,:+%]*$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** Validate the request; returns {hostname, target, accept, ...} or null. Never throws. */
function checkRequest(req) {
  try {
    if (typeof req !== "object" || req === null) return null;
    const { url, hosts, accept, maxBytes, timeoutMs, connectMs, userAgent } = req;
    if (typeof url !== "string" || url.length > 2048 || !/^https:\/\/[\x21-\x7e]+$/.test(url) || /[\\#@]/.test(url)) return null;
    if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > 8 || !hosts.every((h) => typeof h === "string")) return null;
    if (!Array.isArray(accept) || accept.length < 1 || accept.length > 8) return null;
    const accepted = accept.map((a) => (typeof a === "string" ? a.toLowerCase() : ""));
    if (!accepted.every((a) => MEDIA_TYPE.test(a))) return null;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * 1024 * 1024) return null;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) return null;
    if (!Number.isFinite(connectMs) || connectMs < 1 || connectMs > timeoutMs) return null;
    if (typeof userAgent !== "string" || !/^[\x20-\x7e]{1,200}$/.test(userAgent)) return null;

    const rest = url.slice("https://".length);
    const cut = rest.search(/[/?]/);
    const authority = cut < 0 ? rest : rest.slice(0, cut);
    const target = cut < 0 ? "/" : rest.slice(cut).startsWith("?") ? "/" + rest.slice(cut) : rest.slice(cut);
    if (/[A-Z]/.test(authority)) return null; // hostname must already be lowercase
    const hostname = authority.endsWith(":443") ? authority.slice(0, -4) : authority;
    if (hostname.includes(":") || !hosts.includes(hostname)) return null; // no userinfo, no other port, no IP literal
    if (!SAFE_TARGET.test(target) || /%(?![0-9A-Fa-f]{2})/.test(target) || /%(2e|2f|5c)/i.test(target)) return null;

    // WHATWG parsing must agree with what we are about to send (no silent normalisation).
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password || u.hash || u.port || u.hostname !== hostname) return null;
    if (u.pathname + u.search !== target) return null;
    return { hostname, target, accept: accepted, maxBytes, timeoutMs, connectMs, userAgent };
  } catch {
    return null;
  }
}

/** Pre-parse guard against deep nesting (JSON.parse of 1e5 "[" must not be asked to build it). */
function nestingOk(text) {
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inStr) {
      if (c === 92) i++; // backslash
      else if (c === 34) inStr = false;
    } else if (c === 34) inStr = true;
    else if (c === 91 || c === 123) {
      if (++depth > MAX_DEPTH) return false;
    } else if (c === 93 || c === 125) depth--;
  }
  return true;
}

/** Iterative depth and node-count check of a parsed value. */
function shapeOk(root) {
  let nodes = 0;
  const stack = [[root, 1]];
  while (stack.length) {
    const [v, d] = stack.pop();
    if (++nodes > MAX_NODES) return false;
    if (typeof v !== "object" || v === null) continue;
    if (d > MAX_DEPTH) return false;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push([child, d + 1]);
  }
  return true;
}

function parseBody(buf, maxBytes) {
  if (buf.length > maxBytes) return { ok: false, reason: "too_large" };
  let text;
  try {
    // ignoreBOM: true keeps a BOM in the text, so JSON.parse refuses it (nothing is stripped).
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return { ok: false, reason: "bad_json" };
  }
  if (!nestingOk(text)) return { ok: false, reason: "bad_json" };
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "bad_json" }; // SyntaxError, or RangeError on absurd input
  }
  if (typeof json !== "object" || json === null) return { ok: false, reason: "bad_json" };
  if (!shapeOk(json)) return { ok: false, reason: "bad_json" };
  return { ok: true, json };
}

export function createSafeFetch({ lookup = defaultLookup, addressAllowed = defaultAllowed, port = 443, tlsOptions = {}, request = https.request } = {}) {
  const allowed = (ip) => {
    try {
      return typeof ip === "string" && addressAllowed(ip) === true;
    } catch {
      return false;
    }
  };

  return function safeFetch(req) {
    const q = checkRequest(req);
    if (!q) return Promise.resolve({ ok: false, reason: "internal" });
    const { hostname, target, accept, maxBytes } = q;

    const signal = req.signal;
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: "timeout" }); // the caller already gave up: no lookup, no socket

    return new Promise((resolve) => {
      let done = false;
      let cur = null; // { creq, sock } of the attempt in progress
      const kill = () => {
        if (!cur) return;
        const { creq, sock } = cur;
        cur = null;
        try { creq.destroy(); } catch { /* already gone */ }
        try { sock?.destroy(); } catch { /* already gone */ }
      };
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(tAll);
        clearTimeout(tConn);
        signal?.removeEventListener?.("abort", onAbort);
        kill();
        resolve(r);
      };
      // An abort (the fetcher gave up on this part: a sibling failed or the deadline passed) destroys the socket at once.
      const onAbort = () => finish({ ok: false, reason: "timeout" });
      signal?.addEventListener?.("abort", onAbort, { once: true });
      const fail = (reason) => finish({ ok: false, reason });
      const tAll = setTimeout(() => fail("timeout"), q.timeoutMs);
      const tConn = setTimeout(() => fail("timeout"), q.connectMs);

      const onBody = (buf, encoding) => {
        if (encoding === "gzip") {
          // maxOutputLength is honoured by the convenience form: the output is cut at the cap, memory stays bounded.
          zlib.gunzip(buf, { maxOutputLength: maxBytes }, (err, out) => {
            if (done) return;
            if (err) return fail(err.code === "ERR_BUFFER_TOO_LARGE" ? "too_large" : "bad_json");
            const p = parseBody(out, maxBytes);
            finish(p.ok ? { ok: true, json: p.json, bytes: out.length, contentType: ctype } : p);
          });
          return;
        }
        const p = parseBody(buf, maxBytes);
        finish(p.ok ? { ok: true, json: p.json, bytes: buf.length, contentType: ctype } : p);
      };
      let ctype = "";

      const onResponse = (res) => {
        if (done) return;
        if (!allowed(res.socket?.remoteAddress)) return fail("address_refused");
        const status = res.statusCode;
        if (status >= 300 && status < 400 && status !== 304) return fail("redirect"); // 304 is a plain non-200: `status`
        if (status !== 200) return fail("status");
        const rawType = res.headers["content-type"];
        ctype = typeof rawType === "string" ? rawType.split(";")[0].trim().toLowerCase() : "";
        if (!ctype || !accept.includes(ctype)) return fail("type_refused");
        const rawEnc = res.headers["content-encoding"];
        const enc = typeof rawEnc === "string" ? rawEnc.trim().toLowerCase() : "identity";
        if (enc !== "gzip" && enc !== "identity" && enc !== "") return fail("type_refused");
        const cl = res.headers["content-length"];
        if (typeof cl === "string" && /^\d+$/.test(cl) && Number(cl) > maxBytes) return fail("too_large");

        const chunks = [];
        let total = 0;
        res.on("data", (c) => {
          if (done) return;
          total += c.length;
          if (total > maxBytes) return fail("too_large"); // compressed or plain: both capped
          chunks.push(c);
        });
        res.on("end", () => {
          if (done) return;
          if (!res.complete) return fail("connect_failed");
          onBody(Buffer.concat(chunks, total), enc === "gzip" ? "gzip" : "identity");
        });
        res.on("error", () => fail("connect_failed"));
        res.on("aborted", () => fail("connect_failed"));
        res.on("close", () => {
          if (!done && !res.complete) fail("connect_failed");
        });
      };

      const attempt = (cands, i) => {
        if (done) return;
        const ip = cands[i];
        let secured = false;
        const headers = {
          Host: hostname,
          "User-Agent": q.userAgent,
          Accept: req.accept[0],
          "Accept-Encoding": "gzip, identity",
        };
        let creq;
        try {
          creq = request(
            {
              ...tlsOptions,
              host: ip,
              port,
              method: "GET",
              path: target,
              servername: hostname,
              headers,
              agent: false,
              setHost: false,
              maxHeaderSize: MAX_HEADER_BYTES,
              rejectUnauthorized: true,
              minVersion: "TLSv1.2",
            },
            onResponse,
          );
        } catch {
          return fail("connect_failed");
        }
        const mine = { creq, sock: null };
        cur = mine;
        creq.on("socket", (sock) => {
          mine.sock = sock;
          if (done) return sock.destroy();
          sock.once("secureConnect", () => {
            secured = true;
            clearTimeout(tConn);
            if (!allowed(sock.remoteAddress)) fail("address_refused");
          });
        });
        creq.on("error", () => {
          if (done || cur !== mine) return;
          if (!secured && i + 1 < cands.length) {
            kill();
            return attempt(cands, i + 1);
          }
          fail("connect_failed");
        });
        creq.end();
      };

      Promise.resolve()
        .then(() => lookup(hostname)) // exactly one lookup per fetch
        .then((found) => {
          if (done) return;
          if (!Array.isArray(found) || found.length === 0) return fail("dns_failed");
          const addrs = found.slice(0, 32).map((a) => (typeof a === "string" ? a : a?.address));
          const cands = addrs.filter(allowed).slice(0, MAX_ATTEMPTS); // refused ones are skipped, never connected to
          if (cands.length === 0) return fail("address_refused");
          attempt(cands, 0);
        })
        .catch(() => fail("dns_failed"));
    });
  };
}
