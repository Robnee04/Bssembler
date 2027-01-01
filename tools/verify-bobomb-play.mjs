#!/usr/bin/env node
/* Stage 7 Tier 2 live verification for the Bob-omb Battlefield playable slice.
 *
 * Drives the real Bssembler page through the shared isolated live browser
 * harness (tools/lib/live-harness.mjs) with trusted CDP keyboard input:
 *  - loads bobomb_play.bsrom, compiles/runs bobomb_play.bs
 *  - validates v5 manifest hashes, frozen Stage 0-5 map artifacts, 10-bank
 *    BSROM (banks 8/9 entity data), Tier 2 bases/slots/budgets, and the
 *    deterministic headless route proof
 *  - checks initial spawn telemetry (8 OUT16 values), I entity telemetry
 *    (8 OUT16 values) and initial 256x256 view
 *  - verifies the medium-poly Mario player model rendered by diffing the spawn
 *    frame against a variant with the slot 17/28 MESH draw instructions removed
 *  - exercises walk/strafe/orbit/jump/respawn with real keys
 *  - drives the reachability routes (all 8 red coins, mountain climb with the
 *    two ramp jumps, bridge crossing with live wall-collision strafe test,
 *    fall-out respawn) using closed-loop P telemetry
 *  - validates grounded telemetry against the decoded Stage 4 collision data
 *    (no floor clipping) and checks the 30 fps loop / headroom probe
 *
 * Writes play-verification.json and reference PNGs under
 * bobomb-assets/reference/ only when every check passes.
 *
 * Usage:
 *   node tools/verify-bobomb-play.mjs [--url http://127.0.0.1:8000/index.html]
 *                                     [--assets bobomb-assets] [--out bobomb-assets/reference]
 *                                     [--require-browser] [--json]
 *                                     [--skip-routes] [--routes name,name]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openLiveHarness, findBrowserExecutable, sleep } from './lib/live-harness.mjs';
import { assembleBscript } from '../meshEditor/exporter.js';
import {
  DEFAULT_PLAY_MANIFEST,
  DEFAULT_REACHABILITY_FILE,
  DEFAULT_ENTITIES_VIEW_FILE,
  ENTITY_RUNTIME_SLOT,
  parseBsromText,
  simulateRoute,
  loadBobombAssets,
  PLAY_PLATFORMS,
  PLAY_LAUNCHERS,
  PLAY_COLLISION_DATASET_IDS,
  ELEVATOR_SLOT,
  CANNON_MARKER_SLOT,
} from './sm64/profiles/bobomb-stage6.mjs';
import { createGameplaySim, Collision } from './sm64/play-sim.mjs';
import {
  GAMEPLAY_PHYSICS_DEFAULTS,
  GAMEPLAY_KEY_CODES,
  GAMEPLAY_TELEMETRY_FIELDS,
  ENTITY_TELEMETRY_KEY,
  GAMEPLAY_ENTITY_TELEMETRY_FIELDS,
} from './sm64/gameplay-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TELEMETRY_FIELDS = GAMEPLAY_TELEMETRY_FIELDS;
const PLAYER_CHANGED_MIN = 150;
const PLAYER_RED_MIN = 20;
const PLAYER_BLUE_MIN = 20;
const PLAYER_BROWN_MIN = 5;

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8000/index.html',
    assets: path.join(ROOT, 'bobomb-assets'),
    out: path.join(ROOT, 'bobomb-assets', 'reference'),
    requireBrowser: false,
    json: false,
    skipRoutes: false,
    routes: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') opts.url = argv[++i];
    else if (arg === '--assets') opts.assets = path.resolve(argv[++i]);
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--require-browser') opts.requireBrowser = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--skip-routes') opts.skipRoutes = true;
    else if (arg === '--routes') opts.routes = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function padBank(raw, byteLen) {
  const padded = Buffer.alloc(byteLen);
  if (raw) Buffer.from(raw).copy(padded, 0, 0, Math.min(raw.length, byteLen));
  return padded;
}
function modYawDelta(from, to) {
  let d = (to - from) % 256;
  if (d > 128) d -= 256;
  if (d < -128) d += 256;
  return d;
}
function yawToVector(dx, dz) {
  return (Math.round((Math.atan2(dx, dz) * 256) / (Math.PI * 2)) & 255);
}
function s16(v) {
  v = v & 0xffff;
  return v >= 0x8000 ? v - 0x10000 : v;
}
function parseTelemetryValues(vals) {
  if (!Array.isArray(vals) || vals.length < 8) return { ok: false, raw: vals || [] };
  const raw = (vals.length > 8 ? vals.slice(vals.length - 8) : vals).map((v) => Number(v));
  if (raw.some((v) => !Number.isFinite(v))) return { ok: false, raw };
  return {
    ok: true,
    raw,
    xRaw: s16(raw[0]),
    yRaw: s16(raw[1]),
    zRaw: s16(raw[2]),
    camYaw: ((raw[3] % 256) + 256) % 256,
    onGround: raw[4] ? 1 : 0,
    vyRaw: s16(raw[5]),
    respawns: raw[6] & 255,
    groundHRaw: s16(raw[7]),
  };
}

// Play spawn variant: remove the two Mario MESH draw instructions (slot 17
// flat body + slot 28 textured atlas) immediately before the single mshow().
// Everything else in the deterministic spawn frame stays identical so the
// pixel diff isolates the rendered player model.
function stripPlayerDraws(source) {
  const lines = source.split(/\r?\n/);
  const mshowIdx = lines.findIndex((line) => /^mshow\(\)$/.test(line));
  if (mshowIdx < 0) throw new Error('Play mshow marker not found');
  const drawLine = 'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)';
  const remove = new Set();
  for (let i = Math.max(0, mshowIdx - 24); i < mshowIdx; i++) {
    const slot = lines[i];
    if (slot !== 'bslot = 17' && slot !== 'bslot = 28') continue;
    if (lines[i - 1] !== 'tmp8 = 0' || lines[i - 2] !== 'flag = 0' ||
        lines[i - 3] !== 'sgn = faceYaw' || lines[i + 1] !== drawLine) continue;
    remove.add(i);
    remove.add(i + 1);
  }
  if (remove.size !== 4) {
    throw new Error(`Expected two player MESH draws (slots 17 and 28) before mshow, found ${remove.size / 2}`);
  }
  return lines.filter((_, i) => !remove.has(i)).join('\n');
}

class PlayPageDriver {
  constructor(harness) {
    this.h = harness;
    this.logCursor = 0;
  }
  resetLogCursor() { this.logCursor = 0; }
  async newLogValues() {
    const all = await this.h.readLog();
    const out = all.slice(this.logCursor);
    this.logCursor = all.length;
    return out;
  }
  async telemetry() {
    let collected = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.h.keyDown('p');
      await sleep(50);
      await this.h.keyUp('p');
      await sleep(45);
      collected = collected.concat(await this.newLogValues());
      if (collected.length >= 8) break;
    }
    const parsed = parseTelemetryValues(collected);
    parsed.emittedCount = collected.length;
    if (!parsed.ok) parsed.collected = collected;
    return parsed;
  }
  async keyHold(key, ms) {
    await this.h.keyDown(key);
    await sleep(Math.max(1, Math.round(ms)));
    await this.h.keyUp(key);
    await sleep(20);
  }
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
    console.log(`Usage: node tools/verify-bobomb-play.mjs [options]

Options:
  --url <url>         Bssembler page URL (default: http://127.0.0.1:8000/index.html)
  --assets <dir>      Generated asset folder (default: <repo>/bobomb-assets)
  --out <dir>         Reference output folder (default: <repo>/bobomb-assets/reference)
  --require-browser   Fail instead of skipping when no local browser is available
  --json              Print the full verification report as JSON
  --skip-routes       Skip live traversal routes (component checks only)
  --routes a,b,c      Limit live traversal to selected route names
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
  const manifestPath = path.join(assetsDir, 'bobomb_map.manifest.json');
  const playManifestPath = path.join(assetsDir, DEFAULT_PLAY_MANIFEST);
  const reachabilityPath = path.join(assetsDir, DEFAULT_REACHABILITY_FILE);
  const playBsPath = path.join(assetsDir, 'bobomb_play.bs');
  const bsromPath = path.join(assetsDir, 'bobomb_map.bsrom');
  const playBsromPath = path.join(assetsDir, 'bobomb_play.bsrom');
  const propsViewPath = path.join(assetsDir, 'bobomb_props_view.bs');
  const entitiesViewPath = path.join(assetsDir, DEFAULT_ENTITIES_VIEW_FILE);
  const requiredFiles = { manifestPath, playManifestPath, reachabilityPath, playBsPath, bsromPath, playBsromPath, propsViewPath, entitiesViewPath };
  const missing = [];
  for (const [name, p] of Object.entries(requiredFiles)) {
    if (!fs.existsSync(p)) missing.push(`${name}: ${p}`);
  }
  if (missing.length) {
    console.error('Missing Stage 7 play artifacts (run node tools/build-bobomb-play.mjs first):\n  ' + missing.join('\n  '));
    process.exit(1);
  }

  const mapManifestText = fs.readFileSync(manifestPath, 'utf8');
  const mapManifest = JSON.parse(mapManifestText);
  const playManifestText = fs.readFileSync(playManifestPath, 'utf8');
  const playManifest = JSON.parse(playManifestText);
  const reachabilityText = fs.readFileSync(reachabilityPath, 'utf8');
  const reachability = JSON.parse(reachabilityText);
  const playSource = fs.readFileSync(playBsPath, 'utf8');
  const bsromText = fs.readFileSync(bsromPath, 'utf8');
  const playBsromText = fs.readFileSync(playBsromPath, 'utf8');
  const propsViewSource = fs.readFileSync(propsViewPath, 'utf8');
  const entitiesViewSource = fs.readFileSync(entitiesViewPath, 'utf8');
  let assets;
  try {
    assets = loadBobombAssets(assetsDir);
  } catch (err) {
    console.error('Could not load collision assets: ' + err.message);
    process.exit(1);
  }
  const mapManifestSha = sha256(mapManifestText);
  const bsromSha = sha256(bsromText);
  const playBsromSha = sha256(playBsromText);
  const playSha = sha256(playSource);
  const propsViewSha = sha256(propsViewSource);
  const entitiesViewSha = sha256(entitiesViewSource);

  // ---- static / manifest checks -----------------------------------------
  check(mapManifest.schema === 'bssembler-bobomb-map-manifest' && mapManifest.version === 5,
    'v2 handedness-corrected map manifest schema/version intact', { version: mapManifest.version });
  check(mapManifest.coordinateSystem?.xMirrored === true && /mirrored on X/.test(mapManifest.coordinateSystem?.handednessCorrection || ''),
    'map manifest records v2 X-mirror handedness correction', mapManifest.coordinateSystem);
  check(reachability.validation && reachability.validation.allOk === true,
    'headless reachability routes all valid', reachability.validation && reachability.validation.results ? Object.fromEntries(Object.entries(reachability.validation.results).map(([k, v]) => [k, v.ok])) : undefined);
  check(playManifest.schema === 'bssembler-bobomb-play-manifest' && playManifest.version === 5 &&
    playManifest.generator === 'tools/build-bobomb-play.mjs',
    'play manifest schema/version 5', { schema: playManifest.schema, version: playManifest.version, generator: playManifest.generator });
  check(playManifest.bsrom?.sha256 === playBsromSha && playManifest.bsrom?.bytes === Buffer.byteLength(playBsromText, 'utf8') &&
    playManifest.bsrom?.banks === 10,
    'play manifest bobomb_play.bsrom hash/bytes/10 banks match file', { expected: playManifest.bsrom?.sha256, actual: playBsromSha, banks: playManifest.bsrom?.banks });
  check(playManifest.propsView?.sha256 === propsViewSha,
    'play manifest props view hash matches file', { expected: playManifest.propsView?.sha256, actual: propsViewSha });
  const entitiesViewCompiled = await assembleBscript(entitiesViewSource);
  check(playManifest.entitiesView?.file === DEFAULT_ENTITIES_VIEW_FILE &&
    playManifest.entitiesView?.sha256 === entitiesViewSha &&
    playManifest.entitiesView?.bytes === Buffer.byteLength(entitiesViewSource, 'utf8') &&
    playManifest.entitiesView?.compiledBytes === entitiesViewCompiled.bytes.length,
    'play manifest entities view hash/bytes/compiled bytes match file', {
      sha256: entitiesViewSha, bytes: Buffer.byteLength(entitiesViewSource, 'utf8'),
      compiledBytes: entitiesViewCompiled.bytes.length,
    });
  check(playManifest.source?.entitySource?.module === 'tools/sm64/entity-props.mjs' &&
    playManifest.source?.entitySource?.tablesModule === 'tools/sm64/entity-tables.mjs' &&
    playManifest.source?.entitySource?.schema === 'bssembler-bobomb-actor-entities',
    'play manifest records Tier 2 entity source modules', {
      module: playManifest.source?.entitySource?.module,
      tablesModule: playManifest.source?.entitySource?.tablesModule,
    });
  const playBsromBanks = parseBsromText(playBsromText);
  const bank8Len = playManifest.bsrom?.bankBytes?.[8];
  const bank9Len = playManifest.bsrom?.bankBytes?.[9];
  const bank8 = padBank(playBsromBanks.get(8), bank8Len || 0);
  const bank9 = padBank(playBsromBanks.get(9), bank9Len || 0);
  check(playBsromBanks.size === 10 &&
    playManifest.bsrom?.frozenBanksPreserved?.join(',') === '0,1,2,3' &&
    playManifest.bsrom?.entityTextureBank === 8 && playManifest.bsrom?.entityGeometryBank === 9 &&
    bank8Len === 21568 && bank8.length === 21568 &&
    sha256(bank8) === playManifest.bsrom?.bankHashes?.[8] &&
    bank8Len === playManifest.entityTextures?.bytes && playManifest.entityTextures?.count === 8 &&
    bank9Len === 1714 && bank9.length === 1714 &&
    sha256(bank9) === playManifest.bsrom?.bankHashes?.[9] &&
    bank9Len === playManifest.entityGeometry?.packageBytes &&
    playManifest.entityGeometry?.packageSha256 === sha256(bank9),
    'play BSROM banks 8/9 are Tier 2 entity textures (21568 B) + geometry/tables (1714 B)', {
      banks: [...playBsromBanks.keys()].sort((a, b) => a - b),
      bank8: { bytes: bank8.length, sha256: sha256(bank8) },
      bank9: { bytes: bank9.length, sha256: sha256(bank9) },
    });
  check(playManifest.source.mapManifestSha256 === mapManifestSha,
    'play manifest source.mapManifestSha256 matches frozen map manifest', { expected: playManifest.source.mapManifestSha256, actual: mapManifestSha });
  check(playManifest.source.mapBsromSha256 === bsromSha,
    'play manifest source.mapBsromSha256 matches frozen BSROM', { expected: playManifest.source.mapBsromSha256, actual: bsromSha });
  check(playManifest.source.frozenStage0To5Preserved === true, 'play manifest records frozen Stage 0-5 preservation');
  check(playManifest.script.sha256 === playSha, 'play script sha256 matches manifest', { expected: playManifest.script.sha256, actual: playSha });
  check(playManifest.source.reachabilitySha256 === sha256(reachabilityText), 'reachability sha256 matches play manifest');
  check(playManifest.script.fixedStepHz === 30, 'play manifest fixed step is 30 Hz');
  const keyObj = playManifest.controls || {};
  const expectedControls = { ...GAMEPLAY_KEY_CODES };
  check(Object.entries(expectedControls).every(([k, v]) => keyObj[k] === v), 'play manifest keyboard mapping matches runtime', { expected: expectedControls, actual: keyObj });
  check(Array.isArray(playManifest.telemetry?.fields) && JSON.stringify(playManifest.telemetry.fields) === JSON.stringify(TELEMETRY_FIELDS) &&
    playManifest.entityTelemetry?.key === ENTITY_TELEMETRY_KEY &&
    playManifest.entityTelemetry?.count === 8 &&
    JSON.stringify(playManifest.entityTelemetry?.fields) === JSON.stringify(GAMEPLAY_ENTITY_TELEMETRY_FIELDS),
    'play manifest telemetry fields/order match P 8-value + I 8-entity-value OUT16 protocols', {
      telemetry: playManifest.telemetry, entityTelemetry: playManifest.entityTelemetry,
    });
  check(playManifest.physic?.ok !== false && playManifest.budget?.ok !== false, 'play manifest budget ok', playManifest.budget);
  check(playManifest.budget.requiredBytes <= 65536 && playManifest.budget.headroomBytes > 0, 'RAM budget fits 64 KB', {
    requiredBytes: playManifest.budget.requiredBytes, headroomBytes: playManifest.budget.headroomBytes,
  });
  {
    const b = playManifest.bases;
    const bud = playManifest.budget;
    check(b.payloadBase === 7168 && b.collisionBase === 36352 && b.spawnBase === 49152 &&
          b.propBase === 50688 && b.playerGeomBase === 51712 && b.entityDataBase === 58880 &&
          b.entityStateBase === 60594 &&
          b.payloadBase + bud.payloadBytes <= b.collisionBase &&
          b.collisionBase + bud.collisionBytes <= b.spawnBase &&
          b.spawnBase + bud.spawnBytes <= b.propBase &&
          b.propBase + bud.propBytes <= b.playerGeomBase &&
          b.playerGeomBase + bud.playerGeomBytes <= b.entityDataBase &&
          b.entityStateBase === b.entityDataBase + bud.entityDataBytes &&
          b.entityStateBase + bud.entityStateBytes <= 65536 - bud.runtimeReserveBytes &&
          bud.requiredBytes === b.entityDataBase + bud.entityDataBytes + bud.runtimeReserveBytes &&
          bud.entityDataBytes === 1714 && bud.entityStateBytes === 107 &&
          bud.runtimeReserveBytes === 4096 && bud.requiredBytes === 64690 && bud.headroomBytes === 846 &&
          bud.headroomBytes === 65536 - bud.requiredBytes,
      'play RAM bases ordered (payload 7168 .. entityData 58880/state 60594) + 4096 reserve = 64690/65536 (846 headroom)', {
        bases: b, requiredBytes: bud.requiredBytes, headroomBytes: bud.headroomBytes,
      });
  }
  check(playManifest.budget.programBytes <= playManifest.bases.payloadBase - 256,
    'play program fits below payloadBase with 256-byte gap', { programBytes: playManifest.budget.programBytes, payloadBase: playManifest.bases.payloadBase });
  check(playManifest.bases.meshDataBase >= 0 && playManifest.bases.meshDataBase + playManifest.budget.meshBytes <= playManifest.budget.programBytes,
    'mesh table blob lies inside compiled program image', { meshDataBase: playManifest.bases.meshDataBase, meshBytes: playManifest.budget.meshBytes, programBytes: playManifest.budget.programBytes });
  const playCompiled = await assembleBscript(playSource);
  check(playCompiled.bytes.length === playManifest.script.compiledBytes && sha256(playCompiled.bytes) === playManifest.script.compiledSha256 &&
    playManifest.script.scriptBytes === 39328 && playManifest.script.compiledBytes === 6732 &&
    playManifest.script.sha256 === '51c035dbe9030f27ef8937b50026049a9473dc1feadbd6b8669708397964737b' &&
    playManifest.script.compiledSha256 === '3d194e3dd1c9e9c4c776a70d8495703c8d84ebfb030cae9247049aaa12edad66',
    'play script compiles to manifest byte count + hash (39328 B -> 6732 B)', {
      actualBytes: playCompiled.bytes.length, actualSha: sha256(playCompiled.bytes),
    });
  {
    const bankLoads = [
      [1, playManifest.bases.payloadBase, playManifest.budget.payloadBytes],
      [2, playManifest.bases.collisionBase, playManifest.budget.collisionBytes],
      [3, playManifest.bases.spawnBase, playManifest.budget.spawnBytes],
      [5, playManifest.bases.propBase, playManifest.budget.propBytes],
      [7, playManifest.bases.playerGeomBase, playManifest.budget.playerGeomBytes],
      [9, playManifest.bases.entityDataBase, playManifest.budget.entityDataBytes],
    ];
    const meshdefCount = (playSource.match(/^meshdef\(/gm) || []).length;
    const texmeshdefCount = (playSource.match(/^texmeshdef\(/gm) || []).length;
    const entityKeys = (playManifest.entityTables?.list || []).map((t) => t.key);
    const entityLoopsOk = entityKeys.length === 8 && entityKeys.every((key) =>
      playSource.includes(`loc:ent_${key}_loop`) && playSource.includes(`loc:ent_${key}_next`) &&
      playSource.includes(`loc:ent_${key}_draw`));
    check(playSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 + medium-poly Mario playable slice') &&
      (playSource.match(/^btn\(/gm) || []).length === 11 &&
      (playSource.match(/^out16\(/gm) || []).length === 16 &&
      (playSource.match(/^mesh\(/gm) || []).length === 35 &&
      (playSource.match(/^billb\(/gm) || []).length === 48 &&
      meshdefCount === 4 && texmeshdefCount === 33 &&
      (playSource.match(/^romb\(/gm) || []).length === 6 &&
      bankLoads.every(([bank, addr, len]) => playSource.includes(
        `romb(${bank})\nrawY = ${addr}u16\nrawZ = ${len}u16\nipt16(ZERO, rawY, rawZ)`)) &&
      playSource.includes('btn(73, kent)') &&
      playSource.includes('; --- I edge entity telemetry: exactly 8 OUT16 values ---') &&
      ['reset_player', 'probe_floor_all', 'read_entity_record', 'check_entity_overlap']
        .every((name) => playSource.includes(`loc:${name}`)) &&
      entityLoopsOk &&
      playSource.includes('rawX = 3000u16\nrawY = 500u16\nrawZ = 1200u16\nwx = 44u16\nwz = 100u16'),
      'play source is Stage 7 Tier 2 (11 btn, 16 OUT16, 6 bank loads 1/2/3/5/7/9, 33 TEXMESHDEF, 4 MESHDEF, 8 entity loops, hidden star 3000/500/1200)', {
        btn: (playSource.match(/^btn\(/gm) || []).length,
        out16: (playSource.match(/^out16\(/gm) || []).length,
        mesh: (playSource.match(/^mesh\(/gm) || []).length,
        billb: (playSource.match(/^billb\(/gm) || []).length,
        meshdefCount, texmeshdefCount, entityLoopsOk,
      });
  }
  const collisionSlots = playManifest.collisionSlots || [];
  check(collisionSlots.length === 2 && collisionSlots.some((s) => s.slot === 0 && s.datasetId === 0) && collisionSlots.some((s) => s.slot === 1 && s.datasetId === 4),
    'play collision slots include area1 (slot 0) and seesaw_placed (slot 1)', collisionSlots);
  const player = playManifest.player || {};
  check(player.placeholder === false && player.kind === 'mario-player-model' &&
        player.model === 'mario_medium_poly' && player.lod === 'medium_poly_body' &&
        player.facing === 'yaw' &&
        JSON.stringify(player.slots) === JSON.stringify([17, 28]) &&
        player.flatSlot === 17 && player.atlasSlot === 28 &&
        player.flat?.vertexCount === 270 && player.flat?.triangleCount === 466 &&
        player.atlas?.vertexCount === 50 && player.atlas?.triangleCount === 48 &&
        player.atlas?.texture?.bank === 6 && player.atlas?.texture?.offset === 0,
    'play player is medium-poly Mario model (slots 17/28, flat 466 tris + atlas 48 tris)', {
      model: player.model, slots: player.slots, flat: player.flat?.triangleCount, atlas: player.atlas?.triangleCount,
    });
  check(playManifest.props?.seesaw_platform?.selected === true && playManifest.props?.seesaw_platform?.collision?.datasetId === 4,
    'selected prop: seesaw bridge geometry + collision', playManifest.props?.seesaw_platform);
  check(playManifest.props?.checkerboard_lift?.selected === true && playManifest.props?.checkerboard_lift?.meshSlot === ELEVATOR_SLOT,
    'selected prop: checkerboard lift platform', playManifest.props?.checkerboard_lift);
  check(playManifest.props?.cannon_launcher?.selected === true && playManifest.props?.cannon_launcher?.meshSlot === CANNON_MARKER_SLOT,
    'selected prop: cannon launcher trigger', playManifest.props?.cannon_launcher);
  check(playManifest.props?.bubble_trees?.selected === true && playManifest.props?.signposts?.selected === true &&
        playManifest.props?.warp_nodes?.selected === true && playManifest.props?.chain_chomp_gate?.selected === true &&
        playManifest.props?.grate_door?.selected === true && Array.isArray(playManifest.props?.excluded) && playManifest.props.excluded.length === 0,
    'Stage 7 Tier 1 props selected: trees, signs, warps, gate, grate', playManifest.props?.excluded);
  check(reachability.propRequirements?.gate?.required === false && reachability.propRequirements?.warp_node?.required === false,
    'red-coin reachability proves gate and scripted warps are not required');
  check(JSON.stringify(reachability.routes.redCoins.map((r) => r.coinIndex)) === JSON.stringify([30, 31, 32, 33, 34, 35, 36, 37]),
    'reachability covers all 8 red coins in source record order', reachability.routes.redCoins.map((r) => r.coinIndex));
  const meshLayoutSlots = (playManifest.meshes?.layout || []).map((m) => m.slot);
  const slotEntries = playManifest.slots?.entries || [];
  const slot29 = slotEntries.find((e) => e.runtimeSlot === ENTITY_RUNTIME_SLOT);
  check(JSON.stringify(meshLayoutSlots) === JSON.stringify([ELEVATOR_SLOT, CANNON_MARKER_SLOT, 27]) &&
        playManifest.meshes?.totalBytes === 282 &&
        playManifest.slots?.used === 30 &&
        playManifest.slots?.limit === 32 &&
        JSON.stringify(playManifest.slots?.free) === JSON.stringify([30, 31]) &&
        JSON.stringify(playManifest.slots?.entityRuntime) === JSON.stringify([ENTITY_RUNTIME_SLOT]) &&
        slotEntries.length === 30 && slot29?.kind === 'entity-dynamic-slot' &&
        slot29?.model === 'tier2_core_entities',
    'mesh layout blob is 282 B with lift/cannon/warp slots 20/21/27; 30/32 slots used, entity runtime slot 29', {
      meshLayoutSlots, meshBytes: playManifest.meshes?.totalBytes, free: playManifest.slots?.free,
      slot29,
    });
  {
    const ent = playManifest.entities || {};
    const tables = ent.tables || {};
    const counts = ['yellowCoin', 'redCoin', 'bobomb', 'goomba', 'breakableBox', 'oneUp', 'heart', 'star']
      .map((k) => tables[k]?.count);
    const stateBytes = ['yellowCoin', 'redCoin', 'bobomb', 'goomba', 'breakableBox', 'oneUp', 'heart', 'star']
      .reduce((n, k) => n + (tables[k]?.count || 0), 0);
    check(ent.runtimeSlot === ENTITY_RUNTIME_SLOT && ent.dynamicSlotRebind === true &&
      JSON.stringify(counts) === JSON.stringify([68, 8, 12, 11, 5, 1, 1, 1]) &&
      stateBytes === 107 && playManifest.entityTables?.stateBytes === 107 &&
      playManifest.entityGeometry?.bank === 9 && playManifest.entityGeometry?.bytes === 858 &&
      playManifest.entityGeometry?.tableBytes === 856 && playManifest.entityGeometry?.packageBytes === 1714 &&
      playManifest.entityTextures?.bank === 8 && playManifest.entityTextures?.bytes === 21568 &&
      playManifest.entityTextures?.count === 8 &&
      JSON.stringify(ent.hiddenRedCoinStar?.positionRawQ88) === JSON.stringify([3000, 500, 1200]) &&
      ent.hiddenRedCoinStar?.triggerCount === 8,
      'Tier 2 entity manifest: 8 tables (68/8/12/11/5/1/1/1, 107 state B), banks 8/9, hidden red-coin star 3000/500/1200', {
        counts, stateBytes,
        hiddenRedCoinStar: ent.hiddenRedCoinStar,
      });
  }

  // Validate the route proof with the pure-JS shared simulator.
  const nodeSim = createGameplaySim({
    datasets: PLAY_COLLISION_DATASET_IDS.map((id) => assets.builtDatasets[id]),
    physics: GAMEPLAY_PHYSICS_DEFAULTS,
    platforms: PLAY_PLATFORMS,
    launchers: PLAY_LAUNCHERS,
    spawn: { xRaw: 3279, yRaw: 0, zRaw: 3232, yawByte: 160 },
  });
  const allRoutes = [
    reachability.routes.mountain,
    reachability.routes.bridge,
    reachability.routes.fall,
    ...reachability.routes.redCoins,
  ];
  let headlessRoutesOk = true;
  for (const route of allRoutes) {
    const clone = JSON.parse(JSON.stringify(route));
    const res = simulateRoute(nodeSim, clone, { arriveTol: 22, arriveYTol: 40 });
    if (!res.ok) headlessRoutesOk = false;
  }
  check(headlessRoutesOk, 'pure-JS simulator validates all reachability routes from reachability.json');

  // ---- browser availability ---------------------------------------------
  if (!findBrowserExecutable()) {
    const msg = 'SKIP bobomb play verification (no local Chrome/Chromium executable)';
    if (opts.requireBrowser) {
      console.error(msg.replace('SKIP', 'FAIL'));
      process.exit(1);
    }
    console.log(msg);
    return;
  }

  let harness = null;
  let exitCode = 0;
  const report = {
    schema: 'bssembler-bobomb-play-verify',
    version: 2,
    generator: 'tools/verify-bobomb-play.mjs',
    url: opts.url,
    files: {
      play: 'bobomb_play.bs', bsrom: 'bobomb_play.bsrom', mapBsrom: 'bobomb_map.bsrom', manifest: DEFAULT_PLAY_MANIFEST, reachability: DEFAULT_REACHABILITY_FILE,
      playSha256: playSha, mapManifestSha256: mapManifestSha, mapBsromSha256: bsromSha, playBsromSha256: playBsromSha,
    },
    staticChecks: checks.length,
    routes: {},
  };

  try {
    harness = await openLiveHarness({ url: opts.url });
    await harness.backupStorage();
    await harness.loadRom(playBsromPath);
    const driver = new PlayPageDriver(harness);

    const blur = async () => { await harness.blurActive(); };
    const stateOf = async () => {
      const st = await harness.readState();
      st.binaryBytes = await harness.evaluate(() => document.getElementById('binary-code').value.replace(/[^01]/g, '').length / 8);
      return st;
    };
    const captureStats = async (storeName, storeKey) => harness.evaluate(async (arg) => {
      const cv = document.getElementById('screen');
      const c = document.createElement('canvas');
      c.width = 256; c.height = 256;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(cv, 0, 0, 256, 256);
      const data = ctx.getImageData(0, 0, 256, 256).data;
      if (arg.storeKey) window[arg.storeKey] = new Uint8ClampedArray(data);
      const sky = arg.skyColor;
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
      const top = [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
      let hash = '';
      try {
        const d = await crypto.subtle.digest('SHA-256', data);
        hash = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
      } catch (_) { hash = ''; }
      if (arg.storeName) {
        const id = '__bobomb_play_shot_' + arg.storeName;
        let ta = document.getElementById(id);
        if (!ta) { ta = document.createElement('textarea'); ta.id = id; ta.style.display = 'none'; document.body.appendChild(ta); }
        ta.value = c.toDataURL('image/png');
      }
      return {
        width: 256, height: 256, sourceWidth: cv.width, sourceHeight: cv.height,
        nonSky, skyPixels, uniqueColors: colors.size, topColors: top, hash,
      };
    }, { storeName: storeName || null, storeKey: storeKey || null, skyColor: mapManifest.skyColor });

    const run = await harness.runSource(playSource, { minFps: 24, settleMs: 900, readLog: false });
    driver.resetLogCursor();
    await driver.newLogValues();
    await blur();
    let st = await stateOf();
    check(!run.compileError && !st.err, 'play program compiles without errors', run.compileError || st.err || undefined);
    check(st.run === 'RUNNING', 'play emulator is RUNNING', st.run);
    check(st.popupHidden === false, 'play emulator popup visible', st.popupHidden);
    check(String(st.ram) === '2048', 'play RAM rows 2048 (64 KB)', st.ram);
    check(st.active === 'BODY' || st.active === 'BODY#', 'activeElement BODY before keyboard input', { active: st.active });
    // The page's render FPS readout updates once per ~1 s measurement window,
    // so sample it again after settle to avoid racing a stale window boundary.
    let fps = Number(st.fps);
    let fpsSamples = [fps];
    for (let i = 0; i < 4 && !(fps >= 27 && fps <= 35); i++) {
      await sleep(600);
      const s2 = await stateOf();
      if (s2.run === 'RUNNING') st = s2;
      fps = Number(st.fps);
      fpsSamples.push(fps);
    }
    check(Number.isFinite(fps) && fps >= 27 && fps <= 35, 'settled screen-fps within 27..35 (30 fps target)', { fps: st.fps, samples: fpsSamples });
    check(st.binaryBytes === playManifest.script.compiledBytes, 'live compiled play binary bytes match manifest', { live: st.binaryBytes, manifest: playManifest.script.compiledBytes });

    const initialTelemetry = await driver.telemetry();
    const spawn = playManifest.spawn.positionRawQ88;
    const spawnFloor = Collision.findFloor(assets.builtDatasets[0], spawn[0], spawn[1], spawn[2]);
    check(initialTelemetry.ok && initialTelemetry.raw.length === 8 && initialTelemetry.emittedCount === 8, 'initial P edge emits exactly 8 OUT16 values', { emittedCount: initialTelemetry.emittedCount, raw: initialTelemetry.raw });
    check(initialTelemetry.ok && Math.abs(initialTelemetry.xRaw - spawn[0]) <= 4 && Math.abs(initialTelemetry.zRaw - spawn[2]) <= 4,
      'initial x/z match spawn record 0', initialTelemetry.ok ? [initialTelemetry.xRaw, initialTelemetry.zRaw] : initialTelemetry);
    check(initialTelemetry.ok && spawnFloor.hit && Math.abs(initialTelemetry.yRaw - spawnFloor.heightRaw) <= 3,
      'initial y matches collision.js floor at spawn', initialTelemetry.ok ? { y: initialTelemetry.yRaw, floor: spawnFloor.heightRaw } : initialTelemetry);
    check(initialTelemetry.ok && initialTelemetry.camYaw === (playManifest.spawn.yawByte & 255), 'initial camera yaw matches spawn yaw', initialTelemetry.ok ? initialTelemetry.camYaw : initialTelemetry);
    check(initialTelemetry.ok && initialTelemetry.onGround === 1 && initialTelemetry.vyRaw === 0 && initialTelemetry.respawns === 0,
      'initial state grounded with vy=0 respawns=0', initialTelemetry.ok ? { onGround: initialTelemetry.onGround, vy: initialTelemetry.vyRaw, respawns: initialTelemetry.respawns } : initialTelemetry);
    check(initialTelemetry.ok && spawnFloor.hit && Math.abs(initialTelemetry.groundHRaw - spawnFloor.heightRaw) <= 3,
      'initial groundHRaw matches collision floor', initialTelemetry.ok ? { groundH: initialTelemetry.groundHRaw, floor: spawnFloor.heightRaw } : initialTelemetry);

    await harness.keyDown('i'); await sleep(50); await harness.keyUp('i'); await sleep(45);
    const initialEntityTelemetry = await driver.newLogValues();
    check(initialEntityTelemetry.length === 8 &&
      JSON.stringify(initialEntityTelemetry) === JSON.stringify([0, 0, 8, 3, 0, 0, 0, 0]),
      'initial I edge emits exactly 8 entity telemetry values (0,0,8,3,0,0,0,0)', initialEntityTelemetry);

    const initialShot = await captureStats('initial', '__bobombPlaySpawnData');
    check(initialShot.width === 256 && initialShot.height === 256 && initialShot.sourceWidth >= 256, 'initial view captured at 256x256 logical pixels', { sourceWidth: initialShot.sourceWidth, sourceHeight: initialShot.sourceHeight });
    check(initialShot.nonSky > 1000, 'initial view has substantial non-sky map geometry (>1000 px)', { nonSky: initialShot.nonSky, skyPixels: initialShot.skyPixels });
    check(initialShot.uniqueColors >= 8, 'initial view has >= 8 unique colors (map + props rendered)', { uniqueColors: initialShot.uniqueColors, topColors: initialShot.topColors });
    check(!!initialShot.hash && initialShot.hash.length === 64, 'initial screenshot SHA-256 recorded', initialShot.hash);

    // Isolate the rendered Mario player model by comparing the spawn frame
    // against a deterministic variant with the two player MESH draw
    // instructions (slots 17 flat + 28 atlas) stripped.
    const playerVariantRun = await harness.runSource(stripPlayerDraws(playSource), { minFps: 24, settleMs: 850, readLog: false });
    check(!playerVariantRun.compileError && !playerVariantRun.state.err,
      'play variant without player MESH draws (slots 17/28) compiles/runs',
      playerVariantRun.compileError || playerVariantRun.state.err || undefined);
    let playerModel = null;
    if (!playerVariantRun.compileError && !playerVariantRun.state.err) {
      const diff = await harness.evaluate((key) =>
        window.__bssHarness.diffInfo(window[key], window.__bssHarness.readLogical()), '__bobombPlaySpawnData');
      const colors = await harness.evaluate((arg) => {
        const spawn = window[arg.key];
        const cur = window.__bssHarness.readLogical();
        const [x0, y0, x1, y1] = arg.bbox || [0, 0, 255, 255];
        let changed = 0, red = 0, blue = 0, brown = 0;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const i = (y * 256 + x) * 4;
            if (spawn[i] === cur[i] && spawn[i + 1] === cur[i + 1] && spawn[i + 2] === cur[i + 2]) continue;
            changed++;
            const r = spawn[i], g = spawn[i + 1], b = spawn[i + 2];
            if (r >= 60 && g === 0 && b === 0) red++;
            else if (b >= 60 && r === 0 && g === 0) blue++;
            else if (r >= 30 && g >= 1 && r >= g * 2 && g >= b) brown++;
          }
        }
        return { changed, red, blue, brown };
      }, { key: '__bobombPlaySpawnData', bbox: diff.bbox });
      playerModel = { diff, colors };
      check(diff.n > PLAYER_CHANGED_MIN,
        `initial view shows rendered Mario player model (removing slots 17/28 draws changes > ${PLAYER_CHANGED_MIN} px)`, diff);
      check(colors.red > PLAYER_RED_MIN && colors.blue > PLAYER_BLUE_MIN && colors.brown > PLAYER_BROWN_MIN,
        'Mario player pixels include red/blue/brown signature colors', {
          colors, mins: { red: PLAYER_RED_MIN, blue: PLAYER_BLUE_MIN, brown: PLAYER_BROWN_MIN },
        });
    }
    const restoredRun = await harness.runSource(playSource, { minFps: 24, settleMs: 900, readLog: false });
    check(!restoredRun.compileError && !restoredRun.state.err && restoredRun.state.run === 'RUNNING',
      'play source restored after player draw variant', restoredRun.compileError || restoredRun.state.err || restoredRun.state.run);
    driver.resetLogCursor();
    await driver.newLogValues();
    await blur();

    // ---- basic controls ---------------------------------------------------
    const samples = [];
    const pushSample = (t) => { if (t && t.ok) samples.push({ x: t.xRaw, y: t.yRaw, z: t.zRaw, onGround: t.onGround, vy: t.vyRaw, respawns: t.respawns, groundH: t.groundHRaw }); };
    pushSample(initialTelemetry);

    const walkBefore = await driver.telemetry(); pushSample(walkBefore);
    const walkT0 = Date.now();
    await harness.keyDown('w'); await sleep(600); await harness.keyUp('w');
    const walkHoldMs = Date.now() - walkT0;
    await sleep(70);
    const walkAfter = await driver.telemetry(); pushSample(walkAfter);
    const wdx = walkAfter.xRaw - walkBefore.xRaw, wdz = walkAfter.zRaw - walkBefore.zRaw;
    const wYawRad = (walkBefore.camYaw & 255) * Math.PI / 128;
    const wDotF = wdx * Math.sin(wYawRad) + wdz * Math.cos(wYawRad);
    const wDotR = wdx * Math.cos(wYawRad) - wdz * Math.sin(wYawRad);
    const wDist = Math.hypot(wdx, wdz);
    const wExpected = GAMEPLAY_PHYSICS_DEFAULTS.walkSpeed * 30 * walkHoldMs / 1000;
    const walkFloor = Collision.findFloor(assets.builtDatasets[0], walkAfter.xRaw, walkAfter.groundHRaw + 39, walkAfter.zRaw);
    check(walkBefore.ok && walkAfter.ok && walkAfter.onGround === 1, 'walk W: stays onGround', { onGround: walkAfter.onGround });
    check(wDotF > Math.max(80, wExpected * 0.3) && Math.abs(wDotR) <= Math.max(30, Math.abs(wDotF) * 0.25), 'walk W: moves along camera forward with small drift', { forward: Math.round(wDotF), right: Math.round(wDotR), expected: Math.round(wExpected) });
    check(wDist > 100 && wDist / wExpected >= 0.4 && wDist / wExpected <= 1.7, 'walk W: travel distance roughly matches 24 raw/frame walk speed', { distance: Math.round(wDist), expected: Math.round(wExpected), holdMs: walkHoldMs });
    check(walkFloor.hit && Math.abs(walkAfter.yRaw - walkFloor.heightRaw) <= 4 && Math.abs(walkAfter.groundHRaw - walkFloor.heightRaw) <= 4,
      'walk W: y/groundH match collision.js floor (no clip)', { y: walkAfter.yRaw, groundH: walkAfter.groundHRaw, floor: walkFloor.hit ? walkFloor.heightRaw : 'miss' });

    const strafeBefore = await driver.telemetry(); pushSample(strafeBefore);
    await harness.keyDown('d'); await sleep(400); await harness.keyUp('d'); await sleep(70);
    const strafeAfter = await driver.telemetry(); pushSample(strafeAfter);
    const sdx = strafeAfter.xRaw - strafeBefore.xRaw, sdz = strafeAfter.zRaw - strafeBefore.zRaw;
    const sYawRad = (strafeBefore.camYaw & 255) * Math.PI / 128;
    const sDotF = sdx * Math.sin(sYawRad) + sdz * Math.cos(sYawRad);
    const sDotR = sdx * Math.cos(sYawRad) - sdz * Math.sin(sYawRad);
    const sDist = Math.hypot(sdx, sdz);
    check(strafeBefore.ok && strafeAfter.ok && strafeAfter.onGround === 1, 'strafe D: stays onGround', { onGround: strafeAfter.onGround });
    check(sDotR > Math.max(60, sDist * 0.55) && Math.abs(sDotF) <= Math.max(30, Math.abs(sDotR) * 0.3), 'strafe D: moves along camera right', { right: Math.round(sDotR), forward: Math.round(sDotF) });
    check(strafeAfter.camYaw === strafeBefore.camYaw, 'strafe D: camera yaw unchanged', { before: strafeBefore.camYaw, after: strafeAfter.camYaw });

    const orbitBefore = await driver.telemetry(); pushSample(orbitBefore);
    const rightT0 = Date.now();
    await harness.keyDown('ArrowRight'); await sleep(400); await harness.keyUp('ArrowRight');
    const orbitRightMs = Date.now() - rightT0;
    await sleep(65);
    const orbitRight = await driver.telemetry(); pushSample(orbitRight);
    const leftT0 = Date.now();
    await harness.keyDown('ArrowLeft'); await sleep(400); await harness.keyUp('ArrowLeft');
    const orbitLeftMs = Date.now() - leftT0;
    await sleep(65);
    const orbitLeft = await driver.telemetry(); pushSample(orbitLeft);
    const rightDelta = modYawDelta(orbitBefore.camYaw, orbitRight.camYaw);
    const leftDelta = modYawDelta(orbitRight.camYaw, orbitLeft.camYaw);
    const rightExpected = 2 * 30 * orbitRightMs / 1000;
    check(rightDelta < -6 && Math.abs(rightDelta) >= rightExpected * 0.35 && Math.abs(rightDelta) <= rightExpected * 1.8, 'orbit Right: camYaw decreases ~2/frame', { delta: rightDelta, expected: Math.round(rightExpected) });
    check(leftDelta > 6 && Math.abs(leftDelta) >= 2 * 30 * orbitLeftMs / 1000 * 0.35, 'orbit Left: camYaw increases ~2/frame', { delta: leftDelta });
    check(Math.hypot(orbitRight.xRaw - orbitBefore.xRaw, orbitRight.zRaw - orbitBefore.zRaw) <= 8 &&
          Math.hypot(orbitLeft.xRaw - orbitBefore.xRaw, orbitLeft.zRaw - orbitBefore.zRaw) <= 8,
      'orbit: player position unchanged during camera rotation', { rightMoved: Math.hypot(orbitRight.xRaw - orbitBefore.xRaw, orbitRight.zRaw - orbitBefore.zRaw) });

    // Jump: press Space, sample P while airborne, then wait to land.
    const jumpBefore = await driver.telemetry(); pushSample(jumpBefore);
    await harness.keyDown(' ');
    await sleep(30);
    const jumpAir = await driver.telemetry();
    pushSample(jumpAir);
    await harness.keyUp(' ');
    await sleep(950);
    const jumpLanded = await driver.telemetry(); pushSample(jumpLanded);
    const jumpFloorLand = Collision.findFloor(assets.builtDatasets[0], jumpLanded.xRaw, jumpLanded.groundHRaw + 39, jumpLanded.zRaw);
    check(jumpBefore.ok && jumpAir.ok && jumpAir.onGround === 0 && jumpAir.yRaw > jumpBefore.yRaw + 6, 'jump Space: airborne telemetry frame rises above ground', { beforeY: jumpBefore.yRaw, airY: jumpAir.yRaw, onGround: jumpAir.onGround, vy: jumpAir.vyRaw });
    check(jumpAir.ok && jumpAir.vyRaw > 0, 'jump Space: sampled vertical velocity positive during ascent', { vy: jumpAir.vyRaw });
    check(jumpLanded.ok && jumpLanded.onGround === 1 && jumpLanded.vyRaw === 0, 'jump Space: lands grounded with vy=0', { onGround: jumpLanded.onGround, vy: jumpLanded.vyRaw });
    check(jumpFloorLand.hit && Math.abs(jumpLanded.yRaw - jumpFloorLand.heightRaw) <= 4 && Math.abs(jumpLanded.groundHRaw - jumpFloorLand.heightRaw) <= 4,
      'jump Space: landing y matches collision.js floor (no clip)', { y: jumpLanded.yRaw, floor: jumpFloorLand.hit ? jumpFloorLand.heightRaw : 'miss' });
    check(Math.hypot(jumpLanded.xRaw - jumpBefore.xRaw, jumpLanded.zRaw - jumpBefore.zRaw) <= 8, 'jump Space: in-place jump returns to same x/z', { dx: jumpLanded.xRaw - jumpBefore.xRaw, dz: jumpLanded.zRaw - jumpBefore.zRaw });

    const respawnBefore = await driver.telemetry();
    await driver.keyHold('r', 75);
    await sleep(130);
    const respawnAfter = await driver.telemetry(); pushSample(respawnAfter);
    const respawnFloor = Collision.findFloor(assets.builtDatasets[0], respawnAfter.xRaw, respawnAfter.groundHRaw + 39, respawnAfter.zRaw);
    check(respawnAfter.ok && respawnAfter.respawns === ((respawnBefore.respawns + 1) & 255), 'respawn R: increments respawn counter', { before: respawnBefore.respawns, after: respawnAfter.respawns });
    check(Math.abs(respawnAfter.xRaw - spawn[0]) <= 4 && Math.abs(respawnAfter.zRaw - spawn[2]) <= 4 && respawnAfter.camYaw === (playManifest.spawn.yawByte & 255),
      'respawn R: returns x/z + camera yaw to spawn', { x: respawnAfter.xRaw, z: respawnAfter.zRaw, yaw: respawnAfter.camYaw });
    check(respawnFloor.hit && Math.abs(respawnAfter.yRaw - respawnFloor.heightRaw) <= 3 && respawnAfter.onGround === 1 && respawnAfter.vyRaw === 0,
      'respawn R: returns to spawn floor grounded', { y: respawnAfter.yRaw, floor: respawnFloor.hit ? respawnFloor.heightRaw : 'miss' });

    // ---- traversal route driver ------------------------------------------
    const WP_TOL = 20;
    const WP_YTOL = 16;
    const debugRoute = (...args) => { if (process.env.BOBOMB_VERIFY_DEBUG) console.error('[nav]', ...args); };
    const routeSamples = [];
    const pushRouteTelemetry = (t) => {
      if (t && t.ok) routeSamples.push({ x: t.xRaw, y: t.yRaw, z: t.zRaw, yaw: t.camYaw, onGround: t.onGround, vy: t.vyRaw, respawns: t.respawns, groundH: t.groundHRaw });
    };

    const YAW_TOL = 1;
    const rotateTo = async (targetYaw, initialT) => {
      let t = initialT || await driver.telemetry();
      for (let attempt = 0; attempt < 10; attempt++) {
        const err = modYawDelta(t.camYaw, targetYaw);
        if (process.env.BOBOMB_VERIFY_DEBUG) console.error('[rot]', 'attempt', attempt, 'yaw', t.camYaw, 'target', targetYaw, 'err', err);
        if (Math.abs(err) <= YAW_TOL) return t;
        const key = err > 0 ? 'ArrowLeft' : 'ArrowRight';
        const frames = Math.max(1, Math.round(Math.abs(err) / 2));
        const ms = Math.max(42, frames * 1000 / 30);
        await harness.keyDown(key); await sleep(ms); await harness.keyUp(key);
        await sleep(35);
        t = await driver.telemetry();
      }
      return t;
    };

    let routeBaseRespawns = 0;
    let activeWallProbe = null;
    const runWallProbe = async (t) => {
      const before = { xRaw: t.xRaw, yRaw: t.yRaw, zRaw: t.zRaw };
      // The cliff wall face at raw z ~= 2048 (normal +z) with floor y=0
      // stops a straight -z walk at z ~= 2066; test with real Arrow/ W keys.
      const wallYaw = yawToVector(0, -1);
      let pt = await rotateTo(wallYaw, t);
      await harness.keyDown('w'); await sleep(500); await harness.keyUp('w');
      await sleep(60);
      pt = await driver.telemetry(); pushRouteTelemetry(pt);
      const moved = pt.ok ? Math.hypot(pt.xRaw - before.xRaw, pt.zRaw - before.zRaw) : null;
      const stoppedAtWall = pt.ok && pt.onGround === 1 && pt.yRaw === before.yRaw &&
        pt.zRaw >= 2062 && pt.zRaw <= before.zRaw + 4 && moved !== null && moved <= 40;
      const info = {
        at: before,
        after: pt.ok ? { xRaw: pt.xRaw, yRaw: pt.yRaw, zRaw: pt.zRaw, onGround: pt.onGround } : pt,
        moved: moved === null ? null : Math.round(moved * 10) / 10,
        wallYaw,
        blocked: stoppedAtWall,
      };
      return { info, telemetry: pt };
    };
    // The Bsc runtime computes horizontal movement from signed Q7 SIN/COS
    // table values scaled by walkSpeed/128, producing integer per-frame steps
    // that can differ slightly from the ideal continuous direction. Mirror that
    // arithmetic so live steering can predict each candidate heading's exact
    // 30 Hz step and avoid stepping off narrow ramps/ledges.
    const stepVectorForYaw = (yawByte) => {
      const y = ((yawByte % 256) + 256) % 256;
      const sRaw = Math.trunc(Math.sin((y / 128) * Math.PI) * 128 + 127.9);
      const cRaw = Math.trunc(Math.cos((y / 128) * Math.PI) * 128 + 127.9);
      const sinY = sRaw - 127;
      const cosY = cRaw - 127;
      const speed = GAMEPLAY_PHYSICS_DEFAULTS.walkSpeed;
      return {
        dx: Math.floor((sinY * speed) / 128),
        dz: Math.floor((cosY * speed) / 128),
      };
    };
    const probeRuntimeFloor = (x, y, z, platformY) => {
      let best = null;
      for (const id of PLAY_COLLISION_DATASET_IDS) {
        const f = Collision.findFloor(assets.builtDatasets[id], Math.round(x), Math.round(y), Math.round(z));
        if (f.hit && (!best || f.heightRaw > best.heightRaw)) best = f;
      }
      for (const p of PLAY_PLATFORMS) {
        const py = platformY ?? p.yStart;
        if (Math.abs(x - p.xRaw) > p.halfX || Math.abs(z - p.zRaw) > p.halfZ) continue;
        if (py > y + 39) continue;
        if (!best || py > best.heightRaw) best = { hit: true, heightRaw: py, nyRaw: 256 };
      }
      return best;
    };
    const simulateGroundStep = (st, dx, dz, platformY) => {
      const opx = st.x, opz = st.z;
      let x = st.x + dx, z = st.z + dz, y = st.y, groundH = st.groundH;
      for (const id of PLAY_COLLISION_DATASET_IDS) {
        const w = Collision.findWall(assets.builtDatasets[id], x, y, z,
          GAMEPLAY_PHYSICS_DEFAULTS.wallOffset, GAMEPLAY_PHYSICS_DEFAULTS.radius);
        x = w.xRaw; z = w.zRaw;
      }
      const f = probeRuntimeFloor(x, y, z, platformY);
      if (!f) return { unsafe: true, reason: 'no floor' };
      if (f.nyRaw < GAMEPLAY_PHYSICS_DEFAULTS.floorMinNy) {
        return { unsafe: false, blocked: true, state: { ...st, x: opx, z: opz } };
      }
      if (f.heightRaw > y) {
        if (f.heightRaw - y > GAMEPLAY_PHYSICS_DEFAULTS.stepMax) {
          return { unsafe: false, blocked: true, state: { ...st, x: opx, z: opz } };
        }
        y = f.heightRaw; groundH = f.heightRaw;
      } else {
        if (y - f.heightRaw > GAMEPLAY_PHYSICS_DEFAULTS.snapDown) {
          return { unsafe: true, reason: 'ledge drop' };
        }
        y = f.heightRaw; groundH = f.heightRaw;
      }
      const moved = Math.hypot(x - st.x, z - st.z);
      return { unsafe: false, blocked: moved < 0.5, state: { x, y, z, groundH, onGround: st.onGround }, moved };
    };
    const platformYFor = (t) => {
      for (const p of PLAY_PLATFORMS) {
        if (Math.abs(t.xRaw - p.xRaw) <= p.halfX && Math.abs(t.zRaw - p.zRaw) <= p.halfZ &&
            Math.abs(t.yRaw - p.yStart) <= p.yMax - p.yMin + 8) return t.yRaw;
      }
      return undefined;
    };
    const MAX_WALK_FRAMES = 16;
    const evalYawMove = (t, wp, yaw, platformY, startDist) => {
      const { dx, dz } = stepVectorForYaw(yaw);
      if (dx === 0 && dz === 0) return null;
      let st = { x: t.xRaw, y: t.yRaw, z: t.zRaw, groundH: t.groundHRaw, onGround: 1 };
      const seen = [];
      let prevDist = startDist;
      for (let k = 1; k <= MAX_WALK_FRAMES + 1; k++) {
        const r = simulateGroundStep(st, dx, dz, platformY);
        if (r.unsafe || r.blocked) break;
        st = r.state;
        const d = Math.hypot(wp.x - st.x, wp.z - st.z);
        seen.push({ k, state: { ...st }, dist: d, moved: r.moved });
        if (d > prevDist + 0.5) break; // stop before overshooting the waypoint
        prevDist = d;
      }
      // Need the (k+1)th frame safe too so one extra frame of key-hold timing
      // jitter cannot walk us off the edge.
      let chosen = null;
      for (let k = Math.min(MAX_WALK_FRAMES, seen.length - 1); k >= 1; k--) {
        const s = seen[k - 1];
        if (!chosen || s.dist < chosen.dist - 0.01) chosen = { ...s, yaw };
      }
      if (!chosen) return null;
      return {
        ...chosen,
        progress: startDist - chosen.dist,
        rotCost: Math.abs(modYawDelta(t.camYaw, yaw)),
      };
    };
    const planLiveStep = (t, wp, excludeNearCurrent = false) => {
      const startDist = Math.hypot(wp.x - t.xRaw, wp.z - t.zRaw);
      const idealYaw = yawToVector(wp.x - t.xRaw, wp.z - t.zRaw);
      const platformY = platformYFor(t);
      let best = null;
      let fallback = null;
      const consider = (yaw) => {
        // Orbit keys change yaw by 2 per frame, so parity is invariant.
        if ((yaw & 1) !== (t.camYaw & 1)) return;
        if (excludeNearCurrent && Math.abs(modYawDelta(t.camYaw, yaw)) <= YAW_TOL) return;
        const c = evalYawMove(t, wp, yaw, platformY, startDist);
        if (!c) return;
        const rotCost = Math.abs(modYawDelta(t.camYaw, yaw));
        if (c.progress > 0.5) {
          const cand = { ...c, rotCost };
          if (!best ||
              cand.progress > best.progress + 4 ||
              (Math.abs(cand.progress - best.progress) <= 4 && cand.rotCost < best.rotCost)) {
            best = cand;
          }
        } else if (c.progress > -30) {
          const cand = { ...c, rotCost };
          if (!fallback || cand.progress > fallback.progress + 0.5 ||
              (Math.abs(cand.progress - fallback.progress) <= 0.5 && cand.rotCost < fallback.rotCost)) {
            fallback = cand;
          }
        }
      };
      for (let off = 0; off <= 128; off++) {
        if (off === 0) {
          consider(idealYaw);
        } else {
          consider((idealYaw + off) % 256);
          consider((idealYaw - off + 256) % 256);
        }
      }
      return { best, fallback, idealYaw, startDist, platformY };
    };
    const navigateTo = async (wp, routeLabel, tolerance = WP_TOL, yTol = WP_YTOL) => {
      let t = await driver.telemetry();
      let noProgress = 0;
      let hops = 0;
      for (let cycle = 0; cycle < 220; cycle++) {
        if (t.respawns !== routeBaseRespawns) {
          return { ok: false, reason: `unexpected respawn while navigating (${t.respawns} vs ${routeBaseRespawns})`, telemetry: t };
        }
        const dist = Math.hypot(wp.x - t.xRaw, wp.z - t.zRaw);
        const dy = Math.abs(wp.y - t.yRaw);
        if (dist <= tolerance && dy <= yTol && t.onGround === 1) return { ok: true, telemetry: t };
        if (t.onGround !== 1) {
          debugRoute(routeLabel, 'airborne at cycle', cycle, 'pos', t.xRaw, t.yRaw, t.zRaw, 'vy', t.vyRaw);
          await sleep(250);
          t = await driver.telemetry(); pushRouteTelemetry(t);
          if (t.onGround !== 1) return { ok: false, reason: 'airborne while navigating', telemetry: t };
          continue;
        }
        if (activeWallProbe && !activeWallProbe.done && activeWallProbe.match(t)) {
          activeWallProbe.done = true;
          debugRoute(routeLabel, 'running live wall collision probe at', t.xRaw, t.yRaw, t.zRaw);
          const probe = await runWallProbe(t);
          activeWallProbe.info = probe.info;
          t = probe.telemetry;
          if (!t.ok) return { ok: false, reason: 'telemetry lost during wall probe', telemetry: t };
          if (t.respawns !== routeBaseRespawns) return { ok: false, reason: 'unexpected respawn during wall probe', telemetry: t };
          continue;
        }
        const platformY = platformYFor(t);
        const curChoice = evalYawMove(t, wp, t.camYaw, platformY, dist);
        // Prefer a safe move at the current camera yaw (avoids rotating and
        // guarantees execution uses the exact heading we simulated). Rotate
        // only when the current heading is clearly worse than the planned one.
        const plan = planLiveStep(t, wp);
        let choice = null;
        if (curChoice && curChoice.progress > 0.5) {
          const curOk = curChoice;
          if (!plan.best || curOk.progress >= plan.best.progress - 8) {
            choice = { ...curOk, yaw: t.camYaw, rotCost: 0 };
          }
        }
        if (!choice) {
          if (plan.best) {
            const yawErr = modYawDelta(t.camYaw, plan.best.yaw);
            debugRoute(routeLabel, 'rotate', cycle, 'pos', t.xRaw, t.yRaw, t.zRaw, 'curYaw', t.camYaw,
              'yaw', plan.best.yaw, 'err', yawErr, 'predK', plan.best.k, 'predDist', plan.best.dist.toFixed(1), 'dist', dist.toFixed(1), 'dy', dy);
            t = await rotateTo(plan.best.yaw, t);
            debugRoute(routeLabel, '  rotated -> yaw', t.camYaw, 'pos', t.xRaw, t.yRaw, t.zRaw);
            if (!t.ok) return { ok: false, reason: 'telemetry lost during camera rotate', telemetry: t };
            if (t.respawns !== routeBaseRespawns) return { ok: false, reason: 'unexpected respawn during camera rotate', telemetry: t };
            continue;
          }
          // No safe heading with progress; allow a small safe sidestep/fallback.
          const fbPlan = planLiveStep(t, wp, true);
          const fb = fbPlan.best || fbPlan.fallback || plan.fallback;
          if (fb && Math.abs(modYawDelta(t.camYaw, fb.yaw)) > YAW_TOL) {
            t = await rotateTo(fb.yaw, t);
            if (!t.ok) return { ok: false, reason: 'telemetry lost during fallback rotate', telemetry: t };
            if (t.respawns !== routeBaseRespawns) return { ok: false, reason: 'unexpected respawn during fallback rotate', telemetry: t };
            continue;
          }
          const curFb = curChoice || evalYawMove(t, wp, t.camYaw, platformY, dist);
          if (curFb && curFb.progress > -30) {
            choice = { ...curFb, yaw: t.camYaw };
          } else {
            hops++;
            if (hops > 6) return { ok: false, reason: 'no safe ground step toward waypoint', telemetry: t };
            debugRoute(routeLabel, 'no safe step; jump-hop at', t.xRaw, t.yRaw, t.zRaw);
            t = await rotateTo(plan.idealYaw, t);
            await harness.keyDown(' ');
            await harness.keyDown('w');
            await sleep(55);
            await harness.keyUp(' ');
            await harness.keyUp('w');
            await sleep(80);
            t = await driver.telemetry(); pushRouteTelemetry(t);
            for (let i = 0; i < 12 && t.ok && t.onGround !== 1; i++) {
              await sleep(120);
              t = await driver.telemetry(); pushRouteTelemetry(t);
            }
            if (t.respawns !== routeBaseRespawns) return { ok: false, reason: 'unexpected respawn during hop', telemetry: t };
            continue;
          }
        }
        debugRoute(routeLabel, 'cycle', cycle, 'pos', t.xRaw, t.yRaw, t.zRaw, 'curYaw', t.camYaw,
          'yaw', choice.yaw, 'k', choice.k, 'predDist', choice.dist.toFixed(1), 'dist', dist.toFixed(1), 'dy', dy, 'prog', choice.progress.toFixed(1));
        const prevX = t.xRaw, prevZ = t.zRaw;
        const holdMs = choice.k === 1 ? 45 : Math.round(choice.k * 1000 / 30);
        await harness.keyDown('w'); await sleep(holdMs); await harness.keyUp('w');
        await sleep(25);
        t = await driver.telemetry(); pushRouteTelemetry(t);
        debugRoute(routeLabel, '  walked', choice.k, 'frames -> pos', t.xRaw, t.yRaw, t.zRaw, 'yaw', t.camYaw, 'onGround', t.onGround);
        if (!t.ok) return { ok: false, reason: 'telemetry lost while walking', telemetry: t };
        if (t.respawns !== routeBaseRespawns) return { ok: false, reason: 'unexpected respawn', telemetry: t };
        const oldDist = dist;
        const newDist = Math.hypot(wp.x - t.xRaw, wp.z - t.zRaw);
        if (Math.hypot(t.xRaw - prevX, t.zRaw - prevZ) < 1 || newDist > oldDist + 1) {
          noProgress++;
          if (noProgress > 8) return { ok: false, reason: 'navigation made no progress', telemetry: t };
        } else {
          noProgress = 0;
        }
      }
      return { ok: false, reason: 'waypoint cycle timeout', telemetry: t };
    };

    const performJumpTo = async (nextWp) => {
      let t = await driver.telemetry();
      const dx = nextWp.x - t.xRaw, dz = nextWp.z - t.zRaw;
      const dist = Math.hypot(dx, dz);
      const horizontal = dist > 8;
      if (horizontal) {
        const targetYaw = yawToVector(dx, dz);
        t = await rotateTo(targetYaw, t); pushRouteTelemetry(t);
      }
      if (t.onGround !== 1) return { ok: false, reason: 'not grounded at jump launch', telemetry: t };
      const holdMs = horizontal ? Math.max(90, Math.min(680, dist / (GAMEPLAY_PHYSICS_DEFAULTS.walkSpeed * 30 / 1000))) : 75;
      await harness.keyDown(' ');
      if (horizontal) await harness.keyDown('w');
      await sleep(75);
      await harness.keyUp(' ');
      if (horizontal) {
        await sleep(Math.max(0, holdMs - 75));
        await harness.keyUp('w');
      }
      await sleep(Math.max(180, 760 - holdMs));
      let landed = await driver.telemetry(); pushRouteTelemetry(landed);
      for (let i = 0; i < 4 && landed.ok && landed.onGround !== 1; i++) {
        await sleep(180);
        landed = await driver.telemetry(); pushRouteTelemetry(landed);
      }
      return { ok: landed.ok && landed.onGround === 1, telemetry: landed, holdMs };
    };

    const routeNames = allRoutes.map((r) => r.name);
    let selectedRoutes = [];
    if (opts.skipRoutes) {
      addSkip('live traversal routes', '--skip-routes');
    } else if (opts.routes) {
      selectedRoutes = allRoutes.filter((r) => opts.routes.includes(r.name));
    } else {
      selectedRoutes = allRoutes;
    }

    const routeResults = {};
    for (const route of selectedRoutes) {
      const name = route.name;
      await blur();
      // R respawn before every route.
      await driver.keyHold('r', 75);
      await sleep(160);
      let t = await driver.telemetry();
      pushRouteTelemetry(t);
      if (!t.ok) { check(false, `route ${name}: initial telemetry`, t); continue; }
      const baseRespawns = t.respawns;
      routeBaseRespawns = baseRespawns;
      activeWallProbe = name === 'red_coin_6'
        ? {
            done: false,
            info: null,
            match: (s) => s.onGround === 1 && s.zRaw <= 2092 && s.zRaw >= 2030 &&
              s.xRaw > 2050 && s.xRaw < 3400 && Math.abs(s.yRaw) <= 4,
          }
        : null;
      const routeShots = [];
      let ok = true;
      let failReason = null;
      const result = {
        name, kind: route.kind,
        coinIndex: route.coinIndex ?? null,
        waypointCount: route.waypoints.length,
        wallCollision: null,
        final: null,
      };
      const waypoints = route.waypoints;
      for (let wi = 0; wi < waypoints.length; wi++) {
        const wp = waypoints[wi];
        if (wp.skipWalk) continue;
        const nav = await navigateTo(wp, name, WP_TOL, wp.action === 'elevator' ? 600 : WP_YTOL);
        if (!nav.ok) { ok = false; failReason = `waypoint ${wi}: ${nav.reason}`; break; }
        t = nav.telemetry;
        pushRouteTelemetry(t);
        if (wp.action === 'jump') {
          const next = waypoints[wi + 1];
          if (!next) { ok = false; failReason = 'jump action has no landing waypoint'; break; }
          const jr = await performJumpTo(next);
          if (!jr.ok) { ok = false; failReason = `jump at waypoint ${wi} did not land`; break; }
          t = jr.telemetry;
          pushRouteTelemetry(t);
          const landDist = Math.hypot(next.x - t.xRaw, next.z - t.zRaw);
          if (landDist > 90 || Math.abs(t.groundHRaw - next.y) > 90 || t.onGround !== 1) {
            ok = false; failReason = `jump landing far from target (${Math.round(landDist)} raw, y=${t.yRaw})`;
            break;
          }
          routeShots.push({ action: 'jump', waypoint: wi, holdMs: jr.holdMs, landing: { x: t.xRaw, y: t.yRaw, z: t.zRaw } });
        } else if (wp.action === 'use') {
          await driver.keyHold('e', 75);
          await sleep(140);
          t = await driver.telemetry(); pushRouteTelemetry(t);
          const next = waypoints[wi + 1];
          const land = next || { x: wp.x, y: wp.y, z: wp.z };
          const d = Math.hypot(land.x - t.xRaw, land.z - t.zRaw);
          if (d > 30 || Math.abs(land.y - t.yRaw) > 20 || t.onGround !== 1) {
            ok = false; failReason = `launcher did not land at target (dist=${Math.round(d)}, y=${t.yRaw})`;
            break;
          }
          result.launcher = { at: wi, landing: { x: t.xRaw, y: t.yRaw, z: t.zRaw } };
        } else if (wp.action === 'elevator') {
          t = await driver.telemetry();
          for (let i = 0; i < 50; i++) {
            pushRouteTelemetry(t);
            if (t.ok && t.onGround === 1 && t.yRaw >= (wp.waitMinY ?? 450)) break;
            await sleep(150);
            t = await driver.telemetry();
          }
          if (!(t.ok && t.onGround === 1 && t.yRaw >= (wp.waitMinY ?? 450))) {
            ok = false; failReason = `elevator did not lift player (y=${t.yRaw})`;
            break;
          }
          result.elevator = { at: wi, y: t.yRaw };
        } else if (wp.action === 'fall') {
          const ft = wp.fallTarget || { x: 4600, y: 0, z: 4500 };
          const fallYaw = yawToVector(ft.x - t.xRaw, ft.z - t.zRaw);
          t = await rotateTo(fallYaw);
          await harness.keyDown('w'); await sleep(130); await harness.keyUp('w');
          await sleep(1250);
          let after = await driver.telemetry(); pushRouteTelemetry(after);
          for (let i = 0; i < 8 && after.ok && after.respawns === baseRespawns; i++) {
            await sleep(200);
            after = await driver.telemetry(); pushRouteTelemetry(after);
          }
          t = after;
          if (!t.ok || t.respawns !== ((baseRespawns + 1) & 255)) {
            ok = false; failReason = `fall-out respawn did not trigger (respawns ${t.respawns} vs ${baseRespawns})`;
            break;
          }
          result.fall = { edge: { x: wp.x, y: wp.y, z: wp.z }, respawns: t.respawns };
        }
      }
      if (activeWallProbe) {
        result.wallCollision = activeWallProbe.info;
        result.wallProbeTriggered = activeWallProbe.done;
      }
      // Route-specific final validation.
      t = await driver.telemetry(); pushRouteTelemetry(t);
      result.final = t.ok ? { xRaw: t.xRaw, yRaw: t.yRaw, zRaw: t.zRaw, onGround: t.onGround, respawns: t.respawns } : t;
      if (ok) {
        if (route.kind === 'fall') {
          ok = t.ok && t.respawns === ((baseRespawns + 1) & 255) &&
            Math.hypot(t.xRaw - spawn[0], t.zRaw - spawn[2]) <= 8 && Math.abs(t.yRaw - spawn[1]) <= 6 && t.onGround === 1;
          if (!ok) failReason = `fall final state not at spawn (x=${t.xRaw}, y=${t.yRaw}, z=${t.zRaw}, respawns=${t.respawns})`;
        } else {
          const targetDist = Math.hypot(t.xRaw - route.target.x, t.zRaw - route.target.z);
          if (route.kind === 'redCoin') {
            const reachH = route.reach?.horizontal ?? 120;
            const reachV = route.reach?.vertical ?? 360;
            const cdy = t.yRaw - route.target.y;
            ok = t.onGround === 1 && targetDist <= reachH && Math.abs(cdy) <= reachV;
            if (!ok) failReason = `red coin final reach failed (dist=${targetDist.toFixed(1)}, dy=${cdy}, onGround=${t.onGround})`;
          } else if (route.kind === 'mountain') {
            ok = t.onGround === 1 && t.yRaw >= (route.minFinalY ?? 2100) && targetDist <= 130;
            if (!ok) failReason = `mountain final failed (y=${t.yRaw}, dist=${targetDist.toFixed(1)}, onGround=${t.onGround})`;
          } else if (route.kind === 'bridge') {
            ok = t.onGround === 1 && Math.abs(t.yRaw - 384) <= 5 && targetDist <= 70;
            if (!ok) failReason = `bridge final failed (dist=${targetDist.toFixed(1)}, y=${t.yRaw}, onGround=${t.onGround})`;
          }
        }
      }
      // Screenshot at key route endpoints.
      const shotName = name === 'mountain' ? 'mountain' : name === 'bridge' ? 'bridge' : (name === 'red_coin_5' ? 'elevator' : (name === 'red_coin_8' ? 'cannon' : null));
      if (ok && shotName) {
        const shot = await captureStats(shotName);
        result.shot = shot;
        result.shotName = shotName;
      }
      result.ok = ok;
      result.reason = failReason;
      if (!ok) {
        // Try to recover/reset before next route.
        await driver.keyHold('r', 75);
        await sleep(120);
      }
      routeResults[name] = result;
      check(ok, `route ${name}: live traversal complete`, { reason: failReason, final: result.final, waypointCount: result.waypointCount });
      if (route.kind === 'bridge') {
        check(ok && result.final && Math.abs(result.final.yRaw - 384) <= 5, 'route bridge: crossed seesaw at floor y=384', result.final);
      }
      if (route.name === 'red_coin_6') {
        const wc = result.wallCollision;
        check(result.wallProbeTriggered === true && !!wc && wc.blocked === true,
          'route red_coin_6: live wall collision stops forward movement at cliff wall', wc || { triggered: result.wallProbeTriggered });
      }
      if (route.kind === 'mountain') {
        check(ok && result.final && result.final.yRaw >= 2100, 'route mountain: climbed to summit plateau (y >= 2100 raw)', result.final);
        check(!!result.shot && result.shot.nonSky > 1000, 'route mountain: summit screenshot rendered (non-sky pixels)', result.shot ? { nonSky: result.shot.nonSky, hash: result.shot.hash } : undefined);
      }
      if (route.name === 'red_coin_5') {
        check(!!result.elevator && result.elevator.y >= 350, 'route red_coin_5: shared lift carried player to deck height', result.elevator);
      }
      if (route.name === 'red_coin_8') {
        check(!!result.launcher && result.launcher.landing && Math.abs(result.launcher.landing.x - (-2050)) <= 2 && Math.abs(result.launcher.landing.y - 1536) <= 2,
          'route red_coin_8: cannon launch landed on floating island floor', result.launcher);
      }
      if (route.kind === 'fall') {
        check(ok && result.fall && result.fall.respawns === ((baseRespawns + 1) & 255), 'route fall: walk-off triggered respawn', result.fall);
      }
      report.routes[name] = result;
    }

    // Grounded telemetry clipping/floor validation over all live route samples.
    let clipViolations = 0, floorMismatches = 0, groundedSamples = 0;
    const clipExamples = [];
    const matchExamples = [];
    for (let i = 0; i < routeSamples.length; i++) {
      const s = routeSamples[i];
      if (!s.onGround) continue;
      groundedSamples++;
      let floor = null;
      for (const id of [0, 4]) {
        const f = Collision.findFloor(assets.builtDatasets[id], s.x, s.y, s.z);
        if (f.hit && (!floor || f.heightRaw > floor.heightRaw)) floor = f;
      }
      // Skip samples on the runtime elevator platform (not a static collision dataset).
      const onLift = PLAY_PLATFORMS.some((p) => Math.abs(s.x - p.xRaw) <= p.halfX + 4 && Math.abs(s.z - p.zRaw) <= p.halfZ + 4 && s.y >= p.yMin - 8 && s.y <= p.yMax + 8);
      if (!floor || onLift) continue;
      if (s.y < floor.heightRaw - 4) {
        clipViolations++;
        if (clipExamples.length < 6) clipExamples.push({ i, x: s.x, y: s.y, z: s.z, floor: floor.heightRaw });
      }
      if (Math.abs((s.groundH ?? 0) - floor.heightRaw) > 12 && !onLift) {
        floorMismatches++;
        if (matchExamples.length < 6) matchExamples.push({ i, x: s.x, z: s.z, groundH: s.groundH, floor: floor.heightRaw });
      }
    }
    if (selectedRoutes.length) {
      check(groundedSamples > 20, 'live route telemetry captured grounded samples', { groundedSamples, total: routeSamples.length });
      check(clipViolations === 0, 'live routes: no grounded telemetry sample clips below collision floor', { groundedSamples, clipViolations, examples: clipExamples });
      check(floorMismatches === 0, 'live routes: program groundH matches collision.js floor at telemetry XZ', { groundedSamples, floorMismatches, examples: matchExamples });
    }

    // ---- perf/headroom probe ---------------------------------------------
    let headroom = { attempted: false, error: 'fps16(30) marker not found' };
    if (playSource.includes('fps16(30)')) {
      const src60 = playSource.split('fps16(30)').join('fps16(60)');
      const hr = await harness.runSource(src60, { minFps: 20, settleMs: 1700, readLog: false });
      let hst = hr.compileError ? null : await stateOf();
      if (!hr.compileError && hst && hst.run === 'RUNNING') {
        await sleep(500);
        hst = await stateOf();
      }
      const hfps = hst ? Number(hst.fps) : NaN;
      headroom = {
        attempted: true,
        compileError: hr.compileError || '',
        state: hst,
        fps: hfps,
        fpsText: hst && hst.fps,
      };
      check(!hr.compileError && hst && !hst.err && hst.run === 'RUNNING', 'perf probe: fps16(60) source compiles and runs', { compileError: hr.compileError || '', run: hst && hst.run });
      check(Number.isFinite(hfps) && hfps > 0, 'perf probe: fps readout available at target 60', { fps: hfps });
      check(Number.isFinite(hfps) && hfps > 34, 'perf probe: measured render rate above 30 fps target (headroom)', { fps: hfps, target: 60 });
    } else {
      addSkip('perf probe: fps16(60) headroom', headroom.error);
    }

    // ---- save screenshots + report on pass -------------------------------
    const pngs = {};
    const shotNames = ['initial', ...selectedRoutes.map((r) => (r.name === 'mountain' ? 'mountain' : r.name === 'bridge' ? 'bridge' : r.name === 'red_coin_5' ? 'elevator' : r.name === 'red_coin_8' ? 'cannon' : null)).filter(Boolean)];
    for (const shotName of shotNames) {
      const stored = routeResults[shotName]?.shot ? true : shotName === 'initial';
      if (!stored) continue;
      try {
        const dataUrl = await harness.evaluate((id) => {
          const el = document.getElementById(id);
          return el ? el.value : '';
        }, '__bobomb_play_shot_' + shotName);
        const prefix = 'data:image/png;base64,';
        if (!dataUrl || !dataUrl.startsWith(prefix)) throw new Error('missing stored PNG');
        const buf = Buffer.from(dataUrl.slice(prefix.length), 'base64');
        const fileName = 'play-' + shotName + '.png';
        pngs[shotName] = { file: fileName, buffer: buf, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
        check(pngs[shotName].width === 256 && pngs[shotName].height === 256, `screenshot ${fileName} is 256x256 logical PNG`, { width: pngs[shotName].width, height: pngs[shotName].height });
      } catch (err) {
        check(false, `screenshot ${shotName} readable from page`, String(err && err.message ? err.message : err));
      }
    }
    check(!!pngs.initial, 'play-initial.png reference screenshot captured', pngs.initial ? { bytes: pngs.initial.bytes } : undefined);

    const failures = checks.filter((c) => !c.ok);
    report.files = { ...report.files };
    report.initialTelemetry = initialTelemetry;
    report.initialEntityTelemetry = initialEntityTelemetry;
    report.initialScreen = { ...initialShot, playerModel };
    report.routeSamples = { total: routeSamples.length, grounded: groundedSamples };
    report.routeValidation = { clipViolations, floorMismatches, clipExamples, matchExamples };
    report.headroom = headroom;
    report.screenshots = Object.fromEntries(Object.entries(pngs).map(([k, v]) => [k, { file: v.file, width: v.width, height: v.height, bytes: v.bytes }]));
    report.checks = {
      total: checks.length,
      passed: checks.length - failures.length,
      failed: failures.length,
      skipped: checks.filter((c) => c.skipped).length,
    };
    report.checksList = checks;

    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      for (const info of Object.values(pngs)) fs.writeFileSync(path.join(opts.out, info.file), info.buffer);
      const fileReport = { ...report, screenshots: report.screenshots };
      fs.writeFileSync(path.join(opts.out, 'play-verification.json'), JSON.stringify(fileReport, null, 2) + '\n', 'utf8');
    } else {
      exitCode = 1;
    }
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of checks) {
        if (!c.ok) console.error('FAIL ' + c.name + (c.detail !== undefined ? ' :: ' + JSON.stringify(c.detail) : ''));
      }
      for (const s of skipped) console.log('SKIP ' + s.name + (s.detail ? ' :: ' + s.detail : ''));
      if (failures.length) {
        console.error(`FAIL bobomb play verify (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS bobomb play verify (${checks.length} checks${skipped.length ? ', ' + skipped.length + ' skipped' : ''})`);
        console.log(`  state: ${st.run}, RAM ${st.ram}, fps ${st.fps}, compiled ${st.binaryBytes} B / payloadBase ${playManifest.bases.payloadBase}`);
        console.log(`  budget: required ${playManifest.budget.requiredBytes}/65536 B, headroom ${playManifest.budget.headroomBytes} B`);
        console.log(`  routes: ${selectedRoutes.length ? selectedRoutes.map((r) => `${r.name}:${routeResults[r.name]?.ok ? 'ok' : 'FAIL'}`).join(', ') : 'skipped'}`);
        console.log(`  live samples: ${groundedSamples} grounded, clips ${clipViolations}, floor mismatches ${floorMismatches}`);
        if (headroom.attempted) console.log(`  headroom probe: fps16(60) readout ${headroom.fps}`);
        console.log(`  report: ${path.join(opts.out, 'play-verification.json')}`);
      }
    }
  } catch (err) {
    console.error('FAIL bobomb play verify: ' + (err && err.stack ? err.stack : err));
    exitCode = 1;
  } finally {
    if (harness) {
      try { await harness.restoreStorage(); } catch (_) { /* ignore */ }
      try { await harness.close(); } catch (_) { /* ignore */ }
    }
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
