// Stage 2 dynamic-verification table decoders for Punch-Out!! (Rev 1).
//
// Pure ROM/state decoders used by tools/punchout/state-dump.mjs consumers,
// tests/punchout-state-dump-test.mjs and MD/game/PUNCHOUT_DATA_FORMAT.md.
// No emulator state is mutated here; Node built-ins only.

export const A0D1_TUPLES_ADDR = 0xa0d1;
export const A10D_PROGRESS_ADDR = 0xa10d;
export const A185_INDEX_ADDR = 0xa185;
export const A18D_RECORD_ADDR = 0xa18d;
export const BANK9_SCENE_POINTER_TABLE = 0x827b;
export const BANK9_SCENE_RECORD_COUNT = 17;
export const C113_SCRIPT_POINTER_BASE = 0x8002; // $C113 reads base word at bank+$8002
export const C118_SCRIPT_POINTER_BASE = 0x8000; // $C118 reads base word at bank+$8000

/** Read one byte from a switchable PRG bank (CPU $8000-$9FFF). */
export function readBankByte(rom, bank, cpuAddr) {
  if (cpuAddr < 0x8000 || cpuAddr > 0x9fff) {
    throw new RangeError(`readBankByte: CPU $${cpuAddr.toString(16)} outside $8000-$9FFF`);
  }
  if (bank < 0 || bank >= rom.prgBanks.length) {
    throw new RangeError(`readBankByte: invalid PRG bank ${bank}`);
  }
  return rom.prgBanks[bank][cpuAddr - 0x8000];
}

/** Read a little-endian 16-bit word from a switchable PRG bank. */
export function readBankWord(rom, bank, cpuAddr) {
  return readBankByte(rom, bank, cpuAddr) | (readBankByte(rom, bank, cpuAddr + 1) << 8);
}

/** Read one byte from the fixed PRG window (CPU $A000-$FFFF, banks 13-15). */
export function readFixedByte(rom, cpuAddr) {
  if (cpuAddr < 0xa000 || cpuAddr > 0xffff) {
    throw new RangeError(`readFixedByte: CPU $${cpuAddr.toString(16)} outside $A000-$FFFF`);
  }
  const offset = 13 * 8192 + (cpuAddr - 0xa000);
  return rom.prg[offset];
}

/** Read a little-endian 16-bit word from the fixed PRG window. */
export function readFixedWord(rom, cpuAddr) {
  return readFixedByte(rom, cpuAddr) | (readFixedByte(rom, cpuAddr + 1) << 8);
}

/** Read an arbitrary CPU address using fixed or switchable bank context. */
export function readCpuByte(rom, cpuAddr, switchableBank = null) {
  if (cpuAddr >= 0xa000 && cpuAddr <= 0xffff) return readFixedByte(rom, cpuAddr);
  if (cpuAddr >= 0x8000 && cpuAddr <= 0x9fff) {
    if (switchableBank === null || switchableBank === undefined) {
      throw new Error(`readCpuByte: $${cpuAddr.toString(16)} requires switchableBank`);
    }
    return readBankByte(rom, switchableBank, cpuAddr);
  }
  throw new RangeError(`readCpuByte: CPU $${cpuAddr.toString(16)} is not PRG ROM`);
}

/**
 * Decode the $A0D1 (bank, recordOffset) tuple table used by $AAE5.
 * Entries are pairs of bytes: [PRG bank (0-5), 16-byte record offset
 * ($00,$10,$20,$30,$40)]. The table extends to $FF/$FF and contains holes
 * ($FF/$FF entries) before the final terminator.
 */
export function decodeA0D1Tuples(rom) {
  const entries = [];
  const holes = [];
  // The tuple table occupies $A0D1..$A10C (30 pairs = 29 entries + $FFFF
  // terminator); $A10D immediately starts the 4-byte progression table.
  // Entries 14..18 are $FF/$FF holes, entries 19..28 are additional valid
  // pairs used for special/later scenes (e.g. $01=$13/$14 from $A541/$A185).
  const maxPairIndex = (A10D_PROGRESS_ADDR - A0D1_TUPLES_ADDR) / 2 - 1;
  for (let i = 0; i <= maxPairIndex; i++) {
    const addr = A0D1_TUPLES_ADDR + i * 2;
    const bank = readFixedByte(rom, addr);
    const recordOffset = readFixedByte(rom, addr + 1);
    if (i === maxPairIndex) {
      if (bank !== 0xff || recordOffset !== 0xff) {
        throw new Error('decodeA0D1Tuples: missing $FFFF terminator at table end');
      }
      return {
        address: A0D1_TUPLES_ADDR,
        entries,
        holes,
        terminatorIndex: i,
        terminatorAddress: addr,
        validCount: entries.filter((e) => e.valid).length,
      };
    }
    if (bank === 0xff && recordOffset === 0xff) {
      entries.push({
        index: i,
        tupleAddress: addr,
        bank: 0xff,
        recordOffset: 0xff,
        recordIndex: null,
        valid: false,
        hole: true,
      });
      holes.push(i);
      continue;
    }
    const valid = bank <= 5 && (recordOffset & 0x0f) === 0 && recordOffset <= 0x40;
    entries.push({
      index: i,
      tupleAddress: addr,
      bank,
      recordOffset,
      recordIndex: recordOffset >> 4,
      valid,
      hole: !valid,
    });
  }
  throw new Error('decodeA0D1Tuples: no $FFFF terminator found');
}

/** Decode one 16-byte per-bank scene/opponent parameter record. */
export function decodeBankRecord(rom, bank, recordOffset) {
  const base = 0x8000 + recordOffset;
  const bytes = [];
  for (let i = 0; i < 16; i++) bytes.push(readBankByte(rom, bank, base + i));
  const words = [];
  for (let i = 0; i < 8; i++) words.push(bytes[i * 2] | (bytes[i * 2 + 1] << 8));
  return {
    bank,
    recordOffset,
    recordIndex: recordOffset >> 4,
    cpuBase: base,
    hex: Buffer.from(bytes).toString('hex'),
    bytes,
    words,
    fields: {
      w0: words[0],
      w1: words[1],
      w2: words[2],
      w3: words[3],
      w4: words[4],
      w5: words[5],
      w6: words[6],
      w7: words[7],
    },
    paramBlockPointer: words[7], // read at $8000 + $0E + recordOffset by $AAE5
  };
}

/** Decode the first `count` 16-byte records of a bank's $8000 table. */
export function decodeBankRecordTable(rom, bank, count = 5) {
  const records = [];
  for (let i = 0; i < count; i++) {
    records.push(decodeBankRecord(rom, bank, i * 0x10));
  }
  return { bank, count, records };
}

/** Decode bank 2's $8000 record table (records 0..4 at offsets $00..$40). */
export function decodeBank2Table(rom, count = 5) {
  return decodeBankRecordTable(rom, 2, count);
}

/** Read a 0x60-byte scene parameter block pointed to by a record word. */
export function readParamBlock(rom, bank, cpuAddr, length = 0x60) {
  const bytes = [];
  for (let i = 0; i < length; i++) bytes.push(readBankByte(rom, bank, cpuAddr + i));
  return { bank, cpuAddr, length, hex: Buffer.from(bytes).toString('hex'), bytes };
}

/**
 * Decode the bank 9 scene/opponent descriptor table at CPU $827B (17 pointers)
 * and the 16-byte records loaded into CPU RAM $06E0-$06EF by $BCBE.
 * A record is followed at +16 by a pointer to its $BEED OAM init list.
 */
export function decodeBank9SceneRecords(rom) {
  const records = [];
  for (let i = 0; i < BANK9_SCENE_RECORD_COUNT; i++) {
    const ptrAddr = BANK9_SCENE_POINTER_TABLE + i * 2;
    const pointer = readBankWord(rom, 9, ptrAddr);
    if (pointer < 0x8000 || pointer > 0x9fff - 18) {
      throw new Error(`decodeBank9SceneRecords: record ${i} pointer $${pointer.toString(16)} out of bank 9`);
    }
    const bytes = [];
    for (let k = 0; k < 16; k++) bytes.push(readBankByte(rom, 9, pointer + k));
    const words = [];
    for (let k = 0; k < 8; k++) words.push(bytes[k * 2] | (bytes[k * 2 + 1] << 8));
    const oamInitPointer = readBankWord(rom, 9, pointer + 16);
    records.push({
      index: i,
      pointerTableAddr: ptrAddr,
      pointer,
      hex: Buffer.from(bytes).toString('hex'),
      bytes,
      words,
      fields: {
        scriptTablePtr: words[0],
        spriteTablePtr: words[1],
        bytes4_5: [bytes[4], bytes[5]],
        bytes6_7: [bytes[6], bytes[7]],
        bytes8_9: [bytes[8], bytes[9]],
        palettePtr: words[5],
        secondaryPtr: words[6],
        chrUpperBank: bytes[14],
        chrLowerBank: bytes[15],
      },
      oamInitPointer,
    });
  }
  return {
    bank: 9,
    pointerTableAddr: BANK9_SCENE_POINTER_TABLE,
    recordCount: records.length,
    records,
  };
}

/**
 * Decode the 4-byte progression/record table at $A10D (indexed by scene $01
 * in $AE28). Entry 0..13 are present followed by $FF terminator.
 */
export function decodeProgressRecords(rom) {
  const records = [];
  let terminatorIndex = null;
  for (let i = 0; i < 32; i++) {
    const addr = A10D_PROGRESS_ADDR + i * 4;
    const b = [
      readFixedByte(rom, addr),
      readFixedByte(rom, addr + 1),
      readFixedByte(rom, addr + 2),
      readFixedByte(rom, addr + 3),
    ];
    if (b[0] === 0xff && b[1] === 0xff) {
      terminatorIndex = i;
      break;
    }
    records.push({
      index: i,
      address: addr,
      byte0: b[0],
      byte1: b[1],
      flagByte: b[2],
      byte3: b[3],
    });
  }
  return { address: A10D_PROGRESS_ADDR, records, terminatorIndex };
}

/** Decode the 8-byte $A185 index table used at $A477. */
export function decodeA185Table(rom) {
  const values = [];
  for (let i = 0; i < 8; i++) values.push(readFixedByte(rom, A185_INDEX_ADDR + i));
  return { address: A185_INDEX_ADDR, values };
}

/** Decode the 14-byte $A18D record/difficulty byte table used at $AE8B. */
export function decodeA18DTable(rom) {
  const values = [];
  for (let i = 0; i < 14; i++) values.push(readFixedByte(rom, A18D_RECORD_ADDR + i));
  return { address: A18D_RECORD_ADDR, values };
}

// ---------------------------------------------------------------------------
// $C113 PPU bytecode script parsing
// ---------------------------------------------------------------------------

/** Read a 16-bit pointer from the current bank at CPU address `baseCpu + offset`. */
function readBankWordRel(rom, bank, baseCpu, offset) {
  const addr = baseCpu + offset;
  if (addr < 0x8000 || addr + 1 > 0x9fff) {
    throw new RangeError(`readBankWordRel: $${addr.toString(16)} outside bank ${bank} window`);
  }
  return readBankWord(rom, bank, addr);
}

/**
 * Parse a $C113-style script header and its 3-byte pointer entries.
 * baseCpu defaults to the word at bank+$8002 ($C113 selector convention).
 */
export function decodeC113Script(rom, bank, index, baseCpu = null) {
  const base = baseCpu === null
    ? readBankWord(rom, bank, C113_SCRIPT_POINTER_BASE)
    : baseCpu;
  const scriptPtr = readBankWordRel(rom, bank, base, index * 2);
  const low = readBankByte(rom, bank, scriptPtr);
  const high = readBankByte(rom, bank, scriptPtr + 1);
  const entries = [];
  for (let p = 2; p < 0x2000 - 2; p += 3) {
    const tag = readBankByte(rom, bank, scriptPtr + p);
    if (tag === 0) break;
    const lo = readBankByte(rom, bank, scriptPtr + p + 1);
    const hi = readBankByte(rom, bank, scriptPtr + p + 2);
    entries.push({ tag, pointer: lo | (hi << 8) });
  }
  return {
    bank,
    index,
    baseCpu: base,
    scriptPointer: scriptPtr,
    ppuAddr: (high << 8) | low,
    headerBytes: [low, high],
    entries,
  };
}

/**
 * Decode one $C113 data stream into an op list. This models the PPU-bytecode
 * interpreter control flow in fixed bank $C155-$C247 closely enough for
 * title/menu streams:
 *   0x0n increment run, 0x1n-0x4n literal copy, 0x5n repeated increment run,
 *   0x6n-0x7n repeated block, 0x8n offset/VAT prefix, 0x90 address advance,
 *   0xA0-0xE0 fill byte, 0xF0 fill $FF.
 */
export function decodeC113Stream(rom, bank, streamPointer, options = {}) {
  const { maxOps = 4096, maxBytes = 4096 } = options;
  const startOffset = streamPointer - 0x8000;
  if (startOffset < 0 || startOffset >= 0x2000) {
    throw new RangeError(`decodeC113Stream: $${streamPointer.toString(16)} outside bank ${bank}`);
  }
  const data = rom.prgBanks[bank];
  const ops = [];
  let p = startOffset;
  const end = Math.min(data.length, startOffset + maxBytes);
  const countNibble = (low) => (low === 0 ? 256 : low);
  const countFill = (low) => (low === 0 ? 32 : low);
  while (p < end && ops.length < maxOps) {
    const cmd = data[p++];
    if (cmd === 0) {
      ops.push({ index: ops.length, cmd, type: 'end' });
      break;
    }
    const low = cmd & 0x0f;
    const high = cmd & 0xf0;
    if (high === 0x00) {
      const base = data[p++];
      ops.push({ index: ops.length, cmd, type: 'increment-run', count: countNibble(low), base });
    } else if (high >= 0x10 && high <= 0x40) {
      const count = countNibble(low);
      const bytes = Array.from(data.subarray(p, p + count));
      p += count;
      ops.push({ index: ops.length, cmd, type: 'literal-copy', count, bytes });
    } else if (high === 0x50) {
      const repeats = countNibble(low);
      const count = data[p++];
      const start = data[p++];
      // The interpreter rewinds Y and repeats the same run `repeats` times.
      ops.push({ index: ops.length, cmd, type: 'repeated-increment-run', repeats, count, start });
    } else if (high === 0x60 || high === 0x70) {
      const repeats = countNibble(low);
      const blockStart = p;
      let count = 0;
      let bytes = [];
      for (let r = 0; r < repeats; r++) {
        count = data[p++];
        const chunk = data.subarray(p, p + count);
        if (r === 0) bytes = Array.from(chunk);
        p += count;
      }
      ops.push({ index: ops.length, cmd, type: 'repeated-block', repeats, blockStart, count, bytes });
    } else if (high === 0x80) {
      // 0x8x chains accumulate a column/offset delta into X; the terminating
      // non-0x80 byte is not consumed by the 0x80 path.
      let delta = low;
      while (p < end && (data[p] & 0xf0) === 0x80) {
        delta += data[p] & 0x0f;
        p++;
      }
      ops.push({ index: ops.length, cmd, type: 'set-offset', delta });
    } else if (high === 0x90) {
      ops.push({ index: ops.length, cmd, type: 'advance' });
    } else if (high >= 0xa0 && high <= 0xe0) {
      const value = data[p++];
      ops.push({ index: ops.length, cmd, type: 'fill', value, count: countFill(low) });
    } else if (high === 0xf0) {
      ops.push({ index: ops.length, cmd, type: 'fill', value: 0xff, count: countFill(low) });
    } else {
      throw new Error(`decodeC113Stream: unsupported command $${cmd.toString(16)} at bank ${bank} $${(0x8000 + p - 1).toString(16)}`);
    }
  }
  return {
    bank,
    streamPointer,
    nextPointer: 0x8000 + p,
    ops,
  };
}

// ---------------------------------------------------------------------------
// Text / font mapping (CHR bank 0)
// ---------------------------------------------------------------------------

export const FONT_CHR_BANK = 0;
export const FONT_TILE_LETTER_A = 0x0b;
export const FONT_TILE_LETTER_Z = 0x24;
export const FONT_TILE_SPACE = 0xff;

/**
 * Map CHR bank 0 font tile indices to characters. Verified against the
 * rendered title/menu nametables:
 *   $01-$0A -> '0'-'9' (glyph shapes match digits; HUD confirmation pending)
 *   $0B-$24 -> 'A'-'Z'
 *   $25 '.' (dot glyph), $26 "'" (apostrophe; "MIKE TYSON'S"), $27 '!' ("CHALLENGE!!")
 *   $FF -> ' ' (blank/space; $FD/$FE are blank MMC2 latch markers)
 */
export function fontTileToChar(tile) {
  const t = tile & 0xff;
  if (t >= 0x01 && t <= 0x0a) return String.fromCharCode(0x30 + (t - 0x01));
  if (t >= FONT_TILE_LETTER_A && t <= FONT_TILE_LETTER_Z) {
    return String.fromCharCode(0x41 + (t - FONT_TILE_LETTER_A));
  }
  if (t === 0x25) return '.';
  if (t === 0x26) return "'";
  if (t === 0x27) return '!';
  if (t === FONT_TILE_SPACE) return ' ';
  if (t === 0xfd || t === 0xfe) return '';
  return null;
}

/** Decode a tile-byte list into text; unknown/non-font tiles become spaces. */
export function decodeTileText(tiles, { trim = false, unknown = ' ' } = {}) {
  let out = '';
  for (const t of tiles) {
    const ch = fontTileToChar(t);
    out += ch === null ? unknown : ch;
  }
  return trim ? out.replace(/\s+/g, ' ').trim() : out;
}

/**
 * Return the 32 visible tile bytes of a nametable row for a state dump,
 * following the active scroll coarse-X/nametable-X and horizontal neighbor.
 */
export function visibleNametableRowTiles(dump, row) {
  if (!dump || !dump.ppu || !dump.ppu.nametables) {
    throw new TypeError('visibleNametableRowTiles requires a state dump');
  }
  const screens = dump.ppu.nametables.screens;
  const t = dump.ppu.scroll.t;
  const baseLogical = ((t.nametableY & 1) << 1) | (t.nametableX & 1);
  const coarseX = t.coarseX & 0x1f;
  const out = [];
  for (let i = 0; i < 32; i++) {
    const total = coarseX + i;
    const logical = (baseLogical & ~1) | ((baseLogical & 1) ^ ((total >> 5) & 1));
    const col = total & 31;
    const screen = screens[logical];
    out.push(screen.tiles[row * 32 + col]);
  }
  return out;
}

/** Decode a visible nametable row of a state dump into text. */
export function decodeVisibleRowText(dump, row, options = {}) {
  return decodeTileText(visibleNametableRowTiles(dump, row), options);
}

export default {
  A0D1_TUPLES_ADDR,
  A10D_PROGRESS_ADDR,
  A185_INDEX_ADDR,
  A18D_RECORD_ADDR,
  BANK9_SCENE_POINTER_TABLE,
  BANK9_SCENE_RECORD_COUNT,
  readBankByte,
  readBankWord,
  readFixedByte,
  readFixedWord,
  readCpuByte,
  decodeA0D1Tuples,
  decodeBankRecord,
  decodeBankRecordTable,
  decodeBank2Table,
  readParamBlock,
  decodeBank9SceneRecords,
  decodeProgressRecords,
  decodeA185Table,
  decodeA18DTable,
  decodeC113Script,
  decodeC113Stream,
  fontTileToChar,
  decodeTileText,
  visibleNametableRowTiles,
  decodeVisibleRowText,
  FONT_CHR_BANK,
  FONT_TILE_LETTER_A,
  FONT_TILE_LETTER_Z,
  FONT_TILE_SPACE,
};
