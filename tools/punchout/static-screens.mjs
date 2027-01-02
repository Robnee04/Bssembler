#!/usr/bin/env node
/* Punch-Out Stage 4 static-screen baker and verifier.
 *
 * Generalizes the Stage 3 title prototype into a production-quality Path A
 * renderer for arbitrary locked reference-scenario frames. Each static screen
 * is captured from the real Rev 1 ROM through the deterministic reference NES
 * harness (scenario controller timeline -> PPU/mapper snapshot + visible
 * writes/DMA at the start of the PPU frame rendering completed frame N),
 * decoded in software, and baked into per-screen local BSROM banks:
 *
 *   local bank 0  BG atlas 256x256 4bpp keyed (cell 0 transparent, palette
 *                slots 1..12 = four BG subpalettes x 3 colours, 13..15 black),
 *                opaque 16x8 4bpp base block (black + backdrop), and optional
 *                opaque 32x8 4bpp overshoot patch block.
 *   local bank 1  sprite atlas 256x256 4bpp keyed (slot 0 transparent,
 *                slots 1..12 = four sprite subpalettes x 3 colours).
 *   local bank 2  vertex data (base 2 quads, behind/front sprite quads,
 *                BG 8x8 cell quads in <=127-quad draw chunks, optional patch
 *                quad).
 *
 * Rendering uses only existing Bssembler Path A opcodes (OCLK, FPS16, RAMH16,
 * ROMB, IPT16, TEXPOLY, SYN, JMP; no engine/compiler changes). Draw order is
 * base -> behind-BG sprites (descending OAM index) -> BG cells -> front
 * priority sprites (descending OAM index) -> overshoot patch. Sprites are
 * baked as screen-oriented cells (8x8 and 8x16, flips resolved by decoder).
 * Layered painter order is verified against the reference decoder; the rare
 * lower-OAM behind-BG vs higher-OAM front-sprite conflict is handled by
 * clipping/splitting the front sprite quads around lower-OAM behind pixels.
 *
 * Offline software decode-vs-reference and asset-reconstruction-vs-reference
 * are both verified at 0 mismatched pixels for all seven locked screens with
 * canvas rows 240..255 black. Unless --assets-only/--no-live is passed, the
 * shared isolated live-browser harness (tools/lib/live-harness.mjs) loads the
 * combined BSROM, runs each generated script in Bssembler, and verifies the
 * live 256x256 canvas, deterministic reset repeat, FPS, and clean console.
 *
 * Node built-ins only. Generated outputs live under git-ignored
 * punchout-assets/static-screens/. Never modifies engine/compiler source,
 * existing docs/tools, or the local server.
 *
 * Usage:
 *   node tools/punchout/static-screens.mjs [--out DIR] [--ids LIST]
 *     [--assets-only] [--live] [--no-live] [--url URL] [--scale N]
 *     [--sample-ms N] [--json] [--help]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom } from './rom.mjs';
import { NES } from './refnes/nes.mjs';
import { getScenario, parseInputSpec, applyInputsUpToFrame, GOLDENS } from './refnes/scenario.mjs';
import { NES_PALETTE_RGB } from './palette.mjs';
import { encodePngRgba } from './png.mjs';
import {
  makeBsrom,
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

// ---------------------------------------------------------------------------
// Public constants and locked screen definitions
// ---------------------------------------------------------------------------
export const SCHEMA_MANIFEST = 'punchout-static-screen';
export const SCHEMA_ASSETS_MANIFEST = 'punchout-static-screens-assets';
export const SCHEMA_RESULTS = 'punchout-static-screens-results';
export const VERSION = 1;
export const GENERATOR = 'tools/punchout/static-screens.mjs';
export const DEFAULT_OUT_DIR = path.join(ROOT, 'punchout-assets', 'static-screens');
export const DEFAULT_URL = 'http://127.0.0.1:8000/index.html';
export const DEFAULT_SAMPLE_MS = 1200;
export const FPS_MIN_AVG_OK = 55;

export const SCREEN_W = 256;
export const SCREEN_H = 240;
export const CANVAS_SIZE = 256;

export const BG_ATLAS_W = 256;
export const BG_ATLAS_H = 256;
export const BG_CELL = 8;
export const BG_KEY_INDEX = 0;
export const BG_KEY_RGB = Object.freeze([255, 0, 255]);

export const SPR_ATLAS_W = 256;
export const SPR_ATLAS_H = 256;
export const SPR_CELL = 8;
export const SPR_KEY_INDEX = 0;
export const SPR_KEY_RGB = Object.freeze([255, 0, 255]);

export const BASE_BLOCK_W = 16;
export const BASE_BLOCK_H = 8;
export const BASE_BLOCK_BPP = 4;
export const PATCH_BLOCK_W = 32;
export const PATCH_BLOCK_H = 8;
export const PATCH_BLOCK_BPP = 4;

export const BG_ATLAS_OFFSET = 0;
export const BASE_BLOCK_OFFSET = 32832; // align16(32824)
export const PATCH_BLOCK_OFFSET = 32960; // align16(32832 + 120)
export const BG_ATLAS_BYTES = 32824;
export const SPR_ATLAS_BYTES = 32824;
export const BASE_BLOCK_BYTES = 120;
export const PATCH_BLOCK_BYTES = 184;

export const LOCAL_BANK_BG = 0;
export const LOCAL_BANK_SPRITE = 1;
export const LOCAL_BANK_VERTEX = 2;
export const LOCAL_BANK_COUNT = 3;

export const RAM_VERTEX_BASE = 4096;
export const RAM_ROW_BYTES = 32;
export const RAM_MIN_HEIGHT_ROWS = 384;
export const RAM_MAX_HEIGHT_ROWS = 2048;
export const MAX_QUADS_PER_CALL = 127; // <=254 triangles (TEXPOLY max 255)
export const QUAD_VERTEX_BYTES = 48;

export const LOSS_SCREEN_REFERENCE_SHA =
  'c0bb09b83392d032c3a87549137fd4a9f496828558e93059287f01fa7928e068';

export const STATIC_SCREENS = Object.freeze([
  Object.freeze({ id: 'opening_card', label: 'Mike Tyson opening card', scenario: 'boot_title', frame: 208 }),
  Object.freeze({ id: 'title', label: 'Title / menu screen', scenario: 'boot_title', frame: 642 }),
  Object.freeze({ id: 'ring_quote', label: 'Ring quote screen', scenario: 'menu_flow', frame: 790 }),
  Object.freeze({ id: 'profile_card', label: 'Glass Joe profile card', scenario: 'menu_flow', frame: 945 }),
  Object.freeze({ id: 'arena_intro', label: 'Glass Joe arena intro', scenario: 'menu_flow', frame: 1174 }),
  Object.freeze({ id: 'fight_arena', label: 'Glass Joe round-start arena + HUD', scenario: 'glass_joe', frame: 2034 }),
  Object.freeze({ id: 'loss_screen', label: 'Loss / rematch screen', scenario: 'glass_joe', frame: 5400 }),
]);

const SCREEN_BY_ID = new Map(STATIC_SCREENS.map((s) => [s.id, s]));

/** Look up a locked static-screen definition by id; throws on unknown id. */
export function getStaticScreen(id) {
  const screen = SCREEN_BY_ID.get(id);
  if (!screen) throw new Error(`Unknown static screen id: ${id}`);
  return screen;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function alignUp(value, align) {
  return Math.ceil(value / align) * align;
}

function trimmedLength(bytes) {
  let last = bytes.length - 1;
  while (last >= 0 && bytes[last] === 0) last--;
  return last + 1;
}

function countNonBlankPixels(rgb) {
  let n = 0;
  for (let i = 0; i + 2 < rgb.length; i += 3) {
    if (rgb[i] !== 0 || rgb[i + 1] !== 0 || rgb[i + 2] !== 0) n++;
  }
  return n;
}

function rgbPacked(r, g, b) {
  return ((r << 16) | (g << 8) | b) >>> 0;
}

function rgbTriple(packed) {
  return [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255];
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function effectiveNesRgb(index, grey) {
  let masked = index & 0x3f;
  if (grey) masked &= 0x30;
  const rgb = NES_PALETTE_RGB[masked];
  return [rgb[0], rgb[1], rgb[2]];
}

function expectedReferenceLock(scenarioName, frame) {
  const scenarioGoldens = GOLDENS[scenarioName];
  if (scenarioGoldens && scenarioGoldens.milestones) {
    for (const [label, milestone] of Object.entries(scenarioGoldens.milestones)) {
      if (milestone && milestone.frame === frame) {
        return {
          source: `GOLDENS.${scenarioName}.milestones.${label}`,
          expectedSha256: milestone.sha256,
          expectedNonBlankPixels: milestone.nonBlankPixels,
        };
      }
    }
  }
  if (scenarioName === 'glass_joe' && frame === 5400) {
    return {
      source: 'known-loss-screen-hash',
      expectedSha256: LOSS_SCREEN_REFERENCE_SHA,
      expectedNonBlankPixels: null,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Authentic NES PPU state capture with scenario controller timeline
// ---------------------------------------------------------------------------
function capturePpuSnapshot(p, m, completedFrame) {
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
 * Replay a scenario's exact controller timeline from reset up to max(frames)
 * and capture the start-of-PPU-frame snapshot, visible register writes, OAM
 * DMA events and reference RGB frame for each requested completed frame.
 * Frame numbering matches tools/punchout/refnes/capture.mjs and
 * glass-joe-dynamic.mjs: completed frame N is the framebuffer after N
 * stepFrame() calls, rendered during PPU frame N-1.
 */
function captureScenarioFrames(rom, scenarioName, frames) {
  if (!rom || !rom.prg || !rom.chr) throw new TypeError('captureScenarioFrameState requires a loaded ROM object');
  const scenario = getScenario(scenarioName);
  const wanted = Array.from(new Set(frames)).sort((a, b) => a - b);
  if (!wanted.length) throw new Error('captureScenarioFrameState requires at least one frame');
  for (const f of wanted) {
    if (!Number.isInteger(f) || f < 2) throw new Error(`completedFrame must be an integer >= 2 (got ${f})`);
  }
  const maxFrame = wanted[wanted.length - 1];
  const wantedSet = new Set(wanted);
  const entries = parseInputSpec(scenario.inputs, `${scenario.name} inputs`);

  const nes = new NES(rom, { traceApu: false });
  const p = nes.ppu;
  const m = nes.mapper;
  const origTickDot = p.tickDot;
  const origCpuWrite = p.cpuWrite;
  const origWriteDma = p.writeDma;

  const pending = new Map();
  const snapshotFrames = new Set();
  const captured = new Map();
  let active = null;

  p.tickDot = function patchedTickDot() {
    origTickDot.call(p);
    if (p.scanline === 0 && p.dot === 0) {
      const cf = p.frame + 1;
      if (wantedSet.has(cf) && !snapshotFrames.has(cf)) {
        snapshotFrames.add(cf);
        const obj = { snapshot: capturePpuSnapshot(p, m, cf), writes: [], dmaEvents: [] };
        pending.set(cf, obj);
        active = obj;
      }
    }
  };
  p.cpuWrite = function patchedCpuWrite(reg, value) {
    if (active && p.frame === active.snapshot.ppuFrame && p.scanline <= SCREEN_H - 1) {
      active.writes.push({ scanline: p.scanline, dot: p.dot, reg: reg & 7, value: value & 0xff });
    }
    return origCpuWrite.call(p, reg, value);
  };
  p.writeDma = function patchedWriteDma(bytes) {
    if (active && p.frame === active.snapshot.ppuFrame && p.scanline <= SCREEN_H - 1) {
      active.dmaEvents.push({ scanline: p.scanline, dot: p.dot, bytes: Buffer.from(bytes) });
    }
    return origWriteDma.call(p, bytes);
  };

  let cursor = 0;
  try {
    for (let frame = 1; frame <= maxFrame; frame++) {
      cursor = applyInputsUpToFrame(nes, entries, cursor, frame);
      nes.stepFrame();
      if (!wantedSet.has(frame)) continue;
      const obj = pending.get(frame);
      pending.delete(frame);
      if (!obj) throw new Error(`missing PPU snapshot for ${scenario.name} frame ${frame}`);
      const rgb = Buffer.from(p.getFrameRgb());
      const sha = sha256(rgb);
      const nonBlank = countNonBlankPixels(rgb);
      const lock = expectedReferenceLock(scenario.name, frame);
      if (lock) {
        if (sha !== lock.expectedSha256) {
          throw new Error(
            `reference hash mismatch for ${scenario.name} frame ${frame}: expected ${lock.expectedSha256} (${lock.source}), got ${sha}`
          );
        }
        if (
          lock.expectedNonBlankPixels !== null
          && lock.expectedNonBlankPixels !== undefined
          && nonBlank !== lock.expectedNonBlankPixels
        ) {
          throw new Error(
            `reference non-blank pixel mismatch for ${scenario.name} frame ${frame}: expected ${lock.expectedNonBlankPixels} (${lock.source}), got ${nonBlank}`
          );
        }
      }
      captured.set(frame, {
        snapshot: obj.snapshot,
        writes: obj.writes,
        dmaEvents: obj.dmaEvents,
        reference: {
          width: SCREEN_W,
          height: SCREEN_H,
          sha256: sha,
          nonBlankPixels: nonBlank,
          rgb,
        },
        referenceLock: lock
          ? {
              source: lock.source,
              expectedSha256: lock.expectedSha256,
              expectedNonBlankPixels: lock.expectedNonBlankPixels ?? null,
              matched: true,
            }
          : null,
      });
      if (active === obj) active = null;
    }
  } finally {
    p.tickDot = origTickDot;
    p.cpuWrite = origCpuWrite;
    p.writeDma = origWriteDma;
  }
  for (const f of wanted) {
    if (!captured.has(f)) throw new Error(`failed to capture ${scenario.name} frame ${f}`);
  }
  return captured;
}

/**
 * Capture the authentic PPU/mapper snapshot, visible register writes/DMA and
 * reference RGB frame for a locked scenario frame. Reference hashes are
 * verified against locked harness-v1 GOLDENS where available and against the
 * known loss/rematch frame 5400 hash.
 */
export function captureScenarioFrameState(rom, scenarioName, completedFrame) {
  const map = captureScenarioFrames(rom, scenarioName, [completedFrame]);
  const cap = map.get(completedFrame);
  return {
    snapshot: cap.snapshot,
    writes: cap.writes,
    dmaEvents: cap.dmaEvents,
    reference: cap.reference,
  };
}

// ---------------------------------------------------------------------------
// Vertex / texture helpers
// ---------------------------------------------------------------------------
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
  const out = Buffer.alloc(QUAD_VERTEX_BYTES);
  for (let i = 0; i < 6; i++) {
    out.writeInt16LE(seq[i][0], i * 8);
    out.writeInt16LE(seq[i][1], i * 8 + 2);
    out.writeInt16LE(seq[i][2], i * 8 + 4);
    out.writeInt16LE(seq[i][3], i * 8 + 6);
  }
  return out;
}

function makeBaseVertexBytes() {
  const black = encodeQuadVertexBytes({
    x0: 0, y0: 0, x1: 256, y1: 256, u0: 0, v0: 0, u1: 128, v1: 128,
  });
  const backdrop = encodeQuadVertexBytes({
    x0: 0, y0: 0, x1: 256, y1: 240, u0: 128, v0: 0, u1: 256, v1: 128,
  });
  return Buffer.concat([black, backdrop]);
}

function makePatchQuadVertexBytes() {
  return encodeQuadVertexBytes({
    x0: 0, y0: 0, x1: PATCH_BLOCK_W, y1: PATCH_BLOCK_H,
    u0: 0, v0: 0, u1: PATCH_BLOCK_W * 16, v1: PATCH_BLOCK_H * 16,
  });
}

function buildPatchBlock(pixelsRgb, width = PATCH_BLOCK_W, height = PATCH_BLOCK_H) {
  const unique = new Map();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const packed = rgbPacked(pixelsRgb[o], pixelsRgb[o + 1], pixelsRgb[o + 2]);
      unique.set(packed, rgbTriple(packed));
    }
  }
  if (unique.size > 16) {
    throw new Error(`overshoot patch block uses ${unique.size} unique colors (>16)`);
  }
  const entries = [...unique.entries()].sort((a, b) => a[0] - b[0]);
  const palette = new Array(16).fill(null).map(() => [0, 0, 0]);
  const map = new Map();
  entries.forEach(([packed, rgb], i) => {
    palette[i] = rgb;
    map.set(packed, i);
  });
  const indices = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const packed = rgbPacked(pixelsRgb[o], pixelsRgb[o + 1], pixelsRgb[o + 2]);
      indices[y * width + x] = map.get(packed);
    }
  }
  const block = makeTextureBlock(width, height, PATCH_BLOCK_BPP, palette, null, (x, y) => indices[y * width + x]);
  return { block, palette, indices, uniqueColors: unique.size };
}

// ---------------------------------------------------------------------------
// Asset baking: decoded layers -> palette-slot atlases + draw plan + banks
// ---------------------------------------------------------------------------
/**
 * Extract screen-oriented BG slot cells, sprite cells (8x8/8x16, flips
 * resolved), priority masking metadata and all vertex lists from a decoded
 * PPU frame.
 */
function extractScreenLayers({ decoded, snapshot, reference, screen }) {
  const startPal = snapshot.ppu.palette.map((v) => v & 0x3f);
  const grey = (snapshot.ppu.mask & 0x01) !== 0;

  // --- BG palette slots 1..12 (4 subpalettes x 3 colours) ---
  const bgPalette = new Array(16).fill(null).map(() => [0, 0, 0]);
  bgPalette[0] = BG_KEY_RGB.slice();
  for (let p = 0; p < 4; p++) {
    for (let ci = 1; ci <= 3; ci++) {
      bgPalette[1 + p * 3 + (ci - 1)] = effectiveNesRgb(startPal[p * 4 + ci], grey);
    }
  }
  const bgSlotPacked = bgPalette.map((c) => rgbPacked(c[0], c[1], c[2]));

  const bgSlotPixels = new Uint8Array(SCREEN_W * SCREEN_H);
  for (let px = 0; px < SCREEN_W * SCREEN_H; px++) {
    if (!decoded.layers.bgOpaque[px]) {
      bgSlotPixels[px] = 0;
      continue;
    }
    const master = decoded.layers.bg[px] & 0x3f;
    const masterRgb = NES_PALETTE_RGB[master];
    const masterPacked = rgbPacked(masterRgb[0], masterRgb[1], masterRgb[2]);
    const palId = decoded.layers.bgPaletteId[px] & 3;
    let slot = 0;
    for (let ci = 1; ci <= 3; ci++) {
      const s = 1 + palId * 3 + (ci - 1);
      if (bgSlotPacked[s] === masterPacked) { slot = s; break; }
    }
    if (!slot) {
      for (let s = 1; s <= 12; s++) {
        if (bgSlotPacked[s] === masterPacked) { slot = s; break; }
      }
    }
    if (!slot) {
      throw new Error(
        `static screen ${screen.id}: background colour index 0x${master.toString(16)} at `
        + `(${px % SCREEN_W},${(px / SCREEN_W) | 0}) cannot be represented by the 12-slot BG palette`
      );
    }
    bgSlotPixels[px] = slot;
  }

  // --- BG 8x8 screen cells (row-major; one quad per non-empty cell) ---
  const bgPatternMap = new Map();
  const bgPatterns = [];
  const bgCells = [];
  for (let ty = 0; ty < 30; ty++) {
    for (let tx = 0; tx < 32; tx++) {
      const pattern = Buffer.alloc(64);
      let nonEmpty = false;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const slot = bgSlotPixels[(ty * 8 + y) * SCREEN_W + tx * 8 + x];
          pattern[y * 8 + x] = slot;
          if (slot) nonEmpty = true;
        }
      }
      if (!nonEmpty) continue;
      const key = pattern.toString('hex');
      let patternIndex = bgPatternMap.get(key);
      if (patternIndex === undefined) {
        patternIndex = bgPatterns.length;
        bgPatternMap.set(key, patternIndex);
        bgPatterns.push(pattern);
      }
      bgCells.push({ tx, ty, patternIndex, localCell: patternIndex + 1 });
    }
  }
  if (bgPatterns.length > 1023) {
    throw new Error(`static screen ${screen.id}: BG cell atlas requires ${bgPatterns.length} real cells (>1023, cell 0 reserved transparent)`);
  }
  if (bgCells.length > 960) throw new Error(`static screen ${screen.id}: ${bgCells.length} non-empty BG cells (>960)`);

  const bgAtlasIndices = new Uint8Array(BG_ATLAS_W * BG_ATLAS_H); // cell 0 transparent (slot 0)
  for (let i = 0; i < bgPatterns.length; i++) {
    const local = i + 1;
    const col = local % 32;
    const row = Math.floor(local / 32);
    const pattern = bgPatterns[i];
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        bgAtlasIndices[(row * 8 + y) * BG_ATLAS_W + col * 8 + x] = pattern[y * 8 + x];
      }
    }
  }
  const bgBlock = makeTextureBlock(BG_ATLAS_W, BG_ATLAS_H, 4, bgPalette, BG_KEY_INDEX, (x, y) => bgAtlasIndices[y * BG_ATLAS_W + x]);
  assert(bgBlock.length === BG_ATLAS_BYTES, `unexpected BG atlas block size ${bgBlock.length}`);

  const bgQuadBytes = Buffer.alloc(bgCells.length * QUAD_VERTEX_BYTES);
  for (let i = 0; i < bgCells.length; i++) {
    const cell = bgCells[i];
    const col = cell.localCell % 32;
    const row = Math.floor(cell.localCell / 32);
    const u0 = col * 128;
    const v0 = row * 128;
    const x0 = cell.tx * 8;
    const y0 = cell.ty * 8;
    encodeQuadVertexBytes({ x0, y0, x1: x0 + 8, y1: y0 + 8, u0, v0, u1: u0 + 128, v1: v0 + 128 }).copy(bgQuadBytes, i * QUAD_VERTEX_BYTES);
  }

  // --- Sprite palette slots 1..12 ---
  const sprPalette = new Array(16).fill(null).map(() => [0, 0, 0]);
  sprPalette[0] = SPR_KEY_RGB.slice();
  for (let p = 0; p < 4; p++) {
    for (let ci = 1; ci <= 3; ci++) {
      sprPalette[1 + p * 3 + (ci - 1)] = effectiveNesRgb(startPal[0x10 + p * 4 + ci], grey);
    }
  }

  // --- Screen-oriented sprite pieces (8x8 and 8x16, flips applied by decoder) ---
  const rawGrids = [...decoded.spriteGrids.values()].sort((a, b) => a.oamIndex - b.oamIndex);
  const spritePieces = [];
  for (const g of rawGrids) {
    const height = g.height;
    if (height !== 8 && height !== 16) {
      throw new Error(`static screen ${screen.id}: unsupported OAM sprite height ${height}`);
    }
    const pieceCount = height / 8;
    const x0 = g.oamX & 0xff;
    const yTop = g.oamY + 1; // NES OAM Y is offset by one scanline
    for (let pi = 0; pi < pieceCount; pi++) {
      const pattern = Buffer.alloc(64);
      let anyOpaque = false;
      for (let r = 0; r < 8; r++) {
        const gridRow = g.rows[pi * 8 + r];
        for (let c = 0; c < 8; c++) {
          const cv = gridRow ? (gridRow[c] & 3) : 0;
          const slot = cv === 0 ? 0 : 1 + ((g.palette & 3) * 3) + (cv - 1);
          pattern[r * 8 + c] = slot;
          if (slot) anyOpaque = true;
        }
      }
      if (!anyOpaque) continue;
      const pieceY0 = yTop + pi * 8;
      const vx0 = Math.max(0, x0);
      const vx1 = Math.min(SCREEN_W, x0 + 8);
      const vy0 = Math.max(0, pieceY0);
      const vy1 = Math.min(SCREEN_H, pieceY0 + 8);
      if (vx1 <= vx0 || vy1 <= vy0) continue;
      spritePieces.push({
        oamIndex: g.oamIndex,
        pieceIndex: pi,
        priority: !!g.priority,
        palette: g.palette & 3,
        height,
        x0,
        y0: pieceY0,
        vx0, vy0, vx1, vy1,
        pattern,
        patKey: pattern.toString('hex'),
        mask: null,
      });
    }
  }

  // --- Priority conflict detection + front sprite masking ---
  const pixelSprites = new Map();
  const behindPixelsByOam = new Map();
  for (const pc of spritePieces) {
    let behindSet = null;
    if (pc.priority) {
      behindSet = behindPixelsByOam.get(pc.oamIndex);
      if (!behindSet) {
        behindSet = new Set();
        behindPixelsByOam.set(pc.oamIndex, behindSet);
      }
    }
    for (let py = pc.vy0; py < pc.vy1; py++) {
      const r = py - pc.y0;
      for (let px = pc.vx0; px < pc.vx1; px++) {
        const c = px - pc.x0;
        if (!pc.pattern[r * 8 + c]) continue;
        const key = py * SCREEN_W + px;
        let arr = pixelSprites.get(key);
        if (!arr) { arr = []; pixelSprites.set(key, arr); }
        arr.push({ oamIndex: pc.oamIndex, priority: pc.priority });
        if (behindSet) behindSet.add(key);
      }
    }
  }
  let priorityConflictPixels = 0;
  for (const arr of pixelSprites.values()) {
    arr.sort((a, b) => a.oamIndex - b.oamIndex);
    const first = arr[0];
    if (!first.priority) continue;
    if (arr.some((e) => !e.priority && e.oamIndex > first.oamIndex)) priorityConflictPixels++;
  }

  let frontMaskedPixels = 0;
  const frontPiecesSorted = spritePieces
    .filter((p) => !p.priority)
    .sort((a, b) => (a.oamIndex - b.oamIndex) || (a.pieceIndex - b.pieceIndex));
  const behindOams = [...behindPixelsByOam.keys()].sort((a, b) => a - b);
  const activeBehind = new Set();
  let behindCursor = 0;
  for (const pc of frontPiecesSorted) {
    while (behindCursor < behindOams.length && behindOams[behindCursor] < pc.oamIndex) {
      for (const key of behindPixelsByOam.get(behindOams[behindCursor])) activeBehind.add(key);
      behindCursor++;
    }
    if (activeBehind.size === 0) continue;
    let mask = null;
    for (let py = pc.vy0; py < pc.vy1; py++) {
      const r = py - pc.y0;
      for (let px = pc.vx0; px < pc.vx1; px++) {
        const c = px - pc.x0;
        if (!pc.pattern[r * 8 + c]) continue;
        if (activeBehind.has(py * SCREEN_W + px)) {
          if (!mask) mask = new Uint8Array(64);
          mask[r * 8 + c] = 1;
          frontMaskedPixels++;
        }
      }
    }
    pc.mask = mask;
  }

  // --- Sprite quads + sprite cell atlas ---
  const spriteCellMap = new Map();
  const spritePatterns = [];
  function registerSpriteCell(pc) {
    let id = spriteCellMap.get(pc.patKey);
    if (id === undefined) {
      id = spritePatterns.length;
      if (id >= 1024) {
        throw new Error(`static screen ${screen.id}: sprite cell atlas requires ${id + 1} cells (>1024)`);
      }
      spriteCellMap.set(pc.patKey, id);
      spritePatterns.push(pc.pattern);
    }
    return id;
  }
  function quadRecord(pc, cellLocal, x0, y0, x1, y1) {
    const col = cellLocal % 32;
    const row = Math.floor(cellLocal / 32);
    const cellU = col * 128;
    const cellV = row * 128;
    return {
      oamIndex: pc.oamIndex,
      pieceIndex: pc.pieceIndex,
      priority: pc.priority,
      x0, y0, x1, y1,
      u0: cellU + (x0 - pc.x0) * 16,
      u1: cellU + (x1 - pc.x0) * 16,
      v0: cellV + (y0 - pc.y0) * 16,
      v1: cellV + (y1 - pc.y0) * 16,
    };
  }
  function visibleAnyOpaque(pc) {
    for (let py = pc.vy0; py < pc.vy1; py++) {
      const r = py - pc.y0;
      for (let px = pc.vx0; px < pc.vx1; px++) {
        if (pc.pattern[r * 8 + (px - pc.x0)]) return true;
      }
    }
    return false;
  }
  function splitRectsForMaskedPiece(pc) {
    const active = new Map();
    const rects = [];
    for (let py = pc.vy0; py < pc.vy1; py++) {
      const r = py - pc.y0;
      const runs = [];
      let start = -1;
      for (let px = pc.vx0; px <= pc.vx1; px++) {
        let inside = false;
        if (px < pc.vx1) {
          const c = px - pc.x0;
          inside = pc.pattern[r * 8 + c] !== 0 && !(pc.mask && pc.mask[r * 8 + c]);
        }
        if (inside && start < 0) start = px;
        else if (!inside && start >= 0) {
          runs.push([start, px]);
          start = -1;
        }
      }
      const rowKeys = new Set();
      for (const [a, b] of runs) {
        const key = `${a}:${b}`;
        rowKeys.add(key);
        if (!active.has(key)) active.set(key, { x0: a, x1: b, y0: py });
      }
      for (const [key, rect] of [...active.entries()]) {
        if (!rowKeys.has(key)) {
          rects.push({ x0: rect.x0, x1: rect.x1, y0: rect.y0, y1: py });
          active.delete(key);
        }
      }
    }
    for (const rect of active.values()) rects.push({ x0: rect.x0, x1: rect.x1, y0: rect.y0, y1: pc.vy1 });
    rects.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0) || (a.y1 - b.y1) || (a.x1 - b.x1));
    return rects;
  }

  const behindRecords = [];
  const behindPiecesOrdered = spritePieces
    .filter((p) => p.priority)
    .sort((a, b) => (b.oamIndex - a.oamIndex) || (a.pieceIndex - b.pieceIndex));
  for (const pc of behindPiecesOrdered) {
    if (!visibleAnyOpaque(pc)) continue;
    const cellLocal = registerSpriteCell(pc);
    behindRecords.push(quadRecord(pc, cellLocal, pc.vx0, pc.vy0, pc.vx1, pc.vy1));
  }

  const frontRecords = [];
  const frontPiecesOrdered = spritePieces
    .filter((p) => !p.priority)
    .sort((a, b) => (b.oamIndex - a.oamIndex) || (a.pieceIndex - b.pieceIndex));
  for (const pc of frontPiecesOrdered) {
    if (pc.mask) {
      const rects = splitRectsForMaskedPiece(pc);
      if (!rects.length) continue;
      const cellLocal = registerSpriteCell(pc);
      for (const r of rects) {
        frontRecords.push(quadRecord(pc, cellLocal, r.x0, r.y0, r.x1, r.y1));
      }
    } else {
      if (!visibleAnyOpaque(pc)) continue;
      const cellLocal = registerSpriteCell(pc);
      frontRecords.push(quadRecord(pc, cellLocal, pc.vx0, pc.vy0, pc.vx1, pc.vy1));
    }
  }
  // Guarantee deterministic OAM-descending painter order across split records.
  const spriteOrder = (a, b) =>
    (b.oamIndex - a.oamIndex)
    || (a.pieceIndex - b.pieceIndex)
    || (a.y0 - b.y0)
    || (a.x0 - b.x0)
    || (a.y1 - b.y1)
    || (a.x1 - b.x1);
  behindRecords.sort(spriteOrder);
  frontRecords.sort(spriteOrder);

  const sprAtlasIndices = new Uint8Array(SPR_ATLAS_W * SPR_ATLAS_H); // default key index 0
  for (let i = 0; i < spritePatterns.length; i++) {
    const col = i % 32;
    const row = Math.floor(i / 32);
    const pattern = spritePatterns[i];
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        sprAtlasIndices[(row * 8 + y) * SPR_ATLAS_W + col * 8 + x] = pattern[y * 8 + x];
      }
    }
  }
  const sprBlock = makeTextureBlock(SPR_ATLAS_W, SPR_ATLAS_H, 4, sprPalette, SPR_KEY_INDEX, (x, y) => sprAtlasIndices[y * SPR_ATLAS_W + x]);
  assert(sprBlock.length === SPR_ATLAS_BYTES, `unexpected sprite atlas block size ${sprBlock.length}`);

  const flipHCount = rawGrids.filter((g) => g.flipH).length;
  const flipVCount = rawGrids.filter((g) => g.flipV).length;
  const heights = [...new Set(rawGrids.map((g) => g.height))].sort((a, b) => a - b);

  return {
    startPal,
    grey,
    bgPalette,
    sprPalette,
    bgBlock,
    bgPatterns,
    bgCells,
    bgQuadBytes,
    sprBlock,
    spritePatterns,
    spritePieces,
    behindRecords,
    frontRecords,
    priorityConflictPixels,
    frontMaskedPixels,
    rawGrids,
    flipHCount,
    flipVCount,
    heights,
  };
}

function buildStaticScreenFromCapture({ rom, screen, capture }) {
  assert(rom && rom.prg && rom.chr, 'buildStaticScreenAsset requires a loaded ROM object');
  assert(screen && typeof screen === 'object', 'buildStaticScreenAsset requires a screen definition');
  for (const field of ['id', 'label', 'scenario', 'frame']) {
    assert(screen[field] !== undefined && screen[field] !== null, `screen definition missing field "${field}"`);
  }
  assert(Number.isInteger(screen.frame) && screen.frame >= 2, `screen frame must be an integer >= 2`);
  const { snapshot, writes, dmaEvents, reference } = capture;
  const decoded = decodePpuFrame(snapshot, rom, { writes, dmaEvents });
  const rawCompare = compareRgb(decoded.rgb, reference.rgb, SCREEN_W, SCREEN_H);
  const needPatch = rawCompare.mismatchedPixels > 0;
  let patchData = null;
  if (needPatch) {
    const bbox = rawCompare.mismatchBBox;
    const confined = !!bbox && bbox[2] < PATCH_BLOCK_W && bbox[3] < PATCH_BLOCK_H;
    if (!confined) {
      throw new Error(
        `static screen ${screen.id}: decoder mismatch (${rawCompare.mismatchedPixels} px, bbox ${JSON.stringify(bbox)}) `
        + `is not confined to the top-left ${PATCH_BLOCK_W}x${PATCH_BLOCK_H} overshoot region`
      );
    }
    const patchPixels = Buffer.alloc(PATCH_BLOCK_W * PATCH_BLOCK_H * 3);
    for (let y = 0; y < PATCH_BLOCK_H; y++) {
      for (let x = 0; x < PATCH_BLOCK_W; x++) {
        const s = (y * SCREEN_W + x) * 3;
        const d = (y * PATCH_BLOCK_W + x) * 3;
        patchPixels[d] = reference.rgb[s];
        patchPixels[d + 1] = reference.rgb[s + 1];
        patchPixels[d + 2] = reference.rgb[s + 2];
      }
    }
    const pb = buildPatchBlock(patchPixels, PATCH_BLOCK_W, PATCH_BLOCK_H);
    assert(pb.block.length === PATCH_BLOCK_BYTES, `unexpected patch block size ${pb.block.length}`);
    patchData = pb;
  }

  const layers = extractScreenLayers({ decoded, snapshot, reference, screen });
  const {
    startPal, bgPalette, sprPalette, bgBlock, bgPatterns, bgCells, bgQuadBytes,
    sprBlock, spritePatterns, spritePieces, behindRecords, frontRecords,
    priorityConflictPixels, frontMaskedPixels, flipHCount, flipVCount, heights,
  } = layers;

  // --- Base block: opaque 16x8, left 8x8 black, right 8x8 backdrop ---
  const basePalette = new Array(16).fill(null).map(() => [0, 0, 0]);
  basePalette[0] = [0, 0, 0];
  basePalette[1] = effectiveNesRgb(startPal[0], layers.grey);
  const baseBlock = makeTextureBlock(BASE_BLOCK_W, BASE_BLOCK_H, BASE_BLOCK_BPP, basePalette, null, (x) => (x < 8 ? 0 : 1));
  assert(baseBlock.length === BASE_BLOCK_BYTES, `unexpected base block size ${baseBlock.length}`);

  // --- Vertex segment assembly ---
  const behindVertBytes = Buffer.concat(behindRecords.map((q) => encodeQuadVertexBytes(q)));
  const frontVertBytes = Buffer.concat(frontRecords.map((q) => encodeQuadVertexBytes(q)));
  const baseVertBytes = makeBaseVertexBytes();
  const patchVertBytes = needPatch ? makePatchQuadVertexBytes() : Buffer.alloc(0);

  const segmentDefs = [
    {
      key: 'baseVertices', layer: 'base', block: 'base',
      localBank: LOCAL_BANK_BG, texOffset: BASE_BLOCK_OFFSET,
      bytes: baseVertBytes, quads: 2,
    },
    {
      key: 'behindSpriteVertices', layer: 'behind-sprites', block: 'spriteAtlas',
      localBank: LOCAL_BANK_SPRITE, texOffset: 0,
      bytes: behindVertBytes, quads: behindRecords.length,
    },
    {
      key: 'bgCellVertices', layer: 'bg', block: 'bgAtlas',
      localBank: LOCAL_BANK_BG, texOffset: BG_ATLAS_OFFSET,
      bytes: bgQuadBytes, quads: bgCells.length,
    },
    {
      key: 'frontSpriteVertices', layer: 'front-sprites', block: 'spriteAtlas',
      localBank: LOCAL_BANK_SPRITE, texOffset: 0,
      bytes: frontVertBytes, quads: frontRecords.length,
    },
    {
      key: 'patchVertices', layer: 'overshoot-patch', block: 'patch',
      localBank: LOCAL_BANK_BG, texOffset: PATCH_BLOCK_OFFSET,
      bytes: patchVertBytes, quads: needPatch ? 1 : 0,
    },
  ];

  let vertexPos = 0;
  const vertexContents = [];
  for (const seg of segmentDefs) {
    if (seg.bytes.length === 0) {
      seg.bankOffset = 0;
      seg.ramAddr = 0;
      continue;
    }
    seg.bankOffset = alignUp(vertexPos, 16);
    vertexPos = seg.bankOffset + seg.bytes.length;
    vertexContents.push(seg.key);
  }
  const vertexBank = Buffer.alloc(vertexPos);
  for (const seg of segmentDefs) {
    if (seg.bytes.length) seg.bytes.copy(vertexBank, seg.bankOffset);
  }

  let ramPos = RAM_VERTEX_BASE;
  for (const seg of segmentDefs) {
    if (seg.bytes.length === 0) continue;
    seg.ramAddr = alignUp(ramPos, 16);
    ramPos = seg.ramAddr + seg.bytes.length;
    if (ramPos > 65536) {
      throw new Error(`static screen ${screen.id}: RAM layout overflow (${ramPos} > 65536)`);
    }
  }
  const ramEnd = ramPos;
  const ramHeightRows = Math.max(RAM_MIN_HEIGHT_ROWS, Math.ceil(ramEnd / RAM_ROW_BYTES));
  if (ramHeightRows > RAM_MAX_HEIGHT_ROWS) {
    throw new Error(`static screen ${screen.id}: RAM height ${ramHeightRows} rows exceeds RAMH16 limit ${RAM_MAX_HEIGHT_ROWS}`);
  }

  // --- Draw plan (TEXPOLY calls chunked to <=127 quads each) ---
  const calls = [];
  for (const seg of segmentDefs) {
    const totalQuads = seg.quads || 0;
    if (totalQuads <= 0) continue;
    for (let start = 0; start < totalQuads; start += MAX_QUADS_PER_CALL) {
      const q = Math.min(MAX_QUADS_PER_CALL, totalQuads - start);
      calls.push({
        order: calls.length,
        localBank: seg.localBank,
        texOffset: seg.texOffset,
        vertexLocalBank: LOCAL_BANK_VERTEX,
        localVertexBank: LOCAL_BANK_VERTEX,
        vertexOffset: seg.bankOffset + start * QUAD_VERTEX_BYTES,
        vertexBytes: q * QUAD_VERTEX_BYTES,
        triCount: q * 2,
        quadCount: q,
        layer: seg.layer,
        ramAddr: seg.ramAddr + start * QUAD_VERTEX_BYTES,
        block: seg.block,
      });
    }
  }
  const totalCalls = calls.length;
  const totalTriangles = calls.reduce((a, c) => a + c.triCount, 0);
  const totalQuads = calls.reduce((a, c) => a + c.quadCount, 0);
  assert(calls.every((c) => c.triCount > 0 && c.triCount <= 254 && c.quadCount <= MAX_QUADS_PER_CALL && c.vertexBytes === c.quadCount * QUAD_VERTEX_BYTES),
    `static screen ${screen.id}: invalid TEXPOLY chunk in draw plan`);

  // --- Local banks ---
  const bgBankSize = needPatch
    ? PATCH_BLOCK_OFFSET + patchData.block.length
    : BASE_BLOCK_OFFSET + baseBlock.length;
  const bgBank = Buffer.alloc(bgBankSize);
  bgBlock.copy(bgBank, BG_ATLAS_OFFSET);
  baseBlock.copy(bgBank, BASE_BLOCK_OFFSET);
  if (needPatch) patchData.block.copy(bgBank, PATCH_BLOCK_OFFSET);
  const spriteBank = Buffer.from(sprBlock);
  const banks = {
    [LOCAL_BANK_BG]: bgBank,
    [LOCAL_BANK_SPRITE]: spriteBank,
    [LOCAL_BANK_VERTEX]: vertexBank,
  };
  for (const key of Object.keys(banks)) {
    const buf = banks[key];
    assert(buf.length > 0 && buf.length <= 65536, `static screen ${screen.id}: local bank ${key} length ${buf.length} out of range`);
  }

  const makeBankRole = (localBank, role, contents, buf) => {
    const declared = trimmedLength(buf);
    return {
      localBank,
      role,
      footprintBytes: buf.length,
      declaredBytes: declared,
      sha256: sha256(buf.subarray(0, declared > 0 ? declared : buf.length)),
      contents,
    };
  };
  const bankRoles = [
    makeBankRole(LOCAL_BANK_BG, 'bg-atlas-base', needPatch ? ['bgAtlas', 'base', 'patch'] : ['bgAtlas', 'base'], bgBank),
    makeBankRole(LOCAL_BANK_SPRITE, 'sprite-atlas', ['spriteAtlas'], spriteBank),
    makeBankRole(LOCAL_BANK_VERTEX, 'vertex-data', vertexContents, vertexBank),
  ];

  // --- Manifest blocks ---
  const blocks = {
    bgAtlas: {
      localBank: LOCAL_BANK_BG,
      offset: BG_ATLAS_OFFSET,
      width: BG_ATLAS_W,
      height: BG_ATLAS_H,
      bpp: 4,
      keyIndex: BG_KEY_INDEX,
      keyRgb: BG_KEY_RGB.slice(),
      byteSize: bgBlock.length,
      sha256: sha256(bgBlock),
      cellSize: BG_CELL,
      cellCols: 32,
      cellRows: 32,
      usedCells: bgPatterns.length,
      reservedTransparentCell: 0,
      capacityCells: 1024,
      palette: bgPalette.map((c) => c.slice()),
    },
    spriteAtlas: {
      localBank: LOCAL_BANK_SPRITE,
      offset: 0,
      width: SPR_ATLAS_W,
      height: SPR_ATLAS_H,
      bpp: 4,
      keyIndex: SPR_KEY_INDEX,
      keyRgb: SPR_KEY_RGB.slice(),
      byteSize: sprBlock.length,
      sha256: sha256(sprBlock),
      cellSize: SPR_CELL,
      cellCols: 32,
      cellRows: 32,
      usedCells: spritePatterns.length,
      capacityCells: 1024,
      palette: sprPalette.map((c) => c.slice()),
    },
    base: {
      localBank: LOCAL_BANK_BG,
      offset: BASE_BLOCK_OFFSET,
      width: BASE_BLOCK_W,
      height: BASE_BLOCK_H,
      bpp: BASE_BLOCK_BPP,
      keyIndex: null,
      byteSize: baseBlock.length,
      sha256: sha256(baseBlock),
      palette: basePalette.map((c) => c.slice()),
      backdropNes: startPal[0] & 0x3f,
      backdropRgb: basePalette[1].slice(),
      leftCell: 'black',
      rightCell: 'backdrop',
    },
    patch: needPatch
      ? {
          localBank: LOCAL_BANK_BG,
          offset: PATCH_BLOCK_OFFSET,
          width: PATCH_BLOCK_W,
          height: PATCH_BLOCK_H,
          bpp: PATCH_BLOCK_BPP,
          keyIndex: null,
          byteSize: patchData.block.length,
          sha256: sha256(patchData.block),
          palette: patchData.palette.map((c) => c.slice()),
          uniqueColors: patchData.uniqueColors,
          source: 'reference-frame-top-left-overshoot-pixels',
        }
      : null,
  };

  const drawPlan = {
    calls,
    totalCalls,
    totalTriangles,
    totalQuads,
    ramStart: RAM_VERTEX_BASE,
    ramEnd,
    ramHeightRows,
    quadChunkLimit: MAX_QUADS_PER_CALL,
    drawOrder: ['base', 'behind-sprites', 'bg', 'front-sprites', 'overshoot-patch'],
    baseQuads: 2,
    behindQuads: behindRecords.length,
    bgQuads: bgCells.length,
    frontQuads: frontRecords.length,
    patchQuads: needPatch ? 1 : 0,
    bgCells: bgCells.length,
    uniqueBgCells: bgPatterns.length,
    uniqueSpriteCells: spritePatterns.length,
    spritePieces: spritePieces.length,
    behindSpritePieces: spritePieces.filter((p) => p.priority).length,
    frontSpritePieces: spritePieces.filter((p) => !p.priority).length,
    priorityConflictPixels,
    frontMaskedPixels,
  };

  // --- Decoder/offline diagnostics ---
  const registerWriteCountsRaw = {};
  for (const w of writes) {
    const k = String(w.reg);
    registerWriteCountsRaw[k] = (registerWriteCountsRaw[k] || 0) + 1;
  }
  const registerWriteCounts = {};
  for (const k of Object.keys(registerWriteCountsRaw).sort((a, b) => Number(a) - Number(b))) {
    registerWriteCounts[k] = registerWriteCountsRaw[k];
  }
  const decoder = {
    completedFrame: screen.frame,
    ppuFrame: snapshot.ppuFrame,
    visibleWrites: writes.length,
    visibleDmaEvents: dmaEvents.length,
    registerWriteCounts,
    rawMismatchPixels: rawCompare.mismatchedPixels,
    rawMaxChannelDelta: rawCompare.maxChannelDelta,
    rawMismatchBBox: rawCompare.mismatchBBox,
    mismatchConfinedToTopLeftPatch: rawCompare.mismatchedPixels === 0
      ? true
      : (rawCompare.mismatchBBox[2] < PATCH_BLOCK_W && rawCompare.mismatchBBox[3] < PATCH_BLOCK_H),
    overshootPatchUsed: needPatch,
    overshootPatchPixels: needPatch ? rawCompare.mismatchedPixels : 0,
    priorityConflictPixels,
    frontMaskedPixels,
    latchEventCount: decoded.stats.latchEventCount,
    bgTilesFetched: decoded.stats.bgTilesFetched,
    spriteFetches: decoded.stats.spriteFetches,
    sprite0Hit: decoded.stats.sprite0Hit,
    spriteOverflow: decoded.stats.spriteOverflow,
    bgPixels: decoded.stats.bgPixels,
    spritePixels: decoded.stats.spritePixels,
    backdropPixels: decoded.stats.backdropPixels,
    behindBgPixels: decoded.stats.behindBgPixels,
    behindBgOverOpaquePixels: decoded.stats.behindBgOverOpaquePixels,
    behindBgOverBackdropPixels: decoded.stats.behindBgOverBackdropPixels,
    spriteFlips: { horizontal: flipHCount, vertical: flipVCount },
    spriteHeights: heights,
    referenceLock: capture.referenceLock || null,
  };

  const notes = [];
  notes.push('Path A: generated Bscript uses only existing Bssembler opcodes (OCLK, FPS16, RAMH16, ROMB, IPT16, TEXPOLY, SYN, JMP); no engine or compiler changes.');
  notes.push('BG atlas cells use palette slots 0 (transparent key) and 1..12 = four BG subpalettes x 3 colours; slots 13..15 are black. Sprite atlas cells use slot 0 transparent key and 1..12 = four sprite subpalettes x 3 colours.');
  notes.push('Draw order: opaque black/backdrop base -> behind-BG sprites (descending OAM index) -> BG screen-space 8x8 cells (row-major) -> front-priority sprites (descending OAM index) -> overshoot patch if present.');
  notes.push('Canvas rows 240..255 are painted black by the opaque base block and verified black in offline and live checks.');
  notes.push(`Raw PPU decoder vs reference: ${rawCompare.mismatchedPixels} mismatched pixel(s), max channel delta ${rawCompare.maxChannelDelta}.`);
  if (needPatch) {
    notes.push(`Decoder mismatch is confined to the top-left ${PATCH_BLOCK_W}x${PATCH_BLOCK_H} overshoot region; an opaque 32x8 4bpp reference-pixel patch block is baked and drawn last.`);
  } else {
    notes.push('No overshoot patch block is required because the decoder matches the reference frame exactly.');
  }
  if (priorityConflictPixels === 0 && frontMaskedPixels === 0) {
    notes.push('Layered painter order verified: 0 priority-conflict pixels (no lower-OAM behind-BG sprite is overpainted by a higher-OAM front sprite at any screen pixel).');
  } else {
    notes.push(`Priority handling: ${priorityConflictPixels} lower-OAM behind-BG vs higher-OAM front conflict pixel(s); front sprite quads were clipped/split (${frontMaskedPixels} masked pixel(s)) so layered painter order is exact.`);
  }
  if (writes.length > 0) {
    notes.push(`Frame has ${writes.length} visible mid-frame PPU register write(s); the decoded screen-space layer already resolves them into baked BG cells/sprites.`);
  }
  if (framesHave16Heights(heights)) {
    notes.push('Frame contains 8x16 OAM sprites; they are split into screen-oriented 8x8 pieces.');
  }
  if (flipHCount || flipVCount) {
    notes.push(`Frame contains OAM flips (${flipHCount} horizontal, ${flipVCount} vertical) resolved into screen-oriented cells at bake time.`);
  }

  const scene = {
    schema: SCHEMA_MANIFEST,
    version: VERSION,
    id: screen.id,
    label: screen.label,
    scenario: screen.scenario,
    frame: screen.frame,
    reference: {
      width: SCREEN_W,
      height: SCREEN_H,
      sha256: reference.sha256,
      nonBlankPixels: reference.nonBlankPixels,
    },
    bankCount: LOCAL_BANK_COUNT,
    bankRoles,
    blocks,
    drawPlan,
    offline: null,
    notes,
  };

  // --- Offline asset reconstruction (software twin of the draw plan) ---
  const reconRgb = reconstructStaticScreen(banks, scene);
  const reconTop = topFrameFromCanvasRgb(reconRgb, CANVAS_SIZE, CANVAS_SIZE);
  const assetCmpBase = compareRgb(reconTop, reference.rgb, SCREEN_W, SCREEN_H);
  let bottomRowsNonBlack = 0;
  let bottomFirstBad = null;
  for (let y = SCREEN_H; y < CANVAS_SIZE; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      const o = (y * CANVAS_SIZE + x) * 3;
      if (reconRgb[o] || reconRgb[o + 1] || reconRgb[o + 2]) {
        bottomRowsNonBlack++;
        if (!bottomFirstBad) bottomFirstBad = { x, y, rgb: [reconRgb[o], reconRgb[o + 1], reconRgb[o + 2]] };
      }
    }
  }
  const assetReconstruction = {
    ...assetCmpBase,
    canvasSha256: sha256(reconRgb),
    bottomRowsNonBlack,
    bottomRowsFirstBadPixel: bottomFirstBad,
    bottomRowsExactBlack: bottomRowsNonBlack === 0,
    exact: assetCmpBase.mismatchedPixels === 0 && bottomRowsNonBlack === 0,
  };
  if (assetReconstruction.mismatchedPixels !== 0 || bottomRowsNonBlack !== 0) {
    throw new Error(
      `static screen ${screen.id}: offline asset reconstruction failed `
      + `(mismatched=${assetReconstruction.mismatchedPixels}, maxDelta=${assetReconstruction.maxChannelDelta}, `
      + `bbox=${JSON.stringify(assetReconstruction.mismatchBBox)}, bottomRowsNonBlack=${bottomRowsNonBlack})`
    );
  }
  scene.offline = {
    softwareReconstruction: rawCompare,
    assetReconstruction,
    decoder,
  };

  return {
    id: screen.id,
    label: screen.label,
    scenario: screen.scenario,
    frame: screen.frame,
    reference: {
      width: SCREEN_W,
      height: SCREEN_H,
      sha256: reference.sha256,
      nonBlankPixels: reference.nonBlankPixels,
      rgb: Buffer.from(reference.rgb),
    },
    banks,
    bankRoles,
    scene,
  };
}

function framesHave16Heights(heights) {
  return Array.isArray(heights) && heights.includes(16);
}

/** Build one static-screen asset (sceneData) from a loaded ROM and screen def. */
export function buildStaticScreenAsset({ rom, screen } = {}) {
  const loadedRom = rom || loadRom();
  if (!screen) throw new Error('buildStaticScreenAsset requires a screen definition');
  const screenDef = typeof screen === 'string' ? getStaticScreen(screen) : screen;
  const captures = captureScenarioFrames(loadedRom, screenDef.scenario, [screenDef.frame]);
  const capture = captures.get(screenDef.frame);
  if (!capture) throw new Error(`failed to capture ${screenDef.scenario} frame ${screenDef.frame}`);
  return buildStaticScreenFromCapture({ rom: loadedRom, screen: screenDef, capture });
}

/** Build static-screen assets in STATIC_SCREENS order; ids optional filter. */
export function buildStaticScreenAssets({ rom, ids } = {}) {
  const loadedRom = rom || loadRom();
  let screens = STATIC_SCREENS.slice();
  if (ids !== undefined && ids !== null) {
    let wanted;
    if (typeof ids === 'string') wanted = ids.split(/[,\s]+/).filter(Boolean);
    else if (Array.isArray(ids) || ids instanceof Set) wanted = [...ids];
    else throw new Error('ids must be an array, Set, or comma/space-separated string');
    const wantedSet = new Set(wanted.map(String));
    for (const id of wantedSet) {
      if (!SCREEN_BY_ID.has(id)) throw new Error(`Unknown static screen id: ${id}`);
    }
    screens = STATIC_SCREENS.filter((s) => wantedSet.has(s.id));
  }
  // Replay each scenario once even when several screens share it.
  const byScenario = new Map();
  for (const screen of screens) {
    let list = byScenario.get(screen.scenario);
    if (!list) { list = []; byScenario.set(screen.scenario, list); }
    list.push(screen.frame);
  }
  const captures = new Map();
  for (const [scenarioName, frames] of byScenario) {
    const map = captureScenarioFrames(loadedRom, scenarioName, frames);
    for (const [frame, cap] of map) captures.set(`${scenarioName}:${frame}`, cap);
  }
  return screens.map((screen) => {
    const capture = captures.get(`${screen.scenario}:${screen.frame}`);
    if (!capture) throw new Error(`missing capture for ${screen.scenario} frame ${screen.frame}`);
    return buildStaticScreenFromCapture({ rom: loadedRom, screen, capture });
  });
}

// ---------------------------------------------------------------------------
// Software reconstruction (exact twin of the TEXPOLY draw plan)
// ---------------------------------------------------------------------------
function readLocalBank(banks, localBank) {
  if (!banks) throw new Error('reconstructStaticScreen requires banks');
  let raw;
  if (banks instanceof Map) raw = banks.get(localBank);
  else if (Array.isArray(banks)) raw = banks[localBank];
  else raw = banks[localBank] !== undefined ? banks[localBank] : banks[String(localBank)];
  if (!raw) throw new Error(`reconstructStaticScreen: missing local bank ${localBank}`);
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
}

/** Pad a local bank to the 64 KiB bank size so trimmed BSROM banks read as zeros. */
function paddedLocalBank(raw) {
  if (raw.length === 65536) return raw;
  const out = Buffer.alloc(65536);
  raw.copy(out, 0, 0, Math.min(raw.length, 65536));
  return out;
}

function rgbToU32(rgb) {
  return ((255 << 24) | ((rgb[2] & 255) << 16) | ((rgb[1] & 255) << 8) | (rgb[0] & 255)) >>> 0;
}

function paletteToU32(palette) {
  const out = new Uint32Array(palette.length);
  for (let i = 0; i < palette.length; i++) out[i] = rgbToU32(palette[i]);
  return out;
}

function drawBlockQuad(image, block, vertexBytes, byteOffset) {
  const b = byteOffset | 0;
  if (b < 0 || b + 48 > vertexBytes.length) {
    throw new Error(`reconstructStaticScreen: vertex record out of range (${b})`);
  }
  const x0 = vertexBytes.readInt16LE(b) / 128;
  const y0 = vertexBytes.readInt16LE(b + 2) / 128;
  const u0 = vertexBytes.readInt16LE(b + 4) / 16;
  const v0 = vertexBytes.readInt16LE(b + 6) / 16;
  const x1 = vertexBytes.readInt16LE(b + 8) / 128;
  const u1 = vertexBytes.readInt16LE(b + 12) / 16;
  const y1 = vertexBytes.readInt16LE(b + 18) / 128;
  const v1 = vertexBytes.readInt16LE(b + 22) / 16;
  const xs = Math.max(0, Math.ceil(x0 - 0.5));
  const xe = Math.min(CANVAS_SIZE - 1, Math.floor(x1 - 0.5));
  const ys = Math.max(0, Math.ceil(y0 - 0.5));
  const ye = Math.min(CANVAS_SIZE - 1, Math.floor(y1 - 0.5));
  if (xe < xs || ye < ys) return;
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  const wMask = block.width - 1;
  const hMask = block.height - 1;
  const indices = block.indices;
  const key = block.hasKey ? block.keyIndex : -1;
  const pal = block.palU32;
  for (let py = ys; py <= ye; py++) {
    const fy = (py + 0.5 - y0) / h;
    const v = v0 + fy * (v1 - v0);
    const ty = Math.floor(v) & hMask;
    const row = ty * block.width;
    const imgRow = py * CANVAS_SIZE;
    for (let px = xs; px <= xe; px++) {
      const fx = (px + 0.5 - x0) / w;
      const u = u0 + fx * (u1 - u0);
      const tx = Math.floor(u) & wMask;
      const idx = indices[row + tx];
      if (idx === key) continue;
      image[imgRow + px] = pal[idx];
    }
  }
}

/**
 * Reconstruct the 256x256 RGB canvas (top 256x240 = NES frame, bottom 16 rows
 * black) from local banks + a scene manifest record by replaying the draw
 * plan's TEXPOLY calls in order. This is the exact software twin of the
 * generated Bscript program. Accepts local banks as object, array or Map.
 */
export function reconstructStaticScreen(banks, scene) {
  if (!scene || !scene.blocks || !scene.drawPlan || !Array.isArray(scene.drawPlan.calls)) {
    throw new Error('reconstructStaticScreen requires a scene manifest record');
  }
  const blockCache = new Map();
  const bankCache = new Map();
  function getBank(localBank) {
    let bank = bankCache.get(localBank);
    if (!bank) {
      bank = paddedLocalBank(readLocalBank(banks, localBank));
      bankCache.set(localBank, bank);
    }
    return bank;
  }
  function getBlock(localBank, offset) {
    const key = `${localBank}:${offset}`;
    let entry = blockCache.get(key);
    if (entry) return entry;
    const bank = getBank(localBank);
    const parsed = parseTextureBlock(bank, offset);
    parsed.palU32 = paletteToU32(parsed.palette);
    blockCache.set(key, parsed);
    return parsed;
  }
  const image = new Uint32Array(CANVAS_SIZE * CANVAS_SIZE);
  image.fill(0xff000000);
  const calls = scene.drawPlan.calls.slice().sort((a, b) => a.order - b.order);
  for (const call of calls) {
    const block = getBlock(call.localBank, call.texOffset);
    const vertexBank = getBank(call.vertexLocalBank);
    const expectedBytes = call.quadCount * QUAD_VERTEX_BYTES;
    if (call.vertexBytes !== undefined && call.vertexBytes !== expectedBytes) {
      throw new Error(`reconstructStaticScreen: call ${call.order} vertexBytes ${call.vertexBytes} != quadCount*48 (${expectedBytes})`);
    }
    if (call.vertexOffset < 0 || call.vertexOffset + expectedBytes > vertexBank.length) {
      throw new Error(`reconstructStaticScreen: call ${call.order} vertex range out of bank bounds`);
    }
    for (let q = 0; q < call.quadCount; q++) {
      drawBlockQuad(image, block, vertexBank, call.vertexOffset + q * QUAD_VERTEX_BYTES);
    }
  }
  const out = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 3);
  for (let p = 0; p < image.length; p++) {
    const v = image[p];
    out[p * 3] = v & 255;
    out[p * 3 + 1] = (v >> 8) & 255;
    out[p * 3 + 2] = (v >> 16) & 255;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Generated Bscript (existing Path A opcodes only)
// ---------------------------------------------------------------------------
/**
 * Generate a self-contained Bscript program that copies the draw plan's
 * vertex tables into RAM via ROMB+IPT16 and redraws the static screen in a
 * 60 Hz FPS16(60)/SYN loop. Every bank reference is bankBase + localBank.
 */
export function buildStaticScreenScript(scene, { bankBase = 0 } = {}) {
  if (!scene || !scene.drawPlan || !Array.isArray(scene.drawPlan.calls)) {
    throw new Error('buildStaticScreenScript requires a scene manifest record');
  }
  if (!Number.isInteger(bankBase) || bankBase < 0 || bankBase > 255) {
    throw new Error(`bankBase must be an integer 0..255 (got ${bankBase})`);
  }
  const calls = scene.drawPlan.calls.slice().sort((a, b) => a.order - b.order);
  for (const call of calls) {
    for (const [name, local] of [['localBank', call.localBank], ['vertexLocalBank', call.vertexLocalBank]]) {
      if (!Number.isInteger(local) || local < 0 || local > 255 || bankBase + local > 255) {
        throw new Error(`static screen ${scene.id}: ${name} ${local} with bankBase ${bankBase} exceeds 255`);
      }
    }
    if (!Number.isInteger(call.triCount) || call.triCount <= 0 || call.triCount > 254) {
      throw new Error(`static screen ${scene.id}: invalid triCount ${call.triCount}`);
    }
    if (!Number.isInteger(call.quadCount) || call.quadCount <= 0 || call.quadCount * 48 !== call.vertexBytes) {
      throw new Error(`static screen ${scene.id}: invalid quad/vertex counts in draw plan`);
    }
  }
  const rows = scene.drawPlan.ramHeightRows;
  if (!Number.isInteger(rows) || rows < 1 || rows > RAM_MAX_HEIGHT_ROWS) {
    throw new Error(`static screen ${scene.id}: invalid ramHeightRows ${rows}`);
  }
  const lines = [];
  const out = (s = '') => lines.push(s);
  out(`; Punch-Out Stage 4 static screen "${scene.id}" - ${scene.label}`);
  out(`; Scenario ${scene.scenario}, completed reference frame ${scene.frame}`);
  out(`; Generated deterministically by ${GENERATOR}; Path A (no engine changes).`);
  out('; Existing opcodes only: OCLK, FPS16, RAMH16, ROMB, IPT16, TEXPOLY, SYN, JMP.');
  out(`; Local banks at bankBase ${bankBase}: 0=BG atlas+base${scene.blocks && scene.blocks.patch ? '+patch' : ''}, 1=sprite atlas, 2=vertex data.`);
  out('');
  out('oclk(1)');
  out('fps16(60)');
  out(`ramh16(${rows})`);
  for (let i = 0; i < calls.length; i++) {
    out(`var V${i}:u16 = ${calls[i].ramAddr}u16`);
  }
  out('');
  out('; Copy draw-plan vertex tables from BSROM banks into RAM once.');
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    out(`romb(${bankBase + call.vertexLocalBank})`);
    out(`ipt16(${call.vertexOffset}u16, V${i}, ${call.vertexBytes}u16)`);
  }
  out('');
  out('loc:frame');
  let lastBank = null;
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const bank = bankBase + call.localBank;
    if (bank !== lastBank) {
      out(`romb(${bank})`);
      lastBank = bank;
    }
    out(`texpoly(${call.triCount}, V${i}, ${call.texOffset}u16, 0)`);
  }
  out('syn()');
  out('jmp(to:frame)');
  out('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// PNG / file helpers
// ---------------------------------------------------------------------------
function rgbToRgba(rgb, width, height, padBottomBlack = 0) {
  const totalH = height + padBottomBlack;
  const rgba = Buffer.alloc(width * totalH * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 3;
      const d = (y * width + x) * 4;
      rgba[d] = rgb[s];
      rgba[d + 1] = rgb[s + 1];
      rgba[d + 2] = rgb[s + 2];
      rgba[d + 3] = 255;
    }
  }
  for (let y = height; y < totalH; y++) {
    for (let x = 0; x < width; x++) {
      const d = (y * width + x) * 4;
      rgba[d] = 0;
      rgba[d + 1] = 0;
      rgba[d + 2] = 0;
      rgba[d + 3] = 255;
    }
  }
  return rgba;
}

function makeDiffRgba(referenceRgb, liveRgb) {
  const rgba = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 4);
  for (let y = 0; y < CANVAS_SIZE; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      const d = (y * CANVAS_SIZE + x) * 4;
      if (y < SCREEN_H) {
        const s = (y * CANVAS_SIZE + x) * 3;
        const r = (y * SCREEN_W + x) * 3;
        const same = referenceRgb[r] === liveRgb[s]
          && referenceRgb[r + 1] === liveRgb[s + 1]
          && referenceRgb[r + 2] === liveRgb[s + 2];
        if (same) {
          rgba[d] = referenceRgb[r] >> 2;
          rgba[d + 1] = referenceRgb[r + 1] >> 2;
          rgba[d + 2] = referenceRgb[r + 2] >> 2;
        } else {
          rgba[d] = 255;
          rgba[d + 1] = 0;
          rgba[d + 2] = 0;
        }
      } else {
        const s = (y * CANVAS_SIZE + x) * 3;
        const same = liveRgb[s] === 0 && liveRgb[s + 1] === 0 && liveRgb[s + 2] === 0;
        if (same) {
          rgba[d] = 0;
          rgba[d + 1] = 0;
          rgba[d + 2] = 0;
        } else {
          rgba[d] = 255;
          rgba[d + 1] = 200;
          rgba[d + 2] = 0;
        }
      }
      rgba[d + 3] = 255;
    }
  }
  return rgba;
}

// ---------------------------------------------------------------------------
// Live verification (isolated headless Chrome via shared live harness)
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

function decodeLogicalBase64(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== CANVAS_SIZE * CANVAS_SIZE * 4) {
    throw new Error(`unexpected logical canvas buffer length ${buf.length}`);
  }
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

/**
 * Run the seven (or selected) static screens in one isolated headless Chrome
 * session using the combined BSROM already written to outDir. Per screen:
 * compile/run the generated script, capture the logical 256x256 canvas and
 * compare top 256x240 to the reference, verify black bottom rows, reset and
 * re-run for deterministic repeat, sample FPS, and collect console/dialogs.
 */
async function runLiveVerification({ outDir, url, scale, sampleMs, screens, bsromPath, scripts }) {
  const browser = findBrowserExecutable();
  if (!browser) throw new Error('No local Chrome/Chromium/Edge executable found for live harness');
  const live = {
    ran: false,
    ok: false,
    scale,
    url,
    browser,
    screens: {},
    consoleErrors: [],
    dialogs: [],
    cleanup: null,
    error: null,
  };
  const harness = await openLiveHarness({ url });
  const profileDir = harness.userDataDir;
  let closed = false;
  try {
    await harness.backupStorage();
    await harness.loadRom(bsromPath);
    await harness.ensurePopup();
    await setLiveScale(harness, scale);
    for (const screen of screens) {
      const data = screen.data;
      const script = scripts.get(data.id);
      const refRgb = data.reference.rgb;
      const screenOut = {
        id: data.id,
        label: data.label,
        ran: true,
        ok: false,
        bankBase: screen.bankBase,
        compiled: null,
        canvas: null,
        referenceSha256: data.scene.reference.sha256,
        referenceNonBlankPixels: data.scene.reference.nonBlankPixels,
        mismatchedPixels: null,
        maxChannelDelta: null,
        mismatchBBox: null,
        topFrameSha256: null,
        topFrameMatchesReference: false,
        liveCanvasSha256: null,
        liveLogicalSha256: null,
        bottomRowsNonBlack: null,
        bottomRowsExactBlack: false,
        bottomRowsFirstBadPixel: null,
        repeat: null,
        fps: null,
        consoleErrors: [],
        dialogs: [],
        activeElement: null,
        state: null,
        files: {},
      };
      const errStart = harness.consoleErrors.length;
      const dlgStart = harness.dialogs.length;
      const run = await harness.runSource(script, { readLog: false, waitFps: true, minFps: 24, settleMs: 0 });
      if (run.compileError) throw new Error(`static screen ${data.id}: Bscript compile error: ${run.compileError}`);
      const compiled = await harness.evaluate(() => {
        const bits = document.getElementById('binary-code').value.replace(/\n/g, '');
        return {
          binaryBits: bits.length,
          binaryBytes: bits.length / 8,
          asmChars: document.getElementById('bssembly-code').value.length,
          errors: document.getElementById('compiler-errors').innerText,
        };
      });
      if (compiled.errors) throw new Error(`static screen ${data.id}: compiler-errors not empty: ${compiled.errors}`);
      screenOut.compiled = compiled;

      await sleep(280);
      const stable1 = await waitStableCanvas(harness);
      const logical1 = decodeLogicalBase64(stable1.b64);
      const cmp1 = compareCanvasToReference(logical1, refRgb);
      const liveLogicalSha1 = sha256(logical1);
      screenOut.canvas = await harness.evaluate(() => {
        const cv = document.getElementById('screen');
        return {
          canvasW: cv.width,
          canvasH: cv.height,
          scaleText: document.getElementById('scale-value').textContent,
          active: document.activeElement ? document.activeElement.tagName + '#' + document.activeElement.id : '',
        };
      });
      screenOut.mismatchedPixels = cmp1.mismatchedPixels;
      screenOut.maxChannelDelta = cmp1.maxChannelDelta;
      screenOut.mismatchBBox = cmp1.mismatchBBox;
      screenOut.topFrameSha256 = cmp1.topFrameSha256;
      screenOut.topFrameMatchesReference = cmp1.topFrameSha256 === data.scene.reference.sha256;
      screenOut.liveCanvasSha256 = cmp1.liveCanvasSha256;
      screenOut.liveLogicalSha256 = liveLogicalSha1;
      screenOut.bottomRowsNonBlack = cmp1.bottomRowsNonBlack;
      screenOut.bottomRowsExactBlack = cmp1.bottomRowsExactBlack;
      screenOut.bottomRowsFirstBadPixel = cmp1.bottomRowsFirstBadPixel;
      screenOut.initialState = stable1.state;

      // Deterministic reset repeat (reset + execute same compiled program).
      await harness.execute();
      await sleep(280);
      const stable2 = await waitStableCanvas(harness);
      const logical2 = decodeLogicalBase64(stable2.b64);
      const cmp2 = compareCanvasToReference(logical2, refRgb);
      screenOut.repeat = {
        runs: 2,
        hash1: liveLogicalSha1,
        hash2: sha256(logical2),
        identical: logical1.equals(logical2),
        secondMismatchedPixels: cmp2.mismatchedPixels,
        secondMaxChannelDelta: cmp2.maxChannelDelta,
        secondBottomRowsNonBlack: cmp2.bottomRowsNonBlack,
        secondTopFrameSha256: cmp2.topFrameSha256,
      };

      // FPS sampling over ~1.0-1.5 s on the steady static loop.
      await sleep(350);
      const samples = [];
      const sampleStart = Date.now();
      while (Date.now() - sampleStart < sampleMs) {
        const st = await harness.readState();
        samples.push({
          tMs: Date.now() - sampleStart,
          fps: Number(st.fps),
          run: st.run,
          cmd: st.cmd,
        });
        await sleep(200);
      }
      const sampleWallMs = Date.now() - sampleStart;
      const fpsVals = samples.map((s) => s.fps).filter((n) => Number.isFinite(n) && n > 0);
      const fpsAvg = fpsVals.length ? fpsVals.reduce((a, b) => a + b, 0) / fpsVals.length : null;
      screenOut.fps = {
        avg: fpsAvg === null ? null : +fpsAvg.toFixed(2),
        min: fpsVals.length ? Math.min(...fpsVals) : null,
        max: fpsVals.length ? Math.max(...fpsVals) : null,
        last: samples.length ? samples[samples.length - 1].fps : null,
        sampleWallMs,
        samples,
      };

      screenOut.activeElement = await harness.blurActive();
      screenOut.state = await harness.readState();
      screenOut.consoleErrors = harness.consoleErrors.slice(errStart).map((m) => ({ kind: m.kind, type: m.type || null, text: m.text }));
      screenOut.dialogs = harness.dialogs.slice(dlgStart).map((d) => ({ type: d.type, message: d.message }));

      // Save live + diff PNGs deterministically under the screen directory.
      const screenDir = path.join(outDir, 'screens', data.id);
      fs.mkdirSync(screenDir, { recursive: true });
      const livePng = encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, logical1);
      fs.writeFileSync(path.join(screenDir, 'live.png'), livePng);
      const diffRgba = makeDiffRgba(refRgb, cmp1.liveRgb);
      const diffPng = encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, diffRgba);
      fs.writeFileSync(path.join(screenDir, 'diff.png'), diffPng);
      screenOut.files = {
        livePng: 'live.png',
        livePngBytes: livePng.length,
        livePngSha256: sha256(livePng),
        diffPng: 'diff.png',
        diffPngBytes: diffPng.length,
        diffPngSha256: sha256(diffPng),
      };

      screenOut.ok = screenOut.mismatchedPixels === 0
        && screenOut.topFrameMatchesReference
        && screenOut.bottomRowsNonBlack === 0
        && screenOut.repeat.identical
        && screenOut.repeat.secondMismatchedPixels === 0
        && screenOut.repeat.secondBottomRowsNonBlack === 0
        && screenOut.consoleErrors.length === 0
        && screenOut.dialogs.length === 0
        && screenOut.state.run === 'RUNNING'
        && screenOut.compiled.errors === ''
        && screenOut.fps.avg !== null
        && screenOut.fps.avg >= FPS_MIN_AVG_OK;
      live.screens[data.id] = screenOut;
    }
    live.consoleErrors = harness.consoleErrors.map((m) => ({ kind: m.kind, type: m.type || null, text: m.text }));
    live.dialogs = harness.dialogs.map((d) => ({ type: d.type, message: d.message }));
    live.ok = screens.length > 0
      && screens.every((s) => live.screens[s.data.id] && live.screens[s.data.id].ok)
      && live.consoleErrors.length === 0
      && live.dialogs.length === 0;
    live.ran = true;
    return live;
  } finally {
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) { /* ignore */ }
    try { await harness.restoreStorage(); } catch (_) { /* ignore */ }
    try { await harness.close(); closed = true; } catch (_) { /* ignore */ }
    live.cleanup = {
      profileDir,
      profileDirRemoved: !fs.existsSync(profileDir),
      browserClosed: closed,
    };
  }
}

// ---------------------------------------------------------------------------
// Offline checks + result building
// ---------------------------------------------------------------------------
export function buildOfflineChecksForScreen(screenData) {
  const checks = [];
  const push = (name, ok, detail = {}) => checks.push({ name, ok: !!ok, detail });
  const scene = screenData.scene;
  const off = scene.offline;
  const decoder = off.decoder;
  const bg = scene.blocks.bgAtlas;
  const spr = scene.blocks.spriteAtlas;
  const base = scene.blocks.base;
  push('reference sha256 matches locked golden/loss hash', !!decoder.referenceLock && decoder.referenceLock.matched === true, decoder.referenceLock || {});
  push('software PPU decode matches reference exactly (0 mismatched pixels)',
    off.softwareReconstruction.mismatchedPixels === 0,
    { mismatchedPixels: off.softwareReconstruction.mismatchedPixels, maxChannelDelta: off.softwareReconstruction.maxChannelDelta, mismatchBBox: off.softwareReconstruction.mismatchBBox });
  push('asset reconstruction matches reference exactly (0 mismatched pixels, bottom rows black)',
    off.assetReconstruction.mismatchedPixels === 0 && off.assetReconstruction.bottomRowsNonBlack === 0,
    { mismatchedPixels: off.assetReconstruction.mismatchedPixels, maxChannelDelta: off.assetReconstruction.maxChannelDelta, mismatchBBox: off.assetReconstruction.mismatchBBox, bottomRowsNonBlack: off.assetReconstruction.bottomRowsNonBlack, topFrameSha256: off.assetReconstruction.actualSha256 });
  push('mismatch confined to top-left 32x8 overshoot region (or zero)',
    decoder.mismatchConfinedToTopLeftPatch === true,
    { rawMismatchPixels: decoder.rawMismatchPixels, rawMismatchBBox: decoder.rawMismatchBBox, overshootPatchUsed: decoder.overshootPatchUsed });
  push('BG atlas block 256x256 4bpp keyed index 0 within cell capacity',
    bg.width === 256 && bg.height === 256 && bg.bpp === 4 && bg.keyIndex === 0 && bg.byteSize === BG_ATLAS_BYTES && bg.usedCells <= 1023 && bg.palette.length === 16,
    { width: bg.width, height: bg.height, bpp: bg.bpp, keyIndex: bg.keyIndex, byteSize: bg.byteSize, usedCells: bg.usedCells });
  push('sprite atlas block 256x256 4bpp keyed index 0 within cell capacity',
    spr.width === 256 && spr.height === 256 && spr.bpp === 4 && spr.keyIndex === 0 && spr.byteSize === SPR_ATLAS_BYTES && spr.usedCells <= 1024 && spr.palette.length === 16,
    { width: spr.width, height: spr.height, bpp: spr.bpp, keyIndex: spr.keyIndex, byteSize: spr.byteSize, usedCells: spr.usedCells });
  push('base block 16x8 4bpp opaque 120 B',
    base.width === 16 && base.height === 8 && base.bpp === 4 && base.keyIndex === null && base.byteSize === BASE_BLOCK_BYTES,
    { width: base.width, height: base.height, bpp: base.bpp, keyIndex: base.keyIndex, byteSize: base.byteSize });
  push('optional overshoot patch block 32x8 4bpp opaque 184 B',
    scene.blocks.patch === null
      || (scene.blocks.patch.width === 32 && scene.blocks.patch.height === 8 && scene.blocks.patch.bpp === 4
        && scene.blocks.patch.keyIndex === null && scene.blocks.patch.byteSize === PATCH_BLOCK_BYTES),
    scene.blocks.patch ? { width: scene.blocks.patch.width, height: scene.blocks.patch.height, bpp: scene.blocks.patch.bpp, byteSize: scene.blocks.patch.byteSize } : null);
  const bankKeys = Object.keys(screenData.banks).map(Number).sort((a, b) => a - b);
  push('local banks fit 64 KiB and required banks exist',
    bankKeys.length === LOCAL_BANK_COUNT && bankKeys.every((k) => screenData.banks[k].length > 0 && screenData.banks[k].length <= 65536),
    { bankKeys, lengths: Object.fromEntries(bankKeys.map((k) => [k, screenData.banks[k].length])) });
  push('draw plan chunks <=127 quads / <=254 triangles and totals consistent',
    scene.drawPlan.calls.every((c) => c.triCount > 0 && c.triCount <= 254 && c.quadCount > 0 && c.quadCount <= MAX_QUADS_PER_CALL && c.vertexBytes === c.quadCount * 48)
      && scene.drawPlan.totalCalls === scene.drawPlan.calls.length
      && scene.drawPlan.totalQuads === scene.drawPlan.calls.reduce((a, c) => a + c.quadCount, 0)
      && scene.drawPlan.totalTriangles === scene.drawPlan.calls.reduce((a, c) => a + c.triCount, 0)
      && scene.drawPlan.ramEnd <= 65536
      && scene.drawPlan.ramHeightRows <= RAM_MAX_HEIGHT_ROWS
      && scene.drawPlan.ramHeightRows * RAM_ROW_BYTES >= scene.drawPlan.ramEnd,
    { calls: scene.drawPlan.totalCalls, triangles: scene.drawPlan.totalTriangles, quads: scene.drawPlan.totalQuads, ramEnd: scene.drawPlan.ramEnd, ramHeightRows: scene.drawPlan.ramHeightRows });
  push('layered painter order has complete priority handling',
    scene.drawPlan.totalQuads > 0
      && (scene.drawPlan.priorityConflictPixels === 0 || scene.drawPlan.frontMaskedPixels > 0),
    { priorityConflictPixels: scene.drawPlan.priorityConflictPixels, frontMaskedPixels: scene.drawPlan.frontMaskedPixels });
  push('scene schema/version/id/frame deterministic fields present',
    scene.schema === SCHEMA_MANIFEST && scene.version === VERSION && scene.id === screenData.id && scene.frame === screenData.frame,
    { schema: scene.schema, version: scene.version, id: scene.id, frame: scene.frame });
  return checks;
}

/** Generate the Bscript for every selected screen using its combined bankBase. */
function buildScriptsByScreen(screenDatas, bankBases) {
  const scripts = new Map();
  for (let i = 0; i < screenDatas.length; i++) {
    scripts.set(screenDatas[i].id, buildStaticScreenScript(screenDatas[i].scene, { bankBase: bankBases[i] }));
  }
  return scripts;
}

export function buildOfflineResults({ assets, screenMeta, offlineChecksByScreen, options, outDir }) {
  const allChecks = [];
  for (const meta of screenMeta) {
    for (const c of offlineChecksByScreen.get(meta.id)) {
      allChecks.push({ screen: meta.id, ...c });
    }
  }
  return {
    schema: SCHEMA_RESULTS,
    version: VERSION,
    generator: GENERATOR,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    status: null,
    mode: options.mode || 'assets-only',
    environment: {
      node: process.version,
      platform: process.platform,
      url: options.url || null,
      browser: null,
      options: {
        out: outDir,
        ids: options.ids || null,
        scale: options.scale ?? null,
        sampleMs: options.sampleMs ?? null,
        assetsOnly: !!options.assetsOnly,
        noLive: !!options.noLive,
        live: !!options.live,
      },
    },
    screenOrder: screenMeta.map((m) => m.id),
    screens: screenMeta.map((meta) => {
      const data = assets.find((a) => a.id === meta.id);
      return {
        id: meta.id,
        label: meta.label,
        scenario: meta.scenario,
        frame: meta.frame,
        bankBase: meta.bankBase,
        bankCount: data.scene.bankCount,
        reference: data.scene.reference,
        referenceLock: data.scene.offline.decoder.referenceLock,
        banks: {
          roles: data.bankRoles,
          totalFootprintBytes: data.bankRoles.reduce((a, r) => a + r.footprintBytes, 0),
          totalDeclaredBytes: data.bankRoles.reduce((a, r) => a + r.declaredBytes, 0),
        },
        blocks: {
          bgAtlas: { usedCells: data.scene.blocks.bgAtlas.usedCells, byteSize: data.scene.blocks.bgAtlas.byteSize, sha256: data.scene.blocks.bgAtlas.sha256 },
          spriteAtlas: { usedCells: data.scene.blocks.spriteAtlas.usedCells, byteSize: data.scene.blocks.spriteAtlas.byteSize, sha256: data.scene.blocks.spriteAtlas.sha256 },
          base: { byteSize: data.scene.blocks.base.byteSize, sha256: data.scene.blocks.base.sha256 },
          patch: data.scene.blocks.patch ? { byteSize: data.scene.blocks.patch.byteSize, sha256: data.scene.blocks.patch.sha256 } : null,
        },
        drawPlan: {
          totalCalls: data.scene.drawPlan.totalCalls,
          totalTriangles: data.scene.drawPlan.totalTriangles,
          totalQuads: data.scene.drawPlan.totalQuads,
          bgQuads: data.scene.drawPlan.bgQuads,
          behindQuads: data.scene.drawPlan.behindQuads,
          frontQuads: data.scene.drawPlan.frontQuads,
          patchQuads: data.scene.drawPlan.patchQuads,
          ramEnd: data.scene.drawPlan.ramEnd,
          ramHeightRows: data.scene.drawPlan.ramHeightRows,
          priorityConflictPixels: data.scene.drawPlan.priorityConflictPixels,
          frontMaskedPixels: data.scene.drawPlan.frontMaskedPixels,
        },
        offline: data.scene.offline,
        script: meta.script,
        manifest: meta.manifest,
        files: meta.files,
        live: null,
      };
    }),
    bsrom: {
      file: 'static-screens.bsrom',
      bytes: screenMeta.length ? screenMeta[0].bsrom.bytes : 0,
      sha256: screenMeta.length ? screenMeta[0].bsrom.sha256 : null,
      banksUsed: screenMeta.length ? screenMeta[0].bsrom.banksUsed : 0,
      maxBank: screenMeta.length ? screenMeta[0].bsrom.maxBank : null,
    },
    checks: allChecks,
    notes: [
      'Reference harness values are provisional harness-v1 and not externally calibrated.',
      'Static screens are baked from locked scenario frames; generated assets are git-ignored under punchout-assets/.',
      'Path A: existing opcodes only (OCLK, FPS16, RAMH16, ROMB, IPT16, TEXPOLY, SYN, JMP); no engine changes.',
    ],
    reproduction: [
      'node tools/punchout/static-screens.mjs --assets-only',
      'node tools/punchout/static-screens.mjs',
      'node tools/punchout/static-screens.mjs --ids title,loss_screen --assets-only',
    ],
  };
}

// ---------------------------------------------------------------------------
// File output
// ---------------------------------------------------------------------------
function parseIdList(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('--ids requires a comma/space-separated list of screen ids');
  const ids = text.split(/[,\s]+/).filter(Boolean);
  if (!ids.length) throw new Error('--ids requires at least one screen id');
  for (const id of ids) {
    if (!SCREEN_BY_ID.has(id)) {
      throw new Error(`Unknown static screen id "${id}". Valid ids: ${STATIC_SCREENS.map((s) => s.id).join(', ')}`);
    }
  }
  // Preserve STATIC_SCREENS order regardless of CLI order.
  const wanted = new Set(ids);
  return STATIC_SCREENS.filter((s) => wanted.has(s.id)).map((s) => s.id);
}

function writeStaticScreenOutputs({ outDir, assets, options }) {
  fs.mkdirSync(outDir, { recursive: true });
  const screens = assets.map((data, idx) => ({
    data,
    bankBase: idx * LOCAL_BANK_COUNT,
  }));

  // Combined BSROM with all selected screens' local banks at their bankBase.
  const combinedBanks = {};
  for (const { data, bankBase } of screens) {
    for (const key of Object.keys(data.banks)) {
      const bank = Number(key);
      const target = bankBase + bank;
      if (target < 0 || target > 255) throw new Error(`combined BSROM bank ${target} out of range`);
      combinedBanks[target] = Buffer.from(data.banks[key]);
    }
  }
  const bsromText = makeBsrom(combinedBanks);
  const bsromPath = path.join(outDir, 'static-screens.bsrom');
  fs.writeFileSync(bsromPath, bsromText, 'utf8');
  const bsromInfo = {
    file: 'static-screens.bsrom',
    bytes: Buffer.byteLength(bsromText, 'utf8'),
    sha256: sha256(bsromText),
    banksUsed: Object.keys(combinedBanks).length,
    maxBank: Math.max(...Object.keys(combinedBanks).map(Number)),
    bankBaseStride: LOCAL_BANK_COUNT,
  };

  const scripts = buildScriptsByScreen(assets, screens.map((s) => s.bankBase));
  const manifestEntries = [];
  const screenMeta = [];
  for (const { data, bankBase } of screens) {
    const screenDir = path.join(outDir, 'screens', data.id);
    fs.mkdirSync(screenDir, { recursive: true });
    const manifestText = JSON.stringify(data.scene, null, 2) + '\n';
    const manifestPath = path.join(screenDir, 'manifest.json');
    fs.writeFileSync(manifestPath, manifestText, 'utf8');
    const script = scripts.get(data.id);
    const scriptPath = path.join(screenDir, `${data.id}.bs`);
    fs.writeFileSync(scriptPath, script, 'utf8');
    const refPng = encodePngRgba(SCREEN_W, SCREEN_H, rgbToRgba(data.reference.rgb, SCREEN_W, SCREEN_H, 0));
    const refPath = path.join(screenDir, 'reference.png');
    fs.writeFileSync(refPath, refPng);
    const scriptInfo = {
      file: `screens/${data.id}/${data.id}.bs`,
      bytes: Buffer.byteLength(script, 'utf8'),
      lines: script.split('\n').length,
      sha256: sha256(script),
    };
    const manifestInfo = {
      file: `screens/${data.id}/manifest.json`,
      bytes: Buffer.byteLength(manifestText, 'utf8'),
      sha256: sha256(manifestText),
    };
    const referenceInfo = {
      file: `screens/${data.id}/reference.png`,
      width: SCREEN_W,
      height: SCREEN_H,
      bytes: refPng.length,
      sha256: sha256(refPng),
    };
    manifestEntries.push({
      id: data.id,
      label: data.label,
      scenario: data.scenario,
      frame: data.frame,
      bankBase,
      bankCount: data.scene.bankCount,
      reference: data.scene.reference,
      manifest: manifestInfo,
      script: scriptInfo,
      referencePng: referenceInfo,
      bankRoles: data.bankRoles,
      offline: {
        softwareReconstructionMismatchedPixels: data.scene.offline.softwareReconstruction.mismatchedPixels,
        assetReconstructionMismatchedPixels: data.scene.offline.assetReconstruction.mismatchedPixels,
        assetBottomRowsNonBlack: data.scene.offline.assetReconstruction.bottomRowsNonBlack,
        rawDecoderMismatchPixels: data.scene.offline.decoder.rawMismatchPixels,
        overshootPatchUsed: data.scene.offline.decoder.overshootPatchUsed,
        priorityConflictPixels: data.scene.offline.decoder.priorityConflictPixels,
        frontMaskedPixels: data.scene.offline.decoder.frontMaskedPixels,
      },
    });
    screenMeta.push({
      id: data.id,
      label: data.label,
      scenario: data.scenario,
      frame: data.frame,
      bankBase,
      script: scriptInfo,
      manifest: manifestInfo,
      files: {
        manifest: manifestInfo.file,
        script: scriptInfo.file,
        referencePng: referenceInfo.file,
        livePng: `screens/${data.id}/live.png`,
        diffPng: `screens/${data.id}/diff.png`,
      },
      bsrom: bsromInfo,
    });
  }

  // Deterministic aggregate manifest (no timestamps or absolute paths).
  const assetsManifest = {
    schema: SCHEMA_ASSETS_MANIFEST,
    version: VERSION,
    generator: GENERATOR,
    bankStride: LOCAL_BANK_COUNT,
    bsrom: bsromInfo,
    screens: manifestEntries,
    notes: [
      'Each screen uses 3 local banks: 0=BG atlas+base(+patch), 1=sprite atlas, 2=vertex data.',
      'Generated scripts reference combined BSROM banks as bankBase + localBank.',
      'Deterministic: no timestamps or absolute paths in this manifest, scripts, scene manifests or BSROM.',
    ],
  };
  const assetsManifestText = JSON.stringify(assetsManifest, null, 2) + '\n';
  const assetsManifestPath = path.join(outDir, 'manifest.json');
  fs.writeFileSync(assetsManifestPath, assetsManifestText, 'utf8');

  return {
    bsromPath,
    bsromInfo,
    scripts,
    screens,
    screenMeta,
    assetsManifestPath,
    assetsManifestInfo: {
      file: 'manifest.json',
      bytes: Buffer.byteLength(assetsManifestText, 'utf8'),
      sha256: sha256(assetsManifestText),
    },
  };
}

// ---------------------------------------------------------------------------
// CLI parsing / help
// ---------------------------------------------------------------------------
export function parseArgs(argv) {
  const opts = {
    out: DEFAULT_OUT_DIR,
    ids: null,
    url: DEFAULT_URL,
    scale: 1,
    sampleMs: DEFAULT_SAMPLE_MS,
    assetsOnly: false,
    noLive: false,
    live: false,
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
    else if (a === '--ids') {
      const parsed = parseIdList(need());
      opts.ids = opts.ids ? opts.ids.filter((id) => parsed.includes(id)) : parsed;
    } else if (a === '--url') opts.url = need();
    else if (a === '--scale') {
      const v = Number(need());
      if (!Number.isInteger(v) || v < 1 || v > 8) throw new Error('--scale must be an integer 1..8');
      opts.scale = v;
    } else if (a === '--sample-ms') {
      const v = Number(need());
      if (!Number.isFinite(v) || v <= 0) throw new Error('--sample-ms must be a positive number');
      opts.sampleMs = v;
    } else if (a === '--assets-only') opts.assetsOnly = true;
    else if (a === '--no-live') opts.noLive = true;
    else if (a === '--live') opts.live = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + a);
  }
  return opts;
}

const HELP = `Punch-Out Stage 4 static-screen baker and verifier

Usage:
  node tools/punchout/static-screens.mjs [options]

Options:
  --out DIR        Output directory (default: punchout-assets/static-screens)
  --ids LIST       Comma/space-separated screen ids (default: all ${STATIC_SCREENS.length})
                   ids: ${STATIC_SCREENS.map((s) => s.id).join(', ')}
  --assets-only    Generate/verify assets offline without launching Chrome
  --no-live        Same as --assets-only
  --live           Explicitly run live browser verification (default unless skipped)
  --url URL        Bssembler page URL for live harness (default: ${DEFAULT_URL})
  --scale N        Canvas scale 1..8 used for live verification (default: 1)
  --sample-ms N    Live FPS sampling window in ms (default: ${DEFAULT_SAMPLE_MS})
  --json           Print the full results JSON to stdout
  --help, -h       Show this help

Outputs under --out:
  static-screens.bsrom, manifest.json, results.json,
  screens/<id>/manifest.json, screens/<id>/<id>.bs, screens/<id>/reference.png,
  and on live runs screens/<id>/live.png + screens/<id>/diff.png.
`;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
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
  let wantLive = !opts.assetsOnly && !opts.noLive;
  if (opts.live) {
    wantLive = true;
    opts.assetsOnly = false;
    opts.noLive = false;
  }
  const startedAt = new Date().toISOString();
  let exitCode = 0;
  let results = null;
  try {
    const rom = loadRom();
    const assets = buildStaticScreenAssets({ rom, ids: opts.ids || undefined });
    if (!assets.length) throw new Error('no static screens selected');
    const out = writeStaticScreenOutputs({ outDir: opts.out, assets, options: opts });
    const offlineChecksByScreen = new Map();
    for (const data of assets) offlineChecksByScreen.set(data.id, buildOfflineChecksForScreen(data));
    results = buildOfflineResults({
      assets,
      screenMeta: out.screenMeta,
      offlineChecksByScreen,
      options: { ...opts, mode: wantLive ? 'live' : (opts.assetsOnly ? 'assets-only' : 'no-live') },
      outDir: opts.out,
    });
    results.bsrom = out.bsromInfo;
    results.assetsManifest = out.assetsManifestInfo;
    for (const screenRes of results.screens) {
      const checks = offlineChecksByScreen.get(screenRes.id);
      const ok = checks.every((c) => c.ok);
      if (!ok) console.error(`  offline check failed for ${screenRes.id}: ${checks.filter((c) => !c.ok).map((c) => c.name).join('; ')}`);
    }
    const offlineOk = results.checks.every((c) => c.ok);
    console.log(`static screens: ${assets.map((a) => `${a.id}=${a.scenario}@${a.frame}`).join(', ')}`);
    for (const data of assets) {
      const s = data.scene;
      console.log(`  ${data.id}: ref=${s.reference.sha256.slice(0, 16)} nonblank=${s.reference.nonBlankPixels} `
        + `decodeMismatch=${s.offline.softwareReconstruction.mismatchedPixels} assetMismatch=${s.offline.assetReconstruction.mismatchedPixels} `
        + `patch=${s.offline.decoder.overshootPatchUsed} conflicts=${s.drawPlan.priorityConflictPixels} `
        + `bgCells=${s.blocks.bgAtlas.usedCells}(${s.drawPlan.bgQuads}) sprCells=${s.blocks.spriteAtlas.usedCells} `
        + `quads=${s.drawPlan.totalQuads} tris=${s.drawPlan.totalTriangles} calls=${s.drawPlan.totalCalls} RAM=${s.drawPlan.ramEnd}B/${s.drawPlan.ramHeightRows}rows`);
    }
    console.log(`assets: banks=${out.bsromInfo.banksUsed} bsrom=${out.bsromInfo.bytes}B sha=${out.bsromInfo.sha256.slice(0, 16)} bankStride=${LOCAL_BANK_COUNT}`);
    results.status = offlineOk ? (wantLive ? 'pending-live' : results.mode) : 'failed-checks';
    if (!offlineOk) exitCode = 1;

    if (wantLive) {
      try {
        const live = await runLiveVerification({
          outDir: opts.out,
          url: opts.url,
          scale: opts.scale,
          sampleMs: opts.sampleMs,
          screens: out.screens,
          bsromPath: out.bsromPath,
          scripts: out.scripts,
        });
        for (const screen of out.screens) {
          const rec = results.screens.find((r) => r.id === screen.data.id);
          if (rec) rec.live = live.screens[screen.data.id] || null;
        }
        results.live = {
          ran: live.ran,
          ok: live.ok,
          scale: live.scale,
          url: live.url,
          browser: live.browser,
          consoleErrors: live.consoleErrors,
          dialogs: live.dialogs,
          cleanup: live.cleanup,
        };
        results.environment.browser = live.browser;
        results.mode = 'live';
        results.checks.push({
          name: 'live verification (all selected screens)',
          ok: live.ok,
          detail: {
            screens: out.screens.map((s) => {
              const r = live.screens[s.data.id];
              return {
                id: s.data.id,
                ok: r ? r.ok : false,
                mismatchedPixels: r ? r.mismatchedPixels : null,
                bottomRowsNonBlack: r ? r.bottomRowsNonBlack : null,
                repeatIdentical: r && r.repeat ? r.repeat.identical : false,
                fpsAvg: r && r.fps ? r.fps.avg : null,
                fpsMin: r && r.fps ? r.fps.min : null,
                consoleErrors: r ? r.consoleErrors.length : null,
                dialogs: r ? r.dialogs.length : null,
              };
            }),
            consoleErrors: live.consoleErrors.length,
            dialogs: live.dialogs.length,
            cleanup: live.cleanup,
          },
        });
        results.status = offlineOk && live.ok ? 'ok' : 'failed-checks';
        if (results.status !== 'ok') exitCode = 1;
        for (const s of out.screens) {
          const r = live.screens[s.data.id];
          if (!r) { console.error(`  live result missing for ${s.data.id}`); continue; }
          console.log(`  live ${s.data.id}: mismatch=${r.mismatchedPixels} maxDelta=${r.maxChannelDelta} bottomBad=${r.bottomRowsNonBlack} `
            + `repeat=${r.repeat.identical} fps=${r.fps.avg}(${r.fps.min}-${r.fps.max}) errors=${r.consoleErrors.length} dialogs=${r.dialogs.length} ok=${r.ok}`);
        }
        console.log(`live cleanup: browserClosed=${live.cleanup ? live.cleanup.browserClosed : false} profileDirRemoved=${live.cleanup ? live.cleanup.profileDirRemoved : false}`);
      } catch (err) {
        results.status = 'blocked';
        results.error = String(err && err.message ? err.message : err);
        results.blocker = {
          message: results.error,
          reproduction: [
            'Ensure the repo is served at http://127.0.0.1:8000/index.html (existing local server; do not stop/restart it).',
            'Ensure a local Chrome/Chromium/Edge is installed (or set BSSEMBLER_LIVE_BROWSER).',
            'node tools/punchout/static-screens.mjs',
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
