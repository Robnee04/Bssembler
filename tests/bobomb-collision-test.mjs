#!/usr/bin/env node
/* Stage 4 regression test: Bob-omb Battlefield collision package + probe.
 *
 * Runs the importer twice into temp dirs and verifies:
 * - deterministic collision probe script, bank 2 package, manifest, BSROM, render scripts
 * - independent decomp collision parsing (597 vertices / 1088 triangles / 17 bubble trees)
 * - collision package layout, records, hashes, flags, stats, probe expectations
 * - collision.js query behavior at probe points, edge cases, and against an
 *   independent reimplementation of SM64's surface_collision.c/surface_load.c:
 *     (a) exact-ish comparison on the same quantized package data at many points
 *     (b) decomp-f32 comparison on the original unquantized geometry at probe points
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  generateBobombMap,
  DEFAULT_DECOMP,
  DEFAULT_ROM,
  RAM_BYTES,
  RUNTIME_RESERVE_BYTES,
} from '../tools/import-bobomb-map.mjs';
import { assembleBscript } from '../meshEditor/exporter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const Collision = require(path.join(ROOT, 'src', 'engine', 'collision.js'));

let checks = 0;
const failures = [];
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) failures.push(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function eqJson(actual, expected, msg) {
  eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function align2(n) {
  return (n + 1) & ~1;
}
function align256(n) {
  return Math.ceil(n / 256) * 256;
}

const DECOMP = DEFAULT_DECOMP;
const SURFACE_HEADER = 'include/surface_terrains.h';

const COLLISION_FILES = Object.freeze([
  {
    key: 'area1', relPath: 'levels/bob/areas/1/collision.inc.c', symbol: 'bob_seg7_collision_level',
    vertexCount: 570, triangleCount: 1060, groupCount: 11, specialCount: 17,
  },
  {
    key: 'seesaw', relPath: 'levels/bob/seesaw_platform/collision.inc.c', symbol: 'bob_seg7_collision_bridge',
    vertexCount: 8, triangleCount: 12, groupCount: 1, specialCount: 0,
  },
  {
    key: 'grate', relPath: 'levels/bob/grate_door/collision.inc.c', symbol: 'bob_seg7_collision_gate',
    vertexCount: 15, triangleCount: 14, groupCount: 1, specialCount: 0,
  },
  {
    key: 'chain', relPath: 'levels/bob/chain_chomp_gate/collision.inc.c', symbol: 'bob_seg7_collision_chain_chomp_gate',
    vertexCount: 4, triangleCount: 2, groupCount: 1, specialCount: 0,
  },
]);

const AREA1_GROUP_TYPES = [
  'SURFACE_DEFAULT', 'SURFACE_HANGABLE', 'SURFACE_CLOSE_CAMERA', 'SURFACE_VERY_SLIPPERY',
  'SURFACE_SLIPPERY', 'SURFACE_NOT_SLIPPERY', 'SURFACE_WALL_MISC', 'SURFACE_NOISE_DEFAULT',
  'SURFACE_NOISE_SLIPPERY', 'SURFACE_BOSS_FIGHT_CAMERA', 'SURFACE_CAMERA_ROTATE_LEFT',
];
const AREA1_GROUP_COUNTS = [378, 2, 55, 5, 62, 167, 198, 141, 43, 5, 4];
const USED_SURFACE_TYPES = Object.freeze([
  'SURFACE_DEFAULT', 'SURFACE_HANGABLE', 'SURFACE_CLOSE_CAMERA', 'SURFACE_VERY_SLIPPERY',
  'SURFACE_SLIPPERY', 'SURFACE_NOT_SLIPPERY', 'SURFACE_WALL_MISC', 'SURFACE_NOISE_DEFAULT',
  'SURFACE_NOISE_SLIPPERY', 'SURFACE_BOSS_FIGHT_CAMERA', 'SURFACE_CAMERA_ROTATE_LEFT',
  'SURFACE_NO_CAM_COLLISION',
]);
const EXPECTED_GAMEPLAY_FLAGS = Object.freeze({
  0x00: 0x00, // SURFACE_DEFAULT
  0x05: 0x08, // SURFACE_HANGABLE
  0x0b: 0x80, // SURFACE_CLOSE_CAMERA
  0x13: 0x02, // SURFACE_VERY_SLIPPERY
  0x14: 0x01, // SURFACE_SLIPPERY
  0x15: 0x04, // SURFACE_NOT_SLIPPERY
  0x28: 0x00, // SURFACE_WALL_MISC
  0x29: 0x00, // SURFACE_NOISE_DEFAULT
  0x2a: 0x01, // SURFACE_NOISE_SLIPPERY
  0x65: 0x20, // SURFACE_BOSS_FIGHT_CAMERA
  0x70: 0x40, // SURFACE_CAMERA_ROTATE_LEFT
  0x76: 0x10, // SURFACE_NO_CAM_COLLISION
});
const DATASET_SPECS = Object.freeze([
  { id: 0, name: 'area1', kind: 'map', flags: 0, symbol: 'bob_seg7_collision_level', sourceKey: 'area1', placementKey: null },
  { id: 1, name: 'seesaw_local', kind: 'local', flags: 2, symbol: 'bob_seg7_collision_bridge', sourceKey: 'seesaw', placementKey: null },
  { id: 2, name: 'grate_local', kind: 'local', flags: 2, symbol: 'bob_seg7_collision_gate', sourceKey: 'grate', placementKey: null },
  { id: 3, name: 'chain_chomp_gate_local', kind: 'local', flags: 2, symbol: 'bob_seg7_collision_chain_chomp_gate', sourceKey: 'chain', placementKey: null },
  { id: 4, name: 'seesaw_placed', kind: 'placed', flags: 1, symbol: 'bob_seg7_collision_bridge', sourceKey: 'seesaw', placementKey: 'seesaw' },
  { id: 5, name: 'grate_placed', kind: 'placed', flags: 1, symbol: 'bob_seg7_collision_gate', sourceKey: 'grate', placementKey: 'grate' },
  { id: 6, name: 'chain_chomp_gate_placed', kind: 'placed', flags: 1, symbol: 'bob_seg7_collision_chain_chomp_gate', sourceKey: 'chain', placementKey: 'chain' },
]);
// v2 handedness correction: probe inputs are mirror-world Q8.8 (source X negated).
const PROBE_CASES = Object.freeze([
  { name: 'spawn', kind: 'floor', datasetId: 0, inputs: { x: 3279, y: 0, z: 3232 } },
  { name: 'mountain', kind: 'floor', datasetId: 0, inputs: { x: -818, y: 2150, z: -2783 } },
  { name: 'fortress', kind: 'floor', datasetId: 0, inputs: { x: 1200, y: 750, z: -2500 } },
  { name: 'seesaw', kind: 'floor', datasetId: 4, inputs: { x: 1151, y: 500, z: 512 } },
  { name: 'bridge', kind: 'floor', datasetId: 4, inputs: { x: 904, y: 500, z: 759 } },
  { name: 'ceiling', kind: 'ceil', datasetId: 0, inputs: { x: 1377, y: 0, z: -2041 } },
  { name: 'wall_fortress', kind: 'wall', datasetId: 0, inputs: { x: 1125, y: 550, z: -2425, offsetY: 15, radius: 40 } },
  { name: 'wall_seesaw', kind: 'wall', datasetId: 4, inputs: { x: 1063, y: 365, z: 424, offsetY: 15, radius: 40 } },
  { name: 'wall_miss', kind: 'wall', datasetId: 0, inputs: { x: 3279, y: 0, z: 3232, offsetY: 15, radius: 40 } },
]);

// -------------------------------------------------------------- independent parsers

function parseCnum(token) {
  const t = String(token).trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
  if (/^-0x[0-9a-f]+$/i.test(t)) return -parseInt(t.slice(1), 16);
  const v = Number(t);
  if (!Number.isFinite(v)) throw new Error('bad C number: ' + token);
  return v;
}

function parseSurfaceHeaderIndependent(source) {
  const byName = {};
  const re = /^\s*#define\s+(SURFACE_[A-Z0-9_]+)\s+0x([0-9a-fA-F]+)\b/gm;
  let m;
  while ((m = re.exec(source))) byName[m[1]] = parseInt(m[2], 16);
  return byName;
}

function findCollisionBody(source, symbol) {
  const needle = `const Collision ${symbol}[] = {`;
  const start = source.indexOf(needle);
  if (start < 0) throw new Error('missing collision symbol ' + symbol);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced collision symbol ' + symbol);
}

function parseCollisionIndependent(source, symbol, surfaceByCode) {
  const rawBody = findCollisionBody(source, symbol);
  const clean = rawBody
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, '');
  const declaredVertices = parseCnum(/COL_VERTEX_INIT\s*\(\s*([^)]+?)\s*\)/.exec(clean)[1]);
  const vertices = [];
  const vre = /COL_VERTEX\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/g;
  let m;
  while ((m = vre.exec(clean))) {
    vertices.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  const inits = [];
  const initRe = /COL_TRI_INIT\s*\(\s*(\w+)\s*,\s*([^)]+?)\s*\)/g;
  while ((m = initRe.exec(clean))) {
    inits.push({
      index: m.index,
      end: initRe.lastIndex,
      typeName: m[1],
      declaredCount: parseCnum(m[2]),
    });
  }
  const groups = [];
  for (let i = 0; i < inits.length; i++) {
    const init = inits[i];
    const nextStart = i + 1 < inits.length ? inits[i + 1].index : clean.length;
    const seg = clean.slice(init.end, nextStart);
    const triangles = [];
    const tre = /COL_TRI\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g;
    while ((m = tre.exec(seg))) {
      triangles.push({ v0: Number(m[1]), v1: Number(m[2]), v2: Number(m[3]) });
    }
    const type = surfaceByCode[init.typeName];
    if (type === undefined) throw new Error('unknown surface type ' + init.typeName);
    groups.push({
      typeName: init.typeName,
      type,
      declaredCount: init.declaredCount,
      triangles,
    });
  }
  const specialDeclMatch = /COL_SPECIAL_INIT\s*\(\s*([^)]+?)\s*\)/.exec(clean);
  const specialDeclared = specialDeclMatch ? parseCnum(specialDeclMatch[1]) : 0;
  const specials = [];
  const sre = /SPECIAL_OBJECT\s*\(\s*\/\*preset\*\/\s*(\w+)\s*,\s*\/\*pos\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/g;
  while ((m = sre.exec(rawBody))) {
    specials.push({
      preset: m[1],
      position: [Number(m[2]), Number(m[3]), Number(m[4])],
    });
  }
  return { vertices, groups, specials, declaredVertices, specialDeclared };
}

function parsePlacementsIndependent(scriptSource) {
  const lineRe = /^\s*OBJECT\s*\(\s*\/\*model\*\/\s*(\w+)\s*,\s*\/\*pos\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*\/\*angle\*\/\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*\/\*bhvParam\*\/\s*(.*?)\s*,\s*\/\*bhv\*\/\s*(\w+)\s*\)/;
  const lines = String(scriptSource).split(/\r?\n/);
  const parsed = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lineRe.exec(lines[i]);
    if (!m) continue;
    parsed.push({
      model: m[1], x: Number(m[2]), y: Number(m[3]), z: Number(m[4]),
      yawDegrees: Number(m[6]), bhvParam: m[8].trim(), behavior: m[9],
      lineNumber: i + 1, lineText: lines[i].trim(),
    });
  }
  const pick = (pred) => {
    const hits = parsed.filter(pred);
    if (hits.length !== 1) throw new Error('placement not unique');
    return hits[0];
  };
  return {
    chain: pick((p) => p.model === 'MODEL_BOB_CHAIN_CHOMP_GATE' && p.behavior === 'bhvChainChompGate'),
    seesaw: pick((p) => p.model === 'MODEL_BOB_SEESAW_PLATFORM' && p.behavior === 'bhvSeesawPlatform'),
    grate: pick((p) => p.model === 'MODEL_NONE' && p.behavior === 'bhvOpenableGrill'),
  };
}

function transformVertexIndependent(v, p) {
  const yaw = (p.yawDegrees * Math.PI) / 180;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return [
    Math.trunc(v[0] * c + v[2] * s + p.x),
    Math.trunc(v[1] + p.y),
    Math.trunc(-v[0] * s + v[2] * c + p.z),
  ];
}
function quantizeIndependent(v) {
  return Math.round(v / 2);
}
// v2 handedness correction mirrors world X after quantization (normalize -0).
function quantizeMirroredXIndependent(v) {
  const q = quantizeIndependent(v);
  return q === 0 ? 0 : -q;
}

function parseBsromText(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let sawHeader = false;
  let bank = -1;
  let bankLen = 0;
  let parts = [];
  const banks = new Map();
  const lengths = new Map();
  const flush = () => {
    if (bank < 0) return;
    const bytes = Buffer.from(parts.join(''), 'base64');
    banks.set(bank, bytes);
    lengths.set(bank, bankLen);
    bank = -1;
    parts = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (!sawHeader) {
      eq(line, 'BSROM 1', 'BSROM header');
      sawHeader = true;
      continue;
    }
    const m = /^BANK\s+(\d+)\s+(\d+)$/.exec(line);
    if (m) {
      flush();
      bank = Number(m[1]);
      bankLen = Number(m[2]);
      continue;
    }
    parts.push(line);
  }
  flush();
  eq(sawHeader, true, 'BSROM header present');
  return { banks, lengths };
}

function decodePackageIndependent(buf) {
  const magic = buf.toString('ascii', 0, 4);
  const version = buf.readUInt8(4);
  const datasetCount = buf.readUInt8(5);
  const reserved = buf.readUInt16LE(6);
  const trailer = buf.toString('ascii', buf.length - 4, buf.length);
  const dataStart = 8 + datasetCount * 16;
  const dataEnd = buf.length - 4;
  const datasets = [];
  let expectedCursor = dataStart;
  for (let i = 0; i < datasetCount; i++) {
    const off = 8 + i * 16;
    const entry = {
      id: buf.readUInt16LE(off + 0),
      vertexOffset: buf.readUInt16LE(off + 2),
      vertexCount: buf.readUInt16LE(off + 4),
      triangleOffset: buf.readUInt16LE(off + 6),
      triangleCount: buf.readUInt16LE(off + 8),
      flags: buf.readUInt16LE(off + 10),
      reserved: buf.readUInt32LE(off + 12),
      dirOffset: off,
    };
    const vertices = [];
    for (let v = 0; v < entry.vertexCount; v++) {
      const p = entry.vertexOffset + v * 6;
      vertices.push([buf.readInt16LE(p), buf.readInt16LE(p + 2), buf.readInt16LE(p + 4)]);
    }
    const triangles = [];
    const tris = [];
    for (let t = 0; t < entry.triangleCount; t++) {
      const p = entry.triangleOffset + t * 8;
      const tri = {
        v0: buf.readUInt16LE(p),
        v1: buf.readUInt16LE(p + 2),
        v2: buf.readUInt16LE(p + 4),
        type: buf.readUInt8(p + 6),
        flags: buf.readUInt8(p + 7),
      };
      triangles.push(tri);
      tris.push(tri);
    }
    datasets.push({ ...entry, vertices, triangles, tris, alignmentCursor: expectedCursor });
    expectedCursor = align2(expectedCursor + entry.vertexCount * 6);
    expectedCursor = align2(expectedCursor + entry.triangleCount * 8);
  }
  return {
    magic, version, datasetCount, reserved, trailer,
    dataStart, dataEnd, expectedEndCursor: expectedCursor, datasets, totalBytes: buf.length,
  };
}

// ------------------------------------------------------ independent SM64 reference

function s16(v) {
  v = v & 0xffff;
  return v >= 0x8000 ? v - 0x10000 : v;
}

function lowerCellIndex(coord) {
  coord += 8192;
  if (coord < 0) coord = 0;
  let index = Math.trunc(coord / 1024);
  if (coord % 1024 < 50) index--;
  if (index < 0) index = 0;
  return index;
}
function upperCellIndex(coord) {
  coord += 8192;
  if (coord < 0) coord = 0;
  let index = Math.trunc(coord / 1024);
  if (coord % 1024 > 1024 - 50) index++;
  if (index > 15) index = 15;
  return index;
}
function queryCellIndex(coord) {
  return Math.trunc((coord + 8192) / 1024) & 15;
}

// Reimplements the static-surface parts of SM64 surface_load.c /
// surface_collision.c from scratch. Inputs are SM64 integer world coordinates
// (no Q8.8 scaling); query inputs are signed raw Q8.8 like collision.js.
function createCollisionReference(sm64Vertices, trianglesIn, options = {}) {
  const f32 = !!options.f32;
  const F = f32 ? Math.fround : (x) => x;
  const vertices = sm64Vertices.map((v) => (Array.isArray(v) ? [v[0], v[1], v[2]] : [v.x, v.y, v.z]));
  const surfaces = [];
  let skipped = 0;

  for (const tri of trianglesIn) {
    const i0 = tri.v0 | 0, i1 = tri.v1 | 0, i2 = tri.v2 | 0;
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= vertices.length || i1 >= vertices.length || i2 >= vertices.length) {
      skipped++;
      continue;
    }
    const [x1, y1, z1] = vertices[i0];
    const [x2, y2, z2] = vertices[i1];
    const [x3, y3, z3] = vertices[i2];
    let nx = (y2 - y1) * (z3 - z2) - (z2 - z1) * (y3 - y2);
    let ny = (z2 - z1) * (x3 - x2) - (x2 - x1) * (z3 - z2);
    let nz = (x2 - x1) * (y3 - y2) - (y2 - y1) * (x3 - x2);
    if (f32) { nx = F(nx); ny = F(ny); nz = F(nz); }
    let magSq = nx * nx + ny * ny + nz * nz;
    if (f32) magSq = F(magSq);
    let mag = Math.sqrt(magSq);
    if (f32) mag = F(mag);
    if (mag < 0.0001) {
      skipped++;
      continue;
    }
    let inv = 1.0 / mag;
    if (f32) inv = F(inv);
    nx = nx * inv; ny = ny * inv; nz = nz * inv;
    if (f32) { nx = F(nx); ny = F(ny); nz = F(nz); }
    const type = tri.type != null ? tri.type & 0xff : 0;
    const flags = tri.flags != null ? tri.flags & 0xff : (EXPECTED_GAMEPLAY_FLAGS[type] || 0);
    const kind = ny > 0.01 ? 0 : (ny < -0.01 ? 1 : 2);
    const xProjection = kind === 2 && (nx < -0.707 || nx > 0.707);
    let oo;
    if (f32) oo = F(-F(F(F(nx * x1) + F(ny * y1)) + F(nz * z1)));
    else oo = -(nx * x1 + ny * y1 + nz * z1);
    const minY = Math.min(y1, y2, y3);
    const maxY = Math.max(y1, y2, y3);
    surfaces.push({
      _i: surfaces.length,
      v1: [x1, y1, z1], v2: [x2, y2, z2], v3: [x3, y3, z3],
      v1y: y1, nx, ny, nz, oo,
      lowerY: minY - 5, upperY: maxY + 5,
      type, flags, kind, xProjection,
    });
  }

  const lists = new Array(16 * 16 * 3);
  for (let i = 0; i < lists.length; i++) lists[i] = [];
  for (const s of surfaces) {
    const minX = Math.min(s.v1[0], s.v2[0], s.v3[0]);
    const maxX = Math.max(s.v1[0], s.v2[0], s.v3[0]);
    const minZ = Math.min(s.v1[2], s.v2[2], s.v3[2]);
    const maxZ = Math.max(s.v1[2], s.v2[2], s.v3[2]);
    const minCX = lowerCellIndex(minX), maxCX = upperCellIndex(maxX);
    const minCZ = lowerCellIndex(minZ), maxCZ = upperCellIndex(maxZ);
    for (let cz = minCZ; cz <= maxCZ; cz++) {
      for (let cx = minCX; cx <= maxCX; cx++) {
        lists[(cz * 16 + cx) * 3 + s.kind].push(s);
      }
    }
  }
  for (let c = 0; c < 256; c++) {
    lists[c * 3 + 0].sort((a, b) => {
      const d = b.v1y - a.v1y;
      return d !== 0 ? d : a._i - b._i;
    });
    lists[c * 3 + 1].sort((a, b) => {
      const d = a.v1y - b.v1y;
      return d !== 0 ? d : a._i - b._i;
    });
  }

  const floorMiss = () => ({
    hit: false, heightRaw: -5500, heightSm64: -11000,
    type: 0xff, flags: 0, typeFlags: 0xffff,
    nx: 0, ny: 0, nz: 0, nxRaw: 0, nyRaw: 0, nzRaw: 0,
  });
  const ceilMiss = () => ({
    hit: false, heightRaw: 10000, heightSm64: 20000,
    type: 0xff, flags: 0, typeFlags: 0xffff,
    nx: 0, ny: 0, nz: 0, nxRaw: 0, nyRaw: 0, nzRaw: 0,
  });
  const hitResult = (s, height) => {
    const h = f32 ? F(height) : height;
    return {
      hit: true,
      heightRaw: Math.round(h / 2) || 0,
      heightSm64: h,
      type: s.type,
      flags: s.flags,
      typeFlags: (s.type & 0xff) | ((s.flags & 0xff) << 8),
      nx: s.nx, ny: s.ny, nz: s.nz,
      nxRaw: Math.round(s.nx * 256) || 0,
      nyRaw: Math.round(s.ny * 256) || 0,
      nzRaw: Math.round(s.nz * 256) || 0,
    };
  };
  const heightAt = (s, X, Z) => {
    if (!f32) return -(X * s.nx + Z * s.nz + s.oo) / s.ny;
    const t = F(F(F(F(X) * s.nx) + F(F(Z) * s.nz)) + s.oo);
    return F(-t / s.ny);
  };

  function scanFloorList(X, Y, Z) {
    const cellX = queryCellIndex(X);
    const cellZ = queryCellIndex(Z);
    const list = lists[(cellZ * 16 + cellX) * 3 + 0];
    for (const s of list) {
      const x1 = s.v1[0], z1 = s.v1[2], x2 = s.v2[0], z2 = s.v2[2];
      if ((z1 - Z) * (x2 - x1) - (x1 - X) * (z2 - z1) < 0) continue;
      const x3 = s.v3[0], z3 = s.v3[2];
      if ((z2 - Z) * (x3 - x2) - (x2 - X) * (z3 - z2) < 0) continue;
      if ((z3 - Z) * (x1 - x3) - (x3 - X) * (z1 - z3) < 0) continue;
      if (s.type === 0x72) continue;
      if (s.ny === 0) continue;
      const height = heightAt(s, X, Z);
      if (f32) {
        if (F(F(Y) - F(height - 78)) < 0) continue;
      } else {
        if (Y - (height - 78) < 0) continue;
      }
      return { surface: s, height };
    }
    return null;
  }

  function scanCeilList(X, Y, Z) {
    const cellX = queryCellIndex(X);
    const cellZ = queryCellIndex(Z);
    const list = lists[(cellZ * 16 + cellX) * 3 + 1];
    for (const s of list) {
      const x1 = s.v1[0], z1 = s.v1[2], x2 = s.v2[0], z2 = s.v2[2];
      if ((z1 - Z) * (x2 - x1) - (x1 - X) * (z2 - z1) > 0) continue;
      const x3 = s.v3[0], z3 = s.v3[2];
      if ((z2 - Z) * (x3 - x2) - (x2 - X) * (z3 - z2) > 0) continue;
      if ((z3 - Z) * (x1 - x3) - (x3 - X) * (z1 - z3) > 0) continue;
      if (s.type === 0x72) continue;
      if (s.ny === 0) continue;
      const height = heightAt(s, X, Z);
      if (f32) {
        if (F(F(Y) - F(height + 78)) > 0) continue;
      } else {
        if (Y - (height + 78) > 0) continue;
      }
      return { surface: s, height };
    }
    return null;
  }

  function findFloor(xRaw, yRaw, zRaw) {
    const X = s16(xRaw) * 2, Y = s16(yRaw) * 2, Z = s16(zRaw) * 2;
    if (X <= -8192 || X >= 8192) return floorMiss();
    if (Z <= -8192 || Z >= 8192) return floorMiss();
    let res = scanFloorList(X, Y, Z);
    if (res && res.surface.type === 0x12) {
      const y2 = Math.trunc(res.height - 200.0);
      const res2 = scanFloorList(X, y2, Z);
      if (res2) res = res2;
    }
    if (!res) return floorMiss();
    return hitResult(res.surface, res.height);
  }

  function findCeil(xRaw, yRaw, zRaw) {
    const X = s16(xRaw) * 2, Y = s16(yRaw) * 2, Z = s16(zRaw) * 2;
    if (X <= -8192 || X >= 8192) return ceilMiss();
    if (Z <= -8192 || Z >= 8192) return ceilMiss();
    const res = scanCeilList(X, Y, Z);
    if (!res) return ceilMiss();
    return hitResult(res.surface, res.height);
  }

  function findWall(xRaw, yRaw, zRaw, offsetYRaw, radiusRaw) {
    const inX = s16(xRaw), inY = s16(yRaw), inZ = s16(zRaw);
    const X = inX * 2, Z = inZ * 2, Y = inY * 2 + s16(offsetYRaw) * 2;
    let radius = s16(radiusRaw) * 2;
    if (radius > 200) radius = 200;
    if (radius < 0) radius = 0;
    const base = {
      xRaw: inX, zRaw: inZ, hitCount: 0,
      type: 0xff, flags: 0, typeFlags: 0xffff,
      nx: 0, nz: 0, xSm64: X, zSm64: Z,
    };
    if (X <= -8192 || X >= 8192) return base;
    if (Z <= -8192 || Z >= 8192) return base;
    const cellX = queryCellIndex(X);
    const cellZ = queryCellIndex(Z);
    const list = lists[(cellZ * 16 + cellX) * 3 + 2];
    let outX = X, outZ = Z;
    let count = 0;
    let first = null;
    const px = X, pz = Z, y = Y;
    for (const s of list) {
      if (y < s.lowerY || y > s.upperY) continue;
      let offset;
      if (f32) {
        offset = F(F(F(F(F(s.nx) * F(px)) + F(F(s.ny) * F(y))) + F(F(s.nz) * F(pz))) + s.oo);
      } else {
        offset = s.nx * px + s.ny * y + s.nz * pz + s.oo;
      }
      if (offset < -radius || offset > radius) continue;
      let w1, w2, w3, y1, y2, y3;
      if (s.xProjection) {
        w1 = -s.v1[2]; w2 = -s.v2[2]; w3 = -s.v3[2];
        y1 = s.v1[1]; y2 = s.v2[1]; y3 = s.v3[1];
        if (s.nx > 0) {
          if ((y1 - y) * (w2 - w1) - (w1 - -pz) * (y2 - y1) > 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - -pz) * (y3 - y2) > 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - -pz) * (y1 - y3) > 0) continue;
        } else {
          if ((y1 - y) * (w2 - w1) - (w1 - -pz) * (y2 - y1) < 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - -pz) * (y3 - y2) < 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - -pz) * (y1 - y3) < 0) continue;
        }
      } else {
        w1 = s.v1[0]; w2 = s.v2[0]; w3 = s.v3[0];
        y1 = s.v1[1]; y2 = s.v2[1]; y3 = s.v3[1];
        if (s.nz > 0) {
          if ((y1 - y) * (w2 - w1) - (w1 - px) * (y2 - y1) > 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - px) * (y3 - y2) > 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - px) * (y1 - y3) > 0) continue;
        } else {
          if ((y1 - y) * (w2 - w1) - (w1 - px) * (y2 - y1) < 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - px) * (y3 - y2) < 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - px) * (y1 - y3) < 0) continue;
        }
      }
      if (s.type === 0x72) continue;
      const push = radius - offset;
      if (f32) {
        outX = F(outX + F(s.nx * push));
        outZ = F(outZ + F(s.nz * push));
      } else {
        outX += s.nx * push;
        outZ += s.nz * push;
      }
      if (!first) first = s;
      count++;
    }
    return {
      xRaw: Math.round(outX / 2) || 0,
      zRaw: Math.round(outZ / 2) || 0,
      hitCount: count,
      type: first ? first.type : 0xff,
      flags: first ? first.flags : 0,
      typeFlags: first ? ((first.type & 0xff) | ((first.flags & 0xff) << 8)) : 0xffff,
      nx: first ? first.nx : 0,
      nz: first ? first.nz : 0,
      xSm64: outX,
      zSm64: outZ,
    };
  }

  return { surfaces, skipped, findFloor, findCeil, findWall };
}

function checkQuantizedAgainstReference(kind, actual, ref, label) {
  if (kind === 'floor' || kind === 'ceil') {
    ok(actual.hit === ref.hit, `${label}: hit/miss matches reference`);
    ok(
      actual.type === ref.type && actual.flags === ref.flags && actual.typeFlags === ref.typeFlags,
      `${label}: type/flags match reference (actual ${actual.type}/${actual.flags}/${actual.typeFlags}, ref ${ref.type}/${ref.flags}/${ref.typeFlags})`
    );
    ok(
      Math.abs(actual.heightSm64 - ref.heightSm64) < 1e-6,
      `${label}: heightSm64 near-equal (actual ${actual.heightSm64}, ref ${ref.heightSm64})`
    );
    ok(
      Math.abs(actual.heightRaw - ref.heightRaw) <= 1,
      `${label}: heightRaw within one Q8.8 step (actual ${actual.heightRaw}, ref ${ref.heightRaw})`
    );
    const normOk = (ar, araw, rr, rraw) => Math.abs(araw - rraw) <= 1 || Math.abs(ar - rr) < 1e-6;
    ok(
      normOk(actual.nx, actual.nxRaw, ref.nx, ref.nxRaw) &&
      normOk(actual.ny, actual.nyRaw, ref.ny, ref.nyRaw) &&
      normOk(actual.nz, actual.nzRaw, ref.nz, ref.nzRaw),
      `${label}: normals match reference (actual ${actual.nxRaw},${actual.nyRaw},${actual.nzRaw}, ref ${ref.nxRaw},${ref.nyRaw},${ref.nzRaw})`
    );
  } else {
    ok(actual.hitCount === ref.hitCount, `${label}: wall hitCount exact (actual ${actual.hitCount}, ref ${ref.hitCount})`);
    ok(
      actual.type === ref.type && actual.flags === ref.flags && actual.typeFlags === ref.typeFlags,
      `${label}: wall typeFlags exact (actual ${actual.typeFlags}, ref ${ref.typeFlags})`
    );
    ok(
      Math.abs(actual.xRaw - ref.xRaw) <= 1 && Math.abs(actual.zRaw - ref.zRaw) <= 1,
      `${label}: wall push raw within one Q8.8 step (actual ${actual.xRaw},${actual.zRaw}, ref ${ref.xRaw},${ref.zRaw})`
    );
  }
}

async function runOne(outDir) {
  return generateBobombMap({ outDir, quiet: true });
}

async function main() {
  if (!fs.existsSync(DECOMP) || !fs.existsSync(DEFAULT_ROM) || !fs.existsSync(path.join(DECOMP, 'assets.json'))) {
    console.log('SKIP bobomb collision (SM64 decomp / supplied US ROM not present)');
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-collision-'));
  const outA = path.join(tmpRoot, 'a');
  const outB = path.join(tmpRoot, 'b');
  try {
    const resA = await runOne(outA);
    const resB = await runOne(outB);
    const m = resA.manifest;
    const manifestTextA = fs.readFileSync(resA.paths.manifest, 'utf8');
    const manifestTextB = fs.readFileSync(resB.paths.manifest, 'utf8');
    const bsromTextA = fs.readFileSync(resA.paths.bsrom, 'utf8');
    const bsromTextB = fs.readFileSync(resB.paths.bsrom, 'utf8');
    const probeTextA = fs.readFileSync(resA.paths.probeBs, 'utf8');
    const probeTextB = fs.readFileSync(resB.paths.probeBs, 'utf8');
    const overviewA = fs.readFileSync(resA.paths.bs, 'utf8');
    const overviewB = fs.readFileSync(resB.paths.bs, 'utf8');
    const spawnA = fs.readFileSync(resA.paths.spawnBs, 'utf8');
    const spawnB = fs.readFileSync(resB.paths.spawnBs, 'utf8');

    // Determinism across two imports.
    eq(probeTextA, probeTextB, 'two runs produce byte-identical probe script');
    eq(manifestTextA, manifestTextB, 'two runs produce byte-identical manifest');
    eq(bsromTextA, bsromTextB, 'two runs produce byte-identical BSROM');
    eq(overviewA, overviewB, 'two runs produce byte-identical overview script');
    eq(spawnA, spawnB, 'two runs produce byte-identical spawn script');
    eq(m.version, 5, 'manifest version 5');
    eq(m.schema, 'bssembler-bobomb-map-manifest', 'manifest schema');
    eq(m.files.probeBs, 'bobomb_collision_probe.bs', 'manifest files.probeBs');
    eq(probeTextA, resA.probeScript, 'returned probe script matches file');

    // ------------------------------------------------- independent source parsing
    const surfaceHeaderSource = fs.readFileSync(path.join(DECOMP, SURFACE_HEADER), 'utf8');
    const surfaceByCode = parseSurfaceHeaderIndependent(surfaceHeaderSource);
    for (const name of USED_SURFACE_TYPES) {
      ok(typeof surfaceByCode[name] === 'number', `surface header resolves ${name}`);
    }
    eq(surfaceByCode.SURFACE_NO_CAM_COLLISION, 0x76, 'SURFACE_NO_CAM_COLLISION code');

    const parsedByKey = {};
    for (const spec of COLLISION_FILES) {
      const rel = spec.relPath;
      const source = fs.readFileSync(path.join(DECOMP, rel), 'utf8');
      const parsed = parseCollisionIndependent(source, spec.symbol, surfaceByCode);
      parsedByKey[spec.key] = parsed;
      eq(parsed.vertices.length, spec.vertexCount, `${rel}: parsed vertex count`);
      eq(parsed.declaredVertices, spec.vertexCount, `${rel}: declared vertex count`);
      eq(parsed.groups.length, spec.groupCount, `${rel}: group count`);
      eq(parsed.specials.length, spec.specialCount, `${rel}: special object count`);
      eq(parsed.specialDeclared, spec.specialCount, `${rel}: declared special count`);
      let triTotal = 0;
      for (const g of parsed.groups) {
        eq(g.triangles.length, g.declaredCount, `${rel}: group ${g.typeName} declared triangle count`);
        for (const t of g.triangles) {
          ok(t.v0 >= 0 && t.v0 < parsed.vertices.length && t.v1 >= 0 && t.v1 < parsed.vertices.length && t.v2 >= 0 && t.v2 < parsed.vertices.length, `${rel}: triangle indices in range`);
        }
        triTotal += g.triangles.length;
      }
      eq(triTotal, spec.triangleCount, `${rel}: parsed triangle count`);
    }
    eq(COLLISION_FILES.reduce((s, f) => s + parsedByKey[f.key].vertices.length, 0), 597, 'total source vertices across 4 files');
    eq(COLLISION_FILES.reduce((s, f) => s + parsedByKey[f.key].groups.reduce((a, g) => a + g.triangles.length, 0), 0), 1088, 'total source triangles across 4 files');

    const area1 = parsedByKey.area1;
    eqJson(area1.groups.map((g) => g.typeName), AREA1_GROUP_TYPES, 'area1 group surface types in order');
    eqJson(area1.groups.map((g) => g.triangles.length), AREA1_GROUP_COUNTS, 'area1 group triangle counts');
    eq(AREA1_GROUP_COUNTS.reduce((s, n) => s + n, 0), 1060, 'area1 group counts sum to 1060');
    eq(parsedByKey.seesaw.groups[0].typeName, 'SURFACE_DEFAULT', 'seesaw surface DEFAULT');
    eq(parsedByKey.grate.groups[0].typeName, 'SURFACE_NO_CAM_COLLISION', 'grate surface NO_CAM_COLLISION');
    eq(parsedByKey.chain.groups[0].typeName, 'SURFACE_DEFAULT', 'chain chomp gate surface DEFAULT');
    eq(area1.specials.length, 17, 'area1 has 17 special objects');
    ok(area1.specials.every((s) => s.preset === 'special_bubble_tree'), 'all 17 area1 specials are bubble trees');
    eqJson(m.collision.specialObjects.objects, area1.specials.map((s) => ({ preset: s.preset, position: s.position })), 'manifest special objects match source');

    const scriptSource = fs.readFileSync(path.join(DECOMP, 'levels/bob/script.c'), 'utf8');
    const placements = parsePlacementsIndependent(scriptSource);
    eqJson([placements.chain.x, placements.chain.y, placements.chain.z, placements.chain.yawDegrees], [1456, 768, 446, 326], 'chain chomp gate placement parsed');
    eq(placements.chain.behavior, 'bhvChainChompGate', 'chain chomp gate behavior');
    eqJson([placements.seesaw.x, placements.seesaw.y, placements.seesaw.z, placements.seesaw.yawDegrees], [-2303, 717, 1024, 45], 'seesaw placement parsed');
    eq(placements.seesaw.behavior, 'bhvSeesawPlatform', 'seesaw behavior');
    ok(/BPARAM2\s*\(\s*0x0*3\s*\)/i.test(placements.seesaw.bhvParam), 'seesaw has BPARAM2(0x03)');
    eqJson([placements.grate.x, placements.grate.y, placements.grate.z, placements.grate.yawDegrees], [-2050, 0, -3069, 25], 'grate placement parsed');
    eq(placements.grate.behavior, 'bhvOpenableGrill', 'grate behavior');

    for (const spec of DATASET_SPECS) {
      const dsManifest = m.collision.datasets[spec.id];
      eq(dsManifest.id, spec.id, `dataset ${spec.id} id`);
      eq(dsManifest.name, spec.name, `dataset ${spec.id} name`);
      eq(dsManifest.kind, spec.kind, `dataset ${spec.id} kind`);
      eq(dsManifest.flags, spec.flags, `dataset ${spec.id} flags`);
      eq(dsManifest.symbol, spec.symbol, `dataset ${spec.id} symbol`);
      if (spec.placementKey) {
        const p = placements[spec.placementKey];
        eqJson(dsManifest.placement, {
          x: p.x, y: p.y, z: p.z, yawDegrees: p.yawDegrees,
          model: p.model, behavior: p.behavior, bhvParam: p.bhvParam,
          scriptSourceLine: { line: p.lineNumber, text: p.lineText },
        }, `dataset ${spec.name} placement metadata`);
      } else {
        eq(dsManifest.placement, undefined, `dataset ${spec.name} has no placement`);
      }
    }

    // ----------------------------------------------- BSROM bank 1/2 independent decode
    const parsedBsrom = parseBsromText(bsromTextA);
    eq(parsedBsrom.banks.size, 4, 'BSROM has 4 banks');
    eq(parsedBsrom.lengths.get(0), 31624, 'BSROM bank 0 declared length');
    eq(parsedBsrom.banks.get(0).length, 31624, 'BSROM bank 0 actual length');
    ok(parsedBsrom.banks.get(1).length <= m.payload.bytes, 'BSROM bank 1 stored length not longer than logical payload');
    ok(parsedBsrom.banks.get(1).length > 0, 'BSROM bank 1 non-empty');
    eq(parsedBsrom.lengths.get(1), parsedBsrom.banks.get(1).length, 'BSROM bank 1 declared length matches stored bytes');
    const bank2 = parsedBsrom.banks.get(2);
    eq(bank2.length, parsedBsrom.lengths.get(2), 'bank 2 actual bytes match declared length');
    eq(bank2.length, m.collision.package.bytes, 'bank 2 bytes equal manifest collision package bytes');
    eq(sha256(bank2), m.collision.package.sha256, 'bank 2 sha matches manifest package sha');
    eq(Buffer.compare(Buffer.from(resA.collisionPackage), bank2), 0, 'returned collision package bytes equal BSROM bank 2');
    eq(m.bsrom.bank2Bytes, bank2.length, 'manifest bsrom bank2Bytes');
    eq(m.bsrom.bank2Sha256, sha256(bank2), 'manifest bsrom bank2Sha256');
    eq(m.bsrom.banks, 4, 'manifest bsrom banks 4');
    const bank3 = parsedBsrom.banks.get(3);
    eq(bank3.length, parsedBsrom.lengths.get(3), 'bank 3 actual bytes match declared length');
    eq(bank3.length, m.spawnTable.package.bytes, 'bank 3 bytes equal manifest spawn package bytes');
    eq(sha256(bank3), m.spawnTable.package.sha256, 'bank 3 sha matches manifest spawn package sha');
    eq(Buffer.compare(Buffer.from(resA.spawnPackage), bank3), 0, 'returned spawn package bytes equal BSROM bank 3');
    eq(bank2.subarray(0, 4).toString('ascii'), 'BCOL', 'package magic BCOL');
    eq(bank2.subarray(bank2.length - 4).toString('ascii'), 'BEND', 'package trailer BEND');

    const decoded = decodePackageIndependent(bank2);
    eq(decoded.magic, 'BCOL', 'decoded magic');
    eq(decoded.version, 1, 'decoded version');
    eq(decoded.datasetCount, 7, 'decoded dataset count');
    eq(decoded.reserved, 0, 'decoded header reserved');
    eq(decoded.trailer, 'BEND', 'decoded trailer');
    eq(decoded.dataStart, 8 + 7 * 16, 'directory ends at data start');
    eq(decoded.expectedEndCursor, bank2.length - 4, 'dataset blocks fill up to trailer');
    eq(m.collision.package.datasetCount, 7, 'manifest package datasetCount');
    eq(m.collision.package.trailer, 'BEND', 'manifest package trailer');
    eq(m.collision.package.magic, 'BCOL', 'manifest package magic');
    eq(m.collision.package.version, 1, 'manifest package version');
    eq(m.collision.package.bank, 2, 'manifest package bank');
    eq(m.collision.package.romOffset, 0, 'manifest package romOffset');
    eqJson(m.collision.recordFormats.vertexBytes, 6, 'manifest vertex record size');
    eqJson(m.collision.recordFormats.triangleBytes, 8, 'manifest triangle record size');
    eq(m.collision.quantization, 'raw Q8.8 = round(sm64 / 2); 256 = 1 world unit', 'manifest quantization');
    eqJson(m.collision.grid, { cells: 16, cellSizeSm64: 1024, boundarySm64: 8192, cellBufferSm64: 50, queryBufferSm64: 78 }, 'manifest collision grid');
    eqJson(m.collision.flags, {
      SLIPPERY: 0x01, VERY_SLIPPERY: 0x02, NOT_SLIPPERY: 0x04, HANGABLE: 0x08,
      NO_CAM_COLLISION: 0x10, BOSS_FIGHT_CAMERA: 0x20, CAMERA_ROTATE_LEFT: 0x40, CLOSE_CAMERA: 0x80,
    }, 'manifest gameplay flag bits');

    // Surface type manifest and expected flags.
    const expectedSurfaceTypes = {};
    for (const name of USED_SURFACE_TYPES) expectedSurfaceTypes[name] = surfaceByCode[name];
    eqJson(m.collision.surfaceTypes, expectedSurfaceTypes, 'manifest surfaceTypes covers all used types');
    for (const [codeHex, flags] of Object.entries(EXPECTED_GAMEPLAY_FLAGS)) {
      eq(Collision.gameplayFlagsForType(Number(codeHex)), flags, `gameplayFlagsForType(${codeHex})`);
    }
    eq(Collision.gameplayFlagsForType(0x99), 0, 'unknown surface type defaults to 0 flags');
    eq(Collision.gameplayFlagsForType(0xff), 0, 'surface type 0xff defaults to 0 flags');
    eq(Collision.FLAG_SLIPPERY, 0x01, 'exported FLAG_SLIPPERY');
    eq(Collision.FLAG_VERY_SLIPPERY, 0x02, 'exported FLAG_VERY_SLIPPERY');
    eq(Collision.FLAG_NOT_SLIPPERY, 0x04, 'exported FLAG_NOT_SLIPPERY');
    eq(Collision.FLAG_HANGABLE, 0x08, 'exported FLAG_HANGABLE');
    eq(Collision.FLAG_NO_CAM_COLLISION, 0x10, 'exported FLAG_NO_CAM_COLLISION');
    eq(Collision.FLAG_BOSS_FIGHT_CAMERA, 0x20, 'exported FLAG_BOSS_FIGHT_CAMERA');
    eq(Collision.FLAG_CAMERA_ROTATE_LEFT, 0x40, 'exported FLAG_CAMERA_ROTATE_LEFT');
    eq(Collision.FLAG_CLOSE_CAMERA, 0x80, 'exported FLAG_CLOSE_CAMERA');
    eq(Collision.typeFlagsFor(0x29, 0x00), 0x0029, 'typeFlagsFor default');
    eq(Collision.typeFlagsFor(0x65, 0x20), 0x2065, 'typeFlagsFor boss fight');
    eq(Collision.typeFlagsFor(0x0b, 0x80), 0x800b, 'typeFlagsFor close camera');
    eq(Collision.FLOOR_MISS_RAW, -5500, 'FLOOR_MISS_RAW constant');
    eq(Collision.CEIL_MISS_RAW, 10000, 'CEIL_MISS_RAW constant');
    eq(Collision.NO_HIT_TYPE_FLAGS, 0xffff, 'NO_HIT_TYPE_FLAGS constant');

    // ------------------------------------------- independent expected records
    const expectedDatasets = [];
    const usedTypeCodes = new Set();
    for (const spec of DATASET_SPECS) {
      const parsed = parsedByKey[spec.sourceKey];
      const p = spec.placementKey ? placements[spec.placementKey] : null;
      const worldVerts = parsed.vertices.map((v) => (p ? transformVertexIndependent(v, p) : v));
      const vertices = worldVerts.map((v) => [
        quantizeMirroredXIndependent(v[0]),
        quantizeIndependent(v[1]),
        quantizeIndependent(v[2]),
      ]);
      const triangles = [];
      for (const g of parsed.groups) {
        usedTypeCodes.add(g.type);
        for (const t of g.triangles) {
          // Mirroring X reverses winding; the payload swaps v1/v2 so the
          // mirrored world keeps the source surface orientation/normals.
          triangles.push({
            v0: t.v0, v1: t.v2, v2: t.v1,
            type: g.type,
            flags: EXPECTED_GAMEPLAY_FLAGS[g.type],
          });
        }
      }
      expectedDatasets.push({ spec, vertices, triangles });
    }
    for (const name of USED_SURFACE_TYPES) ok(usedTypeCodes.has(surfaceByCode[name]), `used type ${name} appears in parsed geometry`);

    let totalQuantizedVertexBytes = 0;
    let totalQuantizedTriangleBytes = 0;
    let totalVertexCount = 0;
    let totalTriangleCount = 0;
    const builtDatasets = [];
    for (const exp of expectedDatasets) {
      const spec = exp.spec;
      const dec = decoded.datasets[spec.id];
      const man = m.collision.datasets[spec.id];
      eq(dec.id, spec.id, `bank2 dataset ${spec.id} id`);
      eq(dec.reserved, 0, `bank2 dataset ${spec.id} directory reserved`);
      eq(dec.flags, spec.flags, `bank2 dataset ${spec.id} flags`);
      eq(dec.vertexCount, exp.vertices.length, `bank2 dataset ${spec.name} vertex count`);
      eq(dec.triangleCount, exp.triangles.length, `bank2 dataset ${spec.name} triangle count`);
      eq(dec.vertexOffset, 8 + 7 * 16 + decoded.datasets.slice(0, spec.id).reduce((s, d) => s + d.vertexCount * 6 + d.triangleCount * 8, 0), `dataset ${spec.name} sequential vertex offset`);
      eq(dec.vertexOffset % 2, 0, `dataset ${spec.name} vertex offset even`);
      eq(dec.triangleOffset, align2(dec.vertexOffset + dec.vertexCount * 6), `dataset ${spec.name} triangle offset aligned after vertices`);
      eq(dec.triangleOffset % 2, 0, `dataset ${spec.name} triangle offset even`);
      eq(dec.vertexOffset, man.vertexOffset, `manifest dataset ${spec.name} vertexOffset`);
      eq(dec.triangleOffset, man.triangleOffset, `manifest dataset ${spec.name} triangleOffset`);
      eq(man.vertexCount, exp.vertices.length, `manifest dataset ${spec.name} vertexCount`);
      eq(man.triangleCount, exp.triangles.length, `manifest dataset ${spec.name} triangleCount`);
      eq(man.flags, spec.flags, `manifest dataset ${spec.name} flags`);
      eqJson(man.source, COLLISION_FILES.find((f) => f.key === spec.sourceKey).relPath, `manifest dataset ${spec.name} source`);
      eqJson(man.bytes, { vertices: exp.vertices.length * 6, triangles: exp.triangles.length * 8 }, `manifest dataset ${spec.name} bytes`);
      for (let v = 0; v < exp.vertices.length; v++) {
        if (dec.vertices[v][0] !== exp.vertices[v][0] || dec.vertices[v][1] !== exp.vertices[v][1] || dec.vertices[v][2] !== exp.vertices[v][2]) {
          failures.push(`dataset ${spec.name} vertex ${v} mismatch (expected ${exp.vertices[v]}, got ${dec.vertices[v]})`);
          checks++;
          break;
        }
      }
      checks++;
      for (let t = 0; t < exp.triangles.length; t++) {
        const a = exp.triangles[t];
        const b = dec.triangles[t];
        if (a.v0 !== b.v0 || a.v1 !== b.v1 || a.v2 !== b.v2 || a.type !== b.type || a.flags !== b.flags) {
          failures.push(`dataset ${spec.name} triangle ${t} mismatch (expected ${JSON.stringify(a)}, got ${JSON.stringify(b)})`);
          break;
        }
      }
      checks++;
      // Verify flags per surface type match expected bits.
      for (let t = 0; t < dec.triangles.length; t++) {
        const tri = dec.triangles[t];
        if (tri.flags !== EXPECTED_GAMEPLAY_FLAGS[tri.type]) {
          failures.push(`dataset ${spec.name} triangle ${t} type 0x${tri.type.toString(16)} flags 0x${tri.flags.toString(16)} != expected 0x${(EXPECTED_GAMEPLAY_FLAGS[tri.type] || 0).toString(16)}`);
          checks++;
          break;
        }
      }
      checks++;
      eq(man.vertexTableSha256, sha256(bank2.subarray(dec.vertexOffset, dec.vertexOffset + dec.vertexCount * 6)), `dataset ${spec.name} vertex table sha`);
      eq(man.triangleTableSha256, sha256(bank2.subarray(dec.triangleOffset, dec.triangleOffset + dec.triangleCount * 8)), `dataset ${spec.name} triangle table sha`);

      const built = Collision.buildDataset(dec.vertices, dec.triangles);
      builtDatasets.push(built);
      eq(man.stats.surfaces, built.surfaces.length, `dataset ${spec.name} surface count stats`);
      eq(man.stats.floors, built.stats.floors, `dataset ${spec.name} floor stats`);
      eq(man.stats.ceils, built.stats.ceils, `dataset ${spec.name} ceil stats`);
      eq(man.stats.walls, built.stats.walls, `dataset ${spec.name} wall stats`);
      eq(man.stats.skippedTriangles, built.skippedTriangles, `dataset ${spec.name} skipped triangle stats`);
      eq(man.stats.refs, built.refCount, `dataset ${spec.name} cell ref stats`);
      totalQuantizedVertexBytes += dec.vertexCount * 6;
      totalQuantizedTriangleBytes += dec.triangleCount * 8;
      totalVertexCount += dec.vertexCount;
      totalTriangleCount += dec.triangleCount;
    }
    eq(m.collision.totals.sourceVertices, 597, 'manifest totals sourceVertices');
    eq(m.collision.totals.sourceTriangles, 1088, 'manifest totals sourceTriangles');
    eq(m.collision.totals.quantizedVertexBytes, totalQuantizedVertexBytes, 'manifest totals quantizedVertexBytes');
    eq(m.collision.totals.quantizedTriangleBytes, totalQuantizedTriangleBytes, 'manifest totals quantizedTriangleBytes');
    eq(m.collision.totals.packageBytes, bank2.length, 'manifest totals packageBytes');
    eq(m.collision.totals.datasets, 7, 'manifest totals datasets');

    // Area1 degenerate triangle / partition stats (as computed by collision.js).
    eq(builtDatasets[0].triangles.length, 1060, 'area1 triangleCount');
    eq(builtDatasets[0].surfaces.length, 1059, 'area1 surfaces after skipping degenerate');
    eq(builtDatasets[0].skippedTriangles, 1, 'area1 skips exactly one degenerate triangle');
    eq(builtDatasets[0].stats.floors, 628, 'area1 floor surfaces');
    eq(builtDatasets[0].stats.ceils, 61, 'area1 ceil surfaces');
    eq(builtDatasets[0].stats.walls, 370, 'area1 wall surfaces');
    eq(builtDatasets[0].refCount, 5334, 'area1 partition ref count');
    eq(builtDatasets[0].stats.floors + builtDatasets[0].stats.ceils + builtDatasets[0].stats.walls, 1059, 'area1 kind counts sum');

    // Manifest source hashes bound to collision sources.
    for (const rel of [...COLLISION_FILES.map((f) => f.relPath), SURFACE_HEADER]) {
      const h = sha256(fs.readFileSync(path.join(DECOMP, rel)));
      eq(m.collision.sources.filesSha256[rel], h, `collision sources hash ${rel}`);
      eq(m.source.filesSha256[rel], h, `bound0 hash ${rel}`);
    }

    // -------------------------------------------------------- probe expectations
    const probeExpected = [];
    const probeCasesComputed = [];
    for (const c of PROBE_CASES) {
      const ds = builtDatasets[c.datasetId];
      const inp = c.inputs;
      if (c.kind === 'floor' || c.kind === 'ceil') {
        const res = c.kind === 'floor'
          ? Collision.findFloor(ds, inp.x, inp.y, inp.z)
          : Collision.findCeil(ds, inp.x, inp.y, inp.z);
        const expected = [res.heightRaw & 0xffff, res.typeFlags & 0xffff, res.nxRaw & 0xffff, res.nyRaw & 0xffff, res.nzRaw & 0xffff];
        probeExpected.push(...expected);
        probeCasesComputed.push({ name: c.name, expected, res });
      } else {
        const res = Collision.findWall(ds, inp.x, inp.y, inp.z, inp.offsetY, inp.radius);
        const expected = [res.xRaw & 0xffff, res.zRaw & 0xffff, res.hitCount & 0xffff, res.typeFlags & 0xffff];
        probeExpected.push(...expected);
        probeCasesComputed.push({ name: c.name, expected, res });
      }
    }
    eq(probeExpected.length, 42, 'computed probe expected length 42');
    eq(m.collision.probe.outputCount, 42, 'manifest probe outputCount 42');
    eq(m.collision.probe.outputBytes, 42, 'manifest probe outputBytes 42');
    eqJson(m.collision.probe.expected, probeExpected, 'manifest probe expected equals core-computed outputs');
    eq(m.collision.probe.expected.length, 42, 'manifest probe expected length');
    eqJson(m.collision.probe.queryCounts, { floor: 5, ceil: 1, wall: 3 }, 'manifest probe query counts');
    eq(m.collision.probe.datasetsDefined, 7, 'manifest probe datasetsDefined 7');
    eq(m.collision.probe.file, 'bobomb_collision_probe.bs', 'manifest probe file');
    eq(m.collision.probe.program, 'programs.probe', 'manifest probe program reference');
    eq(m.collision.probe.cases.length, 9, 'manifest probe case count');
    for (let i = 0; i < PROBE_CASES.length; i++) {
      const c = PROBE_CASES[i];
      const manCase = m.collision.probe.cases[i];
      const comp = probeCasesComputed[i];
      eq(manCase.name, c.name, `probe case ${i} name`);
      eq(manCase.kind, c.kind, `probe case ${i} kind`);
      eq(manCase.datasetId, c.datasetId, `probe case ${i} datasetId`);
      eq(manCase.slot, c.datasetId, `probe case ${i} slot`);
      eq(manCase.datasetName, m.collision.datasets[c.datasetId].name, `probe case ${i} datasetName`);
      eqJson(manCase.inputs, c.inputs, `probe case ${i} inputs`);
      eqJson(manCase.expected, comp.expected, `probe case ${i} expected`);
      const f = manCase.fields;
      if (c.kind === 'floor' || c.kind === 'ceil') {
        eq(f.heightRaw, comp.res.heightRaw, `probe case ${c.name} fields.heightRaw`);
        eq(f.typeFlags, comp.res.typeFlags, `probe case ${c.name} fields.typeFlags`);
        eq(f.surfaceType, comp.res.type, `probe case ${c.name} fields.surfaceType`);
        eq(f.flags, comp.res.flags, `probe case ${c.name} fields.flags`);
        eq(f.nxRaw, comp.res.nxRaw, `probe case ${c.name} fields.nxRaw`);
        eq(f.nyRaw, comp.res.nyRaw, `probe case ${c.name} fields.nyRaw`);
        eq(f.nzRaw, comp.res.nzRaw, `probe case ${c.name} fields.nzRaw`);
        eq(f.heightWorld, comp.res.heightRaw / 256, `probe case ${c.name} fields.heightWorld`);
      } else {
        eq(f.xRaw, comp.res.xRaw, `probe case ${c.name} fields.xRaw`);
        eq(f.zRaw, comp.res.zRaw, `probe case ${c.name} fields.zRaw`);
        eq(f.hitCount, comp.res.hitCount, `probe case ${c.name} fields.hitCount`);
        eq(f.typeFlags, comp.res.typeFlags, `probe case ${c.name} fields.typeFlags`);
        eq(f.type, comp.res.type, `probe case ${c.name} fields.type`);
        eq(f.flags, comp.res.flags, `probe case ${c.name} fields.flags`);
      }
    }

    // Known scratch values (verified against data).
    const byName = Object.fromEntries(probeCasesComputed.map((c) => [c.name, c]));
    eqJson(byName.spawn.expected, [0, 0x0029, 0, 256, 0], 'spawn floor scratch values');
    eqJson(byName.mountain.expected, [2147, 0x2065, 0, 256, 0], 'mountain floor scratch values');
    eqJson(byName.fortress.expected, [510, 0, 50, 250, 25], 'fortress floor scratch values');
    eq(byName.seesaw.res.heightRaw, 384, 'seesaw floor heightRaw 384');
    eq(byName.bridge.res.heightRaw, 384, 'bridge floor heightRaw 384');
    eq(byName.seesaw.res.typeFlags, 0, 'seesaw floor typeFlags 0');
    eq(byName.bridge.res.typeFlags, 0, 'bridge floor typeFlags 0');
    eq(byName.ceiling.res.heightRaw, 320, 'ceiling heightRaw 320');
    eq(byName.ceiling.res.nyRaw, -256, 'ceiling nyRaw -256');
    eq(byName.ceiling.res.typeFlags, 0x800b, 'ceiling CLOSE_CAMERA type/flags 0x800b');
    eq(byName.ceiling.res.type, 0x0b, 'ceiling surface type CLOSE_CAMERA');
    eq(byName.wall_fortress.res.xRaw, 1139, 'wall_fortress pushed xRaw');
    eq(byName.wall_fortress.res.zRaw, -2452, 'wall_fortress pushed zRaw');
    eq(byName.wall_fortress.res.hitCount, 1, 'wall_fortress hit count');
    eq(byName.wall_fortress.res.typeFlags, 0x28, 'wall_fortress typeFlags WALL_MISC');
    eq(byName.wall_seesaw.res.xRaw, 1059, 'wall_seesaw pushed xRaw');
    eq(byName.wall_seesaw.res.zRaw, 420, 'wall_seesaw pushed zRaw');
    eq(byName.wall_seesaw.res.hitCount, 1, 'wall_seesaw hit count');
    eq(byName.wall_seesaw.res.typeFlags, 0, 'wall_seesaw typeFlags default');
    eq(byName.wall_miss.res.xRaw, 3279, 'wall_miss leaves xRaw');
    eq(byName.wall_miss.res.zRaw, 3232, 'wall_miss leaves zRaw');
    eq(byName.wall_miss.res.hitCount, 0, 'wall_miss hit count 0');
    eq(byName.wall_miss.res.typeFlags, 0xffff, 'wall_miss typeFlags sentinel');

    // ------------------------------------------------- probe script + compile
    const lines = probeTextA.split('\n');
    ok(probeTextA.includes('ramh16(2048)\noclk(1)\nfps16(30)\nromb(1)\n'), 'probe loader sets RAM/overclock/fps/bank1');
    ok(probeTextA.includes(`ipt16(0u16, ${m.budget.payloadBase}u16, ${m.budget.payloadBytes}u16)\nromb(2)\nipt16(0u16, ${m.budget.collisionBase}u16, ${m.budget.collisionBytes}u16)\n`), 'probe loader copies geometry bank 1 and collision bank 2 to manifest bases');
    eq((probeTextA.match(/^coldef\(/gm) || []).length, 7, 'probe defines 7 collision datasets');
    for (const ds of m.collision.datasets) {
      const expectedLine = `coldef(${ds.id}, ${m.budget.collisionBase + ds.vertexOffset}u16, ${ds.vertexCount}u16, ${m.budget.collisionBase + ds.triangleOffset}u16, ${ds.triangleCount}u16)`;
      ok(probeTextA.includes(expectedLine + '\n'), `probe coldef for dataset ${ds.name} uses absolute RAM addresses: ${expectedLine}`);
    }
    eq((probeTextA.match(/^colfloor\(/gm) || []).length, 5, 'probe has 5 colfloor calls');
    eq((probeTextA.match(/^colceil\(/gm) || []).length, 1, 'probe has 1 colceil call');
    eq((probeTextA.match(/^colwall\(/gm) || []).length, 3, 'probe has 3 colwall calls');
    eq((probeTextA.match(/^out16\(/gm) || []).length, 42, 'probe has 42 out16 calls');
    ok(probeTextA.includes('colfloor(0, 64718u16, 2150u16, 62753u16, r0, r1, r2, r3, r4)\n'), 'probe masks negative inputs as unsigned u16');
    ok(probeTextA.includes('colwall(0, 1125u16, 550u16, 63111u16, 15u16, 40u16, r0, r1, r2, r3)\n'), 'probe emits wall query inputs and 4 outputs');
    ok(probeTextA.endsWith('loc:idle\nsyn()\njmp(to:idle)\next()\n'), 'probe ends with 30fps idle syn loop and ext');
    ok(!/^\s*(?:colfloor|colceil|colwall|out16)\(/m.test(probeTextA.slice(probeTextA.indexOf('loc:idle'))), 'probe has no probes after idle loop');
    for (const [i, line] of lines.entries()) {
      if (!/^col(?:floor|ceil|wall)\(/.test(line)) continue;
      ok(/^col(?:floor|ceil|wall)\(\d+,/.test(line), `probe line ${i + 1} starts with slot byte literal`);
    }
    const compiledProbe = await assembleBscript(probeTextA);
    eq(compiledProbe.bytes.length, m.programs.probe.compiledBytes, 'probe compiled bytes match manifest');
    eq(sha256(compiledProbe.bytes), m.programs.probe.compiledSha256, 'probe compiled sha matches manifest');
    eq(sha256(probeTextA), m.programs.probe.sha256, 'probe script sha matches manifest');
    eq(Buffer.byteLength(probeTextA, 'utf8'), m.programs.probe.scriptBytes, 'probe script byte length matches manifest');
    eq(m.programs.probe.file, 'bobomb_collision_probe.bs', 'programs.probe file');
    eq(m.programs.probe.payloadBase, m.budget.payloadBase, 'programs.probe payloadBase');
    eq(m.programs.probe.collisionBase, m.budget.collisionBase, 'programs.probe collisionBase');

    // Budget.
    eq(m.budget.collisionBase, align256(m.budget.payloadBase + m.budget.payloadBytes), 'budget collisionBase aligned after payload');
    eq(m.budget.collisionBase % 256, 0, 'budget collisionBase 256-aligned');
    eq(m.budget.collisionBytes, bank2.length, 'budget collisionBytes equals package bytes');
    eq(m.budget.probeProgramBytes, m.programs.probe.compiledBytes, 'budget probeProgramBytes');
    eq(m.budget.overviewProgramBytes, m.programs.overview.compiledBytes, 'budget overviewProgramBytes');
    eq(m.budget.spawnProgramBytes, m.programs.spawn.compiledBytes, 'budget spawnProgramBytes');
    eq(m.budget.spawnProbeProgramBytes, m.programs.spawnProbe.compiledBytes, 'budget spawnProbeProgramBytes');
    eq(m.budget.spawnViewProgramBytes, m.programs.spawnView.compiledBytes, 'budget spawnViewProgramBytes');
    eq(m.budget.spawnMarkersProgramBytes, m.programs.spawnMarkers.compiledBytes, 'budget spawnMarkersProgramBytes');
    eq(m.budget.programBytes, Math.max(
      m.budget.overviewProgramBytes, m.budget.spawnProgramBytes, m.budget.probeProgramBytes,
      m.budget.spawnProbeProgramBytes, m.budget.spawnViewProgramBytes, m.budget.spawnMarkersProgramBytes
    ), 'budget programBytes max of six programs');
    eq(m.budget.programBytes, 1015, 'budget programBytes 1015');
    eq(m.budget.spawnBase, align256(m.budget.collisionBase + m.budget.collisionBytes), 'budget spawnBase aligned after collision');
    eq(m.budget.spawnBase % 256, 0, 'budget spawnBase 256-aligned');
    eq(m.budget.spawnBytes, bank3.length, 'budget spawnBytes equals package bytes');
    eq(m.budget.requiredBytes, m.budget.spawnBase + m.budget.spawnBytes + RUNTIME_RESERVE_BYTES, 'budget requiredBytes formula');
    eq(m.budget.runtimeReserveBytes, RUNTIME_RESERVE_BYTES, 'budget runtimeReserveBytes');
    eq(m.budget.requiredBytes, 49500, 'budget requiredBytes');
    eq(m.budget.headroomBytes, RAM_BYTES - m.budget.requiredBytes, 'budget headroomBytes');
    eq(m.budget.headroomBytes, 16036, 'budget headroom 16036');
    eq(m.budget.ok, true, 'budget ok');
    ok(m.budget.requiredBytes <= 65536, 'budget required <= 65536');
    ok(m.budget.programBytes <= m.budget.payloadBase - 256, 'all programs fit below payloadBase with 256-byte gap');
    ok(m.programs.probe.compiledBytes <= m.budget.payloadBase - 256, 'probe program fits below payloadBase');
    ok(m.budget.collisionBase + m.budget.collisionBytes <= 65536, 'collision package ends within RAM');
    ok(m.budget.spawnBase + m.budget.spawnBytes <= 65536, 'spawn package ends within RAM');

    // ----------------------------------------------- collision.js edge semantics
    const empty = Collision.buildDataset([], []);
    const missFloor = Collision.findFloor(empty, 0, 0, 0);
    eq(missFloor.hit, false, 'floor miss hit flag');
    eq(missFloor.heightRaw, -5500, 'floor miss height sentinel');
    eq(missFloor.typeFlags, 0xffff, 'floor miss typeFlags sentinel');
    eqJson([missFloor.nxRaw, missFloor.nyRaw, missFloor.nzRaw], [0, 0, 0], 'floor miss normals zero');
    const missCeil = Collision.findCeil(empty, 0, 0, 0);
    eq(missCeil.hit, false, 'ceil miss hit flag');
    eq(missCeil.heightRaw, 10000, 'ceil miss height sentinel');
    eq(missCeil.typeFlags, 0xffff, 'ceil miss typeFlags sentinel');
    eqJson([missCeil.nxRaw, missCeil.nyRaw, missCeil.nzRaw], [0, 0, 0], 'ceil miss normals zero');

    const oobFloor = Collision.findFloor(builtDatasets[0], 4096, 0, 0);
    eq(oobFloor.hit, false, 'out-of-bounds X floor miss');
    eq(oobFloor.heightRaw, -5500, 'out-of-bounds X floor sentinel');
    eq(oobFloor.typeFlags, 0xffff, 'out-of-bounds X floor typeFlags');
    const oobFloor2 = Collision.findFloor(builtDatasets[0], 0, 0, -4096);
    eq(oobFloor2.heightRaw, -5500, 'out-of-bounds Z floor sentinel');
    const oobCeil = Collision.findCeil(builtDatasets[0], -4096, 0, 0);
    eq(oobCeil.hit, false, 'out-of-bounds X ceil miss');
    eq(oobCeil.heightRaw, 10000, 'out-of-bounds X ceil sentinel');
    eq(oobCeil.typeFlags, 0xffff, 'out-of-bounds X ceil typeFlags');
    const oobWall = Collision.findWall(builtDatasets[0], 4096, 0, 0, 15, 40);
    eq(oobWall.xRaw, 4096, 'out-of-bounds wall keeps input x');
    eq(oobWall.zRaw, 0, 'out-of-bounds wall keeps input z');
    eq(oobWall.hitCount, 0, 'out-of-bounds wall no hits');
    eq(oobWall.typeFlags, 0xffff, 'out-of-bounds wall typeFlags sentinel');
    const oobWallZ = Collision.findWall(builtDatasets[0], 0, 0, -4096, 15, 40);
    eq(oobWallZ.hitCount, 0, 'out-of-bounds Z wall no hits');
    eq(oobWallZ.typeFlags, 0xffff, 'out-of-bounds Z wall typeFlags sentinel');

    // Synthetic camera-boundary / radius / query tests.
    const floorVerts = [[0, 0, 0], [0, 0, 500], [500, 0, 0]]; // upward +Y normal in raw Q8.8 units
    const floorAllowed = Collision.buildDataset(floorVerts, [{ v0: 0, v1: 1, v2: 2, type: 0x00 }]);
    const floorBlocked = Collision.buildDataset(floorVerts, [{ v0: 0, v1: 1, v2: 2, type: 0x72 }]);
    const ceilVerts = [[0, 0, 0], [500, 0, 0], [0, 0, 500]]; // downward -Y normal
    const ceilAllowed = Collision.buildDataset(ceilVerts, [{ v0: 0, v1: 1, v2: 2, type: 0x00 }]);
    const ceilBlocked = Collision.buildDataset(ceilVerts, [{ v0: 0, v1: 1, v2: 2, type: 0x72 }]);
    const wallVerts = [[-500, 0, 0], [500, 0, 0], [500, 500, 0]]; // vertical plane z=0, normal +Z
    const wallAllowed = Collision.buildDataset(wallVerts, [{ v0: 0, v1: 1, v2: 2, type: 0x00 }]);
    const wallBlocked = Collision.buildDataset(wallVerts, [{ v0: 0, v1: 1, v2: 2, type: 0x72 }]);
    eq(Collision.findFloor(floorAllowed, 0, 100, 0).hit, true, 'synthetic floor test surface hits');
    eq(Collision.findFloor(floorAllowed, 0, 100, 0).heightRaw, 0, 'synthetic floor height 0');
    eq(Collision.findFloor(floorBlocked, 0, 100, 0).hit, false, 'camera boundary floor ignored');
    eq(Collision.findFloor(floorBlocked, 0, 100, 0).heightRaw, -5500, 'camera boundary floor returns miss sentinel');
    eq(Collision.findCeil(ceilAllowed, 0, -100, 0).hit, true, 'synthetic ceil test surface hits');
    eq(Collision.findCeil(ceilBlocked, 0, -100, 0).hit, false, 'camera boundary ceil ignored');
    eq(Collision.findCeil(ceilBlocked, 0, -100, 0).heightRaw, 10000, 'camera boundary ceil returns miss sentinel');
    const wallHit = Collision.findWall(wallAllowed, 0, 100, 10, 0, 40);
    eq(wallHit.hitCount, 1, 'synthetic wall test surface hits');
    eq(wallHit.zRaw, 40, 'synthetic wall pushes out by radius-offset');
    eq(wallHit.typeFlags, 0, 'synthetic wall default typeFlags');
    const wallCam = Collision.findWall(wallBlocked, 0, 100, 10, 0, 40);
    eq(wallCam.hitCount, 0, 'camera boundary wall ignored');
    eq(wallCam.xRaw, 0, 'camera boundary wall leaves x');
    eq(wallCam.zRaw, 10, 'camera boundary wall leaves z');
    eq(wallCam.typeFlags, 0xffff, 'camera boundary wall sentinel');
    const wallClamp = Collision.findWall(wallAllowed, 0, 100, 50, 0, 500);
    const wallClamp200 = Collision.findWall(wallAllowed, 0, 100, 50, 0, 100);
    eq(wallClamp.hitCount, 1, 'wall radius clamp hits');
    eq(wallClamp.xRaw, 0, 'wall radius clamp xRaw');
    eq(wallClamp.zRaw, 100, 'wall radius clamp zRaw (clamped to 200 SM64 units = raw 100)');
    eqJson([wallClamp.xRaw, wallClamp.zRaw, wallClamp.hitCount], [wallClamp200.xRaw, wallClamp200.zRaw, wallClamp200.hitCount], 'wall radius >200 clamps to 200 SM64 units');
    const wallZeroRadius = Collision.findWall(wallAllowed, 0, 100, 50, 0, 0);
    eq(wallZeroRadius.hitCount, 0, 'zero-radius wall query does not hit offset wall');
    eq(Collision.findWall(null, 0, 100, 10, 0, 40).hitCount, 0, 'null dataset wall query returns miss');

    // -------------------------------------- quantized-package independent reference
    const refQuantized = decoded.datasets.map((ds) => createCollisionReference(
      ds.vertices.map((v) => [v[0] * 2, v[1] * 2, v[2] * 2]),
      ds.triangles,
      { f32: false }
    ));
    for (const c of PROBE_CASES) {
      const ds = builtDatasets[c.datasetId];
      const ref = refQuantized[c.datasetId];
      const inp = c.inputs;
      if (c.kind === 'floor' || c.kind === 'ceil') {
        const actual = c.kind === 'floor'
          ? Collision.findFloor(ds, inp.x, inp.y, inp.z)
          : Collision.findCeil(ds, inp.x, inp.y, inp.z);
        const reference = c.kind === 'floor'
          ? ref.findFloor(inp.x, inp.y, inp.z)
          : ref.findCeil(inp.x, inp.y, inp.z);
        checkQuantizedAgainstReference(c.kind, actual, reference, `quantized probe ${c.name}`);
      } else {
        const actual = Collision.findWall(ds, inp.x, inp.y, inp.z, inp.offsetY, inp.radius);
        const reference = ref.findWall(inp.x, inp.y, inp.z, inp.offsetY, inp.radius);
        checkQuantizedAgainstReference('wall', actual, reference, `quantized probe ${c.name}`);
      }
    }

    // Deterministic quantized grid samples + wall probes.
    let seed = 0x9e3779b9;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    let sampleFloorHits = 0, sampleCeilHits = 0, sampleWallHits = 0, wallGridHits = 0;
    for (let i = 0; i < 120; i++) {
      const x = Math.floor((nextRand() * 2 - 1) * 3600);
      const z = Math.floor((nextRand() * 2 - 1) * 3600);
      const yFloor = 3000;
      const yCeil = -500;
      const yWall = 500;
      const fA = Collision.findFloor(builtDatasets[0], x, yFloor, z);
      const fR = refQuantized[0].findFloor(x, yFloor, z);
      if (fA.hit) sampleFloorHits++;
      checkQuantizedAgainstReference('floor', fA, fR, `quantized sample floor #${i} (${x},${yFloor},${z})`);
      const cA = Collision.findCeil(builtDatasets[0], x, yCeil, z);
      const cR = refQuantized[0].findCeil(x, yCeil, z);
      if (cA.hit) sampleCeilHits++;
      checkQuantizedAgainstReference('ceil', cA, cR, `quantized sample ceil #${i} (${x},${yCeil},${z})`);
      const wA = Collision.findWall(builtDatasets[0], x, yWall, z, 15, 40);
      const wR = refQuantized[0].findWall(x, yWall, z, 15, 40);
      if (wA.hitCount > 0) sampleWallHits++;
      checkQuantizedAgainstReference('wall', wA, wR, `quantized sample wall #${i} (${x},${yWall},${z})`);
    }
    for (let dx = -80; dx <= 80; dx += 40) {
      for (let dz = -80; dz <= 80; dz += 40) {
        for (const [dsId, baseX, baseY, baseZ] of [
          [0, 1125, 550, -2425],
          [4, 1063, 365, 424],
        ]) {
          const x = baseX + dx, z = baseZ + dz;
          const a = Collision.findWall(builtDatasets[dsId], x, baseY, z, 15, 40);
          const r = refQuantized[dsId].findWall(x, baseY, z, 15, 40);
          if (a.hitCount > 0) wallGridHits++;
          checkQuantizedAgainstReference('wall', a, r, `quantized wall grid ds${dsId} (${x},${baseY},${z})`);
        }
      }
    }
    ok(sampleFloorHits > 0, 'quantized grid floor samples include hits');
    ok(sampleCeilHits > 0, 'quantized grid ceil samples include hits');
    ok(wallGridHits > 0, 'quantized wall grid samples include hits');

    // --------------------------------- decomp-f32 reference on original SM64 data
    const decompRefs = {};
    for (const spec of [DATASET_SPECS[0], DATASET_SPECS[4]]) {
      const parsed = parsedByKey[spec.sourceKey];
      const p = spec.placementKey ? placements[spec.placementKey] : null;
      const sm64Verts = parsed.vertices.map((v) => (p ? transformVertexIndependent(v, p) : v));
      const tris = [];
      for (const g of parsed.groups) {
        for (const t of g.triangles) {
          tris.push({
            v0: t.v0, v1: t.v1, v2: t.v2,
            type: g.type,
            flags: EXPECTED_GAMEPLAY_FLAGS[g.type],
          });
        }
      }
      decompRefs[spec.id] = createCollisionReference(sm64Verts, tris, { f32: true });
    }
    for (const c of PROBE_CASES) {
      const inp = c.inputs;
      const actual = c.kind === 'floor'
        ? Collision.findFloor(builtDatasets[c.datasetId], inp.x, inp.y, inp.z)
        : c.kind === 'ceil'
          ? Collision.findCeil(builtDatasets[c.datasetId], inp.x, inp.y, inp.z)
          : Collision.findWall(builtDatasets[c.datasetId], inp.x, inp.y, inp.z, inp.offsetY, inp.radius);
      // Unmirror the query X back into the source SM64 right-handed world for
      // the decomp-derived reference geometry and normals.
      const refX = -inp.x;
      const ref = c.kind === 'floor'
        ? decompRefs[c.datasetId].findFloor(refX, inp.y, inp.z)
        : c.kind === 'ceil'
          ? decompRefs[c.datasetId].findCeil(refX, inp.y, inp.z)
          : decompRefs[c.datasetId].findWall(refX, inp.y, inp.z, inp.offsetY, inp.radius);
      if (c.kind === 'floor') {
        ok(actual.hit === ref.hit, `decomp probe ${c.name}: hit existence`);
        ok(actual.type === ref.type, `decomp probe ${c.name}: same surface type (actual 0x${actual.type.toString(16)}, ref 0x${ref.type.toString(16)})`);
        const diff = Math.abs(actual.heightRaw * 2 - ref.heightSm64);
        ok(diff <= 1.5, `decomp probe ${c.name}: floor height within 1.5 SM64 units (diff ${diff}, actual ${actual.heightRaw * 2}, ref ${ref.heightSm64})`);
        ok(
          Math.abs(actual.nx + ref.nx) <= 0.02 &&
          Math.abs(actual.ny - ref.ny) <= 0.02 &&
          Math.abs(actual.nz - ref.nz) <= 0.02,
          `decomp probe ${c.name}: floor normal within 0.02 (mirrored nx)`
        );
      } else if (c.kind === 'ceil') {
        ok(actual.hit === ref.hit, 'decomp probe ceiling: hit existence');
        ok(actual.type === ref.type, `decomp probe ceiling: same surface type (actual 0x${actual.type.toString(16)}, ref 0x${ref.type.toString(16)})`);
        const diff = Math.abs(actual.heightRaw * 2 - ref.heightSm64);
        ok(diff <= 0.1, 'decomp probe ceiling: height within 0.1 SM64 units (diff ' + diff + ', actual ' + (actual.heightRaw * 2) + ', ref ' + ref.heightSm64 + ')');
        ok(
          Math.abs(actual.nx + ref.nx) <= 0.02 &&
          Math.abs(actual.ny - ref.ny) <= 0.02 &&
          Math.abs(actual.nz - ref.nz) <= 0.02,
          'decomp probe ceiling: normal within 0.02 (mirrored nx)'
        );
      } else {
        ok((actual.hitCount > 0) === (ref.hitCount > 0), `decomp probe ${c.name}: same wall hit existence`);
        ok(actual.type === ref.type, `decomp probe ${c.name}: same wall surface type (actual 0x${actual.type.toString(16)}, ref 0x${ref.type.toString(16)})`);
        if (actual.hitCount > 0 && ref.hitCount > 0) {
          const dxSm64 = Math.abs(actual.xRaw * 2 + ref.xSm64);
          const dzSm64 = Math.abs(actual.zRaw * 2 - ref.zSm64);
          ok(dxSm64 <= 2.0 && dzSm64 <= 2.0, `decomp probe ${c.name}: wall push within 2 SM64 units (dx ${dxSm64}, dz ${dzSm64})`);
        }
      }
    }

    if (failures.length) {
      console.error('FAIL bobomb collision');
      for (const f of failures) console.error('  - ' + f);
      process.exit(1);
    }
    console.log(`PASS bobomb collision (${checks} checks)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
