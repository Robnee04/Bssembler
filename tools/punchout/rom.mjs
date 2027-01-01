// Shared iNES / NES 2.0 loader for the Punch-Out NES -> Bssembler port.
//
// Source ROM (user-supplied, never committed):
//   J:/thesloppening/Mike tyson punchout/Mike Tyson's Punch-Out!! (Japan, USA) (En) (Rev 1).nes
//
// This module is intentionally small and dependency-free. All Punch-Out
// tooling (bank audit, CHR extraction, disassembler, reference NES harness)
// imports it so header parsing, hashing and bank slicing stay identical.

import fs from 'node:fs';
import crypto from 'node:crypto';

export const DEFAULT_ROM_PATH =
  process.env.PUNCHOUT_ROM ||
  "J:/thesloppening/Mike tyson punchout/Mike Tyson's Punch-Out!! (Japan, USA) (En) (Rev 1).nes";

export const ROM_IDENTITY = Object.freeze({
  fileName: "Mike Tyson's Punch-Out!! (Japan, USA) (En) (Rev 1).nes",
  fileSize: 262160,
  headerBytes: 16,
  prgSize: 131072,
  chrSize: 131072,
  prgBanks: 16,
  chrBanks: 32,
  prgBankSize: 8192,
  chrBankSize: 4096,
  mapper: 9,
  sha1: '61c3a89eef9dd09790d22a897ae876ceeec944a3',
  md5: '2e3d646eecbcdb6e7da3d0a6edfb325b',
  sha256: 'e1e7ea03309e370240e90ad80815b484e1c537107d8620e2479f8169cf237c8f',
});

const NES_MAGIC = Buffer.from([0x4e, 0x45, 0x53, 0x1a]);

/**
 * Parse an iNES / NES 2.0 header buffer.
 * Returns raw header fields plus byte offsets/lengths of PRG and CHR ROM.
 */
export function parseIesHeader(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('parseIesHeader expects a Buffer');
  if (buffer.length < 16) throw new Error(`ROM too short for iNES header: ${buffer.length} bytes`);
  if (!buffer.subarray(0, 4).equals(NES_MAGIC)) {
    throw new Error(`Not an iNES ROM (bad magic ${buffer.subarray(0, 4).toString('hex')})`);
  }
  const flags6 = buffer[6];
  const flags7 = buffer[7];
  const flags8 = buffer[8];
  const flags9 = buffer[9];
  const flags10 = buffer[10];
  const nes2 = (flags7 & 0x0c) === 0x08;
  const trainer = (flags6 & 0x04) !== 0;
  const prgUnits = buffer[4];
  const chrUnits = buffer[5];
  const mapper = (flags7 & 0xf0) | (flags6 >> 4);
  const trainerOffset = 16;
  const trainerSize = trainer ? 512 : 0;
  const prgOffset = trainerOffset + trainerSize;
  const prgSize = prgUnits * 16384;
  const chrOffset = prgOffset + prgSize;
  const chrSize = chrUnits * 8192;
  const fileSizeFromHeader = chrOffset + chrSize;
  const mirroringBit = flags6 & 0x01;
  return {
    format: nes2 ? 'NES 2.0' : 'iNES',
    nes2,
    mapper,
    submapper: nes2 ? (flags8 & 0x0f) : 0,
    flags6,
    flags7,
    flags8,
    flags9,
    flags10,
    mirroringBit,
    mirroring: mirroringBit === 0 ? 'horizontal' : 'vertical',
    battery: (flags6 & 0x02) !== 0,
    trainer,
    fourScreen: (flags6 & 0x08) !== 0,
    prgUnits,
    chrUnits,
    prgRomSize: prgSize,
    chrRomSize: chrSize,
    prgRamSize: flags8 * 8192,
    prgNvramSize: (nes2 ? (flags10 & 0x0f) : 0) * 8192,
    chrRamSize: 0,
    consoleType: (flags7 & 0x03) === 0 ? 'NES/Famicom' : 'other',
    trainerOffset,
    prgOffset,
    chrOffset,
    fileSizeFromHeader,
  };
}

function hashBuffer(algorithm, buffer) {
  return crypto.createHash(algorithm).update(buffer).digest('hex');
}

/**
 * Load and parse a Punch-Out ROM. By default verifies the frozen Rev 1
 * identity (size + SHA-1/MD5/SHA-256 + mapper + bank counts) and throws on
 * any mismatch so tools never silently run against a different ROM.
 */
export function loadRom(romPath = DEFAULT_ROM_PATH, { verify = true, allowAnyRom = false } = {}) {
  const resolvedPath = romPath;
  let fileBytes;
  try {
    fileBytes = fs.readFileSync(resolvedPath);
  } catch (error) {
    throw new Error(`Could not read Punch-Out ROM at "${resolvedPath}": ${error.message}`);
  }
  const header = parseIesHeader(fileBytes);
  const prg = fileBytes.subarray(header.prgOffset, header.prgOffset + header.prgRomSize);
  const chr = fileBytes.subarray(header.chrOffset, header.chrOffset + header.chrRomSize);
  const rom = {
    path: resolvedPath,
    bytes: fileBytes,
    header,
    prg,
    chr,
    sha1: hashBuffer('sha1', fileBytes),
    md5: hashBuffer('md5', fileBytes),
    sha256: hashBuffer('sha256', fileBytes),
    prgSha256: hashBuffer('sha256', prg),
    chrSha256: hashBuffer('sha256', chr),
    prgBankSize: ROM_IDENTITY.prgBankSize,
    chrBankSize: ROM_IDENTITY.chrBankSize,
    prgBanks: [],
    chrBanks: [],
  };
  for (let i = 0; i < rom.prg.length; i += ROM_IDENTITY.prgBankSize) {
    rom.prgBanks.push(rom.prg.subarray(i, i + ROM_IDENTITY.prgBankSize));
  }
  for (let i = 0; i < rom.chr.length; i += ROM_IDENTITY.chrBankSize) {
    rom.chrBanks.push(rom.chr.subarray(i, i + ROM_IDENTITY.chrBankSize));
  }
  rom.info = describeRom(rom);
  if (verify && !allowAnyRom) verifyRomIdentity(rom);
  return rom;
}

/** Return plain serializable facts about a loaded ROM. */
export function describeRom(rom) {
  return {
    path: rom.path,
    fileSize: rom.bytes.length,
    format: rom.header.format,
    mapper: rom.header.mapper,
    mirroring: rom.header.mirroring,
    battery: rom.header.battery,
    prgSize: rom.prg.length,
    chrSize: rom.chr.length,
    prgBanks: rom.prgBanks.length,
    chrBanks: rom.chrBanks.length,
    prgSha256: rom.prgSha256,
    chrSha256: rom.chrSha256,
    sha1: rom.sha1,
    md5: rom.md5,
    sha256: rom.sha256,
    vectors: {
      nmi: readLe16(rom.prg, rom.prg.length - 6),
      reset: readLe16(rom.prg, rom.prg.length - 4),
      irq: readLe16(rom.prg, rom.prg.length - 2),
    },
  };
}

/** Throw unless the loaded ROM matches the frozen Rev 1 identity. */
export function verifyRomIdentity(rom) {
  const issues = [];
  if (rom.bytes.length !== ROM_IDENTITY.fileSize) {
    issues.push(`file size ${rom.bytes.length} != ${ROM_IDENTITY.fileSize}`);
  }
  if (rom.header.mapper !== ROM_IDENTITY.mapper) {
    issues.push(`mapper ${rom.header.mapper} != ${ROM_IDENTITY.mapper}`);
  }
  if (rom.prgBanks.length !== ROM_IDENTITY.prgBanks) {
    issues.push(`PRG bank count ${rom.prgBanks.length} != ${ROM_IDENTITY.prgBanks}`);
  }
  if (rom.chrBanks.length !== ROM_IDENTITY.chrBanks) {
    issues.push(`CHR bank count ${rom.chrBanks.length} != ${ROM_IDENTITY.chrBanks}`);
  }
  if (rom.sha1 !== ROM_IDENTITY.sha1) issues.push(`SHA-1 ${rom.sha1} != ${ROM_IDENTITY.sha1}`);
  if (rom.md5 !== ROM_IDENTITY.md5) issues.push(`MD5 ${rom.md5} != ${ROM_IDENTITY.md5}`);
  if (rom.sha256 !== ROM_IDENTITY.sha256) issues.push(`SHA-256 ${rom.sha256} != ${ROM_IDENTITY.sha256}`);
  if (issues.length) {
    throw new Error(`Punch-Out ROM identity check failed (${rom.path}): ${issues.join('; ')}`);
  }
  return true;
}

/** Read a little-endian 16-bit word from a buffer at offset. */
export function readLe16(buffer, offset) {
  return (buffer[offset] | (buffer[offset + 1] << 8)) & 0xffff;
}

/** Convert a CPU address in one of the fixed/switchable PRG windows to a file offset in the 128 KiB PRG.
 *
 * MMC2 PRG layout: CPU $8000-$9FFF is one switchable 8 KiB bank (banks 0-12
 * are the normal switchable set; the register's low 4 bits can select any of
 * the 16 banks). CPU $A000-$FFFF is fixed to the LAST THREE 8 KiB banks:
 * bank 13 -> $A000-$BFFF, bank 14 -> $C000-$DFFF, bank 15 -> $E000-$FFFF.
 */
export function cpuAddressToPrgOffset(address, switchableBank = 0) {
  if (address >= 0x8000 && address <= 0x9fff) {
    return (switchableBank & 0x0f) * 8192 + (address - 0x8000);
  }
  if (address >= 0xa000 && address <= 0xffff) {
    return (13 * 8192) + (address - 0xa000);
  }
  throw new RangeError(`CPU address $${address.toString(16)} is not in PRG ROM space`);
}

/** Convert an absolute ROM file offset to a CPU address, with switchable bank context. */
export function fileOffsetToCpuAddress(fileOffset, prgOffset = 16) {
  const prgOffsetInRom = fileOffset - prgOffset;
  if (prgOffsetInRom < 0 || prgOffsetInRom >= 131072) {
    throw new RangeError(`File offset ${fileOffset} is outside PRG ROM`);
  }
  const bank = Math.floor(prgOffsetInRom / 8192);
  const within = prgOffsetInRom % 8192;
  if (bank >= 13) return 0xa000 + (bank - 13) * 8192 + within;
  return 0x8000 + within;
}

export default { DEFAULT_ROM_PATH, ROM_IDENTITY, parseIesHeader, loadRom, verifyRomIdentity, describeRom, readLe16, cpuAddressToPrgOffset, fileOffsetToCpuAddress };
