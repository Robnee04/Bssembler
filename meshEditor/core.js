// Pure mesh model helpers for the Mesh Builder: primitives, editing tools,
// validation, binary encoding and OBJ / .bsmesh import-export.
//
// Conventions (matching emulator.js):
//  - Vertex coordinates are stored as raw signed 16-bit Q8.8 integers
//    (256 = 1 world unit, range -32768..32767).
//  - A triangle (a, b, c) is front-facing when viewed from its outside with
//    its outward normal (c - a) x (b - a) pointing outward.
//  - Colors are "#rrggbb" strings.

export const VERT_BYTES = 6;
export const TRI_BYTES = 9;
export const UV_BYTES = 12;
export const MAX_COORD = 32767;
export const MIN_COORD = -32768;
export const PROJECT_VERSION = 2;
export const TEXTURE_MIN_SIZE = 2;
export const TEXTURE_MAX_SIZE = 256;
export const MAX_UV = 65535;

export const MAX_MESH_SLOTS = 32;
export const TEXTURE_SIZES = [2, 4, 8, 16, 32, 64, 128, 256];
export const TEXTURE_BPPS = [1, 2, 4, 8];
export const DEFAULT_TEXTURE_PALETTE = [
  "#000000", "#626262", "#898989", "#adadad",
  "#ffffff", "#9f4e44", "#cb7e75", "#6d5412",
  "#a1683c", "#c9d487", "#9ae29b", "#5cab5e",
  "#6abfc6", "#887ecb", "#50459b", "#a057a3",
];

export const DEFAULT_COLORS = [
  "#ff783c", "#3cb4ff", "#78ff78", "#a078ff",
  "#ffdc50", "#ff50a0", "#50ffe0", "#ffb060",
];

export function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

export function worldToRaw(w) {
  if (!Number.isFinite(w)) return 0;
  return clamp(Math.round(w * 256), MIN_COORD, MAX_COORD);
}

export function rawToWorld(r) {
  return r / 256;
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  const n = m ? parseInt(m[1], 16) : 0xffffff;
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function normalizeHex(hex, fallback = "#ffffff") {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  if (!m) return fallback;
  return "#" + m[1].toLowerCase();
}

export function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function isValidTextureSize(n) {
  return isPowerOfTwo(n) && n >= TEXTURE_MIN_SIZE && n <= TEXTURE_MAX_SIZE;
}

export function nearestPowerOfTwo(n) {
  const v = Math.max(TEXTURE_MIN_SIZE, Math.min(TEXTURE_MAX_SIZE, Math.round(Number(n) || TEXTURE_MIN_SIZE)));
  let best = TEXTURE_MIN_SIZE, bestD = Infinity;
  for (const s of TEXTURE_SIZES) {
    const d = Math.abs(Math.log2(s) - Math.log2(v));
    if (d < bestD) { bestD = d; best = s; }
  }
  return best;
}

// --------------------------------------------------------- base64 (pure JS)

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) t[B64_ALPHABET.charCodeAt(i)] = i;
  return t;
})();

export function bytesToBase64(bytes) {
  const src = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
  let out = "";
  for (let i = 0; i < src.length; i += 3) {
    const b0 = src[i];
    const has1 = i + 1 < src.length, has2 = i + 2 < src.length;
    const b1 = has1 ? src[i + 1] : 0, b2 = has2 ? src[i + 2] : 0;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += has1 ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += has2 ? B64_ALPHABET[b2 & 63] : "=";
  }
  return out;
}

export function base64ToBytes(text) {
  const s = String(text == null ? "" : text).replace(/\s+/g, "");
  if (!s) return new Uint8Array(0);
  if (s.length % 4 !== 0) return new Uint8Array(0);
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const c0 = s.charCodeAt(i), c1 = s.charCodeAt(i + 1), c2 = s.charCodeAt(i + 2), c3 = s.charCodeAt(i + 3);
    const p2 = c2 === 61, p3 = c3 === 61;
    const v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
    const v2 = p2 ? 0 : (c2 < 128 ? B64_LOOKUP[c2] : -1);
    const v3 = p3 ? 0 : (c3 < 128 ? B64_LOOKUP[c3] : -1);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return new Uint8Array(0);
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out.push((triple >> 16) & 255);
    if (!p2) out.push((triple >> 8) & 255);
    if (!p3) out.push(triple & 255);
  }
  return Uint8Array.from(out);
}

// ----------------------------------------------------------- texture model

export function paletteColorCount(bpp) {
  return 1 << bpp;
}

export function normalizePalette(values, bpp) {
  const colors = paletteColorCount(bpp);
  const out = [];
  for (let i = 0; i < colors; i++) out.push(normalizeHex(Array.isArray(values) ? values[i] : null, "#000000"));
  return out;
}

export function resamplePixelsNearest(pixels, srcW, srcH, dstW, dstH) {
  const out = new Uint8Array(dstW * dstH);
  if (!srcW || !srcH || !pixels || !pixels.length) return out;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.max(0, Math.floor((y + 0.5) * srcH / dstH)));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.max(0, Math.floor((x + 0.5) * srcW / dstW)));
      out[y * dstW + x] = pixels[sy * srcW + sx] || 0;
    }
  }
  return out;
}

export function makeBlankTexture(overrides = {}) {
  const width = isValidTextureSize(Number(overrides.width)) ? Number(overrides.width) : 16;
  const height = isValidTextureSize(Number(overrides.height)) ? Number(overrides.height) : 16;
  const bpp = TEXTURE_BPPS.includes(Number(overrides.bpp)) ? Number(overrides.bpp) : 4;
  const colors = paletteColorCount(bpp);
  const palette = normalizePalette(overrides.palette || DEFAULT_TEXTURE_PALETTE, bpp);
  const pixels = new Uint8Array(width * height);
  const a = Math.min(4, colors - 1), b = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixels[y * width + x] = ((Math.floor(x / 2) + Math.floor(y / 2)) & 1) ? a : b;
    }
  }
  return normalizeTexture({
    id: overrides.id, name: overrides.name || "texture",
    width, height, bpp, palette, pixels,
    transparentIndex: overrides.transparentIndex,
    bank: overrides.bank == null ? 0 : overrides.bank,
    offset: overrides.offset == null ? 0 : overrides.offset,
  });
}

export function normalizeTexture(raw, index = 0) {
  const src = raw && typeof raw === "object" ? raw : {};
  let width = Math.round(+src.width) || 16;
  let height = Math.round(+src.height) || 16;
  if (!isValidTextureSize(width)) width = nearestPowerOfTwo(width);
  if (!isValidTextureSize(height)) height = nearestPowerOfTwo(height);
  const bpp = TEXTURE_BPPS.includes(Number(src.bpp)) ? Number(src.bpp) : 4;
  const colors = paletteColorCount(bpp);
  const mask = colors - 1;
  const palette = normalizePalette(src.palette, bpp);
  let pixels;
  if (typeof src.pixels === "string") pixels = base64ToBytes(src.pixels);
  else if (src.pixels && (src.pixels instanceof Uint8Array || Array.isArray(src.pixels))) {
    pixels = src.pixels instanceof Uint8Array ? src.pixels : Uint8Array.from(src.pixels);
  } else {
    pixels = new Uint8Array(width * height);
  }
  if (pixels.length !== width * height) {
    let rawW = Math.round(+src.width) || width;
    let rawH = Math.round(+src.height) || height;
    if (!isValidTextureSize(rawW)) rawW = width;
    if (!isValidTextureSize(rawH)) rawH = height;
    if (pixels.length === rawW * rawH) pixels = resamplePixelsNearest(pixels, rawW, rawH, width, height);
    else {
      const fixed = new Uint8Array(width * height);
      fixed.set(pixels.subarray(0, Math.min(pixels.length, fixed.length)));
      pixels = fixed;
    }
  }
  for (let i = 0; i < pixels.length; i++) pixels[i] &= mask;
  const bank = clamp(Math.round(+src.bank) || 0, 0, 255);
  const offset = clamp(Math.round(+src.offset) || 0, 0, 65535);
  const id = (typeof src.id === "string" && src.id.trim()) ? src.id.trim() : "tex" + (index + 1);
  const name = String(src.name || id).slice(0, 32);
  const source = (typeof src.source === "string" && /^data:image\//.test(src.source)) ? src.source : null;
  // Color-key transparency: null = opaque, otherwise a palette index 0..colors-1.
  const rawKey = src.transparentIndex;
  let transparentIndex = null;
  if (rawKey !== null && rawKey !== undefined && rawKey !== "") {
    const k = Number(rawKey);
    if (Number.isInteger(k) && k >= 0 && k < colors) transparentIndex = k;
  }
  const tex = { id, name, width, height, bpp, palette, pixels, transparentIndex, bank, offset };
  if (source) tex.source = source;
  return tex;
}

export function serializeTexture(tex) {
  const out = {
    id: tex.id,
    name: tex.name,
    width: tex.width,
    height: tex.height,
    bpp: tex.bpp,
    palette: tex.palette.slice(),
    pixels: bytesToBase64(tex.pixels),
    transparentIndex: tex.transparentIndex == null ? null : tex.transparentIndex,
    bank: tex.bank,
    offset: tex.offset,
  };
  if (tex.source) out.source = tex.source;
  return out;
}

export function cloneTexture(tex, newId, newName) {
  return normalizeTexture({
    ...serializeTexture(tex),
    id: newId == null ? tex.id : newId,
    name: newName == null ? tex.name : newName,
  });
}

export function uniqueTextureId(textures, base = "tex") {
  const used = new Set((textures || []).map((t) => t.id));
  if (!used.has(base)) return base;
  for (let i = 2; i < 10000; i++) {
    if (!used.has(base + i)) return base + i;
  }
  return base + Date.now();
}

export function paletteRgb(tex) {
  return tex.palette.map((hex) => {
    const c = hexToRgb(hex);
    return [c.r, c.g, c.b];
  });
}

export function nearestPaletteIndex(r, g, b, paletteRgbColors) {
  let best = 0, bestD = Infinity;
  for (let i = 0; i < paletteRgbColors.length; i++) {
    const c = paletteRgbColors[i];
    const dr = r - c[0], dg = g - c[1], db = b - c[2];
    const d = dr * dr + dg * dg + db * db;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

// Replace a texture's palette with fixed colors and remap every pixel to the
// nearest new entry (used by preset palettes).
export function remapTextureToPalette(tex, paletteHex) {
  const palette = normalizePalette(paletteHex, tex.bpp);
  const paletteRgbNew = [];
  for (const hex of palette) {
    const c = hexToRgb(hex);
    paletteRgbNew.push([c.r, c.g, c.b]);
  }
  const oldRgb = paletteRgb(tex);
  const oldMask = oldRgb.length - 1;
  const pixels = new Uint8Array(tex.width * tex.height);
  for (let i = 0; i < pixels.length; i++) {
    const c = oldRgb[(tex.pixels[i] || 0) & oldMask] || [0, 0, 0];
    pixels[i] = nearestPaletteIndex(c[0], c[1], c[2], paletteRgbNew);
  }
  return normalizeTexture({ ...tex, palette, pixels });
}

// Median-cut quantization. `rgba` is width*height*4 bytes; returns palette RGB
// triples (padded to maxColors) and per-pixel palette indices.
export function quantizeRgba(rgba, width, height, maxColors) {
  const total = width * height;
  const counts = new Map();
  for (let i = 0; i < total; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let entries = [...counts.entries()].map(([key, count]) => ({
    r: (key >> 16) & 255, g: (key >> 8) & 255, b: key & 255, count,
  }));
  if (!entries.length) entries = [{ r: 0, g: 0, b: 0, count: 1 }];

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

  let boxes = [makeBox(entries)];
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
    const ch = box.axis === 0 ? "r" : box.axis === 1 ? "g" : "b";
    const sorted = box.list.slice().sort((a, b) => a[ch] - b[ch]);
    let half = box.count / 2, acc = 0, split = 1;
    for (let i = 0; i < sorted.length - 1; i++) {
      acc += sorted[i].count;
      split = i + 1;
      if (acc >= half) break;
    }
    boxes.splice(pick, 1, makeBox(sorted.slice(0, split)), makeBox(sorted.slice(split)));
  }

  const palette = [];
  for (const box of boxes) {
    let r = 0, g = 0, b = 0, n = 0;
    for (const e of box.list) { r += e.r * e.count; g += e.g * e.count; b += e.b * e.count; n += e.count; }
    palette.push([Math.round(r / n), Math.round(g / n), Math.round(b / n)]);
  }
  while (palette.length < maxColors) palette.push([0, 0, 0]);
  palette.sort((a, b) => (a[0] + a[1] * 2 + a[2] * 3) - (b[0] + b[1] * 2 + b[2] * 3));
  const pixels = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    pixels[i] = nearestPaletteIndex(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], palette);
  }
  return { palette, pixels };
}

export function textureToRgba(tex) {
  const rgba = new Uint8ClampedArray(tex.width * tex.height * 4);
  const pal = paletteRgb(tex);
  for (let i = 0; i < tex.width * tex.height; i++) {
    const c = pal[tex.pixels[i] & (pal.length - 1)] || [0, 0, 0];
    rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

export function requantizeTexture(tex, bpp, width, height) {
  const nw = width == null ? tex.width : width;
  const nh = height == null ? tex.height : height;
  const nbpp = bpp == null ? tex.bpp : bpp;
  let rgba = textureToRgba(tex);
  if (nw !== tex.width || nh !== tex.height) {
    const tmp = resamplePixelsNearest(tex.pixels, tex.width, tex.height, nw, nh);
    const pal = paletteRgb(tex);
    const resized = new Uint8ClampedArray(nw * nh * 4);
    for (let i = 0; i < nw * nh; i++) {
      const c = pal[tmp[i] & (pal.length - 1)] || [0, 0, 0];
      resized[i * 4] = c[0]; resized[i * 4 + 1] = c[1]; resized[i * 4 + 2] = c[2]; resized[i * 4 + 3] = 255;
    }
    rgba = resized;
  }
  const colors = paletteColorCount(nbpp);
  const q = quantizeRgba(rgba, nw, nh, colors);
  const oldKey = tex.transparentIndex;
  return normalizeTexture({
    ...tex,
    width: nw, height: nh, bpp: nbpp,
    palette: q.palette.map((c) => "#" + c.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("")),
    pixels: q.pixels,
    transparentIndex: oldKey != null && oldKey < colors ? oldKey : null,
  });
}

export function textureFromRgba(rgba, width, height, bpp, overrides = {}) {
  const colors = paletteColorCount(bpp);
  const q = quantizeRgba(rgba, width, height, colors);
  return normalizeTexture({
    id: overrides.id,
    name: overrides.name || "texture",
    width, height, bpp,
    palette: q.palette.map((c) => "#" + c.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("")),
    pixels: q.pixels,
    transparentIndex: overrides.transparentIndex,
    bank: overrides.bank == null ? 0 : overrides.bank,
    offset: overrides.offset == null ? 0 : overrides.offset,
  });
}

export function makeMesh(name = "mesh", slot = 0) {
  return {
    name,
    slot,
    verts: [],
    tris: [],
    textureId: null,
    uvs: null,
    visible: true,
    transform: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1 },
  };
}

export function cloneMesh(mesh) {
  return {
    name: mesh.name,
    slot: mesh.slot,
    verts: mesh.verts.map((v) => [v[0], v[1], v[2]]),
    tris: mesh.tris.map((t) => ({ a: t.a, b: t.b, c: t.c, color: t.color })),
    textureId: mesh.textureId || null,
    uvs: Array.isArray(mesh.uvs) ? mesh.uvs.map((u) => (Array.isArray(u) ? u.slice(0, 6) : [0, 0, 0, 0, 0, 0])) : null,
    visible: mesh.visible !== false,
    transform: { ...mesh.transform },
  };
}

export function hasUsableUVs(mesh) {
  if (!Array.isArray(mesh.uvs) || mesh.uvs.length !== mesh.tris.length) return false;
  for (const u of mesh.uvs) {
    if (!Array.isArray(u) || u.length < 6) return false;
  }
  return true;
}

function swapTriUV(mesh, index) {
  if (!Array.isArray(mesh.uvs) || !Array.isArray(mesh.uvs[index])) return;
  const u = mesh.uvs[index];
  const t = u[2]; u[2] = u[4]; u[4] = t;
  const v = u[3]; u[3] = u[5]; u[5] = v;
}

// UVs are stored as raw Q12.4 unsigned integers: 16 raw units = 1 texel.
export const UV_RAW_PER_TEXEL = 16;

export function uvRawFromTexel(texel) {
  const n = Number(texel);
  return clamp(Math.round((Number.isFinite(n) ? n : 0) * UV_RAW_PER_TEXEL), 0, MAX_UV);
}

export function uvTexelFromRaw(raw) {
  return (Number(raw) || 0) / UV_RAW_PER_TEXEL;
}

// Ensure every triangle has a 6-value raw UV entry, preserving any existing
// entries and defaulting missing ones to zeros.
export function ensureUVTable(mesh) {
  const count = mesh.tris.length;
  if (!Array.isArray(mesh.uvs) || mesh.uvs.length !== count) {
    const old = Array.isArray(mesh.uvs) ? mesh.uvs : [];
    const next = [];
    for (let i = 0; i < count; i++) {
      const u = old[i];
      if (Array.isArray(u)) {
        const e = [];
        for (let k = 0; k < 6; k++) e.push(clamp(Math.round(+u[k]) || 0, 0, MAX_UV));
        next.push(e);
      } else {
        next.push([0, 0, 0, 0, 0, 0]);
      }
    }
    mesh.uvs = next;
  }
  return mesh.uvs;
}

function uvTargetIndices(mesh, indices) {
  const count = mesh.tris.length;
  if (indices === null || indices === undefined) {
    const all = [];
    for (let i = 0; i < count; i++) all.push(i);
    return all;
  }
  const seen = new Set();
  const out = [];
  for (const raw of indices) {
    const i = Number(raw);
    if (Number.isInteger(i) && i >= 0 && i < count && !seen.has(i)) {
      seen.add(i);
      out.push(i);
    }
  }
  return out;
}

export function uvBounds(mesh, indices = null) {
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, indices);
  if (!targets.length) return null;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const i of targets) {
    const u = uvs[i];
    for (let k = 0; k < 6; k += 2) {
      if (u[k] < minU) minU = u[k];
      if (u[k] > maxU) maxU = u[k];
      if (u[k + 1] < minV) minV = u[k + 1];
      if (u[k + 1] > maxV) maxV = u[k + 1];
    }
  }
  return { minU, maxU, minV, maxV };
}

// Mirror U or V of the affected triangles in place (within their combined
// bounding box, so each selection keeps its position).
export function flipUVs(mesh, axis, indices = null) {
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, indices);
  const b = uvBounds(mesh, targets);
  if (!b) return uvs;
  const sumU = b.minU + b.maxU;
  const sumV = b.minV + b.maxV;
  for (const i of targets) {
    const u = uvs[i];
    for (let k = 0; k < 6; k += 2) {
      if (axis === "v" || axis === "V") {
        u[k + 1] = clamp(Math.round(sumV - u[k + 1]), 0, MAX_UV);
      } else {
        u[k] = clamp(Math.round(sumU - u[k]), 0, MAX_UV);
      }
    }
  }
  return uvs;
}

// Rotate UVs 90 degrees around the affected bounds centre. Negative or
// out-of-range results (possible when the bounds are not square) are shifted
// back into the u16 raw range as a block so the pattern is not distorted.
export function rotateUVs90(mesh, indices = null, clockwise = true) {
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, indices);
  const b = uvBounds(mesh, targets);
  if (!b) return uvs;
  const cx = (b.minU + b.maxU) / 2;
  const cy = (b.minV + b.maxV) / 2;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  const rotated = [];
  for (const i of targets) {
    const u = uvs[i];
    const out = [];
    for (let k = 0; k < 6; k += 2) {
      const du = u[k] - cx, dv = u[k + 1] - cy;
      const nu = clockwise ? cx - dv : cx + dv;
      const nv = clockwise ? cy + du : cy - du;
      out.push(nu, nv);
      if (nu < minU) minU = nu; if (nu > maxU) maxU = nu;
      if (nv < minV) minV = nv; if (nv > maxV) maxV = nv;
    }
    rotated.push([i, out]);
  }
  let shiftU = 0, shiftV = 0;
  if (minU < 0) shiftU = -minU;
  else if (maxU > MAX_UV) shiftU = MAX_UV - maxU;
  if (minV < 0) shiftV = -minV;
  else if (maxV > MAX_UV) shiftV = MAX_UV - maxV;
  for (const [i, out] of rotated) {
    const final = [];
    for (let k = 0; k < 6; k += 2) {
      final.push(clamp(roundRaw(out[k] + shiftU), 0, MAX_UV), clamp(roundRaw(out[k + 1] + shiftV), 0, MAX_UV));
    }
    uvs[i] = final;
  }
  return uvs;
}

function roundRaw(v) {
  return Math.round(v);
}

// Stretch the affected UVs to fill the 0..1 tile (0..width, 0..height texels).
export function fitUVs(mesh, texture, indices = null) {
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, indices);
  const b = uvBounds(mesh, targets);
  if (!b) return uvs;
  const tw = texture && texture.width ? texture.width : 16;
  const th = texture && texture.height ? texture.height : 16;
  const wRaw = tw * UV_RAW_PER_TEXEL;
  const hRaw = th * UV_RAW_PER_TEXEL;
  const spanU = b.maxU - b.minU, spanV = b.maxV - b.minV;
  for (const i of targets) {
    const u = uvs[i];
    for (let k = 0; k < 6; k += 2) {
      const nu = spanU > 0 ? ((u[k] - b.minU) / spanU) * wRaw : 0;
      const nv = spanV > 0 ? ((u[k + 1] - b.minV) / spanV) * hRaw : 0;
      u[k] = clamp(roundRaw(nu), 0, MAX_UV);
      u[k + 1] = clamp(roundRaw(nv), 0, MAX_UV);
    }
  }
  return uvs;
}

// Scale UVs around an origin (default texel 0,0) by factorU/factorV. This is
// the tile/repeat multiplier; factors > 1 make the texture repeat more.
export function scaleUVs(mesh, factorU, factorV = null, indices = null, origin = null) {
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, indices);
  const fu = Number(factorU), fv = Number(factorV == null ? factorU : factorV);
  if (!Number.isFinite(fu) || !Number.isFinite(fv) || fu <= 0 || fv <= 0) return uvs;
  const ou = origin && Number.isFinite(+origin.u) ? +origin.u : 0;
  const ov = origin && Number.isFinite(+origin.v) ? +origin.v : 0;
  for (const i of targets) {
    const u = uvs[i];
    for (let k = 0; k < 6; k += 2) {
      u[k] = clamp(roundRaw(ou + (u[k] - ou) * fu), 0, MAX_UV);
      u[k + 1] = clamp(roundRaw(ov + (u[k + 1] - ov) * fv), 0, MAX_UV);
    }
  }
  return uvs;
}

export function offsetUVs(mesh, offsetUTexels = 0, offsetVTexels = 0, indices = null) {
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, indices);
  const du = Math.round((Number(offsetUTexels) || 0) * UV_RAW_PER_TEXEL);
  const dv = Math.round((Number(offsetVTexels) || 0) * UV_RAW_PER_TEXEL);
  for (const i of targets) {
    const u = uvs[i];
    for (let k = 0; k < 6; k += 2) {
      u[k] = clamp(u[k] + du, 0, MAX_UV);
      u[k + 1] = clamp(u[k + 1] + dv, 0, MAX_UV);
    }
  }
  return uvs;
}

export function snapUVs(mesh, indices = null, stepRaw = UV_RAW_PER_TEXEL) {
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, indices);
  const step = Number.isFinite(+stepRaw) && +stepRaw > 0 ? +stepRaw : UV_RAW_PER_TEXEL;
  for (const i of targets) {
    const u = uvs[i];
    for (let k = 0; k < 6; k++) u[k] = clamp(roundRaw(u[k] / step) * step, 0, MAX_UV);
  }
  return uvs;
}

export const UV_PROJECTION_MODES = ["box", "x", "y", "z", "cylindrical", "spherical"];

// Project UVs for the whole mesh (indices === null) or selected triangles.
// `tilesPerUnit` is texture repeats per world unit; offsetU/offsetV are in
// texels. Box/planar modes use bounding-box-relative world coordinates, while
// cylindrical/spherical wrap around the Y axis through the mesh bbox centre.
export function projectUVs(mesh, texture, mode = "box", opts = {}) {
  const projMode = UV_PROJECTION_MODES.includes(mode) ? mode : "box";
  const tw = texture && texture.width ? texture.width : 16;
  const th = texture && texture.height ? texture.height : 16;
  let tiles = Number(opts.tilesPerUnit);
  if (!Number.isFinite(tiles) || tiles <= 0) tiles = 1;
  const offU = Number.isFinite(+opts.offsetU) ? +opts.offsetU : 0;
  const offV = Number.isFinite(+opts.offsetV) ? +opts.offsetV : 0;
  const uvs = ensureUVTable(mesh);
  const targets = uvTargetIndices(mesh, opts.indices === undefined ? null : opts.indices);
  const verts = mesh.verts;
  if (!verts.length) { mesh.uvs = []; return mesh.uvs; }
  if (!targets.length) return uvs;

  // Bounds come from the whole mesh for whole-mesh projections (preserving the
  // Stage 2 box projection) and from the referenced vertices when a subset is
  // selected, so per-face projections still cover a useful texture range.
  const boundsSet = new Set();
  if (opts.indices === undefined || opts.indices === null) {
    for (let i = 0; i < verts.length; i++) boundsSet.add(i);
  } else {
    for (const ti of targets) {
      const t = mesh.tris[ti];
      if (!t) continue;
      boundsSet.add(t.a); boundsSet.add(t.b); boundsSet.add(t.c);
    }
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const vi of boundsSet) {
    const v = verts[vi];
    if (!v) continue;
    const x = v[0] / 256, y = v[1] / 256, z = v[2] / 256;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) { minX = maxX = minY = maxY = minZ = maxZ = 0; }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  let radius = 0;
  if (projMode === "cylindrical" || projMode === "spherical") {
    for (const vi of boundsSet) {
      const v = verts[vi];
      if (!v) continue;
      const r = Math.hypot(v[0] / 256 - cx, v[2] / 256 - cz);
      if (r > radius) radius = r;
    }
  }
  const raw = (texel) => clamp(roundRaw(texel * UV_RAW_PER_TEXEL), 0, MAX_UV);
  const wrapAngle = (a) => (a < 0 ? a + Math.PI * 2 : a);

  for (const ti of targets) {
    const tri = mesh.tris[ti];
    if (!tri) { uvs[ti] = [0, 0, 0, 0, 0, 0]; continue; }
    const a = verts[tri.a], b = verts[tri.b], c = verts[tri.c];
    if (!a || !b || !c) { uvs[ti] = [0, 0, 0, 0, 0, 0]; continue; }
    const corners = [a, b, c];
    if (projMode === "box" || projMode === "x" || projMode === "y" || projMode === "z") {
      const info = triNormalAndCentroid(mesh, tri);
      if (!info && projMode === "box") { uvs[ti] = [0, 0, 0, 0, 0, 0]; continue; }
      const ax = info ? Math.abs(info.nx) : 0, ay = info ? Math.abs(info.ny) : 0, az = info ? Math.abs(info.nz) : 1;
      let faceAxis = projMode;
      if (projMode === "box") {
        if (ax >= ay && ax >= az) faceAxis = "x";
        else if (ay >= ax && ay >= az) faceAxis = "y";
        else faceAxis = "z";
      }
      const arr = [];
      for (const v of corners) {
        const wx = v[0] / 256, wy = v[1] / 256, wz = v[2] / 256;
        let u, vv;
        if (faceAxis === "x") {
          // ±X faces: U along Z, V down Y.
          u = (projMode === "box" && info && info.nx < 0) ? (maxZ - wz) : (wz - minZ);
          vv = maxY - wy;
        } else if (faceAxis === "y") {
          // ±Y faces: U along X, V along Z.
          u = wx - minX;
          vv = (projMode === "box" && info && info.ny < 0) ? (maxZ - wz) : (wz - minZ);
        } else {
          // ±Z faces: U along X, V down Y.
          u = (projMode === "box" && info && info.nz < 0) ? (wx - minX) : (maxX - wx);
          vv = maxY - wy;
        }
        arr.push(raw(u * tiles * tw + offU), raw(vv * tiles * th + offV));
      }
      uvs[ti] = arr;
      continue;
    }
    // Cylindrical / spherical around the Y axis.
    const radial = corners.map((v) => Math.hypot(v[0] / 256 - cx, v[2] / 256 - cz));
    const angles = corners.map((v, i) => (radial[i] < 1e-6
      ? null
      : wrapAngle(Math.atan2(v[0] / 256 - cx, v[2] / 256 - cz))));
    // Vertices on the axis (caps / poles) have no meaningful longitude; use
    // one of the other corners' angles so triangles do not stretch across
    // the whole circumference.
    let refAngle = 0;
    for (let i = 0; i < 3; i++) if (angles[i] !== null) { refAngle = angles[i]; break; }
    for (let i = 0; i < 3; i++) if (angles[i] === null) angles[i] = refAngle;
    let minA = Math.min(angles[0], angles[1], angles[2]);
    let maxA = Math.max(angles[0], angles[1], angles[2]);
    if (maxA - minA > Math.PI) {
      const threshold = maxA - Math.PI;
      for (let i = 0; i < 3; i++) if (angles[i] < threshold) angles[i] += Math.PI * 2;
    }
    const r = Math.max(radius, 1e-6);
    const arr = [];
    for (let i = 0; i < 3; i++) {
      const v = corners[i];
      const wy = v[1] / 256;
      const ang = angles[i];
      let uTexel = ang * r * tiles * tw + offU;
      let vTexel;
      if (projMode === "cylindrical") {
        vTexel = (maxY - wy) * tiles * th + offV;
      } else {
        const phi = Math.acos(clamp((wy - cy) / r, -1, 1));
        vTexel = phi * r * tiles * th + offV;
      }
      arr.push(raw(uTexel), raw(vTexel));
    }
    uvs[ti] = arr;
  }
  return uvs;
}

// Box-project UVs for every triangle using world-space coordinates and the
// dominant axis of each face normal. `tilesPerUnit` is texture repeats per
// world unit; options may carry { offsetU, offsetV, indices }.
export function boxProjectUVs(mesh, texture, tilesPerUnit = 1, options = {}) {
  return projectUVs(mesh, texture, "box", { ...(options || {}), tilesPerUnit });
}

function rawVec(x, y, z) {
  return [worldToRaw(x), worldToRaw(y), worldToRaw(z)];
}

function addTri(mesh, a, b, c, color) {
  mesh.tris.push({ a, b, c, color });
}

// ---------------------------------------------------------------- primitives

export function createCube(size = 1) {
  const h = worldToRaw(size / 2);
  const mesh = makeMesh("cube", 0);
  mesh.verts = [
    [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h],
    [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h],
  ];
  const c = ["#ff783c", "#3cb4ff", "#78ff78", "#a078ff", "#ffdc50", "#ff50a0"];
  // z-, z+, y+, y-, x-, x+ (same layout as examples/3d_mesh_demo.bs)
  addTri(mesh, 0, 1, 2, c[0]); addTri(mesh, 0, 2, 3, c[0]);
  addTri(mesh, 5, 4, 7, c[1]); addTri(mesh, 5, 7, 6, c[1]);
  addTri(mesh, 3, 2, 6, c[2]); addTri(mesh, 3, 6, 7, c[2]);
  addTri(mesh, 4, 5, 1, c[3]); addTri(mesh, 4, 1, 0, c[3]);
  addTri(mesh, 4, 0, 3, c[4]); addTri(mesh, 4, 3, 7, c[4]);
  addTri(mesh, 1, 5, 6, c[5]); addTri(mesh, 1, 6, 2, c[5]);
  return mesh;
}

// Horizontal floor grid on y = 0, facing up (+Y).
export function createGrid(cells = 4, size = 4, colorA = "#8a9a8a", colorB = "#b8c8b8") {
  cells = clamp(Math.round(cells) || 1, 1, 32);
  const mesh = makeMesh("floor", 0);
  const n = cells;
  const half = worldToRaw(size / 2);
  const p = (i) => Math.round(-half + (2 * half * i) / n);
  for (let iz = 0; iz <= n; iz++) {
    for (let ix = 0; ix <= n; ix++) {
      mesh.verts.push([p(ix), 0, p(iz)]);
    }
  }
  const idx = (ix, iz) => iz * (n + 1) + ix;
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const A = idx(ix, iz), B = idx(ix + 1, iz), C = idx(ix + 1, iz + 1), D = idx(ix, iz + 1);
      const col = (ix + iz) % 2 === 0 ? colorA : colorB;
      addTri(mesh, A, B, C, col);
      addTri(mesh, A, C, D, col);
    }
  }
  return mesh;
}

export function createSphere(radius = 0.5, segs = 8, rings = 6, color = "#6fb1ff") {
  segs = clamp(Math.round(segs) || 3, 3, 32);
  rings = clamp(Math.round(rings) || 3, 2, 24);
  const mesh = makeMesh("sphere", 0);
  const r = radius;
  // top pole
  mesh.verts.push(rawVec(0, r, 0));
  const ringStart = [];
  for (let lat = 1; lat < rings; lat++) {
    const theta = Math.PI * lat / rings;
    const y = Math.cos(theta) * r;
    const rr = Math.sin(theta) * r;
    ringStart.push(mesh.verts.length);
    for (let lon = 0; lon < segs; lon++) {
      const phi = 2 * Math.PI * lon / segs;
      mesh.verts.push(rawVec(Math.sin(phi) * rr, y, Math.cos(phi) * rr));
    }
  }
  const south = mesh.verts.length;
  mesh.verts.push(rawVec(0, -r, 0));

  const top = 0;
  const firstRing = ringStart[0];
  for (let lon = 0; lon < segs; lon++) {
    const a = firstRing + lon;
    const b = firstRing + (lon + 1) % segs;
    addTri(mesh, top, a, b, color);
  }
  for (let lat = 0; lat < ringStart.length - 1; lat++) {
    const r0 = ringStart[lat], r1 = ringStart[lat + 1];
    for (let lon = 0; lon < segs; lon++) {
      const a = r0 + lon, b = r0 + (lon + 1) % segs;
      const c = r1 + (lon + 1) % segs, d = r1 + lon;
      addTri(mesh, a, b, c, color);
      addTri(mesh, a, c, d, color);
    }
  }
  const lastRing = ringStart[ringStart.length - 1];
  for (let lon = 0; lon < segs; lon++) {
    const a = lastRing + lon;
    const b = lastRing + (lon + 1) % segs;
    addTri(mesh, a, south, b, color);
  }
  orientOutward(mesh);
  return mesh;
}

export function createCylinder(radius = 0.5, height = 1, segs = 10, color = "#8fd16f") {
  segs = clamp(Math.round(segs) || 3, 3, 32);
  const mesh = makeMesh("cylinder", 0);
  const r = radius, hy = height / 2;
  for (let i = 0; i < segs; i++) {
    const a = 2 * Math.PI * i / segs;
    mesh.verts.push(rawVec(Math.sin(a) * r, hy, Math.cos(a) * r));
  }
  for (let i = 0; i < segs; i++) {
    const a = 2 * Math.PI * i / segs;
    mesh.verts.push(rawVec(Math.sin(a) * r, -hy, Math.cos(a) * r));
  }
  const topC = mesh.verts.length; mesh.verts.push(rawVec(0, hy, 0));
  const botC = mesh.verts.length; mesh.verts.push(rawVec(0, -hy, 0));
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    addTri(mesh, i, j, segs + j, color);
    addTri(mesh, i, segs + j, segs + i, color);
    addTri(mesh, topC, i, j, color);
    addTri(mesh, botC, segs + j, segs + i, color);
  }
  orientOutward(mesh);
  return mesh;
}

export function createCone(radius = 0.5, height = 1, segs = 10, color = "#ffb060") {
  segs = clamp(Math.round(segs) || 3, 3, 32);
  const mesh = makeMesh("cone", 0);
  const r = radius, hy = height / 2;
  for (let i = 0; i < segs; i++) {
    const a = 2 * Math.PI * i / segs;
    mesh.verts.push(rawVec(Math.sin(a) * r, -hy, Math.cos(a) * r));
  }
  const apex = mesh.verts.length; mesh.verts.push(rawVec(0, hy, 0));
  const baseC = mesh.verts.length; mesh.verts.push(rawVec(0, -hy, 0));
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    addTri(mesh, i, apex, j, color);
    addTri(mesh, baseC, j, i, color);
  }
  orientOutward(mesh);
  return mesh;
}

export function createPyramid(size = 1, height = 1, color = "#e08cff") {
  const hy = height / 2;
  const mesh = makeMesh("pyramid", 0);
  mesh.verts = [
    rawVec(-0.5 * size, -hy, -0.5 * size),
    rawVec(0.5 * size, -hy, -0.5 * size),
    rawVec(0.5 * size, -hy, 0.5 * size),
    rawVec(-0.5 * size, -hy, 0.5 * size),
    rawVec(0, hy, 0),
  ];
  addTri(mesh, 0, 1, 2, color); addTri(mesh, 0, 2, 3, color);
  for (let i = 0; i < 4; i++) addTri(mesh, i, 4, (i + 1) % 4, color);
  orientOutward(mesh);
  return mesh;
}

export function createPrism(radius = 0.5, height = 1, sides = 6, color = "#6fd1d1") {
  return createCylinder(radius, height, sides, color);
}

// ------------------------------------------------------------------- editing

export function flipAllWinding(mesh) {
  for (let i = 0; i < mesh.tris.length; i++) {
    const t = mesh.tris[i];
    const tmp = t.b; t.b = t.c; t.c = tmp;
    swapTriUV(mesh, i);
  }
}

function triNormalAndCentroid(mesh, t) {
  const a = mesh.verts[t.a], b = mesh.verts[t.b], c = mesh.verts[t.c];
  if (!a || !b || !c) return null;
  const ux = (b[0] - a[0]) / 256, uy = (b[1] - a[1]) / 256, uz = (b[2] - a[2]) / 256;
  const vx = (c[0] - a[0]) / 256, vy = (c[1] - a[1]) / 256, vz = (c[2] - a[2]) / 256;
  // outward normal = (c - a) x (b - a)
  const nx = vy * uz - vz * uy;
  const ny = vz * ux - vx * uz;
  const nz = vx * uy - vy * ux;
  const cx = (a[0] + b[0] + c[0]) / (3 * 256);
  const cy = (a[1] + b[1] + c[1]) / (3 * 256);
  const cz = (a[2] + b[2] + c[2]) / (3 * 256);
  return { nx, ny, nz, cx, cy, cz, area2: Math.hypot(nx, ny, nz) * 2 };
}

// Heuristic: flip faces whose normal points toward the mesh's vertex centroid.
// Works well for closed convex-ish shapes; a flat plane is left untouched.
export function orientOutward(mesh) {
  if (!mesh.verts.length) return 0;
  let mx = 0, my = 0, mz = 0;
  for (const v of mesh.verts) { mx += v[0]; my += v[1]; mz += v[2]; }
  mx /= mesh.verts.length * 256; my /= mesh.verts.length * 256; mz /= mesh.verts.length * 256;
  let flipped = 0;
  for (let i = 0; i < mesh.tris.length; i++) {
    const t = mesh.tris[i];
    const info = triNormalAndCentroid(mesh, t);
    if (!info || info.area2 < 1e-9) continue;
    const dx = info.cx - mx, dy = info.cy - my, dz = info.cz - mz;
    if (info.nx * dx + info.ny * dy + info.nz * dz < -1e-6) {
      const tmp = t.b; t.b = t.c; t.c = tmp;
      swapTriUV(mesh, i);
      flipped++;
    }
  }
  return flipped;
}

export function centerMesh(mesh) {
  if (!mesh.verts.length) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const v of mesh.verts) {
    minX = Math.min(minX, v[0]); maxX = Math.max(maxX, v[0]);
    minY = Math.min(minY, v[1]); maxY = Math.max(maxY, v[1]);
    minZ = Math.min(minZ, v[2]); maxZ = Math.max(maxZ, v[2]);
  }
  const cx = Math.round((minX + maxX) / 2), cy = Math.round((minY + maxY) / 2), cz = Math.round((minZ + maxZ) / 2);
  for (const v of mesh.verts) {
    v[0] = clamp(v[0] - cx, MIN_COORD, MAX_COORD);
    v[1] = clamp(v[1] - cy, MIN_COORD, MAX_COORD);
    v[2] = clamp(v[2] - cz, MIN_COORD, MAX_COORD);
  }
}

export function scaleMesh(mesh, factor) {
  if (!Number.isFinite(factor) || factor === 0) return;
  for (const v of mesh.verts) {
    v[0] = clamp(Math.round(v[0] * factor), MIN_COORD, MAX_COORD);
    v[1] = clamp(Math.round(v[1] * factor), MIN_COORD, MAX_COORD);
    v[2] = clamp(Math.round(v[2] * factor), MIN_COORD, MAX_COORD);
  }
}

export function mergeVertices(mesh) {
  const map = new Map();
  const remap = new Array(mesh.verts.length);
  const out = [];
  for (let i = 0; i < mesh.verts.length; i++) {
    const v = mesh.verts[i];
    const key = v[0] + "," + v[1] + "," + v[2];
    let ni = map.get(key);
    if (ni === undefined) {
      ni = out.length;
      map.set(key, ni);
      out.push([v[0], v[1], v[2]]);
    }
    remap[i] = ni;
  }
  const removed = mesh.verts.length - out.length;
  mesh.verts = out;
  for (const t of mesh.tris) {
    t.a = remap[t.a]; t.b = remap[t.b]; t.c = remap[t.c];
  }
  return removed;
}

export function deleteVertex(mesh, index) {
  if (index < 0 || index >= mesh.verts.length) return;
  mesh.verts.splice(index, 1);
  const tris = [];
  const uvs = Array.isArray(mesh.uvs) ? [] : null;
  for (let i = 0; i < mesh.tris.length; i++) {
    const t = mesh.tris[i];
    if (t.a === index || t.b === index || t.c === index) continue;
    if (t.a > index) t.a--;
    if (t.b > index) t.b--;
    if (t.c > index) t.c--;
    tris.push(t);
    if (uvs) uvs.push(Array.isArray(mesh.uvs[i]) ? mesh.uvs[i].slice(0, 6) : [0, 0, 0, 0, 0, 0]);
  }
  mesh.tris = tris;
  if (uvs) mesh.uvs = uvs;
}

// ----------------------------------------------------------------- validation

export function validateMesh(mesh, texture = null) {
  const issues = [];
  const vcount = mesh.verts.length;
  const tcount = mesh.tris.length;
  const add = (level, msg) => issues.push({ level, msg });
  if (vcount > 65535) add("error", `Vertex count ${vcount} exceeds 65535.`);
  if (tcount > 65535) add("error", `Triangle count ${tcount} exceeds 65535.`);
  let clamped = 0;
  for (const v of mesh.verts) {
    for (let k = 0; k < 3; k++) if (v[k] < MIN_COORD || v[k] > MAX_COORD) clamped++;
  }
  if (clamped) add("error", `${clamped} vertex coordinate(s) outside the signed 16-bit Q8.8 range.`);
  let badIdx = 0, dupIdx = 0, degenerate = 0, inward = 0;
  let mx = 0, my = 0, mz = 0;
  if (vcount) {
    for (const v of mesh.verts) { mx += v[0]; my += v[1]; mz += v[2]; }
    mx /= vcount * 256; my /= vcount * 256; mz /= vcount * 256;
  }
  for (const t of mesh.tris) {
    if (t.a < 0 || t.b < 0 || t.c < 0 || t.a >= vcount || t.b >= vcount || t.c >= vcount) { badIdx++; continue; }
    if (t.a === t.b || t.b === t.c || t.a === t.c) { dupIdx++; continue; }
    const info = triNormalAndCentroid(mesh, t);
    if (!info || info.area2 < 1e-7) { degenerate++; continue; }
    const dx = info.cx - mx, dy = info.cy - my, dz = info.cz - mz;
    const facing = info.nx * dx + info.ny * dy + info.nz * dz;
    if (facing < -1e-6) inward++;
  }
  if (badIdx) add("error", `${badIdx} triangle(s) reference a vertex index that does not exist (skipped by MESH).`);
  if (dupIdx) add("warn", `${dupIdx} triangle(s) repeat a vertex index and have no area.`);
  if (degenerate) add("warn", `${degenerate} degenerate triangle(s) with zero area.`);
  if (inward) add("warn", `${inward} triangle(s) appear wound inward (heuristic: normal points toward the mesh centre); they will be culled when seen from outside. Use "Fix winding".`);
  const textured = !!mesh.textureId;
  if (textured && !hasUsableUVs(mesh)) {
    add("error", "Textured mesh has no usable UV table (needs one 12-byte entry per triangle). Use Box-project UVs or reassign the texture.");
  }
  if (Array.isArray(mesh.uvs) && mesh.uvs.length !== tcount) {
    add("warn", `UV table has ${mesh.uvs.length} entries for ${tcount} triangle(s).`);
  }
  let uvWrapped = 0;
  if (textured && hasUsableUVs(mesh)) {
    const tw = texture && texture.width ? texture.width : 16;
    const th = texture && texture.height ? texture.height : 16;
    const maxU = tw * UV_RAW_PER_TEXEL, maxV = th * UV_RAW_PER_TEXEL;
    for (const u of mesh.uvs) {
      let outside = false;
      for (let k = 0; k < 6; k += 2) {
        if (u[k] > maxU || u[k + 1] > maxV) { outside = true; break; }
      }
      if (outside) uvWrapped++;
    }
    if (uvWrapped) {
      add("info", `${uvWrapped} triangle(s) use UVs outside the 0..1 tile. The emulator wraps texture coordinates with a bitmask, so the texture tiles/repeats there.`);
    }
  }
  const uvBytes = textured ? tcount * UV_BYTES : 0;
  const bytes = vcount * VERT_BYTES + tcount * TRI_BYTES + uvBytes;
  return {
    issues,
    stats: {
      vcount, tcount, bytes, inward, textured, uvWrapped,
      vbytes: vcount * VERT_BYTES,
      tbytes: tcount * TRI_BYTES,
      uvbytes: uvBytes,
    },
  };
}

// ------------------------------------------------------------------- encoding

function writeU16LE(buf, offset, value) {
  buf[offset] = value & 255;
  buf[offset + 1] = (value >> 8) & 255;
}

export function encodeMesh(mesh) {
  const vcount = mesh.verts.length;
  const tcount = mesh.tris.length;
  const vbytes = new Uint8Array(vcount * VERT_BYTES);
  for (let i = 0; i < vcount; i++) {
    const v = mesh.verts[i];
    for (let k = 0; k < 3; k++) {
      const raw = clamp(Math.round(v[k]) | 0, MIN_COORD, MAX_COORD) & 0xFFFF;
      writeU16LE(vbytes, i * VERT_BYTES + k * 2, raw);
    }
  }
  const tbytes = new Uint8Array(tcount * TRI_BYTES);
  for (let i = 0; i < tcount; i++) {
    const t = mesh.tris[i];
    const o = i * TRI_BYTES;
    writeU16LE(tbytes, o, clamp(t.a | 0, 0, 65535));
    writeU16LE(tbytes, o + 2, clamp(t.b | 0, 0, 65535));
    writeU16LE(tbytes, o + 4, clamp(t.c | 0, 0, 65535));
    const rgb = hexToRgb(t.color);
    tbytes[o + 6] = rgb.r;
    tbytes[o + 7] = rgb.g;
    tbytes[o + 8] = rgb.b;
  }
  return { vbytes, tbytes };
}

// UV table bytes for TEXMESHDEF: per triangle six little-endian u16 Q12.4 values
// in corner order (u0, v0, u1, v1, u2, v2).
export function encodeUVs(mesh) {
  const tcount = mesh.tris.length;
  const out = new Uint8Array(tcount * UV_BYTES);
  const uvs = Array.isArray(mesh.uvs) ? mesh.uvs : [];
  for (let i = 0; i < tcount; i++) {
    const u = Array.isArray(uvs[i]) ? uvs[i] : [];
    for (let k = 0; k < 6; k++) {
      writeU16LE(out, i * UV_BYTES + k * 2, clamp(Math.round(+u[k]) || 0, 0, 65535));
    }
  }
  return out;
}

export function meshByteSize(mesh) {
  const uvBytes = mesh.textureId ? mesh.tris.length * UV_BYTES : 0;
  return mesh.verts.length * VERT_BYTES + mesh.tris.length * TRI_BYTES + uvBytes;
}

// ----------------------------------------------------------------------- OBJ

export function parseObj(text, defaultColor = "#ffb060", options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const refTexture = opts.texture && opts.texture.width && opts.texture.height ? opts.texture : null;
  const refW = Math.max(1, Math.round(Number(refTexture ? refTexture.width : (opts.uvWidth ?? opts.width)) || 16));
  const refH = Math.max(1, Math.round(Number(refTexture ? refTexture.height : (opts.uvHeight ?? opts.height)) || 16));
  const verts = [];
  const tris = [];
  const vt = [];
  const triUvs = [];
  let sawUv = false;
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const parts = s.split(/\s+/);
    const tag = parts[0];
    if (tag === "v" && parts.length >= 4) {
      verts.push([
        worldToRaw(parseFloat(parts[1])),
        worldToRaw(parseFloat(parts[2])),
        worldToRaw(parseFloat(parts[3])),
      ]);
    } else if (tag === "vt" && parts.length >= 2) {
      const u = parseFloat(parts[1]);
      const v = parts.length >= 3 ? parseFloat(parts[2]) : 0;
      vt.push([Number.isFinite(u) ? u : 0, Number.isFinite(v) ? v : 0]);
    } else if (tag === "f" && parts.length >= 4) {
      const idx = [];
      const uvs = [];
      let faceHasUv = false;
      for (let i = 1; i < parts.length; i++) {
        const fields = parts[i].split("/");
        let n = parseInt(fields[0], 10);
        if (!Number.isFinite(n) || n === 0) continue;
        n = n < 0 ? verts.length + n : n - 1;
        idx.push(n);
        const rawVt = fields.length > 1 ? parseInt(fields[1], 10) : NaN;
        let cornerUv = null;
        if (Number.isFinite(rawVt) && rawVt !== 0) {
          const ti = rawVt < 0 ? vt.length + rawVt : rawVt - 1;
          const src = vt[ti];
          if (src) {
            cornerUv = [
              clamp(Math.round(src[0] * refW * UV_RAW_PER_TEXEL), 0, MAX_UV),
              clamp(Math.round(src[1] * refH * UV_RAW_PER_TEXEL), 0, MAX_UV),
            ];
            faceHasUv = true;
            sawUv = true;
          }
        }
        uvs.push(cornerUv);
      }
      for (let i = 1; i + 1 < idx.length; i++) {
        tris.push({ a: idx[0], b: idx[i], c: idx[i + 1], color: defaultColor });
        if (faceHasUv) {
          const corner = (c) => uvs[c] || [0, 0];
          triUvs.push([...corner(0), ...corner(i), ...corner(i + 1)]);
        } else {
          triUvs.push(null);
        }
      }
    }
  }
  const mesh = makeMesh("imported", 0);
  mesh.verts = verts;
  mesh.tris = tris;
  if (sawUv && tris.length) {
    mesh.uvs = triUvs.map((u) => u || [0, 0, 0, 0, 0, 0]);
  }
  return mesh;
}

export function exportObj(mesh, texture = null, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const refTexture = texture && texture.width && texture.height ? texture : null;
  const refW = Math.max(1, Math.round(Number(refTexture ? refTexture.width : (opts.uvWidth ?? opts.width)) || 16));
  const refH = Math.max(1, Math.round(Number(refTexture ? refTexture.height : (opts.uvHeight ?? opts.height)) || 16));
  const uvs = Array.isArray(mesh.uvs) && mesh.uvs.length === mesh.tris.length
    && mesh.uvs.every((u) => Array.isArray(u) && u.length >= 6) ? mesh.uvs : null;
  const lines = ["# Bssembler Mesh Builder OBJ export"];
  if (uvs) lines.push("# vt coordinates normalized to " + refW + "x" + refH + " texel space");
  for (const v of mesh.verts) {
    lines.push(`v ${(v[0] / 256).toFixed(4)} ${(v[1] / 256).toFixed(4)} ${(v[2] / 256).toFixed(4)}`);
  }
  if (uvs) {
    for (const u of uvs) {
      for (let c = 0; c < 3; c++) {
        const tu = ((Number(u[c * 2]) || 0) / UV_RAW_PER_TEXEL) / refW;
        const tv = ((Number(u[c * 2 + 1]) || 0) / UV_RAW_PER_TEXEL) / refH;
        lines.push(`vt ${tu.toFixed(6)} ${tv.toFixed(6)}`);
      }
    }
  }
  for (let ti = 0; ti < mesh.tris.length; ti++) {
    const t = mesh.tris[ti];
    if (uvs) {
      const base = ti * 3 + 1;
      lines.push(`f ${t.a + 1}/${base} ${t.b + 1}/${base + 1} ${t.c + 1}/${base + 2}`);
    } else {
      lines.push(`f ${t.a + 1} ${t.b + 1} ${t.c + 1}`);
    }
  }
  return lines.join("\n") + "\n";
}

// --------------------------------------------------------------- project JSON

export function newProject(ramHeight = 128) {
  const mesh = createCube(1);
  mesh.name = "cube";
  mesh.slot = 0;
  return {
    version: PROJECT_VERSION,
    ramHeight,
    camera: { x: 0, y: 1.2, z: -2.8, yaw: 0, pitch: -18, fov: 60, bg: "#5a96e6" },
    current: 0,
    meshes: [mesh],
    textures: [],
  };
}

export function normalizeProject(raw) {
  if (!raw || typeof raw !== "object") return newProject();
  const proj = newProject();
  proj.version = PROJECT_VERSION;
  proj.ramHeight = clamp(Math.round(Number(raw.ramHeight) || 128), 1, 256);
  if (Array.isArray(raw.textures)) {
    const usedIds = new Set();
    proj.textures = raw.textures.map((t, i) => {
      const tex = normalizeTexture(t, i);
      let id = tex.id;
      if (!id || usedIds.has(id)) {
        let n = i + 1;
        while (usedIds.has("tex" + n)) n++;
        id = "tex" + n;
        tex.id = id;
      }
      usedIds.add(id);
      return tex;
    });
  }
  if (raw.camera && typeof raw.camera === "object") {
    const c = raw.camera;
    let pitch = Math.round(+c.pitch) || 0;
    if (pitch > 127) pitch -= 256; // accept unsigned byte form (e.g. 235 = -21)
    proj.camera = {
      x: Number.isFinite(+c.x) ? +c.x : 0,
      y: Number.isFinite(+c.y) ? +c.y : 1.2,
      z: Number.isFinite(+c.z) ? +c.z : -2.8,
      yaw: (Math.round(+c.yaw) || 0) & 255,
      pitch: clamp(pitch, -64, 64),
      fov: clamp(Math.round(+c.fov) || 60, 20, 140),
      bg: normalizeHex(c.bg, "#5a96e6"),
    };
  }
  if (Array.isArray(raw.meshes) && raw.meshes.length) {
    const textureIds = new Set(proj.textures.map((t) => t.id));
    proj.meshes = raw.meshes.map((m, i) => {
      const mesh = makeMesh(String(m.name || ("mesh" + i)), clamp(Math.round(+m.slot) || 0, 0, MAX_MESH_SLOTS - 1));
      if (Array.isArray(m.verts)) {
        mesh.verts = m.verts.map((v) => [
          clamp(Math.round(+v[0]) || 0, MIN_COORD, MAX_COORD),
          clamp(Math.round(+v[1]) || 0, MIN_COORD, MAX_COORD),
          clamp(Math.round(+v[2]) || 0, MIN_COORD, MAX_COORD),
        ]);
      }
      if (Array.isArray(m.tris)) {
        mesh.tris = m.tris.map((t) => ({
          a: Math.round(+t.a) || 0,
          b: Math.round(+t.b) || 0,
          c: Math.round(+t.c) || 0,
          color: normalizeHex(t.color, "#ffffff"),
        }));
      }
      mesh.textureId = (typeof m.textureId === "string" && textureIds.has(m.textureId)) ? m.textureId : null;
      if (Array.isArray(m.uvs) && m.uvs.length && mesh.tris.length) {
        mesh.uvs = mesh.tris.map((_, ti) => {
          const u = m.uvs[ti];
          if (!Array.isArray(u)) return [0, 0, 0, 0, 0, 0];
          const out = [];
          for (let k = 0; k < 6; k++) out.push(clamp(Math.round(+u[k]) || 0, 0, MAX_UV));
          return out;
        });
      } else if (Array.isArray(m.uvs) && mesh.tris.length === 0) {
        mesh.uvs = [];
      } else {
        mesh.uvs = null;
      }
      mesh.visible = m.visible !== false;
      const tr = m.transform || {};
      mesh.transform = {
        x: Number.isFinite(+tr.x) ? +tr.x : 0,
        y: Number.isFinite(+tr.y) ? +tr.y : 0,
        z: Number.isFinite(+tr.z) ? +tr.z : 0,
        yaw: (Math.round(+tr.yaw) || 0) & 255,
        pitch: (Math.round(+tr.pitch) || 0) & 255,
        roll: (Math.round(+tr.roll) || 0) & 255,
        scale: Number.isFinite(+tr.scale) && +tr.scale !== 0 ? +tr.scale : 1,
      };
      return mesh;
    });
    proj.current = clamp(Math.round(+raw.current) || 0, 0, proj.meshes.length - 1);
  }
  return proj;
}
