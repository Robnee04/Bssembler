// Reference Ricoh 2C02 (NTSC NES PPU) for the Punch-Out NES -> Bssembler port.
//
// Design goals:
//   - Deterministic, Node-only, dependency-free reference oracle (no per-frame
//     allocations; typed arrays only on the hot path).
//   - Dot-based timing: 341 dots x 262 scanlines per frame (no odd-frame dot
//     skip; every frame is exactly 89,342 dots). Scanlines 0-239 are visible,
//     240 post-render, 241-260 vblank, 261 pre-render.
//   - Pattern table reads ($0000-$1FFF) ALWAYS go through mapper.ppuRead(addr)
//     in hardware fetch order, so MMC2 CHR latches switch during rendering.
//   - Nametable mirroring follows mapper.mirroring dynamically (falling back to
//     the constructor 'mirroring' option when no mapper is attached).
//   - Complete CPU register interface ($2000-$2007), loopy v/t/x/w scrolling,
//     buffered PPUDATA reads, palette mirroring, greyscale, OAM DMA, 8x8/8x16
//     sprites, flips, priority, transparency, left-8 clipping, sprite 0 hit,
//     vblank/NMI timing, JSON save/load state.
//
// Documented behavior choices / simplifications:
//   - Reset starts at the pre-render scanline: scanline 261, dot 0, frame 0.
//     (Rendering the first visible frame therefore follows a real pre-render
//     line, so scroll copies at dots 257/280-304 work like hardware.)
//   - Visible pixel x (0..255) is produced at dot x on scanlines 0..239.
//   - Frame counter increments when scanline 261 wraps to scanline 0.
//   - Loopy v is not incremented per tile during a visible scanline; rendering
//     derives each tile fetch from v + fine X with correct horizontal nametable
//     wrap. Vertical v increments at dot 256 and horizontal/vertical copies
//     happen at dot 257 / pre-render dots 280-304. This supports normal
//     rendering, mid-frame PPUADDR/PPUSCROLL splits, and status-bar splits.
//     Reading/writing PPUDATA during active rendering does not model the
//     hardware coarse-X/Y increment glitch.
//   - Background/sprite pattern fetches are executed only while rendering is
//     enabled (PPUMASK bit 3 or 4). During visible pixels BG tile fetches run
//     whenever rendering is enabled (even if only sprites are shown), matching
//     hardware fetch sequencing for MMC2; sprite pattern fetches for line N are
//     done at dot 257 of line N-1 (after BG fetches for that line, before line
//     N BG fetches), matching hardware ordering. The two-tile BG prefetch at
//     dots 321-336 is not performed explicitly: tile fetches occur in the same
//     left-to-right order at pixel time instead, giving identical visible
//     pixels and latch order.
//   - Sprite evaluation: up to 8 in-range sprites per scanline, in OAM order;
//     sprite overflow flag is set when a 9th in-range sprite is found (simple
//     approximate model; the hardware overflow evaluation bug is not modeled).
//   - Sprite Y is top-minus-one (`row = scanline - (oam.y + 1)`).
//   - Sprite 0 hit sets at the overlapping pixel's dot when both BG and sprite
//     pixels are non-transparent, both layers are enabled and not left-clipped;
//     it ignores sprite priority (as on hardware). It is cleared at pre-render
//     dot 1. The hardware x=255 hit quirk is not modeled.
//   - PPUSTATUS lower 5 bits read as 0 (no open-bus latch). Write-only
//     registers read as 0.
//   - Reading PPUSTATUS clears vblank, clears `nmiPending`, clears w, and if
//     read on scanline 241 dot 1 suppresses that frame's vblank/NMI flag.
//   - `nmiPending` is set on the 0->1 NMI edge: scanline 241 dot 1 with vblank
//     not suppressed and PPUCTRL bit 7 set, or on a PPUCTRL bit 7 0->1 write
//     while the vblank flag is set. It is cleared by consumeNmi(), a PPUSTATUS
//     read, or pre-render dot 1.
//   - PPUMASK colour emphasis bits 5-7 are ignored. Greyscale (bit 0) masks the
//     final master palette index with 0x30 (hardware behavior on this palette).
//   - When rendering is disabled every pixel is the universal backdrop
//     palette[0] (greyscale-masked if enabled). Palette[0] reads are taken live
//     per pixel.
//   - Palette RAM writes mask to 6 bits; $3F10/$3F14/$3F18/$3F1C mirror to
//     $3F00/$3F04/$3F08/$3F0C (and the whole $3F00-$3FFF region mirrors every
//     32 bytes).
//   - PPUDATA palette reads return immediately and fill the read buffer from
//     the underlying nametable address (addr - $1000). PPUDATA accesses always
//     use normal +1/+32 increments (including during rendering).
//   - CHR writes are forwarded to mapper.ppuWrite if present, otherwise
//     ignored (CHR ROM).
//   - Framebuffer: `indexedFrame` (Uint8Array 256*240 master palette indices)
//     and `rgbFrame` (Buffer 256*240*3 RGB24) are written live per pixel using
//     the frozen palette table. Frame rows 0..239 correspond to NES scanlines
//     0..239 with no vertical offset.
//   - getState()/setState() serialize every piece of state including the live
//     background tile cache, prepared sprite list and indexed framebuffer (as
//     base64); rgbFrame is rebuilt from indexedFrame on load. This gives exact
//     deterministic continuation even when saved mid-scanline.

import { NES_PALETTE_RGB } from '../palette.mjs';

export const SCREEN_WIDTH = 256;
export const SCREEN_HEIGHT = 240;
export const DOTS_PER_SCANLINE = 341;
export const SCANLINES_PER_FRAME = 262;
export const FRAME_DOTS = DOTS_PER_SCANLINE * SCANLINES_PER_FRAME;
export const FRAMEBUFFER_PIXELS = SCREEN_WIDTH * SCREEN_HEIGHT;
export const FRAMEBUFFER_BYTES = FRAMEBUFFER_PIXELS * 3;

const PALETTE_RGB_FLAT = new Uint8Array(64 * 3);
for (let i = 0; i < 64; i++) {
  const rgb = NES_PALETTE_RGB[i];
  PALETTE_RGB_FLAT[i * 3] = rgb[0];
  PALETTE_RGB_FLAT[i * 3 + 1] = rgb[1];
  PALETTE_RGB_FLAT[i * 3 + 2] = rgb[2];
}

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
    throw new Error(`PPU2C02.setState: ${name} must be base64 string or byte array`);
  }
  if (bytes.length !== target.length) {
    throw new Error(`PPU2C02.setState: ${name} length ${bytes.length} != ${target.length}`);
  }
  target.set(bytes);
}

function normalizeMirroring(value) {
  return value === 'vertical' ? 'vertical' : 'horizontal';
}

export class PPU2C02 {
  constructor({ mapper = null, mirroring = 'horizontal' } = {}) {
    this.mapper = mapper || null;
    this._mirroring = normalizeMirroring(mirroring);

    // Internal memories.
    this.vram = new Uint8Array(0x800); // 2 KiB nametable CIRAM
    this.oam = new Uint8Array(256);
    this.palette = new Uint8Array(32);

    // Framebuffer.
    this.indexedFrame = new Uint8Array(FRAMEBUFFER_PIXELS);
    this.rgbFrame = Buffer.alloc(FRAMEBUFFER_BYTES);

    // Background tile cache (last fetched tile slice).
    this._bgColors = new Uint8Array(8);
    this._bgCache = { s: -1, v: -1, ctrl: -1, low: 0, high: 0, palette: 0 };

    // Prepared sprite list for the current/next visible scanline (pool of 8).
    this._sprEntries = [];
    for (let i = 0; i < 8; i++) {
      this._sprEntries.push({
        index: 0,
        x: 0,
        palette: 0,
        priority: false,
        colors: new Uint8Array(8),
      });
    }
    this._sprCount = 0;
    this._sprLine = -1;
    this._sprValid = false;

    this.reset();
  }

  /** Full PPU reset (does not reset the mapper; use a fresh mapper for cold boot). */
  reset() {
    this.ctrl = 0;
    this.mask = 0;
    this.status = 0;
    this.oamAddr = 0;
    this.v = 0;
    this.t = 0;
    this.fineX = 0;
    this.w = 0;
    this.readBuffer = 0;

    this.scanline = 261; // pre-render line
    this.dot = 0;
    this.frame = 0;
    this.nmiPending = false;
    this._suppressVblank = false;

    this.vram.fill(0);
    this.oam.fill(0);
    this.palette.fill(0);

    this.indexedFrame.fill(0);
    this._fillRgbFromIndexed();

    this._bgColors.fill(0);
    this._bgCache.s = -1;
    this._bgCache.v = -1;
    this._bgCache.ctrl = -1;
    this._bgCache.low = 0;
    this._bgCache.high = 0;
    this._bgCache.palette = 0;

    this._sprCount = 0;
    this._sprLine = -1;
    this._sprValid = false;
  }

  /** Current nametable mirroring: mapper's arrangement if present, else local. */
  get mirroring() {
    if (this.mapper) {
      const m = this.mapper.mirroring;
      if (m === 'horizontal' || m === 'vertical') return m;
    }
    return this._mirroring;
  }

  set mirroring(value) {
    this._mirroring = normalizeMirroring(value);
  }

  // ---------------------------------------------------------------------------
  // CPU-visible register interface ($2000-$2007)
  // ---------------------------------------------------------------------------

  cpuRead(reg) {
    reg &= 7;
    switch (reg) {
      case 2: {
        // PPUSTATUS: bits 7-5 flags, bits 4-0 read as 0 (no open bus).
        const value = this.status & 0xe0;
        if (this.scanline === 241 && this.dot === 1) this._suppressVblank = true;
        this.status &= ~0x80;
        this.nmiPending = false;
        this.w = 0;
        return value;
      }
      case 4:
        return this.oam[this.oamAddr & 0xff];
      case 7: {
        // PPUDATA
        const addr = this.v & 0x3fff;
        let value;
        if (addr >= 0x3f00) {
          value = this.paletteRead(addr) & 0x3f;
          this.readBuffer = this.ppuBusRead(addr - 0x1000) & 0xff;
        } else {
          value = this.readBuffer;
          this.readBuffer = this.ppuBusRead(addr) & 0xff;
        }
        this.v = (this.v + ((this.ctrl & 0x04) ? 32 : 1)) & 0x7fff;
        return value;
      }
      default:
        return 0;
    }
  }

  cpuWrite(reg, value) {
    reg &= 7;
    value &= 0xff;
    switch (reg) {
      case 0: {
        // PPUCTRL
        const oldNmi = this.ctrl & 0x80;
        this.ctrl = value;
        this.t = (this.t & 0x73ff) | ((value & 0x03) << 10);
        if ((value & 0x80) && !oldNmi && (this.status & 0x80)) {
          this.nmiPending = true;
        }
        break;
      }
      case 1:
        // PPUMASK (colour emphasis bits ignored; greyscale applied on output)
        this.mask = value;
        break;
      case 2:
        // PPUSTATUS is read-only
        break;
      case 3:
        this.oamAddr = value;
        break;
      case 4:
        // OAMDATA: writes increment OAMADDR
        this.oam[this.oamAddr & 0xff] = value;
        this.oamAddr = (this.oamAddr + 1) & 0xff;
        break;
      case 5: {
        // PPUSCROLL
        if (this.w === 0) {
          this.fineX = value & 0x07;
          this.t = (this.t & 0x7fe0) | (value >> 3);
          this.w = 1;
        } else {
          this.t = (this.t & 0x0c1f) | ((value & 0x07) << 12) | ((value >> 3) << 5);
          this.w = 0;
        }
        break;
      }
      case 6: {
        // PPUADDR
        if (this.w === 0) {
          this.t = (this.t & 0x00ff) | ((value & 0x3f) << 8);
          this.w = 1;
        } else {
          this.t = (this.t & 0x7f00) | value;
          this.v = this.t;
          this.w = 0;
        }
        break;
      }
      case 7: {
        // PPUDATA
        const addr = this.v & 0x3fff;
        if (addr >= 0x3f00) {
          this.paletteWrite(addr, value);
        } else {
          this.ppuBusWrite(addr, value);
        }
        this.v = (this.v + ((this.ctrl & 0x04) ? 32 : 1)) & 0x7fff;
        break;
      }
      default:
        break;
    }
  }

  /**
   * OAM DMA: copy 256 bytes starting at the current OAMADDR (wrapping).
   * Instantaneous helper (the 513/514-cycle CPU stall of real OAM DMA is not
   * modeled here; the CPU harness accounts for DMA cycles).
   */
  writeDma(bytesOrPage) {
    if (!bytesOrPage || typeof bytesOrPage.length !== 'number' || bytesOrPage.length < 256) {
      throw new Error('PPU2C02.writeDma requires a 256-byte page/buffer');
    }
    for (let i = 0; i < 256; i++) {
      this.oam[this.oamAddr & 0xff] = bytesOrPage[i] & 0xff;
      this.oamAddr = (this.oamAddr + 1) & 0xff;
    }
  }

  /** Direct OAM byte write (no OAMADDR side effects). */
  writeOAM(addr, value) {
    this.oam[addr & 0xff] = value & 0xff;
  }

  /** Direct OAM byte read. */
  readOAM(addr) {
    return this.oam[addr & 0xff];
  }

  /** Consume a pending NMI edge; returns true if one was pending. */
  consumeNmi() {
    if (!this.nmiPending) return false;
    this.nmiPending = false;
    return true;
  }

  // ---------------------------------------------------------------------------
  // PPU memory map
  // ---------------------------------------------------------------------------

  _paletteIndex(addr) {
    let i = addr & 0x1f;
    if ((i & 0x13) === 0x10) i &= ~0x10; // $10/$14/$18/$1C -> $00/$04/$08/$0C
    return i;
  }

  paletteRead(addr) {
    return this.palette[this._paletteIndex(addr)];
  }

  paletteWrite(addr, value) {
    this.palette[this._paletteIndex(addr)] = value & 0x3f;
  }

  _nametableOffset(addr) {
    const a = addr & 0x0fff;
    if (this.mirroring === 'vertical') {
      return (((a >> 10) & 1) << 10) | (a & 0x03ff);
    }
    return (((a >> 11) & 1) << 10) | (a & 0x03ff);
  }

  /**
   * PPU address-bus read for $0000-$3FFF. Pattern table reads call
   * mapper.ppuRead exactly once (important for MMC2 latches).
   */
  ppuBusRead(addr) {
    addr &= 0x3fff;
    if (addr < 0x2000) {
      if (!this.mapper) return 0;
      return this.mapper.ppuRead(addr) & 0xff;
    }
    if (addr < 0x3f00) {
      return this.vram[this._nametableOffset(addr)];
    }
    return this.paletteRead(addr);
  }

  ppuBusWrite(addr, value) {
    addr &= 0x3fff;
    value &= 0xff;
    if (addr < 0x2000) {
      if (this.mapper && typeof this.mapper.ppuWrite === 'function') {
        this.mapper.ppuWrite(addr, value);
      }
      return;
    }
    if (addr < 0x3f00) {
      this.vram[this._nametableOffset(addr)] = value;
      return;
    }
    this.paletteWrite(addr, value);
  }

  // ---------------------------------------------------------------------------
  // Loopy scroll helpers
  // ---------------------------------------------------------------------------

  _incrementY() {
    let v = this.v & 0x7fff;
    if ((v & 0x7000) !== 0x7000) {
      v = (v + 0x1000) & 0x7fff;
    } else {
      v &= 0x0fff;
      let y = (v & 0x03e0) >> 5;
      if (y === 29) {
        y = 0;
        v ^= 0x0800;
      } else if (y === 31) {
        y = 0;
      } else {
        y++;
      }
      v = (v & 0x7c1f) | (y << 5);
    }
    this.v = v;
  }

  _copyHorizontal() {
    this.v = (this.v & 0x7be0) | (this.t & 0x041f);
  }

  _copyVertical() {
    this.v = (this.v & 0x041f) | (this.t & 0x7be0);
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  _fetchBgTile(s) {
    const v = this.v;
    const ctrl = this.ctrl;
    const baseCol = v & 0x1f;
    const total = baseCol + s;
    const col = total & 0x1f;
    const ntX = ((v >> 10) & 1) ^ ((total >> 5) & 1);
    const ntY = (v >> 11) & 1;
    const coarseY = (v >> 5) & 0x1f;
    const fineY = (v >> 12) & 0x07;

    const ntAddr = 0x2000 | (ntY << 11) | (ntX << 10) | (coarseY << 5) | col;
    const tile = this.ppuBusRead(ntAddr);
    const attrAddr = 0x23c0 | (ntY << 11) | (ntX << 10) | ((coarseY >> 2) << 3) | (col >> 2);
    const attr = this.ppuBusRead(attrAddr);
    const shift = ((coarseY & 2) << 1) | (col & 2);
    const pal = (attr >> shift) & 3;
    const patBase = (ctrl & 0x10) ? 0x1000 : 0x0000;
    const patAddr = patBase | (tile << 4) | fineY;
    // Low byte then high byte: for tile $FD/$FE the high-byte address falls in
    // $xxD8-$xxDF / $xxE8-$xxEF and triggers the MMC2 latch AFTER returning.
    const low = this.ppuBusRead(patAddr);
    const high = this.ppuBusRead(patAddr + 8);

    const colors = this._bgColors;
    for (let i = 0; i < 8; i++) {
      const bit = 7 - i;
      colors[i] = ((low >> bit) & 1) | (((high >> bit) & 1) << 1);
    }
    const cache = this._bgCache;
    cache.s = s;
    cache.v = v;
    cache.ctrl = ctrl;
    cache.low = low;
    cache.high = high;
    cache.palette = pal;
  }

  _prepareSpritesForLine(line) {
    this._sprLine = line;
    this._sprValid = true;
    this._sprCount = 0;
    if (line < 0 || line >= SCREEN_HEIGHT) return;

    const height = (this.ctrl & 0x20) ? 16 : 8;
    const oam = this.oam;
    let count = 0;

    for (let i = 0; i < 64; i++) {
      const base = i * 4;
      const sy = oam[base];
      const row = line - (sy + 1); // NES sprite Y is top minus one
      if (row < 0 || row >= height) continue;
      if (count >= 8) {
        this.status |= 0x20; // approximate sprite overflow
        break;
      }

      const tile = oam[base + 1];
      const attr = oam[base + 2];
      const sx = oam[base + 3];
      const flipV = (attr & 0x80) !== 0;
      const flipH = (attr & 0x40) !== 0;
      const pal = attr & 0x03;
      const priority = (attr & 0x20) !== 0;

      let low;
      let high;
      if (height === 8) {
        const patBase = (this.ctrl & 0x08) ? 0x1000 : 0x0000;
        const r = flipV ? 7 - row : row;
        const addr = patBase | (tile << 4) | r;
        low = this.ppuBusRead(addr);
        high = this.ppuBusRead(addr + 8);
      } else {
        // 8x16: tile index bit 0 selects pattern table; bit 0 ignored for tile.
        const patBase = (tile & 1) ? 0x1000 : 0x0000;
        const tileNum = tile & 0xfe;
        const r = flipV ? 15 - row : row;
        const t2 = tileNum + (r >= 8 ? 1 : 0);
        const r2 = r & 7;
        const addr = patBase | (t2 << 4) | r2;
        low = this.ppuBusRead(addr);
        high = this.ppuBusRead(addr + 8);
      }

      const entry = this._sprEntries[count];
      entry.index = i;
      entry.x = sx;
      entry.palette = pal;
      entry.priority = priority;
      const colors = entry.colors;
      for (let col = 0; col < 8; col++) {
        const srcCol = flipH ? 7 - col : col;
        const bit = 7 - srcCol;
        colors[col] = ((low >> bit) & 1) | (((high >> bit) & 1) << 1);
      }
      count++;
    }
    this._sprCount = count;
  }

  _renderPixel(x) {
    const line = this.scanline;
    const pixelOffset = line * SCREEN_WIDTH + x;
    const mask = this.mask;
    let colorIndex;

    if (!(mask & 0x18)) {
      // Rendering disabled: universal backdrop.
      colorIndex = this.palette[0] & 0x3f;
      if (mask & 0x01) colorIndex &= 0x30;
      this._bgCache.s = -1;
    } else {
      const v = this.v;
      const ctrl = this.ctrl;
      const s = (this.fineX + x) >> 3;
      const cache = this._bgCache;
      if (s !== cache.s || v !== cache.v || ctrl !== cache.ctrl) {
        this._fetchBgTile(s);
      }
      const px = (this.fineX + x) & 7;
      const bgColorRaw = this._bgColors[px];
      const bgPal = cache.palette;
      const showBg = (mask & 0x08) !== 0 && (x >= 8 || (mask & 0x02) !== 0);
      const bgColor = showBg ? bgColorRaw : 0;

      if (!this._sprValid || this._sprLine !== line) {
        this._prepareSpritesForLine(line);
      }

      let sprColor = 0;
      let sprPal = 0;
      let sprPriority = false;
      let sprite0Opaque = false;
      if ((mask & 0x10) !== 0 && (x >= 8 || (mask & 0x04) !== 0)) {
        const entries = this._sprEntries;
        const count = this._sprCount;
        for (let i = 0; i < count; i++) {
          const e = entries[i];
          const dx = x - e.x;
          if (dx >= 0 && dx < 8) {
            const c = e.colors[dx];
            if (c !== 0) {
              sprColor = c;
              sprPal = e.palette;
              sprPriority = e.priority;
              sprite0Opaque = e.index === 0;
              break;
            }
          }
        }
      }

      if (sprite0Opaque && bgColor !== 0) {
        this.status |= 0x40;
      }

      if (sprColor !== 0 && !(sprPriority && bgColor !== 0)) {
        colorIndex = this.palette[0x10 + sprPal * 4 + sprColor] & 0x3f;
      } else if (bgColor !== 0) {
        colorIndex = this.palette[bgPal * 4 + bgColor] & 0x3f;
      } else {
        colorIndex = this.palette[0] & 0x3f;
      }
      if (mask & 0x01) colorIndex &= 0x30;
    }

    this.indexedFrame[pixelOffset] = colorIndex;
    const rgbOff = pixelOffset * 3;
    const palOff = colorIndex * 3;
    this.rgbFrame[rgbOff] = PALETTE_RGB_FLAT[palOff];
    this.rgbFrame[rgbOff + 1] = PALETTE_RGB_FLAT[palOff + 1];
    this.rgbFrame[rgbOff + 2] = PALETTE_RGB_FLAT[palOff + 2];
  }

  _fillRgbFromIndexed() {
    const idx = this.indexedFrame;
    const rgb = this.rgbFrame;
    for (let p = 0, o = 0; p < FRAMEBUFFER_PIXELS; p++, o += 3) {
      const palOff = (idx[p] & 0x3f) * 3;
      rgb[o] = PALETTE_RGB_FLAT[palOff];
      rgb[o + 1] = PALETTE_RGB_FLAT[palOff + 1];
      rgb[o + 2] = PALETTE_RGB_FLAT[palOff + 2];
    }
  }

  // ---------------------------------------------------------------------------
  // Timing
  // ---------------------------------------------------------------------------

  /** Advance the PPU by one dot (processing the current dot's events). */
  tickDot() {
    const line = this.scanline;
    const dot = this.dot;
    const rendering = (this.mask & 0x18) !== 0;

    if (line < 240) {
      if (dot < 256) {
        this._renderPixel(dot);
      } else if (dot === 256) {
        if (rendering) this._incrementY();
      } else if (dot === 257) {
        if (rendering) {
          this._copyHorizontal();
          const nextLine = line + 1;
          if (nextLine < 240) this._prepareSpritesForLine(nextLine);
        }
      }
    } else if (line === 261) {
      if (dot === 1) {
        // Pre-render: clear vblank, sprite 0 hit, sprite overflow and NMI latch.
        this.status &= ~0xe0;
        this.nmiPending = false;
      } else if (dot === 256) {
        if (rendering) this._incrementY();
      } else if (dot === 257) {
        if (rendering) {
          this._copyHorizontal();
          this._prepareSpritesForLine(0);
        }
      } else if (dot >= 280 && dot <= 304) {
        if (rendering) this._copyVertical();
      }
    } else if (line === 241) {
      if (dot === 0) {
        this._suppressVblank = false;
      } else if (dot === 1) {
        if (!this._suppressVblank) {
          this.status |= 0x80;
          if (this.ctrl & 0x80) this.nmiPending = true;
        }
        this._suppressVblank = false;
      }
    }

    this.dot++;
    if (this.dot > 340) {
      this.dot = 0;
      this.scanline++;
      if (this.scanline > 261) {
        this.scanline = 0;
        this.frame++;
      }
    }
  }

  /** Advance the PPU by one CPU cycle (3 PPU dots on NTSC). */
  tickCpuCycle() {
    this.tickDot();
    this.tickDot();
    this.tickDot();
  }

  // ---------------------------------------------------------------------------
  // Framebuffer access
  // ---------------------------------------------------------------------------

  /** RGB24 framebuffer (Buffer, 256 * 240 * 3 bytes). Internal buffer; read-only. */
  getFrameRgb() {
    return this.rgbFrame;
  }

  /** Indexed master-palette framebuffer (Uint8Array 256*240). Internal; read-only. */
  getFrameIndexed() {
    return this.indexedFrame;
  }

  // ---------------------------------------------------------------------------
  // State save/load
  // ---------------------------------------------------------------------------

  getState() {
    return {
      version: 1,
      ctrl: this.ctrl,
      mask: this.mask,
      status: this.status,
      oamAddr: this.oamAddr,
      v: this.v,
      t: this.t,
      fineX: this.fineX,
      w: this.w,
      readBuffer: this.readBuffer,
      scanline: this.scanline,
      dot: this.dot,
      frame: this.frame,
      nmiPending: this.nmiPending ? 1 : 0,
      suppressVblank: this._suppressVblank ? 1 : 0,
      mirroring: this._mirroring,
      vram: encodeBytes(this.vram),
      oam: encodeBytes(this.oam),
      palette: encodeBytes(this.palette),
      indexedFrame: encodeBytes(this.indexedFrame),
      bgCache: {
        s: this._bgCache.s,
        v: this._bgCache.v,
        ctrl: this._bgCache.ctrl,
        low: this._bgCache.low,
        high: this._bgCache.high,
        palette: this._bgCache.palette,
        colors: Array.from(this._bgColors),
      },
      sprites: {
        line: this._sprLine,
        valid: this._sprValid ? 1 : 0,
        count: this._sprCount,
        entries: this._sprEntries.slice(0, this._sprCount).map((e) => ({
          index: e.index,
          x: e.x,
          palette: e.palette,
          priority: e.priority ? 1 : 0,
          colors: Array.from(e.colors),
        })),
      },
    };
  }

  setState(state) {
    if (!state || typeof state !== 'object') {
      throw new TypeError('PPU2C02.setState: state must be an object');
    }
    if (state.version !== undefined && state.version !== 1) {
      throw new Error(`PPU2C02.setState: unsupported state version ${state.version}`);
    }
    this.ctrl = state.ctrl & 0xff;
    this.mask = state.mask & 0xff;
    this.status = state.status & 0xff;
    this.oamAddr = state.oamAddr & 0xff;
    this.v = state.v & 0x7fff;
    this.t = state.t & 0x7fff;
    this.fineX = state.fineX & 0x07;
    this.w = state.w & 1;
    this.readBuffer = state.readBuffer & 0xff;
    this.scanline = state.scanline & 0xff;
    this.dot = state.dot & 0x1ff;
    this.frame = state.frame >>> 0;
    this.nmiPending = !!state.nmiPending;
    this._suppressVblank = !!state.suppressVblank;
    if (state.mirroring !== undefined) this._mirroring = normalizeMirroring(state.mirroring);

    decodeBytes(state.vram, this.vram, 'vram');
    decodeBytes(state.oam, this.oam, 'oam');
    decodeBytes(state.palette, this.palette, 'palette');
    decodeBytes(state.indexedFrame, this.indexedFrame, 'indexedFrame');

    const bg = state.bgCache || {};
    this._bgCache.s = bg.s === undefined ? -1 : bg.s;
    this._bgCache.v = bg.v === undefined ? -1 : bg.v;
    this._bgCache.ctrl = bg.ctrl === undefined ? -1 : bg.ctrl;
    this._bgCache.low = bg.low & 0xff;
    this._bgCache.high = bg.high & 0xff;
    this._bgCache.palette = bg.palette & 0x03;
    this._bgColors.fill(0);
    if (Array.isArray(bg.colors)) {
      for (let i = 0; i < 8 && i < bg.colors.length; i++) this._bgColors[i] = bg.colors[i] & 0x03;
    }

    const spr = state.sprites || {};
    this._sprLine = spr.line === undefined ? -1 : spr.line;
    this._sprValid = !!spr.valid;
    this._sprCount = 0;
    const entries = Array.isArray(spr.entries) ? spr.entries : [];
    const count = Math.min(entries.length, 8);
    for (let i = 0; i < count; i++) {
      const src = entries[i];
      const e = this._sprEntries[i];
      e.index = src.index & 0xff;
      e.x = src.x & 0xff;
      e.palette = src.palette & 0x03;
      e.priority = !!src.priority;
      e.colors.fill(0);
      if (Array.isArray(src.colors)) {
        for (let c = 0; c < 8 && c < src.colors.length; c++) e.colors[c] = src.colors[c] & 0x03;
      }
    }
    this._sprCount = count;

    this._fillRgbFromIndexed();
  }
}

export default PPU2C02;
