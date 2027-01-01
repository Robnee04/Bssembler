#!/usr/bin/env node
// Punch-Out NES Rev 1 PRG disassembly CLI.
//
// Default: recursively disassemble the fixed PRG window $A000-$FFFF
// (MMC2 banks 13, 14 and 15) starting from the RESET/NMI/IRQ vectors and write
//   punchout-assets/disasm/fixed-bank.asm
//   punchout-assets/disasm/fixed-bank.json
//
// Per-bank mode: --bank N disassembles one 8 KiB PRG bank. Banks 0-12 are
// switchable at $8000-$9FFF; banks 13-15 are fixed at $A000/$C000/$E000.
// Without --entry, per-bank disassembly defaults to linear (unverified) mode.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadRom,
  readLe16,
  cpuAddressToPrgOffset,
} from './rom.mjs';
import {
  disassembleRange,
  disassembleRecursive,
  makeBufferReader,
  hex2,
  hex4,
} from './disasm6502.mjs';

const TOOL_VERSION = 1;
const PRG_BANK_SIZE = 8192;
const FIXED_WINDOW_START = 0xa000;
const FIXED_WINDOW_END = 0xffff;

const USAGE = `Usage: node tools/punchout/disasm-cli.mjs [options]

Default: recursively disassemble fixed PRG banks 13-15 ($A000-$FFFF) from the
ROM RESET/NMI/IRQ vectors, writing punchout-assets/disasm/fixed-bank.asm and
punchout-assets/disasm/fixed-bank.json.

Options:
  --bank N        Select one 8 KiB PRG bank (0-15). Banks 0-12 default to the
                  switchable window at $8000-$9FFF; bank 13 -> $A000,
                  bank 14 -> $C000, bank 15 -> $E000. Without --entry this
                  defaults to linear/unverified disassembly.
  --base ADDR     Override the 8 KiB window base address (requires --bank).
  --start ADDR    First address to disassemble (default: window start).
  --end ADDR      Last address to disassemble, inclusive (default: window end).
  --entry LIST    Comma-separated entry addresses; selects recursive mode.
  --linear        Force linear disassembly (cannot be combined with --entry).
  --out PREFIX    Output prefix (default punchout-assets/disasm/fixed-bank or
                  punchout-assets/disasm/bank-NN).
  --jsr-depth N   Recursive JSR call levels to follow (default 8).
  --help, -h      Show this help.

Addresses accept $A000, 0xA000 or bare hex A000.
`;

function fail(message) {
  console.error(`disasm-cli: ${message}`);
  process.exit(1);
}

function parseAddress(text, label) {
  const value = String(text).trim();
  const match = /^(?:\$|0x)?([0-9a-fA-F]{1,4})$/.exec(value);
  if (!match) {
    throw new Error(`${label}: invalid address "${text}" (use $XXXX, 0xXXXX or XXXX hex)`);
  }
  return parseInt(match[1], 16);
}

function parseInteger(text, label) {
  const value = String(text).trim();
  if (!/^\d+$/.test(value)) throw new Error(`${label}: expected a decimal integer, got "${text}"`);
  return parseInt(value, 10);
}

function parseArgs(argv) {
  const options = {
    bank: null,
    base: null,
    start: null,
    end: null,
    entries: [],
    linear: false,
    out: null,
    jsrDepth: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`unexpected argument "${arg}"`);

    let value = null;
    const eqIndex = arg.indexOf('=');
    if (eqIndex !== -1) {
      value = arg.slice(eqIndex + 1);
      arg = arg.slice(0, eqIndex);
    }
    const takeValue = () => {
      if (value !== null) return value;
      if (i + 1 >= argv.length) throw new Error(`option ${arg} requires a value`);
      i++;
      return argv[i];
    };

    switch (arg) {
      case '--bank':
        options.bank = parseInteger(takeValue(), '--bank');
        break;
      case '--base':
        options.base = parseAddress(takeValue(), '--base');
        break;
      case '--start':
        options.start = parseAddress(takeValue(), '--start');
        break;
      case '--end':
        options.end = parseAddress(takeValue(), '--end');
        break;
      case '--entry': {
        const raw = takeValue();
        const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
        if (!parts.length) throw new Error('--entry requires at least one address');
        for (const part of parts) options.entries.push(parseAddress(part, '--entry'));
        break;
      }
      case '--linear':
        if (value !== null) throw new Error('--linear does not take a value');
        options.linear = true;
        break;
      case '--out':
        options.out = takeValue();
        if (!options.out) throw new Error('--out requires a non-empty prefix');
        break;
      case '--jsr-depth':
        options.jsrDepth = parseInteger(takeValue(), '--jsr-depth');
        break;
      default:
        throw new Error(`unknown option "${arg}"`);
    }
  }
  return options;
}

function bankDefaultBase(bank) {
  if (bank <= 12) return 0x8000;
  return 0xa000 + (bank - 13) * PRG_BANK_SIZE;
}

function createRomReader(rom, bank, base) {
  if (bank === null) {
    const startOffset = cpuAddressToPrgOffset(FIXED_WINDOW_START, 0);
    const endOffset = cpuAddressToPrgOffset(FIXED_WINDOW_END, 0) + 1;
    const fixedPrg = rom.prg.subarray(startOffset, endOffset);
    return makeBufferReader(fixedPrg, FIXED_WINDOW_START);
  }
  const bankBuffer = rom.prgBanks[bank];
  if (!bankBuffer) throw new Error(`PRG bank ${bank} not present in loaded ROM`);
  return makeBufferReader(bankBuffer, base);
}

function renderAsm(doc) {
  const lines = [];
  const target = doc.target;
  lines.push('; Punch-Out!! NES Rev 1 - 6502 disassembly');
  lines.push(`; tool: punchout-disasm v${doc.version}`);
  lines.push(`; mode: ${doc.mode} (${doc.verified ? 'verified' : 'unverified'})`);
  lines.push(`; notice: ${doc.notice}`);
  if (target.fixedWindow) {
    lines.push('; target: fixed PRG window $A000-$FFFF (MMC2 banks 13, 14, 15)');
  } else {
    lines.push(
      `; target: PRG bank ${String(target.bank).padStart(2, '0')} ` +
        `($${hex4(target.windowStart)}-$${hex4(target.windowEnd)}` +
        `${target.bank <= 12 ? ', switchable bank' : ', fixed bank'})`,
    );
  }
  lines.push(
    `; range: $${hex4(target.disassemblyStart)}-$${hex4(target.disassemblyEnd)} ` +
      `(${doc.window.size} byte window)`,
  );
  lines.push(
    `; entries: ${doc.entries.length ? doc.entries.map((a) => '$' + hex4(a)).join(', ') : '(none - linear)'}`,
  );
  lines.push(
    `; vectors: NMI $${hex4(doc.vectors.nmi)}  RESET $${hex4(doc.vectors.reset)}  IRQ $${hex4(doc.vectors.irq)}`,
  );
  lines.push(`; rom sha256: ${doc.rom.sha256}`);
  const c = doc.coverage;
  lines.push(
    `; instructions: ${c.instructionCount} (code ${c.codeInstructionCount}, data ${c.dataInstructionCount})`,
  );
  lines.push(
    `; bytes: code ${c.codeBytes}, data ${c.dataBytes} ` +
      `(excluded ${c.excludedDataBytes}, raw ${c.rawDataBytes}, unvisited ${c.unvisitedBytes}) ` +
      `of ${c.totalBytes}; code coverage ${c.codePercent}%`,
  );
  lines.push(
    `; labels: ${c.labelCount}  xrefs: ${c.xrefCount}  conflicts: ${c.conflictCount}  ` +
      `out-of-window xrefs: ${c.outOfWindowXrefCount}  indirect jumps: ${c.indirectJumpCount}`,
  );
  lines.push('');

  const labels = doc.labels;
  for (const insn of doc.instructions) {
    const label = labels[hex4(insn.address)];
    if (label) lines.push(`${label}:`);
    const bytesHex = insn.bytes.map((byte) => hex2(byte)).join(' ');
    lines.push(`${hex4(insn.address)}  ${bytesHex.padEnd(8)}  ${insn.formatted}`);
  }
  lines.push('');
  return lines.join('\n');
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error.message);
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }

  const bank = options.bank;
  const fixedWindow = bank === null;
  if (bank !== null && (bank < 0 || bank > 15)) {
    fail('--bank must be between 0 and 15');
  }
  if (fixedWindow && options.base !== null) {
    fail('--base requires --bank (the fixed window is always $A000-$FFFF)');
  }
  if (options.linear && options.entries.length) {
    fail('--linear cannot be combined with --entry');
  }
  if (options.jsrDepth !== null && options.jsrDepth > 16) {
    fail('--jsr-depth must be between 0 and 16');
  }

  let windowStart;
  let windowEnd;
  if (fixedWindow) {
    windowStart = FIXED_WINDOW_START;
    windowEnd = FIXED_WINDOW_END;
  } else {
    const base = options.base ?? bankDefaultBase(bank);
    if (base < 0x8000 || base > 0xe000) {
      fail('--base must be between $8000 and $E000 for an 8 KiB PRG window');
    }
    if (base + PRG_BANK_SIZE - 1 > 0xffff) {
      fail('--base window exceeds $FFFF');
    }
    windowStart = base;
    windowEnd = base + PRG_BANK_SIZE - 1;
  }
  const effectiveBase = windowStart;

  const start = options.start ?? windowStart;
  const end = options.end ?? windowEnd;
  if (start < windowStart || start > windowEnd) {
    fail(`--start $${hex4(start)} is outside window $${hex4(windowStart)}-$${hex4(windowEnd)}`);
  }
  if (end < windowStart || end > windowEnd) {
    fail(`--end $${hex4(end)} is outside window $${hex4(windowStart)}-$${hex4(windowEnd)}`);
  }
  if (start > end) {
    fail(`--start $${hex4(start)} is after --end $${hex4(end)}`);
  }

  let rom;
  try {
    rom = loadRom();
  } catch (error) {
    fail(error.message);
  }

  const vectors = {
    nmi: readLe16(rom.prg, rom.prg.length - 6),
    reset: readLe16(rom.prg, rom.prg.length - 4),
    irq: readLe16(rom.prg, rom.prg.length - 2),
  };

  let entries = [];
  for (const entry of options.entries) {
    if (entry < windowStart || entry > windowEnd) {
      fail(`--entry $${hex4(entry)} is outside window $${hex4(windowStart)}-$${hex4(windowEnd)}`);
    }
    if (entry < start || entry > end) {
      fail(`--entry $${hex4(entry)} is outside disassembly range $${hex4(start)}-$${hex4(end)}`);
    }
    if (!entries.includes(entry)) entries.push(entry);
  }

  let mode;
  if (options.linear) {
    mode = 'linear';
    entries = [];
  } else if (entries.length) {
    mode = 'recursive';
  } else if (fixedWindow) {
    // Fixed window without explicit entries: use ROM vectors.
    for (const vector of [vectors.reset, vectors.nmi, vectors.irq]) {
      if (vector < windowStart || vector > windowEnd) {
        fail(`ROM vector $${hex4(vector)} is outside fixed window $${hex4(windowStart)}-$${hex4(windowEnd)}`);
      }
      if (vector < start || vector > end) continue;
      if (!entries.includes(vector)) entries.push(vector);
    }
    if (!entries.length) {
      fail('no ROM vector entries fall inside the requested disassembly range; pass --entry');
    }
    mode = 'recursive';
  } else {
    // A single bank without --entry defaults to linear/unverified mode.
    mode = 'linear';
  }

  const reader = createRomReader(rom, bank, effectiveBase);

  let result;
  try {
    if (mode === 'linear') {
      result = disassembleRange(reader, { startAddress: start, endAddress: end });
    } else {
      result = disassembleRecursive(reader, {
        entries,
        startAddress: start,
        endAddress: end,
        jsrDepth: options.jsrDepth ?? 8,
      });
    }
  } catch (error) {
    fail(error.message);
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const defaultPrefix = fixedWindow
    ? path.join(repoRoot, 'punchout-assets', 'disasm', 'fixed-bank')
    : path.join(repoRoot, 'punchout-assets', 'disasm', `bank-${String(bank).padStart(2, '0')}`);
  const outPrefix = options.out ? path.resolve(process.cwd(), options.out) : defaultPrefix;

  const notice =
    mode === 'recursive'
      ? 'Recursive flow-following disassembly from entry points.'
      : fixedWindow
        ? 'Linear disassembly of the fixed PRG window; unverified (no flow analysis).'
        : bank <= 12
          ? 'Linear disassembly of an 8 KiB bank in the $8000-$9FFF switchable window context; unverified (no entry points, bank selection at runtime not modeled).'
          : 'Linear disassembly of an 8 KiB fixed bank; unverified (no entry points, code/data not separated).';

  const doc = {
    tool: 'punchout-disasm',
    version: TOOL_VERSION,
    mode: result.mode,
    verified: result.verified,
    notice,
    target: {
      bank,
      banks: fixedWindow ? [13, 14, 15] : [bank],
      fixedWindow,
      base: effectiveBase,
      windowStart,
      windowEnd,
      disassemblyStart: start,
      disassemblyEnd: end,
    },
    rom: {
      fileName: path.basename(rom.path),
      sha1: rom.sha1,
      sha256: rom.sha256,
      prgSha256: rom.prgSha256,
    },
    vectors,
    entries: result.entries,
    window: result.window,
    coverage: result.coverage,
    labels: result.labels,
    xrefs: result.xrefs,
    indirectJumps: result.indirectJumps,
    conflicts: result.conflicts,
    dataRanges: result.dataRanges,
    instructions: result.instructions,
  };

  const asmPath = `${outPrefix}.asm`;
  const jsonPath = `${outPrefix}.json`;
  fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
  fs.writeFileSync(asmPath, renderAsm(doc), 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');

  const label = fixedWindow ? 'fixed $A000-$FFFF' : `bank ${String(bank).padStart(2, '0')}`;
  const c = result.coverage;
  const relAsm = path.relative(repoRoot, asmPath) || asmPath;
  const relJson = path.relative(repoRoot, jsonPath) || jsonPath;
  process.stdout.write(
    [
      `[${label}] mode=${result.mode} verified=${result.verified} base=$${hex4(effectiveBase)} window=$${hex4(windowStart)}-$${hex4(windowEnd)} range=$${hex4(start)}-$${hex4(end)}`,
      `  entries=${result.entries.length ? result.entries.map((a) => '$' + hex4(a)).join(',') : '(none)'}`,
      `  instructions=${c.instructionCount} (code=${c.codeInstructionCount}, data=${c.dataInstructionCount})`,
      `  bytes: code=${c.codeBytes} data=${c.dataBytes} (excluded=${c.excludedDataBytes}, raw=${c.rawDataBytes}, unvisited=${c.unvisitedBytes}) code=${c.codePercent}%`,
      `  labels=${c.labelCount} xrefs=${c.xrefCount} conflicts=${c.conflictCount} outOfWindowXrefs=${c.outOfWindowXrefCount} indirectJumps=${c.indirectJumpCount}`,
      `  wrote ${relAsm}`,
      `  wrote ${relJson}`,
    ].join('\n') + '\n',
  );
}

main();
