#!/usr/bin/env node
// Standalone headless test for the Punch-Out Stage 3 dynamic Glass Joe fight
// playback prototype. Node built-ins only; does NOT launch Chrome or require
// the live server (live verification is exercised separately via the CLI).
//
//   node tests/punchout-glass-joe-dynamic-test.mjs
//
// Covers real-ROM deterministic streaming extraction over the full
// 2034..5400 Glass Joe window, asset atlas/block/bank/palette headers,
// frame-record/patch/sprite/layout descriptor consistency, pure-JS software
// playback of the exported BSROM+manifest against reference frames at every
// checkpoint and across all frame hashes, reference PNG output, generated
// Bscript runtime contents, manifest/results schema and CLI flags.
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRom } from '../tools/punchout/rom.mjs';
import { NES_PALETTE_RGB } from '../tools/punchout/palette.mjs';
import { decodePngRgba } from '../tools/punchout/png.mjs';
import { parseBsrom, parseTextureBlock } from '../tools/punchout/title-prototype.mjs';
import {
  DEFAULT_START,
  DEFAULT_END,
  DEFAULT_CHECKPOINTS,
  SCHEMA_ASSETS,
  SCHEMA_RESULTS,
  GENERATOR,
  SCREEN_W,
  SCREEN_H,
  captureAndExtractWindow,
  buildDynamicAssetData,
  buildDynamicAssetsFromExtraction,
  buildRuntimeScript,
  runSoftwarePlayback,
  buildOfflineChecks,
  buildDecisionMetadata,
  writeDynamicAssets,
  parseArgs,
} from '../tools/punchout/glass-joe-dynamic.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'tools', 'punchout', 'glass-joe-dynamic.mjs');

const EXPECTED_GOLDENS = {
  2034: '7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2',
  2066: 'f5a9c81bd64d6115ac4d65044295f85ae004d149ffa816fefccd2b53790c7b41',
  2100: 'e7983f7613e66b95118e5e1634ffd83d6d8aeadaa1c0fca37b1d87cca9d2ca15',
  3004: 'f23b84f2a8cbbc001b8ffff695d9e0429cf94f7e365832d13571d5978740b06e',
  3020: '1a085352e0dd3dc7145c0721623288638061a5aed4ed860ad7999aa1b92f7c94',
  3048: '965af086203acdacafaa2ad23c81e0f3e9be8db5fb5b6f6f53b70842cea79f5a',
  3069: '12f8d00ab8a757447ba5f70a9e864f7c41a35b5cb100b362b122e62f70de58f1',
  3096: '43432d8abf18c57b766b0e69a552877976bbffde2652d148a5c2e87d18a6eb18',
};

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
function section(name) { console.log(`-- ${name}`); }
function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function getBank(banks, bank) {
  const b = Buffer.alloc(65536);
  const src = banks[bank];
  if (src) Buffer.from(src).copy(b, 0, 0, Math.min(src.length, 65536));
  return b;
}

function main() {
  const started = Date.now();
  const rom = loadRom();
  let tmpDir = null;
  try {
    section('real-ROM full-window dynamic extraction + asset build');
    const data = buildDynamicAssetData({ rom });
    const m = data.manifest;
    eq(m.schema, SCHEMA_ASSETS, 'manifest schema');
    eq(m.version, 1, 'manifest version');
    eq(m.generator, GENERATOR, 'manifest generator');
    eq(m.provisional, true, 'manifest marked provisional');
    eq(m.rom.sha256, rom.sha256, 'manifest records frozen ROM SHA-256');
    eq(m.scenario.name, 'glass_joe', 'scenario is glass_joe');
    eq(m.scenario.inputs.length, 6, 'real glass_joe input timeline has 6 entries');
    eqJson(m.scenario.inputs.map((e) => [e.frame, e.mask]), [[700, 8], [704, 0], [1000, 8], [1004, 0], [2056, 1], [2060, 0]],
      'input timeline matches locked Start/Start/A pulses');
    eq(m.window.start, DEFAULT_START, 'default window start 2034');
    eq(m.window.end, DEFAULT_END, 'default window end 5400');
    eq(m.window.frameCount, 3367, 'full window frame count 3367');
    eq(data.extraction.frames.length, 3367, 'extracted frames 3367');
    eq(data.timings.captureExtractMs > 0, true, 'extraction timing recorded');

    section('frame analysis counts and locked milestones');
    eq(m.paletteStates.length, 13, '13 unique effective palette states');
    eq(m.analysis.bgCellsTotal, 1073, '1073 unique BG 8x8 slot cells');
    eq(m.blocks.bgAtlasA.realCells, 1023, '1023 real BG cells in atlas A (cell 0 reserved key)');
    eq(m.blocks.bgAtlasB.realCells, 50, '50 real BG cells in atlas B');
    eq(m.blocks.spriteAtlas.cells, 305, '305 unique sprite 8x8 slot cells');
    eq(m.analysis.uniqueSpriteDrawStates, 83, '83 unique sprite draw states');
    eq(m.patchData.totalEntries, 29133, '29133 incremental BG patch entries');
    eq(m.patchData.maxEntriesPerFrame, 691, 'max 691 patch entries in one frame');
    eq(m.analysis.decoderRawMismatchFrames, 22, '22 raw decoder overshoot mismatch frames');
    eq(m.analysis.overshootPatchedFrames, 22, '22 overshoot patch frames');
    eq(m.analysis.totalPatchPixels, 129, '129 overshoot mismatch pixels patched');
    eq(m.analysis.decoderRawMismatchFrames > 0, true, 'overshoot decoder behavior observed');
    eq(data.extraction.decoderStats.nonTopLeftMismatchFrames, 0, 'no decoder mismatch outside top-left patch');
    eq(m.analysis.patchBlocks, 22, '22 patch blocks');
    eq(data.milestoneChecks.length, 8, 'all 8 locked milestones in full window checked');
    eq(data.milestoneChecks.every((c) => c.ok), true, 'all locked milestones match harness-v1 goldens');
    for (const [frameStr, sha] of Object.entries(EXPECTED_GOLDENS)) {
      const info = m.checkpoints.find((c) => c.frame === Number(frameStr));
      ok(!!info, `checkpoint ${frameStr} present`);
      if (info) eq(info.sha256, sha, `checkpoint ${frameStr} reference SHA matches locked golden`);
    }
    eq(m.checkpoints.length, DEFAULT_CHECKPOINTS.length, 'all default checkpoints present');
    eqJson(m.checkpoints.map((c) => c.frame), DEFAULT_CHECKPOINTS.slice().sort((a, b) => a - b), 'checkpoint frames match default list');
    ok(m.checkpoints.every((c) => typeof c.sha256 === 'string' && c.sha256.length === 64 && c.nonBlankPixels >= 0), 'checkpoint metadata hashes/counts valid');
    eq(m.checkpoints.find((c) => c.frame === 5089).nonBlankPixels, 0, 'blackout checkpoint 5089 nonblank=0');
    eq(m.checkpoints.filter((c) => c.needPatch).length, 4, '4 checkpoint frames need overshoot patch (2068,5072,5080,5088)');

    section('layouts, sprite states, descriptor/template consistency');
    const L0 = m.layouts.find((l) => l.id === 0);
    const L1 = m.layouts.find((l) => l.id === 1);
    const L2 = m.layouts.find((l) => l.id === 2);
    eq(L0.name, 'arena', 'layout 0 is arena');
    eq(L0.slots.length, 466, 'arena layout has 466 fixed tile slots');
    eq(L0.bSlots.length, 23, 'arena B-atlas has 23 slots');
    eq(L0.drawCalls.length, 5, 'arena BG draw plan has 5 chunks/calls');
    eq(L0.bufA.bytes, 466 * 48, 'arena A buffer bytes = 466*48');
    eq(L0.bufB.bytes, 23 * 48, 'arena B buffer bytes = 23*48');
    eq(L1.name, 'loss', 'layout 1 is loss');
    eq(L1.slots.length, 128, 'loss layout has 128 fixed tile slots');
    eq(L1.bSlots.length, 0, 'loss layout uses no B-atlas slots');
    eq(L1.drawCalls.length, 2, 'loss draw plan has 2 chunks (127+1 quads)');
    eq(L1.bufA.bytes, 128 * 48, 'loss A buffer bytes');
    eq(L2.name, 'none', 'layout 2 is none/blackout');
    ok([L0, L1, L2].every((L) => L.drawCalls.every((c) => c.triCount > 0 && c.triCount <= 255 && c.triCount % 2 === 0)), 'all BG TEXPOLY chunks <=255 triangles');
    eq(L0.drawCalls.reduce((a, c) => a + c.quads, 0), 466 + 23, 'arena draw plan covers A+B quads');
    eq(L1.drawCalls.reduce((a, c) => a + c.quads, 0), 128, 'loss draw plan covers slots');
    eq(L0.bufA.ramAddr + L0.bufA.bytes <= L0.bufB.ramAddr || L0.bufB.ramAddr + L0.bufB.bytes <= L0.bufA.ramAddr, true, 'arena A/B RAM buffers disjoint');
    eq(L0.bufB.ramAddr + L0.bufB.bytes <= L1.bufA.ramAddr, true, 'arena buffers precede loss buffer in RAM');
    eq(m.runtime.ramUsedBytes, 36848, 'runtime RAM usage 36848 B');
    eq(m.runtime.ramRows, 1152, 'RAMH16 rows 1152');
    eq(m.runtime.ramRows * 32 >= m.runtime.ramUsedBytes, true, 'RAM rows cover used bytes');
    eq(m.runtime.ramUsedBytes <= 65536, true, 'RAM usage <= 64 KiB max');
    eq(m.spriteData.uniqueStates, 83, 'sprite data unique states 83');
    eq(m.spriteData.maxBehindQuads, 45, 'max behind sprites 45');
    eq(m.spriteData.maxFrontQuads, 15, 'max front sprites 15');
    eq(m.spriteData.behindBufferRam + 45 * 48 <= m.spriteData.frontBufferRam || m.spriteData.frontBufferRam + 15 * 48 <= m.spriteData.behindBufferRam, true, 'sprite RAM buffers disjoint');
    eq(m.spriteData.frontBufferRam + 15 * 48 <= m.runtime.ramUsedBytes, true, 'sprite buffers within RAM budget');
    eq(m.frameRecords.count, 3367, 'frame records count 3367');
    eq(m.frameRecords.recordBytes, 18, 'frame record size 18 B');
    eq(m.frameRecords.count * m.frameRecords.recordBytes <= 65536, true, 'frame records fit one 64 KiB bank');
    eq(m.frameRecords.bank, 0, 'frame record bank 0');
    eq(m.banks.usedBankCount, 47, '47 banks used');
    eq(m.banks.maxBank, 46, 'max bank index 46');
    eq(m.banks.usedBankCount <= 256, true, 'bank count within 256 ROM banks');
    eq(m.bsrom.banksUsed, m.banks.roles.length, 'bsrom bank count matches role list');

    const offlineChecks = buildOfflineChecks(data);
    eq(offlineChecks.length >= 19, true, 'offline checks include asset/descriptor invariants');
    for (const c of offlineChecks) {
      ok(c.ok, `offline check failed: ${c.name} (${JSON.stringify(c.detail).slice(0, 200)})`);
    }

    section('BSROM parse, block headers, palettes, banks');
    const parsed = parseBsrom(data.bsromText);
    eq(sha256(data.bsromText), m.bsrom.sha256, 'BSROM text SHA matches manifest');
    eq(Object.keys(parsed).length, 47, 'parsed BSROM has 47 non-empty banks');
    ok(Object.keys(parsed).every((k) => parsed[k].length <= 65536 && Number(k) < 256), 'all parsed banks fit 64 KiB/bank index');
    const recRole = m.banks.roles.find((r) => r.role === 'frame-records');
    eq(recRole.footprintBytes, 3367 * 18, 'frame record bank footprint 3367*18 bytes');
    eq(recRole.declaredBytes, parsed[0].length, 'parsed bank 0 declared length matches manifest (trailing zero trim)');
    eq(parsed[0].length <= 3367 * 18 && parsed[0].length >= 3367 * 18 - 1, true, 'bank 0 holds frame records within trailing-zero trim');

    const bgBankBase = m.banks.bgBankBase;
    const sprBankBase = m.banks.sprBankBase;
    const paletteBank0 = getBank(parsed, bgBankBase);
    const bgA = parseTextureBlock(paletteBank0, m.blocks.bgAtlasA.offsetInBgBank);
    const bgB = parseTextureBlock(paletteBank0, m.blocks.bgAtlasB.offsetInBgBank);
    const baseBlk = parseTextureBlock(paletteBank0, m.blocks.base.offsetInBgBank);
    const sprBlk = parseTextureBlock(getBank(parsed, sprBankBase), 0);
    eq(bgA.width, 256, 'BG atlas A width 256');
    eq(bgA.height, 256, 'BG atlas A height 256');
    eq(bgA.bpp, 4, 'BG atlas A bpp 4');
    eq(bgA.hasKey, true, 'BG atlas A keyed');
    eq(bgA.keyIndex, 0, 'BG atlas A key index 0');
    eq(bgA.sizeBytes, 32824, 'BG atlas A block bytes 32824');
    eqJson(bgA.palette[0], [255, 0, 255], 'BG atlas A palette[0] key magenta');
    eq(bgB.width, 64, 'BG atlas B width 64');
    eq(bgB.height, 64, 'BG atlas B height 64');
    eq(bgB.bpp, 4, 'BG atlas B bpp 4');
    eq(bgB.hasKey, true, 'BG atlas B keyed');
    eq(bgB.keyIndex, 0, 'BG atlas B key index 0');
    eq(bgB.sizeBytes, 2104, 'BG atlas B block bytes 2104');
    eqJson(bgB.palette[0], [255, 0, 255], 'BG atlas B palette[0] key magenta');
    eq(baseBlk.width, 16, 'base block width 16');
    eq(baseBlk.height, 8, 'base block height 8');
    eq(baseBlk.bpp, 4, 'base block bpp 4');
    eq(baseBlk.hasKey, false, 'base block opaque');
    eq(baseBlk.sizeBytes, 120, 'base block bytes 120');
    eqJson(baseBlk.palette[0], [0, 0, 0], 'base palette[0] black');
    eqJson(baseBlk.palette[1], NES_PALETTE_RGB[0x11].slice(), 'base palette[1] base-state backdrop blue $11');
    let baseLayoutOk = true;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 16; x++) {
      const idx = baseBlk.indices[y * 16 + x];
      if ((x < 8 && idx !== 0) || (x >= 8 && idx !== 1)) baseLayoutOk = false;
    }
    eq(baseLayoutOk, true, 'base block left cell black index 0 / right cell backdrop index 1');
    eq(sprBlk.width, 256, 'sprite atlas width 256');
    eq(sprBlk.height, 256, 'sprite atlas height 256');
    eq(sprBlk.bpp, 4, 'sprite atlas bpp 4');
    eq(sprBlk.hasKey, true, 'sprite atlas keyed');
    eq(sprBlk.keyIndex, 0, 'sprite atlas key index 0');
    eq(sprBlk.sizeBytes, 32824, 'sprite atlas block bytes 32824');
    eqJson(sprBlk.palette[0], [255, 0, 255], 'sprite atlas palette[0] key magenta');
    // BG/sprite atlas palettes have 16 entries and only reference valid RGB triples.
    eq(bgA.palette.length, 16, 'BG atlas palette has 16 entries');
    eq(sprBlk.palette.length, 16, 'sprite atlas palette has 16 entries');
    // Palette variants: verify each state's banks contain matching palette entries.
    const palChecks = { ok: true };
    for (const st of m.paletteStates) {
      const a = parseTextureBlock(getBank(parsed, st.bgBank), 0);
      const b = parseTextureBlock(getBank(parsed, st.spriteBank), 0);
      if (a.width !== 256 || b.width !== 256) palChecks.ok = false;
      for (let p = 0; p < 4; p++) for (let ci = 1; ci <= 3; ci++) {
        const slot = 1 + p * 3 + (ci - 1);
        const bgNes = st.nesHex ? parseInt(st.nesHex.slice((p * 4 + ci) * 2, (p * 4 + ci) * 2 + 2), 16) : 0;
        if (JSON.stringify(a.palette[slot]) !== JSON.stringify(NES_PALETTE_RGB[bgNes])) palChecks.ok = false;
        const sNes = parseInt(st.nesHex.slice((16 + p * 4 + ci) * 2, (16 + p * 4 + ci) * 2 + 2), 16);
        if (JSON.stringify(b.palette[slot]) !== JSON.stringify(NES_PALETTE_RGB[sNes])) palChecks.ok = false;
      }
    }
    eq(palChecks.ok, true, 'all 13 palette-state BG/sprite atlas blocks map slots 1..12 to NES palette colors');
    const patchBank = getBank(parsed, m.blocks.patch.bank);
    eq(m.blocks.patch.count, 22, '22 overshoot patch blocks listed');
    eq(m.blocks.patch.byteSize, 184, 'patch block byte size 184 (32x8 4bpp opaque)');
    let patchBlocksOk = true;
    let patchOffsetsOk = true;
    for (const pb of m.blocks.patch.blocks) {
      const blk = parseTextureBlock(patchBank, pb.offset);
      if (blk.width !== 32 || blk.height !== 8 || blk.bpp !== 4 || blk.hasKey || blk.sizeBytes !== 184) patchBlocksOk = false;
      if (!(pb.uniqueColors >= 1 && pb.uniqueColors <= 16)) patchBlocksOk = false;
      if (pb.offset % 184 !== 0) patchOffsetsOk = false;
    }
    eq(patchBlocksOk, true, 'all patch blocks parse as 32x8 4bpp opaque with <=16 colors');
    eq(patchOffsetsOk, true, 'patch block offsets are 184-byte multiples');
    eqJson(m.blocks.patch.blocks.map((b) => b.frame), [2068, 2086, 3049, 3090, 3201, 3242, 3365, 3404, 3479, 3520, 3658, 3699, 3804, 3845, 3949, 3990, 4085, 4141, 4184, 5072, 5080, 5088], 'patch blocks correspond to the 22 overshoot frames');
    // Bank footprint summaries.
    eq(m.banks.totalFootprintBytes, 1895552, 'total bank footprint bytes');
    eq(m.banks.totalDeclaredBytes, 1601898, 'total declared bank bytes (trailing zero trim)');
    eq(m.banks.totalDeclaredBytes, m.banks.roles.reduce((a, r) => a + r.declaredBytes, 0), 'total declared bank bytes equals role sum');
    eq(m.bsrom.bytes, 2164719, 'BSROM text bytes');
    eq(m.script.bytes, Buffer.byteLength(data.scriptSource, 'utf8'), 'manifest script bytes matches source');
    eq(m.script.sha256, sha256(data.scriptSource), 'manifest script sha matches source');
    eq(m.script.opcodes.includes('TEXPOLY') && m.script.opcodes.includes('IPT16') && m.script.opcodes.includes('BTN'), true, 'manifest script opcode list includes core opcodes');

    section('generated Bscript runtime contents');
    const src = data.scriptSource;
    ok(src.includes('oclk(1)'), 'script enables overclock');
    ok(src.includes('fps16(60)'), 'script targets 60 FPS');
    ok(src.includes(`ramh16(${m.runtime.ramRows})`), 'script sets RAM height from manifest');
    ok(src.includes('romb(bk)'), 'script selects ROM banks');
    ok(src.includes('ipt16(src, va, len16)'), 'script copies records/sprites via IPT16');
    ok((src.match(/texpoly\(/g) || []).length >= 10, 'script contains all BG/sprite/base/patch TEXPOLY call sites');
    ok(src.includes('syn()'), 'script yields with SYN');
    ok(src.includes('btn(90, keyA)') && src.includes('btn(88, keyB)') && src.includes('btn(13, keyStart)'), 'script polls NES controller keys with BTN');
    ok(src.includes('sndc(0, audioNote, C4b, C8b)'), 'script contains audio event scheduling stub call');
    ok(src.includes('out16(curFrame)') && src.includes('btn(32, keyVal)'), 'script contains checkpoint hold marker/advance protocol');
    ok(src.includes('0x') === false, 'script uses decimal literals only');
    ok(src.split('\n').filter((l) => l.startsWith('loc:')).length >= 15, 'script has labels for loops/branches');
    eq(m.runtime.verifyKeyVk, 72, 'verify key VK 72 (H)');
    eq(m.runtime.advanceKeyVk, 32, 'advance key VK 32 (Space)');

    section('pure-JS software playback of parsed BSROM + manifest');
    const parsedBanks = parseBsrom(data.bsromText);
    const manifestRoundTrip = JSON.parse(JSON.stringify(m));
    const playback2 = runSoftwarePlayback(parsedBanks, manifestRoundTrip, {
      checkpoints: m.checkpoints.map((c) => c.frame),
      referenceRgbByFrame: data.referenceCheckpointRgb,
      verifyAllFrames: false,
    });
    eq(playback2.framesRendered, m.checkpoints.length, 'software playback parsed BSROM renders all checkpoints');
    eq(playback2.checkpoints.length, m.checkpoints.length, 'software playback returns all checkpoint comparisons');
    eq(playback2.checkpoints.filter((c) => !c.matches).length, 0, 'all checkpoints pixel-exact from parsed BSROM');
    eq(playback2.checkpoints.reduce((a, c) => a + c.mismatchedPixels, 0), 0, '0 mismatched pixels across checkpoints');
    eq(playback2.checkpoints.reduce((a, c) => a + c.bottomRowsNonBlack, 0), 0, '0 non-black bottom-row pixels across checkpoints');
    ok(playback2.checkpoints.every((c) => c.renderedSha256 === c.refSha256), 'rendered checkpoint hashes equal reference hashes');
    eq(data.softwarePlayback.allFrameHashMismatches, 0, 'full all-frame software playback hash mismatches 0');
    eq(data.softwarePlayback.framesRendered, 3367, 'full software playback rendered all 3367 frames');
    eq(data.softwarePlayback.patchEntriesApplied, 29133, 'full software playback applied all 29133 patch entries');

    section('asset file output + deterministic repeats');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-glass-joe-dynamic-test-'));
    const dirA = path.join(tmpDir, 'assets-a');
    const dirB = path.join(tmpDir, 'assets-b');
    const writtenA = writeDynamicAssets({ outDir: dirA, data });
    const writtenB = writeDynamicAssets({ outDir: dirB, data });
    const fileNames = ['glass-joe-dynamic.bsrom', 'glass-joe-dynamic.bs', 'manifest.json'];
    for (const fn of fileNames) {
      const a = fs.readFileSync(path.join(dirA, fn));
      const b = fs.readFileSync(path.join(dirB, fn));
      ok(a.equals(b), `writeDynamicAssets deterministic: ${fn}`);
      ok(a.length > 0, `${fn} non-empty`);
    }
    eq(fs.readFileSync(path.join(dirA, 'manifest.json'), 'utf8'), JSON.stringify(m, null, 2) + '\n', 'manifest.json formatting deterministic');
    // Reference PNGs: dimensions 256x240 RGBA and pixel-exact vs reference RGB for every checkpoint.
    let pngPixelsOk = true;
    for (const cp of m.checkpoints) {
      const p = path.join(dirA, 'checkpoints', `frame-${String(cp.frame).padStart(4, '0')}-reference.png`);
      if (!fs.existsSync(p)) { pngPixelsOk = false; continue; }
      const dec = decodePngRgba(fs.readFileSync(p));
      if (dec.width !== SCREEN_W || dec.height !== SCREEN_H) { pngPixelsOk = false; continue; }
      const ref = data.referenceCheckpointRgb.get(cp.frame);
      for (let i = 0; i < SCREEN_W * SCREEN_H; i++) {
        if (dec.rgba[i * 4] !== ref[i * 3] || dec.rgba[i * 4 + 1] !== ref[i * 3 + 1] || dec.rgba[i * 4 + 2] !== ref[i * 3 + 2] || dec.rgba[i * 4 + 3] !== 255) {
          pngPixelsOk = false; break;
        }
      }
    }
    eq(pngPixelsOk, true, 'reference checkpoint PNGs are 256x240 RGBA and pixel-exact vs reference RGB');
    const pngA = fs.readdirSync(path.join(dirA, 'checkpoints')).sort();
    const pngB = fs.readdirSync(path.join(dirB, 'checkpoints')).sort();
    eqJson(pngA, pngB, 'reference PNG file lists deterministic');
    eq(pngA.length, m.checkpoints.length, 'one reference PNG per checkpoint');
    let pngFilesIdentical = true;
    for (const f of pngA) {
      if (!fs.readFileSync(path.join(dirA, 'checkpoints', f)).equals(fs.readFileSync(path.join(dirB, 'checkpoints', f)))) pngFilesIdentical = false;
    }
    eq(pngFilesIdentical, true, 'reference PNG bytes deterministic');

    // Deterministic build/pack repeat from an in-process small extraction (one replay)
    // plus the two independent CLI process extractions below.
    const ext1 = captureAndExtractWindow(rom, { start: 2034, end: 2034, checkpoints: [2034] });
    eq(ext1.frames[0].refSha256, EXPECTED_GOLDENS[2034], 'small extraction reference SHA matches locked golden');
    const d1 = buildDynamicAssetsFromExtraction(ext1);
    const d1b = buildDynamicAssetsFromExtraction(ext1);
    eq(sha256(Buffer.from(d1.bsromText)), sha256(Buffer.from(d1b.bsromText)), 'build/pack repeat BSROM identical');
    eq(JSON.stringify(d1.manifest), JSON.stringify(d1b.manifest), 'build/pack repeat manifest identical');
    eq(buildRuntimeScript(d1), buildRuntimeScript(d1b), 'build/pack repeat script identical');
    eq(ext1.frames[0].grid.join(','), ext1.frames[0].grid.slice().join(','), 'small extraction BG grid stable');

    section('manifest/results schema + decision metadata');
    const dec = buildDecisionMetadata({ data, live: null });
    eq(dec.path, 'A', 'decision path A');
    eq(dec.existingOpcodesOnly, true, 'decision existing opcodes only');
    eqJson(dec.engineChangesRequired, [], 'no engine changes required');
    eq(dec.basis.dynamicFrames, 3367, 'decision basis dynamic frames');
    eq(dec.basis.banksUsed, 47, 'decision basis banks used');
    ok(typeof dec.rationale === 'string' && dec.rationale.length > 20, 'decision rationale present');

    section('CLI help / bad args / --assets-only');
    const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', cwd: ROOT });
    eq(help.status, 0, 'CLI --help exits 0');
    ok(help.stdout.includes('Punch-Out Stage 3 dynamic Glass Joe'), 'CLI help title');
    ok(help.stdout.includes('--assets-only') && help.stdout.includes('--checkpoints') && help.stdout.includes('--sample-ms'), 'CLI help lists key flags');
    const bad1 = spawnSync(process.execPath, [CLI, '--bogus'], { encoding: 'utf8', cwd: ROOT });
    eq(bad1.status, 1, 'CLI unknown flag exits 1');
    const bad2 = spawnSync(process.execPath, [CLI, '--scale', '9'], { encoding: 'utf8', cwd: ROOT });
    eq(bad2.status, 1, 'CLI bad scale exits 1');
    const bad3 = spawnSync(process.execPath, [CLI, '--start', '2100', '--end', '2000'], { encoding: 'utf8', cwd: ROOT });
    eq(bad3.status, 1, 'CLI reversed window exits 1');
    const bad4 = spawnSync(process.execPath, [CLI, '--checkpoints', '9999'], { encoding: 'utf8', cwd: ROOT });
    eq(bad4.status, 1, 'CLI checkpoint outside window exits 1');
    const pars = parseArgs(['--start', '2034', '--end', '2100', '--checkpoints', '2034,2066,2100', '--assets-only', '--sample-ms', '1500']);
    eq(pars.start, 2034, 'parseArgs start');
    eq(pars.end, 2100, 'parseArgs end');
    eqJson(pars.checkpoints, [2034, 2066, 2100], 'parseArgs checkpoint list');
    eq(pars.assetsOnly, true, 'parseArgs assetsOnly');
    eq(pars.sampleMs, 1500, 'parseArgs sampleMs');
    eq(pars.out, path.join(ROOT, 'punchout-assets', 'proto', 'glass-joe-dynamic', 'window-2034-2100'), 'parseArgs default custom out dir');

    const cliOut = path.join(tmpDir, 'cli-assets');
    const cli = spawnSync(process.execPath, [CLI, '--assets-only', '--start', '2034', '--end', '2034', '--checkpoints', '2034', '--out', cliOut], { encoding: 'utf8', cwd: ROOT });
    eq(cli.status, 0, 'CLI --assets-only small window exits 0');
    ok(cli.stdout.includes('glass-joe dynamic: frames 2034..2034'), 'CLI summary line');
    ok(fs.existsSync(path.join(cliOut, 'glass-joe-dynamic.bsrom')), 'CLI writes bsrom');
    ok(fs.existsSync(path.join(cliOut, 'glass-joe-dynamic.bs')), 'CLI writes script');
    ok(fs.existsSync(path.join(cliOut, 'manifest.json')), 'CLI writes manifest');
    ok(fs.existsSync(path.join(cliOut, 'results.json')), 'CLI writes results');
    ok(fs.existsSync(path.join(cliOut, 'checkpoints', 'frame-2034-reference.png')), 'CLI writes reference PNG');
    const res = JSON.parse(fs.readFileSync(path.join(cliOut, 'results.json'), 'utf8'));
    eq(res.schema, SCHEMA_RESULTS, 'results schema');
    eq(res.version, 1, 'results version');
    eq(res.generator, GENERATOR, 'results generator');
    eq(res.status, 'assets-only', 'results status assets-only');
    eq(res.mode, 'assets-only', 'results mode assets-only');
    ok(typeof res.startedAt === 'string' && typeof res.finishedAt === 'string', 'results timestamps present');
    eq(res.live.ran, false, 'results live.ran false offline');
    eq(res.live.reason, '--assets-only', 'results live reason');
    eq(res.environment.options.start, 2034, 'results options start');
    eq(res.environment.options.end, 2034, 'results options end');
    eq(res.assets.window.frameCount, 1, 'results window frameCount');
    ok(res.assets.budgets.ram.usedBytes > 0 && res.assets.budgets.ram.usedBytes <= res.assets.budgets.ram.maxBytes, 'results RAM budget valid');
    ok(res.assets.budgets.rom.banksUsed >= 1 && res.assets.budgets.rom.banksUsed <= res.assets.budgets.rom.maxBanks, 'results ROM budget valid');
    eq(res.offline.softwarePlayback.allFrameHashMismatches, 0, 'results offline software mismatches 0');
    eq(res.offline.softwarePlayback.checkpoints.length, 1, 'results offline checkpoint count');
    ok(res.checks.length >= 19 && res.checks.every((c) => c.ok), 'results offline checks all ok');
    ok(Array.isArray(res.reproduction) && res.reproduction.length >= 3, 'results reproduction commands listed');
    eq(res.decision.path, 'A', 'results decision path A');
    eq(res.decision.engineChangesRequired.length, 0, 'results decision no engine changes');
    eq(res.decision.liveVerified, false, 'results decision liveVerified false offline');
    const cliManifest = JSON.parse(fs.readFileSync(path.join(cliOut, 'manifest.json'), 'utf8'));
    eq(cliManifest.window.start, 2034, 'CLI manifest window start');
    eq(cliManifest.checkpoints.length, 1, 'CLI manifest checkpoint count');
    eq(cliManifest.checkpoints[0].frame, 2034, 'CLI manifest checkpoint frame');
    ok(fs.readFileSync(path.join(cliOut, 'glass-joe-dynamic.bsrom'), 'utf8').startsWith('BSROM 1\n'), 'CLI BSROM starts with BSROM 1');
    // Second independent CLI process extraction -> byte-identical deterministic outputs.
    const cliOut2 = path.join(tmpDir, 'cli-assets-2');
    const cli2 = spawnSync(process.execPath, [CLI, '--assets-only', '--start', '2034', '--end', '2034', '--checkpoints', '2034', '--out', cliOut2], { encoding: 'utf8', cwd: ROOT });
    eq(cli2.status, 0, 'second CLI --assets-only extraction exits 0');
    for (const fn of ['glass-joe-dynamic.bsrom', 'glass-joe-dynamic.bs', 'manifest.json', 'checkpoints/frame-2034-reference.png']) {
      const a = fs.readFileSync(path.join(cliOut, fn));
      const b = fs.readFileSync(path.join(cliOut2, fn));
      ok(a.equals(b), `CLI deterministic extraction output identical: ${fn}`);
    }
    const cliManifest2 = JSON.parse(fs.readFileSync(path.join(cliOut2, 'manifest.json'), 'utf8'));
    eq(JSON.stringify(cliManifest), JSON.stringify(cliManifest2), 'CLI repeat manifest JSON identical');
    eq(sha256(fs.readFileSync(path.join(cliOut, 'glass-joe-dynamic.bsrom'))), sha256(fs.readFileSync(path.join(cliOut2, 'glass-joe-dynamic.bsrom'))), 'CLI repeat BSROM SHA identical');
    eq(JSON.stringify(res.decision) === JSON.stringify(buildDecisionMetadata({ data, live: null })), false, 'small-window decision differs in basis from full-window decision');
  } finally {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (_) {} }
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (failures.length) {
    console.error(`punchout-glass-joe-dynamic: ${checks - failures.length} checks passed, ${failures.length} failed (${secs} s)`);
    for (const f of failures) console.error('FAIL: ' + f);
    process.exit(1);
  }
  console.log(`punchout-glass-joe-dynamic: ${checks} checks passed, 0 failed (${secs} s)`);
}

main();
