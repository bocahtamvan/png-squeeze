// png-squeeze: squeeze 1280x720 screenshots into the smallest lossless PNG.
//
// The entry reads every /input/<id>/image.png, re-encodes it losslessly (every
// pixel's four channels exact) and writes /output/<id>/image.png. It screens
// the forms a PNG can hold the image in -- palette, grey, RGB, RGBA, with a
// tRNS key when one transparent value covers every non-opaque pixel -- and the
// filters each row can carry, weighs each choice by zlib, then writes the
// winner with the smallest deflate stream it finds: the best of zlib's
// settings, or its own optimal-parsing deflate in the manner of zopfli (a
// shortest-path parse under a Huffman cost model, iterated, written as
// dynamic or fixed blocks, with block splitting). Everything is
// deterministic: fixed work, no clock, no randomness, so two runs agree byte
// for byte. Node 22 built-ins only; no network, no files outside the run.
//
// Run: node main.ts  (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override /input
// and /output, which is how the practice set is graded locally.)

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, PNG's) and the PNG chunk writer.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts = [sig];
  let total = sig.length;
  for (const [type, data] of chunks) {
    const c = chunk(type, data);
    parts.push(c);
    total += c.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const b = new Uint8Array(13);
  const view = new DataView(b.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  b[8] = 8; // bit depth 8
  b[9] = colourType;
  b[10] = 0; // compression
  b[11] = 0; // filter method
  b[12] = 0; // no interlace
  return b;
}

// ---------------------------------------------------------------------------
// PNG decoder: the stored screenshots the contest hands out (and any 8-bit,
// non-interlaced PNG of colour type 0, 2, 3, 4 or 6) decoded to RGBA.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      const v = row[x];
      let pred;
      if (type === 0) pred = 0;
      else if (type === 1) pred = a;
      else if (type === 2) pred = b;
      else if (type === 3) pred = (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else throw new Error(`unknown filter type ${type} on row ${y}`);
      dst[x] = (v + pred) & 0xff;
    }
    prev = dst;
  }
  return out;
}

function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return { ok: false, why: 'not a PNG signature' };
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let plte = null;
  let trns = null;
  const idat = [];
  let seenIhdr = false;
  let seenIend = false;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + at, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return { ok: false, why: 'unsupported compression, filter or interlace' };
      if (bitDepth !== 8) return { ok: false, why: `bit depth ${bitDepth}, not 8` };
      if (!(colourType in CHANNELS)) return { ok: false, why: `colour type ${colourType}` };
      seenIhdr = true;
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    } else {
      return { ok: false, why: `chunk ${type} not accepted` };
    }
    at += 12 + len;
  }
  if (!seenIhdr || !seenIend) return { ok: false, why: 'missing IHDR or IEND' };
  if (colourType === 3 && plte === null) return { ok: false, why: 'palette image without PLTE' };
  const total = idat.reduce((a, d) => a + d.length, 0);
  const stream = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    stream.set(d, off);
    off += d.length;
  }
  let raw;
  try {
    raw = inflateSync(stream);
  } catch (e) {
    return { ok: false, why: `zlib stream does not inflate: ${e.message}` };
  }
  const bpp = CHANNELS[colourType];
  if (raw.length !== height * (width * bpp + 1)) return { ok: false, why: 'inflated size does not match IHDR' };
  const samples = unfilter(raw, width, height, bpp);
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= plte.length) return { ok: false, why: `palette index ${idx} past PLTE` };
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------------------
// Filters: the five PNG row filters, the heuristics that pick one per row,
// and the filtered form of an image.
// ---------------------------------------------------------------------------

function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

// Filter one row of `cur` (against `prev`, null on the first row) into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred;
    if (type === 0) pred = 0;
    else if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else pred = paethPredictor(a, b, c);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

// The PNG specification's minimum-sum heuristic: the sum of the absolute
// values of a filtered row's bytes, each read as signed.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The zlib setting every choice is first weighed by.
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
// How many filtered bytes a brute-force trial looks back over, and the zlib
// level it weighs one row's trials at.
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// The raw data of an image of `samples` (height rows of width x bpp), each
// row behind its filter byte, by `choice`: one filter type for every row, or
// 'minsum' / 'pairs' / 'brute' to pick each row's own (the lowest type on a
// tie). Brute force weighs each row's five trials by compressing the row
// alone at level 4 with the 32 KiB written before it as its dictionary.
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const opts = { level: BRUTE_LEVEL, memLevel: 9 };
        if (before.length > 0) opts.dictionary = before;
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// What an image holds, and the forms it can be written in.
// ---------------------------------------------------------------------------

// Whether every pixel is opaque, whether every pixel is grey, and the image's
// colours when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: the transparent ones
// first (so tRNS is short), then by `order` -- most frequent first, or by
// increasing luminance.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

// The palette form: { plte, trns, indices }.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The filter choices each form is screened with. A palette holds the image in
// a third of the bytes of RGB or less, so a palette image's RGB form is never
// tried; a palette by count is tried unfiltered and by the minimum sum, a
// palette by luminance unfiltered, by the minimum sum and by brute force.
const FILTERS = Object.freeze({
  paletteCount: Object.freeze([0, 'minsum']),
  paletteLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']),
});

// The forms the screen tries for an image: each { colourType, bpp, samples,
// plte, trns, filters }.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.paletteCount],
      ['luminance', FILTERS.paletteLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

// ---------------------------------------------------------------------------
// Optimal-parsing deflate (zopfli-style): a shortest-path parse of the
// filtered data under a Huffman cost model, iterated, written as dynamic
// (or fixed) blocks, with block splitting. Deterministic: fixed budgets, no
// clock, no randomness.
// ---------------------------------------------------------------------------

// DEFLATE length and distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length-code bucket starts (the smallest length of each length symbol) plus
// 258: the match lengths the DP tries at a position.
const LEN_TRIES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const IS_TRY = new Uint8Array(259);
for (const L of LEN_TRIES) IS_TRY[L] = 1;

function lengthSymbol(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return 257 + lo;
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// Fixed Huffman bit lengths (the initial cost model, and fixed blocks).
function fixedLitLen(sym) {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}

// Optimal length-limited Huffman code lengths (package-merge, Larmore &
// Hirschberg): `freqs` per symbol, lengths at most `maxLen`, 0 for unused.
function codeLengths(freqs, maxLen) {
  const n0 = freqs.length;
  const lengths = new Uint8Array(n0);
  const syms = [];
  for (let s = 0; s < n0; s++) if (freqs[s] > 0) syms.push(s);
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const n = syms.length;
  if (n === 0) return lengths;
  if (n === 1) { lengths[syms[0]] = 1; return lengths; }
  const L = maxLen;
  const leaves = syms.map((s) => [freqs[s], s]);
  const Q = new Array(L + 1);
  Q[1] = leaves;
  for (let k = 2; k <= L; k++) {
    const prev = Q[k - 1];
    const pkgs = [];
    for (let i = 0; i + 1 < prev.length; i += 2) pkgs.push([prev[i][0] + prev[i + 1][0], -1]);
    const merged = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < pkgs.length) {
      if (b >= pkgs.length) merged.push(leaves[a++]);
      else if (a >= leaves.length) merged.push(pkgs[b++]);
      else if (leaves[a][0] <= pkgs[b][0]) merged.push(leaves[a++]);
      else merged.push(pkgs[b++]);
    }
    Q[k] = merged;
  }
  const lens = new Uint8Array(n);
  let r = 2 * n - 2;
  for (let k = L; k >= 1; k--) {
    const q = Q[k];
    const take = Math.min(r, q.length);
    let c = 0;
    for (let i = 0; i < take; i++) if (q[i][1] >= 0) c++;
    for (let j = 0; j < c; j++) lens[j]++;
    r = 2 * (r - c);
    if (r <= 0) break;
  }
  for (let j = 0; j < n; j++) lengths[syms[j]] = lens[j];
  return lengths;
}

// Canonical Huffman codes from lengths: codes[sym] is the bit-reversed code
// value to emit LSB-first, of lengths[sym] bits.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen === 0) return codes;
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  const nextCode = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    let c = nextCode[len]++;
    let rev = 0;
    for (let b = 0; b < len; b++) { rev = (rev << 1) | (c & 1); c >>>= 1; }
    codes[i] = rev;
  }
  return codes;
}

// Bit writer (LSB-first).
class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitCnt = 0; }
  bits(value, count) {
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  huff(revCode, len) { this.bits(revCode, len); }
  finish() {
    if (this.bitCnt > 0) this.bytes.push(this.bitBuf & 0xff);
    this.bitBuf = 0; this.bitCnt = 0;
    return Uint8Array.from(this.bytes);
  }
}

function adler32(data) {
  let a = 1, b = 0;
  const MOD = 65521;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

// Match finding: two candidates per position — the longest match, and the
// best-saving match (length x literal cost minus match cost, fixed model),
// so the DP can choose between coverage and a cheap distance. Candidates
// come from the row-structure distances (1, the row stride and its
// neighbours) and a short hash chain. `stride` is the filtered row length.
// A match of OPT_GOOD_LEN or more is good enough: the chain walk stops there.
const OPT_HASH_BITS = 16;
const OPT_HASH_SIZE = 1 << OPT_HASH_BITS;
const OPT_HASH_MASK = OPT_HASH_SIZE - 1;
const OPT_MAX_DIST = 32768;
const OPT_MAX_LEN = 258;
const OPT_CHAIN = 16;
const OPT_GOOD_LEN = 32;

// Fixed-model match costs, for the best-saving match: length code + extra
// bits, and distance code + extra bits.
const FIXED_LEN_COST = new Float64Array(259);
const FIXED_DIST_COST = new Float64Array(OPT_MAX_DIST + 1);
for (let len = 3; len <= 258; len++) {
  const sym = lengthSymbol(len);
  FIXED_LEN_COST[len] = fixedLitLen(sym) + LEN_EXTRA[sym - 257];
}
for (let d = 1; d <= OPT_MAX_DIST; d++) {
  const sym = distSymbol(d);
  FIXED_DIST_COST[d] = 5 + DIST_EXTRA[sym];
}

function findMatches(data, stride) {
  const n = data.length;
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint16Array(n);
  const matchLen2 = new Uint16Array(n);
  const matchDist2 = new Uint16Array(n);
  const head = new Int32Array(OPT_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const dists = stride > 0
    ? [1, stride - 2, stride - 1, stride, stride + 1, stride + 2, 2 * stride - 1, 2 * stride, 2 * stride + 1]
    : [1];
  for (let i = 0; i < n; i++) {
    let bestLen = 0, bestDist = 0;
    let saveLen = 0, saveDist = 0, saveBest = 0;
    if (i + 3 <= n) {
      const maxLen = Math.min(OPT_MAX_LEN, n - i);
      const h = ((data[i] * 31 + data[i + 1]) * 31 + data[i + 2]) & OPT_HASH_MASK;
      // Explicit row-structure distances first.
      for (let k = 0; k < dists.length; k++) {
        const d = dists[k];
        if (d <= 0 || d > i) continue;
        const src = i - d;
        if (data[src] === data[i] && data[src + 1] === data[i + 1] && data[src + 2] === data[i + 2]) {
          let len = 3;
          while (len < maxLen && data[src + len] === data[i + len]) len++;
          if (len > bestLen) { bestLen = len; bestDist = d; }
          const s = len * 8 - (FIXED_LEN_COST[len] + FIXED_DIST_COST[d]);
          if (s > saveBest) { saveBest = s; saveLen = len; saveDist = d; }
          if (len === maxLen) break;
        }
      }
      if (bestLen < OPT_GOOD_LEN) {
        let cand = head[h];
        let chain = 0;
        while (cand !== -1 && chain < OPT_CHAIN) {
          const dist = i - cand;
          if (dist > OPT_MAX_DIST) break;
          if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
            let len = 3;
            while (len < maxLen && data[cand + len] === data[i + len]) len++;
            if (len > bestLen) { bestLen = len; bestDist = dist; }
            const s = len * 8 - (FIXED_LEN_COST[len] + FIXED_DIST_COST[dist]);
            if (s > saveBest) { saveBest = s; saveLen = len; saveDist = dist; }
            if (len === maxLen || len >= OPT_GOOD_LEN) break;
          }
          cand = prev[cand];
          chain++;
        }
      }
      prev[i] = head[h];
      head[h] = i;
    }
    matchLen[i] = bestLen;
    matchDist[i] = bestDist;
    if (saveLen > 0 && saveDist !== bestDist) {
      matchLen2[i] = saveLen;
      matchDist2[i] = saveDist;
    } else {
      matchLen2[i] = 0;
      matchDist2[i] = 0;
    }
  }
  return { matchLen, matchDist, matchLen2, matchDist2 };
}

// Cost tables for one DP iteration: litCost[256], lenCost[259] (by match
// length), distCost[32769] (by distance).
function costTables(litLens, distLens) {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLens[b];
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const sym = lengthSymbol(len);
    lenCost[len] = litLens[sym] + LEN_EXTRA[sym - 257];
  }
  const distCost = new Float64Array(OPT_MAX_DIST + 1);
  for (let d = 1; d <= OPT_MAX_DIST; d++) {
    const sym = distSymbol(d);
    distCost[d] = distLens[sym] + DIST_EXTRA[sym];
  }
  return { litCost, lenCost, distCost };
}

function fixedCostTables() {
  const litLens = new Uint8Array(288);
  for (let s = 0; s < 288; s++) litLens[s] = fixedLitLen(s);
  const distLens = new Uint8Array(32).fill(5);
  return costTables(litLens, distLens);
}

// Parse `data` under `costs` with precomputed matches: the token stream as
// parallel arrays (tokLen 0 = literal, else match length; tokDist the byte,
// or the match distance) and the symbol frequencies it used.
function parseOptimal(data, matches, costs) {
  const n = data.length;
  const { litCost, lenCost, distCost } = costs;
  const { matchLen, matchDist, matchLen2, matchDist2 } = matches;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const fromLen = new Int16Array(n + 1);
  const fromDist = new Int32Array(n + 1);
  cost[0] = 0;
  const relaxMatch = (i, ci, ml, dist) => {
    if (ml < 3) return;
    const base = ci + distCost[dist];
    for (let t = 0; t < LEN_TRIES.length; t++) {
      const L = LEN_TRIES[t];
      if (L > ml) break;
      const nc = base + lenCost[L];
      if (nc < cost[i + L]) { cost[i + L] = nc; fromLen[i + L] = L; fromDist[i + L] = dist; }
    }
    if (!IS_TRY[ml]) {
      const nc = base + lenCost[ml];
      if (nc < cost[i + ml]) { cost[i + ml] = nc; fromLen[i + ml] = ml; fromDist[i + ml] = dist; }
    }
  };
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; fromLen[i + 1] = 0; fromDist[i + 1] = data[i]; }
    relaxMatch(i, ci, matchLen[i], matchDist[i]);
    relaxMatch(i, ci, matchLen2[i], matchDist2[i]);
  }
  const tokLen = [];
  const tokDist = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  let i = n;
  while (i > 0) {
    const L = fromLen[i];
    if (L === 0) {
      const b = fromDist[i];
      tokLen.push(0); tokDist.push(b);
      litFreq[b]++;
      i--;
    } else {
      const d = fromDist[i];
      tokLen.push(L); tokDist.push(d);
      litFreq[lengthSymbol(L)]++;
      distFreq[distSymbol(d)]++;
      i -= L;
    }
  }
  tokLen.reverse();
  tokDist.reverse();
  litFreq[256]++;
  return { tokLen, tokDist, litFreq, distFreq };
}

// The 19 code-length-code lengths, in the order the dynamic header writes
// them (RFC 1951 section 3.2.7).
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode the lit/len + distance code lengths into code-length symbols
// ([symbol, extraBitsValue]).
function rleLengths(litLens, distLens) {
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 32;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLens[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLens[i]);
  const syms = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    if (v === 0) {
      let run = 1;
      while (i + run < seq.length && seq[i + run] === 0) run++;
      while (run >= 11) {
        const take = Math.min(run, 138);
        syms.push([18, take - 11]);
        i += take; run -= take;
      }
      if (run >= 3) { syms.push([17, run - 3]); i += run; }
      else { for (let k = 0; k < run; k++) syms.push([0, 0]); i += run; }
    } else {
      syms.push([v, 0]);
      i++;
      let run = 0;
      while (i + run < seq.length && seq[i + run] === v && run < 6) run++;
      if (run >= 3) { syms.push([16, run - 3]); i += run; }
    }
  }
  return { hlit, hdist, syms };
}

// A block with no matches still needs a distance code: one code of length 1.
function fixDistLens(distLens) {
  for (let s = 0; s < 32; s++) if (distLens[s] !== 0) return distLens;
  distLens[0] = 1;
  return distLens;
}

// Dynamic block body (header + tokens + end), without BFINAL/BTYPE.
function emitDynamicBody(w, tokLen, tokDist, litLens, distLens) {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  const { hlit, hdist, syms } = rleLengths(litLens, distLens);
  const clFreq = new Uint32Array(19);
  for (const [s] of syms) clFreq[s]++;
  const clLens = codeLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  w.bits(hlit - 257, 5);
  w.bits(hdist - 1, 5);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.bits(clLens[CL_ORDER[i]], 3);
  for (const [s, extra] of syms) {
    w.huff(clCodes[s], clLens[s]);
    if (s === 16) w.bits(extra, 2);
    else if (s === 17) w.bits(extra, 3);
    else if (s === 18) w.bits(extra, 7);
  }
  for (let t = 0; t < tokLen.length; t++) {
    const L = tokLen[t];
    if (L === 0) {
      const b = tokDist[t];
      w.huff(litCodes[b], litLens[b]);
    } else {
      const d = tokDist[t];
      const ls = lengthSymbol(L);
      w.huff(litCodes[ls], litLens[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le > 0) w.bits(L - LEN_BASE[ls - 257], le);
      const ds = distSymbol(d);
      w.huff(distCodes[ds], distLens[ds]);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.bits(d - DIST_BASE[ds], de);
    }
  }
  w.huff(litCodes[256], litLens[256]);
}

// One fixed-Huffman block holding `tokens` (BFINAL/BTYPE written by caller).
function emitFixedBody(w, tokLen, tokDist) {
  const litLens = new Uint8Array(288);
  for (let s = 0; s < 288; s++) litLens[s] = fixedLitLen(s);
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(new Uint8Array(32).fill(5));
  for (let t = 0; t < tokLen.length; t++) {
    const L = tokLen[t];
    if (L === 0) {
      const b = tokDist[t];
      w.huff(litCodes[b], litLens[b]);
    } else {
      const d = tokDist[t];
      const ls = lengthSymbol(L);
      w.huff(litCodes[ls], litLens[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le > 0) w.bits(L - LEN_BASE[ls - 257], le);
      const ds = distSymbol(d);
      w.huff(distCodes[ds], 5);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.bits(d - DIST_BASE[ds], de);
    }
  }
  w.huff(litCodes[256], litLens[256]);
}

// The token stream as dynamic blocks split at `blockBytes` of input.
function emitBlocks(tokLen, tokDist, blockBytes) {
  const blocks = [];
  let start = 0, input = 0;
  for (let t = 0; t < tokLen.length; t++) {
    input += tokLen[t] === 0 ? 1 : tokLen[t];
    if (input >= blockBytes && t + 1 < tokLen.length) {
      blocks.push([start, t + 1]);
      start = t + 1; input = 0;
    }
  }
  blocks.push([start, tokLen.length]);
  const w = new BitWriter();
  for (let b = 0; b < blocks.length; b++) {
    const [s, e] = blocks[b];
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(32);
    for (let t = s; t < e; t++) {
      if (tokLen[t] === 0) litFreq[tokDist[t]]++;
      else { litFreq[lengthSymbol(tokLen[t])]++; distFreq[distSymbol(tokDist[t])]++; }
    }
    litFreq[256]++;
    const litLens = codeLengths(litFreq, 15);
    const distLens = fixDistLens(codeLengths(distFreq, 15));
    w.bits(b === blocks.length - 1 ? 1 : 0, 1);
    w.bits(2, 2);
    emitDynamicBody(w, tokLen.slice(s, e), tokDist.slice(s, e), litLens, distLens);
  }
  return w.finish();
}

// The token stream's smallest deflate payload: one dynamic block, one fixed
// block, or split dynamic blocks.
function emitBest(tokLen, tokDist, blockBytes) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  let input = 0;
  for (let t = 0; t < tokLen.length; t++) {
    input += tokLen[t] === 0 ? 1 : tokLen[t];
    if (tokLen[t] === 0) litFreq[tokDist[t]]++;
    else { litFreq[lengthSymbol(tokLen[t])]++; distFreq[distSymbol(tokDist[t])]++; }
  }
  litFreq[256]++;
  const litLens = codeLengths(litFreq, 15);
  const distLens = fixDistLens(codeLengths(distFreq, 15));
  const wDyn = new BitWriter();
  wDyn.bits(1, 1); wDyn.bits(2, 2);
  emitDynamicBody(wDyn, tokLen, tokDist, litLens, distLens);
  const dyn = wDyn.finish();
  const wFix = new BitWriter();
  wFix.bits(1, 1); wFix.bits(1, 2);
  emitFixedBody(wFix, tokLen, tokDist);
  const fix = wFix.finish();
  let best = dyn.length <= fix.length ? dyn : fix;
  if (blockBytes > 0 && input > blockBytes) {
    const split = emitBlocks(tokLen, tokDist, blockBytes);
    if (split.length < best.length) best = split;
  }
  return best;
}

// The optimal deflate stream for `data`: a zlib stream, or null when the
// data is too small for the parser to pay for itself. `stride` is the
// filtered row length, for the row-structure distances.
function deflateOptimal(data, stride) {
  if (data.length < 4096) return null;
  const matches = findMatches(data, stride);
  let costs = fixedCostTables();
  let best = null;
  for (let it = 0; it < 2; it++) {
    const parsed = parseOptimal(data, matches, costs);
    const payload = emitBest(parsed.tokLen, parsed.tokDist, 65536);
    if (best === null || payload.length < best.length) best = payload;
    const litLens = codeLengths(parsed.litFreq, 15);
    const distLens = codeLengths(parsed.distFreq, 15);
    costs = costTables(litLens, distLens);
  }
  const out = new Uint8Array(2 + best.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(best, 2);
  const ad = adler32(data);
  out[2 + best.length] = (ad >>> 24) & 0xff;
  out[3 + best.length] = (ad >>> 16) & 0xff;
  out[4 + best.length] = (ad >>> 8) & 0xff;
  out[5 + best.length] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// Screening and the final deflate search.
// ---------------------------------------------------------------------------

// The bytes a form's PLTE and tRNS chunks take in its file (12 bytes of
// length, type and CRC around each chunk's data).
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The deflate settings the winner's filtered data is finally written with.
// Level 6 is the screen's own stream, kept as a floor: a higher level does
// not always write fewer bytes, so the smallest stream wins, the first on a
// tie.
const FINALS = Object.freeze([
  ['l6', { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }],
  ['l7', { level: 7, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }],
  ['l8', { level: 8, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }],
  ['l9', { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }],
  ['l9f', { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }],
  ['l9m8', { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }],
  ['l9fm8', { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }],
]);

// The PNG of an image of `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Squeeze one image: screen every form and filter choice at level 6, then
// write the best two screenings with the smallest deflate stream found — the
// best of zlib's settings, and the optimal-parsing deflate on the winner.
function squeeze(rgba, width, height) {
  const screened = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunks;
      screened.push({ form, data, bytes });
    }
  }
  screened.sort((a, b) => a.bytes - b.bytes);
  const best = { bytes: Infinity, png: null };
  // The IHDR and IEND chunks every answer carries (25 and 12 bytes).
  const overhead = 25 + 12;
  for (const cand of screened.slice(0, 2)) {
    for (const [, opts] of FINALS) {
      const stream = deflateSync(cand.data, opts);
      const bytes = stream.length + chunkBytes(cand.form) + overhead;
      if (bytes < best.bytes) {
        best.bytes = bytes;
        best.png = pngOfForm(width, height, cand.form, new Uint8Array(stream.buffer, stream.byteOffset, stream.length));
      }
    }
  }
  const winner = screened[0];
  const optimal = deflateOptimal(winner.data, width * winner.form.bpp + 1);
  if (optimal !== null) {
    const bytes = optimal.length + chunkBytes(winner.form) + overhead;
    if (bytes < best.bytes) {
      best.bytes = bytes;
      best.png = pngOfForm(width, height, winner.form, optimal);
    }
  }
  return best.png;
}

// ---------------------------------------------------------------------------
// Entry point: every /input/<id>/image.png squeezed to /output/<id>/image.png.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
