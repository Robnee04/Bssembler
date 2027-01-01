// Reference MMC2 (iNES mapper 9) for the Punch-Out NES -> Bssembler port.
//
// Implements the Nintendo MMC2 (Punch-Out!!) mapper as used by the reference
// harness:
//   - PRG $6000-$7FFF: 8 KiB PRG RAM (no battery; initialized to zero)
//   - PRG $8000-$9FFF: switchable 8 KiB PRG bank (register $A000-$AFFF)
//   - PRG $A000-$FFFF: fixed to the last three 8 KiB PRG banks (banks 13/14/15
//     for the 16-bank / 128 KiB Punch-Out PRG ROM)
//   - CHR $0000-$0FFF: 4 KiB CHR bank selected by latch 0 ($FD -> $B000 bank,
//     $FE -> $C000 bank)
//   - CHR $1000-$1FFF: 4 KiB CHR bank selected by latch 1 ($FD -> $D000 bank,
//     $FE -> $E000 bank)
//   - $F000-$FFFF: nametable mirroring (bit 0: 0 = vertical, 1 = horizontal)
//
// CHR latch behavior (NESdev MMC2 rules, evaluated AFTER the triggering read so
// the triggering access itself still sees the old bank):
//   - PPU $0FD8-$0FDF read -> latch 0 = $FD
//   - PPU $0FE8-$0FEF read -> latch 0 = $FE
//   - PPU $1FD8-$1FDF read -> latch 1 = $FD
//   - PPU $1FE8-$1FEF read -> latch 1 = $FE
// Only the high-byte pattern fetches of tiles $FD/$FE fall in those ranges, so
// any tile fetch of tile $FD or $FE through the PPU triggers the switch.
//
// Power-on/reset state used here (documented contract): both latches = $FD,
// all CHR bank registers = 0, PRG bank = 0, PRG RAM = 0, mirroring from the
// constructor option (default 'horizontal').
//
// Notes:
//   - CHR bank registers keep the low 5 bits (32 banks / 128 KiB). Looking up a
//     bank wraps modulo the available CHR bank count; for 32 banks this is
//     exactly bits 0-4.
//   - PRG bank select keeps the low 4 bits; lookup wraps modulo the available
//     PRG bank count (16 banks for Punch-Out).
//   - Addresses outside the windows above return 0 (no open-bus modeling).
//   - Writes to unmapped CPU addresses ($0000-$5FFF, $8000-$9FFF) are ignored.
//   - CHR ROM is read-only; there is no ppuWrite path.
//
// This module is Node-only, dependency-free and deterministic.

const PRG_RAM_SIZE = 0x2000;
const PRG_BANK_SIZE = 0x2000;
const CHR_BANK_SIZE = 0x1000;

function encodeBytes(u8) {
  return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
}

function decodeBytes(value, target, name) {
  let bytes;
  if (typeof value === 'string') {
    bytes = Buffer.from(value, 'base64');
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else if (Array.isArray(value)) {
    bytes = Uint8Array.from(value);
  } else {
    throw new Error(`MMC2.setState: ${name} must be base64 string or byte array`);
  }
  if (bytes.length !== target.length) {
    throw new Error(`MMC2.setState: ${name} length ${bytes.length} != ${target.length}`);
  }
  target.set(bytes);
}

function normalizeMirroring(value) {
  return value === 'vertical' ? 'vertical' : 'horizontal';
}

function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

export class MMC2 {
  /**
   * @param {Uint8Array|Buffer} prgRom 128 KiB PRG ROM (multiple of 8 KiB)
   * @param {Uint8Array|Buffer} chrRom 128 KiB CHR ROM (multiple of 4 KiB)
   * @param {{ mirroring?: 'horizontal'|'vertical' }} [options]
   */
  constructor(prgRom, chrRom, { mirroring = 'horizontal' } = {}) {
    if (!prgRom || typeof prgRom.length !== 'number' || prgRom.length === 0) {
      throw new TypeError('MMC2: prgRom must be a non-empty byte buffer');
    }
    if (!chrRom || typeof chrRom.length !== 'number' || chrRom.length === 0) {
      throw new TypeError('MMC2: chrRom must be a non-empty byte buffer');
    }
    if (prgRom.length % PRG_BANK_SIZE !== 0) {
      throw new Error(`MMC2: PRG ROM size ${prgRom.length} is not a multiple of 8 KiB`);
    }
    if (chrRom.length % CHR_BANK_SIZE !== 0) {
      throw new Error(`MMC2: CHR ROM size ${chrRom.length} is not a multiple of 4 KiB`);
    }
    this.prgRom = prgRom;
    this.chrRom = chrRom;
    this.prgBankCount = prgRom.length / PRG_BANK_SIZE;
    this.chrBankCount = chrRom.length / CHR_BANK_SIZE;

    this.prgRam = new Uint8Array(PRG_RAM_SIZE);
    this._mirroring = normalizeMirroring(mirroring);

    // Registers are plain public fields (useful for tests/debugging/tracing).
    this.prgBank = 0; // $A000-$AFFF (low 4 bits)
    this.chrBank0FD = 0; // $B000-$BFFF (low 5 bits)
    this.chrBank0FE = 0; // $C000-$CFFF (low 5 bits)
    this.chrBank1FD = 0; // $D000-$DFFF (low 5 bits)
    this.chrBank1FE = 0; // $E000-$EFFF (low 5 bits)
    this.latch0 = 0xfd; // $0000-$0FFF selected bank latch ($FD or $FE)
    this.latch1 = 0xfd; // $1000-$1FFF selected bank latch ($FD or $FE)
  }

  /** Current nametable mirroring arrangement: 'horizontal' or 'vertical'. */
  get mirroring() {
    return this._mirroring;
  }

  _resolvePrgBank(bank) {
    if (isPowerOfTwo(this.prgBankCount)) return bank & (this.prgBankCount - 1);
    return bank % this.prgBankCount;
  }

  _resolveChrBank(bank) {
    if (isPowerOfTwo(this.chrBankCount)) return bank & (this.chrBankCount - 1);
    return bank % this.chrBankCount;
  }

  /**
   * CPU read for the whole 64 KiB address space. Addresses outside the MMC2
   * windows return 0.
   */
  cpuRead(addr) {
    addr &= 0xffff;
    if (addr >= 0x6000 && addr <= 0x7fff) {
      return this.prgRam[addr - 0x6000];
    }
    if (addr >= 0x8000 && addr <= 0x9fff) {
      const bank = this._resolvePrgBank(this.prgBank & 0x0f);
      return this.prgRom[bank * PRG_BANK_SIZE + (addr - 0x8000)];
    }
    if (addr >= 0xa000) {
      const rel = addr - 0xa000;
      const slot = rel >> 13; // 0 -> $A000-$BFFF, 1 -> $C000-$DFFF, 2 -> $E000-$FFFF
      const within = rel & 0x1fff;
      let bank = this.prgBankCount - 3 + slot;
      if (bank < 0) bank = ((bank % this.prgBankCount) + this.prgBankCount) % this.prgBankCount;
      else if (bank >= this.prgBankCount) bank %= this.prgBankCount;
      const offset = bank * PRG_BANK_SIZE + within;
      return offset < this.prgRom.length ? this.prgRom[offset] : 0;
    }
    return 0;
  }

  /**
   * CPU write for the whole 64 KiB address space. Bank/mirroring registers
   * decode on their 4 KiB ranges ($A000-$AFFF ... $F000-$FFFF).
   */
  cpuWrite(addr, value) {
    addr &= 0xffff;
    value &= 0xff;
    if (addr >= 0x6000 && addr <= 0x7fff) {
      this.prgRam[addr - 0x6000] = value;
      return;
    }
    if (addr >= 0xa000 && addr <= 0xffff) {
      switch (addr & 0xf000) {
        case 0xa000:
          this.prgBank = value & 0x0f;
          break;
        case 0xb000:
          this.chrBank0FD = value & 0x1f;
          break;
        case 0xc000:
          this.chrBank0FE = value & 0x1f;
          break;
        case 0xd000:
          this.chrBank1FD = value & 0x1f;
          break;
        case 0xe000:
          this.chrBank1FE = value & 0x1f;
          break;
        case 0xf000:
          // bit 0: 0 = vertical, 1 = horizontal
          this._mirroring = (value & 1) ? 'horizontal' : 'vertical';
          break;
        default:
          break;
      }
    }
  }

  /**
   * PPU pattern-table read ($0000-$1FFF). Returns 0 for addresses >= $2000.
   * Updates CHR latches AFTER the byte has been selected, so a triggering read
   * is served from the old bank.
   */
  ppuRead(addr) {
    addr &= 0x3fff;
    if (addr >= 0x2000) return 0;

    let bankReg;
    if (addr < 0x1000) {
      bankReg = this.latch0 === 0xfd ? this.chrBank0FD : this.chrBank0FE;
    } else {
      bankReg = this.latch1 === 0xfd ? this.chrBank1FD : this.chrBank1FE;
    }
    const bank = this._resolveChrBank(bankReg & 0x1f);
    const offset = bank * CHR_BANK_SIZE + (addr & 0x0fff);
    const value = offset < this.chrRom.length ? this.chrRom[offset] : 0;

    // Latch updates happen after the read returns its byte.
    if (addr < 0x1000) {
      if (addr >= 0x0fd8 && addr <= 0x0fdf) this.latch0 = 0xfd;
      else if (addr >= 0x0fe8 && addr <= 0x0fef) this.latch0 = 0xfe;
    } else {
      if (addr >= 0x1fd8 && addr <= 0x1fdf) this.latch1 = 0xfd;
      else if (addr >= 0x1fe8 && addr <= 0x1fef) this.latch1 = 0xfe;
    }
    return value;
  }

  /** Complete JSON-serializable mapper state. */
  getState() {
    return {
      version: 1,
      prgRam: encodeBytes(this.prgRam),
      prgBank: this.prgBank,
      chrBank0FD: this.chrBank0FD,
      chrBank0FE: this.chrBank0FE,
      chrBank1FD: this.chrBank1FD,
      chrBank1FE: this.chrBank1FE,
      latch0: this.latch0,
      latch1: this.latch1,
      mirroring: this._mirroring,
    };
  }

  /** Restore state produced by getState(). */
  setState(state) {
    if (!state || typeof state !== 'object') {
      throw new TypeError('MMC2.setState: state must be an object');
    }
    if (state.version !== undefined && state.version !== 1) {
      throw new Error(`MMC2.setState: unsupported state version ${state.version}`);
    }
    if (state.prgRam !== undefined) decodeBytes(state.prgRam, this.prgRam, 'prgRam');
    this.prgBank = (state.prgBank | 0) & 0x0f;
    this.chrBank0FD = (state.chrBank0FD | 0) & 0x1f;
    this.chrBank0FE = (state.chrBank0FE | 0) & 0x1f;
    this.chrBank1FD = (state.chrBank1FD | 0) & 0x1f;
    this.chrBank1FE = (state.chrBank1FE | 0) & 0x1f;
    this.latch0 = state.latch0 === 0xfe ? 0xfe : 0xfd;
    this.latch1 = state.latch1 === 0xfe ? 0xfe : 0xfd;
    if (state.mirroring !== undefined) this._mirroring = normalizeMirroring(state.mirroring);
  }

  /** Compact human-readable summary for debugging/tracing. */
  getDebugState() {
    return {
      prgBank: this.prgBank,
      chrBank0FD: this.chrBank0FD,
      chrBank0FE: this.chrBank0FE,
      chrBank1FD: this.chrBank1FD,
      chrBank1FE: this.chrBank1FE,
      latch0: this.latch0,
      latch1: this.latch1,
      latch0Hex: `0x${this.latch0.toString(16).toUpperCase()}`,
      latch1Hex: `0x${this.latch1.toString(16).toUpperCase()}`,
      mirroring: this._mirroring,
    };
  }
}

export default MMC2;
