#!/usr/bin/env node
/* Stage 3 pre-work: live TEXPOLY render benchmark for the Punch-Out port.
 *
 * Generates deterministic probe assets under punchout-assets/bench/:
 *   bench.bsrom               BSROM 1: bank 0 = 256x256 4bpp BG block (16 color,
 *                             4 sub-palette groups, 16 black rows),
 *                             bank 1 = 128x128 4bpp sprite atlas (16 cells of
 *                             32x32, index 0 color-key transparent).
 *   probe_<tier>.bs           Bscript probes: FPS16(60)+SYN loop, animated
 *                             bouncing sprite quads, optional per-sprite calls.
 *   bench_manifest.json       Palette, block geometry, expected pixel probes.
 *
 * Then, unless --assets-only, launches the shared isolated live browser
 * harness (tools/lib/live-harness.mjs), loads the ROM, compiles/runs each probe
 * at canvas scales 1/2/4, waits for >=300 logic frames, samples #screen-fps,
 * checks logical-canvas pixels, and writes results.json + a summary table.
 *
 * Never modifies engine/compiler source. Node built-ins only.
 *
 * Usage:
 *   node tools/punchout/render-bench.mjs [--out punchout-assets/bench]
 *     [--url http://127.0.0.1:8000/index.html] [--scales 1,2,4]
 *     [--tiers all|id,id] [--sample-ms 4500] [--min-frames 300]
 *     [--tier-timeout 30000] [--assets-only] [--json]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openLiveHarness, findBrowserExecutable, sleep } from '../lib/live-harness.mjs';
import { NES_PALETTE_RGB } from './palette.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------------------
// Palette and texture blocks
// ---------------------------------------------------------------------------
const BG_PALETTE_NES = [
  0x0f, 0x26, 0x16, 0x07, // 0 black, 1-3 ring/sub-palette A
  0x02, 0x12, 0x22, 0x00, // 4-6 crowd/sub-palette B, 7 wall dark
  0x10, 0x30, 0x0a, 0x2a, // 8-9 wall light, 10-11 accent/HUD green
  0x27, 0x19, 0x37, 0x05, // 12 gold, 13 dark green, 14 skin, 15 purple
];
const SPR_PALETTE_NES = [
  null, // 0 = transparent color key (magenta placeholder)
  0x26, 0x37, 0x07, 0x27, 0x29, 0x0a, 0x21, 0x12,
  0x36, 0x16, 0x30, 0x25, 0x2c, 0x24, 0x00,
];
const SPR_KEY_INDEX = 0;
const SPR_KEY_RGB = [255, 0, 255];

const BG_W = 256, BG_H = 256;
const ATLAS_W = 128, ATLAS_H = 128;
const CELL = 32;

function rgbTriples(nesIndices) {
  return nesIndices.map((n) => (n === null ? SPR_KEY_RGB.slice() : NES_PALETTE_RGB[n].slice()));
}

const bgPalette = rgbTriples(BG_PALETTE_NES);
const sprPalette = rgbTriples(SPR_PALETTE_NES);

function makeBlock(width, height, bpp, palette, keyIndex, sampleFn) {
  const colors = 1 << bpp;
  const logW = Math.log2(width), logH = Math.log2(height);
  if (!Number.isInteger(logW) || !Number.isInteger(logH)) throw new Error('non power of two texture');
  const paletteOffset = 8;
  const dataOffset = paletteOffset + colors * 3;
  const rowBytes = (width * bpp + 7) >> 3;
  const dataBytes = rowBytes * height;
  const total = dataOffset + dataBytes;
  const bytes = new Uint8Array(total);
  bytes[0] = (bpp === 1 ? 0 : bpp === 2 ? 1 : bpp === 4 ? 2 : 3) | (keyIndex !== null ? 0x80 : 0);
  bytes[1] = logW;
  bytes[2] = logH;
  bytes[3] = keyIndex === null ? 0 : keyIndex;
  bytes[4] = paletteOffset & 255; bytes[5] = (paletteOffset >> 8) & 255;
  bytes[6] = dataOffset & 255; bytes[7] = (dataOffset >> 8) & 255;
  for (let i = 0; i < colors; i++) {
    const rgb = palette[i] || [0, 0, 0];
    bytes[paletteOffset + i * 3] = rgb[0];
    bytes[paletteOffset + i * 3 + 1] = rgb[1];
    bytes[paletteOffset + i * 3 + 2] = rgb[2];
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = sampleFn(x, y) & (colors - 1);
      const row = dataOffset + y * rowBytes;
      if (bpp === 4) {
        const packed = x >> 1;
        if ((x & 1) === 0) bytes[row + packed] = (bytes[row + packed] & 0x0f) | (idx << 4);
        else bytes[row + packed] = (bytes[row + packed] & 0xf0) | idx;
      } else if (bpp === 2) {
        const packed = x >> 2;
        const shift = 6 - ((x & 3) << 1);
        bytes[row + packed] = (bytes[row + packed] & ~(3 << shift)) | ((idx & 3) << shift);
      } else if (bpp === 1) {
        if (idx & 1) bytes[row + (x >> 3)] |= 0x80 >> (x & 7);
      } else {
        bytes[row + x] = idx;
      }
    }
  }
  return bytes;
}

// Punch-Out-like arena stand-in: crowd (top), wall/banners (middle), ring
// floor (lower), black NES bottom-16-row letterbox.
function bgPixelIndex(x, y) {
  if (y >= 240) return 0;
  if (y < 44) {
    // Crowd stand: sub-palette B (4-6) + a few darker holes.
    const band = ((x >> 3) + (y >> 3)) & 3;
    if (band === 0) return 4;
    if (band === 1) return 5;
    if (band === 2) return 6;
    return ((x ^ y) & 7) === 0 ? 4 : 5;
  }
  if (y < 118) {
    // Arena back wall with banners: sub-palette C-ish (7-9) + accents.
    if (y >= 52 && y < 86 && x >= 24 && x < 96) {
      return ((x >> 2) + (y >> 2)) & 1 ? 12 : 13;
    }
    if (y >= 52 && y < 86 && x >= 160 && x < 232) {
      return ((x >> 2) + (y >> 2)) & 1 ? 10 : 11;
    }
    const stripe = ((x >> 4) + (y >> 4)) & 1;
    if (y < 50) return stripe ? 7 : 8;
    if (y >= 108) return 7;
    return stripe ? 8 : 9;
  }
  // Ring floor with perspective-ish stripes: sub-palette A (1-3) + extras.
  const rowBand = (y - 118) / 122;
  const stripeW = 12 + Math.floor(rowBand * 22);
  const stripe = Math.floor(x / stripeW) & 1;
  if (y > 130 && y < 220) {
    const cx = x - 128, cy = y - 175;
    if ((cx * cx) / (70 * 70) + (cy * cy) / (40 * 40) < 1) {
      const ring = (Math.floor(x / 8) + Math.floor(y / 8)) & 1;
      return ring ? 12 : 2;
    }
  }
  if (stripe) return 1;
  return y > 205 ? 2 : 3;
}

function atlasPixelIndex(x, y) {
  const cell = ((y / CELL) | 0) * 4 + ((x / CELL) | 0);
  const lx = x % CELL, ly = y % CELL;
  if (cell === 0) {
    // Deterministic pixel-probe cell: solid 16x16 square, keyed elsewhere.
    if (lx >= 8 && lx < 24 && ly >= 8 && ly < 24) return 12;
    return 0;
  }
  // Stylized boxer/pose silhouette, asymmetric for flip testing.
  const dead = 0;
  // Head (circle) around (15,10).
  const hx = lx - 15, hy = ly - 10;
  if (hx * hx + hy * hy <= 36) {
    if (hy >= -1 && hy <= 1 && (hx === -3 || hx === 2)) return 1; // eyes
    return 2;
  }
  // Torso.
  if (lx >= 9 && lx <= 22 && ly >= 16 && ly <= 29) return 3 + (cell % 4);
  // Leading glove on the right: asymmetry makes horizontal flips visible.
  const gx = lx - 25, gy = ly - 19;
  if (gx * gx + gy * gy <= 16) return 10 + (cell % 3);
  // Trailing boot/glove on the left.
  if (lx >= 3 && lx <= 8 && ly >= 22 && ly <= 27) return 7 + (cell % 2);
  return dead;
}

const bgBlock = makeBlock(BG_W, BG_H, 4, bgPalette, null, bgPixelIndex);
const atlasBlock = makeBlock(ATLAS_W, ATLAS_H, 4, sprPalette, SPR_KEY_INDEX, atlasPixelIndex);
if (bgBlock.length !== 32824) throw new Error('BG block size mismatch: ' + bgBlock.length);
if (atlasBlock.length !== 8248) throw new Error('Atlas block size mismatch: ' + atlasBlock.length);

function expectedBgRgb(x, y) {
  return bgPalette[bgPixelIndex(x, y)];
}
function expectedProbeCenterRgb() {
  return sprPalette[atlasPixelIndex(16, 16)];
}

// ---------------------------------------------------------------------------
// BSROM 1 writer
// ---------------------------------------------------------------------------
function base64Wrap(bytes) {
  const b64 = Buffer.from(bytes).toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines;
}
function makeBsrom(banks) {
  const lines = ['BSROM 1', '; Bssembler banked ROM image (256 banks x 64 KB)'];
  for (const [bank, bytes] of Object.entries(banks)) {
    let last = bytes.length - 1;
    while (last >= 0 && bytes[last] === 0) last--;
    if (last < 0) continue;
    const len = last + 1;
    lines.push(`BANK ${bank} ${len}`);
    lines.push(...base64Wrap(bytes.subarray(0, len)));
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Bscript probe generator
// ---------------------------------------------------------------------------
const MIN_FRAMES_MARKERS = 60; // OUT marker every 60 SYN frames

function buildProbeSource(tier) {
  const N = tier.sprites;
  const includeProbe = N > 0;
  const perSprite = tier.mode === 'perse';
  const lines = [];
  const out = (s) => lines.push(s);
  const lbl = (name) => out(`loc:${name}`);

  out(`; Punch-Out Stage 3 render probe: ${tier.id}`);
  out(`; animated sprites=${N}, mode=${tier.mode}, probe quad=${includeProbe ? 1 : 0}`);
  out('; Generated deterministically by tools/punchout/render-bench.mjs');
  out('');
  // Variables / constants first (each var declaration is an initial SET/SET16).
  out('var K4:u16 = 4u16');
  out('var K8:u16 = 8u16');
  out('var K512:u16 = 512u16');
  out('var VBASE:u16 = 4096u16');
  out('var STATE:u16 = 10240u16');
  out('var BGVERT:u16 = 11840u16');
  if (includeProbe) out(`var PROBEV:u16 = ${4096 + N * 48}u16`);
  out('var TEX0:u16 = 0u16');
  out('var vp:u16 = 0u16');
  out('var sp:u16 = 0u16');
  out('var bgp:u16 = 0u16');
  out('var vstart:u16 = 0u16');
  out('var tmp16:u16 = 0u16');
  out('var u0:u16 = 0u16');
  out('var u1:u16 = 0u16');
  out('var v0:u16 = 0u16');
  out('var v1:u16 = 0u16');
  out('var uA:u16 = 0u16');
  out('var uB:u16 = 0u16');
  out('var vA:u16 = 0u16');
  out('var vB:u16 = 0u16');
  out('var tick = 0');
  out('var lowb = 0');
  out('var highb = 0');
  out('var tmp8 = 0');
  out('var i = 0');
  out('var col = 0');
  out('var row = 0');
  if (N > 0) {
    out('var x = 0');
    out('var y = 0');
    out('var dx = 0');
    out('var dy = 0');
    out('var xr = 0');
    out('var yr = 0');
    out('var xlo = 0');
    out('var xhi = 0');
    out('var xrlo = 0');
    out('var xrhi = 0');
    out('var ylo = 0');
    out('var yhi = 0');
    out('var yrlo = 0');
    out('var yrhi = 0');
    out('var tbit = 0');
  }
  out('');
  out('oclk(1)');
  out('fps16(60)');
  out('ramh16(384)');
  out('');

  // Helper: write u16 little-endian (source pair) at [ptr], advancing ptr.
  const emitWrite16 = (src, ptr) => {
    out(`cpy(${src}, lowb)`);
    out(`cpy16(${src}, tmp16)`);
    out('bsr16(tmp16, K8)');
    out('cpy(tmp16, highb)');
    out(`put16(lowb, ${ptr})`);
    out(`inc16(${ptr})`);
    out(`put16(highb, ${ptr})`);
    out(`inc16(${ptr})`);
  };
  // Emit literal bytes sequentially through a pointer.
  const emitBytes = (ptr, bytes) => {
    for (const b of bytes) {
      out(`put16(${b}, ${ptr})`);
      out(`inc16(${ptr})`);
    }
  };

  // Background quad vertices: full 256x256, x/y 0..255.992 (Q7), UV 0..256 texels.
  const bgVerts = [
    [0, 0, 0, 0],             // v0 x0 y0 u0 v0
    [32767, 0, 4096, 0],      // v1
    [32767, 32767, 4096, 4096], // v2
    [0, 0, 0, 0],             // v0
    [32767, 32767, 4096, 4096], // v2
    [0, 32767, 0, 4096],      // v3
  ];
  const u16Bytes = (v) => [v & 255, (v >> 8) & 255];
  out('; --- static background quad vertices at BGVERT ---');
  out('cpy16(BGVERT, bgp)');
  const bgBytes = [];
  for (const [vx, vy, vu, vv] of bgVerts) {
    bgBytes.push(...u16Bytes(vx), ...u16Bytes(vy), ...u16Bytes(vu), ...u16Bytes(vv));
  }
  emitBytes('bgp', bgBytes);
  out('');

  if (N > 0) {
    // Probe quad at fixed screen rect (200,8)-(232,40), cell 0 of atlas.
    out('; --- static pixel-probe quad at PROBEV (cell 0, screen 200,8..232,40) ---');
    out('cpy16(PROBEV, vp)');
    const pv = [
      [200 * 128, 8 * 128, 0, 0],
      [232 * 128, 8 * 128, 512, 0],
      [232 * 128, 40 * 128, 512, 512],
      [200 * 128, 8 * 128, 0, 0],
      [232 * 128, 40 * 128, 512, 512],
      [200 * 128, 40 * 128, 0, 512],
    ];
    const pBytes = [];
    for (const [vx, vy, vu, vv] of pv) {
      pBytes.push(...u16Bytes(vx), ...u16Bytes(vy), ...u16Bytes(vu), ...u16Bytes(vv));
    }
    emitBytes('vp', pBytes);
    out('');

    // UV init for N animated quads: 16 atlas cells (4x4), 32px each,
    // flipped when col>=2 / row>=2.
    out('; --- initialize static UVs for animated sprite vertex records ---');
    out('cpy16(VBASE, vp)');
    out('i = 0');
    out('col = 0');
    out('row = 0');
    lbl('uvloop');
    out('clr16(tmp16)');
    out('cpy(col, tmp16)');
    out('mlt16(tmp16, K512, u0)');
    out('add16(u0, K512, u1)');
    out('clr16(tmp16)');
    out('cpy(row, tmp16)');
    out('mlt16(tmp16, K512, v0)');
    out('add16(v0, K512, v1)');
    out('lth(col, 2, to:uv_nofx)');
    out('cpy16(u1, uA)');
    out('cpy16(u0, uB)');
    out('jmp(to:uv_xdone)');
    lbl('uv_nofx');
    out('cpy16(u0, uA)');
    out('cpy16(u1, uB)');
    lbl('uv_xdone');
    out('lth(row, 2, to:uv_nofy)');
    out('cpy16(v1, vA)');
    out('cpy16(v0, vB)');
    out('jmp(to:uv_ydone)');
    lbl('uv_nofy');
    out('cpy16(v0, vA)');
    out('cpy16(v1, vB)');
    lbl('uv_ydone');
    // record order: v0(A,A) v1(B,A) v2(B,B) v0(A,A) v2(B,B) v3(A,B)
    const uvSeq = [['uA', 'vA'], ['uB', 'vA'], ['uB', 'vB'], ['uA', 'vA'], ['uB', 'vB'], ['uA', 'vB']];
    for (const [uu, vv] of uvSeq) {
      out('add16(vp, K4, vp)');
      emitWrite16(uu, 'vp');
      emitWrite16(vv, 'vp');
    }
    out('inc(col)');
    out('lth(col, 4, to:uv_colok)');
    out('col = 0');
    out('inc(row)');
    out('lth(row, 4, to:uv_colok)');
    out('row = 0');
    lbl('uv_colok');
    out('inc(i)');
    out(`lth(i, ${N}, to:uvloop)`);
    out('');

    // Sprite motion state: 4 bytes per sprite {x, y, dx, dy} in screen pixels.
    out('; --- initialize animated sprite state at STATE (x, y, dx, dy bytes) ---');
    out('cpy16(STATE, sp)');
    out('i = 0');
    lbl('stloop');
    out('mlt(i, 23, tmp8)');
    out('mod(tmp8, 153, tmp8)');
    out('add(tmp8, 8, x)');
    out('mlt(i, 37, tmp8)');
    out('mod(tmp8, 145, tmp8)');
    out('add(tmp8, 48, y)');
    out('and(i, 1, tmp8)');
    out('eql(tmp8, 0, to:st_dy_neg)');
    out('dx = 1');
    out('jmp(to:st_dy_ok)');
    lbl('st_dy_neg');
    out('dx = 255');
    lbl('st_dy_ok');
    out('and(i, 2, tmp8)');
    out('eql(tmp8, 0, to:st_dy2_neg)');
    out('dy = 1');
    out('jmp(to:st_dy2_ok)');
    lbl('st_dy2_neg');
    out('dy = 255');
    lbl('st_dy2_ok');
    out('put16(x, sp)');
    out('inc16(sp)');
    out('put16(y, sp)');
    out('inc16(sp)');
    out('put16(dx, sp)');
    out('inc16(sp)');
    out('put16(dy, sp)');
    out('inc16(sp)');
    out('inc(i)');
    out(`lth(i, ${N}, to:stloop)`);
    out('');
  }

  // Main loop
  out('; --- main 60 Hz frame loop ---');
  lbl('frame');
  out('inc(tick)');
  out(`lth(tick, ${MIN_FRAMES_MARKERS}, to:no_marker)`);
  out('tick = 0');
  out('out(1)');
  lbl('no_marker');
  out('romb(0)');
  out('texpoly(2, BGVERT, TEX0, 0)');

  if (N > 0) {
    out('romb(1)');
    out('cpy16(VBASE, vp)');
    out('cpy16(STATE, sp)');
    out('i = 0');
    lbl('sloop');
    out('ret16(sp, x)');
    out('inc16(sp)');
    out('ret16(sp, y)');
    out('inc16(sp)');
    out('ret16(sp, dx)');
    out('inc16(sp)');
    out('ret16(sp, dy)');
    out('inc16(sp)');
    out('sub16(sp, K4, sp)');
    // Update x with bounce in [8, 160].
    out('add(x, dx, x)');
    out('lth(x, 8, to:x_low)');
    out('gth(x, 160, to:x_high)');
    out('jmp(to:x_ok)');
    lbl('x_low');
    out('x = 8');
    out('dx = 1');
    out('jmp(to:x_ok)');
    lbl('x_high');
    out('x = 160');
    out('dx = 255');
    lbl('x_ok');
    // Update y with bounce in [48, 192].
    out('add(y, dy, y)');
    out('lth(y, 48, to:y_low)');
    out('gth(y, 192, to:y_high)');
    out('jmp(to:y_ok)');
    lbl('y_low');
    out('y = 48');
    out('dy = 1');
    out('jmp(to:y_ok)');
    lbl('y_high');
    out('y = 192');
    out('dy = 255');
    lbl('y_ok');
    // Write state back and advance sp to next record.
    out('put16(x, sp)');
    out('inc16(sp)');
    out('put16(y, sp)');
    out('inc16(sp)');
    out('put16(dx, sp)');
    out('inc16(sp)');
    out('put16(dy, sp)');
    out('inc16(sp)');
    // Pixel -> Q7 little-endian byte pairs.
    out('add(x, 32, xr)');
    out('add(y, 32, yr)');
    for (const [src, lo, hi] of [['x', 'xlo', 'xhi'], ['xr', 'xrlo', 'xrhi'], ['y', 'ylo', 'yhi'], ['yr', 'yrlo', 'yrhi']]) {
      out(`bsr(${src}, ${hi})`);
      out(`and(${src}, 1, tbit)`);
      out(`mlt(tbit, 128, ${lo})`);
    }
    if (perSprite) out('cpy16(vp, vstart)');
    // 6 vertex records: x/y bytes then skip static UV bytes (4).
    const recSeq = [
      ['xlo', 'xhi', 'ylo', 'yhi'],
      ['xrlo', 'xrhi', 'ylo', 'yhi'],
      ['xrlo', 'xrhi', 'yrlo', 'yrhi'],
      ['xlo', 'xhi', 'ylo', 'yhi'],
      ['xrlo', 'xrhi', 'yrlo', 'yrhi'],
      ['xlo', 'xhi', 'yrlo', 'yrhi'],
    ];
    for (const [a, b, c, d] of recSeq) {
      for (const byteVar of [a, b, c, d]) {
        out(`put16(${byteVar}, vp)`);
        out('inc16(vp)');
      }
      out('add16(vp, K4, vp)');
    }
    if (perSprite) out('texpoly(2, vstart, TEX0, 0)');
    out('inc(i)');
    out(`lth(i, ${N}, to:sloop)`);
    if (!perSprite) {
      const triCount = 2 * (N + (includeProbe ? 1 : 0));
      if (triCount > 255) throw new Error('triCount exceeds TEXPOLY limit: ' + triCount);
      out(`texpoly(${triCount}, VBASE, TEX0, 0)`);
    } else if (includeProbe) {
      out('texpoly(2, PROBEV, TEX0, 0)');
    }
  }
  out('syn()');
  out('jmp(to:frame)');
  out('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------
const TIER_DEFS = [
  { id: 'bg_only', label: 'BG only (2 tris, 1 call)', sprites: 0, mode: 'none' },
  { id: 'bg_s20_batch', label: 'BG + 20 sprites batched', sprites: 20, mode: 'batch' },
  { id: 'bg_s48_batch', label: 'BG + 48 sprites batched', sprites: 48, mode: 'batch' },
  { id: 'bg_s64_batch', label: 'BG + 64 sprites batched', sprites: 64, mode: 'batch' },
  { id: 'bg_s48_persprite', label: 'BG + 48 sprites per-sprite calls', sprites: 48, mode: 'perse' },
  { id: 'bg_s64_persprite', label: 'BG + 64 sprites per-sprite calls', sprites: 64, mode: 'perse' },
  { id: 'bg_s126_batch', label: 'BG + 126 sprites batched (252-tri call)', sprites: 126, mode: 'batch' },
];

function tierCounts(tier) {
  const probeQuads = tier.sprites > 0 ? 1 : 0;
  const quads = tier.sprites + probeQuads;
  const triangles = 2 + quads * 2;
  let texpolyCalls;
  if (tier.sprites === 0) texpolyCalls = 1;
  else if (tier.mode === 'perse') texpolyCalls = 1 + tier.sprites + probeQuads;
  else texpolyCalls = 2;
  return { quads, triangles, texpolyCalls };
}

// ---------------------------------------------------------------------------
// Asset generation
// ---------------------------------------------------------------------------
function generateAssets(outDir, selectedTiers) {
  fs.mkdirSync(outDir, { recursive: true });
  const bsromText = makeBsrom({ 0: bgBlock, 1: atlasBlock });
  fs.writeFileSync(path.join(outDir, 'bench.bsrom'), bsromText, 'utf8');

  const sources = {};
  for (const tier of TIER_DEFS) {
    const src = buildProbeSource(tier);
    const file = `probe_${tier.id}.bs`;
    fs.writeFileSync(path.join(outDir, file), src, 'utf8');
    sources[tier.id] = { file, bytes: Buffer.byteLength(src, 'utf8'), sha256: sha256(src) };
  }

  const manifest = {
    schema: 'punchout-render-bench-assets',
    version: 1,
    generator: 'tools/punchout/render-bench.mjs',
    bsrom: {
      file: 'bench.bsrom',
      sha256: sha256(bsromText),
      banks: {
        0: { role: 'background 256x256 4bpp, 16 colors, no key', offset: 0, bytes: bgBlock.length },
        1: { role: 'sprite atlas 128x128 4bpp, 16 cells 32x32, key index 0', offset: 0, bytes: atlasBlock.length },
      },
    },
    background: {
      width: BG_W, height: BG_H, bpp: 4, palette: bgPalette,
      nesIndices: BG_PALETTE_NES,
      subPaletteGroups: { backdrop: [0], A: [1, 2, 3], B: [4, 5, 6], C: [7, 8, 9], D: [10, 11, 12], extras: [13, 14, 15] },
      blackRows: [240, 255],
    },
    atlas: {
      width: ATLAS_W, height: ATLAS_H, bpp: 4, cell: CELL, cells: 16,
      keyIndex: SPR_KEY_INDEX, keyRgb: SPR_KEY_RGB, palette: sprPalette, nesIndices: SPR_PALETTE_NES,
    },
    pixelProbe: {
      rect: [200, 8, 232, 40],
      cell: 0,
      centerPixel: [216, 24],
      centerRgb: expectedProbeCenterRgb(),
      keyCornerPixel: [202, 10],
      keyCornerBgRgb: expectedBgRgb(202, 10),
      backgroundSamples: [[4, 4], [250, 4], [4, 236], [250, 236]].map(([x, y]) => ({ x, y, rgb: expectedBgRgb(x, y) })),
    },
    tiers: selectedTiers.map((tier) => ({
      id: tier.id, label: tier.label, sprites: tier.sprites, mode: tier.mode,
      ...tierCounts(tier), source: sources[tier.id],
    })),
  };
  fs.writeFileSync(path.join(outDir, 'bench_manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { manifest, sources };
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// ---------------------------------------------------------------------------
// Live harness measurement
// ---------------------------------------------------------------------------
async function setCanvasScale(harness, target) {
  const result = await harness.evaluate((t) => {
    const out = () => ({
      text: document.getElementById('scale-value') ? document.getElementById('scale-value').textContent : '',
      canvasW: document.getElementById('screen').width,
      canvasH: document.getElementById('screen').height,
      popupHidden: document.getElementById('popup').classList.contains('hidden'),
    });
    let cur = parseInt(document.getElementById('scale-value').textContent, 10);
    if (!Number.isFinite(cur)) cur = document.getElementById('screen').width / 256;
    let guard = 0;
    while (cur !== t && guard < 20) {
      const btn = document.getElementById(cur < t ? 'scale-up' : 'scale-down');
      if (!btn || btn.disabled) break;
      btn.click();
      cur = parseInt(document.getElementById('scale-value').textContent, 10);
      guard++;
    }
    return out();
  }, target);
  if (result.canvasW !== target * 256 || result.canvasH !== target * 256) {
    throw new Error(`scale ${target} not applied: ${JSON.stringify(result)}`);
  }
  return result;
}

function decodeLogicalBase64(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== 256 * 256 * 4) throw new Error('unexpected logical buffer length ' + buf.length);
  return buf;
}

function pixelAt(buf, x, y) {
  const i = (y * 256 + x) * 4;
  return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]];
}

function analyzePixels(buf, includeProbe) {
  const rgbEq = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  const checks = [];
  // Bottom 16 rows must be pure black.
  let stripBad = 0;
  for (let y = 240; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const p = pixelAt(buf, x, y);
      if (p[0] !== 0 || p[1] !== 0 || p[2] !== 0) stripBad++;
    }
  }
  checks.push({ name: 'rows 240..255 all black', ok: stripBad === 0, detail: { badPixels: stripBad } });
  // Background samples outside animated sprite region [8..192]x[48..224] and probe rect.
  for (const [x, y] of [[4, 4], [250, 4], [4, 236], [250, 236]]) {
    const p = pixelAt(buf, x, y);
    const exp = expectedBgRgb(x, y);
    checks.push({ name: `bg pixel (${x},${y})`, ok: rgbEq(p, exp), detail: { got: p.slice(0, 3), expected: exp } });
  }
  if (includeProbe) {
    const center = pixelAt(buf, 216, 24);
    const expCenter = expectedProbeCenterRgb();
    checks.push({ name: 'probe opaque center (216,24)', ok: rgbEq(center, expCenter), detail: { got: center.slice(0, 3), expected: expCenter } });
    const keyPix = pixelAt(buf, 202, 10);
    const expKeyBg = expectedBgRgb(202, 10);
    checks.push({ name: 'probe color-key corner shows background (202,10)', ok: rgbEq(keyPix, expKeyBg), detail: { got: keyPix.slice(0, 3), expected: expKeyBg } });
  }
  // General canvas stats.
  const colors = new Set();
  let lit = 0;
  for (let i = 0; i < buf.length; i += 4) {
    const r = buf[i], g = buf[i + 1], b = buf[i + 2];
    if (r || g || b) lit++;
    colors.add((r << 16) | (g << 8) | b);
  }
  const total = 256 * 256;
  const stats = { litFraction: +(lit / total).toFixed(4), uniqueColors: colors.size };
  checks.push({ name: 'canvas has substantial non-black pixels', ok: lit / total > 0.5, detail: stats });
  checks.push({ name: 'canvas has >= 8 distinct colors', ok: colors.size >= 8, detail: stats });
  return { checks, stats, hash: sha256(buf) };
}

async function measureTier(harness, tier, scale, opts) {
  const counts = tierCounts(tier);
  await setCanvasScale(harness, scale);
  const src = fs.readFileSync(path.join(opts.out, `probe_${tier.id}.bs`), 'utf8');
  const run = await harness.runSource(src, { readLog: true, waitFps: false, settleMs: 0 });
  if (run.compileError) throw new Error(`${tier.id}: compile error: ${run.compileError}`);
  const binaryInfo = await harness.evaluate(() => {
    const b = document.getElementById('binary-code').value.replace(/\n/g, '');
    return { binaryBytes: b.length / 8, asmBytes: document.getElementById('bssembly-code').value.length };
  });
  if (binaryInfo.binaryBytes * 8 >= 4096 * 8) {
    throw new Error(`${tier.id}: binary (${binaryInfo.binaryBytes} B) does not fit below VBASE 4096`);
  }

  const targetMarkers = Math.ceil(opts.minFrames / MIN_FRAMES_MARKERS);
  const waitStart = Date.now();
  let markers = 0;
  while (Date.now() - waitStart < opts.tierTimeoutMs) {
    const log = await harness.readLog();
    markers = log.length;
    if (markers >= targetMarkers) break;
    await sleep(250);
  }
  const warmupMs = Date.now() - waitStart;
  const reachedMinFrames = markers >= targetMarkers;

  // CDP Performance metrics give page script/task CPU time per sampled window
  // so 60 Hz target pacing can be distinguished from actual frame headroom.
  let perf0 = null;
  try {
    await harness.cdp.send('Performance.enable', {}, harness.sessionId);
    perf0 = await harness.cdp.send('Performance.getMetrics', {}, harness.sessionId);
  } catch (_) { perf0 = null; }

  const samples = [];
  const sampleStart = Date.now();
  while (Date.now() - sampleStart < opts.sampleMs) {
    const st = await harness.readState();
    samples.push({ tMs: Date.now() - sampleStart, fps: Number(st.fps), cmd: st.cmd, run: st.run });
    await sleep(500);
  }
  const sampleWallMs = Date.now() - sampleStart;
  let perf1 = null;
  try {
    if (perf0) perf1 = await harness.cdp.send('Performance.getMetrics', {}, harness.sessionId);
  } catch (_) { perf1 = null; }
  const perfMap = (res) => {
    const map = {};
    if (res && Array.isArray(res.metrics)) for (const m of res.metrics) map[m.name] = m.value;
    return map;
  };
  const p0 = perfMap(perf0), p1 = perfMap(perf1);
  const perf = { available: !!(perf0 && perf1), sampleWallMs };
  if (perf.available && p0.ScriptDuration !== undefined && p1.ScriptDuration !== undefined) {
    const scriptMs = (p1.ScriptDuration - p0.ScriptDuration) * 1000;
    const taskMs = (p1.TaskDuration - p0.TaskDuration) * 1000;
    const layoutMs = (p1.LayoutDuration - p0.LayoutDuration) * 1000;
    perf.scriptMs = +scriptMs.toFixed(2);
    perf.taskMs = +taskMs.toFixed(2);
    perf.layoutMs = +layoutMs.toFixed(2);
    perf.taskFraction = +(taskMs / sampleWallMs).toFixed(3);
    const avgFps = samples.map((s) => s.fps).filter((n) => n > 0);
    const estFrames = avgFps.length ? (avgFps.reduce((a, b) => a + b, 0) / avgFps.length) * (sampleWallMs / 1000) : 0;
    if (estFrames > 0) {
      perf.estFrames = Math.round(estFrames);
      perf.scriptMsPerFrame = +(scriptMs / estFrames).toFixed(3);
      perf.taskMsPerFrame = +(taskMs / estFrames).toFixed(3);
    }
  }
  const endLog = await harness.readLog();
  const state = await harness.readState();
  const dec = await harness.evaluate(() => {
    const cv = document.getElementById('screen');
    return {
      canvasW: cv.width, canvasH: cv.height,
      scaleText: document.getElementById('scale-value').textContent,
      userAgent: navigator.userAgent,
      binaryBits: document.getElementById('binary-code').value.replace(/\n/g, '').length,
    };
  });
  const logicalB64 = await harness.readLogicalBase64();
  const logical = decodeLogicalBase64(logicalB64);
  const pixel = analyzePixels(logical, tier.sprites > 0);
  staticCheck(harness, 'logical canvas size', dec.canvasW === 256 * scale && dec.canvasH === 256 * scale);

  const fpsVals = samples.map((s) => s.fps).filter((n) => Number.isFinite(n) && n > 0);
  const fpsAvg = fpsVals.length ? +(fpsVals.reduce((a, b) => a + b, 0) / fpsVals.length).toFixed(2) : null;
  const fpsMin = fpsVals.length ? Math.min(...fpsVals) : null;
  const fpsMax = fpsVals.length ? Math.max(...fpsVals) : null;
  const framesCompleted = endLog.length * MIN_FRAMES_MARKERS;
  const pixelPass = pixel.checks.every((c) => c.ok);
  return {
    tier: tier.id,
    label: tier.label,
    sprites: tier.sprites,
    quads: counts.quads,
    triangles: counts.triangles,
    texpolyCalls: counts.texpolyCalls,
    scale,
    binaryBytes: binaryInfo.binaryBytes,
    warmupMs,
    reachedMinFrames,
    markers: endLog.length,
    framesCompleted,
    sampleWindowMs: sampleWallMs,
    fps: {
      avg: fpsAvg, min: fpsMin, max: fpsMax, last: Number(state.fps),
      samples: samples.map((s) => ({ tMs: s.tMs, fps: s.fps })),
    },
    perf,
    state: { run: state.run, cmd: state.cmd, ram: state.ram, bank: state.bank, fpsText: state.fps, err: state.err },
    canvas: dec,
    pixel: { hash: pixel.hash, stats: pixel.stats, checks: pixel.checks, ok: pixelPass },
    ok: reachedMinFrames && state.run === 'RUNNING' && state.cmd === 'JMP' && pixelPass,
    notes: reachedMinFrames ? '' : `did not reach ${opts.minFrames} frames within ${opts.tierTimeoutMs} ms`,
  };
}

function staticCheck(harness, name, ok) {
  if (!ok) throw new Error('check failed: ' + name);
}

function parseArgs(argv) {
  const opts = {
    out: path.join(ROOT, 'punchout-assets', 'bench'),
    url: 'http://127.0.0.1:8000/index.html',
    scales: [1, 2, 4],
    tiers: 'all',
    sampleMs: 4500,
    minFrames: 300,
    tierTimeoutMs: 30000,
    assetsOnly: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--url') opts.url = argv[++i];
    else if (a === '--scales') opts.scales = argv[++i].split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 8);
    else if (a === '--tiers') opts.tiers = argv[++i];
    else if (a === '--sample-ms') opts.sampleMs = Number(argv[++i]);
    else if (a === '--min-frames') opts.minFrames = Number(argv[++i]);
    else if (a === '--tier-timeout') opts.tierTimeoutMs = Number(argv[++i]);
    else if (a === '--assets-only') opts.assetsOnly = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + a);
  }
  return opts;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
  if (opts.help) {
    console.log('Usage: node tools/punchout/render-bench.mjs [--out dir] [--url url] [--scales 1,2,4] [--tiers all|id,id] [--sample-ms ms] [--min-frames n] [--tier-timeout ms] [--assets-only] [--json]');
    return;
  }
  if (!opts.scales.length) throw new Error('no valid scales');

  let tiers = TIER_DEFS;
  if (opts.tiers !== 'all') {
    const ids = new Set(opts.tiers.split(',').map((s) => s.trim()).filter(Boolean));
    tiers = TIER_DEFS.filter((t) => ids.has(t.id));
    if (!tiers.length) throw new Error('no matching tiers: ' + opts.tiers);
  }

  const { manifest } = generateAssets(opts.out, tiers);
  console.log(`assets generated under ${path.relative(ROOT, opts.out)} (bsrom ${manifest.bsrom.banks[0].bytes} B BG + ${manifest.bsrom.banks[1].bytes} B atlas)`);
  if (opts.assetsOnly) {
    console.log(`probe sources: ${tiers.map((t) => t.id).join(', ')}`);
    return;
  }

  const results = {
    schema: 'punchout-render-bench-results',
    version: 1,
    generator: 'tools/punchout/render-bench.mjs',
    startedAt: new Date().toISOString(),
    status: 'running',
    environment: {
      node: process.version,
      platform: process.platform,
      url: opts.url,
      browser: findBrowserExecutable() || null,
      options: { scales: opts.scales, tiers: tiers.map((t) => t.id), sampleMs: opts.sampleMs, minFrames: opts.minFrames, tierTimeoutMs: opts.tierTimeoutMs },
    },
    assets: manifest.bsrom,
    results: [],
    reproduction: [
      `Serve the repo root at ${opts.url} using the existing local server (do not stop/restart it).`,
      'node tools/punchout/render-bench.mjs',
      'node tools/punchout/render-bench.mjs --assets-only',
    ],
  };

  let harness = null;
  let exitCode = 0;
  try {
    if (!results.environment.browser) {
      throw new Error('No local Chrome/Chromium/Edge executable found for live harness');
    }
    harness = await openLiveHarness({ url: opts.url });
    await harness.backupStorage();
    await harness.loadRom(path.join(opts.out, 'bench.bsrom'));
    await harness.ensurePopup();
    for (const scale of opts.scales) {
      for (const tier of tiers) {
        process.stdout.write(`running ${tier.id} @scale ${scale} ... `);
        const res = await measureTier(harness, tier, scale, opts);
        results.results.push(res);
        console.log(`fps=${res.fps.avg} (min ${res.fps.min}) frames=${res.framesCompleted} pixel=${res.pixel.ok ? 'ok' : 'FAIL'}`);
      }
    }
    await harness.evaluate(() => document.getElementById('emulate-stop') && document.getElementById('emulate-stop').click());
    results.status = results.results.every((r) => r.ok) ? 'ok' : 'failed-checks';
    if (results.status !== 'ok') exitCode = 1;
  } catch (err) {
    results.status = 'blocked';
    results.error = String(err && err.message ? err.message : err);
    results.blocker = {
      message: results.error,
      reproduction: [
        'Ensure the repo is served at http://127.0.0.1:8000/index.html (existing local server; do not kill it).',
        'Install/allow local Chrome/Chromium/Edge (or set BSSEMBLER_LIVE_BROWSER to its path).',
        'node tools/punchout/render-bench.mjs',
      ],
    };
    console.error('\nBLOCKED/FAILED: ' + results.error);
    exitCode = 2;
  } finally {
    if (harness) {
      try { await harness.restoreStorage(); } catch (_) { /* ignore */ }
      try { await harness.close(); } catch (_) { /* ignore */ }
    }
  }
  results.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(opts.out, 'results.json'), JSON.stringify(results, null, 2) + '\n', 'utf8');

  console.log('\nTier                    Sprites Quads Tris Calls Scale   FPS(avg)  Min  ms/frame  Frames  Pixels  Status');
  console.log('----------------------  ------- ----- ---- ----- -----  --------  ---  --------  ------  ------  ------');
  for (const r of results.results) {
    const ms = r.perf && r.perf.taskMsPerFrame !== undefined ? r.perf.taskMsPerFrame : '-';
    console.log(
      `${r.tier.padEnd(22)}  ${String(r.sprites).padStart(7)} ${String(r.quads).padStart(5)} ${String(r.triangles).padStart(4)} ${String(r.texpolyCalls).padStart(5)} ${String(r.scale).padStart(5)}  ${String(r.fps.avg ?? '-').padStart(8)} ${String(r.fps.min ?? '-').padStart(4)}  ${String(ms).padStart(8)}  ${String(r.framesCompleted).padStart(6)}  ${(r.pixel.ok ? 'ok' : 'FAIL').padStart(6)}  ${r.ok ? 'ok' : 'FAIL'}`
    );
  }
  console.log(`\nresults: ${path.relative(ROOT, path.join(opts.out, 'results.json'))} (status ${results.status})`);
  if (opts.json) console.log(JSON.stringify(results, null, 2));
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
