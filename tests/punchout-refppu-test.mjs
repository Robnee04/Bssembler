#!/usr/bin/env node
// Reference NES MMC2 mapper + 2C02 PPU deterministic test suite.
//
// Covers mapper 9 register/CHR latch behavior, PPU register interface, loopy
// scrolling, nametable mirroring, background/attribute/palette rendering,
// sprites (8x8/8x16/flip/priority/clipping/overflow), sprite 0 hit, vblank/NMI
// timing, framebuffer palette output, deterministic save/load, and a real ROM
// smoke test.
'use strict';

import crypto from 'node:crypto';
import { MMC2 } from '../tools/punchout/refnes/mmc2.mjs';
import {
  PPU2C02,
  FRAME_DOTS,
  FRAMEBUFFER_PIXELS,
  FRAMEBUFFER_BYTES,
} from '../tools/punchout/refnes/ppu2c02.mjs';
import { NES_PALETTE_RGB } from '../tools/punchout/palette.mjs';
import { loadRom } from '../tools/punchout/rom.mjs';

let checks = 0;
const failures = [];

function fmt(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean' || v == null) return String(v);
  return JSON.stringify(v);
}
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) failures.push(`${msg} (expected ${fmt(expected)}, got ${fmt(actual)})`);
}
function eqJson(actual, expected, msg) {
  eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tickTo(ppu, scanline, dot) {
  let guard = 0;
  while (ppu.scanline !== scanline || ppu.dot !== dot) {
    ppu.tickDot();
    if (++guard > FRAME_DOTS * 4) {
      throw new Error(`tickTo(${scanline},${dot}) timed out at ${ppu.scanline},${ppu.dot}`);
    }
  }
}

function makeFakeChr() {
  const chr = new Uint8Array(0x2000);
  const mapper = {
    mirroring: 'horizontal',
    ppuRead(addr) {
      addr &= 0x1fff;
      return chr[addr];
    },
  };
  return { chr, mapper };
}

// rows: array of 8 strings (or arrays) of length 8 with digits '0'..'3'.
function defineTile(chr, table, tileIndex, rows) {
  const base = table * 0x1000 + tileIndex * 16;
  for (let r = 0; r < 8; r++) {
    const row = rows[r];
    let lo = 0;
    let hi = 0;
    for (let c = 0; c < 8; c++) {
      const v = typeof row === 'string' ? row.charCodeAt(c) - 48 : row[c];
      lo = (lo << 1) | (v & 1);
      hi = (hi << 1) | ((v >> 1) & 1);
    }
    chr[base + r] = lo;
    chr[base + 8 + r] = hi;
  }
}

function fillRows(pattern) {
  return [pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern];
}

function writeVram(ppu, addr, bytes) {
  for (let i = 0; i < bytes.length; i++) ppu.ppuBusWrite(addr + i, bytes[i]);
}

function writePal(ppu, index, value) {
  ppu.paletteWrite(0x3f00 | (index & 0x1f), value);
}

function ppuSetAddr(ppu, addr) {
  ppu.cpuWrite(6, (addr >> 8) & 0x3f);
  ppu.cpuWrite(6, addr & 0xff);
}

function ppuWriteBytes(ppu, addr, bytes) {
  ppuSetAddr(ppu, addr);
  for (let i = 0; i < bytes.length; i++) ppu.cpuWrite(7, bytes[i] & 0xff);
}

function rgbBytes(ppu, x, y) {
  const o = (y * 256 + x) * 3;
  const b = ppu.getFrameRgb();
  return [b[o], b[o + 1], b[o + 2]];
}

function eqRgb(ppu, x, y, paletteIndex, msg) {
  eqJson(rgbBytes(ppu, x, y), NES_PALETTE_RGB[paletteIndex & 0x3f], msg);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ===========================================================================
// 1. MMC2 PRG decoding / fixed banks / PRG RAM / mirroring
// ===========================================================================
{
  const prg = Buffer.alloc(16 * 8192);
  for (let b = 0; b < 16; b++) {
    prg.fill(0x40 + b, b * 8192, (b + 1) * 8192);
    prg[b * 8192] = 0xc0 + b;
    prg[b * 8192 + 0x1fff] = 0xd0 + b;
    prg[b * 8192 + 0x1ffc] = 0x80 + b;
  }
  const chr = Buffer.alloc(32 * 4096);
  for (let b = 0; b < 32; b++) chr.fill(0xa0 + b, b * 4096, (b + 1) * 4096);

  const m = new MMC2(prg, chr, { mirroring: 'horizontal' });
  eq(m.mirroring, 'horizontal', 'MMC2 initial mirroring horizontal');
  eq(m.prgBank, 0, 'MMC2 initial prgBank 0');
  eq(m.latch0, 0xfd, 'MMC2 initial latch0 FD');
  eq(m.latch1, 0xfd, 'MMC2 initial latch1 FD');
  eq(m.chrBank0FD, 0, 'MMC2 initial chrBank0FD 0');
  eq(m.chrBank1FE, 0, 'MMC2 initial chrBank1FE 0');

  // PRG RAM $6000-$7FFF
  eq(m.cpuRead(0x6000), 0, 'MMC2 PRG RAM starts zero at $6000');
  eq(m.cpuRead(0x7fff), 0, 'MMC2 PRG RAM starts zero at $7FFF');
  m.cpuWrite(0x6000, 0x11);
  m.cpuWrite(0x7fff, 0x22);
  eq(m.cpuRead(0x6000), 0x11, 'MMC2 PRG RAM write/read $6000');
  eq(m.cpuRead(0x7fff), 0x22, 'MMC2 PRG RAM write/read $7FFF');

  // Unmapped read/write
  eq(m.cpuRead(0x0000), 0, 'MMC2 unmapped CPU read low returns 0');
  eq(m.cpuRead(0x5fff), 0, 'MMC2 unmapped CPU read $5FFF returns 0');
  m.cpuWrite(0x0000, 0x99);
  eq(m.cpuRead(0x0000), 0, 'MMC2 unmapped CPU write ignored');

  // Default switchable bank 0 at $8000-$9FFF
  eq(m.cpuRead(0x8000), 0xc0, 'MMC2 default $8000 bank 0 first byte');
  eq(m.cpuRead(0x9fff), 0xd0, 'MMC2 default $9FFF bank 0 last byte');
  eq(m.cpuRead(0x9000), 0x40, 'MMC2 default $9000 bank 0 fill');

  // Fixed last three banks at $A000-$FFFF
  eq(m.cpuRead(0xa000), 0xcd, 'MMC2 fixed $A000 bank 13 first');
  eq(m.cpuRead(0xbfff), 0xdd, 'MMC2 fixed $BFFF bank 13 last');
  eq(m.cpuRead(0xa123), 0x4d, 'MMC2 fixed $A123 bank 13 fill');
  eq(m.cpuRead(0xc000), 0xce, 'MMC2 fixed $C000 bank 14 first');
  eq(m.cpuRead(0xdfff), 0xde, 'MMC2 fixed $DFFF bank 14 last');
  eq(m.cpuRead(0xe000), 0xcf, 'MMC2 fixed $E000 bank 15 first');
  eq(m.cpuRead(0xffff), 0xdf, 'MMC2 fixed $FFFF bank 15 last');
  eq(m.cpuRead(0xfffc), 0x8f, 'MMC2 fixed $FFFC bank 15 marker');

  // PRG bank select (low 4 bits, mirrored across $A000-$AFFF)
  m.cpuWrite(0xa000, 3);
  eq(m.prgBank, 3, 'MMC2 PRG bank select 3');
  eq(m.cpuRead(0x8000), 0xc3, 'MMC2 $8000 bank 3 first byte');
  eq(m.cpuRead(0x9fff), 0xd3, 'MMC2 $9FFF bank 3 last byte');
  eq(m.cpuRead(0x9000), 0x43, 'MMC2 $9000 bank 3 fill');
  // Only low 4 bits used; mirror inside $A000-$AFFF
  m.cpuWrite(0xafff, 0x15);
  eq(m.prgBank, 5, 'MMC2 PRG bank write mask low 4 bits and $AFFF mirror');
  eq(m.cpuRead(0x8000), 0xc5, 'MMC2 $8000 bank 5');
  m.cpuWrite(0xa000, 0x10);
  eq(m.prgBank, 0, 'MMC2 PRG bank write low nibble 0');
  eq(m.cpuRead(0x8000), 0xc0, 'MMC2 $8000 bank 0 again');

  // Mirroring select bit 0: 0 = vertical, 1 = horizontal
  m.cpuWrite(0xf000, 0);
  eq(m.mirroring, 'vertical', 'MMC2 $F000 bit0=0 selects vertical mirroring');
  m.cpuWrite(0xffff, 1);
  eq(m.mirroring, 'horizontal', 'MMC2 $FFFF bit0=1 selects horizontal mirroring');
  m.cpuWrite(0xf800, 0xfe);
  eq(m.mirroring, 'vertical', 'MMC2 $F800 mirror write bit0=0 vertical');
  m.cpuWrite(0xf000, 1);
  eq(m.mirroring, 'horizontal', 'MMC2 mirror back to horizontal');

  // Debug state summary
  m.cpuWrite(0xa000, 7);
  const dbg = m.getDebugState();
  eq(dbg.prgBank, 7, 'MMC2 debug state prgBank');
  eq(dbg.latch0Hex, '0xFD', 'MMC2 debug latch0Hex');
  eq(dbg.mirroring, 'horizontal', 'MMC2 debug mirroring');
  eq(dbg.chrBank0FD, 0, 'MMC2 debug chr bank reg');
}

// ===========================================================================
// 2. MMC2 CHR banking + exact latch triggers + state save/load
// ===========================================================================
{
  const prg = Buffer.alloc(16 * 8192);
  for (let b = 0; b < 16; b++) prg.fill(0x40 + b, b * 8192, (b + 1) * 8192);
  const chr = Buffer.alloc(32 * 4096);
  for (let b = 0; b < 32; b++) chr.fill(0xa0 + b, b * 4096, (b + 1) * 4096);

  const m = new MMC2(prg, chr);
  m.cpuWrite(0xb000, 1); // latch0=$FD bank 1
  m.cpuWrite(0xc000, 2); // latch0=$FE bank 2
  m.cpuWrite(0xd000, 3); // latch1=$FD bank 3
  m.cpuWrite(0xe000, 4); // latch1=$FE bank 4

  // Initial latches both $FD
  eq(m.ppuRead(0x0000), 0xa1, 'MMC2 CHR $0000 initial latch0 FD -> bank 1');
  eq(m.ppuRead(0x0123), 0xa1, 'MMC2 CHR $0123 bank 1');
  eq(m.ppuRead(0x1000), 0xa3, 'MMC2 CHR $1000 initial latch1 FD -> bank 3');
  eq(m.ppuRead(0x1234), 0xa3, 'MMC2 CHR $1234 bank 3');
  eq(m.ppuRead(0x2000), 0, 'MMC2 ppuRead non-CHR $2000 returns 0');
  eq(m.ppuRead(0x3fff), 0, 'MMC2 ppuRead non-CHR $3FFF returns 0');

  // Latch0: triggering read uses OLD bank, then switches
  eq(m.ppuRead(0x0fe8), 0xa1, 'MMC2 $0FE8 read uses old bank 1');
  eq(m.latch0, 0xfe, 'MMC2 $0FE8 sets latch0 FE');
  eq(m.ppuRead(0x0000), 0xa2, 'MMC2 CHR $0000 now bank 2');
  eq(m.latch1, 0xfd, 'MMC2 latch0 switch leaves latch1 untouched');

  // Non-triggering neighbors while latch0 FE
  m.ppuRead(0x0fd7);
  eq(m.latch0, 0xfe, 'MMC2 $0FD7 does not trigger latch0');
  m.ppuRead(0x0fe0);
  eq(m.latch0, 0xfe, 'MMC2 $0FE0 does not trigger latch0');
  m.ppuRead(0x0fe7);
  eq(m.latch0, 0xfe, 'MMC2 $0FE7 does not trigger latch0');
  m.ppuRead(0x0ff0);
  eq(m.latch0, 0xfe, 'MMC2 $0FF0 does not trigger latch0');

  // $0FDF range triggers FD; uses old bank 2
  eq(m.ppuRead(0x0fdf), 0xa2, 'MMC2 $0FDF read uses old bank 2');
  eq(m.latch0, 0xfd, 'MMC2 $0FDF sets latch0 FD');
  eq(m.ppuRead(0x0000), 0xa1, 'MMC2 CHR $0000 back to bank 1');
  m.ppuRead(0x0fd7);
  eq(m.latch0, 0xfd, 'MMC2 $0FD7 leaves latch0 FD');
  m.ppuRead(0x0fe0);
  eq(m.latch0, 0xfd, 'MMC2 $0FE0 leaves latch0 FD');

  // $0FD8 range triggers FD (first address of range), $0FEF triggers FE
  m.ppuRead(0x0fe8); // FE
  eq(m.latch0, 0xfe, 'MMC2 latch0 FE before $0FD8');
  eq(m.ppuRead(0x0fd8), 0xa2, 'MMC2 $0FD8 read uses old bank 2');
  eq(m.latch0, 0xfd, 'MMC2 $0FD8 sets latch0 FD');
  eq(m.ppuRead(0x0fef), 0xa1, 'MMC2 $0FEF read uses old bank 1');
  eq(m.latch0, 0xfe, 'MMC2 $0FEF sets latch0 FE');

  // Latch1 triggers
  eq(m.ppuRead(0x1fe8), 0xa3, 'MMC2 $1FE8 read uses old bank 3');
  eq(m.latch1, 0xfe, 'MMC2 $1FE8 sets latch1 FE');
  eq(m.ppuRead(0x1000), 0xa4, 'MMC2 CHR $1000 now bank 4');
  eq(m.latch0, 0xfe, 'MMC2 latch1 switch leaves latch0 untouched');

  // Non-triggering neighbors while latch1 FE
  m.ppuRead(0x1fd7);
  eq(m.latch1, 0xfe, 'MMC2 $1FD7 does not trigger latch1');
  m.ppuRead(0x1fe0);
  eq(m.latch1, 0xfe, 'MMC2 $1FE0 does not trigger latch1');
  m.ppuRead(0x1fe7);
  eq(m.latch1, 0xfe, 'MMC2 $1FE7 does not trigger latch1');
  m.ppuRead(0x1ff0);
  eq(m.latch1, 0xfe, 'MMC2 $1FF0 does not trigger latch1');

  // $1FDF range triggers FD; uses old bank 4
  eq(m.ppuRead(0x1fdf), 0xa4, 'MMC2 $1FDF read uses old bank 4');
  eq(m.latch1, 0xfd, 'MMC2 $1FDF sets latch1 FD');
  eq(m.ppuRead(0x1000), 0xa3, 'MMC2 CHR $1000 back to bank 3');
  m.ppuRead(0x1fd7);
  eq(m.latch1, 0xfd, 'MMC2 $1FD7 leaves latch1 FD');
  m.ppuRead(0x1fe0);
  eq(m.latch1, 0xfd, 'MMC2 $1FE0 leaves latch1 FD');

  // $1FD8 range triggers FD, $1FEF triggers FE
  m.ppuRead(0x1fe8);
  eq(m.latch1, 0xfe, 'MMC2 latch1 FE before $1FD8');
  eq(m.ppuRead(0x1fd8), 0xa4, 'MMC2 $1FD8 read uses old bank 4');
  eq(m.latch1, 0xfd, 'MMC2 $1FD8 sets latch1 FD');
  eq(m.ppuRead(0x1fef), 0xa3, 'MMC2 $1FEF read uses old bank 3');
  eq(m.latch1, 0xfe, 'MMC2 $1FEF sets latch1 FE');

  // CHR bank register low-5-bit masking and 4 KiB range mirroring
  m.cpuWrite(0xb000, 0x21); // 0x21 & 0x1f = 1
  m.cpuWrite(0xd000, 0x23); // 0x23 & 0x1f = 3
  m.ppuRead(0x0fd8); // latch0 = FD -> bank 1
  m.ppuRead(0x1fd8); // latch1 = FD -> bank 3
  eq(m.ppuRead(0x0000), 0xa1, 'MMC2 CHR bank reg masks to low 5 bits');
  eq(m.ppuRead(0x1000), 0xa3, 'MMC2 CHR bank reg masks to low 5 bits (latch1)');
  m.cpuWrite(0xbfff, 5); // mirrored write inside $B000-$BFFF
  eq(m.chrBank0FD, 5, 'MMC2 CHR bank write mirrors across 4 KiB range');
  m.ppuRead(0x0fe8); // latch0 FE
  m.cpuWrite(0xcfff, 6);
  eq(m.chrBank0FE, 6, 'MMC2 $C000 range mirror write');
  eq(m.ppuRead(0x0000), 0xa6, 'MMC2 latch0 FE reads new bank 6');
  m.cpuWrite(0xe123, 7);
  eq(m.chrBank1FE, 7, 'MMC2 $E000 range mirror write');
  m.ppuRead(0x1fe8); // latch1 -> FE (uses old bank 3)
  eq(m.ppuRead(0x1000), 0xa7, 'MMC2 latch1 FE reads new bank 7');

  // Save/load roundtrip
  m.cpuWrite(0x6000, 0x5a);
  m.cpuWrite(0x7abc, 0xc3);
  m.cpuWrite(0xa000, 7);
  m.ppuRead(0x0fd8); // latch0 FD
  m.ppuRead(0x1fe8); // latch1 FE
  m.cpuWrite(0xf000, 1);
  const state = JSON.parse(JSON.stringify(m.getState()));
  const m2 = new MMC2(prg, chr, { mirroring: 'vertical' });
  m2.setState(state);
  eqJson(m2.getState(), m.getState(), 'MMC2 getState/setState JSON roundtrip equality');
  eq(m2.mirroring, 'horizontal', 'MMC2 restored mirroring');
  eq(m2.latch0, 0xfd, 'MMC2 restored latch0');
  eq(m2.latch1, 0xfe, 'MMC2 restored latch1');
  eq(m2.cpuRead(0x6000), 0x5a, 'MMC2 restored PRG RAM $6000');
  eq(m2.cpuRead(0x7abc), 0xc3, 'MMC2 restored PRG RAM $7ABC');
  eq(m2.cpuRead(0x8000), 0x47, 'MMC2 restored PRG bank 7');
  eq(m2.ppuRead(0x0000), 0xa5, 'MMC2 restored CHR bank/latch0');
  eq(m2.ppuRead(0x1000), 0xa7, 'MMC2 restored CHR bank/latch1');
}

// ===========================================================================
// 3. PPU mirroring via mapper + MMC2 mirroring switching
// ===========================================================================
{
  const prg = Buffer.alloc(16 * 8192, 0x11);
  const chr = Buffer.alloc(32 * 4096, 0x22);
  const mapper = new MMC2(prg, chr, { mirroring: 'horizontal' });
  const ppu = new PPU2C02({ mapper });
  eq(ppu.mirroring, 'horizontal', 'PPU reads mapper mirroring initially');

  // Horizontal: $2000 == $2400 (bank 0), $2800 == $2C00 (bank 1)
  ppu.ppuBusWrite(0x2000, 0xaa);
  eq(ppu.ppuBusRead(0x2400), 0xaa, 'PPU horizontal mirroring $2400 mirrors $2000');
  eq(ppu.ppuBusRead(0x2800), 0x00, 'PPU horizontal mirroring $2800 distinct from $2000');
  ppu.ppuBusWrite(0x2800, 0xcc);
  eq(ppu.ppuBusRead(0x2c00), 0xcc, 'PPU horizontal mirroring $2C00 mirrors $2800');
  eq(ppu.ppuBusRead(0x2000), 0xaa, 'PPU horizontal mirroring $2000 unchanged');
  // $3000-$3EFF mirrors $2000-$2EFF
  eq(ppu.ppuBusRead(0x3000), 0xaa, 'PPU $3000 mirrors $2000');
  eq(ppu.ppuBusRead(0x3400), 0xaa, 'PPU $3400 mirrors $2400');

  // Switch mapper to vertical dynamically.
  // CIRAM bank 0 holds 0xAA, bank 1 holds 0xCC; vertical remaps bank 1 to
  // $2400/$2C00 (horizontal had it at $2800/$2C00).
  mapper.cpuWrite(0xf000, 0); // vertical
  eq(ppu.mirroring, 'vertical', 'PPU mirroring follows mapper dynamically to vertical');
  eq(ppu.ppuBusRead(0x2000), 0xaa, 'PPU vertical: $2000 maps to bank 0');
  eq(ppu.ppuBusRead(0x2400), 0xcc, 'PPU vertical: $2400 maps to bank 1 (distinct from $2000)');
  eq(ppu.ppuBusRead(0x2800), 0xaa, 'PPU vertical: $2800 mirrors $2000');
  eq(ppu.ppuBusRead(0x2c00), 0xcc, 'PPU vertical: $2C00 mirrors $2400');
  ppu.ppuBusWrite(0x2400, 0xdd);
  eq(ppu.ppuBusRead(0x2c00), 0xdd, 'PPU vertical: $2C00 mirrors new $2400 byte');
  eq(ppu.ppuBusRead(0x2000), 0xaa, 'PPU vertical: $2000 still $AA');

  // Switch back to horizontal: $2400 mirrors $2000, $2C00 mirrors $2800
  mapper.cpuWrite(0xf000, 1);
  eq(ppu.mirroring, 'horizontal', 'PPU mirroring follows mapper back to horizontal');
  eq(ppu.ppuBusRead(0x2400), 0xaa, 'PPU horizontal again: $2400 mirrors $2000');
  eq(ppu.ppuBusRead(0x2c00), 0xdd, 'PPU horizontal again: $2C00 mirrors $2800');

  // No mapper: local mirroring getter
  const local = new PPU2C02({ mirroring: 'vertical' });
  eq(local.mirroring, 'vertical', 'PPU local mirroring vertical without mapper');
  local.ppuBusWrite(0x2000, 0x12);
  eq(local.ppuBusRead(0x2400), 0, 'PPU local vertical $2400 distinct');
  eq(local.ppuBusRead(0x2800), 0x12, 'PPU local vertical $2800 mirror');
}

// ===========================================================================
// 4. PPU reset state + blank backdrop + greyscale backdrop
// ===========================================================================
{
  const { mapper } = makeFakeChr();
  const ppu = new PPU2C02({ mapper });
  eq(ppu.scanline, 261, 'PPU reset scanline 261 (pre-render)');
  eq(ppu.dot, 0, 'PPU reset dot 0');
  eq(ppu.frame, 0, 'PPU reset frame 0');
  eq(ppu.nmiPending, false, 'PPU reset nmiPending false');
  eq(ppu.ctrl, 0, 'PPU reset ctrl 0');
  eq(ppu.mask, 0, 'PPU reset mask 0');
  eq(ppu.status, 0, 'PPU reset status 0');
  eq(ppu.v, 0, 'PPU reset v 0');
  eq(ppu.t, 0, 'PPU reset t 0');
  eq(ppu.fineX, 0, 'PPU reset fineX 0');
  eq(ppu.w, 0, 'PPU reset w 0');
  eq(ppu.readBuffer, 0, 'PPU reset readBuffer 0');
  eq(ppu.cpuRead(2), 0, 'PPU reset PPUSTATUS reads 0');
  eq(ppu.getFrameRgb().length, FRAMEBUFFER_BYTES, 'PPU rgb frame buffer size');
  eq(ppu.getFrameIndexed().length, FRAMEBUFFER_PIXELS, 'PPU indexed frame buffer size');
  eq(ppu.getFrameIndexed()[0], 0, 'PPU reset indexed pixel 0 is 0');
  eqRgb(ppu, 0, 0, 0, 'PPU reset RGB pixel 0 is palette 0');

  // Backdrop from palette[0] with rendering disabled
  ppuWriteBytes(ppu, 0x3f00, [0x16]);
  eq(ppu.paletteRead(0x3f00), 0x16, 'PPU palette write $3F00');
  tickTo(ppu, 0, 256); // render scanline 0 pixels
  eq(ppu.getFrameIndexed()[0], 0x16, 'PPU blank backdrop uses palette[0]');
  eq(ppu.getFrameIndexed()[255], 0x16, 'PPU blank backdrop rightmost pixel');
  eqRgb(ppu, 0, 0, 0x16, 'PPU blank backdrop RGB matches palette[0x16]');
  eqRgb(ppu, 255, 0, 0x16, 'PPU blank backdrop RGB right edge');

  // Render rest of frame and verify whole frame is backdrop
  tickTo(ppu, 240, 0);
  let badBackdrop = 0;
  const idx = ppu.getFrameIndexed();
  for (let i = 0; i < idx.length; i++) if (idx[i] !== 0x16) badBackdrop++;
  eq(badBackdrop, 0, 'PPU whole blank frame is backdrop index 0x16');

  // Greyscale bit applies to backdrop: 0x16 & 0x30 = 0x10
  ppu.cpuWrite(1, 0x01);
  tickTo(ppu, 1, 256); // next scanline (line 0 of next frame? current state 240,0 -> line 240...261 then line0)
  // Current state is 240,0 after tickTo, tickTo(1,256) wraps through vblank/pre-render to line 0? No: 240..261 then 0..; line 1? It stops at scanline 1 dot256 after rendering lines 0 and 1.
  // Check a pixel from the rendered line 1.
  eq(ppu.getFrameIndexed()[256], 0x10, 'PPU greyscale masks backdrop palette index with 0x30');
  eqRgb(ppu, 0, 1, 0x10, 'PPU greyscale backdrop RGB matches masked index');
}

// ===========================================================================
// 5. Background rendering: tiles, attributes, palettes
// ===========================================================================
{
  const { chr, mapper } = makeFakeChr();
  defineTile(chr, 0, 1, fillRows('12301230'));
  const ppu = new PPU2C02({ mapper });

  writeVram(ppu, 0x2000, [1]);
  writeVram(ppu, 0x2002, [1]);
  writeVram(ppu, 0x2000 + 2 * 32, [1]);
  writeVram(ppu, 0x2000 + 2 * 32 + 2, [1]);
  writeVram(ppu, 0x23c0, [0xe4]); // TL=0, TR=1, BL=2, BR=3

  writePal(ppu, 0x00, 0x0f);
  writePal(ppu, 0x01, 0x01);
  writePal(ppu, 0x02, 0x02);
  writePal(ppu, 0x03, 0x03);
  writePal(ppu, 0x05, 0x11);
  writePal(ppu, 0x06, 0x12);
  writePal(ppu, 0x07, 0x13);
  writePal(ppu, 0x09, 0x21);
  writePal(ppu, 0x0a, 0x22);
  writePal(ppu, 0x0b, 0x23);
  writePal(ppu, 0x0d, 0x31);
  writePal(ppu, 0x0e, 0x32);
  writePal(ppu, 0x0f, 0x33);

  ppu.cpuWrite(5, 0);
  ppu.cpuWrite(5, 0);
  ppu.cpuWrite(1, 0x0a); // BG + left column
  tickTo(ppu, 240, 0);
  const f = ppu.getFrameIndexed();

  eq(f[0 * 256 + 0], 0x01, 'BG tile palette 0 color 1');
  eq(f[0 * 256 + 1], 0x02, 'BG tile palette 0 color 2');
  eq(f[0 * 256 + 2], 0x03, 'BG tile palette 0 color 3');
  eq(f[0 * 256 + 3], 0x0f, 'BG tile color 0 transparent -> backdrop');
  eq(f[0 * 256 + 8], 0x0f, 'BG empty tile -> backdrop');
  eq(f[0 * 256 + 16], 0x11, 'BG attribute top-right palette 1 color 1');
  eq(f[0 * 256 + 17], 0x12, 'BG attribute top-right palette 1 color 2');
  eq(f[0 * 256 + 18], 0x13, 'BG attribute top-right palette 1 color 3');
  eq(f[0 * 256 + 19], 0x0f, 'BG attribute top-right color 0 backdrop');
  eq(f[16 * 256 + 0], 0x21, 'BG attribute bottom-left palette 2 color 1');
  eq(f[16 * 256 + 1], 0x22, 'BG attribute bottom-left palette 2 color 2');
  eq(f[16 * 256 + 2], 0x23, 'BG attribute bottom-left palette 2 color 3');
  eq(f[16 * 256 + 16], 0x31, 'BG attribute bottom-right palette 3 color 1');
  eq(f[16 * 256 + 17], 0x32, 'BG attribute bottom-right palette 3 color 2');
  eq(f[16 * 256 + 18], 0x33, 'BG attribute bottom-right palette 3 color 3');
  eqRgb(ppu, 0, 0, 0x01, 'BG framebuffer RGB matches palette 0x01');
  eqRgb(ppu, 16, 0, 0x11, 'BG framebuffer RGB matches palette 0x11');
  eqRgb(ppu, 0, 16, 0x21, 'BG framebuffer RGB matches palette 0x21');
  eqRgb(ppu, 16, 16, 0x31, 'BG framebuffer RGB matches palette 0x31');
}

// ===========================================================================
// 6. Background scrolling (fine X, coarse X, fine Y, coarse Y, NT base/wrap)
// ===========================================================================
{
  const { chr, mapper } = makeFakeChr();
  defineTile(chr, 0, 1, fillRows('12300000'));
  defineTile(chr, 0, 2, fillRows('32100000'));
  defineTile(chr, 0, 3, [
    '10000000', '20000000', '30000000', '10000000',
    '20000000', '30000000', '10000000', '20000000',
  ]);

  // Fine X = 2 with tile 1 at col 0
  {
    const ppu = new PPU2C02({ mapper });
    writeVram(ppu, 0x2000, [1]);
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x01, 0x01);
    writePal(ppu, 0x02, 0x02);
    writePal(ppu, 0x03, 0x03);
    ppu.cpuWrite(5, 2); // coarseX=0, fineX=2
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(1, 0x0a);
    tickTo(ppu, 0, 256);
    const f = ppu.getFrameIndexed();
    eq(f[0], 0x03, 'scroll fineX=2 pixel x0 uses tile pixel col2');
    eq(f[1], 0x0f, 'scroll fineX=2 pixel x1 uses tile pixel col3 (transparent)');
    eq(f[5], 0x0f, 'scroll fineX=2 pixel x5 tile col7 transparent');
    eq(f[6], 0x0f, 'scroll fineX=2 pixel x6 starts next tile (empty)');
  }

  // Coarse X = 1: tile 1 at col1, tile 2 at col0
  {
    const ppu = new PPU2C02({ mapper });
    writeVram(ppu, 0x2000, [2, 1]);
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x01, 0x01);
    writePal(ppu, 0x02, 0x02);
    writePal(ppu, 0x03, 0x03);
    ppu.cpuWrite(5, 8); // coarseX=1, fineX=0
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(1, 0x0a);
    tickTo(ppu, 0, 256);
    eq(ppu.getFrameIndexed()[0], 0x01, 'scroll coarseX=1 pixel x0 uses col1 tile1');
    eq(ppu.getFrameIndexed()[8], 0x0f, 'scroll coarseX=1 pixel x8 uses col2 empty');
  }

  // Coarse Y = 1: tile 2 at row 1
  {
    const ppu = new PPU2C02({ mapper });
    writeVram(ppu, 0x2000 + 32, [2]);
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x01, 0x01);
    writePal(ppu, 0x02, 0x02);
    writePal(ppu, 0x03, 0x03);
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(5, 8); // coarseY=1, fineY=0
    ppu.cpuWrite(1, 0x0a);
    tickTo(ppu, 0, 256);
    eq(ppu.getFrameIndexed()[0], 0x03, 'scroll coarseY=1 line0 uses row1 tile2 color3');
  }

  // Fine Y: tile 3 has distinct rows at col 0
  {
    const ppu = new PPU2C02({ mapper });
    writeVram(ppu, 0x2000, [3]);
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x01, 0x01);
    writePal(ppu, 0x02, 0x02);
    writePal(ppu, 0x03, 0x03);
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(5, 1); // fineY=1, coarseY=0
    ppu.cpuWrite(1, 0x0a);
    tickTo(ppu, 0, 256);
    eq(ppu.getFrameIndexed()[0], 0x02, 'scroll fineY=1 uses tile row1 color2');
  }
  {
    const ppu = new PPU2C02({ mapper });
    writeVram(ppu, 0x2000, [3]);
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x01, 0x01);
    writePal(ppu, 0x02, 0x02);
    writePal(ppu, 0x03, 0x03);
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(5, 2); // fineY=2
    ppu.cpuWrite(1, 0x0a);
    tickTo(ppu, 0, 256);
    eq(ppu.getFrameIndexed()[0], 0x03, 'scroll fineY=2 uses tile row2 color3');
  }

  // Horizontal nametable wrap with vertical mirroring: nt0 col31 -> nt1 col0
  {
    mapper.mirroring = 'vertical';
    const ppu = new PPU2C02({ mapper });
    writeVram(ppu, 0x2000 + 31, [1]); // nt0 col31
    writeVram(ppu, 0x2400 + 0, [2]); // nt1 col0 (distinct under vertical)
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x01, 0x01);
    writePal(ppu, 0x02, 0x02);
    writePal(ppu, 0x03, 0x03);
    ppu.cpuWrite(5, 248); // coarseX=31, fineX=0
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(1, 0x0a);
    tickTo(ppu, 0, 256);
    const f = ppu.getFrameIndexed();
    eq(f[0], 0x01, 'BG wrap: x0 from nt0 col31 tile1');
    eq(f[8], 0x03, 'BG wrap: x8 wraps to nt1 col0 tile2');
    eq(f[0 * 256 + 8], 0x03, 'BG wrap pixel check duplicate');

    // Base nametable select via PPUCTRL bit0 -> $2400
    const ppu2 = new PPU2C02({ mapper });
    writeVram(ppu2, 0x2000 + 31, [1]);
    writeVram(ppu2, 0x2400, [2]);
    writePal(ppu2, 0x00, 0x0f);
    writePal(ppu2, 0x01, 0x01);
    writePal(ppu2, 0x02, 0x02);
    writePal(ppu2, 0x03, 0x03);
    ppu2.cpuWrite(0, 1); // base nametable = 1 ($2400)
    ppu2.cpuWrite(5, 0);
    ppu2.cpuWrite(5, 0);
    ppu2.cpuWrite(1, 0x0a);
    tickTo(ppu2, 0, 256);
    eq(ppu2.getFrameIndexed()[0], 0x03, 'PPUCTRL base nametable 1 starts at $2400');
    mapper.mirroring = 'horizontal';
  }
}

// ===========================================================================
// 7. PPUDATA buffering, increment 1/32, palette read buffering
// ===========================================================================
{
  const { mapper } = makeFakeChr();
  const ppu = new PPU2C02({ mapper });
  ppuWriteBytes(ppu, 0x2000, [0x11, 0x22, 0x33, 0x44]);
  ppuSetAddr(ppu, 0x2000);
  eq(ppu.cpuRead(7), 0x00, 'PPUDATA first buffered read returns initial buffer 0');
  eq(ppu.cpuRead(7), 0x11, 'PPUDATA second read returns first byte');
  eq(ppu.cpuRead(7), 0x22, 'PPUDATA third read returns second byte');
  eq(ppu.cpuRead(7), 0x33, 'PPUDATA fourth read returns third byte');
  eq(ppu.cpuRead(7), 0x44, 'PPUDATA fifth read returns fourth byte');
  eq(ppu.v, 0x2005, 'PPUDATA reads increment v by 1');

  // Increment 32 writes
  ppu.cpuWrite(0, 0x04);
  ppuSetAddr(ppu, 0x2100);
  ppu.cpuWrite(7, 0xaa);
  ppu.cpuWrite(7, 0xbb);
  eq(ppu.v, 0x2140, 'PPUDATA +32 increment advances v by 64 over two writes');
  eq(ppu.ppuBusRead(0x2100), 0xaa, 'PPUDATA +32 wrote $2100');
  eq(ppu.ppuBusRead(0x2120), 0xbb, 'PPUDATA +32 wrote $2120');

  // Buffered reads with increment 32
  ppuSetAddr(ppu, 0x2100);
  ppu.cpuRead(7); // warm buffer with $AA
  // note v is now 0x2120; reset address to $2120 to read its buffered value after
  ppuSetAddr(ppu, 0x2100);
  // after setAddr v=0x2100, buffer still $AA
  eq(ppu.cpuRead(7), 0xaa, 'PPUDATA buffered read with +32 returns prior buffered byte');
  eq(ppu.v, 0x2120, 'PPUDATA +32 read increments v by 32');

  // Palette read returns immediately, fills buffer from underlying nametable
  ppu.cpuWrite(0, 0x00);
  writePal(ppu, 0x01, 0x2a);
  ppuWriteBytes(ppu, 0x2f01, [0x77]);
  eq(ppu.ppuBusRead(0x2f01), 0x77, 'underlying nametable byte at $2F01');
  ppuSetAddr(ppu, 0x3f01);
  eq(ppu.cpuRead(7), 0x2a, 'PPUDATA palette read returns palette value immediately');
  ppuSetAddr(ppu, 0x2000);
  eq(ppu.cpuRead(7), 0x77, 'palette read filled buffer from underlying nametable address');
}

// ===========================================================================
// 8. Palette mirroring + 6-bit mask + greyscale
// ===========================================================================
{
  const { chr, mapper } = makeFakeChr();
  defineTile(chr, 0, 1, fillRows('11111111'));
  const ppu = new PPU2C02({ mapper });

  ppu.paletteWrite(0x3f10, 0x30);
  eq(ppu.paletteRead(0x3f00), 0x30, 'palette $3F10 mirrors $3F00');
  ppu.paletteWrite(0x3f04, 0x16);
  ppu.paletteWrite(0x3f14, 0x21);
  eq(ppu.paletteRead(0x3f04), 0x21, 'palette $3F14 mirrors $3F04');
  ppu.paletteWrite(0x3f18, 0x22);
  eq(ppu.paletteRead(0x3f08), 0x22, 'palette $3F18 mirrors $3F08');
  ppu.paletteWrite(0x3f1c, 0x23);
  eq(ppu.paletteRead(0x3f0c), 0x23, 'palette $3F1C mirrors $3F0C');
  ppu.paletteWrite(0x3f00, 0xff);
  eq(ppu.paletteRead(0x3f00), 0x3f, 'palette write masks to 6 bits');
  eq(ppu.paletteRead(0x3f20), 0x3f, 'palette $3F20 mirrors $3F00');
  ppu.paletteWrite(0x3f21, 0x15);
  eq(ppu.paletteRead(0x3f01), 0x15, 'palette $3F21 mirrors $3F01');

  // CPU path palette mirroring
  ppuSetAddr(ppu, 0x3f10);
  ppu.cpuWrite(7, 0x2c);
  ppuSetAddr(ppu, 0x3f00);
  eq(ppu.cpuRead(7), 0x2c, 'CPU palette mirror $3F10 -> $3F00 read');

  // Greyscale on BG pixels:
  // set palette 0 = 0x16 (grey 0x10 when masked) and color 1 = 0x21 (0x20)
  writePal(ppu, 0x00, 0x16);
  writePal(ppu, 0x01, 0x21);
  writePal(ppu, 0x02, 0x2a);
  writePal(ppu, 0x03, 0x37);
  writeVram(ppu, 0x2000, [1, 1]); // full color 1 tiles at cols 0 and 1
  ppu.cpuWrite(0, 0); // reset t base-nametable bits after earlier PPUADDR accesses
  ppu.cpuWrite(5, 0);
  ppu.cpuWrite(5, 0);
  ppu.cpuWrite(1, 0x09); // greyscale + BG (no left clip? bit1 absent -> clip left 8!)
  // NOTE: bit1 controls BG left-8 display; x=0 is clipped. Render line 0.
  tickTo(ppu, 0, 256);
  eq(ppu.getFrameIndexed()[0], 0x16 & 0x30, 'greyscale clipped left pixel uses masked backdrop');
  eq(ppu.getFrameIndexed()[8], 0x21 & 0x30, 'greyscale BG pixel masked with 0x30');
  eqRgb(ppu, 8, 0, 0x20, 'greyscale BG RGB matches palette[0x20]');

  // Non-grey BG color on next scanline
  ppu.cpuWrite(1, 0x0a); // BG + left BG, no greyscale
  tickTo(ppu, 1, 24);
  eq(ppu.getFrameIndexed()[256 + 8], 0x21, 'BG pixel without greyscale uses full palette index');
  eqRgb(ppu, 8, 1, 0x21, 'BG RGB matches palette[0x21]');
}

// ===========================================================================
// 9. OAM DMA + 8x8 sprites: flips, transparency, priority, clipping, overflow
// ===========================================================================
function makeSpriteFixture() {
  const { chr, mapper } = makeFakeChr();
  defineTile(chr, 0, 2, [
    '12300000',
    '10000000',
    '10000000',
    '10000000',
    '10000000',
    '10000000',
    '10000000',
    '20000003',
  ]);
  defineTile(chr, 0, 5, fillRows('11112222'));
  const ppu = new PPU2C02({ mapper });
  writePal(ppu, 0x00, 0x0f);
  writePal(ppu, 0x11, 0x21);
  writePal(ppu, 0x12, 0x22);
  writePal(ppu, 0x13, 0x23);
  return { ppu, chr, mapper };
}

function spriteDma(oam, entries) {
  const data = new Uint8Array(256).fill(0xff);
  for (const e of entries) {
    const o = e.index * 4;
    data[o] = e.y;
    data[o + 1] = e.tile;
    data[o + 2] = e.attr || 0;
    data[o + 3] = e.x;
  }
  oam.writeDma(data);
  return data;
}

{
  // Basic sprite, Y offset (+1), DMA, OAMDATA behavior, transparency
  const { ppu } = makeSpriteFixture();
  const data = new Uint8Array(256).fill(0xff);
  data[0] = 9; // sprite 0 top row on scanline 10
  data[1] = 2;
  data[2] = 0;
  data[3] = 20;
  ppu.cpuWrite(3, 0);
  ppu.writeDma(data);
  eq(ppu.oamAddr, 0, 'OAM DMA leaves OAMADDR wrapped to 0');
  eq(ppu.readOAM(0), 9, 'OAM DMA wrote sprite 0 Y');
  eq(ppu.readOAM(3), 20, 'OAM DMA wrote sprite 0 X');
  eq(ppu.cpuRead(4), 9, 'OAMDATA reads OAM[OAMADDR]');
  // OAMDATA write increments OAMADDR
  ppu.cpuWrite(3, 0x10);
  ppu.cpuWrite(4, 0x77);
  eq(ppu.oamAddr, 0x11, 'OAMDATA write increments OAMADDR');
  eq(ppu.readOAM(0x10), 0x77, 'OAMDATA write stored byte');
  ppu.writeOAM(0x10, 0xff);
  ppu.cpuWrite(3, 0); // restore OAMADDR

  ppu.cpuWrite(1, 0x14); // show sprites + left sprites (BG off)
  tickTo(ppu, 18, 0); // render scanlines 0..17
  const f = ppu.getFrameIndexed();
  eq(f[10 * 256 + 20], 0x21, 'sprite 0 row0 col0 color1 palette entry');
  eq(f[10 * 256 + 21], 0x22, 'sprite 0 row0 col1 color2');
  eq(f[10 * 256 + 22], 0x23, 'sprite 0 row0 col2 color3');
  eq(f[10 * 256 + 23], 0x0f, 'sprite color 0 transparent -> backdrop');
  eq(f[17 * 256 + 20], 0x22, 'sprite row7 col0 color2');
  eq(f[17 * 256 + 27], 0x23, 'sprite row7 col7 color3');
  eq(f[9 * 256 + 20], 0x0f, 'sprite not visible one scanline before Y+1');
  tickTo(ppu, 18, 256); // render line 18 pixels
  eq(ppu.getFrameIndexed()[18 * 256 + 20], 0x0f, 'sprite not visible after 8 rows');
  eqRgb(ppu, 20, 10, 0x21, 'sprite RGB matches palette[0x21]');
  eqRgb(ppu, 23, 10, 0x0f, 'transparent sprite pixel RGB matches backdrop');
}

{
  // Horizontal flip
  const { ppu } = makeSpriteFixture();
  spriteDma(ppu, [{ index: 0, y: 9, tile: 2, attr: 0x40, x: 20 }]);
  ppu.cpuWrite(1, 0x14);
  tickTo(ppu, 11, 0);
  const f = ppu.getFrameIndexed();
  eq(f[10 * 256 + 20], 0x0f, 'flipH: col0 transparent');
  eq(f[10 * 256 + 25], 0x23, 'flipH: original col2 color3 at screen col5');
  eq(f[10 * 256 + 26], 0x22, 'flipH: original col1 color2 at screen col6');
  eq(f[10 * 256 + 27], 0x21, 'flipH: original col0 color1 at screen col7');
}

{
  // Vertical flip
  const { ppu } = makeSpriteFixture();
  spriteDma(ppu, [{ index: 0, y: 9, tile: 2, attr: 0x80, x: 20 }]);
  ppu.cpuWrite(1, 0x14);
  tickTo(ppu, 11, 0);
  const f = ppu.getFrameIndexed();
  eq(f[10 * 256 + 20], 0x22, 'flipV: line10 shows source row7 col0 color2');
  eq(f[10 * 256 + 27], 0x23, 'flipV: line10 source row7 col7 color3');
}

{
  // Behind-background priority vs in-front, and bg transparent showing sprite
  // BG tile 1 rows '00002222': cols 0-3 transparent, cols 4-7 opaque color2.
  function priorityFixture(attr) {
    const { chr, mapper } = makeFakeChr();
    defineTile(chr, 0, 1, fillRows('00002222'));
    defineTile(chr, 0, 5, fillRows('11112222'));
    const ppu = new PPU2C02({ mapper });
    // Scanline 10 is nametable row 1 (fineY=2), so place the BG tile there.
    writeVram(ppu, 0x2000 + 32, [1]);
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x02, 0x02); // BG palette0 color2
    writePal(ppu, 0x11, 0x21);
    writePal(ppu, 0x12, 0x22);
    writePal(ppu, 0x13, 0x23);
    spriteDma(ppu, [{ index: 0, y: 9, tile: 5, attr, x: 0 }]);
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(1, 0x1e); // BG + sprites + left columns
    tickTo(ppu, 11, 0);
    return ppu;
  }
  {
    const ppu = priorityFixture(0x00); // in front
    const f = ppu.getFrameIndexed();
    eq(f[10 * 256 + 0], 0x21, 'sprite front over transparent BG shows sprite');
    eq(f[10 * 256 + 4], 0x22, 'sprite front over opaque BG shows sprite color2');
  }
  {
    const ppu = priorityFixture(0x20); // behind BG
    const f = ppu.getFrameIndexed();
    eq(f[10 * 256 + 0], 0x21, 'sprite behind BG still shows over transparent BG');
    eq(f[10 * 256 + 4], 0x02, 'sprite behind BG hidden where BG opaque');
    eq(f[10 * 256 + 7], 0x02, 'sprite behind BG BG opaque continuation');
  }
}

{
  // Left-column clipping for BG and sprites
  const { chr, mapper } = makeFakeChr();
  defineTile(chr, 0, 1, fillRows('22222222'));
  defineTile(chr, 0, 2, fillRows('11111111'));
  const ppu = new PPU2C02({ mapper });
  writeVram(ppu, 0x2000, [1, 1]);
  writePal(ppu, 0x00, 0x0f);
  writePal(ppu, 0x02, 0x02);
  writePal(ppu, 0x11, 0x21);
  spriteDma(ppu, [{ index: 0, y: 9, tile: 2, attr: 0, x: 0 }]);
  ppu.cpuWrite(1, 0x08); // BG only, no left-8 BG
  tickTo(ppu, 0, 256);
  eq(ppu.getFrameIndexed()[0], 0x0f, 'BG left-8 clipped x0 -> backdrop');
  eq(ppu.getFrameIndexed()[7], 0x0f, 'BG left-8 clipped x7 -> backdrop');
  eq(ppu.getFrameIndexed()[8], 0x02, 'BG visible at x8');

  const ppu2 = new PPU2C02({ mapper });
  writeVram(ppu2, 0x2000, [1, 1]);
  writePal(ppu2, 0x00, 0x0f);
  writePal(ppu2, 0x02, 0x02);
  writePal(ppu2, 0x11, 0x21);
  spriteDma(ppu2, [{ index: 0, y: 9, tile: 2, attr: 0, x: 0 }]);
  ppu2.cpuWrite(1, 0x0a); // BG + left-8 BG
  tickTo(ppu2, 0, 256);
  eq(ppu2.getFrameIndexed()[0], 0x02, 'BG left-8 shown with mask bit1');
  eq(ppu2.getFrameIndexed()[7], 0x02, 'BG left-8 shown x7');

  // Sprite left-8 clip: mask 0x10 (sprites, no left sprites)
  const ppu3 = new PPU2C02({ mapper });
  writePal(ppu3, 0x00, 0x0f);
  writePal(ppu3, 0x11, 0x21);
  spriteDma(ppu3, [{ index: 0, y: 9, tile: 2, attr: 0, x: 0 }]);
  ppu3.cpuWrite(1, 0x10);
  tickTo(ppu3, 11, 0);
  eq(ppu3.getFrameIndexed()[10 * 256 + 0], 0x0f, 'sprite left-8 clipped at x0');
  const ppu4 = new PPU2C02({ mapper });
  writePal(ppu4, 0x00, 0x0f);
  writePal(ppu4, 0x11, 0x21);
  spriteDma(ppu4, [{ index: 0, y: 9, tile: 2, attr: 0, x: 0 }]);
  ppu4.cpuWrite(1, 0x14);
  tickTo(ppu4, 11, 0);
  eq(ppu4.getFrameIndexed()[10 * 256 + 0], 0x21, 'sprite left-8 shown with mask bit2');
}
{
  // 8 sprites per scanline + approximate overflow flag
  const { ppu } = makeSpriteFixture();
  const entries = [];
  for (let i = 0; i < 9; i++) {
    entries.push({ index: i, y: 19, tile: 2, attr: 0, x: 10 + i * 10 });
  }
  spriteDma(ppu, entries);
  ppu.cpuWrite(1, 0x14);
  tickTo(ppu, 20, 0); // line 20 sprites prepared at line 19 dot 257
  eq(ppu.status & 0x20, 0x20, 'sprite overflow flag set with 9 sprites on a line');
  eq(ppu.cpuRead(2) & 0x20, 0x20, 'PPUSTATUS reports sprite overflow');
  tickTo(ppu, 20, 256);
  const f = ppu.getFrameIndexed();
  eq(f[20 * 256 + 10], 0x21, 'first sprite on line rendered');
  eq(f[20 * 256 + 80], 0x21, 'eighth sprite on line rendered');
  eq(f[20 * 256 + 90], 0x0f, 'ninth sprite on line not rendered');
  tickTo(ppu, 261, 2); // pre-render dot 1 processed
  eq(ppu.status & 0x20, 0, 'sprite overflow cleared at pre-render dot 1');
}

// ===========================================================================
// 10. 8x16 sprites (table bit, tile pairs, flipV)
// ===========================================================================
{
  function make16Fixture(attr, tile) {
    const { chr, mapper } = makeFakeChr();
    // table 1 (selected by odd tile index): tiles 2 (top) and 3 (bottom)
    defineTile(chr, 1, 2, [
      '10000000', '00000000', '00000000', '00000000',
      '00000000', '00000000', '00000000', '20000000',
    ]);
    defineTile(chr, 1, 3, [
      '30000000', '00000000', '00000000', '00000000',
      '00000000', '00000000', '00000000', '30000000',
    ]);
    const ppu = new PPU2C02({ mapper });
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x11, 0x21);
    writePal(ppu, 0x12, 0x22);
    writePal(ppu, 0x13, 0x23);
    ppu.cpuWrite(0, 0x20); // 8x16 sprite mode
    spriteDma(ppu, [{ index: 0, y: 9, tile, attr, x: 20 }]);
    ppu.cpuWrite(1, 0x14);
    return ppu;
  }
  {
    const ppu = make16Fixture(0, 0x03);
    tickTo(ppu, 26, 0);
    const f = ppu.getFrameIndexed();
    eq(f[10 * 256 + 20], 0x21, '8x16 top tile row0 color1');
    eq(f[17 * 256 + 20], 0x22, '8x16 top tile row7 color2');
    eq(f[18 * 256 + 20], 0x23, '8x16 bottom tile row0 color3');
    eq(f[25 * 256 + 20], 0x23, '8x16 bottom tile row7 color3');
  }
  {
    const ppu = make16Fixture(0x80, 0x03); // flip V
    tickTo(ppu, 26, 0);
    const f = ppu.getFrameIndexed();
    eq(f[10 * 256 + 20], 0x23, '8x16 flipV line10 shows bottom tile row7');
    eq(f[18 * 256 + 20], 0x22, '8x16 flipV line18 shows top tile row7');
  }
  {
    // Even tile index selects pattern table 0. Define table0 tiles 2/3 with
    // color3 in row0; table1 tiles 2/3 stay zero.
    const { chr, mapper } = makeFakeChr();
    defineTile(chr, 0, 2, fillRows('30000000'));
    defineTile(chr, 0, 3, fillRows('30000000'));
    const ppu = new PPU2C02({ mapper });
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x13, 0x23);
    ppu.cpuWrite(0, 0x20);
    spriteDma(ppu, [{ index: 0, y: 9, tile: 0x02, attr: 0, x: 20 }]);
    ppu.cpuWrite(1, 0x14);
    tickTo(ppu, 11, 0);
    eq(ppu.getFrameIndexed()[10 * 256 + 20], 0x23, '8x16 even tile index uses pattern table 0');
  }
}

// ===========================================================================
// 11. Sprite 0 hit set/cleared per frame, priority-independent, clip-aware
// ===========================================================================
{
  function hitFixture(attr, mask = 0x1e) {
    const { chr, mapper } = makeFakeChr();
    defineTile(chr, 0, 1, fillRows('22222222'));
    defineTile(chr, 0, 2, fillRows('10000000'));
    const ppu = new PPU2C02({ mapper });
    // BG opaque tiles covering x16..31 on rows 1 and 2 (scanlines 8..23)
    for (const row of [1, 2]) {
      writeVram(ppu, 0x2000 + row * 32 + 2, [1]);
      writeVram(ppu, 0x2000 + row * 32 + 3, [1]);
    }
    writePal(ppu, 0x00, 0x0f);
    writePal(ppu, 0x02, 0x02);
    writePal(ppu, 0x11, 0x21);
    spriteDma(ppu, [{ index: 0, y: 9, tile: 2, attr, x: 20 }]);
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(5, 0);
    ppu.cpuWrite(1, mask);
    return ppu;
  }

  const ppu = hitFixture(0);
  tickTo(ppu, 10, 20); // lines up to pixel x19 of line10 rendered
  eq(ppu.status & 0x40, 0, 'sprite0 hit clear before overlapping pixel');
  ppu.tickDot(); // process pixel x20
  eq(ppu.scanline, 10, 'sprite0 hit tick stays on scanline 10');
  eq(ppu.dot, 21, 'sprite0 hit tick advances to dot 21');
  eq(ppu.status & 0x40, 0x40, 'sprite0 hit set on overlapping pixel');
  const st = ppu.cpuRead(2);
  eq(st & 0x40, 0x40, 'PPUSTATUS reports sprite0 hit');
  eq(st & 0x1f, 0, 'PPUSTATUS lower 5 bits read 0');
  eq(ppu.status & 0x40, 0x40, 'reading PPUSTATUS does not clear sprite0 hit');
  eq(ppu.getFrameIndexed()[10 * 256 + 20], 0x21, 'sprite pixel drawn at overlap');

  // Clear at pre-render dot 1 (disable rendering so no new hits occur)
  ppu.cpuWrite(1, 0);
  tickTo(ppu, 261, 2); // pre-render dot 1 processed
  eq(ppu.status & 0x40, 0, 'sprite0 hit cleared at pre-render dot 1');
  tickTo(ppu, 10, 20);
  eq(ppu.status & 0x40, 0, 'sprite0 hit stays clear next frame with rendering off');

  // Hit still triggers when sprite priority is behind BG (pixel shows BG)
  const behind = hitFixture(0x20);
  tickTo(behind, 10, 21);
  eq(behind.status & 0x40, 0x40, 'sprite0 hit triggers with behind-BG priority');
  eq(behind.getFrameIndexed()[10 * 256 + 20], 0x02, 'behind-BG sprite pixel shows BG color');

  // No hit when left-clipped: sprite0 at x=0, mask without left column bits
  const clipped = hitFixture(0, 0x18); // BG + sprites, no left clip bits
  // Move sprite 0 to x=0 and put BG opaque over left region
  writeVram(clipped, 0x2000 + 1 * 32 + 0, [1]);
  spriteDma(clipped, [{ index: 0, y: 9, tile: 2, attr: 0, x: 0 }]);
  tickTo(clipped, 10, 21);
  eq(clipped.status & 0x40, 0, 'sprite0 hit not set in clipped left 8 pixels');
}

// ===========================================================================
// 12. Vblank timing, NMI pending/consume, PPUSTATUS read clearing, w toggle
// ===========================================================================
{
  const { mapper } = makeFakeChr();
  const ppu = new PPU2C02({ mapper });
  ppu.cpuWrite(0, 0x80); // NMI enable
  tickTo(ppu, 241, 1);
  eq(ppu.status & 0x80, 0, 'vblank clear before processing 241 dot 1');
  eq(ppu.nmiPending, false, 'NMI not pending before 241 dot 1');
  ppu.tickDot(); // process 241 dot 1
  eq(ppu.scanline, 241, 'vblank tick stays on scanline 241');
  eq(ppu.dot, 2, 'vblank tick advances to dot 2');
  eq(ppu.status & 0x80, 0x80, 'vblank flag set at scanline 241 dot 1');
  eq(ppu.nmiPending, true, 'NMI pending set at scanline 241 dot 1');
  eq(ppu.consumeNmi(), true, 'consumeNmi returns true once');
  eq(ppu.consumeNmi(), false, 'consumeNmi returns false second time');
  eq(ppu.nmiPending, false, 'consumeNmi clears nmiPending');

  // PPUSTATUS read clears vblank + NMI
  const ppu2 = new PPU2C02({ mapper });
  ppu2.cpuWrite(0, 0x80);
  tickTo(ppu2, 241, 2);
  eq(ppu2.status & 0x80, 0x80, 'ppu2 vblank set');
  eq(ppu2.nmiPending, true, 'ppu2 NMI pending');
  const statusVal = ppu2.cpuRead(2);
  eq(statusVal, 0x80, 'PPUSTATUS read returns vblank bit with lower bits 0');
  eq(ppu2.status & 0x80, 0, 'PPUSTATUS read clears vblank flag');
  eq(ppu2.nmiPending, false, 'PPUSTATUS read clears nmiPending');
  eq(ppu2.consumeNmi(), false, 'PPUSTATUS read leaves nothing to consume');
  eq(ppu2.cpuRead(2), 0, 'second PPUSTATUS read returns 0');

  // Reading PPUSTATUS resets w toggle
  const ppu3 = new PPU2C02({ mapper });
  ppu3.cpuWrite(5, 0x55); // first scroll write -> w=1
  eq(ppu3.w, 1, 'PPUSCROLL first write sets w=1');
  eq(ppu3.fineX, 0x55 & 7, 'PPUSCROLL first write sets fineX');
  eq(ppu3.t & 0x1f, 0x55 >> 3, 'PPUSCROLL first write sets coarseX in t');
  ppu3.cpuRead(2);
  eq(ppu3.w, 0, 'PPUSTATUS read clears w');
  ppu3.cpuWrite(5, 0x08); // should be first write again
  eq(ppu3.fineX, 0, 'after w reset PPUSCROLL writes fineX');
  eq(ppu3.t & 0x1f, 1, 'after w reset PPUSCROLL writes coarseX=1');
  eq(ppu3.w, 1, 'PPUSCROLL first write after reset w=1');

  // NMI edge via PPUCTRL 0->1 while vblank set
  const ppu4 = new PPU2C02({ mapper });
  tickTo(ppu4, 241, 2); // vblank set, ctrl bit7 = 0 -> no NMI
  eq(ppu4.status & 0x80, 0x80, 'ppu4 vblank set with NMI disabled');
  eq(ppu4.nmiPending, false, 'ppu4 no NMI with ctrl bit7=0');
  ppu4.cpuWrite(0, 0x80);
  eq(ppu4.nmiPending, true, 'PPUCTRL bit7 0->1 while vblank sets nmiPending');
  eq(ppu4.consumeNmi(), true, 'consume NMI from PPUCTRL edge');
  ppu4.cpuWrite(0, 0x00);
  ppu4.cpuWrite(0, 0x80);
  eq(ppu4.nmiPending, true, 'second PPUCTRL bit7 0->1 edge while vblank still set');
  ppu4.consumeNmi();
  ppu4.cpuRead(2); // clears vblank
  ppu4.cpuWrite(0, 0x00);
  ppu4.cpuWrite(0, 0x80);
  eq(ppu4.nmiPending, false, 'PPUCTRL bit7 0->1 with vblank clear does not set NMI');

  // Suppression: PPUSTATUS read on 241 dot 1 suppresses that frame's vblank/NMI
  const ppu5 = new PPU2C02({ mapper });
  ppu5.cpuWrite(0, 0x80);
  tickTo(ppu5, 241, 1);
  ppu5.cpuRead(2);
  ppu5.tickDot(); // process dot 1
  eq(ppu5.status & 0x80, 0, 'PPUSTATUS read at 241 dot 1 suppresses vblank');
  eq(ppu5.nmiPending, false, 'PPUSTATUS read at 241 dot 1 suppresses NMI');

  // Pre-render dot 1 clears vblank/sprite0/overflow/NMI
  const ppu6 = new PPU2C02({ mapper });
  ppu6.cpuWrite(0, 0x80);
  tickTo(ppu6, 241, 2);
  ok(ppu6.nmiPending && (ppu6.status & 0x80), 'ppu6 vblank+NMI before pre-render');
  ppu6.status |= 0x60; // simulate sprite0 + overflow flags
  tickTo(ppu6, 261, 2);
  eq(ppu6.status & 0xe0, 0, 'pre-render dot 1 clears vblank/sprite0/overflow');
  eq(ppu6.nmiPending, false, 'pre-render dot 1 clears pending NMI');
}

// ===========================================================================
// 13. Frame timing: 341*262 dots, tickCpuCycle vs tickDot
// ===========================================================================
{
  eq(FRAME_DOTS, 341 * 262, 'FRAME_DOTS constant is 341*262');
  const ppu = new PPU2C02({ mirroring: 'horizontal' });
  eq(ppu.scanline, 261, 'timing start scanline 261');
  eq(ppu.dot, 0, 'timing start dot 0');
  eq(ppu.frame, 0, 'timing start frame 0');
  for (let i = 0; i < FRAME_DOTS; i++) ppu.tickDot();
  eq(ppu.scanline, 261, 'after FRAME_DOTS tickDot scanline 261');
  eq(ppu.dot, 0, 'after FRAME_DOTS tickDot dot 0');
  eq(ppu.frame, 1, 'after FRAME_DOTS tickDot frame 1');
  for (let i = 0; i < FRAME_DOTS; i++) ppu.tickDot();
  eq(ppu.frame, 2, 'after second FRAME_DOTS frame 2');

  // tickCpuCycle equivalence with 3 tickDots
  const a = new PPU2C02({ mirroring: 'vertical' });
  const b = new PPU2C02({ mirroring: 'vertical' });
  for (let i = 0; i < 500; i++) {
    a.tickCpuCycle();
    b.tickDot();
    b.tickDot();
    b.tickDot();
  }
  eq(a.scanline, b.scanline, 'tickCpuCycle matches 3x tickDot scanline');
  eq(a.dot, b.dot, 'tickCpuCycle matches 3x tickDot dot');
  eq(a.frame, b.frame, 'tickCpuCycle matches 3x tickDot frame');

  // Frame wrap via tickCpuCycle: 29780 cycles = 89340 dots (L-2)
  const c = new PPU2C02();
  for (let i = 0; i < 29780; i++) c.tickCpuCycle();
  // position from start (261,0) after L-2 dots -> (260,339) frame 1
  eq(c.frame, 1, 'tickCpuCycle frame 1 after 89340 dots');
  eq(c.scanline, 260, 'tickCpuCycle scanline 260 after 89340 dots');
  eq(c.dot, 339, 'tickCpuCycle dot 339 after 89340 dots');
  c.tickCpuCycle();
  eq(c.frame, 1, 'tickCpuCycle frame 1 after 89343 dots');
  eq(c.scanline, 261, 'tickCpuCycle scanline 261 after 89343 dots');
  eq(c.dot, 1, 'tickCpuCycle dot 1 after 89343 dots');
}

// ===========================================================================
// 14. Save/load state mid-frame deterministic continuation (PPU + MMC2)
// ===========================================================================
{
  const prg = Buffer.alloc(16 * 8192, 0x11);
  const chr = Buffer.alloc(32 * 4096);
  for (let b = 0; b < 32; b++) {
    for (let o = 0; o < 4096; o++) {
      chr[b * 4096 + o] = (b * 13 + o * 7) & 0xff;
    }
  }
  const mapperA = new MMC2(prg, chr, { mirroring: 'vertical' });
  mapperA.cpuWrite(0xb000, 1);
  mapperA.cpuWrite(0xc000, 2);
  mapperA.cpuWrite(0xd000, 3);
  mapperA.cpuWrite(0xe000, 4);
  const ppuA = new PPU2C02({ mapper: mapperA });

  // Nametable with marker tiles $FD/$FE to exercise MMC2 latch switching.
  for (let r = 0; r < 30; r++) {
    for (let c = 0; c < 32; c++) {
      const n = r * 32 + c;
      let tile = (r + c) & 0x1f;
      if (n % 7 === 0) tile = 0xfd;
      else if (n % 11 === 0) tile = 0xfe;
      ppuA.ppuBusWrite(0x2000 + n, tile);
      ppuA.ppuBusWrite(0x2400 + n, (tile + 3) & 0xff);
    }
  }
  for (let i = 0; i < 32; i++) ppuA.paletteWrite(0x3f00 + i, i === 0 ? 0x0f : (0x10 + (i & 0x0f)));
  // Sprites using table 1 (ctrl bit3) with marker tiles too
  const oamData = new Uint8Array(256).fill(0xff);
  for (let i = 0; i < 12; i++) {
    const o = i * 4;
    oamData[o] = 15 + i * 9; // y
    oamData[o + 1] = i % 2 === 0 ? 0xfd : 0xfe;
    oamData[o + 2] = (i & 3) | (i & 4 ? 0x40 : 0) | (i & 8 ? 0x20 : 0);
    oamData[o + 3] = 10 + i * 17;
  }
  ppuA.writeDma(oamData);
  ppuA.cpuWrite(0, 0x08); // sprite pattern table $1000, BG $0000
  ppuA.cpuWrite(5, 29); // coarseX=3, fineX=5
  ppuA.cpuWrite(5, 13); // coarseY=1, fineY=5
  ppuA.cpuWrite(1, 0x1e); // BG + sprites + left columns

  // Advance into the middle of scanline 4, dot 37 (mid-scanline, mid-frame)
  tickTo(ppuA, 4, 37);
  const pState = JSON.parse(JSON.stringify(ppuA.getState()));
  const mState = JSON.parse(JSON.stringify(mapperA.getState()));
  const pStateStr = JSON.stringify(pState);
  const rgbBefore = Buffer.from(ppuA.getFrameRgb());

  // Continue A for 90,000 dots (crosses pre-render + frame wrap + vblank)
  for (let i = 0; i < 90000; i++) ppuA.tickDot();
  const pStateA2 = JSON.stringify(ppuA.getState());
  const mStateA2 = JSON.stringify(mapperA.getState());
  const hashA2 = sha256(ppuA.getFrameRgb());

  // Restore into brand-new instances and run the same continuation
  const mapperB = new MMC2(prg, chr, { mirroring: 'horizontal' });
  mapperB.setState(JSON.parse(JSON.stringify(mState)));
  const ppuB = new PPU2C02({ mapper: mapperB });
  ppuB.setState(JSON.parse(JSON.stringify(pState)));
  eq(JSON.stringify(ppuB.getState()), pStateStr, 'PPU setState restores exact state JSON');
  eq(sha256(ppuB.getFrameRgb()), sha256(rgbBefore), 'PPU restored framebuffer RGB matches');
  eq(ppuB.mirroring, 'vertical', 'restored PPU sees restored mapper mirroring');

  for (let i = 0; i < 90000; i++) ppuB.tickDot();
  eq(JSON.stringify(ppuB.getState()), pStateA2, 'PPU mid-frame save/load continuation state identical');
  eq(JSON.stringify(mapperB.getState()), mStateA2, 'MMC2 mid-frame save/load continuation state identical');
  eq(sha256(ppuB.getFrameRgb()), hashA2, 'PPU mid-frame save/load framebuffer hash identical');
  eq(ppuB.frame, ppuA.frame, 'PPU save/load frame counter identical');
  eq(ppuB.scanline, ppuA.scanline, 'PPU save/load scanline identical');
  eq(ppuB.dot, ppuA.dot, 'PPU save/load dot identical');
}

// ===========================================================================
// 15. Real ROM smoke test (MMC2 + PPU with actual Punch-Out buffers)
// ===========================================================================
{
  const rom = loadRom();
  eq(rom.header.mirroring, 'horizontal', 'real ROM header mirroring horizontal');
  eq(rom.prg.length, 128 * 1024, 'real ROM PRG 128 KiB');
  eq(rom.chr.length, 128 * 1024, 'real ROM CHR 128 KiB');

  const mapper = new MMC2(rom.prg, rom.chr, { mirroring: rom.header.mirroring });
  // Check reset vectors through mapper fixed bank
  eq(mapper.cpuRead(0xfffc), rom.prg[rom.prg.length - 4], 'MMC2 real ROM RESET vector low byte');
  eq(mapper.cpuRead(0xfffd), rom.prg[rom.prg.length - 3], 'MMC2 real ROM RESET vector high byte');

  // Pattern fetch through both pattern tables with distinct bank registers
  mapper.cpuWrite(0xb000, 1);
  mapper.cpuWrite(0xc000, 2);
  mapper.cpuWrite(0xd000, 3);
  mapper.cpuWrite(0xe000, 4);
  eq(mapper.ppuRead(0x0123), rom.chr[1 * 4096 + 0x123], 'real ROM CHR table 0 bank 1 fetch');
  eq(mapper.ppuRead(0x1123), rom.chr[3 * 4096 + 0x123], 'real ROM CHR table 1 bank 3 fetch');
  eq(mapper.ppuRead(0x0fe8), rom.chr[1 * 4096 + 0x0fe8], 'real ROM $0FE8 uses old bank 1');
  eq(mapper.ppuRead(0x0123), rom.chr[2 * 4096 + 0x123], 'real ROM $0FE8 latched bank 2');
  eq(mapper.ppuRead(0x1fd8), rom.chr[3 * 4096 + 0x0fd8], 'real ROM $1FD8 uses old bank 3');
  eq(mapper.ppuRead(0x1fe8), rom.chr[3 * 4096 + 0x0fe8], 'real ROM $1FE8 uses old bank 3 (latch1 FD)');
  eq(mapper.ppuRead(0x1123), rom.chr[4 * 4096 + 0x123], 'real ROM $1FE8 latched bank 4');

  // Boot PPU with real ROM and render a visible line whose nametable contains
  // marker tiles $FD and $FE, verifying MMC2 latches switch during PPU fetches.
  const mapper2 = new MMC2(rom.prg, rom.chr, { mirroring: rom.header.mirroring });
  mapper2.cpuWrite(0xb000, 1);
  mapper2.cpuWrite(0xc000, 2);
  mapper2.cpuWrite(0xd000, 3);
  mapper2.cpuWrite(0xe000, 4);
  const ppu = new PPU2C02({ mapper: mapper2 });
  // nametable row 0: tiles $FD, $FE, then zero tiles
  ppu.ppuBusWrite(0x2000, 0xfd);
  ppu.ppuBusWrite(0x2001, 0xfe);
  ppu.paletteWrite(0x3f00, 0x0f);
  ppu.paletteWrite(0x3f01, 0x30);
  ppu.paletteWrite(0x3f02, 0x16);
  ppu.paletteWrite(0x3f03, 0x2a);
  ppu.cpuWrite(5, 0);
  ppu.cpuWrite(5, 0);
  ppu.cpuWrite(1, 0x0a);
  eq(mapper2.latch0, 0xfd, 'real ROM MMC2 latch0 FD before rendering');
  tickTo(ppu, 0, 256); // render scanline 0 pixels
  eq(mapper2.latch0, 0xfe, 'real ROM PPU tile $FE fetch switches MMC2 latch0 to FE');
  eq(ppu.getFrameIndexed().length, FRAMEBUFFER_PIXELS, 'real ROM PPU framebuffer length');
  // Complete a full visible frame without throwing, through tickCpuCycle too.
  tickTo(ppu, 240, 0);
  for (let i = 0; i < 341; i++) ppu.tickCpuCycle();
  eq(ppu.getFrameRgb().length, FRAMEBUFFER_BYTES, 'real ROM PPU frame output size');
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
if (failures.length) {
  console.error(`\n[punchout-refppu-test] ${failures.length} failure(s) of ${checks} checks:`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exitCode = 1;
} else {
  console.log(`[punchout-refppu-test] PASS (${checks} checks)`);
}
