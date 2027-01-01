// Pure-JS reference simulator for the shared gameplay runtime (Slice 2).
//
// Mirrors the generated Bscript physics closely enough for deterministic
// headless play checks, route validation, collision tests and reachability
// analysis. It uses the same shared `src/engine/collision.js` query core that
// the emulator uses for COLFLOOR / COLWALL.
//
// Coordinates are signed Q8.8 integer "raw" values. The Bscript runtime stores
// positions biased by +32768 (u16); this simulator keeps signed raw values.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GAMEPLAY_PHYSICS_DEFAULTS } from './gameplay-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const Collision = require(path.join(ROOT, 'src', 'engine', 'collision.js'));

export const PLAY_SIM_DATASET_BUFFER_RAW = 39; // 78 SM64 units / 2
export const PLAY_SIM_KILL_Y_RAW_DEFAULT = GAMEPLAY_PHYSICS_DEFAULTS.killYRaw;

function roundTrunc(v) {
  return v < 0 ? Math.ceil(v) : Math.floor(v);
}

export function createGameplaySim(config = {}) {
  const physics = { ...GAMEPLAY_PHYSICS_DEFAULTS, ...(config.physics || {}) };
  // datasets may be an array in collision-slot order, or [{slot,dataset}].
  const rawDatasets = config.datasets || [];
  const datasets = [];
  if (rawDatasets.length && rawDatasets[0] && typeof rawDatasets[0] === 'object' && !Array.isArray(rawDatasets[0]) && 'dataset' in rawDatasets[0]) {
    for (const entry of rawDatasets) datasets[entry.slot] = entry.dataset;
  } else {
    for (let i = 0; i < rawDatasets.length; i++) datasets[i] = rawDatasets[i];
  }
  const slotCount = datasets.length;
  const platforms = (config.platforms || []).map((p, i) => ({
    id: p.id ?? i,
    xRaw: Math.round(p.xRaw),
    zRaw: Math.round(p.zRaw),
    halfX: Math.round(p.halfX),
    halfZ: Math.round(p.halfZ),
    yMin: Math.round(p.yMin),
    yMax: Math.round(p.yMax),
    yStart: Math.round(p.yStart == null ? p.yMin : p.yStart),
    speed: Math.round(p.speed == null ? 4 : p.speed),
    attachToleranceRaw: Math.round(p.attachToleranceRaw == null ? 48 : p.attachToleranceRaw),
    y: Math.round(p.yStart == null ? p.yMin : p.yStart),
  }));
  const launchers = (config.launchers || []).map((l, i) => ({
    id: l.id ?? i,
    xRaw: Math.round(l.xRaw),
    yRaw: Math.round(l.yRaw),
    zRaw: Math.round(l.zRaw),
    radius: Math.round(l.radius == null ? 160 : l.radius),
    verticalToleranceRaw: Math.round(l.verticalToleranceRaw == null ? 128 : l.verticalToleranceRaw),
    target: {
      x: Math.round(l.targetX),
      y: Math.round(l.targetY),
      z: Math.round(l.targetZ),
    },
  }));
  const spawn = {
    x: Math.round(config.spawn?.xRaw ?? 0),
    y: Math.round(config.spawn?.yRaw ?? 0),
    z: Math.round(config.spawn?.zRaw ?? 0),
    yaw: ((Math.round(config.spawn?.yawByte ?? 0) % 256) + 256) % 256,
  };

  function resetPlatforms() {
    for (const p of platforms) p.y = p.yStart;
  }

  function resetState(respawns = 0) {
    resetPlatforms();
    const floor = probeFloor(spawn.x, spawn.y + 32, spawn.z);
    const y = floor ? floor.heightRaw : spawn.y;
    return {
      x: spawn.x, y, z: spawn.z,
      vy: 0, onGround: floor ? 1 : 0, groundH: y,
      camYaw: spawn.yaw, respawns,
    };
  }

  function probeFloor(x, y, z) {
    let best = null;
    for (let slot = 0; slot < slotCount; slot++) {
      const ds = datasets[slot];
      if (!ds) continue;
      const f = Collision.findFloor(ds, Math.round(x), Math.round(y), Math.round(z));
      if (f.hit && (!best || f.heightRaw > best.heightRaw)) best = f;
    }
    for (const p of platforms) {
      if (Math.abs(x - p.xRaw) > p.halfX || Math.abs(z - p.zRaw) > p.halfZ) continue;
      // Matches COLFLOOR's 39-raw (78 SM64) floor search buffer.
      if (p.y > y + PLAY_SIM_DATASET_BUFFER_RAW) continue;
      if (!best || p.y > best.heightRaw) {
        best = {
          hit: true,
          heightRaw: p.y,
          type: 0,
          flags: 0,
          typeFlags: 0,
          nx: 0, ny: 1, nz: 0,
          nxRaw: 0, nyRaw: 256, nzRaw: 0,
          platform: p.id,
        };
      }
    }
    return best;
  }

  function wallCollide(x, y, z) {
    let hx = x, hz = z;
    for (let slot = 0; slot < slotCount; slot++) {
      const ds = datasets[slot];
      if (!ds) continue;
      const w = Collision.findWall(ds, Math.round(hx), Math.round(y), Math.round(hz), physics.wallOffset, physics.radius);
      hx = w.xRaw; hz = w.zRaw;
    }
    return { x: hx, z: hz };
  }

  function updatePlatforms(state) {
    for (const p of platforms) {
      const inside = Math.abs(state.x - p.xRaw) <= p.halfX && Math.abs(state.z - p.zRaw) <= p.halfZ;
      const attached = state.onGround === 1 && inside && Math.abs(state.y - p.y) <= p.attachToleranceRaw;
      if (attached) {
        if (p.y < p.yMax) {
          p.y = Math.min(p.yMax, p.y + p.speed);
        }
      } else if (p.y > p.yMin) {
        p.y = Math.max(p.yMin, p.y - p.speed);
      }
    }
  }

  function tryLauncher(state) {
    for (const l of launchers) {
      if (Math.abs(state.x - l.xRaw) <= l.radius &&
          Math.abs(state.z - l.zRaw) <= l.radius &&
          Math.abs(state.y - l.yRaw) <= l.verticalToleranceRaw) {
        state.x = l.target.x;
        state.y = l.target.y;
        state.z = l.target.z;
        state.vy = 0;
        state.onGround = 1;
        state.groundH = l.target.y;
        return l.id;
      }
    }
    return null;
  }

  // Advance one 30 Hz gameplay frame. input: { dx?, dz? (world-space direction,
  // normalized by the simulator), jump?: boolean, use?: boolean }.
  function step(state, input = {}) {
    const beforeX = state.x, beforeZ = state.z;
    let launched = null;
    if (input.use) launched = tryLauncher(state);

    // Horizontal movement at walk speed.
    let dx = Number(input.dx) || 0;
    let dz = Number(input.dz) || 0;
    const len = Math.hypot(dx, dz);
    if (len > 0) {
      dx = (dx / len) * physics.walkSpeed;
      dz = (dz / len) * physics.walkSpeed;
    } else {
      dx = 0; dz = 0;
    }
    state.x += dx;
    state.z += dz;
    const walled = wallCollide(state.x, state.y, state.z);
    state.x = walled.x;
    state.z = walled.z;

    // Shared lift platforms update after movement, before ground physics.
    updatePlatforms(state);

    // Jump edge (only honored while grounded).
    if (input.jump && state.onGround === 1) {
      state.vy = physics.jumpVelocity;
      state.onGround = 0;
    }

    if (state.onGround === 1) {
      const f = probeFloor(state.x, state.y, state.z);
      if (!f) {
        state.vy = 0;
        state.onGround = 0;
      } else if (f.nyRaw < physics.floorMinNy) {
        state.x = beforeX;
        state.z = beforeZ;
      } else if (f.heightRaw > state.y) {
        if (f.heightRaw - state.y > physics.stepMax) {
          state.x = beforeX;
          state.z = beforeZ;
        } else {
          state.y = f.heightRaw;
          state.groundH = f.heightRaw;
        }
      } else if (state.y - f.heightRaw > physics.snapDown) {
        state.vy = 0;
        state.onGround = 0;
      } else {
        state.y = f.heightRaw;
        state.groundH = f.heightRaw;
      }
    } else {
      const previousY = state.y;
      state.vy -= physics.gravity;
      state.y += state.vy;
      if (state.y < physics.killYRaw) {
        state.respawns = (state.respawns + 1) & 255;
        resetPlatforms();
        const floor = probeFloor(spawn.x, spawn.y + 32, spawn.z);
        const sy = floor ? floor.heightRaw : spawn.y;
        state.x = spawn.x; state.y = sy; state.z = spawn.z;
        state.vy = 0; state.onGround = floor ? 1 : 0; state.groundH = sy;
        state.camYaw = spawn.yaw;
        state.launched = null;
        return state;
      }
      if (state.vy <= 0) {
        // Probe from the pre-step height so a fast fall cannot tunnel through
        // the collision floor buffer.
        const f = probeFloor(state.x, previousY, state.z);
        if (f && state.y <= f.heightRaw) {
          state.y = f.heightRaw;
          state.vy = 0;
          state.onGround = 1;
          state.groundH = f.heightRaw;
        }
      }
    }
    if (launched !== null) state.lastLauncher = launched;
    return state;
  }

  function reset() {
    return resetState(0);
  }

  // Simulate a straight walk toward a target point using the shared movement
  // and physics rules. Stops on arrival tolerance, getting stuck, falling, or
  // respawn. Used by deterministic route validation and tests.
  function walkToward(state, target, options = {}) {
    const tolerance = options.tolerance ?? 40;
    const yTolerance = options.yTolerance ?? 30;
    const maxFrames = options.maxFrames ?? 2000;
    const requireGround = options.requireGround !== false;
    const trace = options.trace ? [] : null;
    let frames = 0;
    let lastX = state.x, lastZ = state.z;
    let stalled = 0;
    while (frames < maxFrames) {
      const dx = target.x - state.x;
      const dz = target.z - state.z;
      const dist = Math.hypot(dx, dz);
      const dy = target.y == null ? 0 : state.y - target.y;
      if (dist <= tolerance && Math.abs(dy) <= yTolerance && (!requireGround || state.onGround === 1)) {
        return { ok: true, state, frames, dist, dy, trace };
      }
      const beforeRespawns = state.respawns;
      step(state, { dx, dz });
      frames++;
      if (trace) trace.push({ x: state.x, y: state.y, z: state.z, onGround: state.onGround, vy: state.vy, respawns: state.respawns });
      if (state.respawns !== beforeRespawns) return { ok: false, state, frames, reason: 'respawn', trace };
      if (requireGround && state.onGround !== 1) return { ok: false, state, frames, reason: 'airborne', trace };
      const moved = Math.hypot(state.x - lastX, state.z - lastZ);
      if (moved < 1) stalled++; else stalled = 0;
      if (stalled > 120) return { ok: false, state, frames, reason: 'stuck', trace };
      lastX = state.x; lastZ = state.z;
    }
    return { ok: false, state, frames, reason: 'timeout', trace };
  }

  return {
    physics,
    datasets,
    platforms,
    launchers,
    spawn,
    probeFloor,
    wallCollide,
    resetPlatforms,
    resetState,
    reset,
    step,
    walkToward,
    tryLauncher,
  };
}

export { Collision };
