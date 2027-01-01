#!/usr/bin/env node
/* Slice 2 regression test: shared gameplay runtime + Bob-omb Stage 7 play artifacts.
 *
 * Deterministic, headless (no browser, no network):
 * - pure-JS gameplay simulator: grounded spawn, walk speed/direction, jump/landing
 *   without tunneling, wall collision, fall-out respawn, checkerboard lift, launcher
 * - shared runtime generation: compiled size/hash, fixed 30 fps, script options,
 *   manifest/artifact consistency, embedded mesh blob (lift/cannon/warp) inside
 *   compiled program while medium-poly Mario geometry lives in BSROM bank 7 and
 *   Tier 2 entity geometry/tables live in BSROM bank 9 (textures in bank 8)
 * - RAM budget against manifest, 64 KB limit and 256-byte payload gap
 * - all 11 reachability routes replayed with the pure-JS simulator; bridge crosses
 *   seesaw collision dataset 4; gate/warp nodes are not required
 * - frozen Stage 0-5 map artifacts preserved byte-identically; isolated play build
 *   deterministically regenerates the seven play artifacts without touching legacy files
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assembleBscript } from '../meshEditor/exporter.js';
import {
  DEFAULT_ASSETS_DIR,
  DEFAULT_PLAY_MANIFEST,
  DEFAULT_REACHABILITY_FILE,
  PLAY_BUMP_BYTES,
  RUNTIME_RESERVE_BYTES,
  PLAY_COLLISION_DATASET_IDS,
  PLAYER_PLACEHOLDER_SLOT,
  ELEVATOR_SLOT,
  CANNON_MARKER_SLOT,
  ELEVATOR_METHOD,
  CANNON_METHOD,
  PLAY_PLATFORMS,
  PLAY_LAUNCHERS,
  parseBsromText,
  loadBobombAssets,
  simulateRoute,
  generateBobombPlay,
  Collision,
} from '../tools/sm64/profiles/bobomb-stage6.mjs';
import {
  GAMEPLAY_PHYSICS_DEFAULTS,
  GAMEPLAY_KEY_CODES,
  GAMEPLAY_CONTROLS,
  GAMEPLAY_TELEMETRY_FIELDS,
  PLAYER_MESH_DEFAULT,
  PLATFORM_METHOD,
  LAUNCHER_METHOD,
  buildGameplayProgram,
  buildPlayerMesh,
  buildPlatformMesh,
  buildMarkerMesh,
} from '../tools/sm64/gameplay-runtime.mjs';
import {
  createGameplaySim,
  PLAY_SIM_DATASET_BUFFER_RAW,
  PLAY_SIM_KILL_Y_RAW_DEFAULT,
} from '../tools/sm64/play-sim.mjs';
import {
  ENTITY_TELEMETRY_KEY,
  GAMEPLAY_ENTITY_TELEMETRY_FIELDS,
} from '../tools/sm64/gameplay-runtime.mjs';
import {
  loadPlayerModelAssets,
  PLAYER_FLAT_SLOT,
  PLAYER_ATLAS_SLOT,
  PLAYER_TEXTURE_BANK,
  PLAYER_GEOMETRY_BANK,
  PLAYER_ATLAS_WIDTH,
  PLAYER_ATLAS_HEIGHT,
} from '../tools/sm64/player-model.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS_DIR = DEFAULT_ASSETS_DIR;

const EXPECTED = Object.freeze({
  mapManifestSha256: 'f4c4749edaefe559aabdb4edacc35ebca8675dca3f5685b705a55061523d2bcb',
  mapBsromSha256: 'd25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef',
  mapBsromBytes: 101221,
  bank0Sha256: '6809387bd7cc2627cb539644bdfccb287c464da133d72ec248438ac942f5e2fa',
  bank1Sha256: '21f7737c988c6a5dacf3acd043bcda533307628a1643e08ab6866d493ccb88b0',
  bank2Sha256: '892b8eb99084eeb270d22082bc774d56eca922a0fa1b8bec127c38295b549b73',
  bank3Sha256: '0fa1c4a716fdd9af688580794988dc3b25ed65ab276f1aba6732597c7a4af80a',
  playScriptSha256: '51c035dbe9030f27ef8937b50026049a9473dc1feadbd6b8669708397964737b',
  playScriptBytes: 39328,
  playCompiledBytes: 6732,
  playCompiledSha256: '3d194e3dd1c9e9c4c776a70d8495703c8d84ebfb030cae9247049aaa12edad66',
  playManifestSha256: '5cb99aa723329d621fc58ea06a2523643d0ebaf6260f0c84bfb16d80a69f76d8',
  playBsromSha256: '30209d5825982f10badd4140ebe400c25c43d3933d57c10ded8fe114e2ced1fd',
  playerAtlasSha256: '2ccd7bfbab226348021bd254b0291ea75324db55d0a702dde2306f75bb0a57c1',
  playerGeometrySha256: '5db4bef5fb7b04b894683e92c19b7cd76d7446564a13281596af50862e709a7b',
  propsViewSha256: '4be5d0172e96e43067117b469be80b21e1ffb8276047295333108dff2071ded6',
  propsWarpViewSha256: '7436f4c69ce0ae03d6d09bf0f1d0301dc398e88c77b80a7a725e688d71b29381',
  entitiesViewSha256: 'f4bfc603b389fe214195a25b4c35363c094f0a22811dbd897e7ab2127cf6c699',
  reachabilitySha256: '0099f93a7b72b9e5b878ff240b7610d763d0403b3a53ec72e80ce9c1512637b0',
  legacyFiles: Object.freeze({
    'bobomb_map.bsrom': 'd25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef',
    'bobomb_map.manifest.json': 'f4c4749edaefe559aabdb4edacc35ebca8675dca3f5685b705a55061523d2bcb',
    'bobomb_map.bs': '092549295e9321840eeef86dda0d5153c8f56ac6aeaf0eea0a4514164d8b428e',
    'bobomb_map_spawn.bs': 'd6f0f4c304e7a73c32dac454557b716a6dd9e1286622bdc6fe41635d32846fcd',
    'bobomb_collision_probe.bs': '48e9a82af2f49520bd0731b41af73bd4ec615575f6a39ba737154c7dbe254547',
    'bobomb_spawn_probe.bs': 'a41ab08e5389b2a82c529adea856eb449c7f813022fffbb25a20ae4d1ed4fa92',
    'bobomb_spawn_view.bs': 'fd14b7a74238fb5afe7c8cb31c755a503c45a1563195475798dc3e47b785e7fb',
    'bobomb_spawn_markers.bs': '29c240a4e45e9cc0abec6b68e13d6edb9f6322888e23e46344278eb1a6e97c86',
  }),
});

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
function u16(v) {
  const x = Math.round(v);
  return ((x % 65536) + 65536) % 65536;
}
function round1(v) {
  return Math.round(v * 10) / 10;
}
function snapshotDir(dir) {
  const files = {};
  const walk = (rel) => {
    const names = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of names) {
      const childRel = rel ? path.join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) walk(childRel);
      else files[childRel.replace(/\\/g, '/')] = sha256(fs.readFileSync(path.join(dir, childRel)));
    }
  };
  walk('');
  return files;
}

function makeSyntheticFloor() {
  return Collision.buildDataset([
    { x: -2000, y: 0, z: -2000 },
    { x: 2000, y: 0, z: 2000 },
    { x: 2000, y: 0, z: -2000 },
    { x: -2000, y: 0, z: 2000 },
  ], [
    { v0: 0, v1: 1, v2: 2 },
    { v0: 0, v1: 3, v2: 1 },
  ]);
}

function makeSyntheticWall() {
  return Collision.buildDataset([
    { x: -2000, y: 0, z: -2000 },
    { x: 2000, y: 0, z: 2000 },
    { x: 2000, y: 0, z: -2000 },
    { x: -2000, y: 0, z: 2000 },
    { x: -500, y: 0, z: 200 },
    { x: -500, y: 300, z: 200 },
    { x: 500, y: 300, z: 200 },
    { x: 500, y: 0, z: 200 },
  ], [
    { v0: 0, v1: 1, v2: 2 },
    { v0: 0, v1: 3, v2: 1 },
    { v0: 4, v1: 5, v2: 6 },
    { v0: 4, v1: 6, v2: 7 },
  ]);
}

async function main() {
  const mapManifestPath = path.join(ASSETS_DIR, 'bobomb_map.manifest.json');
  const mapBsromPath = path.join(ASSETS_DIR, 'bobomb_map.bsrom');
  if (!fs.existsSync(mapManifestPath) || !fs.existsSync(mapBsromPath)) {
    console.log('SKIP bobomb play (frozen Bob-omb map artifacts not present)');
    return;
  }

  const assets = loadBobombAssets(ASSETS_DIR);
  const mapManifest = assets.manifest;
  const mapManifestText = assets.manifestText;
  const mapBsromText = assets.bsromText;

  // ================================================ frozen Stage 0-5 map artifacts
  for (const [file, expectedHash] of Object.entries(EXPECTED.legacyFiles)) {
    const filePath = path.join(ASSETS_DIR, file);
    ok(fs.existsSync(filePath), `frozen legacy map file exists: ${file}`);
    if (fs.existsSync(filePath)) {
      eq(sha256(fs.readFileSync(filePath)), expectedHash, `frozen legacy map file hash unchanged: ${file}`);
    }
  }
  eq(sha256(Buffer.from(mapManifestText, 'utf8')), EXPECTED.mapManifestSha256, 'map manifest text SHA-256');
  eq(sha256(Buffer.from(mapBsromText, 'utf8')), EXPECTED.mapBsromSha256, 'map BSROM text SHA-256');
  eq(Buffer.byteLength(mapBsromText, 'utf8'), EXPECTED.mapBsromBytes, 'map BSROM byte size');
  eq(mapManifest.schema, 'bssembler-bobomb-map-manifest', 'map manifest schema');
  eq(mapManifest.version, 5, 'map manifest version');
  eq(mapManifest.generator, 'tools/import-bobomb-map.mjs', 'map manifest generator');
  eq(mapManifest.bsrom.sha256, EXPECTED.mapBsromSha256, 'map manifest BSROM hash');
  eq(mapManifest.bsrom.bytes, EXPECTED.mapBsromBytes, 'map manifest BSROM bytes');
  eq(mapManifest.bsrom.banks, 4, 'map manifest BSROM bank count');
  eq(mapManifest.budget.limitBytes, 65536, 'map manifest budget limit');
  eq(mapManifest.budget.requiredBytes, 49500, 'map manifest frozen budget requirement');
  eqJson(mapManifest.files, {
    bs: 'bobomb_map.bs',
    spawnBs: 'bobomb_map_spawn.bs',
    probeBs: 'bobomb_collision_probe.bs',
    spawnProbeBs: 'bobomb_spawn_probe.bs',
    spawnViewBs: 'bobomb_spawn_view.bs',
    spawnMarkersBs: 'bobomb_spawn_markers.bs',
    playBs: 'bobomb_play.bs',
    bsrom: 'bobomb_map.bsrom',
    manifest: 'bobomb_map.manifest.json',
  }, 'map manifest file table');

  const parsedBanks = parseBsromText(mapBsromText);
  eq(parsedBanks.size, 4, 'parsed frozen BSROM bank count');
  eqJson([...parsedBanks.keys()].sort((a, b) => a - b), [0, 1, 2, 3], 'parsed frozen BSROM bank ids');
  for (const [bank, byteLen, expectedHash] of [
    [0, 31624, EXPECTED.bank0Sha256],
    [1, 29040, EXPECTED.bank1Sha256],
    [2, 12796, EXPECTED.bank2Sha256],
    [3, 1372, EXPECTED.bank3Sha256],
  ]) {
    const raw = parsedBanks.get(bank);
    ok(raw && raw.length <= byteLen, `frozen BSROM bank ${bank} stored length <= declared length`);
    const padded = Buffer.alloc(byteLen);
    if (raw) raw.copy(padded, 0, 0, Math.min(raw.length, byteLen));
    eq(padded.length, byteLen, `frozen BSROM bank ${bank} padded length`);
    eq(sha256(padded), expectedHash, `frozen BSROM bank ${bank} SHA-256`);
    eq(mapManifest.bsrom[`bank${bank}Bytes`], byteLen, `map manifest bank ${bank} byte count`);
    eq(mapManifest.bsrom[`bank${bank}Sha256`], expectedHash, `map manifest bank ${bank} SHA-256`);
  }
  eq(assets.bsromSha256, EXPECTED.mapBsromSha256, 'loadBobombAssets BSROM hash');
  eq(assets.manifestSha256, EXPECTED.mapManifestSha256, 'loadBobombAssets manifest hash');
  eq(assets.decodedCollision.datasetCount, 7, 'frozen collision dataset count');
  eq(assets.decodedCollision.datasets.length, 7, 'decoded collision dataset rows');
  eq(assets.builtDatasets.length, 7, 'built collision dataset count');
  eqJson(mapManifest.collision.datasets.map((d) => d.name), [
    'area1', 'seesaw_local', 'grate_local', 'chain_chomp_gate_local',
    'seesaw_placed', 'grate_placed', 'chain_chomp_gate_placed',
  ], 'frozen collision dataset names');
  eq(assets.decodedCollision.datasets[0].vertices.length, 570, 'decoded area1 vertex count');
  eq(assets.decodedCollision.datasets[0].triangles.length, 1060, 'decoded area1 triangle count');
  eq(assets.decodedCollision.datasets[4].vertices.length, 8, 'decoded seesaw_placed vertex count');
  eq(assets.decodedCollision.datasets[4].triangles.length, 12, 'decoded seesaw_placed triangle count');
  throws(() => parseBsromText('NOT A BSROM'), /Invalid BSROM header/, 'parseBsromText rejects bad header');
  throws(() => parseBsromText('; only comments\n'), /Missing BSROM 1 header/, 'parseBsromText rejects missing header');

  // ================================================= Stage 7 play artifacts/manifest
  const playScriptPath = path.join(ASSETS_DIR, 'bobomb_play.bs');
  const playManifestPath = path.join(ASSETS_DIR, DEFAULT_PLAY_MANIFEST);
  const reachabilityPath = path.join(ASSETS_DIR, DEFAULT_REACHABILITY_FILE);
  const entitiesViewPath = path.join(ASSETS_DIR, 'bobomb_entities_view.bs');
  ok(fs.existsSync(playScriptPath), 'play script exists');
  ok(fs.existsSync(playManifestPath), 'play manifest exists');
  ok(fs.existsSync(reachabilityPath), 'reachability JSON exists');
  ok(fs.existsSync(entitiesViewPath), 'entities view script exists');
  if (!fs.existsSync(playScriptPath) || !fs.existsSync(playManifestPath) || !fs.existsSync(reachabilityPath) || !fs.existsSync(entitiesViewPath)) {
    console.error('FAIL bobomb play');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  const playScript = fs.readFileSync(playScriptPath, 'utf8');
  const playManifestText = fs.readFileSync(playManifestPath, 'utf8');
  const reachabilityText = fs.readFileSync(reachabilityPath, 'utf8');
  const playBsromText = fs.readFileSync(path.join(ASSETS_DIR, 'bobomb_play.bsrom'), 'utf8');
  const entitiesViewText = fs.readFileSync(entitiesViewPath, 'utf8');
  const playManifest = JSON.parse(playManifestText);
  const reachability = JSON.parse(reachabilityText);
  const playScriptSha = sha256(Buffer.from(playScript, 'utf8'));
  const reachabilitySha = sha256(Buffer.from(reachabilityText, 'utf8'));
  const playBsromSha = sha256(Buffer.from(playBsromText, 'utf8'));
  const entitiesViewSha = sha256(Buffer.from(entitiesViewText, 'utf8'));
  eq(playBsromSha, EXPECTED.playBsromSha256, 'play BSROM file SHA-256');
  eq(playManifest.bsrom.sha256, EXPECTED.playBsromSha256, 'play manifest BSROM hash matches file');
  eq(playManifest.bsrom.bytes, Buffer.byteLength(playBsromText, 'utf8'), 'play manifest BSROM bytes match file');
  eq(playManifest.bsrom.banks, 10, 'play manifest BSROM bank count');
  eq(playManifest.bsrom.entityTextureBank, 8, 'play manifest entity texture bank id');
  eq(playManifest.bsrom.entityGeometryBank, 9, 'play manifest entity geometry bank id');
  eq(entitiesViewSha, EXPECTED.entitiesViewSha256, 'entities view script SHA-256');
  eq(playManifest.entitiesView.file, 'bobomb_entities_view.bs', 'entities view manifest file');
  eq(playManifest.entitiesView.sha256, entitiesViewSha, 'entities view manifest hash matches file');
  eq(playManifest.entitiesView.bytes, Buffer.byteLength(entitiesViewText, 'utf8'), 'entities view manifest bytes match file');
  eq(DEFAULT_ASSETS_DIR, path.join(ROOT, 'bobomb-assets'), 'DEFAULT_ASSETS_DIR points at repo bobomb-assets');
  eq(DEFAULT_PLAY_MANIFEST, 'bobomb_play.manifest.json', 'default play manifest filename');
  eq(DEFAULT_REACHABILITY_FILE, 'bobomb_reachability.json', 'default reachability filename');
  eq(playScriptSha, EXPECTED.playScriptSha256, 'play script SHA-256');
  eq(Buffer.byteLength(playScript, 'utf8'), EXPECTED.playScriptBytes, 'play script byte size');
  eq(sha256(Buffer.from(playManifestText, 'utf8')), EXPECTED.playManifestSha256, 'play manifest file SHA-256');
  eq(reachabilitySha, EXPECTED.reachabilitySha256, 'reachability file SHA-256');
  eq(PLAY_BUMP_BYTES, 256, 'play payload bump gap constant');
  eq(RUNTIME_RESERVE_BYTES, 4096, 'play runtime reserve constant');
  eqJson(PLAY_COLLISION_DATASET_IDS, [0, 4], 'play collision dataset ids (area1 + seesaw_placed)');
  eq(PLAYER_PLACEHOLDER_SLOT, 17, 'player placeholder mesh slot');
  eq(ELEVATOR_SLOT, 20, 'elevator mesh slot');
  eq(CANNON_MARKER_SLOT, 21, 'cannon marker mesh slot');
  eq(ELEVATOR_METHOD, PLATFORM_METHOD, 'elevator method matches shared platform method');
  eq(ELEVATOR_METHOD, 'rises-while-player-stands-descends-when-empty', 'elevator method text');
  eq(CANNON_METHOD, LAUNCHER_METHOD, 'cannon method matches shared launcher method');
  eq(CANNON_METHOD, 'edge-key-warp-to-target-floor', 'cannon method text');

  eq(playManifest.schema, 'bssembler-bobomb-play-manifest', 'play manifest schema');
  eq(playManifest.version, 5, 'play manifest version');
  eq(playManifest.generator, 'tools/build-bobomb-play.mjs', 'play manifest generator');

  eq(playManifest.source.mapManifest, 'bobomb_map.manifest.json', 'play manifest source map manifest name');
  eq(playManifest.source.mapManifestSha256, EXPECTED.mapManifestSha256, 'play manifest source map manifest hash');
  eq(playManifest.source.mapManifestSha256, assets.manifestSha256, 'play manifest source map manifest hash matches frozen file');
  eq(mapManifest.source.rom.sha1, '9bef1128717f958171a4afac3ed78ee2bb4e86ce', 'frozen source ROM SHA-1');
  eq(playManifest.source.mapBsromSha256, EXPECTED.mapBsromSha256, 'play manifest source map BSROM hash');
  eq(playManifest.source.mapBsromSha256, assets.bsromSha256, 'play manifest source map BSROM hash matches frozen file');
  eq(playManifest.source.mapBsromSha256, mapManifest.bsrom.sha256, 'play manifest source map BSROM hash matches map manifest');
  eq(playManifest.source.reachability, DEFAULT_REACHABILITY_FILE, 'play manifest source reachability name');
  eq(playManifest.source.reachabilitySha256, reachabilitySha, 'play manifest source reachability hash matches file');
  eq(playManifest.source.frozenStage0To5Preserved, true, 'play manifest records frozen Stage 0-5 preservation');
  ok(typeof playManifest.source.note === 'string' && /not rewritten/.test(playManifest.source.note), 'play manifest source preservation note');
  ok(playManifest.source.playerSource && typeof playManifest.source.playerSource === 'object', 'play manifest records player source metadata');
  eq(playManifest.source.playerSource.module, 'tools/sm64/player-model.mjs', 'play manifest player source module');
  eq(playManifest.source.playerSource.schema, 'bssembler-bobomb-player-model', 'play manifest player source schema');
  eq(playManifest.source.playerSource.version, 1, 'play manifest player source version');
  eq(playManifest.source.playerSource.romSha1, '9bef1128717f958171a4afac3ed78ee2bb4e86ce', 'play manifest player source ROM SHA-1');
  eq(playManifest.source.playerSource.pose.name, 'MARIO_ANIM_A_POSE', 'play manifest player source pose name');
  ok(playManifest.source.entitySource && typeof playManifest.source.entitySource === 'object', 'play manifest records entity source metadata');
  eq(playManifest.source.entitySource.module, 'tools/sm64/entity-props.mjs', 'play manifest entity source module');
  eq(playManifest.source.entitySource.tablesModule, 'tools/sm64/entity-tables.mjs', 'play manifest entity tables module');
  eq(playManifest.source.entitySource.schema, 'bssembler-bobomb-actor-entities', 'play manifest entity source schema');
  eq(playManifest.source.entitySource.version, 1, 'play manifest entity source version');
  eq(playManifest.source.entitySource.romSha1, '9bef1128717f958171a4afac3ed78ee2bb4e86ce', 'play manifest entity source ROM SHA-1');
  ok(Array.isArray(playManifest.source.entitySource.entityAssets) && playManifest.source.entitySource.entityAssets.length === 8,
    'play manifest records eight entity asset descriptors');

  eq(playManifest.script.file, 'bobomb_play.bs', 'play manifest script file');
  eq(playManifest.script.sha256, playScriptSha, 'play manifest script hash matches file');
  eq(playManifest.script.sha256, EXPECTED.playScriptSha256, 'play manifest script hash expected');
  eq(playManifest.script.scriptBytes, EXPECTED.playScriptBytes, 'play manifest script byte count');
  eq(playManifest.script.scriptBytes, Buffer.byteLength(playScript, 'utf8'), 'play manifest script bytes match file');
  eq(playManifest.script.compiledBytes, EXPECTED.playCompiledBytes, 'play manifest compiled byte count');
  eq(playManifest.script.compiledSha256, EXPECTED.playCompiledSha256, 'play manifest compiled hash');
  eq(playManifest.script.runtime, 'tools/sm64/gameplay-runtime.mjs', 'play manifest runtime module');
  eq(playManifest.script.fixedStepHz, 30, 'play manifest fixed step 30 Hz');

  const compiled = await assembleBscript(playScript);
  eq(compiled.bytes.length, EXPECTED.playCompiledBytes, 'play script compiles to expected byte size');
  eq(compiled.bytes.length, playManifest.script.compiledBytes, 'compiled byte size matches manifest');
  eq(sha256(Buffer.from(compiled.bytes)), EXPECTED.playCompiledSha256, 'play script compiles to expected hash');
  eq(sha256(Buffer.from(compiled.bytes)), playManifest.script.compiledSha256, 'compiled hash matches manifest');
  eq(compiled.bits.replace(/\n/g, '').length, compiled.bytes.length * 8, 'compiled bit count matches byte count');

  // Bases, ordering, collision slots and RAM budget.
  eqJson(playManifest.bases, {
    payloadBase: 7168,
    collisionBase: 36352,
    spawnBase: 49152,
    propBase: 50688,
    playerGeomBase: 51712,
    entityDataBase: 58880,
    entityStateBase: 60594,
    meshDataBase: 6450,
  }, 'play manifest bases');
  ok(playManifest.bases.payloadBase > playManifest.bases.meshDataBase, 'mesh data blob sits inside program image below payload base');
  ok(playManifest.bases.payloadBase < playManifest.bases.collisionBase, 'payload base precedes collision base');
  ok(playManifest.bases.collisionBase < playManifest.bases.spawnBase, 'collision base precedes spawn base');
  ok(playManifest.bases.spawnBase < playManifest.bases.propBase, 'spawn base precedes prop base');
  ok(playManifest.bases.propBase < playManifest.bases.playerGeomBase, 'prop base precedes player geometry base');
  ok(playManifest.bases.playerGeomBase < playManifest.bases.entityDataBase, 'player geometry base precedes entity data base');
  ok(playManifest.bases.entityDataBase < playManifest.bases.entityStateBase, 'entity data base precedes entity state base');
  eq(playManifest.bases.payloadBase % 256, 0, 'payload base 256-aligned');
  eq(playManifest.bases.collisionBase % 256, 0, 'collision base 256-aligned');
  eq(playManifest.bases.spawnBase % 256, 0, 'spawn base 256-aligned');
  eq(playManifest.bases.propBase % 256, 0, 'prop base 256-aligned');
  eq(playManifest.bases.playerGeomBase % 256, 0, 'player geometry base 256-aligned');
  eq(playManifest.bases.entityDataBase % 256, 0, 'entity data base 256-aligned');
  eq(playManifest.bases.entityStateBase, playManifest.bases.entityDataBase + playManifest.budget.entityDataBytes,
    'entity state base follows entity data bank');
  eq(PLAYER_TEXTURE_BANK, 6, 'player texture bank id');
  eq(PLAYER_GEOMETRY_BANK, 7, 'player geometry bank id');
  eq(PLAYER_FLAT_SLOT, 17, 'player flat mesh slot id');
  eq(PLAYER_ATLAS_SLOT, 28, 'player atlas mesh slot id');
  eq(PLAYER_ATLAS_WIDTH, 128, 'player atlas width');
  eq(PLAYER_ATLAS_HEIGHT, 64, 'player atlas height');
  eq(playManifest.collisionDatasetsUsed.join(','), '0,4', 'play manifest collision datasets used');
  eqJson(playManifest.collisionSlots, [
    {
      slot: 0, datasetId: 0, datasetName: 'area1',
      vertexOffset: 120, triangleOffset: 3540, vertexCount: 570, triangleCount: 1060,
    },
    {
      slot: 1, datasetId: 4, datasetName: 'seesaw_placed',
      vertexOffset: 12406, triangleOffset: 12454, vertexCount: 8, triangleCount: 12,
    },
  ], 'play manifest collision slots');
  for (const entry of playManifest.collisionSlots) {
    const ds = mapManifest.collision.datasets.find((d) => d.id === entry.datasetId);
    ok(!!ds, `collision slot ${entry.slot} dataset ${entry.datasetId} exists in frozen map manifest`);
    if (ds) {
      eq(entry.datasetName, ds.name, `collision slot ${entry.slot} dataset name matches frozen map`);
      eq(entry.vertexOffset, ds.vertexOffset, `collision slot ${entry.slot} vertex offset matches frozen map`);
      eq(entry.triangleOffset, ds.triangleOffset, `collision slot ${entry.slot} triangle offset matches frozen map`);
      eq(entry.vertexCount, ds.vertexCount, `collision slot ${entry.slot} vertex count matches frozen map`);
      eq(entry.triangleCount, ds.triangleCount, `collision slot ${entry.slot} triangle count matches frozen map`);
    }
  }

  const budget = playManifest.budget;
  eq(budget.limitBytes, 65536, 'budget 64 KB limit');
  eq(budget.runtimeReserveBytes, RUNTIME_RESERVE_BYTES, 'budget runtime reserve');
  eq(budget.programBytes, compiled.bytes.length, 'budget program bytes matches compiled program');
  eq(budget.programBytes, 6732, 'budget program bytes value');
  eq(budget.payloadBase, playManifest.bases.payloadBase, 'budget payload base matches bases');
  eq(budget.payloadBytes, mapManifest.payload.bytes, 'budget payload bytes matches frozen map payload');
  eq(budget.collisionBase, playManifest.bases.collisionBase, 'budget collision base matches bases');
  eq(budget.collisionBytes, mapManifest.collision.package.bytes, 'budget collision bytes matches frozen collision package');
  eq(budget.spawnBase, playManifest.bases.spawnBase, 'budget spawn base matches bases');
  eq(budget.spawnBytes, mapManifest.spawnTable.package.bytes, 'budget spawn bytes matches frozen spawn package');
  eq(budget.propBase, playManifest.bases.propBase, 'budget prop base matches bases');
  eq(budget.propBytes, 904, 'budget prop package bytes');
  eq(budget.propTextureBytes, 9248, 'budget prop texture bytes');
  eq(budget.playerGeomBase, playManifest.bases.playerGeomBase, 'budget player geometry base matches bases');
  eq(budget.playerGeomBytes, 7122, 'budget player geometry bytes');
  eq(budget.playerTextureBytes, 8968, 'budget player texture bytes');
  eq(budget.entityDataBase, playManifest.bases.entityDataBase, 'budget entity data base matches bases');
  eq(budget.entityDataBytes, 1714, 'budget entity data bytes');
  eq(budget.entityTextureBytes, 21568, 'budget entity texture bytes');
  eq(budget.entityStateBase, playManifest.bases.entityStateBase, 'budget entity state base matches bases');
  eq(budget.entityStateBytes, 107, 'budget entity state bytes');
  eq(budget.meshDataBase, playManifest.bases.meshDataBase, 'budget mesh data base matches bases');
  eq(budget.meshBytes, playManifest.meshes.totalBytes, 'budget mesh bytes matches mesh layout');
  eq(budget.collisionBase, Math.ceil((budget.payloadBase + budget.payloadBytes) / 256) * 256, 'collision base aligned after payload');
  eq(budget.spawnBase, Math.ceil((budget.collisionBase + budget.collisionBytes) / 256) * 256, 'spawn base aligned after collision bank');
  eq(budget.propBase, Math.ceil((budget.spawnBase + budget.spawnBytes) / 256) * 256, 'prop base aligned after spawn bank');
  eq(budget.playerGeomBase, Math.ceil((budget.propBase + budget.propBytes) / 256) * 256, 'player geometry base aligned after prop bank');
  eq(budget.entityDataBase, Math.ceil((budget.playerGeomBase + budget.playerGeomBytes) / 256) * 256, 'entity data base aligned after player geometry bank');
  eq(budget.requiredBytes, budget.entityStateBase + budget.runtimeReserveBytes,
    'required RAM is entity data end + runtime reserve');
  eq(budget.requiredBytes, 64690, 'play required RAM bytes');
  eq(budget.headroomBytes, budget.limitBytes - budget.requiredBytes, 'budget headroom = limit - required');
  eq(budget.headroomBytes, 846, 'play RAM headroom bytes');
  eq(budget.ok, true, 'play RAM budget gate ok');
  ok(budget.requiredBytes <= 65536, 'play required RAM <= 64 KB');
  ok(budget.playerGeomBase + budget.playerGeomBytes <= budget.limitBytes, 'player geometry fits in 64 KB RAM');
  ok(budget.collisionBase + budget.collisionBytes <= budget.limitBytes, 'collision bank fits in 64 KB RAM');
  ok(budget.spawnBase + budget.spawnBytes <= budget.limitBytes, 'spawn bank fits in 64 KB RAM');
  ok(budget.entityDataBase + budget.entityDataBytes <= budget.limitBytes, 'entity data bank fits in 64 KB RAM');
  ok(budget.entityStateBase + budget.entityStateBytes <= budget.requiredBytes, 'entity state bytes fit before runtime reserve');
  ok(budget.programBytes + PLAY_BUMP_BYTES <= budget.payloadBase, 'compiled program leaves 256-byte gap before payload base');
  ok(budget.meshDataBase + budget.meshBytes === budget.programBytes, 'mesh blob ends exactly at compiled program end');
  ok(budget.meshDataBase <= budget.payloadBase - PLAY_BUMP_BYTES, 'mesh blob is inside the embedded program image, not separate RAM');

  // Controls, telemetry and physics.
  eqJson(GAMEPLAY_KEY_CODES, {
    forward: 87, back: 83, strafeLeft: 65, strafeRight: 68,
    orbitLeft: 37, orbitRight: 39, jump: 32, respawn: 82, telemetry: 80, use: 69,
  }, 'shared gameplay key codes');
  eqJson(playManifest.controls, { ...GAMEPLAY_KEY_CODES, entityTelemetry: ENTITY_TELEMETRY_KEY },
    'play manifest controls match shared key codes plus entity telemetry key');
  eqJson(playManifest.controlsDoc, GAMEPLAY_CONTROLS, 'play manifest controls doc matches shared doc');
  eq(playManifest.controlsDoc.length, 11, 'controls doc entries');
  eq(ENTITY_TELEMETRY_KEY, 73, 'shared entity telemetry key constant');
  eqJson(playManifest.telemetry, {
    key: 80,
    count: 8,
    fields: ['xRaw', 'yRaw', 'zRaw', 'camYaw', 'onGround', 'vyRaw', 'respawns', 'groundHRaw'],
  }, 'play manifest telemetry contract');
  eqJson(playManifest.telemetry.fields, GAMEPLAY_TELEMETRY_FIELDS, 'telemetry fields match shared runtime');
  eq(GAMEPLAY_TELEMETRY_FIELDS.length, 8, 'telemetry field count');
  eqJson(playManifest.entityTelemetry, {
    key: 73,
    count: 8,
    fields: ['coins', 'redCoins', 'health', 'lives', 'invuln', 'stars', 'redStarCollected', 'redStarActive'],
  }, 'play manifest entity telemetry contract');
  eqJson(playManifest.entityTelemetry.fields, GAMEPLAY_ENTITY_TELEMETRY_FIELDS, 'entity telemetry fields match shared runtime');
  eq(GAMEPLAY_ENTITY_TELEMETRY_FIELDS.length, 8, 'entity telemetry field count');
  const entityControlsDoc = playManifest.controlsDoc.find((c) => c.keys === 'I');
  eqJson(entityControlsDoc, {
    keys: 'I', codes: [73], action: 'OUT16 entity interaction telemetry (8 values, Tier 2)', mode: 'edge',
  }, 'play manifest documents I entity telemetry control');
  eqJson(GAMEPLAY_PHYSICS_DEFAULTS, {
    walkSpeed: 24, jumpVelocity: 64, gravity: 8, radius: 18, bodyHeight: 80,
    wallOffset: 40, floorMinNy: 128, stepMax: 32, snapDown: 52,
    cameraDistance: 384, cameraHeight: 224, cameraAim: 60,
    cameraPitch: 235, cameraFov: 64, killYRaw: -1024,
  }, 'shared gameplay physics defaults');
  eqJson(playManifest.physics, GAMEPLAY_PHYSICS_DEFAULTS, 'play manifest physics match shared defaults');
  eq(PLAY_SIM_DATASET_BUFFER_RAW, 39, 'pure-JS simulator floor buffer mirrors COLFLOOR 78 SM64 units');
  eq(PLAY_SIM_KILL_Y_RAW_DEFAULT, GAMEPLAY_PHYSICS_DEFAULTS.killYRaw, 'pure-JS simulator kill Y default matches runtime');

  // Player, mesh layout and embedded blob. The default runtime placeholder builder
  // remains available for unit callers, but the game manifest uses the medium-poly
  // Mario model loaded from BSROM banks 6/7.
  const expectedPlayerMesh = buildPlayerMesh(PLAYER_MESH_DEFAULT);
  eq(PLAYER_MESH_DEFAULT.slot, PLAYER_PLACEHOLDER_SLOT, 'default player mesh slot');
  eq(expectedPlayerMesh.slot, PLAYER_PLACEHOLDER_SLOT, 'built player mesh slot');
  eq(expectedPlayerMesh.bytes.length, 42, 'default placeholder player mesh byte size');
  eq(expectedPlayerMesh.vertices.length, 4, 'default placeholder player mesh vertex count');
  eq(expectedPlayerMesh.triangles.length, 2, 'default placeholder player mesh triangle count');
  eqJson(expectedPlayerMesh.meta.color, [230, 48, 48], 'default placeholder player mesh color');

  const playerAssets = await loadPlayerModelAssets();
  ok(!!playerAssets && typeof playerAssets === 'object', 'loadPlayerModelAssets returns player asset object');
  eq(playerAssets.schema, 'bssembler-bobomb-player-model', 'loadPlayerModelAssets schema');
  eq(playerAssets.version, 1, 'loadPlayerModelAssets version');
  eq(playerAssets.sources.pose.name, 'MARIO_ANIM_A_POSE', 'loadPlayerModelAssets pose name');

  const player = playManifest.player;
  eq(player.placeholder, false, 'play manifest player is medium-poly model, not placeholder');
  eq(player.kind, 'mario-player-model', 'play manifest player kind');
  eq(player.model, 'mario_medium_poly', 'play manifest player model');
  eq(player.lod, 'medium_poly_body', 'play manifest player LOD');
  eq(player.facing, 'yaw', 'play manifest player facing mode');
  eq(player.pose.name, 'MARIO_ANIM_A_POSE', 'play manifest player pose name');
  eq(player.pose.symbol, 'anim_0E', 'play manifest player pose symbol');
  eq(player.pose.frame, 0, 'play manifest player pose frame');
  eq(player.pose.flags, 1, 'play manifest player pose flags');
  eq(player.pose.boneCount, 20, 'play manifest player pose bone count');
  eqJson(player.pose.translation, [0, 189, 0], 'play manifest player pose translation');
  eq(player.pose.rotations.length, 20, 'play manifest player pose rotation count');
  eqJson(player.pose, playerAssets.sources.pose, 'play manifest player pose matches loaded asset source');
  eqJson(player.slots, [PLAYER_FLAT_SLOT, PLAYER_ATLAS_SLOT], 'play manifest player model slots match constants');
  eqJson(player.slots, [17, 28], 'play manifest player model slots [17,28]');
  eq(player.flatSlot, 17, 'play manifest player flat slot');
  eq(player.atlasSlot, 28, 'play manifest player atlas slot');
  eqJson(player.flat, {
    vertexCount: 270,
    triangleCount: 466,
    sourceTriangles: 466,
    addresses: {
      vertexOffset: 0,
      triangleOffset: 1620,
      uvOffset: null,
      vertexBytes: 1620,
      triangleBytes: 4194,
      uvBytes: 0,
      endOffset: 5814,
      vertexCount: 270,
      triangleCount: 466,
    },
  }, 'play manifest player flat mesh layout');
  eqJson(player.atlas, {
    vertexCount: 50,
    triangleCount: 48,
    sourceTriangles: 48,
    addresses: {
      vertexOffset: 5814,
      triangleOffset: 6114,
      uvOffset: 6546,
      vertexBytes: 300,
      triangleBytes: 432,
      uvBytes: 576,
      endOffset: 7122,
      vertexCount: 50,
      triangleCount: 48,
    },
    texture: {
      bank: 6,
      offset: 0,
      length: 8968,
      width: 128,
      height: 64,
      headerByte0: 131,
      colorKey: 255,
    },
  }, 'play manifest player atlas mesh layout and texture');
  eqJson(player.atlasTiles, [
    { symbol: 'mario_texture_m_logo', x: 0, y: 0, width: 32, height: 32 },
    { symbol: 'mario_texture_eyes_front', x: 32, y: 0, width: 32, height: 32 },
    { symbol: 'mario_texture_hair_sideburn', x: 64, y: 0, width: 32, height: 32 },
    { symbol: 'mario_texture_mustache', x: 96, y: 0, width: 32, height: 32 },
    { symbol: 'mario_texture_yellow_button', x: 0, y: 32, width: 32, height: 32 },
  ], 'play manifest player atlas tiles');
  eqJson(player.counts, {
    untextured: 466,
    textured: 48,
    totalSourceTriangles: 514,
    byLightGroup: {
      mario_blue_lights_group: 139,
      mario_red_lights_group: 108,
      mario_beige_lights_group: 80,
      mario_white_lights_group: 68,
      mario_brown1_lights_group: 44,
      mario_brown2_lights_group: 27,
    },
    byTexture: {
      mario_texture_m_logo: 5,
      mario_texture_eyes_front: 11,
      mario_texture_hair_sideburn: 8,
      mario_texture_mustache: 16,
      mario_texture_yellow_button: 8,
    },
  }, 'play manifest player triangle counts');
  eqJson(player.boundsRaw, { min: [-32, 0, -17], max: [32, 77, 23] }, 'play manifest player raw bounds');
  eq(player.textureBankBytes, 8968, 'play manifest player texture bank bytes');
  eq(player.geometryBankBytes, 7122, 'play manifest player geometry bank bytes');
  eq(player.geometryBase, playManifest.bases.playerGeomBase, 'play manifest player geometry base matches bases');
  eq(player.geometrySha256, EXPECTED.playerGeometrySha256, 'play manifest player geometry SHA-256');
  eq(player.textureSha256, EXPECTED.playerAtlasSha256, 'play manifest player texture SHA-256');
  eq(player.meshDataBase, playManifest.bases.meshDataBase, 'play manifest player mesh data base matches bases');
  eqJson(player.flat.addresses, playerAssets.geometryLayout.flat, 'play manifest flat layout matches loaded player assets');
  eqJson(player.atlas.addresses, playerAssets.geometryLayout.atlas, 'play manifest atlas layout matches loaded player assets');
  eq(player.geometrySha256, playerAssets.geometrySha256, 'play manifest geometry hash matches loaded player assets');
  eq(player.textureSha256, playerAssets.textureSha256, 'play manifest texture hash matches loaded player assets');

  const expectedPlatformMesh = buildPlatformMesh(ELEVATOR_SLOT, PLAY_PLATFORMS[0].halfX, PLAY_PLATFORMS[0].halfZ, PLAY_PLATFORMS[0].colors);
  const expectedMarkerMesh = buildMarkerMesh(CANNON_MARKER_SLOT, PLAY_LAUNCHERS[0].color);
  const expectedWarpMarkerMesh = buildMarkerMesh(27, [0, 220, 255], 32, 48);
  eq(expectedPlatformMesh.bytes.length, 198, 'lift mesh byte size');
  eq(expectedPlatformMesh.vertexCount, 9, 'lift mesh vertex count');
  eq(expectedPlatformMesh.triangleCount, 16, 'lift mesh double-sided checker triangle count');
  eq(expectedMarkerMesh.bytes.length, 42, 'marker mesh byte size');
  eq(expectedMarkerMesh.vertexCount, 4, 'marker mesh vertex count');
  eq(expectedMarkerMesh.triangleCount, 2, 'marker mesh triangle count');
  eq(expectedWarpMarkerMesh.bytes.length, 42, 'warp marker mesh byte size');
  const expectedMeshBlob = Buffer.concat([
    Buffer.from(expectedPlatformMesh.bytes),
    Buffer.from(expectedMarkerMesh.bytes),
    Buffer.from(expectedWarpMarkerMesh.bytes),
  ]);
  eq(expectedMeshBlob.length, 282, 'expected combined embedded mesh blob size (no player placeholder)');
  eq(playManifest.meshes.totalBytes, 282, 'play manifest mesh total bytes');
  eq(playManifest.meshes.totalBytes, expectedMeshBlob.length, 'play manifest mesh total bytes match blob');
  eqJson(playManifest.meshes.layout, [
    { slot: ELEVATOR_SLOT, address: 6450, byteOffset: 0, bytes: 198, vertexCount: 9, triangleCount: 16 },
    { slot: CANNON_MARKER_SLOT, address: 6648, byteOffset: 198, bytes: 42, vertexCount: 4, triangleCount: 2 },
    { slot: 27, address: 6690, byteOffset: 240, bytes: 42, vertexCount: 4, triangleCount: 2 },
  ], 'play manifest mesh layout excludes player model and contains lift/cannon/warp marker');
  ok(!playManifest.meshes.layout.some((e) => e.slot === PLAYER_FLAT_SLOT || e.slot === PLAYER_ATLAS_SLOT),
    'player model slots are not in the embedded mesh blob layout');
  for (const entry of playManifest.meshes.layout) {
    eq(entry.address, playManifest.bases.meshDataBase + entry.byteOffset, `mesh slot ${entry.slot} address = meshDataBase + byteOffset`);
    ok(entry.address + entry.bytes <= compiled.bytes.length, `mesh slot ${entry.slot} lies inside compiled program image`);
  }

  // Props: minimum required set.
  eq(PLAY_PLATFORMS.length, 1, 'minimum platform prop count');
  const liftDef = PLAY_PLATFORMS[0];
  eqJson([
    liftDef.id, liftDef.name, liftDef.meshSlot, liftDef.xRaw, liftDef.zRaw,
    liftDef.halfX, liftDef.halfZ, liftDef.yMin, liftDef.yMax, liftDef.yStart,
    liftDef.speed, liftDef.attachToleranceRaw,
  ], [0, 'checkerboard_lift', 20, -806, 2233, 90, 54, 170, 370, 170, 5, 52], 'shared checkerboard lift definition');
  eq(PLAY_LAUNCHERS.length, 1, 'minimum launcher prop count');
  const launcherDef = PLAY_LAUNCHERS[0];
  eqJson([
    launcherDef.id, launcherDef.name, launcherDef.meshSlot, launcherDef.xRaw, launcherDef.yRaw,
    launcherDef.zRaw, launcherDef.radius, launcherDef.verticalToleranceRaw,
    launcherDef.targetX, launcherDef.targetY, launcherDef.targetZ, launcherDef.drawTargetMarker,
  ], [0, 'bobomb_cannon_launcher', 21, 2900, 64, 2800, 150, 128, -2050, 1536, 815, false], 'shared cannon launcher definition');
  eqJson(playManifest.props.excluded, [], 'play manifest excluded props');
  eqJson(Object.keys(playManifest.props).filter((k) => k !== 'excluded' && k !== 'deferred'), ['seesaw_platform', 'checkerboard_lift', 'cannon_launcher', 'bubble_trees', 'signposts', 'warp_nodes', 'chain_chomp_gate', 'grate_door'], 'play manifest selected prop keys');
  eq(playManifest.props.seesaw_platform.selected, true, 'seesaw prop selected');
  const seesawPlacement = mapManifest.collision.datasets.find((d) => d.id === 4).placement;
  const seesawSourceRawX = Math.round(seesawPlacement.x / 2);
  const seesawSourceYaw = Math.round((seesawPlacement.yawDegrees * 256) / 360) & 255;
  const seesawRaw = {
    xRaw: seesawSourceRawX === 0 ? 0 : -seesawSourceRawX,
    yRaw: Math.round(seesawPlacement.y / 2),
    zRaw: Math.round(seesawPlacement.z / 2),
    yawByte: (-seesawSourceYaw) & 255,
  };
  eqJson(playManifest.props.seesaw_platform.geometry, { slot: 19, placement: seesawRaw }, 'seesaw prop geometry placement');
  eqJson(seesawRaw, { xRaw: 1151, yRaw: 359, zRaw: 512, yawByte: 224 }, 'seesaw raw placement');
  eqJson(playManifest.props.seesaw_platform.collision, { datasetId: 4, slot: 1 }, 'seesaw prop collision slot');
  eq(playManifest.props.checkerboard_lift.selected, true, 'checkerboard lift selected');
  eq(playManifest.props.checkerboard_lift.meshSlot, ELEVATOR_SLOT, 'checkerboard lift mesh slot');
  eqJson([
    playManifest.props.checkerboard_lift.xRaw, playManifest.props.checkerboard_lift.zRaw,
    playManifest.props.checkerboard_lift.halfX, playManifest.props.checkerboard_lift.halfZ,
    playManifest.props.checkerboard_lift.yMin, playManifest.props.checkerboard_lift.yMax,
    playManifest.props.checkerboard_lift.speed,
  ], [-806, 2233, 90, 54, 170, 370, 5], 'play manifest checkerboard lift geometry');
  eq(playManifest.props.cannon_launcher.selected, true, 'cannon launcher selected');
  eq(playManifest.props.cannon_launcher.meshSlot, CANNON_MARKER_SLOT, 'cannon launcher mesh slot');
  eqJson([
    playManifest.props.cannon_launcher.xRaw, playManifest.props.cannon_launcher.yRaw,
    playManifest.props.cannon_launcher.zRaw, playManifest.props.cannon_launcher.radius,
    playManifest.props.cannon_launcher.targetX, playManifest.props.cannon_launcher.targetY,
    playManifest.props.cannon_launcher.targetZ,
  ], [2900, 64, 2800, 150, -2050, 1536, 815], 'play manifest cannon launcher geometry');
  eq(playManifest.props.cannon_launcher.drawTargetMarker, false, 'play manifest disables floating cannon target marker');

  // Spawn record.
  const spawnPlacement = mapManifest.placements.find((p) => p.typeKey === 'SPAWN');
  eq(playManifest.spawn.recordIndex, 0, 'play manifest spawn record index');
  eq(playManifest.spawn.recordBase, playManifest.bases.spawnBase + 8, 'play manifest spawn record base');
  eq(playManifest.spawn.yawByte, spawnPlacement.yawByte, 'play manifest spawn yaw matches frozen placement');
  eqJson(playManifest.spawn.positionRawQ88, spawnPlacement.positionRawQ88, 'play manifest spawn position matches frozen placement');
  eq(playManifest.spawn.yawByte, 160, 'play spawn yaw byte');
  eqJson(playManifest.spawn.positionRawQ88, [3279, 0, 3232], 'play spawn raw position');

  // ================================================= generated play Bscript contents
  const scriptLines = playScript.split(/\r?\n/);
  const hasLine = (line) => scriptLines.includes(line);
  ok(playScript.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 + medium-poly Mario playable slice (generated; do not edit by hand)\n'), 'play script title header');
  ok(playScript.includes('; 30 Hz fixed step: FPS16(30) + one SYN per frame.'), 'play script documents fixed 30 Hz step');
  ok(playScript.includes('ramh16(2048)\noclk(1)\nfps16(30)\n'), 'play script RAM/clock/fixed 30 fps header');
  ok(hasLine('fps16(30)'), 'play script contains fixed 30 fps instruction');
  eq((playScript.match(/^fps16\(/gm) || []).length, 1, 'play script has exactly one fps instruction');
  eq((playScript.match(/^syn\(\)/gm) || []).length, 1, 'play script has one SYN per frame');
  eq((playScript.match(/^jmp\(to:frame\)/gm) || []).length, 1, 'play script frame loop back-jump');
  eq((playScript.match(/^ext\(\)/gm) || []).length, 1, 'play script has one EXT terminator');

  ok(playScript.includes([
    'romb(1)', `rawY = ${u16(budget.payloadBase)}u16`, `rawZ = ${u16(budget.payloadBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'play script loads frozen payload bank at manifest base');
  ok(playScript.includes([
    'romb(2)', `rawY = ${u16(budget.collisionBase)}u16`, `rawZ = ${u16(budget.collisionBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'play script loads frozen collision bank at manifest base');
  ok(playScript.includes([
    'romb(3)', `rawY = ${u16(budget.spawnBase)}u16`, `rawZ = ${u16(budget.spawnBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'play script loads frozen spawn bank at manifest base');
  ok(playScript.includes([
    'romb(5)', `rawY = ${u16(budget.propBase)}u16`, `rawZ = ${u16(budget.propBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'play script loads prop package bank 5 at propBase');
  ok(playScript.includes([
    'romb(7)', `rawY = ${u16(budget.playerGeomBase)}u16`, `rawZ = ${u16(budget.playerGeomBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'play script loads Mario geometry bank 7 at playerGeomBase');
  ok(playScript.includes([
    'romb(9)', `rawY = ${u16(budget.entityDataBase)}u16`, `rawZ = ${u16(budget.entityDataBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'play script loads entity geometry/table bank 9 at entityDataBase');
  eq((playScript.match(/^romb\(/gm) || []).length, 6, 'play script loads exactly six ROM banks (1,2,3,5,7,9)');
  ok(!playScript.includes('romb(6)'), 'play script does not copy texture-only bank 6 into RAM');
  ok(!playScript.includes('romb(8)'), 'play script does not copy texture-only bank 8 into RAM');
  ok(hasLine('var faceYaw = 0'), 'play script declares faceYaw player facing variable');
  ok(playScript.includes('cpy(camYaw, faceYaw)'), 'play script updates faceYaw from camera yaw when moving');
  ok(playScript.includes('cpy(spawnYaw, faceYaw)'), 'play script resets faceYaw with spawn yaw in reset_player');
  ok(playScript.includes(`; record 0 at spawnBase+8+0*10 = ${playManifest.spawn.recordBase}`), 'play script documents spawn record address');

  for (const [label, value] of [
    ['WSPD', GAMEPLAY_PHYSICS_DEFAULTS.walkSpeed],
    ['JUMPV', GAMEPLAY_PHYSICS_DEFAULTS.jumpVelocity],
    ['NEGGRAV', -GAMEPLAY_PHYSICS_DEFAULTS.gravity],
    ['RADIUS', GAMEPLAY_PHYSICS_DEFAULTS.radius],
    ['WALLOFF', GAMEPLAY_PHYSICS_DEFAULTS.wallOffset],
    ['STEPMAX', GAMEPLAY_PHYSICS_DEFAULTS.stepMax],
    ['SNAPDOWN', GAMEPLAY_PHYSICS_DEFAULTS.snapDown],
    ['FLOORMIN', GAMEPLAY_PHYSICS_DEFAULTS.floorMinNy],
    ['CAMD', GAMEPLAY_PHYSICS_DEFAULTS.cameraDistance],
    ['CAMH', GAMEPLAY_PHYSICS_DEFAULTS.cameraHeight],
    ['CAMAIM', GAMEPLAY_PHYSICS_DEFAULTS.cameraAim],
    ['KILLYB', GAMEPLAY_PHYSICS_DEFAULTS.killYRaw + 32768],
  ]) {
    ok(hasLine(`var ${label}:u16 = ${u16(value)}u16`), `play script physics constant ${label}`);
  }
  for (const [label, value] of [
    ['PL0MIN', liftDef.yMin + 32768],
    ['PL0MAX', liftDef.yMax + 32768],
    ['PL0SPD', liftDef.speed],
    ['PL0CX', liftDef.xRaw + 32768],
    ['PL0CZ', liftDef.zRaw + 32768],
    ['PL0HX', liftDef.halfX],
    ['PL0HZ', liftDef.halfZ],
  ]) {
    ok(hasLine(`var ${label}:u16 = ${u16(value)}u16`), `play script checkerboard lift constant ${label}`);
  }
  for (const [label, value] of [
    ['LA0CX', launcherDef.xRaw + 32768],
    ['LA0CY', launcherDef.yRaw + 32768],
    ['LA0CZ', launcherDef.zRaw + 32768],
    ['LA0VR', launcherDef.radius],
    ['LA0VY', launcherDef.verticalToleranceRaw],
    ['LA0TX', launcherDef.targetX + 32768],
    ['LA0TY', launcherDef.targetY + 32768],
    ['LA0TZ', launcherDef.targetZ + 32768],
  ]) {
    ok(hasLine(`var ${label}:u16 = ${u16(value)}u16`), `play script cannon launcher constant ${label}`);
  }

  for (const [key, code] of Object.entries(playManifest.controls)) {
    const varName = {
      forward: 'kf', back: 'kb', strafeLeft: 'ka', strafeRight: 'kd',
      orbitLeft: 'kleft', orbitRight: 'kright', jump: 'ksp',
      respawn: 'krst', telemetry: 'kp', use: 'kuse', entityTelemetry: 'kent',
    }[key];
    ok(hasLine(`btn(${code}, ${varName})`), `play script binds ${key} key code ${code}`);
  }
  eq((playScript.match(/^btn\(/gm) || []).length, 11, 'play script has 11 key polling instructions');
  const telemetryBlock = playScript.slice(playScript.indexOf('; --- P edge telemetry'), playScript.indexOf('loc:no_p_log'));
  ok(telemetryBlock.includes('; --- P edge telemetry: exactly 8 OUT16 values ---'), 'play script telemetry comment present');
  ok(telemetryBlock.includes('; order: px, py, pz raw bits, camYaw, onGround, vy raw bits, respawns, groundH raw bits'), 'play script telemetry field order comment');
  eq((telemetryBlock.match(/^out16\(/gm) || []).length, 8, 'play script telemetry emits exactly 8 OUT16 values');
  ok(telemetryBlock.includes('out16(vy)'), 'play script telemetry includes raw vy');
  const entityTelemetryBlock = playScript.slice(playScript.indexOf('; --- I edge entity telemetry'), playScript.indexOf('loc:no_ent_log'));
  ok(entityTelemetryBlock.includes('; --- I edge entity telemetry: exactly 8 OUT16 values ---'), 'play script entity telemetry comment present');
  ok(entityTelemetryBlock.includes('; order: coins, redCoins, health, lives, invuln, stars, redStarCollected, redStarActive'), 'play script entity telemetry field order comment');
  eq((entityTelemetryBlock.match(/^out16\(/gm) || []).length, 8, 'play script entity telemetry emits exactly 8 OUT16 values');
  eq((playScript.match(/^out16\(/gm) || []).length, 16, 'play script total OUT16 count is 8 P + 8 I telemetry values');

  const texMeshRecords = [...playScript.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nwz = (\d+)u16\r?\ntmp = (\d+)u16\r?\nbslot = (\d+)\r?\ntexmeshdef\(bslot, rawX, rawY, rawZ, wx, wz, (\d+), tmp\)/g
  )].map((m) => ({
    slot: Number(m[7]), vAddr: Number(m[1]), vertexCount: Number(m[2]),
    tAddr: Number(m[3]), triangleCount: Number(m[4]), uvAddr: Number(m[5]),
    texOffset: Number(m[6]), bank: Number(m[8]),
  }));
  const mapTexMesh = (s, slotOverride) => ({
    slot: slotOverride == null ? s.slot : slotOverride,
    vAddr: budget.payloadBase + s.addresses.vertexOffset,
    vertexCount: s.vertexCount,
    tAddr: budget.payloadBase + s.addresses.triangleOffset,
    triangleCount: s.triangleCount,
    uvAddr: budget.payloadBase + s.addresses.uvOffset,
    texOffset: s.texture.offset,
    bank: s.texture.bank,
  });
  const propTexMesh = (key, textureOffset) => {
    const s = playManifest.propPackage.slots[key];
    return {
      slot: s.runtimeSlot,
      vAddr: budget.propBase + 8 + s.geometryOffsets.vertexOffset,
      vertexCount: s.vertexCount,
      tAddr: budget.propBase + 8 + s.geometryOffsets.triangleOffset,
      triangleCount: s.triangleCount,
      uvAddr: budget.propBase + 8 + s.geometryOffsets.uvOffset,
      texOffset: textureOffset,
      bank: 4,
    };
  };
  const expectedPropMapTexMeshes = [
    ...mapManifest.slots.filter((s) => s.model === 'bob_omb_battlefield_area1').map((s) => mapTexMesh(s)),
    mapTexMesh(mapManifest.slots.find((s) => s.model === 'seesaw_platform')),
    mapTexMesh(mapManifest.slots.find((s) => s.model === 'chain_chomp_gate'), 22),
    mapTexMesh(mapManifest.slots.find((s) => s.model === 'grate_door'), 18),
    propTexMesh('treeLeft', 0),
    propTexMesh('treeRight', 2824),
    propTexMesh('signBack', 5648),
    propTexMesh('signFront', 7448),
  ];
  eq(expectedPropMapTexMeshes.length, 24, 'expected map + prop textured mesh slot count (17 map + seesaw + gate + grate + 2 tree + 2 sign)');
  const expectedPlayerAtlasTexMesh = {
    slot: player.atlasSlot,
    vAddr: budget.playerGeomBase + player.atlas.addresses.vertexOffset,
    vertexCount: player.atlas.vertexCount,
    tAddr: budget.playerGeomBase + player.atlas.addresses.triangleOffset,
    triangleCount: player.atlas.triangleCount,
    uvAddr: budget.playerGeomBase + player.atlas.addresses.uvOffset,
    texOffset: player.atlas.texture.offset,
    bank: player.atlas.texture.bank,
  };
  eqJson(expectedPlayerAtlasTexMesh, {
    slot: 28, vAddr: 57526, vertexCount: 50, tAddr: 57826, triangleCount: 48, uvAddr: 58258, texOffset: 0, bank: 6,
  }, 'expected player atlas texmeshdef descriptor');
  const entityTextureByKey = new Map(playManifest.entityTextures.blocks.map((b) => [b.key, b]));
  const expectedEntityTexMeshes = playManifest.entityTables.list.map((table) => {
    const layout = playManifest.entityGeometry.layout[table.key];
    const tex = entityTextureByKey.get(table.key);
    return {
      slot: playManifest.entities.runtimeSlot,
      vAddr: budget.entityDataBase + layout.vertexOffset,
      vertexCount: layout.vertexCount,
      tAddr: budget.entityDataBase + layout.triangleOffset,
      triangleCount: layout.triangleCount,
      uvAddr: budget.entityDataBase + layout.uvOffset,
      texOffset: tex.offset,
      bank: playManifest.entityTextures.bank,
    };
  });
  eqJson(expectedEntityTexMeshes.map((e) => e.slot), Array(8).fill(29), 'expected entity TEXMESHDEF bindings use dynamic runtime slot 29');
  const expectedTexMeshes = [...expectedPropMapTexMeshes, expectedPlayerAtlasTexMesh, ...expectedEntityTexMeshes];
  eq(expectedTexMeshes.length, 33, 'expected play textured mesh slot count (24 map/props + player atlas slot 28 + 8 entity slot-29 bindings)');
  eq(texMeshRecords.length, 33, 'play script texmeshdef record count');
  eqJson(texMeshRecords, expectedTexMeshes, 'play script texmeshdef descriptors match frozen map, prop package, player atlas and entity bindings');
  eq((playScript.match(/^texmeshdef\(/gm) || []).length, 33, 'play script texmeshdef instruction count');

  const colDefRecords = [...playScript.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nbslot = (\d+)\r?\ncoldef\(bslot, rawX, rawY, rawZ, wx\)/g
  )].map((m) => ({
    slot: Number(m[5]), vAddr: Number(m[1]), vertexCount: Number(m[2]),
    tAddr: Number(m[3]), triangleCount: Number(m[4]),
  }));
  eq(colDefRecords.length, 2, 'play script coldef record count');
  eqJson(colDefRecords, playManifest.collisionSlots.map((s) => ({
    slot: s.slot,
    vAddr: budget.collisionBase + s.vertexOffset,
    vertexCount: s.vertexCount,
    tAddr: budget.collisionBase + s.triangleOffset,
    triangleCount: s.triangleCount,
  })), 'play script COLDEF descriptors match manifest collision slots');
  eq((playScript.match(/^coldef\(/gm) || []).length, 2, 'play script coldef instruction count');

  const expectedFlatMeshDef = {
    slot: player.flatSlot,
    address: budget.playerGeomBase + player.flat.addresses.vertexOffset,
    vertexCount: player.flat.vertexCount,
    triangleAddr: budget.playerGeomBase + player.flat.addresses.triangleOffset,
    triangleCount: player.flat.triangleCount,
  };
  eqJson(expectedFlatMeshDef, {
    slot: 17, address: 51712, vertexCount: 270, triangleAddr: 53332, triangleCount: 466,
  }, 'expected flat player meshdef descriptor');
  const expectedMeshDefs = [
    expectedFlatMeshDef,
    ...playManifest.meshes.layout.map((e) => ({
      slot: e.slot,
      address: e.address,
      vertexCount: e.vertexCount,
      triangleAddr: e.address + e.vertexCount * 6,
      triangleCount: e.triangleCount,
    })),
  ];
  const meshDefRecords = [...playScript.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nbslot = (\d+)\r?\nmeshdef\(bslot, rawX, rawY, rawZ, wx\)/g
  )].map((m) => ({
    slot: Number(m[5]), address: Number(m[1]), vertexCount: Number(m[2]),
    triangleAddr: Number(m[3]), triangleCount: Number(m[4]),
  }));
  eq(meshDefRecords.length, 4, 'play script meshdef record count');
  eqJson(meshDefRecords, expectedMeshDefs, 'play script meshdef descriptors match player flat mesh + embedded mesh layout');
  eq((playScript.match(/^meshdef\(/gm) || []).length, 4, 'play script meshdef instruction count');
  const colDefMarkerIndex = playScript.indexOf('; --- collision dataset COLDEFs ---');
  const flatMeshDefBlock = [
    'rawX = 51712u16', 'rawY = 270u16', 'rawZ = 53332u16', 'wx = 466u16', 'bslot = 17',
    'meshdef(bslot, rawX, rawY, rawZ, wx)',
  ].join('\n');
  const flatMeshDefIndex = playScript.indexOf(flatMeshDefBlock);
  ok(flatMeshDefIndex >= 0 && flatMeshDefIndex < colDefMarkerIndex,
    'flat player meshdef slot 17 is emitted before COLDEF definitions');

  ok(playScript.includes([
    `rawX = ${u16(seesawRaw.xRaw)}u16`,
    `rawY = ${u16(seesawRaw.yRaw)}u16`,
    `rawZ = ${u16(seesawRaw.zRaw)}u16`,
    'bslot = 19',
    `sgn = ${u16(seesawRaw.yawByte)}`,
    'flag = 0',
    'tmp8 = 0',
    'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)',
  ].join('\n')), 'play script draws seesaw prop at frozen placement');
  ok(playScript.includes('bslot = 0\ntmp8 = 17\nloc:draw_map_loop\nmesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)\ninc(bslot)\nlth(bslot, tmp8, to:draw_map_loop)'), 'play script draws all 17 frozen map slots');
  const expectedPlayerDrawBlock = [
    'sgn = faceYaw',
    'flag = 0',
    'tmp8 = 0',
    'bslot = 17',
    'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)',
    'sgn = faceYaw',
    'flag = 0',
    'tmp8 = 0',
    'bslot = 28',
    'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)',
  ].join('\n');
  ok(playScript.includes(expectedPlayerDrawBlock),
    'play script draws medium-poly player flat slot 17 and atlas slot 28 meshes with faceYaw');
  ok(!playScript.includes('bslot = 17\nbillb('), 'play script no longer draws placeholder player billboard');
  ok(playScript.includes('; --- Tier 2 entity interaction + render loop ---'), 'play script includes Tier 2 entity interaction/render loop');
  for (const key of playManifest.entityTables.list.map((t) => t.key)) {
    ok(playScript.includes(`loc:ent_${key}_loop`), `play script has entity loop for ${key}`);
  }
  ok(playScript.includes('; --- hidden red-coin star (appears after 8 red coins) ---'), 'play script includes hidden red-coin star draw path');
  eq((playScript.match(/^mesh\(/gm) || []).length, 35, 'play script draw mesh instruction count (map loop + seesaw + gate/grate + signs + lift + 2 player model meshes + entity box loop)');
  eq((playScript.match(/^billb\(/gm) || []).length, 48, 'play script billboard instruction count (launcher + 34 tree halves + 5 warp markers + 8 entity billboards)');
  ok(playScript.includes('rgb(sgn, flag, tmp8)') && playScript.includes('scene(rawX, rawY, rawZ, camYaw, sgn, flag)') && playScript.includes('fog(sgn, flag, tmp8, FOGSTART, FOGEND)'), 'play script render sky/camera/fog');
  ok(playScript.indexOf('loc:frame') < playScript.indexOf('mshow()') && playScript.indexOf('mshow()') < playScript.indexOf('syn()') && playScript.indexOf('syn()') < playScript.indexOf('loc:reset_player'), 'play script frame render loop precedes reset subroutine');

  // Embedded mesh blob inside the compiled program.
  const bmpMatch = /^bmp\(1, 8, ([\d, ]+)\)$/m.exec(playScript);
  ok(!!bmpMatch, 'play script embeds mesh table blob in BMP data line');
  const bmpBytes = bmpMatch ? Buffer.from(bmpMatch[1].split(',').map((v) => Number(v.trim()))) : Buffer.alloc(0);
  eq(bmpBytes.length, 282, 'embedded BMP mesh blob length');
  eq(bmpBytes.length, expectedMeshBlob.length, 'embedded BMP mesh blob length equals manifest mesh total');
  ok(bmpBytes.equals(expectedMeshBlob), 'embedded BMP mesh blob bytes match generated lift/cannon/warp marker meshes only');
  ok(playScript.indexOf('ext()') < playScript.indexOf('bmp(1, 8, '), 'mesh blob data follows EXT terminator');
  eq(budget.meshDataBase, compiled.bytes.length - bmpBytes.length, 'meshDataBase equals compiled end minus mesh blob length');
  const compiledTail = Buffer.from(compiled.bytes.subarray(budget.meshDataBase));
  eq(compiledTail.length, bmpBytes.length, 'compiled program tail length matches mesh blob');
  ok(compiledTail.equals(bmpBytes), 'compiled program tail is byte-identical to embedded mesh blob');
  eq(playManifest.script.compiledBytes, budget.meshDataBase + bmpBytes.length, 'compiled bytes = meshDataBase + mesh bytes');

  // Reachability summary cross-check (full route replay is below).
  eq(playManifest.routes.source, DEFAULT_REACHABILITY_FILE, 'play manifest routes source');
  eq(playManifest.routes.allValidated, true, 'play manifest routes all validated');
  eq(playManifest.routes.count, 11, 'play manifest route count (8 red coins + mountain + bridge + fall)');
  eq(playManifest.routes.mountainWaypoints, reachability.routes.mountain.waypoints.length, 'play manifest mountain waypoint count');
  eq(playManifest.routes.bridgeWaypoints, reachability.routes.bridge.waypoints.length, 'play manifest bridge waypoint count');
  eq(playManifest.routes.fallWaypoints, reachability.routes.fall.waypoints.length, 'play manifest fall waypoint count');
  eqJson(playManifest.routes.redCoinWaypoints, reachability.routes.redCoins.map((r) => ({ name: r.name, count: r.waypoints.length })), 'play manifest red coin route waypoint counts');
  eqJson(playManifest.files, {
    play: 'bobomb_play.bs',
    manifest: DEFAULT_PLAY_MANIFEST,
    reachability: DEFAULT_REACHABILITY_FILE,
    bsrom: 'bobomb_play.bsrom',
    propsView: 'bobomb_props_view.bs',
    propsWarpView: 'bobomb_props_warp_view.bs',
    entitiesView: 'bobomb_entities_view.bs',
  }, 'play manifest file table');

  // ================================================= shared runtime generator unit checks
  const minimalOptions = {
    title: 'unit probe runtime',
    payloadBase: 4096,
    payloadBytes: 64,
    collisionBase: 4352,
    collisionBytes: 64,
    spawnBase: 4608,
    spawnBytes: 32,
    meshBase: 100,
    skyColor: [1, 2, 3],
    spawn: { recordIndex: 0 },
  };
  const minimal = buildGameplayProgram(minimalOptions);
  ok(minimal.source.startsWith('; unit probe runtime\n'), 'minimal runtime uses supplied title');
  ok(minimal.source.includes('ramh16(2048)\noclk(1)\nfps16(30)\n'), 'minimal runtime fixed 30 fps header');
  eq((minimal.source.match(/^syn\(\)/gm) || []).length, 1, 'minimal runtime single SYN per frame');
  ok(minimal.source.includes('ext()') && minimal.source.includes('bmp(1, 8, '), 'minimal runtime embeds mesh blob after EXT');
  const minimalCompiled = await assembleBscript(minimal.source);
  ok(minimalCompiled.bytes.length > 0 && minimalCompiled.bits.replace(/\n/g, '').length === minimalCompiled.bytes.length * 8, 'minimal generated runtime compiles to binary');
  const minimalNoTelemetry = buildGameplayProgram({ ...minimalOptions, debugTelemetry: false });
  ok(!minimalNoTelemetry.source.includes('out16('), 'debugTelemetry false omits OUT16 telemetry');
  ok(!minimalNoTelemetry.source.includes('loc:do_p_log'), 'debugTelemetry false omits telemetry edge label');
  throws(() => buildGameplayProgram(), /requires an options object/, 'buildGameplayProgram requires options');
  throws(() => buildGameplayProgram({ ...minimalOptions, meshBase: undefined }), /meshBase must be an integer/, 'buildGameplayProgram requires meshBase');
  throws(() => buildGameplayProgram({
    ...minimalOptions,
    platforms: [{ meshSlot: PLAYER_PLACEHOLDER_SLOT, xRaw: 0, zRaw: 0, halfX: 10, halfZ: 10, yMin: 0, yMax: 20, speed: 4 }],
  }), /duplicate mesh slot 17/, 'buildGameplayProgram rejects duplicate mesh slots');
  throws(() => buildGameplayProgram({
    ...minimalOptions,
    collisionSlots: [{ slot: 8, vertexOffset: 0, triangleOffset: 0, vertexCount: 1, triangleCount: 1 }],
  }), /collision slot must be 0..7/, 'buildGameplayProgram rejects collision slot > 7');
  throws(() => buildGameplayProgram({ ...minimalOptions, spawn: { recordIndex: 3 } }), /spawn\.recordIndex falls outside spawnBytes/, 'buildGameplayProgram rejects spawn record outside spawn bank');

  // ================================================= pure-JS gameplay simulator
  function createPlaySim(datasetIds = PLAY_COLLISION_DATASET_IDS) {
    return createGameplaySim({
      datasets: datasetIds.map((id) => assets.builtDatasets[id]),
      physics: GAMEPLAY_PHYSICS_DEFAULTS,
      platforms: PLAY_PLATFORMS.map((p) => ({ ...p })),
      launchers: PLAY_LAUNCHERS.map((l) => ({ ...l })),
      spawn: { xRaw: 3279, yRaw: 0, zRaw: 3232, yawByte: 160 },
    });
  }

  // Grounded spawn on the frozen area1 floor.
  const playSim = createPlaySim();
  const spawnState = playSim.reset();
  eqJson([spawnState.x, spawnState.y, spawnState.z], [3279, 0, 3232], 'simulator reset spawn position');
  eq(spawnState.onGround, 1, 'simulator spawn is grounded');
  eq(spawnState.vy, 0, 'simulator spawn vertical velocity zero');
  eq(spawnState.groundH, 0, 'simulator spawn ground height');
  eq(spawnState.camYaw, 160, 'simulator spawn camera yaw');
  eq(spawnState.respawns, 0, 'simulator spawn respawn count zero');
  const spawnFloor = playSim.probeFloor(spawnState.x, spawnState.y + 32, spawnState.z);
  ok(spawnFloor && spawnFloor.hit && spawnFloor.heightRaw === 0, 'simulator spawn probes frozen area1 floor at height 0');
  eq(playSim.resetState(3).respawns, 3, 'simulator resetState preserves supplied respawn counter');
  ok(playSim.datasets.length === 2 && playSim.datasets[0] && playSim.datasets[1], 'simulator installs area1 and seesaw collision datasets');

  // Synthetic flat-floor walking: speed, direction and normalization.
  const syntheticFloorSim = createGameplaySim({
    datasets: [makeSyntheticFloor()],
    physics: GAMEPLAY_PHYSICS_DEFAULTS,
    spawn: { xRaw: 0, yRaw: 0, zRaw: 0, yawByte: 0 },
  });
  {
    let st = syntheticFloorSim.reset();
    syntheticFloorSim.step(st, { dx: 100, dz: 0 });
    eq(st.x - 0, 24, 'simulator walks +X at walkSpeed');
    eq(st.z, 0, 'simulator +X walk keeps Z');
    eq(st.y, 0, 'simulator +X walk stays grounded at floor');
    eq(st.onGround, 1, 'simulator +X walk remains grounded');

    st = syntheticFloorSim.reset();
    syntheticFloorSim.step(st, { dx: -100, dz: 0 });
    eq(st.x, -24, 'simulator walks -X at walkSpeed');
    eq(st.z, 0, 'simulator -X walk keeps Z');

    st = syntheticFloorSim.reset();
    syntheticFloorSim.step(st, { dx: 0, dz: 100 });
    eq(st.z, 24, 'simulator walks +Z at walkSpeed');
    eq(st.x, 0, 'simulator +Z walk keeps X');

    st = syntheticFloorSim.reset();
    syntheticFloorSim.step(st, { dx: 0, dz: -100 });
    eq(st.z, -24, 'simulator walks -Z at walkSpeed');

    st = syntheticFloorSim.reset();
    syntheticFloorSim.step(st, { dx: 100, dz: 100 });
    eq(st.x, 17, 'simulator diagonal normalized X step (integer wall-query rounding)');
    eq(st.z, 17, 'simulator diagonal normalized Z step');
    ok(Math.abs(Math.hypot(st.x, st.z) - GAMEPLAY_PHYSICS_DEFAULTS.walkSpeed) < 0.1, 'simulator diagonal distance preserves walkSpeed');
    eq(st.onGround, 1, 'simulator diagonal walk remains grounded');
  }

  // Synthetic floor + vertical wall: live wall collision stops the player.
  const wallSim = createGameplaySim({
    datasets: [makeSyntheticWall()],
    physics: GAMEPLAY_PHYSICS_DEFAULTS,
    spawn: { xRaw: 0, yRaw: 0, zRaw: 0, yawByte: 0 },
  });
  {
    let st = wallSim.reset();
    for (let i = 0; i < 12; i++) {
      wallSim.step(st, { dx: 0, dz: 100 });
      ok(st.z <= 200 - GAMEPLAY_PHYSICS_DEFAULTS.radius, `simulator wall step ${i} never penetrates wall plane`);
    }
    eq(st.z, 200 - GAMEPLAY_PHYSICS_DEFAULTS.radius, 'simulator wall collision stops at wallOffset radius');
    eq(st.x, 0, 'simulator wall collision leaves X unchanged walking straight +Z');
    eq(st.y, 0, 'simulator wall collision keeps floor height');
    eq(st.onGround, 1, 'simulator wall collision remains grounded');
    const pushed = wallSim.wallCollide(0, 0, 198);
    eq(pushed.x, 0, 'simulator wallCollide keeps X');
    eq(pushed.z, 182, 'simulator wallCollide pushes out by wall radius');
    const aboveWall = wallSim.wallCollide(0, 300, 198);
    eq(aboveWall.z, 198, 'simulator wallCollide ignores wall above its vertical extent');
  }

  // Synthetic jumping: launch, apex, midair edge and landing without tunneling.
  let jumpApex = 0;
  {
    const st = syntheticFloorSim.reset();
    const trace = [];
    for (let i = 0; i < 30; i++) {
      syntheticFloorSim.step(st, { jump: i === 0 });
      trace.push({ y: st.y, vy: st.vy, onGround: st.onGround, respawns: st.respawns });
      if (st.y > jumpApex) jumpApex = st.y;
    }
    eq(trace[0].y, 56, 'simulator jump first frame integrates gravity');
    eq(trace[0].vy, 56, 'simulator jump first frame vertical velocity');
    eq(trace[0].onGround, 0, 'simulator jump leaves ground');
    eq(jumpApex, 224, 'simulator jump apex matches reachability proof jumpApexRaw');
    eq(jumpApex, reachability.source.jumpApexRaw, 'reachability jumpApexRaw matches simulator apex');
    const landing = trace.findIndex((t, i) => i > 0 && t.onGround === 1);
    eq(landing, 14, 'simulator jump lands on expected frame');
    eq(trace[landing].y, 0, 'simulator jump lands on floor height');
    eq(trace[landing].vy, 0, 'simulator landing clears vertical velocity');
    ok(trace.every((t) => t.y >= 0), 'simulator jump never drops below floor before landing');
    ok(trace.every((t) => t.respawns === 0), 'simulator jump landing does not respawn');
    eq(trace[29].onGround, 1, 'simulator remains grounded after landing');

    const mid = syntheticFloorSim.reset();
    syntheticFloorSim.step(mid, { jump: true });
    syntheticFloorSim.step(mid, {});
    eq(mid.y, 104, 'simulator midair second frame height');
    syntheticFloorSim.step(mid, { jump: true });
    eq(mid.vy, 40, 'simulator ignores jump edge while airborne');
    eq(mid.y, 144, 'simulator midair continues gravity instead of re-jumping');

    const fast = syntheticFloorSim.reset();
    fast.y = 300;
    fast.vy = -308;
    fast.onGround = 0;
    fast.groundH = 0;
    syntheticFloorSim.step(fast, {});
    eq(fast.y, 0, 'simulator fast fall crossing floor in one step lands on floor');
    eq(fast.vy, 0, 'simulator fast fall landing clears vy');
    eq(fast.onGround, 1, 'simulator fast fall landing becomes grounded');
    eq(fast.respawns, 0, 'simulator fast fall landing does not respawn');

    const high = syntheticFloorSim.reset();
    high.y = 5000;
    high.vy = 0;
    high.onGround = 0;
    high.groundH = 0;
    let highFrames = 0;
    while (high.onGround !== 1 && highFrames < 100) {
      syntheticFloorSim.step(high, {});
      highFrames++;
    }
    ok(highFrames < 100, 'simulator long fall from height eventually lands');
    eq(high.y, 0, 'simulator long fall lands on floor without tunneling');
    eq(high.respawns, 0, 'simulator long fall does not false-trigger respawn');
  }

  // Checkerboard lift: rises while occupied to yMax, returns to yMin when empty.
  {
    const sim = createPlaySim();
    const platform = sim.platforms[0];
    eqJson([
      platform.id, platform.xRaw, platform.zRaw, platform.halfX, platform.halfZ,
      platform.yMin, platform.yMax, platform.yStart, platform.speed, platform.attachToleranceRaw,
    ], [0, -806, 2233, 90, 54, 170, 370, 170, 5, 52], 'simulator lift mirrors play layout');
    sim.reset();
    eq(platform.y, 170, 'simulator lift starts at yStart');
    const st = sim.reset();
    st.x = liftDef.xRaw;
    st.z = liftDef.zRaw;
    st.y = 170;
    st.onGround = 1;
    st.groundH = 170;
    st.vy = 0;
    for (let i = 0; i < 10; i++) sim.step(st, {});
    eq(platform.y, 220, 'simulator lift rises 5 per occupied frame');
    eq(st.y, 220, 'simulator player rides the rising lift');
    eq(st.onGround, 1, 'simulator player stays grounded on rising lift');
    for (let i = 0; i < 130; i++) sim.step(st, {});
    eq(platform.y, 370, 'simulator lift clamps at yMax');
    eq(st.y, 370, 'simulator player reaches lift yMax');
    ok(platform.y <= liftDef.yMax, 'simulator lift never exceeds yMax');

    // Move off the lift; it must descend while empty and clamp at yMin.
    st.x = 3279;
    st.z = 3232;
    st.y = 0;
    st.groundH = 0;
    st.onGround = 1;
    st.vy = 0;
    for (let i = 0; i < 10; i++) sim.step(st, {});
    eq(platform.y, 320, 'simulator lift descends 5 per empty frame');
    eq(st.y, 0, 'simulator player on spawn floor unaffected by lift descent');
    eq(st.onGround, 1, 'simulator player remains grounded off lift');
    for (let i = 0; i < 130; i++) sim.step(st, {});
    eq(platform.y, 170, 'simulator lift clamps at yMin when empty');
    ok(platform.y >= liftDef.yMin, 'simulator lift never falls below yMin');
    platform.y = 250;
    sim.reset();
    eq(platform.y, 170, 'simulator reset restores lift start height');
  }

  // Cannon launcher: proximity activation warps to target floor; outside no-op.
  {
    const sim = createPlaySim();
    const launcher = sim.launchers[0];
    eqJson([
      launcher.id, launcher.xRaw, launcher.yRaw, launcher.zRaw, launcher.radius,
      launcher.verticalToleranceRaw, launcher.target.x, launcher.target.y, launcher.target.z,
    ], [0, 2900, 64, 2800, 150, 128, -2050, 1536, 815], 'simulator launcher mirrors play layout');

    let st = sim.reset();
    sim.step(st, { use: true });
    eqJson([st.x, st.y, st.z], [3279, 0, 3232], 'simulator launcher does not trigger outside radius');
    ok(st.lastLauncher === undefined, 'simulator launcher outside radius records no launch');

    st = sim.reset();
    st.x = 2912;
    st.z = 2816;
    const triggerFloor = sim.probeFloor(st.x, 1000, st.z);
    ok(triggerFloor && triggerFloor.hit && triggerFloor.heightRaw === 64, 'simulator cannon trigger area floor is y=64');
    st.y = 64;
    st.groundH = 64;
    st.onGround = 1;
    st.vy = 0;
    sim.step(st, { use: true });
    eqJson([st.x, st.y, st.z], [-2050, 1536, 815], 'simulator launcher warps to target raw position');
    eq(st.vy, 0, 'simulator launcher clears vertical velocity');
    eq(st.onGround, 1, 'simulator launcher landing is grounded');
    eq(st.groundH, 1536, 'simulator launcher sets target ground height');
    eq(st.lastLauncher, 0, 'simulator launcher records launcher id');
    eq(st.respawns, 0, 'simulator launcher does not respawn');
    const targetFloor = sim.probeFloor(st.x, st.y + 32, st.z);
    ok(targetFloor && targetFloor.hit && targetFloor.heightRaw === 1536, 'simulator launcher lands on floating island floor y=1536');
    sim.step(st, {});
    eqJson([st.x, st.y, st.z], [-2050, 1536, 815], 'simulator remains at cannon landing after next frame');
    eq(st.onGround, 1, 'simulator grounded after cannon landing');

    const edge = { x: launcher.xRaw + launcher.radius, y: launcher.yRaw, z: launcher.zRaw, vy: 0, onGround: 1, groundH: launcher.yRaw };
    eq(sim.tryLauncher(edge), 0, 'simulator launcher triggers at inclusive horizontal radius');
    const outside = { x: launcher.xRaw + launcher.radius + 1, y: launcher.yRaw, z: launcher.zRaw, vy: 0, onGround: 1, groundH: launcher.yRaw };
    eq(sim.tryLauncher(outside), null, 'simulator launcher ignores horizontal radius + 1');
    const high = { x: launcher.xRaw, y: launcher.yRaw + launcher.verticalToleranceRaw, z: launcher.zRaw, vy: 0, onGround: 1, groundH: launcher.yRaw };
    eq(sim.tryLauncher(high), 0, 'simulator launcher triggers at inclusive vertical tolerance');
    const highOut = { x: launcher.xRaw, y: launcher.yRaw + launcher.verticalToleranceRaw + 1, z: launcher.zRaw, vy: 0, onGround: 1, groundH: launcher.yRaw };
    eq(sim.tryLauncher(highOut), null, 'simulator launcher ignores vertical tolerance + 1');
  }

  // Fall-out respawn restores spawn state and resets runtime platforms.
  {
    const sim = createPlaySim();
    let st = sim.reset();
    st.x = liftDef.xRaw;
    st.z = liftDef.zRaw;
    st.y = 170;
    st.groundH = 170;
    st.onGround = 1;
    st.vy = 0;
    for (let i = 0; i < 5; i++) sim.step(st, {});
    eq(sim.platforms[0].y, 195, 'fall-out setup raises lift before respawn');
    // Place the player in open void outside collision and drop below killY.
    st.x = 4200;
    st.z = 4200;
    st.y = 100;
    st.groundH = 100;
    st.onGround = 0;
    st.vy = 0;
    let frames = 0;
    while (st.respawns === 0 && frames < 100) {
      sim.step(st, {});
      frames++;
    }
    ok(frames < 100, 'simulator fall-out reaches kill plane within frame budget');
    eq(st.respawns, 1, 'simulator fall-out increments respawn count');
    eqJson([st.x, st.y, st.z], [3279, 0, 3232], 'simulator fall-out respawns at frozen spawn');
    eq(st.onGround, 1, 'simulator fall-out respawn is grounded');
    eq(st.vy, 0, 'simulator fall-out respawn clears vertical velocity');
    eq(st.groundH, 0, 'simulator fall-out respawn sets spawn ground height');
    eq(st.camYaw, 160, 'simulator fall-out respawn restores spawn camera yaw');
    eq(sim.platforms[0].y, 170, 'simulator fall-out respawn resets lift to yStart');
  }

  // ================================================= reachability routes replay
  eq(reachability.schema, 'bssembler-bobomb-reachability', 'reachability schema');
  eq(reachability.version, 1, 'reachability version');
  eq(reachability.generator, 'tools/check-bobomb-reachability.mjs', 'reachability generator');
  eq(reachability.source.mapManifestSha256, EXPECTED.mapManifestSha256, 'reachability source map manifest hash');
  eq(reachability.source.mapBsromSha256, EXPECTED.mapBsromSha256, 'reachability source map BSROM hash');
  eqJson(reachability.source.physics, GAMEPLAY_PHYSICS_DEFAULTS, 'reachability source physics match shared defaults');
  eq(reachability.source.jumpApexRaw, 224, 'reachability recorded jump apex');
  eq(reachability.source.bodyHeightRaw, 80, 'reachability recorded body height');
  eqJson(reachability.algorithms.routeArrival, { horizontalRaw: 22, verticalRaw: 40 }, 'reachability route arrival tolerances');
  eq(reachability.validation.allOk, true, 'reachability all routes valid');

  eq(reachability.propRequirements.seesaw_platform.required, true, 'seesaw prop required');
  eq(reachability.propRequirements.seesaw_platform.datasetId, 4, 'seesaw prop uses collision dataset 4');
  eq(reachability.propRequirements.checkerboard_lift.required, true, 'checkerboard lift required');
  eq(reachability.propRequirements.checkerboard_lift.runtimePlatform, 0, 'checkerboard lift uses runtime platform 0');
  eqJson(reachability.propRequirements.checkerboard_lift.redCoins, [34], 'checkerboard lift serves red coin 5 record index');
  eq(reachability.propRequirements.cannon_launcher.required, true, 'cannon launcher required');
  eq(reachability.propRequirements.cannon_launcher.runtimeLauncher, 0, 'cannon launcher uses runtime launcher 0');
  eqJson(reachability.propRequirements.cannon_launcher.redCoins, [37], 'cannon launcher serves red coin 8 record index');
  eq(reachability.propRequirements.gate.required, false, 'gate is not required');
  ok(/without opening the grate door/.test(reachability.propRequirements.gate.reason), 'gate non-requirement reason recorded');
  eq(reachability.propRequirements.warp_node.required, false, 'warp node is not required');
  ok(/no red coin requires a scripted warp node/.test(reachability.propRequirements.warp_node.reason), 'warp node non-requirement reason recorded');
  eqJson(reachability.selectedProps.excluded, ['grate_door', 'chain_chomp_gate', 'scripted_warp_nodes'], 'reachability excluded props');
  eqJson(Object.keys(reachability.selectedProps).filter((k) => k !== 'excluded'), ['seesaw_platform', 'checkerboard_lift', 'cannon_launcher'], 'reachability selected prop keys');
  eq(reachability.selectedProps.seesaw_platform.datasetId, 4, 'reachability selected seesaw dataset 4');
  eq(reachability.selectedProps.seesaw_platform.slot, 19, 'reachability selected seesaw geometry slot');
  eq(reachability.selectedProps.seesaw_platform.geometry, true, 'reachability selected seesaw geometry flag');
  eq(reachability.selectedProps.seesaw_platform.collision, true, 'reachability selected seesaw collision flag');
  eq(reachability.selectedProps.checkerboard_lift.meshSlot, ELEVATOR_SLOT, 'reachability selected lift mesh slot');
  eq(reachability.selectedProps.checkerboard_lift.collision, 'runtime-platform', 'reachability lift collision method');
  eq(reachability.selectedProps.cannon_launcher.meshSlot, CANNON_MARKER_SLOT, 'reachability selected cannon mesh slot');
  eq(reachability.selectedProps.cannon_launcher.collision, 'trigger-box', 'reachability cannon collision method');
  eqJson(reachability.selectedProps.cannon_launcher.targetRaw, [-2050, 1536, 815], 'reachability selected cannon target');

  const redPlacements = mapManifest.placements
    .filter((p) => p.typeKey === 'RED_COIN')
    .sort((a, b) => a.index - b.index);
  eq(redPlacements.length, 8, 'frozen red coin placement count');
  eqJson(redPlacements.map((p) => p.index), [30, 31, 32, 33, 34, 35, 36, 37], 'frozen red coin record indices');
  eq(reachability.routes.redCoins.length, 8, 'reachability red coin route count');
  eq(reachability.redCoins.length, 8, 'reachability red coin summary count');
  for (let i = 0; i < 8; i++) {
    const route = reachability.routes.redCoins[i];
    const placement = redPlacements[i];
    eq(route.name, `red_coin_${i + 1}`, `red coin route ${i + 1} name`);
    eq(route.kind, 'redCoin', `red coin route ${i + 1} kind`);
    eq(route.coinIndex, placement.index, `red coin route ${i + 1} placement index`);
    eq(route.coinNumber, i + 1, `red coin route ${i + 1} coin number`);
    eqJson(route.target, {
      x: placement.positionRawQ88[0],
      y: placement.positionRawQ88[1],
      z: placement.positionRawQ88[2],
    }, `red coin route ${i + 1} target matches frozen placement`);
    eq(reachability.redCoins[i].recordIndex, placement.index, `red coin summary ${i + 1} record index`);
    eq(reachability.redCoins[i].name, route.name, `red coin summary ${i + 1} route name`);
    eq(reachability.redCoins[i].route, route.name, `red coin summary ${i + 1} route`);
    eqJson(reachability.redCoins[i].positionRawQ88, placement.positionRawQ88, `red coin summary ${i + 1} position`);
    eq(reachability.redCoins[i].validation.ok, true, `red coin summary ${i + 1} validation ok`);
  }

  const allRoutes = [
    ...reachability.routes.redCoins,
    reachability.routes.mountain,
    reachability.routes.bridge,
    reachability.routes.fall,
  ];
  eq(allRoutes.length, 11, 'total reachability route count');
  const routeNames = allRoutes.map((r) => r.name).sort();
  eqJson(routeNames, [
    'bridge', 'fall', 'mountain',
    'red_coin_1', 'red_coin_2', 'red_coin_3', 'red_coin_4',
    'red_coin_5', 'red_coin_6', 'red_coin_7', 'red_coin_8',
  ], 'reachability route names');
  eqJson(Object.keys(reachability.validation.results).sort(), routeNames, 'reachability validation results match routes');

  let postPlatformY = null;
  let postLastLauncher = null;
  for (const storedRoute of allRoutes) {
    const route = JSON.parse(JSON.stringify(storedRoute));
    const sim = createPlaySim();
    const result = simulateRoute(sim, route, { arriveTol: 22, arriveYTol: 40 });
    const validation = storedRoute.validation;
    eq(result.ok, true, `${storedRoute.name} replayed route validates with pure-JS simulator`);
    eq(validation.ok, true, `${storedRoute.name} stored validation ok`);
    eq(validation.reason, null, `${storedRoute.name} stored validation has no failure reason`);
    eq(result.trace.length, validation.frames, `${storedRoute.name} replay frame count matches stored proof`);
    ok(result.trace.length > 0, `${storedRoute.name} replay produced a non-empty trace`);
    const final = result.state;
    eqJson({
      x: Math.round(final.x), y: Math.round(final.y), z: Math.round(final.z),
      onGround: final.onGround, respawns: final.respawns,
    }, validation.final, `${storedRoute.name} replay final state matches stored proof`);
    const targetDist = Math.hypot(final.x - route.target.x, final.z - route.target.z);
    const verticalDiff = final.y - route.target.y;
    eq(round1(targetDist), validation.targetDist, `${storedRoute.name} replay target distance matches stored proof`);
    eq(round1(verticalDiff), validation.verticalDiff, `${storedRoute.name} replay vertical diff matches stored proof`);
    eq(final.onGround, 1, `${storedRoute.name} replay ends grounded`);
    ok(Number.isFinite(final.x) && Number.isFinite(final.y) && Number.isFinite(final.z), `${storedRoute.name} replay final coordinates finite`);
    ok(route.waypoints.length > 0, `${storedRoute.name} route has waypoints`);
    ok(route.waypoints.every((w) => Number.isFinite(w.x) && Number.isFinite(w.y) && Number.isFinite(w.z)), `${storedRoute.name} waypoints all numeric`);
    ok(result.trace.every((s) => Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.z)), `${storedRoute.name} trace coordinates all finite`);

    if (storedRoute.name === 'mountain') {
      eq(storedRoute.kind, 'mountain', 'mountain route kind');
      eq(storedRoute.minFinalY, 2100, 'mountain summit minimum final height');
      ok(final.y >= storedRoute.minFinalY, 'mountain route ends at or above minFinalY');
      eq(storedRoute.jumps.length, 2, 'mountain route records two ramp jumps');
      eqJson(storedRoute.jumps.map((j) => j.name), ['ramp_gap_1', 'ramp_gap_2'], 'mountain jump names');
      const jumpWaypoints = route.waypoints.filter((w) => w.action === 'jump');
      eq(jumpWaypoints.length, 2, 'mountain route has two jump action waypoints');
      for (let ji = 0; ji < jumpWaypoints.length; ji++) {
        const wp = jumpWaypoints[ji];
        const idx = route.waypoints.indexOf(wp);
        const next = route.waypoints[idx + 1];
        const jump = storedRoute.jumps[ji];
        eqJson({ x: wp.x, y: wp.y, z: wp.z }, jump.from, `mountain jump ${jump.name} starts at recorded from point`);
        eq(next.landedByJump, true, `mountain jump ${jump.name} landing waypoint marked landedByJump`);
        ok(wp.jumpFrames >= 1 && Number.isInteger(wp.jumpFrames), `mountain jump ${jump.name} replay records positive jumpFrames`);
        eqJson({ x: next.x, y: next.y, z: next.z }, jump.to, `mountain jump ${jump.name} lands at recorded to point`);
        ok(result.trace.some((s) => s.onGround === 0), `mountain jump ${jump.name} trace includes airborne frames`);
      }
      ok(result.trace.some((s) => s.respawns > 0) === false, 'mountain route never respawns');
      eq(storedRoute.sections.approach > 0 && storedRoute.sections.comp3 > 0 && storedRoute.sections.comp10 > 0, true, 'mountain route records positive section waypoint counts');
    } else if (storedRoute.name === 'bridge') {
      eq(storedRoute.kind, 'bridge', 'bridge route kind');
      eq(storedRoute.requiredProp, 'seesaw_platform', 'bridge route requires seesaw prop');
      eqJson(storedRoute.usesSeesawBounds, {
        minX: 767, maxX: 1534, minZ: 128, maxZ: 896, heightRaw: 384,
      }, 'bridge route records seesaw bounds');
      const ds4 = assets.builtDatasets[4];
      const xs = ds4.vertices.map((v) => v[0]);
      const ys = ds4.vertices.map((v) => v[1]);
      const zs = ds4.vertices.map((v) => v[2]);
      eqJson([
        Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs), Math.max(...ys),
      ], [767, 1534, 128, 896, 384], 'seesaw collision dataset 4 bounds match bridge route metadata');
      const ds4Mid = Collision.findFloor(ds4, 1151, 384, 512);
      ok(ds4Mid.hit && ds4Mid.heightRaw === 384, 'seesaw collision dataset 4 provides bridge mid floor at y=384');
      let seesawSamples = 0;
      for (const sample of result.samples) {
        if (Math.abs(sample.x) <= 1600 && Math.abs(sample.z) <= 1000) {
          const f = Collision.findFloor(ds4, Math.round(sample.x), sample.y, Math.round(sample.z));
          if (f.hit && Math.abs(f.heightRaw - sample.y) <= 2) seesawSamples++;
        }
      }
      ok(seesawSamples > 0, 'bridge route stands on seesaw collision dataset 4');
      const withoutSeesawSim = createPlaySim([0]);
      const withoutSeesaw = simulateRoute(withoutSeesawSim, JSON.parse(JSON.stringify(storedRoute)), { arriveTol: 22, arriveYTol: 40 });
      eq(withoutSeesaw.ok, false, 'bridge route fails without seesaw collision dataset 4');
      ok(round1(targetDist) <= 60, 'bridge replay finishes within 60 raw of target');
    } else if (storedRoute.name === 'fall') {
      eq(storedRoute.kind, 'fall', 'fall route kind');
      eq(storedRoute.expectedRespawns, 1, 'fall route expects one respawn');
      eq(final.respawns, 1, 'fall route replay triggers exactly one respawn');
      eqJson([final.x, final.y, final.z], [3279, 0, 3232], 'fall route respawns at spawn');
      eqJson(storedRoute.target, { x: 3279, y: 0, z: 3232 }, 'fall route target is spawn');
      const lastWp = storedRoute.waypoints[storedRoute.waypoints.length - 1];
      eq(lastWp.action, 'fall', 'fall route ends with fall action');
      eqJson(lastWp.fallTarget, { x: 4600, y: 0, z: 4500 }, 'fall action carries outward walk target');
      eqJson(storedRoute.edgePoint, { x: lastWp.x, y: lastWp.y, z: lastWp.z }, 'fall route edge point matches final waypoint');
      eqJson(storedRoute.fallTarget, lastWp.fallTarget, 'fall route records fall target');
      ok(result.trace.some((s) => s.onGround === 0), 'fall route trace includes airborne frames before respawn');
      ok(result.trace.some((s) => s.respawns === 1), 'fall route trace records respawn');
    } else {
      eq(storedRoute.kind, 'redCoin', `${storedRoute.name} kind is redCoin`);
      eq(validation.final.respawns, 0, `${storedRoute.name} red coin route does not respawn`);
      ok(targetDist <= storedRoute.reach.horizontal, `${storedRoute.name} replay within horizontal reach`);
      ok(Math.abs(verticalDiff) <= storedRoute.reach.vertical, `${storedRoute.name} replay within vertical reach`);
      if (storedRoute.name === 'red_coin_5') {
        eq(storedRoute.requiredProp, 'checkerboard_lift', 'red coin 5 requires checkerboard lift');
        eq(storedRoute.targetFloor, 170, 'red coin 5 target floor is decomp lift deck height');
        const jumpWps = route.waypoints.filter((w) => w.action === 'jump');
        eq(jumpWps.length, 1, 'red coin 5 has one jump-to-lift action');
        eq(jumpWps[0].jumpFrames >= 1, true, 'red coin 5 jump-to-lift replay records positive jumpFrames');
        const elevatorWps = route.waypoints.filter((w) => w.action === 'elevator');
        eq(elevatorWps.length, 1, 'red coin 5 has one elevator action');
        eq(elevatorWps[0].waitMinY, 350, 'red coin 5 elevator waits to lift height 350');
        eq(route.waypoints[route.waypoints.length - 1].action, 'elevator', 'red coin 5 elevator action is final waypoint');
        ok(sim.platforms[0].y >= elevatorWps[0].waitMinY, 'red coin 5 replay lift rises past waitMinY');
        eq(sim.platforms[0].y, final.y, 'red coin 5 replay player stands on raised lift');
        ok(final.y >= 350, 'red coin 5 replay final height above 350');
        postPlatformY = sim.platforms[0].y;
      } else if (storedRoute.name === 'red_coin_8') {
        eq(storedRoute.requiredProp, 'cannon_launcher', 'red coin 8 requires cannon launcher');
        eq(storedRoute.targetFloor, 1536, 'red coin 8 target floor is island height');
        eq(storedRoute.reach.vertical, reachability.source.jumpApexRaw + reachability.source.bodyHeightRaw, 'red coin 8 vertical reach = jump apex + body height');
        const useWps = route.waypoints.filter((w) => w.action === 'use');
        eq(useWps.length, 1, 'red coin 8 has one launcher use action');
        const useIndex = route.waypoints.indexOf(useWps[0]);
        const landingWp = route.waypoints[useIndex + 1];
        ok(!!landingWp, 'red coin 8 launcher use followed by landing waypoint');
        eq(landingWp.skipWalk, true, 'red coin 8 landing waypoint skips walking (warped)');
        eqJson({ x: landingWp.x, y: landingWp.y, z: landingWp.z }, { x: -2050, y: 1536, z: 815 }, 'red coin 8 landing waypoint matches launcher target');
        eqJson(storedRoute.cannonLanding, { x: -2050, y: 1536, z: 815 }, 'red coin 8 records cannon landing');
        eq(result.state.lastLauncher, 0, 'red coin 8 replay triggers launcher 0');
        eqJson([final.x, final.y, final.z], [-2050, 1536, 815], 'red coin 8 replay finishes at cannon landing');
        postLastLauncher = result.state.lastLauncher;
      } else {
        ok(storedRoute.requiredProp === undefined, `${storedRoute.name} needs no special prop`);
      }
    }
  }
  eq(postPlatformY, 350, 'red coin 5 replay lift reaches y=350');
  eq(postLastLauncher, 0, 'red coin 8 replay launcher id recorded');

  // Reachability validator rejects malformed routes/actions.
  {
    const badJump = simulateRoute(createPlaySim(), {
      waypoints: [{ x: 3279, y: 0, z: 3232, action: 'jump' }],
    });
    eq(badJump.ok, false, 'route validator rejects jump waypoint with no landing target');
    ok(/no landing target/.test(badJump.reason), 'jump rejection reason mentions landing target');
    const badUse = simulateRoute(createPlaySim(), {
      waypoints: [{ x: 3279, y: 0, z: 3232, action: 'use' }],
    });
    eq(badUse.ok, false, 'route validator rejects launcher use outside trigger');
    ok(/launcher did not trigger/.test(badUse.reason), 'launcher rejection reason mentions trigger');
    const wrongRespawnRoute = JSON.parse(JSON.stringify(reachability.routes.fall));
    wrongRespawnRoute.waypoints[wrongRespawnRoute.waypoints.length - 1].expectedRespawns = 2;
    const wrongRespawn = simulateRoute(createPlaySim(), wrongRespawnRoute, { arriveTol: 22, arriveYTol: 40 });
    eq(wrongRespawn.ok, false, 'route validator rejects unexpected respawn count');
    ok(/unexpected respawn count/.test(wrongRespawn.reason), 'respawn rejection reason mentions count');
  }

  // ================================================= isolated build and Stage 0-5 preservation
  const actualBefore = snapshotDir(ASSETS_DIR);
  ok(Object.keys(actualBefore).length >= 11, 'actual assets snapshot covers map and play artifacts');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-play-'));
  try {
    const tmpAssets = path.join(tmpRoot, 'assets');
    fs.mkdirSync(tmpAssets, { recursive: true });
    const legacyNames = Object.keys(EXPECTED.legacyFiles);
    for (const name of legacyNames) {
      fs.copyFileSync(path.join(ASSETS_DIR, name), path.join(tmpAssets, name));
    }
    const legacyBefore = Object.fromEntries(legacyNames.map((name) => [
      name, sha256(fs.readFileSync(path.join(tmpAssets, name))),
    ]));
    const regenerated = await generateBobombPlay({ assetsDir: tmpAssets, outDir: tmpAssets });
    const emittedListing = fs.readdirSync(tmpAssets).sort();
    const playArtifacts = [
      'bobomb_play.bs', 'bobomb_play.manifest.json', 'bobomb_reachability.json',
      'bobomb_play.bsrom', 'bobomb_props_view.bs', 'bobomb_props_warp_view.bs',
      'bobomb_entities_view.bs',
    ];
    eqJson(emittedListing, [
      ...legacyNames,
      ...playArtifacts,
    ].sort(), 'isolated play build emits only Stage 7 play artifacts alongside untouched legacy files');
    for (const name of legacyNames) {
      const buf = fs.readFileSync(path.join(tmpAssets, name));
      eq(sha256(buf), legacyBefore[name], `legacy file unchanged after play build: ${name}`);
      eq(sha256(buf), EXPECTED.legacyFiles[name], `legacy file still matches frozen baseline after play build: ${name}`);
    }
    for (const name of playArtifacts) {
      const emitted = fs.readFileSync(path.join(tmpAssets, name));
      const canonical = fs.readFileSync(path.join(ASSETS_DIR, name));
      ok(emitted.equals(canonical), `isolated play build deterministically matches checked-in ${name}`);
    }
    eq(regenerated.playScript, playScript, 'generator returned play script matches checked-in script');
    eq(regenerated.playManifestJson, playManifestText, 'generator returned play manifest JSON matches checked-in file');
    eq(regenerated.reachabilityJson, reachabilityText, 'generator returned reachability JSON matches checked-in file');
    eq(regenerated.entitiesViewScript, entitiesViewText, 'generator returned entities view script matches checked-in file');
    eqJson(regenerated.playManifest, playManifest, 'generator returned play manifest object matches checked-in manifest');
    eqJson(regenerated.reachability, reachability, 'generator returned reachability object matches checked-in reachability');
    eq(regenerated.compiledBytes.length, EXPECTED.playCompiledBytes, 'regenerated compiled byte length');
    eq(sha256(Buffer.from(regenerated.compiledBytes)), EXPECTED.playCompiledSha256, 'regenerated compiled program hash');
    eq(Buffer.from(regenerated.entitiesViewCompiledBytes).length, playManifest.entitiesView.compiledBytes,
      'regenerated entities view compiled byte length matches manifest');
    ok(regenerated.paths.play.startsWith(tmpRoot) && regenerated.paths.manifest.startsWith(tmpRoot) &&
      regenerated.paths.reachability.startsWith(tmpRoot) && regenerated.paths.entitiesView.startsWith(tmpRoot),
      'play builder writes only inside isolated temp directory');
    eq(regenerated.assets.manifestSha256, EXPECTED.mapManifestSha256, 'regenerated build read frozen map manifest hash');
    eq(regenerated.assets.bsromSha256, EXPECTED.mapBsromSha256, 'regenerated build read frozen map BSROM hash');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  const actualAfter = snapshotDir(ASSETS_DIR);
  eqJson(actualAfter, actualBefore, 'actual bobomb-assets untouched by isolated play build');

  if (failures.length) {
    console.error('FAIL bobomb play');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`PASS bobomb play (${checks} checks)`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
