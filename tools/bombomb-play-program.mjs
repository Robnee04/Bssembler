// Bob-omb Battlefield Stage 6 — first playable program generator.
//
// Generates Bscript for the playable vertical slice:
//   * map render (17 textured map slots from payload bank 1)
//   * placeholder red billboard quad player (slot 17)
//   * third-person orbit/follow camera
//   * real COLDEF/COLFLOOR/COLWALL collision queries from collision bank 2
//   * spawn/respawn from BSPN record in spawn bank 3
//   * 30 Hz fixed step via SYN (one SYN per frame; no wall-clock accumulator)
//
// This module is pure/synchronous and does not modify any files. The caller
// supplies play-specific RAM bases (payloadBase/collisionBase/spawnBase/meshBase)
// and the list of collision datasets/slots to define and query.

export const PLAYER_SLOT = 17;
export const PLAYER_MESH_BYTES = 42;

export const PLAY_PHYSICS_DEFAULTS = Object.freeze({
  walkSpeed: 24,
  jumpVelocity: 42,
  gravity: 8,
  radius: 28,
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

// Keyboard codes are Windows virtual-key codes (event.which / BTN codes).
export const PLAY_KEY_CODES = Object.freeze({
  forward: 87,     // W
  back: 83,        // S
  strafeLeft: 65,  // A
  strafeRight: 68, // D
  orbitLeft: 37,   // Left arrow
  orbitRight: 39,  // Right arrow
  jump: 32,        // Space
  respawn: 82,     // R
  telemetry: 80,   // P
});

// Documented controls (held vs edge-triggered). Left/Right orbit matches the
// arena demo direction: Left adds +2 byte yaw, Right subtracts 2 (adds 254).
export const PLAY_CONTROLS = Object.freeze([
  { keys: 'W', codes: [87], action: 'walk forward (camera-relative)', mode: 'held' },
  { keys: 'S', codes: [83], action: 'walk backward (camera-relative)', mode: 'held' },
  { keys: 'A', codes: [65], action: 'strafe left (camera-relative)', mode: 'held' },
  { keys: 'D', codes: [68], action: 'strafe right (camera-relative)', mode: 'held' },
  { keys: 'Left', codes: [37], action: 'orbit camera yaw +2 per frame', mode: 'held' },
  { keys: 'Right', codes: [39], action: 'orbit camera yaw -2 per frame (add 254)', mode: 'held' },
  { keys: 'Space', codes: [32], action: 'jump when grounded', mode: 'edge' },
  { keys: 'R', codes: [82], action: 'respawn at spawn record (+1 respawn counter)', mode: 'edge' },
  { keys: 'P', codes: [80], action: 'OUT16 debug telemetry (8 values)', mode: 'edge' },
]);

export const PLAYER_MESH_VERTICES = Object.freeze([
  Object.freeze([-24, 0, 8]),
  Object.freeze([24, 0, 8]),
  Object.freeze([24, 80, 8]),
  Object.freeze([-24, 80, 8]),
]);

export const PLAYER_MESH_TRIANGLES = Object.freeze([
  Object.freeze([0, 1, 2, 230, 48, 48]),
  Object.freeze([0, 2, 3, 230, 48, 48]),
]);

function encodePlayerMesh() {
  const bytes = [];
  for (const [x, y, z] of PLAYER_MESH_VERTICES) {
    for (const v of [x, y, z]) {
      const w = v & 0xffff;
      bytes.push(w & 255, (w >> 8) & 255);
    }
  }
  for (const [a, b, c, r, g, bl] of PLAYER_MESH_TRIANGLES) {
    for (const i of [a, b, c]) bytes.push(i & 255, (i >> 8) & 255);
    bytes.push(r, g, bl);
  }
  return bytes;
}

// 42 raw bytes: 4 vertices * 6 bytes + 2 triangles * 9 bytes.
export const PLAYER_MESH_DATA = Object.freeze(encodePlayerMesh());
export function getPlayerMeshBytes() {
  return Array.from(PLAYER_MESH_DATA);
}

function assertU16(name, v) {
  if (!Number.isInteger(v) || v < 0 || v > 65535) {
    throw new RangeError(`${name} must be an integer in 0..65535 (got ${v})`);
  }
  return v;
}

function byte(v) {
  if (!Number.isFinite(v)) throw new RangeError(`Expected numeric byte value (got ${v})`);
  return Math.round(v) & 255;
}

function chooseCameraShifts(distance) {
  // Compute (signed Q7 * distance) >> 7 without overflowing a signed 16-bit
  // product. Pre-shifting the Q7 component by `pre` keeps max|product| <= 30000.
  for (let pre = 0; pre <= 7; pre++) {
    const maxComponent = Math.floor(128 / (1 << pre));
    if (maxComponent * distance <= 30000) return { pre, post: 7 - pre };
  }
  return { pre: 7, post: 0 };
}

function u16(v) {
  const x = Math.round(v);
  return ((x % 65536) + 65536) % 65536;
}

export function buildPlayProgram(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('buildPlayProgram(options) requires an options object');
  }
  const mapSlots = options.mapSlots;
  const collisionSlots = options.collisionSlots || [];
  if (!Array.isArray(mapSlots) || mapSlots.length === 0) {
    throw new TypeError('options.mapSlots must be a non-empty array');
  }
  if (!Array.isArray(collisionSlots)) {
    throw new TypeError('options.collisionSlots must be an array');
  }

  const payloadBase = assertU16('payloadBase', options.payloadBase);
  const payloadBytes = assertU16('payloadBytes', options.payloadBytes);
  const collisionBase = assertU16('collisionBase', options.collisionBase);
  const collisionBytes = assertU16('collisionBytes', options.collisionBytes);
  const spawnBase = assertU16('spawnBase', options.spawnBase);
  const spawnBytes = assertU16('spawnBytes', options.spawnBytes);
  const meshBase = assertU16('meshBase', options.meshBase);
  if (meshBase + PLAYER_MESH_BYTES > 65536) {
    throw new RangeError(`meshBase ${meshBase} + ${PLAYER_MESH_BYTES} bytes exceeds 64 KB RAM`);
  }
  const spawnRecordIndex = options.spawnRecordIndex == null ? 0 : options.spawnRecordIndex;
  if (!Number.isInteger(spawnRecordIndex) || spawnRecordIndex < 0 || spawnRecordIndex > 6553) {
    throw new RangeError('spawnRecordIndex must be a non-negative integer');
  }
  const recAddr = spawnBase + 8 + spawnRecordIndex * 10;
  if (recAddr + 10 > spawnBase + spawnBytes) {
    throw new RangeError('spawnRecordIndex falls outside spawnBytes');
  }

  const skyColor = (options.skyColor || [119, 158, 253]).map(byte);
  if (skyColor.length !== 3) throw new TypeError('options.skyColor must be [r,g,b]');
  const fogColor = ((options.fog && options.fog.color) || [160, 160, 160]).map(byte);
  if (fogColor.length !== 3) throw new TypeError('options.fog.color must be [r,g,b]');
  const fogStart = assertU16('options.fog.bssembler.startRawQ88',
    options.fog && options.fog.bssembler ? options.fog.bssembler.startRawQ88 : 2149);
  const fogEnd = assertU16('options.fog.bssembler.endRawQ88',
    options.fog && options.fog.bssembler ? options.fog.bssembler.endRawQ88 : 15000);

  const P = { ...PLAY_PHYSICS_DEFAULTS, ...(options.physics || {}) };
  for (const [k, v] of Object.entries(P)) {
    if (!Number.isFinite(v)) throw new RangeError(`physics.${k} must be finite (got ${v})`);
  }
  if (P.cameraDistance < 0) throw new RangeError('physics.cameraDistance must be >= 0');
  const debugTelemetry = options.debugTelemetry !== false;

  // Physics constants packed for u16 instructions.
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
  // Internal camera terrain-clearance probe constants (not part of defaults).
  // COLFLOOR also accepts floors up to its 39-raw Q8.8 step buffer above the
  // query point, so +128 raw detects terrain up to ~167 raw above the camera.
  const CAM_UP = 128;      // query slightly above the camera
  const CAM_MARGIN = 24;   // keep camera at least this far above terrain

  const camShifts = chooseCameraShifts(P.cameraDistance);
  const camPre = camShifts.pre;
  const camPost = camShifts.post;

  const lines = [];
  const out = (s) => lines.push(s);
  const lbl = (n) => lines.push(`loc:${n}`);
  const comment = (s) => out(`; ${s}`);

  // Arithmetic right shift using logical BSR16 plus sign-extension correction.
  // Collect shift constants up front so declarations are stable.
  const shiftCounts = new Set([7]);
  if (camPre > 0) shiftCounts.add(camPre);
  if (camPost > 0) shiftCounts.add(camPost);
  const shiftNames = new Map();
  for (const n of [...shiftCounts].sort((a, b) => a - b)) shiftNames.set(n, `KS${n}`);
  const corrForShift = (n) => ((65536 - (65536 >> n)) & 0xffff);
  const signedShift = (v, n) => {
    if (n === 0) return;
    const ks = shiftNames.get(n);
    out(`gth16(${v}, C32767, sgn)`);
    out(`bsr16(${v}, ${ks})`);
    out(`clr16(cflag)`);
    out(`cpy(sgn, cflag)`);
    out(`mlt16(cflag, CR${n}, cflag)`);
    out(`add16(${v}, cflag, ${v})`);
  };

  // ------------------------------------------------------------------ header
  comment('Bob-omb Battlefield Stage 6 playable vertical slice (generated; do not edit by hand)');
  comment('Controls: W/S forward/back, A/D strafe (camera-relative), Left/Right orbit camera,');
  comment('          Space jump (edge), R respawn (edge), P OUT16 telemetry (edge).');
  comment('30 Hz fixed step: FPS16(30) + one SYN per frame. Yaw 0 looks +Z, +yaw turns toward +X.');
  out('ramh16(2048)');
  out('oclk(1)');
  out('fps16(30)');
  out('');

  // -------------------------------------------------------------- declarations
  comment('--- u16 player / spawn / camera state (biased Q8.8: biased = raw signed + 32768) ---');
  const u16State = [
    'px', 'py', 'pz', 'opx', 'opz', 'vy', 'groundH',
    'spx', 'spy', 'spz',
    'camXb', 'camYb', 'camZb',
    'sinY', 'cosY', 'nsinY', 'ncosY',
    'dxstep', 'dzstep',
    'qx', 'qy', 'qz', 'floorB', 'floorNy',
    'rawX', 'rawY', 'rawZ', 'wx', 'wz', 'whits', 'wtf',
    'tmp', 'tmp2', 'cflag', 'candH',
    'qh', 'qtf', 'qnx', 'qny', 'qnz',
  ];
  for (const name of u16State) out(`var ${name}:u16 = 0u16`);
  out('');

  comment('--- u16 constants ---');
  const u16Consts = [
    ['ZERO', 0], ['BIAS', 32768], ['FFFF', 65535], ['C32767', 32767],
    ['NEG127', 65409], ['K91', 91], ['WSPD', WSPD], ['JUMPV', JUMPV],
    ['NEGGRAV', NEGGRAV], ['RADIUS', RADIUS], ['WALLOFF', WALLOFF],
    ['STEPMAX', STEPMAX], ['SNAPDOWN', SNAPDOWN], ['FLOORMIN', FLOORMIN],
    ['CAMD', CAMD], ['CAMH', CAMH], ['CAMAIM', CAMAIM], ['KILLYB', KILLYB],
    ['CAMUP', CAM_UP], ['CAMARGIN', CAM_MARGIN],
    ['FOGSTART', fogStart], ['FOGEND', fogEnd],
    ['K8', 8], ['SCALE256', 256],
  ];
  for (const [name, value] of u16Consts) out(`var ${name}:u16 = ${u16(value)}u16`);
  for (const n of [...shiftCounts].sort((a, b) => a - b)) {
    out(`var ${shiftNames.get(n)}:u16 = ${n}u16`);
    out(`var CR${n}:u16 = ${corrForShift(n)}u16`);
  }
  out('');

  comment('--- u8 input / state / scratch ---');
  const u8Vars = [
    'kf', 'kb', 'ka', 'kd', 'kleft', 'kright', 'ksp', 'krst', 'kp',
    'oldsp', 'oldrst', 'oldp',
    'camYaw', 'spawnYaw', 'onGround', 'respawns', 'floorHit',
    'flag', 'sgn', 'tmp8', 'bslot',
  ];
  for (const name of u8Vars) out(`var ${name} = 0`);
  out('');

  // -------------------------------------------------------------- bank loading
  comment('--- load geometry (bank 1), collision (bank 2), spawn table (bank 3) into play RAM bases ---');
  out('romb(1)');
  out(`rawY = ${payloadBase}u16`);
  out(`rawZ = ${payloadBytes}u16`);
  out('ipt16(ZERO, rawY, rawZ)');
  out('romb(2)');
  out(`rawY = ${collisionBase}u16`);
  out(`rawZ = ${collisionBytes}u16`);
  out('ipt16(ZERO, rawY, rawZ)');
  out('romb(3)');
  out(`rawY = ${spawnBase}u16`);
  out(`rawZ = ${spawnBytes}u16`);
  out('ipt16(ZERO, rawY, rawZ)');
  out('');

  // -------------------------------------------------------------- map mesh defs
  comment('--- map slot TEXMESHDEFs using play payloadBase ---');
  let texmeshCount = 0;
  for (const slot of mapSlots) {
    const s = slot.slot;
    if (!Number.isInteger(s) || s < 0 || s > 31) throw new RangeError(`map slot out of range: ${s}`);
    const tex = slot.texture || {};
    const bank = byte(tex.bank == null ? 0 : tex.bank);
    const a = slot.addresses || {};
    const vAddr = payloadBase + (a.vertexOffset || 0);
    const tAddr = payloadBase + (a.triangleOffset || 0);
    const uvAddr = payloadBase + (a.uvOffset || 0);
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
    texmeshCount++;
  }
  out('');

  // -------------------------------------------------------------- collision defs
  comment('--- COLLISION COLDEFs using play collisionBase ---');
  collisionSlots.forEach((entry, i) => {
    const slot = entry.slot;
    if (!Number.isInteger(slot) || slot < 0 || slot > 7) {
      throw new RangeError(`collisionSlot[${i}].slot must be 0..7 (got ${slot})`);
    }
    const ds = entry.dataset || {};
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
  });
  out('');

  // -------------------------------------------------------------- player mesh
  comment(`--- placeholder ${PLAYER_SLOT} billboard quad mesh tables (${PLAYER_MESH_BYTES} bytes at meshBase) ---`);
  out(`rawX = ${meshBase}u16`);
  for (const b of PLAYER_MESH_DATA) {
    out(`put16(${b}, rawX)`);
    out('inc16(rawX)');
  }
  out(`rawX = ${meshBase}u16`);
  out('rawY = 4u16');
  out(`rawZ = ${meshBase + 24}u16`);
  out('wx = 2u16');
  out(`meshdef(${PLAYER_SLOT}, rawX, rawY, rawZ, wx)`);
  out('');

  // -------------------------------------------------------------- spawn read
  comment(`--- read BSPN record ${spawnRecordIndex} at spawnBase+8+${spawnRecordIndex}*10 = ${recAddr} ---`);
  comment('record layout: +0 type, +1 yaw u8, +2 act, +3 param, +4 x i16, +6 y i16, +8 z i16 (raw Q8.8)');
  out(`rawX = ${recAddr + 1}u16`);
  out('ret16(rawX, spawnYaw)');
  const readSpawnCoord = (offset, dest) => {
    out(`rawX = ${recAddr + offset}u16`);
    out('clr16(tmp)');
    out('ret16(rawX, tmp)');
    out('inc16(rawX)');
    out('clr16(tmp2)');
    out('ret16(rawX, tmp2)');
    out('bsl16(tmp2, K8)');
    out('add16(tmp, tmp2, tmp)');
    out(`add16(tmp, BIAS, ${dest})`);
  };
  readSpawnCoord(4, 'spx');
  readSpawnCoord(6, 'spy');
  readSpawnCoord(8, 'spz');
  out('');
  comment('--- initialize player at spawn (reset routine does not increment respawns) ---');
  out('psh(3)');
  out('jmp(to:reset_player)');
  out('');

  // ------------------------------------------------------------------- frame
  lbl('frame');
  comment('--- read keyboard (BTN virtual-key codes) ---');
  out('btn(87, kf)');
  out('btn(83, kb)');
  out('btn(65, ka)');
  out('btn(68, kd)');
  out('btn(37, kleft)');
  out('btn(39, kright)');
  out('btn(32, ksp)');
  out('btn(82, krst)');
  if (debugTelemetry) out('btn(80, kp)');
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

  comment('--- camera orbit (held): Left +2 yaw bytes, Right -2 yaw bytes (add 254) ---');
  out('eql(kleft, 0, to:no_orbit_l)');
  out('add(camYaw, 2, camYaw)');
  lbl('no_orbit_l');
  out('eql(kright, 0, to:no_orbit_r)');
  out('add(camYaw, 254, camYaw)');
  lbl('no_orbit_r');
  out('');

  comment('--- camYaw is the view yaw directly: forward=(sin,cos) signed Q7 (SIN/COS - 127) ---');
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
  comment('forward=(sinY,cosY), right=(cosY,-sinY), left=(-cosY,sinY)');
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
  comment('--- normalize diagonal by 91/128, then scale by walkSpeed/128 (arithmetic shift) ---');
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

  comment('--- save old horizontal position and apply movement (ADD16 wraps) ---');
  out('cpy16(px, opx)');
  out('cpy16(pz, opz)');
  out('add16(px, dxstep, px)');
  out('add16(pz, dzstep, pz)');
  out('');

  comment('--- wall collision against each configured collision slot, chained ---');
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

  comment('--- ground / air state branches ---');
  out('eql(onGround, 0, to:airborne_branch)');

  // ---- grounded branch
  comment('grounded: probe floor at current position across configured slots');
  out('cpy16(px, qx)');
  out('cpy16(py, qy)');
  out('cpy16(pz, qz)');
  out('psh(3)');
  out('jmp(to:probe_floor_all)');
  out('eql(floorHit, 0, to:g_no_floor)');
  comment('non-walkable floor normal nyRaw < floorMinNy: revert horizontal, stay grounded');
  out('lth16(floorNy, FLOORMIN, flag)');
  out('eql(flag, 1, to:g_bad_floor)');
  out('gth16(floorB, py, flag)');
  out('eql(flag, 0, to:g_floor_le_py)');
  comment('floor > py: step up if diff <= stepMax, else revert horizontal');
  out('sub16(floorB, py, tmp)');
  out('gth16(tmp, STEPMAX, flag)');
  out('eql(flag, 1, to:g_revert_horiz)');
  out('cpy16(floorB, py)');
  out('cpy16(floorB, groundH)');
  out('jmp(to:after_physics)');
  lbl('g_floor_le_py');
  comment('floor <= py: snap down if drop <= snapDown, else walk off edge (stay at y)');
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

  // ---- airborne branch
  lbl('airborne_branch');
  comment('airborne: vy -= gravity, py += vy (mod 2^16 signed velocity)');
  out('add16(vy, NEGGRAV, vy)');
  out('add16(py, vy, py)');
  comment('fall-out when py biased < killYRaw + 32768');
  out('lth16(py, KILLYB, flag)');
  out('eql(flag, 1, to:fall_out_respawn)');
  comment('landing probe only when vy <= 0 (vy == 0 or MSB/negative set)');
  out('eql16(vy, ZERO, flag)');
  out('eql(flag, 1, to:air_probe_floor)');
  out('gth16(vy, C32767, flag)');
  out('eql(flag, 1, to:air_probe_floor)');
  out('jmp(to:after_physics)');
  lbl('air_probe_floor');
  out('cpy16(px, qx)');
  out('cpy16(py, qy)');
  out('cpy16(pz, qz)');
  out('psh(3)');
  out('jmp(to:probe_floor_all)');
  out('eql(floorHit, 0, to:after_physics)');
  out('gth16(py, floorB, flag)');
  out('eql(flag, 1, to:after_physics)');
  comment('py <= floorB: land on floor');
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
    comment('order: px, py, pz (raw signed bits), camYaw, onGround, vy (raw signed bits), respawns, groundH (raw signed bits)');
    out('eql(kp, 0, to:no_p_log)');
    out('eql(oldp, 0, to:do_p_log)');
    out('jmp(to:no_p_log)');
    lbl('do_p_log');
    out('add16(px, BIAS, tmp)');
    out('out16(tmp)');
    out('add16(py, BIAS, tmp)');
    out('out16(tmp)');
    out('add16(pz, BIAS, tmp)');
    out('out16(tmp)');
    out('clr16(tmp)');
    out('cpy(camYaw, tmp)');
    out('out16(tmp)');
    out('clr16(tmp)');
    out('cpy(onGround, tmp)');
    out('out16(tmp)');
    out('out16(vy)');
    out('clr16(tmp)');
    out('cpy(respawns, tmp)');
    out('out16(tmp)');
    out('add16(groundH, BIAS, tmp)');
    out('out16(tmp)');
    lbl('no_p_log');
    out('cpy(kp, oldp)');
    out('');
  }

  // ---------------------------------------------------------------- camera
  comment('--- third-person camera: target = player feet + cameraAim; pos = target - forward*dist/128 + height ---');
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
  comment('clamp camera above terrain: probe slightly above camera, raise to floor + margin if lower');
  out('cpy16(camXb, qx)');
  out('add16(camYb, CAMUP, qy)');
  out('cpy16(camZb, qz)');
  out('psh(3)');
  out('jmp(to:probe_floor_all)');
  out('eql(floorHit, 0, to:cam_floor_done)');
  out('add16(floorB, CAMARGIN, tmp)');
  out('lth16(camYb, tmp, flag)');
  out('eql(flag, 0, to:cam_floor_done)');
  out('cpy16(tmp, camYb)');
  lbl('cam_floor_done');
  out('');

  // ---------------------------------------------------------------- render
  comment('--- render: sky, scene, fog, map slots 0..16, player billboard, mshow, syn ---');
  out(`rgb(${skyColor[0]}, ${skyColor[1]}, ${skyColor[2]})`);
  out('add16(camXb, BIAS, rawX)');
  out('add16(camYb, BIAS, rawY)');
  out('add16(camZb, BIAS, rawZ)');
  out(`scene(rawX, rawY, rawZ, camYaw, ${CAM_PITCH}, ${CAM_FOV})`);
  out(`fog(${fogColor[0]}, ${fogColor[1]}, ${fogColor[2]}, FOGSTART, FOGEND)`);
  out('bslot = 0');
  lbl('draw_map_loop');
  out('mesh(bslot, ZERO, ZERO, ZERO, 0, 0, 0, SCALE256)');
  out('inc(bslot)');
  out('lth(bslot, 17, to:draw_map_loop)');
  out('add16(px, BIAS, rawX)');
  out('add16(py, BIAS, rawY)');
  out('add16(pz, BIAS, rawZ)');
  out(`billb(${PLAYER_SLOT}, rawX, rawY, rawZ, SCALE256)`);
  out('mshow()');
  out('syn()');
  out('jmp(to:frame)');
  out('');

  // ---------------------------------------------------------------- subroutines
  comment('--- subroutine: reset player at spawn, snap to floor if present ---');
  lbl('reset_player');
  out('cpy16(spx, px)');
  out('cpy16(spy, py)');
  out('cpy16(spz, pz)');
  out('clr16(vy)');
  out('cpy(spawnYaw, camYaw)');
  out('onGround = 1');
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

  comment('--- subroutine: probe COLFLOOR across all configured slots, highest valid floor wins ---');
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
  out('pop()');
  out('');

  out('ext()');
  return lines.join('\n') + '\n';
}
