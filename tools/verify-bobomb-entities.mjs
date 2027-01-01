#!/usr/bin/env node
/* Stage 7 Tier 2 live verification for Bob-omb Battlefield entities.
 *
 * Static checks (always run):
 * - frozen map manifest/BSROM/reachability hashes unchanged; play BSROM banks
 *   0-3 byte-identical to frozen map banks
 * - v5 play manifest structure, 10-bank BSROM, entity texture bank 8 (21568 B)
 *   and entity geometry/table package bank 9 (1714 B padded, geometry 858 B +
 *   tables 856 B) with block/table hashes, offsets, records and state sizing
 * - manifest Tier 2 bases (entityData 58880 / entityState 60594), budget
 *   (64690/65536, 846 headroom, 4096 reserve), slots 30/32 (slot 29 entity
 *   dynamic), and preserved Stage 7 Tier 1 props
 * - bobomb_play.bs compiled bytes/hash, bank loads 1/2/3/5/7/9, 25 static
 *   TEXMESHDEF + 8 runtime entity rebinds (slot 29 -> bank 8 textures/bank 9
 *   geometry), 4 MESHDEF, 282 B mesh blob slots 20/21/27, 8 entity loops,
 *   shared subroutines, P+I 8-value telemetry and hidden red-coin star
 *   3000/500/1200
 * - bobomb_entities_view.bs hash/bytes/compiled bytes, camera (0,112,860,
 *   yaw 128, pitch 0, fov 65), sky/fog, bank 9 load, 8 showcase TEXMESHDEF
 *   rebinds, 8 showcase draws (one per entity type, slots 0..7)
 *
 * Live checks (isolated browser via tools/lib/live-harness.mjs unless --skip-live):
 * - runs bobomb_entities_view.bs through the page: RUNNING, visible popup,
 *   64 KB RAM, >= 24 fps (30 Hz target), 256x256 capture, flat sky corners,
 *   substantial non-sky pixels and unique colors
 * - strips each entity's showcase draw block from the view source and asserts
 *   the pixel diff plus per-type signature colors (yellow/red coins, bob-omb
 *   white+black, goomba brown, cork box brown, 1-up green, heart red, star
 *   yellow+dark eyes)
 * - removes all 8 entity draws and asserts the view collapses to pure sky
 *   (0 non-sky pixels / 1 unique sky color)
 *
 * Writes stage7-tier2-entities-view.png and stage7-tier2-verification.json into
 * --out (default bobomb-assets/reference) only when every check passes.
 *
 * Usage:
 *   node tools/verify-bobomb-entities.mjs [--url http://127.0.0.1:8000/index.html]
 *                                         [--assets bobomb-assets] [--out bobomb-assets/reference]
 *                                         [--require-browser] [--json] [--skip-live]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openLiveHarness, findBrowserExecutable, sleep } from './lib/live-harness.mjs';
import { assembleBscript } from '../meshEditor/exporter.js';
import {
  DEFAULT_ASSETS_DIR,
  DEFAULT_PLAY_MANIFEST,
  DEFAULT_REACHABILITY_FILE,
  DEFAULT_ENTITIES_VIEW_FILE,
  ENTITY_RUNTIME_SLOT,
  ENTITIES_VIEW_CAMERA,
  ENTITIES_VIEW_SHOWCASE,
  RUNTIME_RESERVE_BYTES,
  parseBsromText,
} from './sm64/profiles/bobomb-stage6.mjs';
import {
  ENTITY_TELEMETRY_KEY,
  GAMEPLAY_TELEMETRY_FIELDS,
  GAMEPLAY_ENTITY_TELEMETRY_FIELDS,
} from './sm64/gameplay-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED = Object.freeze({
  mapManifestSha256: 'f4c4749edaefe559aabdb4edacc35ebca8675dca3f5685b705a55061523d2bcb',
  mapBsromSha256: 'd25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef',
  mapBsromBytes: 101221,
  reachabilitySha256: '0099f93a7b72b9e5b878ff240b7610d763d0403b3a53ec72e80ce9c1512637b0',
  propsWarpViewSha256: '7436f4c69ce0ae03d6d09bf0f1d0301dc398e88c77b80a7a725e688d71b29381',
  bank0Sha256: '6809387bd7cc2627cb539644bdfccb287c464da133d72ec248438ac942f5e2fa',
  bank1Sha256: '21f7737c988c6a5dacf3acd043bcda533307628a1643e08ab6866d493ccb88b0',
  bank2Sha256: '892b8eb99084eeb270d22082bc774d56eca922a0fa1b8bec127c38295b549b73',
  bank3Sha256: '0fa1c4a716fdd9af688580794988dc3b25ed65ab276f1aba6732597c7a4af80a',
  bank8Bytes: 21568,
  bank8Sha256: 'e7c73aa8df9153b60c199ec8a98d2a8d7549749dcc49004f98c690aeb53a7c20',
  bank9Bytes: 1714,
  bank9Sha256: 'badde6c73f0b0b120586fe2aec101914cde1977afcc3949e22ef6f795e9b6c66',
  geometryBytes: 858,
  geometrySha256: '5088e0c94a1eb0d77cd6538fcf498c40f1eff84e93ee939644fb28cf89b5a021',
  tableBytes: 856,
  tableSha256: '9689c790e1a5e550c319a31eec7dbd5542c45c310a29c16d50b36d9b4a2e7aee',
  scriptBytes: 39328,
  scriptSha256: '51c035dbe9030f27ef8937b50026049a9473dc1feadbd6b8669708397964737b',
  compiledBytes: 6732,
  compiledSha256: '3d194e3dd1c9e9c4c776a70d8495703c8d84ebfb030cae9247049aaa12edad66',
  entitiesViewBytes: 2829,
  entitiesViewSha256: 'f4bfc603b389fe214195a25b4c35363c094f0a22811dbd897e7ab2127cf6c699',
  entitiesViewCompiledBytes: 566,
});

const ENTITY_KEYS = Object.freeze([
  'yellowCoin', 'redCoin', 'bobomb', 'goomba', 'breakableBox', 'oneUp', 'heart', 'star',
]);

const TEXTURE_SPECS = Object.freeze([
  { key: 'yellowCoin', asset: 'actors/coin/coin_front.ia16.png', offset: 0, length: 1800, width: 32, height: 32, colorKey: 255, headerByte0: 131, derivation: 'ia16-tinted' },
  { key: 'redCoin', asset: 'actors/coin/coin_front.ia16.png', offset: 1800, length: 1800, width: 32, height: 32, colorKey: 255, headerByte0: 131, derivation: 'ia16-tinted' },
  { key: 'bobomb', asset: 'actors/bobomb/bob-omb_left_side.rgba16.png', offset: 3600, length: 4872, width: 64, height: 64, colorKey: 255, headerByte0: 131, derivation: 'composite-rgba16' },
  { key: 'goomba', asset: 'actors/goomba/goomba_face.rgba16.png', offset: 8472, length: 1800, width: 32, height: 32, colorKey: null, headerByte0: 3, derivation: 'raw-rgba16' },
  { key: 'breakableBox', asset: 'actors/breakable_box/cork_box_surface.rgba16.png', offset: 10272, length: 1800, width: 32, height: 32, colorKey: null, headerByte0: 3, derivation: 'raw-rgba16' },
  { key: 'oneUp', asset: 'actors/mushroom_1up/1-up_mushroom.rgba16.png', offset: 12072, length: 2824, width: 32, height: 64, colorKey: 255, headerByte0: 131, derivation: 'raw-rgba16' },
  { key: 'heart', asset: 'actors/heart/spinning_heart.rgba16.png', offset: 14896, length: 1800, width: 32, height: 32, colorKey: 255, headerByte0: 131, derivation: 'raw-rgba16' },
  { key: 'star', asset: 'actors/star/star_surface.rgba16.png', offset: 16696, length: 4872, width: 64, height: 64, colorKey: 255, headerByte0: 131, derivation: 'offline-render-rgba16' },
]);

const TABLE_SPECS = Object.freeze([
  { key: 'yellowCoin', typeKey: 'YELLOW_COIN', typeId: 5, textureKey: 'yellowCoin', drawMode: 'billb', widthRaw: 32, heightRaw: 32, pickRadiusRaw: 18, pickHeightRaw: 32, count: 68, offset: 0, stateOffset: 0, vertices: 4, triangles: 2 },
  { key: 'redCoin', typeKey: 'RED_COIN', typeId: 3, textureKey: 'redCoin', drawMode: 'billb', widthRaw: 36, heightRaw: 35, pickRadiusRaw: 20, pickHeightRaw: 35, count: 8, offset: 544, stateOffset: 68, vertices: 4, triangles: 2 },
  { key: 'bobomb', typeKey: 'BOBOMB', typeId: 6, textureKey: 'bobomb', drawMode: 'billb', widthRaw: 68, heightRaw: 68, pickRadiusRaw: 30, pickHeightRaw: 68, count: 12, offset: 608, stateOffset: 76, vertices: 4, triangles: 2 },
  { key: 'goomba', typeKey: 'GOOMBA', typeId: 7, textureKey: 'goomba', drawMode: 'billb', widthRaw: 72, heightRaw: 80, pickRadiusRaw: 32, pickHeightRaw: 80, count: 11, offset: 704, stateOffset: 88, vertices: 4, triangles: 2 },
  { key: 'breakableBox', typeKey: 'BREAKABLE_BOX', typeId: 12, textureKey: 'breakableBox', drawMode: 'mesh', widthRaw: 100, heightRaw: 100, pickRadiusRaw: 58, pickHeightRaw: 100, count: 5, offset: 792, stateOffset: 99, vertices: 24, triangles: 12 },
  { key: 'oneUp', typeKey: 'ONE_UP_HEART', typeId: 13, textureKey: 'oneUp', drawMode: 'billb', widthRaw: 30, heightRaw: 60, pickRadiusRaw: 16, pickHeightRaw: 60, count: 1, offset: 832, stateOffset: 104, vertices: 4, triangles: 2 },
  { key: 'heart', typeKey: 'ONE_UP_HEART', typeId: 13, textureKey: 'heart', drawMode: 'billb', widthRaw: 50, heightRaw: 50, pickRadiusRaw: 26, pickHeightRaw: 50, count: 1, offset: 840, stateOffset: 105, vertices: 4, triangles: 2 },
  { key: 'star', typeKey: 'STAR', typeId: 21, textureKey: 'star', drawMode: 'billb', widthRaw: 100, heightRaw: 100, pickRadiusRaw: 44, pickHeightRaw: 100, count: 1, offset: 848, stateOffset: 106, vertices: 4, triangles: 2 },
]);

// Conservative live thresholds (measured baseline: 1675 non-sky px, 489
// unique colors; per-sprite diffs 41/54/185/323/717/66/86/203 px).
const LIVE_THRESHOLDS = Object.freeze({
  nonSkyMin: 800,
  uniqueColorsMin: 64,
  fpsMin: 24,
  allRemovedChangedMin: 800,
});

const SPRITE_CHECKS = Object.freeze({
  yellowCoin: {
    changedMin: 20,
    signatures: {
      yellow: { min: 15, label: 'yellow coin body' },
    },
  },
  redCoin: {
    changedMin: 25,
    signatures: {
      red: { min: 20, label: 'red coin body' },
    },
  },
  bobomb: {
    changedMin: 90,
    signatures: {
      white: { min: 50, label: 'bob-omb white body' },
      dark: { min: 30, label: 'bob-omb black/dark features' },
    },
  },
  goomba: {
    changedMin: 160,
    signatures: {
      brown: { min: 70, label: 'goomba brown face' },
    },
  },
  breakableBox: {
    changedMin: 350,
    signatures: {
      boxBrown: { min: 300, label: 'cork box brown faces' },
    },
  },
  oneUp: {
    changedMin: 30,
    signatures: {
      green: { min: 6, label: '1-up green mushroom' },
    },
  },
  heart: {
    changedMin: 40,
    signatures: {
      heartRed: { min: 35, label: 'recovery heart red' },
    },
  },
  star: {
    changedMin: 100,
    signatures: {
      starYellow: { min: 70, label: 'power star yellow body' },
      dark: { min: 3, label: 'power star dark eyes' },
    },
  },
});

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function padBank(raw, byteLen) {
  const padded = Buffer.alloc(byteLen);
  if (raw) Buffer.from(raw).copy(padded, 0, 0, Math.min(raw.length, byteLen));
  return padded;
}
function s16(v) {
  const x = v & 0xffff;
  return x >= 0x8000 ? x - 0x10000 : x;
}
function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8000/index.html',
    assets: DEFAULT_ASSETS_DIR,
    out: path.join(ROOT, 'bobomb-assets', 'reference'),
    requireBrowser: false,
    json: false,
    skipLive: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') opts.url = argv[++i];
    else if (arg === '--assets') opts.assets = path.resolve(argv[++i]);
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--require-browser') opts.requireBrowser = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--skip-live') opts.skipLive = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

function pngInfo(buf, label) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid PNG for ' + label);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

function parseTexMeshDefs(source) {
  const texDefRe = /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nwz = (\d+)u16\r?\ntmp = (\d+)u16\r?\nbslot = (\d+)\r?\ntexmeshdef\(bslot, rawX, rawY, rawZ, wx, wz, (\d+), tmp\)/g;
  return [...source.matchAll(texDefRe)].map((m) => ({
    vertexAddr: Number(m[1]), vertexCount: Number(m[2]), triangleAddr: Number(m[3]),
    triangleCount: Number(m[4]), uvAddr: Number(m[5]), textureAddr: Number(m[6]),
    slot: Number(m[7]), textureBank: Number(m[8]),
  }));
}

function parseMeshDefs(source) {
  const meshDefRe = /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nbslot = (\d+)\r?\nmeshdef\(bslot, rawX, rawY, rawZ, wx\)/g;
  return [...source.matchAll(meshDefRe)].map((m) => ({
    vertexAddr: Number(m[1]), vertexCount: Number(m[2]), triangleAddr: Number(m[3]),
    triangleCount: Number(m[4]), slot: Number(m[5]),
  }));
}

function parseEntityShowcase(source) {
  const lines = source.split(/\r?\n/);
  const draws = new Map();
  for (const key of ENTITY_KEYS) {
    const marker = `; --- ${key} ---`;
    const start = lines.findIndex((line) => line.trim() === marker);
    if (start < 0) throw new Error(`Entities view marker not found: ${key}`);
    const env = {};
    let call = null;
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith(';')) break;
      const assign = /^(rawX|rawY|rawZ|bslot|sgn|flag|tmp8)\s*=\s*(-?\d+)(?:u16)?$/.exec(line);
      if (assign) { env[assign[1]] = Number(assign[2]); continue; }
      const draw = /^(billb|mesh)\(([^)]*)\)$/.exec(line);
      if (draw) {
        const args = draw[2].split(',').map((s) => s.trim());
        call = {
          mode: draw[1],
          slot: env[args[0]] ?? Number(args[0]),
          xRaw: s16(env[args[1]] ?? Number(args[1])),
          yRaw: s16(env[args[2]] ?? Number(args[2])),
          zRaw: s16(env[args[3]] ?? Number(args[3])),
        };
        break;
      }
      throw new Error(`Unexpected line in entities view ${key} block: ${line}`);
    }
    if (!call) throw new Error(`Entities view draw not found for ${key}`);
    draws.set(key, call);
  }
  return draws;
}

function stripEntityDraw(source, key) {
  const lines = source.split(/\r?\n/);
  const marker = `; --- ${key} ---`;
  const start = lines.findIndex((line) => line.trim() === marker);
  if (start < 0) throw new Error(`Entities view marker not found: ${key}`);
  let end = start + 1;
  let sawDraw = false;
  while (end < lines.length) {
    const line = lines[end].trim();
    if (/^;\s*---/.test(line) || line === 'mshow()' || line.startsWith('syn()') || line.startsWith('jmp(') || line.startsWith('ext()')) break;
    if (/^(rawX|rawY|rawZ|bslot|sgn|flag|tmp8)\s*=/.test(line)) { end++; continue; }
    if (/^(billb|mesh)\(/.test(line)) { sawDraw = true; end++; break; }
    break;
  }
  if (!sawDraw) throw new Error(`Entities view draw block not found for ${key}`);
  lines.splice(start, end - start);
  return lines.join('\n');
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (opts.help) {
    console.log(`Usage: node tools/verify-bobomb-entities.mjs [options]

Options:
  --url <url>         Bssembler page URL (default: http://127.0.0.1:8000/index.html)
  --assets <dir>      Generated asset folder (default: <repo>/bobomb-assets)
  --out <dir>         Reference output folder (default: <repo>/bobomb-assets/reference)
  --require-browser   Fail instead of skipping live checks when no browser is available
  --json              Print the full verification report as JSON
  --skip-live         Run static checks only (no browser launch)
`);
    return;
  }

  const checks = [];
  const skipped = [];
  const check = (cond, name, detail) => {
    checks.push({ name, ok: !!cond, ...(detail !== undefined ? { detail } : {}) });
  };
  const addSkip = (name, detail) => {
    skipped.push({ name, detail });
    checks.push({ name, ok: true, skipped: true, detail });
  };

  const assetsDir = opts.assets;
  const filePaths = {
    mapManifest: path.join(assetsDir, 'bobomb_map.manifest.json'),
    mapBsrom: path.join(assetsDir, 'bobomb_map.bsrom'),
    playManifest: path.join(assetsDir, DEFAULT_PLAY_MANIFEST),
    playBs: path.join(assetsDir, 'bobomb_play.bs'),
    playBsrom: path.join(assetsDir, 'bobomb_play.bsrom'),
    entitiesView: path.join(assetsDir, DEFAULT_ENTITIES_VIEW_FILE),
    propsWarpView: path.join(assetsDir, 'bobomb_props_warp_view.bs'),
    reachability: path.join(assetsDir, DEFAULT_REACHABILITY_FILE),
  };
  const missing = Object.entries(filePaths).filter(([, p]) => !fs.existsSync(p)).map(([k, p]) => `${k}: ${p}`);
  if (missing.length) {
    console.error('Missing Stage 7 Tier 2 entity artifacts (run node tools/build-bobomb-play.mjs first):\n  ' + missing.join('\n  '));
    process.exit(1);
  }

  const mapManifestText = fs.readFileSync(filePaths.mapManifest, 'utf8');
  const mapManifest = JSON.parse(mapManifestText);
  const mapBsromText = fs.readFileSync(filePaths.mapBsrom, 'utf8');
  const playManifestText = fs.readFileSync(filePaths.playManifest, 'utf8');
  const playManifest = JSON.parse(playManifestText);
  const playSource = fs.readFileSync(filePaths.playBs, 'utf8');
  const playBsromText = fs.readFileSync(filePaths.playBsrom, 'utf8');
  const viewSource = fs.readFileSync(filePaths.entitiesView, 'utf8');
  const warpViewSource = fs.readFileSync(filePaths.propsWarpView, 'utf8');
  const reachabilityText = fs.readFileSync(filePaths.reachability, 'utf8');
  const reachability = JSON.parse(reachabilityText);

  // ---- frozen artifacts + manifest basics --------------------------------
  check(sha256(mapManifestText) === EXPECTED.mapManifestSha256 && mapManifest.version === 5,
    'frozen map manifest v5 hash intact', { version: mapManifest.version, sha256: sha256(mapManifestText) });
  check(sha256(mapBsromText) === EXPECTED.mapBsromSha256 &&
    Buffer.byteLength(mapBsromText, 'utf8') === EXPECTED.mapBsromBytes,
    'frozen map BSROM hash/bytes intact', { bytes: Buffer.byteLength(mapBsromText, 'utf8') });
  check(sha256(reachabilityText) === EXPECTED.reachabilitySha256 &&
    reachability.validation?.allOk === true,
    'reachability JSON hash unchanged and routes valid', { sha256: sha256(reachabilityText) });
  check(sha256(warpViewSource) === EXPECTED.propsWarpViewSha256,
    'Stage 7 Tier 1 props warp view hash unchanged', { sha256: sha256(warpViewSource) });

  check(playManifest.schema === 'bssembler-bobomb-play-manifest' && playManifest.version === 5 &&
    playManifest.generator === 'tools/build-bobomb-play.mjs',
    'play manifest schema/version 5/generator', {
      schema: playManifest.schema, version: playManifest.version, generator: playManifest.generator,
    });
  check(playManifest.source?.mapManifestSha256 === EXPECTED.mapManifestSha256 &&
    playManifest.source?.mapBsromSha256 === EXPECTED.mapBsromSha256 &&
    playManifest.source?.reachabilitySha256 === EXPECTED.reachabilitySha256 &&
    playManifest.source?.frozenStage0To5Preserved === true,
    'play manifest source hashes/preservation flags match frozen files');
  check(playManifest.source?.entitySource?.module === 'tools/sm64/entity-props.mjs' &&
    playManifest.source?.entitySource?.tablesModule === 'tools/sm64/entity-tables.mjs' &&
    playManifest.source?.entitySource?.schema === 'bssembler-bobomb-actor-entities' &&
    playManifest.source?.entitySource?.version === 1,
    'play manifest records Tier 2 entity-props/tables source metadata', {
      module: playManifest.source?.entitySource?.module,
      tablesModule: playManifest.source?.entitySource?.tablesModule,
    });
  check(playManifest.files?.entitiesView === DEFAULT_ENTITIES_VIEW_FILE &&
    playManifest.files?.play === 'bobomb_play.bs' &&
    playManifest.files?.bsrom === 'bobomb_play.bsrom',
    'play manifest file table lists play/BSROM/entities view', playManifest.files);

  const compiled = await assembleBscript(playSource);
  const playScriptSha = sha256(playSource);
  const playCompiledSha = sha256(compiled.bytes);
  check(playManifest.script?.file === 'bobomb_play.bs' &&
    playManifest.script?.sha256 === playScriptSha && playScriptSha === EXPECTED.scriptSha256 &&
    playManifest.script?.scriptBytes === Buffer.byteLength(playSource, 'utf8') &&
    playManifest.script?.scriptBytes === EXPECTED.scriptBytes &&
    playManifest.script?.compiledBytes === compiled.bytes.length &&
    playManifest.script?.compiledBytes === EXPECTED.compiledBytes &&
    playManifest.script?.compiledSha256 === playCompiledSha && playCompiledSha === EXPECTED.compiledSha256 &&
    playManifest.script?.fixedStepHz === 30,
    'play script manifest hashes/sizes match compiled source (39328 B -> 6732 B)', {
      scriptBytes: Buffer.byteLength(playSource, 'utf8'), scriptSha256: playScriptSha,
      compiledBytes: compiled.bytes.length, compiledSha256: playCompiledSha,
    });

  // ---- BSROM 10 banks: frozen 0-3, entity banks 8/9 ----------------------
  const playBsromSha = sha256(playBsromText);
  const playBsromBytes = Buffer.byteLength(playBsromText, 'utf8');
  check(playManifest.bsrom?.file === 'bobomb_play.bsrom' && playManifest.bsrom?.format === 'BSROM 1' &&
    playManifest.bsrom?.bytes === playBsromBytes && playManifest.bsrom?.sha256 === playBsromSha &&
    playManifest.bsrom?.banks === 10 &&
    playManifest.bsrom?.entityTextureBank === 8 && playManifest.bsrom?.entityGeometryBank === 9 &&
    JSON.stringify(playManifest.bsrom?.frozenBanksPreserved) === JSON.stringify([0, 1, 2, 3]),
    'play BSROM manifest bytes/sha256/10 banks + entity banks 8/9 match file', {
      bytes: playBsromBytes, sha256: playBsromSha,
    });
  const playBanks = parseBsromText(playBsromText);
  const mapBanks = parseBsromText(mapBsromText);
  check(playBanks.size === 10 && ENTITY_KEYS.length === 8 &&
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].every((b) => playBanks.has(b)),
    'play BSROM parses to banks 0..9', { banks: [...playBanks.keys()].sort((a, b) => a - b) });
  {
    const frozenSpecs = [
      [0, 31624, EXPECTED.bank0Sha256],
      [1, 29040, EXPECTED.bank1Sha256],
      [2, 12796, EXPECTED.bank2Sha256],
      [3, 1372, EXPECTED.bank3Sha256],
    ];
    let frozenOk = true;
    for (const [bank, len, expectedHash] of frozenSpecs) {
      const padded = padBank(playBanks.get(bank), len);
      const frozen = padBank(mapBanks.get(bank), len);
      if (!padded.equals(frozen) || sha256(padded) !== expectedHash ||
          playManifest.bsrom?.bankBytes?.[bank] !== len ||
          playManifest.bsrom?.bankHashes?.[bank] !== expectedHash) frozenOk = false;
    }
    check(frozenOk, 'play BSROM banks 0-3 padded bytes/hashes identical to frozen map banks');
  }
  const bank8Len = playManifest.bsrom?.bankBytes?.[8];
  const bank9Len = playManifest.bsrom?.bankBytes?.[9];
  const bank8 = padBank(playBanks.get(8), bank8Len || 0);
  const bank9 = padBank(playBanks.get(9), bank9Len || 0);
  check(bank8Len === EXPECTED.bank8Bytes && bank8.length === EXPECTED.bank8Bytes &&
    sha256(bank8) === EXPECTED.bank8Sha256 &&
    sha256(bank8) === playManifest.bsrom?.bankHashes?.[8] &&
    playManifest.entityTextures?.bank === 8 && playManifest.entityTextures?.bytes === bank8Len &&
    playManifest.entityTextures?.count === 8,
    'bank 8 is the 21568 B Tier 2 entity texture bank (sha e7c73aa8...)', {
      bytes: bank8.length, sha256: sha256(bank8),
    });
  check(bank9Len === EXPECTED.bank9Bytes && bank9.length === EXPECTED.bank9Bytes &&
    sha256(bank9) === EXPECTED.bank9Sha256 &&
    sha256(bank9) === playManifest.bsrom?.bankHashes?.[9] &&
    playManifest.entityGeometry?.bank === 9 &&
    playManifest.entityGeometry?.packageBytes === bank9Len &&
    playManifest.entityGeometry?.packageSha256 === EXPECTED.bank9Sha256,
    'bank 9 padded is the 1714 B Tier 2 entity geometry+table package (sha badde6c7...)', {
      bytes: bank9.length, sha256: sha256(bank9),
    });

  // ---- entity textures manifest + raw blocks -----------------------------
  {
    const etex = playManifest.entityTextures || {};
    const blocks = etex.blocks || [];
    let blocksOk = blocks.length === 8 && etex.bank === 8 && etex.bytes === EXPECTED.bank8Bytes && etex.count === 8;
    let cursor = 0;
    for (let i = 0; i < TEXTURE_SPECS.length; i++) {
      const spec = TEXTURE_SPECS[i];
      const b = blocks[i];
      if (!b) { blocksOk = false; continue; }
      const slice = bank8.subarray(b.offset, b.offset + b.length);
      if (b.key !== spec.key || b.asset !== spec.asset ||
          b.offset !== spec.offset || b.offset !== cursor || b.length !== spec.length ||
          b.width !== spec.width || b.height !== spec.height ||
          b.colorKey !== spec.colorKey || b.headerByte0 !== spec.headerByte0 ||
          b.derivation !== spec.derivation ||
          slice.length !== spec.length || sha256(slice) !== b.blockSha256 ||
          bank8[b.offset] !== spec.headerByte0) blocksOk = false;
      cursor = (b.offset ?? cursor) + (b.length ?? 0);
    }
    if (cursor !== EXPECTED.bank8Bytes) blocksOk = false;
    check(blocksOk, 'bank 8 entity texture blocks (8 types) keys/offsets/lengths/dims/colorKey/header/hashes match manifest', {
      blocks: blocks.map((b) => `${b.key}@${b.offset}+${b.length}`),
    });
  }

  // ---- entity geometry layout + raw slices -------------------------------
  {
    const eg = playManifest.entityGeometry || {};
    const layout = eg.layout || {};
    let cursor = 0;
    let layoutOk = Object.keys(layout).length === 8 && eg.bank === 9 &&
      eg.bytes === EXPECTED.geometryBytes && eg.sha256 === EXPECTED.geometrySha256 &&
      eg.tableOffset === EXPECTED.geometryBytes && eg.tableBytes === EXPECTED.tableBytes &&
      eg.packageBytes === EXPECTED.bank9Bytes && eg.packageSha256 === EXPECTED.bank9Sha256;
    for (const spec of TABLE_SPECS) {
      const g = layout[spec.key];
      if (!g) { layoutOk = false; continue; }
      const vertexBytes = spec.vertices * 6;
      const triangleBytes = spec.triangles * 9;
      const uvBytes = spec.triangles * 12;
      const vertexOffset = cursor;
      const triangleOffset = vertexOffset + vertexBytes;
      const uvOffset = triangleOffset + triangleBytes;
      const endOffset = uvOffset + uvBytes;
      if (g.vertexOffset !== vertexOffset || g.vertexCount !== spec.vertices ||
          g.triangleOffset !== triangleOffset || g.triangleCount !== spec.triangles ||
          g.uvOffset !== uvOffset || g.vertexBytes !== vertexBytes ||
          g.triangleBytes !== triangleBytes || g.uvBytes !== uvBytes ||
          g.endOffset !== endOffset) layoutOk = false;
      cursor = endOffset;
    }
    if (cursor !== EXPECTED.geometryBytes) layoutOk = false;
    if (sha256(bank9.subarray(0, EXPECTED.geometryBytes)) !== EXPECTED.geometrySha256) layoutOk = false;
    check(layoutOk, 'entity geometry layout: 8 contiguous slots, 858 B (breakableBox 24v/12t cube, others 4v/2t quads)', {
      bytes: eg.bytes, layout: Object.fromEntries(TABLE_SPECS.map((s) => [s.key, layout[s.key]?.endOffset])),
    });
  }

  // ---- entity placement/state tables raw decode --------------------------
  {
    const etl = playManifest.entityTables || {};
    const tables = playManifest.entities?.tables || {};
    const list = etl.list || [];
    const tableSlice = bank9.subarray(EXPECTED.geometryBytes, EXPECTED.bank9Bytes);
    let stateCursor = 0;
    let tableCursor = 0;
    let tablesOk = etl.recordBytes === 8 && etl.bytes === EXPECTED.tableBytes &&
      etl.sha256 === EXPECTED.tableSha256 && etl.stateBytes === 107 &&
      etl.stateBase === 60594 && list.length === 8 &&
      tableSlice.length === EXPECTED.tableBytes && sha256(tableSlice) === EXPECTED.tableSha256;
    const specsByKey = new Map(TABLE_SPECS.map((s) => [s.key, s]));
    for (let i = 0; i < list.length; i++) {
      const lt = list[i];
      const spec = specsByKey.get(lt?.key);
      const mt = tables[lt?.key];
      if (!spec || !mt) { tablesOk = false; continue; }
      const tableFileOffset = EXPECTED.geometryBytes + lt.offset;
      if (lt.offset !== tableCursor || lt.offset !== spec.offset ||
          lt.bytes !== spec.count * 8 || lt.recordBytes !== 8 || lt.count !== spec.count ||
          lt.stateOffset !== stateCursor || lt.stateOffset !== spec.stateOffset ||
          sha256(bank9.subarray(tableFileOffset, tableFileOffset + lt.bytes)) !== lt.sha256 ||
          mt.sourceTypeKey !== spec.typeKey || mt.typeId !== spec.typeId ||
          mt.textureKey !== spec.textureKey || mt.drawMode !== spec.drawMode ||
          mt.widthRaw !== spec.widthRaw || mt.heightRaw !== spec.heightRaw ||
          mt.pickRadiusRaw !== spec.pickRadiusRaw || mt.pickHeightRaw !== spec.pickHeightRaw ||
          mt.tableOffset !== spec.offset || mt.stateOffset !== spec.stateOffset ||
          mt.recordBytes !== 8 || mt.count !== spec.count || mt.sha256 !== lt.sha256 ||
          !Array.isArray(mt.records) || mt.records.length !== spec.count) tablesOk = false;
      if (Array.isArray(mt.records)) {
        for (let r = 0; r < spec.count; r++) {
          const rec = mt.records[r];
          const off = tableFileOffset + r * 8;
          const raw = {
            x: bank9.readInt16LE(off), y: bank9.readInt16LE(off + 2), z: bank9.readInt16LE(off + 4),
            param: bank9.readUInt8(off + 6), flags: bank9.readUInt8(off + 7),
          };
          if (!rec || rec.x !== raw.x || rec.y !== raw.y || rec.z !== raw.z ||
              rec.param !== raw.param || rec.flags !== raw.flags) {
            tablesOk = false;
            break;
          }
        }
      }
      tableCursor += lt.bytes || 0;
      stateCursor += lt.count || 0;
    }
    if (tableCursor !== EXPECTED.tableBytes || stateCursor !== 107) tablesOk = false;
    check(tablesOk, 'entity tables: 8 contiguous record tables (68/8/12/11/5/1/1/1, 856 B) decode to manifest records; 107 state bytes', {
      bytes: etl.bytes, records: stateCursor, stateBytes: etl.stateBytes,
    });
  }
  {
    const ent = playManifest.entities || {};
    check(ent.runtimeSlot === ENTITY_RUNTIME_SLOT && ent.dynamicSlotRebind === true &&
      ent.expansion?.yellowCoins?.sourceRecords === 14 && ent.expansion?.yellowCoins?.expandedRecords === 68 &&
      ent.expansion?.yellowCoins?.formations === 9 && ent.expansion?.yellowCoins?.singles === 5 &&
      ent.expansion?.goombas?.sourceRecords === 5 && ent.expansion?.goombas?.expandedRecords === 11 &&
      ent.expansion?.goombas?.tripletSpawners === 3 && ent.expansion?.goombas?.singles === 2 &&
      ent.hiddenRedCoinStar?.placementIndex === 111 &&
      JSON.stringify(ent.hiddenRedCoinStar?.positionRawQ88) === JSON.stringify([3000, 500, 1200]) &&
      ent.hiddenRedCoinStar?.triggerCount === 8,
      'manifest entity rules metadata: slot 29 dynamic rebind, coin/goomba expansion 14->68 / 5->11, hidden red-coin star 3000/500/1200', {
        runtimeSlot: ent.runtimeSlot,
        expansion: ent.expansion,
        hiddenRedCoinStar: ent.hiddenRedCoinStar,
      });
  }

  // ---- bases / budget / slots / Tier 1 preservation ----------------------
  {
    const bases = playManifest.bases || {};
    const budget = playManifest.budget || {};
    check(bases.payloadBase === 7168 && bases.collisionBase === 36352 &&
      bases.spawnBase === 49152 && bases.propBase === 50688 &&
      bases.playerGeomBase === 51712 && bases.entityDataBase === 58880 &&
      bases.entityStateBase === 60594 && bases.meshDataBase === 6450 &&
      bases.collisionBase === Math.ceil((bases.payloadBase + budget.payloadBytes) / 256) * 256 &&
      bases.spawnBase === Math.ceil((bases.collisionBase + budget.collisionBytes) / 256) * 256 &&
      bases.propBase === Math.ceil((bases.spawnBase + budget.spawnBytes) / 256) * 256 &&
      bases.playerGeomBase === Math.ceil((bases.propBase + budget.propBytes) / 256) * 256 &&
      bases.entityDataBase === Math.ceil((bases.playerGeomBase + budget.playerGeomBytes) / 256) * 256 &&
      bases.entityStateBase === bases.entityDataBase + budget.entityDataBytes,
      'manifest bases: payload 7168, collision 36352, spawn 49152, prop 50688, playerGeom 51712, entityData 58880, entityState 60594', bases);
    check(budget.programBytes === 6732 && budget.meshDataBase === 6450 && budget.meshBytes === 282 &&
      budget.entityDataBytes === 1714 && budget.entityStateBytes === 107 &&
      budget.entityTextureBytes === 21568 && budget.runtimeReserveBytes === RUNTIME_RESERVE_BYTES &&
      budget.requiredBytes === bases.entityDataBase + budget.entityDataBytes + budget.runtimeReserveBytes &&
      budget.requiredBytes === 64690 && budget.headroomBytes === 846 &&
      budget.headroomBytes === 65536 - budget.requiredBytes && budget.limitBytes === 65536 &&
      budget.ok === true && budget.programBytes <= bases.payloadBase - 256 &&
      budget.meshDataBase + budget.meshBytes === budget.programBytes,
      'RAM budget: 6732 B program + 282 B blob below 7168 payload; 58880 + 1714 + 4096 = 64690/65536 (846 B headroom)', {
        programBytes: budget.programBytes, entityDataBytes: budget.entityDataBytes,
        entityStateBytes: budget.entityStateBytes, reserve: budget.runtimeReserveBytes,
        requiredBytes: budget.requiredBytes, headroomBytes: budget.headroomBytes,
      });
  }
  {
    const slots = playManifest.slots || {};
    const entries = slots.entries || [];
    const runtimeSlots = entries.map((e) => e.runtimeSlot).sort((a, b) => a - b);
    const slot29 = entries.find((e) => e.runtimeSlot === 29);
    check(slots.limit === 32 && slots.used === 30 &&
      JSON.stringify(slots.free) === JSON.stringify([30, 31]) &&
      entries.length === 30 && new Set(runtimeSlots).size === 30 &&
      runtimeSlots.every((s, i) => s === i) &&
      JSON.stringify(slots.map) === JSON.stringify(Array.from({ length: 17 }, (_, i) => i)) &&
      JSON.stringify(slots.playerModel) === JSON.stringify([17, 28]) &&
      JSON.stringify(slots.entityRuntime) === JSON.stringify([29]) &&
      JSON.stringify(slots.newProps) === JSON.stringify([18, 22, 23, 24, 25, 26, 27]) &&
      slot29?.kind === 'entity-dynamic-slot' && slot29?.model === 'tier2_core_entities' &&
      /bank 9/.test(slot29?.source || '') && /bank 8/.test(slot29?.source || ''),
      'slot table: 30/32 used (0..29), free 30/31, slot 29 entity-dynamic-slot (bank 8/9), props 18/22..27 preserved', {
        used: slots.used, free: slots.free, slot29,
      });
  }
  {
    const props = playManifest.props || {};
    check(props.bubble_trees?.count === 17 && JSON.stringify(props.bubble_trees?.runtimeSlots) === JSON.stringify([23, 24]) &&
      props.signposts?.count === 13 && JSON.stringify(props.signposts?.runtimeSlots) === JSON.stringify([25, 26]) &&
      props.warp_nodes?.count === 5 && props.warp_nodes?.runtimeSlot === 27 &&
      props.chain_chomp_gate?.runtimeSlot === 22 && props.grate_door?.runtimeSlot === 18 &&
      Array.isArray(props.excluded) && props.excluded.length === 0,
      'Stage 7 Tier 1 props preserved: 17 trees, 13 signs, 5 warps, gate 22, grate 18', {
        trees: props.bubble_trees?.count, signs: props.signposts?.count, warps: props.warp_nodes?.count,
      });
  }

  // ---- play script Tier 2 entity integration -----------------------------
  {
    const texDefs = parseTexMeshDefs(playSource);
    const meshDefs = parseMeshDefs(playSource);
    const staticTexDefs = texDefs.filter((d) => d.slot !== 29);
    const entityTexDefs = texDefs.filter((d) => d.slot === 29);
    const layout = playManifest.entityGeometry?.layout || {};
    const blocksByKey = new Map((playManifest.entityTextures?.blocks || []).map((b) => [b.key, b]));
    const expectedStaticSlots = [...Array.from({ length: 17 }, (_, i) => i), 18, 19, 22, 23, 24, 25, 26, 28];
    const entityTableBase = playManifest.bases.entityDataBase + playManifest.entityGeometry.tableOffset;
    const tableList = playManifest.entityTables?.list || [];
    const loopsOk = tableList.length === 8 && tableList.every((t) => {
      const entPtr = entityTableBase + t.offset;
      const entEnd = entPtr + t.bytes;
      const entSt = playManifest.bases.entityStateBase + t.stateOffset;
      return playSource.includes(`entPtr = ${entPtr}u16\nentEnd = ${entEnd}u16\nentSt = ${entSt}u16\nloc:ent_${t.key}_loop`) &&
        playSource.includes(`loc:ent_${t.key}_next`) && playSource.includes(`loc:ent_${t.key}_draw`);
    });
    const bmpMatch = /^bmp\(1, 8, ([\d, ]+)\)$/m.exec(playSource);
    const bmpBytes = bmpMatch ? Buffer.from(bmpMatch[1].split(',').map((v) => Number(v.trim()))) : Buffer.alloc(0);
    const layoutBySlot = new Map((playManifest.meshes?.layout || []).map((e) => [e.slot, e]));
    const embeddedDefs = meshDefs.filter((d) => d.slot !== 17);
    check(playSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 + medium-poly Mario playable slice') &&
      (playSource.match(/^btn\(/gm) || []).length === 11 &&
      (playSource.match(/^out16\(/gm) || []).length === 16 &&
      (playSource.match(/^mesh\(/gm) || []).length === 35 &&
      (playSource.match(/^billb\(/gm) || []).length === 48 &&
      playSource.includes('btn(73, kent)') &&
      playSource.includes('; --- P edge telemetry: exactly 8 OUT16 values ---') &&
      playSource.includes('; --- I edge entity telemetry: exactly 8 OUT16 values ---') &&
      JSON.stringify(playManifest.telemetry?.fields) === JSON.stringify(GAMEPLAY_TELEMETRY_FIELDS) &&
      playManifest.entityTelemetry?.key === ENTITY_TELEMETRY_KEY &&
      playManifest.entityTelemetry?.count === 8 &&
      JSON.stringify(playManifest.entityTelemetry?.fields) === JSON.stringify(GAMEPLAY_ENTITY_TELEMETRY_FIELDS),
      'play script has Stage 7 Tier 2 header, 11 btn (I key), 16 OUT16 (P+I telemetry), 35 mesh, 48 billb', {
        btn: (playSource.match(/^btn\(/gm) || []).length,
        out16: (playSource.match(/^out16\(/gm) || []).length,
        mesh: (playSource.match(/^mesh\(/gm) || []).length,
        billb: (playSource.match(/^billb\(/gm) || []).length,
      });
    const bankLoads = [
      [1, 7168, 29040], [2, 36352, 12796], [3, 49152, 1372],
      [5, 50688, 904], [7, 51712, 7122], [9, 58880, 1714],
    ];
    check(bankLoads.every(([bank, addr, len]) => playSource.includes(
      `romb(${bank})\nrawY = ${addr}u16\nrawZ = ${len}u16\nipt16(ZERO, rawY, rawZ)`)) &&
      (playSource.match(/^romb\(/gm) || []).length === 6,
      'play script loads banks 1/2/3/5/7/9 at manifest bases (entity data bank 9 at 58880 len 1714)', bankLoads);
    check((playSource.match(/^meshdef\(/gm) || []).length === 4 && meshDefs.length === 4 &&
      (playSource.match(/^coldef\(/gm) || []).length === 2 &&
      (playSource.match(/^texmeshdef\(/gm) || []).length === 33 && texDefs.length === 33 &&
      staticTexDefs.length === 25 &&
      JSON.stringify(staticTexDefs.map((d) => d.slot).sort((a, b) => a - b)) === JSON.stringify(expectedStaticSlots) &&
      entityTexDefs.length === 8 &&
      entityTexDefs.every((d, i) => {
        const key = ENTITY_KEYS[i];
        const g = layout[key];
        const b = blocksByKey.get(key);
        return g && b && d.slot === 29 && d.textureBank === 8 &&
          d.vertexAddr === playManifest.bases.entityDataBase + g.vertexOffset &&
          d.vertexCount === g.vertexCount &&
          d.triangleAddr === playManifest.bases.entityDataBase + g.triangleOffset &&
          d.triangleCount === g.triangleCount &&
          d.uvAddr === playManifest.bases.entityDataBase + g.uvOffset &&
          d.textureAddr === b.offset;
      }) &&
      embeddedDefs.length === 3 &&
      JSON.stringify(embeddedDefs.map((d) => d.slot).sort((a, b) => a - b)) === JSON.stringify([20, 21, 27]) &&
      embeddedDefs.every((d) => {
        const e = layoutBySlot.get(d.slot);
        return e && d.vertexAddr === e.address && d.vertexCount === e.vertexCount &&
          d.triangleAddr === e.address + e.vertexCount * 6 && d.triangleCount === e.triangleCount;
      }) &&
      playManifest.meshes?.totalBytes === 282 && bmpBytes.length === 282 &&
      Buffer.from(compiled.bytes.subarray(compiled.bytes.length - bmpBytes.length)).equals(bmpBytes),
      'play descriptors: 4 MESHDEF (3 embedded blob slots 20/21/27 + slot 17), 2 COLDEF, 25 static TEXMESHDEF + 8 entity slot-29 TEXMESHDEF rebinds', {
        meshdef: meshDefs.length, texmeshdef: texDefs.length,
        staticTexDefs: staticTexDefs.length, entityRebinds: entityTexDefs.length,
      });
    check(loopsOk &&
      ['reset_player', 'probe_floor_all', 'read_entity_record', 'check_entity_overlap']
        .every((name) => playSource.includes(`loc:${name}`)) &&
      playSource.includes('eql(redCnt, 8, to:ent_redCoin_star_on)') &&
      playSource.includes('redStarOn = 1') &&
      playSource.includes('rawX = 3000u16\nrawY = 500u16\nrawZ = 1200u16\nwx = 44u16\nwz = 100u16'),
      'play script: 8 entity type loops (count/state pointers), 4 shared subroutines, hidden red-coin star constants 3000/500/1200', {
        tables: tableList.map((t) => `${t.key}:${t.count}`), loopsOk,
      });
  }

  // ---- entities showcase view script + manifest --------------------------
  {
    const viewCompiled = await assembleBscript(viewSource);
    const viewSha = sha256(viewSource);
    const ev = playManifest.entitiesView || {};
    check(ev.file === DEFAULT_ENTITIES_VIEW_FILE && ev.sha256 === viewSha &&
      viewSha === EXPECTED.entitiesViewSha256 &&
      ev.bytes === Buffer.byteLength(viewSource, 'utf8') &&
      ev.bytes === EXPECTED.entitiesViewBytes &&
      ev.compiledBytes === viewCompiled.bytes.length &&
      ev.compiledBytes === EXPECTED.entitiesViewCompiledBytes,
      'entities view manifest/file hash/bytes (2829 B -> 566 B compiled) match', {
        sha256: viewSha, bytes: Buffer.byteLength(viewSource, 'utf8'),
        compiledBytes: viewCompiled.bytes.length,
      });
    check(JSON.stringify(ev.camera) === JSON.stringify(ENTITIES_VIEW_CAMERA) &&
      JSON.stringify(ev.camera) === JSON.stringify({ xRaw: 0, yRaw: 112, zRaw: 860, yaw: 128, pitch: 0, fov: 65 }) &&
      JSON.stringify(ev.showcase) === JSON.stringify(ENTITIES_VIEW_SHOWCASE),
      'entities view manifest camera (0,112,860,yaw128,pitch0,fov65) and 8 showcase entries match', ev.camera);

    const texDefs = parseTexMeshDefs(viewSource);
    const layout = playManifest.entityGeometry?.layout || {};
    const blocksByKey = new Map((playManifest.entityTextures?.blocks || []).map((b) => [b.key, b]));
    check(viewSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 entity showcase render') &&
      (viewSource.match(/^ramh16\(2048\)$/gm) || []).length === 1 &&
      (viewSource.match(/^oclk\(1\)$/gm) || []).length === 1 &&
      (viewSource.match(/^fps16\(30\)$/gm) || []).length === 1 &&
      (viewSource.match(/^syn\(\)$/gm) || []).length === 1 &&
      (viewSource.match(/^ext\(\)$/gm) || []).length === 1 &&
      (viewSource.match(/^mshow\(\)$/gm) || []).length === 1 &&
      (viewSource.match(/^btn\(/gm) || []).length === 0 &&
      (viewSource.match(/^(coldef|colfloor|colwall)\(/gm) || []).length === 0 &&
      viewSource.includes('rgb(119, 158, 253)') &&
      viewSource.includes('scene(0, 112, 860, 128, 0, 65)') &&
      viewSource.includes('fog(160, 160, 160, 2149, 15000)'),
      'entities view static header: Stage 7 Tier 2, 30 Hz, sky 119/158/253, camera 0/112/860 yaw128, fog, one mshow/syn/ext');
    check(viewSource.includes(`romb(9)\nrawY = 58880u16\nrawZ = 1714u16\nipt16(ZERO, rawY, rawZ)`) &&
      (viewSource.match(/^romb\(/gm) || []).length === 1 &&
      (viewSource.match(/^ipt16\(/gm) || []).length === 1,
      'entities view loads only bank 9 entity data at 58880 len 1714');
    check(texDefs.length === 8 && JSON.stringify(texDefs.map((d) => d.slot)) === JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7]) &&
      texDefs.every((d, i) => {
        const key = ENTITY_KEYS[i];
        const g = layout[key];
        const b = blocksByKey.get(key);
        return g && b && d.textureBank === 8 &&
          d.vertexAddr === 58880 + g.vertexOffset && d.vertexCount === g.vertexCount &&
          d.triangleAddr === 58880 + g.triangleOffset && d.triangleCount === g.triangleCount &&
          d.uvAddr === 58880 + g.uvOffset && d.textureAddr === b.offset;
      }),
      'entities view has 8 showcase TEXMESHDEF rebinds (slots 0..7, bank 8 textures, bank 9 geometry at 58880)', {
        texmeshdef: texDefs.length,
      });
    let showcaseOk = false;
    let showcase = null;
    try {
      showcase = parseEntityShowcase(viewSource);
      showcaseOk = showcase.size === 8 && ENTITIES_VIEW_SHOWCASE.every((item) => {
        const d = showcase.get(item.key);
        return d && d.mode === item.mode && d.slot === item.slot &&
          d.xRaw === item.xRaw && d.yRaw === item.yRaw && d.zRaw === item.zRaw;
      });
    } catch (_) { showcaseOk = false; }
    check(showcaseOk &&
      (viewSource.match(/^billb\(/gm) || []).length === 7 &&
      (viewSource.match(/^mesh\(/gm) || []).length === 1 &&
      JSON.stringify((ENTITIES_VIEW_SHOWCASE.find((s) => s.mode === 'mesh') || {}).key) === JSON.stringify('breakableBox'),
      'entities view has 8 showcase draws matching manifest slots/coords/modes (7 billboards + breakableBox mesh)', {
        draws: showcase ? Object.fromEntries(showcase.entries()) : null,
      });
  }

  const staticChecksCount = checks.length;
  const report = {
    schema: 'bssembler-bobomb-stage7-tier2-verify',
    version: 1,
    generator: 'tools/verify-bobomb-entities.mjs',
    url: opts.url,
    files: {
      play: 'bobomb_play.bs',
      manifest: DEFAULT_PLAY_MANIFEST,
      reachability: DEFAULT_REACHABILITY_FILE,
      bsrom: 'bobomb_play.bsrom',
      entitiesView: DEFAULT_ENTITIES_VIEW_FILE,
      mapManifestSha256: EXPECTED.mapManifestSha256,
      mapBsromSha256: EXPECTED.mapBsromSha256,
      playSha256: playScriptSha,
      playCompiledSha256: playCompiledSha,
      bsromSha256: playBsromSha,
      entitiesViewSha256: sha256(viewSource),
    },
    staticChecks: staticChecksCount,
    live: {},
    checks: { total: 0, passed: 0, failed: 0, skipped: 0 },
    checksList: checks,
  };

  const syncReportChecks = () => {
    const failures = checks.filter((c) => !c.ok);
    report.checks = {
      total: checks.length,
      passed: checks.length - failures.length - skipped.length,
      failed: failures.length,
      skipped: skipped.length,
    };
    return failures;
  };
  const finish = (exitCode) => {
    const failures = syncReportChecks();
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of failures) {
        console.error('FAIL ' + c.name + (c.detail !== undefined ? ' :: ' + JSON.stringify(c.detail) : ''));
      }
      if (failures.length) {
        console.error(`FAIL bobomb entities (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS bobomb entities (${checks.length} checks${skipped.length ? `, ${skipped.length} skipped` : ''})`);
        if (report.live.entitiesView) {
          console.log(`  entities view hash ${report.live.entitiesView.hash}`);
          console.log(`  non-sky pixels ${report.live.entitiesView.stats.nonSky}, unique colors ${report.live.entitiesView.stats.uniqueColors}, fps ${report.live.entitiesView.fps}`);
          console.log(`  reference: ${opts.out}`);
        }
      }
    }
    process.exit(exitCode);
  };

  if (opts.skipLive) {
    addSkip('live browser verification', '--skip-live');
    const failures = checks.filter((c) => !c.ok);
    finish(failures.length ? 1 : 0);
    return;
  }

  if (!findBrowserExecutable()) {
    const failures = checks.filter((c) => !c.ok);
    if (failures.length) finish(1);
    const msg = 'SKIP bobomb entities verification (no local Chrome/Chromium executable for live harness)';
    if (opts.requireBrowser) {
      console.error(msg.replace('SKIP', 'FAIL'));
      process.exit(1);
    }
    syncReportChecks();
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.log(msg);
    process.exit(0);
  }

  let harness = null;
  let exitCode = 0;
  try {
    harness = await openLiveHarness({ url: opts.url });
    await harness.backupStorage();
    await harness.loadRom(filePaths.playBsrom);

    const skyColor = [119, 158, 253];
    const captureSceneStats = async (arg) => harness.evaluate(async (a) => {
      const H = window.__bssHarness;
      const data = H.readLogical();
      if (a.storeKey) window[a.storeKey] = new Uint8ClampedArray(data);
      const sky = a.skyColor;
      let nonSky = 0, skyPixels = 0;
      const colors = new Map();
      for (let y = 0; y < 256; y++) {
        for (let x = 0; x < 256; x++) {
          const i = (y * 256 + x) * 4;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const k = r + ',' + g + ',' + b;
          colors.set(k, (colors.get(k) || 0) + 1);
          if (r === sky[0] && g === sky[1] && b === sky[2]) skyPixels++;
          else nonSky++;
        }
      }
      const topColors = [...colors.entries()].sort((p, q) => q[1] - p[1]).slice(0, 8);
      const corners = {
        topLeft: H.regionStats(data, 0, 0, 16, 16, sky),
        topRight: H.regionStats(data, 240, 0, 256, 16, sky),
        bottomLeft: H.regionStats(data, 0, 240, 16, 256, sky),
        bottomRight: H.regionStats(data, 240, 240, 256, 256, sky),
        center: H.regionStats(data, 96, 96, 160, 160, sky),
      };
      const hash = await H.digest(data);
      return {
        width: 256, height: 256,
        nonSky, skyPixels, uniqueColors: colors.size,
        topColors, corners, hash,
      };
    }, arg);

    // ---- live: isolated entity showcase view ----
    const viewRun = await harness.runSource(viewSource, { minFps: 24, settleMs: 900, readLog: false });
    check(!viewRun.compileError && !viewRun.state.err, 'entities view compiles/runs without errors', viewRun.compileError || viewRun.state.err || undefined);
    check(viewRun.state.run === 'RUNNING', 'entities view emulator is RUNNING', viewRun.state.run);
    check(viewRun.state.popupHidden === false, 'entities view emulator popup visible', viewRun.state.popupHidden);
    check(String(viewRun.state.ram) === '2048', 'entities view RAM rows 2048 (64 KB)', viewRun.state.ram);
    let vstate = viewRun.state;
    let viewFps = Number(vstate.fps);
    const fpsSamples = [viewFps];
    for (let i = 0; i < 3 && !(viewFps >= 27 && viewFps <= 35); i++) {
      await sleep(500);
      const s2 = await harness.readState();
      if (s2.run === 'RUNNING') { vstate = s2; viewFps = Number(s2.fps); fpsSamples.push(viewFps); }
    }
    check(Number.isFinite(viewFps) && viewFps >= LIVE_THRESHOLDS.fpsMin && viewFps <= 40,
      'entities view render FPS >= 24 (30 Hz target)',
      { fps: vstate.fps, samples: fpsSamples });

    const viewStats = await captureSceneStats({ storeKey: '__bssStage7EntitiesData', skyColor });
    const viewPng = await harness.captureLogicalPng();
    const viewPngInfo = pngInfo(viewPng, 'stage7 tier2 entities view');
    check(viewPngInfo.width === 256 && viewPngInfo.height === 256, 'entities view PNG is 256x256 logical', viewPngInfo);
    const skyKey = skyColor.join(',');
    check(['topLeft', 'topRight', 'bottomLeft', 'bottomRight'].every((k) => {
      const r = viewStats.corners[k];
      return r.unique === 1 && r.sky === r.n && r.top[0][0] === skyKey;
    }), 'entities view corners are flat sky color 119,158,253', {
      topLeft: viewStats.corners.topLeft.top[0][0],
      centerNonSky: viewStats.corners.center.nonSky,
    });
    check(viewStats.nonSky > LIVE_THRESHOLDS.nonSkyMin,
      `entities view has substantial non-sky pixels (> ${LIVE_THRESHOLDS.nonSkyMin})`, {
        nonSky: viewStats.nonSky, skyPixels: viewStats.skyPixels,
      });
    check(viewStats.uniqueColors >= LIVE_THRESHOLDS.uniqueColorsMin,
      `entities view has >= ${LIVE_THRESHOLDS.uniqueColorsMin} unique colors`, {
        uniqueColors: viewStats.uniqueColors, topColors: viewStats.topColors,
      });
    check(!!viewStats.hash && viewStats.hash.length === 64, 'entities view screenshot SHA-256 recorded', viewStats.hash);

    // ---- live: per-entity draw stripping + signature colors ----
    const variants = {};
    for (const key of ENTITY_KEYS) {
      const spec = SPRITE_CHECKS[key];
      const variantSource = stripEntityDraw(viewSource, key);
      const vrun = await harness.runSource(variantSource, { minFps: 24, settleMs: 650, readLog: false });
      check(!vrun.compileError && !vrun.state.err,
        `entities view variant without ${key} draw compiles/runs`, vrun.compileError || vrun.state.err || undefined);
      if (vrun.compileError || vrun.state.err) continue;
      const diff = await harness.evaluate(() => {
        const base = window.__bssStage7EntitiesData;
        const cur = window.__bssHarness.readLogical();
        let n = 0, minx = 999, maxx = -1, miny = 999, maxy = -1;
        const sig = {
          yellow: 0, red: 0, green: 0, white: 0, dark: 0, brown: 0,
          starYellow: 0, heartRed: 0, boxBrown: 0,
        };
        for (let y = 0; y < 256; y++) {
          for (let x = 0; x < 256; x++) {
            const i = (y * 256 + x) * 4;
            if (base[i] === cur[i] && base[i + 1] === cur[i + 1] && base[i + 2] === cur[i + 2]) continue;
            n++;
            if (x < minx) minx = x; if (x > maxx) maxx = x;
            if (y < miny) miny = y; if (y > maxy) maxy = y;
            const r = base[i], g = base[i + 1], b = base[i + 2];
            if (r >= 180 && g >= 180 && b <= 40) sig.yellow++;
            if (r >= 150 && g <= 60 && b <= 60) sig.red++;
            if (g >= 120 && g >= r * 1.5 && g >= b * 1.5) sig.green++;
            if (r >= 230 && g >= 230 && b >= 230) sig.white++;
            if (r <= 80 && g <= 80 && b <= 80) sig.dark++;
            if (r >= 70 && g >= 15 && b <= 45 && r > g && g >= b) sig.brown++;
            if (r >= 180 && g >= 150 && b <= 120) sig.starYellow++;
            if (r >= 100 && g <= 40 && b <= 40) sig.heartRed++;
            if (r >= 50 && g >= 20 && b <= 40 && r > g) sig.boxBrown++;
          }
        }
        return { n, bbox: n ? [minx, miny, maxx, maxy] : null, signatures: sig };
      });
      variants[key] = diff;
      check(diff.n > spec.changedMin,
        `entities view renders ${key} (removing its draw changes > ${spec.changedMin} px)`, {
          changed: diff.n, bbox: diff.bbox, min: spec.changedMin,
        });
      const sigEntries = Object.entries(spec.signatures);
      const sigOk = sigEntries.every(([cat, def]) => (diff.signatures[cat] || 0) > def.min);
      check(sigOk,
        `${key} pixels include ${sigEntries.map(([, d]) => d.label).join(' + ')} signature colors`, {
          counts: Object.fromEntries(sigEntries.map(([cat]) => [cat, diff.signatures[cat] || 0])),
          thresholds: Object.fromEntries(sigEntries.map(([cat, def]) => [cat, def.min])),
        });
    }

    // ---- live: removing all entity draws collapses to pure sky ----
    let noDrawSource = viewSource;
    for (const key of ENTITY_KEYS) noDrawSource = stripEntityDraw(noDrawSource, key);
    const noDrawRun = await harness.runSource(noDrawSource, { minFps: 24, settleMs: 650, readLog: false });
    check(!noDrawRun.compileError && !noDrawRun.state.err,
      'entities view variant without all 8 entity draws compiles/runs', noDrawRun.compileError || noDrawRun.state.err || undefined);
    let allRemoved = null;
    if (!noDrawRun.compileError && !noDrawRun.state.err) {
      const noDrawStats = await captureSceneStats({ storeKey: null, skyColor });
      const diff = await harness.evaluate(() => {
        const base = window.__bssStage7EntitiesData;
        const cur = window.__bssHarness.readLogical();
        let n = 0;
        for (let i = 0; i < 256 * 256 * 4; i += 4) {
          if (base[i] !== cur[i] || base[i + 1] !== cur[i + 1] || base[i + 2] !== cur[i + 2]) n++;
        }
        return n;
      });
      allRemoved = {
        changed: diff,
        nonSky: noDrawStats.nonSky,
        skyPixels: noDrawStats.skyPixels,
        uniqueColors: noDrawStats.uniqueColors,
        hash: noDrawStats.hash,
      };
      check(diff > LIVE_THRESHOLDS.allRemovedChangedMin,
        `removing all 8 entity draws changes > ${LIVE_THRESHOLDS.allRemovedChangedMin} px`, { changed: diff });
      check(noDrawStats.nonSky === 0 && noDrawStats.skyPixels === 65536 && noDrawStats.uniqueColors === 1,
        'entities view without draws collapses to pure sky (0 non-sky px, 1 unique color)', allRemoved);
    }

    report.live = {
      entitiesView: {
        hash: viewStats.hash,
        fps: vstate.fps,
        fpsSamples,
        stats: {
          nonSky: viewStats.nonSky, skyPixels: viewStats.skyPixels,
          uniqueColors: viewStats.uniqueColors, topColors: viewStats.topColors,
        },
        corners: viewStats.corners,
        variants,
        allRemoved,
        png: {
          file: 'stage7-tier2-entities-view.png',
          width: viewPngInfo.width, height: viewPngInfo.height, bytes: viewPngInfo.bytes,
        },
      },
    };

    const failures = syncReportChecks();
    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, 'stage7-tier2-entities-view.png'), viewPng);
      fs.writeFileSync(path.join(opts.out, 'stage7-tier2-verification.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL bobomb entities: ' + (err && err.stack ? err.stack : err));
    exitCode = 1;
  } finally {
    if (harness) {
      try { await harness.restoreStorage(); } catch (_) { /* ignore */ }
      try { await harness.close(); } catch (_) { /* ignore */ }
    }
  }
  finish(exitCode);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
