#!/usr/bin/env node
/* Stage 3 real-art Glass Joe arena/gameplay static-frame prototype:
 * Punch-Out!! Glass Joe scenario -> Bssembler (BSROM 1 + Bscript).
 *
 * Replays the locked `glass_joe` scenario controller timeline in the
 * deterministic reference harness (tools/punchout/refnes/nes.mjs, no RAM pokes
 * or state patches), captures the authentic PPU/MMC2 state at the start of the
 * PPU frame that renders the requested completed frame (default 2100,
 * glass_joe_idle_stance; 2066 player_control_punch is also a primary target),
 * decodes the frame with the reusable software PPU decoder from
 * tools/punchout/title-prototype.mjs, verifies the software reconstruction
 * against the reference RGB frame pixel-for-pixel, and bakes the frame into
 * BSROM 1 texture blocks + a generated Bscript program using only existing
 * Bssembler opcodes (ROMB/IPT16/TEXPOLY/SYN/JMP).
 *
 * Scene compositing differs from the title in two important ways:
 *   - The 4bpp BG block is COLOR-KEYED on NES BG color index 0 (transparent)
 *     and the universal backdrop (palette[0]) is painted by a tiny base block
 *     (black full-canvas clear + 256x240 backdrop rect) first.
 *   - Glass Joe / Little Mac / HUD sprites are behind-BG priority sprites
 *     (PPU attribute bit 5 set). They are drawn after the base fill and BEFORE
 *     the keyed BG block, exactly reproducing NES compositing: behind-priority
 *     sprites show only where BG color index 0 is transparent, and are covered
 *     where BG is opaque. Front-priority sprites (none in these frames) are
 *     drawn after the BG block.
 *
 * Mid-frame scroll/split writes (e.g. scanline 94 sprite-0 split scroll) are
 * resolved into the baked 256x240 BG/sprite layers at extraction time; the
 * static frame matches the reference pixels including the split. Dynamic
 * scrolling/animation is out of scope (see MD/game/PUNCHOUT_STAGE3_GLASS_JOE_PROTOTYPE.md).
 *
 * Reusable exports:
 *   captureGlassJoeFrameState()   real controller timeline replay + PPU state
 *   analyzeGlassJoeFrame()        composition / palette / priority measurements
 *   buildGlassJoeAssetData()      layers -> BSROM blocks, vertices, script, manifest
 *   reconstructGlassJoeFromAssets()  pure-JS twin of the TEXPOLY draw plan
 *   runLiveVerification()         isolated Chrome live pixel verification
 *
 * Node built-ins only. Never modifies engine/compiler source or the local
 * server. Generated outputs live under git-ignored punchout-assets/.
 *
 * Usage:
 *   node tools/punchout/glass-joe-prototype.mjs [--frame N] [--out DIR]
 *     [--url URL] [--scale N] [--assets-only] [--no-live] [--live]
 *     [--sample-ms N] [--json] [--help]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom } from './rom.mjs';
import { NES } from './refnes/nes.mjs';
import { NES_PALETTE_RGB } from './palette.mjs';
import {
  getScenario,
  parseInputSpec,
  applyInputsUpToFrame,
  timelineToSummary,
  GOLDENS,
} from './refnes/scenario.mjs';
import { encodePngRgba } from './png.mjs';
import {
  makeBsrom,
  parseBsrom,
  makeTextureBlock,
  parseTextureBlock,
  decodePpuFrame,
  compareRgb,
  topFrameFromCanvasRgb,
  compareCanvasToReference,
  dumpSelectedPatternTables,
} from './title-prototype.mjs';
import { openLiveHarness, findBrowserExecutable, sleep } from '../lib/live-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..', '..');

export const SCHEMA_ASSETS = 'punchout-glass-joe-prototype-assets';
export const SCHEMA_RESULTS = 'punchout-glass-joe-prototype-results';
export const VERSION = 1;
export const GENERATOR = 'tools/punchout/glass-joe-prototype.mjs';
export const SCENARIO_NAME = 'glass_joe';
export const DEFAULT_FRAME = 2100;
export const ALT_FRAME = 2066;
export const DEFAULT_OUT_DIR = path.join(ROOT, 'punchout-assets', 'proto', 'glass-joe');
export const DEFAULT_URL = 'http://127.0.0.1:8000/index.html';

export const SCREEN_W = 256;
export const SCREEN_H = 240;
export const CANVAS_SIZE = 256;
export const BG_BLOCK_W = 256;
export const BG_BLOCK_H = 256;
export const BG_BLOCK_BPP = 4;
export const BASE_BLOCK_W = 16;
export const BASE_BLOCK_H = 8;
export const BASE_BLOCK_BPP = 4;
export const SPR_BLOCK_BPP = 4;
export const SPR_CELL = 8;
export const SPR_KEY_INDEX = 0;
export const BG_KEY_INDEX = 0;
export const SPR_KEY_RGB = Object.freeze([255, 0, 255]);
export const BG_KEY_RGB = Object.freeze([255, 0, 255]);
export const RAM_VERTEX_BASE = 4096; // base vertices at 4096, BG at 4192, sprites at 4240
export const RAM_HEIGHT_ROWS = 384; // 12,288 bytes

/** Known locked harness-v1 milestones for the glass_joe scenario. */
export const FRAME_LABELS = Object.freeze({
  642: 'title_screen',
  945: 'glass_joe_profile_card',
  1174: 'fight_arena_intro',
  1500: 'glass_joe_arena_entrance',
  2000: 'fighters_approach',
  2034: 'round_start',
  2066: 'player_control_punch',
  2100: 'glass_joe_idle_stance',
  3004: 'glass_joe_first_attack_start',
  3020: 'glass_joe_first_punch_windup',
  3048: 'glass_joe_first_punch_contact',
  3069: 'little_mac_hit_reaction',
  3096: 'post_hit_idle',
});

export const GLASS_JOE_GOLDENS = Object.freeze(GOLDENS.glass_joe.milestones);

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

function rgbToTriple(v) {
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function countNonBlankPixels(rgb) {
  let n = 0;
  for (let i = 0; i + 2 < rgb.length; i += 3) {
    if (rgb[i] !== 0 || rgb[i + 1] !== 0 || rgb[i + 2] !== 0) n++;
  }
  return n;
}

function countOamEntries(oam) {
  let n = 0;
  for (let i = 0; i < 64; i++) if (oam[i * 4] < 240) n++;
  return n;
}

// ---------------------------------------------------------------------------
// NES frame capture with real controller input replay
// ---------------------------------------------------------------------------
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
 * Replay the locked `glass_joe` controller timeline from cold reset in the
 * deterministic reference harness and capture the authentic PPU/mapper state
 * at the start of the PPU frame rendering completed frame N (frame N-1),
 * together with visible-time register writes / OAM DMA and the reference RGB
 * frame. Real input events only (NES.setButtonMask); no RAM pokes/patches.
 */
export function captureGlassJoeFrameState(rom, completedFrame = DEFAULT_FRAME, options = {}) {
  if (!Number.isInteger(completedFrame) || completedFrame < 2) {
    throw new Error('completedFrame must be an integer >= 2');
  }
  const scenarioName = options.scenarioName || SCENARIO_NAME;
  const scenario = getScenario(scenarioName);
  const entries = parseInputSpec(scenario.inputs, `${scenario.name} inputs`);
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

  let cursor = 0;
  try {
    for (let frame = 1; frame <= completedFrame; frame++) {
      cursor = applyInputsUpToFrame(nes, entries, cursor, frame);
      nes.stepFrame();
    }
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
  return {
    snapshot,
    writes,
    dmaEvents,
    reference,
    entries,
    inputs: timelineToSummary(entries),
    nes,
  };
}

// ---------------------------------------------------------------------------
// Composition / layer analysis
// ---------------------------------------------------------------------------
function paletteFeatures(snapshot) {
  const ctrl = snapshot.ppu.ctrl;
  const mask = snapshot.ppu.mask;
  return {
    renderingEnabled: (mask & 0x18) !== 0,
    showBackground: (mask & 0x08) !== 0,
    showSprites: (mask & 0x10) !== 0,
    showBgLeft8: (mask & 0x02) !== 0,
    showSpriteLeft8: (mask & 0x04) !== 0,
    greyscale: (mask & 0x01) !== 0,
    emphasis: (mask & 0xe0) !== 0,
    sprites8x16: (ctrl & 0x20) !== 0,
    bgPatternTable: (ctrl & 0x10) ? 0x1000 : 0x0000,
    spritePatternTable: (ctrl & 0x08) ? 0x1000 : 0x0000,
    vramIncrement: (ctrl & 0x04) ? 32 : 1,
    baseNametable: ctrl & 3,
    sprite0Hit: null,
    spriteOverflow: null,
    behindBgPixels: null,
    behindBgOverOpaquePixels: null,
  };
}

/**
 * Analyze a software-decoded Glass Joe frame: layer pixel counts, palette
 * counts, sprite counts/priorities/palettes/flips, behind-BG partition,
 * scroll/split write effect and feature flags. Returns small JSON-safe facts.
 */
export function analyzeGlassJoeFrame(snapshot, decoded, rom, options = {}) {
  const { writes = [], dmaEvents = [] } = options;
  const ppu = snapshot.ppu;
  const paletteRam = ppu.palette;

  // Palettes.
  const backdropNes = paletteRam[0] & 0x3f;
  const backdropRgb = copyRgbTriple(NES_PALETTE_RGB[backdropNes]);
  const bgMasterSet = new Set();
  const bgOpaqueRgbSet = new Set();
  let nonOpaqueBgMatchesBackdrop = 0;
  let nonOpaqueBgPixels = 0;
  for (let p = 0; p < SCREEN_W * SCREEN_H; p++) {
    if (decoded.layers.bgOpaque[p]) {
      const master = decoded.layers.bg[p] & 0x3f;
      bgMasterSet.add(master);
      bgOpaqueRgbSet.add(rgbPacked(NES_PALETTE_RGB[master]));
    } else {
      nonOpaqueBgPixels++;
      if ((decoded.layers.bg[p] & 0x3f) === backdropNes) nonOpaqueBgMatchesBackdrop++;
    }
  }
  const spriteMasterSet = new Set();
  for (let p = 0; p < SCREEN_W * SCREEN_H; p++) {
    if (decoded.layers.sprite[p] >= 0 && decoded.layers.spriteVisible[p]) {
      spriteMasterSet.add(decoded.layers.sprite[p] & 0x3f);
    }
  }
  // All opaque sprite-layer pixels (including behind-BG hidden ones) also count
  // toward the baked sprite atlas palette.
  const spriteLayerMasterSet = new Set();
  for (let p = 0; p < SCREEN_W * SCREEN_H; p++) {
    if (decoded.layers.sprite[p] >= 0) spriteLayerMasterSet.add(decoded.layers.sprite[p] & 0x3f);
  }
  const finalMasterSet = new Set();
  for (let p = 0; p < SCREEN_W * SCREEN_H; p++) finalMasterSet.add(decoded.indexed[p] & 0x3f);

  // Sprite / OAM composition.
  const grids = [...decoded.spriteGrids.values()].sort((a, b) => a.oamIndex - b.oamIndex);
  let drawnSprites = 0;
  let transparentSprites = 0;
  let behindSprites = 0;
  let frontSprites = 0;
  let flipHSprites = 0;
  let flipVSprites = 0;
  let spriteHeight = 8;
  const spritePaletteHistogram = {};
  const behindOamIndices = [];
  const frontOamIndices = [];
  const transparentOamIndices = [];
  const spriteGridCells = new Set();
  for (const g of grids) {
    spriteHeight = g.height;
    let anyOpaque = false;
    for (let r = 0; r < g.height && !anyOpaque; r++) {
      const row = g.rows[r];
      if (!row) continue;
      for (let c = 0; c < 8; c++) if (row[c]) { anyOpaque = true; break; }
    }
    if (!anyOpaque) {
      transparentSprites++;
      transparentOamIndices.push(g.oamIndex);
      continue;
    }
    drawnSprites++;
    if (g.priority) { behindSprites++; behindOamIndices.push(g.oamIndex); }
    else { frontSprites++; frontOamIndices.push(g.oamIndex); }
    if (g.flipH) flipHSprites++;
    if (g.flipV) flipVSprites++;
    spritePaletteHistogram[g.palette] = (spritePaletteHistogram[g.palette] || 0) + 1;
    // Count canonical 8x8 cells for this sprite (approximate distinct pattern
    // cells; exact packed atlas cell count is computed during baking).
    for (let piece = 0; piece < g.height / 8; piece++) spriteGridCells.add(`${g.oamIndex}:${piece}`);
  }

  // Mid-frame register write effect (re-decode with writes removed).
  let writeEffect = {
    visibleWrites: writes.length,
    writeRegisters: [...new Set(writes.map((w) => w.reg))],
    changedPixels: 0,
    maxChannelDelta: 0,
    mismatchBBox: null,
    affectsFinalPixels: false,
  };
  if (writes.length > 0 && !options.skipWriteEffect) {
    const baseline = decodePpuFrame(snapshot, rom, { writes: [], dmaEvents: [] });
    const cmp = compareRgb(decoded.rgb, baseline.rgb, SCREEN_W, SCREEN_H);
    writeEffect.changedPixels = cmp.mismatchedPixels;
    writeEffect.maxChannelDelta = cmp.maxChannelDelta;
    writeEffect.mismatchBBox = cmp.mismatchBBox;
    writeEffect.affectsFinalPixels = cmp.mismatchedPixels > 0;
  }

  const features = paletteFeatures(snapshot);
  features.sprite0Hit = decoded.stats.sprite0Hit;
  features.spriteOverflow = decoded.stats.spriteOverflow;
  features.behindBgPixels = decoded.stats.behindBgPixels;
  features.behindBgOverOpaquePixels = decoded.stats.behindBgOverOpaquePixels;

  return {
    features,
    palette: {
      ram: paletteRam.slice(),
      hex: paletteRam.map((x) => x.toString(16).padStart(2, '0')).join(' '),
      backdropNesIndex: backdropNes,
      backdropRgb,
      bgPalettes: [0, 1, 2, 3].map((i) => ({
        index: i,
        nesIndices: [0, 1, 2, 3].map((j) => paletteRam[i * 4 + j] & 0x3f),
      })),
      spritePalettes: [0, 1, 2, 3].map((i) => ({
        index: i,
        nesIndices: [0, 1, 2, 3].map((j) => paletteRam[0x10 + i * 4 + j] & 0x3f),
      })),
    },
    colors: {
      bgOpaqueUniqueMasterCount: bgMasterSet.size,
      bgOpaqueUniqueMasterIndices: [...bgMasterSet].sort((a, b) => a - b),
      bgNonOpaquePixels: nonOpaqueBgPixels,
      bgNonOpaqueMatchingBackdrop: nonOpaqueBgMatchesBackdrop,
      spriteOpaqueUniqueMasterCount: spriteLayerMasterSet.size,
      spriteOpaqueUniqueMasterIndices: [...spriteLayerMasterSet].sort((a, b) => a - b),
      spriteVisibleUniqueMasterCount: spriteMasterSet.size,
      finalUniqueMasterCount: finalMasterSet.size,
      finalUniqueMasterIndices: [...finalMasterSet].sort((a, b) => a - b),
      combinedBgSpriteUniqueColorsIncludingBackdrop: new Set([
        ...[...bgMasterSet].map((i) => rgbPacked(NES_PALETTE_RGB[i])),
        ...[...spriteLayerMasterSet].map((i) => rgbPacked(NES_PALETTE_RGB[i])),
        rgbPacked(backdropRgb),
      ]).size,
    },
    sprites: {
      oamVisibleEntriesYlt240: countOamEntries(ppu.oam),
      preparedGrids: grids.length,
      drawnSprites,
      transparentDummySprites: transparentSprites,
      transparentDummyOamIndices: transparentOamIndices,
      behindBgSprites: behindSprites,
      frontBgSprites: frontSprites,
      behindOamIndices,
      frontOamIndices,
      flipHSprites,
      flipVSprites,
      spriteHeight,
      spriteMode: spriteHeight === 16 ? '8x16' : '8x8',
      paletteHistogram: spritePaletteHistogram,
      distinctSpriteCellsUpperBound: drawnSprites * (spriteHeight / 8),
    },
    layers: {
      bgPixels: decoded.stats.bgPixels,
      spritePixels: decoded.stats.spritePixels,
      backdropPixels: decoded.stats.backdropPixels,
      behindBgRawPixels: decoded.stats.behindBgRawPixels,
      behindBgHiddenPixels: decoded.stats.behindBgHiddenPixels,
      behindBgOverBackdropPixels: decoded.stats.behindBgOverBackdropPixels,
      behindBgOverOpaquePixels: decoded.stats.behindBgOverOpaquePixels,
      behindBgVisiblePixels: decoded.stats.behindBgVisiblePixels,
      leftClipBgPixels: decoded.stats.leftClipBgPixels,
      leftClipSpritePixels: decoded.stats.leftClipSpritePixels,
      bgTilesFetched: decoded.stats.bgTilesFetched,
      spriteFetches: decoded.stats.spriteFetches,
      latchSwitches: decoded.stats.latchEventCount,
      visibleWrites: writes.length,
      visibleDmaEvents: dmaEvents.length,
      unresolvedWriteCount: decoded.unresolvedWriteCount,
      unresolvedDmaCount: decoded.unresolvedDmaCount,
    },
    split: {
      writes: writes.map((w) => ({ scanline: w.scanline, dot: w.dot, reg: w.reg, value: w.value })),
      writeEffect,
      scrollAtFrameStart: {
        v: ppu.v,
        t: ppu.t,
        fineX: ppu.fineX,
        coarseX: ppu.v & 31,
        coarseY: (ppu.v >> 5) & 31,
        fineY: (ppu.v >> 12) & 7,
        nametable: (ppu.v >> 10) & 3,
        pixelScrollX: (ppu.v & 31) * 8 + (ppu.fineX & 7),
        pixelScrollY: ((ppu.v >> 5) & 31) * 8 + ((ppu.v >> 12) & 7),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Quad vertex encoding (TEXPOLY 8-byte records, x/y Q7, u/v Q12.4)
// ---------------------------------------------------------------------------
function writeVertex(buf, off, xq, yq, uq, vq) {
  buf.writeInt16LE(xq, off);
  buf.writeInt16LE(yq, off + 2);
  buf.writeInt16LE(uq, off + 4);
  buf.writeInt16LE(vq, off + 6);
}

export function encodeQuadVertices({ x0, y0, x1, y1, uLeft, vTop, uRight, vBottom }) {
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

// ---------------------------------------------------------------------------
// Layer -> asset baking
// ---------------------------------------------------------------------------
/** Base clear/backdrop 16x8 4bpp opaque block: left 8x8 black, right 8x8 backdrop. */
export function buildBaseAsset(decoded, snapshot) {
  const paletteRam = snapshot.ppu.palette;
  const backdropNes = paletteRam[0] & 0x3f;
  const backdropRgb = copyRgbTriple(NES_PALETTE_RGB[backdropNes]);
  const palette = new Array(16).fill(null).map(() => [0, 0, 0]);
  palette[0] = [0, 0, 0];
  palette[1] = backdropRgb.slice();
  const block = makeTextureBlock(BASE_BLOCK_W, BASE_BLOCK_H, BASE_BLOCK_BPP, palette, null, (x) => (x < 8 ? 0 : 1));
  const drawList = [
    {
      order: 0,
      role: 'black-clear',
      screen: [0, 0, 256, 256],
      uvQ12_4: [0, 0, 128, 128], // left 8x8 cell (palette index 0 black), wraps/tiles
      paletteIndex: 0,
    },
    {
      order: 1,
      role: 'backdrop',
      screen: [0, 0, 256, 240],
      uvQ12_4: [128, 0, 256, 128], // right 8x8 cell (palette index 1 backdrop)
      paletteIndex: 1,
    },
  ];
  const vertexBytes = Buffer.concat(drawList.map((q) => encodeQuadVertices({
    x0: q.screen[0], y0: q.screen[1], x1: q.screen[2], y1: q.screen[3],
    uLeft: q.uvQ12_4[0], vTop: q.uvQ12_4[1], uRight: q.uvQ12_4[2], vBottom: q.uvQ12_4[3],
  })));
  return {
    block, palette, width: BASE_BLOCK_W, height: BASE_BLOCK_H, bpp: BASE_BLOCK_BPP,
    keyIndex: null, backdropNesIndex: backdropNes, backdropRgb,
    uniqueColorCount: 2, drawList, vertexBytes, quads: drawList.length,
  };
}

/** Keyed 256x256 4bpp BG block: NES BG color index 0 -> key 0 (transparent). */
export function buildBgKeyedAsset(decoded) {
  const usedRgb = new Map();
  for (let p = 0; p < SCREEN_W * SCREEN_H; p++) {
    if (!decoded.layers.bgOpaque[p]) continue;
    const master = decoded.layers.bg[p] & 0x3f;
    const rgb = NES_PALETTE_RGB[master];
    usedRgb.set(rgbPacked(rgb), copyRgbTriple(rgb));
  }
  const uniqueColors = [...usedRgb.entries()].sort((a, b) => a[0] - b[0]);
  if (uniqueColors.length > 15) {
    throw new Error(`background opaque colors use ${uniqueColors.length} unique colors (>15); cannot fit one keyed 4bpp block`);
  }
  const palette = new Array(16).fill(null).map(() => [0, 0, 0]);
  palette[BG_KEY_INDEX] = BG_KEY_RGB.slice();
  const packToPalette = new Map();
  let next = 1;
  for (const [packed, rgb] of uniqueColors) {
    if (packed === 0) {
      // Pure black is a valid opaque BG color; it must not share the key index.
    }
    packToPalette.set(packed, next);
    palette[next] = rgb.slice();
    next++;
  }
  const indices = new Uint8Array(BG_BLOCK_W * BG_BLOCK_H); // default 0 = key
  let opaquePixels = 0;
  for (let y = 0; y < BG_BLOCK_H; y++) {
    for (let x = 0; x < BG_BLOCK_W; x++) {
      if (y >= SCREEN_H) { indices[y * BG_BLOCK_W + x] = BG_KEY_INDEX; continue; }
      const p = y * SCREEN_W + x;
      if (!decoded.layers.bgOpaque[p]) { indices[y * BG_BLOCK_W + x] = BG_KEY_INDEX; continue; }
      const master = decoded.layers.bg[p] & 0x3f;
      const packed = rgbPacked(NES_PALETTE_RGB[master]);
      const idx = packToPalette.get(packed);
      if (idx === undefined) throw new Error('BG color missing from keyed palette');
      indices[y * BG_BLOCK_W + x] = idx;
      opaquePixels++;
    }
  }
  const block = makeTextureBlock(BG_BLOCK_W, BG_BLOCK_H, BG_BLOCK_BPP, palette, BG_KEY_INDEX, (x, y) => indices[y * BG_BLOCK_W + x]);
  const drawList = [{
    order: 0,
    role: 'bg-keyed',
    screen: [0, 0, 256, 256],
    uvQ12_4: [0, 0, 4096, 4096],
  }];
  const vertexBytes = encodeQuadVertices({
    x0: 0, y0: 0, x1: 256, y1: 256, uLeft: 0, vTop: 0, uRight: 4096, vBottom: 4096,
  });
  return {
    block, palette, indices, width: BG_BLOCK_W, height: BG_BLOCK_H, bpp: BG_BLOCK_BPP,
    keyIndex: BG_KEY_INDEX, keyRgb: BG_KEY_RGB.slice(), uniqueOpaqueColorCount: uniqueColors.length,
    opaquePixels, drawList, vertexBytes, quads: 1, rows240to255KeyOnly: true,
  };
}

/**
 * Keyed sprite atlas + split behind/front quad draw lists. Supports 8x8 and
 * 8x16 OAM sprites, horizontal/vertical flips, palettes, and priority split.
 * Drawn sprites are baked in canonical unflipped 8x8 cells; duplicate cells
 * share atlas slots; transparent texels use key index 0.
 */
export function buildSpriteAsset(decoded, snapshot) {
  const paletteRam = snapshot.ppu.palette;
  const grey = (snapshot.ppu.mask & 0x01) !== 0;
  const sprite8x16 = (snapshot.ppu.ctrl & 0x20) !== 0;
  const cells = [];
  const cellMap = new Map();
  const spriteRecords = [];
  const opaqueColors = new Map();

  function masterColorFor(colorValue, pal) {
    if (!colorValue) return null;
    let idx = paletteRam[0x10 + (pal & 3) * 4 + colorValue] & 0x3f;
    if (grey) idx &= 0x30;
    return NES_PALETTE_RGB[idx];
  }
  function addCell(rows) {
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

  const sortedGrids = [...decoded.spriteGrids.values()].sort((a, b) => a.oamIndex - b.oamIndex);
  for (const grid of sortedGrids) {
    const { oamIndex, flipH, flipV, height, palette: pal, oamX, oamY, priority } = grid;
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
      pieces: [],
    };
    if (height === 8) {
      const cid = addCell(canon.slice(0, 64));
      record.cellIds.push(cid);
      record.pieces.push({ cellId: cid, screenY: oy, flipH, flipV });
    } else {
      const topCid = addCell(canon.slice(0, 64));
      const botCid = addCell(canon.slice(64, 128));
      record.cellIds.push(topCid, botCid);
      record.pieces.push({ cellId: flipV ? botCid : topCid, screenY: oy, flipH, flipV });
      record.pieces.push({ cellId: flipV ? topCid : botCid, screenY: oy + 8, flipH, flipV });
    }
    const visibleY = oy < SCREEN_H && oy + height > 0;
    const visibleX = oamX < SCREEN_W && oamX + 8 > 0;
    if (!visibleY || !visibleX) continue;
    spriteRecords.push(record);
  }

  if (opaqueColors.size > 15) {
    throw new Error(`sprite layer uses ${opaqueColors.size} unique opaque colors (>15); cannot fit one keyed 4bpp atlas`);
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
    const block = makeTextureBlock(8, 8, SPR_BLOCK_BPP, palette, SPR_KEY_INDEX, () => SPR_KEY_INDEX);
    return {
      block, palette, width: 8, height: 8, bpp: SPR_BLOCK_BPP, keyIndex: SPR_KEY_INDEX,
      keyRgb: SPR_KEY_RGB.slice(), cols: 1, rows: 1, cells, cellCount: 0,
      opaqueColorCount: 0, drawListBehind: [], drawListFront: [], spriteRecords, sprite8x16,
      atlasIndices: new Uint8Array(64),
    };
  }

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
  if (!bestW) throw new Error(`too many sprite cells for one 4bpp atlas: ${cells.length}`);
  const cols = bestW / SPR_CELL;
  const atlasIndices = new Uint8Array(bestW * bestH).fill(SPR_KEY_INDEX);
  for (let cid = 0; cid < cells.length; cid++) {
    const cell = cells[cid];
    const cx = cid % cols;
    const cy = Math.floor(cid / cols);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const packed = cell.rows[y * 8 + x];
        if (packed === null) continue;
        const idx = rgbToIndex.get(packed);
        if (idx === undefined) throw new Error('sprite color missing from atlas palette');
        atlasIndices[(cy * 8 + y) * bestW + (cx * 8 + x)] = idx;
      }
    }
  }
  const block = makeTextureBlock(bestW, bestH, SPR_BLOCK_BPP, palette, SPR_KEY_INDEX, (x, y) => atlasIndices[y * bestW + x]);

  function buildDrawList(records, priorityName) {
    const list = [];
    const ordered = records.slice().sort((a, b) => b.oamIndex - a.oamIndex);
    for (const spr of ordered) {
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
        list.push({
          order: list.length,
          oamIndex: spr.oamIndex,
          cellId: piece.cellId,
          cellColumn: cx,
          cellRow: cy,
          screen: [x0, y0, x0 + wVis, y0 + hVis],
          uvQ12_4: [uLeft, vTop, uRight, vBottom],
          flipH: !!piece.flipH,
          flipV: !!piece.flipV,
          palette: spr.palette,
          priority: priorityName,
        });
      }
    }
    return list;
  }
  const behindRecords = spriteRecords.filter((s) => s.priority);
  const frontRecords = spriteRecords.filter((s) => !s.priority);
  const drawListBehind = buildDrawList(behindRecords, 'behind-bg');
  const drawListFront = buildDrawList(frontRecords, 'front');

  return {
    block, palette, indices: atlasIndices, width: bestW, height: bestH, bpp: SPR_BLOCK_BPP,
    keyIndex: SPR_KEY_INDEX, keyRgb: SPR_KEY_RGB.slice(), cols, rows: bestH / SPR_CELL,
    cells: cells.map((c) => ({ id: c.id, key: c.key })),
    cellCount: cells.length, opaqueColorCount: opaqueColors.size,
    drawListBehind, drawListFront,
    spriteRecords: spriteRecords.map((s) => ({
      oamIndex: s.oamIndex, oamX: s.oamX, oamY: s.oamY, screenY: s.screenY,
      height: s.height, palette: s.palette, priority: s.priority ? 'behind-bg' : 'front',
      flipH: s.flipH, flipV: s.flipV, tile: s.tile, cellIds: s.cellIds,
    })),
    sprite8x16,
    atlasIndices,
  };
}

/** Chunk a quad list into TEXPOLY calls of at most 127 quads (254 triangles). */
function chunkDrawList(quads) {
  const CHUNK_QUADS = 127; // <= 254 triangles (TEXPOLY max 255)
  const chunks = [];
  for (let start = 0; start < quads.length; start += CHUNK_QUADS) {
    const slice = quads.slice(start, start + CHUNK_QUADS);
    const vertexBytes = Buffer.concat(slice.map((q) => encodeQuadVertices({
      x0: q.screen[0], y0: q.screen[1], x1: q.screen[2], y1: q.screen[3],
      uLeft: q.uvQ12_4[0], vTop: q.uvQ12_4[1], uRight: q.uvQ12_4[2], vBottom: q.uvQ12_4[3],
    })));
    chunks.push({
      quadStart: start,
      quadCount: slice.length,
      triCount: slice.length * 2,
      vertexBytes,
      quads: slice,
    });
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Asset data assembly + BSROM + script + manifest
// ---------------------------------------------------------------------------
export function buildGlassJoeScript({ calls, ramHeightRows = RAM_HEIGHT_ROWS, ramLayout, bank0Copy, spriteCopy }) {
  const lines = [];
  const out = (s) => lines.push(s);
  out('; Punch-Out Stage 3 Glass Joe arena/gameplay static-frame prototype');
  out(`; Generated deterministically by ${GENERATOR}`);
  out('; Uses only existing Bssembler opcodes: ROMB, IPT16, TEXPOLY, SYN, JMP.');
  out('; Real assets live in glass-joe.bsrom:');
  out(';   bank 0 = 256x256 4bpp keyed BG block + tiny base clear/backdrop block + vertices');
  out(';   bank 1 = 4bpp keyed sprite atlas (behind-BG + front quads vertices)');
  out('; Draw order: base (black full-canvas + backdrop 256x240) -> behind-BG sprites ->');
  out('; keyed BG (NES BG color 0 = transparent) -> front sprites.');
  out('');
  out('oclk(1)');
  out('fps16(60)');
  out(`ramh16(${ramHeightRows})`);
  out(`var VBASE:u16 = ${ramLayout.baseQuadRam}u16`);
  out(`var VBG:u16 = ${ramLayout.bgQuadRam}u16`);
  if (spriteCopy) out(`var VSPR:u16 = ${ramLayout.spriteQuadRam}u16`);
  out('');
  out('; Copy vertex tables from BSROM banks into RAM.');
  out('romb(0)');
  out(`ipt16(${bank0Copy.offset}u16, VBASE, ${bank0Copy.bytes}u16)`);
  if (spriteCopy) {
    out('romb(1)');
    out(`ipt16(${spriteCopy.offset}u16, VSPR, ${spriteCopy.bytes}u16)`);
  }
  out('');
  out('loc:frame');
  for (const call of calls) {
    out(`romb(${call.bank})`);
    let vExpr;
    if (call.vertexRam === ramLayout.baseQuadRam) vExpr = 'VBASE';
    else if (call.vertexRam === ramLayout.bgQuadRam) vExpr = 'VBG';
    else if (call.vertexRam === ramLayout.spriteQuadRam) vExpr = 'VSPR';
    else vExpr = `${call.vertexRam}u16`;
    out(`texpoly(${call.triCount}, ${vExpr}, ${call.texAddr}u16, 0)`);
  }
  out('syn()');
  out('jmp(to:frame)');
  out('');
  return lines.join('\n');
}

export function buildGlassJoeAssetData({ rom, frame = DEFAULT_FRAME, scenarioName = SCENARIO_NAME } = {}) {
  const { snapshot, writes, dmaEvents, reference, entries, inputs } = captureGlassJoeFrameState(rom, frame, { scenarioName });
  const decoded = decodePpuFrame(snapshot, rom, { writes, dmaEvents });
  const offlineCheck = compareRgb(decoded.rgb, reference.rgb, SCREEN_W, SCREEN_H);
  const analysis = analyzeGlassJoeFrame(snapshot, decoded, rom, { writes, dmaEvents });

  const goldenLabel = FRAME_LABELS[frame] || null;
  const golden = goldenLabel ? GLASS_JOE_GOLDENS[goldenLabel] : null;
  const matchesGolden = !!golden && golden.sha256 === reference.sha256 && golden.nonBlankPixels === reference.nonBlankPixels;

  const base = buildBaseAsset(decoded, snapshot);
  const bg = buildBgKeyedAsset(decoded);
  const spr = buildSpriteAsset(decoded, snapshot);

  // Vertices and call plan.
  const calls = [];
  // Bank 0: BG keyed block @0, base block @align16, base vertices + BG vertices contiguous.
  const baseBlockOffset = alignUp(bg.block.length, 16);
  const bank0BaseVertexOffset = alignUp(baseBlockOffset + base.block.length, 16);
  const bank0BgVertexOffset = bank0BaseVertexOffset + base.vertexBytes.length;
  const bank0Size = bank0BgVertexOffset + bg.vertexBytes.length;
  if (bank0Size > 65536) throw new Error(`bank 0 overflow: ${bank0Size} > 65536`);

  // Bank 1: sprite atlas block @0, sprite vertices @align16 (behind chunks then front chunks).
  const sprBlockOffset = 0;
  const bank1SpriteVertexOffset = alignUp(spr.block.length, 16);
  const behindChunks = chunkDrawList(spr.drawListBehind);
  const frontChunks = chunkDrawList(spr.drawListFront);
  const behindVertexBytes = Buffer.concat(behindChunks.map((c) => c.vertexBytes));
  const frontVertexBytes = Buffer.concat(frontChunks.map((c) => c.vertexBytes));
  const bank1Size = bank1SpriteVertexOffset + behindVertexBytes.length + frontVertexBytes.length;
  if (bank1Size > 65536) throw new Error(`bank 1 overflow: ${bank1Size} > 65536`);
  const spriteVertexBytesTotal = behindVertexBytes.length + frontVertexBytes.length;

  const bank0 = Buffer.alloc(bank0Size);
  bg.block.copy(bank0, 0);
  base.block.copy(bank0, baseBlockOffset);
  base.vertexBytes.copy(bank0, bank0BaseVertexOffset);
  bg.vertexBytes.copy(bank0, bank0BgVertexOffset);

  const bank1 = Buffer.alloc(bank1Size);
  spr.block.copy(bank1, sprBlockOffset);
  if (bank1Size > bank1SpriteVertexOffset) {
    const allVertices = Buffer.concat([behindVertexBytes, frontVertexBytes]);
    allVertices.copy(bank1, bank1SpriteVertexOffset);
  }

  // RAM layout: VBASE @4096 (base 96 B), VBG @4192 (48 B), VSPR @4240 (sprite vertices).
  const baseRam = RAM_VERTEX_BASE;
  const bgRam = baseRam + base.vertexBytes.length; // 4192
  const sprRam = bgRam + bg.vertexBytes.length; // 4240
  const ramEnd = sprRam + spriteVertexBytesTotal;
  const rowsNeeded = Math.ceil(ramEnd / 32);
  const ramHeightRows = Math.max(RAM_HEIGHT_ROWS, rowsNeeded + 32);

  // Call 0: base (black full canvas + backdrop rect), single TEXPOLY call.
  calls.push({
    order: calls.length,
    layer: 'base',
    block: 'base',
    bank: 0,
    texAddr: baseBlockOffset,
    blockOffset: baseBlockOffset,
    triCount: base.quads * 2,
    quadCount: base.quads,
    vertexRam: baseRam,
    vertexBytes: base.vertexBytes.length,
    vertexTableBankOffset: bank0BaseVertexOffset,
    result: 'black 256x256 clear + backdrop 256x240 4bpp opaque base block',
  });
  // Behind-BG sprite chunks.
  let behindChunkStartQuad = 0;
  let behindTableOffset = bank1SpriteVertexOffset;
  let behindRamOffset = sprRam;
  for (let c = 0; c < behindChunks.length; c++) {
    const ch = behindChunks[c];
    const quadStart = behindChunkStartQuad;
    calls.push({
      order: calls.length,
      layer: 'sprites-behind',
      block: 'sprites',
      bank: 1,
      texAddr: sprBlockOffset,
      blockOffset: sprBlockOffset,
      triCount: ch.triCount,
      quadCount: ch.quadCount,
      quadStart,
      vertexRam: behindRamOffset,
      vertexBytes: ch.vertexBytes.length,
      vertexTableBankOffset: behindTableOffset,
      result: 'behind-BG sprite quads 4bpp keyed atlas (drawn before keyed BG)',
    });
    behindChunkStartQuad += ch.quadCount;
    behindTableOffset += ch.vertexBytes.length;
    behindRamOffset += ch.vertexBytes.length;
  }
  // BG keyed block call.
  calls.push({
    order: calls.length,
    layer: 'bg',
    block: 'bg',
    bank: 0,
    texAddr: 0,
    blockOffset: 0,
    triCount: 2,
    quadCount: 1,
    vertexRam: bgRam,
    vertexBytes: bg.vertexBytes.length,
    vertexTableBankOffset: bank0BgVertexOffset,
    result: 'keyed 256x256 4bpp BG block (BG color index 0 transparent)',
  });
  // Front sprite chunks.
  let frontChunkStartQuad = 0;
  let frontTableOffset = bank1SpriteVertexOffset + behindVertexBytes.length;
  let frontRamOffset = sprRam + behindVertexBytes.length;
  for (let c = 0; c < frontChunks.length; c++) {
    const ch = frontChunks[c];
    const quadStart = frontChunkStartQuad;
    calls.push({
      order: calls.length,
      layer: 'sprites-front',
      block: 'sprites',
      bank: 1,
      texAddr: sprBlockOffset,
      blockOffset: sprBlockOffset,
      triCount: ch.triCount,
      quadCount: ch.quadCount,
      quadStart,
      vertexRam: frontRamOffset,
      vertexBytes: ch.vertexBytes.length,
      vertexTableBankOffset: frontTableOffset,
      result: 'front-priority sprite quads 4bpp keyed atlas (drawn after BG)',
    });
    frontChunkStartQuad += ch.quadCount;
    frontTableOffset += ch.vertexBytes.length;
    frontRamOffset += ch.vertexBytes.length;
  }
  const totalQuads = calls.reduce((a, c) => a + c.quadCount, 0);
  const totalTriangles = calls.reduce((a, c) => a + c.triCount, 0);
  if (ramEnd > ramHeightRows * 32) throw new Error(`RAM layout ${ramEnd} exceeds ramh16(${ramHeightRows})`);

  const ramLayout = {
    vertexBase: RAM_VERTEX_BASE,
    baseQuadRam: baseRam,
    bgQuadRam: bgRam,
    spriteQuadRam: sprRam,
    end: ramEnd,
    ramHeightRows,
  };
  const scriptSource = buildGlassJoeScript({
    calls,
    ramHeightRows,
    ramLayout,
    bank0Copy: { offset: bank0BaseVertexOffset, bytes: base.vertexBytes.length + bg.vertexBytes.length },
    spriteCopy: spriteVertexBytesTotal > 0 ? {
      offset: bank1SpriteVertexOffset,
      bytes: spriteVertexBytesTotal,
    } : null,
  });

  const bsromText = makeBsrom({ 0: bank0, 1: bank1 });
  const notes = [];
  if (decoded.stats.behindBgOverOpaquePixels > 0) {
    notes.push(`Frame has ${decoded.stats.behindBgOverOpaquePixels} behind-BG sprite pixels over opaque BG (handled by drawing behind sprites before the keyed BG block).`);
  }
  if (decoded.unresolvedWriteCount || decoded.unresolvedDmaCount) {
    notes.push(`Decoder did not consume ${decoded.unresolvedWriteCount} writes / ${decoded.unresolvedDmaCount} DMA events after scanline 239.`);
  }
  if (analysis.split.writeEffect.affectsFinalPixels) {
    notes.push(`Mid-frame PPU register writes change ${analysis.split.writeEffect.changedPixels} pixels in rows ${analysis.split.writeEffect.mismatchBBox[1]}..${analysis.split.writeEffect.mismatchBBox[3]}; the static baked BG layer includes the split.`);
  }
  if (spr.sprite8x16) notes.push('Frame uses 8x16 sprites; atlas cells are split into two 8x8 quads per sprite.');

  const texturePatternTables = dumpSelectedPatternTables(rom, snapshot);
  const manifest = {
    schema: SCHEMA_ASSETS,
    version: VERSION,
    generator: GENERATOR,
    scenario: {
      name: scenarioName,
      label: goldenLabel,
      completedFrame: frame,
      inputTimeline: inputs,
    },
    source: {
      romSha256: rom.sha256,
      romSha1: rom.sha1,
      romMd5: rom.md5,
      romMapper: rom.header.mapper,
      completedFrame: frame,
      ppuFrameRendered: snapshot.ppuFrame,
    },
    reference: {
      width: SCREEN_W,
      height: SCREEN_H,
      sha256: reference.sha256,
      nonBlankPixels: reference.nonBlankPixels,
      matchesKnownGolden: matchesGolden,
      goldenLabel,
      goldenSha256: golden ? golden.sha256 : null,
    },
    ppu: {
      ctrl: snapshot.ppu.ctrl,
      mask: snapshot.ppu.mask,
      mirroring: snapshot.ppu.mirroring,
      scroll: {
        v: snapshot.ppu.v,
        t: snapshot.ppu.t,
        fineX: snapshot.ppu.fineX,
        baseNametable: snapshot.ppu.ctrl & 3,
        coarseX: snapshot.ppu.v & 31,
        coarseY: (snapshot.ppu.v >> 5) & 31,
        fineY: (snapshot.ppu.v >> 12) & 7,
        pixelScrollX: (snapshot.ppu.v & 31) * 8 + (snapshot.ppu.fineX & 7),
        pixelScrollY: ((snapshot.ppu.v >> 5) & 31) * 8 + ((snapshot.ppu.v >> 12) & 7),
      },
      paletteRam: snapshot.ppu.palette.slice(),
      paletteNes: snapshot.ppu.palette.map((x) => x & 0x3f),
      paletteHex: analysis.palette.hex,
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
        Object.entries(texturePatternTables).map(([k, v]) => [k, {
          bank: v.bank, bankOffset: v.bankOffset, bytes: v.bytes.length, sha256: v.sha256,
        }])
      ),
      visibleWrites: writes.length,
      visibleDmaEvents: dmaEvents.length,
      latchSwitches: decoded.stats.latchEventCount,
      features: analysis.features,
      layerStats: {
        bgPixels: decoded.stats.bgPixels,
        spritePixels: decoded.stats.spritePixels,
        backdropPixels: decoded.stats.backdropPixels,
        spriteCount: spr.spriteRecords.length,
        spriteRecordCount: spr.spriteRecords.length,
        drawnSprites: analysis.sprites.drawnSprites,
        ghostBankSwitchSprites: analysis.sprites.transparentDummySprites,
        oamVisibleEntriesYlt240: analysis.sprites.oamVisibleEntriesYlt240,
      },
      composition: {
        colors: analysis.colors,
        sprites: analysis.sprites,
        layers: analysis.layers,
        split: analysis.split,
        palette: analysis.palette,
      },
    },
    base: {
      block: {
        bank: 0, offset: baseBlockOffset, width: base.width, height: base.height, bpp: base.bpp,
        keyIndex: null, sizeBytes: base.block.length, sha256: sha256(base.block),
        palette: base.palette, backdropNesIndex: base.backdropNesIndex, backdropRgb: base.backdropRgb,
        blackRgb: [0, 0, 0],
      },
      vertices: {
        bank: 0, offset: bank0BaseVertexOffset, bytes: base.vertexBytes.length,
        sha256: sha256(base.vertexBytes), quads: base.quads, triangles: base.quads * 2,
      },
      drawList: base.drawList,
      role: 'opaque base: black full 256x256 clear then backdrop rect y=0..239',
    },
    bg: {
      block: {
        bank: 0, offset: 0, width: bg.width, height: bg.height, bpp: bg.bpp,
        keyIndex: bg.keyIndex, keyRgb: bg.keyRgb,
        sizeBytes: bg.block.length, sha256: sha256(bg.block),
        palette: bg.palette,
        uniqueOpaqueColors: bg.uniqueOpaqueColorCount,
        opaquePixels: bg.opaquePixels,
        keyed: true,
        rows240to255KeyOnly: true,
      },
      vertices: {
        bank: 0, offset: bank0BgVertexOffset, bytes: bg.vertexBytes.length,
        sha256: sha256(bg.vertexBytes), quads: 1, triangles: 2,
      },
      drawList: bg.drawList,
      splitHandledAtExtraction: true,
    },
    sprites: {
      block: {
        bank: 1, offset: sprBlockOffset, width: spr.width, height: spr.height, bpp: spr.bpp,
        keyIndex: spr.keyIndex, keyRgb: spr.keyRgb,
        sizeBytes: spr.block.length, sha256: sha256(spr.block),
        palette: spr.palette,
        cellSize: SPR_CELL, cols: spr.cols, rows: spr.rows,
        cellCount: spr.cellCount, opaqueColorCount: spr.opaqueColorCount,
        sprite8x16: spr.sprite8x16,
      },
      vertices: {
        bank: 1, offset: bank1SpriteVertexOffset, bytes: spriteVertexBytesTotal,
        sha256: sha256(spriteVertexBytesTotal ? Buffer.concat([behindVertexBytes, frontVertexBytes]) : Buffer.alloc(0)),
        quads: spr.drawListBehind.length + spr.drawListFront.length,
        triangles: (spr.drawListBehind.length + spr.drawListFront.length) * 2,
        behindOffset: 0, behindBytes: behindVertexBytes.length,
        frontOffset: behindVertexBytes.length, frontBytes: frontVertexBytes.length,
      },
      quads: spr.drawListBehind.length + spr.drawListFront.length,
      behindQuads: spr.drawListBehind.length,
      frontQuads: spr.drawListFront.length,
      behindBgQuadCount: spr.drawListBehind.length,
      drawOrder: 'base opaque fill -> behind-BG sprites (descending OAM index) -> keyed BG -> front sprites (descending OAM index)',
      behindDrawList: spr.drawListBehind,
      frontDrawList: spr.drawListFront,
      oamEntries: spr.spriteRecords,
    },
    drawPlan: {
      calls: calls.map((c) => ({ ...c })),
      totalQuads,
      totalTriangles,
      totalTexPolyCalls: calls.length,
      totalVertexBytes: base.vertexBytes.length + bg.vertexBytes.length + spriteVertexBytesTotal,
      verticesCopiedWith: 'ROMB + IPT16 into RAM',
      ramLayout,
      bsromBanks: {
        0: {
          bytes: bank0.length,
          declaredBytes: trimmedBankLength(bank0),
          contents: [
            'BG 256x256 4bpp keyed (key 0) block @0',
            `base 16x8 4bpp opaque block @${baseBlockOffset} (${base.block.length} B)`,
            `base quad vertices @${bank0BaseVertexOffset} (${base.vertexBytes.length} B)`,
            `BG quad vertices @${bank0BgVertexOffset} (${bg.vertexBytes.length} B)`,
          ],
        },
        1: {
          bytes: bank1.length,
          declaredBytes: trimmedBankLength(bank1),
          contents: [
            `sprite ${spr.width}x${spr.height} 4bpp keyed atlas @0 (${spr.block.length} B)`,
            `sprite quad vertices @${bank1SpriteVertexOffset} (behind ${behindVertexBytes.length} B + front ${frontVertexBytes.length} B)`,
          ],
        },
      },
    },
    bsrom: {
      file: 'glass-joe.bsrom',
      bytes: Buffer.byteLength(bsromText, 'utf8'),
      sha256: sha256(bsromText),
      bankSizes: { 0: trimmedBankLength(bank0), 1: trimmedBankLength(bank1) },
      bankFootprints: { 0: bank0.length, 1: bank1.length },
    },
    script: {
      file: 'glass-joe.bs',
      bytes: Buffer.byteLength(scriptSource, 'utf8'),
      sha256: sha256(scriptSource),
    },
    offline: {
      softwareReconstruction: offlineCheck,
      assetReconstruction: null,
    },
    notes,
  };

  // Asset -> RGB reconstruction (pure-JS twin of the layered TEXPOLY plan).
  const assetCanvasRgb = reconstructGlassJoeFromAssets({ 0: bank0, 1: bank1 }, manifest);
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
    snapshot, reference, decoded, writes, dmaEvents, entries, inputs, analysis,
    base, bg, spr, calls, scriptSource, bsromText, bank0, bank1, manifest,
    offline: {
      softwareReconstruction: offlineCheck,
      assetReconstruction: assetCheck,
    },
  };
}

// ---------------------------------------------------------------------------
// Pure-JS twin of the TEXPOLY layered draw plan
// ---------------------------------------------------------------------------
function parseCallQuads(manifest, call) {
  if (call.layer === 'base') return manifest.base.drawList;
  if (call.layer === 'bg') return manifest.bg.drawList;
  if (call.layer === 'sprites-behind') {
    return manifest.sprites.behindDrawList.slice(call.quadStart, call.quadStart + call.quadCount);
  }
  if (call.layer === 'sprites-front') {
    return manifest.sprites.frontDrawList.slice(call.quadStart, call.quadStart + call.quadCount);
  }
  throw new Error('unknown draw call layer: ' + call.layer);
}

function parseCallBlock(manifest, layers, call) {
  const key = call.layer === 'base' ? 'base' : call.layer === 'bg' ? 'bg' : 'sprites';
  if (layers[key]) return layers[key];
  const scaleBlockSpec = key === 'base' ? manifest.base.block : key === 'bg' ? manifest.bg.block : manifest.sprites.block;
  const bank = layers.banks[scaleBlockSpec.bank];
  assert(bank, `missing bank ${scaleBlockSpec.bank}`);
  // Pad parsed/trimmed BSROM banks with zeros so blocks near the end parse.
  const padded = Buffer.alloc(Math.max(bank.length, 65536));
  bank.copy(padded, 0);
  const parsed = parseTextureBlock(padded, scaleBlockSpec.offset || 0);
  layers[key] = parsed;
  return parsed;
}

/**
 * Reconstruct the 256x256 RGB canvas from BSROM bank bytes + manifest draw plan
 * by executing the layered TEXPOLY calls in order with the engine's sampling:
 * base (black full + backdrop 256x240) -> behind sprites -> keyed BG -> front
 * sprites. Keyed texels are skipped (transparent), later opaque pixels overwrite
 * earlier ones. Returns 256x256x3 RGB with black rows 240..255.
 */
export function reconstructGlassJoeFromAssets(banks, manifest) {
  const getBank = (n) => {
    if (banks instanceof Map) return banks.get(n);
    return banks[n];
  };
  const layers = { banks: { 0: getBank(0), 1: getBank(1) } };
  const image = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 3);
  for (const call of manifest.drawPlan.calls) {
    const block = parseCallBlock(manifest, layers, call);
    const quads = parseCallQuads(manifest, call);
    for (const q of quads) {
      const [x0, y0, x1, y1] = q.screen;
      const [uL, vT, uR, vB] = q.uvQ12_4;
      const w = x1 - x0;
      const h = y1 - y0;
      if (w <= 0 || h <= 0) continue;
      const widthMask = block.width - 1;
      const heightMask = block.height - 1;
      for (let py = y0; py < y1; py++) {
        if (py < 0 || py >= CANVAS_SIZE) continue;
        const fy = (py + 0.5 - y0) / h;
        for (let px = x0; px < x1; px++) {
          if (px < 0 || px >= CANVAS_SIZE) continue;
          const fx = (px + 0.5 - x0) / w;
          // Engine: vertex u/v are Q12.4; divide by 16 to texels, floor, bitmask.
          const uTex = (uL + fx * (uR - uL)) / 16;
          const vTex = (vT + fy * (vB - vT)) / 16;
          const tx = Math.floor(uTex) & widthMask;
          const ty = Math.floor(vTex) & heightMask;
          const idx = block.indices[ty * block.width + tx];
          if (block.hasKey && idx === block.keyIndex) continue;
          const rgb = block.palette[idx] || [0, 0, 0];
          const o = (py * CANVAS_SIZE + px) * 3;
          image[o] = rgb[0];
          image[o + 1] = rgb[1];
          image[o + 2] = rgb[2];
        }
      }
    }
  }
  return image;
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
export function writeGlassJoeAssets({ outDir = DEFAULT_OUT_DIR, rom, frame = DEFAULT_FRAME, writeReferencePng = true } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const data = buildGlassJoeAssetData({ rom, frame });
  const bsromPath = path.join(outDir, 'glass-joe.bsrom');
  const scriptPath = path.join(outDir, 'glass-joe.bs');
  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(bsromPath, data.bsromText, 'utf8');
  fs.writeFileSync(scriptPath, data.scriptSource, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(data.manifest, null, 2) + '\n', 'utf8');
  if (writeReferencePng) {
    const refRgba = rgbToRgba(data.reference.rgb, SCREEN_W, SCREEN_H, 0);
    fs.writeFileSync(path.join(outDir, 'glass-joe-reference.png'), encodePngRgba(SCREEN_W, SCREEN_H, refRgba));
  }
  const files = {
    bsrom: bsromPath,
    script: scriptPath,
    manifest: manifestPath,
    referencePng: writeReferencePng ? path.join(outDir, 'glass-joe-reference.png') : null,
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
    frame: data.reference.frame,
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
    await harness.loadRom(path.join(outDir, 'glass-joe.bsrom'));
    await harness.ensurePopup();
    await setCanvasScale(harness, scale);
    const run = await harness.runSource(data.scriptSource, { readLog: false, waitFps: true, minFps: 24, settleMs: 0 });
    if (run.compileError) throw new Error('Bscript compile error: ' + run.compileError);
    const compiled = await harness.evaluate(() => {
      const bits = document.getElementById('binary-code').value.replace(/\n/g, '');
      return {
        binaryBytes: bits.length / 8,
        binaryBits: bits.length,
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

    fs.mkdirSync(outDir, { recursive: true });
    const liveRgba = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 4);
    for (let p = 0; p < CANVAS_SIZE * CANVAS_SIZE; p++) {
      liveRgba[p * 4] = live.liveRgb[p * 3];
      liveRgba[p * 4 + 1] = live.liveRgb[p * 3 + 1];
      liveRgba[p * 4 + 2] = live.liveRgb[p * 3 + 2];
      liveRgba[p * 4 + 3] = 255;
    }
    const livePngPath = path.join(outDir, 'glass-joe-live.png');
    fs.writeFileSync(livePngPath, encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, liveRgba));
    const diffRgba = makeDiffRgba(data.reference.rgb, live.liveRgb);
    const diffPngPath = path.join(outDir, 'glass-joe-diff.png');
    fs.writeFileSync(diffPngPath, encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, diffRgba));
    const compRgba = makeComparisonRgba(data.reference.rgb, live.liveRgb, diffRgba);
    const compPngPath = path.join(outDir, 'glass-joe-comparison.png');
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
  const m = data.manifest;
  push('software reconstruction matches reference RGB', off.softwareReconstruction.mismatchedPixels === 0, off.softwareReconstruction);
  push('asset->RGB reconstruction matches reference RGB', off.assetReconstruction.mismatchedPixels === 0, off.assetReconstruction);
  push('reference frame matches known Glass Joe golden', m.reference.matchesKnownGolden, {
    frame: m.reference.goldenLabel ? data.reference.frame : null,
    sha256: m.reference.sha256, expected: m.reference.goldenSha256,
  });
  push('reference nonblank pixels match golden', m.reference.matchesKnownGolden, {
    nonBlankPixels: data.reference.nonBlankPixels,
  });
  push('asset reconstruction bottom rows 240..255 exact black', off.assetReconstruction.bottomRowsNonBlack === 0, {
    bottomRowsNonBlack: off.assetReconstruction.bottomRowsNonBlack,
  });
  const bg = m.bg.block;
  const base = m.base.block;
  const spr = m.sprites.block;
  push('BG keyed block fits one 64 KiB bank', bg.offset + bg.sizeBytes <= 65536, { end: bg.offset + bg.sizeBytes });
  push('base block fits one 64 KiB bank', base.offset + base.sizeBytes <= 65536, { end: base.offset + base.sizeBytes });
  push('sprite block fits one 64 KiB bank', spr.offset + spr.sizeBytes <= 65536, { end: spr.offset + spr.sizeBytes });
  push('BSROM banks fit 64 KiB', data.bank0.length <= 65536 && data.bank1.length <= 65536, {
    bank0: data.bank0.length, bank1: data.bank1.length,
  });
  push('BG block header 256x256 4bpp keyed index 0', bg.width === 256 && bg.height === 256 && bg.bpp === 4 && bg.keyIndex === 0, {
    width: bg.width, height: bg.height, bpp: bg.bpp, keyIndex: bg.keyIndex,
  });
  push('base block header 16x8 4bpp opaque', base.width === 16 && base.height === 8 && base.bpp === 4 && base.keyIndex === null, {
    width: base.width, height: base.height, bpp: base.bpp, keyIndex: base.keyIndex,
  });
  push('sprite block header 4bpp keyed index 0', spr.bpp === 4 && spr.keyIndex === 0 && spr.cellSize === 8, {
    width: spr.width, height: spr.height, bpp: spr.bpp, keyIndex: spr.keyIndex,
  });
  push('BG palette fits 15 opaque colors + key', bg.uniqueOpaqueColors <= 15, { uniqueOpaqueColors: bg.uniqueOpaqueColors });
  push('sprite palette fits 15 opaque colors + key', spr.opaqueColorCount <= 15, { opaqueColorCount: spr.opaqueColorCount });
  push('behind-BG sprites handled by layered draw order', m.sprites.behindQuads === data.analysis.sprites.behindBgSprites
    && m.sprites.behindBgQuadCount === data.analysis.sprites.behindBgSprites && m.drawPlan.calls.some((c) => c.layer === 'sprites-behind'), {
    behindSprites: data.analysis.sprites.behindBgSprites,
    behindQuads: m.sprites.behindQuads,
    behindBgRawPixels: data.analysis.layers.behindBgRawPixels,
    behindBgOverOpaquePixels: data.analysis.layers.behindBgOverOpaquePixels,
  });
  push('draw plan uses layered base/behind/BG/front calls', m.drawPlan.calls.length >= 3
    && m.drawPlan.calls[0].layer === 'base'
    && m.drawPlan.calls.some((c) => c.layer === 'bg')
    && m.drawPlan.calls.every((c) => c.triCount > 0 && c.triCount <= 255), {
    calls: m.drawPlan.calls.map((c) => ({ layer: c.layer, triCount: c.triCount, bank: c.bank })),
    totalTriangles: m.drawPlan.totalTriangles,
    totalQuads: m.drawPlan.totalQuads,
  });
  return checks;
}

export function buildOfflineResults({ data, outDir, options }) {
  const checks = buildOfflineChecks(data);
  const m = data.manifest;
  return {
    schema: SCHEMA_RESULTS,
    version: VERSION,
    generator: GENERATOR,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    status: checks.every((c) => c.ok) ? (options.assetsOnly ? 'assets-only' : 'offline') : 'failed-checks',
    mode: options.mode || (options.assetsOnly ? 'assets-only' : options.noLive ? 'no-live' : 'live'),
    environment: {
      node: process.version,
      platform: process.platform,
      url: options.url || null,
      browser: null,
      options: {
        out: outDir, frame: options.frame, scale: options.scale ?? null,
        assetsOnly: !!options.assetsOnly, noLive: !!options.noLive, live: !!options.live,
        sampleMs: options.sampleMs ?? null,
      },
    },
    assets: {
      bsrom: m.bsrom,
      script: m.script,
      bgBlockBytes: m.bg.block.sizeBytes,
      baseBlockBytes: m.base.block.sizeBytes,
      spriteBlockBytes: m.sprites.block.sizeBytes,
      bgPaletteSize: m.bg.block.palette.length,
      spritePaletteSize: m.sprites.block.palette.length,
      spriteAtlasWidth: m.sprites.block.width,
      spriteAtlasHeight: m.sprites.block.height,
      spriteCells: m.sprites.block.cellCount,
      spriteQuads: m.sprites.quads,
      behindQuads: m.sprites.behindQuads,
      frontQuads: m.sprites.frontQuads,
      bgQuads: 1,
      baseQuads: m.base.vertices.quads,
      totalQuads: m.drawPlan.totalQuads,
      totalTriangles: m.drawPlan.totalTriangles,
      totalTexPolyCalls: m.drawPlan.totalTexPolyCalls,
    },
    offline: {
      reference: {
        frame: data.reference.frame,
        ppuFrame: data.reference.ppuFrame,
        label: m.reference.goldenLabel,
        sha256: data.reference.sha256,
        nonBlankPixels: data.reference.nonBlankPixels,
        matchesKnownGolden: m.reference.matchesKnownGolden,
      },
      softwareReconstruction: data.offline.softwareReconstruction,
      assetReconstruction: data.offline.assetReconstruction,
      composition: {
        bgOpaqueUniqueColors: data.analysis.colors.bgOpaqueUniqueMasterCount,
        spriteOpaqueUniqueColors: data.analysis.colors.spriteOpaqueUniqueMasterCount,
        finalUniqueColors: data.analysis.colors.finalUniqueMasterCount,
        backdropNesIndex: data.analysis.palette.backdropNesIndex,
        backdropRgb: data.analysis.palette.backdropRgb,
        behindBgRawPixels: data.analysis.layers.behindBgRawPixels,
        behindBgOverOpaquePixels: data.analysis.layers.behindBgOverOpaquePixels,
        behindBgOverBackdropPixels: data.analysis.layers.behindBgOverBackdropPixels,
        spriteMode: data.analysis.sprites.spriteMode,
        drawnSprites: data.analysis.sprites.drawnSprites,
        transparentDummySprites: data.analysis.sprites.transparentDummySprites,
        behindBgSprites: data.analysis.sprites.behindBgSprites,
        frontSprites: data.analysis.sprites.frontBgSprites,
        flipHSprites: data.analysis.sprites.flipHSprites,
        flipVSprites: data.analysis.sprites.flipVSprites,
        visibleWrites: data.analysis.layers.visibleWrites,
        visibleDmaEvents: data.analysis.layers.visibleDmaEvents,
        splitAffectsFinalPixels: data.analysis.split.writeEffect.affectsFinalPixels,
        splitChangedPixels: data.analysis.split.writeEffect.changedPixels,
      },
      ppuSummary: {
        ctrl: m.ppu.ctrl,
        mask: m.ppu.mask,
        mirroring: m.ppu.mirroring,
        scroll: m.ppu.scroll,
        latchSwitches: m.ppu.latchSwitches,
        visibleWrites: m.ppu.visibleWrites,
        spriteOverflow: m.ppu.features.spriteOverflow,
        sprite0Hit: m.ppu.features.sprite0Hit,
        behindBgOverOpaquePixels: m.ppu.features.behindBgOverOpaquePixels,
      },
    },
    live: { ran: false, reason: options.noLive ? '--no-live' : options.assetsOnly ? '--assets-only' : 'not run' },
    checks,
    notes: m.notes,
    reproduction: [
      'node tools/punchout/glass-joe-prototype.mjs (frame 2100 live verification)',
      'node tools/punchout/glass-joe-prototype.mjs --frame 2066 --out punchout-assets/proto/glass-joe/frame-2066',
      'node tools/punchout/glass-joe-prototype.mjs --assets-only',
      'node tests/punchout-glass-joe-prototype-test.mjs',
    ],
  };
}

export function parseArgs(argv) {
  const opts = {
    out: null,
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
    else if (a === '--sample-ms') {
      const v = Number(need());
      if (!Number.isFinite(v) || v <= 0) throw new Error('--sample-ms must be a positive number');
      opts.sampleMs = v;
    } else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + a);
  }
  if (!opts.out) {
    opts.out = opts.frame === DEFAULT_FRAME
      ? DEFAULT_OUT_DIR
      : path.join(DEFAULT_OUT_DIR, `frame-${opts.frame}`);
  }
  opts.outExplicit = argv.includes('--out');
  return opts;
}

const HELP = `Punch-Out Stage 3 Glass Joe arena/gameplay static-frame prototype

Usage:
  node tools/punchout/glass-joe-prototype.mjs [options]

Options:
  --frame N        Completed reference frame to extract (default: 2100 glass_joe_idle_stance;
                   2066 player_control_punch, 3048, 3069 etc. also work)
  --out DIR        Output directory (default: punchout-assets/proto/glass-joe for frame 2100,
                   punchout-assets/proto/glass-joe/frame-<N> for other frames)
  --url URL        Bssembler page URL for live harness (default: http://127.0.0.1:8000/index.html)
  --scale N        Canvas scale 1..8 used for live verification (default: 1)
  --assets-only    Generate assets/manifest/results without launching Chrome
  --no-live        Same as --assets-only (skip live browser verification)
  --live           Explicitly run live verification (default unless skipped)
  --sample-ms N    Live FPS/perf sampling window in ms (default: 2500)
  --json           Print the full results JSON to stdout
  --help, -h       Show this help

Outputs under --out: glass-joe.bsrom, glass-joe.bs, manifest.json, glass-joe-reference.png,
and on live runs results.json + glass-joe-live.png + glass-joe-diff.png + glass-joe-comparison.png.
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
    data = writeGlassJoeAssets({ outDir: opts.out, rom, frame: opts.frame });
    const m = data.manifest;
    console.log(`glass-joe prototype: frame ${opts.frame} (${m.reference.goldenLabel || 'unlabelled'}) ref sha256=${data.reference.sha256.slice(0, 16)} nonblank=${data.reference.nonBlankPixels} matchesGolden=${m.reference.matchesKnownGolden}`);
    console.log(`offline reconstruction mismatches=${data.offline.softwareReconstruction.mismatchedPixels} asset reconstruction mismatches=${data.offline.assetReconstruction.mismatchedPixels} bottomRowsBad=${data.offline.assetReconstruction.bottomRowsNonBlack}`);
    console.log(`assets: bg ${m.bg.block.width}x${m.bg.block.height} ${m.bg.block.bpp}bpp key=${m.bg.block.keyIndex} ${m.bg.block.sizeBytes} B, base ${m.base.block.width}x${m.base.block.height} ${m.base.block.sizeBytes} B, sprites ${m.sprites.block.width}x${m.sprites.block.height} ${m.sprites.block.bpp}bpp key=${m.sprites.block.keyIndex} ${m.sprites.block.sizeBytes} B, cells=${m.sprites.block.cellCount}, behindQuads=${m.sprites.behindQuads}, frontQuads=${m.sprites.frontQuads}, totalQuads=${m.drawPlan.totalQuads}, tris=${m.drawPlan.totalTriangles}, calls=${m.drawPlan.totalTexPolyCalls}`);
    console.log(`bsrom: bank0=${m.bsrom.bankSizes[0]} B bank1=${m.bsrom.bankSizes[1]} B (${m.bsrom.bytes} B text); script ${m.script.bytes} B`);
    console.log(`composition: bgColors=${m.ppu.composition.colors.bgOpaqueUniqueMasterCount} spriteColors=${m.ppu.composition.colors.spriteOpaqueUniqueMasterCount} finalColors=${m.ppu.composition.colors.finalUniqueMasterCount} behindBg(raw=${m.ppu.composition.layers.behindBgRawPixels},hidden=${m.ppu.composition.layers.behindBgHiddenPixels},overBackdrop=${m.ppu.composition.layers.behindBgOverBackdropPixels},overOpaque=${m.ppu.composition.layers.behindBgOverOpaquePixels}) splitPixels=${m.ppu.composition.split.writeEffect.changedPixels}`);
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
            'node tools/punchout/glass-joe-prototype.mjs',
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
