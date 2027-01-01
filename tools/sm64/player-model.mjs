// Static medium-poly Mario extraction for Bssembler.
//
// Extracts the SM64 medium-poly Mario body using the MARIO_ANIM_A_POSE
// (anim_0E) frame-0 pose, splits untextured lighting-group geometry from the
// five textured decal/button pieces, and packs:
//   * bank 6: one 128x64 8bpp color-keyed atlas block (TEXPOLY block format)
//   * bank 7: packed flat + atlas geometry payload (MESHDEF/TEXMESHDEF layout)
//
// Only this module owns the extraction; callers consume the returned manifest
// and binary banks.

import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './util.mjs';
import {
  verifyRom,
  parseAssetsJson,
  loadMio0Cache,
  AssetCore,
} from './assets.mjs';
import {
  stripComments,
  extractDeclBodies,
  splitTopLevelArgs,
  num,
  parseModelSource,
  parseTextureIncludes,
} from './decomp.mjs';
import {
  quantizeQ88,
  quantizeMirroredXQ88,
  uvRawForCorner,
  packGeometryPayload,
  resolveTextureSymbol,
} from './geometry.mjs';
import { packTexture8bpp } from './encoders.mjs';

const DEFAULT_DECOMP = 'J:/thesloppening/sm64-master';
const DEFAULT_ROM_FILE = 'Super Mario 64 (USA).z64';
const MARIO_ANIM_FILE = 'anim_0E.inc.c';

export const PLAYER_FLAT_SLOT = 17;
export const PLAYER_ATLAS_SLOT = 28;
export const PLAYER_TEXTURE_BANK = 6;
export const PLAYER_GEOMETRY_BANK = 7;
export const PLAYER_ATLAS_WIDTH = 128;
export const PLAYER_ATLAS_HEIGHT = 64;

const ROOT_GEO_SCALE_SOURCE = 16384;
const ROOT_GEO_SCALE_FACTOR = ROOT_GEO_SCALE_SOURCE / 65536; // 0.25
const TILE_SIZE = 32;
const ATLAS_ASSET = 'actors/mario/atlas_128x64';

const ATLAS_TILES = Object.freeze([
  Object.freeze({ symbol: 'mario_texture_m_logo', x: 0, y: 0, width: 32, height: 32 }),
  Object.freeze({ symbol: 'mario_texture_eyes_front', x: 32, y: 0, width: 32, height: 32 }),
  Object.freeze({ symbol: 'mario_texture_hair_sideburn', x: 64, y: 0, width: 32, height: 32 }),
  Object.freeze({ symbol: 'mario_texture_mustache', x: 96, y: 0, width: 32, height: 32 }),
  Object.freeze({ symbol: 'mario_texture_yellow_button', x: 0, y: 32, width: 32, height: 32 }),
]);
const ATLAS_TILE_BY_SYMBOL = new Map(ATLAS_TILES.map((t) => [t.symbol, t]));

// Solid RGB values use the diffuse (second) color of each SM64 gdSPDefLights1
// group in actors/mario/model.inc.c. Vertex RGBA on lit Mario geometry is not a
// flat color source.
const LIGHT_RGB = Object.freeze({
  mario_blue_lights_group: Object.freeze([0, 0, 255]),
  mario_red_lights_group: Object.freeze([255, 0, 0]),
  mario_white_lights_group: Object.freeze([255, 255, 255]),
  mario_brown1_lights_group: Object.freeze([114, 28, 14]),
  mario_beige_lights_group: Object.freeze([254, 193, 121]),
  mario_brown2_lights_group: Object.freeze([115, 6, 0]),
});

// RGB stored in the atlas slot triangle records. TEXMESHDEF ignores triangle
// RGB, but the shared 9-byte triangle encoder still carries three bytes.
const TEXTURE_FALLBACK_RGB = Object.freeze({
  mario_texture_m_logo: LIGHT_RGB.mario_red_lights_group,
  mario_texture_eyes_front: LIGHT_RGB.mario_beige_lights_group,
  mario_texture_hair_sideburn: LIGHT_RGB.mario_brown2_lights_group,
  mario_texture_mustache: LIGHT_RGB.mario_brown2_lights_group,
  mario_texture_yellow_button: Object.freeze([255, 224, 0]),
});

const EXPECTED_LIGHT_COUNTS = Object.freeze({
  mario_blue_lights_group: 139,
  mario_red_lights_group: 108,
  mario_beige_lights_group: 80,
  mario_white_lights_group: 68,
  mario_brown1_lights_group: 44,
  mario_brown2_lights_group: 27,
});

const EXPECTED_TEXTURE_COUNTS = Object.freeze({
  mario_texture_m_logo: 5,
  mario_texture_eyes_front: 11,
  mario_texture_hair_sideburn: 8,
  mario_texture_mustache: 16,
  mario_texture_yellow_button: 8,
});

const EXCLUDED_LAYERS = new Set([
  'LAYER_ALPHA',
  'LAYER_TRANSPARENT',
  'LAYER_TRANSPARENT_DECAL',
]);

function assertFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`${label} not found: ${filePath}`);
  }
}

function assertInt16(value, label) {
  if (!Number.isInteger(value) || value < -32768 || value > 32767) {
    throw new Error(`${label} out of i16 range: ${value}`);
  }
  return value;
}

function normalizeSymbolArg(arg) {
  const s = String(arg ?? '').trim();
  return s.replace(/^&/, '').trim();
}

function normalizeDlArg(arg) {
  const s = normalizeSymbolArg(arg);
  return !s || s === 'NULL' ? null : s;
}

function normalizeLightSymbol(arg) {
  return normalizeSymbolArg(arg).replace(/\.(l|a)$/i, '');
}

// --------------------------------------------------------------- animation

function parseSignedS16Literal(token) {
  const t = String(token).trim();
  let value;
  if (/^-?0x[0-9a-f]+$/i.test(t)) {
    value = t.startsWith('-') ? -parseInt(t.slice(1), 16) : parseInt(t, 16);
  } else {
    value = Number(t);
  }
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`Bad s16 literal ${token}`);
  }
  value &= 0xffff;
  if (value >= 0x8000) value -= 0x10000;
  return value;
}

function parseIntList(body, label) {
  const tokens = String(body).match(/-?0x[0-9a-fA-F]+|-?\d+/g) || [];
  if (!tokens.length) throw new Error(`No integers in ${label}`);
  return tokens;
}

function parseMarioPose(animSource, options = {}) {
  const clean = stripComments(animSource);
  const frame = options.frame ?? 0;
  const indicesMatch = /const\s+u16\s+\w*indices\[\]\s*=\s*\{([\s\S]*?)\};/.exec(clean);
  const valuesMatch = /const\s+s16\s+\w*values\[\]\s*=\s*\{([\s\S]*?)\};/.exec(clean);
  const structMatch = /const\s+struct\s+Animation\s+(\w+)\[\]\s*=\s*\{([\s\S]*?)\};/.exec(clean);
  if (!indicesMatch || !valuesMatch || !structMatch) {
    throw new Error('Malformed Mario animation source');
  }
  const indices = parseIntList(indicesMatch[1], 'animation indices').map((t) => {
    const v = Number(t);
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new Error(`Bad u16 index ${t}`);
    return v;
  });
  const values = parseIntList(valuesMatch[1], 'animation values').map(parseSignedS16Literal);

  if (indices.length % 6 !== 0) {
    throw new Error(`Animation indices length ${indices.length} is not a multiple of 6`);
  }
  const rowCount = indices.length / 6;
  if (rowCount !== 21) {
    throw new Error(`Expected 21 animation attribute rows (translation + 20 bones), got ${rowCount}`);
  }

  const rows = [];
  for (let row = 0; row < rowCount; row++) {
    const triple = [];
    for (let axis = 0; axis < 3; axis++) {
      const pair = (row * 3 + axis) * 2;
      const span = indices[pair];
      const start = indices[pair + 1];
      if (span < 1) throw new Error(`Animation row ${row} axis ${axis} has zero span`);
      const index = start + Math.min(frame, span - 1);
      if (index < 0 || index >= values.length) {
        throw new Error(`Animation row ${row} axis ${axis} index ${index} past values (${values.length})`);
      }
      triple.push(values[index]);
    }
    rows.push(triple);
  }

  const headerLines = structMatch[2].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const numericHeader = headerLines.slice(0, 5).map((l) => {
    const cleaned = l.replace(/,$/, '').trim();
    if (!/^(?:0x[0-9a-f]+|\d+)$/i.test(cleaned)) return null;
    return parseInt(cleaned, 0);
  });

  return {
    name: 'MARIO_ANIM_A_POSE',
    symbol: structMatch[1],
    frame,
    flags: numericHeader[0],
    animYTransDivisor: numericHeader[1],
    startFrame: numericHeader[2],
    loopStart: numericHeader[3],
    loopEnd: numericHeader[4],
    boneCount: rowCount - 1,
    translation: rows[0],
    rotations: rows.slice(1),
    rows,
    translationMultiplier: 1,
    rawIndexCount: indices.length,
    rawValueCount: values.length,
  };
}

// --------------------------------------------------------------- geo tree

function parseGeoCalls(body) {
  const calls = [];
  const re = /\b(GEO_[A-Z0-9_]+)\s*\(/g;
  let m;
  while ((m = re.exec(body))) {
    const name = m[1];
    let depth = 1;
    let i = re.lastIndex;
    for (; i < body.length && depth > 0; i++) {
      const ch = body[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    if (depth !== 0) throw new Error(`Unbalanced parentheses in geo command ${name}`);
    const argText = body.slice(re.lastIndex, i - 1);
    calls.push({
      name,
      args: splitTopLevelArgs(argText),
      rawArgs: argText,
    });
    re.lastIndex = i;
  }
  return calls;
}

function buildGeoNode(name, args) {
  switch (name) {
    case 'GEO_BRANCH':
      return { kind: 'branch', layer: String(args[0] || '').trim(), target: String(args[1] || '').trim() };
    case 'GEO_DISPLAY_LIST':
      return { kind: 'displayList', layer: String(args[0] || '').trim(), dl: normalizeDlArg(args[1]) };
    case 'GEO_ANIMATED_PART':
      return {
        kind: 'animatedPart',
        layer: String(args[0] || '').trim(),
        x: num(args[1]), y: num(args[2]), z: num(args[3]),
        dl: normalizeDlArg(args[4]),
      };
    case 'GEO_TRANSLATE_ROTATE':
      return {
        kind: 'translateRotate',
        layer: String(args[0] || '').trim(),
        tx: num(args[1]), ty: num(args[2]), tz: num(args[3]),
        rx: num(args[4]), ry: num(args[5]), rz: num(args[6]),
      };
    case 'GEO_ROTATION_NODE':
      return {
        kind: 'rotation',
        layer: String(args[0] || '').trim(),
        rx: num(args[1]), ry: num(args[2]), rz: num(args[3]),
      };
    case 'GEO_TRANSLATE_NODE':
      return {
        kind: 'translate',
        layer: String(args[0] || '').trim(),
        x: num(args[1]), y: num(args[2]), z: num(args[3]),
      };
    case 'GEO_SCALE':
      return { kind: 'scale', layer: String(args[0] || '').trim(), scale: num(args[1]) };
    case 'GEO_SWITCH_CASE':
      return { kind: 'switch', initial: num(args[0]), fn: String(args[1] || '').trim() };
    default:
      return { kind: 'ignored', name };
  }
}

function parseGeoTree(source) {
  const clean = stripComments(source);
  const decls = extractDeclBodies(clean, /const\s+GeoLayout\s+(\w+)\[\]\s*=\s*\{/g);
  if (!decls.length) throw new Error('No GeoLayout declarations found');
  const layouts = new Map();
  for (const { name, body } of decls) {
    if (layouts.has(name)) throw new Error(`Duplicate GeoLayout ${name}`);
    const calls = parseGeoCalls(body);
    const top = [];
    const stack = [top];
    let lastNode = null;
    for (const call of calls) {
      if (call.name === 'GEO_OPEN_NODE') {
        const children = [];
        if (lastNode) {
          if (lastNode.children) throw new Error(`Duplicate GEO_OPEN_NODE for ${lastNode.kind} in ${name}`);
          lastNode.children = children;
        } else {
          const group = { kind: 'group', children };
          stack[stack.length - 1].push(group);
          lastNode = group;
        }
        stack.push(children);
        lastNode = null;
        continue;
      }
      if (call.name === 'GEO_CLOSE_NODE') {
        if (stack.length <= 1) throw new Error(`Unmatched GEO_CLOSE_NODE in ${name}`);
        stack.pop();
        lastNode = null;
        continue;
      }
      const node = buildGeoNode(call.name, call.args);
      stack[stack.length - 1].push(node);
      lastNode = node;
    }
    if (stack.length !== 1) throw new Error(`Unbalanced GEO_OPEN/CLOSE in ${name}`);
    layouts.set(name, top);
  }
  return layouts;
}

function findRootScale(layouts) {
  const rootNodes = layouts.get('mario_geo');
  if (!rootNodes) throw new Error('Geo layout mario_geo not found');
  const found = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.kind === 'scale') found.push(node.scale);
      if (node.children) walk(node.children);
    }
  };
  walk(rootNodes);
  if (!found.includes(ROOT_GEO_SCALE_SOURCE)) {
    throw new Error(`mario_geo does not contain GEO_SCALE ${ROOT_GEO_SCALE_SOURCE}`);
  }
  return ROOT_GEO_SCALE_SOURCE;
}

// --------------------------------------------------------------- matrices

// SM64 Mat4 uses row-vector transforms: rows 0..2 are the images of local
// basis axes and row 3 is translation. This mirrors
// mtxf_rotate_xyz_and_translate in src/engine/math_util.c.
function identityMatrix() {
  return [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
}

function rotateXyzAndTranslate(rx, ry, rz, tx, ty, tz) {
  const sx = Math.sin((rx * 2 * Math.PI) / 65536);
  const cx = Math.cos((rx * 2 * Math.PI) / 65536);
  const sy = Math.sin((ry * 2 * Math.PI) / 65536);
  const cy = Math.cos((ry * 2 * Math.PI) / 65536);
  const sz = Math.sin((rz * 2 * Math.PI) / 65536);
  const cz = Math.cos((rz * 2 * Math.PI) / 65536);
  return [
    [cy * cz, cy * sz, -sy, 0],
    [sx * sy * cz - cx * sz, sx * sy * sz + cx * cz, sx * cy, 0],
    [cx * sy * cz + sx * sz, cx * sy * sz - sx * cz, cx * cy, 0],
    [tx, ty, tz, 1],
  ];
}

function scaleMatrix(scale) {
  return [
    [scale, 0, 0, 0],
    [0, scale, 0, 0],
    [0, 0, scale, 0],
    [0, 0, 0, 1],
  ];
}

function mulMatrix(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[i][k] * b[k][j];
      out[i][j] = sum;
    }
  }
  return out;
}

function transformPoint(m, p) {
  return [
    p[0] * m[0][0] + p[1] * m[1][0] + p[2] * m[2][0] + m[3][0],
    p[0] * m[0][1] + p[1] * m[1][1] + p[2] * m[2][1] + m[3][1],
    p[0] * m[0][2] + p[1] * m[1][2] + p[2] * m[2][2] + m[3][2],
  ];
}

// --------------------------------------------------------------- extraction

function collectPosedDraws({ model, layouts, pose }) {
  const gs = {
    cullBack: true,
    lighting: true,
    smooth: true,
    fog: false,
    texEnabled: false,
    texSymbol: null,
    texFormat: null,
    combiner: null,
    clampS: false,
    clampT: false,
  };
  const vtxBuffer = new Array(32).fill(null);
  const draws = [];
  let animatedPartCursor = 1; // row 0 is root translation, rows 1..20 are bones

  function execDisplayList(dlName, layer, matrix, activeStack = new Set()) {
    if (activeStack.has(dlName)) throw new Error(`Cycle in display-list graph at ${dlName}`);
    const calls = model.displayLists.get(dlName);
    if (!calls) throw new Error(`Unknown display list ${dlName}`);
    activeStack.add(dlName);
    try {
      for (const call of calls) {
        const a = call.args;
        switch (call.name) {
          case 'gsSPEndDisplayList':
            return;
          case 'gsSPDisplayList': {
            const target = normalizeDlArg(a[0]);
            if (!target) throw new Error(`Empty gsSPDisplayList target in ${dlName}`);
            execDisplayList(target, layer, matrix, activeStack);
            break;
          }
          case 'gsSPVertex': {
            if (a.length < 3) throw new Error(`Malformed gsSPVertex in ${dlName}`);
            const arrName = normalizeSymbolArg(a[0]);
            const count = num(a[1]);
            const offset = num(a[2]);
            const arr = model.vtx.get(arrName);
            if (!arr) throw new Error(`Unknown Vtx array ${arrName} in ${dlName}`);
            if (count < 0 || offset < 0 || offset + count > 32) {
              throw new Error(`gsSPVertex out of 32-entry buffer in ${dlName}: ${offset}+${count}`);
            }
            if (offset + count > arr.length) {
              throw new Error(`gsSPVertex reads past ${arrName} in ${dlName}: ${offset}+${count} > ${arr.length}`);
            }
            for (let i = 0; i < count; i++) vtxBuffer[offset + i] = arr[offset + i];
            break;
          }
          case 'gsSP1Triangle':
          case 'gsSP2Triangles': {
            if (a.length < 3) throw new Error(`Malformed ${call.name} in ${dlName}`);
            const triples = call.name === 'gsSP1Triangle'
              ? [[num(a[0]), num(a[1]), num(a[2])]]
              : [[num(a[0]), num(a[1]), num(a[2])], [num(a[4]), num(a[5]), num(a[6])]];
            for (const idxs of triples) {
              const corners = idxs.map((idx) => {
                const v = vtxBuffer[idx];
                if (!v) throw new Error(`Triangle references unloaded vertex ${idx} in ${dlName}`);
                const p = transformPoint(matrix, [v.x, v.y, v.z]);
                return { x: p[0], y: p[1], z: p[2], s: v.s, t: v.t };
              });
              draws.push({
                layer,
                dl: dlName,
                corners,
                textureSymbol: gs.texEnabled ? gs.texSymbol : null,
                textureFormat: gs.texEnabled ? gs.texFormat : null,
                lightSymbol: gs.light,
                clampS: gs.clampS,
                clampT: gs.clampT,
                cullBack: gs.cullBack,
              });
            }
            break;
          }
          case 'gsSPLight': {
            if (a.length < 1) throw new Error(`Malformed gsSPLight in ${dlName}`);
            gs.light = normalizeLightSymbol(a[0]);
            break;
          }
          case 'gsDPSetTextureImage': {
            if (a.length < 4) throw new Error(`Malformed gsDPSetTextureImage in ${dlName}`);
            const fmtText = String(a[0]);
            gs.texFormat = /IA/.test(fmtText) ? 'IA' : /RGBA/.test(fmtText) ? 'RGBA' : fmtText;
            gs.texSymbol = normalizeSymbolArg(a[3]);
            break;
          }
          case 'gsSPTexture': {
            const last = String(a[a.length - 1] || '').trim();
            if (last === 'G_ON') gs.texEnabled = true;
            else if (last === 'G_OFF') gs.texEnabled = false;
            break;
          }
          case 'gsDPSetTile': {
            if (a.length >= 12) {
              const tile = String(a[4]).trim();
              if (tile === 'G_TX_RENDERTILE' || tile === '0') {
                gs.clampT = /G_TX_CLAMP/.test(String(a[6]));
                gs.clampS = /G_TX_CLAMP/.test(String(a[9]));
              }
            }
            break;
          }
          case 'gsDPSetCombineMode': {
            if (a.length >= 1) gs.combiner = String(a[0]).trim();
            break;
          }
          case 'gsSPSetGeometryMode':
          case 'gsSPClearGeometryMode': {
            const set = call.name === 'gsSPSetGeometryMode';
            const flagRe = /G_[A-Z0-9_]+/g;
            let fm;
            while ((fm = flagRe.exec(call.rawArgs))) {
              const flag = fm[0];
              if (flag === 'G_CULL_BACK' || flag === 'G_CULL_FRONT' || flag === 'G_CULL_BOTH') {
                if (flag === 'G_CULL_FRONT') gs.cullBack = false;
                else gs.cullBack = set;
              } else if (flag === 'G_LIGHTING') {
                gs.lighting = set;
              } else if (flag === 'G_SHADING_SMOOTH') {
                gs.smooth = set;
              } else if (flag === 'G_FOG') {
                gs.fog = set;
              }
            }
            break;
          }
          default:
            break;
        }
      }
    } finally {
      activeStack.delete(dlName);
    }
  }

  function switchCaseIndex(node) {
    switch (node.fn) {
      case 'geo_switch_mario_cap_effect':
        return 0;
      case 'geo_switch_mario_cap_on_off':
        return 0;
      case 'geo_switch_mario_eyes':
        return 0;
      case 'geo_switch_mario_hand':
        return 0;
      default:
        throw new Error(`Unsupported geo switch ${node.fn}`);
    }
  }

  function visitNodes(nodes, matrix) {
    for (const node of nodes || []) visitNode(node, matrix);
  }

  function visitLayout(name, matrix, activeBranches) {
    if (activeBranches.has(name)) throw new Error(`Cycle in geo branches at ${name}`);
    const nodes = layouts.get(name);
    if (!nodes) throw new Error(`Unknown GeoLayout ${name}`);
    activeBranches.add(name);
    try {
      visitNodes(nodes, matrix);
    } finally {
      activeBranches.delete(name);
    }
  }

  const activeBranches = new Set();

  function visitNode(node, parentMatrix) {
    switch (node.kind) {
      case 'group':
        visitNodes(node.children, parentMatrix);
        break;
      case 'branch':
        visitLayout(node.target, parentMatrix, activeBranches);
        break;
      case 'displayList':
        if (node.dl && !EXCLUDED_LAYERS.has(node.layer)) {
          execDisplayList(node.dl, node.layer, parentMatrix);
        }
        break;
      case 'animatedPart': {
        if (animatedPartCursor >= pose.rows.length) {
          throw new Error(`Animation has only ${pose.rows.length - 1} rotation rows for extra animated part`);
        }
        const isFirst = animatedPartCursor === 1;
        const rot = pose.rows[animatedPartCursor];
        animatedPartCursor++;
        const tx = node.x + (isFirst ? pose.translation[0] : 0);
        const ty = node.y + (isFirst ? pose.translation[1] : 0);
        const tz = node.z + (isFirst ? pose.translation[2] : 0);
        const local = rotateXyzAndTranslate(rot[0], rot[1], rot[2], tx, ty, tz);
        const world = mulMatrix(local, parentMatrix);
        if (node.dl && !EXCLUDED_LAYERS.has(node.layer)) {
          execDisplayList(node.dl, node.layer, world);
        }
        visitNodes(node.children, world);
        break;
      }
      case 'translateRotate': {
        const local = rotateXyzAndTranslate(
          node.rx, node.ry, node.rz,
          node.tx, node.ty, node.tz
        );
        visitNodes(node.children, mulMatrix(local, parentMatrix));
        break;
      }
      case 'rotation': {
        const local = rotateXyzAndTranslate(node.rx, node.ry, node.rz, 0, 0, 0);
        visitNodes(node.children, mulMatrix(local, parentMatrix));
        break;
      }
      case 'translate': {
        const local = rotateXyzAndTranslate(0, 0, 0, node.x, node.y, node.z);
        visitNodes(node.children, mulMatrix(local, parentMatrix));
        break;
      }
      case 'scale':
        visitNodes(node.children, mulMatrix(scaleMatrix(node.scale / 65536), parentMatrix));
        break;
      case 'switch': {
        const children = node.children || [];
        const idx = switchCaseIndex(node);
        if (idx < 0 || idx >= children.length) {
          throw new Error(`Geo switch ${node.fn} has no case ${idx}`);
        }
        visitNode(children[idx], parentMatrix);
        break;
      }
      case 'ignored':
        if (node.children) visitNodes(node.children, parentMatrix);
        break;
      default:
        throw new Error(`Unsupported geo node kind ${node.kind}`);
    }
  }

  visitLayout('mario_geo_load_medium_poly_body', identityMatrix(), activeBranches);
  if (animatedPartCursor !== pose.rows.length) {
    throw new Error(`Consumed ${animatedPartCursor - 1} animated parts, pose has ${pose.rows.length - 1}`);
  }
  return draws;
}

// --------------------------------------------------------------- output bits

function rawBoundsFromPoints(points) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    const vals = [p.x, p.y, p.z];
    for (let i = 0; i < 3; i++) {
      if (vals[i] < min[i]) min[i] = vals[i];
      if (vals[i] > max[i]) max[i] = vals[i];
    }
  }
  if (!Number.isFinite(min[0])) throw new Error('Cannot compute bounds of empty geometry');
  return { min, max };
}

function buildSlotGeometry(records, textured) {
  const vertexMap = new Map();
  const vertices = [];
  const triangles = [];
  const uvs = [];

  for (const rec of records) {
    const baseIdx = rec.corners.map((corner) => {
      const key = `${corner.x},${corner.y},${corner.z}`;
      let idx = vertexMap.get(key);
      if (idx === undefined) {
        idx = vertices.length;
        vertexMap.set(key, idx);
        vertices.push({ x: corner.x, y: corner.y, z: corner.z });
      }
      return idx;
    });
    triangles.push({
      indices: [baseIdx[0], baseIdx[1], baseIdx[2]],
      rgb: [rec.rgb[0], rec.rgb[1], rec.rgb[2]],
    });
    if (textured) {
      const tile = ATLAS_TILE_BY_SYMBOL.get(rec.textureSymbol);
      if (!tile) throw new Error(`Missing atlas tile for ${rec.textureSymbol}`);
      for (const corner of rec.corners) {
        const [localU, localV] = uvRawForCorner(
          corner,
          { width: tile.width, height: tile.height },
          { clampS: true, clampT: true }
        );
        const u = (localU + tile.x * 16) & 0xffff;
        const v = (localV + tile.y * 16) & 0xffff;
        if (u > 32767 || v > 32767) {
          throw new Error(`Atlas UV out of signed Q12.4 range: ${u},${v}`);
        }
        uvs.push(u, v);
      }
    }
  }
  return {
    vertices,
    triangles,
    uvs,
    textured,
    sourceTriangles: records.length,
    boundsRaw: boundsFromVertices(vertices),
  };
}

function boundsFromVertices(vertices) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const v of vertices) {
    const vals = [v.x, v.y, v.z];
    for (let i = 0; i < 3; i++) {
      if (vals[i] < min[i]) min[i] = vals[i];
      if (vals[i] > max[i]) max[i] = vals[i];
    }
  }
  return { min, max };
}

function normalizeTinyZero(v) {
  return v === 0 ? 0 : v;
}

// --------------------------------------------------------------- public API

export function loadPlayerModelAssets(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new Error('loadPlayerModelAssets requires an options object');
  }

  const decompDir = path.resolve(options.decompDir || DEFAULT_DECOMP);
  if (!fs.existsSync(decompDir) || !fs.statSync(decompDir).isDirectory()) {
    throw new Error(`SM64 decomp directory not found: ${decompDir}`);
  }
  const romPath = path.resolve(options.romPath || path.join(decompDir, DEFAULT_ROM_FILE));
  assertFile(romPath, 'SM64 ROM');

  const assetsPath = path.join(decompDir, 'assets.json');
  assertFile(assetsPath, 'SM64 assets.json');

  const modelFile = path.join(decompDir, 'actors', 'mario', 'model.inc.c');
  const geoFile = path.join(decompDir, 'actors', 'mario', 'geo.inc.c');
  const animFile = path.join(decompDir, 'assets', 'anims', MARIO_ANIM_FILE);
  assertFile(modelFile, 'Mario model source');
  assertFile(geoFile, 'Mario geo source');
  assertFile(animFile, 'Mario A-pose animation source');

  const modelSource = fs.readFileSync(modelFile, 'utf8');
  const geoSource = fs.readFileSync(geoFile, 'utf8');
  const animSource = fs.readFileSync(animFile, 'utf8');

  const rom = fs.readFileSync(romPath);
  const romInfo = verifyRom(rom);
  const { file: assetsFile, assets } = parseAssetsJson(decompDir);
  const getMio0 = loadMio0Cache(rom);

  const model = parseModelSource(modelSource);
  const layouts = parseGeoTree(geoSource);
  findRootScale(layouts);
  const pose = parseMarioPose(animSource, { frame: 0 });
  if (pose.flags !== 1 || pose.translation.length !== 3 || pose.rotations.length !== 20) {
    throw new Error(`Unexpected anim_0E pose shape: flags=${pose.flags}, bones=${pose.rotations.length}`);
  }

  const draws = collectPosedDraws({ model, layouts, pose });
  if (draws.length !== 514) {
    throw new Error(`Expected 514 source triangles, parsed ${draws.length}`);
  }

  const byLightGroup = {};
  const byTexture = {};
  for (const key of Object.keys(EXPECTED_LIGHT_COUNTS)) byLightGroup[key] = 0;
  for (const key of Object.keys(EXPECTED_TEXTURE_COUNTS)) byTexture[key] = 0;

  const converted = draws.map((draw) => {
    const rawCorners = draw.corners.map((corner, ci) => {
      const sx = corner.x * ROOT_GEO_SCALE_FACTOR;
      const sy = corner.y * ROOT_GEO_SCALE_FACTOR;
      const sz = corner.z * ROOT_GEO_SCALE_FACTOR;
      const x = normalizeTinyZero(quantizeMirroredXQ88(sx));
      const y = normalizeTinyZero(quantizeQ88(sy));
      const z = normalizeTinyZero(quantizeQ88(sz));
      assertInt16(x, `raw corner ${ci}.x`);
      assertInt16(y, `raw corner ${ci}.y`);
      assertInt16(z, `raw corner ${ci}.z`);
      return { ...corner, x, y, z };
    });

    let rgb;
    if (draw.textureSymbol) {
      if (!Object.prototype.hasOwnProperty.call(EXPECTED_TEXTURE_COUNTS, draw.textureSymbol)) {
        throw new Error(`Unexpected texture symbol ${draw.textureSymbol}`);
      }
      if (!ATLAS_TILE_BY_SYMBOL.has(draw.textureSymbol)) {
        throw new Error(`Texture ${draw.textureSymbol} has no atlas tile`);
      }
      if (!draw.clampS || !draw.clampT) {
        throw new Error(`Texture ${draw.textureSymbol} draw is not S/T clamped`);
      }
      byTexture[draw.textureSymbol]++;
      rgb = TEXTURE_FALLBACK_RGB[draw.textureSymbol];
    } else {
      if (!draw.lightSymbol || !Object.prototype.hasOwnProperty.call(EXPECTED_LIGHT_COUNTS, draw.lightSymbol)) {
        throw new Error(`Unexpected lighting group ${draw.lightSymbol}`);
      }
      byLightGroup[draw.lightSymbol]++;
      rgb = LIGHT_RGB[draw.lightSymbol];
    }
    if (!draw.cullBack) {
      throw new Error(`Unexpected double-sided selected triangle in ${draw.dl}`);
    }
    return { ...draw, corners: rawCorners, rgb: [rgb[0], rgb[1], rgb[2]] };
  });

  for (const [key, expected] of Object.entries(EXPECTED_LIGHT_COUNTS)) {
    if (byLightGroup[key] !== expected) {
      throw new Error(`Light group ${key} count ${byLightGroup[key]} != expected ${expected}`);
    }
  }
  for (const [key, expected] of Object.entries(EXPECTED_TEXTURE_COUNTS)) {
    if (byTexture[key] !== expected) {
      throw new Error(`Texture group ${key} count ${byTexture[key]} != expected ${expected}`);
    }
  }
  const untexturedTotal = Object.values(byLightGroup).reduce((a, b) => a + b, 0);
  const texturedTotal = Object.values(byTexture).reduce((a, b) => a + b, 0);
  if (untexturedTotal !== 466 || texturedTotal !== 48) {
    throw new Error(`Unexpected triangle split ${untexturedTotal}/${texturedTotal}`);
  }

  // Ground the complete posed model once; both slots share the same offset.
  let minY = Infinity;
  for (const rec of converted) {
    for (const corner of rec.corners) if (corner.y < minY) minY = corner.y;
  }
  const yShift = -minY;
  if (yShift !== 0) {
    for (const rec of converted) {
      for (const corner of rec.corners) {
        corner.y += yShift;
        assertInt16(corner.y, 'grounded corner y');
      }
    }
  }

  const flatRecords = converted.filter((r) => !r.textureSymbol);
  const atlasRecords = converted.filter((r) => r.textureSymbol);

  const flatBuilt = buildSlotGeometry(flatRecords, false);
  const atlasBuilt = buildSlotGeometry(atlasRecords, true);
  if (flatBuilt.sourceTriangles !== 466 || atlasBuilt.sourceTriangles !== 48) {
    throw new Error(`Slot triangle split mismatch: ${flatBuilt.sourceTriangles}/${atlasBuilt.sourceTriangles}`);
  }

  // Global bounds across all 514 converted triangles (post-ground).
  const allCorners = [];
  for (const rec of converted) for (const corner of rec.corners) allCorners.push(corner);
  const boundsRaw = rawBoundsFromPoints(allCorners);

  // Texture extraction + single atlas.
  const textureIncludes = parseTextureIncludes(modelSource);
  const textureCache = new Map();
  const textureInputs = {
    decompDir,
    rom,
    assets,
    getMio0,
    textureIncludes,
    textureCache,
  };
  if (textureIncludes.size === 0) throw new Error('No Texture includes parsed from Mario model source');

  const atlasRgba = new Uint8Array(PLAYER_ATLAS_WIDTH * PLAYER_ATLAS_HEIGHT * 4);
  for (const tile of ATLAS_TILES) {
    const info = resolveTextureSymbol(tile.symbol, 'RGBA', textureInputs);
    if (info.width !== TILE_SIZE || info.height !== TILE_SIZE) {
      throw new Error(`Expected ${tile.symbol} to be 32x32, got ${info.width}x${info.height}`);
    }
    for (let y = 0; y < TILE_SIZE; y++) {
      const srcOff = y * TILE_SIZE * 4;
      const dstOff = ((tile.y + y) * PLAYER_ATLAS_WIDTH + tile.x) * 4;
      atlasRgba.set(info.rgba.subarray(srcOff, srcOff + TILE_SIZE * 4), dstOff);
    }
  }

  const packedAtlas = packTexture8bpp(PLAYER_ATLAS_WIDTH, PLAYER_ATLAS_HEIGHT, atlasRgba);
  const parsedAtlas = AssetCore.parseTexpolyBlock(packedAtlas.bytes, 0);
  if (!parsedAtlas.ok) {
    throw new Error(`Generated invalid atlas texture block: ${parsedAtlas.error}`);
  }
  if (packedAtlas.bytes.length !== 8968) {
    throw new Error(`Expected atlas block length 8968, got ${packedAtlas.bytes.length}`);
  }
  if (packedAtlas.bytes[0] !== 0x83 || packedAtlas.meta.transparentIndex !== 255) {
    throw new Error(
      `Unexpected atlas header/key: header=0x${packedAtlas.bytes[0].toString(16)}, key=${packedAtlas.meta.transparentIndex}`
    );
  }
  // 2800 source-transparent texels + 3 unused 32x32 tiles (3072) = 5872.
  if (packedAtlas.stats.opaqueColors !== 217 || packedAtlas.stats.transparentPixels !== 5872) {
    throw new Error(
      `Unexpected atlas stats: colors=${packedAtlas.stats.opaqueColors}, transparent=${packedAtlas.stats.transparentPixels}`
    );
  }
  const atlasBlockSha256 = sha256(packedAtlas.bytes);
  const textureBank = new Uint8Array(packedAtlas.bytes);
  const textureSha256 = sha256(textureBank);

  const textureManifest = [{
    asset: ATLAS_ASSET,
    symbols: ATLAS_TILES.map((t) => t.symbol),
    format: 'RGBA16-atlas-8bpp',
    width: PLAYER_ATLAS_WIDTH,
    height: PLAYER_ATLAS_HEIGHT,
    offset: 0,
    length: packedAtlas.bytes.length,
    headerByte0: packedAtlas.bytes[0],
    colorKey: packedAtlas.meta.transparentIndex,
    stats: packedAtlas.stats,
    blockSha256: atlasBlockSha256,
  }];

  const atlas = {
    width: PLAYER_ATLAS_WIDTH,
    height: PLAYER_ATLAS_HEIGHT,
    tiles: ATLAS_TILES.map((t) => ({
      symbol: t.symbol,
      x: t.x,
      y: t.y,
      width: t.width,
      height: t.height,
    })),
    headerByte0: packedAtlas.bytes[0],
    colorKey: packedAtlas.meta.transparentIndex,
    bytes: packedAtlas.bytes.length,
    sha256: atlasBlockSha256,
    opaqueColors: packedAtlas.stats.opaqueColors,
    transparentTexels: packedAtlas.stats.transparentPixels,
  };

  // Pack flat geometry first, then atlas geometry, using the shared payload
  // encoder so layout matches TEXMESHDEF/MESHDEF byte-for-byte.
  const flatGeomForPack = {
    vertices: flatBuilt.vertices,
    triangles: flatBuilt.triangles,
    uvs: [],
    textured: false,
    sourceTriangles: flatBuilt.sourceTriangles,
  };
  const atlasGeomForPack = {
    vertices: atlasBuilt.vertices,
    triangles: atlasBuilt.triangles,
    uvs: atlasBuilt.uvs,
    textured: true,
    sourceTriangles: atlasBuilt.sourceTriangles,
  };
  const slotGroups = [
    { geometry: flatGeomForPack },
    { geometry: atlasGeomForPack },
  ];
  const layoutList = [{}, {}];
  const geometryPayload = packGeometryPayload(slotGroups, layoutList);
  if (!(geometryPayload instanceof Uint8Array) || geometryPayload.length === 0) {
    throw new Error('packGeometryPayload returned empty geometry payload');
  }

  function packLayout(layout, geom) {
    return {
      vertexOffset: layout.vertexOffset,
      triangleOffset: layout.triangleOffset,
      uvOffset: geom.textured ? layout.uvOffset : null,
      vertexBytes: geom.vertices.length * 6,
      triangleBytes: layout.triangleBytes,
      uvBytes: geom.textured ? layout.uvBytes : 0,
      endOffset: layout.endOffset,
      vertexCount: geom.vertices.length,
      triangleCount: geom.triangles.length,
    };
  }
  const geometryLayout = {
    flat: packLayout(layoutList[0], flatGeomForPack),
    atlas: packLayout(layoutList[1], atlasGeomForPack),
    totalBytes: geometryPayload.length,
  };
  const geometrySha256 = sha256(geometryPayload);

  return {
    schema: 'bssembler-bobomb-player-model',
    version: 1,
    sources: {
      romSha1: romInfo.sha1,
      assetsFile,
      modelFile,
      geoFile,
      animFile,
      rootScaleSource: ROOT_GEO_SCALE_SOURCE,
      rootScaleFactor: ROOT_GEO_SCALE_FACTOR,
      pose,
    },
    textureBank,
    textureManifest,
    atlas,
    slots: {
      flat: {
        runtimeSlot: PLAYER_FLAT_SLOT,
        vertexCount: flatBuilt.vertices.length,
        triangleCount: flatBuilt.triangles.length,
        sourceTriangles: flatBuilt.sourceTriangles,
        vertices: flatBuilt.vertices,
        triangles: flatBuilt.triangles,
        boundsRaw: flatBuilt.boundsRaw,
      },
      atlas: {
        runtimeSlot: PLAYER_ATLAS_SLOT,
        vertexCount: atlasBuilt.vertices.length,
        triangleCount: atlasBuilt.triangles.length,
        sourceTriangles: atlasBuilt.sourceTriangles,
        vertices: atlasBuilt.vertices,
        triangles: atlasBuilt.triangles,
        uvs: atlasBuilt.uvs,
        boundsRaw: atlasBuilt.boundsRaw,
      },
    },
    geometryPayload,
    geometryLayout,
    counts: {
      untextured: untexturedTotal,
      textured: texturedTotal,
      totalSourceTriangles: converted.length,
      byLightGroup,
      byTexture,
    },
    boundsRaw,
    textureSha256,
    geometrySha256,
  };
}
