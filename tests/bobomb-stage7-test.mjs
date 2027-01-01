#!/usr/bin/env node
/* Stage 7 Tier 1/Tier 2 regression test: Bob-omb Battlefield props and entity visuals.
 *
 * Deterministic, headless (no browser, no network):
 * - frozen Stage 0-5 map artifacts + reachability JSON stay byte-identical
 * - v5 play manifest: bases/budget/RAM math, slots 0..29 (30/32) including the
 *   medium-poly Mario player model slots 17/28 and Tier 2 entity runtime slot 29,
 *   props placements, prop textures, prop package tables/geometry, entity
 *   texture/geometry/table manifest summaries
 * - bobomb_play.bsrom: 10 banks, banks 0-3 byte-identical to frozen map banks,
 *   bank 4 prop texture bank, bank 5 BPRP prop package, bank 6 Mario atlas,
 *   bank 7 Mario geometry payload, bank 8 entity textures, bank 9 entity
 *   geometry+tables; hashes all cross-checked
 * - independent loadPropAssets() / loadPlayerModelAssets() calls match BSROM
 *   banks 4/5 and 6/7 plus raw package tables/geometry and player geometry
 * - generated play script + static props/entities view scripts: bank loads,
 *   TEXMESHDEF / COLDEF / MESHDEF descriptors (25 static + 8 runtime entity
 *   slot-29 rebindings), unrolled prop draw groups/counts/coordinates,
 *   medium-poly player mesh draws, entity loop structure, camera/sky/fog,
 *   telemetry/controls preserved
 * - isolated temp build via generateBobombPlay(): exact 7 emitted artifacts beside
 *   untouched legacy 8, byte-identical to checked-in artifacts, deterministic
 * - helper/runtime rejection cases (missing decomp/manifest, bad grate typeKey,
 *   invalid prop draw slot/kind, duplicate mesh slot)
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
  RUNTIME_RESERVE_BYTES,
  PLAYER_PLACEHOLDER_SLOT,
  ELEVATOR_SLOT,
  CANNON_MARKER_SLOT,
  parseBsromText,
  loadBobombAssets,
  generateBobombPlay,
} from '../tools/sm64/profiles/bobomb-stage6.mjs';
import {
  buildGameplayProgram,
  buildPlatformMesh,
  buildMarkerMesh,
} from '../tools/sm64/gameplay-runtime.mjs';
import {
  loadPropAssets,
  PROP_SLOTS,
  deriveGrateHalves,
  WARP_MARKER,
  GRATE_HALF_WIDTH_SM64,
} from '../tools/sm64/actor-props.mjs';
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
  stage7NewFiles: Object.freeze([
    'bobomb_play.bs',
    'bobomb_play.manifest.json',
    'bobomb_reachability.json',
    'bobomb_play.bsrom',
    'bobomb_props_view.bs',
    'bobomb_props_warp_view.bs',
    'bobomb_entities_view.bs',
  ]),
});

const PROP_GROUP_ORDER = ['gate_grate', 'signposts', 'trees', 'warp_nodes'];
const PROP_GROUP_COUNTS = { gate_grate: 3, signposts: 26, trees: 34, warp_nodes: 5 };
const PROP_GROUP_KINDS = { gate_grate: 'mesh', signposts: 'mesh', trees: 'billb', warp_nodes: 'billb' };
const PROP_TEXTURE_SPECS = Object.freeze([
  { asset: 'actors/tree/tree_left_side.rgba16.png', offset: 0, length: 2824, width: 32, height: 64, colorKey: 255, headerByte0: 131 },
  { asset: 'actors/tree/tree_right_side.rgba16.png', offset: 2824, length: 2824, width: 32, height: 64, colorKey: 255, headerByte0: 131 },
  { asset: 'actors/wooden_signpost/wooden_signpost_back.rgba16.png', offset: 5648, length: 1800, width: 32, height: 32, colorKey: null, headerByte0: 3 },
  { asset: 'actors/wooden_signpost/wooden_signpost_front.rgba16.png', offset: 7448, length: 1800, width: 32, height: 32, colorKey: null, headerByte0: 3 },
]);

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
async function throwsAsync(fn, pattern, msg) {
  checks++;
  try {
    await fn();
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
function s16(v) {
  const x = v & 0xffff;
  return x >= 0x8000 ? x - 0x10000 : x;
}
function align256(n) {
  return Math.ceil(n / 256) * 256;
}
function countMatches(source, re) {
  return (source.match(re) || []).length;
}
function padBank(raw, byteLen) {
  const padded = Buffer.alloc(byteLen);
  if (raw) Buffer.from(raw).copy(padded, 0, 0, Math.min(raw.length, byteLen));
  return padded;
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

const DRAW_ASSIGN = /^(rawX|rawY|rawZ|wx|wz|tmp|bslot|sgn|flag|tmp8)\s*=\s*(-?\d+)(?:u16)?\s*$/;
const DRAW_CALL = /^(mesh|billb)\(([^)]*)\)\s*$/;
const DRAW_CONSTS = Object.freeze({ ZERO: 0, SCALE256: 256, BIAS: 32768 });

function resolveScriptValue(token, env) {
  const t = token.trim();
  if (/^-?\d+$/.test(t)) return Number(t);
  if (Object.prototype.hasOwnProperty.call(env, t)) return env[t];
  if (Object.prototype.hasOwnProperty.call(DRAW_CONSTS, t)) return DRAW_CONSTS[t];
  throw new Error('Unresolved draw token: ' + t);
}

// Parse the unrolled draw groups delimited by
// `; --- prop group: NAME (...) ---` markers. Each draw assigns literal
// rawX/rawY/rawZ/bslot/(sgn/flag/tmp8/wx) values and then emits mesh()/billb().
function parsePropGroups(source) {
  const lines = source.split(/\r?\n/);
  const groups = new Map();
  let i = 0;
  while (i < lines.length) {
    const marker = /^;\s*---\s*prop group:\s*([a-z0-9_]+)\b/.exec(lines[i]);
    if (!marker) { i++; continue; }
    const name = marker[1];
    const startLine = i;
    i++;
    const draws = [];
    let env = {};
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === '') break;
      const a = DRAW_ASSIGN.exec(line);
      if (a) {
        env[a[1]] = Number(a[2]);
        i++;
        continue;
      }
      const d = DRAW_CALL.exec(line);
      if (!d) break;
      const kind = d[1];
      const args = d[2].split(',').map((s) => s.trim());
      const expectedArgs = kind === 'mesh' ? 8 : 5;
      if (args.length !== expectedArgs) throw new Error(`Unexpected ${kind} arg count in prop group ${name}: ${args.length}`);
      if (args[0] !== 'bslot' || args[1] !== 'rawX' || args[2] !== 'rawY' || args[3] !== 'rawZ') {
        throw new Error(`Unexpected ${kind} argument order in prop group ${name}: ${d[2]}`);
      }
      const slot = resolveScriptValue(args[0], env);
      const xRaw = s16(resolveScriptValue(args[1], env));
      const yRaw = s16(resolveScriptValue(args[2], env));
      const zRaw = s16(resolveScriptValue(args[3], env));
      const scale = resolveScriptValue(args[args.length - 1], env);
      const draw = { kind, slot, xRaw, yRaw, zRaw };
      if (kind === 'mesh') {
        draw.yaw = resolveScriptValue(args[4], env) & 255;
        draw.pitch = resolveScriptValue(args[5], env) & 255;
        draw.roll = resolveScriptValue(args[6], env) & 255;
      }
      draw.scale = scale;
      draws.push(draw);
      env = {};
      i++;
    }
    if (!groups.has(name)) groups.set(name, { name, marker: lines[startLine], startLine, endLine: i, draws });
  }
  return groups;
}

function minimalProgramOptions() {
  return {
    title: 'stage 7 unit probe runtime',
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
}

async function main() {
  const mapManifestPath = path.join(ASSETS_DIR, 'bobomb_map.manifest.json');
  const mapBsromPath = path.join(ASSETS_DIR, 'bobomb_map.bsrom');
  if (!fs.existsSync(mapManifestPath) || !fs.existsSync(mapBsromPath)) {
    console.log('SKIP bobomb stage7 (frozen Bob-omb map artifacts not present)');
    return;
  }

  const mapAssets = loadBobombAssets(ASSETS_DIR);
  const mapManifest = mapAssets.manifest;
  const mapManifestText = mapAssets.manifestText;
  const mapBsromText = mapAssets.bsromText;

  // ================================================ frozen Stage 0-5 artifacts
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

  const reachabilityPath = path.join(ASSETS_DIR, DEFAULT_REACHABILITY_FILE);
  ok(fs.existsSync(reachabilityPath), 'reachability JSON exists');
  const reachabilityText = fs.existsSync(reachabilityPath) ? fs.readFileSync(reachabilityPath, 'utf8') : '';
  eq(sha256(Buffer.from(reachabilityText, 'utf8')), EXPECTED.reachabilitySha256, 'reachability JSON hash unchanged');
  const reachability = reachabilityText ? JSON.parse(reachabilityText) : {};

  // ================================================= Stage 7 artifacts presence
  const playManifestPath = path.join(ASSETS_DIR, DEFAULT_PLAY_MANIFEST);
  const playScriptPath = path.join(ASSETS_DIR, 'bobomb_play.bs');
  const playBsromPath = path.join(ASSETS_DIR, 'bobomb_play.bsrom');
  const propsViewPath = path.join(ASSETS_DIR, 'bobomb_props_view.bs');
  const propsWarpViewPath = path.join(ASSETS_DIR, 'bobomb_props_warp_view.bs');
  const entitiesViewPath = path.join(ASSETS_DIR, 'bobomb_entities_view.bs');
  for (const [label, filePath] of [
    ['play manifest', playManifestPath],
    ['play script', playScriptPath],
    ['play BSROM', playBsromPath],
    ['props view script', propsViewPath],
    ['props warp view script', propsWarpViewPath],
    ['entities view script', entitiesViewPath],
  ]) {
    ok(fs.existsSync(filePath), `Stage 7 ${label} exists: ${path.basename(filePath)}`);
  }
  if (![playManifestPath, playScriptPath, playBsromPath, propsViewPath, propsWarpViewPath, entitiesViewPath].every((p) => fs.existsSync(p))) {
    console.error('FAIL bobomb stage7');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }

  const playManifestText = fs.readFileSync(playManifestPath, 'utf8');
  const playManifest = JSON.parse(playManifestText);
  const playScript = fs.readFileSync(playScriptPath, 'utf8');
  const bsromText = fs.readFileSync(playBsromPath, 'utf8');
  const propsViewSource = fs.readFileSync(propsViewPath, 'utf8');
  const propsWarpViewSource = fs.readFileSync(propsWarpViewPath, 'utf8');
  const entitiesViewSource = fs.readFileSync(entitiesViewPath, 'utf8');

  // ================================================= manifest schema and basics
  eq(playManifest.schema, 'bssembler-bobomb-play-manifest', 'play manifest schema');
  eq(playManifest.version, 5, 'play manifest version 5');
  eq(playManifest.generator, 'tools/build-bobomb-play.mjs', 'play manifest generator');
  eq(playManifest.source.mapManifest, 'bobomb_map.manifest.json', 'play manifest source map manifest');
  eq(playManifest.source.mapManifestSha256, EXPECTED.mapManifestSha256, 'play manifest source map manifest hash');
  eq(playManifest.source.mapManifestSha256, mapAssets.manifestSha256, 'play manifest source map manifest hash matches file');
  eq(playManifest.source.mapBsromSha256, EXPECTED.mapBsromSha256, 'play manifest source map BSROM hash');
  eq(playManifest.source.mapBsromSha256, mapAssets.bsromSha256, 'play manifest source map BSROM hash matches file');
  eq(playManifest.source.reachability, DEFAULT_REACHABILITY_FILE, 'play manifest source reachability name');
  eq(playManifest.source.reachabilitySha256, EXPECTED.reachabilitySha256, 'play manifest source reachability hash');
  eq(playManifest.source.reachabilitySha256, sha256(Buffer.from(reachabilityText, 'utf8')), 'play manifest reachability hash matches file');
  eq(playManifest.source.frozenStage0To5Preserved, true, 'play manifest preserves frozen Stage 0-5 artifacts');
  ok(playManifest.source.propSource && typeof playManifest.source.propSource === 'object', 'play manifest records prop source metadata');
  eq(playManifest.source.propSource.module, 'tools/sm64/actor-props.mjs', 'play manifest prop source module');
  ok(playManifest.source.playerSource && typeof playManifest.source.playerSource === 'object', 'play manifest records player source metadata');
  eq(playManifest.source.playerSource.module, 'tools/sm64/player-model.mjs', 'play manifest player source module');
  eq(playManifest.source.playerSource.schema, 'bssembler-bobomb-player-model', 'play manifest player source schema');
  eq(playManifest.source.playerSource.version, 1, 'play manifest player source version');
  eq(playManifest.source.playerSource.romSha1, mapManifest.source.rom.sha1, 'play manifest player source ROM SHA-1 matches map source ROM');
  eq(playManifest.source.playerSource.pose.name, 'MARIO_ANIM_A_POSE', 'play manifest player source pose name');
  ok(playManifest.source.entitySource && typeof playManifest.source.entitySource === 'object', 'play manifest records entity source metadata');
  eq(playManifest.source.entitySource.module, 'tools/sm64/entity-props.mjs', 'play manifest entity source module');
  eq(playManifest.source.entitySource.tablesModule, 'tools/sm64/entity-tables.mjs', 'play manifest entity tables module');
  eq(playManifest.source.entitySource.schema, 'bssembler-bobomb-actor-entities', 'play manifest entity source schema');
  eq(playManifest.source.entitySource.version, 1, 'play manifest entity source version');
  eq(playManifest.source.entitySource.romSha1, mapManifest.source.rom.sha1, 'play manifest entity source ROM SHA-1 matches map source ROM');
  ok(Array.isArray(playManifest.source.entitySource.entityAssets) && playManifest.source.entitySource.entityAssets.length === 8,
    'play manifest entity source records eight entity assets');
  eqJson(playManifest.files, {
    play: 'bobomb_play.bs',
    manifest: DEFAULT_PLAY_MANIFEST,
    reachability: DEFAULT_REACHABILITY_FILE,
    bsrom: 'bobomb_play.bsrom',
    propsView: 'bobomb_props_view.bs',
    propsWarpView: 'bobomb_props_warp_view.bs',
    entitiesView: 'bobomb_entities_view.bs',
  }, 'play manifest file table includes Stage 7 BSROM and all three view scripts');
  eq(reachability.validation.allOk, true, 'reachability routes remain valid');

  const compiled = await assembleBscript(playScript);
  eq(playManifest.script.file, 'bobomb_play.bs', 'play manifest script file');
  eq(playManifest.script.sha256, sha256(Buffer.from(playScript, 'utf8')), 'play manifest script hash matches file');
  eq(playManifest.script.scriptBytes, Buffer.byteLength(playScript, 'utf8'), 'play manifest script bytes match file');
  eq(playManifest.script.compiledBytes, compiled.bytes.length, 'play manifest compiled bytes match compiler');
  eq(playManifest.script.compiledSha256, sha256(Buffer.from(compiled.bytes)), 'play manifest compiled hash matches compiler');
  eq(playManifest.script.runtime, 'tools/sm64/gameplay-runtime.mjs', 'play manifest runtime module');
  eq(playManifest.script.fixedStepHz, 30, 'play manifest fixed step 30 Hz');
  eq(compiled.bits.replace(/\n/g, '').length, compiled.bytes.length * 8, 'compiled bit count matches byte count');

  // ================================================= bases and RAM budget
  const bases = playManifest.bases;
  const budget = playManifest.budget;
  eqJson(Object.keys(bases).sort(), ['collisionBase', 'entityDataBase', 'entityStateBase', 'meshDataBase', 'payloadBase', 'playerGeomBase', 'propBase', 'spawnBase'], 'play manifest base fields');
  eqJson(bases, {
    payloadBase: 7168,
    collisionBase: 36352,
    spawnBase: 49152,
    propBase: 50688,
    playerGeomBase: 51712,
    entityDataBase: 58880,
    entityStateBase: 60594,
    meshDataBase: 6450,
  }, 'play manifest base values');
  for (const name of ['payloadBase', 'collisionBase', 'spawnBase', 'propBase', 'playerGeomBase', 'entityDataBase']) {
    eq(bases[name] % 256, 0, `base ${name} is 256-aligned`);
  }
  ok(bases.payloadBase < bases.collisionBase && bases.collisionBase < bases.spawnBase &&
    bases.spawnBase < bases.propBase && bases.propBase < bases.playerGeomBase &&
    bases.playerGeomBase < bases.entityDataBase && bases.entityDataBase < bases.entityStateBase,
    'bases ordered payloadBase < collisionBase < spawnBase < propBase < playerGeomBase < entityDataBase < entityStateBase');
  ok(bases.meshDataBase < bases.payloadBase, 'embedded mesh table base sits below payloadBase');
  eq(PLAYER_TEXTURE_BANK, 6, 'player texture bank id');
  eq(PLAYER_GEOMETRY_BANK, 7, 'player geometry bank id');
  eq(PLAYER_FLAT_SLOT, 17, 'player flat mesh slot id');
  eq(PLAYER_ATLAS_SLOT, 28, 'player atlas mesh slot id');
  eq(PLAYER_ATLAS_WIDTH, 128, 'player atlas width');
  eq(PLAYER_ATLAS_HEIGHT, 64, 'player atlas height');

  eq(budget.limitBytes, 65536, 'budget 64 KB limit');
  eq(budget.runtimeReserveBytes, RUNTIME_RESERVE_BYTES, 'budget runtime reserve equals profile constant');
  eq(budget.programBytes, compiled.bytes.length, 'budget programBytes matches compiled program');
  eq(budget.programBytes, 6732, 'budget programBytes value');
  eq(budget.payloadBase, bases.payloadBase, 'budget payloadBase matches bases');
  eq(budget.collisionBase, bases.collisionBase, 'budget collisionBase matches bases');
  eq(budget.spawnBase, bases.spawnBase, 'budget spawnBase matches bases');
  eq(budget.propBase, bases.propBase, 'budget propBase matches bases');
  eq(budget.propBytes, 904, 'budget propBytes value');
  eq(budget.propTextureBytes, 9248, 'budget propTextureBytes value');
  eq(budget.playerGeomBase, bases.playerGeomBase, 'budget playerGeomBase matches bases');
  eq(budget.entityDataBase, bases.entityDataBase, 'budget entityDataBase matches bases');
  eq(budget.entityStateBase, bases.entityStateBase, 'budget entityStateBase matches bases');
  eq(budget.meshDataBase, bases.meshDataBase, 'budget meshDataBase matches bases');
  eq(budget.payloadBytes, mapManifest.payload.bytes, 'budget payloadBytes matches frozen map payload');
  eq(budget.collisionBytes, mapManifest.collision.package.bytes, 'budget collisionBytes matches frozen collision package');
  eq(budget.spawnBytes, mapManifest.spawnTable.package.bytes, 'budget spawnBytes matches frozen spawn package');
  eq(budget.playerGeomBytes, 7122, 'budget playerGeomBytes value');
  eq(budget.playerTextureBytes, 8968, 'budget playerTextureBytes value');
  eq(budget.entityDataBytes, 1714, 'budget entityDataBytes value');
  eq(budget.entityTextureBytes, 21568, 'budget entityTextureBytes value');
  eq(budget.entityStateBytes, 107, 'budget entityStateBytes value');
  eq(bases.collisionBase, align256(bases.payloadBase + budget.payloadBytes), 'collisionBase aligned after payload');
  eq(bases.spawnBase, align256(bases.collisionBase + budget.collisionBytes), 'spawnBase aligned after collision');
  eq(bases.propBase, align256(bases.spawnBase + budget.spawnBytes), 'propBase = align256(spawnBase + spawnBytes)');
  eq(bases.playerGeomBase, align256(bases.propBase + budget.propBytes), 'playerGeomBase = align256(propBase + propBytes)');
  eq(bases.entityDataBase, align256(bases.playerGeomBase + budget.playerGeomBytes), 'entityDataBase = align256(playerGeomBase + playerGeomBytes)');
  eq(bases.entityStateBase, bases.entityDataBase + budget.entityDataBytes, 'entityStateBase = entityDataBase + entityDataBytes');
  eq(budget.requiredBytes, bases.entityStateBase + budget.runtimeReserveBytes,
    'required RAM is entity data end + reserve');
  eq(budget.requiredBytes, 64690, 'required RAM bytes value');
  eq(budget.headroomBytes, 65536 - budget.requiredBytes, 'headroom = 65536 - required');
  eq(budget.headroomBytes, 846, 'headroom bytes value');
  eq(budget.ok, true, 'RAM budget ok');
  ok(budget.requiredBytes <= 65536, 'required RAM fits 64 KB');
  ok(budget.playerGeomBase + budget.playerGeomBytes <= 65536, 'player geometry fits 64 KB');
  ok(budget.entityDataBase + budget.entityDataBytes <= 65536, 'entity data bank fits 64 KB');
  ok(budget.entityStateBase + budget.entityStateBytes <= budget.requiredBytes, 'entity state fits before runtime reserve');
  ok(budget.programBytes <= bases.payloadBase - 256, 'compiled program leaves 256-byte gap below payloadBase');
  ok(bases.meshDataBase + budget.meshBytes === budget.programBytes, 'embedded mesh blob ends at compiled program end');

  // ================================================= BSROM banks 0-9
  eq(playManifest.bsrom.file, 'bobomb_play.bsrom', 'BSROM manifest file');
  eq(playManifest.bsrom.format, 'BSROM 1', 'BSROM manifest format');
  eq(playManifest.bsrom.bytes, Buffer.byteLength(bsromText, 'utf8'), 'BSROM manifest bytes match file');
  eq(playManifest.bsrom.sha256, sha256(Buffer.from(bsromText, 'utf8')), 'BSROM manifest hash matches file');
  eq(playManifest.bsrom.banks, 10, 'BSROM manifest bank count');
  eq(playManifest.bsrom.propTextureBank, 4, 'BSROM prop texture bank id');
  eq(playManifest.bsrom.propPackageBank, 5, 'BSROM prop package bank id');
  eq(playManifest.bsrom.playerTextureBank, 6, 'BSROM player texture bank id');
  eq(playManifest.bsrom.playerGeometryBank, 7, 'BSROM player geometry bank id');
  eq(playManifest.bsrom.entityTextureBank, 8, 'BSROM entity texture bank id');
  eq(playManifest.bsrom.entityGeometryBank, 9, 'BSROM entity geometry bank id');
  eqJson(playManifest.bsrom.frozenBanksPreserved, [0, 1, 2, 3], 'BSROM frozen bank list');

  const playBanks = parseBsromText(bsromText);
  eq(playBanks.size, 10, 'parsed play BSROM bank count');
  eqJson([...playBanks.keys()].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'parsed play BSROM bank ids');

  const frozenBankSpecs = [
    [0, 31624, EXPECTED.bank0Sha256],
    [1, 29040, EXPECTED.bank1Sha256],
    [2, 12796, EXPECTED.bank2Sha256],
    [3, 1372, EXPECTED.bank3Sha256],
  ];
  for (const [bank, byteLen, expectedHash] of frozenBankSpecs) {
    eq(playManifest.bsrom.bankBytes[bank], byteLen, `BSROM manifest bank ${bank} bytes`);
    eq(playManifest.bsrom.bankHashes[bank], expectedHash, `BSROM manifest bank ${bank} hash`);
    const raw = playBanks.get(bank);
    ok(raw && raw.length <= byteLen, `play BSROM bank ${bank} stored bytes <= declared`);
    const padded = padBank(raw, byteLen);
    const frozenRaw = mapAssets.banks.get(bank);
    const frozenPadded = padBank(frozenRaw, byteLen);
    ok(padded.equals(frozenPadded), `play BSROM bank ${bank} padded bytes identical to frozen map bank`);
    eq(sha256(padded), expectedHash, `play BSROM bank ${bank} padded hash`);
  }

  const propTextures = playManifest.propTextures || {};
  const propPackage = playManifest.propPackage || {};
  const bank4Len = playManifest.bsrom.bankBytes[4];
  const bank5Len = playManifest.bsrom.bankBytes[5];
  eq(bank4Len, 9248, 'BSROM bank 4 prop texture byte length');
  eq(propTextures.bank, 4, 'propTextures bank id');
  eq(propTextures.bytes, bank4Len, 'propTextures bytes matches bank 4');
  eq(propTextures.count, 4, 'propTextures block count');
  eq(budget.propTextureBytes, bank4Len, 'budget propTextureBytes matches bank 4');
  eq(bank5Len, propPackage.bytes, 'BSROM bank 5 bytes matches propPackage.bytes');
  eq(budget.propBytes, bank5Len, 'budget propBytes matches bank 5');

  const bank4 = padBank(playBanks.get(4), bank4Len);
  const bank5 = padBank(playBanks.get(5), bank5Len);
  const bank6Len = playManifest.bsrom.bankBytes[6];
  const bank7Len = playManifest.bsrom.bankBytes[7];
  eq(bank6Len, 8968, 'BSROM bank 6 player texture byte length');
  eq(bank7Len, 7122, 'BSROM bank 7 player geometry byte length');
  eq(budget.playerTextureBytes, bank6Len, 'budget playerTextureBytes matches bank 6');
  eq(budget.playerGeomBytes, bank7Len, 'budget playerGeomBytes matches bank 7');
  const bank6 = padBank(playBanks.get(6), bank6Len);
  const bank7 = padBank(playBanks.get(7), bank7Len);
  eq(sha256(bank4), playManifest.bsrom.bankHashes[4], 'BSROM bank 4 hash matches manifest');
  eq(sha256(bank5), playManifest.bsrom.bankHashes[5], 'BSROM bank 5 hash matches manifest');
  eq(sha256(bank6), playManifest.bsrom.bankHashes[6], 'BSROM bank 6 hash matches manifest');
  eq(sha256(bank7), playManifest.bsrom.bankHashes[7], 'BSROM bank 7 hash matches manifest');
  eq(sha256(bank6), '2ccd7bfbab226348021bd254b0291ea75324db55d0a702dde2306f75bb0a57c1', 'BSROM bank 6 Mario atlas SHA-256');
  eq(sha256(bank7), '5db4bef5fb7b04b894683e92c19b7cd76d7446564a13281596af50862e709a7b', 'BSROM bank 7 Mario geometry SHA-256');
  eq(propPackage.sha256, sha256(bank5), 'propPackage sha256 matches bank 5 bytes');
  ok(playBanks.get(4) && playBanks.get(4).length <= bank4Len, 'BSROM bank 4 stored length bounded');
  ok(playBanks.get(5) && playBanks.get(5).length <= bank5Len, 'BSROM bank 5 stored length bounded');
  ok(playBanks.get(6) && playBanks.get(6).length <= bank6Len, 'BSROM bank 6 stored length bounded');
  ok(playBanks.get(7) && playBanks.get(7).length <= bank7Len, 'BSROM bank 7 stored length bounded');
  eq(bank6[0], 131, 'BSROM bank 6 atlas header byte 0');
  eq(bank6.length, 8968, 'BSROM bank 6 atlas stored byte length');
  eq(bank7.length, 7122, 'BSROM bank 7 geometry stored byte length');

  const entityTextures = playManifest.entityTextures || {};
  const entityGeometry = playManifest.entityGeometry || {};
  const entityTables = playManifest.entityTables || {};
  const bank8Len = playManifest.bsrom.bankBytes[8];
  const bank9Len = playManifest.bsrom.bankBytes[9];
  eq(bank8Len, 21568, 'BSROM bank 8 entity texture byte length');
  eq(bank9Len, 1714, 'BSROM bank 9 entity geometry+table byte length');
  eq(budget.entityTextureBytes, bank8Len, 'budget entityTextureBytes matches bank 8');
  eq(budget.entityDataBytes, bank9Len, 'budget entityDataBytes matches bank 9');
  const bank8 = padBank(playBanks.get(8), bank8Len);
  const bank9 = padBank(playBanks.get(9), bank9Len);
  eq(sha256(bank8), playManifest.bsrom.bankHashes[8], 'BSROM bank 8 hash matches manifest');
  eq(sha256(bank9), playManifest.bsrom.bankHashes[9], 'BSROM bank 9 hash matches manifest');
  eq(sha256(bank8), 'e7c73aa8df9153b60c199ec8a98d2a8d7549749dcc49004f98c690aeb53a7c20', 'BSROM bank 8 entity texture SHA-256');
  eq(sha256(bank9), 'badde6c73f0b0b120586fe2aec101914cde1977afcc3949e22ef6f795e9b6c66', 'BSROM bank 9 entity package SHA-256');
  ok(playBanks.get(8) && playBanks.get(8).length <= bank8Len, 'BSROM bank 8 stored length bounded');
  ok(playBanks.get(9) && playBanks.get(9).length <= bank9Len, 'BSROM bank 9 stored length bounded');
  eq(entityTextures.bank, 8, 'entityTextures bank id');
  eq(entityTextures.bytes, bank8Len, 'entityTextures bytes matches bank 8');
  eq(entityTextures.count, 8, 'entityTextures block count');
  eq(entityTextures.blocks.length, 8, 'entityTextures block row count');
  eq(entityGeometry.bank, 9, 'entityGeometry bank id');
  eq(entityGeometry.bytes, 858, 'entityGeometry geometry bytes');
  eq(entityGeometry.tableOffset, 858, 'entityGeometry table offset');
  eq(entityGeometry.tableBytes, 856, 'entityGeometry table bytes');
  eq(entityGeometry.packageBytes, bank9Len, 'entityGeometry package bytes matches bank 9');
  eq(entityGeometry.packageSha256, sha256(bank9), 'entityGeometry package hash matches bank 9');
  eq(entityTables.recordBytes, 8, 'entityTables record bytes');
  eq(entityTables.stateBase, bases.entityStateBase, 'entityTables state base matches bases');
  eq(entityTables.stateBytes, 107, 'entityTables state bytes');
  eq(entityTables.bytes, 856, 'entityTables table bytes');
  eq(entityGeometry.bytes + entityGeometry.tableBytes, bank9Len, 'entity geometry + table bytes cover bank 9');

  // Texture blocks in bank 4.
  eq(propTextures.blocks.length, 4, 'propTextures block row count');
  for (let i = 0; i < PROP_TEXTURE_SPECS.length; i++) {
    const spec = PROP_TEXTURE_SPECS[i];
    const block = propTextures.blocks[i];
    if (!block) { ok(false, `prop texture block ${i} present`); continue; }
    eq(block.asset, spec.asset, `prop texture block ${i} asset`);
    eq(block.format, 'RGBA16', `prop texture block ${i} format`);
    eq(block.offset, spec.offset, `prop texture block ${i} offset`);
    eq(block.length, spec.length, `prop texture block ${i} length`);
    eq(block.width, spec.width, `prop texture block ${i} width`);
    eq(block.height, spec.height, `prop texture block ${i} height`);
    eq(block.colorKey, spec.colorKey, `prop texture block ${i} color key`);
    eq(block.headerByte0, spec.headerByte0, `prop texture block ${i} header byte 0`);
    eq(bank4[block.offset], block.headerByte0, `prop texture block ${i} header byte matches bank 4`);
    ok(typeof block.symbol === 'string' && block.symbol.length > 0, `prop texture block ${i} has symbol`);
    ok(Array.isArray(block.symbols) && block.symbols.includes(block.symbol), `prop texture block ${i} symbols includes primary symbol`);
    ok(typeof block.rgbaSha256 === 'string' && /^[0-9a-f]{64}$/.test(block.rgbaSha256), `prop texture block ${i} rgbaSha256 recorded`);
    ok(block.stats && block.stats.width === spec.width && block.stats.height === spec.height && block.stats.colorKey === spec.colorKey,
      `prop texture block ${i} stats match dimensions/key`);
    const slice = bank4.subarray(block.offset, block.offset + block.length);
    eq(slice.length, block.length, `prop texture block ${i} lies inside bank 4`);
    eq(sha256(slice), block.blockSha256, `prop texture block ${i} block hash matches bank 4 slice`);
    if (i < PROP_TEXTURE_SPECS.length - 1) {
      eq(block.offset + block.length, propTextures.blocks[i + 1].offset, `prop texture block ${i} is contiguous`);
    }
  }
  eq(propTextures.blocks[3].offset + propTextures.blocks[3].length, bank4Len, 'prop texture blocks cover bank 4 exactly');

  // ================================================= independent prop asset loader
  const propAssets = await loadPropAssets({ mapManifest });
  ok(!!propAssets && typeof propAssets === 'object', 'loadPropAssets returns prop asset object');
  eq(propAssets.schema, 'bssembler-bobomb-actor-props', 'loadPropAssets schema');
  eq(propAssets.version, 1, 'loadPropAssets version');
  const loaderTextureBank = Buffer.from(propAssets.textureBank);
  const loaderPackageBank = Buffer.from(propAssets.packageBank);
  ok(loaderTextureBank.equals(bank4), 'loadPropAssets textureBank bytes equal BSROM bank 4');
  ok(loaderPackageBank.equals(bank5), 'loadPropAssets packageBank bytes equal BSROM bank 5');
  eq(sha256(loaderTextureBank), playManifest.bsrom.bankHashes[4], 'loadPropAssets textureBank hash matches manifest');
  eq(sha256(loaderPackageBank), propPackage.sha256, 'loadPropAssets packageBank hash matches manifest');
  eqJson(propAssets.textureManifest, propTextures.blocks, 'loadPropAssets textureManifest matches play manifest blocks');
  eqJson(propAssets.packageLayout.geometry, propPackage.geometry, 'loadPropAssets geometry layout matches play manifest');
  eqJson(propAssets.packageLayout.tables, propPackage.tables, 'loadPropAssets table layout matches play manifest');
  ok(Buffer.from(propAssets.geometryPayload).equals(bank5.subarray(propPackage.geometry.offset, propPackage.geometry.endOffset)),
    'loadPropAssets geometryPayload equals package geometry slice');

  // ================================================= independent player model loader
  const playerAssets = await loadPlayerModelAssets();
  ok(!!playerAssets && typeof playerAssets === 'object', 'loadPlayerModelAssets returns player asset object');
  eq(playerAssets.schema, 'bssembler-bobomb-player-model', 'loadPlayerModelAssets schema');
  eq(playerAssets.version, 1, 'loadPlayerModelAssets version');
  eq(playerAssets.sources.romSha1, mapManifest.source.rom.sha1, 'loadPlayerModelAssets ROM SHA-1 matches map source ROM');
  eq(playerAssets.sources.pose.name, 'MARIO_ANIM_A_POSE', 'loadPlayerModelAssets pose name');
  eq(playerAssets.slots.flat.runtimeSlot, PLAYER_FLAT_SLOT, 'loadPlayerModelAssets flat runtime slot');
  eq(playerAssets.slots.atlas.runtimeSlot, PLAYER_ATLAS_SLOT, 'loadPlayerModelAssets atlas runtime slot');
  const playerLoaderTextureBank = Buffer.from(playerAssets.textureBank);
  const playerLoaderGeometryBank = Buffer.from(playerAssets.geometryPayload);
  ok(playerLoaderTextureBank.equals(bank6), 'loadPlayerModelAssets textureBank bytes equal BSROM bank 6');
  ok(playerLoaderGeometryBank.equals(bank7), 'loadPlayerModelAssets geometryPayload bytes equal BSROM bank 7');
  eq(sha256(playerLoaderTextureBank), playManifest.bsrom.bankHashes[6], 'loadPlayerModelAssets textureBank hash matches manifest');
  eq(sha256(playerLoaderGeometryBank), playManifest.bsrom.bankHashes[7], 'loadPlayerModelAssets geometryPayload hash matches manifest');
  eqJson(playerAssets.atlas.tiles, playManifest.player.atlasTiles, 'loadPlayerModelAssets atlas tiles match play manifest');
  eq(playerAssets.atlas.width, 128, 'loadPlayerModelAssets atlas width');
  eq(playerAssets.atlas.height, 64, 'loadPlayerModelAssets atlas height');
  eq(playerAssets.atlas.headerByte0, 131, 'loadPlayerModelAssets atlas header byte 0');
  eq(playerAssets.atlas.colorKey, 255, 'loadPlayerModelAssets atlas color key');
  eqJson(playerAssets.geometryLayout.flat, playManifest.player.flat.addresses, 'loadPlayerModelAssets flat geometry layout matches play manifest');
  eqJson(playerAssets.geometryLayout.atlas, playManifest.player.atlas.addresses, 'loadPlayerModelAssets atlas geometry layout matches play manifest');
  eqJson(playerAssets.boundsRaw, playManifest.player.boundsRaw, 'loadPlayerModelAssets bounds match play manifest');
  eqJson(playerAssets.counts, playManifest.player.counts, 'loadPlayerModelAssets triangle counts match play manifest');
  eq(playerAssets.geometrySha256, playManifest.player.geometrySha256, 'loadPlayerModelAssets geometry hash matches play manifest');
  eq(playerAssets.textureSha256, playManifest.player.textureSha256, 'loadPlayerModelAssets texture hash matches play manifest');

  // ================================================= raw BPRP package decode
  eqJson(Object.keys(propPackage).sort(),
    ['bank', 'bytes', 'geometry', 'headerBytes', 'magic', 'sha256', 'slots', 'tables', 'version'],
    'propPackage manifest fields');
  const pkg = bank5;
  eq(pkg.toString('ascii', 0, 4), 'BPRP', 'prop package raw magic');
  eq(propPackage.magic, 'BPRP', 'propPackage manifest magic');
  eq(pkg.readUInt16LE(4), 1, 'prop package raw version');
  eq(propPackage.version, 1, 'propPackage manifest version');
  eq(pkg.readUInt16LE(6), 0, 'prop package header reserved field zero');
  eq(propPackage.headerBytes, 8, 'propPackage headerBytes');
  eq(propPackage.geometry.offset, 8, 'prop geometry offset 8');
  eq(propPackage.geometry.endOffset, propPackage.geometry.offset + propPackage.geometry.bytes, 'prop geometry endOffset');
  const geomSlice = pkg.subarray(propPackage.geometry.offset, propPackage.geometry.endOffset);
  eq(sha256(geomSlice), propPackage.geometry.sha256, 'prop geometry slice hash');
  eq(propPackage.geometry.bytes, 636, 'prop geometry payload byte count');

  const tableSpecs = [
    ['bubbleTrees', 6, 17],
    ['signposts', 8, 13],
    ['warps', 6, 5],
    ['chainChompGate', 8, 1],
    ['grateHalves', 8, 2],
  ];
  let tableCursor = propPackage.geometry.endOffset;
  for (const [name, recordBytes, count] of tableSpecs) {
    const t = propPackage.tables[name];
    ok(!!t, `propPackage table ${name} exists`);
    if (!t) continue;
    eq(t.recordBytes, recordBytes, `propPackage table ${name} recordBytes`);
    eq(t.count, count, `propPackage table ${name} count`);
    eq(t.bytes, recordBytes * count, `propPackage table ${name} bytes = recordBytes*count`);
    ok(t.offset >= tableCursor, `propPackage table ${name} offset after previous table`);
    eq(t.endOffset, t.offset + t.bytes, `propPackage table ${name} endOffset`);
    const slice = pkg.subarray(t.offset, t.endOffset);
    eq(slice.length, t.bytes, `propPackage table ${name} lies inside bank`);
    eq(sha256(slice), t.sha256, `propPackage table ${name} hash matches bank slice`);
    tableCursor = t.endOffset;
  }
  eq(propPackage.tables.grateHalves.endOffset, propPackage.bytes, 'last prop package table ends at package bytes');
  eq(pkg.length, propPackage.bytes, 'prop package buffer length matches manifest');

  const decodeXyz = (offset, t) => ({
    xRaw: pkg.readInt16LE(t.offset + offset),
    yRaw: pkg.readInt16LE(t.offset + offset + 2),
    zRaw: pkg.readInt16LE(t.offset + offset + 4),
  });
  const frozenTrees = mapManifest.placements
    .filter((p) => p.typeKey === 'BUBBLE_TREE').sort((a, b) => a.index - b.index);
  const frozenSigns = mapManifest.placements
    .filter((p) => p.typeKey === 'SIGNPOST').sort((a, b) => a.index - b.index);
  const frozenWarps = mapManifest.placements
    .filter((p) => p.typeKey === 'WARP_NODE').sort((a, b) => a.index - b.index);
  const frozenGate = mapManifest.placements.find((p) => p.typeKey === 'CHAIN_CHOMP_GATE');
  const frozenGrate = mapManifest.placements.find((p) => p.typeKey === 'GRATE');

  eq(frozenTrees.length, 17, 'frozen BUBBLE_TREE placement count');
  eq(frozenSigns.length, 13, 'frozen SIGNPOST placement count');
  eq(frozenWarps.length, 5, 'frozen WARP_NODE placement count');
  ok(!!frozenGate, 'frozen CHAIN_CHOMP_GATE placement present');
  ok(!!frozenGrate, 'frozen GRATE placement present');

  const expectedTreePlacements = frozenTrees.map((p) => ({
    placementIndex: p.index, xRaw: p.positionRawQ88[0], yRaw: p.positionRawQ88[1], zRaw: p.positionRawQ88[2],
  }));
  const expectedSignPlacements = frozenSigns.map((p) => ({
    placementIndex: p.index, xRaw: p.positionRawQ88[0], yRaw: p.positionRawQ88[1], zRaw: p.positionRawQ88[2], yawByte: p.yawByte,
  }));
  const warpDefs = new Map((mapManifest.spawnTable?.warps || []).map((w) => [w.id, w]));
  const expectedWarpPlacements = frozenWarps.map((p) => ({
    placementIndex: p.index,
    param: p.param,
    nodeName: (warpDefs.get(p.param) && (warpDefs.get(p.param).idName ?? warpDefs.get(p.param).name)) ?? null,
    xRaw: p.positionRawQ88[0], yRaw: p.positionRawQ88[1], zRaw: p.positionRawQ88[2], yawByte: p.yawByte,
  }));

  // Raw bubbleTrees records.
  const tTrees = propPackage.tables.bubbleTrees;
  for (let i = 0; i < expectedTreePlacements.length; i++) {
    const rec = decodeXyz(i * tTrees.recordBytes, tTrees);
    eqJson(rec, {
      xRaw: expectedTreePlacements[i].xRaw, yRaw: expectedTreePlacements[i].yRaw, zRaw: expectedTreePlacements[i].zRaw,
    }, `prop package bubbleTrees record ${i} matches frozen placement`);
  }

  // Raw signposts records (8 bytes: x,y,z i16, yaw u8, reserved 0).
  const tSigns = propPackage.tables.signposts;
  for (let i = 0; i < expectedSignPlacements.length; i++) {
    const base = tSigns.offset + i * tSigns.recordBytes;
    const xyz = decodeXyz(i * tSigns.recordBytes, tSigns);
    const rec = { placementIndex: expectedSignPlacements[i].placementIndex, ...xyz, yawByte: pkg.readUInt8(base + 6) };
    eqJson(rec, expectedSignPlacements[i], `prop package signposts record ${i} matches frozen placement`);
    eq(pkg.readUInt8(base + 7), 0, `prop package signposts record ${i} reserved byte zero`);
  }

  // Raw warps records (6 bytes: x,y,z i16).
  const tWarps = propPackage.tables.warps;
  for (let i = 0; i < expectedWarpPlacements.length; i++) {
    const rec = decodeXyz(i * tWarps.recordBytes, tWarps);
    eqJson(rec, {
      xRaw: expectedWarpPlacements[i].xRaw, yRaw: expectedWarpPlacements[i].yRaw, zRaw: expectedWarpPlacements[i].zRaw,
    }, `prop package warps record ${i} matches frozen placement`);
  }

  // Raw chainChompGate record (8 bytes).
  const tGate = propPackage.tables.chainChompGate;
  {
    const base = tGate.offset;
    const rec = {
      xRaw: pkg.readInt16LE(base), yRaw: pkg.readInt16LE(base + 2), zRaw: pkg.readInt16LE(base + 4),
      yawByte: pkg.readUInt8(base + 6),
    };
    eqJson(rec, {
      xRaw: -728, yRaw: 384, zRaw: 223, yawByte: 24,
    }, 'prop package chainChompGate record matches expected placement');
    eqJson(rec, {
      xRaw: frozenGate.positionRawQ88[0], yRaw: frozenGate.positionRawQ88[1], zRaw: frozenGate.positionRawQ88[2], yawByte: frozenGate.yawByte,
    }, 'prop package chainChompGate record matches frozen placement');
    eq(pkg.readUInt8(base + 7), 0, 'prop package chainChompGate reserved byte zero');
  }

  // Raw grateHalves records + deriveGrateHalves agreement.
  const derivedHalves = deriveGrateHalves(frozenGrate);
  const expectedHalves = [
    { xRaw: 880, yRaw: 0, zRaw: -1602, yawByte: 110 },
    { xRaw: 1170, yRaw: 0, zRaw: -1467, yawByte: 238 },
  ];
  eq(derivedHalves.length, 2, 'deriveGrateHalves returns two halves');
  eqJson(derivedHalves.map((h) => ({ xRaw: h.xRaw, yRaw: h.yRaw, zRaw: h.zRaw, yawByte: h.yawByte })),
    expectedHalves, 'deriveGrateHalves matches expected halves');
  const tGrate = propPackage.tables.grateHalves;
  for (let i = 0; i < 2; i++) {
    const base = tGrate.offset + i * tGrate.recordBytes;
    const rec = {
      xRaw: pkg.readInt16LE(base), yRaw: pkg.readInt16LE(base + 2), zRaw: pkg.readInt16LE(base + 4),
      yawByte: pkg.readUInt8(base + 6),
    };
    eqJson(rec, expectedHalves[i], `prop package grateHalves record ${i} matches expected half`);
    eq(pkg.readUInt8(base + 7), 0, `prop package grateHalves record ${i} reserved byte zero`);
  }

  // Prop geometry slot layout/counts in the raw geometry payload.
  eqJson(Object.keys(propPackage.slots).sort(), ['signBack', 'signFront', 'treeLeft', 'treeRight'], 'propPackage slot keys');
  const slotOrder = [
    ['treeLeft', 23], ['treeRight', 24], ['signBack', 25], ['signFront', 26],
  ];
  let geomCursor = 0;
  let treeVertexTotal = 0, treeTriangleTotal = 0;
  let signVertexTotal = 0, signTriangleTotal = 0;
  for (const [key, runtimeSlot] of slotOrder) {
    const s = propPackage.slots[key];
    ok(!!s, `propPackage slot ${key} exists`);
    if (!s) continue;
    eq(s.runtimeSlot, runtimeSlot, `propPackage slot ${key} runtime slot`);
    ok(Number.isInteger(s.vertexCount) && s.vertexCount > 0, `propPackage slot ${key} vertexCount positive`);
    ok(Number.isInteger(s.triangleCount) && s.triangleCount > 0, `propPackage slot ${key} triangleCount positive`);
    const expectedV = geomCursor;
    const expectedT = expectedV + s.vertexCount * 6;
    const expectedTAligned = expectedT + (expectedT % 2);
    const expectedU = expectedTAligned + s.triangleCount * 9;
    const expectedUAligned = expectedU + (expectedU % 2);
    const expectedEnd = expectedUAligned + s.triangleCount * 12;
    eq(s.geometryOffsets.vertexOffset, expectedV, `propPackage slot ${key} vertex offset`);
    eq(s.geometryOffsets.triangleOffset, expectedTAligned, `propPackage slot ${key} triangle offset`);
    eq(s.geometryOffsets.uvOffset, expectedUAligned, `propPackage slot ${key} uv offset`);
    ok(expectedEnd <= propPackage.geometry.bytes, `propPackage slot ${key} tables lie inside geometry payload`);
    ok(pkg.subarray(propPackage.geometry.offset + expectedV, propPackage.geometry.offset + expectedEnd).length === expectedEnd - expectedV,
      `propPackage slot ${key} geometry slice readable from package`);
    geomCursor = expectedEnd;
    if (key.startsWith('tree')) {
      treeVertexTotal += s.vertexCount;
      treeTriangleTotal += s.triangleCount;
    } else {
      signVertexTotal += s.vertexCount;
      signTriangleTotal += s.triangleCount;
    }
  }
  eq(geomCursor, propPackage.geometry.bytes, 'propPackage slot geometry ends exactly at geometry payload end');
  eq(treeVertexTotal, 6, 'tree geometry total vertex count');
  eq(treeTriangleTotal, 2, 'tree geometry total triangle count');
  eq(signVertexTotal, 19, 'sign geometry total vertex count');
  eq(signTriangleTotal, 21, 'sign geometry total triangle count');

  // ================================================= props manifest block
  const props = playManifest.props;
  eqJson(props.excluded, [], 'play manifest excluded props empty');
  eqJson(props.deferred, [
    'signpost_dialogs', 'tree_pole_collision', 'warp_teleport', 'grate_opening',
    'chain_chomp_gate_break', 'seesaw_tilt', 'particles',
  ], 'play manifest deferred behaviors');
  eq(props.bubble_trees.selected, true, 'bubble_trees selected');
  eq(props.bubble_trees.count, 17, 'bubble_trees placement count');
  eq(props.bubble_trees.typeKey, 'BUBBLE_TREE', 'bubble_trees typeKey');
  eqJson(props.bubble_trees.runtimeSlots, [23, 24], 'bubble_trees runtime slots');
  eq(props.bubble_trees.model, 'bubbly_tree_geo', 'bubble_trees model');
  eq(props.bubble_trees.billboard, true, 'bubble_trees billboard flag');
  eq(props.bubble_trees.sourceTriangles, 2, 'bubble_trees source triangles');
  eq(props.bubble_trees.triangleCount, 2, 'bubble_trees triangle count');
  eq(props.bubble_trees.vertexCount, 6, 'bubble_trees vertex count');
  eqJson(props.bubble_trees.placements, expectedTreePlacements, 'bubble_trees placements match frozen manifest');

  eq(props.signposts.selected, true, 'signposts selected');
  eq(props.signposts.count, 13, 'signposts placement count');
  eq(props.signposts.typeKey, 'SIGNPOST', 'signposts typeKey');
  eqJson(props.signposts.runtimeSlots, [25, 26], 'signposts runtime slots');
  eq(props.signposts.model, 'wooden_signpost_geo', 'signposts model');
  eq(props.signposts.billboard, false, 'signposts billboard flag');
  eq(props.signposts.geoScaleSource, 16384, 'signposts geoScaleSource');
  eq(props.signposts.geoScaleFactor, 0.25, 'signposts geoScaleFactor');
  eq(props.signposts.scale16, 64, 'signposts scale16');
  eq(props.signposts.sourceTriangles, 21, 'signposts source triangles');
  eq(props.signposts.triangleCount, 21, 'signposts triangle count');
  eq(props.signposts.vertexCount, 19, 'signposts vertex count');
  eqJson(props.signposts.placements, expectedSignPlacements, 'signposts placements match frozen manifest');

  eq(props.warp_nodes.selected, true, 'warp_nodes selected');
  eq(props.warp_nodes.count, 5, 'warp_nodes placement count');
  eq(props.warp_nodes.typeKey, 'WARP_NODE', 'warp_nodes typeKey');
  eq(props.warp_nodes.runtimeSlot, 27, 'warp_nodes runtime slot');
  eq(props.warp_nodes.visualOnly, true, 'warp_nodes visualOnly');
  eq(props.warp_nodes.behaviorDeferred, true, 'warp_nodes behaviorDeferred');
  eqJson(props.warp_nodes.marker, {
    meshSlot: 27, color: [0, 220, 255], widthRaw: 32, heightRaw: 48, shape: 'billboard-quad',
  }, 'warp_nodes marker contract');
  eqJson(props.warp_nodes.placements, expectedWarpPlacements, 'warp_nodes placements match frozen manifest');

  eq(props.chain_chomp_gate.selected, true, 'chain_chomp_gate selected');
  eq(props.chain_chomp_gate.visualOnly, true, 'chain_chomp_gate visualOnly');
  eq(props.chain_chomp_gate.collision, false, 'chain_chomp_gate collision false');
  eq(props.chain_chomp_gate.runtimeSlot, 22, 'chain_chomp_gate runtime slot');
  eq(props.chain_chomp_gate.mapSlot, 17, 'chain_chomp_gate map slot');
  eqJson(props.chain_chomp_gate.placement, {
    placementIndex: 89, xRaw: -728, yRaw: 384, zRaw: 223, yawByte: 24,
  }, 'chain_chomp_gate placement contract');
  eqJson(props.chain_chomp_gate.placement, {
    placementIndex: frozenGate.index,
    xRaw: frozenGate.positionRawQ88[0], yRaw: frozenGate.positionRawQ88[1], zRaw: frozenGate.positionRawQ88[2],
    yawByte: frozenGate.yawByte,
  }, 'chain_chomp_gate placement matches frozen manifest');

  eq(props.grate_door.selected, true, 'grate_door selected');
  eq(props.grate_door.visualOnly, true, 'grate_door visualOnly');
  eq(props.grate_door.collision, false, 'grate_door collision false');
  eq(props.grate_door.runtimeSlot, 18, 'grate_door runtime slot');
  eq(props.grate_door.mapSlot, 18, 'grate_door map slot');
  eq(props.grate_door.halfWidthSm64, 320, 'grate_door halfWidthSm64');
  eq(props.grate_door.halfWidthSm64, GRATE_HALF_WIDTH_SM64, 'grate_door half width matches shared constant');
  eqJson(props.grate_door.parent, {
    placementIndex: 91, xRaw: 1025, yRaw: 0, zRaw: -1534, yawByte: 238,
  }, 'grate_door parent placement contract');
  eqJson(props.grate_door.parent, {
    placementIndex: frozenGrate.index,
    xRaw: frozenGrate.positionRawQ88[0], yRaw: frozenGrate.positionRawQ88[1], zRaw: frozenGrate.positionRawQ88[2],
    yawByte: frozenGrate.yawByte,
  }, 'grate_door parent matches frozen manifest');
  eqJson(props.grate_door.halves, expectedHalves, 'grate_door halves match expected derived halves');

  eq(props.seesaw_platform.selected, true, 'seesaw prop selected');
  eqJson(props.seesaw_platform.geometry, {
    slot: 19, placement: { xRaw: 1151, yRaw: 359, zRaw: 512, yawByte: 224 },
  }, 'seesaw geometry placement unchanged');
  eqJson(props.seesaw_platform.collision, { datasetId: 4, slot: 1 }, 'seesaw collision slot unchanged');
  eq(props.checkerboard_lift.selected, true, 'checkerboard lift selected');
  eqJson([
    props.checkerboard_lift.meshSlot, props.checkerboard_lift.xRaw, props.checkerboard_lift.zRaw,
    props.checkerboard_lift.halfX, props.checkerboard_lift.halfZ, props.checkerboard_lift.yMin,
    props.checkerboard_lift.yMax, props.checkerboard_lift.yStart, props.checkerboard_lift.speed,
  ], [20, -806, 2233, 90, 54, 170, 370, 170, 5], 'checkerboard lift geometry unchanged');
  eq(props.cannon_launcher.selected, true, 'cannon launcher selected');
  eqJson([
    props.cannon_launcher.meshSlot, props.cannon_launcher.xRaw, props.cannon_launcher.yRaw,
    props.cannon_launcher.zRaw, props.cannon_launcher.radius, props.cannon_launcher.targetX,
    props.cannon_launcher.targetY, props.cannon_launcher.targetZ,
  ], [21, 2900, 64, 2800, 150, -2050, 1536, 815], 'cannon launcher geometry unchanged');
  eq(props.cannon_launcher.drawTargetMarker, false, 'cannon launcher target marker still disabled');

  // ================================================= medium-poly Mario player model
  const player = playManifest.player;
  eq(player.placeholder, false, 'play manifest player is no longer a placeholder');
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
  eq(player.pose.rotations.length, 20, 'play manifest player pose rotation row count');
  eqJson(player.pose, playerAssets.sources.pose, 'play manifest player pose matches loaded asset source pose');
  eqJson(player.slots, [PLAYER_FLAT_SLOT, PLAYER_ATLAS_SLOT], 'play manifest player model slots [17,28]');
  eqJson(player.slots, [17, 28], 'play manifest player model slots literal');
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
  eq(player.geometryBase, bases.playerGeomBase, 'play manifest player geometry base matches bases');
  eq(player.geometrySha256, '5db4bef5fb7b04b894683e92c19b7cd76d7446564a13281596af50862e709a7b', 'play manifest player geometry SHA-256');
  eq(player.textureSha256, '2ccd7bfbab226348021bd254b0291ea75324db55d0a702dde2306f75bb0a57c1', 'play manifest player texture SHA-256');
  eq(player.meshDataBase, bases.meshDataBase, 'play manifest player mesh data base matches bases');

  // ================================================= slot accounting 30/32
  const slotSummary = playManifest.slots;
  eq(slotSummary.limit, 32, 'mesh slot limit 32');
  eq(slotSummary.used, 30, 'mesh slots used 30');
  eqJson(slotSummary.free, [30, 31], 'mesh free slots 30..31');
  eqJson(slotSummary.map, Array.from({ length: 17 }, (_, i) => i), 'slot summary map slots 0..16');
  eqJson(slotSummary.playerModel, [17, 28], 'slot summary player model slots 17,28');
  eqJson(slotSummary.entityRuntime, [29], 'slot summary entity runtime slot 29');
  eqJson(slotSummary.stage6Runtime, [17, 19, 20, 21], 'slot summary Stage 6 runtime slots');
  eqJson(slotSummary.newProps, [18, 22, 23, 24, 25, 26, 27], 'slot summary new prop slots');
  const slotEntries = slotSummary.entries || [];
  eq(slotEntries.length, 30, 'slot entry count 30');
  const slotIds = slotEntries.map((e) => e.runtimeSlot).sort((a, b) => a - b);
  eqJson(slotIds, Array.from({ length: 30 }, (_, i) => i), 'used runtime slots exactly 0..29 (30 distinct)');
  eq(new Set(slotIds).size, 30, 'no duplicate runtime slots');
  const expectedSlotModels = {
    0: 'bob_omb_battlefield_area1', 16: 'bob_omb_battlefield_area1',
    17: 'mario_medium_poly_flat', 18: 'grate_door', 19: 'seesaw_platform',
    20: 'checkerboard_lift', 21: 'cannon_launcher_marker', 22: 'chain_chomp_gate',
    23: 'bubbly_tree_geo', 24: 'bubbly_tree_geo', 25: 'wooden_signpost_geo',
    26: 'wooden_signpost_geo', 27: 'warp_node_marker', 28: 'mario_medium_poly_atlas',
    29: 'tier2_core_entities',
  };
  for (const e of slotEntries) {
    ok(typeof e.kind === 'string' && e.kind.length > 0, `slot ${e.runtimeSlot} has kind`);
    ok(typeof e.source === 'string' && e.source.length > 0, `slot ${e.runtimeSlot} has source`);
    ok(typeof e.model === 'string' && e.model.length > 0, `slot ${e.runtimeSlot} has model`);
    if (Object.prototype.hasOwnProperty.call(expectedSlotModels, e.runtimeSlot)) {
      eq(e.model, expectedSlotModels[e.runtimeSlot], `slot ${e.runtimeSlot} model`);
    }
  }
  for (const mapSlot of mapManifest.slots.filter((s) => s.model === 'bob_omb_battlefield_area1')) {
    const entry = slotEntries.find((e) => e.runtimeSlot === mapSlot.slot);
    ok(!!entry, `frozen map slot ${mapSlot.slot} present in play slot table`);
    if (entry) {
      eq(entry.kind, 'map', `frozen map slot ${mapSlot.slot} kind unchanged`);
      eq(entry.model, mapSlot.model, `frozen map slot ${mapSlot.slot} model unchanged`);
    }
  }
  eq(slotEntries.find((e) => e.runtimeSlot === 17).kind, 'player-model-flat-mesh', 'player flat runtime slot kind');
  eq(slotEntries.find((e) => e.runtimeSlot === 18).kind, 'prop-mesh', 'grate runtime slot kind');
  eq(slotEntries.find((e) => e.runtimeSlot === 22).kind, 'prop-mesh', 'gate runtime slot kind');
  eq(slotEntries.find((e) => e.runtimeSlot === 23).kind, 'prop-textured-billboard', 'treeLeft slot kind');
  eq(slotEntries.find((e) => e.runtimeSlot === 25).kind, 'prop-textured-mesh', 'signBack slot kind');
  eq(slotEntries.find((e) => e.runtimeSlot === 27).kind, 'marker-mesh', 'warp marker slot kind');
  eq(slotEntries.find((e) => e.runtimeSlot === 28).kind, 'player-model-textured-mesh', 'player atlas runtime slot kind');
  eq(slotEntries.find((e) => e.runtimeSlot === 29).kind, 'entity-dynamic-slot', 'entity runtime slot kind');


  // ================================================= helper exports/contracts
  eq(PROP_SLOTS.chainChompGate, 22, 'PROP_SLOTS chainChompGate');
  eq(PROP_SLOTS.grateDoor, 18, 'PROP_SLOTS grateDoor');
  eq(PROP_SLOTS.treeLeft, 23, 'PROP_SLOTS treeLeft');
  eq(PROP_SLOTS.treeRight, 24, 'PROP_SLOTS treeRight');
  eq(PROP_SLOTS.signBack, 25, 'PROP_SLOTS signBack');
  eq(PROP_SLOTS.signFront, 26, 'PROP_SLOTS signFront');
  eq(PROP_SLOTS.warpMarker, 27, 'PROP_SLOTS warpMarker');
  eq(GRATE_HALF_WIDTH_SM64, 320, 'GRATE_HALF_WIDTH_SM64 constant');
  eqJson(WARP_MARKER.color, [0, 220, 255], 'WARP_MARKER color');
  eq(WARP_MARKER.widthRaw, 32, 'WARP_MARKER widthRaw');
  eq(WARP_MARKER.heightRaw, 48, 'WARP_MARKER heightRaw');
  eq(WARP_MARKER.shape, 'billboard-quad', 'WARP_MARKER shape');

  // ================================================= generated play script
  const playLines = playScript.split(/\r?\n/);
  ok(playScript.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 + medium-poly Mario playable slice (generated; do not edit by hand)\n'),
    'play script title header Stage 7 Tier 2 + medium-poly Mario');
  ok(playScript.includes('; 30 Hz fixed step: FPS16(30) + one SYN per frame.'), 'play script documents fixed 30 Hz step');
  ok(playScript.includes('ramh16(2048)\noclk(1)\nfps16(30)\n'), 'play script RAM/clock/fps header block');
  eq(countMatches(playScript, /^ramh16\(2048\)$/gm), 1, 'play script has one ramh16(2048)');
  eq(countMatches(playScript, /^oclk\(1\)$/gm), 1, 'play script has one oclk(1)');
  eq(countMatches(playScript, /^fps16\(30\)$/gm), 1, 'play script has one fps16(30)');
  eq(countMatches(playScript, /^syn\(\)$/gm), 1, 'play script has one SYN per frame');
  eq(countMatches(playScript, /^jmp\(to:frame\)$/gm), 1, 'play script has one frame loop back-jump');
  eq(countMatches(playScript, /^ext\(\)$/gm), 1, 'play script has one EXT terminator');
  eq(countMatches(playScript, /^btn\(/gm), 11, 'play script has 11 key polling instructions');
  ok(playScript.includes('btn(73, kent)'), 'play script binds I entity telemetry key');
  eq(countMatches(playScript, /^out16\(/gm), 16, 'play script emits 8 P + 8 I telemetry OUT16 values');
  ok(playScript.includes('; --- P edge telemetry: exactly 8 OUT16 values ---'), 'play script telemetry comment');
  ok(playScript.includes('; order: px, py, pz raw bits, camYaw, onGround, vy raw bits, respawns, groundH raw bits'),
    'play script telemetry order comment');
  ok(playScript.includes('; --- I edge entity telemetry: exactly 8 OUT16 values ---'), 'play script entity telemetry comment');
  ok(playScript.includes('; order: coins, redCoins, health, lives, invuln, stars, redStarCollected, redStarActive'),
    'play script entity telemetry order comment');

  const bankLoadSpecs = [
    [1, budget.payloadBase, budget.payloadBytes],
    [2, budget.collisionBase, budget.collisionBytes],
    [3, budget.spawnBase, budget.spawnBytes],
    [5, budget.propBase, budget.propBytes],
    [7, budget.playerGeomBase, budget.playerGeomBytes],
    [9, budget.entityDataBase, budget.entityDataBytes],
  ];
  for (const [bank, address, bytes] of bankLoadSpecs) {
    ok(playScript.includes([
      `romb(${bank})`,
      `rawY = ${u16(address)}u16`,
      `rawZ = ${u16(bytes)}u16`,
      'ipt16(ZERO, rawY, rawZ)',
    ].join('\n')), `play script loads bank ${bank} at ${address} (${bytes} bytes)`);
  }
  eq(countMatches(playScript, /^romb\(/gm), 6, 'play script loads exactly six ROM banks (1,2,3,5,7,9)');
  ok(!playScript.includes('romb(6)'), 'play script does not copy texture-only bank 6 into RAM');
  ok(!playScript.includes('romb(8)'), 'play script does not copy texture-only bank 8 into RAM');
  ok(playScript.includes('var faceYaw = 0'), 'play script declares faceYaw player facing variable');
  ok(playScript.includes('; --- player facing follows camera-relative movement (keep last yaw when idle) ---'),
    'play script retains player facing update comment');
  ok(playScript.includes('cpy(camYaw, faceYaw)'), 'play script updates faceYaw from camera yaw when moving');
  ok(playScript.includes('cpy(spawnYaw, faceYaw)'), 'play script resets faceYaw with spawn yaw in reset_player');

  // TEXMESHDEF descriptors: 17 map + seesaw + gate22 + grate18 + trees23/24 + signs25/26 = 24,
  // plus the medium-poly Mario atlas slot 28 from bank 7 geometry + bank 6 texture = 25 static,
  // plus 8 runtime Tier 2 entity bindings on dynamic slot 29 from bank 9 geometry + bank 8 textures = 33.
  const texMeshRecords = [...playScript.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nwz = (\d+)u16\r?\ntmp = (\d+)u16\r?\nbslot = (\d+)\r?\ntexmeshdef\(bslot, rawX, rawY, rawZ, wx, wz, (\d+), tmp\)/g
  )].map((m) => ({
    slot: Number(m[7]), vAddr: Number(m[1]), vertexCount: Number(m[2]),
    tAddr: Number(m[3]), triangleCount: Number(m[4]), uvAddr: Number(m[5]),
    texOffset: Number(m[6]), bank: Number(m[8]),
  }));
  const mapModelSlots = mapManifest.slots.filter((s) => s.model === 'bob_omb_battlefield_area1');
  const frozenSeesawSlot = mapManifest.slots.find((s) => s.model === 'seesaw_platform');
  const frozenGateSlot = mapManifest.slots.find((s) => s.model === 'chain_chomp_gate');
  const frozenGrateSlot = mapManifest.slots.find((s) => s.model === 'grate_door');
  ok(mapModelSlots.length === 17 && !!frozenSeesawSlot && !!frozenGateSlot && !!frozenGrateSlot,
    'frozen map slot definitions available for TEXMESHDEF expectations');
  const toTexExpected = (s, runtimeSlot, ramBase, bank, texOffset) => ({
    slot: runtimeSlot,
    vAddr: ramBase + s.addresses.vertexOffset,
    vertexCount: s.vertexCount,
    tAddr: ramBase + s.addresses.triangleOffset,
    triangleCount: s.triangleCount,
    uvAddr: ramBase + s.addresses.uvOffset,
    texOffset,
    bank,
  });
  const expectedPropMapTexMeshes = [
    ...mapModelSlots.map((s) => toTexExpected(s, s.slot, budget.payloadBase, s.texture.bank, s.texture.offset)),
    toTexExpected(frozenSeesawSlot, frozenSeesawSlot.slot, budget.payloadBase, frozenSeesawSlot.texture.bank, frozenSeesawSlot.texture.offset),
    toTexExpected(frozenGateSlot, 22, budget.payloadBase, frozenGateSlot.texture.bank, frozenGateSlot.texture.offset),
    toTexExpected(frozenGrateSlot, 18, budget.payloadBase, frozenGrateSlot.texture.bank, frozenGrateSlot.texture.offset),
    ...['treeLeft', 'treeRight', 'signBack', 'signFront'].map((key, idx) => {
      const s = propPackage.slots[key];
      const block = propTextures.blocks[idx];
      return {
        slot: s.runtimeSlot,
        vAddr: budget.propBase + propPackage.geometry.offset + s.geometryOffsets.vertexOffset,
        vertexCount: s.vertexCount,
        tAddr: budget.propBase + propPackage.geometry.offset + s.geometryOffsets.triangleOffset,
        triangleCount: s.triangleCount,
        uvAddr: budget.propBase + propPackage.geometry.offset + s.geometryOffsets.uvOffset,
        texOffset: block.offset,
        bank: propTextures.bank,
      };
    }),
  ];
  eq(expectedPropMapTexMeshes.length, 24, 'expected map + prop TEXMESHDEF descriptors count (18 existing + 6 prop slots)');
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
  }, 'expected TEXMESHDEF descriptor for player atlas slot 28');
  const entityTextureByKey = new Map(entityTextures.blocks.map((b) => [b.key, b]));
  const expectedEntityTexMeshes = entityTables.list.map((table) => {
    const layout = entityGeometry.layout[table.key];
    const tex = entityTextureByKey.get(table.key);
    return {
      slot: playManifest.entities.runtimeSlot,
      vAddr: budget.entityDataBase + layout.vertexOffset,
      vertexCount: layout.vertexCount,
      tAddr: budget.entityDataBase + layout.triangleOffset,
      triangleCount: layout.triangleCount,
      uvAddr: budget.entityDataBase + layout.uvOffset,
      texOffset: tex.offset,
      bank: entityTextures.bank,
    };
  });
  eq(expectedEntityTexMeshes.length, 8, 'expected entity slot-29 TEXMESHDEF binding count');
  eqJson([...new Set(expectedEntityTexMeshes.map((e) => e.slot))], [29], 'expected entity bindings all use dynamic slot 29');
  const expectedTexMeshes = [...expectedPropMapTexMeshes, expectedPlayerAtlasTexMesh, ...expectedEntityTexMeshes];
  eq(expectedTexMeshes.length, 33, 'expected TEXMESHDEF descriptors count (24 map/props + player atlas slot 28 + 8 entity slot-29 bindings)');
  eq(texMeshRecords.length, 33, 'play script TEXMESHDEF record count');
  eqJson(texMeshRecords, expectedTexMeshes, 'play script TEXMESHDEF descriptors match map + prop + player atlas + entity bindings');
  eq(countMatches(playScript, /^texmeshdef\(/gm), 33, 'play script TEXMESHDEF instruction count');

  // COLDEF remains area1 + seesaw_placed (2 datasets).
  const colDefRecords = [...playScript.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nbslot = (\d+)\r?\ncoldef\(bslot, rawX, rawY, rawZ, wx\)/g
  )].map((m) => ({
    slot: Number(m[5]), vAddr: Number(m[1]), vertexCount: Number(m[2]),
    tAddr: Number(m[3]), triangleCount: Number(m[4]),
  }));
  eq(colDefRecords.length, 2, 'play script COLDEF record count unchanged');
  eqJson(colDefRecords, playManifest.collisionSlots.map((s) => ({
    slot: s.slot,
    vAddr: budget.collisionBase + s.vertexOffset,
    vertexCount: s.vertexCount,
    tAddr: budget.collisionBase + s.triangleOffset,
    triangleCount: s.triangleCount,
  })), 'play script COLDEF descriptors match manifest collision slots');
  eq(countMatches(playScript, /^coldef\(/gm), 2, 'play script COLDEF instruction count');
  eqJson(playManifest.collisionDatasetsUsed, [0, 4], 'play collision datasets remain 0,4');

  // MESHDEF: flat player model slot 17 from bank 7, then embedded lift20/cannon21/warp marker27.
  const expectedPlatformMesh = buildPlatformMesh(ELEVATOR_SLOT, 90, 54, { light: [235, 235, 235], dark: [45, 45, 45] });
  const expectedCannonMesh = buildMarkerMesh(CANNON_MARKER_SLOT, [250, 160, 24]);
  const expectedWarpMesh = buildMarkerMesh(27, [0, 220, 255], 32, 48);
  const expectedMeshes = [expectedPlatformMesh, expectedCannonMesh, expectedWarpMesh];
  const expectedMeshBlob = Buffer.concat(expectedMeshes.map((m) => Buffer.from(m.bytes)));
  eq(expectedPlatformMesh.bytes.length, 198, 'lift mesh bytes');
  eq(expectedCannonMesh.bytes.length, 42, 'cannon marker mesh bytes');
  eq(expectedWarpMesh.bytes.length, 42, 'warp marker mesh bytes');
  eq(expectedMeshBlob.length, 282, 'expected combined embedded mesh blob size without player placeholder');
  eq(playManifest.meshes.totalBytes, 282, 'play manifest mesh total bytes');
  eq(playManifest.meshes.totalBytes, expectedMeshBlob.length, 'play manifest mesh total bytes match expected blob');
  eq(budget.meshBytes, 282, 'budget meshBytes value');
  eq(budget.meshBytes, expectedMeshBlob.length, 'budget meshBytes matches expected blob size');
  eq(budget.meshDataBase, 6450, 'budget meshDataBase value');
  const expectedLayout = [];
  let meshOffset = 0;
  for (const mesh of expectedMeshes) {
    expectedLayout.push({
      slot: mesh.slot,
      address: budget.meshDataBase + meshOffset,
      byteOffset: meshOffset,
      bytes: mesh.bytes.length,
      vertexCount: mesh.vertexCount ?? mesh.vertices.length,
      triangleCount: mesh.triangleCount ?? mesh.triangles.length,
    });
    meshOffset += mesh.bytes.length + (mesh.bytes.length % 2);
  }
  eqJson(playManifest.meshes.layout, expectedLayout, 'play manifest mesh layout excludes player placeholder and includes warp marker slot 27');
  eqJson(playManifest.meshes.layout.map((e) => e.slot), [20, 21, 27], 'mesh layout slot order');
  ok(!playManifest.meshes.layout.some((e) => e.slot === PLAYER_FLAT_SLOT || e.slot === PLAYER_ATLAS_SLOT),
    'player model slots are not in embedded mesh blob layout');
  ok(playManifest.meshes.layout[2].address === budget.meshDataBase + playManifest.meshes.layout[2].byteOffset,
    'warp marker address = meshDataBase + byteOffset');
  const expectedFlatMeshDef = {
    slot: player.flatSlot,
    address: budget.playerGeomBase + player.flat.addresses.vertexOffset,
    vertexCount: player.flat.vertexCount,
    triangleAddr: budget.playerGeomBase + player.flat.addresses.triangleOffset,
    triangleCount: player.flat.triangleCount,
  };
  eqJson(expectedFlatMeshDef, {
    slot: 17, address: 51712, vertexCount: 270, triangleAddr: 53332, triangleCount: 466,
  }, 'expected flat player MESHDEF descriptor');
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
  eq(meshDefRecords.length, 4, 'play script MESHDEF record count');
  eqJson(meshDefRecords, expectedMeshDefs, 'play script MESHDEF descriptors match player flat mesh + embedded mesh layout');
  eq(countMatches(playScript, /^meshdef\(/gm), 4, 'play script MESHDEF instruction count');
  const colDefMarkerIndex = playScript.indexOf('; --- collision dataset COLDEFs ---');
  const flatMeshDefBlock = [
    'rawX = 51712u16', 'rawY = 270u16', 'rawZ = 53332u16', 'wx = 466u16', 'bslot = 17',
    'meshdef(bslot, rawX, rawY, rawZ, wx)',
  ].join('\n');
  const flatMeshDefIndex = playScript.indexOf(flatMeshDefBlock);
  ok(flatMeshDefIndex >= 0 && flatMeshDefIndex < colDefMarkerIndex,
    'flat player MESHDEF slot 17 is emitted from bank 7 before COLDEF definitions');

  const bmpMatch = /^bmp\(1, 8, ([\d, ]+)\)$/m.exec(playScript);
  ok(!!bmpMatch, 'play script embeds mesh table blob in BMP data line');
  const bmpBytes = bmpMatch ? Buffer.from(bmpMatch[1].split(',').map((v) => Number(v.trim()))) : Buffer.alloc(0);
  eq(bmpBytes.length, 282, 'embedded BMP mesh blob length');
  eq(bmpBytes.length, expectedMeshBlob.length, 'embedded BMP mesh blob length equals manifest mesh total');
  ok(bmpBytes.equals(expectedMeshBlob), 'embedded BMP mesh blob matches lift/cannon/warp marker meshes only');
  eq(budget.meshDataBase, compiled.bytes.length - bmpBytes.length, 'meshDataBase equals compiled end minus mesh blob length');
  ok(Buffer.from(compiled.bytes.subarray(budget.meshDataBase)).equals(bmpBytes), 'compiled program tail equals embedded mesh blob');

  // Existing draw instructions preserved.
  ok(playScript.includes('bslot = 0\ntmp8 = 17\nloc:draw_map_loop\nmesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)\ninc(bslot)\nlth(bslot, tmp8, to:draw_map_loop)'),
    'play script draws all 17 frozen map slots');
  ok(playScript.includes([
    'rawX = 1151u16',
    'rawY = 359u16',
    'rawZ = 512u16',
    'bslot = 19',
    'sgn = 224',
    'flag = 0',
    'tmp8 = 0',
    'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)',
  ].join('\n')), 'play script draws seesaw prop at frozen placement');
  ok(playScript.includes('add16(PL0CX, BIAS, rawX)\nadd16(PL0CZ, BIAS, rawZ)\nadd16(plY0, BIAS, rawY)\nbslot = 20\nmesh(bslot, rawX, rawY, rawZ, 0, 0, 0, SCALE256)'),
    'play script draws checkerboard lift at runtime platform slot 20');
  ok(playScript.includes('bslot = 21\nadd16(LA0CX, BIAS, rawX)\nadd16(LA0CY, BIAS, rawY)\nadd16(LA0CZ, BIAS, rawZ)\nbillb(bslot, rawX, rawY, rawZ, SCALE256)'),
    'play script draws cannon launcher marker at slot 21');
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
  for (const table of entityTables.list) {
    ok(playScript.includes(`loc:ent_${table.key}_loop`), `play script has entity loop for ${table.key}`);
    ok(playScript.includes(`; --- entity type: ${table.key} (`), `play script has entity type marker for ${table.key}`);
  }
  ok(playScript.includes('; --- hidden red-coin star (appears after 8 red coins) ---'), 'play script includes hidden red-coin star path');

  // Prop draw groups and literal coordinates.
  const playGroups = parsePropGroups(playScript);
  eqJson([...playGroups.keys()], PROP_GROUP_ORDER, 'play script prop group markers/order');
  for (const [name, count] of Object.entries(PROP_GROUP_COUNTS)) {
    const group = playGroups.get(name);
    ok(!!group, `play script prop group ${name} present`);
    if (group) {
      eq(group.draws.length, count, `play prop group ${name} draw count`);
      ok(group.draws.every((d) => d.kind === PROP_GROUP_KINDS[name]), `play prop group ${name} draw kind ${PROP_GROUP_KINDS[name]}`);
    }
  }
  const expectedGateGrateDraws = [
    { kind: 'mesh', slot: 22, xRaw: -728, yRaw: 384, zRaw: 223, yaw: 24, pitch: 0, roll: 0, scale: 256 },
    { kind: 'mesh', slot: 18, xRaw: 880, yRaw: 0, zRaw: -1602, yaw: 110, pitch: 0, roll: 0, scale: 256 },
    { kind: 'mesh', slot: 18, xRaw: 1170, yRaw: 0, zRaw: -1467, yaw: 238, pitch: 0, roll: 0, scale: 256 },
  ];
  eqJson(playGroups.get('gate_grate')?.draws, expectedGateGrateDraws, 'play gate/grate draw coordinates/yaw/scale match frozen placements');
  const expectedSignDraws = expectedSignPlacements.flatMap((p) => [
    { kind: 'mesh', slot: 25, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, yaw: p.yawByte, pitch: 0, roll: 0, scale: 64 },
    { kind: 'mesh', slot: 26, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, yaw: p.yawByte, pitch: 0, roll: 0, scale: 64 },
  ]);
  eqJson(playGroups.get('signposts')?.draws, expectedSignDraws, 'play signposts draws (26, scale 64) match frozen placements');
  const expectedTreeDraws = expectedTreePlacements.flatMap((p) => [
    { kind: 'billb', slot: 23, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, scale: 256 },
    { kind: 'billb', slot: 24, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, scale: 256 },
  ]);
  eqJson(playGroups.get('trees')?.draws, expectedTreeDraws, 'play trees billboards (34, slots 23/24) match frozen placements');
  const expectedWarpDraws = expectedWarpPlacements.map((p) => ({
    kind: 'billb', slot: 27, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, scale: 256,
  }));
  eqJson(playGroups.get('warp_nodes')?.draws, expectedWarpDraws, 'play warp node markers (5, slot 27) match frozen placements');

  // Total mesh/billb calls: 1 map loop + seesaw + lift + prop groups + 2 player model meshes + entity box loop;
  // billb: launcher + prop group billboards + 8 entity billboards (no player billboard).
  eq(countMatches(playScript, /^mesh\(/gm), 1 + 1 + 1 + 3 + 26 + 2 + 1, 'play total mesh draw instructions');
  eq(countMatches(playScript, /^mesh\(/gm), 35, 'play total mesh draw instruction count 35');
  eq(countMatches(playScript, /^billb\(/gm), 1 + 34 + 5 + 8, 'play total billboard draw instructions');
  eq(countMatches(playScript, /^billb\(/gm), 48, 'play total billboard draw instruction count 48');

  // ================================================= props overview script
  const propsView = playManifest.propsView || {};
  eq(propsView.file, 'bobomb_props_view.bs', 'propsView manifest file');
  eq(propsView.sha256, sha256(Buffer.from(propsViewSource, 'utf8')), 'propsView hash matches file');
  eq(propsView.bytes, Buffer.byteLength(propsViewSource, 'utf8'), 'propsView bytes match file');
  eqJson(propsView.camera, { xRaw: 0, yRaw: 3072, zRaw: 6144, yaw: 128, pitch: 238, fov: 65 }, 'propsView camera contract');
  const propsViewCompiled = await assembleBscript(propsViewSource);
  ok(propsViewCompiled.bytes.length > 0 && propsViewCompiled.bits.replace(/\n/g, '').length === propsViewCompiled.bytes.length * 8,
    'props view script compiles to binary');
  ok(propsViewSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 1 props overview render (generated; do not edit by hand)\n'),
    'props view script title header Stage 7');
  eq(countMatches(propsViewSource, /^ramh16\(2048\)$/gm), 1, 'props view one ramh16');
  eq(countMatches(propsViewSource, /^oclk\(1\)$/gm), 1, 'props view one oclk');
  eq(countMatches(propsViewSource, /^fps16\(30\)$/gm), 1, 'props view one fps16');
  eq(countMatches(propsViewSource, /^syn\(\)$/gm), 1, 'props view one syn');
  eq(countMatches(propsViewSource, /^ext\(\)$/gm), 1, 'props view one ext');
  eq(countMatches(propsViewSource, /^jmp\(to:frame\)$/gm), 1, 'props view one frame loop jump');
  eq(countMatches(propsViewSource, /^btn\(/gm), 0, 'props view has no key polling / player physics');
  eq(countMatches(propsViewSource, /^out16\(/gm), 0, 'props view has no telemetry output');
  eq(countMatches(propsViewSource, /^(coldef|colfloor|colwall)\(/gm), 0, 'props view has no collision instructions');
  eq(countMatches(propsViewSource, /^meshdef\(/gm), 0, 'props view has no embedded meshdef');
  ok(!/^bmp\(/m.test(propsViewSource), 'props view has no embedded BMP mesh blob');
  ok(!propsViewSource.includes('prop group: warp_nodes'), 'props view omits warp node group (verified in close-up view)');
  ok(propsViewSource.includes('scene(0, 3072, 6144, 128, 238, 65)'), 'props view camera matches Stage 3 overview');
  ok(propsViewSource.includes('rgb(119, 158, 253)'), 'props view sky color matches Stage 3 overview');
  ok(propsViewSource.includes('fog(160, 160, 160, 2149, 15000)'), 'props view fog matches Stage 3 overview');
  ok(propsViewSource.includes([
    'romb(1)', `rawY = ${u16(budget.payloadBase)}u16`, `rawZ = ${u16(budget.payloadBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'props view loads geometry bank 1 at payloadBase');
  ok(propsViewSource.includes([
    'romb(5)', `rawY = ${u16(budget.propBase)}u16`, `rawZ = ${u16(budget.propBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'props view loads prop package bank 5 at propBase');
  ok(propsViewSource.includes('bslot = 0\ntmp8 = 17\nloc:draw_map_loop\nmesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)\ninc(bslot)\nlth(bslot, tmp8, to:draw_map_loop)'),
    'props view draws all 17 map slots');
  ok(propsViewSource.includes([
    'rawX = 1151u16', 'rawY = 359u16', 'rawZ = 512u16', 'bslot = 19', 'sgn = 224',
    'flag = 0', 'tmp8 = 0', 'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)',
  ].join('\n')), 'props view draws seesaw at frozen placement');
  ok(!/bslot = 17\r?\nbillb\(/.test(propsViewSource), 'props view does not draw a player billboard');
  const viewTexRecords = [...propsViewSource.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nwz = (\d+)u16\r?\ntmp = (\d+)u16\r?\nbslot = (\d+)\r?\ntexmeshdef\(bslot, rawX, rawY, rawZ, wx, wz, (\d+), tmp\)/g
  )].map((m) => ({
    slot: Number(m[7]), vAddr: Number(m[1]), vertexCount: Number(m[2]),
    tAddr: Number(m[3]), triangleCount: Number(m[4]), uvAddr: Number(m[5]),
    texOffset: Number(m[6]), bank: Number(m[8]),
  }));
  eq(viewTexRecords.length, 24, 'props view TEXMESHDEF record count');
  eqJson(viewTexRecords, expectedPropMapTexMeshes, 'props view TEXMESHDEF descriptors match map + prop slots (no player atlas)');
  const viewGroups = parsePropGroups(propsViewSource);
  const viewGroupOrder = ['gate_grate', 'signposts', 'trees'];
  eqJson([...viewGroups.keys()], viewGroupOrder, 'props view prop group markers/order (no warp group)');
  for (const name of viewGroupOrder) {
    const viewGroup = viewGroups.get(name);
    const playGroup = playGroups.get(name);
    eq(viewGroup?.draws.length, PROP_GROUP_COUNTS[name], `props view prop group ${name} draw count matches play`);
    eqJson(viewGroup?.draws, playGroup?.draws, `props view prop group ${name} draws match play group`);
  }
  eq(countMatches(propsViewSource, /^mesh\(/gm), 1 + 1 + 3 + 26, 'props view total mesh draw instructions');
  eq(countMatches(propsViewSource, /^billb\(/gm), 34, 'props view total billboard draw instructions (trees only)');

  // ================================================= warp marker close-up view script
  const propsWarpView = playManifest.propsWarpView || {};
  eq(propsWarpView.file, 'bobomb_props_warp_view.bs', 'propsWarpView manifest file');
  eq(propsWarpView.sha256, sha256(Buffer.from(propsWarpViewSource, 'utf8')), 'propsWarpView hash matches file');
  eq(propsWarpView.bytes, Buffer.byteLength(propsWarpViewSource, 'utf8'), 'propsWarpView bytes match file');
  eqJson(propsWarpView.camera, { xRaw: 3279, yRaw: 500, zRaw: 2832, yaw: 0, pitch: 0, fov: 65 }, 'propsWarpView camera contract');
  eq(propsWarpView.markerSlot, 27, 'propsWarpView markerSlot');
  eq(propsWarpView.markerMeshBytes, 42, 'propsWarpView markerMeshBytes');
  const propsWarpViewCompiled = await assembleBscript(propsWarpViewSource);
  ok(propsWarpViewCompiled.bytes.length > 0 && propsWarpViewCompiled.bits.replace(/\n/g, '').length === propsWarpViewCompiled.bytes.length * 8,
    'props warp view script compiles to binary');
  ok(propsWarpViewSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 1 warp node marker close-up (generated; do not edit by hand)\n'),
    'props warp view title header Stage 7');
  eq(countMatches(propsWarpViewSource, /^ramh16\(2048\)$/gm), 1, 'props warp view one ramh16');
  eq(countMatches(propsWarpViewSource, /^oclk\(1\)$/gm), 1, 'props warp view one oclk');
  eq(countMatches(propsWarpViewSource, /^fps16\(30\)$/gm), 1, 'props warp view one fps16');
  eq(countMatches(propsWarpViewSource, /^syn\(\)$/gm), 1, 'props warp view one syn');
  eq(countMatches(propsWarpViewSource, /^ext\(\)$/gm), 1, 'props warp view one ext');
  eq(countMatches(propsWarpViewSource, /^btn\(/gm), 0, 'props warp view has no key polling / player physics');
  eq(countMatches(propsWarpViewSource, /^romb\(/gm), 0, 'props warp view loads no ROM banks');
  eq(countMatches(propsWarpViewSource, /^ipt16\(/gm), 0, 'props warp view loads no bank payload');
  eq(countMatches(propsWarpViewSource, /^texmeshdef\(/gm), 0, 'props warp view has no textured map slots');
  eq(countMatches(propsWarpViewSource, /^mesh\(/gm), 0, 'props warp view draws no map/seesaw meshes');
  ok(propsWarpViewSource.includes('rgb(119, 158, 253)') &&
    propsWarpViewSource.includes('scene(3279, 500, 2832, 0, 0, 65)') &&
    propsWarpViewSource.includes('fog(160, 160, 160, 2149, 15000)'),
    'props warp view uses close-up warp 0A camera, sky and fog');
  eq(countMatches(propsWarpViewSource, /^meshdef\(/gm), 1, 'props warp view embeds one warp marker meshdef');
  const viewWarpMeshDef = [...propsWarpViewSource.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nbslot = (\d+)\r?\nmeshdef\(bslot, rawX, rawY, rawZ, wx\)/g
  )].map((m) => ({
    slot: Number(m[5]), address: Number(m[1]), vertexCount: Number(m[2]),
    triangleAddr: Number(m[3]), triangleCount: Number(m[4]),
  }));
  const warpMarkerMesh = buildMarkerMesh(27, [0, 220, 255], 32, 48);
  eq(warpMarkerMesh.bytes.length, 42, 'warp marker mesh byte size');
  eqJson(viewWarpMeshDef, [{
    slot: 27,
    address: propsWarpViewCompiled.bytes.length - warpMarkerMesh.bytes.length,
    vertexCount: 4,
    triangleAddr: propsWarpViewCompiled.bytes.length - warpMarkerMesh.bytes.length + 24,
    triangleCount: 2,
  }], 'props warp view meshdef describes warp marker mesh at compiled tail');
  ok(Buffer.from(propsWarpViewCompiled.bytes.subarray(propsWarpViewCompiled.bytes.length - warpMarkerMesh.bytes.length))
    .equals(Buffer.from(warpMarkerMesh.bytes)), 'props warp view compiled tail equals warp marker mesh bytes');
  const warpViewBmpMatch = /^bmp\(1, 8, ([\d, ]+)\)$/m.exec(propsWarpViewSource);
  ok(!!warpViewBmpMatch, 'props warp view embeds warp marker mesh blob in BMP data line');
  const warpViewBmpBytes = warpViewBmpMatch ? Buffer.from(warpViewBmpMatch[1].split(',').map((v) => Number(v.trim()))) : Buffer.alloc(0);
  ok(warpViewBmpBytes.equals(Buffer.from(warpMarkerMesh.bytes)), 'props warp view BMP blob equals warp marker mesh bytes');
  const warpViewGroups = parsePropGroups(propsWarpViewSource);
  eqJson([...warpViewGroups.keys()], ['warp_nodes'], 'props warp view only contains warp_nodes group');
  eqJson(warpViewGroups.get('warp_nodes')?.draws, playGroups.get('warp_nodes')?.draws,
    'props warp view warp_nodes draws match play warp group');
  eq(countMatches(propsWarpViewSource, /^billb\(/gm), 5, 'props warp view total billboard draw instructions');
  eq(countMatches(propsWarpViewSource, /^out16\(/gm), 0, 'props warp view has no telemetry output');

  // ================================================= entity showcase view script
  const entitiesView = playManifest.entitiesView || {};
  eq(entitiesView.file, 'bobomb_entities_view.bs', 'entitiesView manifest file');
  eq(entitiesView.sha256, sha256(Buffer.from(entitiesViewSource, 'utf8')), 'entitiesView hash matches file');
  eq(entitiesView.bytes, Buffer.byteLength(entitiesViewSource, 'utf8'), 'entitiesView bytes match file');
  eqJson(entitiesView.camera, { xRaw: 0, yRaw: 112, zRaw: 860, yaw: 128, pitch: 0, fov: 65 }, 'entitiesView camera contract');
  eq(entitiesView.showcase.length, 8, 'entitiesView showcase entry count');
  eqJson(entitiesView.showcase.map((s) => s.key), entityTables.list.map((t) => t.key), 'entitiesView showcase covers all entity table keys');
  const entitiesViewCompiled = await assembleBscript(entitiesViewSource);
  eq(entitiesViewCompiled.bytes.length, entitiesView.compiledBytes, 'entitiesView compiledBytes matches compile');
  ok(entitiesViewCompiled.bytes.length > 0 && entitiesViewCompiled.bits.replace(/\n/g, '').length === entitiesViewCompiled.bytes.length * 8,
    'entities view script compiles to binary');
  ok(entitiesViewSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 entity showcase render (generated; do not edit by hand)\n'),
    'entities view title header Stage 7 Tier 2');
  eq(countMatches(entitiesViewSource, /^ramh16\(2048\)$/gm), 1, 'entities view one ramh16');
  eq(countMatches(entitiesViewSource, /^oclk\(1\)$/gm), 1, 'entities view one oclk');
  eq(countMatches(entitiesViewSource, /^fps16\(30\)$/gm), 1, 'entities view one fps16');
  eq(countMatches(entitiesViewSource, /^syn\(\)$/gm), 1, 'entities view one syn');
  eq(countMatches(entitiesViewSource, /^ext\(\)$/gm), 1, 'entities view one ext');
  eq(countMatches(entitiesViewSource, /^jmp\(to:frame\)$/gm), 1, 'entities view one frame loop jump');
  eq(countMatches(entitiesViewSource, /^btn\(/gm), 0, 'entities view has no key polling');
  eq(countMatches(entitiesViewSource, /^out16\(/gm), 0, 'entities view has no telemetry output');
  eq(countMatches(entitiesViewSource, /^romb\(/gm), 1, 'entities view loads one ROM bank');
  ok(entitiesViewSource.includes([
    'romb(9)', `rawY = ${u16(bases.entityDataBase)}u16`, `rawZ = ${u16(budget.entityDataBytes)}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'entities view loads entity bank 9 at entityDataBase');
  ok(!entitiesViewSource.includes('romb(8)'), 'entities view does not copy texture-only bank 8 into RAM');
  eq(countMatches(entitiesViewSource, /^texmeshdef\(/gm), 8, 'entities view binds eight slot-0..7 textured meshes');
  eq(countMatches(entitiesViewSource, /^mesh\(/gm), 1, 'entities view draws one box mesh');
  eq(countMatches(entitiesViewSource, /^billb\(/gm), 7, 'entities view draws seven billboards');
  ok(entitiesViewSource.includes('scene(0, 112, 860, 128, 0, 65)'), 'entities view uses showcase camera');

  // ================================================= helper/runtime error cases
  throws(() => deriveGrateHalves({ ...frozenGrate, typeKey: 'SIGNPOST' }), /expects typeKey GRATE/,
    'deriveGrateHalves rejects wrong placement typeKey');
  throws(() => deriveGrateHalves(null), /requires a GRATE placement object/,
    'deriveGrateHalves rejects null placement');
  await throwsAsync(() => loadPropAssets(null), /requires an options object/, 'loadPropAssets requires options object');
  await throwsAsync(() => loadPropAssets({}), /mapManifest/, 'loadPropAssets rejects missing mapManifest');
  const missingDecomp = path.join(os.tmpdir(), `bssembler-missing-decomp-${process.pid}-${Date.now()}`);
  await throwsAsync(() => loadPropAssets({ mapManifest, decompDir: missingDecomp }), /decomp directory not found/,
    'loadPropAssets rejects missing decomp directory');

  const unitBase = minimalProgramOptions();
  throws(() => buildGameplayProgram({
    ...unitBase,
    propDrawGroups: [{ name: 'bad_kind', kind: 'sprite', draws: [] }],
  }), /kind must be "mesh" or "billb"/, 'buildGameplayProgram rejects invalid propDrawGroups kind');
  throws(() => buildGameplayProgram({
    ...unitBase,
    propDrawGroups: [{ name: 'bad_slot', kind: 'mesh', draws: [{ slot: 32, xRaw: 0, yRaw: 0, zRaw: 0 }] }],
  }), /slot must be an integer in 0\.\.31/, 'buildGameplayProgram rejects out-of-range propDrawGroups slot');
  throws(() => buildGameplayProgram({
    ...unitBase,
    extraMeshes: [buildMarkerMesh(PLAYER_PLACEHOLDER_SLOT, [1, 2, 3], 8, 8)],
  }), /duplicate mesh slot 17/, 'buildGameplayProgram rejects duplicate embedded mesh slot');

  // ================================================= isolated deterministic build
  const actualBefore = snapshotDir(ASSETS_DIR);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-stage7-'));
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
    const expectedListing = [...legacyNames, ...EXPECTED.stage7NewFiles].sort();
    eqJson(fs.readdirSync(tmpAssets).sort(), expectedListing,
      'isolated Stage 7 build emits exactly legacy 8 + seven play artifacts');
    for (const name of legacyNames) {
      const buf = fs.readFileSync(path.join(tmpAssets, name));
      eq(sha256(buf), legacyBefore[name], `legacy file unchanged after Stage 7 build: ${name}`);
      eq(sha256(buf), EXPECTED.legacyFiles[name], `legacy file matches frozen baseline after Stage 7 build: ${name}`);
    }
    for (const name of EXPECTED.stage7NewFiles) {
      const emitted = fs.readFileSync(path.join(tmpAssets, name));
      const canonical = fs.readFileSync(path.join(ASSETS_DIR, name));
      ok(emitted.equals(canonical), `isolated Stage 7 build byte-identical to checked-in ${name}`);
    }
    eq(regenerated.playScript, playScript, 'generator returned play script matches checked-in script');
    eq(regenerated.playManifestJson, playManifestText, 'generator returned play manifest JSON matches checked-in file');
    eq(regenerated.reachabilityJson, reachabilityText, 'generator returned reachability JSON matches checked-in file');
    eq(regenerated.propsViewScript, propsViewSource, 'generator returned props view script matches checked-in file');
    eq(regenerated.propsWarpViewScript, propsWarpViewSource, 'generator returned props warp view script matches checked-in file');
    eq(regenerated.entitiesViewScript, entitiesViewSource, 'generator returned entities view script matches checked-in file');
    eq(regenerated.bsromText, bsromText, 'generator returned BSROM text matches checked-in file');
    eqJson(regenerated.playManifest, playManifest, 'generator returned play manifest object matches checked-in manifest');
    eqJson(regenerated.reachability, reachability, 'generator returned reachability object matches checked-in reachability');
    eq(regenerated.compiledBytes.length, compiled.bytes.length, 'regenerated compiled byte length');
    eq(sha256(Buffer.from(regenerated.compiledBytes)), sha256(Buffer.from(compiled.bytes)), 'regenerated compiled program hash');
    eq(Buffer.from(regenerated.propsViewCompiledBytes).length, propsViewCompiled.bytes.length, 'regenerated props view compiled byte length');
    eq(sha256(Buffer.from(regenerated.propsViewCompiledBytes)), sha256(Buffer.from(propsViewCompiled.bytes)),
      'regenerated props view compiled program hash');
    eq(Buffer.from(regenerated.propsWarpViewCompiledBytes).length, propsWarpViewCompiled.bytes.length,
      'regenerated props warp view compiled byte length');
    eq(sha256(Buffer.from(regenerated.propsWarpViewCompiledBytes)), sha256(Buffer.from(propsWarpViewCompiled.bytes)),
      'regenerated props warp view compiled program hash');
    eq(Buffer.from(regenerated.entitiesViewCompiledBytes).length, entitiesViewCompiled.bytes.length,
      'regenerated entities view compiled byte length');
    eq(sha256(Buffer.from(regenerated.entitiesViewCompiledBytes)), sha256(Buffer.from(entitiesViewCompiled.bytes)),
      'regenerated entities view compiled program hash');
    ok(regenerated.paths.play.startsWith(tmpRoot) && regenerated.paths.manifest.startsWith(tmpRoot) &&
      regenerated.paths.reachability.startsWith(tmpRoot) && regenerated.paths.bsrom.startsWith(tmpRoot) &&
      regenerated.paths.propsView.startsWith(tmpRoot) && regenerated.paths.propsWarpView.startsWith(tmpRoot) &&
      regenerated.paths.entitiesView.startsWith(tmpRoot),
      'Stage 7 builder writes only paths inside isolated temp directory');
    eq(regenerated.assets.manifestSha256, EXPECTED.mapManifestSha256, 'regenerated build read frozen map manifest hash');
    eq(regenerated.assets.bsromSha256, EXPECTED.mapBsromSha256, 'regenerated build read frozen map BSROM hash');
    ok(regenerated.propAssets && Buffer.from(regenerated.propAssets.textureBank).equals(bank4) &&
      Buffer.from(regenerated.propAssets.packageBank).equals(bank5),
      'regenerated build prop assets match BSROM banks 4/5');

    const firstRunSnapshot = snapshotDir(tmpAssets);
    const second = await generateBobombPlay({ assetsDir: tmpAssets, outDir: tmpAssets });
    eqJson(snapshotDir(tmpAssets), firstRunSnapshot, 'second isolated Stage 7 build is byte-identical');
    eq(second.playManifestJson, regenerated.playManifestJson, 'second build manifest JSON identical');
    eq(second.bsromText, regenerated.bsromText, 'second build BSROM text identical');
    eq(second.propsViewScript, regenerated.propsViewScript, 'second build props view script identical');
    eq(second.entitiesViewScript, regenerated.entitiesViewScript, 'second build entities view script identical');
    for (const name of legacyNames) {
      eq(sha256(fs.readFileSync(path.join(tmpAssets, name))), EXPECTED.legacyFiles[name],
        `legacy file still frozen after repeat Stage 7 build: ${name}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  const actualAfter = snapshotDir(ASSETS_DIR);
  eqJson(actualAfter, actualBefore, 'actual bobomb-assets untouched by isolated Stage 7 build');

  if (failures.length) {
    console.error('FAIL bobomb stage7');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`PASS bobomb stage7 (${checks} checks)`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
