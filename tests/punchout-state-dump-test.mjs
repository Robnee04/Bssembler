#!/usr/bin/env node
// Stage 2 dynamic state-dump + decoded-table tests (Punch-Out!! Rev 1).
//
// Standalone ESM (Node built-ins only):
//   node tests/punchout-state-dump-test.mjs
//
// Covers the reusable state-dump CLI/library, deterministic boot/title frame
// invariants, palette fade timing, MMC2 CHR latch activity, Start->scene0
// dynamic scene-record/parameter/palette binding, and the decoded ROM tables
// (bank 2 records, $A0D1 tuples, bank 9 scene records, $A10D progression,
// $C113 scripts, CHR bank 0 font / visible title text).
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadRom, DEFAULT_ROM_PATH } from '../tools/punchout/rom.mjs';
import { NES } from '../tools/punchout/refnes/nes.mjs';
import {
  dumpState,
  formatDumpText,
  captureFrameDumps,
  nesFromState,
  decodeOam,
  decodeNametables,
  parseRamRanges,
  STATE_DUMP_SCHEMA,
  STATE_DUMP_GENERATOR,
} from '../tools/punchout/state-dump.mjs';
import * as dyn from '../tools/punchout/dynamic-tables.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DYNAMIC_OUT_ROOT = path.join(ROOT, 'punchout-assets', 'analysis', 'dynamic');

const TITLE_HASH = 'f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01';
const BLACK_HASH = 'dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401';
const BOOT_BACKDROP_HASH = '2606ff96755273f782df9644de0f873c0f554bc53f04ab1f5246a87e738526c4';
const MENU_TITLE_HASH = 'ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def';
const SCENE0_FRAME_HASH = 'e256e5b0b705ac20f5d33cb485228cc0b39d759a5296e07c30ccf279f0765eec';

const TITLE_PALETTE = [
  15, 15, 15, 15, 15, 15, 2, 18, 15, 33, 26, 58, 15, 48, 34, 7,
  15, 7, 23, 15, 15, 58, 26, 39, 15, 15, 15, 15, 15, 15, 15, 15,
];
const MENU_PALETTE = [
  15, 33, 15, 15, 15, 58, 15, 15, 15, 54, 48, 15, 15, 39, 22, 18,
  15, 15, 15, 15, 15, 22, 48, 15, 15, 15, 15, 15, 15, 15, 15, 15,
];
const SCENE0_PALETTE = [
  15, 48, 42, 7, 15, 42, 48, 54, 15, 39, 15, 15, 15, 48, 18, 53,
  15, 22, 15, 48, 15, 39, 15, 7, 15, 22, 15, 15, 15, 23, 15, 7,
];
const TITLE_SHADOW = TITLE_PALETTE.map((v) => (v === 15 ? 143 : v));

let checks = 0;
const failures = [];

function fmt(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean' || v == null) return String(v);
  return JSON.stringify(v);
}
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) failures.push(`${msg} (expected ${fmt(expected)}, got ${fmt(actual)})`);
}
function eqJson(actual, expected, msg) {
  eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}
function section(name) {
  console.log(`-- ${name}`);
}

function checkTitlePaletteInvariants(dump208) {
  eqJson(dump208.ppu.palette.nesIndices, TITLE_PALETTE, 'title palette $3F00-$3F1F NES indices');
  eqJson(dump208.keyRam.palette.shadowValues, TITLE_SHADOW, 'title palette shadow $0480-$049F');
  ok(dump208.ppu.palette.shadow.matchesPpuMirrored, 'title shadow matches PPU palette (mirror-aware)');
  eq(dump208.keyRam.palette.pending$04A0, 0, 'title $04A0 palette pending cleared');
  eq(dump208.ppu.palette.ppu[0].nes, 15, 'title backdrop $3F00 = $0F');
}

function testDecoders(rom) {
  section('decoded ROM tables / font / $C113');

  // $A0D1 tuples: 14 initial + 5 holes + 10 later + $FFFF terminator.
  const tuples = dyn.decodeA0D1Tuples(rom);
  eq(tuples.validCount, 24, '$A0D1 valid tuple count');
  eq(tuples.terminatorIndex, 29, '$A0D1 terminator index');
  eqJson(tuples.holes, [14, 15, 16, 17, 18], '$A0D1 hole indices');
  eqJson(
    tuples.entries[0],
    { index: 0, tupleAddress: 0xa0d1, bank: 0, recordOffset: 0, recordIndex: 0, valid: true, hole: false },
    '$A0D1 tuple 0',
  );
  eqJson(tuples.entries[1], { index: 1, tupleAddress: 0xa0d3, bank: 2, recordOffset: 0, recordIndex: 0, valid: true, hole: false }, '$A0D1 tuple 1 (bank2 rec0)');
  eqJson(tuples.entries[5], { index: 5, tupleAddress: 0xa0db, bank: 2, recordOffset: 0x10, recordIndex: 1, valid: true, hole: false }, '$A0D1 tuple 5 (bank2 rec1)');
  eqJson(tuples.entries[13], { index: 13, tupleAddress: 0xa0eb, bank: 5, recordOffset: 0x40, recordIndex: 4, valid: true, hole: false }, '$A0D1 tuple 13');
  eqJson(tuples.entries[19], { index: 19, tupleAddress: 0xa0f7, bank: 3, recordOffset: 0, recordIndex: 0, valid: true, hole: false }, '$A0D1 tuple 19 ($01=$13)');
  eqJson(tuples.entries[28], { index: 28, tupleAddress: 0xa109, bank: 5, recordOffset: 0x40, recordIndex: 4, valid: true, hole: false }, '$A0D1 tuple 28');

  // Bank 2 $8000 16-byte record table.
  const bank2 = dyn.decodeBank2Table(rom);
  eq(bank2.records.length, 5, 'bank 2 record count');
  eqJson(bank2.records[0].words, [0x8020, 0x89cd, 0x8a01, 0x9223, 0, 0, 0, 0x9263], 'bank 2 record 0 words');
  eqJson(bank2.records[1].words, [0x8026, 0x8a05, 0x8a39, 0x9243, 0, 0, 0, 0x93c9], 'bank 2 record 1 words');
  eq(bank2.records[0].paramBlockPointer, 0x9263, 'bank 2 rec0 param pointer');
  eq(bank2.records[1].paramBlockPointer, 0x93c9, 'bank 2 rec1 param pointer');
  eqJson(bank2.records[2].words, [0x802c, 0x8074, 0x8078, 0x81e6, 0x8234, 0x8238, 0x80bb, 0x80bb], 'bank 2 record 2 words');
  ok(bank2.records[4].words.every((w) => w >= 0x8000 && w < 0xa000), 'bank 2 record 4 words are bank2 pointers');

  // Bank 9 17 scene/opponent descriptor records.
  const scenes = dyn.decodeBank9SceneRecords(rom);
  eq(scenes.recordCount, 17, 'bank 9 scene record count');
  const rec0 = scenes.records[0];
  eq(rec0.pointer, 0x8c5e, 'scene record 0 pointer');
  eq(rec0.hex, '888cfd8c0001090900017d8c7d8c0605', 'scene record 0 bytes');
  eq(rec0.fields.scriptTablePtr, 0x8c88, 'scene record 0 script table pointer');
  eq(rec0.fields.spriteTablePtr, 0x8cfd, 'scene record 0 secondary pointer');
  eq(rec0.fields.palettePtr, 0x8c7d, 'scene record 0 palette pointer');
  eq(rec0.fields.chrUpperBank, 6, 'scene record 0 upper CHR bank');
  eq(rec0.fields.chrLowerBank, 5, 'scene record 0 lower CHR bank');
  eq(rec0.oamInitPointer, 0x8c70, 'scene record 0 OAM init pointer');
  // Variant records share pointers/palette/CHR banks with base records but flip byte7.
  for (const [variant, base] of [[11, 4], [12, 5], [13, 6], [14, 8], [15, 10], [16, 1]]) {
    const a = scenes.records[variant];
    const b = scenes.records[base];
    eq(a.fields.scriptTablePtr, b.fields.scriptTablePtr, `scene rec ${variant} script ptr matches rec ${base}`);
    eq(a.fields.spriteTablePtr, b.fields.spriteTablePtr, `scene rec ${variant} secondary ptr matches rec ${base}`);
    eq(a.fields.palettePtr, b.fields.palettePtr, `scene rec ${variant} palette ptr matches rec ${base}`);
    eq(a.fields.chrUpperBank, b.fields.chrUpperBank, `scene rec ${variant} upper CHR matches rec ${base}`);
    eq(a.fields.chrLowerBank, b.fields.chrLowerBank, `scene rec ${variant} lower CHR matches rec ${base}`);
    ok(a.fields.bytes6_7[1] !== b.fields.bytes6_7[1], `scene rec ${variant} byte7 differs from rec ${base}`);
  }
  eq(scenes.records[16].fields.bytes6_7[1], 4, 'scene rec16 byte7 = 4');
  eq(scenes.records[1].fields.bytes6_7[1], 3, 'scene rec1 byte7 = 3');

  // $A10D progression records.
  const prog = dyn.decodeProgressRecords(rom);
  eq(prog.records.length, 14, '$A10D record count');
  eq(prog.terminatorIndex, 14, '$A10D terminator index');
  eqJson([prog.records[0].byte0, prog.records[0].byte1, prog.records[0].flagByte, prog.records[0].byte3], [1, 0, 0x81, 0], '$A10D record 0');
  eqJson([prog.records[2].byte0, prog.records[2].byte1, prog.records[2].flagByte, prog.records[2].byte3], [3, 1, 0, 0], '$A10D record 2');
  eqJson([prog.records[13].byte0, prog.records[13].byte1, prog.records[13].flagByte, prog.records[13].byte3], [14, 14, 0, 0], '$A10D record 13');

  eqJson(dyn.decodeA185Table(rom).values, [0, 3, 7, 12, 20, 13, 0, 0x80], '$A185 scene/mode index table');
  eqJson(dyn.decodeA18DTable(rom).values, [50, 49, 48, 35, 34, 33, 32, 21, 20, 19, 18, 17, 16, 0], '$A18D record byte table');

  // $C113 script + stream decode (bank 9 top title text and bank 12 menu title text).
  const script9 = dyn.decodeC113Script(rom, 9, 2);
  eq(script9.scriptPointer, 0x8031, 'bank9 C113 script 2 pointer');
  eq(script9.ppuAddr, 0x220e, 'bank9 C113 script 2 PPU address');
  eq(script9.entries.length, 1, 'bank9 C113 script 2 entry count');
  eq(script9.entries[0].pointer, 0x818b, 'bank9 C113 script 2 stream pointer');
  const stream9 = dyn.decodeC113Stream(rom, 9, 0x818b);
  ok(stream9.ops.some((o) => o.type === 'literal-copy' && dyn.decodeTileText(o.bytes).includes('MIKE IS WAITING')), 'bank9 title stream literal contains MIKE IS WAITING');
  const stream9b = dyn.decodeC113Stream(rom, 9, 0x81e2);
  ok(stream9b.ops.some((o) => o.type === 'literal-copy' && dyn.decodeTileText(o.bytes).includes('E!!')), 'bank9 script3 stream continues CHALLENGE!!');

  const script12a = dyn.decodeC113Script(rom, 12, 0x23);
  eq(script12a.scriptPointer, 0x81ab, 'bank12 C113 script $23 pointer');
  eq(script12a.ppuAddr, 0x2060, 'bank12 C113 script $23 PPU address');
  eq(script12a.entries[0].pointer, 0x8871, 'bank12 script $23 stream pointer');
  const stream12a = dyn.decodeC113Stream(rom, 12, 0x8871);
  ok(stream12a.ops.some((o) => o.type === 'literal-copy' && dyn.decodeTileText(o.bytes).trim() === "MIKE TYSON'S"), 'bank12 stream contains MIKE TYSON\'S');
  const stream12b = dyn.decodeC113Stream(rom, 12, 0x8910);
  const text12b = stream12b.ops.filter((o) => o.type === 'literal-copy').map((o) => dyn.decodeTileText(o.bytes)).join('');
  ok(text12b.includes('NEW') && text12b.includes('CONTINUE'), 'bank12 stream contains NEW and CONTINUE');

  // Font mapping basics.
  eq(dyn.fontTileToChar(0x0b), 'A', 'font tile $0B = A');
  eq(dyn.fontTileToChar(0x24), 'Z', 'font tile $24 = Z');
  eq(dyn.fontTileToChar(0x01), '0', 'font tile $01 = 0');
  eq(dyn.fontTileToChar(0x27), '!', 'font tile $27 = !');
  eq(dyn.fontTileToChar(0x26), "'", 'font tile $26 = apostrophe');
  eq(dyn.fontTileToChar(0xff), ' ', 'font tile $FF = space');
  eq(dyn.fontTileToChar(0xfd), '', 'font tile $FD = blank/latch marker');
  eq(dyn.decodeTileText([0x17, 0x13, 0x15, 0x0f, 0xff, 0x13, 0x1d]), 'MIKE IS', 'decodeTileText basic');
}

function testSyntheticHelpers() {
  section('state-dump synthetic helpers');
  const oam = new Uint8Array(256);
  // sprite 0: Y=$10, tile=$11, attr=$E3 (flipV|flipH|priority|palette3), X=$20
  oam[0] = 0x10; oam[1] = 0x11; oam[2] = 0xe3; oam[3] = 0x20;
  // sprite 1: Y=$EF (off-screen), tile=$22, attr=$00, X=$30
  oam[4] = 0xef; oam[5] = 0x22; oam[6] = 0x00; oam[7] = 0x30;
  const sprites = decodeOam(oam);
  eq(sprites.length, 64, 'decodeOam returns 64 sprites');
  eq(sprites[0].palette, 3, 'decodeOam palette bits');
  eq(sprites[0].priority, true, 'decodeOam priority bit');
  eq(sprites[0].flipH, true, 'decodeOam flipH bit');
  eq(sprites[0].flipV, true, 'decodeOam flipV bit');
  eq(sprites[0].inRange, true, 'decodeOam inRange for Y=$10');
  eq(sprites[0].screenY, 0x11, 'decodeOam screenY = Y+1');
  eq(sprites[1].inRange, false, 'decodeOam hides Y=$EF');

  const fakePpu = {
    vram: new Uint8Array(0x800),
    mirroring: 'vertical',
  };
  fakePpu.vram[0] = 0x11;
  fakePpu.vram[0x400] = 0x22;
  fakePpu.vram[0x3c0] = 0x33;
  fakePpu.vram[0x7c0] = 0x44;
  const nts = decodeNametables(fakePpu);
  eq(nts.screens[0].ciramOffset, 0, 'vertical mirroring screen0 ciram');
  eq(nts.screens[1].ciramOffset, 0x400, 'vertical mirroring screen1 ciram');
  eq(nts.screens[2].ciramOffset, 0, 'vertical mirroring screen2 mirrors screen0');
  eq(nts.screens[3].ciramOffset, 0x400, 'vertical mirroring screen3 mirrors screen1');
  eq(nts.screens[0].tiles[0], 0x11, 'screen0 tile0');
  eq(nts.screens[1].tiles[0], 0x22, 'screen1 tile0');
  eq(nts.screens[0].attr[0], 0x33, 'screen0 attr0');
  eq(nts.screens[1].attr[0], 0x44, 'screen1 attr0');
  fakePpu.mirroring = 'horizontal';
  const ntsH = decodeNametables(fakePpu);
  eq(ntsH.screens[1].ciramOffset, 0, 'horizontal mirroring screen1 mirrors screen0');
  eq(ntsH.screens[2].ciramOffset, 0x400, 'horizontal mirroring screen2 ciram 0x400');

  const ranges = parseRamRanges('0000-07FF,06E0-06EF');
  eq(ranges.length, 2, 'parseRamRanges count');
  eq(ranges[0].start, 0, 'parseRamRanges range0 start');
  eq(ranges[0].end, 0x7ff, 'parseRamRanges range0 end');
  eq(ranges[1].name, '06E0-06EF', 'parseRamRanges range1 name');
  let threw = false;
  try { parseRamRanges('0800-0900'); } catch { threw = true; }
  ok(threw, 'parseRamRanges rejects out-of-RAM range');
}

function testRealRomMainRun(rom) {
  section('real ROM boot/title/fade/menu capture');
  const targetFrames = [0, 1, 4, 5, 208, 240, 589, 596, 597, 605, 613, 621, 642];
  const dumps = captureFrameDumps(rom, targetFrames);
  const byFrame = new Map(dumps.map((d) => [d.frame, d]));
  const d0 = byFrame.get(0);
  const d1 = byFrame.get(1);
  const d4 = byFrame.get(4);
  const d5 = byFrame.get(5);
  const d208 = byFrame.get(208);
  const d240 = byFrame.get(240);
  const d589 = byFrame.get(589);
  const d596 = byFrame.get(596);
  const d597 = byFrame.get(597);
  const d605 = byFrame.get(605);
  const d613 = byFrame.get(613);
  const d621 = byFrame.get(621);
  const d642 = byFrame.get(642);

  eq(d208.schema, STATE_DUMP_SCHEMA, 'dump schema');
  eq(d208.generator, STATE_DUMP_GENERATOR, 'dump generator');
  eq(d208.rom.sha256, 'e1e7ea03309e370240e90ad80815b484e1c537107d8620e2479f8169cf237c8f', 'dump ROM sha256');
  eq(d208.frame, 208, 'dump frame field');

  eq(d0.frameMetrics.sha256, BOOT_BACKDROP_HASH, 'frame 0 backdrop hash');
  eq(d0.frameMetrics.nonBlankPixels, 61440, 'frame 0 backdrop all nonblank');
  eq(d1.frameMetrics.sha256, BOOT_BACKDROP_HASH, 'frame 1 backdrop hash');
  eq(d4.frameMetrics.sha256, 'd66dd3902199503b50caadd8c1bd22bca85d708b3cc6d086cccf3e7388c1653b', 'frame 4 transient hash');
  eq(d5.frameMetrics.sha256, BLACK_HASH, 'frame 5 black hash');
  eq(d5.frameMetrics.nonBlankPixels, 0, 'frame 5 black nonblank');
  ok(d5.mmc2.prgBank === 6 && d5.cpu.pcHex === '$90AF', 'frame 5 inside bank 6 $9000 DMC boot routine');
  eq(d5.keyRam.flow.nmiMode$1D, 2, 'frame 5 empty NMI mode 2');
  eq(d5.keyRam.flow.frameCounter$1E, 1, 'frame 5 global frame counter 1');
  eq(d208.cpu.instructions > 100000, true, 'frame 208 CPU instructions executed');

  // Title frame 208 / 240 invariants.
  eq(d208.frameMetrics.sha256, TITLE_HASH, 'title frame 208 hash');
  eq(d208.frameMetrics.nonBlankPixels, 49286, 'title frame 208 nonblank pixels');
  eq(d208.frameMetrics.indexedUniqueColors, 10, 'title frame 208 unique indexed colors');
  eq(d240.frameMetrics.sha256, TITLE_HASH, 'title frame 240 hash stable');
  eq(d240.frameMetrics.nonBlankPixels, 49286, 'title frame 240 nonblank pixels');
  checkTitlePaletteInvariants(d208);
  eq(d208.ppu.ctrl, 0x90, 'title PPUCTRL');
  eq(d208.ppu.mask, 0x1e, 'title PPUMASK');
  eq(d208.ppu.ctrlFlags.bgPatternTable, 0x1000, 'title BG pattern table $1000');
  eq(d208.ppu.ctrlFlags.spritePatternTable, 0x0000, 'title sprite pattern table $0000');
  eq(d208.ppu.scroll.t.coarseX, 9, 'title scroll coarse X');
  eq(d208.ppu.scroll.t.scrollX, 72, 'title scroll X pixels');
  eq(d208.ppu.mirroring, 'vertical', 'title mirroring vertical');
  eq(d208.ppu.nametables.vramSha256, '4ac3ecef652074b243d44972df89ae2eb079f411a85ce1996b1870105b13a385', 'title VRAM sha256');
  eq(d208.ppu.nametables.screens[0].tileSha256, '4cd9ab6501a6863cd269ce81dbb423d7826844b2a76560976babf0746930a49a', 'title screen0 tile hash');
  eq(d208.ppu.nametables.screens[1].tileSha256, 'c35f00959c8c453a1b5638fcbd1a13326253d13283bc46a7b4e53691f2c0a15c', 'title screen1 tile hash');
  eq(d208.ppu.nametables.screens[0].uniqueTileCount, 62, 'title screen0 unique tile count');
  eq(d208.ppu.nametables.screens[1].uniqueTileCount, 12, 'title screen1 unique tile count');
  eq(d208.ppu.nametables.screens[0].attrSha256, d208.ppu.nametables.screens[1].attrSha256, 'title attribute table matches both nametables');
  eq(d208.ppu.nametables.screens[2].tileSha256, d208.ppu.nametables.screens[0].tileSha256, 'vertical mirror screen2 = screen0');

  eq(d208.ppu.oam.match, true, 'title OAM shadow matches PPU OAM');
  eq(d208.ppu.oam.shadowSha256, '21813e483181c09c0052d3489102e131f6f9f6c78fa08d2744aa6a4761b16e03', 'title OAM sha256');
  eq(d208.ppu.oam.activeSpriteCount, 55, 'title active sprite count');
  const sp208 = d208.ppu.oam.shadow.sprites.filter((s) => s.inRange);
  const hist208 = {};
  for (const s of sp208) hist208[s.attr] = (hist208[s.attr] || 0) + 1;
  eqJson(hist208, { 0: 28, 1: 24, 64: 3 }, 'title active sprite attr histogram');
  eq(sp208.filter((s) => s.flipH).length, 3, 'title flipH sprite count');
  eq(sp208.filter((s) => s.flipV).length, 0, 'title flipV sprite count');
  eq(sp208.filter((s) => s.priority).length, 0, 'title priority sprite count');
  eq(sp208.filter((s) => s.palette === 0).length, 31, 'title palette0 sprite count');
  eq(sp208.filter((s) => s.palette === 1).length, 24, 'title palette1 sprite count');
  const s22 = d208.ppu.oam.shadow.sprites[22];
  const s28 = d208.ppu.oam.shadow.sprites[28];
  ok(s22.tile === 0x8a && s22.x === 0x60 && s22.attr === 0x00 && s28.tile === 0x8a && s28.x === 0x98 && s28.attr === 0x40, 'title sprite 22/28 are a flipH mirror pair');

  eqJson(
    [d208.mmc2.prgBank, d208.mmc2.chrBank0FD, d208.mmc2.chrBank0FE, d208.mmc2.chrBank1FD, d208.mmc2.chrBank1FE],
    [12, 4, 8, 0, 7],
    'title MMC2 PRG/CHR bank registers',
  );
  eq(d208.mmc2.latch0Hex, '0xFD', 'title lower latch');
  eq(d208.mmc2.latch1Hex, '0xFE', 'title upper latch');
  eqJson(d208.mmc2.effectiveChrBanks, { lower: 4, upper: 7 }, 'title effective CHR banks');
  eq(d208.mmc2.prgRam.nonZeroBytes, 0, 'PRG RAM untouched');
  eq(d208.apu.eventCount, 50278, 'title frame 208 APU trace event count');
  eq(d240.apu.eventCount, 50545, 'title frame 240 APU trace event count');
  eq(d208.keyRam.flow.nmiMode$1D, 255, 'title NMI mode $FF');
  eq(d208.keyRam.flow.gameFlag$04, 2, 'title $04 = 2');
  eq(d208.keyRam.flow.frameCounter$1E, 5, 'title frame counter $1E');
  eq(d208.keyRam.chrAudioShadows.mix$18, 0xc0, 'title mix $18');
  eq(d208.keyRam.chrAudioShadows.mix$19, 0, 'title mix $19');
  eq(d208.keyRam.sceneRecord$06E0_$06EF.hex, '00000000000000000000000000000000', 'title scene record zero');

  const row22 = dyn.decodeVisibleRowText(d208, 22, { trim: true });
  const row24 = dyn.decodeVisibleRowText(d208, 24, { trim: true });
  eq(row22, 'MIKE IS WAITING', 'decoded title row 22');
  eq(row24, 'FOR YOUR CHALLENGE!!', 'decoded title row 24');

  // $A774 fade timing (frames 589..621).
  eq(d589.frameMetrics.sha256, TITLE_HASH, 'frame 589 still title hash');
  eq(d596.frameMetrics.sha256, TITLE_HASH, 'frame 596 last title hash');
  eq(d589.keyRam.flow.paletteFade$04C8, 0x40, 'frame 589 fade counter loaded $40');
  eq(d597.frameMetrics.sha256, '7c110829ec9fa5ccefb40b892f77e47f91e0009b3c9fa1f544e81c0e856f69af', 'fade step 1 frame 597 hash');
  eq(d605.frameMetrics.sha256, 'ec49c0b7b60b616948400d451295da0567a2b4d10c1966f13798c58f2f9305de', 'fade step 2 frame 605 hash');
  eq(d613.frameMetrics.sha256, 'e32f88b6adf7f3645ce00ca4cf2ddb634602bfbc245db0a4fde1137cf88a3b13', 'fade step 3 frame 613 hash');
  eq(d621.frameMetrics.sha256, BLACK_HASH, 'fade step 4 frame 621 black hash');
  eq(d621.frameMetrics.nonBlankPixels, 0, 'frame 621 nonblank pixels');
  eq(d597.keyRam.flow.paletteFade$04C8, 0x30, 'frame 597 fade counter $30');
  eq(d605.keyRam.flow.paletteFade$04C8, 0x20, 'frame 605 fade counter $20');
  eq(d613.keyRam.flow.paletteFade$04C8, 0x10, 'frame 613 fade counter $10');
  eq(d621.keyRam.flow.paletteFade$04C8, 0, 'frame 621 fade counter 0');
  eq(d597.keyRam.palette.shadowValues[11], 0x2a, 'fade step 1 integer palette decrement 0x3A->0x2A');
  eq(d597.keyRam.palette.shadowValues[13], 0x20, 'fade step 1 integer palette decrement 0x30->0x20');
  ok(d621.ppu.palette.nesIndices.every((v) => v === 0x0f), 'faded palette ends all $0F');
  ok(d621.keyRam.palette.shadowValues.every((v) => v === 0x8f), 'faded palette shadow ends all $8F sentinel');

  // Title/menu screen at frame 642.
  eq(d642.frameMetrics.sha256, MENU_TITLE_HASH, 'title/menu frame 642 hash');
  eq(d642.frameMetrics.nonBlankPixels, 15233, 'title/menu frame 642 nonblank pixels');
  eqJson(d642.ppu.palette.nesIndices, MENU_PALETTE, 'title/menu palette NES indices');
  ok(d642.ppu.palette.shadow.matchesPpuMirrored, 'title/menu shadow matches PPU palette');
  eq(d642.ppu.scroll.t.scrollX, 0, 'title/menu scrollX = 0');
  eq(d642.mmc2.mirroring, 'vertical', 'title/menu mirroring vertical');
  eqJson([d642.mmc2.chrBank0FD, d642.mmc2.chrBank0FE, d642.mmc2.chrBank1FD, d642.mmc2.chrBank1FE], [4, 4, 0, 4], 'title/menu CHR bank regs');
  eq(d642.ppu.nametables.vramSha256, '6f943041d0e952b72b3050c26e37fe282557ddd16c5e78937581adca86ab0bae', 'title/menu VRAM sha256');
  eq(d642.ppu.oam.shadowSha256, 'f85953c37cb7c60a4202c735b93eb05210b797e2484fcccc4e04ef4ca8ec1668', 'title/menu OAM sha256');
  eq(d642.ppu.oam.match, true, 'title/menu OAM shadow matches PPU OAM');
  eq(d642.ppu.oam.activeSpriteCount, 61, 'title/menu active sprite count');
  const sp642 = d642.ppu.oam.shadow.sprites.filter((s) => s.inRange);
  const hist642 = {};
  for (const s of sp642) hist642[s.attr] = (hist642[s.attr] || 0) + 1;
  eqJson(hist642, { 1: 6, 2: 6, 32: 37, 65: 6, 66: 6 }, 'title/menu active sprite attr histogram');
  eq(sp642.filter((s) => s.priority).length, 37, 'title/menu priority sprites');
  eq(sp642.filter((s) => s.flipH).length, 12, 'title/menu flipH sprites');
  eq(sp642.filter((s) => s.flipV).length, 0, 'title/menu flipV sprites');
  eq(dyn.decodeVisibleRowText(d642, 3, { trim: true }), "MIKE TYSON'S", 'decoded menu row 3');
  eq(dyn.decodeVisibleRowText(d642, 18, { trim: true }), 'NEW', 'decoded menu row 18');
  eq(dyn.decodeVisibleRowText(d642, 20, { trim: true }), 'CONTINUE', 'decoded menu row 20');
  eq(d642.keyRam.flow.menuCountdown$04C6, 6, 'title/menu countdown loaded 6');

  // Readable text view includes decoded text and palette/OAM/CHR sections.
  const text208 = formatDumpText(d208, { includeNametableGrid: false });
  ok(text208.includes('Palette RAM $3F00-$3F1F'), 'text view palette section');
  ok(text208.includes('OAM: shadow $0200-$02FF == PPU OAM: yes'), 'text view OAM section');
  ok(text208.includes('MMC2: PRG bank=12'), 'text view MMC2 section');
  ok(text208.includes('Decoded visible text rows'), 'text view decoded rows header');
  ok(text208.includes('MIKE IS WAITING'), 'text view decoded title text');
  eq(d208.ram.ranges['0200-02FF'].hex, d208.ppu.oam.shadow.hex, 'RAM range 0200-02FF matches OAM shadow hex');
  ok(d208.keyRam.vramQueue.pending === false, 'title VRAM queue empty');

  // Deterministic repeat.
  const repeat = captureFrameDumps(rom, [1, 208]);
  eq(JSON.stringify(repeat[1]), JSON.stringify(d208), 'repeat capture frame 208 identical');

  // Save-state acceptance: NES state saved at 208 restored through nesFromState.
  const nes = new NES(rom);
  nes.runFrames(208);
  const saved = nes.getState();
  const restored = nesFromState(rom, saved);
  const restoredDump = dumpState(restored);
  eq(restoredDump.frameMetrics.sha256, TITLE_HASH, 'nesFromState restored frame 208 hash');
  eqJson(restoredDump.ppu.palette.nesIndices, TITLE_PALETTE, 'nesFromState restored palette');

  // CHR latch activity on title frame 208.
  const latchDump = captureFrameDumps(rom, [208], { trackChrLatch: true })[0];
  eq(latchDump.frameMetrics.sha256, TITLE_HASH, 'latch-tracked frame 208 hash matches');
  const act = latchDump.chr.activity;
  ok(!!act, 'CHR latch activity present when requested');
  ok(act.reads > 10000 && act.upperReads > 10000, 'CHR pattern read counts plausible');
  ok(act.upperBanks[7] > 10000 && act.upperBanks[0] > 100 && act.lowerBanks[4] > 0 && act.lowerBanks[8] > 0, 'title CHR banks used: upper 7/0, lower 4/8');
  eq(act.transitionCount, 34, 'title CHR latch transition count');
  ok(act.latchTransitions.some((t) => t.table === 'upper' && t.from === '0xFE' && t.to === '0xFD' && t.addr === '$10FD8'), 'upper latch FE->FD at $10FD8 observed');
  ok(act.latchTransitions.some((t) => t.table === 'upper' && t.from === '0xFD' && t.to === '0xFE' && t.addr === '$10FE8'), 'upper latch FD->FE at $10FE8 observed');
  ok(act.latchTransitions.some((t) => t.table === 'lower' && t.from === '0xFD' && t.to === '0xFE' && t.addr === '$00FE8'), 'lower latch FD->FE at $00FE8 observed');
  ok(act.latchTransitions.some((t) => t.table === 'lower' && t.from === '0xFE' && t.to === '0xFD' && t.addr === '$00FD8'), 'lower latch FE->FD at $00FD8 observed');
  ok(latchDump.chr.patternTables[0].effectiveBank === 4 && latchDump.chr.patternTables[1].effectiveBank === 7, 'effective banks after title frame');
}

function testStartToScene0(rom) {
  section('controller Start -> scene 0 dynamic binding');
  const inputs = [
    { frame: 700, mask: 0x08 }, // Start
    { frame: 704, mask: 0 },
  ];
  const dumps = captureFrameDumps(rom, [650, 930], { inputs });
  const d650 = dumps[0];
  const d930 = dumps[1];
  eq(d650.frameMetrics.sha256, MENU_TITLE_HASH, 'input run frame 650 still title/menu hash');
  eq(d650.frameMetrics.nonBlankPixels, 15233, 'input run frame 650 nonblank');
  eqJson(d650.ppu.palette.nesIndices, MENU_PALETTE, 'input run frame 650 palette');
  eq(d650.ppu.mask, 0x1e, 'input run frame 650 mask');

  eq(d930.frameMetrics.sha256, SCENE0_FRAME_HASH, 'scene 0 loading frame 930 hash');
  eq(d930.keyRam.sceneRecord$06E0_$06EF.hex.toLowerCase(), '888cfd8c0001090900017d8c7d8c0605', 'scene record 0 loaded at frame 930');
  const sr = d930.keyRam.sceneRecord$06E0_$06EF;
  eq(sr.chrUpperBank$06EE, 6, 'scene record $06EE upper CHR bank');
  eq(sr.chrLowerBank$06EF, 5, 'scene record $06EF lower CHR bank');
  eq(d930.keyRam.flow.sceneMode$01, 0, 'scene index $01 = 0');
  eq(d930.keyRam.flow.dynamicPrgBank$02, 0, 'dynamic bank $02 = 0');
  eq(d930.keyRam.flow.dynamicIndex$03, 0, 'dynamic index $03 = 0');
  // $09 = $A18D[$01 = 0] = $32 from $AE89.
  const zeroPage = d930.ram.ranges['0000-00FF'].hex;
  eq(zeroPage.slice(9 * 2, 9 * 2 + 2), '32', '$09 = $A18D[0] = $32');

  // $AAE5 copied bank 0 record 0 word7 parameter block ($9316) to $05A0.
  const rec0 = dyn.decodeBankRecord(rom, 0, 0);
  eq(rec0.paramBlockPointer, 0x9316, 'bank 0 rec0 param block pointer');
  const paramExpected = dyn.readParamBlock(rom, 0, 0x9316, 0x60).hex.toUpperCase();
  const page5 = d930.ram.ranges['0500-05FF'].hex;
  eq(page5.slice((0x5a0 - 0x500) * 2, (0x5a0 - 0x500 + 0x60) * 2), paramExpected, '$05A0 param block copied from bank0 $9316');
  // $AAE5 pair table entry 0 = (bank 0, offset 0).
  eqJson(dyn.decodeA0D1Tuples(rom).entries[0].bank, 0, '$A0D1 index 0 bank');
  eqJson(dyn.decodeA0D1Tuples(rom).entries[0].recordOffset, 0, '$A0D1 index 0 record offset');

  // $BCBE copied bank 9 scene record from $827B table entry 0.
  const scenes = dyn.decodeBank9SceneRecords(rom);
  eq(scenes.records[0].hex.toLowerCase(), d930.keyRam.sceneRecord$06E0_$06EF.hex.toLowerCase(), 'scene record 0 matches bank9 table entry 0');
  // $BEC9 palette segment from scene record w5 ($8C7D, 11 bytes) -> $048D-$0497.
  const palBytes = [];
  for (let i = 0; i < 11; i++) palBytes.push(dyn.readBankByte(rom, 9, 0x8c7d + i));
  eqJson(d930.keyRam.palette.shadowValues.slice(0x0d, 0x0d + 11), palBytes, 'scene record 0 palette segment in $048D-$0497');
  eqJson(d930.ppu.palette.nesIndices, SCENE0_PALETTE, 'scene 0 loading frame palette');
  eq(d930.ppu.palette.shadow.matchesPpuMirrored, true, 'scene 0 shadow matches PPU palette');
  eq(d930.mmc2.mirroring, 'horizontal', 'scene 0 mirroring horizontal');

  // $BD00 writes $06EE->$E000, $06EF->$C000/$A9, $D000=0, $B000=5.
  eq(d930.mmc2.chrBank1FE, 6, 'MMC2 $E000 = record $06EE = 6');
  eq(d930.mmc2.chrBank0FE, 5, 'MMC2 $C000 = record $06EF = 5');
  eq(d930.mmc2.chrBank0FD, 5, 'MMC2 $B000 = 5 (FDL lower latch bank)');
  eq(d930.mmc2.chrBank1FD, 0, 'MMC2 $D000 = 0 (FDL upper latch bank)');
  eq(d930.ppu.oam.match, true, 'scene frame OAM shadow matches PPU OAM');
  eq(d930.ppu.oam.activeSpriteCount, 56, 'scene 0 loading frame active sprites');
}

function testCli() {
  section('state-dump CLI');
  const outDir = path.join(DYNAMIC_OUT_ROOT, '_test-cli');
  fs.rmSync(outDir, { recursive: true, force: true });
  try {
    const help = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'punchout', 'state-dump.mjs'), '--help'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    eq(help.status, 0, 'CLI --help exit 0');
    ok(help.stdout.includes('--frames'), 'CLI --help mentions --frames');
    ok(help.stdout.includes('--out'), 'CLI --help mentions --out');

    const run = spawnSync(process.execPath, [
      path.join(ROOT, 'tools', 'punchout', 'state-dump.mjs'),
      '--frames', '208',
      '--format', 'both',
      '--out', outDir,
      '--quiet',
    ], { cwd: ROOT, encoding: 'utf8' });
    eq(run.status, 0, 'CLI frames/out exit 0');
    const jsonPath = path.join(outDir, 'frame-0208.json');
    const txtPath = path.join(outDir, 'frame-0208.txt');
    ok(fs.existsSync(jsonPath), 'CLI wrote frame-0208.json');
    ok(fs.existsSync(txtPath), 'CLI wrote frame-0208.txt');
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    eq(parsed.schema, STATE_DUMP_SCHEMA, 'CLI JSON schema');
    eq(parsed.frameMetrics.sha256, TITLE_HASH, 'CLI JSON frame 208 hash');
    const text = fs.readFileSync(txtPath, 'utf8');
    ok(text.includes('Punch-Out state dump: frame 208'), 'CLI text title');
    ok(text.includes('Palette RAM $3F00-$3F1F'), 'CLI text palette');
    ok(text.includes('Decoded visible text rows'), 'CLI text decoded rows');
    ok(text.includes('MIKE IS WAITING'), 'CLI text decoded title string');
    ok(text.includes('CHR regs: B000(FD0)=4 C000(FE0)=8 D000(FD1)=0 E000(FE1)=7'), 'CLI text CHR regs');

    // Single-file output + --frame alias.
    const singlePath = path.join(outDir, 'single-frame-1.json');
    const single = spawnSync(process.execPath, [
      path.join(ROOT, 'tools', 'punchout', 'state-dump.mjs'),
      '--frame', '1',
      '--format', 'json',
      '--out', singlePath,
      '--quiet',
    ], { cwd: ROOT, encoding: 'utf8' });
    eq(single.status, 0, 'CLI --frame single-file exit 0');
    ok(fs.existsSync(singlePath), 'CLI wrote single json file');
    const one = JSON.parse(fs.readFileSync(singlePath, 'utf8'));
    eq(one.frame, 1, 'CLI --frame json frame');
    eq(one.frameMetrics.sha256, BOOT_BACKDROP_HASH, 'CLI --frame json hash');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function main() {
  if (!fs.existsSync(DEFAULT_ROM_PATH)) {
    console.error(`punchout-state-dump: ROM not found at ${DEFAULT_ROM_PATH}`);
    process.exit(1);
  }
  const rom = loadRom();
  testDecoders(rom);
  testSyntheticHelpers();
  testRealRomMainRun(rom);
  testStartToScene0(rom);
  testCli();

  if (failures.length) {
    console.log(`punchout-state-dump: ${checks - failures.length} checks passed, ${failures.length} failed`);
    console.error(`FAILURES (${failures.length}):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`punchout-state-dump: ${checks} checks passed, 0 failed`);
}

main();
