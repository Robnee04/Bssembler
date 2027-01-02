#!/usr/bin/env node
/* Deterministic Punch-Out!! gameplay trace/catalog capture (Stage 2 -> Stage 5).
 *
 * Library + CLI. Replays the real reference-NES controller timeline from
 * tools/punchout/refnes/scenario.mjs (no RAM patches), captures compact
 * per-frame PPU/OAM/CHR/palette/nametable/CPU-RAM state plus sprite pattern
 * cell usage, and produces:
 *
 *   capture.json  raw per-frame state + sprite pattern-cell dictionary
 *   trace.json    compact deterministic per-frame trace with change flags
 *   catalog.json  analysis metrics (phases, events, cadence, OAM, atlas,
 *                 palettes, scroll/splits, CHR, HUD, RAM fields)
 *   report.md     human-readable report
 *   frames/frame-<NNNN>.png   selected key-frame renders
 *   states/frame-<NNNN>.json  selected key-frame state dumps
 *
 * All generated outputs are written under
 * punchout-assets/analysis/gameplay/ (git-ignored); --out is containment
 * checked to stay under that directory.
 *
 * Node-only, dependency-free (built-ins only). Deterministic.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom, DEFAULT_ROM_PATH } from './rom.mjs';
import { NES, SCREEN_WIDTH, SCREEN_HEIGHT, buttonsToMask, maskToButtons } from './refnes/nes.mjs';
import {
  getScenario,
  parseInputSpec,
  parseInputScript,
  applyInputsUpToFrame,
  timelineToSummary,
  GOLDENS,
} from './refnes/scenario.mjs';
import {
  dumpState,
  attachChrLatchTracker,
  decodeOam,
} from './state-dump.mjs';
import {
  decodeBank9SceneRecords,
  decodeBankRecordTable,
  readBankByte,
  decodeTileText,
} from './dynamic-tables.mjs';
import { NES_PALETTE_RGB } from './palette.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

export const GAMEPLAY_CAPTURE_SCHEMA = 'punchout-gameplay-capture/1';
export const GAMEPLAY_TRACE_SCHEMA = 'punchout-gameplay-trace/1';
export const GAMEPLAY_CATALOG_SCHEMA = 'punchout-gameplay-catalog/1';
export const GAMEPLAY_GENERATOR = 'tools/punchout/gameplay-capture.mjs';
export const DEFAULT_SCENARIO = 'glass_joe';
export const DEFAULT_START = 2034;
export const DEFAULT_END = 3200;
export const DEFAULT_STEP = 1;
export const DEFAULT_OUT_ROOT = path.join(REPO_ROOT, 'punchout-assets', 'analysis', 'gameplay');

const FRAME_KEYS = Object.freeze([
  'frame',
  'rgbSha256',
  'nonBlankPixels',
  'ppuCtrl',
  'ppuMask',
  'ppuStatus',
  'mirroring',
  'ppuT',
  'ppuV',
  'fineX',
  'scrollX',
  'scrollY',
  'coarseX',
  'coarseY',
  'nametableX',
  'nametableY',
  'baseNametable',
  'spriteHeight',
  'spritePatternTable',
  'bgPatternTable',
  'vramIncrement',
  'paletteSha256',
  'paletteHex',
  'paletteUniqueColors',
  'paletteShadowSha256',
  'paletteShadowMatches',
  'paletteBlack',
  'oamSha256',
  'oamShadowSha256',
  'oamActiveCount',
  'oamShadowMatches',
  'oamAttr',
  'chr',
  'vramSha256',
  'vramWriteCount',
  'paletteWriteCount',
  'nametableWriteCount',
  'ppuWrites',
  'midFrameWriteCount',
  'midFrameControlWriteCount',
  'splitScanline',
  'midFrameOps',
  'sprite0Hit',
  'sprite0HitScanline',
  'sprite0HitDot',
  'keyRam',
  'controllerMask',
  'hudRow3',
  'hudRow4',
  'spriteTileIds',
  'spriteCellIds',
  'preparedSpriteCount',
]);

/* Verified/observed key CPU RAM fields. Semantics beyond the cited notes are
 * HYPOTHESIS and are labelled conservatively. */
export const KEY_RAM_FIELDS = Object.freeze([
  Object.freeze({ addr: 0x00, name: 'inputStatus00', label: 'Input/status flow byte (fight=$01; post-KO=$FD at 5057); $A57A/$A590/$B530', confidence: 'VERIFIED/observed' }),
  Object.freeze({ addr: 0x01, name: 'sceneMode01', label: 'Scene/mode byte (loaded from $A185,X / $A0D1 index); 0 for Glass Joe scene', confidence: 'VERIFIED pointer chain' }),
  Object.freeze({ addr: 0x02, name: 'dynamicPrgBank02', label: 'Dynamic PRG data bank ($AA48 selector; 0 for Glass Joe / bank0 records)', confidence: 'VERIFIED static+dynamic' }),
  Object.freeze({ addr: 0x03, name: 'dynamicIndex03', label: 'Dynamic bank record byte offset (0 = record0 at $8000; $03=$10 would select record1)', confidence: 'VERIFIED static+dynamic' }),
  Object.freeze({ addr: 0x04, name: 'gameFlag04', label: 'Pipeline/mode control ($FF gameplay mode)', confidence: 'VERIFIED' }),
  Object.freeze({ addr: 0x1c, name: 'updateLock1C', label: 'Game-update lock (1 skips bank-7 gameplay calls)', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x1d, name: 'nmiMode1D', label: 'NMI mode selector ($00 gameplay mode-0)', confidence: 'VERIFIED' }),
  Object.freeze({ addr: 0x1e, name: 'frameCounter1E', label: 'Global frame counter (INC in modes 0/negative/1)', confidence: 'VERIFIED' }),
  Object.freeze({ addr: 0x1f, name: 'waitCounter1F', label: 'Frame wait countdown', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x22, name: 'splitLock22', label: 'Sprite-0 split lock (nonzero skips $A09A)', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x50, name: 'macState50', label: 'Little Mac action/state byte (observed 1 idle, 9 punch, 16 hit/stun, $90 contact)', confidence: 'VERIFIED/observed' }),
  Object.freeze({ addr: 0x51, name: 'macFlag51', label: 'Little Mac state flag/companion byte (observed 0 idle, $81 $81/$83/$80 transitions)', confidence: 'HYPOTHESIS semantics; observed' }),
  Object.freeze({ addr: 0x90, name: 'joeState90', label: 'Glass Joe action/state byte (observed 1 idle, $15/$16 attack, $41 late bout)', confidence: 'VERIFIED/observed' }),
  Object.freeze({ addr: 0x91, name: 'joeFlag91', label: 'Glass Joe state flag/companion byte', confidence: 'observed; semantics HYPOTHESIS' }),
  Object.freeze({ addr: 0x92, name: 'scriptByte92', label: 'Per-frame script/animation byte (changes almost every frame); semantics UNKNOWN/HYPOTHESIS', confidence: 'observed' }),
  Object.freeze({ addr: 0x93, name: 'actionTimer93', label: 'Action/timer byte (changes around hits/attacks; semantics HYPOTHESIS)', confidence: 'observed' }),
  Object.freeze({ addr: 0x9a, name: 'byte9A', label: 'Scenario-reported gameplay byte $9A', confidence: 'observed; semantics UNKNOWN' }),
  Object.freeze({ addr: 0x0300, name: 'roundClockEnable300', label: 'Round clock/timer enable (0->1 at frame 2034)', confidence: 'VERIFIED scenario notes' }),
  Object.freeze({ addr: 0x0301, name: 'flag301', label: 'HUD/gameplay byte $0301', confidence: 'observed' }),
  Object.freeze({ addr: 0x0304, name: 'hud304', label: 'HUD/timer helper byte $0304', confidence: 'observed' }),
  Object.freeze({ addr: 0x0305, name: 'hud305', label: 'HUD/gameplay byte $0305', confidence: 'observed' }),
  Object.freeze({ addr: 0x0306, name: 'timerLow306', label: 'Timer low byte ($0306/$0307 timer words from section 5.3)', confidence: 'documented; exact unit HYPOTHESIS' }),
  Object.freeze({ addr: 0x0307, name: 'timerHigh307', label: 'Timer high byte ($0306/$0307 timer words)', confidence: 'documented; exact unit HYPOTHESIS' }),
  Object.freeze({ addr: 0x030a, name: 'hudUpdateFlag30A', label: 'HUD timer digit update flag (bit 7 observed set at updates, first at 2055)', confidence: 'VERIFIED scenario notes' }),
  Object.freeze({ addr: 0x030b, name: 'hudDigit30B', label: 'HUD timer/digit state byte $030B', confidence: 'observed' }),
  Object.freeze({ addr: 0x030c, name: 'hudDigit30C', label: 'HUD timer/digit state byte $030C', confidence: 'observed' }),
  Object.freeze({ addr: 0x030d, name: 'hudDigit30D', label: 'HUD timer/digit state byte $030D', confidence: 'observed' }),
  Object.freeze({ addr: 0x030e, name: 'hudDigit30E', label: 'HUD timer/digit state byte $030E', confidence: 'observed' }),
  Object.freeze({ addr: 0x0311, name: 'byte311', label: 'Gameplay/HUD byte $0311', confidence: 'observed' }),
  Object.freeze({ addr: 0x03c1, name: 'fightByte3C1', label: 'Late-bout fight-state byte (0->2 by frame 5000; candidate HP/KO counter, HYPOTHESIS)', confidence: 'observed; semantics UNKNOWN' }),
  Object.freeze({ addr: 0x03c3, name: 'fightByte3C3', label: 'Late-bout fight-state byte (0->7 by frame 5000; candidate HP/KO counter, HYPOTHESIS)', confidence: 'observed; semantics UNKNOWN' }),
  Object.freeze({ addr: 0x03c4, name: 'fightByte3C4', label: 'Late-bout fight-state byte (0->$11 by frame 5000; candidate HP/KO counter, HYPOTHESIS)', confidence: 'observed; semantics UNKNOWN' }),
  Object.freeze({ addr: 0x03e7, name: 'scoreAddFlag3E7', label: 'Score-add request flag', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x03e8, name: 'scoreDigit3E8', label: 'BCD score digit $03E8-$03ED (counter stays 0 in this no-hit-player run)', confidence: 'VERIFIED static (digits); zero here' }),
  Object.freeze({ addr: 0x03e9, name: 'scoreDigit3E9', label: 'BCD score digit', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x03ea, name: 'scoreDigit3EA', label: 'BCD score digit', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x03eb, name: 'scoreDigit3EB', label: 'BCD score digit', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x03ec, name: 'scoreDigit3EC', label: 'BCD score digit', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x03ed, name: 'scoreDigit3ED', label: 'BCD score digit', confidence: 'VERIFIED static' }),
  Object.freeze({ addr: 0x04c8, name: 'paletteFade04C8', label: 'Palette fade timer ($A774; $10 steps every 8 frames)', confidence: 'VERIFIED' }),
]);

const KEY_RAM_BY_ADDR = new Map(KEY_RAM_FIELDS.map((f) => [f.addr, f]));

function ramKey(addr) {
  return addr.toString(16).toUpperCase().padStart(addr <= 0xff ? 2 : 4, '0');
}

function readKeyRam(ram) {
  const out = {};
  for (const f of KEY_RAM_FIELDS) out[ramKey(f.addr)] = ram[f.addr & 0x07ff];
  return out;
}

function ramKeyVal(rec, addr) {
  return rec.keyRam[ramKey(addr)];
}

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function hexByte(v) {
  return (v & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

function hexBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += hexByte(bytes[i]);
  return s;
}

function parseNonNegativeInt(text, name) {
  if (!/^\d+$/.test(String(text))) {
    throw new Error(`${name} must be a non-negative integer, got "${text}"`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} out of range: "${text}"`);
  return n;
}

/** Parse a comma/space list of frame numbers and a-b ranges (dedup/sorted). */
export function parseFrameList(text, name = 'frames') {
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${name} requires a frame list`);
  const out = new Set();
  for (const token of text.split(/[,\s]+/).filter(Boolean)) {
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const a = parseNonNegativeInt(range[1], `${name} start`);
      const b = parseNonNegativeInt(range[2], `${name} end`);
      if (b < a) throw new Error(`${name} range "${token}" is reversed`);
      for (let f = a; f <= b; f++) out.add(f);
    } else {
      out.add(parseNonNegativeInt(token, name));
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

function romIdentity(rom) {
  return {
    file: rom.path ? path.basename(rom.path) : path.basename(DEFAULT_ROM_PATH),
    format: rom.header ? rom.header.format : null,
    mapper: rom.header ? rom.header.mapper : null,
    headerMirroring: rom.header ? rom.header.mirroring : null,
    prgSize: rom.prg.length,
    chrSize: rom.chr.length,
    prgBanks: rom.prg.length / 8192,
    chrBanks: rom.chr.length / 4096,
    sha256: rom.sha256 || null,
    prgSha256: rom.prgSha256 || null,
    chrSha256: rom.chrSha256 || null,
    vectors: rom.info ? rom.info.vectors : null,
  };
}

function decodeLoopy(v) {
  return {
    coarseX: v & 0x1f,
    coarseY: (v >> 5) & 0x1f,
    nametableX: (v >> 10) & 1,
    nametableY: (v >> 11) & 1,
    fineY: (v >> 12) & 7,
  };
}

function decodePpuCtrlFlags(v) {
  return {
    nmiEnable: (v & 0x80) !== 0,
    spriteSize: (v & 0x20) ? 16 : 8,
    bgPatternTable: (v & 0x10) ? 0x1000 : 0x0000,
    spritePatternTable: (v & 0x08) ? 0x1000 : 0x0000,
    vramIncrement: (v & 0x04) ? 32 : 1,
    baseNametable: v & 0x03,
  };
}

function decodePpuMaskFlags(v) {
  return {
    greyscale: (v & 0x01) !== 0,
    showBgLeft8: (v & 0x02) !== 0,
    showSpritesLeft8: (v & 0x04) !== 0,
    showBg: (v & 0x08) !== 0,
    showSprites: (v & 0x10) !== 0,
    emphasizeRgb: (v >> 5) & 7,
  };
}

function decodePpuStatusFlags(v) {
  return {
    vblank: (v & 0x80) !== 0,
    sprite0Hit: (v & 0x40) !== 0,
    spriteOverflow: (v & 0x20) !== 0,
  };
}

function visibleRowText(ppu, row) {
  const mirroring = ppu.mirroring === 'vertical' ? 'vertical' : 'horizontal';
  const t = ppu.t;
  const coarseX = t & 0x1f;
  const baseNtX = (t >> 10) & 1;
  const ntY = (t >> 11) & 1;
  const tiles = [];
  for (let i = 0; i < 32; i++) {
    const total = coarseX + i;
    const col = total & 31;
    const screen = (baseNtX ^ ((total >> 5) & 1)) | (ntY << 1);
    const off = mirroring === 'vertical' ? ((screen & 1) << 10) : (((screen >> 1) & 1) << 10);
    tiles.push(ppu.vram[off + row * 32 + col]);
  }
  return decodeTileText(tiles, { trim: true });
}

function paletteEffective(ppu) {
  const arr = new Uint8Array(32);
  for (let i = 0; i < 32; i++) arr[i] = ppu.paletteRead(0x3f00 + i) & 0x3f;
  return arr;
}

/* ------------------------------------------------------------------------- */
/* Per-frame instrumentation (instance-level wrappers, no runtime edits)      */
/* ------------------------------------------------------------------------- */

function createPpuWriteTracker(ppu) {
  const origWrite = ppu.cpuWrite.bind(ppu);
  const origRead = ppu.cpuRead.bind(ppu);
  const st = {};
  function reset() {
    st.writes = { ctrl: 0, mask: 0, scroll: 0, addr: 0, data: 0, oamData: 0 };
    st.vramWriteCount = 0;
    st.paletteWriteCount = 0;
    st.nametableWriteCount = 0;
    st.midFrameWriteCount = 0;
    st.midFrameControlWriteCount = 0;
    st.splitScanline = null;
    st.midFrameOps = [];
    st.statusReads = 0;
    st.sprite0Hit = false;
    st.sprite0HitScanline = null;
    st.sprite0HitDot = null;
  }
  ppu.cpuWrite = function cpuWriteTracked(reg, value) {
    reg &= 7;
    value &= 0xff;
    const sl = this.scanline;
    const dot = this.dot;
    if (reg === 0) st.writes.ctrl++;
    else if (reg === 1) st.writes.mask++;
    else if (reg === 4) st.writes.oamData++;
    else if (reg === 5) st.writes.scroll++;
    else if (reg === 6) st.writes.addr++;
    else if (reg === 7) {
      st.writes.data++;
      const addr = this.v & 0x3fff;
      if (addr >= 0x3f00) st.paletteWriteCount++;
      else {
        st.vramWriteCount++;
        if (addr >= 0x2000 && addr < 0x3f00) st.nametableWriteCount++;
      }
    }
    if (sl < 240 && (reg === 0 || reg === 1 || reg === 5 || reg === 6 || reg === 7)) {
      st.midFrameWriteCount++;
      if (reg === 0 || reg === 1 || reg === 5) {
        st.midFrameControlWriteCount++;
        if (st.splitScanline === null) st.splitScanline = sl;
      }
      if (st.midFrameOps.length < 24) {
        st.midFrameOps.push(`${sl}:${dot}:200${reg}=${hexByte(value)}`);
      }
    }
    return origWrite(reg, value);
  };
  ppu.cpuRead = function cpuReadTracked(reg) {
    reg &= 7;
    if (reg === 2) {
      st.statusReads++;
      if ((this.status & 0x40) !== 0 && this.scanline < 240) {
        st.sprite0Hit = true;
        if (st.sprite0HitScanline === null) {
          st.sprite0HitScanline = this.scanline;
          st.sprite0HitDot = this.dot;
        }
      }
    }
    return origRead(reg);
  };
  reset();
  return {
    reset,
    snapshot() {
      return {
        writes: { ...st.writes },
        vramWriteCount: st.vramWriteCount,
        paletteWriteCount: st.paletteWriteCount,
        nametableWriteCount: st.nametableWriteCount,
        midFrameWriteCount: st.midFrameWriteCount,
        midFrameControlWriteCount: st.midFrameControlWriteCount,
        splitScanline: st.splitScanline,
        midFrameOps: st.midFrameOps.join(','),
        statusReads: st.statusReads,
        sprite0Hit: st.sprite0Hit,
        sprite0HitScanline: st.sprite0HitScanline,
        sprite0HitDot: st.sprite0HitDot,
      };
    },
    detach() {
      ppu.cpuWrite = origWrite;
      ppu.cpuRead = origRead;
    },
  };
}

function createMapperWriteTracker(mapper) {
  const orig = mapper.cpuWrite.bind(mapper);
  const st = { writeCounts: { B000: 0, C000: 0, D000: 0, E000: 0 }, prgBankWrites: 0, mirroringWrites: 0 };
  function reset() {
    st.writeCounts = { B000: 0, C000: 0, D000: 0, E000: 0 };
    st.prgBankWrites = 0;
    st.mirroringWrites = 0;
  }
  mapper.cpuWrite = function cpuWriteTracked(addr, value) {
    addr &= 0xffff;
    if (addr >= 0xa000) {
      switch (addr & 0xf000) {
        case 0xa000: st.prgBankWrites++; break;
        case 0xb000: st.writeCounts.B000++; break;
        case 0xc000: st.writeCounts.C000++; break;
        case 0xd000: st.writeCounts.D000++; break;
        case 0xe000: st.writeCounts.E000++; break;
        case 0xf000: st.mirroringWrites++; break;
        default: break;
      }
    }
    return orig(addr, value);
  };
  reset();
  return {
    reset,
    snapshot() {
      return {
        writeCounts: { ...st.writeCounts },
        prgBankWrites: st.prgBankWrites,
        mirroringWrites: st.mirroringWrites,
      };
    },
    detach() {
      mapper.cpuWrite = orig;
    },
  };
}

/* Sprite pattern collector: hooks the PPU's per-scanline sprite preparation
 * and records the rendered 2-bit color rows per OAM sprite. Rows are
 * unflipped back to canonical CHR orientation using the OAM flip bits, then
 * converted to the 16-byte NES planar 2bpp cell layout (8 low rows + 8 high
 * rows). In 8x16 sprite mode each sprite yields top and bottom 8x8 cells. */
function planarFromGrid(grid, offset) {
  const planar = new Uint8Array(16);
  for (let r = 0; r < 8; r++) {
    let lo = 0;
    let hi = 0;
    for (let c = 0; c < 8; c++) {
      const color = grid[offset + r * 8 + c] & 3;
      const bit = 7 - c;
      if (color & 1) lo |= 1 << bit;
      if (color & 2) hi |= 1 << bit;
    }
    planar[r] = lo;
    planar[8 + r] = hi;
  }
  return planar;
}

function createSpritePatternCollector(ppu) {
  const orig = ppu._prepareSpritesForLine.bind(ppu);
  const grids = new Map();
  let active = false;
  ppu._prepareSpritesForLine = function prepareSpritesTracked(line) {
    const ret = orig(line);
    if (!active || line < 0 || line >= SCREEN_HEIGHT) return ret;
    const height = (this.ctrl & 0x20) ? 16 : 8;
    for (let i = 0; i < this._sprCount; i++) {
      const e = this._sprEntries[i];
      const oamBase = e.index * 4;
      const sy = this.oam[oamBase];
      const row = line - (sy + 1);
      if (row < 0 || row >= height) continue;
      const attr = this.oam[oamBase + 2];
      const flipV = (attr & 0x80) !== 0;
      const flipH = (attr & 0x40) !== 0;
      let grid = grids.get(e.index);
      if (!grid) {
        grid = new Uint8Array(128);
        grids.set(e.index, grid);
      }
      if (height === 8) {
        const r = flipV ? 7 - row : row;
        for (let col = 0; col < 8; col++) {
          const srcCol = flipH ? 7 - col : col;
          grid[r * 8 + srcCol] = e.colors[col];
        }
      } else {
        const r = flipV ? 15 - row : row;
        const half = r >= 8 ? 1 : 0;
        const r2 = r & 7;
        for (let col = 0; col < 8; col++) {
          const srcCol = flipH ? 7 - col : col;
          grid[half * 64 + r2 * 8 + srcCol] = e.colors[col];
        }
      }
    }
    return ret;
  };
  return {
    beginFrame() {
      grids.clear();
      active = true;
    },
    endFrame(spriteHeight) {
      active = false;
      const seen = new Set();
      const cells = [];
      for (const grid of grids.values()) {
        const count = spriteHeight === 16 ? 2 : 1;
        for (let c = 0; c < count; c++) {
          const planar = planarFromGrid(grid, c * 64);
          const hex = Buffer.from(planar).toString('hex');
          if (seen.has(hex)) continue;
          seen.add(hex);
          cells.push({ hex, planar });
        }
      }
      cells.sort((a, b) => (a.hex < b.hex ? -1 : a.hex > b.hex ? 1 : 0));
      return { cells, preparedSpriteCount: grids.size };
    },
    detach() {
      ppu._prepareSpritesForLine = orig;
    },
  };
}

/* Behind-BG sprite pixel probe: mirrors PPU2C02._renderPixel exactly and
 * counts BG/sprite layer outcomes for a probed key frame. Only attached for
 * requested key frames; the rendered RGB hash is checked against the normal
 * frame hash by the capture loop (and locked milestone hashes). */
function makeBehindBgStats() {
  return {
    pixels: 0,
    renderingDisabledPixels: 0,
    bgOpaquePixels: 0,
    bgLeft8ClippedPixels: 0,
    spriteOpaquePixels: 0,
    spritePriorityPixels: 0,
    spriteBehindBgPixels: 0,
    spritePriorityVisiblePixels: 0,
    spriteFrontVisiblePixels: 0,
    spriteVisiblePixels: 0,
    spriteLeft8EnabledPixels: 0,
    bgTransparentPixels: 0,
  };
}

/* Persistent behind-BG sprite pixel probe. PPU frame boundaries occur at
 * instruction granularity: the last instruction of stepFrame(F) can already
 * render the first few pixels of visible frame F+1. Pixels are therefore
 * accumulated by the PPU's internal render frame number (ppu.frame during
 * pixel rendering); captured frame F was rendered under render frame F-1.
 * The probe only duplicates _renderPixel work when that render frame is a
 * requested key frame; other pixels call the original method directly. */
function createBehindBgProbe(ppu, targetRenderFrames, maxFrame) {
  const orig = ppu._renderPixel;
  const flags = new Uint8Array(Math.max(maxFrame + 2, 16));
  for (const f of targetRenderFrames) if (f >= 0 && f < flags.length) flags[f] = 1;
  const statsByFrame = new Map();
  function statsFor(frame) {
    let st = statsByFrame.get(frame);
    if (!st) {
      st = makeBehindBgStats();
      statsByFrame.set(frame, st);
    }
    return st;
  }
  ppu._renderPixel = function renderPixelProbe(x) {
    const renderFrame = this.frame;
    if (renderFrame >= flags.length || flags[renderFrame] === 0) return orig.call(this, x);
    const stats = statsFor(renderFrame);
    const line = this.scanline;
    const pixelOffset = line * SCREEN_WIDTH + x;
    const mask = this.mask;
    let colorIndex;
    stats.pixels++;
    if (!(mask & 0x18)) {
      colorIndex = this.palette[0] & 0x3f;
      if (mask & 0x01) colorIndex &= 0x30;
      this._bgCache.s = -1;
      stats.renderingDisabledPixels++;
    } else {
      const v = this.v;
      const ctrl = this.ctrl;
      const s = (this.fineX + x) >> 3;
      const cache = this._bgCache;
      if (s !== cache.s || v !== cache.v || ctrl !== cache.ctrl) this._fetchBgTile(s);
      const px = (this.fineX + x) & 7;
      const bgColorRaw = this._bgColors[px];
      const bgPal = cache.palette;
      const showBg = (mask & 0x08) !== 0 && (x >= 8 || (mask & 0x02) !== 0);
      if (!showBg && x < 8 && (mask & 0x08) !== 0 && bgColorRaw !== 0) stats.bgLeft8ClippedPixels++;
      const bgColor = showBg ? bgColorRaw : 0;
      if (!this._sprValid || this._sprLine !== line) this._prepareSpritesForLine(line);
      let sprColor = 0;
      let sprPal = 0;
      let sprPriority = false;
      let sprite0Opaque = false;
      if ((mask & 0x10) !== 0 && (x >= 8 || (mask & 0x04) !== 0)) {
        if (x < 8) stats.spriteLeft8EnabledPixels++;
        const entries = this._sprEntries;
        const count = this._sprCount;
        for (let i = 0; i < count; i++) {
          const e = entries[i];
          const dx = x - e.x;
          if (dx >= 0 && dx < 8) {
            const c = e.colors[dx];
            if (c !== 0) {
              sprColor = c;
              sprPal = e.palette;
              sprPriority = e.priority;
              sprite0Opaque = e.index === 0;
              break;
            }
          }
        }
      }
      if (sprite0Opaque && bgColor !== 0) this.status |= 0x40;
      if (bgColor !== 0) stats.bgOpaquePixels++;
      else stats.bgTransparentPixels++;
      if (sprColor !== 0) {
        stats.spriteOpaquePixels++;
        if (sprPriority) {
          stats.spritePriorityPixels++;
          if (bgColor !== 0) stats.spriteBehindBgPixels++;
          else stats.spritePriorityVisiblePixels++;
        } else {
          stats.spriteFrontVisiblePixels++;
        }
      }
      if (sprColor !== 0 && !(sprPriority && bgColor !== 0)) {
        stats.spriteVisiblePixels++;
        colorIndex = this.palette[0x10 + sprPal * 4 + sprColor] & 0x3f;
      } else if (bgColor !== 0) {
        colorIndex = this.palette[bgPal * 4 + bgColor] & 0x3f;
      } else {
        colorIndex = this.palette[0] & 0x3f;
      }
      if (mask & 0x01) colorIndex &= 0x30;
    }
    this.indexedFrame[pixelOffset] = colorIndex;
    const rgbOff = pixelOffset * 3;
    const palOff = colorIndex * 3;
    this.rgbFrame[rgbOff] = NES_PALETTE_RGB_FLAT_FOR_PROBE[palOff];
    this.rgbFrame[rgbOff + 1] = NES_PALETTE_RGB_FLAT_FOR_PROBE[palOff + 1];
    this.rgbFrame[rgbOff + 2] = NES_PALETTE_RGB_FLAT_FOR_PROBE[palOff + 2];
  };
  return {
    statsForRenderFrame(renderFrame) {
      const st = statsByFrame.get(renderFrame);
      return st ? { ...st } : null;
    },
    detach() {
      ppu._renderPixel = orig;
    },
  };
}

const NES_PALETTE_RGB_FLAT_FOR_PROBE = new Uint8Array(64 * 3);
for (let i = 0; i < 64; i++) {
  const rgb = NES_PALETTE_RGB[i];
  NES_PALETTE_RGB_FLAT_FOR_PROBE[i * 3] = rgb[0];
  NES_PALETTE_RGB_FLAT_FOR_PROBE[i * 3 + 1] = rgb[1];
  NES_PALETTE_RGB_FLAT_FOR_PROBE[i * 3 + 2] = rgb[2];
}

/* ------------------------------------------------------------------------- */
/* Static ROM correspondence checks (bank9 Glass Joe scene record / bank0)    */
/* ------------------------------------------------------------------------- */

function computeStaticCorrespondence(rom, keyFrameRam) {
  const out = {
    sceneRecord: {
      ramAddress: '$06E0-$06EF',
      keyFrame: null,
      ramHex: null,
      bank9RecordIndex: 0,
      bank9Pointer: null,
      bank9Hex: null,
      matchesBank9Record0: false,
      fields: null,
      oamInitPointer: null,
    },
    paramBlock: {
      ramAddress: '$05A0-$05FF',
      keyFrame: null,
      ramSha256: null,
      bank: 0,
      bankAddress: 0x9316,
      bankSha256: null,
      matchesBank0ParamBlock: false,
    },
    dynamicBank: {
      keyFrame: null,
      ram02: null,
      ram03: null,
      bank0Record0Words: null,
      c890BaseTablePointer: null,
    },
    notes: [
      'Scene record $06E0-$06EF is loaded by $BCBE from bank9 descriptor table $827B.',
      'Bank 0-5 record tables are selected by RAM $02 (bank) and $03 (record byte offset $00/$10/$20/$30/$40); $C890 does LDY $03; LDA $8000,Y / LDA $8001,Y to load the selected record word0 base table pointer.',
      'Exact bytecode semantics of $C890/$D3FE script streams remain HYPOTHESIS until decoded against dynamic OAM runs.',
    ],
  };
  let bank9 = null;
  try {
    bank9 = decodeBank9SceneRecords(rom);
    const rec0 = bank9.records[0];
    out.sceneRecord.bank9RecordIndex = 0;
    out.sceneRecord.bank9Pointer = `$${rec0.pointer.toString(16).toUpperCase()}`;
    out.sceneRecord.bank9Hex = rec0.hex.toUpperCase();
    out.sceneRecord.fields = rec0.fields;
    out.sceneRecord.oamInitPointer = `$${rec0.oamInitPointer.toString(16).toUpperCase()}`;
  } catch (error) {
    out.sceneRecord.error = error.message;
  }
  let bank0Table = null;
  try {
    bank0Table = decodeBankRecordTable(rom, 0, 1);
    const rec0 = bank0Table.records[0];
    out.dynamicBank.bank0Record0Words = rec0.words;
    out.dynamicBank.c890BaseTablePointer = `$${rec0.words[0].toString(16).toUpperCase()}`; // selected record0 word0
  } catch (error) {
    out.dynamicBank.error = error.message;
  }
  if (keyFrameRam && keyFrameRam.frame !== null && keyFrameRam.frame !== undefined) {
    const sc = keyFrameRam;
    out.sceneRecord.keyFrame = sc.frame;
    out.sceneRecord.ramHex = sc.ramHex;
    out.sceneRecord.matchesBank9Record0 = !!sc.matchesBank9Record0;
    out.paramBlock.keyFrame = sc.frame;
    out.paramBlock.ramSha256 = sc.paramBlockRamSha256;
    out.paramBlock.bankSha256 = sc.paramBlockBankSha256;
    out.paramBlock.matchesBank0ParamBlock = !!sc.paramBlockMatches;
    out.dynamicBank.keyFrame = sc.frame;
    out.dynamicBank.ram02 = sc.ram02;
    out.dynamicBank.ram03 = sc.ram03;
  } else if (keyFrameRam) {
    out.sceneRecord.keyFrame = keyFrameRam.frame ?? null;
    out.sceneRecord.ramHex = keyFrameRam.ramHex ?? null;
    out.sceneRecord.matchesBank9Record0 = !!keyFrameRam.matchesBank9Record0;
  }
  return out;
}

function readStaticKeyFrameInfo(nes, rom, frame) {
  const ram = nes.ram;
  const sceneBytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) sceneBytes[i] = ram[0x6e0 + i];
  const paramBytes = new Uint8Array(0x60);
  for (let i = 0; i < 0x60; i++) paramBytes[i] = ram[0x5a0 + i];
  const bank9 = decodeBank9SceneRecords(rom);
  const rec0 = bank9.records[0];
  // Bank0 record0 param block pointer is word 7 at bank0 $8000+0x0e.
  let bankParamBytes = null;
  try {
    const lo = readBankByte(rom, 0, 0x800e);
    const hi = readBankByte(rom, 0, 0x800f);
    const ptr = lo | (hi << 8);
    bankParamBytes = new Uint8Array(0x60);
    for (let i = 0; i < 0x60; i++) bankParamBytes[i] = readBankByte(rom, 0, ptr + i);
  } catch (error) {
    bankParamBytes = null;
  }
  const paramRamSha = sha256Hex(paramBytes);
  const paramBankSha = bankParamBytes ? sha256Hex(bankParamBytes) : null;
  return {
    frame,
    ramHex: hexBytes(sceneBytes),
    matchesBank9Record0: hexBytes(sceneBytes) === rec0.hex.toUpperCase(),
    paramBlockRamSha256: paramRamSha,
    paramBlockBankSha256: paramBankSha,
    paramBlockMatches: paramBankSha !== null && paramRamSha === paramBankSha,
    ram02: ram[0x02],
    ram03: ram[0x03],
  };
}

/* ------------------------------------------------------------------------- */
/* Capture                                                                   */
/* ------------------------------------------------------------------------- */

function snapshotFrameState(nes, frame) {
  const ppu = nes.ppu;
  const ram = nes.ram;
  const rgb = ppu.getFrameRgb();
  const rgbBuf = Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength);
  let nonBlankPixels = 0;
  for (let i = 0; i + 2 < rgb.length; i += 3) {
    if (rgb[i] | rgb[i + 1] | rgb[i + 2]) nonBlankPixels++;
  }
  const palette = paletteEffective(ppu);
  const paletteShadow = Buffer.from(ram.subarray(0x0480, 0x04a0));
  let paletteShadowMatches = true;
  for (let i = 0; i < 32; i++) {
    if ((paletteShadow[i] & 0x3f) !== palette[i]) {
      paletteShadowMatches = false;
      break;
    }
  }
  const paletteUnique = new Set(Array.from(palette));
  let paletteBlack = true;
  for (let i = 0; i < 32; i++) {
    if (palette[i] !== 0x0f) {
      paletteBlack = false;
      break;
    }
  }
  const oam = Buffer.from(ppu.oam);
  const shadowOam = Buffer.from(ram.subarray(0x0200, 0x0300));
  const oamSha = sha256Hex(oam);
  const shadowOamSha = sha256Hex(shadowOam);
  const sprites = decodeOam(oam);
  let active = 0;
  let flipH = 0;
  let flipV = 0;
  let priority = 0;
  const paletteCounts = [0, 0, 0, 0];
  const tileSet = new Set();
  for (const s of sprites) {
    if (!s.inRange) continue;
    active++;
    if (s.flipH) flipH++;
    if (s.flipV) flipV++;
    if (s.priority) priority++;
    paletteCounts[s.palette]++;
    tileSet.add(s.tile);
  }
  const spriteTileIds = Array.from(tileSet).sort((a, b) => a - b);
  const tDec = decodeLoopy(ppu.t);
  const ctrlFlags = decodePpuCtrlFlags(ppu.ctrl);
  const mapper = nes.mapper;
  const latch0 = mapper.latch0 === 0xfe ? 0xfe : 0xfd;
  const latch1 = mapper.latch1 === 0xfe ? 0xfe : 0xfd;
  const effLower = latch0 === 0xfd ? mapper.chrBank0FD : mapper.chrBank0FE;
  const effUpper = latch1 === 0xfd ? mapper.chrBank1FD : mapper.chrBank1FE;
  const vram = Buffer.from(ppu.vram);
  return {
    frame,
    rgbSha256: sha256Hex(rgbBuf),
    nonBlankPixels,
    ppuCtrl: ppu.ctrl,
    ppuMask: ppu.mask,
    ppuStatus: ppu.status,
    mirroring: ppu.mirroring === 'vertical' ? 'vertical' : 'horizontal',
    ppuT: ppu.t,
    ppuV: ppu.v,
    fineX: ppu.fineX,
    scrollX: tDec.coarseX * 8 + ppu.fineX,
    scrollY: tDec.coarseY * 8 + tDec.fineY,
    coarseX: tDec.coarseX,
    coarseY: tDec.coarseY,
    nametableX: tDec.nametableX,
    nametableY: tDec.nametableY,
    baseNametable: ppu.ctrl & 3,
    spriteHeight: ctrlFlags.spriteSize,
    spritePatternTable: ctrlFlags.spritePatternTable,
    bgPatternTable: ctrlFlags.bgPatternTable,
    vramIncrement: ctrlFlags.vramIncrement,
    paletteSha256: sha256Hex(palette),
    paletteHex: hexBytes(palette),
    paletteUniqueColors: paletteUnique.size,
    paletteShadowSha256: sha256Hex(paletteShadow),
    paletteShadowMatches,
    paletteBlack,
    oamSha256: oamSha,
    oamShadowSha256: shadowOamSha,
    oamActiveCount: active,
    oamShadowMatches: oamSha === shadowOamSha,
    oamAttr: {
      flipH,
      flipV,
      priority,
      palette: paletteCounts,
    },
    chr: {
      fd0: mapper.chrBank0FD,
      fe0: mapper.chrBank0FE,
      fd1: mapper.chrBank1FD,
      fe1: mapper.chrBank1FE,
      latch0,
      latch1,
      effectiveLower: effLower,
      effectiveUpper: effUpper,
      bankSwitchCount: 0,
      writeCounts: [0, 0, 0, 0],
      prgBank: mapper.prgBank & 0x0f,
      mirroring: mapper.mirroring,
    },
    vramSha256: sha256Hex(vram),
    vramWriteCount: 0,
    paletteWriteCount: 0,
    nametableWriteCount: 0,
    ppuWrites: { ctrl: 0, mask: 0, scroll: 0, addr: 0, data: 0, oamData: 0 },
    midFrameWriteCount: 0,
    midFrameControlWriteCount: 0,
    splitScanline: null,
    midFrameOps: '',
    sprite0Hit: false,
    sprite0HitScanline: null,
    sprite0HitDot: null,
    keyRam: readKeyRam(ram),
    controllerMask: nes.getButtonMask(0) & 0xff,
    hudRow3: visibleRowText(ppu, 3),
    hudRow4: visibleRowText(ppu, 4),
    spriteTileIds,
    spriteCellIds: [],
    preparedSpriteCount: 0,
  };
}

/**
 * Replay the scenario (or custom input script) with the real controller API
 * and capture raw per-frame state + sprite pattern cells.
 */
export function captureGameplay(options = {}) {
  const scenarioName = options.scenario || DEFAULT_SCENARIO;
  const scenario = getScenario(scenarioName);
  const rom = options.rom || loadRom(options.romPath || DEFAULT_ROM_PATH);
  let entries;
  let inputsSource;
  if (options.inputFile) {
    const parsed = parseInputScript(options.inputFile);
    entries = parsed.entries;
    inputsSource = `file:${path.basename(parsed.filePath)}`;
  } else if (Array.isArray(options.inputs)) {
    entries = parseInputSpec(options.inputs, 'options.inputs');
    inputsSource = 'options';
  } else {
    entries = parseInputSpec(scenario.inputs, `${scenario.name} inputs`);
    inputsSource = 'scenario';
  }
  const start = options.start === undefined ? (scenario.name === DEFAULT_SCENARIO ? DEFAULT_START : 0) : options.start;
  const end = options.end === undefined ? (scenario.name === DEFAULT_SCENARIO ? DEFAULT_END : scenario.frames) : options.end;
  const step = options.step === undefined ? DEFAULT_STEP : options.step;
  if (!Number.isInteger(start) || start < 0) throw new Error(`start must be a non-negative integer, got ${start}`);
  if (!Number.isInteger(end) || end < start) throw new Error(`end must be an integer >= start (${start}), got ${end}`);
  if (!Number.isInteger(step) || step < 1) throw new Error(`step must be an integer >= 1, got ${step}`);

  const explicitKeyFrames = new Set(
    (options.keyFrames || []).slice().sort((a, b) => a - b),
  );
  for (const f of explicitKeyFrames) {
    if (!Number.isInteger(f) || f < start || f > end) {
      throw new Error(`key frame ${f} outside capture window ${start}..${end}`);
    }
  }
  const scenarioMilestones = scenario.milestones.filter((m) => m.frame >= start && m.frame <= end);
  const scenarioMilestoneByFrame = new Map();
  for (const m of scenario.milestones) {
    const arr = scenarioMilestoneByFrame.get(m.frame) || [];
    arr.push(m.label);
    scenarioMilestoneByFrame.set(m.frame, arr);
  }
  const latticeKeyFrames = new Set();
  for (const m of scenarioMilestones) latticeKeyFrames.add(m.frame);
  for (const f of explicitKeyFrames) latticeKeyFrames.add(f);
  const captureFrames = new Set();
  for (let f = start; f <= end; f++) {
    if ((f - start) % step === 0) captureFrames.add(f);
  }
  for (const f of latticeKeyFrames) captureFrames.add(f);
  const captureFrameList = Array.from(captureFrames).sort((a, b) => a - b);
  const captureFrameSet = captureFrames;
  const lastCaptureFrame = captureFrameList[captureFrameList.length - 1];

  const pngFramesOption = options.pngFrames === undefined || options.pngFrames === null ? null : new Set(options.pngFrames);
  if (pngFramesOption) {
    for (const f of pngFramesOption) {
      if (!Number.isInteger(f) || f < start || f > end) {
        throw new Error(`PNG frame ${f} outside capture window ${start}..${end}`);
      }
    }
  }
  const autoKeyFrames = new Map(); // frame -> reasons[]
  const pngRequested = new Set(pngFramesOption ? Array.from(pngFramesOption) : []);

  const nes = new NES(rom, { traceApu: false });
  const ppuTracker = createPpuWriteTracker(nes.ppu);
  const mapperTracker = createMapperWriteTracker(nes.mapper);
  const spriteCollector = createSpritePatternCollector(nes.ppu);
  const probeRenderFrames = new Set();
  const probeSteps = new Set();
  for (const f of latticeKeyFrames) {
    if (f >= 1) {
      probeRenderFrames.add(f - 1);
      probeSteps.add(f - 1);
      probeSteps.add(f);
    }
  }
  let behindBgProbe = null;

  const cellMap = new Map(); // planar hex -> { id, hash, planarHex }
  const cellEntries = [];
  function registerCell(hex, planar) {
    let entry = cellMap.get(hex);
    if (!entry) {
      entry = { id: cellEntries.length, hash: sha256Hex(planar), planarHex: hex };
      cellMap.set(hex, entry);
      cellEntries.push(entry);
    }
    return entry.id;
  }

  const rawFrames = [];
  const keyFrameDetails = new Map();
  const stateSnapshots = new Map();
  const pngBuffers = new Map();
  const milestoneByFrame = new Map();
  for (const m of scenarioMilestones) {
    const arr = milestoneByFrame.get(m.frame) || [];
    arr.push(m);
    milestoneByFrame.set(m.frame, arr);
  }

  let cursor = 0;
  let prevRaw = null;
  let prevHash = null;
  let prevHashRun = 0;
  let staticKeyInfo = null;

  const mkAutoKey = (frame, reasons) => {
    if (!reasons.length) return;
    const existing = autoKeyFrames.get(frame) || [];
    for (const r of reasons) if (!existing.includes(r)) existing.push(r);
    autoKeyFrames.set(frame, existing);
  };

  // Frame 0 initial reset state is captured when the window starts at 0.
  if (start === 0) {
    cursor = applyInputsUpToFrame(nes, entries, cursor, 0);
    ppuTracker.reset();
    mapperTracker.reset();
    const rec0 = buildRawRecord(nes, 0, ppuTracker, mapperTracker, spriteCollector, registerCell, null, null);
    rawFrames.push(rec0);
    prevRaw = rec0;
    prevHash = rec0.rgbSha256;
    prevHashRun = 1;
  }

  for (let frame = 1; frame <= end; frame++) {
    cursor = applyInputsUpToFrame(nes, entries, cursor, frame);
    const isCaptured = captureFrameSet.has(frame);
    ppuTracker.reset();
    mapperTracker.reset();
    if (isCaptured) spriteCollector.beginFrame();
    if (probeSteps.has(frame) && !behindBgProbe) {
      behindBgProbe = createBehindBgProbe(nes.ppu, probeRenderFrames, end + 2);
    }
    let tracker = null;
    if (latticeKeyFrames.has(frame)) tracker = attachChrLatchTracker(nes, { maxTransitions: 2048 });
    nes.stepFrame();
    const behindBg = latticeKeyFrames.has(frame) && behindBgProbe ? behindBgProbe.statsForRenderFrame(frame - 1) : null;
    const latchActivity = tracker ? tracker.snapshot() : null;
    const spriteResult = isCaptured ? spriteCollector.endFrame((nes.ppu.ctrl & 0x20) ? 16 : 8) : { cells: [], preparedSpriteCount: 0 };

    if (isCaptured) {
      const rec = buildRawRecord(nes, frame, ppuTracker, mapperTracker, spriteCollector, registerCell, spriteResult, behindBg);
      const reasons = [];
      if (frame === captureFrameList[0]) reasons.push('first_sampled_frame');
      if (frame === lastCaptureFrame) reasons.push('last_sampled_frame');
      if (prevRaw) {
        if (prevRaw.keyRam['00'] !== rec.keyRam['00']) reasons.push('flow_00_change');
        if (prevRaw.ppuCtrl !== rec.ppuCtrl) reasons.push('ppuctrl_change');
        if (prevRaw.ppuMask !== rec.ppuMask) reasons.push('ppumask_change');
        if (prevRaw.mirroring !== rec.mirroring) reasons.push('mirroring_change');
        const prevRender = (prevRaw.ppuMask & 0x18) !== 0;
        const currRender = (rec.ppuMask & 0x18) !== 0;
        if (prevRender !== currRender) reasons.push('rendering_enable_change');
        if (prevRaw.nonBlankPixels > 0 && rec.nonBlankPixels === 0) reasons.push('screen_blank');
        if (prevRaw.nonBlankPixels === 0 && rec.nonBlankPixels > 0) reasons.push('screen_unblank');
        if (prevRaw.paletteBlack !== rec.paletteBlack) reasons.push('palette_black_change');
        if (prevRaw.rgbSha256 !== rec.rgbSha256 && prevHashRun >= 30) reasons.push('screen_change_after_hold');
      }
      mkAutoKey(frame, reasons);
      const key = latticeKeyFrames.has(frame) || reasons.length > 0;
      if (key) {
        const labels = [];
        for (const m of milestoneByFrame.get(frame) || []) labels.push(m.label);
        if (explicitKeyFrames.has(frame)) labels.push('key');
        for (const r of reasons) labels.push(`auto:${r}`);
        if (frame === 0 && staticKeyInfo === null) {
          staticKeyInfo = readStaticKeyFrameInfo(nes, rom, frame);
        }
        if (staticKeyInfo === null && frame >= 1 && rec.keyRam['00'] === 0x01) {
          staticKeyInfo = readStaticKeyFrameInfo(nes, rom, frame);
        }
        // State snapshot for every key frame (even auto-only ones).
        const dump = dumpState(nes, {
          includeVramHex: false,
          includeOamHex: false,
          includeRangeHex: false,
          chrTracker: tracker || undefined,
        });
        const snapshot = {
          ...dump,
          gameplayCapture: {
            generator: GAMEPLAY_GENERATOR,
            frame,
            labels,
            reasons,
            keyFrame: true,
            latticeTracked: !!tracker,
            behindBg: behindBg || null,
            spriteCellIds: rec.spriteCellIds,
            spriteTileIds: rec.spriteTileIds,
            preparedSpriteCount: rec.preparedSpriteCount,
            staticKeyInfo: staticKeyInfo && staticKeyInfo.frame === frame ? staticKeyInfo : null,
          },
        };
        stateSnapshots.set(frame, snapshot);
        keyFrameDetails.set(frame, {
          frame,
          sha256: rec.rgbSha256,
          nonBlankPixels: rec.nonBlankPixels,
          labels,
          reasons: reasons.slice(),
          behindBg: behindBg || null,
          latticeTracked: !!tracker,
          latchActivity: latchActivity
            ? {
                reads: latchActivity.reads,
                lowerReads: latchActivity.lowerReads,
                upperReads: latchActivity.upperReads,
                lowerBanks: latchActivity.lowerBanks,
                upperBanks: latchActivity.upperBanks,
                transitionCount: latchActivity.transitionCount,
                final: latchActivity.final,
              }
            : null,
          stateFile: `states/frame-${String(frame).padStart(4, '0')}.json`,
          pngFile: null,
        });
      }
      const shouldPng = pngFramesOption
        ? pngFramesOption.has(frame)
        : key;
      if (shouldPng) {
        const cap = nes.captureFrame();
        pngBuffers.set(frame, cap.png);
        if (keyFrameDetails.has(frame)) keyFrameDetails.get(frame).pngFile = `frames/frame-${String(frame).padStart(4, '0')}.png`;
      }
      rawFrames.push(rec);
      prevRaw = rec;
      if (rec.rgbSha256 === prevHash) prevHashRun++;
      else {
        prevHash = rec.rgbSha256;
        prevHashRun = 1;
      }
    }
    if (tracker) tracker.detach();
    if (behindBgProbe && !probeSteps.has(frame + 1)) {
      behindBgProbe.detach();
      behindBgProbe = null;
    }
    void latchActivity;
  }

  // Ensure the static correspondence is evaluated against the first fight
  // key frame even if auto key logic chose a different first frame.
  if (staticKeyInfo === null) {
    staticKeyInfo = {
      frame: null,
      ramHex: null,
      matchesBank9Record0: false,
      paramBlockRamSha256: null,
      paramBlockBankSha256: null,
      paramBlockMatches: false,
      ram02: null,
      ram03: null,
    };
  }
  if (staticKeyInfo && staticKeyInfo.frame === null && keyFrameDetails.size) {
    // Try to use the state snapshot keyRam scene record / frame 2034 if present.
    const firstKey = Array.from(keyFrameDetails.keys()).sort((a, b) => a - b)[0];
    const snap = stateSnapshots.get(firstKey);
    if (snap && snap.keyRam && snap.keyRam.sceneRecord$06E0_$06EF) {
      const scene = snap.keyRam.sceneRecord$06E0_$06EF;
      const bank9 = decodeBank9SceneRecords(rom);
      staticKeyInfo = {
        frame: firstKey,
        ramHex: scene.hex.toUpperCase(),
        matchesBank9Record0: scene.hex.toUpperCase() === bank9.records[0].hex.toUpperCase(),
        paramBlockRamSha256: null,
        paramBlockBankSha256: null,
        paramBlockMatches: false,
        ram02: snap.keyRam.flow.dynamicPrgBank$02,
        ram03: snap.keyRam.flow.dynamicIndex$03,
      };
    }
  }

  if (behindBgProbe) {
    behindBgProbe.detach();
    behindBgProbe = null;
  }
  const staticCorrespondence = computeStaticCorrespondence(rom, staticKeyInfo);

  const metadata = {
    schema: GAMEPLAY_CAPTURE_SCHEMA,
    generator: GAMEPLAY_GENERATOR,
    provisional: true,
    runtime: 'tools/punchout/refnes/nes.mjs',
    calibration: {
      status: 'pending',
      note: 'PROVISIONAL harness-v1 capture; not calibrated against a trusted external NES emulator/screenshot.',
      tool: 'tools/punchout/refnes/calibrate.mjs',
    },
    rom: romIdentity(rom),
    scenario: {
      name: scenario.name,
      description: scenario.description,
      frames: scenario.frames,
      inputsSource,
    },
    capture: {
      start,
      end,
      step,
      frameCount: rawFrames.length,
      inputsSource,
      inputTimeline: timelineToSummary(entries),
      explicitKeyFrames: Array.from(explicitKeyFrames).sort((a, b) => a - b),
      captureFrames: captureFrameList,
    },
    ramFields: KEY_RAM_FIELDS.map((f) => ({
      addr: `$${f.addr.toString(16).toUpperCase().padStart(4, '0')}`,
      key: ramKey(f.addr),
      name: f.name,
      label: f.label,
      confidence: f.confidence,
    })),
    staticCorrespondence,
    keyFrames: Array.from(keyFrameDetails.values()).sort((a, b) => a.frame - b.frame),
  };

  const rawCapture = {
    ...metadata,
    patterns: {
      cellFormat: '8x8 2bpp NES planar 16-byte tile (8 low-plane rows + 8 high-plane rows), canonical unflipped CHR orientation',
      spriteCells: cellEntries.slice().sort((a, b) => a.id - b.id),
    },
    frames: rawFrames,
  };

  return {
    metadata,
    rawCapture,
    rawFrames,
    patterns: rawCapture.patterns,
    stateSnapshots,
    pngBuffers,
    keyFrameDetails: Array.from(keyFrameDetails.values()).sort((a, b) => a.frame - b.frame),
    staticCorrespondence,
  };
}

function buildRawRecord(nes, frame, ppuTracker, mapperTracker, spriteCollector, registerCell, spriteResult, behindBg) {
  const rec = snapshotFrameState(nes, frame);
  const ppuStats = ppuTracker.snapshot();
  const mapperStats = mapperTracker.snapshot();
  rec.ppuWrites = ppuStats.writes;
  rec.vramWriteCount = ppuStats.vramWriteCount;
  rec.paletteWriteCount = ppuStats.paletteWriteCount;
  rec.nametableWriteCount = ppuStats.nametableWriteCount;
  rec.midFrameWriteCount = ppuStats.midFrameWriteCount;
  rec.midFrameControlWriteCount = ppuStats.midFrameControlWriteCount;
  rec.splitScanline = ppuStats.splitScanline;
  rec.midFrameOps = ppuStats.midFrameOps;
  rec.sprite0Hit = ppuStats.sprite0Hit;
  rec.sprite0HitScanline = ppuStats.sprite0HitScanline;
  rec.sprite0HitDot = ppuStats.sprite0HitDot;
  const wc = mapperStats.writeCounts;
  rec.chr.writeCounts = [wc.B000, wc.C000, wc.D000, wc.E000];
  rec.chr.bankSwitchCount = wc.B000 + wc.C000 + wc.D000 + wc.E000;
  const cells = spriteResult ? spriteResult.cells : [];
  const ids = [];
  for (const cell of cells) ids.push(registerCell(cell.hex, cell.planar));
  ids.sort((a, b) => a - b);
  rec.spriteCellIds = ids;
  rec.preparedSpriteCount = spriteResult ? spriteResult.preparedSpriteCount : 0;
  return rec;
}

/* ------------------------------------------------------------------------- */
/* Analysis                                                                  */
/* ------------------------------------------------------------------------- */

function hexToInt(s) {
  return Number.parseInt(s, 16);
}

function classifyPhase(rec, isLeadingRoundStart = false) {
  const r00 = rec.keyRam['00'];
  if (r00 === 0xfd) {
    if (rec.nonBlankPixels > 0) {
      if (rec.mirroring === 'horizontal' && rec.ppuCtrl === 0x90) return 'loss_screen';
      return 'ko_fade';
    }
    return 'blackout';
  }
  if (r00 === 0x01) return isLeadingRoundStart ? 'round_start' : 'fight';
  return 'other';
}

const PHASE_DESCRIPTIONS = Object.freeze({
  round_start: 'Round start / pre-input pose; $00=1, $50/$90=$40->$81->1; HUD timer digits active; scene record $06E0 = bank9 Glass Joe record0.',
  fight: 'Glass Joe bout gameplay: player punch pose, Joe attack cycles ($90=$15/$16), Little Mac hit/stun reactions ($50=$10/$11/$90/$91), late-bout $50/$90 states; dynamic CHR bank switches through $C000/$E000.',
  ko_fade: 'Post-KO/game-over trigger: $00 changes to $FD at 5057; palette fades in 4 steps (palette updates at 5064/5072/5080/5088, final visible black 5089); HUD clock frozen.',
  blackout: 'Blackout: nonblank=0 from 5089; rendering disabled via $2001=$06 from 5096; game-over setup ($04C? / ctrl/mirroring switches) at 5137-5139.',
  loss_screen: 'Loss/rematch screen: horizontal mirroring, ctrl=$90, "YOU LOST!" / "LET\'S REMATCH!" visible from 5140; "PUSH START!" appears at 5204.',
  other: 'Unclassified state.',
});

function changeFlags(prev, cur) {
  if (!prev) {
    return {
      screen: false,
      oam: false,
      scroll: false,
      palette: false,
      chr: false,
      nametable: false,
      ppuCtrl: false,
      ppuMask: false,
      mirroring: false,
      oamAttrs: false,
    };
  }
  return {
    screen: prev.rgbSha256 !== cur.rgbSha256,
    oam: prev.oamSha256 !== cur.oamSha256,
    scroll:
      prev.ppuT !== cur.ppuT ||
      prev.ppuV !== cur.ppuV ||
      prev.fineX !== cur.fineX ||
      prev.scrollX !== cur.scrollX ||
      prev.scrollY !== cur.scrollY ||
      prev.coarseX !== cur.coarseX ||
      prev.coarseY !== cur.coarseY ||
      prev.nametableX !== cur.nametableX ||
      prev.nametableY !== cur.nametableY,
    palette: prev.paletteSha256 !== cur.paletteSha256,
    chr:
      prev.chr.fd0 !== cur.chr.fd0 ||
      prev.chr.fe0 !== cur.chr.fe0 ||
      prev.chr.fd1 !== cur.chr.fd1 ||
      prev.chr.fe1 !== cur.chr.fe1 ||
      prev.chr.latch0 !== cur.chr.latch0 ||
      prev.chr.latch1 !== cur.chr.latch1 ||
      prev.chr.effectiveLower !== cur.chr.effectiveLower ||
      prev.chr.effectiveUpper !== cur.chr.effectiveUpper,
    nametable: prev.vramSha256 !== cur.vramSha256,
    ppuCtrl: prev.ppuCtrl !== cur.ppuCtrl,
    ppuMask: prev.ppuMask !== cur.ppuMask,
    mirroring: prev.mirroring !== cur.mirroring,
    oamAttrs:
      prev.oamAttr.flipH !== cur.oamAttr.flipH ||
      prev.oamAttr.flipV !== cur.oamAttr.flipV ||
      prev.oamAttr.priority !== cur.oamAttr.priority ||
      prev.oamAttr.palette.join(',') !== cur.oamAttr.palette.join(','),
  };
}

function buildRuns(frames, getKey) {
  const runs = [];
  let curKey = null;
  let startFrame = null;
  let prevFrame = null;
  let runFrames = 0;
  for (const f of frames) {
    const key = getKey(f);
    if (curKey === null || key !== curKey) {
      if (curKey !== null) {
        runs.push({ key: curKey, startFrame, endFrame: prevFrame, frames: runFrames });
      }
      curKey = key;
      startFrame = f.frame;
      runFrames = 1;
    } else {
      runFrames++;
    }
    prevFrame = f.frame;
  }
  if (curKey !== null) runs.push({ key: curKey, startFrame, endFrame: prevFrame, frames: runFrames });
  return runs;
}

function valueSegments(frames, poll) {
  const segs = [];
  let curVal = null;
  let startFrame = null;
  let prevFrame = null;
  let count = 0;
  for (const f of frames) {
    const v = poll(f);
    if (curVal === null || v !== curVal) {
      if (curVal !== null) segs.push({ value: curVal, startFrame, endFrame: prevFrame, frames: count });
      curVal = v;
      startFrame = f.frame;
      count = 1;
    } else {
      count++;
    }
    prevFrame = f.frame;
  }
  if (curVal !== null) segs.push({ value: curVal, startFrame, endFrame: prevFrame, frames: count });
  return segs;
}

function isMacHitState(v) {
  return (v >= 0x10 && v <= 0x1f) || (v >= 0x90 && v <= 0x9f);
}

function isJoeAttackState(v) {
  return v === 0x15 || v === 0x16;
}

function buildTrace(rawCapture) {
  const rawFrames = rawCapture.frames;
  const phaseByFrame = new Map();
  // Leading round-start pose: contiguous leading frames with $50/$90 in the
  // intro pair {$40,$81}, provided at least one has $40 (so a window starting
  // mid-fight at a later $81/$81 pose is not misclassified).
  let introRunEnd = -1;
  let saw40 = false;
  for (let i = 0; i < rawFrames.length; i++) {
    const r = rawFrames[i];
    const r50 = r.keyRam['50'];
    const r90 = r.keyRam['90'];
    const isIntro = r.keyRam['00'] === 0x01 && (r50 === 0x40 || r90 === 0x40 || (r50 === 0x81 && r90 === 0x81));
    if (!isIntro) break;
    if (r50 === 0x40 || r90 === 0x40) saw40 = true;
    introRunEnd = i;
  }
  for (let i = 0; i < rawFrames.length; i++) {
    const rec = rawFrames[i];
    phaseByFrame.set(rec.frame, classifyPhase(rec, saw40 && i <= introRunEnd));
  }
  const traceFrames = [];
  let prev = null;
  for (const raw of rawFrames) {
    const flags = changeFlags(prev, raw);
    const traceRec = {};
    for (const key of FRAME_KEYS) {
      if (key === 'spriteTileIds' || key === 'spriteCellIds') continue;
      traceRec[key] = raw[key];
    }
    traceRec.spriteTileCount = raw.spriteTileIds.length;
    traceRec.spriteCellCount = raw.spriteCellIds.length;
    traceRec.phase = phaseByFrame.get(raw.frame);
    traceRec.changes = flags;
    traceFrames.push(traceRec);
    prev = raw;
  }
  const meta = {
    schema: GAMEPLAY_TRACE_SCHEMA,
    generator: GAMEPLAY_GENERATOR,
    provisional: rawCapture.provisional,
    calibration: rawCapture.calibration,
    runtime: rawCapture.runtime,
    rom: rawCapture.rom,
    scenario: rawCapture.scenario,
    capture: {
      start: rawCapture.capture.start,
      end: rawCapture.capture.end,
      step: rawCapture.capture.step,
      frameCount: traceFrames.length,
      inputsSource: rawCapture.capture.inputsSource,
      inputTimeline: rawCapture.capture.inputTimeline,
      explicitKeyFrames: rawCapture.capture.explicitKeyFrames,
    },
    ramFields: rawCapture.ramFields,
    fieldDefinitions: {
      rgbSha256: 'SHA-256 of 256x240 RGB24 framebuffer (reference-harness provisional)',
      nonBlankPixels: 'count of RGB pixels != (0,0,0)',
      paletteSha256: 'SHA-256 of 32 effective NES palette indices at $3F00-$3F1F',
      paletteHex: '32 effective NES palette indices, uppercase hex',
      paletteUniqueColors: 'unique NES palette indices among 32 effective entries',
      oamSha256: 'SHA-256 of 256-byte PPU OAM',
      oamActiveCount: 'sprites in PPU OAM with Y < $EF',
      spriteHeight: '8 or 16 from PPUCTRL bit5',
      spriteTileIds: 'omitted from trace; sorted unique active OAM tile bytes are in capture.json',
      spriteCellIds: 'omitted from trace; unique pattern-cell ids are in capture.json',
      spriteTileCount: 'number of distinct active OAM tile bytes this frame',
      spriteCellCount: 'number of distinct rendered sprite pattern cells this frame',
      chr: 'MMC2 CHR registers ($B000/$C000/$D000/$E000), latches (253=FD,254=FE), effective banks, bankSwitchCount = register writes during frame',
      flags: 'changes vs previous sampled frame: screen/oam/scroll/palette/chr/nametable plus ppuCtrl/ppuMask/mirroring/oamAttrs',
      midFrameOps: 'PPU register writes ($2000/$2001/$2005/$2006/$2007) during visible scanlines (<240), as "scanline:dot:reg=value"',
      sprite0Hit: 'true if a $2002 read observed sprite-0 hit bit6 during a visible scanline (<240)',
      hudRow3: 'decoded visible nametable row 3 text using current scroll t',
      hudRow4: 'decoded visible nametable row 4 text using current scroll t',
    },
    frames: traceFrames,
  };
  return meta;
}

function buildCatalog(rawCapture, trace) {
  const rawFrames = rawCapture.frames;
  const frames = rawFrames;
  const traceFrames = trace.frames;
  const first = frames[0];
  const last = frames[frames.length - 1];
  const frameByNumber = new Map(frames.map((f) => [f.frame, f]));
  const traceByNumber = new Map(traceFrames.map((f) => [f.frame, f]));

  /* Milestones / golden verification */
  const scenarioName = rawCapture.scenario.name;
  const golden = rawCapture.scenario.inputsSource === 'scenario' ? GOLDENS[scenarioName] : null;
  const milestoneFrames = new Map();
  for (const m of traceFrames) {
    // no-op: scenario milestone metadata is in rawCapture.keyFrames labels
  }
  const rawMilestoneLabels = new Map();
  for (const kf of rawCapture.keyFrames || []) {
    for (const label of kf.labels || []) {
      if (label.startsWith('auto:') || label === 'key') continue;
      const arr = rawMilestoneLabels.get(label) || [];
      if (!arr.includes(kf.frame)) arr.push(kf.frame);
      rawMilestoneLabels.set(label, arr);
    }
  }
  const scenario = getScenario(scenarioName);
  const milestones = [];
  for (const m of scenario.milestones) {
    if (m.frame < rawCapture.capture.start || m.frame > rawCapture.capture.end) continue;
    const rec = frameByNumber.get(m.frame);
    if (!rec) continue;
    const kf = (rawCapture.keyFrames || []).find((k) => k.frame === m.frame);
    let goldenCheck = null;
    if (golden && golden.milestones && golden.milestones[m.label]) {
      const g = golden.milestones[m.label];
      goldenCheck = {
        expectedSha256: g.sha256,
        expectedNonBlankPixels: g.nonBlankPixels,
        matchSha256: rec.rgbSha256 === g.sha256,
        matchNonBlankPixels: rec.nonBlankPixels === g.nonBlankPixels,
        matchFrame: m.frame === g.frame,
        ok: rec.rgbSha256 === g.sha256 && rec.nonBlankPixels === g.nonBlankPixels && m.frame === g.frame,
      };
    }
    milestones.push({
      label: m.label,
      frame: m.frame,
      sha256: rec.rgbSha256,
      nonBlankPixels: rec.nonBlankPixels,
      pngFile: kf ? kf.pngFile : null,
      stateFile: kf ? kf.stateFile : null,
      golden: goldenCheck,
    });
  }
  const goldenChecks = milestones.filter((m) => m.golden).map((m) => m.golden);
  const lockedGolden = {
    applicable: !!golden && goldenChecks.length > 0,
    goldenSet: golden ? 'harness-v1' : null,
    checked: goldenChecks.length,
    passed: goldenChecks.filter((g) => g.ok).length,
    failed: goldenChecks.filter((g) => !g.ok).length,
    ok: goldenChecks.length > 0 && goldenChecks.every((g) => g.ok),
  };

  /* Phases */
  const phaseRunsRaw = [];
  {
    let cur = null;
    for (const rec of frames) {
      const label = traceByNumber.get(rec.frame).phase;
      if (!cur || cur.name !== label) {
        if (cur) cur.endFrame = prevFrame;
        cur = { name: label, startFrame: rec.frame, endFrame: rec.frame };
        phaseRunsRaw.push(cur);
      } else {
        cur.endFrame = rec.frame;
      }
      prevFrame = rec.frame;
    }
  }
  var prevFrame = null;
  const phases = phaseRunsRaw.map((p) => {
    const startRec = frameByNumber.get(p.startFrame);
    const endRec = frameByNumber.get(p.endFrame);
    const phaseFrames = frames.filter((f) => f.frame >= p.startFrame && f.frame <= p.endFrame);
    const keyLabels = [];
    for (const kf of rawCapture.keyFrames || []) {
      if (kf.frame >= p.startFrame && kf.frame <= p.endFrame) {
        for (const label of kf.labels || []) {
          if (!label.startsWith('auto:') && label !== 'key') keyLabels.push(`${kf.frame}:${label}`);
        }
      }
    }
    return {
      name: p.name,
      description: PHASE_DESCRIPTIONS[p.name] || '',
      startFrame: p.startFrame,
      endFrame: p.endFrame,
      frameCount: phaseFrames.length,
      startSha256: startRec.rgbSha256,
      endSha256: endRec.rgbSha256,
      uniqueScreenHashes: new Set(phaseFrames.map((f) => f.rgbSha256)).size,
      keyLabels,
    };
  });

  /* Events */
  const events = [];
  for (const kv of rawCapture.capture.inputTimeline) {
    if (kv.frame >= rawCapture.capture.start && kv.frame <= rawCapture.capture.end) {
      const bmask = kv.buttons && typeof kv.buttons === 'object' ? kv.buttons : maskToButtons(kv.mask);
      const names = ['a', 'b', 'select', 'start', 'up', 'down', 'left', 'right'].filter((b) => bmask[b]);
      events.push({
        frame: kv.frame,
        type: 'controller_input',
        label: `port${kv.port}:${names.join('+') || 'none'}`,
        mask: kv.mask,
        sha256: frameByNumber.get(kv.frame)?.rgbSha256 || null,
      });
    }
  }
  for (const m of milestones) {
    events.push({ frame: m.frame, type: 'milestone', label: m.label, sha256: m.sha256, goldenOk: m.golden ? m.golden.ok : null });
  }
  // Mac punch state $50 == $09 segments
  for (const seg of valueSegments(frames, (f) => f.keyRam['50'])) {
    if (seg.value === 0x09) {
      events.push({ frame: seg.startFrame, endFrame: seg.endFrame, type: 'mac_punch_start', label: 'Little Mac $50=$09 punch action', sha256: frameByNumber.get(seg.startFrame).rgbSha256 });
    }
  }
  // Joe attack segments $90 in {15,16} + contact frame via Mac hit state
  const joeAttackSegments = [];
  for (const seg of valueSegments(frames, (f) => f.keyRam['90'])) {
    if (!isJoeAttackState(seg.value)) continue;
    const segFrames = frames.filter((f) => f.frame >= seg.startFrame && f.frame <= seg.endFrame);
    let contact = null;
    for (const f of segFrames) {
      if (isMacHitState(f.keyRam['50'])) {
        contact = f.frame;
        break;
      }
    }
    const item = {
      state: seg.value,
      stateHex: `$${seg.value.toString(16).toUpperCase().padStart(2, '0')}`,
      startFrame: seg.startFrame,
      endFrame: seg.endFrame,
      frames: seg.frames,
      contactFrame: contact,
      contactSha256: contact !== null ? frameByNumber.get(contact).rgbSha256 : null,
    };
    joeAttackSegments.push(item);
    events.push({ frame: item.startFrame, endFrame: item.endFrame, type: 'joe_attack_start', label: `Joe state ${item.stateHex}`, sha256: frameByNumber.get(item.startFrame).rgbSha256, contactFrame: contact });
    if (contact !== null) {
      events.push({ frame: contact, type: 'joe_attack_contact', label: `Joe ${item.stateHex} hits Little Mac`, sha256: item.contactSha256 });
    }
  }
  // Mac hit segments
  const macHitSegments = [];
  for (const seg of valueSegments(frames, (f) => f.keyRam['50'])) {
    if (!isMacHitState(seg.value)) continue;
    // group consecutive hit-state values into a single hit reaction segment
    if (macHitSegments.length) {
      const prevHit = macHitSegments[macHitSegments.length - 1];
      const consecutive = frames.some((f) => f.frame > prevHit.endFrame && f.frame < seg.startFrame && isMacHitState(f.keyRam['50']));
      if (seg.startFrame <= prevHit.endFrame + 1 || consecutive) {
        prevHit.endFrame = Math.max(prevHit.endFrame, seg.endFrame);
        prevHit.values.add(seg.value);
        prevHit.frames += seg.frames;
        continue;
      }
    }
    macHitSegments.push({
      startFrame: seg.startFrame,
      endFrame: seg.endFrame,
      values: new Set([seg.value]),
      frames: seg.frames,
    });
  }
  for (const hit of macHitSegments) {
    const values = Array.from(hit.values).sort((a, b) => a - b);
    events.push({
      frame: hit.startFrame,
      endFrame: hit.endFrame,
      type: 'mac_hit',
      label: `Little Mac hit reaction $50 in {${values.map((v) => `$${v.toString(16).toUpperCase()}`).join(',')}}`,
      sha256: frameByNumber.get(hit.startFrame).rgbSha256,
    });
  }
  // Late bout state $90 == $41
  for (const seg of valueSegments(frames, (f) => f.keyRam['90'])) {
    if (seg.value === 0x41 && seg.frames > 1) {
      events.push({ frame: seg.startFrame, endFrame: seg.endFrame, type: 'joe_state_41', label: 'Joe $90=$41 late-bout state (semantics HYPOTHESIS)', sha256: frameByNumber.get(seg.startFrame).rgbSha256 });
    }
  }
  // KO/fade/blackout/loss events
  let koFrame = null;
  for (const f of frames) {
    if (f.keyRam['00'] === 0xfd) { koFrame = f.frame; break; }
  }
  if (koFrame !== null) events.push({ frame: koFrame, type: 'ko_trigger', label: '$00 changes to $FD', sha256: frameByNumber.get(koFrame).rgbSha256 });
  let prevPal = null;
  let fadeStep = 0;
  let fadeDone = false;
  for (const f of frames) {
    if (f.keyRam['00'] !== 0xfd) { prevPal = f.paletteSha256; continue; }
    if (!fadeDone && prevPal !== f.paletteSha256) {
      fadeStep++;
      events.push({ frame: f.frame, type: 'palette_fade_step', step: fadeStep, label: `Palette fade step #${fadeStep}`, sha256: f.rgbSha256, paletteSha256: f.paletteSha256 });
    }
    if (f.paletteBlack) fadeDone = true;
    prevPal = f.paletteSha256;
  }
  let seenKo = false;
  let blankEvent = false;
  let renderOffEvent = false;
  let resetEvent = false;
  let lossVisible = false;
  let prevNonBlank = null;
  let lossFirstFrame = null;
  let lossHoldChange = null;
  let renderWasOn = true;
  const holdHashRun = new Map();
  let lastHash = null;
  let lastHashLen = 0;
  for (const f of frames) {
    if (f.keyRam['00'] === 0xfd) seenKo = true;
    if (seenKo && !blankEvent && f.nonBlankPixels === 0) {
      blankEvent = true;
      events.push({ frame: f.frame, type: 'screen_blank', label: 'Black screen visible (nonblank=0)', sha256: f.rgbSha256 });
    }
    const renderOn = (f.ppuMask & 0x18) !== 0;
    if (seenKo && !renderOffEvent && !renderOn) {
      renderOffEvent = true;
      events.push({ frame: f.frame, type: 'render_disabled', label: `PPUMASK=$${f.ppuMask.toString(16).toUpperCase()} rendering bits off`, sha256: f.rgbSha256 });
    }
    if (seenKo && !resetEvent && f.keyRam['50'] === 0 && f.keyRam['51'] === 0 && f.keyRam['90'] === 0 && f.keyRam['92'] === 0 && f.keyRam['93'] === 0) {
      resetEvent = true;
      events.push({ frame: f.frame, type: 'gameover_state_reset', label: '$50/$51/$90/$92/$93 cleared', sha256: f.rgbSha256 });
    }
    if (seenKo && !lossVisible && f.nonBlankPixels > 0 && f.ppuCtrl === 0x90 && f.mirroring === 'horizontal') {
      lossVisible = true;
      lossFirstFrame = f.frame;
      events.push({ frame: f.frame, type: 'loss_screen_visible', label: 'Loss/rematch screen visible (YOU LOST!)', sha256: f.rgbSha256 });
    }
    if (lossVisible && lossFirstFrame !== null && f.frame > lossFirstFrame && lossHoldChange === null && f.rgbSha256 !== lastHash && lastHashLen >= 30) {
      lossHoldChange = f.frame;
      events.push({ frame: f.frame, type: 'loss_screen_update', label: 'Loss screen text update after hold (PUSH START!)', sha256: f.rgbSha256 });
    }
    if (f.rgbSha256 === lastHash) lastHashLen++;
    else { lastHash = f.rgbSha256; lastHashLen = 1; }
    prevNonBlank = f.nonBlankPixels;
    renderWasOn = renderOn;
    void prevNonBlank; void renderWasOn; void holdHashRun;
  }
  events.sort((a, b) => a.frame - b.frame || a.type.localeCompare(b.type) || a.label.localeCompare(b.label));

  /* Cadence / runs */
  const hashRuns = buildRuns(frames, (f) => f.rgbSha256);
  const hashHistogram = {};
  for (const r of hashRuns) hashHistogram[r.frames] = (hashHistogram[r.frames] || 0) + 1;
  const longestHolds = hashRuns
    .slice()
    .sort((a, b) => b.frames - a.frames || a.startFrame - b.startFrame)
    .slice(0, 12)
    .map((r) => ({ sha256: r.key, startFrame: r.startFrame, endFrame: r.endFrame, frames: r.frames }));
  const changesByField = {};
  for (const key of ['screen', 'oam', 'scroll', 'palette', 'chr', 'nametable', 'ppuCtrl', 'ppuMask', 'mirroring', 'oamAttrs']) {
    changesByField[key] = traceFrames.slice(1).filter((f) => f.changes[key]).length;
  }
  const cadence = {
    frames: frames.length,
    uniqueScreenHashes: new Set(frames.map((f) => f.rgbSha256)).size,
    screenHashChanges: traceFrames.slice(1).filter((f) => f.changes.screen).length,
    screenHashHolds: traceFrames.slice(1).filter((f) => !f.changes.screen).length,
    screenHashRuns: hashRuns.length,
    holdLengthHistogram: hashHistogram,
    longestHolds,
    changesByField,
    oamConfigRuns: buildRuns(frames, (f) => f.oamSha256).length,
    paletteRuns: buildRuns(frames, (f) => f.paletteSha256).length,
    chrStateRuns: buildRuns(frames, (f) => `${f.chr.fd0}/${f.chr.fe0}/${f.chr.fd1}/${f.chr.fe1}/${f.chr.latch0}/${f.chr.latch1}`).length,
    nametableRuns: buildRuns(frames, (f) => f.vramSha256).length,
  };

  /* OAM */
  const oamConfigMap = new Map();
  for (const f of frames) {
    let e = oamConfigMap.get(f.oamSha256);
    if (!e) {
      e = {
        sha256: f.oamSha256,
        firstFrame: f.frame,
        lastFrame: f.frame,
        frames: 0,
        activeCount: f.oamActiveCount,
        attr: f.oamAttr,
      };
      oamConfigMap.set(f.oamSha256, e);
    }
    e.lastFrame = f.frame;
    e.frames++;
  }
  const oamConfigsSorted = Array.from(oamConfigMap.values()).sort((a, b) => b.frames - a.frames || a.firstFrame - b.firstFrame);
  const activeHistogram = {};
  for (const f of frames) activeHistogram[f.oamActiveCount] = (activeHistogram[f.oamActiveCount] || 0) + 1;
  const attrTotals = { flipH: 0, flipV: 0, priority: 0, palette: [0, 0, 0, 0] };
  let maxFlipH = 0;
  let maxFlipV = 0;
  let maxPriority = 0;
  let framesWithFlipH = 0;
  let framesWithFlipV = 0;
  let framesWithPriority = 0;
  const spriteHeightModes = new Set();
  const ppuCtrlValues = new Set();
  const ppuMaskValues = new Set();
  let showBgLeft8Frames = 0;
  let showSpritesLeft8Frames = 0;
  let left8BgDisabledFrames = 0;
  let left8SpritesDisabledFrames = 0;
  for (const f of frames) {
    const a = f.oamAttr;
    attrTotals.flipH += a.flipH;
    attrTotals.flipV += a.flipV;
    attrTotals.priority += a.priority;
    for (let i = 0; i < 4; i++) attrTotals.palette[i] += a.palette[i];
    maxFlipH = Math.max(maxFlipH, a.flipH);
    maxFlipV = Math.max(maxFlipV, a.flipV);
    maxPriority = Math.max(maxPriority, a.priority);
    if (a.flipH) framesWithFlipH++;
    if (a.flipV) framesWithFlipV++;
    if (a.priority) framesWithPriority++;
    spriteHeightModes.add(f.spriteHeight);
    ppuCtrlValues.add(f.ppuCtrl);
    ppuMaskValues.add(f.ppuMask);
    const mf = decodePpuMaskFlags(f.ppuMask);
    if (mf.showBgLeft8) showBgLeft8Frames++; else left8BgDisabledFrames++;
    if (mf.showSpritesLeft8) showSpritesLeft8Frames++; else left8SpritesDisabledFrames++;
  }
  const attrFramesUnique = Array.from(new Map(frames.map((f) => [JSON.stringify(f.oamAttr), f.oamAttr])).values());
  const oam = {
    distinctOamConfigs: oamConfigMap.size,
    oamConfigRuns: cadence.oamConfigRuns,
    activeSpriteCountHistogram: activeHistogram,
    attributeTotals: attrTotals,
    maxPerFrame: { flipH: maxFlipH, flipV: maxFlipV, priority: maxPriority },
    framesWithFlipH,
    framesWithFlipV,
    framesWithPriority,
    uniqueAttributeMaps: attrFramesUnique.length,
    spriteHeightModes: Array.from(spriteHeightModes).sort((a, b) => a - b),
    ppuCtrlValues: Array.from(ppuCtrlValues).sort((a, b) => a - b),
    ppuMaskValues: Array.from(ppuMaskValues).sort((a, b) => a - b),
    left8Clipping: {
      showBgLeft8Frames,
      showSpritesLeft8Frames,
      left8BgDisabledFrames,
      left8SpritesDisabledFrames,
      ppuMaskBits: Array.from(ppuMaskValues).sort((a, b) => a - b).map((v) => ({ mask: v, flags: decodePpuMaskFlags(v) })),
    },
    topConfigs: oamConfigsSorted.slice(0, 10).map((e) => ({
      sha256: e.sha256,
      firstFrame: e.firstFrame,
      lastFrame: e.lastFrame,
      frames: e.frames,
      activeCount: e.activeCount,
      attr: e.attr,
    })),
  };

  /* Sprites / atlas */
  const patterns = rawCapture.patterns || { spriteCells: [] };
  const cells = (patterns.spriteCells || []).map((c) => {
    const framesUsed = [];
    for (const f of frames) if (f.spriteCellIds.includes(c.id)) framesUsed.push(f.frame);
    const blank = /^0+$/.test(c.planarHex);
    return {
      id: c.id,
      hash: c.hash,
      planarHex: c.planarHex,
      blank,
      firstFrame: framesUsed.length ? framesUsed[0] : null,
      lastFrame: framesUsed.length ? framesUsed[framesUsed.length - 1] : null,
      framesUsed: framesUsed.length,
    };
  });
  const nonBlankCells = cells.filter((c) => !c.blank);
  const blankCells = cells.filter((c) => c.blank);
  const atlasCells = cells.slice().sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : a.id - b.id));
  const atlasCols = atlasCells.length ? Math.ceil(Math.sqrt(atlasCells.length)) : 0;
  const atlasRows = atlasCells.length ? Math.ceil(atlasCells.length / atlasCols) : 0;
  const nextPow2 = (n) => (n <= 1 ? 1 : 2 ** Math.ceil(Math.log2(n)));
  const uniqueTileSet = new Set();
  let tileIdFramesWithCells = 0;
  for (const f of frames) {
    for (const t of f.spriteTileIds) uniqueTileSet.add(t);
    if (f.spriteCellIds.length) tileIdFramesWithCells++;
  }
  const uniqueTileIds = Array.from(uniqueTileSet).sort((a, b) => a - b);
  const sprites = {
    heightModes: Array.from(spriteHeightModes).sort((a, b) => a - b),
    uniqueSpriteTileIds: { count: uniqueTileIds.length, values: uniqueTileIds },
    uniquePatternCells: {
      total: cells.length,
      nonBlank: nonBlankCells.length,
      blank: blankCells.length,
      cells: atlasCells.map((c, idx) => ({
        atlasIndex: idx,
        id: c.id,
        hash: c.hash,
        planarHex: c.planarHex,
        blank: c.blank,
        firstFrame: c.firstFrame,
        lastFrame: c.lastFrame,
        framesUsed: c.framesUsed,
      })),
      atlas: {
        cellWidth: 8,
        cellHeight: 8,
        columns: atlasCols,
        rows: atlasRows,
        widthPx: atlasCols * 8,
        heightPx: atlasRows * 8,
        powerOfTwoWidthPx: nextPow2(atlasCols * 8),
        powerOfTwoHeightPx: nextPow2(atlasRows * 8),
        format: patterns.cellFormat || '8x8 2bpp NES planar 16-byte tile',
      },
    },
    framesWithRenderedSpriteCells: tileIdFramesWithCells,
    preparedSpriteCountStats: {
      min: Math.min(...frames.map((f) => f.preparedSpriteCount)),
      max: Math.max(...frames.map((f) => f.preparedSpriteCount)),
    },
  };

  /* Palettes */
  const paletteMap = new Map();
  for (const f of frames) {
    let e = paletteMap.get(f.paletteSha256);
    if (!e) {
      e = {
        sha256: f.paletteSha256,
        nesHex: f.paletteHex,
        bgHex: f.paletteHex.slice(0, 32),
        spriteHex: f.paletteHex.slice(32),
        uniqueColors: f.paletteUniqueColors,
        firstFrame: f.frame,
        lastFrame: f.frame,
        frames: 0,
      };
      paletteMap.set(f.paletteSha256, e);
    }
    e.lastFrame = f.frame;
    e.frames++;
  }
  const paletteSets = Array.from(paletteMap.values()).sort((a, b) => a.firstFrame - b.firstFrame);
  const paletteRunList = buildRuns(frames, (f) => f.paletteSha256);
  const paletteChangeFrames = [];
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].paletteSha256 !== frames[i - 1].paletteSha256) paletteChangeFrames.push(frames[i].frame);
  }
  const fadeSteps = [];
  let prevPalShaForFade = null;
  let fadeStepsDone = false;
  for (const f of frames) {
    if (f.keyRam['00'] !== 0xfd) { prevPalShaForFade = f.paletteSha256; continue; }
    if (!fadeStepsDone && prevPalShaForFade !== f.paletteSha256) {
      fadeSteps.push({ frame: f.frame, paletteSha256: f.paletteSha256, nonBlankPixels: f.nonBlankPixels, black: f.paletteBlack });
    }
    if (f.paletteBlack) fadeStepsDone = true;
    prevPalShaForFade = f.paletteSha256;
  }
  const palette = {
    uniquePalettes: paletteSets.length,
    paletteSets: paletteSets.map((p) => ({
      sha256: p.sha256,
      nesHex: p.nesHex,
      bgHex: p.bgHex,
      spriteHex: p.spriteHex,
      uniqueColors: p.uniqueColors,
      firstFrame: p.firstFrame,
      lastFrame: p.lastFrame,
      frames: p.frames,
    })),
    paletteChangeFrames: paletteChangeFrames.length,
    changeFrameList: paletteChangeFrames,
    paletteRuns: paletteRunList.length,
    fadeSteps,
    blackPaletteFrames: frames.filter((f) => f.paletteBlack).map((f) => f.frame),
  };

  /* Scroll / splits / nametable / HUD */
  const uniqueScroll = new Map();
  for (const f of frames) {
    const key = `${f.ppuT}:${f.ppuV}:${f.fineX}`;
    let e = uniqueScroll.get(key);
    if (!e) {
      e = { ppuT: f.ppuT, ppuV: f.ppuV, fineX: f.fineX, scrollX: f.scrollX, scrollY: f.scrollY, coarseX: f.coarseX, coarseY: f.coarseY, nametableX: f.nametableX, nametableY: f.nametableY, firstFrame: f.frame, lastFrame: f.frame, frames: 0 };
      uniqueScroll.set(key, e);
    }
    e.lastFrame = f.frame;
    e.frames++;
  }
  const splitFrames = frames.filter((f) => f.midFrameWriteCount > 0);
  const splitHist = {};
  for (const f of splitFrames) {
    if (f.splitScanline !== null) splitHist[f.splitScanline] = (splitHist[f.splitScanline] || 0) + 1;
  }
  const sprite0Frames = frames.filter((f) => f.sprite0Hit);
  const sprite0Hist = {};
  for (const f of sprite0Frames) {
    if (f.sprite0HitScanline !== null) sprite0Hist[f.sprite0HitScanline] = (sprite0Hist[f.sprite0HitScanline] || 0) + 1;
  }
  const vramRuns = buildRuns(frames, (f) => f.vramSha256);
  const nametableChanges = [];
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].vramSha256 !== frames[i - 1].vramSha256) {
      nametableChanges.push({
        frame: frames[i].frame,
        previousFrame: frames[i - 1].frame,
        vramSha256: frames[i].vramSha256,
        hudRow3: frames[i].hudRow3,
        hudRow4: frames[i].hudRow4,
        vramWrites: frames[i].vramWriteCount,
        nametableWrites: frames[i].nametableWriteCount,
        paletteWrites: frames[i].paletteWriteCount,
      });
    }
  }
  const hudRuns = buildRuns(frames, (f) => `${f.hudRow3}|${f.hudRow4}`);
  const hudChanges = [];
  for (const r of hudRuns) hudChanges.push({ startFrame: r.startFrame, endFrame: r.endFrame, frames: r.frames, row3: r.key.split('|')[0], row4: r.key.slice(r.key.indexOf('|') + 1) });
  const vramWritesByPhase = {};
  const paletteWritesByPhase = {};
  const nametableWritesByPhase = {};
  const nametableChangesByPhase = {};
  const phaseOf = (f) => traceByNumber.get(f.frame).phase;
  for (const f of frames) {
    const ph = phaseOf(f);
    const w = vramWritesByPhase[ph] || (vramWritesByPhase[ph] = { frames: 0, vramWrites: 0, paletteWrites: 0, nametableWrites: 0 });
    w.frames++;
    w.vramWrites += f.vramWriteCount;
    w.paletteWrites += f.paletteWriteCount;
    w.nametableWrites += f.nametableWriteCount;
    paletteWritesByPhase[ph] = (paletteWritesByPhase[ph] || 0) + f.paletteWriteCount;
    nametableWritesByPhase[ph] = (nametableWritesByPhase[ph] || 0) + f.nametableWriteCount;
  }
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].vramSha256 !== frames[i - 1].vramSha256) {
      const ph = phaseOf(frames[i]);
      nametableChangesByPhase[ph] = (nametableChangesByPhase[ph] || 0) + 1;
    }
  }
  const midFrameRuns = [];
  {
    let cur = null;
    for (const f of frames) {
      if (f.midFrameWriteCount > 0) {
        if (!cur) { cur = { startFrame: f.frame, endFrame: f.frame }; midFrameRuns.push(cur); }
        else cur.endFrame = f.frame;
      } else cur = null;
    }
  }
  const midFrameControlRuns = [];
  {
    let cur = null;
    for (const f of frames) {
      if (f.midFrameControlWriteCount > 0) {
        if (!cur) { cur = { startFrame: f.frame, endFrame: f.frame }; midFrameControlRuns.push(cur); }
        else cur.endFrame = f.frame;
      } else cur = null;
    }
  }
  const gameplaySplitFrames = frames.filter((f) => f.splitScanline === 94 && f.midFrameControlWriteCount > 0).length;
  const totalVramWrites = frames.reduce((n, f) => n + f.vramWriteCount, 0);
  const totalPaletteWrites = frames.reduce((n, f) => n + f.paletteWriteCount, 0);
  const totalNametableWrites = frames.reduce((n, f) => n + f.nametableWriteCount, 0);
  const scroll = {
    uniqueScrollStates: Array.from(uniqueScroll.values()).sort((a, b) => a.firstFrame - b.firstFrame),
    scrollChangeFrames: traceFrames.slice(1).filter((f) => f.changes.scroll).length,
    midFrameSplits: {
      frameCount: splitFrames.length,
      splitScanlineHistogram: splitHist,
      firstFrame: splitFrames.length ? splitFrames[0].frame : null,
      lastFrame: splitFrames.length ? splitFrames[splitFrames.length - 1].frame : null,
      examples: splitFrames.slice(0, 12).map((f) => ({ frame: f.frame, scanline: f.splitScanline, controlWrites: f.midFrameControlWriteCount, ops: f.midFrameOps })),
      controlWriteFrames: frames.filter((f) => f.midFrameControlWriteCount > 0).length,
      gameplaySplitFramesAtScanline94: gameplaySplitFrames,
      activeRuns: midFrameRuns,
      controlRuns: midFrameControlRuns,
      note: 'Visible-scanline PPU register writes captured by wrapping PPU.cpuWrite; gameplay uses a top-HUD sprite-0 split at scanline 94 (writes $2005/$2005/$2000) plus vblank scroll reset; frames 5104/5138/5139 are transition setup writes, not gameplay split.',
    },
    sprite0Hit: {
      frameCount: sprite0Frames.length,
      scanlineHistogram: sprite0Hist,
      firstFrame: sprite0Frames.length ? sprite0Frames[0].frame : null,
      lastFrame: sprite0Frames.length ? sprite0Frames[sprite0Frames.length - 1].frame : null,
      firstScanline: sprite0Frames.length ? sprite0Frames[0].sprite0HitScanline : null,
      lastScanline: sprite0Frames.length ? sprite0Frames[sprite0Frames.length - 1].sprite0HitScanline : null,
      firstDot: sprite0Frames.length ? sprite0Frames[0].sprite0HitDot : null,
      note: 'Detected when a $2002 read observed bit6 set on a visible scanline (<240).',
    },
  };
  const vram = {
    distinctVramHashes: vramRuns.length,
    vramRuns: vramRuns.length,
    totalVramWrites,
    totalPaletteWrites,
    totalNametableWrites,
    nametableChangeFrames: nametableChanges.length,
    nametableChanges: nametableChanges.slice(0, 80),
    nametableChangesByPhase,
    vramWritesByPhase,
    paletteWritesByPhase,
    nametableWritesByPhase,
    hudRuns: hudChanges.length,
    hudChanges,
    note: 'Nametable ($2007 non-palette) writes change CIRAM; gameplay updates include HUD/timer digit tiles and dynamic background tiles (e.g., 2035 writes 33 tiles around $2243..$2346). HUD row3/row4 visible text is tracked separately under hud.',
  };
  const hud = {
    runs: hudChanges.length,
    changes: hudChanges,
    minRunFrames: Math.min(...hudChanges.map((h) => h.frames)),
    maxRunFrames: Math.max(...hudChanges.map((h) => h.frames)),
    note: 'Visible row3/row4 text decoded with current scroll t; row3 shows the HUD timer/digit string, row4 shows POINTS/opponent card label.',
  };

  /* CHR */
  const chrRuns = buildRuns(frames, (f) => `${f.chr.fd0},${f.chr.fe0},${f.chr.fd1},${f.chr.fe1},${f.chr.latch0},${f.chr.latch1}`);
  const chrRegisterRuns = chrRuns.map((r) => {
    const parts = r.key.split(',').map(Number);
    const startRec = frameByNumber.get(r.startFrame);
    return {
      startFrame: r.startFrame,
      endFrame: r.endFrame,
      frames: r.frames,
      fd0: parts[0],
      fe0: parts[1],
      fd1: parts[2],
      fe1: parts[3],
      latch0: parts[4],
      latch1: parts[5],
      effectiveLower: startRec.chr.effectiveLower,
      effectiveUpper: startRec.chr.effectiveUpper,
    };
  });
  const chrSwitchFrames = frames.filter((f) => f.chr.bankSwitchCount > 0).map((f) => ({
    frame: f.frame,
    bankSwitchCount: f.chr.bankSwitchCount,
    writeCounts: f.chr.writeCounts,
    after: { fd0: f.chr.fd0, fe0: f.chr.fe0, fd1: f.chr.fd1, fe1: f.chr.fe1 },
  }));
  const chrWritesByRegister = { B000: 0, C000: 0, D000: 0, E000: 0 };
  for (const f of frames) {
    const wc = f.chr.writeCounts;
    chrWritesByRegister.B000 += wc[0];
    chrWritesByRegister.C000 += wc[1];
    chrWritesByRegister.D000 += wc[2];
    chrWritesByRegister.E000 += wc[3];
  }
  const chrKeyActivity = (rawCapture.keyFrames || [])
    .filter((k) => k.latchActivity)
    .map((k) => ({
      frame: k.frame,
      transitionCount: k.latchActivity.transitionCount,
      reads: k.latchActivity.reads,
      lowerReads: k.latchActivity.lowerReads,
      upperReads: k.latchActivity.upperReads,
      lowerBanks: k.latchActivity.lowerBanks,
      upperBanks: k.latchActivity.upperBanks,
      final: k.latchActivity.final,
    }));
  const chr = {
    registerStateRuns: chrRegisterRuns,
    bankValueChangeFrames: traceFrames.slice(1).filter((f) => f.changes.chr).map((f) => f.frame),
    bankValueChangeFrameCount: traceFrames.slice(1).filter((f) => f.changes.chr).length,
    bankRegisterWriteFrames: chrSwitchFrames.length,
    totalBankRegisterWrites: chrWritesByRegister.B000 + chrWritesByRegister.C000 + chrWritesByRegister.D000 + chrWritesByRegister.E000,
    writesByRegister: chrWritesByRegister,
    switchFrames: chrSwitchFrames,
    keyFrameLatchActivity: chrKeyActivity,
    note: 'bankSwitchCount counts MMC2 $B000/$C000/$D000/$E000 register writes during the frame; effective banks also change when nametable/sprite $FD/$FE fetches move the latches (counted per key frame via attachChrLatchTracker).',
  };

  /* Key RAM */
  const fieldStats = KEY_RAM_FIELDS.map((f) => {
    const key = ramKey(f.addr);
    const values = frames.map((fr) => fr.keyRam[key]);
    const distinct = Array.from(new Set(values)).sort((a, b) => a - b);
    let changes = 0;
    for (let i = 1; i < values.length; i++) if (values[i] !== values[i - 1]) changes++;
    return {
      addr: `$${f.addr.toString(16).toUpperCase().padStart(4, '0')}`,
      key,
      name: f.name,
      label: f.label,
      confidence: f.confidence,
      distinctCount: distinct.length,
      distinctValues: distinct.length <= 32 ? distinct : null,
      changeCount: changes,
      min: Math.min(...values),
      max: Math.max(...values),
      firstValue: values[0],
      lastValue: values[values.length - 1],
    };
  });
  const stateSegments = {
    '00': valueSegments(frames, (f) => f.keyRam['00']),
    '50': valueSegments(frames, (f) => f.keyRam['50']),
    '90': valueSegments(frames, (f) => f.keyRam['90']),
  };
  const keyRam = {
    fields: rawCapture.ramFields,
    fieldStats,
    stateSegments,
    joeAttackSegments,
    macHitSegments: macHitSegments.map((h) => ({
      startFrame: h.startFrame,
      endFrame: h.endFrame,
      values: Array.from(h.values).sort((a, b) => a - b),
      frames: h.frames,
    })),
    notes: [
      'Only observed/documented fields are labelled; exact semantics of $51/$91/$92/$93/$03C1/$03C3/$03C4 remain HYPOTHESIS.',
      'Score BCD digits $03E8-$03ED stay zero in this no-player-hit run; clock/HUD digits are $030B-$030E / visible row3.',
    ],
  };

  /* Behind-BG probes at key frames */
  const keyFrameSummaries = [];
  for (const k of rawCapture.keyFrames || []) {
    const rec = frameByNumber.get(k.frame);
    if (!rec) continue;
    keyFrameSummaries.push({
      frame: k.frame,
      sha256: k.sha256,
      nonBlankPixels: rec.nonBlankPixels,
      labels: k.labels,
      reasons: k.reasons,
      pngFile: k.pngFile,
      stateFile: k.stateFile,
      latticeTracked: k.latticeTracked,
      behindBg: k.behindBg || null,
      oamActiveCount: rec.oamActiveCount,
      paletteUniqueColors: rec.paletteUniqueColors,
      spriteCellCount: rec.spriteCellIds.length,
      chr: { effectiveLower: rec.chr.effectiveLower, effectiveUpper: rec.chr.effectiveUpper, fd0: rec.chr.fd0, fe0: rec.chr.fe0, fd1: rec.chr.fd1, fe1: rec.chr.fe1, latch0: rec.chr.latch0, latch1: rec.chr.latch1 },
    });
  }
  const behindBgStats = keyFrameSummaries
    .filter((k) => k.behindBg)
    .map((k) => ({
      frame: k.frame,
      sha256: k.sha256,
      ...k.behindBg,
    }));

  /* Static correspondence */
  const staticCorrespondence = rawCapture.staticCorrespondence || null;

  /* Artifacts */
  const catalog = {
    schema: GAMEPLAY_CATALOG_SCHEMA,
    generator: GAMEPLAY_GENERATOR,
    provisional: rawCapture.provisional,
    calibration: rawCapture.calibration,
    runtime: rawCapture.runtime,
    rom: rawCapture.rom,
    scenario: rawCapture.scenario,
    capture: {
      start: rawCapture.capture.start,
      end: rawCapture.capture.end,
      step: rawCapture.capture.step,
      frameCount: frames.length,
      framesStart: first ? first.frame : null,
      framesEnd: last ? last.frame : null,
      inputsSource: rawCapture.capture.inputsSource,
      inputTimeline: rawCapture.capture.inputTimeline,
      explicitKeyFrames: rawCapture.capture.explicitKeyFrames,
    },
    lockedGolden: {
      ...lockedGolden,
      note: 'Milestone hashes are PROVISIONAL reference-harness values (harness-v1), not externally calibrated.',
    },
    milestones,
    phases,
    events,
    keyFrames: keyFrameSummaries,
    cadence,
    oam,
    sprites,
    palette,
    scroll,
    vram,
    hud,
    chr,
    keyRam,
    behindBgStats,
    staticCorrespondence,
    artifacts: {
      capture: 'capture.json',
      trace: 'trace.json',
      catalog: 'catalog.json',
      report: 'report.md',
      frames: 'frames/frame-<NNNN>.png',
      states: 'states/frame-<NNNN>.json',
    },
  };
  return catalog;
}

function formatTraceJson(trace) {
  const { frames, ...meta } = trace;
  const head = JSON.stringify(meta, null, 2);
  const headBody = head.slice(0, -2); // strip trailing \n}
  const lines = frames.map((f) => `    ${JSON.stringify(f)}`);
  return `${headBody},\n  "frames": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

function formatCaptureJson(capture) {
  const { frames, ...meta } = capture;
  const head = JSON.stringify(meta, null, 2);
  const headBody = head.slice(0, -2);
  const lines = frames.map((f) => `    ${JSON.stringify(f)}`);
  return `${headBody},\n  "frames": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

function fmtHex(v, width = 2) {
  return `$${(v & 0xffff).toString(16).toUpperCase().padStart(width, '0')}`;
}

function buildReport(trace, catalog) {
  const out = [];
  const md = (s = '') => out.push(s);
  md(`# Punch-Out!! Glass Joe gameplay trace report`);
  md();
  md(`> **PROVISIONAL**: reference-harness \`${catalog.runtime}\` values; not externally calibrated. Generated by \`${GAMEPLAY_GENERATOR}\`.`);
  md();
  md(`- Scenario: \`${catalog.scenario.name}\` (${catalog.scenario.description})`);
  md(`- Capture window: frames ${catalog.capture.framesStart}..${catalog.capture.framesEnd}, step ${catalog.capture.step}, ${catalog.capture.frameCount} captured frames`);
  md(`- Input timeline source: \`${catalog.capture.inputsSource}\``);
  md(`- ROM SHA-256: \`${catalog.rom.sha256}\` (mapper ${catalog.rom.mapper}, PRG ${catalog.rom.prgBanks} banks, CHR ${catalog.rom.chrBanks} banks)`);
  md();
  md(`## Locked milestone verification (${catalog.lockedGolden.goldenSet || 'n/a'})`);
  md();
  if (!catalog.lockedGolden.applicable) {
    md(`Not applicable (custom input timeline or scenario without locked goldens).`);
  } else {
    md(`Checked: **${catalog.lockedGolden.checked}**, passed: **${catalog.lockedGolden.passed}**, failed: **${catalog.lockedGolden.failed}** => **${catalog.lockedGolden.ok ? 'OK' : 'FAIL'}**`);
    md();
    md(`| Frame | Label | SHA-256 (RGB24) | Non-blank px | Golden match | PNG |`);
    md(`| ---: | --- | --- | ---: | --- | --- |`);
    for (const m of catalog.milestones) {
      const ok = m.golden ? (m.golden.ok ? 'OK' : 'FAIL') : '-';
      md(`| ${m.frame} | \`${m.label}\` | \`${m.sha256}\` | ${m.nonBlankPixels} | ${ok} | ${m.pngFile ? `\`${m.pngFile}\`` : '-'} |`);
    }
  }
  md();
  md(`## Phases`);
  md();
  md(`| Phase | Frames | Frames captured | Start SHA-256 | End SHA-256 | Description |`);
  md(`| --- | --- | ---: | --- | --- | --- |`);
  for (const p of catalog.phases) {
    md(`| \`${p.name}\` | ${p.startFrame}..${p.endFrame} | ${p.frameCount} | \`${p.startSha256.slice(0, 16)}...\` | \`${p.endSha256.slice(0, 16)}...\` | ${p.description} |`);
  }
  md();
  const importantEvents = catalog.events.filter((e) => e.type !== 'controller_input');
  md(`## Key events`);
  md();
  md(`| Frame | Type | Label | SHA-256 (RGB24) |`);
  md(`| ---: | --- | --- | --- |`);
  for (const e of importantEvents.slice(0, 120)) {
    md(`| ${e.frame} | \`${e.type}\` | ${String(e.label).replace(/\|/g, '/')} | \`${e.sha256 || ''}\` |`);
  }
  md();
  md(`## Animation cadence`);
  md();
  md(`- Captured frames: ${catalog.cadence.frames}`);
  md(`- Unique screen RGB hashes: ${catalog.cadence.uniqueScreenHashes}`);
  md(`- Screen hash changes: ${catalog.cadence.screenHashChanges}; holds: ${catalog.cadence.screenHashHolds}; screen runs: ${catalog.cadence.screenHashRuns}`);
  md(`- OAM config runs: ${catalog.cadence.oamConfigRuns}; palette runs: ${catalog.cadence.paletteRuns}; CHR state runs: ${catalog.cadence.chrStateRuns}; nametable runs: ${catalog.cadence.nametableRuns}`);
  md(`- Change frames by field: \`${JSON.stringify(catalog.cadence.changesByField)}\``);
  md(`- Hold-length histogram: \`${JSON.stringify(catalog.cadence.holdLengthHistogram)}\``);
  md(`- Longest holds:`);
  for (const h of catalog.cadence.longestHolds.slice(0, 6)) {
    md(`  - ${h.startFrame}..${h.endFrame} (${h.frames} frames) \`${h.sha256}\``);
  }
  md();
  md(`## OAM / sprites`);
  md();
  md(`- Distinct OAM configurations: ${catalog.oam.distinctOamConfigs}; active sprite count histogram: \`${JSON.stringify(catalog.oam.activeSpriteCountHistogram)}\``);
  md(`- Sprite height modes: ${catalog.oam.spriteHeightModes.join(', ')}; PPUCTRL values: ${catalog.oam.ppuCtrlValues.map((v) => fmtHex(v)).join(', ')}; PPUMASK values: ${catalog.oam.ppuMaskValues.map((v) => fmtHex(v)).join(', ')}`);
  md(`- Attribute totals over frames: flipH=${catalog.oam.attributeTotals.flipH}, flipV=${catalog.oam.attributeTotals.flipV}, priority=${catalog.oam.attributeTotals.priority}, palette=[${catalog.oam.attributeTotals.palette.join(', ')}]`);
  md(`- Frames with flipH=${catalog.oam.framesWithFlipH}, flipV=${catalog.oam.framesWithFlipV}, priority=${catalog.oam.framesWithPriority}`);
  md(`- Left-8 clipping: showBgLeft8 frames=${catalog.oam.left8Clipping.showBgLeft8Frames}, showSpritesLeft8 frames=${catalog.oam.left8Clipping.showSpritesLeft8Frames}, bg disabled frames=${catalog.oam.left8Clipping.left8BgDisabledFrames}, sprite disabled frames=${catalog.oam.left8Clipping.left8SpritesDisabledFrames}`);
  const tileList = catalog.sprites.uniqueSpriteTileIds.values.map((v) => fmtHex(v));
  md(`- Unique active OAM tile IDs: ${catalog.sprites.uniqueSpriteTileIds.count} (${tileList.slice(0, 48).join(', ')}${tileList.length > 48 ? ', ...' : ''})`);
  md(`- Unique rendered sprite pattern cells: ${catalog.sprites.uniquePatternCells.total} (non-blank ${catalog.sprites.uniquePatternCells.nonBlank}, blank ${catalog.sprites.uniquePatternCells.blank})`);
  const atlas = catalog.sprites.uniquePatternCells.atlas;
  md(`- Atlas: ${atlas.columns}x${atlas.rows} cells (${atlas.widthPx}x${atlas.heightPx} px; pow2 ${atlas.powerOfTwoWidthPx}x${atlas.powerOfTwoHeightPx} px), format ${atlas.format}`);
  md();
  md(`## Palette / fade`);
  md();
  md(`- Unique palette states: ${catalog.palette.uniquePalettes}; palette change frames: ${catalog.palette.paletteChangeFrames}; palette runs: ${catalog.palette.paletteRuns}`);
  const firstPal = catalog.palette.paletteSets[0];
  if (firstPal) {
    md(`- Base palette (first seen ${firstPal.firstFrame}): BG \`${firstPal.bgHex}\`, sprite \`${firstPal.spriteHex}\`, unique NES colors ${firstPal.uniqueColors}`);
  }
  if (catalog.palette.fadeSteps.length) {
    md(`- Fade palette steps after KO: ${catalog.palette.fadeSteps.map((s) => `${s.frame}(nonblank=${s.nonBlankPixels}, black=${s.black})`).join(', ')}`);
  }
  md();
  md(`## Scroll / splits / nametable / HUD`);
  md();
  const sc = catalog.scroll;
  md(`- Unique scroll states (t/v/fineX): ${sc.uniqueScrollStates.length}; scroll change frames: ${sc.scrollChangeFrames}`);
  for (const s of sc.uniqueScrollStates.slice(0, 8)) {
    md(`  - t=${fmtHex(s.ppuT, 3)} v=${fmtHex(s.ppuV, 3)} fineX=${s.fineX} scrollX=${s.scrollX} scrollY=${s.scrollY} ntX=${s.nametableX} ntY=${s.nametableY} frames ${s.firstFrame}..${s.lastFrame} (${s.frames})`);
  }
  md(`- Mid-frame PPU writes on visible scanlines: ${sc.midFrameSplits.frameCount} frames; split scanlines \`${JSON.stringify(sc.midFrameSplits.splitScanlineHistogram)}\``);
  for (const ex of sc.midFrameSplits.examples.slice(0, 5)) {
    md(`  - frame ${ex.frame} line ${ex.scanline}: \`${ex.ops}\``);
  }
  md(`- Sprite-0 hit observed on $2002 reads (visible scanlines): ${sc.sprite0Hit.frameCount} frames; scanlines \`${JSON.stringify(sc.sprite0Hit.scanlineHistogram)}\`; first at frame ${sc.sprite0Hit.firstFrame} line ${sc.sprite0Hit.firstScanline} dot ${sc.sprite0Hit.firstDot}`);
  md(`- VRAM: distinct hashes ${catalog.vram.distinctVramHashes}; nametable change frames ${catalog.vram.nametableChangeFrames}; total $2007 writes (VRAM=${catalog.vram.totalVramWrites}, palette=${catalog.vram.totalPaletteWrites}, nametable-mapped=${catalog.vram.totalNametableWrites})`);
  md(`- VRAM writes by phase: \`${JSON.stringify(catalog.vram.vramWritesByPhase)}\``);
  md(`- Nametable change frames by phase: \`${JSON.stringify(catalog.vram.nametableChangesByPhase)}\``);
  md(`- Visible HUD row3/row4 runs: ${catalog.hud.runs} (run length min=${catalog.hud.minRunFrames}, max=${catalog.hud.maxRunFrames}); first ${Math.min(8, catalog.hud.changes.length)}:`);
  for (const h of catalog.hud.changes.slice(0, 8)) {
    md(`  - ${h.startFrame}..${h.endFrame} (${h.frames}): row3=\`${h.row3}\` row4=\`${h.row4}\``);
  }
  md();
  md(`## CHR / MMC2`);
  md();
  md(`- Bank register state runs: ${catalog.chr.registerStateRuns.length}; bank value change frames: ${catalog.chr.bankValueChangeFrameCount}; $B000/$C000/$D000/$E000 register writes: ${JSON.stringify(catalog.chr.writesByRegister)}`);
  for (const r of catalog.chr.registerStateRuns.slice(0, 40)) {
    md(`  - ${r.startFrame}..${r.endFrame}: FD0=${r.fd0} FE0=${r.fe0} FD1=${r.fd1} FE1=${r.fe1} latches=${r.latch0 === 0xfe ? 'FE' : 'FD'}/${r.latch1 === 0xfe ? 'FE' : 'FD'} effective=${r.effectiveLower}/${r.effectiveUpper}`);
  }
  if (catalog.chr.switchFrames.length) {
    md(`- Register write frames: ${catalog.chr.switchFrames.slice(0, 20).map((s) => `${s.frame}:${s.bankSwitchCount}`).join(', ')}${catalog.chr.switchFrames.length > 20 ? ' …' : ''}`);
  }
  if (catalog.chr.keyFrameLatchActivity.length) {
    md(`- Key-frame latch activity (transitions/reads): ${catalog.chr.keyFrameLatchActivity.slice(0, 12).map((k) => `${k.frame}:${k.transitionCount}/${k.reads}`).join(', ')}`);
  }
  md();
  md(`## Key RAM fields / state segments`);
  md();
  md(`| Addr | Key | Label | Distinct | Changes | First -> Last |`);
  md(`| --- | --- | --- | ---: | ---: | --- |`);
  for (const f of catalog.keyRam.fieldStats) {
    md(`| \`${f.addr}\` | \`${f.key}\` | ${f.label} | ${f.distinctCount} | ${f.changeCount} | ${f.firstValue} -> ${f.lastValue} |`);
  }
  md();
  md(`- Glass Joe attack segments ($90 in {\\$15,\\$16}): ${catalog.keyRam.joeAttackSegments.map((a) => `${a.startFrame}..${a.endFrame}${a.contactFrame !== null ? ` contact ${a.contactFrame}` : ''}`).join(', ') || 'none'}`);
  md(`- Little Mac hit segments: ${catalog.keyRam.macHitSegments.map((h) => `${h.startFrame}..${h.endFrame} (${h.values.map((v) => fmtHex(v)).join(',')})`).join(', ') || 'none'}`);
  md();
  md(`## Behind-BG sprite pixel probes (key frames)`);
  md();
  if (!catalog.behindBgStats.length) {
    md(`No key frames probed.`);
  } else {
    md(`| Frame | Pixels | BG opaque | Sprite opaque | Priority | Hidden behind BG | Priority visible | Front visible | Sprite visible | Rendering disabled px |`);
    md(`| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
    for (const b of catalog.behindBgStats) {
      md(`| ${b.frame} | ${b.pixels} | ${b.bgOpaquePixels} | ${b.spriteOpaquePixels} | ${b.spritePriorityPixels} | ${b.spriteBehindBgPixels} | ${b.spritePriorityVisiblePixels} | ${b.spriteFrontVisiblePixels} | ${b.spriteVisiblePixels} | ${b.renderingDisabledPixels} |`);
    }
  }
  md();
  md(`## Static correspondence`);
  md();
  if (catalog.staticCorrespondence) {
    const s = catalog.staticCorrespondence;
    md(`- Scene record \`$06E0-$06EF\` at frame ${s.sceneRecord.keyFrame}: \`${s.sceneRecord.ramHex || 'n/a'}\`; bank9 pointer \`${s.sceneRecord.bank9Pointer || 'n/a'}\`; matches bank9 record0: **${s.sceneRecord.matchesBank9Record0}**`);
    md(`- Dynamic bank/index at frame ${s.dynamicBank.keyFrame}: \`$02=${s.dynamicBank.ram02}\`, \`$03=${s.dynamicBank.ram03}\`; bank0 record0 words: \`${JSON.stringify(s.dynamicBank.bank0Record0Words)}\`; selected bank0 word0 base table \`${s.dynamicBank.c890BaseTablePointer}\``);
    md(`- Param block \`$05A0-$05FF\` match bank0 \`$9316\`: **${s.paramBlock.matchesBank0ParamBlock}**`);
  }
  md();
  md(`## Limitations`);
  md();
  md(`- Reference harness output is PROVISIONAL; hashes are not calibrated against an external NES emulator.`);
  md(`- Pattern cells are decoded from the PPU's actual sprite preparation (canonical unflipped 2bpp tiles), not by re-fetching CHR from arbitrary bank registers; blank FD/FE marker cells are counted as blank cells.`);
  md(`- Sprite pattern cells for partially off-screen sprites are zero-filled for missing rows; in this run sprite height is 8x8.`);
  md(`- Key-RAM semantics marked HYPOTHESIS are not proven; $03C1/$03C3/$03C4 late-bout fields are candidate health/KO counters.`);
  md(`- Audio is not captured (traceApu false); see audio tooling for APU events.`);
  md();
  return out.join('\n') + '\n';
}

export function analyzeCapture(rawCapture) {
  const trace = buildTrace(rawCapture);
  const catalog = buildCatalog(rawCapture, trace);
  const report = buildReport(trace, catalog);
  return { trace, catalog, report };
}

/* ------------------------------------------------------------------------- */
/* Deterministic output writing / containment                                */
/* ------------------------------------------------------------------------- */

export function resolveOutDir(outOption) {
  const root = path.resolve(DEFAULT_OUT_ROOT);
  const dir = outOption ? (path.isAbsolute(outOption) ? path.resolve(outOption) : path.resolve(process.cwd(), outOption)) : root;
  const rel = path.relative(root, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`output path "${dir}" escapes required output root ${root}`);
  }
  return dir;
}

export function assertOutputContained(dir) {
  const root = path.resolve(DEFAULT_OUT_ROOT);
  const resolved = path.resolve(dir);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`output path "${resolved}" escapes required output root ${root}`);
  }
  return resolved;
}

export function writeGameplayOutputs(result, options = {}) {
  const outDir = resolveOutDir(options.out);
  fs.mkdirSync(outDir, { recursive: true });
  const summaryOnly = !!options.summaryOnly;
  const written = [];
  let analysis;
  if (result.rawCapture && result.trace && result.catalog && result.report) {
    analysis = { trace: result.trace, catalog: result.catalog, report: result.report };
  } else {
    analysis = analyzeCapture(result.rawCapture);
  }

  // Remove only our known generated artifacts to keep reruns deterministic.
  const framesDir = path.join(outDir, 'frames');
  const statesDir = path.join(outDir, 'states');
  fs.rmSync(framesDir, { recursive: true, force: true });
  fs.rmSync(statesDir, { recursive: true, force: true });
  for (const name of ['capture.json', 'trace.json', 'catalog.json', 'report.md']) {
    fs.rmSync(path.join(outDir, name), { force: true });
  }

  if (!summaryOnly && result.rawCapture) {
    fs.mkdirSync(framesDir, { recursive: true });
    for (const frame of Array.from(result.pngBuffers.keys()).sort((a, b) => a - b)) {
      const rel = `frames/frame-${String(frame).padStart(4, '0')}.png`;
      fs.writeFileSync(path.join(outDir, rel), result.pngBuffers.get(frame));
      written.push(rel);
    }
    fs.mkdirSync(statesDir, { recursive: true });
    for (const frame of Array.from(result.stateSnapshots.keys()).sort((a, b) => a - b)) {
      const rel = `states/frame-${String(frame).padStart(4, '0')}.json`;
      fs.writeFileSync(path.join(outDir, rel), JSON.stringify(result.stateSnapshots.get(frame), null, 2) + '\n');
      written.push(rel);
    }
    fs.writeFileSync(path.join(outDir, 'capture.json'), formatCaptureJson(result.rawCapture));
    written.push('capture.json');
    fs.writeFileSync(path.join(outDir, 'trace.json'), formatTraceJson(analysis.trace));
    written.push('trace.json');
  }
  fs.writeFileSync(path.join(outDir, 'catalog.json'), JSON.stringify(analysis.catalog, null, 2) + '\n');
  written.push('catalog.json');
  fs.writeFileSync(path.join(outDir, 'report.md'), analysis.report);
  written.push('report.md');
  return { outDir, written, trace: analysis.trace, catalog: analysis.catalog, report: analysis.report };
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

const HELP = `Punch-Out!! deterministic gameplay trace/catalog capture (Glass Joe)

Usage:
  node tools/punchout/gameplay-capture.mjs [options]
  node tools/punchout/gameplay-capture.mjs --analyze [DIR|capture.json] [--out DIR]

Replays the real reference-NES controller timeline (default scenario glass_joe,
no RAM patches) over a bounded frame window and writes:
  <out>/capture.json   raw per-frame state + sprite pattern-cell dictionary
  <out>/trace.json     compact per-frame trace with change flags
  <out>/catalog.json   analysis metrics (phases, events, cadence, atlas, ...)
  <out>/report.md      human-readable report
  <out>/frames/*.png   key-frame renders
  <out>/states/*.json  key-frame state dumps

Options:
  --start N            First frame (default: ${DEFAULT_START} for glass_joe)
  --end N              Last frame, inclusive (default: ${DEFAULT_END} for glass_joe;
                       may extend past scenario.frames using the same timeline)
  --step N             Sample every Nth frame (default: ${DEFAULT_STEP}; key frames are always captured)
  --scenario NAME      Scenario timeline/inputs to reuse (default: ${DEFAULT_SCENARIO})
  --input FILE         Controller input script (JSON or text) overriding scenario inputs
  --rom PATH           iNES ROM path (default: Punch-Out!! Rev 1 source ROM)
  --key-frames LIST    Extra milestone frames for PNG/state/behind-BG/latch probes
                       (comma/space list or a-b ranges); scenario milestones in range are automatic
  --png-frames LIST    Capture PNGs only for these frames (default: all key frames)
  --out DIR            Output directory; must be inside punchout-assets/analysis/gameplay/
  --summary-only       Write catalog.json + report.md only (no capture/trace/PNG/states)
  --analyze [PATH]     Analyze an existing capture.json (or its directory) without replay,
                       writing trace.json + catalog.json + report.md; no replay
  --help, -h           Show this help and exit

Output containment: --out must resolve to punchout-assets/analysis/gameplay or a
subdirectory of it; any path escaping that root is rejected. All generated
outputs are git-ignored and must not be linked from tracked Markdown docs.`;

export function parseCliArgs(argv) {
  const opts = {
    start: null,
    end: null,
    step: null,
    scenario: DEFAULT_SCENARIO,
    input: null,
    out: null,
    rom: null,
    keyFrames: null,
    pngFrames: null,
    summaryOnly: false,
    analyze: null,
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
      case '--start':
        opts.start = parseNonNegativeInt(need(), '--start');
        break;
      case '--end':
        opts.end = parseNonNegativeInt(need(), '--end');
        break;
      case '--step':
        opts.step = parseNonNegativeInt(need(), '--step');
        if (opts.step < 1) throw new Error('--step must be >= 1');
        break;
      case '--scenario':
        opts.scenario = need();
        break;
      case '--input':
        opts.input = need();
        break;
      case '--out':
        opts.out = need();
        break;
      case '--rom':
        opts.rom = need();
        break;
      case '--key-frames':
        opts.keyFrames = parseFrameList(need(), '--key-frames');
        break;
      case '--png-frames':
        opts.pngFrames = parseFrameList(need(), '--png-frames');
        break;
      case '--summary-only':
        opts.summaryOnly = true;
        break;
      case '--analyze': {
        // Optional value: a following token that is not an option is the path.
        if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
          opts.analyze = args[++i];
        } else {
          opts.analyze = '';
        }
        break;
      }
      default:
        throw new Error(`unknown option "${arg}"`);
    }
  }
  return opts;
}

function resolveAnalyzeInput(opts) {
  const raw = opts.analyze;
  let target;
  if (!raw) {
    target = opts.out ? resolveOutDir(opts.out) : path.resolve(DEFAULT_OUT_ROOT);
  } else {
    target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(process.cwd(), raw);
  }
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`--analyze path not found: ${target}`);
  }
  let capturePath;
  let outDir;
  if (stat.isDirectory()) {
    capturePath = path.join(target, 'capture.json');
    outDir = target;
  } else {
    capturePath = target;
    outDir = path.dirname(target);
  }
  if (!fs.existsSync(capturePath)) throw new Error(`--analyze capture file not found: ${capturePath}`);
  resolveOutDir(outDir); // containment check
  return { capturePath, outDir };
}

function printSummary(result, written, opts) {
  const catalog = written.catalog;
  console.log('punchout-gameplay-capture');
  console.log(`scenario: ${catalog.scenario.name} window: ${catalog.capture.framesStart}..${catalog.capture.framesEnd} step=${catalog.capture.step} frames=${catalog.capture.frameCount}`);
  if (catalog.lockedGolden.applicable) {
    console.log(`locked milestones: ${catalog.lockedGolden.passed}/${catalog.lockedGolden.checked} matched harness-v1 goldens (${catalog.lockedGolden.ok ? 'OK' : 'FAIL'})`);
  } else {
    console.log('locked milestones: not applicable');
  }
  console.log(`phases: ${catalog.phases.map((p) => `${p.name}[${p.startFrame}..${p.endFrame}]`).join(', ')}`);
  console.log(`screen hashes: ${catalog.cadence.uniqueScreenHashes} unique, ${catalog.cadence.screenHashChanges} changes`);
  console.log(`sprites: tiles=${catalog.sprites.uniqueSpriteTileIds.count} cells=${catalog.sprites.uniquePatternCells.total} (nonblank=${catalog.sprites.uniquePatternCells.nonBlank}) atlas=${catalog.sprites.uniquePatternCells.atlas.widthPx}x${catalog.sprites.uniquePatternCells.atlas.heightPx}`);
  console.log(`oam: configs=${catalog.oam.distinctOamConfigs} heights=${catalog.oam.spriteHeightModes.join('/')} flipH=${catalog.oam.framesWithFlipH} flipV=${catalog.oam.framesWithFlipV} priorityFrames=${catalog.oam.framesWithPriority}`);
  console.log(`palettes: unique=${catalog.palette.uniquePalettes} fadeSteps=${catalog.palette.fadeSteps.length}`);
  console.log(`chr: stateRuns=${catalog.chr.registerStateRuns.length} bankValueChanges=${catalog.chr.bankValueChangeFrameCount} registerWrites=${catalog.chr.totalBankRegisterWrites}`);
  console.log(`scroll: midFrameSplitFrames=${catalog.scroll.midFrameSplits.frameCount} sprite0HitFrames=${catalog.scroll.sprite0Hit.frameCount} nametableChanges=${catalog.vram.nametableChangeFrames}`);
  if (opts && opts.summaryOnly) console.log('summary-only: wrote catalog.json + report.md');
  else console.log(`wrote ${written.files.length} files to ${written.outDir}`);
  if (catalog.capture.framesEnd >= 5057 && catalog.capture.framesStart <= 5204) {
    const ko = catalog.events.find((e) => e.type === 'ko_trigger');
    const loss = catalog.events.find((e) => e.type === 'loss_screen_visible');
    const prompt = catalog.events.find((e) => e.type === 'loss_screen_update');
    console.log(`ko/loss: trigger=${ko ? ko.frame : 'n/a'} loss_visible=${loss ? loss.frame : 'n/a'} push_start=${prompt ? prompt.frame : 'n/a'}`);
  }
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`gameplay-capture: ${error.message}`);
    console.error('Run with --help for usage.');
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  try {
    if (opts.analyze !== null) {
      const { capturePath, outDir } = resolveAnalyzeInput(opts);
      const rawCapture = JSON.parse(fs.readFileSync(capturePath, 'utf8'));
      const analysis = analyzeCapture(rawCapture);
      fs.mkdirSync(outDir, { recursive: true });
      const written = [];
      fs.writeFileSync(path.join(outDir, 'trace.json'), formatTraceJson(analysis.trace));
      written.push('trace.json');
      fs.writeFileSync(path.join(outDir, 'catalog.json'), JSON.stringify(analysis.catalog, null, 2) + '\n');
      written.push('catalog.json');
      fs.writeFileSync(path.join(outDir, 'report.md'), analysis.report);
      written.push('report.md');
      console.log('punchout-gameplay-capture (analyze)');
      console.log(`analyzed ${capturePath}`);
      printSummary({ trace: analysis.trace, catalog: analysis.catalog, report: analysis.report }, { outDir, files: written, catalog: analysis.catalog }, opts);
      return;
    }
    const rom = loadRom(opts.rom || DEFAULT_ROM_PATH);
    const scenario = getScenario(opts.scenario);
    let actualStart = opts.start;
    let actualEnd = opts.end;
    if (actualStart === null) actualStart = scenario.name === DEFAULT_SCENARIO ? DEFAULT_START : 0;
    if (actualEnd === null) actualEnd = scenario.name === DEFAULT_SCENARIO ? DEFAULT_END : scenario.frames;
    const result = captureGameplay({
      rom,
      scenario: scenario.name,
      start: actualStart,
      end: actualEnd,
      step: opts.step === null ? DEFAULT_STEP : opts.step,
      inputFile: opts.input || undefined,
      keyFrames: opts.keyFrames || [],
      pngFrames: opts.pngFrames || null,
    });
    const analysis = analyzeCapture(result.rawCapture);
    const fullResult = { ...result, ...analysis };
    const written = writeGameplayOutputs(fullResult, { out: opts.out || null, summaryOnly: opts.summaryOnly });
    printSummary(fullResult, { outDir: written.outDir, files: written.written, catalog: analysis.catalog }, opts);
    if (analysis.catalog.lockedGolden.applicable && !analysis.catalog.lockedGolden.ok) {
      console.error('gameplay-capture: locked milestone mismatch');
      process.exit(1);
    }
  } catch (error) {
    console.error(`gameplay-capture: ${error.message}`);
    process.exit(1);
  }
}

const isCliEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  main();
}

export default {
  GAMEPLAY_CAPTURE_SCHEMA,
  GAMEPLAY_TRACE_SCHEMA,
  GAMEPLAY_CATALOG_SCHEMA,
  GAMEPLAY_GENERATOR,
  DEFAULT_SCENARIO,
  DEFAULT_START,
  DEFAULT_END,
  DEFAULT_STEP,
  DEFAULT_OUT_ROOT,
  KEY_RAM_FIELDS,
  parseFrameList,
  parseCliArgs,
  resolveOutDir,
  assertOutputContained,
  captureGameplay,
  analyzeCapture,
  writeGameplayOutputs,
};
