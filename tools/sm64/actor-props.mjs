// Stage 7 Tier 1: SM64 actor prop geometry/texture extraction and packed
// package bank builder for Bob-omb Battlefield.
//
// Produces:
//   * bank 4: 8bpp texture blocks for the two-sided bubble tree and wooden
//     signpost props (deterministic order from buildTextureModels)
//   * bank 5: "BPRP" prop geometry payload + placement tables

import fs from 'node:fs';
import path from 'node:path';
import { sha256, align2 } from './util.mjs';
import { verifyRom, parseAssetsJson, loadMio0Cache, AssetCore } from './assets.mjs';
import { parseTextureIncludes } from './decomp.mjs';
import {
  readModelFromFiles,
  collectExcludedMaterialInfo,
  assignSlots,
  buildTextureModels,
  buildSlotGeometry,
  packGeometryPayload,
  quantizeQ88,
  quantizeMirroredXQ88,
  mirrorYawByte,
} from './geometry.mjs';

const DEFAULT_DECOMP = 'J:/thesloppening/sm64-master';

export const PROP_TEXTURE_BANK = 4;
export const PROP_PACKAGE_BANK = 5;
export const PROP_PACKAGE_HEADER_BYTES = 8;
export const PROP_SLOTS = Object.freeze({
  chainChompGate: 22,
  grateDoor: 18,
  treeLeft: 23,
  treeRight: 24,
  signBack: 25,
  signFront: 26,
  warpMarker: 27,
});
export const WARP_MARKER = Object.freeze({ color: [0, 220, 255], widthRaw: 32, heightRaw: 48, shape: 'billboard-quad' });
export const GRATE_HALF_WIDTH_SM64 = 320;
export const SIGN_GEO_SCALE_SOURCE = 16384; // 0.25 fixed point

const PACKAGE_MAGIC = 'BPRP';
const PACKAGE_VERSION = 1;

const EXPECTED_PLACEMENT_COUNTS = Object.freeze({
  BUBBLE_TREE: 17,
  SIGNPOST: 13,
  WARP_NODE: 5,
  CHAIN_CHOMP_GATE: 1,
  GRATE: 1,
});

const TREE_ASSETS = Object.freeze({
  left: 'actors/tree/tree_left_side.rgba16.png',
  right: 'actors/tree/tree_right_side.rgba16.png',
});
const SIGN_ASSETS = Object.freeze({
  back: 'actors/wooden_signpost/wooden_signpost_back.rgba16.png',
  front: 'actors/wooden_signpost/wooden_signpost_front.rgba16.png',
});

function sourceYawToByte(deg) {
  return Math.round((deg * 256) / 360) & 255;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function int16(value, label) {
  if (!Number.isInteger(value) || value < -32768 || value > 32767) {
    throw new Error(`${label} out of i16 range: ${value}`);
  }
  return value;
}

function byte(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new Error(`${label} out of u8 range: ${value}`);
  }
  return value;
}

function writeU16LE(buf, off, value) {
  buf[off] = value & 255;
  buf[off + 1] = (value >> 8) & 255;
}

function writeI16LE(buf, off, value, label) {
  int16(value, label);
  const v = value & 0xffff;
  buf[off] = v & 255;
  buf[off + 1] = (v >> 8) & 255;
}

function boundsFromVertices(vertices, label) {
  if (!vertices.length) throw new Error(`No vertices for ${label}`);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const v of vertices) {
    if (v.x < min[0]) min[0] = v.x;
    if (v.y < min[1]) min[1] = v.y;
    if (v.z < min[2]) min[2] = v.z;
    if (v.x > max[0]) max[0] = v.x;
    if (v.y > max[1]) max[1] = v.y;
    if (v.z > max[2]) max[2] = v.z;
  }
  return { min, max };
}

// Derives the two SM64 child halves of the openable grate from its manifest
// placement, matching grill_door.inc.c / obj_translate_local:
//   local dx -> world x' = x + cos(yaw)*dx, z' = z - sin(yaw)*dx
//   first child (dx=+halfWidth) has yaw + 180, second (dx=-halfWidth) keeps parent yaw.
export function deriveGrateHalves(gratePlacement) {
  if (!gratePlacement || typeof gratePlacement !== 'object') {
    throw new Error('deriveGrateHalves requires a GRATE placement object');
  }
  if (gratePlacement.typeKey !== 'GRATE') {
    throw new Error(`deriveGrateHalves expects typeKey GRATE, got ${gratePlacement.typeKey}`);
  }
  const pos = gratePlacement.positionSm64;
  if (!Array.isArray(pos) || pos.length !== 3 || !pos.every(isFiniteNumber)) {
    throw new Error('GRATE placement is missing numeric positionSm64 [x,y,z]');
  }
  if (!isFiniteNumber(gratePlacement.sourceYawDegrees)) {
    throw new Error('GRATE placement is missing numeric sourceYawDegrees');
  }
  const [px, py, pz] = pos;
  const parentYawDeg = gratePlacement.sourceYawDegrees;
  const yawRad = (parentYawDeg * Math.PI) / 180;
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  const half = GRATE_HALF_WIDTH_SM64;
  const specs = [
    { dx: half, yawDeg: parentYawDeg + 180 },
    { dx: -half, yawDeg: parentYawDeg },
  ];
  return specs.map(({ dx, yawDeg }) => {
    const x = px + c * dx;
    const y = py;
    const z = pz - s * dx;
    const xRaw = quantizeMirroredXQ88(x);
    const yRaw = quantizeQ88(y);
    const zRaw = quantizeQ88(z);
    const yawByte = mirrorYawByte(sourceYawToByte(yawDeg));
    return {
      xRaw,
      yRaw,
      zRaw,
      yawByte,
      sourceSm64: [x, y, z],
      sourceYawDegrees: yawDeg,
    };
  });
}

function extractPlacement(placement, label) {
  const raw = placement?.positionRawQ88;
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every(Number.isInteger)) {
    throw new Error(`${label} placement is missing integer positionRawQ88 [x,y,z]`);
  }
  return {
    placementIndex: placement.index,
    xRaw: raw[0],
    yRaw: raw[1],
    zRaw: raw[2],
    yawByte: byte(placement.yawByte, `${label} placement yawByte`),
  };
}

function selectPlacements(placements, typeKey) {
  if (!Array.isArray(placements)) {
    throw new Error('mapManifest.placements must be an array');
  }
  const expected = EXPECTED_PLACEMENT_COUNTS[typeKey];
  const selected = placements.filter((p) => p && p.typeKey === typeKey);
  if (selected.length !== expected) {
    throw new Error(`mapManifest placements: expected ${expected} ${typeKey} placement(s), found ${selected.length}`);
  }
  for (const p of selected) {
    if (!Number.isInteger(p.index)) {
      throw new Error(`${typeKey} placement is missing integer index`);
    }
  }
  selected.sort((a, b) => a.index - b.index);
  return selected;
}

function resolveMapManifest(mapManifest) {
  if (mapManifest == null) {
    throw new Error('loadPropAssets requires options.mapManifest (frozen bobomb_map.manifest.json object or path)');
  }
  if (typeof mapManifest === 'string') {
    if (!fs.existsSync(mapManifest)) {
      throw new Error(`Map manifest not found: ${mapManifest}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(mapManifest, 'utf8'));
    } catch (err) {
      throw new Error(`Failed to parse map manifest ${mapManifest}: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object') throw new Error(`Invalid map manifest JSON: ${mapManifest}`);
    return parsed;
  }
  if (typeof mapManifest !== 'object') {
    throw new Error('options.mapManifest must be a manifest object or path');
  }
  return mapManifest;
}

function assertFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`${label} not found: ${filePath}`);
  }
}

function buildPropTables(manifest) {
  const bubbleTreesPlacements = selectPlacements(manifest.placements, 'BUBBLE_TREE');
  const signpostPlacements = selectPlacements(manifest.placements, 'SIGNPOST');
  const warpPlacements = selectPlacements(manifest.placements, 'WARP_NODE');
  const chainChompPlacements = selectPlacements(manifest.placements, 'CHAIN_CHOMP_GATE');
  const gratePlacements = selectPlacements(manifest.placements, 'GRATE');

  // Bubble trees: 17 x 6-byte (x,y,z i16 LE) records.
  const bubbleTreesData = new Uint8Array(bubbleTreesPlacements.length * 6);
  const bubbleTrees = bubbleTreesPlacements.map((p, i) => {
    const rec = extractPlacement(p, 'BUBBLE_TREE');
    const off = i * 6;
    writeI16LE(bubbleTreesData, off + 0, rec.xRaw, `BUBBLE_TREE[${i}].xRaw`);
    writeI16LE(bubbleTreesData, off + 2, rec.yRaw, `BUBBLE_TREE[${i}].yRaw`);
    writeI16LE(bubbleTreesData, off + 4, rec.zRaw, `BUBBLE_TREE[${i}].zRaw`);
    return {
      placementIndex: rec.placementIndex,
      xRaw: rec.xRaw,
      yRaw: rec.yRaw,
      zRaw: rec.zRaw,
    };
  });

  // Signposts: 13 x 8-byte (x,y,z i16 LE + yawByte u8 + reserved u8 0).
  const signpostsData = new Uint8Array(signpostPlacements.length * 8);
  const signposts = signpostPlacements.map((p, i) => {
    const rec = extractPlacement(p, 'SIGNPOST');
    const off = i * 8;
    writeI16LE(signpostsData, off + 0, rec.xRaw, `SIGNPOST[${i}].xRaw`);
    writeI16LE(signpostsData, off + 2, rec.yRaw, `SIGNPOST[${i}].yRaw`);
    writeI16LE(signpostsData, off + 4, rec.zRaw, `SIGNPOST[${i}].zRaw`);
    writeU16LE(signpostsData, off + 6, rec.yawByte);
    signpostsData[off + 7] = 0;
    return {
      placementIndex: rec.placementIndex,
      xRaw: rec.xRaw,
      yRaw: rec.yRaw,
      zRaw: rec.zRaw,
      yawByte: rec.yawByte,
    };
  });

  // Warps: 5 x 6-byte (x,y,z i16 LE), with node names resolved from spawnTable.warps.
  const spawnWarps = Array.isArray(manifest.spawnTable?.warps) ? manifest.spawnTable.warps : [];
  const warpById = new Map();
  for (const w of spawnWarps) {
    if (w && Number.isInteger(w.id)) warpById.set(w.id, w);
  }
  const warpsData = new Uint8Array(warpPlacements.length * 6);
  const warps = warpPlacements.map((p, i) => {
    const rec = extractPlacement(p, 'WARP_NODE');
    if (!Number.isInteger(p.param)) {
      throw new Error(`WARP_NODE placement ${p.index} is missing integer param`);
    }
    const off = i * 6;
    writeI16LE(warpsData, off + 0, rec.xRaw, `WARP_NODE[${i}].xRaw`);
    writeI16LE(warpsData, off + 2, rec.yRaw, `WARP_NODE[${i}].yRaw`);
    writeI16LE(warpsData, off + 4, rec.zRaw, `WARP_NODE[${i}].zRaw`);
    const warpDef = warpById.get(p.param) || null;
    const nodeName = warpDef ? (warpDef.idName ?? warpDef.name ?? null) : null;
    return {
      placementIndex: rec.placementIndex,
      param: p.param,
      nodeName,
      xRaw: rec.xRaw,
      yRaw: rec.yRaw,
      zRaw: rec.zRaw,
      yawByte: rec.yawByte,
    };
  });

  // Chain chomp gate: 1 x 8-byte (x,y,z i16 LE + yawByte u8 + reserved u8 0).
  const chainChompPlacement = extractPlacement(chainChompPlacements[0], 'CHAIN_CHOMP_GATE');
  const chainChompGateData = new Uint8Array(8);
  writeI16LE(chainChompGateData, 0, chainChompPlacement.xRaw, 'CHAIN_CHOMP_GATE.xRaw');
  writeI16LE(chainChompGateData, 2, chainChompPlacement.yRaw, 'CHAIN_CHOMP_GATE.yRaw');
  writeI16LE(chainChompGateData, 4, chainChompPlacement.zRaw, 'CHAIN_CHOMP_GATE.zRaw');
  chainChompGateData[6] = chainChompPlacement.yawByte;
  chainChompGateData[7] = 0;

  // Grate halves: 2 x 8-byte (x,y,z i16 LE + yawByte u8 + reserved u8 0).
  const grateParentPlacement = gratePlacements[0];
  const grateParent = extractPlacement(grateParentPlacement, 'GRATE');
  const grateHalves = deriveGrateHalves(grateParentPlacement);
  if (grateHalves.length !== 2) throw new Error(`deriveGrateHalves returned ${grateHalves.length} halves`);
  const grateHalvesData = new Uint8Array(grateHalves.length * 8);
  grateHalves.forEach((h, i) => {
    const off = i * 8;
    writeI16LE(grateHalvesData, off + 0, h.xRaw, `GRATE half[${i}].xRaw`);
    writeI16LE(grateHalvesData, off + 2, h.yRaw, `GRATE half[${i}].yRaw`);
    writeI16LE(grateHalvesData, off + 4, h.zRaw, `GRATE half[${i}].zRaw`);
    grateHalvesData[off + 6] = byte(h.yawByte, `GRATE half[${i}].yawByte`);
    grateHalvesData[off + 7] = 0;
  });

  return {
    tables: [
      { name: 'bubbleTrees', recordBytes: 6, count: bubbleTrees.length, data: bubbleTreesData },
      { name: 'signposts', recordBytes: 8, count: signposts.length, data: signpostsData },
      { name: 'warps', recordBytes: 6, count: warps.length, data: warpsData },
      { name: 'chainChompGate', recordBytes: 8, count: 1, data: chainChompGateData },
      { name: 'grateHalves', recordBytes: 8, count: grateHalves.length, data: grateHalvesData },
    ],
    props: {
      bubbleTrees: {
        count: bubbleTrees.length,
        typeKey: 'BUBBLE_TREE',
        runtimeSlots: [PROP_SLOTS.treeLeft, PROP_SLOTS.treeRight],
        placements: bubbleTrees,
      },
      signposts: {
        count: signposts.length,
        typeKey: 'SIGNPOST',
        runtimeSlots: [PROP_SLOTS.signBack, PROP_SLOTS.signFront],
        geoScaleSource: SIGN_GEO_SCALE_SOURCE,
        geoScaleFactor: SIGN_GEO_SCALE_SOURCE / 65536,
        scale16: 64,
        placements: signposts,
      },
      warps: {
        count: warps.length,
        typeKey: 'WARP_NODE',
        runtimeSlot: PROP_SLOTS.warpMarker,
        placements: warps,
      },
      chainChompGate: {
        runtimeSlot: PROP_SLOTS.chainChompGate,
        mapSlot: 17,
        placement: chainChompPlacement,
      },
      grateDoor: {
        runtimeSlot: PROP_SLOTS.grateDoor,
        mapSlot: 18,
        halfWidthSm64: GRATE_HALF_WIDTH_SM64,
        parent: grateParent,
        halves: grateHalves,
      },
      warpMarker: WARP_MARKER,
    },
  };
}

function buildPackageBank(geometryPayload, tableDefs) {
  let cursor = PROP_PACKAGE_HEADER_BYTES + geometryPayload.length;
  const geometryEnd = cursor;
  const geometry = {
    offset: PROP_PACKAGE_HEADER_BYTES,
    bytes: geometryPayload.length,
    endOffset: geometryEnd,
    sha256: sha256(geometryPayload),
  };

  const tableLayouts = [];
  for (const def of tableDefs) {
    cursor = align2(cursor);
    const offset = cursor;
    const bytes = def.data.length;
    if (bytes !== def.recordBytes * def.count) {
      throw new Error(`Prop table ${def.name} byte length ${bytes} != ${def.recordBytes} * ${def.count}`);
    }
    const endOffset = offset + bytes;
    tableLayouts.push({
      name: def.name,
      offset,
      recordBytes: def.recordBytes,
      count: def.count,
      bytes,
      endOffset,
      sha256: sha256(def.data),
      data: def.data,
    });
    cursor = endOffset;
  }

  const totalBytes = cursor;
  if (totalBytes > 65536) {
    throw new Error(`Prop package bank ${totalBytes} exceeds 65536 bytes`);
  }
  const packageBank = new Uint8Array(totalBytes);
  packageBank[0] = 0x42; // B
  packageBank[1] = 0x50; // P
  packageBank[2] = 0x52; // R
  packageBank[3] = 0x50; // P
  writeU16LE(packageBank, 4, PACKAGE_VERSION);
  writeU16LE(packageBank, 6, 0);
  packageBank.set(geometryPayload, geometry.offset);
  for (const t of tableLayouts) {
    packageBank.set(t.data, t.offset);
  }

  const tables = {};
  for (const t of tableLayouts) {
    tables[t.name] = {
      offset: t.offset,
      recordBytes: t.recordBytes,
      count: t.count,
      bytes: t.bytes,
      endOffset: t.endOffset,
      sha256: t.sha256,
    };
  }

  return {
    packageBank,
    packageLayout: {
      headerBytes: PROP_PACKAGE_HEADER_BYTES,
      magic: PACKAGE_MAGIC,
      version: PACKAGE_VERSION,
      geometry,
      tables,
      totalBytes,
    },
  };
}

export function loadPropAssets(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new Error('loadPropAssets requires an options object');
  }
  const manifest = resolveMapManifest(options.mapManifest);
  if (!Array.isArray(manifest.placements)) {
    throw new Error('mapManifest is missing placements array');
  }

  const decompDir = path.resolve(options.decompDir || DEFAULT_DECOMP);
  if (!fs.existsSync(decompDir) || !fs.statSync(decompDir).isDirectory()) {
    throw new Error(`SM64 decomp directory not found: ${decompDir}`);
  }
  const romPath = path.resolve(options.romPath || path.join(decompDir, 'Super Mario 64 (USA).z64'));
  assertFile(romPath, 'SM64 ROM');

  const assetsPath = path.join(decompDir, 'assets.json');
  assertFile(assetsPath, 'SM64 assets.json');

  const treeModelFile = path.join(decompDir, 'actors', 'tree', 'model.inc.c');
  const treeGeoFile = path.join(decompDir, 'actors', 'tree', 'geo.inc.c');
  const signModelFile = path.join(decompDir, 'actors', 'wooden_signpost', 'model.inc.c');
  const signGeoFile = path.join(decompDir, 'actors', 'wooden_signpost', 'geo.inc.c');
  assertFile(treeModelFile, 'Tree model source');
  assertFile(treeGeoFile, 'Tree geo source');
  assertFile(signModelFile, 'Signpost model source');
  assertFile(signGeoFile, 'Signpost geo source');

  const treeGeoBranch = 'bubbly_tree_geo';
  const signGeoBranch = 'wooden_signpost_geo';

  const rom = fs.readFileSync(romPath);
  const romInfo = verifyRom(rom);
  const romSha1 = romInfo.sha1;

  const { file: assetsFile, assets } = parseAssetsJson(decompDir);
  const getMio0 = loadMio0Cache(rom);

  const textureIncludes = new Map();
  for (const file of [treeModelFile, signModelFile]) {
    for (const [symbol, asset] of parseTextureIncludes(fs.readFileSync(file, 'utf8'))) {
      if (textureIncludes.has(symbol) && textureIncludes.get(symbol) !== asset) {
        throw new Error(`Conflicting texture include for ${symbol}: ${textureIncludes.get(symbol)} vs ${asset}`);
      }
      textureIncludes.set(symbol, asset);
    }
  }

  const inputs = {
    decompDir,
    rom,
    assets,
    getMio0,
    textureIncludes,
    textureCache: new Map(),
    genericTextures: {
      symbolPattern: /^generic_0900([0-9A-Fa-f]{4})$/,
      assetPrefix: 'textures/generic/bob_textures',
    },
  };

  const treeData = readModelFromFiles('bubbly_tree', {
    modelFiles: [treeModelFile],
    geoFile: treeGeoFile,
    geoBranch: treeGeoBranch,
  });
  const signData = readModelFromFiles('wooden_signpost', {
    modelFiles: [signModelFile],
    geoFile: signGeoFile,
    geoBranch: signGeoBranch,
  });

  const modelsWithDraws = [
    { name: 'bubbly_tree', collected: treeData.collected },
    { name: 'wooden_signpost', collected: signData.collected },
  ];

  collectExcludedMaterialInfo(modelsWithDraws, inputs);
  const modelGroups = assignSlots(modelsWithDraws, inputs);
  const treeModelGroup = modelGroups.find((m) => m.name === 'bubbly_tree');
  const signModelGroup = modelGroups.find((m) => m.name === 'wooden_signpost');
  if (!treeModelGroup || !signModelGroup) {
    throw new Error('Failed to build material groups for tree/signpost models');
  }
  if (treeModelGroup.groups.length !== 2) {
    throw new Error(`Expected 2 tree material groups, found ${treeModelGroup.groups.length}`);
  }
  if (signModelGroup.groups.length !== 2) {
    throw new Error(`Expected 2 signpost material groups, found ${signModelGroup.groups.length}`);
  }

  const allGroups = [...treeModelGroup.groups, ...signModelGroup.groups];
  if (allGroups.length !== 4) {
    throw new Error(`Expected 4 prop material groups total, found ${allGroups.length}`);
  }

  const textureResult = buildTextureModels(allGroups, inputs);
  if (textureResult.textureManifest.length !== 4) {
    throw new Error(`Expected 4 prop texture blocks, found ${textureResult.textureManifest.length}`);
  }
  if (textureResult.bank0.length > 65536) {
    throw new Error(`Prop texture bank ${textureResult.bank0.length} exceeds 65536 bytes`);
  }

  // Map every material group to its resolved asset key and verify the four
  // expected prop textures are present exactly once each.
  const groupByAsset = new Map();
  for (const group of allGroups) {
    const info = textureResult.materialTextureInfo.get(group.key);
    if (!info) throw new Error(`No resolved texture info for material group ${group.key}`);
    if (groupByAsset.has(info.assetKey)) {
      throw new Error(`Duplicate material group for texture asset ${info.assetKey}`);
    }
    groupByAsset.set(info.assetKey, group);
  }
  const expectedAssets = [
    TREE_ASSETS.left,
    TREE_ASSETS.right,
    SIGN_ASSETS.back,
    SIGN_ASSETS.front,
  ];
  for (const asset of expectedAssets) {
    if (!groupByAsset.has(asset)) throw new Error(`Missing expected prop texture asset: ${asset}`);
  }
  for (const asset of groupByAsset.keys()) {
    if (!expectedAssets.includes(asset)) throw new Error(`Unexpected prop texture asset: ${asset}`);
  }
  if (groupByAsset.size !== expectedAssets.length) {
    throw new Error(`Expected ${expectedAssets.length} prop texture assets, found ${groupByAsset.size}`);
  }

  const textureManifest = textureResult.textureManifest.map((block) => {
    const group = groupByAsset.get(block.asset);
    const symbol = group
      ? group.draws[0].state.texSymbol
      : (block.symbols && block.symbols.length ? block.symbols[0] : null);
    return { ...block, symbol };
  });
  const manifestAssetSet = new Set(textureManifest.map((t) => t.asset));
  for (const asset of expectedAssets) {
    if (!manifestAssetSet.has(asset)) throw new Error(`Texture manifest missing asset ${asset}`);
  }

  // Validate texture bank layout and blocks (parse via AssetCore).
  const textureBank = textureResult.bank0;
  let expectedOffset = 0;
  for (const block of textureManifest) {
    if (block.offset !== expectedOffset) {
      throw new Error(`Texture block ${block.asset} offset ${block.offset} != expected ${expectedOffset}`);
    }
    const slice = textureBank.subarray(block.offset, block.offset + block.length);
    if (slice.length !== block.length) {
      throw new Error(`Texture block ${block.asset} extends past bank`);
    }
    const parsed = AssetCore.parseTexpolyBlock(slice, 0);
    if (!parsed.ok) {
      throw new Error(`Invalid packed texture block for ${block.asset}: ${parsed.error}`);
    }
    if (sha256(slice) !== block.blockSha256) {
      throw new Error(`Texture block hash mismatch for ${block.asset}`);
    }
    if (block.headerByte0 !== slice[0]) {
      throw new Error(`Texture block header byte mismatch for ${block.asset}`);
    }
    expectedOffset += block.length;
  }
  if (expectedOffset !== textureBank.length) {
    throw new Error(`Texture bank length ${textureBank.length} != summed block lengths ${expectedOffset}`);
  }
  const textureManifestByAsset = new Map(textureManifest.map((t) => [t.asset, t]));

  // Slot order is fixed: treeLeft, treeRight, signBack, signFront.
  const slotDefs = [
    { key: 'treeLeft', runtimeSlot: PROP_SLOTS.treeLeft, asset: TREE_ASSETS.left, model: treeGeoBranch, modelName: 'bubbly_tree' },
    { key: 'treeRight', runtimeSlot: PROP_SLOTS.treeRight, asset: TREE_ASSETS.right, model: treeGeoBranch, modelName: 'bubbly_tree' },
    { key: 'signBack', runtimeSlot: PROP_SLOTS.signBack, asset: SIGN_ASSETS.back, model: signGeoBranch, modelName: 'wooden_signpost' },
    { key: 'signFront', runtimeSlot: PROP_SLOTS.signFront, asset: SIGN_ASSETS.front, model: signGeoBranch, modelName: 'wooden_signpost' },
  ];

  const slotGroups = [];
  for (const def of slotDefs) {
    const group = groupByAsset.get(def.asset);
    const texInfo = textureResult.materialTextureInfo.get(group.key);
    const geometry = buildSlotGeometry(group, texInfo, { mirrorX: true });
    if (def.key === 'treeLeft' || def.key === 'treeRight') {
      // The engine BILLB orientation draws an upright billboard whose front
      // face follows the unmirrored source winding. Mirroring X for v2 world
      // handedness flips the single-triangle tree card to its back face under
      // BILLB, so reverse the triangle winding (and matching UV corners) once;
      // this keeps one triangle per tree half and makes the card face the
      // camera. The texture image stays attached to its source vertices.
      for (const tri of geometry.triangles) {
        const tmp = tri.indices[1];
        tri.indices[1] = tri.indices[2];
        tri.indices[2] = tmp;
      }
      for (let i = 0; i + 5 < geometry.uvs.length; i += 6) {
        const u1 = geometry.uvs[i + 2], v1 = geometry.uvs[i + 3];
        geometry.uvs[i + 2] = geometry.uvs[i + 4];
        geometry.uvs[i + 3] = geometry.uvs[i + 5];
        geometry.uvs[i + 4] = u1;
        geometry.uvs[i + 5] = v1;
      }
    }
    group.geometry = geometry;
    slotGroups.push(group);
  }

  const layoutList = slotGroups.map(() => ({}));
  const geometryPayload = packGeometryPayload(slotGroups, layoutList);
  if (geometryPayload.length > 65536) {
    throw new Error(`Prop geometry payload ${geometryPayload.length} exceeds 65536 bytes`);
  }

  const slots = {};
  for (let i = 0; i < slotDefs.length; i++) {
    const def = slotDefs[i];
    const group = slotGroups[i];
    const geom = group.geometry;
    const layout = layoutList[i];
    const texInfo = textureResult.materialTextureInfo.get(group.key);
    const block = textureManifestByAsset.get(def.asset);
    if (!block) throw new Error(`Missing texture manifest block for ${def.asset}`);
    if (block.offset !== texInfo.blockOffset) {
      throw new Error(`Texture offset mismatch for ${def.asset}: ${block.offset} vs ${texInfo.blockOffset}`);
    }
    layout.vertexBytes = geom.vertices.length * 6;
    const symbol = group.draws[0].state.texSymbol;
    slots[def.key] = {
      runtimeSlot: def.runtimeSlot,
      model: def.model,
      modelName: def.modelName,
      key: group.key,
      asset: def.asset,
      symbol,
      vertexCount: geom.vertices.length,
      triangleCount: geom.triangles.length,
      sourceTriangles: geom.sourceTriangles,
      vertexBytes: layout.vertexBytes,
      triangleBytes: layout.triangleBytes,
      uvBytes: layout.uvBytes,
      addresses: {
        vertexOffset: layout.vertexOffset,
        triangleOffset: layout.triangleOffset,
        uvOffset: layout.uvOffset,
        vertexBytes: layout.vertexBytes,
        triangleBytes: layout.triangleBytes,
        uvBytes: layout.uvBytes,
        endOffset: layout.endOffset,
      },
      texture: {
        bank: PROP_TEXTURE_BANK,
        offset: block.offset,
        length: block.length,
        asset: block.asset,
        width: block.width,
        height: block.height,
        format: block.format,
        colorKey: block.colorKey,
      },
      boundsRaw: boundsFromVertices(geom.vertices, def.key),
    };
  }

  const { tables, props } = buildPropTables(manifest);
  const { packageBank, packageLayout } = buildPackageBank(geometryPayload, tables);

  return {
    schema: 'bssembler-bobomb-actor-props',
    version: 1,
    sources: {
      romSha1,
      assetsFile,
      tree: {
        modelFile: treeModelFile,
        geoFile: treeGeoFile,
        geoBranch: treeGeoBranch,
      },
      signpost: {
        modelFile: signModelFile,
        geoFile: signGeoFile,
        geoBranch: signGeoBranch,
        geoScaleSource: SIGN_GEO_SCALE_SOURCE,
        geoScaleFactor: SIGN_GEO_SCALE_SOURCE / 65536,
        scale16: 64,
      },
    },
    textureBank,
    textureManifest,
    slots,
    geometryPayload,
    packageBank,
    packageLayout,
    props,
  };
}
