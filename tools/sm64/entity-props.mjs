// Stage 7 Tier 2: Bob-omb Battlefield entity (actor) sprites, meshes and
// per-type metadata derived from real SM64 decomp/ROM assets.
//
// Produces:
//   * bank 8: one 8bpp TEXPOLY texture block per entity type (deterministic
//     order: yellowCoin, redCoin, bobomb, goomba, breakableBox, oneUp, heart,
//     star). Separate blocks keep per-entity palettes independent.
//   * bank 9 payload: textured geometry tables (vertices Q8.8, triangles
//     3x u16 + RGB, UVs Q12.4 per triangle corner) packed with the same
//     packGeometryPayload() layout used by prop/player geometry.
//   * entityTypes metadata: draw mode (BILLB billboard quad or MESH cube),
//     raw visual bounds, pick volumes, texture/geometry offsets and layout.
//
// Coordinate conventions match the rest of the toolkit:
//   * raw Q8.8 = round(sm64 / 2); 256 = 1 world unit.
//   * y = 0 is the base (bottom) of every entity; +y is up.
//   * BILLB front faces lie in local XY at z = 0 facing local -Z (the
//     Bssembler camera-facing billboard convention); vertices/triangles are
//     ordered bottom-left, bottom-right, top-right, top-left so the front
//     face winds exactly like the verified tree/signpost billboard cards.
//   * MESH cube faces are wound outward following the same cross-product
//     convention as the verified toys in tools/make-3d-arena-demo.mjs.
//   * Texture block UVs are Q12.4 texel coordinates with 16 = 1 texel; a full
//     face maps u in [0, width*16], v in [0, height*16] with v = 0 at the top.

import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './util.mjs';
import { verifyRom, parseAssetsJson, loadMio0Cache, getAssetBytes, decodeTexture, AssetCore } from './assets.mjs';
import { packTexture8bpp } from './encoders.mjs';
import { packGeometryPayload } from './geometry.mjs';
import { parseTextureIncludes } from './decomp.mjs';

const DEFAULT_DECOMP = 'J:/thesloppening/sm64-master';
const UV_TEXEL = 16; // Q12.4: 16 units = 1 texel
const VERTEX_BYTES = 6;
const TRIANGLE_BYTES = 9;
const UV_BYTES = 12;

export const ENTITY_TEXTURE_BANK = 8;
export const ENTITY_GEOMETRY_BANK = 9;

export const ENTITY_TEXTURE_SCHEMA = 'bssembler-bobomb-actor-entities';
export const ENTITY_TEXTURE_VERSION = 1;

// ------------------------------------------------------------------ entity specs

const DECOMP_MODEL_FILES = Object.freeze({
  coin: 'actors/coin/model.inc.c',
  bobomb: 'actors/bobomb/model.inc.c',
  goomba: 'actors/goomba/model.inc.c',
  breakableBox: 'actors/breakable_box/model.inc.c',
  oneUp: 'actors/mushroom_1up/model.inc.c',
  heart: 'actors/heart/model.inc.c',
  star: 'actors/star/model.inc.c',
});

const STAR_BODY_ARRAYS = Object.freeze(['star_seg3_vertex_0302B6F0']);
const STAR_EYE_ARRAYS = Object.freeze(['star_seg3_vertex_0302B920']);
const STAR_BODY_DL = 'star_seg3_dl_0302B7B0';
const STAR_EYE_DL = 'star_seg3_dl_0302B9C0';

// Raw size choices (documented in the module report):
//   * yellowCoin 32x32 raw: SM64 coin front quad is -32..32 x 0..64 -> /2.
//   * redCoin 36x35 raw: SM64 red coin quad is -35..35 x 0..70 -> /2; the
//     half-width uses even Q8.8 extents (-18..18) so the quad is symmetric.
//   * bobomb 68x68 raw: 64x64 composite of the two 32x64 side billboard
//     textures plus the eyes billboard, scaled slightly above SM64's 0.375
//     body billboard (~37x37 raw at native geo scale) so it reads at camera
//     distance next to the 80-raw-tall player.
//   * goomba 72x80 raw: goomba_face 32x32 billboard scaled to roughly the
//     SM64 goomba cap footprint (non-uniform 1.11 vertical stretch).
//   * breakableBox 100x100x100 raw: SM64 box is -100..100 x/z, 0..200 y -> /2.
//   * oneUp 30x60 raw: 32x64 billboard scaled down slightly to 30 wide, full
//     60 tall above the base (stem/foot at y = 0).
//   * heart 50x50 raw: SM64 heart quad is -50..50 x -50..50 -> /2.
//   * star 100x100 raw: 64x64 offline-rendered sprite from the real star
//     model/star_surface env texture/star_eye texture, billboarded at 100 raw
//     (comparable to the 80-raw player so the star reads as the course goal).
const ENTITY_SPECS = Object.freeze([
  Object.freeze({
    key: 'yellowCoin',
    typeKeys: ['YELLOW_COIN'],
    typeIds: [5],
    drawMode: 'billb',
    geometry: 'quad',
    widthRaw: 32,
    heightRaw: 32,
    depthRaw: 0,
    pickRadiusRaw: 18,
    pickHeightRaw: 32,
    spin: false,
    texture: {
      kind: 'coinTint',
      asset: 'actors/coin/coin_front.ia16.png',
      tint: [255, 255, 0],
      modelKey: 'coin',
    },
    description: 'Yellow coin: coin_front IA16 texture tinted by SM64 yellow coin vertex tint (255,255,0), alpha preserved; upright billboard quad.',
  }),
  Object.freeze({
    key: 'redCoin',
    typeKeys: ['RED_COIN'],
    typeIds: [3],
    drawMode: 'billb',
    geometry: 'quad',
    widthRaw: 36,
    heightRaw: 35,
    depthRaw: 0,
    pickRadiusRaw: 20,
    pickHeightRaw: 35,
    spin: false,
    texture: {
      kind: 'coinTint',
      asset: 'actors/coin/coin_front.ia16.png',
      tint: [255, 0, 0],
      modelKey: 'coin',
    },
    description: 'Red coin: coin_front IA16 texture tinted by SM64 red coin vertex tint (255,0,0), alpha preserved; upright billboard quad sized from the SM64 red coin quad (-35..35 x 0..70 -> 36x35 raw with symmetric even half-width).',
  }),
  Object.freeze({
    key: 'bobomb',
    typeKeys: ['BOBOMB'],
    typeIds: [6],
    drawMode: 'billb',
    geometry: 'quad',
    widthRaw: 68,
    heightRaw: 68,
    depthRaw: 0,
    pickRadiusRaw: 30,
    pickHeightRaw: 68,
    spin: false,
    texture: {
      kind: 'bobombComposite',
      asset: 'actors/bobomb/bob-omb_left_side.rgba16.png',
      assets: [
        'actors/bobomb/bob-omb_left_side.rgba16.png',
        'actors/bobomb/bob-omb_right_side.rgba16.png',
        'actors/bobomb/bob-omb_eyes.rgba16.png',
      ],
      modelKey: 'bobomb',
    },
    description: 'Bob-omb: 64x64 composite of the real bob-omb_left_side/right_side 32x64 billboard textures side by side with the bob-omb_eyes 32x32 billboard overlaid at the model-derived eye quad rectangle (full body width, y 11..63); upright billboard quad.',
  }),
  Object.freeze({
    key: 'goomba',
    typeKeys: ['GOOMBA'],
    typeIds: [7],
    drawMode: 'billb',
    geometry: 'quad',
    widthRaw: 72,
    heightRaw: 80,
    depthRaw: 0,
    pickRadiusRaw: 32,
    pickHeightRaw: 80,
    spin: false,
    texture: {
      kind: 'raw',
      asset: 'actors/goomba/goomba_face.rgba16.png',
      modelKey: 'goomba',
    },
    description: 'Goomba: goomba_face RGBA16 texture (32x32, opaque brown face with eyebrows, eyes and fangs) as an upright billboard quad; raw 72x80.',
  }),
  Object.freeze({
    key: 'breakableBox',
    typeKeys: ['BREAKABLE_BOX'],
    typeIds: [12],
    drawMode: 'mesh',
    geometry: 'cube',
    widthRaw: 100,
    heightRaw: 100,
    depthRaw: 100,
    pickRadiusRaw: 58,
    pickHeightRaw: 100,
    spin: false,
    texture: {
      kind: 'raw',
      asset: 'actors/breakable_box/cork_box_surface.rgba16.png',
      modelKey: 'breakableBox',
    },
    description: 'Breakable cork box: cork_box_surface RGBA16 (32x32, opaque) mapped full-texture onto every face of a 100x100x100 raw cube mesh (24 vertices, 12 triangles), base at y = 0; matches SM64 box bounds -100..100 x/z, 0..200 y at /2.',
  }),
  Object.freeze({
    key: 'oneUp',
    typeKeys: ['ONE_UP_HEART'],
    typeIds: [13],
    placementSelector: { behavior: 'bhv1Up', model: 'MODEL_1UP', macroPreset: 'macro_1up' },
    drawMode: 'billb',
    geometry: 'quad',
    widthRaw: 30,
    heightRaw: 60,
    depthRaw: 0,
    pickRadiusRaw: 16,
    pickHeightRaw: 60,
    spin: false,
    texture: {
      kind: 'raw',
      asset: 'actors/mushroom_1up/1-up_mushroom.rgba16.png',
      modelKey: 'oneUp',
    },
    description: '1-up mushroom: 1-up_mushroom RGBA16 (32x64) upright billboard quad, 30x60 raw with the stem/foot at y = 0. Shares BSPN type 13 (ONE_UP_HEART) with heart; distinguished at spawn by MODEL_1UP/bhv1Up/macro_1up.',
  }),
  Object.freeze({
    key: 'heart',
    typeKeys: ['ONE_UP_HEART'],
    typeIds: [13],
    placementSelector: { behavior: 'bhvRecoveryHeart', model: 'MODEL_HEART', macroPreset: 'macro_recovery_heart' },
    drawMode: 'billb',
    geometry: 'quad',
    widthRaw: 50,
    heightRaw: 50,
    depthRaw: 0,
    pickRadiusRaw: 26,
    pickHeightRaw: 50,
    spin: false,
    texture: {
      kind: 'raw',
      asset: 'actors/heart/spinning_heart.rgba16.png',
      modelKey: 'heart',
    },
    description: 'Recovery heart: spinning_heart RGBA16 (32x32) upright billboard quad, 50x50 raw (SM64 heart quad is 100x100 -> /2). Shares BSPN type 13 with 1-up; distinguished by MODEL_HEART/bhvRecoveryHeart/macro_recovery_heart.',
  }),
  Object.freeze({
    key: 'star',
    typeKeys: ['STAR', 'HIDDEN_RED_COIN_STAR'],
    typeIds: [21, 4],
    drawMode: 'billb',
    geometry: 'quad',
    widthRaw: 100,
    heightRaw: 100,
    depthRaw: 0,
    pickRadiusRaw: 44,
    pickHeightRaw: 100,
    spin: false,
    texture: {
      kind: 'starRender',
      asset: 'actors/star/star_surface.rgba16.png',
      assets: [
        'actors/star/star_surface.rgba16.png',
        'actors/star/star_eye.rgba16.png',
      ],
      modelKey: 'star',
    },
    description: 'Power star: 64x64 offline-rendered billboard sprite rasterized from the real star model geometry (star_seg3_vertex_0302B6F0/0302B920 + display lists) with the star_surface RGBA16 environment texture sampled across the body and the star_eye RGBA16 texture composited over the two eye quads; billboard quad 100x100 raw. HIDDEN_RED_COIN_STAR (type 4) shares this sprite.',
  }),
]);

function boundsForSpec(spec) {
  const hx = spec.widthRaw / 2;
  const hz = (spec.depthRaw || 0) / 2;
  return { min: [-hx, 0, -hz], max: [hx, spec.heightRaw, hz] };
}

function staticEntityTypes() {
  const out = {};
  for (const spec of ENTITY_SPECS) {
    const vertexCount = spec.geometry === 'cube' ? 24 : 4;
    const triangleCount = spec.geometry === 'cube' ? 12 : 2;
    const entry = {
      key: spec.key,
      typeKeys: [...spec.typeKeys],
      typeIds: [...spec.typeIds],
      // Singular aliases for the primary BSPN type/ID.
      typeKey: spec.typeKeys[0],
      typeId: spec.typeIds[0],
      drawMode: spec.drawMode,
      geometryShape: spec.geometry,
      textureKey: spec.key,
      geometryKey: spec.key,
      vertexCount,
      triangleCount,
      spin: spec.spin,
      doubleSided: false,
      facing: spec.drawMode === 'billb' ? 'camera' : 'world',
      // Convenience raw-size / pick aliases (also present in size/pick).
      widthRaw: spec.widthRaw,
      heightRaw: spec.heightRaw,
      depthRaw: spec.depthRaw,
      pickRadiusRaw: spec.pickRadiusRaw,
      pickHeightRaw: spec.pickHeightRaw,
      size: {
        widthRaw: spec.widthRaw,
        heightRaw: spec.heightRaw,
        depthRaw: spec.depthRaw,
        yOffsetRaw: 0,
      },
      boundsRaw: boundsForSpec(spec),
      pick: {
        radiusRaw: spec.pickRadiusRaw,
        heightRaw: spec.pickHeightRaw,
        yOffsetRaw: 0,
      },
      description: spec.description,
    };
    if (spec.placementSelector) entry.placementSelector = { ...spec.placementSelector };
    out[spec.key] = entry;
  }
  return out;
}

export const ENTITY_TYPES = Object.freeze(staticEntityTypes());

function cloneEntityTypes() {
  // Deep clone plain metadata so callers cannot mutate the exported constant.
  return JSON.parse(JSON.stringify(ENTITY_TYPES));
}

// ------------------------------------------------------------------ helpers

function assertFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`${label} not found: ${filePath}`);
  }
}

function resolveMapManifest(mapManifest) {
  if (mapManifest == null) return null;
  if (typeof mapManifest === 'string') {
    if (!fs.existsSync(mapManifest)) throw new Error(`Map manifest not found: ${mapManifest}`);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(mapManifest, 'utf8'));
    } catch (err) {
      throw new Error(`Failed to parse map manifest ${mapManifest}: ${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object') throw new Error(`Invalid map manifest JSON: ${mapManifest}`);
    return parsed;
  }
  if (typeof mapManifest !== 'object' || Array.isArray(mapManifest)) {
    throw new Error('options.mapManifest must be a manifest object or path');
  }
  return mapManifest;
}

function parseVtxArrayFromSource(source, arrayName) {
  const start = source.indexOf(arrayName + '[] = {');
  if (start < 0) throw new Error(`Missing Vtx array ${arrayName} in star model source`);
  const end = source.indexOf('};', start);
  if (end < 0) throw new Error(`Unterminated Vtx array ${arrayName}`);
  const bodyText = source.slice(start, end);
  const re = /\{\{\{\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\s*\}\s*,\s*\d+\s*,\s*\{\s*(-?\d+),\s*(-?\d+)\s*\}\s*,\s*\{([^}]*)\}\s*\}\s*\},?/g;
  const verts = [];
  let m;
  while ((m = re.exec(bodyText))) {
    verts.push({ x: Number(m[1]), y: Number(m[2]), z: Number(m[3]), s: Number(m[4]), t: Number(m[5]) });
  }
  if (!verts.length) throw new Error(`No Vtx entries parsed for ${arrayName}`);
  return verts;
}

// Collect triangle vertices from a display list, tracking the 32-entry vertex
// buffer loaded by gsSPVertex calls (same semantics as geometry.mjs).
function parseDisplayListTriangles(source, dlName, arraysByName) {
  const start = source.indexOf(dlName + '[] = {');
  if (start < 0) throw new Error(`Missing display list ${dlName} in star model source`);
  const end = source.indexOf('};', start);
  if (end < 0) throw new Error(`Unterminated display list ${dlName}`);
  const bodyText = source.slice(start, end);
  const re = /gsSPVertex\(\s*(\w+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)|gsSP2Triangles\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*[^,]+\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*[^)]+\)|gsSP1Triangle\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*[^)]+\)/g;
  const buffer = new Array(32).fill(null);
  const triangles = [];
  const addTriangle = (a, b, c) => {
    const corners = [a, b, c].map((idx) => {
      const v = buffer[idx];
      if (!v) throw new Error(`Triangle in ${dlName} references unloaded vertex ${idx}`);
      return v;
    });
    triangles.push(corners);
  };
  let m;
  while ((m = re.exec(bodyText))) {
    if (m[1] !== undefined) {
      const arr = arraysByName.get(m[1]);
      if (!arr) throw new Error(`Unknown Vtx array ${m[1]} in ${dlName}`);
      const count = Number(m[2]);
      const offset = Number(m[3]);
      if (offset + count > buffer.length) throw new Error(`gsSPVertex out of 32-entry buffer in ${dlName}`);
      for (let i = 0; i < count; i++) buffer[offset + i] = arr[i];
    } else if (m[4] !== undefined) {
      addTriangle(Number(m[4]), Number(m[5]), Number(m[6]));
      addTriangle(Number(m[7]), Number(m[8]), Number(m[9]));
    } else if (m[10] !== undefined) {
      addTriangle(Number(m[10]), Number(m[11]), Number(m[12]));
    }
  }
  return triangles;
}

function parseStarModel(modelSource) {
  const arraysByName = new Map();
  for (const name of [...STAR_BODY_ARRAYS, ...STAR_EYE_ARRAYS]) {
    arraysByName.set(name, parseVtxArrayFromSource(modelSource, name));
  }
  const bodyTriangles = parseDisplayListTriangles(modelSource, STAR_BODY_DL, arraysByName);
  const eyeTriangles = parseDisplayListTriangles(modelSource, STAR_EYE_DL, arraysByName);
  if (bodyTriangles.length !== 20) {
    throw new Error(`Expected 20 star body triangles, found ${bodyTriangles.length}`);
  }
  if (eyeTriangles.length !== 4) {
    throw new Error(`Expected 4 star eye triangles, found ${eyeTriangles.length}`);
  }
  const bodyVerts = [...arraysByName.values()].slice(0, STAR_BODY_ARRAYS.length).flat();
  return { bodyVerts, bodyTriangles, eyeTriangles };
}

// Offline orthographic front-view rasterizer for the SM64 star model.
// View is from +Z looking toward -Z (the side with the eye quads at z 63..96),
// +Y up. Deterministic nearest-neighbour sampling, z-buffer and alpha test.
function renderStarSprite(starModel, starSurface, starEye, size = 64) {
  const { bodyVerts, bodyTriangles, eyeTriangles } = starModel;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const v of bodyVerts) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }
  const span = Math.max(maxX - minX, maxY - minY);
  const scale = (size - 4) / span;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const project = (v) => [size / 2 + (v.x - cx) * scale, size / 2 - (v.y - cy) * scale, v.z];

  const rgba = new Uint8Array(size * size * 4);
  const zbuf = new Float32Array(size * size).fill(-1e9);

  const sample = (tex, u, v) => {
    const tx = Math.min(tex.width - 1, Math.max(0, Math.round(u * (tex.width - 1))));
    const ty = Math.min(tex.height - 1, Math.max(0, Math.round(v * (tex.height - 1))));
    const i = (ty * tex.width + tx) * 4;
    return [tex.rgba[i], tex.rgba[i + 1], tex.rgba[i + 2], tex.rgba[i + 3]];
  };

  const raster = (triP, colorFn, alphaTest) => {
    const [p0, p1, p2] = triP;
    const minPX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0])));
    const maxPX = Math.min(size - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
    const minPY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1])));
    const maxPY = Math.min(size - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));
    const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
    if (Math.abs(area) < 1e-9) return;
    for (let y = minPY; y <= maxPY; y++) {
      for (let x = minPX; x <= maxPX; x++) {
        const px = x + 0.5, py = y + 0.5;
        const w0 = ((p1[0] - px) * (p2[1] - py) - (p2[0] - px) * (p1[1] - py)) / area;
        const w1 = ((p2[0] - px) * (p0[1] - py) - (p0[0] - px) * (p2[1] - py)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const z = w0 * p0[2] + w1 * p1[2] + w2 * p2[2];
        const idx = y * size + x;
        if (z <= zbuf[idx]) continue;
        const color = colorFn(w0, w1, w2);
        if (!color) continue;
        if (alphaTest && color[3] < 128) continue;
        zbuf[idx] = z;
        const o = idx * 4;
        if (color[3] >= 250) {
          rgba[o] = color[0]; rgba[o + 1] = color[1]; rgba[o + 2] = color[2]; rgba[o + 3] = 255;
        } else {
          const a = color[3] / 255;
          rgba[o] = Math.round(color[0] * a + rgba[o] * (1 - a));
          rgba[o + 1] = Math.round(color[1] * a + rgba[o + 1] * (1 - a));
          rgba[o + 2] = Math.round(color[2] * a + rgba[o + 2] * (1 - a));
          rgba[o + 3] = 255;
        }
      }
    }
  };

  // Body: star_surface RGBA16 sampled with a screen-space environment-map
  // approximation (the N64 model uses G_TEXTURE_GEN with star_surface), lifted
  // slightly toward the characteristic SM64 star yellow.
  for (const tri of bodyTriangles) {
    const p = tri.map(project);
    raster(p, (w0, w1, w2) => {
      const sx = (p[0][0] * w0 + p[1][0] * w1 + p[2][0] * w2) / size;
      const sy = (p[0][1] * w0 + p[1][1] * w1 + p[2][1] * w2) / size;
      const u = Math.min(1, Math.max(0, (sx - 0.08) / 0.84));
      const v = Math.min(1, Math.max(0, (sy - 0.08) / 0.84));
      const c = sample(starSurface, u, v);
      return [
        Math.min(255, Math.round(c[0] + 8)),
        Math.min(255, Math.round(c[1] + 8)),
        c[2],
        255,
      ];
    }, false);
  }

  // Eyes: star_eye RGBA16 alpha-tested overlay on the two eye quads, UV from
  // the Vtx tc values (s10.5, 0..992 across the 32x32 texture).
  for (const tri of eyeTriangles) {
    const p = tri.map(project);
    raster(p, (w0, w1, w2) => {
      const s = w0 * tri[0].s + w1 * tri[1].s + w2 * tri[2].s;
      const t = w0 * tri[0].t + w1 * tri[1].t + w2 * tri[2].t;
      return sample(starEye, s / 992, t / 992);
    }, true);
  }

  return { width: size, height: size, rgba };
}

// Bob-omb composite: body billboard quads cover -49..49 x -49..49 in model
// space (left_side on the -x half, right_side on the +x half); the eyes quad
// spans z -49..50 and y -47..32 (32x32 eyes texture). Mapping both into a
// 64x64 sprite puts the eyes at full width, rows round((49-32)/98*64)=11 to
// round((49+47)/98*64)=63, i.e. x 0..64, y 11..63 (64x52).
function buildBobombComposite(left, right, eyes) {
  const W = 64, H = 64;
  if (left.width !== 32 || left.height !== 64 || right.width !== 32 || right.height !== 64) {
    throw new Error('Expected 32x64 bob-omb side textures');
  }
  if (eyes.width !== 32 || eyes.height !== 32) throw new Error('Expected 32x32 bob-omb eyes texture');
  const out = new Uint8Array(W * H * 4);
  const blit = (tex, destX, destY) => {
    for (let y = 0; y < tex.height; y++) {
      for (let x = 0; x < tex.width; x++) {
        const i = (y * tex.width + x) * 4;
        if (tex.rgba[i + 3] === 0) continue;
        const o = ((destY + y) * W + destX + x) * 4;
        out[o] = tex.rgba[i];
        out[o + 1] = tex.rgba[i + 1];
        out[o + 2] = tex.rgba[i + 2];
        out[o + 3] = 255;
      }
    }
  };
  blit(left, 0, 0);
  blit(right, 32, 0);
  const eyeRect = { x: 0, y: 11, w: 64, h: 52 };
  for (let y = 0; y < eyeRect.h; y++) {
    for (let x = 0; x < eyeRect.w; x++) {
      const sx = Math.min(eyes.width - 1, Math.floor((x * eyes.width) / eyeRect.w));
      const sy = Math.min(eyes.height - 1, Math.floor((y * eyes.height) / eyeRect.h));
      const i = (sy * eyes.width + sx) * 4;
      if (eyes.rgba[i + 3] === 0) continue;
      const o = ((eyeRect.y + y) * W + eyeRect.x + x) * 4;
      out[o] = eyes.rgba[i];
      out[o + 1] = eyes.rgba[i + 1];
      out[o + 2] = eyes.rgba[i + 2];
      out[o + 3] = 255;
    }
  }
  return { width: W, height: H, rgba: out };
}

function tintCoin(source, tint) {
  const out = new Uint8Array(source.rgba.length);
  for (let i = 0; i < source.rgba.length; i += 4) {
    const intensity = source.rgba[i]; // IA16 decode stores intensity in r,g,b
    const alpha = source.rgba[i + 3];
    out[i] = Math.round((intensity * tint[0]) / 255);
    out[i + 1] = Math.round((intensity * tint[1]) / 255);
    out[i + 2] = Math.round((intensity * tint[2]) / 255);
    out[i + 3] = alpha;
  }
  return { width: source.width, height: source.height, rgba: out };
}

// ------------------------------------------------------------------ geometry builders

function vecCross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function vecSub(a, b) {
  return [a.x - b.x, a.y - b.y, a.z - b.z];
}

function vecDot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function checkQ88(value, label) {
  if (!Number.isInteger(value) || value < -32768 || value > 32767) {
    throw new Error(`${label} out of i16 Q8.8 range: ${value}`);
  }
  return value;
}

function buildQuadGeometry(widthRaw, heightRaw, texWidth, texHeight) {
  if (!Number.isInteger(widthRaw) || !Number.isInteger(heightRaw) || widthRaw <= 0 || heightRaw <= 0) {
    throw new Error(`Invalid billboard quad size ${widthRaw}x${heightRaw}`);
  }
  if (widthRaw % 2 !== 0) throw new Error(`Billboard width must have even raw half-extents: ${widthRaw}`);
  const hx = widthRaw / 2;
  const h = heightRaw;
  const vertices = [
    { x: checkQ88(-hx, 'quad x0'), y: 0, z: 0 },
    { x: checkQ88(hx, 'quad x1'), y: 0, z: 0 },
    { x: checkQ88(hx, 'quad x2'), y: checkQ88(h, 'quad y1'), z: 0 },
    { x: checkQ88(-hx, 'quad x3'), y: checkQ88(h, 'quad y1'), z: 0 },
  ];
  const uMax = texWidth * UV_TEXEL;
  const vMax = texHeight * UV_TEXEL;
  // Corner UVs: BL, BR, TR, TL. V=0 is the texture top row.
  const cornerUv = [
    [0, vMax],
    [uMax, vMax],
    [uMax, 0],
    [0, 0],
  ];
  const triangles = [];
  const uvs = [];
  const addTri = (a, b, c) => {
    triangles.push({ indices: [a, b, c], rgb: [255, 255, 255] });
    for (const k of [a, b, c]) uvs.push(cornerUv[k][0] & 0xffff, cornerUv[k][1] & 0xffff);
  };
  // Front face with local -Z normal: BL, BR, TR and BL, TR, TL. This is the
  // same triangle order as the verified BILLB tree/signpost cards.
  addTri(0, 1, 2);
  addTri(0, 2, 3);
  return { vertices, triangles, uvs, textured: true };
}

function buildCubeGeometry(sizeX, sizeY, sizeZ, texWidth, texHeight) {
  if (!(sizeX > 0 && sizeY > 0 && sizeZ > 0)) {
    throw new Error(`Invalid cube size ${sizeX}x${sizeY}x${sizeZ}`);
  }
  const hx = sizeX / 2, hz = sizeZ / 2, h = sizeY;
  const P = [
    [-hx, 0, -hz],       // 0
    [hx, 0, -hz],        // 1
    [hx, h, -hz],        // 2
    [-hx, h, -hz],       // 3
    [-hx, 0, hz],        // 4
    [hx, 0, hz],         // 5
    [hx, h, hz],         // 6
    [-hx, h, hz],        // 7
  ].map((p) => p.map((v, i) => checkQ88(v, `cube coord ${i}`)));
  // Face vertex indices and outward normals follow the verified cube layout
  // in tools/make-3d-arena-demo.mjs (addBox faces).
  const faces = [
    { name: '+x', want: [1, 0, 0], idx: [1, 2, 6, 5] },
    { name: '-x', want: [-1, 0, 0], idx: [0, 4, 7, 3] },
    { name: '+y', want: [0, 1, 0], idx: [3, 7, 6, 2] },
    { name: '-y', want: [0, -1, 0], idx: [0, 1, 5, 4] },
    { name: '+z', want: [0, 0, 1], idx: [4, 5, 6, 7] },
    { name: '-z', want: [0, 0, -1], idx: [0, 3, 2, 1] },
  ];
  const uMax = texWidth * UV_TEXEL;
  const vMax = texHeight * UV_TEXEL;
  const vertices = [];
  const triangles = [];
  const uvs = [];
  for (const face of faces) {
    const base = vertices.length;
    const faceUvs = [];
    for (const origIdx of face.idx) {
      const p = P[origIdx];
      vertices.push({ x: p[0], y: p[1], z: p[2] });
      const [x, y, z] = p;
      let u, v;
      if (face.name === '+x' || face.name === '-x') {
        u = (z + hz) / sizeZ;
        v = (h - y) / h;
      } else if (face.name === '+z') {
        u = (x + hx) / sizeX;
        v = (h - y) / h;
      } else if (face.name === '-z') {
        u = (hx - x) / sizeX;
        v = (h - y) / h;
      } else {
        // top/bottom: x across, z down
        u = (x + hx) / sizeX;
        v = (z + hz) / sizeZ;
      }
      faceUvs.push([Math.round(u * uMax) & 0xffff, Math.round(v * vMax) & 0xffff]);
    }
    const quad = [base, base + 1, base + 2, base + 3];
    const addFaceTri = (a, b, c) => {
      const pa = vertices[a], pb = vertices[b], pc = vertices[c];
      // Same winding check as the verified demo MeshBuilder.addTri.
      const n = vecCross(vecSub(pc, pa), vecSub(pb, pa));
      if (vecDot(n, face.want) < 0) {
        const t = b; b = c; c = t;
      }
      triangles.push({ indices: [a, b, c], rgb: [255, 255, 255] });
      const uvA = faceUvs[a - base], uvB = faceUvs[b - base], uvC = faceUvs[c - base];
      uvs.push(uvA[0] & 0xffff, uvA[1] & 0xffff, uvB[0] & 0xffff, uvB[1] & 0xffff, uvC[0] & 0xffff, uvC[1] & 0xffff);
    };
    addFaceTri(quad[0], quad[1], quad[2]);
    addFaceTri(quad[0], quad[2], quad[3]);
  }
  return { vertices, triangles, uvs, textured: true };
}

// ------------------------------------------------------------------ counts

function placementHaystack(p) {
  const bits = [];
  if (p.macro) bits.push(p.macro.preset, p.macro.model, p.macro.behavior);
  if (p.script) bits.push(p.script.behavior, p.script.model);
  return bits.filter((v) => typeof v === 'string').join(' ').toLowerCase();
}

function classifyStack(placements, entityTypes) {
  const selectedByType = {};
  for (const key of Object.keys(entityTypes)) selectedByType[key] = 0;
  const yellowCoinFormations = [];
  const yellowCoinSingles = [];
  const goombaTripletSpawners = [];
  const goombaSingles = [];
  const hiddenRedCoinStars = [];
  const starPlacements = [];
  const heartPlacements = [];
  const oneUpPlacements = [];

  for (const p of placements) {
    if (!p || typeof p !== 'object' || typeof p.typeKey !== 'string') {
      throw new Error('mapManifest placements entries must be objects with a string typeKey');
    }
    const tk = p.typeKey;
    if (tk === 'YELLOW_COIN') {
      selectedByType.yellowCoin++;
      const hay = placementHaystack(p);
      if (/yellow_coin_1|yellowcoin/.test(hay) && !/formation|ring|line/.test(hay)) {
        yellowCoinSingles.push(p.index);
      } else {
        yellowCoinFormations.push(p.index);
      }
    } else if (tk === 'RED_COIN') {
      selectedByType.redCoin++;
    } else if (tk === 'BOBOMB') {
      selectedByType.bobomb++;
    } else if (tk === 'GOOMBA') {
      selectedByType.goomba++;
      if (/triplet/.test(placementHaystack(p))) goombaTripletSpawners.push(p.index);
      else goombaSingles.push(p.index);
    } else if (tk === 'BREAKABLE_BOX') {
      selectedByType.breakableBox++;
    } else if (tk === 'ONE_UP_HEART') {
      const hay = placementHaystack(p);
      if (/1up|1_up|model_1up/.test(hay) && !/heart/.test(hay)) {
        selectedByType.oneUp++;
        oneUpPlacements.push(p.index);
      } else {
        selectedByType.heart++;
        heartPlacements.push(p.index);
      }
    } else if (tk === 'STAR') {
      selectedByType.star++;
      starPlacements.push(p.index);
    } else if (tk === 'HIDDEN_RED_COIN_STAR') {
      // Hidden red-coin star shares the star sprite and is counted toward the
      // star entity total as well as tracked separately.
      selectedByType.star++;
      hiddenRedCoinStars.push(p.index);
      starPlacements.push(p.index);
    }
  }
  return {
    selectedByType,
    yellowCoinFormations: yellowCoinFormations.length,
    yellowCoinSingles: yellowCoinSingles.length,
    yellowCoinFormationIndices: yellowCoinFormations.slice().sort((a, b) => a - b),
    yellowCoinSingleIndices: yellowCoinSingles.slice().sort((a, b) => a - b),
    goombaTripletSpawners: goombaTripletSpawners.length,
    goombaTripletSpawnerIndices: goombaTripletSpawners.slice().sort((a, b) => a - b),
    goombaSingles: goombaSingles.length,
    hiddenRedCoinStar: hiddenRedCoinStars.length,
    hiddenRedCoinStarIndices: hiddenRedCoinStars.slice().sort((a, b) => a - b),
    starIndices: starPlacements.slice().sort((a, b) => a - b),
    oneUpIndices: oneUpPlacements.slice().sort((a, b) => a - b),
    heartIndices: heartPlacements.slice().sort((a, b) => a - b),
  };
}

function deriveCounts(mapManifest, entityTypes) {
  if (!mapManifest) {
    const selectedByType = {};
    for (const key of Object.keys(entityTypes)) selectedByType[key] = 0;
    return {
      source: null,
      totalPlacements: 0,
      selectedByType,
      yellowCoinFormations: 0,
      yellowCoinSingles: 0,
      goombaTripletSpawners: 0,
      hiddenRedCoinStar: 0,
      notes: ['No mapManifest supplied; selected placement counts unavailable.'],
    };
  }
  if (!Array.isArray(mapManifest.placements)) {
    throw new Error('mapManifest is missing placements array');
  }
  const c = classifyStack(mapManifest.placements, entityTypes);
  return {
    source: 'mapManifest.placements',
    schema: typeof mapManifest.schema === 'string' ? mapManifest.schema : null,
    totalPlacements: mapManifest.placements.length,
    selectedByType: c.selectedByType,
    yellowCoinFormations: c.yellowCoinFormations,
    yellowCoinSingles: c.yellowCoinSingles,
    yellowCoinFormationIndices: c.yellowCoinFormationIndices,
    yellowCoinSingleIndices: c.yellowCoinSingleIndices,
    goombaTripletSpawners: c.goombaTripletSpawners,
    goombaTripletSpawnerIndices: c.goombaTripletSpawnerIndices,
    goombaSingles: c.goombaSingles,
    hiddenRedCoinStar: c.hiddenRedCoinStar,
    hiddenRedCoinStarIndices: c.hiddenRedCoinStarIndices,
    starIndices: c.starIndices,
    oneUpIndices: c.oneUpIndices,
    heartIndices: c.heartIndices,
    notes: [
      'YELLOW_COIN placements are coin formations (rings/lines) except macro_yellow_coin_1 single coins; runtime expands formations into individual coin entities.',
      'GOOMBA entries with macro_goomba_triplet_spawner spawn three goombas each; runtime expands the spawner.',
      'ONE_UP_HEART type id 13 covers both 1-up (MODEL_1UP/bhv1Up/macro_1up) and recovery heart (MODEL_HEART/bhvRecoveryHeart/macro_recovery_heart).',
      'STAR total includes HIDDEN_RED_COIN_STAR (type id 4), which shares the star sprite.',
    ],
  };
}

// ------------------------------------------------------------------ main loader

export function loadEntityAssets(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('loadEntityAssets requires an options object');
  }
  const mapManifest = resolveMapManifest(options.mapManifest);
  if (mapManifest && !Array.isArray(mapManifest.placements)) {
    throw new Error('mapManifest is missing placements array');
  }

  const decompDir = path.resolve(options.decompDir || DEFAULT_DECOMP);
  if (!fs.existsSync(decompDir) || !fs.statSync(decompDir).isDirectory()) {
    throw new Error(`SM64 decomp directory not found: ${decompDir}`);
  }
  const romPath = path.resolve(options.romPath || path.join(decompDir, 'Super Mario 64 (USA).z64'));
  assertFile(romPath, 'SM64 ROM');
  const assetsPath = path.join(decompDir, 'assets.json');
  assertFile(assetsPath, 'SM64 assets.json');

  const modelFiles = {};
  const textureSymbolsByAsset = new Map();
  for (const [key, rel] of Object.entries(DECOMP_MODEL_FILES)) {
    const abs = path.join(decompDir, rel);
    assertFile(abs, `SM64 decomp model source (${key})`);
    modelFiles[key] = abs;
    const includes = parseTextureIncludes(fs.readFileSync(abs, 'utf8'));
    for (const [symbol, asset] of includes) {
      if (!textureSymbolsByAsset.has(asset)) textureSymbolsByAsset.set(asset, []);
      const list = textureSymbolsByAsset.get(asset);
      if (!list.includes(symbol)) list.push(symbol);
    }
  }
  for (const list of textureSymbolsByAsset.values()) list.sort();

  const rom = fs.readFileSync(romPath);
  const romInfo = verifyRom(rom);
  const romSha1 = romInfo.sha1;
  const { file: assetsFile, assets } = parseAssetsJson(decompDir);
  const getMio0 = loadMio0Cache(rom);

  const assetCache = new Map();
  const resolveAsset = (assetKey) => {
    if (assetCache.has(assetKey)) return assetCache.get(assetKey);
    if (!Object.prototype.hasOwnProperty.call(assets, assetKey)) {
      throw new Error(`Asset not in assets.json: ${assetKey}`);
    }
    const bytes = getAssetBytes(rom, assets, assetKey, getMio0);
    const isIa = /\.ia16\.png$/i.test(assetKey);
    const format = isIa ? 'IA16' : 'RGBA16';
    const decoded = decodeTexture(assetKey, bytes, isIa ? 'IA' : 'RGBA');
    if (decoded.rgba.length !== decoded.width * decoded.height * 4) {
      throw new Error(`Decoded texture size mismatch for ${assetKey}`);
    }
    const symbols = textureSymbolsByAsset.get(assetKey) || [];
    if (!symbols.length) throw new Error(`No decomp display-list texture symbol found for ${assetKey}`);
    const info = {
      assetKey,
      symbol: symbols[0],
      symbols: symbols.slice(),
      format,
      width: decoded.width,
      height: decoded.height,
      sourceBytes: bytes.size,
      sourcePositions: bytes.positions,
      rgba: decoded.rgba,
      rgbaSha256: sha256(decoded.rgba),
    };
    assetCache.set(assetKey, info);
    return info;
  };

  // Star model geometry (real decomp Vtx arrays + display lists).
  const starModelSource = fs.readFileSync(modelFiles.star, 'utf8');
  const starModel = parseStarModel(starModelSource);

  // ---------------------------------------------------------------- textures
  const bankParts = [];
  const textureManifest = [];
  const textureManifestByKey = new Map();
  let textureOffset = 0;
  for (const spec of ENTITY_SPECS) {
    const texSpec = spec.texture;
    let derived;
    let sourceAssets;
    let derivation;
    let primaryAsset;
    if (texSpec.kind === 'coinTint') {
      const src = resolveAsset(texSpec.asset);
      if (src.width !== 32 || src.height !== 32) throw new Error(`Expected 32x32 coin texture, got ${src.width}x${src.height}`);
      if (src.format !== 'IA16') throw new Error(`Coin texture must be IA16: ${src.assetKey}`);
      const tinted = tintCoin(src, texSpec.tint);
      derived = { width: tinted.width, height: tinted.height, rgba: tinted.rgba };
      sourceAssets = [src];
      derivation = 'ia16-tinted';
      primaryAsset = texSpec.asset;
    } else if (texSpec.kind === 'raw') {
      const src = resolveAsset(texSpec.asset);
      derived = { width: src.width, height: src.height, rgba: src.rgba.slice() };
      sourceAssets = [src];
      // Textures with an alpha channel (any transparent texel) use transparent
      // color key 255; opaque textures (box cork, goomba face) do not.
      derivation = 'raw-rgba16';
      primaryAsset = texSpec.asset;
    } else if (texSpec.kind === 'bobombComposite') {
      const left = resolveAsset(texSpec.assets[0]);
      const right = resolveAsset(texSpec.assets[1]);
      const eyes = resolveAsset(texSpec.assets[2]);
      derived = buildBobombComposite(left, right, eyes);
      sourceAssets = [left, right, eyes];
      derivation = 'composite-rgba16';
      primaryAsset = texSpec.assets[0];
    } else if (texSpec.kind === 'starRender') {
      const surface = resolveAsset(texSpec.assets[0]);
      const eye = resolveAsset(texSpec.assets[1]);
      if (surface.width !== 32 || surface.height !== 32 || eye.width !== 32 || eye.height !== 32) {
        throw new Error('Expected 32x32 star_surface and star_eye textures');
      }
      const rendered = renderStarSprite(starModel, surface, eye, 64);
      derived = rendered;
      sourceAssets = [surface, eye];
      derivation = 'offline-render-rgba16';
      primaryAsset = texSpec.assets[0];
    } else {
      throw new Error(`Unknown texture kind ${texSpec.kind}`);
    }
    if (derived.width * derived.height * 4 !== derived.rgba.length) {
      throw new Error(`Derived texture size mismatch for ${spec.key}`);
    }
    const packed = packTexture8bpp(derived.width, derived.height, derived.rgba);
    const parsed = AssetCore.parseTexpolyBlock(packed.bytes, 0);
    if (!parsed.ok) throw new Error(`Generated invalid texture block for ${spec.key}: ${parsed.error}`);
    if (parsed.bpp !== 8 || parsed.width !== derived.width || parsed.height !== derived.height) {
      throw new Error(`Packed texture block metadata mismatch for ${spec.key}`);
    }
    if (textureOffset + packed.bytes.length > 65536) {
      throw new Error(`Entity texture bank exceeds 64 KB at ${spec.key}`);
    }
    const colorKey = packed.meta && packed.meta.transparentIndex !== undefined
      ? packed.meta.transparentIndex
      : null;
    if ((parsed.transparentIndex ?? null) !== colorKey) {
      throw new Error(`Texture color key mismatch for ${spec.key}`);
    }
    const symbols = [];
    for (const src of sourceAssets) {
      for (const s of src.symbols) if (!symbols.includes(s)) symbols.push(s);
    }
    symbols.sort();
    const block = {
      key: spec.key,
      typeKeys: [...spec.typeKeys],
      asset: primaryAsset,
      assets: sourceAssets.map((a) => a.assetKey),
      symbols,
      sourceFormat: sourceAssets[0].format,
      derivation,
      width: derived.width,
      height: derived.height,
      offset: textureOffset,
      length: packed.bytes.length,
      headerByte0: packed.bytes[0],
      colorKey,
      stats: packed.stats,
      blockSha256: sha256(packed.bytes),
      rgbaSha256: sha256(derived.rgba),
      sourceAssets: sourceAssets.map((a) => ({
        asset: a.assetKey,
        symbol: a.symbol,
        symbols: a.symbols.slice(),
        format: a.format,
        width: a.width,
        height: a.height,
        sourceBytes: a.sourceBytes,
        sourcePositions: a.sourcePositions,
        rgbaSha256: a.rgbaSha256,
      })),
    };
    bankParts.push(packed.bytes);
    textureOffset += packed.bytes.length;
    textureManifest.push(block);
    textureManifestByKey.set(spec.key, block);
  }
  const textureBank = new Uint8Array(textureOffset);
  {
    let p = 0;
    for (const part of bankParts) { textureBank.set(part, p); p += part.length; }
    if (p !== textureBank.length) throw new Error('Entity texture bank assembly length mismatch');
  }

  // Validate the assembled texture bank block-by-block (sequential, exact).
  {
    let expectedOffset = 0;
    for (const block of textureManifest) {
      if (block.offset !== expectedOffset) {
        throw new Error(`Texture block ${block.key} offset ${block.offset} != expected ${expectedOffset}`);
      }
      const slice = textureBank.subarray(block.offset, block.offset + block.length);
      if (slice.length !== block.length) throw new Error(`Texture block ${block.key} extends past bank`);
      const parsed = AssetCore.parseTexpolyBlock(slice, 0);
      if (!parsed.ok) throw new Error(`Invalid packed texture block for ${block.key}: ${parsed.error}`);
      if (sha256(slice) !== block.blockSha256) throw new Error(`Texture block hash mismatch for ${block.key}`);
      if (block.headerByte0 !== slice[0]) throw new Error(`Texture block header byte mismatch for ${block.key}`);
      if (parsed.width !== block.width || parsed.height !== block.height || parsed.bpp !== 8) {
        throw new Error(`Texture block dimensions mismatch for ${block.key}`);
      }
      if ((parsed.transparentIndex ?? null) !== block.colorKey) {
        throw new Error(`Texture block transparent index mismatch for ${block.key}`);
      }
      expectedOffset += block.length;
    }
    if (expectedOffset !== textureBank.length) {
      throw new Error(`Texture bank length ${textureBank.length} != summed block lengths ${expectedOffset}`);
    }
  }

  // ---------------------------------------------------------------- geometry
  const slotGroups = [];
  for (const spec of ENTITY_SPECS) {
    const block = textureManifestByKey.get(spec.key);
    const geometry = spec.geometry === 'cube'
      ? buildCubeGeometry(spec.widthRaw, spec.heightRaw, spec.depthRaw, block.width, block.height)
      : buildQuadGeometry(spec.widthRaw, spec.heightRaw, block.width, block.height);
    slotGroups.push({ name: spec.key, geometry });
  }
  const layoutList = slotGroups.map(() => ({}));
  const geometryPayload = packGeometryPayload(slotGroups, layoutList);
  if (geometryPayload.length > 65536) {
    throw new Error(`Entity geometry payload ${geometryPayload.length} exceeds 65536 bytes`);
  }
  const geometryLayout = {};
  for (let i = 0; i < ENTITY_SPECS.length; i++) {
    const spec = ENTITY_SPECS[i];
    const geom = slotGroups[i].geometry;
    const l = layoutList[i];
    const layout = {
      vertexOffset: l.vertexOffset,
      triangleOffset: l.triangleOffset,
      uvOffset: l.uvOffset,
      vertexCount: geom.vertices.length,
      triangleCount: geom.triangles.length,
      vertexBytes: geom.vertices.length * VERTEX_BYTES,
      triangleBytes: l.triangleBytes,
      uvBytes: l.uvBytes,
      endOffset: l.endOffset,
    };
    if (layout.vertexBytes !== l.triangleOffset - l.vertexOffset) {
      throw new Error(`Geometry layout vertex bytes mismatch for ${spec.key}`);
    }
    if (layout.triangleBytes !== layout.triangleCount * TRIANGLE_BYTES) {
      throw new Error(`Geometry layout triangle bytes mismatch for ${spec.key}`);
    }
    if (layout.uvBytes !== layout.triangleCount * UV_BYTES) {
      throw new Error(`Geometry layout UV bytes mismatch for ${spec.key}`);
    }
    if (geom.uvs.length !== layout.triangleCount * 6) {
      throw new Error(`Geometry UV corner count mismatch for ${spec.key}`);
    }
    // Validate vertex/triangle/UV ranges and re-decode from the packed payload.
    const block = textureManifestByKey.get(spec.key);
    const maxU = block.width * UV_TEXEL;
    const maxV = block.height * UV_TEXEL;
    for (let t = 0; t < geom.triangles.length; t++) {
      const tri = geom.triangles[t];
      for (const idx of tri.indices) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= geom.vertices.length) {
          throw new Error(`Geometry triangle index ${idx} out of range for ${spec.key}`);
        }
      }
    }
    for (let k = 0; k < layout.uvBytes / 2; k++) {
      const value = geometryPayload[layout.uvOffset + k * 2] | (geometryPayload[layout.uvOffset + k * 2 + 1] << 8);
      if (value > 0x7fff) throw new Error(`Geometry UV negative/out-of-range for ${spec.key}`);
      const limit = k % 2 === 0 ? maxU : maxV;
      if (value > limit) {
        throw new Error(`Geometry UV ${value} exceeds ${limit} for ${spec.key}`);
      }
    }
    for (let v = 0; v < layout.vertexCount; v++) {
      for (let a = 0; a < 3; a++) {
        const off = layout.vertexOffset + v * VERTEX_BYTES + a * 2;
        const raw = geometryPayload[off] | (geometryPayload[off + 1] << 8);
        const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
        if (signed < -32768 || signed > 32767) throw new Error(`Geometry vertex out of range for ${spec.key}`);
      }
    }
    geometryLayout[spec.key] = layout;
  }
  // Sequential layout check.
  {
    let expected = 0;
    for (const spec of ENTITY_SPECS) {
      const l = geometryLayout[spec.key];
      if (l.vertexOffset !== expected) {
        throw new Error(`Geometry layout for ${spec.key} starts at ${l.vertexOffset}, expected ${expected}`);
      }
      expected = l.endOffset;
    }
    if (expected !== geometryPayload.length) {
      throw new Error(`Geometry payload length ${geometryPayload.length} != final endOffset ${expected}`);
    }
  }
  const geometrySha256 = sha256(geometryPayload);

  // ---------------------------------------------------------------- metadata
  const entityTypes = cloneEntityTypes();
  for (const spec of ENTITY_SPECS) {
    const entry = entityTypes[spec.key];
    const block = textureManifestByKey.get(spec.key);
    const layout = geometryLayout[spec.key];
    entry.texture = {
      bank: ENTITY_TEXTURE_BANK,
      offset: block.offset,
      length: block.length,
      width: block.width,
      height: block.height,
      sourceFormat: block.sourceFormat,
      colorKey: block.colorKey,
      headerByte0: block.headerByte0,
      blockSha256: block.blockSha256,
    };
    entry.geometry = {
      bank: ENTITY_GEOMETRY_BANK,
      ...layout,
      sha256: geometrySha256,
    };
    // Keep top-level counts in sync with the serialized layout.
    entry.vertexCount = layout.vertexCount;
    entry.triangleCount = layout.triangleCount;
  }

  const counts = deriveCounts(mapManifest, entityTypes);

  const entityAssets = ENTITY_SPECS.map((spec) => {
    const block = textureManifestByKey.get(spec.key);
    return {
      key: spec.key,
      typeKeys: [...spec.typeKeys],
      typeIds: [...spec.typeIds],
      drawMode: spec.drawMode,
      geometryShape: spec.geometry,
      asset: block.asset,
      assets: block.assets.slice(),
      symbols: block.symbols.slice(),
      sourceFormat: block.sourceFormat,
      derivation: block.derivation,
      width: block.width,
      height: block.height,
      textureBlockBytes: block.length,
      textureOffset: block.offset,
      colorKey: block.colorKey,
      size: { ...entityTypes[spec.key].size },
      pick: { ...entityTypes[spec.key].pick },
      description: spec.description,
    };
  });

  return {
    schema: ENTITY_TEXTURE_SCHEMA,
    version: ENTITY_TEXTURE_VERSION,
    sources: {
      romSha1,
      romSha256: romInfo.sha256,
      assetsFile,
      decompDir,
      note: 'Real SM64 decomp assets.json textures extracted from the verified US ROM. Coin sprites are coin_front IA16 tinted by SM64 coin vertex tints; bob-omb is a composite of the left/right side and eyes billboard textures; the star sprite is offline-rasterized from the real star model geometry (star/model.inc.c) with star_surface and star_eye textures. All other sprites use ROM RGBA16 textures directly.',
      modelFiles,
      starModel: {
        modelFile: modelFiles.star,
        bodyVertexArrays: [...STAR_BODY_ARRAYS],
        eyeVertexArrays: [...STAR_EYE_ARRAYS],
        bodyDisplayList: STAR_BODY_DL,
        eyeDisplayList: STAR_EYE_DL,
        bodyVertices: starModel.bodyVerts.length,
        bodyTriangles: starModel.bodyTriangles.length,
        eyeTriangles: starModel.eyeTriangles.length,
        spriteSize: 64,
        projection: 'orthographic front view from +Z, output 64x64 RGBA pixels',
      },
      entityAssets,
    },
    textureBank,
    textureManifest,
    geometryPayload,
    geometryLayout,
    geometrySha256,
    entityTypes,
    counts,
  };
}
