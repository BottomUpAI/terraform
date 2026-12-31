// thumb.mjs: a small copy of a PNG, and nothing it can't read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { SMALL_SIDE, shrinkPng } from "../src/thumb.mjs";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4), crc = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const paeth = (a, b, c) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
// An encoder that uses every row filter in turn, so the reader's unfiltering is tried. px(x, y) -> [r, g, b, a].
function encode(w, h, px, { color = 6, depth = 8, interlace = 0, extra = [] } = {}) {
  const bpp = color === 6 ? 4 : 3, stride = w * bpp;
  const pix = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) pix.set(px(x, y).slice(0, bpp), y * stride + x * bpp);
  const rows = [];
  for (let y = 0; y < h; y++) {
    const type = y % 5, row = Buffer.alloc(stride + 1);
    row[0] = type;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? pix[y * stride + i - bpp] : 0, b = y ? pix[(y - 1) * stride + i] : 0, c = y && i >= bpp ? pix[(y - 1) * stride + i - bpp] : 0;
      row[i + 1] = (pix[y * stride + i] - (type === 1 ? a : type === 2 ? b : type === 3 ? (a + b) >> 1 : type === 4 ? paeth(a, b, c) : 0)) & 255;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth; ihdr[9] = color; ihdr[12] = interlace;
  return Buffer.concat([SIG, chunk("IHDR", ihdr), ...extra, chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
// An independent reader of what shrinkPng writes: the header and the unfiltered pixels.
function decode(png) {
  let w, h, color; const idat = [];
  for (let at = 8; at < png.length; ) {
    const len = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8), data = png.subarray(at + 8, at + 8 + len);
    assert.equal(png.readUInt32BE(at + 8 + len), crc32(png.subarray(at + 4, at + 8 + len)), `${type} crc`);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); color = data[9]; }
    if (type === "IDAT") idat.push(data);
    at += 12 + len;
  }
  const bpp = color === 6 ? 4 : 3, raw = inflateSync(Buffer.concat(idat)), stride = w * bpp, px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) for (let i = 0; i < stride; i++) {
    const t = raw[y * (stride + 1)], a = i >= bpp ? px[y * stride + i - bpp] : 0, b = y ? px[(y - 1) * stride + i] : 0, c = y && i >= bpp ? px[(y - 1) * stride + i - bpp] : 0;
    px[y * stride + i] = (raw[y * (stride + 1) + 1 + i] + (t === 1 ? a : t === 2 ? b : t === 3 ? (a + b) >> 1 : t === 4 ? paeth(a, b, c) : 0)) & 255;
  }
  return { w, h, color, at: (x, y) => [...px.subarray(y * stride + x * bpp, y * stride + (x + 1) * bpp)] };
}

test("a big RGBA picture comes out at most 384 px, every pixel from the right place", () => {
  // Left half red, right half blue; a clear border; a half-clear green square in the middle.
  const big = encode(1024, 768, (x, y) => (x < 16 || y < 16 || x >= 1008 || y >= 752 ? [255, 255, 255, 0] : x >= 400 && x < 600 && y >= 300 && y < 500 ? [0, 255, 0, 128] : x < 512 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
  const out = shrinkPng(big);
  const d = decode(out);
  assert.deepEqual([d.w, d.h, d.color], [SMALL_SIDE, 288, 6]);
  assert.deepEqual(d.at(60, 150), [255, 0, 0, 255]);
  assert.deepEqual(d.at(320, 150), [0, 0, 255, 255]);
  assert.equal(d.at(0, 0)[3], 0, "the clear border stays clear");
  assert.deepEqual(d.at(187, 150), [0, 255, 0, 128], "half-clear green keeps its colour: no darkening from the alpha");
  assert.ok(out.length < big.length);
});

test("an RGB picture stays RGB; one already small enough, or odd, is not touched (null)", () => {
  const rgb = encode(600, 600, (x) => [x % 256, 10, 200], { color: 2 });
  const d = decode(shrinkPng(rgb));
  assert.deepEqual([d.w, d.h, d.color], [384, 384, 2]);
  assert.equal(shrinkPng(encode(384, 200, () => [1, 2, 3, 255])), null, "already small");
  assert.equal(shrinkPng(encode(500, 500, () => [1, 2, 3, 255], { interlace: 1 })), null, "interlaced");
  assert.equal(shrinkPng(encode(500, 500, () => [1, 2, 3, 255], { depth: 16 })), null, "16 bits");
  assert.equal(shrinkPng(encode(500, 500, () => [1, 2, 3, 255], { color: 3 })), null, "palette");
  assert.equal(shrinkPng(Buffer.from("not a png at all, not a png at all, not a png")), null);
  assert.equal(shrinkPng(Buffer.alloc(0)), null);
});

test("a damaged, truncated or lying picture is null, never a throw", () => {
  const good = encode(600, 600, () => [9, 9, 9, 255]);
  assert.equal(shrinkPng(good.subarray(0, good.length - 40)), null, "truncated");
  const lie = Buffer.from(good);
  lie.writeUInt32BE(700, 16); // a width that is not the data's
  assert.equal(shrinkPng(lie), null, "too wide");
  lie.writeUInt32BE(600, 16); lie.writeUInt32BE(600, 20);
  lie.writeUInt32BE(1, 20); // a height smaller than the data: more raw bytes than it says
  assert.equal(shrinkPng(lie), null, "data longer than the header says");
  // A small zip that inflates to far more than the header allows is stopped at the header's size.
  const bomb = Buffer.concat([SIG, good.subarray(8, 33), chunk("IDAT", deflateSync(Buffer.alloc(64 * 1024 * 1024))), chunk("IEND", Buffer.alloc(0))]);
  assert.equal(shrinkPng(bomb), null, "bomb");
  assert.equal(shrinkPng(encode(2049, 10, () => [0, 0, 0, 255])), null, "over 2048 px");
});
