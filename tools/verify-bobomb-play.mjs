#!/usr/bin/env node
/* Stage 6 live verification for the Bob-omb Battlefield playable slice (Slice 2).
 *
 * Drives the real Bssembler page through the shared isolated live browser
 * harness (tools/lib/live-harness.mjs) with trusted CDP keyboard input:
 *  - loads bobomb_map.bsrom, compiles/runs bobomb_play.bs
 *  - validates manifest hashes, frozen Stage 0-5 map artifacts, budgets, and
 *    the deterministic headless route proof
 *  - checks initial spawn telemetry (8 OUT16 values) and initial 256x256 view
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
  simulateRoute,
  loadBobombAssets,
  PLAY_PLATFORMS,
  PLAY_LAUNCHERS,
  PLAY_COLLISION_DATASET_IDS,
  ELEVATOR_SLOT,
  CANNON_MARKER_SLOT,
  PLAYER_PLACEHOLDER_SLOT,
} from './sm64/profiles/bobomb-stage6.mjs';
import { createGameplaySim, Collision } from './sm64/play-sim.mjs';
import {
  GAMEPLAY_PHYSICS_DEFAULTS,
  GAMEPLAY_KEY_CODES,
  GAMEPLAY_TELEMETRY_FIELDS,
} from './sm64/gameplay-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TELEMETRY_FIELDS = GAMEPLAY_TELEMETRY_FIELDS;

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
  const requiredFiles = { manifestPath, playManifestPath, reachabilityPath, playBsPath, bsromPath };
  const missing = [];
  for (const [name, p] of Object.entries(requiredFiles)) {
    if (!fs.existsSync(p)) missing.push(`${name}: ${p}`);
  }
  if (missing.length) {
    console.error('Missing Stage 6 play artifacts (run node tools/build-bobomb-play.mjs first):\n  ' + missing.join('\n  '));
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
  let assets;
  try {
    assets = loadBobombAssets(assetsDir);
  } catch (err) {
    console.error('Could not load collision assets: ' + err.message);
    process.exit(1);
  }
  const mapManifestSha = sha256(mapManifestText);
  const bsromSha = sha256(bsromText);
  const playSha = sha256(playSource);

  // ---- static / manifest checks -----------------------------------------
  check(mapManifest.schema === 'bssembler-bobomb-map-manifest' && mapManifest.version === 5,
    'v2 handedness-corrected map manifest schema/version intact', { version: mapManifest.version });
  check(mapManifest.coordinateSystem?.xMirrored === true && /mirrored on X/.test(mapManifest.coordinateSystem?.handednessCorrection || ''),
    'map manifest records v2 X-mirror handedness correction', mapManifest.coordinateSystem);
  check(reachability.validation && reachability.validation.allOk === true,
    'headless reachability routes all valid', reachability.validation && reachability.validation.results ? Object.fromEntries(Object.entries(reachability.validation.results).map(([k, v]) => [k, v.ok])) : undefined);
  check(playManifest.schema === 'bssembler-bobomb-play-manifest' && playManifest.version === 2,
    'play manifest schema/version', { schema: playManifest.schema, version: playManifest.version });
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
  check(Array.isArray(playManifest.telemetry?.fields) && JSON.stringify(playManifest.telemetry.fields) === JSON.stringify(TELEMETRY_FIELDS),
    'play manifest telemetry fields/order match 8-value OUT16 protocol', playManifest.telemetry);
  check(playManifest.physic?.ok !== false && playManifest.budget?.ok !== false, 'play manifest budget ok', playManifest.budget);
  check(playManifest.budget.requiredBytes <= 65536 && playManifest.budget.headroomBytes > 0, 'RAM budget fits 64 KB', {
    requiredBytes: playManifest.budget.requiredBytes, headroomBytes: playManifest.budget.headroomBytes,
  });
  check(playManifest.bases.payloadBase + playManifest.budget.payloadBytes <= playManifest.bases.collisionBase &&
        playManifest.bases.collisionBase + playManifest.budget.collisionBytes <= playManifest.bases.spawnBase &&
        playManifest.bases.spawnBase + playManifest.budget.spawnBytes <= 65536 - playManifest.budget.runtimeReserveBytes,
    'play RAM bases ordered and fit payload + collision + spawn + reserve', playManifest.bases);
  check(playManifest.budget.programBytes <= playManifest.bases.payloadBase - 256,
    'play program fits below payloadBase with 256-byte gap', { programBytes: playManifest.budget.programBytes, payloadBase: playManifest.bases.payloadBase });
  check(playManifest.bases.meshDataBase >= 0 && playManifest.bases.meshDataBase + playManifest.budget.meshBytes <= playManifest.budget.programBytes,
    'mesh table blob lies inside compiled program image', { meshDataBase: playManifest.bases.meshDataBase, meshBytes: playManifest.budget.meshBytes, programBytes: playManifest.budget.programBytes });
  const playCompiled = await assembleBscript(playSource);
  check(playCompiled.bytes.length === playManifest.script.compiledBytes && sha256(playCompiled.bytes) === playManifest.script.compiledSha256,
    'play script compiles to manifest byte count + hash', { actualBytes: playCompiled.bytes.length, actualSha: sha256(playCompiled.bytes) });
  const collisionSlots = playManifest.collisionSlots || [];
  check(collisionSlots.length === 2 && collisionSlots.some((s) => s.slot === 0 && s.datasetId === 0) && collisionSlots.some((s) => s.slot === 1 && s.datasetId === 4),
    'play collision slots include area1 (slot 0) and seesaw_placed (slot 1)', collisionSlots);
  check(playManifest.player?.slot === PLAYER_PLACEHOLDER_SLOT && JSON.stringify(playManifest.player?.color) === JSON.stringify([230, 48, 48]),
    'play player placeholder is slot 17 red (230,48,48)', playManifest.player);
  check(playManifest.props?.seesaw_platform?.selected === true && playManifest.props?.seesaw_platform?.collision?.datasetId === 4,
    'selected prop: seesaw bridge geometry + collision', playManifest.props?.seesaw_platform);
  check(playManifest.props?.checkerboard_lift?.selected === true && playManifest.props?.checkerboard_lift?.meshSlot === ELEVATOR_SLOT,
    'selected prop: checkerboard lift platform', playManifest.props?.checkerboard_lift);
  check(playManifest.props?.cannon_launcher?.selected === true && playManifest.props?.cannon_launcher?.meshSlot === CANNON_MARKER_SLOT,
    'selected prop: cannon launcher trigger', playManifest.props?.cannon_launcher);
  check(Array.isArray(playManifest.props?.excluded) && playManifest.props.excluded.includes('grate_door') && playManifest.props.excluded.includes('chain_chomp_gate'),
    'excluded minimum props: grate_door, chain_chomp_gate', playManifest.props?.excluded);
  check(reachability.propRequirements?.gate?.required === false && reachability.propRequirements?.warp_node?.required === false,
    'red-coin reachability proves gate and scripted warps are not required');
  check(JSON.stringify(reachability.routes.redCoins.map((r) => r.coinIndex)) === JSON.stringify([30, 31, 32, 33, 34, 35, 36, 37]),
    'reachability covers all 8 red coins in source record order', reachability.routes.redCoins.map((r) => r.coinIndex));
  const meshLayoutSlots = (playManifest.meshes?.layout || []).map((m) => m.slot);
  check([PLAYER_PLACEHOLDER_SLOT, ELEVATOR_SLOT, CANNON_MARKER_SLOT].every((s) => meshLayoutSlots.includes(s)), 'mesh layout contains player, lift, cannon marker slots', meshLayoutSlots);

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
      play: 'bobomb_play.bs', bsrom: 'bobomb_map.bsrom', manifest: DEFAULT_PLAY_MANIFEST, reachability: DEFAULT_REACHABILITY_FILE,
      playSha256: playSha, mapManifestSha256: mapManifestSha, bsromSha256: bsromSha,
    },
    staticChecks: checks.length,
    routes: {},
  };

  try {
    harness = await openLiveHarness({ url: opts.url });
    await harness.backupStorage();
    await harness.loadRom(bsromPath);
    const driver = new PlayPageDriver(harness);

    const blur = async () => { await harness.blurActive(); };
    const stateOf = async () => {
      const st = await harness.readState();
      st.binaryBytes = await harness.evaluate(() => document.getElementById('binary-code').value.replace(/[^01]/g, '').length / 8);
      return st;
    };
    const captureStats = async (storeName) => harness.evaluate(async (arg) => {
      const cv = document.getElementById('screen');
      const c = document.createElement('canvas');
      c.width = 256; c.height = 256;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(cv, 0, 0, 256, 256);
      const data = ctx.getImageData(0, 0, 256, 256).data;
      const sky = arg.skyColor, pl = arg.playerColor;
      let nonSky = 0, skyPixels = 0, playerPixels = 0;
      let minx = 256, maxx = -1, miny = 256, maxy = -1;
      const colors = new Map();
      for (let y = 0; y < 256; y++) {
        for (let x = 0; x < 256; x++) {
          const i = (y * 256 + x) * 4;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const k = r + ',' + g + ',' + b;
          colors.set(k, (colors.get(k) || 0) + 1);
          if (r === sky[0] && g === sky[1] && b === sky[2]) skyPixels++;
          else nonSky++;
          if (r === pl[0] && g === pl[1] && b === pl[2]) {
            playerPixels++;
            if (x < minx) minx = x; if (x > maxx) maxx = x;
            if (y < miny) miny = y; if (y > maxy) maxy = y;
          }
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
        nonSky, skyPixels, uniqueColors: colors.size, playerPixels,
        playerBbox: playerPixels ? [minx, miny, maxx, maxy] : null, topColors: top, hash,
      };
    }, { storeName: storeName || null, skyColor: mapManifest.skyColor, playerColor: [230, 48, 48] });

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

    const initialShot = await captureStats('initial');
    check(initialShot.width === 256 && initialShot.height === 256 && initialShot.sourceWidth >= 256, 'initial view captured at 256x256 logical pixels', { sourceWidth: initialShot.sourceWidth, sourceHeight: initialShot.sourceHeight });
    check(initialShot.nonSky > 1000, 'initial view has substantial non-sky map geometry (>1000 px)', { nonSky: initialShot.nonSky, skyPixels: initialShot.skyPixels });
    check(initialShot.uniqueColors >= 8, 'initial view has >= 8 unique colors (map + props rendered)', { uniqueColors: initialShot.uniqueColors, topColors: initialShot.topColors });
    check(initialShot.playerPixels > 20, 'initial view shows red player placeholder (>20 exact RGB pixels)', { playerPixels: initialShot.playerPixels, bbox: initialShot.playerBbox });
    check(!!initialShot.hash && initialShot.hash.length === 64, 'initial screenshot SHA-256 recorded', initialShot.hash);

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
      const targetYaw = yawToVector(nextWp.x - t.xRaw, nextWp.z - t.zRaw);
      t = await rotateTo(targetYaw, t); pushRouteTelemetry(t);
      if (t.onGround !== 1) return { ok: false, reason: 'not grounded at jump launch', telemetry: t };
      const dist = Math.hypot(nextWp.x - t.xRaw, nextWp.z - t.zRaw);
      const holdMs = Math.max(90, Math.min(680, dist / (GAMEPLAY_PHYSICS_DEFAULTS.walkSpeed * 30 / 1000)));
      await harness.keyDown(' ');
      await harness.keyDown('w');
      await sleep(75);
      await harness.keyUp(' ');
      await sleep(Math.max(0, holdMs - 75));
      await harness.keyUp('w');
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
        check(!!result.elevator && result.elevator.y >= 450, 'route red_coin_5: shared lift carried player to coin height', result.elevator);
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
    report.initialScreen = initialShot;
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
