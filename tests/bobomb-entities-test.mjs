#!/usr/bin/env node
/* Stage 7 Tier 2 regression test: Bob-omb Battlefield entities.
 *
 * Deterministic, headless (no browser, no network):
 * - frozen Stage 0-5 map files + map manifest/BSROM/reachability stay unchanged
 * - Tier 1 banks 4/5 and prop package remain byte-identical
 * - entity assets: bank 8 texture blocks, bank 9 geometry payload, metadata
 * - entity placement tables: expansion counts, records, hashes, hidden stars
 * - play manifest v5 bases/budget/slots/entity tables/telemetry/controls
 * - generated play script entity rebind blocks, table pointers, loops,
 *   subroutines, hidden red-coin star and 16 OUT16 telemetry values
 * - static entity showcase view script/manifest
 * - pure-JS entity interaction simulator rules and pick boundaries
 * - isolated deterministic build: exact emitted files, byte-identical,
 *   legacy untouched, second build identical, real assets dir untouched
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { assembleBscript } from '../meshEditor/exporter.js';
import {
  DEFAULT_ASSETS_DIR,
  DEFAULT_PLAY_MANIFEST,
  DEFAULT_REACHABILITY_FILE,
  DEFAULT_ENTITIES_VIEW_FILE,
  ENTITY_RUNTIME_SLOT,
  ENTITIES_VIEW_CAMERA,
  ENTITIES_VIEW_SHOWCASE,
  parseBsromText,
  loadBobombAssets,
  generateBobombPlay,
} from '../tools/sm64/profiles/bobomb-stage6.mjs';
import {
  loadEntityAssets,
  ENTITY_TEXTURE_BANK,
  ENTITY_GEOMETRY_BANK,
  ENTITY_TYPES,
} from '../tools/sm64/entity-props.mjs';
import {
  buildEntityPlacementTables,
  ENTITY_RECORD_BYTES,
  ENTITY_TABLE_KEYS,
} from '../tools/sm64/entity-tables.mjs';
import {
  createEntitySim,
  entityPickOverlap,
  ENTITY_RULES_DEFAULTS,
} from '../tools/sm64/entity-sim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS_DIR = DEFAULT_ASSETS_DIR;
const require = createRequire(import.meta.url);
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));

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
  playFiles: Object.freeze({
    play: 'bobomb_play.bs',
    manifest: 'bobomb_play.manifest.json',
    reachability: 'bobomb_reachability.json',
    bsrom: 'bobomb_play.bsrom',
    propsView: 'bobomb_props_view.bs',
    propsWarpView: 'bobomb_props_warp_view.bs',
    entitiesView: 'bobomb_entities_view.bs',
  }),
  playFileList: Object.freeze([
    'bobomb_play.bs',
    'bobomb_play.manifest.json',
    'bobomb_reachability.json',
    'bobomb_play.bsrom',
    'bobomb_props_view.bs',
    'bobomb_props_warp_view.bs',
    'bobomb_entities_view.bs',
  ]),
  bank4Sha256: 'e9ba52f655e2aa2d3da5f34d7682e36a469cf7ba2f2d0d24cbe0a72f693ce0f2',
  bank5Sha256: '59d35752b87eac8f3e550eb519f9b6ef3be8192b2099083444d4d4e9c54a1b2d',
  bank6Sha256: '2ccd7bfbab226348021bd254b0291ea75324db55d0a702dde2306f75bb0a57c1',
  bank7Sha256: '5db4bef5fb7b04b894683e92c19b7cd76d7446564a13281596af50862e709a7b',
  bank4Bytes: 9248,
  bank5Bytes: 904,
  propGeometryBytes: 636,
  playManifestSha256: '5cb99aa723329d621fc58ea06a2523643d0ebaf6260f0c84bfb16d80a69f76d8',
  playScriptSha256: '51c035dbe9030f27ef8937b50026049a9473dc1feadbd6b8669708397964737b',
  playScriptBytes: 39328,
  playCompiledBytes: 6732,
  playCompiledSha256: '3d194e3dd1c9e9c4c776a70d8495703c8d84ebfb030cae9247049aaa12edad66',
  playBsromSha256: '30209d5825982f10badd4140ebe400c25c43d3933d57c10ded8fe114e2ced1fd',
  playBsromBytes: 168324,
  entityTextureBytes: 21568,
  entityTextureSha256: 'e7c73aa8df9153b60c199ec8a98d2a8d7549749dcc49004f98c690aeb53a7c20',
  entityGeometryBytes: 858,
  entityGeometrySha256: '5088e0c94a1eb0d77cd6538fcf498c40f1eff84e93ee939644fb28cf89b5a021',
  entityTableBytes: 856,
  entityTableSha256: '9689c790e1a5e550c319a31eec7dbd5542c45c310a29c16d50b36d9b4a2e7aee',
  entityPackageBytes: 1714,
  entityPackageSha256: 'badde6c73f0b0b120586fe2aec101914cde1977afcc3949e22ef6f795e9b6c66',
  entityRecordBytes: 8,
  entityStateBytes: 107,
  entityViewSha256: 'f4bfc603b389fe214195a25b4c35363c094f0a22811dbd897e7ab2127cf6c699',
  entityViewBytes: 2829,
  entityViewCompiledBytes: 566,
  entityViewCompiledSha256: 'a6d45dc55a17c975c87ce54713e60420659bef0e88adf0fb2af6611d8c2ee771',
});

const FROZEN_BANK_SPECS = Object.freeze([
  [0, 31624, EXPECTED.bank0Sha256],
  [1, 29040, EXPECTED.bank1Sha256],
  [2, 12796, EXPECTED.bank2Sha256],
  [3, 1372, EXPECTED.bank3Sha256],
]);

const ENTITY_TEXTURE_SPECS = Object.freeze([
  Object.freeze({ key: 'yellowCoin', offset: 0, length: 1800, width: 32, height: 32, headerByte0: 131, colorKey: 255, blockSha256: '8f9562d4d1f0615b2e8b37b23d235f9d495a26531bb48cb79d4e620398eccef7' }),
  Object.freeze({ key: 'redCoin', offset: 1800, length: 1800, width: 32, height: 32, headerByte0: 131, colorKey: 255, blockSha256: '8043022da3d1aaf2da0f3989581bff42f545cf8d9d46d3461a2cfed94b94847e' }),
  Object.freeze({ key: 'bobomb', offset: 3600, length: 4872, width: 64, height: 64, headerByte0: 131, colorKey: 255, blockSha256: '1b7e3ab8baf10fdca54fbd94a1fe8bbe653f3c210fb27a3975b3f7fc4568e33b' }),
  Object.freeze({ key: 'goomba', offset: 8472, length: 1800, width: 32, height: 32, headerByte0: 3, colorKey: null, blockSha256: '617a7a13edcabdec3237d1fe8b401573f94042e1ba7f95f82a6dbb5288d1dc6e' }),
  Object.freeze({ key: 'breakableBox', offset: 10272, length: 1800, width: 32, height: 32, headerByte0: 3, colorKey: null, blockSha256: 'ec5900e2288cffbc54e0205b9cd6f17a21a91c6bce6f29d2b4d718745a4abef2' }),
  Object.freeze({ key: 'oneUp', offset: 12072, length: 2824, width: 32, height: 64, headerByte0: 131, colorKey: 255, blockSha256: '7fb554e14968cc90d78880ec50d4c40295260a0260631b33fa8d5e5a42aa321f' }),
  Object.freeze({ key: 'heart', offset: 14896, length: 1800, width: 32, height: 32, headerByte0: 131, colorKey: 255, blockSha256: 'ecb0e8f0e22f286f5eff644621946e6e78ec02d301212f7262a722e70b0aa8ad' }),
  Object.freeze({ key: 'star', offset: 16696, length: 4872, width: 64, height: 64, headerByte0: 131, colorKey: 255, blockSha256: '8b4effb91d3c9e417d6bdb5cda6cb56bc287b454ef218939b1157261a604cb58' }),
]);

const EXPECTED_PICK = Object.freeze({
  yellowCoin: Object.freeze({ radiusRaw: 18, heightRaw: 32 }),
  redCoin: Object.freeze({ radiusRaw: 20, heightRaw: 35 }),
  bobomb: Object.freeze({ radiusRaw: 30, heightRaw: 68 }),
  goomba: Object.freeze({ radiusRaw: 32, heightRaw: 80 }),
  breakableBox: Object.freeze({ radiusRaw: 58, heightRaw: 100 }),
  oneUp: Object.freeze({ radiusRaw: 16, heightRaw: 60 }),
  heart: Object.freeze({ radiusRaw: 26, heightRaw: 50 }),
  star: Object.freeze({ radiusRaw: 44, heightRaw: 100 }),
});

const EXPECTED_COUNTS = Object.freeze({
  yellowCoin: 68,
  redCoin: 8,
  bobomb: 12,
  goomba: 11,
  breakableBox: 5,
  oneUp: 1,
  heart: 1,
  star: 1,
});

const EXPECTED_ENTITY_RULES = Object.freeze({
  yellowCoin: { pickup: 'player overlap; coins += 1; state cleared' },
  redCoin: { pickup: 'player overlap; redCoins += 1; state cleared; 8 triggers hidden red-coin star' },
  bobomb: { stomp: 'falling player above base defeats -> +1 coin; side contact damages health with 30-frame invulnerability' },
  goomba: { stomp: 'falling player above base defeats -> +1 coin; side contact damages health with 30-frame invulnerability' },
  breakableBox: { break: 'falling player above base; small or param 1 -> +3 coins, param 2 -> +5; state cleared' },
  oneUp: { pickup: 'lives += 1; state cleared' },
  heart: { pickup: 'health = min(8, health + 4); state cleared' },
  star: { pickup: 'stars += 1; state cleared' },
  hiddenRedCoinStar: { pickup: 'visible/collectible when 8 red coins collected; +1 star' },
});

const EXPECTED_ENTITY_DEFERRED = Object.freeze([
  'yellow_coin_spin_animation',
  'bobomb_fuse_chase_explosion',
  'goomba_walk_animation',
  'hidden_star_trigger_puzzle',
  'hidden_1up_triggers',
  'item_spawn_from_boxes',
  'particles',
]);

const EXPECTED_VIEW_CAMERA = Object.freeze({
  xRaw: 0, yRaw: 112, zRaw: 860, yaw: 128, pitch: 0, fov: 65,
});

const EXPECTED_VIEW_SHOWCASE = Object.freeze([
  Object.freeze({ key: 'yellowCoin', slot: 0, xRaw: -240, yRaw: 24, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'redCoin', slot: 1, xRaw: -150, yRaw: 24, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'bobomb', slot: 2, xRaw: -40, yRaw: 10, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'goomba', slot: 3, xRaw: 80, yRaw: 10, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'breakableBox', slot: 4, xRaw: 210, yRaw: 0, zRaw: 0, mode: 'mesh' }),
  Object.freeze({ key: 'oneUp', slot: 5, xRaw: -210, yRaw: 130, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'heart', slot: 6, xRaw: -80, yRaw: 130, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'star', slot: 7, xRaw: 80, yRaw: 125, zRaw: 0, mode: 'billb' }),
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
function u16(v) {
  const x = Math.round(v);
  return ((x % 65536) + 65536) % 65536;
}
function padBank(raw, byteLen) {
  const padded = Buffer.alloc(byteLen);
  if (raw) Buffer.from(raw).copy(padded, 0, 0, Math.min(raw.length, byteLen));
  return padded;
}
function countMatches(source, re) {
  return (source.match(re) || []).length;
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
function encodeEntityRecord(r) {
  const buf = Buffer.alloc(ENTITY_RECORD_BYTES);
  buf.writeInt16LE(r.x, 0);
  buf.writeInt16LE(r.y, 2);
  buf.writeInt16LE(r.z, 4);
  buf[6] = r.param & 255;
  buf[7] = r.flags & 255;
  return buf;
}

async function main() {
  const mapManifestPath = path.join(ASSETS_DIR, 'bobomb_map.manifest.json');
  const mapBsromPath = path.join(ASSETS_DIR, 'bobomb_map.bsrom');
  if (!fs.existsSync(mapManifestPath) || !fs.existsSync(mapBsromPath)) {
    console.log('SKIP bobomb entities (frozen Bob-omb map artifacts not present)');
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

  const reachabilityPath = path.join(ASSETS_DIR, DEFAULT_REACHABILITY_FILE);
  ok(fs.existsSync(reachabilityPath), 'reachability JSON exists');
  const reachabilityText = fs.existsSync(reachabilityPath) ? fs.readFileSync(reachabilityPath, 'utf8') : '';
  eq(sha256(Buffer.from(reachabilityText, 'utf8')), EXPECTED.reachabilitySha256, 'reachability JSON hash unchanged');
  const reachability = reachabilityText ? JSON.parse(reachabilityText) : {};
  eq(reachability.validation.allOk, true, 'reachability routes remain valid');

  // ================================================= Stage 7 Tier 2 artifacts
  const playManifestPath = path.join(ASSETS_DIR, DEFAULT_PLAY_MANIFEST);
  const playScriptPath = path.join(ASSETS_DIR, 'bobomb_play.bs');
  const playBsromPath = path.join(ASSETS_DIR, 'bobomb_play.bsrom');
  const entitiesViewPath = path.join(ASSETS_DIR, DEFAULT_ENTITIES_VIEW_FILE);
  for (const [label, filePath] of [
    ['play manifest', playManifestPath],
    ['play script', playScriptPath],
    ['play BSROM', playBsromPath],
    ['entity view script', entitiesViewPath],
  ]) {
    ok(fs.existsSync(filePath), `Stage 7 Tier 2 ${label} exists: ${path.basename(filePath)}`);
  }
  if (![playManifestPath, playScriptPath, playBsromPath, entitiesViewPath].every((p) => fs.existsSync(p))) {
    console.error('FAIL bobomb entities');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }

  const playManifestText = fs.readFileSync(playManifestPath, 'utf8');
  const playManifest = JSON.parse(playManifestText);
  const playScript = fs.readFileSync(playScriptPath, 'utf8');
  const bsromText = fs.readFileSync(playBsromPath, 'utf8');
  const entitiesViewSource = fs.readFileSync(entitiesViewPath, 'utf8');

  eq(sha256(Buffer.from(playManifestText, 'utf8')), EXPECTED.playManifestSha256, 'play manifest file hash');
  eq(sha256(Buffer.from(playScript, 'utf8')), EXPECTED.playScriptSha256, 'play script file hash');
  eq(sha256(Buffer.from(bsromText, 'utf8')), EXPECTED.playBsromSha256, 'play BSROM file hash');
  eq(Buffer.byteLength(bsromText, 'utf8'), EXPECTED.playBsromBytes, 'play BSROM file bytes');
  eq(sha256(Buffer.from(entitiesViewSource, 'utf8')), EXPECTED.entityViewSha256, 'entity view script file hash');
  eq(Buffer.byteLength(entitiesViewSource, 'utf8'), EXPECTED.entityViewBytes, 'entity view script file bytes');

  const compiled = await assembleBscript(playScript);
  eq(compiled.bytes.length, EXPECTED.playCompiledBytes, 'play compiled byte count');
  eq(sha256(Buffer.from(compiled.bytes)), EXPECTED.playCompiledSha256, 'play compiled hash');
  eq(compiled.bits.replace(/\n/g, '').length, compiled.bytes.length * 8, 'play compiled bit count matches bytes');

  // ================================================= manifest basics and files
  eq(playManifest.schema, 'bssembler-bobomb-play-manifest', 'play manifest schema');
  eq(playManifest.version, 5, 'play manifest version 5');
  eq(playManifest.generator, 'tools/build-bobomb-play.mjs', 'play manifest generator');
  eqJson(playManifest.files, EXPECTED.playFiles, 'play manifest file table includes entity view script');
  eqJson(Object.values(playManifest.files).slice().sort(), EXPECTED.playFileList.slice().sort(), 'play manifest file values');

  eq(playManifest.script.file, 'bobomb_play.bs', 'play manifest script file');
  eq(playManifest.script.sha256, EXPECTED.playScriptSha256, 'play manifest script hash matches file');
  eq(playManifest.script.scriptBytes, EXPECTED.playScriptBytes, 'play manifest script bytes');
  eq(playManifest.script.compiledBytes, EXPECTED.playCompiledBytes, 'play manifest compiled bytes');
  eq(playManifest.script.compiledSha256, EXPECTED.playCompiledSha256, 'play manifest compiled hash');
  eq(playManifest.script.fixedStepHz, 30, 'play manifest fixed step 30 Hz');

  eq(playManifest.source.mapManifestSha256, EXPECTED.mapManifestSha256, 'play manifest source map manifest hash');
  eq(playManifest.source.mapBsromSha256, EXPECTED.mapBsromSha256, 'play manifest source map BSROM hash');
  eq(playManifest.source.reachabilitySha256, EXPECTED.reachabilitySha256, 'play manifest source reachability hash');
  eq(playManifest.source.frozenStage0To5Preserved, true, 'play manifest preserves frozen Stage 0-5 artifacts');
  eq(playManifest.source.entitySource.module, 'tools/sm64/entity-props.mjs', 'play manifest entity source module');
  eq(playManifest.source.entitySource.tablesModule, 'tools/sm64/entity-tables.mjs', 'play manifest entity source tables module');
  eq(playManifest.source.entitySource.schema, 'bssembler-bobomb-actor-entities', 'play manifest entity source schema');
  eq(playManifest.source.entitySource.version, 1, 'play manifest entity source version');

  // ================================================= BSROM banks 0-9
  eq(playManifest.bsrom.file, 'bobomb_play.bsrom', 'BSROM manifest file');
  eq(playManifest.bsrom.format, 'BSROM 1', 'BSROM manifest format');
  eq(playManifest.bsrom.bytes, EXPECTED.playBsromBytes, 'BSROM manifest bytes');
  eq(playManifest.bsrom.sha256, EXPECTED.playBsromSha256, 'BSROM manifest hash');
  eq(playManifest.bsrom.banks, 10, 'BSROM manifest bank count 10');
  eqJson(playManifest.bsrom.frozenBanksPreserved, [0, 1, 2, 3], 'BSROM frozen banks preserved');
  eq(playManifest.bsrom.propTextureBank, 4, 'BSROM propTextureBank');
  eq(playManifest.bsrom.propPackageBank, 5, 'BSROM propPackageBank');
  eq(playManifest.bsrom.playerTextureBank, 6, 'BSROM playerTextureBank');
  eq(playManifest.bsrom.playerGeometryBank, 7, 'BSROM playerGeometryBank');
  eq(playManifest.bsrom.entityTextureBank, ENTITY_TEXTURE_BANK, 'BSROM entityTextureBank');
  eq(playManifest.bsrom.entityGeometryBank, ENTITY_GEOMETRY_BANK, 'BSROM entityGeometryBank');
  eq(ENTITY_TEXTURE_BANK, 8, 'entity texture bank constant 8');
  eq(ENTITY_GEOMETRY_BANK, 9, 'entity geometry bank constant 9');

  const playBanks = parseBsromText(bsromText);
  eq(playBanks.size, 10, 'parsed play BSROM bank count');
  eqJson([...playBanks.keys()].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'parsed play BSROM bank ids');

  for (const [bank, byteLen, expectedHash] of FROZEN_BANK_SPECS) {
    eq(playManifest.bsrom.bankBytes[bank], byteLen, `BSROM manifest bank ${bank} bytes`);
    eq(playManifest.bsrom.bankHashes[bank], expectedHash, `BSROM manifest bank ${bank} hash`);
    const raw = playBanks.get(bank);
    ok(raw && raw.length <= byteLen, `play BSROM bank ${bank} stored bytes <= declared`);
    const padded = padBank(raw, byteLen);
    const frozenPadded = padBank(mapAssets.banks.get(bank), byteLen);
    ok(padded.equals(frozenPadded), `play BSROM bank ${bank} padded bytes identical to frozen map bank`);
    eq(sha256(padded), expectedHash, `play BSROM bank ${bank} padded hash`);
  }

  eq(playManifest.bsrom.bankBytes[4], EXPECTED.bank4Bytes, 'BSROM Bank 4 byte length unchanged');
  eq(playManifest.bsrom.bankHashes[4], EXPECTED.bank4Sha256, 'BSROM Bank 4 hash unchanged');
  eq(playManifest.bsrom.bankBytes[5], EXPECTED.bank5Bytes, 'BSROM Bank 5 byte length unchanged');
  eq(playManifest.bsrom.bankHashes[5], EXPECTED.bank5Sha256, 'BSROM Bank 5 hash unchanged');
  eq(playManifest.bsrom.bankBytes[6], 8968, 'BSROM Bank 6 byte length unchanged');
  eq(playManifest.bsrom.bankHashes[6], EXPECTED.bank6Sha256, 'BSROM Bank 6 hash unchanged');
  eq(playManifest.bsrom.bankBytes[7], 7122, 'BSROM Bank 7 byte length unchanged');
  eq(playManifest.bsrom.bankHashes[7], EXPECTED.bank7Sha256, 'BSROM Bank 7 hash unchanged');
  const bank4 = padBank(playBanks.get(4), EXPECTED.bank4Bytes);
  const bank5 = padBank(playBanks.get(5), EXPECTED.bank5Bytes);
  eq(sha256(bank4), EXPECTED.bank4Sha256, 'BSROM Bank 4 padded hash');
  eq(sha256(bank5), EXPECTED.bank5Sha256, 'BSROM Bank 5 padded hash');

  // Prop package decode unchanged (BPRP header + geometry + table layout).
  eq(bank5.toString('ascii', 0, 4), 'BPRP', 'prop package magic unchanged');
  eq(bank5.readUInt16LE(4), 1, 'prop package version unchanged');
  eq(bank5.readUInt16LE(6), 0, 'prop package reserved unchanged');
  eq(playManifest.propPackage.bytes, EXPECTED.bank5Bytes, 'propPackage manifest bytes unchanged');
  eq(playManifest.propPackage.sha256, EXPECTED.bank5Sha256, 'propPackage manifest hash unchanged');
  eq(playManifest.propPackage.geometry.offset, 8, 'propPackage geometry offset unchanged');
  eq(playManifest.propPackage.geometry.bytes, EXPECTED.propGeometryBytes, 'propPackage geometry bytes unchanged');
  const propPackage = playManifest.propPackage;
  eq(sha256(bank5.subarray(propPackage.geometry.offset, propPackage.geometry.endOffset)),
    propPackage.geometry.sha256, 'propPackage geometry slice hash unchanged');
  const propTableSpecs = [
    ['bubbleTrees', 6, 17], ['signposts', 8, 13], ['warps', 6, 5],
    ['chainChompGate', 8, 1], ['grateHalves', 8, 2],
  ];
  let propCursor = propPackage.geometry.endOffset;
  for (const [name, recordBytes, count] of propTableSpecs) {
    const t = propPackage.tables[name];
    ok(!!t, `propPackage table ${name} present`);
    if (!t) continue;
    eq(t.recordBytes, recordBytes, `propPackage table ${name} recordBytes unchanged`);
    eq(t.count, count, `propPackage table ${name} count unchanged`);
    eq(t.offset, propCursor, `propPackage table ${name} offset unchanged`);
    eq(sha256(bank5.subarray(t.offset, t.endOffset)), t.sha256, `propPackage table ${name} hash unchanged`);
    propCursor = t.endOffset;
  }
  eq(propCursor, EXPECTED.bank5Bytes, 'propPackage tables end at package end unchanged');
  eq(bank5.readInt16LE(propPackage.tables.chainChompGate.offset), -728, 'propPackage chainChompGate x unchanged');
  eq(bank5.readInt16LE(propPackage.tables.chainChompGate.offset + 2), 384, 'propPackage chainChompGate y unchanged');
  eq(bank5.readInt16LE(propPackage.tables.chainChompGate.offset + 4), 223, 'propPackage chainChompGate z unchanged');
  eq(bank5.readUInt8(propPackage.tables.chainChompGate.offset + 6), 24, 'propPackage chainChompGate yaw unchanged');
  eqJson(playManifest.collisionDatasetsUsed, [0, 4], 'collision datasets remain [0,4]');
  eq(countMatches(playScript, /^coldef\(/gm), 2, 'play script COLDEF count remains 2');

  // ================================================= entity assets loader
  const entityAssets = loadEntityAssets({ mapManifest });
  const entityAssets2 = loadEntityAssets({ mapManifest });
  eq(entityAssets.schema, 'bssembler-bobomb-actor-entities', 'entity assets schema');
  eq(entityAssets.version, 1, 'entity assets version 1');
  ok(!!entityAssets.sources && entityAssets.sources.romSha1 === mapManifest.source.rom.sha1,
    'entity assets ROM SHA-1 matches map manifest source ROM');
  eqJson(entityAssets2.entityTypes, entityAssets.entityTypes, 'entity assets deterministic entityTypes');
  eqJson(entityAssets2.textureManifest, entityAssets.textureManifest, 'entity assets deterministic textureManifest');
  eqJson(entityAssets2.geometryLayout, entityAssets.geometryLayout, 'entity assets deterministic geometryLayout');
  eqJson(entityAssets2.counts, entityAssets.counts, 'entity assets deterministic counts');
  eq(sha256(Buffer.from(entityAssets2.textureBank)), sha256(Buffer.from(entityAssets.textureBank)),
    'entity assets deterministic texture bank hash');
  eq(sha256(Buffer.from(entityAssets2.geometryPayload)), sha256(Buffer.from(entityAssets.geometryPayload)),
    'entity assets deterministic geometry payload hash');

  eqJson(Object.keys(ENTITY_TYPES), [...ENTITY_TABLE_KEYS], 'ENTITY_TYPES keys match entity table keys/order');
  eq(ENTITY_TABLE_KEYS.length, 8, 'entity table key count 8');
  eqJson(ENTITY_TABLE_KEYS, ['yellowCoin', 'redCoin', 'bobomb', 'goomba', 'breakableBox', 'oneUp', 'heart', 'star'],
    'entity table key order');
  eq(ENTITY_RECORD_BYTES, 8, 'entity record bytes constant 8');
  for (const key of ENTITY_TABLE_KEYS) {
    const meta = ENTITY_TYPES[key];
    ok(!!meta, `ENTITY_TYPES has ${key}`);
    if (!meta) continue;
    eqJson(meta.typeKeys, entityAssets.entityTypes[key].typeKeys, `ENTITY_TYPES ${key} typeKeys`);
    eq(meta.typeKey, entityAssets.entityTypes[key].typeKey, `ENTITY_TYPES ${key} typeKey`);
    eq(meta.typeId, entityAssets.entityTypes[key].typeId, `ENTITY_TYPES ${key} typeId`);
    eq(meta.drawMode, entityAssets.entityTypes[key].drawMode, `ENTITY_TYPES ${key} drawMode`);
    eq(meta.widthRaw, entityAssets.entityTypes[key].widthRaw, `ENTITY_TYPES ${key} widthRaw`);
    eq(meta.heightRaw, entityAssets.entityTypes[key].heightRaw, `ENTITY_TYPES ${key} heightRaw`);
    eq(meta.pickRadiusRaw, EXPECTED_PICK[key].radiusRaw, `ENTITY_TYPES ${key} pickRadiusRaw`);
    eq(meta.pickHeightRaw, EXPECTED_PICK[key].heightRaw, `ENTITY_TYPES ${key} pickHeightRaw`);
    eqJson(meta.pick, { ...EXPECTED_PICK[key], yOffsetRaw: 0 }, `ENTITY_TYPES ${key} pick metadata`);
    const loadedMeta = entityAssets.entityTypes[key];
    const loadedBlock = entityAssets.textureManifest.find((b) => b.key === key);
    const loadedLayout = entityAssets.geometryLayout[key];
    ok(!!loadedMeta.texture && loadedMeta.texture.bank === ENTITY_TEXTURE_BANK &&
      loadedMeta.texture.offset === loadedBlock.offset && loadedMeta.texture.length === loadedBlock.length &&
      loadedMeta.texture.width === loadedBlock.width && loadedMeta.texture.height === loadedBlock.height &&
      loadedMeta.texture.blockSha256 === loadedBlock.blockSha256,
      `entity assets ${key} texture metadata matches block`);
    ok(!!loadedMeta.geometry && loadedMeta.geometry.bank === ENTITY_GEOMETRY_BANK &&
      loadedMeta.geometry.sha256 === entityAssets.geometrySha256 &&
      loadedMeta.geometry.vertexOffset === loadedLayout.vertexOffset &&
      loadedMeta.geometry.triangleOffset === loadedLayout.triangleOffset &&
      loadedMeta.geometry.uvOffset === loadedLayout.uvOffset,
      `entity assets ${key} geometry metadata matches layout`);
  }

  // Texture bank 8.
  const entityTextureBank = Buffer.from(entityAssets.textureBank);
  eq(entityTextureBank.length, EXPECTED.entityTextureBytes, 'entity texture bank byte length');
  eq(sha256(entityTextureBank), EXPECTED.entityTextureSha256, 'entity texture bank SHA-256');
  eq(entityAssets.textureManifest.length, 8, 'entity texture manifest block count');
  let texCursor = 0;
  for (let i = 0; i < ENTITY_TEXTURE_SPECS.length; i++) {
    const spec = ENTITY_TEXTURE_SPECS[i];
    const block = entityAssets.textureManifest[i];
    ok(!!block, `entity texture block ${i} present`);
    if (!block) continue;
    eq(block.key, spec.key, `entity texture block ${i} key`);
    eq(block.offset, spec.offset, `entity texture block ${i} offset`);
    eq(block.length, spec.length, `entity texture block ${i} length`);
    eq(block.width, spec.width, `entity texture block ${i} width`);
    eq(block.height, spec.height, `entity texture block ${i} height`);
    eq(block.headerByte0, spec.headerByte0, `entity texture block ${i} header byte 0`);
    eq(block.colorKey, spec.colorKey, `entity texture block ${i} color key`);
    eq(block.blockSha256, spec.blockSha256, `entity texture block ${i} block hash`);
    ok(/^[0-9a-f]{64}$/.test(block.rgbaSha256), `entity texture block ${i} has rgbaSha256`);
    ok(Array.isArray(block.symbols) && block.symbols.length > 0, `entity texture block ${i} has symbols`);
    eq(block.offset, texCursor, `entity texture block ${i} contiguous offset`);
    const slice = entityTextureBank.subarray(block.offset, block.offset + block.length);
    eq(slice.length, block.length, `entity texture block ${i} lies inside bank 8`);
    eq(sha256(slice), spec.blockSha256, `entity texture block ${i} slice hash matches bank 8`);
    eq(slice[0], spec.headerByte0, `entity texture block ${i} raw header byte 0`);
    const parsed = AssetCore.parseTexpolyBlock(entityTextureBank, block.offset);
    ok(parsed && parsed.ok, `entity texture block ${i} parses with AssetCore.parseTexpolyBlock`);
    if (parsed && parsed.ok) {
      eq(parsed.bpp, 8, `entity texture block ${i} parsed bpp 8`);
      eq(parsed.mode, 3, `entity texture block ${i} parsed mode 3`);
      eq(parsed.width, spec.width, `entity texture block ${i} parsed width`);
      eq(parsed.height, spec.height, `entity texture block ${i} parsed height`);
      eq(parsed.transparentIndex ?? null, spec.colorKey, `entity texture block ${i} parsed transparentIndex`);
      eq(parsed.blockBytes, spec.length, `entity texture block ${i} parsed blockBytes`);
      if (spec.colorKey !== null) {
        let keyed = 0;
        for (const p of parsed.pixels) if (p === spec.colorKey) keyed++;
        eq(keyed, block.stats.transparentPixels, `entity texture block ${i} keyed texel count matches stats`);
      }
    }
    texCursor += block.length;
  }
  eq(texCursor, EXPECTED.entityTextureBytes, 'entity texture blocks cover bank 8 exactly');

  // Geometry payload in bank 9.
  const entityGeometry = Buffer.from(entityAssets.geometryPayload);
  eq(entityGeometry.length, EXPECTED.entityGeometryBytes, 'entity geometry payload byte length');
  eq(sha256(entityGeometry), EXPECTED.entityGeometrySha256, 'entity geometry payload SHA-256');
  eq(entityAssets.geometrySha256, EXPECTED.entityGeometrySha256, 'entity geometry loader sha256 field');
  let geomCursor = 0;
  let entityVertexTotal = 0;
  let entityTriangleTotal = 0;
  for (const key of ENTITY_TABLE_KEYS) {
    const l = entityAssets.geometryLayout[key];
    ok(!!l, `entity geometry layout ${key} present`);
    if (!l) continue;
    const meta = entityAssets.entityTypes[key];
    const isBox = key === 'breakableBox';
    const expectedVertices = isBox ? 24 : 4;
    const expectedTriangles = isBox ? 12 : 2;
    eq(l.vertexCount, expectedVertices, `entity geometry ${key} vertexCount`);
    eq(l.triangleCount, expectedTriangles, `entity geometry ${key} triangleCount`);
    eq(l.vertexCount, meta.vertexCount, `entity geometry ${key} matches entityTypes vertexCount`);
    eq(l.triangleCount, meta.triangleCount, `entity geometry ${key} matches entityTypes triangleCount`);
    eq(l.vertexOffset, geomCursor, `entity geometry ${key} sequential vertexOffset`);
    eq(l.triangleOffset, l.vertexOffset + l.vertexBytes, `entity geometry ${key} triangleOffset after vertices`);
    ok(l.triangleOffset % 2 === 0, `entity geometry ${key} even triangleOffset`);
    eq(l.vertexBytes, l.vertexCount * 6, `entity geometry ${key} vertexBytes`);
    eq(l.triangleBytes, l.triangleCount * 9, `entity geometry ${key} triangleBytes`);
    ok(l.uvOffset >= l.triangleOffset + l.triangleBytes && l.uvOffset % 2 === 0,
      `entity geometry ${key} uvOffset after aligned triangles`);
    eq(l.uvBytes, l.triangleCount * 12, `entity geometry ${key} uvBytes`);
    eq(l.endOffset, l.uvOffset + l.uvBytes, `entity geometry ${key} endOffset`);
    ok(l.endOffset <= entityGeometry.length, `entity geometry ${key} fits in geometry payload`);
    geomCursor = l.endOffset;
    entityVertexTotal += l.vertexCount;
    entityTriangleTotal += l.triangleCount;
  }
  eq(geomCursor, EXPECTED.entityGeometryBytes, 'entity geometry layout ends at payload end');
  eq(entityVertexTotal, 52, 'entity geometry total vertex count');
  eq(entityTriangleTotal, 26, 'entity geometry total triangle count');
  eq(entityAssets.geometryLayout.yellowCoin.vertexOffset, 0, 'yellowCoin geometry vertexOffset');
  eq(entityAssets.geometryLayout.yellowCoin.endOffset, 66, 'yellowCoin geometry endOffset');
  eq(entityAssets.geometryLayout.breakableBox.vertexOffset, 264, 'breakableBox geometry vertexOffset');
  eq(entityAssets.geometryLayout.breakableBox.endOffset, 660, 'breakableBox geometry endOffset');
  eq(entityAssets.geometryLayout.star.endOffset, 858, 'star geometry endOffset');

  // Bank 8/9 in BSROM match loader bytes/hashes.
  eq(playManifest.bsrom.bankBytes[8], EXPECTED.entityTextureBytes, 'BSROM bank 8 declared bytes');
  eq(playManifest.bsrom.bankHashes[8], EXPECTED.entityTextureSha256, 'BSROM bank 8 hash');
  eq(playManifest.bsrom.bankBytes[9], EXPECTED.entityPackageBytes, 'BSROM bank 9 declared bytes');
  eq(playManifest.bsrom.bankHashes[9], EXPECTED.entityPackageSha256, 'BSROM bank 9 hash');
  const bank8 = padBank(playBanks.get(8), EXPECTED.entityTextureBytes);
  const bank9 = padBank(playBanks.get(9), EXPECTED.entityPackageBytes);
  ok(bank8.equals(entityTextureBank), 'BSROM bank 8 equals loadEntityAssets textureBank');
  eq(sha256(bank8), EXPECTED.entityTextureSha256, 'BSROM bank 8 hash matches loader');
  eq(sha256(bank9), EXPECTED.entityPackageSha256, 'BSROM bank 9 padded hash');

  // ================================================= entity placement tables
  const entityTables = buildEntityPlacementTables(mapManifest);
  const entityTables2 = buildEntityPlacementTables(mapManifest);
  eq(entityTables.schema, 'bssembler-bobomb-entity-tables', 'entity tables schema');
  eq(entityTables.version, 1, 'entity tables version 1');
  eq(entityTables.recordBytes, ENTITY_RECORD_BYTES, 'entity tables recordBytes');
  eqJson(entityTables.keys, [...ENTITY_TABLE_KEYS], 'entity tables keys');
  eqJson(entityTables2.tableList, entityTables.tableList, 'entity tables deterministic tableList');
  ok(Buffer.from(entityTables2.bytes).equals(Buffer.from(entityTables.bytes)), 'entity tables deterministic bytes');
  eq(entityTables.totalRecords, 107, 'entity tables total records 107');
  eq(entityTables.stateBytes, 107, 'entity tables state bytes 107');
  eq(entityTables.bytes.length, EXPECTED.entityTableBytes, 'entity tables byte length 856');
  eq(entityTables.bytesSha256, EXPECTED.entityTableSha256, 'entity tables SHA-256');
  eq(sha256(Buffer.from(entityTables.bytes)), EXPECTED.entityTableSha256, 'entity tables bytes SHA-256');
  eq(entityTables.tableList.length, 8, 'entity tables tableList length');

  const entityTableBytes = Buffer.from(entityTables.bytes);
  const combinedEntityBank9 = Buffer.concat([entityGeometry, entityTableBytes]);
  eq(combinedEntityBank9.length, EXPECTED.entityPackageBytes, 'combined bank 9 length 1714');
  eq(sha256(combinedEntityBank9), EXPECTED.entityPackageSha256, 'combined bank 9 SHA-256');
  ok(bank9.equals(combinedEntityBank9), 'BSROM bank 9 equals geometry payload + entity table bytes');
  ok(bank9.subarray(0, entityGeometry.length).equals(entityGeometry), 'BSROM bank 9 geometry slice equals loader payload');
  ok(bank9.subarray(entityGeometry.length).equals(entityTableBytes), 'BSROM bank 9 trailing slice equals entity table bytes');

  // Manifest entityTextures / entityGeometry / package fields.
  eq(playManifest.entityTextures.bank, ENTITY_TEXTURE_BANK, 'manifest entityTextures bank');
  eq(playManifest.entityTextures.bytes, EXPECTED.entityTextureBytes, 'manifest entityTextures bytes');
  eq(playManifest.entityTextures.count, 8, 'manifest entityTextures count');
  eqJson(playManifest.entityTextures.blocks, entityAssets.textureManifest, 'manifest entityTextures blocks match loader');
  eq(playManifest.entityGeometry.bank, ENTITY_GEOMETRY_BANK, 'manifest entityGeometry bank');
  eq(playManifest.entityGeometry.bytes, EXPECTED.entityGeometryBytes, 'manifest entityGeometry bytes');
  eq(playManifest.entityGeometry.sha256, EXPECTED.entityGeometrySha256, 'manifest entityGeometry sha256');
  eqJson(playManifest.entityGeometry.layout, entityAssets.geometryLayout, 'manifest entityGeometry layout matches loader');
  eq(playManifest.entityGeometry.tableOffset, EXPECTED.entityGeometryBytes, 'manifest entityGeometry tableOffset 858');
  eq(playManifest.entityGeometry.tableBytes, EXPECTED.entityTableBytes, 'manifest entityGeometry tableBytes 856');
  eq(playManifest.entityGeometry.packageBytes, EXPECTED.entityPackageBytes, 'manifest entityGeometry packageBytes 1714');
  eq(playManifest.entityGeometry.packageSha256, EXPECTED.entityPackageSha256, 'manifest entityGeometry packageSha256');
  eq(playManifest.entityTables.recordBytes, ENTITY_RECORD_BYTES, 'manifest entityTables recordBytes');
  eq(playManifest.entityTables.stateBase, 60594, 'manifest entityTables stateBase');
  eq(playManifest.entityTables.stateBytes, EXPECTED.entityStateBytes, 'manifest entityTables stateBytes');
  eq(playManifest.entityTables.bytes, EXPECTED.entityTableBytes, 'manifest entityTables bytes');
  eq(playManifest.entityTables.sha256, EXPECTED.entityTableSha256, 'manifest entityTables sha256');
  eqJson(playManifest.entityTables.list, entityTables.tableList, 'manifest entityTables list matches built tableList');

  // Table list invariants + manifest records decode to exact table bytes.
  let tableOffsetCursor = 0;
  let stateOffsetCursor = 0;
  for (let i = 0; i < ENTITY_TABLE_KEYS.length; i++) {
    const key = ENTITY_TABLE_KEYS[i];
    const built = entityTables.tables[key];
    const listEntry = entityTables.tableList[i];
    const mListEntry = playManifest.entityTables.list[i];
    const mTable = playManifest.entities.tables[key];
    ok(!!built && !!listEntry && !!mListEntry && !!mTable, `entity table ${key} present in built + manifest`);
    if (!built || !listEntry || !mListEntry || !mTable) continue;
    eq(listEntry.key, key, `entity table ${key} list key/order`);
    eq(listEntry.offset, tableOffsetCursor, `entity table ${key} sequential offset`);
    eq(listEntry.bytes, EXPECTED_COUNTS[key] * ENTITY_RECORD_BYTES, `entity table ${key} bytes`);
    eq(listEntry.recordBytes, ENTITY_RECORD_BYTES, `entity table ${key} recordBytes`);
    eq(listEntry.count, EXPECTED_COUNTS[key], `entity table ${key} count`);
    eq(listEntry.stateOffset, stateOffsetCursor, `entity table ${key} sequential stateOffset`);
    eq(listEntry.bytes, listEntry.count * listEntry.recordBytes, `entity table ${key} bytes = count*recordBytes`);
    eq(sha256(entityTableBytes.subarray(listEntry.offset, listEntry.offset + listEntry.bytes)), listEntry.sha256,
      `entity table ${key} hash matches bytes slice`);
    eqJson(mListEntry, listEntry, `entity table ${key} manifest list entry matches built`);
    eq(mTable.tableOffset, listEntry.offset, `entity table ${key} manifest tableOffset`);
    eq(mTable.stateOffset, listEntry.stateOffset, `entity table ${key} manifest stateOffset`);
    eq(mTable.recordBytes, ENTITY_RECORD_BYTES, `entity table ${key} manifest recordBytes`);
    eq(mTable.count, EXPECTED_COUNTS[key], `entity table ${key} manifest count`);
    eq(mTable.sha256, listEntry.sha256, `entity table ${key} manifest sha256`);
    eq(mTable.records.length, listEntry.count, `entity table ${key} manifest record count`);

    let allInt16 = true;
    let bytesOk = true;
    const encodedParts = [];
    for (const r of mTable.records) {
      if (!Number.isInteger(r.x) || !Number.isInteger(r.y) || !Number.isInteger(r.z) ||
          r.x < -32768 || r.x > 32767 || r.y < -32768 || r.y > 32767 || r.z < -32768 || r.z > 32767) {
        allInt16 = false;
      }
      if (!Number.isInteger(r.param) || r.param < 0 || r.param > 255 ||
          !Number.isInteger(r.flags) || r.flags < 0 || r.flags > 255) {
        bytesOk = false;
      }
      if (!allInt16 || !bytesOk) continue;
      encodedParts.push(encodeEntityRecord(r));
    }
    ok(allInt16, `entity table ${key} coordinates fit int16`);
    ok(bytesOk, `entity table ${key} param/flags fit bytes`);
    const encoded = Buffer.concat(encodedParts);
    eq(encoded.length, listEntry.bytes, `entity table ${key} re-encoded length`);
    ok(encoded.equals(entityTableBytes.subarray(listEntry.offset, listEntry.offset + listEntry.bytes)),
      `entity table ${key} manifest records decode to exact table bytes`);
    ok(encoded.equals(built.data), `entity table ${key} manifest records equal built table data`);
    tableOffsetCursor += listEntry.bytes;
    stateOffsetCursor += listEntry.count;
  }
  eq(tableOffsetCursor, EXPECTED.entityTableBytes, 'all entity tables cover 856 bytes');
  eq(stateOffsetCursor, 107, 'all entity table state offsets cover 107 records');

  // Manifest/entity type metadata for each table.
  for (const key of ENTITY_TABLE_KEYS) {
    const mTable = playManifest.entities.tables[key];
    const meta = entityAssets.entityTypes[key];
    const built = entityTables.tables[key];
    eq(mTable.sourceTypeKey, meta.typeKey, `entities.tables ${key} sourceTypeKey`);
    eq(mTable.typeId, meta.typeId, `entities.tables ${key} typeId`);
    eq(mTable.textureKey, meta.textureKey, `entities.tables ${key} textureKey`);
    eq(mTable.drawMode, meta.drawMode, `entities.tables ${key} drawMode`);
    eq(mTable.widthRaw, meta.widthRaw, `entities.tables ${key} widthRaw`);
    eq(mTable.heightRaw, meta.heightRaw, `entities.tables ${key} heightRaw`);
    eq(mTable.pickRadiusRaw, EXPECTED_PICK[key].radiusRaw, `entities.tables ${key} pickRadiusRaw`);
    eq(mTable.pickHeightRaw, EXPECTED_PICK[key].heightRaw, `entities.tables ${key} pickHeightRaw`);
    eq(mTable.tableOffset, built.offset, `entities.tables ${key} tableOffset matches built`);
    eq(mTable.stateOffset, built.stateOffset, `entities.tables ${key} stateOffset matches built`);
    eq(mTable.recordBytes, ENTITY_RECORD_BYTES, `entities.tables ${key} recordBytes`);
    eq(mTable.count, built.count, `entities.tables ${key} count matches built`);
    eq(mTable.sha256, sha256(Buffer.from(built.data)), `entities.tables ${key} sha256 matches built data`);
  }

  // Selected placements / expansion counts from manifest and loader.
  eqJson(playManifest.entities.selectedFromPlacements, {
    yellowCoin: 14, redCoin: 8, bobomb: 12, goomba: 5,
    breakableBox: 5, oneUp: 1, heart: 1, star: 3,
  }, 'manifest selectedFromPlacements counts');
  eqJson(playManifest.entities.expansion.yellowCoins, {
    sourceRecords: 14, expandedRecords: 68, formations: 9, singles: 5,
  }, 'manifest yellow coin expansion counts (9 formations + 5 singles)');
  eqJson(playManifest.entities.expansion.goombas, {
    sourceRecords: 5, expandedRecords: 11, tripletSpawners: 3, singles: 2,
  }, 'manifest goomba expansion counts (3 triplet spawners + 2 singles)');
  eqJson(playManifest.entities.selectedFromPlacements, entityAssets.counts.selectedByType,
    'manifest selected counts match loadEntityAssets counts');
  eq(entityAssets.counts.yellowCoinFormations, 9, 'loader yellow coin formations 9');
  eq(entityAssets.counts.yellowCoinSingles, 5, 'loader yellow coin singles 5');
  eq(entityAssets.counts.goombaTripletSpawners, 3, 'loader goomba triplet spawners 3');
  eq(entityAssets.counts.goombaSingles, 2, 'loader goomba singles 2');
  eq(mapManifest.placements.filter((p) => p.typeKey === 'YELLOW_COIN').length, 14, 'map source yellow coin count 14');
  eq(mapManifest.placements.filter((p) => p.typeKey === 'GOOMBA').length, 5, 'map source goomba count 5');
  const yellowCoinSourceIndices = new Set(entityTables.tables.yellowCoin.records.map((r) => r.sourceIndex));
  eq(yellowCoinSourceIndices.size, 14, 'expanded yellow coins reference all 14 source placements');
  const goombaSourceIndices = new Set(entityTables.tables.goomba.records.map((r) => r.sourceIndex));
  eq(goombaSourceIndices.size, 5, 'expanded goombas reference all 5 source placements');

  // Breakable box flags / params.
  const boxRecords = entityTables.tables.breakableBox.records;
  eq(boxRecords.filter((r) => (r.flags & 1) === 1).length, 2, 'breakable boxes: 2 small flags');
  eq(boxRecords.filter((r) => r.param === 1).length, 1, 'breakable boxes: 1 param1 coin box');
  eq(boxRecords.filter((r) => r.param === 0 && (r.flags & 1) === 0).length, 2, 'breakable boxes: 2 param0 plain boxes');
  eqJson(boxRecords.find((r) => r.sourceIndex === 39), { x: 1870, y: 0, z: 3090, param: 0, flags: 1, sourceIndex: 39 },
    'breakable box placement 39 is small (flags=1)');
  eqJson(boxRecords.find((r) => r.sourceIndex === 84), { x: 1989, y: 0, z: 3314, param: 1, flags: 0, sourceIndex: 84 },
    'breakable box placement 84 is param1');
  eqJson(entityTables.tables.oneUp.records.map((r) => r.sourceIndex), [52], 'oneUp source placement 52');
  eqJson(entityTables.tables.heart.records.map((r) => r.sourceIndex), [26], 'heart source placement 26');
  eqJson(entityTables.tables.star.records.map((r) => r.sourceIndex), [113], 'star table hidden-star filtered to source 113');

  // Hidden star / hidden red-coin star / hidden 1-ups.
  eq(entityTables.hiddenStar.placementIndex, 112, 'hiddenStar placement index 112');
  eqJson(entityTables.hiddenStar.positionRawQ88, [3300, 500, 625], 'hiddenStar position');
  eq(entityTables.hiddenStar.param, 4, 'hiddenStar param 4');
  eq(entityTables.hiddenStar.triggerCount, 5, 'hiddenStar trigger count 5');
  eqJson(entityTables.hiddenStar.triggerIndices, [64, 69, 70, 71, 80], 'hiddenStar trigger indices');
  eq(entityTables.hiddenRedCoinStar.placementIndex, 111, 'hiddenRedCoinStar placement index 111');
  eqJson(entityTables.hiddenRedCoinStar.positionRawQ88, [3000, 500, 1200], 'hiddenRedCoinStar position');
  eq(entityTables.hiddenRedCoinStar.triggerCount, 8, 'hiddenRedCoinStar trigger count 8');
  eqJson(entityTables.hiddenOneUps, {
    count: 6, indices: [41, 42, 43, 44, 45, 53],
    note: 'Hidden 1-up trigger/pole spawners are deferred in Tier 2 runtime.',
  }, 'hidden 1-up metadata');
  ok(!entityTables.tables.star.records.some((r) => r.x === 3000 && r.z === 1200 || r.x === 3300 && r.z === 625),
    'hidden stars are not duplicated in the star table');
  eqJson(playManifest.entities.hiddenRedCoinStar, entityTables.hiddenRedCoinStar, 'manifest hiddenRedCoinStar matches tables');
  eqJson(playManifest.entities.hiddenStar, entityTables.hiddenStar, 'manifest hiddenStar matches tables');
  eqJson(playManifest.entities.hiddenOneUps, entityTables.hiddenOneUps, 'manifest hiddenOneUps matches tables');

  // Expansion geometry: horizontal ring, horizontal line, triplet spawner.
  const placement27 = mapManifest.placements.find((p) => p.index === 27);
  const placement28 = mapManifest.placements.find((p) => p.index === 28);
  const placement54 = mapManifest.placements.find((p) => p.index === 54);
  ok(!!placement27 && !!placement28 && !!placement54, 'source placements 27/28/54 present');
  if (placement27 && placement28 && placement54) {
    const ring = entityTables.tables.yellowCoin.records.filter((r) => r.sourceIndex === 27);
    eq(ring.length, 8, 'ring horizontal expands to 8 records');
    eqJson(ring.map((r) => ({
      x: r.x - placement27.positionRawQ88[0],
      y: r.y - placement27.positionRawQ88[1],
      z: r.z - placement27.positionRawQ88[2],
    })), [
      { x: 0, y: 0, z: 150 },
      { x: -106, y: 0, z: 106 },
      { x: -150, y: 0, z: 0 },
      { x: -106, y: 0, z: -106 },
      { x: 0, y: 0, z: -150 },
      { x: 106, y: 0, z: -106 },
      { x: 150, y: 0, z: 0 },
      { x: 106, y: 0, z: 106 },
    ], 'ring horizontal 8 records around center at ~150 raw radius');
    ok(ring.every((r) => Math.abs(Math.round(Math.hypot(
      r.x - placement27.positionRawQ88[0], r.z - placement27.positionRawQ88[2],
    )) - 150) <= 1), 'ring horizontal records sit ~150 raw from placement center');

    const line = entityTables.tables.yellowCoin.records.filter((r) => r.sourceIndex === 28);
    eq(line.length, 5, 'line horizontal expands to 5 records');
    eqJson(line.map((r) => ({
      x: r.x - placement28.positionRawQ88[0],
      y: r.y - placement28.positionRawQ88[1],
      z: r.z - placement28.positionRawQ88[2],
    })), [
      { x: 160, y: 0, z: 0 },
      { x: 80, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      { x: -80, y: 0, z: 0 },
      { x: -160, y: 0, z: 0 },
    ], 'line horizontal 5 records spacing 80 raw');
    ok(line.every((r, i) => i === 0 || Math.abs(Math.abs(r.x - line[i - 1].x) - 80) === 0),
      'line horizontal adjacent records spaced 80 raw');

    const triplet = entityTables.tables.goomba.records.filter((r) => r.sourceIndex === 54);
    eq(triplet.length, 3, 'triplet spawner expands to 3 records');
    eqJson(triplet.map((r) => ({
      x: r.x - placement54.positionRawQ88[0],
      y: r.y - placement54.positionRawQ88[1],
      z: r.z - placement54.positionRawQ88[2],
    })), [
      { x: -250, y: 0, z: 0 },
      { x: 125, y: 0, z: 217 },
      { x: 125, y: 0, z: -217 },
    ], 'triplet spawner 3 records around center');
    ok(triplet.every((r) => Math.round(Math.hypot(
      r.x - placement54.positionRawQ88[0], r.z - placement54.positionRawQ88[2],
    )) === 250), 'triplet spawner records at 250 raw radius');
    eq(entityTables.tables.goomba.records.filter((r) => r.sourceIndex === 3).length, 1, 'single goomba 3 one record');
    eq(entityTables.tables.goomba.records.filter((r) => r.sourceIndex === 4).length, 1, 'single goomba 4 one record');
  }

  // ================================================= bases / budget / slots
  eqJson(Object.keys(playManifest.bases).sort(), [
    'collisionBase', 'entityDataBase', 'entityStateBase', 'meshDataBase',
    'payloadBase', 'playerGeomBase', 'propBase', 'spawnBase',
  ], 'play manifest base fields include entity bases');
  eqJson(playManifest.bases, {
    payloadBase: 7168,
    collisionBase: 36352,
    spawnBase: 49152,
    propBase: 50688,
    playerGeomBase: 51712,
    entityDataBase: 58880,
    entityStateBase: 60594,
    meshDataBase: 6450,
  }, 'play manifest base values');
  eq(playManifest.bases.entityDataBase, 58880, 'base entityDataBase 58880');
  eq(playManifest.bases.entityStateBase, 60594, 'base entityStateBase 60594');
  eq(playManifest.bases.entityDataBase % 256, 0, 'entityDataBase 256-aligned');
  eq(playManifest.bases.entityStateBase,
    playManifest.bases.entityDataBase + playManifest.entityGeometry.packageBytes,
    'entityStateBase = entityDataBase + entity package bytes (geometry + tables)');
  eq(playManifest.bases.entityStateBase,
    playManifest.bases.entityDataBase + EXPECTED.entityGeometryBytes + EXPECTED.entityTableBytes,
    'entityStateBase = 58880 + 858 + 856 = 60594');

  const budget = playManifest.budget;
  eq(budget.limitBytes, 65536, 'budget limit 64 KB');
  eq(budget.programBytes, EXPECTED.playCompiledBytes, 'budget programBytes 6732');
  eq(budget.entityDataBase, 58880, 'budget entityDataBase');
  eq(budget.entityDataBytes, EXPECTED.entityPackageBytes, 'budget entityDataBytes 1714');
  eq(budget.entityTextureBytes, EXPECTED.entityTextureBytes, 'budget entityTextureBytes 21568');
  eq(budget.entityStateBase, 60594, 'budget entityStateBase');
  eq(budget.entityStateBytes, EXPECTED.entityStateBytes, 'budget entityStateBytes 107');
  eq(budget.runtimeReserveBytes, 4096, 'budget runtimeReserveBytes 4096');
  eq(budget.requiredBytes, 64690, 'budget requiredBytes 64690');
  eq(budget.headroomBytes, 846, 'budget headroomBytes 846');
  eq(budget.requiredBytes, budget.entityDataBase + budget.entityDataBytes + budget.runtimeReserveBytes,
    'requiredBytes = entity data end + runtime reserve');
  eq(budget.headroomBytes, 65536 - budget.requiredBytes, 'headroom = 65536 - required');
  eq(budget.ok, true, 'budget ok');
  ok(budget.requiredBytes <= 65536, 'required RAM fits 64 KB');
  ok(budget.programBytes <= playManifest.bases.payloadBase - 256, 'compiled program fits below payload base');

  const slotSummary = playManifest.slots;
  eq(slotSummary.limit, 32, 'slot limit 32');
  eq(slotSummary.used, 30, 'slot used 30');
  eqJson(slotSummary.free, [30, 31], 'slot free [30,31]');
  eqJson(slotSummary.entityRuntime, [ENTITY_RUNTIME_SLOT], 'slot entityRuntime [29]');
  eq(ENTITY_RUNTIME_SLOT, 29, 'ENTITY_RUNTIME_SLOT constant 29');
  const slotEntries = slotSummary.entries || [];
  eq(slotEntries.length, 30, 'slot entries count 30');
  eqJson(slotEntries.map((e) => e.runtimeSlot).sort((a, b) => a - b),
    Array.from({ length: 30 }, (_, i) => i), 'used runtime slots exactly 0..29 (30 distinct)');
  const entitySlotEntry = slotEntries.find((e) => e.runtimeSlot === 29);
  eqJson(entitySlotEntry, {
    runtimeSlot: 29,
    kind: 'entity-dynamic-slot',
    source: 'bank 9 entity geometry+tables + bank 8 entity textures (per-type TEXMESHDEF rebind)',
    model: 'tier2_core_entities',
  }, 'slot 29 entity dynamic slot entry');
  eq(playManifest.entities.runtimeSlot, 29, 'entities.runtimeSlot 29');
  eq(playManifest.entities.dynamicSlotRebind, true, 'entities.dynamicSlotRebind true');

  // Entities rules/deferred metadata.
  eqJson(playManifest.entities.rules, EXPECTED_ENTITY_RULES, 'entities.rules match expected rules');
  eqJson(playManifest.entities.deferred, EXPECTED_ENTITY_DEFERRED, 'entities.deferred list');
  eqJson(Object.keys(playManifest.entities.rules).slice().sort(), [
    'bobomb', 'breakableBox', 'goomba', 'heart', 'hiddenRedCoinStar',
    'oneUp', 'redCoin', 'star', 'yellowCoin',
  ], 'entities.rules keys');

  // Telemetry and controls.
  eqJson(playManifest.telemetry, {
    key: 80, count: 8,
    fields: ['xRaw', 'yRaw', 'zRaw', 'camYaw', 'onGround', 'vyRaw', 'respawns', 'groundHRaw'],
  }, 'P telemetry metadata unchanged');
  eqJson(playManifest.entityTelemetry, {
    key: 73, count: 8,
    fields: ['coins', 'redCoins', 'health', 'lives', 'invuln', 'stars', 'redStarCollected', 'redStarActive'],
  }, 'entityTelemetry key 73 with 8 fields');
  eq(playManifest.controls.entityTelemetry, 73, 'controls.entityTelemetry 73');
  eq(playManifest.controlsDoc.length, 11, 'controlsDoc has 11 entries');
  const iControl = playManifest.controlsDoc.find((c) => c.keys === 'I');
  eqJson(iControl, {
    keys: 'I', codes: [73],
    action: 'OUT16 entity interaction telemetry (8 values, Tier 2)',
    mode: 'edge',
  }, 'controlsDoc includes I entity telemetry');
  ok(playManifest.controlsDoc.some((c) => c.keys === 'P' && c.codes.includes(80)), 'controlsDoc still includes P telemetry');
  ok(playManifest.controlsDoc.every((c) => typeof c.action === 'string' && Array.isArray(c.codes) && c.codes.length > 0),
    'controlsDoc entries all have action/codes');

  // ================================================= generated play script
  ok(playScript.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 + medium-poly Mario playable slice (generated; do not edit by hand)\n'),
    'play script title header Stage 7 Tier 2');
  ok(playScript.includes('; 30 Hz fixed step: FPS16(30) + one SYN per frame.'), 'play script fixed 30 Hz comment');
  eq(countMatches(playScript, /^ramh16\(2048\)$/gm), 1, 'play script one ramh16(2048)');
  eq(countMatches(playScript, /^oclk\(1\)$/gm), 1, 'play script one oclk(1)');
  eq(countMatches(playScript, /^fps16\(30\)$/gm), 1, 'play script one fps16(30)');
  eq(countMatches(playScript, /^syn\(\)$/gm), 1, 'play script one syn()');
  eq(countMatches(playScript, /^jmp\(to:frame\)$/gm), 1, 'play script one frame loop jump');
  eq(countMatches(playScript, /^ext\(\)$/gm), 1, 'play script one ext()');
  eq(countMatches(playScript, /^romb\(/gm), 6, 'play script loads six ROM banks (1,2,3,5,7,9)');
  ok(!playScript.includes('romb(8)'), 'play script does not copy texture bank 8 into RAM');
  ok(playScript.includes([
    '; --- load course data banks into play RAM bases ---',
    'romb(9)',
    'rawY = 58880u16',
    'rawZ = 1714u16',
    'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')) || playScript.includes([
    'romb(9)',
    'rawY = 58880u16',
    'rawZ = 1714u16',
    'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'play script loads bank 9 at 58880 with 1714 bytes');

  // Entity slot 29 TEXMESHDEF rebind blocks for 8 types.
  const texMeshRecords = [...playScript.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nwz = (\d+)u16\r?\ntmp = (\d+)u16\r?\nbslot = (\d+)\r?\ntexmeshdef\(bslot, rawX, rawY, rawZ, wx, wz, (\d+), tmp\)/g
  )].map((m) => ({
    slot: Number(m[7]), vAddr: Number(m[1]), vertexCount: Number(m[2]),
    tAddr: Number(m[3]), triangleCount: Number(m[4]), uvAddr: Number(m[5]),
    texOffset: Number(m[6]), bank: Number(m[8]),
  }));
  eq(countMatches(playScript, /^texmeshdef\(/gm), 33, 'play script total TEXMESHDEF count 33 (25 Tier 1 + 8 entity rebinds)');
  eq(texMeshRecords.length, 33, 'play script parsed TEXMESHDEF record count 33');
  const expectedEntityTexMeshes = ENTITY_TABLE_KEYS.map((key) => {
    const layout = playManifest.entityGeometry.layout[key];
    const block = playManifest.entityTextures.blocks.find((b) => b.key === key);
    return {
      slot: ENTITY_RUNTIME_SLOT,
      vAddr: playManifest.bases.entityDataBase + layout.vertexOffset,
      vertexCount: layout.vertexCount,
      tAddr: playManifest.bases.entityDataBase + layout.triangleOffset,
      triangleCount: layout.triangleCount,
      uvAddr: playManifest.bases.entityDataBase + layout.uvOffset,
      texOffset: block.offset,
      bank: ENTITY_TEXTURE_BANK,
    };
  });
  const entityTexMeshRecords = texMeshRecords.filter((r) => r.slot === ENTITY_RUNTIME_SLOT);
  eq(entityTexMeshRecords.length, 8, 'play script has 8 slot 29 entity TEXMESHDEF rebind blocks');
  eqJson(entityTexMeshRecords, expectedEntityTexMeshes, 'play script entity TEXMESHDEF rebinds match geometry layout + bank 8 texture offsets');
  eqJson(expectedEntityTexMeshes[0], {
    slot: 29, vAddr: 58880, vertexCount: 4, tAddr: 58904, triangleCount: 2,
    uvAddr: 58922, texOffset: 0, bank: 8,
  }, 'yellowCoin slot 29 TEXMESHDEF literal addresses');
  eqJson(expectedEntityTexMeshes[4], {
    slot: 29, vAddr: 59144, vertexCount: 24, tAddr: 59288, triangleCount: 12,
    uvAddr: 59396, texOffset: 10272, bank: 8,
  }, 'breakableBox slot 29 TEXMESHDEF literal addresses');
  eq(texMeshRecords.filter((r) => r.slot !== ENTITY_RUNTIME_SLOT).length, 25, 'Tier 1 TEXMESHDEF count unchanged at 25');

  // Entity table pointers/state pointers/counts constants.
  const entityBehavior = {
    yellowCoin: 'yellowCoin', redCoin: 'redCoin', bobomb: 'bobomb', goomba: 'goomba',
    breakableBox: 'box', oneUp: 'oneUp', heart: 'heart', star: 'star',
  };
  const entityTableRamBase = playManifest.bases.entityDataBase + EXPECTED.entityGeometryBytes;
  eq(entityTableRamBase, 59738, 'entity table RAM base 58880 + 858 = 59738');
  for (const key of ENTITY_TABLE_KEYS) {
    const listEntry = playManifest.entityTables.list.find((t) => t.key === key);
    const built = entityTables.tables[key];
    const ptr = entityTableRamBase + listEntry.offset;
    const end = ptr + listEntry.bytes;
    const state = playManifest.bases.entityStateBase + listEntry.stateOffset;
    eq(ptr, entityTableRamBase + built.offset, `entity pointer ${key} base matches built table`);
    eq(end, ptr + EXPECTED_COUNTS[key] * 8, `entity end pointer ${key} = ptr + count*8`);
    eq(state, playManifest.bases.entityStateBase + built.stateOffset, `entity state pointer ${key} = stateBase + stateOffset`);
    ok(playScript.includes(`; --- entity type: ${key} (${entityBehavior[key]}, ${EXPECTED_COUNTS[key]} records) ---`),
      `play script entity loop comment/count for ${key}`);
    ok(playScript.includes([
      `entPtr = ${u16(ptr)}u16`,
      `entEnd = ${u16(end)}u16`,
      `entSt = ${u16(state)}u16`,
      `loc:ent_${key}_loop`,
    ].join('\n')), `play script entity pointers/loop label for ${key}`);
    ok(playScript.includes(`loc:ent_${key}_next`), `play script entity next label for ${key}`);
  }

  // Entity loops call subroutines.
  eq(countMatches(playScript, /^jmp\(to:read_entity_record\)$/gm), 8, 'play script calls read_entity_record once per entity type');
  eq(countMatches(playScript, /^jmp\(to:check_entity_overlap\)$/gm), 9, 'play script calls check_entity_overlap 9 times (8 types + hidden star)');
  eq(countMatches(playScript, /^loc:read_entity_record$/gm), 1, 'play script defines read_entity_record once');
  eq(countMatches(playScript, /^loc:check_entity_overlap$/gm), 1, 'play script defines check_entity_overlap once');
  ok(playScript.includes('; --- subroutine: read entity record at entPtr -> rawX/Y/Z, sgn=param, tmp8=flags ---'),
    'play script read_entity_record comment');
  ok(playScript.includes('; --- subroutine: overlap test rawX/Y/Z vs player; inputs wx radius, wz height -> flag ---'),
    'play script check_entity_overlap comment');
  ok(playScript.includes([
    'loc:read_entity_record',
    'entTmp = entPtr',
    'clr16(tmp)',
    'clr16(tmp2)',
    'ret16(entTmp, tmp)',
  ].join('\n')), 'read_entity_record decodes low x byte');
  ok(playScript.includes('bsl16(tmp2, K8)') &&
    playScript.includes('ret16(entTmp, sgn)\ninc16(entTmp)\nret16(entTmp, tmp8)\npop()'),
    'read_entity_record decodes param/flags and returns');
  ok(playScript.includes([
    'loc:check_entity_overlap',
    'add16(rawX, BIAS, qx)',
    'add16(rawY, BIAS, qy)',
    'add16(rawZ, BIAS, qz)',
  ].join('\n')), 'check_entity_overlap converts raw record to biased position');
  ok(playScript.includes('gth16(tmp, wx, flag)') && playScript.includes('gth16(tmp, wz, flag)') &&
    playScript.includes('loc:ov_fail\nflag = 0\npop()'), 'check_entity_overlap tests wx radius and wz height');

  // Hidden red-coin star block.
  ok(playScript.includes([
    '; --- hidden red-coin star (appears after 8 red coins) ---',
    'eql(redStarOn, 1, to:redstar_ready)',
    'jmp(to:redstar_done)',
    'loc:redstar_ready',
    'eql(redStarGot, 0, to:redstar_go)',
    'jmp(to:redstar_done)',
    'loc:redstar_go',
    'rawX = 3000u16',
    'rawY = 500u16',
    'rawZ = 1200u16',
    'wx = 44u16',
    'wz = 100u16',
    'psh(3)',
    'jmp(to:check_entity_overlap)',
    'eql(flag, 0, to:redstar_draw)',
    'redStarGot = 1',
    'inc(starGot)',
  ].join('\n')), 'play script hidden red-coin star at 3000/500/1200 with star pick 44/100');
  ok(playScript.includes('loc:redstar_draw\nbslot = 29\nbillb(bslot, rawX, rawY, rawZ, SCALE256)'),
    'play script hidden red-coin star draws with entity runtime slot 29');

  // Reset clears entity state bytes 60594..60701.
  ok(playScript.includes([
    'rawX = 60594u16',
    'rawY = 60701u16',
    'loc:clear_entity_state',
    'put16(0, rawX)',
    'inc16(rawX)',
    'lth16(rawX, rawY, flag)',
    'eql(flag, 1, to:clear_entity_state)',
  ].join('\n')), 'play script respawn clears 107 entity state bytes at 60594..60701');

  // Key polling and P/I telemetry.
  const btnRecords = [...playScript.matchAll(/^btn\((\d+),\s*(\w+)\)$/gm)].map((m) => ({ code: Number(m[1]), varName: m[2] }));
  eq(btnRecords.length, 11, 'play script has 11 key polling BTN instructions');
  eqJson(btnRecords.map((b) => b.code), [
    playManifest.controls.forward, playManifest.controls.back, playManifest.controls.strafeLeft,
    playManifest.controls.strafeRight, playManifest.controls.orbitLeft, playManifest.controls.orbitRight,
    playManifest.controls.jump, playManifest.controls.respawn, playManifest.controls.use,
    playManifest.controls.telemetry, playManifest.controls.entityTelemetry,
  ], 'play script BTN codes match controls metadata (including I=73)');
  eqJson(btnRecords.map((b) => b.code), [87, 83, 65, 68, 37, 39, 32, 82, 69, 80, 73], 'play script BTN code literals');
  ok(btnRecords.some((b) => b.code === 73), 'play script polls I key (73)');

  const pMarker = '; --- P edge telemetry: exactly 8 OUT16 values ---';
  const iMarker = '; --- I edge entity telemetry: exactly 8 OUT16 values ---';
  const camMarker = '; --- third-person camera follow + terrain clearance ---';
  const pStart = playScript.indexOf(pMarker);
  const iStart = playScript.indexOf(iMarker);
  const camStart = playScript.indexOf(camMarker);
  ok(pStart >= 0 && iStart > pStart && camStart > iStart, 'play script P then I telemetry blocks ordered before camera');
  if (pStart >= 0 && iStart > pStart && camStart > iStart) {
    const pChunk = playScript.slice(pStart, iStart);
    const iChunk = playScript.slice(iStart, camStart);
    eq(countMatches(pChunk, /^out16\(/gm), 8, 'P telemetry block has 8 OUT16 values');
    eq(countMatches(iChunk, /^out16\(/gm), 8, 'I entity telemetry block has 8 OUT16 values');
    ok(iChunk.includes('; order: coins, redCoins, health, lives, invuln, stars, redStarCollected, redStarActive'),
      'I entity telemetry order comment');
  }
  eq(countMatches(playScript, /^out16\(/gm), 16, 'play script total OUT16 count 16 (P 8 + I 8)');
  ok(playScript.includes('eql(kent, 0, to:no_ent_log)') && playScript.includes('loc:do_ent_log'),
    'play script I key edge triggers entity telemetry');

  // ================================================= entity showcase view script
  const viewCompiled = await assembleBscript(entitiesViewSource);
  eq(viewCompiled.bytes.length, EXPECTED.entityViewCompiledBytes, 'entity view compiled byte count 566');
  eq(sha256(Buffer.from(viewCompiled.bytes)), EXPECTED.entityViewCompiledSha256, 'entity view compiled hash');
  eq(viewCompiled.bits.replace(/\n/g, '').length, viewCompiled.bytes.length * 8, 'entity view compiled bit count');
  eq(DEFAULT_ENTITIES_VIEW_FILE, 'bobomb_entities_view.bs', 'DEFAULT_ENTITIES_VIEW_FILE constant');
  eqJson(ENTITIES_VIEW_CAMERA, EXPECTED_VIEW_CAMERA, 'ENTITIES_VIEW_CAMERA constant matches expected camera');
  eqJson(ENTITIES_VIEW_SHOWCASE, EXPECTED_VIEW_SHOWCASE, 'ENTITIES_VIEW_SHOWCASE constant matches expected showcase');
  const entitiesView = playManifest.entitiesView || {};
  eq(entitiesView.file, 'bobomb_entities_view.bs', 'manifest entitiesView file');
  eq(entitiesView.sha256, EXPECTED.entityViewSha256, 'manifest entitiesView script hash');
  eq(entitiesView.bytes, EXPECTED.entityViewBytes, 'manifest entitiesView bytes');
  eq(entitiesView.compiledBytes, EXPECTED.entityViewCompiledBytes, 'manifest entitiesView compiled bytes');
  eqJson(entitiesView.camera, EXPECTED_VIEW_CAMERA, 'manifest entitiesView camera');
  eqJson(entitiesView.showcase, EXPECTED_VIEW_SHOWCASE, 'manifest entitiesView showcase positions');

  ok(entitiesViewSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 entity showcase render (generated; do not edit by hand)\n'),
    'entity view script title header');
  eq(countMatches(entitiesViewSource, /^ramh16\(2048\)$/gm), 1, 'entity view one ramh16(2048)');
  eq(countMatches(entitiesViewSource, /^oclk\(1\)$/gm), 1, 'entity view one oclk(1)');
  eq(countMatches(entitiesViewSource, /^fps16\(30\)$/gm), 1, 'entity view one fps16(30)');
  eq(countMatches(entitiesViewSource, /^syn\(\)$/gm), 1, 'entity view one syn()');
  eq(countMatches(entitiesViewSource, /^ext\(\)$/gm), 1, 'entity view one ext()');
  eq(countMatches(entitiesViewSource, /^jmp\(to:frame\)$/gm), 1, 'entity view one frame loop jump');
  eq(countMatches(entitiesViewSource, /^romb\(/gm), 1, 'entity view loads exactly one ROM bank');
  ok(entitiesViewSource.includes([
    '; --- load entity geometry/table bank 9 ---',
    'romb(9)',
    'rawY = 58880u16',
    'rawZ = 1714u16',
    'ipt16(ZERO, rawY, rawZ)',
  ].join('\n')), 'entity view loads bank 9 at 58880 with 1714 bytes');
  eq(countMatches(entitiesViewSource, /^texmeshdef\(/gm), 8, 'entity view has 8 TEXMESHDEF definitions');
  const viewTexRecords = [...entitiesViewSource.matchAll(
    /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nwz = (\d+)u16\r?\ntmp = (\d+)u16\r?\nbslot = (\d+)\r?\ntexmeshdef\(bslot, rawX, rawY, rawZ, wx, wz, (\d+), tmp\)/g
  )].map((m) => ({
    slot: Number(m[7]), vAddr: Number(m[1]), vertexCount: Number(m[2]),
    tAddr: Number(m[3]), triangleCount: Number(m[4]), uvAddr: Number(m[5]),
    texOffset: Number(m[6]), bank: Number(m[8]),
  }));
  eq(viewTexRecords.length, 8, 'entity view parsed TEXMESHDEF record count 8');
  const expectedViewTexRecords = EXPECTED_VIEW_SHOWCASE.map((item) => {
    const layout = entityAssets.geometryLayout[item.key];
    const block = entityAssets.textureManifest.find((b) => b.key === item.key);
    return {
      slot: item.slot,
      vAddr: 58880 + layout.vertexOffset,
      vertexCount: layout.vertexCount,
      tAddr: 58880 + layout.triangleOffset,
      triangleCount: layout.triangleCount,
      uvAddr: 58880 + layout.uvOffset,
      texOffset: block.offset,
      bank: ENTITY_TEXTURE_BANK,
    };
  });
  eqJson(viewTexRecords, expectedViewTexRecords, 'entity view TEXMESHDEF slots 0..7 match layout + bank 8 offsets');
  eqJson(viewTexRecords.map((r) => r.slot), [0, 1, 2, 3, 4, 5, 6, 7], 'entity view TEXMESHDEF slots 0..7');
  ok(entitiesViewSource.includes('rgb(119, 158, 253)'), 'entity view sky color');
  ok(entitiesViewSource.includes('scene(0, 112, 860, 128, 0, 65)'), 'entity view camera scene matches constants');
  ok(entitiesViewSource.includes('fog(160, 160, 160, 2149, 15000)'), 'entity view fog settings');
  for (const item of EXPECTED_VIEW_SHOWCASE) {
    const lines = [
      `; --- ${item.key} ---`,
      `rawX = ${u16(item.xRaw)}u16`,
      `rawY = ${u16(item.yRaw)}u16`,
      `rawZ = ${u16(item.zRaw)}u16`,
      `bslot = ${item.slot}`,
    ];
    if (item.mode === 'mesh') {
      lines.push('sgn = 0', 'flag = 0', 'tmp8 = 0', 'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)');
    } else {
      lines.push('billb(bslot, rawX, rawY, rawZ, SCALE256)');
    }
    ok(entitiesViewSource.includes(lines.join('\n')), `entity view showcase draw for ${item.key} at ${item.xRaw}/${item.yRaw}/${item.zRaw}`);
  }
  eq(countMatches(entitiesViewSource, /^billb\(/gm), 7, 'entity view 7 billboard draws');
  eq(countMatches(entitiesViewSource, /^mesh\(/gm), 1, 'entity view 1 mesh draw (breakableBox cube)');
  eq(countMatches(entitiesViewSource, /^btn\(/gm), 0, 'entity view has no key controls/player input');
  eq(countMatches(entitiesViewSource, /^out16\(/gm), 0, 'entity view has no telemetry output');
  eq(countMatches(entitiesViewSource, /^coldef\(/gm), 0, 'entity view has no collision definitions');
  eq(countMatches(entitiesViewSource, /^meshdef\(/gm), 0, 'entity view has no untextured meshdef');
  ok(!/^bmp\(/m.test(entitiesViewSource), 'entity view has no embedded BMP mesh blob');
  ok(!entitiesViewSource.includes('faceYaw') && !/^bslot = 17$/m.test(entitiesViewSource) &&
    !/^bslot = 28$/m.test(entitiesViewSource), 'entity view has no player model draws');
  eq(countMatches(entitiesViewSource, /^mshow\(\)$/gm), 1, 'entity view one mshow()');

  // ================================================= pure-JS entity simulator
  eqJson(ENTITY_RULES_DEFAULTS, {
    healthMax: 8, initialHealth: 8, initialLives: 3, invulnerabilityFrames: 30,
    heartHeal: 4, redCoinStarThreshold: 8, stompCoinReward: 1,
  }, 'ENTITY_RULES_DEFAULTS mirrors runtime rules');
  const at = (rec, dx = 0, dy = 0, dz = 0) => ({ x: rec.x + dx, y: rec.y + dy, z: rec.z + dz });
  // entity-sim's overlap helper reads pick.radiusRaw / pick.heightRaw directly;
  // expose those exact ENTITY_TYPES pick values at the top level of each entry.
  const simEntityTypes = Object.fromEntries(ENTITY_TABLE_KEYS.map((key) => [key, {
    ...ENTITY_TYPES[key],
    radiusRaw: ENTITY_TYPES[key].pick.radiusRaw,
    heightRaw: ENTITY_TYPES[key].pick.heightRaw,
  }]));
  const newSim = (options = {}) => createEntitySim(entityTables, simEntityTypes, options);
  const snapshotSim = (sim) => ({
    state: {
      health: sim.state.health, lives: sim.state.lives, invuln: sim.state.invuln,
      coins: sim.state.coins, redCoins: sim.state.redCoins, stars: sim.state.stars,
      redStarActive: sim.state.redStarActive, redStarCollected: sim.state.redStarCollected,
    },
    alive: JSON.parse(JSON.stringify(sim.state.alive)),
  });

  {
    const sim = newSim();
    eqJson(sim.state.rules, ENTITY_RULES_DEFAULTS, 'sim rules start from defaults');
    eqJson(Object.keys(sim.state.alive), [...ENTITY_TABLE_KEYS], 'sim alive maps follow entity table key order');
    eq(sim.state.health, 8, 'sim initial health 8');
    eq(sim.state.lives, 3, 'sim initial lives 3');
    eq(sim.state.invuln, 0, 'sim initial invuln 0');
    eq(sim.state.coins, 0, 'sim initial coins 0');
    eq(sim.state.redCoins, 0, 'sim initial redCoins 0');
    eq(sim.state.stars, 0, 'sim initial stars 0');
    eq(sim.state.redStarActive, false, 'sim initial redStarActive false');
    eq(sim.state.redStarCollected, false, 'sim initial redStarCollected false');
  }

  // Yellow coin collect once + counter.
  {
    const sim = newSim();
    const rec = entityTables.tables.yellowCoin.records[0];
    const before = sim.activeCount('yellowCoin');
    eq(before, 68, 'sim yellowCoin active count 68');
    sim.step(at(rec));
    eq(sim.state.coins, 1, 'yellow coin collected increments coins');
    eq(sim.state.alive.yellowCoin[0], false, 'yellow coin marked collected');
    eq(sim.activeCount('yellowCoin'), before - 1, 'yellow coin active count decremented once');
    sim.step(at(rec));
    eq(sim.state.coins, 1, 'yellow coin cannot be collected twice');
    eq(sim.activeCount('yellowCoin'), before - 1, 'yellow coin active count stays after repeat step');
  }

  // Red coins: 8th activates hidden star; star not collectible before 8.
  {
    const sim = newSim();
    const redRecords = entityTables.tables.redCoin.records;
    eq(redRecords.length, 8, 'sim redCoin record count 8');
    const hiddenPos = { x: 3000, y: 500, z: 1200 };
    for (let i = 0; i < 7; i++) {
      sim.step(at(redRecords[i]));
      eq(sim.state.redCoins, i + 1, `red coin ${i} increments redCoins to ${i + 1}`);
    }
    eq(sim.state.redStarActive, false, 'hidden star inactive after 7 red coins');
    eq(sim.state.redStarCollected, false, 'hidden star uncollected after 7 red coins');
    sim.step(hiddenPos);
    eq(sim.state.stars, 0, 'hidden red-coin star not collectible before 8 red coins');
    eq(sim.state.redStarCollected, false, 'hidden red-coin star stays uncollected before 8');
    sim.step(at(redRecords[7]));
    eq(sim.state.redCoins, 8, '8th red coin reaches redCoins 8');
    eq(sim.state.redStarActive, true, '8th red coin activates hidden red-coin star');
    eq(sim.state.redStarCollected, false, 'hidden star not auto-collected on activation');
    eq(sim.state.stars, 0, 'red coin activation alone does not increment stars');
    sim.step(hiddenPos);
    eq(sim.state.redStarCollected, true, 'hidden red-coin star collected at [3000,500,1200]');
    eq(sim.state.stars, 1, 'hidden red-coin star increments stars');
    sim.step(hiddenPos);
    eq(sim.state.stars, 1, 'hidden red-coin star cannot be collected twice');
    eq(sim.state.redStarCollected, true, 'hidden red-coin star stays collected');
  }

  // Direct star collect.
  {
    const sim = newSim();
    const rec = entityTables.tables.star.records[0];
    eqJson(rec, { x: -775, y: 600, z: 150, param: 0, flags: 0, sourceIndex: 113 }, 'direct star record coordinates');
    sim.step(at(rec));
    eq(sim.state.alive.star[0], false, 'direct star marked collected');
    eq(sim.state.stars, 1, 'direct star increments stars');
    eq(sim.state.redStarCollected, false, 'direct star does not set redStarCollected');
  }

  // Enemy stomps: bobomb and goomba each +1 coin.
  for (const key of ['bobomb', 'goomba']) {
    const sim = newSim();
    const rec = entityTables.tables[key].records[0];
    sim.step(at(rec, 0, 10, 0), { vy: -1 });
    eq(sim.state.alive[key][0], false, `${key} stomp defeats entity`);
    eq(sim.state.coins, 1, `${key} stomp awards +1 coin`);
    eq(sim.state.health, 8, `${key} stomp does not damage health`);
    eq(sim.state.invuln, 0, `${key} stomp does not start invulnerability`);
  }

  // Side contact damage once, invuln blocks repeat, expiry allows next hit.
  {
    const sim = newSim();
    const rec = entityTables.tables.bobomb.records[0];
    const p = at(rec);
    sim.step(p, { vy: 0 });
    eq(sim.state.health, 7, 'side contact damages health by 1');
    eq(sim.state.invuln, 30, 'side contact starts 30-frame invulnerability');
    eq(sim.state.alive.bobomb[0], true, 'side contact does not defeat enemy');
    let blocked = true;
    for (let i = 1; i <= 29; i++) {
      sim.step(p, { vy: 0 });
      if (sim.state.health !== 7 || sim.state.invuln !== 30 - i) blocked = false;
    }
    ok(blocked, 'invulnerability decremented at start of step blocks repeat damage for 29 frames');
    eq(sim.state.invuln, 1, 'invuln tick reaches 1 after 29 frames');
    sim.step(p, { vy: 0 });
    eq(sim.state.health, 6, 'invulnerability expiry allows next side-contact damage');
    eq(sim.state.invuln, 30, 'next damage refreshes 30-frame invulnerability');
  }

  // Health floor at 0.
  {
    const sim = newSim();
    const rec = entityTables.tables.bobomb.records[0];
    const p = at(rec);
    sim.step(p, { vy: 0 });
    let floorOk = true;
    for (let hit = 1; hit <= 12; hit++) {
      if (sim.state.health !== Math.max(0, 8 - hit)) floorOk = false;
      if (sim.state.invuln !== 30) floorOk = false;
      for (let i = 0; i < 30; i++) sim.step(p, { vy: 0 });
    }
    ok(floorOk, 'health floors at 0 across 12 side-contact hits');
    eq(sim.state.health, 0, 'health remains 0 after repeated damage beyond floor');
  }

  // Box stomp loot: small -> +3, param1 -> +3, param0 -> 0.
  {
    const recs = entityTables.tables.breakableBox.records;
    const smallIdx = recs.findIndex((r) => (r.flags & 1) === 1);
    const param1Idx = recs.findIndex((r) => (r.flags & 1) === 0 && r.param === 1);
    const param0Idx = recs.findIndex((r) => (r.flags & 1) === 0 && r.param === 0);
    ok(smallIdx >= 0 && param1Idx >= 0 && param0Idx >= 0, 'box records include small/param1/param0 cases');
    for (const [label, idx, expectedCoins] of [
      ['small flags=1', smallIdx, 3],
      ['param=1', param1Idx, 3],
      ['param=0', param0Idx, 0],
    ]) {
      const sim = newSim();
      const rec = recs[idx];
      sim.step(at(rec, 0, 10, 0), { vy: -1 });
      eq(sim.state.alive.breakableBox[idx], false, `box stomp (${label}) breaks the box`);
      eq(sim.state.coins, expectedCoins, `box stomp (${label}) awards ${expectedCoins} coins`);
      eq(sim.state.health, 8, `box stomp (${label}) does not damage health`);
    }
  }

  // One-up: lives +1.
  {
    const sim = newSim();
    const rec = entityTables.tables.oneUp.records[0];
    sim.step(at(rec));
    eq(sim.state.lives, 4, 'oneUp increments lives by 1');
    eq(sim.state.alive.oneUp[0], false, 'oneUp marked collected');
    sim.step(at(rec));
    eq(sim.state.lives, 4, 'oneUp cannot be collected twice');
  }

  // Heart: +4 healing and cap at 8.
  {
    const sim = newSim();
    const bobRec = entityTables.tables.bobomb.records[0];
    const p = at(bobRec);
    sim.step(p, { vy: 0 });
    eq(sim.state.health, 7, 'heart cap setup damaged to health 7');
    const heartRec = entityTables.tables.heart.records[0];
    sim.step(at(heartRec));
    eq(sim.state.health, 8, 'heart caps health at 8 when healing would exceed cap');
    eq(sim.state.alive.heart[0], false, 'heart marked collected');
  }
  {
    const sim = newSim();
    const bobRec = entityTables.tables.bobomb.records[0];
    const p = at(bobRec);
    sim.step(p, { vy: 0 });
    for (let hit = 2; hit <= 6; hit++) {
      for (let i = 0; i < 30; i++) sim.step(p, { vy: 0 });
    }
    eq(sim.state.health, 2, 'heart +4 setup damaged to health 2');
    const heartRec = entityTables.tables.heart.records[0];
    sim.step(at(heartRec));
    eq(sim.state.health, 6, 'heart heals +4 when below cap (2 -> 6)');
  }

  // Pick boundaries using exact entityTypes pick radius/height.
  for (const key of ENTITY_TABLE_KEYS) {
    const meta = ENTITY_TYPES[key];
    const pick = meta.pick;
    const rec = { x: 100, y: 50, z: -20 };
    ok(entityPickOverlap({
      x: rec.x + pick.radiusRaw,
      y: rec.y + pick.heightRaw,
      z: rec.z + pick.radiusRaw,
    }, rec, pick), `${key} pick includes exact radius/height boundary`);
    ok(!entityPickOverlap({ x: rec.x + pick.radiusRaw + 1, y: rec.y, z: rec.z }, rec, pick),
      `${key} pick excludes x just outside radius`);
    ok(!entityPickOverlap({ x: rec.x, y: rec.y, z: rec.z + pick.radiusRaw + 1 }, rec, pick),
      `${key} pick excludes z just outside radius`);
    ok(!entityPickOverlap({ x: rec.x, y: rec.y + pick.heightRaw + 1, z: rec.z }, rec, pick),
      `${key} pick excludes y just outside height`);
    ok(!entityPickOverlap({ x: rec.x - pick.radiusRaw - 1, y: rec.y, z: rec.z }, rec, pick),
      `${key} pick excludes negative x just outside radius`);
  }
  {
    const coinRec = entityTables.tables.yellowCoin.records[0];
    const pick = ENTITY_TYPES.yellowCoin.pick;
    const boundaryCases = [
      { label: 'x radius inclusive', dx: pick.radiusRaw, dy: 0, dz: 0, collect: true },
      { label: 'x radius +1 excluded', dx: pick.radiusRaw + 1, dy: 0, dz: 0, collect: false },
      { label: 'z radius inclusive', dx: 0, dy: 0, dz: pick.radiusRaw, collect: true },
      { label: 'z radius +1 excluded', dx: 0, dy: 0, dz: pick.radiusRaw + 1, collect: false },
      { label: 'y height inclusive', dx: 0, dy: pick.heightRaw, dz: 0, collect: true },
      { label: 'y height +1 excluded', dx: 0, dy: pick.heightRaw + 1, dz: 0, collect: false },
      { label: 'negative x radius inclusive', dx: -pick.radiusRaw, dy: 0, dz: 0, collect: true },
      { label: 'negative x radius -1 excluded', dx: -pick.radiusRaw - 1, dy: 0, dz: 0, collect: false },
    ];
    for (const c of boundaryCases) {
      const sim = newSim();
      sim.step(at(coinRec, c.dx, c.dy, c.dz));
      eq(sim.state.coins, c.collect ? 1 : 0, `yellow coin sim boundary ${c.label}`);
    }
  }
  {
    const starRec = entityTables.tables.star.records[0];
    const pick = ENTITY_TYPES.star.pick;
    const simIn = newSim();
    simIn.step(at(starRec, pick.radiusRaw, pick.heightRaw, 0));
    eq(simIn.state.stars, 1, 'star sim boundary just-inside (radius+height inclusive) collects');
    const simOut = newSim();
    simOut.step(at(starRec, pick.radiusRaw + 1, 0, 0));
    eq(simOut.state.stars, 0, 'star sim boundary just-outside radius does not collect');
  }

  // Respawn reset clears all entity state and counters.
  {
    const sim = newSim();
    sim.step(at(entityTables.tables.yellowCoin.records[0]));
    for (const rec of entityTables.tables.redCoin.records) sim.step(at(rec));
    sim.step({ x: 3000, y: 500, z: 1200 });
    sim.step(at(entityTables.tables.star.records[0]));
    sim.step(at(entityTables.tables.oneUp.records[0]));
    sim.step(at(entityTables.tables.bobomb.records[0], 0, 10, 0), { vy: -1 });
    sim.step(at(entityTables.tables.goomba.records[0], 0, 10, 0), { vy: -1 });
    sim.step(at(entityTables.tables.breakableBox.records[0], 0, 10, 0), { vy: -1 });
    sim.step(at(entityTables.tables.bobomb.records[1]), { vy: 0 });
    ok(sim.state.coins > 0 && sim.state.redCoins === 8 && sim.state.stars >= 1 &&
      sim.state.lives === 4 && sim.state.health < 8 && sim.state.redStarCollected,
      'reset setup mutates entity counters/state');
    ok(sim.activeCount('yellowCoin') < 68 && sim.activeCount('redCoin') < 8 && sim.activeCount('star') < 1,
      'reset setup clears some entity active states');
    sim.reset();
    eq(sim.state.health, 8, 'reset restores health 8');
    eq(sim.state.lives, 3, 'reset restores lives 3');
    eq(sim.state.invuln, 0, 'reset clears invuln');
    eq(sim.state.coins, 0, 'reset clears coins');
    eq(sim.state.redCoins, 0, 'reset clears redCoins');
    eq(sim.state.stars, 0, 'reset clears stars');
    eq(sim.state.redStarActive, false, 'reset clears redStarActive');
    eq(sim.state.redStarCollected, false, 'reset clears redStarCollected');
    for (const key of ENTITY_TABLE_KEYS) {
      eq(sim.activeCount(key), EXPECTED_COUNTS[key], `reset restores all ${key} alive records`);
    }
    sim.step(at(entityTables.tables.yellowCoin.records[0]));
    eq(sim.state.coins, 1, 'reset allows collecting yellow coin again');
  }

  // Deterministic ordering / repeatability + same-step processing order.
  {
    const seq = [
      ...entityTables.tables.yellowCoin.records.slice(0, 6).map((rec) => ({ p: at(rec), vy: 0 })),
      ...entityTables.tables.redCoin.records.map((rec) => ({ p: at(rec), vy: 0 })),
      { p: { x: 3000, y: 500, z: 1200 }, vy: 0 },
      { p: at(entityTables.tables.star.records[0]), vy: 0 },
      { p: at(entityTables.tables.bobomb.records[0], 0, 10, 0), vy: -1 },
      { p: at(entityTables.tables.goomba.records[1]), vy: 0 },
      { p: at(entityTables.tables.breakableBox.records[1], 0, 10, 0), vy: -1 },
      { p: at(entityTables.tables.oneUp.records[0]), vy: 0 },
      { p: at(entityTables.tables.heart.records[0]), vy: 0 },
    ];
    const simA = newSim();
    const simB = newSim();
    let sameEveryStep = true;
    for (const step of seq) {
      simA.step(step.p, { vy: step.vy });
      simB.step(step.p, { vy: step.vy });
      if (JSON.stringify(snapshotSim(simA)) !== JSON.stringify(snapshotSim(simB))) sameEveryStep = false;
    }
    ok(sameEveryStep, 'identical input sequence produces identical state at every step');
    eqJson(snapshotSim(simA), snapshotSim(simB), 'two independent sims match after deterministic sequence');
    eqJson(ENTITY_TABLE_KEYS.map((k) => simA.activeCount(k)), ENTITY_TABLE_KEYS.map((k) => simB.activeCount(k)),
      'two independent sims have identical active counts');

    const synthTables = {
      tables: Object.fromEntries(ENTITY_TABLE_KEYS.map((key) => [key, { records: [] }])),
      hiddenRedCoinStar: { positionRawQ88: [0, 0, 0], triggerCount: 8 },
    };
    synthTables.tables.redCoin.records = Array.from({ length: 8 }, (_, i) => ({
      x: 0, y: 0, z: 0, param: 0, flags: 0, sourceIndex: i,
    }));
    const synthSim = createEntitySim(synthTables, simEntityTypes);
    synthSim.step({ x: 0, y: 0, z: 0 }, { vy: 0 });
    eq(synthSim.state.redCoins, 8, 'same-step ordering collects all 8 simultaneous red coins');
    eq(synthSim.state.redStarActive, true, 'same-step ordering activates hidden star after red coins');
    eq(synthSim.state.redStarCollected, true, 'same-step ordering checks hidden star after red coins');
    eq(synthSim.state.stars, 1, 'same-step ordering collects hidden star once');
  }

  // ================================================= isolated deterministic build
  const actualBefore = snapshotDir(ASSETS_DIR);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-entities-'));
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
    const expectedListing = [...legacyNames, ...Object.values(EXPECTED.playFiles)].sort();
    eq(expectedListing.length, 15, 'expected isolated build listing count 15 (legacy 8 + 7 play artifacts)');
    eqJson(fs.readdirSync(tmpAssets).sort(), expectedListing,
      'isolated Stage 7 Tier 2 build emits exactly legacy 8 + 7 play/entity artifacts');
    for (const name of legacyNames) {
      const buf = fs.readFileSync(path.join(tmpAssets, name));
      eq(sha256(buf), legacyBefore[name], `legacy file unchanged after entity build: ${name}`);
      eq(sha256(buf), EXPECTED.legacyFiles[name], `legacy file matches frozen baseline after entity build: ${name}`);
    }
    for (const name of Object.values(EXPECTED.playFiles)) {
      const emittedPath = path.join(tmpAssets, name);
      ok(fs.existsSync(emittedPath), `isolated build emitted ${name}`);
      if (!fs.existsSync(emittedPath)) continue;
      const emitted = fs.readFileSync(emittedPath);
      const canonical = fs.readFileSync(path.join(ASSETS_DIR, name));
      ok(emitted.equals(canonical), `isolated entity build byte-identical to checked-in ${name}`);
    }
    eq(regenerated.playScript, playScript, 'generator returned play script matches checked-in');
    eq(regenerated.playManifestJson, playManifestText, 'generator returned play manifest JSON matches checked-in');
    eq(regenerated.reachabilityJson, reachabilityText, 'generator returned reachability JSON matches checked-in');
    eq(regenerated.entitiesViewScript, entitiesViewSource, 'generator returned entity view script matches checked-in');
    eq(regenerated.propsViewScript, fs.readFileSync(path.join(ASSETS_DIR, 'bobomb_props_view.bs'), 'utf8'),
      'generator returned props view script matches checked-in');
    eq(regenerated.propsWarpViewScript, fs.readFileSync(path.join(ASSETS_DIR, 'bobomb_props_warp_view.bs'), 'utf8'),
      'generator returned props warp view script matches checked-in');
    eq(regenerated.bsromText, bsromText, 'generator returned BSROM text matches checked-in');
    eqJson(regenerated.playManifest, playManifest, 'generator returned play manifest matches checked-in');
    eqJson(regenerated.reachability, reachability, 'generator returned reachability matches checked-in');
    eq(regenerated.compiledBytes.length, EXPECTED.playCompiledBytes, 'regenerated play compiled byte length');
    eq(sha256(Buffer.from(regenerated.compiledBytes)), EXPECTED.playCompiledSha256, 'regenerated play compiled hash');
    eq(Buffer.from(regenerated.entitiesViewCompiledBytes).length, EXPECTED.entityViewCompiledBytes,
      'regenerated entity view compiled byte length 566');
    eq(sha256(Buffer.from(regenerated.entitiesViewCompiledBytes)), EXPECTED.entityViewCompiledSha256,
      'regenerated entity view compiled hash');
    ok(regenerated.entityAssets && regenerated.entityAssets.schema === 'bssembler-bobomb-actor-entities' &&
      regenerated.entityAssets.version === 1, 'regenerated build returned entity assets');
    eq(sha256(Buffer.from(regenerated.entityAssets.textureBank)), EXPECTED.entityTextureSha256,
      'regenerated entity assets texture bank hash matches loader');
    eq(sha256(Buffer.from(regenerated.entityAssets.geometryPayload)), EXPECTED.entityGeometrySha256,
      'regenerated entity assets geometry payload hash matches loader');
    eqJson(regenerated.entityAssets.entityTypes, entityAssets.entityTypes, 'regenerated entity assets entityTypes match loader');
    eqJson(regenerated.entityAssets.counts, entityAssets.counts, 'regenerated entity assets counts match loader');
    eqJson(regenerated.entityTables.tableList, entityTables.tableList, 'regenerated entity tables tableList matches loader');
    eq(sha256(Buffer.from(regenerated.entityTables.bytes)), EXPECTED.entityTableSha256,
      'regenerated entity tables bytes hash');
    eq(sha256(Buffer.from(regenerated.entityBank9)), EXPECTED.entityPackageSha256,
      'regenerated entity bank 9 hash matches BSROM bank 9');
    ok(Buffer.from(regenerated.entityBank9).equals(bank9), 'regenerated entity bank 9 equals BSROM bank 9');
    ok(Buffer.from(regenerated.entityAssets.textureBank).equals(bank8),
      'regenerated entity texture bank equals BSROM bank 8');
    for (const pathKey of ['play', 'manifest', 'reachability', 'bsrom', 'propsView', 'propsWarpView', 'entitiesView']) {
      ok(typeof regenerated.paths[pathKey] === 'string' && regenerated.paths[pathKey].startsWith(tmpRoot),
        `Stage 7 Tier 2 builder writes ${pathKey} inside isolated temp directory`);
    }
    eq(regenerated.assets.manifestSha256, EXPECTED.mapManifestSha256, 'regenerated build read frozen map manifest hash');
    eq(regenerated.assets.bsromSha256, EXPECTED.mapBsromSha256, 'regenerated build read frozen map BSROM hash');
    eq(regenerated.play.entityDataBase, 58880, 'regenerated play entityDataBase 58880');
    eq(regenerated.play.entityStateBase, 60594, 'regenerated play entityStateBase 60594');
    eq(regenerated.play.requiredBytes, 64690, 'regenerated play requiredBytes 64690');
    eq(regenerated.play.headroomBytes, 846, 'regenerated play headroomBytes 846');

    const firstRunSnapshot = snapshotDir(tmpAssets);
    const second = await generateBobombPlay({ assetsDir: tmpAssets, outDir: tmpAssets });
    eqJson(snapshotDir(tmpAssets), firstRunSnapshot, 'second isolated entity build is byte-identical');
    eq(second.playManifestJson, regenerated.playManifestJson, 'second build manifest JSON identical');
    eq(second.bsromText, regenerated.bsromText, 'second build BSROM text identical');
    eq(second.entitiesViewScript, regenerated.entitiesViewScript, 'second build entity view script identical');
    eq(sha256(Buffer.from(second.entitiesViewCompiledBytes)), EXPECTED.entityViewCompiledSha256,
      'second build entity view compiled hash identical');
    for (const name of legacyNames) {
      eq(sha256(fs.readFileSync(path.join(tmpAssets, name))), EXPECTED.legacyFiles[name],
        `legacy file still frozen after repeat entity build: ${name}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  const actualAfter = snapshotDir(ASSETS_DIR);
  eqJson(actualAfter, actualBefore, 'actual bobomb-assets untouched by isolated entity build');

  if (failures.length) {
    console.error('FAIL bobomb entities');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`PASS bobomb entities (${checks} checks)`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
