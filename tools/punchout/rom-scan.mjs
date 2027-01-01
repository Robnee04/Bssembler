#!/usr/bin/env node
// Stage 1 Punch-Out ROM reconnaissance scanner.
//
// Evidence-only static scan of the supplied iNES/NES 2.0 Punch-Out ROM:
//   - printable ASCII runs (grouped/deduplicated, all occurrences)
//   - pointer-like 16-bit little-endian tables (statistical candidates only)
//   - per-PRG-bank byte/run/entropy summaries
//   - speculative low-byte palette-like sequence candidates
//   - CHR statistics (ASCII/entropy only, no tile decoding)
//
// Writes deterministic scan.json + scan-report.md (UTF-8, LF, 2-space JSON).
// No network access, no dependencies beyond Node built-ins.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_ROM_PATH,
  ROM_IDENTITY,
  loadRom,
  readLe16,
  cpuAddressToPrgOffset,
  fileOffsetToCpuAddress,
} from './rom.mjs';

export const SCHEMA = 'punchout.rom-scan';
export const SCHEMA_VERSION = 1;
export const DEFAULT_MIN_STRING = 4;
export const DEFAULT_MIN_POINTERS = 4;
export const PRG_BANK_SIZE = 8192;
export const PRG_BANK_COUNT = 16;
export const PRG_TOTAL_SIZE = PRG_BANK_SIZE * PRG_BANK_COUNT;
export const DEFAULT_OUT_DIR = 'punchout-assets/analysis';
export const DEFAULT_HIGH_ENTROPY_THRESHOLD = 6.5;
export const DEFAULT_ENTROPY_BLOCK_SIZE = 256;
export const POINTER_TARGET_MIN = 0x8000;
export const POINTER_TARGET_MAX = 0xffff;
// MMC2 / mapper 9 PRG layout for this 16-bank (128 KiB) ROM:
//   banks 0..12 = switchable window at $8000-$9FFF (13 banks)
//   banks 13..15 = fixed at $A000-$FFFF (last three 8 KiB banks)
// Evidence: bank 13 begins with reset code (SEI/CLD/LDX #$FF/TXS/JMP $A1C4)
// matching RESET=$A000, and bank 15 ends with the NMI/RESET/IRQ vectors.
// This matches the corrected mapping in shared tools/punchout/rom.mjs
// (cpuAddressToPrgOffset/fileOffsetToCpuAddress), which is used directly for
// address conversion below.
export const SWITCHABLE_PRG_BANK_COUNT = 13;
export const FIXED_PRG_BANKS_FIRST = SWITCHABLE_PRG_BANK_COUNT;

const TOOL_REL_PATH = 'tools/punchout/rom-scan.mjs';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRINTABLE_MIN = 0x20;
const PRINTABLE_MAX = 0x7e;
const COMMON_TERMINATORS = new Set([0x00, 0xff, 0x0a, 0x0d]);

// ---------------------------------------------------------------------------
// Small deterministic formatting helpers
// ---------------------------------------------------------------------------

export function hex(value, width = 0) {
  if (value === null || value === undefined) return null;
  const s = Number(value).toString(16);
  return '0x' + (width > 0 ? s.padStart(width, '0') : s);
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function toBuffer(value, label = 'buffer') {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Buffer.from(value);
  throw new TypeError(`${label} must be a Buffer or Uint8Array`);
}

function clampNonNegativeInt(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`${label} must be a positive integer`);
  return n;
}

// ---------------------------------------------------------------------------
// PRG bank / CPU mapping helpers (MMC2 mapper 9 layout as encoded in rom.mjs)
// ---------------------------------------------------------------------------

/**
 * Map a PRG-relative offset (0..131071) to its 8 KiB bank, bank offset and CPU
 * address under the MMC2 mapper-9 banking model. Banks 0..11 map into the
 * switchable $8000-$9FFF window (caller assumes the bank is selected there);
 * banks 12..14 are fixed at $A000-$FFFF.
 */
export function mapPrgOffset(prgOffset) {
  if (!Number.isInteger(prgOffset) || prgOffset < 0 || prgOffset >= PRG_TOTAL_SIZE) {
    throw new RangeError(`PRG offset ${prgOffset} outside 0..${PRG_TOTAL_SIZE - 1}`);
  }
  const bank = Math.floor(prgOffset / PRG_BANK_SIZE);
  const bankOffset = prgOffset % PRG_BANK_SIZE;
  const cpuAddress = fileOffsetToCpuAddress(16 + prgOffset, 16);
  if (bank >= FIXED_PRG_BANKS_FIRST) {
    return {
      bank,
      bankOffset,
      cpuAddress,
      cpuAddressHex: hex(cpuAddress, 4),
      cpuRegion: 'fixed',
      cpuWindow: '$A000-$FFFF',
      fixedBank: bank,
      assumedSwitchableBank: null,
    };
  }
  return {
    bank,
    bankOffset,
    cpuAddress,
    cpuAddressHex: hex(cpuAddress, 4),
    cpuRegion: 'switchable',
    cpuWindow: '$8000-$9FFF',
    fixedBank: null,
    assumedSwitchableBank: bank,
  };
}

export function bankWindowDescription(bank) {
  if (bank >= FIXED_PRG_BANKS_FIRST) {
    const base = 0xa000 + (bank - FIXED_PRG_BANKS_FIRST) * PRG_BANK_SIZE;
    const end = base + PRG_BANK_SIZE - 1;
    return {
      cpuRegion: 'fixed',
      cpuWindow: `$${base.toString(16).toUpperCase()}-$${end.toString(16).toUpperCase()}`,
      cpuBase: base,
      cpuBaseHex: hex(base, 4),
      assumedSwitchableBank: null,
      fixedBank: bank,
    };
  }
  return {
    cpuRegion: 'switchable',
    cpuWindow: '$8000-$9FFF',
    cpuBase: 0x8000,
    cpuBaseHex: hex(0x8000, 4),
    assumedSwitchableBank: bank,
    fixedBank: null,
  };
}

// ---------------------------------------------------------------------------
// ASCII string scanning
// ---------------------------------------------------------------------------

/**
 * Scan printable ASCII runs (0x20-0x7E) across a PRG buffer.
 * Runs are split at 8 KiB PRG bank boundaries. A common terminator byte
 * (0x00, 0xFF, 0x0A, 0x0D) immediately after a run is recorded.
 *
 * Returns { minLength, summary, entries } where entries are grouped by text and
 * each entry lists every occurrence with file/PRG/bank/CPU info.
 */
export function scanStrings(buffer, {
  minLength = DEFAULT_MIN_STRING,
  prgFileOffset = 16,
  bankSize = PRG_BANK_SIZE,
  totalPrgSize = PRG_TOTAL_SIZE,
} = {}) {
  const buf = toBuffer(buffer, 'buffer');
  const minLen = clampNonNegativeInt(minLength, DEFAULT_MIN_STRING, 'minLength');
  if (!Number.isInteger(prgFileOffset) || prgFileOffset < 0) {
    throw new RangeError('prgFileOffset must be a non-negative integer');
  }
  if (!Number.isInteger(bankSize) || bankSize < 1) {
    throw new RangeError('bankSize must be a positive integer');
  }
  const occurrences = [];
  const step = Math.min(bankSize, PRG_BANK_SIZE);

  for (let bankStart = 0; bankStart < buf.length; bankStart += step) {
    const bankEnd = Math.min(buf.length, bankStart + step);
    let i = bankStart;
    while (i < bankEnd) {
      const byte = buf[i];
      if (byte >= PRINTABLE_MIN && byte <= PRINTABLE_MAX) {
        const start = i;
        while (i < bankEnd && buf[i] >= PRINTABLE_MIN && buf[i] <= PRINTABLE_MAX) i++;
        const length = i - start;
        if (length >= minLen) {
          const text = buf.toString('latin1', start, i);
          const nextByte = i < buf.length ? buf[i] : null;
          const terminator = nextByte !== null && COMMON_TERMINATORS.has(nextByte) ? nextByte : null;
          if (start >= totalPrgSize) {
            throw new RangeError(`String occurrence at PRG offset ${start} outside PRG model size ${totalPrgSize}`);
          }
          const map = mapPrgOffset(start);
          const fileOffset = prgFileOffset + start;
          occurrences.push({
            text,
            length,
            prgOffset: start,
            prgOffsetHex: hex(start, 5),
            fileOffset,
            fileOffsetHex: hex(fileOffset, 5),
            bank: map.bank,
            bankOffset: map.bankOffset,
            bankOffsetHex: hex(map.bankOffset, 4),
            cpuAddress: map.cpuAddress,
            cpuAddressHex: map.cpuAddressHex,
            cpuRegion: map.cpuRegion,
            cpuWindow: map.cpuWindow,
            assumedSwitchableBank: map.assumedSwitchableBank,
            terminator: terminator === null ? null : hex(terminator, 2),
          });
        }
      } else {
        i++;
      }
    }
  }

  const grouped = new Map();
  for (const occ of occurrences) {
    if (!grouped.has(occ.text)) grouped.set(occ.text, []);
    grouped.get(occ.text).push(occ);
  }
  const entries = [...grouped.entries()].map(([text, occs]) => {
    occs.sort((a, b) => a.prgOffset - b.prgOffset);
    return {
      text,
      length: text.length,
      occurrenceCount: occs.length,
      occurrences: occs,
    };
  });
  entries.sort((a, b) =>
    a.occurrences[0].prgOffset - b.occurrences[0].prgOffset ||
    (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));

  const byBank = {};
  const bankCounts = new Array(PRG_BANK_COUNT).fill(0);
  let totalOccurrenceBytes = 0;
  for (const occ of occurrences) {
    if (occ.bank >= 0 && occ.bank < bankCounts.length) bankCounts[occ.bank]++;
    totalOccurrenceBytes += occ.length;
  }
  for (let b = 0; b < bankCounts.length; b++) {
    if (bankCounts[b] > 0) byBank[String(b)] = bankCounts[b];
  }

  const summary = {
    minLength: minLen,
    occurrenceCount: occurrences.length,
    distinctCount: entries.length,
    distinctAtLeast5: entries.filter((e) => e.length >= 5).length,
    totalOccurrenceBytes,
    byBank,
  };
  return { minLength: minLen, summary, entries };
}

// ---------------------------------------------------------------------------
// Pointer-like 16-bit LE table scanning
// ---------------------------------------------------------------------------

function resolvePointerTarget(cpuAddress, prgFileOffset) {
  if (cpuAddress >= 0xa000) {
    const fixedBank = FIXED_PRG_BANKS_FIRST + Math.floor((cpuAddress - 0xa000) / PRG_BANK_SIZE);
    const bankOffset = (cpuAddress - 0xa000) % PRG_BANK_SIZE;
    const prgOffset = cpuAddressToPrgOffset(cpuAddress, 0);
    const fileOffset = prgFileOffset + prgOffset;
    return {
      cpuAddress,
      cpuAddressHex: hex(cpuAddress, 4),
      region: 'fixed',
      fixedBank,
      bankOffset,
      bankOffsetHex: hex(bankOffset, 4),
      prgOffset,
      prgOffsetHex: hex(prgOffset, 5),
      fileOffset,
      fileOffsetHex: hex(fileOffset, 5),
    };
  }
  const windowOffset = cpuAddress - 0x8000;
  return {
    cpuAddress,
    cpuAddressHex: hex(cpuAddress, 4),
    region: 'switchable',
    fixedBank: null,
    bankOffset: windowOffset,
    bankOffsetHex: hex(windowOffset, 4),
    prgOffset: null,
    prgOffsetHex: null,
    fileOffset: null,
    fileOffsetHex: null,
  };
}

function summarizePointerTargets(targets) {
  const fixedBanks = new Set();
  const fixedBankCounts = {};
  const uniqueAddresses = new Set();
  let fixedTargets = 0;
  let switchableTargets = 0;
  for (const target of targets) {
    uniqueAddresses.add(target.cpuAddress);
    if (target.region === 'fixed') {
      fixedTargets++;
      fixedBanks.add(target.fixedBank);
      fixedBankCounts[String(target.fixedBank)] = (fixedBankCounts[String(target.fixedBank)] || 0) + 1;
    } else {
      switchableTargets++;
    }
  }
  const total = targets.length;
  const distinctFixedBanks = [...fixedBanks].sort((a, b) => a - b);
  const fixedRatio = total > 0 ? fixedTargets / total : 0;
  // "clusters in fixed banks" = at least 75% of targets resolve directly into
  // one of the fixed $A000-$FFFF banks (banks 13..15). Heuristic only.
  const clustersInFixedBanks = total > 0 && fixedRatio >= 0.75;
  return {
    total,
    fixedTargets,
    switchableTargets,
    fixedRatio: round(fixedRatio, 6),
    distinctFixedBanks,
    fixedBankCounts,
    allTargetsFixed: fixedTargets === total,
    clustersInFixedBanks,
    clusterThreshold: 0.75,
    uniqueTargetCount: uniqueAddresses.size,
  };
}

/**
 * Find runs of >= minPointers consecutive little-endian 16-bit values that all
 * fall inside [minTarget, maxTarget] (default $8000-$FFFF, PRG space).
 * Even and odd byte alignments are scanned independently; only maximal runs are
 * reported. Results are "pointer-like candidates", not verified pointers.
 */
export function scanPointerCandidates(buffer, {
  minPointers = DEFAULT_MIN_POINTERS,
  minTarget = POINTER_TARGET_MIN,
  maxTarget = POINTER_TARGET_MAX,
  prgFileOffset = 16,
} = {}) {
  const buf = toBuffer(buffer, 'buffer');
  const minRun = clampNonNegativeInt(minPointers, DEFAULT_MIN_POINTERS, 'minPointers');
  if (!Number.isInteger(minTarget) || !Number.isInteger(maxTarget) ||
      minTarget < 0 || maxTarget > 0xffff || minTarget > maxTarget) {
    throw new RangeError(`Invalid pointer target range ${minTarget}..${maxTarget}`);
  }
  if (!Number.isInteger(prgFileOffset) || prgFileOffset < 0) {
    throw new RangeError('prgFileOffset must be a non-negative integer');
  }

  const rangeSize = maxTarget - minTarget + 1;
  const randomPairProbability = rangeSize / 65536;
  const candidates = [];
  const perParity = [];
  let totalSlots = 0;
  let totalValidSlots = 0;
  let expectedEmpiricalTotal = 0;
  let expectedRandomTotal = 0;
  let evenCandidates = 0;
  let oddCandidates = 0;

  for (const parity of [0, 1]) {
    const slots = [];
    for (let off = parity; off + 1 < buf.length; off += 2) {
      const value = readLe16(buf, off);
      slots.push({ off, value, valid: value >= minTarget && value <= maxTarget });
    }
    const validSlots = slots.filter((s) => s.valid).length;
    const rate = slots.length > 0 ? validSlots / slots.length : 0;
    const expectedWindows = slots.length >= minRun
      ? (slots.length - minRun + 1) * Math.pow(rate, minRun)
      : 0;
    const expectedRandomWindows = slots.length >= minRun
      ? (slots.length - minRun + 1) * Math.pow(randomPairProbability, minRun)
      : 0;
    totalSlots += slots.length;
    totalValidSlots += validSlots;
    expectedEmpiricalTotal += expectedWindows;
    expectedRandomTotal += expectedRandomWindows;

    let candidateRunCount = 0;
    let candidateTargetCount = 0;
    let i = 0;
    while (i < slots.length) {
      if (!slots[i].valid) {
        i++;
        continue;
      }
      let j = i;
      while (j < slots.length && slots[j].valid) j++;
      const runLength = j - i;
      if (runLength >= minRun) {
        const startOffset = slots[i].off;
        if (startOffset >= PRG_TOTAL_SIZE) {
          throw new RangeError(`Pointer candidate at PRG offset ${startOffset} outside PRG model`);
        }
        const map = mapPrgOffset(startOffset);
        const targets = [];
        for (let k = i; k < j; k++) {
          const resolved = resolvePointerTarget(slots[k].value, prgFileOffset);
          targets.push(resolved);
        }
        const endOffset = slots[j - 1].off;
        const startBank = mapPrgOffset(startOffset).bank;
        const endBank = mapPrgOffset(Math.min(endOffset, PRG_TOTAL_SIZE - 1)).bank;
        const fileOffset = prgFileOffset + startOffset;
        const candidate = {
          fileOffset,
          fileOffsetHex: hex(fileOffset, 5),
          prgOffset: startOffset,
          prgOffsetHex: hex(startOffset, 5),
          bank: startBank,
          cpuAddress: map.cpuAddress,
          cpuAddressHex: map.cpuAddressHex,
          cpuRegion: map.cpuRegion,
          cpuWindow: map.cpuWindow,
          alignment: parity === 0 ? 'even' : 'odd',
          byteAlignment: parity,
          count: runLength,
          byteLength: runLength * 2,
          crossesBankBoundary: startBank !== endBank,
          targets,
          targetSummary: summarizePointerTargets(targets),
        };
        candidates.push(candidate);
        candidateRunCount++;
        candidateTargetCount += runLength;
        if (parity === 0) evenCandidates++; else oddCandidates++;
      }
      i = j;
    }

    perParity.push({
      parity,
      alignment: parity === 0 ? 'even' : 'odd',
      slotCount: slots.length,
      validSlotCount: validSlots,
      validPairRate: round(rate, 6),
      expectedWindowsAtMin: round(expectedWindows, 3),
      expectedRandomWindowsAtMin: round(expectedRandomWindows, 3),
      candidateRunCount,
      candidateTargetCount,
    });
  }

  candidates.sort((a, b) =>
    a.prgOffset - b.prgOffset ||
    a.byteAlignment - b.byteAlignment);

  const totalValidRate = totalSlots > 0 ? totalValidSlots / totalSlots : 0;
  const candidateTargetCount = candidates.reduce((sum, c) => sum + c.count, 0);
  const summary = {
    minPointers: minRun,
    targetRange: {
      min: minTarget,
      minHex: hex(minTarget, 4),
      max: maxTarget,
      maxHex: hex(maxTarget, 4),
      size: rangeSize,
      randomPairProbability: round(randomPairProbability, 6),
    },
    totalSlots,
    totalValidSlots,
    validPairRate: round(totalValidRate, 6),
    expectedWindowsAtMinEmpirical: round(expectedEmpiricalTotal, 3),
    expectedWindowsAtMinRandom: round(expectedRandomTotal, 3),
    candidateCount: candidates.length,
    evenCandidateCount: evenCandidates,
    oddCandidateCount: oddCandidates,
    candidateTargetCount,
    enrichmentVsEmpirical: expectedEmpiricalTotal > 0
      ? round(candidates.length / expectedEmpiricalTotal, 4) : null,
    enrichmentVsRandom: expectedRandomTotal > 0
      ? round(candidates.length / expectedRandomTotal, 4) : null,
    perParity,
    interpretation:
      'Pointer-like candidates are statistical only. Random bytes hit $8000-$FFFF with probability 0.5 per LE16 pair, so the default 4-entry run threshold has a high noise floor; use counts, alignment, target clustering and disassembly before trusting a table.',
  };
  return { summary, candidates };
}

// ---------------------------------------------------------------------------
// Per-bank byte / run / entropy summaries
// ---------------------------------------------------------------------------

export function shannonEntropy(slice) {
  if (!slice || slice.length === 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < slice.length; i++) counts[slice[i]]++;
  let entropy = 0;
  const total = slice.length;
  for (let i = 0; i < 256; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function summarizeRepeatedRun(run) {
  if (!run) return null;
  return {
    byte: run.byte,
    byteHex: run.byteHex,
    length: run.length,
    prgOffset: run.prgOffset,
    prgOffsetHex: hex(run.prgOffset, 5),
    fileOffset: run.fileOffset,
    fileOffsetHex: hex(run.fileOffset, 5),
  };
}

export function summarizePrgBank(prg, bank, {
  prgFileOffset = 16,
  entropyBlockSize = DEFAULT_ENTROPY_BLOCK_SIZE,
  highEntropyThreshold = DEFAULT_HIGH_ENTROPY_THRESHOLD,
} = {}) {
  const buf = toBuffer(prg, 'prg');
  const start = bank * PRG_BANK_SIZE;
  const end = Math.min(buf.length, start + PRG_BANK_SIZE);
  if (start >= buf.length) throw new RangeError(`PRG bank ${bank} outside buffer of ${buf.length} bytes`);
  const slice = buf.subarray(start, end);
  const len = slice.length;
  const prgStart = start;
  const fileStart = prgFileOffset + start;
  const window = bankWindowDescription(bank);

  let zeroBytes = 0;
  let zeroRunsAtLeast4 = 0;
  let longestZero = { length: 0, prgOffset: null, fileOffset: null };
  for (let i = 0; i < len;) {
    if (slice[i] !== 0) { i++; continue; }
    const runStart = i;
    while (i < len && slice[i] === 0) i++;
    const runLength = i - runStart;
    zeroBytes += runLength;
    if (runLength >= 4) zeroRunsAtLeast4++;
    if (runLength > longestZero.length) {
      longestZero = {
        length: runLength,
        prgOffset: prgStart + runStart,
        fileOffset: prgFileOffset + prgStart + runStart,
      };
    }
  }

  let repeatedRunsAtLeast4 = 0;
  let repeatedRunsAtLeast4NonZero = 0;
  let longestRepeated = null;
  let longestNonZeroRepeated = null;
  const repeatedAtLeast4 = [];
  for (let i = 0; i < len;) {
    const runStart = i;
    const byte = slice[i];
    while (i < len && slice[i] === byte) i++;
    const runLength = i - runStart;
    const run = {
      byte,
      byteHex: hex(byte, 2),
      length: runLength,
      prgOffset: prgStart + runStart,
      fileOffset: prgFileOffset + prgStart + runStart,
    };
    if (!longestRepeated || runLength > longestRepeated.length) longestRepeated = run;
    if (byte !== 0 && (!longestNonZeroRepeated || runLength > longestNonZeroRepeated.length)) {
      longestNonZeroRepeated = run;
    }
    if (runLength >= 4) {
      repeatedRunsAtLeast4++;
      if (byte !== 0) repeatedRunsAtLeast4NonZero++;
      repeatedAtLeast4.push(run);
    }
  }
  repeatedAtLeast4.sort((a, b) => b.length - a.length || a.prgOffset - b.prgOffset);
  const topRepeatedRuns = repeatedAtLeast4.slice(0, 5).map(summarizeRepeatedRun);

  let printableAsciiBytes = 0;
  for (let i = 0; i < len; i++) {
    const b = slice[i];
    if (b >= PRINTABLE_MIN && b <= PRINTABLE_MAX) printableAsciiBytes++;
  }

  const blockSize = clampNonNegativeInt(entropyBlockSize, DEFAULT_ENTROPY_BLOCK_SIZE, 'entropyBlockSize');
  const entropyThreshold = Number.isFinite(highEntropyThreshold)
    ? highEntropyThreshold : DEFAULT_HIGH_ENTROPY_THRESHOLD;
  let maxEntropyBlock = null;
  const highEntropyBlocks = [];
  for (let blockStart = 0; blockStart < len; blockStart += blockSize) {
    const blockEnd = Math.min(len, blockStart + blockSize);
    const entropy = shannonEntropy(slice.subarray(blockStart, blockEnd));
    const block = {
      entropy: round(entropy, 4),
      prgOffset: prgStart + blockStart,
      prgOffsetHex: hex(prgStart + blockStart, 5),
      fileOffset: prgFileOffset + prgStart + blockStart,
      fileOffsetHex: hex(prgFileOffset + prgStart + blockStart, 5),
      size: blockEnd - blockStart,
    };
    if (!maxEntropyBlock || entropy > maxEntropyBlock.entropy) maxEntropyBlock = block;
    if (entropy >= entropyThreshold) highEntropyBlocks.push(block);
  }

  return {
    bank,
    prgStart,
    prgStartHex: hex(prgStart, 5),
    prgEnd: end - 1,
    prgEndHex: hex(end - 1, 5),
    fileStart,
    fileStartHex: hex(fileStart, 5),
    fileEnd: fileStart + len - 1,
    fileEndHex: hex(fileStart + len - 1, 5),
    size: len,
    cpuRegion: window.cpuRegion,
    cpuWindow: window.cpuWindow,
    cpuBase: window.cpuBase,
    cpuBaseHex: window.cpuBaseHex,
    assumedSwitchableBank: window.assumedSwitchableBank,
    fixedBank: window.fixedBank,
    entropyBitsPerByte: round(shannonEntropy(slice), 4),
    zeroBytes,
    zeroRatio: len > 0 ? round(zeroBytes / len, 6) : 0,
    longestZeroRun: {
      length: longestZero.length,
      prgOffset: longestZero.prgOffset,
      prgOffsetHex: hex(longestZero.prgOffset, 5),
      fileOffset: longestZero.fileOffset,
      fileOffsetHex: hex(longestZero.fileOffset, 5),
    },
    zeroRunsAtLeast4,
    longestRepeatedRun: summarizeRepeatedRun(longestRepeated),
    longestNonZeroRepeatedRun: summarizeRepeatedRun(longestNonZeroRepeated),
    repeatedRunsAtLeast4,
    repeatedRunsAtLeast4NonZero,
    topRepeatedRuns,
    printableAsciiBytes,
    printableAsciiRatio: len > 0 ? round(printableAsciiBytes / len, 6) : 0,
    entropyBlocks: {
      blockSize,
      thresholdBitsPerByte: entropyThreshold,
      count: highEntropyBlocks.length,
      blocks: highEntropyBlocks,
      maxBlock: maxEntropyBlock,
    },
    stringOccurrences: 0,
  };
}

export function summarizePrgBanks(prg, options = {}) {
  const buf = toBuffer(prg, 'prg');
  const bankCount = Math.ceil(buf.length / PRG_BANK_SIZE);
  const banks = [];
  for (let bank = 0; bank < bankCount; bank++) {
    banks.push(summarizePrgBank(buf, bank, options));
  }
  return banks;
}

// ---------------------------------------------------------------------------
// Palette-like sequence candidates (speculative, objective byte test only)
// ---------------------------------------------------------------------------

export function scanPaletteLikeCandidates(buffer, {
  prgFileOffset = 16,
  minLength = 16,
  maxByte = 0x3f,
  minDistinct = 4,
  maxZeroRatio = 0.25,
  previewBytes = 64,
} = {}) {
  const buf = toBuffer(buffer, 'buffer');
  const minLen = clampNonNegativeInt(minLength, 16, 'minLength');
  if (!Number.isInteger(maxByte) || maxByte < 0 || maxByte > 0xff) {
    throw new RangeError('maxByte must be 0..255');
  }
  if (!Number.isInteger(minDistinct) || minDistinct < 1) {
    throw new RangeError('minDistinct must be a positive integer');
  }
  if (!Number.isFinite(maxZeroRatio) || maxZeroRatio < 0 || maxZeroRatio > 1) {
    throw new RangeError('maxZeroRatio must be 0..1');
  }
  const candidates = [];
  for (let bankStart = 0; bankStart < buf.length; bankStart += PRG_BANK_SIZE) {
    const bankEnd = Math.min(buf.length, bankStart + PRG_BANK_SIZE);
    let i = bankStart;
    while (i < bankEnd) {
      if (buf[i] > maxByte) { i++; continue; }
      const start = i;
      while (i < bankEnd && buf[i] <= maxByte) i++;
      const length = i - start;
      if (length < minLen) continue;
      const seen = new Set();
      let zeroCount = 0;
      for (let k = start; k < i; k++) {
        seen.add(buf[k]);
        if (buf[k] === 0) zeroCount++;
      }
      const zeroRatio = zeroCount / length;
      if (seen.size < minDistinct || zeroRatio > maxZeroRatio) continue;
      if (start >= PRG_TOTAL_SIZE) continue;
      const map = mapPrgOffset(start);
      const fileOffset = prgFileOffset + start;
      const previewLength = Math.min(length, previewBytes);
      candidates.push({
        fileOffset,
        fileOffsetHex: hex(fileOffset, 5),
        prgOffset: start,
        prgOffsetHex: hex(start, 5),
        bank: map.bank,
        bankOffset: map.bankOffset,
        bankOffsetHex: hex(map.bankOffset, 4),
        cpuAddress: map.cpuAddress,
        cpuAddressHex: map.cpuAddressHex,
        cpuRegion: map.cpuRegion,
        length,
        distinctValues: seen.size,
        zeroCount,
        zeroRatio: round(zeroRatio, 6),
        valuesHex: buf.subarray(start, start + previewLength).toString('hex').match(/../g).join(' '),
        valuesPreviewLength: previewLength,
        valuesTruncated: previewLength < length,
      });
    }
  }
  candidates.sort((a, b) => a.prgOffset - b.prgOffset);
  const summary = {
    speculative: true,
    criteria: {
      minLength: minLen,
      maxByte,
      maxByteHex: hex(maxByte, 2),
      minDistinct,
      maxZeroRatio,
      note: 'Objective heuristic: maximal runs of bytes <= maxByte (NES palette indices are often 0x00-0x3F). Not a palette-table format claim.',
    },
    candidateCount: candidates.length,
  };
  return { summary, candidates };
}

// ---------------------------------------------------------------------------
// CHR stats (informational only)
// ---------------------------------------------------------------------------

export function scanChrStats(chr, { minString = DEFAULT_MIN_STRING } = {}) {
  const buf = toBuffer(chr, 'chr');
  const minLen = clampNonNegativeInt(minString, DEFAULT_MIN_STRING, 'minString');
  let printableAsciiBytes = 0;
  let zeroBytes = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b >= PRINTABLE_MIN && b <= PRINTABLE_MAX) printableAsciiBytes++;
    if (b === 0) zeroBytes++;
  }
  const seen = new Set();
  let asciiRuns = 0;
  let longestAsciiRun = null;
  for (let i = 0; i < buf.length;) {
    if (buf[i] < PRINTABLE_MIN || buf[i] > PRINTABLE_MAX) { i++; continue; }
    const start = i;
    while (i < buf.length && buf[i] >= PRINTABLE_MIN && buf[i] <= PRINTABLE_MAX) i++;
    const length = i - start;
    if (length >= minLen) {
      asciiRuns++;
      const text = buf.toString('latin1', start, i);
      seen.add(text);
      if (!longestAsciiRun || length > longestAsciiRun.length) {
        longestAsciiRun = {
          length,
          chrOffset: start,
          chrOffsetHex: hex(start, 5),
          bank4k: Math.floor(start / 4096),
        };
      }
    }
  }
  return {
    size: buf.length,
    entropyBitsPerByte: round(shannonEntropy(buf), 4),
    zeroBytes,
    zeroRatio: buf.length > 0 ? round(zeroBytes / buf.length, 6) : 0,
    printableAsciiBytes,
    printableAsciiRatio: buf.length > 0 ? round(printableAsciiBytes / buf.length, 6) : 0,
    asciiRunsMinLength: minLen,
    asciiRuns,
    distinctAsciiRuns: seen.size,
    longestAsciiRun,
  };
}

// ---------------------------------------------------------------------------
// Full ROM scan
// ---------------------------------------------------------------------------

function romIdentitySummary(rom) {
  const header = rom.header || {};
  const matchesFrozenIdentity =
    rom.bytes.length === ROM_IDENTITY.fileSize &&
    header.mapper === ROM_IDENTITY.mapper &&
    rom.prg.length === ROM_IDENTITY.prgSize &&
    rom.chr.length === ROM_IDENTITY.chrSize &&
    rom.prgBanks.length === ROM_IDENTITY.prgBanks &&
    rom.chrBanks.length === ROM_IDENTITY.chrBanks &&
    rom.sha1 === ROM_IDENTITY.sha1 &&
    rom.md5 === ROM_IDENTITY.md5 &&
    rom.sha256 === ROM_IDENTITY.sha256;
  const vectors = {
    nmi: readLe16(rom.prg, rom.prg.length - 6),
    reset: readLe16(rom.prg, rom.prg.length - 4),
    irq: readLe16(rom.prg, rom.prg.length - 2),
  };
  return {
    fileName: path.basename(rom.path || ROM_IDENTITY.fileName),
    fileSize: rom.bytes.length,
    format: header.format,
    mapper: header.mapper,
    submapper: header.submapper,
    mirroring: header.mirroring,
    mirroringBit: header.mirroringBit,
    battery: header.battery,
    trainer: header.trainer,
    prgSize: rom.prg.length,
    chrSize: rom.chr.length,
    prgBanks: rom.prgBanks.length,
    chrBanks: rom.chrBanks.length,
    prgBankSize: PRG_BANK_SIZE,
    chrBankSize: rom.chrBankSize || 4096,
    prgFileOffset: header.prgOffset,
    chrFileOffset: header.chrOffset,
    vectorAddresses: {
      nmi: { value: vectors.nmi, hex: hex(vectors.nmi, 4) },
      reset: { value: vectors.reset, hex: hex(vectors.reset, 4) },
      irq: { value: vectors.irq, hex: hex(vectors.irq, 4) },
    },
    hashes: {
      sha1: rom.sha1,
      md5: rom.md5,
      sha256: rom.sha256,
      prgSha256: rom.prgSha256,
      chrSha256: rom.chrSha256,
    },
    matchesFrozenIdentity,
  };
}

export function scanRom(rom, {
  minString = DEFAULT_MIN_STRING,
  minPointers = DEFAULT_MIN_POINTERS,
  entropyBlockSize = DEFAULT_ENTROPY_BLOCK_SIZE,
  highEntropyThreshold = DEFAULT_HIGH_ENTROPY_THRESHOLD,
  paletteLike = {},
} = {}) {
  if (!rom || !Buffer.isBuffer(rom.prg) || !Buffer.isBuffer(rom.chr) || !rom.header) {
    throw new TypeError('scanRom expects a ROM object from tools/punchout/rom.mjs loadRom()');
  }
  const minStr = clampNonNegativeInt(minString, DEFAULT_MIN_STRING, 'minString');
  const minPtr = clampNonNegativeInt(minPointers, DEFAULT_MIN_POINTERS, 'minPointers');
  const prgFileOffset = rom.header.prgOffset;

  const strings = scanStrings(rom.prg, { minLength: minStr, prgFileOffset });
  const pointerCandidates = scanPointerCandidates(rom.prg, {
    minPointers: minPtr,
    prgFileOffset,
  });
  const prgBanks = summarizePrgBanks(rom.prg, {
    prgFileOffset,
    entropyBlockSize,
    highEntropyThreshold,
  });
  for (const entry of strings.entries) {
    for (const occ of entry.occurrences) {
      if (occ.bank >= 0 && occ.bank < prgBanks.length) prgBanks[occ.bank].stringOccurrences++;
    }
  }
  const palette = scanPaletteLikeCandidates(rom.prg, {
    prgFileOffset,
    ...paletteLike,
  });
  const chrStats = scanChrStats(rom.chr, { minString: minStr });

  return {
    schema: SCHEMA,
    schemaVersion: SCHEMA_VERSION,
    tool: TOOL_REL_PATH,
    rom: romIdentitySummary(rom),
    options: {
      minString: minStr,
      minPointers: minPtr,
      entropyBlockSize,
      highEntropyThreshold,
      pointerTargetRange: { min: POINTER_TARGET_MIN, max: POINTER_TARGET_MAX },
      paletteLike: palette.summary.criteria,
      deterministic: true,
      notes: 'Evidence-only reconnaissance; pointer-like and palette-like candidates are heuristics, not format claims.',
    },
    strings: {
      summary: strings.summary,
      entries: strings.entries,
    },
    pointerCandidates,
    prgBanks,
    paletteLikeCandidates: palette,
    chrStats,
  };
}

// ---------------------------------------------------------------------------
// Markdown report
// ---------------------------------------------------------------------------

function markdownCodeSpan(text) {
  const runs = text.match(/`+/g) || [];
  const maxRun = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(1, maxRun + 1));
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function markdownCell(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function roundTo(value, digits = 3) {
  return Number(value).toFixed(digits);
}

function stringNotability(text) {
  const trimmed = text.trim();
  if (trimmed.length < 6) return { notable: false, letters: 0, score: 0 };
  let letters = 0;
  let digits = 0;
  let spaces = 0;
  let vowels = 0;
  let other = 0;
  const distinctLetters = new Set();
  let maxSameCharRun = 0;
  let currentRunChar = '';
  let currentRunLength = 0;
  const allowedPunctuation = " .-!'\":,&?";
  for (const ch of trimmed) {
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      letters++;
      const lower = ch.toLowerCase();
      distinctLetters.add(lower);
      if ('aeiou'.includes(lower)) vowels++;
    } else if (ch >= '0' && ch <= '9') {
      digits++;
    } else if (ch === ' ') {
      spaces++;
    } else if (allowedPunctuation.includes(ch)) {
      // Common title/copyright punctuation is neutral for word-shape scoring.
    } else {
      other++;
    }
    if (ch === currentRunChar) currentRunLength++;
    else { currentRunChar = ch; currentRunLength = 1; }
    if (currentRunLength > maxSameCharRun) maxSameCharRun = currentRunLength;
  }
  const letterRatio = letters / trimmed.length;
  const vowelRatio = letters > 0 ? vowels / letters : 0;
  // Conservative word-shape heuristic intended to surface obvious title/text
  // strings without hardcoding any expected content. False positives are
  // expected; the full distinct string list is always printed separately.
  const notable =
    letters >= 4 &&
    distinctLetters.size >= 4 &&
    vowelRatio >= 0.2 &&
    vowelRatio <= 0.7 &&
    letterRatio >= 0.55 &&
    maxSameCharRun <= 2 &&
    other === 0;
  const score = letters * 2 + spaces + (notable ? 100 : 0) + trimmed.length * 0.1 -
    (maxSameCharRun > 2 ? maxSameCharRun : 0);
  return { notable, letters, score, digits, other };
}

export function renderScanReport(scan) {
  const lines = [];
  const push = (line = '') => lines.push(line);
  const rom = scan.rom;
  const summary = scan.strings.summary;
  const ptr = scan.pointerCandidates;

  push('# Punch-Out ROM Scan Report');
  push();
  push(`Evidence-only reconnaissance generated by \`${scan.tool}\` (schema \`${scan.schema}\` version ${scan.schemaVersion}).`);
  push('Pointer-like tables, palette-like runs and entropy spikes are heuristic candidates, not verified format claims.');
  push();
  push('## ROM identity');
  push();
  push('| Field | Value |');
  push('| --- | --- |');
  push(`| File name | \`${markdownCell(rom.fileName)}\` |`);
  push(`| File size | ${rom.fileSize} bytes (${hex(rom.fileSize, 6)}) |`);
  push(`| Format / mapper | ${rom.format} / mapper ${rom.mapper} (submapper ${rom.submapper}) |`);
  push(`| Mirroring / battery / trainer | ${rom.mirroring} / ${rom.battery} / ${rom.trainer} |`);
  push(`| PRG | ${rom.prgSize} bytes = ${rom.prgBanks} x ${rom.prgBankSize} (file offset ${rom.prgFileOffset}) |`);
  push(`| CHR | ${rom.chrSize} bytes = ${rom.chrBanks} x ${rom.chrBankSize} (file offset ${rom.chrFileOffset}) |`);
  push(`| Vectors | NMI ${rom.vectorAddresses.nmi.hex}, RESET ${rom.vectorAddresses.reset.hex}, IRQ ${rom.vectorAddresses.irq.hex} |`);
  push(`| SHA-1 | \`${rom.hashes.sha1}\` |`);
  push(`| MD5 | \`${rom.hashes.md5}\` |`);
  push(`| SHA-256 | \`${rom.hashes.sha256}\` |`);
  push(`| PRG SHA-256 | \`${rom.hashes.prgSha256}\` |`);
  push(`| CHR SHA-256 | \`${rom.hashes.chrSha256}\` |`);
  push(`| Matches frozen Rev 1 identity | ${rom.matchesFrozenIdentity ? 'yes' : 'NO'} |`);
  push();
  push('## Scan options');
  push();
  push(`- minString = ${scan.options.minString}`);
  push(`- minPointers = ${scan.options.minPointers}`);
  push(`- pointer target range = ${hex(scan.options.pointerTargetRange.min, 4)}-${hex(scan.options.pointerTargetRange.max, 4)}`);
  push(`- entropy block size = ${scan.options.entropyBlockSize} bytes; high-entropy threshold = ${scan.options.highEntropyThreshold} bits/byte`);
  push(`- palette-like criteria: minLength=${scan.options.paletteLike.minLength}, maxByte<=${scan.options.paletteLike.maxByteHex}, minDistinct=${scan.options.paletteLike.minDistinct}, maxZeroRatio=${scan.options.paletteLike.maxZeroRatio} (speculative)`);
  push();

  // PRG bank summaries ------------------------------------------------------
  push('## PRG bank summaries');
  push();
  push('CPU window is the MMC2 mapper-9 mapping used by this scanner: banks 0-12 appear at switchable `$8000-$9FFF` when selected; banks 13-15 are fixed at `$A000-$FFFF` (last three 8 KiB banks).');
  push();
  push('| Bank | CPU window | Entropy (b/B) | Zero % | Longest zero run | Longest repeated byte run | Repeated runs >=4 | Max 256B entropy | High-entropy blocks | Printable % | String occ. |');
  push('| ---: | --- | ---: | ---: | --- | --- | ---: | --- | ---: | ---: | ---: |');
  for (const b of scan.prgBanks) {
    const zeroRun = b.longestZeroRun.length > 0
      ? `${b.longestZeroRun.length} @ PRG ${b.longestZeroRun.prgOffsetHex} (file ${b.longestZeroRun.fileOffsetHex})`
      : '-';
    const rep = b.longestRepeatedRun
      ? `0x${b.longestRepeatedRun.byte.toString(16).padStart(2, '0')} x${b.longestRepeatedRun.length} @ PRG ${b.longestRepeatedRun.prgOffsetHex}`
      : '-';
    const maxBlock = b.entropyBlocks.maxBlock
      ? `${roundTo(b.entropyBlocks.maxBlock.entropy, 4)} @ PRG ${b.entropyBlocks.maxBlock.prgOffsetHex}`
      : '-';
    push(`| ${b.bank} | ${b.cpuRegion}: ${b.cpuWindow} | ${roundTo(b.entropyBitsPerByte, 4)} | ${roundTo(b.zeroRatio * 100, 2)} | ${zeroRun} | ${rep} | ${b.repeatedRunsAtLeast4} | ${maxBlock} | ${b.entropyBlocks.count} | ${roundTo(b.printableAsciiRatio * 100, 2)} | ${b.stringOccurrences} |`);
  }
  push();
  push('### Per-bank repeated-run / high-entropy evidence');
  push();
  for (const b of scan.prgBanks) {
    if (b.topRepeatedRuns.length === 0 && b.entropyBlocks.count === 0) continue;
    const parts = [];
    if (b.topRepeatedRuns.length > 0) {
      parts.push('top repeated: ' + b.topRepeatedRuns.map((r) =>
        `${r.byteHex}x${r.length}@PRG${r.prgOffsetHex}/file${r.fileOffsetHex}`).join(', '));
    }
    if (b.entropyBlocks.count > 0) {
      parts.push(`high-entropy blocks (>=${b.entropyBlocks.thresholdBitsPerByte} b/B): ` +
        b.entropyBlocks.blocks.map((blk) =>
          `PRG${blk.prgOffsetHex}/${blk.entropy.toFixed(3)}`).join(', '));
    }
    push(`- Bank ${b.bank} (${b.cpuWindow}): ${parts.join('; ')}`);
  }
  push();

  // Strings -----------------------------------------------------------------
  push('## ASCII strings');
  push();
  push(`- Occurrences: ${summary.occurrenceCount} (total characters ${summary.totalOccurrenceBytes})`);
  push(`- Distinct strings: ${summary.distinctCount} (minimum length ${summary.minLength})`);
  push(`- Distinct strings of length >= 5: ${summary.distinctAtLeast5}`);
  const bankStringParts = Object.entries(summary.byBank).map(([bank, count]) => `bank ${bank}: ${count}`);
  push(`- Occurrences by bank: ${bankStringParts.length ? bankStringParts.join(', ') : '(none)'}`);
  push();

  const allEntries = scan.strings.entries;
  const atLeast5 = allEntries.filter((entry) => entry.length >= 5);
  const notable = atLeast5
    .map((entry) => ({ entry, info: stringNotability(entry.text) }))
    .filter(({ info }) => info.notable)
    .sort((a, b) =>
      b.info.score - a.info.score ||
      b.entry.length - a.entry.length ||
      a.entry.occurrences[0].prgOffset - b.entry.occurrences[0].prgOffset);

  push('### Notable human-readable strings (heuristic ranking)');
  push();
  push('_Word-shape heuristic (letters/vowels/distinct letters, length >= 6, allowed punctuation); false positives are possible — treat as leads, not verified text tables._');
  push();
  if (notable.length === 0) {
    push('_None passed the word-shape heuristic._');
  } else {
    push('| Len | Count | First PRG offset | First file offset | Text |');
    push('| ---: | ---: | --- | --- | --- |');
    for (const { entry } of notable.slice(0, 60)) {
      const first = entry.occurrences[0];
      push(`| ${entry.length} | ${entry.occurrenceCount} | ${first.prgOffsetHex} | ${first.fileOffsetHex} | ${markdownCell(markdownCodeSpan(entry.text))} |`);
    }
    if (notable.length > 60) push(`\n_(${notable.length - 60} more notable entries omitted; see scan.json.)_`);
  }
  push();
  push('### All distinct strings of length >= 5');
  push();
  if (atLeast5.length === 0) {
    push('_No distinct strings of length >= 5._');
  } else {
    push('| Len | Count | First PRG offset | First file offset | Bank | Text |');
    push('| ---: | ---: | --- | --- | ---: | --- |');
    const sortedEntries = [...atLeast5].sort((a, b) =>
      b.length - a.length ||
      a.occurrences[0].prgOffset - b.occurrences[0].prgOffset ||
      (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
    for (const entry of sortedEntries) {
      const first = entry.occurrences[0];
      push(`| ${entry.length} | ${entry.occurrenceCount} | ${first.prgOffsetHex} | ${first.fileOffsetHex} | ${first.bank} | ${markdownCell(markdownCodeSpan(entry.text))} |`);
    }
  }
  push();

  // Pointer candidates ------------------------------------------------------
  push('## Pointer-like 16-bit LE table candidates');
  push();
  push('Heuristic only: a run is >= minPointers consecutive LE16 values that all resolve into `$8000-$FFFF`.');
  push(ptr.summary.interpretation);
  push();
  push(`- Target range: ${ptr.summary.targetRange.minHex}-${ptr.summary.targetRange.maxHex} ` +
    `(random pair hit probability ${ptr.summary.targetRange.randomPairProbability})`);
  push(`- LE16 slots scanned (both parities): ${ptr.summary.totalSlots}; valid pairs: ${ptr.summary.totalValidSlots} ` +
    `(empirical pair rate ${ptr.summary.validPairRate}); observed candidates: ${ptr.summary.candidateCount} ` +
    `(even ${ptr.summary.evenCandidateCount}, odd ${ptr.summary.oddCandidateCount}); candidate targets: ${ptr.summary.candidateTargetCount}`);
  push(`- Expected runs at minPointers=${ptr.summary.minPointers}: ` +
    `empirical model ${ptr.summary.expectedWindowsAtMinEmpirical}, uniform-random model ${ptr.summary.expectedWindowsAtMinRandom}; ` +
    `enrichment vs empirical ${ptr.summary.enrichmentVsEmpirical ?? 'n/a'}, vs random ${ptr.summary.enrichmentVsRandom ?? 'n/a'}`);
  push();
  push('| Parity | Slots | Valid slots | Valid pair rate | Expected windows (empirical) | Expected windows (random) | Observed candidates | Candidate targets |');
  push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const p of ptr.summary.perParity) {
    push(`| ${p.alignment} | ${p.slotCount} | ${p.validSlotCount} | ${p.validPairRate} | ${p.expectedWindowsAtMin} | ${p.expectedRandomWindowsAtMin} | ${p.candidateRunCount} | ${p.candidateTargetCount} |`);
  }
  push();
  const topCandidates = [...ptr.candidates].sort((a, b) =>
    b.count - a.count ||
    a.prgOffset - b.prgOffset ||
    a.byteAlignment - b.byteAlignment);
  const topLimit = 40;
  push(`### Top ${Math.min(topLimit, topCandidates.length)} candidates by run length`);
  push();
  if (topCandidates.length === 0) {
    push('_No pointer-like candidates at this threshold._');
  } else {
    push('| PRG offset | File offset | Bank | Align | Count | Fixed / switchable | Fixed banks (counts) | Clusters fixed? | Targets (first 8) |');
    push('| --- | --- | ---: | --- | ---: | --- | --- | --- | --- |');
    for (const c of topCandidates.slice(0, topLimit)) {
      const ts = c.targetSummary;
      const fixedBanks = ts.distinctFixedBanks.length > 0
        ? ts.distinctFixedBanks.map((b) => `${b}:${ts.fixedBankCounts[String(b)]}`).join(', ')
        : '-';
      const preview = c.targets.slice(0, 8).map((t) => t.cpuAddressHex).join(' ');
      const suffix = c.targets.length > 8 ? ' ...' : '';
      push(`| ${c.prgOffsetHex} | ${c.fileOffsetHex} | ${c.bank} | ${c.alignment} | ${c.count} | ${ts.fixedTargets}/${ts.switchableTargets} | ${fixedBanks} | ${ts.clustersInFixedBanks ? 'yes' : 'no'} | \`${preview}${suffix}\` |`);
    }
    if (topCandidates.length > topLimit) {
      push(`\n_(${topCandidates.length - topLimit} more candidates in scan.json.)_`);
    }
  }
  push();
  push('Candidates whose targets cluster in fixed banks (>=75% in banks 13-15): ' +
    `${ptr.candidates.filter((c) => c.targetSummary.clustersInFixedBanks).length} of ${ptr.candidates.length}.`);
  push();

  // Palette-like candidates -------------------------------------------------
  const pal = scan.paletteLikeCandidates;
  push('## Palette-like byte-run candidates (speculative)');
  push();
  push(`Criteria: ${pal.summary.criteria.note} minLength=${pal.summary.criteria.minLength}, maxByte<=${pal.summary.criteria.maxByteHex}, minDistinct=${pal.summary.criteria.minDistinct}, maxZeroRatio=${pal.summary.criteria.maxZeroRatio}.`);
  push(`Candidates: ${pal.summary.candidateCount}.`);
  push();
  if (pal.candidates.length > 0) {
    const topPal = [...pal.candidates].sort((a, b) =>
      b.length - a.length || a.prgOffset - b.prgOffset);
    push('| PRG offset | File offset | Bank | Length | Distinct | Zero ratio | First bytes |');
    push('| --- | --- | ---: | ---: | ---: | ---: | --- |');
    for (const c of topPal.slice(0, 15)) {
      push(`| ${c.prgOffsetHex} | ${c.fileOffsetHex} | ${c.bank} | ${c.length} | ${c.distinctValues} | ${c.zeroRatio} | \`${c.valuesHex.slice(0, 71)}${c.valuesHex.length > 71 ? ' ...' : ''}\` |`);
    }
    if (topPal.length > 15) push(`\n_(${topPal.length - 15} more speculative palette-like candidates in scan.json.)_`);
  }
  push();

  // CHR stats ---------------------------------------------------------------
  const chr = scan.chrStats;
  push('## CHR statistics (informational only)');
  push();
  push(`- Size: ${chr.size} bytes; entropy ${roundTo(chr.entropyBitsPerByte, 4)} bits/byte`);
  push(`- Zero bytes: ${chr.zeroBytes} (${roundTo(chr.zeroRatio * 100, 2)}%)`);
  push(`- Printable ASCII bytes: ${chr.printableAsciiBytes} (${roundTo(chr.printableAsciiRatio * 100, 3)}%)`);
  push(`- ASCII runs >= ${chr.asciiRunsMinLength}: ${chr.asciiRuns} (${chr.distinctAsciiRuns} distinct)` +
    (chr.longestAsciiRun ? `; longest ${chr.longestAsciiRun.length} bytes at CHR ${chr.longestAsciiRun.chrOffsetHex} (4 KiB bank ${chr.longestAsciiRun.bank4k})` : ''));
  push();
  push('## Output files');
  push();
  push('- `scan.json`: full deterministic data (grouped strings with all occurrences, all pointer candidates with target lists, per-bank summaries, palette-like candidates, CHR stats).');
  push('- `scan-report.md`: this compact report.');
  push();
  return lines.join('\n');
}

export function serializeScanJson(scan) {
  return JSON.stringify(scan, null, 2) + '\n';
}

export function writeScanOutputs(scan, outDir) {
  const resolvedOutDir = path.resolve(outDir);
  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const jsonPath = path.join(resolvedOutDir, 'scan.json');
  const reportPath = path.join(resolvedOutDir, 'scan-report.md');
  const jsonText = serializeScanJson(scan);
  const reportText = renderScanReport(scan);
  fs.writeFileSync(jsonPath, jsonText, 'utf8');
  fs.writeFileSync(reportPath, reportText, 'utf8');
  return { outDir: resolvedOutDir, jsonPath, reportPath, jsonBytes: Buffer.byteLength(jsonText), reportBytes: Buffer.byteLength(reportText) };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const USAGE = `Usage: node tools/punchout/rom-scan.mjs [options]

Stage 1 Punch-Out ROM reconnaissance scan (evidence only).

Options:
  --min-string N    Minimum printable ASCII run length to report (default ${DEFAULT_MIN_STRING})
  --min-pointers N  Minimum consecutive LE16 pointer-like values per run (default ${DEFAULT_MIN_POINTERS})
  --out DIR         Output directory (default: ${DEFAULT_OUT_DIR} under the repo root)
  --rom PATH        Input ROM path (default: PUNCHOUT_ROM env or frozen Rev 1 path)
  --help            Show this help and exit

Outputs:
  DIR/scan.json        Deterministic JSON scan data
  DIR/scan-report.md   Human-readable evidence report
`;

export function parseArgs(argv) {
  const options = {
    minString: DEFAULT_MIN_STRING,
    minPointers: DEFAULT_MIN_POINTERS,
    outDir: path.join(REPO_ROOT, DEFAULT_OUT_DIR),
    romPath: DEFAULT_ROM_PATH,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--min-string') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--min-string requires a value');
      options.minString = clampNonNegativeInt(value, DEFAULT_MIN_STRING, '--min-string');
    } else if (arg.startsWith('--min-string=')) {
      options.minString = clampNonNegativeInt(arg.slice('--min-string='.length), DEFAULT_MIN_STRING, '--min-string');
    } else if (arg === '--min-pointers') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--min-pointers requires a value');
      options.minPointers = clampNonNegativeInt(value, DEFAULT_MIN_POINTERS, '--min-pointers');
    } else if (arg.startsWith('--min-pointers=')) {
      options.minPointers = clampNonNegativeInt(arg.slice('--min-pointers='.length), DEFAULT_MIN_POINTERS, '--min-pointers');
    } else if (arg === '--out') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--out requires a value');
      options.outDir = path.resolve(process.cwd(), value);
    } else if (arg.startsWith('--out=')) {
      options.outDir = path.resolve(process.cwd(), arg.slice('--out='.length));
    } else if (arg === '--rom') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--rom requires a value');
      options.romPath = value;
    } else if (arg.startsWith('--rom=')) {
      options.romPath = arg.slice('--rom='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(USAGE);
    return { help: true };
  }
  const rom = loadRom(options.romPath);
  const scan = scanRom(rom, {
    minString: options.minString,
    minPointers: options.minPointers,
  });
  const written = writeScanOutputs(scan, options.outDir);
  const summary = {
    outDir: written.outDir,
    jsonPath: written.jsonPath,
    reportPath: written.reportPath,
    jsonBytes: written.jsonBytes,
    reportBytes: written.reportBytes,
    distinctStrings: scan.strings.summary.distinctCount,
    distinctStringsAtLeast5: scan.strings.summary.distinctAtLeast5,
    pointerCandidates: scan.pointerCandidates.summary.candidateCount,
    paletteLikeCandidates: scan.paletteLikeCandidates.summary.candidateCount,
  };
  process.stdout.write(
    `ROM scan complete: ${summary.distinctStrings} distinct strings (${summary.distinctStringsAtLeast5} length>=5), ` +
    `${summary.pointerCandidates} pointer-like candidates (min ${options.minPointers}), ` +
    `${summary.paletteLikeCandidates} palette-like candidates (speculative).\n` +
    `Wrote ${written.jsonPath} (${written.jsonBytes} bytes)\n` +
    `Wrote ${written.reportPath} (${written.reportBytes} bytes)\n`);
  return { options, scan, written, summary };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`rom-scan error: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  }
}

export default {
  SCHEMA,
  SCHEMA_VERSION,
  DEFAULT_MIN_STRING,
  DEFAULT_MIN_POINTERS,
  DEFAULT_OUT_DIR,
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
  writeScanOutputs,
  parseArgs,
  main,
};
