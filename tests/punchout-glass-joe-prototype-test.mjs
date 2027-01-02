#!/usr/bin/env node
// Standalone headless test for the Punch-Out Stage 3 Glass Joe static-frame
// prototype. Node built-ins only; does NOT launch Chrome or require the live
// server (live verification is exercised separately via the CLI).
//
//   node tests/punchout-glass-joe-prototype-test.mjs
//
// Covers real-ROM deterministic replay/extraction of the locked glass_joe
// scenario at frames 2100 and 2066 (real controller timeline, no RAM pokes),
// software PPU/MMC2 reconstruction vs reference harness RGB, composition
// measurements (colors/palettes/sprites/priorities/split writes), BSROM block
// headers/palettes/key indices/dimensions/bank fit, layered asset-to-RGB
// reconstruction, generated Bscript opcodes/coordinates, manifest/results
// schema, file export and CLI --assets-only/--help/bad args.
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRom } from '../tools/punchout/rom.mjs';
import { NES_PALETTE_RGB } from '../tools/punchout/palette.mjs';
import { parsePng } from '../tools/punchout/png.mjs';
import { parseBsrom, parseTextureBlock } from '../tools/punchout/title-prototype.mjs';
import {
  DEFAULT_FRAME,
  ALT_FRAME,
  SCHEMA_ASSETS,
  SCHEMA_RESULTS,
  GENERATOR,
  SCREEN_W,
  SCREEN_H,
  DEFAULT_OUT_DIR,
  buildGlassJoeAssetData,
  reconstructGlassJoeFromAssets,
  buildOfflineResults,
  writeGlassJoeAssets,
  parseArgs,
} from '../tools/punchout/glass-joe-prototype.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'tools', 'punchout', 'glass-joe-prototype.mjs');

const FRAME_2100_SHA = 'e7983f7613e66b95118e5e1634ffd83d6d8aeadaa1c0fca37b1d87cca9d2ca15';
const FRAME_2066_SHA = 'f5a9c81bd64d6115ac4d65044295f85ae004d149ffa816fefccd2b53790c7b41';
const FRAME_2100_NONBLANK = 56508;
const FRAME_2066_NONBLANK = 56470;
const FRAME_2100_BSROM_SHA = '5d6f543ae99118d665815b4586988f8d769d1a577cdff7c4194d05bd779ff393';
const FRAME_2066_BSROM_SHA = '8d2ceb1c8aab5909cb8a6d29ea9b69d6dda30dc513baadb2ae345a3a91cb1ca5';
const FRAME_2100_SCRIPT_SHA = 'e657ef586d3c177d5d6b51758604d6a94366608c691294a70a21671fe98a6663';
const FRAME_2066_SCRIPT_SHA = '98bcf8e4af8825c593f859002fa952f4c35cf6fb60db49e963b99a3041a06bc0';
const FRAME_2100_BG_SHA = '0055c44ef2c09bdd20468fadf190013ebafee75d2f06f0e2286e8a9457e5ea03';
const FRAME_2066_BG_SHA = '23c167f1f35ea01fea2dcf432c9fef522ab879ed1a69c7070281cace3849fcc2';
const FRAME_2100_SPR_SHA = '88f1835b771db087410ee6388a0f507a7915e39c9d77c1c831971c7dbb5e83e7';
const FRAME_2066_SPR_SHA = '2693ec3493f9faf08825b97eb1de78b0366032f3e89f12ed41d2533079d53028';
const BASE_BLOCK_SHA = '804dff70bcc5c36bd9fb4fbe78afcf9f4825fc4ff0e3763c6f79c6abca6c63da';
const BG_PALETTE_2100 = [
  [255, 0, 255], [0, 0, 0], [92, 228, 48], [181, 49, 32], [228, 229, 148],
  [254, 129, 112], [254, 204, 197], [255, 254, 255],
  ...Array.from({ length: 8 }, () => [0, 0, 0]),
];
const SPR_PALETTE = [
  [255, 0, 255], [51, 53, 0], [181, 49, 32], [234, 158, 34], [254, 196, 234], [255, 254, 255],
  ...Array.from({ length: 10 }, () => [0, 0, 0]),
];
const PALETTE_HEX_2100 = '11 30 38 0f 11 16 38 0f 11 30 26 0f 11 2a 0f 36 00 35 30 08 00 35 16 08 00 16 30 08 00 35 27 08';

let checks = 0;
const failures = [];
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) failures.push(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function eqJson(actual, expected, msg) {
  eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}
function section(name) {
  console.log(`-- ${name}`);
}
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function readVertex(buf, off) {
  return {
    x: buf.readInt16LE(off), y: buf.readInt16LE(off + 2),
    u: buf.readInt16LE(off + 4), v: buf.readInt16LE(off + 6),
  };
}

function main() {
  const rom = loadRom();
  let tmpDir = null;
  try {
    section('real-ROM Glass Joe extraction (frame 2100) + deterministic repeat');
    const dataA = buildGlassJoeAssetData({ rom, frame: DEFAULT_FRAME });
    const dataB = buildGlassJoeAssetData({ rom, frame: DEFAULT_FRAME });
    const data2066 = buildGlassJoeAssetData({ rom, frame: ALT_FRAME });
    eq(DEFAULT_FRAME, 2100, 'default frame constant is 2100');
    eq(ALT_FRAME, 2066, 'alternate target frame constant is 2066');
    eq(dataA.reference.frame, 2100, 'reference completed frame is 2100');
    eq(dataA.reference.ppuFrame, 2099, 'rendered PPU frame is 2099');
    eq(dataA.reference.sha256, FRAME_2100_SHA, 'frame 2100 reference SHA-256 matches locked glass_joe golden');
    eq(dataA.reference.nonBlankPixels, FRAME_2100_NONBLANK, 'frame 2100 non-blank pixel count matches golden');
    eq(dataA.reference.rgb.length, 256 * 240 * 3, 'reference RGB buffer is 256x240x3');
    eq(dataA.manifest.scenario.label, 'glass_joe_idle_stance', 'frame 2100 label is glass_joe_idle_stance');
    eq(dataA.manifest.reference.matchesKnownGolden, true, 'frame 2100 marked matchesKnownGolden');
    ok(dataA.reference.rgb.equals(dataB.reference.rgb), 'repeat replay produces byte-identical reference RGB');
    ok(dataA.decoded.rgb.equals(dataB.decoded.rgb), 'repeat replay produces byte-identical software-reconstructed RGB');
    eq(dataA.bsromText, dataB.bsromText, 'repeat extraction produces identical BSROM text');
    eq(dataA.scriptSource, dataB.scriptSource, 'repeat extraction produces identical .bs source');
    eq(JSON.stringify(dataA.manifest), JSON.stringify(dataB.manifest), 'repeat extraction produces identical manifest');
    ok(dataA.bank0.equals(dataB.bank0) && dataA.bank1.equals(dataB.bank1), 'repeat extraction produces identical BSROM bank bytes');

    // Real controller timeline metadata (A held 2056-2059, released 2060).
    const inputs = dataA.manifest.scenario.inputTimeline;
    eq(inputs.length, 6, 'glass_joe input timeline has 6 entries');
    eqJson(inputs.map((e) => [e.frame, e.mask]), [[700, 8], [704, 0], [1000, 8], [1004, 0], [2056, 1], [2060, 0]], 'controller timeline matches locked glass_joe scenario (Start, Start, A punch)');
    eq(dataA.manifest.scenario.name, 'glass_joe', 'scenario name glass_joe');

    section('frame 2066 (player_control_punch) extraction');
    eq(data2066.reference.frame, 2066, 'reference completed frame is 2066');
    eq(data2066.reference.ppuFrame, 2065, 'rendered PPU frame is 2065');
    eq(data2066.reference.sha256, FRAME_2066_SHA, 'frame 2066 reference SHA-256 matches locked glass_joe golden');
    eq(data2066.reference.nonBlankPixels, FRAME_2066_NONBLANK, 'frame 2066 non-blank pixel count matches golden');
    eq(data2066.manifest.scenario.label, 'player_control_punch', 'frame 2066 label is player_control_punch');
    eq(data2066.manifest.reference.matchesKnownGolden, true, 'frame 2066 marked matchesKnownGolden');
    eq(data2066.offline.softwareReconstruction.mismatchedPixels, 0, 'frame 2066 software reconstruction exact');
    eq(data2066.offline.assetReconstruction.mismatchedPixels, 0, 'frame 2066 asset reconstruction exact');

    section('software PPU / MMC2 reconstruction vs reference harness');
    const off = dataA.offline;
    eq(off.softwareReconstruction.mismatchedPixels, 0, 'frame 2100 software reconstruction has 0 mismatched pixels');
    eq(off.softwareReconstruction.maxChannelDelta, 0, 'frame 2100 software reconstruction max channel delta 0');
    eq(off.softwareReconstruction.mismatchBBox, null, 'frame 2100 software reconstruction mismatch bbox null');
    eq(off.softwareReconstruction.actualSha256, FRAME_2100_SHA, 'frame 2100 software reconstruction SHA equals reference');
    eq(off.softwareReconstruction.exact, true, 'frame 2100 software reconstruction exact flag');
    eq(dataA.decoded.stats.bgPixels, 14040, 'frame 2100 decoded BG opaque pixel count');
    eq(dataA.decoded.stats.spritePixels, 1525, 'frame 2100 decoded visible sprite pixel count');
    eq(dataA.decoded.stats.backdropPixels, 45875, 'frame 2100 decoded backdrop pixel count');
    eq(dataA.decoded.stats.bgPixels + dataA.decoded.stats.spritePixels + dataA.decoded.stats.backdropPixels, 61440, 'frame 2100 layer pixel counts sum to 61,440');
    eq(dataA.decoded.stats.behindBgRawPixels, 1543, 'frame 2100 behind-BG raw sprite pixels');
    eq(dataA.decoded.stats.behindBgHiddenPixels, 18, 'frame 2100 behind-BG pixels covered by opaque BG');
    eq(dataA.decoded.stats.behindBgOverBackdropPixels, 1525, 'frame 2100 behind-BG visible sprite pixels over backdrop');
    eq(dataA.decoded.stats.behindBgOverOpaquePixels, 18, 'frame 2100 behind-BG pixels over opaque BG');
    eq(dataA.decoded.stats.behindBgPixels, 1543, 'frame 2100 behind-BG total raw (hidden + over backdrop)');
    eq(dataA.decoded.stats.leftClipBgPixels, 0, 'frame 2100 no BG left-8 clipped pixels');
    eq(dataA.decoded.stats.leftClipSpritePixels, 0, 'frame 2100 no sprite left-8 clipped pixels');
    eq(dataA.decoded.stats.spriteOverflow, false, 'frame 2100 no sprite overflow');
    eq(dataA.decoded.stats.sprite0Hit, true, 'frame 2100 sprite-0 hit');
    eq(dataA.decoded.stats.latchEventCount, 16, 'frame 2100 MMC2 latch switches');
    eq(dataA.decoded.stats.bgTilesFetched, 7680, 'frame 2100 BG tile fetches');
    eq(dataA.decoded.stats.spriteFetches, 440, 'frame 2100 sprite pattern fetches');
    eq(data2066.decoded.stats.bgPixels, 13954, 'frame 2066 BG pixel count');
    eq(data2066.decoded.stats.spritePixels, 1364, 'frame 2066 visible sprite pixel count');
    eq(data2066.decoded.stats.backdropPixels, 46122, 'frame 2066 backdrop pixel count');
    eq(data2066.decoded.stats.behindBgRawPixels, 1639, 'frame 2066 behind-BG raw pixels');
    eq(data2066.decoded.stats.behindBgHiddenPixels, 275, 'frame 2066 behind-BG hidden pixels');
    eq(data2066.decoded.stats.behindBgOverBackdropPixels, 1364, 'frame 2066 behind-BG visible over backdrop');
    eq(data2066.decoded.stats.behindBgOverOpaquePixels, 275, 'frame 2066 behind-BG over opaque BG');
    eq(data2066.decoded.stats.latchEventCount, 18, 'frame 2066 MMC2 latch switches');
    eq(data2066.decoded.stats.bgTilesFetched, 7825, 'frame 2066 BG tile fetches');
    eq(data2066.decoded.stats.spriteFetches, 440, 'frame 2066 sprite pattern fetches');

    section('frame composition analysis (PPU/mapper/palette/sprites/split)');
    const m = dataA.manifest;
    eq(m.schema, SCHEMA_ASSETS, 'manifest schema');
    eq(m.version, 1, 'manifest version');
    eq(m.generator, GENERATOR, 'manifest generator');
    eq(m.source.romSha256, rom.sha256, 'manifest records source ROM SHA-256');
    eq(m.source.romMapper, 9, 'manifest records mapper 9');
    eq(m.source.completedFrame, 2100, 'manifest records completed frame 2100');
    eq(m.source.ppuFrameRendered, 2099, 'manifest records ppuFrameRendered 2099');
    eq(m.reference.sha256, FRAME_2100_SHA, 'manifest reference sha matches');
    eq(m.reference.width, 256, 'manifest reference width 256');
    eq(m.reference.height, 240, 'manifest reference height 240');
    eq(m.ppu.ctrl, 0x95, 'PPUCTRL 0x95 (NMI, 8x8 sprites, BG $1000, inc 32, base NT 1)');
    eq(m.ppu.mask, 0x1e, 'PPUMASK 0x1e (BG+sprites+left-8, no greyscale/emphasis)');
    eq(m.ppu.mirroring, 'vertical', 'active nametable mirroring is vertical');
    eq(m.ppu.scroll.v, 0x416, 'scroll v is 0x416');
    eq(m.ppu.scroll.t, 0x416, 'scroll t is 0x416');
    eq(m.ppu.scroll.fineX, 0, 'fine X is 0');
    eq(m.ppu.scroll.baseNametable, 1, 'base nametable is 1');
    eq(m.ppu.scroll.coarseX, 22, 'coarse X is 22 tiles');
    eq(m.ppu.scroll.coarseY, 0, 'coarse Y is 0');
    eq(m.ppu.scroll.fineY, 0, 'fine Y is 0');
    eq(m.ppu.scroll.pixelScrollX, 176, 'pixel scroll X is 176');
    eq(m.ppu.scroll.pixelScrollY, 0, 'pixel scroll Y is 0');
    eq(m.ppu.mapper.prgBank, 7, 'MMC2 PRG bank 7');
    eq(m.ppu.mapper.chrBank0FD, 5, 'MMC2 CHR bank0 FD = 5');
    eq(m.ppu.mapper.chrBank0FE, 29, 'MMC2 CHR bank0 FE = 29');
    eq(m.ppu.mapper.chrBank1FD, 0, 'MMC2 CHR bank1 FD = 0');
    eq(m.ppu.mapper.chrBank1FE, 1, 'MMC2 CHR bank1 FE = 1');
    eq(m.ppu.mapper.latch0, 0xfe, 'MMC2 latch0 at frame start is $FE');
    eq(m.ppu.mapper.latch1, 0xfe, 'MMC2 latch1 at frame start is $FE');
    eq(m.ppu.latchSwitches, 16, 'manifest latchSwitches 16');
    assertPaletteState(m, dataA);
    eq(m.ppu.paletteHex, PALETTE_HEX_2100, 'palette RAM hex row');
    eq(m.ppu.features.renderingEnabled, true, 'rendering enabled');
    eq(m.ppu.features.showBackground, true, 'show background');
    eq(m.ppu.features.showSprites, true, 'show sprites');
    eq(m.ppu.features.showBgLeft8, true, 'show BG left-8');
    eq(m.ppu.features.showSpriteLeft8, true, 'show sprite left-8');
    eq(m.ppu.features.greyscale, false, 'greyscale off');
    eq(m.ppu.features.sprites8x16, false, 'sprites are 8x8');
    eq(m.ppu.features.bgPatternTable, 0x1000, 'BG pattern table $1000');
    eq(m.ppu.features.spritePatternTable, 0x0000, 'sprite pattern table $0000');
    eq(m.ppu.features.sprite0Hit, true, 'sprite-0 hit true');
    eq(m.ppu.features.spriteOverflow, false, 'sprite overflow false');
    eq(m.ppu.features.behindBgPixels, 1543, 'feature behindBgPixels 1543');
    eq(m.ppu.features.behindBgOverOpaquePixels, 18, 'feature behindBgOverOpaquePixels 18');
    eq(m.ppu.visibleWrites, 3, '3 visible PPU register writes');
    eq(m.ppu.visibleDmaEvents, 0, '0 visible OAM DMA events');
    eqJson(m.ppu.composition.split.writes, [
      { scanline: 94, dot: 306, reg: 5, value: 176 },
      { scanline: 94, dot: 324, reg: 5, value: 0 },
      { scanline: 94, dot: 336, reg: 0, value: 149 },
    ], 'frame 2100 mid-frame split write trace');
    eq(m.ppu.composition.split.writeEffect.changedPixels, 0, 'frame 2100 split writes repeat frame-start scroll (0 pixel change)');
    eq(m.ppu.composition.split.writeEffect.affectsFinalPixels, false, 'frame 2100 split write effect none');
    const m2066 = data2066.manifest;
    eqJson(m2066.ppu.composition.split.writes, [
      { scanline: 94, dot: 296, reg: 5, value: 170 },
      { scanline: 94, dot: 314, reg: 5, value: 0 },
      { scanline: 94, dot: 326, reg: 0, value: 149 },
    ], 'frame 2066 mid-frame split write trace');
    eq(m2066.ppu.composition.split.writeEffect.changedPixels, 966, 'frame 2066 split writes change 966 pixels (scroll X 176 -> 170)');
    eqJson(m2066.ppu.composition.split.writeEffect.mismatchBBox, [0, 95, 253, 210], 'frame 2066 split mismatch bbox');
    eq(m2066.ppu.composition.split.writeEffect.affectsFinalPixels, true, 'frame 2066 split affects final pixels');
    eq(m.ppu.composition.split.scrollAtFrameStart.pixelScrollX, 176, 'frame 2100 split scrollAtFrameStart X 176');

    const colors = m.ppu.composition.colors;
    eq(colors.bgOpaqueUniqueMasterCount, 7, 'BG opaque unique colors 7');
    eqJson(colors.bgOpaqueUniqueMasterIndices, [15, 22, 38, 42, 48, 54, 56], 'BG opaque master palette indices');
    eq(colors.bgNonOpaquePixels, 47400, 'BG non-opaque (backdrop) pixels 47,400');
    eq(colors.bgNonOpaqueMatchingBackdrop, 47400, 'all BG non-opaque pixels equal universal backdrop');
    eq(colors.spriteOpaqueUniqueMasterCount, 5, 'sprite opaque unique colors 5');
    eqJson(colors.spriteOpaqueUniqueMasterIndices, [8, 22, 39, 48, 53], 'sprite opaque master palette indices');
    eq(colors.spriteVisibleUniqueMasterCount, 5, 'sprite visible unique colors 5');
    eq(colors.finalUniqueMasterCount, 11, 'final frame unique colors 11');
    eq(colors.combinedBgSpriteUniqueColorsIncludingBackdrop, 11, 'combined BG+sprite+backdrop unique colors 11 (<=16)');
    eq(colors.bgOpaqueUniqueMasterCount <= 15, true, 'BG colors fit keyed 4bpp palette (<=15)');
    eq(colors.spriteOpaqueUniqueMasterCount <= 15, true, 'sprite colors fit keyed 4bpp palette (<=15)');
    eq(m.ppu.composition.palette.backdropNesIndex, 0x11, 'universal backdrop NES index $11');
    eqJson(m.ppu.composition.palette.backdropRgb, [21, 95, 217], 'universal backdrop RGB (21,95,217)');
    eqJson(m.ppu.composition.palette.bgPalettes.map((p) => p.nesIndices), [
      [0x11, 0x30, 0x38, 0x0f], [0x11, 0x16, 0x38, 0x0f], [0x11, 0x30, 0x26, 0x0f], [0x11, 0x2a, 0x0f, 0x36],
    ], 'BG palettes NES indices');
    eqJson(m.ppu.composition.palette.spritePalettes.map((p) => p.nesIndices), [
      [0x00, 0x35, 0x30, 0x08], [0x00, 0x35, 0x16, 0x08], [0x00, 0x16, 0x30, 0x08], [0x00, 0x35, 0x27, 0x08],
    ], 'sprite palettes NES indices');

    const sprites = m.ppu.composition.sprites;
    eq(sprites.oamVisibleEntriesYlt240, 55, 'OAM entries with Y < 240 is 55');
    eq(sprites.preparedGrids, 55, '55 prepared sprite grids');
    eq(sprites.drawnSprites, 39, '39 drawn opaque sprites');
    eq(sprites.transparentDummySprites, 16, '16 all-transparent dummy/bank-switch sprites excluded');
    eq(sprites.behindBgSprites, 39, 'all 39 drawn sprites are behind-BG priority');
    eq(sprites.frontBgSprites, 0, '0 front-priority sprites');
    eq(sprites.flipHSprites, 0, '0 H-flipped sprites in frame 2100');
    eq(sprites.flipVSprites, 0, '0 V-flipped sprites in frame 2100');
    eq(sprites.spriteMode, '8x8', 'sprite mode 8x8');
    eqJson(sprites.paletteHistogram, { 0: 23, 1: 6, 2: 3, 3: 7 }, 'sprite palette histogram frame 2100');
    eq(sprites.transparentDummyOamIndices.length, 16, '16 transparent dummy OAM indices listed');
    eq(m.ppu.layerStats.spriteCount, 39, 'layerStats spriteCount 39');
    eq(m.ppu.layerStats.ghostBankSwitchSprites, 16, 'layerStats ghostBankSwitchSprites 16');
    eq(m2066.ppu.composition.sprites.drawnSprites, 41, 'frame 2066 drawn sprites 41');
    eq(m2066.ppu.composition.sprites.behindBgSprites, 41, 'frame 2066 all 41 drawn sprites behind-BG');
    eqJson(m2066.ppu.composition.sprites.paletteHistogram, { 0: 25, 1: 6, 2: 3, 3: 7 }, 'sprite palette histogram frame 2066');
    eq(m2066.ppu.composition.sprites.flipHSprites, 0, 'frame 2066 0 H-flips');
    eq(m2066.ppu.composition.sprites.flipVSprites, 0, 'frame 2066 0 V-flips');
    eq(m.ppu.composition.layers.bgTilesFetched, 7680, 'composition BG tile fetches');
    eq(m.ppu.composition.layers.spriteFetches, 440, 'composition sprite fetches');

    section('BSROM block headers/palettes/key indices/dimensions/bank fit');
    const parsed = parseBsrom(dataA.bsromText);
    ok(parsed[0] && parsed[1], 'BSROM contains banks 0 and 1');
    eq(parsed[0].length, 33104, 'BSROM bank 0 declared length 33,104 B');
    eq(parsed[1].length, 3983, 'BSROM bank 1 declared length 3,983 B (trailing zero trimmed)');
    eq(m.bsrom.sha256, FRAME_2100_BSROM_SHA, 'frame 2100 BSROM text SHA-256');
    eq(m.bsrom.sha256, sha256(dataA.bsromText), 'manifest BSROM sha matches text');
    eq(m.bsrom.bytes, Buffer.byteLength(dataA.bsromText, 'utf8'), 'manifest BSROM bytes match text');
    eqJson(m.bsrom.bankSizes, { 0: 33104, 1: 3983 }, 'manifest BSROM declared bank sizes');
    eqJson(m.bsrom.bankFootprints, { 0: 33104, 1: 3984 }, 'manifest BSROM in-memory bank footprints');
    ok(parsed[0].length <= 65536 && parsed[1].length <= 65536, 'both BSROM banks fit 64 KiB');
    ok(parsed[0].equals(dataA.bank0.subarray(0, parsed[0].length)) && parsed[1].equals(dataA.bank1.subarray(0, parsed[1].length)), 'parsed BSROM bank bytes equal generated banks (trimmed tail zeros)');
    const parsed2066 = parseBsrom(data2066.bsromText);
    eq(m2066.bsrom.sha256, FRAME_2066_BSROM_SHA, 'frame 2066 BSROM text SHA-256');
    eqJson(m2066.bsrom.bankSizes, { 0: 33104, 1: 4079 }, 'frame 2066 BSROM declared bank sizes');
    eqJson(m2066.bsrom.bankFootprints, { 0: 33104, 1: 4080 }, 'frame 2066 BSROM bank footprints');
    eq(data2066.manifest.script.sha256, FRAME_2066_SCRIPT_SHA, 'frame 2066 script SHA-256');

    const bgBlock = parseTextureBlock(parsed[0], 0);
    eq(parsed[0][0], 0x82, 'BG block mode byte 0x82 (4bpp + color key)');
    eq(bgBlock.width, 256, 'BG block width 256');
    eq(bgBlock.height, 256, 'BG block height 256');
    eq(bgBlock.bpp, 4, 'BG block bpp 4');
    eq(bgBlock.hasKey, true, 'BG block has color key');
    eq(bgBlock.keyIndex, 0, 'BG block keyIndex 0');
    eq(bgBlock.paletteOffset, 8, 'BG palette offset 8');
    eq(bgBlock.dataOffset, 56, 'BG data offset 56');
    eq(bgBlock.rowBytes, 128, 'BG row bytes 128');
    eq(bgBlock.sizeBytes, 32824, 'BG block complete size 32,824 B');
    eq(bgBlock.palette.length, 16, 'BG palette 16 entries');
    eq(bgBlock.sizeBytes <= 65536, true, 'BG keyed block fits one 64 KiB bank');
    eqJson(bgBlock.palette, BG_PALETTE_2100, 'BG keyed palette entries (key 0, 7 opaque colors)');
    eqJson(m.bg.block.palette, BG_PALETTE_2100, 'manifest BG palette');
    eq(m.bg.block.width, 256, 'manifest BG width 256');
    eq(m.bg.block.height, 256, 'manifest BG height 256');
    eq(m.bg.block.bpp, 4, 'manifest BG bpp 4');
    eq(m.bg.block.keyIndex, 0, 'manifest BG keyIndex 0');
    eqJson(m.bg.block.keyRgb, [255, 0, 255], 'manifest BG key RGB magenta placeholder');
    eq(m.bg.block.sizeBytes, 32824, 'manifest BG size 32,824');
    eq(m.bg.block.sha256, FRAME_2100_BG_SHA, 'frame 2100 BG block SHA-256');
    eq(m.bg.block.sha256, sha256(parsed[0].subarray(0, 32824)), 'manifest BG block sha matches bytes');
    eq(m.bg.block.uniqueOpaqueColors, 7, 'manifest BG unique opaque colors 7');
    eq(m.bg.block.opaquePixels, 14040, 'manifest BG opaque pixels 14,040');
    eq(m.bg.block.keyed, true, 'manifest BG keyed true');
    eq(m2066.bg.block.sha256, FRAME_2066_BG_SHA, 'frame 2066 BG block SHA-256');
    // BG block indices: rows 240..255 all key 0; rows 0..239 key exactly where
    // decoded BG is transparent, else palette maps to decoded BG RGB.
    let bottomNonKey = 0;
    for (let y = 240; y < 256; y++) for (let x = 0; x < 256; x++) if (bgBlock.indices[y * 256 + x] !== 0) bottomNonKey++;
    eq(bottomNonKey, 0, 'BG block rows 240..255 all key index 0');
    let bgKeyMismatch = 0;
    let bgOpaqueMismatch = 0;
    let bgPaletteIndexMismatch = 0;
    let bgTransparentKeyed = 0;
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 256; x++) {
        const p = y * 256 + x;
        const idx = bgBlock.indices[p];
        if (!dataA.decoded.layers.bgOpaque[p]) {
          if (idx === 0) bgTransparentKeyed++; else bgPaletteIndexMismatch++;
        } else {
          const expectedRgb = NES_PALETTE_RGB[dataA.decoded.layers.bg[p] & 0x3f];
          const gotRgb = bgBlock.palette[idx];
          if (idx === 0) bgKeyMismatch++;
          if (gotRgb[0] !== expectedRgb[0] || gotRgb[1] !== expectedRgb[1] || gotRgb[2] !== expectedRgb[2]) bgOpaqueMismatch++;
        }
      }
    }
    eq(bgTransparentKeyed, 47400, 'BG transparent pixels keyed 47,400');
    eq(bgKeyMismatch, 0, 'no opaque BG pixel mapped to key index 0');
    eq(bgOpaqueMismatch, 0, 'BG opaque pixels map to decoded BG RGB exactly');
    eq(bgPaletteIndexMismatch, 0, 'transparent BG pixels all use key index 0');

    const baseBlock = parseTextureBlock(parsed[0], 32832);
    eq(parsed[0][32832], 0x02, 'base block mode byte 0x02 (4bpp opaque, no key)');
    eq(baseBlock.width, 16, 'base block width 16');
    eq(baseBlock.height, 8, 'base block height 8');
    eq(baseBlock.hasKey, false, 'base block has no key');
    eq(baseBlock.sizeBytes, 120, 'base block size 120 B');
    eq(baseBlock.palette[0][0] + ',' + baseBlock.palette[0][1] + ',' + baseBlock.palette[0][2], '0,0,0', 'base palette entry 0 black');
    eqJson(baseBlock.palette[1], [21, 95, 217], 'base palette entry 1 backdrop blue');
    eqJson(m.base.block.palette, baseBlock.palette, 'manifest base palette matches parsed block');
    eq(m.base.block.offset, 32832, 'base block offset 32,832');
    eq(m.base.block.sha256, BASE_BLOCK_SHA, 'base block SHA-256');
    let baseLeftRightOk = true;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 16; x++) {
      const idx = baseBlock.indices[y * 16 + x];
      if ((x < 8 && idx !== 0) || (x >= 8 && idx !== 1)) baseLeftRightOk = false;
    }
    eq(baseLeftRightOk, true, 'base block left 8x8 cell index 0, right 8x8 cell index 1');
    eq(m.base.vertices.bank, 0, 'base vertices bank 0');
    eq(m.base.vertices.offset, 32960, 'base vertices offset 32,960');
    eq(m.base.vertices.bytes, 96, 'base vertices 96 bytes (2 quads)');
    eq(m.base.vertices.quads, 2, 'base quad count 2');
    eq(m.base.vertices.triangles, 4, 'base triangle count 4');
    eq(m.bg.vertices.offset, 33056, 'BG vertices offset 33,056');
    eq(m.bg.vertices.bytes, 48, 'BG vertices 48 bytes');
    eq(parsed[0].length, 33056 + 48, 'bank 0 ends after BG quad vertices');

    const baseVerts = [];
    for (let i = 0; i < 12; i++) baseVerts.push(readVertex(parsed[0], 32960 + i * 8));
    const clearQuad = baseVerts.slice(0, 6);
    eqJson(clearQuad, [
      { x: 0, y: 0, u: 0, v: 0 },
      { x: 32767, y: 0, u: 128, v: 0 },
      { x: 32767, y: 32767, u: 128, v: 128 },
      { x: 0, y: 0, u: 0, v: 0 },
      { x: 32767, y: 32767, u: 128, v: 128 },
      { x: 0, y: 32767, u: 0, v: 128 },
    ], 'base full-canvas black clear quad vertices');
    const backdropQuad = baseVerts.slice(6, 12);
    eqJson(backdropQuad, [
      { x: 0, y: 0, u: 128, v: 0 },
      { x: 32767, y: 0, u: 256, v: 0 },
      { x: 32767, y: 30720, u: 256, v: 128 },
      { x: 0, y: 0, u: 128, v: 0 },
      { x: 32767, y: 30720, u: 256, v: 128 },
      { x: 0, y: 30720, u: 128, v: 128 },
    ], 'base 256x240 backdrop quad vertices');
    const bgVerts = [];
    for (let i = 0; i < 6; i++) bgVerts.push(readVertex(parsed[0], 33056 + i * 8));
    eqJson(bgVerts, [
      { x: 0, y: 0, u: 0, v: 0 },
      { x: 32767, y: 0, u: 4096, v: 0 },
      { x: 32767, y: 32767, u: 4096, v: 4096 },
      { x: 0, y: 0, u: 0, v: 0 },
      { x: 32767, y: 32767, u: 4096, v: 4096 },
      { x: 0, y: 32767, u: 0, v: 4096 },
    ], 'BG quad full-screen vertices 0..4096 Q12.4');

    const sprBlock = parseTextureBlock(parsed[1], 0);
    eq(parsed[1][0], 0x82, 'sprite block mode byte 0x82 (4bpp + color key)');
    eq(sprBlock.width, 64, 'sprite atlas width 64');
    eq(sprBlock.height, 64, 'sprite atlas height 64');
    eq(sprBlock.bpp, 4, 'sprite atlas bpp 4');
    eq(sprBlock.hasKey, true, 'sprite atlas has key');
    eq(sprBlock.keyIndex, 0, 'sprite atlas key index 0');
    eq(sprBlock.sizeBytes, 2104, 'sprite atlas block size 2,104 B');
    eqJson(sprBlock.palette, SPR_PALETTE, 'sprite atlas palette (key 0 + 5 opaque colors)');
    eq(m.sprites.block.sha256, FRAME_2100_SPR_SHA, 'frame 2100 sprite block SHA-256');
    eq(m.sprites.block.width, 64, 'manifest sprite atlas width 64');
    eq(m.sprites.block.height, 64, 'manifest sprite atlas height 64');
    eq(m.sprites.block.keyIndex, 0, 'manifest sprite keyIndex 0');
    eqJson(m.sprites.block.keyRgb, [255, 0, 255], 'manifest sprite key RGB magenta');
    eq(m.sprites.block.cellSize, 8, 'manifest sprite cell size 8');
    eq(m.sprites.block.cols, 8, 'manifest sprite cols 8');
    eq(m.sprites.block.rows, 8, 'manifest sprite rows 8');
    eq(m.sprites.block.cellCount, 39, 'frame 2100 unique sprite cells 39');
    eq(m.sprites.block.opaqueColorCount, 5, 'frame 2100 sprite opaque colors 5');
    eq(m.sprites.block.cellCount <= 64, true, '39 sprite cells fit 64-cell atlas');
    eq(m2066.sprites.block.cellCount, 41, 'frame 2066 unique sprite cells 41');
    eq(m2066.sprites.block.sha256, FRAME_2066_SPR_SHA, 'frame 2066 sprite block SHA-256');
    const atlasUsed = new Set();
    for (const idx of sprBlock.indices) atlasUsed.add(idx);
    eqJson([...atlasUsed].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], 'sprite atlas uses only key 0 and palette entries 1..5');
    let unusedCellsKey = true;
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const cellId = Math.floor(y / 8) * 8 + Math.floor(x / 8);
      if (cellId >= 39 && sprBlock.indices[y * 64 + x] !== 0) unusedCellsKey = false;
    }
    eq(unusedCellsKey, true, 'sprite atlas cells 39..63 are all key index 0');
    // Sprite atlas cell pixels must not contain any opaque color outside palette 1..5.
    let spriteColorMissing = 0;
    for (let cellId = 0; cellId < 39; cellId++) {
      const cx = (cellId % 8) * 8;
      const cy = Math.floor(cellId / 8) * 8;
      let any = false;
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        const idx = sprBlock.indices[(cy + y) * 64 + cx + x];
        if (idx !== 0) any = true;
        if (idx > 5) spriteColorMissing++;
      }
      if (!any) spriteColorMissing++;
    }
    eq(spriteColorMissing, 0, 'all 39 sprite cells non-empty and use valid palette entries 1..5');

    section('sprite draw list, vertices, bank 1 layout');
    eq(m.sprites.vertices.bank, 1, 'sprite vertices bank 1');
    eq(m.sprites.vertices.offset, 2112, 'sprite vertices offset 2,112');
    eq(m.sprites.vertices.bytes, 1872, 'frame 2100 sprite vertices bytes 1,872 (39*48)');
    eq(m.sprites.vertices.quads, 39, 'frame 2100 sprite quads 39');
    eq(m.sprites.vertices.triangles, 78, 'frame 2100 sprite triangles 78');
    eq(dataA.bank1.length, 2112 + 1872, 'bank 1 footprint ends after sprite vertices');
    eq(m.drawPlan.bsromBanks[1].bytes, 3984, 'drawPlan bank 1 footprint 3,984');
    eq(m.drawPlan.bsromBanks[1].declaredBytes, 3983, 'drawPlan bank 1 declared 3,983');
    eq(m.sprites.behindQuads, 39, '39 behind-BG sprite quads');
    eq(m.sprites.frontQuads, 0, '0 front sprite quads');
    eq(m.sprites.quads, 39, '39 total sprite quads');
    eq(m.sprites.behindBgQuadCount, 39, '39 behindBgQuadCount');
    eq(m.sprites.behindDrawList.length, 39, 'behindDrawList has 39 quads');
    eq(m.sprites.frontDrawList.length, 0, 'frontDrawList empty');
    eq(m2066.sprites.vertices.bytes, 1968, 'frame 2066 sprite vertices bytes 1,968 (41*48)');
    eq(m2066.sprites.behindQuads, 41, 'frame 2066 41 behind-BG quads');
    let drawOrderOk = true;
    let quadBoundsOk = true;
    let vertexMatches = 0;
    let uvOk = true;
    const seenOams = new Set();
    for (let i = 0; i < m.sprites.behindDrawList.length; i++) {
      const q = m.sprites.behindDrawList[i];
      if (q.order !== i) drawOrderOk = false;
      if (i > 0 && m.sprites.behindDrawList[i - 1].oamIndex < q.oamIndex) drawOrderOk = false;
      seenOams.add(q.oamIndex);
      if (q.priority !== 'behind-bg') drawOrderOk = false;
      const [x0, y0, x1, y1] = q.screen;
      if (x0 < 0 || y0 < 0 || x1 > 256 || y1 > 240 || x1 <= x0 || y1 <= y0) quadBoundsOk = false;
      const [uL, vT, uR, vB] = q.uvQ12_4;
      if (!(uL < uR) || !(vT < vB)) uvOk = false;
      if (q.cellColumn !== q.cellId % 8 || q.cellRow !== Math.floor(q.cellId / 8)) uvOk = false;
      const qoff = 2112 + i * 48;
      const exp = [
        { x: x0 * 128, y: y0 * 128, u: uL, v: vT },
        { x: x1 >= 256 ? 32767 : x1 * 128, y: y0 * 128, u: uR, v: vT },
        { x: x1 >= 256 ? 32767 : x1 * 128, y: y1 >= 256 ? 32767 : y1 * 128, u: uR, v: vB },
        { x: x0 * 128, y: y0 * 128, u: uL, v: vT },
        { x: x1 >= 256 ? 32767 : x1 * 128, y: y1 >= 256 ? 32767 : y1 * 128, u: uR, v: vB },
        { x: x0 * 128, y: y1 >= 256 ? 32767 : y1 * 128, u: uL, v: vB },
      ];
      const got = [];
      for (let v = 0; v < 6; v++) got.push(readVertex(dataA.bank1, qoff + v * 8));
      if (JSON.stringify(got) === JSON.stringify(exp)) vertexMatches++;
    }
    eq(drawOrderOk, true, 'behind sprite drawList ordered descending OAM index with order/priority fields');
    eq(quadBoundsOk, true, 'all sprite quads stay inside 0..255 x 0..239');
    eq(uvOk, true, 'sprite UV bounds/cell origin consistent');
    eq(seenOams.size, 39, '39 unique OAM indices drawn');
    eq(vertexMatches, 39, 'all 39 sprite vertex blocks match manifest screen/UV data');
    const ghostSet = new Set(m.ppu.composition.sprites.transparentDummyOamIndices);
    eq([...seenOams].some((o) => ghostSet.has(o)), false, 'transparent dummy OAM sprites not drawn');
    eq(m.sprites.oamEntries.length, 39, 'manifest oamEntries lists 39 drawn sprites');
    eq(m.sprites.oamEntries.filter((s) => s.priority === 'behind-bg').length, 39, 'all oamEntries behind-bg');

    section('layer-to-RGB reconstruction equals reference');
    eq(off.assetReconstruction.mismatchedPixels, 0, 'asset reconstruction 0 mismatched pixels');
    eq(off.assetReconstruction.maxChannelDelta, 0, 'asset reconstruction max delta 0');
    eq(off.assetReconstruction.mismatchBBox, null, 'asset reconstruction mismatch bbox null');
    eq(off.assetReconstruction.actualSha256, FRAME_2100_SHA, 'asset reconstruction top-frame SHA equals reference');
    eq(off.assetReconstruction.bottomRowsNonBlack, 0, 'asset reconstruction bottom rows all black');
    eq(off.assetReconstruction.bottomRowsExactBlack, true, 'asset reconstruction bottom rows exact black');
    const manifestRound = JSON.parse(JSON.stringify(m));
    const reconCanvas = reconstructGlassJoeFromAssets(parsed, manifestRound);
    eq(reconCanvas.length, 256 * 256 * 3, 'asset reconstruction emits 256x256 RGB');
    eq(off.assetReconstruction.canvasSha256, sha256(reconCanvas), 'asset reconstruction canvas SHA matches recomputed bytes');
    const reconTop = Buffer.alloc(256 * 240 * 3);
    for (let y = 0; y < 240; y++) reconCanvas.copy(reconTop, y * 256 * 3, y * 256 * 3, (y * 256 + 256) * 3);
    let reconTopMismatch = 0;
    for (let p = 0; p < 256 * 240; p++) {
      for (let c = 0; c < 3; c++) {
        if (reconTop[p * 3 + c] !== dataA.reference.rgb[p * 3 + c]) { reconTopMismatch++; break; }
      }
    }
    eq(reconTopMismatch, 0, 'parsed BSROM + manifest -> top frame equals reference (0 mismatches)');
    let reconBottomBad = 0;
    for (let y = 240; y < 256; y++) for (let x = 0; x < 256; x++) {
      const o = (y * 256 + x) * 3;
      if (reconCanvas[o] || reconCanvas[o + 1] || reconCanvas[o + 2]) reconBottomBad++;
    }
    eq(reconBottomBad, 0, 'parsed BSROM + manifest reconstruction bottom rows black');
    const reconCanvas2066 = reconstructGlassJoeFromAssets(parsed2066, JSON.parse(JSON.stringify(m2066)));
    let mismatch2066 = 0;
    for (let y = 0; y < 240; y++) for (let x = 0; x < 256; x++) {
      const s = (y * 256 + x) * 3;
      for (let c = 0; c < 3; c++) if (reconCanvas2066[s + c] !== data2066.reference.rgb[s + c]) { mismatch2066++; break; }
    }
    eq(mismatch2066, 0, 'frame 2066 parsed BSROM + manifest reconstruction equals reference (0 mismatches)');
    // Behind-BG pixels over opaque BG must be covered by the keyed BG layer in
    // the reconstructed canvas (not overwritten by behind sprites).
    let behindOverOpaqueWrong = 0;
    for (let p = 0; p < 256 * 240; p++) {
      if (dataA.decoded.layers.bgOpaque[p] && dataA.decoded.layers.sprite[p] >= 0) {
        // hidden behind-BG sprite pixels: final canvas must equal BG RGB.
        const bgRgb = NES_PALETTE_RGB[dataA.decoded.layers.bg[p] & 0x3f];
        const o = p * 3;
        if (reconTop[o] !== bgRgb[0] || reconTop[o + 1] !== bgRgb[1] || reconTop[o + 2] !== bgRgb[2]) behindOverOpaqueWrong++;
      }
    }
    eq(behindOverOpaqueWrong, 0, 'all behind-BG sprite pixels over opaque BG are covered by keyed BG');

    section('generated Bscript contents');
    const script = dataA.scriptSource;
    const expectedLines = [
      'oclk(1)',
      'fps16(60)',
      'ramh16(384)',
      'var VBASE:u16 = 4096u16',
      'var VBG:u16 = 4192u16',
      'var VSPR:u16 = 4240u16',
      'romb(0)',
      'romb(1)',
      'ipt16(32960u16, VBASE, 144u16)',
      'ipt16(2112u16, VSPR, 1872u16)',
      'loc:frame',
      'texpoly(4, VBASE, 32832u16, 0)',
      'texpoly(78, VSPR, 0u16, 0)',
      'texpoly(2, VBG, 0u16, 0)',
      'syn()',
      'jmp(to:frame)',
    ];
    for (const line of expectedLines) ok(script.includes(line + '\n') || script.endsWith(line), `script contains line: ${line}`);
    eq((script.match(/texpoly\(/g) || []).length, 3, 'frame 2100 script has exactly 3 TEXPOLY calls');
    eq((script.match(/\bromb\(/g) || []).length, 5, 'script has 5 ROMB calls (2 init + 3 per frame)');
    eq((script.match(/\bipt16\(/g) || []).length, 2, 'script has 2 IPT16 table loads');
    eq((script.match(/\bsyn\(\)/g) || []).length, 1, 'script has one SYN per frame loop');
    eq((script.match(/\bjmp\(/g) || []).length, 1, 'script has one JMP loop');
    eq(script.endsWith('\n'), true, 'script ends with LF newline');
    eq(script.includes('\r'), false, 'script uses LF line endings only');
    eq(m.script.sha256, FRAME_2100_SCRIPT_SHA, 'frame 2100 script SHA-256');
    eq(m.script.sha256, sha256(script), 'manifest script sha matches');
    eq(m.script.bytes, Buffer.byteLength(script, 'utf8'), 'manifest script bytes match');
    eq(m.script.file, 'glass-joe.bs', 'manifest script file name');
    // Draw call order: base -> behind sprites -> BG.
    eqJson(m.drawPlan.calls.map((c) => c.layer), ['base', 'sprites-behind', 'bg'], 'draw plan call layer order base->behind sprites->BG');
    eqJson(m.drawPlan.calls.map((c) => ({ bank: c.bank, texAddr: c.texAddr, triCount: c.triCount, vertexRam: c.vertexRam })), [
      { bank: 0, texAddr: 32832, triCount: 4, vertexRam: 4096 },
      { bank: 1, texAddr: 0, triCount: 78, vertexRam: 4240 },
      { bank: 0, texAddr: 0, triCount: 2, vertexRam: 4192 },
    ], 'frame 2100 drawPlan call descriptors');
    eq(m.drawPlan.calls[0].vertexTableBankOffset, 32960, 'base call bank0 vertex table offset 32,960');
    eq(m.drawPlan.calls[1].vertexTableBankOffset, 2112, 'behind sprite call bank1 vertex table offset 2,112');
    eq(m.drawPlan.calls[1].quadStart, 0, 'behind sprite call quadStart 0');
    eq(m.drawPlan.calls[2].vertexTableBankOffset, 33056, 'BG call bank0 vertex table offset 33,056');
    eq(m.drawPlan.totalTexPolyCalls, 3, 'drawPlan 3 TEXPOLY calls');
    eq(m.drawPlan.totalQuads, 42, 'frame 2100 drawPlan total quads 42');
    eq(m.drawPlan.totalTriangles, 84, 'frame 2100 drawPlan total triangles 84');
    eq(m.drawPlan.totalVertexBytes, 96 + 48 + 1872, 'frame 2100 total vertex bytes 2,016');
    eq(m.drawPlan.ramLayout.end, 6112, 'frame 2100 RAM end 6,112');
    eq(m.drawPlan.ramLayout.ramHeightRows, 384, 'ramh16 rows 384');
    ok(m.drawPlan.ramLayout.end <= m.drawPlan.ramLayout.ramHeightRows * 32, 'RAM layout fits RAMH16 rows');
    const script2066 = data2066.scriptSource;
    ok(script2066.includes('ipt16(2112u16, VSPR, 1968u16)'), 'frame 2066 script copies 1,968 sprite vertex bytes');
    ok(script2066.includes('texpoly(82, VSPR, 0u16, 0)'), 'frame 2066 script has 82-triangle behind-sprite call');
    ok(script2066.includes('texpoly(4, VBASE, 32832u16, 0)') && script2066.includes('texpoly(2, VBG, 0u16, 0)'), 'frame 2066 script base/BG calls');
    // Every executed opcode must already exist in Bssembler.
    const allowedOps = new Set(['oclk', 'fps16', 'ramh16', 'var', 'romb', 'ipt16', 'texpoly', 'syn', 'jmp']);
    const badOps = [];
    for (const rawLine of (script + '\n' + script2066).split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith(';') || line.startsWith('loc:')) continue;
      if (line.startsWith('var ')) continue; // u16 variable declaration
      const match = /^([a-z0-9]+)\s*\(/i.exec(line);
      if (!match || !allowedOps.has(match[1].toLowerCase())) badOps.push(line);
    }
    eq(badOps.length, 0, 'all generated script lines use existing Bssembler opcodes only');

    section('manifest/results schema + file export + CLI');
    eq(m.notes.length, 1, 'frame 2100 manifest has one informational behind-BG note');
    ok(m.notes[0].includes('18 behind-BG sprite pixels over opaque BG'), 'frame 2100 note documents behind-BG hidden pixels handled by layering');
    ok(m.notes.every((n) => !/mismatch|did not consume|overflow/i.test(n)), 'frame 2100 manifest has no unresolved-issue notes');
    eq(m.offline.softwareReconstruction.mismatchedPixels, 0, 'manifest offline software reconstruction exact');
    eq(m.offline.assetReconstruction.mismatchedPixels, 0, 'manifest offline asset reconstruction exact');
    const checksRes = buildOfflineResults({
      data: dataA, outDir: DEFAULT_OUT_DIR,
      options: { frame: 2100, scale: 1, assetsOnly: true, noLive: false, live: false, url: 'http://127.0.0.1:8000/index.html' },
    });
    eq(checksRes.schema, SCHEMA_RESULTS, 'results schema');
    eq(checksRes.version, 1, 'results version 1');
    eq(checksRes.generator, GENERATOR, 'results generator');
    eq(checksRes.status, 'assets-only', 'offline results status assets-only');
    eq(checksRes.mode, 'assets-only', 'offline results mode assets-only');
    eq(checksRes.live.ran, false, 'offline results live.ran false');
    eq(checksRes.live.reason, '--assets-only', 'offline results live reason assets-only');
    eq(checksRes.checks.every((c) => c.ok), true, 'all offline checks ok');
    ok(checksRes.checks.length >= 12, 'offline results include checks array (>=12 checks)');
    eq(checksRes.assets.bgBlockBytes, 32824, 'results bgBlockBytes');
    eq(checksRes.assets.baseBlockBytes, 120, 'results baseBlockBytes');
    eq(checksRes.assets.spriteBlockBytes, 2104, 'results spriteBlockBytes');
    eq(checksRes.assets.spriteAtlasWidth, 64, 'results spriteAtlasWidth');
    eq(checksRes.assets.spriteAtlasHeight, 64, 'results spriteAtlasHeight');
    eq(checksRes.assets.spriteCells, 39, 'results spriteCells');
    eq(checksRes.assets.spriteQuads, 39, 'results spriteQuads');
    eq(checksRes.assets.behindQuads, 39, 'results behindQuads');
    eq(checksRes.assets.frontQuads, 0, 'results frontQuads');
    eq(checksRes.assets.totalQuads, 42, 'results totalQuads');
    eq(checksRes.assets.totalTriangles, 84, 'results totalTriangles');
    eq(checksRes.assets.totalTexPolyCalls, 3, 'results totalTexPolyCalls');
    eq(checksRes.assets.bsrom.sha256, m.bsrom.sha256, 'results assets bsrom sha');
    eq(checksRes.assets.script.sha256, m.script.sha256, 'results assets script sha');
    eq(checksRes.offline.reference.sha256, FRAME_2100_SHA, 'results reference sha');
    eq(checksRes.offline.reference.label, 'glass_joe_idle_stance', 'results reference label');
    eq(checksRes.offline.softwareReconstruction.mismatchedPixels, 0, 'results software reconstruction exact');
    eq(checksRes.offline.assetReconstruction.mismatchedPixels, 0, 'results asset reconstruction exact');
    eq(checksRes.offline.composition.bgOpaqueUniqueColors, 7, 'results composition bg colors 7');
    eq(checksRes.offline.composition.spriteOpaqueUniqueColors, 5, 'results composition sprite colors 5');
    eq(checksRes.offline.composition.finalUniqueColors, 11, 'results composition final colors 11');
    eq(checksRes.offline.composition.behindBgOverOpaquePixels, 18, 'results behind BG over opaque 18');
    eq(checksRes.offline.composition.spriteMode, '8x8', 'results spriteMode 8x8');
    eq(checksRes.offline.composition.drawnSprites, 39, 'results drawnSprites 39');
    eq(checksRes.offline.composition.splitAffectsFinalPixels, false, 'results frame 2100 split does not affect pixels');
    ok(Array.isArray(checksRes.reproduction) && checksRes.reproduction.length >= 1, 'results has reproduction commands');
    const noLiveRes = buildOfflineResults({
      data: dataA, outDir: '/tmp/x',
      options: { frame: 2100, scale: 1, assetsOnly: false, noLive: true, live: false },
    });
    eq(noLiveRes.live.reason, '--no-live', 'no-live results reason');

    // CLI arg parsing helpers.
    eq(parseArgs([]).frame, 2100, 'parseArgs default frame 2100');
    ok(parseArgs([]).out.endsWith(path.join('punchout-assets', 'proto', 'glass-joe')), 'parseArgs default out dir is punchout-assets/proto/glass-joe');
    eq(parseArgs(['--frame', '2066']).out.endsWith(path.join('glass-joe', 'frame-2066')), true, 'parseArgs --frame 2066 default out is glass-joe/frame-2066');
    eq(parseArgs(['--assets-only']).assetsOnly, true, 'parseArgs --assets-only');
    eq(parseArgs(['--no-live']).noLive, true, 'parseArgs --no-live');
    eq(parseArgs(['--live']).live, true, 'parseArgs --live');
    eq(parseArgs(['--sample-ms', '1500']).sampleMs, 1500, 'parseArgs --sample-ms');
    eq(parseArgs(['--scale', '2']).scale, 2, 'parseArgs --scale');
    eq(parseArgs(['--json']).json, true, 'parseArgs --json');
    let parseThrew = 0;
    for (const bad of [['--frame', '1'], ['--scale', '9'], ['--bogus'], ['--sample-ms', '0']]) {
      try { parseArgs(bad); } catch (_) { parseThrew++; }
    }
    eq(parseThrew, 4, 'parseArgs rejects invalid frame/scale/unknown arg/sample-ms');

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-glass-joe-proto-'));
    const written = writeGlassJoeAssets({ outDir: tmpDir, rom, frame: 2100 });
    for (const name of ['glass-joe.bsrom', 'glass-joe.bs', 'manifest.json', 'glass-joe-reference.png']) {
      ok(fs.existsSync(path.join(tmpDir, name)), `writeGlassJoeAssets writes ${name}`);
    }
    eq(fs.readFileSync(path.join(tmpDir, 'glass-joe.bsrom'), 'utf8'), dataA.bsromText, 'written glass-joe.bsrom matches data');
    eq(fs.readFileSync(path.join(tmpDir, 'glass-joe.bs'), 'utf8'), dataA.scriptSource, 'written glass-joe.bs matches data');
    eq(fs.readFileSync(path.join(tmpDir, 'manifest.json'), 'utf8'), JSON.stringify(dataA.manifest, null, 2) + '\n', 'written manifest matches data');
    const refPng = parsePng(fs.readFileSync(path.join(tmpDir, 'glass-joe-reference.png')));
    eq(refPng.width, 256, 'reference PNG width 256');
    eq(refPng.height, 240, 'reference PNG height 240');
    eq(refPng.colorType, 6, 'reference PNG RGBA');

    const cliDir = path.join(tmpDir, 'cli-out');
    const cli = spawnSync(process.execPath, [CLI, '--assets-only', '--out', cliDir], { cwd: ROOT, encoding: 'utf8' });
    eq(cli.status, 0, 'CLI --assets-only exits 0');
    ok(/offline reconstruction mismatches=0/.test(cli.stdout), 'CLI reports zero offline reconstruction mismatches');
    ok(/frame 2100 \(glass_joe_idle_stance\)/.test(cli.stdout), 'CLI reports frame 2100 label');
    ok(fs.existsSync(path.join(cliDir, 'results.json')), 'CLI writes results.json');
    const cliResults = JSON.parse(fs.readFileSync(path.join(cliDir, 'results.json'), 'utf8'));
    eq(cliResults.schema, SCHEMA_RESULTS, 'CLI results schema');
    eq(cliResults.status, 'assets-only', 'CLI results status assets-only');
    eq(cliResults.live.ran, false, 'CLI --assets-only does not run live');
    eq(cliResults.checks.every((c) => c.ok), true, 'CLI results checks all ok');
    const cliManifest = JSON.parse(fs.readFileSync(path.join(cliDir, 'manifest.json'), 'utf8'));
    eq(JSON.stringify(cliManifest), JSON.stringify(m), 'CLI manifest matches library manifest');
    eq(fs.readFileSync(path.join(cliDir, 'glass-joe.bsrom'), 'utf8'), dataA.bsromText, 'CLI glass-joe.bsrom byte-identical to library');
    eq(fs.readFileSync(path.join(cliDir, 'glass-joe.bs'), 'utf8'), dataA.scriptSource, 'CLI glass-joe.bs byte-identical to library');

    const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
    eq(help.status, 0, 'CLI --help exits 0');
    for (const flag of ['--frame', '--out', '--url', '--scale', '--assets-only', '--no-live', '--live', '--sample-ms', '--json', '--help']) {
      ok(help.stdout.includes(flag), `CLI help lists ${flag}`);
    }
    for (const badArgs of [['--bogus'], ['--frame', '1'], ['--scale', '9']]) {
      const bad = spawnSync(process.execPath, [CLI, ...badArgs], { cwd: ROOT, encoding: 'utf8' });
      eq(bad.status, 1, `CLI rejects ${badArgs.join(' ')} with exit 1`);
    }
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`punchout-glass-joe-prototype: ${failures.length} FAILURES out of ${checks} checks`);
    for (const f of failures) console.error('  FAIL: ' + f);
    process.exit(1);
  }
  console.log(`punchout-glass-joe-prototype: ${checks} checks passed, 0 failed`);
}

function assertPaletteState(m, data) {
  const snap = data.snapshot;
  eqJson(m.ppu.paletteRam, snap.ppu.palette, 'manifest palette RAM equals snapshot palette RAM');
  eqJson(m.ppu.paletteNes, snap.ppu.palette.map((x) => x & 0x3f), 'manifest palette NES indices mask to 0x3f');
  eq(m.ppu.paletteRam.length, 32, 'palette RAM has 32 bytes ($3F00-$3F1F)');
  eq(m.ppu.paletteRam[0x00] & 0x3f, 0x11, 'universal backdrop is NES $11 (blue)');
  eq(m.ppu.vramBytes, 2048, 'VRAM dump size 2 KiB');
  ok(m.ppu.vramNonZeroBytes > 2000, 'VRAM mostly nonzero (arena nametable loaded)');
  eq(m.ppu.oamBytes, 256, 'OAM dump size 256 bytes');
  eq(m.ppu.oamVisibleEntries, 55, 'OAM has 55 entries with Y < 240');
  eq(m.ppu.mirroring, snap.ppu.mirroring, 'manifest mirroring matches snapshot');
  eq(m.ppu.ctrl, snap.ppu.ctrl, 'manifest PPUCTRL matches snapshot');
  eq(m.ppu.mask, snap.ppu.mask, 'manifest PPUMASK matches snapshot');
}

main();
