// The Simcluster audience file, read from the apps bucket (audience/<app>.json): a strict
// parser. Ported unchanged in its rules from the reference reader (the small-council
// repo, infra/simcluster/audience-reader.mjs; FORMAT.md): keep the two in step. Pure
// functions, no I/O: audience.mjs does the S3 read (with a byte limit) and passes the bytes in.
// The file is data from a bucket, never trusted beyond this parse: UTF-8, no BOM, no
// duplicate keys, no NaN, integer v and count, exact timestamps, sorted unique DIDs.
//
// The reference's own file comment follows.
// Reference reader for the Simcluster audience file (see FORMAT.md).
//
// A dependency-free ES module (Node 22; only node:crypto). Pure functions, no
// I/O: the platform's Lambda does its own S3 read (conditional GetObject, last
// good copy in memory) and passes the bytes in. The app platform may copy this
// file as is. It does exactly what publish.py parse_file does; the Python test
// suite runs both on the same files and requires identical accept/reject.

import { createHash } from 'node:crypto';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BYTES = MAX_FILE_BYTES;
export const MAX_FILE_DIDS = 50000;
const MAX_DIDS = MAX_FILE_DIDS;
const MAX_DEPTH = 32;
const APP_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
const DID_RE = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/;
const TS_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})Z$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const INT_RE = /^-?(0|[1-9][0-9]*)$/;
const NUM_RE = /-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;

class Num { constructor(raw) { this.raw = raw; } }

// Strict JSON: rejects duplicate keys, trailing data, control characters in
// strings, anything but the JSON grammar. Objects become Maps, numbers Num.
function parseJson(text) {
  let i = 0;
  const fail = () => { throw new Error('bad json'); };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const str = () => {
    i++; // opening quote
    let out = '';
    for (;;) {
      if (i >= text.length) fail();
      const c = text[i++];
      if (c === '"') return out;
      if (c.charCodeAt(0) < 0x20) fail();
      if (c !== '\\') { out += c; continue; }
      const e = text[i++];
      if (e === undefined) fail();
      const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (e in simple) out += simple[e];
      else if (e === 'u') {
        const h = text.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(h)) fail();
        out += String.fromCharCode(parseInt(h, 16));
        i += 4;
      } else fail();
    }
  };
  const value = (depth) => {
    ws();
    const c = text[i];
    if (c === '{') {
      if (depth + 1 > MAX_DEPTH) fail();
      i++;
      const m = new Map();
      ws();
      if (text[i] === '}') { i++; return m; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        const k = str();
        if (m.has(k)) fail();
        ws();
        if (text[i++] !== ':') fail();
        m.set(k, value(depth + 1));
        ws();
        const d = text[i++];
        if (d === '}') return m;
        if (d !== ',') fail();
      }
    }
    if (c === '[') {
      if (depth + 1 > MAX_DEPTH) fail();
      i++;
      const a = [];
      ws();
      if (text[i] === ']') { i++; return a; }
      for (;;) {
        a.push(value(depth + 1));
        ws();
        const d = text[i++];
        if (d === ']') return a;
        if (d !== ',') fail();
      }
    }
    if (c === '"') return str();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    NUM_RE.lastIndex = i;
    const m = NUM_RE.exec(text);
    if (!m) fail();
    i += m[0].length;
    return new Num(m[0]);
  };
  const v = value(0);
  ws();
  if (i !== text.length) fail();
  return v;
}

function parseTs(s) {
  if (typeof s !== 'string') return null;
  const m = TS_RE.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
  if (y < 1 || mo < 1 || mo > 12 || h > 23 || mi > 59 || se > 59) return null;
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  dt.setUTCHours(h, mi, se, 0);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.getTime() / 1000;
}

const isDid = (s) => typeof s === 'string' && DID_RE.test(s);

/**
 * Validate an audience file. Returns
 *   {app, dids:Set, deny:Set, generatedAt, expiresAt|null, source, level, expired}
 * or null on any problem (wrong v or app, count/hash mismatch, bad DID, not
 * sorted and unique, oversize, duplicate keys, not UTF-8, expired...).
 * Times are epoch seconds. An expired file is null unless
 * opts.allowExpired, which returns it with expired:true so a caller can still
 * honour its deny list.
 */
export function parseAudienceFile(buffer, app, nowSeconds, opts = {}) {
  try {
    return parse(buffer, app, nowSeconds, !!opts.allowExpired);
  } catch {
    return null;
  }
}

function parse(buffer, app, now, allowExpired) {
  if (typeof app !== 'string' || !APP_RE.test(app)) return null;
  if (!(buffer instanceof Uint8Array) || buffer.length > MAX_BYTES) return null;
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  const obj = parseJson(text);
  if (!(obj instanceof Map)) return null;
  const v = obj.get('v');
  if (!(v instanceof Num) || v.raw !== '1') return null;
  if (obj.get('app') !== app) return null;
  const gen = parseTs(obj.get('generated_at'));
  if (gen === null) return null;
  let exp = null;
  if (obj.has('expires_at')) {
    exp = parseTs(obj.get('expires_at'));
    if (exp === null) return null;
  }
  const dids = obj.get('dids');
  if (!Array.isArray(dids) || dids.length > MAX_DIDS) return null;
  for (let k = 0; k < dids.length; k++) {
    if (!isDid(dids[k])) return null;
    if (k > 0 && !(dids[k - 1] < dids[k])) return null; // sorted and unique
  }
  if (obj.has('count')) {
    const c = obj.get('count');
    if (!(c instanceof Num) || !INT_RE.test(c.raw) || Number(c.raw) !== dids.length) return null;
  }
  if (obj.has('sha256')) {
    const h = obj.get('sha256');
    if (typeof h !== 'string' || !SHA_RE.test(h)) return null;
    if (h !== createHash('sha256').update(dids.join('\n'), 'utf8').digest('hex')) return null;
  }
  const deny = obj.has('deny') ? obj.get('deny') : [];
  if (!Array.isArray(deny) || deny.length > MAX_DIDS || !deny.every(isDid)) return null;
  const expired = exp !== null && now > exp;
  if (expired && !allowExpired) return null;
  const source = obj.get('source');
  const level = obj.get('level');
  return {
    app,
    dids: new Set(dids),
    deny: new Set(deny),
    generatedAt: gen,
    expiresAt: exp,
    source: typeof source === 'string' ? source : null,
    level: typeof level === 'string' ? level : null,
    expired,
  };
}
