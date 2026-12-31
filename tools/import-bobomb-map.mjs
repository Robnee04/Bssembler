#!/usr/bin/env node
/* Bob-omb Battlefield map importer (Stage 2 + Stage 3 static renderer).
 *
 * Reads the SM64 decomp source for Bob-omb Battlefield area 1 plus the supplied
 * US ROM, follows the real geo -> display-list call graph, converts the mesh to
 * Bssembler's Q8.8 / Q12.4 formats, extracts + 8bpp-packs the referenced ROM
 * textures, samples the water skybox and N64 fog into a flat sky / Bssembler
 * linear fog, and emits:
 *
 *   bobomb_map.bs            Bscript loader + static overview render demo
 *   bobomb_map_spawn.bs      same renderer with the fixed spawn-view camera
 *   bobomb_map.bsrom         bank 0: texture blocks, bank 1: geometry payload
 *   bobomb_map.manifest.json deterministic audit/manifest
 *
 * No Python/make or pre-extracted PNGs are required: MIO0 decompression and
 * RGBA16/IA16 decoding happen here in Node via assets.json offsets.
 *
 * Usage:
 *   node tools/import-bobomb-map.mjs [--out dir] [--decomp dir] [--rom file]
 *                                    [--no-props] [--quiet]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { assembleBscript } from '../meshEditor/exporter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));

export const EXPECTED_ROM_SHA1 = '9bef1128717f958171a4afac3ed78ee2bb4e86ce';
export const EXPECTED_ROM_SIZE = 8 * 1024 * 1024;

export const DEFAULT_DECOMP = 'J:/thesloppening/sm64-master';
export const DEFAULT_ROM = path.join(DEFAULT_DECOMP, 'Super Mario 64 (USA).z64');
export const DEFAULT_OUT = path.join(ROOT, 'bobomb-assets');

export const RAM_ROWS = 2048;
export const RAM_BYTES = RAM_ROWS * 32; // 64 KB
export const RUNTIME_RESERVE_BYTES = 4096;
export const MAX_SLOTS = 32;
export const ROM_BANK_SIZE = 65536;

export const MAP_MODEL = 'bob_omb_battlefield_area1';
export const PROP_MODELS = ['chain_chomp_gate', 'grate_door', 'seesaw_platform'];

// Fixed static cameras used by the generated demo scripts (world units / raw).
// Overview: the historical whole-map reference camera.
// Spawn: low view from the spawn area toward the mountain, matching the
// prototype's fixed_spawn.png camera (spawn is SM64 (-6558, 0, 6464), yaw 135).
export const DEFAULT_CAMERA = Object.freeze({
  name: 'overview',
  x: 0, y: 12, z: 24,
  yaw: 128, pitch: 238, fov: 65,
});
export const SPAWN_CAMERA = Object.freeze({
  name: 'spawn',
  x: -12, y: 3.5, z: 13,
  yaw: 96, pitch: 0, fov: 65,
});

// Water skybox source layout: 8x8 grid of unique 32x32 RGBA16 tiles followed
// by an 80-entry big-endian tile offset table (duplicated first two columns).
export const SKYBOX_TILE_SIZE = 32;
export const SKYBOX_TILE_COLS = 8;
export const SKYBOX_TILE_ROWS = 8;
export const SKYBOX_UNIQUE_TILES = SKYBOX_TILE_COLS * SKYBOX_TILE_ROWS;
export const SKYBOX_TEXTURE_BYTES = SKYBOX_UNIQUE_TILES * SKYBOX_TILE_SIZE * SKYBOX_TILE_SIZE * 2;
export const SKYBOX_POINTER_ENTRIES = 80;
export const SKYBOX_POINTER_BYTES = SKYBOX_POINTER_ENTRIES * 4;
export const SKYBOX_SKY_ROWS = Object.freeze([0, 1, 2, 3]);

// ------------------------------------------------------------------ utilities

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}
function u16le(n) {
  return [n & 255, (n >> 8) & 255];
}
function align2(n) {
  return (n + 1) & ~1;
}
function align256(n) {
  return Math.ceil(n / 256) * 256;
}
function readU32BE(buf, off) {
  return buf.readUInt32BE(off);
}

export function stripComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

// Extracts all top-level brace-delimited bodies for declarations matching a
// regex whose final token is the opening brace. Returns [{ name, body }].
function extractDeclBodies(source, declRegex) {
  const out = [];
  const re = new RegExp(declRegex.source, declRegex.flags.includes('g') ? declRegex.flags : declRegex.flags + 'g');
  let match;
  while ((match = re.exec(source))) {
    const name = match[1];
    const open = source.indexOf('{', re.lastIndex - 1);
    if (open < 0) continue;
    let depth = 0;
    let end = -1;
    for (let i = open; i < source.length; i++) {
      const ch = source[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) throw new Error('Unbalanced braces for ' + name);
    out.push({ name, body: source.slice(open + 1, end) });
    re.lastIndex = end + 1;
  }
  return out;
}

function splitTopLevelArgs(argText) {
  const args = [];
  let start = 0;
  let round = 0, curly = 0, square = 0;
  for (let i = 0; i < argText.length; i++) {
    const ch = argText[i];
    if (ch === '(') round++;
    else if (ch === ')') round--;
    else if (ch === '{') curly++;
    else if (ch === '}') curly--;
    else if (ch === '[') square++;
    else if (ch === ']') square--;
    else if (ch === ',' && round === 0 && curly === 0 && square === 0) {
      args.push(argText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = argText.slice(start).trim();
  if (last) args.push(last);
  return args;
}

function num(token) {
  const t = String(token).trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
  if (/^-?0x[0-9a-f]+$/i.test(t)) return -parseInt(t.slice(1), 16);
  const v = Number(t);
  if (!Number.isFinite(v)) throw new Error('Expected number, got: ' + token);
  return v;
}

export function decodePngBytes() {
  throw new Error('PNG decoding is intentionally not used; importer decodes ROM textures directly');
}

// ------------------------------------------------------------- MIO0 and assets

export function decompressMio0(rom, base) {
  if (base < 0 || base + 16 > rom.length) throw new Error('MIO0 header out of range at ' + base);
  if (rom.toString('ascii', base, base + 4) !== 'MIO0') {
    throw new Error('Missing MIO0 magic at ROM offset ' + base);
  }
  const destSize = readU32BE(rom, base + 4);
  const compOffset = base + readU32BE(rom, base + 8);
  const uncompOffset = base + readU32BE(rom, base + 12);
  const out = Buffer.alloc(destSize);
  let outPos = 0;
  let flagPos = base + 16;
  let compPos = compOffset;
  let uncompPos = uncompOffset;
  let flags = 0;
  let bitsLeft = 0;
  while (outPos < destSize) {
    if (bitsLeft === 0) {
      if (flagPos + 4 > rom.length) throw new Error('MIO0 flags out of range at ' + flagPos);
      flags = readU32BE(rom, flagPos);
      flagPos += 4;
      bitsLeft = 32;
    }
    const literal = (flags & 0x80000000) !== 0;
    flags = (flags << 1) >>> 0;
    bitsLeft--;
    if (literal) {
      if (uncompPos >= rom.length) throw new Error('MIO0 literal past end of ROM');
      out[outPos++] = rom[uncompPos++];
    } else {
      if (compPos + 2 > rom.length) throw new Error('MIO0 backref past end of ROM');
      const b0 = rom[compPos++];
      const b1 = rom[compPos++];
      const len = (b0 >> 4) + 3;
      const dist = (((b0 & 0x0f) << 8) | b1) + 1;
      if (dist > outPos) throw new Error('MIO0 invalid backref distance ' + dist + ' at ' + outPos);
      for (let i = 0; i < len && outPos < destSize; i++) {
        out[outPos] = out[outPos - dist];
        outPos++;
      }
    }
  }
  return out;
}

function loadMio0Cache(rom) {
  const cache = new Map();
  return (base) => {
    if (!cache.has(base)) cache.set(base, decompressMio0(rom, base));
    return cache.get(base);
  };
}

export function getAssetBytes(rom, assets, assetKey, getMio0) {
  const entry = assets[assetKey];
  if (!entry) throw new Error('Asset not in assets.json: ' + assetKey);
  const [width, height, size, positions] = entry;
  const pos = positions && positions.us;
  if (!Array.isArray(pos) || pos.length === 0) throw new Error('No US ROM position for ' + assetKey);
  let raw;
  if (pos.length === 1) {
    const off = pos[0];
    raw = rom.subarray(off, off + size);
  } else {
    const mio0Base = pos[0];
    const inner = pos[pos.length - 1];
    const image = getMio0(mio0Base);
    if (inner < 0 || inner + size > image.length) throw new Error('Asset slice out of range for ' + assetKey);
    raw = image.subarray(inner, inner + size);
  }
  if (raw.length !== size) throw new Error('Short ROM read for ' + assetKey + ' (expected ' + size + ', got ' + raw.length + ')');
  return { width, height, size, raw, positions: pos };
}

export function decodeRgba16(raw, width, height) {
  const count = width * height;
  const out = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const b0 = raw[i * 2], b1 = raw[i * 2 + 1];
    const r5 = b0 >> 3;
    const g5 = ((b0 & 7) << 2) | (b1 >> 6);
    const b5 = (b1 >> 1) & 31;
    const a1 = b1 & 1;
    out[i * 4] = Math.floor((r5 * 255) / 31);
    out[i * 4 + 1] = Math.floor((g5 * 255) / 31);
    out[i * 4 + 2] = Math.floor((b5 * 255) / 31);
    out[i * 4 + 3] = a1 ? 255 : 0;
  }
  return out;
}

export function decodeIa16(raw, width, height) {
  const count = width * height;
  const out = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const intensity = raw[i * 2];
    const alpha = raw[i * 2 + 1];
    out[i * 4] = intensity;
    out[i * 4 + 1] = intensity;
    out[i * 4 + 2] = intensity;
    out[i * 4 + 3] = alpha;
  }
  return out;
}

export function decodeTexture(assetKey, assetBytes, format) {
  const { width, height, raw } = assetBytes;
  if (raw.length !== width * height * 2) {
    throw new Error('Texture byte size does not match ' + width + 'x' + height + 'x2 for ' + assetKey);
  }
  const rgba = /\.ia16\.png$/i.test(assetKey) || format === 'IA'
    ? decodeIa16(raw, width, height)
    : decodeRgba16(raw, width, height);
  return { width, height, rgba };
}

// ------------------------------------------------------- skybox + fog analysis

// Skybox assets use a different assets.json shape than textures: [size, positions]
// with no width/height. Their MIO0 image is 64 unique 32x32 RGBA16 tiles
// (8x8 atlas, top-down) followed by an 80-entry big-endian pointer table.
export function extractSkyboxImage(assets, getMio0, assetKey) {
  const entry = assets[assetKey];
  if (!entry) throw new Error('Skybox asset not in assets.json: ' + assetKey);
  const [size, positions] = entry;
  const pos = positions && positions.us;
  if (!Array.isArray(pos) || pos.length < 2) throw new Error('No US MIO0 position for skybox ' + assetKey);
  const image = getMio0(pos[0]);
  const inner = pos[pos.length - 1];
  if (inner < 0 || inner + size > image.length) throw new Error('Skybox slice out of range for ' + assetKey);
  const raw = image.subarray(inner, inner + size);
  if (raw.length < SKYBOX_TEXTURE_BYTES + SKYBOX_POINTER_BYTES) {
    throw new Error(`Short skybox image for ${assetKey}: ${raw.length} bytes`);
  }
  const width = SKYBOX_TILE_COLS * SKYBOX_TILE_SIZE;
  const height = SKYBOX_TILE_ROWS * SKYBOX_TILE_SIZE;
  const textureRaw = raw.subarray(0, SKYBOX_TEXTURE_BYTES);
  const rgba = decodeRgba16(textureRaw, width, height);

  // Flat sky fallback: mean RGB of the sky half (tile rows 0-3; rows 4-7 are
  // the below-horizon ocean in the SM64 water skybox).
  const skyHeight = SKYBOX_SKY_ROWS.length * SKYBOX_TILE_SIZE;
  let sumR = 0, sumG = 0, sumB = 0, count = 0;
  const alphaValues = new Set();
  for (let y = 0; y < skyHeight; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      sumR += rgba[i];
      sumG += rgba[i + 1];
      sumB += rgba[i + 2];
      alphaValues.add(rgba[i + 3]);
      count++;
    }
  }
  const sampledRgb = [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)];
  return {
    asset: assetKey,
    width,
    height,
    tileCols: SKYBOX_TILE_COLS,
    tileRows: SKYBOX_TILE_ROWS,
    tileSize: SKYBOX_TILE_SIZE,
    assetBytes: raw.length,
    textureBytes: SKYBOX_TEXTURE_BYTES,
    pointerTableBytes: raw.length - SKYBOX_TEXTURE_BYTES,
    skyRows: [...SKYBOX_SKY_ROWS],
    skyTexels: count,
    skyAlphaValues: [...alphaValues].sort((a, b) => a - b),
    rawTextureSha256: sha256(textureRaw),
    decodedRgbaSha256: sha256(rgba),
    sampledRgb,
    sample: 'mean RGB of tile rows 0-3 (upper/sky half of the 8x8 water skybox atlas)',
    rgba,
  };
}

// Convert SM64's gsSPFogPosition(min, max) (0..1000 normalized N64 depth range)
// and camera near/far planes into distances, then to Bssembler world/Q8.8.
// N64 fog alpha = clamp(z_ndc * fm + fo, 0, 255), with
//   fm = 128000/(max-min), fo = (500-min)*256/(max-min)
// and z_ndc = (f+n)/(f-n) - 2fn/((f-n)*d) for positive view distance d.
export function sm64FogToBssembler(near, far, camNear, camFar) {
  if (!(far > near)) throw new Error(`Invalid SM64 fog range ${near}..${far}`);
  if (!(camFar > camNear && camNear > 0)) throw new Error(`Invalid camera frustum ${camNear}..${camFar}`);
  const fm = 128000 / (far - near);
  const fo = ((500 - near) * 256) / (far - near);
  const ndcForAlpha = (alpha) => (alpha - fo) / fm;
  const distanceForNdc = (z) => {
    const denom = (camFar + camNear) - z * (camFar - camNear);
    if (denom <= 0) return camFar;
    return (2 * camFar * camNear) / denom;
  };
  const clampDistance = (d) => Math.min(camFar, Math.max(camNear, d));
  const startNdc = ndcForAlpha(0);
  const endNdc = ndcForAlpha(256);
  const startSm64 = clampDistance(distanceForNdc(startNdc));
  const endSm64 = clampDistance(distanceForNdc(endNdc));
  // Bssembler raw Q8.8 per SM64 unit = 0.5 (world = SM64 / 512, raw = world * 256).
  const startRawQ88 = Math.round(startSm64 * 0.5);
  const endRawQ88 = Math.round(endSm64 * 0.5);
  const round3 = (v) => Math.round(v * 1000) / 1000;
  return {
    sm64: {
      near,
      far,
      cameraNear: camNear,
      cameraFar: camFar,
      fm,
      fo,
      ndcStart: round3(startNdc),
      ndcEnd: round3(endNdc),
      startDistanceSm64: round3(startSm64),
      endDistanceSm64: round3(endSm64),
    },
    bssembler: {
      startRawQ88,
      endRawQ88,
      startWorld: startRawQ88 / 256,
      endWorld: endRawQ88 / 256,
      model: 'linear view-depth approximation of N64 screen-depth fog, from first fog to full fog',
    },
  };
}

// ----------------------------------------------------------- texture packing

function colorDistanceSq(a, b) {
  const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
}

function medianCutEntries(entries, maxColors) {
  // Deterministic median-cut over unique weighted RGB entries, identical in
  // spirit to meshEditor/core.js quantizeRgba but alpha-filtered and with
  // explicit packed-RGB tie-breaking.
  const makeBox = (list) => {
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0, count = 0;
    for (const e of list) {
      if (e.r < minR) minR = e.r; if (e.r > maxR) maxR = e.r;
      if (e.g < minG) minG = e.g; if (e.g > maxG) maxG = e.g;
      if (e.b < minB) minB = e.b; if (e.b > maxB) maxB = e.b;
      count += e.count;
    }
    const ranges = [maxR - minR, maxG - minG, maxB - minB];
    let axis = 0;
    if (ranges[1] > ranges[axis]) axis = 1;
    if (ranges[2] > ranges[axis]) axis = 2;
    return { list, count, axis, range: ranges[axis] };
  };
  const axes = ['r', 'g', 'b'];
  const boxes = [makeBox(entries)];
  while (boxes.length < maxColors) {
    let pick = -1, pickScore = -1;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.list.length < 2 || b.range <= 0) continue;
      const score = b.range * Math.sqrt(b.count);
      if (score > pickScore) { pickScore = score; pick = i; }
    }
    if (pick < 0) break;
    const box = boxes[pick];
    const ch = axes[box.axis];
    const sorted = box.list.slice().sort((a, b) => {
      const d = a[ch] - b[ch];
      return d !== 0 ? d : a.packed - b.packed;
    });
    const half = box.count / 2;
    let acc = 0;
    let split = 1;
    for (let i = 0; i < sorted.length - 1; i++) {
      acc += sorted[i].count;
      split = i + 1;
      if (acc >= half) break;
    }
    if (split <= 0) split = 1;
    if (split >= sorted.length) split = sorted.length - 1;
    boxes.splice(pick, 1, makeBox(sorted.slice(0, split)), makeBox(sorted.slice(split)));
  }
  const palette = [];
  for (const box of boxes) {
    let r = 0, g = 0, b = 0, n = 0;
    for (const e of box.list) {
      r += e.r * e.count;
      g += e.g * e.count;
      b += e.b * e.count;
      n += e.count;
    }
    palette.push([Math.round(r / n), Math.round(g / n), Math.round(b / n)]);
  }
  palette.sort((a, b) => ((a[0] << 16) | (a[1] << 8) | a[2]) - ((b[0] << 16) | (b[1] << 8) | b[2]));
  return palette;
}

export function packTexture8bpp(width, height, rgba, options = {}) {
  const total = width * height;
  let transparentPixels = 0;
  let semiTransparentPixels = 0;
  const opaqueColors = new Map();
  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a === 255) {
      const key = (r << 16) | (g << 8) | b;
      opaqueColors.set(key, (opaqueColors.get(key) || 0) + 1);
    } else {
      if (a === 0) transparentPixels++;
      else semiTransparentPixels++;
    }
  }
  const hasTransparent = transparentPixels > 0;
  const capacity = hasTransparent ? 255 : 256;
  const keyIndex = 255;
  const entries = [...opaqueColors.entries()].map(([packed, count]) => ({
    packed,
    r: (packed >> 16) & 255,
    g: (packed >> 8) & 255,
    b: packed & 255,
    count,
  })).sort((a, b) => a.packed - b.packed);

  let palette;
  let exact = false;
  let lookup = null;
  if (entries.length <= capacity) {
    exact = true;
    palette = entries.map((e) => [e.r, e.g, e.b]);
    lookup = new Map(entries.map((e, i) => [e.packed, i]));
  } else {
    palette = medianCutEntries(entries, capacity);
  }
  while (palette.length < 256) palette.push([0, 0, 0]);
  if (hasTransparent) palette[keyIndex] = [0, 0, 0];

  const pixels = new Uint8Array(total);
  let quantizedPixels = 0;
  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) {
      // Color-key is binary: transparent texels (including gradient IA texels)
      // use the reserved key index. Included RGBA16 textures are strictly
      // binary, so semiTransparentPixels is zero here in practice.
      pixels[i] = keyIndex;
      continue;
    }
    if (lookup) {
      pixels[i] = lookup.get((r << 16) | (g << 8) | b);
    } else {
      let best = 0, bestD = Infinity;
      for (let j = 0; j < capacity; j++) {
        const p = palette[j];
        const d = colorDistanceSq([r, g, b], p);
        if (d < bestD) { bestD = d; best = j; }
      }
      pixels[i] = best;
      quantizedPixels++;
    }
  }

  const block = AssetCore.buildTexpolyBlock({
    width, height, bpp: 8,
    pixels, palette,
    transparentIndex: hasTransparent ? keyIndex : undefined,
  });
  return {
    bytes: block.bytes,
    meta: block.meta,
    stats: {
      width,
      height,
      transparentPixels,
      semiTransparentPixels,
      opaqueColors: entries.length,
      paletteCapacity: capacity,
      exact,
      quantizedPixels: exact ? 0 : total,
      colorKey: hasTransparent ? keyIndex : null,
    },
  };
}

// ---------------------------------------------------------- decomp C parsing

const VTX_RE = /\{\{\{\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\}\s*,\s*(-?\d+)\s*,\s*\{\s*(-?\d+)\s*,\s*(-?\d+)\s*\}\s*,\s*\{\s*(0x[0-9a-fA-F]+|-?\d+)\s*,\s*(0x[0-9a-fA-F]+|-?\d+)\s*,\s*(0x[0-9a-fA-F]+|-?\d+)\s*,\s*(0x[0-9a-fA-F]+|-?\d+)\s*\}\s*\}\}/g;

export function parseVtxArray(name, body) {
  const out = [];
  VTX_RE.lastIndex = 0;
  let m;
  while ((m = VTX_RE.exec(body))) {
    out.push({
      x: Number(m[1]), y: Number(m[2]), z: Number(m[3]),
      flag: Number(m[4]),
      s: Number(m[5]), t: Number(m[6]),
      r: Number(m[7]), g: Number(m[8]), b: Number(m[9]), a: Number(m[10]),
      rgba: [Number(m[7]), Number(m[8]), Number(m[9]), Number(m[10])],
    });
  }
  const expectedBraces = (body.match(/\{\{\{/g) || []).length;
  if (out.length !== expectedBraces) {
    throw new Error('Parsed ' + out.length + ' of ' + expectedBraces + ' Vtx entries in ' + name);
  }
  return out;
}

function parseGfxCalls(body) {
  const calls = [];
  const re = /(gs[A-Za-z0-9_]+)\s*\(/g;
  let m;
  while ((m = re.exec(body))) {
    const name = m[1];
    let depth = 1;
    let i = re.lastIndex;
    for (; i < body.length && depth > 0; i++) {
      if (body[i] === '(') depth++;
      else if (body[i] === ')') depth--;
    }
    if (depth !== 0) throw new Error('Unbalanced parentheses in ' + name);
    const argText = body.slice(re.lastIndex, i - 1);
    calls.push({ name, args: splitTopLevelArgs(argText), rawArgs: argText });
    re.lastIndex = i;
  }
  return calls;
}

function parseModelSource(source) {
  const clean = stripComments(source);
  const vtx = new Map();
  for (const { name, body } of extractDeclBodies(clean, /(?:static\s+)?const\s+Vtx\s+(\w+)\[\]\s*=\s*\{/g)) {
    vtx.set(name, parseVtxArray(name, body));
  }
  const displayLists = new Map();
  for (const { name, body } of extractDeclBodies(clean, /(?:static\s+)?const\s+Gfx\s+(\w+)\[\]\s*=\s*\{/g)) {
    displayLists.set(name, parseGfxCalls(body));
  }
  return { vtx, displayLists, sourcePath: null };
}

function resolveGeometrySymbols(source, model) {
  // Some single-file models declare vertices/DLs inline; resolve all there.
  const parsed = parseModelSource(source);
  for (const [name, arr] of parsed.vtx) {
    if (model.vtx.has(name)) throw new Error('Duplicate Vtx symbol ' + name);
    model.vtx.set(name, arr);
  }
  for (const [name, calls] of parsed.displayLists) {
    if (model.displayLists.has(name)) throw new Error('Duplicate Gfx symbol ' + name);
    model.displayLists.set(name, calls);
  }
}

function parseGeoDisplayLists(source) {
  const clean = stripComments(source);
  const out = [];
  const re = /GEO_DISPLAY_LIST\s*\(\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*\)/g;
  let m;
  while ((m = re.exec(clean))) out.push({ layer: m[1], dl: m[2] });
  return out;
}

function parseTextureIncludes(source) {
  const clean = stripComments(source);
  const map = new Map();
  const re = /const\s+Texture\s+(\w+)\[\]\s*=\s*\{\s*#include\s+"([^"]+)"/g;
  let m;
  while ((m = re.exec(clean))) {
    map.set(m[1], m[2].replace(/\.inc\.c$/, '.png'));
  }
  return map;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function quantizeQ88(sm64) {
  return Math.round(sm64 / 2);
}

function layerOrder(layer) {
  if (layer === 'LAYER_OPAQUE') return 0;
  if (layer === 'LAYER_TRANSPARENT_DECAL') return 1;
  if (layer === 'LAYER_ALPHA') return 2;
  return 3;
}

// Traverses top-level display lists, collecting draw calls with state snapshots.
function collectModelDraws(modelName, model, geoEntries, options) {
  const draws = [];
  const excluded = [];
  const baseline = () => ({
    cullBack: true,
    lighting: true,
    smooth: true,
    fog: false,
    fogColor: null,
    fogNear: null,
    fogFar: null,
    texEnabled: false,
    texSymbol: null,
    texFormat: null,
    combiner: null,
    clampS: false,
    clampT: false,
    tileLine: 0,
  });
  const state = baseline();
  const vtxBuffer = new Array(32).fill(null);
  const activeStack = new Set();
  let drawCount = 0;

  function execDisplayList(dlName, layer) {
    if (activeStack.has(dlName)) throw new Error('Cycle in display-list graph at ' + dlName);
    const calls = model.displayLists.get(dlName);
    if (!calls) throw new Error('Unknown display list ' + dlName + ' in ' + modelName);
    activeStack.add(dlName);
    for (const call of calls) {
      const a = call.args;
      switch (call.name) {
        case 'gsSPEndDisplayList':
          activeStack.delete(dlName);
          return;
        case 'gsSPDisplayList': {
          const target = String(a[0] || '').replace(/^&/, '').trim();
          if (!target) throw new Error('Empty gsSPDisplayList target in ' + dlName);
          execDisplayList(target, layer);
          break;
        }
        case 'gsDPSetTextureImage': {
          if (a.length < 4) throw new Error('Malformed gsDPSetTextureImage in ' + dlName);
          const fmtText = String(a[0]);
          const symbol = String(a[3]).replace(/^&/, '').trim();
          state.texFormat = /IA/.test(fmtText) ? 'IA' : /RGBA/.test(fmtText) ? 'RGBA' : fmtText;
          state.texSymbol = symbol;
          break;
        }
        case 'gsDPSetCombineMode':
          if (a.length < 1) throw new Error('Malformed gsDPSetCombineMode in ' + dlName);
          state.combiner = String(a[0]).trim();
          break;
        case 'gsSPTexture': {
          const last = String(a[a.length - 1] || '').trim();
          if (last === 'G_ON') state.texEnabled = true;
          else if (last === 'G_OFF') state.texEnabled = false;
          break;
        }
        case 'gsSPSetGeometryMode':
        case 'gsSPClearGeometryMode': {
          const set = call.name === 'gsSPSetGeometryMode';
          const argText = call.rawArgs;
          const flagRe = /G_[A-Z0-9_]+/g;
          let fm;
          while ((fm = flagRe.exec(argText))) {
            const flag = fm[0];
            if (flag === 'G_CULL_BACK' || flag === 'G_CULL_FRONT' || flag === 'G_CULL_BOTH') {
              if (flag === 'G_CULL_FRONT') state.cullBack = false;
              else state.cullBack = set;
            } else if (flag === 'G_LIGHTING') state.lighting = set;
            else if (flag === 'G_SHADING_SMOOTH') state.smooth = set;
            else if (flag === 'G_FOG') state.fog = set;
          }
          break;
        }
        case 'gsDPSetTile': {
          // (fmt, siz, line, tmem, tile, palette, cmt, maskt, shiftt, cms, masks, shifts)
          if (a.length >= 12) {
            const tile = String(a[4]).trim();
            if (tile === 'G_TX_RENDERTILE' || tile === '0') {
              state.clampT = /G_TX_CLAMP/.test(String(a[6]));
              state.clampS = /G_TX_CLAMP/.test(String(a[9]));
              state.tileLine = num(a[2]);
            }
          }
          break;
        }
        case 'gsDPSetFogColor': {
          if (a.length >= 3) {
            state.fogColor = [num(a[0]) & 255, num(a[1]) & 255, num(a[2]) & 255];
          }
          break;
        }
        case 'gsSPFogPosition': {
          if (a.length >= 2) {
            state.fogNear = num(a[0]);
            state.fogFar = num(a[1]);
          }
          break;
        }
        case 'gsSPVertex': {
          if (a.length < 3) throw new Error('Malformed gsSPVertex in ' + dlName);
          const arrName = String(a[0]).replace(/^&/, '').trim();
          const count = num(a[1]);
          const offset = num(a[2]);
          const arr = model.vtx.get(arrName);
          if (!arr) throw new Error('Unknown Vtx array ' + arrName + ' in ' + dlName);
          if (count < 0 || offset < 0 || offset + count > 32) {
            throw new Error('gsSPVertex out of 32-entry buffer in ' + dlName + ': ' + offset + '+' + count);
          }
          if (offset + count > arr.length) {
            throw new Error('gsSPVertex reads past ' + arrName + ' in ' + dlName + ': ' + offset + '+' + count + ' > ' + arr.length);
          }
          for (let i = 0; i < count; i++) vtxBuffer[offset + i] = arr[offset + i];
          break;
        }
        case 'gsSP1Triangle':
        case 'gsSP2Triangles': {
          const triples = call.name === 'gsSP1Triangle'
            ? [[num(a[0]), num(a[1]), num(a[2])]]
            : [[num(a[0]), num(a[1]), num(a[2])], [num(a[4]), num(a[5]), num(a[6])]];
          for (const idx of triples) {
            const verts = idx.map((i) => {
              const v = vtxBuffer[i];
              if (!v) throw new Error('Triangle references unloaded vertex ' + i + ' in ' + dlName);
              return v;
            });
            const snapshot = {
              layer,
              topDL: currentTopDL,
              dl: dlName,
              cullBack: state.cullBack,
              lighting: state.lighting,
              smooth: state.smooth,
              fog: state.fog,
              texEnabled: state.texEnabled,
              texSymbol: state.texEnabled ? state.texSymbol : null,
              texFormat: state.texEnabled ? state.texFormat : null,
              combiner: state.combiner,
              clampS: state.clampS,
              clampT: state.clampT,
              fogColor: state.fogColor,
              fogNear: state.fogNear,
              fogFar: state.fogFar,
            };
            if (!snapshot.texEnabled || !snapshot.texSymbol) {
              // Untextured geometry is supported (G_CC_SHADE -> MESHDEF), but
              // the current Bob-omb map has none at draw time.
            }
            const key = materialKeyFor(snapshot);
            const draw = {
              key,
              model: modelName,
              state: snapshot,
              verts: verts.map((v) => ({
                x: v.x, y: v.y, z: v.z, s: v.s, t: v.t,
                rgba: v.rgba.slice(),
              })),
            };
            if (isExcludedDraw(snapshot)) {
              excluded.push(draw);
            } else {
              draws.push(draw);
            }
            drawCount++;
          }
          break;
        }
        case 'gsSPBranchList':
          throw new Error('gsSPBranchList is not expected in Bob-omb map sources');
        default:
          // State/display commands not relevant to geometry conversion.
          break;
      }
    }
    activeStack.delete(dlName);
  }

  let currentTopDL = null;
  for (const entry of geoEntries) {
    currentTopDL = entry.dl;
    execDisplayList(entry.dl, entry.layer);
  }
  return { draws, excluded, totalTriangles: drawCount, allDisplayLists: model.displayLists.size, allVtxArrays: model.vtx.size };
}

function materialKeyFor(s) {
  const tex = s.texEnabled && s.texSymbol ? `${s.texSymbol}:${s.texFormat}` : 'untextured';
  return [
    'layer=' + s.layer,
    'tex=' + tex,
    'cc=' + s.combiner,
    'cull=' + (s.cullBack ? 1 : 0),
    'light=' + (s.lighting ? 1 : 0),
    'fog=' + (s.fog ? 1 : 0),
    // Shading smoothness is deliberately not part of the slot key: Bssembler
    // textured meshes use flat engine lighting, so splitting on it would waste
    // slots without changing output.
  ].join('|');
}

function isExcludedDraw(s) {
  // IA16 soft-shadow (generic_0900B000) is excluded from the MVP map mesh.
  return /^generic_0900B000$/i.test(String(s.texSymbol || '')) || s.texFormat === 'IA';
}

function averageColor(verts) {
  let r = 0, g = 0, b = 0;
  for (const v of verts) {
    r += v.rgba[0]; g += v.rgba[1]; b += v.rgba[2];
  }
  return [Math.round(r / verts.length), Math.round(g / verts.length), Math.round(b / verts.length)];
}

function uvRawForCorner(v, texInfo, state) {
  // SM64 tc is s10.5 (1 texel = 32 units); Bssembler UV is Q12.4 (1 texel = 16),
  // so raw = round(tc / 2). Texture rows are top-down in both formats: no V flip.
  let u = Math.round(v.s / 2);
  let vv = Math.round(v.t / 2);
  if (state.clampS) u = clamp(u, 0, (texInfo.width - 1) * 16);
  if (state.clampT) vv = clamp(vv, 0, (texInfo.height - 1) * 16);
  return [u & 0xffff, vv & 0xffff];
}

// Builds slot geometry tables from raw draws.
function buildSlotGeometry(group, texInfo) {
  const vertexMap = new Map();
  const vertices = [];
  const triangles = [];
  const uvs = [];
  const textured = !!texInfo;
  const sourceTriangles = group.draws.length;
  const colorSource = [];
  for (const draw of group.draws) {
    const corners = draw.verts;
    const baseIdx = [];
    for (let i = 0; i < 3; i++) {
      const v = corners[i];
      const x = quantizeQ88(v.x), y = quantizeQ88(v.y), z = quantizeQ88(v.z);
      const key = x + ',' + y + ',' + z;
      let idx = vertexMap.get(key);
      if (idx === undefined) {
        idx = vertices.length;
        vertexMap.set(key, idx);
        vertices.push({ x, y, z });
      }
      baseIdx.push(idx);
    }
    const rgb = averageColor(corners);
    colorSource.push(rgb);
    // Bssembler front faces need reversed winding relative to SM64; two-sided
    // draws emit both windings so either face is visible.
    const windings = draw.state.cullBack ? [[0, 2, 1]] : [[0, 2, 1], [0, 1, 2]];
    for (const w of windings) {
      triangles.push({
        indices: [baseIdx[w[0]], baseIdx[w[1]], baseIdx[w[2]]],
        rgb: rgb.slice(),
        state: draw.state,
      });
      if (textured) {
        for (const k of w) {
          const [u, v] = uvRawForCorner(corners[k], texInfo, draw.state);
          uvs.push(u, v);
        }
      }
    }
  }
  return { vertices, triangles, uvs, sourceTriangles, textured };
}

function encodeSlotPayload(geom, layout, payload, offset) {
  const align = (n) => (n + 1) & ~1;
  let p = offset;
  layout.vertexOffset = p;
  for (const v of geom.vertices) {
    const x = v.x & 0xffff, y = v.y & 0xffff, z = v.z & 0xffff;
    payload[p++] = x & 255; payload[p++] = (x >> 8) & 255;
    payload[p++] = y & 255; payload[p++] = (y >> 8) & 255;
    payload[p++] = z & 255; payload[p++] = (z >> 8) & 255;
  }
  p = align(p);
  layout.triangleOffset = p;
  let uvIndex = 0;
  for (const t of geom.triangles) {
    for (let i = 0; i < 3; i++) {
      const idx = t.indices[i] & 0xffff;
      payload[p++] = idx & 255; payload[p++] = (idx >> 8) & 255;
    }
    payload[p++] = t.rgb[0] & 255; payload[p++] = t.rgb[1] & 255; payload[p++] = t.rgb[2] & 255;
  }
  layout.triangleBytes = p - layout.triangleOffset;
  if (geom.textured) {
    p = align(p);
    layout.uvOffset = p;
    for (let i = 0; i + 1 < geom.uvs.length; i += 2) {
      const u = geom.uvs[i] & 0xffff, v = geom.uvs[i + 1] & 0xffff;
      payload[p++] = u & 255; payload[p++] = (u >> 8) & 255;
      payload[p++] = v & 255; payload[p++] = (v >> 8) & 255;
    }
    layout.uvBytes = p - layout.uvOffset;
  } else {
    layout.uvOffset = null;
    layout.uvBytes = 0;
  }
  layout.endOffset = p;
  return p;
}

function packGeometryPayload(slotGroups, layoutList) {
  // First pass computes layout sizes.
  let total = 0;
  for (const group of slotGroups) {
    const geom = group.geometry;
    let p = total;
    p += geom.vertices.length * 6;
    p = align2(p);
    p += geom.triangles.length * 9;
    if (geom.textured) {
      p = align2(p);
      p += geom.triangles.length * 12;
    }
    total = p;
  }
  const payload = new Uint8Array(total);
  let p = 0;
  for (let i = 0; i < slotGroups.length; i++) {
    const group = slotGroups[i];
    const layout = layoutList[i];
    p = encodeSlotPayload(group.geometry, layout, payload, p);
  }
  if (p !== payload.length) throw new Error('Payload layout mismatch: ' + p + ' vs ' + payload.length);
  return payload;
}

// -------------------------------------------------------------- input loading

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

function parseAssetsJson(decompDir) {
  const file = path.join(decompDir, 'assets.json');
  return { file, assets: JSON.parse(readText(file)) };
}

function resolveTextureSymbol(symbol, format, inputs) {
  const { decompDir, assets, getMio0, rom, textureIncludes } = inputs;
  let assetKey;
  if (textureIncludes.has(symbol)) {
    assetKey = textureIncludes.get(symbol);
  } else {
    const gm = /^generic_0900([0-9A-Fa-f]{4})$/.exec(symbol);
    if (!gm) throw new Error('Unknown texture symbol ' + symbol);
    const hexPart = ('0900' + gm[1]).toUpperCase();
    const suffix = hexPart.slice(-5);
    const preferred = format === 'IA' ? 'ia16' : 'rgba16';
    const alternate = format === 'IA' ? 'rgba16' : 'ia16';
    const candidates = [
      `textures/generic/bob_textures.${suffix}.${preferred}.png`,
      `textures/generic/bob_textures.${suffix}.${alternate}.png`,
    ];
    assetKey = candidates.find((k) => Object.prototype.hasOwnProperty.call(assets, k));
    if (!assetKey) throw new Error('No generic ROM asset for texture ' + symbol + ' (' + candidates.join(' / ') + ')');
  }
  const key = symbol + '|' + assetKey;
  if (inputs.textureCache.has(key)) return inputs.textureCache.get(key);
  const bytes = getAssetBytes(rom, assets, assetKey, getMio0);
  const decoded = decodeTexture(assetKey, bytes, format);
  const info = {
    symbol,
    assetKey,
    width: decoded.width,
    height: decoded.height,
    format: /\.ia16\.png$/i.test(assetKey) ? 'IA16' : 'RGBA16',
    sourceBytes: bytes.size,
    positions: bytes.positions,
    rgba: decoded.rgba,
    rgbaSha256: sha256(decoded.rgba),
  };
  inputs.textureCache.set(key, info);
  return info;
}

function readModelFromFiles(modelName, sourceInputs, options) {
  const model = { name: modelName, vtx: new Map(), displayLists: new Map(), files: [] };
  for (const file of sourceInputs.modelFiles) {
    resolveGeometrySymbols(readText(file), model);
    model.files.push(file);
  }
  const geoEntries = parseGeoDisplayLists(readText(sourceInputs.geoFile));
  if (!geoEntries.length) throw new Error('No GEO_DISPLAY_LIST entries in ' + sourceInputs.geoFile);
  const collected = collectModelDraws(modelName, model, geoEntries, options);
  return { model, geoEntries, collected };
}

function countSourceMatches(source, regex) {
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
  let count = 0, m;
  while ((m = re.exec(source))) count++;
  return count;
}

function parseWorldMetadata(decompDir) {
  const scriptPath = path.join(decompDir, 'levels', 'bob', 'script.c');
  const macroPath = path.join(decompDir, 'levels', 'bob', 'areas', '1', 'macro.inc.c');
  const script = readText(scriptPath);
  const macro = readText(macroPath);
  const spawnMatch = /MARIO_POS\([^)]*\/\*yaw\*\/\s*(-?\d+)[^)]*\/\*pos\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/.exec(script);
  if (!spawnMatch) throw new Error('Could not parse MARIO_POS spawn from ' + scriptPath);
  const spawnPos = [Number(spawnMatch[2]), Number(spawnMatch[3]), Number(spawnMatch[4])];
  const spawnYawDeg = Number(spawnMatch[1]);

  let hiddenStar = null;
  for (const line of script.split(/\r?\n/)) {
    if (!/bhvHiddenRedCoinStar/.test(line)) continue;
    const pos = /\/\*pos\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/.exec(line);
    if (pos) {
      hiddenStar = {
        position: [Number(pos[1]), Number(pos[2]), Number(pos[3])],
        behavior: 'bhvHiddenRedCoinStar',
        act: 4,
        sourceLine: line.trim(),
      };
      break;
    }
  }
  if (!hiddenStar) throw new Error('Could not parse bhvHiddenRedCoinStar placement from ' + scriptPath);

  const macroObjects = [];
  const macroByPreset = {};
  for (const line of macro.split(/\r?\n/)) {
    if (!/^\s*MACRO_OBJECT(?:_WITH_BHV_PARAM)?\s*\(/.test(line)) continue;
    const preset = /\/\*preset\*\/\s*(\w+)/.exec(line);
    const pos = /\/\*pos\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/.exec(line);
    const yaw = /\/\*yaw\*\/\s*(-?\d+)/.exec(line);
    const item = {
      preset: preset ? preset[1] : 'unknown',
      yawDeg: yaw ? Number(yaw[1]) : 0,
      position: pos ? [Number(pos[1]), Number(pos[2]), Number(pos[3])] : null,
    };
    macroObjects.push(item);
    macroByPreset[item.preset] = (macroByPreset[item.preset] || 0) + 1;
  }
  const redCoins = macroObjects.filter((o) => o.preset === 'macro_red_coin').map((o) => o.position).filter(Boolean);

  const scriptedObjects = countSourceMatches(script, /\bOBJECT(?:_WITH_ACTS)?\s*\(/g);
  const warpNodes = countSourceMatches(script, /\bWARP_NODE\s*\(/g);

  const yawToByte = (deg) => Math.round((deg * 256) / 360) & 255;
  return {
    spawn: {
      position: spawnPos,
      yawDegrees: spawnYawDeg,
      yawByte: yawToByte(spawnYawDeg),
    },
    hiddenRedCoinStar: hiddenStar,
    macroObjects: {
      total: macroObjects.length,
      byPreset: Object.fromEntries(Object.entries(macroByPreset).sort((a, b) => a[0].localeCompare(b[0]))),
      redCoins: {
        count: redCoins.length,
        positions: redCoins,
      },
    },
    scriptedObjects: { total: scriptedObjects },
    warpNodes: { total: warpNodes },
  };
}

// ------------------------------------------------------------------ generation

function buildTextureModels(slotGroups, inputs) {
  // Resolve every texture referenced by included slots plus excluded IA16
  // material details. One packed block per asset (shared across slots).
  const textureByAsset = new Map();
  const materialTextureInfo = new Map();
  for (const group of slotGroups) {
    const rep = group.draws[0];
    if (!rep.state.texSymbol) continue;
    const info = resolveTextureSymbol(rep.state.texSymbol, rep.state.texFormat, inputs);
    materialTextureInfo.set(group.key, info);
    if (!textureByAsset.has(info.assetKey)) textureByAsset.set(info.assetKey, info);
  }
  const sortedTextures = [...textureByAsset.values()].sort((a, b) => a.assetKey.localeCompare(b.assetKey));
  const bankParts = [];
  let offset = 0;
  const textureManifest = [];
  for (const tex of sortedTextures) {
    const packed = packTexture8bpp(tex.width, tex.height, tex.rgba);
    const parsed = AssetCore.parseTexpolyBlock(packed.bytes, 0);
    if (!parsed.ok) throw new Error('Generated invalid texture block for ' + tex.assetKey + ': ' + parsed.error);
    if (offset + packed.bytes.length > ROM_BANK_SIZE) throw new Error('Texture bank exceeds 64 KB at ' + tex.assetKey);
    const block = {
      asset: tex.assetKey,
      symbols: [...slotGroups.filter((g) => materialTextureInfo.get(g.key) === tex).map((g) => g.draws[0].state.texSymbol)].filter((v, i, a) => a.indexOf(v) === i).sort(),
      format: tex.format,
      width: tex.width,
      height: tex.height,
      sourceBytes: tex.sourceBytes,
      sourcePositions: tex.positions,
      rgbaSha256: tex.rgbaSha256,
      offset,
      length: packed.bytes.length,
      headerByte0: packed.bytes[0],
      colorKey: packed.meta.transparentIndex,
      stats: packed.stats,
      blockSha256: sha256(packed.bytes),
    };
    tex.blockOffset = offset;
    tex.block = block;
    bankParts.push(packed.bytes);
    offset += packed.bytes.length;
    textureManifest.push(block);
  }
  const bank0 = new Uint8Array(offset);
  let p = 0;
  for (const part of bankParts) { bank0.set(part, p); p += part.length; }
  return { bank0, textureManifest, materialTextureInfo };
}

function makeTextureInfoForSlot(texInfo, textureManifestByAsset) {
  if (!texInfo) return null;
  return {
    ...texInfo,
    block: texInfo.block,
    manifest: textureManifestByAsset.get(texInfo.assetKey),
  };
}

function assignSlots(modelsWithDraws, inputs) {
  // Build material groups per model, sorted opaque/decal/alpha, first-seen
  // inside each layer. Excluded (IA16) draws are reported separately.
  const modelGroups = [];
  for (const item of modelsWithDraws) {
    const { name, collected } = item;
    const groups = new Map();
    for (const draw of collected.draws) {
      let g = groups.get(draw.key);
      if (!g) {
        g = {
          key: draw.key,
          model: name,
          layer: draw.state.layer,
          state: { ...draw.state },
          draws: [],
          firstIndex: groups.size,
          dlNames: new Set(),
          smoothStates: new Set(),
          clampStates: new Set(),
        };
        groups.set(draw.key, g);
      }
      g.draws.push(draw);
      g.dlNames.add(draw.state.dl);
      g.smoothStates.add(draw.state.smooth);
      g.clampStates.add(draw.state.clampS ? 'S' : '-');
      g.clampStates.add(draw.state.clampT ? 'T' : '-');
    }
    const list = [...groups.values()].sort((a, b) => {
      const lo = layerOrder(a.layer) - layerOrder(b.layer);
      return lo !== 0 ? lo : a.firstIndex - b.firstIndex;
    });
    modelGroups.push({ name, groups: list, collected });
  }
  return modelGroups;
}

function collectExcludedMaterialInfo(modelGroups, inputs) {
  const excludedMap = new Map();
  for (const m of modelGroups) {
    for (const draw of m.collected.excluded) {
      let e = excludedMap.get(draw.key);
      if (!e) {
        e = {
          key: draw.key,
          model: m.name,
          layer: draw.state.layer,
          textureSymbol: draw.state.texSymbol,
          format: draw.state.texFormat,
          combiner: draw.state.combiner,
          triangles: 0,
          displayLists: new Set(),
          reason: null,
        };
        excludedMap.set(draw.key, e);
      }
      e.triangles++;
      e.displayLists.add(draw.state.dl);
      if (!e.reason) {
        e.reason = draw.state.texFormat === 'IA'
          ? 'IA16 texture (soft shadow) excluded from MVP map mesh'
          : 'excluded by MVP material policy';
      }
    }
  }
  const out = [];
  for (const e of excludedMap.values()) {
    let texture = null;
    if (e.textureSymbol) {
      try {
        const info = resolveTextureSymbol(e.textureSymbol, e.format, inputs);
        texture = {
          asset: info.assetKey,
          width: info.width,
          height: info.height,
          format: info.format,
          sourceBytes: info.sourceBytes,
          rgbaSha256: info.rgbaSha256,
        };
      } catch (err) {
        texture = { error: String(err.message || err) };
      }
    }
    out.push({
      key: e.key,
      model: e.model,
      layer: e.layer,
      textureSymbol: e.textureSymbol,
      format: e.format,
      combiner: e.combiner,
      triangles: e.triangles,
      displayLists: [...e.displayLists].sort(),
      reason: e.reason,
      texture,
    });
  }
  out.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

function writeBsrom(banks) {
  const lines = ['BSROM 1', '; Bssembler banked ROM image (Stage 2 Bob-omb Battlefield map)'];
  const sorted = [...banks.keys()].sort((a, b) => a - b);
  for (const bank of sorted) {
    const bytes = banks.get(bank);
    if (!bytes || bytes.length === 0) continue;
    if (bank < 0 || bank > 255) throw new Error('Invalid bank ' + bank);
    if (bytes.length > ROM_BANK_SIZE) throw new Error('Bank ' + bank + ' exceeds 65536 bytes');
    // Trim trailing zero bytes, matching Bssembler exportRomText().
    let last = bytes.length - 1;
    while (last >= 0 && bytes[last] === 0) last--;
    const len = last + 1;
    lines.push(`BANK ${bank} ${len}`);
    const b64 = Buffer.from(bytes.subarray(0, len)).toString('base64');
    for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\n') + '\n';
}

function formatAddr(n) {
  return `${n & 0xffff}u16`;
}

function cameraView(cam) {
  const raw = [
    Math.round(cam.x * 256),
    Math.round(cam.y * 256),
    Math.round(cam.z * 256),
  ];
  const view = {
    name: cam.name,
    position: [cam.x, cam.y, cam.z],
    positionRawQ88: raw,
    yaw: cam.yaw,
    pitch: cam.pitch,
    fov: cam.fov,
  };
  if (cam.name === 'spawn') {
    view.note = 'fixed low spawn view matching the prototype fixed_spawn.png camera; spawn is (-6558, 0, 6464), yaw 135';
  }
  return view;
}

function buildRenderScript(manifestDraft, payloadBase, camera) {
  const lines = [];
  const cam = camera;
  lines.push('; Bob-omb Battlefield area 1 static map render (generated; do not edit by hand)');
  lines.push(`; View: ${cam.name}; flat sky + linear fog; regenerate with: node tools/import-bobomb-map.mjs`);
  lines.push(`; ROM bank 0: ${manifestDraft.bsrom.bank0Bytes} bytes of 8bpp texture blocks; bank 1: ${manifestDraft.payload.bytes} bytes of geometry`);
  lines.push('ramh16(' + RAM_ROWS + ')');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('romb(1)');
  lines.push(`ipt16(0u16, ${formatAddr(payloadBase)}, ${formatAddr(manifestDraft.payload.bytes)})`);
  for (const slot of manifestDraft.slots) {
    const s = slot;
    if (s.textured) {
      lines.push(`texmeshdef(${s.slot}, ${formatAddr(payloadBase + s.addresses.vertexOffset)}, ${formatAddr(s.vertexCount)}, ${formatAddr(payloadBase + s.addresses.triangleOffset)}, ${formatAddr(s.triangleCount)}, ${formatAddr(payloadBase + s.addresses.uvOffset)}, ${s.texture.bank}, ${formatAddr(s.texture.offset)})`);
    } else {
      lines.push(`meshdef(${s.slot}, ${formatAddr(payloadBase + s.addresses.vertexOffset)}, ${formatAddr(s.vertexCount)}, ${formatAddr(payloadBase + s.addresses.triangleOffset)}, ${formatAddr(s.triangleCount)})`);
    }
  }
  lines.push('loc:frame');
  lines.push(`rgb(${manifestDraft.skyColor[0]}, ${manifestDraft.skyColor[1]}, ${manifestDraft.skyColor[2]})`);
  const raw = cam.positionRawQ88;
  lines.push(`scene(${raw[0] & 0xffff}, ${raw[1] & 0xffff}, ${raw[2] & 0xffff}, ${cam.yaw}, ${cam.pitch}, ${cam.fov})`);
  const fog = manifestDraft.fog;
  lines.push(`fog(${fog.color[0]}, ${fog.color[1]}, ${fog.color[2]}, ${fog.bssembler.startRawQ88}, ${fog.bssembler.endRawQ88})`);
  const mapModel = manifestDraft.models.find((m) => m.name === MAP_MODEL);
  for (const slotId of mapModel.slots) {
    lines.push(`mesh(${slotId}, 0, 0, 0, 0, 0, 0, 256)`);
  }
  lines.push('mshow()');
  lines.push('syn()');
  lines.push('jmp(to:frame)');
  lines.push('ext()');
  return lines.join('\n') + '\n';
}

function buildModelSummary(modelName, slotIds, slotManifests, slotGroupsById, worldMeta, sourceInfo) {
  const slots = slotIds.map((id) => slotManifests[id]);
  const boundsRaw = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  let vertexCount = 0, triangleCount = 0, sourceTriangles = 0;
  for (const id of slotIds) {
    const group = slotGroupsById.get(id);
    const geom = group.geometry;
    vertexCount += geom.vertices.length;
    triangleCount += geom.triangles.length;
    sourceTriangles += geom.sourceTriangles;
    for (const v of geom.vertices) {
      if (v.x < boundsRaw.min[0]) boundsRaw.min[0] = v.x;
      if (v.y < boundsRaw.min[1]) boundsRaw.min[1] = v.y;
      if (v.z < boundsRaw.min[2]) boundsRaw.min[2] = v.z;
      if (v.x > boundsRaw.max[0]) boundsRaw.max[0] = v.x;
      if (v.y > boundsRaw.max[1]) boundsRaw.max[1] = v.y;
      if (v.z > boundsRaw.max[2]) boundsRaw.max[2] = v.z;
    }
  }
  const bounds = {
    rawQ88: boundsRaw,
    world: {
      min: boundsRaw.min.map((v) => v / 256),
      max: boundsRaw.max.map((v) => v / 256),
    },
    sm64: {
      min: boundsRaw.min.map((v) => v * 2),
      max: boundsRaw.max.map((v) => v * 2),
    },
  };
  return {
    name: modelName,
    source: sourceInfo,
    slots: slotIds,
    materialCount: slotIds.length,
    sourceTriangles,
    vertexCount,
    triangleCount,
    textured: slots.every((s) => s.textured),
    bounds,
  };
}

// ------------------------------------------------------------------- pipeline

export async function generateBobombMap(options = {}) {
  const decompDir = path.resolve(options.decompDir || DEFAULT_DECOMP);
  const romPath = path.resolve(options.romPath || path.join(decompDir, 'Super Mario 64 (USA).z64'));
  const outDir = path.resolve(options.outDir || DEFAULT_OUT);
  const includeProps = options.includeProps !== false;
  const log = options.quiet ? () => {} : (...args) => console.log(...args);

  const romBuf = fs.readFileSync(romPath);
  if (romBuf.length !== EXPECTED_ROM_SIZE) {
    throw new Error(`Unexpected ROM size ${romBuf.length}; expected ${EXPECTED_ROM_SIZE} bytes`);
  }
  const romSha1 = sha1(romBuf);
  if (romSha1 !== EXPECTED_ROM_SHA1) {
    throw new Error(`ROM SHA-1 ${romSha1} does not match supplied US ROM ${EXPECTED_ROM_SHA1}`);
  }
  const rom = romBuf;

  const { file: assetsFile, assets } = parseAssetsJson(decompDir);
  const getMio0 = loadMio0Cache(rom);

  const textureIncludePath = path.join(decompDir, 'levels', 'bob', 'texture.inc.c');
  const textureIncludes = parseTextureIncludes(readText(textureIncludePath));

  const inputs = {
    decompDir, rom, assets, getMio0,
    textureIncludes,
    textureCache: new Map(),
  };

  // Parse map area 1 models + geo.
  const areaDir = path.join(decompDir, 'levels', 'bob', 'areas', '1');
  const modelFiles = [1, 2, 3, 4, 5, 6].map((n) => path.join(areaDir, String(n), 'model.inc.c'));
  const geoFile = path.join(areaDir, 'geo.inc.c');
  const mapModelData = readModelFromFiles(MAP_MODEL, { modelFiles, geoFile }, options);

  const modelsWithDraws = [{ name: MAP_MODEL, collected: mapModelData.collected, sourceInfo: {
    geo: 'levels/bob/areas/1/geo.inc.c',
    models: [1, 2, 3, 4, 5, 6].map((n) => `levels/bob/areas/1/${n}/model.inc.c`),
    textureIncludes: 'levels/bob/texture.inc.c',
    geoEntries: mapModelData.geoEntries.map((e) => ({ layer: e.layer, displayList: e.dl })),
  } }];

  if (includeProps) {
    for (const prop of PROP_MODELS) {
      const dir = path.join(decompDir, 'levels', 'bob', prop);
      const files = { modelFiles: [path.join(dir, 'model.inc.c')], geoFile: path.join(dir, 'geo.inc.c') };
      const data = readModelFromFiles(prop, files, options);
      modelsWithDraws.push({
        name: prop,
        collected: data.collected,
        sourceInfo: {
          geo: `levels/bob/${prop}/geo.inc.c`,
          models: [`levels/bob/${prop}/model.inc.c`],
          geoEntries: data.geoEntries.map((e) => ({ layer: e.layer, displayList: e.dl })),
        },
      });
    }
  }

  const excludedMaterials = collectExcludedMaterialInfo(modelsWithDraws, inputs);
  const modelGroups = assignSlots(modelsWithDraws, inputs);

  // Build global slot list (map first, then props; opaque before alpha within each).
  const orderedGroups = [];
  for (const modelGroup of modelGroups) {
    for (const group of modelGroup.groups) {
      if (isExcludedDraw(group.draws[0].state)) continue;
      orderedGroups.push(group);
    }
  }
  if (orderedGroups.length > MAX_SLOTS) {
    throw new Error(`Material slot count ${orderedGroups.length} exceeds Bssembler limit ${MAX_SLOTS}`);
  }

  // Resolve textures and pack texture bank first (needed for UV clamping/dims).
  const textureResult = buildTextureModels(orderedGroups, inputs);
  const textureManifestByAsset = new Map(textureResult.textureManifest.map((t) => [t.asset, t]));

  // Build per-slot geometry.
  const slotGroupsById = new Map();
  let slotId = 0;
  for (const group of orderedGroups) {
    let texInfo = null;
    if (group.draws[0].state.texEnabled && group.draws[0].state.texSymbol) {
      const rawInfo = textureResult.materialTextureInfo.get(group.key);
      texInfo = {
        ...rawInfo,
        block: textureResult.textureManifest.find((t) => t.asset === rawInfo.assetKey),
      };
    }
    const geometry = buildSlotGeometry(group, texInfo);
    group.geometry = geometry;
    group.slot = slotId;
    group.texInfo = texInfo;
    group.meta = textureManifestByAsset.get(texInfo ? texInfo.assetKey : '');
    slotGroupsById.set(slotId, {
      id: slotId,
      group,
      geometry,
    });
    slotId++;
  }

  // Pack geometry payload and lay out slot addresses.
  const layoutList = slotGroupsById.size ? Array.from({ length: slotGroupsById.size }, () => ({})) : [];
  const payload = packGeometryPayload(orderedGroups, layoutList);

  // Build model metadata and slot manifests (addresses relative to payload).
  const slotsManifest = [];
  for (let i = 0; i < orderedGroups.length; i++) {
    const group = orderedGroups[i];
    const geom = group.geometry;
    const layout = layoutList[i];
    const texBlock = group.meta;
    const textured = geom.textured;
    const layerAlpha = group.layer === 'LAYER_ALPHA';
    const smoothValues = [...group.smoothStates];
    const slot = {
      slot: i,
      name: group.draws[0].state.texSymbol || 'untextured',
      model: group.model,
      materialKey: group.key,
      layer: group.layer,
      combiner: group.draws[0].state.combiner,
      textureEnabled: !!(group.draws[0].state.texEnabled && group.draws[0].state.texSymbol),
      textured,
      cullBack: group.draws[0].state.cullBack,
      twoSided: !group.draws[0].state.cullBack,
      lighting: group.draws[0].state.lighting,
      fog: group.draws[0].state.fog,
      shading: smoothValues.length === 1 ? (smoothValues[0] ? 'smooth' : 'flat') : 'mixed',
      clampS: group.clampStates.has('S'),
      clampT: group.clampStates.has('T'),
      sourceDisplayLists: [...group.dlNames].sort(),
      sourceTriangles: geom.sourceTriangles,
      vertexCount: geom.vertices.length,
      triangleCount: geom.triangles.length,
      triangleBytes: layout.triangleBytes,
      addresses: {
        payloadOffset: layout.vertexOffset,
        vertexOffset: layout.vertexOffset,
        triangleOffset: layout.triangleOffset,
        uvOffset: layout.uvOffset,
        endOffset: layout.endOffset,
      },
      vertexBytes: geom.vertices.length * 6,
      uvBytes: layout.uvBytes,
      payloadBytes: layout.endOffset - layout.vertexOffset,
      texture: textured ? {
        symbol: group.draws[0].state.texSymbol,
        asset: texBlock.asset,
        bank: 0,
        offset: texBlock.offset,
        length: texBlock.length,
        width: texBlock.width,
        height: texBlock.height,
        format: texBlock.format,
        colorKey: texBlock.colorKey,
        hasTransparency: texBlock.colorKey !== null,
        stats: texBlock.stats,
      } : null,
    };
    slotsManifest.push(slot);
  }

  // Model summaries in the original model order.
  const modelManifest = [];
  for (const item of modelsWithDraws) {
    const mg = modelGroups.find((m) => m.name === item.name);
    // Slot IDs for this model, in global order.
    const ids = orderedGroups
      .map((g, idx) => ({ g, idx }))
      .filter(({ g }) => g.model === item.name)
      .map(({ idx }) => idx);
    const sourceInfo = {
      ...item.sourceInfo,
      parsedDisplayLists: item.collected.allDisplayLists,
      parsedVtxArrays: item.collected.allVtxArrays,
    };
    let summary;
    if (item.name === MAP_MODEL) {
      const worldMeta = parseWorldMetadata(decompDir);
      summary = {
        ...buildModelSummary(item.name, ids, slotsManifest, slotGroupsById, worldMeta, sourceInfo),
        world: worldMeta,
      };
    } else {
      summary = buildModelSummary(item.name, ids, slotsManifest, slotGroupsById, null, sourceInfo);
    }
    modelManifest.push(summary);
  }

  // Fog/sky and fixed camera metadata.
  const allDraws = orderedGroups.flatMap((g) => g.draws);
  const fogCandidates = allDraws.filter((d) =>
    d.state.fog || d.state.fogColor || d.state.fogNear != null || d.state.fogFar != null
  );
  if (fogCandidates.length === 0) {
    throw new Error('No SM64 fog state found in any included draw (expected gsDPSetFogColor + gsSPFogPosition)');
  }
  for (const d of fogCandidates) {
    if (!Array.isArray(d.state.fogColor) || d.state.fogNear == null || d.state.fogFar == null) {
      throw new Error('Incomplete SM64 fog state in included draw: ' + JSON.stringify(d.state));
    }
  }
  const fogSignatures = new Set(fogCandidates.map((d) => JSON.stringify([d.state.fogColor, d.state.fogNear, d.state.fogFar])));
  if (fogSignatures.size > 1) {
    throw new Error('Inconsistent fog state across draws: ' + [...fogSignatures].join(' / '));
  }
  const fogDraw = fogCandidates[0];
  const fogColor = fogDraw.state.fogColor;
  const fogRange = [fogDraw.state.fogNear, fogDraw.state.fogFar];

  const geoSource = readText(geoFile);
  const frustumMatch = /GEO_CAMERA_FRUSTUM(?:_WITH_FUNC)?\s*\(\s*([^,]+),\s*([^,]+),\s*([^,]+),/.exec(geoSource);
  if (!frustumMatch) throw new Error('Could not find GEO_CAMERA_FRUSTUM in ' + geoFile);
  const frustumFov = num(frustumMatch[1]);
  const cameraNear = num(frustumMatch[2]);
  const cameraFar = num(frustumMatch[3]);
  const backgroundMatch = /GEO_BACKGROUND\s*\(\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*\)/.exec(geoSource);
  const backgroundId = backgroundMatch ? backgroundMatch[1] : null;
  const backgroundFunc = backgroundMatch ? backgroundMatch[2] : null;
  const levelYamlPath = path.join(decompDir, 'levels', 'bob', 'level.yaml');
  const levelYaml = readText(levelYamlPath);
  const skyboxBinMatch = /skybox-bin:\s*([A-Za-z0-9_-]+)/.exec(levelYaml);
  if (!skyboxBinMatch) throw new Error('Could not find skybox-bin in ' + levelYamlPath);
  const skyboxBin = skyboxBinMatch[1];
  const skyboxAsset = `textures/skyboxes/${skyboxBin}.png`;
  const skybox = extractSkyboxImage(assets, getMio0, skyboxAsset);
  const skyColor = skybox.sampledRgb;
  const skyboxManifest = { ...skybox };
  delete skyboxManifest.rgba;
  const fogConversion = sm64FogToBssembler(fogRange[0], fogRange[1], cameraNear, cameraFar);
  if (!(fogConversion.bssembler.endRawQ88 > fogConversion.bssembler.startRawQ88)) {
    throw new Error('Converted fog range is empty: ' + JSON.stringify(fogConversion));
  }
  const fogManifest = {
    near: fogRange[0],
    far: fogRange[1],
    color: fogColor,
    ...fogConversion,
    instruction: `fog(${fogColor[0]}, ${fogColor[1]}, ${fogColor[2]}, ${fogConversion.bssembler.startRawQ88}, ${fogConversion.bssembler.endRawQ88})`,
  };
  const cameraViews = {
    overview: cameraView(DEFAULT_CAMERA),
    spawn: cameraView(SPAWN_CAMERA),
  };

  // Compile both fixed-camera scripts and converge payload base so neither
  // program overlaps the payload.
  const buildDraft = (payloadBytesForDraft) => ({
    skyColor,
    fog: fogManifest,
    slots: slotsManifest,
    payload: { bytes: payloadBytesForDraft },
    bsrom: { bank0Bytes: textureResult.bank0.length },
    models: modelManifest,
  });
  let payloadBase = 2048;
  let overviewScript = '';
  let spawnScript = '';
  let overviewCompiled = null;
  let spawnCompiled = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const draft = buildDraft(payload.length);
    overviewScript = buildRenderScript(draft, payloadBase, cameraViews.overview);
    spawnScript = buildRenderScript(draft, payloadBase, cameraViews.spawn);
    overviewCompiled = await assembleBscript(overviewScript);
    spawnCompiled = await assembleBscript(spawnScript);
    const maxBytes = Math.max(overviewCompiled.bytes.length, spawnCompiled.bytes.length);
    if (maxBytes <= payloadBase - 256) break;
    payloadBase = align256(maxBytes + 256);
  }
  const maxCompiledBytes = Math.max(overviewCompiled ? overviewCompiled.bytes.length : 0, spawnCompiled ? spawnCompiled.bytes.length : 0);
  if (!overviewCompiled || !spawnCompiled || maxCompiledBytes > payloadBase - 256) {
    throw new Error('Could not place generated programs below payload base');
  }

  // Add absolute RAM addresses after payloadBase is fixed.
  for (const s of slotsManifest) {
    s.addresses.ramVertex = payloadBase + s.addresses.vertexOffset;
    s.addresses.ramTriangle = payloadBase + s.addresses.triangleOffset;
    s.addresses.ramUv = s.addresses.uvOffset == null ? null : payloadBase + s.addresses.uvOffset;
  }

  const payloadBytes = payload.length;
  if (payloadBytes > 65535) throw new Error('Geometry payload ' + payloadBytes + ' exceeds 16-bit IPT16 length');
  const requiredRamBytes = payloadBase + payloadBytes + RUNTIME_RESERVE_BYTES;
  if (requiredRamBytes > RAM_BYTES) {
    throw new Error(`RAM budget exceeded: ${requiredRamBytes} > ${RAM_BYTES} bytes`);
  }

  // Build BSROM and outputs.
  const banks = new Map();
  banks.set(0, textureResult.bank0);
  banks.set(1, payload);
  const bsromText = writeBsrom(banks);
  const bsromBytes = Buffer.from(bsromText, 'utf8');

  // Rebuild both scripts with final absolute addresses included in manifest draft.
  const finalDraft = buildDraft(payloadBytes);
  overviewScript = buildRenderScript(finalDraft, payloadBase, cameraViews.overview);
  spawnScript = buildRenderScript(finalDraft, payloadBase, cameraViews.spawn);
  overviewCompiled = await assembleBscript(overviewScript);
  spawnCompiled = await assembleBscript(spawnScript);

  const outputFiles = {
    bs: 'bobomb_map.bs',
    spawnBs: 'bobomb_map_spawn.bs',
    bsrom: 'bobomb_map.bsrom',
    manifest: 'bobomb_map.manifest.json',
  };
  const makeProgram = (file, cameraName, scriptText, compiled) => ({
    file,
    camera: cameraName,
    ramRows: RAM_ROWS,
    ramBytes: RAM_BYTES,
    payloadBase,
    compiledBytes: compiled.bytes.length,
    scriptBytes: Buffer.byteLength(scriptText, 'utf8'),
    sha256: sha256(scriptText),
    compiledSha256: sha256(compiled.bytes),
  });
  const programs = {
    overview: makeProgram(outputFiles.bs, 'overview', overviewScript, overviewCompiled),
    spawn: makeProgram(outputFiles.spawnBs, 'spawn', spawnScript, spawnCompiled),
  };

  const bound0 = assetSourceHashes(decompDir, [
    'assets.json', 'levels/bob/texture.inc.c', 'levels/bob/geo.c', 'levels/bob/leveldata.c',
    'levels/bob/level.yaml',
    'levels/bob/areas/1/geo.inc.c', 'levels/bob/script.c', 'levels/bob/areas/1/macro.inc.c',
    ...[1, 2, 3, 4, 5, 6].map((n) => `levels/bob/areas/1/${n}/model.inc.c`),
    ...(includeProps ? PROP_MODELS.flatMap((p) => [`levels/bob/${p}/geo.inc.c`, `levels/bob/${p}/model.inc.c`]) : []),
  ]);

  const manifest = {
    schema: 'bssembler-bobomb-map-manifest',
    version: 2,
    generator: 'tools/import-bobomb-map.mjs',
    source: {
      decomp: 'sm64-master (paths relative to decomp root)',
      rom: {
        file: path.basename(romPath),
        bytes: rom.length,
        sha1: romSha1,
        sha256: sha256(rom),
        expectedSha1: EXPECTED_ROM_SHA1,
        verified: true,
      },
      filesSha256: bound0,
      assetsJsonSha256: bound0['assets.json'],
    },
    coordinateSystem: {
      worldUnitsPerSm64Unit: 1 / 512,
      rawQ88PerSm64Unit: 0.5,
      yUp: true,
      xMirrored: false,
      uv: 'SM64 s/t s10.5 -> Bssembler Q12.4 (raw = round(tc / 2)); top-down rows, no V flip',
      winding: 'SM64 triangle (a,b,c) -> Bssembler front (a,c,b); two-sided emits both',
      angles: 'degrees -> byte = round(deg * 256 / 360) & 255',
    },
    skyColor,
    sky: {
      mode: 'flat-fallback',
      color: skyColor,
      backgroundId,
      backgroundFunc,
      skyboxBin,
      skybox: skyboxManifest,
      panorama: {
        rendered: false,
        reason: 'flat fallback selected: the Bssembler software renderer clears the scene to one RGB color and exposes no textured scene background',
      },
    },
    fog: fogManifest,
    cameras: cameraViews,
    camera: cameraViews.overview,
    slots: slotsManifest,
    excludedMaterials,
    models: modelManifest,
    textures: textureResult.textureManifest,
    payload: {
      bytes: payloadBytes,
      bank: 1,
      romOffset: 0,
      sha256: sha256(payload),
      layout: 'per slot: vertices (6 B each), even-aligned triangles (9 B each), even-aligned UVs (12 B/tri, textured only)',
    },
    bsrom: {
      bank0Bytes: textureResult.bank0.length,
      bank0Sha256: sha256(textureResult.bank0),
      bank1Bytes: payload.length,
      bank1Sha256: sha256(payload),
      bytes: bsromBytes.length,
      sha256: sha256(bsromBytes),
      format: 'BSROM 1',
      banks: 2,
    },
    programs,
    program: programs.overview,
    budget: {
      limitBytes: RAM_BYTES,
      programBytes: Math.max(programs.overview.compiledBytes, programs.spawn.compiledBytes),
      overviewProgramBytes: programs.overview.compiledBytes,
      spawnProgramBytes: programs.spawn.compiledBytes,
      payloadBase,
      payloadBytes,
      runtimeReserveBytes: RUNTIME_RESERVE_BYTES,
      requiredBytes: requiredRamBytes,
      headroomBytes: RAM_BYTES - requiredRamBytes,
      ramRows: RAM_ROWS,
      ok: requiredRamBytes <= RAM_BYTES,
    },
    limits: {
      maxSlots: MAX_SLOTS,
      slotCount: slotsManifest.length,
      slotHeadroom: MAX_SLOTS - slotsManifest.length,
      textureBankLimitBytes: ROM_BANK_SIZE,
      payloadBankLimitBytes: ROM_BANK_SIZE,
      slotCountOk: slotsManifest.length <= MAX_SLOTS,
      textureBankOk: textureResult.bank0.length <= ROM_BANK_SIZE,
      payloadBankOk: payload.length <= ROM_BANK_SIZE,
    },
    counts: {
      mapSlots: modelManifest.find((m) => m.name === MAP_MODEL).slots.length,
      propSlots: modelManifest.filter((m) => m.name !== MAP_MODEL).reduce((s, m) => s + m.slots.length, 0),
      includedTextures: textureResult.textureManifest.length,
      excludedMaterialSlots: excludedMaterials.length,
      sourceTriangles: modelManifest.reduce((s, m) => s + m.sourceTriangles, 0),
      outputTriangles: modelManifest.reduce((s, m) => s + m.triangleCount, 0),
      excludedTriangles: excludedMaterials.reduce((s, m) => s + m.triangles, 0),
      totalSourceTriangles: modelManifest.reduce((s, m) => s + m.sourceTriangles, 0) + excludedMaterials.reduce((s, m) => s + m.triangles, 0),
    },
    files: outputFiles,
  };

  // Write outputs.
  fs.mkdirSync(outDir, { recursive: true });
  const bsPath = path.join(outDir, outputFiles.bs);
  const spawnBsPath = path.join(outDir, outputFiles.spawnBs);
  const bsromPath = path.join(outDir, outputFiles.bsrom);
  const manifestPath = path.join(outDir, outputFiles.manifest);
  fs.writeFileSync(bsromPath, bsromText, 'utf8');
  fs.writeFileSync(bsPath, overviewScript, 'utf8');
  fs.writeFileSync(spawnBsPath, spawnScript, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  log('Bob-omb Battlefield map importer');
  log(`  ROM: ${romPath} (${rom.length} bytes, sha1 ${romSha1})`);
  log(`  slots: ${slotsManifest.length}/${MAX_SLOTS} (map ${manifest.counts.mapSlots}, props ${manifest.counts.propSlots}), excluded: ${excludedMaterials.length}`);
  log(`  triangles: ${manifest.counts.sourceTriangles} source -> ${manifest.counts.outputTriangles} output`);
  log(`  textures: ${textureResult.textureManifest.length} blocks, bank 0 ${textureResult.bank0.length} bytes`);
  log(`  sky: flat rgb(${skyColor.join(', ')}) sampled from ${skyboxAsset} rows 0-3; fog: ${fogManifest.instruction}`);
  log(`  payload: ${payloadBytes} bytes (bank 1), sha256 ${manifest.payload.sha256.slice(0, 16)}...`);
  log(`  programs: overview ${programs.overview.compiledBytes} bytes, spawn ${programs.spawn.compiledBytes} bytes, payload base ${payloadBase}, required RAM ${requiredRamBytes}/${RAM_BYTES} (headroom ${RAM_BYTES - requiredRamBytes})`);
  log(`  output: ${outDir}`);

  return {
    manifest,
    script: overviewScript,
    spawnScript,
    bsromText,
    payload,
    textureBank: textureResult.bank0,
    outDir,
    paths: { bs: bsPath, spawnBs: spawnBsPath, bsrom: bsromPath, manifest: manifestPath },
  };
}

function assetSourceHashes(decompDir, relativePaths) {
  const out = {};
  for (const rel of relativePaths) {
    const p = path.join(decompDir, rel);
    if (!fs.existsSync(p)) continue;
    out[rel] = sha256(fs.readFileSync(p));
  }
  return out;
}

// ------------------------------------------------------------------------ CLI

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') opts.outDir = argv[++i];
    else if (arg === '--decomp') opts.decompDir = argv[++i];
    else if (arg === '--rom') opts.romPath = argv[++i];
    else if (arg === '--no-props') opts.includeProps = false;
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage: node tools/import-bobomb-map.mjs [options]

Options:
  --out <dir>      output directory (default: ${DEFAULT_OUT})
  --decomp <dir>   SM64 decomp root (default: ${DEFAULT_DECOMP})
  --rom <file>     supplied US ROM (default: <decomp>/Super Mario 64 (USA).z64)
  --no-props       skip chain_chomp_gate/grate_door/seesaw_platform prop models
  --quiet          print less
`);
    } else {
      await generateBobombMap(opts);
    }
  } catch (err) {
    console.error('import-bobomb-map failed: ' + (err && err.message ? err.message : err));
    if (process.env.DEBUG) console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}
