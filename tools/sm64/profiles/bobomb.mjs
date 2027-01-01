// Bob-omb Battlefield profile for the generic SM64 course toolkit.
// Bob-omb-specific world metadata, placements, collision/spawn exports and the
// Stage 6 playable WIP live here; generic asset/decomp/geometry/encoder helpers
// come from tools/sm64/*.mjs.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { assembleBscript } from '../../../meshEditor/exporter.js';
import {
  buildPlayProgram,
  PLAYER_SLOT,
  PLAYER_MESH_BYTES,
  PLAY_PHYSICS_DEFAULTS,
} from '../../bombomb-play-program.mjs';
import * as Const from '../constants.mjs';
import * as Util from '../util.mjs';
import * as Assets from '../assets.mjs';
import * as Decomp from '../decomp.mjs';
import * as Geometry from '../geometry.mjs';
import * as Encoders from '../encoders.mjs';
import * as Manifest from '../manifest.mjs';
import { projectSm64Point, cameraViewForProjection } from '../convert.mjs';

const {
  EXPECTED_ROM_SHA1, EXPECTED_ROM_SIZE, RAM_ROWS, RAM_BYTES, RUNTIME_RESERVE_BYTES,
  MAX_SLOTS, ROM_BANK_SIZE, COLLISION_MAGIC, COLLISION_VERSION, COLLISION_TRAILER,
  COLLISION_HEADER_BYTES, COLLISION_DIR_ENTRY_BYTES, COLLISION_VERTEX_BYTES,
  COLLISION_TRIANGLE_BYTES, COLLISION_QUANTIZATION, COLLISION_FLAGS, COLLISION_GRID,
  SPAWN_MAGIC, SPAWN_VERSION, SPAWN_TRAILER, SPAWN_HEADER_BYTES, SPAWN_RECORD_BYTES,
  SPAWN_RECORD_FIELDS,
} = Const;
const { sha256, align256, formatAddr, readText, countSourceMatches } = Util;
const {
  parseAssetsJson, loadMio0Cache, verifyRom, extractSkyboxImage, sm64FogToBssembler,
} = Assets;
const {
  stripComments, parseTextureIncludes, parseSurfaceTerrainDefines, parseCollisionSource,
  stripCommentsKeepSpace, parseDefineMacros, parseEnumConstants, evalCInteger,
  makeIntegerResolver, parseMacroPresetTable, parseCallLine, num, splitTopLevelArgs,
} = Decomp;
const {
  readModelFromFiles, collectExcludedMaterialInfo, assignSlots, isExcludedDraw,
  buildTextureModels, buildSlotGeometry, packGeometryPayload, buildModelSummary,
  quantizeQ88, quantizeMirroredXQ88, mirrorYawByte,
} = Geometry;
const {
  buildCollisionPackage, decodeCollisionPackage, buildSpawnPackage, decodeSpawnPackage,
  writeBsrom,
} = Encoders;
const { cameraView, assetSourceHashes } = Manifest;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require = createRequire(import.meta.url);
const Collision = require(path.join(ROOT, 'src', 'engine', 'collision.js'));

export {
  EXPECTED_ROM_SHA1, EXPECTED_ROM_SIZE, RAM_ROWS, RAM_BYTES, RUNTIME_RESERVE_BYTES,
  MAX_SLOTS, ROM_BANK_SIZE, COLLISION_MAGIC, COLLISION_VERSION, COLLISION_TRAILER,
  COLLISION_HEADER_BYTES, COLLISION_DIR_ENTRY_BYTES, COLLISION_VERTEX_BYTES,
  COLLISION_TRIANGLE_BYTES, COLLISION_QUANTIZATION, COLLISION_FLAGS, COLLISION_GRID,
  SPAWN_MAGIC, SPAWN_VERSION, SPAWN_TRAILER, SPAWN_HEADER_BYTES, SPAWN_RECORD_BYTES,
  SPAWN_RECORD_FIELDS,
};

export const DEFAULT_DECOMP = 'J:/thesloppening/sm64-master';
export const DEFAULT_ROM = path.join(DEFAULT_DECOMP, 'Super Mario 64 (USA).z64');
export const DEFAULT_OUT = path.join(ROOT, 'bobomb-assets');

export const MAP_MODEL = 'bob_omb_battlefield_area1';
export const PROP_MODELS = ['chain_chomp_gate', 'grate_door', 'seesaw_platform'];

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

// Versioned handedness correction (v2): SM64 right-handed world X is mirrored
// after quantization, yaw bytes are negated, winding and collision triangles
// are reversed, and fixed cameras are mirrored (x -> -x, yaw -> -yaw) so the
// left-handed Bssembler projection matches the original SM64 view.
function sourceYawToByte(deg) {
  return Math.round((deg * 256) / 360) & 255;
}
function mirroredYawToByte(deg) {
  return mirrorYawByte(sourceYawToByte(deg));
}
function rawQ88FromSm64(x, y, z) {
  return [quantizeMirroredXQ88(x), quantizeQ88(y), quantizeQ88(z)];
}

export const MARKER_CAMERA = Object.freeze({
  name: 'markers',
  x: 0, y: 12, z: 24,
  yaw: 128, pitch: 238, fov: 85,
});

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

export const COLLISION_PROBE_CASES = Object.freeze([
  Object.freeze({ name: 'spawn', kind: 'floor', datasetId: 0, inputs: Object.freeze({ x: 3279, y: 0, z: 3232 }) }),
  Object.freeze({ name: 'mountain', kind: 'floor', datasetId: 0, inputs: Object.freeze({ x: -818, y: 2150, z: -2783 }) }),
  Object.freeze({ name: 'fortress', kind: 'floor', datasetId: 0, inputs: Object.freeze({ x: 1200, y: 750, z: -2500 }) }),
  Object.freeze({ name: 'seesaw', kind: 'floor', datasetId: 4, inputs: Object.freeze({ x: 1151, y: 500, z: 512 }) }),
  Object.freeze({ name: 'bridge', kind: 'floor', datasetId: 4, inputs: Object.freeze({ x: 904, y: 500, z: 759 }) }),
  Object.freeze({ name: 'ceiling', kind: 'ceil', datasetId: 0, inputs: Object.freeze({ x: 1377, y: 0, z: -2041 }) }),
  Object.freeze({ name: 'wall_fortress', kind: 'wall', datasetId: 0, inputs: Object.freeze({ x: 1125, y: 550, z: -2425, offsetY: 15, radius: 40 }) }),
  Object.freeze({ name: 'wall_seesaw', kind: 'wall', datasetId: 4, inputs: Object.freeze({ x: 1063, y: 365, z: 424, offsetY: 15, radius: 40 }) }),
  Object.freeze({ name: 'wall_miss', kind: 'wall', datasetId: 0, inputs: Object.freeze({ x: 3279, y: 0, z: 3232, offsetY: 15, radius: 40 }) }),
]);

export const DEFAULT_CAMERA = Object.freeze({
  name: 'overview',
  x: 0, y: 12, z: 24,
  yaw: 128, pitch: 238, fov: 65,
});
export const SPAWN_CAMERA = Object.freeze({
  name: 'spawn',
  // Mirrored SM64 view camera: source (-12, 3.5, 13), yaw 96 -> x 12, yaw 160.
  x: 12, y: 3.5, z: 13,
  yaw: 160, pitch: 0, fov: 65,
});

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

  return {
    spawn: {
      position: spawnPos,
      yawDegrees: spawnYawDeg,
      sourceYawByte: sourceYawToByte(spawnYawDeg),
      yawByte: mirroredYawToByte(spawnYawDeg),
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
  const yawToByte = (deg) => mirroredYawToByte(deg);
  const yawToDegrees = (byte) => (byte * 360) / 256;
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
    sourceYawByte: sourceYawToByte(marioPos.yawDeg),
    yawDegrees: yawToDegrees(yawToByte(marioPos.yawDeg)),
    actMask: 0x3f,
    acts: actsList(0x3f),
    param: warp0AValue & 0xff,
    positionSm64: [marioPos.x, marioPos.y, marioPos.z],
    positionRawQ88: rawQ88FromSm64(marioPos.x, marioPos.y, marioPos.z),
    positionWorld: rawQ88FromSm64(marioPos.x, marioPos.y, marioPos.z).map(rawToWorld),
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
      const raw = rawQ88FromSm64(x, y, z);
      const rec = makeRecord({
        category: 'macro',
        typeKey,
        yawByte,
        sourceYawDegrees: yawDeg,
        sourceYawByte: sourceYawToByte(yawDeg),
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
      const raw = rawQ88FromSm64(x, y, z);
      const rec = makeRecord({
        category: 'scripted',
        typeKey,
        yawByte,
        sourceYawDegrees: yawDeg,
        sourceYawByte: sourceYawToByte(yawDeg),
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
      const raw = rawQ88FromSm64(x, y, z);
      const typeKey = typeKeyForBehavior('bhvTree', 'MODEL_BOB_BUBBLY_TREE', 0, 'special');
      const rec = makeRecord({
        category: 'special',
        typeKey,
        yawByte: 0,
        sourceYawDegrees: 0,
        sourceYawByte: 0,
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
          positionRawQ88: rawQ88FromSm64(x, y, z),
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

export async function generateBobombMap(options = {}) {
  const decompDir = path.resolve(options.decompDir || DEFAULT_DECOMP);
  const romPath = path.resolve(options.romPath || path.join(decompDir, 'Super Mario 64 (USA).z64'));
  const outDir = path.resolve(options.outDir || DEFAULT_OUT);
  const includeProps = options.includeProps !== false;
  const log = options.quiet ? () => {} : (...args) => console.log(...args);

  const romBuf = fs.readFileSync(romPath);
  const romInfo = verifyRom(romBuf);
  const romSha1 = romInfo.sha1;
  const rom = romBuf;

  const { file: assetsFile, assets } = parseAssetsJson(decompDir);
  const getMio0 = loadMio0Cache(rom);

  const textureIncludePath = path.join(decompDir, 'levels', 'bob', 'texture.inc.c');
  const textureIncludes = parseTextureIncludes(readText(textureIncludePath));

  const inputs = {
    decompDir, rom, assets, getMio0,
    textureIncludes,
    textureCache: new Map(),
    genericTextures: {
      symbolPattern: /^generic_0900([0-9A-Fa-f]{4})$/,
      assetPrefix: 'textures/generic/bob_textures',
    },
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
    const geometry = buildSlotGeometry(group, texInfo, { mirrorX: true });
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
    spawn: cameraView(SPAWN_CAMERA, {
      note: 'fixed low spawn view matching the prototype fixed_spawn.png camera; spawn is (-6558, 0, 6464), yaw 135',
    }),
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
      x: quantizeMirroredXQ88(v.x),
      y: quantizeQ88(v.y),
      z: quantizeQ88(v.z),
    }));
    // Mirroring X flips triangle orientation; swap v1/v2 so normals and
    // floor/ceiling/wall facing remain correct in the mirrored world.
    const triangles = def.parsed.triangles.map((t) => ({
      v0: t.v0,
      v1: t.v2,
      v2: t.v1,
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
  const bsromText = writeBsrom(banks, { comment: 'Bssembler banked ROM image (Stage 2 Bob-omb Battlefield map)' });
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
    version: 5,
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
      xMirrored: true,
      handednessCorrection: 'v2: SM64 right-handed world mirrored on X after quantization; collision triangles reversed; cameras mirrored (x -> -x, yaw byte -> -yaw) for left-handed Bssembler projection',
      uv: 'SM64 s/t s10.5 -> Bssembler Q12.4 (raw = round(tc / 2)); top-down rows, no V flip',
      winding: 'world X mirrored; SM64 triangle (a,b,c) -> Bssembler front (a,b,c); two-sided emits both',
      angles: 'degrees -> source byte = round(deg * 256 / 360) & 255; mirrored yaw byte = -source byte & 255',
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

