/* Bssembler editor intelligence core.
 * Pure logic shared by the browser UI (editor-intelligence.js) and the
 * headless test-suite (editor-intelligence-test.js). No external dependencies.
 */
import { Parser } from "../compiler/parser.js";
import { Bssemblygen } from "../compiler/codegen.js";

/* Kept in the same order as sketch.js: the index is the opcode number and
 * the values are the compiler's argument-count checks (0 / negative = unchecked). */
export const COMPILER_ARGS = {
  EXT: 0, SET: 2, CLR: 0, CPY: 2, ADD: 3, MLT: 3, INC: 1, JMP: 1, BMP: -3,
  CLB: 0, OUT: 1, INP: 1, DLY: 1, IPT: 6, STR: 0, GET: 0, SUB: 3, PUT: 3,
  RET: 3, EQL: 3, LFT: 4, LTH: 3, GTH: 3, DEC: 1, BTN: 2, RND: 3, BSL: 2,
  BSR: 2, EXE: 0, PNT: 2, TEX: 6, TXT: 3, DLT: 1, SYN: 0, COL: 1, RGB: 3,
  PSH: 1, POP: 0, NEQ: 3, SIN: 2, COS: 2, MPOS: 2, MBTN: 2, SND: 4, SET16: 3,
  CLR16: 1, CPY16: 2, INC16: 1, DEC16: 1, ADD16: 3, SUB16: 3, MLT16: 3, BSL16: 2,
  BSR16: 2, EQL16: 3, NEQ16: 3, LTH16: 3, GTH16: 3, INP16: 1, OUT16: 1, IPT16: 3,
  PUT16: 2, RET16: 2, TEX16: 5, TXT16: 4, PXL: 5, XPT16: 3, GPBTN: 3, GPJOY: 3,
  POLY: 3, POLYAT: 5, SNDC: 4, WAVE: 2, AND: 3, OR: 3, XOR: 3, NOT: 2, DIV: 3,
  MOD: 3, AND16: 3, OR16: 3, XOR16: 3, NOT16: 2, DIV16: 3, MOD16: 3, RND16: 3,
  SIN16: 2, COS16: 2, TIME16: 1, FRAME16: 1, OCLK: 1, FPS16: 1, RAMH16: 1,
  FONT: 1, ROMB: 1, MESHDEF: 5, SCENE: 6, MESH: 8, MSHOW: 0, RECT: 4, TXCOL: 7,
  HALT: 0, TEXPOLY: 4, TEXMESHDEF: 8, BILLB: 5, FOG: 5,
  PATCH: 2, PTAB: 1,
  COLDEF: 5, COLFLOOR: 9, COLCEIL: 9, COLWALL: 10,
  SMPTAB: 2, SMP: 3, SMPSTOP: 1,
};

function ensureParserArgs() {
  if (typeof globalThis !== "undefined" && !("ARGs" in globalThis)) {
    globalThis.ARGs = COMPILER_ARGS;
  }
}

/* Positions that Bssemblygen.FunctionCall explicitly converts to u16 (and
 * validates as u16 variables). Plain literals in these slots are allowed. */
const COMPILER_FORCED_U16 = {
  FPS16: [0],
  RAMH16: [0],
  MESHDEF: [1, 2, 3, 4],
  SCENE: [0, 1, 2],
  MESH: [1, 2, 3, 7],
  TEXPOLY: [1, 2],
  TEXMESHDEF: [1, 2, 3, 4, 5, 7],
  BILLB: [1, 2, 3, 4],
  FOG: [3, 4],
  PTAB: [0],
  COLDEF: [1, 2, 3, 4],
  COLFLOOR: [1, 2, 3],
  COLCEIL: [1, 2, 3],
  COLWALL: [1, 2, 3, 4, 5],
  SMPTAB: [1],
};

const INSTRUCTION_DATA = [
  {
    "name": "SET",
    "id": "set",
    "category": "Data movement and stack",
    "opcode": 1,
    "operands": "Opcode 1 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u8"
      },
      {
        "name": "value",
        "type": "u8"
      }
    ],
    "signature": "set(target, value)",
    "bscriptForms": [
      "x = value"
    ],
    "bssembly": "SET target value",
    "description": "Stores an immediate 8-bit value in a register. In Bscript, assigning a numeric literal to a byte variable compiles to SET; at startup, zero initializers may be omitted because registers begin at zero.",
    "note": "In Bssembly, target is a register number and value is a literal byte stored directly in the instruction stream, not a register containing the value. Use assignment syntax from Bscript; do not call set(...) as a function—its numeric argument is compiled as a register operand, so set(x, 42) does not store 42."
  },
  {
    "name": "SET16",
    "id": "set16",
    "category": "Data movement and stack",
    "opcode": 44,
    "operands": "Opcode 44 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u16"
      },
      {
        "name": "valueu16",
        "type": "u8"
      },
      {
        "name": "arg3",
        "type": "u8"
      }
    ],
    "signature": "set16(target, valueu16, arg3)",
    "bscriptForms": [
      "var x:u16 = valueu16",
      "x = valueu16"
    ],
    "bssembly": "SET16 target valueu16",
    "description": "Stores a 16-bit immediate value in a register pair. The Bssembly assembler expands valueu16 into high and low immediate bytes; equivalently write SET16 target high low. In the pair, target is the low-byte register and target-1 is the high-byte register.",
    "note": "Use assignment syntax from Bscript; do not call set16(...) as a function (the parser expects three arguments for this mnemonic and does not perform the valueu16 split). Values are unsigned 16-bit (0-65535): keep literals in range, because the current Bscript compiler does not reliably reject out-of-range literals, and an oversized literal expands into extra bytes that corrupt the following instructions."
  },
  {
    "name": "CLR",
    "id": "clr",
    "category": "Data movement and stack",
    "opcode": 2,
    "operands": "Opcode 2 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "clr(target)",
    "bscriptForms": [
      "x = 0",
      "clr(target)"
    ],
    "bssembly": "CLR target",
    "description": "Clears a byte register to zero. Assigning 0 to a variable compiles to SET target 0; clr(target) emits CLR target directly. The parser does not validate CLR’s argument count, so always pass exactly one variable (a bare clr() emits a malformed instruction).",
    "note": ""
  },
  {
    "name": "CLR16",
    "id": "clr16",
    "category": "Data movement and stack",
    "opcode": 45,
    "operands": "Opcode 45 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "clr16(target)",
    "bscriptForms": [
      "clr16(target)"
    ],
    "bssembly": "CLR16 target",
    "description": "Clears both registers of a 16-bit register pair to zero.",
    "note": ""
  },
  {
    "name": "CPY",
    "id": "cpy",
    "category": "Data movement and stack",
    "opcode": 3,
    "operands": "Opcode 3 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "source",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "cpy(source, target)",
    "bscriptForms": [
      "cpy(source, target)",
      "target = source"
    ],
    "bssembly": "CPY source target",
    "description": "Copies one byte register into another. Assigning one byte variable to another in Bscript ( target = source ) compiles to CPY. The source is unchanged.",
    "note": ""
  },
  {
    "name": "CPY16",
    "id": "cpy16",
    "category": "Data movement and stack",
    "opcode": 46,
    "operands": "Opcode 46 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "source",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "cpy16(source, target)",
    "bscriptForms": [
      "cpy16(source, target)"
    ],
    "bssembly": "CPY16 source target",
    "description": "Copies a 16-bit register pair into another pair. The source pair is unchanged.",
    "note": ""
  },
  {
    "name": "PUT16",
    "id": "put16",
    "category": "Data movement and stack",
    "opcode": 61,
    "operands": "Opcode 61 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "value",
        "type": "u8"
      },
      {
        "name": "address",
        "type": "u16"
      }
    ],
    "signature": "put16(value, address)",
    "bscriptForms": [
      "put16(value, address)"
    ],
    "bssembly": "PUT16 value address",
    "description": "Writes an 8-bit value into RAM at the 16-bit byte address address. Unlike ordinary operands, address is dereferenced: it is a u16 value, not the byte being read or written.",
    "note": "Default RAM is 4096 bytes (addresses 0-4095). Expand RAM with RAMH16 before using higher addresses. The loaded program occupies RAM starting at address 0."
  },
  {
    "name": "RET16",
    "id": "ret16",
    "category": "Data movement and stack",
    "opcode": 62,
    "operands": "Opcode 62 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "address",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "ret16(address, target)",
    "bscriptForms": [
      "ret16(address, target)"
    ],
    "bssembly": "RET16 address target",
    "description": "Reads the RAM byte at the 16-bit byte address address and writes it to the 8-bit target register. address is dereferenced, so it must be a u16 value.",
    "note": ""
  },
  {
    "name": "PSH",
    "id": "psh",
    "category": "Data movement and stack",
    "opcode": 36,
    "operands": "Opcode 36 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "offset",
        "type": "u8"
      }
    ],
    "signature": "psh(offset)",
    "bscriptForms": [
      "psh(offset)"
    ],
    "bssembly": "PSH offset",
    "description": "Pushes a return address onto the position stack. The pushed value is the address immediately after PSH plus offset. The usual Bscript idiom is psh(3) immediately before a three-byte JMP, saving the address after the jump.",
    "note": "There is no dedicated call instruction. Pair PSH with POP at the end of the called routine. offset is an unsigned byte (0-255) added forward to the address after PSH. The stack is LIFO (last in, first out) and is not cleared by Reset/Execute: an unbalanced run leaves stale return addresses that can affect later runs."
  },
  {
    "name": "POP",
    "id": "pop",
    "category": "Data movement and stack",
    "opcode": 37,
    "operands": "Opcode 37 · 0 operands",
    "legacy": false,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "pop()",
    "bscriptForms": [
      "pop()"
    ],
    "bssembly": "POP",
    "description": "Pops the most recently pushed address from the position stack and jumps to it. Use it to return from a routine entered with PSH and JMP. The stack is not cleared by Reset/Execute, so keep every push balanced. Calling POP on an empty stack sets the cursor to undefined, after which the VM halts as if reading zero bytes.",
    "note": ""
  },
  {
    "name": "ADD",
    "id": "add",
    "category": "Arithmetic, logic and math",
    "opcode": 4,
    "operands": "Opcode 4 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "add(a, b, target)",
    "bscriptForms": [
      "add(a, b, target)",
      "target = a + b"
    ],
    "bssembly": "ADD source1 source2 target",
    "description": "Adds two bytes and stores the result in target. The result wraps modulo 256; carry is discarded. In Bscript, + expressions always compile to this 8-bit ADD, even when variables are u16; use add16 explicitly for 16-bit values.",
    "note": ""
  },
  {
    "name": "ADD16",
    "id": "add16",
    "category": "Arithmetic, logic and math",
    "opcode": 49,
    "operands": "Opcode 49 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "add16(a, b, target)",
    "bscriptForms": [
      "add16(a, b, target)"
    ],
    "bssembly": "ADD16 source1 source2 target",
    "description": "Adds two 16-bit values and stores the result in target. The result wraps modulo 65536; carry out is discarded.",
    "note": ""
  },
  {
    "name": "SUB",
    "id": "sub",
    "category": "Arithmetic, logic and math",
    "opcode": 16,
    "operands": "Opcode 16 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "sub(a, b, target)",
    "bscriptForms": [
      "sub(a, b, target)",
      "target = a - b"
    ],
    "bssembly": "SUB source1 source2 target",
    "description": "Subtracts b from a and stores the result in target. Subtraction saturates at zero: if a < b, the result is 0 (there is no wrap to 255). In Bscript, - expressions always compile to this 8-bit SUB, even when variables are u16; use sub16 explicitly for 16-bit values.",
    "note": ""
  },
  {
    "name": "SUB16",
    "id": "sub16",
    "category": "Arithmetic, logic and math",
    "opcode": 50,
    "operands": "Opcode 50 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "sub16(a, b, target)",
    "bscriptForms": [
      "sub16(a, b, target)"
    ],
    "bssembly": "SUB16 source1 source2 target",
    "description": "Unsigned 16-bit subtraction, saturating at zero. If a < b, the result is 0.",
    "note": ""
  },
  {
    "name": "MLT",
    "id": "mlt",
    "category": "Arithmetic, logic and math",
    "opcode": 5,
    "operands": "Opcode 5 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "mlt(a, b, target)",
    "bscriptForms": [
      "mlt(a, b, target)",
      "target = a * b"
    ],
    "bssembly": "MLT source1 source2 target",
    "description": "Multiplies two bytes and stores the result in target. The product is truncated to the low 8 bits (modulo 256). In Bscript, * expressions always compile to this 8-bit MLT, even when variables are u16; use mlt16 explicitly for 16-bit values.",
    "note": ""
  },
  {
    "name": "MLT16",
    "id": "mlt16",
    "category": "Arithmetic, logic and math",
    "opcode": 51,
    "operands": "Opcode 51 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "mlt16(a, b, target)",
    "bscriptForms": [
      "mlt16(a, b, target)"
    ],
    "bssembly": "MLT16 source1 source2 target",
    "description": "Multiplies two 16-bit values and stores the low 16 bits of the product in target (modulo 65536).",
    "note": ""
  },
  {
    "name": "DIV",
    "id": "div",
    "category": "Arithmetic, logic and math",
    "opcode": 77,
    "operands": "Opcode 77 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "dividend",
        "type": "u8"
      },
      {
        "name": "divisor",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "div(dividend, divisor, target)",
    "bscriptForms": [
      "div(dividend, divisor, target)"
    ],
    "bssembly": "DIV dividend divisor target",
    "description": "Unsigned integer division. Stores the floor quotient dividend / divisor in target. Dividing by zero produces 0.",
    "note": ""
  },
  {
    "name": "DIV16",
    "id": "div16",
    "category": "Arithmetic, logic and math",
    "opcode": 83,
    "operands": "Opcode 83 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "dividend",
        "type": "u16"
      },
      {
        "name": "divisor",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "div16(dividend, divisor, target)",
    "bscriptForms": [
      "div16(dividend, divisor, target)"
    ],
    "bssembly": "DIV16 dividend divisor target",
    "description": "Unsigned 16-bit integer division. Stores the floor quotient in target; a divisor of zero produces 0.",
    "note": ""
  },
  {
    "name": "MOD",
    "id": "mod",
    "category": "Arithmetic, logic and math",
    "opcode": 78,
    "operands": "Opcode 78 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "dividend",
        "type": "u8"
      },
      {
        "name": "divisor",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "mod(dividend, divisor, target)",
    "bscriptForms": [
      "mod(dividend, divisor, target)"
    ],
    "bssembly": "MOD dividend divisor target",
    "description": "Unsigned integer remainder. Stores dividend % divisor in target; a divisor of zero produces 0.",
    "note": ""
  },
  {
    "name": "MOD16",
    "id": "mod16",
    "category": "Arithmetic, logic and math",
    "opcode": 84,
    "operands": "Opcode 84 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "dividend",
        "type": "u16"
      },
      {
        "name": "divisor",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "mod16(dividend, divisor, target)",
    "bscriptForms": [
      "mod16(dividend, divisor, target)"
    ],
    "bssembly": "MOD16 dividend divisor target",
    "description": "Unsigned 16-bit remainder. Stores dividend % divisor in target; a divisor of zero produces 0.",
    "note": ""
  },
  {
    "name": "INC",
    "id": "inc",
    "category": "Arithmetic, logic and math",
    "opcode": 6,
    "operands": "Opcode 6 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "inc(target)",
    "bscriptForms": [
      "inc(target)"
    ],
    "bssembly": "INC target",
    "description": "Adds one to a byte register in place. Wraps from 255 to 0.",
    "note": ""
  },
  {
    "name": "INC16",
    "id": "inc16",
    "category": "Arithmetic, logic and math",
    "opcode": 47,
    "operands": "Opcode 47 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "inc16(target)",
    "bscriptForms": [
      "inc16(target)"
    ],
    "bssembly": "INC16 target",
    "description": "Adds one to a 16-bit register pair in place. Wraps from 65535 to 0.",
    "note": ""
  },
  {
    "name": "DEC",
    "id": "dec",
    "category": "Arithmetic, logic and math",
    "opcode": 23,
    "operands": "Opcode 23 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "dec(target)",
    "bscriptForms": [
      "dec(target)"
    ],
    "bssembly": "DEC target",
    "description": "Subtracts one from a byte register in place. Wraps from 0 to 255.",
    "note": ""
  },
  {
    "name": "DEC16",
    "id": "dec16",
    "category": "Arithmetic, logic and math",
    "opcode": 48,
    "operands": "Opcode 48 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "dec16(target)",
    "bscriptForms": [
      "dec16(target)"
    ],
    "bssembly": "DEC16 target",
    "description": "Subtracts one from a 16-bit register pair in place. Wraps from 0 to 65535.",
    "note": ""
  },
  {
    "name": "AND",
    "id": "and",
    "category": "Arithmetic, logic and math",
    "opcode": 73,
    "operands": "Opcode 73 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "and(a, b, target)",
    "bscriptForms": [
      "and(a, b, target)"
    ],
    "bssembly": "AND source1 source2 target",
    "description": "Bitwise AND of two bytes. Each bit of the result is 1 only where both sources have a 1.",
    "note": ""
  },
  {
    "name": "AND16",
    "id": "and16",
    "category": "Arithmetic, logic and math",
    "opcode": 79,
    "operands": "Opcode 79 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "and16(a, b, target)",
    "bscriptForms": [
      "and16(a, b, target)"
    ],
    "bssembly": "AND16 source1 source2 target",
    "description": "Bitwise AND of two 16-bit values.",
    "note": ""
  },
  {
    "name": "OR",
    "id": "or",
    "category": "Arithmetic, logic and math",
    "opcode": 74,
    "operands": "Opcode 74 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "or(a, b, target)",
    "bscriptForms": [
      "or(a, b, target)"
    ],
    "bssembly": "OR source1 source2 target",
    "description": "Bitwise OR of two bytes. Each bit of the result is 1 where either source has a 1.",
    "note": ""
  },
  {
    "name": "OR16",
    "id": "or16",
    "category": "Arithmetic, logic and math",
    "opcode": 80,
    "operands": "Opcode 80 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "or16(a, b, target)",
    "bscriptForms": [
      "or16(a, b, target)"
    ],
    "bssembly": "OR16 source1 source2 target",
    "description": "Bitwise OR of two 16-bit values.",
    "note": ""
  },
  {
    "name": "XOR",
    "id": "xor",
    "category": "Arithmetic, logic and math",
    "opcode": 75,
    "operands": "Opcode 75 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "xor(a, b, target)",
    "bscriptForms": [
      "xor(a, b, target)"
    ],
    "bssembly": "XOR source1 source2 target",
    "description": "Bitwise exclusive OR of two bytes. Each bit of the result is 1 where the sources differ.",
    "note": ""
  },
  {
    "name": "XOR16",
    "id": "xor16",
    "category": "Arithmetic, logic and math",
    "opcode": 81,
    "operands": "Opcode 81 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "xor16(a, b, target)",
    "bscriptForms": [
      "xor16(a, b, target)"
    ],
    "bssembly": "XOR16 source1 source2 target",
    "description": "Bitwise exclusive OR of two 16-bit values.",
    "note": ""
  },
  {
    "name": "NOT",
    "id": "not",
    "category": "Arithmetic, logic and math",
    "opcode": 76,
    "operands": "Opcode 76 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "source",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "not(source, target)",
    "bscriptForms": [
      "not(source, target)"
    ],
    "bssembly": "NOT source target",
    "description": "Bitwise NOT (one’s complement) of a byte. Every bit is inverted; the result is masked to 8 bits.",
    "note": "NOT does not change the source unless source and target are the same variable."
  },
  {
    "name": "NOT16",
    "id": "not16",
    "category": "Arithmetic, logic and math",
    "opcode": 82,
    "operands": "Opcode 82 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "source",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "not16(source, target)",
    "bscriptForms": [
      "not16(source, target)"
    ],
    "bssembly": "NOT16 source target",
    "description": "Bitwise NOT (one’s complement) of a 16-bit value, masked to 16 bits.",
    "note": ""
  },
  {
    "name": "BSL",
    "id": "bsl",
    "category": "Arithmetic, logic and math",
    "opcode": 26,
    "operands": "Opcode 26 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "source",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "bsl(source, target)",
    "bscriptForms": [
      "bsl(source, target)"
    ],
    "bssembly": "BSL source target",
    "description": "Shifts a byte left by one bit. The high bit is discarded and a 0 enters the low bit: target = (source << 1) & 255.",
    "note": "The source is unchanged unless it is also the target. For multi-bit shifts, repeat the instruction or use MLT by a power of two."
  },
  {
    "name": "BSL16",
    "id": "bsl16",
    "category": "Arithmetic, logic and math",
    "opcode": 52,
    "operands": "Opcode 52 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "value",
        "type": "u16"
      },
      {
        "name": "count",
        "type": "u16"
      }
    ],
    "signature": "bsl16(value, count)",
    "bscriptForms": [
      "bsl16(value, count)"
    ],
    "bssembly": "BSL16 value count",
    "description": "Shifts a 16-bit value left by count bit positions. The result is written back into the value pair in place, modulo 65536. Use a count of 0-15.",
    "note": "Unlike the 8-bit BSL, both operands are 16-bit register pairs and the first operand is both source and target; declare count as u16. Out-of-range counts are not clamped: the emulator’s JavaScript shift masks counts modulo 32 (16-31 yields 0; 32 wraps to no shift)."
  },
  {
    "name": "BSR",
    "id": "bsr",
    "category": "Arithmetic, logic and math",
    "opcode": 27,
    "operands": "Opcode 27 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "source",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "bsr(source, target)",
    "bscriptForms": [
      "bsr(source, target)"
    ],
    "bssembly": "BSR source target",
    "description": "Shifts a byte right by one bit. A 0 enters the high bit and the low bit is discarded: target = source >> 1.",
    "note": ""
  },
  {
    "name": "BSR16",
    "id": "bsr16",
    "category": "Arithmetic, logic and math",
    "opcode": 53,
    "operands": "Opcode 53 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "value",
        "type": "u16"
      },
      {
        "name": "count",
        "type": "u16"
      }
    ],
    "signature": "bsr16(value, count)",
    "bscriptForms": [
      "bsr16(value, count)"
    ],
    "bssembly": "BSR16 value count",
    "description": "Shifts a 16-bit value right by count bit positions. The shift is logical (zeros enter the high bits), and the result is written back into the value pair in place. Use a count of 0-15.",
    "note": "Like BSL16, both operands are 16-bit register pairs; declare count as u16. Out-of-range counts are not clamped: the emulator’s JavaScript shift masks counts modulo 32 (16-31 yields 0; 32 wraps to no shift)."
  },
  {
    "name": "RND",
    "id": "rnd",
    "category": "Arithmetic, logic and math",
    "opcode": 25,
    "operands": "Opcode 25 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "min",
        "type": "u8"
      },
      {
        "name": "max",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "rnd(min, max, target)",
    "bscriptForms": [
      "rnd(min, max, target)"
    ],
    "bssembly": "RND min max target",
    "description": "Stores a random byte in target, inclusive of both endpoints. With 1 and 6 the result is one of 1, 2, 3, 4, 5 or 6. Requires min <= max.",
    "note": ""
  },
  {
    "name": "RND16",
    "id": "rnd16",
    "category": "Arithmetic, logic and math",
    "opcode": 85,
    "operands": "Opcode 85 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "min",
        "type": "u16"
      },
      {
        "name": "max",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "rnd16(min, max, target)",
    "bscriptForms": [
      "rnd16(min, max, target)"
    ],
    "bssembly": "RND16 min max target",
    "description": "Stores a random 16-bit value in target, inclusive of both endpoints. Requires min <= max.",
    "note": ""
  },
  {
    "name": "SIN",
    "id": "sin",
    "category": "Arithmetic, logic and math",
    "opcode": 39,
    "operands": "Opcode 39 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "angle",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "sin(angle, target)",
    "bscriptForms": [
      "sin(angle, target)"
    ],
    "bssembly": "SIN angle target",
    "description": "Unsigned 8-bit sine. angle is a byte representing one full turn (0-255), and target receives a 0-255 wave value centered around 127-128. Angle 64 is the quarter-turn peak.",
    "note": ""
  },
  {
    "name": "SIN16",
    "id": "sin16",
    "category": "Arithmetic, logic and math",
    "opcode": 86,
    "operands": "Opcode 86 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "angle",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "sin16(angle, target)",
    "bscriptForms": [
      "sin16(angle, target)"
    ],
    "bssembly": "SIN16 angle target",
    "description": "Unsigned 16-bit sine. angle is a 16-bit value representing one full turn (0-65535), and target receives 0-65535 centered at 32768. Angle 0 gives 32768, 16384 gives 65535 and 49152 gives 0.",
    "note": ""
  },
  {
    "name": "COS",
    "id": "cos",
    "category": "Arithmetic, logic and math",
    "opcode": 40,
    "operands": "Opcode 40 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "angle",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "cos(angle, target)",
    "bscriptForms": [
      "cos(angle, target)"
    ],
    "bssembly": "COS angle target",
    "description": "Unsigned 8-bit cosine over the same 0-255 turn as SIN. COS(angle) is SIN(angle + 64), so angle 0 gives the peak value 255.",
    "note": ""
  },
  {
    "name": "COS16",
    "id": "cos16",
    "category": "Arithmetic, logic and math",
    "opcode": 87,
    "operands": "Opcode 87 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "angle",
        "type": "u16"
      },
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "cos16(angle, target)",
    "bscriptForms": [
      "cos16(angle, target)"
    ],
    "bssembly": "COS16 angle target",
    "description": "Unsigned 16-bit cosine over the same 0-65535 turn as SIN16. It is SIN16 shifted by a quarter turn; angle 0 gives 65535 and angle 32768 gives 0.",
    "note": ""
  },
  {
    "name": "LOC",
    "id": "loc",
    "category": "Control flow",
    "opcode": null,
    "operands": "Assembler directive · label",
    "legacy": false,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "loc:name",
    "bscriptForms": [
      "loc:name"
    ],
    "bssembly": "LOC:name",
    "description": "Defines a named jump target. LOC is an assembler directive, not a runnable opcode: the assembler records the label’s address and removes it from the binary. Label names are matched case-insensitively.",
    "note": "A label does not stop execution. If the previous instruction falls through into a label, execution continues at the next instruction; use JMP or EXT to prevent unwanted fall-through."
  },
  {
    "name": "JMP",
    "id": "jmp",
    "category": "Control flow",
    "opcode": 7,
    "operands": "Opcode 7 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "to",
        "type": "label"
      }
    ],
    "signature": "jmp(to)",
    "bscriptForms": [
      "jmp(to:name)"
    ],
    "bssembly": "JMP TO:name",
    "description": "Unconditionally jumps to a label defined with LOC:name. In the default relative mode the assembler encodes the distance to the label; the emulator’s Static Jump setting switches jumps to absolute addresses.",
    "note": ""
  },
  {
    "name": "EXT",
    "id": "ext",
    "category": "Control flow",
    "opcode": 0,
    "operands": "Opcode 0 · 0 operands",
    "legacy": false,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "ext()",
    "bscriptForms": [
      "ext()"
    ],
    "bssembly": "EXT",
    "description": "Stops execution and leaves the emulator in the Halted state. The cursor remains on the EXT opcode (the emulator returns without advancing it), so the bytes after EXT are never executed and can safely hold data tables or embedded bitmap data.",
    "note": ""
  },
  {
    "name": "HALT",
    "id": "halt",
    "category": "Control flow",
    "opcode": 101,
    "operands": "Opcode 101 · 0 operands",
    "legacy": false,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "halt()",
    "bscriptForms": [
      "halt()"
    ],
    "bssembly": "HALT",
    "description": "Debug breakpoint. Stops execution in the Paused state and advances the cursor past HALT to the next instruction, so Step or Resume continues from there. Unlike EXT, the program is not permanently halted and the bytes after HALT are executed when resumed. The Stop button changes to Resume and the run state is shown as Paused, just as if Stop had been clicked at that point.",
    "note": ""
  },
  {
    "name": "EQL",
    "id": "eql",
    "category": "Control flow",
    "opcode": 19,
    "operands": "Opcode 19 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "to",
        "type": "label"
      }
    ],
    "signature": "eql(a, b, to)",
    "bscriptForms": [
      "eql(a, b, to:name)"
    ],
    "bssembly": "EQL source1 source2 TO:name",
    "description": "Compares two bytes. If a == b, execution jumps to the label; otherwise execution continues at the next instruction.",
    "note": ""
  },
  {
    "name": "NEQ",
    "id": "neq",
    "category": "Control flow",
    "opcode": 38,
    "operands": "Opcode 38 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "to",
        "type": "label"
      }
    ],
    "signature": "neq(a, b, to)",
    "bscriptForms": [
      "neq(a, b, to:name)"
    ],
    "bssembly": "NEQ source1 source2 TO:name",
    "description": "Compares two bytes. If a!= b, execution jumps to the label; otherwise it continues at the next instruction.",
    "note": ""
  },
  {
    "name": "LTH",
    "id": "lth",
    "category": "Control flow",
    "opcode": 21,
    "operands": "Opcode 21 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "to",
        "type": "label"
      }
    ],
    "signature": "lth(a, b, to)",
    "bscriptForms": [
      "lth(a, b, to:name)"
    ],
    "bssembly": "LTH source1 source2 TO:name",
    "description": "Unsigned byte comparison. If a < b, execution jumps to the label; otherwise it continues at the next instruction. Use it for loop counters and range checks.",
    "note": ""
  },
  {
    "name": "GTH",
    "id": "gth",
    "category": "Control flow",
    "opcode": 22,
    "operands": "Opcode 22 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "to",
        "type": "label"
      }
    ],
    "signature": "gth(a, b, to)",
    "bscriptForms": [
      "gth(a, b, to:name)"
    ],
    "bssembly": "GTH source1 source2 TO:name",
    "description": "Unsigned byte comparison. If a > b, execution jumps to the label; otherwise it continues at the next instruction.",
    "note": ""
  },
  {
    "name": "EQL16",
    "id": "eql16",
    "category": "Control flow",
    "opcode": 54,
    "operands": "Opcode 54 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "flag",
        "type": "u8"
      }
    ],
    "signature": "eql16(a, b, flag)",
    "bscriptForms": [
      "eql16(a, b, flag)"
    ],
    "bssembly": "EQL16 source1 source2 flag",
    "description": "Compares two 16-bit values and writes 1 to the byte register flag if they are equal, or 0 otherwise. It does not branch; follow it with EQL or NEQ on the flag.",
    "note": "All four 16-bit comparisons ( EQL16, NEQ16, LTH16, GTH16 ) produce a byte flag rather than jumping."
  },
  {
    "name": "NEQ16",
    "id": "neq16",
    "category": "Control flow",
    "opcode": 55,
    "operands": "Opcode 55 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "flag",
        "type": "u8"
      }
    ],
    "signature": "neq16(a, b, flag)",
    "bscriptForms": [
      "neq16(a, b, flag)"
    ],
    "bssembly": "NEQ16 source1 source2 flag",
    "description": "Compares two 16-bit values and writes 1 to flag if they differ, or 0 if they are equal. Does not branch.",
    "note": ""
  },
  {
    "name": "LTH16",
    "id": "lth16",
    "category": "Control flow",
    "opcode": 56,
    "operands": "Opcode 56 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "flag",
        "type": "u8"
      }
    ],
    "signature": "lth16(a, b, flag)",
    "bscriptForms": [
      "lth16(a, b, flag)"
    ],
    "bssembly": "LTH16 source1 source2 flag",
    "description": "Unsigned 16-bit comparison. Writes 1 to flag if a < b, or 0 otherwise. Does not branch.",
    "note": ""
  },
  {
    "name": "GTH16",
    "id": "gth16",
    "category": "Control flow",
    "opcode": 57,
    "operands": "Opcode 57 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "a",
        "type": "u16"
      },
      {
        "name": "b",
        "type": "u16"
      },
      {
        "name": "flag",
        "type": "u8"
      }
    ],
    "signature": "gth16(a, b, flag)",
    "bscriptForms": [
      "gth16(a, b, flag)"
    ],
    "bssembly": "GTH16 source1 source2 flag",
    "description": "Unsigned 16-bit comparison. Writes 1 to flag if a > b, or 0 otherwise. Does not branch.",
    "note": ""
  },
  {
    "name": "CLB",
    "id": "clb",
    "category": "Display and graphics",
    "opcode": 9,
    "operands": "Opcode 9 · 0 operands",
    "legacy": false,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "clb()",
    "bscriptForms": [
      "clb()"
    ],
    "bssembly": "CLB",
    "description": "Clears the entire 256x256 screen to black. The framebuffer is persistent between frames and even across Reset/Execute, so call CLB at the start of each frame that should be redrawn from scratch. Changing display scale (or a Fit-mode resize that changes scale) clears the canvas as a side effect. CLB clears only the Canvas2D canvas, not the software 3D framebuffer or depth buffer; use SCENE to clear those.",
    "note": ""
  },
  {
    "name": "RGB",
    "id": "rgb",
    "category": "Display and graphics",
    "opcode": 35,
    "operands": "Opcode 35 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "red",
        "type": "u8"
      },
      {
        "name": "green",
        "type": "u8"
      },
      {
        "name": "blue",
        "type": "u8"
      }
    ],
    "signature": "rgb(red, green, blue)",
    "bscriptForms": [
      "rgb(red, green, blue)"
    ],
    "bssembly": "RGB red green blue",
    "description": "Sets the current drawing color from three 8-bit components (0-255 each). The color applies to all later drawing and text instructions until changed. Reset/Execute does not restore the previous color, and program color changes do not update the toolbar color picker.",
    "note": ""
  },
  {
    "name": "COL",
    "id": "col",
    "category": "Display and graphics",
    "opcode": 34,
    "operands": "Opcode 34 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "index",
        "type": "u8"
      }
    ],
    "signature": "col(index)",
    "bscriptForms": [
      "col(index)"
    ],
    "bssembly": "COL index",
    "description": "Selects one of the 16 built-in palette colors (index 0-15) as the current drawing color; see the Built-in palette. Indices 16-255 are not clamped or rejected: they leave the current color invalid, and BMP / TEX16 will fail until a valid COL or RGB is issued.",
    "note": ""
  },
  {
    "name": "PNT",
    "id": "pnt",
    "category": "Display and graphics",
    "opcode": 29,
    "operands": "Opcode 29 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "x",
        "type": "u8"
      },
      {
        "name": "y",
        "type": "u8"
      }
    ],
    "signature": "pnt(x, y)",
    "bscriptForms": [
      "pnt(x, y)"
    ],
    "bssembly": "PNT x y",
    "description": "Plots a single pixel at byte coordinates (x, y) (0-255) in the current color.",
    "note": ""
  },
  {
    "name": "LFT",
    "id": "lft",
    "category": "Display and graphics",
    "opcode": 20,
    "operands": "Opcode 20 · 4 operands",
    "legacy": false,
    "argCount": 4,
    "variadic": false,
    "params": [
      {
        "name": "x0",
        "type": "u8"
      },
      {
        "name": "y0",
        "type": "u8"
      },
      {
        "name": "x1",
        "type": "u8"
      },
      {
        "name": "y1",
        "type": "u8"
      }
    ],
    "signature": "lft(x0, y0, x1, y1)",
    "bscriptForms": [
      "lft(x0, y0, x1, y1)"
    ],
    "bssembly": "LFT x0 y0 x1 y1",
    "description": "Draws a Bresenham line from (x0, y0) to (x1, y1), including both endpoints, in the current color.",
    "note": ""
  },
  {
    "name": "PXL",
    "id": "pxl",
    "category": "Display and graphics",
    "opcode": 65,
    "operands": "Opcode 65 · 5 operands",
    "legacy": false,
    "argCount": 5,
    "variadic": false,
    "params": [
      {
        "name": "x",
        "type": "u8"
      },
      {
        "name": "y",
        "type": "u8"
      },
      {
        "name": "red",
        "type": "u8"
      },
      {
        "name": "green",
        "type": "u8"
      },
      {
        "name": "blue",
        "type": "u8"
      }
    ],
    "signature": "pxl(x, y, red, green, blue)",
    "bscriptForms": [
      "pxl(x, y, red, green, blue)"
    ],
    "bssembly": "PXL x y red green blue",
    "description": "Reads the top-left backing pixel of logical cell (x, y) and stores its red, green and blue components (0-255) into three byte variables; alpha is ignored. Cleared or unpainted pixels read 0, 0, 0. Because only one backing pixel is sampled, antialiased text edges may return blended colors.",
    "note": ""
  },
  {
    "name": "BMP",
    "id": "bmp",
    "category": "Display and graphics",
    "opcode": 8,
    "operands": "Opcode 8 · variable",
    "legacy": false,
    "argCount": 2,
    "variadic": true,
    "params": [
      {
        "name": "width",
        "type": "u8"
      },
      {
        "name": "height",
        "type": "u8"
      },
      {
        "name": "pixelBytes...",
        "type": "u8"
      }
    ],
    "signature": "bmp(width, height, pixelBytes...)",
    "bscriptForms": [
      "bmp(width, height, pixelBytes...)"
    ],
    "bssembly": "BMP width height pixelBytes...",
    "description": "Draws a 1-bit bitmap at (0, 0). In Bscript, width and height are ordinary operands (literals or variables); in hand-written Bssembly they are register-number operands holding the dimensions. They must be at least 1 (zero causes a canvas error) and are followed by ceil(width * height / 8) inline pixel bytes. Pixels are one continuous row-major, MSB-first bit stream—the next row starts immediately at the next bit, with no per-row byte padding. A 1 bit paints the current color; a 0 bit paints opaque black, overwriting the whole rectangle. The CPU advances by 3 + ceil(width * height / 8) bytes.",
    "note": "In Bscript the trailing pixel values must be numeric literals (0-255), not variables or expressions, and the compiler does not validate the count. In hand-written Bssembly, only the pixel bytes are inline after the two dimension operands. Only unused low bits of the final pixel byte are ignored; any extra bytes beyond the required count are executed as instructions. For transparent 0 bits and a source in RAM, use TEX16."
  },
  {
    "name": "TEX16",
    "id": "tex16",
    "category": "Display and graphics",
    "opcode": 63,
    "operands": "Opcode 63 · 5 operands",
    "legacy": false,
    "argCount": 5,
    "variadic": false,
    "params": [
      {
        "name": "x",
        "type": "u8"
      },
      {
        "name": "y",
        "type": "u8"
      },
      {
        "name": "width",
        "type": "u8"
      },
      {
        "name": "height",
        "type": "u8"
      },
      {
        "name": "address",
        "type": "u16"
      }
    ],
    "signature": "tex16(x, y, width, height, address)",
    "bscriptForms": [
      "tex16(x, y, width, height, address)"
    ],
    "bssembly": "TEX16 x y width height address",
    "description": "Draws a 1-bit RAM texture at (x, y). The width * height bits start at the 16-bit RAM byte address and are one continuous row-major, MSB-first stream: bit i is bit 7 - (i % 8) of RAM[address + floor(i / 8)]; rows are not padded to byte boundaries. A 1 bit paints the current color; a 0 bit is transparent. Bits beyond the end of RAM read as 0. The texture is clipped to the screen.",
    "note": "address must be a u16 variable or a u16 -suffixed literal such as 512u16. Width and height are bytes; zero-sized textures are ignored. The texture cache invalidates when RAM, color or height changes."
  },
  {
    "name": "POLY",
    "id": "poly",
    "category": "Display and graphics",
    "opcode": 69,
    "operands": "Opcode 69 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "mode",
        "type": "u8"
      },
      {
        "name": "count",
        "type": "u8"
      },
      {
        "name": "address",
        "type": "u16"
      }
    ],
    "signature": "poly(mode, count, address)",
    "bscriptForms": [
      "poly(mode, count, address)"
    ],
    "bssembly": "POLY mode count address",
    "description": "Draws a polygon using vertices stored in RAM. address is the 16-bit byte address of a list of count consecutive (x, y) byte pairs. Modes: 0 filled, 1 outlined, 2 filled and outlined; other mode values draw nothing. Polygons with fewer than three vertices are ignored.",
    "note": "Concave and self-intersecting polygons are supported with the even-odd fill rule. The fill and outline use the current color. address must be a u16 variable or a u16 -suffixed literal such as 512u16."
  },
  {
    "name": "POLYAT",
    "id": "polyat",
    "category": "Display and graphics",
    "opcode": 70,
    "operands": "Opcode 70 · 5 operands",
    "legacy": false,
    "argCount": 5,
    "variadic": false,
    "params": [
      {
        "name": "mode",
        "type": "u8"
      },
      {
        "name": "count",
        "type": "u8"
      },
      {
        "name": "address",
        "type": "u16"
      },
      {
        "name": "originX",
        "type": "u16"
      },
      {
        "name": "originY",
        "type": "u16"
      }
    ],
    "signature": "polyat(mode, count, address, originX, originY)",
    "bscriptForms": [
      "polyat(mode, count, address, originX, originY)"
    ],
    "bssembly": "POLYAT mode count address originX originY",
    "description": "Draws an offset polygon. It takes the same RAM vertices and modes as POLY (other mode values draw nothing), then adds signed 16-bit originX and originY to every vertex position. The result is clipped to the 256x256 screen.",
    "note": "Origins are two’s-complement 16-bit values, so -24 is written 65512u16. In Bscript the address and origins must be u16 variables or u16 -suffixed literals. The snippet above assumes the six vertex bytes were written to RAM addresses 512-517 as in the POLY example. Local vertices remain unsigned bytes, which keeps a typical edge at 255 steps or fewer."
  },
  {
    "name": "TXT",
    "id": "txt",
    "category": "Display and graphics",
    "opcode": 31,
    "operands": "Opcode 31 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "x",
        "type": "u8"
      },
      {
        "name": "y",
        "type": "u8"
      },
      {
        "name": "ch",
        "type": "u8"
      }
    ],
    "signature": "txt(x, y, ch)",
    "bscriptForms": [
      "txt(x, y, ch)"
    ],
    "bssembly": "TXT x y ch",
    "description": "Draws one printable ASCII character using the current font mode and color. (x, y) is the top-left corner of the character cell; ch is the ASCII code (32-126). Codes outside that range are drawn as a space.",
    "note": "Text is drawn by compositing ink over existing pixels; it does not erase the character cell first. Clear or repaint the region before redrawing shorter or changed text."
  },
  {
    "name": "TXT16",
    "id": "txt16",
    "category": "Display and graphics",
    "opcode": 64,
    "operands": "Opcode 64 · 4 operands",
    "legacy": false,
    "argCount": 4,
    "variadic": false,
    "params": [
      {
        "name": "x",
        "type": "u8"
      },
      {
        "name": "y",
        "type": "u8"
      },
      {
        "name": "address",
        "type": "u16"
      },
      {
        "name": "length",
        "type": "u16"
      }
    ],
    "signature": "txt16(x, y, address, length)",
    "bscriptForms": [
      "txt16(x, y, address, length)"
    ],
    "bssembly": "TXT16 x y address length",
    "description": "Draws a string of length ASCII characters stored as bytes in RAM starting at 16-bit byte address. It uses the current font mode and color. (x, y) is the top-left corner of the first character cell.",
    "note": "Both address and length are 16-bit values in Bscript: use u16 variables or u16 -suffixed literals such as 512u16 and 5u16. Characters are drawn consecutively with no automatic wrapping or background erase."
  },
  {
    "name": "FONT",
    "id": "font",
    "category": "Display and graphics",
    "opcode": 93,
    "operands": "Opcode 93 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "mode",
        "type": "u8"
      }
    ],
    "signature": "font(mode)",
    "bscriptForms": [
      "font(mode)"
    ],
    "bssembly": "FONT mode",
    "description": "Selects the bitmap font used by TXT and TXT16. Modes 0 and 1 are large uppercase/lowercase, 2 and 3 are small uppercase/lowercase, 4 and 5 are large/small mixed case. Values above 5 clamp to 5; reset restores mode 0.",
    "note": ""
  },
  {
    "name": "SYN",
    "id": "syn",
    "category": "Display and graphics",
    "opcode": 33,
    "operands": "Opcode 33 · 0 operands",
    "legacy": false,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "syn()",
    "bscriptForms": [
      "syn()"
    ],
    "bssembly": "SYN",
    "description": "Waits for the next emulator render tick (display-paced requestAnimationFrame when target FPS is 0, or the target-FPS timer when set), then resumes at the following instruction. It is the usual way to pace an animation loop to the target FPS.",
    "note": ""
  },
  {
    "name": "MESHDEF",
    "id": "meshdef",
    "category": "Display and graphics",
    "opcode": 95,
    "operands": "Opcode 95 · 5 operands",
    "legacy": false,
    "argCount": 5,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "vertexAddress",
        "type": "u16"
      },
      {
        "name": "vertexCount",
        "type": "u16"
      },
      {
        "name": "triangleAddress",
        "type": "u16"
      },
      {
        "name": "triangleCount",
        "type": "u16"
      }
    ],
    "signature": "meshdef(slot, vertexAddress, vertexCount, triangleAddress, triangleCount)",
    "bscriptForms": [
      "meshdef(slot, vertexAddress, vertexCount, triangleAddress, triangleCount)"
    ],
    "bssembly": "MESHDEF slot vertexAddress vertexCount triangleAddress triangleCount",
    "description": "Defines a triangle mesh in one of 32 slots (0-31) for the software 3D renderer. MESHDEF reads the vertex and triangle tables from RAM at the moment it is called and copies/decodes them into the slot, so later RAM changes do not alter the slot until MESHDEF is called again; calling it again replaces the slot.",
    "note": "slot is a byte operand (0-31). The four table/count operands are 16-bit values; in Bscript, plain numeric literals in arguments 2-5 are auto-converted to u16, and u16 variables or suffixed literals also work. Reset/Execute clears all mesh slots."
  },
  {
    "name": "SCENE",
    "id": "scene",
    "category": "Display and graphics",
    "opcode": 96,
    "operands": "Opcode 96 · 6 operands",
    "legacy": false,
    "argCount": 6,
    "variadic": false,
    "params": [
      {
        "name": "camX",
        "type": "u16"
      },
      {
        "name": "camY",
        "type": "u16"
      },
      {
        "name": "camZ",
        "type": "u16"
      },
      {
        "name": "yaw",
        "type": "u8"
      },
      {
        "name": "pitch",
        "type": "u8"
      },
      {
        "name": "fov",
        "type": "u8"
      }
    ],
    "signature": "scene(camX, camY, camZ, yaw, pitch, fov)",
    "bscriptForms": [
      "scene(camX, camY, camZ, yaw, pitch, fov)"
    ],
    "bssembly": "SCENE camX camY camZ yaw pitch fov",
    "description": "Sets the 3D camera and starts a frame in the software 3D renderer. It clears the software 256×256 color framebuffer to the current drawing color (from RGB / COL or the color picker; black if the color is invalid) and clears the depth buffer. It does not blit to the visible canvas—use MSHOW for that.",
    "note": "The three camera position operands are 16-bit values; in Bscript, plain numeric literals in arguments 1-3 are auto-converted to u16. yaw, pitch and fov are byte operands."
  },
  {
    "name": "MESH",
    "id": "mesh",
    "category": "Display and graphics",
    "opcode": 97,
    "operands": "Opcode 97 · 8 operands",
    "legacy": false,
    "argCount": 8,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "x",
        "type": "u16"
      },
      {
        "name": "y",
        "type": "u16"
      },
      {
        "name": "z",
        "type": "u16"
      },
      {
        "name": "yaw",
        "type": "u8"
      },
      {
        "name": "pitch",
        "type": "u8"
      },
      {
        "name": "roll",
        "type": "u8"
      },
      {
        "name": "scale",
        "type": "u16"
      }
    ],
    "signature": "mesh(slot, x, y, z, yaw, pitch, roll, scale)",
    "bscriptForms": [
      "mesh(slot, x, y, z, yaw, pitch, roll, scale)"
    ],
    "bssembly": "MESH slot x y z yaw pitch roll scale",
    "description": "Draws mesh slot (0-31) into the software 3D framebuffer with flat shading or a bound TEXPOLY texture block (1/2/4/8 bpp, optional color-key transparency), perspective projection, near-plane clipping (near = 0.0625 world units) and backface culling. Front faces are counter-clockwise when viewed from outside; back faces are culled. Color-keyed texels are discarded without writing color or depth. Multiple MESH calls accumulate in the framebuffer, and drawing order does not matter for opaque depth.",
    "note": "slot, yaw, pitch and roll are byte operands. x, y, z and scale are 16-bit values; in Bscript, plain numeric literals in arguments 2-4 and 8 are auto-converted to u16, and u16 variables or suffixed literals also work."
  },
  {
    "name": "MSHOW",
    "id": "mshow",
    "category": "Display and graphics",
    "opcode": 98,
    "operands": "Opcode 98 · 0 operands",
    "legacy": false,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "mshow()",
    "bscriptForms": [
      "mshow()"
    ],
    "bssembly": "MSHOW",
    "description": "Blits the software 3D framebuffer to the #screen canvas at the current display scale using nearest-neighbor sampling, overwriting the visible canvas. To combine 3D graphics with 2D HUD or text, call MSHOW first and then draw with RGB / TXT16 etc. on top. PXL reads the visible canvas and works after MSHOW.",
    "note": ""
  },
  {
    "name": "RECT",
    "id": "rect",
    "category": "Display and graphics",
    "opcode": 99,
    "operands": "Opcode 99 · 4 operands",
    "legacy": false,
    "argCount": 4,
    "variadic": false,
    "params": [
      {
        "name": "x0",
        "type": "u8"
      },
      {
        "name": "y0",
        "type": "u8"
      },
      {
        "name": "x1",
        "type": "u8"
      },
      {
        "name": "y1",
        "type": "u8"
      }
    ],
    "signature": "rect(x0, y0, x1, y1)",
    "bscriptForms": [
      "rect(x0, y0, x1, y1)"
    ],
    "bssembly": "RECT x0 y0 x1 y1",
    "description": "Fills an inclusive axis-aligned rectangle on the 256x256 #screen Canvas2D with the current drawing color (set by RGB / COL or the color picker). It paints every pixel from min(x0, x1) to max(x0, x1) and from min(y0, y1) to max(y0, y1), including both corner columns and rows.",
    "note": "All four operands are 8-bit byte values (0-255), so every corner is on the 256x256 screen and reversed corners are normalized. examples/raycaster.bs uses RECT for background bands, sprite columns, and the bottom HUD, and TXCOL for textured walls."
  },
  {
    "name": "TXCOL",
    "id": "txcol",
    "category": "Display and graphics",
    "opcode": 100,
    "operands": "Opcode 100 · 7 operands",
    "legacy": false,
    "argCount": 7,
    "variadic": false,
    "params": [
      {
        "name": "x",
        "type": "u8"
      },
      {
        "name": "y0",
        "type": "u8"
      },
      {
        "name": "y1",
        "type": "u8"
      },
      {
        "name": "w",
        "type": "u8"
      },
      {
        "name": "u",
        "type": "u8"
      },
      {
        "name": "texAddr",
        "type": "u16"
      },
      {
        "name": "shade",
        "type": "u8"
      }
    ],
    "signature": "txcol(x, y0, y1, w, u, texAddr, shade)",
    "bscriptForms": [
      "txcol(x, y0, y1, w, u, texAddr, shade)"
    ],
    "bssembly": "TXCOL x y0 y1 w u texAddr shade",
    "description": "Draws a vertical strip on the 256x256 #screen Canvas2D by sampling column u of a 16×16 4bpp texture in RAM and stretching it over the inclusive destination span y0..y1 at width w pixels. It is intended for raycaster wall/door columns and other vertical-slice effects.",
    "note": "All operands are 8-bit bytes except texAddr, which is a 16-bit RAM byte address (use a u16 variable or literal). examples/texture_demo.bs demonstrates static swatches, a shade ramp, and morphing textured shapes. examples/raycaster.bs uses TXCOL for textured steel, stone, brick, wood, and exit-door wall columns."
  },
  {
    "name": "TEXPOLY",
    "id": "texpoly",
    "category": "Display and graphics",
    "opcode": 102,
    "operands": "Opcode 102 · 4 operands",
    "legacy": false,
    "argCount": 4,
    "variadic": false,
    "params": [
      {
        "name": "triangleCount",
        "type": "u8"
      },
      {
        "name": "vertexAddr",
        "type": "u16"
      },
      {
        "name": "texAddr",
        "type": "u16"
      },
      {
        "name": "shade",
        "type": "u8"
      }
    ],
    "signature": "texpoly(triangleCount, vertexAddr, texAddr, shade)",
    "bscriptForms": [
      "texpoly(triangleCount, vertexAddr, texAddr, shade)"
    ],
    "bssembly": "TEXPOLY triangleCount vertexAddr texAddr shade",
    "description": "Draws one or more texture-mapped triangles on the visible 256x256 Canvas2D using a texture block read directly from the active ROM bank selected by ROMB. Textures support 1/2/4/8 bpp and an optional color-key transparent palette index (header byte 0 bit 7 enables it, byte 3 holds the index). UVs are interpolated affinely across each triangle and wrap with a bitmask, so textures can be rotated, sheared, scaled, and tiled without copying the texture into RAM. Either triangle winding order is accepted, triangles are clipped to the screen, keyed texels are transparent (existing canvas pixels show through), and draw order controls overlap.",
    "note": "triangleCount and shade are byte operands; vertexAddr is a 16-bit RAM byte address and texAddr is a 16-bit offset in the active ROM bank (use u16 variables or literals). examples/texpoly_demo.bs with examples/texpoly_demo.bsrom demonstrates 1/2/4bpp 256×256 textures, rotation, bank switching, and UV tiling."
  },
  {
    "name": "TEXMESHDEF",
    "id": "texmeshdef",
    "category": "Display and graphics",
    "opcode": 103,
    "operands": "Opcode 103 · 8 operands",
    "legacy": false,
    "argCount": 8,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "vertexAddress",
        "type": "u16"
      },
      {
        "name": "vertexCount",
        "type": "u16"
      },
      {
        "name": "triangleAddress",
        "type": "u16"
      },
      {
        "name": "triangleCount",
        "type": "u16"
      },
      {
        "name": "uvAddress",
        "type": "u16"
      },
      {
        "name": "texBank",
        "type": "u8"
      },
      {
        "name": "texAddr",
        "type": "u16"
      }
    ],
    "signature": "texmeshdef(slot, vertexAddress, vertexCount, triangleAddress, triangleCount, uvAddress, texBank, texAddr)",
    "bscriptForms": [
      "texmeshdef(slot, vertexAddress, vertexCount, triangleAddress, triangleCount, uvAddress, texBank, texAddr)"
    ],
    "bssembly": "TEXMESHDEF slot vertexAddress vertexCount triangleAddress triangleCount uvAddress texBank texAddr",
    "description": "Defines a textured triangle mesh in one of 32 slots (0-31) for the software 3D renderer. It uses the same 6-byte vertex and 9-byte triangle table layouts as MESHDEF, adds a per-triangle-corner UV table, and binds the slot to a TEXPOLY-format texture block in a chosen ROM bank (1/2/4/8 bpp, optional color-key transparency). Calling TEXMESHDEF replaces any flat or textured definition in the slot; calling MESHDEF on the same slot replaces it with a flat-coloured mesh.",
    "note": "slot and texBank are byte operands (slot 0-31, texBank 0-255). vertexAddress, vertexCount, triangleAddress, triangleCount, uvAddress and texAddr are 16-bit operands; in Bscript, plain numeric literals in arguments 2-6 and 8 are auto-converted to u16, and u16 variables or suffixed literals also work. Color-keyed texels are discarded without writing color or depth. examples/3d_textured_mesh_demo.bs with examples/3d_textured_mesh_demo.bsrom demonstrates textured cube and floor meshes using two ROM blocks; the Mesh Builder can generate both the program and .bsrom from a textured project."
  },
  {
    "name": "BILLB",
    "id": "billb",
    "category": "Display and graphics",
    "opcode": 104,
    "operands": "Opcode 104 · 5 operands",
    "legacy": false,
    "argCount": 5,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "x",
        "type": "u16"
      },
      {
        "name": "y",
        "type": "u16"
      },
      {
        "name": "z",
        "type": "u16"
      },
      {
        "name": "scale",
        "type": "u16"
      }
    ],
    "signature": "billb(slot, x, y, z, scale)",
    "bscriptForms": [
      "billb(slot, x, y, z, scale)"
    ],
    "bssembly": "BILLB slot x y z scale",
    "description": "Draws a mesh slot (0-31) as an upright camera-facing billboard: the renderer derives yaw from the current camera and keeps world up, ignoring pitch and roll. Geometry is positioned at (x, y, z) and uniformly scaled; unlike MESH, lighting is disabled so face and texture colours are emitted unshaded. The same mesh and texture data as MESH/TEXMESHDEF apply (including 1/2/4/8 bpp textures and color-key transparency), local -Z is the intended front normal, and near clipping, backface culling, depth testing, bounding culling and fog still apply.",
    "note": "slot is a byte operand; x, y, z and scale are 16-bit values. In Bscript, plain numeric literals in arguments 2-5 are auto-converted to u16, and u16 variables or suffixed literals also work. BILLB is equivalent to MESH with yaw = camera yaw, pitch = roll = 0, and shading forced to full brightness (1.0)."
  },
  {
    "name": "FOG",
    "id": "fog",
    "category": "Display and graphics",
    "opcode": 105,
    "operands": "Opcode 105 · 5 operands",
    "legacy": false,
    "argCount": 5,
    "variadic": false,
    "params": [
      {
        "name": "r",
        "type": "u8"
      },
      {
        "name": "g",
        "type": "u8"
      },
      {
        "name": "b",
        "type": "u8"
      },
      {
        "name": "start",
        "type": "u16"
      },
      {
        "name": "end",
        "type": "u16"
      }
    ],
    "signature": "fog(r, g, b, start, end)",
    "bscriptForms": [
      "fog(r, g, b, start, end)"
    ],
    "bssembly": "FOG r g b start end",
    "description": "Enables linear distance fog for subsequent MESH and BILLB draws in the software 3D renderer. Surface colours are blended toward (r, g, b) as view-space depth increases from start to end; start and end are unsigned Q8.8 world distances (256 = 1 world unit). A call with end <= start disables fog. Fog persists across SCENE calls until changed or until Reset/Execute; it does not alter the SCENE clear colour or 2D HUD drawing.",
    "note": "r, g, b are byte operands; start and end are 16-bit unsigned Q8.8 values. In Bscript, plain numeric literals in arguments 4-5 are auto-converted to u16, and u16 variables or suffixed literals also work. Fog is disabled by default and after Reset/Execute, so programs that never call FOG render identically to earlier builds."
  },
  {
    "name": "BTN",
    "id": "btn",
    "category": "Input",
    "opcode": 24,
    "operands": "Opcode 24 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "keycode",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "btn(keycode, target)",
    "bscriptForms": [
      "btn(keycode, target)"
    ],
    "bssembly": "BTN keycode target",
    "description": "Checks whether a keyboard key is currently held. keycode is a Windows virtual-key code ( event.which ); target receives 1 while the key is down and 0 after keyup. While the emulator popup is open and focus is not in a form control, keydown/keyup are captured and browser defaults are prevented; if a form control has focus, keydown is ignored.",
    "note": "Common codes: letters are 65-90 (their uppercase ASCII codes), digits 48-57, Space 32, Enter 13, Esc 27, Tab 9, Backspace 8, Shift 16, Ctrl 17, Alt 18, and arrow keys 37-40. Key state is not cleared by Reset/Execute, and a key held while the page loses focus can remain stuck until released."
  },
  {
    "name": "MPOS",
    "id": "mpos",
    "category": "Input",
    "opcode": 41,
    "operands": "Opcode 41 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "xTarget",
        "type": "u8"
      },
      {
        "name": "yTarget",
        "type": "u8"
      }
    ],
    "signature": "mpos(xTarget, yTarget)",
    "bscriptForms": [
      "mpos(xTarget, yTarget)"
    ],
    "bssembly": "MPOS xTarget yTarget",
    "description": "Stores the last mouse pointer position over the screen canvas in logical pixel coordinates ( floor(offsetX * devicePixelRatio / scale), and likewise for Y). Values only update on mousemove over the canvas and persist across Reset/Execute; the initial value at page load is (0, 0).",
    "note": "Coordinates are not clamped, so at some fractional-DPR or scale combinations the extreme right/bottom edge can compute 256 and store an incorrect byte ( 1 ). Leaving the canvas keeps the last reported coordinates."
  },
  {
    "name": "MBTN",
    "id": "mbtn",
    "category": "Input",
    "opcode": 42,
    "operands": "Opcode 42 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "button",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "mbtn(button, target)",
    "bscriptForms": [
      "mbtn(button, target)"
    ],
    "bssembly": "MBTN button target",
    "description": "Checks a mouse button. Button 0 is left, 1 is middle and 2 is right. target receives 1 while held and 0 when released. Presses are tracked only when begun on the screen canvas; release is caught window-wide, and held-button state is not reset by Reset/Execute.",
    "note": "Right-clicking the screen may also open the browser context menu."
  },
  {
    "name": "GPBTN",
    "id": "gpbtn",
    "category": "Input",
    "opcode": 67,
    "operands": "Opcode 67 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "gamepad",
        "type": "u8"
      },
      {
        "name": "button",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "gpbtn(gamepad, button, target)",
    "bscriptForms": [
      "gpbtn(gamepad, button, target)"
    ],
    "bssembly": "GPBTN gamepad button target",
    "description": "Reads a gamepad button through the browser Gamepad API. gamepad is the index in navigator.getGamepads() and button is the button number. Analog button values are scaled to 0-255; a digital pressed button reads 255. Missing gamepads read as 0; button must be a valid index for a connected pad (an out-of-range button on a present gamepad throws and stops execution).",
    "note": ""
  },
  {
    "name": "GPJOY",
    "id": "gpjoy",
    "category": "Input",
    "opcode": 68,
    "operands": "Opcode 68 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "gamepad",
        "type": "u8"
      },
      {
        "name": "axis",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "gpjoy(gamepad, axis, target)",
    "bscriptForms": [
      "gpjoy(gamepad, axis, target)"
    ],
    "bssembly": "GPJOY gamepad axis target",
    "description": "Reads a gamepad analog axis. The browser axis range -1 to 1 is mapped linearly to 0-255, with center near 128. A missing gamepad or axis reads as 0. Axis values are not clamped; keep real axes within -1 to 1.",
    "note": ""
  },
  {
    "name": "INP",
    "id": "inp",
    "category": "Input",
    "opcode": 11,
    "operands": "Opcode 11 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "inp(target)",
    "bscriptForms": [
      "inp(target)"
    ],
    "bssembly": "INP target",
    "description": "Opens a blocking browser prompt asking for a number from 0 to 255, then stores the entered value in the byte target. Cancel, empty input and non-numeric text store 0. The prompt is modal and blocks execution and rendering until dismissed.",
    "note": "Input is not range-checked: values outside 0-255 are stored incorrectly (for example, 256 reads as 1), so validate or clamp the value in the program."
  },
  {
    "name": "INP16",
    "id": "inp16",
    "category": "Input",
    "opcode": 58,
    "operands": "Opcode 58 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "inp16(target)",
    "bscriptForms": [
      "inp16(target)"
    ],
    "bssembly": "INP16 target",
    "description": "Opens a blocking browser prompt asking for a number from 0 to 65535, then stores the entered value in the 16-bit target pair. Cancel, empty input and non-numeric text store 0.",
    "note": "In Bscript target must be a u16 variable. Input is not range-checked: values outside 0-65535 are stored incorrectly (for example, 65536 stores 256), so validate or clamp the value in the program."
  },
  {
    "name": "DLY",
    "id": "dly",
    "category": "Timing and machine control",
    "opcode": 12,
    "operands": "Opcode 12 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "ticks",
        "type": "u8"
      }
    ],
    "signature": "dly(ticks)",
    "bscriptForms": [
      "dly(ticks)"
    ],
    "bssembly": "DLY ticks",
    "description": "Pauses execution for ticks * 10 milliseconds, then resumes at the next instruction. A byte argument covers 0-2550 ms. Rendering and input continue while the program waits.",
    "note": ""
  },
  {
    "name": "DLT",
    "id": "dlt",
    "category": "Timing and machine control",
    "opcode": 32,
    "operands": "Opcode 32 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "dlt(target)",
    "bscriptForms": [
      "dlt(target)"
    ],
    "bssembly": "DLT target",
    "description": "Stores the elapsed wall-clock milliseconds since the previous execution turn, truncated to an integer, in a byte. Values below 256 ms store the truncated millisecond count; values of 256 ms or more do not wrap modulo 256 (for example, 300 ms stores 1), so use DLT only for short turns. A long DLY is included in the next reading.",
    "note": ""
  },
  {
    "name": "TIME16",
    "id": "time16",
    "category": "Timing and machine control",
    "opcode": 88,
    "operands": "Opcode 88 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "time16(target)",
    "bscriptForms": [
      "time16(target)"
    ],
    "bssembly": "TIME16 target",
    "description": "Reads the free-running 16-bit millisecond timer into target. It starts at 0 on reset, advances in real time whether the program runs or is stopped, and wraps every 65536 ms (about 65.5 seconds).",
    "note": "In Bscript target must be a u16 variable. The counter keeps advancing while execution is paused or stopped. Because it wraps, compare each reading with the previous one and treat a smaller reading as a wrap."
  },
  {
    "name": "FRAME16",
    "id": "frame16",
    "category": "Timing and machine control",
    "opcode": 89,
    "operands": "Opcode 89 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "target",
        "type": "u16"
      }
    ],
    "signature": "frame16(target)",
    "bscriptForms": [
      "frame16(target)"
    ],
    "bssembly": "FRAME16 target",
    "description": "Reads the 16-bit rendered-frame counter into target. It resets to 0 and increments once per rendered frame, wrapping at 65536 frames (roughly 18 minutes at 60 FPS).",
    "note": "In Bscript target must be a u16 variable. After reset the counter is free-running: the render loop keeps incrementing it even while execution is stopped/halted or the popup is closed (background tabs may throttle rendering). Reset/Execute zeroes it."
  },
  {
    "name": "OCLK",
    "id": "oclk",
    "category": "Timing and machine control",
    "opcode": 90,
    "operands": "Opcode 90 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "flag",
        "type": "u8"
      }
    ],
    "signature": "oclk(flag)",
    "bscriptForms": [
      "oclk(flag)"
    ],
    "bssembly": "OCLK flag",
    "description": "Changes overclock mode while the program runs. 0 is normal speed (one instruction per timer step); any nonzero value runs in time-budgeted slices (about 75% of a target-FPS frame interval, clamped to 12–14 ms, or 8 ms for uncapped rAF; hard ceiling 100,000 instructions per slice). The emulator’s Overclock button reflects the live state.",
    "note": "The change updates the live control immediately. Reset/Execute restores the user’s panel default before the program starts; the overclock panel setting is session-only and is not saved across page reloads."
  },
  {
    "name": "FPS16",
    "id": "fps16",
    "category": "Timing and machine control",
    "opcode": 91,
    "operands": "Opcode 91 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "rate",
        "type": "u16"
      }
    ],
    "signature": "fps16(rate)",
    "bscriptForms": [
      "fps16(rate)"
    ],
    "bssembly": "FPS16 rate",
    "description": "Sets the render target FPS while the program runs. 0 uses requestAnimationFrame (paced by the display refresh rate, typically 60 Hz; not an uncapped rate); values 1-360 set a timer-based target rate, and higher values clamp to 360. It affects rendering, SYN pacing and FRAME16, but not the real-time TIME16 or DLY.",
    "note": "The argument is a 16-bit value: pass a u16 variable or literal ( fps16(30u16) ); numeric literals are auto-converted to 16-bit for this instruction. Changes take effect immediately and update the panel. Reset/Execute restores the panel’s prior value, but FPS16 also writes the rate to the saved targetFps setting: if you reload the page before resetting, the program’s rate becomes the panel default on the next visit."
  },
  {
    "name": "RAMH16",
    "id": "ramh16",
    "category": "Timing and machine control",
    "opcode": 92,
    "operands": "Opcode 92 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "rows",
        "type": "u16"
      }
    ],
    "signature": "ramh16(rows)",
    "bscriptForms": [
      "ramh16(rows)"
    ],
    "bssembly": "RAMH16 rows",
    "description": "Sets RAM height in rows of 256 bits (32 bytes per row). The default 128 rows is 4096 bytes; up to 2048 rows gives 65536 bytes (64 KB). Values above 2048 clamp to 2048, and 0 is ignored. Growing RAM preserves existing bytes and zeroes new memory; shrinking truncates high memory.",
    "note": "The argument is a 16-bit value: pass a u16 variable or literal ( ramh16(512u16) ); plain numeric literals are auto-converted to 16-bit for this instruction, but variables must be u16. The change is ignored if the new size cannot hold the loaded binary or the current instruction cursor. Reset restores the panel default; RAM height is session-only and is not saved across page reloads."
  },
  {
    "name": "ROMB",
    "id": "romb",
    "category": "ROM access",
    "opcode": 94,
    "operands": "Opcode 94 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "bank",
        "type": "u8"
      }
    ],
    "signature": "romb(bank)",
    "bscriptForms": [
      "romb(bank)"
    ],
    "bssembly": "ROMB bank",
    "description": "Selects the active ROM bank (0-255). ROM is 16 MB split into 256 banks of 64 KB each. The emulator’s ROM readout shows the active bank, and reset always returns to bank 0.",
    "note": "The hardware masks the bank to 8 bits. Only the active bank is visible to IPT16 and XPT16."
  },
  {
    "name": "IPT16",
    "id": "ipt16",
    "category": "ROM access",
    "opcode": 60,
    "operands": "Opcode 60 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "romOffset",
        "type": "u16"
      },
      {
        "name": "ramAddress",
        "type": "u16"
      },
      {
        "name": "length",
        "type": "u16"
      }
    ],
    "signature": "ipt16(romOffset, ramAddress, length)",
    "bscriptForms": [
      "ipt16(romOffset, ramAddress, length)"
    ],
    "bssembly": "IPT16 romOffset ramAddress length",
    "description": "Copies length bytes from the active ROM bank into RAM. romOffset, ramAddress and length are 16-bit values. The source offset wraps within the active 64 KB bank; the destination is a RAM byte address.",
    "note": "Use u16 variables or literals for all three arguments. Keep ramAddress + length within the current RAM size (4096 bytes by default; expand with RAMH16 ): destinations are not bounds-checked or wrapped, and bytes written past the configured RAM are not shown in the memory view."
  },
  {
    "name": "XPT16",
    "id": "xpt16",
    "category": "ROM access",
    "opcode": 66,
    "operands": "Opcode 66 · 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "ramAddress",
        "type": "u16"
      },
      {
        "name": "romOffset",
        "type": "u16"
      },
      {
        "name": "length",
        "type": "u16"
      }
    ],
    "signature": "xpt16(ramAddress, romOffset, length)",
    "bscriptForms": [
      "xpt16(ramAddress, romOffset, length)"
    ],
    "bssembly": "XPT16 ramAddress romOffset length",
    "description": "Copies length bytes from RAM into the active ROM bank. ramAddress is a RAM byte address, while romOffset is the byte offset within the active 64 KB bank and wraps inside it. All three arguments are 16-bit values.",
    "note": "Use u16 variables or u16 -suffixed literals for all three arguments. Keep ramAddress + length within the current RAM size; reading past configured RAM yields zero bytes. Runtime writes update the emulator’s live ROM image. Use Export.bsrom in the emulator to save the updated image to a.bsrom file; Reset/Execute returns to bank 0 but does not undo ROM writes."
  },
  {
    "name": "WAVE",
    "id": "wave",
    "category": "Sound",
    "opcode": 72,
    "operands": "Opcode 72 · 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "channel",
        "type": "u8"
      },
      {
        "name": "waveform",
        "type": "u8"
      }
    ],
    "signature": "wave(channel, waveform)",
    "bscriptForms": [
      "wave(channel, waveform)"
    ],
    "bssembly": "WAVE channel waveform",
    "description": "Assigns a waveform to one of the five sound channels for its next notes. Channels are 0-4; waveforms are 0 square, 1 sawtooth, 2 triangle, 3 noise and 4 sine. By default each channel already uses its own matching waveform. Out-of-range channels or waveforms are ignored.",
    "note": "The setting only affects notes started after WAVE; a note already playing keeps its original waveform. Reset/Execute fades active voices and restores each channel’s default matching waveform (0 square, 1 sawtooth, 2 triangle, 3 noise, 4 sine), so WAVE assignments do not persist across a reset."
  },
  {
    "name": "SNDC",
    "id": "sndc",
    "category": "Sound",
    "opcode": 71,
    "operands": "Opcode 71 · 4 operands",
    "legacy": false,
    "argCount": 4,
    "variadic": false,
    "params": [
      {
        "name": "channel",
        "type": "u8"
      },
      {
        "name": "note",
        "type": "u8"
      },
      {
        "name": "octave",
        "type": "u8"
      },
      {
        "name": "duration",
        "type": "u8"
      }
    ],
    "signature": "sndc(channel, note, octave, duration)",
    "bscriptForms": [
      "sndc(channel, note, octave, duration)"
    ],
    "bssembly": "SNDC channel note octave duration",
    "description": "Plays a note on a specific channel (0-4) using that channel’s current waveform. duration is measured in 10 ms steps, so 50 is 500 ms. Playing another note on the same channel fades out the previous voice and reuses the channel. Invalid channels and a duration of 0 are ignored.",
    "note": "Note 9 at octave 4 is A4 (440 Hz). Each octave doubles the frequency, and each step in note is one semitone. Channel waveform 3 is band-passed noise centered on the note frequency."
  },
  {
    "name": "PATCH",
    "id": "patch",
    "category": "Sound",
    "opcode": 106,
    "operands": "Opcode 106 ? 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "channel",
        "type": "u8"
      },
      {
        "name": "preset",
        "type": "u8"
      }
    ],
    "signature": "patch(channel, preset)",
    "bscriptForms": [
      "patch(channel, preset)"
    ],
    "bssembly": "PATCH channel preset",
    "description": "Assigns a shared sound preset to a channel for its next notes. Preset 0 restores the built-in default (instant full volume, no envelope, 50% square duty, channel waveform). Presets 1 and up read 7-byte records from the shared table selected by PTAB. PATCH changes future notes only; a note already sounding is not modified. Invalid channels and missing preset IDs are ignored.",
    "note": "Record layout at table base + 1 + (preset - 1) * 7: waveform override (0-4, or 255 to keep the channel's WAVE setting), attack, decay, sustain, release, volume, pulse width. Attack/decay/release are in 10 ms ticks; sustain, volume and pulse width are 0-255 (pulse width 128 is 50% and values clamp to 1-254; it only affects square waveform 0). Reset/Execute restores preset 0 on every channel and clears the table address."
  },
  {
    "name": "PTAB",
    "id": "ptab",
    "category": "Sound",
    "opcode": 107,
    "operands": "Opcode 107 ? 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "baseAddress",
        "type": "u16"
      }
    ],
    "signature": "ptab(baseAddress)",
    "bscriptForms": [
      "ptab(baseAddress)"
    ],
    "bssembly": "PTAB baseAddress",
    "description": "Sets the RAM byte address of the shared sound preset table used by PATCH. The table starts with a count byte (0-255), followed by count 7-byte preset records for preset IDs 1..count. Preset 0 is built into the emulator and needs no table. The table is read when PATCH runs, so it can be built or overwritten at runtime; Reset/Execute clears the table address.",
    "note": "In Bscript, baseAddress literals convert to u16 automatically and u16 variables work. Use put16 to build a table in RAM or ipt16 to copy one from ROM. Invalid or empty tables make non-zero PATCH IDs do nothing; PATCH(channel, 0) still works without a table."
  },
  {
    "name": "COLDEF",
    "id": "coldef",
    "category": "Display and graphics",
    "opcode": 108,
    "operands": "Opcode 108 · 5 operands",
    "legacy": false,
    "argCount": 5,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "vertexAddress",
        "type": "u16"
      },
      {
        "name": "vertexCount",
        "type": "u16"
      },
      {
        "name": "triangleAddress",
        "type": "u16"
      },
      {
        "name": "triangleCount",
        "type": "u16"
      }
    ],
    "signature": "coldef(slot, vertexAddress, vertexCount, triangleAddress, triangleCount)",
    "bscriptForms": [
      "coldef(slot, vertexAddress, vertexCount, triangleAddress, triangleCount)"
    ],
    "bssembly": "COLDEF slot vertexAddress vertexCount triangleAddress triangleCount",
    "description": "Defines a static collision set in one of 8 slots (0-7) from tables in RAM for COLFLOOR, COLCEIL and COLWALL. A vertex record is 6 bytes: three signed 16-bit little-endian Q8.8 values X, Y, Z (256 = 1 world unit). A triangle record is 8 bytes: three little-endian u16 vertex indices v0, v1, v2 followed by a surface type byte and a gameplay flags byte. The tables are decoded from RAM when COLDEF runs (same copy semantics as MESHDEF), so later RAM edits do not change the slot until COLDEF is called again; a definition that would exceed the current RAM byte size clears the slot and is ignored.",
    "note": "slot is a byte operand (0-7; invalid slots are ignored). Addresses and counts are 16-bit operands in the RAM byte address space used by IPT16/PUT16; in Bscript, plain numeric literals in arguments 2-5 are auto-converted to u16, and u16 variables or suffixed literals also work. Flags byte bits: 0x01 SLIPPERY, 0x02 VERY_SLIPPERY, 0x04 NOT_SLIPPERY, 0x08 HANGABLE, 0x10 NO_CAM_COLLISION, 0x20 BOSS_FIGHT_CAMERA, 0x40 CAMERA_ROTATE_LEFT, 0x80 CLOSE_CAMERA. Reset/Execute clears all 8 collision slots. Queries use the shared collision.js module modeling SM64 surface semantics (16x16 cells, sorted floor/ceiling lists, 50-unit cell buffer)."
  },
  {
    "name": "COLFLOOR",
    "id": "colfloor",
    "category": "Display and graphics",
    "opcode": 109,
    "operands": "Opcode 109 · 9 operands",
    "legacy": false,
    "argCount": 9,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "x",
        "type": "u16"
      },
      {
        "name": "y",
        "type": "u16"
      },
      {
        "name": "z",
        "type": "u16"
      },
      {
        "name": "outHeight",
        "type": "u16"
      },
      {
        "name": "outTypeFlags",
        "type": "u16"
      },
      {
        "name": "outNx",
        "type": "u16"
      },
      {
        "name": "outNy",
        "type": "u16"
      },
      {
        "name": "outNz",
        "type": "u16"
      }
    ],
    "signature": "colfloor(slot, x, y, z, outHeight, outTypeFlags, outNx, outNy, outNz)",
    "bscriptForms": [
      "colfloor(slot, x, y, z, outHeight, outTypeFlags, outNx, outNy, outNz)"
    ],
    "bssembly": "COLFLOOR slot x y z outHeight outTypeFlags outNx outNy outNz",
    "description": "Finds the floor at point (x, y, z) in collision slot 0-7 and writes the floor height, combined surface type/flags, and surface normal components. Heights and normal components are signed Q8.8 raw values (256 = 1.0; a flat floor has ny = 256). typeFlags packs the low byte as the SM64 surface type and the high byte as gameplay flags (type | (flags << 8)). The query accepts a 78 SM64-unit vertical buffer, ignores SURFACE_CAMERA_BOUNDARY, and skips SURFACE_INTANGIBLE floors by rescanning from 200 SM64 units below the first hit.",
    "note": "slot is a byte operand (0-7); x, y, z are 16-bit Q8.8 coordinates. In Bscript, plain numeric literals in arguments 2-4 are auto-converted to u16, and u16 variables or suffixed literals also work. All five outputs must be u16 variables. No-hit sentinels: outHeight = 60036 unsigned (-5500 signed), outTypeFlags = 0xFFFF (65535), normals 0. An empty or invalid slot returns these sentinels; points outside the level boundary (+/-4096 Q8.8 raw) also miss."
  },
  {
    "name": "COLCEIL",
    "id": "colceil",
    "category": "Display and graphics",
    "opcode": 110,
    "operands": "Opcode 110 · 9 operands",
    "legacy": false,
    "argCount": 9,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "x",
        "type": "u16"
      },
      {
        "name": "y",
        "type": "u16"
      },
      {
        "name": "z",
        "type": "u16"
      },
      {
        "name": "outHeight",
        "type": "u16"
      },
      {
        "name": "outTypeFlags",
        "type": "u16"
      },
      {
        "name": "outNx",
        "type": "u16"
      },
      {
        "name": "outNy",
        "type": "u16"
      },
      {
        "name": "outNz",
        "type": "u16"
      }
    ],
    "signature": "colceil(slot, x, y, z, outHeight, outTypeFlags, outNx, outNy, outNz)",
    "bscriptForms": [
      "colceil(slot, x, y, z, outHeight, outTypeFlags, outNx, outNy, outNz)"
    ],
    "bssembly": "COLCEIL slot x y z outHeight outTypeFlags outNx outNy outNz",
    "description": "Finds the ceiling at point (x, y, z) in collision slot 0-7 and writes the ceiling height, combined surface type/flags, and surface normal components. Heights and normal components are signed Q8.8 raw values (256 = 1.0), and typeFlags is type | (flags << 8). The query accepts a 78 SM64-unit vertical buffer and ignores SURFACE_CAMERA_BOUNDARY surfaces for player queries.",
    "note": "slot is a byte operand (0-7); x, y, z are 16-bit Q8.8 coordinates. In Bscript, plain numeric literals in arguments 2-4 are auto-converted to u16, and u16 variables or suffixed literals also work. All five outputs must be u16 variables. No-hit sentinels: outHeight = 10000, outTypeFlags = 0xFFFF (65535), normals 0. An empty or invalid slot returns these sentinels; points outside the level boundary (+/-4096 Q8.8 raw) also miss."
  },
  {
    "name": "COLWALL",
    "id": "colwall",
    "category": "Display and graphics",
    "opcode": 111,
    "operands": "Opcode 111 · 10 operands",
    "legacy": false,
    "argCount": 10,
    "variadic": false,
    "params": [
      {
        "name": "slot",
        "type": "u8"
      },
      {
        "name": "x",
        "type": "u16"
      },
      {
        "name": "y",
        "type": "u16"
      },
      {
        "name": "z",
        "type": "u16"
      },
      {
        "name": "offsetY",
        "type": "u16"
      },
      {
        "name": "radius",
        "type": "u16"
      },
      {
        "name": "outX",
        "type": "u16"
      },
      {
        "name": "outZ",
        "type": "u16"
      },
      {
        "name": "outHit",
        "type": "u16"
      },
      {
        "name": "outTypeFlags",
        "type": "u16"
      }
    ],
    "signature": "colwall(slot, x, y, z, offsetY, radius, outX, outZ, outHit, outTypeFlags)",
    "bscriptForms": [
      "colwall(slot, x, y, z, offsetY, radius, outX, outZ, outHit, outTypeFlags)"
    ],
    "bssembly": "COLWALL slot x y z offsetY radius outX outZ outHit outTypeFlags",
    "description": "Tests wall collisions around point (x, y, z) in collision slot 0-7 and pushes the point out of overlapping walls. y + offsetY is the vertical test height and radius is the collision radius, clamped to 200 SM64 units (100 Q8.8 raw). Writes the pushed position as signed Q8.8 raw outX/outZ, the number of contributing wall surfaces in outHit, and the first hit wall's type/flags in outTypeFlags (type | (flags << 8)). With no hit, outX/outZ are the unchanged input coordinates, outHit is 0, and outTypeFlags is 0xFFFF.",
    "note": "slot is a byte operand (0-7); x, y, z, offsetY and radius are 16-bit operands. In Bscript, plain numeric literals in arguments 2-6 are auto-converted to u16, and u16 variables or suffixed literals also work. All four outputs must be u16 variables. An empty or invalid slot returns the no-hit result, as does a point outside the level boundary."
  },
  {
    "name": "SMPTAB",
    "id": "smptab",
    "category": "Sound",
    "opcode": 112,
    "operands": "Opcode 112 \u00b7 2 operands",
    "legacy": false,
    "argCount": 2,
    "variadic": false,
    "params": [
      {
        "name": "bank",
        "type": "u8"
      },
      {
        "name": "offset",
        "type": "u16"
      }
    ],
    "signature": "smptab(bank, offset)",
    "bscriptForms": [
      "smptab(bank, offset)"
    ],
    "bssembly": "SMPTAB bank offset",
    "description": "Selects the BSMP v1 sample directory at bank (0-255) and byte offset (0-65535) within that bank for use by SMP. The bank is explicit and independent of ROMB; SMPTAB does not change ROMB. The directory is parsed and validated when SMP reads a sample and may hold up to 256 16-byte entries after its 8-byte header; an invalid or missing table causes SMP calls to be ignored. Reset/Execute clears the selection.",
    "note": "In Bscript, offset literals convert to u16 automatically and u16 variables work. In Bssembly, bank and offset are register operands; offset names the low register of a u16 register pair holding the 16-bit offset within the 64 KB bank, so the encoded instruction is 3 bytes (opcode, bank register, offset register). BSMP payload addresses are absolute 24-bit ROM addresses, may cross bank boundaries, and ignore the active ROMB bank. Each entry stores a u16 sample rate (8000-65535 Hz), codec 1 (IMA ADPCM 4-bit mono), and flags bit 0 = whole-sample loop. The sample-bank CLI prints the matching smptab(bank, offset) snippet."
  },
  {
    "name": "SMP",
    "id": "smp",
    "category": "Sound",
    "opcode": 113,
    "operands": "Opcode 113 \u00b7 3 operands",
    "legacy": false,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "voice",
        "type": "u8"
      },
      {
        "name": "sampleId",
        "type": "u8"
      },
      {
        "name": "volume",
        "type": "u8"
      }
    ],
    "signature": "smp(voice, sampleId, volume)",
    "bscriptForms": [
      "smp(voice, sampleId, volume)"
    ],
    "bssembly": "SMP voice sampleId volume",
    "description": "Starts sample sampleId from the BSMP directory selected by SMPTAB on PCM voice 0-3. volume is 0-255; output gain is the UI volume multiplied by volume/255, sampled at trigger time. Loop comes from the sample entry's loop flag (whole sample, frame 0 to end). Retriggering an active voice fades the old sound out over about 10 ms and starts the new source after the fade. Invalid voices, missing or malformed directories, unknown sample IDs, and decode/context failures are ignored.",
    "note": "SMP uses four dedicated PCM voices (0-3), separate from the five WAVE/SNDC synth channels, and shares the master limiter/output chain. All three operands are byte register operands. The first play decodes the IMA ADPCM payload to an AudioBuffer and caches it by ROM revision; later triggers reuse the buffer. Reset/Execute fades and clears PCM voices and forgets the SMPTAB selection; Stop and popup close also fade active voices. Importing ROM or writing ROM with XPT16 clears the decoded sample cache."
  },
  {
    "name": "SMPSTOP",
    "id": "smpstop",
    "category": "Sound",
    "opcode": 114,
    "operands": "Opcode 114 \u00b7 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "voice",
        "type": "u8"
      }
    ],
    "signature": "smpstop(voice)",
    "bscriptForms": [
      "smpstop(voice)"
    ],
    "bssembly": "SMPSTOP voice",
    "description": "Fades out and clears PCM voice 0-3 over about 10 ms. Invalid voice numbers and idle voices are ignored without creating audio nodes.",
    "note": "voice is a byte register operand. Reset/Execute, Stop, and popup close fade out active PCM voices; Reset/Execute also clears the SMPTAB selection. Synth WAVE/SNDC notes keep their existing behavior."
  },
  {
    "name": "SND",
    "id": "snd",
    "category": "Sound",
    "opcode": 43,
    "operands": "Opcode 43 · 4 operands",
    "legacy": false,
    "argCount": 4,
    "variadic": false,
    "params": [
      {
        "name": "wave",
        "type": "u8"
      },
      {
        "name": "note",
        "type": "u8"
      },
      {
        "name": "octave",
        "type": "u8"
      },
      {
        "name": "duration",
        "type": "u8"
      }
    ],
    "signature": "snd(wave, note, octave, duration)",
    "bscriptForms": [
      "snd(wave, note, octave, duration)"
    ],
    "bssembly": "SND wave note octave duration",
    "description": "Legacy one-wave-per-channel form. It uses the channel whose number equals wave (0-4), assigns that waveform to the channel, and starts the note. duration is in 10 ms steps. Invalid waveforms and a duration of 0 are ignored.",
    "note": "New code should usually prefer WAVE plus SNDC, which lets any waveform play on any channel. SND is kept for compatibility and still works."
  },
  {
    "name": "OUT",
    "id": "out",
    "category": "Output",
    "opcode": 10,
    "operands": "Opcode 10 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "value",
        "type": "u8"
      }
    ],
    "signature": "out(value)",
    "bscriptForms": [
      "out(value)"
    ],
    "bssembly": "OUT value",
    "description": "Writes a byte as a decimal number to the emulator’s Output log. Consecutive identical values across both OUT and OUT16 collapse into one log line with a repeat badge showing the number of additional repeats (two identical writes show 1, three show 2 ). Reset/Execute clears the log and grouping state.",
    "note": ""
  },
  {
    "name": "OUT16",
    "id": "out16",
    "category": "Output",
    "opcode": 59,
    "operands": "Opcode 59 · 1 operand",
    "legacy": false,
    "argCount": 1,
    "variadic": false,
    "params": [
      {
        "name": "value",
        "type": "u16"
      }
    ],
    "signature": "out16(value)",
    "bscriptForms": [
      "out16(value)"
    ],
    "bssembly": "OUT16 value",
    "description": "Writes a 16-bit unsigned value as a decimal number to the emulator’s Output log. Consecutive identical values across both OUT and OUT16 share a repeat badge showing additional repeats; Reset/Execute clears the log.",
    "note": "In Bscript value must be a u16 variable or u16 -suffixed literal."
  },
  {
    "name": "IPT",
    "id": "ipt",
    "category": "Legacy instructions",
    "opcode": 13,
    "operands": "Opcode 13 · 6 operands",
    "legacy": true,
    "argCount": 6,
    "variadic": false,
    "params": [
      {
        "name": "<6",
        "type": "u8"
      },
      {
        "name": "operand",
        "type": "u8"
      },
      {
        "name": "bytes>",
        "type": "u8"
      },
      {
        "name": "(broken",
        "type": "u8"
      },
      {
        "name": "legacy",
        "type": "u8"
      },
      {
        "name": "encoding;",
        "type": "u8"
      }
    ],
    "signature": "ipt(<6, operand, bytes>, (broken, legacy, encoding;)",
    "bscriptForms": [
      "not a supported API (legacy mnemonic; parser still accepts it if called)"
    ],
    "bssembly": "IPT <6 operand bytes> (broken legacy encoding; do not use)",
    "description": "Legacy or broken ROM import kept at opcode 13. Its six operand bytes are decoded with mismatched 16-bit-pair and 8-bit register reads into invalid 24-bit values (one operand is ignored), so executing it can loop for millions of iterations or write out of bounds; it is also not bank-aware.",
    "note": "Do not execute or emit it. Use ROMB and IPT16 for all new ROM code."
  },
  {
    "name": "STR",
    "id": "str",
    "category": "Legacy instructions",
    "opcode": 14,
    "operands": "Opcode 14 · 4-byte legacy encoding (3 operand bytes skipped)",
    "legacy": true,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "str()",
    "bscriptForms": [
      "not a supported API (legacy mnemonic; parser still accepts it if called)"
    ],
    "bssembly": "STR",
    "description": "Deprecated and unusable. Executing this opcode raises a browser alert saying STR is deprecated, then advances 4 bytes without decoding the three operand bytes.",
    "note": "Remove it from new programs. Store bytes in RAM with PUT16 or write text directly with TXT16."
  },
  {
    "name": "GET",
    "id": "get",
    "category": "Legacy instructions",
    "opcode": 15,
    "operands": "Opcode 15 · 4-byte legacy encoding (3 operand bytes skipped)",
    "legacy": true,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "get()",
    "bscriptForms": [
      "not a supported API (legacy mnemonic; parser still accepts it if called)"
    ],
    "bssembly": "GET",
    "description": "Deprecated and unusable. Executing this opcode raises a browser alert saying GET is deprecated, then advances 4 bytes without decoding the three operand bytes.",
    "note": "Use RET16 to read RAM bytes."
  },
  {
    "name": "PUT",
    "id": "put",
    "category": "Legacy instructions",
    "opcode": 17,
    "operands": "Opcode 17 · 3 operands",
    "legacy": true,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "value",
        "type": "u8"
      },
      {
        "name": "high",
        "type": "u8"
      },
      {
        "name": "low",
        "type": "u8"
      }
    ],
    "signature": "put(value, high, low)",
    "bscriptForms": [
      "not a supported API (legacy mnemonic; parser still accepts it if called)"
    ],
    "bssembly": "PUT value high low",
    "description": "Legacy RAM write. With three register-number operands, PUT value high low writes the byte in register value to RAM byte address (register[high] << 8) | register[low]. Unlike PUT16, the address is supplied as two separate byte registers rather than a u16 pair.",
    "note": "It still executes normally and has no deprecation alert, but new code should use PUT16 value address."
  },
  {
    "name": "RET",
    "id": "ret",
    "category": "Legacy instructions",
    "opcode": 18,
    "operands": "Opcode 18 · 3 operands",
    "legacy": true,
    "argCount": 3,
    "variadic": false,
    "params": [
      {
        "name": "high",
        "type": "u8"
      },
      {
        "name": "low",
        "type": "u8"
      },
      {
        "name": "target",
        "type": "u8"
      }
    ],
    "signature": "ret(high, low, target)",
    "bscriptForms": [
      "not a supported API (legacy mnemonic; parser still accepts it if called)"
    ],
    "bssembly": "RET high low target",
    "description": "Legacy RAM read. With three register-number operands, RET high low target reads the RAM byte at address (register[high] << 8) | register[low] into register target. The address is supplied as two separate byte registers, not a u16 pair.",
    "note": "It still executes normally and has no deprecation alert, but new code should use RET16 address target."
  },
  {
    "name": "EXE",
    "id": "exe",
    "category": "Legacy instructions",
    "opcode": 28,
    "operands": "Opcode 28 · 0 operands",
    "legacy": true,
    "argCount": 0,
    "variadic": false,
    "params": [],
    "signature": "exe()",
    "bscriptForms": [
      "not a supported API (legacy mnemonic; parser still accepts it if called)"
    ],
    "bssembly": "EXE",
    "description": "Deprecated placeholder opcode. Executing it raises a browser alert saying EXE is deprecated and does not advance the cursor, so running or stepping repeatedly re-raises the alert during an overclocked execution slice.",
    "note": "Stop or reset instead of continuing over it; it has no supported use in the current VM."
  },
  {
    "name": "TEX",
    "id": "tex",
    "category": "Legacy instructions",
    "opcode": 30,
    "operands": "Opcode 30 · 6 operands",
    "legacy": true,
    "argCount": 6,
    "variadic": false,
    "params": [
      {
        "name": "x",
        "type": "u8"
      },
      {
        "name": "y",
        "type": "u8"
      },
      {
        "name": "width",
        "type": "u8"
      },
      {
        "name": "height",
        "type": "u8"
      },
      {
        "name": "locHigh",
        "type": "u8"
      },
      {
        "name": "locLow",
        "type": "u8"
      }
    ],
    "signature": "tex(x, y, width, height, locHigh, locLow)",
    "bscriptForms": [
      "not a supported API (legacy mnemonic; parser still accepts it if called)"
    ],
    "bssembly": "TEX x y width height locHigh locLow",
    "description": "Legacy texture draw. Operands are six register numbers: TEX x y width height locHigh locLow. The texture bit address is (register[locHigh] << 8) | register[locLow]; 1 bits draw in the current color and 0 bits are transparent. It still executes (no deprecation alert) through an uncached scratch-canvas path and has no zero-size guard.",
    "note": "Use TEX16 for all new texture drawing."
  }
];

export const INSTRUCTIONS = INSTRUCTION_DATA;
export const INSTRUCTION_MAP = (() => {
  const map = new Map();
  for (const entry of INSTRUCTION_DATA) {
    map.set(entry.name.toUpperCase(), entry);
    entry.signature = buildSignatureFor(entry);
    entry.lowerName = entry.name.toLowerCase();
  }
  return map;
})();

function buildSignatureFor(entry) {
  if (entry.name === "LOC") return "loc:name";
  if (entry.variadic) {
    const names = entry.params.map(p => p.name + (p.name.endsWith("...") ? "" : ""));
    return `${entry.name.toLowerCase()}(${names.join(", ")})`;
  }
  return `${entry.name.toLowerCase()}(${entry.params.map(p => p.name).join(", ")})`;
}

export function getInstruction(name) {
  if (!name) return null;
  return INSTRUCTION_MAP.get(String(name).toUpperCase()) || null;
}

export function getInstructionList() {
  return INSTRUCTION_DATA.slice();
}

export function getInstructionCategories() {
  const cats = [];
  for (const entry of INSTRUCTION_DATA) {
    if (!cats.includes(entry.category)) cats.push(entry.category);
  }
  return cats;
}

export function formatInstructionSignature(entry, activeParam = -1) {
  if (!entry) return "";
  if (!entry || entry.name === "LOC") return "loc:name";
  const params = entry.params.map((p, i) => i === activeParam ? { ...p, active: true } : p);
  return `${entry.name.toLowerCase()}(${params.map(p => p.name).join(", ")})`;
}

/* ------------------------------------------------------------------------- *
 * Source positions, lexer, symbols
 * ------------------------------------------------------------------------- */

const tokCache = { source: null, tokens: null, lineStarts: null };

function computeLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function getLineStarts(source) {
  const src = String(source ?? "");
  if (tokCache.source === src && tokCache.lineStarts) return tokCache.lineStarts;
  const starts = computeLineStarts(src);
  if (tokCache.source === src) tokCache.lineStarts = starts;
  return starts;
}

export function offsetToLineColumn(source, offset) {
  const src = String(source ?? "");
  const starts = getLineStarts(src);
  let off = Math.max(0, Math.min(src.length, Number(offset) || 0));
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= off) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: off - starts[lo] + 1, lineStart: starts[lo] };
}

export function lineColumnToOffset(source, line, column) {
  const src = String(source ?? "");
  const starts = getLineStarts(src);
  const ln = Math.max(1, Math.min(starts.length, Math.trunc(Number(line) || 1)));
  const start = starts[ln - 1];
  const next = ln < starts.length ? starts[ln] - 1 : src.length;
  const lineLen = Math.max(0, next - start);
  const col = Math.max(1, Math.trunc(Number(column) || 1));
  return Math.min(next, start + Math.min(lineLen, col - 1));
}

function isDigit(c) { return c >= "0" && c <= "9"; }
function isIdentStart(c) { return (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_"; }
function isIdentChar(c) { return isIdentStart(c) || isDigit(c); }

export function tokenizeSource(source) {
  const src = String(source ?? "");
  if (tokCache.source === src && tokCache.tokens) return tokCache.tokens;
  const tokens = [];
  let i = 0, line = 1, col = 1;
  const len = src.length;
  const advance = (n) => {
    let count = Math.max(0, Math.min(n, len - i));
    for (let k = 0; k < count; k++) {
      if (src.charCodeAt(i) === 10) { line++; col = 1; } else { col++; }
      i++;
    }
  };
  while (i < len) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") { advance(1); continue; }
    const start = i, sl = line, sc = col;
    if (ch === ";") {
      let j = i;
      while (j < len && src[j] !== "\n") j++;
      advance(j - start);
      tokens.push({ type: "comment", value: src.slice(start, i), start, end: i, line: sl, column: sc, endLine: line, endColumn: col });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len && src[j] !== quote && src[j] !== "\n") j++;
      if (j < len && src[j] === quote) j++;
      advance(j - start);
      tokens.push({ type: "string", value: src.slice(start, i), start, end: i, line: sl, column: sc, endLine: line, endColumn: col });
      continue;
    }
    if (isDigit(ch)) {
      let text = null;
      const rest = src.slice(i);
      let m = rest.match(/^0[xX][0-9A-Fa-f]+/);
      if (m) text = m[0];
      if (!text) { m = rest.match(/^\d+[A-Za-z]\d+/); if (m) text = m[0]; }
      if (!text) { m = rest.match(/^\d+/); text = m[0]; }
      let suffix = null;
      if (!/^0[xX]/.test(text)) {
        const sm = text.match(/([A-Za-z]\d+)$/);
        if (sm) suffix = sm[1];
      }
      const numericValue = /^0[xX]/.test(text) ? parseInt(text, 16) : parseInt(text, 10);
      advance(text.length);
      tokens.push({
        type: "number", value: text, text, numericValue,
        suffix, explicitSuffix: suffix,
        start, end: i, line: sl, column: sc, endLine: line, endColumn: col,
      });
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentChar(src[j])) j++;
      advance(j - start);
      tokens.push({ type: "ident", value: src.slice(start, i), start, end: i, line: sl, column: sc, endLine: line, endColumn: col });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "+=" || two === "-=" || two === "*=") {
      advance(2);
      tokens.push({ type: "op", value: two, start, end: i, line: sl, column: sc, endLine: line, endColumn: col });
      continue;
    }
    let kind = "other";
    if ("+-*/=:,(){}".includes(ch)) kind = "punct";
    advance(1);
    tokens.push({ type: kind, value: ch, start, end: i, line: sl, column: sc, endLine: line, endColumn: col });
  }
  tokCache.source = src;
  tokCache.tokens = tokens;
  tokCache.lineStarts = computeLineStarts(src);
  return tokens;
}

function codeTokens(source) {
  return tokenizeSource(source).filter(t => t.type !== "comment");
}

class SourceIndex {
  constructor(source) {
    this.source = String(source ?? "");
    this.tokens = tokenizeSource(this.source).filter(t => t.type !== "comment");
    this.byLine = new Map();
    this.used = new Set();
    for (const tok of this.tokens) {
      if (!this.byLine.has(tok.line)) this.byLine.set(tok.line, []);
      this.byLine.get(tok.line).push(tok);
    }
  }
  take(line, types, predicate, hint = 0) {
    const list = this.byLine.get(line) || [];
    const typeList = Array.isArray(types) ? types : [types];
    let fallback = null;
    for (const tok of list) {
      if (this.used.has(tok)) continue;
      if (tok.start < hint) continue;
      if (!typeList.includes(tok.type)) continue;
      if (!predicate || predicate(tok)) {
        this.used.add(tok);
        return tok;
      }
      if (!fallback) fallback = tok;
    }
    if (fallback) { this.used.add(fallback); return fallback; }
    for (const tok of list) {
      if (this.used.has(tok)) continue;
      if (typeList.includes(tok.type)) { this.used.add(tok); return tok; }
    }
    return null;
  }
  consumeTypeAfter(nameToken) {
    if (!nameToken) return null;
    const list = this.byLine.get(nameToken.line) || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i] !== nameToken) continue;
      if (list[i + 1] && list[i + 1].value === ":" && list[i + 2] && list[i + 2].type === "ident") {
        this.used.add(list[i + 1]);
        this.used.add(list[i + 2]);
        return list[i + 2];
      }
      return null;
    }
    return null;
  }
}

export function collectSymbols(source) {
  const src = String(source ?? "");
  const tokens = tokenizeSource(src).filter(t => t.type !== "comment");
  const variables = [];
  const variablesByName = new Map();
  const declarations = [];
  const labels = [];
  const labelsByLower = new Map();
  const labelRefs = [];
  const skip = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "ident") continue;
    const lower = t.value.toLowerCase();
    if (lower === "var") {
      const nameTok = tokens[i + 1];
      if (nameTok && nameTok.type === "ident") {
        let type = "u8";
        let typeTok = null;
        let declEnd = nameTok.end;
        if (tokens[i + 2] && tokens[i + 2].value === ":" && tokens[i + 3] && tokens[i + 3].type === "ident") {
          typeTok = tokens[i + 3];
          type = typeTok.value;
          declEnd = typeTok.end;
          skip.add(i + 2);
          skip.add(i + 3);
        }
        skip.add(i);
        skip.add(i + 1);
        const decl = {
          name: nameTok.value, type, line: nameTok.line, column: nameTok.column,
          start: nameTok.start, end: nameTok.end, nameStart: nameTok.start, nameEnd: nameTok.end,
          typeStart: typeTok ? typeTok.start : nameTok.end,
          typeEnd: typeTok ? typeTok.end : nameTok.end,
          token: nameTok, typeToken: typeTok,
        };
        declarations.push(decl);
        if (!variablesByName.has(decl.name)) {
          const entry = {
            name: decl.name, type, line: decl.line, column: decl.column,
            start: decl.start, end: decl.end, declarations: [], occurrences: [],
          };
          variables.push(entry);
          variablesByName.set(decl.name, entry);
        }
        variablesByName.get(decl.name).declarations.push(decl);
        continue;
      }
    }
    if (lower === "loc" || lower === "to") {
      if (tokens[i + 1] && tokens[i + 1].value === ":" && tokens[i + 2] &&
          (tokens[i + 2].type === "ident" || tokens[i + 2].type === "number")) {
        const nameTok = tokens[i + 2];
        skip.add(i); skip.add(i + 1); skip.add(i + 2);
        if (lower === "loc") {
          const def = {
            name: nameTok.value, line: nameTok.line, column: nameTok.column,
            start: nameTok.start, end: nameTok.end, token: nameTok,
            lineColumn: { line: nameTok.line, column: nameTok.column },
          };
          labels.push(def);
          const key = def.name.toLowerCase();
          if (!labelsByLower.has(key)) labelsByLower.set(key, []);
          labelsByLower.get(key).push(def);
        } else {
          labelRefs.push({
            name: nameTok.value, line: nameTok.line, column: nameTok.column,
            start: nameTok.start, end: nameTok.end, token: nameTok,
            directiveToken: t, nameStart: nameTok.start, nameEnd: nameTok.end,
          });
        }
        i += 2;
        continue;
      }
    }
    if (tokens[i + 1] && tokens[i + 1].value === "(") {
      // Function call names are not variable references.
      skip.add(i);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "ident") continue;
    if (skip.has(i)) continue;
    if (t.value.toLowerCase() === "var") continue;
    const entry = variablesByName.get(t.value);
    if (entry) entry.occurrences.push({
      name: t.value, line: t.line, column: t.column,
      start: t.start, end: t.end, token: t,
    });
  }

  return {
    tokens, variables, variablesByName, declarations, labels, labelsByLower, labelRefs,
    functions: metadataFunctionTokens(tokens),
  };
}

function metadataFunctionTokens(tokens) {
  const calls = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "ident") continue;
    if (tokens[i + 1] && tokens[i + 1].value === "(") {
      calls.push({
        name: t.value, lower: t.value.toLowerCase(), line: t.line, column: t.column,
        start: t.start, end: t.end, token: t,
      });
    }
  }
  return calls;
}

export function findTokenAt(source, offset) {
  const tokens = tokenizeSource(source);
  let best = null;
  for (const tok of tokens) {
    if (tok.type === "comment" || tok.type === "string") continue;
    if (tok.start <= offset && offset < tok.end) {
      if (!best || tok.end - tok.start < best.end - best.start) best = tok;
    }
  }
  if (!best) {
    // Caret immediately after a word: resolve to the word before it.
    for (const tok of tokens) {
      if (tok.type !== "ident" && tok.type !== "number") continue;
      if (tok.end === offset) return tok;
    }
  }
  return best;
}

export function getWordAt(source, offset) {
  const tokens = tokenizeSource(source);
  for (const tok of tokens) {
    if (tok.type === "comment" || tok.type === "string") continue;
    if ((tok.type === "ident" || tok.type === "number") && tok.start <= offset && offset <= tok.end) {
      return { text: tok.value, start: tok.start, end: tok.end, token: tok };
    }
  }
  return null;
}

/* ------------------------------------------------------------------------- *
 * Compiler error mapping
 * ------------------------------------------------------------------------- */

export function mapCompilerErrorToLocation(source, message) {
  const src = String(source ?? "");
  const msg = String(message ?? "");
  const lines = src.split("\n");
  const lineMatch = msg.match(/(?:at\s+)?line\s+(\d+)/i);
  let line = lineMatch ? Math.max(1, Math.min(lines.length || 1, parseInt(lineMatch[1], 10))) : 0;
  let column = 1, length = 1;
  if (lineMatch) {
    // The live compiler feeds the raw source to the original Tokenizer, whose
    // whitespace handling can under-count lines. Re-parse the normalized copy
    // to recover the real source line for the reported error.
    try {
      const reparsed = parseSource(src);
      if (!reparsed.ok && reparsed.error && reparsed.error.message) {
        const lm = reparsed.error.message.match(/(?:at\s+)?line\s+(\d+)/i);
        if (lm) {
          const fixed = parseInt(lm[1], 10);
          if (Number.isFinite(fixed) && fixed >= 1) line = Math.min(lines.length || 1, fixed);
        }
      }
    } catch (_) { /* best effort */ }
  }

  const findLineOf = (predicate) => {
    for (let i = 0; i < lines.length; i++) if (predicate(lines[i], i)) return i + 1;
    return 0;
  };

  if (!line) {
    const typeMatch = msg.match(/Unknown variable type\s+"([^"]+)"/i);
    if (typeMatch) {
      const wanted = typeMatch[1];
      line = findLineOf(l => new RegExp(":\\s*" + wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(l));
      if (!line) line = 1;
    } else if (/No registries remaining/i.test(msg)) {
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].trim()) { line = i + 1; break; }
      }
      if (!line) line = 1;
    } else if (/Unexpected end of input|Cannot read properties of null/i.test(msg)) {
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].trim()) { line = i + 1; break; }
      }
      if (!line) line = 1;
    } else {
      line = 1;
    }
  }

  const text = lines[line - 1] || "";
  const firstNonSpace = Math.max(0, text.search(/\S/));

  const lineCode = text.replace(/;.*$/, "");
  const wrongArgs = msg.match(/Wrong number of arguments for function\s+(\w+)/i);
  if (wrongArgs) {
    const fn = wrongArgs[1];
    const re = new RegExp("\\b" + fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\(", "i");
    const m = lineCode.match(re);
    if (m) { column = m.index + 1; length = fn.length; return { line, column, length }; }
  }
  const expectedU16 = msg.match(/Expected a u16 variable for argument\s+(\d+)\s+of\s+(\w+)/i);
  if (expectedU16) {
    const argIdx = Math.max(0, parseInt(expectedU16[1], 10) - 1);
    const fn = expectedU16[2];
    const re = new RegExp("\\b" + fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\(([^)]*)", "i");
    const m = lineCode.match(re);
    if (m) {
      const nameIdx = m.index;
      column = nameIdx + 1; length = fn.length;
      const argsText = m[1];
      let depth = 0, argStart = 0, idx = 0;
      const parts = [];
      for (let i = 0; i < argsText.length; i++) {
        const c = argsText[i];
        if (c === "(") depth++;
        else if (c === ")") depth--;
        else if (c === "," && depth === 0) {
          parts.push({ start: argStart, end: i });
          argStart = i + 1;
        }
      }
      parts.push({ start: argStart, end: argsText.length });
      const part = parts[Math.min(argIdx, parts.length - 1)];
      if (part) {
        const base = lineCode.indexOf("(", nameIdx) + 1 + part.start;
        const raw = argsText.slice(part.start, part.end);
        const lead = raw.length - raw.trimStart().length;
        column = base + lead + 1;
        const wordMatch = raw.trim().match(/^[A-Za-z_]\w*/);
        length = wordMatch ? wordMatch[0].length : Math.max(1, raw.trim().length);
      }
      return { line, column, length };
    }
  }
  const tokenMatch = msg.match(/Unexpected token\s+(\S+?),\s+expected\s+(\S+?)(?:\s+at\s+line|$)/i);
  if (tokenMatch) {
    const tokenType = tokenMatch[1].replace(/,$/, "");
    const lineTokens = tokenizeSource(lineCode);
    const map = {
      ID: t => t.type === "ident",
      VAR: t => t.type === "ident" && t.value.toLowerCase() === "var",
      NUMBER: t => t.type === "number",
      NUMBERTYPE: t => t.type === "number" && !!t.suffix,
      STRING: t => t.type === "string",
      "=": t => t.value === "=",
      ":": t => t.value === ":",
      "(": t => t.value === "(",
      ")": t => t.value === ")",
      ",": t => t.value === ",",
      ";": t => t.value === ";",
      "{": t => t.value === "{",
      "}": t => t.value === "}",
    };
    const pred = map[tokenType] || (t => t.value === tokenType);
    const tok = lineTokens.find(pred);
    if (tok) { return { line, column: tok.column, length: Math.max(1, tok.end - tok.start) }; }
  }
  if (/Unknown variable type/i.test(msg)) {
    const typeMatch = msg.match(/Unknown variable type\s+"([^"]+)"/i);
    if (typeMatch) {
      const re = new RegExp(":\\s*" + typeMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i");
      const m = lineCode.match(re);
      if (m) return { line, column: m.index + 1 + m[0].indexOf(typeMatch[1]) + 1, length: typeMatch[1].length };
    }
  }
  if (/No registries remaining/i.test(msg) || /Unexpected end of input/i.test(msg) || /Cannot read properties of null/i.test(msg)) {
    const trimmed = lineCode.replace(/\s+$/, "");
    return { line, column: Math.max(1, trimmed.length), length: 1 };
  }
  if (/Number too big/i.test(msg)) {
    const tok = tokenizeSource(lineCode).find(t => t.type === "number");
    if (tok) return { line, column: tok.column, length: tok.end - tok.start };
  }
  column = firstNonSpace >= 0 ? firstNonSpace + 1 : 1;
  return { line, column, length };
}

/* ------------------------------------------------------------------------- *
 * Source preprocessing / parsing
 * ------------------------------------------------------------------------- */

const HEX_RE = /(?<=^|\s|\n|\(|,)0x(([0-9A-Z]{1,2})+)(?=$|\s|\n|\)|,)/ig;

function convertHexLiterals(code) {
  return code.replace(HEX_RE, (match, p1) => {
    let res = "";
    for (const str of p1.match(/.{1,4}/gi) || []) res += parseInt(str, 16) + " ";
    return res.slice(0, -1);
  });
}

export function preprocessForCompiler(source) {
  const original = String(source ?? "");
  const stripped = original.replace(/;.*?$/gm, "");
  const leadingMatch = stripped.match(/^\n*/);
  const leadingLines = leadingMatch ? leadingMatch[0].length : 0;
  let code = stripped.replace(/^\n+/, "").replace(/\n+$/, "");
  code = convertHexLiterals(code);
  return { code, leadingLines, original };
}

function normalizeForParser(source) {
  let code = String(source ?? "").replace(/\r\n?/g, "\n");
  code = code.replace(/;.*?$/gm, "");
  code = convertHexLiterals(code);
  // The original Tokenizer only counts a line when a newline is reached with
  // the cursor directly on it; whitespace runs that swallow a newline (for
  // example trailing spaces or indented comment-only lines) are skipped.
  // Stripping trailing horizontal whitespace makes Parser line numbers match
  // the real source lines without changing the parsed program.
  return code.split("\n").map(line => line.replace(/[ \t]+$/, "")).join("\n");
}

export function parseSource(source) {
  ensureParserArgs();
  const code = normalizeForParser(source);
  try {
    const parser = new Parser();
    const ast = parser.parse(code);
    return { ok: true, ast, error: null };
  } catch (error) {
    return { ok: false, ast: null, error };
  }
}

/* ------------------------------------------------------------------------- *
 * Static analyzer / diagnostics
 * ------------------------------------------------------------------------- */

function diag(code, severity, message, line, column, length = 1, extra = {}) {
  return {
    code, severity, message,
    line: Math.max(1, Math.trunc(line) || 1),
    column: Math.max(1, Math.trunc(column) || 1),
    length: Math.max(1, Math.trunc(length) || 1),
    ...extra,
  };
}

function dedupeDiagnostics(list) {
  const seen = new Set();
  const out = [];
  for (const d of list) {
    const key = [d.severity, d.code, d.line, d.column, d.message].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  out.sort((a, b) => a.line - b.line || a.column - b.column || (a.severity === "error" ? -1 : 1));
  return out;
}

export function analyzeSource(source) {
  const src = String(source ?? "");
  const symbols = collectSymbols(src);
  const diagnostics = [];
  const declaredMap = new Map();
  for (const decl of symbols.declarations) {
    if (!declaredMap.has(decl.name)) declaredMap.set(decl.name, { type: decl.type, line: decl.line, column: decl.column });
  }
  const firstDeclLine = new Map();
  for (const decl of symbols.declarations) {
    if (!firstDeclLine.has(decl.name)) {
      firstDeclLine.set(decl.name, decl.line);
      if (decl.type !== "u8" && decl.type !== "u16") {
        diagnostics.push(diag(
          "unknown-type", "error",
          `Unknown variable type '${decl.type}' for '${decl.name}' (expected u8 or u16)`,
          decl.line, decl.column, Math.max(1, decl.name.length), { source: "analyzer" }
        ));
      }
    } else {
      const first = firstDeclLine.get(decl.name);
      diagnostics.push(diag(
        "duplicate-declaration", "warning",
        `Duplicate declaration of '${decl.name}' (first declared at line ${first})`,
        decl.line, decl.column, Math.max(1, decl.name.length), { source: "analyzer" }
      ));
    }
  }
  const firstType = new Map();
  for (const decl of symbols.declarations) {
    if (!firstType.has(decl.name)) firstType.set(decl.name, decl.type);
  }

  for (const [key, defs] of symbols.labelsByLower) {
    for (let i = 1; i < defs.length; i++) {
      diagnostics.push(diag(
        "duplicate-label", "warning",
        `Duplicate label '${defs[i].name}' (first defined at line ${defs[0].line})`,
        defs[i].line, defs[i].column, Math.max(1, defs[i].end - defs[i].start), { source: "analyzer" }
      ));
    }
  }
  for (const ref of symbols.labelRefs) {
    if (!symbols.labelsByLower.has(ref.name.toLowerCase())) {
      diagnostics.push(diag(
        "undefined-label", "warning",
        `Undefined label '${ref.name}' (define it with loc:${ref.name})`,
        ref.line, ref.column, Math.max(1, ref.end - ref.start), { source: "analyzer" }
      ));
    }
  }

  const parsed = parseSource(src);
  if (!parsed.ok) {
    const msg = parsed.error && parsed.error.message ? parsed.error.message : String(parsed.error);
    const loc = mapCompilerErrorToLocation(src, msg);
    const code = /Wrong number of arguments/i.test(msg) ? "wrong-argument-count" : "syntax-error";
    diagnostics.push(diag(
      code, "error", msg,
      loc.line, loc.column, loc.length, { source: "analyzer", parseError: true }
    ));
    return { diagnostics: dedupeDiagnostics(diagnostics), symbols, ast: null, parseOk: false, error: msg };
  }

  const index = new SourceIndex(src);
  const ctx = {
    diagnostics, declaredMap, firstType, index, src,
  };

  const addWarning = (code, message, token, fallbackLine, fallbackLength = 1) => {
    const line = token ? token.line : fallbackLine;
    const column = token ? token.column : 1;
    const length = token ? Math.max(1, token.end - token.start) : fallbackLength;
    diagnostics.push(diag(code, "warning", message, line, column, length, { source: "analyzer" }));
  };

  const tokenForIdent = (node, name) => {
    return index.take(node.line, "ident", t => t.value === name) ||
      index.take(node.line, "ident", t => t.value.toLowerCase() === String(name).toLowerCase());
  };

  const checkLiteral = (node, expected, mode, opts = {}) => {
    const tok = index.take(node.line, "number", t =>
      t.numericValue === Math.abs(node.value) || t.value === String(node.value) ||
      (node.value < 0 && t.numericValue === -node.value)
    );
    const explicitSuffix = tok ? tok.suffix : null;
    const value = node.value;
    const line = node.line;
    const column = tok ? tok.column : 1;
    const length = tok ? Math.max(1, tok.end - tok.start) : 1;
    const push = (code, sev, msg) => diagnostics.push(diag(code, sev, msg, line, column, length, { source: "analyzer" }));
    if (explicitSuffix && explicitSuffix !== "u8" && explicitSuffix !== "u16") {
      push("unknown-suffix", "error", `Unknown numeric suffix '${explicitSuffix}' (expected u8 or u16)`);
    }
    const where = opts.describe ? ` for ${opts.describe}` : "";
    if (value < 0) {
      if (expected === "u16") push("negative-literal", "warning", `Negative literal ${value} in u16 context; use two's-complement form such as ${(value >>> 0) & 0xffff}u16`);
      else push("negative-literal", "warning", `Negative literal ${value} in u8 context; use a two's-complement value 0-255`);
    }
    if (expected === "u16") {
      if (value > 65535) push("overflow-literal", "warning", `Literal ${value} exceeds u16 range (0-65535)${where}`);
      if (explicitSuffix === "u8") {
        push("suffix-mismatch", "warning", `Literal suffix 'u8' does not match u16 context${where}`);
      } else if (!explicitSuffix && !opts.forceLiteralU16 && mode === "arg") {
        push("u16-suffix", "warning", `u16 operand expects a u16 variable or a u16-suffixed literal${where}`);
      }
    } else if (expected === "u8") {
      if (value > 255) push("overflow-literal", "warning", `Literal ${value} exceeds u8 range (0-255)${where}`);
      if (explicitSuffix === "u16") {
        if (mode === "target") push("suffix-mismatch", "warning", `Literal suffix 'u16' is ignored for u8 target${where}`);
        else push("suffix-mismatch", "warning", `Literal suffix 'u16' does not match u8 context${where}`);
      }
    } else if (expected === "any" || !expected) {
      if (value > 65535) push("overflow-literal", "warning", `Literal ${value} exceeds 16-bit range (0-65535)`);
      else if (value > 255 && explicitSuffix !== "u16") push("overflow-literal", "warning", `Literal ${value} exceeds u8 range (0-255)`);
    }
    if (mode === "target" && expected === "u16" && explicitSuffix === "u8") {
      // already reported above as suffix-mismatch in u16 branch? explicitSuffix === 'u8' handled.
    }
    return {
      kind: "literal", type: explicitSuffix || node.varType || "u8",
      value, explicitSuffix, token: tok, line, node,
    };
  };

  const checkIdentifier = (node, expected, opts = {}) => {
    const tok = tokenForIdent(node, node.value);
    const entry = declaredMap.get(node.value);
    if (!entry) {
      addWarning(
        "undeclared-variable",
        `Undeclared variable '${node.value}' (the compiler auto-allocates it as u8)`,
        tok, node.line, Math.max(1, node.value.length)
      );
    }
    if (entry && expected === "u8" && entry.type === "u16") {
      addWarning(
        "type-mismatch",
        `Expected u8 operand${opts.describe ? " for " + opts.describe : ""}, got u16 variable '${node.value}'`,
        tok, node.line, Math.max(1, node.value.length)
      );
    } else if (entry && expected === "u16" && entry.type === "u8") {
      addWarning(
        "type-mismatch",
        `Expected u16 operand${opts.describe ? " for " + opts.describe : ""}, got u8 variable '${node.value}'`,
        tok, node.line, Math.max(1, node.value.length)
      );
    } else if (entry && expected === "u16" && entry.type !== "u16" && entry.type !== "u8") {
      addWarning("type-mismatch", `Expected u16 operand, got '${entry.type}' variable '${node.value}'`, tok, node.line, Math.max(1, node.value.length));
    }
    return {
      kind: "identifier", name: node.value,
      type: entry ? entry.type : null,
      declared: !!entry, token: tok, line: node.line, node,
    };
  };

  const checkExpr = (node, expected = "any", opts = {}) => {
    if (!node) return { kind: "unknown", type: null };
    switch (node.type) {
      case "Expression":
        return checkExpr(node.value, expected, opts);
      case "NumericLiteral":
        return checkLiteral(node, expected, opts.mode || "expr", opts);
      case "Identifier":
        return checkIdentifier(node, expected, opts);
      case "BinaryExpression": {
        checkExpr(node.left, "u8", { ...opts, mode: "expr", describe: undefined });
        checkExpr(node.right, "u8", { ...opts, mode: "expr", describe: undefined });
        if (expected === "u16") {
          const line = (node.left && node.left.line) || (node.right && node.right.line) || 1;
          let tok = index.take(line, "ident", () => true);
          diagnostics.push(diag(
            "binary-expr-u16", "warning",
            `8-bit expression result cannot be used as a u16 operand${opts.targetName ? " for '" + opts.targetName + "'" : ""}; use an explicit 16-bit instruction`,
            line, tok ? tok.column : 1, 1, { source: "analyzer" }
          ));
        }
        return { kind: "binary", type: "u8", line: (node.left && node.left.line) || 1, node };
      }
      case "StringLiteral": {
        index.take(node.line, "string");
        return { kind: "string", type: null, line: node.line, node };
      }
      case "Location": {
        const leftTok = node.left && node.left.type === "Identifier" ? index.take(node.left.line, "ident", t => t.value === node.left.value) : null;
        if (node.right && node.right.type === "Identifier") {
          index.take(node.right.line || node.line, "ident", t => t.value === node.right.value);
        } else if (node.right && node.right.type === "NumericLiteral") {
          index.take(node.right.line || node.line, "number");
        }
        const left = node.left && node.left.value ? String(node.left.value).toLowerCase() : "";
        if (expected === "label" && left !== "to") {
          addWarning("expected-label", `Expected a label reference such as to:name`, leftTok, node.line, left ? left.length : 1);
        } else if ((expected === "u8" || expected === "u16") && (left === "loc" || left === "to")) {
          addWarning("unexpected-location", `Label syntax cannot be used as a ${expected} value`, leftTok, node.line, left ? left.length : 1);
        }
        return { kind: "label", type: "label", left, name: node.right && node.right.value, token: leftTok, line: node.line, node };
      }
      case "FunctionCall": {
        const nameTok = index.take(node.line, "ident", t => t.value.toLowerCase() === String(node.name).toLowerCase());
        const meta = getInstruction(node.name);
        if (!meta) {
          addWarning("unknown-function", `Unknown function '${node.name}'`, nameTok, node.line, Math.max(1, String(node.name).length));
        } else if (meta.name !== "LOC") {
          if (meta.variadic) {
            if (node.args.length < meta.argCount) {
              addWarning("wrong-argument-count", `Function ${meta.name} expects at least ${meta.argCount} arguments, got ${node.args.length}`, nameTok, node.line, Math.max(1, String(node.name).length));
            }
          } else if (node.args.length !== meta.argCount) {
            addWarning("wrong-argument-count", `Function ${meta.name} expects ${meta.argCount} argument${meta.argCount === 1 ? "" : "s"}, got ${node.args.length}`, nameTok, node.line, Math.max(1, String(node.name).length));
          }
        }
        const forced = meta ? (COMPILER_FORCED_U16[meta.name] || []) : [];
        node.args.forEach((arg, i) => {
          let expected = "u8";
          let paramName = null;
          if (meta && meta.params.length) {
            const p = meta.params[Math.min(i, meta.params.length - 1)];
            if (p) { expected = p.type || "u8"; paramName = p.name; }
          }
          if (meta && meta.name === "BMP" && i < 2) expected = "u8";
          if (expected === "label") {
            checkExpr(arg, "label", { mode: "label", describe: paramName });
          } else if (expected === "u16" || expected === "u8") {
            checkExpr(arg, expected, {
              mode: "arg",
              forceLiteralU16: forced.includes(i),
              describe: `argument ${i + 1}${paramName ? " (" + paramName + ")" : ""}${meta ? " of " + meta.name : ""}`,
            });
          } else {
            checkExpr(arg, "any", { mode: "arg" });
          }
        });
        return { kind: "call", type: null, name: node.name, meta, line: node.line, node };
      }
      case "Bssembly":
        return { kind: "bssembly", type: null, line: node.line, node };
      default:
        return { kind: "unknown", type: null, line: node.line, node };
    }
  };

  const checkTargetRight = (right, targetType, targetName) => {
    if (!right) return;
    const expected = targetType === "u16" ? "u16" : (targetType === "u8" ? "u8" : "any");
    checkExpr(right, expected, {
      mode: "target", expectedType: targetType, targetName,
      forceLiteralU16: true,
      describe: `${expected} variable '${targetName}'`,
    });
  };

  const visitStatementNode = (node, top = true) => {
    if (!node) return;
    if (node.type === "Statement") {
      visitStatementNode(node.expression, top);
      return;
    }
    if (node.type === "Expression") {
      visitStatementNode(node.value, top);
      return;
    }
    switch (node.type) {
      case "VariableAssignment": {
        const name = node.left ? node.left.value : "";
        const nameTok = tokenForIdent({ line: node.line }, name);
        index.consumeTypeAfter(nameTok);
        const type = firstType.get(name) || node.varType || "u8";
        // Ensure declared warning if symbol scanner somehow missed it.
        if (node.right) {
          checkExpr(node.right, type === "u16" ? "u16" : (type === "u8" ? "u8" : "any"), {
            mode: "target",
            expectedType: type,
            targetName: name,
            forceLiteralU16: true,
            describe: `${type} variable '${name}'`,
          });
        }
        break;
      }
      case "Assignment": {
        const name = node.left ? node.left.value : "";
        const nameTok = tokenForIdent({ line: node.line }, name);
        if (!declaredMap.has(name)) {
          addWarning("undeclared-variable", `Assignment to undeclared variable '${name}' (the compiler auto-allocates it as u8)`, nameTok, node.line, Math.max(1, name.length));
        }
        const entry = declaredMap.get(name);
        const type = entry ? entry.type : "u8";
        if (node.right) {
          checkExpr(node.right, type === "u16" ? "u16" : "u8", {
            mode: "target",
            expectedType: type,
            targetName: name,
            forceLiteralU16: true,
            describe: `${type} variable '${name}'`,
          });
        }
        break;
      }
      case "BinaryAssignment": {
        const name = node.left ? node.left.value : "";
        const nameTok = tokenForIdent({ line: node.line }, name);
        if (!declaredMap.has(name)) {
          addWarning("undeclared-variable", `Assignment to undeclared variable '${name}' (the compiler auto-allocates it as u8)`, nameTok, node.line, Math.max(1, name.length));
        }
        const entry = declaredMap.get(name);
        const type = entry ? entry.type : "u8";
        if (type === "u16") {
          addWarning("compound-u16", `Compound assignment '${node.operator}' on u16 variable '${name}' uses an 8-bit operation; use add16/sub16/mlt16 explicitly`, nameTok, node.line, Math.max(1, name.length));
        }
        if (node.right) {
          checkExpr(node.right, type === "u16" ? "u16" : "u8", {
            mode: "target", expectedType: type, targetName: name,
            forceLiteralU16: true,
            describe: `${type} variable '${name}'`,
          });
        }
        break;
      }
      case "FunctionCall":
      case "Location":
      case "NumericLiteral":
      case "Identifier":
      case "Bssembly":
      case "BinaryExpression":
        checkExpr(node, "any", { mode: "expr" });
        break;
      default:
        break;
    }
  };

  if (parsed.ast && Array.isArray(parsed.ast.body)) {
    for (const stmt of parsed.ast.body) visitStatementNode(stmt, true);
  }

  return {
    diagnostics: dedupeDiagnostics(diagnostics),
    symbols,
    ast: parsed.ast,
    parseOk: true,
  };
}

/* ------------------------------------------------------------------------- *
 * Context, autocomplete, signature help, go-to-definition, inline help
 * ------------------------------------------------------------------------- */

function isInsideStringOrComment(source, offset) {
  for (const tok of tokenizeSource(source)) {
    if (tok.type !== "string" && tok.type !== "comment") continue;
    if (tok.start <= offset && offset <= tok.end) return tok;
  }
  return null;
}

export function getCompletionContext(source, offset) {
  const src = String(source ?? "");
  const off = Math.max(0, Math.min(src.length, Number(offset) || 0));
  const inside = isInsideStringOrComment(src, off);
  if (inside) return { kind: "none", prefix: "", start: off, end: off, replaceStart: off, replaceEnd: off, inside };
  let start = off;
  while (start > 0 && isIdentChar(src[start - 1])) start--;
  let end = off;
  while (end < src.length && isIdentChar(src[end])) end++;
  const prefix = src.slice(start, off);
  const tokens = codeTokens(src);
  // Determine the token immediately before the prefix (ignoring any partial word).
  const before = tokens.filter(t => t.end <= start);
  let labelContext = false;
  if (before.length >= 2 && before[before.length - 1].value === ":" && before[before.length - 2].type === "ident") {
    const kw = before[before.length - 2].value.toLowerCase();
    if (kw === "to" || kw === "loc") labelContext = true;
  }
  return {
    kind: labelContext ? "label" : "identifier",
    prefix, start, end, replaceStart: start, replaceEnd: off,
    nextChar: src[off] || "",
    tokens,
  };
}

export function getCompletions(source, offset) {
  const src = String(source ?? "");
  const off = Math.max(0, Math.min(src.length, Number(offset) || 0));
  const ctx = getCompletionContext(src, off);
  if (ctx.kind === "none") return [];
  const symbols = collectSymbols(src);
  const prefix = ctx.prefix || "";
  const lowerPrefix = prefix.toLowerCase();
  const items = [];
  const seen = new Set();
  const score = (label) => {
    if (!prefix) return 3;
    const l = String(label).toLowerCase();
    if (l === lowerPrefix) return 0;
    if (l.startsWith(lowerPrefix)) return 1;
    if (l.includes(lowerPrefix)) return 2;
    return -1;
  };
  const push = (item, rank) => {
    const s = score(item.label);
    if (s < 0) return;
    const key = item.kind + "|" + item.label;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ ...item, score: s, rank, replaceStart: ctx.replaceStart, replaceEnd: ctx.replaceEnd });
  };
  if (ctx.kind === "label") {
    for (const label of symbols.labels) {
      push({
        label: label.name, kind: "label",
        detail: `label · line ${label.line}`,
        description: `Label defined at line ${label.line}`,
        insertText: label.name, cursorOffset: label.name.length,
      }, 0);
    }
  } else {
    for (const meta of INSTRUCTION_DATA) {
      if (meta.name === "LOC") {
        push({
          label: "loc", kind: "directive",
          detail: "Label definition",
          description: meta.description,
          signature: "loc:name",
          insertText: "loc:", cursorOffset: 4,
          template: "loc:name", instruction: meta,
        }, 0);
        continue;
      }
      push({
        label: meta.lowerName, kind: "function",
        detail: `${meta.category}${meta.opcode !== null && meta.opcode !== undefined ? " · opcode " + meta.opcode : ""}${meta.legacy ? " · legacy" : ""}`,
        description: meta.description,
        signature: meta.signature,
        insertText: `${meta.lowerName}()`,
        cursorOffset: meta.lowerName.length + (meta.argCount > 0 ? 1 : 2),
        template: meta.signature,
        instruction: meta,
      }, 0);
    }
    for (const v of symbols.variables) {
      push({
        label: v.name, kind: "variable",
        detail: `${v.type} · line ${v.line}`,
        description: `Declared as ${v.type} on line ${v.line}`,
        signature: `${v.type} ${v.name}`,
        insertText: v.name, cursorOffset: v.name.length,
      }, 1);
    }
    push({
      label: "var", kind: "keyword",
      detail: "Variable declaration",
      description: "Declares a variable: var name = value or var name:u16 = valueu16",
      signature: "var name = value",
      insertText: "var ", cursorOffset: 4,
    }, 2);
  }
  items.sort((a, b) =>
    a.score - b.score || a.rank - b.rank ||
    a.label.length - b.label.length ||
    a.label.localeCompare(b.label)
  );
  return items;
}

export function getSignatureHelp(source, offset) {
  const src = String(source ?? "");
  const off = Math.max(0, Math.min(src.length, Number(offset) || 0));
  if (isInsideStringOrComment(src, off)) return null;
  const tokens = codeTokens(src);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.start >= off) break;
    if (t.value === "(") stack.push(i);
    else if (t.value === ")") stack.pop();
  }
  while (stack.length) {
    const parenIdx = stack.pop();
    const prev = tokens[parenIdx - 1];
    if (!prev || prev.type !== "ident") continue;
    const lower = prev.value.toLowerCase();
    if (lower === "var") continue;
    const meta = getInstruction(prev.value);
    if (!meta && ["loc", "to"].includes(lower)) continue;
    // Count top-level commas between this paren and the caret.
    let commas = 0, depth = 0;
    for (let i = parenIdx + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.start >= off) break;
      if (t.value === "(") depth++;
      else if (t.value === ")") depth--;
      else if (t.value === "," && depth === 0) commas++;
    }
    const activeParam = commas;
    let activeParamSpec = null;
    if (meta) {
      if (meta.params.length) {
        if (activeParam < meta.params.length) activeParamSpec = meta.params[activeParam];
        else if (meta.variadic) {
          activeParamSpec = meta.params[meta.params.length - 1];
          if (activeParamSpec && !activeParamSpec.name.endsWith("...")) {
            activeParamSpec = { ...activeParamSpec, name: activeParamSpec.name + "..." };
          }
        }
      }
    }
    return {
      functionName: prev.value,
      name: meta ? meta.name : prev.value.toUpperCase(),
      instruction: meta,
      signature: meta ? meta.signature : `${prev.value}(...)`,
      description: meta ? meta.description : `Unknown function '${prev.value}'.`,
      params: meta ? meta.params : [],
      activeParam,
      activeParamSpec,
      paramLabel: activeParamSpec ? activeParamSpec.name : null,
      callStart: prev.start,
      parenStart: tokens[parenIdx].start,
      replaceStart: parenIdx,
    };
  }
  return null;
}

export function getGoToDefinition(source, offset) {
  const src = String(source ?? "");
  const off = Math.max(0, Math.min(src.length, Number(offset) || 0));
  const tokens = codeTokens(src);
  const symbols = collectSymbols(src);
  let tok = findTokenAt(src, off);
  // If caret is on the 'to' or 'loc' keyword followed by ':name', follow the label.
  let indexInTokens = tok ? tokens.indexOf(tok) : -1;
  if (tok && tok.type === "ident" && ["to", "loc"].includes(tok.value.toLowerCase())) {
    const next = tokens[indexInTokens + 1];
    const after = tokens[indexInTokens + 2];
    if (next && next.value === ":" && after) {
      tok = after;
      indexInTokens += 2;
    }
  }
  if (!tok || (tok.type !== "ident" && tok.type !== "number")) {
    return { found: false, kind: "none", name: "", message: "No identifier under the caret" };
  }
  const name = tok.value;
  const prev = indexInTokens > 0 ? tokens[indexInTokens - 1] : null;
  const prev2 = indexInTokens > 1 ? tokens[indexInTokens - 2] : null;
  // Label reference or definition?
  if (prev && prev.value === ":" && prev2 && prev2.type === "ident" && ["to", "loc"].includes(prev2.value.toLowerCase())) {
    const lower = name.toLowerCase();
    const defs = symbols.labelsByLower.get(lower) || [];
    if (defs.length) {
      const def = defs[0];
      return {
        found: true, kind: "label", name: def.name,
        line: def.line, column: def.column,
        start: def.start, end: def.end,
        nameStart: def.start, nameEnd: def.end,
        message: `label '${def.name}' at line ${def.line}`,
      };
    }
    return {
      found: false, kind: "label", name,
      message: `No definition found for label '${name}'`,
    };
  }
  // Function call / built-in?
  const next = indexInTokens + 1 < tokens.length ? tokens[indexInTokens + 1] : null;
  const isCall = tok.type === "ident" && next && next.value === "(";
  const meta = tok.type === "ident" ? getInstruction(name) : null;
  const varEntry = symbols.variablesByName.get(name);
  if (varEntry) {
    const def = varEntry.declarations[0] || { line: varEntry.line, column: varEntry.column, start: varEntry.start, end: varEntry.end };
    return {
      found: true, kind: "variable", name,
      line: def.line, column: def.column,
      start: def.start, end: def.end,
      nameStart: def.start, nameEnd: def.end,
      type: varEntry.type,
      message: `variable '${name}' (${varEntry.type}) declared at line ${def.line}`,
    };
  }
  if (isCall || (meta && !varEntry)) {
    if (meta) {
      return {
        found: false, kind: "function", name: meta.name,
        instruction: meta,
        line: tok.line, column: tok.column,
        message: `Built-in function ${meta.name} — see inline help for documentation`,
      };
    }
    return {
      found: false, kind: "function", name,
      message: `Unknown function '${name}'`,
    };
  }
  return {
    found: false, kind: "identifier", name,
    line: tok.line, column: tok.column,
    message: `No definition found for '${name}'`,
  };
}

export function getInlineHelp(source, offset) {
  const src = String(source ?? "");
  const off = Math.max(0, Math.min(src.length, Number(offset) || 0));
  const tok = findTokenAt(src, off);
  if (!tok) return null;
  const symbols = collectSymbols(src);
  if (tok.type === "ident") {
    const name = tok.value;
    const tokens = codeTokens(src);
    const idx = tokens.indexOf(tok);
    const prev = idx > 0 ? tokens[idx - 1] : null;
    const prev2 = idx > 1 ? tokens[idx - 2] : null;
    if (prev && prev.value === ":" && prev2 && ["to", "loc"].includes(prev2.value.toLowerCase())) {
      const defs = symbols.labelsByLower.get(name.toLowerCase()) || [];
      return {
        kind: "label", name,
        defined: defs.length > 0,
        definition: defs.length ? { line: defs[0].line, column: defs[0].column } : null,
        message: defs.length ? `Label '${name}' defined at line ${defs[0].line}` : `Label '${name}' is not defined`,
      };
    }
    if (prev && prev.value === ":" && prev2 && prev2.type === "ident") {
      if (name === "u8" || name === "u16") {
        return {
          kind: "type", name,
          description: name === "u16"
            ? "u16: unsigned 16-bit value (0-65535) stored in a register pair."
            : "u8: unsigned 8-bit value (0-255) stored in one register (default).",
        };
      }
    }
    const varEntry = symbols.variablesByName.get(name);
    if (varEntry) {
      return {
        kind: "variable", name,
        type: varEntry.type,
        line: varEntry.line, column: varEntry.column,
        declarations: varEntry.declarations.length,
        occurrences: varEntry.occurrences.length,
        description: `Variable '${name}' (${varEntry.type}) declared at line ${varEntry.line}.`,
      };
    }
    const meta = getInstruction(name);
    if (meta) {
      return { kind: "function", name: meta.name, instruction: meta };
    }
    return { kind: "identifier", name, message: `'${name}' is not a declared variable or built-in function` };
  }
  return null;
}

/* ------------------------------------------------------------------------- *
 * Formatter and cleanup
 * ------------------------------------------------------------------------- */

function splitCodeComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ";") {
      return { code: line.slice(0, i), comment: line.slice(i).replace(/\s+$/, "") };
    }
  }
  return { code: line, comment: null };
}

function lexLine(code) {
  const tokens = [];
  let i = 0;
  const len = code.length;
  while (i < len) {
    const ch = code[i];
    if (/\s/.test(ch)) { i++; continue; }
    const start = i;
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len && code[i] !== q) i++;
      if (i < len) i++;
      tokens.push({ type: "string", value: code.slice(start, i) });
      continue;
    }
    if (isDigit(ch)) {
      const rest = code.slice(i);
      const m = rest.match(/^0[xX][0-9A-Fa-f]+/) || rest.match(/^\d+[A-Za-z]\d+/) || rest.match(/^\d+/);
      const text = m ? m[0] : ch;
      i += text.length;
      tokens.push({ type: "number", value: text });
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentChar(code[j])) j++;
      tokens.push({ type: "ident", value: code.slice(start, j) });
      i = j;
      continue;
    }
    const two = code.slice(i, i + 2);
    if (two === "+=" || two === "-=" || two === "*=") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("+-*/=".includes(ch)) { tokens.push({ type: "op", value: ch }); i++; continue; }
    if (ch === "(" || ch === ")" || ch === "," || ch === ":" || ch === "{" || ch === "}") {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    tokens.push({ type: "other", value: ch });
    i++;
  }
  return tokens;
}

function isUnaryAt(tokens, index) {
  const tok = tokens[index];
  if (!tok || (tok.value !== "+" && tok.value !== "-")) return false;
  const prev = index > 0 ? tokens[index - 1] : null;
  if (!prev) return true;
  if (prev.type === "op") return true;
  if (prev.value === "(" || prev.value === "," || prev.value === ":") return true;
  return false;
}

function formatCodeLine(code, depth) {
  const tokens = lexLine(code);
  if (!tokens.length) return { text: "", tokens: [], depthAfter: depth };
  const unary = tokens.map((_, i) => isUnaryAt(tokens, i));
  let leadingCloses = 0;
  while (leadingCloses < tokens.length && tokens[leadingCloses].value === ")") leadingCloses++;
  const indentDepth = Math.max(0, depth - leadingCloses);
  let out = "  ".repeat(indentDepth);
  let curDepth = depth;
  let prev = null, prevUnary = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const value = tok.value;
    if (prev) {
      let space = false;
      const prevVal = prev.value;
      const prevType = prev.type;
      const isOpen = prevVal === "(" || prevVal === ":" || prevVal === "{";
      if (value === "," || value === ")" || value === ":" || value === "}" || value === "{") {
        space = false;
      } else if (isOpen) {
        space = false;
      } else if (prevUnary) {
        space = false;
      } else if (value === "(") {
        if (prevType === "ident" || prevType === "number" || prevVal === ")") space = false;
        else if (prevVal === ",") space = true;
        else if (prevType === "op") space = true;
        else space = true;
      } else if (prevVal === ",") {
        space = true;
      } else if (tok.type === "op") {
        space = unary[i] ? (prevType === "op") : true;
      } else if (prevType === "op") {
        space = true;
      } else {
        // Identifiers / numbers / strings next to each other.
        if ((prevType === "ident" || prevType === "number" || prevType === "string") &&
            (tok.type === "ident" || tok.type === "number" || tok.type === "string")) {
          space = true;
        } else {
          space = false;
        }
      }
      if (space) out += " ";
    }
    out += value;
    if (value === "(" || value === "{") curDepth++;
    else if (value === ")" || value === "}") curDepth = Math.max(0, curDepth - 1);
    prev = tok;
    prevUnary = unary[i];
  }
  return { text: out.replace(/\s+$/, ""), tokens, depthAfter: curDepth };
}

export function formatBscript(source) {
  const src = String(source ?? "").replace(/\r\n?/g, "\n");
  if (!src.trim()) return "";
  const rawLines = src.split("\n");
  const out = [];
  let depth = 0;
  let blankPending = false;
  for (const rawLine of rawLines) {
    const { code, comment } = splitCodeComment(rawLine);
    if (!code.trim()) {
      if (comment) {
        if (blankPending && out.length) out.push("");
        blankPending = false;
        out.push("  ".repeat(depth) + comment.trimStart());
      } else {
        if (out.length) blankPending = true;
      }
      continue;
    }
    if (blankPending && out.length) out.push("");
    blankPending = false;
    const formatted = formatCodeLine(code.trim(), depth);
    depth = formatted.depthAfter;
    let line = formatted.tokens.length ? formatted.text : "";
    if (comment) line += (line ? "  " : "") + comment;
    out.push(line.replace(/\s+$/, ""));
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join("\n");
}

export function cleanupBscript(source) {
  const src = String(source ?? "").replace(/\r\n?/g, "\n");
  const lines = src.split("\n").map(line => line.replace(/[ \t]+$/, ""));
  const out = [];
  let blank = false;
  for (const line of lines) {
    if (!line.trim()) {
      if (out.length) blank = true;
      continue;
    }
    if (blank && out.length) { out.push(""); blank = false; }
    out.push(line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join("\n");
}

/* ------------------------------------------------------------------------- *
 * Resource estimation (fresh Parser/Bssemblygen; no shared state)
 * ------------------------------------------------------------------------- */

export function countAssemblyBytes(assemblyText) {
  const text = String(assemblyText ?? "");
  const tokens = [];
  for (const rawLine of text.replace(/;.*?$/gm, "").split("\n")) {
    let line = rawLine.replace(/(?<=^|\s|\n|\(|,)(\d+)([a-zA-Z]\d+)(?=$|\s|\n|\)|,)/ig, (match, p1, p2) => {
      if (p2 === "u16") {
        const major = Math.floor(parseInt(p1, 10) / 256);
        const minor = parseInt(p1, 10) % 256;
        return major + " " + minor;
      }
      return p1;
    });
    for (const tok of line.split(/\s+/)) if (tok) tokens.push(tok);
  }
  const cmds = Object.keys(COMPILER_ARGS);
  let bytes = 0;
  for (const tok of tokens) {
    if (/^\d+$/.test(tok)) {
      const n = parseInt(tok, 10);
      const bits = ((n << 2) >>> 2).toString(2);
      bytes += Math.ceil(bits.length / 8);
    } else if (/^[A-Z][0-9A-Z]{1,15}$/i.test(tok)) {
      if (cmds.includes(tok.toUpperCase())) bytes += 1;
    } else if (/^0x(([0-9A-Z]{1,2})+)$/i.test(tok)) {
      const m = tok.match(/^0x(([0-9A-Z]{1,2})+)$/i);
      bytes += m[1].match(/.{1,2}/gi).length;
    } else if (/^TO:/i.test(tok)) {
      bytes += 2;
    } else if (/^LOC:/i.test(tok)) {
      // Assembler directive, removed from the binary.
    } else if (tok === "REMOVE") {
      // placeholder removed by assembler
    }
  }
  return bytes;
}

function detectConfiguredRam(source) {
  const stripped = String(source ?? "").replace(/;.*?$/gm, "");
  let ramBytes = 4096, rows = 128;
  const re = /\bramh16\s*\(\s*(\d+)\s*\)/ig;
  let m;
  while ((m = re.exec(stripped))) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 2048) {
      rows = n;
      ramBytes = n * 32;
    }
  }
  return { ramBytes, rows };
}

function summarizeRegisters(gen) {
  let u8Variables = 0, u16Variables = 0, u8Constants = 0, u16Constants = 0;
  const varTypes = gen.varTypes || {};
  for (const key of Object.keys(varTypes)) {
    const type = varTypes[key];
    const isConst = /^\d+u(8|16)$/.test(key);
    if (type === "u16") { if (isConst) u16Constants++; else u16Variables++; }
    else if (type === "u8") { if (isConst) u8Constants++; else u8Variables++; }
  }
  const tempSlots = (gen.beenTemp || []).filter(Boolean).length;
  const definedSlots = (gen.registries || []).filter(r => typeof r !== "undefined").length;
  // Fall back to registry count if varTypes is missing unusual entries.
  const registerSlots = u8Variables + u16Variables * 2 + u8Constants + u16Constants * 2;
  const slots = Math.max(registerSlots, definedSlots);
  const used = Math.min(256, slots + tempSlots);
  return {
    capacity: 256,
    used,
    free: Math.max(0, 256 - used),
    percent: Math.round((used / 256) * 1000) / 10,
    variables: {
      u8: u8Variables,
      u16: u16Variables,
      slots: u8Variables + u16Variables * 2,
    },
    constants: {
      u8: u8Constants,
      u16: u16Constants,
      slots: u8Constants + u16Constants * 2,
    },
    temporaries: tempSlots,
    breakdown: {
      u8Variables, u16Variables, u8Constants, u16Constants, tempSlots,
      definedSlots, registerSlots,
    },
  };
}

function buildWarnings(registers, code, configuredRamBytes) {
  const warnings = [];
  let regState = "ok";
  if (registers.percent >= 90) {
    regState = registers.used >= 256 ? "error" : "danger";
    warnings.push({
      code: registers.used >= 256 ? "registers-full" : "registers-critical",
      severity: registers.used >= 256 ? "error" : "warning",
      message: registers.used >= 256
        ? `All ${registers.capacity} register slots are in use`
        : `Register pressure critical: ${registers.used}/${registers.capacity} slots used`,
    });
  } else if (registers.percent >= 75) {
    regState = "warn";
    warnings.push({
      code: "registers-high", severity: "warning",
      message: `Register pressure high: ${registers.used}/${registers.capacity} slots used`,
    });
  }
  let codeState = "ok";
  const bytes = code.bytes;
  if (bytes > configuredRamBytes) {
    codeState = "error";
    warnings.push({
      code: "code-over-budget", severity: "error",
      message: `Estimated code size ${bytes} B exceeds ${configuredRamBytes} B RAM budget`,
    });
  } else if (bytes > 4096) {
    codeState = "warn";
    warnings.push({
      code: "code-over-default", severity: "warning",
      message: `Estimated code size ${bytes} B exceeds the default 4096 B RAM (RAMH16 raises it to ${configuredRamBytes} B)`,
    });
  } else if (bytes >= 4096 * 0.9) {
    codeState = "danger";
    warnings.push({
      code: "code-critical", severity: "warning",
      message: `Estimated code size uses ${(bytes / 4096 * 100).toFixed(1)}% of default 4096 B RAM`,
    });
  } else if (bytes >= 4096 * 0.75) {
    codeState = "warn";
    warnings.push({
      code: "code-high", severity: "warning",
      message: `Estimated code size uses ${(bytes / 4096 * 100).toFixed(1)}% of default 4096 B RAM`,
    });
  }
  return { warnings, registerState: regState, codeState };
}

export function summarizeCompilation({ source = "", assembly = "", generator = null, actualBytes = null, options = {} } = {}) {
  const ram = detectConfiguredRam(source);
  const configuredRamBytes = ram.ramBytes;
  const totalBytes = countAssemblyBytes(assembly);
  const constAssembly = generator && typeof generator.constSets === "string" ? generator.constSets : "";
  const constBytes = constAssembly ? countAssemblyBytes(constAssembly) : 0;
  const programBytes = Math.max(0, totalBytes - constBytes);
  const registers = generator ? summarizeRegisters(generator) : {
    capacity: 256, used: 0, free: 256, percent: 0,
    variables: { u8: 0, u16: 0, slots: 0 }, constants: { u8: 0, u16: 0, slots: 0 },
    temporaries: 0, breakdown: {},
  };
  const code = {
    bytes: actualBytes != null ? actualBytes : totalBytes,
    estimatedBytes: totalBytes,
    actualBytes: actualBytes != null ? actualBytes : null,
    constBytes,
    programBytes,
    ramBytes: configuredRamBytes,
    defaultRamBytes: 4096,
    ramRows: ram.rows,
    percent: Math.round((totalBytes / 4096) * 1000) / 10,
    configuredPercent: Math.round((totalBytes / Math.max(1, configuredRamBytes)) * 1000) / 10,
  };
  const { warnings, registerState, codeState } = buildWarnings(registers, code, configuredRamBytes);
  return {
    ok: true,
    registers,
    code,
    configuredRamBytes,
    warnings,
    registerState,
    codeState,
    assembly,
  };
}

export function estimateResourceUsage(source, options = {}) {
  const src = String(source ?? "");
  const empty = () => ({
    ok: true, empty: true,
    registers: {
      capacity: 256, used: 0, free: 256, percent: 0,
      variables: { u8: 0, u16: 0, slots: 0 },
      constants: { u8: 0, u16: 0, slots: 0 },
      temporaries: 0,
      breakdown: { u8Variables: 0, u16Variables: 0, u8Constants: 0, u16Constants: 0, tempSlots: 0, definedSlots: 0, registerSlots: 0 },
    },
    code: {
      bytes: 0, estimatedBytes: 0, actualBytes: null, constBytes: 0, programBytes: 0,
      ramBytes: 4096, defaultRamBytes: 4096, ramRows: 128, percent: 0, configuredPercent: 0,
    },
    configuredRamBytes: 4096,
    warnings: [],
    registerState: "ok",
    codeState: "ok",
    assembly: "",
  });
  if (!src.trim()) return empty();
  const { code } = preprocessForCompiler(src);
  if (!code.trim()) return empty();
  ensureParserArgs();
  const savedLog = console.log;
  let ast, generator, assembly;
  try {
    console.log = () => {};
    const parser = new Parser();
    ast = parser.parse(code);
    generator = new Bssemblygen();
    assembly = generator.parse(ast);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    const loc = mapCompilerErrorToLocation(src, message);
    return {
      ok: false,
      error: message,
      line: loc.line,
      column: loc.column,
      length: loc.length,
      registers: null,
      code: null,
      warnings: [{ code: "estimate-failed", severity: "error", message }],
    };
  } finally {
    console.log = savedLog;
  }
  const actualBytes = options.actualBytes != null ? options.actualBytes : null;
  const summary = summarizeCompilation({ source: src, assembly, generator, actualBytes, options });
  if (options.actualBytes != null) {
    summary.code.bytes = actualBytes;
  }
  return summary;
}

export function estimateSourceLineCount(source) {
  const src = String(source ?? "");
  if (!src) return 1;
  let n = 1;
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
}
