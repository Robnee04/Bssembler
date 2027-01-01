// Stage 7 Tier 2: deterministic entity placement tables expanded from the
// frozen BSPN placement manifest records. The bytes produced here are appended
// to the entity geometry bank (bank 9) and loaded into play RAM; runtime loops
// over fixed-size 8-byte records (x,y,z i16 LE raw Q8.8, param u8, flags u8).

import { sha256 } from './util.mjs';

export const ENTITY_RECORD_BYTES = 8;
export const ENTITY_TABLE_KEYS = Object.freeze([
  'yellowCoin', 'redCoin', 'bobomb', 'goomba', 'breakableBox', 'oneUp', 'heart', 'star',
]);

const TAU = Math.PI * 2;
const FORMATION_LINE_HORIZONTAL = 0;
const FORMATION_LINE_VERTICAL = 1;
const FORMATION_RING_HORIZONTAL = 2;
const FORMATION_RING_VERTICAL = 3;
const FORMATION_ARROW = 4;
const FORMATION_FLYING = 16;
const COIN_ARROW_POSITIONS = Object.freeze([
  Object.freeze([0, -150]), Object.freeze([0, -50]), Object.freeze([0, 50]), Object.freeze([0, 150]),
  Object.freeze([-50, 100]), Object.freeze([-100, 50]), Object.freeze([50, 100]), Object.freeze([100, 50]),
]);

function round(v) {
  return Math.round(v);
}

function rotateRaw(x, z, yawByte) {
  const a = (yawByte & 255) / 256 * TAU;
  const c = Math.cos(a), s = Math.sin(a);
  return {
    x: round(x * c + z * s),
    z: round(-x * s + z * c),
  };
}

function rotatePlacementLocalRaw(localX, localZ, yawByte, baseX, baseZ) {
  // Local offsets are computed in SM64 coordinates, converted to Bssembler
  // raw units (X mirrored after quantization), then rotated by the already
  // mirrored Bssembler yaw byte.
  const lx = -round(localX / 2);
  const lz = round(localZ / 2);
  const r = rotateRaw(lx, lz, yawByte);
  return [baseX + r.x, baseZ + r.z];
}

function makeRecord(x, y, z, param = 0, flags = 0) {
  const buf = Buffer.alloc(ENTITY_RECORD_BYTES);
  buf.writeUInt16LE(x & 0xffff, 0);
  buf.writeUInt16LE(y & 0xffff, 2);
  buf.writeUInt16LE(z & 0xffff, 4);
  buf[6] = param & 255;
  buf[7] = flags & 255;
  return buf;
}

export function expandYellowCoinPlacement(placement) {
  const [x, y, z] = placement.positionRawQ88;
  const yaw = placement.yawByte & 255;
  const behavior = placement.macro?.behavior || placement.script?.behavior || '';
  const isFormation = behavior === 'bhvCoinFormation';
  if (!isFormation) {
    return [{ x, y, z, param: placement.param & 255, flags: 0, sourceIndex: placement.index }];
  }
  const flagsByte = placement.param & 255;
  const formation = flagsByte & 15;
  const records = [];
  const push = (sx, sy, sz, param = 0, flags = 0) => {
    records.push({ x: sx, y: sy, z: sz, param: param & 255, flags: flags & 255, sourceIndex: placement.index });
  };
  if (formation === FORMATION_LINE_HORIZONTAL) {
    for (let i = 0; i < 5; i++) {
      const [px, pz] = rotatePlacementLocalRaw(0, 160 * (i - 2), yaw, x, z);
      push(px, y, pz);
    }
  } else if (formation === FORMATION_LINE_VERTICAL) {
    for (let i = 0; i < 5; i++) {
      const [px, pz] = rotatePlacementLocalRaw(0, 0, yaw, x, z);
      push(px, y + round((160 * i * 0.8) / 2), pz);
    }
  } else if (formation === FORMATION_RING_HORIZONTAL) {
    for (let i = 0; i < 8; i++) {
      const a = (i << 13) / 65536 * TAU;
      const [px, pz] = rotatePlacementLocalRaw(Math.sin(a) * 300, Math.cos(a) * 300, yaw, x, z);
      push(px, y, pz);
    }
  } else if (formation === FORMATION_RING_VERTICAL) {
    for (let i = 0; i < 8; i++) {
      const a = (i << 13) / 65536 * TAU;
      const lx = Math.cos(a) * 200;
      const ly = Math.sin(a) * 200 + 200;
      const [px, pz] = rotatePlacementLocalRaw(lx, 0, yaw, x, z);
      push(px, y + round(ly / 2), pz);
    }
  } else if (formation === FORMATION_ARROW) {
    for (let i = 0; i < 8; i++) {
      const [ax, az] = COIN_ARROW_POSITIONS[i];
      const [px, pz] = rotatePlacementLocalRaw(ax, az, yaw, x, z);
      push(px, y, pz);
    }
  } else {
    // Unknown formation: fall back to one coin at the spawner placement.
    push(x, y, z, flagsByte & FORMATION_FLYING ? 1 : 0, 0);
  }
  return records;
}

export function expandGoombaPlacement(placement) {
  const [x, y, z] = placement.positionRawQ88;
  const behavior = placement.macro?.behavior || placement.script?.behavior || '';
  if (behavior !== 'bhvGoombaTripletSpawner') {
    return [{ x, y, z, param: placement.param & 255, flags: 0, sourceIndex: placement.index }];
  }
  const yaw = placement.yawByte & 255;
  const records = [];
  for (let i = 0; i < 3; i++) {
    const angle = (i / 3) * TAU;
    const dx = 500 * Math.cos(angle);
    const dz = 500 * Math.sin(angle);
    const [px, pz] = rotatePlacementLocalRaw(dx, dz, yaw, x, z);
    records.push({ x: px, y, z: pz, param: 0, flags: 0, sourceIndex: placement.index });
  }
  return records;
}

export function buildEntityPlacementTables(mapManifest) {
  if (!mapManifest || !Array.isArray(mapManifest.placements)) {
    throw new Error('buildEntityPlacementTables requires a mapManifest with placements');
  }
  const placements = mapManifest.placements;
  const byType = (key) => placements.filter((p) => p.typeKey === key);
  const recordsByKey = {};

  recordsByKey.yellowCoin = byType('YELLOW_COIN').flatMap(expandYellowCoinPlacement);
  recordsByKey.redCoin = byType('RED_COIN').map((p) => ({
    x: p.positionRawQ88[0], y: p.positionRawQ88[1], z: p.positionRawQ88[2],
    param: p.param & 255, flags: 0, sourceIndex: p.index,
  }));
  recordsByKey.bobomb = byType('BOBOMB').map((p) => ({
    x: p.positionRawQ88[0], y: p.positionRawQ88[1], z: p.positionRawQ88[2],
    param: p.param & 255, flags: 0, sourceIndex: p.index,
  }));
  recordsByKey.goomba = byType('GOOMBA').flatMap(expandGoombaPlacement);
  recordsByKey.breakableBox = byType('BREAKABLE_BOX').map((p) => ({
    x: p.positionRawQ88[0], y: p.positionRawQ88[1], z: p.positionRawQ88[2],
    param: p.param & 255,
    flags: (p.macro?.model === 'MODEL_BREAKABLE_BOX_SMALL' || p.script?.model === 'MODEL_BREAKABLE_BOX_SMALL') ? 1 : 0,
    sourceIndex: p.index,
  }));
  const oneUpRecords = [];
  const heartRecords = [];
  for (const p of byType('ONE_UP_HEART')) {
    const behavior = p.macro?.behavior || p.script?.behavior || '';
    const model = p.macro?.model || p.script?.model || '';
    const rec = {
      x: p.positionRawQ88[0], y: p.positionRawQ88[1], z: p.positionRawQ88[2],
      param: p.param & 255, flags: 0, sourceIndex: p.index,
    };
    if (behavior === 'bhv1Up' || model === 'MODEL_1UP' || p.macro?.preset === 'macro_1up') oneUpRecords.push(rec);
    else if (behavior === 'bhvRecoveryHeart' || model === 'MODEL_HEART' || p.macro?.preset === 'macro_recovery_heart') heartRecords.push(rec);
    else throw new Error(`Unrecognized ONE_UP_HEART placement ${p.index} (${behavior}/${model})`);
  }
  recordsByKey.oneUp = oneUpRecords;
  recordsByKey.heart = heartRecords;
  recordsByKey.star = byType('STAR').filter((p) => {
    const behavior = p.macro?.behavior || p.script?.behavior || '';
    return behavior !== 'bhvHiddenStar';
  }).map((p) => ({
    x: p.positionRawQ88[0], y: p.positionRawQ88[1], z: p.positionRawQ88[2],
    param: p.param & 255, flags: 0, sourceIndex: p.index,
  }));

  const tables = [];
  const parts = [];
  let cursor = 0;
  let stateCursor = 0;
  for (const key of ENTITY_TABLE_KEYS) {
    const records = recordsByKey[key];
    const data = Buffer.concat(records.map((r) => makeRecord(r.x, r.y, r.z, r.param, r.flags)));
    tables.push({
      key,
      offset: cursor,
      bytes: data.length,
      recordBytes: ENTITY_RECORD_BYTES,
      count: records.length,
      stateOffset: stateCursor,
      data,
      records,
    });
    parts.push(data);
    cursor += data.length;
    stateCursor += records.length;
  }
  const bytes = Buffer.concat(parts);
  const tableMap = Object.fromEntries(tables.map((t) => [t.key, t]));
  const hiddenStarPlacement = placements.find((p) => p.typeKey === 'STAR' && (p.macro?.behavior || p.script?.behavior) === 'bhvHiddenStar') || null;
  const hiddenRedCoinStarPlacement = placements.find((p) => p.typeKey === 'HIDDEN_RED_COIN_STAR') || null;
  const hiddenStarTriggers = placements.filter((p) => p.typeKey === 'HIDDEN_STAR_TRIGGER');
  const hiddenOneUpPlacements = placements.filter((p) => p.typeKey === 'HIDDEN_1UP');
  return {
    schema: 'bssembler-bobomb-entity-tables',
    version: 1,
    recordBytes: ENTITY_RECORD_BYTES,
    keys: [...ENTITY_TABLE_KEYS],
    totalRecords: stateCursor,
    stateBytes: stateCursor,
    bytes: new Uint8Array(bytes),
    bytesSha256: sha256(bytes),
    tables: tableMap,
    tableList: tables.map((t) => ({
      key: t.key, offset: t.offset, bytes: t.bytes, recordBytes: t.recordBytes,
      count: t.count, stateOffset: t.stateOffset, sha256: sha256(t.data),
    })),
    hiddenStar: hiddenStarPlacement ? {
      placementIndex: hiddenStarPlacement.index,
      positionRawQ88: [...hiddenStarPlacement.positionRawQ88],
      param: hiddenStarPlacement.param,
      triggerCount: hiddenStarTriggers.length,
      triggerIndices: hiddenStarTriggers.map((p) => p.index),
      note: 'Hidden star requires 5 hidden-star triggers; triggers are deferred in Tier 2 runtime.',
    } : null,
    hiddenRedCoinStar: hiddenRedCoinStarPlacement ? {
      placementIndex: hiddenRedCoinStarPlacement.index,
      positionRawQ88: [...hiddenRedCoinStarPlacement.positionRawQ88],
      triggerCount: 8,
    } : null,
    hiddenOneUps: {
      count: hiddenOneUpPlacements.length,
      indices: hiddenOneUpPlacements.map((p) => p.index),
      note: 'Hidden 1-up trigger/pole spawners are deferred in Tier 2 runtime.',
    },
  };
}
