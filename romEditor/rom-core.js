/*
 * rom-core.js - pure data logic for the Bssembler ROM Editor.
 *
 * No DOM, no network, no external libraries. Works as a classic browser
 * script (exposes globalThis.RomCore) and as a CommonJS module for tests.
 *
 * Semantics mirror emulator.js:
 *   - ROM: 256 banks x 65536 bytes (16 MB)
 *   - BSROM 1 sparse base64 text format (exportRomText / importRomText)
 *   - Legacy 0/1 bit-text import
 *   - TEXPOLY 8-byte header decoding (getTexPolyTexture / drawTexPoly)
 *   - TXCOL 176-byte 16x16 4bpp texture block decoding
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.RomCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var ROM_BANK_SIZE = 65536;
  var ROM_BANK_COUNT = 256;
  var ROM_SIZE = ROM_BANK_SIZE * ROM_BANK_COUNT; // 16 MB

  var BSROM_LINE_WIDTH = 76;
  var BSROM_HEADER_COMMENT = "; Bssembler banked ROM image (256 banks x 64 KB)";

  var TEXPOLY_HEADER_BYTES = 8;
  var TEXPOLY_MAX_TRIS = 255;

  var TXCOL_TEXTURE_BYTES = 176; // 16 RGB palette entries + 128 packed pixel bytes
  var TXCOL_SHADE_FACTORS = [256, 220, 184, 150, 118, 88, 62, 42];

  /* ------------------------------------------------------------------ */
  /* Base64 (strict enough to reject malformed data, lenient on padding) */
  /* ------------------------------------------------------------------ */

  var B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var B64_REV = (function () {
    var t = new Int16Array(128);
    for (var i = 0; i < 128; i++) t[i] = -1;
    for (var j = 0; j < B64_CHARS.length; j++) t[B64_CHARS.charCodeAt(j)] = j;
    return t;
  })();

  function bytesToBase64(bytes) {
    var out = [];
    var len = bytes.length;
    var i = 0;
    while (i + 2 < len) {
      var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out.push(
        B64_CHARS[(n >>> 18) & 63] +
          B64_CHARS[(n >>> 12) & 63] +
          B64_CHARS[(n >>> 6) & 63] +
          B64_CHARS[n & 63]
      );
      i += 3;
    }
    var rem = len - i;
    if (rem === 1) {
      var a = bytes[i] << 16;
      out.push(B64_CHARS[(a >>> 18) & 63] + B64_CHARS[(a >>> 12) & 63] + "==");
    } else if (rem === 2) {
      var b = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out.push(
        B64_CHARS[(b >>> 18) & 63] +
          B64_CHARS[(b >>> 12) & 63] +
          B64_CHARS[(b >>> 6) & 63] +
          "="
      );
    }
    return out.join("");
  }

  function base64ToBytes(text) {
    var s = String(text == null ? "" : text).replace(/\s+/g, "");
    if (s.length === 0) return new Uint8Array(0);
    var pad = 0;
    if (s.length >= 2 && s.charAt(s.length - 1) === "=" && s.charAt(s.length - 2) === "=") pad = 2;
    else if (s.charAt(s.length - 1) === "=") pad = 1;
    var core = pad ? s.slice(0, s.length - pad) : s;
    if (core.indexOf("=") !== -1) throw new Error("Invalid base64 padding");
    if (pad > 0 && s.length % 4 !== 0) throw new Error("Invalid base64 padding length");
    if (pad === 1 && core.length % 4 !== 3) throw new Error("Invalid base64 padding");
    if (pad === 2 && core.length % 4 !== 2) throw new Error("Invalid base64 padding");
    if (core.length % 4 === 1) throw new Error("Invalid base64 length");
    var outLen = Math.floor((core.length * 3) / 4);
    var out = new Uint8Array(outLen);
    var buf = 0;
    var bits = 0;
    var o = 0;
    for (var i = 0; i < core.length; i++) {
      var c = core.charCodeAt(i);
      var v = c < 128 ? B64_REV[c] : -1;
      if (v < 0) throw new Error("Invalid base64 character");
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[o++] = (buf >> bits) & 0xff;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Checksums and small helpers                                         */
  /* ------------------------------------------------------------------ */

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes, start, end) {
    var s = start == null ? 0 : start;
    var e = end == null ? bytes.length : end;
    var c = 0xffffffff;
    for (var i = s; i < e; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function fnv1a32(bytes, start, end) {
    var s = start == null ? 0 : start;
    var e = end == null ? bytes.length : end;
    var h = 0x811c9dc5;
    for (var i = s; i < e; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  function hex32(n) {
    return (n >>> 0).toString(16).padStart(8, "0");
  }

  function hexByte(n) {
    return (n & 0xff).toString(16).padStart(2, "0");
  }

  function hexOffset(n, width) {
    return (n >>> 0).toString(16).padStart(width || 4, "0");
  }

  /** Index just past the last non-zero byte in [start, start + maxLen). */
  function trimmedLength(bytes, start, maxLen) {
    var s = start == null ? 0 : start;
    var end = s + (maxLen == null ? bytes.length - s : maxLen);
    if (end > bytes.length) end = bytes.length;
    var last = end - 1;
    while (last >= s && bytes[last] === 0) last--;
    return last - s + 1;
  }

  /** Number of non-zero bytes in [start, end). */
  function countNonZero(bytes, start, end) {
    var n = 0;
    for (var i = start; i < end; i++) if (bytes[i] !== 0) n++;
    return n;
  }

  /* ------------------------------------------------------------------ */
  /* BSROM 1 text format                                                 */
  /* ------------------------------------------------------------------ */

  function legacyBitsToRom(bits) {
    var rom = new Uint8Array(ROM_SIZE);
    var limit = Math.min(bits.length, ROM_SIZE * 8);
    for (var i = 0; i < limit; i++) {
      if (bits.charCodeAt(i) === 49) rom[i >> 3] |= 1 << (7 - (i & 7));
    }
    return rom;
  }

  /**
   * Export the ROM image as BSROM 1 text exactly like emulator.js exportRomText():
   * header line, comment line, then only non-empty banks with trailing zeros
   * trimmed and base64 wrapped at 76 columns.
   *
   * options.banks: optional array of bank numbers to include (e.g. [2]).
   * options.comment: optional override for the second line.
   */
  function exportBsrom(rom, options) {
    options = options || {};
    var lines = ["BSROM 1", options.comment != null ? options.comment : BSROM_HEADER_COMMENT];
    var list = options.banks || null;
    var count = list ? list.length : ROM_BANK_COUNT;
    for (var i = 0; i < count; i++) {
      var bank = list ? list[i] : i;
      if (!Number.isInteger(bank) || bank < 0 || bank >= ROM_BANK_COUNT) {
        throw new Error("Invalid bank number " + bank);
      }
      var start = bank * ROM_BANK_SIZE;
      var len = trimmedLength(rom, start, ROM_BANK_SIZE);
      if (len === 0) continue;
      lines.push("BANK " + bank + " " + len);
      var b64 = bytesToBase64(rom.subarray(start, start + len));
      for (var p = 0; p < b64.length; p += BSROM_LINE_WIDTH) {
        lines.push(b64.slice(p, p + BSROM_LINE_WIDTH));
      }
    }
    return lines.join("\n") + "\n";
  }

  /** Sparse bank summary used by exports/previews. */
  function bsromSummary(rom) {
    var banks = [];
    var total = 0;
    for (var b = 0; b < ROM_BANK_COUNT; b++) {
      var start = b * ROM_BANK_SIZE;
      var len = trimmedLength(rom, start, ROM_BANK_SIZE);
      if (len > 0) {
        banks.push({ bank: b, length: len });
        total += len;
      }
    }
    return { banks: banks, bankCount: banks.length, usedBytes: total };
  }

  /**
   * Parse BSROM 1 text (or legacy 0/1 bit text) into a fresh 16 MB ROM.
   * Mirrors emulator.js importRomText() semantics, but reports clearer
   * validation errors and non-fatal warnings.
   *
   * Returns { rom, legacy, bankCount, sections, warnings, bitCount? }.
   * Throws Error on malformed header / base64 / bank numbers / lengths.
   */
  function parseBsrom(text) {
    var cleaned = String(text == null ? "" : text).replace(/^\uFEFF/, "");
    var rawLines = cleaned.split(/\r?\n/);
    var warnings = [];

    var headerIndex = -1;
    for (var li = 0; li < rawLines.length; li++) {
      var t = rawLines[li].trim();
      if (t !== "" && t.charAt(0) !== ";") {
        headerIndex = li;
        break;
      }
    }
    if (headerIndex === -1) throw new Error("Empty ROM file");

    var firstLine = rawLines[headerIndex].trim();
    if (!/^BSROM\s+1$/i.test(firstLine)) {
      var compact = cleaned.replace(/\s+/g, "");
      if (/^[01]+$/.test(compact)) {
        var legacyRom = legacyBitsToRom(compact);
        if (compact.length > ROM_SIZE * 8) {
          warnings.push(
            "Legacy bit text has " +
              compact.length +
              " bits; truncated to " +
              ROM_SIZE * 8 +
              " bits (16 MB)."
          );
        }
        var used = trimmedLength(legacyRom, 0, ROM_BANK_SIZE);
        return {
          rom: legacyRom,
          legacy: true,
          bankCount: used > 0 ? 1 : 0,
          sections: used > 0 ? [{ bank: 0, declaredLength: used, decodedBytes: used, storedLength: used }] : [],
          bitCount: compact.length,
          warnings: warnings
        };
      }
      throw new Error('Not a BSROM 1 text file (expected header "BSROM 1", got "' + firstLine.slice(0, 40) + '")');
    }

    var next = new Uint8Array(ROM_SIZE);
    var bank = -1;
    var bankLen = 0;
    var parts = [];
    var sections = [];
    var seenBanks = new Map();
    var bankCount = 0;

    function flushBank() {
      if (bank < 0) return;
      var joined = parts.join("");
      var bytes;
      try {
        bytes = base64ToBytes(joined);
      } catch (err) {
        throw new Error("Invalid base64 in bank " + bank + ": " + err.message);
      }
      if (bytes.length < bankLen) {
        warnings.push(
          "Bank " +
            bank +
            " declares " +
            bankLen +
            " bytes but its data decodes to " +
            bytes.length +
            " bytes; missing bytes are zero."
        );
      } else if (bytes.length > bankLen) {
        warnings.push(
          "Bank " +
            bank +
            " declares " +
            bankLen +
            " bytes but its data decodes to " +
            bytes.length +
            " bytes; extra bytes are ignored."
        );
      }
      var len = Math.min(bankLen, bytes.length, ROM_BANK_SIZE);
      next.set(bytes.subarray(0, len), bank * ROM_BANK_SIZE);
      if (seenBanks.has(bank)) {
        warnings.push("Bank " + bank + " appears more than once; the later section overwrote the earlier bytes.");
      }
      seenBanks.set(bank, true);
      sections.push({ bank: bank, declaredLength: bankLen, decodedBytes: bytes.length, storedLength: len });
      bank = -1;
      parts = [];
      bankCount++;
    }

    for (var i = headerIndex + 1; i < rawLines.length; i++) {
      var trimmed = rawLines[i].trim();
      if (!trimmed || trimmed.charAt(0) === ";") continue;
      if (/^BANK\b/i.test(trimmed)) {
        var bankMatch = /^BANK\s+(\d+)\s+(\d+)$/i.exec(trimmed);
        if (!bankMatch) {
          throw new Error(
            'Malformed BANK header on line ' + (i + 1) + ': "' + trimmed.slice(0, 60) + '" (expected "BANK <0-255> <length 0-65536>")'
          );
        }
        flushBank();
        var b = Number(bankMatch[1]);
        var lenNum = Number(bankMatch[2]);
        if (!Number.isInteger(b) || b < 0 || b >= ROM_BANK_COUNT) {
          throw new Error("Invalid bank number " + bankMatch[1] + " on line " + (i + 1) + " (must be 0-255)");
        }
        if (!Number.isInteger(lenNum) || lenNum < 0 || lenNum > ROM_BANK_SIZE) {
          throw new Error("Invalid bank length " + bankMatch[2] + " on line " + (i + 1) + " (must be 0-65536)");
        }
        bank = b;
        bankLen = lenNum;
        parts = [];
        continue;
      }
      if (bank < 0) throw new Error("Unexpected data before BANK line on line " + (i + 1));
      parts.push(trimmed.replace(/\s+/g, ""));
    }
    flushBank();

    return {
      rom: next,
      legacy: false,
      bankCount: bankCount,
      sections: sections,
      warnings: warnings
    };
  }

  /**
   * Overlay non-zero bytes from source onto target (used by "Merge .bsrom").
   * Returns { bytes, banksTouched, bytesWritten, bytesOverwritten, bytesAdded }.
   */
  function mergeRomInto(target, source) {
    var banksTouched = 0;
    var bytesWritten = 0;
    var bytesOverwritten = 0;
    var bytesAdded = 0;
    for (var bank = 0; bank < ROM_BANK_COUNT; bank++) {
      var start = bank * ROM_BANK_SIZE;
      var len = trimmedLength(source, start, ROM_BANK_SIZE);
      if (len === 0) continue;
      var touchedBank = false;
      for (var i = 0; i < len; i++) {
        var v = source[start + i];
        if (v === 0) continue;
        var idx = start + i;
        var old = target[idx];
        if (old === v) continue;
        if (old === 0) bytesAdded++;
        else bytesOverwritten++;
        bytesWritten++;
        target[idx] = v;
        touchedBank = true;
      }
      if (touchedBank) banksTouched++;
    }
    return {
      bytes: target,
      banksTouched: banksTouched,
      bytesWritten: bytesWritten,
      bytesOverwritten: bytesOverwritten,
      bytesAdded: bytesAdded
    };
  }

  /** True if every byte in the buffer is zero. */
  function isAllZero(bytes, start, end) {
    var s = start == null ? 0 : start;
    var e = end == null ? bytes.length : end;
    for (var i = s; i < e; i++) if (bytes[i] !== 0) return false;
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* TEXPOLY ROM texture blocks                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Parse and validate the 8-byte TEXPOLY header at bank-relative `offset`.
   * Validity matches emulator.js getTexPolyTexture() exactly:
   *   mode = byte0 & 3 must be 0..2
   *   logW, logH in 1..8
   *   offset + paletteOffset + paletteBytes <= bank.length
   *   offset + dataOffset + rowBytes * height <= bank.length
   * Extra non-fatal notes (reserved byte, overlaps, high mode bits) are
   * reported in `notes`.
   */
  function parseTexPoly(bank, offset) {
    var result = {
      valid: false,
      reason: "",
      notes: [],
      offset: offset,
      bankLength: bank.length
    };
    if (!Number.isInteger(offset) || offset < 0 || offset + TEXPOLY_HEADER_BYTES > bank.length) {
      result.reason = "8-byte header at offset " + offset + " does not fit in the bank.";
      return result;
    }
    var modeRaw = bank[offset];
    var mode = modeRaw & 3;
    var logW = bank[offset + 1];
    var logH = bank[offset + 2];
    var reserved = bank[offset + 3];
    var paletteOffset = bank[offset + 4] | (bank[offset + 5] << 8);
    var dataOffset = bank[offset + 6] | (bank[offset + 7] << 8);

    result.modeRaw = modeRaw;
    result.mode = mode;
    result.logW = logW;
    result.logH = logH;
    result.reserved = reserved;
    result.paletteOffset = paletteOffset;
    result.dataOffset = dataOffset;

    if (modeRaw !== mode) {
      result.notes.push("Byte 0 is " + modeRaw + "; emulator masks mode with & 3, so it behaves as mode " + mode + ".");
    }
    if (reserved !== 0) {
      result.notes.push("Reserved byte is " + reserved + " (write 0; emulator ignores it).");
    }
    if (mode > 2) {
      result.reason = "Unsupported mode " + mode + " (byte 0 = " + modeRaw + "): mode & 3 must be 0 (1bpp), 1 (2bpp) or 2 (4bpp).";
      return result;
    }
    if (logW < 1 || logW > 8) {
      result.reason = "log2(width) = " + logW + " is out of range; must be 1..8.";
      return result;
    }
    if (logH < 1 || logH > 8) {
      result.reason = "log2(height) = " + logH + " is out of range; must be 1..8.";
      return result;
    }

    var width = 1 << logW;
    var height = 1 << logH;
    var bpp = mode === 0 ? 1 : mode === 1 ? 2 : 4;
    var colors = 1 << bpp;
    var rowBytes = (width * bpp + 7) >> 3;
    var paletteBytes = colors * 3;
    var dataBytes = rowBytes * height;

    result.bpp = bpp;
    result.colors = colors;
    result.width = width;
    result.height = height;
    result.rowBytes = rowBytes;
    result.paletteBytes = paletteBytes;
    result.dataBytes = dataBytes;
    result.paletteEnd = offset + paletteOffset + paletteBytes;
    result.dataEnd = offset + dataOffset + dataBytes;

    if (result.paletteEnd > bank.length) {
      result.reason =
        "Palette does not fit in the bank: offset 0x" +
        hexOffset(offset) +
        " + paletteOffset " +
        paletteOffset +
        " + " +
        paletteBytes +
        " bytes ends at 0x" +
        hexOffset(result.paletteEnd) +
        " (bank ends at 0x" +
        hexOffset(bank.length) +
        ").";
      return result;
    }
    if (result.dataEnd > bank.length) {
      result.reason =
        "Pixel data does not fit in the bank: offset 0x" +
        hexOffset(offset) +
        " + dataOffset " +
        dataOffset +
        " + " +
        dataBytes +
        " bytes (" +
        rowBytes +
        "/row x " +
        height +
        " rows) ends at 0x" +
        hexOffset(result.dataEnd) +
        " (bank ends at 0x" +
        hexOffset(bank.length) +
        ").";
      return result;
    }

    result.valid = true;
    result.paletteAbs = offset + paletteOffset;
    result.dataAbs = offset + dataOffset;
    result.blockBytes = Math.max(TEXPOLY_HEADER_BYTES, paletteOffset + paletteBytes, dataOffset + dataBytes);
    result.endAbs = offset + result.blockBytes;

    if (paletteOffset < TEXPOLY_HEADER_BYTES) {
      result.notes.push("Palette overlaps the 8-byte header (paletteOffset " + paletteOffset + " < 8).");
    }
    if (dataOffset < TEXPOLY_HEADER_BYTES) {
      result.notes.push("Pixel data overlaps the 8-byte header (dataOffset " + dataOffset + " < 8).");
    }
    if (paletteOffset < dataOffset + dataBytes && dataOffset < paletteOffset + paletteBytes) {
      result.notes.push("Palette and pixel data overlap (emulator still decodes both).");
    }
    return result;
  }

  /**
   * Scan a bank for valid TEXPOLY blocks byte-by-byte.
   *
   * default (tight) filter - avoids false positives on random data:
   *   - reserved byte == 0 and byte 0 has no high bits
   *   - paletteOffset in 8..1024
   *   - dataOffset >= paletteOffset + paletteBytes and <= 2048
   *   - palette and data fully inside the bank
   * loose filter:
   *   - emulator-valid header, paletteOffset >= 8, and
   *     dataOffset >= paletteOffset + paletteBytes (non-overlapping)
   *
   * options.loose, options.start, options.end, options.maxResults
   */
  function scanBankForTexPoly(bank, options) {
    options = options || {};
    var loose = !!options.loose;
    var len = bank.length;
    var start = options.start == null ? 0 : Math.max(0, options.start | 0);
    var end = options.end == null ? len : Math.min(len, options.end | 0);
    var maxResults = options.maxResults || 4096;
    var results = [];
    for (var off = start; off + TEXPOLY_HEADER_BYTES <= end; off++) {
      var b0 = bank[off];
      var mode = b0 & 3;
      if (mode > 2) continue;
      if (!loose && b0 !== mode) continue;
      var logW = bank[off + 1];
      var logH = bank[off + 2];
      if (logW < 1 || logW > 8 || logH < 1 || logH > 8) continue;
      if (!loose && bank[off + 3] !== 0) continue;
      var palOff = bank[off + 4] | (bank[off + 5] << 8);
      var datOff = bank[off + 6] | (bank[off + 7] << 8);
      if (palOff < TEXPOLY_HEADER_BYTES) continue;
      var bpp = mode === 0 ? 1 : mode === 1 ? 2 : 4;
      var colors = 1 << bpp;
      var paletteBytes = colors * 3;
      if (datOff < palOff + paletteBytes) continue;
      if (!loose) {
        if (palOff > 1024) continue;
        if (datOff > 2048) continue;
      }
      var width = 1 << logW;
      var height = 1 << logH;
      var rowBytes = (width * bpp + 7) >> 3;
      var dataBytes = rowBytes * height;
      if (off + palOff + paletteBytes > len) continue;
      if (off + datOff + dataBytes > len) continue;
      var info = parseTexPoly(bank, off);
      if (!info.valid) continue;
      results.push(info);
      if (results.length >= maxResults) break;
    }
    return results;
  }

  function shadeFactor(shade) {
    var s = shade | 0;
    if (s < 0) s = 0;
    if (s > 7) s = 7;
    return TXCOL_SHADE_FACTORS[s];
  }

  /** Shaded palette from a valid TEXPOLY block: array of [r,g,b]. */
  function texPolyShadedPalette(bank, info, shade) {
    var factor = shadeFactor(shade);
    var pal = new Array(info.colors);
    for (var i = 0; i < info.colors; i++) {
      var p = info.paletteAbs + i * 3;
      var r = bank[p] || 0;
      var g = bank[p + 1] || 0;
      var b = bank[p + 2] || 0;
      pal[i] = [
        Math.min(255, Math.round((r * factor) / 256)),
        Math.min(255, Math.round((g * factor) / 256)),
        Math.min(255, Math.round((b * factor) / 256))
      ];
    }
    return pal;
  }

  /** Raw (unshaded) palette RGB triples: array of [r,g,b]. */
  function texPolyRawPalette(bank, info) {
    var pal = new Array(info.colors);
    for (var i = 0; i < info.colors; i++) {
      var p = info.paletteAbs + i * 3;
      pal[i] = [bank[p] || 0, bank[p + 1] || 0, bank[p + 2] || 0];
    }
    return pal;
  }

  /**
   * Decode a valid TEXPOLY block into RGBA pixels (width*height*4), applying
   * the shade factor and exact MSB-first packed decoding from emulator.js.
   */
  function decodeTexPolyRGBA(bank, info, shade) {
    var factor = shadeFactor(shade);
    var colors = info.colors;
    var pr = new Uint8Array(colors);
    var pg = new Uint8Array(colors);
    var pb = new Uint8Array(colors);
    for (var i = 0; i < colors; i++) {
      var p = info.paletteAbs + i * 3;
      pr[i] = Math.min(255, Math.round(((bank[p] || 0) * factor) / 256));
      pg[i] = Math.min(255, Math.round(((bank[p + 1] || 0) * factor) / 256));
      pb[i] = Math.min(255, Math.round(((bank[p + 2] || 0) * factor) / 256));
    }
    var width = info.width;
    var height = info.height;
    var rowBytes = info.rowBytes;
    var mode = info.mode;
    var dataAbs = info.dataAbs;
    var out = new Uint8ClampedArray(width * height * 4);
    var o = 0;
    for (var y = 0; y < height; y++) {
      var row = dataAbs + y * rowBytes;
      for (var x = 0; x < width; x++) {
        var idx;
        if (mode === 0) {
          var packed0 = bank[row + (x >> 3)] || 0;
          idx = (packed0 >> (7 - (x & 7))) & 1;
        } else if (mode === 1) {
          var packed1 = bank[row + (x >> 2)] || 0;
          idx = (packed1 >> (6 - ((x & 3) << 1))) & 3;
        } else {
          var packed2 = bank[row + (x >> 1)] || 0;
          idx = x & 1 ? packed2 & 15 : packed2 >> 4;
        }
        out[o++] = pr[idx];
        out[o++] = pg[idx];
        out[o++] = pb[idx];
        out[o++] = 255;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* TXCOL raw 176-byte 16x16 4bpp texture blocks (RAM layout, may be    */
  /* stored verbatim in ROM and copied with IPT16)                       */
  /* ------------------------------------------------------------------ */

  function parseTxColRaw(bank, offset) {
    var valid = Number.isInteger(offset) && offset >= 0 && offset + TXCOL_TEXTURE_BYTES <= bank.length;
    var info = {
      valid: valid,
      offset: offset,
      bytes: TXCOL_TEXTURE_BYTES,
      reason: valid
        ? ""
        : "176-byte TXCOL block at offset " +
          offset +
          " does not fit in the bank (needs " +
          TXCOL_TEXTURE_BYTES +
          " bytes).",
      paletteAbs: offset,
      dataAbs: offset + 48,
      endAbs: offset + TXCOL_TEXTURE_BYTES
    };
    return info;
  }

  function txColRawPalette(bank, offset) {
    var pal = new Array(16);
    var factor = 256;
    for (var i = 0; i < 16; i++) {
      var p = offset + i * 3;
      pal[i] = [
        Math.min(255, Math.round(((bank[p] || 0) * factor) / 256)),
        Math.min(255, Math.round(((bank[p + 1] || 0) * factor) / 256)),
        Math.min(255, Math.round(((bank[p + 2] || 0) * factor) / 256))
      ];
    }
    return pal;
  }

  /** Decode a 176-byte TXCOL block into 16x16 RGBA, matching getTxColCanvas(). */
  function decodeTxColRGBA(bank, offset, shade) {
    var factor = shadeFactor(shade);
    var pr = new Uint8Array(16);
    var pg = new Uint8Array(16);
    var pb = new Uint8Array(16);
    for (var i = 0; i < 16; i++) {
      var p = offset + i * 3;
      pr[i] = Math.min(255, Math.round(((bank[p] || 0) * factor) / 256));
      pg[i] = Math.min(255, Math.round(((bank[p + 1] || 0) * factor) / 256));
      pb[i] = Math.min(255, Math.round(((bank[p + 2] || 0) * factor) / 256));
    }
    var out = new Uint8ClampedArray(16 * 16 * 4);
    var o = 0;
    for (var y = 0; y < 16; y++) {
      var row = offset + 48 + y * 8;
      for (var x = 0; x < 16; x++) {
        var packed = bank[row + (x >> 1)] || 0;
        var idx = x & 1 ? packed & 15 : packed >> 4;
        out[o++] = pr[idx];
        out[o++] = pg[idx];
        out[o++] = pb[idx];
        out[o++] = 255;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Parsing, formatting and search utilities                            */
  /* ------------------------------------------------------------------ */

  /**
   * Parse a non-negative integer from decimal or 0x/$ prefixed hex.
   * Returns null when invalid.
   */
  function parseNumber(text) {
    var s = String(text == null ? "" : text).trim();
    if (!s) return null;
    var m;
    if ((m = /^0x([0-9a-f]+)$/i.exec(s)) || (m = /^\$([0-9a-f]+)$/i.exec(s))) {
      return parseInt(m[1], 16);
    }
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    return null;
  }

  /** Parse a hex byte (1-2 hex digits, optional 0x prefix) => 0..255 or null. */
  function parseByteValue(text) {
    var s = String(text == null ? "" : text).trim().replace(/^0x/i, "");
    if (!/^[0-9a-f]{1,2}$/i.test(s)) return null;
    return parseInt(s, 16);
  }

  /**
   * Parse hex bytes from loose text. Accepts whitespace/comma/semicolon/colon
   * separated pairs, continuous hex digits, optional 0x prefixes and C-array
   * style lists like "{ 0x12, 0x34, 0xAB }".
   */
  function hexToBytes(text) {
    var s = String(text == null ? "" : text).trim();
    if (!s) throw new Error("No hex data");
    if (/0x/i.test(s)) {
      var tokens = s.match(/0x[0-9a-f]+/gi) || [];
      var leftover = s.replace(/0x[0-9a-f]+/gi, "").replace(/[\s,;:{}\[\]()\-_]+/g, "");
      if (tokens.length && leftover === "") {
        if (tokens.length === 1 && tokens[0].length > 4) {
          // A single long 0x-prefixed value is treated as continuous hex bytes.
          var longHex = tokens[0].slice(2);
          if (longHex.length % 2 !== 0) throw new Error("Hex data must have an even number of digits");
          var longOut = new Uint8Array(longHex.length / 2);
          for (var k = 0; k < longOut.length; k++) longOut[k] = parseInt(longHex.substr(k * 2, 2), 16);
          return longOut;
        }
        var arr = new Uint8Array(tokens.length);
        for (var i = 0; i < tokens.length; i++) {
          var h = tokens[i].slice(2);
          if (h.length === 0 || h.length > 2) throw new Error("Hex value out of byte range: " + tokens[i]);
          arr[i] = parseInt(h, 16);
        }
        return arr;
      }
    }
    var compact = s.replace(/[\s,;:\-_]+/g, "");
    if (!compact) throw new Error("No hex data");
    if (!/^[0-9a-fA-F]+$/.test(compact)) throw new Error("Invalid hex characters");
    if (compact.length % 2 !== 0) throw new Error("Hex data must have an even number of digits");
    var out = new Uint8Array(compact.length / 2);
    for (var j = 0; j < out.length; j++) out[j] = parseInt(compact.substr(j * 2, 2), 16);
    return out;
  }

  function bytesToHex(bytes, separator) {
    var sep = separator == null ? " " : separator;
    var parts = new Array(bytes.length);
    for (var i = 0; i < bytes.length; i++) parts[i] = hexByte(bytes[i]);
    return parts.join(sep);
  }

  function bytesToDecimal(bytes, separator) {
    var sep = separator == null ? " " : separator;
    var parts = new Array(bytes.length);
    for (var i = 0; i < bytes.length; i++) parts[i] = String(bytes[i]);
    return parts.join(sep);
  }

  function bytesToCArray(bytes) {
    var parts = new Array(bytes.length);
    for (var i = 0; i < bytes.length; i++) parts[i] = "0x" + hexByte(bytes[i]);
    return "{" + parts.join(", ") + "}";
  }

  function bytesToAsciiString(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function asciiToBytes(text) {
    var s = String(text == null ? "" : text);
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }

  /** Decode user paste input according to mode: auto | hex | base64 | ascii. */
  function decodeByteInput(text, mode) {
    var m = mode || "auto";
    if (m === "hex") return hexToBytes(text);
    if (m === "base64") return base64ToBytes(text);
    if (m === "ascii") {
      var a = asciiToBytes(text);
      if (a.length === 0) throw new Error("No ASCII data");
      return a;
    }
    // auto
    var s = String(text == null ? "" : text).trim();
    if (!s) throw new Error("Nothing to paste");
    if (/0x/i.test(s)) {
      try {
        return hexToBytes(s);
      } catch (e) {
        /* fall through to base64 */
      }
    }
    var hexish = s.replace(/[\s,;:\-_]+/g, "");
    if (/^[0-9a-fA-F]+$/.test(hexish)) {
      if (hexish.length % 2 === 0) return hexToBytes(hexish);
      // odd number of hex digits: likely base64 if plausible, otherwise error
      try {
        return base64ToBytes(s);
      } catch (e2) {
        throw new Error("Hex data must have an even number of digits");
      }
    }
    return base64ToBytes(s);
  }

  /**
   * Forward/backward search for `needle` in `hay`.
   * direction >= 0: search from `start` (inclusive) upward.
   * direction < 0: search from `start` (inclusive as a candidate start index) downward.
   * Wraps once by default. Returns { index, wrapped } or { index: -1, wrapped: false }.
   */
  function findBytes(hay, needle, start, direction, options) {
    var n = needle.length;
    var h = hay.length;
    if (n === 0 || n > h) return { index: -1, wrapped: false };
    var wrap = !options || options.wrap !== false;
    var dir = direction == null ? 1 : direction;
    var matchAt = function (pos) {
      for (var k = 0; k < n; k++) if (hay[pos + k] !== needle[k]) return false;
      return true;
    };
    var i;
    if (dir >= 0) {
      var s = start == null ? 0 : Math.floor(start);
      if (s < 0) s = 0;
      if (s > h - n) s = h - n;
      for (i = s; i <= h - n; i++) if (matchAt(i)) return { index: i, wrapped: false };
      if (wrap) {
        for (i = 0; i < s; i++) if (matchAt(i)) return { index: i, wrapped: true };
      }
    } else {
      var b = start == null ? h - n : Math.floor(start);
      if (b > h - n) b = h - n;
      for (i = b; i >= 0; i--) if (matchAt(i)) return { index: i, wrapped: false };
      if (wrap) {
        for (i = h - n; i > b; i--) if (matchAt(i)) return { index: i, wrapped: true };
      }
    }
    return { index: -1, wrapped: false };
  }

  /* ------------------------------------------------------------------ */
  /* Bscript snippet generation                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Generate Bscript for copying a bank-relative range with IPT16/XPT16.
   *   mode: "ipt16" (ROM -> RAM) or "xpt16" (RAM -> ROM)
   *   bank: 0..255, offset: 0..65535, length: 1..65536, ramAddress: 0..65535
   * Handles the u16 length limitation (65536 wraps to 0) by splitting into
   * two instructions, and returns warnings when RAM layout is questionable.
   */
  function buildRomCopyBscript(opts) {
    var mode = opts.mode === "xpt16" ? "xpt16" : "ipt16";
    var bank = opts.bank;
    var offset = opts.offset;
    var length = opts.length;
    var ramAddress = opts.ramAddress;
    var warnings = [];
    if (!Number.isInteger(bank) || bank < 0 || bank > 255) throw new Error("Bank must be 0-255");
    if (!Number.isInteger(offset) || offset < 0 || offset > 65535) throw new Error("Offset must be 0-65535");
    if (!Number.isInteger(length) || length <= 0) throw new Error("Length must be at least 1 byte");
    if (length > ROM_BANK_SIZE) throw new Error("Length cannot exceed 65536 bytes");
    if (offset + length > ROM_BANK_SIZE) {
      warnings.push(
        "Range 0x" +
          hexOffset(offset) +
          " + " +
          length +
          " crosses the 64 KB bank boundary; clamped to " +
          (ROM_BANK_SIZE - offset) +
          " bytes (offsets wrap inside a bank)."
      );
      length = ROM_BANK_SIZE - offset;
    }
    if (!Number.isInteger(ramAddress) || ramAddress < 0 || ramAddress > 65535) {
      throw new Error("RAM address must be 0-65535");
    }

    var chunks = [];
    if (length > 65535) {
      // A 16-bit length operand cannot encode 65536 (it would mean 0), so split.
      var first = 32768;
      chunks.push({ offset: offset, length: first, ram: ramAddress });
      chunks.push({ offset: (offset + first) & 0xffff, length: length - first, ram: ramAddress + first });
    } else {
      chunks.push({ offset: offset, length: length, ram: ramAddress });
    }

    var lines = ["romb(" + bank + ")"];
    if (chunks.length > 1) {
      lines.push("; " + length + " bytes cannot be one instruction: length is u16 and 65536 wraps to 0, so split in two.");
    }
    var endAbs = offset + length - 1;
    var ramEnd = ramAddress + length - 1;
    lines.push(
      mode === "ipt16"
        ? "; ROM bank " +
            bank +
            " 0x" +
            hexOffset(offset) +
            "..0x" +
            hexOffset(endAbs) +
            " (" +
            length +
            " bytes) -> RAM 0x" +
            hexOffset(ramAddress) +
            "..0x" +
            hexOffset(ramEnd)
        : "; RAM 0x" +
            hexOffset(ramAddress) +
            "..0x" +
            hexOffset(ramEnd) +
            " (" +
            length +
            " bytes) -> ROM bank " +
            bank +
            " 0x" +
            hexOffset(offset) +
            "..0x" +
            hexOffset(endAbs)
    );

    for (var i = 0; i < chunks.length; i++) {
      var ch = chunks[i];
      if (ch.ram > 65535) {
        warnings.push(
          "RAM address 0x" + hexOffset(ch.ram) + " exceeds 16-bit range; the copy would wrap."
        );
        ch.ram &= 0xffff;
      }
      if (mode === "ipt16") {
        lines.push("ipt16(" + ch.offset + "u16, " + ch.ram + "u16, " + ch.length + "u16)");
      } else {
        lines.push("xpt16(" + ch.ram + "u16, " + ch.offset + "u16, " + ch.length + "u16)");
      }
    }
    if (ramAddress + length > 4096) {
      warnings.push(
        "RAM range 0x" +
          hexOffset(ramAddress) +
          "..0x" +
          hexOffset(ramEnd) +
          " exceeds the default 4096-byte RAM (0x0000..0x0FFF). Raise RAM with ramh16(rows) first or pick a lower RAM address."
      );
    }
    if (ramAddress + length > 65536) {
      warnings.push("RAM range exceeds the 64 KB address space (0x0000..0xFFFF).");
    }
    return { code: lines.join("\n"), warnings: warnings };
  }

  return {
    ROM_BANK_SIZE: ROM_BANK_SIZE,
    ROM_BANK_COUNT: ROM_BANK_COUNT,
    ROM_SIZE: ROM_SIZE,
    BSROM_LINE_WIDTH: BSROM_LINE_WIDTH,
    BSROM_HEADER_COMMENT: BSROM_HEADER_COMMENT,
    TEXPOLY_HEADER_BYTES: TEXPOLY_HEADER_BYTES,
    TEXPOLY_MAX_TRIS: TEXPOLY_MAX_TRIS,
    TXCOL_TEXTURE_BYTES: TXCOL_TEXTURE_BYTES,
    TXCOL_SHADE_FACTORS: TXCOL_SHADE_FACTORS,

    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    crc32: crc32,
    fnv1a32: fnv1a32,
    hex32: hex32,
    hexByte: hexByte,
    hexOffset: hexOffset,
    trimmedLength: trimmedLength,
    countNonZero: countNonZero,
    isAllZero: isAllZero,

    legacyBitsToRom: legacyBitsToRom,
    exportBsrom: exportBsrom,
    parseBsrom: parseBsrom,
    bsromSummary: bsromSummary,
    mergeRomInto: mergeRomInto,

    parseTexPoly: parseTexPoly,
    scanBankForTexPoly: scanBankForTexPoly,
    shadeFactor: shadeFactor,
    texPolyRawPalette: texPolyRawPalette,
    texPolyShadedPalette: texPolyShadedPalette,
    decodeTexPolyRGBA: decodeTexPolyRGBA,

    parseTxColRaw: parseTxColRaw,
    txColRawPalette: txColRawPalette,
    decodeTxColRGBA: decodeTxColRGBA,

    parseNumber: parseNumber,
    parseByteValue: parseByteValue,
    hexToBytes: hexToBytes,
    bytesToHex: bytesToHex,
    bytesToDecimal: bytesToDecimal,
    bytesToCArray: bytesToCArray,
    bytesToAsciiString: bytesToAsciiString,
    asciiToBytes: asciiToBytes,
    decodeByteInput: decodeByteInput,
    findBytes: findBytes,
    buildRomCopyBscript: buildRomCopyBscript
  };
});
