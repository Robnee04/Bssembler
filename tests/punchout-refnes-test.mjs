#!/usr/bin/env node
// Reference NES integrated system + controller + capture tests.
//
// Standalone ESM test (Node built-ins only):
//   node tests/punchout-refnes-test.mjs
//
// Covers synthetic 6502/PPU/MMC2 programs for bus mirroring, controller serial
// protocol, OAM DMA (RAM/PRG source + stall timing), NMI edges, frame capture
// PNG/hash determinism, JSON save/load continuation, APU trace events, and a
// real Punch-Out!! Rev 1 boot smoke test with provisional captures.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  NES,
  NESSystem,
  BUTTON_BITS,
  BUTTON_ORDER,
  BUTTON_MASKS,
  buttonsToMask,
  maskToButtons,
  countNonBlankPixels,
} from '../tools/punchout/refnes/nes.mjs';
import { FRAME_DOTS } from '../tools/punchout/refnes/ppu2c02.mjs';
import { NES_PALETTE_RGB } from '../tools/punchout/palette.mjs';
import { parsePng, decodePngRgba } from '../tools/punchout/png.mjs';
import { loadRom } from '../tools/punchout/rom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REF_DIR = path.join(ROOT, 'punchout-assets', 'reference');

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

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// Tiny 6502 assembler for synthetic test programs
// ---------------------------------------------------------------------------

const IMPLIED = {
  rts: 0x60, rti: 0x40, nop: 0xea, sei: 0x78, cli: 0x58, txs: 0x9a,
  tsx: 0xba, inx: 0xe8, iny: 0xc8, dex: 0xca, dey: 0x88, pha: 0x48,
  pla: 0x68, php: 0x08, plp: 0x28, clc: 0x18, sec: 0x38, cld: 0xd8,
  sed: 0xf8, tax: 0xaa, txa: 0x8a, tay: 0xa8, tya: 0x98, asl: 0x0a,
  lsr: 0x4a, rol: 0x2a, ror: 0x6a,
};
const IMMEDIATE = {
  lda: 0xa9, ldx: 0xa2, ldy: 0xa0, and: 0x29, ora: 0x09, eor: 0x49,
  adc: 0x69, sbc: 0xe9, cmp: 0xc9, cpx: 0xe0, cpy: 0xc0,
};
const ABSOLUTE = {
  lda: 0xad, ldx: 0xae, ldy: 0xac, sta: 0x8d, stx: 0x8e, sty: 0x8c,
  inc: 0xee, dec: 0xce, bit: 0x2c, jmp: 0x4c, jsr: 0x20, cmp: 0xcd,
  cpx: 0xec, cpy: 0xcc, and: 0x2d, ora: 0x0d, eor: 0x4d, adc: 0x6d,
  sbc: 0xed,
};
const ABS_X = {
  lda: 0xbd, sta: 0x9d, ldy: 0xbc, inc: 0xfe, dec: 0xde,
};
const ABS_Y = {
  lda: 0xb9, sta: 0x99, ldx: 0xbe, inc: 0xfe, dec: 0xde,
};
const BRANCHES = {
  bne: 0xd0, beq: 0xf0, bpl: 0x10, bmi: 0x30, bcc: 0x90, bcs: 0xb0,
  bvc: 0x50, bvs: 0x70,
};

function evalExpr(expr, labels) {
  const s = expr.trim().replace(/\s+/g, '');
  if (!s) throw new Error('empty operand expression');
  let total = 0;
  let sign = 1;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '+') { sign = 1; i++; continue; }
    if (c === '-') { sign = -1; i++; continue; }
    const m = /^(\$[0-9a-fA-F]+|\d+|[A-Za-z_][A-Za-z0-9_]*)/.exec(s.slice(i));
    if (!m) throw new Error(`bad operand expression "${expr}" at "${s.slice(i)}"`);
    const tok = m[1];
    let value;
    if (tok[0] === '$') value = parseInt(tok.slice(1), 16);
    else if (/^\d/.test(tok)) value = parseInt(tok, 10);
    else {
      const key = tok.toLowerCase();
      if (!labels.has(key)) throw new Error(`undefined label "${tok}"`);
      value = labels.get(key);
    }
    total += sign * value;
    sign = 1;
    i += tok.length;
  }
  return total;
}

function parseInstructionLine(line) {
  let text = line;
  const semi = text.indexOf(';');
  if (semi >= 0) text = text.slice(0, semi);
  text = text.trim();
  if (!text) return null;
  const labels = [];
  let m;
  while ((m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(text))) {
    labels.push(m[1].toLowerCase());
    text = m[2].trim();
  }
  if (!text) return { labels, mnemonic: null, rest: '' };
  const im = /^([A-Za-z]+)\s*(.*)$/.exec(text);
  if (!im) throw new Error(`cannot parse assembly line: "${line}"`);
  return { labels, mnemonic: im[1].toLowerCase(), rest: im[2].trim() };
}

function instructionSize(mnemonic, rest) {
  if (Object.prototype.hasOwnProperty.call(IMPLIED, mnemonic) && !rest) return 1;
  if (rest.startsWith('#')) return 2;
  if (Object.prototype.hasOwnProperty.call(BRANCHES, mnemonic)) return 2;
  if (/,\s*[xX]$/.test(rest) || /,\s*[yY]$/.test(rest)) return 3;
  return 3;
}

function assemble(source, org) {
  const labels = new Map();
  const items = [];
  let address = org;
  for (const rawLine of source.split(/\r?\n/)) {
    const parsed = parseInstructionLine(rawLine);
    if (!parsed) continue;
    for (const label of parsed.labels) {
      if (labels.has(label)) throw new Error(`duplicate label "${label}"`);
      labels.set(label, address);
    }
    if (!parsed.mnemonic) continue;
    const { mnemonic, rest } = parsed;
    const size = instructionSize(mnemonic, rest);
    items.push({ address, mnemonic, rest, size });
    address += size;
  }

  const bytes = [];
  for (const item of items) {
    const { address: pc, mnemonic, rest, size } = item;
    if (size === 1) {
      if (!Object.prototype.hasOwnProperty.call(IMPLIED, mnemonic)) {
        throw new Error(`unsupported implied mnemonic "${mnemonic}"`);
      }
      bytes.push(IMPLIED[mnemonic]);
    } else if (rest.startsWith('#')) {
      if (!Object.prototype.hasOwnProperty.call(IMMEDIATE, mnemonic)) {
        throw new Error(`unsupported immediate mnemonic "${mnemonic}"`);
      }
      const value = evalExpr(rest.slice(1), labels) & 0xff;
      bytes.push(IMMEDIATE[mnemonic], value);
    } else if (Object.prototype.hasOwnProperty.call(BRANCHES, mnemonic)) {
      const target = evalExpr(rest, labels);
      const offset = target - (pc + 2);
      if (offset < -128 || offset > 127) {
        throw new Error(`branch out of range at $${pc.toString(16)}: ${offset}`);
      }
      bytes.push(BRANCHES[mnemonic], offset & 0xff);
    } else {
      let modeTable = ABSOLUTE;
      let operandText = rest;
      const xm = /^(.*),\s*[xX]$/.exec(rest);
      const ym = /^(.*),\s*[yY]$/.exec(rest);
      if (xm) {
        modeTable = ABS_X;
        operandText = xm[1];
      } else if (ym) {
        modeTable = ABS_Y;
        operandText = ym[1];
      }
      if (!Object.prototype.hasOwnProperty.call(modeTable, mnemonic)) {
        throw new Error(`unsupported mnemonic/mode "${mnemonic} ${rest}"`);
      }
      const value = evalExpr(operandText, labels) & 0xffff;
      bytes.push(modeTable[mnemonic], value & 0xff, (value >> 8) & 0xff);
    }
  }
  return { bytes: Uint8Array.from(bytes), labels: Object.fromEntries(labels) };
}

// ---------------------------------------------------------------------------
// Synthetic 128 KiB PRG / 128 KiB CHR MMC2 ROM helpers
// ---------------------------------------------------------------------------

const PRG_SIZE = 128 * 1024;
const CHR_SIZE = 128 * 1024;

function makeSyntheticRom({ mirroring = 'horizontal', chrFill = 0 } = {}) {
  return {
    prg: Buffer.alloc(PRG_SIZE, 0),
    chr: Buffer.alloc(CHR_SIZE, chrFill),
    header: { mapper: 9, mirroring, prgSize: PRG_SIZE, chrSize: CHR_SIZE },
  };
}

function prgOffsetForCpuAddr(addr, bank = 0) {
  addr &= 0xffff;
  if (addr >= 0xa000) {
    const slot = (addr - 0xa000) >> 13;
    const within = addr & 0x1fff;
    return (13 + slot) * 8192 + within;
  }
  if (addr >= 0x8000) {
    return (bank & 0x0f) * 8192 + (addr - 0x8000);
  }
  throw new RangeError(`CPU address $${addr.toString(16)} is not PRG ROM space`);
}

function writePrgBytes(rom, cpuAddr, bytes, bank = 0) {
  const base = prgOffsetForCpuAddr(cpuAddr, bank);
  Buffer.from(bytes).copy(rom.prg, base);
}

function writeLe16(buffer, offset, value) {
  buffer[offset] = value & 0xff;
  buffer[offset + 1] = (value >> 8) & 0xff;
}

function installProgram(rom, source, { org = 0xc000, vectors = {} } = {}) {
  const { bytes, labels } = assemble(source, org);
  writePrgBytes(rom, org, bytes);
  const resolveVector = (key, fallback) => {
    const spec = vectors[key];
    if (typeof spec === 'string') {
      if (!Object.prototype.hasOwnProperty.call(labels, spec.toLowerCase())) {
        throw new Error(`vector label "${spec}" not found`);
      }
      return labels[spec.toLowerCase()];
    }
    if (typeof spec === 'number') return spec;
    if (Object.prototype.hasOwnProperty.call(labels, key)) return labels[key];
    return fallback;
  };
  const reset = resolveVector('reset', org);
  const nmi = resolveVector('nmi', org);
  const irq = resolveVector('irq', reset);
  writeLe16(rom.prg, rom.prg.length - 6, nmi);
  writeLe16(rom.prg, rom.prg.length - 4, reset);
  writeLe16(rom.prg, rom.prg.length - 2, irq);
  return { bytes, labels };
}

// ---------------------------------------------------------------------------
// Test sections
// ---------------------------------------------------------------------------

function testExportsAndButtons() {
  section('exports and button mapping');
  ok(NESSystem === NES, 'NESSystem is exported as an alias of NES');
  eq(BUTTON_ORDER.join(','), 'a,b,select,start,up,down,left,right', 'BUTTON_ORDER');
  const expectedBits = { a: 0, b: 1, select: 2, start: 3, up: 4, down: 5, left: 6, right: 7 };
  eqJson({ ...BUTTON_BITS }, expectedBits, 'BUTTON_BITS bit indices');
  eq(BUTTON_MASKS.right, 0x80, 'BUTTON_MASKS.right');
  eq(buttonsToMask({ a: true, start: true, right: true }), 0x89, 'buttonsToMask object');
  eq(buttonsToMask(['down', 'left']), (1 << 5) | (1 << 6), 'buttonsToMask array');
  eq(buttonsToMask('a+start,right'), 0x89, 'buttonsToMask string');
  eqJson(maskToButtons(0x89), {
    a: true, b: false, select: false, start: true,
    up: false, down: false, left: false, right: true,
  }, 'maskToButtons object');
}

function testBusAndMirroring() {
  section('CPU bus RAM/PPU mirroring and open bus');
  const rom = makeSyntheticRom();
  installProgram(rom, `
loop:
  JMP loop
`, { org: 0xc000 });
  const nes = new NES(rom);
  eq(nes.cpu.pc, 0xc000, 'reset vector -> PC');
  eq(nes.cpu.cycles, 7, 'reset cycles = 7');
  eq(nes.ppu.scanline, 261, 'PPU reset pre-render scanline');
  eq(nes.ppu.dot, 21, 'PPU advanced by 7 CPU reset cycles (21 dots)');
  eq(nes.ppu.frame, 0, 'PPU reset frame 0');

  nes.write(0x0005, 0xaa);
  eq(nes.read(0x0005), 0xaa, 'RAM write/read');
  eq(nes.read(0x0805), 0xaa, 'RAM mirror $0805');
  eq(nes.read(0x1005), 0xaa, 'RAM mirror $1005');
  eq(nes.read(0x1805), 0xaa, 'RAM mirror $1805');
  nes.write(0x1805, 0x55);
  eq(nes.read(0x0005), 0x55, 'RAM mirror write-back');
  eq(nes.ram[5], 0x55, 'RAM backing byte');
  nes.write(0x1fff, 0x77);
  eq(nes.read(0x07ff), 0x77, 'RAM top mirror $1FFF -> $07FF');

  nes.write(0x3ff8, 0x14); // $2000 mirror
  eq(nes.ppu.ctrl, 0x14, 'PPUCTRL mirrored at $3FF8');
  nes.write(0x2003, 0x40);
  eq(nes.ppu.oamAddr, 0x40, 'OAMADDR write $2003');
  nes.write(0x3ffb, 0x77); // $2003 mirror
  eq(nes.ppu.oamAddr, 0x77, 'OAMADDR mirrored at $3FFB');
  nes.write(0x2006, 0x20);
  nes.write(0x2006, 0x00);
  nes.write(0x3fff, 0x5a); // $2007 mirror -> nametable $2000
  eq(nes.ppu.ppuBusRead(0x2000), 0x5a, 'PPUDATA mirrored at $3FFF writes $2000');

  // Open bus for unmapped reads: last byte on the CPU bus.
  nes.write(0x5000, 0x9c);
  eq(nes.read(0x5000), 0x9c, 'unmapped read returns written open-bus byte');
  eq(nes.openBus, 0x9c, 'openBus latches returned byte');
  nes.write(0x0010, 0x33);
  eq(nes.read(0x0010), 0x33, 'RAM byte read updates bus');
  eq(nes.read(0x5001), 0x33, 'unmapped read returns last RAM read byte');
  // Write-only PPU register read returns 0 and latches 0 into openBus.
  eq(nes.read(0x2000), 0, 'write-only PPU register reads 0');
  eq(nes.read(0x5002), 0, 'openBus now 0 after PPU return');
}

function testControllers() {
  section('controllers: serial order, strobe, ports, CPU reads, state');
  const rom = makeSyntheticRom();
  installProgram(rom, `
loop:
  JMP loop
`, { org: 0xc000 });

  const nes = new NES(rom);
  eq(nes.getButtonMask(0), 0, 'controllers default released');
  nes.setButtons({ a: true, select: true, down: true, right: true });
  eq(nes.getButtonMask(0), 0xa5, 'setButtons mask 0xA5');
  nes.write(0x4016, 1);
  eq(nes.read(0x4016), 0x41, 'strobe high reads live A repeatedly');
  eq(nes.read(0x4016), 0x41, 'strobe high does not advance');
  nes.write(0x4016, 0);
  const expectedBits = [1, 0, 1, 0, 0, 1, 0, 1]; // A, B, Select, Start, Up, Down, Left, Right
  for (let i = 0; i < 8; i++) {
    eq(nes.read(0x4016), 0x40 | expectedBits[i], `serial bit ${i} with 0x40 open-bus bit`);
  }
  eq(nes.read(0x4016), 0x41, 'after 8 serial bits, reads 1 (0x41)');

  // Strobe sequence reloads and releases read 0.
  nes.setButtonMask(0);
  nes.write(0x4016, 1);
  nes.write(0x4016, 0);
  for (let i = 0; i < 8; i++) eq(nes.read(0x4016), 0x40, `released bit ${i}`);
  eq(nes.read(0x4016), 0x41, 'released past end reads 0x41');

  // Strobe on $4016 also latches controller port 2 ($4017).
  nes.setButtons({ start: true }, 1);
  nes.write(0x4016, 1);
  nes.write(0x4016, 0);
  for (let i = 0; i < 8; i++) {
    eq(nes.read(0x4017), 0x40 | (i === 3 ? 1 : 0), `port2 serial bit ${i} (Start at bit 3)`);
  }
  eq(nes.read(0x4017), 0x41, 'port2 past end reads 0x41');

  // Mid-stream state save/restore.
  nes.setButtons({ a: true, down: true });
  nes.write(0x4016, 1);
  nes.write(0x4016, 0);
  for (let i = 0; i < 3; i++) nes.read(0x4016);
  const stateJson = JSON.stringify(nes.getState());
  const restored = new NES(rom);
  restored.setState(JSON.parse(stateJson));
  for (let i = 3; i < 8; i++) {
    eq(restored.read(0x4016), 0x40 | ((0x21 >> i) & 1), `restored serial bit ${i}`);
  }
  eq(restored.read(0x4016), 0x41, 'restored past end');

  // CPU program strobe/read sequence stores serial bits in RAM.
  const romCpu = makeSyntheticRom();
  const { labels } = installProgram(romCpu, `
start:
  LDA #$01
  STA $4016
  LDA #$00
  STA $4016
  LDX #$00
loop:
  LDA $4016
  AND #$01
  STA $0300,X
  INX
  CPX #$08
  BNE loop
done:
  JMP done
`, { org: 0xc000 });
  const nesCpu = new NES(romCpu);
  nesCpu.setButtons({ a: true, start: true, right: true });
  let guard = 0;
  while (nesCpu.cpu.pc !== labels.done && guard++ < 500) nesCpu.stepInstruction();
  eq(nesCpu.cpu.pc, labels.done, 'CPU controller program reached done label');
  const bits = [];
  for (let i = 0; i < 8; i++) bits.push(nesCpu.ram[0x300 + i]);
  eqJson(bits, [1, 0, 0, 1, 0, 0, 0, 1], 'CPU reads A,Start,Right serial bits');
}

function testOamDma() {
  section('OAM DMA from RAM and PRG, stall cycles, PPU timing');
  const rom = makeSyntheticRom();
  installProgram(rom, `
start:
  LDA #$02
  STA $4014
loop:
  JMP loop
`, { org: 0xc000 });
  const nes = new NES(rom);
  nes.write(0x2003, 0x10); // non-zero OAMADDR wraps
  const page = [];
  for (let i = 0; i < 256; i++) {
    const v = (i * 7 + 3) & 0xff;
    page.push(v);
    nes.write(0x0200 + i, v);
  }
  const d0 = nes.stepInstruction(); // LDA #$02
  eq(nes.cpu.a, 0x02, 'LDA #$02 loaded');
  eq(d0, 2, 'LDA cycles');
  eq(nes.cpu.cycles, 9, 'cpu.cycles after LDA');
  const beforeCycles = nes.cpu.cycles;
  const beforeDots = nes.ppu.frame * FRAME_DOTS + nes.ppu.scanline * 341 + nes.ppu.dot;
  const delta = nes.stepInstruction(); // STA $4014 + DMA stall
  const stall = delta - 4;
  ok(stall === 513 || stall === 514, `DMA stall is 513 or 514 cycles (got ${stall})`);
  eq(stall, 513 + (beforeCycles & 1), 'DMA stall adds 1 on odd CPU cycle');
  eq(nes.cpu.cycles, beforeCycles + delta, 'cpu.cycles includes instruction + DMA stall');
  const afterDots = nes.ppu.frame * FRAME_DOTS + nes.ppu.scanline * 341 + nes.ppu.dot;
  eq(afterDots - beforeDots, 3 * delta, 'PPU advances 3 dots per CPU cycle including stall');
  for (let i = 0; i < 256; i++) {
    eq(nes.ppu.oam[(0x10 + i) & 0xff], page[i], `DMA OAM byte ${i} (wrap from OAMADDR 0x10)`);
  }
  eq(nes.ppu.oamAddr, 0x10, 'OAMADDR returns to initial value after 256-byte DMA');

  // Direct bus write outside an instruction applies DMA stall immediately.
  const direct = new NES(rom);
  direct.write(0x2003, 0);
  for (let i = 0; i < 256; i++) direct.write(0x0300 + i, (i * 3 + 1) & 0xff);
  const cBefore = direct.cpu.cycles;
  const pBefore = direct.ppu.frame * FRAME_DOTS + direct.ppu.scanline * 341 + direct.ppu.dot;
  direct.write(0x4014, 0x03);
  const directDelta = direct.cpu.cycles - cBefore;
  ok(directDelta === 513 || directDelta === 514, `direct bus DMA adds 513/514 cycles (got ${directDelta})`);
  const pAfter = direct.ppu.frame * FRAME_DOTS + direct.ppu.scanline * 341 + direct.ppu.dot;
  eq(pAfter - pBefore, 3 * directDelta, 'direct DMA advances PPU by 3*stall dots');
  eq(direct.ppu.oam[0], 1, 'direct DMA copied page 3 byte 0');
  eq(direct.ppu.oam[255], (255 * 3 + 1) & 0xff, 'direct DMA copied page 3 byte 255');

  // PRG-ROM source through the mapper switchable window ($8100).
  const romPrg = makeSyntheticRom();
  for (let i = 0; i < 256; i++) romPrg.prg[0x0100 + i] = (i * 5 + 11) & 0xff;
  installProgram(romPrg, `
start:
  LDA #$81
  STA $4014
loop:
  JMP loop
`, { org: 0xc000 });
  const nesPrg = new NES(romPrg);
  nesPrg.stepInstruction(); // LDA
  nesPrg.stepInstruction(); // STA + DMA
  for (let i = 0; i < 256; i++) {
    eq(nesPrg.ppu.oam[i], (i * 5 + 11) & 0xff, `PRG source DMA OAM byte ${i}`);
  }
}

function testNmi() {
  section('PPU NMI edge -> CPU NMI handler');
  const rom = makeSyntheticRom();
  installProgram(rom, `
reset:
  LDA #$80
  STA $2000
loop:
  JMP loop
nmi:
  INC $0010
  RTI
irq:
  RTI
`, { org: 0xc000 });
  const nes = new NES(rom);
  eq(nes.ram[0x10], 0, 'NMI counter initially 0');
  nes.stepFrame();
  eq(nes.ppu.frame, 1, 'stepFrame advanced to frame 1 (pre-render wrap; no visible frame yet)');
  eq(nes.ram[0x10], 0, 'no NMI before first vblank (pre-render residual frame)');
  nes.runFrames(3);
  eq(nes.ppu.frame, 4, 'runFrames(3) -> frame 4');
  eq(nes.ram[0x10], 3, 'one NMI per rendered frame over frames 1->4');

  // NMI disabled: PPUCTRL bit 7 clear -> no NMI.
  const romDisabled = makeSyntheticRom();
  installProgram(romDisabled, `
reset:
  LDA #$00
  STA $2000
loop:
  JMP loop
nmi:
  INC $0010
  RTI
irq:
  RTI
`, { org: 0xc000 });
  const nd = new NES(romDisabled);
  nd.runFrames(3);
  eq(nd.ram[0x10], 0, 'no NMI when PPUCTRL bit 7 clear');

  // Guard against infinite stepFrame loops.
  let threw = false;
  try {
    const tiny = new NES(rom);
    tiny.stepFrame({ maxInstructions: 1 });
  } catch (error) {
    threw = /maxInstructions/.test(String(error.message));
  }
  ok(threw, 'stepFrame maxInstructions guard throws descriptive error');

  // IRQ pending via raiseIrq (I flag set after reset, then CLI allows service).
  const romIrq = makeSyntheticRom();
  installProgram(romIrq, `
reset:
  CLI
loop:
  JMP loop
irq:
  INC $0011
  RTI
`, { org: 0xc000 });
  const ni = new NES(romIrq);
  ni.stepInstruction(); // CLI
  ni.raiseIrq();
  ni.stepInstruction(); // JMP + IRQ entry (pushes PC, vectors to handler)
  eq(ni.irqPending, false, 'IRQ pending cleared on handler entry');
  ni.stepInstruction(); // handler INC $0011
  eq(ni.ram[0x11], 1, 'raiseIrq enters IRQ handler when I clear');
  ni.stepInstruction(); // handler RTI
  eq(ni.cpu.pc, 0xc001, 'IRQ RTI returns to interrupted loop address');
}

function testCaptureAndDeterminism() {
  section('frame capture PNG/hash determinism');
  const source = `
reset:
  LDA #$3F
  STA $2006
  LDA #$00
  STA $2006
  LDA #$2A
  STA $2007
loop:
  JMP loop
`;
  const build = () => {
    const rom = makeSyntheticRom();
    installProgram(rom, source, { org: 0xc000 });
    return new NES(rom);
  };
  const nes = build();
  nes.runFrames(2);
  const cap = nes.captureFrame();
  eq(cap.frame, 2, 'capture frame number');
  eq(cap.width, 256, 'capture width');
  eq(cap.height, 240, 'capture height');
  ok(Buffer.isBuffer(cap.rgb), 'capture rgb is Buffer');
  eq(cap.rgb.length, 256 * 240 * 3, 'capture rgb length');
  ok(cap.indexed instanceof Uint8Array, 'capture indexed is Uint8Array');
  eq(cap.indexed.length, 256 * 240, 'capture indexed length');
  eq(cap.sha256, nes.frameHash(), 'capture hash matches frameHash');
  eq(cap.sha256, sha256(cap.rgb), 'capture hash = sha256(rgb)');
  eq(countNonBlankPixels(cap.rgb), 256 * 240, 'all pixels nonblank (palette 0x2A backdrop)');
  eq(cap.indexed[0], 0x2a, 'indexed first pixel = 0x2A');
  eq(cap.indexed[cap.indexed.length - 1], 0x2a, 'indexed last pixel = 0x2A');
  eqJson([cap.rgb[0], cap.rgb[1], cap.rgb[2]], NES_PALETTE_RGB[0x2a], 'RGB matches frozen palette');

  const parsed = parsePng(cap.png);
  eq(parsed.width, 256, 'PNG width');
  eq(parsed.height, 240, 'PNG height');
  eq(parsed.bitDepth, 8, 'PNG bit depth');
  eq(parsed.colorType, 6, 'PNG color type RGBA');
  const decoded = decodePngRgba(cap.png);
  eq(decoded.width, 256, 'decoded PNG width');
  eq(decoded.height, 240, 'decoded PNG height');
  let rgbaMismatch = 0;
  for (let p = 0, s = 0, d = 0; p < 256 * 240; p++, s += 3, d += 4) {
    if (decoded.rgba[d] !== cap.rgb[s] ||
        decoded.rgba[d + 1] !== cap.rgb[s + 1] ||
        decoded.rgba[d + 2] !== cap.rgb[s + 2] ||
        decoded.rgba[d + 3] !== 255) {
      rgbaMismatch++;
    }
  }
  eq(rgbaMismatch, 0, 'decoded PNG RGBA matches capture RGB with alpha 255');

  const nes2 = build();
  nes2.runFrames(2);
  const cap2 = nes2.captureFrame();
  eq(cap2.sha256, cap.sha256, 'fresh-run frame hash deterministic');
  ok(cap2.png.equals(cap.png), 'fresh-run PNG bytes identical');
  ok(cap2.rgb.equals(cap.rgb), 'fresh-run RGB identical');
  const capAgain = nes.captureFrame();
  eq(capAgain.frame, 2, 'second capture preserves frame counter');
  ok(capAgain.png.equals(cap.png), 'repeat capture PNG deterministic');
  eq(capAgain.sha256, cap.sha256, 'repeat capture hash deterministic');
}

function testStateContinuation() {
  section('save/load state continuation and reset determinism');
  const source = `
reset:
loop:
  INC $0020
  LDA $0020
  AND #$3F
  STA $4000
  LDA #$3F
  STA $2006
  LDA #$00
  STA $2006
  LDA $0020
  AND #$3F
  STA $2007
  JMP loop
`;
  const build = () => {
    const rom = makeSyntheticRom();
    installProgram(rom, source, { org: 0xc000 });
    return new NES(rom);
  };

  const a = build();
  a.runFrames(2);
  const stateObj = a.getState();
  ok(stateObj && stateObj.format === 'punchout-refnes-state' && stateObj.version === 1, 'state format/version');
  ok(stateObj.cpu && typeof stateObj.ram === 'string' && stateObj.ppu && stateObj.mapper &&
     stateObj.apuTrace && Array.isArray(stateObj.controllers), 'state has all subsystems');
  let stateJson;
  try {
    stateJson = JSON.stringify(stateObj);
  } catch (error) {
    stateJson = null;
  }
  ok(typeof stateJson === 'string' && stateJson.length > 0, 'state is JSON serializable without cycles');
  const parsedState = JSON.parse(stateJson);

  a.runFrames(3);
  const hashA = a.frameHash();
  const rgbA = Buffer.from(a.ppu.getFrameRgb());
  const finalStateJsonA = JSON.stringify(a.getState());
  const eventsA = a.snapshotApuEvents();

  const b = build();
  b.setState(parsedState);
  eq(b.ppu.frame, 2, 'restored ppu frame');
  eqJson(b.cpu.getState(), parsedState.cpu, 'restored CPU state equals saved CPU state');
  b.runFrames(3);
  eq(b.ppu.frame, 5, 'restored run reaches frame 5');
  eq(b.frameHash(), hashA, 'restored continuation frame hash identical');
  ok(Buffer.from(b.ppu.getFrameRgb()).equals(rgbA), 'restored continuation RGB identical');
  eq(JSON.stringify(b.getState()), finalStateJsonA, 'restored continuation full state identical');
  eqJson(b.snapshotApuEvents(), eventsA, 'restored continuation APU trace identical');
  ok(a.getApuEvents().length > 0, 'state test generated APU events');

  // Reset determinism: cold reset returns to a deterministic boot state.
  const hashBeforeReset = a.frameHash();
  eq(hashBeforeReset, hashA, 'hash sanity before reset');
  a.reset();
  eq(a.ppu.frame, 0, 'cold reset frame 0');
  eq(a.ppu.scanline, 261, 'cold reset scanline 261');
  eq(a.ppu.dot, 21, 'cold reset dot 21 after 7 reset cycles');
  eq(a.cpu.pc, 0xc000, 'cold reset PC reset vector');
  eq(a.cpu.cycles, 7, 'cold reset cycles 7');
  eq(a.getApuEvents().length, 0, 'cold reset clears APU trace');
  eq(a.getButtonMask(0), 0, 'cold reset releases buttons');
  eq(a.ram[0x20], 0, 'cold reset clears CPU RAM');
  a.runFrames(5);
  eq(a.frameHash(), hashA, 'cold reset replay reaches identical frame 5 hash');
  eq(JSON.stringify(a.getState()), finalStateJsonA, 'cold reset replay state identical');

  // Warm reset keeps RAM / mapper / APU trace, resets CPU+PPU.
  const warm = build();
  warm.setButtons({ start: true });
  warm.runFrames(2);
  const ramByte = warm.ram[0x20];
  const eventCount = warm.getApuEvents().length;
  const mapperBank = warm.mapper.prgBank;
  warm.reset({ warm: true });
  eq(warm.ppu.frame, 0, 'warm reset resets PPU frame');
  eq(warm.cpu.cycles, 7, 'warm reset resets CPU cycles');
  eq(warm.ram[0x20], ramByte, 'warm reset preserves CPU RAM');
  ok(warm.ram[0x20] !== 0, 'warm reset test had non-zero counter');
  eq(warm.getApuEvents().length, eventCount, 'warm reset preserves APU trace');
  eq(warm.mapper.prgBank, mapperBank, 'warm reset preserves mapper state');
  eq(warm.getButtonMask(0), 0x08, 'warm reset preserves controller state');
}

function testApuTrace() {
  section('APU trace events with cycles/frames and caps');
  const rom = makeSyntheticRom();
  const { labels } = installProgram(rom, `
reset:
  LDA #$C3
  STA $4000
  LDA #$00
  STA $4015
  LDA #$08
  STA $4017
  LDA $4015
  LDA #$00
  STA $4000
loop:
  JMP loop
`, { org: 0xc000 });
  const nes = new NES(rom);
  let guard = 0;
  while (nes.cpu.pc !== labels.loop && guard++ < 100) nes.stepInstruction();
  const events = nes.getApuEvents();
  eq(events.length, 5, 'APU trace records 5 events');
  eqJson(events.map((e) => e.kind), ['write', 'write', 'write', 'read', 'write'], 'event kinds');
  eqJson(events.map((e) => e.address), [0x4000, 0x4015, 0x4017, 0x4015, 0x4000], 'event addresses');
  eqJson(events.map((e) => e.value), [0xc3, 0x00, 0x08, 0x00, 0x00], 'event values');
  eqJson(events.map((e) => e.register), [
    'PULSE1_CTRL', 'STATUS', 'FRAME_COUNTER', 'STATUS', 'PULSE1_CTRL',
  ], 'decoded register names');
  eq(events[0].channel, 'pulse1', 'pulse1 channel');
  eq(events[0].decoded.duty, 3, 'PULSE1_CTRL duty decode');
  eq(events[0].decoded.volume, 3, 'PULSE1_CTRL volume decode');
  eq(events[2].decoded.modeName, '4-step', 'FRAME_COUNTER decode');
  eq(events[3].kind, 'read', '4015 status read event kind');
  eq(events[3].decoded.read, true, '4015 status read decoded flag');
  for (let i = 0; i < events.length; i++) {
    eq(events[i].sequence, i, `event sequence ${i}`);
    eq(events[i].frame, 0, `event frame ${i} = 0`);
    ok(Number.isInteger(events[i].cpuCycle) && events[i].cpuCycle >= 7, `event cpuCycle ${i} integer`);
  }
  ok(events[4].cpuCycle > events[0].cpuCycle, 'cpuCycle advances across events');
  const snap = nes.snapshotApuEvents();
  eq(snap.eventCount, 5, 'snapshotApuEvents eventCount');
  eqJson(snap.events, events, 'snapshotApuEvents events deep copy');
  eq(snap.maxEvents, 0, 'default maxApuEvents unbounded');

  // NMI-driven APU writes get increasing frame numbers and ~one frame spacing.
  const romNmi = makeSyntheticRom();
  installProgram(romNmi, `
reset:
  LDA #$80
  STA $2000
loop:
  JMP loop
nmi:
  INC $0010
  LDA $0010
  STA $4000
  RTI
irq:
  RTI
`, { org: 0xc000 });
  const nn = new NES(romNmi);
  nn.runFrames(4);
  const ev = nn.getApuEvents();
  eq(ev.length, 3, 'one APU event per rendered NMI over frames 1..4');
  eqJson(ev.map((e) => e.value), [1, 2, 3], 'NMI APU event values');
  eqJson(ev.map((e) => e.frame), [1, 2, 3], 'NMI APU event frame numbers');
  for (let i = 1; i < ev.length; i++) {
    const diff = ev[i].cpuCycle - ev[i - 1].cpuCycle;
    ok(diff > 25000 && diff < 35000, `NMI APU event spacing ~1 frame (got ${diff})`);
  }

  // maxApuEvents cap drops tail events but keeps sequence/count metadata.
  const romMany = makeSyntheticRom();
  const many = installProgram(romMany, `
reset:
  LDA #$01
  STA $4000
  LDA #$02
  STA $4000
  LDA #$03
  STA $4000
  LDA #$04
  STA $4000
  LDA #$05
  STA $4000
done:
  JMP done
`, { org: 0xc000 });
  const capped = new NES(romMany, { maxApuEvents: 2 });
  guard = 0;
  while (capped.cpu.pc !== many.labels.done && guard++ < 100) capped.stepInstruction();
  const cappedEvents = capped.getApuEvents();
  eq(cappedEvents.length, 2, 'maxApuEvents keeps earliest 2 events');
  eqJson(cappedEvents.map((e) => e.value), [1, 2], 'kept earliest event values');
  eq(capped.snapshotApuEvents().dropped, 3, 'dropped event count 3');
  eq(capped.snapshotApuEvents().nextSequence, 5, 'nextSequence advances for dropped events');

  const noTrace = new NES(romMany, { traceApu: false });
  guard = 0;
  while (noTrace.cpu.pc !== many.labels.done && guard++ < 100) noTrace.stepInstruction();
  eq(noTrace.getApuEvents().length, 0, 'traceApu:false records no events');
}

function testRealRomSmoke() {
  section('real ROM smoke: boot, determinism, save/load, provisional captures');
  let rom;
  try {
    rom = loadRom();
  } catch (error) {
    ok(false, `loadRom failed: ${error.message}`);
    return;
  }
  ok(rom.prg.length === 128 * 1024 && rom.chr.length === 128 * 1024, 'real ROM 128 KiB PRG/CHR');
  eq(rom.header.mirroring, 'horizontal', 'real ROM header mirroring horizontal');
  eq(rom.header.mapper, 9, 'real ROM mapper 9');

  fs.mkdirSync(REF_DIR, { recursive: true });
  const SMOKE_FRAMES = 240;
  const checkpoints = new Set([60, 120, 180, 210, 240]);
  const capturePoints = new Set([180, 240]);

  const runFresh = () => {
    const nes = new NES(rom);
    const perFrame = [];
    const saved = {};
    for (let frame = 1; frame <= SMOKE_FRAMES; frame++) {
      nes.stepFrame();
      const rgb = nes.ppu.getFrameRgb();
      const hash = sha256(rgb);
      const nonBlank = countNonBlankPixels(rgb);
      perFrame.push({ frame, sha256: hash, nonBlankPixels: nonBlank });
      if (checkpoints.has(frame)) {
        saved[frame] = { sha256: hash, nonBlankPixels: nonBlank };
      }
      if (capturePoints.has(frame)) {
        const cap = nes.captureFrame();
        saved[`png${frame}`] = cap;
      }
    }
    return { nes, perFrame, saved };
  };

  let runA;
  let runB;
  try {
    runA = runFresh();
    runB = runFresh();
  } catch (error) {
    ok(false, `real ROM boot threw: ${error.stack || error.message}`);
    return;
  }
  ok(true, 'real ROM booted from reset for 240 frames without throwing');
  // Frames 1-4 briefly show the power-on palette (index 0 gray) before the
  // game clears the palette; report the first genuinely drawn frame after that.
  const firstNonBlank = runA.perFrame.find((f) => f.frame > 5 && f.nonBlankPixels > 0) || null;
  const lastA = runA.perFrame[runA.perFrame.length - 1];
  const at180 = runA.perFrame[179];
  ok(lastA.nonBlankPixels > 0, `real ROM produces nonblank pixels by frame ${SMOKE_FRAMES}`);
  ok(!!firstNonBlank, 'first genuinely nonblank frame found within smoke window');
  ok(at180.frame === 180, 'smoke has frame 180 data');

  for (const frame of Array.from(checkpoints).sort((x, y) => x - y)) {
    eq(runA.saved[frame].sha256, runB.saved[frame].sha256, `fresh-run frame ${frame} hash deterministic`);
    eq(runA.saved[frame].nonBlankPixels, runB.saved[frame].nonBlankPixels, `fresh-run frame ${frame} nonblank deterministic`);
  }
  for (const frame of [180, 240]) {
    ok(runA.saved[`png${frame}`].png.equals(runB.saved[`png${frame}`].png),
      `fresh-run PNG frame ${frame} byte-identical`);
  }
  // Validate captured PNG parses and has expected dimensions.
  const parsed230 = parsePng(runA.saved.png240.png);
  eq(parsed230.width, 256, 'real PNG 240 width');
  eq(parsed230.height, 240, 'real PNG 240 height');
  const decoded240 = decodePngRgba(runA.saved.png240.png);
  eq(decoded240.rgba.length, 256 * 240 * 4, 'real PNG 240 decoded RGBA length');
  const decoded180 = decodePngRgba(runA.saved.png180.png);
  ok(decoded180.rgba.length === 256 * 240 * 4, 'real PNG 180 decodes');

  // Write provisional smoke captures/report.
  fs.writeFileSync(path.join(REF_DIR, 'smoke-frame-0180.png'), runA.saved.png180.png);
  fs.writeFileSync(path.join(REF_DIR, 'smoke-frame-0240.png'), runA.saved.png240.png);
  const smokeReport = {
    schema: 'punchout-refnes-smoke/1',
    provisional: true,
    calibration: 'provisional; not visually calibrated against a trusted reference emulator',
    rom: {
      sha1: rom.sha1,
      md5: rom.md5,
      sha256: rom.sha256,
      prgSha256: rom.prgSha256,
      chrSha256: rom.chrSha256,
    },
    framesRun: SMOKE_FRAMES,
    checkpoints: Array.from(checkpoints).sort((x, y) => x - y).map((frame) => ({
      frame,
      sha256: runA.saved[frame].sha256,
      nonBlankPixels: runA.saved[frame].nonBlankPixels,
    })),
    firstNonBlankFrame: firstNonBlank ? firstNonBlank.frame : null,
    firstNonBlankSha256: firstNonBlank ? firstNonBlank.sha256 : null,
    firstNonBlankPixels: firstNonBlank ? firstNonBlank.nonBlankPixels : null,
    capturedFiles: [
      { frame: 180, file: 'smoke-frame-0180.png', sha256: runA.saved.png180.sha256 },
      { frame: 240, file: 'smoke-frame-0240.png', sha256: runA.saved.png240.sha256 },
    ],
  };
  fs.writeFileSync(path.join(REF_DIR, 'smoke-report.json'), JSON.stringify(smokeReport, null, 2) + '\n');

  console.log('real ROM smoke checkpoints (provisional captures):');
  for (const frame of Array.from(checkpoints).sort((x, y) => x - y)) {
    const entry = runA.saved[frame];
    console.log(`  frame ${String(frame).padStart(3)}: sha256=${entry.sha256} nonBlankPixels=${entry.nonBlankPixels}`);
  }
  if (firstNonBlank) {
    console.log(`  first nonblank frame: ${firstNonBlank.frame} sha256=${firstNonBlank.sha256} nonBlankPixels=${firstNonBlank.nonBlankPixels}`);
  }

  // Save/load continuation on the real ROM: frame 60 state -> continue to 120.
  const c = new NES(rom);
  c.runFrames(60);
  const save60Json = JSON.stringify(c.getState());
  c.runFrames(30);
  const c90Hash = c.frameHash();
  c.runFrames(30);
  const c120Hash = c.frameHash();
  const c120Ram = Buffer.from(c.ram);
  const c120Cpu = JSON.stringify(c.cpu.getState());

  const d = new NES(rom);
  d.setState(JSON.parse(save60Json));
  eq(d.ppu.frame, 60, 'real ROM restored frame 60');
  d.runFrames(30);
  eq(d.frameHash(), c90Hash, 'real ROM restored continuation frame 90 hash');
  d.runFrames(30);
  eq(d.frameHash(), c120Hash, 'real ROM restored continuation frame 120 hash');
  ok(Buffer.from(d.ram).equals(c120Ram), 'real ROM restored continuation RAM identical at 120');
  eq(JSON.stringify(d.cpu.getState()), c120Cpu, 'real ROM restored continuation CPU state identical at 120');
  eq(c120Hash, runA.saved[120].sha256, 'real ROM 60->120 continuation matches fresh run frame 120 hash');

  // Cold reset determinism on the real ROM.
  d.reset();
  eq(d.ppu.frame, 0, 'real ROM cold reset frame 0');
  eq(d.cpu.pc, 0xa000, 'real ROM cold reset PC $A000');
  eq(d.ppu.scanline, 261, 'real ROM cold reset scanline 261');
  eq(d.ppu.dot, 21, 'real ROM cold reset dot 21');
  d.runFrames(120);
  eq(d.frameHash(), runA.saved[120].sha256, 'real ROM cold reset replay frame 120 hash matches fresh boot');
}

function main() {
  testExportsAndButtons();
  testBusAndMirroring();
  testControllers();
  testOamDma();
  testNmi();
  testCaptureAndDeterminism();
  testStateContinuation();
  testApuTrace();
  testRealRomSmoke();

  console.log(`punchout-refnes: ${checks - failures.length}/${checks} checks passed`);
  if (failures.length) {
    console.error(`FAILURES (${failures.length}):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
}

main();
