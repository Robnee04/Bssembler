// Standalone deterministic tests for the Punch-Out 6502 disassembler toolkit.
// Run: node tests/punchout-disasm-test.mjs
// Exits 1 on failure and prints the pass/fail count.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  loadRom,
  readLe16,
  cpuAddressToPrgOffset,
} from '../tools/punchout/rom.mjs';
import {
  MODE_INFO,
  OPCODES,
  OFFICIAL_OPCODE_COUNT,
  UNDOCUMENTED_OPCODE_COUNT,
  decodeInstruction,
  formatInstruction,
  makeBufferReader,
  disassembleRange,
  disassembleRecursive,
  hex2,
  hex4,
} from '../tools/punchout/disasm6502.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'tools', 'punchout', 'disasm-cli.mjs');
const disasmDir = path.join(repoRoot, 'punchout-assets', 'disasm');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`not ok - ${name}`);
    console.error(error && error.stack ? error.stack : String(error));
  }
}

function decodeBytes(bytes, address = 0x8000) {
  return decodeInstruction(Buffer.from(bytes), 0, address);
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    ...options,
  });
}

let cachedRom = null;
function getRom() {
  if (!cachedRom) cachedRom = loadRom();
  return cachedRom;
}

function buildSyntheticProgram() {
  const buf = Buffer.alloc(0x40, 0x02);
  // 8000: LDX #$00
  // 8002: LDA #$01
  // 8004: JSR $8020
  // 8007: INX
  // 8008: BNE $8004 (loop back to JSR)
  // 800A: JMP $800F
  // 800D: NOP (unreachable)
  // 800E: NOP (unreachable)
  // 800F: RTS
  // 8020: LDA #$02
  // 8022: RTS
  buf.set(
    [
      0xa2, 0x00,
      0xa9, 0x01,
      0x20, 0x20, 0x80,
      0xe8,
      0xd0, 0xfa,
      0x4c, 0x0f, 0x80,
    ],
    0,
  );
  buf[0x0d] = 0xea;
  buf[0x0e] = 0xea;
  buf[0x0f] = 0x60;
  buf.set([0xa9, 0x02, 0x60], 0x20);
  return buf;
}

// ---------------------------------------------------------------------------
// Opcode table / decoder tests
// ---------------------------------------------------------------------------

test('opcode table: 256 entries decode without throwing', () => {
  assert.equal(OPCODES.length, 256);
  for (let byte = 0; byte < 256; byte++) {
    const record = decodeInstruction(Buffer.from([byte, 0x34, 0x12]), 0, 0x8000);
    assert.equal(typeof record, 'object');
    assert.equal(record.address, 0x8000);
    assert.ok(Array.isArray(record.bytes));
    assert.ok(record.length >= 1);
    assert.equal(record.bytes.length, record.length);
    assert.equal(typeof record.mnemonic, 'string');
    assert.equal(typeof record.mode, 'string');
    assert.equal(typeof record.formatted, 'string');
    assert.equal(typeof record.official, 'boolean');
    assert.equal(typeof record.cycles, 'number');
    assert.ok(Object.hasOwn(MODE_INFO, record.mode));
    if (OPCODES[byte] === null) {
      assert.equal(record.mnemonic, '.byte');
      assert.equal(record.formatted, `.byte $${hex2(byte)}`);
    } else {
      assert.equal(record.mnemonic, OPCODES[byte].mnemonic);
      assert.equal(record.mode, OPCODES[byte].mode);
      assert.equal(record.length, OPCODES[byte].length);
      assert.equal(record.official, OPCODES[byte].official);
    }
  }
});

test('opcode table: all 151 official opcodes present with consistent metadata', () => {
  assert.equal(OFFICIAL_OPCODE_COUNT, 151);
  assert.equal(OPCODES.filter((op) => op && op.official).length, 151);
  assert.equal(UNDOCUMENTED_OPCODE_COUNT, OPCODES.filter((op) => op && op.undocumented).length);
  assert.equal(OPCODES.filter((op) => op === null).length, 12); // 12 JAM/KIL bytes

  const officialModes = new Set();
  for (let byte = 0; byte < 256; byte++) {
    const spec = OPCODES[byte];
    if (!spec) continue;
    assert.ok(Object.hasOwn(MODE_INFO, spec.mode), `mode ${spec.mode} for $${hex2(byte)}`);
    assert.equal(spec.length, MODE_INFO[spec.mode].length, `length for $${hex2(byte)}`);
    assert.ok(Number.isInteger(spec.cycles) && spec.cycles > 0, `cycles for $${hex2(byte)}`);
    assert.equal(spec.undocumented, !spec.official);
    if (spec.official) officialModes.add(spec.mode);
  }
  const expectedModes = Object.keys(MODE_INFO).filter((mode) => mode !== 'raw');
  assert.deepEqual([...officialModes].sort(), expectedModes.sort());

  // Representative official entries.
  assert.equal(OPCODES[0x00].mnemonic, 'BRK');
  assert.equal(OPCODES[0xea].mnemonic, 'NOP');
  assert.equal(OPCODES[0xea].official, true);
  assert.equal(OPCODES[0x69].mnemonic, 'ADC');
  assert.equal(OPCODES[0x69].mode, 'imm');
  assert.equal(OPCODES[0x4c].mnemonic, 'JMP');
  assert.equal(OPCODES[0x4c].mode, 'abs');
  assert.equal(OPCODES[0x6c].mode, 'ind');
  assert.equal(OPCODES[0x20].mnemonic, 'JSR');
  assert.equal(OPCODES[0x60].mnemonic, 'RTS');
  assert.equal(OPCODES[0x40].mnemonic, 'RTI');
});

test('decode known official encodings and formatting', () => {
  const cases = [
    { bytes: [0xa9, 0x12], mnemonic: 'LDA', mode: 'imm', length: 2, operandValue: 0x12, formatted: 'LDA #$12' },
    { bytes: [0xad, 0x34, 0x12], mnemonic: 'LDA', mode: 'abs', length: 3, operandValue: 0x1234, formatted: 'LDA $1234' },
    { bytes: [0x91, 0x44], mnemonic: 'STA', mode: 'indy', length: 2, operandValue: 0x44, formatted: 'STA ($44),Y' },
    { bytes: [0x81, 0x44], mnemonic: 'STA', mode: 'indx', length: 2, operandValue: 0x44, formatted: 'STA ($44,X)' },
    { bytes: [0xb1, 0x44], mnemonic: 'LDA', mode: 'indy', length: 2, operandValue: 0x44, formatted: 'LDA ($44),Y' },
    { bytes: [0x6c, 0xff, 0x12], mnemonic: 'JMP', mode: 'ind', length: 3, operandValue: 0x12ff, formatted: 'JMP ($12FF)' },
    { bytes: [0x60], mnemonic: 'RTS', mode: 'imp', length: 1, operandValue: null, formatted: 'RTS' },
    { bytes: [0x40], mnemonic: 'RTI', mode: 'imp', length: 1, operandValue: null, formatted: 'RTI' },
    { bytes: [0x00], mnemonic: 'BRK', mode: 'imp', length: 1, operandValue: null, formatted: 'BRK' },
    { bytes: [0x2a], mnemonic: 'ROL', mode: 'acc', length: 1, operandValue: null, formatted: 'ROL A' },
    { bytes: [0x0a], mnemonic: 'ASL', mode: 'acc', length: 1, operandValue: null, formatted: 'ASL A' },
    { bytes: [0xb6, 0x12], mnemonic: 'LDX', mode: 'zpy', length: 2, operandValue: 0x12, formatted: 'LDX $12,Y' },
    { bytes: [0x24, 0x10], mnemonic: 'BIT', mode: 'zp', length: 2, operandValue: 0x10, formatted: 'BIT $10' },
    { bytes: [0x2c, 0x34, 0x12], mnemonic: 'BIT', mode: 'abs', length: 3, operandValue: 0x1234, formatted: 'BIT $1234' },
    { bytes: [0xbd, 0x34, 0x12], mnemonic: 'LDA', mode: 'absx', length: 3, operandValue: 0x1234, formatted: 'LDA $1234,X' },
    { bytes: [0xb9, 0x34, 0x12], mnemonic: 'LDA', mode: 'absy', length: 3, operandValue: 0x1234, formatted: 'LDA $1234,Y' },
    { bytes: [0x86, 0x10], mnemonic: 'STX', mode: 'zp', length: 2, operandValue: 0x10, formatted: 'STX $10' },
    { bytes: [0x96, 0x10], mnemonic: 'STX', mode: 'zpy', length: 2, operandValue: 0x10, formatted: 'STX $10,Y' },
    { bytes: [0x4c, 0x00, 0x90], mnemonic: 'JMP', mode: 'abs', length: 3, operandValue: 0x9000, formatted: 'JMP $9000' },
    { bytes: [0x20, 0x00, 0x90], mnemonic: 'JSR', mode: 'abs', length: 3, operandValue: 0x9000, formatted: 'JSR $9000' },
    { bytes: [0x99, 0x00, 0x90], mnemonic: 'STA', mode: 'absy', length: 3, operandValue: 0x9000, formatted: 'STA $9000,Y' },
    { bytes: [0xa2, 0xff], mnemonic: 'LDX', mode: 'imm', length: 2, operandValue: 0xff, formatted: 'LDX #$FF' },
  ];
  for (const item of cases) {
    const insn = decodeBytes(item.bytes, 0x8000);
    assert.equal(insn.mnemonic, item.mnemonic, item.formatted);
    assert.equal(insn.mode, item.mode, item.formatted);
    assert.equal(insn.length, item.length, item.formatted);
    assert.equal(insn.operandValue, item.operandValue, item.formatted);
    assert.equal(insn.formatted, item.formatted);
    assert.equal(insn.official, true);
    assert.equal(insn.kind, 'code');
    assert.deepEqual(insn.bytes, item.bytes);
  }

  // Non-zero offset into the buffer maps to the supplied CPU address.
  const offsetInsn = decodeInstruction(Buffer.from([0xea, 0xa9, 0x12]), 1, 0x8001);
  assert.equal(offsetInsn.address, 0x8001);
  assert.equal(offsetInsn.mnemonic, 'LDA');
  assert.equal(offsetInsn.formatted, 'LDA #$12');
  assert.deepEqual(offsetInsn.bytes, [0xa9, 0x12]);
});

test('relative branches: forward/backward targets and label formatting', () => {
  const forward = decodeBytes([0xd0, 0x08], 0x1000);
  assert.equal(forward.mnemonic, 'BNE');
  assert.equal(forward.mode, 'rel');
  assert.equal(forward.operandValue, 0x100a);
  assert.equal(forward.relativeOffset, 8);
  assert.equal(forward.formatted, 'BNE $100A');

  const backward = decodeBytes([0xd0, 0xf0], 0x1004);
  assert.equal(backward.operandValue, 0x0ff6);
  assert.equal(backward.relativeOffset, -16);
  assert.equal(backward.formatted, 'BNE $0FF6');

  // Wrap around the 16-bit address space.
  const wrap = decodeBytes([0x10, 0x80], 0x0000);
  assert.equal(wrap.mnemonic, 'BPL');
  assert.equal(wrap.operandValue, 0xff82);
  assert.equal(wrap.relativeOffset, -128);
  assert.equal(wrap.formatted, 'BPL $FF82');

  assert.equal(formatInstruction(forward, { labels: { '100A': 'loop' } }), 'BNE loop');
  assert.equal(
    formatInstruction(forward, { labels: new Map([[0x100a, 'loop']]) }),
    'BNE loop',
  );
  assert.equal(formatInstruction(backward, { labels: { '0FF6': 'back' } }), 'BNE back');

  const jmp = decodeBytes([0x4c, 0x34, 0x12], 0x8000);
  assert.equal(formatInstruction(jmp, { labels: { '1234': 'target' } }), 'JMP target');
  assert.equal(formatInstruction(jmp), 'JMP $1234');

  const jsr = decodeBytes([0x20, 0x34, 0x12], 0x8000);
  assert.equal(formatInstruction(jsr, { labels: new Map([[0x1234, 'sub']]) }), 'JSR sub');

  // Labels only replace operands for control-flow targets, not data loads.
  const lda = decodeBytes([0xad, 0x34, 0x12], 0x8000);
  assert.equal(formatInstruction(lda, { labels: { '1234': 'data' } }), 'LDA $1234');
});

test('unknown and truncated bytes decode as .byte without throwing', () => {
  for (const byte of [0x02, 0x12, 0x22, 0x32, 0x42, 0x52, 0x62, 0x72, 0x92, 0xb2, 0xd2, 0xf2]) {
    const insn = decodeBytes([byte], 0x8000);
    assert.equal(insn.mnemonic, '.byte');
    assert.equal(insn.mode, 'raw');
    assert.equal(insn.official, false);
    assert.equal(insn.kind, 'data');
    assert.equal(insn.length, 1);
    assert.equal(insn.operandValue, byte);
    assert.equal(insn.formatted, `.byte $${hex2(byte)}`);
    assert.equal(insn.cycles, 0);
  }

  const truncated2 = decodeBytes([0xad, 0x34], 0x8000);
  assert.equal(truncated2.mnemonic, '.byte');
  assert.equal(truncated2.formatted, '.byte $AD');
  assert.equal(truncated2.length, 1);
  const truncated3 = decodeBytes([0x6c], 0x8000);
  assert.equal(truncated3.mnemonic, '.byte');
  assert.equal(truncated3.formatted, '.byte $6C');

  assert.doesNotThrow(() => decodeInstruction(Buffer.alloc(0), 0, 0x8000));
  const empty = decodeInstruction(Buffer.alloc(0), 0, 0x8000);
  assert.equal(empty.mnemonic, '.byte');
  assert.equal(empty.length, 0);
});

test('undocumented NES opcodes decode and are flagged', () => {
  const stableExamples = [
    [[0x1a], 'NOP', 'imp', 'NOP'],
    [[0x3a], 'NOP', 'imp', 'NOP'],
    [[0x80, 0x12], 'NOP', 'imm', 'NOP #$12'],
    [[0x04, 0x10], 'NOP', 'zp', 'NOP $10'],
    [[0x14, 0x10], 'NOP', 'zpx', 'NOP $10,X'],
    [[0x0c, 0x34, 0x12], 'NOP', 'abs', 'NOP $1234'],
    [[0x1c, 0x34, 0x12], 'NOP', 'absx', 'NOP $1234,X'],
    [[0xa7, 0x10], 'LAX', 'zp', 'LAX $10'],
    [[0xa3, 0x10], 'LAX', 'indx', 'LAX ($10,X)'],
    [[0xb7, 0x10], 'LAX', 'zpy', 'LAX $10,Y'],
    [[0xb3, 0x10], 'LAX', 'indy', 'LAX ($10),Y'],
    [[0xaf, 0x34, 0x12], 'LAX', 'abs', 'LAX $1234'],
    [[0xbf, 0x34, 0x12], 'LAX', 'absy', 'LAX $1234,Y'],
    [[0x87, 0x10], 'SAX', 'zp', 'SAX $10'],
    [[0x97, 0x10], 'SAX', 'zpy', 'SAX $10,Y'],
    [[0x83, 0x10], 'SAX', 'indx', 'SAX ($10,X)'],
    [[0x8f, 0x34, 0x12], 'SAX', 'abs', 'SAX $1234'],
    [[0xc7, 0x10], 'DCP', 'zp', 'DCP $10'],
    [[0xdf, 0x34, 0x12], 'DCP', 'absx', 'DCP $1234,X'],
    [[0xe7, 0x10], 'ISC', 'zp', 'ISC $10'],
    [[0xff, 0x34, 0x12], 'ISC', 'absx', 'ISC $1234,X'],
    [[0x07, 0x10], 'SLO', 'zp', 'SLO $10'],
    [[0x1f, 0x34, 0x12], 'SLO', 'absx', 'SLO $1234,X'],
    [[0x27, 0x10], 'RLA', 'zp', 'RLA $10'],
    [[0x3f, 0x34, 0x12], 'RLA', 'absx', 'RLA $1234,X'],
    [[0x47, 0x10], 'SRE', 'zp', 'SRE $10'],
    [[0x5f, 0x34, 0x12], 'SRE', 'absx', 'SRE $1234,X'],
    [[0x67, 0x10], 'RRA', 'zp', 'RRA $10'],
    [[0x7f, 0x34, 0x12], 'RRA', 'absx', 'RRA $1234,X'],
    [[0x0b, 0x12], 'ANC', 'imm', 'ANC #$12'],
    [[0x2b, 0x12], 'ANC', 'imm', 'ANC #$12'],
    [[0x4b, 0x12], 'ALR', 'imm', 'ALR #$12'],
    [[0x6b, 0x12], 'ARR', 'imm', 'ARR #$12'],
    [[0xcb, 0x12], 'AXS', 'imm', 'AXS #$12'],
    [[0xbb, 0x34, 0x12], 'LAS', 'absy', 'LAS $1234,Y'],
    [[0xeb, 0x12], 'SBC', 'imm', 'SBC #$12'],
  ];
  for (const [bytes, mnemonic, mode, formatted] of stableExamples) {
    const insn = decodeBytes(bytes, 0x8000);
    assert.equal(insn.mnemonic, mnemonic, formatted);
    assert.equal(insn.mode, mode, formatted);
    assert.equal(insn.formatted, formatted);
    assert.equal(insn.official, false);
    assert.equal(insn.undocumented, true);
    assert.equal(insn.kind, 'code');
  }
  assert.equal(decodeBytes([0xeb, 0x12]).unstable, false);

  const unstableExamples = [
    [[0x8b, 0x12], 'XAA', 'imm', 'XAA #$12'],
    [[0xab, 0x12], 'LAX', 'imm', 'LAX #$12'],
    [[0x9f, 0x34, 0x12], 'AHX', 'absy', 'AHX $1234,Y'],
    [[0x93, 0x44], 'AHX', 'indy', 'AHX ($44),Y'],
    [[0x9b, 0x34, 0x12], 'TAS', 'absy', 'TAS $1234,Y'],
    [[0x9c, 0x34, 0x12], 'SHY', 'absx', 'SHY $1234,X'],
    [[0x9e, 0x34, 0x12], 'SHX', 'absy', 'SHX $1234,Y'],
  ];
  for (const [bytes, mnemonic, mode, formatted] of unstableExamples) {
    const insn = decodeBytes(bytes, 0x8000);
    assert.equal(insn.mnemonic, mnemonic, formatted);
    assert.equal(insn.mode, mode, formatted);
    assert.equal(insn.formatted, formatted);
    assert.equal(insn.official, false);
    assert.equal(insn.undocumented, true);
    assert.equal(insn.unstable, true);
    assert.equal(insn.kind, 'code');
  }
});

// ---------------------------------------------------------------------------
// Recursive annotator tests
// ---------------------------------------------------------------------------

test('recursive disassembly follows flow, stops at RTS, labels targets and collects xrefs', () => {
  const buf = buildSyntheticProgram();
  const result = disassembleRecursive(buf, { baseAddress: 0x8000, entries: [0x8000] });

  assert.equal(result.mode, 'recursive');
  assert.equal(result.verified, true);
  assert.deepEqual(result.window, { start: 0x8000, end: 0x803f, size: 64 });
  assert.deepEqual(result.entries, [0x8000]);

  assert.deepEqual(
    result.instructions.map((insn) => insn.address),
    [0x8000, 0x8002, 0x8004, 0x8007, 0x8008, 0x800a, 0x800f, 0x8020, 0x8022],
  );
  assert.equal(result.instructions.length, 9);
  const byAddr = new Map(result.instructions.map((insn) => [insn.address, insn]));

  assert.equal(byAddr.get(0x8000).formatted, 'LDX #$00');
  assert.equal(byAddr.get(0x8002).formatted, 'LDA #$01');
  assert.equal(byAddr.get(0x8004).formatted, 'JSR L_8020');
  assert.equal(byAddr.get(0x8007).formatted, 'INX');
  assert.equal(byAddr.get(0x8008).formatted, 'BNE L_8004');
  assert.equal(byAddr.get(0x800a).formatted, 'JMP L_800F');
  assert.equal(byAddr.get(0x800f).formatted, 'RTS');
  assert.equal(byAddr.get(0x8020).formatted, 'LDA #$02');
  assert.equal(byAddr.get(0x8022).formatted, 'RTS');

  // Unreachable bytes after JMP/RTS remain undecoded.
  assert.equal(byAddr.has(0x800d), false);
  assert.equal(byAddr.has(0x800e), false);
  assert.equal(byAddr.has(0x8010), false);
  assert.equal(byAddr.has(0x8023), false);

  assert.deepEqual(result.labels, {
    '8000': 'L_8000',
    '8004': 'L_8004',
    '800F': 'L_800F',
    '8020': 'L_8020',
  });

  assert.deepEqual(result.xrefs, [
    { from: 0x8004, to: 0x8020, type: 'jsr', mnemonic: 'JSR' },
    { from: 0x8008, to: 0x8004, type: 'branch', mnemonic: 'BNE' },
    { from: 0x800a, to: 0x800f, type: 'jmp', mnemonic: 'JMP' },
  ]);

  const c = result.coverage;
  assert.equal(c.totalBytes, 64);
  assert.equal(c.codeBytes, 17);
  assert.equal(c.dataBytes, 47);
  assert.equal(c.excludedDataBytes, 0);
  assert.equal(c.rawDataBytes, 0);
  assert.equal(c.unvisitedBytes, 47);
  assert.equal(c.codePercent, 26.56);
  assert.equal(c.coveragePercent, 26.56);
  assert.equal(c.instructionCount, 9);
  assert.equal(c.codeInstructionCount, 9);
  assert.equal(c.dataInstructionCount, 0);
  assert.equal(c.labelCount, 4);
  assert.equal(c.xrefCount, 3);
  assert.equal(c.conflictCount, 0);
  assert.equal(c.outOfWindowXrefCount, 0);
  assert.equal(c.indirectJumpCount, 0);
  assert.equal(c.entryCount, 1);
  assert.equal(c.limitReached, false);

  // Deterministic repeat run.
  const repeat = disassembleRecursive(buf, { baseAddress: 0x8000, entries: [0x8000] });
  assert.deepEqual(repeat, result);
});

test('recursive disassembly: followJsrs=false, out-of-range branch, RTI/BRK stop', () => {
  const buf = buildSyntheticProgram();
  const noJsr = disassembleRecursive(buf, {
    baseAddress: 0x8000,
    entries: [0x8000],
    followJsrs: false,
  });
  assert.deepEqual(
    noJsr.instructions.map((insn) => insn.address),
    [0x8000, 0x8002, 0x8004, 0x8007, 0x8008, 0x800a, 0x800f],
  );
  assert.equal(noJsr.coverage.codeBytes, 14);
  assert.equal(noJsr.xrefs.length, 3);
  assert.equal(noJsr.xrefs[0].to, 0x8020);
  assert.equal(noJsr.labels['8020'], 'L_8020');

  const oob = Buffer.alloc(0x10, 0x02);
  oob.set([0xa2, 0x00], 0);
  oob.set([0xf0, 0x20], 2); // BEQ $8024 (outside window)
  oob[4] = 0x60;
  const oobResult = disassembleRecursive(oob, { baseAddress: 0x8000, entries: [0x8000] });
  assert.deepEqual(
    oobResult.instructions.map((insn) => insn.address),
    [0x8000, 0x8002, 0x8004],
  );
  assert.equal(oobResult.instructions[1].formatted, 'BEQ $8024');
  assert.deepEqual(oobResult.xrefs, [
    { from: 0x8002, to: 0x8024, type: 'branch', mnemonic: 'BEQ' },
  ]);
  assert.equal(oobResult.coverage.outOfWindowXrefCount, 1);
  assert.deepEqual(Object.keys(oobResult.labels), ['8000']);

  const rtiBuf = Buffer.from([0x40, 0xea, 0xea, 0xea]);
  const rti = disassembleRecursive(rtiBuf, { baseAddress: 0x8000, entries: [0x8000] });
  assert.deepEqual(rti.instructions.map((insn) => insn.mnemonic), ['RTI']);

  const brkBuf = Buffer.from([0x00, 0xea, 0xea]);
  const brk = disassembleRecursive(brkBuf, { baseAddress: 0x8000, entries: [0x8000] });
  assert.deepEqual(brk.instructions.map((insn) => insn.mnemonic), ['BRK']);
});

test('recursive disassembly: known data ranges excluded and overlap conflicts counted', () => {
  const buf = Buffer.alloc(0x10, 0x02);
  buf.set([0xe6, 0x10, 0xa9, 0x05, 0x60], 0);
  const result = disassembleRecursive(buf, {
    baseAddress: 0x8000,
    entries: [0x8000],
    dataRanges: [{ start: 0x8002, end: 0x8003 }],
  });
  assert.deepEqual(result.instructions.map((insn) => insn.address), [0x8000]);
  assert.equal(result.instructions[0].formatted, 'INC $10');
  assert.equal(result.coverage.codeBytes, 2);
  assert.equal(result.coverage.excludedDataBytes, 2);
  assert.equal(result.coverage.unvisitedBytes, 12);
  assert.equal(result.coverage.dataBytes, 14);
  assert.equal(result.coverage.codePercent, 12.5);
  assert.equal(result.coverage.coveragePercent, 25);
  assert.deepEqual(result.dataRanges, [{ start: 0x8002, end: 0x8003 }]);

  // JSR target inside an excluded data range is not decoded or labelled.
  const targetBuf = Buffer.from([0x20, 0x04, 0x80, 0x60, 0xea]);
  const targetResult = disassembleRecursive(targetBuf, {
    baseAddress: 0x8000,
    entries: [0x8000],
    dataRanges: [[0x8004, 0x8004]],
  });
  assert.deepEqual(
    targetResult.instructions.map((insn) => insn.address),
    [0x8000, 0x8003],
  );
  assert.deepEqual(targetResult.labels, { '8000': 'L_8000' });
  assert.deepEqual(targetResult.xrefs, [
    { from: 0x8000, to: 0x8004, type: 'jsr', mnemonic: 'JSR' },
  ]);

  // Entry landing inside an already-decoded instruction is a conflict, not corruption.
  const conflictBuf = buildSyntheticProgram();
  const conflict = disassembleRecursive(conflictBuf, {
    baseAddress: 0x8000,
    entries: [0x8000, 0x8001],
  });
  assert.equal(conflict.coverage.conflictCount, 1);
  assert.deepEqual(conflict.conflicts, [{ address: 0x8001, existingStart: 0x8000 }]);
  assert.equal(conflict.instructions[0].address, 0x8000);
  assert.equal(conflict.instructions[0].formatted, 'LDX #$00');
});

// ---------------------------------------------------------------------------
// Linear mode tests
// ---------------------------------------------------------------------------

test('linear disassembleRange covers every byte, labels targets and handles .byte', () => {
  const buf = Buffer.from([
    0xa9, 0x12, // 8000 LDA #$12
    0xad, 0x34, 0x12, // 8002 LDA $1234
    0x02, // 8005 .byte $02
    0xd0, 0xf8, // 8006 BNE $8000 (relative -8)
    0xad, // 8008 truncated -> .byte $AD
  ]);
  const result = disassembleRange(buf, { baseAddress: 0x8000 });
  assert.equal(result.mode, 'linear');
  assert.equal(result.verified, false);
  assert.deepEqual(result.window, { start: 0x8000, end: 0x8008, size: 9 });
  assert.deepEqual(
    result.instructions.map((insn) => insn.address),
    [0x8000, 0x8002, 0x8005, 0x8006, 0x8008],
  );
  assert.deepEqual(
    result.instructions.map((insn) => insn.mnemonic),
    ['LDA', 'LDA', '.byte', 'BNE', '.byte'],
  );
  assert.equal(result.instructions[0].formatted, 'LDA #$12');
  assert.equal(result.instructions[1].formatted, 'LDA $1234');
  assert.equal(result.instructions[2].formatted, '.byte $02');
  assert.equal(result.instructions[3].formatted, 'BNE L_8000');
  assert.equal(result.instructions[4].formatted, '.byte $AD');
  assert.equal(result.instructions[3].operandValue, 0x8000);
  assert.deepEqual(result.labels, { '8000': 'L_8000' });
  assert.deepEqual(result.xrefs, [
    { from: 0x8006, to: 0x8000, type: 'branch', mnemonic: 'BNE' },
  ]);
  const c = result.coverage;
  assert.equal(c.totalBytes, 9);
  assert.equal(c.codeBytes, 7);
  assert.equal(c.dataBytes, 2);
  assert.equal(c.rawDataBytes, 2);
  assert.equal(c.unvisitedBytes, 0);
  assert.equal(c.codePercent, 77.78);
  assert.equal(c.coveragePercent, 100);
  assert.equal(c.codeInstructionCount, 3);
  assert.equal(c.dataInstructionCount, 2);
  assert.equal(c.labelCount, 1);
  assert.equal(c.xrefCount, 1);

  // Restricted range still starts/ends exactly on the requested addresses.
  const sub = disassembleRange(buf, {
    baseAddress: 0x8000,
    startAddress: 0x8002,
    endAddress: 0x8005,
  });
  assert.deepEqual(sub.instructions.map((insn) => insn.address), [0x8002, 0x8005]);
  assert.deepEqual(sub.window, { start: 0x8002, end: 0x8005, size: 4 });

  assert.throws(
    () => disassembleRange(buf, { baseAddress: 0x8000, startAddress: 0x7fff }),
    /outside readable bounds/,
  );
  assert.throws(
    () =>
      disassembleRange(buf, {
        baseAddress: 0x8000,
        startAddress: 0x8004,
        endAddress: 0x8002,
      }),
    /after/,
  );

  // Reader object and reader function forms work too.
  const viaReader = disassembleRange(makeBufferReader(buf, 0x8000), {});
  assert.deepEqual(viaReader, result);
  const viaFunction = disassembleRange((address) => buf[address - 0x8000] ?? null, {
    startAddress: 0x8000,
    endAddress: 0x8008,
  });
  assert.deepEqual(viaFunction, result);
});

// ---------------------------------------------------------------------------
// Real ROM tests
// ---------------------------------------------------------------------------

test('real ROM: vectors and first RESET/NMI instructions are sane', () => {
  const rom = getRom();
  const vectors = {
    nmi: readLe16(rom.prg, rom.prg.length - 6),
    reset: readLe16(rom.prg, rom.prg.length - 4),
    irq: readLe16(rom.prg, rom.prg.length - 2),
  };
  assert.deepEqual(vectors, { nmi: 0xa008, reset: 0xa000, irq: 0xa000 });
  assert.deepEqual(rom.info.vectors, vectors);

  // Corrected MMC2 fixed window mapping: banks 13-15 -> $A000-$FFFF.
  assert.equal(cpuAddressToPrgOffset(0xa000, 0), 13 * 8192);
  assert.equal(cpuAddressToPrgOffset(0xc000, 0), 14 * 8192);
  assert.equal(cpuAddressToPrgOffset(0xe000, 0), 15 * 8192);
  const fixedBuffer = rom.prg.subarray(
    cpuAddressToPrgOffset(0xa000, 0),
    cpuAddressToPrgOffset(0xffff, 0) + 1,
  );
  assert.equal(fixedBuffer.length, 0x6000);
  assert.deepEqual([...fixedBuffer.subarray(0, 6)], [0x78, 0xd8, 0xa2, 0xff, 0x9a, 0x4c]);

  let offset = 0;
  const first25 = [];
  for (let i = 0; i < 25; i++) {
    const insn = decodeInstruction(fixedBuffer, offset, 0xa000 + offset);
    first25.push(insn);
    offset += insn.length;
  }

  assert.equal(first25.length, 25);
  assert.deepEqual(
    first25.slice(0, 5).map((insn) => insn.formatted),
    ['SEI', 'CLD', 'LDX #$FF', 'TXS', 'JMP $A1C4'],
  );
  assert.deepEqual(
    first25.slice(0, 5).map((insn) => insn.address),
    [0xa000, 0xa001, 0xa002, 0xa004, 0xa005],
  );
  assert.equal(first25[4].operandValue, 0xa1c4);
  assert.equal(first25.filter((insn) => insn.mnemonic === '.byte').length, 0);
  assert.ok(first25.every((insn) => insn.kind === 'code'));

  const nmiFirst = decodeInstruction(fixedBuffer, 0xa008 - 0xa000, 0xa008);
  const nmiSecond = decodeInstruction(
    fixedBuffer,
    0xa008 - 0xa000 + nmiFirst.length,
    0xa008 + nmiFirst.length,
  );
  assert.equal(nmiFirst.mnemonic, 'PHA');
  assert.equal(nmiSecond.mnemonic, 'TXA');

  console.log('\n--- Real ROM entry summary ---');
  console.log(
    `RESET $${hex4(vectors.reset)}: ` +
      first25.slice(0, 5).map((insn) => insn.formatted).join('; '),
  );
  console.log(
    `NMI   $${hex4(vectors.nmi)}: ` +
      [nmiFirst, nmiSecond].map((insn) => insn.formatted).join('; ') +
      '; ...',
  );
  console.log(`IRQ   $${hex4(vectors.irq)}: same address as RESET`);
  console.log('First 25 instructions at RESET $A000:');
  for (const insn of first25) {
    console.log(
      `  ${hex4(insn.address)}  ${insn.bytes.map((b) => hex2(b)).join(' ').padEnd(8)}  ${insn.formatted}`,
    );
  }
  console.log('');
});

test('real ROM: recursive fixed-window disassembly is substantial and labelled', () => {
  const rom = getRom();
  const fixedBuffer = rom.prg.subarray(
    cpuAddressToPrgOffset(0xa000, 0),
    cpuAddressToPrgOffset(0xffff, 0) + 1,
  );
  const reader = makeBufferReader(fixedBuffer, 0xa000);
  const result = disassembleRecursive(reader, {
    entries: [0xa000, 0xa008, 0xa000],
    jsrDepth: 8,
  });

  assert.equal(result.mode, 'recursive');
  assert.equal(result.verified, true);
  assert.deepEqual(result.entries, [0xa000, 0xa008]);
  assert.equal(result.instructions[0].address, 0xa000);
  assert.equal(result.instructions[0].formatted, 'SEI');
  const nmi = result.instructions.find((insn) => insn.address === 0xa008);
  assert.ok(nmi);
  assert.equal(nmi.mnemonic, 'PHA');
  const jumpTarget = result.instructions.find((insn) => insn.address === 0xa1c4);
  assert.ok(jumpTarget, 'JMP $A1C4 target should be decoded');
  assert.equal(result.labels['A000'], 'L_A000');
  assert.equal(result.labels['A008'], 'L_A008');
  assert.equal(result.labels['A1C4'], 'L_A1C4');
  assert.ok(result.coverage.instructionCount > 3000);
  assert.ok(result.coverage.codeBytes > 10000);
  assert.ok(result.coverage.labelCount > 500);
  assert.ok(result.coverage.xrefCount > 1000);
  assert.equal(result.coverage.totalBytes, 24576);
  assert.equal(result.coverage.entryCount, 2);
  assert.equal(result.coverage.limitReached, false);

  // Determinism check on the real ROM.
  const repeat = disassembleRecursive(reader, {
    entries: [0xa000, 0xa008, 0xa000],
    jsrDepth: 8,
  });
  assert.deepEqual(repeat, result);
});

// ---------------------------------------------------------------------------
// CLI tests
// ---------------------------------------------------------------------------

test('CLI: --help and address/window validation', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);

  const outOfWindow = runCli(['--bank', '0', '--start', '$A000']);
  assert.equal(outOfWindow.status, 1);
  assert.match(outOfWindow.stderr, /outside window/);

  const outOfWindowEnd = runCli(['--bank', '13', '--end', '0xE000']);
  assert.equal(outOfWindowEnd.status, 1);
  assert.match(outOfWindowEnd.stderr, /outside window/);

  const entryOutOfWindow = runCli(['--bank', '13', '--entry', '$9000']);
  assert.equal(entryOutOfWindow.status, 1);
  assert.match(entryOutOfWindow.stderr, /outside window/);

  const linearWithEntry = runCli(['--linear', '--entry', '$A000']);
  assert.equal(linearWithEntry.status, 1);
  assert.match(linearWithEntry.stderr, /cannot be combined/);

  const badBank = runCli(['--bank', '16']);
  assert.equal(badBank.status, 1);
  assert.match(badBank.stderr, /between 0 and 15/);

  const badBase = runCli(['--bank', '0', '--base', '$F000']);
  assert.equal(badBase.status, 1);
  assert.match(badBase.stderr, /between \$8000 and \$E000/);

  const baseWithoutBank = runCli(['--base', '$8000']);
  assert.equal(baseWithoutBank.status, 1);
  assert.match(baseWithoutBank.stderr, /requires --bank/);

  const unknown = runCli(['--bogus']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown option/);

  const badStart = runCli(['--bank', '0', '--start', 'nope']);
  assert.equal(badStart.status, 1);
  assert.match(badStart.stderr, /invalid address/);
});

test('CLI: deterministic fixed-bank recursive output and JSON schema', () => {
  fs.mkdirSync(disasmDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(disasmDir, '_test-fixed-'));
  try {
    const prefixA = path.join(tmp, 'a', 'fixed');
    const prefixB = path.join(tmp, 'b', 'fixed');
    const runA = runCli(['--out', prefixA]);
    assert.equal(runA.status, 0, runA.stderr);
    const runB = runCli(['--out', prefixB]);
    assert.equal(runB.status, 0, runB.stderr);

    const asmA = fs.readFileSync(`${prefixA}.asm`, 'utf8');
    const asmB = fs.readFileSync(`${prefixB}.asm`, 'utf8');
    const jsonA = fs.readFileSync(`${prefixA}.json`, 'utf8');
    const jsonB = fs.readFileSync(`${prefixB}.json`, 'utf8');
    assert.equal(asmA, asmB);
    assert.equal(jsonA, jsonB);
    assert.ok(!asmA.includes('\r'));
    assert.ok(!jsonA.includes('\r'));
    assert.ok(asmA.endsWith('\n'));
    assert.ok(jsonA.endsWith('\n'));

    const doc = JSON.parse(jsonA);
    assert.equal(doc.tool, 'punchout-disasm');
    assert.equal(doc.mode, 'recursive');
    assert.equal(doc.verified, true);
    assert.equal(doc.target.fixedWindow, true);
    assert.equal(doc.target.bank, null);
    assert.deepEqual(doc.target.banks, [13, 14, 15]);
    assert.equal(doc.target.base, 0xa000);
    assert.equal(doc.target.windowStart, 0xa000);
    assert.equal(doc.target.windowEnd, 0xffff);
    assert.deepEqual(doc.entries, [0xa000, 0xa008]);
    assert.deepEqual(doc.vectors, { nmi: 0xa008, reset: 0xa000, irq: 0xa000 });
    assert.equal(doc.rom.sha1, '61c3a89eef9dd09790d22a897ae876ceeec944a3');
    assert.equal(doc.rom.sha256, 'e1e7ea03309e370240e90ad80815b484e1c537107d8620e2479f8169cf237c8f');
    assert.equal(doc.instructions[0].address, 0xa000);
    assert.equal(doc.instructions[0].mnemonic, 'SEI');
    assert.equal(doc.instructions[1].mnemonic, 'CLD');
    assert.equal(doc.instructions[2].formatted, 'LDX #$FF');
    assert.equal(doc.instructions[3].mnemonic, 'TXS');
    assert.equal(doc.instructions[4].mnemonic, 'JMP');
    assert.equal(doc.instructions[4].operandValue, 0xa1c4);
    assert.equal(doc.labels['A000'], 'L_A000');
    assert.equal(doc.labels['A008'], 'L_A008');
    assert.ok(doc.coverage.instructionCount > 3000);
    assert.ok(doc.coverage.codeBytes > 10000);
    assert.ok(doc.xrefs.length > 1000);
    assert.ok(doc.xrefs.some((xref) => xref.type === 'jsr'));
    assert.ok(doc.xrefs.some((xref) => xref.type === 'branch'));
    assert.ok(doc.xrefs.some((xref) => xref.type === 'jmp'));
    assert.match(asmA, /^; mode: recursive \(verified\)$/m);
    assert.match(asmA, /^; target: fixed PRG window \$A000-\$FFFF \(MMC2 banks 13, 14, 15\)$/m);
    assert.match(asmA, /^L_A000:$/m);
    assert.match(asmA, /^A000\s+78\s+SEI$/m);
    assert.ok(!jsonA.includes(tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI: per-bank base mapping (banks 0-12 -> $8000, 13/14/15 -> $A000/$C000/$E000)', () => {
  fs.mkdirSync(disasmDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(disasmDir, '_test-banks-'));
  try {
    const expected = [
      [0, 0x8000],
      [12, 0x8000],
      [13, 0xa000],
      [14, 0xc000],
      [15, 0xe000],
    ];
    for (const [bank, base] of expected) {
      const prefix = path.join(tmp, `bank-${bank}`);
      const run = runCli(['--bank', String(bank), '--out', prefix]);
      assert.equal(run.status, 0, run.stderr);
      const doc = JSON.parse(fs.readFileSync(`${prefix}.json`, 'utf8'));
      assert.equal(doc.mode, 'linear');
      assert.equal(doc.verified, false);
      assert.equal(doc.target.bank, bank);
      assert.deepEqual(doc.target.banks, [bank]);
      assert.equal(doc.target.fixedWindow, false);
      assert.equal(doc.target.base, base);
      assert.equal(doc.target.windowStart, base);
      assert.equal(doc.target.windowEnd, base + 0x1fff);
      assert.deepEqual(doc.entries, []);
      assert.equal(doc.coverage.totalBytes, 8192);
      assert.ok(doc.instructions.length > 0);
      assert.equal(doc.instructions[0].address, base);
      assert.match(doc.notice, /unverified/);
      if (bank === 13) {
        assert.deepEqual(
          doc.instructions.slice(0, 5).map((insn) => insn.mnemonic),
          ['SEI', 'CLD', 'LDX', 'TXS', 'JMP'],
        );
        assert.equal(doc.instructions[2].formatted, 'LDX #$FF');
        assert.equal(doc.instructions[4].operandValue, 0xa1c4);
      }
      if (bank <= 12) {
        assert.match(doc.notice, /switchable/);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI: bank linear output is deterministic and includes human/machine files', () => {
  fs.mkdirSync(disasmDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(disasmDir, '_test-linear-'));
  try {
    const prefixA = path.join(tmp, 'a', 'bank-00');
    const prefixB = path.join(tmp, 'b', 'bank-00');
    const runA = runCli(['--bank', '0', '--out', prefixA]);
    assert.equal(runA.status, 0, runA.stderr);
    const runB = runCli(['--bank', '0', '--out', prefixB]);
    assert.equal(runB.status, 0, runB.stderr);

    const asmA = fs.readFileSync(`${prefixA}.asm`, 'utf8');
    const asmB = fs.readFileSync(`${prefixB}.asm`, 'utf8');
    const jsonA = fs.readFileSync(`${prefixA}.json`, 'utf8');
    const jsonB = fs.readFileSync(`${prefixB}.json`, 'utf8');
    assert.equal(asmA, asmB);
    assert.equal(jsonA, jsonB);
    assert.ok(!asmA.includes('\r'));
    assert.ok(asmA.endsWith('\n'));
    assert.ok(jsonA.endsWith('\n'));

    const doc = JSON.parse(jsonA);
    assert.equal(doc.mode, 'linear');
    assert.equal(doc.verified, false);
    assert.equal(doc.target.bank, 0);
    assert.equal(doc.target.base, 0x8000);
    assert.equal(doc.coverage.totalBytes, 8192);
    assert.equal(doc.coverage.unvisitedBytes, 0);
    assert.equal(doc.coverage.coveragePercent, 100);
    assert.equal(doc.coverage.instructionCount, doc.instructions.length);
    for (const name of Object.values(doc.labels)) {
      assert.match(name, /^L_[0-9A-F]{4}$/);
    }
    assert.match(asmA, /^; mode: linear \(unverified\)$/m);
    assert.match(asmA, /^; range: \$8000-\$9FFF \(8192 byte window\)$/m);
    assert.ok(asmA.includes('8000  '));
    assert.equal(runA.stdout.includes('mode=linear verified=false'), true);
    assert.equal(runA.stdout.includes('instructions='), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
