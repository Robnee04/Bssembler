// Bob-omb Battlefield Stage 6 profile (Slice 2).
//
// Builds the final playable-for-Stage-6 artifact set on top of the frozen
// Stage 0-5 map import:
//   * bobomb_play.bs            generated playable script (shared gameplay runtime)
//   * bobomb_play.manifest.json Stage 6 play metadata (bases, controls, props,
//                                routes summary, hashes, RAM budget)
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
import { decodeCollisionPackage } from '../encoders.mjs';
import { quantizeQ88, quantizeMirroredXQ88, mirrorYawByte } from '../geometry.mjs';
import { sha256, align256 } from '../util.mjs';
import {
  buildGameplayProgram,
  GAMEPLAY_PHYSICS_DEFAULTS,
  GAMEPLAY_KEY_CODES,
  GAMEPLAY_CONTROLS,
  GAMEPLAY_TELEMETRY_FIELDS,
  PLATFORM_METHOD,
  LAUNCHER_METHOD,
} from '../gameplay-runtime.mjs';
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

export const PLAY_PLATFORMS = Object.freeze([
  Object.freeze({
    id: 0,
    name: 'checkerboard_lift',
    meshSlot: ELEVATOR_SLOT,
    xRaw: -806,
    zRaw: 2233,
    halfX: 120,
    halfZ: 80,
    yMin: 8,
    yMax: 520,
    yStart: 8,
    speed: 4,
    attachToleranceRaw: 52,
    colors: Object.freeze({ light: Object.freeze([235, 235, 235]), dark: Object.freeze([45, 45, 45]) }),
    note: 'simplified Beat-6 lift for red coin 5 at the decomp checkerboard elevator placement',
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
    drawTargetMarker: true,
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
      // Red coin 5: elevator/lift to the decomp checkerboard elevator height.
      const board = { x: PLAY_PLATFORMS[0].xRaw, y: 0, z: PLAY_PLATFORMS[0].zRaw };
      const plan = walkPlan(sim, spawnState, board, { tolerance: 36, yTolerance: 50 });
      if (!plan.ok) throw new Error('Failed to plan elevator approach: ' + plan.reason);
      const waypoints = plan.waypoints.map((p) => routeWaypoint(p));
      waypoints[waypoints.length - 1] = { ...waypoints[waypoints.length - 1], action: 'elevator', waitMinY: 450 };
      const route = {
        name, kind: 'redCoin', coinIndex: idx, coinNumber: number,
        waypoints,
        target: { x: cx, y: cy, z: cz },
        targetFloor: 8,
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
      reason: 'red_coin_5 is 490 raw above the area1 floor with no static support at its XZ; the shared lift platform reaches the coin height.',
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
      checkerboard_lift: { meshSlot: ELEVATOR_SLOT, xRaw: -806, zRaw: 2233, halfX: 120, halfZ: 80, yMin: 8, yMax: 520, speed: 4, geometry: true, collision: 'runtime-platform' },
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

async function compilePlay(assets, options) {
  const manifest = assets.manifest;
  const payloadBytes = manifest.payload.bytes;
  const collisionBytes = manifest.collision.package.bytes;
  const spawnBytes = manifest.spawnTable.package.bytes;
  const mapSlots = manifest.slots.filter((s) => s.model === 'bob_omb_battlefield_area1');
  const seesawSlot = manifest.slots.find((s) => s.model === 'seesaw_platform');
  if (!seesawSlot) throw new Error('Missing seesaw_platform slot in map manifest');
  const seesawDataset = manifest.collision.datasets.find((d) => d.id === 4);
  if (!seesawDataset || !seesawDataset.placement) throw new Error('Missing seesaw_placed dataset placement');
  const seesawRaw = placementToRaw(seesawDataset.placement);
  const collisionSpecs = PLAY_COLLISION_DATASET_IDS.map((datasetId) => {
    const ds = manifest.collision.datasets.find((d) => d.id === datasetId);
    if (!ds) throw new Error(`Missing collision dataset ${datasetId}`);
    return { slot: datasetId === 0 ? 0 : 1, dataset: ds };
  });
  const texMeshSlots = [
    ...mapSlots.map((s) => ({ ...s })),
    { ...seesawSlot },
  ];

  let playPayloadBase = 4096;
  let built = null;
  let compiled = null;
  let collisionBase = 0, spawnBase = 0, meshDataBase = 0;
  for (let attempt = 0; attempt < 16; attempt++) {
    collisionBase = align256(playPayloadBase + payloadBytes);
    spawnBase = align256(collisionBase + collisionBytes);
    const buildAtMeshBase = async (meshBaseGuess) => {
      const builtCandidate = buildGameplayProgram({
        title: 'Bob-omb Battlefield Stage 6 playable vertical slice (generated; do not edit by hand)',
        loadBanks: [
          { bank: 1, address: playPayloadBase, bytes: payloadBytes },
          { bank: 2, address: collisionBase, bytes: collisionBytes },
          { bank: 3, address: spawnBase, bytes: spawnBytes },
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
        texMeshSlots,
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
        collisionSlots: collisionSpecs,
        player: {
          slot: PLAYER_PLACEHOLDER_SLOT,
          widthRaw: 48,
          heightRaw: 80,
          zOffsetRaw: 8,
          color: [230, 48, 48],
        },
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
    const required = spawnBase + spawnBytes + RUNTIME_RESERVE_BYTES;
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
  const requiredBytes = spawnBase + spawnBytes + RUNTIME_RESERVE_BYTES;
  if (requiredBytes > 65536) throw new Error(`Play RAM budget exceeded: ${requiredBytes} > 65536`);
  return {
    built, compiled, script: built.source,
    payloadBase: playPayloadBase, payloadBytes,
    collisionBase, collisionBytes,
    spawnBase, spawnBytes,
    meshDataBase, meshBytes: built.meshes.totalBytes,
    requiredBytes, headroomBytes: 65536 - requiredBytes,
    texMeshSlots, collisionSpecs, mapSlots, seesawSlot, seesawRaw,
  };
}

export async function generateBobombPlay(options = {}) {
  const assetsDir = path.resolve(options.assetsDir || DEFAULT_ASSETS_DIR);
  const outDir = path.resolve(options.outDir || assetsDir);
  const assets = loadBobombAssets(assetsDir);
  const sim = createPlaySim(assets);
  const reachability = buildReachability(assets, sim);
  if (!reachability.validation.allOk) {
    throw new Error('Reachability route validation failed: ' + JSON.stringify(reachability.validation.results));
  }
  const play = await compilePlay(assets, options);
  const manifest = assets.manifest;
  const playScriptPath = path.join(outDir, 'bobomb_play.bs');
  const playManifestPath = path.join(outDir, DEFAULT_PLAY_MANIFEST);
  const reachabilityPath = path.join(outDir, DEFAULT_REACHABILITY_FILE);
  const scriptSha = sha256(play.script);
  const compiledSha = sha256(play.compiled.bytes);
  const playManifest = {
    schema: 'bssembler-bobomb-play-manifest',
    version: 2,
    generator: 'tools/build-bobomb-play.mjs',
    source: {
      mapManifest: 'bobomb_map.manifest.json',
      mapManifestSha256: assets.manifestSha256,
      mapBsromSha256: assets.bsromSha256,
      reachability: DEFAULT_REACHABILITY_FILE,
      reachabilitySha256: null,
      frozenStage0To5Preserved: true,
      handednessCorrection: manifest.coordinateSystem?.handednessCorrection || null,
      note: 'bobomb_map.manifest.json and bobomb_map.bsrom are not rewritten by the Stage 6 play builder; they carry the v2 handedness correction from the map importer.',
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
      meshDataBase: play.meshDataBase,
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
      placeholder: true,
      slot: play.built.meshes.player.slot,
      ...play.built.meshes.player.meta,
      bytes: play.built.meshes.player.bytes.length,
      meshDataBase: play.meshDataBase,
    },
    spawn: {
      recordIndex: 0,
      recordBase: play.spawnBase + 8,
      yawByte: manifest.play?.spawn?.yawByte ?? 160,
      positionRawQ88: manifest.play?.spawn?.positionRawQ88 ?? [3279, 0, 3232],
      source: 'BSPN record 0 (MARIO_POS) in mirrored bank 3',
    },
    controls: { ...GAMEPLAY_KEY_CODES },
    controlsDoc: GAMEPLAY_CONTROLS,
    telemetry: {
      key: GAMEPLAY_KEY_CODES.telemetry,
      count: GAMEPLAY_TELEMETRY_FIELDS.length,
      fields: [...GAMEPLAY_TELEMETRY_FIELDS],
    },
    physics: { ...GAMEPLAY_PHYSICS_DEFAULTS },
    meshes: {
      totalBytes: play.built.meshes.totalBytes,
      layout: play.built.meshes.layout.map((e) => ({
        slot: e.slot, address: e.address, byteOffset: e.byteOffset, bytes: e.bytes,
        vertexCount: e.vertexCount, triangleCount: e.triangleCount,
      })),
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
      excluded: ['grate_door', 'chain_chomp_gate', 'scripted_warp_nodes'],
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
    },
  };
  const reachabilityJson = JSON.stringify(reachability, null, 2) + '\n';
  playManifest.source.reachabilitySha256 = sha256(reachabilityJson);
  const playManifestJson = JSON.stringify(playManifest, null, 2) + '\n';

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(playScriptPath, play.script, 'utf8');
  fs.writeFileSync(playManifestPath, playManifestJson, 'utf8');
  fs.writeFileSync(reachabilityPath, reachabilityJson, 'utf8');

  return {
    playManifest,
    playManifestJson,
    reachability,
    reachabilityJson,
    playScript: play.script,
    compiledBytes: play.compiled.bytes,
    play: {
      payloadBase: play.payloadBase,
      payloadBytes: play.payloadBytes,
      collisionBase: play.collisionBase,
      collisionBytes: play.collisionBytes,
      spawnBase: play.spawnBase,
      spawnBytes: play.spawnBytes,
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
    },
  };
}

function collisionDatasetSlot(play, datasetId) {
  const e = play.collisionSpecs.find((x) => x.dataset.id === datasetId);
  return e ? e.slot : null;
}

export { Collision };
