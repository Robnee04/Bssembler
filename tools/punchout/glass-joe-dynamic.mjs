#!/usr/bin/env node
/* Stage 3 real-art dynamic Glass Joe fight playback prototype for Bssembler.
 *
 * Extracts real dynamic frame state from the deterministic reference NES
 * harness (real controller timeline, no RAM pokes) over the Glass Joe fight
 * window (default 2034..5400, 3367 frames), reconstructs the PPU layers with
 * the reusable software PPU/MMC2 decoder, and compiles the sequence into:
 *
 *   glass-joe-dynamic.bsrom   BSROM 1 bank layout: per-palette-state BG tiles
 *                             atlas A/B + base backdrop block, sprite atlas,
 *                             layout vertex buffers, patch blocks, frame
 *                             descriptor records, incremental BG patch stream,
 *                             precomputed sprite vertex buffers.
 *   glass-joe-dynamic.bs      generated Bscript runtime using only existing
 *                             Bssembler opcodes (ROMB, IPT16, TEXPOLY, SYN,
 *                             BTN, PUT16, RET16, arithmetic, JMP, PSH/POP) that
 *                             plays every frame at 60 Hz, handles per-frame
 *                             palette variants, behind/front sprite priority,
 *                             dynamic BG tile patches, bottom black rows,
 *                             checkpoint holds (verify mode key H + Space),
 *                             controller polling and game/HUD/audio stubs.
 *   glass-joe-dynamic-worst.bs optional fast-forward script for worst-case
 *                             performance sampling at a later frame.
 *   manifest.json             deterministic metadata, hashes, layout, schema.
 *   checkpoints/frame-*.png   reference frames (and live/diff PNGs on live run)
 *
 * Live verification uses the isolated shared live-browser harness
 * (tools/lib/live-harness.mjs) and compares every checkpoint canvas
 * pixel-exactly against the reference harness RGB frame. Node built-ins only.
 * Never modifies Bssembler engine/compiler source or the local server.
 * Generated outputs live under git-ignored punchout-assets/proto/glass-joe-dynamic/.
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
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
import { encodePngRgba, parsePng } from './png.mjs';
import {
  makeBsrom,
  parseBsrom,
  makeTextureBlock,
  parseTextureBlock,
  decodePpuFrame,
  compareRgb,
  topFrameFromCanvasRgb,
  compareCanvasToReference,
} from './title-prototype.mjs';
import { openLiveHarness, findBrowserExecutable, sleep } from '../lib/live-harness.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..', '..');

export const SCHEMA_ASSETS = 'punchout-glass-joe-dynamic-assets';
export const SCHEMA_RESULTS = 'punchout-glass-joe-dynamic-results';
export const VERSION = 1;
export const GENERATOR = 'tools/punchout/glass-joe-dynamic.mjs';
export const SCENARIO_NAME = 'glass_joe';
export const DEFAULT_START = 2034;
export const DEFAULT_END = 5400;
export const DEFAULT_OUT_DIR = path.join(ROOT, 'punchout-assets', 'proto', 'glass-joe-dynamic');
export const DEFAULT_URL = 'http://127.0.0.1:8000/index.html';
export const SCREEN_W = 256;
export const SCREEN_H = 240;
export const CANVAS_SIZE = 256;
export const BG_ATLAS_A_SIZE = 256;
export const BG_ATLAS_B_SIZE = 64;
export const BG_CELL = 8;
export const BG_KEY_INDEX = 0;
export const BG_KEY_RGB = Object.freeze([255, 0, 255]);
export const SPR_ATLAS_SIZE = 256;
export const SPR_CELL = 8;
export const SPR_KEY_INDEX = 0;
export const SPR_KEY_RGB = Object.freeze([255, 0, 255]);
export const BASE_BLOCK_W = 16;
export const BASE_BLOCK_H = 8;
export const BASE_BLOCK_BPP = 4;
export const PATCH_BLOCK_W = 32;
export const PATCH_BLOCK_H = 8;
export const PATCH_BLOCK_BPP = 4;
export const BG_ATLAS_A_OFFSET = 0;
export const BG_ATLAS_B_OFFSET = 32832;
export const BASE_BLOCK_OFFSET = 34944;
export const BG_BANK_BYTES = 35064;
export const SPR_BANK_BYTES = 32824;
export const FRAME_RECORD_BYTES = 18;
export const PATCH_ENTRY_BYTES = 26;
export const VERIFY_KEY_VK = 72; // 'H' held while executing -> checkpoint holds enabled
export const ADVANCE_KEY_VK = 32; // Space advances a held checkpoint
export const DEFAULT_SAMPLE_MS = 3000;
export const DEFAULT_CHECKPOINTS = Object.freeze([
  2034, 2059, 2066, 2068, 2094, 2100, 2839, 3004, 3020, 3048, 3069, 3096,
  3200, 3364, 4140, 4182, 4199, 4200, 5000, 5057, 5064, 5072, 5080, 5088,
  5089, 5096, 5104, 5138, 5140, 5204, 5400,
]);
export const CHECKPOINT_LABELS = Object.freeze({
  2034: 'round_start',
  2059: 'mac_punch_start',
  2066: 'player_control_punch',
  2068: 'chr_bank_boundary_overshoot_patch',
  2094: 'mac_punch_recovery_idle',
  2100: 'glass_joe_idle_stance',
  2839: 'late_idle_joe_state_19',
  3004: 'glass_joe_first_attack_start',
  3020: 'glass_joe_first_punch_windup',
  3048: 'glass_joe_first_punch_contact',
  3069: 'little_mac_hit_reaction',
  3096: 'post_hit_idle',
  3200: 'second_attack_contact',
  3364: 'joe_state_16_contact',
  4140: 'last_attack_contact',
  4182: 'joe_late_state_41',
  4199: 'split_lock_set',
  4200: 'split_stopped',
  5000: 'late_bout_front_behind_mix',
  5057: 'ko_trigger',
  5064: 'palette_fade_step1',
  5072: 'palette_fade_step2',
  5080: 'palette_fade_step3',
  5088: 'palette_fade_step4',
  5089: 'blackout_visible',
  5096: 'render_disabled',
  5104: 'gameover_state_reset',
  5138: 'loss_screen_load_black',
  5140: 'loss_screen_visible',
  5204: 'loss_screen_push_start',
  5400: 'loss_screen_stable',
});

export const RUNTIME_RAM_LAYOUT = Object.freeze({
  VBASE: 4096,
  VPATCH: 4192,
  SCRATCH: 4240,
  REC: 4272,
  BUFFERS_START: 4352,
});

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function alignUp(v, a) { return Math.ceil(v / a) * a; }
function hexByte(v) { return (v & 255).toString(16).padStart(2, '0'); }
function hexBytes(buf) { let s = ''; for (const b of buf) s += hexByte(b); return s; }
function rgbPacked(rgb) { return ((rgb[0] << 16) | (rgb[1] << 8) | rgb[2]) >>> 0; }
function rgbTriple(v) { return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; }
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function countNonBlankPixels(rgb) {
  let n = 0;
  for (let i = 0; i + 2 < rgb.length; i += 3) if (rgb[i] || rgb[i + 1] || rgb[i + 2]) n++;
  return n;
}
function cloneRgb(rgb) { return Buffer.from(rgb); }

/** Pack a palette RGB triple as little-endian RGBA uint32 for software renderer. */
function rgbToU32(rgb) {
  return ((255 << 24) | ((rgb[2] & 255) << 16) | ((rgb[1] & 255) << 8) | (rgb[0] & 255)) >>> 0;
}

// ---------------------------------------------------------------------------
// Real-ROM streaming capture + decode (no RAM pokes, real controller timeline)
// ---------------------------------------------------------------------------
function capturePpuSnapshot(p, m, completedFrame) {
  const fl = { line: p._sprLine, valid: !!p._sprValid, count: 0, entries: [] };
  if (p._sprValid && p._sprLine === 0) {
    fl.count = p._sprCount;
    for (let i = 0; i < p._sprCount; i++) {
      const e = p._sprEntries[i];
      fl.entries.push({
        index: e.index, x: e.x, palette: e.palette, priority: e.priority,
        colors: Array.from(e.colors),
      });
    }
  }
  return {
    completedFrame,
    ppuFrame: p.frame,
    ppu: {
      ctrl: p.ctrl & 0xff, mask: p.mask & 0xff, status: p.status & 0xff,
      oamAddr: p.oamAddr & 0xff, v: p.v & 0x7fff, t: p.t & 0x7fff,
      fineX: p.fineX & 7, w: p.w & 1, readBuffer: p.readBuffer & 0xff,
      mirroring: p.mirroring,
      palette: Array.from(p.palette),
      vram: Buffer.from(p.vram),
      oam: Buffer.from(p.oam),
      firstLineSprites: fl,
    },
    mapper: {
      prgBank: m.prgBank & 0x0f,
      chrBank0FD: m.chrBank0FD & 0x1f, chrBank0FE: m.chrBank0FE & 0x1f,
      chrBank1FD: m.chrBank1FD & 0x1f, chrBank1FE: m.chrBank1FE & 0x1f,
      latch0: m.latch0 === 0xfe ? 0xfe : 0xfd,
      latch1: m.latch1 === 0xfe ? 0xfe : 0xfd,
      mirroring: m.mirroring,
    },
  };
}

/**
 * Replay the locked glass_joe scenario once through the reference harness and
 * process every completed frame in [startFrame, endFrame] inline:
 *   - capture the authentic PPU/MMC2 start-of-frame state + visible writes/DMA
 *   - decode the frame with decodePpuFrame (reused from title-prototype)
 *   - compare decoder RGB with the reference harness framebuffer
 *   - collect provisional BG screen-tile cells, sprite pattern cells / quads,
 *     palette states and per-frame reference hashes.
 * Reference RGB buffers are retained only for checkpoint frames; for frames
 * whose top-left 16x8 overshoot prefix differs, the 16x8 objective pixels are
 * retained for a patch block. Memory stays small.
 */
export function captureAndExtractWindow(rom, options = {}) {
  const start = options.start ?? DEFAULT_START;
  const end = options.end ?? DEFAULT_END;
  const checkpoints = Array.from(new Set(options.checkpoints || DEFAULT_CHECKPOINTS))
    .filter((f) => f >= start && f <= end).sort((a, b) => a - b);
  const checkpointSet = new Set(checkpoints);
  const scenario = getScenario(SCENARIO_NAME);
  const entries = parseInputSpec(scenario.inputs, `${scenario.name} inputs`);

  const nes = new NES(rom, { traceApu: false });
  const p = nes.ppu;
  const m = nes.mapper;
  const origTickDot = p.tickDot;
  const origCpuWrite = p.cpuWrite;
  const origWriteDma = p.writeDma;

  // Snapshot objects keyed by completed frame; only a couple live at once.
  const pending = new Map();
  let active = null;
  p.tickDot = function patchedTickDot() {
    origTickDot.call(p);
    if (p.frame >= start - 1 && p.frame <= end - 1 && p.scanline === 0 && p.dot === 0) {
      const cf = p.frame + 1;
      if (cf >= start && cf <= end && !pending.has(cf)) {
        const obj = { snap: capturePpuSnapshot(p, m, cf), writes: [], dmaEvents: [] };
        pending.set(cf, obj);
        active = obj;
      }
    }
  };
  p.cpuWrite = function patchedCpuWrite(reg, value) {
    if (active && p.frame === active.snap.ppuFrame && p.scanline <= SCREEN_H - 1) {
      active.writes.push({ scanline: p.scanline, dot: p.dot, reg: reg & 7, value: value & 0xff });
    }
    return origCpuWrite.call(p, reg, value);
  };
  p.writeDma = function patchedWriteDma(bytes) {
    if (active && p.frame === active.snap.ppuFrame && p.scanline <= SCREEN_H - 1) {
      active.dmaEvents.push({ scanline: p.scanline, dot: p.dot, bytes: Buffer.from(bytes) });
    }
    return origWriteDma.call(p, bytes);
  };

  const frames = [];
  const bgCellMap = new Map();
  const bgCells = [];
  const spriteCellMap = new Map();
  const spriteCells = [];
  const paletteStateMap = new Map();
  const paletteStates = [];
  const checkpointReferenceRgb = new Map();
  const checkpointsInfo = [];
  let mismatchedDecoderFrames = 0;
  let overshootPatchedFrames = 0;
  let nonTopLeftMismatchFrames = 0;
  let maxOvershootDots = 0;
  let totalPatchPixels = 0;
  const ramFieldLog = [];
  const animEvents = { hitEvents: 0, koTrigger: 0, paletteFade: 0 };

  let cursor = 0;
  try {
    for (let frame = 1; frame <= end; frame++) {
      cursor = applyInputsUpToFrame(nes, entries, cursor, frame);
      nes.stepFrame();
      if (frame < start) continue;
      const obj = pending.get(frame);
      pending.delete(frame);
      if (!obj) throw new Error(`missing PPU snapshot for frame ${frame}`);
      // Decode frame output (rendered during PPU frame frame-1).
      const dec = decodePpuFrame(obj.snap, rom, { writes: obj.writes, dmaEvents: obj.dmaEvents });
      const refRgb = Buffer.from(p.getFrameRgb());
      const refSha = sha256(refRgb);
      const refNonBlank = countNonBlankPixels(refRgb);
      const afterDot = (p.frame === frame && p.scanline === 0) ? p.dot : 0;
      if (afterDot > maxOvershootDots) maxOvershootDots = afterDot;

      // Compare decoder (state S_{f-1}) to reference; any mismatch must be inside
      // top-left 16x8 overshoot prefix, recorded for an exact opaque patch quad.
      let mismatchCount = 0;
      let mismatchOutside = 0;
      let firstBad = null;
      for (let py = 0; py < SCREEN_H; py++) {
        for (let px = 0; px < SCREEN_W; px++) {
          const o = (py * SCREEN_W + px) * 3;
          if (dec.rgb[o] === refRgb[o] && dec.rgb[o + 1] === refRgb[o + 1] && dec.rgb[o + 2] === refRgb[o + 2]) continue;
          mismatchCount++;
          if (px >= PATCH_BLOCK_W || py >= PATCH_BLOCK_H) {
            mismatchOutside++;
            if (!firstBad) firstBad = [px, py];
          }
        }
      }
      if (mismatchCount > 0) {
        mismatchedDecoderFrames++;
        if (mismatchOutside > 0) {
          nonTopLeftMismatchFrames++;
          throw new Error(`decoder mismatch outside top-left ${PATCH_BLOCK_W}x${PATCH_BLOCK_H} patch at frame ${frame}: ${mismatchCount} px (${mismatchOutside} outside, first ${JSON.stringify(firstBad)})`);
        }
        overshootPatchedFrames++;
        totalPatchPixels += mismatchCount;
      }
      let patchPixels = null;
      if (mismatchCount > 0) {
        patchPixels = Buffer.alloc(PATCH_BLOCK_W * PATCH_BLOCK_H * 3);
        for (let y = 0; y < PATCH_BLOCK_H; y++) {
          for (let x = 0; x < PATCH_BLOCK_W; x++) {
            const s = (y * SCREEN_W + x) * 3;
            const d = (y * PATCH_BLOCK_W + x) * 3;
            patchPixels[d] = refRgb[s]; patchPixels[d + 1] = refRgb[s + 1]; patchPixels[d + 2] = refRgb[s + 2];
          }
        }
      }

      // Palette state (raw 32-byte PPU palette RAM snapshot).
      const palRaw = dec.finalState.palette.map((x) => x & 0x3f);
      // Use the start-of-frame palette (dec.finalState palette may include mid-frame
      // writes; reference frames use start palette + mid writes handled by decoder;
      // palette variant is the effective start palette for the frame).
      const startPal = obj.snap.ppu.palette.map((x) => x & 0x3f);
      const palForState = startPal;
      const palKey = palForState.map(hexByte).join('');
      let palState = paletteStateMap.get(palKey);
      if (!palState) {
        palState = {
          id: paletteStates.length,
          hash: sha256(Buffer.from(palForState)),
          rawHex: palKey,
          palette: palForState.slice(),
          firstFrame: frame,
          frameCount: 0,
        };
        paletteStateMap.set(palKey, palState);
        paletteStates.push(palState);
      }
      palState.frameCount++;

      // BG screen-space 8x8 slot cells (palette id + color index slot, independent of RGB).
      const grid = new Uint16Array(32 * 30);
      const bgSlot = new Uint8Array(SCREEN_W * SCREEN_H);
      for (let px = 0; px < SCREEN_W * SCREEN_H; px++) {
        if (!dec.layers.bgOpaque[px]) { bgSlot[px] = 0; continue; }
        const master = dec.layers.bg[px] & 0x3f;
        const palId = dec.layers.bgPaletteId[px];
        let ci = 1;
        for (let c = 1; c < 4; c++) if ((startPal[palId * 4 + c] & 0x3f) === master) { ci = c; break; }
        bgSlot[px] = 1 + palId * 3 + (ci - 1);
      }
      let nonEmptyTiles = 0;
      for (let ty = 0; ty < 30; ty++) {
        for (let tx = 0; tx < 32; tx++) {
          let nonEmpty = false;
          const pat = Buffer.alloc(64);
          for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
              const v = bgSlot[(ty * 8 + y) * SCREEN_W + tx * 8 + x];
              pat[y * 8 + x] = v;
              if (v) nonEmpty = true;
            }
          }
          if (!nonEmpty) continue;
          nonEmptyTiles++;
          const key = hexBytes(pat);
          let cell = bgCellMap.get(key);
          if (!cell) {
            cell = { provId: bgCells.length + 1, key, pattern: pat, frameCount: 0 };
            bgCellMap.set(key, cell);
            bgCells.push(cell);
          }
          cell.frameCount++;
          grid[ty * 32 + tx] = cell.provId;
        }
      }

      // Sprite draw records + slot cells (8x8 only in this trace; flips apply in grid rows).
      const spriteRecords = [];
      const grids = [...dec.spriteGrids.values()].sort((a, b) => a.oamIndex - b.oamIndex);
      for (const g of grids) {
        if (g.height !== 8) throw new Error(`unsupported sprite height ${g.height} at frame ${frame}`);
        let anyOpaque = false;
        const pat = Buffer.alloc(64);
        for (let r = 0; r < 8; r++) {
          const row = g.rows[r];
          for (let c = 0; c < 8; c++) {
            const cv = row ? (row[c] & 3) : 0;
            if (cv) anyOpaque = true;
            pat[r * 8 + c] = cv === 0 ? 0 : (1 + (g.palette & 3) * 3 + (cv - 1));
          }
        }
        if (!anyOpaque) continue;
        const key = hexBytes(pat);
        let cell = spriteCellMap.get(key);
        if (!cell) {
          cell = { id: spriteCells.length, key, pattern: pat, frameCount: 0 };
          spriteCellMap.set(key, cell);
          spriteCells.push(cell);
        }
        cell.frameCount++;
        const x = g.oamX;
        const y = g.oamY + 1;
        const wVis = Math.max(0, Math.min(8, SCREEN_W - x));
        const hVis = Math.max(0, Math.min(8, SCREEN_H - y));
        if (wVis <= 0 || hVis <= 0) continue;
        spriteRecords.push({
          oamIndex: g.oamIndex, x, y, wVis, hVis,
          cellProv: cell.id, palette: g.palette & 3, priority: !!g.priority,
        });
      }

      // Event flags from real trace RAM (£50/$90/$00) for audio/HUD stubs.
      const macState = nes.ram[0x50] & 0xff;
      const joeState = nes.ram[0x90] & 0xff;
      const flow = nes.ram[0x00] & 0xff;
      let audioEvent = 0;
      if (flow === 0xfd && (frame === start || (frames.length && frames[frames.length - 1].flow !== 0xfd))) {
        audioEvent = 3; animEvents.koTrigger++;
      } else if ((macState === 0x09 && (!frames.length || frames[frames.length - 1].macState !== 0x09))) {
        audioEvent = 1; animEvents.hitEvents++;
      } else if ((macState === 0x10 || macState === 0x11 || macState === 0x90 || macState === 0x91)
        && (frames.length && frames[frames.length - 1].macState !== macState)) {
        audioEvent = 2; animEvents.hitEvents++;
      } else if ((joeState === 0x15 || joeState === 0x16)
        && (frames.length && frames[frames.length - 1].joeState !== joeState)) {
        audioEvent = 1; animEvents.hitEvents++;
      }

      const frameRec = {
        frame,
        paletteStateId: palState.id,
        paletteKey: palKey,
        layoutId: refNonBlank === 0 ? 2 : (nonEmptyTiles <= 200 ? 1 : 0),
        nonEmptyTiles,
        grid,
        spriteRecords,
        refSha256: refSha,
        refNonBlank,
        needPatch: mismatchCount > 0,
        patchPixels,
        overshootDots: afterDot,
        macState,
        joeState,
        flow,
        audioEvent,
        controllerMask: nes.controllers && nes.controllers[0] ? nes.controllers[0].buttons : null,
      };
      frames.push(frameRec);
      if (checkpointSet.has(frame)) {
        checkpointReferenceRgb.set(frame, cloneRgb(refRgb));
        checkpointsInfo.push({
          frame,
          label: CHECKPOINT_LABELS[frame] || null,
          sha256: refSha,
          nonBlankPixels: refNonBlank,
          paletteStateId: palState.id,
          layoutId: frameRec.layoutId,
          nonEmptyTiles,
          needPatch: mismatchCount > 0,
          overshootDots: afterDot,
          audioEvent,
        });
      }
      if (ramFieldLog.length < 0) ramFieldLog.push({ frame, macState, joeState, flow });
    }
  } finally {
    p.tickDot = origTickDot;
    p.cpuWrite = origCpuWrite;
    p.writeDma = origWriteDma;
  }
  if (frames.length !== end - start + 1) throw new Error(`captured ${frames.length} frames, expected ${end - start + 1}`);

  return {
    start, end, checkpoints,
    rom: {
      file: rom.path ? path.basename(rom.path) : 'punchout.nes',
      sha256: rom.sha256 || null,
      mapper: rom.header ? rom.header.mapper : null,
      prgBanks: rom.prg ? rom.prg.length / 8192 : null,
      chrBanks: rom.chr ? rom.chr.length / 4096 : null,
    },
    frames,
    bgCells,
    spriteCells,
    paletteStates,
    checkpointReferenceRgb,
    checkpointsInfo,
    inputs: timelineToSummary(entries),
    decoderStats: {
      frames: frames.length,
      rawDecoderMismatchFrames: mismatchedDecoderFrames,
      overshootPatchedFrames,
      nonTopLeftMismatchFrames,
      totalPatchPixels,
      maxOvershootDots,
    },
    animEvents,
  };
}

// ---------------------------------------------------------------------------
// Vertex / UV encoding helpers
// ---------------------------------------------------------------------------
function uvBytesForCell(atlas, localCell) {
  const cols = atlas === 'A' ? 32 : 8;
  const col = localCell % cols;
  const row = Math.floor(localCell / cols);
  const u0 = col * 128; // 8 texels * 16 Q12.4
  const v0 = row * 128;
  const u1 = u0 + 128;
  const v1 = v0 + 128;
  const seq = [[u0, v0], [u1, v0], [u1, v1], [u0, v0], [u1, v1], [u0, v1]];
  const out = Buffer.alloc(24);
  for (let i = 0; i < 6; i++) {
    out.writeUInt16LE(seq[i][0] & 0xffff, i * 4);
    out.writeUInt16LE(seq[i][1] & 0xffff, i * 4 + 2);
  }
  return out;
}

function encodeQuadVertexBytes({ x0, y0, x1, y1, u0, v0, u1, v1 }) {
  const qx0 = x0 * 128;
  const qx1 = x1 >= 256 ? 32767 : x1 * 128;
  const qy0 = y0 * 128;
  const qy1 = y1 >= 256 ? 32767 : y1 * 128;
  const seq = [
    [qx0, qy0, u0, v0],
    [qx1, qy0, u1, v0],
    [qx1, qy1, u1, v1],
    [qx0, qy0, u0, v0],
    [qx1, qy1, u1, v1],
    [qx0, qy1, u0, v1],
  ];
  const out = Buffer.alloc(48);
  for (let i = 0; i < 6; i++) {
    out.writeInt16LE(seq[i][0], i * 8);
    out.writeInt16LE(seq[i][1], i * 8 + 2);
    out.writeInt16LE(seq[i][2], i * 8 + 4);
    out.writeInt16LE(seq[i][3], i * 8 + 6);
  }
  return out;
}

function makeBaseVertexBytes() {
  const black = encodeQuadVertexBytes({ x0: 0, y0: 0, x1: 256, y1: 256, u0: 0, v0: 0, u1: 128, v1: 128 });
  const backdrop = encodeQuadVertexBytes({ x0: 0, y0: 0, x1: 256, y1: 240, u0: 128, v0: 0, u1: 256, v1: 128 });
  return Buffer.concat([black, backdrop]);
}
function makePatchQuadVertexBytes() {
  return encodeQuadVertexBytes({ x0: 0, y0: 0, x1: PATCH_BLOCK_W, y1: PATCH_BLOCK_H, u0: 0, v0: 0, u1: PATCH_BLOCK_W * 16, v1: PATCH_BLOCK_H * 16 });
}

function buildPatchBlock(pixelsRgb, width = PATCH_BLOCK_W, height = PATCH_BLOCK_H) {
  const unique = new Map();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const packed = ((pixelsRgb[o] << 16) | (pixelsRgb[o + 1] << 8) | pixelsRgb[o + 2]) >>> 0;
      unique.set(packed, rgbTriple(packed));
    }
  }
  if (unique.size > 16) throw new Error(`patch block uses ${unique.size} colors (>16)`);
  const entries = [...unique.entries()].sort((a, b) => a[0] - b[0]);
  const palette = new Array(16).fill(null).map(() => [0, 0, 0]);
  const map = new Map();
  entries.forEach(([packed, rgb], i) => { palette[i] = rgb; map.set(packed, i); });
  const indices = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const packed = ((pixelsRgb[o] << 16) | (pixelsRgb[o + 1] << 8) | pixelsRgb[o + 2]) >>> 0;
      indices[y * width + x] = map.get(packed);
    }
  }
  const block = makeTextureBlock(width, height, PATCH_BLOCK_BPP, palette, null, (x, y) => indices[y * width + x]);
  return { block, palette, indices, uniqueColors: unique.size };
}

// ---------------------------------------------------------------------------
// Asset builder: decoded frames -> atlas/palette/layout/patch/vertex assets
// ---------------------------------------------------------------------------
export function buildDynamicAssetsFromExtraction(ext, options = {}) {
  const { start, end, frames, bgCells, spriteCells, paletteStates, checkpoints } = ext;
  const checkpointSet = new Set(checkpoints);

  // --- BG cell atlas assignment (transparent cell 0 reserved in A and B) ---
  if (bgCells.length > 1023 + 63) throw new Error(`BG cells ${bgCells.length} exceed 4bpp atlas capacity 1086`);
  const sortedBgCells = bgCells.slice().sort((a, b) => (b.frameCount - a.frameCount) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const aCells = sortedBgCells.slice(0, Math.min(1023, sortedBgCells.length));
  const bCells = sortedBgCells.slice(aCells.length);
  if (bCells.length > 63) throw new Error(`BG B atlas cells ${bCells.length} exceed 63`);
  const bgAssign = new Map();
  aCells.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  bCells.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  aCells.forEach((c, i) => bgAssign.set(c.provId, { atlas: 'A', local: i + 1 }));
  bCells.forEach((c, i) => bgAssign.set(c.provId, { atlas: 'B', local: i + 1 }));

  // BG atlas index planes (Uint8Array palette indices 0..12).
  const atlasAIndices = new Uint8Array(256 * 256);
  const atlasBIndices = new Uint8Array(64 * 64);
  for (const c of bgCells) {
    const a = bgAssign.get(c.provId);
    const cols = a.atlas === 'A' ? 32 : 8;
    const cw = a.atlas === 'A' ? 256 : 64;
    const col = a.local % cols, row = Math.floor(a.local / cols);
    const idx = a.atlas === 'A' ? atlasAIndices : atlasBIndices;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) idx[(row * 8 + y) * cw + (col * 8 + x)] = c.pattern[y * 8 + x];
  }

  // --- Sprite cell atlas assignment (305 cells -> 32x32 grid cells, local 0..) ---
  if (spriteCells.length > 1024) throw new Error(`sprite cells ${spriteCells.length} exceed 1024 atlas capacity`);
  const spriteSorted = spriteCells.slice().sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const spriteAssign = new Map();
  spriteSorted.forEach((c, i) => spriteAssign.set(c.id, i));
  const spriteAtlasIndices = new Uint8Array(256 * 256);
  for (const c of spriteCells) {
    const local = spriteAssign.get(c.id);
    const col = local % 32, row = Math.floor(local / 32);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) spriteAtlasIndices[(row * 8 + y) * 256 + (col * 8 + x)] = c.pattern[y * 8 + x];
  }

  // --- Palette state blocks ---
  function paletteBlocksForState(st) {
    const pal = st.palette;
    const bgPalette = new Array(16).fill(null).map(() => [0, 0, 0]);
    bgPalette[0] = BG_KEY_RGB.slice();
    for (let p = 0; p < 4; p++) {
      for (let ci = 1; ci <= 3; ci++) {
        const slot = 1 + p * 3 + (ci - 1);
        const nes = pal[p * 4 + ci] & 0x3f;
        bgPalette[slot] = NES_PALETTE_RGB[nes].slice();
      }
    }
    const sprPalette = new Array(16).fill(null).map(() => [0, 0, 0]);
    sprPalette[0] = SPR_KEY_RGB.slice();
    for (let p = 0; p < 4; p++) {
      for (let ci = 1; ci <= 3; ci++) {
        const slot = 1 + p * 3 + (ci - 1);
        const nes = pal[0x10 + p * 4 + ci] & 0x3f;
        sprPalette[slot] = NES_PALETTE_RGB[nes].slice();
      }
    }
    const backdropNes = pal[0] & 0x3f;
    const backdropRgb = NES_PALETTE_RGB[backdropNes].slice();
    const basePalette = new Array(16).fill(null).map(() => [0, 0, 0]);
    basePalette[0] = [0, 0, 0];
    basePalette[1] = backdropRgb;
    const bgBlockA = makeTextureBlock(256, 256, 4, bgPalette, BG_KEY_INDEX, (x, y) => atlasAIndices[y * 256 + x]);
    const bgBlockB = makeTextureBlock(64, 64, 4, bgPalette, BG_KEY_INDEX, (x, y) => atlasBIndices[y * 64 + x]);
    const baseBlock = makeTextureBlock(BASE_BLOCK_W, BASE_BLOCK_H, BASE_BLOCK_BPP, basePalette, null, (x) => (x < 8 ? 0 : 1));
    const sprBlock = makeTextureBlock(256, 256, 4, sprPalette, SPR_KEY_INDEX, (x, y) => spriteAtlasIndices[y * 256 + x]);
    return { bgPalette, sprPalette, backdropNes, backdropRgb, basePalette, bgBlockA, bgBlockB, baseBlock, sprBlock };
  }
  assert(paletteStates.length >= 1 && paletteStates.length <= 64, 'palette state count out of range');
  const paletteBlockData = paletteStates.map(paletteBlocksForState);

  // --- Layout slot lists ---
  const layouts = [0, 1, 2].map((id) => ({
    id,
    name: id === 0 ? 'arena' : id === 1 ? 'loss' : 'none',
    slots: [],
    bSlots: [],
    slotToB: new Map(),
    bufA: null,
    bufB: null,
    drawCalls: [],
  }));
  for (let lid = 0; lid < 2; lid++) {
    const posSet = new Set();
    for (const fr of frames) {
      if (fr.layoutId !== lid) continue;
      for (let p = 0; p < 960; p++) if (fr.grid[p] !== 0) posSet.add(p);
    }
    const positions = [...posSet].sort((a, b) => a - b);
    layouts[lid].slots = positions.map((p) => ({ tx: p % 32, ty: Math.floor(p / 32) }));
    const bSet = new Set();
    for (const fr of frames) {
      if (fr.layoutId !== lid) continue;
      for (const p of positions) {
        const prov = fr.grid[p];
        if (!prov) continue;
        const a = bgAssign.get(prov);
        if (a.atlas === 'B') bSet.add(p);
      }
    }
    layouts[lid].bSlots = [...bSet].sort((a, b) => a - b).map((p) => ({ tx: p % 32, ty: Math.floor(p / 32) }));
    layouts[lid].slots.forEach((_, i) => {});
    const slotPos = new Map(positions.map((p, i) => [p, i]));
    layouts[lid].bSlots.forEach((s, bi) => {
      const p = s.ty * 32 + s.tx;
      layouts[lid].slotToB.set(slotPos.get(p), bi);
    });
  }

  // --- Allocate layout RAM buffers and init vertex bytes ---
  let ramNext = alignUp(RUNTIME_RAM_LAYOUT.BUFFERS_START, 16);
  const MAX_RAM = 65536;
  function allocBuffer(bytes) {
    const addr = alignUp(ramNext, 16);
    ramNext = addr + bytes.length;
    if (ramNext > MAX_RAM) throw new Error(`RAM overflow allocating ${bytes.length} bytes (end ${ramNext} > ${MAX_RAM})`);
    return { ramAddr: addr, bytes, length: bytes.length };
  }
  for (let lid = 0; lid < 2; lid++) {
    const L = layouts[lid];
    const aBytes = Buffer.concat(L.slots.map((s) => encodeQuadVertexBytes({ x0: s.tx * 8, y0: s.ty * 8, x1: s.tx * 8 + 8, y1: s.ty * 8 + 8, u0: 0, v0: 0, u1: 128, v1: 128 })));
    const bBytes = Buffer.concat(L.bSlots.map((s) => encodeQuadVertexBytes({ x0: s.tx * 8, y0: s.ty * 8, x1: s.tx * 8 + 8, y1: s.ty * 8 + 8, u0: 0, v0: 0, u1: 128, v1: 128 })));
    L.bufA = aBytes.length ? allocBuffer(aBytes) : { ramAddr: 0, bytes: aBytes, length: 0 };
    L.bufB = bBytes.length ? allocBuffer(bBytes) : { ramAddr: 0, bytes: bBytes, length: 0 };
  }

  // --- Per-frame BG patch entries from layout state transitions ---
  function makePatchEntry(destAddr, uv24) {
    const e = Buffer.alloc(PATCH_ENTRY_BYTES);
    e.writeUInt16LE(destAddr & 0xffff, 0);
    uv24.copy(e, 2);
    return e;
  }
  const currentStates = new Map([[0, new Array(layouts[0].slots.length).fill(null)], [1, new Array(layouts[1].slots.length).fill(null)]]);
  const patchEntriesPerFrame = [];
  let totalPatchEntries = 0, maxPatchEntriesPerFrame = 0, totalSetEntries = 0, totalClearEntries = 0;
  const transparentUV = { A: uvBytesForCell('A', 0), B: uvBytesForCell('B', 0) };
  for (const fr of frames) {
    const entries = [];
    const lid = fr.layoutId;
    if (lid === 0 || lid === 1) {
      const L = layouts[lid];
      const cur = currentStates.get(lid);
      for (let si = 0; si < L.slots.length; si++) {
        const slot = L.slots[si];
        const prov = fr.grid[slot.ty * 32 + slot.tx];
        const target = prov ? bgAssign.get(prov) : null;
        const old = cur[si];
        const same = (old === null && target === null) || (old && target && old.atlas === target.atlas && old.local === target.local);
        if (same) continue;
        if (old !== null) {
          const base = old.atlas === 'A' ? L.bufA.ramAddr : L.bufB.ramAddr;
          const slotIdx = old.atlas === 'A' ? si : L.slotToB.get(si);
          if (slotIdx !== undefined) {
            entries.push(makePatchEntry(base + slotIdx * 48 + 4, transparentUV[old.atlas]));
            totalClearEntries++;
          }
        }
        if (target !== null) {
          const base = target.atlas === 'A' ? L.bufA.ramAddr : L.bufB.ramAddr;
          const slotIdx = target.atlas === 'A' ? si : L.slotToB.get(si);
          if (slotIdx === undefined) throw new Error(`missing B slot mapping layout ${lid} slot ${si}`);
          entries.push(makePatchEntry(base + slotIdx * 48 + 4, uvBytesForCell(target.atlas, target.local)));
          totalSetEntries++;
        }
        cur[si] = target;
      }
    }
    patchEntriesPerFrame.push(entries);
    totalPatchEntries += entries.length;
    if (entries.length > maxPatchEntriesPerFrame) maxPatchEntriesPerFrame = entries.length;
  }

  // --- Sprite draw states (dedup precomputed vertex buffers) ---
  const spriteStates = [];
  const spriteStateMap = new Map();
  const frameSpriteStateIdx = [];
  let maxBehindQuads = 0, maxFrontQuads = 0;
  function spriteStateFromFrame(fr) {
    if (fr.layoutId === 2) return 0; // opaque blackout/black frames: no sprites needed
    const behindRecs = [];
    const frontRecs = [];
    for (const rec of fr.spriteRecords) {
      const entry = { ...rec, local: spriteAssign.get(rec.cellProv) };
      if (rec.priority) behindRecs.push(entry); else frontRecs.push(entry);
    }
    behindRecs.sort((a, b) => b.oamIndex - a.oamIndex);
    frontRecs.sort((a, b) => b.oamIndex - a.oamIndex);
    function vertexBytes(recs) {
      return Buffer.concat(recs.map((r) => {
        const col = r.local % 32, row = Math.floor(r.local / 32);
        const u0 = col * 128, v0 = row * 128;
        return encodeQuadVertexBytes({
          x0: r.x, y0: r.y, x1: r.x + r.wVis, y1: r.y + r.hVis,
          u0, v0, u1: u0 + r.wVis * 16, v1: v0 + r.hVis * 16,
        });
      }));
    }
    const behindBytes = vertexBytes(behindRecs);
    const frontBytes = vertexBytes(frontRecs);
    if (behindRecs.length > maxBehindQuads) maxBehindQuads = behindRecs.length;
    if (frontRecs.length > maxFrontQuads) maxFrontQuads = frontRecs.length;
    if (behindRecs.length > 127 || frontRecs.length > 127) throw new Error('sprite call >127 quads');
    let key = sha256(Buffer.concat([behindBytes, frontBytes])) + ':' + behindBytes.length + ':' + frontBytes.length;
    let idx = spriteStateMap.get(key);
    if (idx === undefined) {
      idx = spriteStates.length;
      spriteStateMap.set(key, idx);
      spriteStates.push({ id: idx, behindBytes, frontBytes, behindQuads: behindRecs.length, frontQuads: frontRecs.length });
    }
    return idx;
  }
  for (const fr of frames) frameSpriteStateIdx.push(spriteStateFromFrame(fr));
  for (const st of spriteStates) {
    if (st.behindQuads > maxBehindQuads) maxBehindQuads = st.behindQuads;
    if (st.frontQuads > maxFrontQuads) maxFrontQuads = st.frontQuads;
  }
  const spriteBehindBuf = allocBuffer(Buffer.alloc(maxBehindQuads * 48));
  const spriteFrontBuf = allocBuffer(Buffer.alloc(maxFrontQuads * 48));
  const ramUsedBytes = ramNext;

  // --- Patch quad blocks for decoder overshoot frames ---
  const patchBlocks = [];
  const framePatchQuadOffset = new Array(frames.length).fill(0xffff);
  let patchBlockNextOffset = 0;
  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i];
    if (!fr.needPatch) continue;
    const pb = buildPatchBlock(fr.patchPixels);
    framePatchQuadOffset[i] = patchBlockNextOffset;
    patchBlocks.push({ frame: fr.frame, block: pb.block, palette: pb.palette, uniqueColors: pb.uniqueColors, offset: patchBlockNextOffset });
    patchBlockNextOffset += pb.block.length;
  }
  const patchBlockByteSize = patchBlocks.length ? patchBlocks[0].block.length : (8 + 16 * 3 + (PATCH_BLOCK_W * 4 / 8) * PATCH_BLOCK_H);

  // --- Sprite atlas cell/slot info & base/patch vertex bytes ---
  const baseVertexBytes = makeBaseVertexBytes();
  const patchVertexBytes = makePatchQuadVertexBytes();

  // --- Bank assignment and packing ---
  const N = paletteStates.length;
  const recordBank = 0;
  const bgBankBase = 1;
  const sprBankBase = 1 + N;
  const patchBlockBank = 1 + 2 * N;
  const banks = {};
  const bankRoles = [];
  function setBank(bank, buf, role, extra = {}) {
    if (bank < 0 || bank > 255) throw new Error(`ROM bank out of range: ${bank}`);
    if (buf.length > 65536) throw new Error(`bank ${bank} length ${buf.length} > 65536`);
    let last = buf.length - 1;
    while (last >= 0 && buf[last] === 0) last--;
    const declared = Math.max(0, last + 1);
    if (declared === 0) return;
    banks[bank] = buf;
    bankRoles.push({ bank, role, footprintBytes: buf.length, declaredBytes: declared, sha256: sha256(buf.subarray(0, declared) || buf), ...extra });
  }

  // Frame record bank (placeholder filled after data banks packed).
  let frameRecordBuf = Buffer.alloc(frames.length * FRAME_RECORD_BYTES);

  // Palette-state BG and sprite atlas banks.
  for (let p = 0; p < N; p++) {
    const pb = paletteBlockData[p];
    const bgBuf = Buffer.alloc(BG_BANK_BYTES);
    pb.bgBlockA.copy(bgBuf, BG_ATLAS_A_OFFSET);
    pb.bgBlockB.copy(bgBuf, BG_ATLAS_B_OFFSET);
    pb.baseBlock.copy(bgBuf, BASE_BLOCK_OFFSET);
    setBank(bgBankBase + p, bgBuf, 'bg-atlas-base', { paletteState: p });
    const sprBuf = Buffer.alloc(SPR_BANK_BYTES);
    pb.sprBlock.copy(sprBuf, 0);
    setBank(sprBankBase + p, sprBuf, 'sprite-atlas', { paletteState: p });
  }

  // Patch block bank: patch blocks + base quad vertices + patch quad vertices.
  const patchBlockParts = [];
  let patchBlockOff = 0;
  for (const pb of patchBlocks) {
    patchBlockParts.push({ offset: patchBlockOff, buf: pb.block });
    patchBlockOff += pb.block.length;
  }
  const baseVertOffset = alignUp(patchBlockOff, 16);
  const patchVertOffset = alignUp(baseVertOffset + baseVertexBytes.length, 16);
  const patchBlockBankLen = patchVertOffset + patchVertexBytes.length;
  const patchBlockBuf = Buffer.alloc(patchBlockBankLen);
  for (const part of patchBlockParts) part.buf.copy(patchBlockBuf, part.offset);
  baseVertexBytes.copy(patchBlockBuf, baseVertOffset);
  patchVertexBytes.copy(patchBlockBuf, patchVertOffset);
  setBank(patchBlockBank, patchBlockBuf, 'patch-blocks-base-patch-vertices', {
    patchBlockCount: patchBlocks.length,
    baseVerticesOffset: baseVertOffset,
    patchVerticesOffset: patchVertOffset,
  });

  // Layout init buffer banks.
  let nextBank = patchBlockBank + 1;
  const layoutInitPacking = [];
  for (let lid = 0; lid < 2; lid++) {
    for (const which of ['bufA', 'bufB']) {
      const b = layouts[lid][which];
      if (!b || b.length === 0) { b.initBank = null; b.initOffset = 0; continue; }
      b.initBank = nextBank;
      b.initOffset = 0;
      setBank(nextBank, Buffer.from(b.bytes), `layout-init-${layouts[lid].name}-${which}`, { layoutId: lid, buffer: which });
      nextBank++;
    }
  }
  // Pack layout init buffers one per bank for simplicity (max 4 banks; footprint small).

  // Sprite data banks.
  let curBank = 0, curOff = 0, curBuf = null;
  for (const st of spriteStates) {
    const total = st.behindBytes.length + st.frontBytes.length;
    if (total > 65536) throw new Error('sprite state too large');
    if (total === 0) { st.dataBank = 0; st.behindOffset = 0; st.frontOffset = 0; continue; }
    if (!curBuf || curOff + total > 65536) {
      if (curBuf) setBank(curBank, Buffer.from(curBuf.subarray(0, curOff)), 'sprite-vertex-data', { dataBytes: curOff });
      curBank = nextBank++;
      curBuf = Buffer.alloc(65536);
      curOff = 0;
    }
    st.dataBank = curBank;
    st.behindOffset = curOff;
    st.behindBytes.copy(curBuf, curOff);
    curOff += st.behindBytes.length;
    st.frontOffset = curOff;
    st.frontBytes.copy(curBuf, curOff);
    curOff += st.frontBytes.length;
  }
  if (curBuf) setBank(curBank, Buffer.from(curBuf.subarray(0, curOff)), 'sprite-vertex-data', { dataBytes: curOff });

  // Patch data banks.
  curBank = 0; curOff = 0; curBuf = null;
  const framePatchLoc = [];
  for (let i = 0; i < frames.length; i++) {
    const entries = patchEntriesPerFrame[i];
    const bytesLen = entries.length * PATCH_ENTRY_BYTES;
    if (bytesLen === 0) { framePatchLoc.push({ bank: 0, offset: 0, count: 0 }); continue; }
    if (bytesLen > 65536) throw new Error(`frame ${frames[i].frame} patch stream ${bytesLen} B > bank`);
    if (!curBuf || curOff + bytesLen > 65536) {
      if (curBuf) setBank(curBank, Buffer.from(curBuf.subarray(0, curOff)), 'bg-patch-data', { dataBytes: curOff });
      curBank = nextBank++;
      curBuf = Buffer.alloc(65536);
      curOff = 0;
    }
    const off = curOff;
    for (const e of entries) { e.copy(curBuf, curOff); curOff += e.length; }
    framePatchLoc.push({ bank: curBank, offset: off, count: entries.length });
  }
  if (curBuf) setBank(curBank, Buffer.from(curBuf.subarray(0, curOff)), 'bg-patch-data', { dataBytes: curOff });
  const usedBankCount = nextBank;
  if (usedBankCount > 256) throw new Error(`ROM bank budget exceeded: needs ${usedBankCount} banks > 256`);

  // Frame records.
  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i];
    const st = spriteStates[frameSpriteStateIdx[i]];
    const ploc = framePatchLoc[i];
    const rec = i * FRAME_RECORD_BYTES;
    const bgBank = bgBankBase + fr.paletteStateId;
    const sprBank = sprBankBase + fr.paletteStateId;
    frameRecordBuf[rec + 0] = bgBank;
    frameRecordBuf[rec + 1] = sprBank;
    frameRecordBuf[rec + 2] = fr.layoutId;
    frameRecordBuf[rec + 3] = (fr.layoutId === 2 || (st.behindQuads === 0 && st.frontQuads === 0)) ? 0 : st.dataBank;
    frameRecordBuf[rec + 4] = fr.layoutId === 2 ? 0 : ploc.bank;
    const flags = (checkpointSet.has(fr.frame) ? 1 : 0) | ((fr.audioEvent & 7) << 1);
    frameRecordBuf[rec + 5] = flags;
    frameRecordBuf.writeUInt16LE(fr.layoutId === 2 ? 0 : st.behindOffset, rec + 6);
    frameRecordBuf.writeUInt16LE(fr.layoutId === 2 ? 0 : st.frontOffset, rec + 8);
    frameRecordBuf.writeUInt16LE(ploc.offset, rec + 10);
    frameRecordBuf.writeUInt16LE(framePatchQuadOffset[i], rec + 12);
    frameRecordBuf.writeUInt16LE(ploc.count, rec + 14);
    frameRecordBuf[rec + 16] = fr.layoutId === 2 ? 0 : st.behindQuads;
    frameRecordBuf[rec + 17] = fr.layoutId === 2 ? 0 : st.frontQuads;
  }
  banks[recordBank] = frameRecordBuf;
  let recordLast = frameRecordBuf.length - 1;
  while (recordLast >= 0 && frameRecordBuf[recordLast] === 0) recordLast--;
  const recordDeclared = recordLast + 1;
  bankRoles.push({
    bank: recordBank, role: 'frame-records', footprintBytes: frameRecordBuf.length,
    declaredBytes: recordDeclared, sha256: sha256(frameRecordBuf.subarray(0, recordDeclared)),
  });
  bankRoles.sort((a, b) => a.bank - b.bank);

  // Layout draw calls (chunked TEXPOLY call plan).
  function makeChunks(quads, ramAddr, texOffset) {
    const calls = [];
    let remaining = quads, start = 0;
    while (remaining > 0) {
      const q = Math.min(127, remaining);
      calls.push({ vertexAddr: ramAddr + start * 48, triCount: q * 2, quads: q, texOffset });
      start += q; remaining -= q;
    }
    return calls;
  }
  for (let lid = 0; lid < 2; lid++) {
    const L = layouts[lid];
    const calls = [];
    if (L.slots.length) calls.push(...makeChunks(L.slots.length, L.bufA.ramAddr, BG_ATLAS_A_OFFSET));
    if (L.bSlots.length) calls.push(...makeChunks(L.bSlots.length, L.bufB.ramAddr, BG_ATLAS_B_OFFSET));
    L.drawCalls = calls;
  }

  const bsromText = makeBsrom(banks);
  const bsromSha = sha256(bsromText);
  let bsromBankBytes = 0;
  for (const r of bankRoles) bsromBankBytes += r.declaredBytes;

  const paletteManifest = paletteStates.map((st, p) => ({
    id: st.id,
    hash: st.hash,
    rawHex: st.rawHex,
    nesHex: st.palette.map(hexByte).join(''),
    firstFrame: st.firstFrame,
    frameCount: st.frameCount,
    bgBank: bgBankBase + p,
    spriteBank: sprBankBase + p,
    backdropNes: paletteBlockData[p].backdropNes,
    backdropRgb: paletteBlockData[p].backdropRgb,
    bgPaletteRgb: paletteBlockData[p].bgPalette,
    spritePaletteRgb: paletteBlockData[p].sprPalette,
    basePaletteRgb: paletteBlockData[p].basePalette,
  }));

  const layoutManifest = layouts.map((L) => ({
    id: L.id,
    name: L.name,
    slots: L.slots,
    bSlots: L.bSlots,
    bufA: L.bufA ? { ramAddr: L.bufA.ramAddr, bytes: L.bufA.length, initBank: L.bufA.initBank, initOffset: L.bufA.initOffset } : null,
    bufB: L.bufB ? { ramAddr: L.bufB.ramAddr, bytes: L.bufB.length, initBank: L.bufB.initBank, initOffset: L.bufB.initOffset } : null,
    drawCalls: L.drawCalls.map((c) => ({ vertexAddr: c.vertexAddr, triCount: c.triCount, quads: c.quads, texOffset: c.texOffset })),
  }));

  const manifest = {
    schema: SCHEMA_ASSETS,
    version: VERSION,
    generator: GENERATOR,
    provisional: true,
    rom: ext.rom,
    scenario: {
      name: SCENARIO_NAME,
      inputs: ext.inputs,
    },
    window: { start, end, frameCount: frames.length },
    checkpoints: ext.checkpointsInfo.map((c) => ({
      ...c,
      label: c.label || CHECKPOINT_LABELS[c.frame] || null,
    })),
    blocks: {
      bgAtlasA: { width: 256, height: 256, bpp: 4, keyIndex: 0, byteSize: 32824, cellSize: 8, cellCols: 32, cellRows: 32, realCells: aCells.length, transparentCellLocal: 0, offsetInBgBank: BG_ATLAS_A_OFFSET },
      bgAtlasB: { width: 64, height: 64, bpp: 4, keyIndex: 0, byteSize: 2104, cellSize: 8, cellCols: 8, cellRows: 8, realCells: bCells.length, transparentCellLocal: 0, offsetInBgBank: BG_ATLAS_B_OFFSET },
      base: { width: BASE_BLOCK_W, height: BASE_BLOCK_H, bpp: BASE_BLOCK_BPP, keyIndex: null, byteSize: 120, offsetInBgBank: BASE_BLOCK_OFFSET },
      spriteAtlas: { width: 256, height: 256, bpp: 4, keyIndex: 0, byteSize: 32824, cellSize: 8, cellCols: 32, cellRows: 32, cells: spriteCells.length, offsetInSpriteBank: 0 },
      patch: { width: PATCH_BLOCK_W, height: PATCH_BLOCK_H, bpp: PATCH_BLOCK_BPP, keyIndex: null, byteSize: patchBlockByteSize, count: patchBlocks.length, bank: patchBlockBank, blocks: patchBlocks.map((p) => ({ frame: p.frame, offset: p.offset, uniqueColors: p.uniqueColors })) },
    },
    paletteStates: paletteManifest,
    layouts: layoutManifest,
    frameRecords: {
      bank: recordBank,
      recordBytes: FRAME_RECORD_BYTES,
      count: frames.length,
      fields: {
        bgBank: 0, sprBank: 1, layoutId: 2, sprDataBank: 3, patchBank: 4, flags: 5,
        behindOffset: [6, 7], frontOffset: [8, 9], patchOffset: [10, 11],
        patchQuadOffset: [12, 13], patchCount: [14, 15], behindQuads: 16, frontQuads: 17,
      },
      flags: { checkpoint: 1, audioEventShift: 1, audioEventMask: 7 },
    },
    patchData: {
      entryBytes: PATCH_ENTRY_BYTES,
      totalEntries: totalPatchEntries,
      maxEntriesPerFrame: maxPatchEntriesPerFrame,
      setEntries: totalSetEntries,
      clearEntries: totalClearEntries,
      banksUsed: usedBankCount,
    },
    spriteData: {
      uniqueStates: spriteStates.length,
      maxBehindQuads,
      maxFrontQuads,
      behindBufferRam: spriteBehindBuf.ramAddr,
      frontBufferRam: spriteFrontBuf.ramAddr,
      bankCount: bankRoles.filter((r) => r.role === 'sprite-vertex-data').length,
    },
    patchQuadVertices: { ramAddr: RUNTIME_RAM_LAYOUT.VPATCH, bytes: 48, sourceBank: patchBlockBank, sourceOffset: patchVertOffset },
    baseVertices: { ramAddr: RUNTIME_RAM_LAYOUT.VBASE, bytes: 96, sourceBank: patchBlockBank, sourceOffset: baseVertOffset },
    runtime: {
      ramRows: Math.ceil(ramUsedBytes / 32),
      ramUsedBytes,
      ramMaxBytes: 65536,
      buffersStart: RUNTIME_RAM_LAYOUT.BUFFERS_START,
      scratchRam: RUNTIME_RAM_LAYOUT.SCRATCH,
      recordRam: RUNTIME_RAM_LAYOUT.REC,
      verifyKeyVk: VERIFY_KEY_VK,
      advanceKeyVk: ADVANCE_KEY_VK,
    },
    banks: {
      recordBank,
      bgBankBase,
      sprBankBase,
      patchBlockBank,
      usedBankCount,
      maxBank: Math.max(...bankRoles.map((r) => r.bank)),
      totalFootprintBytes: bankRoles.reduce((a, r) => a + r.footprintBytes, 0),
      totalDeclaredBytes: bsromBankBytes,
      roles: bankRoles,
    },
    bsrom: {
      file: 'glass-joe-dynamic.bsrom',
      bytes: Buffer.byteLength(bsromText, 'utf8'),
      sha256: bsromSha,
      banksUsed: bankRoles.length,
    },
    script: {
      file: 'glass-joe-dynamic.bs',
    },
    analysis: {
      bgCellsTotal: bgCells.length,
      bgCellsAtlasA: aCells.length,
      bgCellsAtlasB: bCells.length,
      spriteCellsTotal: spriteCells.length,
      paletteStates: N,
      uniqueSpriteDrawStates: spriteStates.length,
      patchBlocks: patchBlocks.length,
      decoderRawMismatchFrames: ext.decoderStats.rawDecoderMismatchFrames,
      overshootPatchedFrames: ext.decoderStats.overshootPatchedFrames,
      maxOvershootDots: ext.decoderStats.maxOvershootDots,
      totalPatchPixels: ext.decoderStats.totalPatchPixels,
      animEvents: ext.animEvents,
      checkpoints: checkpoints.length,
    },
    reference: {
      width: SCREEN_W, height: SCREEN_H,
      checkpoints: ext.checkpointsInfo.map((c) => ({ frame: c.frame, sha256: c.sha256, nonBlankPixels: c.nonBlankPixels })),
    },
  };

  return {
    manifest,
    banks,
    bsromText,
    frameRecordBuf,
    patchEntriesPerFrame,
    patchBlocks,
    layouts,
    layoutsManifest: layoutManifest,
    spriteStates,
    paletteBlocks: paletteBlockData,
    baseVertexBytes,
    patchVertexBytes,
    bgAssign,
    spriteAssign,
    atlasAIndices,
    atlasBIndices,
    spriteAtlasIndices,
    bsromSha,
    referenceCheckpointRgb: ext.checkpointReferenceRgb,
    checkpointInfo: ext.checkpointsInfo,
    extraction: ext,
    stats: {
      totalPatchEntries, maxPatchEntriesPerFrame, setEntries: totalSetEntries, clearEntries: totalClearEntries,
      uniqueSpriteStates: spriteStates.length, maxBehindQuads, maxFrontQuads,
      ramUsedBytes, ramRows: Math.ceil(ramUsedBytes / 32),
      usedBankCount, maxBank: Math.max(...Object.keys(banks).map(Number)),
      bsromBytes: Buffer.byteLength(bsromText, 'utf8'), totalFootprintBytes: manifest.banks.totalFootprintBytes,
      totalDeclaredBytes: bsromBankBytes,
    },
  };
}

// ---------------------------------------------------------------------------
// Pure-JS software playback of the exported BSROM + manifest
// ---------------------------------------------------------------------------
function paddedBank(banks, bank, cache) {
  let b = cache.get(bank);
  if (b) return b;
  b = Buffer.alloc(65536);
  const src = banks instanceof Map ? banks.get(bank) : banks[bank];
  if (src && src.length) Buffer.from(src).copy(b, 0, 0, Math.min(src.length, 65536));
  cache.set(bank, b);
  return b;
}

function paletteToU32(palette) {
  const out = new Uint32Array(palette.length);
  for (let i = 0; i < palette.length; i++) out[i] = rgbToU32(palette[i]);
  return out;
}

function drawBlockQuad(image, block, palU32, vertexBytes, byteOffset) {
  const b = byteOffset | 0;
  const x0i = vertexBytes.readInt16LE(b + 0);
  const y0i = vertexBytes.readInt16LE(b + 2);
  const u0i = vertexBytes.readInt16LE(b + 4);
  const v0i = vertexBytes.readInt16LE(b + 6);
  const x1i = vertexBytes.readInt16LE(b + 8);
  const u1i = vertexBytes.readInt16LE(b + 12);
  const y1i = vertexBytes.readInt16LE(b + 18);
  const v1i = vertexBytes.readInt16LE(b + 22);
  const x0 = x0i / 128, y0 = y0i / 128, x1 = x1i / 128, y1 = y1i / 128;
  const u0 = u0i / 16, v0 = v0i / 16, u1 = u1i / 16, v1 = v1i / 16;
  const xs = Math.max(0, Math.ceil(x0 - 0.5));
  const xe = Math.min(255, Math.floor(x1 - 0.5));
  const ys = Math.max(0, Math.ceil(y0 - 0.5));
  const ye = Math.min(255, Math.floor(y1 - 0.5));
  if (xe < xs || ye < ys) return;
  const w = x1 - x0, h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  const wMask = block.width - 1;
  const hMask = block.height - 1;
  const indices = block.indices;
  const key = block.hasKey ? block.keyIndex : -1;
  for (let py = ys; py <= ye; py++) {
    const fy = (py + 0.5 - y0) / h;
    const v = v0 + fy * (v1 - v0);
    const ty = Math.floor(v) & hMask;
    const row = ty * block.width;
    const imgRow = py * 256;
    for (let px = xs; px <= xe; px++) {
      const fx = (px + 0.5 - x0) / w;
      const u = u0 + fx * (u1 - u0);
      const tx = Math.floor(u) & wMask;
      const idx = indices[row + tx];
      if (idx === key) continue;
      image[imgRow + px] = palU32[idx];
    }
  }
}

export function createSoftwarePlayback(banksIn, manifest) {
  const bankCache = new Map();
  const blockCache = new Map();
  const convertedBanks = {};
  const bankKeys = banksIn instanceof Map ? [...banksIn.keys()] : Object.keys(banksIn).map(Number);
  for (const k of bankKeys) convertedBanks[k] = banksIn instanceof Map ? banksIn.get(k) : banksIn[k];
  function getBlock(bank, offset) {
    const key = `${bank}:${offset}`;
    let b = blockCache.get(key);
    if (b) return b;
    const buf = paddedBank(convertedBanks, bank, bankCache);
    const parsed = parseTextureBlock(buf, offset);
    parsed.palU32 = paletteToU32(parsed.palette);
    blockCache.set(key, parsed);
    return parsed;
  }
  const blockMeta = manifest.blocks;
  // Simulated layout vertex buffers (absolute RAM byte addresses -> bytes).
  const buffers = [];
  for (const L of manifest.layouts) {
    for (const which of ['bufA', 'bufB']) {
      const b = L[which];
      if (!b || !b.bytes) continue;
      const init = Buffer.alloc(b.bytes);
      if (b.initBank !== null && b.initBank !== undefined) {
        const src = paddedBank(convertedBanks, b.initBank, bankCache);
        src.copy(init, 0, b.initOffset, b.initOffset + b.bytes);
      }
      buffers.push({ layoutId: L.id, which, ramAddr: b.ramAddr, bytes: init });
    }
  }
  function bufferRangeForAddress(addr) {
    for (const b of buffers) {
      if (addr >= b.ramAddr && addr < b.ramAddr + b.bytes.length) return b;
    }
    return null;
  }
  const recBank = paddedBank(convertedBanks, manifest.frameRecords.bank, bankCache);
  const recSize = manifest.frameRecords.recordBytes;
  const frameCount = manifest.frameRecords.count;
  const recordCache = [];
  function frameRecord(idx) {
    if (recordCache[idx]) return recordCache[idx];
    const o = idx * recSize;
    const r = {
      bgBank: recBank[o + 0],
      sprBank: recBank[o + 1],
      layoutId: recBank[o + 2],
      sprDataBank: recBank[o + 3],
      patchBank: recBank[o + 4],
      flags: recBank[o + 5],
      behindOffset: recBank.readUInt16LE(o + 6),
      frontOffset: recBank.readUInt16LE(o + 8),
      patchOffset: recBank.readUInt16LE(o + 10),
      patchQuadOffset: recBank.readUInt16LE(o + 12),
      patchCount: recBank.readUInt16LE(o + 14),
      behindQuads: recBank[o + 16],
      frontQuads: recBank[o + 17],
    };
    recordCache[idx] = r;
    return r;
  }
  function applyPatches(rec) {
    if (!rec.patchCount || rec.layoutId === 2) return 0;
    const bank = paddedBank(convertedBanks, rec.patchBank, bankCache);
    let off = rec.patchOffset;
    for (let i = 0; i < rec.patchCount; i++) {
      const dest = bank.readUInt16LE(off);
      const buf = bufferRangeForAddress(dest);
      if (!buf) throw new Error(`patch destination ${dest} outside layout buffers`);
      for (let v = 0; v < 6; v++) {
        const dst = dest - buf.ramAddr + v * 8;
        bank.copy(buf.bytes, dst, off + 2 + v * 4, off + 2 + v * 4 + 4);
      }
      off += manifest.patchData.entryBytes;
    }
    return rec.patchCount;
  }
  const layoutById = new Map(manifest.layouts.map((L) => [L.id, L]));
  const image = new Uint32Array(256 * 256);
  const BLACK = 0xff000000;
  function renderFrame(idx) {
    const rec = frameRecord(idx);
    image.fill(BLACK);
    if (rec.layoutId === 2) {
      // Reference blackout frames: base backdrop palette is black (state 11)
      // and no BG/sprite/patch content is required.
      return image;
    }
    const bgBank = rec.bgBank;
    const baseBlock = getBlock(bgBank, blockMeta.base.offsetInBgBank);
    const backdrop = baseBlock.palU32[1];
    image.fill(backdrop);
    for (let y = 240; y < 256; y++) image.fill(BLACK, y * 256, y * 256 + 256);
    const sprBlock = getBlock(rec.sprBank, 0);
    // Behind-BG sprites.
    if (rec.behindQuads > 0) {
      const vb = paddedBank(convertedBanks, rec.sprDataBank, bankCache);
      for (let q = 0; q < rec.behindQuads; q++) drawBlockQuad(image, sprBlock, sprBlock.palU32, vb, rec.behindOffset + q * 48);
    }
    // BG layout buffers.
    const L = layoutById.get(rec.layoutId);
    if (L) {
      for (const call of L.drawCalls) {
        const which = call.texOffset === blockMeta.bgAtlasB.offsetInBgBank ? 'bufB' : 'bufA';
        const buf = buffers.find((b) => b.layoutId === L.id && b.which === which);
        if (!buf) continue;
        const block = call.texOffset === 0 ? getBlock(bgBank, blockMeta.bgAtlasA.offsetInBgBank) : getBlock(bgBank, blockMeta.bgAtlasB.offsetInBgBank);
        const start = call.vertexAddr - buf.ramAddr;
        const nq = call.quads;
        for (let q = 0; q < nq; q++) drawBlockQuad(image, block, block.palU32, buf.bytes, start + q * 48);
      }
    }
    // Front sprites.
    if (rec.frontQuads > 0) {
      const vb = paddedBank(convertedBanks, rec.sprDataBank, bankCache);
      for (let q = 0; q < rec.frontQuads; q++) drawBlockQuad(image, sprBlock, sprBlock.palU32, vb, rec.frontOffset + q * 48);
    }
    // Overshoot/objective top-left 16x8 patch block.
    if (rec.patchQuadOffset !== 0xffff && rec.patchQuadOffset !== undefined) {
      const pb = getBlock(blockMeta.patch.bank, rec.patchQuadOffset);
      for (let y = 0; y < blockMeta.patch.height; y++) {
        for (let x = 0; x < blockMeta.patch.width; x++) {
          image[y * 256 + x] = pb.palU32[pb.indices[y * pb.width + x]];
        }
      }
    }
    return image;
  }
  function imageRgbBuffer() {
    const out = Buffer.alloc(SCREEN_W * SCREEN_H * 3);
    const bytes = new Uint8Array(image.buffer, image.byteOffset, image.byteLength);
    for (let p = 0; p < SCREEN_W * SCREEN_H; p++) {
      const s = p * 4, d = p * 3;
      out[d] = bytes[s]; out[d + 1] = bytes[s + 1]; out[d + 2] = bytes[s + 2];
    }
    return out;
  }
  function imageRgba256() {
    const out = Buffer.alloc(256 * 256 * 4);
    const bytes = new Uint8Array(image.buffer, image.byteOffset, image.byteLength);
    Buffer.from(bytes).copy(out, 0, 0, 256 * 256 * 4);
    return out;
  }
  return {
    frameCount,
    frameRecord,
    applyPatches,
    renderFrame,
    imageRgbBuffer,
    imageRgba256,
    buffers,
  };
}

/** Compare a software-rendered frame to a reference RGB buffer (256x240x3). */
export function compareSoftwareImageToRgb(image, referenceRgb) {
  const bytes = new Uint8Array(image.buffer, image.byteOffset, image.byteLength);
  let mismatched = 0, maxDelta = 0, minX = 999, minY = 999, maxX = -1, maxY = -1;
  for (let y = 0; y < SCREEN_H; y++) {
    for (let x = 0; x < SCREEN_W; x++) {
      const p = y * 256 + x;
      const s = p * 4, r = (y * SCREEN_W + x) * 3;
      const dr = Math.abs(bytes[s] - referenceRgb[r]);
      const dg = Math.abs(bytes[s + 1] - referenceRgb[r + 1]);
      const db = Math.abs(bytes[s + 2] - referenceRgb[r + 2]);
      if (dr || dg || db) {
        mismatched++;
        if (dr > maxDelta) maxDelta = dr;
        if (dg > maxDelta) maxDelta = dg;
        if (db > maxDelta) maxDelta = db;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  let bottomNonBlack = 0;
  for (let y = SCREEN_H; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const s = (y * 256 + x) * 4;
      if (bytes[s] || bytes[s + 1] || bytes[s + 2]) bottomNonBlack++;
    }
  }
  return {
    mismatchedPixels: mismatched,
    maxChannelDelta: maxDelta,
    mismatchBBox: mismatched ? [minX, minY, maxX, maxY] : null,
    bottomRowsNonBlack: bottomNonBlack,
    topFrameSha256: sha256(imageRgbBufferFromImage(image)),
  };
}

function imageRgbBufferFromImage(image) {
  const out = Buffer.alloc(SCREEN_W * SCREEN_H * 3);
  const bytes = new Uint8Array(image.buffer, image.byteOffset, image.byteLength);
  for (let p = 0; p < SCREEN_W * SCREEN_H; p++) {
    const s = p * 4, d = p * 3;
    out[d] = bytes[s]; out[d + 1] = bytes[s + 1]; out[d + 2] = bytes[s + 2];
  }
  return out;
}

/**
 * Run pure-JS playback over the exported assets. By default renders every
 * frame and verifies SHA-256 against the reference harness hashes stored in
 * the manifest; optionally returns RGB images for requested frames
 * (checkpoints) and detailed comparisons against reference RGB buffers.
 */
export function runSoftwarePlayback(banks, manifest, options = {}) {
  const playback = createSoftwarePlayback(banks, manifest);
  const checkpointSet = new Set(options.checkpoints || []);
  const wantRgba = options.wantRgbFor || new Set();
  const referenceByFrame = options.referenceRgbByFrame || new Map();
  const refByFrameNo = options.referenceHashesByFrame || new Map((manifest.reference?.checkpoints || []).map((c) => [c.frame, c.sha256]));
  const start = manifest.window.start;
  const frameCount = manifest.frameCount || playback.frameCount;
  const results = [];
  let allMismatchFrames = 0, totalPatchApplied = 0;
  const rgbByFrame = new Map();
  const checkFrames = options.verifyAllFrames === false ? new Set([...checkpointSet, ...wantRgba]) : null;
  let framesChecked = 0;
  for (let i = 0; i < playback.frameCount; i++) {
    const rec = playback.frameRecord(i);
    totalPatchApplied += playback.applyPatches(rec);
    const frameNo = start + i;
    const needRender = !checkFrames || checkFrames.has(frameNo);
    if (!needRender) continue;
    const img = playback.renderFrame(i);
    const renderedRgb = imageRgbBufferFromImage(img);
    framesChecked++;
    if (wantRgba.has(frameNo)) rgbByFrame.set(frameNo, renderedRgb);
    if (options.verifyAllFrames !== false) {
      const expected = refByFrameNo.get(frameNo);
      if (expected) {
        const actual = sha256(renderedRgb);
        if (actual !== expected) {
          allMismatchFrames++;
          if (results.length < 64) results.push({ frame: frameNo, hashMismatch: true, actual, expected });
        }
      }
    }
    if (checkpointSet.has(frameNo) && referenceByFrame.has(frameNo)) {
      const cmp = compareSoftwareImageToRgb(img, referenceByFrame.get(frameNo));
      results.push({
        frame: frameNo,
        mismatchedPixels: cmp.mismatchedPixels,
        maxChannelDelta: cmp.maxChannelDelta,
        mismatchBBox: cmp.mismatchBBox,
        bottomRowsNonBlack: cmp.bottomRowsNonBlack,
        topFrameSha256: cmp.topFrameSha256,
        renderedSha256: sha256(renderedRgb),
        refSha256: sha256(referenceByFrame.get(frameNo)),
        matches: cmp.mismatchedPixels === 0 && cmp.bottomRowsNonBlack === 0,
      });
    }
  }
  return {
    frameCount,
    framesRendered: framesChecked,
    patchEntriesApplied: totalPatchApplied,
    allFrameHashMismatches: allMismatchFrames,
    checkpoints: results,
    rgbByFrame,
  };
}

// ---------------------------------------------------------------------------
// Generated Bscript runtime
// ---------------------------------------------------------------------------
export function buildRuntimeScript(data, options = {}) {
  const m = data.manifest;
  const startFrame = m.window.start;
  const frameCount = m.window.frameCount;
  const lines = [];
  const out = (s = '') => lines.push(s);
  const lbl = (name) => out(`loc:${name}`);

  out('; Punch-Out Stage 3 dynamic Glass Joe fight playback prototype');
  out(`; Generated deterministically by ${GENERATOR}`);
  out('; Uses only existing Bssembler opcodes: OCLK, FPS16, RAMH16, ROMB, IPT16,');
  out('; TEXPOLY, SYN, BTN, OUT16, PUT16/RET16, arithmetic/compare, JMP/labels.');
  out('; Per-frame state is descriptor-driven from BSROM banks; no engine changes.');
  out('');
  // Variable declarations.
  const u16Vars = [
    'recPtr', 'recRd', 'behindOff', 'frontOff', 'patchOff', 'patchQuadOff', 'patchCount',
    'ep', 'src', 'vp', 'dst', 'hi16', 'len16', 'va', 'tx', 'patchRem', 'frameRem', 'curFrame',
    'gameTimer', 'K1u', 'K2u', 'K4u', 'K8u', 'K18u', 'K26u', 'K48u', 'Kffu', 'SCRu', 'RECu',
    'VBASEu', 'VPATCHu', 'VSPRBu', 'VSPRFu',
  ];
  for (const v of u16Vars) {
    let init = '0u16';
    if (v === 'K1u') init = '1u16';
    else if (v === 'K2u') init = '2u16';
    else if (v === 'K4u') init = '4u16';
    else if (v === 'K8u') init = '8u16';
    else if (v === 'K18u') init = '18u16';
    else if (v === 'K26u') init = '26u16';
    else if (v === 'K48u') init = '48u16';
    else if (v === 'Kffu') init = '65535u16';
    else if (v === 'SCRu') init = `${RUNTIME_RAM_LAYOUT.SCRATCH}u16`;
    else if (v === 'RECu') init = `${RUNTIME_RAM_LAYOUT.REC}u16`;
    else if (v === 'VBASEu') init = `${RUNTIME_RAM_LAYOUT.VBASE}u16`;
    else if (v === 'VPATCHu') init = `${RUNTIME_RAM_LAYOUT.VPATCH}u16`;
    else if (v === 'VSPRBu') init = `${m.spriteData.behindBufferRam}u16`;
    else if (v === 'VSPRFu') init = `${m.spriteData.frontBufferRam}u16`;
    out(`var ${v}:u16 = ${init}`);
  }
  const byteVars = [
    'bgBank', 'sprBank', 'layoutId', 'sprDataBank', 'patchBank', 'flags',
    'behindQ', 'frontQ', 'loB', 'hiB', 'bk', 'triB', 'txb', 'sh', 'pf', 'verifyMode',
    'keyVal', 'tmp8', 'dstLo', 'dstHi', 'keyA', 'keyB', 'keyStart', 'keySel', 'keyUp',
    'keyDown', 'keyLeft', 'keyRight', 'padState', 'macStub', 'joeStub', 'gameTick',
    'hudSec', 'hudTens', 'hudFlag', 'sfxTimer', 'audioEvent', 'audioNote',
    'C0b', 'C1b', 'C2b', 'C3b', 'C4b', 'C7b', 'C8b', 'C10b', 'C12b', 'C20b',
  ];
  const constBytes = {
    C0b: 0, C1b: 1, C2b: 2, C3b: 3, C4b: 4, C7b: 7, C8b: 8, C10b: 10, C12b: 12, C20b: 20,
  };
  for (const v of byteVars) {
    const init = Object.prototype.hasOwnProperty.call(constBytes, v) ? constBytes[v] : 0;
    out(`var ${v} = ${init}`);
  }
  out('');
  out('oclk(1)');
  out('fps16(60)');
  out(`ramh16(${m.runtime.ramRows})`);
  out('');
  // Startup ROM -> RAM copies (base/patch vertices + layout init buffers).
  function emitCopy(bank, srcOff, destAddr, len, comment) {
    if (comment) out(`; ${comment}`);
    out(`bk = ${bank}`);
    out('romb(bk)');
    out(`src = ${srcOff}u16`);
    out(`va = ${destAddr}u16`);
    out(`len16 = ${len}u16`);
    out('ipt16(src, va, len16)');
  }
  emitCopy(m.baseVertices.sourceBank, m.baseVertices.sourceOffset, m.baseVertices.ramAddr, m.baseVertices.bytes, 'base clear/backdrop quad vertices + patch quad vertices');
  emitCopy(m.patchQuadVertices.sourceBank, m.patchQuadVertices.sourceOffset, m.patchQuadVertices.ramAddr, m.patchQuadVertices.bytes, 'patch quad vertices');
  for (const L of m.layouts) {
    for (const which of ['bufA', 'bufB']) {
      const b = L[which];
      if (!b || !b.bytes || b.initBank === null || b.initBank === undefined) continue;
      emitCopy(b.initBank, b.initOffset, b.ramAddr, b.bytes, `layout ${L.name} ${which} vertex buffer (${b.bytes} B)`);
    }
  }
  out('');
  out('; runtime state init');
  out('recPtr = 0u16');
  out(`curFrame = ${startFrame}u16`);
  out(`frameRem = ${frameCount}u16`);
  out(`btn(${VERIFY_KEY_VK}, verifyMode)`);
  out('wave(0, 0)');
  out('');
  lbl('frame_loop');
  out('; --- read 18-byte frame record from record bank ---');
  out(`bk = ${m.frameRecords.bank}`);
  out('romb(bk)');
  out('cpy16(recPtr, src)');
  out('cpy16(RECu, va)');
  out('cpy16(K18u, len16)');
  out('ipt16(src, va, len16)');
  out('cpy16(RECu, recRd)');
  function readField(name, inc = true) {
    out(`ret16(recRd, ${name})`);
    if (inc) out('inc16(recRd)');
  }
  readField('bgBank');
  readField('sprBank');
  readField('layoutId');
  readField('sprDataBank');
  readField('patchBank');
  readField('flags');
  function buildU16(dstName) {
    readField('loB');
    readField('hiB');
    out(`clr16(${dstName})`);
    out(`cpy(loB, ${dstName})`);
    out('clr16(hi16)');
    out('cpy(hiB, hi16)');
    out('bsl16(hi16, K8u)');
    out(`add16(${dstName}, hi16, ${dstName})`);
  }
  buildU16('behindOff');
  buildU16('frontOff');
  buildU16('patchOff');
  buildU16('patchQuadOff');
  buildU16('patchCount');
  readField('behindQ');
  readField('frontQ', false);
  out('');
  out('; --- apply incremental BG tile patches for this frame ---');
  out('lth16(patchCount, K1u, pf)');
  out('eql(pf, C1b, to:skip_patch)');
  out('cpy16(patchOff, ep)');
  out('cpy16(patchCount, patchRem)');
  out('bk = patchBank');
  out('romb(bk)');
  lbl('patch_loop');
  out('lth16(patchRem, K1u, pf)');
  out('eql(pf, C1b, to:skip_patch)');
  out('cpy16(ep, src)');
  out('cpy16(SCRu, va)');
  out('cpy16(K2u, len16)');
  out('ipt16(src, va, len16)');
  out('cpy16(SCRu, recRd)');
  out('ret16(recRd, dstLo)');
  out('inc16(recRd)');
  out('ret16(recRd, dstHi)');
  out('clr16(dst)');
  out('cpy(dstLo, dst)');
  out('clr16(hi16)');
  out('cpy(dstHi, hi16)');
  out('bsl16(hi16, K8u)');
  out('add16(dst, hi16, dst)');
  out('cpy16(dst, vp)');
  out('cpy16(ep, src)');
  out('add16(src, K2u, src)');
  out('cpy16(K4u, len16)');
  for (let v = 0; v < 6; v++) {
    out('ipt16(src, vp, len16)');
    out('add16(src, K4u, src)');
    out('add16(vp, K8u, vp)');
  }
  out('add16(ep, K26u, ep)');
  out('sub16(patchRem, K1u, patchRem)');
  out('jmp(to:patch_loop)');
  lbl('skip_patch');
  out('');
  out('; --- draw base clear + backdrop ---');
  out('bk = bgBank');
  out('romb(bk)');
  out('triB = 4');
  out('sh = 0');
  out('cpy16(VBASEu, va)');
  out(`tx = ${BASE_BLOCK_OFFSET}u16`);
  out('texpoly(triB, va, tx, sh)');
  out('');
  out('; --- behind-BG sprites ---');
  out('eql(behindQ, C0b, to:skip_behind)');
  out('clr16(hi16)');
  out('cpy(behindQ, hi16)');
  out('mlt16(hi16, K48u, len16)');
  out('bk = sprDataBank');
  out('romb(bk)');
  out('cpy16(behindOff, src)');
  out('cpy16(VSPRBu, va)');
  out('ipt16(src, va, len16)');
  out('bk = sprBank');
  out('romb(bk)');
  out('mlt(behindQ, C2b, triB)');
  out('sh = 0');
  out('cpy16(VSPRBu, va)');
  out('tx = 0u16');
  out('texpoly(triB, va, tx, sh)');
  lbl('skip_behind');
  out('');
  out('; --- BG tile layout (arena / loss / none) ---');
  out('eql(layoutId, C0b, to:draw_layout0)');
  out('eql(layoutId, C1b, to:draw_layout1)');
  out('jmp(to:after_bg)');
  for (let lid = 0; lid < 2; lid++) {
    lbl(lid === 0 ? 'draw_layout0' : 'draw_layout1');
    const L = m.layouts.find((x) => x.id === lid);
    if (L && L.drawCalls.length) {
      out('bk = bgBank');
      out('romb(bk)');
      out('sh = 0');
      for (const call of L.drawCalls) {
        out(`triB = ${call.triCount}`);
        out(`va = ${call.vertexAddr}u16`);
        out(`tx = ${call.texOffset}u16`);
        out('texpoly(triB, va, tx, sh)');
      }
    }
    out('jmp(to:after_bg)');
  }
  lbl('after_bg');
  out('');
  out('; --- front-priority sprites ---');
  out('eql(frontQ, C0b, to:skip_front)');
  out('clr16(hi16)');
  out('cpy(frontQ, hi16)');
  out('mlt16(hi16, K48u, len16)');
  out('bk = sprDataBank');
  out('romb(bk)');
  out('cpy16(frontOff, src)');
  out('cpy16(VSPRFu, va)');
  out('ipt16(src, va, len16)');
  out('bk = sprBank');
  out('romb(bk)');
  out('mlt(frontQ, C2b, triB)');
  out('sh = 0');
  out('cpy16(VSPRFu, va)');
  out('tx = 0u16');
  out('texpoly(triB, va, tx, sh)');
  lbl('skip_front');
  out('');
  out('; --- objective top-left 16x8 overshoot patch quad ---');
  out('eql16(patchQuadOff, Kffu, pf)');
  out('eql(pf, C1b, to:skip_patchquad)');
  out(`bk = ${m.blocks.patch.bank}`);
  out('romb(bk)');
  out('triB = 2');
  out('sh = 0');
  out('cpy16(VPATCHu, va)');
  out('cpy16(patchQuadOff, tx)');
  out('texpoly(triB, va, tx, sh)');
  lbl('skip_patchquad');
  out('');
  out('; --- gameplay workload stubs: BTN polling, state/HUD/timer, audio scheduler ---');
  out('btn(90, keyA)');
  out('btn(88, keyB)');
  out('btn(13, keyStart)');
  out('btn(16, keySel)');
  out('btn(38, keyUp)');
  out('btn(40, keyDown)');
  out('btn(37, keyLeft)');
  out('btn(39, keyRight)');
  out('cpy(keyA, tmp8)');
  out('or(tmp8, keyB, tmp8)');
  out('or(tmp8, keyStart, tmp8)');
  out('or(tmp8, keySel, tmp8)');
  out('or(tmp8, keyUp, tmp8)');
  out('or(tmp8, keyDown, tmp8)');
  out('or(tmp8, keyLeft, tmp8)');
  out('or(tmp8, keyRight, tmp8)');
  out('eql(tmp8, C0b, to:pad_none)');
  out('padState = 1');
  out('eql(keyA, C0b, to:pad_release)');
  out('macStub = 9');
  out('jmp(to:pad_none)');
  lbl('pad_release');
  out('macStub = 1');
  lbl('pad_none');
  out('inc(gameTick)');
  out('eql(gameTick, C20b, to:hud_tick)');
  out('jmp(to:hud_done)');
  lbl('hud_tick');
  out('gameTick = 0');
  out('inc(hudTens)');
  out('lth(hudTens, C10b, to:hud_nowrap)');
  out('hudTens = 0');
  out('inc(hudSec)');
  lbl('hud_nowrap');
  out('cpy(hudTens, hudFlag)');
  out('or(hudFlag, C1b, hudFlag)');
  lbl('hud_done');
  out('add16(gameTimer, K1u, gameTimer)');
  out('eql(sfxTimer, C0b, to:sfx_check)');
  out('dec(sfxTimer)');
  lbl('sfx_check');
  out('bsr(flags, tmp8)');
  out('and(tmp8, C7b, tmp8)');
  out('eql(tmp8, C0b, to:no_audio_event)');
  out('cpy(tmp8, audioEvent)');
  out('eql(audioEvent, C1b, to:audio_ev1)');
  out('eql(audioEvent, C2b, to:audio_ev2)');
  out('audioNote = 0');
  out('jmp(to:audio_trigger)');
  lbl('audio_ev1');
  out('audioNote = C8b');
  out('jmp(to:audio_trigger)');
  lbl('audio_ev2');
  out('audioNote = C12b');
  lbl('audio_trigger');
  out('sndc(0, audioNote, C4b, C8b)');
  out('sfxTimer = C8b');
  lbl('no_audio_event');
  out('');
  out('; --- checkpoint hold for live pixel verification (verify mode key H) ---');
  out('eql(verifyMode, C0b, to:skip_hold)');
  out('and(flags, C1b, tmp8)');
  out('eql(tmp8, C0b, to:skip_hold)');
  out('out16(curFrame)');
  lbl('hold_loop');
  out('syn()');
  out(`btn(${ADVANCE_KEY_VK}, keyVal)`);
  out('eql(keyVal, C0b, to:hold_loop)');
  lbl('hold_release');
  out('syn()');
  out(`btn(${ADVANCE_KEY_VK}, keyVal)`);
  out('eql(keyVal, C0b, to:hold_release_done)');
  out('jmp(to:hold_release)');
  lbl('hold_release_done');
  lbl('skip_hold');
  out('');
  out('syn()');
  out('add16(recPtr, K18u, recPtr)');
  out('add16(curFrame, K1u, curFrame)');
  out('sub16(frameRem, K1u, frameRem)');
  out('lth16(frameRem, K1u, pf)');
  out('eql(pf, C1b, to:end_loop)');
  out('jmp(to:frame_loop)');
  lbl('end_loop');
  out('syn()');
  out('jmp(to:end_loop)');
  out('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Top-level asset build + deterministic file output
// ---------------------------------------------------------------------------
const MILESTONE_FRAMES = Object.freeze({
  2034: 'round_start',
  2066: 'player_control_punch',
  2100: 'glass_joe_idle_stance',
  3004: 'glass_joe_first_attack_start',
  3020: 'glass_joe_first_punch_windup',
  3048: 'glass_joe_first_punch_contact',
  3069: 'little_mac_hit_reaction',
  3096: 'post_hit_idle',
});

export function buildDynamicAssetData(options = {}) {
  const rom = options.rom || loadRom();
  const start = options.start ?? DEFAULT_START;
  const end = options.end ?? DEFAULT_END;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 2 || end < start) {
    throw new Error(`invalid frame window ${start}..${end}`);
  }
  const requestedCheckpoints = options.checkpoints && options.checkpoints.length ? options.checkpoints : DEFAULT_CHECKPOINTS;
  let checkpoints = requestedCheckpoints.filter((f) => f >= start && f <= end).sort((a, b) => a - b);
  if (!checkpoints.length) checkpoints = [start];
  for (const cp of checkpoints) {
    if (!Number.isInteger(cp) || cp < start || cp > end) throw new Error(`checkpoint ${cp} outside window ${start}..${end}`);
  }
  const t0 = Date.now();
  const ext = captureAndExtractWindow(rom, { start, end, checkpoints });
  const tExtract = Date.now();
  const data = buildDynamicAssetsFromExtraction(ext);
  data.scriptSource = buildRuntimeScript(data);
  data.manifest.script = {
    file: 'glass-joe-dynamic.bs',
    bytes: Buffer.byteLength(data.scriptSource, 'utf8'),
    lines: data.scriptSource.split('\n').length,
    sha256: sha256(data.scriptSource),
    opcodes: ['OCLK', 'FPS16', 'RAMH16', 'ROMB', 'IPT16', 'TEXPOLY', 'SYN', 'BTN', 'OUT16', 'PUT16', 'RET16', 'ADD16', 'SUB16', 'MLT16', 'BSL16', 'CPY', 'CPY16', 'CLR16', 'ADD', 'SUB', 'MLT', 'AND', 'OR', 'BSR', 'INC', 'DEC', 'LTH', 'LTH16', 'EQL', 'EQL16', 'JMP', 'SNDC', 'WAVE'],
  };
  // Verify reference hashes of milestone checkpoints against locked harness-v1 goldens.
  const milestoneChecks = [];
  for (const [frameStr, label] of Object.entries(MILESTONE_FRAMES)) {
    const frame = Number(frameStr);
    if (frame < start || frame > end) continue;
    const golden = GOLDENS.glass_joe && GOLDENS.glass_joe.milestones ? GOLDENS.glass_joe.milestones[label] : null;
    const info = ext.checkpointsInfo.find((c) => c.frame === frame);
    const ok = !!golden && !!info && info.sha256 === golden.sha256 && info.nonBlankPixels === golden.nonBlankPixels;
    milestoneChecks.push({ frame, label, ok, sha256: info ? info.sha256 : null, expected: golden ? golden.sha256 : null });
  }
  // Pure-JS software playback verification of exported assets.
  const refHashes = new Map(ext.frames.map((f) => [f.frame, f.refSha256]));
  const tPlay0 = Date.now();
  const playback = runSoftwarePlayback(data.banks, data.manifest, {
    checkpoints: ext.checkpoints,
    referenceRgbByFrame: ext.checkpointReferenceRgb,
    referenceHashesByFrame: refHashes,
    verifyAllFrames: options.verifyAllFrames !== false,
    wantRgbFor: new Set(options.wantRgbForCheckpoints ? ext.checkpoints : []),
  });
  const tPlay1 = Date.now();
  data.softwarePlayback = playback;
  data.milestoneChecks = milestoneChecks;
  data.offlineChecks = {
    decoder: ext.decoderStats,
    milestoneChecks,
    softwarePlayback: {
      framesRendered: playback.framesRendered,
      allFrameHashMismatches: playback.allFrameHashMismatches,
      patchEntriesApplied: playback.patchEntriesApplied,
      checkpoints: playback.checkpoints,
    },
  };
  data.timings = {
    captureExtractMs: tExtract - t0,
    buildPackMs: tPlay0 - tExtract,
    softwarePlaybackMs: tPlay1 - tPlay0,
    totalMs: tPlay1 - t0,
  };
  return data;
}

function rgbToRgbaBuffer(rgb, width, height, padBottom = 0) {
  const totalH = height + padBottom;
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

function makeDiffRgba(referenceRgb, liveRgb) {
  const rgba = Buffer.alloc(256 * 256 * 4);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const d = (y * 256 + x) * 4;
      if (y < 240) {
        const s = (y * 256 + x) * 3;
        const same = referenceRgb[s] === liveRgb[s] && referenceRgb[s + 1] === liveRgb[s + 1] && referenceRgb[s + 2] === liveRgb[s + 2];
        if (same) {
          rgba[d] = referenceRgb[s] >> 2; rgba[d + 1] = referenceRgb[s + 1] >> 2; rgba[d + 2] = referenceRgb[s + 2] >> 2;
        } else {
          rgba[d] = 255; rgba[d + 1] = 0; rgba[d + 2] = 0;
        }
      } else {
        const same = liveRgb[d] === 0 && liveRgb[d + 1] === 0 && liveRgb[d + 2] === 0;
        if (same) { rgba[d] = 0; rgba[d + 1] = 0; rgba[d + 2] = 0; }
        else { rgba[d] = 255; rgba[d + 1] = 200; rgba[d + 2] = 0; }
      }
      rgba[d + 3] = 255;
    }
  }
  return rgba;
}

export function writeDynamicAssets({ outDir = DEFAULT_OUT_DIR, data, writeReferencePngs = true } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const cpDir = path.join(outDir, 'checkpoints');
  if (writeReferencePngs) fs.mkdirSync(cpDir, { recursive: true });
  const bsromPath = path.join(outDir, 'glass-joe-dynamic.bsrom');
  const scriptPath = path.join(outDir, 'glass-joe-dynamic.bs');
  const manifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(bsromPath, data.bsromText, 'utf8');
  fs.writeFileSync(scriptPath, data.scriptSource, 'utf8');
  if (writeReferencePngs) {
    for (const cp of data.manifest.checkpoints) {
      const rgb = data.referenceCheckpointRgb.get(cp.frame);
      if (!rgb) continue;
      const png = encodePngRgba(SCREEN_W, SCREEN_H, rgbToRgbaBuffer(rgb, SCREEN_W, SCREEN_H, 0));
      fs.writeFileSync(path.join(cpDir, `frame-${String(cp.frame).padStart(4, '0')}-reference.png`), png);
    }
  }
  // Write manifest (script/bsrom metadata already deterministic; no timestamps).
  fs.writeFileSync(manifestPath, JSON.stringify(data.manifest, null, 2) + '\n', 'utf8');
  return {
    bsromPath, scriptPath, manifestPath,
    files: {
      bsrom: 'glass-joe-dynamic.bsrom',
      script: 'glass-joe-dynamic.bs',
      manifest: 'manifest.json',
      referenceCheckpointPattern: 'checkpoints/frame-NNNN-reference.png',
    },
  };
}

// ---------------------------------------------------------------------------
// Live verification (isolated headless Chrome via shared harness)
// ---------------------------------------------------------------------------
async function setLiveScale(harness, target) {
  const result = await harness.evaluate((t) => {
    const get = () => ({
      text: document.getElementById('scale-value') ? document.getElementById('scale-value').textContent : '',
      canvasW: document.getElementById('screen').width,
      canvasH: document.getElementById('screen').height,
    });
    let cur = parseInt(document.getElementById('scale-value').textContent, 10);
    if (!Number.isFinite(cur)) cur = document.getElementById('screen').width / 256;
    let guard = 0;
    while (cur !== t && guard < 24) {
      const btn = document.getElementById(cur < t ? 'scale-up' : 'scale-down');
      if (!btn || btn.disabled) break;
      btn.click();
      cur = parseInt(document.getElementById('scale-value').textContent, 10);
      guard++;
    }
    return get();
  }, target);
  if (result.canvasW !== target * 256 || result.canvasH !== target * 256) {
    throw new Error(`scale ${target} not applied: ${JSON.stringify(result)}`);
  }
  return result;
}

function perfMap(res) {
  const map = {};
  if (res && Array.isArray(res.metrics)) for (const m of res.metrics) map[m.name] = m.value;
  return map;
}

async function samplePerformance(harness, { sampleMs, settleMs = 2500, keyHeld = false }) {
  if (keyHeld) { await harness.keyDown('H'); await sleep(60); }
  await harness.blurActive();
  await harness.evaluate(() => document.getElementById('emulate-execute').click());
  await harness.blurActive();
  await harness.waitFor(() => window.__bssHarness.state().run === 'RUNNING', { timeout: 5000, label: 'perf run running' });
  await sleep(settleMs);
  let perf0 = null;
  try {
    await harness.cdp.send('Performance.enable', {}, harness.sessionId);
    perf0 = await harness.cdp.send('Performance.getMetrics', {}, harness.sessionId);
  } catch (_) { perf0 = null; }
  const samples = [];
  const sampleStart = Date.now();
  while (Date.now() - sampleStart < sampleMs) {
    const st = await harness.readState();
    samples.push({ tMs: Date.now() - sampleStart, fps: Number(st.fps), run: st.run, cmd: st.cmd });
    await sleep(200);
  }
  const sampleWallMs = Date.now() - sampleStart;
  let perf1 = null;
  try {
    if (perf0) perf1 = await harness.cdp.send('Performance.getMetrics', {}, harness.sessionId);
  } catch (_) { perf1 = null; }
  const p0 = perfMap(perf0), p1 = perfMap(perf1);
  const fpsVals = samples.map((s) => s.fps).filter((n) => Number.isFinite(n) && n > 0);
  const fpsAvg = fpsVals.length ? fpsVals.reduce((a, b) => a + b, 0) / fpsVals.length : null;
  const perf = {
    available: !!(perf0 && perf1),
    sampleWallMs,
    samples,
    fps: {
      avg: fpsAvg === null ? null : +fpsAvg.toFixed(2),
      min: fpsVals.length ? Math.min(...fpsVals) : null,
      max: fpsVals.length ? Math.max(...fpsVals) : null,
      last: samples.length ? samples[samples.length - 1].fps : null,
      sampleCount: fpsVals.length,
    },
    taskMs: null,
    scriptMs: null,
    taskMsPerFrame: null,
    scriptMsPerFrame: null,
    estFrames: null,
  };
  if (perf.available && p0.ScriptDuration !== undefined && p0.TaskDuration !== undefined) {
    perf.scriptMs = +(((p1.ScriptDuration - p0.ScriptDuration) * 1000).toFixed(2));
    perf.taskMs = +(((p1.TaskDuration - p0.TaskDuration) * 1000).toFixed(2));
    if (fpsAvg && fpsAvg > 0) {
      const estFrames = fpsAvg * (sampleWallMs / 1000);
      perf.estFrames = Math.round(estFrames);
      if (estFrames > 0) {
        perf.scriptMsPerFrame = +(perf.scriptMs / estFrames).toFixed(3);
        perf.taskMsPerFrame = +(perf.taskMs / estFrames).toFixed(3);
      }
    }
  }
  perf.headroomMsPerFrame = perf.taskMsPerFrame === null ? null : +(16.6667 - perf.taskMsPerFrame).toFixed(3);
  return perf;
}

export async function runLiveVerification({ outDir, url = DEFAULT_URL, scale = 1, data, options = {} }) {
  const sampleMs = options.sampleMs ?? DEFAULT_SAMPLE_MS;
  const scriptSource = data.scriptSource;
  const checkpoints = data.manifest.checkpoints;
  const referenceByFrame = data.referenceCheckpointRgb;
  const live = {
    ran: false,
    ok: false,
    scale,
    url,
    browser: null,
    compiled: null,
    canvas: null,
    checkpoints: [],
    checkpointSummary: { total: checkpoints.length, captured: 0, matched: 0, allOk: false },
    repeat: null,
    perf: null,
    consoleErrors: [],
    dialogs: [],
    activeElement: null,
    state: null,
    cleanup: null,
    files: [],
    error: null,
  };
  const browser = findBrowserExecutable();
  if (!browser) throw new Error('No local Chrome/Chromium/Edge executable found for live harness');
  live.browser = browser;
  const harness = await openLiveHarness({ url });
  let profileDir = harness.userDataDir;
  let closed = false;
  try {
    await harness.backupStorage();
    await harness.loadRom(path.join(outDir, 'glass-joe-dynamic.bsrom'));
    await harness.ensurePopup();
    await setLiveScale(harness, scale);
    const compileError = await harness.compileSource(scriptSource);
    if (compileError) throw new Error('Bscript compile error: ' + compileError);
    live.compiled = await harness.evaluate(() => {
      const bits = document.getElementById('binary-code').value.replace(/\n/g, '');
      return {
        binaryBits: bits.length,
        binaryBytes: bits.length / 8,
        asmChars: document.getElementById('bssembly-code').value.length,
        errors: document.getElementById('compiler-errors').innerText,
      };
    });
    if (live.compiled.errors) throw new Error('compiler-errors not empty: ' + live.compiled.errors);
    live.canvas = await harness.evaluate(() => {
      const cv = document.getElementById('screen');
      return {
        canvasW: cv.width, canvasH: cv.height,
        scaleText: document.getElementById('scale-value').textContent,
        active: document.activeElement ? document.activeElement.tagName + '#' + document.activeElement.id : '',
      };
    });
    // Verification pass: hold H (verify mode), capture each held checkpoint.
    await harness.blurActive();
    await harness.keyDown('H');
    await sleep(60);
    await harness.evaluate(() => document.getElementById('emulate-execute').click());
    await harness.blurActive();
    await harness.waitFor(() => window.__bssHarness.state().run === 'RUNNING', { timeout: 5000, label: 'verify run running' });
    fs.mkdirSync(path.join(outDir, 'checkpoints'), { recursive: true });
    let firstCheckpointBuf = null;
    let firstCheckpointFrame = null;
    const checkpointTimeout = options.checkpointTimeoutMs ?? 120000;
    for (let i = 0; i < checkpoints.length; i++) {
      const cp = checkpoints[i];
      await harness.waitFor(
        (frame) => window.__bssHarness.readLog().includes(frame),
        { args: [cp.frame], timeout: checkpointTimeout, label: `checkpoint ${cp.frame}` }
      );
      const b64 = await harness.readLogicalBase64();
      const logical = Buffer.from(b64, 'base64');
      if (logical.length !== 256 * 256 * 4) throw new Error(`unexpected logical canvas length ${logical.length}`);
      const refRgb = referenceByFrame.get(cp.frame);
      if (!refRgb) throw new Error(`missing reference RGB for checkpoint ${cp.frame}`);
      const cmp = compareCanvasToReference(logical, refRgb);
      const liveHash = sha256(logical);
      const cpRes = {
        frame: cp.frame,
        label: cp.label || CHECKPOINT_LABELS[cp.frame] || null,
        mismatchedPixels: cmp.mismatchedPixels,
        maxChannelDelta: cmp.maxChannelDelta,
        mismatchBBox: cmp.mismatchBBox,
        bottomRowsNonBlack: cmp.bottomRowsNonBlack,
        bottomRowsExactBlack: cmp.bottomRowsExactBlack,
        topFrameSha256: cmp.topFrameSha256,
        refSha256: cp.sha256,
        liveLogicalSha256: liveHash,
        liveCanvasSha256: cmp.liveCanvasSha256,
        matches: cmp.mismatchedPixels === 0 && cmp.bottomRowsNonBlack === 0,
        livePng: null,
        diffPng: null,
      };
      // Write live + diff PNGs deterministically.
      const tag = String(cp.frame).padStart(4, '0');
      const livePngName = `checkpoints/frame-${tag}-live.png`;
      const diffPngName = `checkpoints/frame-${tag}-diff.png`;
      fs.writeFileSync(path.join(outDir, livePngName), encodePngRgba(256, 256, logical));
      const diffRgba = makeDiffRgba(refRgb, cmp.liveRgb);
      fs.writeFileSync(path.join(outDir, diffPngName), encodePngRgba(256, 256, diffRgba));
      cpRes.livePng = livePngName;
      cpRes.diffPng = diffPngName;
      live.files.push(livePngName, diffPngName);
      live.checkpoints.push(cpRes);
      if (cpRes.matches) live.checkpointSummary.matched++;
      live.checkpointSummary.captured++;
      if (i === 0) { firstCheckpointBuf = Buffer.from(logical); firstCheckpointFrame = cp.frame; }
      if (i < checkpoints.length - 1) {
        await harness.keyDown('Space');
        await sleep(70);
        await harness.keyUp('Space');
      }
    }
    live.checkpointSummary.allOk = live.checkpointSummary.total > 0
      && live.checkpointSummary.captured === live.checkpointSummary.total
      && live.checkpointSummary.matched === live.checkpointSummary.total;
    await harness.keyUp('H');
    await sleep(80);
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
    await sleep(80);
    // Performance pass without H held (no checkpoint holds, normal 60 Hz loop).
    live.perf = await samplePerformance(harness, { sampleMs, settleMs: options.settleMs ?? 2500, keyHeld: false });
    live.state = await harness.readState();
    live.activeElement = await harness.blurActive();
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
    await sleep(80);
    // Internal deterministic repeat: re-execute in verify mode and re-capture first checkpoint.
    if (firstCheckpointBuf) {
      await harness.keyDown('H');
      await sleep(60);
      await harness.evaluate(() => document.getElementById('emulate-execute').click());
      await harness.blurActive();
      await harness.waitFor(() => window.__bssHarness.state().run === 'RUNNING', { timeout: 5000, label: 'repeat run running' });
      await harness.waitFor(
        (frame) => window.__bssHarness.readLog().includes(frame),
        { args: [firstCheckpointFrame], timeout: checkpointTimeout, label: `repeat checkpoint ${firstCheckpointFrame}` }
      );
      const b64 = await harness.readLogicalBase64();
      const logical2 = Buffer.from(b64, 'base64');
      const repeatHash = sha256(logical2);
      const refRgb = referenceByFrame.get(firstCheckpointFrame);
      const cmp2 = compareCanvasToReference(logical2, refRgb);
      live.repeat = {
        frame: firstCheckpointFrame,
        runs: 2,
        hash1: sha256(firstCheckpointBuf),
        hash2: repeatHash,
        identical: firstCheckpointBuf.equals(logical2),
        secondMismatchedPixels: cmp2.mismatchedPixels,
        secondBottomRowsNonBlack: cmp2.bottomRowsNonBlack,
      };
      await harness.keyUp('H');
    } else {
      live.repeat = { frame: null, runs: 1, identical: false, secondMismatchedPixels: null, secondBottomRowsNonBlack: null };
    }
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
    live.consoleErrors = harness.consoleErrors.map((m) => ({ kind: m.kind, type: m.type || null, text: m.text }));
    live.dialogs = harness.dialogs.map((d) => ({ type: d.type, message: d.message }));
    live.ok = live.checkpointSummary.allOk
      && live.checkpointSummary.total > 0
      && live.repeat && live.repeat.identical
      && live.repeat.secondMismatchedPixels === 0
      && live.repeat.secondBottomRowsNonBlack === 0
      && live.consoleErrors.length === 0
      && live.dialogs.length === 0
      && live.state.run === 'RUNNING'
      && live.compiled.errors === '';
    live.ran = true;
    return live;
  } finally {
    try { await harness.keyUp('H'); } catch (_) {}
    try { await harness.keyUp('Space'); } catch (_) {}
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
    try { await harness.restoreStorage(); } catch (_) {}
    try { await harness.close(); closed = true; } catch (_) {}
    live.cleanup = { profileDirRemoved: !fs.existsSync(profileDir), browserClosed: closed };
  }
}

// ---------------------------------------------------------------------------
// Offline checks, results schema, CLI
// ---------------------------------------------------------------------------
function paddedBankLocal(banks, bank) {
  const src = banks[bank];
  const b = Buffer.alloc(65536);
  if (src && src.length) Buffer.from(src).copy(b, 0, 0, Math.min(src.length, 65536 - 0));
  return b;
}

export function buildOfflineChecks(data) {
  const checks = [];
  const push = (name, ok, detail = {}) => checks.push({ name, ok: !!ok, detail });
  const m = data.manifest;
  const ext = data.extraction;
  const sp = data.offlineChecks.softwarePlayback;
  push('decoder raw mismatches confined to overshoot patch prefix',
    ext.decoderStats.nonTopLeftMismatchFrames === 0
      && ext.decoderStats.overshootPatchedFrames === ext.decoderStats.rawDecoderMismatchFrames,
    ext.decoderStats);
  push('software playback of exported assets matches all reference frame hashes',
    data.softwarePlayback.allFrameHashMismatches === 0,
    { framesRendered: sp.framesRendered, mismatches: data.softwarePlayback.allFrameHashMismatches, patchEntriesApplied: sp.patchEntriesApplied });
  const cpBad = sp.checkpoints.filter((c) => !c.matches);
  push('software playback checkpoints match reference RGB pixel-exactly',
    cpBad.length === 0 && sp.checkpoints.length === m.checkpoints.length,
    { checkpoints: sp.checkpoints.length, failed: cpBad.length, mismatchedPixelsTotal: sp.checkpoints.reduce((a, c) => a + c.mismatchedPixels, 0) });
  push('locked milestone frames match harness-v1 goldens',
    data.milestoneChecks.every((c) => c.ok),
    { milestones: data.milestoneChecks.length, failed: data.milestoneChecks.filter((c) => !c.ok).map((c) => c.frame) });

  // Block headers / sizes parsed from the packed banks.
  const nStates = m.paletteStates.length;
  const bgBank0 = paddedBankLocal(data.banks, m.banks.bgBankBase);
  const sprBank0 = paddedBankLocal(data.banks, m.banks.sprBankBase);
  const patchBank0 = paddedBankLocal(data.banks, m.banks.patchBlockBank);
  const bA = parseTextureBlock(bgBank0, BG_ATLAS_A_OFFSET);
  const bB = parseTextureBlock(bgBank0, BG_ATLAS_B_OFFSET);
  const bBase = parseTextureBlock(bgBank0, BASE_BLOCK_OFFSET);
  const bSpr = parseTextureBlock(sprBank0, 0);
  const patchOff = m.blocks.patch.count ? m.blocks.patch.blocks[0].offset : 0;
  const bPatch = m.blocks.patch.count
    ? parseTextureBlock(patchBank0, patchOff)
    : { width: PATCH_BLOCK_W, height: PATCH_BLOCK_H, bpp: 4, hasKey: false, keyIndex: null, sizeBytes: m.blocks.patch.byteSize };
  push('BG atlas A block 256x256 4bpp keyed index 0',
    bA.width === 256 && bA.height === 256 && bA.bpp === 4 && bA.hasKey && bA.keyIndex === 0 && bA.sizeBytes === 32824,
    { width: bA.width, height: bA.height, bpp: bA.bpp, keyIndex: bA.keyIndex, sizeBytes: bA.sizeBytes, cells: m.blocks.bgAtlasA.realCells });
  push('BG atlas B block 64x64 4bpp keyed index 0',
    bB.width === 64 && bB.height === 64 && bB.bpp === 4 && bB.hasKey && bB.keyIndex === 0 && bB.sizeBytes === 2104,
    { width: bB.width, height: bB.height, bpp: bB.bpp, keyIndex: bB.keyIndex, sizeBytes: bB.sizeBytes, cells: m.blocks.bgAtlasB.realCells });
  push('base clear/backdrop block 16x8 4bpp opaque',
    bBase.width === 16 && bBase.height === 8 && bBase.bpp === 4 && !bBase.hasKey && bBase.sizeBytes === 120,
    { width: bBase.width, height: bBase.height, bpp: bBase.bpp, keyIndex: bBase.keyIndex, sizeBytes: bBase.sizeBytes });
  push('sprite atlas block 256x256 4bpp keyed index 0',
    bSpr.width === 256 && bSpr.height === 256 && bSpr.bpp === 4 && bSpr.hasKey && bSpr.keyIndex === 0 && bSpr.sizeBytes === 32824,
    { width: bSpr.width, height: bSpr.height, bpp: bSpr.bpp, keyIndex: bSpr.keyIndex, sizeBytes: bSpr.sizeBytes, cells: m.blocks.spriteAtlas.cells });
  push('overshoot patch block 32x8 4bpp opaque',
    bPatch.width === PATCH_BLOCK_W && bPatch.height === PATCH_BLOCK_H && bPatch.bpp === 4 && !bPatch.hasKey && bPatch.sizeBytes === m.blocks.patch.byteSize,
    { width: bPatch.width, height: bPatch.height, bpp: bPatch.bpp, keyIndex: bPatch.keyIndex, sizeBytes: bPatch.sizeBytes, count: m.blocks.patch.count });
  push('BG cells fit atlas A/B capacity and palettes use <=16 entries',
    m.blocks.bgAtlasA.realCells <= 1023 && m.blocks.bgAtlasB.realCells <= 63
      && m.paletteStates.every((p) => p.bgPaletteRgb.length === 16 && p.spritePaletteRgb.length === 16),
    { atlasA: m.blocks.bgAtlasA.realCells, atlasB: m.blocks.bgAtlasB.realCells, paletteStates: nStates });
  push('sprite cells fit one 4bpp 256x256 atlas',
    m.blocks.spriteAtlas.cells <= 1024 && m.blocks.spriteAtlas.cells === data.stats.uniqueSpriteStates * 0 + data.extraction.spriteCells.length,
    { cells: m.blocks.spriteAtlas.cells });

  // Bank fit / BSROM.
  let bankOver = 0, bankCount = 0, maxBank = 0;
  for (const k of Object.keys(data.banks)) {
    const b = data.banks[k];
    bankCount++;
    if (b.length > 65536 || Number(k) > 255) bankOver++;
    if (Number(k) > maxBank) maxBank = Number(k);
  }
  push('all BSROM banks fit 64 KiB and bank index < 256',
    bankOver === 0 && m.banks.usedBankCount <= 256 && m.banks.maxBank < 256,
    { usedBankCount: m.banks.usedBankCount, maxBank: m.banks.maxBank, bankOver, bsromBytes: m.bsrom.bytes, footprintBytes: m.banks.totalFootprintBytes, declaredBytes: m.banks.totalDeclaredBytes });
  push('layout vertex buffers + runtime fit RAMH16 budget (<=65536 B)',
    m.runtime.ramUsedBytes <= 65536 && m.runtime.ramRows <= 2048 && m.runtime.ramRows * 32 >= m.runtime.ramUsedBytes,
    { ramUsedBytes: m.runtime.ramUsedBytes, ramRows: m.runtime.ramRows, ramMaxBytes: m.runtime.ramMaxBytes });
  push('frame record table fits one 64 KiB record bank',
    m.frameRecords.count * m.frameRecords.recordBytes <= 65536 && m.frameRecords.recordBytes === FRAME_RECORD_BYTES,
    { count: m.frameRecords.count, recordBytes: m.frameRecords.recordBytes, bytes: m.frameRecords.count * m.frameRecords.recordBytes });

  // Descriptor/template consistency across every frame record and patch entry.
  let recBad = 0, patchEntriesSeen = 0, patchBad = 0, behindMax = 0, frontMax = 0, layoutCounts = { 0: 0, 1: 0, 2: 0 };
  const recBuf = paddedBankLocal(data.banks, m.frameRecords.bank);
  const layoutById = new Map(m.layouts.map((L) => [L.id, L]));
  const bufRanges = [];
  for (const L of m.layouts) {
    for (const which of ['bufA', 'bufB']) {
      const b = L[which];
      if (b && b.bytes) bufRanges.push({ base: b.ramAddr, end: b.ramAddr + b.bytes });
    }
  }
  const patchBankCache = new Map();
  for (let i = 0; i < m.frameRecords.count; i++) {
    const o = i * FRAME_RECORD_BYTES;
    const bgBank = recBuf[o], sprBank = recBuf[o + 1], layoutId = recBuf[o + 2];
    const sprDataBank = recBuf[o + 3], patchBank = recBuf[o + 4];
    const behindOff = recBuf.readUInt16LE(o + 6), frontOff = recBuf.readUInt16LE(o + 8);
    const patchOff = recBuf.readUInt16LE(o + 10), patchQuadOff = recBuf.readUInt16LE(o + 12);
    const patchCount = recBuf.readUInt16LE(o + 14);
    const behindQ = recBuf[o + 16], frontQ = recBuf[o + 17];
    if (layoutId > 2 || !layoutById.has(layoutId)) recBad++;
    if (bgBank < m.banks.bgBankBase || bgBank >= m.banks.bgBankBase + nStates) recBad++;
    if (sprBank < m.banks.sprBankBase || sprBank >= m.banks.sprBankBase + nStates) recBad++;
    if (layoutId !== 2) {
      if (behindQ > 0 || frontQ > 0) {
        if (sprDataBank >= m.banks.usedBankCount) recBad++;
        if (!data.banks[sprDataBank] || behindOff + behindQ * 48 > 65536 || frontOff + frontQ * 48 > 65536 || frontOff + frontQ * 48 > data.banks[sprDataBank].length) recBad++;
      }
      if (behindQ > 127 || frontQ > 127) recBad++;
      if (behindQ > behindMax) behindMax = behindQ;
      if (frontQ > frontMax) frontMax = frontQ;
    }
    layoutCounts[layoutId] = (layoutCounts[layoutId] || 0) + 1;
    if (patchCount > 0) {
      if (patchBank >= m.banks.usedBankCount) { patchBad++; }
      else {
        if (!patchBankCache.has(patchBank)) patchBankCache.set(patchBank, paddedBankLocal(data.banks, patchBank));
        const pb = patchBankCache.get(patchBank);
        for (let j = 0; j < patchCount; j++) {
          const eo = patchOff + j * PATCH_ENTRY_BYTES;
          if (eo + PATCH_ENTRY_BYTES > 65536) { patchBad++; break; }
          const dest = pb.readUInt16LE(eo);
          if (!bufRanges.some((r) => dest >= r.base && dest + 44 <= r.end)) patchBad++;
        }
        patchEntriesSeen += patchCount;
      }
    }
    if (patchQuadOff !== 0xffff && !m.blocks.patch.blocks.some((b) => b.offset === patchQuadOff)) recBad++;
  }
  push('frame records reference valid banks/layouts/sprite/patch descriptors',
    recBad === 0, { frames: m.frameRecords.count, badRecords: recBad, layoutCounts, maxBehindQuads: behindMax, maxFrontQuads: frontMax });
  push('all incremental BG patch destinations fall inside layout buffers',
    patchBad === 0 && patchEntriesSeen === m.patchData.totalEntries,
    { entries: patchEntriesSeen, expected: m.patchData.totalEntries, bad: patchBad, maxPerFrame: m.patchData.maxEntriesPerFrame, banks: m.blocks.patch.count });
  push('layout draw-call chunks respect 255-triangle TEXPOLY limit and cover buffers',
    m.layouts.every((L) => L.drawCalls.every((c) => c.triCount > 0 && c.triCount <= 255 && c.triCount % 2 === 0)
      && L.drawCalls.reduce((a, c) => a + c.quads, 0) === L.slots.length + L.bSlots.length),
    m.layouts.map((L) => ({ id: L.id, slots: L.slots.length, bSlots: L.bSlots.length, calls: L.drawCalls.length, triangles: L.drawCalls.reduce((a, c) => a + c.triCount, 0) })));

  // Script content.
  const src = data.scriptSource || '';
  const scriptTokens = ['oclk(1)', 'fps16(60)', 'ramh16(', 'romb(', 'ipt16(', 'texpoly(', 'syn()', 'btn(',
    'out16(', 'ipt16(', 'sndc(', 'wave(', 'jmp(to:', 'loc:'];
  push('generated Bscript contains required runtime loop, input/audio stubs and existing opcodes',
    scriptTokens.every((t) => src.includes(t)) && m.script.sha256 === sha256(src),
    { bytes: Buffer.byteLength(src), lines: src.split('\n').length, sha256: m.script.sha256 });

  // Coverage / checkpoints.
  const cpFrames = m.checkpoints.map((c) => c.frame);
  const requiredMilestones = Object.keys(MILESTONE_FRAMES).map(Number).filter((f) => f >= m.window.start && f <= m.window.end);
  const milestonesCovered = requiredMilestones.every((f) => cpFrames.includes(f));
  const fullWindow = m.window.start === DEFAULT_START && m.window.end === DEFAULT_END;
  const defaultCovered = !fullWindow || DEFAULT_CHECKPOINTS.every((f) => cpFrames.includes(f));
  push('checkpoint coverage includes locked milestones and all representative phases',
    milestonesCovered && defaultCovered,
    { window: m.window, checkpoints: cpFrames.length, milestonesCovered, defaultCovered, frames: cpFrames });
  push('frame window coverage matches requested playback range',
    m.window.frameCount === m.window.end - m.window.start + 1 && ext.frames.length === m.window.frameCount && data.softwarePlayback.frameCount === m.window.frameCount,
    { window: m.window, extractedFrames: ext.frames.length });
  return checks;
}

export function buildDecisionMetadata({ data, live }) {
  const m = data.manifest;
  const liveOk = !!(live && live.ran && live.ok);
  const cp = live && live.checkpoints ? live.checkpoints : [];
  return {
    path: 'A',
    verdict: liveOk ? 'path-a-existing-opcodes-proven' : (live && live.ran ? 'path-a-live-failed' : 'path-a-offline-proven-pending-live'),
    existingOpcodesOnly: true,
    engineChangesRequired: [],
    engineChangesImplemented: [],
    liveVerified: liveOk,
    basis: {
      dynamicFrames: m.window.frameCount,
      fullWindow: m.window.start === DEFAULT_START && m.window.end === DEFAULT_END,
      banksUsed: m.banks.usedBankCount,
      bankLimit: 256,
      ramRows: m.runtime.ramRows,
      ramMaxRows: 2048,
      uniquePaletteStates: m.paletteStates.length,
      bgCells: m.analysis.bgCellsTotal,
      spriteCells: m.analysis.spriteCellsTotal,
      patchEntries: m.patchData.totalEntries,
      liveCheckpoints: cp.length,
      liveCheckpointsMatched: cp.filter((c) => c.matches).length,
      liveFpsAvg: live && live.perf ? live.perf.fps.avg : null,
      liveTaskMsPerFrame: live && live.perf ? live.perf.taskMsPerFrame : null,
      liveScriptMsPerFrame: live && live.perf ? live.perf.scriptMsPerFrame : null,
    },
    rationale: 'All dynamic frames are reproduced pixel-exactly with existing opcodes via per-palette 4bpp cell atlases, fixed-layout vertex buffers patched incrementally, precomputed sprite vertex buffers, and TEXPOLY chunking; no runtime texture/tilemap/engine extension is required.',
  };
}

export function buildResults({ data, outDir, options, live = null, offlineChecks, startedAt, finishedAt }) {
  const m = data.manifest;
  const liveSummary = live ? {
    ran: live.ran,
    ok: live.ok,
    scale: live.scale,
    url: live.url,
    browser: live.browser,
    compiled: live.compiled,
    canvas: live.canvas,
    checkpointSummary: live.checkpointSummary,
    checkpoints: live.checkpoints,
    repeat: live.repeat,
    perf: live.perf,
    consoleErrors: live.consoleErrors,
    dialogs: live.dialogs,
    activeElement: live.activeElement,
    state: live.state,
    cleanup: live.cleanup,
    files: live.files,
  } : { ran: false, reason: options.assetsOnly ? '--assets-only' : options.noLive ? '--no-live' : 'not run' };
  return {
    schema: SCHEMA_RESULTS,
    version: VERSION,
    generator: GENERATOR,
    startedAt,
    finishedAt,
    status: null, // set by caller
    mode: options.mode || (options.assetsOnly ? 'assets-only' : options.noLive ? 'no-live' : 'live'),
    environment: {
      node: process.version,
      platform: process.platform,
      url: options.url || null,
      browser: live ? live.browser : null,
      options: {
        out: outDir, start: options.start, end: options.end,
        checkpoints: options.checkpoints || null,
        scale: options.scale ?? null,
        assetsOnly: !!options.assetsOnly, noLive: !!options.noLive, live: !!options.live,
        sampleMs: options.sampleMs ?? null,
      },
    },
    assets: {
      bsrom: m.bsrom,
      script: m.script,
      manifest: { bytes: Buffer.byteLength(JSON.stringify(m, null, 2) + '\n'), schema: m.schema },
      window: m.window,
      paletteStates: m.paletteStates.length,
      bgCells: m.analysis.bgCellsTotal,
      spriteCells: m.analysis.spriteCellsTotal,
      patchEntries: m.patchData.totalEntries,
      patchBlocks: m.analysis.patchBlocks,
      spriteVertexStates: m.analysis.uniqueSpriteDrawStates,
      layouts: m.layouts.map((L) => ({
        id: L.id, name: L.name, slots: L.slots.length, bSlots: L.bSlots.length,
        drawCalls: L.drawCalls.length, triangles: L.drawCalls.reduce((a, c) => a + c.triCount, 0),
        bufA: L.bufA ? { ramAddr: L.bufA.ramAddr, bytes: L.bufA.bytes } : null,
        bufB: L.bufB ? { ramAddr: L.bufB.ramAddr, bytes: L.bufB.bytes } : null,
      })),
      budgets: {
        ram: { rows: m.runtime.ramRows, maxRows: 2048, usedBytes: m.runtime.ramUsedBytes, maxBytes: m.runtime.ramMaxBytes },
        rom: { banksUsed: m.banks.usedBankCount, maxBanks: 256, footprintBytes: m.banks.totalFootprintBytes, declaredBytes: m.banks.totalDeclaredBytes, bsromTextBytes: m.bsrom.bytes },
        binary: live && live.compiled ? { bytes: live.compiled.binaryBytes, bits: live.compiled.binaryBits, asmChars: live.compiled.asmChars } : null,
        blocks: {
          bgAtlasABytes: m.blocks.bgAtlasA.byteSize, bgAtlasBBytes: m.blocks.bgAtlasB.byteSize,
          baseBytes: m.blocks.base.byteSize, spriteAtlasBytes: m.blocks.spriteAtlas.byteSize,
          patchBlockBytes: m.blocks.patch.byteSize, patchBlocks: m.blocks.patch.count,
          bgBankBytes: BG_BANK_BYTES, spriteBankBytes: SPR_BANK_BYTES,
        },
      },
    },
    offline: {
      decoder: data.offlineChecks.decoder,
      milestoneChecks: data.offlineChecks.milestoneChecks,
      softwarePlayback: data.offlineChecks.softwarePlayback,
      timings: data.timings,
      checkpoints: m.checkpoints,
    },
    live: liveSummary,
    decision: buildDecisionMetadata({ data, live }),
    checks: offlineChecks,
    notes: [
      'Reference harness values are provisional (harness-v1) and not externally calibrated.',
      'Playback is descriptor-driven from real extracted reference frames; true input-driven gameplay/AI is Stage 5.',
      'Audio is represented by a scheduler workload/event stub only (no ROM audio assets in this prototype).',
    ],
    reproduction: [
      'node tools/punchout/glass-joe-dynamic.mjs (full 2034..5400 live verification)',
      'node tools/punchout/glass-joe-dynamic.mjs --assets-only',
      'node tools/punchout/glass-joe-dynamic.mjs --start 4780 --end 5080 --out punchout-assets/proto/glass-joe-dynamic/worst --live --sample-ms 4000',
      'node tests/punchout-glass-joe-dynamic-test.mjs',
    ],
  };
}

function parseFrameList(text, name = 'checkpoints') {
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${name} requires a frame list`);
  const out = new Set();
  for (const token of text.split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d+)-(\d+)$/.exec(token);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]);
      if (!Number.isInteger(a) || !Number.isInteger(b) || b < a) throw new Error(`${name} invalid range "${token}"`);
      for (let f = a; f <= b; f++) out.add(f);
    } else {
      if (!/^\d+$/.test(token)) throw new Error(`${name} invalid frame "${token}"`);
      out.add(Number(token));
    }
  }
  return [...out].sort((a, b) => a - b);
}

export function parseArgs(argv) {
  const opts = {
    out: null,
    start: DEFAULT_START,
    end: DEFAULT_END,
    checkpoints: null,
    url: DEFAULT_URL,
    scale: 1,
    assetsOnly: false,
    noLive: false,
    live: false,
    sampleMs: DEFAULT_SAMPLE_MS,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} requires a value`);
      return argv[++i];
    };
    if (a === '--out') opts.out = path.resolve(need());
    else if (a === '--start') {
      const v = Number(need());
      if (!Number.isInteger(v) || v < 2) throw new Error('--start must be an integer >= 2');
      opts.start = v;
    } else if (a === '--end') {
      const v = Number(need());
      if (!Number.isInteger(v) || v < 2) throw new Error('--end must be an integer >= 2');
      opts.end = v;
    } else if (a === '--frames' || a === '--checkpoints') {
      opts.checkpoints = parseFrameList(need());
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
  if (opts.end < opts.start) throw new Error(`--end (${opts.end}) must be >= --start (${opts.start})`);
  if (opts.checkpoints) {
    for (const f of opts.checkpoints) {
      if (f < opts.start || f > opts.end) throw new Error(`checkpoint ${f} outside window ${opts.start}..${opts.end}`);
    }
    if (!opts.checkpoints.length) throw new Error('checkpoint list is empty');
  }
  if (!opts.out) {
    opts.out = (opts.start === DEFAULT_START && opts.end === DEFAULT_END)
      ? DEFAULT_OUT_DIR
      : path.join(DEFAULT_OUT_DIR, `window-${opts.start}-${opts.end}`);
  }
  opts.outExplicit = argv.includes('--out');
  return opts;
}

const HELP = `Punch-Out Stage 3 dynamic Glass Joe fight playback prototype

Usage:
  node tools/punchout/glass-joe-dynamic.mjs [options]

Options:
  --out DIR            Output directory (default: punchout-assets/proto/glass-joe-dynamic;
                       custom windows default to punchout-assets/proto/glass-joe-dynamic/window-<start>-<end>)
  --start N            First completed reference frame (default: ${DEFAULT_START})
  --end N              Last completed reference frame (default: ${DEFAULT_END})
  --frames LIST        Checkpoint frames for live pixel verification (also --checkpoints;
                       comma/space list and a-b ranges; default milestones + later phases)
  --checkpoints LIST   Alias for --frames
  --url URL            Bssembler page URL (default: ${DEFAULT_URL})
  --scale N            Canvas scale 1..8 used for live verification (default: 1)
  --assets-only        Generate assets/manifest/results offline without launching Chrome
  --no-live            Same as --assets-only
  --live               Explicitly run live verification (default unless skipped)
  --sample-ms N        Live FPS/CDP performance sampling window in ms (default: ${DEFAULT_SAMPLE_MS})
  --json               Print the full results JSON to stdout
  --help, -h           Show this help

Outputs under --out: glass-joe-dynamic.bsrom, glass-joe-dynamic.bs, manifest.json,
results.json, checkpoints/frame-NNNN-reference.png, and on live runs live/diff PNGs.
`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { console.error(err.message); process.exitCode = 1; return; }
  if (opts.help) { console.log(HELP); return; }
  const wantLive = !(opts.assetsOnly || opts.noLive);
  if (!opts.live && !wantLive) opts.live = false;
  if (opts.live) { opts.assetsOnly = false; opts.noLive = false; }
  const startedAt = new Date().toISOString();
  let exitCode = 0;
  let data = null;
  let results = null;
  try {
    const rom = loadRom();
    // For explicit checkpoints validate all inside window; for default list filter
    // (and fall back to window endpoints if none exist in a custom sub-window).
    let cps;
    if (opts.checkpoints) {
      cps = opts.checkpoints;
    } else {
      cps = DEFAULT_CHECKPOINTS.filter((f) => f >= opts.start && f <= opts.end);
      if (!cps.length) cps = [opts.start, opts.end].filter((v, i, a) => a.indexOf(v) === i);
    }
    data = buildDynamicAssetData({ rom, start: opts.start, end: opts.end, checkpoints: cps });
    const written = writeDynamicAssets({ outDir: opts.out, data });
    const m = data.manifest;
    console.log(`glass-joe dynamic: frames ${m.window.start}..${m.window.end} (${m.window.frameCount}), checkpoints=${m.checkpoints.length}, paletteStates=${m.paletteStates.length}, bgCells=${m.analysis.bgCellsTotal} (A ${m.blocks.bgAtlasA.realCells}/B ${m.blocks.bgAtlasB.realCells}), spriteCells=${m.blocks.spriteAtlas.cells}, spriteStates=${m.analysis.uniqueSpriteDrawStates}, patchEntries=${m.patchData.totalEntries}, patchBlocks=${m.analysis.patchBlocks}`);
    console.log(`assets: banks=${m.banks.usedBankCount}/256 footprint=${m.banks.totalFootprintBytes} B declared=${m.banks.totalDeclaredBytes} B bsrom=${m.bsrom.bytes} B, script=${m.script.bytes} B, RAM=${m.runtime.ramUsedBytes} B (${m.runtime.ramRows} rows)`);
    console.log(`offline: decoderRawMismatchFrames=${m.analysis.decoderRawMismatchFrames} (overshootPatched=${m.analysis.overshootPatchedFrames}) softwarePlaybackFrames=${data.offlineChecks.softwarePlayback.framesRendered} hashMismatches=${data.offlineChecks.softwarePlayback.allFrameHashMismatches} checkpointMismatches=${data.offlineChecks.softwarePlayback.checkpoints.filter((c) => !c.matches).length}`);
    const offlineChecks = buildOfflineChecks(data);
    results = buildResults({ data, outDir: opts.out, options: opts, live: null, offlineChecks, startedAt, finishedAt: new Date().toISOString() });
    if (wantLive) {
      try {
        const live = await runLiveVerification({ outDir: opts.out, url: opts.url, scale: opts.scale, data, options: { sampleMs: opts.sampleMs } });
        results.live = {
          ...live,
          ran: live.ran,
        };
        results.mode = 'live';
        results.decision = buildDecisionMetadata({ data, live });
        results.checks.push({
          name: 'live checkpoint pixel match + bottom rows + repeat + console clean',
          ok: live.ok,
          detail: {
            checkpoints: live.checkpointSummary,
            repeat: live.repeat,
            consoleErrors: live.consoleErrors.length,
            dialogs: live.dialogs.length,
            fpsAvg: live.perf ? live.perf.fps.avg : null,
            taskMsPerFrame: live.perf ? live.perf.taskMsPerFrame : null,
          },
        });
        console.log(`live: scale=${live.scale} checkpoints=${live.checkpointSummary.matched}/${live.checkpointSummary.total} repeat=${live.repeat ? live.repeat.identical : false} consoleErrors=${live.consoleErrors.length} fpsAvg=${live.perf ? live.perf.fps.avg : '-'} taskMs/frame=${live.perf ? live.perf.taskMsPerFrame : '-'} scriptMs/frame=${live.perf ? live.perf.scriptMsPerFrame : '-'}`);
        if (live.checkpoints.some((c) => !c.matches)) {
          for (const c of live.checkpoints.filter((x) => !x.matches)) console.error(`  checkpoint ${c.frame} mismatch=${c.mismatchedPixels} maxDelta=${c.maxChannelDelta} bottomBad=${c.bottomRowsNonBlack} bbox=${JSON.stringify(c.mismatchBBox)}`);
        }
      } catch (err) {
        results.status = 'blocked';
        results.error = String(err && err.message ? err.message : err);
        results.decision = buildDecisionMetadata({ data, live: null });
        results.blocker = {
          message: results.error,
          reproduction: [
            'Ensure the repo is served at http://127.0.0.1:8000/index.html (existing local server; do not stop/restart it).',
            'Ensure a local Chrome/Chromium/Edge is installed (or set BSSEMBLER_LIVE_BROWSER).',
            'node tools/punchout/glass-joe-dynamic.mjs',
          ],
        };
        console.error('LIVE BLOCKED/FAILED: ' + results.error);
        exitCode = 2;
      }
    }
    if (results.status !== 'blocked') {
      results.status = offlineChecks.every((c) => c.ok) && (!results.live.ran || results.live.ok) ? (results.mode === 'live' ? 'ok' : results.mode) : 'failed-checks';
      if (results.status === 'failed-checks') exitCode = 1;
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
