/* Deterministic NES 2A03 (6502 without decimal mode) CPU core.
 *
 * Part of the Punch-Out!! reference NES runtime (Stage 2 dynamic oracle).
 *
 * Public API (frozen — integration relies on it):
 *   class CPU6502
 *     constructor(bus)   bus: { read(addr) -> 0..255, write(addr, value) }
 *     reset()            NES reset sequence; returns 7, sets cycles = 7
 *     step()             execute one instruction at PC; returns its cycle count
 *     nmi()              NMI entry via $FFFA/$FFFB; returns 7
 *     irq()              IRQ entry via $FFFE/$FFFF if I clear; returns 7 or 0
 *     getState()         JSON-serializable { pc, a, x, y, sp, p, cycles }
 *     setState(state)    restore state
 *     fields: pc, a, x, y, sp, p, cycles
 *
 * Accuracy / modeling notes
 * -------------------------
 * - NES 2A03 has no BCD arithmetic: ADC/SBC always use binary arithmetic even
 *   when the D flag is set. The D flag itself is still stored/cleared by
 *   SED/CLD, pushed by PHP/BRK/NMI/IRQ and restored by PLP/RTI.
 * - Cycle counts are NES-accurate at instruction granularity: page-cross
 *   penalties for read instructions (abs,X / abs,Y / (zp),Y), taken-branch and
 *   branch page-cross penalties, write instructions never taking a page-cross
 *   penalty, RMW abs,X always taking 7 cycles, JSR/RTS/RTI/BRK 6/6/6/7, etc.
 * - Bus-cycle ordering inside an instruction is simplified: operand and data
 *   accesses go through bus.read/bus.write in logical order. Dummy reads are
 *   not issued. Memory RMW instructions do issue a dummy write of the old
 *   value before the final write (read old, write old, write new), matching
 *   the 6502 RMW write sequence while still charging the instruction's full
 *   documented cycle count.
 * - BRK reads and skips its padding byte, pushes PC high, PC low, then P with
 *   B=1 and bit 5 set, sets I, and vectors through $FFFE/$FFFF (7 cycles).
 * - NMI/IRQ push PC high, PC low, then P with B=0 and bit 5 set, set I, and
 *   vector through $FFFA/$FFFB or $FFFE/$FFFF (7 cycles).
 * - P storage: bit 5 is always kept set and bit 4 (B) is always kept clear in
 *   the register. PHP/BRK/NMI/IRQ compose the pushed byte explicitly; PLP/RTI
 *   restore P as (pulled & 0xCF) | 0x20 (B discarded, bit 5 forced set).
 * - Reset sets A=X=Y=0, SP=0xFD, P=0x24 (I+U), PC = [$FFFC..$FFFD], and sets
 *   cycles to 7 (not added to a prior count). Constructing the CPU starts at
 *   cycles = 0 in a zeroed power-on-ish state until reset() is called.
 *   This is consistent through getState()/setState().
 * - Undocumented opcodes implemented: NOP variants, LAX, SAX, DCP, ISC, SLO,
 *   RLA, SRE, RRA, ANC, ALR, ARR, XAA (magic 0xEE), AXS (SBX), LAS, USBC ($EB),
 *   and approximate SHY/SHX/AHX/TAS. Unstable stores approximate the real
 *   behavior: stored value = reg & ((baseHigh + 1) & 0xFF); on a page crossing
 *   the store address high byte is replaced by the stored value (TAS also
 *   sets SP = A & X first). These unstable behaviors vary on real silicon.
 * - All remaining undefined opcodes (including JAM/KIL opcodes
 *   $02,$12,$22,$32,$42,$52,$62,$72,$92,$B2,$D2,$F2) are treated as 1-byte,
 *   2-cycle NOPs and never throw.
 * - getState()/setState() are valid at instruction boundaries (step() is
 *   atomic). No state beyond the seven public fields is needed for exact
 *   continuation; effective-address scratch fields are transient within a
 *   single step().
 */

export const FLAG_C = 0x01; // Carry
export const FLAG_Z = 0x02; // Zero
export const FLAG_I = 0x04; // IRQ disable
export const FLAG_D = 0x08; // Decimal (ignored for arithmetic on NES 2A03)
export const FLAG_B = 0x10; // Break (only meaningful when pushed)
export const FLAG_U = 0x20; // Unused, always set in P
export const FLAG_V = 0x40; // Overflow
export const FLAG_N = 0x80; // Negative

export const VECTOR_NMI = 0xFFFA;
export const VECTOR_RESET = 0xFFFC;
export const VECTOR_IRQ = 0xFFFE;

/* One row per high nibble; each row has 16 entries [name, mode, cycles, kind].
 * kind: 'read' (operand read; page-cross applies to absx/absy/indy),
 *       'write' (memory store; no page-cross penalty),
 *       'rmw' (memory read-modify-write; cycles include dummy accesses),
 *       'acc' (accumulator shift/rotate),
 *       'special' (flags, transfers, stack, branches, jumps, interrupts, NOP)
 * Entries marked NOP with 'imp'/'special' are undefined/JAM opcodes handled as
 * 1-byte 2-cycle NOPs.
 */
const TABLE_ROWS = [
  // 0x00-0x0F
  [
    ['BRK', 'imp', 7, 'special'],
    ['ORA', 'indx', 6, 'read'],
    ['NOP', 'imp', 2, 'special'], // $02 undefined
    ['SLO', 'indx', 8, 'rmw'],
    ['NOP', 'zp', 3, 'read'],
    ['ORA', 'zp', 3, 'read'],
    ['ASL', 'zp', 5, 'rmw'],
    ['SLO', 'zp', 5, 'rmw'],
    ['PHP', 'imp', 3, 'special'],
    ['ORA', 'imm', 2, 'read'],
    ['ASL', 'acc', 2, 'acc'],
    ['ANC', 'imm', 2, 'read'],
    ['NOP', 'abs', 4, 'read'],
    ['ORA', 'abs', 4, 'read'],
    ['ASL', 'abs', 6, 'rmw'],
    ['SLO', 'abs', 6, 'rmw'],
  ],
  // 0x10-0x1F
  [
    ['BPL', 'rel', 2, 'special'],
    ['ORA', 'indy', 5, 'read'],
    ['NOP', 'imp', 2, 'special'], // $12 undefined
    ['SLO', 'indy', 8, 'rmw'],
    ['NOP', 'zpx', 4, 'read'],
    ['ORA', 'zpx', 4, 'read'],
    ['ASL', 'zpx', 6, 'rmw'],
    ['SLO', 'zpx', 6, 'rmw'],
    ['CLC', 'imp', 2, 'special'],
    ['ORA', 'absy', 4, 'read'],
    ['NOP', 'imp', 2, 'special'],
    ['SLO', 'absy', 7, 'rmw'],
    ['NOP', 'absx', 4, 'read'],
    ['ORA', 'absx', 4, 'read'],
    ['ASL', 'absx', 7, 'rmw'],
    ['SLO', 'absx', 7, 'rmw'],
  ],
  // 0x20-0x2F
  [
    ['JSR', 'abs', 6, 'special'],
    ['AND', 'indx', 6, 'read'],
    ['NOP', 'imp', 2, 'special'], // $22 undefined
    ['RLA', 'indx', 8, 'rmw'],
    ['BIT', 'zp', 3, 'read'],
    ['AND', 'zp', 3, 'read'],
    ['ROL', 'zp', 5, 'rmw'],
    ['RLA', 'zp', 5, 'rmw'],
    ['PLP', 'imp', 4, 'special'],
    ['AND', 'imm', 2, 'read'],
    ['ROL', 'acc', 2, 'acc'],
    ['ANC', 'imm', 2, 'read'],
    ['BIT', 'abs', 4, 'read'],
    ['AND', 'abs', 4, 'read'],
    ['ROL', 'abs', 6, 'rmw'],
    ['RLA', 'abs', 6, 'rmw'],
  ],
  // 0x30-0x3F
  [
    ['BMI', 'rel', 2, 'special'],
    ['AND', 'indy', 5, 'read'],
    ['NOP', 'imp', 2, 'special'], // $32 undefined
    ['RLA', 'indy', 8, 'rmw'],
    ['NOP', 'zpx', 4, 'read'],
    ['AND', 'zpx', 4, 'read'],
    ['ROL', 'zpx', 6, 'rmw'],
    ['RLA', 'zpx', 6, 'rmw'],
    ['SEC', 'imp', 2, 'special'],
    ['AND', 'absy', 4, 'read'],
    ['NOP', 'imp', 2, 'special'],
    ['RLA', 'absy', 7, 'rmw'],
    ['NOP', 'absx', 4, 'read'],
    ['AND', 'absx', 4, 'read'],
    ['ROL', 'absx', 7, 'rmw'],
    ['RLA', 'absx', 7, 'rmw'],
  ],
  // 0x40-0x4F
  [
    ['RTI', 'imp', 6, 'special'],
    ['EOR', 'indx', 6, 'read'],
    ['NOP', 'imp', 2, 'special'], // $42 undefined
    ['SRE', 'indx', 8, 'rmw'],
    ['NOP', 'zp', 3, 'read'],
    ['EOR', 'zp', 3, 'read'],
    ['LSR', 'zp', 5, 'rmw'],
    ['SRE', 'zp', 5, 'rmw'],
    ['PHA', 'imp', 3, 'special'],
    ['EOR', 'imm', 2, 'read'],
    ['LSR', 'acc', 2, 'acc'],
    ['ALR', 'imm', 2, 'read'],
    ['JMP', 'abs', 3, 'special'],
    ['EOR', 'abs', 4, 'read'],
    ['LSR', 'abs', 6, 'rmw'],
    ['SRE', 'abs', 6, 'rmw'],
  ],
  // 0x50-0x5F
  [
    ['BVC', 'rel', 2, 'special'],
    ['EOR', 'indy', 5, 'read'],
    ['NOP', 'imp', 2, 'special'], // $52 undefined
    ['SRE', 'indy', 8, 'rmw'],
    ['NOP', 'zpx', 4, 'read'],
    ['EOR', 'zpx', 4, 'read'],
    ['LSR', 'zpx', 6, 'rmw'],
    ['SRE', 'zpx', 6, 'rmw'],
    ['CLI', 'imp', 2, 'special'],
    ['EOR', 'absy', 4, 'read'],
    ['NOP', 'imp', 2, 'special'],
    ['SRE', 'absy', 7, 'rmw'],
    ['NOP', 'absx', 4, 'read'],
    ['EOR', 'absx', 4, 'read'],
    ['LSR', 'absx', 7, 'rmw'],
    ['SRE', 'absx', 7, 'rmw'],
  ],
  // 0x60-0x6F
  [
    ['RTS', 'imp', 6, 'special'],
    ['ADC', 'indx', 6, 'read'],
    ['NOP', 'imp', 2, 'special'], // $62 undefined
    ['RRA', 'indx', 8, 'rmw'],
    ['NOP', 'zp', 3, 'read'],
    ['ADC', 'zp', 3, 'read'],
    ['ROR', 'zp', 5, 'rmw'],
    ['RRA', 'zp', 5, 'rmw'],
    ['PLA', 'imp', 4, 'special'],
    ['ADC', 'imm', 2, 'read'],
    ['ROR', 'acc', 2, 'acc'],
    ['ARR', 'imm', 2, 'read'],
    ['JMP', 'ind', 5, 'special'],
    ['ADC', 'abs', 4, 'read'],
    ['ROR', 'abs', 6, 'rmw'],
    ['RRA', 'abs', 6, 'rmw'],
  ],
  // 0x70-0x7F
  [
    ['BVS', 'rel', 2, 'special'],
    ['ADC', 'indy', 5, 'read'],
    ['NOP', 'imp', 2, 'special'], // $72 undefined
    ['RRA', 'indy', 8, 'rmw'],
    ['NOP', 'zpx', 4, 'read'],
    ['ADC', 'zpx', 4, 'read'],
    ['ROR', 'zpx', 6, 'rmw'],
    ['RRA', 'zpx', 6, 'rmw'],
    ['SEI', 'imp', 2, 'special'],
    ['ADC', 'absy', 4, 'read'],
    ['NOP', 'imp', 2, 'special'],
    ['RRA', 'absy', 7, 'rmw'],
    ['NOP', 'absx', 4, 'read'],
    ['ADC', 'absx', 4, 'read'],
    ['ROR', 'absx', 7, 'rmw'],
    ['RRA', 'absx', 7, 'rmw'],
  ],
  // 0x80-0x8F
  [
    ['NOP', 'imm', 2, 'read'],
    ['STA', 'indx', 6, 'write'],
    ['NOP', 'imm', 2, 'read'],
    ['SAX', 'indx', 6, 'write'],
    ['STY', 'zp', 3, 'write'],
    ['STA', 'zp', 3, 'write'],
    ['STX', 'zp', 3, 'write'],
    ['SAX', 'zp', 3, 'write'],
    ['DEY', 'imp', 2, 'special'],
    ['NOP', 'imm', 2, 'read'],
    ['TXA', 'imp', 2, 'special'],
    ['XAA', 'imm', 2, 'read'],
    ['STY', 'abs', 4, 'write'],
    ['STA', 'abs', 4, 'write'],
    ['STX', 'abs', 4, 'write'],
    ['SAX', 'abs', 4, 'write'],
  ],
  // 0x90-0x9F
  [
    ['BCC', 'rel', 2, 'special'],
    ['STA', 'indy', 6, 'write'],
    ['NOP', 'imp', 2, 'special'], // $92 undefined
    ['AHX', 'indy', 6, 'write'],
    ['STY', 'zpx', 4, 'write'],
    ['STA', 'zpx', 4, 'write'],
    ['STX', 'zpy', 4, 'write'],
    ['SAX', 'zpy', 4, 'write'],
    ['TYA', 'imp', 2, 'special'],
    ['STA', 'absy', 5, 'write'],
    ['TXS', 'imp', 2, 'special'],
    ['TAS', 'absy', 5, 'write'],
    ['SHY', 'absx', 5, 'write'],
    ['STA', 'absx', 5, 'write'],
    ['SHX', 'absy', 5, 'write'],
    ['AHX', 'absy', 5, 'write'],
  ],
  // 0xA0-0xAF
  [
    ['LDY', 'imm', 2, 'read'],
    ['LDA', 'indx', 6, 'read'],
    ['LDX', 'imm', 2, 'read'],
    ['LAX', 'indx', 6, 'read'],
    ['LDY', 'zp', 3, 'read'],
    ['LDA', 'zp', 3, 'read'],
    ['LDX', 'zp', 3, 'read'],
    ['LAX', 'zp', 3, 'read'],
    ['TAY', 'imp', 2, 'special'],
    ['LDA', 'imm', 2, 'read'],
    ['TAX', 'imp', 2, 'special'],
    ['LAX', 'imm', 2, 'read'],
    ['LDY', 'abs', 4, 'read'],
    ['LDA', 'abs', 4, 'read'],
    ['LDX', 'abs', 4, 'read'],
    ['LAX', 'abs', 4, 'read'],
  ],
  // 0xB0-0xBF
  [
    ['BCS', 'rel', 2, 'special'],
    ['LDA', 'indy', 5, 'read'],
    ['NOP', 'imp', 2, 'special'], // $B2 undefined
    ['LAX', 'indy', 5, 'read'],
    ['LDY', 'zpx', 4, 'read'],
    ['LDA', 'zpx', 4, 'read'],
    ['LDX', 'zpy', 4, 'read'],
    ['LAX', 'zpy', 4, 'read'],
    ['CLV', 'imp', 2, 'special'],
    ['LDA', 'absy', 4, 'read'],
    ['TSX', 'imp', 2, 'special'],
    ['LAS', 'absy', 4, 'read'],
    ['LDY', 'absx', 4, 'read'],
    ['LDA', 'absx', 4, 'read'],
    ['LDX', 'absy', 4, 'read'],
    ['LAX', 'absy', 4, 'read'],
  ],
  // 0xC0-0xCF
  [
    ['CPY', 'imm', 2, 'read'],
    ['CMP', 'indx', 6, 'read'],
    ['NOP', 'imm', 2, 'read'],
    ['DCP', 'indx', 8, 'rmw'],
    ['CPY', 'zp', 3, 'read'],
    ['CMP', 'zp', 3, 'read'],
    ['DEC', 'zp', 5, 'rmw'],
    ['DCP', 'zp', 5, 'rmw'],
    ['INY', 'imp', 2, 'special'],
    ['CMP', 'imm', 2, 'read'],
    ['DEX', 'imp', 2, 'special'],
    ['AXS', 'imm', 2, 'read'],
    ['CPY', 'abs', 4, 'read'],
    ['CMP', 'abs', 4, 'read'],
    ['DEC', 'abs', 6, 'rmw'],
    ['DCP', 'abs', 6, 'rmw'],
  ],
  // 0xD0-0xDF
  [
    ['BNE', 'rel', 2, 'special'],
    ['CMP', 'indy', 5, 'read'],
    ['NOP', 'imp', 2, 'special'], // $D2 undefined
    ['DCP', 'indy', 8, 'rmw'],
    ['NOP', 'zpx', 4, 'read'],
    ['CMP', 'zpx', 4, 'read'],
    ['DEC', 'zpx', 6, 'rmw'],
    ['DCP', 'zpx', 6, 'rmw'],
    ['CLD', 'imp', 2, 'special'],
    ['CMP', 'absy', 4, 'read'],
    ['NOP', 'imp', 2, 'special'],
    ['DCP', 'absy', 7, 'rmw'],
    ['NOP', 'absx', 4, 'read'],
    ['CMP', 'absx', 4, 'read'],
    ['DEC', 'absx', 7, 'rmw'],
    ['DCP', 'absx', 7, 'rmw'],
  ],
  // 0xE0-0xEF
  [
    ['CPX', 'imm', 2, 'read'],
    ['SBC', 'indx', 6, 'read'],
    ['NOP', 'imm', 2, 'read'],
    ['ISC', 'indx', 8, 'rmw'],
    ['CPX', 'zp', 3, 'read'],
    ['SBC', 'zp', 3, 'read'],
    ['INC', 'zp', 5, 'rmw'],
    ['ISC', 'zp', 5, 'rmw'],
    ['INX', 'imp', 2, 'special'],
    ['SBC', 'imm', 2, 'read'],
    ['NOP', 'imp', 2, 'special'],
    ['SBC', 'imm', 2, 'read'], // $EB unofficial USBC
    ['CPX', 'abs', 4, 'read'],
    ['SBC', 'abs', 4, 'read'],
    ['INC', 'abs', 6, 'rmw'],
    ['ISC', 'abs', 6, 'rmw'],
  ],
  // 0xF0-0xFF
  [
    ['BEQ', 'rel', 2, 'special'],
    ['SBC', 'indy', 5, 'read'],
    ['NOP', 'imp', 2, 'special'], // $F2 undefined
    ['ISC', 'indy', 8, 'rmw'],
    ['NOP', 'zpx', 4, 'read'],
    ['SBC', 'zpx', 4, 'read'],
    ['INC', 'zpx', 6, 'rmw'],
    ['ISC', 'zpx', 6, 'rmw'],
    ['SED', 'imp', 2, 'special'],
    ['SBC', 'absy', 4, 'read'],
    ['NOP', 'imp', 2, 'special'],
    ['ISC', 'absy', 7, 'rmw'],
    ['NOP', 'absx', 4, 'read'],
    ['SBC', 'absx', 4, 'read'],
    ['INC', 'absx', 7, 'rmw'],
    ['ISC', 'absx', 7, 'rmw'],
  ],
];

export const OPCODES = new Array(256);

for (let row = 0; row < 16; row++) {
  const entries = TABLE_ROWS[row];
  if (!entries || entries.length !== 16) {
    throw new Error(`cpu6502: bad opcode table row ${row}`);
  }
  for (let col = 0; col < 16; col++) {
    const [name, mode, cycles, kind] = entries[col];
    const code = (row << 4) | col;
    const pageCross = kind === 'read' && (mode === 'absx' || mode === 'absy' || mode === 'indy');
    OPCODES[code] = Object.freeze({ code, name, mode, cycles, kind, pageCross });
  }
}

export class CPU6502 {
  constructor(bus) {
    if (!bus || typeof bus.read !== 'function' || typeof bus.write !== 'function') {
      throw new TypeError('CPU6502 requires a bus with read(addr) and write(addr, value)');
    }
    this.bus = bus;
    this.pc = 0;
    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 0xFD;
    this.p = FLAG_U | FLAG_I; // 0x24
    this.cycles = 0;
    // Transient effective-address scratch; only meaningful inside step().
    this._ea = 0;
    this._base = 0;
    this._cross = false;
  }

  /* NES reset sequence: SP=0xFD, P=0x24, A=X=Y=0, PC=[$FFFC/$FFFD],
   * cycles reset to 7. Returns 7. */
  reset() {
    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 0xFD;
    this.p = FLAG_U | FLAG_I;
    this.pc = this.bus.read(VECTOR_RESET) | (this.bus.read(VECTOR_RESET + 1) << 8);
    this.cycles = 7;
    return 7;
  }

  /* Execute exactly one instruction at PC. Returns cycles consumed (>= 2). */
  step() {
    const bus = this.bus;
    const opcode = bus.read(this.pc) & 0xFF;
    this.pc = (this.pc + 1) & 0xFFFF;
    const op = OPCODES[opcode];
    const name = op.name;
    const mode = op.mode;
    let cycles;

    switch (op.kind) {
      case 'read': {
        let val;
        let cross = false;
        if (mode === 'imm') {
          val = this.fetch8();
        } else {
          const addr = this.resolveAddr(mode);
          cross = this._cross;
          val = bus.read(addr) & 0xFF;
        }
        cycles = op.cycles + (op.pageCross && cross ? 1 : 0);
        this.executeRead(name, val);
        break;
      }
      case 'write': {
        const addr = this.resolveAddr(mode);
        cycles = op.cycles;
        this.executeWrite(name, addr);
        break;
      }
      case 'rmw': {
        const addr = this.resolveAddr(mode);
        cycles = op.cycles;
        this.executeRmwMemory(name, addr);
        break;
      }
      case 'acc': {
        cycles = op.cycles;
        this.executeAcc(name);
        break;
      }
      default: {
        cycles = this.executeSpecial(name, mode);
        break;
      }
    }

    this.cycles += cycles;
    return cycles;
  }

  /* Non-maskable interrupt entry (edges are the caller's responsibility). */
  nmi() {
    this.interrupt(VECTOR_NMI);
    this.cycles += 7;
    return 7;
  }

  /* Maskable IRQ entry; ignored while I is set. */
  irq() {
    if (this.p & FLAG_I) return 0;
    this.interrupt(VECTOR_IRQ);
    this.cycles += 7;
    return 7;
  }

  getState() {
    return {
      pc: this.pc,
      a: this.a,
      x: this.x,
      y: this.y,
      sp: this.sp,
      p: this.p,
      cycles: this.cycles,
    };
  }

  setState(state) {
    if (!state || typeof state !== 'object') {
      throw new TypeError('CPU6502.setState requires a state object');
    }
    this.pc = (state.pc ?? this.pc) & 0xFFFF;
    this.a = (state.a ?? this.a) & 0xFF;
    this.x = (state.x ?? this.x) & 0xFF;
    this.y = (state.y ?? this.y) & 0xFF;
    this.sp = (state.sp ?? this.sp) & 0xFF;
    this.p = ((state.p ?? this.p) & 0xCF) | FLAG_U;
    if (typeof state.cycles === 'number') this.cycles = state.cycles;
    return this;
  }

  // ---- bus / stack helpers ----

  fetch8() {
    const v = this.bus.read(this.pc) & 0xFF;
    this.pc = (this.pc + 1) & 0xFFFF;
    return v;
  }

  fetch16() {
    const lo = this.fetch8();
    const hi = this.fetch8();
    return lo | (hi << 8);
  }

  push(value) {
    this.bus.write(0x0100 | this.sp, value & 0xFF);
    this.sp = (this.sp - 1) & 0xFF;
  }

  pop() {
    this.sp = (this.sp + 1) & 0xFF;
    return this.bus.read(0x0100 | this.sp) & 0xFF;
  }

  interrupt(vector) {
    this.push((this.pc >> 8) & 0xFF);
    this.push(this.pc & 0xFF);
    this.push(((this.p & ~FLAG_B) | FLAG_U) & 0xFF);
    this.setFlag(FLAG_I, true);
    this.pc = this.bus.read(vector) | (this.bus.read((vector + 1) & 0xFFFF) << 8);
  }

  // ---- flags ----

  setFlag(mask, on) {
    if (on) this.p = (this.p | mask) & 0xFF;
    else this.p = this.p & (~mask & 0xFF);
  }

  setNZ(value) {
    const v = value & 0xFF;
    this.p = ((this.p & ~(FLAG_N | FLAG_Z)) & 0xFF) | FLAG_U |
      (v === 0 ? FLAG_Z : 0) | ((v & 0x80) !== 0 ? FLAG_N : 0);
  }

  // ---- addressing ----

  resolveAddr(mode) {
    const bus = this.bus;
    let addr = 0;
    let base = 0;
    let cross = false;

    switch (mode) {
      case 'zp':
        addr = this.fetch8();
        break;
      case 'zpx':
        addr = (this.fetch8() + this.x) & 0xFF;
        break;
      case 'zpy':
        addr = (this.fetch8() + this.y) & 0xFF;
        break;
      case 'abs': {
        const lo = this.fetch8();
        const hi = this.fetch8();
        addr = lo | (hi << 8);
        break;
      }
      case 'absx': {
        const lo = this.fetch8();
        const hi = this.fetch8();
        base = lo | (hi << 8);
        addr = (base + this.x) & 0xFFFF;
        cross = ((base ^ addr) & 0xFF00) !== 0;
        break;
      }
      case 'absy': {
        const lo = this.fetch8();
        const hi = this.fetch8();
        base = lo | (hi << 8);
        addr = (base + this.y) & 0xFFFF;
        cross = ((base ^ addr) & 0xFF00) !== 0;
        break;
      }
      case 'indx': {
        const zp = (this.fetch8() + this.x) & 0xFF;
        addr = (bus.read(zp) & 0xFF) | ((bus.read((zp + 1) & 0xFF) & 0xFF) << 8);
        break;
      }
      case 'indy': {
        const zp = this.fetch8();
        base = (bus.read(zp) & 0xFF) | ((bus.read((zp + 1) & 0xFF) & 0xFF) << 8);
        addr = (base + this.y) & 0xFFFF;
        cross = ((base ^ addr) & 0xFF00) !== 0;
        break;
      }
      default:
        throw new Error(`cpu6502: internal error: bad addressing mode "${mode}"`);
    }

    this._ea = addr;
    this._base = base;
    this._cross = cross;
    return addr;
  }

  // ---- ALU primitives ----

  adc(val) {
    const a = this.a;
    const sum = a + (val & 0xFF) + (this.p & FLAG_C);
    const res = sum & 0xFF;
    this.setFlag(FLAG_C, sum > 0xFF);
    this.setFlag(FLAG_V, ((~(a ^ val) & (a ^ res)) & 0x80) !== 0);
    this.a = res;
    this.setNZ(res);
  }

  sbc(val) {
    // Binary subtract: A - val - (1 - C) == A + ~val + C. Decimal is ignored.
    this.adc(val ^ 0xFF);
  }

  cmp(reg, val) {
    const r = reg & 0xFF;
    const v = val & 0xFF;
    this.setFlag(FLAG_C, r >= v);
    this.setNZ((r - v) & 0xFF);
  }

  asl(v) {
    this.setFlag(FLAG_C, (v & 0x80) !== 0);
    const r = (v << 1) & 0xFF;
    this.setNZ(r);
    return r;
  }

  lsr(v) {
    this.setFlag(FLAG_C, (v & 0x01) !== 0);
    const r = (v & 0xFF) >>> 1;
    this.setNZ(r);
    return r;
  }

  rol(v) {
    const carryIn = this.p & FLAG_C;
    this.setFlag(FLAG_C, (v & 0x80) !== 0);
    const r = ((v << 1) | (carryIn ? 1 : 0)) & 0xFF;
    this.setNZ(r);
    return r;
  }

  ror(v) {
    const carryIn = this.p & FLAG_C;
    this.setFlag(FLAG_C, (v & 0x01) !== 0);
    const r = ((v & 0xFF) >>> 1) | (carryIn ? 0x80 : 0);
    this.setNZ(r);
    return r;
  }

  incVal(v) {
    const r = (v + 1) & 0xFF;
    this.setNZ(r);
    return r;
  }

  decVal(v) {
    const r = (v - 1) & 0xFF;
    this.setNZ(r);
    return r;
  }

  // ---- operation groups ----

  executeRead(name, val) {
    switch (name) {
      case 'LDA':
        this.a = val;
        this.setNZ(this.a);
        break;
      case 'LDX':
        this.x = val;
        this.setNZ(this.x);
        break;
      case 'LDY':
        this.y = val;
        this.setNZ(this.y);
        break;
      case 'LAX':
        this.a = val;
        this.x = val;
        this.setNZ(val);
        break;
      case 'LAS': {
        const r = val & this.sp;
        this.a = r;
        this.x = r;
        this.sp = r;
        this.setNZ(r);
        break;
      }
      case 'ORA':
        this.a = (this.a | val) & 0xFF;
        this.setNZ(this.a);
        break;
      case 'AND':
        this.a &= val;
        this.setNZ(this.a);
        break;
      case 'EOR':
        this.a = (this.a ^ val) & 0xFF;
        this.setNZ(this.a);
        break;
      case 'ADC':
        this.adc(val);
        break;
      case 'SBC':
        this.sbc(val);
        break;
      case 'CMP':
        this.cmp(this.a, val);
        break;
      case 'CPX':
        this.cmp(this.x, val);
        break;
      case 'CPY':
        this.cmp(this.y, val);
        break;
      case 'BIT':
        this.setFlag(FLAG_Z, (this.a & val) === 0);
        this.setFlag(FLAG_N, (val & 0x80) !== 0);
        this.setFlag(FLAG_V, (val & 0x40) !== 0);
        break;
      case 'ANC':
        this.a &= val;
        this.setNZ(this.a);
        this.setFlag(FLAG_C, (this.a & 0x80) !== 0);
        break;
      case 'ALR':
        this.a &= val;
        this.setFlag(FLAG_C, (this.a & 0x01) !== 0);
        this.a >>>= 1;
        this.setNZ(this.a);
        break;
      case 'ARR': {
        this.a &= val;
        const carryIn = this.p & FLAG_C;
        this.a = (this.a >>> 1) | (carryIn ? 0x80 : 0);
        this.setNZ(this.a);
        this.setFlag(FLAG_C, (this.a & 0x40) !== 0);
        this.setFlag(FLAG_V, (((this.a & 0x40) !== 0) !== ((this.a & 0x20) !== 0)));
        break;
      }
      case 'XAA':
        // ANE magic constant: 0xEE on most NES 2A03s; unstable on real chips.
        this.a = ((this.a | 0xEE) & this.x & val) & 0xFF;
        this.setNZ(this.a);
        break;
      case 'AXS': {
        const tmp = this.a & this.x;
        const r = (tmp - val) & 0xFF;
        this.setFlag(FLAG_C, tmp >= val);
        this.x = r;
        this.setNZ(r);
        break;
      }
      case 'NOP':
      default:
        break;
    }
  }

  executeWrite(name, addr) {
    const bus = this.bus;
    switch (name) {
      case 'STA':
        bus.write(addr, this.a);
        break;
      case 'STX':
        bus.write(addr, this.x);
        break;
      case 'STY':
        bus.write(addr, this.y);
        break;
      case 'SAX':
        bus.write(addr, this.a & this.x);
        break;
      case 'SHY':
        this.unstableStore(this.y, addr);
        break;
      case 'SHX':
        this.unstableStore(this.x, addr);
        break;
      case 'AHX':
        this.unstableStore(this.a & this.x, addr);
        break;
      case 'TAS':
        this.sp = this.a & this.x;
        this.unstableStore(this.sp, addr);
        break;
      default:
        break;
    }
  }

  /* Approximation of unstable SHY/SHX/AHX/TAS stores. */
  unstableStore(regValue, addr) {
    const magic = ((this._base >>> 8) + 1) & 0xFF;
    const val = (regValue & magic) & 0xFF;
    const target = this._cross ? ((val << 8) | (addr & 0xFF)) : addr;
    this.bus.write(target, val);
  }

  executeRmwMemory(name, addr) {
    const bus = this.bus;
    let val = bus.read(addr) & 0xFF;
    bus.write(addr, val); // 6502 RMW dummy write of the old value
    switch (name) {
      case 'ASL':
        val = this.asl(val);
        break;
      case 'LSR':
        val = this.lsr(val);
        break;
      case 'ROL':
        val = this.rol(val);
        break;
      case 'ROR':
        val = this.ror(val);
        break;
      case 'INC':
        val = this.incVal(val);
        break;
      case 'DEC':
        val = this.decVal(val);
        break;
      case 'SLO':
        val = this.asl(val);
        this.a = (this.a | val) & 0xFF;
        this.setNZ(this.a);
        break;
      case 'RLA':
        val = this.rol(val);
        this.a &= val;
        this.setNZ(this.a);
        break;
      case 'SRE':
        val = this.lsr(val);
        this.a = (this.a ^ val) & 0xFF;
        this.setNZ(this.a);
        break;
      case 'RRA':
        val = this.ror(val);
        this.adc(val);
        break;
      case 'DCP':
        val = this.decVal(val);
        this.cmp(this.a, val);
        break;
      case 'ISC':
        val = this.incVal(val);
        this.sbc(val);
        break;
      default:
        break;
    }
    bus.write(addr, val);
  }

  executeAcc(name) {
    switch (name) {
      case 'ASL':
        this.a = this.asl(this.a);
        break;
      case 'LSR':
        this.a = this.lsr(this.a);
        break;
      case 'ROL':
        this.a = this.rol(this.a);
        break;
      case 'ROR':
        this.a = this.ror(this.a);
        break;
      default:
        break;
    }
  }

  branch(condition) {
    const off = this.fetch8();
    if (!condition) return 2;
    const target = (this.pc + (off < 0x80 ? off : off - 0x100)) & 0xFFFF;
    const cycles = 3 + (((this.pc ^ target) & 0xFF00) !== 0 ? 1 : 0);
    this.pc = target;
    return cycles;
  }

  executeSpecial(name, mode) {
    const bus = this.bus;
    switch (name) {
      case 'BRK': {
        bus.read(this.pc); // padding byte (skipped)
        this.pc = (this.pc + 1) & 0xFFFF;
        this.push((this.pc >> 8) & 0xFF);
        this.push(this.pc & 0xFF);
        this.push((this.p | FLAG_B | FLAG_U) & 0xFF);
        this.setFlag(FLAG_I, true);
        this.pc = bus.read(VECTOR_IRQ) | (bus.read(VECTOR_IRQ + 1) << 8);
        return 7;
      }
      case 'JSR': {
        const lo = this.fetch8();
        this.push((this.pc >> 8) & 0xFF);
        this.push(this.pc & 0xFF);
        const hi = this.fetch8();
        this.pc = lo | (hi << 8);
        return 6;
      }
      case 'RTI': {
        this.p = (this.pop() & 0xCF) | FLAG_U;
        const lo = this.pop();
        const hi = this.pop();
        this.pc = lo | (hi << 8);
        return 6;
      }
      case 'RTS': {
        const lo = this.pop();
        const hi = this.pop();
        this.pc = ((lo | (hi << 8)) + 1) & 0xFFFF;
        return 6;
      }
      case 'JMP': {
        if (mode === 'ind') {
          const ptr = this.fetch16();
          const lo = bus.read(ptr);
          // 6502 page-wrap bug: high byte fetched from same page.
          const hi = bus.read((ptr & 0xFF00) | ((ptr + 1) & 0x00FF));
          this.pc = (lo | (hi << 8)) & 0xFFFF;
          return 5;
        }
        this.pc = this.fetch16();
        return 3;
      }
      case 'BPL':
        return this.branch((this.p & FLAG_N) === 0);
      case 'BMI':
        return this.branch((this.p & FLAG_N) !== 0);
      case 'BVC':
        return this.branch((this.p & FLAG_V) === 0);
      case 'BVS':
        return this.branch((this.p & FLAG_V) !== 0);
      case 'BCC':
        return this.branch((this.p & FLAG_C) === 0);
      case 'BCS':
        return this.branch((this.p & FLAG_C) !== 0);
      case 'BNE':
        return this.branch((this.p & FLAG_Z) === 0);
      case 'BEQ':
        return this.branch((this.p & FLAG_Z) !== 0);
      case 'CLC':
        this.setFlag(FLAG_C, false);
        return 2;
      case 'SEC':
        this.setFlag(FLAG_C, true);
        return 2;
      case 'CLI':
        this.setFlag(FLAG_I, false);
        return 2;
      case 'SEI':
        this.setFlag(FLAG_I, true);
        return 2;
      case 'CLV':
        this.setFlag(FLAG_V, false);
        return 2;
      case 'CLD':
        this.setFlag(FLAG_D, false);
        return 2;
      case 'SED':
        this.setFlag(FLAG_D, true);
        return 2;
      case 'TAX':
        this.x = this.a;
        this.setNZ(this.x);
        return 2;
      case 'TXA':
        this.a = this.x;
        this.setNZ(this.a);
        return 2;
      case 'TAY':
        this.y = this.a;
        this.setNZ(this.y);
        return 2;
      case 'TYA':
        this.a = this.y;
        this.setNZ(this.a);
        return 2;
      case 'TSX':
        this.x = this.sp;
        this.setNZ(this.x);
        return 2;
      case 'TXS':
        this.sp = this.x;
        return 2;
      case 'INX':
        this.x = (this.x + 1) & 0xFF;
        this.setNZ(this.x);
        return 2;
      case 'INY':
        this.y = (this.y + 1) & 0xFF;
        this.setNZ(this.y);
        return 2;
      case 'DEX':
        this.x = (this.x - 1) & 0xFF;
        this.setNZ(this.x);
        return 2;
      case 'DEY':
        this.y = (this.y - 1) & 0xFF;
        this.setNZ(this.y);
        return 2;
      case 'PHA':
        this.push(this.a);
        return 3;
      case 'PHP':
        this.push((this.p | FLAG_B | FLAG_U) & 0xFF);
        return 3;
      case 'PLA':
        this.a = this.pop();
        this.setNZ(this.a);
        return 4;
      case 'PLP':
        this.p = (this.pop() & 0xCF) | FLAG_U;
        return 4;
      case 'NOP':
        return 2;
      default:
        // Should be unreachable with the frozen opcode table.
        return 2;
    }
  }
}
