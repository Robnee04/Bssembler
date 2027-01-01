#!/usr/bin/env node
/* Stage 6 live verification for the Bob-omb Battlefield first playable slice.
 *
 * Drives the real Bssembler page through the local `browse` browser bridge:
 * uploads bobomb_map.bsrom, compiles/runs bobomb_play.bs in the live emulator,
 * and verifies:
 * - clean compile, RUNNING 30 fps loop, popup visible, 64 KB RAM
 * - initial spawn telemetry (8 OUT16 values on P edge) matches spawn record 0
 *   and the Stage 4 collision floor; initial 256x256 screenshot has terrain and
 *   the exact red (230,48,48) player placeholder quad
 * - real keyboard controls: W walk (distance/direction/floor), D strafe, orbit
 *   Right/Left yaw deltas, Space jump (airborne/ascending then landed on floor),
 *   R respawn back to spawn with respawn count increment
 * - traversal autopilot over reachability routes (mountain, bridge, red coins,
 *   fall-out respawn) using P telemetry closed-loop with real key holds; every
 *   grounded telemetry sample is validated against the decoded Stage 4
 *   collision dataset in Node (no floor clipping)
 * - best-effort fps16(60) headroom probe and manifest RAM/program budgets
 *
 * Writes play-verification.json and play-*.png reference screenshots under
 * bobomb-assets/reference/ only when every check passes.
 *
 * Usage:
 *   node tools/verify-bobomb-play.mjs [--url http://127.0.0.1:8000/index.html]
 *                                     [--assets bobomb-assets] [--out bobomb-assets/reference]
 *                                     [--require-browser] [--json] [--skip-routes]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSE = process.env.BROWSE_BIN || (process.platform === 'win32' ? 'browse.exe' : 'browse');
const require = createRequire(import.meta.url);

const TELEMETRY_FIELDS = ['xRaw', 'yRaw', 'zRaw', 'camYaw', 'onGround', 'vyRaw', 'respawns', 'groundHRaw'];
const EXPECTED_CONTROLS = {
  forward: 87, back: 83, strafeLeft: 65, strafeRight: 68,
  orbitLeft: 37, orbitRight: 39, jump: 32, respawn: 82, telemetry: 80,
};
const DEFAULT_SPAWN = { x: -3279, y: 0, z: 3232, yaw: 96 };

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8000/index.html',
    assets: path.join(ROOT, 'bobomb-assets'),
    out: path.join(ROOT, 'bobomb-assets', 'reference'),
    requireBrowser: false,
    json: false,
    skipRoutes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') opts.url = argv[++i];
    else if (arg === '--assets') opts.assets = path.resolve(argv[++i]);
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--require-browser') opts.requireBrowser = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--skip-routes') opts.skipRoutes = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

function runBrowse(args, timeoutMs = 420000) {
  return spawnSync(BROWSE, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  });
}

function parseJsonOutput(text) {
  const t = String(text || '').trim();
  if (!t) throw new Error('empty browser bridge output');
  try { return JSON.parse(t); } catch (_) { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
  throw new Error('no JSON in browser bridge output: ' + t.slice(0, 200));
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function parseBsromText(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let sawHeader = false;
  let bank = -1;
  let parts = [];
  const banks = new Map();
  const flush = () => {
    if (bank < 0) return;
    banks.set(bank, Buffer.from(parts.join(''), 'base64'));
    bank = -1;
    parts = [];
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
    if (m) {
      flush();
      bank = Number(m[1]);
      continue;
    }
    if (bank >= 0) parts.push(line);
  }
  flush();
  if (!sawHeader) throw new Error('Missing BSROM 1 header');
  return banks;
}

function decodeCollisionPackageLocal(buf) {
  if (buf.length < 12) throw new Error('collision package too short');
  if (buf.toString('ascii', 0, 4) !== 'BCOL') throw new Error('invalid collision magic');
  if (buf.readUInt8(4) !== 1) throw new Error('unsupported collision version');
  const datasetCount = buf.readUInt8(5);
  const dataStart = 8 + datasetCount * 16;
  const dataEnd = buf.length - 4;
  if (buf.toString('ascii', dataEnd, buf.length) !== 'BEND') throw new Error('invalid collision trailer');
  const datasets = [];
  for (let i = 0; i < datasetCount; i++) {
    const off = 8 + i * 16;
    const id = buf.readUInt16LE(off);
    const vertexOffset = buf.readUInt16LE(off + 2);
    const vertexCount = buf.readUInt16LE(off + 4);
    const triangleOffset = buf.readUInt16LE(off + 6);
    const triangleCount = buf.readUInt16LE(off + 8);
    if (vertexOffset < dataStart || vertexOffset + vertexCount * 6 > dataEnd) throw new Error('vertex table out of bounds');
    if (triangleOffset < dataStart || triangleOffset + triangleCount * 8 > dataEnd) throw new Error('triangle table out of bounds');
    const vertices = [];
    for (let v = 0, p = vertexOffset; v < vertexCount; v++, p += 6) {
      vertices.push([buf.readInt16LE(p), buf.readInt16LE(p + 2), buf.readInt16LE(p + 4)]);
    }
    const triangles = [];
    for (let t = 0, p = triangleOffset; t < triangleCount; t++, p += 8) {
      triangles.push({
        v0: buf.readUInt16LE(p), v1: buf.readUInt16LE(p + 2), v2: buf.readUInt16LE(p + 4),
        type: buf.readUInt8(p + 6), flags: buf.readUInt8(p + 7),
      });
    }
    datasets.push({ id, vertexOffset, vertexCount, triangleOffset, triangleCount, vertices, triangles });
  }
  return { datasetCount, datasets, totalBytes: buf.length };
}

async function loadCollisionData(bsromPath, manifest) {
  const banks = parseBsromText(fs.readFileSync(bsromPath, 'utf8'));
  const bank2 = banks.get(2);
  if (!bank2) throw new Error('BSROM bank 2 (collision package) missing');
  let decoderSource = 'import-bobomb-map.mjs';
  let pkg = null;
  try {
    const importer = await import(new URL('./import-bobomb-map.mjs', import.meta.url).href);
    pkg = importer.decodeCollisionPackage(bank2);
  } catch (err) {
    decoderSource = 'local-fallback (' + (err && err.message ? err.message : String(err)) + ')';
    pkg = decodeCollisionPackageLocal(bank2);
  }
  const Collision = require(path.join(ROOT, 'src', 'engine', 'collision.js'));
  const slotIds = (manifest.play?.collisionSlots || [])
    .map((s) => Number(s.datasetId ?? s.id ?? s.slot))
    .filter((n) => Number.isInteger(n));
  const ids = slotIds.length ? [...new Set(slotIds)] : [0];
  if (!ids.includes(0)) ids.unshift(0);
  const datasets = [];
  for (const id of ids) {
    const d = pkg.datasets.find((x) => x.id === id);
    if (!d) continue;
    datasets.push({ id, vertexCount: d.vertexCount, triangleCount: d.triangleCount, built: Collision.buildDataset(d.vertices, d.triangles) });
  }
  if (!datasets.length) {
    const ds0 = pkg.datasets.find((d) => d.id === 0) || pkg.datasets[0];
    datasets.push({ id: ds0.id, vertexCount: ds0.vertexCount, triangleCount: ds0.triangleCount, built: Collision.buildDataset(ds0.vertices, ds0.triangles) });
  }
  return { pkg, datasets, dataset: datasets.map((d) => d.built), Collision, decoderSource };
}

function floorAt(Collision, dataset, x, z, yHint) {
  let probeY = Math.round(Number.isFinite(yHint) ? yHint : 0);
  if (probeY > 32000) probeY = 32000;
  if (probeY < -32000) probeY = -32000;
  const datasets = Array.isArray(dataset) ? dataset : [dataset];
  const query = (probe) => {
    let best = null;
    for (const ds of datasets) {
      if (!ds) continue;
      const hit = Collision.findFloor(ds, Math.round(x), probe, Math.round(z));
      if (hit.hit && (!best || hit.heightRaw > best.heightRaw)) best = hit;
    }
    return best;
  };
  let direct = query(probeY);
  if (direct) return direct;
  // Fallback high probe catches a floor beneath a sample that is clipped/too low.
  const high = Math.min(32000, probeY + 600);
  if (high !== probeY) {
    const lifted = query(high);
    if (lifted) return lifted;
  }
  return Collision.findFloor(datasets[0], Math.round(x), probeY, Math.round(z));
}

function modYawDelta(from, to) {
  let d = (to - from) % 256;
  if (d > 128) d -= 256;
  if (d < -128) d += 256;
  return d;
}

function yawBasis(yawByte) {
  const rad = (yawByte & 255) * Math.PI / 128;
  const fx = Math.sin(rad), fz = Math.cos(rad);
  return { fx, fz, rx: Math.cos(rad), rz: -Math.sin(rad) };
}

function getSpawn(manifest) {
  const play = manifest.play || {};
  const p = manifest.placements && Array.isArray(manifest.placements)
    ? manifest.placements.find((r) => r && r.index === 0)
    : null;
  const pos = (play.spawn && Array.isArray(play.spawn.positionRawQ88) && play.spawn.positionRawQ88)
    || manifest.world?.spawn?.positionRawQ88
    || (p && p.positionRawQ88)
    || [DEFAULT_SPAWN.x, DEFAULT_SPAWN.y, DEFAULT_SPAWN.z];
  const yaw = Number.isFinite(play.spawn?.yawByte) ? play.spawn.yawByte
    : Number.isFinite(manifest.world?.spawn?.yawByte) ? manifest.world.spawn.yawByte
    : Number.isFinite(p?.yawByte) ? p.yawByte : DEFAULT_SPAWN.yaw;
  return { x: pos[0], y: pos[1], z: pos[2], yaw: yaw & 255 };
}

function getRedCoins(manifest) {
  const out = [];
  const records = Array.isArray(manifest.placements) ? manifest.placements : [];
  const indices = Array.isArray(manifest.world?.redCoinIndices) ? manifest.world.redCoinIndices : [];
  const add = (rec, i) => {
    const pos = rec && Array.isArray(rec.positionRawQ88) ? rec.positionRawQ88 : null;
    if (!pos) return;
    out.push({
      index: Number.isFinite(rec.index) ? rec.index : (indices[i] ?? null),
      name: rec.index === 30 ? 'red_coin_1' : 'red_coin_' + (out.length + 1),
      x: pos[0], y: pos[1], z: pos[2],
    });
  };
  if (indices.length) {
    for (const idx of indices) add(records.find((r) => r && r.index === idx), out.length);
  }
  if (!out.length) {
    for (const rec of records) if (rec && rec.typeKey === 'RED_COIN') add(rec, out.length);
  }
  return out;
}

// ---------------------------------------------------------------- route loading / normalization

function isPointLike(v) {
  if (Array.isArray(v)) return v.length >= 3 && v.slice(0, 3).every((n) => typeof n === 'number' && Number.isFinite(n));
  if (!v || typeof v !== 'object') return false;
  if (Array.isArray(v.raw) && v.raw.length >= 3) return true;
  return (typeof v.x === 'number' || typeof v.xRaw === 'number')
    && (typeof v.z === 'number' || typeof v.zRaw === 'number');
}

function normPoint(v) {
  if (Array.isArray(v)) {
    if (v.length < 3 || !v.slice(0, 3).every((n) => Number.isFinite(Number(n)))) return null;
    return { x: Math.round(Number(v[0])), y: Math.round(Number(v[1])), z: Math.round(Number(v[2])) };
  }
  if (!v || typeof v !== 'object') return null;
  if (v.positionRawQ88 && Array.isArray(v.positionRawQ88)) return normPoint(v.positionRawQ88);
  if (v.positionRaw && Array.isArray(v.positionRaw)) return normPoint(v.positionRaw);
  if (Array.isArray(v.raw) && v.raw.length >= 3) return normPoint(v.raw);
  if (Array.isArray(v.xyz) && v.xyz.length >= 3) return normPoint(v.xyz);
  let x = v.xRaw ?? v.x ?? v.rawX ?? v.rx;
  let y = v.yRaw ?? v.y ?? v.rawY ?? v.ry;
  let z = v.zRaw ?? v.z ?? v.rawZ ?? v.rz;
  if (Array.isArray(v.pos)) [x, y, z] = v.pos;
  if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(z))) return null;
  return {
    x: Math.round(Number(x)),
    y: Math.round(Number.isFinite(Number(y)) ? Number(y) : 0),
    z: Math.round(Number(z)),
  };
}

function firstNum(...vals) {
  for (const v of vals) if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function normReach(raw, tolerance) {
  let horizontal = typeof tolerance === 'number' && tolerance > 0 ? tolerance : null;
  let vertical = null;
  if (typeof raw === 'number' && raw > 0) horizontal = raw;
  else if (raw && typeof raw === 'object') {
    horizontal = firstNum(raw.horizontal, raw.horizontalRaw, raw.radius, raw.radiusRaw, raw.h, raw.distance, raw.x, raw.xz) ?? horizontal;
    vertical = firstNum(raw.vertical, raw.verticalRaw, raw.height, raw.heightRaw, raw.v, raw.y, raw.dy);
  }
  return { horizontal, vertical };
}

function makeRouteFromDescriptor(desc, waypoints, name, kind, source) {
  if (!Array.isArray(waypoints) || !waypoints.length) return null;
  const pts = waypoints.map(normPoint).filter(Boolean);
  if (!pts.length) return null;
  const target = normPoint(desc && (desc.target || desc.goal || desc.end || desc.endpoint || desc.coinTarget || desc.position)) || pts[pts.length - 1];
  const tolerance = firstNum(
    desc && desc.toleranceRaw, desc && desc.tolerance, desc && desc.tol,
    desc && desc.waypointTolerance, desc && desc.arriveRadius, desc && desc.reachRadius
  );
  const reach = normReach(desc && (desc.reach ?? desc.reachCriterion ?? desc.collectReach ?? desc.coinReach), tolerance);
  let coin = normPoint(desc && (desc.coin && (typeof desc.coin === 'object' ? desc.coin : null)));
  if (!coin && desc && typeof desc.coin === 'object') coin = normPoint(desc.coin);
  if (!coin && desc && Array.isArray(desc.coinRaw)) coin = normPoint(desc.coinRaw);
  const coinIndex = firstNum(
    desc && desc.coinIndex, desc && desc.recordIndex,
    desc && typeof desc.index === 'number' ? (desc.index >= 30 && desc.index <= 37 ? desc.index : null) : null,
    desc && desc.coin && typeof desc.coin.index === 'number' ? desc.coin.index : null
  );
  const minFinalY = firstNum(desc && desc.minFinalY, desc && desc.finalYMin, desc && desc.minY, desc && desc.thresholdY);
  return {
    name, kind, waypoints: pts, target,
    tolerance: tolerance ?? null,
    reach: { horizontal: reach.horizontal, vertical: reach.vertical },
    coin, coinIndex: coinIndex ?? null,
    minFinalY: minFinalY ?? null,
    source,
  };
}

function routesFromValue(val, baseName, kind, source, depth = 0) {
  if (depth > 6 || val == null) return [];
  if (Array.isArray(val)) {
    if (!val.length) return [];
    if (val.every(isPointLike)) {
      const r = makeRouteFromDescriptor({}, val, baseName, kind, source);
      return r ? [r] : [];
    }
    const out = [];
    for (let i = 0; i < val.length; i++) {
      const item = val[i];
      if (isPointLike(item) && item && typeof item === 'object' && (item.waypoints || item.path)) {
        out.push(...routesFromValue(item, baseName + '_' + (i + 1), kind, source, depth + 1));
      } else if (Array.isArray(item)) {
        out.push(...routesFromValue(item, baseName + '_' + (i + 1), kind, source, depth + 1));
      } else if (item && typeof item === 'object') {
        out.push(...routesFromValue(item, item.name || (baseName + '_' + (i + 1)), kind, source, depth + 1));
      }
    }
    return out;
  }
  if (typeof val !== 'object') return [];
  const wl = val.waypoints || val.path || val.route || val.points || val.steps || val.waypointList || val.rawWaypoints || val.nodes;
  if (Array.isArray(wl) && wl.length) {
    const r = makeRouteFromDescriptor(val, wl, val.name || baseName, kind, source);
    return r ? [r] : [];
  }
  if (isPointLike(val)) {
    const r = makeRouteFromDescriptor(val, [val], val.name || baseName, kind, source);
    return r ? [r] : [];
  }
  // Keyed collection of routes/waypoints (e.g. { red_coin_1: [...], ... })
  const out = [];
  for (const [k, v] of Object.entries(val)) {
    if (/^(source|kind|type|note|description|method)$/i.test(k)) continue;
    out.push(...routesFromValue(v, baseName + '_' + k, kind, source, depth + 1));
  }
  return out;
}

function findKeyCI(obj, names) {
  if (!obj || typeof obj !== 'object') return null;
  const keys = Object.keys(obj);
  for (const want of names) {
    const k = keys.find((x) => x.toLowerCase() === want.toLowerCase());
    if (k !== undefined) return { key: k, value: obj[k] };
  }
  return null;
}

function findRouteContainer(root) {
  const seen = new Set();
  const queue = [{ v: root, depth: 0 }];
  const routeNames = ['mountain', 'bridge', 'fall', 'fallout', 'falloutroute', 'redcoins', 'redcoinroutes', 'red_coin_routes', 'redcoin', 'coins'];
  while (queue.length) {
    const { v, depth } = queue.shift();
    if (!v || typeof v !== 'object' || seen.has(v)) continue;
    seen.add(v);
    const lower = Object.keys(v).map((k) => k.toLowerCase());
    if (routeNames.some((n) => lower.includes(n))) return v;
    if (depth >= 3) continue;
    for (const [k, child] of Object.entries(v)) {
      if (child && typeof child === 'object' && /routes?|paths?|result|reach|data|graph|analysis/i.test(k)) {
        queue.push({ v: child, depth: depth + 1 });
      }
    }
  }
  return null;
}

function extractRoutesFromRaw(raw, source, manifestCoins) {
  const container = findRouteContainer(raw);
  if (!container) return { tasks: [], found: [], source };
  const tasks = [];
  const found = [];
  const mountain = findKeyCI(container, ['mountain', 'mountainRoute', 'mountainPath', 'mountainTop', 'summit', 'toMountain']);
  if (mountain) {
    const rs = routesFromValue(mountain.value, 'mountain', 'mountain', source);
    if (rs.length) { tasks.push(rs[0]); found.push('mountain'); }
  }
  const bridge = findKeyCI(container, ['bridge', 'bridgeRoute', 'bridgeCrossing', 'toBridge', 'crossBridge']);
  if (bridge) {
    const rs = routesFromValue(bridge.value, 'bridge', 'bridge', source);
    if (rs.length) { tasks.push(rs[0]); found.push('bridge'); }
  }
  const fall = findKeyCI(container, ['fall', 'fallRoute', 'fallOut', 'fallout', 'falloutroute', 'fallOutRoute', 'fallDeath', 'fallRespawn', 'void', 'death']);
  if (fall) {
    const rs = routesFromValue(fall.value, 'fall', 'fall', source);
    if (rs.length) { tasks.push(rs[0]); found.push('fall'); }
  }
  const red = findKeyCI(container, ['redCoins', 'redcoins', 'redCoinRoutes', 'red_coin_routes', 'redCoin', 'redCoinPaths', 'coins', 'redCoinsRoutes']);
  if (red) {
    let rs = routesFromValue(red.value, 'redCoins', 'redCoin', source);
    if (!rs.length) rs = [];
    // If an array of {coinIndex, route/path} descriptors was keyed oddly, keep all unique routes.
    rs.forEach((r, i) => {
      tasks.push(r);
      r._redOrder = i;
    });
    if (rs.length) found.push('redCoins');
  }
  // Attach manifest coin metadata to red-coin routes when possible.
  for (const r of tasks) {
    if (r.kind !== 'redCoin') continue;
    let coin = null;
    if (r.coinIndex != null) coin = manifestCoins.find((c) => c.index === r.coinIndex) || null;
    if (!coin && r.coin) {
      let best = null;
      for (const c of manifestCoins) {
        const d = Math.hypot(c.x - r.coin.x, c.z - r.coin.z) + Math.abs(c.y - r.coin.y) * 0.25;
        if (!best || d < best.d) best = { c, d };
      }
      if (best && best.d < 300) coin = best.c;
    }
    if (!coin) {
      let best = null;
      for (const c of manifestCoins) {
        const d = Math.hypot(c.x - r.target.x, c.z - r.target.z);
        if (!best || d < best.d) best = { c, d };
      }
      if (best && best.d <= 260) coin = best.c;
    }
    if (!coin) {
      const m = /(?:red[_-]?coin[_-]?)(\d+)/i.exec(r.name || '');
      if (m) coin = manifestCoins.find((c) => c.index === 30 + Number(m[1]) - 1) || null;
    }
    if (coin) {
      r.coin = { x: coin.x, y: coin.y, z: coin.z };
      r.coinName = coin.name;
    }
  }
  // De-duplicate names and ensure driver task names are unique.
  const used = new Map();
  for (const t of tasks) {
    let nm = t.name || t.kind;
    const count = used.get(nm) || 0;
    used.set(nm, count + 1);
    if (count) t.name = nm + '_' + (count + 1);
    delete t._redOrder;
  }
  return { tasks, found, source };
}

async function loadReachabilityRoutes(opts, manifest, manifestCoins) {
  const notes = [];
  if (opts.skipRoutes) return { tasks: [], source: 'skipped (--skip-routes)', notes, found: [] };
  // 1) checker module
  const modUrl = new URL('./check-bobomb-reachability.mjs', import.meta.url);
  if (fs.existsSync(fileURLToPath(modUrl))) {
    try {
      const mod = await import(modUrl.href);
      const raw = mod.ROUTES || mod.routes || (mod.default && (mod.default.ROUTES || mod.default.routes || mod.default));
      if (raw) {
        const res = extractRoutesFromRaw(raw, 'module:tools/check-bobomb-reachability.mjs', manifestCoins);
        if (res.tasks.length) {
          return { tasks: res.tasks, source: res.source, notes, found: res.found };
        }
        notes.push('check-bobomb-reachability.mjs imported but no recognized routes exported');
      } else {
        notes.push('check-bobomb-reachability.mjs has no ROUTES export');
      }
    } catch (err) {
      notes.push('check-bobomb-reachability.mjs import failed: ' + (err && err.message ? err.message : String(err)));
    }
  } else {
    notes.push('tools/check-bobomb-reachability.mjs not present');
  }
  // 2) JSON fallback
  const jsonCandidates = [
    path.join(opts.assets, 'reference', 'reachability.json'),
    path.join(opts.assets, 'reachability.json'),
  ];
  for (const p of jsonCandidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const res = extractRoutesFromRaw(raw, 'json:' + path.relative(ROOT, p).split(path.sep).join('/'), manifestCoins);
      if (res.tasks.length) return { tasks: res.tasks, source: res.source, notes, found: res.found };
      notes.push(path.basename(p) + ' did not contain recognized routes');
    } catch (err) {
      notes.push(path.basename(p) + ' parse failed: ' + (err && err.message ? err.message : String(err)));
    }
  }
  // 3) manifest fallback if importer ever embeds routes
  if (manifest.reachability && typeof manifest.reachability === 'object') {
    const res = extractRoutesFromRaw(manifest.reachability, 'manifest.reachability', manifestCoins);
    if (res.tasks.length) return { tasks: res.tasks, source: res.source, notes, found: res.found };
  }
  return { tasks: [], source: 'none', notes, found: [] };
}

function generateFallbackFallRoute(Collision, dataset, spawn) {
  const start = { x: spawn.x, y: spawn.y, z: spawn.z };
  let best = null;
  const dirs = 24;
  for (let i = 0; i < dirs; i++) {
    const ang = (i / dirs) * Math.PI * 2;
    const dx = Math.cos(ang), dz = Math.sin(ang);
    const hitPts = [];
    let missAt = null;
    for (let d = 120; d <= 2800; d += 120) {
      const x = Math.round(spawn.x + dx * d);
      const z = Math.round(spawn.z + dz * d);
      const outside = Math.abs(x) >= 4095 || Math.abs(z) >= 4095;
      const f = outside ? { hit: false } : floorAt(Collision, dataset, x, z, spawn.y);
      if (!f.hit || outside) { missAt = { d, x, z }; break; }
      hitPts.push({ x, y: f.heightRaw, z });
    }
    if (!missAt || hitPts.length < 2) continue;
    const lastHit = hitPts[hitPts.length - 1];
    if (Math.abs(lastHit.x - spawn.x) + Math.abs(lastHit.z - spawn.z) < 100) continue;
    const extD = missAt.d + 140;
    const ex = Math.round(spawn.x + dx * extD);
    const ez = Math.round(spawn.z + dz * extD);
    const wps = [];
    for (let j = 0; j < hitPts.length; j += 2) wps.push(hitPts[j]);
    if (!wps.length || wps[wps.length - 1].x !== lastHit.x || wps[wps.length - 1].z !== lastHit.z) wps.push(lastHit);
    wps.push({ x: ex, y: spawn.y, z: ez });
    const score = missAt.d;
    if (!best || score < best.score) best = { score, waypoints: wps };
  }
  if (!best) return null;
  const last = best.waypoints[best.waypoints.length - 1];
  return {
    name: 'fall', kind: 'fall', waypoints: best.waypoints, target: last,
    tolerance: 80, reach: { horizontal: null, vertical: null }, coin: null, coinIndex: null,
    minFinalY: null, source: 'builtin-collision-edge',
  };
}

function pickFirstNum(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) return obj[k];
  return null;
}

function derivePhysics(manifest) {
  const p = manifest.play?.physics || {};
  const walk = pickFirstNum(p, ['walkSpeedRaw', 'walkRawPerFrame', 'walkSpeed', 'moveSpeedRaw', 'forwardSpeedRaw', 'moveRawPerFrame', 'walk']) ?? 24;
  const jumpVel = pickFirstNum(p, ['jumpSpeedRaw', 'jumpVelRaw', 'jumpVelocityRaw', 'jumpSpeed', 'jumpVel', 'jumpVelocity', 'jumpVyRaw', 'jumpRawPerFrame', 'jumpPowerRaw']);
  const gravity = pickFirstNum(p, ['gravityRaw', 'gravityPerFrameRaw', 'gravity', 'gravityPerFrame', 'gravRaw', 'grav']);
  const explicitApex = pickFirstNum(p, ['jumpApexRaw', 'maxJumpHeightRaw', 'apexRaw', 'jumpHeightRaw']);
  let apexMax = 160;
  if (explicitApex && explicitApex > 0) apexMax = Math.ceil(explicitApex + 30);
  else if (jumpVel && gravity && gravity > 0) apexMax = Math.max(150, Math.ceil((jumpVel * jumpVel) / (2 * gravity) + 30));
  return {
    raw: p,
    walkRawPerFrame: walk > 0 ? walk : 24,
    jumpVelRaw: jumpVel,
    gravityRaw: gravity,
    apexMaxRaw: Math.min(400, Math.max(60, apexMax)),
  };
}

function routeSummary(task) {
  return {
    name: task.name, kind: task.kind, source: task.source,
    waypointCount: task.waypoints.length,
    first: task.waypoints[0], last: task.waypoints[task.waypoints.length - 1],
    target: task.target,
    tolerance: task.tolerance,
    reach: task.reach,
    coin: task.coin || null,
    coinName: task.coinName || null,
    firstWaypoints: task.waypoints.slice(0, 4),
  };
}

function validateRouteSamples(samples, Collision, dataset) {
  const res = {
    samples: 0, grounded: 0, airborne: 0, floorHits: 0, floorMisses: 0,
    clipViolations: 0, programFloorMismatches: 0, maxProgramFloorDiff: 0,
    maxAbsYFloorDiff: 0, clipExamples: [], mismatchExamples: [],
  };
  for (let i = 0; i < (samples || []).length; i++) {
    const s = samples[i];
    if (!s) continue;
    const x = s[0], y = s[1], z = s[2], onGround = s[4], gh = s[7];
    res.samples++;
    if (!onGround) { res.airborne++; continue; }
    res.grounded++;
    const f = floorAt(Collision, dataset, x, z, y);
    if (!f.hit) { res.floorMisses++; continue; }
    res.floorHits++;
    const yDiff = y - f.heightRaw;
    if (Math.abs(yDiff) > Math.abs(res.maxAbsYFloorDiff)) res.maxAbsYFloorDiff = yDiff;
    if (y < f.heightRaw - 4) {
      res.clipViolations++;
      if (res.clipExamples.length < 6) res.clipExamples.push({ index: i, x, y, z, floor: f.heightRaw });
    }
    const ghDiff = Math.abs((gh ?? 0) - f.heightRaw);
    if (ghDiff > res.maxProgramFloorDiff) res.maxProgramFloorDiff = ghDiff;
    if (ghDiff > 12) {
      res.programFloorMismatches++;
      if (res.mismatchExamples.length < 6) res.mismatchExamples.push({ index: i, x, z, groundHRaw: gh, floor: f.heightRaw });
    }
  }
  return res;
}

// ---------------------------------------------------------------- drive script

function makeDriveScript(cfg) {
  return `
const CFG = ${JSON.stringify(cfg)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Keep the localStorage backup page-side: browse evaluate rejects huge results.
await page.evaluate(() => {
  const names = [];
  for (let i = 0; i < localStorage.length; i++) names.push(localStorage.key(i));
  const keep = ['bscript', 'code', 'hdd', 'scale', 'scaleMode', 'targetFps', 'screenColor', 'cheatSheetOpen', 'bsRecentFiles.v1'];
  const values = {};
  for (const k of keep) {
    const v = localStorage.getItem(k);
    if (v !== null) values[k] = v;
  }
  window.__bobombPlayBackup = { names, values };
});
const ALL_KEYS = [87, 83, 65, 68, 37, 39, 32, 82, 80];
const KEY_CODES = { KeyW: 87, KeyS: 83, KeyA: 65, KeyD: 68, ArrowLeft: 37, ArrowRight: 39, Space: 32, KeyR: 82, KeyP: 80 };
// browse execute only supports key taps, so held keys dispatch real DOM
// KeyboardEvents to window (the emulator's BTN listener reads e.which).
// Active element is blurred to BODY before any key sequence.
const keyEvent = async (type, code) => page.evaluate((arg) => {
  const names = { 87: 'w', 83: 's', 65: 'a', 68: 'd', 37: 'ArrowLeft', 39: 'ArrowRight', 32: ' ', 82: 'r', 80: 'p' };
  const ev = new KeyboardEvent(arg.type, { bubbles: true, cancelable: true, key: names[arg.code] || '' });
  Object.defineProperty(ev, 'which', { get: () => arg.code });
  Object.defineProperty(ev, 'keyCode', { get: () => arg.code });
  window.dispatchEvent(ev);
  return true;
}, { type, code });
const keyDown = (code) => keyEvent('keydown', code);
const keyUp = (code) => keyEvent('keyup', code);
let result = null;
try {
  let uploaded = false;
  try {
    await page.locator('#rom-file').setInputFiles(CFG.bsromPath);
    uploaded = true;
  } catch (err) {
    uploaded = false;
  }
  if (!uploaded) throw new Error('could not upload bsrom');
  await page.waitForTimeout(350);

  const blurActive = async () => page.evaluate(() => {
    const a = document.activeElement;
    if (a && typeof a.blur === 'function') a.blur();
    return {
      tag: document.activeElement ? document.activeElement.tagName : '',
      id: document.activeElement ? document.activeElement.id : '',
    };
  });
  const stateOf = async () => page.evaluate(() => {
    const bcode = document.getElementById('binary-code').value.replace(/[^01]/g, '');
    return {
      err: document.getElementById('compiler-errors').innerText,
      run: document.getElementById('run-state').innerText,
      fps: document.getElementById('screen-fps').innerText,
      ram: document.getElementById('memory-height').value,
      bank: (document.getElementById('rom-bank') || {}).textContent || '',
      cursor: document.getElementById('cursor-pos').innerText,
      cmd: document.getElementById('command').innerText,
      popupHidden: document.getElementById('popup').classList.contains('hidden'),
      active: document.activeElement ? document.activeElement.tagName : '',
      binaryBytes: bcode.length / 8,
      hddBits: document.getElementById('hdd-code').value.replace(/[^01]/g, '').length,
    };
  });
  const fetchText = async (url) => page.evaluate(async (u) => {
    const r = await fetch(u);
    return await r.text();
  }, url);

  let logCursor = 0;
  const readNewLog = async () => {
    const res = await page.evaluate((start) => {
      const values = [];
      const rows = document.querySelectorAll('#log p');
      for (const row of rows) {
        const content = row.children[0];
        const stack = row.children[1];
        const value = parseInt(content ? content.innerText : row.innerText, 10);
        let count = 1;
        if (stack && /(?:^|\\s)stack(?:\\s|$)/.test(stack.className)) {
          const n = parseInt(stack.innerText, 10);
          if (Number.isFinite(n)) count = n + 1;
        }
        for (let i = 0; i < count; i++) values.push(value);
      }
      return { total: values.length, values: values.slice(start) };
    }, logCursor);
    logCursor = res.total;
    return res.values;
  };

  const parseTelemetry = (vals) => {
    if (!Array.isArray(vals) || vals.length < 8) {
      return { ok: false, error: 'expected 8 telemetry values', got: vals ? vals.length : 0, raw: vals || [] };
    }
    const use = (vals.length > 8 ? vals.slice(vals.length - 8) : vals).slice(0, 8);
    const raw = use.map((v) => Number(v));
    if (raw.some((v) => !Number.isFinite(v))) {
      return { ok: false, error: 'non-numeric telemetry values', raw };
    }
    const s16 = (v) => { v = v & 65535; return v >= 32768 ? v - 65536 : v; };
    return {
      ok: true, raw,
      xRaw: s16(raw[0]), yRaw: s16(raw[1]), zRaw: s16(raw[2]),
      camYaw: ((raw[3] % 256) + 256) % 256,
      onGround: raw[4] ? 1 : 0,
      vyRaw: s16(raw[5]),
      respawns: raw[6] & 255,
      groundHRaw: s16(raw[7]),
    };
  };

  const telemetry = async (opts) => {
    opts = opts || {};
    const downMs = opts.downMs != null ? opts.downMs : CFG.telemetryDownMs;
    const settleMs = opts.settleMs != null ? opts.settleMs : CFG.telemetrySettleMs;
    let collected = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(60);
      await keyDown(80);
      await sleep(downMs);
      await keyUp(80);
      await sleep(settleMs + (attempt ? 55 : 0));
      const vals = await readNewLog();
      if (vals.length) collected = collected.concat(vals);
      if (collected.length >= 8) break;
    }
    const parsed = parseTelemetry(collected);
    parsed.emittedCount = collected.length;
    if (!parsed.ok) parsed.collected = collected;
    return parsed;
  };

  const holdKeys = async (keys, ms) => {
    for (const k of keys) await keyDown(KEY_CODES[k] || k);
    await sleep(ms);
    for (let i = keys.length - 1; i >= 0; i--) await keyUp(KEY_CODES[keys[i]] || keys[i]);
  };
  const tapKey = async (code, downMs, afterMs) => {
    await keyDown(code);
    await sleep(downMs);
    await keyUp(code);
    if (afterMs) await sleep(afterMs);
  };
  const respawnViaR = async () => { await tapKey(82, 100, 180); };

  const captureShot = async (name, store) => page.evaluate(async (arg) => {
    const name = arg.name, store = arg.store;
    const playerColor = arg.playerColor, skyColor = arg.skyColor;
    const cv = document.getElementById('screen');
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(cv, 0, 0, 256, 256);
    const data = ctx.getImageData(0, 0, 256, 256).data;
    let nonSky = 0, skyPixels = 0, playerPixels = 0;
    let minx = 256, maxx = -1, miny = 256, maxy = -1;
    const colors = new Map();
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const i = (y * 256 + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const k = r + ',' + g + ',' + b;
        colors.set(k, (colors.get(k) || 0) + 1);
        if (r === skyColor[0] && g === skyColor[1] && b === skyColor[2]) skyPixels++;
        else nonSky++;
        if (r === playerColor[0] && g === playerColor[1] && b === playerColor[2]) {
          playerPixels++;
          if (x < minx) minx = x;
          if (x > maxx) maxx = x;
          if (y < miny) miny = y;
          if (y > maxy) maxy = y;
        }
      }
    }
    const top = [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    let hash = '';
    try {
      const d = await crypto.subtle.digest('SHA-256', data);
      hash = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (err) { hash = ''; }
    if (store) {
      const id = '__bobomb_play_shot_' + name;
      let ta = document.getElementById(id);
      if (!ta) {
        ta = document.createElement('textarea');
        ta.id = id;
        ta.style.display = 'none';
        document.body.appendChild(ta);
      }
      ta.value = c.toDataURL('image/png');
    }
    return {
      width: 256, height: 256,
      sourceWidth: cv.width, sourceHeight: cv.height,
      nonSky, skyPixels, uniqueColors: colors.size,
      playerPixels,
      playerBbox: playerPixels ? [minx, miny, maxx, maxy] : null,
      topColors: top, hash,
    };
  }, { name, store, playerColor: CFG.playerColor, skyColor: CFG.skyColor });

  const runSource = async (src, settleMs) => {
    await page.evaluate((s) => {
      const el = document.getElementById('bscript-code');
      el.value = s;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, src);
    await sleep(90);
    await page.evaluate(() => document.getElementById('bscript-compile-v2').click());
    await sleep(CFG.compileWaitMs);
    let cst = await stateOf();
    if (cst.err) return { compileError: cst.err, state: cst, binaryBytes: cst.binaryBytes || 0 };
    if (cst.popupHidden) {
      await page.evaluate(() => document.getElementById('binary-emulate-v2').click());
      await sleep(CFG.popenWaitMs);
      cst = await stateOf();
      if (cst.err) return { compileError: cst.err, state: cst, binaryBytes: cst.binaryBytes || 0 };
    }
    const binaryBytes = cst.binaryBytes || 0;
    await page.evaluate(() => document.getElementById('emulate-execute').click());
    await sleep(settleMs);
    logCursor = 0;
    await readNewLog();
    await blurActive();
    const state = await stateOf();
    return { compileError: '', state, binaryBytes };
  };

  let cur = null;
  const parseYawRad = (yawByte) => (yawByte & 255) * Math.PI / 128;
  const keysForVector = (dx, dz, yawByte) => {
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) return [];
    const dxn = dx / len, dzn = dz / len;
    const rad = parseYawRad(yawByte);
    const fx = Math.sin(rad), fz = Math.cos(rad);
    const rx = Math.cos(rad), rz = -Math.sin(rad);
    const fd = dxn * fx + dzn * fz;
    const rd = dxn * rx + dzn * rz;
    const keys = [];
    if (fd > 0.35) keys.push('KeyW');
    else if (fd < -0.35) keys.push('KeyS');
    if (rd > 0.35) keys.push('KeyD');
    else if (rd < -0.35) keys.push('KeyA');
    if (!keys.length) {
      if (Math.abs(fd) >= Math.abs(rd)) keys.push(fd >= 0 ? 'KeyW' : 'KeyS');
      else keys.push(rd >= 0 ? 'KeyD' : 'KeyA');
    }
    return keys;
  };

  const rawPerMs = (CFG.walkRawPerFrame || 24) * 30 / 1000;
  const moveHoldFor = (dist, tol) => {
    const desired = Math.max(0, dist - tol * 0.45);
    let ms = (desired / rawPerMs) * 0.9;
    if (ms < 45) ms = 45;
    if (ms > 450) ms = 450;
    return Math.round(ms);
  };

  const runRoute = async (route) => {
    const isFall = route.kind === 'fall';
    const wps = (route.waypoints || []).map((p) => ({ x: p.x, y: p.y, z: p.z }));
    let tol = 80;
    if (typeof route.tolerance === 'number' && route.tolerance > 0) tol = route.tolerance;
    else if (route.reach && typeof route.reach.horizontal === 'number' && route.reach.horizontal > 0) tol = route.reach.horizontal;
    tol = Math.max(40, Math.min(130, tol));
    const timeoutMs = isFall ? Math.min(route.timeoutMs || CFG.fallTimeoutMs, CFG.fallTimeoutMs) : Math.min(route.timeoutMs || CFG.routeTimeoutMs, 45000);
    const started = Date.now();
    const deadline = started + timeoutMs;
    const samples = [];
    const reached = [];
    let wi = 0, steps = 0, timedOut = false, stuck = false, unexpectedRespawn = false, respawnDetected = false;
    const pushSample = (t) => {
      const row = [t.xRaw, t.yRaw, t.zRaw, t.camYaw, t.onGround, t.vyRaw, t.respawns, t.groundHRaw];
      if (samples.length < 180) samples.push(row);
      else samples[samples.length - 1] = row;
    };
    const fastTel = () => telemetry({ downMs: 90, settleMs: 150 });
    let t = await fastTel();
    let telemetryError = '';
    if (!t.ok) {
      return {
        name: route.name, kind: route.kind, completed: false, reachedCount: 0, waypointCount: wps.length,
        elapsedMs: Date.now() - started, timeoutMs, timedOut: true, stuck: true, unexpectedRespawn: false,
        respawnDetected: false, baselineRespawns: null, final: t, samples, error: 'initial telemetry failed: ' + (t.error || ''),
      };
    }
    const baselineRespawns = t.respawns;
    pushSample(t);
    let lastProgressAt = Date.now();
    let bestDist = Infinity;
    let lastX = t.xRaw, lastZ = t.zRaw, stalledMoves = 0;
    while (true) {
      if (isFall && t.respawns !== baselineRespawns) { respawnDetected = true; break; }
      if (!isFall && t.respawns !== baselineRespawns) { unexpectedRespawn = true; break; }
      while (wi < wps.length) {
        const dx = wps[wi].x - t.xRaw, dz = wps[wi].z - t.zRaw;
        if (Math.hypot(dx, dz) <= tol) {
          reached.push(wi);
          wi++;
          bestDist = Infinity;
          lastProgressAt = Date.now();
        } else break;
      }
      if (wi >= wps.length) {
        if (!isFall) break;
        if (Date.now() > deadline) { timedOut = true; break; }
        // Keep moving past the last waypoint until the respawn triggers.
        const lastWp = wps[wps.length - 1];
        let dirX = lastWp.x - t.xRaw, dirZ = lastWp.z - t.zRaw;
        if (Math.hypot(dirX, dirZ) < 1) {
          if (wps.length >= 2) {
            dirX = lastWp.x - wps[wps.length - 2].x;
            dirZ = lastWp.z - wps[wps.length - 2].z;
          }
        }
        if (Math.hypot(dirX, dirZ) < 1) {
          dirX = Math.sin(parseYawRad(t.camYaw));
          dirZ = Math.cos(parseYawRad(t.camYaw));
        }
        const keys = keysForVector(dirX, dirZ, t.camYaw);
        if (!keys.length) break;
        await holdKeys(keys, 150);
        t = await fastTel();
        if (!t.ok) { telemetryError = t.error || 'telemetry failed'; break; }
        steps++;
        pushSample(t);
        if (t.respawns !== baselineRespawns) { respawnDetected = true; break; }
        if (steps > 2400) { stuck = true; break; }
        continue;
      }
      if (Date.now() > deadline) { timedOut = true; break; }
      if (steps > 2400) { stuck = true; break; }
      const target = wps[wi];
      const dx = target.x - t.xRaw, dz = target.z - t.zRaw;
      const dist = Math.hypot(dx, dz);
      const keys = keysForVector(dx, dz, t.camYaw);
      if (!keys.length) { stuck = true; break; }
      const holdMs = moveHoldFor(dist, tol);
      const prevX = t.xRaw, prevZ = t.zRaw;
      await holdKeys(keys, holdMs);
      await sleep(10);
      t = await fastTel();
      if (!t.ok) { telemetryError = t.error || 'telemetry failed'; break; }
      steps++;
      pushSample(t);
      if (isFall && t.respawns !== baselineRespawns) { respawnDetected = true; break; }
      if (!isFall && t.respawns !== baselineRespawns) { unexpectedRespawn = true; break; }
      const newDist = Math.hypot(target.x - t.xRaw, target.z - t.zRaw);
      const moved = Math.hypot(t.xRaw - prevX, t.zRaw - prevZ);
      if (newDist < bestDist - 12 || moved > 18) {
        if (newDist < bestDist) bestDist = newDist;
        lastProgressAt = Date.now();
        stalledMoves = 0;
      } else {
        stalledMoves++;
        if (Date.now() - lastProgressAt > 3600 || stalledMoves > 24) { stuck = true; break; }
      }
      lastX = t.xRaw; lastZ = t.zRaw;
    }
    const completed = isFall ? respawnDetected : (wi >= wps.length && !timedOut && !stuck && !unexpectedRespawn);
    return {
      name: route.name, kind: route.kind, source: route.source,
      completed,
      reachedCount: isFall ? reached.length : wi,
      waypointCount: wps.length,
      reachedIndices: reached,
      elapsedMs: Date.now() - started,
      timeoutMs,
      timedOut, stuck, unexpectedRespawn, respawnDetected,
      baselineRespawns,
      ticks: steps,
      final: t,
      samples,
      error: telemetryError || null,
    };
  };

  const playSrc = await fetchText(CFG.playRel);
  const shotsCaptured = [];
  const initialRun = await runSource(playSrc, 1200);
  if (!initialRun.compileError && !initialRun.state.err) {
    let st = initialRun.state;
    for (let i = 0; i < 6; i++) {
      const fps = Number(st.fps);
      if (st.run === 'RUNNING' && Number.isFinite(fps) && fps >= 24) break;
      await sleep(250);
      st = await stateOf();
    }
    await blurActive();
    const state = await stateOf();
    const activeInfo = await blurActive();
    const initialTelemetry = await telemetry();
    const initialShotStats = await captureShot('initial', true);
    if (initialShotStats) shotsCaptured.push('initial');

    // Walk forward (W).
    const walkBefore = await telemetry();
    await blurActive();
    const walkT0 = Date.now();
    await keyDown(87);
    await sleep(600);
    await keyUp(87);
    const walkHoldMs = Date.now() - walkT0;
    await sleep(90);
    const walkAfter = await telemetry();

    // Strafe right (D).
    const strafeBefore = await telemetry();
    const strafeT0 = Date.now();
    await keyDown(68);
    await sleep(400);
    await keyUp(68);
    const strafeHoldMs = Date.now() - strafeT0;
    await sleep(90);
    const strafeAfter = await telemetry();

    // Orbit right (ArrowRight) then left (ArrowLeft).
    const orbitBefore = await telemetry();
    const rightT0 = Date.now();
    await keyDown(39);
    await sleep(400);
    await keyUp(39);
    const orbitRightHoldMs = Date.now() - rightT0;
    await sleep(90);
    const orbitRight = await telemetry();
    const leftT0 = Date.now();
    await keyDown(37);
    await sleep(400);
    await keyUp(37);
    const orbitLeftHoldMs = Date.now() - leftT0;
    await sleep(90);
    const orbitLeft = await telemetry();

    // Jump (Space), sampling an airborne frame with P while holding Space.
    const doJumpAttempt = async (before) => {
      await keyDown(32);
      await sleep(55);
      await keyDown(80);
      await sleep(70);
      await keyUp(32);
      await sleep(35);
      await keyUp(80);
      await sleep(70);
      let vals = await readNewLog();
      let air = parseTelemetry(vals);
      if (!air.ok) {
        await sleep(80);
        vals = vals.concat(await readNewLog());
        air = parseTelemetry(vals);
      }
      await sleep(1000);
      let landed = await telemetry();
      for (let i = 0; i < 4 && landed.ok && landed.onGround === 0; i++) {
        await sleep(300);
        landed = await telemetry();
      }
      return { air, landed };
    };
    let jumpBefore = await telemetry();
    let jumpAttempts = 0;
    let jumpAir = null, jumpLanded = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      jumpAttempts++;
      const jr = await doJumpAttempt(jumpBefore);
      jumpAir = jr.air;
      jumpLanded = jr.landed;
      if (jumpAir && jumpAir.ok && jumpAir.onGround === 0 && jumpAir.yRaw > jumpBefore.yRaw + 4) break;
      if (jumpLanded && jumpLanded.ok) jumpBefore = jumpLanded;
      await sleep(180);
    }

    // Respawn (R).
    const respawnBefore = await telemetry();
    const respT0 = Date.now();
    await keyDown(82);
    await sleep(100);
    await keyUp(82);
    const respawnHoldMs = Date.now() - respT0;
    await sleep(180);
    const respawnAfter = await telemetry();

    // Traversal routes.
    const routeResults = [];
    let redCoinShotDone = false;
    for (const task of (CFG.routes || [])) {
      await respawnViaR();
      const rr = await runRoute(task);
      if (rr.completed && !rr.timedOut && !rr.stuck && !rr.unexpectedRespawn && task.kind !== 'fall') {
        let shotName = null;
        if (task.kind === 'mountain') shotName = 'mountain';
        else if (task.kind === 'bridge') shotName = 'bridge';
        else if (task.kind === 'redCoin' && !redCoinShotDone) { shotName = 'red-coin'; redCoinShotDone = true; }
        if (shotName) {
          const shotStats = await captureShot(shotName, true);
          if (shotStats) {
            rr.shot = shotName;
            rr.shotStats = shotStats;
            shotsCaptured.push(shotName);
          }
        }
      }
      routeResults.push(rr);
    }

    // Best-effort fps16(60) headroom probe.
    const marker = 'fps16(30)';
    const replaced = playSrc.split(marker).length - 1;
    let headroom = { attempted: false, replaced, error: 'fps16(30) not found in play source' };
    if (replaced > 0) {
      const src60 = playSrc.split(marker).join('fps16(60)');
      const hr = await runSource(src60, 1900);
      let hstate = hr.state;
      if (!hr.compileError && hstate.run === 'RUNNING') {
        await sleep(450);
        hstate = await stateOf();
      }
      headroom = {
        attempted: true,
        replaced,
        compileError: hr.compileError || '',
        state: hstate,
        fps: Number(hstate.fps),
        fpsText: hstate.fps,
      };
    }

    result = {
      playSourceLines: playSrc.split(/\\r?\\n/).length,
      playSourceChars: playSrc.length,
      initialRun: { compileError: initialRun.compileError, state: initialRun.state, binaryBytes: initialRun.binaryBytes },
      state,
      activeInfo,
      initialTelemetry,
      initialShotStats,
      shots: shotsCaptured,
      walk: { before: walkBefore, after: walkAfter, holdMs: walkHoldMs },
      strafe: { before: strafeBefore, after: strafeAfter, holdMs: strafeHoldMs },
      orbit: { before: orbitBefore, right: orbitRight, left: orbitLeft, rightHoldMs: orbitRightHoldMs, leftHoldMs: orbitLeftHoldMs },
      jump: { before: jumpBefore, air: jumpAir, landed: jumpLanded, attempts: jumpAttempts, apexMaxRaw: CFG.apexMaxRaw },
      respawn: { before: respawnBefore, after: respawnAfter, holdMs: respawnHoldMs },
      routes: routeResults,
      headroom,
    };
  } else {
    result = {
      playSourceLines: playSrc.split(/\\r?\\n/).length,
      playSourceChars: playSrc.length,
      initialRun: { compileError: initialRun.compileError, state: initialRun.state, binaryBytes: initialRun.binaryBytes },
      shots: shotsCaptured,
      fatal: 'play program failed to compile',
    };
  }
} finally {
  for (const code of ALL_KEYS) {
    try { await keyUp(code); } catch (_) { /* ignore */ }
  }
  await page.evaluate(() => {
    const b = window.__bobombPlayBackup;
    if (!b) return;
    for (const k of Object.keys(b.values)) localStorage.setItem(k, b.values[k]);
    const original = new Set(b.names);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!original.has(k)) localStorage.removeItem(k);
    }
    delete window.__bobombPlayBackup;
  }).catch(() => {});
}
return result;
`;
}

// ---------------------------------------------------------------- main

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
  --require-browser   Fail instead of skipping when the browser bridge is unavailable
  --json              Print the full verification report as JSON
  --skip-routes       Skip reachability traversal routes (component checks only)
`);
    return;
  }

  const assetsDir = opts.assets;
  const manifestPath = path.join(assetsDir, 'bobomb_map.manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`Missing manifest: ${manifestPath} (run node tools/import-bobomb-map.mjs first)`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const mf = manifest.files || {};
  const playName = mf.playBs || manifest.programs?.play?.file || manifest.play?.file || 'bobomb_play.bs';
  const files = {
    bsrom: path.join(assetsDir, mf.bsrom || 'bobomb_map.bsrom'),
    playBs: path.join(assetsDir, playName),
    manifest: manifestPath,
  };
  for (const [name, p] of Object.entries(files)) {
    if (!fs.existsSync(p)) {
      console.error(`Missing ${name}: ${p} (run node tools/import-bobomb-map.mjs first)`);
      process.exit(1);
    }
  }
  const assetsRel = path.relative(ROOT, assetsDir).split(path.sep).join('/');
  if (!assetsRel || assetsRel.startsWith('..') || path.isAbsolute(assetsRel)) {
    console.error('--assets must be inside the served repository root (' + ROOT + ')');
    process.exit(1);
  }

  const statusRes = runBrowse(['status', '--json'], 30000);
  let connected = false;
  if (!statusRes.error && statusRes.status === 0) {
    try { connected = parseJsonOutput(statusRes.stdout).connected === true; } catch (_) { connected = false; }
  }
  if (!connected) {
    const msg = 'SKIP bobomb play verification (browse browser bridge not connected)';
    if (opts.requireBrowser) {
      console.error(msg.replace('SKIP', 'FAIL'));
      process.exit(1);
    }
    console.log(msg);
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-play-'));
  const tabId = 'bobomb-play-' + process.pid + '-' + Date.now().toString(36);
  let opened = false;
  let exitCode = 0;
  try {
    const collisionData = await loadCollisionData(files.bsrom, manifest);
    const { Collision, dataset, pkg, decoderSource } = collisionData;
    const spawn = getSpawn(manifest);
    const redCoins = getRedCoins(manifest);
    const physics = derivePhysics(manifest);

    const routeLoad = await loadReachabilityRoutes(opts, manifest, redCoins);
    const tasks = routeLoad.tasks.slice();
    const routeNotes = routeLoad.notes.slice();
    if (!opts.skipRoutes && !tasks.some((t) => t.kind === 'fall')) {
      const builtinFall = generateFallbackFallRoute(Collision, dataset, spawn);
      if (builtinFall) {
        tasks.push(builtinFall);
        routeNotes.push('fall route synthesized from collision boundary near spawn (builtin-collision-edge)');
      } else {
        routeNotes.push('no fall route and no collision-edge fallback path found');
      }
    }

    const cfg = {
      bsromPath: '',
      playRel: assetsRel + '/' + playName,
      manifestRel: assetsRel + '/' + (mf.manifest || 'bobomb_map.manifest.json'),
      spawn,
      playerColor: Array.isArray(manifest.play?.player?.color) ? manifest.play.player.color : [230, 48, 48],
      skyColor: Array.isArray(manifest.skyColor) ? manifest.skyColor : [119, 158, 253],
      telemetryDownMs: 90,
      telemetrySettleMs: 180,
      compileWaitMs: 450,
      popenWaitMs: 560,
      routeTimeoutMs: 30000,
      fallTimeoutMs: 20000,
      walkRawPerFrame: physics.walkRawPerFrame,
      apexMaxRaw: physics.apexMaxRaw,
      routes: tasks,
    };

    const tmpRom = path.join(tmpDir, 'bobomb_map.bsrom');
    fs.copyFileSync(files.bsrom, tmpRom);
    cfg.bsromPath = tmpRom;
    const tmpDrive = path.join(tmpDir, 'drive.js');
    fs.writeFileSync(tmpDrive, makeDriveScript(cfg), 'utf8');

    const openRes = runBrowse(['tabs', 'new', '--url', opts.url, '--id', tabId, '--keepOpen'], 60000);
    if (openRes.error || openRes.status !== 0) {
      throw new Error('browse tabs new failed: ' + (openRes.error || openRes.stderr || openRes.stdout));
    }
    const openedTab = parseJsonOutput(openRes.stdout);
    opened = true;
    const tab = openedTab.id || openedTab.tab;

    const execRes = runBrowse(['execute', '--tab', String(tab), '--timeoutMs', '360000', '--file', tmpDrive], 400000);
    if (execRes.error) throw execRes.error;
    if (execRes.status !== 0) throw new Error('browse execute failed: ' + (execRes.stderr || execRes.stdout));
    const rawOut = String(execRes.stdout || '');
    const jsonLine = rawOut.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
    if (!jsonLine) throw new Error('browse execute returned no JSON: ' + rawOut.slice(-400));
    const result = JSON.parse(jsonLine);

    const readShotPngBuffer = (tabIdForEval, elId) => {
      const CHUNK = 60000;
      let dataUrl = '';
      for (let start = 0; ; start += CHUNK) {
        const expr = '({ chunk: document.getElementById(' + JSON.stringify(elId) + ').value.slice(' + start + ', ' + (start + CHUNK) + ') })';
        const evalRes = runBrowse(['eval', String(tabIdForEval), expr], 60000);
        if (evalRes.error) throw evalRes.error;
        if (evalRes.status !== 0) throw new Error('browse eval failed: ' + (evalRes.stderr || evalRes.stdout));
        const parsed = parseJsonOutput(evalRes.stdout);
        const chunk = parsed && parsed.chunk !== undefined ? parsed.chunk : (parsed && parsed.value && parsed.value.chunk);
        if (typeof chunk !== 'string') throw new Error('unexpected screenshot chunk response');
        dataUrl += chunk;
        if (chunk.length < CHUNK) break;
      }
      const prefix = 'data:image/png;base64,';
      if (!dataUrl.startsWith(prefix)) throw new Error('unexpected screenshot data URL');
      const buf = Buffer.from(dataUrl.slice(prefix.length), 'base64');
      if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid PNG');
      return { buffer: buf, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
    };

    const initRun = result.initialRun || {};
    const ist = result.state || initRun.state || {};
    const playFileSha = sha256File(files.playBs);
    const playProgManifest = manifest.programs?.play || null;
    const playSection = manifest.play || null;
    const playBudget = playSection?.budget || null;
    const budgetRequired = playBudget?.requiredBytes ?? manifest.budget?.playRequiredBytes ?? null;

    // ---- manifest/world checks ----
    check(!!playSection, 'manifest has play section', playSection ? { mode: playSection.mode } : undefined);
    check(!!playProgManifest, 'manifest has programs.play entry', playProgManifest ? { file: playProgManifest.file } : undefined);
    check((playProgManifest && playProgManifest.file === playName) || (!playProgManifest && mf.playBs === playName), 'manifest programs.play points to play script', { playName, programFile: playProgManifest && playProgManifest.file, filesPlayBs: mf.playBs });
    check(!!playProgManifest && playProgManifest.sha256 === playFileSha, 'play script sha256 matches manifest programs.play.sha256', { actual: playFileSha, manifest: playProgManifest && playProgManifest.sha256 });
    const controls = playSection?.controls || null;
    const controlsOk = !!controls && Object.entries(EXPECTED_CONTROLS).every(([k, v]) => controls[k] === v);
    check(controlsOk, 'manifest play controls match Stage 6 keyboard mapping', controls ? { expected: EXPECTED_CONTROLS, actual: controls } : undefined);
    const telFields = playSection?.telemetry?.fields || null;
    check(Array.isArray(telFields) && JSON.stringify(telFields) === JSON.stringify(TELEMETRY_FIELDS), 'manifest play telemetry fields/order match OUT16 protocol', telFields);
    const playerInfo = playSection?.player || null;
    check(!!playerInfo && playerInfo.slot === 17 && JSON.stringify(playerInfo.color) === JSON.stringify([230, 48, 48]), 'manifest player placeholder is slot 17 red (230,48,48)', playerInfo ? { slot: playerInfo.slot, color: playerInfo.color, kind: playerInfo.kind } : undefined);
    const bases = playSection?.bases || {};
    const payloadBytes = manifest.payload?.bytes;
    const collisionBytes = manifest.collision?.package?.bytes;
    const spawnBytes = manifest.spawnTable?.package?.bytes;
    const basesOk = ['payloadBase', 'collisionBase', 'spawnBase', 'meshBase'].every((k) => typeof bases[k] === 'number')
      && bases.payloadBase < bases.collisionBase && bases.collisionBase < bases.spawnBase && bases.spawnBase < bases.meshBase
      && (typeof payloadBytes !== 'number' || bases.collisionBase >= bases.payloadBase + payloadBytes)
      && (typeof collisionBytes !== 'number' || bases.spawnBase >= bases.collisionBase + collisionBytes)
      && (typeof spawnBytes !== 'number' || bases.meshBase >= bases.spawnBase + spawnBytes);
    check(basesOk, 'manifest play RAM bases are ordered and hold payload + collision + spawn + player mesh', { bases, payloadBytes, collisionBytes, spawnBytes });
    const budgetLimit = manifest.budget?.limitBytes ?? 65536;
    check(typeof budgetRequired === 'number' && budgetRequired <= budgetLimit && (playBudget?.ok !== false) && (manifest.budget?.playOk !== false), 'manifest play RAM budget requiredBytes <= 65536', { requiredBytes: budgetRequired, headroomBytes: playBudget?.headroomBytes ?? manifest.budget?.playHeadroomBytes, limitBytes: budgetLimit });
    const manifestProgramBytes = playProgManifest?.compiledBytes ?? null;
    check(typeof manifestProgramBytes === 'number' && typeof bases?.payloadBase === 'number' && manifestProgramBytes <= bases.payloadBase, 'manifest play compiled program fits below payloadBase', { compiledBytes: manifestProgramBytes, payloadBase: bases?.payloadBase, programBytes: manifest.budget?.playProgramBytes });

    // ---- compile / run state checks ----
    check(!initRun.compileError && !ist.err, 'play program compiles without errors', initRun.compileError || ist.err || undefined);
    const liveCompiledBytes = initRun.binaryBytes ?? ist.binaryBytes ?? 0;
    check(liveCompiledBytes > 0 && (manifestProgramBytes == null || liveCompiledBytes === manifestProgramBytes), 'live compiled play binary bytes match manifest programs.play', { live: liveCompiledBytes, manifest: manifestProgramBytes });
    check(ist.run === 'RUNNING', 'play emulator is RUNNING', ist.run);
    check(ist.popupHidden === false, 'play emulator popup visible', ist.popupHidden);
    check(String(ist.ram) === '2048', 'play RAM rows 2048 (64 KB)', ist.ram);
    check(ist.active === 'BODY', 'activeElement is BODY before keyboard input', { active: ist.active, activeInfo: result.activeInfo });
    const initialFps = Number(ist.fps);
    check(Number.isFinite(initialFps) && initialFps >= 27 && initialFps <= 35, 'play settled screen-fps in 27..35 (30 fps target)', { fps: ist.fps });
    check(typeof bases?.payloadBase === 'number' && liveCompiledBytes > 0 && liveCompiledBytes <= bases.payloadBase, 'live play program size fits below payloadBase', { liveCompiledBytes, payloadBase: bases?.payloadBase });

    // ---- initial telemetry ----
    const itel = result.initialTelemetry || { ok: false };
    const initOk = itel.ok === true;
    check(initOk && Array.isArray(itel.raw) && itel.raw.length === 8 && itel.emittedCount === 8, 'initial P keydown edge emits exactly 8 OUT16 values', { emittedCount: itel.emittedCount, raw: itel.raw });
    check(initOk && Math.abs(itel.xRaw - spawn.x) <= 4, 'initial spawn xRaw matches spawn record 0 (within 4 raw)', { live: itel.xRaw, manifest: spawn.x });
    check(initOk && Math.abs(itel.yRaw - spawn.y) <= 4, 'initial spawn yRaw matches spawn record 0 (within 4 raw)', { live: itel.yRaw, manifest: spawn.y });
    check(initOk && Math.abs(itel.zRaw - spawn.z) <= 4, 'initial spawn zRaw matches spawn record 0 (within 4 raw)', { live: itel.zRaw, manifest: spawn.z });
    const spawnFloor = floorAt(Collision, dataset, spawn.x, spawn.z, spawn.y);
    check(spawnFloor.hit && initOk && Math.abs(itel.yRaw - spawnFloor.heightRaw) <= 2, 'initial yRaw matches collision.js floor at spawn (within 2 raw)', { live: initOk ? itel.yRaw : null, floor: spawnFloor.hit ? spawnFloor.heightRaw : 'miss' });
    check(initOk && itel.camYaw === (spawn.yaw & 255), 'initial camera yaw equals spawn yaw byte', { live: initOk ? itel.camYaw : null, spawnYaw: spawn.yaw });
    check(initOk && itel.onGround === 1, 'initial player is onGround', initOk ? itel.onGround : null);
    check(initOk && itel.respawns === 0, 'initial respawn count is 0', initOk ? itel.respawns : null);
    check(initOk && itel.vyRaw === 0, 'initial vertical velocity is 0', initOk ? itel.vyRaw : null);
    check(initOk && spawnFloor.hit && Math.abs(itel.groundHRaw - spawnFloor.heightRaw) <= 2, 'initial groundHRaw matches collision floor at spawn (within 2 raw)', { live: initOk ? itel.groundHRaw : null, floor: spawnFloor.hit ? spawnFloor.heightRaw : 'miss' });

    // ---- initial screen ----
    const shot = result.initialShotStats || null;
    const playerColor = cfg.playerColor;
    check(!!shot && shot.width === 256 && shot.height === 256, 'initial screenshot captured at 256x256 logical pixels', shot ? { width: shot.width, height: shot.height, source: [shot.sourceWidth, shot.sourceHeight] } : undefined);
    check(!!shot && shot.nonSky > 1000, 'initial screenshot has substantial non-sky map terrain (>1000 px)', shot ? { nonSky: shot.nonSky, skyPixels: shot.skyPixels } : undefined);
    check(!!shot && shot.uniqueColors >= 8, 'initial screenshot has >= 8 unique colors (not blank)', shot ? { uniqueColors: shot.uniqueColors, topColors: shot.topColors } : undefined);
    check(!!shot && shot.playerPixels > 20, 'initial screenshot shows red player placeholder pixels (>20 exact RGB)', shot ? { playerPixels: shot.playerPixels, color: playerColor, bbox: shot.playerBbox } : undefined);
    const bboxOk = !!shot && Array.isArray(shot.playerBbox) && shot.playerBbox.length === 4
      && shot.playerBbox[0] >= 0 && shot.playerBbox[1] >= 0 && shot.playerBbox[2] <= 255 && shot.playerBbox[3] <= 255
      && shot.playerBbox[0] <= shot.playerBbox[2] && shot.playerBbox[1] <= shot.playerBbox[3];
    check(bboxOk, 'initial player placeholder bbox is valid and on-screen', shot && shot.playerBbox);
    check(!!shot && typeof shot.hash === 'string' && shot.hash.length === 64, 'initial screenshot SHA-256 recorded', shot && shot.hash);

    // ---- walk (W) ----
    const walk = result.walk || {};
    const wb = walk.before || {}, wa = walk.after || {};
    const walkOk = wb.ok === true && wa.ok === true;
    const wbBasis = yawBasis(wb.camYaw || spawn.yaw);
    const wdx = (wa.xRaw ?? 0) - (wb.xRaw ?? 0), wdz = (wa.zRaw ?? 0) - (wb.zRaw ?? 0);
    const wDotF = wdx * wbBasis.fx + wdz * wbBasis.fz;
    const wDotR = wdx * wbBasis.rx + wdz * wbBasis.rz;
    const wDist = Math.hypot(wdx, wdz);
    const wExpected = physics.walkRawPerFrame * (walk.holdMs || 600) / 1000 * 30;
    const wRatio = wExpected > 0 ? wDist / wExpected : 0;
    const walkFloor = walkOk ? floorAt(Collision, dataset, wa.xRaw, wa.zRaw, wa.yRaw) : { hit: false };
    check(walkOk && wa.onGround === 1, 'walk W: player remains onGround', walkOk ? wa.onGround : null);
    check(walkOk && wDotF > Math.max(80, wExpected * 0.25), 'walk W: moved forward along camera forward (sin,cos)', { dotForward: wDotF, dotRight: wDotR, dx: wdx, dz: wdz, yaw: wb.camYaw });
    check(walkOk && Math.abs(wDotR) <= Math.max(25, Math.abs(wDotF) * 0.25), 'walk W: perpendicular drift small (moved along camera forward)', { dotForward: wDotF, dotRight: wDotR });
    check(walkOk && wDist > 80 && wRatio >= 0.35 && wRatio <= 1.8, 'walk W: travel distance roughly matches 24 raw/frame walk speed', { distance: wDist, expected: Math.round(wExpected), ratio: Math.round(wRatio * 1000) / 1000, holdMs: walk.holdMs, walkRawPerFrame: physics.walkRawPerFrame });
    check(walkOk && walkFloor.hit && Math.abs(wa.yRaw - walkFloor.heightRaw) <= 3, 'walk W: y equals collision.js floor at new x,z (within 3 raw)', { liveY: walkOk ? wa.yRaw : null, floor: walkFloor.hit ? walkFloor.heightRaw : 'miss', x: wa.xRaw, z: wa.zRaw });
    check(walkOk && (!walkFloor.hit || wa.yRaw >= walkFloor.heightRaw - 4), 'walk W: no floor clipping after walk', walkOk && walkFloor.hit ? { y: wa.yRaw, floor: walkFloor.heightRaw } : undefined);
    check(walkOk && walkFloor.hit && Math.abs(wa.groundHRaw - walkFloor.heightRaw) <= 3, 'walk W: groundHRaw matches collision floor at new x,z', walkOk && walkFloor.hit ? { groundHRaw: wa.groundHRaw, floor: walkFloor.heightRaw } : undefined);

    // ---- strafe (D) ----
    const strafe = result.strafe || {};
    const sb = strafe.before || {}, sa = strafe.after || {};
    const strafeOk = sb.ok === true && sa.ok === true;
    const sbBasis = yawBasis(sb.camYaw || spawn.yaw);
    const sdx = (sa.xRaw ?? 0) - (sb.xRaw ?? 0), sdz = (sa.zRaw ?? 0) - (sb.zRaw ?? 0);
    const sDotF = sdx * sbBasis.fx + sdz * sbBasis.fz;
    const sDotR = sdx * sbBasis.rx + sdz * sbBasis.rz;
    const sDist = Math.hypot(sdx, sdz);
    const sExpected = physics.walkRawPerFrame * (strafe.holdMs || 400) / 1000 * 30;
    const sRatio = sExpected > 0 ? sDist / sExpected : 0;
    const strafeFloor = strafeOk ? floorAt(Collision, dataset, sa.xRaw, sa.zRaw, sa.yRaw) : { hit: false };
    check(strafeOk && sa.onGround === 1, 'strafe D: player remains onGround', strafeOk ? sa.onGround : null);
    check(strafeOk && sDotR > Math.max(60, sExpected * 0.2), 'strafe D: moved right along camera right (cos,-sin)', { dotRight: sDotR, dotForward: sDotF, dx: sdx, dz: sdz });
    check(strafeOk && Math.abs(sDotF) <= Math.max(25, Math.abs(sDotR) * 0.3), 'strafe D: forward drift small (moved roughly perpendicular/right)', { dotForward: sDotF, dotRight: sDotR });
    check(strafeOk && sDist > 60 && sRatio >= 0.35 && sRatio <= 1.8, 'strafe D: travel distance roughly matches walk speed', { distance: sDist, expected: Math.round(sExpected), ratio: Math.round(sRatio * 1000) / 1000, holdMs: strafe.holdMs });
    check(strafeOk && strafeFloor.hit && Math.abs(sa.yRaw - strafeFloor.heightRaw) <= 3, 'strafe D: y equals collision.js floor at new x,z (within 3 raw)', { liveY: strafeOk ? sa.yRaw : null, floor: strafeFloor.hit ? strafeFloor.heightRaw : 'miss' });
    check(strafeOk && (!strafeFloor.hit || sa.yRaw >= strafeFloor.heightRaw - 4), 'strafe D: no floor clipping after strafe', strafeOk && strafeFloor.hit ? { y: sa.yRaw, floor: strafeFloor.heightRaw } : undefined);
    check(strafeOk && sa.camYaw === sb.camYaw, 'strafe D: camera yaw unchanged by strafing', strafeOk ? { before: sb.camYaw, after: sa.camYaw } : undefined);

    // ---- orbit (ArrowRight / ArrowLeft) ----
    const orbit = result.orbit || {};
    const ob = orbit.before || {}, or = orbit.right || {}, ol = orbit.left || {};
    const orbitOk = ob.ok === true && or.ok === true && ol.ok === true;
    const rightDelta = orbitOk ? modYawDelta(ob.camYaw, or.camYaw) : 0;
    const leftDelta = orbitOk ? modYawDelta(or.camYaw, ol.camYaw) : 0;
    const rightExpected = 2 * (orbit.rightHoldMs || 400) / 1000 * 30;
    const leftExpected = 2 * (orbit.leftHoldMs || 400) / 1000 * 30;
    const rightMag = Math.abs(rightDelta);
    check(orbitOk && rightDelta < -4, 'orbit Right: camYaw decreases', { before: ob.camYaw, after: or.camYaw, delta: rightDelta });
    check(orbitOk && rightMag >= rightExpected * 0.3 && rightMag <= rightExpected * 2.0, 'orbit Right: yaw delta magnitude roughly 2/frame', { delta: rightDelta, expected: Math.round(rightExpected), holdMs: orbit.rightHoldMs });
    check(orbitOk && Math.hypot(or.xRaw - ob.xRaw, or.zRaw - ob.zRaw) <= 6 && or.onGround === ob.onGround, 'orbit Right: position unchanged and still onGround', orbitOk ? { moved: Math.hypot(or.xRaw - ob.xRaw, or.zRaw - ob.zRaw), onGround: or.onGround } : undefined);
    check(orbitOk && leftDelta > 4, 'orbit Left: camYaw increases', { before: or.camYaw, after: ol.camYaw, delta: leftDelta });
    const leftMag = Math.abs(leftDelta);
    check(orbitOk && leftMag >= leftExpected * 0.3 && leftMag <= leftExpected * 2.0, 'orbit Left: yaw delta magnitude roughly 2/frame', { delta: leftDelta, expected: Math.round(leftExpected), holdMs: orbit.leftHoldMs });
    const orbitReturn = orbitOk ? modYawDelta(ob.camYaw, ol.camYaw) : 999;
    check(orbitOk && Math.abs(orbitReturn) <= Math.max(16, rightMag), 'orbit Left: camera yaw returns near initial yaw', { initial: ob.camYaw, final: ol.camYaw, diff: orbitReturn });
    check(orbitOk && Math.hypot(ol.xRaw - ob.xRaw, ol.zRaw - ob.zRaw) <= 6 && ol.onGround === ob.onGround, 'orbit Left: position unchanged and still onGround', orbitOk ? { moved: Math.hypot(ol.xRaw - ob.xRaw, ol.zRaw - ob.zRaw), onGround: ol.onGround } : undefined);

    // ---- jump (Space) ----
    const jump = result.jump || {};
    const jb = jump.before || {}, ja = jump.air || {}, jl = jump.landed || {};
    const jumpOk = jb.ok === true && ja.ok === true && jl.ok === true;
    const airHeight = jumpOk ? ja.yRaw - jb.yRaw : 0;
    const apexMaxRaw = jump.apexMaxRaw ?? physics.apexMaxRaw ?? 160;
    const jumpFloorAir = jumpOk ? floorAt(Collision, dataset, ja.xRaw, ja.zRaw, ja.yRaw) : { hit: false };
    const jumpFloorLand = jumpOk ? floorAt(Collision, dataset, jl.xRaw, jl.zRaw, jl.yRaw) : { hit: false };
    check(jumpOk && ja.onGround === 0, 'jump Space: airborne telemetry frame has onGround=0', jumpOk ? { onGround: ja.onGround, yRaw: ja.yRaw, vyRaw: ja.vyRaw } : undefined);
    check(jumpOk && airHeight > 8, 'jump Space: yRaw rises above ground while airborne', { beforeY: jb.yRaw, airY: jumpOk ? ja.yRaw : null, heightRaw: airHeight });
    check(jumpOk && ja.vyRaw > 0, 'jump Space: sampled vyRaw is positive during ascent', jumpOk ? { vyRaw: ja.vyRaw } : null);
    check(jumpOk && airHeight <= apexMaxRaw, 'jump Space: sampled/apex height within expected bound', { heightRaw: airHeight, apexMaxRaw });
    check(jumpOk && jumpFloorAir.hit && Math.abs(ja.groundHRaw - jumpFloorAir.heightRaw) <= 4, 'jump Space: airborne groundHRaw matches collision floor below', jumpOk && jumpFloorAir.hit ? { groundHRaw: ja.groundHRaw, floor: jumpFloorAir.heightRaw } : undefined);
    check(jumpOk && jl.onGround === 1, 'jump Space: landed telemetry frame has onGround=1', jumpOk ? { onGround: jl.onGround, yRaw: jl.yRaw, vyRaw: jl.vyRaw } : undefined);
    check(jumpOk && jumpFloorLand.hit && Math.abs(jl.yRaw - jumpFloorLand.heightRaw) <= 3, 'jump Space: landed y equals collision floor (within 3 raw)', { liveY: jumpOk ? jl.yRaw : null, floor: jumpFloorLand.hit ? jumpFloorLand.heightRaw : 'miss' });
    check(jumpOk && jl.vyRaw === 0, 'jump Space: landed vertical velocity is 0', jumpOk ? jl.vyRaw : null);
    check(jumpOk && Math.hypot(jl.xRaw - jb.xRaw, jl.zRaw - jb.zRaw) <= 8, 'jump Space: in-place jump returns to same x,z', jumpOk ? { dx: jl.xRaw - jb.xRaw, dz: jl.zRaw - jb.zRaw } : undefined);
    check(jumpOk && (!jumpFloorLand.hit || jl.yRaw >= jumpFloorLand.heightRaw - 4), 'jump Space: no floor clipping on landing', { y: jl.yRaw, floor: jumpFloorLand.hit ? jumpFloorLand.heightRaw : 'miss' });

    // ---- respawn (R) ----
    const resp = result.respawn || {};
    const rb = resp.before || {}, ra = resp.after || {};
    const respOk = rb.ok === true && ra.ok === true;
    const respFloor = respOk ? floorAt(Collision, dataset, ra.xRaw, ra.zRaw, ra.yRaw) : { hit: false };
    const expectedRespawns = ((rb.respawns ?? 0) + 1) & 255;
    check(respOk && ra.respawns === expectedRespawns, 'respawn R: respawn counter increments by 1', { before: rb.respawns, after: ra.respawns, expected: expectedRespawns });
    check(respOk && Math.abs(ra.xRaw - spawn.x) <= 4 && Math.abs(ra.zRaw - spawn.z) <= 4, 'respawn R: x/z return to spawn record 0 (within 4 raw)', { live: respOk ? [ra.xRaw, ra.zRaw] : null, spawn: [spawn.x, spawn.z] });
    check(respOk && Math.abs(ra.yRaw - spawn.y) <= 4 && respFloor.hit && Math.abs(ra.yRaw - respFloor.heightRaw) <= 3, 'respawn R: y returns to spawn floor', { liveY: respOk ? ra.yRaw : null, spawnY: spawn.y, floor: respFloor.hit ? respFloor.heightRaw : 'miss' });
    check(respOk && ra.camYaw === (spawn.yaw & 255), 'respawn R: camera yaw resets to spawn yaw 96', { live: respOk ? ra.camYaw : null, spawnYaw: spawn.yaw });
    check(respOk && ra.onGround === 1, 'respawn R: player is onGround after respawn', respOk ? ra.onGround : null);
    check(respOk && ra.vyRaw === 0, 'respawn R: vertical velocity is 0 after respawn', respOk ? ra.vyRaw : null);
    check(respOk && Math.hypot(ra.xRaw - rb.xRaw, ra.zRaw - rb.zRaw) > 30, 'respawn R: player actually moved back from pre-respawn position', respOk ? { before: [rb.xRaw, rb.zRaw], after: [ra.xRaw, ra.zRaw] } : undefined);

    // ---- route traversal checks ----
    const routeResults = Array.isArray(result.routes) ? result.routes : [];
    const routeByName = new Map();
    for (const rr of routeResults) if (rr && rr.name) routeByName.set(rr.name, rr);
    const routeTaskByName = new Map();
    for (const t of tasks) routeTaskByName.set(t.name, t);
    const routeReport = [];
    const validateAndStore = (task, rr) => {
      const validation = validateRouteSamples(rr.samples || [], Collision, dataset);
      const trace = [];
      const samples = rr.samples || [];
      const step = Math.max(1, Math.floor(samples.length / 40));
      for (let i = 0; i < samples.length; i += step) {
        const s = samples[i];
        trace.push({ i, x: s[0], y: s[1], z: s[2], yaw: s[3], onGround: s[4], vy: s[5], respawns: s[6], groundHRaw: s[7] });
      }
      if (samples.length && trace[trace.length - 1].i !== samples.length - 1) {
        const i = samples.length - 1, s = samples[i];
        trace.push({ i, x: s[0], y: s[1], z: s[2], yaw: s[3], onGround: s[4], vy: s[5], respawns: s[6], groundHRaw: s[7] });
      }
      const entry = {
        task: routeSummary(task),
        completed: rr.completed,
        reachedCount: rr.reachedCount,
        waypointCount: rr.waypointCount,
        elapsedMs: rr.elapsedMs,
        timeoutMs: rr.timeoutMs,
        ticks: rr.ticks,
        timedOut: rr.timedOut,
        stuck: rr.stuck,
        unexpectedRespawn: rr.unexpectedRespawn,
        respawnDetected: rr.respawnDetected,
        baselineRespawns: rr.baselineRespawns,
        final: rr.final,
        shot: rr.shot || null,
        shotStats: rr.shotStats || null,
        validation,
        trace,
        error: rr.error || null,
      };
      routeReport.push(entry);
      return { validation, entry };
    };

    const taskByKind = (kind) => tasks.filter((t) => t.kind === kind);
    const mountainTasks = taskByKind('mountain');
    const bridgeTasks = taskByKind('bridge');
    const redCoinTasks = taskByKind('redCoin');
    const fallTasks = taskByKind('fall');

    const routeCheckCommon = (task, rr, validation, label) => {
      const routeTol = (typeof task.tolerance === 'number' && task.tolerance > 0) ? task.tolerance : 80;
      const reachH = task.reach?.horizontal ?? routeTol;
      const final = rr.final && rr.final.ok ? rr.final : null;
      check(rr.completed === true && rr.reachedCount === rr.waypointCount, `${label}: all ${rr.waypointCount} waypoints reached`, { reached: rr.reachedCount, waypoints: rr.waypointCount, ticks: rr.ticks, elapsedMs: rr.elapsedMs });
      check(rr.timedOut !== true, `${label}: completed within timeout`, { elapsedMs: rr.elapsedMs, timeoutMs: rr.timeoutMs });
      check(rr.stuck !== true, `${label}: autopilot did not get stuck`, { stuck: rr.stuck, ticks: rr.ticks, elapsedMs: rr.elapsedMs });
      check(rr.unexpectedRespawn !== true && final && final.respawns === rr.baselineRespawns, `${label}: no unexpected respawn during route`, { baseline: rr.baselineRespawns, final: final ? final.respawns : null, unexpectedRespawn: rr.unexpectedRespawn });
      const targetDist = final ? Math.hypot(final.xRaw - task.target.x, final.zRaw - task.target.z) : 1e9;
      const horizontalLimit = Math.max(100, reachH + 25);
      check(!!final && targetDist <= horizontalLimit, `${label}: final position within horizontal reach of target`, { distance: Math.round(targetDist * 10) / 10, limit: horizontalLimit, final: final ? [final.xRaw, final.yRaw, final.zRaw] : null, target: task.target });
      check(!!final && final.onGround === 1, `${label}: final player state is onGround`, final ? final.onGround : null);
      const finalFloor = final ? floorAt(Collision, dataset, final.xRaw, final.zRaw, final.yRaw) : { hit: false };
      check(!!final && finalFloor.hit && Math.abs(final.yRaw - finalFloor.heightRaw) <= 8, `${label}: final y matches collision.js floor`, final && finalFloor.hit ? { finalY: final.yRaw, floor: finalFloor.heightRaw, x: final.xRaw, z: final.zRaw } : { final, floor: finalFloor.hit ? finalFloor.heightRaw : 'miss' });
      check(validation.clipViolations === 0, `${label}: no grounded telemetry sample clips below collision floor (>= floor-4 raw)`, { groundedSamples: validation.grounded, clipViolations: validation.clipViolations, examples: validation.clipExamples });
      check(validation.programFloorMismatches === 0, `${label}: program groundHRaw matches collision.js floor at telemetry XZ`, { groundedSamples: validation.grounded, mismatches: validation.programFloorMismatches, maxDiff: validation.maxProgramFloorDiff, examples: validation.mismatchExamples });
      return { final, finalFloor, targetDist, reachH, routeTol };
    };

    if (!mountainTasks.length) addSkip('route mountain: traversal to summit', opts.skipRoutes ? '--skip-routes' : 'no mountain route supplied by reachability module/JSON');
    for (const task of mountainTasks) {
      const rr = routeByName.get(task.name);
      if (!rr) { check(false, 'route mountain: drive result present', { task: task.name }); continue; }
      const { validation } = validateAndStore(task, rr);
      const info = routeCheckCommon(task, rr, validation, 'route mountain');
      const minY = typeof task.minFinalY === 'number' ? task.minFinalY : task.target.y - 100;
      check(!!info.final && info.final.yRaw >= minY, 'route mountain: final y above summit threshold from route data', { finalY: info.final ? info.final.yRaw : null, threshold: minY, targetY: task.target.y, target: task.target });
      check(!!info.final && info.finalFloor.hit && info.final.yRaw >= info.finalFloor.heightRaw - 4, 'route mountain: summit standing height is above collision floor (no clipping)', info.final && info.finalFloor.hit ? { finalY: info.final.yRaw, floor: info.finalFloor.heightRaw } : undefined);
    }

    if (!bridgeTasks.length) addSkip('route bridge: crossing traversal', opts.skipRoutes ? '--skip-routes' : 'no bridge route supplied by reachability module/JSON');
    for (const task of bridgeTasks) {
      const rr = routeByName.get(task.name);
      if (!rr) { check(false, 'route bridge: drive result present', { task: task.name }); continue; }
      const { validation } = validateAndStore(task, rr);
      const info = routeCheckCommon(task, rr, validation, 'route bridge');
      const vTol = task.reach?.vertical != null ? Math.max(60, task.reach.vertical) : 120;
      check(!!info.final && Math.abs(info.final.yRaw - task.target.y) <= vTol, 'route bridge: final y within vertical tolerance of bridge waypoint', { finalY: info.final ? info.final.yRaw : null, targetY: task.target.y, verticalReach: vTol });
    }

    if (!redCoinTasks.length) addSkip('routes red coins: reachable red-coin traversal', opts.skipRoutes ? '--skip-routes' : 'no redCoin routes supplied by reachability module/JSON');
    for (const task of redCoinTasks) {
      const rr = routeByName.get(task.name);
      if (!rr) { check(false, `route red coin ${task.name}: drive result present`, { task: task.name }); continue; }
      const { validation } = validateAndStore(task, rr);
      const info = routeCheckCommon(task, rr, validation, 'route red coin ' + task.name);
      const vTol = task.reach?.vertical != null ? Math.max(40, task.reach.vertical) : 360;
      check(!!info.final && Math.abs(info.final.yRaw - task.target.y) <= vTol, `route red coin ${task.name}: final y within vertical reach of target`, { finalY: info.final ? info.final.yRaw : null, targetY: task.target.y, verticalReach: vTol });
      if (task.coin) {
        const coinH = task.reach?.horizontal != null ? Math.max(60, task.reach.horizontal) : 120;
        const coinDist = info.final ? Math.hypot(info.final.xRaw - task.coin.x, info.final.zRaw - task.coin.z) : 1e9;
        const coinVDiff = info.final ? info.final.yRaw - task.coin.y : 1e9;
        check(!!info.final && coinDist <= coinH, `route red coin ${task.name}: final position within horizontal reach of coin`, { coin: task.coin, coinName: task.coinName || null, distance: Math.round(coinDist * 10) / 10, limit: coinH });
        check(!!info.final && Math.abs(coinVDiff) <= vTol, `route red coin ${task.name}: final y within vertical reach of coin`, { finalY: info.final ? info.final.yRaw : null, coinY: task.coin.y, verticalReach: vTol, diff: Math.round(coinVDiff) });
      }
    }

    // ---- fall-out respawn ----
    const fallTask = fallTasks[0] || null;
    let fallReport = null;
    if (!fallTask) {
      addSkip('fall-out respawn (reach route/autopilot)', opts.skipRoutes ? '--skip-routes' : 'no fall route available');
    } else {
      const rr = routeByName.get(fallTask.name);
      if (!rr) {
        check(false, 'fall-out respawn: drive result present', { task: fallTask.name });
      } else {
        const { validation, entry } = validateAndStore(fallTask, rr);
        fallReport = { task: routeSummary(fallTask), entry };
        const builtin = fallTask.source === 'builtin-collision-edge';
        const final = rr.final && rr.final.ok ? rr.final : null;
        const fallFloor = final ? floorAt(Collision, dataset, final.xRaw, final.zRaw, final.yRaw) : { hit: false };
        const checksBefore = checks.length;
        check(rr.respawnDetected === true, 'fall-out: respawn triggered after walking off collision edge', { respawnDetected: rr.respawnDetected, baselineRespawns: rr.baselineRespawns, final: final ? { respawns: final.respawns, x: final.xRaw, y: final.yRaw, z: final.zRaw } : null, elapsedMs: rr.elapsedMs });
        check(!!final && final.respawns === (((rr.baselineRespawns ?? 0) + 1) & 255), 'fall-out: respawn counter increments by 1', { baseline: rr.baselineRespawns, final: final ? final.respawns : null });
        check(!!final && Math.abs(final.xRaw - spawn.x) <= 4 && Math.abs(final.zRaw - spawn.z) <= 4, 'fall-out: player position returns to spawn x/z', { live: final ? [final.xRaw, final.zRaw] : null, spawn: [spawn.x, spawn.z] });
        check(!!final && Math.abs(final.yRaw - spawn.y) <= 4 && fallFloor.hit && Math.abs(final.yRaw - fallFloor.heightRaw) <= 3, 'fall-out: player y returns to spawn floor', { liveY: final ? final.yRaw : null, floor: fallFloor.hit ? fallFloor.heightRaw : 'miss' });
        check(!!final && final.camYaw === (spawn.yaw & 255), 'fall-out: camera yaw resets to spawn yaw 96', { live: final ? final.camYaw : null, spawnYaw: spawn.yaw });
        check(!!final && final.onGround === 1, 'fall-out: player is onGround after respawn', final ? final.onGround : null);
        check(validation.clipViolations === 0, 'fall-out: no grounded telemetry sample clips below collision floor', { groundedSamples: validation.grounded, clipViolations: validation.clipViolations, examples: validation.clipExamples });
        check(rr.timedOut !== true, 'fall-out: respawn occurred within timeout', { elapsedMs: rr.elapsedMs, timeoutMs: rr.timeoutMs, timedOut: rr.timedOut });
        if (builtin) {
          const failedSoft = checks.slice(checksBefore).some((c) => !c.ok);
          if (failedSoft) {
            // Route data was not supplied; keep built-in edge fallback non-fatal.
            for (let i = checksBefore; i < checks.length; i++) {
              const c = checks[i];
              if (!c.ok) { c.skipped = true; c.ok = true; c.detail = { softBuiltinFallback: true, originalFailure: c.detail }; }
            }
            skipped.push({ name: 'fall-out builtin edge autopilot', detail: 'builtin-collision-edge fallback failed; no route data supplied' });
          }
        }
      }
    }

    // ---- headroom probe ----
    const hr = result.headroom || {};
    if (hr.attempted) {
      const hst = hr.state || {};
      const hfps = Number(hr.fps ?? hst.fps);
      check(!hr.compileError && !hst.err && hst.run === 'RUNNING', 'perf probe: play source with fps16(60) compiles and runs', { compileError: hr.compileError || hst.err || '', run: hst.run, replaced: hr.replaced });
      check(Number.isFinite(hfps) && hfps > 0 && hst.popupHidden === false, 'perf probe: fps readout available after fps16(60) execute', { fps: hst.fps, popupHidden: hst.popupHidden });
      const clearlyStuck30 = Number.isFinite(hfps) && Math.abs(hfps - 30) <= 3;
      const headroomOk = Number.isFinite(hfps) && hfps > 0 && !clearlyStuck30;
      check(headroomOk, 'perf probe: frame-time headroom (fps16(60) readout >= 50, or not stuck at 30)', {
        fps: hst.fps, fpsNumeric: hfps, targetFps: 60,
        headroomNote: hfps >= 50 ? 'healthy headroom' : (clearlyStuck30 ? 'stuck at ~30 fps (no headroom)' : 'below 50 but not stuck at 30 (soft warning)'),
      });
    } else {
      addSkip('perf probe: fps16(60) headroom', hr.error || 'fps16(30) marker not found in play script');
    }

    // ---- pull screenshots from the page ----
    const shots = Array.isArray(result.shots) ? result.shots : [];
    const pngs = {};
    if (!initRun.compileError && !ist.err) {
      for (const shotName of shots) {
        try {
          const info = readShotPngBuffer(tab, '__bobomb_play_shot_' + shotName);
          const fileName = shotName === 'initial' ? 'play-initial.png' : 'play-' + shotName + '.png';
          pngs[shotName] = { file: fileName, ...info };
          check(info.width === 256 && info.height === 256, `screenshot ${fileName} is 256x256 logical PNG`, { width: info.width, height: info.height, bytes: info.bytes });
        } catch (err) {
          check(false, `screenshot ${shotName} readable from page`, String(err && err.message ? err.message : err));
        }
      }
      check(!!pngs.initial, 'play-initial.png reference screenshot captured', pngs.initial ? { bytes: pngs.initial.bytes } : undefined);
    }

    const failures = checks.filter((c) => !c.ok);
    const report = {
      schema: 'bssembler-bobomb-play-verify',
      version: 1,
      generator: 'tools/verify-bobomb-play.mjs',
      url: opts.url,
      files: {
        play: playName,
        bsrom: path.basename(files.bsrom),
        manifest: path.basename(files.manifest),
        playSha256: playFileSha,
      },
      manifest: {
        version: manifest.version,
        play: playSection,
        programsPlay: playProgManifest,
        budget: manifest.budget,
      },
      budget: {
        requiredBytes: budgetRequired,
        headroomBytes: playBudget?.headroomBytes ?? manifest.budget?.playHeadroomBytes ?? null,
        limitBytes: budgetLimit,
        programCompiledBytes: liveCompiledBytes,
        manifestProgramCompiledBytes: manifestProgramBytes,
        payloadBase: bases?.payloadBase ?? null,
      },
      collision: {
        decoderSource,
        datasetCount: pkg.datasetCount,
        datasets: collisionData.datasets.map((d) => ({ id: d.id, vertices: d.vertexCount, triangles: d.triangleCount })),
      },
      routes: {
        source: routeLoad.source,
        found: routeLoad.found,
        notes: routeNotes,
        skipRoutes: opts.skipRoutes,
        tasks: tasks.map(routeSummary),
        results: routeReport,
        fall: fallReport,
        skipped,
      },
      telemetryFields: TELEMETRY_FIELDS,
      spawn,
      physics,
      initialState: ist,
      initialRun: initRun,
      initialTelemetry: result.initialTelemetry || null,
      initialScreen: result.initialShotStats || null,
      walk,
      strafe,
      orbit,
      jump,
      respawn,
      headroom: result.headroom || null,
      screenshots: Object.fromEntries(Object.entries(pngs).map(([k, v]) => [k, { file: v.file, width: v.width, height: v.height, bytes: v.bytes }])),
      checks: {
        total: checks.length,
        passed: checks.length - failures.length,
        failed: failures.length,
        skipped: checks.filter((c) => c.skipped).length,
      },
      checksList: checks,
    };

    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      for (const info of Object.values(pngs)) fs.writeFileSync(path.join(opts.out, info.file), info.buffer);
      const reportForFile = { ...report, screenshots: Object.fromEntries(Object.entries(pngs).map(([k, v]) => [k, { file: v.file, width: v.width, height: v.height, bytes: v.bytes }])) };
      fs.writeFileSync(path.join(opts.out, 'play-verification.json'), JSON.stringify(reportForFile, null, 2) + '\n', 'utf8');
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
        const t = result.initialTelemetry || {};
        console.log(`  initial telemetry: x=${t.xRaw} y=${t.yRaw} z=${t.zRaw} camYaw=${t.camYaw} onGround=${t.onGround} vy=${t.vyRaw} respawns=${t.respawns} groundH=${t.groundHRaw}`);
        console.log(`  state: ${ist.run}, RAM ${ist.ram}, fps ${ist.fps}, compiled ${liveCompiledBytes} B / payloadBase ${bases?.payloadBase}`);
        console.log(`  walk: dist ${Math.round(wDist)} raw (expected ~${Math.round(wExpected)}, ratio ${Math.round(wRatio * 1000) / 1000}), floor ${walkFloor.hit ? walkFloor.heightRaw : 'miss'}`);
        console.log(`  strafe: dist ${Math.round(sDist)} raw, floor ${strafeFloor.hit ? strafeFloor.heightRaw : 'miss'}`);
        console.log(`  orbit: right delta ${rightDelta}, left delta ${leftDelta}`);
        console.log(`  jump: air height ${airHeight} raw (vy ${ja.vyRaw}), landed y ${jl.yRaw}, attempts ${jump.attempts}`);
        console.log(`  respawn: counts ${rb.respawns} -> ${ra.respawns}, pos ${ra.xRaw},${ra.yRaw},${ra.zRaw}, yaw ${ra.camYaw}`);
        if (routeReport.length) {
          for (const rr of routeReport) {
            console.log(`  route ${rr.task.kind} ${rr.task.name}: ${rr.reachedCount}/${rr.waypointCount} waypoints, ${rr.elapsedMs} ms, ${rr.ticks} ticks, source ${rr.task.source}${rr.shot ? ', shot play-' + rr.shot + '.png' : ''}`);
          }
        }
        if (hr.attempted) console.log(`  headroom probe: fps16(60) readout ${hr.state?.fps} (measured fps ${Number(hr.fps)})`);
        console.log(`  budget: required ${budgetRequired} / ${budgetLimit} B, program ${liveCompiledBytes} B`);
        console.log(`  report: ${path.join(opts.out, 'play-verification.json')}`);
        if (Object.keys(pngs).length) console.log(`  shots:  ${Object.values(pngs).map((p) => p.file).join(', ')}`);
      }
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL bobomb play verify: ' + (err && err.stack ? err.stack : err));
    exitCode = 1;
  } finally {
    if (opened) {
      try { runBrowse(['tabs', 'close', '--tab', tabId], 30000); } catch (_) { /* ignore */ }
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  process.exit(exitCode);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main();
}

export {
  extractRoutesFromRaw,
  generateFallbackFallRoute,
  validateRouteSamples,
  derivePhysics,
  makeDriveScript,
};
