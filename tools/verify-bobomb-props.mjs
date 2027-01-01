#!/usr/bin/env node
/* Stage 7 Tier 1+2 live verification for Bob-omb Battlefield props/play.
 *
 * Static checks (always run):
 * - frozen Stage 0-5 map artifacts / reachability unchanged
 * - v5 play manifest structure, hashes, bases/budget/RAM math, slots 30/32
 * - bobomb_play.bsrom: 10 banks, frozen banks 0-3 byte-identical, bank 4
 *   prop texture blocks, bank 5 BPRP package geometry/tables (decoded raw),
 *   bank 6 Mario atlas, bank 7 Mario geometry payload, bank 8 entity textures,
 *   bank 9 entity geometry+placement/state tables
 * - medium-poly Mario player metadata: slots 17 (flat 466 tris) / 28 (atlas
 *   48 tris), geometry base 51712, mesh/blob layout and descriptors
 * - prop placements match frozen map manifest (17 trees, 13 signs, 5 warps,
 *   1 gate, 1 grate -> 2 derived halves)
 * - Tier 2 entity runtime: 8 per-type TEXMESHDEF rebinds on slot 29, 8 entity
 *   loops, record/overlap subroutines, hidden red-coin star constants and
 *   P + I 8-value OUT16 telemetry protocols
 * - bobomb_play.bs / bobomb_props_view.bs / bobomb_props_warp_view.bs
 *   compile, descriptors, draw groups, camera/sky/fog and literal draw
 *   coordinates/counts (play is never stripped: embedded meshdef addresses are
 *   fixed to compiled blob offsets; the overview view is blob-free)
 *
 * Live checks (isolated browser via tools/lib/live-harness.mjs unless --skip-live):
 * - runs bobomb_play.bsrom + bobomb_props_view.bs, checks running/sky corners/
 *   non-sky pixels/unique colors
 * - strips gate_grate / signposts / trees draw groups from the overview source
 *   and asserts each removal changes pixels (thresholds tuned conservatively)
 * - runs bobomb_play.bs, checks 30 fps settle, BODY focus, initial P telemetry
 *   matches spawn record [3279, 0, 3232] / yaw 160, map render and Mario model
 *   pixels (compares spawn frame against a variant with the two player MESH
 *   draw instructions stripped, then checks red/blue/brown signature colors)
 * - runs bobomb_props_warp_view.bs close-up (marker 0A), asserts >100 cyan
 *   pixels, then removes its warp_nodes draw group + embedded slot-27 meshdef
 *   block + trailing BMP blob and asserts pure sky / >100 changed pixels
 *
 * Writes stage7-props-view.png, stage7-play-spawn.png, stage7-warp-view.png and
 * stage7-verification.json into --out (default bobomb-assets/reference) only
 * when every check passes. Never touches the existing Stage 3-6 references.
 *
 * Usage:
 *   node tools/verify-bobomb-props.mjs [--url http://127.0.0.1:8000/index.html]
 *                                      [--assets bobomb-assets] [--out bobomb-assets/reference]
 *                                      [--require-browser] [--json] [--skip-live]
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
  RUNTIME_RESERVE_BYTES,
  parseBsromText,
} from './sm64/profiles/bobomb-stage6.mjs';
import {
  PROP_SLOTS,
  deriveGrateHalves,
  WARP_MARKER,
  GRATE_HALF_WIDTH_SM64,
} from './sm64/actor-props.mjs';
import {
  buildMarkerMesh,
  GAMEPLAY_TELEMETRY_FIELDS,
  ENTITY_TELEMETRY_KEY,
  GAMEPLAY_ENTITY_TELEMETRY_FIELDS,
} from './sm64/gameplay-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED = Object.freeze({
  mapManifestSha256: 'f4c4749edaefe559aabdb4edacc35ebca8675dca3f5685b705a55061523d2bcb',
  mapBsromSha256: 'd25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef',
  mapBsromBytes: 101221,
  bank0Sha256: '6809387bd7cc2627cb539644bdfccb287c464da133d72ec248438ac942f5e2fa',
  bank1Sha256: '21f7737c988c6a5dacf3acd043bcda533307628a1643e08ab6866d493ccb88b0',
  bank2Sha256: '892b8eb99084eeb270d22082bc774d56eca922a0fa1b8bec127c38295b549b73',
  bank3Sha256: '0fa1c4a716fdd9af688580794988dc3b25ed65ab276f1aba6732597c7a4af80a',
  bank8Bytes: 21568,
  bank8Sha256: 'e7c73aa8df9153b60c199ec8a98d2a8d7549749dcc49004f98c690aeb53a7c20',
  bank9Bytes: 1714,
  bank9Sha256: 'badde6c73f0b0b120586fe2aec101914cde1977afcc3949e22ef6f795e9b6c66',
  playScriptBytes: 39328,
  playScriptSha256: '51c035dbe9030f27ef8937b50026049a9473dc1feadbd6b8669708397964737b',
  playCompiledBytes: 6732,
  playCompiledSha256: '3d194e3dd1c9e9c4c776a70d8495703c8d84ebfb030cae9247049aaa12edad66',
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

const PROP_GROUP_ORDER = ['gate_grate', 'signposts', 'trees', 'warp_nodes'];
const VIEW_PROP_GROUP_ORDER = ['gate_grate', 'signposts', 'trees'];
const PROP_GROUP_COUNTS = { gate_grate: 3, signposts: 26, trees: 34, warp_nodes: 5 };
const PROP_GROUP_KINDS = { gate_grate: 'mesh', signposts: 'mesh', trees: 'billb', warp_nodes: 'billb' };
const PROP_TEXTURE_SPECS = Object.freeze([
  { asset: 'actors/tree/tree_left_side.rgba16.png', offset: 0, length: 2824, width: 32, height: 64, colorKey: 255, headerByte0: 131 },
  { asset: 'actors/tree/tree_right_side.rgba16.png', offset: 2824, length: 2824, width: 32, height: 64, colorKey: 255, headerByte0: 131 },
  { asset: 'actors/wooden_signpost/wooden_signpost_back.rgba16.png', offset: 5648, length: 1800, width: 32, height: 32, colorKey: null, headerByte0: 3 },
  { asset: 'actors/wooden_signpost/wooden_signpost_front.rgba16.png', offset: 7448, length: 1800, width: 32, height: 32, colorKey: null, headerByte0: 3 },
]);

// Conservative live pixel-diff thresholds (measured overview diffs were
// trees 604 px, signposts 19 px, gate_grate 92 px; warp close-up cyan 384 px).
const LIVE_THRESHOLDS = Object.freeze({
  viewGateGrateChangedMin: 30,
  viewSignpostsChangedMin: 5,
  viewTreesChangedMin: 100,
  warpCyanPixelsMin: 100,
  warpChangedMin: 100,
  playNonSkyMin: 1000,
  playUniqueColorsMin: 8,
  playPlayerChangedMin: 150,
  playPlayerRedMin: 20,
  playPlayerBlueMin: 20,
  playPlayerBrownMin: 5,
  viewNonSkyMin: 1000,
  viewUniqueColorsMin: 8,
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
      if (a) { env[a[1]] = Number(a[2]); i++; continue; }
      const d = DRAW_CALL.exec(line);
      if (!d) break;
      const kind = d[1];
      const args = d[2].split(',').map((s) => s.trim());
      if (args.length !== (kind === 'mesh' ? 8 : 5)) {
        throw new Error(`Unexpected ${kind} arg count in prop group ${name}: ${args.length}`);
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

function extractPropGroupBlock(source, name) {
  const lines = source.split(/\r?\n/);
  const markerRe = new RegExp('^;\\s*---\\s*prop group:\\s*' + name + '\\b');
  const start = lines.findIndex((line) => markerRe.test(line));
  if (start < 0) throw new Error(`Prop group marker not found: ${name}`);
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() === '') break;
    if (!DRAW_ASSIGN.test(line) && !DRAW_CALL.test(line)) break;
    end++;
  }
  if (end === start + 1) throw new Error(`Prop group block is empty: ${name}`);
  return { start, end, lines: lines.slice(start, end) };
}

function stripPropGroup(source, name) {
  const { start, end } = extractPropGroupBlock(source, name);
  const lines = source.split(/\r?\n/);
  lines.splice(start, end - start);
  return lines.join('\n');
}

// Close-up warp view variant: remove warp_nodes draws, the embedded slot-27
// meshdef block (marker comment + 6 lines), and the trailing BMP mesh blob.
function stripWarpMarkerView(source) {
  let out = stripPropGroup(source, 'warp_nodes');
  const lines = out.split(/\r?\n/);
  const idx = lines.findIndex((line) => /^;\s*---\s*embedded runtime warp marker mesh \(slot 27\)\s*---/.test(line));
  if (idx < 0) throw new Error('Warp view embedded meshdef marker not found');
  let end = idx + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (!/^(rawX|rawY|rawZ|wx|bslot)\s*=/.test(line) && !/^meshdef\(/.test(line)) break;
    end++;
  }
  lines.splice(idx, end - idx);
  const withoutBmp = lines.filter((line) => !/^bmp\(1, 8,/.test(line));
  if (withoutBmp.length === lines.length) throw new Error('Warp view trailing BMP blob not found');
  return withoutBmp.join('\n');
}

// Play spawn variant: remove the two player MESH draw instructions (flat slot
// 17 + atlas slot 28) immediately before the single mshow(), leaving the rest
// of the deterministic spawn scene intact for a pixel diff.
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

function pngInfo(buf, label) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid PNG for ' + label);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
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
    console.log(`Usage: node tools/verify-bobomb-props.mjs [options]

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
    propsView: path.join(assetsDir, 'bobomb_props_view.bs'),
    propsWarpView: path.join(assetsDir, 'bobomb_props_warp_view.bs'),
    reachability: path.join(assetsDir, DEFAULT_REACHABILITY_FILE),
  };
  const missing = Object.entries(filePaths).filter(([, p]) => !fs.existsSync(p)).map(([k, p]) => `${k}: ${p}`);
  if (missing.length) {
    console.error('Missing Stage 7 prop artifacts (run node tools/build-bobomb-play.mjs first):\n  ' + missing.join('\n  '));
    process.exit(1);
  }

  const mapManifestText = fs.readFileSync(filePaths.mapManifest, 'utf8');
  const mapManifest = JSON.parse(mapManifestText);
  const mapBsromText = fs.readFileSync(filePaths.mapBsrom, 'utf8');
  const playManifestText = fs.readFileSync(filePaths.playManifest, 'utf8');
  const playManifest = JSON.parse(playManifestText);
  const playSource = fs.readFileSync(filePaths.playBs, 'utf8');
  const playBsromText = fs.readFileSync(filePaths.playBsrom, 'utf8');
  const viewSource = fs.readFileSync(filePaths.propsView, 'utf8');
  const warpViewSource = fs.readFileSync(filePaths.propsWarpView, 'utf8');
  const reachabilityText = fs.readFileSync(filePaths.reachability, 'utf8');
  const reachability = JSON.parse(reachabilityText);

  // ---- static checks ----------------------------------------------------
  for (const [name, expectedHash] of Object.entries(EXPECTED.legacyFiles)) {
    const p = path.join(assetsDir, name);
    check(fs.existsSync(p) && sha256(fs.readFileSync(p)) === expectedHash,
      `frozen legacy file unchanged: ${name}`, { sha256: fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null });
  }
  check(sha256(mapManifestText) === EXPECTED.mapManifestSha256 && mapManifest.version === 5,
    'frozen map manifest v5 hash intact', { version: mapManifest.version, sha256: sha256(mapManifestText) });
  check(sha256(mapBsromText) === EXPECTED.mapBsromSha256 &&
    Buffer.byteLength(mapBsromText, 'utf8') === EXPECTED.mapBsromBytes,
    'frozen map BSROM hash/bytes intact', { bytes: Buffer.byteLength(mapBsromText, 'utf8') });
  check(sha256(reachabilityText) === EXPECTED.reachabilitySha256,
    'reachability JSON hash unchanged (no new routes/collision)', { sha256: sha256(reachabilityText) });
  check(reachability.validation && reachability.validation.allOk === true, 'reachability routes still valid');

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
  check(playManifest.source?.propSource?.module === 'tools/sm64/actor-props.mjs',
    'play manifest records actor-props prop source', playManifest.source?.propSource?.module);
  check(playManifest.source?.playerSource?.module === 'tools/sm64/player-model.mjs' &&
    playManifest.source?.playerSource?.schema === 'bssembler-bobomb-player-model' &&
    playManifest.source?.playerSource?.pose?.name === 'MARIO_ANIM_A_POSE',
    'play manifest records medium-poly Mario player source/pose', {
      module: playManifest.source?.playerSource?.module,
      pose: playManifest.source?.playerSource?.pose?.name,
    });
  check(playManifest.source?.entitySource?.module === 'tools/sm64/entity-props.mjs' &&
    playManifest.source?.entitySource?.tablesModule === 'tools/sm64/entity-tables.mjs' &&
    playManifest.source?.entitySource?.schema === 'bssembler-bobomb-actor-entities' &&
    playManifest.source?.entitySource?.version === 1,
    'play manifest records Tier 2 entity-props/tables source metadata', {
      module: playManifest.source?.entitySource?.module,
      tablesModule: playManifest.source?.entitySource?.tablesModule,
    });

  const compiled = await assembleBscript(playSource);
  const playScriptSha = sha256(playSource);
  const playCompiledSha = sha256(compiled.bytes);
  check(playManifest.script?.file === 'bobomb_play.bs' &&
    playManifest.script?.sha256 === playScriptSha &&
    playManifest.script?.scriptBytes === Buffer.byteLength(playSource, 'utf8') &&
    playManifest.script?.compiledBytes === compiled.bytes.length &&
    playManifest.script?.compiledSha256 === playCompiledSha &&
    playManifest.script?.fixedStepHz === 30 &&
    playScriptSha === EXPECTED.playScriptSha256 &&
    playManifest.script?.scriptBytes === EXPECTED.playScriptBytes &&
    playCompiledSha === EXPECTED.playCompiledSha256 &&
    playManifest.script?.compiledBytes === EXPECTED.playCompiledBytes,
    'play script manifest hashes/sizes/30 Hz match compiled source (39328 B -> 6732 B)', {
      scriptBytes: Buffer.byteLength(playSource, 'utf8'), scriptSha256: playScriptSha,
      compiledBytes: compiled.bytes.length, compiledSha256: playCompiledSha,
    });

  const propsView = playManifest.propsView || {};
  const viewSha = sha256(viewSource);
  const viewCompiled = await assembleBscript(viewSource);
  check(propsView.file === 'bobomb_props_view.bs' && propsView.sha256 === viewSha &&
    propsView.bytes === Buffer.byteLength(viewSource, 'utf8'),
    'props view manifest hash/bytes match source', { sha256: viewSha });
  check(JSON.stringify(propsView.camera) === JSON.stringify({ xRaw: 0, yRaw: 3072, zRaw: 6144, yaw: 128, pitch: 238, fov: 65 }),
    'props view manifest camera matches Stage 3 overview', propsView.camera);
  const propsWarpView = playManifest.propsWarpView || {};
  const warpViewSha = sha256(warpViewSource);
  const warpViewCompiled = await assembleBscript(warpViewSource);
  check(propsWarpView.file === 'bobomb_props_warp_view.bs' && propsWarpView.sha256 === warpViewSha &&
    propsWarpView.bytes === Buffer.byteLength(warpViewSource, 'utf8') &&
    propsWarpView.markerSlot === 27 && propsWarpView.markerMeshBytes === 42,
    'props warp view manifest hash/bytes/marker metadata match source', { sha256: warpViewSha });
  check(JSON.stringify(propsWarpView.camera) === JSON.stringify({
    xRaw: 3279, yRaw: 500, zRaw: 2832, yaw: 0, pitch: 0, fov: 65,
  }), 'props warp view manifest close-up camera', propsWarpView.camera);
  check(playManifest.files?.play === 'bobomb_play.bs' &&
    playManifest.files?.manifest === DEFAULT_PLAY_MANIFEST &&
    playManifest.files?.reachability === DEFAULT_REACHABILITY_FILE &&
    playManifest.files?.bsrom === 'bobomb_play.bsrom' &&
    playManifest.files?.propsView === 'bobomb_props_view.bs' &&
    playManifest.files?.propsWarpView === 'bobomb_props_warp_view.bs' &&
    playManifest.files?.entitiesView === 'bobomb_entities_view.bs',
    'play manifest file table lists play/BSROM/overview/warp-view/entities-view artifacts', playManifest.files);

  // BSROM structure/hashes.
  const bsromSha = sha256(playBsromText);
  const bsromBytes = Buffer.byteLength(playBsromText, 'utf8');
  check(playManifest.bsrom?.file === 'bobomb_play.bsrom' && playManifest.bsrom?.format === 'BSROM 1' &&
    playManifest.bsrom?.bytes === bsromBytes && playManifest.bsrom?.sha256 === bsromSha &&
    playManifest.bsrom?.banks === 10,
    'play BSROM manifest bytes/sha256/10 banks match file', { bytes: bsromBytes, sha256: bsromSha });
  check(JSON.stringify(playManifest.bsrom?.frozenBanksPreserved) === JSON.stringify([0, 1, 2, 3]) &&
    playManifest.bsrom?.propTextureBank === 4 && playManifest.bsrom?.propPackageBank === 5 &&
    playManifest.bsrom?.playerTextureBank === 6 && playManifest.bsrom?.playerGeometryBank === 7 &&
    playManifest.bsrom?.entityTextureBank === 8 && playManifest.bsrom?.entityGeometryBank === 9,
    'play BSROM records frozen banks 0-3 + prop banks 4/5 + Mario banks 6/7 + entity banks 8/9');

  const playBanks = parseBsromText(playBsromText);
  const mapBanks = parseBsromText(mapBsromText);
  check(playBanks.size === 10 && [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].every((b) => playBanks.has(b)),
    'play BSROM parses to banks 0..9', { banks: [...playBanks.keys()].sort((a, b) => a - b) });
  const frozenSpecs = [
    [0, 31624, EXPECTED.bank0Sha256],
    [1, 29040, EXPECTED.bank1Sha256],
    [2, 12796, EXPECTED.bank2Sha256],
    [3, 1372, EXPECTED.bank3Sha256],
  ];
  let frozenBanksOk = true;
  for (const [bank, len, expectedHash] of frozenSpecs) {
    const padded = padBank(playBanks.get(bank), len);
    const frozenPadded = padBank(mapBanks.get(bank), len);
    if (!padded.equals(frozenPadded) || sha256(padded) !== expectedHash ||
        playManifest.bsrom?.bankBytes?.[bank] !== len ||
        playManifest.bsrom?.bankHashes?.[bank] !== expectedHash) frozenBanksOk = false;
  }
  check(frozenBanksOk, 'play BSROM banks 0-3 padded bytes/hashes identical to frozen map banks');

  const budget = playManifest.budget || {};
  const bases = playManifest.bases || {};
  const propTextures = playManifest.propTextures || {};
  const propPackage = playManifest.propPackage || {};
  const bank4Len = playManifest.bsrom?.bankBytes?.[4];
  const bank5Len = playManifest.bsrom?.bankBytes?.[5];
  const bank4 = padBank(playBanks.get(4), bank4Len || 0);
  const bank5 = padBank(playBanks.get(5), bank5Len || 0);
  check(bank4Len === 9248 && propTextures.bank === 4 && propTextures.bytes === 9248 &&
    propTextures.count === 4 && budget.propTextureBytes === 9248,
    'bank 4 is the 9248-byte prop texture bank (4 blocks)', { bank4Len, propTextures: propTextures.count });
  check(sha256(bank4) === playManifest.bsrom?.bankHashes?.[4],
    'bank 4 hash matches manifest bankHashes[4]', { sha256: sha256(bank4) });
  check(bank5Len === propPackage.bytes && budget.propBytes === propPackage.bytes &&
    sha256(bank5) === propPackage.sha256 && sha256(bank5) === playManifest.bsrom?.bankHashes?.[5],
    'bank 5 is the BPRP prop package (bytes/hash match manifest)', {
      bank5Len, propBytes: budget.propBytes, sha256: sha256(bank5),
    });

  const player = playManifest.player || {};
  const bank6Len = playManifest.bsrom?.bankBytes?.[6];
  const bank7Len = playManifest.bsrom?.bankBytes?.[7];
  const bank6 = padBank(playBanks.get(6), bank6Len || 0);
  const bank7 = padBank(playBanks.get(7), bank7Len || 0);
  check(bank6Len === 8968 && bank6.length === 8968 &&
    bank6Len === player.textureBankBytes && bank6Len === player.atlas?.texture?.length &&
    player.atlas?.texture?.bank === 6 && player.atlas?.texture?.offset === 0 &&
    player.atlas?.texture?.width === 128 && player.atlas?.texture?.height === 64 &&
    bank6[0] === player.atlas?.texture?.headerByte0 && bank6[0] === 131 &&
    sha256(bank6) === playManifest.bsrom?.bankHashes?.[6] &&
    sha256(bank6) === player.textureSha256,
    'bank 6 is the 8968-byte Mario atlas (128x64 metadata/hash match)', {
      bank6Len, headerByte0: bank6[0], sha256: sha256(bank6),
    });
  check(bank7Len === 7122 && bank7.length === 7122 &&
    bank7Len === budget.playerGeomBytes && bank7Len === player.geometryBankBytes &&
    bank7Len === player.atlas?.addresses?.endOffset &&
    player.geometryBase === bases.playerGeomBase && player.geometryBase === 51712 &&
    sha256(bank7) === playManifest.bsrom?.bankHashes?.[7] &&
    sha256(bank7) === player.geometrySha256,
    'bank 7 is the 7122-byte Mario geometry payload (base 51712/hash match)', {
      bank7Len, geometryBase: player.geometryBase, sha256: sha256(bank7),
    });
  const bank8Len = playManifest.bsrom?.bankBytes?.[8];
  const bank9Len = playManifest.bsrom?.bankBytes?.[9];
  const bank8 = padBank(playBanks.get(8), bank8Len || 0);
  const bank9 = padBank(playBanks.get(9), bank9Len || 0);
  check(bank8Len === EXPECTED.bank8Bytes && bank8.length === bank8Len &&
    bank8Len === budget.entityTextureBytes &&
    playManifest.entityTextures?.bank === 8 && playManifest.entityTextures?.bytes === bank8Len &&
    playManifest.entityTextures?.count === 8 &&
    sha256(bank8) === playManifest.bsrom?.bankHashes?.[8] &&
    sha256(bank8) === EXPECTED.bank8Sha256,
    'bank 8 is the 21568-byte Tier 2 entity texture bank (8 blocks/hash match)', {
      bank8Len, blocks: playManifest.entityTextures?.count, sha256: sha256(bank8),
    });
  check(bank9Len === EXPECTED.bank9Bytes && bank9.length === bank9Len &&
    bank9Len === budget.entityDataBytes &&
    playManifest.entityGeometry?.bank === 9 &&
    playManifest.entityGeometry?.packageBytes === bank9Len &&
    playManifest.entityGeometry?.packageSha256 === sha256(bank9) &&
    sha256(bank9) === playManifest.bsrom?.bankHashes?.[9] &&
    sha256(bank9) === EXPECTED.bank9Sha256,
    'bank 9 is the 1714-byte Tier 2 entity geometry+table package (hash match)', {
      bank9Len, geometryBytes: playManifest.entityGeometry?.bytes,
      tableBytes: playManifest.entityGeometry?.tableBytes, sha256: sha256(bank9),
    });

  // Flag/table structure.
  check(bases.payloadBase < bases.collisionBase && bases.collisionBase < bases.spawnBase &&
    bases.spawnBase < bases.propBase && bases.propBase < bases.playerGeomBase &&
    bases.playerGeomBase < bases.entityDataBase &&
    bases.entityStateBase === bases.entityDataBase + budget.entityDataBytes,
    'bases ordered payloadBase < collisionBase < spawnBase < propBase < playerGeomBase < entityDataBase; entityStateBase follows entity data', bases);
  check(['payloadBase', 'collisionBase', 'spawnBase', 'propBase', 'playerGeomBase', 'entityDataBase']
    .every((k) => Number.isInteger(bases[k]) && bases[k] % 256 === 0),
    'payload/collision/spawn/prop/playerGeom/entityData bases are 256-aligned', bases);
  check(bases.payloadBase === 7168 && bases.collisionBase === 36352 &&
    bases.spawnBase === 49152 && bases.propBase === 50688 &&
    bases.playerGeomBase === 51712 && bases.entityDataBase === 58880 &&
    bases.entityStateBase === 60594 && bases.meshDataBase === 6450,
    'manifest bases match Stage 7 Tier 2 layout (payload 7168 .. entityData 58880, entityState 60594)', bases);
  check(bases.collisionBase === Math.ceil((bases.payloadBase + budget.payloadBytes) / 256) * 256 &&
    bases.spawnBase === Math.ceil((bases.collisionBase + budget.collisionBytes) / 256) * 256 &&
    bases.propBase === Math.ceil((bases.spawnBase + budget.spawnBytes) / 256) * 256 &&
    bases.playerGeomBase === Math.ceil((bases.propBase + budget.propBytes) / 256) * 256 &&
    bases.entityDataBase === Math.ceil((bases.playerGeomBase + budget.playerGeomBytes) / 256) * 256 &&
    bases.entityStateBase === bases.entityDataBase + budget.entityDataBytes,
    'collision/spawn/prop/playerGeom/entityData bases follow align256 after prior bank', {
      payload: bases.payloadBase, collision: bases.collisionBase, spawn: bases.spawnBase,
      prop: bases.propBase, playerGeom: bases.playerGeomBase, entityData: bases.entityDataBase,
      entityState: bases.entityStateBase,
    });
  check(budget.programBytes === compiled.bytes.length &&
    budget.programBytes === EXPECTED.playCompiledBytes &&
    budget.programBytes <= bases.payloadBase - 256 &&
    budget.meshDataBase === bases.meshDataBase &&
    bases.meshDataBase + budget.meshBytes === budget.programBytes &&
    budget.meshBytes === 282,
    'compiled 6732 B program + 282 B embedded mesh blob fit below payloadBase 7168 with 256-byte gap', {
      programBytes: budget.programBytes, payloadBase: bases.payloadBase,
      meshDataBase: budget.meshDataBase, meshBytes: budget.meshBytes,
    });
  check(budget.requiredBytes === bases.entityDataBase + budget.entityDataBytes + budget.runtimeReserveBytes &&
    budget.entityDataBase === bases.entityDataBase &&
    budget.entityDataBytes === bank9Len && budget.entityDataBytes === 1714 &&
    budget.entityStateBase === bases.entityStateBase &&
    budget.entityStateBytes === playManifest.entityTables?.stateBytes &&
    budget.entityStateBytes === 107 &&
    budget.playerGeomBase === bases.playerGeomBase &&
    budget.playerGeomBytes === bank7Len &&
    budget.playerTextureBytes === bank6Len &&
    budget.entityTextureBytes === bank8Len &&
    budget.runtimeReserveBytes === RUNTIME_RESERVE_BYTES &&
    budget.headroomBytes === 65536 - budget.requiredBytes &&
    budget.limitBytes === 65536 && budget.ok === true &&
    budget.requiredBytes === 64690 && budget.headroomBytes === 846 &&
    budget.requiredBytes <= 65536,
    'RAM budget arithmetic (entityData end + 4096 reserve = 64690) fits 64 KB with 846 B headroom', {
      requiredBytes: budget.requiredBytes, headroomBytes: budget.headroomBytes,
      entityDataBase: bases.entityDataBase, entityDataBytes: budget.entityDataBytes,
      entityStateBase: bases.entityStateBase, entityStateBytes: budget.entityStateBytes,
    });
  check(propPackage.magic === 'BPRP' && propPackage.version === 1 && propPackage.headerBytes === 8 &&
    propPackage.geometry?.offset === 8 &&
    bank5.toString('ascii', 0, 4) === 'BPRP' && bank5.readUInt16LE(4) === 1 && bank5.readUInt16LE(6) === 0,
    'prop package header is BPRP v1, 8-byte header', {
      magic: bank5.toString('ascii', 0, 4), version: bank5.readUInt16LE(4),
    });
  {
    const geom = propPackage.geometry || {};
    const geomSlice = bank5.subarray(geom.offset, geom.endOffset);
    check(geom.endOffset === geom.offset + geom.bytes &&
      geomSlice.length === geom.bytes && sha256(geomSlice) === geom.sha256,
      'prop package geometry slice hash/offsets match manifest', {
        offset: geom.offset, bytes: geom.bytes, sha256: geom.sha256,
      });
  }

  // Texture blocks in bank 4.
  let textureBlocksOk = true;
  const blocks = propTextures.blocks || [];
  if (blocks.length !== 4) textureBlocksOk = false;
  for (let i = 0; i < PROP_TEXTURE_SPECS.length; i++) {
    const spec = PROP_TEXTURE_SPECS[i];
    const block = blocks[i];
    if (!block) { textureBlocksOk = false; continue; }
    const slice = bank4.subarray(block.offset, block.offset + block.length);
    if (block.asset !== spec.asset || block.offset !== spec.offset || block.length !== spec.length ||
        block.width !== spec.width || block.height !== spec.height || block.colorKey !== spec.colorKey ||
        block.headerByte0 !== spec.headerByte0 || slice.length !== spec.length ||
        sha256(slice) !== block.blockSha256 || bank4[block.offset] !== block.headerByte0) {
      textureBlocksOk = false;
    }
  }
  check(textureBlocksOk, 'bank 4 texture blocks: offsets/lengths/assets/dims/color keys/block hashes match', {
    blocks: blocks.map((b) => `${b.asset}@${b.offset}+${b.length}`),
  });

  // Package tables raw decode.
  const tables = propPackage.tables || {};
  {
    const tableSpecs = [
      ['bubbleTrees', 6, 17], ['signposts', 8, 13], ['warps', 6, 5],
      ['chainChompGate', 8, 1], ['grateHalves', 8, 2],
    ];
    let tablesOk = true;
    let cursor = propPackage.geometry?.endOffset ?? 0;
    for (const [name, recordBytes, count] of tableSpecs) {
      const t = tables[name];
      if (!t || t.recordBytes !== recordBytes || t.count !== count || t.bytes !== recordBytes * count ||
          t.offset < cursor || t.endOffset !== t.offset + t.bytes ||
          t.endOffset > bank5.length || sha256(bank5.subarray(t.offset, t.endOffset)) !== t.sha256) {
        tablesOk = false;
      }
      if (t) cursor = t.endOffset;
    }
    if (cursor !== propPackage.bytes || propPackage.bytes !== bank5.length) tablesOk = false;
    check(tablesOk, 'prop package tables (17/13/5/1/2 records) offsets/sizes/hashes match raw bank 5');
  }

  const frozenTrees = mapManifest.placements.filter((p) => p.typeKey === 'BUBBLE_TREE').sort((a, b) => a.index - b.index);
  const frozenSigns = mapManifest.placements.filter((p) => p.typeKey === 'SIGNPOST').sort((a, b) => a.index - b.index);
  const frozenWarps = mapManifest.placements.filter((p) => p.typeKey === 'WARP_NODE').sort((a, b) => a.index - b.index);
  const frozenGate = mapManifest.placements.find((p) => p.typeKey === 'CHAIN_CHOMP_GATE');
  const frozenGrate = mapManifest.placements.find((p) => p.typeKey === 'GRATE');
  const expectedTrees = frozenTrees.map((p) => ({
    placementIndex: p.index, xRaw: p.positionRawQ88[0], yRaw: p.positionRawQ88[1], zRaw: p.positionRawQ88[2],
  }));
  const expectedSigns = frozenSigns.map((p) => ({
    placementIndex: p.index, xRaw: p.positionRawQ88[0], yRaw: p.positionRawQ88[1], zRaw: p.positionRawQ88[2], yawByte: p.yawByte,
  }));
  const warpDefs = new Map((mapManifest.spawnTable?.warps || []).map((w) => [w.id, w]));
  const expectedWarps = frozenWarps.map((p) => ({
    placementIndex: p.index,
    param: p.param,
    nodeName: (warpDefs.get(p.param) && (warpDefs.get(p.param).idName ?? warpDefs.get(p.param).name)) ?? null,
    xRaw: p.positionRawQ88[0], yRaw: p.positionRawQ88[1], zRaw: p.positionRawQ88[2], yawByte: p.yawByte,
  }));
  const expectedHalves = deriveGrateHalves(frozenGrate).map((h) => ({
    xRaw: h.xRaw, yRaw: h.yRaw, zRaw: h.zRaw, yawByte: h.yawByte,
  }));
  check(JSON.stringify(expectedHalves) === JSON.stringify([
    { xRaw: 880, yRaw: 0, zRaw: -1602, yawByte: 110 },
    { xRaw: 1170, yRaw: 0, zRaw: -1467, yawByte: 238 },
  ]) && GRATE_HALF_WIDTH_SM64 === 320,
  'deriveGrateHalves yields expected two grate halves (halfWidth 320 SM64)', expectedHalves);

  // Raw table records vs frozen placements.
  {
    const t = tables.bubbleTrees;
    const decoded = [];
    for (let i = 0; t && i < t.count; i++) {
      const off = t.offset + i * t.recordBytes;
      decoded.push({ xRaw: bank5.readInt16LE(off), yRaw: bank5.readInt16LE(off + 2), zRaw: bank5.readInt16LE(off + 4) });
    }
    check(JSON.stringify(decoded) === JSON.stringify(expectedTrees.map(({ xRaw, yRaw, zRaw }) => ({ xRaw, yRaw, zRaw }))),
      'prop package bubbleTrees records (17) match frozen tree placements');
  }
  {
    const t = tables.signposts;
    const decoded = [];
    for (let i = 0; t && i < t.count; i++) {
      const off = t.offset + i * t.recordBytes;
      decoded.push({
        placementIndex: expectedSigns[i]?.placementIndex,
        xRaw: bank5.readInt16LE(off), yRaw: bank5.readInt16LE(off + 2), zRaw: bank5.readInt16LE(off + 4),
        yawByte: bank5.readUInt8(off + 6),
      });
      if (bank5.readUInt8(off + 7) !== 0) decoded.push({ reservedNonZero: i });
    }
    check(JSON.stringify(decoded) === JSON.stringify(expectedSigns),
      'prop package signposts records (13) match frozen placements/yaw');
  }
  {
    const t = tables.warps;
    const decoded = [];
    for (let i = 0; t && i < t.count; i++) {
      const off = t.offset + i * t.recordBytes;
      decoded.push({ xRaw: bank5.readInt16LE(off), yRaw: bank5.readInt16LE(off + 2), zRaw: bank5.readInt16LE(off + 4) });
    }
    check(JSON.stringify(decoded) === JSON.stringify(expectedWarps.map(({ xRaw, yRaw, zRaw }) => ({ xRaw, yRaw, zRaw }))),
      'prop package warps records (5) match frozen warp placements');
  }
  {
    const t = tables.chainChompGate;
    const rec = t ? {
      xRaw: bank5.readInt16LE(t.offset), yRaw: bank5.readInt16LE(t.offset + 2),
      zRaw: bank5.readInt16LE(t.offset + 4), yawByte: bank5.readUInt8(t.offset + 6),
    } : null;
    check(JSON.stringify(rec) === JSON.stringify({ xRaw: -728, yRaw: 384, zRaw: 223, yawByte: 24 }) &&
      t && bank5.readUInt8(t.offset + 7) === 0 &&
      frozenGate && frozenGate.index === 89 && frozenGate.positionRawQ88.join(',') === '-728,384,223',
      'prop package chainChompGate record matches frozen placement 89');
  }
  {
    const t = tables.grateHalves;
    const decoded = [];
    for (let i = 0; t && i < 2; i++) {
      const off = t.offset + i * t.recordBytes;
      decoded.push({
        xRaw: bank5.readInt16LE(off), yRaw: bank5.readInt16LE(off + 2), zRaw: bank5.readInt16LE(off + 4),
        yawByte: bank5.readUInt8(off + 6),
      });
      if (bank5.readUInt8(off + 7) !== 0) decoded.push({ reservedNonZero: i });
    }
    check(JSON.stringify(decoded) === JSON.stringify(expectedHalves),
      'prop package grateHalves records (2) match derived halves');
  }
  {
    const slotOrder = [['treeLeft', 23], ['treeRight', 24], ['signBack', 25], ['signFront', 26]];
    let cursor = 0;
    let slotsOk = true;
    let treeTris = 0, signTris = 0;
    for (const [key, runtimeSlot] of slotOrder) {
      const s = propPackage.slots?.[key];
      if (!s || s.runtimeSlot !== runtimeSlot) { slotsOk = false; continue; }
      const tOff = s.geometryOffsets.vertexOffset + s.vertexCount * 6;
      const tAligned = tOff + (tOff % 2);
      const uOff = tAligned + s.triangleCount * 9;
      const uAligned = uOff + (uOff % 2);
      const end = uAligned + s.triangleCount * 12;
      if (s.geometryOffsets.vertexOffset !== cursor || s.geometryOffsets.triangleOffset !== tAligned ||
          s.geometryOffsets.uvOffset !== uAligned || end > propPackage.geometry.bytes) slotsOk = false;
      cursor = end;
      if (key.startsWith('tree')) treeTris += s.triangleCount; else signTris += s.triangleCount;
    }
    if (cursor !== propPackage.geometry.bytes || treeTris !== 2 || signTris !== 21) slotsOk = false;
    check(slotsOk, 'prop package geometry slots offsets/counts (trees 6v/2t, signs 19v/21t) fit geometry payload');
  }

  // Manifest props vs frozen placements/spec.
  const props = playManifest.props || {};
  check(JSON.stringify(props.bubble_trees?.placements) === JSON.stringify(expectedTrees) &&
    props.bubble_trees?.count === 17 && props.bubble_trees?.typeKey === 'BUBBLE_TREE' &&
    JSON.stringify(props.bubble_trees?.runtimeSlots) === JSON.stringify([23, 24]) &&
    props.bubble_trees?.billboard === true && props.bubble_trees?.model === 'bubbly_tree_geo' &&
    props.bubble_trees?.sourceTriangles === 2 && props.bubble_trees?.triangleCount === 2 &&
    props.bubble_trees?.vertexCount === 6,
    'manifest bubble_trees: 17 placements match frozen positions, slots 23/24, 2 tris/6 verts', {
      count: props.bubble_trees?.count, slots: props.bubble_trees?.runtimeSlots,
    });
  check(JSON.stringify(props.signposts?.placements) === JSON.stringify(expectedSigns) &&
    props.signposts?.count === 13 && props.signposts?.typeKey === 'SIGNPOST' &&
    JSON.stringify(props.signposts?.runtimeSlots) === JSON.stringify([25, 26]) &&
    props.signposts?.billboard === false && props.signposts?.model === 'wooden_signpost_geo' &&
    props.signposts?.geoScaleSource === 16384 && props.signposts?.geoScaleFactor === 0.25 &&
    props.signposts?.scale16 === 64 && props.signposts?.sourceTriangles === 21 &&
    props.signposts?.triangleCount === 21 && props.signposts?.vertexCount === 19,
    'manifest signposts: 13 placements match frozen positions/yaw, slots 25/26, scale16 64, 21 tris/19 verts', {
      count: props.signposts?.count, slots: props.signposts?.runtimeSlots,
    });
  check(JSON.stringify(props.warp_nodes?.placements) === JSON.stringify(expectedWarps) &&
    props.warp_nodes?.count === 5 && props.warp_nodes?.typeKey === 'WARP_NODE' &&
    props.warp_nodes?.runtimeSlot === 27 && props.warp_nodes?.visualOnly === true &&
    props.warp_nodes?.behaviorDeferred === true &&
    JSON.stringify(props.warp_nodes?.marker) === JSON.stringify({
      meshSlot: 27, color: [0, 220, 255], widthRaw: 32, heightRaw: 48, shape: 'billboard-quad',
    }) && JSON.stringify(WARP_MARKER.color) === JSON.stringify([0, 220, 255]) &&
    WARP_MARKER.widthRaw === 32 && WARP_MARKER.heightRaw === 48 && WARP_MARKER.shape === 'billboard-quad',
    'manifest warp_nodes: 5 placements match frozen nodes, slot 27 cyan 32x48 billboard marker', {
      count: props.warp_nodes?.count, marker: props.warp_nodes?.marker,
    });
  check(JSON.stringify(props.chain_chomp_gate?.placement) === JSON.stringify({
    placementIndex: 89, xRaw: -728, yRaw: 384, zRaw: 223, yawByte: 24,
  }) && props.chain_chomp_gate?.runtimeSlot === 22 && props.chain_chomp_gate?.mapSlot === 17 &&
    props.chain_chomp_gate?.visualOnly === true && props.chain_chomp_gate?.collision === false,
    'manifest chain_chomp_gate: slot 22 reuses map slot 17 at frozen placement 89', props.chain_chomp_gate);
  check(JSON.stringify(props.grate_door?.parent) === JSON.stringify({
    placementIndex: 91, xRaw: 1025, yRaw: 0, zRaw: -1534, yawByte: 238,
  }) && JSON.stringify(props.grate_door?.halves) === JSON.stringify(expectedHalves) &&
    props.grate_door?.runtimeSlot === 18 && props.grate_door?.mapSlot === 18 &&
    props.grate_door?.halfWidthSm64 === 320 && props.grate_door?.visualOnly === true &&
    props.grate_door?.collision === false,
    'manifest grate_door: slot 18 reuses map slot 18 at frozen placement 91 + 2 halves', props.grate_door?.halves);
  check(JSON.stringify(props.excluded) === '[]' && JSON.stringify(props.deferred) === JSON.stringify([
    'signpost_dialogs', 'tree_pole_collision', 'warp_teleport', 'grate_opening',
    'chain_chomp_gate_break', 'seesaw_tilt', 'particles',
  ]), 'manifest excluded/deferred props match Stage 7 Tier 1 scope', {
    excluded: props.excluded, deferred: props.deferred,
  });

  // Slot accounting.
  const slots = playManifest.slots || {};
  const slotEntries = slots.entries || [];
  const runtimeSlots = slotEntries.map((e) => e.runtimeSlot).sort((a, b) => a - b);
  check(slots.limit === 32 && slots.used === 30 && JSON.stringify(slots.free) === JSON.stringify([30, 31]) &&
    slotEntries.length === 30 && new Set(runtimeSlots).size === 30 &&
    runtimeSlots.every((s, i) => s === i) &&
    JSON.stringify(slots.map) === JSON.stringify(Array.from({ length: 17 }, (_, i) => i)) &&
    JSON.stringify(slots.playerModel) === JSON.stringify([17, 28]) &&
    JSON.stringify(slots.entityRuntime) === JSON.stringify([29]) &&
    JSON.stringify(slots.stage6Runtime) === JSON.stringify([17, 19, 20, 21]) &&
    JSON.stringify(slots.newProps) === JSON.stringify([18, 22, 23, 24, 25, 26, 27]),
    'slot table: 30/32 used (0..29 distinct), free 30..31, player model 17/28, new prop slots 18/22..27, entity runtime 29', {
      used: slots.used, free: slots.free, runtimeSlots,
    });
  {
    const slot17 = slotEntries.find((e) => e.runtimeSlot === 17);
    const slot28 = slotEntries.find((e) => e.runtimeSlot === 28);
    check(slot17?.kind === 'player-model-flat-mesh' && slot17?.model === 'mario_medium_poly_flat' &&
      /bank 7 player geometry/.test(slot17?.source || '') &&
      slot28?.kind === 'player-model-textured-mesh' && slot28?.model === 'mario_medium_poly_atlas' &&
      /bank 7 player geometry/.test(slot28?.source || '') && /bank 6 Mario atlas/.test(slot28?.source || ''),
      'slot entries 17/28 describe Mario flat + atlas player model meshes', { slot17, slot28 });
    const slot29 = slotEntries.find((e) => e.runtimeSlot === 29);
    check(slot29?.kind === 'entity-dynamic-slot' && slot29?.model === 'tier2_core_entities' &&
      /bank 9/.test(slot29?.source || '') && /bank 8/.test(slot29?.source || ''),
      'slot entry 29 describes Tier 2 entity-dynamic-slot (bank 9 geometry/tables + bank 8 textures)', slot29);
  }
  check(mapManifest.slots.filter((s) => s.model === 'bob_omb_battlefield_area1').every((ms) => {
    const entry = slotEntries.find((e) => e.runtimeSlot === ms.slot);
    return entry && entry.kind === 'map' && entry.model === ms.model;
  }), 'frozen map slot 0..16 descriptors unchanged in play slot table');
  check(JSON.stringify(Object.entries(PROP_SLOTS).sort(([a], [b]) => a.localeCompare(b))) ===
    JSON.stringify(Object.entries({
      chainChompGate: 22, grateDoor: 18, treeLeft: 23, treeRight: 24,
      signBack: 25, signFront: 26, warpMarker: 27,
    }).sort(([a], [b]) => a.localeCompare(b))),
    'PROP_SLOTS allocation matches manifest runtime slots', PROP_SLOTS);

  // Medium-poly Mario player manifest fields.
  {
    const flat = player.flat || {};
    const atlas = player.atlas || {};
    const fa = flat.addresses || {};
    const aa = atlas.addresses || {};
    const atlasTex = atlas.texture || {};
    const flatVBytes = flat.vertexCount * 6;
    const flatTBytes = flat.triangleCount * 9;
    const atlasVBytes = atlas.vertexCount * 6;
    const atlasTBytes = atlas.triangleCount * 9;
    const atlasUvBytes = atlas.triangleCount * 12;
    const byLightTotal = Object.values(player.counts?.byLightGroup || {}).reduce((a, b) => a + b, 0);
    const byTextureTotal = Object.values(player.counts?.byTexture || {}).reduce((a, b) => a + b, 0);
    check(player.placeholder === false && player.kind === 'mario-player-model' &&
      player.model === 'mario_medium_poly' && player.lod === 'medium_poly_body' &&
      player.facing === 'yaw' &&
      JSON.stringify(player.slots) === JSON.stringify([17, 28]) &&
      player.flatSlot === 17 && player.atlasSlot === 28 &&
      player.pose?.name === 'MARIO_ANIM_A_POSE' && player.pose?.boneCount === 20,
      'manifest player: medium-poly Mario (not placeholder), yaw facing, slots 17/28', {
        model: player.model, slots: player.slots, facing: player.facing,
      });
    check(flat.vertexCount === 270 && flat.triangleCount === 466 && flat.sourceTriangles === 466 &&
      fa.vertexOffset === 0 && fa.vertexBytes === flatVBytes && fa.triangleOffset === flatVBytes &&
      fa.triangleBytes === flatTBytes && fa.uvOffset === null && fa.uvBytes === 0 &&
      fa.endOffset === flatVBytes + flatTBytes &&
      atlas.vertexCount === 50 && atlas.triangleCount === 48 && atlas.sourceTriangles === 48 &&
      aa.vertexOffset === fa.endOffset && aa.vertexBytes === atlasVBytes &&
      aa.triangleOffset === aa.vertexOffset + atlasVBytes && aa.triangleBytes === atlasTBytes &&
      aa.uvOffset === aa.triangleOffset + atlasTBytes && aa.uvBytes === atlasUvBytes &&
      aa.endOffset === aa.uvOffset + atlasUvBytes &&
      aa.endOffset === player.geometryBankBytes &&
      player.counts?.untextured === flat.triangleCount &&
      player.counts?.textured === atlas.triangleCount &&
      player.counts?.totalSourceTriangles === flat.triangleCount + atlas.triangleCount &&
      byLightTotal === flat.triangleCount && byTextureTotal === atlas.triangleCount,
      'manifest player geometry: flat 270v/466t 0..5814 + atlas 50v/48t 5814..7122', {
        flatEnd: fa.endOffset, atlasEnd: aa.endOffset,
      });
    check(atlasTex.bank === 6 && atlasTex.offset === 0 && atlasTex.length === 8968 &&
      atlasTex.width === 128 && atlasTex.height === 64 &&
      atlasTex.headerByte0 === 131 && atlasTex.colorKey === 255 &&
      player.atlasTiles?.length === 5 &&
      JSON.stringify(player.atlasTiles.map((t) => t.symbol)) === JSON.stringify([
        'mario_texture_m_logo', 'mario_texture_eyes_front', 'mario_texture_hair_sideburn',
        'mario_texture_mustache', 'mario_texture_yellow_button',
      ]) &&
      JSON.stringify(player.boundsRaw) === JSON.stringify({ min: [-32, 0, -17], max: [32, 77, 23] }) &&
      player.textureBankBytes === atlasTex.length &&
      player.geometryBankBytes === aa.endOffset &&
      player.geometryBase === bases.playerGeomBase &&
      player.meshDataBase === bases.meshDataBase &&
      player.geometrySha256 === playManifest.bsrom?.bankHashes?.[7] &&
      player.textureSha256 === playManifest.bsrom?.bankHashes?.[6],
      'manifest player atlas/geometry metadata: bank 6 128x64 atlas 8968 B, bank 7 7122 B at 50176', {
        textureBankBytes: player.textureBankBytes, geometryBankBytes: player.geometryBankBytes,
        geometryBase: player.geometryBase,
      });
  }

  // Mesh blob (lift/cannon/warp marker) + player flat bank MESHDEF.
  {
    const layout = playManifest.meshes?.layout || [];
    const layoutBySlot = new Map(layout.map((e) => [e.slot, e]));
    const warpMarkerBytes = buildMarkerMesh(27, [0, 220, 255], 32, 48).bytes;
    const bmpMatch = /^bmp\(1, 8, ([\d, ]+)\)$/m.exec(playSource);
    const bmpBytes = bmpMatch ? Buffer.from(bmpMatch[1].split(',').map((v) => Number(v.trim()))) : Buffer.alloc(0);
    const layoutSlots = layout.map((e) => e.slot);
    check(playManifest.meshes?.totalBytes === 282 &&
      JSON.stringify(layoutSlots) === JSON.stringify([20, 21, 27]) &&
      layout.every((e) => e.address === bases.meshDataBase + e.byteOffset) &&
      layout.every((e, i) => e.byteOffset === (i ? layout[i - 1].byteOffset + layout[i - 1].bytes : 0)) &&
      layout.every((e) => e.bytes === e.vertexCount * 6 + e.triangleCount * 9) &&
      JSON.stringify(layout.map((e) => ({
        slot: e.slot, bytes: e.bytes, vertexCount: e.vertexCount, triangleCount: e.triangleCount,
      }))) === JSON.stringify([
        { slot: 20, bytes: 198, vertexCount: 9, triangleCount: 16 },
        { slot: 21, bytes: 42, vertexCount: 4, triangleCount: 2 },
        { slot: 27, bytes: 42, vertexCount: 4, triangleCount: 2 },
      ]),
      'mesh layout: 282 B embedded blob with slots 20,21,27 (lift 198 B, cannon 42 B, warp 42 B)', {
        totalBytes: playManifest.meshes?.totalBytes, slots: layoutSlots,
      });
    const warpEntry = layoutBySlot.get(27);
    check(bmpBytes.length === playManifest.meshes?.totalBytes &&
      bmpBytes.length === 282 &&
      warpEntry && warpEntry.byteOffset === 240 && warpEntry.bytes === 42 &&
      bmpBytes.subarray(warpEntry.byteOffset, warpEntry.byteOffset + warpEntry.bytes).equals(Buffer.from(warpMarkerBytes)) &&
      Buffer.from(compiled.bytes.subarray(compiled.bytes.length - bmpBytes.length)).equals(bmpBytes),
      'warp marker mesh bytes match buildMarkerMesh(27,[0,220,255],32,48) inside embedded blob',
      { warpMarkerBytes: warpMarkerBytes.length });
    const texDefRe = /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nwz = (\d+)u16\r?\ntmp = (\d+)u16\r?\nbslot = (\d+)\r?\ntexmeshdef\(bslot, rawX, rawY, rawZ, wx, wz, (\d+), tmp\)/g;
    const meshDefRe = /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nbslot = (\d+)\r?\nmeshdef\(bslot, rawX, rawY, rawZ, wx\)/g;
    const texDefs = [...playSource.matchAll(texDefRe)].map((m) => ({
      vertexAddr: Number(m[1]), vertexCount: Number(m[2]), triangleAddr: Number(m[3]),
      triangleCount: Number(m[4]), uvAddr: Number(m[5]), textureAddr: Number(m[6]),
      slot: Number(m[7]), textureBank: Number(m[8]),
    }));
    const meshDefs = [...playSource.matchAll(meshDefRe)].map((m) => ({
      vertexAddr: Number(m[1]), vertexCount: Number(m[2]), triangleAddr: Number(m[3]),
      triangleCount: Number(m[4]), slot: Number(m[5]),
    }));
    const expectedTexSlots = [...Array.from({ length: 17 }, (_, i) => i), 18, 19, 22, 23, 24, 25, 26, 28];
    const staticTexDefs = texDefs.filter((d) => d.slot !== 29);
    const entityTexDefs = texDefs.filter((d) => d.slot === 29);
    const entityKeys = (playManifest.entityTables?.list || []).map((t) => t.key);
    const entityBlocksByKey = new Map((playManifest.entityTextures?.blocks || []).map((b) => [b.key, b]));
    const entityLayouts = playManifest.entityGeometry?.layout || {};
    const atlasDef = texDefs.find((d) => d.slot === 28);
    const flatDef = meshDefs.find((d) => d.slot === 17);
    const embeddedDefs = meshDefs.filter((d) => d.slot !== 17);
    const flatGeo = player.flat || {};
    const flatAddr = flatGeo.addresses || {};
    const atlasGeo = player.atlas || {};
    const atlasAddr = atlasGeo.addresses || {};
    const atlasTex = atlasGeo.texture || {};
    check((playSource.match(/^meshdef\(/gm) || []).length === 4 &&
      (playSource.match(/^coldef\(/gm) || []).length === 2 &&
      (playSource.match(/^texmeshdef\(/gm) || []).length === 33 &&
      texDefs.length === 33 && meshDefs.length === 4 &&
      staticTexDefs.length === 25 &&
      JSON.stringify(staticTexDefs.map((d) => d.slot).sort((a, b) => a - b)) === JSON.stringify(expectedTexSlots) &&
      meshDefs.filter((d) => d.slot === 17).length === 1 &&
      embeddedDefs.length === 3 &&
      JSON.stringify(embeddedDefs.map((d) => d.slot).sort((a, b) => a - b)) === JSON.stringify([20, 21, 27]) &&
      embeddedDefs.every((d) => {
        const e = layoutBySlot.get(d.slot);
        return e && d.vertexAddr === e.address && d.vertexCount === e.vertexCount &&
          d.triangleAddr === e.address + e.vertexCount * 6 && d.triangleCount === e.triangleCount;
      }),
      'play script descriptor counts: 4 MESHDEF (3 embedded + 1 bank slot 17), 2 COLDEF, 25 static TEXMESHDEF + 8 entity rebinds', {
        meshdef: (playSource.match(/^meshdef\(/gm) || []).length,
        texmeshdef: (playSource.match(/^texmeshdef\(/gm) || []).length,
      });
    check(JSON.stringify(entityKeys) === JSON.stringify([
      'yellowCoin', 'redCoin', 'bobomb', 'goomba', 'breakableBox', 'oneUp', 'heart', 'star',
    ]) && entityTexDefs.length === 8 &&
      entityTexDefs.every((d, i) => {
        const key = entityKeys[i];
        const g = entityLayouts[key];
        const block = entityBlocksByKey.get(key);
        if (!g || !block) return false;
        return d.slot === 29 && d.textureBank === 8 &&
          d.vertexAddr === bases.entityDataBase + g.vertexOffset && d.vertexCount === g.vertexCount &&
          d.triangleAddr === bases.entityDataBase + g.triangleOffset && d.triangleCount === g.triangleCount &&
          d.uvAddr === bases.entityDataBase + g.uvOffset && d.textureAddr === block.offset;
      }),
      'play script has 8 runtime entity TEXMESHDEF rebind blocks (slot 29, bank 8, bank 9 geometry offsets)', {
        count: entityTexDefs.length,
        defs: entityTexDefs.map((d) => `${d.vertexAddr}/${d.triangleAddr}/${d.textureAddr}`),
      });
    check(flatDef && flatDef.vertexAddr === player.geometryBase + flatAddr.vertexOffset &&
      flatDef.vertexCount === flatGeo.vertexCount &&
      flatDef.triangleAddr === player.geometryBase + flatAddr.triangleOffset &&
      flatDef.triangleCount === flatGeo.triangleCount &&
      flatDef.vertexAddr === 51712 && flatDef.vertexCount === 270 &&
      flatDef.triangleAddr === 53332 && flatDef.triangleCount === 466,
      'play script slot 17 MESHDEF references bank 7 flat Mario geometry (51712: 270v/466t)', flatDef);
    check(atlasDef && atlasDef.vertexAddr === player.geometryBase + atlasAddr.vertexOffset &&
      atlasDef.vertexCount === atlasGeo.vertexCount &&
      atlasDef.triangleAddr === player.geometryBase + atlasAddr.triangleOffset &&
      atlasDef.triangleCount === atlasGeo.triangleCount &&
      atlasDef.uvAddr === player.geometryBase + atlasAddr.uvOffset &&
      atlasDef.textureBank === atlasTex.bank &&
      atlasDef.textureAddr === atlasTex.offset &&
      atlasDef.vertexAddr === 57526 && atlasDef.vertexCount === 50 &&
      atlasDef.triangleAddr === atlasDef.vertexAddr + atlasDef.vertexCount * 6 &&
      atlasDef.triangleAddr === 57826 && atlasDef.triangleCount === 48 &&
      atlasDef.uvAddr === 58258 && atlasDef.textureBank === 6 && atlasDef.textureAddr === 0,
      'play script slot 28 TEXMESHDEF references bank 7 atlas geometry + bank 6 texture (57526/57826/58258)', atlasDef);
  }

  // Script structure + bank loads + camera/sky/fog.
  check(playSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 2 + medium-poly Mario playable slice') &&
    (playSource.match(/^ramh16\(2048\)$/gm) || []).length === 1 &&
    (playSource.match(/^oclk\(1\)$/gm) || []).length === 1 &&
    (playSource.match(/^fps16\(30\)$/gm) || []).length === 1 &&
    (playSource.match(/^syn\(\)$/gm) || []).length === 1 &&
    (playSource.match(/^ext\(\)$/gm) || []).length === 1 &&
    (playSource.match(/^btn\(/gm) || []).length === 11 &&
    (playSource.match(/^out16\(/gm) || []).length === 16 &&
    (playSource.match(/^mesh\(/gm) || []).length === 35 &&
    (playSource.match(/^billb\(/gm) || []).length === 48,
    'play script header/loop/controls/telemetry/draw counts (Stage 7 Tier 2, 30 Hz, 11 btn, 16 OUT16, 35 mesh, 48 billb)', {
      btn: (playSource.match(/^btn\(/gm) || []).length,
      out16: (playSource.match(/^out16\(/gm) || []).length,
      mesh: (playSource.match(/^mesh\(/gm) || []).length,
      billb: (playSource.match(/^billb\(/gm) || []).length,
    });
  const bankLoadSpecs = [
    [1, budget.payloadBase, budget.payloadBytes],
    [2, budget.collisionBase, budget.collisionBytes],
    [3, budget.spawnBase, budget.spawnBytes],
    [5, budget.propBase, budget.propBytes],
    [7, bases.playerGeomBase, budget.playerGeomBytes],
    [9, bases.entityDataBase, budget.entityDataBytes],
  ];
  check(bankLoadSpecs.every(([bank, addr, len]) => playSource.includes([
    `romb(${bank})`, `rawY = ${addr}u16`, `rawZ = ${len}u16`, 'ipt16(ZERO, rawY, rawZ)',
  ].join('\n'))) && (playSource.match(/^romb\(/gm) || []).length === 6,
    'play script loads banks 1/2/3/5/7/9 at manifest RAM bases (bank 7 at 51712, bank 9 entity data at 58880)', bankLoadSpecs);
  check(playSource.includes('; --- P edge telemetry: exactly 8 OUT16 values ---') &&
    playSource.includes('; order: px, py, pz raw bits, camYaw, onGround, vy raw bits, respawns, groundH raw bits') &&
    playSource.includes('; --- I edge entity telemetry: exactly 8 OUT16 values ---') &&
    playSource.includes('; order: coins, redCoins, health, lives, invuln, stars, redStarCollected, redStarActive') &&
    JSON.stringify(playManifest.telemetry?.fields) === JSON.stringify(GAMEPLAY_TELEMETRY_FIELDS) &&
    playManifest.entityTelemetry?.key === ENTITY_TELEMETRY_KEY &&
    playManifest.entityTelemetry?.count === 8 &&
    JSON.stringify(playManifest.entityTelemetry?.fields) === JSON.stringify(GAMEPLAY_ENTITY_TELEMETRY_FIELDS),
    'telemetry protocol comments and manifest fields preserved (P 8 values + I 8 entity values)');
  {
    const entityTableBase = bases.entityDataBase + (playManifest.entityGeometry?.tableOffset ?? 0);
    const tableList = playManifest.entityTables?.list || [];
    const loopsOk = tableList.length === 8 && tableList.every((t) => {
      const entPtr = entityTableBase + t.offset;
      const entEnd = entPtr + t.bytes;
      const entSt = bases.entityStateBase + t.stateOffset;
      return playSource.includes(`entPtr = ${entPtr}u16\nentEnd = ${entEnd}u16\nentSt = ${entSt}u16\nloc:ent_${t.key}_loop`) &&
        playSource.includes(`loc:ent_${t.key}_next`) && playSource.includes(`loc:ent_${t.key}_draw`);
    });
    check(loopsOk &&
      ['reset_player', 'probe_floor_all', 'read_entity_record', 'check_entity_overlap']
        .every((name) => playSource.includes(`loc:${name}`)) &&
      playSource.includes('btn(73, kent)') &&
      playSource.includes('rawX = 3000u16\nrawY = 500u16\nrawZ = 1200u16\nwx = 44u16\nwz = 100u16') &&
      playSource.includes('eql(redCnt, 8, to:ent_redCoin_star_on)') &&
      playSource.includes('redStarOn = 1'),
      'play script contains 8 entity loops, 4 shared subroutines, I key, and hidden red-coin star 3000/500/1200 (44/100)', {
        tables: tableList.map((t) => `${t.key}:${t.count}`),
      });
  }

  // Unrolled draw groups and coordinates.
  const playGroups = parsePropGroups(playSource);
  const expectedGateGrateDraws = [
    { kind: 'mesh', slot: 22, xRaw: -728, yRaw: 384, zRaw: 223, yaw: 24, pitch: 0, roll: 0, scale: 256 },
    { kind: 'mesh', slot: 18, xRaw: 880, yRaw: 0, zRaw: -1602, yaw: 110, pitch: 0, roll: 0, scale: 256 },
    { kind: 'mesh', slot: 18, xRaw: 1170, yRaw: 0, zRaw: -1467, yaw: 238, pitch: 0, roll: 0, scale: 256 },
  ];
  const expectedSignDraws = expectedSigns.flatMap((p) => [
    { kind: 'mesh', slot: 25, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, yaw: p.yawByte, pitch: 0, roll: 0, scale: 64 },
    { kind: 'mesh', slot: 26, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, yaw: p.yawByte, pitch: 0, roll: 0, scale: 64 },
  ]);
  const expectedTreeDraws = expectedTrees.flatMap((p) => [
    { kind: 'billb', slot: 23, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, scale: 256 },
    { kind: 'billb', slot: 24, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, scale: 256 },
  ]);
  const expectedWarpDraws = expectedWarps.map((p) => ({
    kind: 'billb', slot: 27, xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw, scale: 256,
  }));
  check(JSON.stringify([...playGroups.keys()]) === JSON.stringify(PROP_GROUP_ORDER) &&
    PROP_GROUP_ORDER.every((name) => playGroups.get(name)?.draws.length === PROP_GROUP_COUNTS[name] &&
      playGroups.get(name)?.draws.every((d) => d.kind === PROP_GROUP_KINDS[name])),
    'play script prop groups: gate_grate 3, signposts 26, trees 34, warp_nodes 5', {
      groups: Object.fromEntries([...playGroups.entries()].map(([k, v]) => [k, v.draws.length])),
    });
  check(JSON.stringify(playGroups.get('gate_grate')?.draws) === JSON.stringify(expectedGateGrateDraws) &&
    JSON.stringify(playGroups.get('signposts')?.draws) === JSON.stringify(expectedSignDraws) &&
    JSON.stringify(playGroups.get('trees')?.draws) === JSON.stringify(expectedTreeDraws) &&
    JSON.stringify(playGroups.get('warp_nodes')?.draws) === JSON.stringify(expectedWarpDraws),
    'play script literal draw coordinates/yaw/scale match frozen manifest placements for every prop');
  const playerMeshDraw = 'mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)';
  check(playSource.includes('bslot = 0\ntmp8 = 17\nloc:draw_map_loop\nmesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)') &&
    playSource.includes('rawX = 1151u16\nrawY = 359u16\nrawZ = 512u16\nbslot = 19\nsgn = 224') &&
    playSource.includes('bslot = 20\nmesh(bslot, rawX, rawY, rawZ, 0, 0, 0, SCALE256)') &&
    playSource.includes('bslot = 21\n') &&
    playSource.includes(`sgn = faceYaw\nflag = 0\ntmp8 = 0\nbslot = 17\n${playerMeshDraw}`) &&
    playSource.includes(`sgn = faceYaw\nflag = 0\ntmp8 = 0\nbslot = 28\n${playerMeshDraw}`) &&
    !playSource.includes('bslot = 17\nbillb('),
    'play script still draws map loop, seesaw, lift, cannon marker and Mario via MESH slots 17/28 with faceYaw');

  // Props overview script (blob-free; draws map + seesaw + gate/grate/signs/trees).
  const viewGroups = parsePropGroups(viewSource);
  check(viewSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 1 props overview render') &&
    (viewSource.match(/^syn\(\)$/gm) || []).length === 1 &&
    (viewSource.match(/^ext\(\)$/gm) || []).length === 1 &&
    (viewSource.match(/^btn\(/gm) || []).length === 0 &&
    (viewSource.match(/^(coldef|colfloor|colwall)\(/gm) || []).length === 0,
    'props view script compiles/runs static (no btn/physics), one syn + ext');
  check(viewSource.includes('rgb(119, 158, 253)') &&
    viewSource.includes('scene(0, 3072, 6144, 128, 238, 65)') &&
    viewSource.includes('fog(160, 160, 160, 2149, 15000)'),
    'props view uses Stage 3 overview camera/sky/fog');
  check(viewSource.includes(`romb(5)\nrawY = ${budget.propBase}u16\nrawZ = ${budget.propBytes}u16\nipt16(ZERO, rawY, rawZ)`) &&
    viewSource.includes(`romb(1)\nrawY = ${budget.payloadBase}u16\nrawZ = ${budget.payloadBytes}u16\nipt16(ZERO, rawY, rawZ)`) &&
    (viewSource.match(/^texmeshdef\(/gm) || []).length === 24,
    'props view loads banks 1/5 at manifest bases with 24 TEXMESHDEF descriptors');
  check((viewSource.match(/^meshdef\(/gm) || []).length === 0 &&
    !/^bmp\(/m.test(viewSource) && !viewSource.includes('prop group: warp_nodes') &&
    (viewSource.match(/^mesh\(/gm) || []).length === 31 &&
    (viewSource.match(/^billb\(/gm) || []).length === 34,
    'props view is blob-free and omits warp group (31 mesh + 34 billb draw lines)', {
      mesh: (viewSource.match(/^mesh\(/gm) || []).length,
      billb: (viewSource.match(/^billb\(/gm) || []).length,
    });
  check(JSON.stringify([...viewGroups.keys()]) === JSON.stringify(VIEW_PROP_GROUP_ORDER) &&
    VIEW_PROP_GROUP_ORDER.every((name) => viewGroups.get(name)?.draws.length === PROP_GROUP_COUNTS[name] &&
      JSON.stringify(viewGroups.get(name)?.draws) === JSON.stringify(playGroups.get(name)?.draws)),
    'props view prop groups (gate_grate 3, signposts 26, trees 34) match play draws/coordinates');

  // Warp marker close-up script: embedded slot-27 mesh + warp_nodes group only.
  const warpGroups = parsePropGroups(warpViewSource);
  const warpMarkerBytes = buildMarkerMesh(27, [0, 220, 255], 32, 48).bytes;
  check(warpViewSource.startsWith('; Bob-omb Battlefield Stage 7 Tier 1 warp node marker close-up') &&
    (warpViewSource.match(/^ramh16\(2048\)$/gm) || []).length === 1 &&
    (warpViewSource.match(/^oclk\(1\)$/gm) || []).length === 1 &&
    (warpViewSource.match(/^fps16\(30\)$/gm) || []).length === 1 &&
    (warpViewSource.match(/^syn\(\)$/gm) || []).length === 1 &&
    (warpViewSource.match(/^ext\(\)$/gm) || []).length === 1 &&
    (warpViewSource.match(/^btn\(/gm) || []).length === 0,
    'props warp view static header: Stage 7 title, one syn/ext, no btn');
  check((warpViewSource.match(/^romb\(/gm) || []).length === 0 &&
    (warpViewSource.match(/^ipt16\(/gm) || []).length === 0 &&
    (warpViewSource.match(/^texmeshdef\(/gm) || []).length === 0 &&
    (warpViewSource.match(/^mesh\(/gm) || []).length === 0 &&
    (warpViewSource.match(/^(coldef|colfloor|colwall)\(/gm) || []).length === 0,
    'props warp view loads no banks and draws no map/seesaw meshes');
  check(warpViewSource.includes('rgb(119, 158, 253)') &&
    warpViewSource.includes('scene(3279, 500, 2832, 0, 0, 65)') &&
    warpViewSource.includes('fog(160, 160, 160, 2149, 15000)'),
    'props warp view uses close-up warp 0A camera, sky and fog');
  check(JSON.stringify([...warpGroups.keys()]) === JSON.stringify(['warp_nodes']) &&
    warpGroups.get('warp_nodes')?.draws.length === 5 &&
    JSON.stringify(warpGroups.get('warp_nodes')?.draws) === JSON.stringify(expectedWarpDraws) &&
    (warpViewSource.match(/^billb\(/gm) || []).length === 5,
    'props warp view contains only warp_nodes group (5 billb draws at frozen warp placements)');
  {
    const warpMeshDefs = [...warpViewSource.matchAll(
      /rawX = (\d+)u16\r?\nrawY = (\d+)u16\r?\nrawZ = (\d+)u16\r?\nwx = (\d+)u16\r?\nbslot = (\d+)\r?\nmeshdef\(bslot, rawX, rawY, rawZ, wx\)/g
    )].map((m) => ({ slot: Number(m[5]), address: Number(m[1]) }));
    const warpBmp = /^bmp\(1, 8, ([\d, ]+)\)$/m.exec(warpViewSource);
    const warpBmpBytes = warpBmp ? Buffer.from(warpBmp[1].split(',').map((v) => Number(v.trim()))) : Buffer.alloc(0);
    check(warpMeshDefs.length === 1 && warpMeshDefs[0].slot === 27 &&
      warpMeshDefs[0].address === warpViewCompiled.bytes.length - warpMarkerBytes.length &&
      warpBmpBytes.length === 42 && warpBmpBytes.equals(Buffer.from(warpMarkerBytes)) &&
      Buffer.from(warpViewCompiled.bytes.subarray(warpViewCompiled.bytes.length - warpMarkerBytes.length))
        .equals(Buffer.from(warpMarkerBytes)),
      'props warp view embeds slot-27 warp marker mesh (42 B) as trailing BMP blob', {
        compiledBytes: warpViewCompiled.bytes.length, address: warpMeshDefs[0]?.address,
      });
  }

  const staticChecksCount = checks.length;
  const report = {
    schema: 'bssembler-bobomb-stage7-verify',
    version: 1,
    generator: 'tools/verify-bobomb-props.mjs',
    url: opts.url,
    files: {
      play: 'bobomb_play.bs',
      manifest: DEFAULT_PLAY_MANIFEST,
      reachability: DEFAULT_REACHABILITY_FILE,
      bsrom: 'bobomb_play.bsrom',
      propsView: 'bobomb_props_view.bs',
      propsWarpView: 'bobomb_props_warp_view.bs',
      mapManifestSha256: EXPECTED.mapManifestSha256,
      mapBsromSha256: EXPECTED.mapBsromSha256,
      playSha256: playScriptSha,
      playCompiledSha256: playCompiledSha,
      bsromSha256: bsromSha,
      propsViewSha256: viewSha,
      propsWarpViewSha256: warpViewSha,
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
        console.error(`FAIL bobomb props (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS bobomb props (${checks.length} checks${skipped.length ? `, ${skipped.length} skipped` : ''})`);
        if (report.live.propsView) {
          console.log(`  props view hash ${report.live.propsView.hash}`);
          console.log(`  play spawn hash ${report.live.play?.hash ?? ''}`);
          console.log(`  warp view hash  ${report.live.warpView?.hash ?? ''}`);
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
    const msg = 'SKIP bobomb props verification (no local Chrome/Chromium executable for live harness)';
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

    const captureSceneStats = async (arg) => harness.evaluate(async (a) => {
      const H = window.__bssHarness;
      const data = H.readLogical();
      if (a.storeKey) window[a.storeKey] = new Uint8ClampedArray(data);
      const sky = a.skyColor;
      const pl = a.playerColor || null;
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
          if (pl && r === pl[0] && g === pl[1] && b === pl[2]) {
            playerPixels++;
            if (x < minx) minx = x; if (x > maxx) maxx = x;
            if (y < miny) miny = y; if (y > maxy) maxy = y;
          }
        }
      }
      const topColors = [...colors.entries()].sort((p, q) => q[1] - p[1]).slice(0, 6);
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
        playerPixels, playerBbox: playerPixels ? [minx, miny, maxx, maxy] : null,
        topColors, corners, hash,
      };
    }, arg);
    const diffStored = async (storeKey) => harness.evaluate((key) =>
      window.__bssHarness.diffInfo(window[key], window.__bssHarness.readLogical()), storeKey);
    const skyColor = [119, 158, 253];

    // ---- live: props overview render ----
    const viewRun = await harness.runSource(viewSource, { minFps: 24, settleMs: 900, readLog: false });
    check(!viewRun.compileError && !viewRun.state.err, 'props view compiles/runs without errors', viewRun.compileError || viewRun.state.err || undefined);
    check(viewRun.state.run === 'RUNNING', 'props view emulator is RUNNING', viewRun.state.run);
    check(viewRun.state.popupHidden === false, 'props view emulator popup visible', viewRun.state.popupHidden);
    check(String(viewRun.state.ram) === '2048', 'props view RAM rows 2048 (64 KB)', viewRun.state.ram);
    const viewFps = Number(viewRun.state.fps);
    check(Number.isFinite(viewFps) && viewFps >= 24, 'props view render FPS >= 24', viewRun.state.fps);
    const viewStats = await captureSceneStats({
      storeKey: '__bssStage7ViewData', skyColor,
    });
    const viewPng = await harness.captureLogicalPng();
    const viewPngInfo = pngInfo(viewPng, 'stage7 props view');
    check(viewPngInfo.width === 256 && viewPngInfo.height === 256, 'props view PNG is 256x256 logical', viewPngInfo);
    const skyKey = skyColor.join(',');
    check(['topLeft', 'topRight', 'bottomLeft', 'bottomRight'].every((k) => {
      const r = viewStats.corners[k];
      return r.unique === 1 && r.sky === r.n && r.top[0][0] === skyKey;
    }), 'props view corners are flat sky color 119,158,253', {
      topLeft: viewStats.corners.topLeft.top[0][0], centerNonSky: viewStats.corners.center.nonSky,
    });
    check(viewStats.nonSky > LIVE_THRESHOLDS.viewNonSkyMin, 'props view has substantial non-sky map+prop geometry (>1000 px)', {
      nonSky: viewStats.nonSky, skyPixels: viewStats.skyPixels,
    });
    check(viewStats.uniqueColors >= LIVE_THRESHOLDS.viewUniqueColorsMin, 'props view has >= 8 unique colors', {
      uniqueColors: viewStats.uniqueColors,
    });
    check(!!viewStats.hash && viewStats.hash.length === 64, 'props view screenshot SHA-256 recorded', viewStats.hash);

    const viewVariants = {};
    for (const [groupName, threshold] of [
      ['gate_grate', LIVE_THRESHOLDS.viewGateGrateChangedMin],
      ['signposts', LIVE_THRESHOLDS.viewSignpostsChangedMin],
      ['trees', LIVE_THRESHOLDS.viewTreesChangedMin],
    ]) {
      const stripped = stripPropGroup(viewSource, groupName);
      const vrun = await harness.runSource(stripped, { minFps: 24, settleMs: 850, readLog: false });
      check(!vrun.compileError && !vrun.state.err, `props view variant without ${groupName} compiles/runs`, vrun.compileError || vrun.state.err || undefined);
      if (!vrun.compileError && !vrun.state.err) {
        const diff = await diffStored('__bssStage7ViewData');
        viewVariants[groupName] = diff;
        check(diff.n > threshold, `props view ${groupName} draw group renders (removing it changes > ${threshold} px)`, diff);
      }
    }

    // ---- live: playable slice ----
    const driver = new PlayPageDriver(harness);
    const stateOf = async () => {
      const st = await harness.readState();
      st.binaryBytes = await harness.evaluate(() =>
        document.getElementById('binary-code').value.replace(/[^01]/g, '').length / 8);
      return st;
    };
    const playRun = await harness.runSource(playSource, { minFps: 24, settleMs: 900, readLog: false });
    driver.resetLogCursor();
    await driver.newLogValues();
    await harness.blurActive();
    let st = await stateOf();
    check(!playRun.compileError && !st.err, 'play program compiles without errors', playRun.compileError || st.err || undefined);
    check(st.run === 'RUNNING', 'play emulator is RUNNING', st.run);
    check(st.popupHidden === false, 'play emulator popup visible', st.popupHidden);
    check(String(st.ram) === '2048', 'play RAM rows 2048 (64 KB)', st.ram);
    check(st.active === 'BODY' || st.active === 'BODY#', 'activeElement BODY before keyboard input', { active: st.active });
    check(st.binaryBytes === playManifest.script.compiledBytes, 'live compiled play binary bytes match manifest', {
      live: st.binaryBytes, manifest: playManifest.script.compiledBytes,
    });
    let fps = Number(st.fps);
    const fpsSamples = [fps];
    for (let i = 0; i < 4 && !(fps >= 27 && fps <= 35); i++) {
      await sleep(600);
      const s2 = await stateOf();
      if (s2.run === 'RUNNING') st = s2;
      fps = Number(st.fps);
      fpsSamples.push(fps);
    }
    check(Number.isFinite(fps) && fps >= 27 && fps <= 35, 'settled play screen-fps within 27..35 (30 Hz target)', {
      fps: st.fps, samples: fpsSamples,
    });

    const initialTelemetry = await driver.telemetry();
    const spawn = playManifest.spawn?.positionRawQ88 || [3279, 0, 3232];
    const spawnYaw = playManifest.spawn?.yawByte ?? 160;
    check(initialTelemetry.ok && initialTelemetry.emittedCount === 8 && initialTelemetry.raw.length === 8,
      'initial P edge emits exactly 8 OUT16 telemetry values', {
        emittedCount: initialTelemetry.emittedCount, raw: initialTelemetry.raw,
      });
    check(initialTelemetry.ok && Math.abs(initialTelemetry.xRaw - spawn[0]) <= 4 &&
      Math.abs(initialTelemetry.yRaw - spawn[1]) <= 3 && Math.abs(initialTelemetry.zRaw - spawn[2]) <= 4,
      'spawn telemetry matches manifest spawn record [3279, 0, 3232]', initialTelemetry.ok ? {
        xRaw: initialTelemetry.xRaw, yRaw: initialTelemetry.yRaw, zRaw: initialTelemetry.zRaw,
      } : initialTelemetry);
    check(initialTelemetry.ok && initialTelemetry.camYaw === (spawnYaw & 255) &&
      initialTelemetry.onGround === 1 && initialTelemetry.vyRaw === 0 && initialTelemetry.respawns === 0 &&
      Math.abs(initialTelemetry.groundHRaw - spawn[1]) <= 3,
      'spawn grounded (yaw 160, onGround 1, vy 0, respawns 0, groundH 0)', initialTelemetry.ok ? {
        camYaw: initialTelemetry.camYaw, onGround: initialTelemetry.onGround, vy: initialTelemetry.vyRaw,
        respawns: initialTelemetry.respawns, groundH: initialTelemetry.groundHRaw,
      } : initialTelemetry);

    const playStats = await captureSceneStats({
      storeKey: '__bssStage7PlayData', skyColor,
    });
    const playPng = await harness.captureLogicalPng();
    const playPngInfo = pngInfo(playPng, 'stage7 play spawn');
    check(playPngInfo.width === 256 && playPngInfo.height === 256, 'play spawn PNG is 256x256 logical', playPngInfo);
    check(playStats.nonSky > LIVE_THRESHOLDS.playNonSkyMin, 'play spawn view has substantial non-sky map geometry (>1000 px)', {
      nonSky: playStats.nonSky, skyPixels: playStats.skyPixels,
    });
    check(playStats.uniqueColors >= LIVE_THRESHOLDS.playUniqueColorsMin, 'play spawn view has >= 8 unique colors (map+props)', {
      uniqueColors: playStats.uniqueColors, topColors: playStats.topColors,
    });
    check(!!playStats.hash && playStats.hash.length === 64, 'play spawn screenshot SHA-256 recorded', playStats.hash);

    let playPlayerModel = null;
    {
      const variantSource = stripPlayerDraws(playSource);
      const vrun = await harness.runSource(variantSource, { minFps: 24, settleMs: 850, readLog: false });
      check(!vrun.compileError && !vrun.state.err, 'play variant without player MESH draws (slots 17/28) compiles/runs', vrun.compileError || vrun.state.err || undefined);
      if (!vrun.compileError && !vrun.state.err) {
        const diff = await diffStored('__bssStage7PlayData');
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
        }, { key: '__bssStage7PlayData', bbox: diff.bbox });
        playPlayerModel = { diff, colors };
        check(diff.n > LIVE_THRESHOLDS.playPlayerChangedMin,
          `play spawn renders medium-poly Mario model (removing slots 17/28 draws changes > ${LIVE_THRESHOLDS.playPlayerChangedMin} px)`, diff);
        check(colors.red > LIVE_THRESHOLDS.playPlayerRedMin &&
          colors.blue > LIVE_THRESHOLDS.playPlayerBlueMin &&
          colors.brown > LIVE_THRESHOLDS.playPlayerBrownMin,
          'Mario player pixels include red/blue/brown signature colors', {
            colors,
            mins: {
              red: LIVE_THRESHOLDS.playPlayerRedMin,
              blue: LIVE_THRESHOLDS.playPlayerBlueMin,
              brown: LIVE_THRESHOLDS.playPlayerBrownMin,
            },
          });
      }
    }

    // ---- live: warp node marker close-up view (slot 27) ----
    const warpColor = [0, 220, 255];
    const warpRun = await harness.runSource(warpViewSource, { minFps: 24, settleMs: 900, readLog: false });
    check(!warpRun.compileError && !warpRun.state.err, 'props warp view compiles/runs without errors', warpRun.compileError || warpRun.state.err || undefined);
    check(warpRun.state.run === 'RUNNING', 'props warp view emulator is RUNNING', warpRun.state.run);
    check(warpRun.state.popupHidden === false, 'props warp view popup visible', warpRun.state.popupHidden);
    check(String(warpRun.state.ram) === '2048', 'props warp view RAM rows 2048 (64 KB)', warpRun.state.ram);
    const warpStats = await captureSceneStats({
      storeKey: '__bssStage7WarpData', skyColor, playerColor: warpColor,
    });
    const warpPng = await harness.captureLogicalPng();
    const warpPngInfo = pngInfo(warpPng, 'stage7 warp view');
    check(warpPngInfo.width === 256 && warpPngInfo.height === 256, 'warp view PNG is 256x256 logical', warpPngInfo);
    check(warpStats.playerPixels > LIVE_THRESHOLDS.warpCyanPixelsMin,
      `warp close-up baseline shows > ${LIVE_THRESHOLDS.warpCyanPixelsMin} cyan (0,220,255) marker pixels`, {
        cyanPixels: warpStats.playerPixels, bbox: warpStats.playerBbox,
      });
    check(!!warpStats.hash && warpStats.hash.length === 64, 'warp view screenshot SHA-256 recorded', warpStats.hash);

    const warpVariants = {};
    {
      const variantSource = stripWarpMarkerView(warpViewSource);
      const vrun = await harness.runSource(variantSource, { minFps: 24, settleMs: 850, readLog: false });
      check(!vrun.compileError && !vrun.state.err, 'warp view variant without marker/meshdef/BMP compiles/runs', vrun.compileError || vrun.state.err || undefined);
      if (!vrun.compileError && !vrun.state.err) {
        const diff = await diffStored('__bssStage7WarpData');
        const variantStats = await captureSceneStats({
          storeKey: null, skyColor, playerColor: warpColor,
        });
        warpVariants.marker_removed = { ...diff, nonSky: variantStats.nonSky, cyanPixels: variantStats.playerPixels };
        check(diff.n > LIVE_THRESHOLDS.warpChangedMin,
          `removing warp marker draws/meshdef/BMP changes > ${LIVE_THRESHOLDS.warpChangedMin} px`, diff);
        check(variantStats.nonSky === 0 && variantStats.playerPixels === 0,
          'warp view variant collapses to pure sky (0 non-sky / 0 cyan pixels)', {
            nonSky: variantStats.nonSky, cyanPixels: variantStats.playerPixels,
          });
      }
    }

    report.live = {
      propsView: {
        hash: viewStats.hash,
        stats: {
          nonSky: viewStats.nonSky, skyPixels: viewStats.skyPixels,
          uniqueColors: viewStats.uniqueColors, topColors: viewStats.topColors,
        },
        corners: viewStats.corners,
        variants: viewVariants,
        png: { file: 'stage7-props-view.png', width: viewPngInfo.width, height: viewPngInfo.height, bytes: viewPngInfo.bytes },
      },
      play: {
        hash: playStats.hash,
        stats: {
          nonSky: playStats.nonSky, skyPixels: playStats.skyPixels,
          uniqueColors: playStats.uniqueColors, topColors: playStats.topColors,
        },
        playerModel: playPlayerModel,
        fps: st.fps,
        telemetry: initialTelemetry.ok ? {
          xRaw: initialTelemetry.xRaw, yRaw: initialTelemetry.yRaw, zRaw: initialTelemetry.zRaw,
          camYaw: initialTelemetry.camYaw, onGround: initialTelemetry.onGround,
          vyRaw: initialTelemetry.vyRaw, respawns: initialTelemetry.respawns,
          groundHRaw: initialTelemetry.groundHRaw,
        } : initialTelemetry,
        png: { file: 'stage7-play-spawn.png', width: playPngInfo.width, height: playPngInfo.height, bytes: playPngInfo.bytes },
      },
      warpView: {
        hash: warpStats.hash,
        stats: {
          nonSky: warpStats.nonSky, skyPixels: warpStats.skyPixels,
          uniqueColors: warpStats.uniqueColors,
          cyanPixels: warpStats.playerPixels, cyanBbox: warpStats.playerBbox,
          topColors: warpStats.topColors,
        },
        variants: warpVariants,
        png: { file: 'stage7-warp-view.png', width: warpPngInfo.width, height: warpPngInfo.height, bytes: warpPngInfo.bytes },
      },
    };

    const failures = syncReportChecks();
    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, 'stage7-props-view.png'), viewPng);
      fs.writeFileSync(path.join(opts.out, 'stage7-play-spawn.png'), playPng);
      fs.writeFileSync(path.join(opts.out, 'stage7-warp-view.png'), warpPng);
      fs.writeFileSync(path.join(opts.out, 'stage7-verification.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL bobomb props: ' + (err && err.stack ? err.stack : err));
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
