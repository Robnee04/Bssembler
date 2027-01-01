// Punch-Out NES CHR ROM extraction: NES 2-bit tile decoding, global tile
// deduplication, contact-sheet PNG rendering and deterministic manifest.
//
// NES CHR tile format (8x8 pixels, 16 bytes, 2 bits per pixel):
//   bytes 0..7   : bitplane 0 (least-significant bit), byte y = pixel row y
//                  (row 0 = top row, row 7 = bottom row)
//   bytes 8..15  : bitplane 1 (most-significant bit), byte y = pixel row y
//   within a byte: bit 7 (0x80) is the leftmost pixel (x=0) and bit 0 (0x01)
//                  is the rightmost pixel (x=7)
//   color index  : index = plane0Bit + 2 * plane1Bit, range 0..3
// decoded layout: 64 bytes row-major, index = y * 8 + x.
//
// Deduplication uses the raw 16-byte tile content as identity (the decode /
// encode mapping is a lossless bijection, so raw content uniquely identifies
// a tile's 2-bit pixel pattern).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROM_IDENTITY } from './rom.mjs';
import { NES_PALETTE_HEX, nesColorRgb24 } from './palette.mjs';
import { encodePngRgba } from './png.mjs';

export const CHR_BANKS = 32;
export const TILES_PER_BANK = 256;
export const TILE_BYTES = 16;
export const CHR_BANK_BYTES = 4096;
export const TILE_WIDTH = 8;
export const TILE_HEIGHT = 8;
export const TILE_PIXELS = 64;
export const TILE_COLUMNS = 16;
export const TILE_ROWS = 16;
export const SHEET_SCALE = 2;
export const SHEET_WIDTH = TILE_COLUMNS * TILE_WIDTH * SHEET_SCALE; // 256
export const SHEET_HEIGHT = TILE_ROWS * TILE_HEIGHT * SHEET_SCALE; // 256

// Fixed 4-shade grayscale contact-sheet palette (NES master palette indexes):
// 0x0F black, 0x00 dark gray, 0x10 light gray, 0x30 white.
export const SHEET_PALETTE_INDEXES = Object.freeze([0x0f, 0x00, 0x10, 0x30]);

export const CHR_MANIFEST_SCHEMA = 'punchout-chr-manifest';
export const CHR_MANIFEST_VERSION = 1;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_CHR_OUT_DIR = path.join(ROOT, 'punchout-assets', 'chr');

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function toBytes(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError(`${label} must be a Buffer or Uint8Array`);
}

/**
 * Decode one 16-byte NES CHR tile into 64 color indexes (0..3), row-major.
 * See the file header for the exact bit/plane layout.
 */
export function decodeNesTile(tileBytes) {
  const bytes = toBytes(tileBytes, 'decodeNesTile input');
  if (bytes.length !== TILE_BYTES) {
    throw new RangeError(`NES CHR tile must be exactly ${TILE_BYTES} bytes, got ${bytes.length}`);
  }
  const pixels = new Uint8Array(TILE_PIXELS);
  for (let y = 0; y < TILE_HEIGHT; y++) {
    const plane0 = bytes[y];
    const plane1 = bytes[TILE_HEIGHT + y];
    const rowOffset = y * TILE_WIDTH;
    for (let x = 0; x < TILE_WIDTH; x++) {
      const bit = 1 << (7 - x);
      const p0 = (plane0 & bit) ? 1 : 0;
      const p1 = (plane1 & bit) ? 1 : 0;
      pixels[rowOffset + x] = p0 + (p1 << 1);
    }
  }
  return pixels;
}

/**
 * Encode 64 color indexes (0..3, row-major) back into the 16-byte NES CHR
 * tile representation. Inverse of decodeNesTile.
 */
export function encodeNesTile(pixels) {
  const values = toBytes(pixels, 'encodeNesTile input');
  if (values.length !== TILE_PIXELS) {
    throw new RangeError(`Decoded tile must be exactly ${TILE_PIXELS} pixels, got ${values.length}`);
  }
  const out = Buffer.alloc(TILE_BYTES);
  for (let y = 0; y < TILE_HEIGHT; y++) {
    let plane0 = 0;
    let plane1 = 0;
    const rowOffset = y * TILE_WIDTH;
    for (let x = 0; x < TILE_WIDTH; x++) {
      const value = values[rowOffset + x];
      if (value > 3) throw new RangeError(`Tile pixel value must be 0..3, got ${value} at (${x},${y})`);
      const bit = 1 << (7 - x);
      if (value & 1) plane0 |= bit;
      if (value & 2) plane1 |= bit;
    }
    out[y] = plane0;
    out[TILE_HEIGHT + y] = plane1;
  }
  return out;
}

/** True when all 16 tile bytes are zero (pixel index 0 everywhere). */
export function tileIsZero(tileBytes) {
  const bytes = toBytes(tileBytes, 'tileIsZero input');
  if (bytes.length !== TILE_BYTES) {
    throw new RangeError(`NES CHR tile must be exactly ${TILE_BYTES} bytes, got ${bytes.length}`);
  }
  for (let i = 0; i < TILE_BYTES; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

/** SHA-256 of a raw 16-byte tile. */
export function tileSha256(tileBytes) {
  const bytes = toBytes(tileBytes, 'tileSha256 input');
  if (bytes.length !== TILE_BYTES) {
    throw new RangeError(`NES CHR tile must be exactly ${TILE_BYTES} bytes, got ${bytes.length}`);
  }
  return sha256Hex(bytes);
}

/** Build the fixed 4-entry RGB palette used for contact sheets. */
export function sheetPaletteRgb(paletteIndexes = SHEET_PALETTE_INDEXES) {
  return paletteIndexes.map((index) => {
    const rgb24 = nesColorRgb24(index);
    return [(rgb24 >>> 16) & 0xff, (rgb24 >>> 8) & 0xff, rgb24 & 0xff];
  });
}

/**
 * Render one 4 KiB CHR bank (256 tiles) as a 16x16 tile contact sheet,
 * each 8x8 tile enlarged by `scale` (default 2 -> 256x256 pixels). Returns
 * { width, height, rgba }.
 */
export function renderBankSheetRgba(bankBytes, { scale = SHEET_SCALE, paletteIndexes = SHEET_PALETTE_INDEXES } = {}) {
  const bytes = toBytes(bankBytes, 'renderBankSheetRgba bank');
  if (bytes.length !== CHR_BANK_BYTES) {
    throw new RangeError(`CHR bank must be exactly ${CHR_BANK_BYTES} bytes, got ${bytes.length}`);
  }
  if (!Number.isInteger(scale) || scale < 1) {
    throw new RangeError(`Contact sheet scale must be a positive integer, got ${scale}`);
  }
  if (!Array.isArray(paletteIndexes) || paletteIndexes.length !== 4) {
    throw new RangeError('Contact sheet palette must contain exactly 4 NES master palette indexes');
  }
  const colors = sheetPaletteRgb(paletteIndexes);
  const tileSize = TILE_WIDTH * scale;
  const width = TILE_COLUMNS * tileSize;
  const height = TILE_ROWS * tileSize;
  const rgba = Buffer.alloc(width * height * 4);
  for (let tile = 0; tile < TILES_PER_BANK; tile++) {
    const pixels = decodeNesTile(bytes.subarray(tile * TILE_BYTES, (tile + 1) * TILE_BYTES));
    const tileX = (tile % TILE_COLUMNS) * tileSize;
    const tileY = Math.floor(tile / TILE_COLUMNS) * tileSize;
    for (let y = 0; y < TILE_HEIGHT; y++) {
      for (let x = 0; x < TILE_WIDTH; x++) {
        const color = colors[pixels[y * TILE_WIDTH + x]];
        for (let dy = 0; dy < scale; dy++) {
          let offset = ((tileY + y * scale + dy) * width + tileX + x * scale) * 4;
          for (let dx = 0; dx < scale; dx++) {
            rgba[offset] = color[0];
            rgba[offset + 1] = color[1];
            rgba[offset + 2] = color[2];
            rgba[offset + 3] = 0xff;
            offset += 4;
          }
        }
      }
    }
  }
  return { width, height, rgba };
}

/** Render one CHR bank contact sheet as an encoded PNG Buffer. */
export function renderBankSheetPng(bankBytes, options = {}) {
  const { width, height, rgba } = renderBankSheetRgba(bankBytes, options);
  return encodePngRgba(width, height, rgba);
}

/** Deterministic contact-sheet PNG filename for a 0-based CHR bank index. */
export function bankPngFileName(bank) {
  return `bank-${String(bank).padStart(2, '0')}.png`;
}

/**
 * Extract all CHR assets from a loaded ROM (see tools/punchout/rom.mjs).
 * Pure: computes manifest, unique tile table and all 32 PNG Buffers in memory.
 * Pass { outDir } to also write them to disk via writeChrAssets().
 */
export function extractChrAssets(rom, { outDir } = {}) {
  if (!rom || !Array.isArray(rom.chrBanks) || rom.chrBanks.length !== CHR_BANKS) {
    throw new Error(`Expected ${CHR_BANKS} CHR banks on loaded ROM`);
  }
  for (let bank = 0; bank < CHR_BANKS; bank++) {
    const bytes = rom.chrBanks[bank];
    if (!bytes || bytes.length !== CHR_BANK_BYTES) {
      throw new Error(`CHR bank ${bank} must be ${CHR_BANK_BYTES} bytes`);
    }
  }

  const paletteIndexes = [...SHEET_PALETTE_INDEXES];
  const paletteHex = paletteIndexes.map((index) => NES_PALETTE_HEX[index]);
  const paletteRgb = sheetPaletteRgb(paletteIndexes);

  const uniqueByKey = new Map();
  const uniqueTiles = [];
  let zeroTileSlots = 0;

  const bankRecords = [];
  const bankPngs = [];

  for (let bank = 0; bank < CHR_BANKS; bank++) {
    const bankBytes = rom.chrBanks[bank];
    const tileIds = new Array(TILES_PER_BANK);
    const seenInBank = new Set();
    let bankZeroTiles = 0;

    for (let tile = 0; tile < TILES_PER_BANK; tile++) {
      const slot = bank * TILES_PER_BANK + tile;
      const raw = bankBytes.subarray(tile * TILE_BYTES, (tile + 1) * TILE_BYTES);
      const key = raw.toString('hex');
      const isZero = tileIsZero(raw);
      if (isZero) {
        bankZeroTiles++;
        zeroTileSlots++;
      }
      let entry = uniqueByKey.get(key);
      if (!entry) {
        entry = {
          id: uniqueTiles.length,
          sha256: sha256Hex(raw),
          raw: key,
          count: 0,
          firstSlot: slot,
          firstBank: bank,
          firstTile: tile,
          banks: [],
        };
        uniqueByKey.set(key, entry);
        uniqueTiles.push(entry);
      }
      entry.count++;
      if (!seenInBank.has(entry.id)) {
        seenInBank.add(entry.id);
        entry.banks.push(bank);
      }
      tileIds[tile] = entry.id;
    }

    const png = renderBankSheetPng(bankBytes, { scale: SHEET_SCALE, paletteIndexes });
    const fileName = bankPngFileName(bank);
    bankPngs.push({ bank, fileName, buffer: png, sha256: sha256Hex(png) });
    bankRecords.push({
      bank,
      sha256: sha256Hex(bankBytes),
      uniqueTiles: seenInBank.size,
      zeroTiles: bankZeroTiles,
      png: fileName,
      pngSha256: sha256Hex(png),
      tileIds,
    });
  }

  const totalSlots = CHR_BANKS * TILES_PER_BANK;
  const zeroTileUnique = uniqueByKey.has('0'.repeat(TILE_BYTES * 2)) ? 1 : 0;

  const manifest = {
    schema: CHR_MANIFEST_SCHEMA,
    version: CHR_MANIFEST_VERSION,
    generator: 'tools/punchout/extract-chr.mjs',
    rom: {
      fileName: ROM_IDENTITY.fileName,
      fileSize: rom.bytes ? rom.bytes.length : ROM_IDENTITY.fileSize,
      sha1: rom.sha1,
      md5: rom.md5,
      sha256: rom.sha256,
      chrSha256: rom.chrSha256,
      mapper: rom.header ? rom.header.mapper : ROM_IDENTITY.mapper,
      chrSize: CHR_BANKS * CHR_BANK_BYTES,
      chrBankSize: CHR_BANK_BYTES,
      chrBanks: CHR_BANKS,
    },
    tileFormat: {
      bytesPerTile: TILE_BYTES,
      width: TILE_WIDTH,
      height: TILE_HEIGHT,
      bpp: 2,
      planes: 2,
      byteOrder:
        'bytes 0-7 = bitplane 0 (LSB), bytes 8-15 = bitplane 1 (MSB); one byte per pixel row, row 0 top to row 7 bottom',
      bitOrder: 'bit 7 is leftmost pixel (x=0), bit 0 is rightmost pixel (x=7)',
      pixelIndex: 'index = plane0Bit + 2 * plane1Bit (0..3); decoded pixels are 64 bytes row-major (y*8+x)',
      identity: 'raw 16-byte tile content; decode/encode is a lossless bijection; dedupe key is raw bytes hex',
    },
    palette: {
      description: 'fixed 4-shade grayscale contact-sheet palette, NES master palette indexes in index order 0..3',
      indexes: paletteIndexes,
      hex: paletteHex,
      rgb: paletteRgb,
    },
    sheet: {
      format: 'PNG, 8-bit RGBA, non-interlaced, filter type 0',
      tilesPerBank: TILES_PER_BANK,
      tileColumns: TILE_COLUMNS,
      tileRows: TILE_ROWS,
      tilePixels: TILE_WIDTH,
      scale: SHEET_SCALE,
      width: SHEET_WIDTH,
      height: SHEET_HEIGHT,
      layout:
        'each bank is 256 tiles in slot order (row-major 16x16, tile index 0 top-left); each tile pixel is enlarged to a 2x2 block; pixel index 0..3 maps to palette index 0..3',
    },
    totals: {
      banks: CHR_BANKS,
      tilesPerBank: TILES_PER_BANK,
      totalSlots,
      uniqueTiles: uniqueTiles.length,
      duplicateSlots: totalSlots - uniqueTiles.length,
      zeroTileSlots,
      zeroTileUnique,
    },
    banks: bankRecords,
    uniqueTiles,
  };

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha256 = sha256Hex(Buffer.from(manifestJson, 'utf8'));

  const extraction = {
    manifest,
    manifestJson,
    manifestSha256,
    bankPngs,
    manifestBuffer: Buffer.from(manifestJson, 'utf8'),
  };
  if (outDir) {
    extraction.written = writeChrAssets(extraction, outDir);
  }
  return extraction;
}

/**
 * Write all bank PNGs and manifest.json from an extraction result into outDir.
 * Deterministic: UTF-8, LF newlines, fixed filenames.
 */
export function writeChrAssets(extraction, outDir = DEFAULT_CHR_OUT_DIR) {
  if (!extraction || !extraction.manifest || !Array.isArray(extraction.bankPngs)) {
    throw new TypeError('writeChrAssets expects an extractChrAssets() result');
  }
  const resolvedOutDir = path.resolve(outDir);
  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const files = [];
  for (const png of extraction.bankPngs) {
    const target = path.join(resolvedOutDir, png.fileName);
    fs.writeFileSync(target, png.buffer);
    files.push(png.fileName);
  }
  const manifestPath = path.join(resolvedOutDir, 'manifest.json');
  fs.writeFileSync(manifestPath, extraction.manifestJson, 'utf8');
  files.push('manifest.json');
  return {
    outDir: resolvedOutDir,
    manifestPath,
    manifestSha256: extraction.manifestSha256,
    files,
  };
}

export default {
  CHR_BANKS,
  TILES_PER_BANK,
  TILE_BYTES,
  CHR_BANK_BYTES,
  SHEET_PALETTE_INDEXES,
  CHR_MANIFEST_SCHEMA,
  CHR_MANIFEST_VERSION,
  DEFAULT_CHR_OUT_DIR,
  decodeNesTile,
  encodeNesTile,
  tileIsZero,
  tileSha256,
  sheetPaletteRgb,
  renderBankSheetRgba,
  renderBankSheetPng,
  bankPngFileName,
  extractChrAssets,
  writeChrAssets,
};
