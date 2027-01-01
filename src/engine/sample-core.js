/*
 * sample-core.js - shared BSMP sample bank format and IMA ADPCM codec.
 *
 * Works as a classic browser script (exposes globalThis.BssSampleCore) and as
 * a CommonJS module for Node tests and tools. No DOM, Web Audio, or filesystem
 * dependencies.
 *
 * BSMP version 1:
 *   Header at (bank * 65536 + offset), 8 bytes, little-endian:
 *     0..3  ASCII magic "BSMP"
 *     4     version = 1
 *     5     header size = 8
 *     6..7  entry count u16 (0..256)
 *   Entry records (16 bytes each, starting at header + 8):
 *     0..2  dataAddr (24-bit absolute ROM byte address)
 *     3..5  encodedBytes (24-bit)
 *     6..8  frameCount (24-bit decoded mono frames)
 *     9..10 sampleRate u16 (8000..65535, the u16 ceiling)
 *     11    codec (1 = IMA ADPCM 4-bit mono)
 *     12    flags (bit 0 = loop whole sample; bits 1..7 must be zero)
 *     13..15 reserved (ignored)
 *
 * IMA ADPCM payload: low nibble first, reset predictor/index to 0 at the start
 * of each sample; the high nibble of the last byte is ignored for odd frame
 * counts. Encoder input and decoder output use normalized floats in [-1, 1].
 */
(function (root, factory) {
  "use strict";
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.BssSampleCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var ROM_BANK_SIZE = 65536;
  var ROM_BANK_COUNT = 256;
  var ROM_SIZE = ROM_BANK_SIZE * ROM_BANK_COUNT; // 16 MB

  var BSMP_MAGIC = "BSMP";
  var BSMP_VERSION = 1;
  var BSMP_HEADER_SIZE = 8;
  var BSMP_ENTRY_SIZE = 16;
  var BSMP_MAX_ENTRIES = 256;
  var BSMP_CODEC_IMA_ADPCM = 1;
  var BSMP_CODEC_MULAW = 2; // Reserved for a future codec; not valid in v1.
  var BSMP_FLAG_LOOP = 1;
  var BSMP_MIN_SAMPLE_RATE = 8000;
  var BSMP_MAX_SAMPLE_RATE = 65535;

  var IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8];
  var IMA_STEP_TABLE = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658,
    724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
    3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
    15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
  ];

  /* ------------------------------------------------------------------ */
  /* Little-endian integer helpers                                       */
  /* ------------------------------------------------------------------ */

  function checkByteArray(bytes, label) {
    if (!bytes || typeof bytes.length !== "number" || bytes.length < 0) {
      throw new TypeError(label + " expects a byte array");
    }
  }

  function checkReadBounds(bytes, offset, count, label) {
    checkByteArray(bytes, label);
    if (!Number.isInteger(offset) || offset < 0 || offset + count > bytes.length) {
      throw new RangeError(label + " range exceeds buffer bounds");
    }
  }

  function checkWriteBounds(bytes, offset, count, label) {
    checkByteArray(bytes, label);
    if (!Number.isInteger(offset) || offset < 0 || offset + count > bytes.length) {
      throw new RangeError(label + " range exceeds buffer bounds");
    }
    if (typeof bytes.set !== "function") {
      throw new TypeError(label + " expects a writable byte array");
    }
  }

  function readU16LE(bytes, offset) {
    checkReadBounds(bytes, offset, 2, "readU16LE");
    return (bytes[offset] & 0xff) | ((bytes[offset + 1] & 0xff) << 8);
  }

  function writeU16LE(bytes, offset, value) {
    checkWriteBounds(bytes, offset, 2, "writeU16LE");
    var v = Number(value);
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) {
      throw new RangeError("writeU16LE value must be an integer in 0..65535");
    }
    bytes[offset] = v & 0xff;
    bytes[offset + 1] = (v >>> 8) & 0xff;
  }

  function readU24LE(bytes, offset) {
    checkReadBounds(bytes, offset, 3, "readU24LE");
    return (
      (bytes[offset] & 0xff) |
      ((bytes[offset + 1] & 0xff) << 8) |
      ((bytes[offset + 2] & 0xff) << 16)
    );
  }

  function writeU24LE(bytes, offset, value) {
    checkWriteBounds(bytes, offset, 3, "writeU24LE");
    var v = Number(value);
    if (!Number.isInteger(v) || v < 0 || v > 0xffffff) {
      throw new RangeError("writeU24LE value must be an integer in 0..16777215");
    }
    bytes[offset] = v & 0xff;
    bytes[offset + 1] = (v >>> 8) & 0xff;
    bytes[offset + 2] = (v >>> 16) & 0xff;
  }

  /* ------------------------------------------------------------------ */
  /* BSMP directory parsing / validation                                 */
  /* ------------------------------------------------------------------ */

  function fail(error, bank, offset) {
    return {
      ok: false,
      error: error,
      bank: bank,
      offset: offset
    };
  }

  function hasBsmpMagic(rom, address) {
    return (
      rom[address] === 0x42 &&
      rom[address + 1] === 0x53 &&
      rom[address + 2] === 0x4d &&
      rom[address + 3] === 0x50
    );
  }

  /**
   * Parse and fully validate a BSMP v1 directory at bank/offset.
   * Never throws for malformed ROM data; returns { ok: false, error } instead.
   */
  function parseSampleDirectory(romImage, bank, offset) {
    if (!romImage || typeof romImage.length !== "number") {
      return fail("ROM image is missing", bank, offset);
    }
    if (!Number.isInteger(bank) || bank < 0 || bank >= ROM_BANK_COUNT) {
      return fail("Bank must be an integer in 0..255", bank, offset);
    }
    if (!Number.isInteger(offset) || offset < 0 || offset >= ROM_BANK_SIZE) {
      return fail("Directory offset must be an integer in 0..65535", bank, offset);
    }

    var bankStart = bank * ROM_BANK_SIZE;
    var address = bankStart + offset;
    if (offset + BSMP_HEADER_SIZE > ROM_BANK_SIZE) {
      return fail("Directory header crosses the 64 KB bank boundary", bank, offset);
    }
    if (address + BSMP_HEADER_SIZE > romImage.length) {
      return fail("Directory header exceeds the ROM image", bank, offset);
    }
    if (!hasBsmpMagic(romImage, address)) {
      return fail("Invalid BSMP magic", bank, offset);
    }
    var version = romImage[address + 4];
    if (version !== BSMP_VERSION) {
      return fail("Unsupported BSMP version " + version, bank, offset);
    }
    var headerSize = romImage[address + 5];
    if (headerSize !== BSMP_HEADER_SIZE) {
      return fail("Invalid BSMP header size " + headerSize, bank, offset);
    }

    var entryCount = readU16LE(romImage, address + 6);
    if (entryCount > BSMP_MAX_ENTRIES) {
      return fail("BSMP entry count " + entryCount + " exceeds 256", bank, offset);
    }
    var tableBytes = BSMP_HEADER_SIZE + entryCount * BSMP_ENTRY_SIZE;
    if (offset + tableBytes > ROM_BANK_SIZE) {
      return fail("BSMP directory crosses the 64 KB bank boundary", bank, offset);
    }
    if (address + tableBytes > romImage.length) {
      return fail("BSMP directory exceeds the ROM image", bank, offset);
    }

    var entries = [];
    for (var i = 0; i < entryCount; i++) {
      var recordAddress = address + BSMP_HEADER_SIZE + i * BSMP_ENTRY_SIZE;
      var dataAddr = readU24LE(romImage, recordAddress);
      var encodedBytes = readU24LE(romImage, recordAddress + 3);
      var frameCount = readU24LE(romImage, recordAddress + 6);
      var sampleRate = readU16LE(romImage, recordAddress + 9);
      var codec = romImage[recordAddress + 11];
      var flags = romImage[recordAddress + 12];

      if (codec !== BSMP_CODEC_IMA_ADPCM) {
        return fail("Entry " + i + " uses unsupported codec " + codec, bank, offset);
      }
      if ((flags & ~BSMP_FLAG_LOOP) !== 0) {
        return fail("Entry " + i + " sets reserved flag bits", bank, offset);
      }
      if (
        sampleRate < BSMP_MIN_SAMPLE_RATE ||
        sampleRate > BSMP_MAX_SAMPLE_RATE
      ) {
        return fail(
          "Entry " + i + " sample rate " + sampleRate + " is outside 8000..65535",
          bank,
          offset
        );
      }
      if (frameCount === 0) {
        return fail("Entry " + i + " has zero frames", bank, offset);
      }
      var expectedBytes = Math.ceil(frameCount / 2);
      if (encodedBytes !== expectedBytes) {
        return fail(
          "Entry " + i + " encoded byte count " + encodedBytes +
            " does not match frame count " + frameCount,
          bank,
          offset
        );
      }
      var payloadEnd = dataAddr + encodedBytes;
      if (payloadEnd > ROM_SIZE) {
        return fail("Entry " + i + " payload exceeds the 16 MB ROM", bank, offset);
      }
      if (payloadEnd > romImage.length) {
        return fail("Entry " + i + " payload exceeds the ROM image", bank, offset);
      }

      entries.push({
        id: i,
        dataAddr: dataAddr,
        encodedBytes: encodedBytes,
        frameCount: frameCount,
        sampleRate: sampleRate,
        codec: codec,
        flags: flags,
        loop: (flags & BSMP_FLAG_LOOP) !== 0
      });
    }

    return {
      ok: true,
      error: "",
      bank: bank,
      offset: offset,
      address: address,
      entryCount: entryCount,
      entries: entries
    };
  }

  /**
   * Read one validated sample entry by zero-based ID.
   * Returns { ok: true, entry, bank, offset } or { ok: false, error }.
   */
  function readSampleEntry(romImage, bank, offset, sampleId) {
    var directory = parseSampleDirectory(romImage, bank, offset);
    if (!directory.ok) {
      return { ok: false, error: directory.error };
    }
    if (!Number.isInteger(sampleId) || sampleId < 0 || sampleId >= directory.entryCount) {
      return fail(
        "Sample ID " + sampleId + " is outside 0.." + (directory.entryCount - 1),
        bank,
        offset
      );
    }
    return {
      ok: true,
      error: "",
      bank: bank,
      offset: offset,
      entry: directory.entries[sampleId]
    };
  }

  /* ------------------------------------------------------------------ */
  /* IMA ADPCM 4-bit mono codec                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Advance one nibble from predictor (signed 16-bit PCM) and step index.
   * Shared by the encoder and decoder so both use the exact same update rule.
   */
  function advanceImaState(predictor, index, code) {
    var step = IMA_STEP_TABLE[index];
    var diff = step >> 3;
    if (code & 1) diff += step >> 2;
    if (code & 2) diff += step >> 1;
    if (code & 4) diff += step;
    var nextPredictor = predictor + ((code & 8) ? -diff : diff);
    if (nextPredictor > 32767) nextPredictor = 32767;
    else if (nextPredictor < -32768) nextPredictor = -32768;
    var nextIndex = index + IMA_INDEX_TABLE[code & 7];
    if (nextIndex > 88) nextIndex = 88;
    else if (nextIndex < 0) nextIndex = 0;
    return { predictor: nextPredictor, index: nextIndex };
  }

  function clampSampleToPcm16(sample) {
    var s = Number(sample);
    if (!Number.isFinite(s)) return 0;
    var scaled = Math.round(s * 32768);
    if (scaled > 32767) return 32767;
    if (scaled < -32768) return -32768;
    return scaled;
  }

  /**
   * Encode normalized mono samples (floats in [-1, 1]) to IMA ADPCM nibbles.
   * Low nibble is written first; an odd final frame leaves the high nibble 0.
   */
  function encodeImaAdpcm(samples) {
    if (!samples || typeof samples.length !== "number") {
      throw new TypeError("encodeImaAdpcm expects an array of samples");
    }
    var frameCount = samples.length;
    var out = new Uint8Array(Math.ceil(frameCount / 2));
    var predictor = 0;
    var index = 0;
    for (var i = 0; i < frameCount; i++) {
      var target = clampSampleToPcm16(samples[i]);
      var bestCode = 0;
      var bestPredictor = 0;
      var bestIndex = 0;
      var bestError = Infinity;
      for (var code = 0; code < 16; code++) {
        var state = advanceImaState(predictor, index, code);
        var error = Math.abs(state.predictor - target);
        if (error < bestError) {
          bestError = error;
          bestCode = code;
          bestPredictor = state.predictor;
          bestIndex = state.index;
        }
      }
      predictor = bestPredictor;
      index = bestIndex;
      if (i & 1) out[i >> 1] |= (bestCode & 0xf) << 4;
      else out[i >> 1] |= bestCode & 0xf;
    }
    return out;
  }

  /**
   * Decode IMA ADPCM payload bytes to normalized mono samples in [-1, 1].
   * frameCount defaults to bytes.length * 2.
   */
  function decodeImaAdpcm(bytes, frameCount) {
    checkByteArray(bytes, "decodeImaAdpcm");
    var frames = frameCount == null ? bytes.length * 2 : Number(frameCount);
    if (!Number.isInteger(frames) || frames < 0) {
      throw new RangeError("decodeImaAdpcm frameCount must be a non-negative integer");
    }
    if (frames > bytes.length * 2) {
      throw new RangeError("decodeImaAdpcm frameCount exceeds the encoded payload");
    }
    var out = new Float32Array(frames);
    var predictor = 0;
    var index = 0;
    for (var i = 0; i < frames; i++) {
      var byte = bytes[i >> 1] & 0xff;
      var code = (i & 1) ? (byte >>> 4) & 0xf : byte & 0xf;
      var state = advanceImaState(predictor, index, code);
      predictor = state.predictor;
      index = state.index;
      out[i] = predictor / 32768;
    }
    return out;
  }

  return {
    ROM_BANK_SIZE: ROM_BANK_SIZE,
    ROM_BANK_COUNT: ROM_BANK_COUNT,
    ROM_SIZE: ROM_SIZE,

    BSMP_MAGIC: BSMP_MAGIC,
    BSMP_VERSION: BSMP_VERSION,
    BSMP_HEADER_SIZE: BSMP_HEADER_SIZE,
    BSMP_ENTRY_SIZE: BSMP_ENTRY_SIZE,
    BSMP_MAX_ENTRIES: BSMP_MAX_ENTRIES,
    BSMP_CODEC_IMA_ADPCM: BSMP_CODEC_IMA_ADPCM,
    BSMP_CODEC_MULAW: BSMP_CODEC_MULAW,
    BSMP_FLAG_LOOP: BSMP_FLAG_LOOP,
    BSMP_MIN_SAMPLE_RATE: BSMP_MIN_SAMPLE_RATE,
    BSMP_MAX_SAMPLE_RATE: BSMP_MAX_SAMPLE_RATE,

    IMA_INDEX_TABLE: IMA_INDEX_TABLE,
    IMA_STEP_TABLE: IMA_STEP_TABLE,

    readU16LE: readU16LE,
    writeU16LE: writeU16LE,
    readU24LE: readU24LE,
    writeU24LE: writeU24LE,

    parseSampleDirectory: parseSampleDirectory,
    readSampleEntry: readSampleEntry,

    advanceImaState: advanceImaState,
    encodeImaAdpcm: encodeImaAdpcm,
    decodeImaAdpcm: decodeImaAdpcm
  };
});
