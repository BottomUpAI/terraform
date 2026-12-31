// A small copy of a PNG the platform made, for lists and play (GET /media/<id>?size=small). Never for saving:
// it is drawn again from the pixels, so it carries none of the original's marks (text chunks, made-by-AI
// metadata); the original is what a player keeps. No dependency: node:zlib and about sixty lines.
//
// Reads only what the image model makes: 8 bits a channel, RGB or RGBA, not interlaced, at most 2048 px on a side.
// Anything else (and an image already small enough) -> null, and the caller serves the original.
// Area averaging, with colour weighted by alpha so a transparent edge doesn't darken.
import { crc32, deflateSync, inflateSync } from "node:zlib";

export const SMALL_SIDE = 384;
const MAX_SIDE = 2048;
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

const paeth = (a, b, c) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

// The scanlines of a decoded image (filter bytes included) -> the pixels, rows of `stride` bytes.
function unfilter(raw, w, h, bpp) {
  const stride = w * bpp, px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const type = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    if (type > 4) return null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? px[dst + i - bpp] : 0, b = y ? px[dst - stride + i] : 0, c = y && i >= bpp ? px[dst - stride + i - bpp] : 0;
      px[dst + i] = (raw[src + i] + (type === 1 ? a : type === 2 ? b : type === 3 ? (a + b) >> 1 : type === 4 ? paeth(a, b, c) : 0)) & 255;
    }
  }
  return px;
}

/** A PNG of at most `side` px on its longer side, or null (see the header). */
export function shrinkPng(png, side = SMALL_SIDE) {
  try {
    if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE)) return null;
    let w = 0, h = 0, bpp = 0;
    const idat = [];
    for (let at = 8; at + 12 <= png.length; ) {
      const len = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8), data = png.subarray(at + 8, at + 8 + len);
      if (data.length !== len) return null;
      if (type === "IHDR") {
        [w, h] = [data.readUInt32BE(0), data.readUInt32BE(4)];
        const [depth, color, , , interlace] = data.subarray(8, 13);
        if (depth !== 8 || (color !== 2 && color !== 6) || interlace !== 0) return null;
        bpp = color === 6 ? 4 : 3;
      } else if (type === "IDAT") idat.push(data);
      else if (type === "IEND") break;
      at += 12 + len;
    }
    if (!bpp || !idat.length || w < 1 || h < 1 || w > MAX_SIDE || h > MAX_SIDE || Math.max(w, h) <= side) return null;
    const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (w * bpp + 1) * h });
    const px = raw.length === (w * bpp + 1) * h ? unfilter(raw, w, h, bpp) : null;
    if (!px) return null;
    const k = side / Math.max(w, h), nw = Math.max(1, Math.round(w * k)), nh = Math.max(1, Math.round(h * k));
    const stride = nw * bpp, out = Buffer.alloc((stride + 1) * nh), row = Buffer.alloc(stride);
    let last = Buffer.alloc(stride); // the row above
    for (let y = 0; y < nh; y++) {
      const y0 = Math.floor((y * h) / nh), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / nh));
      for (let x = 0; x < nw; x++) {
        const x0 = Math.floor((x * w) / nw), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / nw));
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let sy = y0; sy < y1; sy++) {
          for (let sx = x0, i = (sy * w + x0) * bpp; sx < x1; sx++, i += bpp) {
            const al = bpp === 4 ? px[i + 3] : 255;
            r += px[i] * al; g += px[i + 1] * al; b += px[i + 2] * al; a += al; n++;
          }
        }
        const o = x * bpp;
        row[o] = a ? Math.round(r / a) : 0; row[o + 1] = a ? Math.round(g / a) : 0; row[o + 2] = a ? Math.round(b / a) : 0;
        if (bpp === 4) row[o + 3] = Math.round(a / n);
      }
      // The filter that leaves the smallest numbers, as most encoders choose.
      let best = null, bestSum = Infinity;
      for (let type = 0; type <= 4; type++) {
        const f = Buffer.alloc(stride);
        let sum = 0;
        for (let i = 0; i < stride; i++) {
          const a2 = i >= bpp ? row[i - bpp] : 0, b2 = last[i], c2 = i >= bpp ? last[i - bpp] : 0;
          const v = (row[i] - (type === 1 ? a2 : type === 2 ? b2 : type === 3 ? (a2 + b2) >> 1 : type === 4 ? paeth(a2, b2, c2) : 0)) & 255;
          f[i] = v; sum += v < 128 ? v : 256 - v;
        }
        if (sum < bestSum) { bestSum = sum; best = [type, f]; }
      }
      out[y * (stride + 1)] = best[0];
      best[1].copy(out, y * (stride + 1) + 1);
      last = Buffer.from(row);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(nw, 0); ihdr.writeUInt32BE(nh, 4); ihdr[8] = 8; ihdr[9] = bpp === 4 ? 6 : 2;
    return Buffer.concat([SIGNATURE, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(out)), pngChunk("IEND", Buffer.alloc(0))]);
  } catch {
    return null; // a damaged or odd image: the original is served
  }
}
