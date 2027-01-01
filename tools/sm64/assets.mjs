// SM64 ROM asset layer: verification, assets.json, MIO0, RGBA16/IA16, skybox, fog.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { sha256, sha1, readText, readU32BE, fs } from './util.mjs';
import {
  EXPECTED_ROM_SHA1,
  EXPECTED_ROM_SIZE,
  SKYBOX_TILE_SIZE,
  SKYBOX_TILE_COLS,
  SKYBOX_TILE_ROWS,
  SKYBOX_TEXTURE_BYTES,
  SKYBOX_POINTER_BYTES,
  SKYBOX_SKY_ROWS,
} from './constants.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));

function decodePngBytes() {
  throw new Error('PNG decoding is intentionally not used; importer decodes ROM textures directly');
}

// ------------------------------------------------------------- MIO0 and assets

function decompressMio0(rom, base) {
  if (base < 0 || base + 16 > rom.length) throw new Error('MIO0 header out of range at ' + base);
  if (rom.toString('ascii', base, base + 4) !== 'MIO0') {
    throw new Error('Missing MIO0 magic at ROM offset ' + base);
  }
  const destSize = readU32BE(rom, base + 4);
  const compOffset = base + readU32BE(rom, base + 8);
  const uncompOffset = base + readU32BE(rom, base + 12);
  const out = Buffer.alloc(destSize);
  let outPos = 0;
  let flagPos = base + 16;
  let compPos = compOffset;
  let uncompPos = uncompOffset;
  let flags = 0;
  let bitsLeft = 0;
  while (outPos < destSize) {
    if (bitsLeft === 0) {
      if (flagPos + 4 > rom.length) throw new Error('MIO0 flags out of range at ' + flagPos);
      flags = readU32BE(rom, flagPos);
      flagPos += 4;
      bitsLeft = 32;
    }
    const literal = (flags & 0x80000000) !== 0;
    flags = (flags << 1) >>> 0;
    bitsLeft--;
    if (literal) {
      if (uncompPos >= rom.length) throw new Error('MIO0 literal past end of ROM');
      out[outPos++] = rom[uncompPos++];
    } else {
      if (compPos + 2 > rom.length) throw new Error('MIO0 backref past end of ROM');
      const b0 = rom[compPos++];
      const b1 = rom[compPos++];
      const len = (b0 >> 4) + 3;
      const dist = (((b0 & 0x0f) << 8) | b1) + 1;
      if (dist > outPos) throw new Error('MIO0 invalid backref distance ' + dist + ' at ' + outPos);
      for (let i = 0; i < len && outPos < destSize; i++) {
        out[outPos] = out[outPos - dist];
        outPos++;
      }
    }
  }
  return out;
}

function getAssetBytes(rom, assets, assetKey, getMio0) {
  const entry = assets[assetKey];
  if (!entry) throw new Error('Asset not in assets.json: ' + assetKey);
  const [width, height, size, positions] = entry;
  const pos = positions && positions.us;
  if (!Array.isArray(pos) || pos.length === 0) throw new Error('No US ROM position for ' + assetKey);
  let raw;
  if (pos.length === 1) {
    const off = pos[0];
    raw = rom.subarray(off, off + size);
  } else {
    const mio0Base = pos[0];
    const inner = pos[pos.length - 1];
    const image = getMio0(mio0Base);
    if (inner < 0 || inner + size > image.length) throw new Error('Asset slice out of range for ' + assetKey);
    raw = image.subarray(inner, inner + size);
  }
  if (raw.length !== size) throw new Error('Short ROM read for ' + assetKey + ' (expected ' + size + ', got ' + raw.length + ')');
  return { width, height, size, raw, positions: pos };
}

function decodeRgba16(raw, width, height) {
  const count = width * height;
  const out = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const b0 = raw[i * 2], b1 = raw[i * 2 + 1];
    const r5 = b0 >> 3;
    const g5 = ((b0 & 7) << 2) | (b1 >> 6);
    const b5 = (b1 >> 1) & 31;
    const a1 = b1 & 1;
    out[i * 4] = Math.floor((r5 * 255) / 31);
    out[i * 4 + 1] = Math.floor((g5 * 255) / 31);
    out[i * 4 + 2] = Math.floor((b5 * 255) / 31);
    out[i * 4 + 3] = a1 ? 255 : 0;
  }
  return out;
}

function decodeIa16(raw, width, height) {
  const count = width * height;
  const out = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const intensity = raw[i * 2];
    const alpha = raw[i * 2 + 1];
    out[i * 4] = intensity;
    out[i * 4 + 1] = intensity;
    out[i * 4 + 2] = intensity;
    out[i * 4 + 3] = alpha;
  }
  return out;
}

function decodeTexture(assetKey, assetBytes, format) {
  const { width, height, raw } = assetBytes;
  if (raw.length !== width * height * 2) {
    throw new Error('Texture byte size does not match ' + width + 'x' + height + 'x2 for ' + assetKey);
  }
  const rgba = /\.ia16\.png$/i.test(assetKey) || format === 'IA'
    ? decodeIa16(raw, width, height)
    : decodeRgba16(raw, width, height);
  return { width, height, rgba };
}

// ------------------------------------------------------- skybox + fog analysis

// Skybox assets use a different assets.json shape than textures: [size, positions]
// with no width/height. Their MIO0 image is 64 unique 32x32 RGBA16 tiles
// (8x8 atlas, top-down) followed by an 80-entry big-endian pointer table.
function extractSkyboxImage(assets, getMio0, assetKey) {
  const entry = assets[assetKey];
  if (!entry) throw new Error('Skybox asset not in assets.json: ' + assetKey);
  const [size, positions] = entry;
  const pos = positions && positions.us;
  if (!Array.isArray(pos) || pos.length < 2) throw new Error('No US MIO0 position for skybox ' + assetKey);
  const image = getMio0(pos[0]);
  const inner = pos[pos.length - 1];
  if (inner < 0 || inner + size > image.length) throw new Error('Skybox slice out of range for ' + assetKey);
  const raw = image.subarray(inner, inner + size);
  if (raw.length < SKYBOX_TEXTURE_BYTES + SKYBOX_POINTER_BYTES) {
    throw new Error(`Short skybox image for ${assetKey}: ${raw.length} bytes`);
  }
  const width = SKYBOX_TILE_COLS * SKYBOX_TILE_SIZE;
  const height = SKYBOX_TILE_ROWS * SKYBOX_TILE_SIZE;
  const textureRaw = raw.subarray(0, SKYBOX_TEXTURE_BYTES);
  const rgba = decodeRgba16(textureRaw, width, height);

  // Flat sky fallback: mean RGB of the sky half (tile rows 0-3; rows 4-7 are
  // the below-horizon ocean in the SM64 water skybox).
  const skyHeight = SKYBOX_SKY_ROWS.length * SKYBOX_TILE_SIZE;
  let sumR = 0, sumG = 0, sumB = 0, count = 0;
  const alphaValues = new Set();
  for (let y = 0; y < skyHeight; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      sumR += rgba[i];
      sumG += rgba[i + 1];
      sumB += rgba[i + 2];
      alphaValues.add(rgba[i + 3]);
      count++;
    }
  }
  const sampledRgb = [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)];
  return {
    asset: assetKey,
    width,
    height,
    tileCols: SKYBOX_TILE_COLS,
    tileRows: SKYBOX_TILE_ROWS,
    tileSize: SKYBOX_TILE_SIZE,
    assetBytes: raw.length,
    textureBytes: SKYBOX_TEXTURE_BYTES,
    pointerTableBytes: raw.length - SKYBOX_TEXTURE_BYTES,
    skyRows: [...SKYBOX_SKY_ROWS],
    skyTexels: count,
    skyAlphaValues: [...alphaValues].sort((a, b) => a - b),
    rawTextureSha256: sha256(textureRaw),
    decodedRgbaSha256: sha256(rgba),
    sampledRgb,
    sample: 'mean RGB of tile rows 0-3 (upper/sky half of the 8x8 water skybox atlas)',
    rgba,
  };
}

// Convert SM64's gsSPFogPosition(min, max) (0..1000 normalized N64 depth range)
// and camera near/far planes into distances, then to Bssembler world/Q8.8.
// N64 fog alpha = clamp(z_ndc * fm + fo, 0, 255), with
//   fm = 128000/(max-min), fo = (500-min)*256/(max-min)
// and z_ndc = (f+n)/(f-n) - 2fn/((f-n)*d) for positive view distance d.
function sm64FogToBssembler(near, far, camNear, camFar) {
  if (!(far > near)) throw new Error(`Invalid SM64 fog range ${near}..${far}`);
  if (!(camFar > camNear && camNear > 0)) throw new Error(`Invalid camera frustum ${camNear}..${camFar}`);
  const fm = 128000 / (far - near);
  const fo = ((500 - near) * 256) / (far - near);
  const ndcForAlpha = (alpha) => (alpha - fo) / fm;
  const distanceForNdc = (z) => {
    const denom = (camFar + camNear) - z * (camFar - camNear);
    if (denom <= 0) return camFar;
    return (2 * camFar * camNear) / denom;
  };
  const clampDistance = (d) => Math.min(camFar, Math.max(camNear, d));
  const startNdc = ndcForAlpha(0);
  const endNdc = ndcForAlpha(256);
  const startSm64 = clampDistance(distanceForNdc(startNdc));
  const endSm64 = clampDistance(distanceForNdc(endNdc));
  // Bssembler raw Q8.8 per SM64 unit = 0.5 (world = SM64 / 512, raw = world * 256).
  const startRawQ88 = Math.round(startSm64 * 0.5);
  const endRawQ88 = Math.round(endSm64 * 0.5);
  const round3 = (v) => Math.round(v * 1000) / 1000;
  return {
    sm64: {
      near,
      far,
      cameraNear: camNear,
      cameraFar: camFar,
      fm,
      fo,
      ndcStart: round3(startNdc),
      ndcEnd: round3(endNdc),
      startDistanceSm64: round3(startSm64),
      endDistanceSm64: round3(endSm64),
    },
    bssembler: {
      startRawQ88,
      endRawQ88,
      startWorld: startRawQ88 / 256,
      endWorld: endRawQ88 / 256,
      model: 'linear view-depth approximation of N64 screen-depth fog, from first fog to full fog',
    },
  };
}

export function loadMio0Cache(rom) {
  const cache = new Map();
  return (base) => {
    if (!cache.has(base)) cache.set(base, decompressMio0(rom, base));
    return cache.get(base);
  };
}

export function parseAssetsJson(decompDir) {
  const file = path.join(decompDir, 'assets.json');
  return { file, assets: JSON.parse(readText(file)) };
}

export function verifyRom(romBuf, options = {}) {
  const expectedSize = options.expectedSize ?? EXPECTED_ROM_SIZE;
  const expectedSha1 = options.expectedSha1 ?? EXPECTED_ROM_SHA1;
  if (romBuf.length !== expectedSize) {
    throw new Error(`Unexpected ROM size ${romBuf.length}; expected ${expectedSize} bytes`);
  }
  const romSha1 = sha1(romBuf);
  if (romSha1 !== expectedSha1) {
    throw new Error(`ROM SHA-1 ${romSha1} does not match supplied US ROM ${expectedSha1}`);
  }
  return {
    bytes: romBuf.length,
    sha1: romSha1,
    sha256: sha256(romBuf),
    expectedSha1,
    expectedSize,
    verified: true,
  };
}

export {
  AssetCore,
  decodePngBytes,
  decompressMio0,
  getAssetBytes,
  decodeRgba16,
  decodeIa16,
  decodeTexture,
  extractSkyboxImage,
  sm64FogToBssembler,
};
