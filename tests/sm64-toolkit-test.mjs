#!/usr/bin/env node
/* Slice 1 regression test: generic SM64 course toolkit + second static profile.
 *
 * Verifies:
 * - toolkit modules under tools/sm64 (assets, decomp parsers, encoders, manifest)
 * - synthetic decomp parser edge cases (geo branch scoping, texture US branch,
 *   collision parse, expressions) and binary codec roundtrips
 * - Bob-omb importer facade remains thin and preserves legacy export names
 * - Inside the Castle lobby profile produces deterministic script/BSROM/manifest
 *   with 9 slots, 619 source triangles, 9 RGBA16 textures, no collision/spawn
 *   output, frozen hashes, and a compilable render script
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assembleBscript } from '../meshEditor/exporter.js';
import * as Toolkit from '../tools/sm64/index.mjs';
import {
  DEFAULT_DECOMP,
  DEFAULT_ROM,
  DEFAULT_OUT,
  EXPECTED_ROM_SHA1,
  EXPECTED_ROM_SIZE,
  RAM_ROWS,
  RAM_BYTES,
  RUNTIME_RESERVE_BYTES,
  MAX_SLOTS,
  ROM_BANK_SIZE,
  COLLISION_MAGIC,
  COLLISION_VERSION,
  COLLISION_TRAILER,
  SPAWN_MAGIC,
  SPAWN_VERSION,
  OBJECT_TYPES,
  MARKER_CAMERA,
  generateBobombMap,
  parseVtxArray,
  decodePngBytes,
  packTexture8bpp,
  buildCollisionPackage,
  decodeCollisionPackage,
  buildSpawnPackage,
  decodeSpawnPackage,
  projectSm64Point,
  verifyRom,
} from '../tools/import-bobomb-map.mjs';
import {
  CASTLE_LOBBY_PROFILE,
  CASTLE_LOBBY_MODEL,
  CASTLE_LOBBY_GEO_BRANCH,
  CASTLE_LOBBY_CAMERA,
  DEFAULT_DECOMP as CASTLE_DECOMP,
  DEFAULT_OUT as CASTLE_OUT,
  generateCastleLobby,
} from '../tools/sm64/profiles/castle-lobby.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
function throws(fn, pattern, msg) {
  checks++;
  try {
    fn();
    failures.push(msg + ' (did not throw)');
  } catch (error) {
    if (pattern && !pattern.test(String(error && error.message ? error.message : error))) {
      failures.push(msg + ' (unexpected error: ' + error.message + ')');
    }
  }
}

async function main() {
  // ------------------------------------------------ generic asset/parser unit tests
  eq(Toolkit.EXPECTED_ROM_SHA1, '9bef1128717f958171a4afac3ed78ee2bb4e86ce', 'toolkit ROM SHA-1 constant');
  eq(Toolkit.EXPECTED_ROM_SIZE, 8 * 1024 * 1024, 'toolkit ROM size constant');
  eq(Toolkit.RAM_BYTES, 65536, 'toolkit RAM bytes');
  eq(Toolkit.MAX_SLOTS, 32, 'toolkit max slots');
  eq(Toolkit.ROM_BANK_SIZE, 65536, 'toolkit ROM bank size');
  ok(CASTLE_DECOMP === DEFAULT_DECOMP, 'castle profile uses shared default decomp root');
  ok(CASTLE_OUT.endsWith('castle-lobby-assets'), 'castle default output folder');
  eq(CASTLE_LOBBY_GEO_BRANCH, 'castle_geo_000F30', 'castle lobby geo branch');
  eq(CASTLE_LOBBY_MODEL, 'castle_inside_area1_lobby', 'castle lobby model name');
  eq(CASTLE_LOBBY_CAMERA.x, 2, 'castle camera x');
  eq(CASTLE_LOBBY_CAMERA.y, 4, 'castle camera y');
  eq(CASTLE_LOBBY_CAMERA.z, 10, 'castle camera z');

  eq(Toolkit.stripComments('a /* x */ b // y\nc'), 'a  b \nc', 'stripComments removes block and line comments');
  eq(Toolkit.evalCInteger('(1 << 4) | 3'), 19, 'evalCInteger handles shifts and OR');
  eq(Toolkit.evalCInteger('0x10 + 2 * 3'), 22, 'evalCInteger handles hex and precedence');
  const vt = parseVtxArray('test', '{{{ 1, 2, 3}, 0, { 10, 20}, {0x80, 0x40, 0x20, 0xff}}}');
  eq(vt.length, 1, 'parseVtxArray entry count');
  eqJson([vt[0].x, vt[0].y, vt[0].z, vt[0].s, vt[0].t], [1, 2, 3, 10, 20], 'parseVtxArray coordinates and UV');
  eqJson(vt[0].rgba, [0x80, 0x40, 0x20, 0xff], 'parseVtxArray RGBA');

  const geoSource = `
    const GeoLayout alpha_geo[] = {
      GEO_OPEN_NODE(),
        GEO_DISPLAY_LIST(LAYER_OPAQUE, dl_a),
        GEO_DISPLAY_LIST(LAYER_ALPHA, dl_b),
      GEO_CLOSE_NODE(),
    };
    const GeoLayout beta_geo[] = {
      GEO_OPEN_NODE(),
        GEO_DISPLAY_LIST(LAYER_OPAQUE, dl_c),
      GEO_CLOSE_NODE(),
    };
  `;
  eqJson(Toolkit.parseGeoDisplayLists(geoSource), [
    { layer: 'LAYER_OPAQUE', dl: 'dl_a' },
    { layer: 'LAYER_ALPHA', dl: 'dl_b' },
    { layer: 'LAYER_OPAQUE', dl: 'dl_c' },
  ], 'parseGeoDisplayLists without branch scans all layouts');
  eqJson(Toolkit.parseGeoDisplayLists(geoSource, { branch: 'alpha_geo' }), [
    { layer: 'LAYER_OPAQUE', dl: 'dl_a' },
    { layer: 'LAYER_ALPHA', dl: 'dl_b' },
  ], 'parseGeoDisplayLists branch scopes one layout');
  eqJson(Toolkit.parseGeoDisplayLists(geoSource, { branch: 'beta_geo' }), [
    { layer: 'LAYER_OPAQUE', dl: 'dl_c' },
  ], 'parseGeoDisplayLists branch beta');
  throws(() => Toolkit.parseGeoDisplayLists(geoSource, { branch: 'missing_geo' }), /Unknown GeoLayout branch/, 'unknown geo branch throws');

  const texSource = `
    ALIGNED8 static const Texture tex_plain[] = {
    #include "levels/x/plain.rgba16.inc.c"
    };
    ALIGNED8 static const Texture tex_region[] = {
    #ifdef VERSION_JP
    #include "levels/x/region_jp.rgba16.inc.c"
    #else
    #include "levels/x/region_us.rgba16.inc.c"
    #endif
    };
  `;
  const texUs = Toolkit.parseTextureIncludes(texSource);
  const texJp = Toolkit.parseTextureIncludes(texSource, { version: 'jp' });
  eq(texUs.get('tex_plain'), 'levels/x/plain.rgba16.png', 'parseTextureIncludes ALIGNED8 plain');
  eq(texUs.get('tex_region'), 'levels/x/region_us.rgba16.png', 'parseTextureIncludes US branch');
  eq(texJp.get('tex_region'), 'levels/x/region_jp.rgba16.png', 'parseTextureIncludes JP branch');

  const surfaces = Toolkit.parseSurfaceTerrainDefines('#define SURFACE_DEFAULT 0x00\n#define SURFACE_SLIPPERY 0x01\n');
  eq(surfaces.byName.SURFACE_DEFAULT, 0, 'surface define default');
  eq(surfaces.byCode.get(1), 'SURFACE_SLIPPERY', 'surface define reverse map');
  const colSource = `
    const Collision test_col[] = {
      COL_INIT(),
      COL_VERTEX_INIT(3),
      COL_VERTEX(0, 0, 0),
      COL_VERTEX(10, 0, 0),
      COL_VERTEX(0, 10, 0),
      COL_TRI_INIT(SURFACE_DEFAULT, 1),
      COL_TRI(0, 1, 2),
      COL_TRI_STOP(),
      COL_SPECIAL_INIT(1),
      SPECIAL_OBJECT(special_bubble_tree, 1, 2, 3),
      COL_END(),
    };
  `;
  const parsedCol = Toolkit.parseCollisionSource(colSource, 'synthetic/collision.inc.c', 'test_col', surfaces, {
    vertexCount: 3, triangleCount: 1, groupCount: 1, specialCount: 1,
  });
  eq(parsedCol.vertices.length, 3, 'parseCollisionSource vertex count');
  eq(parsedCol.triangles.length, 1, 'parseCollisionSource triangle count');
  eq(parsedCol.groups[0].typeName, 'SURFACE_DEFAULT', 'parseCollisionSource group type');
  eqJson(parsedCol.specials[0].position, [1, 2, 3], 'parseCollisionSource special position');

  // Asset decode helpers.
  const rgba16 = Toolkit.decodeRgba16(Buffer.from([0xf8, 0x01, 0x00, 0x00]), 2, 1);
  eqJson([...rgba16], [255, 0, 0, 255, 0, 0, 0, 0], 'decodeRgba16 decodes red opaque and transparent black');
  const ia16 = Toolkit.decodeIa16(Buffer.from([0x40, 0x80, 0xff, 0x00]), 2, 1);
  eqJson([...ia16], [0x40, 0x40, 0x40, 0x80, 255, 255, 255, 0], 'decodeIa16 intensity/alpha');
  const decIa = Toolkit.decodeTexture('textures/x/test.ia16.png', { width: 1, height: 1, raw: Buffer.from([0x20, 0x90]) }, 'IA');
  eqJson([...decIa.rgba], [0x20, 0x20, 0x20, 0x90], 'decodeTexture picks IA16 by asset extension');
  eq(typeof Toolkit.sm64FogToBssembler, 'function', 'sm64FogToBssembler exported');
  throws(() => decodePngBytes(), /PNG decoding is intentionally not used/, 'decodePngBytes remains unsupported');

  // 8bpp packing and BSROM writer.
  const packed = packTexture8bpp(2, 2, new Uint8Array([
    255, 0, 0, 255,
    0, 255, 0, 255,
    0, 0, 255, 255,
    255, 0, 0, 255,
  ]));
  ok(packed.bytes.length > 0 && packed.stats.exact === true && packed.stats.opaqueColors === 3, 'packTexture8bpp exact palette');
  eq(packed.stats.transparentPixels, 0, 'packTexture8bpp transparent pixel count');
  eq(packed.meta.transparentIndex, null, 'packTexture8bpp no color key without transparency');
  const bsromText = Toolkit.writeBsrom(new Map([[0, Buffer.from([1, 2, 0, 0])], [2, Buffer.from([9])]]), { comment: 'test image' });
  ok(bsromText.startsWith('BSROM 1\n; test image\nBANK 0 2\n'), 'writeBsrom header and trimmed bank length');
  ok(bsromText.includes('BANK 2 1\n'), 'writeBsrom keeps non-contiguous bank');
  eq(Toolkit.formatAddr(0x12345), '9029u16', 'formatAddr masks u16');

  // Package codecs roundtrip.
  const colPkg = buildCollisionPackage([{
    id: 0, name: 'synthetic', flags: 1,
    vertices: [{ x: 1, y: -2, z: 3 }, { x: 4, y: 5, z: -6 }, { x: 7, y: 8, z: 9 }],
    triangles: [{ v0: 0, v1: 1, v2: 2, type: 0, flags: 4 }],
  }]);
  eq(colPkg.bytes.toString('ascii', 0, 4), COLLISION_MAGIC, 'collision package magic');
  eq(colPkg.bytes.readUInt8(4), COLLISION_VERSION, 'collision package version');
  eq(colPkg.bytes.toString('ascii', colPkg.bytes.length - 4), COLLISION_TRAILER, 'collision package trailer');
  const colDec = decodeCollisionPackage(colPkg.bytes);
  eq(colDec.datasetCount, 1, 'collision package roundtrip dataset count');
  eqJson(colDec.datasets[0].vertices, [[1, -2, 3], [4, 5, -6], [7, 8, 9]], 'collision package roundtrip vertices');
  eqJson(colDec.datasets[0].triangles, [{ v0: 0, v1: 1, v2: 2, type: 0, flags: 4 }], 'collision package roundtrip triangle');
  const spawnPkg = buildSpawnPackage([{
    typeId: 3, yawByte: 128, actMask: 63, param: 5, positionRawQ88: [-100, 200, 300],
  }]);
  eq(spawnPkg.bytes.toString('ascii', 0, 4), SPAWN_MAGIC, 'spawn package magic');
  eq(spawnPkg.bytes.readUInt8(4), SPAWN_VERSION, 'spawn package version');
  const spawnDec = decodeSpawnPackage(spawnPkg.bytes);
  eq(spawnDec.recordCount, 1, 'spawn package roundtrip count');
  eqJson(spawnDec.records[0], { type: 3, yaw: 128, act: 63, param: 5, x: -100, y: 200, z: 300 }, 'spawn package roundtrip record');
  throws(() => decodeSpawnPackage(Buffer.from('BSPN')), /Spawn package too short/, 'short spawn package rejected');

  // Manifest/budget helpers and ROM guard.
  const budget = Toolkit.buildBudgetReport({ requiredBytes: 23638, runtimeReserveBytes: RUNTIME_RESERVE_BYTES });
  eqJson([budget.limitBytes, budget.requiredBytes, budget.headroomBytes, budget.ok], [65536, 23638, 41898, true], 'budget report');
  eq(Toolkit.buildBudgetReport({ requiredBytes: 70000 }).ok, false, 'budget report rejects over-limit');
  const limits = Toolkit.buildLimitsReport({ slotCount: 9, textureBankBytes: 19272, payloadBankBytes: 17494 });
  eqJson([limits.maxSlots, limits.slotCount, limits.slotHeadroom, limits.slotCountOk, limits.textureBankOk, limits.payloadBankOk], [32, 9, 23, true, true, true], 'limits report');
  eq(Toolkit.buildLimitsReport({ slotCount: 33 }).slotCountOk, false, 'limits report rejects slot overflow');
  const view = Toolkit.cameraView({ name: 'view', x: 1, y: 2, z: -3, yaw: 1, pitch: 2, fov: 60 }, { note: 'hello' });
  eqJson(view.positionRawQ88, [256, 512, -768], 'cameraView raw Q8.8');
  eq(view.note, 'hello', 'cameraView optional note');
  throws(() => verifyRom(Buffer.alloc(4), { expectedSize: 8, expectedSha1: 'x' }), /Unexpected ROM size 4; expected 8 bytes/, 'verifyRom rejects size');
  throws(() => verifyRom(Buffer.alloc(4), { expectedSize: 4, expectedSha1: 'deadbeef' }), /does not match supplied US ROM/, 'verifyRom rejects SHA-1');
  throws(() => buildCollisionPackage([]), /Invalid collision dataset count/, 'empty collision package rejected');

  // ------------------------------------------------ Bob-omb thin profile facade
  const importerPath = path.join(ROOT, 'tools', 'import-bobomb-map.mjs');
  const importerSource = fs.readFileSync(importerPath, 'utf8');
  ok(fs.statSync(importerPath).size < 10000, 'Bob-omb importer facade stays thin (<10 KB)', fs.statSync(importerPath).size);
  ok(importerSource.includes("from './sm64/profiles/bobomb.mjs'"), 'Bob-omb importer imports profile module');
  ok(importerSource.includes("from './sm64/index.mjs'"), 'Bob-omb importer re-exports toolkit');
  ok(!/function\s+collectModelDraws|function\s+parseVtxArray|function\s+generateBobombMap/.test(importerSource), 'Bob-omb importer has no inlined toolkit logic');
  for (const rel of [
    'tools/sm64/assets.mjs', 'tools/sm64/decomp.mjs', 'tools/sm64/geometry.mjs',
    'tools/sm64/encoders.mjs', 'tools/sm64/manifest.mjs', 'tools/sm64/static-course.mjs',
    'tools/sm64/profiles/bobomb.mjs', 'tools/sm64/profiles/castle-lobby.mjs',
  ]) {
    ok(fs.existsSync(path.join(ROOT, rel)), `toolkit/profile module exists: ${rel}`);
  }
  ok(typeof generateBobombMap === 'function', 'generateBobombMap export preserved');
  ok(typeof parseVtxArray === 'function' && typeof packTexture8bpp === 'function', 'legacy helper exports preserved');
  ok(typeof buildCollisionPackage === 'function' && typeof decodeCollisionPackage === 'function', 'collision codec exports preserved');
  ok(typeof buildSpawnPackage === 'function' && typeof decodeSpawnPackage === 'function', 'spawn codec exports preserved');
  ok(typeof projectSm64Point === 'function' && typeof verifyRom === 'function', 'projection/ROM exports preserved');
  eq(EXPECTED_ROM_SHA1, '9bef1128717f958171a4afac3ed78ee2bb4e86ce', 'importer legacy ROM SHA-1');
  eq(EXPECTED_ROM_SIZE, 8 * 1024 * 1024, 'importer legacy ROM size');
  eq(DEFAULT_ROM, path.join(DEFAULT_DECOMP, 'Super Mario 64 (USA).z64'), 'importer legacy DEFAULT_ROM');
  eq(DEFAULT_OUT, path.join(ROOT, 'bobomb-assets'), 'importer legacy DEFAULT_OUT');
  eq(RAM_ROWS, 2048, 'importer legacy RAM rows');
  eq(MAX_SLOTS, 32, 'importer legacy max slots');
  eq(ROM_BANK_SIZE, 65536, 'importer legacy bank size');
  eq(OBJECT_TYPES.length, 33, 'importer legacy OBJECT_TYPES count');
  eq(Object.keys(OBJECT_TYPES[0]).join(','), 'id,key,description', 'OBJECT_TYPES entry shape');
  eq(MARKER_CAMERA.name, 'markers', 'importer legacy MARKER_CAMERA');
  eq(Toolkit.projectSm64Point, projectSm64Point, 'projectSm64Point re-exported from toolkit');

  // ------------------------------------------------ castle lobby static profile
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-sm64-toolkit-'));
  try {
    const outA = path.join(tmpRoot, 'a');
    const outB = path.join(tmpRoot, 'b');
    const resA = await generateCastleLobby({ outDir: outA, quiet: true });
    const resB = await generateCastleLobby({ outDir: outB, quiet: true });
    const manifest = resA.manifest;
    const script = fs.readFileSync(path.join(outA, 'castle_lobby.bs'), 'utf8');
    const bsrom = fs.readFileSync(path.join(outA, 'castle_lobby.bsrom'), 'utf8');
    const manifestText = fs.readFileSync(path.join(outA, 'castle_lobby.manifest.json'), 'utf8');

    eqJson(fs.readdirSync(outA).sort(), ['castle_lobby.bs', 'castle_lobby.bsrom', 'castle_lobby.manifest.json'], 'castle emits exactly static files');
    eq(script, resA.script, 'returned script matches file');
    eq(bsrom, resA.bsromText, 'returned BSROM matches file');
    ok(!fs.existsSync(path.join(outA, 'castle_lobby_collision_probe.bs')), 'castle emits no collision probe');
    ok(!fs.existsSync(path.join(outA, 'castle_lobby_spawn_probe.bs')), 'castle emits no spawn probe');

    eq(manifest.schema, 'bssembler-sm64-static-course-manifest', 'castle manifest schema');
    eq(manifest.version, 2, 'castle manifest version');
    eq(manifest.profile, 'castle-inside-lobby-area1', 'castle manifest profile');
    eq(manifest.generator, 'tools/import-castle-lobby.mjs', 'castle manifest generator');
    eq(manifest.source.rom.sha1, EXPECTED_ROM_SHA1, 'castle ROM SHA-1');
    eq(manifest.source.rom.verified, true, 'castle ROM verified');
    eq(manifest.source.rom.bytes, 8388608, 'castle ROM byte count');
    eq(manifest.source.filesSha256['levels/castle_inside/areas/1/geo.inc.c'],
      '0ed3e71d1e5a2e893b93711dd70b7eb6b105b8bf5ed8f9a2068f13a12f1f72fd', 'castle bound geo hash');
    eq(manifest.source.filesSha256['levels/castle_inside/texture.inc.c'],
      '27ed200aa15206e8afeac8fbd9a6d7dc3faa31ed1a2dc29b836e9bb3a0e5ba0f', 'castle bound texture include hash');
    eq(manifest.models[0].source.geoBranch, 'castle_geo_000F30', 'castle model geo branch recorded');
    eqJson(manifest.models[0].source.geoEntries.map((e) => e.displayList), [
      'inside_castle_seg7_dl_07028FD0',
      'inside_castle_seg7_dl_07029578',
      'inside_castle_seg7_dl_0702A650',
      'inside_castle_seg7_dl_0702AA10',
      'inside_castle_seg7_dl_0702AB20',
    ], 'castle branch display lists');
    eqJson(manifest.models[0].slots, [0, 1, 2, 3, 4, 5, 6, 7, 8], 'castle model all slots');
    eq(manifest.models[0].materialCount, 9, 'castle model material count');
    eq(manifest.models[0].sourceTriangles, 619, 'castle source triangles');
    eq(manifest.models[0].triangleCount, 651, 'castle output triangles');
    eq(manifest.models[0].vertexCount, 637, 'castle output vertices');
    eq(manifest.models[0].textured, true, 'castle model fully textured');
    eqJson(manifest.models[0].bounds.rawQ88, { min: [-538, -25, -818], max: [1561, 871, 1357] }, 'castle bounds raw Q8.8');
    eq(manifest.counts.modelSlots, 9, 'castle counts slots');
    eq(manifest.counts.includedTextures, 9, 'castle counts textures');
    eq(manifest.counts.excludedMaterialSlots, 0, 'castle counts excluded');
    eq(manifest.counts.excludedTriangles, 0, 'castle excluded triangles');
    eq(manifest.counts.totalSourceTriangles, 619, 'castle total source triangles');
    eq(manifest.slots.length, 9, 'castle slots length');
    eqJson(manifest.slots.map((s) => [s.slot, s.layer, s.name, s.sourceTriangles, s.triangleCount, s.payloadBytes]), [
      [0, 'LAYER_OPAQUE', 'inside_09005000', 166, 166, 4590],
      [1, 'LAYER_OPAQUE', 'inside_09004000', 72, 72, 2052],
      [2, 'LAYER_OPAQUE', 'inside_09003800', 24, 24, 624],
      [3, 'LAYER_OPAQUE', 'inside_09001000', 108, 108, 2838],
      [4, 'LAYER_OPAQUE', 'inside_09000000', 175, 175, 4702],
      [5, 'LAYER_OPAQUE', 'inside_09008000', 32, 32, 816],
      [6, 'LAYER_TRANSPARENT_DECAL', 'inside_castle_seg7_texture_07000800', 8, 8, 222],
      [7, 'LAYER_ALPHA', 'inside_09008800', 32, 64, 1584],
      [8, 'LAYER_ALPHA', 'inside_castle_seg7_texture_07002000', 2, 2, 66],
    ], 'castle slot table');
    eq(manifest.slots[7].twoSided, true, 'alpha slot 7 is two-sided');
    eq(manifest.slots[6].texture.hasTransparency, true, 'decal slot 6 has color key');
    eq(manifest.slots[6].texture.colorKey, 255, 'decal slot 6 key index');
    eq(manifest.slots[0].texture.hasTransparency, false, 'opaque slot 0 no transparency');
    eqJson(manifest.textures.map((t) => [t.asset, t.length, t.format, t.colorKey]), [
      ['levels/castle_inside/1.rgba16.png', 1800, 'RGBA16', 255],
      ['levels/castle_inside/3.rgba16.png', 2824, 'RGBA16', 255],
      ['textures/inside/inside_castle_textures.00000.rgba16.png', 2824, 'RGBA16', null],
      ['textures/inside/inside_castle_textures.01000.rgba16.png', 2824, 'RGBA16', null],
      ['textures/inside/inside_castle_textures.03800.rgba16.png', 1800, 'RGBA16', null],
      ['textures/inside/inside_castle_textures.04000.rgba16.png', 1800, 'RGBA16', null],
      ['textures/inside/inside_castle_textures.05000.rgba16.png', 1800, 'RGBA16', null],
      ['textures/inside/inside_castle_textures.08000.rgba16.png', 1800, 'RGBA16', null],
      ['textures/inside/inside_castle_textures.08800.rgba16.png', 1800, 'RGBA16', 255],
    ], 'castle texture bank assets');
    ok(manifest.textures.every((t) => t.width > 0 && t.height > 0 && t.blockSha256.length === 64), 'castle texture metadata complete');
    eq(manifest.skyColor.join(','), '18,16,26', 'castle fixed sky color');
    eq(manifest.sky.mode, 'flat-fixed', 'castle sky mode');
    eq(manifest.sky.background.sm64, 'GEO_BACKGROUND_COLOR(0x0001) inside GEO_NODE_ORTHO(100)', 'castle background provenance');
    eq(manifest.fog, null, 'castle has no fog');
    eqJson(manifest.camera.positionRawQ88, [512, 1024, 2560], 'castle camera raw position');
    eq(manifest.cameras.lobby.name, 'lobby', 'castle camera view name');
    eq(manifest.payload.bytes, 17494, 'castle payload bytes');
    eq(manifest.payload.sha256, '31ef8ea12b40bdd5638f4b6e8f2ce78fd79436ab7c0c220e0c0455a48d43ec33', 'castle payload hash');
    eq(manifest.bsrom.bank0Bytes, 19272, 'castle bank0 bytes');
    eq(manifest.bsrom.bank0Sha256, 'a64c0762d8e543f7ab608ea180e44247f7e9e35cbca8ff73b58b592f1e3e28ca', 'castle bank0 hash');
    eq(manifest.bsrom.bank1Bytes, 17494, 'castle bank1 bytes');
    eq(manifest.bsrom.bank1Sha256, '31ef8ea12b40bdd5638f4b6e8f2ce78fd79436ab7c0c220e0c0455a48d43ec33', 'castle bank1 hash');
    eq(manifest.bsrom.bytes, 49774, 'castle BSROM bytes');
    eq(manifest.bsrom.sha256, '44b57a6305d2069d8e0d7305da6d09e18164c24ea8229db8b0d3ff526d0e61f8', 'castle BSROM hash');
    eq(manifest.bsrom.banks, 2, 'castle BSROM bank count');
    ok(!Object.prototype.hasOwnProperty.call(manifest, 'collision'), 'castle manifest has no collision key');
    ok(!Object.prototype.hasOwnProperty.call(manifest, 'spawnTable'), 'castle manifest has no spawnTable key');
    ok(!Object.prototype.hasOwnProperty.call(manifest, 'placements'), 'castle manifest has no placements key');
    ok(!Object.prototype.hasOwnProperty.call(manifest, 'play'), 'castle manifest has no play key');
    eqJson([manifest.limits.slotHeadroom, manifest.limits.slotCountOk, manifest.limits.textureBankOk, manifest.limits.payloadBankOk], [23, true, true, true], 'castle limits');
    eqJson([manifest.budget.requiredBytes, manifest.budget.headroomBytes, manifest.budget.ok, manifest.budget.payloadBase], [23638, 41898, true, 2048], 'castle budget');
    eqJson([manifest.program.file, manifest.program.camera, manifest.program.compiledBytes, manifest.program.scriptBytes], ['castle_lobby.bs', 'lobby', 465, 1307], 'castle program record');
    eq(manifest.program.sha256, '8f0226103d3b29ee14ce634c65ce01bedc0547b76f1d42bb547da2a044182552', 'castle script hash');
    eq(manifest.program.compiledSha256, 'b97c960cef3143ab5909b1ac0a1fa592133a3e810452b712f69b24ccb44b0ef6', 'castle compiled hash');

    eq(sha256(Buffer.from(script, 'utf8')), manifest.program.sha256, 'castle script file hash');
    eq(sha256(Buffer.from(bsrom, 'utf8')), manifest.bsrom.sha256, 'castle BSROM file hash');
    eq(sha256(Buffer.from(manifestText, 'utf8')), '8a3297619255521b08b3da11313d7f8fbd3b1e2e179b1555432e89fd40d8b439', 'castle manifest file hash');
    ok(bsrom.startsWith('BSROM 1\n; Bssembler banked ROM image (Inside the Castle lobby static profile)\n'), 'castle BSROM header');
    ok(bsrom.includes('BANK 0 19272\n'), 'castle BSROM bank 0 length header');
    ok(bsrom.includes('BANK 1 17494\n'), 'castle BSROM bank 1 length header');
    ok(!bsrom.includes('BANK 2'), 'castle BSROM has no collision bank');
    ok(!bsrom.includes('BANK 3'), 'castle BSROM has no spawn bank');

    ok(script.startsWith('; Inside the Castle area 1 lobby static render (generated; do not edit by hand)\n'), 'castle script header');
    ok(script.includes('; View: lobby; flat sky; regenerate with: node tools/import-castle-lobby.mjs\n'), 'castle script view header');
    ok(script.includes('ramh16(2048)\noclk(1)\nfps16(30)\nromb(1)\nipt16(0u16, 2048u16, 17494u16)\n'), 'castle script loader block');
    eq((script.match(/^texmeshdef\(/gm) || []).length, 9, 'castle script texmeshdef count');
    eq((script.match(/^mesh\(/gm) || []).length, 9, 'castle script mesh draw count');
    ok(script.includes('loc:frame\nrgb(18, 16, 26)\nscene(512, 1024, 2560, 128, 238, 65)\n'), 'castle script frame/camera block');
    ok(!/^fog\(/m.test(script), 'castle script has no fog command');
    ok(script.includes('mshow()\nsyn()\njmp(to:frame)\next()\n'), 'castle script frame loop tail');
    ok(script.includes('texmeshdef(7, 17892u16, 40u16, 18132u16, 64u16, 18708u16, 0, 17472u16)'), 'castle script alpha slot 7 descriptor');
    ok(script.includes('texmeshdef(8, 19476u16, 4u16, 19500u16, 2u16, 19518u16, 0, 1800u16)'), 'castle script alpha slot 8 descriptor');

    const compiled = await assembleBscript(script);
    eq(compiled.bytes.length, manifest.program.compiledBytes, 'castle script compiles to manifest byte count');
    eq(sha256(Buffer.from(compiled.bytes)), manifest.program.compiledSha256, 'castle script compiled hash');
    eq(compiled.bits.replace(/\n/g, '').length, compiled.bytes.length * 8, 'castle compiled bit length matches bytes');

    // Determinism: second run files byte-identical.
    for (const name of ['castle_lobby.bs', 'castle_lobby.bsrom', 'castle_lobby.manifest.json']) {
      const a = fs.readFileSync(path.join(outA, name));
      const b = fs.readFileSync(path.join(outB, name));
      ok(a.equals(b), `second castle run byte-identical: ${name}`);
    }
    eqJson(resB.manifest.bsrom, manifest.bsrom, 'second run manifest BSROM fields stable');
    eqJson(resB.manifest.program, manifest.program, 'second run manifest program fields stable');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error('FAIL sm64 toolkit');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`PASS sm64 toolkit (${checks} checks)`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
