#!/usr/bin/env node
/* Stage 1 Punch-Out CHR extraction regression test.
 *
 * Verifies:
 * - handcrafted NES 2-bit tile decode/encode behavior (planes, bit order, rows)
 * - PNG encoder layout (signature, IHDR/IDAT/IEND, CRC-32) and RGBA roundtrip
 * - real ROM CHR extraction: 32 banks / 8192 slots / 32 PNGs, dedupe invariants,
 *   per-bank and manifest metadata, frozen hashes, contact-sheet pixels
 * - deterministic repeat-run byte identity (module and CLI, temp output dirs)
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  encodePngRgba,
  writePng,
  parsePng,
  decodePngRgba,
  crc32,
  PNG_SIGNATURE,
} from '../tools/punchout/png.mjs';
import {
  CHR_BANKS,
  TILES_PER_BANK,
  TILE_BYTES,
  CHR_BANK_BYTES,
  SHEET_PALETTE_INDEXES,
  SHEET_WIDTH,
  SHEET_HEIGHT,
  SHEET_SCALE,
  DEFAULT_CHR_OUT_DIR,
  CHR_MANIFEST_SCHEMA,
  CHR_MANIFEST_VERSION,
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
} from '../tools/punchout/chr.mjs';
import { loadRom, ROM_IDENTITY, DEFAULT_ROM_PATH } from '../tools/punchout/rom.mjs';
import { NES_PALETTE_HEX, NES_PALETTE_RGB } from '../tools/punchout/palette.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'tools', 'punchout', 'extract-chr.mjs');

// Frozen expectations for the verified Rev 1 ROM CHR (128 KiB, 32 banks).
const EXPECTED_CHR_SHA256 = '264f86cd778d52eabb20d7d6c3c757ffba743a1fa0176121cbece114f46f803c';
const EXPECTED_UNIQUE_TILES = 7292;
const EXPECTED_ZERO_TILE_SLOTS = 303;
const EXPECTED_MANIFEST_SHA256 = 'c9b0362ea5403f0674a51e96fd60fe05675f6b472f9437b53a4858d7789b72f2';
const EXPECTED_BANK_SHA256 = [
  '102e46a65593bfb220862e6b6df41bc9989457841989cd36dce2e3692a303a5a',
  '5a381ab85cc7b943cb2c54f29dadf02edbe13f2760ecfdf02d7f34185c55ab13',
  '7871fc2ed2b0dddd2c577a00ac1055607fb48106f954206c5e42cf501e116a1d',
  '0561ae15c262d122a7d0ac502a15a4a12d7ff31c8e03bd74244bf592ecd04b3a',
  '136d4f4e5cc5102ce82b10741e24bde95c3e62d8a162924819119d375574b7b3',
  '220d69ea0da7570d9677a050cee78aaaddec7aa750ed47ea859ff18fc575299e',
  'd95affe6b1e205cc77063336180242c51f1a4abd64e2a28dc8e74398992e523b',
  '633e69fd03cfdeeda98b4a8f1639de4a9775185d1708809a28828595076ebc82',
  '4bfff0e04343b2ca9844209cba5ea3d212cbfbf58cac7d2c8fd965590cc814ca',
  'd4b50b47caf0ca6f75730453d60f9bc345713f2fd5cbd694ca09944bfde54dc3',
  '778587e4bc2bc49954f9fff30368d0e4758248f146cdfe316209e764feb2ca86',
  '10ec47853f0ca2643be707f8a40060162ad2f6b32e9e19119de858b0a2a69a54',
  '8dc9d8ad583192061f5013f73a1d7661f76c44e7ec508a917457e1120bd2d936',
  '56c3a8b76ee3eab285e65255b19d444b69bcfce3acee1e783d08ad042d49f718',
  '101e8a670db571f78bae57dd670fc0545aab82a2880ea62bd2b2ef7915be5539',
  '54ae5b37dc9253f4d475685a82f43ccf0a79431ca94f87f8073b2124e3128ac0',
  '6958464c613966356c217716419980abfc8bc3f37f0b6c609623c03edd40c264',
  '000b3da87b3797cfb3af78634f65a8d39cef663e25161eb4e4ee30691036bc42',
  '7afae9cafe238b6f84571f3fb7f003791f2dcc21cc356789dbb2c2dc667259d5',
  '43db9725c489b464b39e899a09fe76b86464199b15c76bef80e34d48bd49edfd',
  'a0a32f9946bfbcfde0001de7582a38f6791631f8164fc9d0e021ebcc9e2e2c23',
  'c8e5b9269c689f0cd49b7c6fd01bf8c78a5c0650d4376123b44541ba71b4572c',
  'b3d8dc7090a6c0bf506e16ebdbdd300119251c91dc4940967f139c196b8738ee',
  '4a22d1620a831a67d5d905994e26ae4c91e0bcc82b057198b2889059585672b6',
  '83102c6c6f46d2cd239976b20e63196f5cf54cd0d63eb1d5dca8e3088c1943dd',
  '35a5e6813d9f07a6d43148ef31a94388c7243f0241e2109e20f0948a27646556',
  '9ba0f75214acaa9d0c8ab50d308d69f5305e7278353a1b6c384c28132c173538',
  '053730eefa5bd7cf8af56edb21bf3b26f8c23f7643685bc75de5e9a8720485af',
  '7bba8a743bcb098b77f406f5195f5c76f2bbc0c3eaba30769dae59e124f3069f',
  '35d24d93394ee9616f7bbd2bedc0f61b33e7fa21cffb652de74766f0782c7c0c',
  'c0ba06bc652334efd3967da9a93e96d29a86571889c64d08484d258acd39d8bc',
  'e84e9b352a5898be574df972bb1674d4b4191374edb63d3af0706339ad5c2c81',
];

let checks = 0;
const failures = [];
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) {
    failures.push(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}
function eqJson(actual, expected, msg) {
  eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function throws(fn, pattern, msg) {
  checks++;
  let threw = false;
  try {
    fn();
  } catch (error) {
    threw = true;
    if (pattern && !pattern.test(String(error.message))) {
      failures.push(`${msg} (error "${error.message}" did not match ${pattern})`);
    }
  }
  if (!threw) failures.push(`${msg} (expected throw)`);
}
function u8(arr) {
  return Uint8Array.from(arr);
}

// ---------------------------------------------------------------------------
// 1. NES CHR tile decode / encode
// ---------------------------------------------------------------------------
{
  const zero = decodeNesTile(Buffer.alloc(16));
  eq(zero.length, 64, 'decode zero tile length is 64');
  eqJson([...zero], new Array(64).fill(0), 'zero tile decodes to all index 0');

  const allOnes = decodeNesTile(Buffer.alloc(16, 0xff));
  eqJson([...allOnes], new Array(64).fill(3), '0xFF tile decodes to all index 3');

  const plane0 = Buffer.alloc(16);
  plane0.fill(0xff, 0, 8);
  eqJson([...decodeNesTile(plane0)], new Array(64).fill(1), 'plane 0 only decodes to all index 1');

  const plane1 = Buffer.alloc(16);
  plane1.fill(0xff, 8, 16);
  eqJson([...decodeNesTile(plane1)], new Array(64).fill(2), 'plane 1 only decodes to all index 2');

  const leftmost = Buffer.alloc(16);
  leftmost[0] = 0x80;
  const leftPix = decodeNesTile(leftmost);
  eq(leftPix[0], 1, 'bit 7 of a plane-0 byte is leftmost pixel (x=0)');
  eq(leftPix[1], 0, 'bit 6 is the second pixel');
  eq(leftPix[7], 0, 'bit 0 is the rightmost pixel');
  ok(leftPix.slice(8).every((v) => v === 0), 'nonzero pixel only affects its own row');

  const rightmost = Buffer.alloc(16);
  rightmost[0] = 0x01;
  const rightPix = decodeNesTile(rightmost);
  eq(rightPix[7], 1, 'bit 0 of a plane-0 byte is rightmost pixel (x=7)');
  eq(rightPix[0], 0, 'rightmost-only pixel leaves x=0 clear');

  const rowThree = Buffer.alloc(16);
  rowThree[3] = 0x80;
  const rowPix = decodeNesTile(rowThree);
  eq(rowPix[3 * 8], 1, 'byte 3 of plane 0 is pixel row 3 (top-to-bottom)');
  eq(rowPix.filter((v) => v !== 0).length, 1, 'row-three probe lights exactly one pixel');

  const mixed = Buffer.alloc(16);
  mixed[0] = 0xf0; // plane0 bits: 11110000
  mixed[8] = 0xcc; // plane1 bits: 11001100
  const mixedExpectedRow = [3, 3, 1, 1, 2, 2, 0, 0];
  eqJson([...decodeNesTile(mixed).slice(0, 8)], mixedExpectedRow, 'index = plane0Bit + 2*plane1Bit per pixel');
  eqJson([...decodeNesTile(mixed).slice(8, 16)], new Array(8).fill(0), 'next row remains zero');
  eqJson([...decodeNesTile(mixed).slice(8)], new Array(56).fill(0), 'other rows remain zero');

  const checker = Buffer.alloc(16);
  for (let y = 0; y < 8; y++) checker[y] = y % 2 === 0 ? 0xaa : 0x55;
  const checkerPixels = decodeNesTile(checker);
  const checkerExpected = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) checkerExpected.push((x + y) % 2 === 0 ? 1 : 0);
  }
  eqJson([...checkerPixels], checkerExpected, 'checker pattern decodes with correct pixel order');

  const bothPlanesChecker = Buffer.alloc(16);
  for (let y = 0; y < 8; y++) {
    bothPlanesChecker[y] = 0xf0;
    bothPlanesChecker[8 + y] = 0xcc;
  }
  const bothPixels = decodeNesTile(bothPlanesChecker);
  ok(bothPixels.every((v, i) => v === mixedExpectedRow[i % 8]), 'two-plane checker repeats on every row');

  const sample = Buffer.from([
    0x00, 0x3c, 0x42, 0x81, 0xa5, 0x5a, 0xff, 0x18,
    0x00, 0xc3, 0x24, 0x7e, 0x5a, 0x99, 0x0f, 0xe7,
  ]);
  const roundtrip = encodeNesTile(decodeNesTile(sample));
  ok(roundtrip.equals(sample), 'encodeNesTile(decodeNesTile(raw)) roundtrips raw 16 bytes');
  const decoded = decodeNesTile(sample);
  eq(decoded.length, 64, 'decoded sample has 64 pixels');
  ok(decoded.every((v) => v >= 0 && v <= 3), 'decoded indexes stay in 0..3');

  const pseudo = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) pseudo[i] = (i * 37 + 11) & 0xff;
  ok(encodeNesTile(decodeNesTile(pseudo)).equals(pseudo), 'arbitrary tile raw bytes roundtrip');

  eq(tileIsZero(Buffer.alloc(16)), true, 'tileIsZero true for 16 zero bytes');
  eq(tileIsZero(sample), false, 'tileIsZero false for nonzero tile');
  eq(tileIsZero(Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), true, 'tileIsZero accepts Uint8Array');
  eq(tileSha256(Buffer.alloc(16)), sha256(Buffer.alloc(16)), 'tileSha256 hashes the raw 16 bytes');
  eq(tileSha256(sample).length, 64, 'tileSha256 is 64 hex chars');

  throws(() => decodeNesTile(Buffer.alloc(15)), /16 bytes/, 'decodeNesTile rejects 15-byte input');
  throws(() => decodeNesTile(Buffer.alloc(17)), /16 bytes/, 'decodeNesTile rejects 17-byte input');
  throws(() => encodeNesTile(Buffer.alloc(63)), /64 pixels/, 'encodeNesTile rejects wrong pixel count');
  const badPixels = Buffer.alloc(64);
  badPixels[17] = 4;
  throws(() => encodeNesTile(badPixels), /0\.\.3/, 'encodeNesTile rejects pixel value > 3');
  throws(() => tileIsZero(Buffer.alloc(3)), /16 bytes/, 'tileIsZero rejects wrong length');
  throws(() => tileSha256(Buffer.alloc(15)), /16 bytes/, 'tileSha256 rejects wrong length');

  eqJson(sheetPaletteRgb(), [[0, 0, 0], [102, 102, 102], [173, 173, 173], [255, 254, 255]], 'sheet palette maps NES indexes through frozen palette');
  eqJson([...SHEET_PALETTE_INDEXES], [0x0f, 0x00, 0x10, 0x30], 'sheet palette indexes are 0x0F,0x00,0x10,0x30');
}

// ---------------------------------------------------------------------------
// 2. PNG encoder / parser
// ---------------------------------------------------------------------------
{
  eq(crc32(Buffer.from('123456789')), 0xcbf43926, 'crc32 matches IEEE 802.3 check vector');
  eq(crc32(Buffer.from('IEND')), crc32(Buffer.from('IEND'), 0), 'crc32 seed zero is default');

  const pixels = Buffer.from([
    255, 0, 0, 255,
    0, 255, 0, 128,
    0, 0, 255, 255,
    17, 34, 51, 4,
  ]);
  const png = encodePngRgba(2, 2, pixels);
  ok(png.subarray(0, 8).equals(PNG_SIGNATURE), 'PNG starts with 8-byte signature');
  eq(png.toString('latin1', 12, 16), 'IHDR', 'first chunk is IHDR at offset 12');
  const parsed = parsePng(png);
  eq(parsed.width, 2, 'IHDR width parses');
  eq(parsed.height, 2, 'IHDR height parses');
  eq(parsed.bitDepth, 8, 'IHDR bit depth is 8');
  eq(parsed.colorType, 6, 'IHDR color type is RGBA (6)');
  eq(parsed.compression, 0, 'IHDR compression is 0');
  eq(parsed.filter, 0, 'IHDR filter is 0');
  eq(parsed.interlace, 0, 'IHDR interlace is 0 (non-interlaced)');
  eqJson(parsed.chunks.map((c) => c.type), ['IHDR', 'IDAT', 'IEND'], 'chunk order is IHDR, IDAT, IEND');
  eq(parsed.chunks[0].length, 13, 'IHDR data length is 13');
  eq(parsed.chunks[2].length, 0, 'IEND data length is 0');

  // Manual chunk CRC check: IHDR CRC stored immediately after its 13 data bytes.
  const ihdrCrcStored = png.readUInt32BE(8 + 4 + 4 + 13);
  const ihdrCrcComputed = crc32(png.subarray(12, 8 + 4 + 4 + 13));
  eq(ihdrCrcStored, ihdrCrcComputed, 'IHDR chunk CRC-32 matches type+data');
  const iendOffset = png.length - 12;
  eq(png.toString('latin1', iendOffset + 4, iendOffset + 8), 'IEND', 'trailing chunk is IEND');
  eq(png.readUInt32BE(iendOffset + 8), crc32(Buffer.from('IEND')), 'IEND CRC is valid');

  const inflated = zlib.inflateSync(parsed.idat);
  eq(inflated.length, 2 * (1 + 2 * 4), 'inflated IDAT has filter byte + RGBA row per scanline');
  eq(inflated[0], 0, 'first scanline filter is 0 (None)');
  eq(inflated[9], 0, 'second scanline filter is 0 (None)');
  ok(inflated.subarray(1, 9).equals(pixels.subarray(0, 8)), 'first scanline RGBA bytes match input');
  ok(inflated.subarray(10, 18).equals(pixels.subarray(8, 16)), 'second scanline RGBA bytes match input');

  const decoded = decodePngRgba(png);
  eq(decoded.width, 2, 'decoded PNG width');
  eq(decoded.height, 2, 'decoded PNG height');
  ok(decoded.rgba.equals(pixels), 'PNG RGBA roundtrip is byte-identical');

  // Larger deterministic image roundtrip.
  const w = 7;
  const h = 5;
  const big = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    big[i * 4] = (i * 13) & 0xff;
    big[i * 4 + 1] = (i * 29 + 7) & 0xff;
    big[i * 4 + 2] = (i * 53 + 3) & 0xff;
    big[i * 4 + 3] = (i * 7 + 200) & 0xff;
  }
  const bigPng = encodePngRgba(w, h, big);
  const bigParsed = parsePng(bigPng);
  eq(bigParsed.width, w, '7x5 PNG width');
  eq(bigParsed.height, h, '7x5 PNG height');
  ok(decodePngRgba(bigPng).rgba.equals(big), '7x5 PNG RGBA roundtrip is byte-identical');
  ok(encodePngRgba(w, h, big).equals(bigPng), 'PNG encoding is deterministic for same input');

  // Corruption / validation errors.
  const badSig = Buffer.from(png);
  badSig[1] ^= 0xff;
  throws(() => parsePng(badSig), /signature/i, 'parsePng rejects bad signature');

  const badIhdrData = Buffer.from(png);
  badIhdrData[20] ^= 0x01;
  throws(() => parsePng(badIhdrData), /CRC mismatch/i, 'parsePng rejects corrupted IHDR data');

  const badIhdrCrc = Buffer.from(png);
  badIhdrCrc[8 + 4 + 4 + 13 + 3] ^= 0xff;
  throws(() => parsePng(badIhdrCrc), /CRC mismatch/i, 'parsePng rejects corrupted IHDR CRC');

  const idatTypeOffset = png.indexOf(Buffer.from('IDAT', 'latin1'));
  const badIdat = Buffer.from(png);
  badIdat[idatTypeOffset + 4] ^= 0xff;
  throws(() => parsePng(badIdat), /CRC mismatch/i, 'parsePng rejects corrupted IDAT payload');

  const trailing = Buffer.concat([png, Buffer.from([0])]);
  throws(() => parsePng(trailing), /Trailing bytes/i, 'parsePng rejects trailing bytes after IEND');
  throws(() => parsePng(png.subarray(0, png.length - 2)), /Truncated|IEND/i, 'parsePng rejects truncated PNG');

  throws(() => encodePngRgba(0, 1, Buffer.alloc(0)), /width/i, 'encodePngRgba rejects width 0');
  throws(() => encodePngRgba(1, -1, Buffer.alloc(0)), /height/i, 'encodePngRgba rejects negative height');
  throws(() => encodePngRgba(1.5, 1, Buffer.alloc(6)), /width/i, 'encodePngRgba rejects fractional width');
  throws(() => encodePngRgba(2, 2, Buffer.alloc(15)), /length/i, 'encodePngRgba rejects short pixel buffer');
  throws(() => encodePngRgba(2, 2, Buffer.alloc(17)), /length/i, 'encodePngRgba rejects long pixel buffer');

  // writePng writes identical bytes.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-png-test-'));
  try {
    const file = path.join(tmpDir, 'probe.png');
    const written = writePng(file, 2, 2, pixels);
    ok(fs.readFileSync(file).equals(png), 'writePng writes encoded PNG bytes');
    ok(written.equals(png), 'writePng returns encoded PNG bytes');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 3. Bank sheet renderer primitive
// ---------------------------------------------------------------------------
{
  // Build a synthetic 4 KiB bank: tile 0 has known pixels, others zero.
  // Row 0: pixel (0,0)=index 1, rest 0.
  // Row 1: pixels (0,1),(1,1)=index 2 (plane 1 only), rest 0.
  // Row 7: pixel (6,7)=index 2, pixel (7,7)=index 3.
  const bank = Buffer.alloc(CHR_BANK_BYTES);
  const tile = Buffer.alloc(16);
  tile[0] = 0x80; // plane0 row 0: x0
  tile[1] = 0x00; // plane0 row 1
  tile[7] = 0x01; // plane0 row 7: x7
  tile[8] = 0x00; // plane1 row 0
  tile[8 + 1] = 0xc0; // plane1 row 1: x0,x1
  tile[8 + 7] = 0x03; // plane1 row 7: x6,x7
  tile.copy(bank, 0);
  const sheet = renderBankSheetRgba(bank);
  eq(sheet.width, SHEET_WIDTH, 'default sheet width 256');
  eq(sheet.height, SHEET_HEIGHT, 'default sheet height 256');
  eq(SHEET_SCALE, 2, 'default sheet scale is 2');
  const colors = sheetPaletteRgb();
  function checkSheetPixel(px, py, colorIdx, label) {
    const off = (py * sheet.width + px) * 4;
    const c = colors[colorIdx];
    ok(
      sheet.rgba[off] === c[0] && sheet.rgba[off + 1] === c[1] && sheet.rgba[off + 2] === c[2] && sheet.rgba[off + 3] === 255,
      label
    );
  }
  // Tile 0 is at top-left; its pixel (x,y) expands to 2x2 at (2x,2y).
  checkSheetPixel(0, 0, 1, 'tile pixel (0,0) index 1 maps to 2x2 block');
  checkSheetPixel(1, 1, 1, 'tile pixel (0,0) 2x2 block bottom-right');
  checkSheetPixel(2, 0, 0, 'adjacent tile pixel (1,0) is index 0');
  checkSheetPixel(3, 3, 2, 'row 1 plane1-only pixels (x0,x1) map to index 2 at 2x scale');
  checkSheetPixel(4, 2, 0, 'row 1 pixel x2 is index 0');
  checkSheetPixel(12, 14, 2, 'row 7 pixel x6 (plane1 only) maps to index 2');
  checkSheetPixel(13, 15, 2, 'row 7 pixel x6 2x2 block bottom-right');
  checkSheetPixel(14, 15, 3, 'row 7 pixel x7 (both planes) maps to index 3 at bottom-right');
  // Tile 1 starts at x=16px; all black.
  checkSheetPixel(16, 0, 0, 'tile 1 begins at x=16 with zero pixel');
  const sheetPng = renderBankSheetPng(bank);
  const decoded = decodePngRgba(sheetPng);
  eq(decoded.width, 256, 'rendered bank PNG is 256 wide');
  eq(decoded.height, 256, 'rendered bank PNG is 256 high');
  ok(decoded.rgba.equals(sheet.rgba), 'renderBankSheetPng encodes renderBankSheetRgba pixels');
  throws(() => renderBankSheetRgba(Buffer.alloc(10)), /4096 bytes/, 'renderBankSheetRgba rejects non-bank size');
  eq(bankPngFileName(0), 'bank-00.png', 'bank 0 filename is bank-00.png');
  eq(bankPngFileName(31), 'bank-31.png', 'bank 31 filename is bank-31.png');
}

// ---------------------------------------------------------------------------
// 4. Real ROM extraction
// ---------------------------------------------------------------------------
let rom;
let extraction;
try {
  rom = loadRom(DEFAULT_ROM_PATH);
  extraction = extractChrAssets(rom);
} catch (error) {
  failures.push(`ROM load/extraction failed: ${error.message}`);
  checks++;
}

if (rom && extraction) {
  const { manifest, manifestJson, manifestSha256, bankPngs } = extraction;

  eq(rom.sha1, ROM_IDENTITY.sha1, 'loaded ROM matches frozen SHA-1');
  eq(rom.chr.length, CHR_BANKS * CHR_BANK_BYTES, 'ROM CHR size is 128 KiB');
  eq(rom.chrBanks.length, 32, 'ROM exposes 32 CHR banks');

  eq(manifest.schema, CHR_MANIFEST_SCHEMA, 'manifest schema name');
  eq(manifest.version, CHR_MANIFEST_VERSION, 'manifest version');
  eq(manifest.generator, 'tools/punchout/extract-chr.mjs', 'manifest generator id');
  eq(manifest.rom.sha1, ROM_IDENTITY.sha1, 'manifest ROM SHA-1');
  eq(manifest.rom.sha256, ROM_IDENTITY.sha256, 'manifest ROM SHA-256');
  eq(manifest.rom.chrSha256, EXPECTED_CHR_SHA256, 'manifest CHR SHA-256 matches frozen value');
  eq(manifest.rom.chrSha256, rom.chrSha256, 'manifest CHR SHA-256 matches loaded ROM');
  eq(manifest.rom.mapper, 9, 'manifest mapper is 9 (MMC2)');
  eq(manifest.rom.chrBanks, 32, 'manifest CHR bank count 32');
  eq(manifest.rom.chrBankSize, 4096, 'manifest CHR bank size 4096');
  eq(manifest.rom.chrSize, 131072, 'manifest CHR size 131072');
  eq(manifest.rom.fileSize, 262160, 'manifest ROM file size 262160');
  eq(manifest.rom.fileName, ROM_IDENTITY.fileName, 'manifest ROM file name');

  // JSON determinism/formatting.
  ok(manifestJson.endsWith('\n'), 'manifest JSON ends with LF newline');
  ok(!manifestJson.includes('\r'), 'manifest JSON contains no CR characters');
  eq(manifestJson, `${JSON.stringify(manifest, null, 2)}\n`, 'manifest JSON is 2-space indented JSON + LF');
  eq(manifestSha256, sha256(Buffer.from(manifestJson, 'utf8')), 'manifest SHA-256 hashes manifest bytes');
  eq(manifestSha256, EXPECTED_MANIFEST_SHA256, 'manifest SHA-256 matches frozen expected value');

  // Palette/sheet metadata.
  eqJson(manifest.palette.indexes, [15, 0, 16, 48], 'manifest palette indexes');
  eqJson(manifest.palette.hex, [NES_PALETTE_HEX[15], NES_PALETTE_HEX[0], NES_PALETTE_HEX[16], NES_PALETTE_HEX[48]], 'manifest palette hex');
  eqJson(manifest.palette.hex, ['#000000', '#666666', '#adadad', '#fffeff'], 'palette hex is black/dark-gray/light-gray/white');
  eqJson(manifest.palette.rgb, [NES_PALETTE_RGB[15], NES_PALETTE_RGB[0], NES_PALETTE_RGB[16], NES_PALETTE_RGB[48]], 'manifest palette rgb');
  eq(manifest.sheet.width, 256, 'sheet metadata width 256');
  eq(manifest.sheet.height, 256, 'sheet metadata height 256');
  eq(manifest.sheet.scale, 2, 'sheet metadata scale 2');
  eq(manifest.sheet.tileColumns, 16, 'sheet tile columns 16');
  eq(manifest.sheet.tileRows, 16, 'sheet tile rows 16');
  eq(manifest.sheet.tilesPerBank, 256, 'sheet tiles per bank 256');
  eq(manifest.tileFormat.bytesPerTile, 16, 'tileFormat bytesPerTile 16');
  eq(manifest.tileFormat.bpp, 2, 'tileFormat bpp 2');
  eq(manifest.tileFormat.width, 8, 'tileFormat width 8');
  eq(manifest.tileFormat.height, 8, 'tileFormat height 8');

  // Independent full scan of raw CHR for dedupe/usage invariants.
  const expectedByKey = new Map();
  let expectedZeroSlots = 0;
  let slotCounter = 0;
  const expectedBankUnique = [];
  const expectedBankZero = [];
  for (let bank = 0; bank < CHR_BANKS; bank++) {
    const bankBytes = rom.chrBanks[bank];
    eq(bankBytes.length, CHR_BANK_BYTES, `rom.chrBanks[${bank}] is 4096 bytes`);
    const inBank = new Set();
    let zeroInBank = 0;
    for (let tile = 0; tile < TILES_PER_BANK; tile++) {
      const raw = bankBytes.subarray(tile * TILE_BYTES, (tile + 1) * TILE_BYTES);
      const key = raw.toString('hex');
      let rec = expectedByKey.get(key);
      if (!rec) {
        rec = { count: 0, firstSlot: slotCounter, banks: [], raw };
        expectedByKey.set(key, rec);
      }
      rec.count++;
      if (!rec.banks.includes(bank)) rec.banks.push(bank);
      inBank.add(key);
      if (tileIsZero(raw)) {
        zeroInBank++;
        expectedZeroSlots++;
      }
      slotCounter++;
    }
    expectedBankUnique.push(inBank.size);
    expectedBankZero.push(zeroInBank);
  }
  eq(slotCounter, 8192, 'independent scan covers 8192 tile slots');
  eq(expectedByKey.size, EXPECTED_UNIQUE_TILES, 'independent unique tile count matches frozen value (7292)');
  eq(expectedZeroSlots, EXPECTED_ZERO_TILE_SLOTS, 'independent zero-tile slot count matches frozen value (303)');

  // Totals.
  eq(manifest.totals.banks, 32, 'totals.banks 32');
  eq(manifest.totals.tilesPerBank, 256, 'totals.tilesPerBank 256');
  eq(manifest.totals.totalSlots, 8192, 'totals.totalSlots 8192');
  eq(manifest.totals.uniqueTiles, EXPECTED_UNIQUE_TILES, 'totals.uniqueTiles matches frozen value');
  eq(manifest.totals.uniqueTiles, expectedByKey.size, 'totals.uniqueTiles matches independent scan');
  eq(manifest.totals.duplicateSlots, 8192 - expectedByKey.size, 'totals.duplicateSlots = 8192 - unique');
  eq(manifest.totals.duplicateSlots, 900, 'totals.duplicateSlots frozen value 900');
  eq(manifest.totals.zeroTileSlots, expectedZeroSlots, 'totals.zeroTileSlots matches independent scan');
  eq(manifest.totals.zeroTileSlots, EXPECTED_ZERO_TILE_SLOTS, 'totals.zeroTileSlots frozen value');
  eq(manifest.totals.zeroTileUnique, 1, 'totals.zeroTileUnique is 1');

  // Unique tile table.
  eq(manifest.uniqueTiles.length, manifest.totals.uniqueTiles, 'uniqueTiles array length matches totals');
  let countSum = 0;
  let prevFirstSlot = -1;
  let tileTableOk = true;
  for (let i = 0; i < manifest.uniqueTiles.length; i++) {
    const t = manifest.uniqueTiles[i];
    if (t.id !== i) tileTableOk = false;
    if (t.raw.length !== 32 || !/^[0-9a-f]{32}$/.test(t.raw)) tileTableOk = false;
    if (t.sha256 !== sha256(Buffer.from(t.raw, 'hex'))) tileTableOk = false;
    if (t.firstSlot <= prevFirstSlot) tileTableOk = false;
    prevFirstSlot = t.firstSlot;
    if (t.firstSlot !== t.firstBank * 256 + t.firstTile) tileTableOk = false;
    const exp = expectedByKey.get(t.raw);
    if (!exp) {
      tileTableOk = false;
      continue;
    }
    if (t.count !== exp.count) tileTableOk = false;
    if (t.firstSlot !== exp.firstSlot) tileTableOk = false;
    if (JSON.stringify(t.banks) !== JSON.stringify(exp.banks)) tileTableOk = false;
    if (t.banks.length === 0 || t.banks[0] !== t.firstBank) tileTableOk = false;
    for (let k = 1; k < t.banks.length; k++) {
      if (!(t.banks[k] > t.banks[k - 1])) tileTableOk = false;
    }
    countSum += t.count;
  }
  ok(tileTableOk, 'uniqueTiles table matches independent scan (ids, raw, sha256, counts, first slots, bank usage)');
  eq(countSum, 8192, 'sum of unique tile occurrence counts equals 8192');
  const zeroEntry = manifest.uniqueTiles.find((t) => t.raw === '0'.repeat(32));
  ok(!!zeroEntry, 'zero tile present in uniqueTiles');
  eq(zeroEntry.count, expectedZeroSlots, 'zero tile count equals zero-tile slot count');
  eq(zeroEntry.banks.length, 32, 'zero tile recorded as present in all 32 banks');
  eq(zeroEntry.banks[31], 31, 'zero tile bank list ends at bank 31');
  eq(manifest.uniqueTiles[0].raw, rom.chrBanks[0].subarray(0, 16).toString('hex'), 'tile id 0 is the first tile of bank 0');

  // Per-bank metadata.
  eq(manifest.banks.length, 32, 'manifest has 32 bank records');
  eq(bankPngs.length, 32, 'extraction returns 32 bank PNG buffers');
  let bankMetaOk = true;
  let bankPngsOk = true;
  let bankPixelsOk = true;
  let tileIdsOk = true;
  const sheetColors = sheetPaletteRgb();
  for (let bank = 0; bank < CHR_BANKS; bank++) {
    const rec = manifest.banks[bank];
    const pngInfo = bankPngs[bank];
    if (rec.bank !== bank) bankMetaOk = false;
    if (rec.sha256 !== sha256(rom.chrBanks[bank])) bankMetaOk = false;
    if (rec.sha256 !== EXPECTED_BANK_SHA256[bank]) bankMetaOk = false;
    if (rec.uniqueTiles !== expectedBankUnique[bank]) bankMetaOk = false;
    if (rec.zeroTiles !== expectedBankZero[bank]) bankMetaOk = false;
    if (rec.png !== `bank-${String(bank).padStart(2, '0')}.png`) bankMetaOk = false;
    if (pngInfo.bank !== bank || pngInfo.fileName !== rec.png) bankPngsOk = false;
    if (pngInfo.sha256 !== sha256(pngInfo.buffer)) bankPngsOk = false;
    if (rec.pngSha256 !== pngInfo.sha256) bankPngsOk = false;
    if (!(pngInfo.buffer.length > 100)) bankPngsOk = false;

    // tileIds map back to exact raw tiles and count invariants.
    if (!Array.isArray(rec.tileIds) || rec.tileIds.length !== 256) {
      tileIdsOk = false;
    } else {
      const idSet = new Set();
      let idsZero = 0;
      let idsMatchRaw = true;
      for (let tile = 0; tile < 256; tile++) {
        const id = rec.tileIds[tile];
        const entry = manifest.uniqueTiles[id];
        if (!entry || !Number.isInteger(id)) {
          idsMatchRaw = false;
          continue;
        }
        const raw = rom.chrBanks[bank].subarray(tile * 16, (tile + 1) * 16);
        if (entry.raw !== raw.toString('hex')) idsMatchRaw = false;
        if (tileIsZero(raw)) idsZero++;
        idSet.add(id);
      }
      if (!idsMatchRaw) tileIdsOk = false;
      if (idSet.size !== rec.uniqueTiles) tileIdsOk = false;
      if (idsZero !== rec.zeroTiles) tileIdsOk = false;
    }

    // Decode the PNG and compare every pixel against independent rendering.
    const decoded = decodePngRgba(pngInfo.buffer);
    if (decoded.width !== 256 || decoded.height !== 256) bankPixelsOk = false;
    if (decoded.rgba.length !== 256 * 256 * 4) bankPixelsOk = false;
    for (let tile = 0; tile < 256 && bankPixelsOk; tile++) {
      const pixels = decodeNesTile(rom.chrBanks[bank].subarray(tile * 16, tile * 16 + 16));
      const tileX = (tile % 16) * 16;
      const tileY = Math.floor(tile / 16) * 16;
      for (let y = 0; y < 8 && bankPixelsOk; y++) {
        for (let x = 0; x < 8 && bankPixelsOk; x++) {
          const c = sheetColors[pixels[y * 8 + x]];
          for (let dy = 0; dy < 2 && bankPixelsOk; dy++) {
            for (let dx = 0; dx < 2; dx++) {
              const off = ((tileY + y * 2 + dy) * 256 + (tileX + x * 2 + dx)) * 4;
              if (
                decoded.rgba[off] !== c[0] ||
                decoded.rgba[off + 1] !== c[1] ||
                decoded.rgba[off + 2] !== c[2] ||
                decoded.rgba[off + 3] !== 255
              ) {
                bankPixelsOk = false;
                break;
              }
            }
          }
        }
      }
    }
  }
  ok(bankMetaOk, 'per-bank records match independent scan, frozen SHA-256s and filename order');
  ok(bankPngsOk, 'bank PNG buffers/hashes/file names agree with manifest');
  ok(tileIdsOk, 'per-bank tileIds map 256 slots to matching unique tile ids and counts');
  ok(bankPixelsOk, 'all 32 decoded PNG contact sheets match independent tile-to-palette rendering');

  // Highlights frozen as a sanity check on real data spread.
  eq(manifest.banks[24].uniqueTiles, 78, 'bank 24 has the minimum 78 unique tiles');
  eq(manifest.banks[29].uniqueTiles, 254, 'bank 29 has the maximum 254 unique tiles');
  ok(manifest.banks.every((b) => b.zeroTiles >= 3), 'every bank contains at least 3 zero tiles');
  eq(manifest.banks.filter((b) => b.uniqueTiles === 256).length, 0, 'no bank is fully unique (all have duplicates/zero tiles)');

  // Re-extraction in memory is byte-identical.
  const extraction2 = extractChrAssets(rom);
  eq(extraction2.manifestJson, manifestJson, 'repeat in-memory manifest JSON identical');
  eq(extraction2.manifestSha256, manifestSha256, 'repeat in-memory manifest SHA-256 identical');
  let pngRepeatOk = true;
  for (let i = 0; i < 32; i++) {
    if (!extraction2.bankPngs[i].buffer.equals(bankPngs[i].buffer)) pngRepeatOk = false;
  }
  ok(pngRepeatOk, 'repeat in-memory PNG buffers identical');

  // Write API into temp dir.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-chr-test-'));
  const dirA = path.join(tmpRoot, 'a');
  const dirB = path.join(tmpRoot, 'b');
  try {
    const written = writeChrAssets(extraction, dirA);
    eq(written.files.length, 33, 'writeChrAssets writes 33 files (32 PNG + manifest)');
    eq(written.manifestSha256, manifestSha256, 'writeChrAssets reports manifest SHA-256');
    eq(written.manifestPath, path.join(dirA, 'manifest.json'), 'writeChrAssets manifest path');
    const filesA = fs.readdirSync(dirA).sort();
    eq(filesA.length, 33, 'output directory has 33 files');
    ok(filesA.includes('manifest.json'), 'output contains manifest.json');
    ok(filesA.includes('bank-00.png') && filesA.includes('bank-31.png'), 'output contains bank-00.png and bank-31.png');
    ok(fs.readFileSync(path.join(dirA, 'manifest.json')).equals(Buffer.from(manifestJson, 'utf8')), 'written manifest bytes match manifestJson');
    ok(fs.readFileSync(path.join(dirA, 'manifest.json')).equals(extraction.manifestBuffer), 'extraction.manifestBuffer matches manifestJson');
    let writtenPngsOk = true;
    for (const pngInfo of bankPngs) {
      if (!fs.readFileSync(path.join(dirA, pngInfo.fileName)).equals(pngInfo.buffer)) writtenPngsOk = false;
    }
    ok(writtenPngsOk, 'written PNG files equal extraction PNG buffers');

    // CLI run 1 into dirB, compare with dirA byte-for-byte.
    const cliRun1 = spawnSync(process.execPath, [CLI_PATH, '--out', dirB], { cwd: ROOT, encoding: 'utf8' });
    eq(cliRun1.status, 0, 'CLI extractor exits 0');
    eq(cliRun1.stderr.trim(), '', 'CLI extractor writes no stderr on success');
    ok(cliRun1.stdout.includes(`Manifest SHA-256: ${manifestSha256}`), 'CLI prints manifest SHA-256');
    ok(cliRun1.stdout.includes('Unique tiles: 7292'), 'CLI prints unique tile count');
    ok(cliRun1.stdout.includes('Zero-tile slots: 303'), 'CLI prints zero-tile slot count');
    const filesB = fs.readdirSync(dirB).sort();
    eqJson(filesB, filesA, 'CLI output file list matches writeChrAssets output');
    let dirsEqual = true;
    for (const name of filesA) {
      if (!fs.readFileSync(path.join(dirA, name)).equals(fs.readFileSync(path.join(dirB, name)))) dirsEqual = false;
    }
    ok(dirsEqual, 'CLI output directory is byte-identical to module write output');

    function snapshot(dir) {
      const map = {};
      for (const name of fs.readdirSync(dir).sort()) {
        map[name] = sha256(fs.readFileSync(path.join(dir, name)));
      }
      return map;
    }
    const before = snapshot(dirB);
    eq(Object.keys(before).length, 33, 'snapshot before second CLI run has 33 files');
    const cliRun2 = spawnSync(process.execPath, [CLI_PATH, '--out', dirB], { cwd: ROOT, encoding: 'utf8' });
    eq(cliRun2.status, 0, 'second CLI extractor run exits 0');
    eq(cliRun2.stdout, cliRun1.stdout, 'second CLI run prints identical summary');
    const after = snapshot(dirB);
    eqJson(after, before, 'all 33 output files are byte-identical after repeat CLI run');

    // Also test default output directory constant shape without writing there.
    ok(DEFAULT_CHR_OUT_DIR.endsWith(path.join('punchout-assets', 'chr')), 'default output dir is punchout-assets/chr');

    // Bad CLI arguments fail cleanly.
    const badArg = spawnSync(process.execPath, [CLI_PATH, '--bogus'], { cwd: ROOT, encoding: 'utf8' });
    eq(badArg.status, 1, 'CLI rejects unknown argument with exit 1');
    ok(/Unknown argument/.test(badArg.stderr), 'CLI reports unknown argument error');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (failures.length) {
  console.error(`Punch-Out CHR toolkit: ${failures.length} failure(s) out of ${checks} checks`);
  for (const failure of failures) console.error(`  FAIL: ${failure}`);
  process.exit(1);
}
console.log(`Punch-Out CHR toolkit: ${checks} checks passed`);
