#!/usr/bin/env node
// Punch-Out ROM metadata summary + PRG/CHR bank audit CLI (Stage 1).
//
// Reads the user-supplied Mike Tyson's Punch-Out!! NES Rev 1 ROM, verifies its
// frozen identity through tools/punchout/rom.mjs, prints a readable summary,
// and writes deterministic JSON reports into punchout-assets/analysis/:
//   - rom-info.json
//   - prg-bank-audit.json
//
// IMPORTANT: PRG bank classifications in the audit are HEURISTIC estimates
// based on byte-level statistics (zero density, official 6502 opcode validity,
// printable ASCII ratio). They are NOT disassembly results and must not be
// treated as proof that a bank is code or data.
//
// Node built-ins only; no network access; deterministic output.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ROM_PATH,
  ROM_IDENTITY,
  parseIesHeader,
  loadRom,
  readLe16,
} from './rom.mjs';

export const INFO_SCHEMA = 'punchout-rom-info/1';
export const AUDIT_SCHEMA = 'punchout-bank-audit/1';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'punchout-assets', 'analysis');
export const INFO_FILE_NAME = 'rom-info.json';
export const AUDIT_FILE_NAME = 'prg-bank-audit.json';

// All 151 official NMOS 6502 opcodes (printf-style validity heuristic only;
// undocumented opcodes are intentionally not counted as "official").
export const OFFICIAL_6502_OPCODE_VALUES = Object.freeze([
  0x00, 0x01, 0x05, 0x06, 0x08, 0x09, 0x0a, 0x0d, 0x0e,
  0x10, 0x11, 0x15, 0x16, 0x18, 0x19, 0x1d, 0x1e,
  0x20, 0x21, 0x24, 0x25, 0x26, 0x28, 0x29, 0x2a, 0x2c, 0x2d, 0x2e,
  0x30, 0x31, 0x35, 0x36, 0x38, 0x39, 0x3d, 0x3e,
  0x40, 0x41, 0x45, 0x46, 0x48, 0x49, 0x4a, 0x4c, 0x4d, 0x4e,
  0x50, 0x51, 0x55, 0x56, 0x58, 0x59, 0x5d, 0x5e,
  0x60, 0x61, 0x65, 0x66, 0x68, 0x69, 0x6a, 0x6c, 0x6d, 0x6e,
  0x70, 0x71, 0x75, 0x76, 0x78, 0x79, 0x7d, 0x7e,
  0x81, 0x84, 0x85, 0x86, 0x88, 0x8a, 0x8c, 0x8d, 0x8e,
  0x90, 0x91, 0x94, 0x95, 0x96, 0x98, 0x99, 0x9a, 0x9d,
  0xa0, 0xa1, 0xa2, 0xa4, 0xa5, 0xa6, 0xa8, 0xa9, 0xaa, 0xac, 0xad, 0xae,
  0xb0, 0xb1, 0xb4, 0xb5, 0xb6, 0xb8, 0xb9, 0xba, 0xbc, 0xbd, 0xbe,
  0xc0, 0xc1, 0xc4, 0xc5, 0xc6, 0xc8, 0xc9, 0xca, 0xcc, 0xcd, 0xce,
  0xd0, 0xd1, 0xd5, 0xd6, 0xd8, 0xd9, 0xdd, 0xde,
  0xe0, 0xe1, 0xe4, 0xe5, 0xe6, 0xe8, 0xe9, 0xea, 0xec, 0xed, 0xee,
  0xf0, 0xf1, 0xf5, 0xf6, 0xf8, 0xf9, 0xfd, 0xfe,
]);

const OFFICIAL_6502_OPCODE_SET = new Set(OFFICIAL_6502_OPCODE_VALUES);

export const HEURISTIC_LABELS = Object.freeze([
  'padding/empty',
  'code-like',
  'data-like',
  'mixed',
]);

export const HEURISTIC_THRESHOLDS = Object.freeze({
  paddingOrEmpty: 'nonzeroRatio <= 0.02',
  codeLike: 'not padding AND opcodeValidity >= 0.75 AND printableAsciiRatio < 0.25',
  dataLike: 'not padding/code-like AND (opcodeValidity <= 0.68 OR printableAsciiRatio >= 0.30)',
  mixed: 'all other banks',
  precedence: 'padding/empty -> code-like -> data-like -> mixed',
});

export const HEURISTIC_DISCLAIMER =
  'HEURISTIC ONLY: classifications are guesses derived from byte statistics ' +
  '(nonzero density, official 6502 opcode validity, printable ASCII ratio), ' +
  'not disassembly or proof of code/data. Verify with an actual 6502 ' +
  'disassembler/cross-reference pass before relying on them.';

const PRG_BANK_SIZE = ROM_IDENTITY.prgBankSize;
const CHR_BANK_SIZE = ROM_IDENTITY.chrBankSize;
const CHR_TILE_SIZE = 16;
// MMC2: banks 0-12 are the normal switchable set at $8000-$9FFF; the last
// three 8 KiB banks (13-15) are fixed at $A000-$BFFF / $C000-$DFFF / $E000-$FFFF.
const SWITCHABLE_PRG_BANK_LIMIT = 13;
const FIXED_PRG_BANKS = Object.freeze([13, 14, 15]);

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function hexAddress(address) {
  return '$' + (address >>> 0).toString(16).toUpperCase().padStart(4, '0');
}

function hexOffset(offset) {
  return '0x' + offset.toString(16).padStart(8, '0');
}

function computeEntropy(buffer) {
  if (buffer.length === 0) return 0;
  const counts = new Array(256).fill(0);
  for (let i = 0; i < buffer.length; i++) counts[buffer[i]]++;
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    const count = counts[i];
    if (count === 0) continue;
    const p = count / buffer.length;
    entropy -= p * Math.log2(p);
  }
  return round(entropy, 4);
}

function countPrintableAscii(buffer) {
  let count = 0;
  for (let i = 0; i < buffer.length; i++) {
    const b = buffer[i];
    if (b >= 0x20 && b <= 0x7e) count++;
  }
  return count;
}

function countZeros(buffer) {
  let count = 0;
  for (let i = 0; i < buffer.length; i++) if (buffer[i] === 0) count++;
  return count;
}

function countTrailingZeros(buffer) {
  let count = 0;
  for (let i = buffer.length - 1; i >= 0 && buffer[i] === 0; i--) count++;
  return count;
}

function countOfficialOpcodes(buffer) {
  let count = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (OFFICIAL_6502_OPCODE_SET.has(buffer[i])) count++;
  }
  return count;
}

/**
 * Validate that a buffer is a complete iNES/NES 2.0 ROM whose declared
 * PRG/CHR sizes exactly match the actual file length.
 */
export function validateRomBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('validateRomBuffer expects a Buffer');
  const header = parseIesHeader(buffer);
  if (buffer.length < header.fileSizeFromHeader) {
    throw new Error(
      `Truncated ROM: file has ${buffer.length} bytes but header declares ${header.fileSizeFromHeader} ` +
      `(${header.prgRomSize} PRG + ${header.chrRomSize} CHR + ${header.prgOffset} header)`,
    );
  }
  if (buffer.length > header.fileSizeFromHeader) {
    throw new Error(
      `ROM size mismatch: file has ${buffer.length} bytes but header declares ${header.fileSizeFromHeader} ` +
      `(unexpected ${buffer.length - header.fileSizeFromHeader} trailing bytes)`,
    );
  }
  return header;
}

/** Read a ROM file and validate magic + declared sizes (no identity hash check). */
export function validateRomFile(romPath = DEFAULT_ROM_PATH) {
  let buffer;
  try {
    buffer = fs.readFileSync(romPath);
  } catch (error) {
    throw new Error(`Could not read Punch-Out ROM at "${romPath}": ${error.message}`);
  }
  return validateRomBuffer(buffer);
}

/** Build serializable ROM metadata facts for rom-info.json. */
export function buildRomInfo(rom) {
  const header = rom.header;
  const vectorTableOffsetInPrg = rom.prg.length - 6;
  const vectors = {
    nmi: readLe16(rom.prg, vectorTableOffsetInPrg),
    reset: readLe16(rom.prg, vectorTableOffsetInPrg + 2),
    irq: readLe16(rom.prg, vectorTableOffsetInPrg + 4),
  };

  const expected = {
    fileName: ROM_IDENTITY.fileName,
    fileSize: ROM_IDENTITY.fileSize,
    mapper: ROM_IDENTITY.mapper,
    prgBanks: ROM_IDENTITY.prgBanks,
    chrBanks: ROM_IDENTITY.chrBanks,
    prgBankSize: ROM_IDENTITY.prgBankSize,
    chrBankSize: ROM_IDENTITY.chrBankSize,
    sha1: ROM_IDENTITY.sha1,
    md5: ROM_IDENTITY.md5,
    sha256: ROM_IDENTITY.sha256,
  };

  const matchesExpected =
    rom.bytes.length === expected.fileSize &&
    header.mapper === expected.mapper &&
    rom.prgBanks.length === expected.prgBanks &&
    rom.chrBanks.length === expected.chrBanks &&
    rom.prgBankSize === expected.prgBankSize &&
    rom.chrBankSize === expected.chrBankSize &&
    rom.sha1 === expected.sha1 &&
    rom.md5 === expected.md5 &&
    rom.sha256 === expected.sha256;

  return {
    schema: INFO_SCHEMA,
    rom: {
      path: rom.path,
      fileName: path.basename(rom.path),
      fileSize: rom.bytes.length,
      headerHex: rom.bytes.subarray(0, 16).toString('hex'),
      format: header.format,
      nes2: header.nes2,
      mapper: header.mapper,
      submapper: header.submapper,
      mirroring: header.mirroring,
      mirroringBit: header.mirroringBit,
      consoleType: header.consoleType,
      battery: header.battery,
      trainer: header.trainer,
      fourScreen: header.fourScreen,
      flags6: header.flags6,
      flags7: header.flags7,
      flags8: header.flags8,
      flags9: header.flags9,
      flags10: header.flags10,
      prgUnits: header.prgUnits,
      chrUnits: header.chrUnits,
      prgSize: rom.prg.length,
      chrSize: rom.chr.length,
      prgBankSize: rom.prgBankSize,
      chrBankSize: rom.chrBankSize,
      prgBanks: rom.prgBanks.length,
      chrBanks: rom.chrBanks.length,
      prgOffset: header.prgOffset,
      chrOffset: header.chrOffset,
      trainerOffset: header.trainerOffset,
      prgRamSize: header.prgRamSize,
      prgNvramSize: header.prgNvramSize,
      chrRamSize: header.chrRamSize,
      fileSizeFromHeader: header.fileSizeFromHeader,
    },
    hashes: {
      wholeRom: {
        sha1: rom.sha1,
        md5: rom.md5,
        sha256: rom.sha256,
      },
      prgSha256: rom.prgSha256,
      chrSha256: rom.chrSha256,
    },
    vectors: {
      nmi: { address: vectors.nmi, hex: hexAddress(vectors.nmi) },
      reset: { address: vectors.reset, hex: hexAddress(vectors.reset) },
      irq: { address: vectors.irq, hex: hexAddress(vectors.irq) },
      vectorTableFileOffset: header.prgOffset + vectorTableOffsetInPrg,
    },
    identity: {
      matchesExpected,
      expected,
    },
  };
}

/** Classify one PRG bank from objective statistical metrics (HEURISTIC). */
export function classifyPrgBankMetrics({ nonzeroRatio, opcodeValidity, printableAsciiRatio }) {
  if (nonzeroRatio <= 0.02) return 'padding/empty';
  if (opcodeValidity >= 0.75 && printableAsciiRatio < 0.25) return 'code-like';
  if (opcodeValidity <= 0.68 || printableAsciiRatio >= 0.30) return 'data-like';
  return 'mixed';
}

function analyzePrgBankInternal(bank, index, prgOffset, headerPrgOffset) {
  const size = bank.length;
  const zeroBytes = countZeros(bank);
  const nonzeroBytes = size - zeroBytes;
  const trailingZeroBytes = countTrailingZeros(bank);
  const printableAsciiBytes = countPrintableAscii(bank);
  const officialOpcodeBytes = countOfficialOpcodes(bank);
  const nonzeroRatio = size ? round(nonzeroBytes / size, 4) : 0;
  const printableAsciiRatio = size ? round(printableAsciiBytes / size, 4) : 0;
  const opcodeValidity = size ? round(officialOpcodeBytes / size, 4) : 0;
  const entropyBitsPerByte = computeEntropy(bank);
  const heuristicClass = classifyPrgBankMetrics({ nonzeroRatio, opcodeValidity, printableAsciiRatio });
  const role = index < SWITCHABLE_PRG_BANK_LIMIT ? 'switchable' : 'fixed';

  return {
    bank: index,
    role,
    fileOffset: headerPrgOffset + prgOffset,
    prgOffset,
    size,
    sha256: sha256(bank),
    zeroBytes,
    nonzeroBytes,
    zeroRatio: size ? round(zeroBytes / size, 4) : 0,
    trailingZeroBytes,
    freePaddingBytes: zeroBytes,
    printableAsciiBytes,
    printableAsciiRatio,
    entropyBitsPerByte,
    officialOpcodeBytes,
    opcodeValidity,
    heuristicClass,
    cpuMapping: role === 'switchable'
      ? {
          type: 'switchable',
          windowHex: '$8000-$9FFF',
          windowStart: 0x8000,
          windowEnd: 0x9fff,
          windowBytes: PRG_BANK_SIZE,
        }
      : {
          type: 'fixed',
          windowHex: `${hexAddress(0xa000 + (index - 13) * PRG_BANK_SIZE)}-${hexAddress(0xbfff + (index - 13) * PRG_BANK_SIZE)}`,
          cpuStart: 0xa000 + (index - 13) * PRG_BANK_SIZE,
          cpuEnd: 0xbfff + (index - 13) * PRG_BANK_SIZE,
          windowBytes: PRG_BANK_SIZE,
          groupWindowHex: '$A000-$FFFF',
          groupWindowStart: 0xa000,
          groupWindowEnd: 0xffff,
          fixedGroupBanks: [...FIXED_PRG_BANKS],
        },
  };
}

/** Analyze one PRG bank buffer (exported for tests). */
export function analyzePrgBank(bank, index, { prgOffset = index * PRG_BANK_SIZE, headerPrgOffset = 16 } = {}) {
  return analyzePrgBankInternal(bank, index, prgOffset, headerPrgOffset);
}

function analyzeChrBankInternal(bank, index, chrOffset, headerChrOffset) {
  const size = bank.length;
  const zeroBytes = countZeros(bank);
  const printableAsciiBytes = countPrintableAscii(bank);
  const tileCount = Math.floor(size / CHR_TILE_SIZE);
  const uniqueTiles = new Set();
  let zeroTiles = 0;

  for (let t = 0; t < tileCount; t++) {
    const start = t * CHR_TILE_SIZE;
    let allZero = true;
    for (let i = 0; i < CHR_TILE_SIZE; i++) {
      if (bank[start + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) zeroTiles++;
    uniqueTiles.add(bank.subarray(start, start + CHR_TILE_SIZE).toString('hex'));
  }

  return {
    bank: index,
    fileOffset: headerChrOffset + chrOffset,
    chrOffset,
    size,
    sha256: sha256(bank),
    zeroBytes,
    nonzeroBytes: size - zeroBytes,
    zeroRatio: size ? round(zeroBytes / size, 4) : 0,
    printableAsciiBytes,
    printableAsciiRatio: size ? round(printableAsciiBytes / size, 4) : 0,
    entropyBitsPerByte: computeEntropy(bank),
    tileCount,
    zeroTiles,
    uniqueTiles: uniqueTiles.size,
    duplicateTiles: tileCount - uniqueTiles.size,
  };
}

/** Analyze one 4 KiB CHR bank buffer (exported for tests). */
export function analyzeChrBank(bank, index, { chrOffset = index * CHR_BANK_SIZE, headerChrOffset = 16 + ROM_IDENTITY.prgSize } = {}) {
  return analyzeChrBankInternal(bank, index, chrOffset, headerChrOffset);
}

/** Build full deterministic PRG/CHR bank audit for prg-bank-audit.json. */
export function buildBankAudit(rom) {
  const headerPrgOffset = rom.header.prgOffset;
  const headerChrOffset = rom.header.chrOffset;

  const prgBanks = rom.prgBanks.map((bank, index) =>
    analyzePrgBankInternal(bank, index, index * rom.prgBankSize, headerPrgOffset),
  );
  const chrBanks = rom.chrBanks.map((bank, index) =>
    analyzeChrBankInternal(bank, index, index * rom.chrBankSize, headerChrOffset),
  );

  const switchableBanks = prgBanks.filter((entry) => entry.role === 'switchable').map((entry) => entry.bank);
  const fixedBanks = prgBanks.filter((entry) => entry.role === 'fixed').map((entry) => entry.bank);

  const heuristicClassCounts = {};
  for (const label of HEURISTIC_LABELS) heuristicClassCounts[label] = 0;
  for (const entry of prgBanks) {
    heuristicClassCounts[entry.heuristicClass] = (heuristicClassCounts[entry.heuristicClass] || 0) + 1;
  }

  const prgZeroBytes = prgBanks.reduce((sum, entry) => sum + entry.zeroBytes, 0);
  const prgTrailingZeroBytes = prgBanks.reduce((sum, entry) => sum + entry.trailingZeroBytes, 0);
  const prgFreePaddingBytes = prgBanks.reduce((sum, entry) => sum + entry.freePaddingBytes, 0);

  const chrZeroBytes = chrBanks.reduce((sum, entry) => sum + entry.zeroBytes, 0);
  const chrZeroTiles = chrBanks.reduce((sum, entry) => sum + entry.zeroTiles, 0);
  const chrUniqueTiles = chrBanks.reduce((sum, entry) => sum + entry.uniqueTiles, 0);

  const globalTiles = new Set();
  let chrTotalTiles = 0;
  for (const bank of rom.chrBanks) {
    for (let offset = 0; offset + CHR_TILE_SIZE <= bank.length; offset += CHR_TILE_SIZE) {
      chrTotalTiles++;
      globalTiles.add(bank.subarray(offset, offset + CHR_TILE_SIZE).toString('hex'));
    }
  }

  return {
    schema: AUDIT_SCHEMA,
    source: {
      romSha256: rom.sha256,
      romSha1: rom.sha1,
      fileSize: rom.bytes.length,
      prgSize: rom.prg.length,
      chrSize: rom.chr.length,
      prgBanks: rom.prgBanks.length,
      chrBanks: rom.chrBanks.length,
      prgBankSize: rom.prgBankSize,
      chrBankSize: rom.chrBankSize,
      chrTileSize: CHR_TILE_SIZE,
    },
    heuristic: {
      authoritative: false,
      disclaimer: HEURISTIC_DISCLAIMER,
      labels: [...HEURISTIC_LABELS],
      thresholds: { ...HEURISTIC_THRESHOLDS },
      metrics: {
        zeroBytes: 'bytes equal to 0x00',
        trailingZeroBytes: 'consecutive 0x00 bytes at the end of the bank',
        freePaddingBytes: 'bytes equal to 0x00 (candidate free/padding space, not guaranteed unused)',
        printableAsciiBytes: 'bytes in range 0x20..0x7E inclusive',
        printableAsciiRatio: 'printableAsciiBytes / bank size',
        entropyBitsPerByte: 'Shannon entropy over byte frequencies in bits/byte (0..8)',
        officialOpcodeBytes: 'bytes whose value is one of the 151 official NMOS 6502 opcodes',
        opcodeValidity: 'officialOpcodeBytes / bank size (uniform random bytes would score ~0.5898)',
      },
    },
    fixedBankMapping: {
      switchablePrgWindow: {
        cpuStart: 0x8000,
        cpuEnd: 0x9fff,
        cpuStartHex: '$8000',
        cpuEndHex: '$9FFF',
        windowBytes: 8192,
        banks: switchableBanks,
        note: 'One switchable 8 KiB PRG window at CPU $8000-$9FFF; banks 0-12 are the normal switchable set.',
      },
      fixedPrgRegion: {
        cpuStart: 0xa000,
        cpuEnd: 0xffff,
        cpuStartHex: '$A000',
        cpuEndHex: '$FFFF',
        cpuWindowBytes: 24576,
        banks: fixedBanks,
        bankCount: fixedBanks.length,
        bankGroupBytes: fixedBanks.length * PRG_BANK_SIZE,
        bankRanges: fixedBanks.map((bank) => {
          const cpuStart = 0xa000 + (bank - 13) * PRG_BANK_SIZE;
          const cpuEnd = cpuStart + PRG_BANK_SIZE - 1;
          return {
            bank,
            cpuStart,
            cpuEnd,
            windowHex: `${hexAddress(cpuStart)}-${hexAddress(cpuEnd)}`,
          };
        }),
        note:
          'MMC2 fixed PRG region: CPU $A000-$FFFF (24 KiB) is mapped to the last three 8 KiB PRG banks: ' +
          'bank 13 -> $A000-$BFFF, bank 14 -> $C000-$DFFF, bank 15 -> $E000-$FFFF. ' +
          'Banks 0-12 are the normal switchable set at CPU $8000-$9FFF.',
      },
      switchableBanks,
      fixedBanks,
      perBank: prgBanks.map((entry) => ({
        bank: entry.bank,
        role: entry.role,
        cpuMapping: entry.cpuMapping,
      })),
    },
    prgBanks,
    chrBanks,
    totals: {
      prg: {
        banks: prgBanks.length,
        zeroBytes: prgZeroBytes,
        nonzeroBytes: rom.prg.length - prgZeroBytes,
        trailingZeroBytes: prgTrailingZeroBytes,
        freePaddingBytes: prgFreePaddingBytes,
        heuristicClassCounts,
      },
      chr: {
        banks: chrBanks.length,
        zeroBytes: chrZeroBytes,
        nonzeroBytes: rom.chr.length - chrZeroBytes,
        zeroTiles: chrZeroTiles,
        totalTiles: chrTotalTiles,
        uniqueTilesSumWithinBanks: chrUniqueTiles,
        globalUniqueTiles: globalTiles.size,
      },
    },
  };
}

function pad(value, width, right = false) {
  const text = String(value);
  return right ? text.padEnd(width) : text.padStart(width);
}

/** Format a human-readable summary + compact bank audit tables. */
export function formatSummary(info, audit) {
  const r = info.rom;
  const lines = [];
  lines.push('Mike Tyson\'s Punch-Out!! (NES, Rev 1) — ROM metadata summary');
  lines.push(`Path: ${r.path}`);
  lines.push(
    `File: ${r.fileSize} bytes | ${r.format} | mapper ${r.mapper}` +
    (r.submapper ? ` (submapper ${r.submapper})` : '') +
    ` | mirroring ${r.mirroring} (flags6 bit0=${r.mirroringBit})`,
  );
  lines.push(
    `Header: ${r.headerHex} | console ${r.consoleType} | battery ${r.battery ? 'yes' : 'no'} | ` +
    `trainer ${r.trainer ? 'yes' : 'no'} | four-screen ${r.fourScreen ? 'yes' : 'no'}`,
  );
  lines.push(
    `PRG: ${r.prgSize} bytes = ${r.prgBanks} x ${r.prgBankSize}-byte banks (file offset ${hexOffset(r.prgOffset)})`,
  );
  lines.push(
    `CHR: ${r.chrSize} bytes = ${r.chrBanks} x ${r.chrBankSize}-byte banks (file offset ${hexOffset(r.chrOffset)})`,
  );
  lines.push(`Hashes: SHA-1 ${info.hashes.wholeRom.sha1}`);
  lines.push(`        MD5 ${info.hashes.wholeRom.md5}`);
  lines.push(`        SHA-256 ${info.hashes.wholeRom.sha256}`);
  lines.push(`PRG SHA-256: ${info.hashes.prgSha256}`);
  lines.push(`CHR SHA-256: ${info.hashes.chrSha256}`);
  lines.push(
    `Vectors: NMI ${info.vectors.nmi.hex} | RESET ${info.vectors.reset.hex} | IRQ ${info.vectors.irq.hex}`,
  );
  lines.push(
    `Identity: ${info.identity.matchesExpected ? 'MATCHES frozen Rev 1 identity' : 'DOES NOT match frozen Rev 1 identity'}`,
  );
  lines.push(
    `PRG mapping: switchable banks [${audit.fixedBankMapping.switchableBanks.join(', ')}] at $8000-$9FFF; ` +
    `fixed banks [${audit.fixedBankMapping.fixedBanks.join(', ')}] at $A000-$BFFF/$C000-$DFFF/$E000-$FFFF`,
  );
  lines.push('');
  lines.push('PRG bank audit — HEURISTIC classes only (not disassembly; see prg-bank-audit.json):');
  lines.push(
    `${pad('bank', 4)} ${pad('fileOff', 10)} ${pad('zero', 6)} ${pad('trail0', 7)} ` +
    `${pad('print%', 7)} ${pad('entropy', 7)} ${pad('opcode%', 8)}  HEURISTIC class`,
  );
  for (const b of audit.prgBanks) {
    lines.push(
      `${pad(b.bank, 4)} ${pad(hexOffset(b.fileOffset), 10)} ${pad(b.zeroBytes, 6)} ` +
      `${pad(b.trailingZeroBytes, 7)} ${pad((b.printableAsciiRatio * 100).toFixed(1), 6)}% ` +
      `${pad(b.entropyBitsPerByte.toFixed(3), 7)} ${pad((b.opcodeValidity * 100).toFixed(1), 7)}%  ` +
      `${b.heuristicClass}`,
    );
  }
  lines.push('');
  lines.push('CHR bank audit:');
  lines.push(
    `${pad('bank', 4)} ${pad('fileOff', 10)} ${pad('zero', 6)} ${pad('zeroTiles', 9)} ` +
    `${pad('uniqueTiles', 11)} ${pad('entropy', 7)}`,
  );
  for (const b of audit.chrBanks) {
    lines.push(
      `${pad(b.bank, 4)} ${pad(hexOffset(b.fileOffset), 10)} ${pad(b.zeroBytes, 6)} ` +
      `${pad(b.zeroTiles, 9)} ${pad(b.uniqueTiles, 11)} ${pad(b.entropyBitsPerByte.toFixed(3), 7)}`,
    );
  }
  lines.push('');
  lines.push(
    `Totals: PRG zero/free-padding candidate bytes ${audit.totals.prg.freePaddingBytes}/${audit.source.prgSize}; ` +
    `CHR zeroTiles ${audit.totals.chr.zeroTiles}/${audit.totals.chr.totalTiles}; ` +
    `global unique CHR tiles ${audit.totals.chr.globalUniqueTiles}`,
  );
  lines.push(
    `Heuristic class counts: ` +
    Object.entries(audit.totals.prg.heuristicClassCounts).map(([k, v]) => `${k}=${v}`).join(', '),
  );
  return lines.join('\n') + '\n';
}

function writeJsonFile(filePath, value) {
  const text = JSON.stringify(value, null, 2) + '\n';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Load + verify the ROM, build metadata and bank audit, optionally write JSON.
 * Deterministic: no timestamps or random values are included.
 */
export function runRomInfo({
  romPath = DEFAULT_ROM_PATH,
  outDir = DEFAULT_OUT_DIR,
  verify = true,
  allowAnyRom = false,
  write = true,
} = {}) {
  validateRomFile(romPath);
  const rom = loadRom(romPath, { verify, allowAnyRom });
  const info = buildRomInfo(rom);
  const audit = buildBankAudit(rom);
  const summaryText = formatSummary(info, audit);
  const files = {
    infoPath: path.join(outDir, INFO_FILE_NAME),
    auditPath: path.join(outDir, AUDIT_FILE_NAME),
  };
  if (write) {
    files.infoBytes = writeJsonFile(files.infoPath, info);
    files.auditBytes = writeJsonFile(files.auditPath, audit);
  }
  return { info, audit, files, summaryText };
}

function usageText() {
  return [
    'Usage: node tools/punchout/rom-info.mjs [options]',
    '',
    'Options:',
    '  --rom <path>   Path to the Punch-Out NES ROM (default: shared DEFAULT_ROM_PATH / PUNCHOUT_ROM)',
    '  --out <dir>    Output directory for JSON reports (default: punchout-assets/analysis)',
    '  --no-verify    Skip frozen ROM identity verification (for synthetic/other ROM inspection)',
    '  -h, --help     Show this help',
    '',
  ].join('\n');
}

function parseArgs(argv) {
  const options = {
    romPath: DEFAULT_ROM_PATH,
    outDir: DEFAULT_OUT_DIR,
    verify: true,
    allowAnyRom: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--rom') {
      const value = argv[++i];
      if (!value) throw new Error('--rom requires a path argument');
      options.romPath = value;
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out requires a directory argument');
      options.outDir = path.resolve(value);
    } else if (arg === '--no-verify') {
      options.verify = false;
      options.allowAnyRom = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown argument "${arg}" (try --help)`);
    }
  }
  return options;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(usageText());
      return;
    }
    const result = runRomInfo(options);
    process.stdout.write(result.summaryText);
    process.stdout.write(`Wrote ${result.files.infoPath} (${result.files.infoBytes} bytes)\n`);
    process.stdout.write(`Wrote ${result.files.auditPath} (${result.files.auditBytes} bytes)\n`);
  } catch (error) {
    process.stderr.write(`rom-info: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (isMainModule()) main();

export default {
  INFO_SCHEMA,
  AUDIT_SCHEMA,
  DEFAULT_OUT_DIR,
  INFO_FILE_NAME,
  AUDIT_FILE_NAME,
  OFFICIAL_6502_OPCODE_VALUES,
  HEURISTIC_LABELS,
  HEURISTIC_THRESHOLDS,
  HEURISTIC_DISCLAIMER,
  validateRomBuffer,
  validateRomFile,
  buildRomInfo,
  classifyPrgBankMetrics,
  analyzePrgBank,
  analyzeChrBank,
  buildBankAudit,
  formatSummary,
  runRomInfo,
};
