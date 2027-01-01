/* Bssembler Sprite & Tile Studio core: project model, packing, and exports.
 * Works as a classic browser script (window.BssSpriteCore) and as a Node
 * CommonJS module for headless tests.
 */
(function (root) {
  'use strict';

  var FORMAT = 'bssprites';
  var VERSION = 1;
  var BPPS = [1, 2, 4];
  var DEFAULT_BASE = 3200;
  var DEFAULT_SPRITE_DIM = 16;
  var DEFAULT_TILE_DIM = 16;
  var DEFAULT_MAP_DIM = 16;
  var MAX_SPRITE_DIM = 255;
  var MAX_TILE_DIM = 128;
  var MAX_MAP_DIM = 64;
  var MAX_TILES = 256;
  var MAX_ENTITIES = 255;
  var MAX_FRAMES = 255;
  var MAX_ANIMATIONS = 255;

  // Built-in COL palette (0-15) from emulator.js, matching Bitmap Drawer.
  var BUILTIN_PALETTE_HEX = Object.freeze([
    '#000000', '#626262', '#898989', '#adadad',
    '#ffffff', '#9f4e44', '#cb7e75', '#6d5412',
    '#a1683c', '#c9d487', '#9ae29b', '#5cab5e',
    '#6abfc6', '#887ecb', '#50459b', '#a057a3'
  ]);

  var ENTITY_TYPES = [
    { value: 1, label: 'Coin' },
    { value: 2, label: 'Key' },
    { value: 3, label: 'Gun' },
    { value: 4, label: 'Enemy' },
    { value: 5, label: 'Pickup' }
  ];

  // Must stay in sync with the ARGs table in ../src/ide/sketch.js (order defines opcodes).
  var ARGS = {
    'EXT': 0, 'SET': 2, 'CLR': 0, 'CPY': 2, 'ADD': 3, 'MLT': 3, 'INC': 1, 'JMP': 1,
    'BMP': -3, 'CLB': 0, 'OUT': 1, 'INP': 1, 'DLY': 1, 'IPT': 6, 'STR': 0, 'GET': 0,
    'SUB': 3, 'PUT': 3, 'RET': 3, 'EQL': 3, 'LFT': 4, 'LTH': 3, 'GTH': 3, 'DEC': 1,
    'BTN': 2, 'RND': 3, 'BSL': 2, 'BSR': 2, 'EXE': 0, 'PNT': 2, 'TEX': 6, 'TXT': 3,
    'DLT': 1, 'SYN': 0, 'COL': 1, 'RGB': 3, 'PSH': 1, 'POP': 0, 'NEQ': 3, 'SIN': 2,
    'COS': 2, 'MPOS': 2, 'MBTN': 2, 'SND': 4, 'SET16': 3, 'CLR16': 1, 'CPY16': 2,
    'INC16': 1, 'DEC16': 1, 'ADD16': 3, 'SUB16': 3, 'MLT16': 3, 'BSL16': 2, 'BSR16': 2,
    'EQL16': 3, 'NEQ16': 3, 'LTH16': 3, 'GTH16': 3, 'INP16': 1, 'OUT16': 1,
    'IPT16': 3, 'PUT16': 2, 'RET16': 2, 'TEX16': 5, 'TXT16': 4, 'PXL': 5, 'XPT16': 3,
    'GPBTN': 3, 'GPJOY': 3, 'POLY': 3, 'POLYAT': 5, 'SNDC': 4, 'WAVE': 2, 'AND': 3,
    'OR': 3, 'XOR': 3, 'NOT': 2, 'DIV': 3, 'MOD': 3, 'AND16': 3, 'OR16': 3, 'XOR16': 3,
    'NOT16': 2, 'DIV16': 3, 'MOD16': 3, 'RND16': 3, 'SIN16': 2, 'COS16': 2,
    'TIME16': 1, 'FRAME16': 1, 'OCLK': 1, 'FPS16': 1, 'RAMH16': 1, 'FONT': 1, 'ROMB': 1,
    'MESHDEF': 5, 'SCENE': 6, 'MESH': 8, 'MSHOW': 0, 'RECT': 4, 'TXCOL': 7,
    'HALT': 0, 'TEXPOLY': 4, 'TEXMESHDEF': 8, 'BILLB': 5, 'FOG': 5,
    'PATCH': 2, 'PTAB': 1, 'COLDEF': 5, 'COLFLOOR': 9, 'COLCEIL': 9, 'COLWALL': 10
  };
  var CMDS = Object.keys(ARGS);

  var EXPORT_KINDS = [
    'sprites-ram',
    'sprites-texpoly',
    'tileset-ram',
    'tileset-texpoly',
    'tileset-txcol',
    'map-ram',
    'raycaster'
  ];

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function clamp(value, lo, hi) {
    value = Number(value);
    if (!Number.isFinite(value)) return lo;
    return value < lo ? lo : value > hi ? hi : value;
  }

  function asInt(value, fallback, min, max) {
    var n = Number(value);
    if (!Number.isFinite(n)) n = fallback;
    n = Math.trunc(n);
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  }

  function cleanText(value, fallback, maxLen) {
    var s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (!s) s = fallback || '';
    if (maxLen && s.length > maxLen) s = s.slice(0, maxLen);
    return s;
  }

  function cleanComment(value) {
    return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').replace(/;/g, ':').trim();
  }

  function slugify(text, fallback) {
    var s = String(text == null ? '' : text).toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return s || fallback || 'assets';
  }

  function hex(n, width) {
    return (Math.max(0, Math.trunc(n)) >>> 0).toString(16).toUpperCase().padStart(width || 4, '0');
  }

  function pad(n, width) {
    return String(Math.max(0, Math.trunc(n))).padStart(width || 2, '0');
  }

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function cleanId(value, fallback) {
    var s = String(value == null ? '' : value).trim();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(s)) return fallback;
    return s;
  }

  function uniqueId(base, used) {
    var root = cleanId(base, 'id');
    if (!used[root]) return root;
    var i = 2;
    while (used[root + i]) i++;
    return root + i;
  }

  function nextId(prefix, list) {
    var used = {};
    for (var i = 0; i < list.length; i++) used[list[i].id] = true;
    var n = list.length + 1;
    while (used[prefix + n]) n++;
    return prefix + n;
  }

  function entityTypeLabel(value) {
    value = Math.trunc(Number(value) || 0);
    for (var i = 0; i < ENTITY_TYPES.length; i++) {
      if (ENTITY_TYPES[i].value === value) return ENTITY_TYPES[i].label;
    }
    return 'Type ' + value;
  }

  // ---------------------------------------------------------------------------
  // Palette helpers
  // ---------------------------------------------------------------------------

  function parseHexColor(value) {
    if (Array.isArray(value) && value.length >= 3) {
      return [Math.round(clamp(value[0], 0, 255)), Math.round(clamp(value[1], 0, 255)), Math.round(clamp(value[2], 0, 255))];
    }
    if (typeof value !== 'string') return null;
    var s = value.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(s)) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    if (!/^[0-9a-fA-F]{6}$/.test(s)) return null;
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  }

  function rgbToHex(r, g, b) {
    function part(v) {
      return Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, '0');
    }
    return '#' + part(r) + part(g) + part(b);
  }

  function normalizeHexColor(value, fallback) {
    var rgb = parseHexColor(value);
    if (!rgb) rgb = parseHexColor(fallback || '#000000');
    return rgbToHex(rgb[0], rgb[1], rgb[2]);
  }

  function hsvToRgb(h, s, v) {
    var c = v * s;
    var hp = ((h % 360) + 360) % 360 / 60;
    var x = c * (1 - Math.abs((hp % 2) - 1));
    var r = 0, g = 0, b = 0;
    if (hp >= 0 && hp < 1) { r = c; g = x; }
    else if (hp < 2) { r = x; g = c; }
    else if (hp < 3) { g = c; b = x; }
    else if (hp < 4) { g = x; b = c; }
    else if (hp < 5) { r = x; b = c; }
    else { r = c; b = x; }
    var m = v - c;
    return rgbToHex(Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255));
  }

  function makePresetPalette(name) {
    var out = [], i;
    if (name === 'grayscale') {
      for (i = 0; i < 16; i++) {
        var v = Math.round(i * 255 / 15);
        out.push(rgbToHex(v, v, v));
      }
      return out;
    }
    if (name === 'rainbow') {
      for (i = 0; i < 16; i++) out.push(hsvToRgb(i * 360 / 16, 0.78, 1));
      return out;
    }
    return BUILTIN_PALETTE_HEX.slice();
  }

  function normalizePalette(raw) {
    var out = [];
    for (var i = 0; i < 16; i++) {
      var item = raw && raw[i];
      out.push(normalizeHexColor(item, BUILTIN_PALETTE_HEX[i]));
    }
    return out;
  }

  function paletteRgb(paletteHex) {
    var out = [];
    for (var i = 0; i < 16; i++) {
      out.push(parseHexColor(paletteHex && paletteHex[i]) || parseHexColor(BUILTIN_PALETTE_HEX[i]));
    }
    return out;
  }

  function base64Encode(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== 'undefined' && Buffer.from) {
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    }
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    if (typeof btoa === 'function') return btoa(s);
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var out = '';
    for (var p = 0; p < bytes.length; p += 3) {
      var b0 = bytes[p], b1 = bytes[p + 1], b2 = bytes[p + 2];
      out += chars[b0 >> 2] + chars[((b0 & 3) << 4) | ((b1 || 0) >> 4)];
      if (p + 1 < bytes.length) out += chars[((b1 & 15) << 2) | ((b2 || 0) >> 6)];
      else out += '=';
      if (p + 2 < bytes.length) out += chars[b2 & 63];
      else out += '=';
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Pixel and byte packing
  // ---------------------------------------------------------------------------

  function makePixels(w, h, fill) {
    var out = new Array(w * h);
    var v = fill == null ? 0 : fill;
    for (var i = 0; i < out.length; i++) out[i] = v;
    return out;
  }

  function resizePixels(pixels, oldW, oldH, newW, newH, fill) {
    var out = makePixels(newW, newH, fill == null ? 0 : fill);
    var cw = Math.min(oldW, newW);
    var ch = Math.min(oldH, newH);
    for (var y = 0; y < ch; y++) {
      for (var x = 0; x < cw; x++) {
        out[y * newW + x] = pixels[y * oldW + x] || 0;
      }
    }
    return out;
  }

  function normalizePixels(raw, w, h, bpp) {
    var count = w * h;
    var maxV = (1 << bpp) - 1;
    var out = new Array(count);
    var src = raw && typeof raw.length === 'number' ? raw : [];
    for (var i = 0; i < count; i++) {
      var v = Number(src[i]);
      if (!Number.isFinite(v)) v = 0;
      v = Math.trunc(v);
      if (v < 0) v = 0;
      if (v > maxV) v = maxV;
      out[i] = v;
    }
    return out;
  }

  function packRows(pixels, w, h, bpp) {
    var rowBytes = Math.ceil(w * bpp / 8);
    var out = new Uint8Array(rowBytes * h);
    var mask = (1 << bpp) - 1;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var v = (pixels[y * w + x] | 0) & mask;
        var bit = x * bpp;
        var idx = y * rowBytes + (bit >> 3);
        var shift = 8 - bpp - (bit & 7);
        out[idx] |= v << shift;
      }
    }
    return out;
  }

  function unpackRows(bytes, w, h, bpp, offset) {
    var rowBytes = Math.ceil(w * bpp / 8);
    var out = new Array(w * h);
    var mask = (1 << bpp) - 1;
    var base = offset || 0;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var bit = x * bpp;
        var idx = base + y * rowBytes + (bit >> 3);
        var shift = 8 - bpp - (bit & 7);
        out[y * w + x] = ((bytes[idx] || 0) >> shift) & mask;
      }
    }
    return out;
  }

  function packContinuous(pixels, w, h) {
    var count = w * h;
    var out = new Uint8Array(Math.ceil(count / 8));
    for (var i = 0; i < count; i++) {
      if (pixels[i]) out[i >> 3] |= 1 << (7 - (i & 7));
    }
    return out;
  }

  function unpackContinuous(bytes, w, h) {
    var count = w * h;
    var out = new Array(count);
    for (var i = 0; i < count; i++) {
      out[i] = ((bytes[i >> 3] || 0) >> (7 - (i & 7))) & 1;
    }
    return out;
  }

  // 1bpp is continuous MSB-first (TEX16 compatible). 2/4bpp are row-aligned
  // MSB-first (TEXPOLY/TXCOL compatible).
  function packPixels(pixels, w, h, bpp) {
    if (bpp === 1) return packContinuous(pixels, w, h);
    return packRows(pixels, w, h, bpp);
  }

  function unpackPixels(bytes, w, h, bpp) {
    if (bpp === 1) return unpackContinuous(bytes, w, h);
    return unpackRows(bytes, w, h, bpp);
  }

  function packedRowBytes(w, bpp) {
    return Math.ceil(w * bpp / 8);
  }

  function packedBytesFor(w, h, bpp) {
    if (bpp === 1) return Math.ceil(w * h / 8);
    return packedRowBytes(w, bpp) * h;
  }

  // ---------------------------------------------------------------------------
  // TEXPOLY / TXCOL blocks
  // ---------------------------------------------------------------------------

  function isPowerOfTwo(value) {
    return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
  }

  function isValidTexpolySize(value) {
    return isPowerOfTwo(value) && value >= 2 && value <= 256;
  }

  function texpolyModeForBpp(bpp) {
    return bpp === 1 ? 0 : bpp === 2 ? 1 : bpp === 4 ? 2 : -1;
  }

  function texpolyBppForMode(mode) {
    return mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : -1;
  }

  function buildTexpolyBlock(options) {
    var width = Number(options.width);
    var height = Number(options.height);
    var bpp = Number(options.bpp);
    var mode = texpolyModeForBpp(bpp);
    if (!isValidTexpolySize(width) || !isValidTexpolySize(height)) {
      throw new Error('TEXPOLY width/height must be powers of two from 2 to 256');
    }
    if (mode < 0) throw new Error('TEXPOLY bpp must be 1, 2 or 4');
    var colors = 1 << bpp;
    var palette = paletteRgb(options.palette).slice(0, colors);
    if (!palette || palette.length < colors) {
      throw new Error('TEXPOLY needs ' + colors + ' palette entries for ' + bpp + 'bpp');
    }
    var pixels = options.pixels || [];
    if (pixels.length < width * height) {
      throw new Error('TEXPOLY pixel grid size does not match ' + width + 'x' + height);
    }
    var logW = Math.round(Math.log2(width));
    var logH = Math.round(Math.log2(height));
    var paletteOffset = 8;
    var paletteBytes = colors * 3;
    var dataOffset = paletteOffset + paletteBytes;
    var packed = packRows(pixels, width, height, bpp);
    var out = new Uint8Array(dataOffset + packed.length);
    out[0] = mode;
    out[1] = logW;
    out[2] = logH;
    out[3] = 0;
    out[4] = paletteOffset & 255;
    out[5] = (paletteOffset >> 8) & 255;
    out[6] = dataOffset & 255;
    out[7] = (dataOffset >> 8) & 255;
    for (var i = 0; i < colors; i++) {
      out[paletteOffset + i * 3] = palette[i][0];
      out[paletteOffset + i * 3 + 1] = palette[i][1];
      out[paletteOffset + i * 3 + 2] = palette[i][2];
    }
    out.set(packed, dataOffset);
    return {
      bytes: out,
      width: width, height: height, bpp: bpp, mode: mode,
      paletteOffset: paletteOffset,
      dataOffset: dataOffset,
      pixelBytes: packed.length,
      blockBytes: out.length
    };
  }

  function packTxcolBlock(pixels, paletteHex) {
    var pal = paletteRgb(paletteHex);
    var src = pixels || [];
    if (src.length < 256) throw new Error('TXCOL needs a 16x16 pixel grid');
    var out = new Uint8Array(176);
    for (var i = 0; i < 16; i++) {
      out[i * 3] = pal[i][0];
      out[i * 3 + 1] = pal[i][1];
      out[i * 3 + 2] = pal[i][2];
    }
    var packed = packRows(src, 16, 16, 4);
    out.set(packed, 48);
    return out;
  }

  // ---------------------------------------------------------------------------
  // BSROM 1 helper
  // ---------------------------------------------------------------------------

  function encodeBsrom(bytes, options) {
    options = options || {};
    var bank = asInt(options.bank, 0, 0, 255);
    var offset = asInt(options.offset, 0, 0, 65535);
    if (offset + bytes.length > 65536) {
      throw new Error('ROM placement (bank ' + bank + ', offset ' + offset + ', ' + bytes.length + ' bytes) exceeds the 64 KB bank.');
    }
    var buffer = new Uint8Array(offset + bytes.length);
    buffer.set(bytes, offset);
    var len = buffer.length;
    while (len > 0 && buffer[len - 1] === 0) len--;
    var lines = ['BSROM 1', '; Bssembler Sprite & Tile Studio - ' + cleanComment(options.comment || 'asset data')];
    if (len > 0) {
      lines.push('BANK ' + bank + ' ' + len);
      var b64 = bytesToBase64(buffer.subarray(0, len));
      for (var p = 0; p < b64.length; p += 76) lines.push(b64.slice(p, p + 76));
    }
    return lines.join('\n') + '\n';
  }

  // ---------------------------------------------------------------------------
  // Project model
  // ---------------------------------------------------------------------------

  function makeFrame(project, fields) {
    fields = fields || {};
    var sprite = project ? project.sprite : null;
    return {
      id: fields.id || ('f' + (sprite ? sprite.frames.length + 1 : 1)),
      name: cleanText(fields.name, 'Frame', 40),
      pixels: fields.pixels ? fields.pixels.slice() : [],
      duration: asInt(fields.duration, 120, 10, 10000)
    };
  }

  function makeAnimation(fields, frameIds) {
    fields = fields || {};
    return {
      id: fields.id || 'a1',
      name: cleanText(fields.name, 'Animation', 40),
      loop: fields.loop !== false,
      frames: Array.isArray(fields.frames) ? fields.frames.slice() : (frameIds || [])
    };
  }

  function makeTile(project, fields) {
    fields = fields || {};
    return {
      id: fields.id || ('t' + (project && project.tileset ? project.tileset.tiles.length : 0)),
      name: cleanText(fields.name, 'Tile', 40),
      pixels: fields.pixels ? fields.pixels.slice() : [],
      solid: !!fields.solid,
      door: !!fields.door,
      wall: !!fields.wall
    };
  }

  function makeEntity(fields) {
    fields = fields || {};
    return {
      id: fields.id || 'e',
      type: asInt(fields.type, 1, 1, 255),
      x16: asInt(fields.x16, 0, 0, 65535),
      y16: asInt(fields.y16, 0, 0, 65535)
    };
  }

  function blankSpriteFrame(w, h, bpp, duration) {
    return { id: 'f1', name: 'Frame 1', pixels: makePixels(w, h, 0), duration: duration || 120 };
  }

  function patternPixels(w, h, fn) {
    var out = new Array(w * h);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) out[y * w + x] = fn(x, y);
    }
    return out;
  }

  function createProject() {
    var block = patternPixels(16, 16, function (x, y) {
      var edge = x === 0 || y === 0 || x === 15 || y === 15;
      if (edge) return 2;
      if (x === 1 || y === 1) return 4;
      return 1;
    });
    var empty = patternPixels(16, 16, function () { return 0; });
    var frame = blankSpriteFrame(DEFAULT_SPRITE_DIM, DEFAULT_SPRITE_DIM, 1);
    return {
      format: FORMAT,
      version: VERSION,
      title: 'Untitled asset set',
      palette: makePresetPalette('builtin'),
      sprite: {
        width: DEFAULT_SPRITE_DIM,
        height: DEFAULT_SPRITE_DIM,
        bpp: 1,
        frames: [frame],
        animations: [{ id: 'a1', name: 'Animation 1', loop: true, frames: ['f1'] }]
      },
      tileset: {
        tileWidth: DEFAULT_TILE_DIM,
        tileHeight: DEFAULT_TILE_DIM,
        bpp: 4,
        tiles: [
          { id: 't0', name: 'Empty', pixels: empty, solid: false, door: false, wall: false },
          { id: 't1', name: 'Block', pixels: block, solid: true, door: false, wall: false }
        ]
      },
      map: {
        name: 'Level 1',
        width: DEFAULT_MAP_DIM,
        height: DEFAULT_MAP_DIM,
        cells: makePixels(DEFAULT_MAP_DIM, DEFAULT_MAP_DIM, 0),
        entities: [],
        spawn: { x16: 40, y16: 120, angle: 0 }
      }
    };
  }

  function tilePattern(kind) {
    return patternPixels(16, 16, function (x, y) {
      if (kind === 'empty') return 0;
      if (kind === 'steel') {
        if (x === 0 || y === 0 || x === 15 || y === 15) return 2;
        if (x === 1 || y === 1) return 4;
        if (x === 14 || y === 14) return 1;
        if ((x === 4 || x === 11) && (y === 4 || y === 11)) return 12;
        if (x === 8 || y === 8) return 1;
        return (x + y) % 5 === 0 ? 3 : 2;
      }
      if (kind === 'stone') {
        var row = y >> 3;
        var lx = (x + (row & 1) * 4) & 15;
        if (y % 8 === 0 || lx % 8 === 0) return 1;
        if (y % 8 === 1 || (lx % 8) === 1) return 3;
        if (y % 8 === 7) return 1;
        return ((x * 7 + y * 3) & 15) < 3 ? 1 : 2;
      }
      if (kind === 'brick') {
        var br = y >> 2;
        var bx = (x + (br & 1) * 4) & 15;
        if (y % 4 === 0 || bx % 8 === 0) return 6;
        if (y % 4 === 3) return 7;
        return ((x + y * 3) % 7 === 0) ? 6 : 5;
      }
      if (kind === 'wood') {
        if (x % 4 === 0) return 7;
        if (x % 4 === 1) return 6;
        var grain = (y + ((x / 4) | 0) * 5) % 9;
        return grain === 0 || grain === 1 ? 7 : 8;
      }
      if (kind === 'floor') {
        if (x % 8 === 0 || y % 8 === 0) return 3;
        var cx = (x >> 3) ^ (y >> 3);
        return cx ? 1 : 2;
      }
      if (kind === 'tech') {
        if (x === 0 || y === 0 || x === 15 || y === 15) return 14;
        if (x === 2 || x === 13 || y === 2 || y === 13) return 15;
        if ((x === 6 || x === 9) && (y === 6 || y === 9)) return 12;
        return ((x + y) & 3) === 0 ? 14 : 15;
      }
      if (kind === 'crate') {
        if (x === 0 || y === 0 || x === 15 || y === 15) return 7;
        if (x === 1 || y === 1) return 6;
        if (x === y || x + y === 15) return 7;
        if (x === 2 || y === 2) return 8;
        return 8;
      }
      if (kind === 'lamp') {
        if (x >= 5 && x <= 10 && y >= 4 && y <= 11) {
          return (x === 5 || x === 10 || y === 4 || y === 11) ? 4 : 9;
        }
        if (y >= 12 && x >= 7 && x <= 8) return 13;
        return 1;
      }
      if (kind === 'door') {
        if (x === 0 || y === 0 || x === 15 || y === 15) return 9;
        if (x === 1 || y === 1 || x === 14 || y === 14) return 7;
        if (x >= 3 && x <= 12 && y >= 3 && y <= 12) {
          if (y <= 4) return 13;
          if ((x === 7 || x === 8) && (y === 8 || y === 9)) return 12;
          return 14;
        }
        return 8;
      }
      return 0;
    });
  }

  function createDemoProject() {
    var p = createProject();
    p.title = 'Crystal Vault';
    // Four-frame spinning coin, 16x16 1-bit (TEX16-compatible).
    function coinFrame(rx, ry) {
      return patternPixels(16, 16, function (x, y) {
        var dx = (x + 0.5 - 8) / rx;
        var dy = (y + 0.5 - 8) / ry;
        var d = dx * dx + dy * dy;
        if (d > 1) return 0;
        if (d > 0.62) return 1;
        // Highlight notch that moves with the squeezed ellipse.
        if (x === 7 && y >= 5 && y <= 7) return 1;
        return 0;
      });
    }
    var frames = [
      { id: 'f1', name: 'Coin full', pixels: coinFrame(6.8, 6.8), duration: 140 },
      { id: 'f2', name: 'Coin 3/4', pixels: coinFrame(4.8, 6.8), duration: 110 },
      { id: 'f3', name: 'Coin edge', pixels: coinFrame(1.8, 6.8), duration: 90 },
      { id: 'f4', name: 'Coin 3/4 (far)', pixels: coinFrame(4.8, 6.8), duration: 110 }
    ];
    p.sprite = {
      width: 16, height: 16, bpp: 1,
      frames: frames,
      animations: [
        { id: 'a1', name: 'Spin', loop: true, frames: ['f1', 'f2', 'f3', 'f4'] },
        { id: 'a2', name: 'Pulse', loop: false, frames: ['f1', 'f2', 'f1'] }
      ]
    };

    var tileDefs = [
      { name: 'Empty', kind: 'empty', solid: false, door: false, wall: false },
      { name: 'Steel Wall', kind: 'steel', solid: true, door: false, wall: true },
      { name: 'Stone Wall', kind: 'stone', solid: true, door: false, wall: true },
      { name: 'Brick Wall', kind: 'brick', solid: true, door: false, wall: true },
      { name: 'Wood Wall', kind: 'wood', solid: true, door: false, wall: true },
      { name: 'Floor Tile', kind: 'floor', solid: false, door: false, wall: false },
      { name: 'Tech Panel', kind: 'tech', solid: true, door: false, wall: false },
      { name: 'Crate', kind: 'crate', solid: true, door: false, wall: false },
      { name: 'Lamp', kind: 'lamp', solid: true, door: false, wall: false },
      { name: 'Exit Door', kind: 'door', solid: true, door: true, wall: true }
    ];
    p.tileset = {
      tileWidth: 16, tileHeight: 16, bpp: 4,
      tiles: tileDefs.map(function (d, i) {
        return {
          id: 't' + i,
          name: d.name,
          pixels: tilePattern(d.kind),
          solid: d.solid,
          door: d.door,
          wall: d.wall
        };
      })
    };

    // 16x16 map matching examples/raycaster.bs (tile codes 1-4 walls, 9 exit door).
    var mapRows = [
      [1, 1, 1, 1, 1, 1, 4, 4, 4, 4, 4, 4, 2, 2, 2, 2],
      [1, 1, 1, 1, 1, 4, 0, 0, 0, 0, 0, 4, 2, 2, 2, 2],
      [1, 1, 1, 1, 1, 4, 0, 0, 4, 0, 0, 4, 2, 2, 2, 2],
      [1, 1, 0, 0, 1, 4, 0, 0, 0, 0, 0, 4, 2, 2, 2, 2],
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 4, 2, 0, 2, 2],
      [1, 0, 0, 0, 0, 1, 4, 0, 0, 4, 4, 2, 0, 0, 0, 2],
      [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 2],
      [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9],
      [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2],
      [1, 0, 0, 0, 0, 1, 3, 0, 0, 3, 3, 3, 0, 0, 0, 2],
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 3, 2, 0, 2, 2],
      [1, 1, 0, 0, 1, 3, 0, 0, 0, 0, 0, 3, 2, 2, 2, 2],
      [1, 2, 1, 1, 2, 3, 0, 0, 3, 0, 0, 3, 2, 2, 2, 2],
      [1, 2, 2, 2, 2, 3, 0, 0, 0, 0, 0, 3, 2, 2, 2, 2],
      [1, 2, 2, 2, 2, 3, 0, 0, 0, 0, 0, 3, 2, 2, 2, 2],
      [1, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2]
    ];
    var cells = [];
    sourceRows(mapRows).forEach(function (row) { row.forEach(function (v) { cells.push(v); }); });
    var entityDefs = [
      [120, 24, 1], [56, 72, 1], [136, 88, 1], [104, 120, 1], [200, 104, 1],
      [120, 216, 1], [56, 152, 1], [216, 168, 1], [152, 40, 2], [56, 120, 3]
    ];
    p.map = {
      name: 'Crystal Vault',
      width: 16, height: 16,
      cells: cells,
      entities: entityDefs.map(function (e, i) {
        return { id: 'e' + (i + 1), type: e[2], x16: e[0], y16: e[1] };
      }),
      spawn: { x16: 40, y16: 120, angle: 0 }
    };
    return p;
  }

  function sourceRows(rows) {
    return rows.map(function (r) { return r.slice(); });
  }

  function normalizeProject(raw) {
    var def = createProject();
    if (!raw || typeof raw !== 'object') return def;
    var p = {
      format: FORMAT,
      version: VERSION,
      title: cleanText(raw.title, def.title, 80),
      palette: normalizePalette(raw.palette),
      sprite: {},
      tileset: {},
      map: {}
    };

    // ---- sprite sheet ----
    var s = raw.sprite && typeof raw.sprite === 'object' ? raw.sprite : {};
    var sw = asInt(s.width, DEFAULT_SPRITE_DIM, 1, MAX_SPRITE_DIM);
    var sh = asInt(s.height, DEFAULT_SPRITE_DIM, 1, MAX_SPRITE_DIM);
    var sbpp = BPPS.indexOf(Number(s.bpp)) >= 0 ? Number(s.bpp) : 1;
    var usedFrameIds = {};
    var frames = [];
    var rawFrames = Array.isArray(s.frames) ? s.frames : [];
    for (var fi = 0; fi < rawFrames.length && frames.length < MAX_FRAMES; fi++) {
      var rf = rawFrames[fi] || {};
      var fid = uniqueId(cleanId(rf.id, 'f' + (frames.length + 1)), usedFrameIds);
      usedFrameIds[fid] = true;
      frames.push({
        id: fid,
        name: cleanText(rf.name, 'Frame ' + (frames.length + 1), 40),
        pixels: normalizePixels(rf.pixels, sw, sh, sbpp),
        duration: asInt(rf.duration, 120, 10, 10000)
      });
    }
    if (!frames.length) frames.push(blankSpriteFrame(sw, sh, sbpp, 120));
    var frameIds = {};
    frames.forEach(function (f) { frameIds[f.id] = true; });
    var usedAnimIds = {};
    var animations = [];
    var rawAnims = Array.isArray(s.animations) ? s.animations : [];
    for (var ai = 0; ai < rawAnims.length && animations.length < MAX_ANIMATIONS; ai++) {
      var ra = rawAnims[ai] || {};
      var aid = uniqueId(cleanId(ra.id, 'a' + (animations.length + 1)), usedAnimIds);
      usedAnimIds[aid] = true;
      var seq = [];
      if (Array.isArray(ra.frames)) {
        ra.frames.forEach(function (id) {
          if (frameIds[id] && seq.length < 255) seq.push(id);
        });
      }
      animations.push({
        id: aid,
        name: cleanText(ra.name, 'Animation ' + (animations.length + 1), 40),
        loop: ra.loop !== false,
        frames: seq
      });
    }
    if (!animations.length) {
      animations.push({ id: 'a1', name: 'Animation 1', loop: true, frames: [frames[0].id] });
    }
    // Resolve duplicate references and allow repeats in animation sequences.
    // (normalize keeps repeated frame ids when provided as such)
    animations.forEach(function (a) {
      if (!a.frames.length) a.frames = [frames[0].id];
    });
    p.sprite = { width: sw, height: sh, bpp: sbpp, frames: frames, animations: animations };

    // ---- tileset ----
    var t = raw.tileset && typeof raw.tileset === 'object' ? raw.tileset : {};
    var tw = asInt(t.tileWidth, DEFAULT_TILE_DIM, 2, MAX_TILE_DIM);
    var th = asInt(t.tileHeight, DEFAULT_TILE_DIM, 2, MAX_TILE_DIM);
    var tbpp = BPPS.indexOf(Number(t.bpp)) >= 0 ? Number(t.bpp) : 4;
    var usedTileIds = {};
    var tiles = [];
    var rawTiles = Array.isArray(t.tiles) ? t.tiles : [];
    for (var ti = 0; ti < rawTiles.length && tiles.length < MAX_TILES; ti++) {
      var rt = rawTiles[ti] || {};
      var tid = uniqueId(cleanId(rt.id, 't' + tiles.length), usedTileIds);
      usedTileIds[tid] = true;
      tiles.push({
        id: tid,
        name: cleanText(rt.name, tiles.length === 0 ? 'Empty' : 'Tile ' + tiles.length, 40),
        pixels: normalizePixels(rt.pixels, tw, th, tbpp),
        solid: !!rt.solid,
        door: !!rt.door,
        wall: !!rt.wall
      });
    }
    if (!tiles.length) {
      tiles.push({ id: 't0', name: 'Empty', pixels: makePixels(tw, th, 0), solid: false, door: false, wall: false });
    }
    // Tile 0 is always the empty base tile.
    if (tiles[0].pixels.some(function (v) { return v !== 0; })) {
      // Keep user pixels if explicitly supplied; only enforce empty for new projects.
    }
    p.tileset = { tileWidth: tw, tileHeight: th, bpp: tbpp, tiles: tiles };

    // ---- map ----
    var m = raw.map && typeof raw.map === 'object' ? raw.map : {};
    var mw = asInt(m.width, DEFAULT_MAP_DIM, 1, MAX_MAP_DIM);
    var mh = asInt(m.height, DEFAULT_MAP_DIM, 1, MAX_MAP_DIM);
    var cells = new Array(mw * mh);
    var rawCells = Array.isArray(m.cells) ? m.cells : [];
    for (var ci = 0; ci < cells.length; ci++) {
      var cv = Number(rawCells[ci]);
      if (!Number.isFinite(cv)) cv = 0;
      cv = Math.trunc(cv);
      if (cv < 0 || cv >= tiles.length) cv = 0;
      cells[ci] = cv;
    }
    var usedEntityIds = {};
    var entities = [];
    var rawEnts = Array.isArray(m.entities) ? m.entities : [];
    for (var ei = 0; ei < rawEnts.length && entities.length < MAX_ENTITIES; ei++) {
      var re = rawEnts[ei] || {};
      var eid = uniqueId(cleanId(re.id, 'e' + (entities.length + 1)), usedEntityIds);
      usedEntityIds[eid] = true;
      entities.push({
        id: eid,
        type: asInt(re.type, 1, 1, 255),
        x16: asInt(re.x16, 0, 0, mw * 16 - 1),
        y16: asInt(re.y16, 0, 0, mh * 16 - 1)
      });
    }
    var sp = m.spawn && typeof m.spawn === 'object' ? m.spawn : {};
    p.map = {
      name: cleanText(m.name, 'Level 1', 60),
      width: mw, height: mh,
      cells: cells,
      entities: entities,
      spawn: {
        x16: asInt(sp.x16, 40, 0, mw * 16 - 1),
        y16: asInt(sp.y16, 120, 0, mh * 16 - 1),
        angle: asInt(sp.angle, 0, 0, 255)
      }
    };
    return p;
  }

  // ---------------------------------------------------------------------------
  // Project editing helpers
  // ---------------------------------------------------------------------------

  function findFrame(project, id) {
    var frames = project.sprite.frames;
    for (var i = 0; i < frames.length; i++) if (frames[i].id === id) return frames[i];
    return null;
  }

  function frameIndex(project, id) {
    var frames = project.sprite.frames;
    for (var i = 0; i < frames.length; i++) if (frames[i].id === id) return i;
    return -1;
  }

  function findAnimation(project, id) {
    var list = project.sprite.animations;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function findEntity(project, id) {
    var list = project.map.entities;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function newFrame(project, name) {
    var s = project.sprite;
    var frame = {
      id: nextId('f', s.frames),
      name: cleanText(name, 'Frame ' + (s.frames.length + 1), 40),
      pixels: makePixels(s.width, s.height, 0),
      duration: s.frames.length ? s.frames[s.frames.length - 1].duration : 120
    };
    s.frames.push(frame);
    return frame;
  }

  function duplicateFrame(project, id) {
    var idx = frameIndex(project, id);
    if (idx < 0 || project.sprite.frames.length >= MAX_FRAMES) return null;
    var src = project.sprite.frames[idx];
    var copy = {
      id: nextId('f', project.sprite.frames),
      name: cleanText(src.name + ' copy', 'Frame', 40),
      pixels: src.pixels.slice(),
      duration: src.duration
    };
    project.sprite.frames.splice(idx + 1, 0, copy);
    project.sprite.animations.forEach(function (a) {
      var pos = a.frames.indexOf(src.id);
      if (pos >= 0) a.frames.splice(pos + 1, 0, copy.id);
    });
    return copy;
  }

  function deleteFrame(project, id) {
    var idx = frameIndex(project, id);
    if (idx < 0 || project.sprite.frames.length <= 1) return false;
    project.sprite.frames.splice(idx, 1);
    project.sprite.animations.forEach(function (a) {
      a.frames = a.frames.filter(function (fid) { return fid !== id; });
      if (!a.frames.length) a.frames = [project.sprite.frames[0].id];
    });
    return true;
  }

  function newAnimation(project) {
    var list = project.sprite.animations;
    var anim = {
      id: nextId('a', list),
      name: 'Animation ' + (list.length + 1),
      loop: true,
      frames: project.sprite.frames.length ? [project.sprite.frames[0].id] : []
    };
    list.push(anim);
    return anim;
  }

  function duplicateAnimation(project, id) {
    var src = findAnimation(project, id);
    if (!src || project.sprite.animations.length >= MAX_ANIMATIONS) return null;
    var copy = {
      id: nextId('a', project.sprite.animations),
      name: cleanText(src.name + ' copy', 'Animation', 40),
      loop: src.loop,
      frames: src.frames.slice()
    };
    project.sprite.animations.push(copy);
    return copy;
  }

  function deleteAnimation(project, id) {
    var list = project.sprite.animations;
    if (list.length <= 1) return false;
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) { idx = i; break; }
    if (idx < 0) return false;
    list.splice(idx, 1);
    return true;
  }

  function newTile(project, name) {
    var t = project.tileset;
    if (t.tiles.length >= MAX_TILES) return null;
    var tile = {
      id: nextId('t', t.tiles),
      name: cleanText(name, 'Tile ' + t.tiles.length, 40),
      pixels: makePixels(t.tileWidth, t.tileHeight, 0),
      solid: false,
      door: false,
      wall: false
    };
    t.tiles.push(tile);
    return tile;
  }

  function duplicateTile(project, index) {
    var t = project.tileset;
    if (index < 0 || index >= t.tiles.length || t.tiles.length >= MAX_TILES) return null;
    var src = t.tiles[index];
    var tile = {
      id: nextId('t', t.tiles),
      name: cleanText(src.name + ' copy', 'Tile', 40),
      pixels: src.pixels.slice(),
      solid: src.solid,
      door: src.door,
      wall: src.wall
    };
    t.tiles.push(tile);
    return tile;
  }

  function deleteTile(project, index) {
    var t = project.tileset;
    if (index <= 0 || index >= t.tiles.length || t.tiles.length <= 1) return false;
    t.tiles.splice(index, 1);
    var cells = project.map.cells;
    for (var i = 0; i < cells.length; i++) {
      if (cells[i] === index) cells[i] = 0;
      else if (cells[i] > index) cells[i]--;
    }
    return true;
  }

  function newEntity(project, type, x16, y16) {
    if (project.map.entities.length >= MAX_ENTITIES) return null;
    var e = {
      id: nextId('e', project.map.entities),
      type: asInt(type, 1, 1, 255),
      x16: asInt(x16, 0, 0, project.map.width * 16 - 1),
      y16: asInt(y16, 0, 0, project.map.height * 16 - 1)
    };
    project.map.entities.push(e);
    return e;
  }

  function deleteEntity(project, id) {
    var idx = -1;
    for (var i = 0; i < project.map.entities.length; i++) {
      if (project.map.entities[i].id === id) { idx = i; break; }
    }
    if (idx < 0) return false;
    project.map.entities.splice(idx, 1);
    return true;
  }

  function resizeMapCells(oldCells, oldW, oldH, newW, newH) {
    var out = new Array(newW * newH);
    for (var i = 0; i < out.length; i++) out[i] = 0;
    var cw = Math.min(oldW, newW);
    var ch = Math.min(oldH, newH);
    for (var y = 0; y < ch; y++) {
      for (var x = 0; x < cw; x++) out[y * newW + x] = oldCells[y * oldW + x] || 0;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Packed asset payloads
  // ---------------------------------------------------------------------------

  function packSpriteSheet(sprite) {
    var frames = sprite.frames;
    var frameParts = [];
    var frameMeta = [];
    var cursor = 0;
    for (var i = 0; i < frames.length; i++) {
      var bytes = packPixels(frames[i].pixels, sprite.width, sprite.height, sprite.bpp);
      frameMeta.push({
        index: i,
        id: frames[i].id,
        name: frames[i].name,
        duration: frames[i].duration,
        offset: cursor,
        length: bytes.length,
        bytes: bytes
      });
      frameParts.push(bytes);
      cursor += bytes.length;
    }
    var frameDataLength = cursor;
    var frameTableOffset = cursor;
    var frameTable = new Uint8Array(frames.length * 4);
    for (i = 0; i < frameMeta.length; i++) {
      var off = frameMeta[i].offset;
      var len = frameMeta[i].length;
      frameTable[i * 4] = off & 255;
      frameTable[i * 4 + 1] = (off >> 8) & 255;
      frameTable[i * 4 + 2] = len & 255;
      frameTable[i * 4 + 3] = (len >> 8) & 255;
    }
    cursor += frameTable.length;
    var durationTableOffset = cursor;
    var durationTable = new Uint8Array(frames.length * 2);
    for (i = 0; i < frames.length; i++) {
      durationTable[i * 2] = frames[i].duration & 255;
      durationTable[i * 2 + 1] = (frames[i].duration >> 8) & 255;
    }
    cursor += durationTable.length;
    var animationTableOffset = cursor;
    var animParts = [];
    var animMeta = [];
    var animations = sprite.animations;
    animParts.push(Uint8Array.from([animations.length & 255]));
    var animCursor = 1;
    for (i = 0; i < animations.length; i++) {
      var a = animations[i];
      var ids = a.frames.map(function (fid) {
        for (var k = 0; k < frames.length; k++) if (frames[k].id === fid) return k;
        return -1;
      }).filter(function (idx) { return idx >= 0; });
      var rec = new Uint8Array(2 + ids.length);
      rec[0] = a.loop ? 1 : 0;
      rec[1] = ids.length & 255;
      for (var k = 0; k < ids.length; k++) rec[2 + k] = ids[k];
      animParts.push(rec);
      animMeta.push({
        index: i, id: a.id, name: a.name, loop: a.loop,
        frameIndices: ids,
        offset: animCursor,
        length: rec.length
      });
      animCursor += rec.length;
    }
    var animationTableLength = animCursor;
    var total = cursor + animationTableLength;
    var out = new Uint8Array(total);
    var pos = 0;
    for (i = 0; i < frameParts.length; i++) { out.set(frameParts[i], pos); pos += frameParts[i].length; }
    out.set(frameTable, pos); pos += frameTable.length;
    out.set(durationTable, pos); pos += durationTable.length;
    for (i = 0; i < animParts.length; i++) { out.set(animParts[i], pos); pos += animParts[i].length; }

    return {
      bytes: out,
      width: sprite.width,
      height: sprite.height,
      bpp: sprite.bpp,
      frameDataLength: frameDataLength,
      frameTableOffset: frameTableOffset,
      frameTableLength: frameTable.length,
      durationTableOffset: durationTableOffset,
      durationTableLength: durationTable.length,
      animationTableOffset: animationTableOffset,
      animationTableLength: animationTableLength,
      frames: frameMeta,
      animations: animMeta,
      totalBytes: total,
      frameBytes: frames.length ? frameMeta[0].length : packedBytesFor(sprite.width, sprite.height, sprite.bpp)
    };
  }

  function concatBlocks(blocks) {
    var total = 0;
    blocks.forEach(function (b) { total += b.bytes.length; });
    var out = new Uint8Array(total);
    var cursor = 0;
    var meta = blocks.map(function (b, i) {
      var entry = Object.assign({}, b.meta || {}, {
        index: i,
        offset: cursor,
        length: b.bytes.length,
        bytes: b.bytes
      });
      out.set(b.bytes, cursor);
      cursor += b.bytes.length;
      return entry;
    });
    return { bytes: out, blocks: meta, totalBytes: total };
  }

  function packSpriteTexpolyBlocks(sprite, paletteHex) {
    var blocks = sprite.frames.map(function (frame, i) {
      var block = buildTexpolyBlock({
        width: sprite.width, height: sprite.height, bpp: sprite.bpp,
        pixels: frame.pixels, palette: paletteHex
      });
      return {
        bytes: block.bytes,
        meta: {
          id: frame.id, name: frame.name, duration: frame.duration,
          width: block.width, height: block.height, bpp: block.bpp,
          paletteBytes: block.paletteOffset === 0 ? 0 : block.dataOffset - block.paletteOffset,
          pixelBytes: block.pixelBytes
        }
      };
    });
    return concatBlocks(blocks);
  }

  function packTileset(tileset, paletteHex) {
    var pal = paletteRgb(paletteHex);
    var paletteBytes = new Uint8Array(48);
    for (var i = 0; i < 16; i++) {
      paletteBytes[i * 3] = pal[i][0];
      paletteBytes[i * 3 + 1] = pal[i][1];
      paletteBytes[i * 3 + 2] = pal[i][2];
    }
    var tileParts = [];
    var tileMeta = [];
    var dataCursor = 0;
    for (i = 0; i < tileset.tiles.length; i++) {
      var tile = tileset.tiles[i];
      var bytes = packPixels(tile.pixels, tileset.tileWidth, tileset.tileHeight, tileset.bpp);
      tileMeta.push({
        index: i, id: tile.id, name: tile.name,
        solid: tile.solid, door: tile.door, wall: tile.wall,
        offset: dataCursor, length: bytes.length, bytes: bytes
      });
      tileParts.push(bytes);
      dataCursor += bytes.length;
    }
    var tileDataStart = 48;
    var tileDataLength = dataCursor;
    var tileTableOffset = tileDataStart + tileDataLength;
    var tileTable = new Uint8Array(tileset.tiles.length * 5);
    for (i = 0; i < tileMeta.length; i++) {
      var tm = tileMeta[i];
      var flags = (tm.solid ? 1 : 0) | (tm.door ? 2 : 0) | (tm.wall ? 4 : 0);
      tileTable[i * 5] = tm.offset & 255;
      tileTable[i * 5 + 1] = (tm.offset >> 8) & 255;
      tileTable[i * 5 + 2] = tm.length & 255;
      tileTable[i * 5 + 3] = (tm.length >> 8) & 255;
      tileTable[i * 5 + 4] = flags;
      tm.tableOffset = tileTableOffset + i * 5;
      tm.flags = flags;
    }
    var total = tileTableOffset + tileTable.length;
    var out = new Uint8Array(total);
    out.set(paletteBytes, 0);
    var pos = tileDataStart;
    for (i = 0; i < tileParts.length; i++) { out.set(tileParts[i], pos); pos += tileParts[i].length; }
    out.set(tileTable, tileTableOffset);
    return {
      bytes: out,
      tileWidth: tileset.tileWidth,
      tileHeight: tileset.tileHeight,
      bpp: tileset.bpp,
      paletteBytes: 48,
      tileDataStart: tileDataStart,
      tileDataLength: tileDataLength,
      tileTableOffset: tileTableOffset,
      tileTableLength: tileTable.length,
      tiles: tileMeta,
      totalBytes: total
    };
  }

  function packTilesetTexpolyBlocks(tileset, paletteHex) {
    var blocks = tileset.tiles.map(function (tile) {
      var block = buildTexpolyBlock({
        width: tileset.tileWidth, height: tileset.tileHeight, bpp: tileset.bpp,
        pixels: tile.pixels, palette: paletteHex
      });
      return {
        bytes: block.bytes,
        meta: {
          id: tile.id, name: tile.name,
          solid: tile.solid, door: tile.door, wall: tile.wall,
          width: block.width, height: block.height, bpp: block.bpp,
          paletteBytes: block.dataOffset - block.paletteOffset,
          pixelBytes: block.pixelBytes
        }
      };
    });
    return concatBlocks(blocks);
  }

  function packTilesetTxcolBlocks(tileset, paletteHex) {
    if (tileset.tileWidth !== 16 || tileset.tileHeight !== 16 || tileset.bpp !== 4) {
      throw new Error('TXCOL blocks require 16x16 tiles at 4bpp (16 colors); current tileset is ' +
        tileset.tileWidth + 'x' + tileset.tileHeight + ' at ' + tileset.bpp + 'bpp.');
    }
    var blocks = tileset.tiles.map(function (tile) {
      return {
        bytes: packTxcolBlock(tile.pixels, paletteHex),
        meta: {
          id: tile.id, name: tile.name,
          solid: tile.solid, door: tile.door, wall: tile.wall,
          width: 16, height: 16, bpp: 4,
          paletteBytes: 48, pixelBytes: 128
        }
      };
    });
    return concatBlocks(blocks);
  }

  function packMapData(map) {
    var w = map.width, h = map.height;
    var cells = new Uint8Array(w * h);
    for (var i = 0; i < cells.length; i++) cells[i] = (map.cells[i] | 0) & 255;
    var cellLen = cells.length;
    var entities = new Uint8Array(map.entities.length * 5);
    for (i = 0; i < map.entities.length; i++) {
      var e = map.entities[i];
      entities[i * 5] = e.x16 & 255;
      entities[i * 5 + 1] = (e.x16 >> 8) & 255;
      entities[i * 5 + 2] = e.y16 & 255;
      entities[i * 5 + 3] = (e.y16 >> 8) & 255;
      entities[i * 5 + 4] = e.type & 255;
    }
    var entityOffset = cellLen;
    var spawnOffset = entityOffset + entities.length;
    var spawn = new Uint8Array(5);
    spawn[0] = map.spawn.x16 & 255;
    spawn[1] = (map.spawn.x16 >> 8) & 255;
    spawn[2] = map.spawn.y16 & 255;
    spawn[3] = (map.spawn.y16 >> 8) & 255;
    spawn[4] = map.spawn.angle & 255;
    var total = spawnOffset + 5;
    var out = new Uint8Array(total);
    out.set(cells, 0);
    out.set(entities, entityOffset);
    out.set(spawn, spawnOffset);
    return {
      bytes: out,
      width: w, height: h,
      cellsOffset: 0, cellsLength: cellLen,
      entityOffset: entityOffset, entityLength: entities.length,
      spawnOffset: spawnOffset, spawnLength: 5,
      entityCount: map.entities.length,
      entities: map.entities.map(function (ent) {
        return { id: ent.id, type: ent.type, x16: ent.x16, y16: ent.y16 };
      }),
      spawn: { x16: map.spawn.x16, y16: map.spawn.y16, angle: map.spawn.angle },
      totalBytes: total
    };
  }

  function packRaycaster(project) {
    var map = project.map;
    var tileset = project.tileset;
    var width = map.width, height = map.height;
    var warnings = [];
    if (width !== 16 || height !== 16) {
      warnings.push('examples/raycaster.bs hardcodes a 16x16 map and 64 max DDA steps; exported map is ' +
        width + 'x' + height + ' — adjust the engine bounds or use 16x16.');
    }
    var mapBytes = new Uint8Array(width * height);
    for (var i = 0; i < mapBytes.length; i++) mapBytes[i] = (map.cells[i] | 0) & 255;
    var entBytes = new Uint8Array(map.entities.length * 3);
    for (i = 0; i < map.entities.length; i++) {
      var e = map.entities[i];
      if (e.x16 > 255 || e.y16 > 255) {
        throw new Error('Raycaster entity ' + e.id + ' at 1/16-cell units (' + e.x16 + ', ' + e.y16 +
          ') exceeds the 1-byte 16x16 coordinate range (0..255). Keep the map 16x16 or move the entity.');
      }
      if (e.type < 1 || e.type > 255) {
        throw new Error('Raycaster entity ' + e.id + ' has an out-of-range type.');
      }
      entBytes[i * 3] = e.x16 & 255;
      entBytes[i * 3 + 1] = e.y16 & 255;
      entBytes[i * 3 + 2] = e.type & 255;
    }
    var wallTiles = [];
    for (i = 0; i < tileset.tiles.length; i++) {
      if (tileset.tiles[i].wall) wallTiles.push(i);
    }
    var texBlocks = [];
    if (wallTiles.length) {
      if (tileset.tileWidth !== 16 || tileset.tileHeight !== 16 || tileset.bpp !== 4) {
        throw new Error('Raycaster wall tiles must be 16x16 at 4bpp (TXCOL). Current tileset is ' +
          tileset.tileWidth + 'x' + tileset.tileHeight + ' at ' + tileset.bpp + 'bpp; resize it or clear the Wall flag on tiles.');
      }
      for (i = 0; i < wallTiles.length; i++) {
        var tIdx = wallTiles[i];
        var tile = tileset.tiles[tIdx];
        texBlocks.push({
          tileIndex: tIdx,
          tileId: tile.id,
          tileName: tile.name,
          slot: i,
          bytes: packTxcolBlock(tile.pixels, project.palette)
        });
      }
    } else {
      warnings.push('No tiles are marked as Wall textures; the export has map and entities only.');
    }
    var mapOffset = 0;
    var entityOffset = mapBytes.length;
    var textureOffset = entityOffset + entBytes.length;
    var texBytesLen = texBlocks.length * 176;
    var total = textureOffset + texBytesLen;
    var out = new Uint8Array(total);
    out.set(mapBytes, 0);
    out.set(entBytes, entityOffset);
    var cursor = textureOffset;
    texBlocks.forEach(function (tb) {
      out.set(tb.bytes, cursor);
      tb.offset = cursor;
      tb.length = 176;
      tb.addressOffset = cursor;
      cursor += 176;
      delete tb.bytes;
    });
    var spawn = {
      x16: map.spawn.x16,
      y16: map.spawn.y16,
      angle: map.spawn.angle,
      px: map.spawn.x16 * 16,
      py: map.spawn.y16 * 16
    };
    if (spawn.px > 65535 || spawn.py > 65535) {
      throw new Error('Spawn point is outside the 16-bit Q8.8 range.');
    }
    return {
      bytes: out,
      width: width, height: height,
      mapOffset: mapOffset, mapLength: mapBytes.length,
      entityOffset: entityOffset, entityLength: entBytes.length,
      textureOffset: textureOffset, textureLength: texBytesLen,
      entityCount: map.entities.length,
      wallTextures: texBlocks,
      spawn: spawn,
      totalBytes: total,
      warnings: warnings
    };
  }

  // ---------------------------------------------------------------------------
  // Text generation: snippets, manifests, and exports
  // ---------------------------------------------------------------------------

  function commentHeader(lines, title, extra) {
    lines.push('; ' + '='.repeat(64));
    lines.push('; ' + title);
    lines.push('; Generated by Bssembler Sprite & Tile Studio');
    if (extra) {
      for (var i = 0; i < extra.length; i++) lines.push('; ' + extra[i]);
    }
    lines.push('; ' + '='.repeat(64));
  }

  function requiredRamRows(endAddress) {
    return Math.min(2048, Math.max(128, Math.ceil(endAddress / 32)));
  }

  function placementWarnings(kind, base, length, bank, romOffset) {
    var warnings = [];
    var end = base + length;
    if (end > 65536) warnings.push(kind + ' RAM destination (' + base + '..' + (end - 1) + ') exceeds the 64 KB address space.');
    if (romOffset + length > 65536) warnings.push(kind + ' ROM placement (bank ' + bank + ', offset ' + romOffset + '..' + (romOffset + length - 1) + ') exceeds the 64 KB bank.');
    if (end > 4096 && end <= 65536) {
      warnings.push(kind + ' ends at RAM byte ' + (end - 1) + ', beyond the default 4 KB; the snippet includes ramh16(' + requiredRamRows(end) + ').');
    }
    return warnings;
  }

  function uniqueByteValues(bytes) {
    var seen = {};
    var count = 0;
    for (var i = 0; i < bytes.length; i++) {
      if (!seen[bytes[i]]) { seen[bytes[i]] = true; count++; }
    }
    return count;
  }

  // Generates a compact init loop that uses repeated put16 and only one pointer
  // variable. Direct byte literals are readable; if the data has too many
  // distinct byte values (which would exhaust compiler constant registers),
  // bytes are composed from nibbles using only constants 0..16.
  function initBlockLines(lines, bytes, base, opts) {
    opts = opts || {};
    var prefix = opts.prefix || 'AST';
    var ptrName = prefix + '_PTR';
    var valName = prefix + '_VAL';
    var unique = uniqueByteValues(bytes);
    var compact = unique > 140;
    var sectionAt = opts.sectionAt || {};
    lines.push('var ' + ptrName + ':u16 = ' + base + 'u16');
    lines.push('var ' + valName + ' = 0');
    if (compact) {
      lines.push('; bytes composed from nibbles (uses only constants 0..16)');
    }
    for (var i = 0; i < bytes.length; i++) {
      if (sectionAt[i]) lines.push('; --- ' + sectionAt[i] + ' ---');
      var b = bytes[i] & 255;
      if (!compact) {
        lines.push(valName + ' = ' + b);
      } else {
        var hi = b >> 4;
        var lo = b & 15;
        if (hi === 0) {
          lines.push(valName + ' = ' + lo);
        } else {
          lines.push(valName + ' = ' + hi);
          lines.push('mlt(' + valName + ', 16, ' + valName + ')');
          if (lo) lines.push('or(' + valName + ', ' + lo + ', ' + valName + ')');
        }
      }
      lines.push('put16(' + valName + ', ' + ptrName + ')');
      if (i < bytes.length - 1) lines.push('inc16(' + ptrName + ')');
    }
    return { ptrName: ptrName, valName: valName, compact: compact, uniqueValues: unique };
  }

  function romLoaderComment(lines, bank, romOffset, base, length) {
    lines.push('');
    lines.push('; --- ROM loader alternative (after importing the .bsrom in bank ' + bank + ' at offset ' + romOffset + ') ---');
    lines.push('; romb(' + bank + ')');
    lines.push('; ipt16(' + romOffset + 'u16, ' + base + 'u16, ' + length + 'u16)');
  }

  function manifestData(base, sections) {
    return sections.map(function (s) {
      return {
        section: s.section,
        offset: s.offset,
        length: s.length,
        address: base + s.offset,
        end: base + s.offset + s.length - 1
      };
    });
  }

  function buildCommonResult(args) {
    // args: kind,title,summary,lines,bytes,base,bank,romOffset,slugSuffix,manifest,warnings
    var bytes = args.bytes;
    var base = args.base;
    var bank = args.bank;
    var romOffset = args.romOffset;
    var end = base + bytes.length;
    var lines = args.lines.slice();
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) {
      return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    }
    var romText;
    try {
      romText = encodeBsrom(bytes, { bank: bank, offset: romOffset, comment: args.romComment || args.title });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    var warnings = (args.warnings || []).slice();
    warnings = warnings.concat(placementWarnings(args.kind, base, bytes.length, bank, romOffset));
    // The repeated put16 loader compiles into a large block of code (roughly
    // 8 bytes/byte for direct literals, ~15 bytes/byte for nibble-composed
    // constants). If the RAM destination sits below the loader's own code,
    // the init loop would overwrite the program or be truncated by RAM size.
    var compactLoader = uniqueByteValues(bytes) > 140;
    var estimatedCode = Math.ceil(bytes.length * (compactLoader ? 15.5 : 8.1) + (compactLoader ? 420 : 140));
    if (base < estimatedCode + 64) {
      var suggestedBase = Math.ceil((estimatedCode + 64) / 32) * 32;
      var collisionWarning = 'The repeated put16 loader compiles to roughly ' + estimatedCode +
        ' bytes of code, so RAM base ' + base + ' would overlap/under-run the loader itself. ' +
        'Choose a RAM base of at least ' + suggestedBase + ' (or paste the snippet after your own code and use a higher base, or use the romb/ipt16 ROM loader instead).';
      warnings.push(collisionWarning);
      lines.push('');
      lines.push('; WARNING: ' + collisionWarning);
    }
    var slug = slugify(args.slugBase || 'assets', 'assets') + '-' + args.slugSuffix;
    return {
      ok: true,
      kind: args.kind,
      title: args.title,
      text: lines.join('\n') + '\n',
      binary: bytes,
      romText: romText,
      filename: slug + '.bs',
      binaryFilename: slug + '.bin',
      romFilename: slug + '.bsrom',
      manifest: args.manifest || { data: [], tables: {}, variables: [], notes: [] },
      warnings: warnings,
      summary: Object.assign({
        dataBytes: bytes.length,
        ramBase: base,
        ramEnd: end - 1,
        romBank: bank,
        romOffset: romOffset,
        ramRows: requiredRamRows(end)
      }, args.summary || {})
    };
  }

  function sectionMap(list) {
    var out = {};
    list.forEach(function (item) { out[item.offset] = item.section; });
    return out;
  }

  function buildSpriteRam(project, options) {
    options = options || {};
    var base = asInt(options.base, DEFAULT_BASE, 0, 65535);
    var bank = asInt(options.bank, 0, 0, 255);
    var romOffset = asInt(options.romOffset, 0, 0, 65535);
    var sprite = project.sprite;
    var packed = packSpriteSheet(sprite);
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var lines = [];
    commentHeader(lines, 'Sprite sheet data - ' + cleanComment(project.title), [
      'Frames: ' + sprite.frames.length + ' (' + sprite.width + 'x' + sprite.height + ', ' + sprite.bpp + 'bpp) | bytes: ' + bytes.length,
      '1bpp frame packing: continuous MSB-first (TEX16-compatible). 2/4bpp: row-aligned MSB-first (TEXPOLY-compatible).',
      'Layout: frame data | frame table (offset u16, length u16 per frame) | durations (u16 ms per frame) | animations',
      'Animation table: count u8, then per animation: loop u8, frameCount u8, frame indices u8...',
      'RAM base ' + base + ' (0x' + hex(base) + ') .. ' + (end - 1) + ' (0x' + hex(end - 1) + ') | ROM bank ' + bank + ' offset ' + romOffset
    ]);
    var ramRows = requiredRamRows(end);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    lines.push('var SPR_BASE:u16 = ' + base + 'u16');
    lines.push('var SPR_FRAME_COUNT = ' + sprite.frames.length);
    lines.push('var SPR_FRAME_TABLE:u16 = ' + (base + packed.frameTableOffset) + 'u16');
    lines.push('var SPR_DURATIONS:u16 = ' + (base + packed.durationTableOffset) + 'u16');
    lines.push('var SPR_ANIMATIONS:u16 = ' + (base + packed.animationTableOffset) + 'u16');
    lines.push('');
    lines.push('; --- RAM loader (repeated put16) ---');
    var sections = [
      { section: 'frame pixel data', offset: 0, length: packed.frameDataLength },
      { section: 'frame table (4 B/frame)', offset: packed.frameTableOffset, length: packed.frameTableLength },
      { section: 'duration table (2 B/frame)', offset: packed.durationTableOffset, length: packed.durationTableLength },
      { section: 'animation table', offset: packed.animationTableOffset, length: packed.animationTableLength }
    ];
    packed.frames.forEach(function (f) {
      sections.push({ section: 'frame ' + f.index + ' "' + f.name + '"', offset: f.offset, length: f.length });
    });
    packed.animations.forEach(function (a) {
      sections.push({ section: 'animation ' + a.index + ' "' + a.name + '"', offset: packed.animationTableOffset + a.offset, length: a.length });
    });
    var init = initBlockLines(lines, bytes, base, { prefix: 'SPR', sectionAt: sectionMap(sections) });
    romLoaderComment(lines, bank, romOffset, base, bytes.length);
    var data = manifestData(base, sections);
    var frameTable = packed.frames.map(function (f) {
      return { index: f.index, id: f.id, name: f.name, duration: f.duration, offset: f.offset, length: f.length, address: base + f.offset };
    });
    var animations = packed.animations.map(function (a) {
      return { index: a.index, id: a.id, name: a.name, loop: a.loop, frameIndices: a.frameIndices, offset: packed.animationTableOffset + a.offset, address: base + packed.animationTableOffset + a.offset, length: a.length };
    });
    var manifest = {
      data: data,
      tables: { frames: frameTable, animations: animations },
      variables: [
        { name: 'SPR_BASE', type: 'u16', value: base, note: 'start of packed sprite sheet' },
        { name: 'SPR_FRAME_COUNT', type: 'u8', value: sprite.frames.length },
        { name: 'SPR_FRAME_TABLE', type: 'u16', value: base + packed.frameTableOffset, note: 'offset/length per frame, relative to SPR_BASE' },
        { name: 'SPR_DURATIONS', type: 'u16', value: base + packed.durationTableOffset, note: 'u16 LE milliseconds per frame' },
        { name: 'SPR_ANIMATIONS', type: 'u16', value: base + packed.animationTableOffset, note: 'animation sequences' }
      ],
      notes: [
        'Each frame record holds offset (u16 LE, relative to SPR_BASE) and length (u16 LE) in frame data.',
        'Frame data for 1bpp is continuous MSB-first (direct TEX16 stream); 2/4bpp frames are row-aligned MSB-first.',
        'Animation records: loop byte, frame count byte, then frame indices (0-based).',
        init.compact
          ? 'The put16 loader composes bytes from nibbles because the data has ' + init.uniqueValues + ' distinct byte values; it uses only constants 0..16.'
          : 'The put16 loader sets each byte literal directly.'
      ]
    };
    return buildCommonResult({
      kind: 'sprites-ram',
      title: 'Sprite sheet RAM data + loader',
      slugBase: project.title, slugSuffix: 'sprites',
      lines: lines, bytes: bytes, base: base, bank: bank, romOffset: romOffset,
      manifest: manifest,
      warnings: [],
      summary: {
        frameCount: sprite.frames.length,
        frameDataBytes: packed.frameDataLength,
        frameTableOffset: packed.frameTableOffset,
        durationTableOffset: packed.durationTableOffset,
        animationTableOffset: packed.animationTableOffset,
        animationCount: sprite.animations.length,
        spriteWidth: sprite.width, spriteHeight: sprite.height, spriteBpp: sprite.bpp
      }
    });
  }

  function buildSpriteTexpoly(project, options) {
    options = options || {};
    var base = asInt(options.base, DEFAULT_BASE, 0, 65535);
    var bank = asInt(options.bank, 0, 0, 255);
    var romOffset = asInt(options.romOffset, 0, 0, 65535);
    var sprite = project.sprite;
    if (!isValidTexpolySize(sprite.width) || !isValidTexpolySize(sprite.height)) {
      return { ok: false, error: 'TEXPOLY blocks need power-of-two frame dimensions from 2 to 256; current frame is ' +
        sprite.width + 'x' + sprite.height + '.' };
    }
    if (texpolyModeForBpp(sprite.bpp) < 0) return { ok: false, error: 'TEXPOLY blocks need 1, 2 or 4bpp.' };
    var packed;
    try { packed = packSpriteTexpolyBlocks(sprite, project.palette); } catch (e) { return { ok: false, error: e.message }; }
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var lines = [];
    commentHeader(lines, 'Sprite TEXPOLY blocks - ' + cleanComment(project.title), [
      'Frames: ' + sprite.frames.length + ' blocks | frame: ' + sprite.width + 'x' + sprite.height + ' ' + sprite.bpp + 'bpp',
      'Each block is a TEXPOLY texture: 8-byte header, palette RGB triples, row-aligned MSB-first pixels.',
      'Block bytes: ' + (packed.blocks[0] ? packed.blocks[0].length : 0) + ' | total bytes: ' + bytes.length,
      'RAM base ' + base + ' (0x' + hex(base) + ') | ROM bank ' + bank + ' offset ' + romOffset
    ]);
    var ramRows = requiredRamRows(end);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    lines.push('var SPR_TEXBASE:u16 = ' + base + 'u16');
    lines.push('var SPR_TEXCOUNT = ' + packed.blocks.length);
    lines.push('var SPR_TEXBLOCK = ' + (packed.blocks[0] ? packed.blocks[0].length : 0));
    lines.push('');
    var sections = packed.blocks.map(function (b) {
      return { section: 'frame ' + b.index + ' "' + b.name + '" TEXPOLY block', offset: b.offset, length: b.length };
    });
    var init = initBlockLines(lines, bytes, base, { prefix: 'SPRTEX', sectionAt: sectionMap(sections) });
    lines.push('');
    lines.push('; For TEXPOLY/MESH texture addresses: block i is at SPR_TEXBASE + i * SPR_TEXBLOCK.');
    romLoaderComment(lines, bank, romOffset, base, bytes.length);
    var manifest = {
      data: manifestData(base, sections),
      tables: {
        blocks: packed.blocks.map(function (b) {
          return { index: b.index, id: b.id, name: b.name, offset: b.offset, length: b.length, address: base + b.offset,
            width: b.width, height: b.height, bpp: b.bpp, paletteBytes: b.paletteBytes, pixelBytes: b.pixelBytes };
        })
      },
      variables: [
        { name: 'SPR_TEXBASE', type: 'u16', value: base, note: 'start of first TEXPOLY block' },
        { name: 'SPR_TEXCOUNT', type: 'u8', value: packed.blocks.length },
        { name: 'SPR_TEXBLOCK', type: 'u8', value: packed.blocks[0] ? packed.blocks[0].length : 0, note: 'fixed bytes per block' }
      ],
      notes: [
        'Each block is 8 header bytes + ' + ((1 << sprite.bpp) * 3) + ' palette bytes + row-aligned pixel data.',
        init.compact ? 'Loader uses nibble-composed byte constants (0..16).' : 'Loader uses direct byte literals.'
      ]
    };
    return buildCommonResult({
      kind: 'sprites-texpoly',
      title: 'Sprite TEXPOLY blocks + loader',
      slugBase: project.title, slugSuffix: 'sprites-texpoly',
      lines: lines, bytes: bytes, base: base, bank: bank, romOffset: romOffset,
      manifest: manifest,
      warnings: [],
      summary: {
        frameCount: packed.blocks.length,
        blockBytes: packed.blocks[0] ? packed.blocks[0].length : 0,
        blockOffset: packed.blocks[0] ? packed.blocks[0].offset : 0,
        spriteWidth: sprite.width, spriteHeight: sprite.height, spriteBpp: sprite.bpp
      }
    });
  }

  function buildTilesetRam(project, options) {
    options = options || {};
    var base = asInt(options.base, DEFAULT_BASE, 0, 65535);
    var bank = asInt(options.bank, 0, 0, 255);
    var romOffset = asInt(options.romOffset, 0, 0, 65535);
    var tileset = project.tileset;
    var packed = packTileset(tileset, project.palette);
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var lines = [];
    commentHeader(lines, 'Tileset data - ' + cleanComment(project.title), [
      'Tiles: ' + tileset.tiles.length + ' (' + tileset.tileWidth + 'x' + tileset.tileHeight + ', ' + tileset.bpp + 'bpp) | bytes: ' + bytes.length,
      'Layout: palette (16 RGB triples = 48 B) | tile pixel data | tile table (offset u16, length u16, flags u8 per tile)',
      'Tile table offsets are relative to tileDataStart (+' + packed.tileDataStart + '). Flags: bit0 solid, bit1 door, bit2 wall texture.',
      '1bpp tile packing: continuous MSB-first; 2/4bpp: row-aligned MSB-first.',
      'RAM base ' + base + ' (0x' + hex(base) + ') | ROM bank ' + bank + ' offset ' + romOffset
    ]);
    var ramRows = requiredRamRows(end);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    lines.push('var TILE_BASE:u16 = ' + base + 'u16');
    lines.push('var TILE_COUNT = ' + tileset.tiles.length);
    lines.push('var TILE_DATA:u16 = ' + (base + packed.tileDataStart) + 'u16');
    lines.push('var TILE_TABLE:u16 = ' + (base + packed.tileTableOffset) + 'u16');
    lines.push('');
    lines.push('; --- RAM loader (repeated put16) ---');
    var sections = [
      { section: 'palette (16 RGB triples)', offset: 0, length: packed.paletteBytes },
      { section: 'tile pixel data', offset: packed.tileDataStart, length: packed.tileDataLength },
      { section: 'tile table (5 B/tile)', offset: packed.tileTableOffset, length: packed.tileTableLength }
    ];
    packed.tiles.forEach(function (t) {
      sections.push({ section: 'tile ' + t.index + ' "' + t.name + '"', offset: packed.tileDataStart + t.offset, length: t.length });
    });
    var init = initBlockLines(lines, bytes, base, { prefix: 'TILE', sectionAt: sectionMap(sections) });
    romLoaderComment(lines, bank, romOffset, base, bytes.length);
    var manifest = {
      data: manifestData(base, sections),
      tables: {
        tiles: packed.tiles.map(function (t) {
          return { index: t.index, id: t.id, name: t.name, solid: t.solid, door: t.door, wall: t.wall,
            offset: t.offset, length: t.length, address: base + packed.tileDataStart + t.offset,
            tableAddress: base + t.tableOffset, flags: t.flags };
        })
      },
      variables: [
        { name: 'TILE_BASE', type: 'u16', value: base },
        { name: 'TILE_COUNT', type: 'u8', value: tileset.tiles.length },
        { name: 'TILE_DATA', type: 'u16', value: base + packed.tileDataStart, note: 'first tile pixel' },
        { name: 'TILE_TABLE', type: 'u16', value: base + packed.tileTableOffset }
      ],
      notes: [
        'Tile table entries are 5 bytes: offset u16 LE (relative to TILE_DATA), length u16 LE, flags u8.',
        'Flags: 1 = solid, 2 = door, 4 = wall texture.',
        init.compact ? 'Loader composes bytes from nibbles (constants 0..16).' : 'Loader sets each byte literal directly.'
      ]
    };
    return buildCommonResult({
      kind: 'tileset-ram',
      title: 'Tileset RAM data + loader',
      slugBase: project.title, slugSuffix: 'tileset',
      lines: lines, bytes: bytes, base: base, bank: bank, romOffset: romOffset,
      manifest: manifest,
      warnings: [],
      summary: {
        tileCount: tileset.tiles.length,
        tileDataStart: packed.tileDataStart,
        tileDataBytes: packed.tileDataLength,
        tileTableOffset: packed.tileTableOffset,
        tileWidth: tileset.tileWidth, tileHeight: tileset.tileHeight, tileBpp: tileset.bpp
      }
    });
  }

  function buildTilesetTexpoly(project, options) {
    options = options || {};
    var base = asInt(options.base, DEFAULT_BASE, 0, 65535);
    var bank = asInt(options.bank, 0, 0, 255);
    var romOffset = asInt(options.romOffset, 0, 0, 65535);
    var tileset = project.tileset;
    if (!isValidTexpolySize(tileset.tileWidth) || !isValidTexpolySize(tileset.tileHeight)) {
      return { ok: false, error: 'TEXPOLY blocks need power-of-two tile dimensions from 2 to 256; current tile is ' +
        tileset.tileWidth + 'x' + tileset.tileHeight + '.' };
    }
    var packed;
    try { packed = packTilesetTexpolyBlocks(tileset, project.palette); } catch (e) { return { ok: false, error: e.message }; }
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var lines = [];
    commentHeader(lines, 'Tileset TEXPOLY blocks - ' + cleanComment(project.title), [
      'Tiles: ' + tileset.tiles.length + ' blocks | tile size: ' + tileset.tileWidth + 'x' + tileset.tileHeight + ' ' + tileset.bpp + 'bpp',
      'Each block is a TEXPOLY texture (header + palette + row-aligned pixels).',
      'Block bytes: ' + (packed.blocks[0] ? packed.blocks[0].length : 0) + ' | total bytes: ' + bytes.length,
      'RAM base ' + base + ' (0x' + hex(base) + ') | ROM bank ' + bank + ' offset ' + romOffset
    ]);
    var ramRows = requiredRamRows(end);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    lines.push('var TILE_TEXBASE:u16 = ' + base + 'u16');
    lines.push('var TILE_TEXCOUNT = ' + packed.blocks.length);
    lines.push('var TILE_TEXBLOCK = ' + (packed.blocks[0] ? packed.blocks[0].length : 0));
    lines.push('');
    var sections = packed.blocks.map(function (b) {
      return { section: 'tile ' + b.index + ' "' + b.name + '" TEXPOLY block', offset: b.offset, length: b.length };
    });
    var init = initBlockLines(lines, bytes, base, { prefix: 'TILETEX', sectionAt: sectionMap(sections) });
    lines.push('');
    lines.push('; TEXPOLY address for tile i is TILE_TEXBASE + i * TILE_TEXBLOCK.');
    romLoaderComment(lines, bank, romOffset, base, bytes.length);
    var manifest = {
      data: manifestData(base, sections),
      tables: {
        blocks: packed.blocks.map(function (b) {
          return { index: b.index, id: b.id, name: b.name, solid: b.solid, door: b.door, wall: b.wall,
            offset: b.offset, length: b.length, address: base + b.offset,
            width: b.width, height: b.height, bpp: b.bpp, paletteBytes: b.paletteBytes, pixelBytes: b.pixelBytes };
        })
      },
      variables: [
        { name: 'TILE_TEXBASE', type: 'u16', value: base },
        { name: 'TILE_TEXCOUNT', type: 'u8', value: packed.blocks.length },
        { name: 'TILE_TEXBLOCK', type: 'u8', value: packed.blocks[0] ? packed.blocks[0].length : 0 }
      ],
      notes: [init.compact ? 'Loader composes bytes from nibbles (constants 0..16).' : 'Loader uses direct byte literals.']
    };
    return buildCommonResult({
      kind: 'tileset-texpoly',
      title: 'Tileset TEXPOLY blocks + loader',
      slugBase: project.title, slugSuffix: 'tileset-texpoly',
      lines: lines, bytes: bytes, base: base, bank: bank, romOffset: romOffset,
      manifest: manifest,
      warnings: [],
      summary: {
        tileCount: packed.blocks.length,
        blockBytes: packed.blocks[0] ? packed.blocks[0].length : 0,
        tileWidth: tileset.tileWidth, tileHeight: tileset.tileHeight, tileBpp: tileset.bpp
      }
    });
  }

  function buildTilesetTxcol(project, options) {
    options = options || {};
    var base = asInt(options.base, DEFAULT_BASE, 0, 65535);
    var bank = asInt(options.bank, 0, 0, 255);
    var romOffset = asInt(options.romOffset, 0, 0, 65535);
    var tileset = project.tileset;
    var packed;
    try { packed = packTilesetTxcolBlocks(tileset, project.palette); } catch (e) { return { ok: false, error: e.message }; }
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var lines = [];
    commentHeader(lines, 'Tileset TXCOL blocks - ' + cleanComment(project.title), [
      'Tiles: ' + tileset.tiles.length + ' blocks x 176 bytes = ' + bytes.length + ' bytes',
      'Each TXCOL block: 48 palette bytes (16 RGB triples) + 128 packed 4bpp pixel bytes (high nibble = left pixel).',
      'RAM base ' + base + ' (0x' + hex(base) + ') | ROM bank ' + bank + ' offset ' + romOffset
    ]);
    var ramRows = requiredRamRows(end);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    lines.push('var TILE_TXCBASE:u16 = ' + base + 'u16');
    lines.push('var TILE_TXCCOUNT = ' + packed.blocks.length);
    lines.push('var TILE_TXCBLOCK = 176');
    lines.push('');
    var sections = packed.blocks.map(function (b) {
      return { section: 'tile ' + b.index + ' "' + b.name + '" TXCOL block', offset: b.offset, length: b.length };
    });
    var init = initBlockLines(lines, bytes, base, { prefix: 'TILETXC', sectionAt: sectionMap(sections) });
    lines.push('');
    lines.push('; TXCOL address for tile i is TILE_TXCBASE + i * 176.');
    romLoaderComment(lines, bank, romOffset, base, bytes.length);
    var manifest = {
      data: manifestData(base, sections),
      tables: {
        blocks: packed.blocks.map(function (b) {
          return { index: b.index, id: b.id, name: b.name, solid: b.solid, door: b.door, wall: b.wall,
            offset: b.offset, length: b.length, address: base + b.offset };
        })
      },
      variables: [
        { name: 'TILE_TXCBASE', type: 'u16', value: base },
        { name: 'TILE_TXCCOUNT', type: 'u8', value: packed.blocks.length },
        { name: 'TILE_TXCBLOCK', type: 'u8', value: 176 }
      ],
      notes: [init.compact ? 'Loader composes bytes from nibbles (constants 0..16).' : 'Loader uses direct byte literals.']
    };
    return buildCommonResult({
      kind: 'tileset-txcol',
      title: 'Tileset TXCOL blocks + loader',
      slugBase: project.title, slugSuffix: 'tileset-txcol',
      lines: lines, bytes: bytes, base: base, bank: bank, romOffset: romOffset,
      manifest: manifest,
      warnings: [],
      summary: {
        tileCount: packed.blocks.length,
        blockBytes: 176
      }
    });
  }

  function buildMapRam(project, options) {
    options = options || {};
    var base = asInt(options.base, DEFAULT_BASE, 0, 65535);
    var bank = asInt(options.bank, 0, 0, 255);
    var romOffset = asInt(options.romOffset, 0, 0, 65535);
    var map = project.map;
    var packed = packMapData(map);
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var lines = [];
    commentHeader(lines, 'Tilemap data - ' + cleanComment(project.title), [
      'Map: "' + cleanComment(map.name) + '" ' + map.width + 'x' + map.height + ' | entities: ' + map.entities.length + ' | bytes: ' + bytes.length,
      'Layout: cells (W x H bytes, tile index) | entities (5 B each: x16 u16, y16 u16, type u8) | spawn (5 B: x16 u16, y16 u16, angle u8)',
      'Entity and spawn x16/y16 are 1/16-cell units. Pair with a tileset export for tile pixels and solid/door flags.',
      'RAM base ' + base + ' (0x' + hex(base) + ') | ROM bank ' + bank + ' offset ' + romOffset
    ]);
    var ramRows = requiredRamRows(end);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    lines.push('var MAP_BASE:u16 = ' + base + 'u16');
    lines.push('var MAP_W = ' + map.width);
    lines.push('var MAP_H = ' + map.height);
    lines.push('var MAP_ENTITIES:u16 = ' + (base + packed.entityOffset) + 'u16');
    lines.push('var MAP_ENTITY_COUNT = ' + map.entities.length);
    lines.push('var MAP_ENTITY_SIZE = 5');
    lines.push('var MAP_SPAWN:u16 = ' + (base + packed.spawnOffset) + 'u16');
    lines.push('');
    lines.push('; --- RAM loader (repeated put16) ---');
    var sections = [
      { section: 'map cells (' + map.width + 'x' + map.height + ')', offset: packed.cellsOffset, length: packed.cellsLength },
      { section: 'entity records (5 B each)', offset: packed.entityOffset, length: packed.entityLength },
      { section: 'spawn record (x16, y16, angle)', offset: packed.spawnOffset, length: 5 }
    ];
    var init = initBlockLines(lines, bytes, base, { prefix: 'MAP', sectionAt: sectionMap(sections) });
    romLoaderComment(lines, bank, romOffset, base, bytes.length);
    var manifest = {
      data: manifestData(base, sections),
      tables: {
        entities: packed.entities.map(function (e, i) {
          return { index: i, id: e.id, type: e.type, x16: e.x16, y16: e.y16, address: base + packed.entityOffset + i * 5 };
        })
      },
      variables: [
        { name: 'MAP_BASE', type: 'u16', value: base },
        { name: 'MAP_W', type: 'u8', value: map.width },
        { name: 'MAP_H', type: 'u8', value: map.height },
        { name: 'MAP_ENTITIES', type: 'u16', value: base + packed.entityOffset },
        { name: 'MAP_ENTITY_COUNT', type: 'u8', value: map.entities.length },
        { name: 'MAP_ENTITY_SIZE', type: 'u8', value: 5 },
        { name: 'MAP_SPAWN', type: 'u16', value: base + packed.spawnOffset }
      ],
      notes: [
        'Map cell order is row-major: address = MAP_BASE + y * MAP_W + x; value is tile index.',
        'Entity record: x16 u16 LE, y16 u16 LE, type u8 (1/16-cell units).',
        'Spawn record: x16 u16 LE, y16 u16 LE, angle u8.',
        init.compact ? 'Loader composes bytes from nibbles (constants 0..16).' : 'Loader uses direct byte literals.'
      ]
    };
    return buildCommonResult({
      kind: 'map-ram',
      title: 'Tilemap RAM data + loader',
      slugBase: project.title, slugSuffix: 'map',
      lines: lines, bytes: bytes, base: base, bank: bank, romOffset: romOffset,
      manifest: manifest,
      warnings: [],
      summary: {
        mapWidth: map.width, mapHeight: map.height,
        entityCount: map.entities.length,
        cellsLength: packed.cellsLength,
        entityOffset: packed.entityOffset,
        entityLength: packed.entityLength,
        spawnOffset: packed.spawnOffset
      }
    });
  }

  function buildRaycasterExport(project, options) {
    options = options || {};
    var base = asInt(options.base, DEFAULT_BASE, 0, 65535);
    var bank = asInt(options.bank, 0, 0, 255);
    var romOffset = asInt(options.romOffset, 0, 0, 65535);
    var packed;
    try { packed = packRaycaster(project); } catch (e) { return { ok: false, error: e.message }; }
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var mapBase = base + packed.mapOffset;
    var entityBase = base + packed.entityOffset;
    var texBase = base + packed.textureOffset;
    var lines = [];
    commentHeader(lines, 'Raycaster map + entity + wall texture data - ' + cleanComment(project.title), [
      'Map: ' + packed.width + 'x' + packed.height + ' | entities: ' + packed.entityCount + ' | wall textures: ' + packed.wallTextures.length + ' x 176 B | bytes: ' + bytes.length,
      'Layout: map cells (row-major bytes) | entity records (x16, y16, type bytes) | TXCOL wall blocks (176 B each)',
      'Spawn: px=' + packed.spawn.px + 'u16 (Q8.8), py=' + packed.spawn.py + 'u16 (Q8.8), pang=' + packed.spawn.angle,
      'Tile codes 1-4 and 9 are the wall slots used by examples/raycaster.bs; edit the mapping below if your tiles differ.'
    ]);
    packed.wallTextures.forEach(function (t) {
      var line = '  tile ' + t.tileIndex + ' "' + cleanComment(t.tileName) + '" -> texture slot ' + t.slot +
        ' @ RAY_TEXBASE + ' + t.offset;
      lines.push('; ' + line);
    });
    if (packed.warnings.length) packed.warnings.forEach(function (w) { lines.push('; WARNING: ' + cleanComment(w)); });
    lines.push('');
    var ramRows = requiredRamRows(end);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('var RAY_MAPBASE:u16 = ' + mapBase + 'u16');
    lines.push('var RAY_MAPW = ' + packed.width);
    lines.push('var RAY_MAPH = ' + packed.height);
    lines.push('var RAY_ENTITYBASE:u16 = ' + entityBase + 'u16');
    lines.push('var RAY_ENTITYCOUNT = ' + packed.entityCount);
    lines.push('var RAY_TEXBASE:u16 = ' + texBase + 'u16');
    lines.push('var RAY_TEXCOUNT = ' + packed.wallTextures.length);
    lines.push('var RAY_TEXBLOCK = 176');
    lines.push('var RAY_SPAWNX:u16 = ' + packed.spawn.px + 'u16');
    lines.push('var RAY_SPAWNY:u16 = ' + packed.spawn.py + 'u16');
    lines.push('var RAY_SPAWNANG = ' + packed.spawn.angle);
    lines.push('');
    lines.push('; --- RAM loader (repeated put16) ---');
    var sections = [
      { section: 'map cells (' + packed.width + 'x' + packed.height + ')', offset: packed.mapOffset, length: packed.mapLength },
      { section: 'entity records (3 B: x16, y16, type)', offset: packed.entityOffset, length: packed.entityLength }
    ];
    packed.wallTextures.forEach(function (t) {
      sections.push({
        section: 'tile ' + t.tileIndex + ' "' + t.tileName + '" TXCOL block (slot ' + t.slot + ')',
        offset: t.offset, length: t.length
      });
    });
    var init = initBlockLines(lines, bytes, base, { prefix: 'RAY', sectionAt: sectionMap(sections) });
    romLoaderComment(lines, bank, romOffset, base, bytes.length);
    var manifest = {
      data: manifestData(base, sections),
      tables: {
        entities: project.map.entities.map(function (e, i) {
          return { index: i, id: e.id, type: e.type, x16: e.x16, y16: e.y16, address: entityBase + i * 3 };
        }),
        wallTextures: packed.wallTextures.map(function (t) {
          return { tileIndex: t.tileIndex, tileId: t.tileId, name: t.tileName, slot: t.slot,
            offset: t.offset, length: t.length, address: base + t.offset };
        })
      },
      variables: [
        { name: 'RAY_MAPBASE', type: 'u16', value: mapBase, note: 'map cell bytes; raycaster.bs MAPBASE equivalent' },
        { name: 'RAY_MAPW', type: 'u8', value: packed.width },
        { name: 'RAY_MAPH', type: 'u8', value: packed.height },
        { name: 'RAY_ENTITYBASE', type: 'u16', value: entityBase, note: 'x16, y16, type bytes' },
        { name: 'RAY_ENTITYCOUNT', type: 'u8', value: packed.entityCount },
        { name: 'RAY_TEXBASE', type: 'u16', value: texBase, note: 'first 176-byte TXCOL wall block' },
        { name: 'RAY_TEXCOUNT', type: 'u8', value: packed.wallTextures.length },
        { name: 'RAY_TEXBLOCK', type: 'u8', value: 176 },
        { name: 'RAY_SPAWNX', type: 'u16', value: packed.spawn.px, note: 'Q8.8 player X (raycaster.bs px)' },
        { name: 'RAY_SPAWNY', type: 'u16', value: packed.spawn.py, note: 'Q8.8 player Y (raycaster.bs py)' },
        { name: 'RAY_SPAWNANG', type: 'u8', value: packed.spawn.angle, note: 'heading byte (raycaster.bs pang)' }
      ],
      notes: [
        'Map cells are tile indices; examples/raycaster.bs maps tiles 1-4 to texture slots 0-3 and tile 9 to slot 4.',
        'Entity record order: x16 byte, y16 byte, type byte (1/16-cell units; type 1 coin, 2 key, 3 gun in the example).',
        'TXCOL blocks are 176 bytes each: 48 palette bytes + 128 packed 4bpp pixel bytes.',
        'Spawn px/py are Q8.8 (x16 * 16) so px=640, py=1920 matches examples/raycaster.bs.',
        init.compact ? 'Loader composes bytes from nibbles (constants 0..16).' : 'Loader uses direct byte literals.'
      ]
    };
    return buildCommonResult({
      kind: 'raycaster',
      title: 'Raycaster map + entities + wall textures',
      slugBase: project.title, slugSuffix: 'raycaster',
      lines: lines, bytes: bytes, base: base, bank: bank, romOffset: romOffset,
      manifest: manifest,
      warnings: packed.warnings.slice(),
      summary: {
        mapWidth: packed.width,
        mapHeight: packed.height,
        mapBytes: packed.mapLength,
        entityCount: packed.entityCount,
        entityBytes: packed.entityLength,
        wallTextureCount: packed.wallTextures.length,
        wallTextureBytes: packed.textureLength,
        spawnPx: packed.spawn.px,
        spawnPy: packed.spawn.py,
        spawnAngle: packed.spawn.angle
      }
    });
  }

  function exportProject(project, kind, options) {
    options = options || {};
    try {
      switch (kind) {
        case 'sprites-ram': return buildSpriteRam(project, options);
        case 'sprites-texpoly': return buildSpriteTexpoly(project, options);
        case 'tileset-ram': return buildTilesetRam(project, options);
        case 'tileset-texpoly': return buildTilesetTexpoly(project, options);
        case 'tileset-txcol': return buildTilesetTxcol(project, options);
        case 'map-ram': return buildMapRam(project, options);
        case 'raycaster': return buildRaycasterExport(project, options);
        default: return { ok: false, error: 'Unknown export kind: ' + kind };
      }
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  // ---------------------------------------------------------------------------
  // Handoff payloads for Bitmap Drawer and ROM Editor
  // ---------------------------------------------------------------------------

  function bitmapHandoffForPixels(pixels, width, height, bpp, paletteHex, name) {
    var pal = normalizePalette(paletteHex);
    if (width === 16 && height === 16 && bpp === 4) {
      return {
        v: 1,
        source: 'spriteStudio',
        mode: 'txcol',
        width: width, height: height,
        palette: pal,
        pixels: pixels.slice(),
        name: name || 'Tile'
      };
    }
    if (bpp === 1) {
      return {
        v: 1,
        source: 'spriteStudio',
        mode: 'bmp',
        width: width, height: height,
        palette: pal,
        pixels: pixels.map(function (v) { return v ? 1 : 0; }),
        ink: pal[4] || '#f2f5f9',
        name: name || 'Bitmap'
      };
    }
    if (isValidTexpolySize(width) && isValidTexpolySize(height) && (bpp === 2 || bpp === 4)) {
      return {
        v: 1,
        source: 'spriteStudio',
        mode: 'texpoly',
        width: width, height: height, bpp: bpp,
        palette: pal,
        pixels: pixels.slice(),
        name: name || 'Texture'
      };
    }
    return {
      error: 'Bitmap Drawer can open 1bpp bitmaps of any size (1-255), or power-of-two 2-256 textures at 1/2/4bpp. This item is ' +
        width + 'x' + height + ' at ' + bpp + 'bpp.'
    };
  }

  var api = {
    FORMAT: FORMAT,
    VERSION: VERSION,
    BPPS: BPPS,
    DEFAULT_BASE: DEFAULT_BASE,
    MAX_SPRITE_DIM: MAX_SPRITE_DIM,
    MAX_TILE_DIM: MAX_TILE_DIM,
    MAX_MAP_DIM: MAX_MAP_DIM,
    MAX_TILES: MAX_TILES,
    MAX_ENTITIES: MAX_ENTITIES,
    MAX_FRAMES: MAX_FRAMES,
    MAX_ANIMATIONS: MAX_ANIMATIONS,
    BUILTIN_PALETTE_HEX: BUILTIN_PALETTE_HEX,
    ENTITY_TYPES: ENTITY_TYPES,
    ARGS: ARGS,
    EXPORT_KINDS: EXPORT_KINDS,
    clamp: clamp,
    asInt: asInt,
    cleanText: cleanText,
    cleanComment: cleanComment,
    slugify: slugify,
    hex: hex,
    pad: pad,
    clone: clone,
    uniqueId: uniqueId,
    nextId: nextId,
    entityTypeLabel: entityTypeLabel,
    parseHexColor: parseHexColor,
    rgbToHex: rgbToHex,
    normalizeHexColor: normalizeHexColor,
    makePresetPalette: makePresetPalette,
    normalizePalette: normalizePalette,
    paletteRgb: paletteRgb,
    bytesToBase64: bytesToBase64,
    makePixels: makePixels,
    resizePixels: resizePixels,
    normalizePixels: normalizePixels,
    packRows: packRows,
    unpackRows: unpackRows,
    packContinuous: packContinuous,
    unpackContinuous: unpackContinuous,
    packPixels: packPixels,
    unpackPixels: unpackPixels,
    packedRowBytes: packedRowBytes,
    packedBytesFor: packedBytesFor,
    isPowerOfTwo: isPowerOfTwo,
    isValidTexpolySize: isValidTexpolySize,
    texpolyModeForBpp: texpolyModeForBpp,
    texpolyBppForMode: texpolyBppForMode,
    buildTexpolyBlock: buildTexpolyBlock,
    packTxcolBlock: packTxcolBlock,
    encodeBsrom: encodeBsrom,
    createProject: createProject,
    createDemoProject: createDemoProject,
    normalizeProject: normalizeProject,
    findFrame: findFrame,
    frameIndex: frameIndex,
    findAnimation: findAnimation,
    findEntity: findEntity,
    newFrame: newFrame,
    duplicateFrame: duplicateFrame,
    deleteFrame: deleteFrame,
    newAnimation: newAnimation,
    duplicateAnimation: duplicateAnimation,
    deleteAnimation: deleteAnimation,
    newTile: newTile,
    duplicateTile: duplicateTile,
    deleteTile: deleteTile,
    newEntity: newEntity,
    deleteEntity: deleteEntity,
    resizeMapCells: resizeMapCells,
    packSpriteSheet: packSpriteSheet,
    packSpriteTexpolyBlocks: packSpriteTexpolyBlocks,
    packTileset: packTileset,
    packTilesetTexpolyBlocks: packTilesetTexpolyBlocks,
    packTilesetTxcolBlocks: packTilesetTxcolBlocks,
    packMapData: packMapData,
    packRaycaster: packRaycaster,
    exportProject: exportProject,
    bitmapHandoffForPixels: bitmapHandoffForPixels
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BssSpriteCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
