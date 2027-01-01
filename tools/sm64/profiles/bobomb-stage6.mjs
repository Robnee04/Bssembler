// Bob-omb Battlefield Stage 6/7 profile (Slice 2 + Stage 7 Tier 1 props).
//
// Builds the playable artifact set on top of the frozen Stage 0-5 map import:
//   * bobomb_play.bs            generated playable script (shared gameplay runtime)
//   * bobomb_play.bsrom         banked ROM: frozen map banks 0-3 (byte-identical)
//                                + bank 4 prop textures + bank 5 prop package
//   * bobomb_props_view.bs      static overview renderer for live prop checks
//   * bobomb_play.manifest.json play metadata (bases, controls, props, hashes,
//                                slots, budgets, routes summary)
//   * bobomb_reachability.json  static-collision reachability + route proof
//
// The legacy `tools/import-bobomb-map.mjs` command owns the Stage 0-5 outputs
// (BSROM, map manifest, map/collision/spawn scripts). Under the v2 handedness
// correction those outputs are regenerated mirrored on X (see the map
// manifest's coordinateSystem.handednessCorrection); this builder reads them
// without rewriting them.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleBscript } from '../../../meshEditor/exporter.js';
import { decodeCollisionPackage, writeBsrom } from '../encoders.mjs';
import { quantizeQ88, quantizeMirroredXQ88, mirrorYawByte } from '../geometry.mjs';
import { sha256, align256 } from '../util.mjs';
import {
  buildGameplayProgram,
  buildMarkerMesh,
  GAMEPLAY_PHYSICS_DEFAULTS,
  GAMEPLAY_KEY_CODES,
  GAMEPLAY_CONTROLS,
  GAMEPLAY_TELEMETRY_FIELDS,
  PLATFORM_METHOD,
  LAUNCHER_METHOD,
} from '../gameplay-runtime.mjs';
import {
  loadPropAssets,
  PROP_TEXTURE_BANK,
  PROP_PACKAGE_BANK,
  PROP_PACKAGE_HEADER_BYTES,
  PROP_SLOTS,
  WARP_MARKER,
} from '../actor-props.mjs';
import {
  loadPlayerModelAssets,
  PLAYER_FLAT_SLOT,
  PLAYER_ATLAS_SLOT,
  PLAYER_TEXTURE_BANK,
  PLAYER_GEOMETRY_BANK,
} from '../player-model.mjs';
import {
  loadEntityAssets,
  ENTITY_TEXTURE_BANK,
  ENTITY_GEOMETRY_BANK,
  ENTITY_TYPES,
} from '../entity-props.mjs';
import { buildEntityPlacementTables, ENTITY_TABLE_KEYS } from '../entity-tables.mjs';
import {
  ENTITY_TELEMETRY_KEY,
  GAMEPLAY_ENTITY_TELEMETRY_FIELDS,
} from '../gameplay-runtime.mjs';
import { DEFAULT_DECOMP, DEFAULT_ROM } from './bobomb.mjs';
import { createGameplaySim, Collision } from '../play-sim.mjs';
import {
  planWalkRoute,
  followWaypoints,
  cloneState,
} from '../reachability.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const DEFAULT_ASSETS_DIR = path.join(ROOT, 'bobomb-assets');
export const DEFAULT_PLAY_MANIFEST = 'bobomb_play.manifest.json';
export const DEFAULT_REACHABILITY_FILE = 'bobomb_reachability.json';
export const PLAY_BUMP_BYTES = 256;
export const RUNTIME_RESERVE_BYTES = 4096;

export const PLAY_COLLISION_DATASET_IDS = Object.freeze([0, 4]); // area1 + seesaw_placed
export const PLAYER_PLACEHOLDER_SLOT = 17;
export const ELEVATOR_SLOT = 20;
export const CANNON_MARKER_SLOT = 21;
export const ELEVATOR_METHOD = PLATFORM_METHOD;
export const CANNON_METHOD = LAUNCHER_METHOD;
export const DEFAULT_BSROM_FILE = 'bobomb_play.bsrom';
export const DEFAULT_PROPS_VIEW_FILE = 'bobomb_props_view.bs';
export const DEFAULT_PROPS_WARP_VIEW_FILE = 'bobomb_props_warp_view.bs';
export const DEFAULT_ENTITIES_VIEW_FILE = 'bobomb_entities_view.bs';
export const ENTITY_RUNTIME_SLOT = 29;
export const STAGE7_TITLE = 'Bob-omb Battlefield Stage 7 Tier 2 + medium-poly Mario playable slice (generated; do not edit by hand)';
export const STAGE7_SLOT_SUMMARY = Object.freeze({
  limit: 32,
  used: 30,
  free: Object.freeze([30, 31]),
  map: Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
  playerModel: Object.freeze([PLAYER_FLAT_SLOT, PLAYER_ATLAS_SLOT]),
  entityRuntime: Object.freeze([ENTITY_RUNTIME_SLOT]),
  stage6Runtime: Object.freeze([17, 19, 20, 21]),
  newProps: Object.freeze([18, 22, 23, 24, 25, 26, 27]),
});
export const PROPS_VIEW_CAMERA = Object.freeze({ xRaw: 0, yRaw: 3072, zRaw: 6144, yaw: 128, pitch: 238, fov: 65 });
export const PROPS_WARP_VIEW_CAMERA = Object.freeze({ xRaw: 3279, yRaw: 500, zRaw: 2832, yaw: 0, pitch: 0, fov: 65 });

export const PLAY_PLATFORMS = Object.freeze([
  Object.freeze({
    id: 0,
    name: 'checkerboard_lift',
    meshSlot: ELEVATOR_SLOT,
    xRaw: -806,
    zRaw: 2233,
    halfX: 90,
    halfZ: 54,
    yMin: 170,
    yMax: 370,
    yStart: 170,
    speed: 5,
    attachToleranceRaw: 52,
    colors: Object.freeze({ light: Object.freeze([235, 235, 235]), dark: Object.freeze([45, 45, 45]) }),
    note: 'simplified Beat-6 lift at decomp checkerboard elevator child 0 (source 1612,300,4466; scaled collision/top surface)',
  }),
]);

export const PLAY_LAUNCHERS = Object.freeze([
  Object.freeze({
    id: 0,
    name: 'bobomb_cannon_launcher',
    meshSlot: CANNON_MARKER_SLOT,
    xRaw: 2900,
    yRaw: 64,
    zRaw: 2800,
    radius: 150,
    verticalToleranceRaw: 128,
    targetX: -2050,
    targetY: 1536,
    targetZ: 815,
    color: Object.freeze([250, 160, 24]),
    drawTargetMarker: false,
    note: 'minimal cannon/warp piece: E near the cannon marker launches to the floating island red coin',
  }),
]);

const JUMP_APEX_RAW = (() => {
  // Generated runtime applies gravity on the jump frame and integrates y += vy.
  let vy = GAMEPLAY_PHYSICS_DEFAULTS.jumpVelocity;
  let y = 0, apex = 0;
  for (let i = 0; i < 64; i++) {
    vy -= GAMEPLAY_PHYSICS_DEFAULTS.gravity;
    y += vy;
    if (y > apex) apex = y;
    if (y <= 0) break;
  }
  return apex;
})();

export function parseBsromText(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  let sawHeader = false, bank = -1, parts = [];
  const banks = new Map();
  const flush = () => {
    if (bank < 0) return;
    banks.set(bank, Buffer.from(parts.join(''), 'base64'));
    bank = -1; parts = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (!sawHeader) {
      if (line !== 'BSROM 1') throw new Error('Invalid BSROM header: ' + line);
      sawHeader = true;
      continue;
    }
    const m = /^BANK\s+(\d+)\s+(\d+)$/.exec(line);
    if (m) { flush(); bank = Number(m[1]); continue; }
    if (bank >= 0) parts.push(line);
  }
  flush();
  if (!sawHeader) throw new Error('Missing BSROM 1 header');
  return banks;
}

export function loadBobombAssets(assetsDir = DEFAULT_ASSETS_DIR) {
  const dir = path.resolve(assetsDir);
  const manifestPath = path.join(dir, 'bobomb_map.manifest.json');
  const bsromPath = path.join(dir, 'bobomb_map.bsrom');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(bsromPath)) {
    throw new Error(`Missing frozen map artifacts in ${dir}; run node tools/import-bobomb-map.mjs first`);
  }
  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);
  const bsromText = fs.readFileSync(bsromPath, 'utf8');
  const banks = parseBsromText(bsromText);
  const collisionPackage = banks.get(2);
  if (!collisionPackage) throw new Error('BSROM bank 2 (collision package) missing');
  const decodedCollision = decodeCollisionPackage(collisionPackage);
  const builtDatasets = decodedCollision.datasets.map((d) => Collision.buildDataset(d.vertices, d.triangles));
  return {
    assetsDir: dir,
    manifest,
    manifestText,
    manifestSha256: sha256(manifestText),
    bsromText,
    bsromSha256: sha256(bsromText),
    banks,
    collisionPackage,
    decodedCollision,
    builtDatasets,
  };
}

function createPlaySim(assets) {
  return createGameplaySim({
    datasets: PLAY_COLLISION_DATASET_IDS.map((id) => assets.builtDatasets[id]),
    physics: GAMEPLAY_PHYSICS_DEFAULTS,
    platforms: PLAY_PLATFORMS,
    launchers: PLAY_LAUNCHERS,
    spawn: { xRaw: 3279, yRaw: 0, zRaw: 3232, yawByte: 160 },
  });
}

function makeSimAt(sim, point) {
  const st = sim.reset();
  st.x = point.x;
  st.z = point.z;
  const floor = sim.probeFloor(point.x, point.y + 1000, point.z);
  st.y = floor ? floor.heightRaw : point.y;
  st.groundH = st.y;
  return st;
}

function simulateJumpLanding(sim, launchPoint, targetPoint) {
  const state = makeSimAt(sim, launchPoint);
  for (let i = 0; i < 80; i++) {
    const dx = targetPoint.x - state.x;
    const dz = targetPoint.z - state.z;
    sim.step(state, { dx, dz, jump: i === 0 });
    if (state.respawns > 0) throw new Error('simulateJumpLanding fell out of world');
    if (i > 0 && state.onGround === 1) {
      return {
        x: Math.round(state.x),
        y: Math.round(state.y),
        z: Math.round(state.z),
        state,
      };
    }
  }
  throw new Error('simulateJumpLanding never landed');
}

function routeWaypoint(p, extra = {}) {
  return {
    x: Math.round(p.x),
    y: Math.round(p.y),
    z: Math.round(p.z),
    ...extra,
  };
}

function combineWaypoints(...lists) {
  const out = [];
  for (const list of lists) {
    for (const p of list) {
      const last = out[out.length - 1];
      if (last && Math.hypot(last.x - p.x, last.z - p.z) <= 2 && Math.abs(last.y - p.y) <= 2) {
        // Preserve action/arrival metadata when a joining waypoint is repeated.
        if (p.action || p.skipWalk || p.landedByJump || p.waitMinY != null || p.tol != null) {
          out[out.length - 1] = { ...last, ...p };
        }
        continue;
      }
      out.push({ ...p });
    }
  }
  return out;
}

function walkPlan(sim, startState, target, options = {}) {
  return planWalkRoute(sim, startState, target, {
    tolerance: options.tolerance ?? 30,
    yTolerance: options.yTolerance ?? 50,
    arriveTol: options.arriveTol ?? 22,
    arriveYTol: options.arriveYTol ?? 40,
    wallClearance: options.wallClearance,
    coordinateLimit: options.coordinateLimit,
  });
}

function chooseTargetFloor(sim, placement) {
  const [x, y, z] = placement.positionRawQ88;
  const floor = sim.probeFloor(x, y + 39, z);
  if (!floor) throw new Error(`No floor for target near red coin ${placement.index} at ${x},${y},${z}`);
  return { x, y: floor.heightRaw, z };
}

// Validate waypoint actions in the pure-JS simulator.
export function simulateRoute(sim, route, options = {}) {
  const arriveTol = options.arriveTol ?? 22;
  const arriveYTol = options.arriveYTol ?? 40;
  let state = sim.reset();
  const trace = [];
  const samples = [];
  const pushTrace = () => {
    if (trace.length < 4000) trace.push({ x: state.x, y: state.y, z: state.z, onGround: state.onGround, vy: state.vy, respawns: state.respawns });
  };
  pushTrace();
  const finish = (ok, extra = {}) => ({ ok, state, trace, samples, ...extra });
  for (let wi = 0; wi < route.waypoints.length; wi++) {
    const wp = route.waypoints[wi];
    // Walk to the waypoint (unless this waypoint is reached by a jump/teleport
    // action performed at the previous waypoint).
    if (!wp.skipWalk) {
      const tol = wp.tol ?? arriveTol;
      const ytol = wp.ytol ?? arriveYTol;
      // A jump landing waypoint only needs to be grounded; subsequent control
      // resumes normally from the actual landing point.
      if (!wp.landedByJump) {
        const res = followWaypoints(sim, state, [{ ...wp, tol }], {
          arriveTol: tol,
          arriveYTol: ytol,
          maxFrames: options.maxFrames ?? 2500,
          trace: options.trace !== false,
        });
        if (res.trace) for (const t of res.trace) { trace.push(t); samples.push(t); }
        state = res.state;
        if (!res.ok) return finish(false, { reason: `waypoint ${wi} (${res.reason})`, waypointIndex: wi, waypoint: wp });
      }
    }
    if (wp.action === 'jump') {
      const next = route.waypoints[wi + 1];
      if (!next) return finish(false, { reason: 'jump waypoint has no landing target', waypointIndex: wi });
      let frames = 0, landed = false;
      for (; frames < 80; frames++) {
        const dx = next.x - state.x, dz = next.z - state.z;
        sim.step(state, { dx, dz, jump: frames === 0 });
        pushTrace(); samples.push(trace[trace.length - 1]);
        if (state.respawns > 0) return finish(false, { reason: 'jump fell out/respawned', waypointIndex: wi });
        if (frames > 0 && state.onGround === 1) { landed = true; break; }
      }
      if (!landed) return finish(false, { reason: 'jump never landed', waypointIndex: wi });
      // Mark the next waypoint as the landing location but still allow a
      // short correction walk if the landing point differs.
      if (wi + 1 < route.waypoints.length) route.waypoints[wi + 1].landedByJump = true;
      route.waypoints[wi].jumpFrames = frames + 1;
      continue;
    }
    if (wp.action === 'use') {
      sim.step(state, { use: true });
      pushTrace(); samples.push(trace[trace.length - 1]);
      if (state.lastLauncher == null) return finish(false, { reason: 'launcher did not trigger', waypointIndex: wi });
      if (wi + 1 < route.waypoints.length) route.waypoints[wi + 1].skipWalk = true;
      continue;
    }
    if (wp.action === 'elevator') {
      const minY = wp.waitMinY ?? 450;
      let frames = 0;
      while (frames < 1200 && !(state.onGround === 1 && state.y >= minY)) {
        sim.step(state, {});
        pushTrace(); samples.push(trace[trace.length - 1]);
        frames++;
      }
      if (!(state.onGround === 1 && state.y >= minY)) return finish(false, { reason: 'elevator wait failed', waypointIndex: wi, state });
      continue;
    }
    if (wp.action === 'fall') {
      // Walk toward the outside target until respawn triggers.
      const fallTarget = wp.fallTarget || wp;
      let frames = 0;
      const baseRespawns = state.respawns;
      while (frames < 1200) {
        const dx = fallTarget.x - state.x, dz = fallTarget.z - state.z;
        sim.step(state, { dx, dz });
        pushTrace(); samples.push(trace[trace.length - 1]);
        frames++;
        if (state.respawns !== baseRespawns) break;
      }
      if (state.respawns === baseRespawns) return finish(false, { reason: 'fall respawn not triggered', waypointIndex: wi });
      if (wp.expectedRespawns != null && state.respawns !== wp.expectedRespawns) {
        return finish(false, { reason: 'unexpected respawn count', waypointIndex: wi, got: state.respawns });
      }
      continue;
    }
  }
  return finish(true);
}

export function buildReachability(assets, sim) {
  const manifest = assets.manifest;
  const spawnState = sim.reset();
  const spawnPoint = { x: spawnState.x, y: spawnState.y, z: spawnState.z };
  const coinRecords = manifest.placements
    .filter((p) => p.typeKey === 'RED_COIN')
    .sort((a, b) => a.index - b.index);
  if (coinRecords.length !== 8) throw new Error(`Expected 8 red coin placements, found ${coinRecords.length}`);

  const routes = [];

  const makeWalkRoute = (name, kind, startState, target, extra = {}) => {
    const plan = walkPlan(sim, startState, target, extra.plan || {});
    if (!plan.ok) throw new Error(`Failed to plan ${name}: ${plan.reason}`);
    return {
      name,
      kind,
      waypoints: plan.waypoints.map((p) => routeWaypoint(p)),
      target: { x: Math.round(target.x), y: Math.round(target.y), z: Math.round(target.z) },
      ...extra.meta,
    };
  };

  // --------------------------------------------------------------- red coins
  const redCoins = [];
  const coinResults = {};
  for (const rec of coinRecords) {
    const idx = rec.index;
    const number = idx - 29; // 30 -> red_coin_1
    const name = `red_coin_${number}`;
    const [cx, cy, cz] = rec.positionRawQ88;
    if (idx === 34) {
      // Red coin 5: approach the decomp checkerboard elevator child 0, jump
      // onto its floating deck (top surface raw y=170), then ride it up.
      const lift = PLAY_PLATFORMS[0];
      const board = { x: lift.xRaw, y: 0, z: lift.zRaw };
      const plan = walkPlan(sim, spawnState, board, { tolerance: 36, yTolerance: 50 });
      if (!plan.ok) throw new Error('Failed to plan elevator approach: ' + plan.reason);
      const waypoints = plan.waypoints.map((p) => routeWaypoint(p));
      waypoints[waypoints.length - 1] = { ...waypoints[waypoints.length - 1], action: 'jump' };
      waypoints.push(routeWaypoint(
        { x: lift.xRaw, y: lift.yStart, z: lift.zRaw },
        { landedByJump: true, action: 'elevator', waitMinY: 350 }
      ));
      const route = {
        name, kind: 'redCoin', coinIndex: idx, coinNumber: number,
        waypoints,
        target: { x: cx, y: cy, z: cz },
        targetFloor: lift.yStart,
        reach: { horizontal: 120, vertical: 360 },
        requiredProp: 'checkerboard_lift',
        scale: { xRaw: cx, yRaw: cy, zRaw: cz },
      };
      redCoins.push(route);
      continue;
    }
    if (idx === 37) {
      // Red coin 8: cannon/warp to the floating island.
      const trigger = { x: PLAY_LAUNCHERS[0].xRaw, y: PLAY_LAUNCHERS[0].yRaw, z: PLAY_LAUNCHERS[0].zRaw };
      const plan = walkPlan(sim, spawnState, trigger, { tolerance: 36, yTolerance: 50 });
      if (!plan.ok) throw new Error('Failed to plan cannon approach: ' + plan.reason);
      const waypoints = plan.waypoints.map((p) => routeWaypoint(p));
      waypoints[waypoints.length - 1] = { ...waypoints[waypoints.length - 1], action: 'use' };
      const landing = { x: PLAY_LAUNCHERS[0].targetX, y: PLAY_LAUNCHERS[0].targetY, z: PLAY_LAUNCHERS[0].targetZ };
      waypoints.push(routeWaypoint(landing, { skipWalk: true }));
      redCoins.push({
        name, kind: 'redCoin', coinIndex: idx, coinNumber: number,
        waypoints,
        target: { x: cx, y: cy, z: cz },
        targetFloor: landing.y,
        reach: { horizontal: 120, vertical: JUMP_APEX_RAW + GAMEPLAY_PHYSICS_DEFAULTS.bodyHeight },
        requiredProp: 'cannon_launcher',
        cannonLanding: landing,
      });
      continue;
    }
    const target = chooseTargetFloor(sim, rec);
    const route = makeWalkRoute(name, 'redCoin', spawnState, target, {
      meta: {
        coinIndex: idx, coinNumber: number,
        target: { x: cx, y: cy, z: cz },
        targetFloor: target.y,
        reach: { horizontal: 120, vertical: 360 },
      },
    });
    redCoins.push(route);
  }

  // ------------------------------------------------------------------ bridge
  const bridgeStart = { x: 1536, y: 384, z: 256 };
  const bridgeMid = { x: 1151, y: 384, z: 512 };
  const bridgeEnd = { x: 900, y: 384, z: 880 };
  const toBridge = walkPlan(sim, spawnState, bridgeStart, { tolerance: 24, yTolerance: 50 });
  if (!toBridge.ok) throw new Error('Failed to plan spawn->bridge: ' + toBridge.reason);
  const bridgeStartState = makeSimAt(sim, bridgeStart);
  const cross1 = walkPlan(sim, bridgeStartState, bridgeMid, { tolerance: 24, yTolerance: 50 });
  if (!cross1.ok) throw new Error('Failed to plan bridge first half: ' + cross1.reason);
  const bridgeMidState = makeSimAt(sim, bridgeMid);
  const cross2 = walkPlan(sim, bridgeMidState, bridgeEnd, { tolerance: 30, yTolerance: 50 });
  if (!cross2.ok) throw new Error('Failed to plan bridge second half: ' + cross2.reason);
  const bridgeRoute = {
    name: 'bridge',
    kind: 'bridge',
    waypoints: combineWaypoints(
      toBridge.waypoints.map((p) => routeWaypoint(p)),
      [routeWaypoint(bridgeStart)],
      cross1.waypoints.slice(1).map((p) => routeWaypoint(p)),
      [routeWaypoint(bridgeMid)],
      cross2.waypoints.slice(1).map((p) => routeWaypoint(p))
    ),
    target: { ...bridgeEnd },
    requiredProp: 'seesaw_platform',
    usesSeesawBounds: {
      minX: 767, maxX: 1534, minZ: 128, maxZ: 896, heightRaw: 384,
    },
  };

  // ---------------------------------------------------------------- mountain
  const gate1 = { x: -84, y: 1355, z: -1878 };
  const landing1Guess = { x: -206, y: 1367, z: -1699 };
  const launch2Guess = { x: -1260, y: 1459, z: -1120 };
  const landing2Guess = { x: -1600, y: 1452, z: -1215 };
  const summit = { x: -818, y: 2147, z: -2783 };
  const toGate1 = walkPlan(sim, spawnState, gate1, { tolerance: 24, yTolerance: 50 });
  if (!toGate1.ok) throw new Error('Failed to plan spawn->gate1: ' + toGate1.reason);
  const jump1 = simulateJumpLanding(sim, gate1, landing1Guess);
  const landing1 = { x: jump1.x, y: jump1.y, z: jump1.z };
  const comp3StartState = makeSimAt(sim, landing1);
  const comp3Plan = walkPlan(sim, comp3StartState, launch2Guess, { tolerance: 30, yTolerance: 50 });
  if (!comp3Plan.ok) throw new Error('Failed to plan comp3: ' + comp3Plan.reason);
  const launch2Point = comp3Plan.waypoints[comp3Plan.waypoints.length - 1];
  const launch2 = { x: Math.round(launch2Point.x), y: Math.round(launch2Point.y), z: Math.round(launch2Point.z) };
  const jump2 = simulateJumpLanding(sim, launch2, landing2Guess);
  const landing2 = { x: jump2.x, y: jump2.y, z: jump2.z };
  const comp10StartState = makeSimAt(sim, landing2);
  const comp10Plan = walkPlan(sim, comp10StartState, summit, { tolerance: 40, yTolerance: 80 });
  if (!comp10Plan.ok) throw new Error('Failed to plan comp10: ' + comp10Plan.reason);
  const mountainWaypoints = combineWaypoints(
    toGate1.waypoints.map((p) => routeWaypoint(p)),
    [routeWaypoint(gate1, { action: 'jump' })],
    [routeWaypoint(landing1, { landedByJump: true })],
    comp3Plan.waypoints.slice(1).map((p) => routeWaypoint(p)),
    [routeWaypoint(launch2, { action: 'jump' })],
    [routeWaypoint(landing2, { landedByJump: true })],
    comp10Plan.waypoints.slice(1).map((p) => routeWaypoint(p)),
  );
  const mountainRoute = {
    name: 'mountain',
    kind: 'mountain',
    waypoints: mountainWaypoints,
    target: { ...summit },
    minFinalY: 2100,
    jumps: [
      { name: 'ramp_gap_1', from: gate1, to: landing1 },
      { name: 'ramp_gap_2', from: launch2, to: landing2 },
    ],
    sections: {
      approach: toGate1.waypoints.length,
      comp3: comp3Plan.waypoints.length,
      comp10: comp10Plan.waypoints.length,
    },
  };

  // -------------------------------------------------------------------- fall
  // Simulate walking toward the map corner to find the last grounded point,
  // then encode a grounded approach plus the final walk-off action.
  const fallProbe = createPlaySim(assets);
  const fallOutTarget = { x: 4600, y: 0, z: 4500 };
  const fallState = fallProbe.reset();
  const fallWaypoints = [routeWaypoint(fallState)];
  let edgePoint = null;
  for (let frame = 0; frame < 400; frame++) {
    const before = cloneState(fallState);
    fallProbe.step(fallState, { dx: fallOutTarget.x - fallState.x, dz: fallOutTarget.z - fallState.z });
    if (fallState.onGround === 0) {
      edgePoint = routeWaypoint(before, { action: 'fall', fallTarget: { ...fallOutTarget } });
      break;
    }
    if (frame > 0 && frame % 8 === 0) {
      fallWaypoints.push(routeWaypoint(fallState));
    }
  }
  if (!edgePoint) throw new Error('Could not find fall-out edge point');
  fallWaypoints.push(edgePoint);
  const fallRoute = {
    name: 'fall',
    kind: 'fall',
    waypoints: fallWaypoints,
    target: { x: spawnPoint.x, y: spawnPoint.y, z: spawnPoint.z },
    expectedRespawns: 1,
    edgePoint: { x: edgePoint.x, y: edgePoint.y, z: edgePoint.z },
    fallTarget: { ...fallOutTarget },
  };

  routes.push(...redCoins, mountainRoute, bridgeRoute, fallRoute);

  // Validate routes headlessly.
  const validation = {};
  let allOk = true;
  for (const route of routes) {
    const simForRoute = createPlaySim(assets);
    if (route.kind === 'bridge') {
      // Make sure the bridge route crosses the seesaw collision surface.
      simForRoute.reset();
    }
    const result = simulateRoute(simForRoute, route, { arriveTol: 22, arriveYTol: 40 });
    const final = result.state;
    const targetDist = Math.hypot(final.x - route.target.x, final.z - route.target.z);
    const verticalDiff = final.y - route.target.y;
    const reachH = route.reach?.horizontal ?? 130;
    const reachV = route.reach?.vertical ?? 360;
    let ok = result.ok;
    const reasons = [];
    if (!result.ok) reasons.push(result.reason || 'simulation failed');
    if (route.kind === 'fall') {
      ok = result.ok && final.respawns === 1 &&
        Math.hypot(final.x - spawnPoint.x, final.z - spawnPoint.z) <= 8 &&
        Math.abs(final.y - spawnPoint.y) <= 4 && final.onGround === 1;
      if (!ok) reasons.push('fall respawn did not restore spawn state');
    } else {
      if (final.onGround !== 1) { ok = false; reasons.push('final state not grounded'); }
      if (route.kind === 'mountain') {
        if (final.y < (route.minFinalY ?? 2100)) { ok = false; reasons.push('final y below threshold'); }
      }
      if (route.kind === 'redCoin') {
        if (targetDist > reachH) { ok = false; reasons.push(`target horizontal distance ${targetDist.toFixed(1)} > ${reachH}`); }
        if (Math.abs(verticalDiff) > reachV) { ok = false; reasons.push(`target vertical diff ${verticalDiff} > ${reachV}`); }
      } else if (targetDist > (route.kind === 'bridge' ? 60 : 130)) {
        ok = false; reasons.push(`final target distance ${targetDist.toFixed(1)} too large`);
      }
      if (route.kind === 'bridge') {
        const ds4 = assets.builtDatasets[4];
        let sawSeesaw = false;
        for (const s of result.samples) {
          if (Math.abs(s.x) <= 1600 && Math.abs(s.z) <= 1000) {
            const f = Collision.findFloor(ds4, Math.round(s.x), s.y, Math.round(s.z));
            if (f.hit && Math.abs(f.heightRaw - s.y) <= 2) { sawSeesaw = true; break; }
          }
        }
        if (!sawSeesaw) { ok = false; reasons.push('route never stood on seesaw collision dataset'); }
        route.crossedSeesaw = sawSeesaw;
      }
    }
    route.validation = {
      ok,
      frames: result.frames ?? result.trace.length,
      final: { x: Math.round(final.x), y: Math.round(final.y), z: Math.round(final.z), onGround: final.onGround, respawns: final.respawns },
      targetDist: Math.round(targetDist * 10) / 10,
      verticalDiff: Math.round(verticalDiff * 10) / 10,
      reason: reasons.length ? reasons.join('; ') : null,
    };
    if (!ok) allOk = false;
    validation[route.name] = route.validation;
  }

  const propRequirements = {
    seesaw_platform: {
      datasetId: 4,
      required: true,
      reason: 'Stage 6 exit requires crossing the bridge (seesaw_placed collision dataset 4); no red coin requires it, but the bridge traversal does.',
      redCoins: [],
    },
    checkerboard_lift: {
      datasetId: null,
      runtimePlatform: 0,
      required: true,
      reason: 'red_coin_5 is 490 raw above the area1 floor with no static support at its XZ; the shared lift starts at the decomp checkerboard child-0 deck height (raw y=170) and rises to 370, within jump reach of the coin.',
      redCoins: [34],
    },
    cannon_launcher: {
      datasetId: null,
      runtimeLauncher: 0,
      required: true,
      reason: 'red_coin_8 is on the floating island floor (y=1536 raw) separated from all other collision components; the minimal launcher/cannon piece warps the player there.',
      redCoins: [37],
    },
    gate: {
      required: false,
      reason: 'red_coin_6 is reachable on the area1 floor without opening the grate door.',
    },
    warp_node: {
      required: false,
      reason: 'no red coin requires a scripted warp node.',
    },
  };

  return {
    schema: 'bssembler-bobomb-reachability',
    version: 1,
    generator: 'tools/check-bobomb-reachability.mjs',
    source: {
      mapManifestSha256: assets.manifestSha256,
      mapBsromSha256: assets.bsromSha256,
      physics: { ...GAMEPLAY_PHYSICS_DEFAULTS },
      jumpApexRaw: JUMP_APEX_RAW,
      bodyHeightRaw: GAMEPLAY_PHYSICS_DEFAULTS.bodyHeight,
    },
    algorithms: {
      grid: 'A* over collision floor queries (24 raw step, wall-clearance COLWALL check, slope/step limits)',
      compression: 'recursive grid-path segment reduction validated by the pure-JS gameplay simulator, with midpoint repair for failed segments',
      simulation: 'tools/sm64/play-sim.mjs mirrors the generated Bscript runtime physics',
      routeArrival: { horizontalRaw: 22, verticalRaw: 40 },
    },
    propRequirements,
    selectedProps: {
      seesaw_platform: { datasetId: 4, model: 'seesaw_platform', slot: 19, geometry: true, collision: true },
      checkerboard_lift: { meshSlot: ELEVATOR_SLOT, xRaw: -806, zRaw: 2233, halfX: 90, halfZ: 54, yMin: 170, yMax: 370, yStart: 170, speed: 5, geometry: true, collision: 'runtime-platform' },
      cannon_launcher: { meshSlot: CANNON_MARKER_SLOT, xRaw: 2900, yRaw: 64, zRaw: 2800, radius: 150, targetRaw: [-2050, 1536, 815], geometry: true, collision: 'trigger-box' },
      excluded: ['grate_door', 'chain_chomp_gate', 'scripted_warp_nodes'],
    },
    routes: {
      mountain: mountainRoute,
      bridge: bridgeRoute,
      fall: fallRoute,
      redCoins,
    },
    redCoins: coinRecords.map((rec) => {
      const [x, y, z] = rec.positionRawQ88;
      const route = routes.find((r) => r.coinIndex === rec.index);
      return {
        recordIndex: rec.index,
        name: route?.name,
        positionRawQ88: [x, y, z],
        route: route?.name,
        validation: route?.validation,
      };
    }),
    validation: { allOk, results: validation },
  };
}

export function generateBobombReachability(options = {}) {
  const assetsDir = path.resolve(options.assetsDir || DEFAULT_ASSETS_DIR);
  const assets = loadBobombAssets(assetsDir);
  const sim = createPlaySim(assets);
  return buildReachability(assets, sim);
}

function placementToRaw(placement) {
  // placement.* stays source-SM64 metadata; runtime/collision geometry is
  // mirrored on X (v2 handedness correction).
  return {
    xRaw: quantizeMirroredXQ88(placement.x),
    yRaw: quantizeQ88(placement.y),
    zRaw: quantizeQ88(placement.z),
    yawByte: mirrorYawByte(Math.round((placement.yawDegrees * 256) / 360) & 255),
  };
}

function buildStage7PropGroups(propAssets) {
  const props = propAssets.props;
  const gate = props.chainChompGate.placement;
  const halves = props.grateDoor.halves;
  const signScale = props.signposts.scale16;
  const u8Wrap = (v) => ((Math.round(v) % 256) + 256) % 256;
  return [
    {
      name: 'gate_grate',
      kind: 'mesh',
      draws: [
        {
          slot: PROP_SLOTS.chainChompGate,
          xRaw: gate.xRaw, yRaw: gate.yRaw, zRaw: gate.zRaw,
          yaw: u8Wrap(gate.yawByte), pitch: 0, roll: 0, scale: 256,
        },
        ...halves.map((h) => ({
          slot: PROP_SLOTS.grateDoor,
          xRaw: h.xRaw, yRaw: h.yRaw, zRaw: h.zRaw,
          yaw: u8Wrap(h.yawByte), pitch: 0, roll: 0, scale: 256,
        })),
      ],
    },
    {
      name: 'signposts',
      kind: 'mesh',
      draws: props.signposts.placements.flatMap((p) => [
        {
          slot: PROP_SLOTS.signBack,
          xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw,
          yaw: u8Wrap(p.yawByte), pitch: 0, roll: 0, scale: signScale,
        },
        {
          slot: PROP_SLOTS.signFront,
          xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw,
          yaw: u8Wrap(p.yawByte), pitch: 0, roll: 0, scale: signScale,
        },
      ]),
    },
    {
      name: 'trees',
      kind: 'billb',
      draws: props.bubbleTrees.placements.flatMap((p) => [
        {
          slot: PROP_SLOTS.treeLeft,
          xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw,
          yaw: 0, pitch: 0, roll: 0, scale: 256,
        },
        {
          slot: PROP_SLOTS.treeRight,
          xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw,
          yaw: 0, pitch: 0, roll: 0, scale: 256,
        },
      ]),
    },
    {
      name: 'warp_nodes',
      kind: 'billb',
      draws: props.warps.placements.map((p) => ({
        slot: PROP_SLOTS.warpMarker,
        xRaw: p.xRaw, yRaw: p.yRaw, zRaw: p.zRaw,
        yaw: 0, pitch: 0, roll: 0, scale: 256,
      })),
    },
  ];
}

function buildStage7TexMeshSlots(assets, propAssets, propBase) {
  const manifest = assets.manifest;
  const mapSlots = manifest.slots.filter((s) => s.model === 'bob_omb_battlefield_area1');
  const seesawSlot = manifest.slots.find((s) => s.model === 'seesaw_platform');
  const gateSlot = manifest.slots.find((s) => s.model === 'chain_chomp_gate');
  const grateSlot = manifest.slots.find((s) => s.model === 'grate_door');
  if (!seesawSlot || !gateSlot || !grateSlot) {
    throw new Error('Missing frozen map prop slot definitions (seesaw/gate/grate)');
  }
  const propSlots = ['treeLeft', 'treeRight', 'signBack', 'signFront'].map((key) => {
    const s = propAssets.slots[key];
    if (!s) throw new Error(`Missing extracted prop slot definition: ${key}`);
    return {
      slot: s.runtimeSlot,
      addresses: { ...s.addresses },
      vertexCount: s.vertexCount,
      triangleCount: s.triangleCount,
      texture: { bank: PROP_TEXTURE_BANK, offset: s.texture.offset },
      ramBase: propBase + PROP_PACKAGE_HEADER_BYTES,
    };
  });
  return {
    mapSlots,
    seesawSlot,
    gateSlot: { ...gateSlot, slot: PROP_SLOTS.chainChompGate },
    grateSlot: { ...grateSlot, slot: PROP_SLOTS.grateDoor },
    texMeshSlots: [
      ...mapSlots.map((s) => ({ ...s })),
      { ...seesawSlot },
      { ...gateSlot, slot: PROP_SLOTS.chainChompGate },
      { ...grateSlot, slot: PROP_SLOTS.grateDoor },
      ...propSlots,
    ],
  };
}

function propGroupDrawLines(group) {
  const lines = [`; --- prop group: ${group.name} (${group.kind}, ${group.draws.length} draws) ---`];
  const u16w = (v) => ((Math.round(v) % 65536) + 65536) % 65536;
  for (const d of group.draws) {
    lines.push(`rawX = ${u16w(d.xRaw)}u16`);
    lines.push(`rawY = ${u16w(d.yRaw)}u16`);
    lines.push(`rawZ = ${u16w(d.zRaw)}u16`);
    lines.push(`bslot = ${d.slot}`);
    if (group.kind === 'mesh') {
      lines.push(`sgn = ${((d.yaw || 0) % 256 + 256) % 256}`);
      lines.push(`flag = ${((d.pitch || 0) % 256 + 256) % 256}`);
      lines.push(`tmp8 = ${((d.roll || 0) % 256 + 256) % 256}`);
      if (d.scale == null || d.scale === 256) {
        lines.push('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)');
      } else {
        lines.push(`wx = ${u16w(d.scale)}u16`);
        lines.push('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, wx)');
      }
    } else if (d.scale == null || d.scale === 256) {
      lines.push('billb(bslot, rawX, rawY, rawZ, SCALE256)');
    } else {
      lines.push(`wx = ${u16w(d.scale)}u16`);
      lines.push('billb(bslot, rawX, rawY, rawZ, wx)');
    }
  }
  return lines;
}

function buildStage7PropsViewScript(stage7Base) {
  const { payloadBase, payloadBytes, propBase, propBytes, texMeshSlots, seesawRaw, propGroups } = stage7Base;
  const u16w = (v) => ((Math.round(v) % 65536) + 65536) % 65536;
  const lines = [];
  lines.push('; Bob-omb Battlefield Stage 7 Tier 1 props overview render (generated; do not edit by hand)');
  lines.push('; Static verified-prop camera: scene(0,3072,6144,128,238,65); regenerate with: node tools/build-bobomb-play.mjs');
  lines.push('var ZERO:u16 = 0u16');
  lines.push('var rawX:u16 = 0u16');
  lines.push('var rawY:u16 = 0u16');
  lines.push('var rawZ:u16 = 0u16');
  lines.push('var wx:u16 = 0u16');
  lines.push('var wz:u16 = 0u16');
  lines.push('var tmp:u16 = 0u16');
  lines.push('var SCALE256:u16 = 256u16');
  lines.push('var bslot = 0');
  lines.push('var sgn = 0');
  lines.push('var flag = 0');
  lines.push('var tmp8 = 0');
  lines.push('');
  lines.push('ramh16(2048)');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('');
  lines.push('; --- load frozen geometry payload bank 1 + Stage 7 package bank 5 ---');
  lines.push('romb(1)');
  lines.push(`rawY = ${u16w(payloadBase)}u16`);
  lines.push(`rawZ = ${u16w(payloadBytes)}u16`);
  lines.push('ipt16(ZERO, rawY, rawZ)');
  lines.push(`romb(${PROP_PACKAGE_BANK})`);
  lines.push(`rawY = ${u16w(propBase)}u16`);
  lines.push(`rawZ = ${u16w(propBytes)}u16`);
  lines.push('ipt16(ZERO, rawY, rawZ)');
  lines.push('');
  lines.push('; --- textured mesh slot definitions ---');
  for (const s of texMeshSlots) {
    const a = s.addresses || {};
    const base = s.ramBase == null ? payloadBase : s.ramBase;
    const tex = s.texture || {};
    lines.push(`rawX = ${u16w(base + (a.vertexOffset || 0))}u16`);
    lines.push(`rawY = ${u16w(s.vertexCount || 0)}u16`);
    lines.push(`rawZ = ${u16w(base + (a.triangleOffset || 0))}u16`);
    lines.push(`wx = ${u16w(s.triangleCount || 0)}u16`);
    lines.push(`wz = ${u16w(base + (a.uvOffset || 0))}u16`);
    lines.push(`tmp = ${u16w(tex.offset == null ? 0 : tex.offset)}u16`);
    lines.push(`bslot = ${s.slot}`);
    lines.push(`texmeshdef(bslot, rawX, rawY, rawZ, wx, wz, ${tex.bank == null ? 0 : tex.bank}, tmp)`);
  }
  lines.push('');
  lines.push('; --- textured prop draws (no embedded meshes; warp markers use the close-up view) ---');
  lines.push('loc:frame');
  lines.push(`rgb(${PROPS_VIEW_CAMERA_SKY[0]}, ${PROPS_VIEW_CAMERA_SKY[1]}, ${PROPS_VIEW_CAMERA_SKY[2]})`);
  lines.push(`scene(${PROPS_VIEW_CAMERA.xRaw}, ${PROPS_VIEW_CAMERA.yRaw}, ${PROPS_VIEW_CAMERA.zRaw}, ${PROPS_VIEW_CAMERA.yaw}, ${PROPS_VIEW_CAMERA.pitch}, ${PROPS_VIEW_CAMERA.fov})`);
  lines.push('fog(160, 160, 160, 2149, 15000)');
  lines.push('; --- draw map slots 0..16 ---');
  lines.push('bslot = 0');
  lines.push('tmp8 = 17');
  lines.push('loc:draw_map_loop');
  lines.push('mesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)');
  lines.push('inc(bslot)');
  lines.push('lth(bslot, tmp8, to:draw_map_loop)');
  lines.push('; --- static seesaw placement ---');
  lines.push(`rawX = ${u16w(seesawRaw.xRaw)}u16`);
  lines.push(`rawY = ${u16w(seesawRaw.yRaw)}u16`);
  lines.push(`rawZ = ${u16w(seesawRaw.zRaw)}u16`);
  lines.push('bslot = 19');
  lines.push(`sgn = ${seesawRaw.yawByte}`);
  lines.push('flag = 0');
  lines.push('tmp8 = 0');
  lines.push('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)');
  for (const group of propGroups) {
    // Warp markers use the embedded runtime mesh (slot 27); they are verified
    // in the close-up warp view so this overview remains blob-free and its
    // prop groups can be stripped for clean pixel-diff checks.
    if (group.name === 'warp_nodes') continue;
    lines.push(...propGroupDrawLines(group));
  }
  lines.push('mshow()');
  lines.push('syn()');
  lines.push('jmp(to:frame)');
  lines.push('ext()');
  return lines.join('\n') + '\n';
}

function buildStage7WarpViewScript(propGroups, meshBase) {
  const u16w = (v) => ((Math.round(v) % 65536) + 65536) % 65536;
  const warpGroup = propGroups.find((g) => g.name === 'warp_nodes');
  if (!warpGroup) throw new Error('Missing warp_nodes prop group');
  const lines = [];
  lines.push('; Bob-omb Battlefield Stage 7 Tier 1 warp node marker close-up (generated; do not edit by hand)');
  lines.push('; Static close-up of warp node 0A marker; regenerate with: node tools/build-bobomb-play.mjs');
  lines.push('var rawX:u16 = 0u16');
  lines.push('var rawY:u16 = 0u16');
  lines.push('var rawZ:u16 = 0u16');
  lines.push('var wx:u16 = 0u16');
  lines.push('var SCALE256:u16 = 256u16');
  lines.push('var bslot = 0');
  lines.push('var sgn = 0');
  lines.push('var flag = 0');
  lines.push('var tmp8 = 0');
  lines.push('');
  lines.push('ramh16(2048)');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('');
  lines.push('; --- embedded runtime warp marker mesh (slot 27) ---');
  lines.push(`rawX = ${u16w(meshBase)}u16`);
  lines.push('rawY = 4u16');
  lines.push(`rawZ = ${u16w(meshBase + 24)}u16`);
  lines.push('wx = 2u16');
  lines.push(`bslot = ${PROP_SLOTS.warpMarker}`);
  lines.push('meshdef(bslot, rawX, rawY, rawZ, wx)');
  lines.push('');
  lines.push('loc:frame');
  lines.push(`rgb(${PROPS_VIEW_CAMERA_SKY[0]}, ${PROPS_VIEW_CAMERA_SKY[1]}, ${PROPS_VIEW_CAMERA_SKY[2]})`);
  lines.push(`scene(${PROPS_WARP_VIEW_CAMERA.xRaw}, ${PROPS_WARP_VIEW_CAMERA.yRaw}, ${PROPS_WARP_VIEW_CAMERA.zRaw}, ${PROPS_WARP_VIEW_CAMERA.yaw}, ${PROPS_WARP_VIEW_CAMERA.pitch}, ${PROPS_WARP_VIEW_CAMERA.fov})`);
  lines.push('fog(160, 160, 160, 2149, 15000)');
  lines.push(...propGroupDrawLines(warpGroup));
  lines.push('mshow()');
  lines.push('syn()');
  lines.push('jmp(to:frame)');
  lines.push('ext()');
  const warpMesh = buildMarkerMesh(PROP_SLOTS.warpMarker, WARP_MARKER.color, WARP_MARKER.widthRaw, WARP_MARKER.heightRaw);
  lines.push('bmp(1, 8, ' + Array.from(warpMesh.bytes).join(', ') + ')');
  return lines.join('\n') + '\n';
}

const PROPS_VIEW_CAMERA_SKY = Object.freeze([119, 158, 253]);

export const ENTITIES_VIEW_CAMERA = Object.freeze({ xRaw: 0, yRaw: 112, zRaw: 860, yaw: 128, pitch: 0, fov: 65 });
export const ENTITIES_VIEW_SHOWCASE = Object.freeze([
  Object.freeze({ key: 'yellowCoin', slot: 0, xRaw: -240, yRaw: 24, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'redCoin', slot: 1, xRaw: -150, yRaw: 24, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'bobomb', slot: 2, xRaw: -40, yRaw: 10, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'goomba', slot: 3, xRaw: 80, yRaw: 10, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'breakableBox', slot: 4, xRaw: 210, yRaw: 0, zRaw: 0, mode: 'mesh' }),
  Object.freeze({ key: 'oneUp', slot: 5, xRaw: -210, yRaw: 130, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'heart', slot: 6, xRaw: -80, yRaw: 130, zRaw: 0, mode: 'billb' }),
  Object.freeze({ key: 'star', slot: 7, xRaw: 80, yRaw: 125, zRaw: 0, mode: 'billb' }),
]);

function buildStage7EntitiesViewScript(play, entityAssets, entityTables) {
  const u16w = (v) => ((Math.round(v) % 65536) + 65536) % 65536;
  const lines = [];
  lines.push('; Bob-omb Battlefield Stage 7 Tier 2 entity showcase render (generated; do not edit by hand)');
  lines.push('; Fixed sky backdrop + one representative draw per entity type; regenerate with: node tools/build-bobomb-play.mjs');
  lines.push('var ZERO:u16 = 0u16');
  lines.push('var rawX:u16 = 0u16');
  lines.push('var rawY:u16 = 0u16');
  lines.push('var rawZ:u16 = 0u16');
  lines.push('var wx:u16 = 0u16');
  lines.push('var wz:u16 = 0u16');
  lines.push('var tmp:u16 = 0u16');
  lines.push('var SCALE256:u16 = 256u16');
  lines.push('var bslot = 0');
  lines.push('var sgn = 0');
  lines.push('var flag = 0');
  lines.push('var tmp8 = 0');
  lines.push('');
  lines.push('ramh16(2048)');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('');
  lines.push('; --- load entity geometry/table bank 9 ---');
  lines.push(`romb(${ENTITY_GEOMETRY_BANK})`);
  lines.push(`rawY = ${u16w(play.entityDataBase)}u16`);
  lines.push(`rawZ = ${u16w(play.entityDataBytes)}u16`);
  lines.push('ipt16(ZERO, rawY, rawZ)');
  lines.push('');
  lines.push('; --- textured mesh slot definitions (slots 0..7, bank 8 textures) ---');
  for (const item of ENTITIES_VIEW_SHOWCASE) {
    const meta = entityAssets.entityTypes[item.key];
    const g = entityAssets.geometryLayout[item.key];
    lines.push(`rawX = ${u16w(play.entityDataBase + g.vertexOffset)}u16`);
    lines.push(`rawY = ${u16w(g.vertexCount)}u16`);
    lines.push(`rawZ = ${u16w(play.entityDataBase + g.triangleOffset)}u16`);
    lines.push(`wx = ${u16w(g.triangleCount)}u16`);
    lines.push(`wz = ${u16w(play.entityDataBase + g.uvOffset)}u16`);
    lines.push(`tmp = ${u16w(meta.texture.offset)}u16`);
    lines.push(`bslot = ${item.slot}`);
    lines.push(`texmeshdef(bslot, rawX, rawY, rawZ, wx, wz, ${ENTITY_TEXTURE_BANK}, tmp)`);
  }
  lines.push('');
  lines.push('loc:frame');
  lines.push(`rgb(${PROPS_VIEW_CAMERA_SKY[0]}, ${PROPS_VIEW_CAMERA_SKY[1]}, ${PROPS_VIEW_CAMERA_SKY[2]})`);
  lines.push(`scene(${ENTITIES_VIEW_CAMERA.xRaw}, ${ENTITIES_VIEW_CAMERA.yRaw}, ${ENTITIES_VIEW_CAMERA.zRaw}, ${ENTITIES_VIEW_CAMERA.yaw}, ${ENTITIES_VIEW_CAMERA.pitch}, ${ENTITIES_VIEW_CAMERA.fov})`);
  lines.push('fog(160, 160, 160, 2149, 15000)');
  for (const item of ENTITIES_VIEW_SHOWCASE) {
    lines.push(`; --- ${item.key} ---`);
    lines.push(`rawX = ${u16w(item.xRaw)}u16`);
    lines.push(`rawY = ${u16w(item.yRaw)}u16`);
    lines.push(`rawZ = ${u16w(item.zRaw)}u16`);
    lines.push(`bslot = ${item.slot}`);
    if (item.mode === 'mesh') {
      lines.push('sgn = 0');
      lines.push('flag = 0');
      lines.push('tmp8 = 0');
      lines.push('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)');
    } else {
      lines.push('billb(bslot, rawX, rawY, rawZ, SCALE256)');
    }
  }
  lines.push('mshow()');
  lines.push('syn()');
  lines.push('jmp(to:frame)');
  lines.push('ext()');
  return lines.join('\n') + '\n';
}

function buildStage7Bsrom(assets, propAssets, playerAssets, entityAssets, entityBank9) {
  const manifest = assets.manifest;
  const declaredLengths = {
    0: manifest.bsrom.bank0Bytes,
    1: manifest.payload.bytes,
    2: manifest.collision.package.bytes,
    3: manifest.spawnTable.package.bytes,
  };
  const banks = new Map();
  for (const id of [0, 1, 2, 3]) {
    const stored = assets.banks.get(id);
    if (!stored) throw new Error(`Frozen map BSROM bank ${id} missing`);
    const len = declaredLengths[id];
    if (!len) throw new Error(`Frozen map manifest missing declared length for bank ${id}`);
    const padded = Buffer.alloc(len);
    stored.copy(padded, 0, 0, Math.min(stored.length, len));
    banks.set(id, padded);
  }
  banks.set(PROP_TEXTURE_BANK, Buffer.from(propAssets.textureBank));
  banks.set(PROP_PACKAGE_BANK, Buffer.from(propAssets.packageBank));
  banks.set(PLAYER_TEXTURE_BANK, Buffer.from(playerAssets.textureBank));
  banks.set(PLAYER_GEOMETRY_BANK, Buffer.from(playerAssets.geometryPayload));
  banks.set(ENTITY_TEXTURE_BANK, Buffer.from(entityAssets.textureBank));
  banks.set(ENTITY_GEOMETRY_BANK, Buffer.from(entityBank9));
  const text = writeBsrom(banks, {
    comment: 'Bssembler banked ROM image (Stage 7 Bob-omb Battlefield play: frozen map banks 0-3 + prop textures/package 4-5 + Mario atlas/geometry 6-7 + Tier 2 entity textures/geometry+tables 8-9)',
  });
  const parsed = parseBsromText(text);
  const bankInfo = {};
  for (const id of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const full = banks.get(id);
    const stored = parsed.get(id) || Buffer.alloc(0);
    bankInfo[id] = {
      declaredBytes: full.length,
      storedBytes: stored.length,
      sha256: sha256(full),
    };
  }
  return {
    file: DEFAULT_BSROM_FILE,
    format: 'BSROM 1',
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: sha256(Buffer.from(text, 'utf8')),
    bankCount: banks.size,
    bankBytes: Object.fromEntries(Object.entries(bankInfo).map(([id, b]) => [id, b.declaredBytes])),
    bankHashes: Object.fromEntries(Object.entries(bankInfo).map(([id, b]) => [id, b.sha256])),
    bankInfo,
  };
}

async function compilePlay(assets, propAssets, playerAssets, entityAssets, entityTables, entityBank9, options) {
  const manifest = assets.manifest;
  const payloadBytes = manifest.payload.bytes;
  const collisionBytes = manifest.collision.package.bytes;
  const spawnBytes = manifest.spawnTable.package.bytes;
  const propBytes = propAssets.packageBank.length;
  const playerGeomBytes = playerAssets.geometryPayload.length;
  const entityDataBytes = entityBank9.length;
  if (propBytes <= 0 || propBytes > 65536) throw new Error(`Invalid Stage 7 prop package size: ${propBytes}`);
  if (playerGeomBytes <= 0 || playerGeomBytes > 65536) throw new Error(`Invalid player geometry payload size: ${playerGeomBytes}`);
  if (entityDataBytes <= 0 || entityDataBytes > 65536) throw new Error(`Invalid entity geometry/table payload size: ${entityDataBytes}`);
  const seesawDataset = manifest.collision.datasets.find((d) => d.id === 4);
  if (!seesawDataset || !seesawDataset.placement) throw new Error('Missing seesaw_placed dataset placement');
  const seesawRaw = placementToRaw(seesawDataset.placement);
  const collisionSpecs = PLAY_COLLISION_DATASET_IDS.map((datasetId) => {
    const ds = manifest.collision.datasets.find((d) => d.id === datasetId);
    if (!ds) throw new Error(`Missing collision dataset ${datasetId}`);
    return { slot: datasetId === 0 ? 0 : 1, dataset: ds };
  });
  const propGroups = buildStage7PropGroups(propAssets);

  let playPayloadBase = 4096;
  let built = null;
  let compiled = null;
  let collisionBase = 0, spawnBase = 0, propBase = 0, playerGeomBase = 0, entityDataBase = 0, entityStateBase = 0, meshDataBase = 0;
  let slotInfo = null;
  let texMeshSlots = null;
  let playTexMeshSlots = null;
  let atlasSlot = null;
  let flatMeshSlots = null;
  let entitySystem = null;
  for (let attempt = 0; attempt < 16; attempt++) {
    collisionBase = align256(playPayloadBase + payloadBytes);
    spawnBase = align256(collisionBase + collisionBytes);
    propBase = align256(spawnBase + spawnBytes);
    playerGeomBase = align256(propBase + propBytes);
    entityDataBase = align256(playerGeomBase + playerGeomBytes);
    entityStateBase = entityDataBase + entityDataBytes;
    const entityTableRamBase = entityDataBase + entityAssets.geometryPayload.length;
    const behaviorForEntity = {
      yellowCoin: 'yellowCoin', redCoin: 'redCoin', bobomb: 'bobomb', goomba: 'goomba',
      breakableBox: 'box', oneUp: 'oneUp', heart: 'heart', star: 'star',
    };
    entitySystem = {
      slot: ENTITY_RUNTIME_SLOT,
      dataBase: entityDataBase,
      stateBase: entityStateBase,
      stateBytes: entityTables.stateBytes,
      types: ENTITY_TABLE_KEYS.map((key) => {
        const meta = entityAssets.entityTypes[key];
        const table = entityTables.tables[key];
        const layout = entityAssets.geometryLayout[key];
        return {
          key,
          behavior: behaviorForEntity[key],
          drawMode: meta.drawMode,
          geometry: {
            vertexOffset: layout.vertexOffset,
            triangleOffset: layout.triangleOffset,
            uvOffset: layout.uvOffset,
            vertexCount: layout.vertexCount,
            triangleCount: layout.triangleCount,
          },
          texture: { bank: ENTITY_TEXTURE_BANK, offset: meta.texture.offset },
          tableAddress: entityTableRamBase + table.offset,
          stateAddress: entityStateBase + table.stateOffset,
          count: table.count,
          pickRadiusRaw: meta.pickRadiusRaw,
          pickHeightRaw: meta.pickHeightRaw,
        };
      }),
      hiddenRedCoinStar: entityTables.hiddenRedCoinStar ? {
        positionRawQ88: entityTables.hiddenRedCoinStar.positionRawQ88,
        pickRadiusRaw: ENTITY_TYPES.star.pickRadiusRaw,
        pickHeightRaw: ENTITY_TYPES.star.pickHeightRaw,
      } : null,
    };
    slotInfo = buildStage7TexMeshSlots(assets, propAssets, propBase);
    texMeshSlots = slotInfo.texMeshSlots;
    atlasSlot = {
      slot: PLAYER_ATLAS_SLOT,
      addresses: { ...playerAssets.geometryLayout.atlas },
      vertexCount: playerAssets.slots.atlas.vertexCount,
      triangleCount: playerAssets.slots.atlas.triangleCount,
      texture: { bank: PLAYER_TEXTURE_BANK, offset: playerAssets.textureManifest[0].offset },
      ramBase: playerGeomBase,
    };
    playTexMeshSlots = [...texMeshSlots, atlasSlot];
    flatMeshSlots = [{
      slot: PLAYER_FLAT_SLOT,
      addresses: { ...playerAssets.geometryLayout.flat },
      vertexCount: playerAssets.slots.flat.vertexCount,
      triangleCount: playerAssets.slots.flat.triangleCount,
      ramBase: playerGeomBase,
    }];
    const mapSlots = slotInfo.mapSlots;
    const seesawSlot = slotInfo.seesawSlot;
    const buildAtMeshBase = async (meshBaseGuess) => {
      const builtCandidate = buildGameplayProgram({
        title: STAGE7_TITLE,
        loadBanks: [
          { bank: 1, address: playPayloadBase, bytes: payloadBytes },
          { bank: 2, address: collisionBase, bytes: collisionBytes },
          { bank: 3, address: spawnBase, bytes: spawnBytes },
          { bank: PROP_PACKAGE_BANK, address: propBase, bytes: propBytes },
          { bank: PLAYER_GEOMETRY_BANK, address: playerGeomBase, bytes: playerGeomBytes },
          { bank: ENTITY_GEOMETRY_BANK, address: entityDataBase, bytes: entityDataBytes },
        ],
        payloadBase: playPayloadBase,
        payloadBytes,
        collisionBase,
        collisionBytes,
        spawnBase,
        spawnBytes,
        meshBase: meshBaseGuess,
        skyColor: manifest.skyColor,
        fog: manifest.fog,
        spawn: { recordIndex: 0 },
        texMeshSlots: playTexMeshSlots,
        flatMeshSlots,
        playerModel: { slots: [PLAYER_FLAT_SLOT, PLAYER_ATLAS_SLOT] },
        entitySystem,
        mapDrawSlots: mapSlots.map((s) => s.slot),
        staticMeshDraws: [{
          slot: seesawSlot.slot,
          xRaw: seesawRaw.xRaw,
          yRaw: seesawRaw.yRaw,
          zRaw: seesawRaw.zRaw,
          yaw: seesawRaw.yawByte,
          pitch: 0,
          roll: 0,
          scale: 256,
        }],
        propDrawGroups: propGroups,
        extraMeshes: [
          buildMarkerMesh(PROP_SLOTS.warpMarker, WARP_MARKER.color, WARP_MARKER.widthRaw, WARP_MARKER.heightRaw),
        ],
        collisionSlots: collisionSpecs,
        platforms: PLAY_PLATFORMS.map((p) => ({ ...p })),
        launchers: PLAY_LAUNCHERS.map((l) => ({ ...l })),
        physics: GAMEPLAY_PHYSICS_DEFAULTS,
        debugTelemetry: true,
      });
      let compiledCandidate;
      try {
        compiledCandidate = await assembleBscript(builtCandidate.source);
      } catch (err) {
        throw new Error('play script compile failed: ' + err.message);
      }
      return { built: builtCandidate, compiled: compiledCandidate };
    };
    // Two-pass embedded mesh blob placement (like Mesh Builder): find the
    // dataStart right after the EXT opcode + BMP header, then rebuild with the
    // exact mesh table addresses.
    let meshBaseGuess = 1;
    let pass = null;
    for (let inner = 0; inner < 6; inner++) {
      pass = await buildAtMeshBase(meshBaseGuess);
      const blobLen = pass.built.meshBlob.length;
      const dataStart = pass.compiled.bytes.length - blobLen;
      if (dataStart < 0) throw new Error('Could not locate embedded gameplay mesh blob');
      const actual = pass.compiled.bytes.subarray(dataStart);
      if (actual.length !== blobLen || !Buffer.from(actual).equals(Buffer.from(pass.built.meshBlob))) {
        throw new Error('Embedded gameplay mesh blob mismatch after compile');
      }
      if (dataStart === meshBaseGuess) break;
      meshBaseGuess = dataStart;
    }
    built = pass.built;
    compiled = pass.compiled;
    meshDataBase = meshBaseGuess;
    const required = entityDataBase + entityDataBytes + RUNTIME_RESERVE_BYTES;
    if (compiled.bytes.length <= playPayloadBase - PLAY_BUMP_BYTES && required <= 65536) break;
    const nextPayloadBase = align256(Math.max(compiled.bytes.length + PLAY_BUMP_BYTES, playPayloadBase + 256));
    if (nextPayloadBase === playPayloadBase) throw new Error('Could not place play program below its payload base');
    playPayloadBase = nextPayloadBase;
  }
  if (!compiled || compiled.bytes.length > playPayloadBase - PLAY_BUMP_BYTES) {
    throw new Error('Could not place play program below its payload base');
  }
  const blobLen = built.meshBlob.length;
  if (meshDataBase + blobLen > compiled.bytes.length) throw new Error('Mesh data blob extends past program image');
  const requiredBytes = entityDataBase + entityDataBytes + RUNTIME_RESERVE_BYTES;
  if (requiredBytes > 65536) throw new Error(`Play RAM budget exceeded: ${requiredBytes} > 65536`);
  const stage7Base = {
    payloadBase: playPayloadBase, payloadBytes,
    propBase, propBytes, texMeshSlots, seesawRaw, propGroups,
  };
  const propsViewScript = buildStage7PropsViewScript(stage7Base);
  let propsViewCompiled;
  try {
    propsViewCompiled = await assembleBscript(propsViewScript);
  } catch (err) {
    throw new Error('props view script compile failed: ' + err.message);
  }
  const warpMeshBlob = buildMarkerMesh(PROP_SLOTS.warpMarker, WARP_MARKER.color, WARP_MARKER.widthRaw, WARP_MARKER.heightRaw).bytes;
  let propsWarpViewScript = null;
  let propsWarpViewCompiled = null;
  let warpViewMeshBaseGuess = 1;
  for (let inner = 0; inner < 6; inner++) {
    propsWarpViewScript = buildStage7WarpViewScript(propGroups, warpViewMeshBaseGuess);
    try {
      propsWarpViewCompiled = await assembleBscript(propsWarpViewScript);
    } catch (err) {
      throw new Error('props warp view script compile failed: ' + err.message);
    }
    const dataStart = propsWarpViewCompiled.bytes.length - warpMeshBlob.length;
    if (dataStart < 0) throw new Error('Could not locate props warp view embedded mesh blob');
    const actual = propsWarpViewCompiled.bytes.subarray(dataStart);
    if (actual.length !== warpMeshBlob.length || !Buffer.from(actual).equals(Buffer.from(warpMeshBlob))) {
      throw new Error(`Props warp view embedded mesh blob mismatch after compile (blobLen=${warpMeshBlob.length} dataStart=${dataStart} compiledLen=${propsWarpViewCompiled.bytes.length} actual=${Buffer.from(actual).toString('hex').slice(0, 80)} expected=${Buffer.from(warpMeshBlob).toString('hex').slice(0, 80)})`);
    }
    if (dataStart === warpViewMeshBaseGuess) break;
    warpViewMeshBaseGuess = dataStart;
  }
  const entitiesViewScript = buildStage7EntitiesViewScript(
    { entityDataBase, entityDataBytes }, entityAssets, entityTables,
  );
  let entitiesViewCompiled;
  try {
    entitiesViewCompiled = await assembleBscript(entitiesViewScript);
  } catch (err) {
    throw new Error('entities view script compile failed: ' + err.message);
  }
  return {
    built, compiled, script: built.source,
    entitiesViewScript, entitiesViewCompiled,
    payloadBase: playPayloadBase, payloadBytes,
    collisionBase, collisionBytes,
    spawnBase, spawnBytes,
    propBase, propBytes,
    playerGeomBase, playerGeomBytes,
    entityDataBase, entityDataBytes, entityStateBase,
    entitySystem, entityBank9,
    meshDataBase, meshBytes: built.meshes.totalBytes,
    requiredBytes, headroomBytes: 65536 - requiredBytes,
    texMeshSlots, playTexMeshSlots, atlasSlot, flatMeshSlots, collisionSpecs,
    mapSlots: slotInfo.mapSlots, seesawSlot: slotInfo.seesawSlot, seesawRaw,
    gateSlot: slotInfo.gateSlot, grateSlot: slotInfo.grateSlot,
    propGroups, propsViewScript, propsViewCompiled,
    propsWarpViewScript, propsWarpViewCompiled,
  };
}

export async function generateBobombPlay(options = {}) {
  const assetsDir = path.resolve(options.assetsDir || DEFAULT_ASSETS_DIR);
  const outDir = path.resolve(options.outDir || assetsDir);
  const decompDir = path.resolve(options.decompDir || DEFAULT_DECOMP);
  const romPath = path.resolve(options.romPath || (options.decompDir ? path.join(decompDir, 'Super Mario 64 (USA).z64') : DEFAULT_ROM));
  const assets = loadBobombAssets(assetsDir);
  const propAssets = await loadPropAssets({ decompDir, romPath, mapManifest: assets.manifest });
  const playerAssets = await loadPlayerModelAssets({ decompDir, romPath });
  const entityAssets = loadEntityAssets({ mapManifest: assets.manifest, decompDir, romPath });
  const entityTables = buildEntityPlacementTables(assets.manifest);
  const entityBank9 = Buffer.concat([
    Buffer.from(entityAssets.geometryPayload),
    Buffer.from(entityTables.bytes),
  ]);
  const sim = createPlaySim(assets);
  const reachability = buildReachability(assets, sim);
  if (!reachability.validation.allOk) {
    throw new Error('Reachability route validation failed: ' + JSON.stringify(reachability.validation.results));
  }
  const play = await compilePlay(assets, propAssets, playerAssets, entityAssets, entityTables, entityBank9, options);
  const bsrom = buildStage7Bsrom(assets, propAssets, playerAssets, entityAssets, entityBank9);
  const manifest = assets.manifest;
  const playScriptPath = path.join(outDir, 'bobomb_play.bs');
  const playManifestPath = path.join(outDir, DEFAULT_PLAY_MANIFEST);
  const reachabilityPath = path.join(outDir, DEFAULT_REACHABILITY_FILE);
  const bsromPath = path.join(outDir, DEFAULT_BSROM_FILE);
  const propsViewPath = path.join(outDir, DEFAULT_PROPS_VIEW_FILE);
  const propsWarpViewPath = path.join(outDir, DEFAULT_PROPS_WARP_VIEW_FILE);
  const entitiesViewPath = path.join(outDir, DEFAULT_ENTITIES_VIEW_FILE);
  const scriptSha = sha256(play.script);
  const compiledSha = sha256(play.compiled.bytes);
  const propsViewSha = sha256(play.propsViewScript);
  const propsWarpViewSha = sha256(play.propsWarpViewScript);
  const entitiesViewSha = sha256(play.entitiesViewScript);
  const propSlotsByKey = Object.fromEntries(['treeLeft', 'treeRight', 'signBack', 'signFront'].map((key) => {
    const s = propAssets.slots[key];
    return [key, {
      runtimeSlot: s.runtimeSlot,
      geometryOffsets: {
        vertexOffset: s.addresses.vertexOffset,
        triangleOffset: s.addresses.triangleOffset,
        uvOffset: s.addresses.uvOffset,
      },
      vertexCount: s.vertexCount,
      triangleCount: s.triangleCount,
    }];
  }));
  const treeVertexCount = propAssets.slots.treeLeft.vertexCount + propAssets.slots.treeRight.vertexCount;
  const treeTriangleCount = propAssets.slots.treeLeft.triangleCount + propAssets.slots.treeRight.triangleCount;
  const treeSourceTriangles = propAssets.slots.treeLeft.sourceTriangles + propAssets.slots.treeRight.sourceTriangles;
  const signVertexCount = propAssets.slots.signBack.vertexCount + propAssets.slots.signFront.vertexCount;
  const signTriangleCount = propAssets.slots.signBack.triangleCount + propAssets.slots.signFront.triangleCount;
  const signSourceTriangles = propAssets.slots.signBack.sourceTriangles + propAssets.slots.signFront.sourceTriangles;
  const playerFlat = playerAssets.slots.flat;
  const playerAtlas = playerAssets.slots.atlas;
  const playerFlatGeom = playerAssets.geometryLayout.flat;
  const playerAtlasGeom = playerAssets.geometryLayout.atlas;
  const slotEntries = [
    ...play.mapSlots.map((s) => ({
      runtimeSlot: s.slot,
      kind: 'map',
      source: 'frozen map area1 (bank 1 payload + bank 0 texture)',
      model: s.model,
    })),
    { runtimeSlot: PLAYER_FLAT_SLOT, kind: 'player-model-flat-mesh', source: 'bank 7 player geometry payload (untextured flat body)', model: 'mario_medium_poly_flat' },
    { runtimeSlot: PLAYER_ATLAS_SLOT, kind: 'player-model-textured-mesh', source: 'bank 7 player geometry payload + bank 6 Mario atlas', model: 'mario_medium_poly_atlas' },
    { runtimeSlot: PROP_SLOTS.grateDoor, kind: 'prop-mesh', source: 'frozen map payload bank 1 (map slot 18) + bank 0 texture', model: 'grate_door' },
    { runtimeSlot: play.seesawSlot.slot, kind: 'prop-mesh', source: 'frozen map payload bank 1 (map slot 19) + bank 0 texture', model: 'seesaw_platform' },
    { runtimeSlot: ELEVATOR_SLOT, kind: 'platform-mesh', source: 'embedded runtime mesh (checkerboard lift)', model: 'checkerboard_lift' },
    { runtimeSlot: CANNON_MARKER_SLOT, kind: 'marker-mesh', source: 'embedded runtime mesh (launcher marker)', model: 'cannon_launcher_marker' },
    { runtimeSlot: PROP_SLOTS.chainChompGate, kind: 'prop-mesh', source: 'frozen map payload bank 1 (map slot 17) + bank 0 texture', model: 'chain_chomp_gate' },
    { runtimeSlot: PROP_SLOTS.treeLeft, kind: 'prop-textured-billboard', source: 'bank 5 prop package + bank 4 textures', model: 'bubbly_tree_geo' },
    { runtimeSlot: PROP_SLOTS.treeRight, kind: 'prop-textured-billboard', source: 'bank 5 prop package + bank 4 textures', model: 'bubbly_tree_geo' },
    { runtimeSlot: PROP_SLOTS.signBack, kind: 'prop-textured-mesh', source: 'bank 5 prop package + bank 4 textures', model: 'wooden_signpost_geo' },
    { runtimeSlot: PROP_SLOTS.signFront, kind: 'prop-textured-mesh', source: 'bank 5 prop package + bank 4 textures', model: 'wooden_signpost_geo' },
    { runtimeSlot: PROP_SLOTS.warpMarker, kind: 'marker-mesh', source: 'embedded runtime mesh (warp node marker)', model: 'warp_node_marker' },
    { runtimeSlot: ENTITY_RUNTIME_SLOT, kind: 'entity-dynamic-slot', source: 'bank 9 entity geometry+tables + bank 8 entity textures (per-type TEXMESHDEF rebind)', model: 'tier2_core_entities' },
  ].sort((a, b) => a.runtimeSlot - b.runtimeSlot);
  const playManifest = {
    schema: 'bssembler-bobomb-play-manifest',
    version: 5,
    generator: 'tools/build-bobomb-play.mjs',
    source: {
      mapManifest: 'bobomb_map.manifest.json',
      mapManifestSha256: assets.manifestSha256,
      mapBsromSha256: assets.bsromSha256,
      reachability: DEFAULT_REACHABILITY_FILE,
      reachabilitySha256: null,
      frozenStage0To5Preserved: true,
      handednessCorrection: manifest.coordinateSystem?.handednessCorrection || null,
      note: 'bobomb_map.manifest.json and bobomb_map.bsrom are not rewritten by the Stage 7 play builder; they carry the v2 handedness correction from the map importer.',
      propSource: {
        module: 'tools/sm64/actor-props.mjs',
        schema: propAssets.schema,
        version: propAssets.version,
        romSha1: propAssets.sources.romSha1,
        assetsFile: propAssets.sources.assetsFile,
        tree: propAssets.sources.tree,
        signpost: propAssets.sources.signpost,
      },
      playerSource: {
        module: 'tools/sm64/player-model.mjs',
        schema: playerAssets.schema,
        version: playerAssets.version,
        romSha1: playerAssets.sources.romSha1,
        assetsFile: playerAssets.sources.assetsFile,
        modelFile: playerAssets.sources.modelFile,
        geoFile: playerAssets.sources.geoFile,
        animFile: playerAssets.sources.animFile,
        pose: playerAssets.sources.pose,
      },
      entitySource: {
        module: 'tools/sm64/entity-props.mjs',
        tablesModule: 'tools/sm64/entity-tables.mjs',
        schema: entityAssets.schema,
        version: entityAssets.version,
        romSha1: entityAssets.sources.romSha1,
        assetsFile: entityAssets.sources.assetsFile,
        entityAssets: entityAssets.sources.entityAssets,
      },
    },
    script: {
      file: 'bobomb_play.bs',
      sha256: scriptSha,
      scriptBytes: Buffer.byteLength(play.script, 'utf8'),
      compiledBytes: play.compiled.bytes.length,
      compiledSha256: compiledSha,
      runtime: 'tools/sm64/gameplay-runtime.mjs',
      fixedStepHz: 30,
    },
    bases: {
      payloadBase: play.payloadBase,
      collisionBase: play.collisionBase,
      spawnBase: play.spawnBase,
      propBase: play.propBase,
      playerGeomBase: play.playerGeomBase,
      entityDataBase: play.entityDataBase,
      entityStateBase: play.entityStateBase,
      meshDataBase: play.meshDataBase,
    },
    bsrom: {
      file: bsrom.file,
      format: bsrom.format,
      bytes: bsrom.bytes,
      sha256: bsrom.sha256,
      banks: bsrom.bankCount,
      bankBytes: bsrom.bankBytes,
      bankHashes: bsrom.bankHashes,
      frozenBanksPreserved: [0, 1, 2, 3],
      propTextureBank: PROP_TEXTURE_BANK,
      propPackageBank: PROP_PACKAGE_BANK,
      playerTextureBank: PLAYER_TEXTURE_BANK,
      playerGeometryBank: PLAYER_GEOMETRY_BANK,
      entityTextureBank: ENTITY_TEXTURE_BANK,
      entityGeometryBank: ENTITY_GEOMETRY_BANK,
    },
    propsView: {
      file: DEFAULT_PROPS_VIEW_FILE,
      sha256: propsViewSha,
      bytes: Buffer.byteLength(play.propsViewScript, 'utf8'),
      camera: { ...PROPS_VIEW_CAMERA },
    },
    propsWarpView: {
      file: DEFAULT_PROPS_WARP_VIEW_FILE,
      sha256: propsWarpViewSha,
      bytes: Buffer.byteLength(play.propsWarpViewScript, 'utf8'),
      camera: { ...PROPS_WARP_VIEW_CAMERA },
      markerSlot: PROP_SLOTS.warpMarker,
      markerMeshBytes: play.built.meshes.bySlot?.[PROP_SLOTS.warpMarker]?.bytes ?? null,
    },
    entitiesView: {
      file: DEFAULT_ENTITIES_VIEW_FILE,
      sha256: entitiesViewSha,
      bytes: Buffer.byteLength(play.entitiesViewScript, 'utf8'),
      compiledBytes: play.entitiesViewCompiled.bytes.length,
      camera: { ...ENTITIES_VIEW_CAMERA },
      showcase: ENTITIES_VIEW_SHOWCASE.map((s) => ({ ...s })),
    },
    collisionSlots: play.collisionSpecs.map(({ slot, dataset }) => ({
      slot,
      datasetId: dataset.id,
      datasetName: dataset.name,
      vertexOffset: dataset.vertexOffset,
      triangleOffset: dataset.triangleOffset,
      vertexCount: dataset.vertexCount,
      triangleCount: dataset.triangleCount,
    })),
    collisionDatasetsUsed: PLAY_COLLISION_DATASET_IDS,
    player: {
      placeholder: false,
      kind: 'mario-player-model',
      model: 'mario_medium_poly',
      lod: 'medium_poly_body',
      pose: playerAssets.sources.pose,
      facing: 'yaw',
      slots: [PLAYER_FLAT_SLOT, PLAYER_ATLAS_SLOT],
      flatSlot: PLAYER_FLAT_SLOT,
      atlasSlot: PLAYER_ATLAS_SLOT,
      flat: {
        vertexCount: playerFlat.vertexCount,
        triangleCount: playerFlat.triangleCount,
        sourceTriangles: playerFlat.sourceTriangles ?? 466,
        addresses: { ...playerFlatGeom },
      },
      atlas: {
        vertexCount: playerAtlas.vertexCount,
        triangleCount: playerAtlas.triangleCount,
        sourceTriangles: playerAtlas.sourceTriangles ?? 48,
        addresses: { ...playerAtlasGeom },
        texture: {
          bank: PLAYER_TEXTURE_BANK,
          offset: playerAssets.textureManifest[0].offset,
          length: playerAssets.textureManifest[0].length,
          width: playerAssets.atlas.width,
          height: playerAssets.atlas.height,
          headerByte0: playerAssets.atlas.headerByte0,
          colorKey: playerAssets.atlas.colorKey,
        },
      },
      atlasTiles: playerAssets.atlas.tiles.map((t) => ({ ...t })),
      counts: { ...playerAssets.counts },
      boundsRaw: { min: [...playerAssets.boundsRaw.min], max: [...playerAssets.boundsRaw.max] },
      textureBankBytes: playerAssets.textureBank.length,
      geometryBankBytes: playerAssets.geometryPayload.length,
      geometryBase: play.playerGeomBase,
      geometrySha256: playerAssets.geometrySha256,
      textureSha256: playerAssets.textureSha256,
      meshDataBase: play.meshDataBase,
    },
    spawn: {
      recordIndex: 0,
      recordBase: play.spawnBase + 8,
      yawByte: manifest.play?.spawn?.yawByte ?? 160,
      positionRawQ88: manifest.play?.spawn?.positionRawQ88 ?? [3279, 0, 3232],
      source: 'BSPN record 0 (MARIO_POS) in mirrored bank 3',
    },
    controls: { ...GAMEPLAY_KEY_CODES, entityTelemetry: ENTITY_TELEMETRY_KEY },
    controlsDoc: GAMEPLAY_CONTROLS,
    telemetry: {
      key: GAMEPLAY_KEY_CODES.telemetry,
      count: GAMEPLAY_TELEMETRY_FIELDS.length,
      fields: [...GAMEPLAY_TELEMETRY_FIELDS],
    },
    entityTelemetry: {
      key: ENTITY_TELEMETRY_KEY,
      count: GAMEPLAY_ENTITY_TELEMETRY_FIELDS.length,
      fields: [...GAMEPLAY_ENTITY_TELEMETRY_FIELDS],
    },
    physics: { ...GAMEPLAY_PHYSICS_DEFAULTS },
    meshes: {
      totalBytes: play.built.meshes.totalBytes,
      layout: play.built.meshes.layout.map((e) => ({
        slot: e.slot, address: e.address, byteOffset: e.byteOffset, bytes: e.bytes,
        vertexCount: e.vertexCount, triangleCount: e.triangleCount,
      })),
    },
    slots: {
      limit: STAGE7_SLOT_SUMMARY.limit,
      used: STAGE7_SLOT_SUMMARY.used,
      free: [...STAGE7_SLOT_SUMMARY.free],
      map: [...STAGE7_SLOT_SUMMARY.map],
      playerModel: [...STAGE7_SLOT_SUMMARY.playerModel],
      entityRuntime: [...STAGE7_SLOT_SUMMARY.entityRuntime],
      stage6Runtime: [...STAGE7_SLOT_SUMMARY.stage6Runtime],
      newProps: [...STAGE7_SLOT_SUMMARY.newProps],
      entries: slotEntries,
    },
    propTextures: {
      bank: PROP_TEXTURE_BANK,
      bytes: propAssets.textureBank.length,
      count: propAssets.textureManifest.length,
      blocks: propAssets.textureManifest,
    },
    propPackage: {
      bank: PROP_PACKAGE_BANK,
      bytes: propAssets.packageBank.length,
      sha256: sha256(propAssets.packageBank),
      magic: 'BPRP',
      version: 1,
      headerBytes: PROP_PACKAGE_HEADER_BYTES,
      geometry: {
        offset: propAssets.packageLayout.geometry.offset,
        bytes: propAssets.packageLayout.geometry.bytes,
        endOffset: propAssets.packageLayout.geometry.endOffset,
        sha256: propAssets.packageLayout.geometry.sha256,
      },
      tables: propAssets.packageLayout.tables,
      slots: propSlotsByKey,
    },
    entityTextures: {
      bank: ENTITY_TEXTURE_BANK,
      bytes: entityAssets.textureBank.length,
      count: entityAssets.textureManifest.length,
      blocks: entityAssets.textureManifest,
    },
    entityGeometry: {
      bank: ENTITY_GEOMETRY_BANK,
      bytes: entityAssets.geometryPayload.length,
      sha256: entityAssets.geometrySha256,
      layout: entityAssets.geometryLayout,
      tableOffset: entityAssets.geometryPayload.length,
      tableBytes: entityTables.bytes.length,
      packageBytes: entityBank9.length,
      packageSha256: sha256(entityBank9),
    },
    entityTables: {
      recordBytes: entityTables.recordBytes,
      stateBase: play.entityStateBase,
      stateBytes: entityTables.stateBytes,
      bytes: entityTables.bytes.length,
      sha256: entityTables.bytesSha256,
      list: entityTables.tableList,
    },
    entities: {
      selectedFromPlacements: entityAssets.counts.selectedByType,
      expansion: {
        yellowCoins: { sourceRecords: entityAssets.counts.selectedByType.yellowCoin, expandedRecords: entityTables.tables.yellowCoin.count, formations: entityAssets.counts.yellowCoinFormations, singles: entityAssets.counts.yellowCoinSingles },
        goombas: { sourceRecords: entityAssets.counts.selectedByType.goomba, expandedRecords: entityTables.tables.goomba.count, tripletSpawners: entityAssets.counts.goombaTripletSpawners, singles: entityAssets.counts.goombaSingles },
      },
      tables: Object.fromEntries(ENTITY_TABLE_KEYS.map((key) => {
        const t = entityTables.tables[key];
        return [key, {
          sourceTypeKey: entityAssets.entityTypes[key].typeKey,
          typeId: entityAssets.entityTypes[key].typeId,
          textureKey: entityAssets.entityTypes[key].textureKey,
          drawMode: entityAssets.entityTypes[key].drawMode,
          widthRaw: entityAssets.entityTypes[key].widthRaw,
          heightRaw: entityAssets.entityTypes[key].heightRaw,
          pickRadiusRaw: entityAssets.entityTypes[key].pickRadiusRaw,
          pickHeightRaw: entityAssets.entityTypes[key].pickHeightRaw,
          tableOffset: t.offset,
          stateOffset: t.stateOffset,
          recordBytes: t.recordBytes,
          count: t.count,
          sha256: entityTables.tableList.find((x) => x.key === key).sha256,
          records: t.records.map((r) => ({ ...r })),
        }];
      })),
      hiddenRedCoinStar: entityTables.hiddenRedCoinStar,
      hiddenStar: entityTables.hiddenStar,
      hiddenOneUps: entityTables.hiddenOneUps,
      runtimeSlot: ENTITY_RUNTIME_SLOT,
      dynamicSlotRebind: true,
      rules: {
        yellowCoin: { pickup: 'player overlap; coins += 1; state cleared' },
        redCoin: { pickup: 'player overlap; redCoins += 1; state cleared; 8 triggers hidden red-coin star' },
        bobomb: { stomp: 'falling player above base defeats -> +1 coin; side contact damages health with 30-frame invulnerability' },
        goomba: { stomp: 'falling player above base defeats -> +1 coin; side contact damages health with 30-frame invulnerability' },
        breakableBox: { break: 'falling player above base; small or param 1 -> +3 coins, param 2 -> +5; state cleared' },
        oneUp: { pickup: 'lives += 1; state cleared' },
        heart: { pickup: 'health = min(8, health + 4); state cleared' },
        star: { pickup: 'stars += 1; state cleared' },
        hiddenRedCoinStar: { pickup: 'visible/collectible when 8 red coins collected; +1 star' },
      },
      deferred: [
        'yellow_coin_spin_animation',
        'bobomb_fuse_chase_explosion',
        'goomba_walk_animation',
        'hidden_star_trigger_puzzle',
        'hidden_1up_triggers',
        'item_spawn_from_boxes',
        'particles',
      ],
    },
    props: {
      seesaw_platform: {
        selected: true,
        geometry: { slot: play.seesawSlot.slot, placement: play.seesawRaw },
        collision: { datasetId: 4, slot: collisionDatasetSlot(play, 4) },
      },
      checkerboard_lift: {
        selected: true,
        ...PLAY_PLATFORMS[0],
        meshSlot: ELEVATOR_SLOT,
      },
      cannon_launcher: {
        selected: true,
        ...PLAY_LAUNCHERS[0],
        meshSlot: CANNON_MARKER_SLOT,
      },
      bubble_trees: {
        selected: true,
        count: propAssets.props.bubbleTrees.count,
        typeKey: propAssets.props.bubbleTrees.typeKey,
        runtimeSlots: [...propAssets.props.bubbleTrees.runtimeSlots],
        model: 'bubbly_tree_geo',
        billboard: true,
        sourceTriangles: treeSourceTriangles,
        triangleCount: treeTriangleCount,
        vertexCount: treeVertexCount,
        placements: propAssets.props.bubbleTrees.placements.map((p) => ({
          placementIndex: p.placementIndex,
          xRaw: p.xRaw,
          yRaw: p.yRaw,
          zRaw: p.zRaw,
        })),
      },
      signposts: {
        selected: true,
        count: propAssets.props.signposts.count,
        typeKey: propAssets.props.signposts.typeKey,
        runtimeSlots: [...propAssets.props.signposts.runtimeSlots],
        model: 'wooden_signpost_geo',
        billboard: false,
        geoScaleSource: propAssets.props.signposts.geoScaleSource,
        geoScaleFactor: propAssets.props.signposts.geoScaleFactor,
        scale16: propAssets.props.signposts.scale16,
        sourceTriangles: signSourceTriangles,
        triangleCount: signTriangleCount,
        vertexCount: signVertexCount,
        placements: propAssets.props.signposts.placements.map((p) => ({
          placementIndex: p.placementIndex,
          xRaw: p.xRaw,
          yRaw: p.yRaw,
          zRaw: p.zRaw,
          yawByte: p.yawByte,
        })),
      },
      warp_nodes: {
        selected: true,
        count: propAssets.props.warps.count,
        typeKey: propAssets.props.warps.typeKey,
        runtimeSlot: propAssets.props.warps.runtimeSlot,
        visualOnly: true,
        behaviorDeferred: true,
        marker: {
          meshSlot: PROP_SLOTS.warpMarker,
          color: [...WARP_MARKER.color],
          widthRaw: WARP_MARKER.widthRaw,
          heightRaw: WARP_MARKER.heightRaw,
          shape: WARP_MARKER.shape,
        },
        placements: propAssets.props.warps.placements.map((p) => ({
          placementIndex: p.placementIndex,
          param: p.param,
          nodeName: p.nodeName,
          xRaw: p.xRaw,
          yRaw: p.yRaw,
          zRaw: p.zRaw,
          yawByte: p.yawByte,
        })),
      },
      chain_chomp_gate: {
        selected: true,
        visualOnly: true,
        collision: false,
        runtimeSlot: PROP_SLOTS.chainChompGate,
        mapSlot: 17,
        placement: {
          placementIndex: propAssets.props.chainChompGate.placement.placementIndex,
          xRaw: propAssets.props.chainChompGate.placement.xRaw,
          yRaw: propAssets.props.chainChompGate.placement.yRaw,
          zRaw: propAssets.props.chainChompGate.placement.zRaw,
          yawByte: propAssets.props.chainChompGate.placement.yawByte,
        },
      },
      grate_door: {
        selected: true,
        visualOnly: true,
        collision: false,
        runtimeSlot: PROP_SLOTS.grateDoor,
        mapSlot: 18,
        halfWidthSm64: 320,
        parent: {
          placementIndex: propAssets.props.grateDoor.parent.placementIndex,
          xRaw: propAssets.props.grateDoor.parent.xRaw,
          yRaw: propAssets.props.grateDoor.parent.yRaw,
          zRaw: propAssets.props.grateDoor.parent.zRaw,
          yawByte: propAssets.props.grateDoor.parent.yawByte,
        },
        halves: propAssets.props.grateDoor.halves.map((h) => ({
          xRaw: h.xRaw,
          yRaw: h.yRaw,
          zRaw: h.zRaw,
          yawByte: h.yawByte,
        })),
      },
      excluded: [],
      deferred: [
        'signpost_dialogs',
        'tree_pole_collision',
        'warp_teleport',
        'grate_opening',
        'chain_chomp_gate_break',
        'seesaw_tilt',
        'particles',
      ],
    },
    routes: {
      source: DEFAULT_REACHABILITY_FILE,
      allValidated: reachability.validation.allOk,
      count: Object.keys(reachability.validation.results).length,
      mountainWaypoints: reachability.routes.mountain.waypoints.length,
      bridgeWaypoints: reachability.routes.bridge.waypoints.length,
      redCoinWaypoints: reachability.routes.redCoins.map((r) => ({ name: r.name, count: r.waypoints.length })),
      fallWaypoints: reachability.routes.fall.waypoints.length,
    },
    budget: {
      programBytes: play.compiled.bytes.length,
      payloadBase: play.payloadBase,
      payloadBytes: play.payloadBytes,
      collisionBase: play.collisionBase,
      collisionBytes: play.collisionBytes,
      spawnBase: play.spawnBase,
      spawnBytes: play.spawnBytes,
      propBase: play.propBase,
      propBytes: play.propBytes,
      propTextureBytes: propAssets.textureBank.length,
      playerGeomBase: play.playerGeomBase,
      playerGeomBytes: play.playerGeomBytes,
      playerTextureBytes: playerAssets.textureBank.length,
      entityDataBase: play.entityDataBase,
      entityDataBytes: play.entityDataBytes,
      entityTextureBytes: entityAssets.textureBank.length,
      entityStateBase: play.entityStateBase,
      entityStateBytes: entityTables.stateBytes,
      meshDataBase: play.meshDataBase,
      meshBytes: play.meshBytes,
      meshDataNote: 'mesh tables are embedded inside the compiled program image after EXT (not a separate RAM allocation)',
      runtimeReserveBytes: RUNTIME_RESERVE_BYTES,
      requiredBytes: play.requiredBytes,
      headroomBytes: play.headroomBytes,
      limitBytes: 65536,
      ok: play.requiredBytes <= 65536,
    },
    files: {
      play: 'bobomb_play.bs',
      manifest: DEFAULT_PLAY_MANIFEST,
      reachability: DEFAULT_REACHABILITY_FILE,
      bsrom: DEFAULT_BSROM_FILE,
      propsView: DEFAULT_PROPS_VIEW_FILE,
      propsWarpView: DEFAULT_PROPS_WARP_VIEW_FILE,
      entitiesView: DEFAULT_ENTITIES_VIEW_FILE,
    },
  };
  const reachabilityJson = JSON.stringify(reachability, null, 2) + '\n';
  playManifest.source.reachabilitySha256 = sha256(reachabilityJson);
  const playManifestJson = JSON.stringify(playManifest, null, 2) + '\n';

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(playScriptPath, play.script, 'utf8');
  fs.writeFileSync(playManifestPath, playManifestJson, 'utf8');
  fs.writeFileSync(reachabilityPath, reachabilityJson, 'utf8');
  fs.writeFileSync(bsromPath, bsrom.text, 'utf8');
  fs.writeFileSync(propsViewPath, play.propsViewScript, 'utf8');
  fs.writeFileSync(propsWarpViewPath, play.propsWarpViewScript, 'utf8');
  fs.writeFileSync(entitiesViewPath, play.entitiesViewScript, 'utf8');

  return {
    playManifest,
    playManifestJson,
    reachability,
    reachabilityJson,
    playScript: play.script,
    propsViewScript: play.propsViewScript,
    propsWarpViewScript: play.propsWarpViewScript,
    entitiesViewScript: play.entitiesViewScript,
    bsromText: bsrom.text,
    compiledBytes: play.compiled.bytes,
    propsViewCompiledBytes: play.propsViewCompiled.bytes,
    propsWarpViewCompiledBytes: play.propsWarpViewCompiled.bytes,
    entitiesViewCompiledBytes: play.entitiesViewCompiled.bytes,
    propAssets,
    entityAssets,
    entityTables,
    entityBank9,
    play: {
      payloadBase: play.payloadBase,
      payloadBytes: play.payloadBytes,
      collisionBase: play.collisionBase,
      collisionBytes: play.collisionBytes,
      spawnBase: play.spawnBase,
      spawnBytes: play.spawnBytes,
      propBase: play.propBase,
      propBytes: play.propBytes,
      playerGeomBase: play.playerGeomBase,
      entityDataBase: play.entityDataBase,
      entityStateBase: play.entityStateBase,
      meshDataBase: play.meshDataBase,
      meshBytes: play.meshBytes,
      requiredBytes: play.requiredBytes,
      headroomBytes: play.headroomBytes,
    },
    assets,
    paths: {
      play: playScriptPath,
      manifest: playManifestPath,
      reachability: reachabilityPath,
      bsrom: bsromPath,
      propsView: propsViewPath,
      propsWarpView: propsWarpViewPath,
      entitiesView: entitiesViewPath,
    },
  };
}

function collisionDatasetSlot(play, datasetId) {
  const e = play.collisionSpecs.find((x) => x.dataset.id === datasetId);
  return e ? e.slot : null;
}

export { Collision };
