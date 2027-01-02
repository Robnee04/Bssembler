#!/usr/bin/env node
// Standalone test for the Punch-Out NES Rev 1 computed-dispatch recovery tool.
// Node built-ins only; fast (< ~15s). Exit 1 on any failed check.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRom, ROM_IDENTITY, DEFAULT_ROM_PATH } from '../tools/punchout/rom.mjs';
import * as tool from '../tools/punchout/dispatch-recovery.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const TOOL_PATH = path.join(REPO_ROOT, 'tools', 'punchout', 'dispatch-recovery.mjs');
const ROM_PATH = process.env.PUNCHOUT_ROM || DEFAULT_ROM_PATH;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
  } else {
    failed++;
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function writeLe16(values) {
  const out = Buffer.alloc(values.length * 2);
  for (let i = 0; i < values.length; i++) {
    out[i * 2] = values[i] & 0xff;
    out[i * 2 + 1] = (values[i] >> 8) & 0xff;
  }
  return out;
}

function readU16(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8);
}

function listFilesRecursive(dir) {
  const out = [];
  const walk = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, childRel);
      else out.push(childRel);
    }
  };
  walk(dir, '');
  return out.sort();
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-dispatch-recovery-'));

try {
  // -------------------------------------------------------------------------
  // ROM identity
  // -------------------------------------------------------------------------
  const rom = loadRom(ROM_PATH);
  check('rom size', rom.bytes.length === 262160, `got ${rom.bytes.length}`);
  check('rom sha256', rom.sha256 === ROM_IDENTITY.sha256, rom.sha256);
  check('rom mapper', rom.header.mapper === 9, String(rom.header.mapper));
  check('rom prg size', rom.prg.length === 131072, String(rom.prg.length));
  check('rom prg bank count', rom.prgBanks.length === 16, String(rom.prgBanks.length));
  check(
    'rom prg sha256',
    rom.prgSha256 === 'f6df2e41658aaac6aa2564844d96a04616fd8640a5231f2535633b6024c47295',
    rom.prgSha256,
  );
  check(
    'reset vector',
    readU16(rom.prg, rom.prg.length - 4) === 0xa000,
    readU16(rom.prg, rom.prg.length - 4).toString(16),
  );
  check(
    'nmi vector',
    readU16(rom.prg, rom.prg.length - 6) === 0xa008,
    readU16(rom.prg, rom.prg.length - 6).toString(16),
  );

  // -------------------------------------------------------------------------
  // Dispatcher signature recognizer
  // -------------------------------------------------------------------------
  check('dispatcher signature length', tool.DISPATCHER_LENGTH === 29, String(tool.DISPATCHER_LENGTH));
  check(
    'dispatcher signature byte layout',
    tool.DISPATCHER_SIGNATURE[0] === 0x8c &&
      tool.DISPATCHER_SIGNATURE[1] === 0xc9 &&
      tool.DISPATCHER_SIGNATURE[2] === 0x04 &&
      tool.DISPATCHER_SIGNATURE[26] === 0x6c &&
      tool.DISPATCHER_SIGNATURE[27] === 0xee &&
      tool.DISPATCHER_SIGNATURE[28] === 0x00,
  );
  const syntheticSig = Buffer.from([0x11, 0x22, 0x33, ...tool.DISPATCHER_SIGNATURE, 0x44, ...tool.DISPATCHER_SIGNATURE, 0x55]);
  const syntheticOffsets = tool.findSignatureOffsets(syntheticSig);
  check(
    'signature finder synthetic offsets',
    JSON.stringify(syntheticOffsets) === JSON.stringify([3, 3 + 29 + 1]),
    JSON.stringify(syntheticOffsets),
  );

  const copies = tool.findDispatcherCopies(rom);
  check('dispatcher copy count', copies.length === 3, String(copies.length));
  check(
    'dispatcher copy addresses',
    JSON.stringify(copies.map((c) => c.address)) === JSON.stringify([0x860f, 0x9134, 0xaed4]),
    JSON.stringify(copies.map((c) => c.address.toString(16))),
  );
  check(
    'dispatcher copy banks',
    JSON.stringify(copies.map((c) => c.bank)) === JSON.stringify([11, 7, 13]),
    JSON.stringify(copies.map((c) => c.bank)),
  );
  for (const copy of copies) {
    const base = copy.bank >= 13 ? 0xa000 + (copy.bank - 13) * 8192 : 0x8000;
    const local = copy.address - base;
    const buf = rom.prgBanks[copy.bank];
    let match = true;
    for (let i = 0; i < 29; i++) {
      if (buf[local + i] !== tool.DISPATCHER_SIGNATURE[i]) match = false;
    }
    check(`dispatcher bytes at $${copy.address.toString(16)}`, match);
  }
  check(
    'dispatcher semantics fields',
    typeof tool.DISPATCHER_SEMANTICS.tableEncoding === 'string' &&
      tool.DISPATCHER_SEMANTICS.tableBase.includes('jsrAddress + 3') &&
      tool.DISPATCHER_SEMANTICS.targetJump.includes('JMP ($00EE)'),
  );

  // -------------------------------------------------------------------------
  // Inline table recognizer on synthetic fixtures
  // -------------------------------------------------------------------------
  {
    const fixture = writeLe16([0x8040, 0x0000, 0x8041, 0x1234, 0x8050]);
    const decoded = tool.decodeInlineTable(fixture, 0x9000, 0x8000, 0x9fff);
    check('synthetic table entry count', decoded.entryCount === 3, String(decoded.entryCount));
    check('synthetic table target count', decoded.targetCount === 2, String(decoded.targetCount));
    check('synthetic table null count', decoded.nullEntryCount === 1, String(decoded.nullEntryCount));
    check('synthetic table end', decoded.tableEnd === 0x9006, `$${decoded.tableEnd.toString(16)}`);
    check('synthetic table byte length', decoded.byteLength === 6, String(decoded.byteLength));
    check(
      'synthetic table entries statuses',
      decoded.entries[0].status === 'resolved' &&
        decoded.entries[0].target === 0x8040 &&
        decoded.entries[1].status === 'null-entry' &&
        decoded.entries[1].target === null &&
        decoded.entries[2].status === 'resolved' &&
        decoded.entries[2].target === 0x8041,
    );
    check(
      'synthetic table stop word',
      decoded.stop && decoded.stop.entryIndex === 3 && decoded.stop.value === 0x1234,
      JSON.stringify(decoded.stop),
    );
    check(
      'synthetic table bytes hex',
      decoded.tableBytesHex === '40 80 00 00 41 80',
      decoded.tableBytesHex,
    );
    check('synthetic table entry0 not end', decoded.entry0EqualsEnd === false);

    const trailingNull = writeLe16([0x8040, 0x0000, 0x0000, 0x1234]);
    const trimmed = tool.decodeInlineTable(trailingNull, 0x9000, 0x8000, 0x9fff);
    check('synthetic trailing null trim', trimmed.entryCount === 1 && trimmed.tableEnd === 0x9002);
    check('synthetic trailing null entry0 equals end', trimmed.entry0EqualsEnd === false);

    const entry0IsEnd = writeLe16([0x9004, 0x9010, 0x1234]);
    const aligned = tool.decodeInlineTable(entry0IsEnd, 0x9000, 0x8000, 0x9fff);
    check(
      'synthetic entry0 equals end detection',
      aligned.entry0EqualsEnd === true && aligned.tableEnd === 0x9004,
      `end=$${aligned.tableEnd.toString(16)}`,
    );

    const outOfRange = writeLe16([0x1234]);
    const stopped = tool.decodeInlineTable(outOfRange, 0x9000, 0x8000, 0x9fff);
    check(
      'synthetic immediate invalid word',
      stopped.entryCount === 0 && stopped.stop && stopped.stop.value === 0x1234,
    );
  }

  // -------------------------------------------------------------------------
  // Real recovery via library API, run twice for deterministic outputs
  // -------------------------------------------------------------------------
  const out1 = path.join(tempRoot, 'run1');
  const out2 = path.join(tempRoot, 'run2');
  const run1 = tool.runRecovery({ romPath: ROM_PATH, outDir: out1 });
  const run2 = tool.runRecovery({ romPath: ROM_PATH, outDir: out2 });
  const report = run1.report;

  check('report schema', report.schema === tool.SCHEMA, report.schema);
  check('report tool name', report.tool && report.tool.name === tool.TOOL_NAME);
  check('report rom sha256', report.rom.sha256 === ROM_IDENTITY.sha256);
  check('report dispatcher copies', report.dispatcherCopies === 3);

  // -------------------------------------------------------------------------
  // Call sites and inline tables
  // -------------------------------------------------------------------------
  const expectedSites = [
    { site: 0x8335, dispatcher: 0x860f, count: 16, nulls: 0, bank: 11 },
    { site: 0x83af, dispatcher: 0x860f, count: 14, nulls: 0, bank: 11 },
    { site: 0x84ed, dispatcher: 0x860f, count: 16, nulls: 2, bank: 11 },
    { site: 0x8abf, dispatcher: 0x9134, count: 8, nulls: 2, bank: 7 },
    { site: 0xb1b8, dispatcher: 0xaed4, count: 3, nulls: 0, bank: 13 },
    { site: 0xb23d, dispatcher: 0xaed4, count: 5, nulls: 0, bank: 13 },
    { site: 0xb53c, dispatcher: 0xaed4, count: 5, nulls: 0, bank: 13 },
    { site: 0xc55f, dispatcher: 0xaed4, count: 16, nulls: 0, bank: 14 },
    { site: 0xc671, dispatcher: 0xaed4, count: 13, nulls: 4, bank: 14 },
    { site: 0xc721, dispatcher: 0xaed4, count: 16, nulls: 0, bank: 14 },
  ];
  check('call site count', report.callSites.length === 10, String(report.callSites.length));
  check('rejected call site candidates zero', report.rejectedCallSiteCandidates.length === 0);
  for (const expected of expectedSites) {
    const site = report.callSites.find((s) => s.jsrAddress === expected.site);
    check(
      `site $${expected.site.toString(16)} present`,
      Boolean(site),
    );
    if (!site) continue;
    check(
      `site $${expected.site.toString(16)} metadata`,
      site.dispatcherAddress === expected.dispatcher &&
        site.bank === expected.bank &&
        site.tableBase === expected.site + 3 &&
        site.entryCount === expected.count &&
        site.nullEntryCount === expected.nulls &&
        site.byteLength === expected.count * 2 &&
        site.tableEnd === site.tableBase + expected.count * 2,
      JSON.stringify({
        dispatcher: site.dispatcherAddress,
        bank: site.bank,
        base: site.tableBase,
        count: site.entryCount,
        nulls: site.nullEntryCount,
      }),
    );
    check(
      `site $${expected.site.toString(16)} entries window/status`,
      site.entries.every(
        (e) =>
          (e.status === 'resolved' &&
            ((expected.bank >= 13 && e.target >= 0xa000 && e.target <= 0xffff) ||
              (expected.bank <= 12 && e.target >= 0x8000 && e.target <= 0x9fff))) ||
          (e.status === 'null-entry' && e.target === null && e.value === 0),
      ),
    );
    check(
      `site $${expected.site.toString(16)} table bytes length`,
      site.tableBytesHex.split(' ').length === expected.count * 2,
    );
  }
  const b1b8 = report.callSites.find((s) => s.jsrAddress === 0xb1b8);
  check(
    'site $B1B8 targets',
    JSON.stringify(b1b8.entries.map((e) => e.target)) ===
      JSON.stringify([0xb1c1, 0xb1ce, 0xb1df]),
    JSON.stringify(b1b8.entries.map((e) => e.target)),
  );
  check('site $B1B8 entry0EqualsEnd', b1b8.entry0EqualsEnd === true);
  const c671 = report.callSites.find((s) => s.jsrAddress === 0xc671);
  check(
    'site $C671 null indices',
    JSON.stringify(
      c671.entries.filter((e) => e.status === 'null-entry').map((e) => e.index),
    ) === JSON.stringify([2, 3, 10, 11]),
  );
  const c55f = report.callSites.find((s) => s.jsrAddress === 0xc55f);
  check(
    'site $C55F has 16 resolved entries and duplicate C670 targets',
    c55f.entries.length === 16 &&
      c55f.entries.filter((e) => e.target === 0xc670).length === 4 &&
      c55f.entries[9].target === 0xc600 &&
      c55f.entries[15].target === 0xc720,
  );
  check(
    'call site table ranges disjoint',
    report.callSites.every((site, i) => {
      for (let j = i + 1; j < report.callSites.length; j++) {
        const other = report.callSites[j];
        if (site.tableBase <= other.tableEnd - 1 && other.tableBase <= site.tableEnd - 1) {
          return false;
        }
      }
      return true;
    }),
  );
  check('null dispatch entries total 8', report.unknowns.nullDispatchEntryCount === 8);
  check(
    'null dispatch entry sites/counts',
    report.unknowns.nullDispatchEntries.filter((e) => e.bank === 14).length === 4 &&
      report.unknowns.nullDispatchEntries.filter((e) => e.bank === 7).length === 2 &&
      report.unknowns.nullDispatchEntries.filter((e) => e.bank === 11).length === 2,
  );

  // -------------------------------------------------------------------------
  // Fixed-window before/after coverage
  // -------------------------------------------------------------------------
  const before = report.fixed.baseline.coverage;
  const after = report.fixed.coverage;
  check('baseline instructionCount 6123', before.instructionCount === 6123, String(before.instructionCount));
  check('baseline codeInstructionCount 6122', before.codeInstructionCount === 6122);
  check('baseline labelCount 786', before.labelCount === 786, String(before.labelCount));
  check('baseline xrefCount 1425', before.xrefCount === 1425, String(before.xrefCount));
  check('baseline conflictCount 1', before.conflictCount === 1, String(before.conflictCount));
  check('baseline OOW xrefs 46', before.outOfWindowXrefCount === 46, String(before.outOfWindowXrefCount));
  check('baseline code bytes 12571', before.codeBytes === 12571, String(before.codeBytes));
  check('baseline code percent 51.15', before.codePercent === 51.15, String(before.codePercent));
  check('after instructionCount 6876', after.instructionCount === 6876, String(after.instructionCount));
  check('after codeInstructionCount 6876', after.codeInstructionCount === 6876, String(after.codeInstructionCount));
  check('after dataInstructionCount 0', after.dataInstructionCount === 0);
  check('after code bytes 14100', after.codeBytes === 14100, String(after.codeBytes));
  check('after code percent 57.37', after.codePercent === 57.37, String(after.codePercent));
  check('after labelCount 954', after.labelCount === 954, String(after.labelCount));
  check('after xrefCount 1586', after.xrefCount === 1586, String(after.xrefCount));
  check('after conflictCount 0', after.conflictCount === 0, String(after.conflictCount));
  check('after rawDataBytes 0', after.rawDataBytes === 0, String(after.rawDataBytes));
  check('after excludedDataBytes 132', after.excludedDataBytes === 132, String(after.excludedDataBytes));
  check('after outOfWindowXrefCount 46', after.outOfWindowXrefCount === 46);
  check('after indirectJumpCount 1', after.indirectJumpCount === 1);
  check('after coverage improved', after.codePercent > before.codePercent && after.codeBytes > before.codeBytes);
  check('delta instructionCount 753', report.fixed.delta.instructionCount === 753, String(report.fixed.delta.instructionCount));
  check('delta conflictCount -1', report.fixed.delta.conflictCount === -1, String(report.fixed.delta.conflictCount));
  check('delta xrefCount 161', report.fixed.delta.xrefCount === 161, String(report.fixed.delta.xrefCount));
  check('recoveredInstructionCount 781', report.fixed.recoveredInstructionCount === 781, String(report.fixed.recoveredInstructionCount));
  check('droppedInstructionCount 28', report.fixed.droppedInstructionCount === 28, String(report.fixed.droppedInstructionCount));
  check(
    'all dropped instructions overlap dispatch-table data or recovered code',
    report.fixed.droppedInstructions.every(
      (i) => i.overlapsDispatchTable === true || i.overlapsRecoveredInstruction === true,
    ) &&
      report.fixed.droppedInstructions.filter((i) => i.insideDispatchTable).length === 26,
  );
  check(
    'fixed labels count matches coverage',
    Object.keys(report.fixed.labels).length === after.labelCount,
  );
  check(
    'fixed label names unique',
    new Set(Object.values(report.fixed.labels)).size === Object.keys(report.fixed.labels).length,
  );
  check('fixed recovered labels > 0', report.fixed.recoveredLabelCount > 0);
  check('fixed recovered xrefs > 0', report.fixed.recoveredXrefCount > 0);
  check(
    'fixed recovered xrefs count matches subset',
    report.fixed.recoveredXrefs.length === report.fixed.recoveredXrefCount,
  );
  check(
    'fixed conflicts array empty',
    Array.isArray(report.fixed.conflicts) && report.fixed.conflicts.length === 0,
  );
  check(
    'fixed dispatch data ranges count',
    report.fixed.dataRanges.filter((r) => r.kind === 'dispatch-inline-table').length === 6 &&
      report.fixed.dataRanges.filter((r) => r.kind === 'embedded-data-table').length === 1,
  );
  check(
    'fixed data ranges disjoint from each other',
    report.fixed.dataRanges.every((r, i) => {
      if (r.start > r.end) return false;
      for (let j = i + 1; j < report.fixed.dataRanges.length; j++) {
        const o = report.fixed.dataRanges[j];
        if (r.start <= o.end && o.start <= r.end) return false;
      }
      return true;
    }),
  );
  const fixedBuf = rom.prg.subarray(13 * 8192, 16 * 8192);
  let fixedBytesMatch = true;
  let fixedSortedNoOverlap = true;
  let previousEnd = -1;
  for (const insn of report.fixed.recoveredInstructions) {
    if (insn.address <= previousEnd) fixedSortedNoOverlap = false;
    previousEnd = insn.address + insn.length - 1;
    for (let i = 0; i < insn.length; i++) {
      if (fixedBuf[insn.address + i - 0xa000] !== insn.bytes[i]) fixedBytesMatch = false;
    }
  }
  check('fixed recovered instructions bytes match ROM', fixedBytesMatch);
  check('fixed recovered instructions sorted non-overlapping', fixedSortedNoOverlap);
  check(
    'fixed recovered instructions do not overlap dispatch table ranges',
    report.fixed.recoveredInstructions.every(
      (insn) =>
        !report.fixed.dataRanges.some(
          (r) => insn.address <= r.end && insn.address + insn.length - 1 >= r.start,
        ),
    ),
  );

  const named = (label) => report.fixed.namedRegions.find((r) => r.label === label);
  const b27a = named('$B27A-$B2FF');
  const b300 = named('$B300-$B3FF');
  const c600 = named('$C600-$C7FF');
  const f400 = named('$F400-$F53B');
  const ffd0 = named('$FFD0-$FFD8');
  check('named region $B27A-$B2FF fully recovered code', b27a && b27a.unvisitedBytes === 0 && b27a.codeBytes === 134);
  check(
    'named region $B300-$B3FF accounted 100%',
    b300 &&
      b300.unvisitedBytes === 0 &&
      b300.codeBytes === 240 &&
      b300.excludedDataBytes === 16 &&
      b300.instructionCount === 119 &&
      b300.accountedPercent === 100,
  );
  check(
    'named region $C600-$C7FF accounted 100%',
    c600 &&
      c600.unvisitedBytes === 0 &&
      c600.codeBytes === 454 &&
      c600.excludedDataBytes === 58 &&
      c600.instructionCount === 242 &&
      c600.accountedPercent === 100,
  );
  check(
    'named region $F400-$F53B code recovered',
    f400 && f400.codeBytes === 310 && f400.instructionCount === 143,
  );
  check(
    'named region $FFD0-$FFD8 trampolines recovered',
    ffd0 && ffd0.codeBytes === 9 && ffd0.unvisitedBytes === 0 && ffd0.instructionCount === 3,
  );
  check(
    'recovered ranges include B300/C600/F400/FFD0 areas',
    report.fixed.recoveredRanges.some((r) => r.start <= 0xb300 && r.end >= 0xb300) &&
      report.fixed.recoveredRanges.some((r) => r.start <= 0xc600 && r.end >= 0xc600) &&
      report.fixed.recoveredRanges.some((r) => r.start <= 0xf400 && r.end >= 0xf400) &&
      report.fixed.recoveredRanges.some((r) => r.start === 0xffd0),
  );
  check(
    'fixed recovered instruction sample $B1C1',
    report.fixed.recoveredInstructions.some(
      (i) => i.address === 0xb1c1 && i.mnemonic === 'STX' && i.bytes[0] === 0x86 && i.bytes[1] === 0x39,
    ),
  );
  check(
    'fixed recovered instruction sample $C600',
    report.fixed.recoveredInstructions.some((i) => i.address === 0xc600 && i.mnemonic === 'STX'),
  );

  // -------------------------------------------------------------------------
  // OOW xref resolution
  // -------------------------------------------------------------------------
  const oow = report.fixed.oowXrefs;
  check('OOW xref count 46', oow.count === 46, String(oow.count));
  check('OOW resolved 46/46', oow.resolvedCount === 46 && oow.unresolvedCount === 0);
  check(
    'OOW by-bank counts',
    JSON.stringify(oow.byBank) === JSON.stringify({ 6: 1, 7: 35, 8: 3, 9: 1, 10: 1, 11: 5 }),
    JSON.stringify(oow.byBank),
  );
  check(
    'all OOW entries resolved and target recovered',
    oow.entries.every((e) => e.status === 'resolved' && e.targetRecovered === true && e.selector !== null),
  );
  const a328 = oow.entries.find((e) => e.from === 0xa328);
  check(
    '$A328 OOW xref resolved to bank 7 slot 9 -> $8DED',
    a328 &&
      a328.to === 0x801b &&
      a328.bank === 7 &&
      a328.slotIndex === 9 &&
      a328.resolvedTarget === 0x8ded &&
      a328.selector.includes('$AA54'),
    JSON.stringify(a328),
  );
  check(
    'every bank-7 OOW target is a slot address',
    oow.entries
      .filter((e) => e.bank === 7)
      .every((e) =>
        report.entryPointVerification.bank07.slots.some((slot) => slot.address === e.to),
      ),
  );

  // -------------------------------------------------------------------------
  // Bank-7 dispatch table: all 31 slots
  // -------------------------------------------------------------------------
  const b7 = report.entryPointVerification.bank07;
  check('bank-7 slot count 31', b7.slots.length === 31 && b7.jmpDispatchTable.slotCount === 31);
  check('bank-7 summary counts', b7.jmpDispatchTable.summary.jmpSlotCount === 30 && b7.jmpDispatchTable.summary.unusedSlotCount === 1 && b7.jmpDispatchTable.summary.unresolvedSlotCount === 0);
  check('bank-7 fully resolved', b7.jmpDispatchTable.summary.fullyResolved === true && b7.allSlotsResolved === true);
  check('bank-7 resolvedOrUnused 31', b7.jmpDispatchTable.summary.resolvedOrUnusedCount === 31);
  check(
    'bank-7 slot addresses',
    b7.slots.every((s, i) => s.slotIndex === i && s.address === 0x8000 + 3 * i),
  );
  const b7Unused = b7.slots.filter((s) => s.status === 'unused');
  check(
    'bank-7 unused slot $8018 zero-filled',
    b7Unused.length === 1 &&
      b7Unused[0].address === 0x8018 &&
      b7Unused[0].slotIndex === 8 &&
      b7Unused[0].rawBytes.join(',') === '0,0,0' &&
      b7Unused[0].target === null &&
      b7Unused[0].resolvedTarget === null,
  );
  const b7Jmp = b7.slots.filter((s) => s.status === 'resolved');
  check(
    'bank-7 JMP slots raw opcode 4C',
    b7Jmp.every((s) => s.opcode === 0x4c && s.rawBytes[0] === 0x4c && s.rawBytes.length === 3),
  );
  check(
    'bank-7 in-bank slot targets within bank window',
    b7Jmp
      .filter((s) => s.trampoline === null)
      .every((s) => s.target >= 0x8000 && s.target <= 0x9fff && s.resolvedTarget === s.target),
  );
  for (const [index, trampAddr, finalAddr, bytes] of [
    [27, 0xffd0, 0xb27a, '4C 7A B2'],
    [28, 0xffd3, 0xb283, '4C 83 B2'],
    [29, 0xffd6, 0xb28f, '4C 8F B2'],
  ]) {
    const slot = b7.slots[index];
    check(
      `bank-7 slot ${index} trampoline $${trampAddr.toString(16)} -> $${finalAddr.toString(16)}`,
      slot &&
        slot.address === 0x8000 + 3 * index &&
        slot.target === trampAddr &&
        slot.resolvedTarget === finalAddr &&
        slot.trampoline &&
        slot.trampoline.address === trampAddr &&
        slot.trampoline.target === finalAddr &&
        slot.trampoline.bytesHex === bytes &&
        slot.trampoline.valid === true,
      JSON.stringify(slot),
    );
  }
  // Verify trampoline bytes against real ROM.
  {
    const fixedOffset = (addr) => 13 * 8192 + (addr - 0xa000);
    check(
      'bank-7 trampoline bytes match ROM',
      [0xffd0, 0xffd3, 0xffd6].every((addr) => {
        const target = readU16(rom.prg, fixedOffset(addr) + 1);
        return rom.prg[fixedOffset(addr)] === 0x4c && target >= 0xa000 && target <= 0xffff;
      }),
    );
  }
  check(
    'bank-7 OOW callers count 35 all resolved',
    b7.oowCallerCount === 35 && b7.oowCallers.every((e) => e.status === 'resolved'),
  );
  check(
    'bank-7 recovered report',
    report.banks['bank-07'].recovered === true &&
      report.banks['bank-07'].coverage.instructionCount === 1758 &&
      report.banks['bank-07'].coverage.codeBytes === 3699 &&
      report.banks['bank-07'].coverage.conflictCount === 0 &&
      report.banks['bank-07'].coverage.rawDataBytes === 0,
  );
  check(
    'bank-7 data ranges include JMP table and inline table',
    report.banks['bank-07'].dataRanges.some((r) => r.kind === 'jmp-dispatch-table' && r.start === 0x8000 && r.end === 0x805c) &&
      report.banks['bank-07'].dataRanges.some((r) => r.kind === 'dispatch-inline-table' && r.start === 0x8ac2 && r.end === 0x8ad1),
  );
  check(
    'bank-7 dispatch site $8ABF entries',
    report.banks['bank-07'].dispatchSites.length === 1 &&
      report.banks['bank-07'].dispatchSites[0].jsrAddress === 0x8abf &&
      report.banks['bank-07'].dispatchSites[0].entryCount === 8 &&
      report.banks['bank-07'].dispatchSites[0].nullEntryCount === 2,
  );
  check(
    'bank-7 instructions bytes match ROM and non-overlapping',
    (() => {
      const buf = rom.prgBanks[7];
      const insns = report.banks['bank-07'].instructions;
      let prevEnd = -1;
      for (const insn of insns) {
        if (insn.address <= prevEnd || insn.kind !== 'code') return false;
        prevEnd = insn.address + insn.length - 1;
        for (let i = 0; i < insn.length; i++) {
          if (buf[insn.address + i - 0x8000] !== insn.bytes[i]) return false;
        }
      }
      return insns.length > 0;
    })(),
  );

  // -------------------------------------------------------------------------
  // Bank 8/9/10/11/12 entry-point verification
  // -------------------------------------------------------------------------
  const ep = report.entryPointVerification;
  check(
    'bank 8 entry $8000 verified LDA #$C0',
    ep.bank08.verified === true &&
      ep.bank08.entryPoints.includes(0x8000) &&
      ep.bank08.firstInstructions[0].address === 0x8000 &&
      ep.bank08.firstInstructions[0].mnemonic === 'LDA' &&
      ep.bank08.firstInstructions[0].mode === 'imm' &&
      ep.bank08.firstInstructions[0].operandValue === 0xc0 &&
      ep.bank08.sources.length === 3 &&
      ep.bank08.sources.every((s) => s.bank === 8 && s.to === 0x8000 && s.status === 'resolved'),
  );
  check(
    'bank 8 recovered coverage',
    report.banks['bank-08'].recovered &&
      report.banks['bank-08'].coverage.instructionCount === 1400 &&
      report.banks['bank-08'].coverage.codeBytes === 3212 &&
      report.banks['bank-08'].coverage.conflictCount === 0,
  );
  check(
    'bank 9 entry $800E verified JMP $824B -> LDX #$20',
    ep.bank09.verified === true &&
      ep.bank09.entryPoints.includes(0x800e) &&
      ep.bank09.firstInstructions[0].address === 0x800e &&
      ep.bank09.firstInstructions[0].mnemonic === 'JMP' &&
      ep.bank09.firstInstructions[0].operandValue === 0x824b &&
      ep.bank09.firstInstructions[1].address === 0x824b &&
      ep.bank09.firstInstructions[1].mnemonic === 'LDX' &&
      ep.bank09.firstInstructions[1].operandValue === 0x20 &&
      ep.bank09.sources.length === 1 &&
      ep.bank09.sources[0].from === 0xb6a7,
  );
  check(
    'bank 9 recovered coverage',
    report.banks['bank-09'].recovered &&
      report.banks['bank-09'].coverage.instructionCount === 21 &&
      report.banks['bank-09'].coverage.codeBytes === 43 &&
      report.banks['bank-09'].coverage.conflictCount === 0,
  );
  check(
    'bank 10 entry $8000 verified JMP $8087 -> TAX',
    ep.bank10.verified === true &&
      ep.bank10.entryPoints.includes(0x8000) &&
      ep.bank10.firstInstructions[0].address === 0x8000 &&
      ep.bank10.firstInstructions[0].mnemonic === 'JMP' &&
      ep.bank10.firstInstructions[0].operandValue === 0x8087 &&
      ep.bank10.firstInstructions[1].address === 0x8087 &&
      ep.bank10.firstInstructions[1].mnemonic === 'TAX' &&
      ep.bank10.sources.length === 1 &&
      ep.bank10.sources[0].from === 0xbe11,
  );
  check(
    'bank 10 recovered coverage',
    report.banks['bank-10'].recovered &&
      report.banks['bank-10'].coverage.instructionCount === 159 &&
      report.banks['bank-10'].coverage.codeBytes === 347 &&
      report.banks['bank-10'].coverage.conflictCount === 0,
  );
  check(
    'bank 11 JMP table 4 slots targets',
    ep.bank11.verified === true &&
      ep.bank11.slots.length === 4 &&
      JSON.stringify(ep.bank11.slots.map((s) => s.target)) ===
        JSON.stringify([0x8020, 0x8119, 0x8319, 0x8280]) &&
      ep.bank11.slots.every((s) => s.status === 'resolved' && s.trampoline === null),
  );
  check(
    'bank 11 OOW sources 5 resolved',
    ep.bank11.sources.length === 5 &&
      ep.bank11.sources.every((s) => s.status === 'resolved' && s.bank === 11),
  );
  check(
    'bank 11 dispatch sites 3 using dispatcher $860F',
    report.callSites.filter((s) => s.bank === 11).length === 3 &&
      report.callSites
        .filter((s) => s.bank === 11)
        .every((s) => s.dispatcherAddress === 0x860f),
  );
  check(
    'bank 11 recovered coverage',
    report.banks['bank-11'].recovered &&
      report.banks['bank-11'].coverage.instructionCount === 745 &&
      report.banks['bank-11'].coverage.codeBytes === 1444 &&
      report.banks['bank-11'].coverage.conflictCount === 0 &&
      report.banks['bank-11'].dataRanges.filter((r) => r.kind === 'dispatch-inline-table').length === 3 &&
      report.banks['bank-11'].dataRanges.some((r) => r.kind === 'jmp-dispatch-table' && r.start === 0x8000 && r.end === 0x800b),
  );
  check(
    'bank 12 data-only verified with corrected $A328 xref',
    ep.bank12.dataOnly === true &&
      ep.bank12.executableEntryFound === false &&
      ep.bank12.verified === true &&
      ep.bank12.entryPoints.length === 0 &&
      ep.bank12.pointerTableAt8000[0] === 0x9170 &&
      ep.bank12.correctedOwXref &&
      ep.bank12.correctedOwXref.bank === 7 &&
      ep.bank12.correctedOwXref.resolvedTarget === 0x8ded,
  );
  check(
    'bank 12 report not recovered / no dispatch sites',
    report.banks['bank-12'].recovered === false &&
      report.banks['bank-12'].dispatchSites.length === 0 &&
      report.banks['bank-12'].jmpDispatchTable === null,
  );
  check(
    'bank 6 extra OOW entry verified',
    ep.bank06.verified === true &&
      ep.bank06.firstInstructions[0].address === 0x9000 &&
      report.banks['bank-06'].recovered &&
      report.banks['bank-06'].coverage.instructionCount === 94 &&
      report.banks['bank-06'].coverage.codeBytes === 229 &&
      report.banks['bank-06'].coverage.conflictCount === 0,
  );
  for (const bankId of ['bank-06', 'bank-07', 'bank-08', 'bank-09', 'bank-10', 'bank-11']) {
    const bankReport = report.banks[bankId];
    check(
      `${bankId} instructions bytes match ROM`,
      (() => {
        const bankNumber = Number(bankId.slice(-2));
        const buf = rom.prgBanks[bankNumber];
        let prevEnd = -1;
        for (const insn of bankReport.instructions) {
          if (insn.address <= prevEnd || insn.kind !== 'code') return false;
          prevEnd = insn.address + insn.length - 1;
          if (insn.address < 0x8000 || prevEnd > 0x9fff) return false;
          for (let i = 0; i < insn.length; i++) {
            if (buf[insn.address + i - 0x8000] !== insn.bytes[i]) return false;
          }
        }
        return bankReport.instructions.length > 0 && bankReport.coverage.conflictCount === 0;
      })(),
    );
  }
  check(
    'unknowns candidates list includes bank-7/11 helper gaps',
    report.unknowns.unreachableCodeCandidates.some(
      (c) => c.regionId === 'bank-07' && c.start === 0x855a && c.end === 0x8561,
    ) &&
      report.unknowns.unreachableCodeCandidates.some(
        (c) => c.regionId === 'bank-07' && c.start === 0x9128 && c.end === 0x9133,
      ) &&
      report.unknowns.unreachableCodeCandidates.some(
        (c) => c.regionId === 'bank-11' && c.start === 0x8603 && c.end === 0x860e,
      ),
  );

  // -------------------------------------------------------------------------
  // Deterministic outputs / containment / listings
  // -------------------------------------------------------------------------
  const files1 = listFilesRecursive(out1);
  const files2 = listFilesRecursive(out2);
  check('deterministic file list', JSON.stringify(files1) === JSON.stringify(files2));
  const expectedFiles = [
    'bank-06-recovered.asm',
    'bank-07-recovered.asm',
    'bank-08-recovered.asm',
    'bank-09-recovered.asm',
    'bank-10-recovered.asm',
    'bank-11-recovered.asm',
    'bank-12-recovered.asm',
    'bank-13-recovered.asm',
    'bank-14-recovered.asm',
    'bank-15-recovered.asm',
    'fixed-bank-recovered.asm',
    'report.json',
  ].sort();
  check('expected output file set', JSON.stringify(files1) === JSON.stringify(expectedFiles), JSON.stringify(files1));
  let allDeterministic = true;
  for (const file of files1) {
    const a = fs.readFileSync(path.join(out1, ...file.split('/')));
    const b = fs.readFileSync(path.join(out2, ...file.split('/')));
    if (!a.equals(b)) allDeterministic = false;
  }
  check('deterministic output bytes', allDeterministic);
  check('all files contained under outDir', files1.every((file) => !file.includes('..') && !path.isAbsolute(file)));
  check(
    'report listings metadata matches files',
    report.listings.length === expectedFiles.length - 1 &&
      report.listings.every((entry) => {
        const abs = path.join(out1, ...entry.path.split('/'));
        if (!fs.existsSync(abs)) return false;
        const data = fs.readFileSync(abs);
        return data.length === entry.bytes && sha256(data) === entry.sha256;
      }),
  );
  check(
    'default outDir is under punchout-assets/analysis/dispatch',
    tool.DEFAULT_OUT_DIR === path.join(REPO_ROOT, 'punchout-assets', 'analysis', 'dispatch') &&
      path.relative(REPO_ROOT, tool.DEFAULT_OUT_DIR).split(path.sep).join('/') ===
        'punchout-assets/analysis/dispatch',
  );
  const fixedListing = run1.listings['fixed-bank-recovered.asm'];
  const bank7Listing = run1.listings['bank-07-recovered.asm'];
  const bank12Listing = run1.listings['bank-12-recovered.asm'];
  check('all listings use LF endings', Object.values(run1.listings).every((text) => !text.includes('\r')));
  check('all listings end with newline', Object.values(run1.listings).every((text) => text.endsWith('\n')));
  check('fixed listing includes dispatcher call at B1B8', fixedListing.includes('B1B8  20 D4 AE   JSR L_AED4'));
  check('fixed listing recovers B1C1 target code', fixedListing.includes('B1C1  86 39      STX $39'));
  check('fixed listing does not decode inline table as code', !fixedListing.includes('CMP ($B1,X)'));
  check('fixed listing annotates inline dispatch table', fixedListing.includes('; $B1BB-$B1C0  inline computed-dispatch table (data, 3 entries'));
  check('bank-7 listing has JMP table annotation and slot 30', bank7Listing.includes('JMP dispatch table $8000-$805C (data, 31 slots)') && bank7Listing.includes('slot 30 $805A: resolved -> $856F'));
  check('bank-7 listing excludes stub table from instruction lines', !/^8000  4C/m.test(bank7Listing));
  check('bank-12 listing marks data-only bank', /no executable entry point/i.test(bank12Listing));

  // -------------------------------------------------------------------------
  // CLI basics
  // -------------------------------------------------------------------------
  const runCli = (args) =>
    spawnSync(process.execPath, [TOOL_PATH, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  const help = runCli(['--help']);
  check('CLI --help exit 0', help.status === 0, help.stderr);
  check(
    'CLI --help mentions flags',
    ['--out', '--bank', '--json', '--rom', '--help'].every((flag) => help.stdout.includes(flag)),
  );
  const cli7Dir = path.join(tempRoot, 'cli-bank7');
  const cli7 = runCli(['--bank', '7', '--out', cli7Dir, '--rom', ROM_PATH]);
  check('CLI --bank 7 exit 0', cli7.status === 0, cli7.stderr);
  check(
    'CLI --bank 7 writes bank-07 files only',
    JSON.stringify(listFilesRecursive(cli7Dir)) ===
      JSON.stringify(['bank-07-recovered.asm', 'bank-07-report.json'].sort()),
    JSON.stringify(listFilesRecursive(cli7Dir)),
  );
  const cli7Report = JSON.parse(fs.readFileSync(path.join(cli7Dir, 'bank-07-report.json'), 'utf8'));
  check(
    'CLI --bank 7 report selected bank',
    cli7Report.selectedBank === 7 &&
      cli7Report.bank.bank === 7 &&
      cli7Report.bank.recovered === true &&
      cli7Report.bank.instructions.length === 1758,
  );
  const cliJson = runCli(['--json', '--bank', '7', '--out', path.join(tempRoot, 'cli-json'), '--rom', ROM_PATH]);
  check('CLI --json exit 0', cliJson.status === 0, cliJson.stderr);
  let parsedJson = null;
  try {
    parsedJson = JSON.parse(cliJson.stdout);
  } catch (error) {
    check('CLI --json stdout parses', false, error.message);
  }
  if (parsedJson) {
    check(
      'CLI --json stdout is selected-bank report',
      parsedJson.schema === tool.SCHEMA &&
        parsedJson.selectedBank === 7 &&
        parsedJson.bank &&
        parsedJson.bank.recovered === true,
    );
  }
  const cli13Dir = path.join(tempRoot, 'cli-bank13');
  const cli13 = runCli(['--bank', '13', '--out', cli13Dir, '--rom', ROM_PATH]);
  check('CLI --bank 13 exit 0', cli13.status === 0, cli13.stderr);
  const cli13Report = JSON.parse(fs.readFileSync(path.join(cli13Dir, 'bank-13-report.json'), 'utf8'));
  check(
    'CLI --bank 13 slice report',
    cli13Report.selectedBank === 13 &&
      cli13Report.bankSlice &&
      cli13Report.bankSlice.bank === 13 &&
      cli13Report.bankSlice.coverage.totalBytes === 8192 &&
      cli13Report.bankSlice.coverage.conflictCount === 0,
  );
  const cli12Dir = path.join(tempRoot, 'cli-bank12');
  const cli12 = runCli(['--bank', '12', '--out', cli12Dir, '--rom', ROM_PATH]);
  check('CLI --bank 12 exit 0', cli12.status === 0, cli12.stderr);
  const cli12Report = JSON.parse(fs.readFileSync(path.join(cli12Dir, 'bank-12-report.json'), 'utf8'));
  check(
    'CLI --bank 12 data-only report',
    cli12Report.selectedBank === 12 &&
      cli12Report.bank.recovered === false &&
      cli12Report.entryPointVerification.bank12 &&
      cli12Report.entryPointVerification.bank12.dataOnly === true,
  );
  const badBank = runCli(['--bank', '99']);
  check('CLI invalid bank exits nonzero', badBank.status !== 0 && badBank.stderr.includes('--bank'));
  const badArg = runCli(['--definitely-not-a-flag']);
  check('CLI unknown flag exits nonzero', badArg.status !== 0 && badArg.stderr.includes('Unknown argument'));

  // -------------------------------------------------------------------------
  // Cross-check against existing generated static artifacts when available
  // -------------------------------------------------------------------------
  const staticNotesPath = path.join(REPO_ROOT, 'punchout-assets', 'analysis', 'static-notes.json');
  if (fs.existsSync(staticNotesPath)) {
    const notes = JSON.parse(fs.readFileSync(staticNotesPath, 'utf8'));
    const noteSlots = notes.bank7Dispatch.slots;
    check('static notes bank-7 slot count 31', noteSlots.length === 31);
    let slotsMatch = true;
    for (let i = 0; i < noteSlots.length; i++) {
      const n = noteSlots[i];
      const s = b7.slots[i];
      const ns = parseInt(n.slot.slice(1), 16);
      const nt = n.target === null ? null : parseInt(n.target.slice(1), 16);
      const no = parseInt(n.opcode.slice(1), 16);
      if (!s || s.address !== ns || s.target !== nt || s.opcode !== no) slotsMatch = false;
    }
    check('static notes bank-7 slots match recovered slots', slotsMatch);
    const noteOow = notes.fixedBankOowXrefs.items;
    check('static notes OOW count 46', noteOow.length === 46);
    let onlyA328Differs = true;
    let matchedCount = 0;
    for (const n of noteOow) {
      const from = parseInt(n.from.slice(1), 16);
      const ours = oow.entries.find((e) => e.from === from);
      if (!ours) {
        onlyA328Differs = false;
        continue;
      }
      matchedCount++;
      if (n.inferredBank !== ours.bank) {
        if (from === 0xa328 && ours.bank === 7 && n.inferredBank === 12) continue;
        onlyA328Differs = false;
      }
    }
    check('static notes OOW items all resolved by recovery', matchedCount === 46 && onlyA328Differs);
  }
  const existingFixedPath = path.join(REPO_ROOT, 'punchout-assets', 'disasm', 'fixed-bank.json');
  if (fs.existsSync(existingFixedPath)) {
    const existing = JSON.parse(fs.readFileSync(existingFixedPath, 'utf8'));
    check(
      'baseline coverage matches existing fixed-bank.json',
      JSON.stringify(before) === JSON.stringify(existing.coverage),
    );
  }
} catch (error) {
  failed++;
  failures.push(`uncaught exception: ${error && error.stack ? error.stack : String(error)}`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

if (failed > 0) {
  process.stderr.write(`punchout-dispatch-recovery: FAILED\n`);
  for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
  process.exit(1);
}
process.stdout.write(
  `punchout-dispatch-recovery: ${passed} checks passed, 0 failed\n`,
);
