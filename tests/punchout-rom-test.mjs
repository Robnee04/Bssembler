#!/usr/bin/env node
// Standalone deterministic tests for the Punch-Out Stage 1 ROM metadata tool,
// shared ROM loader, and frozen palette module.
//
// Run: node tests/punchout-rom-test.mjs
// Exits 1 on any failure.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_ROM_PATH,
  ROM_IDENTITY,
  parseIesHeader,
  loadRom,
  verifyRomIdentity,
  describeRom,
  readLe16,
  cpuAddressToPrgOffset,
  fileOffsetToCpuAddress,
} from '../tools/punchout/rom.mjs';
import {
  NES_PALETTE_HEX,
  NES_PALETTE_RGB,
  normalizeNesColor,
  nesColor,
  nesColorCss,
  nesColorRgb24,
  describePalette,
  paletteTableHex,
} from '../tools/punchout/palette.mjs';
import {
  INFO_SCHEMA,
  AUDIT_SCHEMA,
  OFFICIAL_6502_OPCODE_VALUES,
  HEURISTIC_LABELS,
  validateRomBuffer,
  validateRomFile,
  classifyPrgBankMetrics,
  analyzePrgBank,
  analyzeChrBank,
  buildBankAudit,
} from '../tools/punchout/rom-info.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI_PATH = path.join(ROOT, 'tools', 'punchout', 'rom-info.mjs');

let passed = 0;
let failed = 0;

function ok(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message}`);
  }
}

function equal(actual, expected, message) {
  const same = actual === expected;
  if (same) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

function deepEqual(actual, expected, message) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (same) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

function throws(fn, pattern, message) {
  try {
    fn();
    failed++;
    console.error(`FAIL: ${message} (did not throw)`);
  } catch (error) {
    const text = error && error.message ? error.message : String(error);
    if (pattern && !pattern.test(text)) {
      failed++;
      console.error(`FAIL: ${message} (unexpected message: ${text})`);
    } else {
      passed++;
    }
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeHeader(flags6 = 0x90, flags7 = 0x08) {
  return Buffer.from([
    0x4e, 0x45, 0x53, 0x1a, // "NES\x1a"
    8, 16, // 8 x 16 KiB PRG = 128 KiB; 16 x 8 KiB CHR = 128 KiB
    flags6, flags7,
    0, 0, 0, 0, 0, 0, 0, 1,
  ]);
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-rom-test-'));

try {
  // -------------------------------------------------------------------------
  // 1. Real ROM: header, identity, hashes, bank counts, vectors
  // -------------------------------------------------------------------------
  const rom = loadRom(DEFAULT_ROM_PATH, { verify: true });
  const h = rom.header;

  equal(rom.bytes.length, 262160, 'real ROM file size is 262160');
  equal(rom.bytes.subarray(0, 16).toString('hex'), '4e45531a081090080000000000000001', 'real header bytes match baseline');
  equal(h.format, 'NES 2.0', 'format is NES 2.0');
  equal(h.nes2, true, 'nes2 flag true');
  equal(h.mapper, 9, 'mapper is 9 (MMC2)');
  equal(h.submapper, 0, 'submapper is 0');
  equal(h.mirroringBit, 0, 'mirroring bit is 0');
  equal(h.mirroring, 'horizontal', 'mirroring is horizontal');
  equal(h.battery, false, 'no battery');
  equal(h.trainer, false, 'no trainer');
  equal(h.fourScreen, false, 'not four-screen');
  equal(h.consoleType, 'NES/Famicom', 'console type is NES/Famicom');
  equal(h.prgUnits, 8, 'PRG units = 8 x 16 KiB');
  equal(h.chrUnits, 16, 'CHR units = 16 x 8 KiB');
  equal(h.prgRamSize, 0, 'PRG RAM size 0 for this header');
  equal(h.prgOffset, 16, 'PRG offset 16');
  equal(h.prgRomSize, 131072, 'declared PRG size 131072');
  equal(h.chrRomSize, 131072, 'declared CHR size 131072');
  equal(h.chrOffset, 16 + 131072, 'CHR offset after header + PRG');
  equal(h.fileSizeFromHeader, 262160, 'declared total file size 262160');
  equal(parseIesHeader(rom.bytes).mapper, 9, 'parseIesHeader on real bytes matches loadRom header');

  equal(rom.prg.length, 131072, 'PRG slice is 128 KiB');
  equal(rom.chr.length, 131072, 'CHR slice is 128 KiB');
  equal(rom.prgBanks.length, 16, '16 PRG banks');
  equal(rom.chrBanks.length, 32, '32 CHR banks');
  ok(rom.prgBanks.every((bank) => bank.length === 8192), 'all PRG banks are 8192 bytes');
  ok(rom.chrBanks.every((bank) => bank.length === 4096), 'all CHR banks are 4096 bytes');

  equal(rom.sha1, ROM_IDENTITY.sha1, 'whole ROM SHA-1 matches identity');
  equal(rom.md5, ROM_IDENTITY.md5, 'whole ROM MD5 matches identity');
  equal(rom.sha256, ROM_IDENTITY.sha256, 'whole ROM SHA-256 matches identity');
  equal(rom.sha1, '61c3a89eef9dd09790d22a897ae876ceeec944a3', 'SHA-1 literal');
  equal(rom.md5, '2e3d646eecbcdb6e7da3d0a6edfb325b', 'MD5 literal');
  equal(rom.sha256, 'e1e7ea03309e370240e90ad80815b484e1c537107d8620e2479f8169cf237c8f', 'SHA-256 literal');
  equal(rom.prgSha256, 'f6df2e41658aaac6aa2564844d96a04616fd8640a5231f2535633b6024c47295', 'PRG SHA-256 literal');
  equal(rom.chrSha256, '264f86cd778d52eabb20d7d6c3c757ffba743a1fa0176121cbece114f46f803c', 'CHR SHA-256 literal');
  equal(rom.prgSha256, sha256(rom.prg), 'PRG SHA-256 equals hash of slice');
  equal(rom.chrSha256, sha256(rom.chr), 'CHR SHA-256 equals hash of slice');
  equal(verifyRomIdentity(rom), true, 'verifyRomIdentity accepts real ROM');

  equal(readLe16(rom.prg, rom.prg.length - 6), 0xa008, 'NMI vector $A008');
  equal(readLe16(rom.prg, rom.prg.length - 4), 0xa000, 'RESET vector $A000');
  equal(readLe16(rom.prg, rom.prg.length - 2), 0xa000, 'IRQ vector $A000');
  const described = describeRom(rom);
  deepEqual(described.vectors, { nmi: 0xa008, reset: 0xa000, irq: 0xa000 }, 'describeRom vectors');
  equal(described.prgBanks, 16, 'describeRom PRG banks');
  equal(described.chrBanks, 32, 'describeRom CHR banks');

  // -------------------------------------------------------------------------
  // 2. Synthetic header / bad magic / short / truncated / identity rejection
  // -------------------------------------------------------------------------
  throws(() => parseIesHeader(Buffer.alloc(10)), /too short/i, 'short header rejected');
  throws(() => parseIesHeader(Buffer.concat([Buffer.from([0x4e, 0x45, 0x53, 0x1b]), Buffer.alloc(12)])), /bad magic/i, 'bad magic rejected');

  const syntheticHeader = makeHeader();
  const parsedSyn = parseIesHeader(syntheticHeader);
  equal(parsedSyn.mapper, 9, 'synthetic header parses mapper 9');
  equal(parsedSyn.mirroring, 'horizontal', 'synthetic header parses horizontal mirroring');
  equal(parsedSyn.nes2, true, 'synthetic header NES 2.0 flag');
  const verticalHeader = makeHeader(0x91, 0x08);
  equal(parseIesHeader(verticalHeader).mirroring, 'vertical', 'vertical mirroring bit parsed');
  equal(parseIesHeader(verticalHeader).mapper, 9, 'vertical header still mapper 9');

  const zerosPayload = Buffer.alloc(131072 + 131072);
  const syntheticFull = Buffer.concat([syntheticHeader, zerosPayload]);
  equal(validateRomBuffer(syntheticFull).fileSizeFromHeader, 262160, 'validateRomBuffer accepts complete synthetic ROM');
  throws(
    () => validateRomBuffer(Buffer.concat([syntheticHeader, Buffer.alloc(1000)])),
    /Truncated ROM/i,
    'validateRomBuffer rejects truncated synthetic ROM',
  );
  throws(
    () => validateRomBuffer(Buffer.concat([syntheticFull, Buffer.from([0xaa])])),
    /size mismatch/i,
    'validateRomBuffer rejects trailing bytes',
  );
  throws(
    () => validateRomBuffer(Buffer.concat([Buffer.from([0x42, 0x41, 0x44, 0x21]), Buffer.alloc(12)])),
    /bad magic/i,
    'validateRomBuffer rejects bad magic',
  );

  const badMagicPath = path.join(tempRoot, 'bad-magic.nes');
  fs.writeFileSync(badMagicPath, Buffer.concat([Buffer.from('BAD!'), Buffer.alloc(262156)]));
  throws(() => loadRom(badMagicPath), /bad magic/i, 'loadRom rejects bad magic file');
  throws(() => validateRomFile(badMagicPath), /bad magic/i, 'validateRomFile rejects bad magic file');

  const syntheticZeroPath = path.join(tempRoot, 'synthetic-zero.nes');
  fs.writeFileSync(syntheticZeroPath, syntheticFull);
  throws(() => loadRom(syntheticZeroPath), /identity check failed/i, 'loadRom verify rejects wrong identity');
  throws(() => loadRom(syntheticZeroPath), /SHA-1/, 'identity failure mentions SHA-1 mismatch');
  const syntheticAny = loadRom(syntheticZeroPath, { verify: false });
  equal(syntheticAny.prgBanks.length, 16, 'synthetic ROM with verify:false has 16 PRG banks');
  equal(syntheticAny.chrBanks.length, 32, 'synthetic ROM with verify:false has 32 CHR banks');
  equal(syntheticAny.sha1, crypto.createHash('sha1').update(syntheticFull).digest('hex'), 'synthetic ROM hash computed');
  const syntheticAllowAny = loadRom(syntheticZeroPath, { allowAnyRom: true });
  equal(syntheticAllowAny.header.mapper, 9, 'allowAnyRom skips identity verification');

  const truncatedPath = path.join(tempRoot, 'truncated.nes');
  fs.writeFileSync(truncatedPath, syntheticFull.subarray(0, 1000));
  throws(() => validateRomFile(truncatedPath), /Truncated ROM/i, 'validateRomFile rejects truncated ROM');
  throws(() => loadRom(truncatedPath), /identity check failed/i, 'loadRom verify rejects truncated ROM');

  // -------------------------------------------------------------------------
  // 3. CPU/PRG address mapping functions
  // -------------------------------------------------------------------------
  equal(cpuAddressToPrgOffset(0x8000, 0), 0, 'CPU $8000 bank0 -> PRG offset 0');
  equal(cpuAddressToPrgOffset(0x9fff, 0), 0x1fff, 'CPU $9FFF bank0 -> PRG offset 0x1FFF');
  equal(cpuAddressToPrgOffset(0x8000, 5), 5 * 8192, 'CPU $8000 bank5 -> bank 5 start');
  equal(cpuAddressToPrgOffset(0x8000, 12), 12 * 8192, 'CPU $8000 bank12 -> bank 12 start (normal switchable set)');
  equal(cpuAddressToPrgOffset(0x9fff, 12), 13 * 8192 - 1, 'CPU $9FFF bank12 -> end of bank 12');
  equal(cpuAddressToPrgOffset(0x8000, 16), 0, 'switchable bank index masked to 4 bits');
  equal(cpuAddressToPrgOffset(0xa000), 13 * 8192, 'CPU $A000 -> PRG offset bank 13 start');
  equal(cpuAddressToPrgOffset(0xbfff), 13 * 8192 + 0x1fff, 'CPU $BFFF -> PRG bank 13 end');
  equal(cpuAddressToPrgOffset(0xc000), 14 * 8192, 'CPU $C000 -> PRG offset bank 14 start');
  equal(cpuAddressToPrgOffset(0xdfff), 14 * 8192 + 0x1fff, 'CPU $DFFF -> PRG bank 14 end');
  equal(cpuAddressToPrgOffset(0xe000), 15 * 8192, 'CPU $E000 -> PRG offset bank 15 start');
  equal(cpuAddressToPrgOffset(0xa000, 7), 13 * 8192, 'fixed $A000 ignores switchable bank');
  equal(cpuAddressToPrgOffset(0xffff), 13 * 8192 + 0x5fff, 'CPU $FFFF -> PRG bank 15 end');
  throws(() => cpuAddressToPrgOffset(0x7fff), /not in PRG ROM space/i, 'CPU $7FFF rejected');
  throws(() => cpuAddressToPrgOffset(0x10000), /not in PRG ROM space/i, 'CPU $10000 rejected');

  equal(fileOffsetToCpuAddress(16), 0x8000, 'file offset 16 -> CPU $8000');
  equal(fileOffsetToCpuAddress(16 + 8191), 0x9fff, 'end of bank0 -> CPU $9FFF');
  equal(fileOffsetToCpuAddress(16 + 12 * 8192), 0x8000, 'bank12 start -> CPU $8000 (switchable)');
  equal(fileOffsetToCpuAddress(16 + 13 * 8192), 0xa000, 'bank13 start -> CPU $A000');
  equal(fileOffsetToCpuAddress(16 + 13 * 8192 + 0x1fff), 0xbfff, 'bank13 end -> CPU $BFFF');
  equal(fileOffsetToCpuAddress(16 + 14 * 8192), 0xc000, 'bank14 start -> CPU $C000');
  equal(fileOffsetToCpuAddress(16 + 15 * 8192), 0xe000, 'bank15 start -> CPU $E000');
  equal(fileOffsetToCpuAddress(16 + 15 * 8192 + 0x1fff), 0xffff, 'bank15 end -> CPU $FFFF');
  throws(() => fileOffsetToCpuAddress(15), /outside PRG ROM/i, 'file offset 15 rejected');
  throws(() => fileOffsetToCpuAddress(16 + 131072), /outside PRG ROM/i, 'file offset past PRG rejected');

  let roundTripOk = true;
  for (let bank = 0; bank < 13; bank++) {
    for (const addr of [0x8000, 0x8abc, 0x9fff]) {
      const prgOffset = cpuAddressToPrgOffset(addr, bank);
      const back = fileOffsetToCpuAddress(16 + prgOffset);
      if (prgOffset !== bank * 8192 + (addr - 0x8000) || back !== addr) roundTripOk = false;
    }
  }
  ok(roundTripOk, 'switchable banks 0-12 round-trip between CPU address and PRG offset');
  let fixedRoundTripOk = true;
  for (let bank = 13; bank <= 15; bank++) {
    for (const within of [0, 0x1234, 0x1fff]) {
      const fileOffset = 16 + bank * 8192 + within;
      if (cpuAddressToPrgOffset(fileOffsetToCpuAddress(fileOffset)) !== fileOffset - 16) fixedRoundTripOk = false;
    }
  }
  ok(fixedRoundTripOk, 'fixed-mapped banks 13-15 round-trip through $A000-$FFFF mapping');

  // -------------------------------------------------------------------------
  // 4. Frozen palette module sanity
  // -------------------------------------------------------------------------
  equal(NES_PALETTE_HEX.length, 64, 'palette has 64 entries');
  equal(NES_PALETTE_RGB.length, 64, 'palette RGB has 64 entries');
  ok(Object.isFrozen(NES_PALETTE_HEX) && Object.isFrozen(NES_PALETTE_RGB), 'palette tables are frozen');
  ok(NES_PALETTE_RGB.every((rgb) => Array.isArray(rgb) && rgb.length === 3 && rgb.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)), 'all palette RGB triples valid');
  ok(NES_PALETTE_HEX.every((hex) => /^#[0-9a-f]{6}$/.test(hex)), 'all palette hex strings well formed');
  ok(NES_PALETTE_HEX.every((hex, i) => {
    const [r, g, b] = NES_PALETTE_RGB[i];
    return hex === '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  }), 'palette hex and RGB tables agree');
  equal(NES_PALETTE_HEX[0x00], '#666666', 'palette index $00 is #666666');
  equal(NES_PALETTE_HEX[0x0d], '#000000', 'palette index $0D is black');
  equal(NES_PALETTE_HEX[0x0f], '#000000', 'palette index $0F is black');
  equal(NES_PALETTE_HEX[0x20], '#fffeff', 'palette index $20 is #fffeff');
  equal(NES_PALETTE_HEX[0x21], '#64b0ff', 'palette index $21 is #64b0ff');
  equal(NES_PALETTE_HEX[0x30], '#fffeff', 'palette index $30 is #fffeff');
  equal(NES_PALETTE_HEX[0x3d], '#b8b8b8', 'palette index $3D is #b8b8b8');
  equal(normalizeNesColor(0x40), 0, 'normalizeNesColor wraps $40 to $00');
  equal(normalizeNesColor(0xff), 0x3f, 'normalizeNesColor masks $FF to $3F');
  deepEqual(nesColor(0x21), { index: 0x21, r: 0x64, g: 0xb0, b: 0xff, hex: '#64b0ff' }, 'nesColor($21) record');
  equal(nesColorCss(0x100), '#666666', 'nesColorCss wraps high bits');
  equal(nesColorRgb24(0x21), 0x64b0ff, 'nesColorRgb24($21) packs 0x64B0FF');
  equal(nesColorRgb24(0x0f), 0, 'nesColorRgb24($0F) is black');
  deepEqual(describePalette([0x00, 0x21]).map((entry) => entry.index), [0x00, 0x21], 'describePalette preserves order');
  equal(paletteTableHex().split(',').length, 64, 'paletteTableHex has 64 entries');
  equal(paletteTableHex(), NES_PALETTE_HEX.join(','), 'paletteTableHex matches frozen table');

  // -------------------------------------------------------------------------
  // 5. Heuristic unit checks (explicitly labeled estimates)
  // -------------------------------------------------------------------------
  equal(OFFICIAL_6502_OPCODE_VALUES.length, 151, '151 official 6502 opcodes listed');
  equal(new Set(OFFICIAL_6502_OPCODE_VALUES).size, 151, 'official opcode list has no duplicates');
  equal(classifyPrgBankMetrics({ nonzeroRatio: 0.01, opcodeValidity: 0.2, printableAsciiRatio: 0.1 }), 'padding/empty', 'zero-dominated bank -> padding/empty');
  equal(classifyPrgBankMetrics({ nonzeroRatio: 1, opcodeValidity: 0.8, printableAsciiRatio: 0.1 }), 'code-like', 'high opcode validity, low printable -> code-like');
  equal(classifyPrgBankMetrics({ nonzeroRatio: 1, opcodeValidity: 0.6, printableAsciiRatio: 0.1 }), 'data-like', 'low opcode validity -> data-like');
  equal(classifyPrgBankMetrics({ nonzeroRatio: 1, opcodeValidity: 0.8, printableAsciiRatio: 0.4 }), 'data-like', 'high printable ratio -> data-like');
  equal(classifyPrgBankMetrics({ nonzeroRatio: 1, opcodeValidity: 0.72, printableAsciiRatio: 0.1 }), 'mixed', 'intermediate metrics -> mixed');

  const zeroBank = Buffer.alloc(8192);
  const zeroAnalysis = analyzePrgBank(zeroBank, 3, { prgOffset: 3 * 8192, headerPrgOffset: 16 });
  equal(zeroAnalysis.heuristicClass, 'padding/empty', 'all-zero PRG bank classified padding/empty (heuristic)');
  equal(zeroAnalysis.fileOffset, 16 + 3 * 8192, 'analyzePrgBank fileOffset');
  equal(zeroAnalysis.zeroBytes, 8192, 'all-zero bank zeroBytes');
  equal(zeroAnalysis.trailingZeroBytes, 8192, 'all-zero bank trailingZeroBytes');
  equal(zeroAnalysis.entropyBitsPerByte, 0, 'all-zero bank entropy 0');
  equal(zeroAnalysis.sha256, sha256(zeroBank), 'analyzePrgBank sha256');
  const chrZeroAnalysis = analyzeChrBank(Buffer.alloc(4096), 5, { chrOffset: 5 * 4096, headerChrOffset: 131088 });
  equal(chrZeroAnalysis.zeroTiles, 256, 'all-zero CHR bank has 256 zero tiles');
  equal(chrZeroAnalysis.uniqueTiles, 1, 'all-zero CHR bank has 1 unique tile');
  equal(chrZeroAnalysis.fileOffset, 131088 + 5 * 4096, 'analyzeChrBank fileOffset');

  // -------------------------------------------------------------------------
  // 6. CLI JSON output shape + deterministic repeat run
  // -------------------------------------------------------------------------
  const outA = path.join(tempRoot, 'out-a');
  const outB = path.join(tempRoot, 'out-b');
  const cliA = runCli(['--out', outA]);
  const cliB = runCli(['--out', outB]);
  equal(cliA.status, 0, `CLI run A exits 0${cliA.stderr ? ` (stderr: ${cliA.stderr.trim()})` : ''}`);
  equal(cliB.status, 0, `CLI run B exits 0${cliB.stderr ? ` (stderr: ${cliB.stderr.trim()})` : ''}`);
  ok(cliA.stdout.includes('mapper 9'), 'CLI summary prints mapper 9');
  ok(cliA.stdout.includes('$A008'), 'CLI summary prints NMI vector');
  ok(cliA.stdout.includes('HEURISTIC'), 'CLI summary labels heuristic classification');
  ok(cliA.stdout.includes('Wrote '), 'CLI summary reports written files');

  const infoPathA = path.join(outA, 'rom-info.json');
  const auditPathA = path.join(outA, 'prg-bank-audit.json');
  const infoPathB = path.join(outB, 'rom-info.json');
  const auditPathB = path.join(outB, 'prg-bank-audit.json');
  ok(fs.existsSync(infoPathA) && fs.existsSync(auditPathA), 'CLI wrote rom-info.json and prg-bank-audit.json');
  const infoBufA = fs.readFileSync(infoPathA);
  const auditBufA = fs.readFileSync(auditPathA);
  const infoBufB = fs.readFileSync(infoPathB);
  const auditBufB = fs.readFileSync(auditPathB);
  ok(infoBufA.equals(infoBufB), 'rom-info.json is byte-identical on repeat run');
  ok(auditBufA.equals(auditBufB), 'prg-bank-audit.json is byte-identical on repeat run');
  equal(sha256(infoBufA), sha256(infoBufB), 'rom-info.json repeat SHA-256 matches');
  equal(sha256(auditBufA), sha256(auditBufB), 'prg-bank-audit.json repeat SHA-256 matches');
  ok(infoBufA.length > 0 && auditBufA.length > 0, 'CLI JSON outputs are non-empty');
  ok(infoBufA.toString('utf8').endsWith('\n'), 'rom-info.json ends with LF');
  ok(auditBufA.toString('utf8').endsWith('\n'), 'prg-bank-audit.json ends with LF');
  ok(!auditBufA.includes(Buffer.from('\r\n')), 'prg-bank-audit.json uses LF line endings');
  ok(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(infoBufA.toString('utf8') + auditBufA.toString('utf8')), 'JSON contains no timestamps');

  const info = JSON.parse(infoBufA.toString('utf8'));
  const audit = JSON.parse(auditBufA.toString('utf8'));

  equal(info.schema, INFO_SCHEMA, 'info schema tag');
  equal(info.rom.fileSize, 262160, 'info rom.fileSize');
  equal(info.rom.format, 'NES 2.0', 'info rom.format');
  equal(info.rom.mapper, 9, 'info rom.mapper');
  equal(info.rom.mirroring, 'horizontal', 'info rom.mirroring');
  equal(info.rom.mirroringBit, 0, 'info rom.mirroringBit');
  equal(info.rom.prgSize, 131072, 'info rom.prgSize');
  equal(info.rom.chrSize, 131072, 'info rom.chrSize');
  equal(info.rom.prgBanks, 16, 'info rom.prgBanks');
  equal(info.rom.chrBanks, 32, 'info rom.chrBanks');
  equal(info.rom.headerHex, '4e45531a081090080000000000000001', 'info rom.headerHex');
  equal(info.hashes.wholeRom.sha1, ROM_IDENTITY.sha1, 'info SHA-1');
  equal(info.hashes.wholeRom.md5, ROM_IDENTITY.md5, 'info MD5');
  equal(info.hashes.wholeRom.sha256, ROM_IDENTITY.sha256, 'info SHA-256');
  equal(info.hashes.prgSha256, rom.prgSha256, 'info PRG SHA-256');
  equal(info.hashes.chrSha256, rom.chrSha256, 'info CHR SHA-256');
  deepEqual(info.vectors.nmi, { address: 0xa008, hex: '$A008' }, 'info NMI vector');
  deepEqual(info.vectors.reset, { address: 0xa000, hex: '$A000' }, 'info RESET vector');
  deepEqual(info.vectors.irq, { address: 0xa000, hex: '$A000' }, 'info IRQ vector');
  equal(info.identity.matchesExpected, true, 'info identity matches expected');
  equal(info.identity.expected.sha1, ROM_IDENTITY.sha1, 'info expected identity records SHA-1');

  equal(audit.schema, AUDIT_SCHEMA, 'audit schema tag');
  equal(audit.heuristic.authoritative, false, 'heuristic explicitly non-authoritative');
  ok(/HEURISTIC/.test(audit.heuristic.disclaimer), 'audit heuristic disclaimer mentions HEURISTIC');
  deepEqual(audit.heuristic.labels, [...HEURISTIC_LABELS], 'audit heuristic labels list');
  ok(audit.heuristic.thresholds && typeof audit.heuristic.thresholds.codeLike === 'string', 'audit records heuristic thresholds');

  equal(audit.prgBanks.length, 16, 'audit has 16 PRG banks');
  equal(audit.chrBanks.length, 32, 'audit has 32 CHR banks');

  let prgShapeOk = true;
  let prgHashesOk = true;
  let prgMetricInvariantsOk = true;
  for (let i = 0; i < audit.prgBanks.length; i++) {
    const b = audit.prgBanks[i];
    if (b.bank !== i) prgShapeOk = false;
    if (b.prgOffset !== i * 8192) prgShapeOk = false;
    if (b.fileOffset !== 16 + i * 8192) prgShapeOk = false;
    if (b.size !== 8192) prgShapeOk = false;
    if (!/^[0-9a-f]{64}$/.test(b.sha256)) prgShapeOk = false;
    if (typeof b.zeroBytes !== 'number' || typeof b.nonzeroBytes !== 'number' || typeof b.trailingZeroBytes !== 'number') prgShapeOk = false;
    if (typeof b.freePaddingBytes !== 'number' || typeof b.printableAsciiBytes !== 'number') prgShapeOk = false;
    if (typeof b.printableAsciiRatio !== 'number' || typeof b.entropyBitsPerByte !== 'number') prgShapeOk = false;
    if (typeof b.opcodeValidity !== 'number' || typeof b.officialOpcodeBytes !== 'number') prgShapeOk = false;
    if (!HEURISTIC_LABELS.includes(b.heuristicClass)) prgShapeOk = false;
    if (!b.cpuMapping || b.cpuMapping.type !== (i < 13 ? 'switchable' : 'fixed')) prgShapeOk = false;
    if (b.sha256 !== sha256(rom.prgBanks[i])) prgHashesOk = false;
    if (b.zeroBytes + b.nonzeroBytes !== b.size) prgMetricInvariantsOk = false;
    if (b.freePaddingBytes !== b.zeroBytes) prgMetricInvariantsOk = false;
    if (b.trailingZeroBytes > b.zeroBytes) prgMetricInvariantsOk = false;
    if (b.entropyBitsPerByte < 0 || b.entropyBitsPerByte > 8) prgMetricInvariantsOk = false;
    if (b.printableAsciiRatio < 0 || b.printableAsciiRatio > 1) prgMetricInvariantsOk = false;
    if (b.opcodeValidity < 0 || b.opcodeValidity > 1) prgMetricInvariantsOk = false;
  }
  ok(prgShapeOk, 'PRG bank audit entries have complete shape and contiguous offsets');
  ok(prgHashesOk, 'PRG bank audit SHA-256 matches each bank');
  ok(prgMetricInvariantsOk, 'PRG bank metric invariants hold');
  equal(audit.prgBanks[0].fileOffset, 16, 'first PRG bank file offset 0x10');
  equal(audit.prgBanks[15].fileOffset, 16 + 15 * 8192, 'last PRG bank file offset');
  equal(audit.prgBanks[1].heuristicClass, 'code-like', 'known heuristic: PRG bank 1 is code-like');
  equal(audit.prgBanks[8].heuristicClass, 'data-like', 'known heuristic: PRG bank 8 is data-like');
  equal(audit.prgBanks[8].printableAsciiRatio, 0.3398, 'PRG bank 8 printable ASCII ratio');

  let chrShapeOk = true;
  let chrHashesOk = true;
  let chrMetricInvariantsOk = true;
  for (let i = 0; i < audit.chrBanks.length; i++) {
    const b = audit.chrBanks[i];
    if (b.bank !== i) chrShapeOk = false;
    if (b.chrOffset !== i * 4096) chrShapeOk = false;
    if (b.fileOffset !== 131088 + i * 4096) chrShapeOk = false;
    if (b.size !== 4096) chrShapeOk = false;
    if (b.tileCount !== 256) chrShapeOk = false;
    if (!/^[0-9a-f]{64}$/.test(b.sha256)) chrShapeOk = false;
    if (typeof b.zeroBytes !== 'number' || typeof b.nonzeroBytes !== 'number') chrShapeOk = false;
    if (typeof b.zeroTiles !== 'number' || typeof b.uniqueTiles !== 'number') chrShapeOk = false;
    if (typeof b.entropyBitsPerByte !== 'number' || typeof b.printableAsciiRatio !== 'number') chrShapeOk = false;
    if (b.sha256 !== sha256(rom.chrBanks[i])) chrHashesOk = false;
    if (b.zeroBytes + b.nonzeroBytes !== b.size) chrMetricInvariantsOk = false;
    if (b.zeroTiles < 0 || b.zeroTiles > b.tileCount) chrMetricInvariantsOk = false;
    if (b.uniqueTiles < 1 || b.uniqueTiles > b.tileCount) chrMetricInvariantsOk = false;
    if (b.entropyBitsPerByte < 0 || b.entropyBitsPerByte > 8) chrMetricInvariantsOk = false;
  }
  ok(chrShapeOk, 'CHR bank audit entries have complete shape and contiguous offsets');
  ok(chrHashesOk, 'CHR bank audit SHA-256 matches each bank');
  ok(chrMetricInvariantsOk, 'CHR bank metric invariants hold');
  equal(audit.chrBanks[0].fileOffset, 131088, 'first CHR bank file offset');
  equal(audit.chrBanks[0].zeroTiles, 3, 'CHR bank 0 zero tiles');
  equal(audit.chrBanks[0].uniqueTiles, 249, 'CHR bank 0 unique tiles');
  equal(audit.chrBanks[24].uniqueTiles, 78, 'CHR bank 24 unique tiles (lowest)');
  equal(audit.chrBanks[29].uniqueTiles, 254, 'CHR bank 29 unique tiles');
  equal(audit.totals.chr.zeroTiles, 303, 'total CHR zero tiles across banks');
  equal(audit.totals.chr.totalTiles, 8192, 'total CHR tiles');
  equal(audit.totals.chr.globalUniqueTiles, 7292, 'global unique CHR tiles');
  equal(audit.totals.chr.uniqueTilesSumWithinBanks, audit.chrBanks.reduce((s, b) => s + b.uniqueTiles, 0), 'CHR unique tile sum total');

  equal(audit.fixedBankMapping.switchablePrgWindow.cpuStart, 0x8000, 'switchable window start $8000');
  equal(audit.fixedBankMapping.switchablePrgWindow.cpuEnd, 0x9fff, 'switchable window end $9FFF');
  deepEqual(
    audit.fixedBankMapping.switchableBanks,
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    'switchable banks 0-12',
  );
  deepEqual(audit.fixedBankMapping.fixedBanks, [13, 14, 15], 'fixed banks 13-15');
  equal(audit.fixedBankMapping.fixedPrgRegion.cpuStart, 0xa000, 'fixed region cpuStart $A000');
  equal(audit.fixedBankMapping.fixedPrgRegion.cpuEnd, 0xffff, 'fixed region cpuEnd $FFFF');
  equal(audit.fixedBankMapping.fixedPrgRegion.bankCount, 3, 'fixed region bank count 3');
  equal(audit.fixedBankMapping.fixedPrgRegion.bankGroupBytes, 24576, 'fixed region bank bytes 24 KiB');
  deepEqual(
    audit.fixedBankMapping.fixedPrgRegion.bankRanges,
    [
      { bank: 13, cpuStart: 0xa000, cpuEnd: 0xbfff, windowHex: '$A000-$BFFF' },
      { bank: 14, cpuStart: 0xc000, cpuEnd: 0xdfff, windowHex: '$C000-$DFFF' },
      { bank: 15, cpuStart: 0xe000, cpuEnd: 0xffff, windowHex: '$E000-$FFFF' },
    ],
    'fixed region per-bank CPU ranges',
  );
  ok(/bank 13 -> \$A000-\$BFFF/.test(audit.fixedBankMapping.fixedPrgRegion.note), 'fixed mapping note records bank 13 window');
  ok(!/caveat|32 KiB/i.test(audit.fixedBankMapping.fixedPrgRegion.note), 'fixed mapping note has no stale caveat');
  equal(audit.fixedBankMapping.perBank.length, 16, 'fixedBankMapping.perBank has 16 entries');
  equal(audit.fixedBankMapping.perBank[12].role, 'switchable', 'PRG bank 12 is switchable');
  equal(audit.fixedBankMapping.perBank[13].role, 'fixed', 'PRG bank 13 is fixed');
  deepEqual(
    audit.fixedBankMapping.perBank.slice(13).map((entry) => entry.cpuMapping.windowHex),
    ['$A000-$BFFF', '$C000-$DFFF', '$E000-$FFFF'],
    'fixed PRG banks CPU windows',
  );
  deepEqual(
    audit.fixedBankMapping.perBank.slice(13).map((entry) => [entry.cpuMapping.cpuStart, entry.cpuMapping.cpuEnd]),
    [[0xa000, 0xbfff], [0xc000, 0xdfff], [0xe000, 0xffff]],
    'fixed PRG banks CPU start/end fields',
  );

  equal(audit.totals.prg.banks, 16, 'PRG total banks');
  equal(audit.totals.prg.zeroBytes, audit.prgBanks.reduce((s, b) => s + b.zeroBytes, 0), 'PRG zero total matches banks');
  equal(audit.totals.prg.freePaddingBytes, audit.totals.prg.zeroBytes, 'PRG free/padding candidate total equals zero total');
  equal(audit.totals.prg.heuristicClassCounts['padding/empty'], 0, 'no PRG bank classified padding/empty');
  equal(
    Object.values(audit.totals.prg.heuristicClassCounts).reduce((s, v) => s + v, 0),
    16,
    'heuristic class counts sum to 16',
  );
  ok(
    Object.keys(audit.totals.prg.heuristicClassCounts).every((key) => HEURISTIC_LABELS.includes(key)),
    'heuristic class count keys are known labels',
  );

  // Direct buildBankAudit(rom) should match CLI JSON content exactly.
  const directAudit = buildBankAudit(rom);
  ok(Buffer.from(JSON.stringify(directAudit, null, 2) + '\n', 'utf8').equals(auditBufA), 'buildBankAudit(rom) matches CLI audit JSON');

  // -------------------------------------------------------------------------
  // 7. CLI failure modes: wrong identity and bad magic
  // -------------------------------------------------------------------------
  const cliWrong = runCli(['--rom', syntheticZeroPath, '--out', path.join(tempRoot, 'out-wrong')]);
  equal(cliWrong.status, 1, 'CLI exits 1 on wrong identity');
  ok(/identity check failed/i.test(cliWrong.stderr), 'CLI wrong-identity error message');

  const cliBadMagic = runCli(['--rom', badMagicPath, '--out', path.join(tempRoot, 'out-bad')]);
  equal(cliBadMagic.status, 1, 'CLI exits 1 on bad magic');
  ok(/bad magic/i.test(cliBadMagic.stderr), 'CLI bad-magic error message');

  const cliTruncated = runCli(['--rom', truncatedPath, '--out', path.join(tempRoot, 'out-trunc')]);
  equal(cliTruncated.status, 1, 'CLI exits 1 on truncated ROM');
  ok(/Truncated ROM/i.test(cliTruncated.stderr), 'CLI truncated-ROM error message');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`${passed} checks passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
