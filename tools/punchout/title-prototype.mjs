#!/usr/bin/env node
/* Stage 3 real-art Glass Joe-preparation prototype: NES title screen -> Bssembler.
 *
 * Boots the real Punch-Out!! Rev 1 ROM in the deterministic reference harness
 * (tools/punchout/refnes/nes.mjs), captures the authentic PPU state for the
 * title frame, decodes the NES background and sprite layers in software (with
 * MMC2 CHR latch switching, scroll/mirroring, OAM attributes, priority,
 * clipping and greyscale), verifies the software reconstruction against the
 * reference harness RGB frame pixel-for-pixel, then bakes the frame into a
 * BSROM 1 asset file plus a generated Bscript program using only existing
 * Bssembler opcodes (ROMB/IPT16/TEXPOLY/SYN/JMP). Unless --assets-only or
 * --no-live is passed it launches the shared isolated live-browser harness
 * (tools/lib/live-harness.mjs), runs the generated program in Bssembler,
 * reads the logical 256x256 canvas and compares it to the reference frame.
 *
 * Reusable layers:
 *   captureFrameState()      NES -> authentic PPU/mapper state snapshot
 *   decodePpuFrame()         state -> BG/sprite layer pixels + RGB frame
 *   buildTitleAssetData()    decoded layers -> blocks/vertices/draw list
 *   buildTitleScene()        + title-specific .bs script + BSROM
 *   runLiveVerification()    isolated Chrome live pixel verification
 *
 * Node built-ins only. Never modifies engine/compiler source or the local
 * server. Generated outputs live under git-ignored punchout-assets/.
 *
 * Usage:
 *   node tools/punchout/title-prototype.mjs [--out DIR] [--frame N] [--url URL]
 *     [--scale N] [--assets-only] [--no-live] [--live] [--help]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom } from './rom.mjs';
import { NES } from './refnes/nes.mjs';
import { NES_PALETTE_RGB } from './palette.mjs';
import { encodePngRgba } from './png.mjs';
import { openLiveHarness, findBrowserExecutable, sleep } from '../lib/live-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..', '..');

export const SCHEMA_ASSETS = 'punchout-title-prototype-assets';
export const SCHEMA_RESULTS = 'punchout-title-prototype-results';
export const VERSION = 1;
export const GENERATOR = 'tools/punchout/title-prototype.mjs';
export const DEFAULT_FRAME = 240;
export const ALT_FRAME = 208;
export const TITLE_REFERENCE_SHA256 = 'f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01';
export const TITLE_REFERENCE_NONBLANK = 49286;
export const DEFAULT_OUT_DIR = path.join(ROOT, 'punchout-assets', 'proto', 'title');
export const DEFAULT_URL = 'http://127.0.0.1:8000/index.html';

export const SCREEN_W = 256;
export const SCREEN_H = 240;
export const CANVAS_SIZE = 256;
export const BG_BLOCK_W = 256;
export const BG_BLOCK_H = 256;
export const BG_BLOCK_BPP = 4;
export const SPR_BLOCK_BPP = 4;
export const SPR_CELL = 8;
export const SPR_KEY_INDEX = 0;
export const SPR_KEY_RGB = Object.freeze([255, 0, 255]);
export const RAM_VERTEX_BASE = 4096; // BG vertices at 4096, sprite vertices after BG
export const RAM_HEIGHT_ROWS = 384; // 12,288 bytes

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function alignUp(value, align) {
  return Math.ceil(value / align) * align;
}

function trimmedBankLength(bytes) {
  let last = bytes.length - 1;
  while (last >= 0 && bytes[last] === 0) last--;
  return last + 1;
}

function rgbPacked(rgb) {
  return ((rgb[0] << 16) | (rgb[1] << 8) | rgb[2]) >>> 0;
}

function copyRgbTriple(rgb) {
  return [rgb[0], rgb[1], rgb[2]];
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

// ---------------------------------------------------------------------------
// BSROM 1 + TEXPOLY block encoding/decoding
// ---------------------------------------------------------------------------
export function base64Wrap(bytes) {
  const b64 = Buffer.from(bytes).toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines;
}

/** Serialize sparse banks {bankNumber: Uint8Array|Buffer} as BSROM 1 text. */
export function makeBsrom(banks) {
  const lines = ['BSROM 1', '; Bssembler banked ROM image (256 banks x 64 KB)'];
  const keys = Object.keys(banks).map(Number).filter(Number.isInteger).sort((a, b) => a - b);
  for (const bank of keys) {
    if (bank < 0 || bank > 255) throw new Error(`BSROM bank out of range: ${bank}`);
    const src = banks[bank];
    if (src.length > 65536) throw new Error(`BSROM bank ${bank} length ${src.length} exceeds 64 KiB`);
    let last = src.length - 1;
    while (last >= 0 && src[last] === 0) last--;
    if (last < 0) continue;
    const len = last + 1;
    lines.push(`BANK ${bank} ${len}`);
    lines.push(...base64Wrap(src.subarray(0, len)));
  }
  return lines.join('\n') + '\n';
}

/** Parse a BSROM 1 text into {bank: Buffer} (declared, untrimmed bank lengths). */
export function parseBsrom(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const banks = {};
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i >= lines.length || lines[i].trim() !== 'BSROM 1') throw new Error('Not a BSROM 1 file');
  i++;
  while (i < lines.length) {
    const line = lines[i].trim();
    i++;
    if (!line || line.startsWith(';')) continue;
    const m = /^BANK\s+(\d+)\s+(\d+)$/.exec(line);
    if (!m) throw new Error(`Bad BSROM line: ${line}`);
    const bank = Number(m[1]);
    const len = Number(m[2]);
    if (!Number.isInteger(bank) || bank < 0 || bank > 255) throw new Error(`Bad BSROM bank ${bank}`);
    if (!Number.isInteger(len) || len < 0 || len > 65536) throw new Error(`Bad BSROM bank length ${len}`);
    let b64 = '';
    while (i < lines.length && b64.length < Math.ceil(len / 3) * 4) {
      const l = lines[i].trim();
      if (l.startsWith('BANK') || l.startsWith(';')) break;
      b64 += l;
      i++;
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < len) throw new Error(`BSROM bank ${bank} truncated (${buf.length} < ${len})`);
    banks[bank] = buf.subarray(0, len);
  }
  return banks;
}

/**
 * Build a TEXPOLY texture block.
 * palette: array of RGB triples (length = 1<<bpp); indexAt(x,y) -> palette index.
 */
export function makeTextureBlock(width, height, bpp, palette, keyIndex, indexAt) {
  const colors = 1 << bpp;
  const logW = Math.log2(width);
  const logH = Math.log2(height);
  if (!Number.isInteger(logW) || !Number.isInteger(logH)) throw new Error('texture dimensions must be powers of two');
  if (logW < 1 || logW > 8 || logH < 1 || logH > 8) throw new Error('texture log2 dimensions out of range 1..8');
  const paletteOffset = 8;
  const dataOffset = paletteOffset + colors * 3;
  const rowBytes = Math.ceil((width * bpp) / 8);
  const dataBytes = rowBytes * height;
  const total = dataOffset + dataBytes;
  const bytes = Buffer.alloc(total);
  const mode = bpp === 1 ? 0 : bpp === 2 ? 1 : bpp === 4 ? 2 : 3;
  bytes[0] = mode | (keyIndex !== null && keyIndex !== undefined ? 0x80 : 0);
  bytes[1] = logW;
  bytes[2] = logH;
  bytes[3] = keyIndex === null || keyIndex === undefined ? 0 : keyIndex & 0xff;
  bytes[4] = paletteOffset & 255; bytes[5] = (paletteOffset >> 8) & 255;
  bytes[6] = dataOffset & 255; bytes[7] = (dataOffset >> 8) & 255;
  for (let i = 0; i < colors; i++) {
    const rgb = palette[i] || [0, 0, 0];
    bytes[paletteOffset + i * 3] = rgb[0] & 0xff;
    bytes[paletteOffset + i * 3 + 1] = rgb[1] & 0xff;
    bytes[paletteOffset + i * 3 + 2] = rgb[2] & 0xff;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = indexAt(x, y) & (colors - 1);
      const row = dataOffset + y * rowBytes;
      if (bpp === 4) {
        const packed = x >> 1;
        if ((x & 1) === 0) bytes[row + packed] = (bytes[row + packed] & 0x0f) | (idx << 4);
        else bytes[row + packed] = (bytes[row + packed] & 0xf0) | idx;
      } else if (bpp === 2) {
        const packed = x >> 2;
        const shift = 6 - ((x & 3) << 1);
        bytes[row + packed] = (bytes[row + packed] & ~(3 << shift)) | ((idx & 3) << shift);
      } else if (bpp === 1) {
        if (idx & 1) bytes[row + (x >> 3)] |= 0x80 >> (x & 7);
      } else {
        bytes[row + x] = idx;
      }
    }
  }
  return bytes;
}

/** Decode a TEXPOLY block header, palette and palette-index pixel plane. */
export function parseTextureBlock(bytes, offset = 0) {
  if (offset < 0 || offset + 8 > bytes.length) throw new Error('block header out of range');
  const modeByte = bytes[offset];
  const mode = modeByte & 3;
  const bpp = mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : 8;
  const hasKey = (modeByte & 0x80) !== 0;
  const keyIndex = hasKey ? bytes[offset + 3] : null;
  const logW = bytes[offset + 1];
  const logH = bytes[offset + 2];
  if (logW < 1 || logW > 8 || logH < 1 || logH > 8) throw new Error('bad texture log2 size');
  const width = 1 << logW;
  const height = 1 << logH;
  const paletteOffset = bytes.readUInt16LE(offset + 4);
  const dataOffset = bytes.readUInt16LE(offset + 6);
  const colors = 1 << bpp;
  const palette = [];
  for (let i = 0; i < colors; i++) {
    const p = offset + paletteOffset + i * 3;
    palette.push([bytes[p], bytes[p + 1], bytes[p + 2]]);
  }
  const rowBytes = Math.ceil((width * bpp) / 8);
  const dataBytes = rowBytes * height;
  const sizeBytes = dataOffset + dataBytes;
  if (offset + sizeBytes > bytes.length) throw new Error(`texture block exceeds data (${offset + sizeBytes} > ${bytes.length})`);
  const indices = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = offset + dataOffset + y * rowBytes;
    for (let x = 0; x < width; x++) {
      let idx;
      if (bpp === 4) {
        const packed = bytes[row + (x >> 1)];
        idx = (x & 1) ? (packed & 15) : (packed >> 4);
      } else if (bpp === 2) {
        const packed = bytes[row + (x >> 2)];
        const shift = 6 - ((x & 3) << 1);
        idx = (packed >> shift) & 3;
      } else if (bpp === 1) {
        idx = (bytes[row + (x >> 3)] >> (7 - (x & 7))) & 1;
      } else {
        idx = bytes[row + x];
      }
      indices[y * width + x] = idx;
    }
  }
  return {
    modeByte, mode, bpp, keyIndex, hasKey, width, height, logW, logH,
    paletteOffset, dataOffset, rowBytes, dataBytes, sizeBytes, palette, indices,
  };
}

// ---------------------------------------------------------------------------
// NES PPU state capture (authentic, deterministic)
// ---------------------------------------------------------------------------
const PPU_MIRROR_NAMES = ['horizontal', 'vertical'];

function captureSnapshot(p, m, completedFrame) {
  const firstLineSprites = { line: p._sprLine, valid: !!p._sprValid, count: 0, entries: [] };
  if (p._sprValid && p._sprLine === 0) {
    firstLineSprites.count = p._sprCount;
    for (let i = 0; i < p._sprCount; i++) {
      const e = p._sprEntries[i];
      firstLineSprites.entries.push({
        index: e.index,
        x: e.x,
        palette: e.palette,
        priority: e.priority,
        colors: Array.from(e.colors),
      });
    }
  }
  return {
    completedFrame,
    ppuFrame: p.frame,
    ppu: {
      ctrl: p.ctrl & 0xff,
      mask: p.mask & 0xff,
      status: p.status & 0xff,
      oamAddr: p.oamAddr & 0xff,
      v: p.v & 0x7fff,
      t: p.t & 0x7fff,
      fineX: p.fineX & 7,
      w: p.w & 1,
      readBuffer: p.readBuffer & 0xff,
      mirroring: p.mirroring,
      palette: Array.from(p.palette),
      paletteNes: Array.from(p.palette),
      vram: Buffer.from(p.vram),
      oam: Buffer.from(p.oam),
      firstLineSprites,
    },
    mapper: {
      prgBank: m.prgBank & 0x0f,
      chrBank0FD: m.chrBank0FD & 0x1f,
      chrBank0FE: m.chrBank0FE & 0x1f,
      chrBank1FD: m.chrBank1FD & 0x1f,
      chrBank1FE: m.chrBank1FE & 0x1f,
      latch0: m.latch0 === 0xfe ? 0xfe : 0xfd,
      latch1: m.latch1 === 0xfe ? 0xfe : 0xfd,
      mirroring: m.mirroring,
      chrBankCount: m.chrBankCount,
      prgBankCount: m.prgBankCount,
    },
  };
}

/**
 * Boot the real ROM deterministically and capture the authentic PPU/mapper
 * state at the start of the PPU frame that renders completed frame N, plus the
 * visible-time register writes and the reference harness RGB frame.
 *
 * Frame numbering matches tools/punchout/refnes/capture.mjs: completed frame N
 * is the framebuffer after N stepFrame() calls, rendered during PPU frame N-1.
 */
export function captureFrameState(rom, completedFrame = DEFAULT_FRAME) {
  if (!Number.isInteger(completedFrame) || completedFrame < 2) {
    throw new Error('completedFrame must be an integer >= 2');
  }
  const nes = new NES(rom, { traceApu: false });
  const p = nes.ppu;
  const m = nes.mapper;
  const targetPpuFrame = completedFrame - 1;
  let snapshot = null;
  const writes = [];
  const dmaEvents = [];

  const hadTick = Object.prototype.hasOwnProperty.call(p, 'tickDot');
  const hadWrite = Object.prototype.hasOwnProperty.call(p, 'cpuWrite');
  const hadDma = Object.prototype.hasOwnProperty.call(p, 'writeDma');
  const origTickDot = p.tickDot;
  const origCpuWrite = p.cpuWrite;
  const origWriteDma = p.writeDma;

  p.tickDot = function patchedTickDot() {
    origTickDot.call(p);
    if (!snapshot && p.frame === targetPpuFrame && p.scanline === 0 && p.dot === 0) {
      snapshot = captureSnapshot(p, m, completedFrame);
    }
  };
  p.cpuWrite = function patchedCpuWrite(reg, value) {
    if (snapshot && p.frame === targetPpuFrame && p.scanline <= SCREEN_H - 1) {
      writes.push({ scanline: p.scanline, dot: p.dot, reg: reg & 7, value: value & 0xff });
    }
    return origCpuWrite.call(p, reg, value);
  };
  p.writeDma = function patchedWriteDma(bytesOrPage) {
    if (snapshot && p.frame === targetPpuFrame && p.scanline <= SCREEN_H - 1) {
      dmaEvents.push({ scanline: p.scanline, dot: p.dot, bytes: Buffer.from(bytesOrPage) });
    }
    return origWriteDma.call(p, bytesOrPage);
  };

  try {
    while (p.frame < completedFrame) nes.stepInstruction();
  } finally {
    if (hadTick) p.tickDot = origTickDot; else delete p.tickDot;
    if (hadWrite) p.cpuWrite = origCpuWrite; else delete p.cpuWrite;
    if (hadDma) p.writeDma = origWriteDma; else delete p.writeDma;
  }
  if (!snapshot) throw new Error(`failed to snapshot PPU frame ${targetPpuFrame}`);

  const rgb = Buffer.from(p.getFrameRgb());
  const indexed = Buffer.from(p.getFrameIndexed());
  const nonBlankPixels = countNonBlankPixels(rgb);
  const reference = {
    width: SCREEN_W,
    height: SCREEN_H,
    frame: completedFrame,
    ppuFrame: targetPpuFrame,
    rgb,
    indexed,
    sha256: sha256(rgb),
    nonBlankPixels,
  };
  return { snapshot, writes, dmaEvents, reference, nes };
}

function countNonBlankPixels(rgb) {
  let n = 0;
  for (let i = 0; i + 2 < rgb.length; i += 3) {
    if (rgb[i] !== 0 || rgb[i + 1] !== 0 || rgb[i + 2] !== 0) n++;
  }
  return n;
}

/** Dump the selected background/sprite pattern tables from MMC2 CHR banks. */
export function dumpSelectedPatternTables(rom, snapshot) {
  const banks = {};
  const mapper = snapshot.mapper;
  const want = [
    ['chrBank0FD', mapper.chrBank0FD],
    ['chrBank0FE', mapper.chrBank0FE],
    ['chrBank1FD', mapper.chrBank1FD],
    ['chrBank1FE', mapper.chrBank1FE],
  ];
  for (const [role, bank] of want) {
    const offset = (bank & 0x1f) * 4096;
    banks[role] = {
      bank,
      bankOffset: offset,
      bytes: Buffer.from(rom.chr.subarray(offset, offset + 4096)),
      sha256: sha256(rom.chr.subarray(offset, offset + 4096)),
    };
  }
  return banks;
}

// ---------------------------------------------------------------------------
// Software PPU / MMC2 frame decoder (state -> layers + RGB)
// ---------------------------------------------------------------------------
const PALETTE_RGB_FLAT = new Uint8Array(64 * 3);
for (let i = 0; i < 64; i++) {
  PALETTE_RGB_FLAT[i * 3] = NES_PALETTE_RGB[i][0];
  PALETTE_RGB_FLAT[i * 3 + 1] = NES_PALETTE_RGB[i][1];
  PALETTE_RGB_FLAT[i * 3 + 2] = NES_PALETTE_RGB[i][2];
}

/**
 * Decode the visible PPU frame (scanlines 0..239) from a captured start-of-frame
 * state. Reproduces the reference harness's rendering rules:
 *   - loopy v/t/fineX scroll + horizontal/vertical increment and copies
 *   - nametable mirroring, attribute quadrants (2x2 tiles per palette group)
 *   - MMC2 CHR latch switching on pattern high-byte fetches of tiles $FD/$FE
 *   - up to 8 sprites per scanline in OAM order, 8x8/8x16, flips, palettes,
 *     behind-background priority, left-8 clipping, greyscale, backdrop
 *   - mid-frame CPU register writes traced during the frame
 * Returns final RGB, indexed framebuffer, separated layer data and sprite tile
 * grids ready for asset baking.
 */
export function decodePpuFrame(snapshot, rom, options = {}) {
  const chr = rom.chr;
  const chrBankCount = Math.floor(chr.length / 4096);
  const ppu = snapshot.ppu;
  const mapper = snapshot.mapper;
  let ctrl = ppu.ctrl & 0xff;
  let mask = ppu.mask & 0xff;
  let v = ppu.v & 0x7fff;
  let t = ppu.t & 0x7fff;
  let fineX = ppu.fineX & 7;
  let w = ppu.w & 1;
  let oamAddr = ppu.oamAddr & 0xff;
  const palette = Uint8Array.from(ppu.palette);
  const vram = Uint8Array.from(ppu.vram);
  const oam = Uint8Array.from(ppu.oam);
  const mirroring = (mapper.mirroring || ppu.mirroring) === 'vertical' ? 'vertical' : 'horizontal';

  let chrBank0FD = mapper.chrBank0FD & 0x1f;
  let chrBank0FE = mapper.chrBank0FE & 0x1f;
  let chrBank1FD = mapper.chrBank1FD & 0x1f;
  let chrBank1FE = mapper.chrBank1FE & 0x1f;
  let latch0 = mapper.latch0 === 0xfe ? 0xfe : 0xfd;
  let latch1 = mapper.latch1 === 0xfe ? 0xfe : 0xfd;

  const resolveChrBank = (bank) => {
    if ((chrBankCount & (chrBankCount - 1)) === 0) return bank & (chrBankCount - 1);
    return bank % chrBankCount;
  };
  const latchEvents = [];
  const tileLog = { bgFetches: 0, spriteFetches: 0 };

  function patternRead(addr) {
    addr &= 0x3fff;
    if (addr >= 0x2000) return 0;
    const isLow = addr < 0x1000;
    const bankReg = isLow ? (latch0 === 0xfd ? chrBank0FD : chrBank0FE) : (latch1 === 0xfd ? chrBank1FD : chrBank1FE);
    const bank = resolveChrBank(bankReg & 0x1f);
    const off = bank * 4096 + (addr & 0x0fff);
    const value = off < chr.length ? chr[off] : 0;
    if (isLow) {
      if (addr >= 0x0fd8 && addr <= 0x0fdf) {
        if (latch0 !== 0xfd) latchEvents.push({ table: 0, from: latch0, to: 0xfd, addr });
        latch0 = 0xfd;
      } else if (addr >= 0x0fe8 && addr <= 0x0fef) {
        if (latch0 !== 0xfe) latchEvents.push({ table: 0, from: latch0, to: 0xfe, addr });
        latch0 = 0xfe;
      }
    } else {
      if (addr >= 0x1fd8 && addr <= 0x1fdf) {
        if (latch1 !== 0xfd) latchEvents.push({ table: 1, from: latch1, to: 0xfd, addr });
        latch1 = 0xfd;
      } else if (addr >= 0x1fe8 && addr <= 0x1fef) {
        if (latch1 !== 0xfe) latchEvents.push({ table: 1, from: latch1, to: 0xfe, addr });
        latch1 = 0xfe;
      }
    }
    return value;
  }

  function ntOffset(addr) {
    const a = addr & 0x0fff;
    if (mirroring === 'vertical') return (((a >> 10) & 1) << 10) | (a & 0x03ff);
    return (((a >> 11) & 1) << 10) | (a & 0x03ff);
  }
  function paletteIndex(addr) {
    let i = addr & 0x1f;
    if ((i & 0x13) === 0x10) i &= ~0x10;
    return i;
  }
  function ppuBusRead(addr) {
    addr &= 0x3fff;
    if (addr < 0x2000) return patternRead(addr);
    if (addr < 0x3f00) return vram[ntOffset(addr)];
    return palette[paletteIndex(addr)];
  }

  function incrementY() {
    if ((v & 0x7000) !== 0x7000) {
      v = (v + 0x1000) & 0x7fff;
    } else {
      v &= 0x0fff;
      let y = (v & 0x03e0) >> 5;
      if (y === 29) {
        y = 0;
        v ^= 0x0800;
      } else if (y === 31) {
        y = 0;
      } else {
        y++;
      }
      v = (v & 0x7c1f) | (y << 5);
    }
  }
  function copyHorizontal() {
    v = (v & 0x7be0) | (t & 0x041f);
  }
  function copyVertical() {
    // Only used if a pre-render copy is ever replayed; kept for parity.
    v = (v & 0x041f) | (t & 0x7be0);
  }

  // Background fetch state (mirrors PPU2C02 cache semantics).
  const bgColors = new Uint8Array(8);
  const bgCache = { s: -1, v: -1, ctrl: -1, low: 0, high: 0, palette: 0 };
  let bgTilesFetched = 0;

  function fetchBgTile(s) {
    const baseCol = v & 0x1f;
    const total = baseCol + s;
    const col = total & 0x1f;
    const ntX = ((v >> 10) & 1) ^ ((total >> 5) & 1);
    const ntY = (v >> 11) & 1;
    const coarseY = (v >> 5) & 0x1f;
    const fineY = (v >> 12) & 0x07;
    const ntAddr = 0x2000 | (ntY << 11) | (ntX << 10) | (coarseY << 5) | col;
    const tile = ppuBusRead(ntAddr) & 0xff;
    const attrAddr = 0x23c0 | (ntY << 11) | (ntX << 10) | ((coarseY >> 2) << 3) | (col >> 2);
    const attr = ppuBusRead(attrAddr) & 0xff;
    const shift = ((coarseY & 2) << 1) | (col & 2);
    const pal = (attr >> shift) & 3;
    const patBase = (ctrl & 0x10) ? 0x1000 : 0x0000;
    const patAddr = patBase | (tile << 4) | fineY;
    const low = ppuBusRead(patAddr) & 0xff;
    const high = ppuBusRead(patAddr + 8) & 0xff;
    for (let i = 0; i < 8; i++) {
      const bit = 7 - i;
      bgColors[i] = ((low >> bit) & 1) | (((high >> bit) & 1) << 1);
    }
    bgCache.s = s;
    bgCache.v = v;
    bgCache.ctrl = ctrl;
    bgCache.low = low;
    bgCache.high = high;
    bgCache.palette = pal;
    bgTilesFetched++;
  }

  // Prepared sprites for the current scanline (initial line 0 came from the
  // pre-render prepare inside the reference PPU).
  let sprEntries = [];
  let sprCount = 0;
  let sprLine = ppu.firstLineSprites && ppu.firstLineSprites.valid ? ppu.firstLineSprites.line : -2;
  let sprValid = !!(ppu.firstLineSprites && ppu.firstLineSprites.valid);
  if (sprValid) {
    sprEntries = ppu.firstLineSprites.entries.map((e) => ({
      index: e.index, x: e.x, palette: e.palette, priority: !!e.priority, colors: Uint8Array.from(e.colors),
    }));
    sprCount = sprEntries.length;
  }
  let spriteOverflow = false;
  let sprite0Hit = false;
  let sprite0HitPixel = null;
  const spriteGrids = new Map(); // oamIndex -> effective screen-oriented tile grid

  function recordSpriteLine(entry, line) {
    const base = entry.index * 4;
    const sy = oam[base];
    const top = sy + 1;
    const height = (ctrl & 0x20) ? 16 : 8;
    const row = line - top;
    if (row < 0 || row >= height) return;
    let grid = spriteGrids.get(entry.index);
    if (!grid) {
      grid = {
        oamIndex: entry.index,
        oamY: sy,
        oamX: oam[base + 3],
        attr: oam[base + 2],
        tile: oam[base + 1],
        palette: entry.palette,
        priority: entry.priority,
        flipH: (oam[base + 2] & 0x40) !== 0,
        flipV: (oam[base + 2] & 0x80) !== 0,
        height,
        rows: new Array(height).fill(null),
      };
      spriteGrids.set(entry.index, grid);
    }
    // entry.colors is already horizontally flipped into screen orientation and
    // row selection already applied vertical flip.
    grid.rows[row] = Uint8Array.from(entry.colors);
  }

  function prepareSpritesForLine(line) {
    sprLine = line;
    sprValid = true;
    sprEntries = [];
    sprCount = 0;
    if (line < 0 || line >= SCREEN_H) return;
    const height = (ctrl & 0x20) ? 16 : 8;
    let count = 0;
    for (let i = 0; i < 64; i++) {
      const base = i * 4;
      const sy = oam[base];
      const row = line - (sy + 1);
      if (row < 0 || row >= height) continue;
      if (count >= 8) {
        spriteOverflow = true;
        break;
      }
      const tile = oam[base + 1];
      const attr = oam[base + 2];
      const sx = oam[base + 3];
      const flipV = (attr & 0x80) !== 0;
      const flipH = (attr & 0x40) !== 0;
      const pal = attr & 0x03;
      const priority = (attr & 0x20) !== 0;
      let low;
      let high;
      if (height === 8) {
        const patBase = (ctrl & 0x08) ? 0x1000 : 0x0000;
        const r = flipV ? 7 - row : row;
        const addr = patBase | (tile << 4) | r;
        low = ppuBusRead(addr) & 0xff;
        high = ppuBusRead(addr + 8) & 0xff;
      } else {
        const patBase = (tile & 1) ? 0x1000 : 0x0000;
        const tileNum = tile & 0xfe;
        const r = flipV ? 15 - row : row;
        const t2 = tileNum + (r >= 8 ? 1 : 0);
        const r2 = r & 7;
        const addr = patBase | (t2 << 4) | r2;
        low = ppuBusRead(addr) & 0xff;
        high = ppuBusRead(addr + 8) & 0xff;
      }
      const colors = new Uint8Array(8);
      for (let c = 0; c < 8; c++) {
        const srcCol = flipH ? 7 - c : c;
        const bit = 7 - srcCol;
        colors[c] = ((low >> bit) & 1) | (((high >> bit) & 1) << 1);
      }
      const entry = { index: i, x: sx, palette: pal, priority, colors };
      sprEntries.push(entry);
      count++;
      tileLog.spriteFetches++;
      recordSpriteLine(entry, line);
    }
    sprCount = count;
  }

  // Framebuffers and separated layers.
  const PIXELS = SCREEN_W * SCREEN_H;
  const rgb = Buffer.alloc(PIXELS * 3);
  const indexed = new Uint8Array(PIXELS);
  const bgLayer = new Uint8Array(PIXELS); // BG-only master palette index (after clip/greyscale)
  const bgOpaque = new Uint8Array(PIXELS); // 1 where NES BG color index != 0
  const bgPaletteId = new Uint8Array(PIXELS); // 0..3 (valid where opaque, or backdrop palette)
  const sprLayer = new Int16Array(PIXELS).fill(-1); // opaque sprite candidate master palette index
  const sprVisible = new Uint8Array(PIXELS); // 1 when final pixel chosen from sprite layer
  const sprOamAt = new Int16Array(PIXELS).fill(-1);
  const sprPriorityAt = new Uint8Array(PIXELS);
  const stats = {
    bgPixels: 0, spritePixels: 0, backdropPixels: 0,
    behindBgRawPixels: 0, behindBgVisiblePixels: 0,
    behindBgHiddenPixels: 0, behindBgOverBackdropPixels: 0,
    leftClipBgPixels: 0, leftClipSpritePixels: 0,
    spriteOverflow: false, sprite0Hit: false,
  };

  // Trace events sorted and applied before dot action.
  const writes = (options.writes || []).slice();
  const dmaEvents = (options.dmaEvents || []).slice();
  writes.sort((a, b) => (a.scanline - b.scanline) || (a.dot - b.dot));
  dmaEvents.sort((a, b) => (a.scanline - b.scanline) || (a.dot - b.dot));
  let wIdx = 0;
  let dmaIdx = 0;

  function applyWrite(ev) {
    const reg = ev.reg;
    const value = ev.value & 0xff;
    switch (reg) {
      case 0: {
        ctrl = value;
        t = (t & 0x73ff) | ((value & 0x03) << 10);
        break;
      }
      case 1:
        mask = value;
        break;
      case 3:
        oamAddr = value;
        break;
      case 4:
        oam[oamAddr & 0xff] = value;
        oamAddr = (oamAddr + 1) & 0xff;
        break;
      case 5: {
        if (w === 0) {
          fineX = value & 0x07;
          t = (t & 0x7fe0) | (value >> 3);
          w = 1;
        } else {
          t = (t & 0x0c1f) | ((value & 0x07) << 12) | ((value >> 3) << 5);
          w = 0;
        }
        break;
      }
      case 6: {
        if (w === 0) {
          t = (t & 0x00ff) | ((value & 0x3f) << 8);
          w = 1;
        } else {
          t = (t & 0x7f00) | value;
          v = t;
          w = 0;
        }
        break;
      }
      case 7: {
        const addr = v & 0x3fff;
        if (addr >= 0x3f00) palette[paletteIndex(addr)] = value & 0x3f;
        else if (addr >= 0x2000) vram[ntOffset(addr)] = value;
        v = (v + ((ctrl & 0x04) ? 32 : 1)) & 0x7fff;
        break;
      }
      default:
        break;
    }
  }
  function applyDma(ev) {
    for (let i = 0; i < 256; i++) {
      oam[oamAddr & 0xff] = ev.bytes[i] & 0xff;
      oamAddr = (oamAddr + 1) & 0xff;
    }
  }
  function applyEvents(line, dot) {
    while (dmaIdx < dmaEvents.length && (dmaEvents[dmaIdx].scanline < line || (dmaEvents[dmaIdx].scanline === line && dmaEvents[dmaIdx].dot <= dot))) {
      applyDma(dmaEvents[dmaIdx++]);
    }
    while (wIdx < writes.length && (writes[wIdx].scanline < line || (writes[wIdx].scanline === line && writes[wIdx].dot <= dot))) {
      applyWrite(writes[wIdx++]);
    }
  }

  function renderPixel(line, x) {
    const off = line * SCREEN_W + x;
    let colorIndex;
    let outBgIndex;
    if (!(mask & 0x18)) {
      colorIndex = palette[0] & 0x3f;
      if (mask & 0x01) colorIndex &= 0x30;
      bgCache.s = -1;
      outBgIndex = colorIndex;
      bgLayer[off] = outBgIndex;
      bgOpaque[off] = 0;
      bgPaletteId[off] = 0;
      stats.backdropPixels++;
      // Sprites are not rendered and BG fetch cache invalidated.
      const rgbOff = off * 3;
      rgb[rgbOff] = PALETTE_RGB_FLAT[colorIndex * 3];
      rgb[rgbOff + 1] = PALETTE_RGB_FLAT[colorIndex * 3 + 1];
      rgb[rgbOff + 2] = PALETTE_RGB_FLAT[colorIndex * 3 + 2];
      indexed[off] = colorIndex;
      return;
    }

    const s = (fineX + x) >> 3;
    if (s !== bgCache.s || v !== bgCache.v || ctrl !== bgCache.ctrl) {
      fetchBgTile(s);
    }
    const px = (fineX + x) & 7;
    const bgColorRaw = bgColors[px];
    const bgPal = bgCache.palette;
    const showBg = (mask & 0x08) !== 0 && (x >= 8 || (mask & 0x02) !== 0);
    const bgColor = showBg ? bgColorRaw : 0;
    if (!showBg && bgColorRaw !== 0) stats.leftClipBgPixels++;

    if (!sprValid || sprLine !== line) {
      prepareSpritesForLine(line);
    }

    let sprColor = 0;
    let sprPal = 0;
    let sprPriority = false;
    let sprIndex = -1;
    let sprite0Opaque = false;
    if ((mask & 0x10) !== 0 && (x >= 8 || (mask & 0x04) !== 0)) {
      for (let i = 0; i < sprCount; i++) {
        const e = sprEntries[i];
        const dx = x - e.x;
        if (dx >= 0 && dx < 8) {
          const c = e.colors[dx];
          if (c !== 0) {
            sprColor = c;
            sprPal = e.palette;
            sprPriority = e.priority;
            sprIndex = e.index;
            sprite0Opaque = e.index === 0;
            break;
          }
        }
        if (i === 0 && sprIndex === -1) sprite0Opaque = false;
      }
    } else if ((mask & 0x10) !== 0) {
      // left-8 clipped sprite pixels
      for (let i = 0; i < sprCount; i++) {
        const e = sprEntries[i];
        const dx = x - e.x;
        if (dx >= 0 && dx < 8 && e.colors[dx] !== 0) { stats.leftClipSpritePixels++; break; }
      }
    }

    if (sprite0Opaque && bgColor !== 0) {
      sprite0Hit = true;
      if (!sprite0HitPixel) sprite0HitPixel = [x, line];
    }

    // Sprite candidate layer (before priority decision).
    if (sprColor !== 0) {
      const sprIdx = palette[0x10 + sprPal * 4 + sprColor] & 0x3f;
      const sprOut = (mask & 0x01) ? (sprIdx & 0x30) : sprIdx;
      sprLayer[off] = sprOut;
      sprOamAt[off] = sprIndex;
      sprPriorityAt[off] = sprPriority ? 1 : 0;
      if (sprPriority) {
        stats.behindBgRawPixels++;
        if (bgColor !== 0) stats.behindBgHiddenPixels++;
      }
    }

    let outSprIndex = -1;
    if (sprColor !== 0 && !(sprPriority && bgColor !== 0)) {
      colorIndex = palette[0x10 + sprPal * 4 + sprColor] & 0x3f;
      outSprIndex = sprIndex;
    } else if (bgColor !== 0) {
      colorIndex = palette[bgPal * 4 + bgColor] & 0x3f;
    } else {
      colorIndex = palette[0] & 0x3f;
    }
    if (mask & 0x01) colorIndex &= 0x30;

    // Background-only layer value (independent of sprites).
    const bgMaster = bgColor !== 0
      ? (palette[bgPal * 4 + bgColor] & 0x3f)
      : (palette[0] & 0x3f);
    outBgIndex = (mask & 0x01) ? (bgMaster & 0x30) : bgMaster;
    bgLayer[off] = outBgIndex;
    bgOpaque[off] = bgColor !== 0 ? 1 : 0;
    bgPaletteId[off] = bgColor !== 0 ? bgPal : 0;

    if (outSprIndex >= 0) {
      sprVisible[off] = 1;
      stats.spritePixels++;
    } else if (bgColor !== 0) {
      stats.bgPixels++;
    } else {
      stats.backdropPixels++;
    }
    if (sprColor !== 0 && sprPriority) {
      if (bgColor !== 0) {
        if (outSprIndex < 0) stats.behindBgVisiblePixels++; // not visible over BG
      } else {
        stats.behindBgOverBackdropPixels++;
      }
    }
    indexed[off] = colorIndex;
    const rgbOff = off * 3;
    rgb[rgbOff] = PALETTE_RGB_FLAT[colorIndex * 3];
    rgb[rgbOff + 1] = PALETTE_RGB_FLAT[colorIndex * 3 + 1];
    rgb[rgbOff + 2] = PALETTE_RGB_FLAT[colorIndex * 3 + 2];
  }

  // Scanlines 0..239, dots 0..340 (mirrors PPU2C02.tickDot).
  for (let line = 0; line < SCREEN_H; line++) {
    for (let dot = 0; dot < 341; dot++) {
      applyEvents(line, dot);
      const rendering = (mask & 0x18) !== 0;
      if (dot < 256) {
        renderPixel(line, dot);
      } else if (dot === 256) {
        if (rendering) incrementY();
      } else if (dot === 257) {
        if (rendering) {
          copyHorizontal();
          const nextLine = line + 1;
          if (nextLine < SCREEN_H) prepareSpritesForLine(nextLine);
        }
      }
    }
  }

  stats.spriteOverflow = spriteOverflow;
  stats.sprite0Hit = sprite0Hit;
  // Effective sprite draws per frame: distinguish "behind BG visible" from
  // "behind BG that loses to opaque BG". Only the latter needs special care
  // for a painter's-algorithm TEXPOLY draw order; both are tracked.
  const behindBgPixels = stats.behindBgHiddenPixels + stats.behindBgOverBackdropPixels;
  const behindBgOverOpaquePixels = stats.behindBgHiddenPixels;

  return {
    width: SCREEN_W,
    height: SCREEN_H,
    rgb,
    indexed,
    layers: {
      bg: bgLayer,
      bgOpaque,
      bgPaletteId,
      sprite: sprLayer,
      spriteVisible: sprVisible,
      spriteOam: sprOamAt,
      spritePriority: sprPriorityAt,
    },
    spriteGrids,
    stats: {
      ...stats,
      behindBgPixels,
      behindBgOverOpaquePixels,
      bgTilesFetched,
      spriteFetches: tileLog.spriteFetches,
      latchEventCount: latchEvents.length,
    },
    latchEvents,
    finalState: {
      ctrl, mask, v, t, fineX, w, oamAddr,
      latch0, latch1, chrBank0FD, chrBank0FE, chrBank1FD, chrBank1FE,
      palette: Array.from(palette),
      vram: Buffer.from(vram),
      oam: Buffer.from(oam),
    },
    unresolvedWriteCount: Math.max(0, writes.length - wIdx),
    unresolvedDmaCount: Math.max(0, dmaEvents.length - dmaIdx),
  };
}

/** Compare two RGB buffers (width*height*3) and return mismatch statistics. */
export function compareRgb(actualRgb, expectedRgb, width = SCREEN_W, height = SCREEN_H) {
  assert(actualRgb.length === expectedRgb.length, `RGB buffer size mismatch: ${actualRgb.length} vs ${expectedRgb.length}`);
  let mismatchedPixels = 0;
  let maxChannelDelta = 0;
  let totalAbsDelta = 0;
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  const pixels = width * height;
  for (let p = 0; p < pixels; p++) {
    const i = p * 3;
    const dr = Math.abs(actualRgb[i] - expectedRgb[i]);
    const dg = Math.abs(actualRgb[i + 1] - expectedRgb[i + 1]);
    const db = Math.abs(actualRgb[i + 2] - expectedRgb[i + 2]);
    if (dr || dg || db) {
      mismatchedPixels++;
      if (dr > maxChannelDelta) maxChannelDelta = dr;
      if (dg > maxChannelDelta) maxChannelDelta = dg;
      if (db > maxChannelDelta) maxChannelDelta = db;
      totalAbsDelta += dr + dg + db;
      const x = p % width;
      const y = (p / width) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return {
    width, height,
    mismatchedPixels,
    maxChannelDelta,
    totalAbsDelta,
    mismatchBBox: mismatchedPixels ? [minX, minY, maxX, maxY] : null,
    actualSha256: sha256(actualRgb),
    expectedSha256: sha256(expectedRgb),
    exact: mismatchedPixels === 0,
  };
}

// ---------------------------------------------------------------------------
// Layer -> asset baking (BG block + sprite atlas + quad draw list)
// ---------------------------------------------------------------------------
function buildBgAsset(decoded) {
  const usedRgb = new Map(); // packed -> [r,g,b]
  const bgRgb = new Uint8Array(SCREEN_W * SCREEN_H * 3);
  for (let p = 0; p < SCREEN_W * SCREEN_H; p++) {
    const idx = decoded.layers.bg[p] & 0x3f;
    const rgb = NES_PALETTE_RGB[idx];
    bgRgb[p * 3] = rgb[0];
    bgRgb[p * 3 + 1] = rgb[1];
    bgRgb[p * 3 + 2] = rgb[2];
    usedRgb.set(rgbPacked(rgb), copyRgbTriple(rgb));
  }
  // Index 0 is always black (used by NES rows 240..255).
  usedRgb.set(0, [0, 0, 0]);
  const uniqueColors = [...usedRgb.entries()].sort((a, b) => a[0] - b[0]);
  if (uniqueColors.length > 16) {
    throw new Error(`background uses ${uniqueColors.length} unique colors (>16); cannot fit one 4bpp block`);
  }
  const palette = [];
  for (let i = 0; i < 16; i++) {
    if (i === 0) palette.push([0, 0, 0]);
    else if (i < uniqueColors.length) palette.push(uniqueColors[i][1].slice());
    else palette.push([0, 0, 0]);
  }
  // Ensure black is at index 0 regardless of sorting order.
  const packToPalette = new Map();
  packToPalette.set(0, 0);
  let next = 1;
  for (const [packed, rgb] of uniqueColors) {
    if (packed === 0) continue;
    packToPalette.set(packed, next);
    palette[next] = rgb.slice();
    next++;
  }
  for (let i = next; i < 16; i++) palette[i] = [0, 0, 0];
  const indices = new Uint8Array(BG_BLOCK_W * BG_BLOCK_H);
  for (let y = 0; y < BG_BLOCK_H; y++) {
    for (let x = 0; x < BG_BLOCK_W; x++) {
      if (y >= SCREEN_H) {
        indices[y * BG_BLOCK_W + x] = 0; // black bottom 16 rows
      } else {
        const p = y * SCREEN_W + x;
        const rgb = [bgRgb[p * 3], bgRgb[p * 3 + 1], bgRgb[p * 3 + 2]];
        indices[y * BG_BLOCK_W + x] = packToPalette.get(rgbPacked(rgb));
      }
    }
  }
  const block = makeTextureBlock(BG_BLOCK_W, BG_BLOCK_H, BG_BLOCK_BPP, palette, null, (x, y) => indices[y * BG_BLOCK_W + x]);
  return {
    block, palette, indices, width: BG_BLOCK_W, height: BG_BLOCK_H, bpp: BG_BLOCK_BPP,
    keyIndex: null, uniqueColorCount: next, backgroundLayerRgb: bgRgb,
  };
}

function nextPowerOfTwoAtLeast(n) {
  let v = 1;
  while (v < n) v <<= 1;
  return v;
}

function buildSpriteAsset(decoded, snapshot) {
  const paletteRam = snapshot.ppu.palette;
  const grey = (snapshot.ppu.mask & 0x01) !== 0;
  const oam = snapshot.ppu.oam;
  // Build canonical (unflipped) 8x8 cells for each OAM sprite that actually
  // produced pattern data during the frame.
  const cells = []; // { key, rows: Array(64) of packed RGB or null, firstOamIndex }
  const cellMap = new Map();
  const spriteRecords = []; // one per OAM entry, ascending index
  const opaqueColors = new Map();

  function masterColorFor(colorValue, pal) {
    if (!colorValue) return null;
    let idx = paletteRam[0x10 + (pal & 3) * 4 + colorValue] & 0x3f;
    if (grey) idx &= 0x30;
    return NES_PALETTE_RGB[idx];
  }

  function addCell(rows) {
    // rows: array of 64 entries, each null or packed RGB
    let key = '';
    for (let i = 0; i < 64; i++) key += rows[i] === null ? '----' : rows[i].toString(16).padStart(6, '0');
    let cellId = cellMap.get(key);
    if (cellId === undefined) {
      cellId = cells.length;
      cellMap.set(key, cellId);
      cells.push({ id: cellId, key, rows: rows.slice() });
      for (const rgb of rows) {
        if (rgb !== null) opaqueColors.set(rgb, rgbToTriple(rgb));
      }
    }
    return cellId;
  }
  function rgbToTriple(v) {
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }

  const sortedGrids = [...decoded.spriteGrids.values()].sort((a, b) => a.oamIndex - b.oamIndex);
  for (const grid of sortedGrids) {
    const { oamIndex, flipH, flipV, height, palette: pal, oamX, oamY, priority } = grid;
    // Canonical unflipped fetched grid: canonical(r,c) = screen(flipV?H-1-r:r, flipH?7-c:c)
    const canon = new Array(height * 8).fill(null);
    let anyOpaque = false;
    for (let r = 0; r < height; r++) {
      const screenRow = flipV ? height - 1 - r : r;
      const row = grid.rows[screenRow];
      for (let c = 0; c < 8; c++) {
        const screenCol = flipH ? 7 - c : c;
        const colorValue = row ? row[screenCol] : 0;
        const rgb = masterColorFor(colorValue, pal);
        if (rgb) {
          anyOpaque = true;
          canon[r * 8 + c] = rgbPacked(rgb);
        } else {
          canon[r * 8 + c] = null;
        }
      }
    }
    if (!anyOpaque) continue;
    const oy = oamY + 1;
    const record = {
      oamIndex, oamX, oamY, screenY: oy, height, palette: pal, priority, flipH, flipV,
      tile: grid.tile,
      cellIds: [],
      pieces: [], // { cellId, screenY, flipH, flipV }
    };
    if (height === 8) {
      const rows = canon.slice(0, 64);
      const cid = addCell(rows);
      record.cellIds.push(cid);
      record.pieces.push({ cellId: cid, screenY: oy, flipH, flipV, cellRow: 0 });
    } else {
      const topRows = canon.slice(0, 64);
      const botRows = canon.slice(64, 128);
      const topCid = addCell(topRows);
      const botCid = addCell(botRows);
      record.cellIds.push(topCid, botCid);
      // Screen top half: cellTop if !flipV else cellBottom (with vertical flip);
      // screen bottom half: cellBottom if !flipV else cellTop (with vertical flip).
      const topPieceCell = flipV ? botCid : topCid;
      const botPieceCell = flipV ? topCid : botCid;
      record.pieces.push({ cellId: topPieceCell, screenY: oy, flipH, flipV, cellRow: 0 });
      record.pieces.push({ cellId: botPieceCell, screenY: oy + 8, flipH, flipV, cellRow: 1 });
    }
    // Determine whether this sprite has any actually visible (on-screen) opaque
    // pixel in the composed reference frame; entries that only serve as CHR
    // bank-switch triggers (all-transparent pattern) are already skipped above.
    // A sprite entirely outside y 0..239 / x 0..255 can be skipped too.
    const visibleY = oy < SCREEN_H && oy + height > 0;
    const visibleX = oamX < SCREEN_W && oamX + 8 > 0;
    if (!visibleY || !visibleX) continue;
    spriteRecords.push(record);
  }

  if (opaqueColors.size > 15) {
    throw new Error(`sprite layer uses ${opaqueColors.size} unique opaque colors (>15); cannot fit one 4bpp keyed block`);
  }
  const opaqueSorted = [...opaqueColors.entries()].sort((a, b) => a[0] - b[0]);
  const palette = new Array(16).fill(null).map(() => [0, 0, 0]);
  palette[SPR_KEY_INDEX] = SPR_KEY_RGB.slice();
  const rgbToIndex = new Map();
  opaqueSorted.forEach(([packed, rgb], i) => {
    const idx = i + 1;
    palette[idx] = rgb.slice();
    rgbToIndex.set(packed, idx);
  });

  if (cells.length === 0) {
    // Degenerate case: no visible sprites.
    const block = makeTextureBlock(8, 8, SPR_BLOCK_BPP, palette, SPR_KEY_INDEX, () => SPR_KEY_INDEX);
    return {
      block, palette, width: 8, height: 8, bpp: SPR_BLOCK_BPP, keyIndex: SPR_KEY_INDEX,
      keyRgb: SPR_KEY_RGB.slice(), cols: 1, rows: 1, cells, cellCount: 0,
      opaqueColorCount: 0, drawList: [], quads: 0, spriteCount: 0, spriteRecords,
    };
  }

  // Minimal power-of-two atlas dimensions (8-pixel cells) with enough cells.
  let bestW = 0, bestH = 0, bestArea = Infinity;
  const maxDim = 256;
  for (let w = 8; w <= maxDim; w *= 2) {
    for (let h = 8; h <= maxDim; h *= 2) {
      if ((w / SPR_CELL) * (h / SPR_CELL) >= cells.length) {
        const area = w * h;
        if (area < bestArea || (area === bestArea && w <= h)) {
          bestArea = area; bestW = w; bestH = h;
        }
      }
    }
  }
  if (!bestW) throw new Error(`too many sprite cells for 4bpp atlas: ${cells.length}`);
  const cols = bestW / SPR_CELL;
  const rows = bestH / SPR_CELL;
  const cellIndexAt = (cid, x, y) => {
    const cell = cells[cid];
    const packed = cell.rows[y * 8 + x];
    if (packed === null) return SPR_KEY_INDEX;
    const idx = rgbToIndex.get(packed);
    if (idx === undefined) throw new Error('sprite color missing from atlas palette');
    return idx;
  };
  const atlasIndices = new Uint8Array(bestW * bestH).fill(SPR_KEY_INDEX);
  for (let cid = 0; cid < cells.length; cid++) {
    const cx = cid % cols;
    const cy = Math.floor(cid / cols);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        atlasIndices[(cy * 8 + y) * bestW + (cx * 8 + x)] = cellIndexAt(cid, x, y);
      }
    }
  }
  const block = makeTextureBlock(bestW, bestH, SPR_BLOCK_BPP, palette, SPR_KEY_INDEX, (x, y) => atlasIndices[y * bestW + x]);

  // Build draw list: painter's algorithm draws descending OAM index first so
  // lower OAM indices overwrite higher ones (NES OAM priority). Each entry is
  // one screen-oriented quad (8x8 piece). Behind-BG priority sprites are
  // flagged; the title frame has none.
  const drawList = [];
  const orderedSprites = spriteRecords.slice().sort((a, b) => b.oamIndex - a.oamIndex);
  for (const spr of orderedSprites) {
    for (const piece of spr.pieces) {
      const cx = piece.cellId % cols;
      const cy = Math.floor(piece.cellId / cols);
      const cellTexX = cx * SPR_CELL;
      const cellTexY = cy * SPR_CELL;
      const x0 = spr.oamX;
      const y0 = piece.screenY;
      const wVis = Math.max(0, Math.min(SPR_CELL, SCREEN_W - x0));
      const hVis = Math.max(0, Math.min(SPR_CELL, SCREEN_H - y0));
      if (wVis === 0 || hVis === 0) continue;
      // UVs in Q12.4 (16 per texel), clipped consistently for right/bottom edge.
      let uLeft, uRight;
      if (!piece.flipH) {
        uLeft = cellTexX * 16;
        uRight = (cellTexX + wVis) * 16;
      } else {
        uLeft = (cellTexX + SPR_CELL) * 16;
        uRight = (cellTexX + SPR_CELL - wVis) * 16;
      }
      let vTop, vBottom;
      if (!piece.flipV) {
        vTop = cellTexY * 16;
        vBottom = (cellTexY + hVis) * 16;
      } else {
        vTop = (cellTexY + SPR_CELL) * 16;
        vBottom = (cellTexY + SPR_CELL - hVis) * 16;
      }
      drawList.push({
        order: drawList.length,
        oamIndex: spr.oamIndex,
        cellId: piece.cellId,
        cellColumn: cx,
        cellRow: cy,
        screen: [x0, y0, x0 + wVis, y0 + hVis],
        uvQ12_4: [uLeft, vTop, uRight, vBottom],
        flipH: !!piece.flipH,
        flipV: !!piece.flipV,
        palette: spr.palette,
        priority: spr.priority ? 'behind-bg' : 'front',
      });
    }
  }

  return {
    block, palette, indices: atlasIndices, width: bestW, height: bestH, bpp: SPR_BLOCK_BPP,
    keyIndex: SPR_KEY_INDEX, keyRgb: SPR_KEY_RGB.slice(), cols, rows,
    cells: cells.map((c) => ({ id: c.id, key: c.key })),
    cellCount: cells.length, opaqueColorCount: opaqueColors.size,
    drawList, quads: drawList.length, spriteCount: spriteRecords.length,
    spriteRecords: spriteRecords.map((s) => ({
      oamIndex: s.oamIndex, oamX: s.oamX, oamY: s.oamY, screenY: s.screenY,
      height: s.height, palette: s.palette, priority: s.priority ? 'behind-bg' : 'front',
      flipH: s.flipH, flipV: s.flipV, tile: s.tile, cellIds: s.cellIds,
    })),
    behindBgQuadCount: drawList.filter((d) => d.priority === 'behind-bg').length,
  };
}

// ---------------------------------------------------------------------------
// Quad vertex encoders (TEXPOLY 8-byte records, x/y Q7, u/v Q12.4)
// ---------------------------------------------------------------------------
function writeVertex(buf, off, xq, yq, uq, vq) {
  buf.writeInt16LE(xq, off);
  buf.writeInt16LE(yq, off + 2);
  buf.writeInt16LE(uq, off + 4);
  buf.writeInt16LE(vq, off + 6);
}

function encodeQuadVertices({ x0, y0, x1, y1, uLeft, vTop, uRight, vBottom }) {
  // x0..x1, y0..y1 in screen pixels (integers; 256 bottom/right maps to 32767
  // as in render-bench's full-screen quad). u/v already in Q12.4.
  const xq0 = x0 * 128;
  const xq1 = x1 >= 256 ? 32767 : x1 * 128;
  const yq0 = y0 * 128;
  const yq1 = y1 >= 256 ? 32767 : y1 * 128;
  const verts = [
    [xq0, yq0, uLeft, vTop],
    [xq1, yq0, uRight, vTop],
    [xq1, yq1, uRight, vBottom],
    [xq0, yq0, uLeft, vTop],
    [xq1, yq1, uRight, vBottom],
    [xq0, yq1, uLeft, vBottom],
  ];
  const out = Buffer.alloc(48);
  for (let i = 0; i < 6; i++) writeVertex(out, i * 8, verts[i][0], verts[i][1], verts[i][2], verts[i][3]);
  return out;
}

export function encodeBgQuadVertices() {
  return encodeQuadVertices({ x0: 0, y0: 0, x1: 256, y1: 256, uLeft: 0, vTop: 0, uRight: 4096, vBottom: 4096 });
}

// ---------------------------------------------------------------------------
// Asset data assembly (title-specific .bs + BSROM)
// ---------------------------------------------------------------------------
export function buildTitleAssetData({ rom, frame = DEFAULT_FRAME, live = false } = {}) {
  const { snapshot, writes, dmaEvents, reference } = captureFrameState(rom, frame);
  const decoded = decodePpuFrame(snapshot, rom, { writes, dmaEvents });
  const offlineCheck = compareRgb(decoded.rgb, reference.rgb, SCREEN_W, SCREEN_H);

  const bg = buildBgAsset(decoded);
  const spr = buildSpriteAsset(decoded, snapshot);

  // BG vertices at RAM RAM_VERTEX_BASE; sprite vertices immediately after.
  const bgVertexBytes = encodeBgQuadVertices();
  const spriteVertexChunks = [];
  const MAX_TRIS_PER_CALL = 255;
  const spritesTriCount = spr.drawList.length * 2;
  const CHUNK_QUADS = Math.floor(MAX_TRIS_PER_CALL / 2); // 127 quads = 254 tris
  if (spr.drawList.length === 0) {
    // no sprite call
  } else {
    for (let start = 0; start < spr.drawList.length; start += CHUNK_QUADS) {
      const slice = spr.drawList.slice(start, start + CHUNK_QUADS);
      const chunkVerts = [];
      for (const q of slice) {
        const [x0, y0, x1, y1] = q.screen;
        const [uL, vT, uR, vB] = q.uvQ12_4;
        chunkVerts.push(encodeQuadVertices({ x0, y0, x1, y1, uLeft: uL, vTop: vT, uRight: uR, vBottom: vB }));
      }
      spriteVertexChunks.push(Buffer.concat(chunkVerts));
    }
  }
  const spriteVertexBytes = Buffer.concat(spriteVertexChunks);
  const bgVertexOffset = bg.block.length; // directly after BG block
  const sprVertexOffset = alignUp(spr.block.length, 16);

  // Bank layout:
  //   bank 0: BG block at 0, BG quad vertices at bgVertexOffset
  //   bank 1: sprite atlas block at 0, sprite quad vertices at sprVertexOffset
  const bank0Size = bgVertexOffset + bgVertexBytes.length;
  const bank1Size = sprVertexOffset + spriteVertexBytes.length;
  if (bank0Size > 65536) throw new Error(`bank 0 overflow: ${bank0Size} > 65536`);
  if (bank1Size > 65536) throw new Error(`bank 1 overflow: ${bank1Size} > 65536`);
  const bank0 = Buffer.alloc(bank0Size);
  bg.block.copy(bank0, 0);
  bgVertexBytes.copy(bank0, bgVertexOffset);
  const bank1 = Buffer.alloc(bank1Size);
  spr.block.copy(bank1, 0);
  spriteVertexBytes.copy(bank1, sprVertexOffset);
  const bsromText = makeBsrom({ 0: bank0, 1: bank1 });

  // Draw plan / RAM addresses.
  const calls = [];
  let ramAddr = RAM_VERTEX_BASE;
  const bgQuadRam = ramAddr;
  ramAddr += bgVertexBytes.length;
  calls.push({
    order: 0, bank: 0, texAddr: 0, block: 'bg',
    triCount: 2, quadCount: 1, vertexRam: bgQuadRam, vertexBytes: bgVertexBytes.length,
    vertexTableBankOffset: bgVertexOffset,
    blockOffset: 0, result: 'background 256x256 4bpp opaque',
  });
  let sprRam = ramAddr;
  if (spr.drawList.length) {
    for (let c = 0; c < spriteVertexChunks.length; c++) {
      const startQuad = c * CHUNK_QUADS;
      const quadsInChunk = Math.min(CHUNK_QUADS, spr.drawList.length - startQuad);
      const triCount = quadsInChunk * 2;
      calls.push({
        order: calls.length, bank: 1, texAddr: 0, block: 'sprites',
        triCount, quadCount: quadsInChunk, vertexRam: sprRam, vertexBytes: triCount * 24,
        vertexTableBankOffset: sprVertexOffset + startQuad * 48,
        blockOffset: 0, result: 'sprite atlas 4bpp key index 0',
      });
      sprRam += triCount * 24;
    }
  }
  const totalTriangles = calls.reduce((a, c) => a + c.triCount, 0);
  const totalQuads = calls.reduce((a, c) => a + c.quadCount, 0);
  const ramEnd = ramAddr;
  const rowsNeeded = Math.ceil(ramEnd / 32);
  if (rowsNeeded > RAM_HEIGHT_ROWS) throw new Error(`RAM layout ${ramEnd} exceeds ramh16(${RAM_HEIGHT_ROWS})`);

  // Title-specific Bscript generator (uses only existing opcodes).
  const scriptSource = buildTitleScript({
    calls,
    ramHeightRows: Math.max(384, rowsNeeded + 32),
    bgQuadRam, sprQuadRam: spr.drawList.length ? ramAddr : 0,
  });

  // Separate reusable BG/sprite assets from title script; manifest carries
  // small coordinate/palette metadata only (no pixel dumps).
  const assertBgNoBehind = decoded.stats.behindBgOverOpaquePixels === 0;
  const notes = [];
  if (!assertBgNoBehind) {
    notes.push('Frame has behind-background sprites over opaque BG pixels; static prototype requires precomposite fallback for those pixels (not needed for this title frame).');
  }
  if (decoded.unresolvedWriteCount || decoded.unresolvedDmaCount) {
    notes.push(`Decoder did not consume ${decoded.unresolvedWriteCount} writes / ${decoded.unresolvedDmaCount} DMA events after scanline 239.`);
  }
  const paletteRam = snapshot.ppu.palette.slice();
  const manifest = {
    schema: SCHEMA_ASSETS,
    version: VERSION,
    generator: GENERATOR,
    source: {
      romSha256: rom.sha256,
      romSha1: rom.sha1,
      romMd5: rom.md5,
      romMapper: rom.header.mapper,
      completedFrame: frame,
      ppuFrameRendered: snapshot.ppuFrame,
    },
    reference: {
      width: SCREEN_W, height: SCREEN_H,
      sha256: reference.sha256,
      nonBlankPixels: reference.nonBlankPixels,
      matchesKnownTitleFrame: reference.sha256 === TITLE_REFERENCE_SHA256 && reference.nonBlankPixels === TITLE_REFERENCE_NONBLANK,
    },
    ppu: {
      ctrl: snapshot.ppu.ctrl,
      mask: snapshot.ppu.mask,
      mirroring: snapshot.ppu.mirroring,
      scroll: {
        v: snapshot.ppu.v, t: snapshot.ppu.t, fineX: snapshot.ppu.fineX,
        baseNametable: snapshot.ppu.ctrl & 3,
        coarseX: snapshot.ppu.v & 31,
        coarseY: (snapshot.ppu.v >> 5) & 31,
        fineY: (snapshot.ppu.v >> 12) & 7,
        pixelScrollX: (snapshot.ppu.v & 31) * 8 + snapshot.ppu.fineX,
        pixelScrollY: ((snapshot.ppu.v >> 5) & 31) * 8 + ((snapshot.ppu.v >> 12) & 7),
      },
      paletteRam,
      paletteNes: paletteRam.map((x) => x & 0x3f),
      vramBytes: snapshot.ppu.vram.length,
      vramNonZeroBytes: (() => { let n = 0; for (const b of snapshot.ppu.vram) if (b) n++; return n; })(),
      vramSha256: sha256(snapshot.ppu.vram),
      oamBytes: snapshot.ppu.oam.length,
      oamSha256: sha256(snapshot.ppu.oam),
      oamVisibleEntries: countOamEntries(snapshot.ppu.oam),
      mapper: {
        prgBank: snapshot.mapper.prgBank,
        chrBank0FD: snapshot.mapper.chrBank0FD,
        chrBank0FE: snapshot.mapper.chrBank0FE,
        chrBank1FD: snapshot.mapper.chrBank1FD,
        chrBank1FE: snapshot.mapper.chrBank1FE,
        latch0: snapshot.mapper.latch0,
        latch1: snapshot.mapper.latch1,
        mirroring: snapshot.mapper.mirroring,
        chrBankCount: snapshot.mapper.chrBankCount,
      },
      patternTables: Object.fromEntries(
        Object.entries(dumpSelectedPatternTables(rom, snapshot)).map(([k, v]) => [k, { bank: v.bank, bankOffset: v.bankOffset, bytes: v.bytes.length, sha256: v.sha256 }])
      ),
      visibleWrites: writes.length,
      visibleDmaEvents: dmaEvents.length,
      latchSwitches: decoded.stats.latchEventCount,
      features: {
        renderingEnabled: (snapshot.ppu.mask & 0x18) !== 0,
        showBackground: (snapshot.ppu.mask & 0x08) !== 0,
        showSprites: (snapshot.ppu.mask & 0x10) !== 0,
        showBgLeft8: (snapshot.ppu.mask & 0x02) !== 0,
        showSpriteLeft8: (snapshot.ppu.mask & 0x04) !== 0,
        greyscale: (snapshot.ppu.mask & 0x01) !== 0,
        emphasis: false,
        sprites8x16: (snapshot.ppu.ctrl & 0x20) !== 0,
        bgPatternTable: (snapshot.ppu.ctrl & 0x10) ? 0x1000 : 0x0000,
        spritePatternTable: (snapshot.ppu.ctrl & 0x08) ? 0x1000 : 0x0000,
        sprite0Hit: decoded.stats.sprite0Hit,
        spriteOverflow: decoded.stats.spriteOverflow,
        behindBgPixels: decoded.stats.behindBgPixels,
        behindBgOverOpaquePixels: decoded.stats.behindBgOverOpaquePixels,
      },
      layerStats: {
        bgPixels: decoded.stats.bgPixels,
        spritePixels: decoded.stats.spritePixels,
        backdropPixels: decoded.stats.backdropPixels,
        spriteCount: spr.spriteCount,
        spriteRecordCount: spr.spriteRecords.length,
        ghostBankSwitchSprites: [...decoded.spriteGrids.values()].filter((g) => {
          // sprites prepared whose pattern is all zero
          return g.rows.every((r) => !r || r.every((c) => c === 0));
        }).length,
      },
    },
    bg: {
      block: {
        bank: 0, offset: 0, width: bg.width, height: bg.height, bpp: bg.bpp,
        keyIndex: bg.keyIndex,
        sizeBytes: bg.block.length, sha256: sha256(bg.block),
        palette: bg.palette,
        uniqueOpaqueColorsIncludingBlack: bg.uniqueColorCount,
        blackRows: [240, 255],
      },
      vertices: { bank: 0, offset: bgVertexOffset, bytes: bgVertexBytes.length, sha256: sha256(bgVertexBytes), quads: 1, triangles: 2 },
    },
    sprites: {
      block: {
        bank: 1, offset: 0, width: spr.width, height: spr.height, bpp: spr.bpp,
        keyIndex: spr.keyIndex, keyRgb: spr.keyRgb,
        sizeBytes: spr.block.length, sha256: sha256(spr.block),
        palette: spr.palette,
        cellSize: SPR_CELL, cols: spr.cols, rows: spr.rows,
        cellCount: spr.cellCount, opaqueColorCount: spr.opaqueColorCount,
      },
      vertices: { bank: 1, offset: sprVertexOffset, bytes: spriteVertexBytes.length, sha256: sha256(spriteVertexBytes), quads: spr.quads, triangles: spr.quads * 2 },
      quads: spr.quads,
      spriteCount: spr.spriteCount,
      drawOrder: 'descending-oam-index (NES lower OAM index wins)',
      behindBgQuadCount: spr.behindBgQuadCount,
      drawList: spr.drawList,
      oamEntries: spr.spriteRecords,
    },
    drawPlan: {
      calls,
      totalQuads, totalTriangles,
      totalTexPolyCalls: calls.length,
      totalVertexBytes: bgVertexBytes.length + spriteVertexBytes.length,
      verticesCopiedWith: 'ROMB + IPT16 into RAM',
      ramLayout: { vertexBase: RAM_VERTEX_BASE, end: ramEnd, ramHeightRows: Math.max(384, rowsNeeded + 32) },
      bsromBanks: {
        0: { bytes: bank0.length, declaredBytes: trimmedBankLength(bank0), contents: ['BG 256x256 4bpp block @0', `BG quad vertices @${bgVertexOffset} (48 B)`] },
        1: { bytes: bank1.length, declaredBytes: trimmedBankLength(bank1), contents: [`sprite ${spr.width}x${spr.height} 4bpp keyed block @0`, `sprite quad vertices @${sprVertexOffset} (${spriteVertexBytes.length} B)`] },
      },
    },
    bsrom: {
      file: 'title.bsrom',
      bytes: Buffer.byteLength(bsromText, 'utf8'),
      sha256: sha256(bsromText),
      bankSizes: { 0: trimmedBankLength(bank0), 1: trimmedBankLength(bank1) },
      bankFootprints: { 0: bank0.length, 1: bank1.length },
    },
    script: {
      file: 'title.bs',
      bytes: Buffer.byteLength(scriptSource, 'utf8'),
      sha256: sha256(scriptSource),
    },
    offline: {
      softwareReconstruction: offlineCheck,
      assetReconstruction: null, // filled below
    },
    notes,
  };

  // Asset -> RGB reconstruction (pure JS twin of the TEXPOLY draw plan).
  const assetCanvasRgb = reconstructFromAssets({ 0: bank0, 1: bank1 }, manifest);
  const assetCheck = compareRgb(topFrameFromCanvasRgb(assetCanvasRgb), reference.rgb, SCREEN_W, SCREEN_H);
  let assetBottomNonBlack = 0;
  for (let y = SCREEN_H; y < CANVAS_SIZE; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      const o = (y * CANVAS_SIZE + x) * 3;
      if (assetCanvasRgb[o] || assetCanvasRgb[o + 1] || assetCanvasRgb[o + 2]) assetBottomNonBlack++;
    }
  }
  assetCheck.canvasSha256 = sha256(assetCanvasRgb);
  assetCheck.bottomRowsNonBlack = assetBottomNonBlack;
  assetCheck.bottomRowsExactBlack = assetBottomNonBlack === 0;
  manifest.offline.assetReconstruction = assetCheck;
  if (assetCheck.mismatchedPixels !== 0) {
    manifest.notes.push(`Asset reconstruction has ${assetCheck.mismatchedPixels} mismatched pixels.`);
  }

  return {
    snapshot, reference, decoded, writes, dmaEvents,
    bg, spr, calls, scriptSource, bsromText,
    bank0, bank1, manifest,
    offline: {
      softwareReconstruction: offlineCheck,
      assetReconstruction: assetCheck,
    },
  };
}

function countOamEntries(oam) {
  let n = 0;
  for (let i = 0; i < 64; i++) if (oam[i * 4] < 240) n++;
  return n;
}

/**
 * Reconstruct the 256x256 RGB image from the exported BSROM bank bytes and
 * manifest draw plan. This is the software twin of the generated TEXPOLY
 * program (opaque BG quad over 256x256 + sequential keyed sprite quads in
 * manifest draw order). Returns 256x256*3 RGB with black rows 240..255.
 */
export function reconstructFromAssets(banks, manifest) {
  const getBank = (n) => {
    if (banks instanceof Map) return banks.get(n);
    if (Array.isArray(banks)) return banks[n];
    return banks[n];
  };
  const bgBank = getBank(0);
  const bgBlock = parseTextureBlock(bgBank, manifest.bg.block.offset || 0);
  const image = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 3);
  for (let y = 0; y < CANVAS_SIZE; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      // BG quad UVs map screen (x+0.5,y+0.5) to texel (x,y) for the full
      // 256x256 block (verified by the live TEXPOLY pixel check).
      const idx = bgBlock.indices[y * bgBlock.width + x];
      const rgb = bgBlock.palette[idx] || [0, 0, 0];
      const o = (y * CANVAS_SIZE + x) * 3;
      image[o] = rgb[0]; image[o + 1] = rgb[1]; image[o + 2] = rgb[2];
    }
  }
  const sprites = manifest.sprites;
  if (sprites.drawList.length) {
    const sprBank = getBank(sprites.block.bank);
    const sprBlock = parseTextureBlock(sprBank, sprites.block.offset || 0);
    const widthMask = sprBlock.width - 1;
    const heightMask = sprBlock.height - 1;
    for (const q of sprites.drawList) {
      const [x0, y0, x1, y1] = q.screen;
      const [uL, vT, uR, vB] = q.uvQ12_4;
      const w = x1 - x0;
      const h = y1 - y0;
      if (w <= 0 || h <= 0) continue;
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          if (px < 0 || px >= CANVAS_SIZE || py < 0 || py >= CANVAS_SIZE) continue;
          const fx = (px + 0.5 - x0) / w;
          const fy = (py + 0.5 - y0) / h;
          const u = (uL + fx * (uR - uL)) / 16;
          const v = (vT + fy * (vB - vT)) / 16;
          const tx = Math.floor(u) & widthMask;
          const ty = Math.floor(v) & heightMask;
          const idx = sprBlock.indices[ty * sprBlock.width + tx];
          if (idx === sprBlock.keyIndex && sprBlock.hasKey) continue;
          const rgb = sprBlock.palette[idx] || [0, 0, 0];
          const o = (py * CANVAS_SIZE + px) * 3;
          image[o] = rgb[0]; image[o + 1] = rgb[1]; image[o + 2] = rgb[2];
        }
      }
    }
  }
  return image;
}

/** Extract the top 256x240 portion of a 256x256 RGB image. */
export function topFrameFromCanvasRgb(canvasRgb, width = CANVAS_SIZE, height = CANVAS_SIZE) {
  const out = Buffer.alloc(SCREEN_W * SCREEN_H * 3);
  for (let y = 0; y < SCREEN_H; y++) {
    canvasRgb.copy(out, y * SCREEN_W * 3, (y * width) * 3, (y * width + SCREEN_W) * 3);
  }
  return out;
}

/** Analyze a 256x256 RGBA/RGB live canvas buffer against reference RGB. */
export function compareCanvasToReference(canvasRgba, referenceRgb) {
  const liveRgb = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 3);
  const isRgba = canvasRgba.length === CANVAS_SIZE * CANVAS_SIZE * 4;
  assert(isRgba || canvasRgba.length === CANVAS_SIZE * CANVAS_SIZE * 3, 'unexpected canvas buffer size ' + canvasRgba.length);
  for (let p = 0; p < CANVAS_SIZE * CANVAS_SIZE; p++) {
    const s = isRgba ? p * 4 : p * 3;
    liveRgb[p * 3] = canvasRgba[s];
    liveRgb[p * 3 + 1] = canvasRgba[s + 1];
    liveRgb[p * 3 + 2] = canvasRgba[s + 2];
    if (isRgba) {
      // Canvas is opaque; ignore alpha in RGB comparison.
    }
  }
  const top = topFrameFromCanvasRgb(liveRgb);
  const cmp = compareRgb(top, referenceRgb, SCREEN_W, SCREEN_H);
  let bottomRowsNonBlack = 0;
  let bottomSample = null;
  for (let y = SCREEN_H; y < CANVAS_SIZE; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      const o = (y * CANVAS_SIZE + x) * 3;
      if (liveRgb[o] || liveRgb[o + 1] || liveRgb[o + 2]) {
        bottomRowsNonBlack++;
        if (!bottomSample) bottomSample = { x, y, rgb: [liveRgb[o], liveRgb[o + 1], liveRgb[o + 2]] };
      }
    }
  }
  return {
    ...cmp,
    topFrameSha256: cmp.actualSha256,
    liveCanvasSha256: sha256(liveRgb),
    bottomRowsNonBlack,
    bottomRowsFirstBadPixel: bottomSample,
    bottomRowsExactBlack: bottomRowsNonBlack === 0,
    liveRgb,
  };
}

// ---------------------------------------------------------------------------
// Title-specific Bscript generation
// ---------------------------------------------------------------------------
export function buildTitleScript({ calls, ramHeightRows = RAM_HEIGHT_ROWS, bgQuadRam = RAM_VERTEX_BASE, sprQuadRam = 0 }) {
  const lines = [];
  const out = (s) => lines.push(s);
  out('; Punch-Out Stage 3 title screen prototype (real captured NES title frame)');
  out(`; Generated deterministically by ${GENERATOR}`);
  out('; Uses only existing Bssembler opcodes: ROMB, IPT16, TEXPOLY, SYN, JMP.');
  out('; Real assets live in title.bsrom: bank 0 = 256x256 4bpp opaque BG block');
  out('; (+ BG quad vertices), bank 1 = 4bpp keyed sprite atlas (+ quad vertices).');
  out('');
  out('oclk(1)');
  out('fps16(60)');
  out(`ramh16(${ramHeightRows})`);
  out(`var VBG:u16 = ${bgQuadRam}u16`);
  if (sprQuadRam) out(`var VSPR:u16 = ${sprQuadRam}u16`);
  out('');
  out('; Copy quad vertex tables from BSROM banks into RAM (4-byte-align safe).');
  const firstCall = calls[0];
  out('romb(0)');
  out(`ipt16(${firstCall.vertexTableBankOffset || firstCall.vertexRam}u16, VBG, ${firstCall.vertexBytes}u16)`);
  const spriteCalls = calls.filter((c) => c.block === 'sprites');
  if (spriteCalls.length) {
    out('romb(1)');
    // All sprite chunks are contiguous in bank 1; copy once from first chunk.
    const totalBytes = spriteCalls.reduce((a, c) => a + c.vertexBytes, 0);
    out(`ipt16(${spriteCalls[0].vertexTableBankOffset}u16, VSPR, ${totalBytes}u16)`);
  }
  out('');
  out('loc:frame');
  for (const call of calls) {
    if (call.block === 'bg') {
      out('romb(0)');
      out(`texpoly(${call.triCount}, VBG, ${call.texAddr}u16, 0)`);
    } else if (call.block === 'sprites') {
      out('romb(1)');
      const vAddr = call.vertexRam === sprQuadRam ? 'VSPR' : `${call.vertexRam}u16`;
      out(`texpoly(${call.triCount}, ${vAddr}, ${call.texAddr}u16, 0)`);
    }
  }
  out('syn()');
  out('jmp(to:frame)');
  out('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// PNG helpers
// ---------------------------------------------------------------------------
function rgbToRgba(rgb, width, height, padBottomBlack = 0) {
  const totalH = height + padBottomBlack;
  const rgba = Buffer.alloc(width * totalH * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 3;
      const d = (y * width + x) * 4;
      rgba[d] = rgb[s]; rgba[d + 1] = rgb[s + 1]; rgba[d + 2] = rgb[s + 2]; rgba[d + 3] = 255;
    }
  }
  for (let y = height; y < totalH; y++) {
    for (let x = 0; x < width; x++) {
      const d = (y * width + x) * 4;
      rgba[d] = 0; rgba[d + 1] = 0; rgba[d + 2] = 0; rgba[d + 3] = 255;
    }
  }
  return rgba;
}

function makeDiffRgba(referenceRgb, liveCanvasRgb) {
  const rgba = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 4);
  for (let y = 0; y < CANVAS_SIZE; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      const d = (y * CANVAS_SIZE + x) * 4;
      if (y < SCREEN_H) {
        const s = (y * SCREEN_W + x) * 3;
        const same = referenceRgb[s] === liveCanvasRgb[(y * CANVAS_SIZE + x) * 3]
          && referenceRgb[s + 1] === liveCanvasRgb[(y * CANVAS_SIZE + x) * 3 + 1]
          && referenceRgb[s + 2] === liveCanvasRgb[(y * CANVAS_SIZE + x) * 3 + 2];
        if (same) {
          rgba[d] = referenceRgb[s] >> 2;
          rgba[d + 1] = referenceRgb[s + 1] >> 2;
          rgba[d + 2] = referenceRgb[s + 2] >> 2;
        } else {
          rgba[d] = 255; rgba[d + 1] = 0; rgba[d + 2] = 0;
        }
      } else {
        const s = (y * CANVAS_SIZE + x) * 3;
        const same = liveCanvasRgb[s] === 0 && liveCanvasRgb[s + 1] === 0 && liveCanvasRgb[s + 2] === 0;
        if (same) {
          rgba[d] = 0; rgba[d + 1] = 0; rgba[d + 2] = 0;
        } else {
          rgba[d] = 255; rgba[d + 1] = 200; rgba[d + 2] = 0;
        }
      }
      rgba[d + 3] = 255;
    }
  }
  return rgba;
}

function makeComparisonRgba(referenceRgb, liveCanvasRgb, diffRgba) {
  const W = CANVAS_SIZE * 3;
  const H = CANVAS_SIZE;
  const out = Buffer.alloc(W * H * 4);
  const refRgba = rgbToRgba(referenceRgb, SCREEN_W, SCREEN_H, CANVAS_SIZE - SCREEN_H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      const so = (y * CANVAS_SIZE + x) * 4;
      let d = (y * W + x) * 4;
      out[d] = refRgba[so]; out[d + 1] = refRgba[so + 1]; out[d + 2] = refRgba[so + 2]; out[d + 3] = 255;
      const liveO = (y * CANVAS_SIZE + x) * 3;
      d = (y * W + CANVAS_SIZE + x) * 4;
      out[d] = liveCanvasRgb[liveO]; out[d + 1] = liveCanvasRgb[liveO + 1]; out[d + 2] = liveCanvasRgb[liveO + 2]; out[d + 3] = 255;
      d = (y * W + CANVAS_SIZE * 2 + x) * 4;
      out[d] = diffRgba[so]; out[d + 1] = diffRgba[so + 1]; out[d + 2] = diffRgba[so + 2]; out[d + 3] = 255;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// File writing
// ---------------------------------------------------------------------------
export function writeTitleAssets({ outDir = DEFAULT_OUT_DIR, rom, frame = DEFAULT_FRAME, writeReferencePng = true } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const data = buildTitleAssetData({ rom, frame });
  const bsromPath = path.join(outDir, 'title.bsrom');
  const scriptPath = path.join(outDir, 'title.bs');
  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(bsromPath, data.bsromText, 'utf8');
  fs.writeFileSync(scriptPath, data.scriptSource, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(data.manifest, null, 2) + '\n', 'utf8');
  if (writeReferencePng) {
    const refRgba = rgbToRgba(data.reference.rgb, SCREEN_W, SCREEN_H, 0);
    fs.writeFileSync(path.join(outDir, 'title-reference.png'), encodePngRgba(SCREEN_W, SCREEN_H, refRgba));
  }
  const files = {
    bsrom: bsromPath,
    script: scriptPath,
    manifest: manifestPath,
    referencePng: writeReferencePng ? path.join(outDir, 'title-reference.png') : null,
  };
  return { ...data, files };
}

// ---------------------------------------------------------------------------
// Live verification (shared isolated harness)
// ---------------------------------------------------------------------------
async function setCanvasScale(harness, target) {
  const result = await harness.evaluate((t) => {
    const out = () => ({
      text: document.getElementById('scale-value') ? document.getElementById('scale-value').textContent : '',
      canvasW: document.getElementById('screen').width,
      canvasH: document.getElementById('screen').height,
      popupHidden: document.getElementById('popup').classList.contains('hidden'),
    });
    let cur = parseInt(document.getElementById('scale-value').textContent, 10);
    if (!Number.isFinite(cur)) cur = document.getElementById('screen').width / 256;
    let guard = 0;
    while (cur !== t && guard < 20) {
      const btn = document.getElementById(cur < t ? 'scale-up' : 'scale-down');
      if (!btn || btn.disabled) break;
      btn.click();
      cur = parseInt(document.getElementById('scale-value').textContent, 10);
      guard++;
    }
    return out();
  }, target);
  if (result.canvasW !== target * 256 || result.canvasH !== target * 256) {
    throw new Error(`scale ${target} not applied: ${JSON.stringify(result)}`);
  }
  return result;
}

function decodeLogicalBase64(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== 256 * 256 * 4) throw new Error('unexpected logical buffer length ' + buf.length);
  return buf;
}

async function waitStableCanvas(harness, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let prev = null;
  let stableCount = 0;
  for (;;) {
    const st = await harness.readState();
    if (st.run === 'RUNNING' && !st.popupHidden) {
      const b64 = await harness.readLogicalBase64();
      if (b64 === prev) stableCount++;
      else { stableCount = 0; prev = b64; }
      if (stableCount >= 2) return { b64, state: st };
    }
    if (Date.now() >= deadline) throw new Error('timed out waiting for stable running canvas');
    await sleep(150);
  }
}

export async function runLiveVerification({ outDir, url = DEFAULT_URL, scale = 1, data, options = {} }) {
  const sampleMs = options.sampleMs ?? 2500;
  const live = {
    ran: false,
    scale,
    canvas: null,
    hash: null,
    mismatchedPixels: null,
    maxChannelDelta: null,
    mismatchBBox: null,
    bottomRowsNonBlack: null,
    topFrameSha256: null,
    liveCanvasSha256: null,
    fps: null,
    perf: null,
    repeat: null,
    consoleErrors: [],
    dialogs: [],
    activeElement: null,
    state: null,
    files: {},
    ok: false,
  };
  const browser = findBrowserExecutable();
  if (!browser) throw new Error('No local Chrome/Chromium/Edge executable found for live harness');
  live.browser = browser;
  const harness = await openLiveHarness({ url });
  try {
    await harness.backupStorage();
    await harness.loadRom(path.join(outDir, 'title.bsrom'));
    await harness.ensurePopup();
    await setCanvasScale(harness, scale);
    const run = await harness.runSource(data.scriptSource, { readLog: false, waitFps: true, minFps: 24, settleMs: 0 });
    if (run.compileError) throw new Error('Bscript compile error: ' + run.compileError);
    const compiled = await harness.evaluate(() => {
      const bits = document.getElementById('binary-code').value.replace(/\n/g, '');
      return {
        binaryBytes: bits.length / 8,
        asmChars: document.getElementById('bssembly-code').value.length,
        errors: document.getElementById('compiler-errors').innerText,
      };
    });
    if (compiled.errors) throw new Error('compiler-errors not empty: ' + compiled.errors);
    live.compiled = compiled;

    const stable = await waitStableCanvas(harness);
    const logicalBuf1 = decodeLogicalBase64(stable.b64);
    live.activeElement = await harness.blurActive();
    live.state = stable.state;
    live.canvas = await harness.evaluate(() => {
      const cv = document.getElementById('screen');
      return {
        canvasW: cv.width, canvasH: cv.height,
        scaleText: document.getElementById('scale-value').textContent,
        binaryBits: document.getElementById('binary-code').value.replace(/\n/g, '').length,
        active: document.activeElement ? document.activeElement.tagName + '#' + document.activeElement.id : '',
      };
    });

    // Sample FPS + CDP performance metrics over a short window.
    let perf0 = null;
    try {
      await harness.cdp.send('Performance.enable', {}, harness.sessionId);
      perf0 = await harness.cdp.send('Performance.getMetrics', {}, harness.sessionId);
    } catch (_) { perf0 = null; }
    const samples = [];
    const sampleStart = Date.now();
    while (Date.now() - sampleStart < sampleMs) {
      const st = await harness.readState();
      samples.push({ tMs: Date.now() - sampleStart, fps: Number(st.fps), cmd: st.cmd, run: st.run });
      await sleep(250);
    }
    const sampleWallMs = Date.now() - sampleStart;
    let perf1 = null;
    try {
      if (perf0) perf1 = await harness.cdp.send('Performance.getMetrics', {}, harness.sessionId);
    } catch (_) { perf1 = null; }
    const perfMap = (res) => {
      const map = {};
      if (res && Array.isArray(res.metrics)) for (const m of res.metrics) map[m.name] = m.value;
      return map;
    };
    const p0 = perfMap(perf0), p1 = perfMap(perf1);
    const perf = { available: !!(perf0 && perf1), sampleWallMs };
    const fpsVals = samples.map((s) => s.fps).filter((n) => Number.isFinite(n) && n > 0);
    const fpsAvg = fpsVals.length ? fpsVals.reduce((a, b) => a + b, 0) / fpsVals.length : null;
    if (perf.available && p0.ScriptDuration !== undefined) {
      perf.scriptMs = +(((p1.ScriptDuration - p0.ScriptDuration) * 1000).toFixed(2));
      perf.taskMs = +(((p1.TaskDuration - p0.TaskDuration) * 1000).toFixed(2));
      perf.layoutMs = +(((p1.LayoutDuration - p0.LayoutDuration) * 1000).toFixed(2));
      if (fpsAvg && fpsAvg > 0) {
        const estFrames = fpsAvg * (sampleWallMs / 1000);
        perf.estFrames = Math.round(estFrames);
        perf.scriptMsPerFrame = +(perf.scriptMs / estFrames).toFixed(3);
        perf.taskMsPerFrame = +(perf.taskMs / estFrames).toFixed(3);
      }
    }
    live.fps = {
      avg: fpsAvg === null ? null : +fpsAvg.toFixed(2),
      min: fpsVals.length ? Math.min(...fpsVals) : null,
      max: fpsVals.length ? Math.max(...fpsVals) : null,
      last: samples.length ? Number(samples[samples.length - 1].fps) : null,
      samples,
    };
    live.perf = perf;

    const cmp = compareCanvasToReference(logicalBuf1, data.reference.rgb);
    live.hash = sha256(logicalBuf1);
    live.topFrameSha256 = cmp.topFrameSha256;
    live.liveCanvasSha256 = cmp.liveCanvasSha256;
    live.mismatchedPixels = cmp.mismatchedPixels;
    live.maxChannelDelta = cmp.maxChannelDelta;
    live.mismatchBBox = cmp.mismatchBBox;
    live.bottomRowsNonBlack = cmp.bottomRowsNonBlack;
    live.bottomRowsFirstBadPixel = cmp.bottomRowsFirstBadPixel;
    live.bottomRowsExactBlack = cmp.bottomRowsExactBlack;
    live.liveRgb = cmp.liveRgb;

    // Deterministic repeat: reset+execute again, wait stable, capture canvas.
    await harness.execute();
    const stable2 = await waitStableCanvas(harness);
    const logicalBuf2 = decodeLogicalBase64(stable2.b64);
    await harness.blurActive();
    const repeatHash = sha256(logicalBuf2);
    const repeatCmp = compareCanvasToReference(logicalBuf2, data.reference.rgb);
    live.repeat = {
      runs: 2,
      hash1: live.hash,
      hash2: repeatHash,
      identical: logicalBuf1.equals(logicalBuf2),
      secondMismatchedPixels: repeatCmp.mismatchedPixels,
      secondBottomRowsNonBlack: repeatCmp.bottomRowsNonBlack,
    };

    live.consoleErrors = harness.consoleErrors.map((m) => ({ kind: m.kind, type: m.type || null, text: m.text }));
    live.dialogs = harness.dialogs.map((d) => ({ type: d.type, message: d.message }));

    // Write live screenshots/diff under outDir.
    fs.mkdirSync(outDir, { recursive: true });
    const liveRgba = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 4);
    for (let p = 0; p < CANVAS_SIZE * CANVAS_SIZE; p++) {
      liveRgba[p * 4] = live.liveRgb[p * 3];
      liveRgba[p * 4 + 1] = live.liveRgb[p * 3 + 1];
      liveRgba[p * 4 + 2] = live.liveRgb[p * 3 + 2];
      liveRgba[p * 4 + 3] = 255;
    }
    const livePngPath = path.join(outDir, 'title-live.png');
    fs.writeFileSync(livePngPath, encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, liveRgba));
    const diffRgba = makeDiffRgba(data.reference.rgb, live.liveRgb);
    const diffPngPath = path.join(outDir, 'title-diff.png');
    fs.writeFileSync(diffPngPath, encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, diffRgba));
    const compRgba = makeComparisonRgba(data.reference.rgb, live.liveRgb, diffRgba);
    const compPngPath = path.join(outDir, 'title-comparison.png');
    fs.writeFileSync(compPngPath, encodePngRgba(CANVAS_SIZE * 3, CANVAS_SIZE, compRgba));
    live.files = {
      livePng: path.basename(livePngPath),
      diffPng: path.basename(diffPngPath),
      comparisonPng: path.basename(compPngPath),
    };

    live.ok = live.mismatchedPixels === 0
      && live.bottomRowsNonBlack === 0
      && live.repeat.identical
      && live.repeat.secondMismatchedPixels === 0
      && live.consoleErrors.length === 0
      && live.dialogs.length === 0
      && live.state.run === 'RUNNING'
      && live.compiled.errors === '';
    delete live.liveRgb;
    live.ran = true;
    return live;
  } finally {
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) { /* ignore */ }
    try { await harness.restoreStorage(); } catch (_) { /* ignore */ }
    try { await harness.close(); } catch (_) { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Results assembly + CLI
// ---------------------------------------------------------------------------
export function buildOfflineChecks(data) {
  const checks = [];
  const push = (name, ok, detail = {}) => checks.push({ name, ok: !!ok, detail });
  const off = data.offline;
  push('software reconstruction matches reference RGB', off.softwareReconstruction.mismatchedPixels === 0, off.softwareReconstruction);
  push('asset->RGB reconstruction matches reference RGB', off.assetReconstruction.mismatchedPixels === 0, off.assetReconstruction);
  push('reference frame is known title frame', data.reference.sha256 === TITLE_REFERENCE_SHA256, {
    sha256: data.reference.sha256, expected: TITLE_REFERENCE_SHA256,
  });
  push('reference nonblank pixels match known title count', data.reference.nonBlankPixels === TITLE_REFERENCE_NONBLANK, {
    nonBlankPixels: data.reference.nonBlankPixels, expected: TITLE_REFERENCE_NONBLANK,
  });
  const bg = data.manifest.bg.block;
  const spr = data.manifest.sprites.block;
  push('BG block fits one 64 KiB bank', bg.offset + bg.sizeBytes <= 65536, { end: bg.offset + bg.sizeBytes });
  push('sprite block fits one 64 KiB bank', spr.offset + spr.sizeBytes <= 65536, { end: spr.offset + spr.sizeBytes });
  push('BSROM banks fit 64 KiB', data.bank0.length <= 65536 && data.bank1.length <= 65536, {
    bank0: data.bank0.length, bank1: data.bank1.length,
  });
  push('BG block header 256x256 4bpp opaque', bg.width === 256 && bg.height === 256 && bg.bpp === 4 && bg.keyIndex === null, {
    width: bg.width, height: bg.height, bpp: bg.bpp, keyIndex: bg.keyIndex,
  });
  push('sprite block header 4bpp keyed index 0', spr.bpp === 4 && spr.keyIndex === 0 && spr.cellSize === 8, {
    width: spr.width, height: spr.height, bpp: spr.bpp, keyIndex: spr.keyIndex,
  });
  push('no behind-BG sprites over opaque BG in title', data.manifest.ppu.features.behindBgOverOpaquePixels === 0, {
    behindBgPixels: data.manifest.ppu.features.behindBgPixels,
    behindBgOverOpaquePixels: data.manifest.ppu.features.behindBgOverOpaquePixels,
  });
  push('two TEXPOLY calls / 108 triangles / 54 quads', data.manifest.drawPlan.totalTexPolyCalls === 2
    && data.manifest.drawPlan.totalTriangles === 108 && data.manifest.drawPlan.totalQuads === 54, {
    calls: data.manifest.drawPlan.totalTexPolyCalls,
    triangles: data.manifest.drawPlan.totalTriangles,
    quads: data.manifest.drawPlan.totalQuads,
  });
  return checks;
}

export function buildOfflineResults({ data, outDir, options }) {
  const checks = buildOfflineChecks(data);
  return {
    schema: SCHEMA_RESULTS,
    version: VERSION,
    generator: GENERATOR,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    status: checks.every((c) => c.ok) ? 'assets-only' : 'failed-checks',
    mode: options.mode || 'assets-only',
    environment: {
      node: process.version,
      platform: process.platform,
      url: options.url || null,
      browser: null,
      options: {
        out: outDir, frame: options.frame, scale: options.scale ?? null,
        assetsOnly: !!options.assetsOnly, noLive: !!options.noLive, live: !!options.live,
      },
    },
    assets: {
      bsrom: data.manifest.bsrom,
      script: data.manifest.script,
      bgBlockBytes: data.manifest.bg.block.sizeBytes,
      spriteBlockBytes: data.manifest.sprites.block.sizeBytes,
      bgPaletteSize: data.manifest.bg.block.palette.length,
      spritePaletteSize: data.manifest.sprites.block.palette.length,
      spriteAtlasWidth: data.manifest.sprites.block.width,
      spriteAtlasHeight: data.manifest.sprites.block.height,
      spriteCells: data.manifest.sprites.block.cellCount,
      spriteQuads: data.manifest.sprites.quads,
      bgQuads: data.manifest.bg.vertices.quads,
      totalQuads: data.manifest.drawPlan.totalQuads,
      totalTriangles: data.manifest.drawPlan.totalTriangles,
      totalTexPolyCalls: data.manifest.drawPlan.totalTexPolyCalls,
    },
    offline: {
      reference: {
        frame: data.reference.frame,
        ppuFrame: data.reference.ppuFrame,
        sha256: data.reference.sha256,
        nonBlankPixels: data.reference.nonBlankPixels,
      },
      softwareReconstruction: data.offline.softwareReconstruction,
      assetReconstruction: data.offline.assetReconstruction,
      ppuSummary: {
        ctrl: data.manifest.ppu.ctrl,
        mask: data.manifest.ppu.mask,
        mirroring: data.manifest.ppu.mirroring,
        scroll: data.manifest.ppu.scroll,
        latchSwitches: data.manifest.ppu.latchSwitches,
        visibleWrites: data.manifest.ppu.visibleWrites,
        spriteOverflow: data.manifest.ppu.features.spriteOverflow,
        sprite0Hit: data.manifest.ppu.features.sprite0Hit,
        behindBgOverOpaquePixels: data.manifest.ppu.features.behindBgOverOpaquePixels,
      },
    },
    live: { ran: false, reason: options.noLive ? '--no-live' : options.assetsOnly ? '--assets-only' : 'not run' },
    checks,
    notes: data.manifest.notes,
    reproduction: [
      'node tools/punchout/title-prototype.mjs (full live verification)',
      'node tools/punchout/title-prototype.mjs --assets-only (offline only)',
      'node tests/punchout-title-prototype-test.mjs',
    ],
  };
}

export function parseArgs(argv) {
  const opts = {
    out: DEFAULT_OUT_DIR,
    frame: DEFAULT_FRAME,
    url: DEFAULT_URL,
    scale: 1,
    assetsOnly: false,
    noLive: false,
    live: false,
    help: false,
    json: false,
    sampleMs: 2500,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} requires a value`);
      return argv[++i];
    };
    if (a === '--out') opts.out = path.resolve(need());
    else if (a === '--frame') {
      const v = Number(need());
      if (!Number.isInteger(v) || v < 2) throw new Error('--frame must be an integer >= 2');
      opts.frame = v;
    } else if (a === '--url') opts.url = need();
    else if (a === '--scale') {
      const v = Number(need());
      if (!Number.isInteger(v) || v < 1 || v > 8) throw new Error('--scale must be an integer 1..8');
      opts.scale = v;
    } else if (a === '--assets-only') opts.assetsOnly = true;
    else if (a === '--no-live') opts.noLive = true;
    else if (a === '--live') opts.live = true;
    else if (a === '--sample-ms') opts.sampleMs = Number(need());
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + a);
  }
  return opts;
}

const HELP = `Punch-Out Stage 3 title-screen real-art prototype

Usage:
  node tools/punchout/title-prototype.mjs [options]

Options:
  --out DIR        Output directory (default: punchout-assets/proto/title)
  --frame N        Completed reference frame to extract (default: 240; 208 also title)
  --url URL        Bssembler page URL for live harness (default: http://127.0.0.1:8000/index.html)
  --scale N        Canvas scale 1..8 used for live verification (default: 1)
  --assets-only    Generate assets/manifest/results without launching Chrome
  --no-live        Same as --assets-only (skip live browser verification)
  --live           Explicitly run live verification (default unless skipped)
  --sample-ms N    Live FPS/perf sampling window in ms (default: 2500)
  --json           Print the full results JSON to stdout
  --help, -h       Show this help

Outputs under --out: title.bsrom, title.bs, manifest.json, title-reference.png,
and on live runs results.json + title-live.png + title-diff.png + title-comparison.png.
`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const wantLive = !(opts.assetsOnly || opts.noLive);
  if (!opts.live && !wantLive) opts.live = false;
  if (opts.live) { opts.assetsOnly = false; opts.noLive = false; }
  let exitCode = 0;
  let results;
  let data;
  try {
    const rom = loadRom();
    data = writeTitleAssets({ outDir: opts.out, rom, frame: opts.frame });
    const m = data.manifest;
    console.log(`title prototype: frame ${opts.frame} ref sha256=${data.reference.sha256.slice(0, 16)} nonblank=${data.reference.nonBlankPixels}`);
    console.log(`offline reconstruction mismatches=${data.offline.softwareReconstruction.mismatchedPixels} asset reconstruction mismatches=${data.offline.assetReconstruction.mismatchedPixels}`);
    console.log(`assets: bg ${m.bg.block.width}x${m.bg.block.height} ${m.bg.block.bpp}bpp ${m.bg.block.sizeBytes} B, sprites ${m.sprites.block.width}x${m.sprites.block.height} ${m.sprites.block.bpp}bpp key=${m.sprites.block.keyIndex} ${m.sprites.block.sizeBytes} B, cells=${m.sprites.block.cellCount}, quads=${m.drawPlan.totalQuads}, tris=${m.drawPlan.totalTriangles}, calls=${m.drawPlan.totalTexPolyCalls}`);
    console.log(`bsrom: bank0=${m.bsrom.bankSizes[0]} B bank1=${m.bsrom.bankSizes[1]} B (${m.bsrom.bytes} B text); script ${m.script.bytes} B`);
    results = buildOfflineResults({ data, outDir: opts.out, options: opts });
    if (wantLive) {
      try {
        const live = await runLiveVerification({ outDir: opts.out, url: opts.url, scale: opts.scale, data, options: { sampleMs: opts.sampleMs } });
        results.live = live;
        results.mode = 'live';
        results.environment.browser = live.browser || findBrowserExecutable() || null;
        results.checks.push({
          name: 'live canvas pixel match + bottom rows + repeat + console clean',
          ok: live.ok,
          detail: {
            mismatchedPixels: live.mismatchedPixels,
            maxChannelDelta: live.maxChannelDelta,
            mismatchBBox: live.mismatchBBox,
            bottomRowsNonBlack: live.bottomRowsNonBlack,
            repeatIdentical: live.repeat ? live.repeat.identical : false,
            consoleErrors: live.consoleErrors.length,
          },
        });
        results.status = results.checks.every((c) => c.ok) ? 'ok' : 'failed-checks';
        if (results.status !== 'ok') exitCode = 1;
        console.log(`live: scale=${live.scale} mismatches=${live.mismatchedPixels} maxDelta=${live.maxChannelDelta} bbox=${JSON.stringify(live.mismatchBBox)} bottomBad=${live.bottomRowsNonBlack} repeat=${live.repeat ? live.repeat.identical : false} fps=${live.fps ? live.fps.avg : '-'} consoleErrors=${live.consoleErrors.length}`);
        if (live.perf && live.perf.available) {
          console.log(`live perf: taskMs/frame=${live.perf.taskMsPerFrame ?? '-'} scriptMs/frame=${live.perf.scriptMsPerFrame ?? '-'} (estFrames=${live.perf.estFrames ?? '-'}, wall=${live.perf.sampleWallMs} ms)`);
        }
      } catch (err) {
        results.status = 'blocked';
        results.error = String(err && err.message ? err.message : err);
        results.blocker = {
          message: results.error,
          reproduction: [
            'Ensure the repo is served at http://127.0.0.1:8000/index.html (existing local server; do not stop/restart it).',
            'Ensure a local Chrome/Chromium/Edge is installed (or set BSSEMBLER_LIVE_BROWSER).',
            'node tools/punchout/title-prototype.mjs',
          ],
        };
        console.error('LIVE BLOCKED/FAILED: ' + results.error);
        exitCode = 2;
      }
    }
    results.finishedAt = new Date().toISOString();
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    exitCode = 1;
  }
  if (results) {
    fs.mkdirSync(opts.out, { recursive: true });
    const resultsPath = path.join(opts.out, 'results.json');
    fs.writeFileSync(resultsPath, JSON.stringify(results, null, 2) + '\n', 'utf8');
    console.log(`wrote ${path.relative(ROOT, resultsPath)} (status ${results.status})`);
    if (opts.json) console.log(JSON.stringify(results, null, 2));
  }
  process.exitCode = exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
