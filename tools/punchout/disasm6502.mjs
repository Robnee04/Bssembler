// Dependency-free MOS 6502 disassembler / recursive annotator used by the
// Punch-Out NES -> Bssembler port.
//
// Scope:
//   - All 151 official MOS 6502 opcodes across all 13 addressing modes.
//   - Common NES-undocumented opcodes (NOP variants, LAX, SAX, DCP, ISC, SLO,
//     RLA, SRE, RRA, ANC, ALR, ARR, XAA, AXS, LAS, SBC $EB).
//   - Unstable/approximate undocumented opcodes (AHX, TAS, SHY, SHX, XAA,
//     LAX #imm) are decoded and flagged `unstable: true`.
//   - Any other byte (including the JAM/KIL opcodes) decodes as `.byte $XX`;
//     no input byte ever throws.
//   - Linear range disassembly and recursive flow-following annotation with
//     labels, xrefs, code/data classification and coverage statistics.
//
// Memory access is abstracted behind a reader: `{ read(cpuAddress) -> byte|null }`.
// A Buffer/Uint8Array/Array can be wrapped with `makeBufferReader(buffer, base)`.
// Callers decide the CPU address mapping (switchable vs fixed PRG banks).
//
// All returned records are plain JSON-serializable objects.

export const MODE_INFO = Object.freeze({
  imp: Object.freeze({ name: 'implied', length: 1 }),
  acc: Object.freeze({ name: 'accumulator', length: 1 }),
  imm: Object.freeze({ name: 'immediate', length: 2 }),
  zp: Object.freeze({ name: 'zero-page', length: 2 }),
  zpx: Object.freeze({ name: 'zero-page,X', length: 2 }),
  zpy: Object.freeze({ name: 'zero-page,Y', length: 2 }),
  abs: Object.freeze({ name: 'absolute', length: 3 }),
  absx: Object.freeze({ name: 'absolute,X', length: 3 }),
  absy: Object.freeze({ name: 'absolute,Y', length: 3 }),
  ind: Object.freeze({ name: 'indirect', length: 3 }),
  indx: Object.freeze({ name: '(indirect,X)', length: 2 }),
  indy: Object.freeze({ name: '(indirect),Y', length: 2 }),
  rel: Object.freeze({ name: 'relative', length: 2 }),
  raw: Object.freeze({ name: 'raw-byte', length: 1 }),
});

// 16 rows x 16 columns, indexed by opcode byte. Each entry is:
//   [mnemonic, mode, baseCycles]                    official opcode
//   [mnemonic, mode, baseCycles, 'u']               undocumented, stable
//   [mnemonic, mode, baseCycles, 'x']               undocumented, unstable/approx
//   null                                            unknown -> .byte $XX
const OPCODE_ROWS = [
  // 0x00-0x0F
  [
    ['BRK', 'imp', 7], ['ORA', 'indx', 6], null, ['SLO', 'indx', 8, 'u'],
    ['NOP', 'zp', 3, 'u'], ['ORA', 'zp', 3], ['ASL', 'zp', 5], ['SLO', 'zp', 5, 'u'],
    ['PHP', 'imp', 3], ['ORA', 'imm', 2], ['ASL', 'acc', 2], ['ANC', 'imm', 2, 'u'],
    ['NOP', 'abs', 4, 'u'], ['ORA', 'abs', 4], ['ASL', 'abs', 6], ['SLO', 'abs', 6, 'u'],
  ],
  // 0x10-0x1F
  [
    ['BPL', 'rel', 2], ['ORA', 'indy', 5], null, ['SLO', 'indy', 8, 'u'],
    ['NOP', 'zpx', 4, 'u'], ['ORA', 'zpx', 4], ['ASL', 'zpx', 6], ['SLO', 'zpx', 6, 'u'],
    ['CLC', 'imp', 2], ['ORA', 'absy', 4], ['NOP', 'imp', 2, 'u'], ['SLO', 'absy', 7, 'u'],
    ['NOP', 'absx', 4, 'u'], ['ORA', 'absx', 4], ['ASL', 'absx', 7], ['SLO', 'absx', 7, 'u'],
  ],
  // 0x20-0x2F
  [
    ['JSR', 'abs', 6], ['AND', 'indx', 6], null, ['RLA', 'indx', 8, 'u'],
    ['BIT', 'zp', 3], ['AND', 'zp', 3], ['ROL', 'zp', 5], ['RLA', 'zp', 5, 'u'],
    ['PLP', 'imp', 4], ['AND', 'imm', 2], ['ROL', 'acc', 2], ['ANC', 'imm', 2, 'u'],
    ['BIT', 'abs', 4], ['AND', 'abs', 4], ['ROL', 'abs', 6], ['RLA', 'abs', 6, 'u'],
  ],
  // 0x30-0x3F
  [
    ['BMI', 'rel', 2], ['AND', 'indy', 5], null, ['RLA', 'indy', 8, 'u'],
    ['NOP', 'zpx', 4, 'u'], ['AND', 'zpx', 4], ['ROL', 'zpx', 6], ['RLA', 'zpx', 6, 'u'],
    ['SEC', 'imp', 2], ['AND', 'absy', 4], ['NOP', 'imp', 2, 'u'], ['RLA', 'absy', 7, 'u'],
    ['NOP', 'absx', 4, 'u'], ['AND', 'absx', 4], ['ROL', 'absx', 7], ['RLA', 'absx', 7, 'u'],
  ],
  // 0x40-0x4F
  [
    ['RTI', 'imp', 6], ['EOR', 'indx', 6], null, ['SRE', 'indx', 8, 'u'],
    ['NOP', 'zp', 3, 'u'], ['EOR', 'zp', 3], ['LSR', 'zp', 5], ['SRE', 'zp', 5, 'u'],
    ['PHA', 'imp', 3], ['EOR', 'imm', 2], ['LSR', 'acc', 2], ['ALR', 'imm', 2, 'u'],
    ['JMP', 'abs', 3], ['EOR', 'abs', 4], ['LSR', 'abs', 6], ['SRE', 'abs', 6, 'u'],
  ],
  // 0x50-0x5F
  [
    ['BVC', 'rel', 2], ['EOR', 'indy', 5], null, ['SRE', 'indy', 8, 'u'],
    ['NOP', 'zpx', 4, 'u'], ['EOR', 'zpx', 4], ['LSR', 'zpx', 6], ['SRE', 'zpx', 6, 'u'],
    ['CLI', 'imp', 2], ['EOR', 'absy', 4], ['NOP', 'imp', 2, 'u'], ['SRE', 'absy', 7, 'u'],
    ['NOP', 'absx', 4, 'u'], ['EOR', 'absx', 4], ['LSR', 'absx', 7], ['SRE', 'absx', 7, 'u'],
  ],
  // 0x60-0x6F
  [
    ['RTS', 'imp', 6], ['ADC', 'indx', 6], null, ['RRA', 'indx', 8, 'u'],
    ['NOP', 'zp', 3, 'u'], ['ADC', 'zp', 3], ['ROR', 'zp', 5], ['RRA', 'zp', 5, 'u'],
    ['PLA', 'imp', 4], ['ADC', 'imm', 2], ['ROR', 'acc', 2], ['ARR', 'imm', 2, 'u'],
    ['JMP', 'ind', 5], ['ADC', 'abs', 4], ['ROR', 'abs', 6], ['RRA', 'abs', 6, 'u'],
  ],
  // 0x70-0x7F
  [
    ['BVS', 'rel', 2], ['ADC', 'indy', 5], null, ['RRA', 'indy', 8, 'u'],
    ['NOP', 'zpx', 4, 'u'], ['ADC', 'zpx', 4], ['ROR', 'zpx', 6], ['RRA', 'zpx', 6, 'u'],
    ['SEI', 'imp', 2], ['ADC', 'absy', 4], ['NOP', 'imp', 2, 'u'], ['RRA', 'absy', 7, 'u'],
    ['NOP', 'absx', 4, 'u'], ['ADC', 'absx', 4], ['ROR', 'absx', 7], ['RRA', 'absx', 7, 'u'],
  ],
  // 0x80-0x8F
  [
    ['NOP', 'imm', 2, 'u'], ['STA', 'indx', 6], ['NOP', 'imm', 2, 'u'], ['SAX', 'indx', 6, 'u'],
    ['STY', 'zp', 3], ['STA', 'zp', 3], ['STX', 'zp', 3], ['SAX', 'zp', 3, 'u'],
    ['DEY', 'imp', 2], ['NOP', 'imm', 2, 'u'], ['TXA', 'imp', 2], ['XAA', 'imm', 2, 'x'],
    ['STY', 'abs', 4], ['STA', 'abs', 4], ['STX', 'abs', 4], ['SAX', 'abs', 4, 'u'],
  ],
  // 0x90-0x9F
  [
    ['BCC', 'rel', 2], ['STA', 'indy', 6], null, ['AHX', 'indy', 6, 'x'],
    ['STY', 'zpx', 4], ['STA', 'zpx', 4], ['STX', 'zpy', 4], ['SAX', 'zpy', 4, 'u'],
    ['TYA', 'imp', 2], ['STA', 'absy', 5], ['TXS', 'imp', 2], ['TAS', 'absy', 5, 'x'],
    ['SHY', 'absx', 5, 'x'], ['STA', 'absx', 5], ['SHX', 'absy', 5, 'x'], ['AHX', 'absy', 5, 'x'],
  ],
  // 0xA0-0xAF
  [
    ['LDY', 'imm', 2], ['LDA', 'indx', 6], ['LDX', 'imm', 2], ['LAX', 'indx', 6, 'u'],
    ['LDY', 'zp', 3], ['LDA', 'zp', 3], ['LDX', 'zp', 3], ['LAX', 'zp', 3, 'u'],
    ['TAY', 'imp', 2], ['LDA', 'imm', 2], ['TAX', 'imp', 2], ['LAX', 'imm', 2, 'x'],
    ['LDY', 'abs', 4], ['LDA', 'abs', 4], ['LDX', 'abs', 4], ['LAX', 'abs', 4, 'u'],
  ],
  // 0xB0-0xBF
  [
    ['BCS', 'rel', 2], ['LDA', 'indy', 5], null, ['LAX', 'indy', 5, 'u'],
    ['LDY', 'zpx', 4], ['LDA', 'zpx', 4], ['LDX', 'zpy', 4], ['LAX', 'zpy', 4, 'u'],
    ['CLV', 'imp', 2], ['LDA', 'absy', 4], ['TSX', 'imp', 2], ['LAS', 'absy', 4, 'u'],
    ['LDY', 'absx', 4], ['LDA', 'absx', 4], ['LDX', 'absy', 4], ['LAX', 'absy', 4, 'u'],
  ],
  // 0xC0-0xCF
  [
    ['CPY', 'imm', 2], ['CMP', 'indx', 6], ['NOP', 'imm', 2, 'u'], ['DCP', 'indx', 8, 'u'],
    ['CPY', 'zp', 3], ['CMP', 'zp', 3], ['DEC', 'zp', 5], ['DCP', 'zp', 5, 'u'],
    ['INY', 'imp', 2], ['CMP', 'imm', 2], ['DEX', 'imp', 2], ['AXS', 'imm', 2, 'u'],
    ['CPY', 'abs', 4], ['CMP', 'abs', 4], ['DEC', 'abs', 6], ['DCP', 'abs', 6, 'u'],
  ],
  // 0xD0-0xDF
  [
    ['BNE', 'rel', 2], ['CMP', 'indy', 5], null, ['DCP', 'indy', 8, 'u'],
    ['NOP', 'zpx', 4, 'u'], ['CMP', 'zpx', 4], ['DEC', 'zpx', 6], ['DCP', 'zpx', 6, 'u'],
    ['CLD', 'imp', 2], ['CMP', 'absy', 4], ['NOP', 'imp', 2, 'u'], ['DCP', 'absy', 7, 'u'],
    ['NOP', 'absx', 4, 'u'], ['CMP', 'absx', 4], ['DEC', 'absx', 7], ['DCP', 'absx', 7, 'u'],
  ],
  // 0xE0-0xEF
  [
    ['CPX', 'imm', 2], ['SBC', 'indx', 6], ['NOP', 'imm', 2, 'u'], ['ISC', 'indx', 8, 'u'],
    ['CPX', 'zp', 3], ['SBC', 'zp', 3], ['INC', 'zp', 5], ['ISC', 'zp', 5, 'u'],
    ['INX', 'imp', 2], ['SBC', 'imm', 2], ['NOP', 'imp', 2], ['SBC', 'imm', 2, 'u'],
    ['CPX', 'abs', 4], ['SBC', 'abs', 4], ['INC', 'abs', 6], ['ISC', 'abs', 6, 'u'],
  ],
  // 0xF0-0xFF
  [
    ['BEQ', 'rel', 2], ['SBC', 'indy', 5], null, ['ISC', 'indy', 8, 'u'],
    ['NOP', 'zpx', 4, 'u'], ['SBC', 'zpx', 4], ['INC', 'zpx', 6], ['ISC', 'zpx', 6, 'u'],
    ['SED', 'imp', 2], ['SBC', 'absy', 4], ['NOP', 'imp', 2, 'u'], ['ISC', 'absy', 7, 'u'],
    ['NOP', 'absx', 4, 'u'], ['SBC', 'absx', 4], ['INC', 'absx', 7], ['ISC', 'absx', 7, 'u'],
  ],
];

if (OPCODE_ROWS.length !== 16 || OPCODE_ROWS.some((row) => row.length !== 16)) {
  throw new Error('disasm6502: opcode table must be 16 rows of 16 entries');
}

export const OPCODES = Object.freeze(
  OPCODE_ROWS.flat().map((raw) => {
    if (!raw) return null;
    const [mnemonic, mode, cycles, flag] = raw;
    const modeInfo = MODE_INFO[mode];
    if (!modeInfo) throw new Error(`disasm6502: unknown mode ${mode} for ${mnemonic}`);
    const official = !flag;
    return Object.freeze({
      mnemonic,
      mode,
      length: modeInfo.length,
      cycles,
      official,
      undocumented: !official,
      unstable: flag === 'x',
    });
  }),
);

const officialOpcodeCount = OPCODES.filter((op) => op && op.official).length;
if (officialOpcodeCount !== 151) {
  throw new Error(`disasm6502: expected 151 official opcodes, found ${officialOpcodeCount}`);
}

export const OFFICIAL_OPCODE_COUNT = officialOpcodeCount;
export const UNDOCUMENTED_OPCODE_COUNT = OPCODES.filter((op) => op && op.undocumented).length;

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function hex2(value) {
  return (value & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

export function hex4(value) {
  return (value & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}

export function formatAddress(address) {
  return '$' + hex4(address & 0xffff);
}

function lookupLabel(labels, address) {
  if (!labels) return undefined;
  const addr = address & 0xffff;
  if (labels instanceof Map) {
    const found = labels.get(addr);
    return found === undefined ? undefined : String(found);
  }
  if (typeof labels === 'object') {
    const h = hex4(addr);
    const found =
      labels[h] ??
      labels['0x' + h] ??
      labels['$' + h] ??
      labels[h.toLowerCase()];
    return found === undefined || found === null ? undefined : String(found);
  }
  return undefined;
}

function operandTextFor(insn, labels) {
  switch (insn.mode) {
    case 'imp':
      return '';
    case 'acc':
      return 'A';
    case 'imm':
      return '#$' + hex2(insn.operandValue);
    case 'zp':
      return '$' + hex2(insn.operandValue);
    case 'zpx':
      return '$' + hex2(insn.operandValue) + ',X';
    case 'zpy':
      return '$' + hex2(insn.operandValue) + ',Y';
    case 'abs': {
      if (insn.mnemonic === 'JMP' || insn.mnemonic === 'JSR') {
        const label = lookupLabel(labels, insn.operandValue);
        if (label) return label;
      }
      return '$' + hex4(insn.operandValue);
    }
    case 'absx':
      return '$' + hex4(insn.operandValue) + ',X';
    case 'absy':
      return '$' + hex4(insn.operandValue) + ',Y';
    case 'ind':
      return '($' + hex4(insn.operandValue) + ')';
    case 'indx':
      return '($' + hex2(insn.operandValue) + ',X)';
    case 'indy':
      return '($' + hex2(insn.operandValue) + '),Y';
    case 'rel': {
      const label = lookupLabel(labels, insn.operandValue);
      return label || '$' + hex4(insn.operandValue);
    }
    case 'raw':
      return insn.operandValue === null || insn.operandValue === undefined
        ? ''
        : '$' + hex2(insn.operandValue);
    default:
      return insn.operandText || '';
  }
}

/**
 * Format a decoded instruction using conventional 6502 syntax. If `options.labels`
 * contains a label for a relative branch / absolute JMP / JSR target, the label is
 * used instead of the numeric address.
 *
 * `labels` may be a Map (address -> name) or an object keyed by 4-digit hex
 * address (e.g. `{ A123: "L_A123" }`).
 */
export function formatInstruction(insn, options = {}) {
  const text = operandTextFor(insn, options.labels);
  return text ? `${insn.mnemonic} ${text}` : insn.mnemonic;
}

// ---------------------------------------------------------------------------
// Instruction decode
// ---------------------------------------------------------------------------

function makeRawRecord(address, byte) {
  const hasByte = Number.isInteger(byte);
  const operandValue = hasByte ? byte & 0xff : null;
  const operandText = hasByte ? '$' + hex2(operandValue) : '';
  return {
    address,
    bytes: hasByte ? [operandValue] : [],
    length: hasByte ? 1 : 0,
    mnemonic: '.byte',
    mode: 'raw',
    modeName: MODE_INFO.raw.name,
    operandValue,
    operandText,
    formatted: hasByte ? `.byte ${operandText}` : '.byte',
    official: false,
    undocumented: false,
    unstable: false,
    cycles: 0,
    kind: 'data',
    relativeOffset: null,
  };
}

/**
 * Decode one instruction from `buffer` at `offset`.
 * `cpuAddress` is the CPU address corresponding to `buffer[offset]` and is used
 * for relative branch targets; it defaults to `offset`.
 *
 * Never throws for arbitrary byte content. Unknown opcodes, truncated
 * instructions and out-of-range offsets decode as `.byte`.
 */
export function decodeInstruction(buffer, offset = 0, cpuAddress = offset) {
  const address = (Number.isFinite(cpuAddress) ? cpuAddress : 0) & 0xffff;
  const hasBuffer = buffer && typeof buffer.length === 'number';
  if (!hasBuffer || !Number.isInteger(offset) || offset < 0 || offset >= buffer.length) {
    return makeRawRecord(address, null);
  }
  const opcode = buffer[offset] & 0xff;
  const spec = OPCODES[opcode];
  if (!spec) return makeRawRecord(address, opcode);

  if (offset + spec.length > buffer.length) {
    return makeRawRecord(address, opcode);
  }

  const bytes = [];
  for (let i = 0; i < spec.length; i++) {
    bytes.push(buffer[offset + i] & 0xff);
  }

  let operandValue = null;
  let relativeOffset = null;
  switch (spec.mode) {
    case 'imp':
    case 'acc':
      operandValue = null;
      break;
    case 'imm':
    case 'zp':
    case 'zpx':
    case 'zpy':
    case 'indx':
    case 'indy':
      operandValue = bytes[1];
      break;
    case 'abs':
    case 'absx':
    case 'absy':
    case 'ind':
      operandValue = bytes[1] | (bytes[2] << 8);
      break;
    case 'rel': {
      const raw = bytes[1];
      relativeOffset = raw >= 0x80 ? raw - 0x100 : raw;
      operandValue = (address + 2 + relativeOffset) & 0xffff;
      break;
    }
    default:
      operandValue = null;
  }

  const insn = {
    address,
    bytes,
    length: spec.length,
    mnemonic: spec.mnemonic,
    mode: spec.mode,
    modeName: MODE_INFO[spec.mode].name,
    operandValue,
    operandText: '',
    formatted: '',
    official: spec.official,
    undocumented: spec.undocumented,
    unstable: spec.unstable,
    cycles: spec.cycles,
    kind: 'code',
    relativeOffset,
  };
  insn.operandText = operandTextFor(insn, undefined);
  insn.formatted = insn.operandText
    ? `${insn.mnemonic} ${insn.operandText}`
    : insn.mnemonic;
  return insn;
}

// ---------------------------------------------------------------------------
// Memory readers
// ---------------------------------------------------------------------------

function isArrayLikeBytes(value) {
  return (
    Array.isArray(value) ||
    value instanceof Uint8Array ||
    (typeof Buffer !== 'undefined' && Buffer.isBuffer(value))
  );
}

/**
 * Wrap a byte buffer into a CPU-address reader.
 * `baseAddress` is the CPU address of `buffer[0]`.
 */
export function makeBufferReader(buffer, baseAddress = 0) {
  if (!isArrayLikeBytes(buffer)) {
    throw new TypeError('makeBufferReader expects a Buffer, Uint8Array or Array');
  }
  const base = baseAddress >>> 0;
  const length = buffer.length;
  return {
    baseAddress: base,
    startAddress: base,
    endAddress: base + length - 1,
    length,
    read(address) {
      const index = address - base;
      if (!Number.isInteger(index) || index < 0 || index >= length) return null;
      const value = buffer[index];
      return value === undefined ? null : value & 0xff;
    },
  };
}

function resolveMemory(memory, options) {
  if (typeof memory === 'function') {
    const bounds = { start: 0, end: 0xffff };
    const reader = { read: (address) => memory(address) };
    const windowStart = options.startAddress ?? bounds.start;
    const windowEnd = options.endAddress ?? bounds.end;
    return { reader, windowStart, windowEnd, bounds };
  }
  if (memory && typeof memory.read === 'function') {
    const bounds = {
      start: Number.isInteger(memory.startAddress) ? memory.startAddress : 0,
      end: Number.isInteger(memory.endAddress) ? memory.endAddress : 0xffff,
    };
    const windowStart = options.startAddress ?? bounds.start;
    const windowEnd = options.endAddress ?? bounds.end;
    return { reader: memory, windowStart, windowEnd, bounds };
  }
  if (isArrayLikeBytes(memory)) {
    const base = options.baseAddress ?? 0;
    const reader = makeBufferReader(memory, base);
    const bounds = { start: reader.startAddress, end: reader.endAddress };
    const windowStart = options.startAddress ?? bounds.start;
    const windowEnd = options.endAddress ?? bounds.end;
    return { reader, windowStart, windowEnd, bounds };
  }
  throw new TypeError(
    'Expected a byte buffer, a reader object { read(address) } or a reader function',
  );
}

function decodeAt(reader, address, windowStart, windowEnd) {
  if (address < windowStart || address > windowEnd) return null;
  const bytes = [];
  for (let i = 0; i < 3; i++) {
    const current = address + i;
    if (current < windowStart || current > windowEnd) break;
    const value = reader.read(current);
    if (value === null || value === undefined || typeof value !== 'number') break;
    bytes.push(value & 0xff);
  }
  if (!bytes.length) return null;
  return decodeInstruction(bytes, 0, address);
}

// ---------------------------------------------------------------------------
// Labels / xrefs / shared annotation helpers
// ---------------------------------------------------------------------------

function normalizeInitialLabels(labels) {
  const map = new Map();
  if (!labels) return map;
  const add = (key, value) => {
    let address;
    if (typeof key === 'number') {
      address = key;
    } else if (typeof key === 'string') {
      const trimmed = key.trim();
      if (/^(?:0x|\$)[0-9a-f]+$/i.test(trimmed)) {
        address = parseInt(trimmed.replace(/^(?:0x|\$)/i, ''), 16);
      } else if (/^[0-9a-f]{1,4}$/i.test(trimmed)) {
        address = parseInt(trimmed, 16);
      } else if (/^\d+$/.test(trimmed)) {
        address = parseInt(trimmed, 10);
      }
    }
    if (!Number.isInteger(address) || address < 0 || address > 0xffff) return;
    if (value === undefined || value === null) return;
    map.set(address, String(value));
  };
  if (labels instanceof Map) {
    for (const [key, value] of labels) add(key, value);
  } else if (typeof labels === 'object') {
    for (const [key, value] of Object.entries(labels)) add(key, value);
  }
  return map;
}

function assignLabels(candidates, initialLabels) {
  const labelMap = new Map();
  const usedNames = new Set();
  for (const [addr, name] of initialLabels) {
    labelMap.set(addr, name);
    usedNames.add(name);
  }
  const sorted = [...new Set(candidates)]
    .filter((addr) => Number.isInteger(addr) && addr >= 0 && addr <= 0xffff)
    .sort((a, b) => a - b);
  for (const addr of sorted) {
    if (labelMap.has(addr)) continue;
    let name = `L_${hex4(addr)}`;
    if (usedNames.has(name)) {
      let suffix = 2;
      while (usedNames.has(`${name}_${suffix}`)) suffix++;
      name = `${name}_${suffix}`;
    }
    labelMap.set(addr, name);
    usedNames.add(name);
  }
  const labels = {};
  const addresses = [...labelMap.keys()].sort((a, b) => a - b);
  for (const addr of addresses) {
    labels[hex4(addr)] = labelMap.get(addr);
  }
  return { labelMap, labels };
}

function directXrefFor(insn) {
  if (insn.kind !== 'code') return null;
  if (insn.mode === 'rel') {
    return { from: insn.address, to: insn.operandValue, type: 'branch', mnemonic: insn.mnemonic };
  }
  if ((insn.mnemonic === 'JMP' || insn.mnemonic === 'JSR') && insn.mode === 'abs') {
    return {
      from: insn.address,
      to: insn.operandValue,
      type: insn.mnemonic === 'JMP' ? 'jmp' : 'jsr',
      mnemonic: insn.mnemonic,
    };
  }
  return null;
}

function sortXrefs(xrefs) {
  return xrefs.sort(
    (a, b) =>
      a.from - b.from ||
      a.to - b.to ||
      a.type.localeCompare(b.type) ||
      a.mnemonic.localeCompare(b.mnemonic),
  );
}

function applyLabels(instructions, labelMap) {
  for (const insn of instructions) {
    const text = operandTextFor(insn, labelMap);
    insn.operandText = text;
    insn.formatted = text ? `${insn.mnemonic} ${text}` : insn.mnemonic;
  }
}

function normalizeDataRanges(ranges) {
  if (!ranges) return [];
  const out = [];
  for (const range of ranges) {
    let start;
    let end;
    if (Array.isArray(range)) {
      [start, end] = range;
    } else if (range && typeof range === 'object') {
      start = range.start;
      end = range.end;
    } else {
      throw new TypeError('dataRanges entries must be {start,end} or [start,end]');
    }
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end > 0xffff ||
      start > end
    ) {
      throw new RangeError(`Invalid data range: ${JSON.stringify(range)}`);
    }
    out.push({ start, end });
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}

function makeInDataRange(dataRanges) {
  return (address) => {
    for (const range of dataRanges) {
      if (address >= range.start && address <= range.end) return true;
    }
    return false;
  };
}

function computeCoverage({
  windowStart,
  windowEnd,
  instructions,
  dataRanges,
  labels,
  xrefs,
  conflicts,
  indirectJumps,
  entries,
  limitReached,
  unvisitedAsData,
}) {
  const totalBytes = windowEnd - windowStart + 1;
  const classes = new Uint8Array(totalBytes); // 0 unvisited, 1 code, 2 excluded data, 3 raw .byte
  for (const insn of instructions) {
    const mark = insn.kind === 'code' ? 1 : 3;
    for (let i = 0; i < insn.length; i++) {
      const index = insn.address + i - windowStart;
      if (index >= 0 && index < totalBytes) classes[index] = mark;
    }
  }
  for (const range of dataRanges) {
    const start = Math.max(range.start, windowStart);
    const end = Math.min(range.end, windowEnd);
    for (let address = start; address <= end; address++) {
      const index = address - windowStart;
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
  const codeInstructionCount = instructions.filter((i) => i.kind === 'code').length;
  const dataInstructionCount = instructions.length - codeInstructionCount;
  const outOfWindowXrefCount = xrefs.filter(
    (xref) => xref.to < windowStart || xref.to > windowEnd,
  ).length;
  const dataBytes = totalBytes - codeBytes;
  const codePercent = Number(((codeBytes / totalBytes) * 100).toFixed(2));
  const coveragePercent = unvisitedAsData
    ? 100
    : Number((((codeBytes + excludedDataBytes + rawDataBytes) / totalBytes) * 100).toFixed(2));
  return {
    totalBytes,
    codeBytes,
    dataBytes,
    excludedDataBytes,
    rawDataBytes,
    unvisitedBytes,
    codePercent,
    coveragePercent,
    instructionCount: instructions.length,
    codeInstructionCount,
    dataInstructionCount,
    labelCount: Object.keys(labels).length,
    xrefCount: xrefs.length,
    conflictCount: conflicts.length,
    outOfWindowXrefCount,
    indirectJumpCount: indirectJumps.length,
    entryCount: entries.length,
    limitReached: Boolean(limitReached),
  };
}

// ---------------------------------------------------------------------------
// Linear disassembly
// ---------------------------------------------------------------------------

/**
 * Linearly disassemble every byte in [startAddress, endAddress] (inclusive).
 *
 * `memory` may be a Buffer/Uint8Array/Array (use `options.baseAddress` for the
 * CPU address of byte 0), a reader object `{ read(address) }`, or a reader
 * function. Decoding is sequential and does not attempt to separate code from
 * embedded data; unknown/truncated bytes become `.byte $XX`.
 */
export function disassembleRange(memory, options = {}) {
  const { reader, windowStart, windowEnd, bounds } = resolveMemory(memory, options);
  if (!Number.isInteger(windowStart) || !Number.isInteger(windowEnd)) {
    throw new RangeError('startAddress/endAddress must be integers');
  }
  if (windowStart > windowEnd) {
    throw new RangeError(`startAddress $${hex4(windowStart)} is after endAddress $${hex4(windowEnd)}`);
  }
  if (windowStart < bounds.start || windowEnd > bounds.end) {
    throw new RangeError(
      `range $${hex4(windowStart)}-$${hex4(windowEnd)} is outside readable bounds ` +
        `$${hex4(bounds.start)}-$${hex4(bounds.end)}`,
    );
  }

  const instructions = [];
  let address = windowStart;
  while (address <= windowEnd) {
    const insn = decodeAt(reader, address, windowStart, windowEnd);
    if (!insn || insn.length <= 0) break;
    instructions.push(insn);
    address += insn.length;
  }

  const xrefs = [];
  const indirectJumps = [];
  for (const insn of instructions) {
    const xref = directXrefFor(insn);
    if (xref) xrefs.push(xref);
    if (insn.kind === 'code' && insn.mnemonic === 'JMP' && insn.mode === 'ind') {
      indirectJumps.push({ from: insn.address, pointer: insn.operandValue });
    }
  }
  sortXrefs(xrefs);
  indirectJumps.sort((a, b) => a.from - b.from);

  const initialLabels = normalizeInitialLabels(options.labels);
  const candidates = [];
  for (const xref of xrefs) {
    if (xref.to >= windowStart && xref.to <= windowEnd) candidates.push(xref.to);
  }
  const { labelMap, labels } = assignLabels(candidates, initialLabels);
  applyLabels(instructions, labelMap);

  const entries = [];
  const conflicts = [];
  const coverage = computeCoverage({
    windowStart,
    windowEnd,
    instructions,
    dataRanges: [],
    labels,
    xrefs,
    conflicts,
    indirectJumps,
    entries,
    limitReached: false,
    unvisitedAsData: true,
  });

  return {
    mode: 'linear',
    verified: false,
    window: { start: windowStart, end: windowEnd, size: windowEnd - windowStart + 1 },
    entries,
    instructions,
    labels,
    xrefs,
    dataRanges: [],
    indirectJumps,
    conflicts,
    coverage,
  };
}

// ---------------------------------------------------------------------------
// Recursive flow-following disassembly / annotation
// ---------------------------------------------------------------------------

/**
 * Recursively disassemble from entry points, following branches, JMP and JSR
 * targets and fallthrough, stopping at RTS/RTI/BRK, data ranges and
 * out-of-window addresses. JSR targets are followed up to `options.jsrDepth`
 * call levels (default 1); set `options.followJsrs = false` to disable.
 *
 * Options:
 *   entries          array of CPU entry addresses (default [0xa000, 0xa008])
 *   baseAddress      CPU address of buffer[0] when memory is a raw buffer
 *   startAddress     window start (defaults to reader bounds / 0)
 *   endAddress       window end inclusive (defaults to reader bounds / 0xffff)
 *   labels           initial labels (Map address->name or { HEX4: name })
 *   dataRanges       [{start,end}] / [[start,end]] known data to exclude
 *   followJsrs       default true
 *   jsrDepth         default 1 (one JSR call level)
 *   maxInstructions  safety cap, default 200000
 */
export function disassembleRecursive(memory, options = {}) {
  const { reader, windowStart, windowEnd, bounds } = resolveMemory(memory, options);
  if (!Number.isInteger(windowStart) || !Number.isInteger(windowEnd)) {
    throw new RangeError('startAddress/endAddress must be integers');
  }
  if (windowStart > windowEnd) {
    throw new RangeError(`startAddress $${hex4(windowStart)} is after endAddress $${hex4(windowEnd)}`);
  }
  if (windowStart < bounds.start || windowEnd > bounds.end) {
    throw new RangeError(
      `window $${hex4(windowStart)}-$${hex4(windowEnd)} is outside readable bounds ` +
        `$${hex4(bounds.start)}-$${hex4(bounds.end)}`,
    );
  }

  const entriesOption =
    options.entries === undefined
      ? [0xa000, 0xa008]
      : Array.isArray(options.entries)
        ? options.entries
        : [options.entries];
  const entries = [];
  const seenEntries = new Set();
  for (const rawEntry of entriesOption) {
    if (!Number.isInteger(rawEntry) || rawEntry < 0 || rawEntry > 0xffff) {
      throw new RangeError(`Invalid entry address: ${JSON.stringify(rawEntry)}`);
    }
    if (!seenEntries.has(rawEntry)) {
      seenEntries.add(rawEntry);
      entries.push(rawEntry);
    }
  }

  const followJsrs = options.followJsrs !== false;
  const jsrDepth = Number.isInteger(options.jsrDepth) ? Math.max(0, options.jsrDepth) : 1;
  const maxInstructions = Number.isInteger(options.maxInstructions)
    ? Math.max(1, options.maxInstructions)
    : 200000;
  const dataRanges = normalizeDataRanges(options.dataRanges);
  const inDataRange = makeInDataRange(dataRanges);

  const windowSize = windowEnd - windowStart + 1;
  const byteOwner = new Int32Array(windowSize).fill(-1);
  const instructions = [];
  const insnByAddr = new Map();
  const xrefs = [];
  const xrefSeen = new Set();
  const indirectJumps = [];
  const conflicts = [];
  const conflictSeen = new Set();
  const queue = [];
  let queueHead = 0;
  const queued = new Set();
  let limitReached = false;

  const addXref = (xref) => {
    const key = `${xref.from}:${xref.to}:${xref.type}:${xref.mnemonic}`;
    if (xrefSeen.has(key)) return;
    xrefSeen.add(key);
    xrefs.push(xref);
  };

  const recordConflict = (address, existingStart) => {
    const key = `${address}:${existingStart}`;
    if (conflictSeen.has(key)) return;
    conflictSeen.add(key);
    conflicts.push({ address, existingStart });
  };

  const enqueue = (address, depth) => {
    if (!Number.isInteger(address)) return;
    const addr = address & 0xffff;
    if (addr < windowStart || addr > windowEnd) return;
    if (inDataRange(addr)) return;
    if (insnByAddr.has(addr) || queued.has(addr)) return;
    queued.add(addr);
    queue.push({ address: addr, depth });
  };

  for (const entry of entries) enqueue(entry, 0);

  while (queueHead < queue.length) {
    if (instructions.length >= maxInstructions) {
      limitReached = true;
      break;
    }
    const { address, depth } = queue[queueHead++];
    if (insnByAddr.has(address)) continue;
    if (address < windowStart || address > windowEnd || inDataRange(address)) continue;

    const insn = decodeAt(reader, address, windowStart, windowEnd);
    if (!insn) continue;

    let existingOwner = -1;
    for (let i = 0; i < insn.length; i++) {
      const index = address + i - windowStart;
      if (index < 0 || index >= windowSize) {
        existingOwner = -2;
        break;
      }
      if (byteOwner[index] !== -1) {
        existingOwner = byteOwner[index];
        break;
      }
    }
    if (existingOwner !== -1) {
      recordConflict(address, existingOwner);
      continue;
    }

    for (let i = 0; i < insn.length; i++) {
      byteOwner[address + i - windowStart] = address;
    }
    insnByAddr.set(address, insn);
    instructions.push(insn);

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
          mnemonic: insn.mnemonic,
        });
        enqueue(insn.operandValue, depth);
      } else {
        indirectJumps.push({ from: address, pointer: insn.operandValue });
      }
    } else if (insn.mnemonic === 'JSR' && insn.mode === 'abs') {
      addXref({
        from: address,
        to: insn.operandValue,
        type: 'jsr',
        mnemonic: insn.mnemonic,
      });
      enqueue(next, depth);
      if (followJsrs && depth < jsrDepth) enqueue(insn.operandValue, depth + 1);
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

  sortXrefs(xrefs);
  indirectJumps.sort((a, b) => a.from - b.from);
  conflicts.sort((a, b) => a.address - b.address || a.existingStart - b.existingStart);
  instructions.sort((a, b) => a.address - b.address);

  const initialLabels = normalizeInitialLabels(options.labels);
  const candidates = [];
  for (const entry of entries) {
    if (entry >= windowStart && entry <= windowEnd && !inDataRange(entry)) candidates.push(entry);
  }
  for (const xref of xrefs) {
    if (
      xref.to >= windowStart &&
      xref.to <= windowEnd &&
      !inDataRange(xref.to)
    ) {
      candidates.push(xref.to);
    }
  }
  const { labelMap, labels } = assignLabels(candidates, initialLabels);
  applyLabels(instructions, labelMap);

  const coverage = computeCoverage({
    windowStart,
    windowEnd,
    instructions,
    dataRanges,
    labels,
    xrefs,
    conflicts,
    indirectJumps,
    entries,
    limitReached,
    unvisitedAsData: false,
  });

  return {
    mode: 'recursive',
    verified: true,
    window: { start: windowStart, end: windowEnd, size: windowEnd - windowStart + 1 },
    entries,
    instructions,
    labels,
    xrefs,
    dataRanges,
    indirectJumps,
    conflicts,
    coverage,
  };
}

export default {
  MODE_INFO,
  OPCODES,
  OFFICIAL_OPCODE_COUNT,
  UNDOCUMENTED_OPCODE_COUNT,
  decodeInstruction,
  formatInstruction,
  formatAddress,
  hex2,
  hex4,
  makeBufferReader,
  disassembleRange,
  disassembleRecursive,
};
