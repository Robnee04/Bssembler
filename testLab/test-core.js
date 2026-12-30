/* Bssembler Test & Capture Lab core: pure serialization, hashing, diffing,
 * replay scheduling, regression manifest comparison, GIF/PNG helpers.
 * Works as a classic browser script (window.BssTestCore) and as a Node
 * CommonJS module for headless tests. No DOM or VM access in this file.
 */
(function (root) {
  'use strict';

  var REPLAY_FORMAT = 'bsreplay';
  var REPLAY_VERSION = 1;
  var SNAPSHOT_FORMAT = 'bssnap';
  var SNAPSHOT_VERSION = 1;
  var MANIFEST_FORMAT = 'bsregress';
  var MANIFEST_VERSION = 1;
  var SCREEN_SIZE = 256;
  var DEFAULT_EXPECT_FIELDS = ['framesRun', 'halted', 'binaryBytes', 'cursor', 'screenHash', 'lit', 'ramHash', 'regsHash', 'romHash', 'log'];
  var RESULT_FIELDS = ['framesRun', 'halted', 'timedOut', 'budgetExceeded', 'binaryBytes', 'bits', 'cursor', 'instructions', 'screenHash', 'lit', 'ramHash', 'regsHash', 'romHash', 'log'];
  var KEY_NAMES = {
    8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'Shift', 17: 'Control', 18: 'Alt', 19: 'Pause',
    20: 'CapsLock', 27: 'Escape', 32: ' ', 33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home',
    37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown', 45: 'Insert', 46: 'Delete',
    91: 'Meta', 92: 'Meta', 93: 'ContextMenu'
  };
  for (var vk = 48; vk <= 57; vk++) KEY_NAMES[vk] = String.fromCharCode(vk);
  for (var vk2 = 65; vk2 <= 90; vk2++) KEY_NAMES[vk2] = String.fromCharCode(vk2);
  for (var vk3 = 96; vk3 <= 105; vk3++) KEY_NAMES[vk3] = 'Numpad' + (vk3 - 96);
  for (var vk4 = 112; vk4 <= 123; vk4++) KEY_NAMES[vk4] = 'F' + (vk4 - 111);
  var KEY_CODES = {
    8: 'Backspace', 9: 'Tab', 13: 'Enter', 16: 'ShiftLeft', 17: 'ControlLeft', 18: 'AltLeft',
    27: 'Escape', 32: 'Space', 33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home',
    37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown', 45: 'Insert', 46: 'Delete',
    48: 'Digit0', 49: 'Digit1', 50: 'Digit2', 51: 'Digit3', 52: 'Digit4', 53: 'Digit5', 54: 'Digit6',
    55: 'Digit7', 56: 'Digit8', 57: 'Digit9', 65: 'KeyA', 66: 'KeyB', 67: 'KeyC', 68: 'KeyD', 69: 'KeyE',
    70: 'KeyF', 71: 'KeyG', 72: 'KeyH', 73: 'KeyI', 74: 'KeyJ', 75: 'KeyK', 76: 'KeyL', 77: 'KeyM',
    78: 'KeyN', 79: 'KeyO', 80: 'KeyP', 81: 'KeyQ', 82: 'KeyR', 83: 'KeyS', 84: 'KeyT', 85: 'KeyU',
    86: 'KeyV', 87: 'KeyW', 88: 'KeyX', 89: 'KeyY', 90: 'KeyZ'
  };

  // ---------------------------------------------------------------------------
  // Basic helpers
  // ---------------------------------------------------------------------------

  function clamp(n, min, max) {
    n = Number(n);
    if (!Number.isFinite(n)) n = min;
    return Math.min(max, Math.max(min, n));
  }

  function asInt(value, fallback, min, max) {
    var n = Number(value);
    if (!Number.isFinite(n)) n = fallback;
    n = Math.round(n);
    if (min != null && n < min) n = min;
    if (max != null && n > max) n = max;
    return n;
  }

  function asNumber(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function cleanText(value, fallback, maxLen) {
    if (value == null) return fallback;
    var s = String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return fallback == null ? '' : fallback;
    if (maxLen && s.length > maxLen) s = s.slice(0, maxLen);
    return s;
  }

  function cleanId(value, fallback) {
    var s = String(value == null ? '' : value).trim();
    s = s.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
    return s || fallback || 'item';
  }

  function uniqueId(base, used) {
    var id = base || 'item';
    var n = 2;
    while (used[id]) {
      id = base + '-' + n;
      n++;
    }
    used[id] = true;
    return id;
  }

  function deepClone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function hex32(n) {
    return (n >>> 0).toString(16).padStart(8, '0');
  }

  function hexByte(n) {
    return (n & 255).toString(16).padStart(2, '0');
  }

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array) && !(v instanceof Uint8ClampedArray);
  }

  // ---------------------------------------------------------------------------
  // Base64 / hex / bytes
  // ---------------------------------------------------------------------------

  function bytesToBase64(bytes) {
    if (bytes == null) return '';
    if (typeof bytes === 'string') return bytes;
    var arr = bytes;
    if (typeof Buffer !== 'undefined' && Buffer.from) {
      return Buffer.from(arr.buffer ? arr.buffer : arr, arr.byteOffset || 0, arr.byteLength != null ? arr.byteLength : arr.length).toString('base64');
    }
    var binary = '';
    var chunk = 0x8000;
    for (var i = 0; i < arr.length; i += chunk) {
      var slice = arr.subarray ? arr.subarray(i, Math.min(i + chunk, arr.length)) : arr.slice(i, Math.min(i + chunk, arr.length));
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  }

  var B64_LOOKUP = null;
  function base64ToBytes(text) {
    if (text == null) return new Uint8Array(0);
    var s = String(text).replace(/\s+/g, '');
    if (!s) return new Uint8Array(0);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || s.length % 4 === 1) {
      throw new Error('Invalid base64 data');
    }
    if (typeof Buffer !== 'undefined' && Buffer.from) {
      var cleanBuf = s.replace(/=+$/, '');
      var buf = Buffer.from(cleanBuf, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    if (!B64_LOOKUP) {
      B64_LOOKUP = new Int16Array(128).fill(-1);
      var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      for (var a = 0; a < alphabet.length; a++) B64_LOOKUP[alphabet.charCodeAt(a)] = a;
    }
    var clean = s.replace(/=+$/, '');
    var outLen = Math.floor(clean.length * 3 / 4);
    var out = new Uint8Array(outLen);
    var o = 0;
    for (var i = 0; i < clean.length; i += 4) {
      var c0 = clean.charCodeAt(i);
      var c1 = clean.charCodeAt(i + 1);
      var c2 = i + 2 < clean.length ? clean.charCodeAt(i + 2) : -1;
      var c3 = i + 3 < clean.length ? clean.charCodeAt(i + 3) : -1;
      var v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
      var v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
      var v2 = c2 >= 0 ? (c2 < 128 ? B64_LOOKUP[c2] : -1) : 0;
      var v3 = c3 >= 0 ? (c3 < 128 ? B64_LOOKUP[c3] : -1) : 0;
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new Error('Invalid base64 data');
      var n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
      if (o < outLen) out[o++] = (n >> 16) & 255;
      if (c2 >= 0 && o < outLen) out[o++] = (n >> 8) & 255;
      if (c3 >= 0 && o < outLen) out[o++] = n & 255;
    }
    return out;
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += hexByte(bytes[i]);
    return out;
  }

  function u16le(n) { return [n & 255, (n >> 8) & 255]; }
  function u32leBytes(n) { return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]; }
  function readU16le(bytes, i) { return bytes[i] | (bytes[i + 1] << 8); }
  function readU16be(bytes, i) { return (bytes[i] << 8) | bytes[i + 1]; }
  function readU32be(bytes, i) { return ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0; }

  // ---------------------------------------------------------------------------
  // Hashing
  // ---------------------------------------------------------------------------

  function fnv1a32(bytes, seed) {
    var h = (seed == null ? 0x811c9dc5 : seed) >>> 0;
    if (typeof bytes === 'string') {
      for (var s = 0; s < bytes.length; s++) {
        h ^= bytes.charCodeAt(s) & 255;
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return h >>> 0;
    }
    for (var i = 0; i < bytes.length; i++) {
      h ^= bytes[i] & 255;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  // 64-bit-ish (two independent 32-bit hashes) digest as 16 hex characters.
  function hashBytes(bytes) {
    var h1 = 0x811c9dc5 >>> 0;
    var h2 = 0x9e3779b9 >>> 0;
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i] & 255;
      h1 ^= b;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = (Math.imul(h2, 33) + b + (i & 255)) >>> 0;
    }
    return hex32(h1) + hex32(h2);
  }

  function hashString(text) {
    var s = String(text == null ? '' : text);
    var bytes = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 255;
    return hashBytes(bytes);
  }

  function hashSparseRom(banks) {
    var list = [];
    var src = Array.isArray(banks) ? banks : [];
    for (var i = 0; i < src.length; i++) {
      var entry = src[i];
      if (!entry) continue;
      var bank = asInt(entry.bank, 0, 0, 255);
      var data = typeof entry.data === 'string' ? base64ToBytes(entry.data) : (entry.data || new Uint8Array(0));
      if (data.length) list.push({ bank: bank, data: data });
    }
    list.sort(function (a, b) { return a.bank - b.bank; });
    var h1 = 0x811c9dc5 >>> 0;
    var h2 = 0x9e3779b9 >>> 0;
    var pos = 0;
    function feed(byte) {
      var b = byte & 255;
      h1 ^= b;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = (Math.imul(h2, 33) + b + (pos & 255)) >>> 0;
      pos++;
    }
    feed(0x52); // 'R'
    feed(list.length & 255);
    feed((list.length >> 8) & 255);
    for (var k = 0; k < list.length; k++) {
      var e = list[k];
      var len = e.data.length;
      feed(e.bank);
      feed(len & 255); feed((len >>> 8) & 255); feed((len >>> 16) & 255); feed((len >>> 24) & 255);
      for (var j = 0; j < len; j++) feed(e.data[j]);
    }
    return hex32(h1) + hex32(h2);
  }

  function screenHashFromRGBA(rgba) {
    rgba = rgba || [];
    var lit = 0;
    for (var i = 3; i < rgba.length; i += 4) {
      if (rgba[i] !== 0) lit++;
    }
    return { hash: hashBytes(rgba), lit: lit, pixels: Math.floor(rgba.length / 4) };
  }

  // Sample a scaled canvas image (e.g. 512x512 at scale 2) down to logical 256x256.
  function sampleLogicalRGBA(rgba, canvasWidth, canvasHeight, logicalSize) {
    var size = logicalSize || SCREEN_SIZE;
    var out = new Uint8ClampedArray(size * size * 4);
    if (!rgba || !canvasWidth || !canvasHeight) return out;
    var sx = canvasWidth / size;
    var sy = canvasHeight / size;
    for (var y = 0; y < size; y++) {
      var srcY = Math.min(canvasHeight - 1, Math.floor(y * sy));
      for (var x = 0; x < size; x++) {
        var srcX = Math.min(canvasWidth - 1, Math.floor(x * sx));
        var si = (srcY * canvasWidth + srcX) * 4;
        var di = (y * size + x) * 4;
        out[di] = rgba[si];
        out[di + 1] = rgba[si + 1];
        out[di + 2] = rgba[si + 2];
        out[di + 3] = rgba[si + 3];
      }
    }
    return out;
  }

  // Nearest-neighbour upscale of an RGBA image.
  function scaleRGBA(rgba, width, height, scale) {
    var s = Math.max(1, Math.round(scale || 1));
    if (s === 1) return new Uint8ClampedArray(rgba);
    var ow = width * s;
    var oh = height * s;
    var out = new Uint8ClampedArray(ow * oh * 4);
    for (var y = 0; y < oh; y++) {
      var sy = Math.floor(y / s);
      for (var x = 0; x < ow; x++) {
        var sx = Math.floor(x / s);
        var si = (sy * width + sx) * 4;
        var di = (y * ow + x) * 4;
        out[di] = rgba[si];
        out[di + 1] = rgba[si + 1];
        out[di + 2] = rgba[si + 2];
        out[di + 3] = rgba[si + 3];
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Bit packing (RAM / registers)
  // ---------------------------------------------------------------------------

  function packBits(bits) {
    var len = bits ? bits.length : 0;
    var out = new Uint8Array((len + 7) >> 3);
    for (var i = 0; i < len; i++) {
      if (bits[i]) out[i >> 3] |= 0x80 >> (i & 7);
    }
    return out;
  }

  function unpackBits(bytes, bitLength) {
    var len = bitLength == null ? bytes.length * 8 : asInt(bitLength, bytes.length * 8, 0, 1 << 24);
    var out = new Uint8Array(len);
    for (var i = 0; i < len; i++) {
      out[i] = (bytes[i >> 3] & (0x80 >> (i & 7))) ? 1 : 0;
    }
    return out;
  }

  function packBitsToBase64(bits) {
    return bytesToBase64(packBits(bits));
  }

  function unpackBitsFromBase64(text, bitLength) {
    return Array.prototype.slice.call(unpackBits(base64ToBytes(text), bitLength));
  }

  function packBytesFromBitsToBase64(bits, bitLength) {
    return bytesToBase64(packBits(bits));
  }

  // ---------------------------------------------------------------------------
  // Screen RLE (32-bit RGBA runs) + snapshot screen object
  // ---------------------------------------------------------------------------

  function encodeRLE32(rgba) {
    var pixels = Math.floor((rgba ? rgba.length : 0) / 4);
    var chunks = [];
    var total = 0;
    var i = 0;
    while (i < pixels) {
      var r = rgba[i * 4] & 255;
      var g = rgba[i * 4 + 1] & 255;
      var b = rgba[i * 4 + 2] & 255;
      var a = rgba[i * 4 + 3] & 255;
      var run = 1;
      while (i + run < pixels && run < 65535) {
        var j = (i + run) * 4;
        if ((rgba[j] & 255) !== r || (rgba[j + 1] & 255) !== g || (rgba[j + 2] & 255) !== b || (rgba[j + 3] & 255) !== a) break;
        run++;
      }
      chunks.push((run >> 8) & 255, run & 255, r, g, b, a);
      total += 6;
      i += run;
    }
    return new Uint8Array(chunks);
  }

  function decodeRLE32(bytes, pixelCount) {
    var out = new Uint8ClampedArray(pixelCount * 4);
    var pos = 0;
    var p = 0;
    var len = bytes.length;
    while (p < len) {
      if (p + 6 > len) throw new Error('Truncated screen RLE data');
      var run = (bytes[p] << 8) | bytes[p + 1];
      var r = bytes[p + 2], g = bytes[p + 3], b = bytes[p + 4], a = bytes[p + 5];
      p += 6;
      if (run <= 0) throw new Error('Invalid screen RLE run length');
      if (pos + run > pixelCount) throw new Error('Screen RLE data exceeds image size');
      for (var k = 0; k < run; k++) {
        var o = (pos + k) * 4;
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
      }
      pos += run;
    }
    if (pos !== pixelCount) throw new Error('Screen RLE data does not cover image (' + pos + '/' + pixelCount + ' pixels)');
    return out;
  }

  function encodeScreenRGBA(rgba, width, height) {
    width = asInt(width, SCREEN_SIZE, 1, 4096);
    height = asInt(height, SCREEN_SIZE, 1, 4096);
    if (!rgba || rgba.length < width * height * 4) throw new Error('encodeScreenRGBA: RGBA buffer too small');
    var rle = encodeRLE32(rgba.subarray ? rgba.subarray(0, width * height * 4) : rgba.slice(0, width * height * 4));
    var runs = 0;
    for (var p = 0; p < rle.length; p += 6) runs++;
    return {
      encoding: 'rle32',
      width: width,
      height: height,
      runs: runs,
      data: bytesToBase64(rle),
    };
  }

  function decodeScreenRGBA(screen) {
    if (!isPlainObject(screen)) throw new Error('Missing screen data');
    if (screen.encoding !== 'rle32') throw new Error('Unsupported screen encoding: ' + screen.encoding);
    var width = asInt(screen.width, 0, 1, 4096);
    var height = asInt(screen.height, 0, 1, 4096);
    if (!width || !height) throw new Error('Invalid screen size');
    var bytes = base64ToBytes(screen.data);
    var rgba = decodeRLE32(bytes, width * height);
    return { width: width, height: height, rgba: rgba };
  }

  // ---------------------------------------------------------------------------
  // Snapshots
  // ---------------------------------------------------------------------------

  function normalizePackedField(field, name, maxBits) {
    if (!isPlainObject(field)) throw new Error('Snapshot missing ' + name);
    var bits = asInt(field.bits, 0, 0, maxBits || (1 << 24));
    var bytes = base64ToBytes(field.data);
    if (bytes.length < Math.ceil(bits / 8)) throw new Error('Snapshot ' + name + ' data too short for ' + bits + ' bits');
    return { bits: bits, data: bytesToBase64(bytes) };
  }

  function normalizeRomBanks(banks) {
    var out = [];
    var seen = {};
    var src = Array.isArray(banks) ? banks : [];
    for (var i = 0; i < src.length; i++) {
      var e = src[i];
      if (!isPlainObject(e)) continue;
      var bank = asInt(e.bank, -1, 0, 255);
      if (bank < 0 || seen[bank]) continue;
      var bytes = base64ToBytes(e.data);
      var length = asInt(e.length, bytes.length, 0, 65536);
      if (length > bytes.length) throw new Error('Snapshot ROM bank ' + bank + ' length exceeds data');
      if (length === 0) continue;
      seen[bank] = true;
      out.push({ bank: bank, length: length, data: bytesToBase64(bytes.subarray(0, length)) });
    }
    out.sort(function (a, b) { return a.bank - b.bank; });
    return out;
  }

  function normalizeLogEntries(log) {
    var out = [];
    var src = Array.isArray(log) ? log : [];
    for (var i = 0; i < src.length; i++) {
      var e = src[i];
      if (typeof e === 'string') {
        out.push({ text: e, count: 0 });
      } else if (isPlainObject(e)) {
        out.push({ text: String(e.text == null ? '' : e.text), count: asInt(e.count, 0, 0, 1e9) });
      }
    }
    return out;
  }

  function normalizeSnapshot(raw) {
    if (!isPlainObject(raw)) throw new Error('Snapshot must be an object');
    if (raw.format !== SNAPSHOT_FORMAT) throw new Error('Not a snapshot (format=' + raw.format + ')');
    if (raw.version !== SNAPSHOT_VERSION) throw new Error('Unsupported snapshot version ' + raw.version);
    if (!isPlainObject(raw.state)) throw new Error('Snapshot missing state');
    if (!isPlainObject(raw.meta)) throw new Error('Snapshot missing meta');
    var st = raw.state;
    var ram = normalizePackedField(st.ram, 'ram');
    var regs = normalizePackedField(st.registers, 'registers', 1 << 20);
    if (ram.bits % 8 !== 0) throw new Error('Snapshot RAM bit count must be byte-aligned');
    if (!isPlainObject(st.rom)) throw new Error('Snapshot missing ROM');
    var romBanks = normalizeRomBanks(st.rom.banks);
    var screen = st.screen;
    if (!isPlainObject(screen) || screen.encoding !== 'rle32') throw new Error('Snapshot missing screen');
    var sw = asInt(screen.width, SCREEN_SIZE, 1, 4096);
    var sh = asInt(screen.height, SCREEN_SIZE, 1, 4096);
    var screenBytes = base64ToBytes(screen.data);
    // Validate RLE structure covers the image.
    decodeRLE32(screenBytes, sw * sh);
    var out = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      id: cleanId(raw.id, 'snap'),
      createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : new Date().toISOString(),
      label: cleanText(raw.label != null ? raw.label : raw.meta.label, 'Snapshot', 80),
      meta: {
        label: cleanText(raw.meta.label != null ? raw.meta.label : raw.label, 'Snapshot', 80),
        createdAt: typeof raw.meta.createdAt === 'string' ? raw.meta.createdAt : (typeof raw.createdAt === 'string' ? raw.createdAt : ''),
        sourceName: cleanText(raw.meta.sourceName, '', 120),
        frame: asInt(raw.meta.frame, 0, 0, 1e9),
        step: asInt(raw.meta.step, 0, 0, 1e12),
        instructions: asInt(raw.meta.instructions, 0, 0, 1e12),
        yieldReason: cleanText(raw.meta.yieldReason, '', 24),
        scale: asInt(raw.meta.scale, 2, 1, 8),
        binaryBytes: asInt(raw.meta.binaryBytes, 0, 0, 1e9),
        binaryHash: cleanText(raw.meta.binaryHash, '', 32),
      },
      state: {
        cursor: asInt(st.cursor, 0, 0, 1e9),
        frameCounter: asInt(st.frameCounter, 0, 0, 65535),
        jumpMode: asInt(st.jumpMode, 0, 0, 1),
        overclocked: !!st.overclocked,
        fontMode: asInt(st.fontMode, 0, 0, 5),
        screenColor: cleanText(st.screenColor, '#ffffff', 40),
        halted: !!st.halted,
        runState: cleanText(st.runState, st.halted ? 'halted' : 'paused', 16),
        ram: ram,
        registers: regs,
        rom: { bank: asInt(st.rom.bank, 0, 0, 255), banks: romBanks },
        screen: {
          encoding: 'rle32',
          width: sw,
          height: sh,
          runs: asInt(screen.runs, screenBytes.length / 6, 0, sw * sh),
          data: bytesToBase64(screenBytes),
        },
        posStack: Array.isArray(st.posStack) ? st.posStack.map(function (v) { return asInt(v, 0, 0, 1e9); }) : [],
        keysOn: Array.isArray(st.keysOn) ? st.keysOn.map(function (v) { return asInt(v, 0, 0, 255); }).filter(function (v, i, a) { return a.indexOf(v) === i; }) : [],
        btnsOn: Array.isArray(st.btnsOn) ? st.btnsOn.map(function (v) { return asInt(v, 0, 0, 31); }).filter(function (v, i, a) { return a.indexOf(v) === i; }) : [],
        mouseX: asInt(st.mouseX, 0, 0, 255),
        mouseY: asInt(st.mouseY, 0, 0, 255),
        log: normalizeLogEntries(st.log),
        prevLog: st.prevLog == null ? '' : String(st.prevLog),
        stacks: asInt(st.stacks, 0, 0, 1e9),
        elapsedMs: Math.max(0, asNumber(st.elapsedMs, 0)),
      },
    };
    if (!out.meta.createdAt) out.meta.createdAt = out.createdAt;
    return out;
  }

  var snapshotCounter = 0;
  function createSnapshot(input) {
    input = input || {};
    var now = new Date().toISOString();
    snapshotCounter++;
    var base = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      id: input.id || ('snap-' + Date.now().toString(36) + '-' + snapshotCounter),
      createdAt: input.createdAt || now,
      label: input.label || (input.meta && input.meta.label) || 'Snapshot',
      meta: Object.assign({}, input.meta || {}, { createdAt: (input.meta && input.meta.createdAt) || input.createdAt || now }),
      state: input.state || {},
    };
    return normalizeSnapshot(base);
  }

  function serializeSnapshot(snap) {
    return JSON.stringify(normalizeSnapshot(snap), null, 2);
  }

  function parseSnapshot(text) {
    if (isPlainObject(text)) return normalizeSnapshot(text);
    var raw;
    try {
      raw = JSON.parse(String(text));
    } catch (e) {
      throw new Error('Invalid snapshot JSON: ' + e.message);
    }
    return normalizeSnapshot(raw);
  }

  function snapshotSummary(snap) {
    var s = normalizeSnapshot(snap);
    var ramBytes = base64ToBytes(s.state.ram.data);
    var regBytes = base64ToBytes(s.state.registers.data);
    var romBytes = 0;
    for (var i = 0; i < s.state.rom.banks.length; i++) romBytes += s.state.rom.banks[i].length;
    var screen = decodeScreenRGBA(s.state.screen);
    var sh = screenHashFromRGBA(screen.rgba);
    return {
      id: s.id,
      label: s.label,
      createdAt: s.createdAt,
      sourceName: s.meta.sourceName,
      frame: s.meta.frame,
      step: s.meta.step,
      instructions: s.meta.instructions,
      yieldReason: s.meta.yieldReason,
      cursor: s.state.cursor,
      ramBytes: ramBytes.length,
      regBytes: regBytes.length,
      romBanks: s.state.rom.banks.length,
      romBytes: romBytes,
      screenHash: sh.hash,
      lit: sh.lit,
      screenRuns: s.state.screen.runs,
      logLines: s.state.log.length,
    };
  }

  function diffBytes(a, b, limit, label) {
    limit = limit == null ? 12 : limit;
    var max = Math.max(a.length, b.length);
    var count = 0;
    var first = null;
    var diffs = [];
    for (var i = 0; i < max; i++) {
      var av = i < a.length ? a[i] : null;
      var bv = i < b.length ? b[i] : null;
      if (av !== bv) {
        if (!first) first = { index: i, a: av, b: bv };
        if (diffs.length < limit) diffs.push({ index: i, a: av, b: bv });
        count++;
      }
    }
    return {
      changed: count > 0,
      differCount: count,
      lengthA: a.length,
      lengthB: b.length,
      first: first,
      diffs: diffs,
      label: label || 'bytes',
    };
  }

  function rgbaHex(r, g, b, a) {
    return '#' + hexByte(r) + hexByte(g) + hexByte(b) + (a === 255 ? '' : hexByte(a));
  }

  function decodeSnapshotRomMap(snap) {
    var map = {};
    var banks = snap.state.rom.banks;
    for (var i = 0; i < banks.length; i++) {
      map[banks[i].bank] = base64ToBytes(banks[i].data);
    }
    return map;
  }

  function diffRomBanks(banksA, banksB, limit) {
    limit = limit == null ? 12 : limit;
    var mapA = decodeSnapshotRomMap({ state: { rom: { banks: banksA } } });
    var mapB = decodeSnapshotRomMap({ state: { rom: { banks: banksB } } });
    var keys = {};
    Object.keys(mapA).forEach(function (k) { keys[k] = true; });
    Object.keys(mapB).forEach(function (k) { keys[k] = true; });
    var bankList = Object.keys(keys).map(Number).sort(function (a, b) { return a - b; });
    var count = 0;
    var first = null;
    var diffs = [];
    var banksChanged = [];
    for (var bi = 0; bi < bankList.length; bi++) {
      var bank = bankList[bi];
      var a = mapA[bank] || new Uint8Array(0);
      var b = mapB[bank] || new Uint8Array(0);
      var max = Math.max(a.length, b.length);
      var bankChanged = false;
      for (var off = 0; off < max; off++) {
        var av = off < a.length ? a[off] : 0;
        var bv = off < b.length ? b[off] : 0;
        if (av !== bv) {
          bankChanged = true;
          if (!first) first = { bank: bank, offset: off, address: bank * 65536 + off, a: av, b: bv };
          if (diffs.length < limit) diffs.push({ bank: bank, offset: off, address: bank * 65536 + off, a: av, b: bv });
          count++;
        }
      }
      if (bankChanged) banksChanged.push(bank);
    }
    var nonzeroA = 0, nonzeroB = 0;
    Object.keys(mapA).forEach(function (k) { if (mapA[k].length) nonzeroA++; });
    Object.keys(mapB).forEach(function (k) { if (mapB[k].length) nonzeroB++; });
    return {
      changed: count > 0,
      differCount: count,
      first: first,
      diffs: diffs,
      banksChanged: banksChanged,
      nonZeroBanksA: nonzeroA,
      nonZeroBanksB: nonzeroB,
    };
  }

  function diffScreen(screenA, screenB, limit) {
    limit = limit == null ? 12 : limit;
    var A = decodeScreenRGBA(screenA);
    var B = decodeScreenRGBA(screenB);
    if (A.width !== B.width || A.height !== B.height) {
      return {
        changed: true,
        sizeMismatch: true,
        widthA: A.width, heightA: A.height, widthB: B.width, heightB: B.height,
        differCount: Math.max(A.width * A.height, B.width * B.height),
        totalPixels: Math.max(A.width * A.height, B.width * B.height),
        changedPercent: 100,
        first: null, bbox: null, maxChannelDelta: 255, meanChannelDelta: 0, diffs: [],
      };
    }
    var width = A.width, height = A.height;
    var total = width * height;
    var count = 0;
    var sumDelta = 0;
    var maxDelta = 0;
    var first = null;
    var bbox = null;
    var diffs = [];
    var ra = A.rgba, rb = B.rgba;
    for (var y = 0; y < height; y++) {
      for (var x = 0; x < width; x++) {
        var o = (y * width + x) * 4;
        var dr = Math.abs(ra[o] - rb[o]);
        var dg = Math.abs(ra[o + 1] - rb[o + 1]);
        var db = Math.abs(ra[o + 2] - rb[o + 2]);
        var da = Math.abs(ra[o + 3] - rb[o + 3]);
        if (dr || dg || db || da) {
          count++;
          var pd = dr + dg + db + da;
          sumDelta += pd;
          if (dr > maxDelta) maxDelta = dr;
          if (dg > maxDelta) maxDelta = dg;
          if (db > maxDelta) maxDelta = db;
          if (da > maxDelta) maxDelta = da;
          if (!bbox) bbox = { x0: x, y0: y, x1: x, y1: y };
          else {
            if (x < bbox.x0) bbox.x0 = x;
            if (x > bbox.x1) bbox.x1 = x;
            if (y < bbox.y0) bbox.y0 = y;
            if (y > bbox.y1) bbox.y1 = y;
          }
          if (!first) {
            first = {
              x: x, y: y, index: y * width + x,
              a: { r: ra[o], g: ra[o + 1], b: ra[o + 2], a: ra[o + 3], hex: rgbaHex(ra[o], ra[o + 1], ra[o + 2], ra[o + 3]) },
              b: { r: rb[o], g: rb[o + 1], b: rb[o + 2], a: rb[o + 3], hex: rgbaHex(rb[o], rb[o + 1], rb[o + 2], rb[o + 3]) },
            };
          }
          if (diffs.length < limit) {
            diffs.push({
              x: x, y: y,
              a: rgbaHex(ra[o], ra[o + 1], ra[o + 2], ra[o + 3]),
              b: rgbaHex(rb[o], rb[o + 1], rb[o + 2], rb[o + 3]),
            });
          }
        }
      }
    }
    return {
      changed: count > 0,
      sizeMismatch: false,
      width: width,
      height: height,
      totalPixels: total,
      differCount: count,
      changedPercent: total ? (count * 100 / total) : 0,
      first: first,
      bbox: bbox,
      maxChannelDelta: maxDelta,
      meanChannelDelta: count ? (sumDelta / (count * 4)) : 0,
      diffs: diffs,
      hashA: screenHashFromRGBA(ra).hash,
      hashB: screenHashFromRGBA(rb).hash,
    };
  }

  function diffSnapshots(a, b, options) {
    options = options || {};
    var limit = options.limit == null ? 12 : options.limit;
    var A = normalizeSnapshot(a);
    var B = normalizeSnapshot(b);
    var ramDiff = diffBytes(base64ToBytes(A.state.ram.data), base64ToBytes(B.state.ram.data), limit, 'ram');
    var regDiff = diffBytes(base64ToBytes(A.state.registers.data), base64ToBytes(B.state.registers.data), limit, 'registers');
    var romDiff = diffRomBanks(A.state.rom.banks, B.state.rom.banks, limit);
    var screenDiff = diffScreen(A.state.screen, B.state.screen, limit);
    var changes = [];
    var scalarFields = ['cursor', 'frameCounter', 'screenColor', 'halted', 'runState', 'jumpMode', 'fontMode', 'overclocked', 'mouseX', 'mouseY', 'elapsedMs', 'prevLog', 'stacks'];
    for (var i = 0; i < scalarFields.length; i++) {
      var f = scalarFields[i];
      var av = A.state[f];
      var bv = B.state[f];
      if (typeof av === 'number' && typeof bv === 'number') {
        if (Math.abs(av - bv) > 1e-6) changes.push({ field: f, a: av, b: bv });
      } else if (av !== bv) {
        changes.push({ field: f, a: av, b: bv });
      }
    }
    var arrayFields = ['posStack', 'keysOn', 'btnsOn'];
    for (var ai = 0; ai < arrayFields.length; ai++) {
      var af = arrayFields[ai];
      if (!valuesEqual(A.state[af], B.state[af])) {
        changes.push({ field: af, a: A.state[af].slice(), b: B.state[af].slice() });
      }
    }
    if (A.state.rom.bank !== B.state.rom.bank) changes.push({ field: 'rom.bank', a: A.state.rom.bank, b: B.state.rom.bank });
    var logA = A.state.log.map(function (e) { return e.text + (e.count ? 'x' + e.count : ''); });
    var logB = B.state.log.map(function (e) { return e.text + (e.count ? 'x' + e.count : ''); });
    var logChanged = JSON.stringify(logA) !== JSON.stringify(logB);
    if (logChanged) changes.push({ field: 'log', a: logA, b: logB });
    var ramChanged = ramDiff.changed;
    var regChanged = regDiff.changed;
    var romChanged = romDiff.changed;
    var screenChanged = screenDiff.changed;
    var identical = !ramChanged && !regChanged && !romChanged && !screenChanged && changes.length === 0;
    var changedSections = [];
    if (ramChanged) changedSections.push('ram');
    if (regChanged) changedSections.push('registers');
    if (romChanged) changedSections.push('rom');
    if (screenChanged) changedSections.push('screen');
    if (changes.length) changedSections.push('state');
    return {
      identical: identical,
      changedSections: changedSections,
      meta: {
        a: { id: A.id, label: A.label, frame: A.meta.frame, step: A.meta.step },
        b: { id: B.id, label: B.label, frame: B.meta.frame, step: B.meta.step },
      },
      ram: ramDiff,
      registers: regDiff,
      rom: romDiff,
      screen: screenDiff,
      stateChanges: changes,
      logChanged: logChanged,
    };
  }

  // ---------------------------------------------------------------------------
  // Input events / replay fixtures
  // ---------------------------------------------------------------------------

  function whichFromKey(key) {
    if (key == null) return 0;
    var s = String(key);
    if (s.length === 1) {
      var c = s.toUpperCase().charCodeAt(0);
      if (c >= 65 && c <= 90) return c;
      if (c >= 48 && c <= 57) return c;
      if (s === ' ') return 32;
    }
    for (var code in KEY_NAMES) {
      if (KEY_NAMES[code] === s) return Number(code);
    }
    return 0;
  }

  function keyFromWhich(which) {
    return KEY_NAMES[which] != null ? KEY_NAMES[which] : '';
  }

  function codeFromWhich(which) {
    return KEY_CODES[which] != null ? KEY_CODES[which] : '';
  }

  function normalizeEvent(raw) {
    if (!isPlainObject(raw)) return null;
    var type = String(raw.type || '').toLowerCase();
    var atFrame = asInt(raw.atFrame != null ? raw.atFrame : raw.frame, 0, 0, 10000000);
    var tMs = raw.tMs == null ? null : Math.max(0, asNumber(raw.tMs, 0));
    if (type === 'keydown' || type === 'keyup') {
      var key = raw.key == null ? '' : String(raw.key).slice(0, 32);
      var code = raw.code == null ? '' : String(raw.code).slice(0, 32);
      var which = raw.which != null ? raw.which : (raw.keyCode != null ? raw.keyCode : whichFromKey(key));
      which = asInt(which, 0, 0, 255);
      var ev = { type: type, atFrame: atFrame, tMs: tMs, which: which, key: key, code: code };
      if (raw.repeat) ev.repeat = true;
      if (raw.shiftKey) ev.shiftKey = true;
      if (raw.ctrlKey) ev.ctrlKey = true;
      if (raw.altKey) ev.altKey = true;
      if (raw.metaKey) ev.metaKey = true;
      return ev;
    }
    if (type === 'mousemove' || type === 'mousedown' || type === 'mouseup') {
      return {
        type: type,
        atFrame: atFrame,
        tMs: tMs,
        x: asInt(raw.x, 0, 0, 255),
        y: asInt(raw.y, 0, 0, 255),
        button: type === 'mousemove' ? 0 : asInt(raw.button, 0, 0, 31),
        buttons: asInt(raw.buttons, 0, 0, 255),
      };
    }
    return null;
  }

  function normalizeEvents(events) {
    var out = [];
    var list = Array.isArray(events) ? events : [];
    for (var i = 0; i < list.length; i++) {
      var ev = normalizeEvent(list[i]);
      if (ev) {
        ev._order = i;
        out.push(ev);
      }
    }
    return out;
  }

  function stripInternal(ev) {
    var copy = {};
    for (var k in ev) {
      if (k !== '_order' && ev[k] !== undefined) copy[k] = ev[k];
    }
    return copy;
  }

  // Stable frame sort, coalesce moves and repeated presses inside a frame.
  function mergeEvents(events, options) {
    options = options || {};
    var dedupeMoves = options.dedupeMoves !== false;
    var dropRepeatedKeys = options.dropRepeatedKeys !== false;
    var norm = normalizeEvents(events);
    norm.sort(function (a, b) {
      if (a.atFrame !== b.atFrame) return a.atFrame - b.atFrame;
      return a._order - b._order;
    });
    var merged = [];
    for (var i = 0; i < norm.length; i++) {
      var ev = stripInternal(norm[i]);
      var prev = merged.length ? merged[merged.length - 1] : null;
      if (prev && prev.atFrame === ev.atFrame) {
        if (dedupeMoves && ev.type === 'mousemove' && prev.type === 'mousemove') {
          // Only the final pointer position before the next frame matters.
          merged[merged.length - 1] = ev;
          continue;
        }
        if (dropRepeatedKeys && ev.type === 'keydown' && prev.type === 'keydown' && ev.which === prev.which) continue;
        if (dropRepeatedKeys && ev.type === 'keyup' && prev.type === 'keyup' && ev.which === prev.which) continue;
      }
      merged.push(ev);
    }
    for (var s = 0; s < merged.length; s++) merged[s].seq = s;
    return merged;
  }

  function scheduleReplay(events, totalFrames) {
    var framesCount = asInt(totalFrames, 0, 0, 10000000);
    var norm = normalizeEvents(events);
    norm.sort(function (a, b) {
      if (a.atFrame !== b.atFrame) return a.atFrame - b.atFrame;
      return a._order - b._order;
    });
    var frames = [];
    for (var f = 0; f < framesCount; f++) frames.push([]);
    var ignored = 0;
    for (var i = 0; i < norm.length; i++) {
      var ev = stripInternal(norm[i]);
      var at = ev.atFrame;
      if (at < 0) at = 0;
      if (at >= framesCount) {
        ignored++;
        continue;
      }
      frames[at].push(ev);
    }
    return { totalFrames: framesCount, frames: frames, ignored: ignored };
  }

  function keyEventInit(ev) {
    var which = asInt(ev && ev.which, 0, 0, 255);
    return {
      key: ev && ev.key ? ev.key : keyFromWhich(which),
      code: ev && ev.code ? ev.code : codeFromWhich(which),
      keyCode: which,
      which: which,
      bubbles: true,
      cancelable: true,
      repeat: !!(ev && ev.repeat),
      shiftKey: !!(ev && ev.shiftKey),
      ctrlKey: !!(ev && ev.ctrlKey),
      altKey: !!(ev && ev.altKey),
      metaKey: !!(ev && ev.metaKey),
    };
  }

  function mouseClientPosition(ev, rect) {
    rect = rect || { left: 0, top: 0, width: SCREEN_SIZE, height: SCREEN_SIZE };
    var x = clamp(asInt(ev && ev.x, 0, 0, SCREEN_SIZE - 1), 0, SCREEN_SIZE - 1);
    var y = clamp(asInt(ev && ev.y, 0, 0, SCREEN_SIZE - 1), 0, SCREEN_SIZE - 1);
    var w = rect.width > 0 ? rect.width : SCREEN_SIZE;
    var h = rect.height > 0 ? rect.height : SCREEN_SIZE;
    return {
      clientX: rect.left + (x + 0.5) * (w / SCREEN_SIZE),
      clientY: rect.top + (y + 0.5) * (h / SCREEN_SIZE),
    };
  }

  function mouseEventInit(ev, rect) {
    var pos = mouseClientPosition(ev, rect);
    return {
      clientX: pos.clientX,
      clientY: pos.clientY,
      button: ev && ev.type === 'mousemove' ? 0 : asInt(ev && ev.button, 0, 0, 31),
      buttons: asInt(ev && ev.buttons, 0, 0, 255),
      bubbles: true,
      cancelable: true,
    };
  }

  function normalizeResultFields(input, defaults) {
    var raw = input || {};
    var out = {};
    var fields = RESULT_FIELDS;
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (!(f in raw) || raw[f] == null) continue;
      var v = raw[f];
      if (f === 'halted' || f === 'timedOut' || f === 'budgetExceeded') out[f] = !!v;
      else if (f === 'log') out[f] = Array.isArray(v) ? v.map(function (s) { return String(s); }) : [];
      else if (f === 'screenHash' || f === 'ramHash' || f === 'regsHash' || f === 'romHash') out[f] = String(v).slice(0, 32);
      else out[f] = typeof v === 'number' && Number.isFinite(v) ? v : asInt(v, 0, 0, 1e12);
    }
    if (defaults) {
      var dfields = DEFAULT_EXPECT_FIELDS;
      for (var d = 0; d < dfields.length; d++) {
        var df = dfields[d];
        if (!(df in out) && df in raw && raw[df] != null) out[df] = raw[df];
      }
    }
    return out;
  }

  function normalizeReplaySettings(raw) {
    raw = raw || {};
    return {
      frames: asInt(raw.frames, 0, 0, 10000000),
      maxInstructionsPerFrame: asInt(raw.maxInstructionsPerFrame, 50000, 1, 10000000),
      seed: asInt(raw.seed, 0x1234abcd, 0, 0xFFFFFFFF),
      scale: asInt(raw.scale, 2, 1, 8),
      frameIntervalMs: Math.max(0, asNumber(raw.frameIntervalMs, 16)),
    };
  }

  function normalizeReplayFixture(raw) {
    if (!isPlainObject(raw)) throw new Error('Replay fixture must be an object');
    if (raw.format !== REPLAY_FORMAT) throw new Error('Not a replay fixture (format=' + raw.format + ')');
    if (raw.version !== REPLAY_VERSION) throw new Error('Unsupported replay fixture version ' + raw.version);
    var settings = normalizeReplaySettings(raw.settings);
    var events = mergeEvents(raw.events || [], { dedupeMoves: true, dropRepeatedKeys: true });
    var out = {
      format: REPLAY_FORMAT,
      version: REPLAY_VERSION,
      name: cleanText(raw.name, 'Replay', 80),
      description: cleanText(raw.description, '', 240),
      createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : new Date().toISOString(),
      sourceName: cleanText(raw.sourceName, '', 120),
      source: typeof raw.source === 'string' ? raw.source : '',
      romText: typeof raw.romText === 'string' ? raw.romText : '',
      settings: settings,
      events: events,
      notes: cleanText(raw.notes, '', 400),
    };
    if (isPlainObject(raw.result)) out.result = normalizeResultFields(raw.result);
    else out.result = null;
    // Frame count at least covers the last event frame when no explicit value.
    if (!out.settings.frames && events.length) {
      out.settings.frames = events[events.length - 1].atFrame + 1;
    }
    return out;
  }

  function createReplayFixture(input) {
    input = input || {};
    var now = new Date().toISOString();
    var base = {
      format: REPLAY_FORMAT,
      version: REPLAY_VERSION,
      name: input.name || 'Replay',
      description: input.description || '',
      createdAt: input.createdAt || now,
      sourceName: input.sourceName || '',
      source: input.source || '',
      romText: input.romText || '',
      settings: normalizeReplaySettings(input.settings),
      events: input.events || [],
      result: input.result || null,
      notes: input.notes || '',
    };
    var fixture = normalizeReplayFixture(base);
    if (!fixture.settings.frames) {
      var maxFrame = 0;
      for (var i = 0; i < fixture.events.length; i++) maxFrame = Math.max(maxFrame, fixture.events[i].atFrame + 1);
      fixture.settings.frames = Math.max(maxFrame, 1);
    }
    return fixture;
  }

  function serializeReplayFixture(fixture) {
    return JSON.stringify(normalizeReplayFixture(fixture), null, 2);
  }

  function parseReplayFixture(text) {
    if (isPlainObject(text)) return normalizeReplayFixture(text);
    var raw;
    try {
      raw = JSON.parse(String(text));
    } catch (e) {
      throw new Error('Invalid replay fixture JSON: ' + e.message);
    }
    return normalizeReplayFixture(raw);
  }

  function replayFixtureSummary(fixture) {
    var f = normalizeReplayFixture(fixture);
    var keyEvents = 0, mouseEvents = 0;
    for (var i = 0; i < f.events.length; i++) {
      if (f.events[i].type.indexOf('key') === 0) keyEvents++;
      else mouseEvents++;
    }
    return {
      name: f.name,
      description: f.description,
      events: f.events.length,
      keyEvents: keyEvents,
      mouseEvents: mouseEvents,
      frames: f.settings.frames,
      maxInstructionsPerFrame: f.settings.maxInstructionsPerFrame,
      seed: f.settings.seed,
      scale: f.settings.scale,
      sourceName: f.sourceName,
      sourceBytes: f.source.length,
      hasResult: !!f.result,
      resultFrames: f.result && f.result.framesRun != null ? f.result.framesRun : null,
      createdAt: f.createdAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Regression manifest / result comparison
  // ---------------------------------------------------------------------------

  function normalizeExpect(expect) {
    var out = {};
    if (!isPlainObject(expect)) return out;
    for (var i = 0; i < DEFAULT_EXPECT_FIELDS.length; i++) {
      var f = DEFAULT_EXPECT_FIELDS[i];
      if (!(f in expect) || expect[f] == null) continue;
      var v = expect[f];
      if (f === 'log') out[f] = Array.isArray(v) ? v.map(function (s) { return String(s); }) : [];
      else if (f === 'halted') out[f] = !!v;
      else if (f === 'screenHash' || f === 'ramHash' || f === 'regsHash' || f === 'romHash') out[f] = String(v).slice(0, 32);
      else out[f] = asInt(v, 0, 0, 1e12);
    }
    if ('instructions' in expect && expect.instructions != null) out.instructions = asInt(expect.instructions, 0, 0, 1e12);
    if ('timedOut' in expect && expect.timedOut != null) out.timedOut = !!expect.timedOut;
    if ('budgetExceeded' in expect && expect.budgetExceeded != null) out.budgetExceeded = !!expect.budgetExceeded;
    return out;
  }

  function normalizeManifest(raw) {
    if (!isPlainObject(raw)) throw new Error('Manifest must be an object');
    if (raw.format != null && raw.format !== MANIFEST_FORMAT) throw new Error('Not a regression manifest (format=' + raw.format + ')');
    if (raw.version != null && raw.version !== MANIFEST_VERSION) throw new Error('Unsupported manifest version ' + raw.version);
    var rd = isPlainObject(raw.defaults) ? raw.defaults : {};
    var defaults = {
      frames: asInt(rd.frames, 2, 0, 100000),
      maxInstructions: asInt(rd.maxInstructions, 500000, 1, 100000000),
      timeoutMs: asInt(rd.timeoutMs, 10000, 100, 600000),
      scale: asInt(rd.scale, 2, 1, 8),
      seed: asInt(rd.seed, 0x5eed1234, 0, 0xFFFFFFFF),
      stopAtHalt: !!rd.stopAtHalt,
    };
    var used = {};
    var cases = [];
    var src = Array.isArray(raw.cases) ? raw.cases : [];
    for (var i = 0; i < src.length; i++) {
      var c = src[i];
      if (!isPlainObject(c)) continue;
      var id = uniqueId(cleanId(c.id || c.title || ('case-' + (i + 1)), 'case-' + (i + 1)), used);
      var entry = {
        id: id,
        title: cleanText(c.title, id, 120),
        file: cleanText(c.file, '', 240),
        source: typeof c.source === 'string' ? c.source : '',
        romFile: cleanText(c.romFile, '', 240),
        frames: asInt(c.frames != null ? c.frames : defaults.frames, defaults.frames, 0, 100000),
        maxInstructions: asInt(c.maxInstructions != null ? c.maxInstructions : defaults.maxInstructions, defaults.maxInstructions, 1, 100000000),
        timeoutMs: asInt(c.timeoutMs != null ? c.timeoutMs : defaults.timeoutMs, defaults.timeoutMs, 100, 600000),
        scale: asInt(c.scale != null ? c.scale : defaults.scale, defaults.scale, 1, 8),
        seed: asInt(c.seed != null ? c.seed : defaults.seed, defaults.seed, 0, 0xFFFFFFFF),
        stopAtHalt: c.stopAtHalt != null ? !!c.stopAtHalt : defaults.stopAtHalt,
        expect: normalizeExpect(c.expect),
      };
      if (!entry.file && !entry.source) {
        // Keep the entry but flag it so the runner can report an error row.
        entry.missingSource = true;
      }
      cases.push(entry);
    }
    return {
      format: MANIFEST_FORMAT,
      version: MANIFEST_VERSION,
      name: cleanText(raw.name, 'Bssembler regression manifest', 120),
      description: cleanText(raw.description, '', 300),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      defaults: defaults,
      cases: cases,
    };
  }

  function createManifest(cases, options) {
    options = options || {};
    return normalizeManifest({
      format: MANIFEST_FORMAT,
      version: MANIFEST_VERSION,
      name: options.name || 'Bssembler regression manifest',
      description: options.description || '',
      updatedAt: new Date().toISOString(),
      defaults: options.defaults || {},
      cases: cases || [],
    });
  }

  function valuesEqual(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    return false;
  }

  function compareResult(expect, actual) {
    var exp = normalizeExpect(expect);
    var act = actual || {};
    var checks = [];
    var failures = [];
    var fields = Object.keys(exp);
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      var expected = exp[f];
      var actualValue = act[f];
      var pass = actualValue !== undefined && actualValue !== null && valuesEqual(expected, actualValue);
      var check = { field: f, expected: expected, actual: actualValue === undefined ? null : actualValue, pass: pass };
      checks.push(check);
      if (!pass) {
        var msg;
        if (f === 'log') {
          msg = 'log differs (expected ' + (expected || []).length + ' line(s), got ' + ((actualValue && actualValue.length) || 0) + ')';
        } else {
          msg = f + ' expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actualValue === undefined ? null : actualValue);
        }
        failures.push({ field: f, expected: expected, actual: actualValue === undefined ? null : actualValue, message: msg });
      }
    }
    return {
      pass: failures.length === 0 && checks.length > 0,
      empty: checks.length === 0,
      checks: checks,
      failures: failures,
    };
  }

  function makeExpectationFromResult(result, fields) {
    var list = fields || DEFAULT_EXPECT_FIELDS;
    var out = {};
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      if (result && result[f] !== undefined && result[f] !== null) {
        out[f] = Array.isArray(result[f]) ? result[f].slice() : result[f];
      }
    }
    return normalizeExpect(out);
  }

  function updateManifestFromResults(manifest, resultsById, options) {
    options = options || {};
    var m = normalizeManifest(manifest);
    var fields = options.fields || DEFAULT_EXPECT_FIELDS;
    var usedIds = options.ids ? options.ids.slice() : null;
    var updatedCount = 0;
    for (var i = 0; i < m.cases.length; i++) {
      var c = m.cases[i];
      if (usedIds && usedIds.indexOf(c.id) === -1) continue;
      var entry = resultsById ? resultsById[c.id] : null;
      if (!entry) continue;
      var result = entry.result ? entry.result : entry;
      if (!result || result.error) continue;
      var next = makeExpectationFromResult(result, fields);
      if (options.replaceExpect) c.expect = next;
      else {
        var merged = Object.assign({}, c.expect, next);
        c.expect = normalizeExpect(merged);
      }
      updatedCount++;
    }
    m.updatedAt = new Date().toISOString();
    return { manifest: m, updatedCount: updatedCount };
  }

  function manifestSummary(manifest) {
    var m = normalizeManifest(manifest);
    var withExpect = 0;
    for (var i = 0; i < m.cases.length; i++) {
      if (Object.keys(m.cases[i].expect).length) withExpect++;
    }
    return {
      name: m.name,
      cases: m.cases.length,
      withExpect: withExpect,
      withoutExpect: m.cases.length - withExpect,
      updatedAt: m.updatedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // GIF89a encoder (LZW, global/local palette, delay, looping)
  // ---------------------------------------------------------------------------

  function rgbKey(r, g, b) { return (r << 16) | (g << 8) | b; }

  function compositeRgb(rgba, pixelIndex) {
    var o = pixelIndex * 4;
    var a = rgba[o + 3];
    if (a === 255) return { r: rgba[o], g: rgba[o + 1], b: rgba[o + 2] };
    // Transparent / translucent pixels are composited over black for GIF.
    var af = a / 255;
    return { r: Math.round(rgba[o] * af), g: Math.round(rgba[o + 1] * af), b: Math.round(rgba[o + 2] * af) };
  }

  function histogramForFrames(frames, maxColors) {
    var hist = new Map();
    for (var f = 0; f < frames.length; f++) {
      var rgba = frames[f].rgba;
      var pixels = Math.floor(rgba.length / 4);
      for (var p = 0; p < pixels; p++) {
        var c = compositeRgb(rgba, p);
        var key = rgbKey(c.r, c.g, c.b);
        var e = hist.get(key);
        if (e) e.count++;
        else hist.set(key, { r: c.r, g: c.g, b: c.b, count: 1 });
      }
    }
    return hist;
  }

  function boxStats(colors) {
    var rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0, count = 0;
    for (var i = 0; i < colors.length; i++) {
      var c = colors[i];
      if (c.r < rMin) rMin = c.r; if (c.r > rMax) rMax = c.r;
      if (c.g < gMin) gMin = c.g; if (c.g > gMax) gMax = c.g;
      if (c.b < bMin) bMin = c.b; if (c.b > bMax) bMax = c.b;
      count += c.count;
    }
    var rr = rMax - rMin, gr = gMax - gMin, br = bMax - bMin;
    var channel = 0;
    if (gr >= rr && gr >= br) channel = 1;
    if (br >= rr && br >= gr && br > gr) channel = 2;
    if (rr >= gr && rr >= br) channel = 0;
    var range = channel === 0 ? rr : (channel === 1 ? gr : br);
    return { rMin: rMin, rMax: rMax, gMin: gMin, gMax: gMax, bMin: bMin, bMax: bMax, count: count, channel: channel, range: range };
  }

  function medianCutPalette(hist, maxColors) {
    var colors = [];
    hist.forEach(function (e) { colors.push(e); });
    var max = clamp(maxColors || 256, 2, 256);
    if (!colors.length) return [{ r: 0, g: 0, b: 0 }];
    var boxes = [{ colors: colors, stats: boxStats(colors) }];
    while (boxes.length < max) {
      var bestIndex = -1;
      var bestScore = -1;
      for (var i = 0; i < boxes.length; i++) {
        var b = boxes[i];
        if (b.colors.length < 2 || b.stats.range <= 0) continue;
        var score = b.stats.range * Math.max(1, b.colors.length);
        if (score > bestScore) { bestScore = score; bestIndex = i; }
      }
      if (bestIndex < 0) break;
      var box = boxes[bestIndex];
      var ch = box.stats.channel;
      var prop = ch === 0 ? 'r' : (ch === 1 ? 'g' : 'b');
      box.colors.sort(function (a, b2) {
        return (a[prop] - b2[prop]) || (a.r - b2.r) || (a.g - b2.g) || (a.b - b2.b);
      });
      var total = box.stats.count;
      var half = total / 2;
      var acc = 0;
      var split = 1;
      for (var k = 0; k < box.colors.length - 1; k++) {
        acc += box.colors[k].count;
        if (acc >= half) { split = k + 1; break; }
        split = k + 2;
      }
      if (split >= box.colors.length) split = box.colors.length - 1;
      if (split < 1) split = 1;
      var left = box.colors.slice(0, split);
      var right = box.colors.slice(split);
      boxes.splice(bestIndex, 1, { colors: left, stats: boxStats(left) }, { colors: right, stats: boxStats(right) });
    }
    var palette = [];
    for (var bi = 0; bi < boxes.length; bi++) {
      var cs = boxes[bi].colors;
      var sr = 0, sg = 0, sb = 0, sc = 0;
      for (var ci = 0; ci < cs.length; ci++) {
        var c = cs[ci];
        sr += c.r * c.count;
        sg += c.g * c.count;
        sb += c.b * c.count;
        sc += c.count;
      }
      palette.push({ r: Math.round(sr / sc), g: Math.round(sg / sc), b: Math.round(sb / sc) });
    }
    return palette;
  }

  function buildPaletteForFrames(frames, maxColors, exact) {
    var hist = histogramForFrames(frames);
    var palette = [];
    var exactMap = null;
    if (exact && hist.size <= maxColors) {
      exactMap = new Map();
      hist.forEach(function (e, key) {
        exactMap.set(key, palette.length);
        palette.push({ r: e.r, g: e.g, b: e.b });
      });
    } else {
      palette = medianCutPalette(hist, maxColors);
    }
    var bits = 1;
    while ((1 << bits) < palette.length) bits++;
    if (bits > 8) bits = 8;
    var tableSize = 1 << bits;
    var table = new Uint8Array(tableSize * 3);
    for (var i = 0; i < palette.length && i < tableSize; i++) {
      table[i * 3] = palette[i].r;
      table[i * 3 + 1] = palette[i].g;
      table[i * 3 + 2] = palette[i].b;
    }
    return { palette: palette, table: table, bits: bits, tableSize: tableSize, exactMap: exactMap };
  }

  function buildColorMapper(paletteInfo) {
    var cache = new Map();
    if (paletteInfo.exactMap) {
      var exact = paletteInfo.exactMap;
      return function (r, g, b) {
        var v = exact.get(rgbKey(r, g, b));
        return v == null ? 0 : v;
      };
    }
    var pal = paletteInfo.palette;
    return function (r, g, b) {
      var key = rgbKey(r, g, b);
      var hit = cache.get(key);
      if (hit !== undefined) return hit;
      var best = 0;
      var bestD = Infinity;
      for (var i = 0; i < pal.length; i++) {
        var dr = r - pal[i].r, dg = g - pal[i].g, db = b - pal[i].b;
        var d = dr * dr + dg * dg + db * db;
        if (d < bestD) { bestD = d; best = i; if (d === 0) break; }
      }
      cache.set(key, best);
      return best;
    };
  }

  function indexFrame(rgba, mapper) {
    var pixels = Math.floor(rgba.length / 4);
    var out = new Uint8Array(pixels);
    for (var p = 0; p < pixels; p++) {
      var o = p * 4;
      var a = rgba[o + 3];
      var r, g, b;
      if (a === 255) {
        r = rgba[o]; g = rgba[o + 1]; b = rgba[o + 2];
      } else if (a === 0) {
        r = 0; g = 0; b = 0;
      } else {
        var af = a / 255;
        r = Math.round(rgba[o] * af);
        g = Math.round(rgba[o + 1] * af);
        b = Math.round(rgba[o + 2] * af);
      }
      out[p] = mapper(r, g, b);
    }
    return out;
  }

  function lzwEncode(indices, minCodeSize) {
    minCodeSize = clamp(minCodeSize, 2, 8);
    var clearCode = 1 << minCodeSize;
    var eoiCode = clearCode + 1;
    var codeSize = minCodeSize + 1;
    var nextCode = eoiCode + 1;
    var dict = new Map();
    var out = [];
    var bitBuf = 0;
    var bitCount = 0;
    function emit(code, size) {
      bitBuf |= code << bitCount;
      bitCount += size;
      while (bitCount >= 8) {
        out.push(bitBuf & 255);
        bitBuf >>>= 8;
        bitCount -= 8;
      }
    }
    emit(clearCode, codeSize);
    var len = indices.length;
    if (len === 0) {
      emit(eoiCode, codeSize);
      if (bitCount > 0) out.push(bitBuf & 255);
      return new Uint8Array(out);
    }
    var prefix = indices[0];
    for (var i = 1; i < len; i++) {
      var k = indices[i];
      var key = (prefix << 8) | k;
      var found = dict.get(key);
      if (found !== undefined) {
        prefix = found;
        continue;
      }
      emit(prefix, codeSize);
      if (nextCode < 4096) {
        dict.set(key, nextCode);
        nextCode++;
        // GIF's decoder is one table entry behind the encoder: bump the code
        // width only once the next assigned code no longer fits.
        if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
      } else {
        emit(clearCode, codeSize);
        dict.clear();
        codeSize = minCodeSize + 1;
        nextCode = eoiCode + 1;
      }
      prefix = k;
    }
    emit(prefix, codeSize);
    emit(eoiCode, codeSize);
    if (bitCount > 0) out.push(bitBuf & 255);
    return new Uint8Array(out);
  }

  function writeSubBlocks(out, data) {
    var pos = 0;
    while (pos < data.length) {
      var n = Math.min(255, data.length - pos);
      out.push(n);
      for (var i = 0; i < n; i++) out.push(data[pos + i]);
      pos += n;
    }
    out.push(0);
  }

  function encodeGIF(options) {
    options = options || {};
    var frames = Array.isArray(options.frames) ? options.frames : [];
    if (!frames.length) throw new Error('encodeGIF: no frames');
    var width = asInt(options.width, frames[0].width || SCREEN_SIZE, 1, 65535);
    var height = asInt(options.height, frames[0].height || SCREEN_SIZE, 1, 65535);
    var paletteMode = options.paletteMode === 'local' ? 'local' : 'global';
    var maxColors = clamp(options.maxColors || 256, 2, 256);
    var defaultDelay = Math.max(0, asNumber(options.delayMs, 100));
    for (var fi = 0; fi < frames.length; fi++) {
      var fr = frames[fi];
      if (!fr || !fr.rgba || fr.rgba.length < width * height * 4) {
        throw new Error('encodeGIF: frame ' + fi + ' has invalid RGBA data');
      }
    }
    var loopCount = null;
    if (options.loop === false) loopCount = null;
    else if (options.loop === true || options.loop == null) loopCount = 0;
    else if (typeof options.loop === 'number' && Number.isFinite(options.loop)) loopCount = Math.max(0, Math.round(options.loop)) & 0xFFFF;

    var bytes = [];
    function push(arr) { for (var i = 0; i < arr.length; i++) bytes.push(arr[i]); }

    // Header
    push([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); // GIF89a

    var globalPalette = null;
    if (paletteMode === 'global') {
      globalPalette = buildPaletteForFrames(frames, maxColors, options.exact !== false);
    }
    var lsdPacked = 0x70;
    if (globalPalette) lsdPacked = 0x80 | 0x70 | ((globalPalette.bits - 1) & 7);
    push(u16le(width));
    push(u16le(height));
    bytes.push(lsdPacked, 0, 0);
    if (globalPalette) push(globalPalette.table);

    // NETSCAPE2.0 looping extension
    if (loopCount != null) {
      push([0x21, 0xFF, 0x0B]);
      var app = 'NETSCAPE2.0';
      for (var a = 0; a < app.length; a++) bytes.push(app.charCodeAt(a));
      push([0x03, 0x01, loopCount & 255, (loopCount >> 8) & 255, 0x00]);
    }

    var globalMapper = globalPalette ? buildColorMapper(globalPalette) : null;
    var palettesUsed = globalPalette ? globalPalette.tableSize : 0;
    for (var fi2 = 0; fi2 < frames.length; fi2++) {
      var frame = frames[fi2];
      var localInfo = null;
      var mapper;
      if (globalPalette) {
        mapper = globalMapper;
      } else {
        localInfo = buildPaletteForFrames([frame], maxColors, options.exact !== false);
        mapper = buildColorMapper(localInfo);
        if (localInfo.tableSize > palettesUsed) palettesUsed = localInfo.tableSize;
      }
      var indices = indexFrame(frame.rgba, mapper);
      var delayMs = frame.delayMs != null ? Math.max(0, asNumber(frame.delayMs, defaultDelay)) : defaultDelay;
      var delayCs = clamp(Math.round(delayMs / 10), 0, 65535);
      // Graphic Control Extension
      push([0x21, 0xF9, 0x04, 0x04]);
      push(u16le(delayCs));
      push([0x00, 0x00]);
      // Image Descriptor
      bytes.push(0x2C);
      push(u16le(0)); push(u16le(0));
      push(u16le(width)); push(u16le(height));
      if (localInfo) {
        bytes.push(0x80 | ((localInfo.bits - 1) & 7));
        push(localInfo.table);
      } else {
        bytes.push(0x00);
      }
      var paletteBits = localInfo ? localInfo.bits : globalPalette.bits;
      var minCodeSize = Math.max(2, paletteBits);
      bytes.push(minCodeSize);
      var compressed = lzwEncode(indices, minCodeSize);
      writeSubBlocks(bytes, compressed);
    }
    bytes.push(0x3B); // trailer
    return {
      bytes: new Uint8Array(bytes),
      width: width,
      height: height,
      frameCount: frames.length,
      paletteMode: paletteMode,
      paletteSize: palettesUsed,
      loopCount: loopCount,
      delaysMs: frames.map(function (f) { return f.delayMs != null ? f.delayMs : defaultDelay; }),
    };
  }

  function skipSubBlocks(bytes, pos) {
    while (pos < bytes.length) {
      var n = bytes[pos++];
      if (n === 0) return pos;
      pos += n;
      if (pos > bytes.length) throw new Error('Truncated GIF sub-block');
    }
    throw new Error('Unterminated GIF sub-block');
  }

  function parseGIFInfo(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.length < 13) throw new Error('GIF too short');
    var header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (header !== 'GIF89a' && header !== 'GIF87a') throw new Error('Invalid GIF header');
    var width = readU16le(bytes, 6);
    var height = readU16le(bytes, 8);
    var packed = bytes[10];
    var hasGct = !!(packed & 0x80);
    var gctSize = hasGct ? (1 << ((packed & 7) + 1)) : 0;
    var pos = 13;
    if (hasGct) pos += gctSize * 3;
    if (pos > bytes.length) throw new Error('Truncated GIF color table');
    var loopCount = null;
    var frames = [];
    var trailer = false;
    var gce = null;
    while (pos < bytes.length) {
      var block = bytes[pos++];
      if (block === 0x3B) { trailer = true; break; }
      if (block === 0x21) {
        if (pos >= bytes.length) throw new Error('Truncated GIF extension');
        var label = bytes[pos++];
        if (label === 0xF9) {
          var size = bytes[pos++];
          if (size !== 4) throw new Error('Bad GIF graphic control extension');
          var gpacked = bytes[pos];
          var delayCs = readU16le(bytes, pos + 1);
          var transparentIndex = bytes[pos + 3];
          gce = {
            disposal: (gpacked >> 2) & 7,
            transparent: !!(gpacked & 1),
            transparentIndex: transparentIndex,
            delayCs: delayCs,
            delayMs: delayCs * 10,
          };
          pos += 4;
          if (bytes[pos++] !== 0) throw new Error('Bad GIF GCE terminator');
        } else if (label === 0xFF) {
          var appSize = bytes[pos++];
          var appId = '';
          for (var i = 0; i < appSize; i++) appId += String.fromCharCode(bytes[pos + i]);
          pos += appSize;
          var subStart = pos;
          if (appId === 'NETSCAPE2.0') {
            var subLen = bytes[pos++];
            if (subLen === 3 && bytes[pos] === 1) {
              loopCount = bytes[pos + 1] | (bytes[pos + 2] << 8);
            }
            pos = subStart + subLen + 1;
            pos = skipSubBlocks(bytes, pos);
          } else {
            pos = skipSubBlocks(bytes, pos);
          }
        } else {
          pos = skipSubBlocks(bytes, pos);
        }
      } else if (block === 0x2C) {
        if (pos + 9 > bytes.length) throw new Error('Truncated GIF image descriptor');
        var left = readU16le(bytes, pos);
        var top = readU16le(bytes, pos + 2);
        var fw = readU16le(bytes, pos + 4);
        var fh = readU16le(bytes, pos + 6);
        var ipacked = bytes[pos + 8];
        pos += 9;
        var hasLct = !!(ipacked & 0x80);
        var lctSize = hasLct ? (1 << ((ipacked & 7) + 1)) : 0;
        if (hasLct) pos += lctSize * 3;
        if (pos >= bytes.length) throw new Error('Truncated GIF LZW data');
        var minCodeSize = bytes[pos++];
        var dataStart = pos;
        pos = skipSubBlocks(bytes, pos);
        var dataBytes = 0;
        var p2 = dataStart;
        while (p2 < pos - 1) {
          var n2 = bytes[p2++];
          if (n2 === 0) break;
          dataBytes += n2;
          p2 += n2;
        }
        frames.push({
          left: left, top: top, width: fw, height: fh,
          hasLocalPalette: hasLct,
          paletteSize: hasLct ? lctSize : gctSize,
          minCodeSize: minCodeSize,
          compressedBytes: dataBytes,
          delayMs: gce ? gce.delayMs : null,
          delayCs: gce ? gce.delayCs : null,
          disposal: gce ? gce.disposal : 0,
          transparent: gce ? gce.transparent : false,
        });
        gce = null;
      } else {
        throw new Error('Unknown GIF block 0x' + hexByte(block) + ' at ' + (pos - 1));
      }
    }
    if (!trailer) throw new Error('GIF missing trailer');
    return {
      header: header,
      width: width,
      height: height,
      hasGlobalPalette: hasGct,
      globalPaletteSize: gctSize,
      loopCount: loopCount,
      frames: frames,
      trailer: trailer,
      byteLength: bytes.length,
    };
  }

  // ---------------------------------------------------------------------------
  // PNG helpers
  // ---------------------------------------------------------------------------

  function bytesToDataUrl(mime, bytes) {
    return 'data:' + mime + ';base64,' + bytesToBase64(bytes);
  }

  var PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

  function parsePngDataUrl(dataUrl) {
    var text = String(dataUrl || '');
    var m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(text);
    if (!m) throw new Error('Not a PNG data URL');
    var bytes = base64ToBytes(m[1]);
    for (var i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('Invalid PNG signature');
    if (bytes.length < 33) throw new Error('PNG too short');
    var ihdrLen = readU32be(bytes, 8);
    if (ihdrLen !== 13) throw new Error('Invalid PNG IHDR length');
    var type = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (type !== 'IHDR') throw new Error('PNG missing IHDR');
    var width = readU32be(bytes, 16);
    var height = readU32be(bytes, 20);
    var bitDepth = bytes[24];
    var colorType = bytes[25];
    var interlace = bytes[28];
    var tail = bytes.length - 12;
    var iendLen = readU32be(bytes, tail);
    var iendType = String.fromCharCode(bytes[tail + 4], bytes[tail + 5], bytes[tail + 6], bytes[tail + 7]);
    if (iendLen !== 0 || iendType !== 'IEND') throw new Error('PNG missing IEND');
    return {
      width: width,
      height: height,
      bitDepth: bitDepth,
      colorType: colorType,
      interlace: interlace,
      bytes: bytes.length,
    };
  }

  // ---------------------------------------------------------------------------
  // Exports
  // ---------------------------------------------------------------------------

  var api = {
    REPLAY_FORMAT: REPLAY_FORMAT,
    REPLAY_VERSION: REPLAY_VERSION,
    SNAPSHOT_FORMAT: SNAPSHOT_FORMAT,
    SNAPSHOT_VERSION: SNAPSHOT_VERSION,
    MANIFEST_FORMAT: MANIFEST_FORMAT,
    MANIFEST_VERSION: MANIFEST_VERSION,
    SCREEN_SIZE: SCREEN_SIZE,
    DEFAULT_EXPECT_FIELDS: DEFAULT_EXPECT_FIELDS,
    RESULT_FIELDS: RESULT_FIELDS,
    clamp: clamp,
    asInt: asInt,
    asNumber: asNumber,
    cleanText: cleanText,
    cleanId: cleanId,
    uniqueId: uniqueId,
    deepClone: deepClone,
    isPlainObject: isPlainObject,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    bytesToHex: bytesToHex,
    fnv1a32: fnv1a32,
    hashBytes: hashBytes,
    hashString: hashString,
    hashSparseRom: hashSparseRom,
    screenHashFromRGBA: screenHashFromRGBA,
    sampleLogicalRGBA: sampleLogicalRGBA,
    scaleRGBA: scaleRGBA,
    packBits: packBits,
    unpackBits: unpackBits,
    packBitsToBase64: packBitsToBase64,
    unpackBitsFromBase64: unpackBitsFromBase64,
    encodeRLE32: encodeRLE32,
    decodeRLE32: decodeRLE32,
    encodeScreenRGBA: encodeScreenRGBA,
    decodeScreenRGBA: decodeScreenRGBA,
    createSnapshot: createSnapshot,
    normalizeSnapshot: normalizeSnapshot,
    serializeSnapshot: serializeSnapshot,
    parseSnapshot: parseSnapshot,
    snapshotSummary: snapshotSummary,
    diffBytes: diffBytes,
    diffRomBanks: diffRomBanks,
    diffScreen: diffScreen,
    diffSnapshots: diffSnapshots,
    whichFromKey: whichFromKey,
    keyFromWhich: keyFromWhich,
    codeFromWhich: codeFromWhich,
    normalizeEvent: normalizeEvent,
    normalizeEvents: normalizeEvents,
    mergeEvents: mergeEvents,
    scheduleReplay: scheduleReplay,
    keyEventInit: keyEventInit,
    mouseClientPosition: mouseClientPosition,
    mouseEventInit: mouseEventInit,
    createReplayFixture: createReplayFixture,
    normalizeReplayFixture: normalizeReplayFixture,
    serializeReplayFixture: serializeReplayFixture,
    parseReplayFixture: parseReplayFixture,
    replayFixtureSummary: replayFixtureSummary,
    normalizeExpect: normalizeExpect,
    normalizeManifest: normalizeManifest,
    createManifest: createManifest,
    compareResult: compareResult,
    makeExpectationFromResult: makeExpectationFromResult,
    updateManifestFromResults: updateManifestFromResults,
    manifestSummary: manifestSummary,
    lzwEncode: lzwEncode,
    medianCutPalette: medianCutPalette,
    buildPaletteForFrames: buildPaletteForFrames,
    encodeGIF: encodeGIF,
    parseGIFInfo: parseGIFInfo,
    bytesToDataUrl: bytesToDataUrl,
    parsePngDataUrl: parsePngDataUrl,
  };

  // ---------------------------------------------------------------------------
  // Self tests (run with: node testLab/test-core.js)
  // ---------------------------------------------------------------------------

  function runSelfTests(api) {
    var total = 0;
    var passed = 0;
    var failures = [];

    function check(name, cond) {
      total++;
      if (cond) passed++;
      else failures.push(name);
    }
    function eq(name, actual, expected) {
      var ok;
      try {
        ok = JSON.stringify(actual) === JSON.stringify(expected);
      } catch (e) {
        ok = false;
      }
      total++;
      if (ok) passed++;
      else {
        failures.push(name + ' (expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual) + ')');
      }
    }
    function near(name, actual, expected, eps) {
      var ok = typeof actual === 'number' && Math.abs(actual - expected) <= (eps == null ? 1e-9 : eps);
      total++;
      if (ok) passed++;
      else failures.push(name + ' (expected ' + expected + ', got ' + actual + ')');
    }
    function throws(name, fn, pattern) {
      var threw = false;
      var msg = '';
      try { fn(); } catch (e) { threw = true; msg = e && e.message ? e.message : String(e); }
      var ok = threw && (!pattern || pattern.test(msg));
      total++;
      if (ok) passed++;
      else failures.push(name + (threw ? ' (wrong message: ' + msg + ')' : ' (did not throw)'));
    }
    function bytesEq(a, b) {
      if (!a || !b || a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    function b64(bytes) { return api.bytesToBase64(new Uint8Array(bytes)); }

    // ---- helpers / byte utilities -----------------------------------------
    check('clamp low', api.clamp(-3, 0, 10) === 0);
    check('clamp high', api.clamp(30, 0, 10) === 10);
    check('clamp NaN fallback', api.clamp('abc', 2, 10) === 2);
    check('asInt rounds', api.asInt('4.6', 0) === 5);
    check('asInt invalid fallback', api.asInt('nope', 7) === 7);
    check('asInt clamps', api.asInt(999, 0, 0, 255) === 255);
    check('asNumber invalid fallback', api.asNumber('bad', 1.5) === 1.5);
    eq('cleanText collapses whitespace', api.cleanText('  hello \n\t world  '), 'hello world');
    eq('cleanText strips controls', api.cleanText('a\u0001b'), 'a b');
    eq('cleanText fallback', api.cleanText('   ', 'fallback'), 'fallback');
    eq('cleanText maxLen', api.cleanText('abcdef', '', 3), 'abc');
    eq('cleanId sanitizes', api.cleanId('  My Case!! '), 'My-Case');
    eq('cleanId fallback', api.cleanId('!!!', 'x'), 'x');
    var usedIds = {};
    eq('uniqueId first', api.uniqueId('case', usedIds), 'case');
    eq('uniqueId second', api.uniqueId('case', usedIds), 'case-2');
    eq('uniqueId third', api.uniqueId('case', usedIds), 'case-3');
    var cloneSrc = { a: [1, 2] };
    var cloned = api.deepClone(cloneSrc);
    cloned.a.push(3);
    eq('deepClone isolates', [cloneSrc.a.length, cloned.a.length], [2, 3]);
    check('isPlainObject true', api.isPlainObject({}));
    check('isPlainObject rejects array', !api.isPlainObject([]));
    check('isPlainObject rejects typed array', !api.isPlainObject(new Uint8Array(2)));

    var sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    eq('base64 roundtrip length', api.base64ToBytes(api.bytesToBase64(sample)).length, sample.length);
    check('base64 roundtrip bytes', bytesEq(api.base64ToBytes(api.bytesToBase64(sample)), sample));
    eq('base64 empty', api.bytesToBase64(new Uint8Array(0)), '');
    check('base64 decode empty', api.base64ToBytes('').length === 0);
    check('base64 decode padded', bytesEq(api.base64ToBytes('YQ=='), new Uint8Array([97])));
    check('base64 decode whitespace', bytesEq(api.base64ToBytes(' YQ==\n'), new Uint8Array([97])));
    throws('base64 rejects invalid chars', function () { api.base64ToBytes('!!!!'); }, /Invalid base64/);
    throws('base64 rejects bad length', function () { api.base64ToBytes('abcde'); }, /Invalid base64/);
    eq('bytesToHex', api.bytesToHex(new Uint8Array([0, 15, 255])), '000fff');
    eq('bytesToDataUrl prefix', api.bytesToDataUrl('image/png', new Uint8Array([1, 2])).indexOf('data:image/png;base64,') === 0, true);

    // ---- hashing -----------------------------------------------------------
    check('fnv1a32 deterministic', api.fnv1a32('abc') === api.fnv1a32('abc'));
    check('fnv1a32 differs', api.fnv1a32('abc') !== api.fnv1a32('abd'));
    eq('fnv1a32 known value', api.fnv1a32('abc') >>> 0, 440920331);
    eq('hashBytes matches hashString', api.hashString('abc'), api.hashBytes(new Uint8Array([97, 98, 99])));
    check('hashString differs', api.hashString('a') !== api.hashString('b'));
    check('hashString length 16', api.hashString('hello').length === 16);
    var romA = api.hashSparseRom([{ bank: 0, data: b64([9]) }, { bank: 2, data: b64([1, 2, 3]) }]);
    var romB = api.hashSparseRom([{ bank: 2, data: b64([1, 2, 3]) }, { bank: 0, data: b64([9]) }, { bank: 5, length: 0, data: '' }]);
    eq('hashSparseRom order-independent', romA, romB);
    check('hashSparseRom differs by bank', romA !== api.hashSparseRom([{ bank: 1, data: b64([9]) }, { bank: 2, data: b64([1, 2, 3]) }]));
    check('hashSparseRom differs by data', romA !== api.hashSparseRom([{ bank: 0, data: b64([9]) }, { bank: 2, data: b64([1, 2, 4]) }]));
    var hashEmpty = api.hashSparseRom([]);
    check('hashSparseRom empty stable', hashEmpty === api.hashSparseRom(null));

    // ---- screen hashing / sampling / scaling -------------------------------
    var rgba4 = new Uint8ClampedArray([
      255, 0, 0, 255, 0, 0, 0, 0,
      0, 255, 0, 255, 0, 0, 0, 0,
    ]);
    var sh = api.screenHashFromRGBA(rgba4);
    eq('screen hash pixels', sh.pixels, 4);
    eq('screen hash lit', sh.lit, 2);
    eq('screen hash equals raw hash', sh.hash, api.hashBytes(new Uint8Array(rgba4)));
    check('screen hash changes with color', api.screenHashFromRGBA(new Uint8ClampedArray([1, 2, 3, 255])).hash !== api.screenHashFromRGBA(new Uint8ClampedArray([1, 2, 4, 255])).hash);
    check('screen hash counts alpha', api.screenHashFromRGBA(new Uint8ClampedArray([0, 0, 0, 1])).lit === 1);

    var big4 = new Uint8ClampedArray(4 * 4 * 4);
    for (var by = 0; by < 4; by++) {
      for (var bx = 0; bx < 4; bx++) {
        var o = (by * 4 + bx) * 4;
        big4[o] = bx; big4[o + 1] = by; big4[o + 2] = bx * 4 + by; big4[o + 3] = 255;
      }
    }
    var sampled = api.sampleLogicalRGBA(big4, 4, 4, 2);
    eq('sampleLogicalRGBA size', sampled.length, 16);
    eq('sampleLogicalRGBA origin', Array.prototype.slice.call(sampled.slice(0, 4)), [0, 0, 0, 255]);
    eq('sampleLogicalRGBA x step', Array.prototype.slice.call(sampled.slice(4, 8)), [2, 0, 8, 255]);
    eq('sampleLogicalRGBA y step', Array.prototype.slice.call(sampled.slice(8, 12)), [0, 2, 2, 255]);
    eq('sampleLogicalRGBA corner', Array.prototype.slice.call(sampled.slice(12, 16)), [2, 2, 10, 255]);
    check('sampleLogicalRGBA empty input', api.sampleLogicalRGBA(null, 0, 0, 2).length === 16);

    var scaled = api.scaleRGBA(new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 1, 2, 3, 4]), 2, 2, 2);
    eq('scaleRGBA width*height', scaled.length, 4 * 4 * 4);
    eq('scaleRGBA top-left', Array.prototype.slice.call(scaled.slice(0, 4)), [255, 0, 0, 255]);
    eq('scaleRGBA repeated block', Array.prototype.slice.call(scaled.slice(4, 8)), [255, 0, 0, 255]);
    eq('scaleRGBA bottom-right', Array.prototype.slice.call(scaled.slice(60, 64)), [1, 2, 3, 4]);
    check('scaleRGBA scale 1 clones', bytesEq(api.scaleRGBA(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1, 1), new Uint8ClampedArray([1, 2, 3, 4])));

    // ---- bit packing -------------------------------------------------------
    var packed = api.packBits([1, 0, 1, 0, 0, 0, 0, 1]);
    check('packBits MSB first', bytesEq(packed, new Uint8Array([0xA1])));
    eq('unpackBits roundtrip', Array.prototype.slice.call(api.unpackBits(packed, 8)), [1, 0, 1, 0, 0, 0, 0, 1]);
    var bits9 = [1, 1, 0, 1, 0, 1, 0, 1, 1];
    check('packBits partial byte', bytesEq(api.packBits(bits9), new Uint8Array([0xD5, 0x80])));
    eq('unpackBits partial length', api.unpackBits(new Uint8Array([0xD5]), 5).length, 5);
    eq('packBitsToBase64', api.packBitsToBase64([1, 0, 0, 0, 0, 0, 0, 0]), 'gA==');
    eq('unpackBitsFromBase64', api.unpackBitsFromBase64('gA==', 8), [1, 0, 0, 0, 0, 0, 0, 0]);
    check('packBits empty', api.packBits([]).length === 0);

    // ---- screen RLE --------------------------------------------------------
    var rleRgba = new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255]);
    var rle = api.encodeRLE32(rleRgba);
    eq('encodeRLE32 length', rle.length, 12);
    check('decodeRLE32 roundtrip', bytesEq(api.decodeRLE32(rle, 3), rleRgba));
    throws('decodeRLE32 truncated', function () { api.decodeRLE32(new Uint8Array([0, 1]), 1); }, /Truncated/);
    throws('decodeRLE32 zero run', function () { api.decodeRLE32(new Uint8Array([0, 0, 1, 2, 3, 4]), 1); }, /run length/);
    throws('decodeRLE32 overflow', function () { api.decodeRLE32(new Uint8Array([0, 2, 1, 2, 3, 4]), 1); }, /exceeds/);
    throws('decodeRLE32 undersized', function () { api.decodeRLE32(rle, 4); }, /does not cover/);
    var screenObj = api.encodeScreenRGBA(rleRgba, 3, 1);
    eq('encodeScreenRGBA runs', screenObj.runs, 2);
    var decScreen = api.decodeScreenRGBA(screenObj);
    eq('decodeScreenRGBA size', [decScreen.width, decScreen.height], [3, 1]);
    check('decodeScreenRGBA pixels', bytesEq(decScreen.rgba, rleRgba));
    throws('encodeScreenRGBA too small', function () { api.encodeScreenRGBA(rleRgba, 4, 4); }, /too small/);
    throws('decodeScreenRGBA bad encoding', function () { api.decodeScreenRGBA({ encoding: 'raw', width: 1, height: 1, data: '' }); }, /Unsupported/);
    var fullRgba = new Uint8ClampedArray(256 * 256 * 4);
    for (var fp = 0; fp < fullRgba.length; fp += 4) { fullRgba[fp] = 10; fullRgba[fp + 1] = 20; fullRgba[fp + 2] = 30; fullRgba[fp + 3] = 255; }
    var fullScreen = api.encodeScreenRGBA(fullRgba, 256, 256);
    eq('full uniform screen splits max run', fullScreen.runs, 2);
    check('full uniform screen roundtrip', bytesEq(api.decodeScreenRGBA(fullScreen).rgba, fullRgba));

    // ---- snapshots ---------------------------------------------------------
    function makeSnap(overrides) {
      overrides = overrides || {};
      var st = Object.assign({
        cursor: 10,
        frameCounter: 4,
        jumpMode: 0,
        overclocked: false,
        fontMode: 0,
        screenColor: '#ffffff',
        halted: false,
        runState: 'paused',
        ram: { bits: 16, data: b64([1, 2]) },
        registers: { bits: 8, data: b64([7]) },
        rom: { bank: 0, banks: [{ bank: 2, length: 2, data: b64([1, 2]) }, { bank: 0, length: 1, data: b64([9]) }] },
        screen: api.encodeScreenRGBA(new Uint8ClampedArray(2 * 2 * 4), 2, 2),
        posStack: [1, 2],
        keysOn: [65],
        btnsOn: [],
        mouseX: 3,
        mouseY: 4,
        log: [{ text: 'hello', count: 2 }, { text: 'world', count: 0 }],
        prevLog: 'world',
        stacks: 0,
        elapsedMs: 12.5,
      }, overrides.state || {});
      return api.createSnapshot({
        id: overrides.id || 'snap-a',
        label: overrides.label || 'Snapshot A',
        createdAt: overrides.createdAt || '2026-01-01T00:00:00.000Z',
        meta: Object.assign({ sourceName: 'demo.bs', frame: 3, step: 40, instructions: 123, yieldReason: 'syn', scale: 2, binaryBytes: 8, binaryHash: 'abc' }, overrides.meta || {}),
        state: st,
      });
    }
    var snapA = makeSnap();
    eq('snapshot format', snapA.format, 'bssnap');
    eq('snapshot version', snapA.version, 1);
    eq('snapshot label', snapA.label, 'Snapshot A');
    eq('snapshot default createdAt', snapA.meta.createdAt, '2026-01-01T00:00:00.000Z');
    eq('snapshot rom banks sorted', snapA.state.rom.banks.map(function (b) { return b.bank; }), [0, 2]);
    eq('snapshot keys deduped', makeSnap({ state: { keysOn: [3, 3, 65] } }).state.keysOn, [3, 65]);
    eq('snapshot log strings normalized', makeSnap({ state: { log: ['one', { text: 2, count: 3 }] } }).state.log, [{ text: 'one', count: 0 }, { text: '2', count: 3 }]);
    var sum = api.snapshotSummary(snapA);
    eq('snapshot summary cursor', sum.cursor, 10);
    eq('snapshot summary ramBytes', sum.ramBytes, 2);
    eq('snapshot summary regBytes', sum.regBytes, 1);
    eq('snapshot summary romBanks', sum.romBanks, 2);
    eq('snapshot summary romBytes', sum.romBytes, 3);
    eq('snapshot summary screenRuns', sum.screenRuns, 1);
    eq('snapshot summary logLines', sum.logLines, 2);
    eq('snapshot summary frame', sum.frame, 3);
    var serializedSnap = api.serializeSnapshot(snapA);
    check('serializeSnapshot is pretty JSON', serializedSnap.indexOf('\n  "format"') > 0);
    var parsedSnap = api.parseSnapshot(serializedSnap);
    eq('snapshot roundtrip id', parsedSnap.id, snapA.id);
    check('snapshot roundtrip diff identical', api.diffSnapshots(snapA, parsedSnap).identical);
    check('parseSnapshot accepts object', api.parseSnapshot(snapA).state.cursor === 10);
    throws('parseSnapshot invalid JSON', function () { api.parseSnapshot('{nope'); }, /Invalid snapshot JSON/);
    throws('normalizeSnapshot bad format', function () { api.normalizeSnapshot({ format: 'x', version: 1, meta: {}, state: {} }); }, /Not a snapshot/);
    throws('normalizeSnapshot bad version', function () { api.normalizeSnapshot({ format: 'bssnap', version: 2, meta: {}, state: {} }); }, /Unsupported snapshot version/);
    throws('normalizeSnapshot missing state', function () { api.normalizeSnapshot({ format: 'bssnap', version: 1, meta: {} }); }, /missing state/);
    throws('normalizeSnapshot missing meta', function () { api.normalizeSnapshot({ format: 'bssnap', version: 1, state: {} }); }, /missing meta/);
    throws('snapshot RAM byte alignment', function () {
      api.createSnapshot({ meta: {}, state: Object.assign({}, snapA.state, { ram: { bits: 7, data: b64([1]) } }) });
    }, /byte-aligned/);
    throws('snapshot RAM data too short', function () {
      api.createSnapshot({ meta: {}, state: Object.assign({}, snapA.state, { ram: { bits: 24, data: b64([1]) } }) });
    }, /data too short/);
    throws('snapshot ROM bank length exceeds data', function () {
      api.createSnapshot({ meta: {}, state: Object.assign({}, snapA.state, { rom: { bank: 0, banks: [{ bank: 0, length: 5, data: b64([1]) }] } }) });
    }, /exceeds data/);
    throws('snapshot bad screen RLE', function () {
      api.createSnapshot({ meta: {}, state: Object.assign({}, snapA.state, { screen: { encoding: 'rle32', width: 2, height: 2, data: b64([0, 1, 1, 2, 3, 4]) } }) });
    }, /does not cover/);

    // ---- diffs -------------------------------------------------------------
    var db = api.diffBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 9, 3, 4]), 1, 'ram');
    check('diffBytes changed', db.changed);
    eq('diffBytes count', db.differCount, 2);
    eq('diffBytes first', db.first, { index: 1, a: 2, b: 9 });
    eq('diffBytes limit', db.diffs.length, 1);
    eq('diffBytes lengths', [db.lengthA, db.lengthB], [3, 4]);
    check('diffBytes identical', !api.diffBytes(new Uint8Array([1]), new Uint8Array([1])).changed);

    var romDiff = api.diffRomBanks(
      [{ bank: 0, length: 2, data: b64([1, 2]) }],
      [{ bank: 0, length: 2, data: b64([1, 3]) }, { bank: 3, length: 1, data: b64([5]) }]
    );
    check('diffRomBanks changed', romDiff.changed);
    eq('diffRomBanks differCount', romDiff.differCount, 2);
    eq('diffRomBanks banksChanged', romDiff.banksChanged, [0, 3]);
    eq('diffRomBanks first', romDiff.first, { bank: 0, offset: 1, address: 1, a: 2, b: 3 });
    eq('diffRomBanks nonzero counts', [romDiff.nonZeroBanksA, romDiff.nonZeroBanksB], [1, 2]);

    var scA = api.encodeScreenRGBA(rleRgba, 3, 1);
    var scB = api.encodeScreenRGBA(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]), 3, 1);
    var sd = api.diffScreen(scA, scB);
    check('diffScreen changed', sd.changed);
    eq('diffScreen differCount', sd.differCount, 1);
    eq('diffScreen first coords', [sd.first.x, sd.first.y], [1, 0]);
    eq('diffScreen first colors', [sd.first.a.hex, sd.first.b.hex], ['#ff0000', '#00ff00']);
    eq('diffScreen bbox', sd.bbox, { x0: 1, y0: 0, x1: 1, y1: 0 });
    eq('diffScreen maxChannelDelta', sd.maxChannelDelta, 255);
    near('diffScreen changedPercent', sd.changedPercent, 100 / 3, 1e-6);
    check('diffScreen identical', !api.diffScreen(scA, scA).changed);
    var sizeDiff = api.diffScreen(scA, api.encodeScreenRGBA(new Uint8ClampedArray(4 * 4), 2, 2));
    check('diffScreen size mismatch', sizeDiff.sizeMismatch && sizeDiff.changed);
    eq('diffScreen size mismatch percent', sizeDiff.changedPercent, 100);

    check('diffSnapshots identical self', api.diffSnapshots(snapA, snapA).identical);
    var snapRam = makeSnap({ state: { ram: { bits: 16, data: b64([1, 9]) } } });
    var dRam = api.diffSnapshots(snapA, snapRam);
    check('diffSnapshots RAM changed', dRam.ram.changed && !dRam.identical);
    eq('diffSnapshots RAM section', dRam.changedSections, ['ram']);
    var snapReg = makeSnap({ state: { registers: { bits: 8, data: b64([8]) } } });
    check('diffSnapshots register changed', api.diffSnapshots(snapA, snapReg).registers.changed);
    var snapRom = makeSnap({ state: { rom: { bank: 1, banks: [{ bank: 0, length: 1, data: b64([9]) }, { bank: 2, length: 2, data: b64([1, 3]) }] } } });
    var dRom = api.diffSnapshots(snapA, snapRom);
    check('diffSnapshots ROM changed', dRom.rom.changed);
    check('diffSnapshots ROM bank scalar change', dRom.stateChanges.some(function (c) { return c.field === 'rom.bank'; }));
    var snapScreen = makeSnap({ state: { screen: scB } });
    var dScr = api.diffSnapshots(snapA, snapScreen);
    check('diffSnapshots screen changed', dScr.screen.changed);
    check('diffSnapshots screen section', dScr.changedSections.indexOf('screen') >= 0);
    var snapState = makeSnap({ state: { cursor: 11, log: [{ text: 'changed', count: 0 }], keysOn: [], prevLog: 'x' } });
    var dState = api.diffSnapshots(snapA, snapState);
    check('diffSnapshots scalar change', dState.stateChanges.some(function (c) { return c.field === 'cursor'; }));
    check('diffSnapshots log change', dState.logChanged && dState.stateChanges.some(function (c) { return c.field === 'log'; }));
    check('diffSnapshots keysOn change', dState.stateChanges.some(function (c) { return c.field === 'keysOn'; }));
    check('diffSnapshots prevLog change', dState.stateChanges.some(function (c) { return c.field === 'prevLog'; }));
    eq('diffSnapshots sections combined', dState.changedSections, ['state']);

    // ---- input normalization / merge / replay scheduling -------------------
    eq('whichFromKey letter', api.whichFromKey('a'), 65);
    eq('whichFromKey uppercase', api.whichFromKey('A'), 65);
    eq('whichFromKey space', api.whichFromKey(' '), 32);
    eq('whichFromKey named', api.whichFromKey('Enter'), 13);
    eq('whichFromKey arrow', api.whichFromKey('ArrowLeft'), 37);
    eq('whichFromKey unknown', api.whichFromKey('nope'), 0);
    eq('keyFromWhich', api.keyFromWhich(65), 'A');
    eq('keyFromWhich unknown', api.keyFromWhich(999), '');
    eq('codeFromWhich', api.codeFromWhich(65), 'KeyA');
    eq('codeFromWhich digit', api.codeFromWhich(48), 'Digit0');
    eq('codeFromWhich unknown', api.codeFromWhich(999), '');

    var kd = api.normalizeEvent({ type: 'KEYDOWN', key: 'a', atFrame: 2, shiftKey: 1 });
    eq('normalizeEvent keydown type', kd.type, 'keydown');
    eq('normalizeEvent keydown which', kd.which, 65);
    eq('normalizeEvent keydown key', kd.key, 'a');
    eq('normalizeEvent keydown shift', kd.shiftKey, true);
    eq('normalizeEvent keydown frame', kd.atFrame, 2);
    var ku = api.normalizeEvent({ type: 'keyup', which: 300, frame: 4 });
    eq('normalizeEvent keyup clamp', ku.which, 255);
    eq('normalizeEvent keyup frame alias', ku.atFrame, 4);
    eq('normalizeEvent keyup code default', ku.code, '');
    var mm = api.normalizeEvent({ type: 'mousemove', x: -10, y: 999, button: 2, buttons: 300, tMs: -5 });
    eq('normalizeEvent mouse clamp', [mm.x, mm.y, mm.buttons, mm.tMs], [0, 255, 255, 0]);
    eq('normalizeEvent mousemove button zero', mm.button, 0);
    var md = api.normalizeEvent({ type: 'mousedown', x: 12, y: 34, button: 2, buttons: 4 });
    eq('normalizeEvent mousedown', [md.x, md.y, md.button, md.buttons], [12, 34, 2, 4]);
    check('normalizeEvent invalid type', api.normalizeEvent({ type: 'wheel' }) === null);
    check('normalizeEvent non-object', api.normalizeEvent('keydown') === null);
    var normEvents = api.normalizeEvents([{ type: 'keydown', key: 'a' }, { type: 'wheel' }, null, { type: 'keyup', key: 'a' }]);
    eq('normalizeEvents skips invalid', normEvents.length, 2);
    eq('normalizeEvents order tag', [normEvents[0]._order, normEvents[1]._order], [0, 3]);

    var merged = api.mergeEvents([
      { type: 'keydown', which: 65, atFrame: 2 },
      { type: 'keydown', which: 65, atFrame: 2 },
      { type: 'keyup', which: 65, atFrame: 3 },
      { type: 'keyup', which: 65, atFrame: 3 },
      { type: 'mousemove', x: 1, y: 1, atFrame: 1 },
      { type: 'mousemove', x: 2, y: 2, atFrame: 1 },
      { type: 'mousedown', x: 2, y: 2, button: 0, buttons: 1, atFrame: 1 },
    ]);
    eq('mergeEvents sorts by frame', merged.map(function (e) { return e.atFrame + ':' + e.type; }), ['1:mousemove', '1:mousedown', '2:keydown', '3:keyup']);
    eq('mergeEvents dedupes moves', [merged[0].x, merged[0].y], [2, 2]);
    eq('mergeEvents seq', merged.map(function (e) { return e.seq; }), [0, 1, 2, 3]);
    check('mergeEvents strips _order', merged.every(function (e) { return !('_order' in e); }));
    var mergedKeep = api.mergeEvents([
      { type: 'mousemove', x: 1, y: 1, atFrame: 1 },
      { type: 'mousemove', x: 2, y: 2, atFrame: 1 },
      { type: 'keydown', which: 65, atFrame: 1 },
      { type: 'keydown', which: 65, atFrame: 1 },
    ], { dedupeMoves: false, dropRepeatedKeys: false });
    eq('mergeEvents options keep all', mergedKeep.length, 4);

    var sched = api.scheduleReplay([
      { type: 'keydown', which: 66, atFrame: 2 },
      { type: 'keydown', which: 65, atFrame: 0 },
      { type: 'keyup', which: 66, atFrame: 2 },
      { type: 'keydown', which: 67, atFrame: 5 },
    ], 3);
    eq('scheduleReplay totalFrames', sched.totalFrames, 3);
    eq('scheduleReplay frame count', sched.frames.length, 3);
    eq('scheduleReplay frame0', sched.frames[0].map(function (e) { return e.which; }), [65]);
    eq('scheduleReplay frame2 order', sched.frames[2].map(function (e) { return e.which; }), [66, 66]);
    eq('scheduleReplay ignored', sched.ignored, 1);
    eq('scheduleReplay empty frame', sched.frames[1].length, 0);
    var schedZero = api.scheduleReplay([{ type: 'keydown', which: 65, atFrame: 0 }], 0);
    eq('scheduleReplay zero frames', [schedZero.frames.length, schedZero.ignored], [0, 1]);

    var kei = api.keyEventInit({ which: 65, shiftKey: true, repeat: true });
    eq('keyEventInit key', kei.key, 'A');
    eq('keyEventInit code', kei.code, 'KeyA');
    eq('keyEventInit keyCode', [kei.keyCode, kei.which], [65, 65]);
    check('keyEventInit flags', kei.shiftKey && kei.repeat && kei.bubbles && kei.cancelable && !kei.ctrlKey);
    var mcp = api.mouseClientPosition({ x: 0, y: 255 }, { left: 10, top: 20, width: 256, height: 128 });
    near('mouseClientPosition x', mcp.clientX, 10.5);
    near('mouseClientPosition y', mcp.clientY, 20 + 255.5 * 0.5);
    var mcpClamp = api.mouseClientPosition({ x: 999, y: -4 }, { left: 0, top: 0, width: 512, height: 512 });
    near('mouseClientPosition clamp', mcpClamp.clientX, 255.5 * 2);
    near('mouseClientPosition clamp y', mcpClamp.clientY, 0.5 * 2);
    var mei = api.mouseEventInit({ type: 'mousedown', x: 100, y: 50, button: 2, buttons: 4 }, { left: 0, top: 0, width: 256, height: 256 });
    eq('mouseEventInit button', mei.button, 2);
    eq('mouseEventInit buttons', mei.buttons, 4);
    check('mouseEventInit bubbles', mei.bubbles && mei.cancelable);

    var fixture = api.createReplayFixture({
      name: 'Demo replay',
      description: 'test',
      sourceName: 'demo.bs',
      source: 'ext()',
      events: [
        { type: 'keydown', key: 'a', atFrame: 3 },
        { type: 'mousemove', x: 5, y: 6, atFrame: 1 },
        { type: 'keyup', key: 'a', atFrame: 4 },
      ],
      settings: { maxInstructionsPerFrame: 1000, seed: 42, scale: 3, frameIntervalMs: 20 },
    });
    eq('fixture format', fixture.format, 'bsreplay');
    eq('fixture version', fixture.version, 1);
    eq('fixture default frames', fixture.settings.frames, 5);
    eq('fixture settings', [fixture.settings.maxInstructionsPerFrame, fixture.settings.seed, fixture.settings.scale, fixture.settings.frameIntervalMs], [1000, 42, 3, 20]);
    eq('fixture events sorted', fixture.events.map(function (e) { return e.type + '@' + e.atFrame; }), ['mousemove@1', 'keydown@3', 'keyup@4']);
    check('fixture result null', fixture.result === null);
    var fixtureText = api.serializeReplayFixture(fixture);
    var fixtureParsed = api.parseReplayFixture(fixtureText);
    eq('fixture roundtrip', fixtureParsed.events.length, 3);
    eq('fixture roundtrip name', fixtureParsed.name, 'Demo replay');
    check('parseReplayFixture object', api.parseReplayFixture(fixture).format === 'bsreplay');
    throws('parseReplayFixture invalid JSON', function () { api.parseReplayFixture('{bad'); }, /Invalid replay fixture JSON/);
    throws('fixture bad format', function () { api.normalizeReplayFixture({ format: 'x', version: 1 }); }, /Not a replay fixture/);
    throws('fixture bad version', function () { api.normalizeReplayFixture({ format: 'bsreplay', version: 9 }); }, /Unsupported replay fixture version/);
    throws('fixture non-object', function () { api.normalizeReplayFixture([]); }, /must be an object/);
    var fixtureEmpty = api.createReplayFixture({ name: 'Empty' });
    eq('fixture empty defaults frames 1', fixtureEmpty.settings.frames, 1);
    eq('fixture default settings', [fixtureEmpty.settings.maxInstructionsPerFrame, fixtureEmpty.settings.seed, fixtureEmpty.settings.scale, fixtureEmpty.settings.frameIntervalMs], [50000, 0x1234abcd, 2, 16]);
    var fixtureWithResult = api.createReplayFixture({
      events: [{ type: 'keydown', key: 'ArrowLeft', atFrame: 0 }],
      result: { framesRun: 2, halted: 1, log: ['a', 2], screenHash: 'x'.repeat(40), cursor: 12, bogus: true },
    });
    eq('fixture result normalized log', fixtureWithResult.result.log, ['a', '2']);
    check('fixture result drops unknown', !('bogus' in fixtureWithResult.result));
    eq('fixture result hash capped', fixtureWithResult.result.screenHash.length, 32);
    var fixSum = api.replayFixtureSummary(fixtureWithResult);
    eq('fixture summary frame count', fixSum.frames, 1);
    eq('fixture summary keys/mouse', [fixSum.keyEvents, fixSum.mouseEvents], [1, 0]);
    check('fixture summary hasResult', fixSum.hasResult);
    eq('fixture summary resultFrames', fixSum.resultFrames, 2);

    // ---- manifests & result comparison -------------------------------------
    var manifest = api.createManifest([
      { id: 'a', title: 'Case A', file: 'a.bs', frames: 3, expect: { screenHash: 'deadbeef', log: [1, 'x'], cursor: '12', halted: 1 } },
      { id: 'a', title: 'Dup', source: 'ext()' },
      { title: 'No source' },
    ], { name: 'My Manifest', defaults: { frames: 4, maxInstructions: 1000, timeoutMs: 2000, scale: 3, seed: 7, stopAtHalt: true } });
    eq('manifest format', manifest.format, 'bsregress');
    eq('manifest version', manifest.version, 1);
    eq('manifest name', manifest.name, 'My Manifest');
    eq('manifest defaults', [manifest.defaults.frames, manifest.defaults.maxInstructions, manifest.defaults.timeoutMs, manifest.defaults.scale, manifest.defaults.seed, manifest.defaults.stopAtHalt], [4, 1000, 2000, 3, 7, true]);
    eq('manifest unique ids', manifest.cases.map(function (c) { return c.id; }), ['a', 'a-2', 'No-source']);
    eq('manifest case frames override', manifest.cases[0].frames, 3);
    eq('manifest case default frames', manifest.cases[1].frames, 4);
    check('manifest missing source flagged', manifest.cases[2].missingSource && !manifest.cases[0].missingSource);
    check('manifest expect normalized', manifest.cases[0].expect.screenHash === 'deadbeef' && manifest.cases[0].expect.cursor === 12 && manifest.cases[0].expect.halted === true && JSON.stringify(manifest.cases[0].expect.log) === JSON.stringify(['1', 'x']));
    eq('manifest expect ignores unknown', api.normalizeExpect({ cursor: 1, nope: 2 }).nope, undefined);
    throws('manifest non-object', function () { api.normalizeManifest('x'); }, /must be an object/);
    throws('manifest bad format', function () { api.normalizeManifest({ format: 'x' }); }, /Not a regression manifest/);
    throws('manifest bad version', function () { api.normalizeManifest({ format: 'bsregress', version: 2 }); }, /Unsupported manifest version/);
    var mSum = api.manifestSummary(manifest);
    eq('manifest summary counts', [mSum.cases, mSum.withExpect, mSum.withoutExpect], [3, 1, 2]);

    var actual = {
      screenHash: 'deadbeef',
      log: ['1', 'x'],
      cursor: 12,
      halted: true,
      ramHash: 'aaa',
      binaryBytes: 4,
      framesRun: 2,
      unknownField: 9,
    };
    var cmpPass = api.compareResult({ screenHash: 'deadbeef', log: ['1', 'x'], cursor: 12, halted: true, ramHash: 'aaa', binaryBytes: 4, framesRun: 2 }, actual);
    check('compareResult pass', cmpPass.pass && !cmpPass.empty && cmpPass.failures.length === 0);
    eq('compareResult checks count', cmpPass.checks.length, 7);
    var cmpFail = api.compareResult({ screenHash: 'other', log: ['1'], cursor: 13, ramHash: 'bbb' }, actual);
    check('compareResult fail', !cmpFail.pass && cmpFail.failures.length === 4);
    check('compareResult log message', cmpFail.failures.some(function (f) { return f.field === 'log' && /log differs/.test(f.message); }));
    check('compareResult missing field fails', !api.compareResult({ timedOut: false }, actual).pass);
    var cmpEmpty = api.compareResult({}, actual);
    check('compareResult empty expect', cmpEmpty.empty && !cmpEmpty.pass && cmpEmpty.checks.length === 0);
    check('compareResult array ordering matters', !api.compareResult({ log: ['x', '1'] }, actual).pass);
    eq('makeExpectationFromResult defaults', api.makeExpectationFromResult(actual), { framesRun: 2, halted: true, binaryBytes: 4, cursor: 12, screenHash: 'deadbeef', ramHash: 'aaa', log: ['1', 'x'] });
    eq('makeExpectationFromResult fields', api.makeExpectationFromResult(actual, ['cursor', 'nope']), { cursor: 12 });
    var upd = api.updateManifestFromResults(manifest, {
      a: { result: Object.assign({}, actual, { cursor: 99 }) },
      'a-2': { result: actual },
      'No-source': { result: { error: 'boom' } },
    }, { fields: ['cursor', 'log', 'ramHash'] });
    eq('updateManifest updatedCount', upd.updatedCount, 2);
    check('updateManifest merge keeps old fields', upd.manifest.cases[0].expect.screenHash === 'deadbeef' && upd.manifest.cases[0].expect.cursor === 99 && upd.manifest.cases[0].expect.halted === true && upd.manifest.cases[0].expect.ramHash === 'aaa' && JSON.stringify(upd.manifest.cases[0].expect.log) === JSON.stringify(['1', 'x']));
    check('updateManifest error case skipped', Object.keys(upd.manifest.cases[2].expect).length === 0);
    var updReplace = api.updateManifestFromResults(manifest, { a: { result: actual } }, { replaceExpect: true, fields: ['cursor'], ids: ['a'] });
    eq('updateManifest replaceExpect', updReplace.manifest.cases[0].expect, { cursor: 12 });
    eq('updateManifest replace only selected', updReplace.manifest.cases[1].expect, {});
    check('updateManifest updatedAt set', typeof updReplace.manifest.updatedAt === 'string' && updReplace.manifest.updatedAt.length > 0);

    // ---- GIF / LZW ---------------------------------------------------------
    function lzwDecode(data, minCodeSize) {
      var clear = 1 << minCodeSize;
      var eoi = clear + 1;
      var codeSize = minCodeSize + 1;
      var next = eoi + 1;
      var dict = [];
      function reset() {
        dict = [];
        for (var i = 0; i < clear; i++) dict[i] = [i];
        next = eoi + 1;
        codeSize = minCodeSize + 1;
      }
      reset();
      var bitPos = 0;
      var out = [];
      var prev = null;
      function readCode() {
        var val = 0;
        for (var b = 0; b < codeSize; b++) {
          var byte = data[bitPos >> 3];
          if (byte === undefined) return null;
          if (byte & (1 << (bitPos & 7))) val |= 1 << b;
          bitPos++;
        }
        return val;
      }
      for (;;) {
        var code = readCode();
        if (code === null) return { out: out, error: 'eof' };
        if (code === clear) { reset(); prev = null; continue; }
        if (code === eoi) return { out: out, error: null };
        var entry;
        if (code < dict.length && dict[code]) entry = dict[code].slice();
        else if (code === next && prev) entry = prev.concat([prev[0]]);
        else return { out: out, error: 'bad code ' + code };
        for (var e = 0; e < entry.length; e++) out.push(entry[e]);
        if (prev) {
          if (next < 4096) {
            dict[next++] = prev.concat([entry[0]]);
            if (next === (1 << codeSize) && codeSize < 12) codeSize++;
          }
        }
        prev = entry;
      }
    }
    function lzwRoundtrip(indices, minCodeSize) {
      var enc = api.lzwEncode(indices, minCodeSize);
      var dec = lzwDecode(enc, minCodeSize);
      if (dec.error || dec.out.length !== indices.length) return false;
      for (var i = 0; i < indices.length; i++) if (dec.out[i] !== indices[i]) return false;
      return true;
    }
    check('lzw empty roundtrip', lzwRoundtrip([], 2));
    check('lzw short roundtrip mcs2', lzwRoundtrip([0, 1, 2, 3, 0, 1, 2, 3], 2));
    check('lzw short roundtrip mcs4', lzwRoundtrip([0, 15, 7, 3, 3, 3, 1, 14, 14, 0], 4));
    check('lzw rep pattern mcs2', lzwRoundtrip([0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0], 2));
    check('lzw clear reset roundtrip', lzwRoundtrip(Array.from({ length: 20000 }, function (_, i) { return (i * 7 + (i >> 3)) & 15; }), 4));
    check('lzw mcs8 long roundtrip', lzwRoundtrip(Array.from({ length: 3000 }, function (_, i) { return (i * 37 + 11) & 255; }), 8));
    check('lzw min code size clamps low', bytesEq(api.lzwEncode([0, 1, 2], 1), api.lzwEncode([0, 1, 2], 2)));
    check('lzw single symbol', lzwRoundtrip([3], 2));

    var hist = new Map();
    function addHist(r, g, b, count) {
      var key = (r << 16) | (g << 8) | b;
      var e = hist.get(key);
      if (e) e.count += count;
      else hist.set(key, { r: r, g: g, b: b, count: count });
    }
    addHist(0, 0, 0, 10);
    addHist(255, 0, 0, 4);
    addHist(0, 255, 0, 3);
    addHist(0, 0, 255, 2);
    var pal = api.medianCutPalette(hist, 4);
    eq('medianCutPalette returns colors', pal.length, 4);
    check('medianCutPalette valid channels', pal.every(function (c) { return c.r >= 0 && c.r <= 255 && c.g >= 0 && c.g <= 255 && c.b >= 0 && c.b <= 255; }));
    eq('medianCutPalette empty', api.medianCutPalette(new Map(), 4), [{ r: 0, g: 0, b: 0 }]);
    check('medianCutPalette limits colors', api.medianCutPalette(hist, 2).length <= 2);

    function makeRgba(w, h, fn) {
      var out = new Uint8ClampedArray(w * h * 4);
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var c = fn(x, y);
          var o = (y * w + x) * 4;
          out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = c.length > 3 ? c[3] : 255;
        }
      }
      return out;
    }
    var colors4 = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [0, 0, 0]];
    var frame1 = { width: 4, height: 4, rgba: makeRgba(4, 4, function (x, y) { return colors4[(x + y) % 4]; }) };
    var frame2 = { width: 4, height: 4, rgba: makeRgba(4, 4, function (x, y) { return colors4[(x * 2 + y) % 4]; }) };
    var palInfo = api.buildPaletteForFrames([frame1, frame2], 256, true);
    eq('buildPalette exact colors', palInfo.palette.length, 4);
    eq('buildPalette bits', palInfo.bits, 2);
    eq('buildPalette table size', palInfo.tableSize, 4);
    check('buildPalette table bytes', palInfo.table.length === 12);
    var gif = api.encodeGIF({ frames: [frame1, frame2], width: 4, height: 4, delayMs: 100, loop: true, paletteMode: 'global' });
    eq('GIF encoded length positive', gif.bytes.length > 40, true);
    eq('GIF result dims', [gif.width, gif.height, gif.frameCount], [4, 4, 2]);
    eq('GIF result loop', gif.loopCount, 0);
    eq('GIF result delays', gif.delaysMs, [100, 100]);
    eq('GIF header bytes', String.fromCharCode.apply(null, Array.prototype.slice.call(gif.bytes, 0, 6)), 'GIF89a');
    eq('GIF trailer byte', gif.bytes[gif.bytes.length - 1], 0x3B);
    var info = api.parseGIFInfo(gif.bytes);
    eq('GIF info header', info.header, 'GIF89a');
    eq('GIF info dims', [info.width, info.height], [4, 4]);
    eq('GIF info global palette', [info.hasGlobalPalette, info.globalPaletteSize], [true, 4]);
    eq('GIF info loop', info.loopCount, 0);
    eq('GIF info frames', info.frames.length, 2);
    eq('GIF info frame dims', [info.frames[0].width, info.frames[0].height], [4, 4]);
    eq('GIF info frame delay', [info.frames[0].delayCs, info.frames[0].delayMs], [10, 100]);
    eq('GIF info frame palette', [info.frames[0].hasLocalPalette, info.frames[0].paletteSize], [false, 4]);
    eq('GIF info min code size', info.frames[0].minCodeSize, 2);
    check('GIF info compressed payload', info.frames[0].compressedBytes > 0);
    check('GIF info trailer', info.trailer && info.byteLength === gif.bytes.length);
    var netscape = 'NETSCAPE2.0';
    var gifText = '';
    for (var gb = 0; gb < gif.bytes.length; gb++) gifText += String.fromCharCode(gif.bytes[gb]);
    check('GIF contains NETSCAPE extension', gifText.indexOf(netscape) >= 0);
    var gifNoLoop = api.encodeGIF({ frames: [frame1], width: 4, height: 4, delayMs: 60, loop: false });
    var infoNoLoop = api.parseGIFInfo(gifNoLoop.bytes);
    check('GIF no loop omits extension', infoNoLoop.loopCount === null && gifNoLoop.loopCount === null);
    eq('GIF single frame', infoNoLoop.frames.length, 1);
    eq('GIF single delay', infoNoLoop.frames[0].delayMs, 60);
    var gifLoop3 = api.encodeGIF({ frames: [frame1], width: 4, height: 4, loop: 3 });
    eq('GIF loop count custom', api.parseGIFInfo(gifLoop3.bytes).loopCount, 3);
    var gifDelays = api.encodeGIF({ frames: [{ rgba: frame1.rgba, delayMs: 50 }, { rgba: frame2.rgba, delayMs: 250 }], width: 4, height: 4, delayMs: 100 });
    var infoDelays = api.parseGIFInfo(gifDelays.bytes);
    eq('GIF per-frame delays', infoDelays.frames.map(function (f) { return f.delayMs; }), [50, 250]);
    var gifRound = api.encodeGIF({ frames: [{ rgba: frame1.rgba, delayMs: 123 }], width: 4, height: 4 });
    eq('GIF delay rounded to centiseconds', api.parseGIFInfo(gifRound.bytes).frames[0].delayMs, 120);
    var gifLocal = api.encodeGIF({ frames: [frame1, frame2], width: 4, height: 4, paletteMode: 'local' });
    var infoLocal = api.parseGIFInfo(gifLocal.bytes);
    check('GIF local palettes', !infoLocal.hasGlobalPalette && infoLocal.frames.every(function (f) { return f.hasLocalPalette && f.paletteSize === 4; }));
    eq('GIF local paletteSize result', gifLocal.paletteSize, 4);
    var gif2Colors = api.encodeGIF({ frames: [frame1], width: 4, height: 4, maxColors: 2 });
    var info2Colors = api.parseGIFInfo(gif2Colors.bytes);
    eq('GIF maxColors palette size', info2Colors.globalPaletteSize, 2);
    eq('GIF maxColors min code size', info2Colors.frames[0].minCodeSize, 2);
    var gifAlpha = api.encodeGIF({ frames: [{ width: 2, height: 2, rgba: makeRgba(2, 2, function () { return [255, 255, 255, 0]; }) }], width: 2, height: 2 });
    eq('GIF transparent composites to black', parseGIFInfoPaletteFirst(gifAlpha.bytes), [0, 0, 0]);
    function parseGIFInfoPaletteFirst(bytes) {
      // Header (6) + LSD (7) + GCT entry 0
      return [bytes[13], bytes[14], bytes[15]];
    }
    throws('encodeGIF rejects empty', function () { api.encodeGIF({ frames: [] }); }, /no frames/);
    throws('encodeGIF rejects short frame', function () { api.encodeGIF({ frames: [{ rgba: new Uint8ClampedArray(4) }], width: 2, height: 2 }); }, /invalid RGBA/);
    throws('parseGIFInfo rejects short', function () { api.parseGIFInfo(new Uint8Array([1, 2, 3])); }, /too short/);
    throws('parseGIFInfo rejects header', function () { api.parseGIFInfo(new Uint8Array(20)); }, /Invalid GIF header/);
    var missingTrailer = gif.bytes.slice(0, gif.bytes.length - 1);
    throws('parseGIFInfo requires trailer', function () { api.parseGIFInfo(missingTrailer); }, /missing trailer/);
    var truncated = gif.bytes.slice(0, 25);
    throws('parseGIFInfo rejects truncated', function () { api.parseGIFInfo(truncated); });

    // ---- PNG helpers -------------------------------------------------------
    var pngBytes = [
      0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
      0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      0, 0, 0, 4, 0, 0, 0, 3, 8, 6, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44,
      0, 0, 0, 0,
    ];
    var pngUrl = api.bytesToDataUrl('image/png', new Uint8Array(pngBytes));
    var pngInfo = api.parsePngDataUrl(pngUrl);
    eq('parsePngDataUrl dims', [pngInfo.width, pngInfo.height], [4, 3]);
    eq('parsePngDataUrl header', [pngInfo.bitDepth, pngInfo.colorType, pngInfo.interlace], [8, 6, 0]);
    eq('parsePngDataUrl bytes', pngInfo.bytes, pngBytes.length);
    throws('parsePngDataUrl rejects mime', function () { api.parsePngDataUrl('data:image/jpeg;base64,AAAA'); }, /Not a PNG data URL/);
    var badSig = pngBytes.slice(); badSig[0] = 0;
    throws('parsePngDataUrl rejects signature', function () { api.parsePngDataUrl(api.bytesToDataUrl('image/png', new Uint8Array(badSig))); }, /signature/);
    var shortPng = pngBytes.slice(0, 20);
    throws('parsePngDataUrl rejects short', function () { api.parsePngDataUrl(api.bytesToDataUrl('image/png', new Uint8Array(shortPng))); }, /too short/);
    var badIhdr = pngBytes.slice(); badIhdr[11] = 12;
    throws('parsePngDataUrl rejects IHDR length', function () { api.parsePngDataUrl(api.bytesToDataUrl('image/png', new Uint8Array(badIhdr))); }, /IHDR length/);
    var badType = pngBytes.slice(); badType[12] = 0x58;
    throws('parsePngDataUrl rejects IHDR type', function () { api.parsePngDataUrl(api.bytesToDataUrl('image/png', new Uint8Array(badType))); }, /missing IHDR/);
    var badIend = pngBytes.slice(); badIend[badIend.length - 8] = 1;
    throws('parsePngDataUrl rejects IEND', function () { api.parsePngDataUrl(api.bytesToDataUrl('image/png', new Uint8Array(badIend))); }, /missing IEND/);

    // ---- report ------------------------------------------------------------
    if (failures.length) {
      console.log('FAIL ' + (total - passed) + '/' + total + ' checks failed:');
      for (var fi = 0; fi < failures.length; fi++) console.log('  - ' + failures[fi]);
    }
    console.log((failures.length ? 'FAILED' : 'PASS') + ': ' + passed + '/' + total + ' checks passed');
    if (typeof process !== 'undefined' && process.exitCode != null && failures.length) process.exitCode = 1;
    return { total: total, passed: passed, failures: failures };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) runSelfTests(api);
  root.BssTestCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
