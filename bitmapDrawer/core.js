/*
 * Bssembler Asset Studio - pure format/data helpers.
 *
 * Works both in the browser (window.BssAssetCore) and in Node (module.exports)
 * so packing/export logic can be unit-tested without a DOM.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BssAssetCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Exact constants from emulator.js.
  var SHADE_FACTORS = Object.freeze([256, 220, 184, 150, 118, 88, 62, 42]);
  var ROM_BANK_SIZE = 65536;
  var ROM_BANK_COUNT = 256;
  var TXCOL_WIDTH = 16;
  var TXCOL_HEIGHT = 16;
  var TXCOL_BYTES = 176; // 16 * 3 palette bytes + 16 * 8 packed pixel bytes
  var TEXPOLY_HEADER_BYTES = 8;

  // Built-in COL palette (0-15) from emulator.js.
  var BUILTIN_PALETTE_HEX = Object.freeze([
    '#000000', '#626262', '#898989', '#adadad',
    '#ffffff', '#9f4e44', '#cb7e75', '#6d5412',
    '#a1683c', '#c9d487', '#9ae29b', '#5cab5e',
    '#6abfc6', '#887ecb', '#50459b', '#a057a3'
  ]);

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function clamp(value, lo, hi) {
    value = Number(value);
    if (!Number.isFinite(value)) return lo;
    return value < lo ? lo : value > hi ? hi : value;
  }

  function clampByte(value) {
    return clamp(Math.round(Number(value) || 0), 0, 255);
  }

  function isPowerOfTwo(value) {
    return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
  }

  function isValidTexpolySize(value) {
    return isPowerOfTwo(value) && value >= 2 && value <= 256;
  }

  function parseHexColor(hex) {
    if (typeof hex !== 'string') return null;
    var s = hex.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(s)) {
      s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    }
    if (!/^[0-9a-fA-F]{6}$/.test(s)) return null;
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16)
    ];
  }

  function hexToRgb(hex) {
    var rgb = parseHexColor(hex);
    if (!rgb) throw new Error('Invalid color: ' + hex);
    return rgb;
  }

  function rgbToHex(r, g, b) {
    function part(v) {
      return clampByte(v).toString(16).padStart(2, '0');
    }
    return '#' + part(r) + part(g) + part(b);
  }

  function clonePalette(palette) {
    return palette.map(function (c) { return [c[0], c[1], c[2]]; });
  }

  function paletteFromHex(list) {
    return list.map(hexToRgb);
  }

  function shadeChannel(channel, shade) {
    var index = clamp(Math.trunc(Number(shade) || 0), 0, 7);
    return Math.min(255, Math.round((Number(channel) || 0) * SHADE_FACTORS[index] / 256));
  }

  function shadeRgb(rgb, shade) {
    return [shadeChannel(rgb[0], shade), shadeChannel(rgb[1], shade), shadeChannel(rgb[2], shade)];
  }

  function shadePalette(palette, shade) {
    return palette.map(function (c) { return shadeRgb(c, shade); });
  }

  function shallowHexPalette(palette) {
    return palette.map(function (c) { return rgbToHex(c[0], c[1], c[2]); });
  }

  // Preset palettes. "builtin" preserves the exact Bssembler COL 0-15 order
  // for 16 colors; 2/4 color variants pick practical high-contrast subsets.
  // Counts are powers of two from 2 to 256 (8bpp = 256 colors).
  function makePresetPalette(name, count) {
    var n = Number(count);
    if (!isPowerOfTwo(n) || n < 2 || n > 256) n = 16;
    count = n;
    var i, out = [];
    if (name === 'grayscale') {
      for (i = 0; i < count; i++) {
        var v = Math.round(i * 255 / (count - 1));
        out.push([v, v, v]);
      }
      return out;
    }
    if (name === 'rainbow') {
      for (i = 0; i < count; i++) {
        var h = (i * 360 / count) % 360;
        out.push(hsvToRgb(h, 0.78, 1));
      }
      return out;
    }
    if (name === 'bssembler' || name === 'builtin') {
      if (count === 16) return paletteFromHex(BUILTIN_PALETTE_HEX);
      if (count === 4) {
        return [
          [0, 0, 0], [255, 255, 255],
          [159, 78, 68], [106, 191, 198]
        ];
      }
      if (count === 2) return [[0, 0, 0], [255, 255, 255]];
      // Larger palettes (8bpp etc.): start with the 16 built-in COL entries,
      // then fill the remainder with a grayscale ramp so every index is usable.
      out = paletteFromHex(BUILTIN_PALETTE_HEX).slice(0, Math.min(16, count));
      for (i = out.length; i < count; i++) {
        var g = Math.round((i - out.length) * 255 / Math.max(1, count - out.length - 1));
        out.push([g, g, g]);
      }
      return out;
    }
    // Fallback to built-in.
    return makePresetPalette('builtin', count);
  }

  function hsvToRgb(h, s, v) {
    var c = v * s;
    var hp = (h % 360) / 60;
    var x = c * (1 - Math.abs((hp % 2) - 1));
    var r = 0, g = 0, b = 0;
    if (hp >= 0 && hp < 1) { r = c; g = x; }
    else if (hp < 2) { r = x; g = c; }
    else if (hp < 3) { g = c; b = x; }
    else if (hp < 4) { g = x; b = c; }
    else if (hp < 5) { r = x; b = c; }
    else { r = c; b = x; }
    var m = v - c;
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
  }

  // ---------------------------------------------------------------------------
  // Base64 (pure JS so it behaves identically in browser and Node)
  // ---------------------------------------------------------------------------

  var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var B64_LOOKUP = (function () {
    var table = new Int16Array(128).fill(-1);
    for (var i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i;
    return table;
  })();

  function base64Encode(bytes) {
    var src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    var out = '';
    for (var i = 0; i < src.length; i += 3) {
      var b0 = src[i];
      var has1 = i + 1 < src.length;
      var has2 = i + 2 < src.length;
      var b1 = has1 ? src[i + 1] : 0;
      var b2 = has2 ? src[i + 2] : 0;
      out += B64_ALPHABET[b0 >> 2];
      out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
      out += has1 ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      out += has2 ? B64_ALPHABET[b2 & 63] : '=';
    }
    return out;
  }

  function base64Decode(text) {
    var clean = String(text == null ? '' : text).replace(/\s+/g, '');
    if (clean.length === 0) return new Uint8Array(0);
    if (clean.length % 4 !== 0) throw new Error('Invalid base64 length');
    var out = new Uint8Array((clean.length / 4) * 3);
    var outPos = 0;
    for (var i = 0; i < clean.length; i += 4) {
      var c0 = clean.charCodeAt(i);
      var c1 = clean.charCodeAt(i + 1);
      var c2 = clean.charCodeAt(i + 2);
      var c3 = clean.charCodeAt(i + 3);
      var isLast = i + 4 === clean.length;
      var pad2 = c2 === 61; // '='
      var pad3 = c3 === 61;
      if (pad2 && !pad3 && !isLast) throw new Error('Invalid base64 padding');
      if ((pad2 || pad3) && !isLast) throw new Error('Invalid base64 padding');
      if (pad2 && !pad3) throw new Error('Invalid base64 padding');
      var v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
      var v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
      var v2 = pad2 ? 0 : (c2 < 128 ? B64_LOOKUP[c2] : -1);
      var v3 = pad3 ? 0 : (c3 < 128 ? B64_LOOKUP[c3] : -1);
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new Error('Invalid base64 character');
      var triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      out[outPos++] = (triple >> 16) & 255;
      if (!pad2) out[outPos++] = (triple >> 8) & 255;
      if (!pad3) out[outPos++] = triple & 255;
    }
    return out.subarray(0, outPos);
  }

  // ---------------------------------------------------------------------------
  // 1bpp continuous stream (BMP / TEX16) - no per-row padding
  // ---------------------------------------------------------------------------

  function packBits1bppContinuous(pixels, width, height) {
    var totalBits = width * height;
    var out = new Uint8Array(Math.ceil(totalBits / 8));
    for (var i = 0; i < totalBits; i++) {
      if (pixels[i]) out[i >> 3] |= 1 << (7 - (i & 7));
    }
    return out;
  }

  function unpackBits1bppContinuous(bytes, width, height) {
    var totalBits = width * height;
    var out = new Uint8Array(totalBits);
    for (var i = 0; i < totalBits; i++) {
      var byte = bytes[i >> 3] || 0;
      out[i] = (byte >> (7 - (i & 7))) & 1;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Row-aligned packing for TEXPOLY (1/2/4/8 bpp, MSB-first) and TXCOL (4bpp)
  // ---------------------------------------------------------------------------

  function rowBytesFor(width, bpp) {
    return ((width * bpp) + 7) >> 3;
  }

  function packRows(pixels, width, height, bpp) {
    if (bpp !== 1 && bpp !== 2 && bpp !== 4 && bpp !== 8) throw new Error('Unsupported bpp: ' + bpp);
    var rowBytes = rowBytesFor(width, bpp);
    var out = new Uint8Array(rowBytes * height);
    var mask = (1 << bpp) - 1;
    for (var y = 0; y < height; y++) {
      var rowBase = y * rowBytes;
      var pixBase = y * width;
      for (var x = 0; x < width; x++) {
        var value = (pixels[pixBase + x] || 0) & mask;
        if (bpp === 8) {
          out[rowBase + x] = value;
          continue;
        }
        var bitPos = x * bpp;
        var byteIndex = rowBase + (bitPos >> 3);
        var shift = 8 - bpp - (bitPos & 7);
        out[byteIndex] |= value << shift;
      }
    }
    return out;
  }

  function unpackRows(bytes, width, height, bpp, offset) {
    if (bpp !== 1 && bpp !== 2 && bpp !== 4 && bpp !== 8) throw new Error('Unsupported bpp: ' + bpp);
    offset = offset || 0;
    var rowBytes = rowBytesFor(width, bpp);
    var out = new Uint8Array(width * height);
    var mask = (1 << bpp) - 1;
    for (var y = 0; y < height; y++) {
      var rowBase = offset + y * rowBytes;
      var pixBase = y * width;
      for (var x = 0; x < width; x++) {
        if (bpp === 8) {
          out[pixBase + x] = (bytes[rowBase + x] || 0) & 255;
          continue;
        }
        var bitPos = x * bpp;
        var byte = bytes[rowBase + (bitPos >> 3)] || 0;
        var shift = 8 - bpp - (bitPos & 7);
        out[pixBase + x] = (byte >> shift) & mask;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // TXCOL 16x16 4bpp block (176 bytes)
  // ---------------------------------------------------------------------------

  function packTxcolBlock(pixels, palette) {
    if (!palette || palette.length < 16) throw new Error('TXCOL needs a 16-entry RGB palette');
    if (!pixels || pixels.length < TXCOL_WIDTH * TXCOL_HEIGHT) throw new Error('TXCOL needs a 16x16 grid');
    var out = new Uint8Array(TXCOL_BYTES);
    for (var i = 0; i < 16; i++) {
      out[i * 3] = clampByte(palette[i][0]);
      out[i * 3 + 1] = clampByte(palette[i][1]);
      out[i * 3 + 2] = clampByte(palette[i][2]);
    }
    for (var y = 0; y < TXCOL_HEIGHT; y++) {
      var rowBase = 48 + y * 8;
      for (var x = 0; x < TXCOL_WIDTH; x++) {
        var value = (pixels[y * TXCOL_WIDTH + x] || 0) & 15;
        var idx = rowBase + (x >> 1);
        if (x & 1) out[idx] |= value;
        else out[idx] |= value << 4;
      }
    }
    return out;
  }

  function unpackTxcolBlock(bytes) {
    if (!bytes || bytes.length < TXCOL_BYTES) throw new Error('TXCOL block requires 176 bytes');
    var src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    var palette = [];
    for (var i = 0; i < 16; i++) {
      palette.push([src[i * 3], src[i * 3 + 1], src[i * 3 + 2]]);
    }
    var pixels = unpackRows(src, TXCOL_WIDTH, TXCOL_HEIGHT, 4, 48);
    return { palette: palette, pixels: pixels, bytes: src.slice(0, TXCOL_BYTES) };
  }

  // ---------------------------------------------------------------------------
  // TEXPOLY texture block
  // ---------------------------------------------------------------------------

  function texpolyModeForBpp(bpp) {
    return bpp === 1 ? 0 : bpp === 2 ? 1 : bpp === 4 ? 2 : bpp === 8 ? 3 : -1;
  }

  function texpolyBppForMode(mode) {
    return mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : mode === 3 ? 8 : 0;
  }

  function parseTransparentIndex(value, colors) {
    if (value === null || value === undefined || value === '' || value === false) return null;
    var idx = Number(value);
    if (!Number.isInteger(idx) || idx < 0 || idx >= colors) {
      throw new Error('TEXPOLY transparent index must be an integer from 0 to ' + (colors - 1));
    }
    return idx;
  }

  function buildTexpolyBlock(options) {
    var width = Number(options.width);
    var height = Number(options.height);
    var bpp = Number(options.bpp);
    if (!isValidTexpolySize(width) || !isValidTexpolySize(height)) {
      throw new Error('TEXPOLY width/height must be powers of two from 2 to 256');
    }
    var mode = texpolyModeForBpp(bpp);
    if (mode < 0) throw new Error('TEXPOLY bpp must be 1, 2, 4 or 8');
    var colors = 1 << bpp;
    var transparentIndex = parseTransparentIndex(options.transparentIndex, colors);
    if (!options.palette || options.palette.length < colors) {
      throw new Error('TEXPOLY needs ' + colors + ' palette entries for ' + bpp + 'bpp');
    }
    if (!options.pixels || options.pixels.length < width * height) {
      throw new Error('TEXPOLY pixel grid size does not match ' + width + 'x' + height);
    }
    var paletteOffset = TEXPOLY_HEADER_BYTES; // default layout: 8
    var paletteBytes = colors * 3;
    var dataOffset = paletteOffset + paletteBytes;
    var rowBytes = rowBytesFor(width, bpp);
    var packed = packRows(options.pixels, width, height, bpp);
    var pixelBytes = packed.length;
    var blockBytes = dataOffset + pixelBytes;
    var out = new Uint8Array(blockBytes);
    // Byte 0: bits 0-1 = mode, bit 7 = color-key enabled. Byte 3 = color-key index.
    out[0] = mode | (transparentIndex !== null ? 0x80 : 0);
    out[1] = Math.log2(width) | 0;
    out[2] = Math.log2(height) | 0;
    out[3] = transparentIndex !== null ? transparentIndex : 0;
    out[4] = paletteOffset & 255;
    out[5] = (paletteOffset >> 8) & 255;
    out[6] = dataOffset & 255;
    out[7] = (dataOffset >> 8) & 255;
    for (var i = 0; i < colors; i++) {
      var p = paletteOffset + i * 3;
      out[p] = clampByte(options.palette[i][0]);
      out[p + 1] = clampByte(options.palette[i][1]);
      out[p + 2] = clampByte(options.palette[i][2]);
    }
    out.set(packed, dataOffset);
    var meta = {
      mode: mode,
      bpp: bpp,
      width: width,
      height: height,
      logW: Math.log2(width) | 0,
      logH: Math.log2(height) | 0,
      colors: colors,
      paletteOffset: paletteOffset,
      dataOffset: dataOffset,
      paletteBytes: paletteBytes,
      rowBytes: rowBytes,
      pixelBytes: pixelBytes,
      blockBytes: blockBytes,
      transparentIndex: transparentIndex,
      alphaEnabled: transparentIndex !== null
    };
    return { bytes: out, meta: meta };
  }

  // Parses a TEXPOLY block from a 64 KB ROM bank image (missing bytes read as 0).
  function parseTexpolyBlock(bankBytes, offset) {
    var src = bankBytes instanceof Uint8Array ? bankBytes : Uint8Array.from(bankBytes || []);
    offset = offset == null ? 0 : Number(offset);
    if (!Number.isInteger(offset) || offset < 0) {
      return { ok: false, error: 'Invalid ROM offset' };
    }
    if (offset + TEXPOLY_HEADER_BYTES > ROM_BANK_SIZE) {
      return { ok: false, error: 'No room for the 8-byte header at offset ' + offset };
    }
    function getByte(abs) {
      if (abs < 0 || abs >= ROM_BANK_SIZE) return 0;
      return abs < src.length ? src[abs] : 0;
    }
    var rawMode = getByte(offset);
    var mode = rawMode & 3;
    var alphaEnabled = (rawMode & 0x80) !== 0;
    if (rawMode & 0x7C) {
      return { ok: false, error: 'Invalid TEXPOLY mode byte ' + rawMode + ' (reserved bits 2-6 must be 0)' };
    }
    var logW = getByte(offset + 1);
    var logH = getByte(offset + 2);
    if (logW < 1 || logW > 8) {
      return { ok: false, error: 'Invalid log2(width) ' + logW + ' (expected 1..8)' };
    }
    if (logH < 1 || logH > 8) {
      return { ok: false, error: 'Invalid log2(height) ' + logH + ' (expected 1..8)' };
    }
    var width = 1 << logW;
    var height = 1 << logH;
    var bpp = texpolyBppForMode(mode);
    var colors = 1 << bpp;
    var transparentIndex = null;
    if (alphaEnabled) {
      transparentIndex = getByte(offset + 3);
      if (transparentIndex >= colors) {
        return { ok: false, error: 'TEXPOLY transparent index ' + transparentIndex + ' is outside the ' + colors + '-color palette' };
      }
    }
    var paletteOffset = getByte(offset + 4) | (getByte(offset + 5) << 8);
    var dataOffset = getByte(offset + 6) | (getByte(offset + 7) << 8);
    var paletteBytes = colors * 3;
    var rowBytes = rowBytesFor(width, bpp);
    var pixelBytes = rowBytes * height;
    if (offset + paletteOffset + paletteBytes > ROM_BANK_SIZE) {
      return { ok: false, error: 'Palette at offset ' + paletteOffset + ' (' + paletteBytes + ' bytes) runs past the 64 KB bank' };
    }
    if (offset + dataOffset + pixelBytes > ROM_BANK_SIZE) {
      return { ok: false, error: 'Pixel data at offset ' + dataOffset + ' (' + pixelBytes + ' bytes) runs past the 64 KB bank' };
    }
    var palette = [];
    for (var i = 0; i < colors; i++) {
      var p = offset + paletteOffset + i * 3;
      palette.push([getByte(p), getByte(p + 1), getByte(p + 2)]);
    }
    var pixels = new Uint8Array(width * height);
    for (var y = 0; y < height; y++) {
      var rowBase = offset + dataOffset + y * rowBytes;
      for (var x = 0; x < width; x++) {
        if (bpp === 8) {
          pixels[y * width + x] = getByte(rowBase + x) & 255;
          continue;
        }
        var bitPos = x * bpp;
        var byte = getByte(rowBase + (bitPos >> 3));
        var shift = 8 - bpp - (bitPos & 7);
        pixels[y * width + x] = (byte >> shift) & ((1 << bpp) - 1);
      }
    }
    return {
      ok: true,
      width: width,
      height: height,
      logW: logW,
      logH: logH,
      bpp: bpp,
      mode: mode,
      colors: colors,
      palette: palette,
      pixels: pixels,
      paletteOffset: paletteOffset,
      dataOffset: dataOffset,
      paletteBytes: paletteBytes,
      rowBytes: rowBytes,
      pixelBytes: pixelBytes,
      // Canonical default-layout block size (what this editor exports).
      blockBytes: TEXPOLY_HEADER_BYTES + paletteBytes + pixelBytes,
      // Extent used by the imported header (may include custom padding).
      sourceExtent: Math.max(
        TEXPOLY_HEADER_BYTES,
        paletteOffset + paletteBytes,
        dataOffset + pixelBytes
      ),
      transparentIndex: transparentIndex,
      alphaEnabled: alphaEnabled,
      reservedByte: getByte(offset + 3)
    };
  }

  // ---------------------------------------------------------------------------
  // BSROM 1 text format
  // ---------------------------------------------------------------------------

  function buildBsrom(options) {
    var bank = Number(options.bank);
    var offset = Number(options.offset);
    var bytes = options.bytes instanceof Uint8Array ? options.bytes : Uint8Array.from(options.bytes || []);
    if (!Number.isInteger(bank) || bank < 0 || bank >= ROM_BANK_COUNT) {
      throw new Error('ROM bank must be an integer from 0 to 255');
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > ROM_BANK_SIZE - 1) {
      throw new Error('Bank offset must be an integer from 0 to 65535');
    }
    if (bytes.length === 0) {
      throw new Error('Cannot build a ROM block from zero bytes');
    }
    if (offset + bytes.length > ROM_BANK_SIZE) {
      throw new Error('Block (' + bytes.length + ' bytes) at offset ' + offset + ' exceeds the 64 KB bank boundary');
    }
    var bankImage = new Uint8Array(offset + bytes.length);
    bankImage.set(bytes, offset);
    var last = bankImage.length - 1;
    while (last >= 0 && bankImage[last] === 0) last--;
    var bankLength = last + 1;
    var lines = ['BSROM 1', '; Bssembler banked ROM image (256 banks x 64 KB)'];
    if (options.comment) {
      String(options.comment).split(/\r?\n/).forEach(function (line) {
        var trimmed = line.trim();
        if (trimmed) lines.push('; ' + trimmed);
      });
    }
    if (bankLength > 0) {
      lines.push('BANK ' + bank + ' ' + bankLength);
      var b64 = base64Encode(bankImage.subarray(0, bankLength));
      for (var i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
    }
    return {
      text: lines.join('\n') + '\n',
      bank: bank,
      offset: offset,
      bankLength: bankLength,
      endOffset: offset + bytes.length,
      trimmedTrailingZeros: (offset + bytes.length) - bankLength
    };
  }

  function parseBsrom(text) {
    var cleaned = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    var rawLines = cleaned.split(/\r?\n/);
    var firstLine = null;
    for (var i = 0; i < rawLines.length; i++) {
      var t = rawLines[i].trim();
      if (t !== '' && !t.startsWith(';')) { firstLine = t; break; }
    }
    if (!firstLine) throw new Error('Empty ROM file');
    if (!/^BSROM\s+1$/i.test(firstLine)) {
      if (/^[\s01]+$/.test(cleaned) && cleaned.replace(/\s+/g, '').length > 0) {
        throw new Error('Legacy bit-text ROM is not supported here; import a BSROM 1 file');
      }
      throw new Error('Not a BSROM 1 text file');
    }
    var banks = new Map();
    var order = [];
    var declaredLengths = new Map();
    var headerSeen = false;
    var current = null;

    function flush() {
      if (!current) return;
      var decoded;
      try {
        decoded = base64Decode(current.parts.join(''));
      } catch (err) {
        throw new Error('Invalid base64 in bank ' + current.bank + ': ' + err.message);
      }
      if (!banks.has(current.bank)) {
        banks.set(current.bank, new Uint8Array(ROM_BANK_SIZE));
        order.push(current.bank);
      }
      var target = banks.get(current.bank);
      var len = Math.min(current.length, decoded.length, ROM_BANK_SIZE);
      target.set(decoded.subarray(0, len), 0);
      declaredLengths.set(current.bank, current.length);
      current = null;
    }

    for (var li = 0; li < rawLines.length; li++) {
      var trimmed = rawLines[li].trim();
      if (!trimmed || trimmed.startsWith(';')) continue;
      if (!headerSeen) {
        headerSeen = true;
        continue;
      }
      var m = /^BANK\s+(\d+)\s+(\d+)$/i.exec(trimmed);
      if (m) {
        flush();
        var bank = Number(m[1]);
        var len = Number(m[2]);
        if (!Number.isInteger(bank) || bank < 0 || bank >= ROM_BANK_COUNT) {
          throw new Error('Invalid bank number ' + m[1] + ' (expected 0..255)');
        }
        if (!Number.isInteger(len) || len < 0 || len > ROM_BANK_SIZE) {
          throw new Error('Invalid bank length ' + m[2] + ' (expected 0..65536)');
        }
        current = { bank: bank, length: len, parts: [] };
      } else {
        if (!current) throw new Error('Unexpected line before BANK section: ' + trimmed.slice(0, 40));
        current.parts.push(trimmed.replace(/\s+/g, ''));
      }
    }
    flush();
    // A header-only BSROM file is a valid all-zero ROM (no non-empty banks).
    return {
      banks: banks,
      order: order,
      declaredLengths: declaredLengths
    };
  }

  function effectiveBankLength(bankImage) {
    var last = bankImage.length - 1;
    while (last >= 0 && bankImage[last] === 0) last--;
    return last + 1;
  }

  // ---------------------------------------------------------------------------
  // Formatters / snippet builders
  // ---------------------------------------------------------------------------

  function formatHexBytes(bytes, perLine) {
    perLine = perLine == null ? 16 : perLine;
    var src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    var lines = [];
    if (perLine <= 0) {
      for (var j = 0; j < src.length; j++) lines.push(src[j].toString(16).toUpperCase().padStart(2, '0'));
      return lines.join(' ');
    }
    for (var i = 0; i < src.length; i += perLine) {
      var chunk = [];
      for (var k = 0; k < perLine && i + k < src.length; k++) {
        chunk.push(src[i + k].toString(16).toUpperCase().padStart(2, '0'));
      }
      lines.push(chunk.join(' '));
    }
    return lines.join('\n');
  }

  function formatDecimalBytes(bytes, perLine) {
    perLine = perLine == null ? 16 : perLine;
    var src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    var lines = [];
    if (perLine <= 0) return Array.prototype.join.call(src, ' ');
    for (var i = 0; i < src.length; i += perLine) {
      var chunk = [];
      for (var k = 0; k < perLine && i + k < src.length; k++) chunk.push(String(src[i + k]));
      lines.push(chunk.join(' '));
    }
    return lines.join('\n');
  }

  function wrapBase64(text, width) {
    width = width || 76;
    var lines = [];
    for (var i = 0; i < text.length; i += width) lines.push(text.slice(i, i + width));
    return lines.join('\n');
  }

  function makeBmpBscriptLine(width, height, bytes) {
    var arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    var parts = [];
    for (var i = 0; i < arr.length; i++) parts.push(String(arr[i]));
    return 'bmp(' + width + ', ' + height + ', ' + parts.join(', ') + ')';
  }

  function makeBmpAsmSnippet(width, height, bytes, options) {
    options = options || {};
    var wreg = options.wreg == null ? 250 : Number(options.wreg);
    var hreg = options.hreg == null ? 251 : Number(options.hreg);
    var arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    var parts = [];
    for (var i = 0; i < arr.length; i++) parts.push(String(arr[i]));
    var lines = [];
    lines.push('; BMP inline 1bpp bitmap ' + width + 'x' + height + ' - ' + arr.length +
      ' pixel bytes (continuous row-major MSB-first, no row padding)');
    lines.push('; In Bssembly the BMP width/height operands are REGISTER NUMBERS holding the');
    lines.push('; byte dimensions. SET loads an immediate byte; use temp registers that do');
    lines.push('; not clash with registers used by the rest of your program.');
    if (wreg === hreg) {
      lines.push('; WARNING: width and height registers must be different (both are ' + wreg + ')');
    }
    lines.push('SET ' + wreg + ' ' + width);
    lines.push('SET ' + hreg + ' ' + height);
    lines.push('BMP ' + wreg + ' ' + hreg + ' ' + parts.join(' '));
    return lines.join('\n');
  }

  var MAX_TEX16_INLINE_INIT = 256;

  function makeTex16Snippet(options) {
    var width = Number(options.width);
    var height = Number(options.height);
    var x = Number(options.x) || 0;
    var y = Number(options.y) || 0;
    var bytes = options.bytes instanceof Uint8Array ? options.bytes : Uint8Array.from(options.bytes || []);
    var address = Number(options.address) || 0;
    var warning = '';
    if (address < 0 || address > 65535) {
      address = clamp(address, 0, 65535);
      warning = 'requested address was outside 0..65535 and has been clamped';
    }
    if (address + bytes.length > 65536) {
      var requested = address;
      address = Math.max(0, 65536 - bytes.length);
      warning = 'requested address ' + requested + ' + ' + bytes.length +
        ' bytes overflows 16-bit RAM; clamped to ' + address;
    }
    var wantInit = options.includeInit !== false;
    var initIncluded = wantInit && bytes.length > 0 && bytes.length <= MAX_TEX16_INLINE_INIT;
    var initOmitted = wantInit && bytes.length > MAX_TEX16_INLINE_INIT;
    var lines = [];
    lines.push('; TEX16 1bpp texture ' + width + 'x' + height + ' - ' + bytes.length +
      ' packed bytes at RAM address ' + address);
    lines.push('; Continuous row-major MSB-first bitstream (no per-row padding).');
    lines.push('; 1 bits use the current drawing color; 0 bits are transparent.');
    if (warning) lines.push('; NOTE: ' + warning);
    lines.push('; Tip: keep address + ' + bytes.length + ' within your configured RAM height (default 4096 bytes).');
    if (initOmitted) {
      lines.push('; NOTE: initializer omitted for ' + bytes.length + ' bytes (> ' + MAX_TEX16_INLINE_INIT + ').');
      lines.push('; Use the raw byte payload / .bin / BSROM output above (e.g. with ipt16) for large textures.');
    }
    if (initIncluded) {
      lines.push('; The u16 pointer steps through RAM with inc16; a byte variable avoids creating');
      lines.push('; one constant register per pixel byte (the compiler has 256 registers total).');
      lines.push('var TEXPTR:u16 = ' + address + 'u16');
      lines.push('var TEXVAL = 0');
      for (var i = 0; i < bytes.length; i++) {
        lines.push('TEXVAL = ' + bytes[i]);
        lines.push('put16(TEXVAL, TEXPTR)');
        if (i < bytes.length - 1) lines.push('inc16(TEXPTR)');
      }
      lines.push('');
      lines.push('rgb(255, 255, 255) ; choose the drawing color used for 1 bits');
      lines.push('tex16(' + x + ', ' + y + ', ' + width + ', ' + height + ', ' + address + 'u16)');
    } else {
      lines.push('rgb(255, 255, 255) ; choose the drawing color used for 1 bits');
      lines.push('tex16(' + x + ', ' + y + ', ' + width + ', ' + height + ', ' + address + 'u16)');
    }
    return {
      text: lines.join('\n'),
      address: address,
      warning: warning,
      bytesLength: bytes.length,
      initIncluded: initIncluded,
      initOmitted: initOmitted
    };
  }

  function makeTxcolSnippet(options) {
    var bytes = options.bytes instanceof Uint8Array ? options.bytes : Uint8Array.from(options.bytes || []);
    if (bytes.length !== TXCOL_BYTES) throw new Error('TXCOL block must be exactly 176 bytes');
    var address = Number(options.address) || 0;
    var warning = '';
    if (address < 0 || address > 65535) {
      address = clamp(address, 0, 65535);
      warning = 'requested address was outside 0..65535 and has been clamped';
    }
    if (address + TXCOL_BYTES > 65536) {
      var requested = address;
      address = 65536 - TXCOL_BYTES;
      warning = 'requested address ' + requested + ' + 176 bytes overflows 16-bit RAM; clamped to ' + address;
    }
    var x = Number(options.x) || 0;
    var y0 = Number(options.y0) || 0;
    var y1 = Number(options.y1) || 0;
    var w = Number(options.w) || 0;
    var u = Number(options.u) || 0;
    var shade = clamp(Number(options.shade) || 0, 0, 7);
    var lines = [];
    lines.push('; TXCOL 16x16 4bpp texture block - 176 bytes at RAM address ' + address);
    lines.push('; bytes   0..47 : 16 RGB palette entries (3 bytes each)');
    lines.push('; bytes  48..175: 128 packed 4bpp pixels, row-major, high nibble = left pixel');
    if (warning) lines.push('; NOTE: ' + warning);
    lines.push('; The u16 pointer steps through RAM with inc16; a byte variable avoids creating');
    lines.push('; 176 unique u16 address constants (Bscript has 256 registers total).');
    lines.push('var TXCOLPTR:u16 = ' + address + 'u16');
    lines.push('var TXCOLVAL = 0');
    for (var i = 0; i < TXCOL_BYTES; i++) {
      lines.push('TXCOLVAL = ' + bytes[i]);
      lines.push('put16(TXCOLVAL, TXCOLPTR)');
      if (i < TXCOL_BYTES - 1) lines.push('inc16(TXCOLPTR)');
    }
    lines.push('');
    lines.push('txcol(' + x + ', ' + y0 + ', ' + y1 + ', ' + w + ', ' + u + ', ' + address + 'u16, ' + shade + ')');
    return { text: lines.join('\n'), address: address, warning: warning };
  }

  function makeTexpolySnippet(options) {
    var meta = options.meta;
    var bank = clamp(Math.trunc(Number(options.bank) || 0), 0, 255);
    var offset = clamp(Math.trunc(Number(options.offset) || 0), 0, 65535);
    var triCount = clamp(Math.trunc(Number(options.triangleCount) || 1), 1, 255);
    var vertexAddr = clamp(Math.trunc(Number(options.vertexAddr) || 0), 0, 65535);
    var shade = clamp(Math.trunc(Number(options.shade) || 0), 0, 7);
    var bppLabel = meta.bpp + 'bpp (' + meta.colors + ' colors)';
    var lines = [];
    lines.push('; TEXPOLY texture ' + meta.width + 'x' + meta.height + ' ' + bppLabel +
      ' - block at ROM bank ' + bank + ', bank offset ' + offset);
    lines.push('; Header: mode=' + meta.mode + ' log2w=' + meta.logW + ' log2h=' + meta.logH +
      ' colorKey=' + (meta.transparentIndex == null ? 'off' : meta.transparentIndex) +
      ' paletteOffset=' + meta.paletteOffset + ' dataOffset=' + meta.dataOffset +
      ' (' + meta.blockBytes + ' bytes total)');
    lines.push('; Import the generated .bsrom in the emulator ROM panel before running.');
    lines.push('; Vertex records live in RAM at vertexAddr: 8 bytes each,');
    lines.push(';   x i16 LE, y i16 LE (signed, 128 = 1 pixel), u u16 LE, v u16 LE (unsigned, 16 = 1 texel).');
    lines.push('; One triangle = 3 vertices (24 bytes); a quad = 2 triangles (6 vertices, 48 bytes).');
    lines.push('; Texture UVs wrap with a bitmask, so they can span repeats.');
    lines.push('romb(' + bank + ') ; select the active ROM bank');
    lines.push('texpoly(' + triCount + ', ' + vertexAddr + 'u16, ' + offset + 'u16, ' + shade + ')' +
      ' ; ' + triCount + ' triangle(s) at RAM ' + vertexAddr + ', texture offset ' + offset + ', shade ' + shade);
    return lines.join('\n');
  }

  function makeTexpolyManifest(options) {
    var meta = options.meta;
    var bank = Number(options.bank);
    var offset = Number(options.offset);
    var manifest = {
      format: 'TEXPOLY texture block',
      version: 1,
      bank: bank,
      offset: offset,
      mode: meta.mode,
      bpp: meta.bpp,
      colors: meta.colors,
      transparentIndex: meta.transparentIndex == null ? null : meta.transparentIndex,
      alphaEnabled: !!meta.alphaEnabled,
      width: meta.width,
      height: meta.height,
      log2Width: meta.logW,
      log2Height: meta.logH,
      paletteOffset: meta.paletteOffset,
      dataOffset: meta.dataOffset,
      paletteBytes: meta.paletteBytes,
      rowBytes: meta.rowBytes,
      pixelBytes: meta.pixelBytes,
      blockBytes: meta.blockBytes,
      bankEndOffset: offset + meta.blockBytes,
      bsromBankLength: options.bankLength,
      bytesPerRow: meta.rowBytes,
      packing: meta.bpp === 1
        ? 'row-aligned bytes, MSB-first, bit 7 = leftmost texel'
        : meta.bpp === 2
          ? 'row-aligned bytes, 4 texels/byte, pixel 0 in bits 7-6'
          : meta.bpp === 4
            ? 'row-aligned bytes, 2 texels/byte, high nibble = left texel'
            : 'row-aligned bytes, 1 byte per texel (palette index)'
    };
    return manifest;
  }

  // ---------------------------------------------------------------------------
  // Validation helpers for inputs
  // ---------------------------------------------------------------------------

  function parseInteger(value, fallback) {
    if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
    var text = String(value == null ? '' : value).trim();
    if (!/^[+-]?\d+$/.test(text)) return fallback;
    var n = parseInt(text, 10);
    return Number.isFinite(n) ? n : fallback;
  }

  function fitAddress(address, length, min, max) {
    min = min == null ? 0 : min;
    max = max == null ? 65536 : max;
    var limit = max - length;
    var a = clamp(Math.trunc(Number(address) || 0), min, Math.max(min, limit));
    return { address: a, clamped: a !== Math.trunc(Number(address) || 0), limit: limit };
  }

  return {
    SHADE_FACTORS: SHADE_FACTORS,
    ROM_BANK_SIZE: ROM_BANK_SIZE,
    ROM_BANK_COUNT: ROM_BANK_COUNT,
    TXCOL_WIDTH: TXCOL_WIDTH,
    TXCOL_HEIGHT: TXCOL_HEIGHT,
    TXCOL_BYTES: TXCOL_BYTES,
    TEXPOLY_HEADER_BYTES: TEXPOLY_HEADER_BYTES,
    MAX_TEX16_INLINE_INIT: MAX_TEX16_INLINE_INIT,
    BUILTIN_PALETTE_HEX: BUILTIN_PALETTE_HEX,

    clamp: clamp,
    clampByte: clampByte,
    isPowerOfTwo: isPowerOfTwo,
    isValidTexpolySize: isValidTexpolySize,
    parseHexColor: parseHexColor,
    hexToRgb: hexToRgb,
    rgbToHex: rgbToHex,
    clonePalette: clonePalette,
    paletteFromHex: paletteFromHex,
    shadeChannel: shadeChannel,
    shadeRgb: shadeRgb,
    shadePalette: shadePalette,
    shallowHexPalette: shallowHexPalette,
    makePresetPalette: makePresetPalette,

    base64Encode: base64Encode,
    base64Decode: base64Decode,
    wrapBase64: wrapBase64,

    packBits1bppContinuous: packBits1bppContinuous,
    unpackBits1bppContinuous: unpackBits1bppContinuous,
    rowBytesFor: rowBytesFor,
    packRows: packRows,
    unpackRows: unpackRows,

    packTxcolBlock: packTxcolBlock,
    unpackTxcolBlock: unpackTxcolBlock,

    texpolyModeForBpp: texpolyModeForBpp,
    texpolyBppForMode: texpolyBppForMode,
    buildTexpolyBlock: buildTexpolyBlock,
    parseTexpolyBlock: parseTexpolyBlock,

    buildBsrom: buildBsrom,
    parseBsrom: parseBsrom,
    effectiveBankLength: effectiveBankLength,

    formatHexBytes: formatHexBytes,
    formatDecimalBytes: formatDecimalBytes,
    makeBmpBscriptLine: makeBmpBscriptLine,
    makeBmpAsmSnippet: makeBmpAsmSnippet,
    makeTex16Snippet: makeTex16Snippet,
    makeTxcolSnippet: makeTxcolSnippet,
    makeTexpolySnippet: makeTexpolySnippet,
    makeTexpolyManifest: makeTexpolyManifest,
    parseInteger: parseInteger,
    fitAddress: fitAddress
  };
});
