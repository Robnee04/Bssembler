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
import {
  buildPlayProgram,
  PLAYER_SLOT,
  PLAYER_MESH_BYTES,
  PLAY_PHYSICS_DEFAULTS,
} from './bombomb-play-program.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));
const Collision = require(path.join(ROOT, 'src', 'engine', 'collision.js'));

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

// Stage 4 collision package constants.
export const COLLISION_MAGIC = 'BCOL';
export const COLLISION_VERSION = 1;
export const COLLISION_TRAILER = 'BEND';
export const COLLISION_HEADER_BYTES = 8;
export const COLLISION_DIR_ENTRY_BYTES = 16;
export const COLLISION_VERTEX_BYTES = 6;
export const COLLISION_TRIANGLE_BYTES = 8;
export const COLLISION_QUANTIZATION = 'raw Q8.8 = round(sm64 / 2); 256 = 1 world unit';
export const COLLISION_FLAGS = Object.freeze({
  SLIPPERY: 0x01,
  VERY_SLIPPERY: 0x02,
  NOT_SLIPPERY: 0x04,
  HANGABLE: 0x08,
  NO_CAM_COLLISION: 0x10,
  BOSS_FIGHT_CAMERA: 0x20,
  CAMERA_ROTATE_LEFT: 0x40,
  CLOSE_CAMERA: 0x80,
});
export const COLLISION_GRID = Object.freeze({
  cells: 16,
  cellSizeSm64: 1024,
  boundarySm64: 8192,
  cellBufferSm64: 50,
  queryBufferSm64: 78,
});

// Stage 5 spawn table package constants. The original 8-byte record sketch
// in the Stage 0 notes was arithmetically impossible (four metadata bytes plus
// three i16 Q8.8 coordinates = 10 bytes); the frozen Stage 5 record is 10 B.
export const SPAWN_MAGIC = 'BSPN';
export const SPAWN_VERSION = 1;
export const SPAWN_TRAILER = 'BEND';
export const SPAWN_HEADER_BYTES = 8;
export const SPAWN_RECORD_BYTES = 10;
export const SPAWN_RECORD_FIELDS = Object.freeze([
  'type', 'yaw', 'act', 'param', 'x', 'y', 'z',
]);

// Stable object type IDs (Stage 0 table plus appended IDs 28-32 for source
// placements the draft table omitted; existing IDs are unchanged).
export const OBJECT_TYPES = Object.freeze([
  Object.freeze({ id: 0, key: 'NONE', description: 'none' }),
  Object.freeze({ id: 1, key: 'SPAWN', description: 'derived player spawn (MARIO_POS / warp node 0A)' }),
  Object.freeze({ id: 2, key: 'WARP_NODE', description: 'scripted warp object (spin/fading warp)' }),
  Object.freeze({ id: 3, key: 'RED_COIN', description: 'red coin' }),
  Object.freeze({ id: 4, key: 'HIDDEN_RED_COIN_STAR', description: 'hidden red-coin star spawn' }),
  Object.freeze({ id: 5, key: 'YELLOW_COIN', description: 'yellow coin / coin formation' }),
  Object.freeze({ id: 6, key: 'BOBOMB', description: 'bob-omb' }),
  Object.freeze({ id: 7, key: 'GOOMBA', description: 'goomba / goomba triplet spawner' }),
  Object.freeze({ id: 8, key: 'SIGNPOST', description: 'wooden signpost' }),
  Object.freeze({ id: 9, key: 'TREE', description: 'tree (map/special)' }),
  Object.freeze({ id: 10, key: 'CANNON_CLOSED', description: 'closed cannon' }),
  Object.freeze({ id: 11, key: 'CANNON_OPEN', description: 'open/water-bomb cannon' }),
  Object.freeze({ id: 12, key: 'BREAKABLE_BOX', description: 'breakable box' }),
  Object.freeze({ id: 13, key: 'ONE_UP_HEART', description: '1-up or recovery heart' }),
  Object.freeze({ id: 14, key: 'METAL_BALL', description: 'metal ball / bowling ball spawner' }),
  Object.freeze({ id: 15, key: 'CHAIN_CHOMP_GATE', description: 'chain chomp gate' }),
  Object.freeze({ id: 16, key: 'SEESAW', description: 'seesaw platform' }),
  Object.freeze({ id: 17, key: 'GRATE', description: 'openable grate' }),
  Object.freeze({ id: 18, key: 'CHECKERBOARD_ELEVATOR', description: 'checkerboard elevator' }),
  Object.freeze({ id: 19, key: 'PURPLE_SWITCH', description: 'purple floor switch' }),
  Object.freeze({ id: 20, key: 'BOBOMB_BUDDY', description: 'bob-omb buddy' }),
  Object.freeze({ id: 21, key: 'STAR', description: 'star (other acts)' }),
  Object.freeze({ id: 22, key: 'KING_BOBOMB', description: 'King Bob-omb' }),
  Object.freeze({ id: 23, key: 'KOOPA', description: 'koopa' }),
  Object.freeze({ id: 24, key: 'BUBBLE_TREE', description: 'bubble tree (special object)' }),
  Object.freeze({ id: 25, key: 'WATER_BOMB_SPAWNER', description: 'water bomb spawner' }),
  Object.freeze({ id: 26, key: 'HIDDEN_1UP', description: 'hidden 1-up / trigger' }),
  Object.freeze({ id: 27, key: 'WING_CAP_BOX', description: 'wing cap exclamation box' }),
  Object.freeze({ id: 28, key: 'WOODEN_POST', description: 'wooden post' }),
  Object.freeze({ id: 29, key: 'HIDDEN_STAR_TRIGGER', description: 'hidden star trigger' }),
  Object.freeze({ id: 30, key: 'CHAIN_CHOMP', description: 'chain chomp' }),
  Object.freeze({ id: 31, key: 'EXCLAMATION_BOX', description: 'non-wing-cap exclamation box' }),
  Object.freeze({ id: 32, key: 'KOOPA_RACE_ENDPOINT', description: 'koopa race endpoint' }),
]);
export const OBJECT_TYPE_BY_ID = Object.freeze(Object.fromEntries(OBJECT_TYPES.map((t) => [t.id, t])));
export const OBJECT_TYPE_BY_KEY = Object.freeze(Object.fromEntries(OBJECT_TYPES.map((t) => [t.key, t])));

// Marker view adds fov 85 to the historical overview camera so that the spawn
// point at SM64 (-6558, 0, 6464) and the red coins/star all project on-screen.
export const MARKER_CAMERA = Object.freeze({
  name: 'markers',
  x: 0, y: 12, z: 24,
  yaw: 128, pitch: 238, fov: 85,
});

// Stage 6 first playable vertical slice. The play program needs its own RAM
// layout because its code is larger than the static/probe programs; legacy
// Stage 3-5 outputs keep the frozen base addresses above.
export const PLAY_BUMP_BYTES = 256;
export const PLAY_COLLISION_DATASET_IDS = Object.freeze([0]);
export const PLAY_CONTROLS = Object.freeze({
  forward: 87,
  back: 83,
  strafeLeft: 65,
  strafeRight: 68,
  orbitLeft: 37,
  orbitRight: 39,
  jump: 32,
  respawn: 82,
  telemetry: 80,
});
export const PLAY_TELEMETRY_FIELDS = Object.freeze([
  'xRaw', 'yRaw', 'zRaw', 'camYaw', 'onGround', 'vyRaw', 'respawns', 'groundHRaw',
]);
export const PLAYER_PLACEHOLDER_MESH = Object.freeze({
  kind: 'billboard-quad',
  slot: PLAYER_SLOT,
  bytes: PLAYER_MESH_BYTES,
  widthRaw: 48,
  heightRaw: 80,
  color: [230, 48, 48],
  verticesRaw: Object.freeze([
    Object.freeze([-24, 0, 8]),
    Object.freeze([24, 0, 8]),
    Object.freeze([24, 80, 8]),
    Object.freeze([-24, 80, 8]),
  ]),
  triangles: Object.freeze([
    Object.freeze([0, 1, 2]),
    Object.freeze([0, 2, 3]),
  ]),
});

// Fixed deterministic collision query probe cases (raw Q8.8 inputs).
export const COLLISION_PROBE_CASES = Object.freeze([
  Object.freeze({ name: 'spawn', kind: 'floor', datasetId: 0, inputs: Object.freeze({ x: -3279, y: 0, z: 3232 }) }),
  Object.freeze({ name: 'mountain', kind: 'floor', datasetId: 0, inputs: Object.freeze({ x: 818, y: 2150, z: -2783 }) }),
  Object.freeze({ name: 'fortress', kind: 'floor', datasetId: 0, inputs: Object.freeze({ x: -1200, y: 750, z: -2500 }) }),
  Object.freeze({ name: 'seesaw', kind: 'floor', datasetId: 4, inputs: Object.freeze({ x: -1151, y: 500, z: 512 }) }),
  Object.freeze({ name: 'bridge', kind: 'floor', datasetId: 4, inputs: Object.freeze({ x: -904, y: 500, z: 759 }) }),
  Object.freeze({ name: 'ceiling', kind: 'ceil', datasetId: 0, inputs: Object.freeze({ x: -1377, y: 0, z: -2041 }) }),
  Object.freeze({ name: 'wall_fortress', kind: 'wall', datasetId: 0, inputs: Object.freeze({ x: -1125, y: 550, z: -2425, offsetY: 15, radius: 40 }) }),
  Object.freeze({ name: 'wall_seesaw', kind: 'wall', datasetId: 4, inputs: Object.freeze({ x: -1063, y: 365, z: 424, offsetY: 15, radius: 40 }) }),
  Object.freeze({ name: 'wall_miss', kind: 'wall', datasetId: 0, inputs: Object.freeze({ x: -3279, y: 0, z: 3232, offsetY: 15, radius: 40 }) }),
]);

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

// ---------------------------------------------------------- Stage 5 world data

function stripCommentsKeepSpace(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

function parseDefineMacros(source, target) {
  const clean = stripCommentsKeepSpace(source);
  const re = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(\(([^)]*)\))?[ \t]+(.+)$/gm;
  let m;
  while ((m = re.exec(clean))) {
    const name = m[1];
    const paramsText = m[3];
    const body = m[4].trim().replace(/\\\s*$/, '').trim();
    if (!body) continue;
    if (paramsText != null) {
      const params = paramsText.split(',').map((p) => p.trim()).filter(Boolean);
      target.funcs[name] = { params, body };
    } else {
      target.objects[name] = body;
    }
  }
  return target;
}

function parseEnumConstants(source, enumName) {
  const clean = stripCommentsKeepSpace(source);
  const re = new RegExp(`enum\\s+${enumName}\\s*\\{([\\s\\S]*?)\\}`);
  const m = re.exec(clean);
  if (!m) throw new Error(`Could not find enum ${enumName}`);
  const entries = [];
  const seen = {};
  let value = 0;
  for (const raw of m[1].split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    let name, expr;
    if (eq >= 0) {
      name = entry.slice(0, eq).trim();
      expr = entry.slice(eq + 1).trim();
    } else {
      name = entry;
      expr = null;
    }
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`Malformed ${enumName} entry: ${entry}`);
    if (expr !== null) {
      const parsed = evalCInteger(expandIntegerExpression(expr, { objects: seen, funcs: {} }, {}, `${enumName}.${name}`));
      value = parsed;
    }
    entries.push({ name, value });
    seen[name] = String(value);
    value++;
  }
  return entries;
}

function tokenizeCInteger(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i;
      if (/^0[xX]/.test(expr.slice(i))) {
        j = i + 2;
        while (j < expr.length && /[0-9a-fA-F]/.test(expr[j])) j++;
      } else {
        while (j < expr.length && /[0-9]/.test(expr[j])) j++;
      }
      if (j < expr.length && /[uUlL]/.test(expr[j])) {
        while (j < expr.length && /[uUlL]/.test(expr[j])) j++;
      }
      const raw = expr.slice(i, j).replace(/[uUlL]+$/g, '');
      const value = /^0[xX]/.test(raw) ? parseInt(raw, 16) : parseInt(raw, 10);
      if (!Number.isFinite(value)) throw new Error(`Bad integer literal: ${raw}`);
      tokens.push({ kind: 'num', value });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j++;
      tokens.push({ kind: 'id', value: expr.slice(i, j) });
      i = j;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (['<<', '>>', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/%()~!&|^<>?:'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character in integer expression: ${ch} (${expr})`);
  }
  return tokens;
}

function evalCInteger(expr) {
  const tokens = tokenizeCInteger(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const binaryPrec = new Map([
    ['||', 1], ['&&', 2], ['|', 3], ['^', 4], ['&', 5],
    ['==', 6], ['!=', 6], ['<', 7], ['>', 7], ['<=', 7], ['>=', 7],
    ['<<', 8], ['>>', 8], ['+', 9], ['-', 9], ['*', 10], ['/', 10], ['%', 10],
  ]);
  function parseUnary() {
    const t = peek();
    if (!t) throw new Error(`Unexpected end of integer expression: ${expr}`);
    if (t.kind === 'op' && ['+', '-', '~', '!'].includes(t.value)) {
      take();
      const v = parseUnary();
      if (t.value === '+') return v;
      if (t.value === '-') return -v;
      if (t.value === '~') return (~v) >>> 0;
      return v ? 0 : 1;
    }
    if (t.kind === 'op' && t.value === '(') {
      take();
      const v = parseBinary(0);
      const close = take();
      if (!close || close.kind !== 'op' || close.value !== ')') throw new Error(`Missing ')' in integer expression: ${expr}`);
      return v;
    }
    if (t.kind === 'num') { take(); return t.value; }
    throw new Error(`Unexpected token ${t.value} in integer expression: ${expr}`);
  }
  function parseBinary(minPrec) {
    let left = parseUnary();
    while (true) {
      const t = peek();
      if (!t || t.kind !== 'op') break;
      const prec = binaryPrec.get(t.value);
      if (prec == null || prec < minPrec) break;
      take();
      const right = parseBinary(prec + 1);
      switch (t.value) {
        case '||': left = (left || right) ? 1 : 0; break;
        case '&&': left = (left && right) ? 1 : 0; break;
        case '|': left = (left | right) >>> 0; break;
        case '^': left = (left ^ right) >>> 0; break;
        case '&': left = (left & right) >>> 0; break;
        case '==': left = left === right ? 1 : 0; break;
        case '!=': left = left !== right ? 1 : 0; break;
        case '<': left = left < right ? 1 : 0; break;
        case '>': left = left > right ? 1 : 0; break;
        case '<=': left = left <= right ? 1 : 0; break;
        case '>=': left = left >= right ? 1 : 0; break;
        case '<<': left = (left << right) >>> 0; break;
        case '>>': left = (left >>> right); break;
        case '+': left = left + right; break;
        case '-': left = left - right; break;
        case '*': left = left * right; break;
        case '/': left = right === 0 ? 0 : Math.trunc(left / right); break;
        case '%': left = right === 0 ? 0 : left % right; break;
        default: throw new Error(`Unsupported operator ${t.value}`);
      }
    }
    return left;
  }
  if (!tokens.length) throw new Error('Empty integer expression');
  const value = parseBinary(0);
  if (pos !== tokens.length) throw new Error(`Trailing tokens in integer expression: ${expr}`);
  return value;
}

function expandIntegerExpression(expr, table, locals = {}, label = '') {
  let out = stripCommentsKeepSpace(expr).trim();
  if (!out) throw new Error(`Empty expression ${label}`);
  for (let pass = 0; pass < 80; pass++) {
    let changed = false;
    out = out.replace(/\b([A-Za-z_]\w*)\s*\(([^()]*)\)/g, (whole, name, argsText) => {
      const fn = table.funcs && table.funcs[name];
      if (!fn) return whole;
      const args = splitTopLevelArgs(argsText);
      if (args.length !== fn.params.length) {
        throw new Error(`Macro ${name} expects ${fn.params.length} args, got ${args.length} (${label})`);
      }
      let body = fn.body;
      for (let i = 0; i < fn.params.length; i++) {
        const p = fn.params[i];
        body = body.replace(new RegExp(`\\b${p}\\b`, 'g'), `(${args[i]})`);
      }
      changed = true;
      return `(${body})`;
    });
    out = out.replace(/\b([A-Za-z_]\w*)\b/g, (name) => {
      if (Object.prototype.hasOwnProperty.call(locals, name)) {
        changed = true;
        return String(locals[name]);
      }
      if (table.objects && Object.prototype.hasOwnProperty.call(table.objects, name)) {
        changed = true;
        return `(${table.objects[name]})`;
      }
      return name;
    });
    if (!changed) break;
    if (pass === 79) throw new Error(`Macro expansion did not converge for ${expr} (${label})`);
  }
  const leftover = out.match(/\b[A-Za-z_]\w*\b/);
  if (leftover) throw new Error(`Unknown symbol ${leftover[0]} in expression ${expr} (${label})`);
  return out;
}

function makeIntegerResolver(table) {
  return function resolve(expr, locals = {}, label = '') {
    const expanded = expandIntegerExpression(expr, table, locals, label);
    return evalCInteger(expanded);
  };
}

function parseMacroPresetTable(resolve, decompDir) {
  const hPath = path.join(decompDir, 'include', 'macro_presets.h');
  const incPath = path.join(decompDir, 'include', 'macro_presets.inc.c');
  const hSource = readText(hPath);
  const incSource = readText(incPath);
  const enumEntries = parseEnumConstants(hSource, 'MacroPresets').filter((e) => e.name !== 'macro_count');
  const clean = stripCommentsKeepSpace(incSource);
  const bodyMatch = /sMacroObjectPresets\s*\[\s*\]\s*=\s*\{([\s\S]*?)\n\};/.exec(clean);
  if (!bodyMatch) throw new Error('Could not find sMacroObjectPresets table in ' + incPath);
  const entries = [];
  let depth = 0, start = -1;
  for (let i = 0; i < bodyMatch[1].length; i++) {
    const ch = bodyMatch[1][i];
    if (ch === '{') {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        entries.push(bodyMatch[1].slice(start, i).trim());
        start = -1;
      }
    }
  }
  if (entries.length !== enumEntries.length) {
    throw new Error(`Macro preset table has ${entries.length} rows but enum has ${enumEntries.length} entries`);
  }
  const byName = {};
  for (let i = 0; i < enumEntries.length; i++) {
    const args = splitTopLevelArgs(entries[i]);
    if (args.length !== 3) throw new Error(`Malformed macro preset row ${i}: ${entries[i]}`);
    const behavior = args[0].trim();
    const modelSymbol = args[1].trim();
    const paramExpr = args[2].trim();
    const param = resolve(paramExpr, {}, `macro preset ${enumEntries[i].name} param`);
    const modelId = resolve(modelSymbol, {}, `macro preset ${enumEntries[i].name} model`);
    byName[enumEntries[i].name] = {
      index: i,
      behavior,
      model: modelSymbol,
      modelId,
      param,
      paramExpr,
    };
  }
  return byName;
}

function parseCallLine(line) {
  const clean = stripCommentsKeepSpace(line).trim().replace(/,$/, '').trim();
  const m = /^([A-Za-z_]\w*)\s*\(/.exec(clean);
  if (!m) return null;
  let depth = 0, close = -1;
  for (let i = m[0].length - 1; i < clean.length; i++) {
    if (clean[i] === '(') depth++;
    else if (clean[i] === ')') {
      depth--;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close < 0) throw new Error('Unbalanced call parenthesis: ' + line.trim());
  return { name: m[1], args: splitTopLevelArgs(clean.slice(m[0].length, close)) };
}

function parseWorldPlacements(decompDir, parsedArea1Collision) {
  const scriptRel = 'levels/bob/script.c';
  const macroRel = 'levels/bob/areas/1/macro.inc.c';
  const trajectoryRel = 'levels/bob/areas/1/trajectory.inc.c';
  const collisionRel = 'levels/bob/areas/1/collision.inc.c';
  const scriptSource = readText(path.join(decompDir, scriptRel));
  const macroSource = readText(path.join(decompDir, macroRel));
  const trajectorySource = readText(path.join(decompDir, trajectoryRel));
  const levelDataRel = 'levels/bob/leveldata.c';
  const levelDataSource = readText(path.join(decompDir, levelDataRel));

  const integerTable = { objects: {}, funcs: {} };
  parseDefineMacros(readText(path.join(decompDir, 'include', 'behavior_data.h')), integerTable);
  parseDefineMacros(readText(path.join(decompDir, 'include', 'model_ids.h')), integerTable);
  parseDefineMacros(readText(path.join(decompDir, 'include', 'object_constants.h')), integerTable);
  parseDefineMacros(readText(path.join(decompDir, 'include', 'level_commands.h')), integerTable);
  for (const e of parseEnumConstants(readText(path.join(decompDir, 'include', 'dialog_ids.h')), 'DialogID')) {
    integerTable.objects[e.name] = String(e.value);
  }
  for (const e of parseEnumConstants(readText(path.join(decompDir, 'src', 'game', 'level_update.h')), 'WarpNodes')) {
    integerTable.objects[e.name] = String(e.value);
  }
  const resolve = makeIntegerResolver(integerTable);
  const macroPresets = parseMacroPresetTable(resolve, decompDir);
  const yawToByte = (deg) => Math.round((deg * 256) / 360) & 255;
  const yawToDegrees = (byte) => (byte * 360) / 256;
  const quantize = (sm64) => quantizeQ88(sm64);
  const rawToWorld = (raw) => raw / 256;
  const actsList = (mask) => {
    if (mask === 0x1f) return [1, 2, 3, 4, 5, 6];
    const out = [];
    for (let act = 1; act <= 6; act++) if (mask & (1 << (act - 1))) out.push(act);
    return out;
  };
  const typeKeyForBehavior = (behavior, modelSymbol, presetParam, category) => {
    if (category === 'special') {
      if (behavior === 'bhvTree' && modelSymbol === 'MODEL_BOB_BUBBLY_TREE') return 'BUBBLE_TREE';
      throw new Error(`Unclassified special placement behavior ${behavior} model ${modelSymbol}`);
    }
    switch (behavior) {
      case 'bhvSpinAirborneWarp':
      case 'bhvFadingWarp': return 'WARP_NODE';
      case 'bhvRedCoin': return 'RED_COIN';
      case 'bhvHiddenRedCoinStar': return 'HIDDEN_RED_COIN_STAR';
      case 'bhvYellowCoin':
      case 'bhvOneCoin':
      case 'bhvCoinFormation': return 'YELLOW_COIN';
      case 'bhvBobomb': return 'BOBOMB';
      case 'bhvGoomba':
      case 'bhvGoombaTripletSpawner': return 'GOOMBA';
      case 'bhvMessagePanel': return 'SIGNPOST';
      case 'bhvCannonClosed': return 'CANNON_CLOSED';
      case 'bhvWaterBombCannon': return 'CANNON_OPEN';
      case 'bhvBreakableBox':
      case 'bhvBreakableBoxSmall': return 'BREAKABLE_BOX';
      case 'bhv1Up':
      case 'bhvRecoveryHeart': return 'ONE_UP_HEART';
      case 'bhvBoBBowlingBallSpawner':
      case 'bhvTTMBowlingBallSpawner':
      case 'bhvPitBowlingBall': return 'METAL_BALL';
      case 'bhvChainChompGate': return 'CHAIN_CHOMP_GATE';
      case 'bhvSeesawPlatform': return 'SEESAW';
      case 'bhvOpenableGrill': return 'GRATE';
      case 'bhvCheckerboardElevatorGroup': return 'CHECKERBOARD_ELEVATOR';
      case 'bhvFloorSwitchGrills': return 'PURPLE_SWITCH';
      case 'bhvBobombBuddy':
      case 'bhvBobombBuddyOpensCannon': return 'BOBOMB_BUDDY';
      case 'bhvStar':
      case 'bhvHiddenStar': return 'STAR';
      case 'bhvKingBobomb': return 'KING_BOBOMB';
      case 'bhvKoopa': return 'KOOPA';
      case 'bhvWaterBombSpawner': return 'WATER_BOMB_SPAWNER';
      case 'bhvHidden1Up':
      case 'bhvHidden1UpInPoleSpawner':
      case 'bhvHidden1UpTrigger': return 'HIDDEN_1UP';
      case 'bhvExclamationBox': return presetParam === 0 ? 'WING_CAP_BOX' : 'EXCLAMATION_BOX';
      case 'bhvWoodenPost': return 'WOODEN_POST';
      case 'bhvHiddenStarTrigger': return 'HIDDEN_STAR_TRIGGER';
      case 'bhvChainChomp': return 'CHAIN_CHOMP';
      case 'bhvKoopaRaceEndpoint': return 'KOOPA_RACE_ENDPOINT';
      default:
        throw new Error(`Unclassified placement behavior ${behavior} (model ${modelSymbol})`);
    }
  };
  const makeRecord = (fields) => ({
    ...fields,
    typeId: OBJECT_TYPE_BY_KEY[fields.typeKey].id,
  });
  const records = [];

  // Derived spawn record from MARIO_POS (first record so index 0 is spawn).
  let marioPos = null;
  {
    const lines = scriptSource.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!/\bMARIO_POS\s*\(/.test(line)) continue;
      const call = parseCallLine(line);
      if (!call || call.name !== 'MARIO_POS' || call.args.length !== 5) continue;
      const area = resolve(call.args[0], {}, 'MARIO_POS area');
      const yawDeg = resolve(call.args[1], {}, 'MARIO_POS yaw');
      const x = resolve(call.args[2], {}, 'MARIO_POS x');
      const y = resolve(call.args[3], {}, 'MARIO_POS y');
      const z = resolve(call.args[4], {}, 'MARIO_POS z');
      marioPos = {
        area, yawDeg, x, y, z,
        lineNumber: i + 1, lineText: line.trim(),
      };
      break;
    }
  }
  if (!marioPos) throw new Error('Could not parse MARIO_POS from ' + scriptRel);
  const warp0AValue = resolve('WARP_NODE_0A', {}, 'WARP_NODE_0A');
  const spawnRecord = makeRecord({
    category: 'spawn',
    typeKey: 'SPAWN',
    yawByte: yawToByte(marioPos.yawDeg),
    sourceYawDegrees: marioPos.yawDeg,
    yawDegrees: yawToDegrees(yawToByte(marioPos.yawDeg)),
    actMask: 0x3f,
    acts: actsList(0x3f),
    param: warp0AValue & 0xff,
    positionSm64: [marioPos.x, marioPos.y, marioPos.z],
    positionRawQ88: [quantize(marioPos.x), quantize(marioPos.y), quantize(marioPos.z)],
    positionWorld: [quantize(marioPos.x) / 256, quantize(marioPos.y) / 256, quantize(marioPos.z) / 256],
    source: { file: scriptRel, line: marioPos.lineNumber, text: marioPos.lineText, kind: 'MARIO_POS' },
    derivedFrom: 'MARIO_POS',
    warpNodeId: warp0AValue,
    note: 'player spawn derived from MARIO_POS; param is WARP_NODE_0A',
  });
  records.push(spawnRecord);

  // Macro object placements (source order).
  const macroObjectsManifest = [];
  {
    const lines = macroSource.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!/^\s*MACRO_OBJECT(?:_WITH_BHV_PARAM)?\s*\(/.test(line)) continue;
      const call = parseCallLine(line);
      if (!call) continue;
      if (call.name !== 'MACRO_OBJECT' && call.name !== 'MACRO_OBJECT_WITH_BHV_PARAM') {
        throw new Error(`${macroRel}: unexpected macro ${call.name}`);
      }
      const expectedArgs = call.name === 'MACRO_OBJECT' ? 5 : 6;
      if (call.args.length !== expectedArgs) {
        throw new Error(`${macroRel}:${i + 1}: ${call.name} expects ${expectedArgs} args, got ${call.args.length}`);
      }
      const presetName = call.args[0].trim();
      const preset = macroPresets[presetName];
      if (!preset) throw new Error(`${macroRel}:${i + 1}: unknown macro preset ${presetName}`);
      const yawDeg = resolve(call.args[1], {}, `macro yaw line ${i + 1}`);
      const x = resolve(call.args[2], {}, `macro x line ${i + 1}`);
      const y = resolve(call.args[3], {}, `macro y line ${i + 1}`);
      const z = resolve(call.args[4], {}, `macro z line ${i + 1}`);
      const bhvParamText = call.args.length === 6 ? call.args[5].trim() : '0';
      const sourceBhvParam = resolve(bhvParamText, {}, `macro bhvParam line ${i + 1}`);
      const effective = preset.param !== 0
        ? ((sourceBhvParam & 0xff00) + (preset.param & 0xff))
        : (sourceBhvParam & 0xffff);
      const param = effective & 0xff;
      const typeKey = typeKeyForBehavior(preset.behavior, preset.model, preset.param, 'macro');
      const yawByte = yawToByte(yawDeg);
      const raw = [quantize(x), quantize(y), quantize(z)];
      const rec = makeRecord({
        category: 'macro',
        typeKey,
        yawByte,
        sourceYawDegrees: yawDeg,
        yawDegrees: yawToDegrees(yawByte),
        actMask: 0x1f,
        acts: actsList(0x1f),
        param,
        positionSm64: [x, y, z],
        positionRawQ88: raw,
        positionWorld: raw.map(rawToWorld),
        source: { file: macroRel, line: i + 1, text: line.trim(), kind: call.name },
        macro: {
          preset: presetName,
          presetParamValue: preset.param,
          presetParamExpr: preset.paramExpr,
          model: preset.model,
          modelId: preset.modelId,
          behavior: preset.behavior,
          bhvParamExpr: bhvParamText,
          bhvParamSourceValue: sourceBhvParam,
          effectiveParamValue: effective,
        },
      });
      rec.index = records.length;
      records.push(rec);
      macroObjectsManifest.push({
        preset: presetName,
        yawDeg: yawDeg,
        position: [x, y, z],
        recordIndex: rec.index,
      });
    }
  }
  if (macroObjectsManifest.length !== 88) {
    throw new Error(`${macroRel}: expected 88 macro objects, found ${macroObjectsManifest.length}`);
  }

  // Scripted OBJECT / OBJECT_WITH_ACTS placements, WARP_NODE definitions, MARIO.
  const scriptedManifest = [];
  const warps = [];
  let marioDef = null;
  {
    const lines = scriptSource.split(/\r?\n/);
    let block = 'level_bob_entry';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const blockMatch = /static\s+const\s+LevelScript\s+([A-Za-z_]\w*)\s*\[\s*\]/.exec(line);
      if (blockMatch) { block = blockMatch[1]; continue; }
      if (/\blevel_bob_entry\s*\[\s*\]/.test(line)) block = 'level_bob_entry';
      if (/\bMARIO\s*\(/.test(line)) {
        const call = parseCallLine(line);
        if (call && call.name === 'MARIO') {
          const modelSymbol = call.args[0].trim();
          const bhvParamText = call.args[1].trim();
          const behavior = call.args[2].trim();
          marioDef = {
            model: modelSymbol,
            modelId: resolve(modelSymbol, {}, 'MARIO model'),
            bhvParamExpr: bhvParamText,
            bhvParamValue: resolve(bhvParamText, {}, 'MARIO bhvParam'),
            behavior,
            source: { file: scriptRel, line: i + 1, text: line.trim() },
          };
        }
        continue;
      }
      if (!/^\s*(OBJECT(?:_WITH_ACTS)?|WARP_NODE)\s*\(/.test(line)) continue;
      const call = parseCallLine(line);
      if (!call) continue;
      if (call.name === 'WARP_NODE') {
        if (call.args.length !== 5) throw new Error(`${scriptRel}:${i + 1}: WARP_NODE expects 5 args`);
        const idExpr = call.args[0].trim();
        const destLevel = call.args[1].trim();
        const destArea = resolve(call.args[2], {}, `warp destArea line ${i + 1}`);
        const destNodeExpr = call.args[3].trim();
        const flagsExpr = call.args[4].trim();
        warps.push({
          id: resolve(idExpr, {}, `warp id line ${i + 1}`),
          idName: idExpr,
          destLevel,
          destArea,
          destNode: resolve(destNodeExpr, {}, `warp destNode line ${i + 1}`),
          destNodeName: destNodeExpr,
          flags: resolve(flagsExpr, {}, `warp flags line ${i + 1}`),
          flagsExpr,
          source: { file: scriptRel, line: i + 1, text: line.trim() },
        });
        continue;
      }
      const withActs = call.name === 'OBJECT_WITH_ACTS';
      if (call.args.length !== (withActs ? 10 : 9)) {
        throw new Error(`${scriptRel}:${i + 1}: ${call.name} expects ${withActs ? 10 : 9} args, got ${call.args.length}`);
      }
      const modelSymbol = call.args[0].trim();
      const modelId = resolve(modelSymbol, {}, `object model line ${i + 1}`);
      const x = resolve(call.args[1], {}, `object x line ${i + 1}`);
      const y = resolve(call.args[2], {}, `object y line ${i + 1}`);
      const z = resolve(call.args[3], {}, `object z line ${i + 1}`);
      const angleX = resolve(call.args[4], {}, `object angleX line ${i + 1}`);
      const yawDeg = resolve(call.args[5], {}, `object yaw line ${i + 1}`);
      const angleZ = resolve(call.args[6], {}, `object angleZ line ${i + 1}`);
      const bhvParamText = call.args[7].trim();
      const bhvParamValue = resolve(bhvParamText, {}, `object bhvParam line ${i + 1}`);
      const behavior = call.args[8].trim();
      const actsExpr = withActs ? call.args[9].trim() : '0x1F';
      const actMask = resolve(actsExpr, {}, `object acts line ${i + 1}`);
      const param = (bhvParamValue >>> 16) & 0xff;
      const presetParamForType = ((bhvParamValue >>> 16) & 0xff);
      const typeKey = typeKeyForBehavior(behavior, modelSymbol, presetParamForType, 'script');
      const yawByte = yawToByte(yawDeg);
      const raw = [quantize(x), quantize(y), quantize(z)];
      const rec = makeRecord({
        category: 'scripted',
        typeKey,
        yawByte,
        sourceYawDegrees: yawDeg,
        yawDegrees: yawToDegrees(yawByte),
        actMask,
        acts: actsList(actMask),
        param,
        positionSm64: [x, y, z],
        positionRawQ88: raw,
        positionWorld: raw.map(rawToWorld),
        source: { file: scriptRel, line: i + 1, text: line.trim(), kind: call.name },
        script: {
          block,
          model: modelSymbol,
          modelId,
          behavior,
          anglesDegrees: [angleX, yawDeg, angleZ],
          bhvParamExpr: bhvParamText,
          bhvParamValue,
          actsExpr,
          actMask,
        },
      });
      rec.index = records.length;
      records.push(rec);
      scriptedManifest.push({
        recordIndex: rec.index,
        block,
        model: modelSymbol,
        behavior,
        position: [x, y, z],
        yawDegrees: yawDeg,
        actsExpr,
        bhvParamExpr: bhvParamText,
      });
    }
  }
  if (scriptedManifest.length !== 30) {
    throw new Error(`${scriptRel}: expected 30 scripted objects, found ${scriptedManifest.length}`);
  }
  if (warps.length !== 7) throw new Error(`${scriptRel}: expected 7 WARP_NODE entries, found ${warps.length}`);

  // Special bubble-tree placement objects (source order).
  const specials = parsedArea1Collision.specials;
  if (specials.length !== 17) throw new Error(`${collisionRel}: expected 17 special objects, found ${specials.length}`);
  {
    const lines = readText(path.join(decompDir, collisionRel)).split(/\r?\n/);
    const specialLines = [];
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*SPECIAL_OBJECT\s*\(/.test(lines[i])) specialLines.push({ line: i + 1, text: lines[i].trim() });
    }
    if (specialLines.length !== specials.length) {
      throw new Error(`${collisionRel}: special line count ${specialLines.length} != parsed ${specials.length}`);
    }
    for (let k = 0; k < specials.length; k++) {
      const s = specials[k];
      if (s.preset !== 'special_bubble_tree') {
        throw new Error(`${collisionRel}: unsupported special object preset ${s.preset}`);
      }
      const [x, y, z] = s.position;
      const raw = [quantize(x), quantize(y), quantize(z)];
      const typeKey = typeKeyForBehavior('bhvTree', 'MODEL_BOB_BUBBLY_TREE', 0, 'special');
      const rec = makeRecord({
        category: 'special',
        typeKey,
        yawByte: 0,
        sourceYawDegrees: 0,
        yawDegrees: 0,
        actMask: 0x3f,
        acts: actsList(0x3f),
        param: 0,
        positionSm64: [x, y, z],
        positionRawQ88: raw,
        positionWorld: raw.map(rawToWorld),
        source: { file: collisionRel, line: specialLines[k].line, text: specialLines[k].text, kind: 'SPECIAL_OBJECT' },
        special: { preset: s.preset, behavior: 'bhvTree', model: 'MODEL_BOB_BUBBLY_TREE' },
      });
      records.push(rec);
    }
  }
  for (let i = 0; i < records.length; i++) {
    records[i].index = i;
  }

  // Trajectories (metal balls + Koopa).
  const trajectories = [];
  {
    const clean = stripComments(trajectorySource);
    const re = /const\s+Trajectory\s+([A-Za-z_]\w*)\s*\[\s*\]\s*=\s*\{([\s\S]*?)\};/g;
    let m;
    while ((m = re.exec(clean))) {
      const name = m[1];
      const body = m[2];
      const points = [];
      let ended = false;
      const pointRe = /TRAJECTORY_POS\s*\(([^)]*)\)|TRAJECTORY_END\s*\(([^)]*)\)/g;
      let pm;
      while ((pm = pointRe.exec(body))) {
        if (pm[0].startsWith('TRAJECTORY_END')) { ended = true; break; }
        const args = splitTopLevelArgs(pm[1]);
        if (args.length !== 4) throw new Error(`${trajectoryRel}:${name}: malformed TRAJECTORY_POS`);
        const id = resolve(args[0], {}, `${name} trajectory id`);
        if (id !== points.length) throw new Error(`${trajectoryRel}:${name}: trajectory point id ${id} != ${points.length}`);
        const x = resolve(args[1], {}, `${name} point x`);
        const y = resolve(args[2], {}, `${name} point y`);
        const z = resolve(args[3], {}, `${name} point z`);
        points.push({
          id,
          positionSm64: [x, y, z],
          positionRawQ88: [quantize(x), quantize(y), quantize(z)],
        });
      }
      if (!ended) throw new Error(`${trajectoryRel}:${name}: missing TRAJECTORY_END`);
      trajectories.push({ name, pointCount: points.length, points });
    }
  }
  if (trajectories.length !== 3) throw new Error(`${trajectoryRel}: expected 3 trajectories, found ${trajectories.length}`);
  const trajectoryByName = Object.fromEntries(trajectories.map((t) => [t.name, t]));
  if (trajectoryByName.bob_seg7_metal_ball_path0?.pointCount !== 18 ||
      trajectoryByName.bob_seg7_metal_ball_path1?.pointCount !== 27 ||
      trajectoryByName.bob_seg7_trajectory_koopa?.pointCount !== 36) {
    throw new Error(`${trajectoryRel}: unexpected trajectory point counts`);
  }

  // Cross-checks against leveldata.c includes and source geometry/scene data.
  const levelDataIncludes = [...levelDataSource.matchAll(/#include\s+"([^"]+)"/g)].map((m) => m[1]);
  const requiredIncludes = [
    'levels/bob/areas/1/collision.inc.c',
    'levels/bob/areas/1/macro.inc.c',
    'levels/bob/areas/1/trajectory.inc.c',
  ];
  for (const rel of requiredIncludes) {
    if (!levelDataIncludes.includes(rel)) throw new Error(`${levelDataRel}: missing include ${rel}`);
  }
  const redCoins = records.filter((r) => r.typeKey === 'RED_COIN');
  const hiddenStar = records.find((r) => r.typeKey === 'HIDDEN_RED_COIN_STAR');
  if (redCoins.length !== 8) throw new Error(`Expected 8 red coins, found ${redCoins.length}`);
  if (!hiddenStar) throw new Error('Missing hidden red-coin star placement');
  const macroRedCoinPositions = macroObjectsManifest
    .filter((m) => m.preset === 'macro_red_coin')
    .map((m) => m.position);
  if (JSON.stringify(redCoins.map((r) => r.positionSm64)) !== JSON.stringify(macroRedCoinPositions)) {
    throw new Error('Red coin records do not match macro source positions');
  }
  const spawnWarpNodes = warps.filter((w) => w.id === warp0AValue);
  if (spawnWarpNodes.length !== 1) throw new Error('Expected unique WARP_NODE_0A');
  const spinWarpObjects = scriptedManifest.filter((s) => s.behavior === 'bhvSpinAirborneWarp');
  if (spinWarpObjects.length !== 1) throw new Error('Expected one bhvSpinAirborneWarp scripted object');
  const fadeWarpObjects = scriptedManifest.filter((s) => s.behavior === 'bhvFadingWarp');
  if (fadeWarpObjects.length !== 4) throw new Error('Expected four bhvFadingWarp scripted objects');
  for (const w of warps) {
    if (w.destLevel !== 'LEVEL_BOB' && w.id < 0xf0) {
      throw new Error(`Unexpected warp destination level for ${w.idName}: ${w.destLevel}`);
    }
  }
  const propCounts = {
    chain_chomp_gate: records.filter((r) => r.typeKey === 'CHAIN_CHOMP_GATE').length,
    seesaw: records.filter((r) => r.typeKey === 'SEESAW').length,
    grate: records.filter((r) => r.typeKey === 'GRATE').length,
  };
  if (propCounts.chain_chomp_gate !== 1 || propCounts.seesaw !== 1 || propCounts.grate !== 1) {
    throw new Error('Prop placement cross-check failed: ' + JSON.stringify(propCounts));
  }

  const typeCounts = {};
  for (const t of OBJECT_TYPES) typeCounts[t.key] = 0;
  for (const r of records) {
    if (!OBJECT_TYPE_BY_KEY[r.typeKey]) throw new Error('Unknown type key ' + r.typeKey);
    typeCounts[r.typeKey]++;
  }
  const categoryCounts = { spawn: 0, macro: 0, scripted: 0, special: 0 };
  for (const r of records) categoryCounts[r.category]++;

  const crossChecks = {
    levelDataIncludesRequired: true,
    levelDataIncludes: requiredIncludes,
    macroCount88: macroObjectsManifest.length === 88,
    scriptedCount30: scriptedManifest.length === 30,
    warpNodeCount7: warps.length === 7,
    specialBubbleTreeCount17: specials.length === 17,
    trajectoryCount3: trajectories.length === 3,
    redCoinCount8: redCoins.length === 8,
    hiddenRedCoinStarUnique: records.filter((r) => r.typeKey === 'HIDDEN_RED_COIN_STAR').length === 1,
    hiddenRedCoinStarPosition: hiddenStar.positionSm64,
    spawnMatchesMarioPos: spawnRecord.positionSm64[0] === marioPos.x && spawnRecord.positionSm64[1] === marioPos.y && spawnRecord.positionSm64[2] === marioPos.z,
    spawnMatchesSpinWarpXZ: spinWarpObjects[0].position[0] === marioPos.x && spinWarpObjects[0].position[2] === marioPos.z,
    spawnWarpNode0A: spawnRecord.param === warp0AValue,
    propCounts,
    allPlacementsTyped: records.every((r) => Number.isInteger(r.typeId) && r.typeId >= 0 && r.typeId <= 32),
    recordCount: records.length,
    categoryCounts,
    typeCounts,
  };
  if (Object.entries(crossChecks).some(([k, v]) => typeof v === 'boolean' && !v)) {
    throw new Error('Stage 5 cross-check failed: ' + JSON.stringify(crossChecks));
  }

  return {
    records,
    spawnRecord,
    marioPos,
    marioDef,
    macroObjectsManifest,
    scriptedManifest,
    warps,
    trajectories,
    specials,
    levelDataIncludes,
    crossChecks,
  };
}

// ---------------------------------------------------------- collision parsing

export function parseSurfaceTerrainDefines(source) {
  const byName = {};
  const byCode = new Map();
  const re = /^\s*#define\s+(SURFACE_[A-Z0-9_]+)\s+(0x[0-9a-fA-F]+)\b/gm;
  let m;
  while ((m = re.exec(source))) {
    const name = m[1];
    const code = parseInt(m[2], 16);
    if (!Number.isInteger(code) || code < 0 || code > 0xff) {
      throw new Error(`Surface type ${name} value out of byte range: ${m[2]}`);
    }
    byName[name] = code;
    if (!byCode.has(code)) byCode.set(code, name);
  }
  return { byName, byCode };
}

export function parseCollisionSource(source, relPath, expectedSymbol, surfaceDefines, expected = {}) {
  const clean = stripComments(source);
  const decls = extractDeclBodies(clean, /(?:static\s+)?const\s+Collision\s+(\w+)\[\]\s*=\s*\{/g);
  const matches = decls.filter((d) => d.name === expectedSymbol);
  if (matches.length !== 1) {
    throw new Error(`${relPath}: expected one Collision symbol ${expectedSymbol}, found ${matches.length}`);
  }
  const body = matches[0].body;
  const vertices = [];
  const groups = [];
  const specials = [];
  let declaredVertices = null;
  let declaredSpecials = null;
  let currentGroup = null;
  let sawEnd = false;

  const allowed = new Set([
    'COL_INIT', 'COL_VERTEX_INIT', 'COL_VERTEX', 'COL_TRI_INIT', 'COL_TRI',
    'COL_TRI_STOP', 'COL_SPECIAL_INIT', 'SPECIAL_OBJECT', 'COL_END',
  ]);
  const finishGroup = () => {
    if (!currentGroup) return;
    if (currentGroup.triangles.length !== currentGroup.declaredCount) {
      throw new Error(
        `${relPath}: COL_TRI_INIT(${currentGroup.typeName}) declared ${currentGroup.declaredCount} ` +
        `triangles, parsed ${currentGroup.triangles.length}`
      );
    }
    groups.push(currentGroup);
    currentGroup = null;
  };

  const stmtRe = /\b(COL_[A-Z0-9_]+|SPECIAL_OBJECT)\s*\(/g;
  let m;
  while ((m = stmtRe.exec(body))) {
    const macro = m[1];
    if (!allowed.has(macro)) {
      throw new Error(`${relPath}: unsupported collision macro ${macro}`);
    }
    let depth = 1;
    let i = stmtRe.lastIndex;
    for (; i < body.length && depth > 0; i++) {
      if (body[i] === '(') depth++;
      else if (body[i] === ')') depth--;
    }
    if (depth !== 0) throw new Error(`${relPath}: unbalanced parentheses in ${macro}`);
    const args = splitTopLevelArgs(body.slice(stmtRe.lastIndex, i - 1));
    stmtRe.lastIndex = i;

    switch (macro) {
      case 'COL_INIT':
        if (args.length !== 0) throw new Error(`${relPath}: COL_INIT expects no arguments`);
        break;
      case 'COL_VERTEX_INIT':
        if (declaredVertices !== null) throw new Error(`${relPath}: duplicate COL_VERTEX_INIT`);
        if (args.length !== 1) throw new Error(`${relPath}: COL_VERTEX_INIT expects one argument`);
        declaredVertices = num(args[0]);
        break;
      case 'COL_VERTEX': {
        if (declaredVertices === null) throw new Error(`${relPath}: COL_VERTEX before COL_VERTEX_INIT`);
        if (currentGroup) throw new Error(`${relPath}: COL_VERTEX after COL_TRI_INIT`);
        if (args.length !== 3) throw new Error(`${relPath}: COL_VERTEX expects three arguments`);
        vertices.push({ x: num(args[0]), y: num(args[1]), z: num(args[2]) });
        if (vertices.length > declaredVertices) {
          throw new Error(`${relPath}: parsed more vertices than declared ${declaredVertices}`);
        }
        break;
      }
      case 'COL_TRI_INIT': {
        finishGroup();
        if (declaredVertices === null) throw new Error(`${relPath}: COL_TRI_INIT before COL_VERTEX_INIT`);
        if (vertices.length !== declaredVertices) {
          throw new Error(`${relPath}: COL_TRI_INIT before all ${declaredVertices} vertices were parsed`);
        }
        if (args.length !== 2) throw new Error(`${relPath}: COL_TRI_INIT expects two arguments`);
        const typeName = String(args[0]).trim();
        const type = surfaceDefines.byName[typeName];
        if (type === undefined) {
          throw new Error(`${relPath}: unknown surface type ${typeName}`);
        }
        currentGroup = {
          typeName,
          type,
          declaredCount: num(args[1]),
          triangles: [],
        };
        break;
      }
      case 'COL_TRI': {
        if (!currentGroup) throw new Error(`${relPath}: COL_TRI outside COL_TRI_INIT`);
        if (args.length !== 3) throw new Error(`${relPath}: COL_TRI expects three arguments`);
        const idx = args.map((a) => num(a));
        for (const v of idx) {
          if (!Number.isInteger(v) || v < 0 || v >= vertices.length) {
            throw new Error(`${relPath}: COL_TRI index ${v} out of range (${vertices.length} vertices)`);
          }
        }
        currentGroup.triangles.push({
          v0: idx[0], v1: idx[1], v2: idx[2],
          type: currentGroup.type,
          typeName: currentGroup.typeName,
        });
        break;
      }
      case 'COL_TRI_STOP':
        finishGroup();
        break;
      case 'COL_SPECIAL_INIT':
        finishGroup();
        if (declaredSpecials !== null) throw new Error(`${relPath}: duplicate COL_SPECIAL_INIT`);
        if (args.length !== 1) throw new Error(`${relPath}: COL_SPECIAL_INIT expects one argument`);
        declaredSpecials = num(args[0]);
        break;
      case 'SPECIAL_OBJECT': {
        if (declaredSpecials === null) throw new Error(`${relPath}: SPECIAL_OBJECT before COL_SPECIAL_INIT`);
        if (args.length !== 4) throw new Error(`${relPath}: SPECIAL_OBJECT expects four arguments`);
        const preset = String(args[0]).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(preset)) {
          throw new Error(`${relPath}: malformed special object preset ${preset}`);
        }
        specials.push({
          preset,
          position: [num(args[1]), num(args[2]), num(args[3])],
        });
        if (specials.length > declaredSpecials) {
          throw new Error(`${relPath}: parsed more special objects than declared ${declaredSpecials}`);
        }
        break;
      }
      case 'COL_END':
        finishGroup();
        sawEnd = true;
        break;
    }
  }
  finishGroup();

  if (!sawEnd) throw new Error(`${relPath}: missing COL_END`);
  if (declaredVertices === null) throw new Error(`${relPath}: missing COL_VERTEX_INIT`);
  if (vertices.length !== declaredVertices) {
    throw new Error(`${relPath}: declared ${declaredVertices} vertices, parsed ${vertices.length}`);
  }
  if (declaredSpecials !== null && specials.length !== declaredSpecials) {
    throw new Error(`${relPath}: declared ${declaredSpecials} special objects, parsed ${specials.length}`);
  }
  const triangles = groups.flatMap((g) => g.triangles);
  if (expected.vertexCount != null && vertices.length !== expected.vertexCount) {
    throw new Error(`${relPath}: parsed ${vertices.length} vertices, expected ${expected.vertexCount}`);
  }
  if (expected.triangleCount != null && triangles.length !== expected.triangleCount) {
    throw new Error(`${relPath}: parsed ${triangles.length} triangles, expected ${expected.triangleCount}`);
  }
  if (expected.groupCount != null && groups.length !== expected.groupCount) {
    throw new Error(`${relPath}: parsed ${groups.length} COL_TRI_INIT groups, expected ${expected.groupCount}`);
  }
  if (expected.specialCount != null && specials.length !== expected.specialCount) {
    throw new Error(`${relPath}: parsed ${specials.length} special objects, expected ${expected.specialCount}`);
  }
  return {
    symbol: expectedSymbol,
    vertices,
    groups,
    triangles,
    specials,
    declared: { vertices: declaredVertices, specialObjects: declaredSpecials },
  };
}

export function parseMapPropPlacements(scriptSource, scriptRelPath = 'levels/bob/script.c') {
  const lineRe = /^\s*OBJECT\s*\(\s*\/\*model\*\/\s*(\w+)\s*,\s*\/\*pos\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*\/\*angle\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*\/\*bhvParam\*\/\s*(.*?)\s*,\s*\/\*bhv\*\/\s*(\w+)\s*\)/;
  const parsed = [];
  const lines = String(scriptSource).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lineRe.exec(lines[i]);
    if (!m) continue;
    parsed.push({
      model: m[1],
      x: Number(m[2]), y: Number(m[3]), z: Number(m[4]),
      angleX: Number(m[5]), yawDegrees: Number(m[6]), angleZ: Number(m[7]),
      bhvParam: m[8].trim(),
      behavior: m[9],
      lineNumber: i + 1,
      lineText: lines[i].trim(),
    });
  }
  const findUnique = (pred, label) => {
    const hits = parsed.filter(pred);
    if (hits.length !== 1) {
      throw new Error(`${scriptRelPath}: expected exactly one ${label} placement, found ${hits.length}`);
    }
    return hits[0];
  };
  const chainChompGate = findUnique(
    (p) => p.model === 'MODEL_BOB_CHAIN_CHOMP_GATE' && p.behavior === 'bhvChainChompGate',
    'bhvChainChompGate'
  );
  const seesawPlatform = findUnique(
    (p) => p.model === 'MODEL_BOB_SEESAW_PLATFORM' && p.behavior === 'bhvSeesawPlatform',
    'bhvSeesawPlatform'
  );
  const grateDoor = findUnique(
    (p) => p.model === 'MODEL_NONE' && p.behavior === 'bhvOpenableGrill',
    'bhvOpenableGrill'
  );
  if (!/BPARAM2\s*\(\s*0x0*3\s*\)/i.test(seesawPlatform.bhvParam)) {
    throw new Error(`${scriptRelPath}: bhvSeesawPlatform placement is not BPARAM2(0x03): ${seesawPlatform.bhvParam}`);
  }
  return { chainChompGate, seesawPlatform, grateDoor };
}

function placementManifest(p) {
  return {
    x: p.x,
    y: p.y,
    z: p.z,
    yawDegrees: p.yawDegrees,
    model: p.model,
    behavior: p.behavior,
    bhvParam: p.bhvParam,
    scriptSourceLine: {
      line: p.lineNumber,
      text: p.lineText,
    },
  };
}

export function transformPlacementVertex(v, placement) {
  const yawRad = (placement.yawDegrees * Math.PI) / 180;
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  return {
    x: Math.trunc(v.x * c + v.z * s + placement.x),
    y: Math.trunc(v.y + placement.y),
    z: Math.trunc(-v.x * s + v.z * c + placement.z),
  };
}

export function buildCollisionPackage(datasets) {
  const count = datasets.length;
  if (count <= 0 || count > 0xffff) throw new Error('Invalid collision dataset count ' + count);
  const dataStart = COLLISION_HEADER_BYTES + count * COLLISION_DIR_ENTRY_BYTES;
  const entries = [];
  let cursor = dataStart;
  for (let i = 0; i < count; i++) {
    const ds = datasets[i];
    if (ds.id !== i) throw new Error(`Collision dataset ${i} has id ${ds.id}`);
    const vertexOffset = cursor;
    cursor = align2(cursor + ds.vertices.length * COLLISION_VERTEX_BYTES);
    const triangleOffset = cursor;
    cursor = align2(cursor + ds.triangles.length * COLLISION_TRIANGLE_BYTES);
    if (vertexOffset > 0xffff || triangleOffset > 0xffff ||
        ds.vertices.length > 0xffff || ds.triangles.length > 0xffff) {
      throw new Error(`Collision package offsets/counts exceed u16 for dataset ${ds.name}`);
    }
    entries.push({
      id: ds.id,
      name: ds.name,
      vertexOffset,
      vertexCount: ds.vertices.length,
      triangleOffset,
      triangleCount: ds.triangles.length,
      flags: ds.flags & 0xffff,
    });
  }
  const totalBytes = cursor + COLLISION_TRAILER.length;
  if (totalBytes > 0xffff) throw new Error(`Collision package ${totalBytes} exceeds u16 offsets`);
  const buf = Buffer.alloc(totalBytes);
  buf.write(COLLISION_MAGIC, 0, 'ascii');
  buf.writeUInt8(COLLISION_VERSION, 4);
  buf.writeUInt8(count, 5);
  buf.writeUInt16LE(0, 6);
  for (let i = 0; i < count; i++) {
    const e = entries[i];
    const off = COLLISION_HEADER_BYTES + i * COLLISION_DIR_ENTRY_BYTES;
    buf.writeUInt16LE(e.id, off + 0);
    buf.writeUInt16LE(e.vertexOffset, off + 2);
    buf.writeUInt16LE(e.vertexCount, off + 4);
    buf.writeUInt16LE(e.triangleOffset, off + 6);
    buf.writeUInt16LE(e.triangleCount, off + 8);
    buf.writeUInt16LE(e.flags, off + 10);
    buf.writeUInt32LE(0, off + 12);
  }
  for (let i = 0; i < count; i++) {
    const ds = datasets[i];
    const e = entries[i];
    let p = e.vertexOffset;
    for (const v of ds.vertices) {
      for (const [axis, value] of [['x', v.x], ['y', v.y], ['z', v.z]]) {
        if (!Number.isInteger(value) || value < -32768 || value > 32767) {
          throw new Error(`Collision vertex ${axis}=${value} out of i16 range in dataset ${ds.name}`);
        }
      }
      buf.writeInt16LE(v.x, p); p += 2;
      buf.writeInt16LE(v.y, p); p += 2;
      buf.writeInt16LE(v.z, p); p += 2;
    }
    p = e.triangleOffset;
    for (const t of ds.triangles) {
      for (const idx of [t.v0, t.v1, t.v2]) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= ds.vertices.length || idx > 0xffff) {
          throw new Error(`Collision triangle index ${idx} out of range in dataset ${ds.name}`);
        }
      }
      if (!Number.isInteger(t.type) || t.type < 0 || t.type > 0xff ||
          !Number.isInteger(t.flags) || t.flags < 0 || t.flags > 0xff) {
        throw new Error(`Collision triangle type/flags out of byte range in dataset ${ds.name}`);
      }
      buf.writeUInt16LE(t.v0, p); p += 2;
      buf.writeUInt16LE(t.v1, p); p += 2;
      buf.writeUInt16LE(t.v2, p); p += 2;
      buf.writeUInt8(t.type & 0xff, p); p += 1;
      buf.writeUInt8(t.flags & 0xff, p); p += 1;
    }
  }
  buf.write(COLLISION_TRAILER, totalBytes - COLLISION_TRAILER.length, 'ascii');
  return { bytes: buf, directory: entries, dataStart, totalBytes };
}

export function decodeCollisionPackage(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < COLLISION_HEADER_BYTES + COLLISION_TRAILER.length) {
    throw new Error('Collision package too short: ' + buf.length);
  }
  const magic = buf.toString('ascii', 0, 4);
  if (magic !== COLLISION_MAGIC) throw new Error('Invalid collision package magic: ' + magic);
  const version = buf.readUInt8(4);
  if (version !== COLLISION_VERSION) throw new Error('Unsupported collision package version: ' + version);
  const datasetCount = buf.readUInt8(5);
  const reserved = buf.readUInt16LE(6);
  if (reserved !== 0) throw new Error('Collision package header reserved field not zero');
  const trailer = buf.toString('ascii', buf.length - 4, buf.length);
  if (trailer !== COLLISION_TRAILER) throw new Error('Invalid collision package trailer: ' + trailer);
  const dataStart = COLLISION_HEADER_BYTES + datasetCount * COLLISION_DIR_ENTRY_BYTES;
  if (dataStart > buf.length - 4) throw new Error('Collision package directory overruns file');
  const dataEnd = buf.length - COLLISION_TRAILER.length;
  const datasets = [];
  const ranges = [];
  for (let i = 0; i < datasetCount; i++) {
    const off = COLLISION_HEADER_BYTES + i * COLLISION_DIR_ENTRY_BYTES;
    const id = buf.readUInt16LE(off + 0);
    const vertexOffset = buf.readUInt16LE(off + 2);
    const vertexCount = buf.readUInt16LE(off + 4);
    const triangleOffset = buf.readUInt16LE(off + 6);
    const triangleCount = buf.readUInt16LE(off + 8);
    const flags = buf.readUInt16LE(off + 10);
    const dirReserved = buf.readUInt32LE(off + 12);
    if (dirReserved !== 0) throw new Error(`Collision dataset ${i} directory reserved field not zero`);
    const vertexEnd = vertexOffset + vertexCount * COLLISION_VERTEX_BYTES;
    const triangleEnd = triangleOffset + triangleCount * COLLISION_TRIANGLE_BYTES;
    if (vertexOffset < dataStart || vertexEnd > dataEnd) {
      throw new Error(`Collision dataset ${i} vertex table out of bounds`);
    }
    if (triangleOffset < dataStart || triangleEnd > dataEnd) {
      throw new Error(`Collision dataset ${i} triangle table out of bounds`);
    }
    ranges.push([vertexOffset, vertexEnd, `dataset ${i} vertices`]);
    ranges.push([triangleOffset, triangleEnd, `dataset ${i} triangles`]);
    const vertices = [];
    for (let v = 0, p = vertexOffset; v < vertexCount; v++, p += COLLISION_VERTEX_BYTES) {
      vertices.push([
        buf.readInt16LE(p),
        buf.readInt16LE(p + 2),
        buf.readInt16LE(p + 4),
      ]);
    }
    const triangles = [];
    for (let t = 0, p = triangleOffset; t < triangleCount; t++, p += COLLISION_TRIANGLE_BYTES) {
      const tri = {
        v0: buf.readUInt16LE(p),
        v1: buf.readUInt16LE(p + 2),
        v2: buf.readUInt16LE(p + 4),
        type: buf.readUInt8(p + 6),
        flags: buf.readUInt8(p + 7),
      };
      for (const idx of [tri.v0, tri.v1, tri.v2]) {
        if (idx >= vertexCount) throw new Error(`Collision dataset ${i} triangle index ${idx} out of range`);
      }
      triangles.push(tri);
    }
    datasets.push({
      id, flags, vertexOffset, vertexCount, triangleOffset, triangleCount,
      vertices, triangles,
    });
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i][0] < ranges[i - 1][1]) {
      throw new Error(`Collision package blocks overlap: ${ranges[i - 1][2]} and ${ranges[i][2]}`);
    }
  }
  return { magic, version, datasetCount, reserved, trailer, dataStart, totalBytes: buf.length, datasets };
}

function buildProbeCaseManifest(caseDef, builtDatasets) {
  const ds = builtDatasets[caseDef.datasetId];
  const inp = caseDef.inputs;
  const base = {
    name: caseDef.name,
    kind: caseDef.kind,
    datasetId: caseDef.datasetId,
    datasetName: null,
    slot: caseDef.datasetId,
    inputs: { ...inp },
  };
  if (caseDef.kind === 'floor' || caseDef.kind === 'ceil') {
    const res = caseDef.kind === 'floor'
      ? Collision.findFloor(ds, inp.x, inp.y, inp.z)
      : Collision.findCeil(ds, inp.x, inp.y, inp.z);
    return {
      ...base,
      expected: [
        res.heightRaw & 0xffff,
        res.typeFlags & 0xffff,
        res.nxRaw & 0xffff,
        res.nyRaw & 0xffff,
        res.nzRaw & 0xffff,
      ],
      fields: {
        heightRaw: res.heightRaw,
        typeFlags: res.typeFlags,
        surfaceType: res.type,
        flags: res.flags,
        nxRaw: res.nxRaw,
        nyRaw: res.nyRaw,
        nzRaw: res.nzRaw,
        heightWorld: res.heightRaw / 256,
      },
    };
  }
  const res = Collision.findWall(ds, inp.x, inp.y, inp.z, inp.offsetY, inp.radius);
  return {
    ...base,
    expected: [
      res.xRaw & 0xffff,
      res.zRaw & 0xffff,
      res.hitCount & 0xffff,
      res.typeFlags & 0xffff,
    ],
    fields: {
      xRaw: res.xRaw,
      zRaw: res.zRaw,
      hitCount: res.hitCount,
      typeFlags: res.typeFlags,
      type: res.type,
      flags: res.flags,
    },
  };
}

function buildCollisionProbeScript(options) {
  const {
    payloadBase, payloadBytes, collisionBase, collisionBytes, datasets, cases,
  } = options;
  const lines = [];
  lines.push('; Bob-omb Battlefield collision query probe (generated; do not edit by hand)');
  lines.push('; Loads geometry bank 1 and collision package bank 2; runs 9 fixed queries and logs 42 u16 values');
  lines.push('ramh16(' + RAM_ROWS + ')');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('romb(1)');
  lines.push(`ipt16(0u16, ${formatAddr(payloadBase)}, ${formatAddr(payloadBytes)})`);
  lines.push('romb(2)');
  lines.push(`ipt16(0u16, ${formatAddr(collisionBase)}, ${formatAddr(collisionBytes)})`);
  for (let i = 0; i <= 4; i++) lines.push(`var r${i}:u16 = 0u16`);
  for (const ds of datasets) {
    lines.push(`coldef(${ds.id}, ${formatAddr(collisionBase + ds.vertexOffset)}, ${formatAddr(ds.vertexCount)}, ${formatAddr(collisionBase + ds.triangleOffset)}, ${formatAddr(ds.triangleCount)})`);
  }
  for (const c of cases) {
    const inp = c.inputs;
    if (c.kind === 'floor' || c.kind === 'ceil') {
      const cmd = c.kind === 'floor' ? 'colfloor' : 'colceil';
      lines.push(`${cmd}(${c.datasetId}, ${formatAddr(inp.x)}, ${formatAddr(inp.y)}, ${formatAddr(inp.z)}, r0, r1, r2, r3, r4)`);
      for (let i = 0; i <= 4; i++) lines.push(`out16(r${i})`);
    } else {
      lines.push(`colwall(${c.datasetId}, ${formatAddr(inp.x)}, ${formatAddr(inp.y)}, ${formatAddr(inp.z)}, ${formatAddr(inp.offsetY)}, ${formatAddr(inp.radius)}, r0, r1, r2, r3)`);
      for (let i = 0; i <= 3; i++) lines.push(`out16(r${i})`);
    }
  }
  lines.push('loc:idle');
  lines.push('syn()');
  lines.push('jmp(to:idle)');
  lines.push('ext()');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------- Stage 5 spawn table

export function buildSpawnPackage(records) {
  if (!Array.isArray(records) || records.length === 0) throw new Error('Spawn package needs at least one record');
  if (records.length > 0xffff) throw new Error('Spawn record count exceeds u16');
  const headerBytes = SPAWN_HEADER_BYTES;
  const totalBytes = headerBytes + records.length * SPAWN_RECORD_BYTES + SPAWN_TRAILER.length;
  if (totalBytes > 0xffff) throw new Error('Spawn package exceeds u16 length');
  const buf = Buffer.alloc(totalBytes);
  buf.write(SPAWN_MAGIC, 0, 'ascii');
  buf.writeUInt8(SPAWN_VERSION, 4);
  buf.writeUInt8(0, 5);
  buf.writeUInt16LE(records.length, 6);
  let p = headerBytes;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    for (const [field, value, min, max] of [
      ['type', r.typeId, 0, 0xff],
      ['yaw', r.yawByte, 0, 0xff],
      ['act', r.actMask, 0, 0xff],
      ['param', r.param, 0, 0xff],
    ]) {
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`Spawn record ${i} ${field}=${value} out of byte range`);
      }
      buf.writeUInt8(value, p++);
    }
    for (let a = 0; a < 3; a++) {
      const value = r.positionRawQ88[a];
      if (!Number.isInteger(value) || value < -32768 || value > 32767) {
        throw new Error(`Spawn record ${i} axis ${a}=${value} out of i16 range`);
      }
      buf.writeInt16LE(value, p);
      p += 2;
    }
  }
  buf.write(SPAWN_TRAILER, totalBytes - SPAWN_TRAILER.length, 'ascii');
  return {
    bytes: buf,
    headerBytes,
    recordBytes: SPAWN_RECORD_BYTES,
    recordCount: records.length,
    totalBytes,
  };
}

export function decodeSpawnPackage(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < SPAWN_HEADER_BYTES + SPAWN_TRAILER.length) {
    throw new Error('Spawn package too short: ' + buf.length);
  }
  const magic = buf.toString('ascii', 0, 4);
  if (magic !== SPAWN_MAGIC) throw new Error('Invalid spawn package magic: ' + magic);
  const version = buf.readUInt8(4);
  if (version !== SPAWN_VERSION) throw new Error('Unsupported spawn package version: ' + version);
  const reserved = buf.readUInt8(5);
  if (reserved !== 0) throw new Error('Spawn package header reserved field not zero');
  const recordCount = buf.readUInt16LE(6);
  const trailer = buf.toString('ascii', buf.length - 4, buf.length);
  if (trailer !== SPAWN_TRAILER) throw new Error('Invalid spawn package trailer: ' + trailer);
  const expectedBytes = SPAWN_HEADER_BYTES + recordCount * SPAWN_RECORD_BYTES + SPAWN_TRAILER.length;
  if (buf.length !== expectedBytes) {
    throw new Error(`Spawn package length ${buf.length} != expected ${expectedBytes}`);
  }
  const records = [];
  let p = SPAWN_HEADER_BYTES;
  for (let i = 0; i < recordCount; i++) {
    const type = buf.readUInt8(p);
    const yaw = buf.readUInt8(p + 1);
    const act = buf.readUInt8(p + 2);
    const param = buf.readUInt8(p + 3);
    const x = buf.readInt16LE(p + 4);
    const y = buf.readInt16LE(p + 6);
    const z = buf.readInt16LE(p + 8);
    records.push({ type, yaw, act, param, x, y, z });
    p += SPAWN_RECORD_BYTES;
  }
  if (p !== buf.length - SPAWN_TRAILER.length) throw new Error('Spawn record table does not reach trailer');
  return { magic, version, reserved, recordCount, totalBytes: buf.length, trailer, records };
}

function cameraViewForProjection(camera) {
  return {
    positionRawQ88: [Math.round(camera.x * 256), Math.round(camera.y * 256), Math.round(camera.z * 256)],
    yaw: camera.yaw,
    pitch: camera.pitch,
    fov: camera.fov,
  };
}

export function projectSm64Point(camera, sm64Position) {
  const raw = camera.positionRawQ88 || [
    Math.round(camera.position[0] * 256),
    Math.round(camera.position[1] * 256),
    Math.round(camera.position[2] * 256),
  ];
  const cx = raw[0] / 256, cy = raw[1] / 256, cz = raw[2] / 256;
  const yaw = (camera.yaw & 255) / 256 * Math.PI * 2;
  let pitchUnits = camera.pitch;
  if (pitchUnits >= 128) pitchUnits -= 256;
  const pitch = pitchUnits / 256 * Math.PI * 2;
  const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const v00 = cyaw, v01 = 0, v02 = -syaw;
  const v10 = -sp * syaw, v11 = cp, v12 = -sp * cyaw;
  const v20 = cp * syaw, v21 = sp, v22 = cp * cyaw;
  const focal = 128 / Math.tan((camera.fov * Math.PI / 180) / 2);
  const wx = sm64Position[0] / 512, wy = sm64Position[1] / 512, wz = sm64Position[2] / 512;
  const dx = wx - cx, dy = wy - cy, dz = wz - cz;
  const vx = v00 * dx + v01 * dy + v02 * dz;
  const vy = v10 * dx + v11 * dy + v12 * dz;
  const vz = v20 * dx + v21 * dy + v22 * dz;
  const floatingX = 128 + focal * vx / vz;
  const floatingY = 128 - focal * vy / vz;
  return {
    viewX: vx, viewY: vy, viewZ: vz,
    floatingX, floatingY,
    screenX: Math.round(floatingX),
    screenY: Math.round(floatingY),
    visible: vz >= 0.0625 && floatingX >= 1 && floatingX <= 254 && floatingY >= 1 && floatingY <= 254,
  };
}

function buildSpawnProbeSelection(records) {
  const selected = [];
  const spawn = records.find((r) => r.typeKey === 'SPAWN');
  if (!spawn) throw new Error('No SPAWN record for spawn probe');
  selected.push({ name: 'spawn', record: spawn });
  let redIndex = 0;
  for (const r of records) {
    if (r.typeKey !== 'RED_COIN') continue;
    redIndex++;
    selected.push({ name: `red_coin_${redIndex}`, record: r });
  }
  const hiddenStar = records.find((r) => r.typeKey === 'HIDDEN_RED_COIN_STAR');
  if (!hiddenStar) throw new Error('No HIDDEN_RED_COIN_STAR record for spawn probe');
  selected.push({ name: 'hidden_red_coin_star', record: hiddenStar });
  return selected;
}

function buildSpawnProbeManifest(records, spawnPackage) {
  const selected = buildSpawnProbeSelection(records);
  const headerExpected = [...spawnPackage.subarray(0, SPAWN_HEADER_BYTES)];
  const cases = [];
  const expected = [...headerExpected];
  const headerCase = {
    name: 'header', offset: 0, length: SPAWN_HEADER_BYTES,
    expected: headerExpected,
  };
  for (const { name, record } of selected) {
    const offset = SPAWN_HEADER_BYTES + record.index * SPAWN_RECORD_BYTES;
    const bytes = [...spawnPackage.subarray(offset, offset + SPAWN_RECORD_BYTES)];
    cases.push({
      name, recordIndex: record.index, typeKey: record.typeKey,
      offset, length: SPAWN_RECORD_BYTES, expected: bytes,
    });
    expected.push(...bytes);
  }
  return {
    headerCase,
    cases,
    expected,
    outputCount: expected.length,
    outputBytes: expected.length,
    selectedRecordIndices: selected.map((s) => s.record.index),
  };
}

function buildSpawnProbeScript(options) {
  const {
    spawnBase, spawnBytes, selectedRecordIndices,
  } = options;
  const lines = [];
  lines.push('; Bob-omb Battlefield spawn table probe (generated; do not edit by hand)');
  lines.push('; Loads spawn package bank 3 and logs the header + selected 10-byte records as bytes');
  lines.push('ramh16(' + RAM_ROWS + ')');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('romb(3)');
  lines.push(`ipt16(0u16, ${formatAddr(spawnBase)}, ${formatAddr(spawnBytes)})`);
  lines.push('var addr:u16 = 0u16');
  lines.push('var one:u16 = 1u16');
  lines.push('var b = 0');
  const emitRun = (startAddress, count) => {
    lines.push(`addr = ${formatAddr(startAddress)}`);
    for (let i = 0; i < count; i++) {
      lines.push('ret16(addr, b)');
      lines.push('out(b)');
      if (i + 1 < count) lines.push('add16(addr, one, addr)');
    }
  };
  emitRun(spawnBase, SPAWN_HEADER_BYTES);
  for (const index of selectedRecordIndices) {
    const offset = SPAWN_HEADER_BYTES + index * SPAWN_RECORD_BYTES;
    emitRun(spawnBase + offset, SPAWN_RECORD_BYTES);
  }
  lines.push('loc:idle');
  lines.push('syn()');
  lines.push('jmp(to:idle)');
  lines.push('ext()');
  return lines.join('\n') + '\n';
}

function buildSpawnMarkers(records, markerCamera) {
  const camera = cameraViewForProjection(markerCamera);
  const selections = [];
  const spawn = records.find((r) => r.typeKey === 'SPAWN');
  if (!spawn) throw new Error('No spawn record for marker');
  selections.push({ name: 'spawn', record: spawn, color: [0, 255, 0] });
  for (const r of records.filter((x) => x.typeKey === 'RED_COIN')) {
    selections.push({ name: `red_coin_${r.index}`, record: r, color: [255, 0, 0] });
  }
  const hidden = records.find((r) => r.typeKey === 'HIDDEN_RED_COIN_STAR');
  if (!hidden) throw new Error('No hidden red coin star record for marker');
  selections.push({ name: 'hidden_red_coin_star', record: hidden, color: [255, 255, 0] });
  const markers = selections.map(({ name, record, color }) => {
    const p = projectSm64Point(camera, record.positionSm64);
    if (!p.visible) {
      throw new Error(`MVP marker ${name} record ${record.index} is off-screen in marker camera (${p.screenX},${p.screenY},z=${p.viewZ})`);
    }
    const cx = p.screenX, cy = p.screenY;
    return {
      name,
      recordIndex: record.index,
      typeKey: record.typeKey,
      color,
      screenX: cx,
      screenY: cy,
      pixels: [[cx, cy], [cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]],
      viewZ: p.viewZ,
    };
  });
  return markers;
}

function buildMarkerScript(options) {
  const { markers, camera } = options;
  const lines = [];
  lines.push('; Bob-omb Battlefield MVP placement marker overlay (generated; do not edit by hand)');
  lines.push(`; Run after ${'bobomb_spawn_view.bs'} (markers camera fov ${camera.fov}) without clearing the 2D canvas.`);
  lines.push('; Draws 5-pixel crosses: spawn green, red coins red, hidden red-coin star yellow.');
  lines.push('ramh16(' + RAM_ROWS + ')');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('var mcx = 0');
  lines.push('var mcy = 0');
  lines.push('var mlx = 0');
  lines.push('var mrx = 0');
  lines.push('var mty = 0');
  lines.push('var mby = 0');
  lines.push('loc:frame');
  let currentColor = null;
  for (const m of markers) {
    const key = m.color.join(',');
    if (key !== currentColor) {
      lines.push(`rgb(${m.color[0]}, ${m.color[1]}, ${m.color[2]})`);
      currentColor = key;
    }
    lines.push(`mcx = ${m.screenX}`);
    lines.push(`mcy = ${m.screenY}`);
    lines.push('mlx = mcx');
    lines.push('dec(mlx)');
    lines.push('mrx = mcx');
    lines.push('inc(mrx)');
    lines.push('mty = mcy');
    lines.push('dec(mty)');
    lines.push('mby = mcy');
    lines.push('inc(mby)');
    lines.push('pnt(mcx, mcy)');
    lines.push('pnt(mlx, mcy)');
    lines.push('pnt(mrx, mcy)');
    lines.push('pnt(mcx, mty)');
    lines.push('pnt(mcx, mby)');
  }
  lines.push('syn()');
  lines.push('jmp(to:frame)');
  lines.push('ext()');
  return lines.join('\n') + '\n';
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
    markers: cameraView(MARKER_CAMERA),
  };

  // Stage 4: parse collision sources, prop placements and build the bank 2
  // collision package + deterministic query probe expectations.
  const surfaceTerrainsRel = 'include/surface_terrains.h';
  const surfaceDefines = parseSurfaceTerrainDefines(readText(path.join(decompDir, surfaceTerrainsRel)));
  const collisionSourceSpecs = [
    {
      key: 'area1', relPath: 'levels/bob/areas/1/collision.inc.c', symbol: 'bob_seg7_collision_level',
      expected: { vertexCount: 570, triangleCount: 1060, groupCount: 11, specialCount: 17 },
    },
    {
      key: 'seesawPlatform', relPath: 'levels/bob/seesaw_platform/collision.inc.c', symbol: 'bob_seg7_collision_bridge',
      expected: { vertexCount: 8, triangleCount: 12, groupCount: 1, specialCount: 0 },
    },
    {
      key: 'grateDoor', relPath: 'levels/bob/grate_door/collision.inc.c', symbol: 'bob_seg7_collision_gate',
      expected: { vertexCount: 15, triangleCount: 14, groupCount: 1, specialCount: 0 },
    },
    {
      key: 'chainChompGate', relPath: 'levels/bob/chain_chomp_gate/collision.inc.c', symbol: 'bob_seg7_collision_chain_chomp_gate',
      expected: { vertexCount: 4, triangleCount: 2, groupCount: 1, specialCount: 0 },
    },
  ];
  const parsedCollision = {};
  const usedSurfaceTypesByCode = new Map();
  for (const spec of collisionSourceSpecs) {
    const parsed = parseCollisionSource(
      readText(path.join(decompDir, spec.relPath)),
      spec.relPath,
      spec.symbol,
      surfaceDefines,
      spec.expected
    );
    parsedCollision[spec.key] = parsed;
    for (const group of parsed.groups) {
      usedSurfaceTypesByCode.set(group.type, group.typeName);
    }
  }
  const propPlacements = parseMapPropPlacements(readText(path.join(decompDir, 'levels/bob/script.c')));
  const collisionDatasetDefs = [
    {
      id: 0, name: 'area1', kind: 'map', flags: 0, symbol: 'bob_seg7_collision_level',
      source: 'levels/bob/areas/1/collision.inc.c', parsed: parsedCollision.area1,
    },
    {
      id: 1, name: 'seesaw_local', kind: 'local', flags: 2, symbol: 'bob_seg7_collision_bridge',
      source: 'levels/bob/seesaw_platform/collision.inc.c', parsed: parsedCollision.seesawPlatform,
    },
    {
      id: 2, name: 'grate_local', kind: 'local', flags: 2, symbol: 'bob_seg7_collision_gate',
      source: 'levels/bob/grate_door/collision.inc.c', parsed: parsedCollision.grateDoor,
    },
    {
      id: 3, name: 'chain_chomp_gate_local', kind: 'local', flags: 2, symbol: 'bob_seg7_collision_chain_chomp_gate',
      source: 'levels/bob/chain_chomp_gate/collision.inc.c', parsed: parsedCollision.chainChompGate,
    },
    {
      id: 4, name: 'seesaw_placed', kind: 'placed', flags: 1, symbol: 'bob_seg7_collision_bridge',
      source: 'levels/bob/seesaw_platform/collision.inc.c', parsed: parsedCollision.seesawPlatform,
      placement: propPlacements.seesawPlatform,
    },
    {
      id: 5, name: 'grate_placed', kind: 'placed', flags: 1, symbol: 'bob_seg7_collision_gate',
      source: 'levels/bob/grate_door/collision.inc.c', parsed: parsedCollision.grateDoor,
      placement: propPlacements.grateDoor,
    },
    {
      id: 6, name: 'chain_chomp_gate_placed', kind: 'placed', flags: 1, symbol: 'bob_seg7_collision_chain_chomp_gate',
      source: 'levels/bob/chain_chomp_gate/collision.inc.c', parsed: parsedCollision.chainChompGate,
      placement: propPlacements.chainChompGate,
    },
  ];
  const rawCollisionDatasets = collisionDatasetDefs.map((def) => {
    const sourceVerts = def.parsed.vertices;
    const worldVerts = def.placement
      ? sourceVerts.map((v) => transformPlacementVertex(v, def.placement))
      : sourceVerts;
    const vertices = worldVerts.map((v) => ({
      x: quantizeQ88(v.x),
      y: quantizeQ88(v.y),
      z: quantizeQ88(v.z),
    }));
    const triangles = def.parsed.triangles.map((t) => ({
      v0: t.v0,
      v1: t.v1,
      v2: t.v2,
      type: t.type & 0xff,
      flags: Collision.gameplayFlagsForType(t.type) & 0xff,
    }));
    return {
      id: def.id,
      name: def.name,
      kind: def.kind,
      flags: def.flags,
      symbol: def.symbol,
      source: def.source,
      ...(def.placement ? { placement: placementManifest(def.placement) } : {}),
      vertices,
      triangles,
    };
  });
  const collisionPackageResult = buildCollisionPackage(rawCollisionDatasets);
  const collisionPackage = collisionPackageResult.bytes;
  const decodedCollision = decodeCollisionPackage(collisionPackage);
  if (decodedCollision.datasetCount !== rawCollisionDatasets.length) {
    throw new Error(`Collision package dataset count ${decodedCollision.datasetCount} != ${rawCollisionDatasets.length}`);
  }
  if (decodedCollision.dataStart !== collisionPackageResult.dataStart ||
      decodedCollision.totalBytes !== collisionPackage.length) {
    throw new Error('Collision package header/layout mismatch after decode');
  }
  for (let i = 0; i < rawCollisionDatasets.length; i++) {
    const exp = rawCollisionDatasets[i];
    const got = decodedCollision.datasets[i];
    const dir = collisionPackageResult.directory[i];
    if (got.id !== exp.id || got.id !== i || got.flags !== exp.flags ||
        got.vertexCount !== exp.vertices.length || got.triangleCount !== exp.triangles.length ||
        got.vertexOffset !== dir.vertexOffset || got.triangleOffset !== dir.triangleOffset) {
      throw new Error(`Collision package directory mismatch for dataset ${exp.name}`);
    }
    for (let v = 0; v < exp.vertices.length; v++) {
      const a = exp.vertices[v];
      const b = got.vertices[v];
      if (a.x !== b[0] || a.y !== b[1] || a.z !== b[2]) {
        throw new Error(`Collision package vertex ${v} mismatch for dataset ${exp.name}`);
      }
    }
    for (let t = 0; t < exp.triangles.length; t++) {
      const a = exp.triangles[t];
      const b = got.triangles[t];
      if (a.v0 !== b.v0 || a.v1 !== b.v1 || a.v2 !== b.v2 ||
          a.type !== b.type || a.flags !== b.flags) {
        throw new Error(`Collision package triangle ${t} mismatch for dataset ${exp.name}`);
      }
    }
  }
  const builtCollisionDatasets = decodedCollision.datasets.map((ds) => Collision.buildDataset(ds.vertices, ds.triangles));
  const probeCases = COLLISION_PROBE_CASES.map((c) => buildProbeCaseManifest(c, builtCollisionDatasets));
  for (const c of probeCases) c.datasetName = collisionDatasetDefs[c.datasetId].name;
  const probeExpected = probeCases.flatMap((c) => c.expected);
  if (probeExpected.length !== 42) {
    throw new Error(`Collision probe expected value count ${probeExpected.length} != 42`);
  }
  const collisionDatasetsManifest = rawCollisionDatasets.map((ds, i) => {
    const dec = decodedCollision.datasets[i];
    const dir = collisionPackageResult.directory[i];
    const built = builtCollisionDatasets[i];
    const vertexBytes = dec.vertexCount * COLLISION_VERTEX_BYTES;
    const triangleBytes = dec.triangleCount * COLLISION_TRIANGLE_BYTES;
    const vertexTable = collisionPackage.subarray(dir.vertexOffset, dir.vertexOffset + vertexBytes);
    const triangleTable = collisionPackage.subarray(dir.triangleOffset, dir.triangleOffset + triangleBytes);
    return {
      id: ds.id,
      name: ds.name,
      kind: ds.kind,
      symbol: ds.symbol,
      source: ds.source,
      ...(ds.placement ? { placement: ds.placement } : {}),
      vertexCount: dec.vertexCount,
      triangleCount: dec.triangleCount,
      vertexOffset: dec.vertexOffset,
      triangleOffset: dec.triangleOffset,
      flags: dec.flags,
      bytes: { vertices: vertexBytes, triangles: triangleBytes },
      vertexTableSha256: sha256(vertexTable),
      triangleTableSha256: sha256(triangleTable),
      stats: {
        surfaces: built.surfaces.length,
        floors: built.stats.floors,
        ceils: built.stats.ceils,
        walls: built.stats.walls,
        skippedTriangles: built.skippedTriangles,
        refs: built.refCount,
      },
    };
  });
  const surfaceTypesManifest = Object.fromEntries(
    [...usedSurfaceTypesByCode.entries()]
      .sort((a, b) => (a[0] - b[0]) || a[1].localeCompare(b[1]))
      .map(([code, name]) => [name, code])
  );
  const specialObjectsByPreset = {};
  for (const obj of parsedCollision.area1.specials) {
    specialObjectsByPreset[obj.preset] = (specialObjectsByPreset[obj.preset] || 0) + 1;
  }
  const specialObjectsManifest = {
    count: parsedCollision.area1.specials.length,
    byPreset: Object.fromEntries(Object.entries(specialObjectsByPreset).sort((a, b) => a[0].localeCompare(b[0]))),
    objects: parsedCollision.area1.specials.map((o) => ({ preset: o.preset, position: o.position.slice() })),
  };
  const collisionTotals = {
    sourceVertices: collisionSourceSpecs.reduce((s, spec) => s + parsedCollision[spec.key].vertices.length, 0),
    sourceTriangles: collisionSourceSpecs.reduce((s, spec) => s + parsedCollision[spec.key].triangles.length, 0),
    quantizedVertexBytes: decodedCollision.datasets.reduce((s, ds) => s + ds.vertexCount * COLLISION_VERTEX_BYTES, 0),
    quantizedTriangleBytes: decodedCollision.datasets.reduce((s, ds) => s + ds.triangleCount * COLLISION_TRIANGLE_BYTES, 0),
    packageBytes: collisionPackage.length,
    datasets: decodedCollision.datasets.length,
  };
  const collisionSourceFiles = [...collisionSourceSpecs.map((s) => s.relPath), surfaceTerrainsRel];
  const collisionSourceHashes = assetSourceHashes(decompDir, collisionSourceFiles);

  // Stage 5: parse every placement (spawn, 88 macro objects, 30 scripted
  // objects, 7 warp nodes, 17 bubble trees, 3 trajectories) and build the
  // BSROM bank 3 spawn table + probe/marker programs.
  const worldPlacements = parseWorldPlacements(decompDir, parsedCollision.area1);
  const placementRecords = worldPlacements.records;
  const spawnPackageResult = buildSpawnPackage(placementRecords);
  const spawnPackage = spawnPackageResult.bytes;
  const decodedSpawn = decodeSpawnPackage(spawnPackage);
  if (decodedSpawn.recordCount !== placementRecords.length) {
    throw new Error(`Spawn package record count ${decodedSpawn.recordCount} != ${placementRecords.length}`);
  }
  for (let i = 0; i < placementRecords.length; i++) {
    const a = placementRecords[i];
    const b = decodedSpawn.records[i];
    if (a.typeId !== b.type || a.yawByte !== b.yaw || a.actMask !== b.act || a.param !== b.param ||
        a.positionRawQ88[0] !== b.x || a.positionRawQ88[1] !== b.y || a.positionRawQ88[2] !== b.z) {
      throw new Error(`Spawn package record ${i} mismatch after decode`);
    }
  }
  const spawnProbeManifest = buildSpawnProbeManifest(placementRecords, spawnPackage);
  const spawnMarkers = buildSpawnMarkers(placementRecords, MARKER_CAMERA);
  const spawnSourceFiles = [
    'levels/bob/script.c', 'levels/bob/areas/1/macro.inc.c',
    'levels/bob/areas/1/trajectory.inc.c', 'levels/bob/areas/1/collision.inc.c',
    'levels/bob/leveldata.c', 'include/macro_presets.h', 'include/macro_presets.inc.c',
    'include/object_constants.h', 'include/dialog_ids.h', 'include/model_ids.h',
    'include/behavior_data.h', 'src/game/level_update.h',
  ];
  const spawnSourceHashes = assetSourceHashes(decompDir, spawnSourceFiles);

  // Compile overview + spawn + collision probe + spawn probe + marker scripts
  // and converge payload base so no program overlaps any data bank in RAM.
  const buildDraft = (payloadBytesForDraft) => ({
    skyColor,
    fog: fogManifest,
    slots: slotsManifest,
    payload: { bytes: payloadBytesForDraft },
    bsrom: {
      bank0Bytes: textureResult.bank0.length,
      bank1Bytes: payloadBytesForDraft,
      bank3Bytes: spawnPackage.length,
    },
    models: modelManifest,
  });
  let payloadBase = 2048;
  let collisionBase = align256(payloadBase + payload.length);
  let spawnBase = align256(collisionBase + collisionPackage.length);
  let overviewScript = '';
  let spawnScript = '';
  let probeScript = '';
  let spawnProbeScript = '';
  let spawnViewScript = '';
  let markerScript = '';
  let overviewCompiled = null;
  let spawnCompiled = null;
  let probeCompiled = null;
  let spawnProbeCompiled = null;
  let spawnViewCompiled = null;
  let markerCompiled = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    collisionBase = align256(payloadBase + payload.length);
    spawnBase = align256(collisionBase + collisionPackage.length);
    const draft = buildDraft(payload.length);
    overviewScript = buildRenderScript(draft, payloadBase, cameraViews.overview);
    spawnScript = buildRenderScript(draft, payloadBase, cameraViews.spawn);
    probeScript = buildCollisionProbeScript({
      payloadBase,
      payloadBytes: payload.length,
      collisionBase,
      collisionBytes: collisionPackage.length,
      datasets: collisionDatasetsManifest,
      cases: probeCases,
    });
    spawnProbeScript = buildSpawnProbeScript({
      spawnBase,
      spawnBytes: spawnPackage.length,
      selectedRecordIndices: spawnProbeManifest.selectedRecordIndices,
    });
    spawnViewScript = buildRenderScript(draft, payloadBase, cameraViews.markers);
    markerScript = buildMarkerScript({
      markers: spawnMarkers,
      camera: cameraViews.markers,
    });
    const compileNamed = async (name, source) => {
      try { return await assembleBscript(source); }
      catch (err) { throw new Error(`${name} script compile failed: ${err.message}`); }
    };
    overviewCompiled = await compileNamed('overview', overviewScript);
    spawnCompiled = await compileNamed('spawn', spawnScript);
    probeCompiled = await compileNamed('collision probe', probeScript);
    spawnProbeCompiled = await compileNamed('spawn probe', spawnProbeScript);
    spawnViewCompiled = await compileNamed('spawn view', spawnViewScript);
    markerCompiled = await compileNamed('spawn markers', markerScript);
    const maxBytes = Math.max(
      overviewCompiled.bytes.length,
      spawnCompiled.bytes.length,
      probeCompiled.bytes.length,
      spawnProbeCompiled.bytes.length,
      spawnViewCompiled.bytes.length,
      markerCompiled.bytes.length
    );
    if (maxBytes <= payloadBase - 256) break;
    payloadBase = align256(maxBytes + 256);
  }
  collisionBase = align256(payloadBase + payload.length);
  spawnBase = align256(collisionBase + collisionPackage.length);
  const compiledList = [overviewCompiled, spawnCompiled, probeCompiled, spawnProbeCompiled, spawnViewCompiled, markerCompiled];
  const maxCompiledBytes = Math.max(...compiledList.map((c) => (c ? c.bytes.length : 0)));
  if (compiledList.some((c) => !c) || maxCompiledBytes > payloadBase - 256) {
    throw new Error('Could not place generated overview/spawn/probe/spawn-probe/spawn-view/marker programs below payload base');
  }

  // Add absolute RAM addresses after payloadBase/collisionBase are fixed.
  for (const s of slotsManifest) {
    s.addresses.ramVertex = payloadBase + s.addresses.vertexOffset;
    s.addresses.ramTriangle = payloadBase + s.addresses.triangleOffset;
    s.addresses.ramUv = s.addresses.uvOffset == null ? null : payloadBase + s.addresses.uvOffset;
  }
  for (const ds of collisionDatasetsManifest) {
    ds.ramVertex = collisionBase + ds.vertexOffset;
    ds.ramTriangle = collisionBase + ds.triangleOffset;
  }

  const payloadBytes = payload.length;
  const collisionBytes = collisionPackage.length;
  const spawnBytes = spawnPackage.length;
  if (payloadBytes > 65535) throw new Error('Geometry payload ' + payloadBytes + ' exceeds 16-bit IPT16 length');
  if (collisionBytes > 65535) throw new Error('Collision package ' + collisionBytes + ' exceeds 16-bit IPT16 length');
  if (spawnBytes > 65535) throw new Error('Spawn package ' + spawnBytes + ' exceeds 16-bit IPT16 length');
  const requiredRamBytes = spawnBase + spawnBytes + RUNTIME_RESERVE_BYTES;
  if (requiredRamBytes > RAM_BYTES) {
    throw new Error(`RAM budget exceeded: ${requiredRamBytes} > ${RAM_BYTES} bytes`);
  }

  // Stage 6 first playable vertical slice: a larger generated program with its
  // own RAM layout (payload/collision/spawn are reloaded at higher addresses so
  // the legacy Stage 3-5 scripts and frozen hashes stay unchanged).
  const playCollisionSpecs = PLAY_COLLISION_DATASET_IDS.map((datasetId) => {
    const ds = collisionDatasetsManifest.find((d) => d.id === datasetId);
    if (!ds) throw new Error(`Missing play collision dataset id ${datasetId}`);
    if (datasetId > 7) throw new Error(`Play collision dataset id ${datasetId} exceeds COLDEF slot 7`);
    return { slot: datasetId, dataset: ds };
  });
  const playMapSlots = slotsManifest.filter((s) => s.model === MAP_MODEL);
  const playBuildForBase = (playPayloadBase) => {
    const playCollisionBase = align256(playPayloadBase + payload.length);
    const playSpawnBase = align256(playCollisionBase + collisionPackage.length);
    const playMeshBase = align256(playSpawnBase + spawnPackage.length);
    const source = buildPlayProgram({
      mapSlots: playMapSlots,
      payloadBase: playPayloadBase,
      collisionBase: playCollisionBase,
      spawnBase: playSpawnBase,
      payloadBytes: payload.length,
      collisionBytes: collisionPackage.length,
      spawnBytes: spawnPackage.length,
      collisionSlots: playCollisionSpecs,
      meshBase: playMeshBase,
      skyColor,
      fog: fogManifest,
      spawnRecordIndex: 0,
      physics: PLAY_PHYSICS_DEFAULTS,
      debugTelemetry: true,
    });
    return { source, playCollisionBase, playSpawnBase, playMeshBase };
  };
  let playPayloadBase = 4096;
  let playCollisionBase = 0;
  let playSpawnBase = 0;
  let playMeshBase = 0;
  let playScript = '';
  let playCompiled = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    const built = playBuildForBase(playPayloadBase);
    playScript = built.source;
    playCollisionBase = built.playCollisionBase;
    playSpawnBase = built.playSpawnBase;
    playMeshBase = built.playMeshBase;
    try { playCompiled = await assembleBscript(playScript); }
    catch (err) { throw new Error('play script compile failed: ' + err.message); }
    if (playCompiled.bytes.length <= playPayloadBase - PLAY_BUMP_BYTES) break;
    playPayloadBase = align256(playCompiled.bytes.length + PLAY_BUMP_BYTES);
  }
  if (!playCompiled || playCompiled.bytes.length > playPayloadBase - PLAY_BUMP_BYTES) {
    throw new Error('Could not place play program below its payload base');
  }
  const playRequiredBytes = playMeshBase + PLAYER_MESH_BYTES + RUNTIME_RESERVE_BYTES;
  if (playRequiredBytes > RAM_BYTES) {
    throw new Error(`Play RAM budget exceeded: ${playRequiredBytes} > ${RAM_BYTES} bytes`);
  }
  const playCollisionSlotsManifest = playCollisionSpecs.map((spec) => ({
    slot: spec.slot,
    datasetId: spec.dataset.id,
    datasetName: spec.dataset.name,
    vertexOffset: spec.dataset.vertexOffset,
    triangleOffset: spec.dataset.triangleOffset,
    vertexCount: spec.dataset.vertexCount,
    triangleCount: spec.dataset.triangleCount,
  }));

  // Build BSROM and outputs.
  const banks = new Map();
  banks.set(0, textureResult.bank0);
  banks.set(1, payload);
  banks.set(2, collisionPackage);
  banks.set(3, spawnPackage);
  const bsromText = writeBsrom(banks);
  const bsromBytes = Buffer.from(bsromText, 'utf8');

  // Rebuild all five scripts with final absolute addresses included in manifest draft.
  const finalDraft = buildDraft(payloadBytes);
  overviewScript = buildRenderScript(finalDraft, payloadBase, cameraViews.overview);
  spawnScript = buildRenderScript(finalDraft, payloadBase, cameraViews.spawn);
  probeScript = buildCollisionProbeScript({
    payloadBase,
    payloadBytes,
    collisionBase,
    collisionBytes,
    datasets: collisionDatasetsManifest,
    cases: probeCases,
  });
  spawnProbeScript = buildSpawnProbeScript({
    spawnBase,
    spawnBytes,
    selectedRecordIndices: spawnProbeManifest.selectedRecordIndices,
  });
  spawnViewScript = buildRenderScript(finalDraft, payloadBase, cameraViews.markers);
  markerScript = buildMarkerScript({
    markers: spawnMarkers,
    camera: cameraViews.markers,
  });
  const compileFinal = async (name, source) => {
    try { return await assembleBscript(source); }
    catch (err) { throw new Error(`${name} final script compile failed: ${err.message}`); }
  };
  overviewCompiled = await compileFinal('overview', overviewScript);
  spawnCompiled = await compileFinal('spawn', spawnScript);
  probeCompiled = await compileFinal('collision probe', probeScript);
  spawnProbeCompiled = await compileFinal('spawn probe', spawnProbeScript);
  spawnViewCompiled = await compileFinal('spawn view', spawnViewScript);
  markerCompiled = await compileFinal('spawn markers', markerScript);
  const finalMaxBytes = Math.max(
    overviewCompiled.bytes.length,
    spawnCompiled.bytes.length,
    probeCompiled.bytes.length,
    spawnProbeCompiled.bytes.length,
    spawnViewCompiled.bytes.length,
    markerCompiled.bytes.length
  );
  if (finalMaxBytes > payloadBase - 256) {
    throw new Error('Final generated programs do not fit below payload base');
  }

  const outputFiles = {
    bs: 'bobomb_map.bs',
    spawnBs: 'bobomb_map_spawn.bs',
    probeBs: 'bobomb_collision_probe.bs',
    spawnProbeBs: 'bobomb_spawn_probe.bs',
    spawnViewBs: 'bobomb_spawn_view.bs',
    spawnMarkersBs: 'bobomb_spawn_markers.bs',
    playBs: 'bobomb_play.bs',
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
    probe: {
      file: outputFiles.probeBs,
      ramRows: RAM_ROWS,
      ramBytes: RAM_BYTES,
      payloadBase,
      collisionBase,
      compiledBytes: probeCompiled.bytes.length,
      scriptBytes: Buffer.byteLength(probeScript, 'utf8'),
      sha256: sha256(probeScript),
      compiledSha256: sha256(probeCompiled.bytes),
    },
    spawnProbe: {
      file: outputFiles.spawnProbeBs,
      ramRows: RAM_ROWS,
      ramBytes: RAM_BYTES,
      payloadBase,
      spawnBase,
      compiledBytes: spawnProbeCompiled.bytes.length,
      scriptBytes: Buffer.byteLength(spawnProbeScript, 'utf8'),
      sha256: sha256(spawnProbeScript),
      compiledSha256: sha256(spawnProbeCompiled.bytes),
    },
    spawnView: makeProgram(outputFiles.spawnViewBs, 'markers', spawnViewScript, spawnViewCompiled),
    spawnMarkers: {
      file: outputFiles.spawnMarkersBs,
      camera: 'markers',
      overlayOf: outputFiles.spawnViewBs,
      ramRows: RAM_ROWS,
      ramBytes: RAM_BYTES,
      compiledBytes: markerCompiled.bytes.length,
      scriptBytes: Buffer.byteLength(markerScript, 'utf8'),
      sha256: sha256(markerScript),
      compiledSha256: sha256(markerCompiled.bytes),
    },
    play: {
      file: outputFiles.playBs,
      mode: 'first-playable-vertical-slice',
      ramRows: RAM_ROWS,
      ramBytes: RAM_BYTES,
      payloadBase: playPayloadBase,
      collisionBase: playCollisionBase,
      spawnBase: playSpawnBase,
      meshBase: playMeshBase,
      playerSlot: PLAYER_SLOT,
      meshBytes: PLAYER_MESH_BYTES,
      collisionSlots: playCollisionSlotsManifest,
      compiledBytes: playCompiled.bytes.length,
      scriptBytes: Buffer.byteLength(playScript, 'utf8'),
      sha256: sha256(playScript),
      compiledSha256: sha256(playCompiled.bytes),
    },
  };

  const bound0 = assetSourceHashes(decompDir, [
    'assets.json', 'levels/bob/texture.inc.c', 'levels/bob/geo.c', 'levels/bob/leveldata.c',
    'levels/bob/level.yaml',
    'levels/bob/areas/1/geo.inc.c', 'levels/bob/script.c', 'levels/bob/areas/1/macro.inc.c',
    ...[1, 2, 3, 4, 5, 6].map((n) => `levels/bob/areas/1/${n}/model.inc.c`),
    ...(includeProps ? PROP_MODELS.flatMap((p) => [`levels/bob/${p}/geo.inc.c`, `levels/bob/${p}/model.inc.c`]) : []),
    ...collisionSourceFiles,
    ...spawnSourceFiles,
  ]);

  const manifest = {
    schema: 'bssembler-bobomb-map-manifest',
    version: 4,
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
    collision: {
      schema: 'bssembler-bobomb-collision',
      version: 1,
      package: {
        bytes: collisionPackage.length,
        bank: 2,
        romOffset: 0,
        magic: COLLISION_MAGIC,
        version: COLLISION_VERSION,
        datasetCount: decodedCollision.datasetCount,
        trailer: COLLISION_TRAILER,
        sha256: sha256(collisionPackage),
      },
      recordFormats: {
        vertexBytes: COLLISION_VERTEX_BYTES,
        triangleBytes: COLLISION_TRIANGLE_BYTES,
        descriptions: {
          header: 'bytes 0..3 "BCOL"; byte 4 version 1; byte 5 dataset count; bytes 6..7 reserved u16 0',
          directory: 'starts at byte 8; 16 bytes per dataset: u16 id, u16 vertexOffset, u16 vertexCount, u16 triangleOffset, u16 triangleCount, u16 flags, u32 reserved 0 (offsets relative to package start)',
          vertex: 'i16 LE x, i16 LE y, i16 LE z (Q8.8 raw)',
          triangle: 'u16 LE v0, u16 LE v1, u16 LE v2, u8 surface type, u8 gameplay flags',
          trailer: '4-byte ASCII "BEND" so BSROM trailing-zero trimming never shortens bank 2',
        },
      },
      quantization: COLLISION_QUANTIZATION,
      flags: COLLISION_FLAGS,
      grid: COLLISION_GRID,
      surfaceTypes: surfaceTypesManifest,
      sources: {
        filesSha256: collisionSourceHashes,
      },
      datasets: collisionDatasetsManifest,
      totals: collisionTotals,
      specialObjects: specialObjectsManifest,
      probe: {
        file: outputFiles.probeBs,
        program: 'programs.probe',
        datasetsDefined: decodedCollision.datasetCount,
        queryCounts: {
          floor: probeCases.filter((c) => c.kind === 'floor').length,
          ceil: probeCases.filter((c) => c.kind === 'ceil').length,
          wall: probeCases.filter((c) => c.kind === 'wall').length,
        },
        outputCount: probeExpected.length,
        outputBytes: probeExpected.length,
        expected: probeExpected,
        cases: probeCases,
      },
    },
    bsrom: {
      bank0Bytes: textureResult.bank0.length,
      bank0Sha256: sha256(textureResult.bank0),
      bank1Bytes: payload.length,
      bank1Sha256: sha256(payload),
      bank2Bytes: collisionPackage.length,
      bank2Sha256: sha256(collisionPackage),
      bank3Bytes: spawnPackage.length,
      bank3Sha256: sha256(spawnPackage),
      bytes: bsromBytes.length,
      sha256: sha256(bsromBytes),
      format: 'BSROM 1',
      banks: 4,
    },
    programs,
    program: programs.overview,
    budget: {
      limitBytes: RAM_BYTES,
      programBytes: Math.max(
        programs.overview.compiledBytes,
        programs.spawn.compiledBytes,
        programs.probe.compiledBytes,
        programs.spawnProbe.compiledBytes,
        programs.spawnView.compiledBytes,
        programs.spawnMarkers.compiledBytes
      ),
      overviewProgramBytes: programs.overview.compiledBytes,
      spawnProgramBytes: programs.spawn.compiledBytes,
      probeProgramBytes: programs.probe.compiledBytes,
      spawnProbeProgramBytes: programs.spawnProbe.compiledBytes,
      spawnViewProgramBytes: programs.spawnView.compiledBytes,
      spawnMarkersProgramBytes: programs.spawnMarkers.compiledBytes,
      playProgramBytes: programs.play.compiledBytes,
      payloadBase,
      payloadBytes,
      collisionBase,
      collisionBytes,
      spawnBase,
      spawnBytes,
      playPayloadBase,
      playCollisionBase,
      playSpawnBase,
      playMeshBase,
      playRequiredBytes,
      playHeadroomBytes: RAM_BYTES - playRequiredBytes,
      playOk: playRequiredBytes <= RAM_BYTES,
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
      spawnBankLimitBytes: ROM_BANK_SIZE,
      slotCountOk: slotsManifest.length <= MAX_SLOTS,
      textureBankOk: textureResult.bank0.length <= ROM_BANK_SIZE,
      payloadBankOk: payload.length <= ROM_BANK_SIZE,
      spawnBankOk: spawnPackage.length <= ROM_BANK_SIZE,
    },
    world: {
      spawn: {
        position: worldPlacements.spawnRecord.positionSm64,
        yawDegrees: worldPlacements.spawnRecord.sourceYawDegrees,
        yawByte: worldPlacements.spawnRecord.yawByte,
        recordIndex: worldPlacements.spawnRecord.index,
      },
      hiddenRedCoinStar: {
        position: worldPlacements.records.find((r) => r.typeKey === 'HIDDEN_RED_COIN_STAR').positionSm64,
        behavior: 'bhvHiddenRedCoinStar',
        recordIndex: worldPlacements.records.find((r) => r.typeKey === 'HIDDEN_RED_COIN_STAR').index,
      },
      redCoinIndices: worldPlacements.records.filter((r) => r.typeKey === 'RED_COIN').map((r) => r.index),
      categoryCounts: worldPlacements.crossChecks.categoryCounts,
      typeCounts: worldPlacements.crossChecks.typeCounts,
      crossChecks: worldPlacements.crossChecks,
    },
    placements: placementRecords,
    spawnTable: {
      schema: 'bssembler-bobomb-spawn',
      version: 1,
      package: {
        bytes: spawnPackage.length,
        bank: 3,
        romOffset: 0,
        magic: SPAWN_MAGIC,
        version: SPAWN_VERSION,
        recordCount: decodedSpawn.recordCount,
        headerBytes: SPAWN_HEADER_BYTES,
        recordBytes: SPAWN_RECORD_BYTES,
        trailer: SPAWN_TRAILER,
        sha256: sha256(spawnPackage),
      },
      recordFormats: {
        headerBytes: SPAWN_HEADER_BYTES,
        recordBytes: SPAWN_RECORD_BYTES,
        fieldOffsets: { type: 0, yaw: 1, act: 2, param: 3, x: 4, y: 6, z: 8 },
        descriptions: {
          header: 'bytes 0..3 "BSPN"; byte 4 version 1; byte 5 reserved 0; bytes 6..7 u16 LE record count',
          record: 'byte 0 type id; byte 1 yaw byte; byte 2 act mask; byte 3 param (SM64 oBhvParams2ndByte); bytes 4..9 three i16 LE Q8.8 x/y/z',
          trailer: '4-byte ASCII "BEND" so BSROM trailing-zero trimming never shortens bank 3',
        },
        correction: 'Stage 0 note pencilled in 8-byte records, but four metadata bytes + three i16 coordinates require 10 bytes; Stage 5 freezes 10-byte records.',
      },
      objectTypes: OBJECT_TYPES,
      counts: {
        total: placementRecords.length,
        category: worldPlacements.crossChecks.categoryCounts,
        type: worldPlacements.crossChecks.typeCounts,
      },
      objectType: {
        note: 'IDs 0..32 are stable; 28..32 are appended for Bob-omb source placements omitted from the Stage 0 draft table.',
        count: OBJECT_TYPES.length,
      },
      warps: worldPlacements.warps,
      trajectories: worldPlacements.trajectories,
      mario: worldPlacements.marioDef,
      crossChecks: worldPlacements.crossChecks,
      sources: { filesSha256: spawnSourceHashes },
      probe: {
        file: outputFiles.spawnProbeBs,
        program: 'programs.spawnProbe',
        outputCount: spawnProbeManifest.outputCount,
        outputBytes: spawnProbeManifest.outputBytes,
        header: spawnProbeManifest.headerCase,
        selectedRecordIndices: spawnProbeManifest.selectedRecordIndices,
        cases: spawnProbeManifest.cases,
        expected: spawnProbeManifest.expected,
      },
      markers: {
        file: outputFiles.spawnMarkersBs,
        program: 'programs.spawnMarkers',
        baseFile: outputFiles.spawnViewBs,
        baseProgram: 'programs.spawnView',
        overlayNote: 'run the spawnView map script first, then execute spawnMarkers without clearing the 2D canvas',
        camera: cameraViews.markers,
        markerCount: spawnMarkers.length,
        markers: spawnMarkers,
      },
      bases: {
        ramBase: spawnBase,
        bytes: spawnBytes,
      },
    },
    play: {
      file: outputFiles.playBs,
      program: 'programs.play',
      mode: 'first-playable-vertical-slice',
      bases: {
        payloadBase: playPayloadBase,
        collisionBase: playCollisionBase,
        spawnBase: playSpawnBase,
        meshBase: playMeshBase,
      },
      collisionSlots: playCollisionSlotsManifest,
      player: {
        placeholder: true,
        ...PLAYER_PLACEHOLDER_MESH,
      },
      spawn: {
        recordIndex: 0,
        recordBase: playSpawnBase + SPAWN_HEADER_BYTES,
        fields: { yaw: 1, x: 4, y: 6, z: 8 },
        yawByte: worldPlacements.spawnRecord.yawByte,
        positionRawQ88: worldPlacements.spawnRecord.positionRawQ88,
      },
      controls: { ...PLAY_CONTROLS },
      physics: { ...PLAY_PHYSICS_DEFAULTS },
      telemetry: {
        key: PLAY_CONTROLS.telemetry,
        count: PLAY_TELEMETRY_FIELDS.length,
        fields: [...PLAY_TELEMETRY_FIELDS],
      },
      budget: {
        programBytes: playCompiled.bytes.length,
        payloadBase: playPayloadBase,
        collisionBase: playCollisionBase,
        spawnBase: playSpawnBase,
        meshBase: playMeshBase,
        runtimeReserveBytes: RUNTIME_RESERVE_BYTES,
        requiredBytes: playRequiredBytes,
        headroomBytes: RAM_BYTES - playRequiredBytes,
        ok: playRequiredBytes <= RAM_BYTES,
      },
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
  const probeBsPath = path.join(outDir, outputFiles.probeBs);
  const spawnProbeBsPath = path.join(outDir, outputFiles.spawnProbeBs);
  const spawnViewBsPath = path.join(outDir, outputFiles.spawnViewBs);
  const spawnMarkersBsPath = path.join(outDir, outputFiles.spawnMarkersBs);
  const playBsPath = path.join(outDir, outputFiles.playBs);
  const bsromPath = path.join(outDir, outputFiles.bsrom);
  const manifestPath = path.join(outDir, outputFiles.manifest);
  fs.writeFileSync(bsromPath, bsromText, 'utf8');
  fs.writeFileSync(bsPath, overviewScript, 'utf8');
  fs.writeFileSync(spawnBsPath, spawnScript, 'utf8');
  fs.writeFileSync(probeBsPath, probeScript, 'utf8');
  fs.writeFileSync(spawnProbeBsPath, spawnProbeScript, 'utf8');
  fs.writeFileSync(spawnViewBsPath, spawnViewScript, 'utf8');
  fs.writeFileSync(spawnMarkersBsPath, markerScript, 'utf8');
  fs.writeFileSync(playBsPath, playScript, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  log('Bob-omb Battlefield map importer');
  log(`  ROM: ${romPath} (${rom.length} bytes, sha1 ${romSha1})`);
  log(`  slots: ${slotsManifest.length}/${MAX_SLOTS} (map ${manifest.counts.mapSlots}, props ${manifest.counts.propSlots}), excluded: ${excludedMaterials.length}`);
  log(`  triangles: ${manifest.counts.sourceTriangles} source -> ${manifest.counts.outputTriangles} output`);
  log(`  textures: ${textureResult.textureManifest.length} blocks, bank 0 ${textureResult.bank0.length} bytes`);
  log(`  sky: flat rgb(${skyColor.join(', ')}) sampled from ${skyboxAsset} rows 0-3; fog: ${fogManifest.instruction}`);
  log(`  payload: ${payloadBytes} bytes (bank 1), sha256 ${manifest.payload.sha256.slice(0, 16)}...`);
  log(`  collision: ${collisionBytes} bytes (bank 2), ${decodedCollision.datasetCount} datasets (${collisionTotals.sourceVertices} source vertices / ${collisionTotals.sourceTriangles} source triangles), sha256 ${manifest.collision.package.sha256.slice(0, 16)}...`);
  log(`  spawn: ${spawnBytes} bytes (bank 3), ${placementRecords.length} placements (${worldPlacements.crossChecks.categoryCounts.macro} macro, ${worldPlacements.crossChecks.categoryCounts.scripted} scripted, ${worldPlacements.crossChecks.categoryCounts.special} special, ${worldPlacements.crossChecks.categoryCounts.spawn} derived spawn), sha256 ${manifest.spawnTable.package.sha256.slice(0, 16)}...`);
  log(`  programs: overview ${programs.overview.compiledBytes}, spawn ${programs.spawn.compiledBytes}, collision probe ${programs.probe.compiledBytes}, spawn probe ${programs.spawnProbe.compiledBytes}, spawn view ${programs.spawnView.compiledBytes}, markers ${programs.spawnMarkers.compiledBytes} bytes; payload base ${payloadBase}, collision base ${collisionBase}, spawn base ${spawnBase}; required RAM ${requiredRamBytes}/${RAM_BYTES} (headroom ${RAM_BYTES - requiredRamBytes})`);
  log(`  play: ${programs.play.compiledBytes} bytes; play bases payload ${playPayloadBase}, collision ${playCollisionBase}, spawn ${playSpawnBase}, mesh ${playMeshBase}; required RAM ${playRequiredBytes}/${RAM_BYTES} (headroom ${RAM_BYTES - playRequiredBytes}); collision slots ${playCollisionSlotsManifest.map((s) => `${s.slot}:${s.datasetName}`).join(', ')}`);
  log(`  output: ${outDir}`);

  return {
    manifest,
    script: overviewScript,
    spawnScript,
    probeScript,
    spawnProbeScript,
    spawnViewScript,
    spawnMarkerScript: markerScript,
    playScript,
    bsromText,
    payload,
    collisionPackage,
    spawnPackage,
    textureBank: textureResult.bank0,
    outDir,
    paths: {
      bs: bsPath,
      spawnBs: spawnBsPath,
      probeBs: probeBsPath,
      spawnProbeBs: spawnProbeBsPath,
      spawnViewBs: spawnViewBsPath,
      spawnMarkersBs: spawnMarkersBsPath,
      playBs: playBsPath,
      bsrom: bsromPath,
      manifest: manifestPath,
    },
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
