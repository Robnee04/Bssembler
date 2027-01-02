#!/usr/bin/env node
// Standalone headless test for the Punch-Out Stage 3 title prototype.
// Node built-ins only; does NOT launch Chrome or require the live server.
//
//   node tests/punchout-title-prototype-test.mjs
//
// Covers real-ROM extraction determinism, software PPU/MMC2 reconstruction
// against the reference harness frame, BSROM/TEXPOLY block headers/palettes/
// bank fit, exported layer-to-RGB reconstruction, generated Bscript contents,
// and manifest/results schema.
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
import {
  TITLE_REFERENCE_SHA256,
  TITLE_REFERENCE_NONBLANK,
  DEFAULT_FRAME,
  SCHEMA_ASSETS,
  SCHEMA_RESULTS,
  SCREEN_W, SCREEN_H,
  captureFrameState,
  decodePpuFrame,
  compareRgb,
  parseTextureBlock,
  parseBsrom,
  reconstructFromAssets,
  topFrameFromCanvasRgb,
  buildTitleAssetData,
  buildOfflineResults,
  writeTitleAssets,
} from '../tools/punchout/title-prototype.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'tools', 'punchout', 'title-prototype.mjs');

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
    section('real-ROM title extraction + deterministic repeat');
    const dataA = buildTitleAssetData({ rom, frame: DEFAULT_FRAME });
    const dataB = buildTitleAssetData({ rom, frame: DEFAULT_FRAME });
    eq(DEFAULT_FRAME, 240, 'default frame constant is 240');
    eq(dataA.reference.frame, 240, 'reference completed frame is 240');
    eq(dataA.reference.ppuFrame, 239, 'rendered PPU frame is 239');
    eq(dataA.reference.sha256, TITLE_REFERENCE_SHA256, 'frame 240 reference SHA-256 matches known title hash');
    eq(dataA.reference.nonBlankPixels, TITLE_REFERENCE_NONBLANK, 'frame 240 reference nonblank pixel count matches known title count');
    eq(dataA.reference.rgb.length, 256 * 240 * 3, 'reference RGB buffer is 256x240x3');
    ok(dataA.reference.rgb.equals(dataB.reference.rgb), 'repeat boot produces byte-identical reference RGB');
    ok(dataA.decoded.rgb.equals(dataB.decoded.rgb), 'repeat boot produces byte-identical software-reconstructed RGB');
    eq(dataA.bsromText, dataB.bsromText, 'repeat extraction produces identical BSROM text');
    eq(dataA.scriptSource, dataB.scriptSource, 'repeat extraction produces identical .bs source');
    eq(JSON.stringify(dataA.manifest), JSON.stringify(dataB.manifest), 'repeat extraction produces identical manifest');
    ok(dataA.bank0.equals(dataB.bank0) && dataA.bank1.equals(dataB.bank1), 'repeat extraction produces identical BSROM bank bytes');

    // Optional alternate title frame 208 must yield the same stable title.
    const data208 = buildTitleAssetData({ rom, frame: 208 });
    eq(data208.reference.sha256, TITLE_REFERENCE_SHA256, 'frame 208 reference SHA-256 matches stable title hash');
    ok(data208.reference.rgb.equals(dataA.reference.rgb), 'frame 208 reference RGB byte-identical to frame 240');
    eq(data208.bsromText, dataA.bsromText, 'frame 208 generates the same BSROM bytes as frame 240');
    eq(data208.scriptSource, dataA.scriptSource, 'frame 208 generates the same .bs script as frame 240');

    section('software PPU / MMC2 reconstruction');
    const off = dataA.offline;
    eq(off.softwareReconstruction.mismatchedPixels, 0, 'software reconstruction has 0 mismatched pixels');
    eq(off.softwareReconstruction.maxChannelDelta, 0, 'software reconstruction max channel delta is 0');
    eq(off.softwareReconstruction.mismatchBBox, null, 'software reconstruction mismatch bbox is null');
    eq(off.softwareReconstruction.actualSha256, TITLE_REFERENCE_SHA256, 'software reconstruction SHA-256 equals reference');
    eq(off.softwareReconstruction.exact, true, 'software reconstruction exact flag true');
    eq(dataA.decoded.stats.bgPixels, 47055, 'decoded BG opaque pixel count');
    eq(dataA.decoded.stats.spritePixels, 2656, 'decoded visible sprite pixel count');
    eq(dataA.decoded.stats.backdropPixels, 11729, 'decoded backdrop pixel count');
    eq(dataA.decoded.stats.bgPixels + dataA.decoded.stats.spritePixels + dataA.decoded.stats.backdropPixels, 256 * 240, 'layer pixel counts sum to 61,440');
    eq(dataA.decoded.stats.behindBgRawPixels, 0, 'no behind-BG sprite pixels in title frame');
    eq(dataA.decoded.stats.behindBgOverOpaquePixels, 0, 'no behind-BG sprite pixels over opaque BG');
    eq(dataA.decoded.stats.leftClipBgPixels, 0, 'no BG left-8 clipped pixels');
    eq(dataA.decoded.stats.leftClipSpritePixels, 0, 'no sprite left-8 clipped pixels');
    eq(dataA.decoded.stats.spriteOverflow, false, 'no sprite overflow in title frame');
    eq(dataA.decoded.stats.sprite0Hit, false, 'no sprite 0 hit in title frame');
    eq(dataA.decoded.stats.latchEventCount, 34, 'MMC2 latch switches during frame decoded');

    const m = dataA.manifest;
    eq(m.schema, SCHEMA_ASSETS, 'manifest schema');
    eq(m.version, 1, 'manifest version');
    eq(m.generator, 'tools/punchout/title-prototype.mjs', 'manifest generator');
    eq(m.source.romSha256, rom.sha256, 'manifest records source ROM SHA-256');
    eq(m.source.completedFrame, 240, 'manifest records completed frame 240');
    eq(m.reference.sha256, TITLE_REFERENCE_SHA256, 'manifest reference sha matches');
    eq(m.reference.matchesKnownTitleFrame, true, 'manifest marks known title frame match');
    eq(m.ppu.ctrl, 0x90, 'PPUCTRL is 0x90 (NMI, BG table $1000, 8x8 sprites)');
    eq(m.ppu.mask, 0x1e, 'PPUMASK is 0x1e (BG+sprites+left-8 enabled, no greyscale/emphasis)');
    eq(m.ppu.mirroring, 'vertical', 'active nametable mirroring is vertical');
    eq(m.ppu.scroll.v, 9, 'scroll v is 9');
    eq(m.ppu.scroll.t, 9, 'scroll t is 9');
    eq(m.ppu.scroll.fineX, 0, 'fine X is 0');
    eq(m.ppu.scroll.baseNametable, 0, 'base nametable is 0');
    eq(m.ppu.scroll.coarseX, 9, 'coarse X is 9 tiles');
    eq(m.ppu.scroll.pixelScrollX, 72, 'pixel scroll X is 72');
    eq(m.ppu.scroll.pixelScrollY, 0, 'pixel scroll Y is 0');
    eq(m.ppu.visibleWrites, 0, 'no CPU PPU register writes during visible scanlines (static title)');
    eq(m.ppu.visibleDmaEvents, 0, 'no OAM DMA during visible scanlines');
    eq(m.ppu.mapper.latch0, 0xfd, 'MMC2 latch0 at frame start is $FD');
    eq(m.ppu.mapper.latch1, 0xfe, 'MMC2 latch1 at frame start is $FE');
    eq(m.ppu.mapper.chrBank0FD, 4, 'MMC2 CHR bank0 FD = 4');
    eq(m.ppu.mapper.chrBank0FE, 8, 'MMC2 CHR bank0 FE = 8');
    eq(m.ppu.mapper.chrBank1FD, 0, 'MMC2 CHR bank1 FD = 0');
    eq(m.ppu.mapper.chrBank1FE, 7, 'MMC2 CHR bank1 FE = 7');
    eq(m.ppu.latchSwitches, 34, 'manifest latch switch count is 34');
    eq(m.ppu.features.sprites8x16, false, 'sprites are 8x8');
    eq(m.ppu.features.bgPatternTable, 0x1000, 'BG pattern table is $1000');
    eq(m.ppu.features.spritePatternTable, 0x0000, 'sprite pattern table is $0000');
    eq(m.ppu.features.behindBgOverOpaquePixels, 0, 'manifest records no behind-BG over opaque BG');
    eq(m.ppu.layerStats.bgPixels, 47055, 'manifest layerStats bgPixels');
    eq(m.ppu.layerStats.spritePixels, 2656, 'manifest layerStats spritePixels');
    eq(m.ppu.layerStats.backdropPixels, 11729, 'manifest layerStats backdropPixels');
    eq(m.ppu.layerStats.spriteCount, 53, 'manifest sprite count is 53');
    eq(m.ppu.layerStats.ghostBankSwitchSprites, 2, 'two all-transparent bank-switch sprites excluded');
    assertPaletteState(m, dataA);

    section('BSROM layout, block headers, palettes, key indices, bank fit');
    const parsed = parseBsrom(dataA.bsromText);
    ok(parsed[0] && parsed[1], 'BSROM contains banks 0 and 1');
    eq(parsed[0].length, 32872, 'BSROM bank 0 declared length 32,872 B');
    eq(parsed[1].length, 4655, 'BSROM bank 1 declared length 4,655 B (trailing zero trimmed)');
    eq(m.bsrom.sha256, sha256(dataA.bsromText), 'manifest BSROM sha matches text');
    eq(m.bsrom.bytes, Buffer.byteLength(dataA.bsromText, 'utf8'), 'manifest BSROM bytes match text');
    eqJson(m.bsrom.bankSizes, { 0: 32872, 1: 4655 }, 'manifest BSROM declared bank sizes');
    eqJson(m.bsrom.bankFootprints, { 0: 32872, 1: 4656 }, 'manifest BSROM in-memory bank footprints');
    ok(parsed[0].length <= 65536 && parsed[1].length <= 65536, 'both BSROM banks fit 64 KiB');
    ok(parsed[0].equals(dataA.bank0.subarray(0, parsed[0].length)) && parsed[1].equals(dataA.bank1.subarray(0, parsed[1].length)), 'parsed BSROM bank bytes equal generated banks (trimmed tail zeros)');
    const bank1Full = Buffer.alloc(dataA.bank1.length);
    parsed[1].copy(bank1Full);

    const bgBlock = parseTextureBlock(parsed[0], 0);
    eq(parsed[0][0], 0x02, 'BG block mode byte 0x02 (4bpp, no key)');
    eq(bgBlock.width, 256, 'BG block width 256');
    eq(bgBlock.height, 256, 'BG block height 256');
    eq(bgBlock.bpp, 4, 'BG block bpp 4');
    eq(bgBlock.hasKey, false, 'BG block has no color key');
    eq(bgBlock.keyIndex, null, 'BG block keyIndex null');
    eq(bgBlock.paletteOffset, 8, 'BG palette offset is 8');
    eq(bgBlock.dataOffset, 56, 'BG data offset is 56');
    eq(bgBlock.rowBytes, 128, 'BG row bytes is 128');
    eq(bgBlock.sizeBytes, 32824, 'BG block complete size 32,824 B');
    eq(bgBlock.palette.length, 16, 'BG palette has 16 entries');
    eq(0 + bgBlock.sizeBytes <= 65536, true, 'BG block fits one 64 KiB bank');
    eqJson(bgBlock.palette.slice(0, 9), [
      [0, 0, 0], [12, 147, 0], [20, 18, 167], [66, 64, 255], [86, 29, 0],
      [100, 176, 255], [146, 144, 255], [189, 244, 171], [255, 254, 255],
    ], 'BG palette first 9 RGB entries');
    eqJson(bgBlock.palette.slice(9), Array.from({ length: 7 }, () => [0, 0, 0]), 'BG palette remaining entries black');
    eq(m.bg.block.width, 256, 'manifest BG width 256');
    eq(m.bg.block.height, 256, 'manifest BG height 256');
    eq(m.bg.block.bpp, 4, 'manifest BG bpp 4');
    eq(m.bg.block.sizeBytes, 32824, 'manifest BG size 32,824');
    eq(m.bg.block.uniqueOpaqueColorsIncludingBlack, 9, 'BG uses 9 unique colors including black');
    eqJson(m.bg.block.blackRows, [240, 255], 'manifest records black rows 240..255');
    eq(m.bg.block.sha256, sha256(parsed[0].subarray(0, 32824)), 'manifest BG block sha');

    // BG rows 240..255 must be palette index 0 (black); rows 0..239 must match
    // the decoded BG layer pixel-for-pixel through the block palette.
    let bottomNonBlack = 0;
    let bgMismatch = 0;
    for (let y = 240; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const idx = bgBlock.indices[y * 256 + x];
        if (idx !== 0 || bgBlock.palette[idx][0] || bgBlock.palette[idx][1] || bgBlock.palette[idx][2]) bottomNonBlack++;
      }
    }
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 256; x++) {
        const idx = bgBlock.indices[y * 256 + x];
        const got = bgBlock.palette[idx];
        const master = dataA.decoded.layers.bg[y * 256 + x] & 0x3f;
        const exp = NES_PALETTE_RGB[master];
        if (got[0] !== exp[0] || got[1] !== exp[1] || got[2] !== exp[2]) bgMismatch++;
      }
    }
    eq(bottomNonBlack, 0, 'BG block rows 240..255 all palette index 0 black');
    eq(bgMismatch, 0, 'BG block top 256x240 matches decoded BG layer through palette');

    // BG quad vertices in bank 0 right after the block.
    eq(m.bg.vertices.bank, 0, 'BG vertices in bank 0');
    eq(m.bg.vertices.offset, 32824, 'BG vertices offset 32,824');
    eq(m.bg.vertices.bytes, 48, 'BG vertices 48 bytes');
    eq(m.bg.vertices.quads, 1, 'BG quad count 1');
    eq(m.bg.vertices.triangles, 2, 'BG triangle count 2');
    eq(parsed[0].length, 32824 + 48, 'bank 0 ends after BG quad vertices');
    const bgVerts = [];
    for (let i = 0; i < 6; i++) bgVerts.push(readVertex(parsed[0], 32824 + i * 8));
    eqJson(bgVerts, [
      { x: 0, y: 0, u: 0, v: 0 },
      { x: 32767, y: 0, u: 4096, v: 0 },
      { x: 32767, y: 32767, u: 4096, v: 4096 },
      { x: 0, y: 0, u: 0, v: 0 },
      { x: 32767, y: 32767, u: 4096, v: 4096 },
      { x: 0, y: 32767, u: 0, v: 4096 },
    ], 'BG quad vertex bytes match render-bench full-screen quad');

    const sprBlock = parseTextureBlock(parsed[1], 0);
    eq(parsed[1][0], 0x82, 'sprite block mode byte 0x82 (4bpp + color key)');
    eq(sprBlock.width, 64, 'sprite atlas width 64');
    eq(sprBlock.height, 64, 'sprite atlas height 64');
    eq(sprBlock.bpp, 4, 'sprite atlas bpp 4');
    eq(sprBlock.hasKey, true, 'sprite atlas has color key');
    eq(sprBlock.keyIndex, 0, 'sprite atlas key index 0');
    eq(sprBlock.paletteOffset, 8, 'sprite palette offset 8');
    eq(sprBlock.dataOffset, 56, 'sprite data offset 56');
    eq(sprBlock.rowBytes, 32, 'sprite atlas row bytes 32');
    eq(sprBlock.sizeBytes, 2104, 'sprite atlas block size 2,104 B');
    eq(sprBlock.palette.length, 16, 'sprite palette 16 entries');
    eqJson(sprBlock.palette[0], [255, 0, 255], 'sprite key palette entry is magenta placeholder');
    eqJson(sprBlock.palette.slice(1, 6), [
      [0, 0, 0], [12, 147, 0], [86, 29, 0], [153, 78, 0], [189, 244, 171],
    ], 'sprite opaque palette entries 1..5');
    eqJson(sprBlock.palette.slice(6), Array.from({ length: 10 }, () => [0, 0, 0]), 'sprite palette entries 6..15 black');
    eq(m.sprites.block.width, 64, 'manifest sprite atlas width 64');
    eq(m.sprites.block.height, 64, 'manifest sprite atlas height 64');
    eq(m.sprites.block.bpp, 4, 'manifest sprite atlas bpp 4');
    eq(m.sprites.block.keyIndex, 0, 'manifest sprite key index 0');
    eq(m.sprites.block.keyRgb[0] + ',' + m.sprites.block.keyRgb[1] + ',' + m.sprites.block.keyRgb[2], '255,0,255', 'manifest sprite key RGB');
    eq(m.sprites.block.sizeBytes, 2104, 'manifest sprite block size 2,104');
    eq(m.sprites.block.cellSize, 8, 'manifest sprite cell size 8');
    eq(m.sprites.block.cols, 8, 'manifest sprite atlas cols 8');
    eq(m.sprites.block.rows, 8, 'manifest sprite atlas rows 8');
    eq(m.sprites.block.cellCount, 50, 'manifest sprite unique cell count 50');
    eq(m.sprites.block.opaqueColorCount, 5, 'manifest sprite opaque color count 5');
    eq(m.sprites.block.cellCount <= m.sprites.block.cols * m.sprites.block.rows, true, 'sprite cells fit atlas');
    eq(m.sprites.block.sha256, sha256(parsed[1].subarray(0, 2104)), 'manifest sprite atlas sha');
    const atlasIdxUsed = new Set();
    for (const idx of sprBlock.indices) atlasIdxUsed.add(idx);
    eqJson([...atlasIdxUsed].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5], 'sprite atlas uses only key 0 + palette entries 1..5');
    const unusedCellsKey = (() => {
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          const cellId = Math.floor(y / 8) * 8 + Math.floor(x / 8);
          if (cellId >= 50 && sprBlock.indices[y * 64 + x] !== 0) return false;
        }
      }
      return true;
    })();
    eq(unusedCellsKey, true, 'sprite atlas cells 50..63 are all key index 0');

    // Sprite quad vertices in bank 1 after aligned atlas block.
    eq(m.sprites.vertices.bank, 1, 'sprite vertices in bank 1');
    eq(m.sprites.vertices.offset, 2112, 'sprite vertices offset 2,112');
    eq(m.sprites.vertices.bytes, 2544, 'sprite vertices bytes 2,544');
    eq(m.sprites.vertices.quads, 53, 'sprite quad count 53');
    eq(m.sprites.vertices.triangles, 106, 'sprite triangle count 106');
    eq(dataA.bank1.length, 2112 + 2544, 'bank 1 footprint ends after sprite vertices');
    eq(m.drawPlan.bsromBanks[1].bytes, 4656, 'drawPlan sprite bank footprint 4,656');
    eq(m.drawPlan.bsromBanks[1].declaredBytes, 4655, 'drawPlan sprite bank declared length 4,655');
    eq(m.sprites.drawList.length, 53, 'sprite drawList has 53 quads');
    eq(m.sprites.oamEntries.length, 53, 'sprite oamEntries has 53 entries');
    eq(m.sprites.quads, 53, 'manifest sprite quads 53');
    eq(m.sprites.behindBgQuadCount, 0, 'no behind-BG sprite quads');
    let drawOrderOk = true;
    let quadBoundsOk = true;
    let vertexMatches = 0;
    let uvFlipOk = true;
    for (let i = 0; i < m.sprites.drawList.length; i++) {
      const q = m.sprites.drawList[i];
      if (q.order !== i) drawOrderOk = false;
      if (i > 0 && m.sprites.drawList[i - 1].oamIndex < q.oamIndex) drawOrderOk = false;
      const [x0, y0, x1, y1] = q.screen;
      if (x0 < 0 || y0 < 0 || x1 > 256 || y1 > 240 || x1 <= x0 || y1 <= y0) quadBoundsOk = false;
      const [uL, vT, uR, vB] = q.uvQ12_4;
      if (q.flipH && !(uL > uR)) uvFlipOk = false;
      if (!q.flipH && !(uL < uR)) uvFlipOk = false;
      if (q.flipV && !(vT > vB)) uvFlipOk = false;
      if (!q.flipV && !(vT < vB)) uvFlipOk = false;
      // Verify encoded 48-byte vertex block matches screen rect + UV corners.
      const qoff = 2112 + i * 48;
      const v0 = readVertex(bank1Full, qoff);
      const v1 = readVertex(bank1Full, qoff + 8);
      const v2 = readVertex(bank1Full, qoff + 16);
      const v3 = readVertex(bank1Full, qoff + 24);
      const v4 = readVertex(bank1Full, qoff + 32);
      const v5 = readVertex(bank1Full, qoff + 40);
      const xq0 = x0 * 128;
      const xq1 = x1 >= 256 ? 32767 : x1 * 128;
      const yq0 = y0 * 128;
      const yq1 = y1 >= 256 ? 32767 : y1 * 128;
      const expVerts = [
        { x: xq0, y: yq0, u: uL, v: vT },
        { x: xq1, y: yq0, u: uR, v: vT },
        { x: xq1, y: yq1, u: uR, v: vB },
        { x: xq0, y: yq0, u: uL, v: vT },
        { x: xq1, y: yq1, u: uR, v: vB },
        { x: xq0, y: yq1, u: uL, v: vB },
      ];
      if (JSON.stringify([v0, v1, v2, v3, v4, v5]) === JSON.stringify(expVerts)) vertexMatches++;
      // UV cell origin should match manifest cell column/row.
      if (q.cellColumn !== q.cellId % 8 || q.cellRow !== Math.floor(q.cellId / 8)) uvFlipOk = false;
    }
    eq(drawOrderOk, true, 'sprite drawList ordered descending OAM index with consecutive order fields');
    eq(quadBoundsOk, true, 'all sprite quads stay inside 0..255 x 0..239 (no bottom-row spill)');
    eq(vertexMatches, 53, 'all 53 sprite vertex blocks match manifest screen/UV data');
    eq(uvFlipOk, true, 'sprite UV bounds/flip directions consistent with manifest cells');
    eq(m.sprites.oamEntries.filter((s) => s.flipH).map((s) => s.oamIndex).join(','), '28,31,32', 'three horizontally flipped text sprites detected');
    eq(m.sprites.oamEntries.filter((s) => s.flipV).length, 0, 'no vertically flipped sprites in title');
    const drawOams = m.sprites.drawList.map((q) => q.oamIndex);
    eq(drawOams.includes(2), false, 'transparent bank-switch sprite 2 not drawn');
    eq(drawOams.includes(33), false, 'transparent bank-switch sprite 33 not drawn');
    eq(new Set(drawOams).size, 53, '53 unique OAM indices drawn');
    const flippedText = m.sprites.drawList.find((q) => q.oamIndex === 28);
    eq(Boolean(flippedText && flippedText.flipH), true, 'OAM 28 sprite keeps flipH in drawList');
    ok(flippedText && flippedText.uvQ12_4[0] > flippedText.uvQ12_4[2], 'flipped OAM 28 UVs reverse U');

    section('exported layer-to-RGB reconstruction equals reference');
    eq(off.assetReconstruction.mismatchedPixels, 0, 'asset reconstruction has 0 mismatched pixels');
    eq(off.assetReconstruction.maxChannelDelta, 0, 'asset reconstruction max channel delta 0');
    eq(off.assetReconstruction.mismatchBBox, null, 'asset reconstruction mismatch bbox null');
    eq(off.assetReconstruction.actualSha256, TITLE_REFERENCE_SHA256, 'asset reconstruction top-frame SHA equals reference');
    eq(off.assetReconstruction.bottomRowsNonBlack, 0, 'asset reconstruction bottom 16 rows all black');
    eq(off.assetReconstruction.bottomRowsExactBlack, true, 'asset reconstruction bottom rows exact black flag');
    const manifestRound = JSON.parse(JSON.stringify(m));
    const reconCanvas = reconstructFromAssets(parsed, manifestRound);
    eq(reconCanvas.length, 256 * 256 * 3, 'asset reconstruction emits 256x256 RGB');
    eq(off.assetReconstruction.canvasSha256, sha256(reconCanvas), 'asset reconstruction canvas SHA matches recomputed bytes');
    const reconTop = topFrameFromCanvasRgb(reconCanvas);
    const reconCmp = compareRgb(reconTop, dataA.reference.rgb, SCREEN_W, SCREEN_H);
    eq(reconCmp.mismatchedPixels, 0, 'parsed BSROM + JSON manifest -> top frame equals reference (0 mismatches)');
    eq(reconCmp.maxChannelDelta, 0, 'parsed BSROM + JSON manifest reconstruction max delta 0');
    let bottomBad = 0;
    for (let y = 240; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const o = (y * 256 + x) * 3;
        if (reconCanvas[o] || reconCanvas[o + 1] || reconCanvas[o + 2]) bottomBad++;
      }
    }
    eq(bottomBad, 0, 'parsed BSROM + JSON manifest reconstruction bottom rows black');

    section('generated Bscript contents');
    const script = dataA.scriptSource;
    const expectedLines = [
      'oclk(1)',
      'fps16(60)',
      'ramh16(384)',
      'var VBG:u16 = 4096u16',
      'var VSPR:u16 = 4144u16',
      'romb(0)',
      'romb(1)',
      'ipt16(32824u16, VBG, 48u16)',
      'ipt16(2112u16, VSPR, 2544u16)',
      'loc:frame',
      'texpoly(2, VBG, 0u16, 0)',
      'texpoly(106, VSPR, 0u16, 0)',
      'syn()',
      'jmp(to:frame)',
    ];
    for (const line of expectedLines) ok(script.includes(line + '\n') || script.endsWith(line), `script contains line: ${line}`);
    eq((script.match(/texpoly\(/g) || []).length, 2, 'script has exactly 2 TEXPOLY calls');
    eq((script.match(/\bromb\(/g) || []).length, 4, 'script has 4 ROMB calls (2 init + 2 per frame)');
    eq((script.match(/\bipt16\(/g) || []).length, 2, 'script has 2 IPT16 table loads');
    eq((script.match(/\bsyn\(\)/g) || []).length, 1, 'script has one SYN per frame loop');
    eq(script.includes('loc:frame\n'), true, 'script defines frame loop label');
    eq(script.endsWith('\n'), true, 'script ends with LF newline');
    eq(script.includes('\r'), false, 'script uses LF line endings only');
    eq(m.script.sha256, sha256(script), 'manifest script sha matches');
    eq(m.script.bytes, Buffer.byteLength(script, 'utf8'), 'manifest script bytes match');
    eq(m.script.file, 'title.bs', 'manifest script file name');
    eq(m.drawPlan.totalTexPolyCalls, 2, 'drawPlan has 2 TEXPOLY calls');
    eq(m.drawPlan.totalQuads, 54, 'drawPlan total quads 54');
    eq(m.drawPlan.totalTriangles, 108, 'drawPlan total triangles 108');
    eq(m.drawPlan.totalVertexBytes, 48 + 2544, 'drawPlan total vertex bytes 2,592');
    eqJson(m.drawPlan.calls.map((c) => ({ order: c.order, bank: c.bank, texAddr: c.texAddr, triCount: c.triCount, vertexRam: c.vertexRam })), [
      { order: 0, bank: 0, texAddr: 0, triCount: 2, vertexRam: 4096 },
      { order: 1, bank: 1, texAddr: 0, triCount: 106, vertexRam: 4144 },
    ], 'drawPlan call descriptors');
    eq(m.drawPlan.calls[0].vertexTableBankOffset, 32824, 'BG call source table offset 32,824');
    eq(m.drawPlan.calls[1].vertexTableBankOffset, 2112, 'sprite call source table offset 2,112');
    ok(m.drawPlan.ramLayout.end <= m.drawPlan.ramLayout.ramHeightRows * 32, 'RAM layout fits RAMH16 rows');

    section('manifest/results schema + file export + CLI');
    eq(JSON.stringify(m.notes), '[]', 'title manifest has no unresolved notes');
    eq(m.offline.softwareReconstruction.mismatchedPixels, 0, 'manifest offline software reconstruction exact');
    eq(m.offline.assetReconstruction.mismatchedPixels, 0, 'manifest offline asset reconstruction exact');
    const checks = dataA.manifest ? buildOfflineResults({
      data: dataA, outDir: path.join(ROOT, 'punchout-assets', 'proto', 'title'),
      options: { frame: 240, scale: 1, assetsOnly: true, noLive: false, live: false, url: 'http://127.0.0.1:8000/index.html' },
    }) : null;
    eq(checks.schema, SCHEMA_RESULTS, 'results schema');
    eq(checks.version, 1, 'results version 1');
    eq(checks.status, 'assets-only', 'offline results status assets-only');
    eq(checks.mode, 'assets-only', 'offline results mode assets-only');
    eq(checks.live.ran, false, 'offline results live.ran false');
    eq(checks.live.reason, '--assets-only', 'offline results live reason');
    eq(checks.checks.every((c) => c.ok), true, 'all offline checks ok');
    ok(checks.checks.length >= 8, 'offline results include checks array');
    eq(checks.assets.bgBlockBytes, 32824, 'results bgBlockBytes');
    eq(checks.assets.spriteBlockBytes, 2104, 'results spriteBlockBytes');
    eq(checks.assets.spriteAtlasWidth, 64, 'results spriteAtlasWidth');
    eq(checks.assets.spriteAtlasHeight, 64, 'results spriteAtlasHeight');
    eq(checks.assets.totalQuads, 54, 'results totalQuads');
    eq(checks.assets.totalTriangles, 108, 'results totalTriangles');
    eq(checks.assets.totalTexPolyCalls, 2, 'results totalTexPolyCalls');
    eq(checks.assets.bsrom.sha256, m.bsrom.sha256, 'results assets bsrom sha');
    eq(checks.assets.script.sha256, m.script.sha256, 'results assets script sha');
    eq(checks.offline.reference.sha256, TITLE_REFERENCE_SHA256, 'results reference sha');
    eq(checks.offline.softwareReconstruction.mismatchedPixels, 0, 'results software reconstruction exact');
    eq(checks.offline.assetReconstruction.mismatchedPixels, 0, 'results asset reconstruction exact');
    ok(Array.isArray(checks.reproduction) && checks.reproduction.length >= 1, 'results has reproduction commands');

    const noLiveRes = buildOfflineResults({
      data: dataA, outDir: '/tmp/x',
      options: { frame: 240, scale: 1, assetsOnly: false, noLive: true, live: false },
    });
    eq(noLiveRes.live.reason, '--no-live', 'no-live results reason');

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-title-proto-'));
    const written = writeTitleAssets({ outDir: tmpDir, rom, frame: 240 });
    for (const name of ['title.bsrom', 'title.bs', 'manifest.json', 'title-reference.png']) {
      ok(fs.existsSync(path.join(tmpDir, name)), `writeTitleAssets writes ${name}`);
    }
    eq(fs.readFileSync(path.join(tmpDir, 'title.bsrom'), 'utf8'), dataA.bsromText, 'written title.bsrom matches data');
    eq(fs.readFileSync(path.join(tmpDir, 'title.bs'), 'utf8'), dataA.scriptSource, 'written title.bs matches data');
    eq(fs.readFileSync(path.join(tmpDir, 'manifest.json'), 'utf8'), JSON.stringify(dataA.manifest, null, 2) + '\n', 'written manifest matches data');
    const refPng = parsePng(fs.readFileSync(path.join(tmpDir, 'title-reference.png')));
    eq(refPng.width, 256, 'reference PNG width 256');
    eq(refPng.height, 240, 'reference PNG height 240');
    eq(refPng.colorType, 6, 'reference PNG RGBA');

    const cliDir = path.join(tmpDir, 'cli-out');
    const cli = spawnSync(process.execPath, [CLI, '--assets-only', '--out', cliDir], { cwd: ROOT, encoding: 'utf8' });
    eq(cli.status, 0, 'CLI --assets-only exits 0');
    ok(/offline reconstruction mismatches=0/.test(cli.stdout), 'CLI reports zero offline reconstruction mismatches');
    ok(fs.existsSync(path.join(cliDir, 'results.json')), 'CLI writes results.json');
    const cliResults = JSON.parse(fs.readFileSync(path.join(cliDir, 'results.json'), 'utf8'));
    eq(cliResults.schema, SCHEMA_RESULTS, 'CLI results schema');
    eq(cliResults.status, 'assets-only', 'CLI results status assets-only');
    eq(cliResults.live.ran, false, 'CLI --assets-only does not run live');
    eq(cliResults.checks.every((c) => c.ok), true, 'CLI results checks all ok');
    const cliManifest = JSON.parse(fs.readFileSync(path.join(cliDir, 'manifest.json'), 'utf8'));
    eq(JSON.stringify(cliManifest), JSON.stringify(m), 'CLI manifest matches library manifest');
    eq(fs.readFileSync(path.join(cliDir, 'title.bsrom'), 'utf8'), dataA.bsromText, 'CLI title.bsrom byte-identical to library');

    const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
    eq(help.status, 0, 'CLI --help exits 0');
    ok(/--assets-only/.test(help.stdout) && /--no-live/.test(help.stdout) && /--frame/.test(help.stdout) && /--scale/.test(help.stdout), 'CLI help lists expected flags');
    const bad = spawnSync(process.execPath, [CLI, '--bogus'], { cwd: ROOT, encoding: 'utf8' });
    eq(bad.status, 1, 'CLI rejects unknown argument with exit 1');
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`punchout-title-prototype: ${failures.length} FAILURES out of ${checks} checks`);
    for (const f of failures) console.error('  FAIL: ' + f);
    process.exit(1);
  }
  console.log(`punchout-title-prototype: ${checks} checks passed, 0 failed`);
}

function assertPaletteState(m, data) {
  const snap = data.snapshot;
  eqJson(m.ppu.paletteRam, snap.ppu.palette, 'manifest palette RAM equals snapshot palette RAM');
  eqJson(m.ppu.paletteNes, snap.ppu.palette.map((x) => x & 0x3f), 'manifest palette NES indices mask to 0x3f');
  eq(m.ppu.paletteRam.length, 32, 'palette RAM has 32 bytes ($3F00-$3F1F)');
  const hex = m.ppu.paletteRam.map((x) => x.toString(16).padStart(2, '0')).join(' ');
  eq(hex, '0f 0f 0f 0f 0f 0f 02 12 0f 21 1a 3a 0f 30 22 07 00 07 17 0f 00 3a 1a 27 00 0f 0f 0f 00 0f 0f 0f', 'title palette RAM bytes');
  eq(m.ppu.paletteRam[0x00] & 0x3f, 0x0f, 'universal backdrop is NES $0F (black)');
  eq(m.ppu.vramBytes, 2048, 'VRAM dump size 2 KiB');
  eq(m.ppu.vramNonZeroBytes, 2048, 'VRAM has all 2,048 bytes nonzero for title frame');
  eq(m.ppu.oamBytes, 256, 'OAM dump size 256 bytes');
  eq(m.ppu.oamVisibleEntries, 55, 'OAM has 55 entries with Y < 240');
  eq(m.ppu.mirroring, snap.ppu.mirroring, 'manifest mirroring matches snapshot');
  eq(m.ppu.ctrl, snap.ppu.ctrl, 'manifest PPUCTRL matches snapshot');
  eq(m.ppu.mask, snap.ppu.mask, 'manifest PPUMASK matches snapshot');
}

main();
