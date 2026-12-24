// Address allow test for the live-data fetcher: is this IP a global unicast
// address we may connect to? An ALLOW test, not a deny list: anything not
// positively known to be global unicast is refused, including every string
// form that is not a canonical address.
//
// Strict parsing, by hand (no regex on the address, no normalising):
//   IPv4  canonical dotted quad only: four decimal fields, 0..255, no leading
//         zeros. `127.1`, `0x7f.0.0.1`, `2130706433`, `017.0.0.1`, `1.2.3.4.`,
//         ` 1.2.3.4` are all refused, not interpreted.
//   IPv6  8 hex groups of 1..4 digits, one optional `::` (standing for at
//         least one group), optionally an embedded canonical IPv4 as the last
//         32 bits. No zone id (`%eth0`), no brackets, no prefix length.
//
// Special-purpose blocks come from the IANA registries, fetched 2026-12-23:
//   https://www.iana.org/assignments/iana-ipv4-special-registry/
//   https://www.iana.org/assignments/iana-ipv6-special-registry/
// The plan's lists are all included; where IANA is wider we are stricter
// (2001::/23 whole, 255.255.255.255 inside 240/4). Blocks inside the IANA
// "globally reachable" set (AS112, AMT, 2620:4f:8000::/48 ...) are left allowed.

const bits = (n, len) => (len === 0 ? 0n : ((1n << BigInt(len)) - 1n) << BigInt(n - len));

/** [value, prefixLen] as BigInt arithmetic; `width` is 32 or 128. */
function inBlock(addr, width, block) {
  const mask = bits(width, block[1]);
  return (addr & mask) === (block[0] & mask);
}

function v4(a, b, c, d, len) {
  return [(BigInt(a) << 24n) | (BigInt(b) << 16n) | (BigInt(c) << 8n) | BigInt(d), len];
}

// Not-global IPv4 blocks (plan list; IANA registry rows are all covered by these).
const V4_DENY = [
  v4(0, 0, 0, 0, 8),
  v4(10, 0, 0, 0, 8),
  v4(100, 64, 0, 0, 10),
  v4(127, 0, 0, 0, 8),
  v4(169, 254, 0, 0, 16),
  v4(172, 16, 0, 0, 12),
  v4(192, 0, 0, 0, 24),
  v4(192, 0, 2, 0, 24),
  v4(192, 88, 99, 0, 24),
  v4(192, 168, 0, 0, 16),
  v4(198, 18, 0, 0, 15),
  v4(198, 51, 100, 0, 24),
  v4(203, 0, 113, 0, 24),
  v4(224, 0, 0, 0, 4),
  v4(240, 0, 0, 0, 4),
];

function v6(hexGroups, len) {
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 16n) | BigInt(hexGroups[i] ?? 0);
  return [v, len];
}

const V6_ALLOW = v6([0x2000], 3);
// Inside 2000::/3 but not global unicast (or an embedding of another address
// space whose inner address we would have to re-check: refused outright).
const V6_DENY = [
  v6([0x2001, 0x0000], 23), // IETF protocol assignments incl. Teredo 2001::/32
  v6([0x2001, 0x0db8], 32), // documentation
  v6([0x2002], 16), // 6to4
  v6([0x3fff], 20), // documentation (RFC 9637)
  // Outside 2000::/3 already (so refused anyway); listed for the record and for
  // the day the allow range widens: ::/128, ::1, ::ffff:0:0/96, 64:ff9b::/96,
  // 64:ff9b:1::/48, 100::/64, 5f00::/16, fc00::/7, fe80::/10, ff00::/8.
  v6([0, 0, 0, 0, 0, 0xffff], 96),
  v6([0x64, 0xff9b], 96),
  v6([0x64, 0xff9b, 1], 48),
  v6([0x5f00], 16),
];

/** Canonical dotted quad -> BigInt, else null. */
function parseV4(s) {
  if (typeof s !== "string" || s.length < 7 || s.length > 15) return null;
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  let v = 0n;
  for (const p of parts) {
    if (p.length < 1 || p.length > 3) return null;
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i);
      if (c < 48 || c > 57) return null;
    }
    if (p.length > 1 && p[0] === "0") return null;
    const n = Number(p);
    if (n > 255) return null;
    v = (v << 8n) | BigInt(n);
  }
  return v;
}

function isHex(c) {
  return (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
}

/** Textual IPv6 -> BigInt, else null. */
function parseV6(s) {
  if (typeof s !== "string" || s.length < 2 || s.length > 45) return null;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!(isHex(c) || c === 58 /* : */ || c === 46 /* . */)) return null; // also refuses % [ ] / space
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const conv = (str, allowV4Tail) => {
    if (str === "") return [];
    const toks = str.split(":");
    const out = [];
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t.includes(".")) {
        if (!allowV4Tail || i !== toks.length - 1) return null;
        const w = parseV4(t);
        if (w === null) return null;
        out.push(Number(w >> 16n), Number(w & 0xffffn));
        continue;
      }
      if (t.length < 1 || t.length > 4) return null;
      for (let k = 0; k < t.length; k++) if (!isHex(t.charCodeAt(k))) return null;
      out.push(parseInt(t, 16));
    }
    return out;
  };
  let groups;
  if (halves.length === 1) {
    groups = conv(halves[0], true);
    if (!groups || groups.length !== 8) return null;
  } else {
    const head = conv(halves[0], false);
    const tail = conv(halves[1], true);
    if (!head || !tail) return null;
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null; // `::` must stand for at least one group
    groups = [...head, ...new Array(fill).fill(0), ...tail];
  }
  let v = 0n;
  for (const g of groups) v = (v << 16n) | BigInt(g);
  return v;
}

/** True only for a canonical IPv4/IPv6 text that is a global unicast address. */
export function addressAllowed(ip) {
  if (typeof ip !== "string") return false;
  if (!ip.includes(":")) {
    const v = parseV4(ip);
    if (v === null) return false;
    return !V4_DENY.some((b) => inBlock(v, 32, b));
  }
  const v = parseV6(ip);
  if (v === null) return false;
  if (!inBlock(v, 128, V6_ALLOW)) return false;
  return !V6_DENY.some((b) => inBlock(v, 128, b));
}
