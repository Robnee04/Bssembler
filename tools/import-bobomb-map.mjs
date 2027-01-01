#!/usr/bin/env node
/* Bob-omb Battlefield map importer (thin profile/CLI).
 *
 * The generic SM64 asset, decomp parser, encoder, geometry and manifest helpers
 * live under tools/sm64/. The Bob-omb Battlefield profile (world metadata,
 * placement/collision/spawn export, Stage 6 WIP and manifest assembly) lives in
 * tools/sm64/profiles/bobomb.mjs and is re-exported here for compatibility with
 * existing tests and scripts.
 *
 * Usage:
 *   node tools/import-bobomb-map.mjs [--out dir] [--decomp dir] [--rom file]
 *                                    [--no-props] [--quiet]
 */
'use strict';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DECOMP,
  DEFAULT_OUT,
  generateBobombMap,
} from './sm64/profiles/bobomb.mjs';

export {
  DEFAULT_DECOMP,
  DEFAULT_ROM,
  DEFAULT_OUT,
  MAP_MODEL,
  PROP_MODELS,
  OBJECT_TYPES,
  OBJECT_TYPE_BY_ID,
  OBJECT_TYPE_BY_KEY,
  MARKER_CAMERA,
  PLAY_BUMP_BYTES,
  PLAY_COLLISION_DATASET_IDS,
  PLAY_CONTROLS,
  PLAY_TELEMETRY_FIELDS,
  PLAYER_PLACEHOLDER_MESH,
  COLLISION_PROBE_CASES,
  DEFAULT_CAMERA,
  SPAWN_CAMERA,
  parseMapPropPlacements,
  transformPlacementVertex,
  generateBobombMap,
} from './sm64/profiles/bobomb.mjs';

export {
  EXPECTED_ROM_SHA1,
  EXPECTED_ROM_SIZE,
  RAM_ROWS,
  RAM_BYTES,
  RUNTIME_RESERVE_BYTES,
  MAX_SLOTS,
  ROM_BANK_SIZE,
  COLLISION_MAGIC,
  COLLISION_VERSION,
  COLLISION_TRAILER,
  COLLISION_HEADER_BYTES,
  COLLISION_DIR_ENTRY_BYTES,
  COLLISION_VERTEX_BYTES,
  COLLISION_TRIANGLE_BYTES,
  COLLISION_QUANTIZATION,
  COLLISION_FLAGS,
  COLLISION_GRID,
  SPAWN_MAGIC,
  SPAWN_VERSION,
  SPAWN_TRAILER,
  SPAWN_HEADER_BYTES,
  SPAWN_RECORD_BYTES,
  SPAWN_RECORD_FIELDS,
  SKYBOX_TILE_SIZE,
  SKYBOX_TILE_COLS,
  SKYBOX_TILE_ROWS,
  SKYBOX_UNIQUE_TILES,
  SKYBOX_TEXTURE_BYTES,
  SKYBOX_POINTER_ENTRIES,
  SKYBOX_POINTER_BYTES,
  SKYBOX_SKY_ROWS,
} from './sm64/constants.mjs';

export {
  stripComments,
  decodePngBytes,
  decompressMio0,
  getAssetBytes,
  decodeRgba16,
  decodeIa16,
  decodeTexture,
  extractSkyboxImage,
  sm64FogToBssembler,
  packTexture8bpp,
  parseVtxArray,
  parseSurfaceTerrainDefines,
  parseCollisionSource,
  buildCollisionPackage,
  decodeCollisionPackage,
  buildSpawnPackage,
  decodeSpawnPackage,
  projectSm64Point,
  verifyRom,
  loadMio0Cache,
  parseAssetsJson,
  parseGeoDisplayLists,
  parseTextureIncludes,
  parseModelSource,
  parseGfxCalls,
  parseCallLine,
  evalCInteger,
  makeIntegerResolver,
  parseDefineMacros,
  parseEnumConstants,
  parseMacroPresetTable,
  readModelFromFiles,
  collectModelDraws,
  collectExcludedMaterialInfo,
  assignSlots,
  buildSlotGeometry,
  packGeometryPayload,
  buildTextureModels,
  buildModelSummary,
  resolveTextureSymbol,
  cameraView,
  buildStaticRenderScript,
  buildBudgetReport,
  buildLimitsReport,
  makeProgramRecord,
  assetSourceHashes,
  sha256,
  sha1,
  align2,
  align256,
  formatAddr,
} from './sm64/index.mjs';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') opts.outDir = argv[++i];
    else if (arg === '--decomp') opts.decompDir = argv[++i];
    else if (arg === '--rom') opts.romPath = argv[++i];
    else if (arg === '--no-props') opts.includeProps = false;
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage: node tools/import-bobomb-map.mjs [options]

Options:
  --out <dir>      output directory (default: ${DEFAULT_OUT})
  --decomp <dir>   SM64 decomp root (default: ${DEFAULT_DECOMP})
  --rom <file>     supplied US ROM (default: <decomp>/Super Mario 64 (USA).z64)
  --no-props       skip chain_chomp_gate/grate_door/seesaw_platform prop models
  --quiet          print less
`);
    } else {
      await generateBobombMap(opts);
    }
  } catch (err) {
    console.error('import-bobomb-map failed: ' + (err && err.message ? err.message : err));
    if (process.env.DEBUG) console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}
