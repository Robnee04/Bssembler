// SM64 geo/display-list draw collection, material slots, texture bank and geometry payload.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { sha256, align2, countSourceMatches, readText } from './util.mjs';
import { MAX_SLOTS, ROM_BANK_SIZE } from './constants.mjs';
import {
  stripComments,
  parseVtxArray,
  parseGfxCalls,
  parseModelSource,
  resolveGeometrySymbols,
  parseGeoDisplayLists,
  parseTextureIncludes,
  num,
} from './decomp.mjs';
import { packTexture8bpp } from './encoders.mjs';
import { getAssetBytes, decodeTexture } from './assets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function quantizeQ88(sm64) {
  return Math.round(sm64 / 2);
}

// SM64 is right-handed while Bssembler's camera/projection is left-handed.
// Mirror world X after quantization (not before) so odd SM64 coordinates do
// not pick up a half-unit rounding asymmetry. Zero is normalized to avoid -0.
function quantizeMirroredXQ88(sm64) {
  const q = quantizeQ88(sm64);
  return q === 0 ? 0 : -q;
}

function mirrorYawByte(yawByte) {
  return (-yawByte) & 255;
}

function layerOrder(layer) {
  if (layer === 'LAYER_OPAQUE') return 0;
  if (layer === 'LAYER_TRANSPARENT_DECAL') return 1;
  if (layer === 'LAYER_ALPHA') return 2;
  return 3;
}

const DEFAULT_MATERIAL_POLICY = Object.freeze({
  excludeIA: true,
  excludeSymbols: Object.freeze(['generic_0900B000']),
});

// Traverses top-level display lists, collecting draw calls with state snapshots.
function collectModelDraws(modelName, model, geoEntries, options = {}) {
  const policy = options.materialPolicy || DEFAULT_MATERIAL_POLICY;
  const draws = [];
  const excluded = [];
  const baseline = () => ({
    cullBack: true,
    lighting: true,
    smooth: true,
    fog: false,
    fogColor: null,
    fogNear: null,
    fogFar: null,
    texEnabled: false,
    texSymbol: null,
    texFormat: null,
    combiner: null,
    clampS: false,
    clampT: false,
    tileLine: 0,
  });
  const state = baseline();
  const vtxBuffer = new Array(32).fill(null);
  const activeStack = new Set();
  let drawCount = 0;

  function execDisplayList(dlName, layer) {
    if (activeStack.has(dlName)) throw new Error('Cycle in display-list graph at ' + dlName);
    const calls = model.displayLists.get(dlName);
    if (!calls) throw new Error('Unknown display list ' + dlName + ' in ' + modelName);
    activeStack.add(dlName);
    for (const call of calls) {
      const a = call.args;
      switch (call.name) {
        case 'gsSPEndDisplayList':
          activeStack.delete(dlName);
          return;
        case 'gsSPDisplayList': {
          const target = String(a[0] || '').replace(/^&/, '').trim();
          if (!target) throw new Error('Empty gsSPDisplayList target in ' + dlName);
          execDisplayList(target, layer);
          break;
        }
        case 'gsDPSetTextureImage': {
          if (a.length < 4) throw new Error('Malformed gsDPSetTextureImage in ' + dlName);
          const fmtText = String(a[0]);
          const symbol = String(a[3]).replace(/^&/, '').trim();
          state.texFormat = /IA/.test(fmtText) ? 'IA' : /RGBA/.test(fmtText) ? 'RGBA' : fmtText;
          state.texSymbol = symbol;
          break;
        }
        case 'gsDPSetCombineMode':
          if (a.length < 1) throw new Error('Malformed gsDPSetCombineMode in ' + dlName);
          state.combiner = String(a[0]).trim();
          break;
        case 'gsSPTexture': {
          const last = String(a[a.length - 1] || '').trim();
          if (last === 'G_ON') state.texEnabled = true;
          else if (last === 'G_OFF') state.texEnabled = false;
          break;
        }
        case 'gsSPSetGeometryMode':
        case 'gsSPClearGeometryMode': {
          const set = call.name === 'gsSPSetGeometryMode';
          const argText = call.rawArgs;
          const flagRe = /G_[A-Z0-9_]+/g;
          let fm;
          while ((fm = flagRe.exec(argText))) {
            const flag = fm[0];
            if (flag === 'G_CULL_BACK' || flag === 'G_CULL_FRONT' || flag === 'G_CULL_BOTH') {
              if (flag === 'G_CULL_FRONT') state.cullBack = false;
              else state.cullBack = set;
            } else if (flag === 'G_LIGHTING') state.lighting = set;
            else if (flag === 'G_SHADING_SMOOTH') state.smooth = set;
            else if (flag === 'G_FOG') state.fog = set;
          }
          break;
        }
        case 'gsDPSetTile': {
          // (fmt, siz, line, tmem, tile, palette, cmt, maskt, shiftt, cms, masks, shifts)
          if (a.length >= 12) {
            const tile = String(a[4]).trim();
            if (tile === 'G_TX_RENDERTILE' || tile === '0') {
              state.clampT = /G_TX_CLAMP/.test(String(a[6]));
              state.clampS = /G_TX_CLAMP/.test(String(a[9]));
              state.tileLine = num(a[2]);
            }
          }
          break;
        }
        case 'gsDPSetFogColor': {
          if (a.length >= 3) {
            state.fogColor = [num(a[0]) & 255, num(a[1]) & 255, num(a[2]) & 255];
          }
          break;
        }
        case 'gsSPFogPosition': {
          if (a.length >= 2) {
            state.fogNear = num(a[0]);
            state.fogFar = num(a[1]);
          }
          break;
        }
        case 'gsSPVertex': {
          if (a.length < 3) throw new Error('Malformed gsSPVertex in ' + dlName);
          const arrName = String(a[0]).replace(/^&/, '').trim();
          const count = num(a[1]);
          const offset = num(a[2]);
          const arr = model.vtx.get(arrName);
          if (!arr) throw new Error('Unknown Vtx array ' + arrName + ' in ' + dlName);
          if (count < 0 || offset < 0 || offset + count > 32) {
            throw new Error('gsSPVertex out of 32-entry buffer in ' + dlName + ': ' + offset + '+' + count);
          }
          if (offset + count > arr.length) {
            throw new Error('gsSPVertex reads past ' + arrName + ' in ' + dlName + ': ' + offset + '+' + count + ' > ' + arr.length);
          }
          for (let i = 0; i < count; i++) vtxBuffer[offset + i] = arr[offset + i];
          break;
        }
        case 'gsSP1Triangle':
        case 'gsSP2Triangles': {
          const triples = call.name === 'gsSP1Triangle'
            ? [[num(a[0]), num(a[1]), num(a[2])]]
            : [[num(a[0]), num(a[1]), num(a[2])], [num(a[4]), num(a[5]), num(a[6])]];
          for (const idx of triples) {
            const verts = idx.map((i) => {
              const v = vtxBuffer[i];
              if (!v) throw new Error('Triangle references unloaded vertex ' + i + ' in ' + dlName);
              return v;
            });
            const snapshot = {
              layer,
              topDL: currentTopDL,
              dl: dlName,
              cullBack: state.cullBack,
              lighting: state.lighting,
              smooth: state.smooth,
              fog: state.fog,
              texEnabled: state.texEnabled,
              texSymbol: state.texEnabled ? state.texSymbol : null,
              texFormat: state.texEnabled ? state.texFormat : null,
              combiner: state.combiner,
              clampS: state.clampS,
              clampT: state.clampT,
              fogColor: state.fogColor,
              fogNear: state.fogNear,
              fogFar: state.fogFar,
            };
            if (!snapshot.texEnabled || !snapshot.texSymbol) {
              // Untextured geometry is supported (G_CC_SHADE -> MESHDEF), but
              // the current Bob-omb map has none at draw time.
            }
            const key = materialKeyFor(snapshot);
            const draw = {
              key,
              model: modelName,
              state: snapshot,
              verts: verts.map((v) => ({
                x: v.x, y: v.y, z: v.z, s: v.s, t: v.t,
                rgba: v.rgba.slice(),
              })),
            };
            if (isExcludedDraw(snapshot, policy)) {
              excluded.push(draw);
            } else {
              draws.push(draw);
            }
            drawCount++;
          }
          break;
        }
        case 'gsSPBranchList':
          throw new Error('gsSPBranchList is not supported by static model collection');
        default:
          // State/display commands not relevant to geometry conversion.
          break;
      }
    }
    activeStack.delete(dlName);
  }

  let currentTopDL = null;
  for (const entry of geoEntries) {
    currentTopDL = entry.dl;
    execDisplayList(entry.dl, entry.layer);
  }
  return { draws, excluded, totalTriangles: drawCount, allDisplayLists: model.displayLists.size, allVtxArrays: model.vtx.size };
}

function materialKeyFor(s) {
  const tex = s.texEnabled && s.texSymbol ? `${s.texSymbol}:${s.texFormat}` : 'untextured';
  return [
    'layer=' + s.layer,
    'tex=' + tex,
    'cc=' + s.combiner,
    'cull=' + (s.cullBack ? 1 : 0),
    'light=' + (s.lighting ? 1 : 0),
    'fog=' + (s.fog ? 1 : 0),
    // Shading smoothness is deliberately not part of the slot key: Bssembler
    // textured meshes use flat engine lighting, so splitting on it would waste
    // slots without changing output.
  ].join('|');
}

function isExcludedDraw(s, policy = DEFAULT_MATERIAL_POLICY) {
  if (policy.excludeIA && s.texFormat === 'IA') return true;
  const symbol = String(s.texSymbol || '');
  for (const rule of policy.excludeSymbols || []) {
    if (rule instanceof RegExp) {
      rule.lastIndex = 0;
      if (rule.test(symbol)) return true;
    } else if (String(rule).toLowerCase() === symbol.toLowerCase()) {
      return true;
    }
  }
  return false;
}

function averageColor(verts) {
  let r = 0, g = 0, b = 0;
  for (const v of verts) {
    r += v.rgba[0]; g += v.rgba[1]; b += v.rgba[2];
  }
  return [Math.round(r / verts.length), Math.round(g / verts.length), Math.round(b / verts.length)];
}

function uvRawForCorner(v, texInfo, state) {
  // SM64 tc is s10.5 (1 texel = 32 units); Bssembler UV is Q12.4 (1 texel = 16),
  // so raw = round(tc / 2). Texture rows are top-down in both formats: no V flip.
  let u = Math.round(v.s / 2);
  let vv = Math.round(v.t / 2);
  if (state.clampS) u = clamp(u, 0, (texInfo.width - 1) * 16);
  if (state.clampT) vv = clamp(vv, 0, (texInfo.height - 1) * 16);
  return [u & 0xffff, vv & 0xffff];
}

// Builds slot geometry tables from raw draws.
function buildSlotGeometry(group, texInfo, options = {}) {
  const mirrorX = options.mirrorX !== false;
  const vertexMap = new Map();
  const vertices = [];
  const triangles = [];
  const uvs = [];
  const textured = !!texInfo;
  const sourceTriangles = group.draws.length;
  const colorSource = [];
  for (const draw of group.draws) {
    const corners = draw.verts;
    const baseIdx = [];
    for (let i = 0; i < 3; i++) {
      const v = corners[i];
      const x = mirrorX ? quantizeMirroredXQ88(v.x) : quantizeQ88(v.x);
      const y = quantizeQ88(v.y), z = quantizeQ88(v.z);
      const key = x + ',' + y + ',' + z;
      let idx = vertexMap.get(key);
      if (idx === undefined) {
        idx = vertices.length;
        vertexMap.set(key, idx);
        vertices.push({ x, y, z });
      }
      baseIdx.push(idx);
    }
    const rgb = averageColor(corners);
    colorSource.push(rgb);
    // Mirroring X reverses geometric orientation relative to SM64, so the
    // unmirrored conversion (a,c,b) becomes Bssembler front (a,b,c). Two-sided
    // draws emit both windings so either face is visible.
    const front = mirrorX ? [0, 1, 2] : [0, 2, 1];
    const back = mirrorX ? [0, 2, 1] : [0, 1, 2];
    const windings = draw.state.cullBack ? [front] : [front, back];
    for (const w of windings) {
      triangles.push({
        indices: [baseIdx[w[0]], baseIdx[w[1]], baseIdx[w[2]]],
        rgb: rgb.slice(),
        state: draw.state,
      });
      if (textured) {
        for (const k of w) {
          const [u, v] = uvRawForCorner(corners[k], texInfo, draw.state);
          uvs.push(u, v);
        }
      }
    }
  }
  return { vertices, triangles, uvs, sourceTriangles, textured };
}

function encodeSlotPayload(geom, layout, payload, offset) {
  const align = (n) => (n + 1) & ~1;
  let p = offset;
  layout.vertexOffset = p;
  for (const v of geom.vertices) {
    const x = v.x & 0xffff, y = v.y & 0xffff, z = v.z & 0xffff;
    payload[p++] = x & 255; payload[p++] = (x >> 8) & 255;
    payload[p++] = y & 255; payload[p++] = (y >> 8) & 255;
    payload[p++] = z & 255; payload[p++] = (z >> 8) & 255;
  }
  p = align(p);
  layout.triangleOffset = p;
  let uvIndex = 0;
  for (const t of geom.triangles) {
    for (let i = 0; i < 3; i++) {
      const idx = t.indices[i] & 0xffff;
      payload[p++] = idx & 255; payload[p++] = (idx >> 8) & 255;
    }
    payload[p++] = t.rgb[0] & 255; payload[p++] = t.rgb[1] & 255; payload[p++] = t.rgb[2] & 255;
  }
  layout.triangleBytes = p - layout.triangleOffset;
  if (geom.textured) {
    p = align(p);
    layout.uvOffset = p;
    for (let i = 0; i + 1 < geom.uvs.length; i += 2) {
      const u = geom.uvs[i] & 0xffff, v = geom.uvs[i + 1] & 0xffff;
      payload[p++] = u & 255; payload[p++] = (u >> 8) & 255;
      payload[p++] = v & 255; payload[p++] = (v >> 8) & 255;
    }
    layout.uvBytes = p - layout.uvOffset;
  } else {
    layout.uvOffset = null;
    layout.uvBytes = 0;
  }
  layout.endOffset = p;
  return p;
}

function packGeometryPayload(slotGroups, layoutList) {
  // First pass computes layout sizes.
  let total = 0;
  for (const group of slotGroups) {
    const geom = group.geometry;
    let p = total;
    p += geom.vertices.length * 6;
    p = align2(p);
    p += geom.triangles.length * 9;
    if (geom.textured) {
      p = align2(p);
      p += geom.triangles.length * 12;
    }
    total = p;
  }
  const payload = new Uint8Array(total);
  let p = 0;
  for (let i = 0; i < slotGroups.length; i++) {
    const group = slotGroups[i];
    const layout = layoutList[i];
    p = encodeSlotPayload(group.geometry, layout, payload, p);
  }
  if (p !== payload.length) throw new Error('Payload layout mismatch: ' + p + ' vs ' + payload.length);
  return payload;
}

// -------------------------------------------------------------- input loading

function resolveTextureSymbol(symbol, format, inputs) {
  const { assets, getMio0, rom, textureIncludes } = inputs;
  let assetKey;
  if (textureIncludes.has(symbol)) {
    assetKey = textureIncludes.get(symbol);
  } else {
    const generic = inputs.genericTextures;
    if (!generic) throw new Error('Unknown texture symbol ' + symbol + ' (no generic texture rule configured)');
    const pattern = generic.symbolPattern || /^generic_0900([0-9A-Fa-f]{4})$/;
    const gm = new RegExp(pattern.source, pattern.flags.replace(/g/g, '')).exec(symbol);
    if (!gm) throw new Error('Unknown texture symbol ' + symbol);
    const hexPart = ('0900' + gm[1]).toUpperCase();
    const suffix = hexPart.slice(-5);
    const preferred = format === 'IA' ? 'ia16' : 'rgba16';
    const alternate = format === 'IA' ? 'rgba16' : 'ia16';
    const prefix = generic.assetPrefix;
    if (!prefix) throw new Error('Missing generic texture assetPrefix for symbol ' + symbol);
    const candidates = [
      `${prefix}.${suffix}.${preferred}.png`,
      `${prefix}.${suffix}.${alternate}.png`,
    ];
    assetKey = candidates.find((k) => Object.prototype.hasOwnProperty.call(assets, k));
    if (!assetKey) throw new Error('No generic ROM asset for texture ' + symbol + ' (' + candidates.join(' / ') + ')');
  }
  const key = symbol + '|' + assetKey;
  if (inputs.textureCache.has(key)) return inputs.textureCache.get(key);
  const bytes = getAssetBytes(rom, assets, assetKey, getMio0);
  const decoded = decodeTexture(assetKey, bytes, format);
  const info = {
    symbol,
    assetKey,
    width: decoded.width,
    height: decoded.height,
    format: /\.ia16\.png$/i.test(assetKey) ? 'IA16' : 'RGBA16',
    sourceBytes: bytes.size,
    positions: bytes.positions,
    rgba: decoded.rgba,
    rgbaSha256: sha256(decoded.rgba),
  };
  inputs.textureCache.set(key, info);
  return info;
}

function readModelFromFiles(modelName, sourceInputs, options = {}) {
  const model = { name: modelName, vtx: new Map(), displayLists: new Map(), files: [] };
  for (const file of sourceInputs.modelFiles) {
    resolveGeometrySymbols(readText(file), model);
    model.files.push(file);
  }
  const geoEntries = parseGeoDisplayLists(readText(sourceInputs.geoFile), {
    branch: sourceInputs.geoBranch || options.geoBranch,
  });
  if (!geoEntries.length) throw new Error('No GEO_DISPLAY_LIST entries in ' + sourceInputs.geoFile);
  const collected = collectModelDraws(modelName, model, geoEntries, options);
  return { model, geoEntries, collected };
}

function buildTextureModels(slotGroups, inputs) {
  // Resolve every texture referenced by included slots plus excluded IA16
  // material details. One packed block per asset (shared across slots).
  const textureByAsset = new Map();
  const materialTextureInfo = new Map();
  for (const group of slotGroups) {
    const rep = group.draws[0];
    if (!rep.state.texSymbol) continue;
    const info = resolveTextureSymbol(rep.state.texSymbol, rep.state.texFormat, inputs);
    materialTextureInfo.set(group.key, info);
    if (!textureByAsset.has(info.assetKey)) textureByAsset.set(info.assetKey, info);
  }
  const sortedTextures = [...textureByAsset.values()].sort((a, b) => a.assetKey.localeCompare(b.assetKey));
  const bankParts = [];
  let offset = 0;
  const textureManifest = [];
  for (const tex of sortedTextures) {
    const packed = packTexture8bpp(tex.width, tex.height, tex.rgba);
    const parsed = AssetCore.parseTexpolyBlock(packed.bytes, 0);
    if (!parsed.ok) throw new Error('Generated invalid texture block for ' + tex.assetKey + ': ' + parsed.error);
    if (offset + packed.bytes.length > ROM_BANK_SIZE) throw new Error('Texture bank exceeds 64 KB at ' + tex.assetKey);
    const block = {
      asset: tex.assetKey,
      symbols: [...slotGroups.filter((g) => materialTextureInfo.get(g.key) === tex).map((g) => g.draws[0].state.texSymbol)].filter((v, i, a) => a.indexOf(v) === i).sort(),
      format: tex.format,
      width: tex.width,
      height: tex.height,
      sourceBytes: tex.sourceBytes,
      sourcePositions: tex.positions,
      rgbaSha256: tex.rgbaSha256,
      offset,
      length: packed.bytes.length,
      headerByte0: packed.bytes[0],
      colorKey: packed.meta.transparentIndex,
      stats: packed.stats,
      blockSha256: sha256(packed.bytes),
    };
    tex.blockOffset = offset;
    tex.block = block;
    bankParts.push(packed.bytes);
    offset += packed.bytes.length;
    textureManifest.push(block);
  }
  const bank0 = new Uint8Array(offset);
  let p = 0;
  for (const part of bankParts) { bank0.set(part, p); p += part.length; }
  return { bank0, textureManifest, materialTextureInfo };
}

function makeTextureInfoForSlot(texInfo, textureManifestByAsset) {
  if (!texInfo) return null;
  return {
    ...texInfo,
    block: texInfo.block,
    manifest: textureManifestByAsset.get(texInfo.assetKey),
  };
}

function assignSlots(modelsWithDraws, inputs) {
  // Build material groups per model, sorted opaque/decal/alpha, first-seen
  // inside each layer. Excluded (IA16) draws are reported separately.
  const modelGroups = [];
  for (const item of modelsWithDraws) {
    const { name, collected } = item;
    const groups = new Map();
    for (const draw of collected.draws) {
      let g = groups.get(draw.key);
      if (!g) {
        g = {
          key: draw.key,
          model: name,
          layer: draw.state.layer,
          state: { ...draw.state },
          draws: [],
          firstIndex: groups.size,
          dlNames: new Set(),
          smoothStates: new Set(),
          clampStates: new Set(),
        };
        groups.set(draw.key, g);
      }
      g.draws.push(draw);
      g.dlNames.add(draw.state.dl);
      g.smoothStates.add(draw.state.smooth);
      g.clampStates.add(draw.state.clampS ? 'S' : '-');
      g.clampStates.add(draw.state.clampT ? 'T' : '-');
    }
    const list = [...groups.values()].sort((a, b) => {
      const lo = layerOrder(a.layer) - layerOrder(b.layer);
      return lo !== 0 ? lo : a.firstIndex - b.firstIndex;
    });
    modelGroups.push({ name, groups: list, collected });
  }
  return modelGroups;
}

function collectExcludedMaterialInfo(modelGroups, inputs) {
  const excludedMap = new Map();
  for (const m of modelGroups) {
    for (const draw of m.collected.excluded) {
      let e = excludedMap.get(draw.key);
      if (!e) {
        e = {
          key: draw.key,
          model: m.name,
          layer: draw.state.layer,
          textureSymbol: draw.state.texSymbol,
          format: draw.state.texFormat,
          combiner: draw.state.combiner,
          triangles: 0,
          displayLists: new Set(),
          reason: null,
        };
        excludedMap.set(draw.key, e);
      }
      e.triangles++;
      e.displayLists.add(draw.state.dl);
      if (!e.reason) {
        e.reason = draw.state.texFormat === 'IA'
          ? 'IA16 texture (soft shadow) excluded from MVP map mesh'
          : 'excluded by MVP material policy';
      }
    }
  }
  const out = [];
  for (const e of excludedMap.values()) {
    let texture = null;
    if (e.textureSymbol) {
      try {
        const info = resolveTextureSymbol(e.textureSymbol, e.format, inputs);
        texture = {
          asset: info.assetKey,
          width: info.width,
          height: info.height,
          format: info.format,
          sourceBytes: info.sourceBytes,
          rgbaSha256: info.rgbaSha256,
        };
      } catch (err) {
        texture = { error: String(err.message || err) };
      }
    }
    out.push({
      key: e.key,
      model: e.model,
      layer: e.layer,
      textureSymbol: e.textureSymbol,
      format: e.format,
      combiner: e.combiner,
      triangles: e.triangles,
      displayLists: [...e.displayLists].sort(),
      reason: e.reason,
      texture,
    });
  }
  out.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

function buildModelSummary(modelName, slotIds, slotManifests, slotGroupsById, worldMeta, sourceInfo) {
  const slots = slotIds.map((id) => slotManifests[id]);
  const boundsRaw = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  let vertexCount = 0, triangleCount = 0, sourceTriangles = 0;
  for (const id of slotIds) {
    const group = slotGroupsById.get(id);
    const geom = group.geometry;
    vertexCount += geom.vertices.length;
    triangleCount += geom.triangles.length;
    sourceTriangles += geom.sourceTriangles;
    for (const v of geom.vertices) {
      if (v.x < boundsRaw.min[0]) boundsRaw.min[0] = v.x;
      if (v.y < boundsRaw.min[1]) boundsRaw.min[1] = v.y;
      if (v.z < boundsRaw.min[2]) boundsRaw.min[2] = v.z;
      if (v.x > boundsRaw.max[0]) boundsRaw.max[0] = v.x;
      if (v.y > boundsRaw.max[1]) boundsRaw.max[1] = v.y;
      if (v.z > boundsRaw.max[2]) boundsRaw.max[2] = v.z;
    }
  }
  const bounds = {
    rawQ88: boundsRaw,
    world: {
      min: boundsRaw.min.map((v) => v / 256),
      max: boundsRaw.max.map((v) => v / 256),
    },
    sm64: {
      min: boundsRaw.min.map((v) => v * 2),
      max: boundsRaw.max.map((v) => v * 2),
    },
  };
  return {
    name: modelName,
    source: sourceInfo,
    slots: slotIds,
    materialCount: slotIds.length,
    sourceTriangles,
    vertexCount,
    triangleCount,
    textured: slots.every((s) => s.textured),
    bounds,
  };
}

export {
  DEFAULT_MATERIAL_POLICY,
  clamp,
  quantizeQ88,
  quantizeMirroredXQ88,
  mirrorYawByte,
  layerOrder,
  collectModelDraws,
  materialKeyFor,
  isExcludedDraw,
  averageColor,
  uvRawForCorner,
  buildSlotGeometry,
  encodeSlotPayload,
  packGeometryPayload,
  resolveTextureSymbol,
  readModelFromFiles,
  buildTextureModels,
  makeTextureInfoForSlot,
  assignSlots,
  collectExcludedMaterialInfo,
  buildModelSummary,
};
