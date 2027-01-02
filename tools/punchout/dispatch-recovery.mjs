#!/usr/bin/env node
// Static recovery of Punch-Out NES Rev 1 computed-dispatch regions.
//
// Recognizes the three identical 29-byte dispatcher routines in the frozen
// ROM ($860F in bank 11, $9134 in bank 7, $AED4 in the fixed window), decodes
// the inline little-endian pointer tables that follow every `JSR dispatcher`
// site, excludes those tables from code, and recursively disassembles the
// recovered targets (plus verified entry points and cross-bank direct edges).
//
// Library + CLI, Node built-ins only. Deterministic outputs (2-space JSON +
// LF, LF listings, no timestamps). Generated outputs belong under the
// git-ignored punchout-assets/analysis/dispatch/ directory by default.
//
// Usage: node tools/punchout/dispatch-recovery.mjs [options]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom, DEFAULT_ROM_PATH } from './rom.mjs';
import {
  decodeInstruction,
  disassembleRecursive,
  makeBufferReader,
  formatInstruction,
  hex2,
  hex4,
} from './disasm6502.mjs';

export const TOOL_NAME = 'punchout-dispatch-recovery';
export const TOOL_VERSION = 1;
export const SCHEMA = 'punchout-dispatch-recovery/1';
export const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'punchout-assets', 'analysis', 'dispatch');
export const PRG_BANK_SIZE = 8192;
export const PRG_BANK_COUNT = 16;
export const FIXED_WINDOW_START = 0xa000;
export const FIXED_WINDOW_END = 0xffff;
export const SWITCHABLE_WINDOW_START = 0x8000;
export const SWITCHABLE_WINDOW_END = 0x9fff;

// Exact 29-byte dispatcher routine (position independent):
//   STY $04C9            save caller Y
//   ASL A / TAY          Y = 2 * A
//   PLA / STA $EE        pull low byte of JSR return address
//   PLA / STA $EF        pull high byte of JSR return address
//   INY / LDA ($EE),Y    low byte of inline table entry
//   PHA / INY / LDA ($EE),Y  high byte of inline table entry
//   STA $EF / PLA / STA $EE  pointer -> $EE/$EF
//   LDY $04C9            restore Y
//   JMP ($00EE)          jump to target (tail dispatch; target RTS returns to
//                        the caller of the routine that contained the JSR)
export const DISPATCHER_SIGNATURE = Object.freeze([
  0x8c, 0xc9, 0x04, 0x0a, 0xa8, 0x68, 0x85, 0xee, 0x68, 0x85, 0xef, 0xc8, 0xb1, 0xee, 0x48,
  0xc8, 0xb1, 0xee, 0x85, 0xef, 0x68, 0x85, 0xee, 0xac, 0xc9, 0x04, 0x6c, 0xee, 0x00,
]);
export const DISPATCHER_LENGTH = DISPATCHER_SIGNATURE.length;

export const DISPATCHER_SEMANTICS = Object.freeze({
  callingForm: 'JSR <dispatcher>; inline table immediately follows the 3-byte JSR instruction',
  stackEffect:
    'PLA x2 removes the JSR return address (jsrAddress+2) from the stack; tail JMP means the dispatched routine RTS returns directly to the caller of the routine containing the JSR',
  tableEncoding: 'array of little-endian 16-bit absolute CPU addresses; index A selects entry A; 0x0000 entries are unused placeholders',
  tableBase: 'jsrAddress + 3 (return address + 1)',
  indexScaling: 'A is shifted left once (Y = 2*A); low byte read at tableBase + 2*A, high byte at tableBase + 2*A + 1',
  targetJump: 'JMP ($00EE) via zero page $EE/$EF',
  savedRegisters: 'Y saved/restored through $04C9; X untouched; A remains the table index on entry to the target',
});

export const SELECTOR_BANKS = Object.freeze({
  0xaa38: 6,
  0xaa3c: 7,
  0xaa40: 8,
  0xaa44: 11,
  0xaa50: 6,
  0xaa54: 7,
  0xaa58: 8,
  0xaa5c: 9,
  0xaa60: 10,
  0xaa64: 12,
});
export const UNSUPPORTED_SELECTORS = Object.freeze([0xaa48, 0xaa6a]); // dynamic $02 / restore $0E

export const BANK7_SLOT_COUNT = 31;
export const BANK11_SLOT_COUNT = 4;
export const JMP_SLOTS_PER_ENTRY = 3;

// Static data embedded inside code that is not an inline dispatch table but is
// directly indexed by recovered instructions. Verified from the recovered
// instructions at $B2F2 (LDA $B393,Y; 11 bytes) and $B298 (LDA $B39E,Y; 5 bytes).
export const KNOWN_EMBEDDED_DATA_RANGES = Object.freeze([
  Object.freeze({
    regionId: 'fixed',
    start: 0xb393,
    end: 0xb3a2,
    kind: 'embedded-data-table',
    reason: 'indexed by LDA $B393,Y (11 bytes) and LDA $B39E,Y (5 bytes) in recovered bank-13 code',
  }),
]);

export const USAGE = `Usage: node tools/punchout/dispatch-recovery.mjs [options]

Statically recover Punch-Out NES Rev 1 computed-dispatch inline tables and
recursively disassemble recovered targets/entry points.

Options:
  --rom PATH     Input ROM path (default: PUNCHOUT_ROM env or frozen Rev 1 path)
  --out DIR      Output directory (default: punchout-assets/analysis/dispatch)
  --bank N       Limit output to PRG bank N (0-15); writes bank-NN-report.json
                 and bank-NN-recovered.asm under --out
  --json         Print the recovery report (or selected-bank report) as JSON
                 to stdout instead of the human summary
  --help, -h     Show this help and exit

Default outputs (under OUT):
  report.json                    Machine-readable recovery report
  fixed-bank-recovered.asm       Dispatch-aware recovered fixed-window listing
  bank-06..bank-15-recovered.asm Per-bank recovered/verified listings
`;

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

function fail(message) {
  process.stderr.write(`${TOOL_NAME}: ${message}\n`);
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => hex2(b)).join(' ');
}

function round2(value) {
  return Number(value.toFixed(2));
}

function bankRegionId(bank) {
  return `bank-${String(bank).padStart(2, '0')}`;
}

function addressInRanges(address, ranges) {
  for (const range of ranges) {
    if (address >= range.start && address <= range.end) return range;
  }
  return null;
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Dispatcher signature detection
// ---------------------------------------------------------------------------

/** Return byte offsets of the exact dispatcher signature inside a buffer. */
export function findSignatureOffsets(buffer, signature = DISPATCHER_SIGNATURE) {
  if (!buffer || typeof buffer.length !== 'number') return [];
  if (signature.length === 0 || buffer.length < signature.length) return [];
  const offsets = [];
  for (let i = 0; i <= buffer.length - signature.length; i++) {
    let match = true;
    for (let j = 0; j < signature.length; j++) {
      if ((buffer[i + j] & 0xff) !== (signature[j] & 0xff)) {
        match = false;
        break;
      }
    }
    if (match) offsets.push(i);
  }
  return offsets;
}

/** Find dispatcher routine copies in a loaded ROM, mapped to CPU addresses. */
export function findDispatcherCopies(rom) {
  const copies = [];
  for (let bank = 0; bank < PRG_BANK_COUNT; bank++) {
    const buf = rom.prgBanks[bank];
    if (!buf) continue;
    const base = bank >= 13 ? 0xa000 + (bank - 13) * PRG_BANK_SIZE : 0x8000;
    for (const offset of findSignatureOffsets(buf)) {
      copies.push({
        bank,
        address: base + offset,
        bankOffset: offset,
        codeLength: DISPATCHER_LENGTH,
        bytesHex: bytesToHex(DISPATCHER_SIGNATURE),
      });
    }
  }
  copies.sort((a, b) => a.address - b.address || a.bank - b.bank);
  return copies;
}

// ---------------------------------------------------------------------------
// Inline dispatch table decoding
// ---------------------------------------------------------------------------

/**
 * Decode an inline pointer table starting at `tableBuffer[0]` whose CPU address
 * is `tableBaseAddress`. Entries are 16-bit little-endian absolute addresses
 * within [windowStart, windowEnd]; 0x0000 is recorded as an unused placeholder.
 * Scanning stops at the first word outside the target window (or buffer end).
 */
export function decodeInlineTable(
  tableBuffer,
  tableBaseAddress,
  windowStart,
  windowEnd,
  { maxEntries = 64 } = {},
) {
  const entries = [];
  let stop = null;
  for (let i = 0; i < maxEntries; i++) {
    const offset = i * 2;
    if (offset + 1 >= tableBuffer.length) {
      stop = {
        entryIndex: i,
        address: tableBaseAddress + offset,
        reason: 'end of buffer before next complete little-endian entry',
      };
      break;
    }
    const raw = [tableBuffer[offset] & 0xff, tableBuffer[offset + 1] & 0xff];
    const value = raw[0] | (raw[1] << 8);
    const address = tableBaseAddress + offset;
    if (value === 0) {
      entries.push({
        index: i,
        address,
        rawBytes: raw,
        value: 0,
        target: null,
        status: 'null-entry',
        reason: 'null pointer $0000 (unused/placeholder slot)',
      });
      continue;
    }
    if (value < windowStart || value > windowEnd) {
      stop = {
        entryIndex: i,
        address,
        rawBytes: raw,
        value,
        reason:
          `word $${hex4(value)} at $${hex4(address)} is outside target window ` +
          `$${hex4(windowStart)}-$${hex4(windowEnd)}`,
      };
      break;
    }
    entries.push({
      index: i,
      address,
      rawBytes: raw,
      value,
      target: value,
      status: 'resolved',
      reason: null,
    });
  }
  // Trailing null slots are not part of the structural table; interior nulls are.
  while (entries.length && entries[entries.length - 1].status === 'null-entry') {
    entries.pop();
  }
  const tableEnd = tableBaseAddress + entries.length * 2;
  const byteLength = entries.length * 2;
  const tableBytes = tableBuffer.subarray(0, byteLength);
  const targetEntries = entries.filter((entry) => entry.status === 'resolved');
  return {
    entries,
    tableEnd,
    byteLength,
    entryCount: entries.length,
    targetCount: targetEntries.length,
    nullEntryCount: entries.length - targetEntries.length,
    entry0EqualsEnd:
      entries.length > 0 &&
      entries[0].status === 'resolved' &&
      entries[0].target === tableEnd,
    stop,
    tableBytesHex: bytesToHex(tableBytes),
  };
}

// ---------------------------------------------------------------------------
// Regions, call sites, JMP tables
// ---------------------------------------------------------------------------

export function buildRegions(rom) {
  const regions = [
    {
      id: 'fixed',
      label: 'fixed PRG window $A000-$FFFF (MMC2 banks 13-15)',
      kind: 'fixed',
      banks: [13, 14, 15],
      buf: rom.prg.subarray(13 * PRG_BANK_SIZE, 16 * PRG_BANK_SIZE),
      windowStart: 0xa000,
      windowEnd: 0xffff,
    },
  ];
  for (let bank = 0; bank <= 12; bank++) {
    regions.push({
      id: bankRegionId(bank),
      label: `PRG bank ${String(bank).padStart(2, '0')} ($8000-$9FFF switchable window)`,
      kind: 'bank',
      banks: [bank],
      buf: rom.prgBanks[bank],
      windowStart: 0x8000,
      windowEnd: 0x9fff,
    });
  }
  return regions;
}

function regionBankAtAddress(region, address) {
  if (region.kind === 'fixed') {
    return 13 + Math.floor((address - 0xa000) / PRG_BANK_SIZE);
  }
  return region.banks[0];
}

/** Recognize all `JSR <dispatcher>` call sites and their inline tables. */
export function findDispatchCallSites(regions, copies) {
  const sites = [];
  const rejected = [];
  for (const region of regions) {
    const dispatchersHere = copies.filter((copy) => region.banks.includes(copy.bank));
    for (const dispatcher of dispatchersHere) {
      const lo = dispatcher.address & 0xff;
      const hi = (dispatcher.address >> 8) & 0xff;
      const pattern = [0x20, lo, hi];
      for (let offset = 0; offset + 2 < region.buf.length; offset++) {
        if (
          (region.buf[offset] & 0xff) !== pattern[0] ||
          (region.buf[offset + 1] & 0xff) !== pattern[1] ||
          (region.buf[offset + 2] & 0xff) !== pattern[2]
        ) {
          continue;
        }
        const jsrAddress = region.windowStart + offset;
        const tableBase = jsrAddress + 3;
        const tableBuffer = region.buf.subarray(offset + 3);
        const decoded = decodeInlineTable(
          tableBuffer,
          tableBase,
          region.windowStart,
          region.windowEnd,
        );
        if (decoded.targetCount === 0) {
          rejected.push({
            regionId: region.id,
            bank: regionBankAtAddress(region, jsrAddress),
            jsrAddress,
            dispatcherAddress: dispatcher.address,
            tableBase,
            reason: 'no valid inline pointer entries recognized after JSR',
          });
          continue;
        }
        sites.push({
          regionId: region.id,
          bank: regionBankAtAddress(region, jsrAddress),
          dispatcherAddress: dispatcher.address,
          jsrAddress,
          tableBase,
          tableEnd: decoded.tableEnd,
          byteLength: decoded.byteLength,
          entryCount: decoded.entryCount,
          targetCount: decoded.targetCount,
          nullEntryCount: decoded.nullEntryCount,
          entry0EqualsEnd: decoded.entry0EqualsEnd,
          entries: decoded.entries,
          stop: decoded.stop,
          tableBytesHex: decoded.tableBytesHex,
        });
      }
    }
  }
  sites.sort((a, b) => a.jsrAddress - b.jsrAddress || compareStrings(a.regionId, b.regionId));
  rejected.sort((a, b) => a.jsrAddress - b.jsrAddress);
  return { sites, rejected };
}

function readFixedByte(rom, address) {
  const offset = 13 * PRG_BANK_SIZE + (address - 0xa000);
  if (offset < 13 * PRG_BANK_SIZE || offset >= 16 * PRG_BANK_SIZE) return null;
  return rom.prg[offset];
}

/** Decode the bank-7 31-slot and bank-11 4-slot 3-byte JMP dispatch tables. */
export function buildJmpDispatchTables(rom) {
  const tables = {};

  // Bank 7: 31 x 3-byte slots at $8000-$805C; slot 8 ($8018) is 00 00 00.
  {
    const buf = rom.prgBanks[7];
    const slots = [];
    for (let k = 0; k < BANK7_SLOT_COUNT; k++) {
      const address = 0x8000 + k * JMP_SLOTS_PER_ENTRY;
      const raw = [buf[k * 3], buf[k * 3 + 1], buf[k * 3 + 2]];
      const opcode = raw[0];
      const target = raw[1] | (raw[2] << 8);
      if (opcode === 0x4c) {
        const slot = {
          slotIndex: k,
          address,
          rawBytes: raw,
          opcode,
          status: 'resolved',
          target,
          resolvedTarget: target,
          trampoline: null,
          reason: null,
        };
        if (target >= 0xa000 && target <= 0xffff) {
          const tOp = readFixedByte(rom, target);
          const tLo = readFixedByte(rom, target + 1);
          const tHi = readFixedByte(rom, target + 2);
          if (tOp === 0x4c && tLo !== null && tHi !== null) {
            const finalTarget = tLo | (tHi << 8);
            const validFinal = finalTarget >= 0xa000 && finalTarget <= 0xffff;
            slot.trampoline = {
              address: target,
              bytesHex: bytesToHex([tOp, tLo, tHi]),
              target: finalTarget,
              valid: validFinal && finalTarget !== target,
            };
            slot.resolvedTarget = validFinal ? finalTarget : null;
            if (!validFinal) {
              slot.status = 'unresolved';
              slot.reason = `fixed trampoline at $${hex4(target)} targets invalid address $${hex4(finalTarget)}`;
            }
          } else {
            slot.status = 'unresolved';
            slot.resolvedTarget = null;
            slot.reason = `slot target $${hex4(target)} is outside bank 7 but is not a fixed JMP trampoline`;
          }
        } else if (target < 0x8000 || target > 0x9fff) {
          slot.status = 'unresolved';
          slot.resolvedTarget = null;
          slot.reason = `slot target $${hex4(target)} is outside bank 7 window and fixed window`;
        }
        slots.push(slot);
      } else if (opcode === 0x00 && raw[1] === 0x00 && raw[2] === 0x00) {
        slots.push({
          slotIndex: k,
          address,
          rawBytes: raw,
          opcode,
          status: 'unused',
          target: null,
          resolvedTarget: null,
          trampoline: null,
          reason: 'zero-filled slot (00 00 00); intentionally unused',
        });
      } else {
        slots.push({
          slotIndex: k,
          address,
          rawBytes: raw,
          opcode,
          status: 'unresolved',
          target,
          resolvedTarget: null,
          trampoline: null,
          reason: `unexpected slot opcode $${hex2(opcode)} (expected JMP $4C or 00 00 00)`,
        });
      }
    }
    const jmpSlots = slots.filter((s) => s.status === 'resolved');
    const unusedSlots = slots.filter((s) => s.status === 'unused');
    const unresolvedSlots = slots.filter((s) => s.status === 'unresolved');
    tables['bank-07'] = {
      bank: 7,
      base: 0x8000,
      slotCount: BANK7_SLOT_COUNT,
      slotBytes: JMP_SLOTS_PER_ENTRY,
      tableStart: 0x8000,
      tableEnd: 0x8000 + BANK7_SLOT_COUNT * JMP_SLOTS_PER_ENTRY - 1,
      slots,
      summary: {
        slotCount: slots.length,
        jmpSlotCount: jmpSlots.length,
        unusedSlotCount: unusedSlots.length,
        unresolvedSlotCount: unresolvedSlots.length,
        resolvedOrUnusedCount: slots.length - unresolvedSlots.length,
        uniqueResolvedTargetCount: new Set(
          jmpSlots.map((s) => s.resolvedTarget).filter((v) => v !== null),
        ).size,
        fullyResolved: unresolvedSlots.length === 0 && slots.length === BANK7_SLOT_COUNT,
      },
    };
  }

  // Bank 11: 4 x 3-byte slots at $8000-$800B.
  {
    const buf = rom.prgBanks[11];
    const slots = [];
    for (let k = 0; k < BANK11_SLOT_COUNT; k++) {
      const address = 0x8000 + k * JMP_SLOTS_PER_ENTRY;
      const raw = [buf[k * 3], buf[k * 3 + 1], buf[k * 3 + 2]];
      const opcode = raw[0];
      const target = raw[1] | (raw[2] << 8);
      if (opcode === 0x4c && target >= 0x8000 && target <= 0x9fff) {
        slots.push({
          slotIndex: k,
          address,
          rawBytes: raw,
          opcode,
          status: 'resolved',
          target,
          resolvedTarget: target,
          trampoline: null,
          reason: null,
        });
      } else {
        slots.push({
          slotIndex: k,
          address,
          rawBytes: raw,
          opcode,
          status: 'unresolved',
          target,
          resolvedTarget: null,
          trampoline: null,
          reason: `expected JMP to $8000-$9FFF, got opcode $${hex2(opcode)} target $${hex4(target)}`,
        });
      }
    }
    const unresolved = slots.filter((s) => s.status !== 'resolved');
    tables['bank-11'] = {
      bank: 11,
      base: 0x8000,
      slotCount: BANK11_SLOT_COUNT,
      slotBytes: JMP_SLOTS_PER_ENTRY,
      tableStart: 0x8000,
      tableEnd: 0x8000 + BANK11_SLOT_COUNT * JMP_SLOTS_PER_ENTRY - 1,
      slots,
      summary: {
        slotCount: slots.length,
        jmpSlotCount: slots.length - unresolved.length,
        unusedSlotCount: 0,
        unresolvedSlotCount: unresolved.length,
        resolvedOrUnusedCount: slots.length - unresolved.length,
        uniqueResolvedTargetCount: new Set(slots.map((s) => s.resolvedTarget)).size,
        fullyResolved: unresolved.length === 0,
      },
    };
  }

  return tables;
}

// ---------------------------------------------------------------------------
// Dispatch-aware recursive traversal
// ---------------------------------------------------------------------------

/**
 * Recursively disassemble a region starting from `entries`.
 * - Inline dispatch tables are excluded from code (data ranges).
 * - A JSR to a recognized dispatcher routine is a tail dispatch: the
 *   dispatcher itself is decoded, but flow does NOT fall through into the
 *   inline table bytes. Table targets are supplied as entries by the caller.
 * - JMP stub tables are data ranges; direct branch/call targets into a stub
 *   address are resolved through the stub's final target.
 */
export function traverseRegion(
  region,
  {
    entries,
    dispatchSites,
    dispatcherCopies,
    jmpTable = null,
    extraDataRanges = [],
    jsrDepth = 8,
    maxInstructions = 500000,
  },
) {
  const buf = region.buf;
  const ws = region.windowStart;
  const we = region.windowEnd;
  const size = we - ws + 1;
  const dataRanges = [];
  for (const site of dispatchSites) {
    dataRanges.push({
      start: site.tableBase,
      end: site.tableEnd - 1,
      kind: 'dispatch-inline-table',
      siteAddress: site.jsrAddress,
      dispatcherAddress: site.dispatcherAddress,
      entryCount: site.entryCount,
    });
  }
  if (jmpTable) {
    dataRanges.push({
      start: jmpTable.tableStart,
      end: jmpTable.tableEnd,
      kind: 'jmp-dispatch-table',
      bank: jmpTable.bank,
      slotCount: jmpTable.slotCount,
    });
  }
  for (const extra of extraDataRanges) {
    dataRanges.push({ kind: 'embedded-data-table', ...extra });
  }
  dataRanges.sort((a, b) => a.start - b.start || a.end - b.end);
  // Assert disjoint data ranges so coverage cannot be double-counted.
  for (let i = 1; i < dataRanges.length; i++) {
    if (dataRanges[i].start <= dataRanges[i - 1].end) {
      throw new Error(
        `Overlapping data ranges in ${region.id}: ` +
          `$${hex4(dataRanges[i - 1].start)}-$${hex4(dataRanges[i - 1].end)} and ` +
          `$${hex4(dataRanges[i].start)}-$${hex4(dataRanges[i].end)}`,
      );
    }
  }
  const inData = (address) => addressInRanges(address, dataRanges) !== null;
  const dispatcherSet = new Set(
    dispatcherCopies.filter((copy) => region.banks.includes(copy.bank)).map((copy) => copy.address),
  );
  const slotMap = new Map();
  if (jmpTable) {
    for (const slot of jmpTable.slots) {
      if (slot.status === 'resolved' || slot.status === 'unused') slotMap.set(slot.address, slot);
    }
  }
  const resolveSlotAddress = (address) => {
    let current = address;
    const seen = new Set();
    while (slotMap.has(current)) {
      if (seen.has(current)) return null;
      seen.add(current);
      const slot = slotMap.get(current);
      if (slot.status !== 'resolved' || slot.resolvedTarget === null) return null;
      current = slot.resolvedTarget;
    }
    return current;
  };

  const owner = new Int32Array(size).fill(-1);
  for (const range of dataRanges) {
    for (let a = range.start; a <= range.end; a++) {
      const index = a - ws;
      if (index >= 0 && index < size) owner[index] = -2;
    }
  }

  const instructionsByAddress = new Map();
  const xrefs = [];
  const xrefSeen = new Set();
  const conflicts = [];
  const conflictSeen = new Set();
  const queue = [];
  const queued = new Set();
  let head = 0;
  let limitReached = false;

  const addXref = (xref) => {
    const key = `${xref.from}:${xref.to}:${xref.type}:${xref.mnemonic}`;
    if (xrefSeen.has(key)) return;
    xrefSeen.add(key);
    xrefs.push(xref);
  };

  const enqueue = (rawAddress, depth) => {
    if (!Number.isInteger(rawAddress)) return;
    let address = rawAddress & 0xffff;
    if (slotMap.has(address)) {
      const resolved = resolveSlotAddress(address);
      if (resolved === null) return;
      address = resolved;
    }
    if (address < ws || address > we) return;
    if (inData(address)) return;
    if (instructionsByAddress.has(address) || queued.has(address)) return;
    queued.add(address);
    queue.push({ address, depth });
  };

  for (const entry of entries) enqueue(entry, 0);

  while (head < queue.length) {
    if (instructionsByAddress.size >= maxInstructions) {
      limitReached = true;
      break;
    }
    const { address, depth } = queue[head++];
    if (instructionsByAddress.has(address)) continue;
    if (address < ws || address > we || inData(address)) continue;
    const bytes = [];
    for (let i = 0; i < 3; i++) {
      const value = buf[address + i - ws];
      if (value === undefined) break;
      bytes.push(value & 0xff);
    }
    if (!bytes.length) continue;
    const insn = decodeInstruction(bytes, 0, address);
    let existingOwner = -1;
    for (let i = 0; i < insn.length; i++) {
      const index = address + i - ws;
      if (index < 0 || index >= size) {
        existingOwner = -3;
        break;
      }
      if (owner[index] !== -1) {
        existingOwner = owner[index];
        break;
      }
    }
    if (existingOwner !== -1) {
      const key = `${address}:${existingOwner}`;
      if (!conflictSeen.has(key)) {
        conflictSeen.add(key);
        conflicts.push({ address, existingStart: existingOwner });
      }
      continue;
    }
    for (let i = 0; i < insn.length; i++) owner[address + i - ws] = address;
    instructionsByAddress.set(address, insn);
    if (insn.kind !== 'code') continue; // raw .byte stops flow

    const next = address + insn.length;
    if (insn.mode === 'rel') {
      addXref({
        from: address,
        to: insn.operandValue,
        type: 'branch',
        mnemonic: insn.mnemonic,
      });
      enqueue(insn.operandValue, depth);
      enqueue(next, depth);
    } else if (insn.mnemonic === 'JMP') {
      if (insn.mode === 'abs') {
        addXref({
          from: address,
          to: insn.operandValue,
          type: 'jmp',
          mnemonic: 'JMP',
        });
        enqueue(insn.operandValue, depth);
      }
    } else if (insn.mnemonic === 'JSR' && insn.mode === 'abs') {
      addXref({
        from: address,
        to: insn.operandValue,
        type: 'jsr',
        mnemonic: 'JSR',
      });
      if (dispatcherSet.has(insn.operandValue)) {
        // Computed tail dispatch: decode the dispatcher routine itself, but do
        // not fall through into the inline table after the JSR.
        if (
          insn.operandValue >= ws &&
          insn.operandValue <= we &&
          !inData(insn.operandValue)
        ) {
          enqueue(insn.operandValue, depth);
        }
        continue;
      }
      enqueue(next, depth);
      if (depth < jsrDepth) enqueue(insn.operandValue, depth + 1);
    } else if (
      insn.mnemonic === 'RTS' ||
      insn.mnemonic === 'RTI' ||
      insn.mnemonic === 'BRK'
    ) {
      // End of flow.
    } else {
      enqueue(next, depth);
    }
  }

  xrefs.sort(
    (a, b) =>
      a.from - b.from ||
      a.to - b.to ||
      compareStrings(a.type, b.type) ||
      compareStrings(a.mnemonic, b.mnemonic),
  );
  conflicts.sort((a, b) => a.address - b.address || a.existingStart - b.existingStart);
  const instructions = [...instructionsByAddress.values()].sort(
    (a, b) => a.address - b.address,
  );

  return {
    instructions,
    instructionsByAddress,
    xrefs,
    conflicts,
    dataRanges,
    limitReached,
    dispatchedCallCount: 0,
  };
}

function assignRegionLabels(entries, xrefs, dataRanges, ws, we) {
  const addresses = new Set();
  const add = (address) => {
    if (!Number.isInteger(address)) return;
    if (address < ws || address > we) return;
    if (addressInRanges(address, dataRanges)) return;
    addresses.add(address);
  };
  for (const entry of entries) add(entry);
  for (const xref of xrefs) add(xref.to);
  const sorted = [...addresses].sort((a, b) => a - b);
  const labelMap = new Map();
  const labels = {};
  for (const address of sorted) {
    const name = `L_${hex4(address)}`;
    labelMap.set(address, name);
    labels[hex4(address)] = name;
  }
  return { labelMap, labels, labelCount: sorted.length };
}

function computeCoverage(region, result) {
  const ws = region.windowStart;
  const we = region.windowEnd;
  const size = we - ws + 1;
  const classes = new Uint8Array(size); // 0 unvisited, 1 code, 2 excluded data, 3 raw
  for (const insn of result.instructions) {
    const mark = insn.kind === 'code' ? 1 : 3;
    for (let i = 0; i < insn.length; i++) {
      const index = insn.address + i - ws;
      if (index >= 0 && index < size) classes[index] = mark;
    }
  }
  for (const range of result.dataRanges) {
    const start = Math.max(range.start, ws);
    const end = Math.min(range.end, we);
    for (let address = start; address <= end; address++) {
      const index = address - ws;
      if (classes[index] === 0) classes[index] = 2;
    }
  }
  let codeBytes = 0;
  let excludedDataBytes = 0;
  let rawDataBytes = 0;
  let unvisitedBytes = 0;
  for (const value of classes) {
    if (value === 1) codeBytes++;
    else if (value === 2) excludedDataBytes++;
    else if (value === 3) rawDataBytes++;
    else unvisitedBytes++;
  }
  const codeInstructionCount = result.instructions.filter((i) => i.kind === 'code').length;
  const dataInstructionCount = result.instructions.length - codeInstructionCount;
  const indirectJumps = result.instructions.filter(
    (i) => i.kind === 'code' && i.mnemonic === 'JMP' && i.mode === 'ind',
  );
  return {
    totalBytes: size,
    codeBytes,
    dataBytes: size - codeBytes,
    excludedDataBytes,
    rawDataBytes,
    unvisitedBytes,
    codePercent: round2((codeBytes / size) * 100),
    coveragePercent: round2(((codeBytes + excludedDataBytes + rawDataBytes) / size) * 100),
    instructionCount: result.instructions.length,
    codeInstructionCount,
    dataInstructionCount,
    labelCount: 0,
    xrefCount: result.xrefs.length,
    conflictCount: result.conflicts.length,
    outOfWindowXrefCount: result.xrefs.filter(
      (xref) => xref.to < ws || xref.to > we,
    ).length,
    indirectJumpCount: indirectJumps.length,
    entryCount: 0,
    limitReached: Boolean(result.limitReached),
  };
}

function regionInstructionsOverlappingRange(instructions, start, end) {
  const out = [];
  for (const insn of instructions) {
    if (insn.address > end) break;
    if (insn.address + insn.length - 1 >= start) out.push(insn);
  }
  return out;
}

function computeRangeStats(region, result, start, end) {
  const ws = region.windowStart;
  const size = end - start + 1;
  const classes = new Uint8Array(size);
  for (const insn of result.instructions) {
    const mark = insn.kind === 'code' ? 1 : 3;
    for (let i = 0; i < insn.length; i++) {
      const addr = insn.address + i;
      if (addr >= start && addr <= end) classes[addr - start] = mark;
    }
  }
  for (const range of result.dataRanges) {
    const s = Math.max(start, range.start);
    const e = Math.min(end, range.end);
    for (let addr = s; addr <= e; addr++) {
      if (classes[addr - start] === 0) classes[addr - start] = 2;
    }
  }
  let codeBytes = 0;
  let excludedDataBytes = 0;
  let rawDataBytes = 0;
  let unvisitedBytes = 0;
  for (const v of classes) {
    if (v === 1) codeBytes++;
    else if (v === 2) excludedDataBytes++;
    else if (v === 3) rawDataBytes++;
    else unvisitedBytes++;
  }
  const overlapping = regionInstructionsOverlappingRange(result.instructions, start, end);
  return {
    start,
    end,
    totalBytes: size,
    codeBytes,
    excludedDataBytes,
    rawDataBytes,
    unvisitedBytes,
    accountedPercent: round2(
      ((codeBytes + excludedDataBytes + rawDataBytes) / size) * 100,
    ),
    codePercent: round2((codeBytes / size) * 100),
    instructionCount: overlapping.length,
    codeInstructionCount: overlapping.filter((i) => i.kind === 'code').length,
    conflictCount: result.conflicts.filter(
      (c) => c.address >= start && c.address <= end,
    ).length,
    limitReached: false,
  };
}

// ---------------------------------------------------------------------------
// Bank-context / OOW xref resolution
// ---------------------------------------------------------------------------

/** Build predecessor edges inside a recovered region for bank-state lookup. */
export function buildPredecessorMap(result) {
  const preds = new Map();
  const addEdge = (from, to) => {
    if (!result.instructionsByAddress.has(to)) return;
    if (!preds.has(to)) preds.set(to, new Set());
    preds.get(to).add(from);
  };
  for (const insn of result.instructions) {
    if (insn.kind !== 'code') continue;
    const next = insn.address + insn.length;
    if (insn.mode === 'rel') {
      addEdge(insn.address, next);
      addEdge(insn.address, insn.operandValue);
    } else if (insn.mnemonic === 'JMP') {
      if (insn.mode === 'abs') addEdge(insn.address, insn.operandValue);
    } else if (insn.mnemonic === 'JSR' && insn.mode === 'abs') {
      addEdge(insn.address, next);
    } else if (
      insn.mnemonic === 'RTS' ||
      insn.mnemonic === 'RTI' ||
      insn.mnemonic === 'BRK'
    ) {
      // no successors
    } else {
      addEdge(insn.address, next);
    }
  }
  return preds;
}

/**
 * Reverse CFG walk from `fromAddress` to find explicit bank-selector calls
 * ($AA38..$AA64). Returns all distinct banks found and the selector evidence.
 */
export function resolveBankContextAt(result, fromAddress, preds) {
  const found = new Set();
  const via = new Map();
  const visited = new Set([fromAddress]);
  const queue = [fromAddress];
  let head = 0;
  let steps = 0;
  const maxSteps = 2000;
  while (head < queue.length && steps < maxSteps) {
    const current = queue[head++];
    steps++;
    const list = preds.get(current);
    if (!list) continue;
    for (const predecessor of list) {
      if (visited.has(predecessor)) continue;
      visited.add(predecessor);
      const insn = result.instructionsByAddress.get(predecessor);
      if (!insn || insn.kind !== 'code') continue;
      if (insn.mnemonic === 'JSR' && insn.mode === 'abs') {
        if (Object.prototype.hasOwnProperty.call(SELECTOR_BANKS, insn.operandValue)) {
          const bank = SELECTOR_BANKS[insn.operandValue];
          found.add(bank);
          if (!via.has(bank)) {
            via.set(bank, `$${hex4(predecessor)} JSR $${hex4(insn.operandValue)}`);
          }
          continue;
        }
        if (UNSUPPORTED_SELECTORS.includes(insn.operandValue)) continue;
      }
      queue.push(predecessor);
    }
  }
  const banks = [...found].sort((a, b) => a - b);
  return {
    banks,
    via: Object.fromEntries([...via.entries()].map(([bank, text]) => [String(bank), text])),
    reachedLimit: steps >= maxSteps,
  };
}

// ---------------------------------------------------------------------------
// Full analysis
// ---------------------------------------------------------------------------

function buildBaseRegionsAndSites(rom) {
  const copies = findDispatcherCopies(rom);
  const regions = buildRegions(rom);
  const { sites, rejected } = findDispatchCallSites(regions, copies);
  const jmpTables = buildJmpDispatchTables(rom);
  return { copies, regions, sites, rejected, jmpTables };
}

function extraDataRangesForRegion(regionId) {
  return KNOWN_EMBEDDED_DATA_RANGES.filter((r) => r.regionId === regionId).map((r) => ({
    start: r.start,
    end: r.end,
    kind: r.kind,
    reason: r.reason,
  }));
}

/**
 * Pure analysis entry point: loads nothing itself, takes a loaded ROM (or any
 * object with `prg`, `prgBanks`, hashes) and returns the complete in-memory
 * recovery result (report + rendered listings).
 */
export function analyzeLoadedRom(rom) {
  const { copies, regions, sites, rejected, jmpTables } = buildBaseRegionsAndSites(rom);
  const regionById = new Map(regions.map((r) => [r.id, r]));
  const sitesByRegion = new Map();
  for (const region of regions) {
    sitesByRegion.set(
      region.id,
      sites.filter((s) => s.regionId === region.id),
    );
  }

  // Recovered entry sets per region; closure adds cross-bank direct targets.
  const entriesByRegion = new Map();
  for (const region of regions) entriesByRegion.set(region.id, new Set());

  // Fixed window seeds: reset/NMI vectors, inline dispatch table targets, and
  // fixed-window targets of JMP dispatch tables (bank 7 trampolines).
  const fixedEntries = entriesByRegion.get('fixed');
  fixedEntries.add(0xa000);
  fixedEntries.add(0xa008);
  for (const site of sitesByRegion.get('fixed')) {
    for (const entry of site.entries) if (entry.target !== null) fixedEntries.add(entry.target);
  }
  for (const table of Object.values(jmpTables)) {
    for (const slot of table.slots) {
      if (slot.status !== 'resolved') continue;
      // Raw slot target (e.g. fixed trampoline $FFD0) and resolved final target
      // (e.g. $B27A) are both recovered entry points in the fixed window.
      for (const candidate of [slot.target, slot.resolvedTarget]) {
        if (candidate !== null && candidate >= 0xa000 && candidate <= 0xffff) {
          fixedEntries.add(candidate);
        }
      }
    }
  }
  // Switchable bank seeds from JMP dispatch tables and dispatch table targets.
  for (const table of Object.values(jmpTables)) {
    const regionId = bankRegionId(table.bank);
    const set = entriesByRegion.get(regionId);
    for (const slot of table.slots) {
      if (slot.status === 'resolved' && slot.resolvedTarget !== null) {
        const region = regionById.get(regionId);
        if (
          slot.resolvedTarget >= region.windowStart &&
          slot.resolvedTarget <= region.windowEnd
        ) {
          set.add(slot.resolvedTarget);
        }
      }
    }
  }
  for (const region of regions) {
    if (region.kind !== 'bank') continue;
    const set = entriesByRegion.get(region.id);
    for (const site of sitesByRegion.get(region.id)) {
      for (const entry of site.entries) {
        if (entry.target !== null && !set.has(entry.target)) set.add(entry.target);
      }
    }
  }

  let results = {};
  let fixedPreds = null;
  let oowResolutions = [];
  let iterations = 0;
  for (let iter = 0; iter < 8; iter++) {
    iterations = iter + 1;
    let changed = false;
    results = {};
    for (const region of regions) {
      const entries = [...entriesByRegion.get(region.id)].sort((a, b) => a - b);
      if (!entries.length) continue;
      const result = traverseRegion(region, {
        entries,
        dispatchSites: sitesByRegion.get(region.id),
        dispatcherCopies: copies,
        jmpTable: jmpTables[region.id] || null,
        extraDataRanges: extraDataRangesForRegion(region.id),
      });
      result.entries = entries;
      results[region.id] = result;
    }

    // Resolve fixed-window OOW direct references (JSR/JMP into $8000-$9FFF)
    // through explicit preceding bank-selector calls and JMP stub tables.
    fixedPreds = buildPredecessorMap(results.fixed);
    const oowXrefs = results.fixed.xrefs.filter(
      (xref) => xref.to >= 0x8000 && xref.to <= 0x9fff,
    );
    oowResolutions = [];
    for (const xref of oowXrefs) {
      const context = resolveBankContextAt(results.fixed, xref.from, fixedPreds);
      const bank = context.banks.length === 1 ? context.banks[0] : null;
      let reason = null;
      if (context.banks.length === 0) reason = 'no explicit bank-selector call found before reference';
      else if (context.banks.length > 1) {
        reason = `ambiguous bank context (${context.banks.join(', ')})`;
      }
      const srcInsn = results.fixed.instructionsByAddress.get(xref.from);
      let slot = null;
      let resolvedTarget = null;
      if (bank !== null && srcInsn) {
        const regionId = bankRegionId(bank);
        const region = regionById.get(regionId);
        if (region) {
          const table = jmpTables[regionId] || null;
          if (table) {
            slot = table.slots.find((s) => s.address === xref.to) || null;
            if (slot) {
              resolvedTarget = slot.status === 'resolved' ? slot.resolvedTarget : null;
            } else {
              resolvedTarget = xref.to;
            }
          } else {
            resolvedTarget = xref.to;
          }
        }
      }
      let targetRecovered = false;
      if (bank !== null && resolvedTarget !== null) {
        const regionId = bankRegionId(bank);
        const result = results[regionId];
        if (result && result.instructionsByAddress.has(resolvedTarget)) {
          targetRecovered = true;
        } else if (resolvedTarget >= 0xa000 && resolvedTarget <= 0xffff) {
          targetRecovered = Boolean(
            results.fixed && results.fixed.instructionsByAddress.has(resolvedTarget),
          );
        }
      }
      const resolved =
        bank !== null &&
        srcInsn !== undefined &&
        slot !== undefined &&
        targetRecovered;
      oowResolutions.push({
        from: xref.from,
        to: xref.to,
        mnemonic: xref.mnemonic,
        type: xref.type,
        bank,
        selector: bank !== null ? context.via[String(bank)] || null : null,
        slotAddress: slot ? slot.address : null,
        slotIndex: slot ? slot.slotIndex : null,
        resolvedTarget,
        targetRecovered,
        status: resolved ? 'resolved' : 'unresolved',
        reason: resolved ? null : reason || 'target not recovered / slot unresolved',
      });
      if (bank !== null && resolvedTarget !== null) {
        const regionId = bankRegionId(bank);
        const region = regionById.get(regionId);
        if (region && resolvedTarget >= region.windowStart && resolvedTarget <= region.windowEnd) {
          if (targetRecovered === false) {
            // Add once; next iteration verifies it decodes.
            const set = entriesByRegion.get(regionId);
            if (!set.has(resolvedTarget)) {
              set.add(resolvedTarget);
              changed = true;
            }
          }
        }
      }
    }

    // Direct references from recovered switchable bank code into fixed window.
    for (const region of regions) {
      if (region.kind === 'fixed') continue;
      const result = results[region.id];
      if (!result) continue;
      for (const xref of result.xrefs) {
        if (xref.to >= 0xa000 && xref.to <= 0xffff) {
          if (!fixedEntries.has(xref.to)) {
            fixedEntries.add(xref.to);
            changed = true;
          }
        }
      }
      // Same-window references from direct cross-bank context? All bank-local
      // references are already handled inside traverseRegion.
    }

    if (!changed) break;
  }

  // Finalize labels and coverage for all recovered regions.
  const finalized = {};
  for (const region of regions) {
    const result = results[region.id];
    if (!result) continue;
    const labelInfo = assignRegionLabels(
      result.entries,
      result.xrefs,
      result.dataRanges,
      region.windowStart,
      region.windowEnd,
    );
    result.labelMap = labelInfo.labelMap;
    result.labels = labelInfo.labels;
    result.labelCount = labelInfo.labelCount;
    const coverage = computeCoverage(region, result);
    coverage.labelCount = result.labelCount;
    coverage.entryCount = result.entries.length;
    result.coverage = coverage;
    finalized[region.id] = result;
  }

  // Baseline fixed-window recursive disassembly for before/after comparison.
  const fixedRegion = regionById.get('fixed');
  const baseline = disassembleRecursive(makeBufferReader(fixedRegion.buf, 0xa000), {
    entries: [0xa000, 0xa008],
    startAddress: 0xa000,
    endAddress: 0xffff,
    jsrDepth: 8,
  });

  const fixedResult = finalized.fixed;
  const baseAddrSet = new Set(baseline.instructions.map((i) => i.address));
  const afterAddrSet = new Set(fixedResult.instructions.map((i) => i.address));
  const formatWithLabels = (insn, labelMap) => formatInstruction(insn, { labels: labelMap });
  const plainInsn = (insn, labelMap) => ({
    address: insn.address,
    bytes: insn.bytes.slice(),
    length: insn.length,
    mnemonic: insn.mnemonic,
    mode: insn.mode,
    operandValue: insn.operandValue,
    formatted: formatWithLabels(insn, labelMap),
    kind: insn.kind,
  });

  const recoveredInstructions = fixedResult.instructions
    .filter((insn) => !baseAddrSet.has(insn.address))
    .map((insn) => plainInsn(insn, fixedResult.labelMap));
  const recoveredByteRanges = fixedResult.instructions
    .filter((insn) => !baseAddrSet.has(insn.address))
    .map((insn) => ({ start: insn.address, end: insn.address + insn.length - 1 }));
  const droppedInstructions = baseline.instructions
    .filter((insn) => !afterAddrSet.has(insn.address))
    .map((insn) => {
      const end = insn.address + insn.length - 1;
      const overlapsDispatchTable = fixedResult.dataRanges.some(
        (r) => insn.address <= r.end && end >= r.start,
      );
      const overlapsRecoveredInstruction = recoveredByteRanges.some(
        (r) => insn.address <= r.end && end >= r.start,
      );
      let reason = null;
      if (overlapsDispatchTable && overlapsRecoveredInstruction) {
        reason = 'overlaps dispatch table data and recovered instruction';
      } else if (overlapsDispatchTable) {
        reason = 'overlaps dispatch table data';
      } else if (overlapsRecoveredInstruction) {
        reason = 'misaligned table-chain decode overlapping recovered instruction';
      }
      return {
        address: insn.address,
        bytes: insn.bytes.slice(),
        length: insn.length,
        mnemonic: insn.mnemonic,
        mode: insn.mode,
        formatted: formatInstruction(insn),
        insideDispatchTable: fixedResult.dataRanges.some(
          (r) => insn.address >= r.start && insn.address <= r.end,
        ),
        overlapsDispatchTable,
        overlapsRecoveredInstruction,
        reason,
      };
    });

  const baselineXrefKeys = new Set(
    baseline.xrefs.map((x) => `${x.from}:${x.to}:${x.type}:${x.mnemonic}`),
  );
  const recoveredXrefs = fixedResult.xrefs.filter(
    (x) => !baselineXrefKeys.has(`${x.from}:${x.to}:${x.type}:${x.mnemonic}`),
  );
  const baselineLabelAddresses = new Set(
    Object.keys(baseline.labels).map((key) => parseInt(key, 16)),
  );
  const recoveredLabels = {};
  for (const [key, value] of Object.entries(fixedResult.labels)) {
    if (!baselineLabelAddresses.has(parseInt(key, 16))) recoveredLabels[key] = value;
  }

  // Group newly recovered fixed instructions into contiguous address ranges.
  const recoveredRanges = [];
  for (const insn of fixedResult.instructions) {
    if (baseAddrSet.has(insn.address)) continue;
    const start = insn.address;
    const end = insn.address + insn.length - 1;
    if (recoveredRanges.length && start <= recoveredRanges[recoveredRanges.length - 1].end + 1) {
      const last = recoveredRanges[recoveredRanges.length - 1];
      last.end = Math.max(last.end, end);
      last.instructionCount++;
      last.codeBytes += insn.length;
    } else {
      recoveredRanges.push({
        start,
        end,
        instructionCount: 1,
        codeBytes: insn.length,
      });
    }
  }
  for (const range of recoveredRanges) {
    range.byteLength = range.end - range.start + 1;
    range.bank = regionBankAtAddress(fixedRegion, range.start);
  }

  const namedRegions = [
    { label: '$B27A-$B2FF', start: 0xb27a, end: 0xb2ff },
    { label: '$B300-$B3FF', start: 0xb300, end: 0xb3ff },
    { label: '$C600-$C7FF', start: 0xc600, end: 0xc7ff },
    { label: '$F400-$F53B', start: 0xf400, end: 0xf53b },
    { label: '$FFD0-$FFD8', start: 0xffd0, end: 0xffd8 },
  ].map((spec) => {
    const stats = computeRangeStats(fixedRegion, fixedResult, spec.start, spec.end);
    const recoveredCount = recoveredInstructions.filter(
      (i) => i.address >= spec.start && i.address <= spec.end,
    ).length;
    return {
      label: spec.label,
      ...stats,
      recoveredInstructionCount: recoveredCount,
    };
  });

  const fixedBankSlices = {};
  for (let bank = 13; bank <= 15; bank++) {
    const start = 0xa000 + (bank - 13) * PRG_BANK_SIZE;
    const end = start + PRG_BANK_SIZE - 1;
    const stats = computeRangeStats(fixedRegion, fixedResult, start, end);
    const labels = {};
    for (const [key, value] of Object.entries(fixedResult.labels)) {
      const addr = parseInt(key, 16);
      if (addr >= start && addr <= end) labels[key] = value;
    }
    fixedBankSlices[bankRegionId(bank)] = {
      bank,
      start,
      end,
      coverage: stats,
      labelCount: Object.keys(labels).length,
      instructionCount: stats.instructionCount,
    };
  }

  // Per-bank switchable reports.
  const bankReports = {};
  for (let bank = 0; bank <= 12; bank++) {
    const regionId = bankRegionId(bank);
    const region = regionById.get(regionId);
    const table = jmpTables[regionId] || null;
    const result = finalized[regionId] || null;
    const regionSites = sitesByRegion.get(regionId);
    const base = {
      bank,
      regionId,
      window: { start: region.windowStart, end: region.windowEnd },
      dispatchSites: regionSites,
      jmpDispatchTable: table,
      recovered: Boolean(result),
      entries: result ? result.entries : [],
      dataRanges: result ? result.dataRanges : [],
    };
    if (!result) {
      bankReports[regionId] = {
        ...base,
        reason:
          bank === 12
            ? 'data/script bank: no executable entry point; pointer table at $8000, no code recovered'
            : 'no verified entry point or dispatch target in fixed-bank OOW references / dispatch tables',
      };
      continue;
    }
    const regainedRanges = [];
    for (const insn of result.instructions) {
      const start = insn.address;
      const end = insn.address + insn.length - 1;
      if (regainedRanges.length && start <= regainedRanges[regainedRanges.length - 1].end + 1) {
        const last = regainedRanges[regainedRanges.length - 1];
        last.end = Math.max(last.end, end);
        last.instructionCount++;
        last.codeBytes += insn.length;
      } else {
        regainedRanges.push({ start, end, instructionCount: 1, codeBytes: insn.length });
      }
    }
    for (const range of regainedRanges) range.byteLength = range.end - range.start + 1;
    bankReports[regionId] = {
      ...base,
      coverage: result.coverage,
      labels: result.labels,
      xrefs: result.xrefs,
      conflicts: result.conflicts,
      instructions: result.instructions.map((insn) => plainInsn(insn, result.labelMap)),
      recoveredRanges: regainedRanges,
    };
  }

  // Bank-12 pointer-table facts (data-only verification).
  const bank12Buf = rom.prgBanks[12];
  const bank12HeaderWords = [];
  for (let i = 0; i < 8; i++) {
    bank12HeaderWords.push(bank12Buf[i * 2] | (bank12Buf[i * 2 + 1] << 8));
  }

  // Entry-point verification section.
  const oowByBank = {};
  for (const entry of oowResolutions) {
    const key = entry.bank === null ? 'unknown' : String(entry.bank);
    oowByBank[key] = (oowByBank[key] || 0) + 1;
  }
  const oowForBank = (bank) => oowResolutions.filter((e) => e.bank === bank);
  const firstInstructions = (regionId, addresses) => {
    const res = finalized[regionId];
    if (!res) return [];
    const out = [];
    for (const address of addresses) {
      const insn = res.instructionsByAddress.get(address);
      if (insn) out.push(plainInsn(insn, res.labelMap));
    }
    return out;
  };
  const entryVerification = {
    bank06: {
      bank: 6,
      entryPoints: [0x9000],
      sources: oowForBank(6),
      verified: Boolean(
        finalized['bank-06'] && finalized['bank-06'].instructionsByAddress.has(0x9000),
      ),
      firstInstructions: firstInstructions('bank-06', [0x9000]),
      note: 'extra OOW target verified (feature-detection / $4011 sound-player path at $A29A)',
    },
    bank07: {
      bank: 7,
      jmpDispatchTable: {
        base: 0x8000,
        slotCount: BANK7_SLOT_COUNT,
        tableEnd: 0x8000 + BANK7_SLOT_COUNT * JMP_SLOTS_PER_ENTRY - 1,
        summary: jmpTables['bank-07'].summary,
      },
      slots: jmpTables['bank-07'].slots,
      oowCallers: oowForBank(7),
      oowCallerCount: oowForBank(7).length,
      allOowCallersResolved: oowForBank(7).every((e) => e.status === 'resolved'),
      allSlotsResolved: jmpTables['bank-07'].summary.fullyResolved,
      note: 'slots $8051/$8054/$8057 are JMP trampolines through fixed $FFD0/$FFD3/$FFD6 to fixed $B27A/$B283/$B28F',
    },
    bank08: {
      bank: 8,
      entryPoints: [0x8000],
      sources: oowForBank(8),
      verified: Boolean(
        finalized['bank-08'] && finalized['bank-08'].instructionsByAddress.has(0x8000),
      ),
      firstInstructions: firstInstructions('bank-08', [0x8000]),
      note: 'audio driver entry $8000 (fixed NMI ticks via $AA40 bank-8 selector)',
    },
    bank09: {
      bank: 9,
      entryPoints: [0x800e],
      sources: oowForBank(9),
      verified: Boolean(
        finalized['bank-09'] && finalized['bank-09'].instructionsByAddress.has(0x800e),
      ),
      firstInstructions: firstInstructions('bank-09', [0x800e, 0x824b]),
      note: '$800E JMP $824B; bank code is the single 43-byte $824B-$8272 fill routine; $8000-$800D and $8273+ are pointer/descriptor data',
    },
    bank10: {
      bank: 10,
      entryPoints: [0x8000],
      sources: oowForBank(10),
      verified: Boolean(
        finalized['bank-10'] && finalized['bank-10'].instructionsByAddress.has(0x8000),
      ),
      firstInstructions: firstInstructions('bank-10', [0x8000, 0x8087]),
      note: '$8000 JMP $8087; queue/PPU text-scroll entry called from $BE09 when $04B0 countdown active',
    },
    bank11: {
      bank: 11,
      jmpDispatchTable: {
        base: 0x8000,
        slotCount: BANK11_SLOT_COUNT,
        tableEnd: 0x8000 + BANK11_SLOT_COUNT * JMP_SLOTS_PER_ENTRY - 1,
        summary: jmpTables['bank-11'].summary,
      },
      slots: jmpTables['bank-11'].slots,
      sources: oowForBank(11),
      verified: jmpTables['bank-11'].summary.fullyResolved,
      firstInstructions: firstInstructions('bank-11', [0x8020, 0x8119, 0x8319, 0x8280]),
      note: '4-slot JMP table $8000-$800B; plus 3 call sites of the bank-local $860F dispatcher copy',
    },
    bank12: {
      bank: 12,
      dataOnly: true,
      verified: true,
      entryPoints: [],
      executableEntryFound: false,
      pointerTableAt8000: bank12HeaderWords,
      correctedOwXref: oowResolutions.find((e) => e.from === 0xa328) || null,
      note:
        'No executable entry point: bank 12 is a pointer/script/palette data bank ($8000 begins a 16-bit pointer table). The static-notes attribution of $A328 JSR $801B to bank 12 is corrected: $A325 JSR $AA54 selects bank 7, so $801B is bank-7 dispatch slot 9 -> $8DED.',
    },
  };

  // Aggregate null/unused dispatch entries and code-like unvisited gaps.
  const nullDispatchEntries = [];
  for (const site of sites) {
    for (const entry of site.entries) {
      if (entry.status === 'null-entry') {
        nullDispatchEntries.push({
          regionId: site.regionId,
          bank: site.bank,
          siteAddress: site.jsrAddress,
          tableBase: site.tableBase,
          entryIndex: entry.index,
          entryAddress: entry.address,
          value: entry.value,
          reason: entry.reason,
        });
      }
    }
  }

  function analyzeUnvisitedGaps(region, result, { maxCandidateBytes = 24 } = {}) {
    const ws = region.windowStart;
    const we = region.windowEnd;
    const size = we - ws + 1;
    const classes = new Uint8Array(size);
    for (const insn of result.instructions) {
      for (let i = 0; i < insn.length; i++) {
        const index = insn.address + i - ws;
        if (index >= 0 && index < size) classes[index] = 1;
      }
    }
    for (const range of result.dataRanges) {
      const s = Math.max(range.start, ws);
      const e = Math.min(range.end, we);
      for (let a = s; a <= e; a++) classes[a - ws] = 2;
    }
    const gaps = [];
    let gapStart = null;
    for (let a = ws; a <= we + 1; a++) {
      const unvisited = a <= we && classes[a - ws] === 0;
      if (unvisited && gapStart === null) gapStart = a;
      if (!unvisited && gapStart !== null) {
        gaps.push({ start: gapStart, end: a - 1 });
        gapStart = null;
      }
    }
    const absoluteOperands = [];
    for (const insn of result.instructions) {
      if (
        insn.kind === 'code' &&
        insn.operandValue !== null &&
        (insn.mode === 'abs' || insn.mode === 'absx' || insn.mode === 'absy')
      ) {
        absoluteOperands.push(insn.operandValue);
      }
    }
    const candidates = [];
    for (const gap of gaps) {
      const length = gap.end - gap.start + 1;
      if (length > maxCandidateBytes) continue;
      const raw = [];
      let allZero = true;
      for (let a = gap.start; a <= gap.end; a++) {
        const b = region.buf[a - ws] & 0xff;
        raw.push(b);
        if (b !== 0) allZero = false;
      }
      if (allZero) continue;
      // A gap directly addressed by an absolute/indexed operand in recovered
      // code is an embedded data table, not an unreachable code candidate.
      if (absoluteOperands.some((addr) => addr >= gap.start && addr <= gap.end)) continue;
      // Linear-decode the gap and keep only gaps that decode completely as
      // instructions with at least one branch/jump/return control transfer.
      const decoded = [];
      let offset = 0;
      let valid = true;
      let hasControl = false;
      while (offset < length) {
        const slice = raw.slice(offset, offset + 3);
        const insn = decodeInstruction(slice, 0, gap.start + offset);
        if (insn.mode === 'raw' || insn.mnemonic === 'BRK') {
          valid = false;
          break;
        }
        decoded.push(insn);
        if (
          insn.mode === 'rel' ||
          insn.mnemonic === 'JMP' ||
          insn.mnemonic === 'JSR' ||
          insn.mnemonic === 'RTS' ||
          insn.mnemonic === 'RTI'
        ) {
          hasControl = true;
        }
        offset += insn.length;
      }
      if (valid && offset === length && hasControl) {
        candidates.push({
          regionId: region.id,
          start: gap.start,
          end: gap.end,
          byteLength: length,
          bytesHex: bytesToHex(raw),
          linearDecode: decoded.map((i) => ({
            address: i.address,
            bytes: i.bytes.slice(),
            formatted: i.formatted,
          })),
          reason:
            'unvisited bytes decode completely as instructions with control flow but have no recovered reference; may be unreachable helper entry or data misdecoded as code',
        });
      }
    }
    let unvisitedBytes = 0;
    let zeroUnvisitedBytes = 0;
    let nonzeroUnvisitedBytes = 0;
    for (let a = ws; a <= we; a++) {
      if (classes[a - ws] === 0) {
        unvisitedBytes++;
        if ((region.buf[a - ws] & 0xff) === 0) zeroUnvisitedBytes++;
        else nonzeroUnvisitedBytes++;
      }
    }
    return {
      unvisitedBytes,
      zeroUnvisitedBytes,
      nonzeroUnvisitedBytes,
      gapCount: gaps.length,
      codeLikeCandidates: candidates,
    };
  }

  const unreachableCodeCandidates = [];
  const bankUnvisitedSummaries = {};
  for (const region of regions) {
    const result = finalized[region.id];
    if (!result) continue;
    const summary = analyzeUnvisitedGaps(region, result);
    bankUnvisitedSummaries[region.id] = {
      unvisitedBytes: summary.unvisitedBytes,
      zeroUnvisitedBytes: summary.zeroUnvisitedBytes,
      nonzeroUnvisitedBytes: summary.nonzeroUnvisitedBytes,
      gapCount: summary.gapCount,
    };
    for (const candidate of summary.codeLikeCandidates) {
      unreachableCodeCandidates.push(candidate);
    }
  }
  unreachableCodeCandidates.sort(
    (a, b) => compareStrings(a.regionId, b.regionId) || a.start - b.start,
  );

  // Report structure.
  const romFacts = {
    fileName: rom.path ? path.basename(rom.path) : undefined,
    fileSize: rom.bytes.length,
    sha1: rom.sha1,
    md5: rom.md5,
    sha256: rom.sha256,
    prgSha256: rom.prgSha256,
    chrSha256: rom.chrSha256,
  };

  const fixedOow = {
    count: oowResolutions.length,
    resolvedCount: oowResolutions.filter((e) => e.status === 'resolved').length,
    unresolvedCount: oowResolutions.filter((e) => e.status !== 'resolved').length,
    byBank: Object.fromEntries(
      Object.entries(oowByBank).sort((a, b) => compareStrings(a[0], b[0])),
    ),
    entries: oowResolutions,
  };

  const fixedReport = {
    window: { start: 0xa000, end: 0xffff, totalBytes: fixedRegion.windowEnd - fixedRegion.windowStart + 1 },
    entries: fixedResult.entries,
    dataRanges: fixedResult.dataRanges,
    dispatchers: copies.filter((copy) => copy.bank >= 13),
    dispatchSites: sitesByRegion.get('fixed'),
    baseline: {
      source:
        'disasm6502.disassembleRecursive(fixed $A000-$FFFF, entries [$A000,$A008], jsrDepth 8)',
      coverage: baseline.coverage,
    },
    coverage: fixedResult.coverage,
    delta: {
      instructionCount: fixedResult.coverage.instructionCount - baseline.coverage.instructionCount,
      codeInstructionCount:
        fixedResult.coverage.codeInstructionCount - baseline.coverage.codeInstructionCount,
      codeBytes: fixedResult.coverage.codeBytes - baseline.coverage.codeBytes,
      labelCount: fixedResult.coverage.labelCount - baseline.coverage.labelCount,
      xrefCount: fixedResult.coverage.xrefCount - baseline.coverage.xrefCount,
      conflictCount: fixedResult.coverage.conflictCount - baseline.coverage.conflictCount,
      codePercent: round2(fixedResult.coverage.codePercent - baseline.coverage.codePercent),
      outOfWindowXrefCount:
        fixedResult.coverage.outOfWindowXrefCount - baseline.coverage.outOfWindowXrefCount,
    },
    labels: fixedResult.labels,
    xrefs: fixedResult.xrefs,
    conflicts: fixedResult.conflicts,
    recoveredInstructions,
    recoveredInstructionCount: recoveredInstructions.length,
    recoveredLabels,
    recoveredLabelCount: Object.keys(recoveredLabels).length,
    recoveredXrefs,
    recoveredXrefCount: recoveredXrefs.length,
    droppedInstructions,
    droppedInstructionCount: droppedInstructions.length,
    recoveredRanges,
    namedRegions,
    bankSlices: fixedBankSlices,
    oowXrefs: fixedOow,
  };

  return {
    schema: SCHEMA,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    rom: romFacts,
    dispatcherSemantics: DISPATCHER_SEMANTICS,
    dispatchers: copies,
    dispatcherCopies: copies.length,
    callSites: sites,
    rejectedCallSiteCandidates: rejected,
    fixed: fixedReport,
    banks: bankReports,
    banksDataOnly: {
      bank12: {
        pointerTableBase: 0x8000,
        firstWords: bank12HeaderWords,
        note: 'data/script/palette bank; no executable entry point recovered',
      },
    },
    entryPointVerification: entryVerification,
    unknowns: {
      nullDispatchEntries,
      nullDispatchEntryCount: nullDispatchEntries.length,
      unreachableCodeCandidates,
      unreachableCodeCandidateCount: unreachableCodeCandidates.length,
      dataOnlyBanks: [
        {
          bank: 12,
          reason:
            'no executable entry point found; pointer/script data at $8000; fixed $A328 JSR $801B belongs to bank 7 ($AA54 selector)',
        },
      ],
      unvisitedSummaries: bankUnvisitedSummaries,
      note:
        'Fixed-window unvisited bytes include DMC audio payloads ($E000-$F3B0), audio/pitch tables, fixed lookup tables, and zero padding; not all unvisited bytes are code. Switchable bank unvisited bytes are predominantly scene/script/sprite data tables and zero padding.',
    },
    closureIterations: iterations,
  };
}

// ---------------------------------------------------------------------------
// Listings rendering
// ---------------------------------------------------------------------------

function formatLabeledInsn(insn, labelMap) {
  const formatted = formatInstruction(insn, { labels: labelMap });
  return { ...insn, formatted };
}

function renderListingHeader({
  regionTitle,
  rom,
  entries,
  coverage,
  callSites,
  jmpTable,
  dataRanges,
  extraNote,
}) {
  const lines = [];
  lines.push('; Punch-Out!! NES Rev 1 - dispatch-recovered 6502 disassembly');
  lines.push(`; tool: ${TOOL_NAME} v${TOOL_VERSION}`);
  lines.push(`; region: ${regionTitle}`);
  lines.push(
    '; notice: static recovery; inline computed-dispatch tables and JMP stub tables are annotated as data, not code',
  );
  lines.push(`; rom sha256: ${rom.sha256}`);
  lines.push(
    `; entries: ${entries.length ? entries.map((a) => '$' + hex4(a)).join(', ') : '(none)'}`,
  );
  if (coverage) {
    lines.push(
      `; instructions: ${coverage.instructionCount} (code ${coverage.codeInstructionCount}, data ${coverage.dataInstructionCount})`,
    );
    lines.push(
      `; bytes: code ${coverage.codeBytes}, excluded data ${coverage.excludedDataBytes}, raw ${coverage.rawDataBytes}, unvisited ${coverage.unvisitedBytes} of ${coverage.totalBytes}; code coverage ${coverage.codePercent}% (accounted ${coverage.coveragePercent}%)`,
    );
    lines.push(
      `; labels: ${coverage.labelCount}  xrefs: ${coverage.xrefCount}  conflicts: ${coverage.conflictCount}  out-of-window xrefs: ${coverage.outOfWindowXrefCount}  indirect jumps: ${coverage.indirectJumpCount}`,
    );
  }
  if (callSites && callSites.length) {
    lines.push(';');
    lines.push('; inline computed-dispatch tables (data):');
    for (const site of callSites) {
      lines.push(
        `;   $${hex4(site.tableBase)}-$${hex4(site.tableEnd - 1)}  site $${hex4(site.jsrAddress)}  dispatcher $${hex4(site.dispatcherAddress)}  ` +
          `${site.entryCount} entries${site.nullEntryCount ? ` (${site.nullEntryCount} null)` : ''}: ` +
          site.entries
            .map((e) => (e.target === null ? 'null' : '$' + hex4(e.target)))
            .join(' '),
      );
    }
  }
  if (jmpTable) {
    lines.push(';');
    lines.push(
      `; JMP dispatch table $${hex4(jmpTable.tableStart)}-$${hex4(jmpTable.tableEnd)} (data, ${jmpTable.slotCount} slots):`,
    );
    for (const slot of jmpTable.slots) {
      lines.push(
        `;   slot ${String(slot.slotIndex).padStart(2, '0')} $${hex4(slot.address)}: ` +
          `${slot.status}${slot.target !== null ? ` -> $${hex4(slot.target)}` : ''}` +
          `${slot.resolvedTarget !== null && slot.resolvedTarget !== slot.target ? ` -> $${hex4(slot.resolvedTarget)}` : ''}` +
          `${slot.reason ? ` (${slot.reason})` : ''}`,
      );
    }
  }
  if (dataRanges && dataRanges.length) {
    lines.push(';');
    lines.push('; data ranges:');
    for (const range of dataRanges) {
      lines.push(
        `;   $${hex4(range.start)}-$${hex4(range.end)}  ${range.kind}${range.reason ? ` (${range.reason})` : ''}`,
      );
    }
  }
  if (extraNote) {
    lines.push(';');
    for (const note of extraNote) lines.push(`; ${note}`);
  }
  lines.push('');
  return lines;
}

function renderRegionListing({
  region,
  result,
  rom,
  title,
  sliceRange = null,
  extraNote = null,
  dispatchSites = [],
  jmpTable = null,
}) {
  const lines = [];
  let instructions = result.instructions;
  let dataRanges = result.dataRanges;
  let entries = result.entries;
  let coverage = result.coverage;
  let labelMap = result.labelMap;
  let labels = result.labels;
  let callSites = dispatchSites;

  if (sliceRange) {
    instructions = instructions.filter(
      (insn) => insn.address >= sliceRange.start && insn.address <= sliceRange.end,
    );
    dataRanges = dataRanges
      .map((r) => ({
        ...r,
        start: Math.max(r.start, sliceRange.start),
        end: Math.min(r.end, sliceRange.end),
      }))
      .filter((r) => r.start <= r.end);
    entries = entries.filter((e) => e >= sliceRange.start && e <= sliceRange.end);
    const stats = computeRangeStats(region, result, sliceRange.start, sliceRange.end);
    coverage = {
      ...result.coverage,
      totalBytes: stats.totalBytes,
      codeBytes: stats.codeBytes,
      dataBytes: stats.totalBytes - stats.codeBytes,
      excludedDataBytes: stats.excludedDataBytes,
      rawDataBytes: stats.rawDataBytes,
      unvisitedBytes: stats.unvisitedBytes,
      codePercent: stats.codePercent,
      coveragePercent: stats.accountedPercent,
      instructionCount: stats.instructionCount,
      codeInstructionCount: stats.codeInstructionCount,
      dataInstructionCount: stats.instructionCount - stats.codeInstructionCount,
      labelCount: Object.keys(labels).filter((key) => {
        const addr = parseInt(key, 16);
        return addr >= sliceRange.start && addr <= sliceRange.end;
      }).length,
      xrefCount: result.xrefs.filter(
        (x) => x.from >= sliceRange.start && x.from <= sliceRange.end,
      ).length,
      conflictCount: result.conflicts.filter(
        (c) => c.address >= sliceRange.start && c.address <= sliceRange.end,
      ).length,
    };
    labels = Object.fromEntries(
      Object.entries(labels).filter(([key]) => {
        const addr = parseInt(key, 16);
        return addr >= sliceRange.start && addr <= sliceRange.end;
      }),
    );
    callSites = dispatchSites.filter(
      (s) => s.jsrAddress >= sliceRange.start && s.jsrAddress <= sliceRange.end,
    );
  }

  lines.push(
    ...renderListingHeader({
      regionTitle: title,
      rom,
      entries,
      coverage,
      callSites,
      jmpTable,
      dataRanges,
      extraNote,
    }),
  );

  // Build merged event list: data ranges, labels, instructions.
  const events = [];
  for (const range of dataRanges) {
    events.push({ address: range.start, kind: 'data', range });
  }
  for (const insn of instructions) {
    events.push({ address: insn.address, kind: 'insn', insn });
  }
  events.sort((a, b) => a.address - b.address || compareStrings(a.kind, b.kind));

  let lastPrintedLabel = null;
  const printedRanges = new Set();
  for (const event of events) {
    if (event.kind === 'data') {
      const range = event.range;
      if (printedRanges.has(`${range.start}:${range.end}`)) continue;
      printedRanges.add(`${range.start}:${range.end}`);
      const key = hex4(range.start);
      if (labels[key]) lines.push(`${labels[key]}:`);
      if (range.kind === 'dispatch-inline-table') {
        const site = callSites.find((s) => s.tableBase === range.start) || null;
        lines.push(
          `; $${hex4(range.start)}-$${hex4(range.end)}  inline computed-dispatch table (data, ${range.entryCount} entries, site $${hex4(range.siteAddress)}, dispatcher $${hex4(range.dispatcherAddress)})`,
        );
        if (site) {
          for (const entry of site.entries) {
            lines.push(
              `;   [${String(entry.index).padStart(2, '0')}] $${hex4(entry.address)}: ` +
                `${entry.status === 'resolved' ? `$${hex4(entry.target)}` : 'null $0000 (unused/placeholder)'}`,
            );
          }
        }
      } else if (range.kind === 'jmp-dispatch-table') {
        lines.push(
          `; $${hex4(range.start)}-$${hex4(range.end)}  JMP dispatch stub table (data, bank ${range.bank}, ${range.slotCount} slots)`,
        );
      } else {
        lines.push(
          `; $${hex4(range.start)}-$${hex4(range.end)}  ${range.kind}${range.reason ? ` (${range.reason})` : ''}`,
        );
      }
      continue;
    }
    const insn = event.insn;
    if (insn.address < (sliceRange ? sliceRange.start : 0)) continue;
    if (sliceRange && insn.address > sliceRange.end) continue;
    const key = hex4(insn.address);
    if (labels[key] && labels[key] !== lastPrintedLabel) {
      lines.push(`${labels[key]}:`);
      lastPrintedLabel = labels[key];
    }
    const labeled = formatLabeledInsn(insn, labelMap);
    const bytesHex = insn.bytes.map((byte) => hex2(byte)).join(' ');
    lines.push(`${hex4(insn.address)}  ${bytesHex.padEnd(9)}  ${labeled.formatted}`);
  }
  lines.push('');
  return lines.join('\n');
}

function renderDataOnlyBankListing({ rom, bank, details }) {
  const lines = [
    '; Punch-Out!! NES Rev 1 - dispatch-recovered 6502 disassembly',
    `; tool: ${TOOL_NAME} v${TOOL_VERSION}`,
    `; region: PRG bank ${String(bank).padStart(2, '0')} ($8000-$9FFF switchable window)`,
    `; rom sha256: ${rom.sha256}`,
    '; notice: no executable entry point recovered for this bank',
    ';',
    `; ${details}`,
    '',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Report composition and writing
// ---------------------------------------------------------------------------

function buildFullListings(rom, analysis, results) {
  const { fixed, banks } = analysis;
  const copies = analysis.dispatchers;
  const sites = analysis.callSites;
  const jmpTables = buildJmpDispatchTables(rom);
  const listings = {};
  const regionById = new Map(buildRegions(rom).map((r) => [r.id, r]));
  const fixedRegion = regionById.get('fixed');
  const fixedResult = results.fixed;
  const fixedSites = sites.filter((s) => s.regionId === 'fixed');

  listings['fixed-bank-recovered.asm'] = renderRegionListing({
    region: fixedRegion,
    result: fixedResult,
    rom,
    title: 'fixed PRG window $A000-$FFFF (MMC2 banks 13-15)',
    dispatchSites: fixedSites,
    jmpTable: null,
    extraNote: [
      `fixed-window recovery: instructions ${fixed.baseline.coverage.instructionCount} -> ${fixed.coverage.instructionCount}; conflicts ${fixed.baseline.coverage.conflictCount} -> ${fixed.coverage.conflictCount}`,
      `recovered dispatch sites: ${fixedSites.length}; inline table bytes excluded: ${fixedSites.reduce((a, s) => a + s.byteLength, 0)}`,
    ],
  });

  for (let bank = 13; bank <= 15; bank++) {
    const start = 0xa000 + (bank - 13) * PRG_BANK_SIZE;
    const end = start + PRG_BANK_SIZE - 1;
    listings[`bank-${String(bank).padStart(2, '0')}-recovered.asm`] = renderRegionListing({
      region: fixedRegion,
      result: fixedResult,
      rom,
      title: `PRG bank ${String(bank).padStart(2, '0')} fixed slice ($${hex4(start)}-$${hex4(end)})`,
      sliceRange: { start, end },
      dispatchSites: fixedSites,
      // JMP dispatch table annotations are bank-7/11 specific; do not repeat.
      jmpTable: null,
      extraNote: [`slice of recovered fixed window $A000-$FFFF (bank ${bank})`],
    });
  }

  for (let bank = 6; bank <= 12; bank++) {
    const regionId = bankRegionId(bank);
    const region = regionById.get(regionId);
    const bankReport = banks[regionId];
    const result = results[regionId] || null;
    const fileName = `bank-${String(bank).padStart(2, '0')}-recovered.asm`;
    if (!result) {
      const reason =
        bank === 12
          ? 'data/script bank: pointer table at $8000, no executable entry point; $A328 JSR $801B corrected to bank 7 ($AA54 selector)'
          : 'no verified entry point or dispatch target found';
      listings[fileName] = renderDataOnlyBankListing({
        rom,
        bank,
        details: reason,
      });
      continue;
    }
    const regionSites = sites.filter((s) => s.regionId === regionId);
    const jmpTable = jmpTables[regionId] || null;
    listings[fileName] = renderRegionListing({
      region,
      result,
      rom,
      title: region.label,
      dispatchSites: regionSites,
      jmpTable,
      extraNote: bankReport
        ? [`recovered entries: ${result.entries.map((a) => '$' + hex4(a)).join(', ')}`]
        : null,
    });
  }

  // Attach listing metadata to report lazily by caller.
  return listings;
}

function computeListingMetadata(listings) {
  return Object.keys(listings)
    .sort(compareStrings)
    .map((name) => {
      const text = listings[name];
      return {
        path: name,
        bytes: Buffer.byteLength(text, 'utf8'),
        sha256: sha256Hex(Buffer.from(text, 'utf8')),
      };
    });
}

export function writeOutputs(outDir, report, listings) {
  const resolved = path.resolve(outDir);
  fs.mkdirSync(resolved, { recursive: true });
  const written = [];
  // Write listings first so report can list hashes; report passed already has
  // listings metadata when available.
  for (const name of Object.keys(listings).sort(compareStrings)) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`Unsafe output filename: ${name}`);
    const target = path.join(resolved, name);
    const rel = path.relative(resolved, target);
    if (rel.includes('..') || path.isAbsolute(rel)) {
      throw new Error(`Output escapes outDir: ${name}`);
    }
    fs.writeFileSync(target, listings[name], 'utf8');
    written.push({ path: name, bytes: fs.statSync(target).size });
  }
  const reportText = `${JSON.stringify(report, null, 2)}\n`;
  fs.writeFileSync(path.join(resolved, 'report.json'), reportText, 'utf8');
  written.push({ path: 'report.json', bytes: fs.statSync(path.join(resolved, 'report.json')).size });
  return { outDir: resolved, files: written };
}

function writeBankOutputs(outDir, bank, report, listings) {
  const resolved = path.resolve(outDir);
  fs.mkdirSync(resolved, { recursive: true });
  const written = [];
  for (const name of Object.keys(listings).sort(compareStrings)) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`Unsafe output filename: ${name}`);
    const target = path.join(resolved, name);
    fs.writeFileSync(target, listings[name], 'utf8');
    written.push({ path: name, bytes: fs.statSync(target).size });
  }
  const jsonName = `bank-${String(bank).padStart(2, '0')}-report.json`;
  fs.writeFileSync(path.join(resolved, jsonName), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  written.push({ path: jsonName, bytes: fs.statSync(path.join(resolved, jsonName)).size });
  return { outDir: resolved, files: written };
}

function makeFilteredReport(report, bank) {
  const id = bankRegionId(bank);
  const filtered = {
    schema: report.schema,
    tool: report.tool,
    rom: report.rom,
    selectedBank: bank,
    dispatcherSemantics: report.dispatcherSemantics,
    dispatchers: report.dispatchers.filter((d) => d.bank === bank),
    callSites: report.callSites.filter((s) => s.bank === bank),
    entryPointVerification: {},
    unknowns: {
      nullDispatchEntries: report.unknowns.nullDispatchEntries.filter((e) => e.bank === bank),
      unreachableCodeCandidates: report.unknowns.unreachableCodeCandidates.filter(
        (c) => c.regionId === id,
      ),
      unvisitedSummaries: report.unknowns.unvisitedSummaries[id]
        ? { [id]: report.unknowns.unvisitedSummaries[id] }
        : {},
      dataOnlyBanks: bank === 12 ? report.unknowns.dataOnlyBanks : [],
    },
    listings: [],
  };
  if (bank >= 13) {
    Object.assign(filtered, {
      fixed: report.fixed,
      bankSlice: report.fixed.bankSlices[id] || null,
    });
  } else {
    const key = `bank${String(bank).padStart(2, '0')}`;
    const entry = report.entryPointVerification[key] || null;
    if (entry) filtered.entryPointVerification[key] = entry;
    filtered.bank = report.banks[id] || null;
    if (report.banksDataOnly[id]) filtered.banksDataOnly = { [id]: report.banksDataOnly[id] };
  }
  return filtered;
}

export function computeRecovery(rom, outDir = DEFAULT_OUT_DIR) {
  // Analyze and keep raw results for listing generation.
  const base = buildBaseRegionsAndSites(rom);
  const regions = base.regions;
  const regionById = new Map(regions.map((r) => [r.id, r]));
  // Re-run the full analysis, then recompute traversal results? To avoid
  // duplicating the closure logic we reuse analyzeLoadedRom and re-run the
  // closure's final traversal for listing rendering from report entries/sites.
  const report = analyzeLoadedRom(rom);
  const jmpTables = buildJmpDispatchTables(rom);
  const results = {};
  for (const region of regions) {
    const entriesSet = new Set();
    if (region.id === 'fixed') {
      for (const e of report.fixed.entries) entriesSet.add(e);
    } else {
      const b = report.banks[region.id];
      if (b && b.recovered) {
        for (const e of b.entries) entriesSet.add(e);
      }
    }
    if (!entriesSet.size) continue;
    const entries = [...entriesSet].sort((a, b) => a - b);
    const dispatchSites = report.callSites.filter((s) => s.regionId === region.id);
    const jmpTable = jmpTables[region.id] || null;
    const result = traverseRegion(region, {
      entries,
      dispatchSites,
      dispatcherCopies: report.dispatchers,
      jmpTable,
      extraDataRanges: extraDataRangesForRegion(region.id),
    });
    result.entries = entries;
    const labelInfo = assignRegionLabels(
      entries,
      result.xrefs,
      result.dataRanges,
      region.windowStart,
      region.windowEnd,
    );
    result.labelMap = labelInfo.labelMap;
    result.labels = labelInfo.labels;
    result.labelCount = labelInfo.labelCount;
    const coverage = computeCoverage(region, result);
    coverage.labelCount = result.labelCount;
    coverage.entryCount = entries.length;
    result.coverage = coverage;
    results[region.id] = result;
  }
  const listings = buildFullListings(rom, report, results);
  report.listings = computeListingMetadata(listings);
  return { report, listings, results, regions, outDir };
}

export function runRecovery({ romPath = DEFAULT_ROM_PATH, outDir = DEFAULT_OUT_DIR, bank = null } = {}) {
  const rom = loadRom(romPath);
  if (bank !== null) {
    if (!Number.isInteger(bank) || bank < 0 || bank > 15) {
      throw new Error('--bank must be an integer between 0 and 15');
    }
    const { report, listings } = computeRecovery(rom, outDir);
    const id = bankRegionId(bank);
    // Filter listings to selected bank.
    const fileName = `bank-${String(bank).padStart(2, '0')}-recovered.asm`;
    let selectedListing = listings[fileName];
    if (!selectedListing) {
      // Banks 0-5 have no recovered code; synthesize a data-only/empty note.
      selectedListing = renderDataOnlyBankListing({
        rom,
        bank,
        details: 'no recovered code or dispatch tables in this bank; not part of fixed-bank OOW / dispatcher recovery',
      });
    }
    const filtered = makeFilteredReport(report, bank);
    filtered.listings = [
      {
        path: fileName,
        bytes: Buffer.byteLength(selectedListing, 'utf8'),
        sha256: sha256Hex(Buffer.from(selectedListing, 'utf8')),
      },
    ];
    if (bank >= 13) {
      filtered.bankSlice = report.fixed.bankSlices[id] || null;
    }
    const listingMap = { [fileName]: selectedListing };
    const writeResult = writeBankOutputs(outDir, bank, filtered, listingMap);
    return { rom, report: filtered, listings: listingMap, outDir: writeResult.outDir, files: writeResult.files, fullReport: report };
  }
  const { report, listings } = computeRecovery(rom, outDir);
  const writeResult = writeOutputs(outDir, report, listings);
  return { rom, report, listings, outDir: writeResult.outDir, files: writeResult.files };
}

export function parseArgs(argv) {
  const options = {
    romPath: DEFAULT_ROM_PATH,
    outDir: DEFAULT_OUT_DIR,
    bank: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--rom' || arg.startsWith('--rom=')) {
      let value;
      if (arg === '--rom') {
        if (i + 1 >= argv.length) throw new Error('--rom requires a path argument');
        value = argv[++i];
      } else {
        value = arg.slice('--rom='.length);
      }
      if (!value) throw new Error('--rom requires a non-empty path argument');
      options.romPath = value;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      let value;
      if (arg === '--out') {
        if (i + 1 >= argv.length) throw new Error('--out requires a directory argument');
        value = argv[++i];
      } else {
        value = arg.slice('--out='.length);
      }
      if (!value) throw new Error('--out requires a non-empty directory argument');
      options.outDir = path.resolve(process.cwd(), value);
    } else if (arg === '--bank' || arg.startsWith('--bank=')) {
      let value;
      if (arg === '--bank') {
        if (i + 1 >= argv.length) throw new Error('--bank requires an integer 0-15');
        value = argv[++i];
      } else {
        value = arg.slice('--bank='.length);
      }
      if (!/^\d+$/.test(value)) throw new Error(`--bank requires an integer 0-15, got "${value}"`);
      const bank = Number(value);
      if (!Number.isInteger(bank) || bank < 0 || bank > 15) {
        throw new Error('--bank must be between 0 and 15');
      }
      options.bank = bank;
    } else {
      throw new Error(`Unknown argument "${arg}" (try --help)`);
    }
  }
  return options;
}

function formatHumanSummary(result) {
  const lines = [];
  const report = result.report;
  if (report.selectedBank !== undefined) {
    lines.push(
      `${TOOL_NAME}: selected bank ${String(report.selectedBank).padStart(2, '0')} -> ${result.outDir}`,
    );
    for (const file of result.files) lines.push(`  wrote ${file.path} (${file.bytes} bytes)`);
    return `${lines.join('\n')}\n`;
  }
  lines.push(`${TOOL_NAME}: static computed-dispatch recovery`);
  lines.push(
    `ROM: ${report.rom.fileName} (${report.rom.fileSize} bytes, sha256 ${report.rom.sha256})`,
  );
  lines.push(
    `dispatchers: ${report.dispatcherCopies} copies (${report.dispatchers
      .map((d) => `bank${d.bank} $${hex4(d.address)}`)
      .join(', ')})`,
  );
  lines.push(
    `call sites: ${report.callSites.length} (${report.callSites
      .map((s) => `$${hex4(s.jsrAddress)}:${s.entryCount}`)
      .join(', ')})`,
  );
  const b = report.fixed.baseline.coverage;
  const a = report.fixed.coverage;
  lines.push(
    `fixed window: instructions ${b.instructionCount} -> ${a.instructionCount}; code bytes ${b.codeBytes} -> ${a.codeBytes}; ` +
      `coverage ${b.codePercent}% -> ${a.codePercent}%; conflicts ${b.conflictCount} -> ${a.conflictCount}; ` +
      `xrefs ${b.xrefCount} -> ${a.xrefCount}; labels ${b.labelCount} -> ${a.labelCount}`,
  );
  lines.push(
    `recovered: ${report.fixed.recoveredInstructionCount} new instructions / ${report.fixed.droppedInstructionCount} dropped table misdecodes; ` +
      `OOW xrefs ${report.fixed.oowXrefs.resolvedCount}/${report.fixed.oowXrefs.count} resolved`,
  );
  lines.push(
    `bank 7: ${report.entryPointVerification.bank07.jmpDispatchTable.summary.resolvedOrUnusedCount}/31 slots resolved/unused ` +
      `(${report.entryPointVerification.bank07.jmpDispatchTable.summary.jmpSlotCount} JMP, ${report.entryPointVerification.bank07.jmpDispatchTable.summary.unusedSlotCount} unused)`,
  );
  lines.push(
    `entry points: bank6=${report.entryPointVerification.bank06.verified} bank8=${report.entryPointVerification.bank08.verified} ` +
      `bank9=${report.entryPointVerification.bank09.verified} bank10=${report.entryPointVerification.bank10.verified} ` +
      `bank11=${report.entryPointVerification.bank11.verified} bank12=data-only`,
  );
  lines.push(`unknowns: ${report.unknowns.nullDispatchEntryCount} null dispatch entries, ${report.unknowns.unreachableCodeCandidateCount} unvisited code-like candidates`);
  lines.push(`output directory: ${result.outDir}`);
  for (const file of result.files) lines.push(`  wrote ${file.path} (${file.bytes} bytes)`);
  return `${lines.join('\n')}\n`;
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    fail(error.message);
    return 1;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    const result = runRecovery(options);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
    } else {
      process.stdout.write(formatHumanSummary(result));
    }
    return 0;
  } catch (error) {
    fail(error && error.message ? error.message : String(error));
    return 1;
  }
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

if (isMainModule()) {
  process.exitCode = main();
}

export default {
  TOOL_NAME,
  TOOL_VERSION,
  SCHEMA,
  DEFAULT_OUT_DIR,
  DISPATCHER_SIGNATURE,
  DISPATCHER_LENGTH,
  DISPATCHER_SEMANTICS,
  SELECTOR_BANKS,
  findSignatureOffsets,
  findDispatcherCopies,
  decodeInlineTable,
  buildRegions,
  findDispatchCallSites,
  buildJmpDispatchTables,
  traverseRegion,
  buildPredecessorMap,
  resolveBankContextAt,
  analyzeLoadedRom,
  computeRecovery,
  runRecovery,
  parseArgs,
  main,
};
