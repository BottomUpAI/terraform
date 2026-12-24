import { test } from "node:test";
import assert from "node:assert/strict";
import { addressAllowed } from "../src/netguard.mjs";

const yes = (...l) => l.forEach((a) => assert.equal(addressAllowed(a), true, `should allow ${a}`));
const no = (...l) => l.forEach((a) => assert.equal(addressAllowed(a), false, `should refuse ${a}`));

test("IPv4 range boundaries: first/last inside refused, neighbours allowed", () => {
  const ranges = [
    ["0.0.0.0", "0.255.255.255"],
    ["10.0.0.0", "10.255.255.255"],
    ["100.64.0.0", "100.127.255.255"],
    ["127.0.0.0", "127.255.255.255"],
    ["169.254.0.0", "169.254.255.255"],
    ["172.16.0.0", "172.31.255.255"],
    ["192.0.0.0", "192.0.0.255"],
    ["192.0.2.0", "192.0.2.255"],
    ["192.88.99.0", "192.88.99.255"],
    ["192.168.0.0", "192.168.255.255"],
    ["198.18.0.0", "198.19.255.255"],
    ["198.51.100.0", "198.51.100.255"],
    ["203.0.113.0", "203.0.113.255"],
    ["224.0.0.0", "239.255.255.255"],
    ["240.0.0.0", "255.255.255.255"],
  ];
  const toN = (s) => s.split(".").reduce((a, p) => a * 256 + Number(p), 0);
  const toS = (n) => [24, 16, 8, 0].map((sh) => Math.floor(n / 2 ** sh) % 256).join(".");
  for (const [lo, hi] of ranges) {
    no(lo, hi, toS(Math.floor((toN(lo) + toN(hi)) / 2)));
    if (toN(lo) > 0) {
      const before = toS(toN(lo) - 1);
      // the neighbour may be inside another denied block (e.g. 0.x -> none, 224 -> 223.x)
      const inOther = ranges.some(([a, b]) => toN(before) >= toN(a) && toN(before) <= toN(b));
      assert.equal(addressAllowed(before), !inOther, `before ${lo}: ${before}`);
    }
    if (toN(hi) < 2 ** 32 - 1) {
      const after = toS(toN(hi) + 1);
      const inOther = ranges.some(([a, b]) => toN(after) >= toN(a) && toN(after) <= toN(b));
      assert.equal(addressAllowed(after), !inOther, `after ${hi}: ${after}`);
    }
  }
});

test("IPv4 ordinary public addresses are allowed", () => {
  yes("1.1.1.1", "8.8.8.8", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0",
    "169.253.255.255", "169.255.0.0", "172.15.255.255", "172.32.0.0", "192.0.1.0", "192.0.3.0", "192.88.98.255",
    "192.88.100.0", "192.167.255.255", "192.169.0.0", "198.17.255.255", "198.20.0.0", "198.51.99.255", "198.51.101.0",
    "203.0.112.255", "203.0.114.0", "223.255.255.255", "142.250.80.46", "140.90.1.1");
});

test("IPv6 allowed only in 2000::/3 outside special blocks (boundaries)", () => {
  yes("2000::", "2001:200::", "2001:4860:4860::8888", "2606:4700::1111", "2a00:1450:4001::1", "3fff:1000::",
    "3ffe::1", "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff".replace("3fff:fff", "3ffe:fff"), "3fff:1000::1",
    "2620:4f:8000::1", "2001:e00::1", "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff".replace("2001:1ff", "2001:200"));
  no("1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "4000::", "::", "::1", "fe80::1", "fc00::1", "fd00::1", "ff02::1",
    "100::1", "64:ff9b::1");
  // 2001::/23 (IETF protocol assignments, Teredo)
  no("2001::", "2001:0:abcd::1", "2001:1::1", "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff", "2001:2::1", "2001:db8::", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff");
  yes("2001:db7:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db9::");
  // 6to4
  no("2002::", "2002:7f00:1::", "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
  yes("2003::", "2001:ffff::".replace("2001:ffff", "2001:fff"));
  // documentation 3fff::/20
  no("3fff::", "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff");
  yes("3fff:1000::");
});

test("IPv4-mapped, NAT64, 6to4 and compatible forms are refused", () => {
  no("::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:8.8.8.8", "::ffff:808:808", "0:0:0:0:0:ffff:8.8.8.8",
    "64:ff9b::7f00:1", "64:ff9b::127.0.0.1", "64:ff9b::10.0.0.1", "64:ff9b::8.8.8.8", "64:ff9b:1::1", "::127.0.0.1", "::8.8.8.8",
    "2002:7f00:1::1", "2002:a00:1::1", "2002:808:808::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2");
});

test("embedded IPv4 inside an allowed IPv6 prefix parses and is judged by the prefix", () => {
  yes("2606:4700::8.8.8.8");
  no("2002::1.2.3.4");
});

test("hostile and non-canonical string forms are refused, not normalised", () => {
  no("", " ", "localhost", "example.com", "127.1", "127.0.1", "0x7f.0.0.1", "0x7f.1", "0x7f000001", "2130706433", "017700000001",
    "0177.0.0.1", "010.0.0.1", "08.8.8.8", "8.8.8.08", "8.8.8", "8.8.8.8.8", "8.8.8.8.", ".8.8.8.8", "8..8.8", " 8.8.8.8", "8.8.8.8 ",
    "8.8.8.8\n", "8.8.8.8\0", "8.8.8.256", "8.8.8.-1", "8.8.8.+1", "8.8.8.1e1", "1e3.0.0.1", "８.８.８.８", "8.8.8.8/32", "8.8.8.8:80",
    "[::1]", "[2606:4700::1111]", "::1%lo", "2606:4700::1111%eth0", "2606:4700::1111%25eth0", "fe80::1%eth0", "2606:4700::1111/64",
    "2606:4700::1111 ", " 2606:4700::1111", ":::", "2606::4700::1111", "2606:4700:0:0:0:0:0:0:1", "2606:4700:0:0:0:0:0", "12345::1",
    "2606:4700::g", "2606:4700::1.2.3", "2606:4700::01.2.3.4", "2606:4700::1.2.3.4:1", "1.2.3.4::1", ":2606:4700::1", "2606:4700::1:",
    "1:2:3:4:5:6:7::8", "1:2:3:4:5:6:7:8:9", "2606:4700::1111\n", "2606:4700::\u0000", "0000:0000:0000:0000:0000:0000:0000:00001");
  for (const bad of [null, undefined, 127, 2130706433, {}, [], ["8.8.8.8"], true, { toString: () => "8.8.8.8" }]) {
    assert.equal(addressAllowed(bad), false);
  }
});

test("non-compressed and mixed-case IPv6 forms of allowed addresses work", () => {
  yes("2606:4700:0:0:0:0:0:1111", "2606:4700:0000:0000:0000:0000:0000:1111", "2A00:1450:4001::1", "2606:4700::0001");
  no("0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:ffff:7f00:0001", "FE80::1");
});

test("exhaustive check of the IPv4 /8 map against an independent classifier", () => {
  // Independent oracle by plain integer ranges, sampled over every /16.
  const denied = (n) => {
    const r = [[0, 0xffffff], [0x0a000000, 0x0affffff], [0x64400000, 0x647fffff], [0x7f000000, 0x7fffffff], [0xa9fe0000, 0xa9feffff],
      [0xac100000, 0xac1fffff], [0xc0000000, 0xc00000ff], [0xc0000200, 0xc00002ff], [0xc0586300, 0xc05863ff], [0xc0a80000, 0xc0a8ffff],
      [0xc6120000, 0xc613ffff], [0xc6336400, 0xc63364ff], [0xcb007100, 0xcb0071ff], [0xe0000000, 0xffffffff]];
    return r.some(([a, b]) => n >= a && n <= b);
  };
  const s = (n) => [24, 16, 8, 0].map((sh) => (n >>> sh) & 255).join(".");
  for (let hi = 0; hi < 65536; hi++) {
    for (const lo of [0, 1, 255, 256 * 128]) {
      const n = hi * 65536 + lo;
      assert.equal(addressAllowed(s(n)), !denied(n), s(n));
    }
  }
});
