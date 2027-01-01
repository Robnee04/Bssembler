// Shared static/navigation reachability helpers for SM64 course gameplay
// (Slice 2).
//
// These helpers are profile-agnostic:
//   * grid A* over the collision datasets using the shared physics limits
//   * wall-clearance checks through COLWALL-equivalent query semantics
//   * deterministic route compression validated with the pure-JS simulator
//   * waypoint-route playback / validation for headless play checks
//
// They do not know about Bob-omb Battlefield targets or prop selection; the
// course profile supplies those.

import { Collision } from './play-sim.mjs';

function heapPush(heap, node) {
  heap.push(node);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (heap[p].f <= heap[i].f) break;
    [heap[p], heap[i]] = [heap[i], heap[p]];
    i = p;
  }
}
function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = i * 2 + 1, r = l + 1;
      let m = i;
      if (l < heap.length && heap[l].f < heap[m].f) m = l;
      if (r < heap.length && heap[r].f < heap[m].f) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m], heap[i]];
      i = m;
    }
  }
  return top;
}

export function cloneState(state) {
  return { ...state };
}

export function findGridPath(sim, startState, target, options = {}) {
  const step = options.step || 24;
  const tolerance = options.tolerance ?? 30;
  const yTolerance = options.yTolerance ?? 50;
  const wallClearance = options.wallClearance ?? (sim.physics.radius + 10);
  const coordinateLimit = options.coordinateLimit ?? 4024;
  const maxNodes = options.maxNodes || 350000;
  const startFloor = sim.probeFloor(
    Math.round(startState.x / step) * step,
    startState.y + 39,
    Math.round(startState.z / step) * step
  );
  if (!startFloor) throw new Error('findGridPath: no floor under start');
  const sx = Math.round(startState.x / step) * step;
  const sz = Math.round(startState.z / step) * step;
  const sy = startFloor.heightRaw;
  const startNode = { x: sx, z: sz, y: sy, g: 0, f: 0, parent: null };
  const keyOf = (x, z, y) => `${Math.round(x / step)},${Math.round(z / step)},${Math.round(y / 10)}`;
  const best = new Map([[keyOf(sx, sz, sy), 0]]);
  const open = [];
  heapPush(open, startNode);
  const dirs = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
  ].map(([dx, dz]) => {
    const l = Math.hypot(dx, dz);
    return [dx / l, dz / l];
  });
  const wallHit = (x, y, z) => {
    for (let slot = 0; slot < sim.datasets.length; slot++) {
      const ds = sim.datasets[slot];
      if (!ds) continue;
      const w = Collision.findWall(ds, Math.round(x), Math.round(y), Math.round(z), sim.physics.wallOffset, wallClearance);
      if (w.hitCount > 0) return true;
    }
    return false;
  };
  const { stepMax, snapDown, floorMinNy } = sim.physics;
  let iter = 0;
  while (open.length && iter < maxNodes) {
    iter++;
    const cur = heapPop(open);
    if (Math.hypot(cur.x - target.x, cur.z - target.z) <= tolerance &&
        Math.abs(cur.y - target.y) <= yTolerance) {
      const path = [];
      let n = cur;
      while (n) {
        path.push({ x: n.x, y: n.y, z: n.z });
        n = n.parent;
      }
      path.reverse();
      return { path, expanded: iter, visited: best.size };
    }
    for (const [dx, dz] of dirs) {
      const nx = cur.x + dx * step;
      const nz = cur.z + dz * step;
      if (Math.abs(nx) > coordinateLimit || Math.abs(nz) > coordinateLimit) continue;
      const f = sim.probeFloor(nx, cur.y, nz);
      if (!f || f.nyRaw < floorMinNy) continue;
      const dy = f.heightRaw - cur.y;
      if (dy > stepMax || dy < -snapDown) continue;
      const my = cur.y + dy / 2;
      if (wallHit(nx, f.heightRaw, nz)) continue;
      if (wallHit(cur.x + dx * step / 2, my, cur.z + dz * step / 2)) continue;
      const id = keyOf(nx, nz, f.heightRaw);
      const ng = cur.g + step + Math.abs(dy) * 0.2;
      if (best.has(id) && best.get(id) <= ng) continue;
      best.set(id, ng);
      const h = Math.hypot(nx - target.x, nz - target.z) + Math.abs(f.heightRaw - target.y) * 0.1;
      heapPush(open, { x: nx, z: nz, y: f.heightRaw, g: ng, f: ng + h, parent: cur });
    }
  }
  return { path: null, expanded: iter, visited: best.size };
}

// Playback follower mirroring the intended live autopilot: steer directly at
// the current waypoint, advance once inside the arrival radius/height band.
export function followWaypoints(sim, initial, waypoints, options = {}) {
  const state = cloneState(initial);
  const arriveTol = options.arriveTol ?? 22;
  const arriveYTol = options.arriveYTol ?? 40;
  const maxFrames = options.maxFrames ?? 4000;
  const trace = options.trace ? [] : null;
  const reached = [];
  let idx = 0;
  let frames = 0;
  let stalled = 0;
  let lastX = state.x, lastZ = state.z;
  const startRespawns = state.respawns;
  while (idx < waypoints.length && frames < maxFrames) {
    while (idx < waypoints.length) {
      const wp = waypoints[idx];
      const dist = Math.hypot(wp.x - state.x, wp.z - state.z);
      if (dist <= arriveTol && Math.abs(state.y - wp.y) <= arriveYTol && state.onGround === 1) {
        reached.push(idx);
        idx++;
      } else break;
    }
    if (idx >= waypoints.length) break;
    const wp = waypoints[idx];
    const dx = wp.x - state.x, dz = wp.z - state.z;
    const beforeX = state.x, beforeZ = state.z;
    sim.step(state, { dx, dz });
    frames++;
    if (trace) trace.push({ x: state.x, y: state.y, z: state.z, onGround: state.onGround, vy: state.vy, respawns: state.respawns });
    if (state.respawns !== startRespawns) {
      return { ok: false, reason: 'respawn', state, frames, reached, trace, index: idx };
    }
    if (state.onGround !== 1) {
      return { ok: false, reason: 'airborne', state, frames, reached, trace, index: idx };
    }
    const moved = Math.hypot(state.x - beforeX, state.z - beforeZ);
    if (moved < 0.5) stalled++; else stalled = 0;
    if (stalled > 80) {
      return { ok: false, reason: 'stuck', state, frames, reached, trace, index: idx };
    }
    lastX = state.x; lastZ = state.z;
  }
  const ok = idx >= waypoints.length;
  return {
    ok,
    reason: ok ? null : 'timeout',
    state,
    frames,
    reached,
    trace,
    index: idx,
    last: { x: lastX, z: lastZ },
  };
}

export function compressPath(sim, path, options = {}) {
  if (!path || path.length === 0) return [];
  if (path.length <= 2) return path.map((p) => ({ ...p }));
  const arriveTol = options.arriveTol ?? 22;
  const arriveYTol = options.arriveYTol ?? 40;
  const stateAt = (p) => {
    const floor = sim.probeFloor(p.x, p.y + 39, p.z);
    const y = floor ? floor.heightRaw : p.y;
    return {
      x: p.x, y, z: p.z, vy: 0, onGround: 1, groundH: y,
      camYaw: sim.spawn.yaw, respawns: 0,
    };
  };
  const segmentWorks = (a, b) => {
    const s = stateAt(a);
    const res = followWaypoints(sim, s, [a, b], {
      arriveTol, arriveYTol,
      maxFrames: Math.max(160, Math.ceil((Math.hypot(b.x - a.x, b.z - a.z) * 3) / sim.physics.walkSpeed) + 80),
    });
    return res.ok;
  };
  const compressIdx = (lo, hi) => {
    if (hi - lo <= 1) return [lo, hi];
    if (segmentWorks(path[lo], path[hi])) return [lo, hi];
    const mid = (lo + hi) >> 1;
    const left = compressIdx(lo, mid);
    const right = compressIdx(mid, hi);
    return [...left.slice(0, -1), ...right];
  };
  let idxs = compressIdx(0, path.length - 1);
  idxs = idxs.filter((v, i) => i === 0 || v !== idxs[i - 1]);
  let waypoints = idxs.map((i) => ({ ...path[i] }));
  const start = options.startState ? cloneState(options.startState) : stateAt(path[0]);
  // Repair: any segment that fails under accumulated arrival drift is split at
  // the midpoint of its dense grid-path range. This densifies only the
  // problematic corners instead of falling back to the whole dense path.
  for (let attempt = 0; attempt < 80; attempt++) {
    const res = followWaypoints(sim, start, waypoints, { arriveTol, arriveYTol });
    if (res.ok) return waypoints;
    const targetWp = Math.max(1, Math.min(res.index, waypoints.length - 1));
    let leftSlot = targetWp - 1;
    let rightSlot = targetWp;
    let gap = idxs[rightSlot] - idxs[leftSlot];
    if (gap <= 1) {
      let best = -1, bestGap = 1;
      for (let k = 0; k < idxs.length - 1; k++) {
        const g = idxs[k + 1] - idxs[k];
        if (g > bestGap) { bestGap = g; best = k; }
      }
      if (best < 0) break;
      leftSlot = best; rightSlot = best + 1;
      gap = bestGap;
    }
    const midIdx = (idxs[leftSlot] + idxs[rightSlot]) >> 1;
    if (midIdx <= idxs[leftSlot] || midIdx >= idxs[rightSlot]) break;
    idxs.splice(rightSlot, 0, midIdx);
    waypoints = idxs.map((i) => ({ ...path[i] }));
  }
  return waypoints;
}

export function planWalkRoute(sim, startState, target, options = {}) {
  const grid = findGridPath(sim, startState, target, options);
  if (!grid.path) return { ok: false, reason: 'no-path', grid };
  const start = {
    x: startState.x,
    y: startState.y,
    z: startState.z,
    vy: 0,
    onGround: 1,
    groundH: startState.y,
    camYaw: startState.camYaw ?? sim.spawn.yaw,
    respawns: startState.respawns ?? 0,
  };
  const waypoints = compressPath(sim, grid.path, { ...options, startState: start });
  const follow = followWaypoints(sim, start, waypoints, {
    arriveTol: options.arriveTol ?? 22,
    arriveYTol: options.arriveYTol ?? 40,
    maxFrames: options.maxFrames ?? 5000,
    trace: options.trace,
  });
  return {
    ok: follow.ok,
    reason: follow.ok ? null : follow.reason,
    waypoints,
    gridNodes: grid.path.length,
    expanded: grid.expanded,
    visited: grid.visited,
    follow,
  };
}
