#!/usr/bin/env node
/* Unit tests for the Punch-Out!! reference NES 6502 CPU core
 * (tools/punchout/refnes/cpu6502.mjs).
 *
 * Standalone ESM: node tests/punchout-refcpu-test.mjs
 * Deterministic, synthetic 64 KiB RAM bus, exits 1 on failure.
 */
'use strict';

import {
  CPU6502,
  OPCODES,
  FLAG_C,
  FLAG_Z,
  FLAG_I,
  FLAG_D,
  FLAG_B,
  FLAG_U,
  FLAG_V,
  FLAG_N,
  VECTOR_NMI,
  VECTOR_RESET,
  VECTOR_IRQ,
} from '../tools/punchout/refnes/cpu6502.mjs';

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok ${passed + failed} - ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`FAIL - ${name}: ${err && err.message ? err.message : err}`);
  }
}

function fmt(v) {
  return typeof v === 'number' ? `0x${(v >>> 0).toString(16)} (${v})` : JSON.stringify(v);
}

function assertEq(actual, expected, msg = '') {
  if (actual !== expected) {
    throw new Error(`${msg ? msg + ': ' : ''}expected ${fmt(expected)}, got ${fmt(actual)}`);
  }
}

function assertTrue(cond, msg = 'assertion failed') {
  if (!cond) throw new Error(msg);
}

function assertDeep(actual, expected, msg = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg ? msg + ': ' : ''}expected ${b}, got ${a}`);
}

function assertMemEq(actual, expected, msg = '') {
  assertEq(actual.length, expected.length, `${msg} memory length`);
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(`${msg ? msg + ': ' : ''}memory differs at 0x${i.toString(16)}: expected 0x${expected[i].toString(16)}, got 0x${actual[i].toString(16)}`);
    }
  }
}

function assertFlagState(cpu, expected, msg = '') {
  const bits = [
    ['C', FLAG_C], ['Z', FLAG_Z], ['I', FLAG_I], ['D', FLAG_D],
    ['V', FLAG_V], ['N', FLAG_N],
  ];
  for (const [name, bit] of bits) {
    if (expected[name] !== undefined) {
      const got = (cpu.p & bit) !== 0;
      assertEq(got, expected[name], `${msg ? msg + ' ' : ''}flag ${name}`);
    }
  }
  // Internal P invariant: bit 5 (U) set, bit 4 (B) clear.
  assertEq(cpu.p & FLAG_U, FLAG_U, `${msg ? msg + ' ' : ''}P bit5 set`);
  assertEq(cpu.p & FLAG_B, 0, `${msg ? msg + ' ' : ''}P bit4 clear`);
}

// ---------------------------------------------------------------------------
// Synthetic 64 KiB RAM bus and helpers
// ---------------------------------------------------------------------------

class TestBus {
  constructor() {
    this.mem = new Uint8Array(0x10000);
    this.writes = [];
  }

  read(addr) {
    return this.mem[addr & 0xFFFF];
  }

  write(addr, value) {
    const a = addr & 0xFFFF;
    const v = value & 0xFF;
    this.mem[a] = v;
    this.writes.push([a, v]);
  }

  load(addr, bytes) {
    for (let i = 0; i < bytes.length; i++) {
      this.mem[(addr + i) & 0xFFFF] = bytes[i] & 0xFF;
    }
  }

  setVectors(nmi, reset, irq) {
    this.mem[VECTOR_NMI] = nmi & 0xFF;
    this.mem[VECTOR_NMI + 1] = (nmi >> 8) & 0xFF;
    this.mem[VECTOR_RESET] = reset & 0xFF;
    this.mem[VECTOR_RESET + 1] = (reset >> 8) & 0xFF;
    this.mem[VECTOR_IRQ] = irq & 0xFF;
    this.mem[VECTOR_IRQ + 1] = (irq >> 8) & 0xFF;
  }
}

/* Build a bus + reset CPU with a program at `origin`.
 * options.mem: [[addr, value], ...] preloaded before the program
 * options.init: optional register overrides applied after reset
 */
function env(program = [], options = {}) {
  const origin = options.origin ?? 0x0200;
  const bus = new TestBus();
  bus.setVectors(options.nmi ?? 0xA000, options.reset ?? origin, options.irq ?? 0xB000);
  if (options.mem) {
    for (const [addr, value] of options.mem) bus.mem[addr & 0xFFFF] = value & 0xFF;
  }
  if (program.length) bus.load(origin, program);
  const cpu = new CPU6502(bus);
  cpu.reset();
  if (options.init) {
    const i = options.init;
    if (i.a !== undefined) cpu.a = i.a & 0xFF;
    if (i.x !== undefined) cpu.x = i.x & 0xFF;
    if (i.y !== undefined) cpu.y = i.y & 0xFF;
    if (i.sp !== undefined) cpu.sp = i.sp & 0xFF;
    if (i.pc !== undefined) cpu.pc = i.pc & 0xFFFF;
    if (i.p !== undefined) cpu.p = (i.p & 0xCF) | FLAG_U;
  }
  return { bus, cpu };
}

/* Step one single-instruction program and return everything. */
function stepOp(program, init = {}, mem = []) {
  const e = env(program, { init, mem });
  const cycles = e.cpu.step();
  return { bus: e.bus, cpu: e.cpu, cycles };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('reset: vector, SP, P, registers, cycles and repeatability', () => {
  const bus = new TestBus();
  bus.setVectors(0xAA00, 0x8000, 0xBB00);
  const cpu = new CPU6502(bus);
  assertEq(cpu.cycles, 0, 'constructor cycles');
  const used = cpu.reset();
  assertEq(used, 7, 'reset return');
  assertEq(cpu.cycles, 7, 'cycles after reset');
  assertEq(cpu.pc, 0x8000, 'reset pc');
  assertEq(cpu.sp, 0xFD, 'sp');
  assertEq(cpu.p, 0x24, 'p = I|U');
  assertEq(cpu.a, 0, 'a');
  assertEq(cpu.x, 0, 'x');
  assertEq(cpu.y, 0, 'y');
  // Reset again after dirtying state: cycles return to 7, registers zeroed.
  cpu.a = 0x11;
  cpu.x = 0x22;
  cpu.y = 0x33;
  cpu.sp = 0x12;
  cpu.p = 0xFF;
  cpu.cycles = 999;
  assertEq(cpu.reset(), 7, 'second reset return');
  assertEq(cpu.cycles, 7, 'second reset cycles');
  assertEq(cpu.a, 0);
  assertEq(cpu.x, 0);
  assertEq(cpu.y, 0);
  assertEq(cpu.sp, 0xFD);
  assertEq(cpu.p, 0x24);
  assertEq(cpu.pc, 0x8000);
});

// Expected step() cycles for every opcode 0x00..0xFF with a zeroed controlled
// bus after reset (operands zero => no page crossings; branches taken exactly
// when the reset flags N=0,V=0,Z=0,C=0 make them taken). Undefined opcodes are
// the documented 2-cycle NOP fallback.
const EXPECTED_BASE_CYCLES = [
  // 0x00
  [7, 6, 2, 8, 3, 3, 5, 5, 3, 2, 2, 2, 4, 4, 6, 6],
  // 0x10
  [3, 5, 2, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7],
  // 0x20
  [6, 6, 2, 8, 3, 3, 5, 5, 4, 2, 2, 2, 4, 4, 6, 6],
  // 0x30
  [2, 5, 2, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7],
  // 0x40
  [6, 6, 2, 8, 3, 3, 5, 5, 3, 2, 2, 2, 3, 4, 6, 6],
  // 0x50
  [3, 5, 2, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7],
  // 0x60
  [6, 6, 2, 8, 3, 3, 5, 5, 4, 2, 2, 2, 5, 4, 6, 6],
  // 0x70
  [2, 5, 2, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7],
  // 0x80
  [2, 6, 2, 6, 3, 3, 3, 3, 2, 2, 2, 2, 4, 4, 4, 4],
  // 0x90
  [3, 6, 2, 6, 4, 4, 4, 4, 2, 5, 2, 5, 5, 5, 5, 5],
  // 0xA0
  [2, 6, 2, 6, 3, 3, 3, 3, 2, 2, 2, 2, 4, 4, 4, 4],
  // 0xB0
  [2, 5, 2, 5, 4, 4, 4, 4, 2, 4, 2, 4, 4, 4, 4, 4],
  // 0xC0
  [2, 6, 2, 8, 3, 3, 5, 5, 2, 2, 2, 2, 4, 4, 6, 6],
  // 0xD0
  [3, 5, 2, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7],
  // 0xE0
  [2, 6, 2, 8, 3, 3, 5, 5, 2, 2, 2, 2, 4, 4, 6, 6],
  // 0xF0
  [2, 5, 2, 8, 4, 4, 6, 6, 2, 4, 2, 7, 4, 4, 7, 7],
];

test('opcode table: 256 entries and all opcodes step without throwing', () => {
  assertEq(OPCODES.length, 256, 'OPCODES length');
  for (let code = 0; code < 256; code++) {
    const op = OPCODES[code];
    assertTrue(op && op.code === code, `opcode metadata ${code}`);
    assertTrue(typeof op.name === 'string' && op.name.length > 0, `opcode name ${code}`);
    assertTrue(typeof op.mode === 'string', `opcode mode ${code}`);
    assertTrue(Number.isInteger(op.cycles) && op.cycles >= 2 && op.cycles <= 8, `opcode table cycles ${code}`);

    const e = env([code], { origin: 0x0200 });
    const cycles = e.cpu.step();
    assertTrue(Number.isInteger(cycles), `cycles integer for 0x${code.toString(16)}`);
    assertTrue(cycles >= 2 && cycles <= 8, `sane cycle count for 0x${code.toString(16)}: ${cycles}`);
    const expected = EXPECTED_BASE_CYCLES[code >> 4][code & 0x0F];
    assertEq(cycles, expected, `cycle count for opcode 0x${code.toString(16)} (${op.name} ${op.mode})`);
    assertTrue(e.cpu.pc >= 0 && e.cpu.pc <= 0xFFFF, `pc in range for 0x${code.toString(16)}`);
    // Internal invariant still holds after every opcode.
    assertEq(e.cpu.p & FLAG_U, FLAG_U, `P bit5 after 0x${code.toString(16)}`);
    assertEq(e.cpu.p & FLAG_B, 0, `P bit4 after 0x${code.toString(16)}`);
  }
});

test('undefined/JAM opcodes act as 1-byte 2-cycle NOPs', () => {
  const undefinedOps = [0x02, 0x12, 0x22, 0x32, 0x42, 0x52, 0x62, 0x72, 0x92, 0xB2, 0xD2, 0xF2];
  for (const op of undefinedOps) {
    const meta = OPCODES[op];
    assertEq(meta.name, 'NOP', `meta name 0x${op.toString(16)}`);
    assertEq(meta.mode, 'imp', `meta mode 0x${op.toString(16)}`);
    assertEq(meta.cycles, 2, `meta cycles 0x${op.toString(16)}`);
    assertEq(meta.kind, 'special', `meta kind 0x${op.toString(16)}`);

    const init = { a: 0x11, x: 0x22, y: 0x33, sp: 0xFD, p: 0x20 | FLAG_N | FLAG_V | FLAG_I };
    const e = env([op, 0xEA], { init });
    assertEq(e.cpu.step(), 2, `cycles 0x${op.toString(16)}`);
    assertEq(e.cpu.pc, 0x0201, `pc 0x${op.toString(16)}`);
    assertEq(e.cpu.a, 0x11);
    assertEq(e.cpu.x, 0x22);
    assertEq(e.cpu.y, 0x33);
    assertEq(e.cpu.sp, 0xFD);
    assertEq(e.cpu.p, 0x20 | FLAG_N | FLAG_V | FLAG_I);
    assertEq(e.bus.writes.length, 0, `no writes 0x${op.toString(16)}`);
  }
});

test('official NOP variants: sizes, cycles, page crossing, no side effects', () => {
  for (const op of [0x1A, 0x3A, 0x5A, 0x7A, 0xDA, 0xFA, 0xEA]) {
    const e = env([op, 0xAA], { init: { a: 0x11, x: 0x22, y: 0x33, p: 0x20 | FLAG_N | FLAG_C } });
    assertEq(e.cpu.step(), 2, `NOP ${op.toString(16)} cycles`);
    assertEq(e.cpu.pc, 0x0201, `NOP ${op.toString(16)} pc`);
    assertEq(e.cpu.a, 0x11);
    assertEq(e.cpu.x, 0x22);
    assertEq(e.cpu.y, 0x33);
    assertEq(e.cpu.p, 0x20 | FLAG_N | FLAG_C);
  }
  for (const op of [0x80, 0x82, 0x89, 0xC2, 0xE2]) {
    const e = env([op, 0xAA, 0xBB]);
    assertEq(e.cpu.step(), 2, `NOP imm ${op.toString(16)} cycles`);
    assertEq(e.cpu.pc, 0x0202, `NOP imm ${op.toString(16)} pc`);
  }
  let e = env([0x04, 0x10], { mem: [[0x10, 0x99]] });
  assertEq(e.cpu.step(), 3);
  assertEq(e.cpu.pc, 0x0202);
  e = env([0x44, 0x10]);
  assertEq(e.cpu.step(), 3);
  e = env([0x64, 0x10]);
  assertEq(e.cpu.step(), 3);
  e = env([0x0C, 0x00, 0x12], { mem: [[0x1200, 0x99]] });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.pc, 0x0203);
  // NOP zp,X
  e = env([0x14, 0x10], { init: { x: 5 }, mem: [[0x15, 0x99]] });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.pc, 0x0202);
  for (const op of [0x34, 0x54, 0x74, 0xD4, 0xF4]) {
    const t = env([op, 0x10], { init: { x: 5 }, mem: [[0x15, 0x99]] });
    assertEq(t.cpu.step(), 4, `NOP zpx ${op.toString(16)}`);
  }
  // NOP abs,X: 4 cycles no cross, 5 cycles with page cross
  e = env([0x1C, 0xF0, 0x12], { init: { x: 0x05 }, mem: [[0x12F5, 0x99]] });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.pc, 0x0203);
  e = env([0x1C, 0xF0, 0x12], { init: { x: 0x20 }, mem: [[0x1310, 0x99]] });
  assertEq(e.cpu.step(), 5);
  assertEq(e.cpu.pc, 0x0203);
  for (const op of [0x3C, 0x5C, 0x7C, 0xDC, 0xFC]) {
    const t = env([op, 0xF0, 0x12], { init: { x: 0x20 }, mem: [[0x1310, 0x99]] });
    assertEq(t.cpu.step(), 5, `NOP absx ${op.toString(16)} cross`);
  }
});

test('ADC: binary edge cases and N/V/Z/C flags', () => {
  const cases = [
    // a, val, carryIn, result, C, V, N, Z
    [0x50, 0x50, 0, 0xA0, false, true, true, false],
    [0xFF, 0x01, 0, 0x00, true, false, false, true],
    [0xFF, 0x00, 1, 0x00, true, false, false, true],
    [0x7F, 0x00, 1, 0x80, false, true, true, false],
    [0x80, 0x80, 0, 0x00, true, true, false, true],
    [0x01, 0x02, 0, 0x03, false, false, false, false],
    [0x7F, 0x01, 0, 0x80, false, true, true, false],
    [0x80, 0xFF, 0, 0x7F, true, true, false, false],
    [0x80, 0x80, 1, 0x01, true, true, false, false],
  ];
  for (const [a, val, carryIn, res, c, v, n, z] of cases) {
    const e = stepOp([0x69, val], { a, p: 0x20 | (carryIn ? FLAG_C : 0) });
    assertEq(e.cycles, 2, `ADC cycles`);
    assertEq(e.cpu.a, res, `ADC ${a.toString(16)}+${val.toString(16)}+${carryIn}`);
    assertFlagState(e.cpu, { C: c, V: v, N: n, Z: z }, `ADC ${a.toString(16)}+${val.toString(16)}+${carryIn}`);
  }
});

test('SBC: binary edge cases, borrow, N/V/Z/C flags', () => {
  const cases = [
    // a, val, carryIn(no borrow), result, C, V, N, Z
    [0x50, 0x30, 1, 0x20, true, false, false, false],
    [0x50, 0x70, 1, 0xE0, false, false, true, false],
    [0x50, 0xB0, 1, 0xA0, false, true, true, false],
    [0x00, 0x00, 1, 0x00, true, false, false, true],
    [0x00, 0x01, 1, 0xFF, false, false, true, false],
    [0xD0, 0x70, 1, 0x60, true, true, false, false],
    [0x10, 0x05, 0, 0x0A, true, false, false, false],
    [0x00, 0x00, 0, 0xFF, false, false, true, false],
    [0x80, 0x01, 1, 0x7F, true, true, false, false],
  ];
  for (const [a, val, carryIn, res, c, v, n, z] of cases) {
    const label = `SBC ${a.toString(16)}-${val.toString(16)}-${1 - carryIn}`;
    const e = stepOp([0xE9, val], { a, p: 0x20 | (carryIn ? FLAG_C : 0) });
    assertEq(e.cycles, 2, 'SBC cycles');
    assertEq(e.cpu.a, res, `${label} result`);
    assertFlagState(e.cpu, { C: c, V: v, N: n, Z: z }, label);
  }
});

test('NES 2A03 ignores decimal mode for ADC/SBC; D flag still stored', () => {
  const e = env([
    0xF8,             // SED
    0x18,             // CLC
    0xA9, 0x09,       // LDA #$09
    0x69, 0x09,       // ADC #$09 -> binary 0x12 (BCD would be 0x18)
    0x85, 0x10,       // STA $10
    0x38,             // SEC
    0xA9, 0x10,       // LDA #$10
    0xE9, 0x01,       // SBC #$01 -> binary 0x0F (BCD would be 0x09)
    0x85, 0x11,       // STA $11
    0xD8,             // CLD
  ]);
  const cycles = [2, 2, 2, 2, 3, 2, 2, 2, 3, 2];
  let total = 0;
  for (let i = 0; i < cycles.length; i++) {
    const c = e.cpu.step();
    assertEq(c, cycles[i], `step ${i} cycles`);
    total += c;
    if (i === 3) {
      assertEq(e.cpu.a, 0x12, 'ADC with D set is binary');
      assertFlagState(e.cpu, { D: true, C: false, V: false, N: false, Z: false }, 'after ADC with D set');
    }
    if (i === 8) {
      assertEq(e.cpu.a, 0x0F, 'SBC with D set is binary');
      assertFlagState(e.cpu, { D: true, C: true, V: false, N: false, Z: false }, 'after SBC with D set');
    }
  }
  assertEq(e.cpu.cycles, 7 + total);
  assertEq(e.bus.mem[0x10], 0x12);
  assertEq(e.bus.mem[0x11], 0x0F);
  assertFlagState(e.cpu, { D: false });

  // SBC with borrow in and D set
  const t = stepOp([0xE9, 0x01], { a: 0x00, p: 0x20 | FLAG_D | FLAG_C });
  assertEq(t.cpu.a, 0xFF);
  assertFlagState(t.cpu, { D: true, C: false, N: true, Z: false, V: false });
});

test('logic ops: AND/ORA/EOR and BIT', () => {
  let e = stepOp([0x29, 0x3C], { a: 0xF0, p: 0x20 | FLAG_C | FLAG_V });
  assertEq(e.cpu.a, 0x30);
  assertFlagState(e.cpu, { C: true, V: true, Z: false, N: false });

  e = stepOp([0x09, 0x01], { a: 0x80, p: 0x20 });
  assertEq(e.cpu.a, 0x81);
  assertFlagState(e.cpu, { Z: false, N: true });

  e = stepOp([0x49, 0xFF], { a: 0xFF, p: 0x20 });
  assertEq(e.cpu.a, 0x00);
  assertFlagState(e.cpu, { Z: true, N: false });

  // BIT zp: Z = (A & M)==0, N/V = memory bits 7/6
  e = stepOp([0x24, 0x10], { a: 0x0F, p: 0x20 }, [[0x10, 0xC0]]);
  assertEq(e.cycles, 3);
  assertEq(e.cpu.a, 0x0F, 'BIT does not modify A');
  assertFlagState(e.cpu, { Z: true, N: true, V: true });

  e = stepOp([0x2C, 0x00, 0x12], { a: 0x10, p: 0x20 | FLAG_C }, [[0x1200, 0x30]]);
  assertEq(e.cycles, 4);
  assertFlagState(e.cpu, { Z: false, N: false, V: false, C: true });
});

test('CMP/CPX/CPY flags and modes', () => {
  let e = stepOp([0xC9, 0x50], { a: 0x50, p: 0x20 });
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  e = stepOp([0xC9, 0x60], { a: 0x50, p: 0x20 });
  assertFlagState(e.cpu, { C: false, Z: false, N: true });
  e = stepOp([0xC9, 0x40], { a: 0x50, p: 0x20 });
  assertFlagState(e.cpu, { C: true, Z: false, N: false });

  e = stepOp([0xC5, 0x10], { a: 0x10, p: 0x20 }, [[0x10, 0x10]]);
  assertEq(e.cycles, 3);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  e = stepOp([0xC1, 0x20], { a: 0x10, x: 0, p: 0x20 }, [[0x20, 0x00], [0x21, 0x30], [0x3000, 0x11]]);
  assertEq(e.cycles, 6);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });

  e = stepOp([0xE0, 0x40], { x: 0x40, p: 0x20 });
  assertEq(e.cycles, 2);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  e = stepOp([0xC0, 0x50], { y: 0x40, p: 0x20 });
  assertEq(e.cycles, 2);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });
  e = stepOp([0xE4, 0x10], { x: 0x20, p: 0x20 }, [[0x10, 0x20]]);
  assertEq(e.cycles, 3);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  e = stepOp([0xCC, 0x00, 0x12], { y: 0x20, p: 0x20 }, [[0x1200, 0x20]]);
  assertEq(e.cycles, 4);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
});

test('loads, stores, transfers, register inc/dec', () => {
  const e = env([
    0xA9, 0x12,       // LDA #$12
    0xA2, 0x34,       // LDX #$34
    0xA0, 0x56,       // LDY #$56
    0x85, 0x10,       // STA $10
    0x86, 0x11,       // STX $11
    0x84, 0x12,       // STY $12
    0x8D, 0x34, 0x12, // STA $1234
    0x8E, 0x35, 0x12, // STX $1235
    0x8C, 0x36, 0x12, // STY $1236
  ]);
  const cycles = [2, 2, 2, 3, 3, 3, 4, 4, 4];
  for (const c of cycles) assertEq(e.cpu.step(), c);
  assertEq(e.cpu.a, 0x12);
  assertEq(e.cpu.x, 0x34);
  assertEq(e.cpu.y, 0x56);
  assertEq(e.bus.mem[0x10], 0x12);
  assertEq(e.bus.mem[0x11], 0x34);
  assertEq(e.bus.mem[0x12], 0x56);
  assertEq(e.bus.mem[0x1234], 0x12);
  assertEq(e.bus.mem[0x1235], 0x34);
  assertEq(e.bus.mem[0x1236], 0x56);
  assertFlagState(e.cpu, { Z: false, N: false });

  let t = stepOp([0xAD, 0x00, 0x12], { p: 0x20 }, [[0x1200, 0x00]]);
  assertEq(t.cycles, 4);
  assertEq(t.cpu.a, 0x00);
  assertFlagState(t.cpu, { Z: true, N: false });
  t = stepOp([0xAE, 0x00, 0x12], { p: 0x20 }, [[0x1200, 0x80]]);
  assertEq(t.cpu.x, 0x80);
  assertFlagState(t.cpu, { Z: false, N: true });
  t = stepOp([0xAC, 0x00, 0x12], { p: 0x20 }, [[0x1200, 0x7F]]);
  assertEq(t.cpu.y, 0x7F);
  assertFlagState(t.cpu, { Z: false, N: false });

  // Transfers
  t = stepOp([0xAA], { a: 0x80, p: 0x20 }); // TAX
  assertEq(t.cpu.x, 0x80);
  assertFlagState(t.cpu, { Z: false, N: true });
  t = stepOp([0x8A], { x: 0x00, p: 0x20 | FLAG_N }); // TXA
  assertEq(t.cpu.a, 0x00);
  assertFlagState(t.cpu, { Z: true, N: false });
  t = stepOp([0xA8], { a: 0x7F, p: 0x20 | FLAG_Z }); // TAY
  assertEq(t.cpu.y, 0x7F);
  assertFlagState(t.cpu, { Z: false, N: false });
  t = stepOp([0x98], { y: 0xFF, p: 0x20 }); // TYA
  assertEq(t.cpu.a, 0xFF);
  assertFlagState(t.cpu, { Z: false, N: true });
  t = stepOp([0xBA], { sp: 0x80, p: 0x20 }); // TSX
  assertEq(t.cpu.x, 0x80);
  assertFlagState(t.cpu, { Z: false, N: true });
  t = stepOp([0x9A], { x: 0x00, p: 0x20 | FLAG_N | FLAG_Z }); // TXS: no flags
  assertEq(t.cpu.sp, 0x00);
  assertEq(t.cpu.p, 0x20 | FLAG_N | FLAG_Z);

  // INX/DEX/INY/DEY wrap and flags, preserve C
  t = stepOp([0xE8], { x: 0xFF, p: 0x20 | FLAG_C });
  assertEq(t.cpu.x, 0x00);
  assertFlagState(t.cpu, { Z: true, N: false, C: true });
  t = stepOp([0xCA], { x: 0x00, p: 0x20 });
  assertEq(t.cpu.x, 0xFF);
  assertFlagState(t.cpu, { Z: false, N: true });
  t = stepOp([0xC8], { y: 0x7F, p: 0x20 });
  assertEq(t.cpu.y, 0x80);
  assertFlagState(t.cpu, { Z: false, N: true });
  t = stepOp([0x88], { y: 0x01, p: 0x20 });
  assertEq(t.cpu.y, 0x00);
  assertFlagState(t.cpu, { Z: true, N: false });
});

test('flag instructions and SED/CLD D-bit handling', () => {
  let e = stepOp([0x38], { p: 0x20 }); // SEC
  assertEq(e.cycles, 2);
  assertFlagState(e.cpu, { C: true });
  e = stepOp([0x18], { p: 0x20 | FLAG_C }); // CLC
  assertFlagState(e.cpu, { C: false });
  e = stepOp([0x78], { p: 0x20 }); // SEI
  assertFlagState(e.cpu, { I: true });
  e = stepOp([0x58], { p: 0x20 | FLAG_I }); // CLI
  assertFlagState(e.cpu, { I: false });
  e = stepOp([0xB8], { p: 0x20 | FLAG_V }); // CLV
  assertFlagState(e.cpu, { V: false });
  e = stepOp([0xF8], { p: 0x20 }); // SED
  assertFlagState(e.cpu, { D: true });
  e = stepOp([0xD8], { p: 0x20 | FLAG_D }); // CLD
  assertFlagState(e.cpu, { D: false });

  // SED then PHP pushes D alongside B=1,U=1 (P=0x24 -> SED 0x2C -> push 0x3C)
  e = env([0xF8, 0x08]);
  assertEq(e.cpu.step(), 2);
  assertEq(e.cpu.step(), 3);
  assertEq(e.bus.mem[0x01FD], 0x3C);
  assertEq(e.cpu.sp, 0xFC);
});

test('addressing modes: read cycle counts and page crossing', () => {
  let e = stepOp([0xA9, 0x42]);
  assertEq(e.cycles, 2);
  assertEq(e.cpu.a, 0x42);
  assertEq(e.cpu.pc, 0x0202);

  e = stepOp([0xA5, 0x10], {}, [[0x0010, 0x55]]);
  assertEq(e.cycles, 3);
  assertEq(e.cpu.a, 0x55);

  e = stepOp([0xB5, 0x10], { x: 0x05 }, [[0x0015, 0x66]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.a, 0x66);

  e = stepOp([0xAD, 0x00, 0x12], {}, [[0x1200, 0x77]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.a, 0x77);

  // LDA abs,X: no cross = 4, cross = 5
  e = stepOp([0xBD, 0xF0, 0x12], { x: 0x05 }, [[0x12F5, 0x88]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.a, 0x88);
  e = stepOp([0xBD, 0xF0, 0x12], { x: 0x20 }, [[0x1310, 0x99]]);
  assertEq(e.cycles, 5);
  assertEq(e.cpu.a, 0x99);

  // LDA abs,Y: no cross = 4, cross = 5
  e = stepOp([0xB9, 0xF0, 0x12], { y: 0x05 }, [[0x12F5, 0xAA]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.a, 0xAA);
  e = stepOp([0xB9, 0xF0, 0x12], { y: 0x20 }, [[0x1310, 0xAB]]);
  assertEq(e.cycles, 5);
  assertEq(e.cpu.a, 0xAB);

  // LDA (zp,X) = 6
  e = stepOp([0xA1, 0x20], { x: 0x05 }, [[0x0025, 0x00], [0x0026, 0x30], [0x3000, 0xBC]]);
  assertEq(e.cycles, 6);
  assertEq(e.cpu.a, 0xBC);

  // LDA (zp),Y: no cross = 5, cross = 6
  e = stepOp([0xB1, 0x20], { y: 0x05 }, [[0x0020, 0xF0], [0x0021, 0x12], [0x12F5, 0xCD]]);
  assertEq(e.cycles, 5);
  assertEq(e.cpu.a, 0xCD);
  e = stepOp([0xB1, 0x20], { y: 0x20 }, [[0x0020, 0xF0], [0x0021, 0x12], [0x1310, 0xCE]]);
  assertEq(e.cycles, 6);
  assertEq(e.cpu.a, 0xCE);

  // Other read families respect page crossing too
  e = stepOp([0xBE, 0xF0, 0x12], { y: 0x20 }, [[0x1310, 0x11]]); // LDX abs,Y
  assertEq(e.cycles, 5);
  assertEq(e.cpu.x, 0x11);
  e = stepOp([0xBC, 0xF0, 0x12], { x: 0x20 }, [[0x1310, 0x12]]); // LDY abs,X
  assertEq(e.cycles, 5);
  assertEq(e.cpu.y, 0x12);
  e = stepOp([0x71, 0x20], { a: 0x00, y: 0x20, p: 0x20 }, [[0x0020, 0xF0], [0x0021, 0x12], [0x1310, 0x05]]); // ADC (zp),Y
  assertEq(e.cycles, 6);
  assertEq(e.cpu.a, 0x05);
  e = stepOp([0x39, 0xF0, 0x12], { a: 0xF0, y: 0x20, p: 0x20 }, [[0x1310, 0x0F]]); // AND abs,Y
  assertEq(e.cycles, 5);
  assertEq(e.cpu.a, 0x00);
});

test('addressing modes: store cycle counts never take page-cross penalties', () => {
  let e = stepOp([0x85, 0x10], { a: 0x11 });
  assertEq(e.cycles, 3);
  assertEq(e.bus.mem[0x10], 0x11);

  e = stepOp([0x95, 0x10], { a: 0x22, x: 5 });
  assertEq(e.cycles, 4);
  assertEq(e.bus.mem[0x15], 0x22);

  e = stepOp([0x8D, 0x00, 0x12], { a: 0x33 });
  assertEq(e.cycles, 4);
  assertEq(e.bus.mem[0x1200], 0x33);

  // STA abs,X: 5 cycles with and without crossing
  e = stepOp([0x9D, 0xF0, 0x12], { a: 0x44, x: 5 });
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x12F5], 0x44);
  e = stepOp([0x9D, 0xF0, 0x12], { a: 0x45, x: 0x20 });
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x1310], 0x45);

  // STA abs,Y = 5 even when crossing
  e = stepOp([0x99, 0xF0, 0x12], { a: 0x46, y: 0x20 });
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x1310], 0x46);

  // STA (zp,X) = 6
  e = stepOp([0x81, 0x20], { a: 0x47, x: 5 }, [[0x25, 0x00], [0x26, 0x30]]);
  assertEq(e.cycles, 6);
  assertEq(e.bus.mem[0x3000], 0x47);

  // STA (zp),Y = 6 even when crossing
  e = stepOp([0x91, 0x20], { a: 0x48, y: 0x20 }, [[0x20, 0xF0], [0x21, 0x12]]);
  assertEq(e.cycles, 6);
  assertEq(e.bus.mem[0x1310], 0x48);

  // STX zpy, STY zpx
  e = stepOp([0x96, 0x10], { x: 0x55, y: 5 });
  assertEq(e.cycles, 4);
  assertEq(e.bus.mem[0x15], 0x55);
  e = stepOp([0x94, 0x10], { y: 0x66, x: 5 });
  assertEq(e.cycles, 4);
  assertEq(e.bus.mem[0x15], 0x66);
});

test('zero-page wrap and indirect pointer wrap', () => {
  // LDA $FF,X with X=2 reads $0001, not $0101
  let e = stepOp([0xB5, 0xFF], { x: 2 }, [[0x0001, 0x77], [0x0101, 0x99]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.a, 0x77);

  // LDX $FF,Y with Y=1 reads $0000, not $0100
  e = stepOp([0xB6, 0xFF], { y: 1 }, [[0x0000, 0x66], [0x0100, 0x88]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.x, 0x66);

  // STA $FF,X wraps within zero page
  e = stepOp([0x95, 0xFF], { a: 0x5A, x: 2 });
  assertEq(e.cycles, 4);
  assertEq(e.bus.mem[0x0001], 0x5A);
  assertEq(e.bus.mem[0x0101], 0);

  // LDA ($FF,X) with X=1: pointer is at $00/$01, not $0100/$0101
  e = stepOp([0xA1, 0xFF], { x: 1 }, [
    [0x0000, 0x56], [0x0001, 0x34],
    [0x0100, 0x00], [0x0101, 0x20],
    [0x3456, 0xAA], [0x2000, 0xBB],
  ]);
  assertEq(e.cycles, 6);
  assertEq(e.cpu.a, 0xAA);

  // LDA ($FF),Y: pointer low at $FF, high wraps to $00
  e = stepOp([0xB1, 0xFF], { y: 2 }, [
    [0x00FF, 0x00], [0x0000, 0x30], [0x0100, 0x50],
    [0x3002, 0xCC], [0x5002, 0xDD],
  ]);
  assertEq(e.cycles, 5);
  assertEq(e.cpu.a, 0xCC);

  // LDA ($FE,X) with X=1: pointer low from $FF, high wraps from $00
  e = stepOp([0xA1, 0xFE], { x: 1 }, [
    [0x00FF, 0x34], [0x0000, 0x12], [0x0100, 0x99], [0x1234, 0x77],
  ]);
  assertEq(e.cycles, 6);
  assertEq(e.cpu.a, 0x77);
});

test('stack wraparound and PHA/PLA/PHP/PLP semantics', () => {
  // SP=0: first push $0100 -> SP=$FF; second push $01FF -> SP=$FE
  let e = env([0x48, 0x48], { init: { a: 0xAB, sp: 0x00 } });
  assertEq(e.cpu.step(), 3);
  assertEq(e.bus.mem[0x0100], 0xAB);
  assertEq(e.cpu.sp, 0xFF);
  assertEq(e.cpu.step(), 3);
  assertEq(e.bus.mem[0x01FF], 0xAB);
  assertEq(e.cpu.sp, 0xFE);

  // PLA pops upward with wrap: SP=$FE -> $01FF, then $0100
  e = env([0x68, 0x68], { init: { sp: 0xFE }, mem: [[0x01FF, 0x80], [0x0100, 0x00]] });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.a, 0x80);
  assertFlagState(e.cpu, { N: true, Z: false });
  assertEq(e.cpu.sp, 0xFF);
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.a, 0x00);
  assertFlagState(e.cpu, { N: false, Z: true });
  assertEq(e.cpu.sp, 0x00);

  // PHP pushes P with B=1 and U=1
  e = env([0x08], { init: { p: 0x24 } });
  assertEq(e.cpu.step(), 3);
  assertEq(e.bus.mem[0x01FD], 0x34);
  assertEq(e.cpu.sp, 0xFC);

  // PLP: pulled B bit is ignored, U is forced on
  e = env([0x28], { init: { sp: 0xFE }, mem: [[0x01FF, 0xFF]] });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.p, 0xEF);
  assertEq(e.cpu.sp, 0xFF);

  e = env([0x28], { init: { sp: 0xFE }, mem: [[0x01FF, 0x00]] });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.p, 0x20);

  e = env([0x28], { init: { sp: 0xFE }, mem: [[0x01FF, 0x08]] }); // D=1 only
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.p, 0x28); // D|U, B clear
});

test('JMP abs and JMP indirect ($xxFF page-wrap bug)', () => {
  let e = stepOp([0x4C, 0x34, 0x12]);
  assertEq(e.cycles, 3);
  assertEq(e.cpu.pc, 0x1234);

  // Pointer at $12FF: high byte comes from $1200, not $1300.
  e = stepOp([0x6C, 0xFF, 0x12], {}, [
    [0x12FF, 0x34], [0x1200, 0x12], [0x1300, 0x99],
  ]);
  assertEq(e.cycles, 5);
  assertEq(e.cpu.pc, 0x1234);

  // Normal pointer (not at page end) works as expected.
  e = stepOp([0x6C, 0xFE, 0x12], {}, [[0x12FE, 0x78], [0x12FF, 0x56]]);
  assertEq(e.cycles, 5);
  assertEq(e.cpu.pc, 0x5678);
});

test('JSR/RTS stack layout and cycles', () => {
  const e = env([0x20, 0x34, 0x12], { origin: 0x03F0 });
  assertEq(e.cpu.step(), 6);
  assertEq(e.cpu.pc, 0x1234);
  assertEq(e.cpu.sp, 0xFB);
  assertEq(e.bus.mem[0x01FD], 0x03, 'JSR pushes PC high first');
  assertEq(e.bus.mem[0x01FC], 0xF2, 'JSR pushes PC low second');
  assertEq(e.bus.mem[0x01FB], 0x00, 'no extra stack byte');

  e.bus.load(0x1234, [0x60]); // RTS
  assertEq(e.cpu.step(), 6);
  assertEq(e.cpu.pc, 0x03F3);
  assertEq(e.cpu.sp, 0xFD);
});

test('BRK/RTI: padding skip, pushed P with B=1, vector and restore', () => {
  const e = env([0x00, 0xEA], { origin: 0x03F0, irq: 0x9000 });
  e.cpu.p = 0x20; // I clear, U set
  assertEq(e.cpu.step(), 7);
  assertEq(e.cpu.pc, 0x9000);
  assertEq(e.cpu.sp, 0xFA);
  assertEq(e.bus.mem[0x01FD], 0x03, 'PCH of $03F2 (padding skipped)');
  assertEq(e.bus.mem[0x01FC], 0xF2, 'PCL of $03F2');
  assertEq(e.bus.mem[0x01FB], 0x30, 'P pushed with B=1, U=1');
  assertEq(e.cpu.p, 0x24, 'I set after BRK');

  e.bus.load(0x9000, [0x40]); // RTI
  assertEq(e.cpu.step(), 6);
  assertEq(e.cpu.pc, 0x03F2);
  assertEq(e.cpu.sp, 0xFD);
  assertEq(e.cpu.p, 0x20, 'P restored (B ignored, U set)');
});

test('IRQ and NMI entry, stack frame, vectors, and masking', () => {
  // IRQ is ignored while I is set
  let e = env([], { origin: 0x0400, irq: 0xB000 });
  e.cpu.pc = 0x0400;
  e.cpu.cycles = 100;
  const before = e.cpu.getState();
  assertEq(e.cpu.irq(), 0);
  assertDeep(e.cpu.getState(), before, 'IRQ ignored state');
  assertEq(e.bus.writes.length, 0, 'IRQ ignored no writes');

  // IRQ taken when I clear
  e = env([], { origin: 0x0400, irq: 0xB000 });
  e.cpu.pc = 0x0400;
  e.cpu.p = 0x20;
  const cyc0 = e.cpu.cycles;
  assertEq(e.cpu.irq(), 7);
  assertEq(e.cpu.cycles, cyc0 + 7);
  assertEq(e.cpu.pc, 0xB000);
  assertEq(e.cpu.sp, 0xFA);
  assertEq(e.bus.mem[0x01FD], 0x04, 'IRQ PCH');
  assertEq(e.bus.mem[0x01FC], 0x00, 'IRQ PCL');
  assertEq(e.bus.mem[0x01FB], 0x20, 'IRQ P: B=0, U=1');
  assertEq(e.cpu.p, 0x24, 'I set after IRQ');

  // NMI taken even with I set; pushes pre-NMI P with B=0,U=1
  e = env([], { origin: 0x0500, nmi: 0xA000 });
  e.cpu.pc = 0x0500;
  e.cpu.p = 0x24;
  const cyc1 = e.cpu.cycles;
  assertEq(e.cpu.nmi(), 7);
  assertEq(e.cpu.cycles, cyc1 + 7);
  assertEq(e.cpu.pc, 0xA000);
  assertEq(e.cpu.sp, 0xFA);
  assertEq(e.bus.mem[0x01FD], 0x05, 'NMI PCH');
  assertEq(e.bus.mem[0x01FC], 0x00, 'NMI PCL');
  assertEq(e.bus.mem[0x01FB], 0x24, 'NMI P keeps pre-interrupt I, B=0, U=1');
  assertEq(e.cpu.p, 0x24);

  // NMI with I clear pushes I=0 and then sets I
  e = env([], { origin: 0x0500, nmi: 0xA000 });
  e.cpu.pc = 0x0500;
  e.cpu.p = 0x20;
  assertEq(e.cpu.nmi(), 7);
  assertEq(e.bus.mem[0x01FB], 0x20);
  assertEq(e.cpu.p, 0x24);
});

test('branches: taken/not-taken, page crossing, all 8 conditions', () => {
  // BEQ not taken
  let e = stepOp([0xF0, 0x05], { p: 0x20 });
  assertEq(e.cycles, 2);
  assertEq(e.cpu.pc, 0x0202);

  // BEQ taken same page
  e = stepOp([0xF0, 0x05], { p: 0x20 | FLAG_Z });
  assertEq(e.cycles, 3);
  assertEq(e.cpu.pc, 0x0207);

  // Taken forward page cross
  e = env([0xF0, 0x0A], { origin: 0x03FC, init: { p: 0x20 | FLAG_Z } });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.pc, 0x0408);

  // Taken backward page cross: BNE at $0400, -16 -> $03F2
  e = env([0xD0, 0xF0], { origin: 0x0400, init: { p: 0x20 } });
  assertEq(e.cpu.step(), 4);
  assertEq(e.cpu.pc, 0x03F2);

  // Taken backward same page: -2 -> $0400
  e = env([0xD0, 0xFE], { origin: 0x0400, init: { p: 0x20 } });
  assertEq(e.cpu.step(), 3);
  assertEq(e.cpu.pc, 0x0400);

  const conds = [
    [0x10, FLAG_N, false], // BPL
    [0x30, FLAG_N, true],  // BMI
    [0x50, FLAG_V, false], // BVC
    [0x70, FLAG_V, true],  // BVS
    [0x90, FLAG_C, false], // BCC
    [0xB0, FLAG_C, true],  // BCS
    [0xD0, FLAG_Z, false], // BNE
    [0xF0, FLAG_Z, true],  // BEQ
  ];
  for (const [op, flag, takenWhenSet] of conds) {
    for (const isSet of [false, true]) {
      const t = env([op, 0x02], { init: { p: 0x20 | (isSet ? flag : 0) } });
      const taken = isSet === takenWhenSet;
      const label = `branch 0x${op.toString(16)} set=${isSet}`;
      assertEq(t.cpu.step(), taken ? 3 : 2, `${label} cycles`);
      assertEq(t.cpu.pc, taken ? 0x0204 : 0x0202, `${label} pc`);
    }
  }
});

test('accumulator shifts/rotates and memory RMW timing/flags/dummy writes', () => {
  // ASL A
  let e = stepOp([0x0A], { a: 0x81, p: 0x20 });
  assertEq(e.cycles, 2);
  assertEq(e.cpu.a, 0x02);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });

  // LSR A
  e = stepOp([0x4A], { a: 0x81, p: 0x20 });
  assertEq(e.cpu.a, 0x40);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });

  // ROL A
  e = stepOp([0x2A], { a: 0x80, p: 0x20 });
  assertEq(e.cpu.a, 0x00);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  e = stepOp([0x2A], { a: 0x01, p: 0x20 | FLAG_C });
  assertEq(e.cpu.a, 0x03);
  assertFlagState(e.cpu, { C: false, Z: false, N: false });

  // ROR A
  e = stepOp([0x6A], { a: 0x01, p: 0x20 });
  assertEq(e.cpu.a, 0x00);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  e = stepOp([0x6A], { a: 0x00, p: 0x20 | FLAG_C });
  assertEq(e.cpu.a, 0x80);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });

  // INC zp: 5 cycles, dummy write old then new, C preserved
  e = stepOp([0xE6, 0x10], { p: 0x20 | FLAG_C }, [[0x0010, 0xFF]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x00);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  assertDeep(e.bus.writes, [[0x0010, 0xFF], [0x0010, 0x00]], 'INC zp write sequence');

  // DEC abs: 6 cycles
  e = stepOp([0xCE, 0x00, 0x12], { p: 0x20 }, [[0x1200, 0x00]]);
  assertEq(e.cycles, 6);
  assertEq(e.bus.mem[0x1200], 0xFF);
  assertFlagState(e.cpu, { Z: false, N: true });

  // INC zp,X: 6 cycles
  e = stepOp([0xF6, 0x10], { x: 5 }, [[0x15, 0x7F]]);
  assertEq(e.cycles, 6);
  assertEq(e.bus.mem[0x15], 0x80);
  assertFlagState(e.cpu, { Z: false, N: true });

  // INC abs,X: always 7 cycles, crossing or not
  e = stepOp([0xFE, 0xF0, 0x12], { x: 5 }, [[0x12F5, 0x01]]);
  assertEq(e.cycles, 7);
  assertEq(e.bus.mem[0x12F5], 0x02);
  e = stepOp([0xFE, 0xF0, 0x12], { x: 0x20 }, [[0x1310, 0x01]]);
  assertEq(e.cycles, 7);
  assertEq(e.bus.mem[0x1310], 0x02);

  // ROL/ROR/ASL/LSR zp: 5 cycles
  e = stepOp([0x26, 0x10], { p: 0x20 | FLAG_C }, [[0x10, 0x80]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x01);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });
  e = stepOp([0x66, 0x10], { p: 0x20 | FLAG_C }, [[0x10, 0x00]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x80);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });
  e = stepOp([0x06, 0x10], { p: 0x20 }, [[0x10, 0x40]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x80);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });
  e = stepOp([0x46, 0x10], { p: 0x20 }, [[0x10, 0x03]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x01);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });

  // ASL abs,X: 7 cycles even with a page cross
  e = stepOp([0x1E, 0xF0, 0x12], { x: 0x20 }, [[0x1310, 0x80]]);
  assertEq(e.cycles, 7);
  assertEq(e.bus.mem[0x1310], 0x00);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
});

test('unofficial LAX and SAX', () => {
  let e = stepOp([0xA7, 0x10], {}, [[0x10, 0x80]]); // LAX zp
  assertEq(e.cycles, 3);
  assertEq(e.cpu.a, 0x80);
  assertEq(e.cpu.x, 0x80);
  assertFlagState(e.cpu, { N: true, Z: false });

  e = stepOp([0xAB, 0x77]); // LAX #imm
  assertEq(e.cycles, 2);
  assertEq(e.cpu.a, 0x77);
  assertEq(e.cpu.x, 0x77);

  // LAX abs,Y no-cross / cross
  e = stepOp([0xBF, 0xF0, 0x12], { y: 0x05 }, [[0x12F5, 0x55]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.a, 0x55);
  assertEq(e.cpu.x, 0x55);
  e = stepOp([0xBF, 0xF0, 0x12], { y: 0x20 }, [[0x1310, 0x66]]);
  assertEq(e.cycles, 5);
  assertEq(e.cpu.a, 0x66);
  assertEq(e.cpu.x, 0x66);

  // LAX (zp),Y with page cross
  e = stepOp([0xB3, 0x20], { y: 0x20 }, [[0x20, 0xF0], [0x21, 0x12], [0x1310, 0x77]]);
  assertEq(e.cycles, 6);
  assertEq(e.cpu.a, 0x77);
  assertEq(e.cpu.x, 0x77);

  // SAX zp
  e = stepOp([0x87, 0x10], { a: 0xF0, x: 0x3C });
  assertEq(e.cycles, 3);
  assertEq(e.bus.mem[0x10], 0x30);

  // SAX zpy
  e = stepOp([0x97, 0x10], { a: 0xFF, x: 0x0F, y: 5 });
  assertEq(e.cycles, 4);
  assertEq(e.bus.mem[0x15], 0x0F);

  // SAX abs
  e = stepOp([0x8F, 0x00, 0x12], { a: 0xFF, x: 0x81 });
  assertEq(e.cycles, 4);
  assertEq(e.bus.mem[0x1200], 0x81);

  // SAX (zp,X): pointer indexed by X, value A & X
  e = stepOp([0x83, 0x20], { a: 0xAA, x: 0x0F }, [[0x002F, 0x00], [0x0030, 0x30]]);
  assertEq(e.cycles, 6);
  assertEq(e.bus.mem[0x3000], 0x0A);
});

test('unofficial RMW combos: DCP, ISC, SLO, RLA, SRE, RRA', () => {
  // DCP zp: DEC $10 (0x41->0x40), CMP A=0x40 -> Z=1,C=1,N=0
  let e = stepOp([0xC7, 0x10], { a: 0x40, p: 0x20 }, [[0x10, 0x41]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x40);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });
  assertDeep(e.bus.writes, [[0x10, 0x41], [0x10, 0x40]], 'DCP dummy write sequence');

  // DCP with A < mem
  e = stepOp([0xC7, 0x10], { a: 0x20, p: 0x20 }, [[0x10, 0x42]]);
  assertEq(e.bus.mem[0x10], 0x41);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });

  // DCP abs,Y: 7 cycles
  e = stepOp([0xDB, 0x00, 0x12], { a: 0x50, y: 0x20 }, [[0x1220, 0x50]]);
  assertEq(e.cycles, 7);
  assertEq(e.bus.mem[0x1220], 0x4F);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });

  // ISC zp: INC $10 (0x0F->0x10), SBC 0x20 - 0x10 with C=1 -> 0x10
  e = stepOp([0xE7, 0x10], { a: 0x20, p: 0x20 | FLAG_C }, [[0x10, 0x0F]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x10);
  assertEq(e.cpu.a, 0x10);
  assertFlagState(e.cpu, { C: true, Z: false, N: false, V: false });

  // ISC with borrow in: 0x10 - 0x10 - 1 = 0xFF
  e = stepOp([0xE7, 0x10], { a: 0x10, p: 0x20 }, [[0x10, 0x0F]]);
  assertEq(e.bus.mem[0x10], 0x10);
  assertEq(e.cpu.a, 0xFF);
  assertFlagState(e.cpu, { C: false, Z: false, N: true, V: false });

  // ISC (zp),Y: 8 cycles
  e = stepOp([0xF3, 0x20], { a: 0x05, y: 0x01, p: 0x20 | FLAG_C }, [
    [0x20, 0x00], [0x21, 0x12], [0x1201, 0x00],
  ]);
  assertEq(e.cycles, 8);
  assertEq(e.bus.mem[0x1201], 0x01);
  assertEq(e.cpu.a, 0x04);
  assertFlagState(e.cpu, { C: true, Z: false, N: false, V: false });

  // SLO zp: ASL $10 0x40->0x80 (C=0), A=0x01|0x80=0x81
  e = stepOp([0x07, 0x10], { a: 0x01, p: 0x20 }, [[0x10, 0x40]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x80);
  assertEq(e.cpu.a, 0x81);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });

  // SLO with carry out: mem 0x80->0x00, C=1, A=0x01
  e = stepOp([0x07, 0x10], { a: 0x01, p: 0x20 }, [[0x10, 0x80]]);
  assertEq(e.bus.mem[0x10], 0x00);
  assertEq(e.cpu.a, 0x01);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });

  // SLO abs,Y: 7 cycles
  e = stepOp([0x1B, 0x00, 0x12], { a: 0x00, y: 0x20, p: 0x20 }, [[0x1220, 0x20]]);
  assertEq(e.cycles, 7);
  assertEq(e.bus.mem[0x1220], 0x40);

  // RLA zp: ROL $10 0x81 with C=0 -> 0x02, C=1; A=0xF0&0x02=0
  e = stepOp([0x27, 0x10], { a: 0xF0, p: 0x20 }, [[0x10, 0x81]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x02);
  assertEq(e.cpu.a, 0x00);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });

  // SRE zp: LSR $10 0x03->0x01, C=1; A=0xFF^0x01=0xFE
  e = stepOp([0x47, 0x10], { a: 0xFF, p: 0x20 }, [[0x10, 0x03]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x01);
  assertEq(e.cpu.a, 0xFE);
  assertFlagState(e.cpu, { C: true, Z: false, N: true });

  // RRA zp: ROR $10 0x02 with C=1 -> 0x81, C=0; ADC 0x10+0x81+0 = 0x91
  e = stepOp([0x67, 0x10], { a: 0x10, p: 0x20 | FLAG_C }, [[0x10, 0x02]]);
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x10], 0x81);
  assertEq(e.cpu.a, 0x91);
  assertFlagState(e.cpu, { C: false, Z: false, N: true, V: false });

  // RRA: ROR carry-out feeds ADC carry-in: mem 0x03 -> 0x01, C=1; 0x10+0x01+1=0x12
  e = stepOp([0x67, 0x10], { a: 0x10, p: 0x20 }, [[0x10, 0x03]]);
  assertEq(e.bus.mem[0x10], 0x01);
  assertEq(e.cpu.a, 0x12);
  assertFlagState(e.cpu, { C: false, Z: false, N: false, V: false });
});

test('unofficial immediate ops: ANC, ALR, ARR, XAA, AXS, USBC, LAS', () => {
  // ANC
  let e = stepOp([0x0B, 0x80], { a: 0xFF, p: 0x20 });
  assertEq(e.cycles, 2);
  assertEq(e.cpu.a, 0x80);
  assertFlagState(e.cpu, { C: true, Z: false, N: true });
  e = stepOp([0x2B, 0x7F], { a: 0xFF, p: 0x20 });
  assertEq(e.cpu.a, 0x7F);
  assertFlagState(e.cpu, { C: false, Z: false, N: false });
  e = stepOp([0x0B, 0x00], { a: 0xFF, p: 0x20 });
  assertEq(e.cpu.a, 0x00);
  assertFlagState(e.cpu, { C: false, Z: true, N: false });

  // ALR
  e = stepOp([0x4B, 0xFF], { a: 0xFF, p: 0x20 });
  assertEq(e.cpu.a, 0x7F);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });
  e = stepOp([0x4B, 0x01], { a: 0x80, p: 0x20 });
  assertEq(e.cpu.a, 0x00);
  assertFlagState(e.cpu, { C: false, Z: true, N: false });

  // ARR
  e = stepOp([0x6B, 0xFF], { a: 0x80, p: 0x20 });
  assertEq(e.cpu.a, 0x40);
  assertFlagState(e.cpu, { C: true, V: true, Z: false, N: false });
  e = stepOp([0x6B, 0xFF], { a: 0x81, p: 0x20 | FLAG_C });
  assertEq(e.cpu.a, 0xC0);
  assertFlagState(e.cpu, { C: true, V: true, Z: false, N: true });
  e = stepOp([0x6B, 0xFF], { a: 0xC0, p: 0x20 | FLAG_C });
  assertEq(e.cpu.a, 0xE0);
  assertFlagState(e.cpu, { C: true, V: false, Z: false, N: true });
  // ARR ignores decimal mode
  e = stepOp([0x6B, 0xFF], { a: 0x80, p: 0x20 | FLAG_D });
  assertEq(e.cpu.a, 0x40);
  assertFlagState(e.cpu, { C: true, V: true, D: true });

  // XAA (magic constant 0xEE)
  e = stepOp([0x8B, 0xFF], { a: 0xFF, x: 0x5A, p: 0x20 });
  assertEq(e.cpu.a, 0x5A);
  assertFlagState(e.cpu, { Z: false, N: false });
  e = stepOp([0x8B, 0xFF], { a: 0x00, x: 0xFF, p: 0x20 });
  assertEq(e.cpu.a, 0xEE);
  assertFlagState(e.cpu, { Z: false, N: true });

  // AXS
  e = stepOp([0xCB, 0x05], { a: 0x0F, x: 0x0F, p: 0x20 });
  assertEq(e.cpu.x, 0x0A);
  assertFlagState(e.cpu, { C: true, Z: false, N: false });
  e = stepOp([0xCB, 0x05], { a: 0x01, x: 0x02, p: 0x20 });
  assertEq(e.cpu.x, 0xFB);
  assertFlagState(e.cpu, { C: false, Z: false, N: true });
  e = stepOp([0xCB, 0x0F], { a: 0x0F, x: 0x0F, p: 0x20 });
  assertEq(e.cpu.x, 0x00);
  assertFlagState(e.cpu, { C: true, Z: true, N: false });

  // USBC ($EB)
  e = stepOp([0xEB, 0x01], { a: 0x10, p: 0x20 | FLAG_C });
  assertEq(e.cycles, 2);
  assertEq(e.cpu.a, 0x0F);
  assertFlagState(e.cpu, { C: true, Z: false, N: false, V: false });

  // LAS abs,Y
  e = stepOp([0xBB, 0x00, 0x12], { sp: 0xFD, p: 0x20 }, [[0x1200, 0xFF]]);
  assertEq(e.cycles, 4);
  assertEq(e.cpu.a, 0xFD);
  assertEq(e.cpu.x, 0xFD);
  assertEq(e.cpu.sp, 0xFD);
  assertFlagState(e.cpu, { Z: false, N: true });
});

test('unofficial unstable stores (documented approximation): SHY, SHX, AHX, TAS', () => {
  // SHY abs,X no crossing: base $1200, X=5, Y=0xFF, magic=(0x12+1)=0x13 -> 0x13
  let e = stepOp([0x9C, 0x00, 0x12], { y: 0xFF, x: 5 });
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x1205], 0x13);
  assertEq(e.cpu.pc, 0x0203);

  // SHY abs,X crossing: base $20F0, X=$20 -> $2110 crosses; Y=1, magic=0x21
  // => val = 0x01; high byte of target replaced by val -> writes $0110
  e = stepOp([0x9C, 0xF0, 0x20], { y: 0x01, x: 0x20 });
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x0110], 0x01);
  assertEq(e.bus.mem[0x2110], 0x00);

  // SHX abs,Y no crossing
  e = stepOp([0x9E, 0x00, 0x12], { x: 0xFF, y: 5 });
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x1205], 0x13);

  // AHX (zp),Y no crossing
  e = stepOp([0x93, 0x20], { a: 0xFF, x: 0xFF, y: 5 }, [[0x20, 0x00], [0x21, 0x12]]);
  assertEq(e.cycles, 6);
  assertEq(e.bus.mem[0x1205], 0x13);

  // AHX abs,Y no crossing
  e = stepOp([0x9F, 0x00, 0x12], { a: 0xFF, x: 0xFF, y: 5 });
  assertEq(e.cycles, 5);
  assertEq(e.bus.mem[0x1205], 0x13);

  // TAS abs,Y: SP=A&X=0x30; value = 0x30 & magic(0x13) = 0x10
  e = stepOp([0x9B, 0x00, 0x12], { a: 0xF0, x: 0x3F, y: 4 });
  assertEq(e.cycles, 5);
  assertEq(e.cpu.sp, 0x30);
  assertEq(e.bus.mem[0x1204], 0x10);
});

// Counted loop: sum 1..10 via X down-counter, storing total at $20.
//   $0200 A2 0A        LDX #$0A
//   $0202 A9 00        LDA #$00
//   $0204 85 20        STA $20
//   $0206 8A           TXA
//   $0207 18           CLC
//   $0208 65 20        ADC $20
//   $020A 85 20        STA $20
//   $020C CA           DEX
//   $020D D0 F7        BNE $06
//   $020F 4C 0F 02     JMP $020F (self)
const LOOP_PROGRAM = [
  0xA2, 0x0A,
  0xA9, 0x00,
  0x85, 0x20,
  0x8A,
  0x18,
  0x65, 0x20,
  0x85, 0x20,
  0xCA,
  0xD0, 0xF7,
  0x4C, 0x0F, 0x02,
];

test('counted loop program: sum 1..10, exact cycles, flags', () => {
  const e = env(LOOP_PROGRAM, { origin: 0x0200 });
  let steps = 0;
  while (e.cpu.pc !== 0x020F && steps < 200) {
    e.cpu.step();
    steps++;
  }
  assertEq(e.cpu.pc, 0x020F, 'reached self-loop');
  assertEq(steps, 63, 'instructions before self-loop');
  assertEq(e.bus.mem[0x20], 55, 'sum 1..10');
  assertEq(e.cpu.a, 55);
  assertEq(e.cpu.x, 0);
  assertEq(e.cpu.cycles, 7 + 156, 'cycles = reset 7 + 9*15 + 14');
  assertFlagState(e.cpu, { Z: true, N: false, C: false });

  // Self-loop JMP costs 3 cycles per iteration and stays put.
  assertEq(e.cpu.step(), 3);
  assertEq(e.cpu.pc, 0x020F);
  assertEq(e.cpu.cycles, 7 + 159);
  assertEq(e.cpu.step(), 3);
  assertEq(e.cpu.pc, 0x020F);
  assertEq(e.cpu.cycles, 7 + 162);
});

test('getState/setState exact roundtrip and mid-program continuation', () => {
  // Reference uninterrupted run to the self-loop entry.
  const full = env(LOOP_PROGRAM, { origin: 0x0200 });
  while (full.cpu.pc !== 0x020F) full.cpu.step();
  const finalState = full.cpu.getState();
  const finalMem = full.bus.mem.slice();
  assertEq(finalState.pc, 0x020F);
  assertEq(finalMem[0x20], 55);

  const prefixes = [1, 2, 3, 5, 9, 17, 31, 48, 62];
  for (const prefix of prefixes) {
    const a = env(LOOP_PROGRAM, { origin: 0x0200 });
    for (let i = 0; i < prefix; i++) a.cpu.step();
    const state = a.cpu.getState();

    assertDeep(Object.keys(state).sort(), ['a', 'cycles', 'p', 'pc', 'sp', 'x', 'y'], `state keys prefix ${prefix}`);
    const json = JSON.parse(JSON.stringify(state));
    assertDeep(json, state, `JSON roundtrip prefix ${prefix}`);

    // Restoring into a fresh CPU (different bus) reproduces the exact state.
    const probeCpu = new CPU6502(new TestBus());
    probeCpu.setState(json);
    assertDeep(probeCpu.getState(), state, `direct state roundtrip prefix ${prefix}`);

    // Clone the bus memory at the prefix, restore CPU state, continue both.
    const b = new TestBus();
    b.mem.set(a.bus.mem);
    b.writes = [];
    const bCpu = new CPU6502(b);
    bCpu.setState(json);
    assertDeep(bCpu.getState(), state, `restored state prefix ${prefix}`);

    while (a.cpu.pc !== 0x020F) {
      const ca = a.cpu.step();
      const cb = bCpu.step();
      assertEq(cb, ca, `cycle parity prefix ${prefix}`);
      assertEq(bCpu.pc, a.cpu.pc, `pc parity prefix ${prefix}`);
      assertEq(bCpu.a, a.cpu.a, `a parity prefix ${prefix}`);
      assertEq(bCpu.x, a.cpu.x, `x parity prefix ${prefix}`);
      assertEq(bCpu.p, a.cpu.p, `p parity prefix ${prefix}`);
    }
    assertDeep(bCpu.getState(), a.cpu.getState(), `continuation final state prefix ${prefix}`);
    assertDeep(bCpu.getState(), finalState, `matches uninterrupted final state prefix ${prefix}`);
    assertMemEq(b.mem, a.bus.mem, `memory parity prefix ${prefix}`);
    assertMemEq(b.mem, finalMem, `memory matches uninterrupted prefix ${prefix}`);
  }
});

test('setState canonicalizes P flags and validates input', () => {
  const cpu = new CPU6502(new TestBus());
  cpu.setState({ pc: 0x1234, a: 0x11, x: 0x22, y: 0x33, sp: 0x44, p: 0xFF, cycles: 42 });
  assertEq(cpu.pc, 0x1234);
  assertEq(cpu.a, 0x11);
  assertEq(cpu.x, 0x22);
  assertEq(cpu.y, 0x33);
  assertEq(cpu.sp, 0x44);
  assertEq(cpu.cycles, 42);
  assertEq(cpu.p, 0xEF, 'B cleared, U forced set');

  let threw = false;
  try {
    cpu.setState(null);
  } catch {
    threw = true;
  }
  assertTrue(threw, 'setState(null) throws TypeError');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log('');
if (failures.length) {
  console.log('Failures:');
  for (const f of failures) {
    console.log(`  - ${f.name}`);
    console.log(`    ${f.err && f.err.stack ? f.err.stack.split('\n').join('\n    ') : f.err}`);
  }
}
console.log(`${passed} checks passed, ${failed} failed`);
if (failed > 0) process.exit(1);
