#!/usr/bin/env node
// Build an allowlist_dids fragment from Bluesky handles, verified both ways.
// Read-only: public HTTP GETs with timeouts; no auth, no AWS, no secrets. It
// prints a fragment to paste into APPS_CONFIG by hand and never edits it.
//
//   node platform/scripts/allowlist.mjs [--file handles.txt] [handle ...]
//
// Handles: `@` optional, case-insensitive, blank and # lines ignored in files,
// duplicates collapsed. For each handle:
//   1. handle -> DID: com.atproto.identity.resolveHandle on the public AppView
//      (https://public.api.bsky.app/xrpc/)
//   2. DID -> handle: the DID document (did:plc from https://plc.directory/<did>,
//      did:web from https://<host>/.well-known/did.json) must list at://<handle>
//      in alsoKnownAs (the atproto handle resolution spec's bidirectional check)
// A handle passes only if both agree and the DID matches the DID syntax apps.tf
// requires. Exit 0 only if every handle passes; otherwise 1 (2 for usage errors),
// and the fragment is not printed at all, so a bad DID is never usable output.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DID_RE = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/;
// atproto handle syntax: dot-separated labels, last label starts with a letter, max 253.
export const HANDLE_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const APPVIEW = "https://public.api.bsky.app/xrpc/";
const PLC = "https://plc.directory/";
const TIMEOUT_MS = 8000;
const MAX_BODY = 256 * 1024;
// The atproto spec reserves these as never-resolving; refuse them before any request.
const RESERVED_TLDS = new Set(["local", "arpa", "invalid", "localhost", "internal", "onion", "alt", "example", "test"]);
// A did:web host must be a public-looking DNS name: no IP literal, no bare label, no reserved TLD.
const publicHost = (h) => !h.endsWith(".") && /\.[a-z]/.test(h) && !/^[0-9.]+$/.test(h) && !RESERVED_TLDS.has(h.split(".").pop());

/** Normalise handles: trim, strip one leading @, lowercase, drop blanks, dedupe (order kept). */
export function normalise(list) {
  const out = [];
  for (const raw of list) {
    const h = String(raw).trim().replace(/^@/, "").toLowerCase();
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

/** Parse file text: one handle per line; blank lines and # comments ignored. */
export function parseFile(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

async function getJson(fetchFn, url, timeoutMs) {
  const res = await fetchFn(url, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // Read at most MAX_BODY bytes; a longer answer is dropped, not buffered.
  const chunks = [];
  let size = 0;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        throw new Error("answer too large");
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  const text = await res.text();
  if (Buffer.byteLength(text) > MAX_BODY) throw new Error("answer too large");
  return JSON.parse(text);
}

/** Verify one (already normalised) handle. Returns { handle, did, ok, status }. */
export async function verifyHandle(handle, { fetch: fetchFn = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const fail = (status, did = null) => ({ handle, did, ok: false, status });
  if (handle.length > 253 || !HANDLE_RE.test(handle)) return fail("invalid handle syntax");
  if (RESERVED_TLDS.has(handle.split(".").pop())) return fail("reserved top-level domain");
  let did;
  try {
    const body = await getJson(fetchFn, `${APPVIEW}com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`, timeoutMs);
    did = body?.did;
  } catch (e) {
    return fail(`resolve failed: ${e?.message ?? e}`);
  }
  if (typeof did !== "string" || !DID_RE.test(did)) return fail("resolved DID is not did:plc or did:web syntax");
  if (did.startsWith("did:web:") && !publicHost(did.slice("did:web:".length))) return fail("did:web host is not a public DNS name");
  let doc;
  try {
    const url = did.startsWith("did:plc:") ? PLC + did : `https://${did.slice("did:web:".length)}/.well-known/did.json`;
    doc = await getJson(fetchFn, url, timeoutMs);
  } catch (e) {
    return fail(`DID document failed: ${e?.message ?? e}`);
  }
  if (doc?.id !== did) return fail("DID document id does not match");
  // The spec counts only the first at:// entry of alsoKnownAs as the account's handle.
  const aka = Array.isArray(doc.alsoKnownAs) ? doc.alsoKnownAs.filter((a) => typeof a === "string" && a.toLowerCase().startsWith("at://")) : [];
  if (aka[0]?.toLowerCase() !== `at://${handle}`) return fail("DID document's first at:// entry is not this handle");
  return { handle, did, ok: true, status: "verified" };
}

/** Verify all handles; returns { results, ok, fragment, table }. Fragment is null unless all pass. */
export async function buildAllowlist(handles, opts = {}) {
  const list = normalise(handles);
  const results = [];
  for (const h of list) results.push(await verifyHandle(h, opts));
  const ok = results.length > 0 && results.every((r) => r.ok);
  const dids = [...new Set(results.filter((r) => r.ok).map((r) => r.did))];
  const fragment = ok ? `"allowlist_dids": ${JSON.stringify(dids, null, 2)}` : null;
  const table = results.map((r) => `${r.handle}\t${r.ok ? r.did : "-"}\t${r.ok ? "OK" : "FAIL: " + r.status}`).join("\n");
  return { results, ok, fragment, table };
}

export const USAGE = "usage: node platform/scripts/allowlist.mjs [--file handles.txt] [handle ...]";

/** CLI entry; returns the exit code. */
export async function main(argv, { fetch: fetchFn = fetch, readFile = (p) => readFileSync(p, "utf8"), out = console.log, err = console.error, timeoutMs } = {}) {
  const handles = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file") {
      const p = argv[++i];
      if (!p) { err(USAGE); return 2; }
      try { handles.push(...parseFile(readFile(p))); } catch (e) { err(`cannot read ${p}: ${e.message}`); return 2; }
    } else if (argv[i].startsWith("--")) { err(USAGE); return 2; }
    else handles.push(argv[i]);
  }
  if (!normalise(handles).length) { err(USAGE); return 2; }
  const { ok, fragment, table } = await buildAllowlist(handles, { fetch: fetchFn, timeoutMs });
  out(table);
  if (!ok) {
    err("allowlist: at least one handle failed verification; no allowlist_dids printed");
    return 1;
  }
  out("");
  out(fragment);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
