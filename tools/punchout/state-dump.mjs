#!/usr/bin/env node
/* Deterministic Punch-Out!! frame-state dump tool (Stage 2 dynamic oracle).
 *
 * Library + CLI:
 *   - Runs the frozen reference NES runtime (tools/punchout/refnes/nes.mjs) on
 *     the real ROM (or accepts an existing NES instance / saved state JSON).
 *   - Dumps PPU state (palette RAM $3F00-$3F1F as NES indices + RGB, nametables
 *     decoded from VRAM under the active mirroring, scroll/PPUCTRL/PPUMASK,
 *     OAM shadow $0200-$02FF and PPU OAM), MMC2 PRG/CHR banks and latches,
 *     selected CPU RAM ranges / decoded key RAM fields, CPU registers, APU
 *     trace event count and frame metrics (SHA-256 / nonblank pixel count).
 *   - JSON output for tools/tests and a readable text view (palette table,
 *     OAM sprite list, nametable tile grids, RAM hex/key fields).
 *
 * Node-only, deterministic, built-ins only.
 * Usage:
 *   node tools/punchout/state-dump.mjs --frames 208,240 --out punchout-assets/analysis/dynamic
 *   node tools/punchout/state-dump.mjs --help
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom, DEFAULT_ROM_PATH } from './rom.mjs';
import { NES, SCREEN_WIDTH, SCREEN_HEIGHT, buttonsToMask } from './refnes/nes.mjs';
import { NES_PALETTE_RGB, nesColor } from './palette.mjs';
import { decodeVisibleRowText } from './dynamic-tables.mjs';

export const STATE_DUMP_SCHEMA = 'punchout-state-dump/1';
export const STATE_DUMP_GENERATOR = 'tools/punchout/state-dump.mjs';
export const FRAME_WIDTH = SCREEN_WIDTH;
export const FRAME_HEIGHT = SCREEN_HEIGHT;

export const DEFAULT_RAM_RANGES = Object.freeze([
  { name: 'zero-page', start: 0x0000, end: 0x00ff },
  { name: 'stack', start: 0x0100, end: 0x01ff },
  { name: 'oam-shadow', start: 0x0200, end: 0x02ff },
  { name: 'page3', start: 0x0300, end: 0x03ff },
  { name: 'queues-palette', start: 0x0400, end: 0x04ff },
  { name: 'scene-params', start: 0x0500, end: 0x05ff },
  { name: 'scene-record-work', start: 0x0600, end: 0x06ff },
  { name: 'work', start: 0x0700, end: 0x07ff },
]);

const HELP = `Punch-Out!! deterministic frame-state dump (Stage 2 dynamic oracle)

Usage:
  node tools/punchout/state-dump.mjs [options]

Options:
  --frame N            Dump one completed frame (alias for --frames N)
  --frames LIST        Comma/space-separated completed frames to dump
                       (default: 208,240; frame 0 = initial reset state)
  --out PATH           Output directory (or .json/.txt file for one frame).
                       Writes frame-<NNNN>.json and frame-<NNNN>.txt.
  --format MODE        json | text | both (default: both)
  --rom PATH           iNES ROM path (default: Punch-Out!! Rev 1 source ROM)
  --input FILE         Controller input script (JSON or text; same format as
                       tools/punchout/refnes/capture.mjs). Each entry sets the
                       held button mask for its port from that frame onward.
  --load-state FILE    Start from a saved reference NES state JSON instead of
                       resetting; optional --frames then runs forward.
  --save-state PATH    Write the final reference NES state JSON to PATH.
  --ram-ranges LIST    Comma-separated CPU RAM ranges (hex, e.g.
                       0000-07FF,06E0-06EF) or named default ranges.
  --track-latch        Include CHR pattern-fetch activity/latch transitions for
                       the final stepping frame of each dumped frame.
  --no-nametable-grid  Omit the 32x30 tile grids from text output.
  --all-sprites        List all 64 OAM slots in text output (default: active).
  --no-ram-hex         Omit hex byte ranges from text output.
  --quiet              Do not print text views to stdout.
  --allow-any-rom      Skip frozen ROM identity verification (tests only).
  --help, -h           Show this help and exit

Library:
  import {
    dumpState, formatDumpText, captureFrameDumps, attachChrLatchTracker,
    nesFromState, decodeOam, decodeNametables, parseRamRanges, keyRamFields,
  } from './tools/punchout/state-dump.mjs';

The JSON dump contains frame SHA-256/nonblank metrics, PPU registers/scroll,
palette RAM $3F00-$3F1F (NES indices + RGB) and $0480-$049F shadow, decoded
2 KiB CIRAM nametables (all 4 logical screens with active mirroring), OAM
shadow vs PPU OAM sprite lists, MMC2 PRG/CHR banks/latches + effective banks,
CPU registers, CPU RAM ranges, decoded key RAM fields, and APU event count.`;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function hex2(v) {
  return (v & 0xff).toString(16).toUpperCase().padStart(2, '0');
}
function hex4(v) {
  return (v & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}
function hexByteString(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += hex2(bytes[i]);
  return s;
}
function readU8(ram, addr) {
  return ram[addr & 0x07ff];
}
function readLe16Ram(ram, addr) {
  return readU8(ram, addr) | (readU8(ram, addr + 1) << 8);
}
function ramSlice(ram, start, end) {
  const out = new Uint8Array(end - start + 1);
  for (let i = 0; i < out.length; i++) out[i] = ram[(start + i) & 0x07ff];
  return out;
}

function normalizeRamRange(range) {
  if (typeof range === 'string') {
    const trimmed = range.trim();
    const named = DEFAULT_RAM_RANGES.find((r) => r.name === trimmed.toLowerCase());
    if (named) return { ...named };
    const m = /^\$?([0-9a-fA-F]{1,4})\s*-\s*\$?([0-9a-fA-F]{1,4})$/.exec(trimmed);
    if (!m) throw new Error(`bad RAM range "${range}" (expected hex start-end)`);
    const start = parseInt(m[1], 16);
    const end = parseInt(m[2], 16);
    if (start > end || end > 0x07ff) {
      throw new Error(`RAM range "${range}" must be within $0000-$07FF`);
    }
    return { name: `${hex4(start)}-${hex4(end)}`, start, end };
  }
  if (range && typeof range === 'object') {
    const start = range.start | 0;
    const end = range.end | 0;
    if (start < 0 || end > 0x07ff || start > end) {
      throw new Error(`bad RAM range object ${JSON.stringify(range)}`);
    }
    return {
      name: range.name || `${hex4(start)}-${hex4(end)}`,
      start,
      end,
    };
  }
  throw new Error('bad RAM range entry');
}

export function parseRamRanges(spec) {
  if (spec === undefined || spec === null || spec === '') {
    return DEFAULT_RAM_RANGES.map((r) => ({ ...r }));
  }
  const list = Array.isArray(spec) ? spec : String(spec).split(/[,\s]+/).filter(Boolean);
  if (!list.length) return DEFAULT_RAM_RANGES.map((r) => ({ ...r }));
  return list.map(normalizeRamRange);
}

// ---------------------------------------------------------------------------
// OAM / nametable / palette / mapper decoders
// ---------------------------------------------------------------------------

/** Decode 256 OAM bytes into 64 NES sprite records (Y, tile, attr, X). */
export function decodeOam(bytes) {
  if (!bytes || bytes.length < 256) throw new Error('decodeOam requires 256 bytes');
  const sprites = [];
  for (let i = 0; i < 64; i++) {
    const off = i * 4;
    const y = bytes[off];
    const tile = bytes[off + 1];
    const attr = bytes[off + 2];
    const x = bytes[off + 3];
    sprites.push({
      index: i,
      y,
      tile,
      attr,
      x,
      palette: attr & 0x03,
      priority: (attr & 0x20) !== 0,
      flipH: (attr & 0x40) !== 0,
      flipV: (attr & 0x80) !== 0,
      // NES sprite Y is top minus one. Y >= $EF places the sprite fully
      // off-screen (top = Y+1 >= 240).
      inRange: y < 0xef,
      screenY: (y + 1) & 0xff,
    });
  }
  return sprites;
}

/**
 * Decode the 2 KiB CIRAM into the 4 logical nametables under the active
 * mirroring. Each screen contains 960 tile bytes (32x30), 64 attribute bytes
 * and a small summary.
 */
export function decodeNametables(ppu) {
  const mirroring = ppu.mirroring === 'vertical' ? 'vertical' : 'horizontal';
  const vram = ppu.vram;
  const screens = [];
  for (let screen = 0; screen < 4; screen++) {
    const ciramOffset = mirroring === 'vertical'
      ? ((screen & 1) << 10)
      : (((screen >> 1) & 1) << 10);
    const tiles = new Uint8Array(960);
    const attr = new Uint8Array(64);
    for (let i = 0; i < 960; i++) tiles[i] = vram[ciramOffset + i];
    for (let i = 0; i < 64; i++) attr[i] = vram[ciramOffset + 0x3c0 + i];
    const unique = new Set(tiles);
    screens.push({
      screen,
      ppuBase: `$2${screen}00`,
      ciramOffset,
      tiles: Array.from(tiles),
      attr: Array.from(attr),
      tileSha256: sha256Hex(tiles),
      attrSha256: sha256Hex(attr),
      uniqueTileCount: unique.size,
      nonZeroTiles: tiles.reduce((n, t) => n + (t !== 0 ? 1 : 0), 0),
    });
  }
  return {
    mirroring,
    vramSha256: sha256Hex(vram),
    screens,
  };
}

function buildPaletteState(nes) {
  const ppu = nes.ppu;
  const entries = [];
  for (let i = 0; i < 32; i++) {
    const nesIndex = ppu.paletteRead(0x3f00 + i) & 0x3f;
    const color = nesColor(nesIndex);
    entries.push({
      offset: i,
      ppuAddr: `$3F${hex2(i)}`,
      nes: nesIndex,
      rgb: [color.r, color.g, color.b],
      hex: color.hex,
    });
  }
  const shadow = ramSlice(nes.ram, 0x0480, 0x049f);
  const diff = [];
  for (let i = 0; i < 32; i++) {
    if ((shadow[i] & 0x3f) !== entries[i].nes) {
      diff.push({
        offset: i,
        ppuAddr: entries[i].ppuAddr,
        shadow: shadow[i] & 0x3f,
        ppu: entries[i].nes,
      });
    }
  }
  return {
    ppu: entries,
    nesIndices: entries.map((e) => e.nes),
    rgb: entries.map((e) => e.rgb),
    rawStorageHex: hexByteString(ppu.palette),
    shadow: {
      source: '$0480-$049F',
      hex: hexByteString(shadow),
      values: Array.from(shadow),
      finalBackdrop$04A1: readU8(nes.ram, 0x04a1),
      matchesPpuMirrored: diff.length === 0,
      diff,
    },
  };
}

function decodePpuCtrl(v) {
  return {
    nmiEnable: (v & 0x80) !== 0,
    spriteSize: (v & 0x20) ? 16 : 8,
    bgPatternTable: (v & 0x10) ? 0x1000 : 0x0000,
    spritePatternTable: (v & 0x08) ? 0x1000 : 0x0000,
    vramIncrement: (v & 0x04) ? 32 : 1,
    baseNametable: v & 0x03,
  };
}
function decodePpuMask(v) {
  return {
    greyscale: (v & 0x01) !== 0,
    showBgLeft8: (v & 0x02) !== 0,
    showSpritesLeft8: (v & 0x04) !== 0,
    showBg: (v & 0x08) !== 0,
    showSprites: (v & 0x10) !== 0,
    emphasizeRgb: (v >> 5) & 7,
  };
}
function decodePpuStatus(v) {
  return {
    vblank: (v & 0x80) !== 0,
    sprite0Hit: (v & 0x40) !== 0,
    spriteOverflow: (v & 0x20) !== 0,
  };
}
function decomposeLoopy(v) {
  return {
    coarseX: v & 0x1f,
    coarseY: (v >> 5) & 0x1f,
    nametableX: (v >> 10) & 1,
    nametableY: (v >> 11) & 1,
    fineY: (v >> 12) & 7,
  };
}

export function getChrMapperState(nes) {
  const m = nes.mapper;
  const latch0 = m.latch0 === 0xfe ? 0xfe : 0xfd;
  const latch1 = m.latch1 === 0xfe ? 0xfe : 0xfd;
  const effectiveLowerBank = latch0 === 0xfd ? m.chrBank0FD : m.chrBank0FE;
  const effectiveUpperBank = latch1 === 0xfd ? m.chrBank1FD : m.chrBank1FE;
  let prgRamNonZero = 0;
  for (let i = 0; i < m.prgRam.length; i++) if (m.prgRam[i] !== 0) prgRamNonZero++;
  return {
    prgBank: m.prgBank & 0x0f,
    mutablePrgBank: m.prgBank & 0x0f,
    fixedPrgBanks: [m.prgBankCount - 3, m.prgBankCount - 2, m.prgBankCount - 1],
    chrBank0FD: m.chrBank0FD,
    chrBank0FE: m.chrBank0FE,
    chrBank1FD: m.chrBank1FD,
    chrBank1FE: m.chrBank1FE,
    latch0,
    latch1,
    latch0Hex: `0x${latch0.toString(16).toUpperCase()}`,
    latch1Hex: `0x${latch1.toString(16).toUpperCase()}`,
    mirroring: m.mirroring,
    effectiveChrBanks: {
      lower: effectiveLowerBank,
      upper: effectiveUpperBank,
    },
    prgRam: {
      size: m.prgRam.length,
      nonZeroBytes: prgRamNonZero,
      sha256: sha256Hex(m.prgRam),
    },
  };
}

/**
 * Wrap mapper.ppuRead to record pattern-table reads, CHR banks used and latch
 * transitions (after triggering reads, as in hardware/MMC2). The caller must
 * invoke detach() to restore the mapper.
 */
export function attachChrLatchTracker(nes, { maxTransitions = 1024 } = {}) {
  const mapper = nes.mapper;
  if (!mapper || typeof mapper.ppuRead !== 'function') {
    throw new Error('attachChrLatchTracker: NES has no mapper.ppuRead');
  }
  const original = mapper.ppuRead;
  const state = {
    reads: 0,
    lowerReads: 0,
    upperReads: 0,
    banks: {},
    lowerBanks: {},
    upperBanks: {},
    transitionCount: 0,
    latchTransitions: [],
    latchesSeenLower: {},
    latchesSeenUpper: {},
  };
  const tracker = {
    reset() {
      state.reads = 0;
      state.lowerReads = 0;
      state.upperReads = 0;
      state.banks = {};
      state.lowerBanks = {};
      state.upperBanks = {};
      state.transitionCount = 0;
      state.latchTransitions = [];
      state.latchesSeenLower = {};
      state.latchesSeenUpper = {};
    },
    snapshot() {
      return {
        reads: state.reads,
        lowerReads: state.lowerReads,
        upperReads: state.upperReads,
        banks: { ...state.banks },
        lowerBanks: { ...state.lowerBanks },
        upperBanks: { ...state.upperBanks },
        transitionCount: state.transitionCount,
        latchTransitions: state.latchTransitions.slice(),
        final: {
          latch0: mapper.latch0,
          latch1: mapper.latch1,
          effectiveLowerBank: mapper.latch0 === 0xfd ? mapper.chrBank0FD : mapper.chrBank0FE,
          effectiveUpperBank: mapper.latch1 === 0xfd ? mapper.chrBank1FD : mapper.chrBank1FE,
        },
      };
    },
    detach() {
      if (mapper.ppuRead !== wrapper) {
        throw new Error('attachChrLatchTracker: mapper.ppuRead was replaced or already detached');
      }
      mapper.ppuRead = original;
    },
  };
  const wrapper = function ppuReadTracked(addr) {
    const a = addr & 0x3fff;
    let table = -1;
    let bank = -1;
    let latchBefore0 = mapper.latch0;
    let latchBefore1 = mapper.latch1;
    if (a < 0x2000) {
      if (a < 0x1000) {
        table = 0;
        bank = latchBefore0 === 0xfd ? mapper.chrBank0FD : mapper.chrBank0FE;
        state.lowerReads++;
        state.lowerBanks[bank] = (state.lowerBanks[bank] || 0) + 1;
        const k = latchBefore0 === 0xfe ? 'FE' : 'FD';
        state.latchesSeenLower[k] = (state.latchesSeenLower[k] || 0) + 1;
      } else {
        table = 1;
        bank = latchBefore1 === 0xfd ? mapper.chrBank1FD : mapper.chrBank1FE;
        state.upperReads++;
        state.upperBanks[bank] = (state.upperBanks[bank] || 0) + 1;
        const k = latchBefore1 === 0xfe ? 'FE' : 'FD';
        state.latchesSeenUpper[k] = (state.latchesSeenUpper[k] || 0) + 1;
      }
      state.reads++;
      state.banks[bank] = (state.banks[bank] || 0) + 1;
    }
    const value = original.call(mapper, addr);
    if (a < 0x2000) {
      if (latchBefore0 !== mapper.latch0) {
        state.transitionCount++;
        if (state.latchTransitions.length < maxTransitions) {
          state.latchTransitions.push({
            table: 'lower',
            from: `0x${latchBefore0.toString(16).toUpperCase()}`,
            to: `0x${mapper.latch0.toString(16).toUpperCase()}`,
            addr: `$0${hex4(a & 0x0fff)}`,
            bankUsed: bank,
          });
        }
      }
      if (latchBefore1 !== mapper.latch1) {
        state.transitionCount++;
        if (state.latchTransitions.length < maxTransitions) {
          state.latchTransitions.push({
            table: 'upper',
            from: `0x${latchBefore1.toString(16).toUpperCase()}`,
            to: `0x${mapper.latch1.toString(16).toUpperCase()}`,
            addr: `$1${hex4(a & 0x0fff)}`,
            bankUsed: bank,
          });
        }
      }
    }
    return value;
  };
  mapper.ppuRead = wrapper;
  return tracker;
}

// ---------------------------------------------------------------------------
// Key RAM decode
// ---------------------------------------------------------------------------

export function keyRamFields(nes) {
  const ram = nes.ram;
  const u8 = (a) => readU8(ram, a);
  const w = (a) => readLe16Ram(ram, a);
  const slice = (a, len) => ramSlice(ram, a, a + len - 1);
  const sceneRecord = slice(0x06e0, 16);
  const paletteShadow = slice(0x0480, 32);
  const vramQueueBytes = slice(0x0413, 109);
  return {
    ppuShadows: {
      ppuCtrl$10: u8(0x10),
      ppuMask$11: u8(0x11),
      mirroring$12: u8(0x12),
      scrollX$13: u8(0x13),
      scrollNametable$14: u8(0x14),
      splitScrollX$15: u8(0x15),
      splitNametable$16: u8(0x16),
      scrollY$20: u8(0x20),
      nametableBit$21: u8(0x21),
      splitLock$22: u8(0x22),
    },
    flow: {
      inputState$00: u8(0x00),
      sceneMode$01: u8(0x01),
      dynamicPrgBank$02: u8(0x02),
      dynamicIndex$03: u8(0x03),
      gameFlag$04: u8(0x04),
      lastBank$0D: u8(0x0d),
      savedBank$0E: u8(0x0e),
      dmaPending$17: u8(0x17),
      nmiMode$1D: u8(0x1d),
      frameCounter$1E: u8(0x1e),
      waitCounter$1F: u8(0x1f),
      menuTimers$04C0_$04C8: Array.from(slice(0x04c0, 9)),
      paletteFade$04C8: u8(0x04c8),
      menuCountdown$04C6: u8(0x04c6),
      menuTimer$04C7: u8(0x04c7),
    },
    chrAudioShadows: {
      lowerChrShadow$A9: u8(0xa9),
      upperChrShadow$69: u8(0x69),
      bank11Control$60: u8(0x60),
      bank11Control$61: u8(0x61),
      mix$18: u8(0x18),
      mix$19: u8(0x19),
      seed80_82: Array.from(slice(0x80, 3)),
      spriteCtrl$A0_A2: Array.from(slice(0xa0, 3)),
      audioF0_F7: Array.from(slice(0xf0, 8)),
    },
    palette: {
      pending$04A0: u8(0x04a0),
      savedBackdrop$04A1: u8(0x04a1),
      shadowHex: hexByteString(paletteShadow),
      shadowValues: Array.from(paletteShadow),
    },
    vramQueue: {
      pendingFlag$0410: u8(0x0410),
      pending: (u8(0x0410) & 0x80) !== 0,
      addr$0411_$0413: `$${hex4(u8(0x0412) << 8 | u8(0x0411))}`,
      addrLow$0411: u8(0x0411),
      addrHigh$0412: u8(0x0412),
      bytes$0413: hexByteString(vramQueueBytes),
      first16Bytes: Array.from(vramQueueBytes.subarray(0, 16)),
    },
    sceneRecord$06E0_$06EF: {
      hex: hexByteString(sceneRecord),
      bytes: Array.from(sceneRecord),
      word$06E0: w(0x06e0),
      word$06E2: w(0x06e2),
      word$06E4: w(0x06e4),
      word$06E6: w(0x06e6),
      word$06E8: w(0x06e8),
      word$06EA: w(0x06ea),
      word$06EC: w(0x06ec),
      chrUpperBank$06EE: u8(0x06ee),
      chrLowerBank$06EF: u8(0x06ef),
    },
    events: {
      struct$06C0_$06C2: Array.from(slice(0x06c0, 3)),
      index$06DE_$06DF: w(0x06de),
      scrollEventStruct$06BF_$06C2: Array.from(slice(0x06bf, 4)),
    },
    controller: {
      rawSamples$06A0_$06A7: Array.from(slice(0x06a0, 8)),
      state$D0_$D1: Array.from(slice(0xd0, 2)),
      latches$D2_$DF: Array.from(slice(0xd2, 14)),
    },
    audioTimers$071E_$0726: Array.from(slice(0x071e, 9)),
    samplePlayer$07E0_$07FF: Array.from(slice(0x07e0, 32)),
  };
}

// ---------------------------------------------------------------------------
// Full dump
// ---------------------------------------------------------------------------

export function dumpState(nes, options = {}) {
  if (!nes || !nes.ppu || !nes.mapper || !nes.ram) {
    throw new TypeError('dumpState requires a NES instance');
  }
  const ppu = nes.ppu;
  const rgb = ppu.getFrameRgb();
  const indexed = ppu.getFrameIndexed();
  let nonBlankPixels = 0;
  for (let i = 0; i + 2 < rgb.length; i += 3) {
    if (rgb[i] !== 0 || rgb[i + 1] !== 0 || rgb[i + 2] !== 0) nonBlankPixels++;
  }
  const rom = options.rom || nes.rom || null;
  const romInfo = rom
    ? {
        sha256: rom.sha256 || null,
        prgSha256: rom.prgSha256 || null,
        chrSha256: rom.chrSha256 || null,
        mapper: rom.header ? rom.header.mapper : null,
        prgBanks: rom.prg ? rom.prg.length / 8192 : null,
        chrBanks: rom.chr ? rom.chr.length / 4096 : null,
      }
    : null;

  const ranges = parseRamRanges(options.ramRanges);
  const ramObj = {};
  const includeRangeHex = options.includeRangeHex !== false;
  for (const r of ranges) {
    const bytes = ramSlice(nes.ram, r.start, r.end);
    const key = `${hex4(r.start)}-${hex4(r.end)}`;
    ramObj[key] = {
      name: r.name,
      start: r.start,
      end: r.end,
      length: bytes.length,
      sha256: sha256Hex(bytes),
      ...(includeRangeHex ? { hex: hexByteString(bytes) } : {}),
    };
  }

  const mapperState = getChrMapperState(nes);
  const trackerSnapshot = options.chrTracker && typeof options.chrTracker.snapshot === 'function'
    ? options.chrTracker.snapshot()
    : null;

  const ppuOam = Uint8Array.from(ppu.oam);
  const shadowOam = ramSlice(nes.ram, 0x0200, 0x02ff);
  const nametables = decodeNametables(ppu);
  const palette = buildPaletteState(nes);

  const cpuState = nes.cpu.getState();
  const apuTrace = nes.apuTrace;
  const apuEventCount = apuTrace && Array.isArray(apuTrace.events)
    ? apuTrace.events.length
    : (apuTrace && typeof apuTrace.getEvents === 'function' ? apuTrace.getEvents().length : 0);

  const tDecoded = decomposeLoopy(ppu.t);
  const vDecoded = decomposeLoopy(ppu.v);
  const scroll = {
    t: {
      ...tDecoded,
      scrollX: tDecoded.coarseX * 8 + ppu.fineX,
      scrollY: tDecoded.coarseY * 8 + tDecoded.fineY,
    },
    v: {
      ...vDecoded,
      pixelX: vDecoded.coarseX * 8 + ppu.fineX,
      pixelY: vDecoded.coarseY * 8 + vDecoded.fineY,
    },
    fineX: ppu.fineX,
  };

  return {
    schema: STATE_DUMP_SCHEMA,
    generator: STATE_DUMP_GENERATOR,
    rom: romInfo,
    frame: ppu.frame,
    frameMetrics: {
      width: FRAME_WIDTH,
      height: FRAME_HEIGHT,
      sha256: sha256Hex(rgb),
      indexedSha256: sha256Hex(indexed),
      nonBlankPixels,
      indexedUniqueColors: new Set(indexed).size,
    },
    cpu: {
      ...cpuState,
      pcHex: `$${hex4(cpuState.pc)}`,
      instructions: nes.instructions,
      openBus: nes.openBus,
      irqPending: !!nes.irqPending,
    },
    ppu: {
      frame: ppu.frame,
      scanline: ppu.scanline,
      dot: ppu.dot,
      ctrl: ppu.ctrl,
      mask: ppu.mask,
      status: ppu.status,
      oamAddr: ppu.oamAddr,
      v: ppu.v,
      t: ppu.t,
      fineX: ppu.fineX,
      w: ppu.w,
      readBuffer: ppu.readBuffer,
      mirroring: ppu.mirroring,
      ctrlFlags: decodePpuCtrl(ppu.ctrl),
      maskFlags: decodePpuMask(ppu.mask),
      statusFlags: decodePpuStatus(ppu.status),
      scroll,
      palette,
      nametables: {
        mirroring: nametables.mirroring,
        vramSha256: nametables.vramSha256,
        ...(options.includeVramHex === false ? {} : { vramHex: hexByteString(ppu.vram) }),
        screens: nametables.screens,
      },
      oam: {
        shadowSha256: sha256Hex(shadowOam),
        ppuSha256: sha256Hex(ppuOam),
        match: sha256Hex(shadowOam) === sha256Hex(ppuOam),
        shadow: {
          address: '$0200-$02FF',
          hex: options.includeOamHex === false ? undefined : hexByteString(shadowOam),
          sprites: decodeOam(shadowOam),
        },
        ppu: {
          hex: options.includeOamHex === false ? undefined : hexByteString(ppuOam),
          sprites: decodeOam(ppuOam),
        },
        activeSpriteCount: decodeOam(shadowOam).filter((s) => s.inRange).length,
      },
    },
    mmc2: mapperState,
    chr: {
      patternTables: [
        {
          base: '$0000-$0FFF',
          latch: mapperState.latch0Hex,
          effectiveBank: mapperState.effectiveChrBanks.lower,
          fdBank: mapperState.chrBank0FD,
          feBank: mapperState.chrBank0FE,
        },
        {
          base: '$1000-$1FFF',
          latch: mapperState.latch1Hex,
          effectiveBank: mapperState.effectiveChrBanks.upper,
          fdBank: mapperState.chrBank1FD,
          feBank: mapperState.chrBank1FE,
        },
      ],
      activity: trackerSnapshot,
    },
    apu: {
      eventCount: apuEventCount,
      maxEvents: apuTrace ? apuTrace.maxEvents : null,
      dropped: apuTrace ? apuTrace.dropped : null,
      nextSequence: apuTrace ? apuTrace.nextSequence : null,
      traceFrame: apuTrace ? apuTrace.frame : null,
    },
    ram: {
      size: nes.ram.length,
      sha256: sha256Hex(nes.ram),
      ranges: ramObj,
    },
    keyRam: keyRamFields(nes),
  };
}

export function nesFromState(rom, state, options = {}) {
  const nes = new NES(rom, options);
  nes.setState(state);
  return nes;
}

export function loadStateFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

// ---------------------------------------------------------------------------
// Readable text view
// ---------------------------------------------------------------------------

export function formatDumpText(dump, options = {}) {
  const {
    includeNametableGrid = true,
    includeAllSprites = false,
    includeRamHex = true,
  } = options;
  const lines = [];
  const p = (s = '') => lines.push(s);

  p(`=== Punch-Out state dump: frame ${dump.frame} ===`);
  p(`schema: ${dump.schema}`);
  if (dump.rom) {
    p(`ROM: sha256=${dump.rom.sha256} mapper=${dump.rom.mapper} PRG=${dump.rom.prgBanks} banks CHR=${dump.rom.chrBanks} banks`);
  }
  const fm = dump.frameMetrics;
  p(`Frame ${dump.frame}: sha256=${fm.sha256} nonBlankPixels=${fm.nonBlankPixels} indexedSha256=${fm.indexedSha256} uniqueColors=${fm.indexedUniqueColors}`);
  const c = dump.cpu;
  p(`CPU: PC=${c.pcHex} A=$${hex2(c.a)} X=$${hex2(c.x)} Y=$${hex2(c.y)} SP=$${hex2(c.sp)} P=$${hex2(c.p)} cycles=${c.cycles} instructions=${c.instructions}`);
  const ppu = dump.ppu;
  p(`PPU: frame=${ppu.frame} scanline=${ppu.scanline} dot=${ppu.dot} CTRL=$${hex2(ppu.ctrl)} MASK=$${hex2(ppu.mask)} STATUS=$${hex2(ppu.status)} OAMADDR=$${hex2(ppu.oamAddr)} v=$${hex4(ppu.v)} t=$${hex4(ppu.t)} fineX=${ppu.fineX} w=${ppu.w} readBuffer=$${hex2(ppu.readBuffer)}`);
  p(`  PPUCTRL: nmi=${ppu.ctrlFlags.nmiEnable ? 'on' : 'off'} baseNT=${ppu.ctrlFlags.baseNametable} inc=${ppu.ctrlFlags.vramIncrement} spritePT=$${hex4(ppu.ctrlFlags.spritePatternTable)} bgPT=$${hex4(ppu.ctrlFlags.bgPatternTable)} spriteSize=${ppu.ctrlFlags.spriteSize}`);
  p(`  PPUMASK: bg=${ppu.maskFlags.showBg ? 'on' : 'off'} sprites=${ppu.maskFlags.showSprites ? 'on' : 'off'} bgLeft8=${ppu.maskFlags.showBgLeft8 ? 'on' : 'off'} sprLeft8=${ppu.maskFlags.showSpritesLeft8 ? 'on' : 'off'} greyscale=${ppu.maskFlags.greyscale ? 'on' : 'off'} emphasis=${ppu.maskFlags.emphasizeRgb}`);
  p(`  PPUSTATUS: vblank=${ppu.statusFlags.vblank} sprite0=${ppu.statusFlags.sprite0Hit} overflow=${ppu.statusFlags.spriteOverflow}`);
  const sc = ppu.scroll;
  p(`  Scroll: t coarseX=${sc.t.coarseX} coarseY=${sc.t.coarseY} NT=(${sc.t.nametableX},${sc.t.nametableY}) fineY=${sc.t.fineY} fineX=${sc.fineX} -> x=${sc.t.scrollX} y=${sc.t.scrollY}; v coarseX=${sc.v.coarseX} coarseY=${sc.v.coarseY} fineY=${sc.v.fineY} -> x=${sc.v.pixelX} y=${sc.v.pixelY}`);
  p(`  Mirroring: ${ppu.mirroring}`);

  // Palette
  p('Palette RAM $3F00-$3F1F (effective reads, NES index + RGB hex/dec):');
  for (let g = 0; g < 4; g++) {
    const row = [];
    for (let k = 0; k < 4; k++) {
      const e = ppu.palette.ppu[g * 4 + k];
      row.push(`${e.ppuAddr}=${hex2(e.nes)} ${e.hex}(${e.rgb.join(',')})`);
    }
    p(`  BG${g}: ${row.join(' | ')}`);
  }
  for (let g = 0; g < 4; g++) {
    const row = [];
    for (let k = 0; k < 4; k++) {
      const e = ppu.palette.ppu[16 + g * 4 + k];
      row.push(`${e.ppuAddr}=${hex2(e.nes)} ${e.hex}(${e.rgb.join(',')})`);
    }
    p(`  SP${g}: ${row.join(' | ')}`);
  }
  p(`  Shadow $0480-$049F: ${ppu.palette.shadow.hex}`);
  p(`  Shadow matches PPU (mirror-aware): ${ppu.palette.shadow.matchesPpuMirrored ? 'yes' : 'no'}`);
  if (!ppu.palette.shadow.matchesPpuMirrored) {
    for (const d of ppu.palette.shadow.diff) {
      p(`    diff ${d.ppuAddr}: shadow=$${hex2(d.shadow)} ppu=$${hex2(d.ppu)}`);
    }
  }
  p(`  Palette pending $04A0=$${hex2(dump.keyRam.palette.pending$04A0)} savedBackdrop $04A1=$${hex2(dump.keyRam.palette.savedBackdrop$04A1)}`);

  // OAM
  const oam = ppu.oam;
  const spriteList = oam.shadow.sprites;
  const active = spriteList.filter((s) => s.inRange);
  p(`OAM: shadow $0200-$02FF == PPU OAM: ${oam.match ? 'yes' : 'no'} | active(Y<0xEF)=${oam.activeSpriteCount} | shadowSha=${oam.shadowSha256.slice(0, 16)}... ppuSha=${oam.ppuSha256.slice(0, 16)}...`);
  p('  idx  Y    X    tile attr pal prio flipH flipV');
  const shown = includeAllSprites ? spriteList : active;
  if (!shown.length) p('  (none)');
  for (const s of shown) {
    p(`  ${String(s.index).padStart(3)}  $${hex2(s.y)}  $${hex2(s.x)}  $${hex2(s.tile)}  $${hex2(s.attr)}   ${s.palette}   ${s.priority ? '1' : '0'}    ${s.flipH ? '1' : '0'}     ${s.flipV ? '1' : '0'}`);
  }

  // MMC2 / CHR
  const mmc = dump.mmc2;
  p(`MMC2: PRG bank=${mmc.prgBank} (fixed banks ${mmc.fixedPrgBanks.join('/')}) mirroring=${mmc.mirroring} PRG RAM nonzero=${mmc.prgRam.nonZeroBytes}/${mmc.prgRam.size}`);
  p(`  CHR regs: B000(FD0)=${mmc.chrBank0FD} C000(FE0)=${mmc.chrBank0FE} D000(FD1)=${mmc.chrBank1FD} E000(FE1)=${mmc.chrBank1FE}`);
  p(`  Latches: latch0=${mmc.latch0Hex} latch1=${mmc.latch1Hex} -> effective lower($0000-$0FFF)=bank ${mmc.effectiveChrBanks.lower}, upper($1000-$1FFF)=bank ${mmc.effectiveChrBanks.upper}`);
  if (dump.chr.activity) {
    const a = dump.chr.activity;
    const fmtBanks = (b) => Object.keys(b).sort((x, y) => x - y).map((k) => `${k}:${b[k]}`).join(' ') || '(none)';
    p(`  CHR activity (step producing frame ${dump.frame}): reads=${a.reads} lower=${a.lowerReads} upper=${a.upperReads} transitions=${a.transitionCount}`);
    p(`    lowerBanks={${fmtBanks(a.lowerBanks)}} upperBanks={${fmtBanks(a.upperBanks)}}`);
    if (a.latchTransitions.length) {
      const sample = a.latchTransitions.slice(0, 8).map((t) => `${t.table}:${t.from}->${t.to}@${t.addr}`).join(', ');
      p(`    first transitions: ${sample}${a.transitionCount > 8 ? ` ... (+${a.transitionCount - 8})` : ''}`);
    }
  }

  // APU
  p(`APU: eventCount=${dump.apu.eventCount} dropped=${dump.apu.dropped} nextSequence=${dump.apu.nextSequence}`);

  // RAM
  p(`CPU RAM: sha256=${dump.ram.sha256} ranges=${Object.keys(dump.ram.ranges).length}`);
  p('Key RAM fields:');
  const kr = dump.keyRam;
  const flatPairs = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj)) {
      if (Array.isArray(v)) {
        const hex = v.map((x) => (typeof x === 'number' ? hex2(x) : String(x))).join(' ');
        p(`  ${prefix}${k}: [${hex}]`);
      } else if (v && typeof v === 'object') {
        const keys = Object.entries(v).map(([kk, vv]) => `${kk}=${Array.isArray(vv) ? '[' + vv.map((x) => (typeof x === 'number' ? hex2(x) : String(x))).join(' ') + ']' : (typeof vv === 'number' ? `$${hex2(vv)}` : String(vv))}`);
        p(`  ${prefix}${k}: ${keys.join(' ')}`);
      } else {
        p(`  ${prefix}${k}: ${typeof v === 'number' ? `$${hex2(v)}` : String(v)}`);
      }
    }
  };
  flatPairs(kr.ppuShadows, '');
  flatPairs(kr.flow, '');
  flatPairs(kr.chrAudioShadows, '');
  p(`  palette: pending=$${hex2(kr.palette.pending$04A0)} savedBackdrop=$${hex2(kr.palette.savedBackdrop$04A1)} shadow=${kr.palette.shadowHex}`);
  p(`  vramQueue: pendingFlag=$${hex2(kr.vramQueue.pendingFlag$0410)} addr=${kr.vramQueue.addr$0411_$0413} first16=${kr.vramQueue.first16Bytes.map(hex2).join(' ')}`);
  p(`  sceneRecord $06E0-$06EF: ${kr.sceneRecord$06E0_$06EF.hex}`);
  p(`    words: E0=${hex4(kr.sceneRecord$06E0_$06EF.word$06E0)} E2=${hex4(kr.sceneRecord$06E0_$06EF.word$06E2)} E4=${hex4(kr.sceneRecord$06E0_$06EF.word$06E4)} E6=${hex4(kr.sceneRecord$06E0_$06EF.word$06E6)} E8=${hex4(kr.sceneRecord$06E0_$06EF.word$06E8)} EA=${hex4(kr.sceneRecord$06E0_$06EF.word$06EA)} EC=${hex4(kr.sceneRecord$06E0_$06EF.word$06EC)} chrUpper=$06EE:${kr.sceneRecord$06E0_$06EF.chrUpperBank$06EE} chrLower=$06EF:${kr.sceneRecord$06E0_$06EF.chrLowerBank$06EF}`);
  p(`  events: struct06C0=${kr.events.struct$06C0_$06C2.map(hex2).join(' ')} index06DE=${hex4(kr.events.index$06DE_$06DF)} scrollStruct06BF=${kr.events.scrollEventStruct$06BF_$06C2.map(hex2).join(' ')}`);
  p(`  controller: raw06A0=${kr.controller.rawSamples$06A0_$06A7.map(hex2).join(' ')} stateD0D1=${kr.controller.state$D0_$D1.map(hex2).join(' ')} latchesD2DF=${kr.controller.latches$D2_$DF.map(hex2).join(' ')}`);
  if (includeRamHex) {
    p('CPU RAM ranges (hex):');
    for (const [key, r] of Object.entries(dump.ram.ranges)) {
      p(`  ${key} [${r.name}] sha256=${r.sha256.slice(0, 16)}... hex=${r.hex}`);
    }
  } else {
    p('CPU RAM ranges (hex omitted):');
    for (const [key, r] of Object.entries(dump.ram.ranges)) {
      p(`  ${key} [${r.name}] len=${r.length} sha256=${r.sha256.slice(0, 16)}...`);
    }
  }

  // Nametables
  const nt = ppu.nametables;
  const decodedRows = [];
  try {
    for (let row = 0; row < 30; row++) {
      const text = decodeVisibleRowText(dump, row, { trim: true });
      if (text) decodedRows.push({ row, text });
    }
  } catch {
    // decoding is best-effort display decoration only
  }
  if (decodedRows.length) {
    p('Decoded visible text rows (CHR bank 0 font tiles $01-$27/$FF):');
    for (const r of decodedRows) p(`  row ${String(r.row).padStart(2)}: "${r.text}"`);
  }
  p(`Nametables (mirroring=${nt.mirroring}, vramSha=${nt.vramSha256}):`);
  const seenCiram = new Map();
  for (const scr of nt.screens) {
    const dupOf = seenCiram.get(scr.ciramOffset);
    if (!includeNametableGrid) {
      p(`  screen ${scr.screen} (${scr.ppuBase}) -> CIRAM $${hex4(scr.ciramOffset)} uniqueTiles=${scr.uniqueTileCount} nonZero=${scr.nonZeroTiles} tileSha=${scr.tileSha256.slice(0, 16)}... attrSha=${scr.attrSha256.slice(0, 16)}...${dupOf !== undefined ? ` (mirrors screen ${dupOf})` : ''}`);
      if (dupOf === undefined) seenCiram.set(scr.ciramOffset, scr.screen);
      continue;
    }
    p(`  screen ${scr.screen} (${scr.ppuBase}) -> CIRAM $${hex4(scr.ciramOffset)} uniqueTiles=${scr.uniqueTileCount} nonZero=${scr.nonZeroTiles} tileSha=${scr.tileSha256.slice(0, 16)}... attrSha=${scr.attrSha256.slice(0, 16)}...`);
    if (dupOf !== undefined) {
      p(`    (same CIRAM as screen ${dupOf}; tile grid omitted)`);
      continue;
    }
    seenCiram.set(scr.ciramOffset, scr.screen);
    for (let row = 0; row < 30; row++) {
      let line = '';
      for (let col = 0; col < 32; col++) line += hex2(scr.tiles[row * 32 + col]);
      p(`    r${String(row).padStart(2, '0')}: ${line}`);
    }
    for (let row = 0; row < 8; row++) {
      let line = '';
      for (let col = 0; col < 8; col++) line += hex2(scr.attr[row * 8 + col]);
      p(`    a${row}: ${line}`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Capture / CLI support
// ---------------------------------------------------------------------------

function normalizeButtonSpec(spec) {
  if (spec === undefined || spec === null) return 0;
  if (typeof spec === 'number') return spec & 0xff;
  if (typeof spec === 'string') {
    const s = spec.trim();
    if (!s || /^(none|release|-)$/i.test(s)) return 0;
    const maskMatch = /^(?:mask=)?(0x[0-9a-f]+)$/i.exec(s);
    if (maskMatch) return parseInt(maskMatch[1], 16) & 0xff;
    const decMaskMatch = /^mask=(\d+)$/i.exec(s);
    if (decMaskMatch) return parseInt(decMaskMatch[1], 10) & 0xff;
    return buttonsToMask(s);
  }
  return buttonsToMask(spec);
}

export function normalizeInputEntries(rawEntries) {
  const entries = [];
  (rawEntries || []).forEach((entry, order) => {
    if (!entry || typeof entry !== 'object') throw new Error(`input entry ${order}: expected object`);
    const frameRaw = entry.frame !== undefined ? entry.frame : entry.at;
    if (!Number.isInteger(frameRaw) || frameRaw < 0) {
      throw new Error(`input entry ${order}: frame must be a non-negative integer`);
    }
    const port = entry.port === 1 ? 1 : 0;
    let mask;
    if (entry.mask !== undefined) mask = normalizeButtonSpec(entry.mask);
    else if (entry.buttons !== undefined) mask = normalizeButtonSpec(entry.buttons);
    else if (entry.pressed !== undefined) mask = normalizeButtonSpec(entry.pressed);
    else if (entry.state !== undefined) mask = normalizeButtonSpec(entry.state);
    else mask = 0;
    entries.push({ frame: frameRaw, port, mask, order });
  });
  entries.sort((a, b) => (a.frame - b.frame) || (a.order - b.order));
  return entries;
}

export function parseInputScriptText(text, ext = '') {
  const clean = text.replace(/^\uFEFF/, '');
  let rawEntries = [];
  let jsonParsed = false;
  if (ext === '.json' || /^\s*[\[{]/.test(clean)) {
    try {
      const data = JSON.parse(clean);
      jsonParsed = true;
      if (Array.isArray(data)) rawEntries = data;
      else if (data && Array.isArray(data.frames)) rawEntries = data.frames;
      else if (data && Array.isArray(data.entries)) rawEntries = data.entries;
      else if (data && typeof data === 'object') {
        rawEntries = Object.keys(data)
          .filter((key) => /^\d+$/.test(key))
          .map((key) => ({ frame: Number(key), buttons: data[key] }));
      } else {
        throw new Error('JSON input script must be an array or object');
      }
    } catch (error) {
      if (ext === '.json') throw new Error(`invalid JSON input script: ${error.message}`);
    }
  }
  if (!jsonParsed) {
    rawEntries = [];
    const lines = clean.split(/\r?\n/);
    for (let lineNo = 0; lineNo < lines.length; lineNo++) {
      let line = lines[lineNo];
      const commentIdx = line.indexOf('#');
      if (commentIdx >= 0) line = line.slice(0, commentIdx);
      line = line.trim();
      if (!line) continue;
      const tokens = line.split(/\s+/);
      let frameToken = tokens.shift();
      if (frameToken.endsWith(':')) frameToken = frameToken.slice(0, -1);
      if (!/^\d+$/.test(frameToken)) {
        throw new Error(`input script line ${lineNo + 1}: bad frame "${frameToken}"`);
      }
      rawEntries.push({ frame: Number(frameToken), buttons: tokens.join(' ') });
    }
  }
  return normalizeInputEntries(rawEntries);
}

export function parseInputScript(filePath) {
  const resolved = path.resolve(process.cwd(), filePath);
  const text = fs.readFileSync(resolved, 'utf8');
  const entries = parseInputScriptText(text, path.extname(resolved).toLowerCase());
  return { filePath: resolved, entries };
}

/**
 * Run the reference NES from reset (or from options.startFrame via loadState)
 * and dump the requested completed frames. Input entries follow capture.mjs
 * semantics: each entry replaces the held mask for its port from that frame on,
 * applied before the frame is stepped.
 */
export function captureFrameDumps(rom, targets, options = {}) {
  const frameList = Array.isArray(targets) ? targets.slice() : [targets];
  if (!frameList.length) throw new Error('captureFrameDumps requires at least one frame number');
  for (const f of frameList) {
    if (!Number.isInteger(f) || f < 0) throw new Error(`invalid frame number ${f}`);
  }
  const sortedTargets = Array.from(new Set(frameList)).sort((a, b) => a - b);
  const nes = options.nes || new NES(rom, {
    traceApu: options.traceApu !== false,
    maxApuEvents: options.maxApuEvents || 0,
    maxInstructions: options.maxInstructions || 1000000,
    mirroring: options.mirroring,
  });
  if (options.state) {
    nes.setState(options.state);
  }
  if (sortedTargets[0] < nes.ppu.frame) {
    throw new Error(`target frame ${sortedTargets[0]} is before current state frame ${nes.ppu.frame}`);
  }
  const entries = Array.isArray(options.inputs) && options.inputs.length && options.inputs[0].mask !== undefined
    ? normalizeInputEntries(options.inputs)
    : normalizeInputEntries(options.inputs || []);
  let inputIndex = 0;
  const applyInputsUpTo = (frame) => {
    while (inputIndex < entries.length && entries[inputIndex].frame <= frame) {
      const e = entries[inputIndex++];
      nes.setButtonMask(e.mask, e.port);
    }
  };
  const tracker = options.trackChrLatch ? attachChrLatchTracker(nes, options.latchTrackerOptions || {}) : null;
  const dumps = [];
  try {
    for (const target of sortedTargets) {
      while (nes.ppu.frame < target) {
        const nextFrame = nes.ppu.frame + 1;
        if (tracker && nextFrame === target) tracker.reset();
        applyInputsUpTo(nextFrame);
        nes.stepFrame({ maxInstructions: options.maxInstructions || 1000000 });
      }
      if (tracker && target === 0) tracker.reset();
      dumps.push(dumpState(nes, {
        ...options,
        rom: options.romInfo || nes.rom,
        chrTracker: tracker,
      }));
    }
  } finally {
    if (tracker) tracker.detach();
  }
  return dumps;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseIntegerArg(text, name, min = 0) {
  if (!/^\d+$/.test(String(text))) {
    throw new Error(`${name} must be a non-negative integer, got "${text}"`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`${name} must be an integer >= ${min}, got "${text}"`);
  }
  return n;
}

function parseFrameList(text) {
  const parts = String(text).split(/[\s,]+/).filter(Boolean);
  if (!parts.length) throw new Error('frame list requires at least one frame');
  return parts.map((p) => parseIntegerArg(p, 'frame'));
}

function parseCliArgs(argv) {
  const opts = {
    frames: [208, 240],
    out: null,
    format: 'both',
    rom: null,
    input: null,
    loadState: null,
    saveState: null,
    ramRanges: null,
    trackLatch: false,
    nametableGrid: true,
    allSprites: false,
    ramHex: true,
    quiet: false,
    allowAnyRom: false,
    help: false,
  };
  const args = [];
  for (const raw of argv) {
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      args.push(raw.slice(0, idx), raw.slice(idx + 1));
    } else {
      args.push(raw);
    }
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const need = () => {
      if (i + 1 >= args.length) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--frame':
        opts.frames = [parseIntegerArg(need(), '--frame', 0)];
        break;
      case '--frames':
        opts.frames = parseFrameList(need());
        break;
      case '--out':
        opts.out = need();
        break;
      case '--format': {
        const v = need().toLowerCase();
        if (!['json', 'text', 'both'].includes(v)) throw new Error('--format must be json, text or both');
        opts.format = v;
        break;
      }
      case '--rom':
        opts.rom = need();
        break;
      case '--input':
        opts.input = need();
        break;
      case '--load-state':
        opts.loadState = need();
        break;
      case '--save-state':
        opts.saveState = need();
        break;
      case '--ram-ranges':
        opts.ramRanges = need();
        break;
      case '--track-latch':
        opts.trackLatch = true;
        break;
      case '--no-nametable-grid':
        opts.nametableGrid = false;
        break;
      case '--all-sprites':
        opts.allSprites = true;
        break;
      case '--no-ram-hex':
        opts.ramHex = false;
        break;
      case '--quiet':
        opts.quiet = true;
        break;
      case '--allow-any-rom':
        opts.allowAnyRom = true;
        break;
      default:
        throw new Error(`unknown option "${arg}"`);
    }
  }
  return opts;
}

function writeOutputFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`state-dump: ${error.message}`);
    console.error('Run with --help for usage.');
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }

  const rom = loadRom(opts.rom || DEFAULT_ROM_PATH, { allowAnyRom: opts.allowAnyRom });
  let inputs = [];
  if (opts.input) {
    const parsed = parseInputScript(opts.input);
    inputs = parsed.entries;
  }
  const state = opts.loadState ? loadStateFile(opts.loadState) : null;
  const nes = new NES(rom, { traceApu: true });

  let targets;
  const hasFrameArg = process.argv.slice(2).some((a) => a === '--frame' || a === '--frames' || a.startsWith('--frame=') || a.startsWith('--frames='));
  if (opts.loadState) {
    nes.setState(state);
    targets = hasFrameArg ? opts.frames.slice() : [nes.ppu.frame];
  } else {
    targets = opts.frames.slice();
  }
  for (const f of targets) {
    if (!Number.isInteger(f) || f < 0) {
      console.error(`state-dump: invalid frame ${f}`);
      process.exit(2);
    }
  }

  const dumps = captureFrameDumps(rom, targets, {
    nes,
    inputs,
    trackChrLatch: opts.trackLatch,
    ramRanges: opts.ramRanges,
    romInfo: rom,
  });

  const format = opts.format;
  const wantJson = format === 'json' || format === 'both';
  const wantText = format === 'text' || format === 'both';
  const texts = dumps.map((d) => formatDumpText(d, {
    includeNametableGrid: opts.nametableGrid,
    includeAllSprites: opts.allSprites,
    includeRamHex: opts.ramHex,
  }));

  if (opts.out) {
    const resolved = path.resolve(process.cwd(), opts.out);
    const isFileTarget = dumps.length === 1 && /\.(json|txt)$/i.test(resolved);
    if (isFileTarget) {
      const ext = path.extname(resolved).toLowerCase();
      if (ext === '.json') {
        if (!wantJson) throw new Error('--out *.json requires --format json or both');
        writeOutputFile(resolved, JSON.stringify(dumps[0], null, 2) + '\n');
      } else {
        if (!wantText) throw new Error('--out *.txt requires --format text or both');
        writeOutputFile(resolved, texts[0] + '\n');
      }
    } else {
      fs.mkdirSync(resolved, { recursive: true });
      for (let i = 0; i < dumps.length; i++) {
        const tag = String(dumps[i].frame).padStart(4, '0');
        if (wantJson) {
          writeOutputFile(path.join(resolved, `frame-${tag}.json`), JSON.stringify(dumps[i], null, 2) + '\n');
        }
        if (wantText) {
          writeOutputFile(path.join(resolved, `frame-${tag}.txt`), texts[i] + '\n');
        }
      }
    }
  }
  if (!opts.quiet) {
    for (const text of texts) {
      console.log(text);
    }
  }
  if (opts.saveState) {
    const target = path.resolve(process.cwd(), opts.saveState);
    writeOutputFile(target, JSON.stringify(nes.getState()) + '\n');
  }
}

const isDirectRun = (() => {
  try {
    const arg = process.argv[1] ? path.resolve(process.argv[1]) : '';
    return arg === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(`state-dump: ${error.message}`);
    process.exit(1);
  }
}

export default {
  STATE_DUMP_SCHEMA,
  STATE_DUMP_GENERATOR,
  DEFAULT_RAM_RANGES,
  dumpState,
  formatDumpText,
  captureFrameDumps,
  attachChrLatchTracker,
  nesFromState,
  loadStateFile,
  decodeOam,
  decodeNametables,
  parseRamRanges,
  keyRamFields,
  parseInputScript,
  parseInputScriptText,
  normalizeInputEntries,
  getChrMapperState,
  sha256Hex,
};
