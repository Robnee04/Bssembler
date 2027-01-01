// Dependency-free RGBA8 PNG encoder (and a tiny strict parser for tests).
//
// Only Node built-ins (node:zlib) are used. Output is deterministic: PNG
// signature, IHDR, a single IDAT (zlib deflate, filter type 0 per scanline)
// and IEND. All chunks carry CRC-32 (IEEE 802.3 polynomial 0xEDB88320) over
// the chunk type + data. zlib itself covers the Adler-32 checksum of the
// uncompressed stream.
//
// Writing and parsing are intentionally narrow: bit depth 8, color type 6
// (RGBA), non-interlaced. That is all the Punch-Out extraction tooling needs.

import fs from 'node:fs';
import zlib from 'node:zlib';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const PNG_COLOR_TYPE_RGBA = 6;
export const PNG_BIT_DEPTH_8 = 8;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

/** CRC-32 as used by PNG chunks (over type bytes + data bytes). */
export function crc32(buffer, seed = 0) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('crc32 expects a Buffer');
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'latin1');
  if (typeBytes.length !== 4) throw new Error(`PNG chunk type must be 4 ASCII bytes, got "${type}"`);
  if (!Buffer.isBuffer(data)) throw new TypeError(`PNG chunk "${type}" data must be a Buffer`);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function validateDimension(name, value) {
  if (!Number.isInteger(value) || value < 1 || value > 0x7fffffff) {
    throw new RangeError(`PNG ${name} must be a positive 31-bit integer, got ${value}`);
  }
}

/**
 * Encode an RGBA8 image (row-major, 4 bytes per pixel) as a PNG Buffer.
 * Non-interlaced, bit depth 8, color type 6 (RGBA). Deterministic.
 */
export function encodePngRgba(width, height, rgbaBuffer) {
  validateDimension('width', width);
  validateDimension('height', height);
  if (!Buffer.isBuffer(rgbaBuffer) && !(rgbaBuffer instanceof Uint8Array)) {
    throw new TypeError('encodePngRgba expects an RGBA pixel buffer');
  }
  const expected = width * height * 4;
  if (rgbaBuffer.length !== expected) {
    throw new RangeError(`RGBA buffer length ${rgbaBuffer.length} != width*height*4 (${expected})`);
  }
  const pixels = Buffer.isBuffer(rgbaBuffer) ? rgbaBuffer : Buffer.from(rgbaBuffer);

  // Raw PNG scanlines: one filter byte (0 = None) followed by row RGBA bytes.
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0;
    pixels.copy(raw, dst + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = PNG_BIT_DEPTH_8;
  ihdr[9] = PNG_COLOR_TYPE_RGBA;
  ihdr[10] = 0; // compression method: deflate
  ihdr[11] = 0; // filter method: adaptive
  ihdr[12] = 0; // interlace method: none

  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Encode and write an RGBA8 PNG to disk. */
export function writePng(filePath, width, height, rgbaBuffer) {
  const png = encodePngRgba(width, height, rgbaBuffer);
  fs.writeFileSync(filePath, png);
  return png;
}

/**
 * Strict minimal PNG parser used by tests. Verifies the signature, chunk
 * framing, every chunk CRC-32, IHDR length/fields, presence of IDAT and IEND,
 * and rejects trailing bytes. Returns chunk metadata plus concatenated IDAT.
 */
export function parsePng(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    if (buffer instanceof Uint8Array) buffer = Buffer.from(buffer);
    else throw new TypeError('parsePng expects a Buffer or Uint8Array');
  }
  if (buffer.length < PNG_SIGNATURE.length + 12) {
    throw new Error(`PNG too short: ${buffer.length} bytes`);
  }
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error('Bad PNG signature');
  }
  let offset = PNG_SIGNATURE.length;
  let ihdr = null;
  let sawIend = false;
  const chunks = [];
  const idatParts = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buffer.length) {
      throw new Error(`Truncated PNG chunk "${type}" at offset ${offset}`);
    }
    const storedCrc = buffer.readUInt32BE(dataEnd);
    const computedCrc = crc32(buffer.subarray(offset + 4, dataEnd));
    if (storedCrc !== computedCrc) {
      throw new Error(
        `PNG chunk "${type}" CRC mismatch: stored 0x${storedCrc.toString(16).padStart(8, '0')}, computed 0x${computedCrc.toString(16).padStart(8, '0')}`
      );
    }
    const data = buffer.subarray(dataStart, dataEnd);
    if (chunks.length === 0 && type !== 'IHDR') {
      throw new Error(`First PNG chunk must be IHDR, got "${type}"`);
    }
    if (type === 'IHDR') {
      if (ihdr) throw new Error('Duplicate IHDR chunk');
      if (length !== 13) throw new Error(`IHDR length must be 13, got ${length}`);
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data));
    } else if (type === 'IEND') {
      if (length !== 0) throw new Error(`IEND length must be 0, got ${length}`);
      sawIend = true;
    }
    chunks.push({ type, length, crc: storedCrc });
    offset = crcEnd;
    if (sawIend) break;
  }
  if (!ihdr) throw new Error('PNG missing IHDR chunk');
  if (!idatParts.length) throw new Error('PNG missing IDAT chunk');
  if (!sawIend) throw new Error('PNG missing IEND chunk');
  if (offset !== buffer.length) {
    throw new Error(`Trailing bytes after IEND: ${buffer.length - offset}`);
  }
  return {
    signature: PNG_SIGNATURE,
    width: ihdr.width,
    height: ihdr.height,
    bitDepth: ihdr.bitDepth,
    colorType: ihdr.colorType,
    compression: ihdr.compression,
    filter: ihdr.filter,
    interlace: ihdr.interlace,
    chunks,
    idat: Buffer.concat(idatParts),
  };
}

/**
 * Parse + inflate + unfilter an RGBA8 non-interlaced PNG (filter method 0
 * scanlines only, which is what encodePngRgba emits). Returns a Buffer copy.
 */
export function decodePngRgba(buffer) {
  const parsed = parsePng(buffer);
  if (parsed.bitDepth !== 8 || parsed.colorType !== PNG_COLOR_TYPE_RGBA) {
    throw new Error(`Unsupported PNG format: bit depth ${parsed.bitDepth}, color type ${parsed.colorType}`);
  }
  if (parsed.compression !== 0 || parsed.filter !== 0 || parsed.interlace !== 0) {
    throw new Error('Unsupported PNG compression/filter/interlace method');
  }
  const { width, height } = parsed;
  const stride = width * 4;
  const raw = zlib.inflateSync(parsed.idat);
  const expected = height * (stride + 1);
  if (raw.length !== expected) {
    throw new Error(`Inflated PNG data length ${raw.length} != expected ${expected}`);
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1);
    if (raw[src] !== 0) {
      throw new Error(`Unsupported PNG scanline filter ${raw[src]} on row ${y}`);
    }
    raw.copy(rgba, y * stride, src + 1, src + 1 + stride);
  }
  return { width, height, rgba };
}

export default {
  PNG_SIGNATURE,
  crc32,
  encodePngRgba,
  writePng,
  parsePng,
  decodePngRgba,
};
