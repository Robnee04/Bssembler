// Binary/text encoders: 8bpp texture blocks, geometry payloads, BSROM, collision/spawn packages.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { align2 } from './util.mjs';
import {
  COLLISION_MAGIC,
  COLLISION_VERSION,
  COLLISION_TRAILER,
  COLLISION_HEADER_BYTES,
  COLLISION_DIR_ENTRY_BYTES,
  COLLISION_VERTEX_BYTES,
  COLLISION_TRIANGLE_BYTES,
  SPAWN_MAGIC,
  SPAWN_VERSION,
  SPAWN_TRAILER,
  SPAWN_HEADER_BYTES,
  SPAWN_RECORD_BYTES,
  ROM_BANK_SIZE,
} from './constants.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));

function colorDistanceSq(a, b) {
  const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
}

function medianCutEntries(entries, maxColors) {
  // Deterministic median-cut over unique weighted RGB entries, identical in
  // spirit to meshEditor/core.js quantizeRgba but alpha-filtered and with
  // explicit packed-RGB tie-breaking.
  const makeBox = (list) => {
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0, count = 0;
    for (const e of list) {
      if (e.r < minR) minR = e.r; if (e.r > maxR) maxR = e.r;
      if (e.g < minG) minG = e.g; if (e.g > maxG) maxG = e.g;
      if (e.b < minB) minB = e.b; if (e.b > maxB) maxB = e.b;
      count += e.count;
    }
    const ranges = [maxR - minR, maxG - minG, maxB - minB];
    let axis = 0;
    if (ranges[1] > ranges[axis]) axis = 1;
    if (ranges[2] > ranges[axis]) axis = 2;
    return { list, count, axis, range: ranges[axis] };
  };
  const axes = ['r', 'g', 'b'];
  const boxes = [makeBox(entries)];
  while (boxes.length < maxColors) {
    let pick = -1, pickScore = -1;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.list.length < 2 || b.range <= 0) continue;
      const score = b.range * Math.sqrt(b.count);
      if (score > pickScore) { pickScore = score; pick = i; }
    }
    if (pick < 0) break;
    const box = boxes[pick];
    const ch = axes[box.axis];
    const sorted = box.list.slice().sort((a, b) => {
      const d = a[ch] - b[ch];
      return d !== 0 ? d : a.packed - b.packed;
    });
    const half = box.count / 2;
    let acc = 0;
    let split = 1;
    for (let i = 0; i < sorted.length - 1; i++) {
      acc += sorted[i].count;
      split = i + 1;
      if (acc >= half) break;
    }
    if (split <= 0) split = 1;
    if (split >= sorted.length) split = sorted.length - 1;
    boxes.splice(pick, 1, makeBox(sorted.slice(0, split)), makeBox(sorted.slice(split)));
  }
  const palette = [];
  for (const box of boxes) {
    let r = 0, g = 0, b = 0, n = 0;
    for (const e of box.list) {
      r += e.r * e.count;
      g += e.g * e.count;
      b += e.b * e.count;
      n += e.count;
    }
    palette.push([Math.round(r / n), Math.round(g / n), Math.round(b / n)]);
  }
  palette.sort((a, b) => ((a[0] << 16) | (a[1] << 8) | a[2]) - ((b[0] << 16) | (b[1] << 8) | b[2]));
  return palette;
}

function packTexture8bpp(width, height, rgba, options = {}) {
  const total = width * height;
  let transparentPixels = 0;
  let semiTransparentPixels = 0;
  const opaqueColors = new Map();
  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a === 255) {
      const key = (r << 16) | (g << 8) | b;
      opaqueColors.set(key, (opaqueColors.get(key) || 0) + 1);
    } else {
      if (a === 0) transparentPixels++;
      else semiTransparentPixels++;
    }
  }
  const hasTransparent = transparentPixels > 0;
  const capacity = hasTransparent ? 255 : 256;
  const keyIndex = 255;
  const entries = [...opaqueColors.entries()].map(([packed, count]) => ({
    packed,
    r: (packed >> 16) & 255,
    g: (packed >> 8) & 255,
    b: packed & 255,
    count,
  })).sort((a, b) => a.packed - b.packed);

  let palette;
  let exact = false;
  let lookup = null;
  if (entries.length <= capacity) {
    exact = true;
    palette = entries.map((e) => [e.r, e.g, e.b]);
    lookup = new Map(entries.map((e, i) => [e.packed, i]));
  } else {
    palette = medianCutEntries(entries, capacity);
  }
  while (palette.length < 256) palette.push([0, 0, 0]);
  if (hasTransparent) palette[keyIndex] = [0, 0, 0];

  const pixels = new Uint8Array(total);
  let quantizedPixels = 0;
  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) {
      // Color-key is binary: transparent texels (including gradient IA texels)
      // use the reserved key index. Included RGBA16 textures are strictly
      // binary, so semiTransparentPixels is zero here in practice.
      pixels[i] = keyIndex;
      continue;
    }
    if (lookup) {
      pixels[i] = lookup.get((r << 16) | (g << 8) | b);
    } else {
      let best = 0, bestD = Infinity;
      for (let j = 0; j < capacity; j++) {
        const p = palette[j];
        const d = colorDistanceSq([r, g, b], p);
        if (d < bestD) { bestD = d; best = j; }
      }
      pixels[i] = best;
      quantizedPixels++;
    }
  }

  const block = AssetCore.buildTexpolyBlock({
    width, height, bpp: 8,
    pixels, palette,
    transparentIndex: hasTransparent ? keyIndex : undefined,
  });
  return {
    bytes: block.bytes,
    meta: block.meta,
    stats: {
      width,
      height,
      transparentPixels,
      semiTransparentPixels,
      opaqueColors: entries.length,
      paletteCapacity: capacity,
      exact,
      quantizedPixels: exact ? 0 : total,
      colorKey: hasTransparent ? keyIndex : null,
    },
  };
}


function buildCollisionPackage(datasets) {
  const count = datasets.length;
  if (count <= 0 || count > 0xffff) throw new Error('Invalid collision dataset count ' + count);
  const dataStart = COLLISION_HEADER_BYTES + count * COLLISION_DIR_ENTRY_BYTES;
  const entries = [];
  let cursor = dataStart;
  for (let i = 0; i < count; i++) {
    const ds = datasets[i];
    if (ds.id !== i) throw new Error(`Collision dataset ${i} has id ${ds.id}`);
    const vertexOffset = cursor;
    cursor = align2(cursor + ds.vertices.length * COLLISION_VERTEX_BYTES);
    const triangleOffset = cursor;
    cursor = align2(cursor + ds.triangles.length * COLLISION_TRIANGLE_BYTES);
    if (vertexOffset > 0xffff || triangleOffset > 0xffff ||
        ds.vertices.length > 0xffff || ds.triangles.length > 0xffff) {
      throw new Error(`Collision package offsets/counts exceed u16 for dataset ${ds.name}`);
    }
    entries.push({
      id: ds.id,
      name: ds.name,
      vertexOffset,
      vertexCount: ds.vertices.length,
      triangleOffset,
      triangleCount: ds.triangles.length,
      flags: ds.flags & 0xffff,
    });
  }
  const totalBytes = cursor + COLLISION_TRAILER.length;
  if (totalBytes > 0xffff) throw new Error(`Collision package ${totalBytes} exceeds u16 offsets`);
  const buf = Buffer.alloc(totalBytes);
  buf.write(COLLISION_MAGIC, 0, 'ascii');
  buf.writeUInt8(COLLISION_VERSION, 4);
  buf.writeUInt8(count, 5);
  buf.writeUInt16LE(0, 6);
  for (let i = 0; i < count; i++) {
    const e = entries[i];
    const off = COLLISION_HEADER_BYTES + i * COLLISION_DIR_ENTRY_BYTES;
    buf.writeUInt16LE(e.id, off + 0);
    buf.writeUInt16LE(e.vertexOffset, off + 2);
    buf.writeUInt16LE(e.vertexCount, off + 4);
    buf.writeUInt16LE(e.triangleOffset, off + 6);
    buf.writeUInt16LE(e.triangleCount, off + 8);
    buf.writeUInt16LE(e.flags, off + 10);
    buf.writeUInt32LE(0, off + 12);
  }
  for (let i = 0; i < count; i++) {
    const ds = datasets[i];
    const e = entries[i];
    let p = e.vertexOffset;
    for (const v of ds.vertices) {
      for (const [axis, value] of [['x', v.x], ['y', v.y], ['z', v.z]]) {
        if (!Number.isInteger(value) || value < -32768 || value > 32767) {
          throw new Error(`Collision vertex ${axis}=${value} out of i16 range in dataset ${ds.name}`);
        }
      }
      buf.writeInt16LE(v.x, p); p += 2;
      buf.writeInt16LE(v.y, p); p += 2;
      buf.writeInt16LE(v.z, p); p += 2;
    }
    p = e.triangleOffset;
    for (const t of ds.triangles) {
      for (const idx of [t.v0, t.v1, t.v2]) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= ds.vertices.length || idx > 0xffff) {
          throw new Error(`Collision triangle index ${idx} out of range in dataset ${ds.name}`);
        }
      }
      if (!Number.isInteger(t.type) || t.type < 0 || t.type > 0xff ||
          !Number.isInteger(t.flags) || t.flags < 0 || t.flags > 0xff) {
        throw new Error(`Collision triangle type/flags out of byte range in dataset ${ds.name}`);
      }
      buf.writeUInt16LE(t.v0, p); p += 2;
      buf.writeUInt16LE(t.v1, p); p += 2;
      buf.writeUInt16LE(t.v2, p); p += 2;
      buf.writeUInt8(t.type & 0xff, p); p += 1;
      buf.writeUInt8(t.flags & 0xff, p); p += 1;
    }
  }
  buf.write(COLLISION_TRAILER, totalBytes - COLLISION_TRAILER.length, 'ascii');
  return { bytes: buf, directory: entries, dataStart, totalBytes };
}

function decodeCollisionPackage(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < COLLISION_HEADER_BYTES + COLLISION_TRAILER.length) {
    throw new Error('Collision package too short: ' + buf.length);
  }
  const magic = buf.toString('ascii', 0, 4);
  if (magic !== COLLISION_MAGIC) throw new Error('Invalid collision package magic: ' + magic);
  const version = buf.readUInt8(4);
  if (version !== COLLISION_VERSION) throw new Error('Unsupported collision package version: ' + version);
  const datasetCount = buf.readUInt8(5);
  const reserved = buf.readUInt16LE(6);
  if (reserved !== 0) throw new Error('Collision package header reserved field not zero');
  const trailer = buf.toString('ascii', buf.length - 4, buf.length);
  if (trailer !== COLLISION_TRAILER) throw new Error('Invalid collision package trailer: ' + trailer);
  const dataStart = COLLISION_HEADER_BYTES + datasetCount * COLLISION_DIR_ENTRY_BYTES;
  if (dataStart > buf.length - 4) throw new Error('Collision package directory overruns file');
  const dataEnd = buf.length - COLLISION_TRAILER.length;
  const datasets = [];
  const ranges = [];
  for (let i = 0; i < datasetCount; i++) {
    const off = COLLISION_HEADER_BYTES + i * COLLISION_DIR_ENTRY_BYTES;
    const id = buf.readUInt16LE(off + 0);
    const vertexOffset = buf.readUInt16LE(off + 2);
    const vertexCount = buf.readUInt16LE(off + 4);
    const triangleOffset = buf.readUInt16LE(off + 6);
    const triangleCount = buf.readUInt16LE(off + 8);
    const flags = buf.readUInt16LE(off + 10);
    const dirReserved = buf.readUInt32LE(off + 12);
    if (dirReserved !== 0) throw new Error(`Collision dataset ${i} directory reserved field not zero`);
    const vertexEnd = vertexOffset + vertexCount * COLLISION_VERTEX_BYTES;
    const triangleEnd = triangleOffset + triangleCount * COLLISION_TRIANGLE_BYTES;
    if (vertexOffset < dataStart || vertexEnd > dataEnd) {
      throw new Error(`Collision dataset ${i} vertex table out of bounds`);
    }
    if (triangleOffset < dataStart || triangleEnd > dataEnd) {
      throw new Error(`Collision dataset ${i} triangle table out of bounds`);
    }
    ranges.push([vertexOffset, vertexEnd, `dataset ${i} vertices`]);
    ranges.push([triangleOffset, triangleEnd, `dataset ${i} triangles`]);
    const vertices = [];
    for (let v = 0, p = vertexOffset; v < vertexCount; v++, p += COLLISION_VERTEX_BYTES) {
      vertices.push([
        buf.readInt16LE(p),
        buf.readInt16LE(p + 2),
        buf.readInt16LE(p + 4),
      ]);
    }
    const triangles = [];
    for (let t = 0, p = triangleOffset; t < triangleCount; t++, p += COLLISION_TRIANGLE_BYTES) {
      const tri = {
        v0: buf.readUInt16LE(p),
        v1: buf.readUInt16LE(p + 2),
        v2: buf.readUInt16LE(p + 4),
        type: buf.readUInt8(p + 6),
        flags: buf.readUInt8(p + 7),
      };
      for (const idx of [tri.v0, tri.v1, tri.v2]) {
        if (idx >= vertexCount) throw new Error(`Collision dataset ${i} triangle index ${idx} out of range`);
      }
      triangles.push(tri);
    }
    datasets.push({
      id, flags, vertexOffset, vertexCount, triangleOffset, triangleCount,
      vertices, triangles,
    });
  }
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i][0] < ranges[i - 1][1]) {
      throw new Error(`Collision package blocks overlap: ${ranges[i - 1][2]} and ${ranges[i][2]}`);
    }
  }
  return { magic, version, datasetCount, reserved, trailer, dataStart, totalBytes: buf.length, datasets };
}

function buildSpawnPackage(records) {
  if (!Array.isArray(records) || records.length === 0) throw new Error('Spawn package needs at least one record');
  if (records.length > 0xffff) throw new Error('Spawn record count exceeds u16');
  const headerBytes = SPAWN_HEADER_BYTES;
  const totalBytes = headerBytes + records.length * SPAWN_RECORD_BYTES + SPAWN_TRAILER.length;
  if (totalBytes > 0xffff) throw new Error('Spawn package exceeds u16 length');
  const buf = Buffer.alloc(totalBytes);
  buf.write(SPAWN_MAGIC, 0, 'ascii');
  buf.writeUInt8(SPAWN_VERSION, 4);
  buf.writeUInt8(0, 5);
  buf.writeUInt16LE(records.length, 6);
  let p = headerBytes;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    for (const [field, value, min, max] of [
      ['type', r.typeId, 0, 0xff],
      ['yaw', r.yawByte, 0, 0xff],
      ['act', r.actMask, 0, 0xff],
      ['param', r.param, 0, 0xff],
    ]) {
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`Spawn record ${i} ${field}=${value} out of byte range`);
      }
      buf.writeUInt8(value, p++);
    }
    for (let a = 0; a < 3; a++) {
      const value = r.positionRawQ88[a];
      if (!Number.isInteger(value) || value < -32768 || value > 32767) {
        throw new Error(`Spawn record ${i} axis ${a}=${value} out of i16 range`);
      }
      buf.writeInt16LE(value, p);
      p += 2;
    }
  }
  buf.write(SPAWN_TRAILER, totalBytes - SPAWN_TRAILER.length, 'ascii');
  return {
    bytes: buf,
    headerBytes,
    recordBytes: SPAWN_RECORD_BYTES,
    recordCount: records.length,
    totalBytes,
  };
}

function decodeSpawnPackage(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < SPAWN_HEADER_BYTES + SPAWN_TRAILER.length) {
    throw new Error('Spawn package too short: ' + buf.length);
  }
  const magic = buf.toString('ascii', 0, 4);
  if (magic !== SPAWN_MAGIC) throw new Error('Invalid spawn package magic: ' + magic);
  const version = buf.readUInt8(4);
  if (version !== SPAWN_VERSION) throw new Error('Unsupported spawn package version: ' + version);
  const reserved = buf.readUInt8(5);
  if (reserved !== 0) throw new Error('Spawn package header reserved field not zero');
  const recordCount = buf.readUInt16LE(6);
  const trailer = buf.toString('ascii', buf.length - 4, buf.length);
  if (trailer !== SPAWN_TRAILER) throw new Error('Invalid spawn package trailer: ' + trailer);
  const expectedBytes = SPAWN_HEADER_BYTES + recordCount * SPAWN_RECORD_BYTES + SPAWN_TRAILER.length;
  if (buf.length !== expectedBytes) {
    throw new Error(`Spawn package length ${buf.length} != expected ${expectedBytes}`);
  }
  const records = [];
  let p = SPAWN_HEADER_BYTES;
  for (let i = 0; i < recordCount; i++) {
    const type = buf.readUInt8(p);
    const yaw = buf.readUInt8(p + 1);
    const act = buf.readUInt8(p + 2);
    const param = buf.readUInt8(p + 3);
    const x = buf.readInt16LE(p + 4);
    const y = buf.readInt16LE(p + 6);
    const z = buf.readInt16LE(p + 8);
    records.push({ type, yaw, act, param, x, y, z });
    p += SPAWN_RECORD_BYTES;
  }
  if (p !== buf.length - SPAWN_TRAILER.length) throw new Error('Spawn record table does not reach trailer');
  return { magic, version, reserved, recordCount, totalBytes: buf.length, trailer, records };
}

function writeBsrom(banks, options = {}) {
  const comment = options.comment ?? 'Bssembler banked ROM image';
  const lines = ['BSROM 1', '; ' + comment];
  const sorted = [...banks.keys()].sort((a, b) => a - b);
  for (const bank of sorted) {
    const bytes = banks.get(bank);
    if (!bytes || bytes.length === 0) continue;
    if (bank < 0 || bank > 255) throw new Error('Invalid bank ' + bank);
    if (bytes.length > ROM_BANK_SIZE) throw new Error('Bank ' + bank + ' exceeds 65536 bytes');
    // Trim trailing zero bytes, matching Bssembler exportRomText().
    let last = bytes.length - 1;
    while (last >= 0 && bytes[last] === 0) last--;
    const len = last + 1;
    lines.push(`BANK ${bank} ${len}`);
    const b64 = Buffer.from(bytes.subarray(0, len)).toString('base64');
    for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\n') + '\n';
}

export {
  packTexture8bpp,
  buildCollisionPackage,
  decodeCollisionPackage,
  buildSpawnPackage,
  decodeSpawnPackage,
  writeBsrom,
};
