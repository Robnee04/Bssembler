#!/usr/bin/env node
/* Asset format checks for the 3D texture / mesh extensions:
 * - 8bpp (mode 3) TEXPOLY texture blocks
 * - color-key transparency header bit / byte 3
 * - 32 mesh slots and Mesh Builder texture/project model fields
 * - Mesh Builder preview renderer sampling (8bpp + color key, depth skip)
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));

// Minimal ImageData shim so the Mesh Builder preview renderer runs under Node.
if (typeof globalThis.ImageData !== 'function') {
  globalThis.ImageData = class ImageData {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4);
    }
  };
}

let checks = 0;
const failures = [];
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) failures.push(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function throws(fn, pattern, msg) {
  checks++;
  try {
    fn();
    failures.push(`${msg} (did not throw)`);
  } catch (err) {
    if (pattern && !pattern.test(String(err && err.message || err))) {
      failures.push(`${msg} (wrong error: ${err && err.message})`);
    }
  }
}

async function importModule(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const url = 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
  return import(url);
}

function palette(n, fn) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(fn(i));
  return out;
}

async function main() {
  // ------------------------------------------------------------ AssetCore
  const p256 = palette(256, (i) => [i, (i * 3) & 255, (i * 7) & 255]);

  // 8bpp block layout + round-trip
  const pixels8 = new Uint8Array(8 * 4);
  for (let i = 0; i < pixels8.length; i++) pixels8[i] = (i * 17) & 255;
  const b8 = AssetCore.buildTexpolyBlock({ width: 8, height: 4, bpp: 8, pixels: pixels8, palette: p256 });
  eq(b8.bytes.length, 8 + 256 * 3 + 8 * 4, '8bpp 8x4 block size');
  eq(b8.meta.mode, 3, '8bpp mode is 3');
  eq(b8.meta.bpp, 8, '8bpp meta bpp');
  eq(b8.meta.colors, 256, '8bpp colors');
  eq(b8.bytes[0], 3, '8bpp byte0 opaque');
  eq(b8.bytes[3], 0, '8bpp byte3 opaque');
  eq(b8.meta.rowBytes, 8, '8bpp rowBytes');
  const p8 = AssetCore.parseTexpolyBlock(b8.bytes, 0);
  ok(p8.ok, '8bpp parse ok');
  eq(p8.mode, 3, '8bpp parsed mode');
  eq(p8.bpp, 8, '8bpp parsed bpp');
  eq(p8.colors, 256, '8bpp parsed colors');
  eq(p8.transparentIndex, null, '8bpp opaque parsed key null');
  eq(p8.alphaEnabled, false, '8bpp opaque alphaEnabled false');
  let roundTrip8 = true;
  for (let i = 0; i < pixels8.length; i++) if (p8.pixels[i] !== pixels8[i]) roundTrip8 = false;
  ok(roundTrip8, '8bpp pixel round-trip');
  let pal8ok = true;
  for (let i = 0; i < 256; i++) {
    if (p8.palette[i][0] !== p256[i][0] || p8.palette[i][1] !== p256[i][1] || p8.palette[i][2] !== p256[i][2]) pal8ok = false;
  }
  ok(pal8ok, '8bpp palette round-trip');

  // 4bpp block with color key
  const p16 = palette(16, (i) => [i * 16, 255 - i * 16, i * 7]);
  const pixels4 = Core4Pixels(4 * 4);
  const b4k = AssetCore.buildTexpolyBlock({
    width: 4, height: 4, bpp: 4, pixels: pixels4, palette: p16, transparentIndex: 5,
  });
  eq(b4k.bytes[0], 0x82, '4bpp color-key byte0 = mode 2 | 0x80');
  eq(b4k.bytes[3], 5, '4bpp color-key byte3 = index');
  eq(b4k.meta.transparentIndex, 5, '4bpp meta transparentIndex');
  eq(b4k.meta.alphaEnabled, true, '4bpp meta alphaEnabled');
  const p4k = AssetCore.parseTexpolyBlock(b4k.bytes, 0);
  ok(p4k.ok, '4bpp color-key parse ok');
  eq(p4k.mode, 2, '4bpp color-key parsed mode');
  eq(p4k.transparentIndex, 5, '4bpp color-key parsed index');
  eq(p4k.alphaEnabled, true, '4bpp color-key parsed alphaEnabled');

  // Legacy opaque block stays byte-identical in header semantics.
  const b4o = AssetCore.buildTexpolyBlock({ width: 4, height: 4, bpp: 4, pixels: pixels4, palette: p16 });
  eq(b4o.bytes[0], 2, 'opaque 4bpp byte0 = 2');
  eq(b4o.bytes[3], 0, 'opaque 4bpp byte3 = 0');
  eq(b4o.meta.transparentIndex, null, 'opaque meta key null');

  // 8bpp key index 255 supported via bit 7.
  const b8k = AssetCore.buildTexpolyBlock({
    width: 2, height: 2, bpp: 8, pixels: new Uint8Array([0, 1, 2, 255]), palette: p256, transparentIndex: 255,
  });
  eq(b8k.bytes[0], 0x83, '8bpp color-key byte0 = 3 | 0x80');
  eq(b8k.bytes[3], 255, '8bpp color-key byte3 = 255');
  const p8k = AssetCore.parseTexpolyBlock(b8k.bytes, 0);
  ok(p8k.ok, '8bpp key 255 parses');
  eq(p8k.transparentIndex, 255, '8bpp key 255 value');

  // Validation errors.
  throws(() => AssetCore.buildTexpolyBlock({ width: 4, height: 4, bpp: 4, pixels: pixels4, palette: p16, transparentIndex: 16 }),
    /transparent index/, 'rejects out-of-range color key');
  throws(() => AssetCore.buildTexpolyBlock({ width: 4, height: 4, bpp: 4, pixels: pixels4, palette: p16, transparentIndex: -1 }),
    /transparent index/, 'rejects negative color key');
  throws(() => AssetCore.buildTexpolyBlock({ width: 4, height: 4, bpp: 4, pixels: pixels4, palette: p16, transparentIndex: 1.5 }),
    /transparent index/, 'rejects non-integer color key');
  throws(() => AssetCore.buildTexpolyBlock({ width: 4, height: 4, bpp: 3, pixels: pixels4, palette: p16 }),
    /1, 2, 4 or 8/, 'rejects unsupported bpp');

  // Reserved mode bits / invalid key in parsed header.
  const badBits = Uint8Array.from(b4o.bytes);
  badBits[0] |= 0x04;
  ok(!AssetCore.parseTexpolyBlock(badBits, 0).ok, 'parse rejects reserved mode bits');
  const badKey = Uint8Array.from(b4o.bytes);
  badKey[0] |= 0x80;
  badKey[3] = 16;
  ok(!AssetCore.parseTexpolyBlock(badKey, 0).ok, 'parse rejects key outside palette');

  // 8bpp preset palette generation.
  eq(AssetCore.makePresetPalette('grayscale', 256).length, 256, 'grayscale preset supports 256 colors');

  // --------------------------------------------------------- meshEditor ESM
  const MeshCore = await importModule('meshEditor/core.js');
  const Renderer = await importModule('meshEditor/renderer.js');

  ok(MeshCore.TEXTURE_BPPS.includes(8), 'MeshCore TEXTURE_BPPS includes 8');
  eq(Renderer.R3D.SLOTS, 32, 'preview renderer has 32 slots');

  const proj = MeshCore.normalizeProject({
    meshes: [
      { name: 'a', slot: 40, verts: [], tris: [] },
      { name: 'b', slot: -5, verts: [], tris: [] },
    ],
    textures: [
      { id: 't1', width: 4, height: 4, bpp: 4, palette: p16.map((c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('')), pixels: Array.from(pixels4), transparentIndex: 5 },
      { id: 't2', width: 4, height: 4, bpp: 4, palette: p16.map((c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('')), pixels: Array.from(pixels4), transparentIndex: 99 },
      { id: 't3', width: 4, height: 4, bpp: 8, palette: p256.map((c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('')), pixels: Array.from(pixels4), transparentIndex: 200 },
    ],
  });
  eq(proj.meshes[0].slot, 31, 'project slot clamps to 31');
  eq(proj.meshes[1].slot, 0, 'project slot clamps to 0');
  eq(proj.textures[0].transparentIndex, 5, 'texture keeps valid color key');
  eq(proj.textures[1].transparentIndex, null, 'texture drops out-of-palette color key');
  eq(proj.textures[2].transparentIndex, 200, '8bpp texture keeps color key up to 255');
  const serialized = MeshCore.serializeTexture(proj.textures[0]);
  eq(serialized.transparentIndex, 5, 'serializeTexture stores transparentIndex');

  // Preview renderer: parse 8bpp + color key and verify rasterization.
  const parsedTex = Renderer.parseTextureBlock(b8k.bytes);
  ok(parsedTex, 'preview parseTextureBlock accepts 8bpp + color key');
  eq(parsedTex.mode, 3, 'preview parsed mode 3');
  eq(parsedTex.bpp, 8, 'preview parsed bpp 8');
  eq(parsedTex.alphaKey, 255, 'preview parsed alpha key');

  function makeQuadMesh(uvs) {
    const h = 2 * 128 / (128 / Math.tan(30 * Math.PI / 180)); // fills screen at z=2
    const raw = Math.round(h * 256);
    return {
      verts: [[-raw, -raw, 512], [raw, -raw, 512], [raw, raw, 512], [-raw, raw, 512]],
      tris: [{ a: 0, b: 1, c: 2, color: '#ffffff' }, { a: 0, b: 2, c: 3, color: '#ffffff' }],
      uvs: uvs,
    };
  }

  // 2x2 1bpp texture: left column black (index 0), right column white (index 1); key index 1.
  const p2 = [[0, 0, 0], [255, 255, 255]];
  const bKey = AssetCore.buildTexpolyBlock({
    width: 2, height: 2, bpp: 1, pixels: new Uint8Array([0, 1, 0, 1]), palette: p2, transparentIndex: 1,
  });
  const keyTex = Renderer.parseTextureBlock(bKey.bytes);
  ok(keyTex, 'preview parse 1bpp color-key block');
  const quadUvs = [
    [0, 0, 2 * 16, 0, 2 * 16, 2 * 16],
    [0, 0, 2 * 16, 2 * 16, 0, 2 * 16],
  ];
  const renderer = new Renderer.SoftwareRenderer();
  const decoded = Renderer.decodeMesh(makeQuadMesh(quadUvs), keyTex);
  renderer.beginScene(0, 0, 255);
  renderer.drawMesh(decoded, { x16: 0, y16: 0, z16: 0, yaw: 0, pitch: 0, roll: 0, scale16: 256 });
  const left = renderer.pixels[128 * 256 + 64] >>> 0;
  const right = renderer.pixels[128 * 256 + 192] >>> 0;
  eq(left & 0xFFFFFF, 0x000000, 'keyed texture draws index 0 black on left');
  eq(right & 0xFFFFFF, 0xFF0000, 'keyed texture discards keyed texel (blue bg shows, BGR pack)');
  ok(renderer.depth[128 * 256 + 64] > 0, 'opaque texel writes depth');
  eq(renderer.depth[128 * 256 + 192], 0, 'keyed texel does not write depth');

  // 8bpp texture draw with palette index 200 = (10,20,30).
  const col = [10, 20, 30];
  const p8r = palette(256, () => [0, 0, 0]);
  p8r[200] = col;
  const b8r = AssetCore.buildTexpolyBlock({
    width: 2, height: 2, bpp: 8, pixels: new Uint8Array([200, 200, 200, 200]), palette: p8r,
  });
  const tex8 = Renderer.parseTextureBlock(b8r.bytes);
  const ren8 = new Renderer.SoftwareRenderer();
  const mesh8 = Renderer.decodeMesh(makeQuadMesh(quadUvs), tex8);
  ren8.beginScene(0, 255, 0);
  ren8.drawMesh(mesh8, { x16: 0, y16: 0, z16: 0, yaw: 0, pitch: 0, roll: 0, scale16: 256 });
  const px = ren8.pixels[128 * 256 + 128] >>> 0;
  const rr8 = px & 255, gg8 = (px >> 8) & 255, bb8 = (px >> 16) & 255;
  ok(rr8 > 0 && gg8 > 0 && bb8 > 0, '8bpp render channels non-zero (sampled palette 200)');
  ok(Math.abs(gg8 - 2 * rr8) <= 1, '8bpp render green ~ 2x red after shade');
  ok(Math.abs(bb8 - 3 * rr8) <= 1, '8bpp render blue ~ 3x red after shade');
  ok(ren8.depth[128 * 256 + 128] > 0, '8bpp opaque texel writes depth');

  if (failures.length) {
    console.error('FAIL asset formats');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`PASS asset formats (${checks} checks)`);
}

function Core4Pixels(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 5) & 15;
  return out;
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
