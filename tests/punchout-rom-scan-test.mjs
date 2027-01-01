#!/usr/bin/env node
/* Standalone tests for tools/punchout/rom-scan.mjs (Stage 1 ROM reconnaissance).
 *
 * Covers:
 * - synthetic ASCII string boundaries, min length, terminators, offsets and
 *   PRG-bank/CPU mapping (including bank-boundary splitting and fixed banks 13-15)
 * - pointer-like table detection on synthetic tables vs deterministic noise
 * - per-bank zero/repeated-byte/entropy summaries
 * - speculative palette-like candidates and CHR stats
 * - determinism of exported functions and CLI outputs
 * - real Punch-Out ROM scan structure and repeat-run determinism
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadRom,
  ROM_IDENTITY,
  cpuAddressToPrgOffset,
  fileOffsetToCpuAddress,
} from '../tools/punchout/rom.mjs';
import {
  SCHEMA,
  SCHEMA_VERSION,
  DEFAULT_MIN_STRING,
  DEFAULT_MIN_POINTERS,
  PRG_BANK_SIZE,
  PRG_TOTAL_SIZE,
  mapPrgOffset,
  scanStrings,
  scanPointerCandidates,
  summarizePrgBank,
  summarizePrgBanks,
  scanPaletteLikeCandidates,
  scanChrStats,
  scanRom,
  renderScanReport,
  serializeScanJson,
  parseArgs,
  hex,
} from '../tools/punchout/rom-scan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'tools', 'punchout', 'rom-scan.mjs');

let checks = 0;
const failures = [];
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) {
    failures.push(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}
function eqJson(actual, expected, msg) {
  checks++;
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${msg} (expected ${b}, got ${a})`);
}
function throws(fn, pattern, msg) {
  checks++;
  let threw = false;
  try { fn(); } catch (err) {
    threw = true;
    if (pattern && !pattern.test(String(err && err.message ? err.message : err))) {
      failures.push(`${msg} (wrong error: ${err.message})`);
    }
  }
  if (!threw) failures.push(`${msg} (did not throw)`);
}

function writeAscii(buf, offset, text) {
  for (let i = 0; i < text.length; i++) buf[offset + i] = text.charCodeAt(i) & 0x7f;
}
function writeLe16(buf, offset, value) {
  buf.writeUInt16LE(value & 0xffff, offset);
}
function lcgBytes(length, seed, mask = 0xff) {
  const out = Buffer.alloc(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & mask;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Mapping helpers
// ---------------------------------------------------------------------------
{
  const m0 = mapPrgOffset(0);
  eq(m0.bank, 0, 'map bank 0');
  eq(m0.cpuAddress, 0x8000, 'map bank 0 base cpu');
  eq(m0.cpuRegion, 'switchable', 'map bank 0 region');
  eq(m0.assumedSwitchableBank, 0, 'map bank 0 assumed switchable bank');

  const m0end = mapPrgOffset(PRG_BANK_SIZE - 1);
  eq(m0end.bank, 0, 'map bank 0 last byte bank');
  eq(m0end.cpuAddress, 0x9fff, 'map bank 0 last byte cpu');

  const m12 = mapPrgOffset(12 * PRG_BANK_SIZE + 0x123);
  eq(m12.bank, 12, 'map bank 12');
  eq(m12.cpuAddress, 0x8123, 'map bank 12 cpu window');
  eq(m12.cpuRegion, 'switchable', 'map bank 12 region');

  const m13 = mapPrgOffset(13 * PRG_BANK_SIZE);
  eq(m13.bank, 13, 'map bank 13');
  eq(m13.cpuAddress, 0xa000, 'map bank 13 fixed $A000');
  eq(m13.cpuRegion, 'fixed', 'map bank 13 region');
  eq(m13.fixedBank, 13, 'map bank 13 fixedBank');

  const m14 = mapPrgOffset(14 * PRG_BANK_SIZE + 5);
  eq(m14.cpuAddress, 0xc005, 'map bank 14 fixed $C000');

  const m15 = mapPrgOffset(15 * PRG_BANK_SIZE + 0x1fff);
  eq(m15.bank, 15, 'map bank 15 last byte');
  eq(m15.cpuAddress, 0xffff, 'map bank 15 last byte fixed $FFFF');

  eq(fileOffsetToCpuAddress(16 + 13 * PRG_BANK_SIZE, 16), 0xa000, 'shared mapper fixed bank 13 sanity');
  eq(cpuAddressToPrgOffset(0xa000, 0), 13 * PRG_BANK_SIZE, 'shared cpuAddressToPrgOffset fixed bank 13 sanity');

  throws(() => mapPrgOffset(-1), /outside/, 'map rejects negative offset');
  throws(() => mapPrgOffset(PRG_TOTAL_SIZE), /outside/, 'map rejects offset at end of PRG');
}

// ---------------------------------------------------------------------------
// 2. ASCII string scanning
// ---------------------------------------------------------------------------
{
  const buf = Buffer.alloc(PRG_TOTAL_SIZE, 0);
  writeAscii(buf, 100, 'HELLO');
  buf[105] = 0x00;
  writeAscii(buf, 200, 'HELLO');
  buf[205] = 0xff;
  writeAscii(buf, 110, 'ABC');
  buf[113] = 0x00;
  writeAscii(buf, 300, 'WORLD');
  buf[305] = 0x00;
  writeAscii(buf, 400, 'LONGSTRING');
  buf[410] = 0x00;
  writeAscii(buf, 8190, 'ABCD'); // spans bank 0 ($9FFE) -> bank 1 ($8000)
  writeAscii(buf, 13 * PRG_BANK_SIZE + 0x123, 'FIXED');
  buf[13 * PRG_BANK_SIZE + 0x123 + 5] = 0x0a;
  writeAscii(buf, 15 * PRG_BANK_SIZE + 0x1f00, 'LAST');
  buf[15 * PRG_BANK_SIZE + 0x1f00 + 4] = 0x00;

  const res4 = scanStrings(buf, { minLength: 4, prgFileOffset: 16 });
  eq(res4.minLength, 4, 'strings minLength default/echo');
  eq(res4.summary.minLength, 4, 'strings summary minLength');
  eq(res4.summary.occurrenceCount, 6, 'strings occurrence count min4');
  eq(res4.summary.distinctCount, 5, 'strings distinct count min4');
  eq(res4.summary.totalOccurrenceBytes, 34, 'strings total occurrence bytes');
  eqJson(res4.summary.byBank, { 0: 4, 13: 1, 15: 1 }, 'strings byBank');
  eq(res4.entries.map((e) => e.text).join(','), 'HELLO,WORLD,LONGSTRING,FIXED,LAST', 'strings entries order');

  const hello = res4.entries.find((e) => e.text === 'HELLO');
  ok(!!hello, 'HELLO entry exists');
  eq(hello.occurrenceCount, 2, 'HELLO occurrence count');
  eq(hello.length, 5, 'HELLO entry length');
  eq(hello.occurrences.length, 2, 'HELLO occurrences array length');
  const h0 = hello.occurrences[0];
  eq(h0.prgOffset, 100, 'HELLO occ0 prg offset');
  eq(h0.prgOffsetHex, hex(100, 5), 'HELLO occ0 prg hex');
  eq(h0.fileOffset, 116, 'HELLO occ0 file offset');
  eq(h0.fileOffsetHex, hex(116, 5), 'HELLO occ0 file hex');
  eq(h0.bank, 0, 'HELLO occ0 bank');
  eq(h0.bankOffset, 100, 'HELLO occ0 bank offset');
  eq(h0.bankOffsetHex, hex(100, 4), 'HELLO occ0 bank offset hex');
  eq(h0.cpuAddress, 0x8064, 'HELLO occ0 cpu address');
  eq(h0.cpuAddressHex, '0x8064', 'HELLO occ0 cpu address hex');
  eq(h0.cpuRegion, 'switchable', 'HELLO occ0 cpu region');
  eq(h0.assumedSwitchableBank, 0, 'HELLO occ0 assumed switchable bank');
  eq(h0.terminator, '0x00', 'HELLO occ0 terminator');
  eq(h0.text, 'HELLO', 'HELLO occ0 text');
  eq(h0.length, 5, 'HELLO occ0 length');
  const h1 = hello.occurrences[1];
  eq(h1.prgOffset, 200, 'HELLO occ1 prg offset');
  eq(h1.fileOffset, 216, 'HELLO occ1 file offset');
  eq(h1.terminator, '0xff', 'HELLO occ1 terminator');
  ok(h0.prgOffset < h1.prgOffset, 'HELLO occurrences sorted by offset');
  ok(!res4.entries.some((e) => e.text === 'ABC'), 'short run below min length excluded');

  const world = res4.entries.find((e) => e.text === 'WORLD');
  eq(world.occurrences[0].cpuAddress, 0x8000 + 300, 'WORLD cpu address');
  eq(world.occurrences[0].fileOffset, 316, 'WORLD file offset');

  const fixed = res4.entries.find((e) => e.text === 'FIXED');
  ok(!!fixed, 'FIXED entry exists');
  const f0 = fixed.occurrences[0];
  eq(f0.prgOffset, 13 * PRG_BANK_SIZE + 0x123, 'FIXED prg offset');
  eq(f0.bank, 13, 'FIXED bank 13');
  eq(f0.cpuAddress, 0xa000 + 0x123, 'FIXED cpu address');
  eq(f0.cpuAddressHex, '0xa123', 'FIXED cpu hex');
  eq(f0.cpuRegion, 'fixed', 'FIXED cpu region');
  eq(f0.assumedSwitchableBank, null, 'FIXED no assumed switchable bank');
  eq(f0.terminator, '0x0a', 'FIXED terminator 0x0a');

  const last = res4.entries.find((e) => e.text === 'LAST');
  ok(!!last, 'LAST entry exists');
  eq(last.occurrences[0].bank, 15, 'LAST bank 15');
  eq(last.occurrences[0].cpuAddress, 0xff00, 'LAST cpu $FF00');
  eq(last.occurrences[0].cpuRegion, 'fixed', 'LAST region fixed');
  eq(last.occurrences[0].terminator, '0x00', 'LAST terminator');

  const res6 = scanStrings(buf, { minLength: 6, prgFileOffset: 16 });
  eq(res6.entries.map((e) => e.text).join(','), 'LONGSTRING', 'minLength 6 filters shorter runs');
  eq(res6.summary.occurrenceCount, 1, 'minLength 6 occurrence count');
  eq(res6.summary.distinctCount, 1, 'minLength 6 distinct count');

  const res2 = scanStrings(buf, { minLength: 2, prgFileOffset: 16 });
  const ab = res2.entries.find((e) => e.text === 'AB');
  const cd = res2.entries.find((e) => e.text === 'CD');
  ok(!!ab && !!cd, 'bank-boundary split produces AB and CD at minLength 2');
  eq(ab.occurrences[0].prgOffset, 8190, 'AB prg offset at end of bank 0');
  eq(ab.occurrences[0].bank, 0, 'AB bank 0');
  eq(ab.occurrences[0].cpuAddress, 0x9ffe, 'AB cpu $9FFE');
  eq(cd.occurrences[0].prgOffset, 8192, 'CD prg offset at start of bank 1');
  eq(cd.occurrences[0].bank, 1, 'CD bank 1');
  eq(cd.occurrences[0].cpuAddress, 0x8000, 'CD cpu $8000');
  eq(cd.occurrences[0].assumedSwitchableBank, 1, 'CD assumed switchable bank 1');

  // Determinism + standalone check: repeat returns identical structure.
  eqJson(scanStrings(buf, { minLength: 4, prgFileOffset: 16 }), res4, 'scanStrings deterministic');
}

// ---------------------------------------------------------------------------
// 3. Pointer-like table scanning
// ---------------------------------------------------------------------------
{
  const buf = Buffer.alloc(PRG_TOTAL_SIZE, 0);
  const table = [0xa000, 0xa123, 0xc456, 0x8005, 0xe010];
  table.forEach((value, i) => writeLe16(buf, 0x400 + i * 2, value));
  const oddTable = [0xa001, 0xb002, 0xe003];
  oddTable.forEach((value, i) => writeLe16(buf, 0x501 + i * 2, value));
  // Split run: two valid pairs, invalid pair, two valid pairs.
  [0xa000, 0xa001, 0x0000, 0xa002, 0xa003].forEach((value, i) => writeLe16(buf, 0x600 + i * 2, value));

  const res = scanPointerCandidates(buf, { minPointers: 4, prgFileOffset: 16 });
  eq(res.summary.minPointers, 4, 'pointer summary minPointers');
  eq(res.summary.targetRange.min, 0x8000, 'pointer range min');
  eq(res.summary.targetRange.max, 0xffff, 'pointer range max');
  eq(res.summary.targetRange.randomPairProbability, 0.5, 'pointer random pair probability');
  eq(res.summary.totalSlots, 131071, 'pointer total slots both parities');
  eq(res.summary.candidateCount, 1, 'pointer default min4 finds only synthetic table');
  eq(res.candidates.length, 1, 'pointer candidates length');
  const cand = res.candidates[0];
  eq(cand.prgOffset, 0x400, 'pointer table prg offset');
  eq(cand.prgOffsetHex, '0x00400', 'pointer table prg hex');
  eq(cand.fileOffset, 0x410, 'pointer table file offset');
  eq(cand.fileOffsetHex, '0x00410', 'pointer table file hex');
  eq(cand.bank, 0, 'pointer table bank');
  eq(cand.alignment, 'even', 'pointer table alignment');
  eq(cand.byteAlignment, 0, 'pointer table byte alignment');
  eq(cand.count, 5, 'pointer table count');
  eq(cand.byteLength, 10, 'pointer table byte length');
  eq(cand.crossesBankBoundary, false, 'pointer table no bank crossing');
  eq(cand.cpuAddress, 0x8400, 'pointer table cpu address');
  eq(cand.cpuRegion, 'switchable', 'pointer table cpu region');
  eq(cand.targets.length, 5, 'pointer target count');
  eq(cand.targets.map((t) => t.cpuAddress).join(','), table.join(','), 'pointer target addresses in order');
  eqJson(cand.targets.map((t) => t.region), ['fixed', 'fixed', 'fixed', 'switchable', 'fixed'], 'pointer target regions');
  eqJson(cand.targets.map((t) => t.fixedBank), [13, 13, 14, null, 15], 'pointer target fixed banks');
  eq(cand.targets[0].prgOffset, 13 * PRG_BANK_SIZE, 'target 0x A000 prg offset bank 13');
  eq(cand.targets[0].fileOffset, 16 + 13 * PRG_BANK_SIZE, 'target 0xA000 file offset');
  eq(cand.targets[0].cpuAddressHex, '0xa000', 'target 0xA000 hex');
  eq(cand.targets[1].bankOffset, 0x123, 'target 0xA123 bank offset');
  eq(cand.targets[1].prgOffset, 13 * PRG_BANK_SIZE + 0x123, 'target 0xA123 prg offset');
  eq(cand.targets[2].fixedBank, 14, 'target 0xC456 fixed bank 14');
  eq(cand.targets[2].prgOffset, 14 * PRG_BANK_SIZE + 0x456, 'target 0xC456 prg offset');
  eq(cand.targets[3].fixedBank, null, 'target 0x8005 fixed bank null');
  eq(cand.targets[3].bankOffset, 5, 'target 0x8005 window offset');
  eq(cand.targets[3].prgOffset, null, 'target 0x8005 prg offset null');
  eq(cand.targets[3].fileOffset, null, 'target 0x8005 file offset null');
  eq(cand.targets[4].fixedBank, 15, 'target 0xE010 fixed bank 15');
  eq(cand.targets[4].prgOffset, 15 * PRG_BANK_SIZE + 0x10, 'target 0xE010 prg offset');

  const ts = cand.targetSummary;
  eq(ts.total, 5, 'target summary total');
  eq(ts.fixedTargets, 4, 'target summary fixed');
  eq(ts.switchableTargets, 1, 'target summary switchable');
  eq(ts.fixedRatio, 0.8, 'target summary fixed ratio');
  eqJson(ts.distinctFixedBanks, [13, 14, 15], 'target summary distinct fixed banks');
  eqJson(ts.fixedBankCounts, { 13: 2, 14: 1, 15: 1 }, 'target summary fixed bank counts');
  eq(ts.allTargetsFixed, false, 'target summary allFixed false');
  eq(ts.clustersInFixedBanks, true, 'target summary clusters fixed true');
  eq(ts.uniqueTargetCount, 5, 'target summary unique targets');

  // minPointers override picks up the 3-entry odd-aligned run and the split
  // table remains split into 2-entry runs (so still not reported).
  const res3 = scanPointerCandidates(buf, { minPointers: 3, prgFileOffset: 16 });
  eq(res3.summary.candidateCount, 2, 'pointer min3 finds table and 3-entry odd run');
  eq(res3.candidates.map((c) => c.prgOffset).join(','), String(0x400) + ',' + String(0x501), 'pointer candidates sorted by offset');
  const oddCand = res3.candidates[1];
  eq(oddCand.alignment, 'odd', 'odd table alignment');
  eq(oddCand.byteAlignment, 1, 'odd table byte alignment');
  eq(oddCand.count, 3, 'odd table count');
  eq(oddCand.targets.map((t) => t.cpuAddress).join(','), oddTable.join(','), 'odd table targets');
  eq(oddCand.targetSummary.allTargetsFixed, true, 'odd table all fixed');
  eq(oddCand.targetSummary.clustersInFixedBanks, true, 'odd table clusters fixed');
  eqJson(oddCand.targetSummary.distinctFixedBanks, [13, 15], 'odd table fixed banks');
  eq(oddCand.targets[1].prgOffset, 13 * PRG_BANK_SIZE + (0xb002 - 0xa000), '0xB002 maps into bank 13');

  // Determinism.
  eqJson(scanPointerCandidates(buf, { minPointers: 4, prgFileOffset: 16 }), res, 'pointer scan deterministic');

  // Random noise: low-byte noise has zero valid pairs and zero candidates.
  const lowNoise = lcgBytes(4096, 99, 0x7f);
  const lowRes = scanPointerCandidates(lowNoise, { minPointers: 4, prgFileOffset: 16 });
  eq(lowRes.summary.totalValidSlots, 0, 'low noise has no valid pointer pairs');
  eq(lowRes.summary.validPairRate, 0, 'low noise valid pair rate 0');
  eq(lowRes.summary.candidateCount, 0, 'low noise yields no pointer candidates');
  ok(lowRes.summary.expectedWindowsAtMinRandom > 0, 'low noise still reports random baseline');
  eq(lowRes.summary.enrichmentVsEmpirical, null, 'low noise empirical enrichment null');

  // Uniform deterministic noise: at a high threshold it is not flagged, while
  // the default low threshold shows the expected high noise floor and context.
  const noise = lcgBytes(4096, 0xc0ffee, 0xff);
  const noiseHigh = scanPointerCandidates(noise, { minPointers: 10, prgFileOffset: 16 });
  eq(noiseHigh.summary.candidateCount, 0, 'uniform noise not flagged at high threshold min10');
  ok(noiseHigh.summary.expectedWindowsAtMinRandom > 0, 'uniform noise random expectation present');
  const noiseDefault = scanPointerCandidates(noise, { minPointers: 4, prgFileOffset: 16 });
  ok(noiseDefault.summary.candidateCount > 0, 'uniform noise has candidates at noisy min4 threshold');
  ok(noiseDefault.summary.expectedWindowsAtMinRandom > 100, 'uniform noise min4 random expectation large');
  ok(noiseDefault.candidates.every((c) => c.count < 10), 'uniform noise has no run reaching min10');
  ok(noiseDefault.summary.validPairRate > 0.4 && noiseDefault.summary.validPairRate < 0.6, 'uniform noise empirical pair rate near 0.5');
  eqJson(scanPointerCandidates(noise, { minPointers: 4, prgFileOffset: 16 }), noiseDefault, 'noise pointer scan deterministic');
}

// ---------------------------------------------------------------------------
// 4. Per-bank summaries, palette-like candidates, CHR stats
// ---------------------------------------------------------------------------
{
  const buf = Buffer.alloc(PRG_BANK_SIZE * 2, 0);
  buf.fill(0x11, PRG_BANK_SIZE, PRG_BANK_SIZE + 100);
  const banks = summarizePrgBanks(buf, { prgFileOffset: 16, entropyBlockSize: 256, highEntropyThreshold: 0.5 });
  eq(banks.length, 2, 'summarizePrgBanks bank count');
  const b0 = banks[0];
  eq(b0.bank, 0, 'bank summary index');
  eq(b0.cpuRegion, 'switchable', 'bank0 summary region');
  eq(b0.cpuWindow, '$8000-$9FFF', 'bank0 summary window');
  eq(b0.zeroBytes, PRG_BANK_SIZE, 'bank0 zero bytes');
  eq(b0.zeroRatio, 1, 'bank0 zero ratio');
  eq(b0.longestZeroRun.length, PRG_BANK_SIZE, 'bank0 longest zero run');
  eq(b0.longestZeroRun.prgOffset, 0, 'bank0 longest zero run prg offset');
  eq(b0.longestZeroRun.fileOffset, 16, 'bank0 longest zero run file offset');
  eq(b0.entropyBitsPerByte, 0, 'bank0 entropy 0');
  eq(b0.longestNonZeroRepeatedRun, null, 'bank0 no nonzero repeated run');
  eq(b0.entropyBlocks.count, 0, 'bank0 no high entropy blocks at threshold 0.5');
  eq(b0.stringOccurrences, 0, 'bank0 string occurrences default 0');

  const b1 = banks[1];
  eq(b1.bank, 1, 'bank1 summary index');
  eq(b1.zeroBytes, PRG_BANK_SIZE - 100, 'bank1 zero bytes');
  eq(b1.longestZeroRun.length, PRG_BANK_SIZE - 100, 'bank1 longest zero run');
  eq(b1.longestZeroRun.prgOffset, PRG_BANK_SIZE + 100, 'bank1 longest zero run prg offset');
  eq(b1.longestNonZeroRepeatedRun.byte, 0x11, 'bank1 nonzero repeated byte');
  eq(b1.longestNonZeroRepeatedRun.byteHex, '0x11', 'bank1 nonzero repeated hex');
  eq(b1.longestNonZeroRepeatedRun.length, 100, 'bank1 nonzero repeated run length');
  eq(b1.longestNonZeroRepeatedRun.prgOffset, PRG_BANK_SIZE, 'bank1 nonzero repeated run prg offset');
  eq(b1.longestNonZeroRepeatedRun.fileOffset, 16 + PRG_BANK_SIZE, 'bank1 nonzero repeated run file offset');
  ok(b1.repeatedRunsAtLeast4 >= 2, 'bank1 repeated runs counted');
  eq(b1.repeatedRunsAtLeast4NonZero, 1, 'bank1 nonzero repeated runs counted');
  ok(b1.entropyBitsPerByte > 0, 'bank1 entropy > 0');
  eq(b1.entropyBlocks.count, 1, 'bank1 high entropy block count at threshold 0.5');
  eq(b1.entropyBlocks.blocks[0].prgOffset, PRG_BANK_SIZE, 'bank1 high entropy block offset');
  ok(b1.printableAsciiBytes === 0, 'bank1 no printable ascii');

  const fixedBank = summarizePrgBank(buf, 1, { prgFileOffset: 16 });
  eq(fixedBank.bank, 1, 'summarizePrgBank single bank');

  // Empty/last partial bank not tested; full 16-bank synthetic mapping check.
  const fullPrg = Buffer.alloc(PRG_TOTAL_SIZE, 0);
  const fullBanks = summarizePrgBanks(fullPrg, { prgFileOffset: 16 });
  eq(fullBanks.length, 16, 'summarizePrgBanks full synthetic bank count');
  eq(fullBanks[12].cpuWindow, '$8000-$9FFF', 'bank 12 synthetic switchable window');
  eq(fullBanks[13].cpuWindow, '$A000-$BFFF', 'bank 13 synthetic fixed window');
  eq(fullBanks[14].cpuWindow, '$C000-$DFFF', 'bank 14 synthetic fixed window');
  eq(fullBanks[15].cpuWindow, '$E000-$FFFF', 'bank 15 synthetic fixed window');
  eq(fullBanks[15].cpuRegion, 'fixed', 'bank 15 synthetic fixed region');

  // Palette-like candidates (speculative objective low-byte runs).
  const palBuf = Buffer.alloc(PRG_BANK_SIZE, 0xff);
  for (let i = 0; i < 20; i++) palBuf[0x200 + i] = i + 1; // 0x01..0x14, all <= 0x3F
  const pal = scanPaletteLikeCandidates(palBuf, { prgFileOffset: 16 });
  eq(pal.summary.speculative, true, 'palette candidates flagged speculative');
  eq(pal.summary.candidateCount, 1, 'palette candidate count');
  const pc = pal.candidates[0];
  eq(pc.prgOffset, 0x200, 'palette candidate prg offset');
  eq(pc.fileOffset, 0x210, 'palette candidate file offset');
  eq(pc.bank, 0, 'palette candidate bank');
  eq(pc.length, 20, 'palette candidate length');
  eq(pc.distinctValues, 20, 'palette candidate distinct values');
  eq(pc.zeroCount, 0, 'palette candidate zero count');
  eq(pc.zeroRatio, 0, 'palette candidate zero ratio');
  eq(pc.valuesPreviewLength, 20, 'palette candidate preview length');
  eq(pc.valuesTruncated, false, 'palette candidate not truncated');
  ok(pc.valuesHex.startsWith('01 02 03 04 05'), 'palette candidate values hex prefix');
  eq(scanPaletteLikeCandidates(palBuf, { prgFileOffset: 16, minLength: 21 }).summary.candidateCount, 0, 'palette candidate respects minLength');
  const palZero = Buffer.alloc(PRG_BANK_SIZE, 0x01);
  palZero.fill(0x00, 100, 200);
  // Run of all 0x01/0x00 spans a full bank, distinct 2 (< default 4) => rejected.
  eq(scanPaletteLikeCandidates(palZero, { prgFileOffset: 16 }).summary.candidateCount, 0, 'palette candidate rejects low distinct values');

  // CHR stats.
  const chr = Buffer.alloc(4096, 0);
  writeAscii(chr, 10, 'HELLO');
  chr[100] = 0xff;
  const chrStats = scanChrStats(chr, { minString: 4 });
  eq(chrStats.size, 4096, 'chr stats size');
  eq(chrStats.asciiRuns, 1, 'chr stats ascii runs');
  eq(chrStats.distinctAsciiRuns, 1, 'chr stats distinct ascii runs');
  eq(chrStats.longestAsciiRun.length, 5, 'chr stats longest ascii run length');
  eq(chrStats.longestAsciiRun.chrOffset, 10, 'chr stats longest ascii run offset');
  eq(chrStats.longestAsciiRun.bank4k, 0, 'chr stats longest ascii run bank4k');
  eq(chrStats.printableAsciiBytes, 5, 'chr stats printable bytes');
  ok(chrStats.zeroBytes > 0, 'chr stats zero bytes');
  ok(chrStats.entropyBitsPerByte > 0, 'chr stats entropy > 0');
}

// ---------------------------------------------------------------------------
// 5. CLI parsing / help
// ---------------------------------------------------------------------------
{
  const defaults = parseArgs([]);
  eq(defaults.minString, DEFAULT_MIN_STRING, 'parseArgs default minString');
  eq(defaults.minPointers, DEFAULT_MIN_POINTERS, 'parseArgs default minPointers');
  eq(defaults.help, false, 'parseArgs default help false');
  const parsed = parseArgs(['--min-string', '7', '--min-pointers', '9', '--out', 'tmp-out']);
  eq(parsed.minString, 7, 'parseArgs minString');
  eq(parsed.minPointers, 9, 'parseArgs minPointers');
  eq(parsed.outDir, path.resolve(process.cwd(), 'tmp-out'), 'parseArgs outDir resolved');
  eq(parseArgs(['--min-string=6', '--min-pointers=5']).minString, 6, 'parseArgs --min-string= form');
  eq(parseArgs(['--min-pointers=5']).minPointers, 5, 'parseArgs --min-pointers= form');
  throws(() => parseArgs(['--min-string', '0']), /positive integer/, 'parseArgs rejects min-string 0');
  throws(() => parseArgs(['--bogus']), /Unknown argument/, 'parseArgs rejects unknown arg');

  const help = spawnSync(process.execPath, [CLI_PATH, '--help'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  eq(help.status, 0, 'CLI --help exit 0');
  ok(/Usage: node tools\/punchout\/rom-scan\.mjs/.test(help.stdout), 'CLI --help prints usage');
  ok(help.stdout.includes('--min-string') && help.stdout.includes('--min-pointers') &&
     help.stdout.includes('--out') && help.stdout.includes('--help'), 'CLI --help lists options');

  const bad = spawnSync(process.execPath, [CLI_PATH, '--bogus'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  eq(bad.status, 1, 'CLI unknown arg exit 1');
  ok(/Unknown argument/.test(bad.stderr), 'CLI unknown arg error message');
}

// ---------------------------------------------------------------------------
// 6. Real ROM scan + CLI output shape + determinism
// ---------------------------------------------------------------------------
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-rom-scan-'));
  try {
    const rom = loadRom();
    eq(rom.sha1, ROM_IDENTITY.sha1, 'loaded ROM identity sha1');

    const scan = scanRom(rom, { minString: 4, minPointers: 4 });
    eq(scan.schema, SCHEMA, 'scan schema');
    eq(scan.schemaVersion, SCHEMA_VERSION, 'scan schema version');
    eq(scan.tool, 'tools/punchout/rom-scan.mjs', 'scan tool name');
    eq(scan.rom.fileSize, ROM_IDENTITY.fileSize, 'scan rom file size');
    eq(scan.rom.matchesFrozenIdentity, true, 'scan rom matches frozen identity');
    eq(scan.rom.mapper, 9, 'scan rom mapper 9');
    eq(scan.rom.prgBanks, 16, 'scan rom prg bank count');
    eq(scan.rom.chrBanks, 32, 'scan rom chr bank count');
    eq(scan.rom.vectorAddresses.reset.hex, '0xa000', 'scan rom reset vector');
    eq(scan.rom.vectorAddresses.nmi.hex, '0xa008', 'scan rom nmi vector');
    eq(scan.rom.hashes.sha1, ROM_IDENTITY.sha1, 'scan rom sha1');
    eq(scan.rom.hashes.sha256, ROM_IDENTITY.sha256, 'scan rom sha256');
    ok(scan.options.minString === 4 && scan.options.minPointers === 4, 'scan options recorded');

    // Strings structure + offset/CPU mapping.
    const strSum = scan.strings.summary;
    ok(strSum.occurrenceCount > 0, 'real scan nonzero string occurrences');
    ok(strSum.distinctCount > 0, 'real scan nonzero distinct strings');
    ok(strSum.distinctAtLeast5 > 0, 'real scan nonzero strings length >= 5');
    eq(scan.strings.entries.length, strSum.distinctCount, 'entries length equals distinct count');
    let occTotal = 0;
    let prevEntryOffset = -1;
    for (const entry of scan.strings.entries) {
      eq(entry.length, entry.text.length, 'string entry length matches text length');
      eq(entry.occurrenceCount, entry.occurrences.length, 'string entry occurrence count matches occurrences array');
      ok(entry.occurrences.length > 0, 'string entry has occurrences');
      let prevOcc = -1;
      for (const occ of entry.occurrences) {
        occTotal++;
        eq(occ.text, entry.text, 'occurrence text matches entry');
        eq(occ.length, entry.length, 'occurrence length matches entry');
        eq(occ.fileOffset, occ.prgOffset + rom.header.prgOffset, 'occurrence file offset = prg offset + header offset');
        eq(occ.bank, Math.floor(occ.prgOffset / PRG_BANK_SIZE), 'occurrence bank mapping');
        const expectedMap = mapPrgOffset(occ.prgOffset);
        eq(occ.cpuAddress, expectedMap.cpuAddress, 'occurrence cpu address mapping');
        eq(occ.cpuRegion, expectedMap.cpuRegion, 'occurrence cpu region');
        ok(occ.prgOffset > prevOcc, 'occurrence offsets strictly increasing within entry');
        prevOcc = occ.prgOffset;
      }
      ok(entry.occurrences[0].prgOffset >= prevEntryOffset, 'string entries sorted by first offset');
      prevEntryOffset = entry.occurrences[0].prgOffset;
    }
    eq(occTotal, strSum.occurrenceCount, 'sum occurrences matches summary');
    const bankStringTotal = scan.prgBanks.reduce((sum, b) => sum + b.stringOccurrences, 0);
    eq(bankStringTotal, strSum.occurrenceCount, 'bank string occurrence totals match summary');

    // Pointer candidates structure.
    const ptrSum = scan.pointerCandidates.summary;
    ok(ptrSum.candidateCount > 0, 'real scan nonzero pointer candidates');
    eq(scan.pointerCandidates.candidates.length, ptrSum.candidateCount, 'pointer candidate array matches summary');
    eq(ptrSum.totalSlots, 131071, 'real scan pointer total slots');
    ok(ptrSum.expectedWindowsAtMinRandom > 0, 'real scan random pointer baseline present');
    let targetTotal = 0;
    let prevCandOffset = -1;
    for (const cand of scan.pointerCandidates.candidates) {
      ok(cand.count >= 4, 'pointer candidate count >= minPointers');
      eq(cand.targets.length, cand.count, 'pointer candidate targets length matches count');
      eq(cand.byteLength, cand.count * 2, 'pointer candidate byte length');
      eq(cand.fileOffset, cand.prgOffset + rom.header.prgOffset, 'pointer candidate file offset');
      eq(cand.bank, Math.floor(cand.prgOffset / PRG_BANK_SIZE), 'pointer candidate bank');
      ok(cand.prgOffset >= prevCandOffset, 'pointer candidates sorted by prg offset');
      prevCandOffset = cand.prgOffset;
      let fixedCount = 0;
      for (const target of cand.targets) {
        targetTotal++;
        ok(target.cpuAddress >= 0x8000 && target.cpuAddress <= 0xffff, 'pointer target in CPU range');
        eq(target.cpuAddressHex, hex(target.cpuAddress, 4), 'pointer target hex');
        if (target.cpuAddress >= 0xa000) {
          fixedCount++;
          eq(target.region, 'fixed', 'target region fixed for $A000+');
          ok(target.fixedBank >= 13 && target.fixedBank <= 15, 'fixed target bank in 13..15');
          eq(target.prgOffset, cpuAddressToPrgOffset(target.cpuAddress, 0), 'fixed target prg offset matches shared mapper');
          eq(target.fileOffset, target.prgOffset + rom.header.prgOffset, 'fixed target file offset');
        } else {
          eq(target.region, 'switchable', 'target region switchable for $8000-$9FFF');
          eq(target.fixedBank, null, 'switchable target fixed bank null');
          eq(target.prgOffset, null, 'switchable target prg offset null');
          eq(target.fileOffset, null, 'switchable target file offset null');
          eq(target.bankOffset, target.cpuAddress - 0x8000, 'switchable target window offset');
        }
      }
      eq(cand.targetSummary.total, cand.count, 'target summary total matches count');
      eq(cand.targetSummary.fixedTargets, fixedCount, 'target summary fixed count');
      eq(cand.targetSummary.switchableTargets, cand.count - fixedCount, 'target summary switchable count');
      eq(cand.targetSummary.allTargetsFixed, fixedCount === cand.count, 'target summary allTargetsFixed');
      eq(cand.targetSummary.clustersInFixedBanks, fixedCount / cand.count >= 0.75, 'target summary cluster flag');
    }
    eq(ptrSum.candidateTargetCount, targetTotal, 'pointer candidate target total matches summary');
    const parityTotal = ptrSum.perParity.reduce((sum, p) => sum + p.candidateRunCount, 0);
    eq(parityTotal, ptrSum.candidateCount, 'per-parity candidate counts sum to total');

    // PRG bank structure.
    eq(scan.prgBanks.length, 16, 'real scan prgBanks length 16');
    eq(scan.prgBanks.reduce((sum, b) => sum + b.size, 0), PRG_TOTAL_SIZE, 'real scan bank sizes sum to PRG size');
    eq(scan.prgBanks[0].cpuWindow, '$8000-$9FFF', 'real bank 0 window');
    eq(scan.prgBanks[12].cpuWindow, '$8000-$9FFF', 'real bank 12 window switchable');
    eq(scan.prgBanks[13].cpuWindow, '$A000-$BFFF', 'real bank 13 fixed window $A000');
    eq(scan.prgBanks[14].cpuWindow, '$C000-$DFFF', 'real bank 14 fixed window $C000');
    eq(scan.prgBanks[15].cpuWindow, '$E000-$FFFF', 'real bank 15 fixed window $E000');
    eq(scan.prgBanks[15].cpuRegion, 'fixed', 'real bank 15 fixed region');
    for (let i = 0; i < scan.prgBanks.length; i++) {
      eq(scan.prgBanks[i].bank, i, `prgBanks[${i}].bank order`);
      eq(scan.prgBanks[i].prgStart, i * PRG_BANK_SIZE, `prgBanks[${i}].prgStart`);
    }

    // Palette-like (speculative) + CHR stats.
    eq(scan.paletteLikeCandidates.summary.speculative, true, 'real palette-like flagged speculative');
    ok(scan.paletteLikeCandidates.candidates.length > 0, 'real scan palette-like candidates nonempty');
    ok(scan.paletteLikeCandidates.summary.candidateCount === scan.paletteLikeCandidates.candidates.length, 'real palette-like count matches array');
    for (const pc of scan.paletteLikeCandidates.candidates) {
      ok(pc.length >= 16, 'palette-like candidate length >= 16');
      ok(pc.prgOffset >= 0 && pc.prgOffset + pc.length <= PRG_TOTAL_SIZE, 'palette-like candidate within PRG');
      ok(pc.fileOffset === pc.prgOffset + rom.header.prgOffset, 'palette-like candidate file offset');
      ok(pc.zeroRatio <= 0.25, 'palette-like candidate zero ratio within criteria');
      ok(pc.valuesTruncated ? pc.valuesPreviewLength === 64 : pc.valuesPreviewLength === pc.length, 'palette-like preview length consistent');
    }
    eq(scan.chrStats.size, ROM_IDENTITY.chrSize, 'real scan chr size');
    ok(scan.chrStats.entropyBitsPerByte > 0, 'real scan chr entropy > 0');

    // Deterministic serialization/report in-process.
    const jsonA = serializeScanJson(scan);
    const reportA = renderScanReport(scan);
    ok(jsonA.endsWith('\n'), 'serialized scan JSON ends with LF');
    ok(!jsonA.includes('\r'), 'serialized scan JSON has no CR');
    ok(reportA.endsWith('\n'), 'report ends with LF');
    ok(!reportA.includes('\r'), 'report has no CR');
    ok(reportA.includes('# Punch-Out ROM Scan Report'), 'report title');
    ok(reportA.includes('## PRG bank summaries'), 'report bank summaries section');
    ok(reportA.includes('## ASCII strings'), 'report strings section');
    ok(reportA.includes('### All distinct strings of length >= 5'), 'report all strings section');
    ok(reportA.includes('## Pointer-like 16-bit LE table candidates'), 'report pointer section');
    ok(reportA.includes('## Palette-like byte-run candidates (speculative)'), 'report palette section');
    const parsedJson = JSON.parse(jsonA);
    eq(parsedJson.schema, SCHEMA, 'parsed serialized JSON schema');
    eq(parsedJson.schemaVersion, SCHEMA_VERSION, 'parsed serialized JSON schema version');

    const scan2 = scanRom(rom, { minString: 4, minPointers: 4 });
    eq(serializeScanJson(scan2), jsonA, 'repeat scanRom serialization identical');
    eq(renderScanReport(scan2), reportA, 'repeat renderScanReport identical');

    // CLI output shape + repeat-run determinism.
    const outA = path.join(tmpRoot, 'outA');
    const outB = path.join(tmpRoot, 'outB');
    const argsBase = ['--min-string', '5', '--min-pointers', '6'];
    const runA = spawnSync(process.execPath, [CLI_PATH, ...argsBase, '--out', outA], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
    });
    eq(runA.status, 0, 'CLI run A exit 0');
    ok(/ROM scan complete:/.test(runA.stdout), 'CLI run A prints summary');
    const jsonPathA = path.join(outA, 'scan.json');
    const reportPathA = path.join(outA, 'scan-report.md');
    ok(fs.existsSync(jsonPathA) && fs.existsSync(reportPathA), 'CLI run A writes scan.json and scan-report.md');
    const cliJsonText = fs.readFileSync(jsonPathA, 'utf8');
    const cliReportText = fs.readFileSync(reportPathA, 'utf8');
    ok(cliJsonText.endsWith('\n') && !cliJsonText.includes('\r'), 'CLI scan.json LF-only');
    ok(cliReportText.endsWith('\n') && !cliReportText.includes('\r'), 'CLI scan-report.md LF-only');
    const cliJson = JSON.parse(cliJsonText);
    eq(cliJson.schema, SCHEMA, 'CLI JSON schema');
    eq(cliJson.schemaVersion, SCHEMA_VERSION, 'CLI JSON schema version');
    eq(cliJson.options.minString, 5, 'CLI honors --min-string');
    eq(cliJson.options.minPointers, 6, 'CLI honors --min-pointers');
    eq(cliJson.rom.matchesFrozenIdentity, true, 'CLI JSON frozen identity');
    ok(cliJson.strings.entries.every((e) => e.length >= 5), 'CLI JSON strings respect min-string 5');
    ok(cliJson.strings.entries.some((e) => e.length >= 5), 'CLI JSON strings nonempty');
    ok(cliJson.pointerCandidates.candidates.every((c) => c.count >= 6), 'CLI JSON pointers respect min-pointers 6');
    ok(cliJson.pointerCandidates.candidates.length > 0, 'CLI JSON pointers nonempty');
    eq(cliJson.prgBanks.length, 16, 'CLI JSON prgBanks length');
    eq(cliJson.chrStats.size, ROM_IDENTITY.chrSize, 'CLI JSON chr size');
    eq(cliJson.paletteLikeCandidates.summary.speculative, true, 'CLI JSON palette speculative');

    const runB = spawnSync(process.execPath, [CLI_PATH, ...argsBase, '--out', outB], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
    });
    eq(runB.status, 0, 'CLI run B exit 0');
    const jsonBytesA = fs.readFileSync(jsonPathA);
    const jsonBytesB = fs.readFileSync(path.join(outB, 'scan.json'));
    const reportBytesA = fs.readFileSync(reportPathA);
    const reportBytesB = fs.readFileSync(path.join(outB, 'scan-report.md'));
    ok(jsonBytesA.equals(jsonBytesB), 'CLI repeat run scan.json byte-identical');
    ok(reportBytesA.equals(reportBytesB), 'CLI repeat run scan-report.md byte-identical');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (failures.length) {
  console.error('FAIL punchout rom scan');
  for (const failure of failures) console.error('  - ' + failure);
  process.exit(1);
}
console.log(`PASS punchout rom scan (${checks} checks)`);
