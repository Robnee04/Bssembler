// Shared SM64 course gameplay runtime generator (Slice 2).
//
// Emits Bscript for a 30 Hz fixed-step third-person player layer that can sit
// on top of any imported static course/profile:
//   * keyboard input (WASD camera-relative movement, orbit Left/Right, Space
//     jump, R respawn, P OUT16 telemetry, optional E use/launcher key)
//   * integer Q8.8 player physics (walk speed, jump velocity, gravity, ground
//     snap/step limits, slope-normal filter, fall-out respawn)
//   * ground/wall collision through the Stage 4 COLDEF/COLFLOOR/COLWALL opcodes
//   * optional shared lift platforms (simple moving floor + checker mesh)
//   * optional launch/warp triggers (minimal cannon/warp piece)
//   * third-person follow camera with terrain clearance
//   * generated placeholder player / platform / marker meshes and render loop
//
// This module is a pure generator (no filesystem access). The profile decides
// the layout bases, texture-mesh slots, collision slots, props, platforms,
// launchers and data banks. No meta-DSL is involved: the output is plain
// Bscript text made of ordinary instruction lines.

export const GAMEPLAY_PHYSICS_DEFAULTS = Object.freeze({
  walkSpeed: 24,
  jumpVelocity: 64,
  gravity: 8,
  radius: 18,
  bodyHeight: 80,
  wallOffset: 40,
  floorMinNy: 128,
  stepMax: 32,
  snapDown: 52,
  cameraDistance: 384,
  cameraHeight: 224,
  cameraAim: 60,
  cameraPitch: 235,
  cameraFov: 64,
  killYRaw: -1024,
});

export const GAMEPLAY_KEY_CODES = Object.freeze({
  forward: 87,
  back: 83,
  strafeLeft: 65,
  strafeRight: 68,
  orbitLeft: 37,
  orbitRight: 39,
  jump: 32,
  respawn: 82,
  telemetry: 80,
  use: 69,
});

export const GAMEPLAY_TELEMETRY_FIELDS = Object.freeze([
  'xRaw', 'yRaw', 'zRaw', 'camYaw', 'onGround', 'vyRaw', 'respawns', 'groundHRaw',
]);

export const ENTITY_TELEMETRY_KEY = 73;
export const GAMEPLAY_ENTITY_TELEMETRY_FIELDS = Object.freeze([
  'coins', 'redCoins', 'health', 'lives', 'invuln', 'stars', 'redStarCollected', 'redStarActive',
]);

export const GAMEPLAY_CONTROLS = Object.freeze([
  { keys: 'W', codes: [87], action: 'walk forward (camera-relative)', mode: 'held' },
  { keys: 'S', codes: [83], action: 'walk backward (camera-relative)', mode: 'held' },
  { keys: 'A', codes: [65], action: 'strafe left (camera-relative)', mode: 'held' },
  { keys: 'D', codes: [68], action: 'strafe right (camera-relative)', mode: 'held' },
  { keys: 'Left', codes: [37], action: 'orbit camera yaw +2 per frame', mode: 'held' },
  { keys: 'Right', codes: [39], action: 'orbit camera yaw -2 per frame (add 254)', mode: 'held' },
  { keys: 'Space', codes: [32], action: 'jump when grounded', mode: 'edge' },
  { keys: 'R', codes: [82], action: 'respawn at spawn record', mode: 'edge' },
  { keys: 'P', codes: [80], action: 'OUT16 debug telemetry (8 values)', mode: 'edge' },
  { keys: 'E', codes: [69], action: 'use nearby launcher/cannon trigger', mode: 'edge' },
  { keys: 'I', codes: [73], action: 'OUT16 entity interaction telemetry (8 values, Tier 2)', mode: 'edge' },
]);

export const PLAYER_MESH_DEFAULT = Object.freeze({
  slot: 17,
  widthRaw: 48,
  heightRaw: 80,
  zOffsetRaw: 8,
  color: Object.freeze([230, 48, 48]),
});

export const PLATFORM_METHOD = 'rises-while-player-stands-descends-when-empty';
export const LAUNCHER_METHOD = 'edge-key-warp-to-target-floor';

function assertU16(name, v) {
  if (!Number.isInteger(v) || v < 0 || v > 65535) {
    throw new RangeError(`${name} must be an integer in 0..65535 (got ${v})`);
  }
  return v;
}
function u16(v) {
  const x = Math.round(v);
  return ((x % 65536) + 65536) % 65536;
}
function byte(v) {
  if (!Number.isFinite(v)) throw new RangeError(`Expected numeric byte value (got ${v})`);
  return Math.round(v) & 255;
}
function align2(n) { return (n + 1) & ~1; }
function colorBytes(c, name) {
  if (!Array.isArray(c) || c.length !== 3) throw new TypeError(`${name} must be [r,g,b]`);
  return c.map((v) => byte(v));
}

export function encodeMeshData(vertices, triangles) {
  // vertices: [[x,y,z], ...] raw signed Q8.8; triangles: [[a,b,c,r,g,b], ...]
  const bytes = [];
  for (const v of vertices) {
    if (!Array.isArray(v) || v.length !== 3) throw new TypeError('mesh vertex must be [x,y,z]');
    for (const k of v) {
      const w = Math.round(k) & 0xffff;
      bytes.push(w & 255, (w >> 8) & 255);
    }
  }
  for (const tri of triangles) {
    if (!Array.isArray(tri) || tri.length !== 6) throw new TypeError('mesh triangle must be [a,b,c,r,g,b]');
    for (const idx of tri.slice(0, 3)) {
      const w = Math.round(idx) & 0xffff;
      bytes.push(w & 255, (w >> 8) & 255);
    }
    bytes.push(byte(tri[3]), byte(tri[4]), byte(tri[5]));
  }
  return bytes;
}

export function buildPlayerMesh(player = PLAYER_MESH_DEFAULT) {
  const p = { ...PLAYER_MESH_DEFAULT, ...player };
  const hw = Math.trunc(p.widthRaw / 2);
  const h = Math.round(p.heightRaw);
  const z = Math.round(p.zOffsetRaw);
  const col = colorBytes(p.color, 'player.color');
  const vertices = [
    [-hw, 0, z],
    [hw, 0, z],
    [hw, h, z],
    [-hw, h, z],
  ];
  const triangles = [
    [0, 1, 2, ...col],
    [0, 2, 3, ...col],
  ];
  return {
    slot: p.slot,
    kind: 'meshdef',
    vertices,
    triangles,
    bytes: encodeMeshData(vertices, triangles),
    meta: {
      kind: 'billboard-quad',
      widthRaw: hw * 2,
      heightRaw: h,
      color: col,
      verticesRaw: vertices,
      triangles: [[0, 1, 2], [0, 2, 3]],
    },
  };
}

export function buildPlatformMesh(slot, halfX, halfZ, colors = {}) {
  // Top-only 2x2 checkerboard plate, emitted double-sided (front winding plus
  // reversed) so it remains visible from below. Mesh local top is y = 0.
  const light = colorBytes(colors.light || [225, 225, 225], 'platform.colors.light');
  const dark = colorBytes(colors.dark || [72, 72, 72], 'platform.colors.dark');
  const hx = Math.round(halfX);
  const hz = Math.round(halfZ);
  const xs = [-hx, 0, hx];
  const zs = [-hz, 0, hz];
  const vertices = [];
  for (let iz = 0; iz < 3; iz++) {
    for (let ix = 0; ix < 3; ix++) vertices.push([xs[ix], 0, zs[iz]]);
  }
  const triangles = [];
  const idx = (ix, iz) => iz * 3 + ix;
  for (let iz = 0; iz < 2; iz++) {
    for (let ix = 0; ix < 2; ix++) {
      const a = idx(ix, iz), b = idx(ix + 1, iz), c = idx(ix + 1, iz + 1), d = idx(ix, iz + 1);
      const col = (ix + iz) % 2 === 0 ? light : dark;
      triangles.push([a, b, c, ...col], [a, c, d, ...col]);
      triangles.push([a, c, b, ...col], [a, d, c, ...col]);
    }
  }
  return {
    slot,
    kind: 'meshdef',
    vertices,
    triangles,
    bytes: encodeMeshData(vertices, triangles),
    vertexCount: vertices.length,
    triangleCount: triangles.length,
  };
}

export function buildMarkerMesh(slot, color = [250, 160, 24], widthRaw = 48, heightRaw = 80) {
  const hw = Math.trunc(widthRaw / 2);
  const col = colorBytes(color, 'marker.color');
  const vertices = [
    [-hw, 0, 8],
    [hw, 0, 8],
    [hw, heightRaw, 8],
    [-hw, heightRaw, 8],
  ];
  const triangles = [
    [0, 1, 2, ...col],
    [0, 2, 3, ...col],
  ];
  return {
    slot,
    kind: 'meshdef',
    vertices,
    triangles,
    bytes: encodeMeshData(vertices, triangles),
    vertexCount: 4,
    triangleCount: 2,
  };
}

function chooseCameraShifts(distance) {
  for (let pre = 0; pre <= 7; pre++) {
    const maxComponent = Math.floor(128 / (1 << pre));
    if (maxComponent * distance <= 30000) return { pre, post: 7 - pre };
  }
  return { pre: 7, post: 0 };
}

function normalizePlatform(p, i, defaultColors) {
  if (!p || typeof p !== 'object') throw new TypeError(`platforms[${i}] must be an object`);
  const x = Math.round(p.xRaw), z = Math.round(p.zRaw);
  const halfX = Math.round(p.halfX), halfZ = Math.round(p.halfZ);
  const yMin = Math.round(p.yMin), yMax = Math.round(p.yMax);
  const speed = Math.round(p.speed == null ? 4 : p.speed);
  if (!Number.isInteger(p.meshSlot)) throw new TypeError(`platforms[${i}].meshSlot must be an integer`);
  if (Math.abs(x) > 4095 || Math.abs(z) > 4095) throw new RangeError(`platforms[${i}] center outside collision range`);
  if (!(halfX > 0 && halfZ > 0)) throw new RangeError(`platforms[${i}] half extents must be > 0`);
  if (!(yMin < yMax)) throw new RangeError(`platforms[${i}] requires yMin < yMax`);
  if (!(speed > 0 && speed < 128)) throw new RangeError(`platforms[${i}].speed out of range`);
  return {
    id: i,
    meshSlot: p.meshSlot,
    xRaw: x, zRaw: z, halfX, halfZ, yMin, yMax, speed,
    yStart: p.yStart == null ? yMin : Math.round(p.yStart),
    attachToleranceRaw: Math.round(p.attachToleranceRaw == null ? 48 : p.attachToleranceRaw),
    colors: { light: p.colors?.light || defaultColors.light, dark: p.colors?.dark || defaultColors.dark },
  };
}

function normalizeLauncher(l, i) {
  if (!l || typeof l !== 'object') throw new TypeError(`launchers[${i}] must be an object`);
  const x = Math.round(l.xRaw), z = Math.round(l.zRaw), y = Math.round(l.yRaw);
  const radius = Math.round(l.radius == null ? 160 : l.radius);
  const target = [Math.round(l.targetX), Math.round(l.targetY), Math.round(l.targetZ)];
  if (!Number.isInteger(l.meshSlot)) throw new TypeError(`launchers[${i}].meshSlot must be an integer`);
  if (!(radius > 0 && radius <= 1024)) throw new RangeError(`launchers[${i}].radius out of range`);
  if (target.some((v) => !Number.isInteger(v))) throw new RangeError(`launchers[${i}] target must be integer raw coordinates`);
  return {
    id: i,
    meshSlot: l.meshSlot,
    xRaw: x, yRaw: y, zRaw: z, radius,
    verticalToleranceRaw: Math.round(l.verticalToleranceRaw == null ? 128 : l.verticalToleranceRaw),
    targetRaw: { x: target[0], y: target[1], z: target[2] },
    color: l.color || [250, 160, 24],
    drawTargetMarker: l.drawTargetMarker === true,
  };
}

export function buildGameplayMeshes(options = {}) {
  const usesPlayerModel = options.playerModel != null;
  const playerDef = usesPlayerModel ? null : buildPlayerMesh(options.player || {});
  const platforms = (options.platforms || []).map((p, i) => normalizePlatform(p, i, { light: [225, 225, 225], dark: [72, 72, 72] }));
  const launchers = (options.launchers || []).map((l, i) => normalizeLauncher(l, i));
  const extraMeshes = (options.extraMeshes || []).map((m, i) => ({ ...m, id: 'extra' + i }));
  const defs = [];
  if (playerDef) defs.push(playerDef);
  for (const p of platforms) defs.push(buildPlatformMesh(p.meshSlot, p.halfX, p.halfZ, p.colors));
  for (const l of launchers) defs.push(buildMarkerMesh(l.meshSlot, l.color));
  for (const m of extraMeshes) defs.push(m);
  const slots = new Set();
  for (const d of defs) {
    if (!Number.isInteger(d.slot) || d.slot < 0 || d.slot > 31) throw new RangeError(`mesh slot ${d.slot} out of range 0..31`);
    if (slots.has(d.slot)) throw new RangeError(`duplicate mesh slot ${d.slot}`);
    slots.add(d.slot);
  }
  const meshBase = options.meshBase;
  assertU16('meshBase', meshBase);
  let offset = 0;
  const layout = [];
  for (const d of defs) {
    const at = meshBase + offset;
    const bytes = d.bytes;
    layout.push({
      slot: d.slot,
      kind: d.kind,
      address: at,
      byteOffset: offset,
      bytes: bytes.length,
      vertexCount: d.vertexCount ?? d.vertices.length,
      triangleCount: d.triangleCount ?? d.triangles.length,
      data: bytes,
    });
    offset = align2(offset + bytes.length);
  }
  const totalBytes = offset;
  if (meshBase + totalBytes > 65536) throw new RangeError('mesh tables exceed 64 KB RAM');
  return {
    player: playerDef,
    playerSlot: playerDef ? playerDef.slot : null,
    platforms,
    launchers,
    layout,
    totalBytes,
    bySlot: Object.fromEntries(layout.map((e) => [e.slot, e])),
  };
}

export function buildGameplayProgram(options) {
  if (!options || typeof options !== 'object') throw new TypeError('buildGameplayProgram(options) requires an options object');
  const P = { ...GAMEPLAY_PHYSICS_DEFAULTS, ...(options.physics || {}) };
  for (const [k, v] of Object.entries(P)) {
    if (!Number.isFinite(v)) throw new RangeError(`physics.${k} must be finite (got ${v})`);
  }
  if (P.cameraDistance < 0) throw new RangeError('physics.cameraDistance must be >= 0');

  const payloadBase = assertU16('payloadBase', options.payloadBase);
  const payloadBytes = assertU16('payloadBytes', options.payloadBytes);
  const collisionBase = assertU16('collisionBase', options.collisionBase);
  const collisionBytes = assertU16('collisionBytes', options.collisionBytes);
  const spawnBase = assertU16('spawnBase', options.spawnBase);
  const spawnBytes = assertU16('spawnBytes', options.spawnBytes);
  const meshBase = assertU16('meshBase', options.meshBase);
  const spawn = options.spawn || { recordIndex: 0 };
  const spawnRecordIndex = spawn.recordIndex == null ? 0 : spawn.recordIndex;
  if (!Number.isInteger(spawnRecordIndex) || spawnRecordIndex < 0 || spawnRecordIndex > 6553) {
    throw new RangeError('spawn.recordIndex must be a non-negative integer');
  }
  const recAddr = spawnBase + 8 + spawnRecordIndex * 10;
  if (recAddr + 10 > spawnBase + spawnBytes) throw new RangeError('spawn.recordIndex falls outside spawnBytes');

  const skyColor = colorBytes(options.skyColor || [119, 158, 253], 'options.skyColor');
  const fogColor = colorBytes((options.fog && options.fog.color) || [160, 160, 160], 'options.fog.color');
  const fogStart = assertU16('options.fog.bssembler.startRawQ88',
    options.fog && options.fog.bssembler ? options.fog.bssembler.startRawQ88 : 2149);
  const fogEnd = assertU16('options.fog.bssembler.endRawQ88',
    options.fog && options.fog.bssembler ? options.fog.bssembler.endRawQ88 : 15000);

  const texMeshSlots = options.texMeshSlots || [];
  if (!Array.isArray(texMeshSlots)) throw new TypeError('options.texMeshSlots must be an array');
  const flatMeshSlots = options.flatMeshSlots || [];
  if (!Array.isArray(flatMeshSlots)) throw new TypeError('options.flatMeshSlots must be an array');
  const playerModel = options.playerModel == null ? null : options.playerModel;
  if (playerModel != null && (typeof playerModel !== 'object' || !Array.isArray(playerModel.slots) || !playerModel.slots.length)) {
    throw new TypeError('options.playerModel must be an object with a non-empty slots array');
  }
  const normalizedPlayerModel = playerModel == null ? null : {
    slots: playerModel.slots.map((entry, i) => {
      const obj = typeof entry === 'number' ? { slot: entry } : entry;
      if (!obj || typeof obj !== 'object') throw new TypeError(`playerModel.slots[${i}] must be a slot integer or object`);
      if (!Number.isInteger(obj.slot) || obj.slot < 0 || obj.slot > 31) {
        throw new RangeError(`playerModel.slots[${i}].slot must be an integer in 0..31`);
      }
      const yawOffset = obj.yawOffset == null ? 0 : obj.yawOffset;
      if (!Number.isInteger(yawOffset) || yawOffset < 0 || yawOffset > 255) {
        throw new RangeError(`playerModel.slots[${i}].yawOffset must be an integer in 0..255`);
      }
      return { slot: obj.slot, yawOffset };
    }),
  };
  if (normalizedPlayerModel) {
    const seen = new Set();
    for (const s of normalizedPlayerModel.slots) {
      if (seen.has(s.slot)) throw new RangeError(`duplicate playerModel slot ${s.slot}`);
      seen.add(s.slot);
    }
  }
  const entitySystem = options.entitySystem == null ? null : options.entitySystem;
  if (entitySystem != null) {
    if (typeof entitySystem !== 'object') throw new TypeError('options.entitySystem must be an object');
    if (!Number.isInteger(entitySystem.slot) || entitySystem.slot < 0 || entitySystem.slot > 31) {
      throw new RangeError('entitySystem.slot must be an integer in 0..31');
    }
    for (const key of ['dataBase', 'stateBase', 'stateBytes']) {
      if (!Number.isInteger(entitySystem[key]) || entitySystem[key] < 0 || entitySystem[key] > 65535) {
        throw new RangeError(`entitySystem.${key} must be an integer in 0..65535`);
      }
    }
    if (!Array.isArray(entitySystem.types) || entitySystem.types.length === 0) {
      throw new TypeError('entitySystem.types must be a non-empty array');
    }
    for (const t of entitySystem.types) {
      if (!t || typeof t !== 'object' || typeof t.behavior !== 'string' || typeof t.key !== 'string') {
        throw new TypeError('entitySystem.types entries require key and behavior');
      }
      if (t.drawMode !== 'billb' && t.drawMode !== 'mesh') {
        throw new RangeError(`entitySystem type ${t.key} drawMode must be "billb" or "mesh"`);
      }
      if (!Number.isInteger(t.count) || t.count < 0 || t.count > 255) {
        throw new RangeError(`entitySystem type ${t.key} count must be 0..255`);
      }
      if (!Number.isInteger(t.tableAddress) || !Number.isInteger(t.stateAddress)) {
        throw new RangeError(`entitySystem type ${t.key} requires tableAddress and stateAddress`);
      }
    }
  }
  const mapDrawSlots = options.mapDrawSlots || [];
  if (!Array.isArray(mapDrawSlots)) throw new TypeError('options.mapDrawSlots must be an array');
  const staticMeshDraws = options.staticMeshDraws || [];
  if (!Array.isArray(staticMeshDraws)) throw new TypeError('options.staticMeshDraws must be an array');
  const propDrawGroups = options.propDrawGroups || [];
  if (!Array.isArray(propDrawGroups)) throw new TypeError('options.propDrawGroups must be an array');
  const normalizedPropGroups = propDrawGroups.map((group, gi) => {
    if (!group || typeof group !== 'object') throw new TypeError(`propDrawGroups[${gi}] must be an object`);
    const kind = group.kind;
    if (kind !== 'mesh' && kind !== 'billb') {
      throw new RangeError(`propDrawGroups[${gi}].kind must be "mesh" or "billb" (got ${kind})`);
    }
    if (typeof group.name !== 'string' || !group.name) {
      throw new RangeError(`propDrawGroups[${gi}].name must be a non-empty string`);
    }
    const draws = group.draws || [];
    if (!Array.isArray(draws)) throw new TypeError(`propDrawGroups[${gi}].draws must be an array`);
    return {
      name: group.name,
      kind,
      draws: draws.map((draw, di) => {
        if (!draw || typeof draw !== 'object') throw new TypeError(`propDrawGroups[${gi}].draws[${di}] must be an object`);
        if (!Number.isInteger(draw.slot) || draw.slot < 0 || draw.slot > 31) {
          throw new RangeError(`propDrawGroups[${gi}].draws[${di}].slot must be an integer in 0..31 (got ${draw.slot})`);
        }
        for (const key of ['xRaw', 'yRaw', 'zRaw']) {
          if (!Number.isInteger(draw[key]) || draw[key] < -32768 || draw[key] > 32767) {
            throw new RangeError(`propDrawGroups[${gi}].draws[${di}].${key} must be a signed 16-bit integer (got ${draw[key]})`);
          }
        }
        const yaw = draw.yaw == null ? 0 : draw.yaw;
        const pitch = draw.pitch == null ? 0 : draw.pitch;
        const roll = draw.roll == null ? 0 : draw.roll;
        const scale = draw.scale == null ? 256 : draw.scale;
        if (!Number.isInteger(scale) || scale < 1 || scale > 65535) {
          throw new RangeError(`propDrawGroups[${gi}].draws[${di}].scale must be an integer in 1..65535 (got ${scale})`);
        }
        return {
          slot: draw.slot,
          xRaw: draw.xRaw,
          yRaw: draw.yRaw,
          zRaw: draw.zRaw,
          yaw: byte(yaw),
          pitch: byte(pitch),
          roll: byte(roll),
          scale,
        };
      }),
    };
  });
  const collisionSlots = options.collisionSlots || [];
  if (!Array.isArray(collisionSlots)) throw new TypeError('options.collisionSlots must be an array');
  const debugTelemetry = options.debugTelemetry !== false;
  const keyCodes = { ...GAMEPLAY_KEY_CODES, ...(options.keyCodes || {}) };

  const meshes = buildGameplayMeshes({
    meshBase,
    player: options.player || {},
    playerModel: normalizedPlayerModel,
    platforms: options.platforms || [],
    launchers: options.launchers || [],
    extraMeshes: options.extraMeshes || [],
  });
  const { platforms, launchers } = meshes;

  const WSPD = u16(P.walkSpeed);
  const JUMPV = u16(P.jumpVelocity);
  const NEGGRAV = u16(-P.gravity);
  const RADIUS = u16(P.radius);
  const WALLOFF = u16(P.wallOffset);
  const STEPMAX = u16(P.stepMax);
  const SNAPDOWN = u16(P.snapDown);
  const FLOORMIN = u16(P.floorMinNy);
  const CAMD = u16(P.cameraDistance);
  const CAMH = u16(P.cameraHeight);
  const CAMAIM = u16(P.cameraAim);
  const CAM_PITCH = byte(P.cameraPitch);
  const CAM_FOV = byte(P.cameraFov);
  const KILLYB = u16(P.killYRaw + 32768);
  const CAM_UP = 128;
  const CAM_MARGIN = 24;
  const FLOORBUF = 39;
  const camShifts = chooseCameraShifts(P.cameraDistance);
  const camPre = camShifts.pre;
  const camPost = camShifts.post;

  const lines = [];
  const out = (s) => lines.push(s);
  const lbl = (n) => lines.push(`loc:${n}`);
  const comment = (s) => out(`; ${s}`);

  const shiftCounts = new Set([7]);
  if (camPre > 0) shiftCounts.add(camPre);
  if (camPost > 0) shiftCounts.add(camPost);
  const shiftNames = new Map();
  for (const n of [...shiftCounts].sort((a, b) => a - b)) shiftNames.set(n, `KS${n}`);
  const corrForShift = (n) => ((65536 - (65536 >> n)) & 0xffff);
  const signedShift = (v, n) => {
    if (n === 0) return;
    out(`gth16(${v}, C32767, sgn)`);
    out(`bsr16(${v}, ${shiftNames.get(n)})`);
    out('clr16(cflag)');
    out('cpy(sgn, cflag)');
    out(`mlt16(cflag, CR${n}, cflag)`);
    out(`add16(${v}, cflag, ${v})`);
  };

  comment(options.title || 'SM64 shared gameplay runtime (generated; do not edit by hand)');
  comment('Controls: W/S forward/back, A/D strafe (camera-relative), Left/Right orbit camera,');
  comment('          Space jump (edge), R respawn (edge), P OUT16 telemetry (edge), E use launcher (edge).');
  comment('30 Hz fixed step: FPS16(30) + one SYN per frame. Yaw 0 looks +Z, +yaw turns toward +X.');
  out('ramh16(2048)');
  out('oclk(1)');
  out('fps16(30)');
  out('');

  comment('--- u16 player / spawn / camera state (biased Q8.8: biased = raw signed + 32768) ---');
  const u16State = [
    'px', 'py', 'pz', 'opy', 'opx', 'opz', 'vy', 'groundH',
    'spx', 'spy', 'spz',
    'camXb', 'camYb', 'camZb',
    'sinY', 'cosY', 'nsinY', 'ncosY',
    'dxstep', 'dzstep',
    'qx', 'qy', 'qz', 'floorB', 'floorNy',
    'rawX', 'rawY', 'rawZ', 'wx', 'wz', 'whits', 'wtf',
    'tmp', 'tmp2', 'cflag', 'candH',
    'qh', 'qtf', 'qnx', 'qny', 'qnz',
    'entPtr', 'entEnd', 'entSt', 'entTmp',
  ];
  for (const p of platforms) u16State.push(`plY${p.id}`);
  for (const name of u16State) out(`var ${name}:u16 = 0u16`);
  out('');

  comment('--- u16 constants ---');
  const u16Consts = [
    ['ZERO', 0], ['BIAS', 32768], ['FFFF', 65535], ['C32767', 32767],
    ['NEG127', 65409], ['K91', 91], ['WSPD', WSPD], ['JUMPV', JUMPV],
    ['NEGGRAV', NEGGRAV], ['RADIUS', RADIUS], ['WALLOFF', WALLOFF],
    ['STEPMAX', STEPMAX], ['SNAPDOWN', SNAPDOWN], ['FLOORMIN', FLOORMIN],
    ['CAMD', CAMD], ['CAMH', CAMH], ['CAMAIM', CAMAIM], ['KILLYB', KILLYB],
    ['FLOORBUF', FLOORBUF], ['FOGSTART', fogStart], ['FOGEND', fogEnd],
    ['K8', 8], ['SCALE256', 256],
  ];
  // CAMUP (128) reuses FLOORMIN; CAMARGIN (24) reuses WSPD to keep the
  // Bscript register/constant budget below the 256-byte compiler limit.
  const CAM_UP_CONST = 'FLOORMIN';
  const CAM_MARGIN_CONST = 'WSPD';
  for (const p of platforms) {
    const b = (v) => u16(v + 32768);
    u16Consts.push(
      [`PL${p.id}MIN`, b(p.yMin)],
      [`PL${p.id}MAX`, b(p.yMax)],
      [`PL${p.id}SPD`, p.speed],
      [`PL${p.id}CX`, b(p.xRaw)],
      [`PL${p.id}CZ`, b(p.zRaw)],
      [`PL${p.id}HX`, p.halfX],
      [`PL${p.id}HZ`, p.halfZ],
    );
  }
  for (const l of launchers) {
    const b = (v) => u16(v + 32768);
    u16Consts.push(
      [`LA${l.id}CX`, b(l.xRaw)],
      [`LA${l.id}CY`, b(l.yRaw)],
      [`LA${l.id}CZ`, b(l.zRaw)],
      [`LA${l.id}VR`, l.radius],
      [`LA${l.id}VY`, l.verticalToleranceRaw],
      [`LA${l.id}TX`, b(l.targetRaw.x)],
      [`LA${l.id}TY`, b(l.targetRaw.y)],
      [`LA${l.id}TZ`, b(l.targetRaw.z)],
    );
  }
  for (const [name, value] of u16Consts) out(`var ${name}:u16 = ${u16(value)}u16`);
  for (const n of [...shiftCounts].sort((a, b) => a - b)) {
    out(`var ${shiftNames.get(n)}:u16 = ${n}u16`);
    out(`var CR${n}:u16 = ${corrForShift(n)}u16`);
  }
  out('');

  comment('--- u8 input / state / scratch ---');
  const u8Vars = [
    'kf', 'kb', 'ka', 'kd', 'kleft', 'kright', 'ksp', 'krst', 'kp', 'kuse',
    'oldsp', 'oldrst', 'oldp', 'olduse',
    'camYaw', 'spawnYaw', 'faceYaw', 'onGround', 'respawns', 'floorHit',
    'flag', 'sgn', 'tmp8', 'bslot',
  ];
  if (entitySystem) {
    u8Vars.push(
      'health', 'lives', 'invuln', 'coinCnt', 'redCnt', 'redStarOn', 'redStarGot',
      'starGot', 'kent', 'oldent',
    );
  }
  for (const name of u8Vars) out(`var ${name} = 0`);
  out('');

  comment('--- load course data banks into play RAM bases ---');
  const loadBanks = options.loadBanks || [
    { bank: 1, address: payloadBase, bytes: payloadBytes },
    { bank: 2, address: collisionBase, bytes: collisionBytes },
    { bank: 3, address: spawnBase, bytes: spawnBytes },
  ];
  for (const b of loadBanks) {
    out(`romb(${b.bank})`);
    out(`rawY = ${u16(b.address)}u16`);
    out(`rawZ = ${u16(b.bytes)}u16`);
    out('ipt16(ZERO, rawY, rawZ)');
  }
  out('');

  comment('--- textured mesh slot definitions ---');
  for (const slot of texMeshSlots) {
    const s = slot.slot;
    if (!Number.isInteger(s) || s < 0 || s > 31) throw new RangeError(`texMeshSlot out of range: ${s}`);
    const tex = slot.texture || {};
    const bank = byte(tex.bank == null ? 0 : tex.bank);
    const a = slot.addresses || {};
    const ramBase = slot.ramBase == null ? payloadBase : assertU16('texmesh ramBase', slot.ramBase);
    const vAddr = ramBase + (a.vertexOffset || 0);
    const tAddr = ramBase + (a.triangleOffset || 0);
    const uvAddr = ramBase + (a.uvOffset || 0);
    const texAddr = tex.offset == null ? 0 : tex.offset;
    assertU16('texmesh vertex address', vAddr);
    assertU16('texmesh triangle address', tAddr);
    assertU16('texmesh uv address', uvAddr);
    assertU16('texmesh texture offset', texAddr);
    out(`rawX = ${vAddr}u16`);
    out(`rawY = ${u16(slot.vertexCount || 0)}u16`);
    out(`rawZ = ${tAddr}u16`);
    out(`wx = ${u16(slot.triangleCount || 0)}u16`);
    out(`wz = ${uvAddr}u16`);
    out(`tmp = ${u16(texAddr)}u16`);
    out(`bslot = ${s}`);
    out(`texmeshdef(bslot, rawX, rawY, rawZ, wx, wz, ${bank}, tmp)`);
  }
  out('');

  if (flatMeshSlots.length) {
    comment('--- untextured mesh slot definitions (bank/RAM geometry) ---');
    for (const slot of flatMeshSlots) {
      const s = slot.slot;
      if (!Number.isInteger(s) || s < 0 || s > 31) throw new RangeError(`flatMeshSlot out of range: ${s}`);
      const a = slot.addresses || {};
      const ramBase = slot.ramBase == null ? payloadBase : assertU16('flatmesh ramBase', slot.ramBase);
      const vAddr = ramBase + (a.vertexOffset || 0);
      const tAddr = ramBase + (a.triangleOffset || 0);
      assertU16('flatmesh vertex address', vAddr);
      assertU16('flatmesh triangle address', tAddr);
      out(`rawX = ${vAddr}u16`);
      out(`rawY = ${u16(slot.vertexCount || 0)}u16`);
      out(`rawZ = ${tAddr}u16`);
      out(`wx = ${u16(slot.triangleCount || 0)}u16`);
      out(`bslot = ${s}`);
      out('meshdef(bslot, rawX, rawY, rawZ, wx)');
    }
    out('');
  }

  comment('--- collision dataset COLDEFs ---');
  for (const entry of collisionSlots) {
    const slot = entry.slot;
    if (!Number.isInteger(slot) || slot < 0 || slot > 7) throw new RangeError(`collision slot must be 0..7 (got ${slot})`);
    const ds = entry.dataset || entry;
    const vAddr = collisionBase + (ds.vertexOffset || 0);
    const tAddr = collisionBase + (ds.triangleOffset || 0);
    assertU16('coldef vertex address', vAddr);
    assertU16('coldef triangle address', tAddr);
    out(`rawX = ${vAddr}u16`);
    out(`rawY = ${u16(ds.vertexCount || 0)}u16`);
    out(`rawZ = ${tAddr}u16`);
    out(`wx = ${u16(ds.triangleCount || 0)}u16`);
    out(`bslot = ${slot}`);
    out('coldef(bslot, rawX, rawY, rawZ, wx)');
  }
  out('');

  comment('--- generated placeholder mesh tables (blob embedded after EXT) ---');
  for (const entry of meshes.layout) {
    out(`rawX = ${entry.address}u16`);
    out(`rawY = ${entry.vertexCount}u16`);
    out(`rawZ = ${entry.address + entry.vertexCount * 6}u16`);
    out(`wx = ${entry.triangleCount}u16`);
    out(`bslot = ${entry.slot}`);
    out('meshdef(bslot, rawX, rawY, rawZ, wx)');
  }
  out('');

  comment('--- read player spawn from BSPN record ---');
  comment(`record ${spawnRecordIndex} at spawnBase+8+${spawnRecordIndex}*10 = ${recAddr}`);
  out(`rawX = ${recAddr + 1}u16`);
  out('ret16(rawX, spawnYaw)');
  const readSpawnCoord = (offset, dest) => {
    out(`rawX = ${recAddr + offset}u16`);
    out('clr16(tmp)');
    out('clr16(tmp2)');
    out('ret16(rawX, tmp)');
    out('inc16(rawX)');
    out('ret16(rawX, tmp2)');
    out('bsl16(tmp2, K8)');
    out('add16(tmp, tmp2, tmp)');
    out(`add16(tmp, BIAS, ${dest})`);
  };
  readSpawnCoord(4, 'spx');
  readSpawnCoord(6, 'spy');
  readSpawnCoord(8, 'spz');
  out('');
  // initial platform heights (biased) before first reset/use
  for (const p of platforms) {
    const start = p.yStart == null ? p.yMin : p.yStart;
    out(`plY${p.id} = ${u16(start + 32768)}u16`);
  }
  if (platforms.length) out('');
  comment('--- initialize player at spawn ---');
  out('psh(3)');
  out('jmp(to:reset_player)');
  out('');

  lbl('frame');
  comment('--- keyboard input (Windows virtual-key codes / BTN) ---');
  out(`btn(${keyCodes.forward}, kf)`);
  out(`btn(${keyCodes.back}, kb)`);
  out(`btn(${keyCodes.strafeLeft}, ka)`);
  out(`btn(${keyCodes.strafeRight}, kd)`);
  out(`btn(${keyCodes.orbitLeft}, kleft)`);
  out(`btn(${keyCodes.orbitRight}, kright)`);
  out(`btn(${keyCodes.jump}, ksp)`);
  out(`btn(${keyCodes.respawn}, krst)`);
  out(`btn(${keyCodes.use}, kuse)`);
  if (debugTelemetry) out(`btn(${keyCodes.telemetry}, kp)`);
  if (entitySystem) out('btn(73, kent)');
  out('');

  comment('--- R edge: respawn + respawn counter ---');
  out('eql(krst, 0, to:no_r_press)');
  out('eql(oldrst, 0, to:do_r_press)');
  out('jmp(to:no_r_press)');
  lbl('do_r_press');
  out('inc(respawns)');
  out('psh(3)');
  out('jmp(to:reset_player)');
  lbl('no_r_press');
  out('cpy(krst, oldrst)');
  out('');

  comment('--- E edge: optional launcher/cannon trigger ---');
  if (launchers.length) {
    out('eql(kuse, 0, to:no_use_edge)');
    out('eql(olduse, 0, to:do_use_edge)');
    out('jmp(to:no_use_edge)');
    lbl('do_use_edge');
    for (const l of launchers) {
      const tag = `la${l.id}`;
      const skip = (suffix) => `eql(flag, 1, to:${tag}_${suffix})`;
      const absCheck = (value, center, radius, name) => {
        out(`gth16(${value}, ${center}, flag)`);
        out(`eql(flag, 1, to:${tag}_${name}_hi)`);
        out(`sub16(${center}, ${value}, tmp)`);
        out(`jmp(to:${tag}_${name}_done)`);
        lbl(`${tag}_${name}_hi`);
        out(`sub16(${value}, ${center}, tmp)`);
        lbl(`${tag}_${name}_done`);
        out(`gth16(tmp, ${radius}, flag)`); out(skip('next'));
      };
      absCheck('px', `LA${l.id}CX`, `LA${l.id}VR`, 'x');
      absCheck('pz', `LA${l.id}CZ`, `LA${l.id}VR`, 'z');
      absCheck('py', `LA${l.id}CY`, `LA${l.id}VY`, 'y');
      out(`cpy16(LA${l.id}TX, px)`);
      out(`cpy16(LA${l.id}TY, py)`);
      out(`cpy16(LA${l.id}TZ, pz)`);
      out('clr16(vy)');
      out('onGround = 1');
      out(`cpy16(LA${l.id}TY, groundH)`);
      out('jmp(to:use_done)');
      lbl(`${tag}_next`);
    }
    lbl('use_done');
    lbl('no_use_edge');
    out('cpy(kuse, olduse)');
  } else {
    out('cpy(kuse, olduse)');
  }
  out('');

  // Left orbits the camera boom left around the player (+yaw pans the view
  // right); Right orbits the boom right (-yaw pans the view left).
  comment('--- camera orbit (held): Left +2 yaw, Right -2 yaw (add 254) ---');
  out('eql(kleft, 0, to:no_orbit_l)');
  out('add(camYaw, 2, camYaw)');
  lbl('no_orbit_l');
  out('eql(kright, 0, to:no_orbit_r)');
  out('add(camYaw, 254, camYaw)');
  lbl('no_orbit_r');
  out('');

  comment('--- camera yaw basis: forward=(sin,cos) signed Q7 (SIN/COS - 127) ---');
  out('sin(camYaw, tmp8)');
  out('clr16(sinY)');
  out('cpy(tmp8, sinY)');
  out('add16(sinY, NEG127, sinY)');
  out('cos(camYaw, tmp8)');
  out('clr16(cosY)');
  out('cpy(tmp8, cosY)');
  out('add16(cosY, NEG127, cosY)');
  out('mlt16(sinY, FFFF, nsinY)');
  out('mlt16(cosY, FFFF, ncosY)');
  out('');

  comment('--- horizontal input accumulation (camera-relative) ---');
  out('clr16(dxstep)');
  out('clr16(dzstep)');
  out('eql(kf, 0, to:no_key_w)');
  out('add16(dxstep, sinY, dxstep)');
  out('add16(dzstep, cosY, dzstep)');
  lbl('no_key_w');
  out('eql(kb, 0, to:no_key_s)');
  out('add16(dxstep, nsinY, dxstep)');
  out('add16(dzstep, ncosY, dzstep)');
  lbl('no_key_s');
  out('eql(kd, 0, to:no_key_d)');
  out('add16(dxstep, cosY, dxstep)');
  out('add16(dzstep, nsinY, dzstep)');
  lbl('no_key_d');
  out('eql(ka, 0, to:no_key_a)');
  out('add16(dxstep, ncosY, dxstep)');
  out('add16(dzstep, sinY, dzstep)');
  lbl('no_key_a');
  out('');
  comment('--- normalize diagonal by 91/128, then scale by walkSpeed/128 ---');
  out('or(kf, kb, tmp8)');
  out('or(ka, kd, sgn)');
  out('and(tmp8, sgn, tmp8)');
  out('eql(tmp8, 0, to:no_diag)');
  out('mlt16(dxstep, K91, dxstep)');
  signedShift('dxstep', 7);
  out('mlt16(dzstep, K91, dzstep)');
  signedShift('dzstep', 7);
  lbl('no_diag');
  out('mlt16(dxstep, WSPD, dxstep)');
  signedShift('dxstep', 7);
  out('mlt16(dzstep, WSPD, dzstep)');
  signedShift('dzstep', 7);
  out('');

  comment('--- player facing follows camera-relative movement (keep last yaw when idle) ---');
  out('or(kf, kb, tmp8)');
  out('or(ka, kd, sgn)');
  out('or(tmp8, sgn, tmp8)');
  out('eql(tmp8, 0, to:no_face_update)');
  out('cpy(camYaw, faceYaw)');
  lbl('no_face_update');
  out('');

  comment('--- save old horizontal position and apply movement ---');
  out('cpy16(px, opx)');
  out('cpy16(pz, opz)');
  out('add16(px, dxstep, px)');
  out('add16(pz, dzstep, pz)');
  out('');

  comment('--- wall collision through configured collision slots, chained ---');
  out('add16(py, BIAS, rawY)');
  for (const entry of collisionSlots) {
    out('add16(px, BIAS, rawX)');
    out('add16(pz, BIAS, rawZ)');
    out(`bslot = ${entry.slot}`);
    out('colwall(bslot, rawX, rawY, rawZ, WALLOFF, RADIUS, wx, wz, whits, wtf)');
    out('add16(wx, BIAS, px)');
    out('add16(wz, BIAS, pz)');
  }
  out('');

  comment('--- shared lift platforms: rise while occupied, settle when empty ---');
  for (const p of platforms) {
    const tag = `pl${p.id}`;
    const absCheck = (value, center, half, name, failLabel) => {
      out(`gth16(${value}, ${center}, flag)`);
      out(`eql(flag, 1, to:${tag}_${name}_hi)`);
      out(`sub16(${center}, ${value}, tmp)`);
      out(`jmp(to:${tag}_${name}_done)`);
      lbl(`${tag}_${name}_hi`);
      out(`sub16(${value}, ${center}, tmp)`);
      lbl(`${tag}_${name}_done`);
      out(`gth16(tmp, ${half}, flag)`); out(`eql(flag, 1, to:${failLabel})`);
    };
    absCheck('px', `PL${p.id}CX`, `PL${p.id}HX`, 'x', `${tag}_no_attach`);
    absCheck('pz', `PL${p.id}CZ`, `PL${p.id}HZ`, 'z', `${tag}_no_attach`);
    out('eql(onGround, 0, to:' + tag + '_no_attach)');
    out(`gth16(py, plY${p.id}, flag)`);
    out(`eql(flag, 1, to:${tag}_abs_pydown)`);
    out(`sub16(plY${p.id}, py, tmp)`);
    out(`jmp(to:${tag}_abs_done)`);
    lbl(`${tag}_abs_pydown`);
    out(`sub16(py, plY${p.id}, tmp)`);
    lbl(`${tag}_abs_done`);
    // SNAPDOWN (52) is used as the attach vertical tolerance.
    out('gth16(tmp, SNAPDOWN, flag)');
    out(`eql(flag, 1, to:${tag}_no_attach)`);
    // attached: rise until max
    out(`lth16(plY${p.id}, PL${p.id}MAX, flag)`);
    out(`eql(flag, 0, to:${tag}_done)`);
    out(`add16(plY${p.id}, PL${p.id}SPD, plY${p.id})`);
    out(`gth16(plY${p.id}, PL${p.id}MAX, flag)`);
    out(`eql(flag, 0, to:${tag}_done)`);
    out(`cpy16(PL${p.id}MAX, plY${p.id})`);
    out(`jmp(to:${tag}_done)`);
    lbl(`${tag}_no_attach`);
    out(`gth16(plY${p.id}, PL${p.id}MIN, flag)`);
    out(`eql(flag, 0, to:${tag}_done)`);
    out(`sub16(plY${p.id}, PL${p.id}SPD, plY${p.id})`);
    out(`lth16(plY${p.id}, PL${p.id}MIN, flag)`);
    out(`eql(flag, 0, to:${tag}_done)`);
    out(`cpy16(PL${p.id}MIN, plY${p.id})`);
    lbl(`${tag}_done`);
  }
  if (platforms.length) out('');

  comment('--- jump edge (Space newly pressed while grounded); always update oldsp ---');
  out('eql(ksp, 0, to:no_jump_edge)');
  out('eql(oldsp, 0, to:do_jump_edge)');
  out('jmp(to:no_jump_edge)');
  lbl('do_jump_edge');
  out('eql(onGround, 0, to:no_jump_edge)');
  out('cpy16(JUMPV, vy)');
  out('onGround = 0');
  lbl('no_jump_edge');
  out('cpy(ksp, oldsp)');
  out('');

  comment('--- ground / airborne physics ---');
  out('eql(onGround, 0, to:airborne_branch)');
  out('cpy16(px, qx)');
  out('cpy16(py, qy)');
  out('cpy16(pz, qz)');
  out('psh(3)');
  out('jmp(to:probe_floor_all)');
  out('eql(floorHit, 0, to:g_no_floor)');
  out('lth16(floorNy, FLOORMIN, flag)');
  out('eql(flag, 1, to:g_bad_floor)');
  out('gth16(floorB, py, flag)');
  out('eql(flag, 0, to:g_floor_le_py)');
  out('sub16(floorB, py, tmp)');
  out('gth16(tmp, STEPMAX, flag)');
  out('eql(flag, 1, to:g_revert_horiz)');
  out('cpy16(floorB, py)');
  out('cpy16(floorB, groundH)');
  out('jmp(to:after_physics)');
  lbl('g_floor_le_py');
  out('sub16(py, floorB, tmp)');
  out('gth16(tmp, SNAPDOWN, flag)');
  out('eql(flag, 1, to:g_walk_off)');
  out('cpy16(floorB, py)');
  out('cpy16(floorB, groundH)');
  out('jmp(to:after_physics)');
  lbl('g_walk_off');
  out('clr16(vy)');
  out('onGround = 0');
  out('jmp(to:after_physics)');
  lbl('g_revert_horiz');
  out('cpy16(opx, px)');
  out('cpy16(opz, pz)');
  out('jmp(to:after_physics)');
  lbl('g_bad_floor');
  out('cpy16(opx, px)');
  out('cpy16(opz, pz)');
  out('jmp(to:after_physics)');
  lbl('g_no_floor');
  out('clr16(vy)');
  out('onGround = 0');
  out('jmp(to:after_physics)');
  out('');

  lbl('airborne_branch');
  // Keep the pre-step height so landing probes can catch floors crossed
  // during fast descents (COLFLOOR's 78 SM64-unit floor buffer is smaller than
  // a single terminal fall step).
  out('cpy16(py, opy)');
  out('add16(vy, NEGGRAV, vy)');
  out('add16(py, vy, py)');
  out('lth16(py, KILLYB, flag)');
  out('eql(flag, 1, to:fall_out_respawn)');
  out('eql16(vy, ZERO, flag)');
  out('eql(flag, 1, to:air_probe_floor)');
  out('gth16(vy, C32767, flag)');
  out('eql(flag, 1, to:air_probe_floor)');
  out('jmp(to:after_physics)');
  lbl('air_probe_floor');
  out('cpy16(px, qx)');
  out('cpy16(opy, qy)');
  out('cpy16(pz, qz)');
  out('psh(3)');
  out('jmp(to:probe_floor_all)');
  out('eql(floorHit, 0, to:after_physics)');
  out('gth16(py, floorB, flag)');
  out('eql(flag, 1, to:after_physics)');
  out('cpy16(floorB, py)');
  out('clr16(vy)');
  out('onGround = 1');
  out('cpy16(floorB, groundH)');
  out('jmp(to:after_physics)');
  lbl('fall_out_respawn');
  out('inc(respawns)');
  out('psh(3)');
  out('jmp(to:reset_player)');
  out('jmp(to:after_physics)');
  out('');

  lbl('after_physics');
  if (debugTelemetry) {
    comment('--- P edge telemetry: exactly 8 OUT16 values ---');
    comment('order: px, py, pz raw bits, camYaw, onGround, vy raw bits, respawns, groundH raw bits');
    out('eql(kp, 0, to:no_p_log)');
    out('eql(oldp, 0, to:do_p_log)');
    out('jmp(to:no_p_log)');
    lbl('do_p_log');
    out('add16(px, BIAS, tmp)'); out('out16(tmp)');
    out('add16(py, BIAS, tmp)'); out('out16(tmp)');
    out('add16(pz, BIAS, tmp)'); out('out16(tmp)');
    out('clr16(tmp)'); out('cpy(camYaw, tmp)'); out('out16(tmp)');
    out('clr16(tmp)'); out('cpy(onGround, tmp)'); out('out16(tmp)');
    out('out16(vy)');
    out('clr16(tmp)'); out('cpy(respawns, tmp)'); out('out16(tmp)');
    out('add16(groundH, BIAS, tmp)'); out('out16(tmp)');
    lbl('no_p_log');
    out('cpy(kp, oldp)');
    out('');
  }
  if (entitySystem) {
    comment('--- I edge entity telemetry: exactly 8 OUT16 values ---');
    comment('order: coins, redCoins, health, lives, invuln, stars, redStarCollected, redStarActive');
    out('eql(kent, 0, to:no_ent_log)');
    out('eql(oldent, 0, to:do_ent_log)');
    out('jmp(to:no_ent_log)');
    lbl('do_ent_log');
    const entTelemetry = ['coinCnt', 'redCnt', 'health', 'lives', 'invuln', 'starGot', 'redStarGot', 'redStarOn'];
    for (const v of entTelemetry) {
      out('clr16(tmp)');
      out(`cpy(${v}, tmp)`);
      out('out16(tmp)');
    }
    lbl('no_ent_log');
    out('cpy(kent, oldent)');
    out('');
  }

  comment('--- third-person camera follow + terrain clearance ---');
  out('add16(py, CAMAIM, camYb)');
  out('add16(camYb, CAMH, camYb)');
  out('cpy16(nsinY, tmp)');
  signedShift('tmp', camPre);
  out('mlt16(tmp, CAMD, tmp)');
  signedShift('tmp', camPost);
  out('add16(px, tmp, camXb)');
  out('cpy16(ncosY, tmp)');
  signedShift('tmp', camPre);
  out('mlt16(tmp, CAMD, tmp)');
  signedShift('tmp', camPost);
  out('add16(pz, tmp, camZb)');
  out('');
  out('cpy16(camXb, qx)');
  out('add16(camYb, FLOORMIN, qy)');
  out('cpy16(camZb, qz)');
  out('psh(3)');
  out('jmp(to:probe_floor_all)');
  out('eql(floorHit, 0, to:cam_floor_done)');
  out('add16(floorB, WSPD, tmp)');
  out('lth16(camYb, tmp, flag)');
  out('eql(flag, 0, to:cam_floor_done)');
  out('cpy16(tmp, camYb)');
  lbl('cam_floor_done');
  out('');

  if (entitySystem) {
    comment('--- entity invulnerability timer ---');
    out('eql(invuln, 0, to:no_invuln_dec)');
    out('dec(invuln)');
    lbl('no_invuln_dec');
    out('');
  }

  comment('--- render frame ---');
  // Reuse scratch u8 vars for env colors / camera angles so distinct numeric
  // literals do not exhaust the compiler registry/constant pool.
  out(`sgn = ${skyColor[0]}`);
  out(`flag = ${skyColor[1]}`);
  out(`tmp8 = ${skyColor[2]}`);
  out('rgb(sgn, flag, tmp8)');
  out('add16(camXb, BIAS, rawX)');
  out('add16(camYb, BIAS, rawY)');
  out('add16(camZb, BIAS, rawZ)');
  out(`sgn = ${CAM_PITCH}`);
  out(`flag = ${CAM_FOV}`);
  out('scene(rawX, rawY, rawZ, camYaw, sgn, flag)');
  out(`sgn = ${fogColor[0]}`);
  out(`flag = ${fogColor[1]}`);
  out(`tmp8 = ${fogColor[2]}`);
  out('fog(sgn, flag, tmp8, FOGSTART, FOGEND)');
  if (mapDrawSlots.length) {
    const contiguous = mapDrawSlots.every((s, i) => s === mapDrawSlots[0] + i);
    if (contiguous) {
      out(`bslot = ${mapDrawSlots[0]}`);
      out(`tmp8 = ${mapDrawSlots[0] + mapDrawSlots.length}`);
      lbl('draw_map_loop');
      out('mesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)');
      out('inc(bslot)');
      out('lth(bslot, tmp8, to:draw_map_loop)');
    } else {
      for (const s of mapDrawSlots) {
        out(`bslot = ${s}`);
        out('mesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)');
      }
    }
  }
  for (const d of staticMeshDraws) {
    out(`rawX = ${u16(d.xRaw)}u16`);
    out(`rawY = ${u16(d.yRaw)}u16`);
    out(`rawZ = ${u16(d.zRaw)}u16`);
    out(`bslot = ${d.slot}`);
    out(`sgn = ${byte(d.yaw || 0)}`);
    out(`flag = ${byte(d.pitch || 0)}`);
    out(`tmp8 = ${byte(d.roll || 0)}`);
    if (d.scale == null || d.scale === 256) out('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)');
    else out(`wx = ${u16(d.scale)}u16`), out('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, wx)');
  }
  for (const group of normalizedPropGroups) {
    comment(`--- prop group: ${group.name} (${group.kind}, ${group.draws.length} draws) ---`);
    for (const d of group.draws) {
      out(`rawX = ${u16(d.xRaw)}u16`);
      out(`rawY = ${u16(d.yRaw)}u16`);
      out(`rawZ = ${u16(d.zRaw)}u16`);
      out(`bslot = ${d.slot}`);
      if (group.kind === 'mesh') {
        out(`sgn = ${d.yaw}`);
        out(`flag = ${d.pitch}`);
        out(`tmp8 = ${d.roll}`);
        if (d.scale === 256) {
          out('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)');
        } else {
          out(`wx = ${u16(d.scale)}u16`);
          out('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, wx)');
        }
      } else if (d.scale === 256) {
        out('billb(bslot, rawX, rawY, rawZ, SCALE256)');
      } else {
        out(`wx = ${u16(d.scale)}u16`);
        out('billb(bslot, rawX, rawY, rawZ, wx)');
      }
    }
    out('');
  }
  for (const p of platforms) {
    out(`add16(PL${p.id}CX, BIAS, rawX)`);
    out(`add16(PL${p.id}CZ, BIAS, rawZ)`);
    out(`add16(plY${p.id}, BIAS, rawY)`);
    out(`bslot = ${p.meshSlot}`);
    out('mesh(bslot, rawX, rawY, rawZ, 0, 0, 0, SCALE256)');
  }
  for (const l of launchers) {
    out(`bslot = ${l.meshSlot}`);
    out(`add16(LA${l.id}CX, BIAS, rawX)`);
    out(`add16(LA${l.id}CY, BIAS, rawY)`);
    out(`add16(LA${l.id}CZ, BIAS, rawZ)`);
    out('billb(bslot, rawX, rawY, rawZ, SCALE256)');
    if (l.drawTargetMarker) {
      out(`add16(LA${l.id}TX, BIAS, rawX)`);
      out(`add16(LA${l.id}TY, BIAS, rawY)`);
      out(`add16(LA${l.id}TZ, BIAS, rawZ)`);
      out('billb(bslot, rawX, rawY, rawZ, SCALE256)');
    }
  }
  if (entitySystem) {
    const es = entitySystem;
    comment('--- Tier 2 entity interaction + render loop ---');
    const emitTypeDraw = (tag, t) => {
      out(`bslot = ${es.slot}`);
      if (t.drawMode === 'billb') {
        out('billb(bslot, rawX, rawY, rawZ, SCALE256)');
      } else {
        out('and(tmp8, 1, flag)');
        out('eql(flag, 0, to:' + tag + '_full_scale)');
        out('wx = 102u16');
        out(`jmp(to:${tag}_mesh_draw)`);
        lbl(`${tag}_full_scale`);
        out('wx = 256u16');
        lbl(`${tag}_mesh_draw`);
        out('sgn = 0');
        out('flag = 0');
        out('tmp8 = 0');
        out('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, wx)');
      }
    };
    const emitBind = (t) => {
      const g = t.geometry || {};
      out(`rawX = ${u16(es.dataBase + (g.vertexOffset || 0))}u16`);
      out(`rawY = ${u16(g.vertexCount || 0)}u16`);
      out(`rawZ = ${u16(es.dataBase + (g.triangleOffset || 0))}u16`);
      out(`wx = ${u16(g.triangleCount || 0)}u16`);
      out(`wz = ${u16(es.dataBase + (g.uvOffset || 0))}u16`);
      out(`tmp = ${u16(t.texture.offset || 0)}u16`);
      out(`bslot = ${es.slot}`);
      out(`texmeshdef(bslot, rawX, rawY, rawZ, wx, wz, ${t.texture.bank}, tmp)`);
    };
    for (const t of es.types) {
      const tag = `ent_${t.key}`;
      comment(`--- entity type: ${t.key} (${t.behavior}, ${t.count} records) ---`);
      emitBind(t);
      if (!t.count) continue;
      out(`entPtr = ${u16(t.tableAddress)}u16`);
      out(`entEnd = ${u16(t.tableAddress + t.count * 8)}u16`);
      out(`entSt = ${u16(t.stateAddress)}u16`);
      lbl(`${tag}_loop`);
      out('rawX = entSt');
      out('ret16(rawX, flag)');
      out(`eql(flag, 0, to:${tag}_active)`);
      out(`jmp(to:${tag}_next)`);
      lbl(`${tag}_active`);
      out('psh(3)');
      out('jmp(to:read_entity_record)');
      out(`wx = ${u16(t.pickRadiusRaw)}u16`);
      out(`wz = ${u16(t.pickHeightRaw)}u16`);
      out('psh(3)');
      out('jmp(to:check_entity_overlap)');
      const b = t.behavior;
      if (b === 'yellowCoin') {
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('rawX = entSt');
        out('put16(1, rawX)');
        out('inc(coinCnt)');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_draw`);
        emitTypeDraw(tag, t);
      } else if (b === 'redCoin') {
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('rawX = entSt');
        out('put16(1, rawX)');
        out('inc(redCnt)');
        out(`eql(redCnt, 8, to:${tag}_star_on)`);
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_star_on`);
        out('redStarOn = 1');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_draw`);
        emitTypeDraw(tag, t);
      } else if (b === 'bobomb' || b === 'goomba') {
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('gth16(vy, C32767, flag)');
        out(`eql(flag, 0, to:${tag}_side)`);
        out('gth16(py, qy, flag)');
        out(`eql(flag, 0, to:${tag}_side)`);
        out('rawX = entSt');
        out('put16(1, rawX)');
        out('inc(coinCnt)');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_side`);
        out(`eql(invuln, 0, to:${tag}_hurt)`);
        out(`jmp(to:${tag}_draw)`);
        lbl(`${tag}_hurt`);
        out(`eql(health, 0, to:${tag}_hurt_done)`);
        out('dec(health)');
        lbl(`${tag}_hurt_done`);
        out('invuln = 30');
        lbl(`${tag}_draw`);
        emitTypeDraw(tag, t);
      } else if (b === 'box') {
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('gth16(vy, C32767, flag)');
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('gth16(py, qy, flag)');
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('rawX = entSt');
        out('put16(1, rawX)');
        out('and(tmp8, 1, flag)');
        out(`eql(flag, 0, to:${tag}_param)`);
        out('add(coinCnt, 3, coinCnt)');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_param`);
        out(`eql(sgn, 1, to:${tag}_three)`);
        out(`eql(sgn, 2, to:${tag}_five)`);
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_three`);
        out('add(coinCnt, 3, coinCnt)');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_five`);
        out('add(coinCnt, 5, coinCnt)');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_draw`);
        emitTypeDraw(tag, t);
      } else if (b === 'oneUp') {
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('rawX = entSt');
        out('put16(1, rawX)');
        out('inc(lives)');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_draw`);
        emitTypeDraw(tag, t);
      } else if (b === 'heart') {
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('rawX = entSt');
        out('put16(1, rawX)');
        out('add(health, 4, health)');
        out(`gth(health, 8, to:${tag}_cap)`);
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_cap`);
        out('health = 8');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_draw`);
        emitTypeDraw(tag, t);
      } else if (b === 'star') {
        out(`eql(flag, 0, to:${tag}_draw)`);
        out('rawX = entSt');
        out('put16(1, rawX)');
        out('inc(starGot)');
        out(`jmp(to:${tag}_next)`);
        lbl(`${tag}_draw`);
        emitTypeDraw(tag, t);
      } else {
        throw new Error(`Unknown entity behavior: ${b}`);
      }
      lbl(`${tag}_next`);
      out('add16(entPtr, K8, entPtr)');
      out('inc16(entSt)');
      out('lth16(entPtr, entEnd, flag)');
      out('eql(flag, 1, to:' + tag + '_loop)');
    }
    if (es.hiddenRedCoinStar) {
      const hs = es.hiddenRedCoinStar;
      comment('--- hidden red-coin star (appears after 8 red coins) ---');
      out('eql(redStarOn, 1, to:redstar_ready)');
      out('jmp(to:redstar_done)');
      lbl('redstar_ready');
      out('eql(redStarGot, 0, to:redstar_go)');
      out('jmp(to:redstar_done)');
      lbl('redstar_go');
      out(`rawX = ${u16(hs.positionRawQ88[0])}u16`);
      out(`rawY = ${u16(hs.positionRawQ88[1])}u16`);
      out(`rawZ = ${u16(hs.positionRawQ88[2])}u16`);
      out(`wx = ${u16(hs.pickRadiusRaw)}u16`);
      out(`wz = ${u16(hs.pickHeightRaw)}u16`);
      out('psh(3)');
      out('jmp(to:check_entity_overlap)');
      out('eql(flag, 0, to:redstar_draw)');
      out('redStarGot = 1');
      out('inc(starGot)');
      out('jmp(to:redstar_done)');
      lbl('redstar_draw');
      out(`bslot = ${es.slot}`);
      out('billb(bslot, rawX, rawY, rawZ, SCALE256)');
      lbl('redstar_done');
    }
    out('');
  }
  out('add16(px, BIAS, rawX)');
  out('add16(py, BIAS, rawY)');
  out('add16(pz, BIAS, rawZ)');
  if (normalizedPlayerModel) {
    for (const ps of normalizedPlayerModel.slots) {
      if (ps.yawOffset === 0) out('sgn = faceYaw');
      else out(`add(faceYaw, ${ps.yawOffset}, sgn)`);
      out('flag = 0');
      out('tmp8 = 0');
      out(`bslot = ${ps.slot}`);
      out('mesh(bslot, rawX, rawY, rawZ, sgn, flag, tmp8, SCALE256)');
    }
  } else {
    out(`bslot = ${meshes.playerSlot}`);
    out('billb(bslot, rawX, rawY, rawZ, SCALE256)');
  }
  out('mshow()');
  out('syn()');
  out('jmp(to:frame)');
  out('');

  comment('--- subroutine: reset player at spawn, reset lifts, snap to floor ---');
  lbl('reset_player');
  out('cpy16(spx, px)');
  out('cpy16(spy, py)');
  out('cpy16(spz, pz)');
  out('clr16(vy)');
  out('cpy(spawnYaw, camYaw)');
  out('cpy(spawnYaw, faceYaw)');
  out('onGround = 1');
  if (entitySystem) {
    out('health = 8');
    out('lives = 3');
    out('invuln = 0');
    out('coinCnt = 0');
    out('redCnt = 0');
    out('redStarOn = 0');
    out('redStarGot = 0');
    out('starGot = 0');
    out(`rawX = ${u16(entitySystem.stateBase)}u16`);
    out(`rawY = ${u16(entitySystem.stateBase + entitySystem.stateBytes)}u16`);
    lbl('clear_entity_state');
    out('put16(0, rawX)');
    out('inc16(rawX)');
    out('lth16(rawX, rawY, flag)');
    out('eql(flag, 1, to:clear_entity_state)');
  }
  for (const p of platforms) out(`cpy16(PL${p.id}MIN, plY${p.id})`);
  out('cpy16(px, qx)');
  out('cpy16(py, qy)');
  out('cpy16(pz, qz)');
  out('psh(3)');
  out('jmp(to:probe_floor_all)');
  out('eql(floorHit, 0, to:rp_no_snap)');
  out('cpy16(floorB, py)');
  lbl('rp_no_snap');
  out('cpy16(py, groundH)');
  out('pop()');
  out('');

  comment('--- subroutine: probe COLFLOOR + shared lift floors; highest valid floor wins ---');
  comment('input qx,qy,qz biased; output floorHit (0/1), floorB biased, floorNy raw normal y');
  lbl('probe_floor_all');
  out('floorHit = 0');
  collisionSlots.forEach((entry, i) => {
    out('add16(qx, BIAS, rawX)');
    out('add16(qy, BIAS, rawY)');
    out('add16(qz, BIAS, rawZ)');
    out(`bslot = ${entry.slot}`);
    out('colfloor(bslot, rawX, rawY, rawZ, qh, qtf, qnx, qny, qnz)');
    out('eql16(qtf, FFFF, flag)');
    out(`eql(flag, 1, to:pf_skip_${i})`);
    out('add16(qh, BIAS, candH)');
    out('eql(floorHit, 0, to:pf_take_' + i + ')');
    out('gth16(candH, floorB, flag)');
    out(`eql(flag, 0, to:pf_skip_${i})`);
    lbl(`pf_take_${i}`);
    out('cpy16(candH, floorB)');
    out('cpy16(qny, floorNy)');
    out('floorHit = 1');
    lbl(`pf_skip_${i}`);
  });
  for (const p of platforms) {
    const tag = `pf_pl${p.id}`;
    const absCheck = (value, center, half, name) => {
      out(`gth16(${value}, ${center}, flag)`);
      out(`eql(flag, 1, to:${tag}_${name}_hi)`);
      out(`sub16(${center}, ${value}, tmp)`);
      out(`jmp(to:${tag}_${name}_done)`);
      lbl(`${tag}_${name}_hi`);
      out(`sub16(${value}, ${center}, tmp)`);
      lbl(`${tag}_${name}_done`);
      out(`gth16(tmp, ${half}, flag)`); out(`eql(flag, 1, to:${tag}_skip)`);
    };
    absCheck('qx', `PL${p.id}CX`, `PL${p.id}HX`, 'x');
    absCheck('qz', `PL${p.id}CZ`, `PL${p.id}HZ`, 'z');
    // floor search only accepts surfaces at or below query + floor buffer
    out('add16(qy, FLOORBUF, tmp)');
    out(`gth16(plY${p.id}, tmp, flag)`); out(`eql(flag, 1, to:${tag}_skip)`);
    out('eql(floorHit, 0, to:' + tag + '_take)');
    out(`gth16(plY${p.id}, floorB, flag)`); out(`eql(flag, 0, to:${tag}_skip)`);
    lbl(`${tag}_take`);
    out(`cpy16(plY${p.id}, floorB)`);
    out('floorNy = 256');
    out('floorHit = 1');
    lbl(`${tag}_skip`);
  }
  out('pop()');
  out('');
  if (entitySystem) {
    comment('--- subroutine: read entity record at entPtr -> rawX/Y/Z, sgn=param, tmp8=flags ---');
    lbl('read_entity_record');
    out('entTmp = entPtr');
    out('clr16(tmp)');
    out('clr16(tmp2)');
    out('ret16(entTmp, tmp)');
    out('inc16(entTmp)');
    out('ret16(entTmp, tmp2)');
    out('bsl16(tmp2, K8)');
    out('add16(tmp, tmp2, rawX)');
    out('inc16(entTmp)');
    out('clr16(tmp)');
    out('clr16(tmp2)');
    out('ret16(entTmp, tmp)');
    out('inc16(entTmp)');
    out('ret16(entTmp, tmp2)');
    out('bsl16(tmp2, K8)');
    out('add16(tmp, tmp2, rawY)');
    out('inc16(entTmp)');
    out('clr16(tmp)');
    out('clr16(tmp2)');
    out('ret16(entTmp, tmp)');
    out('inc16(entTmp)');
    out('ret16(entTmp, tmp2)');
    out('bsl16(tmp2, K8)');
    out('add16(tmp, tmp2, rawZ)');
    out('inc16(entTmp)');
    out('ret16(entTmp, sgn)');
    out('inc16(entTmp)');
    out('ret16(entTmp, tmp8)');
    out('pop()');
    out('');

    comment('--- subroutine: overlap test rawX/Y/Z vs player; inputs wx radius, wz height -> flag ---');
    lbl('check_entity_overlap');
    out('add16(rawX, BIAS, qx)');
    out('add16(rawY, BIAS, qy)');
    out('add16(rawZ, BIAS, qz)');
    out('gth16(px, qx, flag)');
    out('eql(flag, 1, to:ov_dx_p)');
    out('sub16(qx, px, tmp)');
    out('jmp(to:ov_dx_d)');
    lbl('ov_dx_p');
    out('sub16(px, qx, tmp)');
    lbl('ov_dx_d');
    out('gth16(tmp, wx, flag)');
    out('eql(flag, 1, to:ov_fail)');
    out('gth16(pz, qz, flag)');
    out('eql(flag, 1, to:ov_dz_p)');
    out('sub16(qz, pz, tmp)');
    out('jmp(to:ov_dz_d)');
    lbl('ov_dz_p');
    out('sub16(pz, qz, tmp)');
    lbl('ov_dz_d');
    out('gth16(tmp, wx, flag)');
    out('eql(flag, 1, to:ov_fail)');
    out('gth16(py, qy, flag)');
    out('eql(flag, 1, to:ov_dy_p)');
    out('sub16(qy, py, tmp)');
    out('jmp(to:ov_dy_d)');
    lbl('ov_dy_p');
    out('sub16(py, qy, tmp)');
    lbl('ov_dy_d');
    out('gth16(tmp, wz, flag)');
    out('eql(flag, 1, to:ov_fail)');
    out('flag = 1');
    out('pop()');
    lbl('ov_fail');
    out('flag = 0');
    out('pop()');
    out('');
  }
  out('ext()');
  // Embed mesh table blob in the binary after EXT via the BMP raw-argument
  // stream (same technique as Mesh Builder). Execution halts at EXT.
  const meshBlob = new Uint8Array(meshes.totalBytes);
  for (const entry of meshes.layout) meshBlob.set(entry.data, entry.byteOffset);
  out('bmp(1, 8, ' + Array.from(meshBlob).join(', ') + ')');
  return {
    source: lines.join('\n') + '\n',
    meshes,
    meshBlob,
    physics: P,
    keyCodes,
    telemetryFields: GAMEPLAY_TELEMETRY_FIELDS,
  };
}
