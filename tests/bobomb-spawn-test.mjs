#!/usr/bin/env node
/* Stage 5 regression test: Bob-omb Battlefield world-data export (spawn table).
 *
 * Runs the importer twice into temp directories and verifies:
 * - deterministic outputs (all 8 files, manifest, BSROM, returned values/paths)
 * - independent decomp parsing of script.c, macro.inc.c, trajectory.inc.c,
 *   collision.inc.c SPECIAL_OBJECT lines, leveldata.c includes and source hashes
 * - independent macro preset table / behavior param resolution
 * - BSPN v1 bank 3 package layout (136 records), roundtrip helpers and rejections
 * - manifest structure/world summaries, legacy models[0].world metadata
 * - BSROM 4-bank layout and hashes (v2 handedness correction: mirrored X and yaw)
 * - spawn probe script/expectations, marker view camera/overlay/projection/budget
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  generateBobombMap,
  DEFAULT_DECOMP,
  DEFAULT_ROM,
  RAM_BYTES,
  RUNTIME_RESERVE_BYTES,
  buildSpawnPackage,
  decodeSpawnPackage,
  projectSm64Point,
  OBJECT_TYPES,
  MARKER_CAMERA,
  SPAWN_MAGIC,
  SPAWN_VERSION,
  SPAWN_TRAILER,
  SPAWN_HEADER_BYTES,
  SPAWN_RECORD_BYTES,
  SPAWN_RECORD_FIELDS,
} from '../tools/import-bobomb-map.mjs';
import { assembleBscript } from '../meshEditor/exporter.js';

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
function eqJson(actual, expected, msg) {
  eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function align256(n) {
  return Math.ceil(n / 256) * 256;
}

const DECOMP = DEFAULT_DECOMP;
const EXPECTED_TYPE_KEYS = Object.freeze([
  'NONE', 'SPAWN', 'WARP_NODE', 'RED_COIN', 'HIDDEN_RED_COIN_STAR', 'YELLOW_COIN',
  'BOBOMB', 'GOOMBA', 'SIGNPOST', 'TREE', 'CANNON_CLOSED', 'CANNON_OPEN',
  'BREAKABLE_BOX', 'ONE_UP_HEART', 'METAL_BALL', 'CHAIN_CHOMP_GATE', 'SEESAW',
  'GRATE', 'CHECKERBOARD_ELEVATOR', 'PURPLE_SWITCH', 'BOBOMB_BUDDY', 'STAR',
  'KING_BOBOMB', 'KOOPA', 'BUBBLE_TREE', 'WATER_BOMB_SPAWNER', 'HIDDEN_1UP',
  'WING_CAP_BOX', 'WOODEN_POST', 'HIDDEN_STAR_TRIGGER', 'CHAIN_CHOMP',
  'EXCLAMATION_BOX', 'KOOPA_RACE_ENDPOINT',
]);
const TYPE_ID_BY_KEY = Object.freeze(Object.fromEntries(EXPECTED_TYPE_KEYS.map((k, i) => [k, i])));

const SPAWN_SOURCE_FILES = Object.freeze([
  'levels/bob/script.c',
  'levels/bob/areas/1/macro.inc.c',
  'levels/bob/areas/1/trajectory.inc.c',
  'levels/bob/areas/1/collision.inc.c',
  'levels/bob/leveldata.c',
  'include/macro_presets.h',
  'include/macro_presets.inc.c',
  'include/object_constants.h',
  'include/dialog_ids.h',
  'include/model_ids.h',
  'include/behavior_data.h',
  'src/game/level_update.h',
]);
const REQUIRED_LEVELDATA_INCLUDES = Object.freeze([
  'levels/bob/areas/1/collision.inc.c',
  'levels/bob/areas/1/macro.inc.c',
  'levels/bob/areas/1/trajectory.inc.c',
]);
const EXPECTED_OUTPUT_FILES = Object.freeze([
  'bobomb_map.bs',
  'bobomb_map_spawn.bs',
  'bobomb_collision_probe.bs',
  'bobomb_spawn_probe.bs',
  'bobomb_spawn_view.bs',
  'bobomb_spawn_markers.bs',
  'bobomb_play.bs',
  'bobomb_map.bsrom',
  'bobomb_map.manifest.json',
]);
const EXPECTED_MANIFEST_FILES = Object.freeze({
  bs: 'bobomb_map.bs',
  spawnBs: 'bobomb_map_spawn.bs',
  probeBs: 'bobomb_collision_probe.bs',
  spawnProbeBs: 'bobomb_spawn_probe.bs',
  spawnViewBs: 'bobomb_spawn_view.bs',
  spawnMarkersBs: 'bobomb_spawn_markers.bs',
  playBs: 'bobomb_play.bs',
  bsrom: 'bobomb_map.bsrom',
  manifest: 'bobomb_map.manifest.json',
});
const EXPECTED_PATHS_FILES = Object.freeze({
  bs: 'bobomb_map.bs',
  spawnBs: 'bobomb_map_spawn.bs',
  probeBs: 'bobomb_collision_probe.bs',
  spawnProbeBs: 'bobomb_spawn_probe.bs',
  spawnViewBs: 'bobomb_spawn_view.bs',
  spawnMarkersBs: 'bobomb_spawn_markers.bs',
  playBs: 'bobomb_play.bs',
  bsrom: 'bobomb_map.bsrom',
  manifest: 'bobomb_map.manifest.json',
});

// Contract hashes for the current decomp + supplied US ROM under the v2 handedness correction.
const EXPECTED = Object.freeze({
  romSha1: '9bef1128717f958171a4afac3ed78ee2bb4e86ce',
  // Layout outputs under the v2 handedness correction (texture bank 0 unchanged)
  payloadSha256: '21f7737c988c6a5dacf3acd043bcda533307628a1643e08ab6866d493ccb88b0',
  bank0Sha256: '6809387bd7cc2627cb539644bdfccb287c464da133d72ec248438ac942f5e2fa',
  bank1Sha256: '21f7737c988c6a5dacf3acd043bcda533307628a1643e08ab6866d493ccb88b0',
  bank2Sha256: '892b8eb99084eeb270d22082bc774d56eca922a0fa1b8bec127c38295b549b73',
  overviewScriptSha256: '092549295e9321840eeef86dda0d5153c8f56ac6aeaf0eea0a4514164d8b428e',
  overviewCompiledSha256: 'e1725ed721240d87382c6a1b07c18b4d5cac573a33a16b3dc49d79380cacc6e9',
  spawnScriptSha256: 'd6f0f4c304e7a73c32dac454557b716a6dd9e1286622bdc6fe41635d32846fcd',
  spawnCompiledSha256: 'fbd59a62e16cfc8ec98e15d8085c3d18a47fd5bc8720feb72038c95900da8574',
  probeScriptSha256: '48e9a82af2f49520bd0731b41af73bd4ec615575f6a39ba737154c7dbe254547',
  probeCompiledSha256: 'a78a8bef46ea1eb0aeccfce601cbd0eedf31a6d4e695ab6c6f1ff685b3aa51e7',
  // Stage 5 outputs regenerated with the v2 handedness correction
  spawnPackageSha256: '0fa1c4a716fdd9af688580794988dc3b25ed65ab276f1aba6732597c7a4af80a',
  bsromSha256: 'd25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef',
  spawnProbeScriptSha256: 'a41ab08e5389b2a82c529adea856eb449c7f813022fffbb25a20ae4d1ed4fa92',
  spawnProbeCompiledSha256: '608033dc6d15ef4ebc3c3597ed2e73630ce4d0986d938d9fcf0d2e5eb32aea92',
  spawnViewScriptSha256: 'fd14b7a74238fb5afe7c8cb31c755a503c45a1563195475798dc3e47b785e7fb',
  spawnViewCompiledSha256: 'a02c8fa13223b1a0dbd55e1ce0383f055a0a0a8f3186c978644ee65c9943477e',
  spawnMarkersScriptSha256: '29c240a4e45e9cc0abec6b68e13d6edb9f6322888e23e46344278eb1a6e97c86',
  spawnMarkersCompiledSha256: '2967c24e9c0fb5d3edd7317f43589f96d6da866e102fe18bb654807cbe018e35',
});

// -------------------------------------------------------------- generic helpers

function stripCComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

function splitTopLevel(text, delim = ',') {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === delim && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

function parseCallFromLine(line) {
  const clean = stripCComments(line).trim().replace(/,$/, '').trim();
  const m = /^([A-Za-z_]\w*)\s*\(/.exec(clean);
  if (!m) return null;
  const open = clean.indexOf('(', m[0].length - 1);
  let depth = 0;
  let close = -1;
  for (let i = open; i < clean.length; i++) {
    if (clean[i] === '(') depth++;
    else if (clean[i] === ')') {
      depth--;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close < 0) throw new Error('Unbalanced call line: ' + line.trim());
  const body = clean.slice(open + 1, close).trim();
  return {
    name: m[1],
    args: body.length === 0 ? [] : splitTopLevel(body),
  };
}

// ------------------------------------------------------- independent C expressions

function tokenizeIntExpr(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i;
      if (/^0[xX]/.test(text.slice(i))) {
        j = i + 2;
        while (j < text.length && /[0-9a-fA-F]/.test(text[j])) j++;
      } else {
        while (j < text.length && /[0-9]/.test(text[j])) j++;
      }
      while (j < text.length && /[uUlL]/.test(text[j])) j++;
      const raw = text.slice(i, j).replace(/[uUlL]+$/g, '');
      const value = /^0[xX]/.test(raw) ? parseInt(raw.slice(2), 16) : parseInt(raw, 10);
      if (!Number.isFinite(value)) throw new Error('Bad integer literal: ' + raw);
      tokens.push({ t: 'num', v: value });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      tokens.push({ t: 'id', v: text.slice(i, j) });
      i = j;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (['<<', '>>', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ t: 'op', v: two });
      i += 2;
      continue;
    }
    if ('+-*/%()~!&|^<>?:'.includes(ch)) {
      tokens.push({ t: 'op', v: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character in C integer expression: ${ch} (${text})`);
  }
  return tokens;
}

function expandIntTokens(tokens, ctx, depth = 0, disabled = new Set()) {
  if (depth > 80) throw new Error('C macro expansion depth exceeded');
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.t !== 'id') { out.push(tk); continue; }
    const name = tk.v;
    if (disabled.has(name)) { out.push(tk); continue; }
    const fn = ctx.funcs.get(name);
    if (fn) {
      if (!(tokens[i + 1] && tokens[i + 1].t === 'op' && tokens[i + 1].v === '(')) {
        out.push(tk);
        continue;
      }
      let depthParen = 1;
      let j = i + 2;
      const args = [];
      let current = [];
      let closed = false;
      for (; j < tokens.length; j++) {
        const t = tokens[j];
        if (t.t === 'op' && t.v === '(') {
          depthParen++;
          current.push(t);
        } else if (t.t === 'op' && t.v === ')') {
          depthParen--;
          if (depthParen === 0) { args.push(current); closed = true; break; }
          current.push(t);
        } else if (t.t === 'op' && t.v === ',' && depthParen === 1) {
          args.push(current);
          current = [];
        } else {
          current.push(t);
        }
      }
      if (!closed) throw new Error('Unclosed macro call ' + name);
      if (fn.params.length === 0 && args.length === 1 && args[0].length === 0) args.length = 0;
      if (args.length !== fn.params.length) {
        throw new Error(`Macro ${name} expects ${fn.params.length} args, got ${args.length}`);
      }
      const bodyTokens = tokenizeIntExpr(fn.body);
      const substituted = [];
      const nextDisabled = new Set([...disabled, name]);
      for (const bt of bodyTokens) {
        if (bt.t === 'id' && fn.params.includes(bt.v)) {
          const idx = fn.params.indexOf(bt.v);
          const argExpanded = expandIntTokens(args[idx], ctx, depth + 1, nextDisabled);
          substituted.push({ t: 'op', v: '(' }, ...argExpanded, { t: 'op', v: ')' });
        } else {
          substituted.push(bt);
        }
      }
      const expandedBody = expandIntTokens(substituted, ctx, depth + 1, nextDisabled);
      out.push({ t: 'op', v: '(' }, ...expandedBody, { t: 'op', v: ')' });
      i = j;
      continue;
    }
    if (ctx.constants.has(name)) {
      const bodyTokens = tokenizeIntExpr(String(ctx.constants.get(name)));
      const expanded = expandIntTokens(bodyTokens, ctx, depth + 1, new Set([...disabled, name]));
      out.push({ t: 'op', v: '(' }, ...expanded, { t: 'op', v: ')' });
      continue;
    }
    out.push(tk);
  }
  return out;
}

function evalIntTokens(tokens, exprLabel) {
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const prec = new Map([
    ['||', 1], ['&&', 2], ['|', 3], ['^', 4], ['&', 5],
    ['==', 6], ['!=', 6], ['<', 7], ['>', 7], ['<=', 7], ['>=', 7],
    ['<<', 8], ['>>', 8], ['+', 9], ['-', 9], ['*', 10], ['/', 10], ['%', 10],
  ]);
  function parseUnary() {
    const t = peek();
    if (!t) throw new Error('Unexpected end of C expression: ' + exprLabel);
    if (t.t === 'op' && ['+', '-', '~', '!'].includes(t.v)) {
      take();
      const v = parseUnary();
      if (t.v === '+') return v;
      if (t.v === '-') return -v;
      if (t.v === '~') return (~v) >>> 0;
      return v ? 0 : 1;
    }
    if (t.t === 'op' && t.v === '(') {
      take();
      const v = parseBinary(0);
      const close = take();
      if (!close || close.t !== 'op' || close.v !== ')') throw new Error('Missing ) in C expression: ' + exprLabel);
      return v;
    }
    if (t.t === 'num') { take(); return t.v; }
    if (t.t === 'id') throw new Error(`Unknown C symbol ${t.v} in expression: ${exprLabel}`);
    throw new Error(`Unexpected token ${t.v} in C expression: ${exprLabel}`);
  }
  function parseBinary(minPrec) {
    let left = parseUnary();
    while (true) {
      const t = peek();
      if (!t || t.t !== 'op') break;
      const p = prec.get(t.v);
      if (p == null || p < minPrec) break;
      take();
      const right = parseBinary(p + 1);
      switch (t.v) {
        case '||': left = (left || right) ? 1 : 0; break;
        case '&&': left = (left && right) ? 1 : 0; break;
        case '|': left = (left | right) >>> 0; break;
        case '^': left = (left ^ right) >>> 0; break;
        case '&': left = (left & right) >>> 0; break;
        case '==': left = left === right ? 1 : 0; break;
        case '!=': left = left !== right ? 1 : 0; break;
        case '<': left = left < right ? 1 : 0; break;
        case '>': left = left > right ? 1 : 0; break;
        case '<=': left = left <= right ? 1 : 0; break;
        case '>=': left = left >= right ? 1 : 0; break;
        case '<<': left = (left << right) >>> 0; break;
        case '>>': left = left >>> right; break;
        case '+': left = left + right; break;
        case '-': left = left - right; break;
        case '*': left = left * right; break;
        case '/': left = right === 0 ? 0 : Math.trunc(left / right); break;
        case '%': left = right === 0 ? 0 : left % right; break;
        default: throw new Error('Unsupported operator ' + t.v);
      }
    }
    return left;
  }
  if (!tokens.length) throw new Error('Empty C expression: ' + exprLabel);
  const value = parseBinary(0);
  if (pos !== tokens.length) throw new Error('Trailing tokens in C expression: ' + exprLabel);
  return value;
}

function evalCExpr(expr, ctx, label = '') {
  const clean = stripCComments(String(expr)).trim();
  const tokens = tokenizeIntExpr(clean);
  const expanded = expandIntTokens(tokens, ctx, 0, new Set());
  return evalIntTokens(expanded, label || clean);
}

function enumRawEntries(source, enumName) {
  const clean = stripCComments(source);
  const m = new RegExp(`enum\\s+${enumName}\\s*\\{([\\s\\S]*?)\\}`).exec(clean);
  if (!m) throw new Error('Could not find enum ' + enumName);
  const entries = [];
  for (const raw of m[1].split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const eqPos = entry.indexOf('=');
    if (eqPos >= 0) entries.push({ name: entry.slice(0, eqPos).trim(), expr: entry.slice(eqPos + 1).trim() });
    else entries.push({ name: entry, expr: null });
  }
  return entries;
}

function addEnumToCtx(source, enumName, ctx) {
  const entries = enumRawEntries(source, enumName);
  let next = 0;
  const out = [];
  for (const { name, expr } of entries) {
    let value = next;
    if (expr !== null) value = evalCExpr(expr, ctx, `${enumName}.${name}`);
    out.push({ name, value });
    ctx.constants.set(name, String(value));
    next = value + 1;
  }
  return out;
}

function loadDefinesIntoCtx(source, ctx) {
  const joined = String(source).replace(/\\[ \t]*\r?\n/g, ' ');
  const clean = stripCComments(joined);
  const re = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(?:\(([^)]*)\))?[ \t]+(.+)$/gm;
  let m;
  while ((m = re.exec(clean))) {
    const name = m[1];
    const body = m[3].trim();
    if (!body) continue;
    if (m[2] !== undefined) {
      const params = m[2].split(',').map((s) => s.trim()).filter(Boolean);
      ctx.funcs.set(name, { params, body });
    } else {
      ctx.constants.set(name, body);
    }
  }
}

function buildDecompContext(decompDir) {
  const ctx = { constants: new Map(), funcs: new Map() };
  for (const rel of ['include/behavior_data.h', 'include/model_ids.h', 'include/object_constants.h', 'include/level_commands.h']) {
    loadDefinesIntoCtx(fs.readFileSync(path.join(decompDir, rel), 'utf8'), ctx);
  }
  addEnumToCtx(fs.readFileSync(path.join(decompDir, 'include/dialog_ids.h'), 'utf8'), 'DialogID', ctx);
  addEnumToCtx(fs.readFileSync(path.join(decompDir, 'src/game/level_update.h'), 'utf8'), 'WarpNodes', ctx);
  return ctx;
}

// ------------------------------------------------------ independent decomp parsers

function parseMacroPresetTableIndependent(decompDir, ctx) {
  const headerSource = fs.readFileSync(path.join(decompDir, 'include/macro_presets.h'), 'utf8');
  const names = enumRawEntries(headerSource, 'MacroPresets').map((e) => e.name).filter((n) => n !== 'macro_count');
  const incSource = stripCComments(fs.readFileSync(path.join(decompDir, 'include/macro_presets.inc.c'), 'utf8'));
  const marker = incSource.indexOf('sMacroObjectPresets');
  if (marker < 0) throw new Error('sMacroObjectPresets table missing');
  const open = incSource.indexOf('{', marker);
  let depth = 0;
  let close = -1;
  for (let i = open; i < incSource.length; i++) {
    if (incSource[i] === '{') depth++;
    else if (incSource[i] === '}') {
      depth--;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close < 0) throw new Error('sMacroObjectPresets table unbalanced');
  const body = incSource.slice(open + 1, close);
  const rows = [];
  let d = 0;
  let start = -1;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') {
      if (d === 0) start = i + 1;
      d++;
    } else if (body[i] === '}') {
      d--;
      if (d === 0 && start >= 0) {
        rows.push(body.slice(start, i).trim());
        start = -1;
      }
    }
  }
  if (rows.length !== names.length) {
    throw new Error(`macro preset row count ${rows.length} != enum count ${names.length}`);
  }
  const byName = new Map();
  for (let i = 0; i < names.length; i++) {
    const args = splitTopLevel(rows[i]);
    if (args.length !== 3) throw new Error(`Malformed macro preset row ${i}: ${rows[i]}`);
    byName.set(names[i], {
      behavior: args[0].trim(),
      model: args[1].trim(),
      paramExpr: args[2].trim(),
    });
  }
  return { names, byName };
}

function resolvePreset(presetTable, ctx, name) {
  const raw = presetTable.byName.get(name);
  if (!raw) throw new Error('Unknown macro preset ' + name);
  return {
    ...raw,
    modelId: evalCExpr(raw.model, ctx, `preset ${name} model`),
    paramValue: evalCExpr(raw.paramExpr, ctx, `preset ${name} param`),
  };
}

function parseMacroObjectsIndependent(source) {
  const lines = source.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s*MACRO_OBJECT(?:_WITH_BHV_PARAM)?\s*\(/.test(line)) continue;
    const call = parseCallFromLine(line);
    if (!call) continue;
    if (call.name !== 'MACRO_OBJECT' && call.name !== 'MACRO_OBJECT_WITH_BHV_PARAM') continue;
    out.push({ lineNumber: i + 1, lineText: line.trim(), kind: call.name, args: call.args });
  }
  return out;
}

function parseScriptIndependent(source) {
  const lines = source.split(/\r?\n/);
  const objects = [];
  const warps = [];
  let mario = null;
  let marioPos = null;
  let block = 'level_bob_entry';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const blockMatch = /static\s+const\s+LevelScript\s+([A-Za-z_]\w*)\s*\[\s*\]/.exec(line);
    if (blockMatch) block = blockMatch[1];
    else {
      const levelBlock = /const\s+LevelScript\s+([A-Za-z_]\w*)\s*\[\s*\]/.exec(line);
      if (levelBlock) block = levelBlock[1];
    }
    if (/\bMARIO\s*\(/.test(line)) {
      const call = parseCallFromLine(line);
      if (call && call.name === 'MARIO') {
        mario = { lineNumber: i + 1, lineText: line.trim(), args: call.args };
      }
    }
    if (/\bMARIO_POS\s*\(/.test(line)) {
      const call = parseCallFromLine(line);
      if (call && call.name === 'MARIO_POS') {
        marioPos = { lineNumber: i + 1, lineText: line.trim(), args: call.args };
      }
    }
    if (!/^\s*(OBJECT(?:_WITH_ACTS)?|WARP_NODE)\s*\(/.test(line)) continue;
    const call = parseCallFromLine(line);
    if (!call) continue;
    if (call.name === 'WARP_NODE') {
      warps.push({ lineNumber: i + 1, lineText: line.trim(), args: call.args });
    } else if (call.name === 'OBJECT' || call.name === 'OBJECT_WITH_ACTS') {
      objects.push({ block, lineNumber: i + 1, lineText: line.trim(), kind: call.name, args: call.args });
    }
  }
  return { objects, warps, mario, marioPos };
}

function parseSpecialObjectsIndependent(source) {
  const lines = source.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^\s*SPECIAL_OBJECT\s*\(/.test(line)) continue;
    const call = parseCallFromLine(line);
    if (!call || call.name !== 'SPECIAL_OBJECT') continue;
    out.push({ lineNumber: i + 1, lineText: line.trim(), args: call.args });
  }
  return out;
}

function parseTrajectoriesIndependent(source, ctx) {
  const clean = stripCComments(source);
  const re = /const\s+Trajectory\s+([A-Za-z_]\w*)\s*\[\s*\]\s*=\s*\{([\s\S]*?)\};/g;
  const trajectories = [];
  let m;
  while ((m = re.exec(clean))) {
    const name = m[1];
    const body = m[2];
    const points = [];
    let ended = false;
    const pointRe = /TRAJECTORY_POS\s*\(([^)]*)\)|TRAJECTORY_END\s*\(([^)]*)\)/g;
    let pm;
    while ((pm = pointRe.exec(body))) {
      if (pm[0].startsWith('TRAJECTORY_END')) { ended = true; break; }
      const args = splitTopLevel(pm[1]);
      if (args.length !== 4) throw new Error(`${name}: malformed TRAJECTORY_POS`);
      const nums = args.map((a, idx) => evalCExpr(a, ctx, `${name} point ${idx}`));
      points.push({
        id: nums[0],
        positionSm64: [nums[1], nums[2], nums[3]],
        positionRawQ88: (() => {
          const x = Math.round(nums[1] / 2);
          return [x === 0 ? 0 : -x, Math.round(nums[2] / 2), Math.round(nums[3] / 2)];
        })(),
      });
    }
    if (!ended) throw new Error(`${name}: missing TRAJECTORY_END`);
    trajectories.push({ name, pointCount: points.length, points });
  }
  return trajectories;
}

// ----------------------------------------------------- independent BSPN decoding

function decodeSpawnPackageIndependent(buf) {
  const totalBytes = buf.length;
  const magic = buf.toString('ascii', 0, 4);
  const version = buf.readUInt8(4);
  const reserved = buf.readUInt8(5);
  const recordCount = buf.readUInt16LE(6);
  const trailerOffset = totalBytes - 4;
  const trailer = buf.toString('ascii', trailerOffset, totalBytes);
  const expectedBytes = 8 + recordCount * 10 + 4;
  const records = [];
  let offset = 8;
  for (let i = 0; i < recordCount; i++) {
    if (offset + 10 > trailerOffset) break;
    records.push({
      recordIndex: i,
      offset,
      type: buf.readUInt8(offset),
      yaw: buf.readUInt8(offset + 1),
      act: buf.readUInt8(offset + 2),
      param: buf.readUInt8(offset + 3),
      x: buf.readInt16LE(offset + 4),
      y: buf.readInt16LE(offset + 6),
      z: buf.readInt16LE(offset + 8),
      bytes: [...buf.subarray(offset, offset + 10)],
    });
    offset += 10;
  }
  return { totalBytes, magic, version, reserved, recordCount, trailer, trailerOffset, expectedBytes, records, endOffset: offset };
}

function parseBsromText(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let sawHeader = false;
  let bank = -1;
  let bankLen = 0;
  let parts = [];
  const banks = new Map();
  const lengths = new Map();
  const order = [];
  const flush = () => {
    if (bank < 0) return;
    const bytes = Buffer.from(parts.join(''), 'base64');
    banks.set(bank, bytes);
    lengths.set(bank, bankLen);
    order.push(bank);
    bank = -1;
    parts = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (!sawHeader) {
      eq(line, 'BSROM 1', 'BSROM header');
      sawHeader = true;
      continue;
    }
    const m = /^BANK\s+(\d+)\s+(\d+)$/.exec(line);
    if (m) {
      flush();
      bank = Number(m[1]);
      bankLen = Number(m[2]);
      continue;
    }
    parts.push(line);
  }
  flush();
  eq(sawHeader, true, 'BSROM header present');
  return { banks, lengths, order };
}

// ------------------------------------------------- independent record builders

function yawByteFor(deg) {
  const sourceByte = Math.round((deg * 256) / 360) & 255;
  return (-sourceByte) & 255;
}
function yawDegreesFor(byte) {
  return (byte * 360) / 256;
}
function rawFor(sm64) {
  const x = Math.round(sm64[0] / 2);
  return [x === 0 ? 0 : -x, Math.round(sm64[1] / 2), Math.round(sm64[2] / 2)];
}
function worldFor(raw) {
  return [raw[0] / 256, raw[1] / 256, raw[2] / 256];
}
function actsFor(mask) {
  // Matches the manifest convention: 0x1F means "all acts 1..6".
  if (mask === 0x1f) return [1, 2, 3, 4, 5, 6];
  const out = [];
  for (let act = 1; act <= 6; act++) if (mask & (1 << (act - 1))) out.push(act);
  return out;
}

function expectedTypeKey(behavior, model, presetParam, category) {
  if (category === 'special') {
    if (behavior === 'bhvTree' && model === 'MODEL_BOB_BUBBLY_TREE') return 'BUBBLE_TREE';
    throw new Error(`Unclassified special behavior ${behavior} model ${model}`);
  }
  switch (behavior) {
    case 'bhvSpinAirborneWarp':
    case 'bhvFadingWarp': return 'WARP_NODE';
    case 'bhvRedCoin': return 'RED_COIN';
    case 'bhvHiddenRedCoinStar': return 'HIDDEN_RED_COIN_STAR';
    case 'bhvYellowCoin':
    case 'bhvOneCoin':
    case 'bhvCoinFormation': return 'YELLOW_COIN';
    case 'bhvBobomb': return 'BOBOMB';
    case 'bhvGoomba':
    case 'bhvGoombaTripletSpawner': return 'GOOMBA';
    case 'bhvMessagePanel': return 'SIGNPOST';
    case 'bhvCannonClosed': return 'CANNON_CLOSED';
    case 'bhvWaterBombCannon': return 'CANNON_OPEN';
    case 'bhvBreakableBox':
    case 'bhvBreakableBoxSmall': return 'BREAKABLE_BOX';
    case 'bhv1Up':
    case 'bhvRecoveryHeart': return 'ONE_UP_HEART';
    case 'bhvBoBBowlingBallSpawner':
    case 'bhvTTMBowlingBallSpawner':
    case 'bhvPitBowlingBall': return 'METAL_BALL';
    case 'bhvChainChompGate': return 'CHAIN_CHOMP_GATE';
    case 'bhvSeesawPlatform': return 'SEESAW';
    case 'bhvOpenableGrill': return 'GRATE';
    case 'bhvCheckerboardElevatorGroup': return 'CHECKERBOARD_ELEVATOR';
    case 'bhvFloorSwitchGrills': return 'PURPLE_SWITCH';
    case 'bhvBobombBuddy':
    case 'bhvBobombBuddyOpensCannon': return 'BOBOMB_BUDDY';
    case 'bhvStar':
    case 'bhvHiddenStar': return 'STAR';
    case 'bhvKingBobomb': return 'KING_BOBOMB';
    case 'bhvKoopa': return 'KOOPA';
    case 'bhvWaterBombSpawner': return 'WATER_BOMB_SPAWNER';
    case 'bhvHidden1Up':
    case 'bhvHidden1UpInPoleSpawner':
    case 'bhvHidden1UpTrigger': return 'HIDDEN_1UP';
    case 'bhvExclamationBox': return presetParam === 0 ? 'WING_CAP_BOX' : 'EXCLAMATION_BOX';
    case 'bhvWoodenPost': return 'WOODEN_POST';
    case 'bhvHiddenStarTrigger': return 'HIDDEN_STAR_TRIGGER';
    case 'bhvChainChomp': return 'CHAIN_CHOMP';
    case 'bhvKoopaRaceEndpoint': return 'KOOPA_RACE_ENDPOINT';
    default:
      throw new Error(`Unclassified behavior ${behavior} (${model})`);
  }
}

function expectedProjection(camera, sm64Position) {
  const cx = camera.positionRawQ88[0] / 256;
  const cy = camera.positionRawQ88[1] / 256;
  const cz = camera.positionRawQ88[2] / 256;
  const yaw = ((camera.yaw & 255) / 256) * Math.PI * 2;
  let pitchUnits = camera.pitch;
  if (pitchUnits >= 128) pitchUnits -= 256;
  const pitch = (pitchUnits / 256) * Math.PI * 2;
  const cyaw = Math.cos(yaw);
  const syaw = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const v00 = cyaw, v01 = 0, v02 = -syaw;
  const v10 = -sp * syaw, v11 = cp, v12 = -sp * cyaw;
  const v20 = cp * syaw, v21 = sp, v22 = cp * cyaw;
  const focal = 128 / Math.tan(((camera.fov * Math.PI) / 180) / 2);
  const wx = -sm64Position[0] / 512;
  const wy = sm64Position[1] / 512;
  const wz = sm64Position[2] / 512;
  const dx = wx - cx;
  const dy = wy - cy;
  const dz = wz - cz;
  const viewX = v00 * dx + v01 * dy + v02 * dz;
  const viewY = v10 * dx + v11 * dy + v12 * dz;
  const viewZ = v20 * dx + v21 * dy + v22 * dz;
  const floatingX = 128 + (focal * viewX) / viewZ;
  const floatingY = 128 - (focal * viewY) / viewZ;
  return {
    viewX, viewY, viewZ,
    floatingX, floatingY,
    screenX: Math.round(floatingX),
    screenY: Math.round(floatingY),
    visible: viewZ >= 0.0625 && floatingX >= 1 && floatingX <= 254 && floatingY >= 1 && floatingY <= 254,
  };
}

// ---------------------------------------------------------------- test runners

async function runOne(outDir) {
  return generateBobombMap({ outDir, quiet: true });
}

async function main() {
  if (!fs.existsSync(DECOMP) || !fs.existsSync(DEFAULT_ROM) || !fs.existsSync(path.join(DECOMP, 'assets.json'))) {
    console.log('SKIP bobomb spawn (SM64 decomp / supplied US ROM not present)');
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-spawn-'));
  const outA = path.join(tmpRoot, 'a');
  const outB = path.join(tmpRoot, 'b');
  try {
    const resA = await runOne(outA);
    const resB = await runOne(outB);
    const m = resA.manifest;
    const mB = resB.manifest;

    const fileA = Object.fromEntries(EXPECTED_OUTPUT_FILES.map((f) => [f, fs.readFileSync(path.join(outA, f))]));
    const fileB = Object.fromEntries(EXPECTED_OUTPUT_FILES.map((f) => [f, fs.readFileSync(path.join(outB, f))]));
    const textA = Object.fromEntries(EXPECTED_OUTPUT_FILES.map((f) => [f, fileA[f].toString('utf8')]));
    const textB = Object.fromEntries(EXPECTED_OUTPUT_FILES.map((f) => [f, fileB[f].toString('utf8')]));
    const manifestTextA = textA['bobomb_map.manifest.json'];
    const manifestTextB = textB['bobomb_map.manifest.json'];
    const bsromTextA = textA['bobomb_map.bsrom'];
    const bsromTextB = textB['bobomb_map.bsrom'];
    const spawnProbeText = textA['bobomb_spawn_probe.bs'];
    const spawnViewText = textA['bobomb_spawn_view.bs'];
    const markerText = textA['bobomb_spawn_markers.bs'];
    const overviewText = textA['bobomb_map.bs'];
    const spawnText = textA['bobomb_map_spawn.bs'];
    const probeText = textA['bobomb_collision_probe.bs'];

    // ------------------------------------------------------------ 1. determinism
    eq(fs.readdirSync(outA).sort().join('\n'), [...EXPECTED_OUTPUT_FILES].sort().join('\n'), 'first run emits exactly the 9 expected files');
    eq(fs.readdirSync(outB).sort().join('\n'), [...EXPECTED_OUTPUT_FILES].sort().join('\n'), 'second run emits exactly the 9 expected files');
    for (const f of EXPECTED_OUTPUT_FILES) {
      eq(Buffer.compare(fileA[f], fileB[f]), 0, `two runs produce byte-identical ${f}`);
    }
    eq(manifestTextA, manifestTextB, 'second run manifest text identical');
    eq(bsromTextA, bsromTextB, 'second run BSROM text identical');
    eq(manifestTextA, JSON.stringify(m, null, 2) + '\n', 'manifest file serialization is JSON.stringify(manifest,null,2)+newline');
    eq(manifestTextB, JSON.stringify(mB, null, 2) + '\n', 'second manifest file serialization matches returned manifest');
    eqJson(m, mB, 'returned manifests equal across runs');
    eq(sha256(fileA['bobomb_map.manifest.json']), sha256(fileB['bobomb_map.manifest.json']), 'manifest hash stable');
    eq(sha256(fileA['bobomb_map.bsrom']), sha256(fileB['bobomb_map.bsrom']), 'BSROM hash stable');

    // Returned values and path objects.
    eq(resA.outDir, path.resolve(outA), 'returned outDir resolves to requested dir');
    eq(resB.outDir, path.resolve(outB), 'second returned outDir resolves to requested dir');
    eqJson(m.files, EXPECTED_MANIFEST_FILES, 'manifest.files lists all 9 outputs');
    eq(Object.keys(m.files).length, 9, 'manifest.files has 9 entries');
    eqJson(Object.keys(resA.paths), Object.keys(EXPECTED_PATHS_FILES), 'returned paths keys');
    for (const [key, fname] of Object.entries(EXPECTED_PATHS_FILES)) {
      eq(resA.paths[key], path.join(resA.outDir, fname), `returned paths.${key} points at ${fname}`);
      eq(resB.paths[key], path.join(resB.outDir, fname), `second returned paths.${key} points at ${fname}`);
      ok(fs.existsSync(resA.paths[key]), `returned paths.${key} exists`);
      ok(fs.existsSync(resB.paths[key]), `second returned paths.${key} exists`);
    }
    eq(resA.script, overviewText, 'returned script equals overview file');
    eq(resA.spawnScript, spawnText, 'returned spawnScript equals spawn file');
    eq(resA.probeScript, probeText, 'returned probeScript equals collision probe file');
    eq(resA.spawnProbeScript, spawnProbeText, 'returned spawnProbeScript equals spawn probe file');
    eq(resA.spawnViewScript, spawnViewText, 'returned spawnViewScript equals spawn view file');
    eq(resA.spawnMarkerScript, markerText, 'returned spawnMarkerScript equals spawn markers file');
    eq(Buffer.isBuffer(resA.spawnPackage), true, 'returned spawnPackage is a Buffer');
    eq(Buffer.isBuffer(resA.collisionPackage), true, 'returned collisionPackage is a Buffer');
    ok(resA.payload && typeof resA.payload.length === 'number', 'returned payload is a byte array');
    ok(resA.textureBank && typeof resA.textureBank.length === 'number', 'returned textureBank is a byte array');
    for (const key of ['script', 'spawnScript', 'probeScript', 'spawnProbeScript', 'spawnViewScript', 'spawnMarkerScript', 'bsromText']) {
      eq(resB[key], resA[key], `returned ${key} identical across runs`);
    }
    for (const key of ['spawnPackage', 'collisionPackage', 'payload', 'textureBank']) {
      eq(sha256(resB[key]), sha256(resA[key]), `returned ${key} bytes identical across runs`);
    }
    eq(sha256(resA.payload), EXPECTED.payloadSha256, 'returned payload hash unchanged');
    eq(sha256(resA.textureBank), EXPECTED.bank0Sha256, 'returned texture bank hash unchanged');
    eq(sha256(resA.collisionPackage), EXPECTED.bank2Sha256, 'returned collision package hash unchanged');
    eq(sha256(resA.spawnPackage), EXPECTED.spawnPackageSha256, 'returned spawn package hash');
    eq(resA.spawnPackage.length, 1372, 'returned spawn package length 1372');
    eq(resA.bsromText, bsromTextA, 'returned bsromText equals BSROM file');

    // ------------------------------------------------------ shared manifest basics
    eq(m.schema, 'bssembler-bobomb-map-manifest', 'manifest schema');
    eq(m.version, 5, 'manifest version 5');
    eq(m.generator, 'tools/import-bobomb-map.mjs', 'manifest generator');
    eq(m.source.rom.sha1, EXPECTED.romSha1, 'manifest ROM sha1');
    eq(m.source.rom.sha1, m.source.rom.expectedSha1, 'ROM expected sha1 matches');
    eq(m.source.rom.verified, true, 'ROM verified flag');
    eq(m.source.rom.bytes, 8388608, 'ROM byte count');
    eq(m.coordinateSystem.worldUnitsPerSm64Unit, 1 / 512, 'world units per SM64 unit');
    eq(m.coordinateSystem.rawQ88PerSm64Unit, 0.5, 'raw Q8.8 per SM64 unit');
    eq(m.coordinateSystem.yUp, true, 'coordinate system yUp');
    eq(m.coordinateSystem.xMirrored, true, 'coordinate system x mirrored');
    eq(m.coordinateSystem.angles, 'degrees -> source byte = round(deg * 256 / 360) & 255; mirrored yaw byte = -source byte & 255', 'coordinate system angles convention');
    eq(m.cameras.overview.fov, 65, 'overview camera fov unchanged');
    eq(m.cameras.spawn.fov, 65, 'spawn camera fov unchanged');

    // ------------------------------------------------------ independent decomp parse
    const ctx = buildDecompContext(DECOMP);
    // sanity-check the independent resolver against key decomp constants
    eq(evalCExpr('DIALOG_015', ctx), 15, 'independent resolver DIALOG_015');
    eq(evalCExpr('DIALOG_095', ctx), 95, 'independent resolver DIALOG_095');
    eq(evalCExpr('WARP_NODE_0A', ctx), 10, 'independent resolver WARP_NODE_0A');
    eq(evalCExpr('WARP_NODE_SUCCESS', ctx), 240, 'independent resolver WARP_NODE_SUCCESS');
    eq(evalCExpr('WARP_NODE_DEATH', ctx), 241, 'independent resolver WARP_NODE_DEATH');
    eq(evalCExpr('BPARAM2(0x03)', ctx), 3 << 16, 'independent resolver BPARAM2(0x03)');
    eq(evalCExpr('BPARAM1(STAR_INDEX_ACT_4)', ctx), 3 << 24, 'independent resolver BPARAM1(STAR_INDEX_ACT_4)');
    eq(evalCExpr('BPARAM1(0) | BPARAM2(40)', ctx), 40 << 16, 'independent resolver combined BPARAM');
    eq(evalCExpr('ALL_ACTS', ctx), 63, 'independent resolver ALL_ACTS');
    eq(evalCExpr('ACT_3 | ACT_4 | ACT_5 | ACT_6', ctx), 60, 'independent resolver ACT_3..6');

    // Source hashes bound in manifest.source and spawnTable.sources.
    const sourceHashKeys = Object.keys(m.source.filesSha256);
    ok(sourceHashKeys.length >= SPAWN_SOURCE_FILES.length, 'source.filesSha256 has all bound source files');
    for (const [rel, expectedHash] of Object.entries(m.source.filesSha256)) {
      const p = path.join(DECOMP, rel);
      ok(fs.existsSync(p), `source.filesSha256 path exists: ${rel}`);
      if (fs.existsSync(p)) eq(sha256(fs.readFileSync(p)), expectedHash, `source.filesSha256 hash matches disk: ${rel}`);
    }
    eqJson(Object.keys(m.spawnTable.sources.filesSha256), [...SPAWN_SOURCE_FILES], 'spawnTable.sources.filesSha256 file list');
    for (const rel of SPAWN_SOURCE_FILES) {
      const expectedHash = sha256(fs.readFileSync(path.join(DECOMP, rel)));
      eq(m.spawnTable.sources.filesSha256[rel], expectedHash, `spawn source hash matches disk: ${rel}`);
      eq(m.source.filesSha256[rel], expectedHash, `spawn source hash bound in source.filesSha256: ${rel}`);
    }
    for (const rel of [
      'levels/bob/areas/1/collision.inc.c',
      'levels/bob/seesaw_platform/collision.inc.c',
      'levels/bob/grate_door/collision.inc.c',
      'levels/bob/chain_chomp_gate/collision.inc.c',
      'include/surface_terrains.h',
    ]) {
      eq(m.source.filesSha256[rel], sha256(fs.readFileSync(path.join(DECOMP, rel))), `collision source hash retained: ${rel}`);
    }

    const levelDataSource = fs.readFileSync(path.join(DECOMP, 'levels/bob/leveldata.c'), 'utf8');
    const levelDataIncludes = [...levelDataSource.matchAll(/#include\s+"([^"]+)"/g)].map((mm) => mm[1]);
    for (const rel of REQUIRED_LEVELDATA_INCLUDES) {
      ok(levelDataIncludes.includes(rel), `leveldata.c includes ${rel}`);
    }

    const macroPresetTable = parseMacroPresetTableIndependent(DECOMP, ctx);
    ok(macroPresetTable.names.length > 300, 'independent macro preset table has >300 presets');
    for (const name of ['macro_chain_chomp', 'macro_red_coin', 'macro_box_wing_cap', 'macro_box_star_act_3', 'macro_bobomb_stationary']) {
      ok(macroPresetTable.byName.has(name), `macro preset table has ${name}`);
    }
    eq(resolvePreset(macroPresetTable, ctx, 'macro_red_coin').paramValue, 0, 'macro_red_coin preset param 0');
    eq(resolvePreset(macroPresetTable, ctx, 'macro_box_wing_cap').paramValue, 0, 'macro_box_wing_cap preset param WING_CAP=0');
    eq(resolvePreset(macroPresetTable, ctx, 'macro_box_star_act_3').paramValue, 11, 'macro_box_star_act_3 preset param 11');
    eq(resolvePreset(macroPresetTable, ctx, 'macro_bobomb_stationary').paramValue, 1, 'macro_bobomb_stationary preset param 1');
    eq(resolvePreset(macroPresetTable, ctx, 'macro_coin_ring_vertical_flying').paramValue, 19, 'macro_coin_ring_vertical_flying preset param 19');

    // --- script.c
    const scriptSource = fs.readFileSync(path.join(DECOMP, 'levels/bob/script.c'), 'utf8');
    const parsedScript = parseScriptIndependent(scriptSource);
    eq(parsedScript.objects.length, 30, 'independent script.c OBJECT/OBJECT_WITH_ACTS count 30');
    eq(parsedScript.warps.length, 7, 'independent script.c WARP_NODE count 7');
    ok(parsedScript.marioPos !== null, 'independent parse found MARIO_POS');
    ok(parsedScript.mario !== null, 'independent parse found MARIO');

    // MARIO / MARIO_POS
    const mario = parsedScript.mario;
    const marioModel = mario.args[0].trim();
    const marioParamExpr = mario.args[1].trim();
    const expectedMario = {
      model: marioModel,
      modelId: evalCExpr(marioModel, ctx),
      bhvParamExpr: marioParamExpr,
      bhvParamValue: evalCExpr(marioParamExpr, ctx),
      behavior: mario.args[2].trim(),
      source: { file: 'levels/bob/script.c', line: mario.lineNumber, text: mario.lineText },
    };
    eqJson(m.spawnTable.mario, expectedMario, 'manifest spawnTable.mario matches independent script.c MARIO');
    eq(m.spawnTable.mario.model, 'MODEL_MARIO', 'mario model MODEL_MARIO');
    eq(m.spawnTable.mario.modelId, 1, 'mario model id 1');
    eq(m.spawnTable.mario.bhvParamExpr, 'BPARAM4(0x01)', 'mario bhvParam expr');
    eq(m.spawnTable.mario.bhvParamValue, 1, 'mario bhvParam value 1');
    eq(m.spawnTable.mario.behavior, 'bhvMario', 'mario behavior');

    const mp = parsedScript.marioPos;
    const mpArea = evalCExpr(mp.args[0], ctx, 'MARIO_POS area');
    const mpYaw = evalCExpr(mp.args[1], ctx, 'MARIO_POS yaw');
    const mpX = evalCExpr(mp.args[2], ctx, 'MARIO_POS x');
    const mpY = evalCExpr(mp.args[3], ctx, 'MARIO_POS y');
    const mpZ = evalCExpr(mp.args[4], ctx, 'MARIO_POS z');
    eq(mpArea, 1, 'MARIO_POS area 1');
    eq(mpYaw, 135, 'MARIO_POS yaw 135');
    eqJson([mpX, mpY, mpZ], [-6558, 0, 6464], 'MARIO_POS position');

    // --- macro.inc.c
    const macroSource = fs.readFileSync(path.join(DECOMP, 'levels/bob/areas/1/macro.inc.c'), 'utf8');
    const parsedMacros = parseMacroObjectsIndependent(macroSource);
    eq(parsedMacros.length, 88, 'independent macro.inc.c count 88');

    // --- trajectory.inc.c
    const trajectorySource = fs.readFileSync(path.join(DECOMP, 'levels/bob/areas/1/trajectory.inc.c'), 'utf8');
    const expectedTrajectories = parseTrajectoriesIndependent(trajectorySource, ctx);
    eq(expectedTrajectories.length, 3, 'independent trajectory.inc.c count 3');
    eqJson(expectedTrajectories.map((t) => t.name), ['bob_seg7_metal_ball_path0', 'bob_seg7_metal_ball_path1', 'bob_seg7_trajectory_koopa'], 'trajectory names/order');
    eq(expectedTrajectories.map((t) => t.pointCount).join(','), '18,27,36', 'trajectory point counts 18/27/36');
    eq(expectedTrajectories.reduce((s, t) => s + t.pointCount, 0), 81, 'trajectory total points 81');
    eqJson(m.spawnTable.trajectories, expectedTrajectories, 'manifest trajectories match independent parse');
    for (const t of expectedTrajectories) {
      eq(t.pointCount, t.points.length, `trajectory ${t.name} pointCount matches points length`);
      for (let i = 0; i < t.points.length; i++) {
        eq(t.points[i].id, i, `trajectory ${t.name} point ${i} sequential id`);
        ok(t.points[i].positionRawQ88.every(Number.isInteger), `trajectory ${t.name} point ${i} raw integers`);
      }
    }
    const mTraj0 = m.spawnTable.trajectories[0];
    eqJson(mTraj0.points[0].positionSm64, [1535, 3839, -5561], 'trajectory path0 first SM64 point');
    eqJson(mTraj0.points[0].positionRawQ88, [-768, 1920, -2780], 'trajectory path0 first raw point (mirrored X)');
    eqJson(mTraj0.points[17].positionSm64, [-2089, 5, -24], 'trajectory path0 last SM64 point');
    eqJson(mTraj0.points[17].positionRawQ88, [1044, 3, -12], 'trajectory path0 last raw point (mirrored X, round(5/2)=3)');
    eqJson(m.spawnTable.trajectories[1].points[0].positionSm64, [524, 2825, -5400], 'trajectory path1 first point');
    eqJson(m.spawnTable.trajectories[2].points[35].positionSm64, [3660, 4242, -4380], 'trajectory koopa last point');

    // --- collision.inc.c special objects
    const collisionSource = fs.readFileSync(path.join(DECOMP, 'levels/bob/areas/1/collision.inc.c'), 'utf8');
    const parsedSpecials = parseSpecialObjectsIndependent(collisionSource);
    eq(parsedSpecials.length, 17, 'independent collision.inc.c SPECIAL_OBJECT count 17');
    for (const sp of parsedSpecials) {
      eq(sp.args.length, 4, 'SPECIAL_OBJECT has 4 args');
      eq(sp.args[0].trim(), 'special_bubble_tree', 'SPECIAL_OBJECT preset special_bubble_tree');
    }

    // ------------------------------------------- expected placement records
    const expectedPlacements = [];
    const spawnRaw = rawFor([mpX, mpY, mpZ]);
    const spawnYawByte = yawByteFor(mpYaw);
    const warp0AValue = evalCExpr('WARP_NODE_0A', ctx);
    expectedPlacements.push({
      category: 'spawn',
      typeKey: 'SPAWN',
      yawByte: spawnYawByte,
      sourceYawDegrees: mpYaw,
      yawDegrees: yawDegreesFor(spawnYawByte),
      actMask: 0x3f,
      acts: actsFor(0x3f),
      param: warp0AValue & 0xff,
      positionSm64: [mpX, mpY, mpZ],
      positionRawQ88: spawnRaw,
      positionWorld: worldFor(spawnRaw),
      source: { file: 'levels/bob/script.c', line: mp.lineNumber, text: mp.lineText, kind: 'MARIO_POS' },
      derivedFrom: 'MARIO_POS',
      warpNodeId: warp0AValue,
      note: 'player spawn derived from MARIO_POS; param is WARP_NODE_0A',
      typeId: TYPE_ID_BY_KEY.SPAWN,
      index: 0,
    });

    // Macros (orders/fields independently derived).
    for (const mo of parsedMacros) {
      const presetName = mo.args[0].trim();
      const preset = resolvePreset(macroPresetTable, ctx, presetName);
      const yawDeg = evalCExpr(mo.args[1], ctx, `macro yaw line ${mo.lineNumber}`);
      const x = evalCExpr(mo.args[2], ctx, `macro x line ${mo.lineNumber}`);
      const y = evalCExpr(mo.args[3], ctx, `macro y line ${mo.lineNumber}`);
      const z = evalCExpr(mo.args[4], ctx, `macro z line ${mo.lineNumber}`);
      const bhvParamExpr = mo.args.length === 6 ? mo.args[5].trim() : '0';
      const sourceBhvParam = evalCExpr(bhvParamExpr, ctx, `macro bhvParam line ${mo.lineNumber}`);
      const effective = preset.paramValue !== 0
        ? ((sourceBhvParam & 0xff00) + (preset.paramValue & 0xff))
        : (sourceBhvParam & 0xffff);
      const param = effective & 0xff;
      const typeKey = expectedTypeKey(preset.behavior, preset.model, preset.paramValue, 'macro');
      const yawByte = yawByteFor(yawDeg);
      const raw = rawFor([x, y, z]);
      expectedPlacements.push({
        category: 'macro',
        typeKey,
        yawByte,
        sourceYawDegrees: yawDeg,
        yawDegrees: yawDegreesFor(yawByte),
        actMask: 0x1f,
        acts: actsFor(0x1f),
        param,
        positionSm64: [x, y, z],
        positionRawQ88: raw,
        positionWorld: worldFor(raw),
        source: { file: 'levels/bob/areas/1/macro.inc.c', line: mo.lineNumber, text: mo.lineText, kind: mo.kind },
        macro: {
          preset: presetName,
          presetParamValue: preset.paramValue,
          presetParamExpr: preset.paramExpr,
          model: preset.model,
          modelId: preset.modelId,
          behavior: preset.behavior,
          bhvParamExpr,
          bhvParamSourceValue: sourceBhvParam,
          effectiveParamValue: effective,
        },
        typeId: TYPE_ID_BY_KEY[typeKey],
        index: expectedPlacements.length,
      });
    }

    // Scripted objects.
    for (const so of parsedScript.objects) {
      const withActs = so.kind === 'OBJECT_WITH_ACTS';
      if (so.args.length !== (withActs ? 10 : 9)) throw new Error(`Unexpected arg count line ${so.lineNumber}`);
      const modelSymbol = so.args[0].trim();
      const modelId = evalCExpr(modelSymbol, ctx, `object model line ${so.lineNumber}`);
      const x = evalCExpr(so.args[1], ctx);
      const y = evalCExpr(so.args[2], ctx);
      const z = evalCExpr(so.args[3], ctx);
      const angleX = evalCExpr(so.args[4], ctx);
      const yawDeg = evalCExpr(so.args[5], ctx);
      const angleZ = evalCExpr(so.args[6], ctx);
      const bhvParamExpr = so.args[7].trim();
      const bhvParamValue = evalCExpr(bhvParamExpr, ctx, `object bhvParam line ${so.lineNumber}`);
      const behavior = so.args[8].trim();
      const actsExpr = withActs ? so.args[9].trim() : '0x1F';
      const actMask = evalCExpr(actsExpr, ctx, `object acts line ${so.lineNumber}`);
      const param = (bhvParamValue >>> 16) & 0xff;
      const presetParamForType = (bhvParamValue >>> 16) & 0xff;
      const typeKey = expectedTypeKey(behavior, modelSymbol, presetParamForType, 'script');
      const yawByte = yawByteFor(yawDeg);
      const raw = rawFor([x, y, z]);
      expectedPlacements.push({
        category: 'scripted',
        typeKey,
        yawByte,
        sourceYawDegrees: yawDeg,
        yawDegrees: yawDegreesFor(yawByte),
        actMask,
        acts: actsFor(actMask),
        param,
        positionSm64: [x, y, z],
        positionRawQ88: raw,
        positionWorld: worldFor(raw),
        source: { file: 'levels/bob/script.c', line: so.lineNumber, text: so.lineText, kind: so.kind },
        script: {
          block: so.block,
          model: modelSymbol,
          modelId,
          behavior,
          anglesDegrees: [angleX, yawDeg, angleZ],
          bhvParamExpr,
          bhvParamValue,
          actsExpr,
          actMask,
        },
        typeId: TYPE_ID_BY_KEY[typeKey],
        index: expectedPlacements.length,
      });
    }

    // Special bubble trees.
    for (const sp of parsedSpecials) {
      const presetName = sp.args[0].trim();
      const x = evalCExpr(sp.args[1], ctx);
      const y = evalCExpr(sp.args[2], ctx);
      const z = evalCExpr(sp.args[3], ctx);
      const raw = rawFor([x, y, z]);
      const typeKey = expectedTypeKey('bhvTree', 'MODEL_BOB_BUBBLY_TREE', 0, 'special');
      expectedPlacements.push({
        category: 'special',
        typeKey,
        yawByte: 0,
        sourceYawDegrees: 0,
        yawDegrees: 0,
        actMask: 0x3f,
        acts: actsFor(0x3f),
        param: 0,
        positionSm64: [x, y, z],
        positionRawQ88: raw,
        positionWorld: worldFor(raw),
        source: { file: 'levels/bob/areas/1/collision.inc.c', line: sp.lineNumber, text: sp.lineText, kind: 'SPECIAL_OBJECT' },
        special: { preset: presetName, behavior: 'bhvTree', model: 'MODEL_BOB_BUBBLY_TREE' },
        typeId: TYPE_ID_BY_KEY[typeKey],
        index: expectedPlacements.length,
      });
    }

    eq(expectedPlacements.length, 136, 'independently constructed placement count 136');
    eq(m.placements.length, 136, 'manifest placements count 136');
    eq(expectedPlacements.filter((r) => r.category === 'spawn').length, 1, 'expected 1 spawn');
    eq(expectedPlacements.filter((r) => r.category === 'macro').length, 88, 'expected 88 macro');
    eq(expectedPlacements.filter((r) => r.category === 'scripted').length, 30, 'expected 30 scripted');
    eq(expectedPlacements.filter((r) => r.category === 'special').length, 17, 'expected 17 special');

    // Compare every manifest placement against independently derived record.
    for (let i = 0; i < expectedPlacements.length; i++) {
      const p = m.placements[i];
      const e = expectedPlacements[i];
      ok(p !== undefined, `manifest placement ${i} exists`);
      if (!p) continue;
      eq(p.index, i, `placement ${i} index`);
      eq(p.category, e.category, `placement ${i} category`);
      eq(p.typeKey, e.typeKey, `placement ${i} typeKey`);
      eq(p.typeId, e.typeId, `placement ${i} typeId`);
      eqJson(p.positionSm64, e.positionSm64, `placement ${i} positionSm64`);
      eqJson(p.positionRawQ88, e.positionRawQ88, `placement ${i} positionRawQ88`);
      eqJson(p.positionWorld, e.positionWorld, `placement ${i} positionWorld`);
      eq(p.yawByte, e.yawByte, `placement ${i} yawByte`);
      eq(p.sourceYawDegrees, e.sourceYawDegrees, `placement ${i} sourceYawDegrees`);
      eq(p.yawDegrees, e.yawDegrees, `placement ${i} yawDegrees`);
      eq(p.actMask, e.actMask, `placement ${i} actMask`);
      eqJson(p.acts, e.acts, `placement ${i} acts`);
      eq(p.param, e.param, `placement ${i} param`);
      eqJson(p.source, e.source, `placement ${i} source`);
      if (e.category === 'macro') eqJson(p.macro, e.macro, `placement ${i} macro metadata`);
      if (e.category === 'scripted') eqJson(p.script, e.script, `placement ${i} script metadata`);
      if (e.category === 'special') eqJson(p.special, e.special, `placement ${i} special metadata`);
      if (e.category === 'spawn') {
        eq(p.derivedFrom, e.derivedFrom, 'placement 0 derivedFrom MARIO_POS');
        eq(p.warpNodeId, e.warpNodeId, 'placement 0 warpNodeId WARP_NODE_0A');
        eq(p.note, e.note, 'placement 0 note');
      }
      // Validity/range checks for every record.
      ok(
        Number.isInteger(p.typeId) && p.typeId >= 0 && p.typeId <= 32 &&
        Number.isInteger(p.yawByte) && p.yawByte >= 0 && p.yawByte <= 255 &&
        Number.isInteger(p.actMask) && p.actMask >= 0 && p.actMask <= 255 &&
        Number.isInteger(p.param) && p.param >= 0 && p.param <= 255 &&
        p.positionRawQ88.every((v) => Number.isInteger(v) && v >= -32768 && v <= 32767) &&
        p.positionSm64.every(Number.isInteger) &&
        p.source && typeof p.source.file === 'string' && Number.isInteger(p.source.line) && p.source.line > 0 &&
        typeof p.source.text === 'string' && typeof p.source.kind === 'string',
        `placement ${i} has valid field types/ranges`
      );
    }

    // --------------------------------------------- scripted / warps/spawn exact
    eqJson(m.spawnTable.warps, parsedScript.warps.map((w) => {
      const idName = w.args[0].trim();
      const destLevel = w.args[1].trim();
      const destArea = evalCExpr(w.args[2], ctx);
      const destNodeName = w.args[3].trim();
      const flagsExpr = w.args[4].trim();
      return {
        id: evalCExpr(idName, ctx),
        idName,
        destLevel,
        destArea,
        destNode: evalCExpr(destNodeName, ctx),
        destNodeName,
        flags: evalCExpr(flagsExpr, ctx),
        flagsExpr,
        source: { file: 'levels/bob/script.c', line: w.lineNumber, text: w.lineText },
      };
    }), 'manifest warps match independent WARP_NODE parse');
    eq(m.spawnTable.warps.length, 7, 'warps count 7');
    eqJson(m.spawnTable.warps.map((w) => w.id), [10, 11, 12, 13, 14, 240, 241], 'warp ids 10..14,240,241');
    eqJson(m.spawnTable.warps.map((w) => w.destNode), [10, 12, 11, 14, 13, 50, 100], 'warp destination nodes');
    ok(m.spawnTable.warps.every((w) => w.destArea === 1), 'all warps destArea 1');
    ok(m.spawnTable.warps.every((w) => w.flags === 0), 'all warps flags 0');
    ok(m.spawnTable.warps.slice(0, 5).every((w) => w.destLevel === 'LEVEL_BOB'), 'warps 0A..0E stay in LEVEL_BOB');
    ok(m.spawnTable.warps.slice(5).every((w) => w.destLevel === 'LEVEL_CASTLE'), 'success/death warps go to LEVEL_CASTLE');
    eqJson(m.spawnTable.warps[0].source, { file: 'levels/bob/script.c', line: 86, text: 'WARP_NODE(/*id*/ WARP_NODE_0A,      /*destLevel*/ LEVEL_BOB,    /*destArea*/ 1, /*destNode*/ WARP_NODE_0A, /*flags*/ WARP_NO_CHECKPOINT),' }, 'warp 0A source binding');

    // Explicit spawn record contract.
    const spawnP = m.placements[0];
    eqJson([spawnP.category, spawnP.typeKey, spawnP.typeId, spawnP.yawByte, spawnP.sourceYawDegrees, spawnP.yawDegrees, spawnP.actMask, spawnP.param], ['spawn', 'SPAWN', 1, 160, 135, 225, 63, 10], 'spawn record exact metadata');
    eqJson(spawnP.positionSm64, [-6558, 0, 6464], 'spawn record SM64 position');
    eqJson(spawnP.positionRawQ88, [3279, 0, 3232], 'spawn record raw Q8.8 position');
    eq(spawnP.param, 10, 'spawn param WARP_NODE_0A=10');
    eq(spawnP.warpNodeId, 10, 'spawn warpNodeId 10');
    eq(spawnP.source.kind, 'MARIO_POS', 'spawn source kind MARIO_POS');
    eq(spawnP.source.line, 101, 'spawn source line 101');

    // Key macro param/type resolutions explicitly.
    const macroByIndex = (i) => m.placements[i];
    const signposts = m.placements.filter((r) => r.category === 'macro' && r.macro.preset === 'macro_wooden_signpost');
    eq(signposts.length, 13, '13 wooden signposts');
    ok(signposts.every((r) => r.typeKey === 'SIGNPOST' && r.typeId === 8), 'all signposts typed SIGNPOST id 8');
    const signpostParams = signposts.map((r) => [r.positionSm64.join(','), r.param]);
    eqJson(signpostParams[0], ['-4000,0,6050', 15], 'first signpost at -4000,0,6050 has DIALOG_015 param 15');
    eqJson(signpostParams[1], ['1230,768,3258', 8], 'second signpost at 1230,768,3258 has DIALOG_008 param 8');
    for (const sp of signposts) {
      const expectedParam = evalCExpr(sp.macro.bhvParamExpr, ctx);
      eq(sp.param, expectedParam & 0xff, `signpost at ${sp.positionSm64.join(',')} param matches dialog expr ${sp.macro.bhvParamExpr}`);
    }
    const cannonClosed = m.placements.filter((r) => r.category === 'macro' && r.macro.preset === 'macro_cannon_closed');
    eqJson(cannonClosed.map((r) => r.param), [0, 0xC0, 0xC0, 0x80, 0x40], 'cannon_closed params [0, 0xC0, 0xC0, 0x80, 0x40]');
    ok(cannonClosed.every((r) => r.typeKey === 'CANNON_CLOSED' && r.typeId === 10), 'cannon_closed typed CANNON_CLOSED id 10');
    const waterSpawners = m.placements.filter((r) => r.category === 'macro' && r.macro.preset === 'macro_water_bomb_spawner');
    eqJson(waterSpawners.map((r) => r.param), [15, 25, 10], 'water bomb spawner params 15,25,10');
    ok(waterSpawners.every((r) => r.typeKey === 'WATER_BOMB_SPAWNER' && r.typeId === 25), 'water bomb spawner type id 25');
    const stationary = m.placements.find((r) => r.category === 'macro' && r.macro.preset === 'macro_bobomb_stationary');
    eq(stationary.param, 1, 'bobomb_stationary param 1');
    eqJson(stationary.positionSm64, [1127, 2897, -2495], 'bobomb_stationary position');
    eq(stationary.typeKey, 'BOBOMB', 'bobomb_stationary type BOBOMB');
    eq(stationary.typeId, 6, 'bobomb_stationary type id 6');
    const wingBoxes = m.placements.filter((r) => r.category === 'macro' && r.macro.preset === 'macro_box_wing_cap');
    eq(wingBoxes.length, 3, '3 wing cap boxes');
    ok(wingBoxes.every((r) => r.typeKey === 'WING_CAP_BOX' && r.typeId === 27 && r.param === 0), 'wing cap boxes are WING_CAP_BOX id 27 param 0');
    const starBox = m.placements.find((r) => r.category === 'macro' && r.macro.preset === 'macro_box_star_act_3');
    eq(starBox.typeKey, 'EXCLAMATION_BOX', 'box_star_act_3 typeKey EXCLAMATION_BOX');
    eq(starBox.typeId, 31, 'box_star_act_3 typeId 31');
    eq(starBox.param, 11, 'box_star_act_3 param 11');
    eqJson(starBox.positionSm64, [5540, 3350, 1200], 'box_star_act_3 position');
    const breakableBoxes = m.placements.filter((r) => r.category === 'macro' && r.typeKey === 'BREAKABLE_BOX');
    eq(breakableBoxes.length, 5, '5 breakable boxes');
    eqJson(breakableBoxes.map((r) => r.param), [0, 0, 0, 1, 0], 'breakable box params (no_coins/small/3coins)');
    ok(breakableBoxes.every((r) => r.typeId === 12), 'breakable boxes typeId 12');
    const hidden1ups = m.placements.filter((r) => r.category === 'macro' && r.typeKey === 'HIDDEN_1UP');
    eq(hidden1ups.length, 6, '6 hidden 1-up related macro objects');
    eq(m.placements.find((r) => r.category === 'macro' && r.macro.preset === 'macro_hidden_1up').param, 4, 'hidden_1up param 4');
    eq(m.placements.find((r) => r.category === 'macro' && r.macro.preset === 'macro_hidden_1up_in_pole').param, 0, 'hidden_1up_in_pole param 0');
    eq(m.placements.find((r) => r.category === 'macro' && r.macro.preset === 'macro_hidden_1up_in_pole').macro.behavior, 'bhvHidden1UpInPoleSpawner', 'hidden_1up_in_pole behavior');
    ok(m.placements.filter((r) => r.category === 'macro' && r.macro.preset === 'macro_hidden_1up_trigger').every((r) => r.param === 0), 'hidden_1up triggers param 0');

    // Red coins / hidden star / warps / scripted params.
    const redCoins = m.placements.filter((r) => r.typeKey === 'RED_COIN');
    eq(redCoins.length, 8, '8 red coins');
    eqJson(redCoins.map((r) => r.index), [30, 31, 32, 33, 34, 35, 36, 37], 'red coin indices 30..37');
    ok(redCoins.every((r) => r.typeId === 3 && r.yawByte === 0 && r.actMask === 31 && r.param === 0), 'red coins type3 yaw0 act31 param0');
    eqJson(redCoins[0].positionSm64, [-5500, 768, 2400], 'first red coin position');
    const hiddenStar = m.placements[111];
    eq(hiddenStar.typeKey, 'HIDDEN_RED_COIN_STAR', 'hidden red coin star typeKey');
    eq(hiddenStar.typeId, 4, 'hidden red coin star typeId 4');
    eq(hiddenStar.category, 'scripted', 'hidden red coin star category scripted');
    eq(hiddenStar.yawByte, 0, 'hidden red coin star yaw 0');
    eq(hiddenStar.actMask, 63, 'hidden red coin star acts 63');
    eq(hiddenStar.param, 0, 'hidden red coin star param 0');
    eq(hiddenStar.script.bhvParamValue, 0x03000000, 'hidden red coin star resolved bhvParamValue 0x03000000 (50331648)');
    eq(hiddenStar.script.bhvParamValue, 50331648, 'hidden red coin star bhvParamValue decimal 50331648');
    eqJson(hiddenStar.positionSm64, [-6000, 1000, 2400], 'hidden red coin star SM64 position');
    eqJson(hiddenStar.positionRawQ88, [3000, 500, 1200], 'hidden red coin star raw Q8.8 position');
    eq(m.placements.find((r) => r.category === 'scripted' && r.script.behavior === 'bhvSeesawPlatform').param, 3, 'seesaw param 3');
    eq(m.placements.find((r) => r.category === 'scripted' && r.script.behavior === 'bhvOpenableGrill').param, 0, 'grate param 0');
    eq(m.placements.find((r) => r.category === 'scripted' && r.script.behavior === 'bhvCheckerboardElevatorGroup').param, 40, 'checkerboard elevator param 40');
    const buddyParams = m.placements.filter((r) => r.category === 'scripted' && (r.script.behavior === 'bhvBobombBuddy' || r.script.behavior === 'bhvBobombBuddyOpensCannon')).map((r) => r.param);
    eqJson(buddyParams, [2, 1, 0, 3], 'bobomb buddy dialog params 2,1,0(opens cannon),3');
    eq(m.placements.find((r) => r.script && r.script.behavior === 'bhvWaterBombCannon').param, 1, 'cannon_open param 1');
    eq(m.placements.find((r) => r.category === 'scripted' && r.script.behavior === 'bhvCannonClosed').param, 0, 'scripted cannon_closed param 0');
    const warpObjects = m.placements.filter((r) => r.category === 'scripted' && r.typeKey === 'WARP_NODE');
    eq(warpObjects.length, 5, '5 scripted warp objects');
    eqJson(warpObjects.map((r) => r.param), [10, 11, 12, 13, 14], 'warp object params 10..14');
    eq(warpObjects[0].script.behavior, 'bhvSpinAirborneWarp', 'spin airborne warp behavior');
    ok(warpObjects.slice(1).every((r) => r.script.behavior === 'bhvFadingWarp'), 'other warp objects are fading warps');
    ok(macroByIndex(1).typeKey === 'CHAIN_CHOMP' && macroByIndex(1).typeId === 30, 'macro_chain_chomp is CHAIN_CHOMP id 30');
    const stars = m.placements.filter((r) => r.typeKey === 'STAR');
    eq(stars.length, 2, '2 non-hidden-red-coin STAR objects');
    ok(stars.every((r) => r.typeId === 21), 'STAR objects typeId 21');
    const bubbleTrees = m.placements.filter((r) => r.category === 'special');
    eq(bubbleTrees.length, 17, '17 special bubble trees');
    ok(bubbleTrees.every((r) => r.typeKey === 'BUBBLE_TREE' && r.typeId === 24 && r.yawByte === 0 && r.actMask === 63 && r.param === 0), 'bubble trees type24 yaw0 act63 param0');
    eqJson(bubbleTrees[0].positionSm64, [-5792, 1024, -4654], 'first bubble tree position');
    eqJson(bubbleTrees[16].positionSm64, [4208, 927, 3772], 'last bubble tree position');
    eq(m.placements[114].positionSm64[0], spawnP.positionSm64[0], 'spin warp x matches spawn x');
    eq(m.placements[114].positionSm64[2], spawnP.positionSm64[2], 'spin warp z matches spawn z');

    // Yaw rounding convention for negative and fractional cases.
    eq(m.placements.find((r) => r.category === 'scripted' && r.script.behavior === 'bhvKingBobomb').yawByte, 105, 'king bobomb source yaw -147 -> source byte 151 -> mirrored byte 105');
    eq(m.placements[114].yawByte, 160, 'source yaw 135 -> source byte 96 -> mirrored byte 160');
    eq(m.placements[115].yawByte, 110, 'source yaw -154 -> source byte 146 -> mirrored byte 110');
    eq(m.placements[118].yawByte, 107, 'source yaw -151 -> source byte 149 -> mirrored byte 107');
    eq(m.placements[8].sourceYawDegrees, 315, 'cannon macro yaw 315');
    eq(m.placements[8].yawByte, 32, 'cannon macro source yaw 315 -> source byte 224 -> mirrored byte 32');

    // ------------------------------------------------ object types / exports
    eq(OBJECT_TYPES.length, 33, 'exported OBJECT_TYPES length 33');
    eqJson(OBJECT_TYPES.map((t) => t.id), Array.from({ length: 33 }, (_, i) => i), 'exported OBJECT_TYPES ids 0..32 contiguous');
    eqJson(OBJECT_TYPES.map((t) => t.key), [...EXPECTED_TYPE_KEYS], 'exported OBJECT_TYPES keys match expected table');
    ok(OBJECT_TYPES.every((t) => typeof t.description === 'string' && t.description.length > 0), 'every OBJECT_TYPES entry has description');
    eqJson(m.spawnTable.objectTypes, OBJECT_TYPES, 'manifest objectTypes equals exported OBJECT_TYPES');
    eq(m.spawnTable.objectType.count, 33, 'manifest objectType.count 33');
    ok(m.spawnTable.objectType.note.includes('28..32'), 'objectType note documents appended IDs 28..32');
    eq(SPAWN_MAGIC, 'BSPN', 'SPAWN_MAGIC BSPN');
    eq(SPAWN_VERSION, 1, 'SPAWN_VERSION 1');
    eq(SPAWN_TRAILER, 'BEND', 'SPAWN_TRAILER BEND');
    eq(SPAWN_HEADER_BYTES, 8, 'SPAWN_HEADER_BYTES 8');
    eq(SPAWN_RECORD_BYTES, 10, 'SPAWN_RECORD_BYTES 10');
    eqJson(SPAWN_RECORD_FIELDS, ['type', 'yaw', 'act', 'param', 'x', 'y', 'z'], 'SPAWN_RECORD_FIELDS');
    eq(MARKER_CAMERA.name, 'markers', 'MARKER_CAMERA name');
    eqJson([MARKER_CAMERA.x, MARKER_CAMERA.y, MARKER_CAMERA.z, MARKER_CAMERA.yaw, MARKER_CAMERA.pitch, MARKER_CAMERA.fov], [0, 12, 24, 128, 238, 85], 'MARKER_CAMERA components');
    eq(typeof buildSpawnPackage, 'function', 'buildSpawnPackage exported function');
    eq(typeof decodeSpawnPackage, 'function', 'decodeSpawnPackage exported function');
    eq(typeof projectSm64Point, 'function', 'projectSm64Point exported function');

    // ------------------------------------------- 2. package layout + BSROM
    const parsedBsrom = parseBsromText(bsromTextA);
    eq(parsedBsrom.banks.size, 4, 'BSROM has 4 banks');
    eqJson(parsedBsrom.order, [0, 1, 2, 3], 'BSROM banks ordered 0,1,2,3');
    eq(parsedBsrom.lengths.get(0), 31624, 'BSROM bank 0 declared length');
    eq(parsedBsrom.lengths.get(1), 29038, 'BSROM bank 1 declared stored length (trailing zero trimmed)');
    eq(parsedBsrom.lengths.get(2), 12796, 'BSROM bank 2 declared length');
    eq(parsedBsrom.lengths.get(3), 1372, 'BSROM bank 3 declared length');
    const bank0 = parsedBsrom.banks.get(0);
    const bank1Stored = parsedBsrom.banks.get(1);
    const bank2 = parsedBsrom.banks.get(2);
    const bank3 = parsedBsrom.banks.get(3);
    eq(bank0.length, 31624, 'BSROM bank 0 parsed length');
    eq(bank1Stored.length, 29038, 'BSROM bank 1 parsed stored length');
    eq(bank2.length, 12796, 'BSROM bank 2 parsed length');
    eq(bank3.length, 1372, 'BSROM bank 3 parsed length');
    ok(bank1Stored.length <= m.payload.bytes, 'BSROM bank 1 stored bytes not longer than logical payload');
    const bank1 = Buffer.alloc(m.payload.bytes);
    bank1Stored.copy(bank1, 0, 0, Math.min(bank1Stored.length, m.payload.bytes));
    eqJson([...bank1.subarray(bank1Stored.length)], Array(m.payload.bytes - bank1Stored.length).fill(0), 'BSROM bank 1 trimmed tail zeroes');
    eq(sha256(bank0), EXPECTED.bank0Sha256, 'parsed bank 0 hash unchanged');
    eq(sha256(bank1), EXPECTED.payloadSha256, 'parsed bank 1 padded hash equals payload hash');
    eq(sha256(bank2), EXPECTED.bank2Sha256, 'parsed bank 2 hash unchanged');
    eq(sha256(bank3), EXPECTED.spawnPackageSha256, 'parsed bank 3 hash matches spawn package');
    eq(sha256(bank3), m.spawnTable.package.sha256, 'bank 3 hash matches manifest spawn package hash');
    eq(Buffer.compare(bank3, resA.spawnPackage), 0, 'bank 3 bytes equal returned spawnPackage');
    eq(bank3.toString('ascii', 0, 4), 'BSPN', 'bank 3 begins BSPN');
    eq(bank3.toString('ascii', bank3.length - 4, bank3.length), 'BEND', 'bank 3 ends BEND');
    eq(sha256(fileA['bobomb_map.bsrom']), EXPECTED.bsromSha256, 'BSROM frozen SHA-256');
    eq(sha256(fileA['bobomb_map.bsrom']), m.bsrom.sha256, 'BSROM manifest sha matches file');
    eq(fileA['bobomb_map.bsrom'].length, 101221, 'BSROM file byte length 101221');
    eq(m.bsrom.bytes, 101221, 'manifest bsrom bytes 101221');
    eq(m.bsrom.format, 'BSROM 1', 'manifest bsrom format');
    eq(m.bsrom.banks, 4, 'manifest bsrom banks 4');
    eq(m.bsrom.bank0Bytes, 31624, 'manifest bsrom bank0Bytes');
    eq(m.bsrom.bank0Sha256, EXPECTED.bank0Sha256, 'manifest bsrom bank0Sha256 unchanged');
    eq(m.bsrom.bank1Bytes, 29040, 'manifest bsrom bank1Bytes');
    eq(m.bsrom.bank1Sha256, EXPECTED.bank1Sha256, 'manifest bsrom bank1Sha256 unchanged/payload');
    eq(m.bsrom.bank2Bytes, 12796, 'manifest bsrom bank2Bytes');
    eq(m.bsrom.bank2Sha256, EXPECTED.bank2Sha256, 'manifest bsrom bank2Sha256 unchanged');
    eq(m.bsrom.bank3Bytes, 1372, 'manifest bsrom bank3Bytes 1372');
    eq(m.bsrom.bank3Bytes, m.spawnTable.package.bytes, 'manifest bsrom bank3Bytes equals package bytes');
    eq(m.bsrom.bank3Sha256, EXPECTED.spawnPackageSha256, 'manifest bsrom bank3Sha256 frozen');
    eq(m.bsrom.bank3Sha256, m.spawnTable.package.sha256, 'manifest bsrom bank3Sha256 equals package sha');

    const decodedIndependent = decodeSpawnPackageIndependent(bank3);
    eq(decodedIndependent.magic, 'BSPN', 'independent decode magic BSPN');
    eq(decodedIndependent.version, 1, 'independent decode version 1');
    eq(decodedIndependent.reserved, 0, 'independent decode reserved 0');
    eq(decodedIndependent.recordCount, 136, 'independent decode record count 136');
    eq(decodedIndependent.trailer, 'BEND', 'independent decode trailer BEND');
    eq(decodedIndependent.totalBytes, 1372, 'independent decode total bytes 1372');
    eq(decodedIndependent.expectedBytes, 1372, 'independent decode expected length formula 8+136*10+4');
    eq(decodedIndependent.expectedBytes, decodedIndependent.totalBytes, 'independent decode length matches formula');
    eq(decodedIndependent.records.length, 136, 'independent decode yields 136 records');
    eq(decodedIndependent.endOffset, decodedIndependent.trailerOffset, 'independent decode record table ends at trailer');
    eqJson([...bank3.subarray(0, 8)], [66, 83, 80, 78, 1, 0, 136, 0], 'bank 3 header bytes exact');
    eq(bank3.readUInt16LE(6), 136, 'bank 3 header u16 LE count 136');
    eqJson([...bank3.subarray(decodedIndependent.trailerOffset)], [66, 69, 78, 68], 'bank 3 trailer bytes BEND');

    // decodeSpawnPackage exported helper roundtrip.
    const decodedHelper = decodeSpawnPackage(bank3);
    eq(decodedHelper.magic, 'BSPN', 'decodeSpawnPackage magic');
    eq(decodedHelper.version, 1, 'decodeSpawnPackage version');
    eq(decodedHelper.reserved, 0, 'decodeSpawnPackage reserved');
    eq(decodedHelper.recordCount, 136, 'decodeSpawnPackage recordCount');
    eq(decodedHelper.totalBytes, 1372, 'decodeSpawnPackage totalBytes');
    eq(decodedHelper.trailer, 'BEND', 'decodeSpawnPackage trailer');
    eq(decodedHelper.records.length, 136, 'decodeSpawnPackage records length');
    eqJson(decodedHelper.records, decodedIndependent.records.map((r) => ({
      type: r.type, yaw: r.yaw, act: r.act, param: r.param, x: r.x, y: r.y, z: r.z,
    })), 'decodeSpawnPackage records equal independent decoder records');

    const builtFromPlacements = buildSpawnPackage(m.placements);
    eq(builtFromPlacements.headerBytes, 8, 'buildSpawnPackage headerBytes 8');
    eq(builtFromPlacements.recordBytes, 10, 'buildSpawnPackage recordBytes 10');
    eq(builtFromPlacements.recordCount, 136, 'buildSpawnPackage recordCount 136');
    eq(builtFromPlacements.totalBytes, 1372, 'buildSpawnPackage totalBytes 1372');
    eq(Buffer.compare(builtFromPlacements.bytes, bank3), 0, 'buildSpawnPackage(placements) reproduces bank 3 bytes');
    const rebuiltFromDecoded = buildSpawnPackage(decodedHelper.records.map((r) => ({
      typeId: r.type,
      yawByte: r.yaw,
      actMask: r.act,
      param: r.param,
      positionRawQ88: [r.x, r.y, r.z],
    })));
    eq(Buffer.compare(rebuiltFromDecoded.bytes, bank3), 0, 'decodeSpawnPackage -> buildSpawnPackage roundtrip reproduces bank 3');

    // Every decoded record byte-for-byte vs manifest placement fields.
    for (let i = 0; i < 136; i++) {
      const p = m.placements[i];
      const r = decodedIndependent.records[i];
      const expectedTuple = [p.typeId, p.yawByte, p.actMask, p.param, p.positionRawQ88[0], p.positionRawQ88[1], p.positionRawQ88[2]];
      eqJson([r.type, r.yaw, r.act, r.param, r.x, r.y, r.z], expectedTuple, `bank3 record ${i} decoded fields match manifest placement`);
      const h = decodedHelper.records[i];
      eqJson([h.type, h.yaw, h.act, h.param, h.x, h.y, h.z], expectedTuple, `decodeSpawnPackage record ${i} matches manifest placement`);
      const expectedBytes = Buffer.alloc(10);
      expectedBytes.writeUInt8(p.typeId, 0);
      expectedBytes.writeUInt8(p.yawByte, 1);
      expectedBytes.writeUInt8(p.actMask, 2);
      expectedBytes.writeUInt8(p.param, 3);
      expectedBytes.writeInt16LE(p.positionRawQ88[0], 4);
      expectedBytes.writeInt16LE(p.positionRawQ88[1], 6);
      expectedBytes.writeInt16LE(p.positionRawQ88[2], 8);
      eq(Buffer.compare(bank3.subarray(8 + i * 10, 8 + (i + 1) * 10), expectedBytes), 0, `bank3 record ${i} raw 10 bytes match placement fields`);
    }

    // decodeSpawnPackage rejection tests.
    const rejects = (label, mutate) => {
      const buf = Buffer.from(bank3);
      mutate(buf);
      let threw = false;
      try { decodeSpawnPackage(buf); } catch { threw = true; }
      ok(threw, `decodeSpawnPackage rejects ${label}`);
    };
    {
      let threw = false;
      try { decodeSpawnPackage(Buffer.alloc(10)); } catch { threw = true; }
      ok(threw, 'decodeSpawnPackage rejects 10-byte (too-short) buffer');
    }
    rejects('bad magic', (b) => b.write('XSPN', 0, 'ascii'));
    rejects('bad version', (b) => b.writeUInt8(2, 4));
    rejects('nonzero reserved', (b) => b.writeUInt8(1, 5));
    rejects('wrong record count/length', (b) => b.writeUInt16LE(135, 6));
    rejects('bad trailer', (b) => b.write('XEND', b.length - 4, 'ascii'));

    // ------------------------------------------------ manifest spawnTable meta
    eq(m.spawnTable.schema, 'bssembler-bobomb-spawn', 'spawnTable schema');
    eq(m.spawnTable.version, 1, 'spawnTable version 1');
    eqJson(m.spawnTable.package, {
      bytes: 1372, bank: 3, romOffset: 0, magic: 'BSPN', version: 1,
      recordCount: 136, headerBytes: 8, recordBytes: 10, trailer: 'BEND',
      sha256: EXPECTED.spawnPackageSha256,
    }, 'spawnTable.package metadata');
    eqJson(m.spawnTable.recordFormats.fieldOffsets, { type: 0, yaw: 1, act: 2, param: 3, x: 4, y: 6, z: 8 }, 'recordFormats field offsets');
    eq(m.spawnTable.recordFormats.headerBytes, 8, 'recordFormats headerBytes 8');
    eq(m.spawnTable.recordFormats.recordBytes, 10, 'recordFormats recordBytes 10');
    ok(typeof m.spawnTable.recordFormats.correction === 'string' && m.spawnTable.recordFormats.correction.includes('10-byte') && m.spawnTable.recordFormats.correction.includes('Stage 0'), 'recordFormats correction documents 8->10-byte change');
    ok(m.spawnTable.recordFormats.descriptions.header.includes('BSPN'), 'recordFormats header description includes BSPN');
    ok(m.spawnTable.recordFormats.descriptions.record.includes('i16 LE Q8.8'), 'recordFormats record description includes i16 LE Q8.8');
    ok(m.spawnTable.recordFormats.descriptions.trailer.includes('BEND'), 'recordFormats trailer description includes BEND');

    const expectedCategoryCounts = { spawn: 1, macro: 88, scripted: 30, special: 17 };
    const expectedTypeCounts = Object.fromEntries(EXPECTED_TYPE_KEYS.map((k) => [k, 0]));
    for (const p of expectedPlacements) expectedTypeCounts[p.typeKey]++;
    eqJson(m.spawnTable.counts, { total: 136, category: expectedCategoryCounts, type: expectedTypeCounts }, 'spawnTable.counts matches expected totals');
    eq(m.spawnTable.counts.total, 136, 'spawnTable counts total 136');
    eqJson(m.spawnTable.counts.category, expectedCategoryCounts, 'spawnTable category counts');
    eqJson(m.spawnTable.counts.type, expectedTypeCounts, 'spawnTable type counts');
    eq(Object.keys(m.spawnTable.counts.type).length, 33, 'spawnTable type counts has all 33 keys');
    eq(Object.values(m.spawnTable.counts.type).reduce((s, n) => s + n, 0), 136, 'spawnTable type counts sum to 136');
    eq(Object.values(m.spawnTable.counts.category).reduce((s, n) => s + n, 0), 136, 'spawnTable category counts sum to 136');

    const hiddenStarExpected = m.placements[111];
    const spinWarpExpected = expectedPlacements.find((r) => r.category === 'scripted' && r.script.behavior === 'bhvSpinAirborneWarp');
    const expectedCrossChecks = {
      levelDataIncludesRequired: true,
      levelDataIncludes: [...REQUIRED_LEVELDATA_INCLUDES],
      macroCount88: true,
      scriptedCount30: true,
      warpNodeCount7: true,
      specialBubbleTreeCount17: true,
      trajectoryCount3: true,
      redCoinCount8: true,
      hiddenRedCoinStarUnique: true,
      hiddenRedCoinStarPosition: hiddenStarExpected.positionSm64,
      spawnMatchesMarioPos: spawnP.positionSm64.join(',') === [mpX, mpY, mpZ].join(','),
      spawnMatchesSpinWarpXZ: spinWarpExpected && spinWarpExpected.positionSm64[0] === mpX && spinWarpExpected.positionSm64[2] === mpZ,
      spawnWarpNode0A: spawnP.param === warp0AValue,
      propCounts: { chain_chomp_gate: 1, seesaw: 1, grate: 1 },
      allPlacementsTyped: true,
      recordCount: 136,
      categoryCounts: expectedCategoryCounts,
      typeCounts: expectedTypeCounts,
    };
    eqJson(m.spawnTable.crossChecks, expectedCrossChecks, 'spawnTable.crossChecks matches independently derived checks');
    for (const [k, v] of Object.entries(m.spawnTable.crossChecks)) {
      if (typeof v === 'boolean') eq(v, true, `spawnTable.crossChecks.${k} is true`);
    }
    eqJson(m.spawnTable.crossChecks.levelDataIncludes, [...REQUIRED_LEVELDATA_INCLUDES], 'crossChecks.levelDataIncludes list');
    eqJson(m.spawnTable.crossChecks.propCounts, { chain_chomp_gate: 1, seesaw: 1, grate: 1 }, 'crossChecks.propCounts');
    eq(m.spawnTable.crossChecks.recordCount, 136, 'crossChecks recordCount 136');
    eq(m.spawnTable.crossChecks.hiddenRedCoinStarPosition, hiddenStarExpected.positionSm64, 'crossChecks hidden star position field');

    // Top-level world summary and legacy model world metadata.
    const expectedWorld = {
      spawn: { position: [-6558, 0, 6464], yawDegrees: 135, yawByte: 160, recordIndex: 0 },
      hiddenRedCoinStar: { position: [-6000, 1000, 2400], behavior: 'bhvHiddenRedCoinStar', recordIndex: 111 },
      redCoinIndices: [30, 31, 32, 33, 34, 35, 36, 37],
      categoryCounts: expectedCategoryCounts,
      typeCounts: expectedTypeCounts,
      crossChecks: expectedCrossChecks,
    };
    eqJson(m.world, expectedWorld, 'manifest.world summary matches independently derived placements');
    eqJson(m.world.spawn.position, [-6558, 0, 6464], 'world.spawn position');
    eq(m.world.spawn.yawByte, 160, 'world.spawn yawByte 160');
    eq(m.world.spawn.recordIndex, 0, 'world.spawn recordIndex 0');
    eqJson(m.world.hiddenRedCoinStar.position, [-6000, 1000, 2400], 'world.hiddenRedCoinStar position');
    eq(m.world.hiddenRedCoinStar.behavior, 'bhvHiddenRedCoinStar', 'world.hiddenRedCoinStar behavior');
    eq(m.world.hiddenRedCoinStar.recordIndex, 111, 'world.hiddenRedCoinStar recordIndex 111');
    eqJson(m.world.redCoinIndices, [30, 31, 32, 33, 34, 35, 36, 37], 'world.redCoinIndices');
    eqJson(m.world.categoryCounts, expectedCategoryCounts, 'world.categoryCounts');
    eqJson(m.world.typeCounts, expectedTypeCounts, 'world.typeCounts');
    eqJson(m.world.crossChecks, expectedCrossChecks, 'world.crossChecks matches expected');

    const legacy = m.models[0].world;
    eq(m.models[0].name, 'bob_omb_battlefield_area1', 'models[0] is map model');
    eqJson(legacy.spawn.position, [-6558, 0, 6464], 'legacy world spawn position');
    eq(legacy.spawn.yawDegrees, 135, 'legacy world spawn yawDegrees 135');
    eq(legacy.spawn.yawByte, 160, 'legacy world spawn yawByte 160');
    eqJson(legacy.hiddenRedCoinStar.position, [-6000, 1000, 2400], 'legacy world hidden star position');
    eq(legacy.hiddenRedCoinStar.behavior, 'bhvHiddenRedCoinStar', 'legacy world hidden star behavior');
    eq(legacy.macroObjects.total, 88, 'legacy world macro total 88');
    eq(legacy.macroObjects.redCoins.count, 8, 'legacy world red coin count 8');
    eqJson(legacy.macroObjects.redCoins.positions, redCoins.map((r) => r.positionSm64), 'legacy red coin positions match placements');
    eq(legacy.scriptedObjects.total, 30, 'legacy world scripted total 30');
    eq(legacy.warpNodes.total, 7, 'legacy world warp node total 7');

    // ---------------------------------------------------- 3. spawn probe
    const sp = m.spawnTable.probe;
    const selectedIndices = [0, 30, 31, 32, 33, 34, 35, 36, 37, 111];
    eq(sp.file, 'bobomb_spawn_probe.bs', 'probe file');
    eq(sp.program, 'programs.spawnProbe', 'probe program reference');
    eq(sp.outputCount, 108, 'probe outputCount 108');
    eq(sp.outputBytes, 108, 'probe outputBytes 108');
    eqJson(sp.selectedRecordIndices, selectedIndices, 'probe selectedRecordIndices');
    eqJson(sp.header.name, 'header', 'probe header case name');
    eq(sp.header.offset, 0, 'probe header offset 0');
    eq(sp.header.length, 8, 'probe header length 8');
    eqJson(sp.header.expected, [66, 83, 80, 78, 1, 0, 136, 0], 'probe header expected bytes');
    eqJson(sp.header.expected, [...bank3.subarray(0, 8)], 'probe header expected equals bank3 header bytes');
    eq(sp.cases.length, 10, 'probe cases length 10');
    const probeExpected = [...bank3.subarray(0, 8)];
    for (let i = 0; i < sp.cases.length; i++) {
      const c = sp.cases[i];
      const idx = selectedIndices[i];
      const p = m.placements[idx];
      const expectedOffset = 8 + idx * 10;
      eq(c.recordIndex, idx, `probe case ${i} recordIndex`);
      eq(c.offset, expectedOffset, `probe case ${i} offset formula`);
      eq(c.length, 10, `probe case ${i} length 10`);
      eq(c.typeKey, p.typeKey, `probe case ${i} typeKey matches placement`);
      eqJson(c.expected, [...bank3.subarray(expectedOffset, expectedOffset + 10)], `probe case ${i} expected equals bank3 slice`);
      eqJson(c.expected, [...bank3.subarray(c.offset, c.offset + c.length)], `probe case ${i} expected equals bank3 at declared offset`);
      probeExpected.push(...c.expected);
    }
    eqJson(sp.cases.map((c) => c.name), ['spawn', 'red_coin_1', 'red_coin_2', 'red_coin_3', 'red_coin_4', 'red_coin_5', 'red_coin_6', 'red_coin_7', 'red_coin_8', 'hidden_red_coin_star'], 'probe case names/order');
    eq(sp.expected.length, 108, 'probe expected length 108');
    eqJson(sp.expected, probeExpected, 'probe expected equals header + all case expected bytes');
    eqJson(sp.expected, [...bank3.subarray(0, 8), ...selectedIndices.flatMap((idx) => [...bank3.subarray(8 + idx * 10, 8 + idx * 10 + 10)])], 'probe expected equals selected BSROM bank 3 byte slices');
    eqJson(sp.cases[0].expected, [1, 160, 63, 10, 207, 12, 0, 0, 160, 12], 'probe spawn case expected bytes');
    eqJson(sp.cases[1].expected, [3, 0, 31, 0, 190, 10, 128, 1, 176, 4], 'probe red_coin_1 case expected bytes');
    eqJson(sp.cases[9].expected, [4, 0, 63, 0, 184, 11, 244, 1, 176, 4], 'probe hidden star case expected bytes');

    ok(spawnProbeText.includes('ramh16(2048)\noclk(1)\nfps16(30)\n'), 'spawn probe loader header lines');
    ok(spawnProbeText.includes('romb(3)\nipt16(0u16, 44032u16, 1372u16)\n'), 'spawn probe loads bank 3 to spawnBase=44032, spawnBytes=1372');
    eq(spawnProbeText.includes('ret16(addr, b)'), true, 'spawn probe uses ret16');
    eq(spawnProbeText.includes('out(b)'), true, 'spawn probe uses out');
    eq((spawnProbeText.match(/^ret16\(addr, b\)$/gm) || []).length, 108, 'spawn probe has 108 ret16 lines');
    eq((spawnProbeText.match(/^out\(b\)$/gm) || []).length, 108, 'spawn probe has 108 out lines');
    eq((spawnProbeText.match(/^add16\(addr, one, addr\)$/gm) || []).length, 97, 'spawn probe has 97 address increments');
    eq((spawnProbeText.match(/^addr = /gm) || []).length, 11, 'spawn probe has 11 address assignments (header + 10 cases)');
    ok(spawnProbeText.includes('addr = 44032u16\n'), 'spawn probe header read starts at 44032');
    ok(spawnProbeText.includes(`addr = ${44032 + 8 + 111 * 10}u16\n`), 'spawn probe hidden star read starts at 45150');
    ok(spawnProbeText.includes('loc:idle\nsyn()\njmp(to:idle)\next()\n'), 'spawn probe ends with idle syn loop and ext');
    eq(spawnProbeText.endsWith('ext()\n'), true, 'spawn probe ends newline ext');
    eq(m.programs.spawnProbe.file, 'bobomb_spawn_probe.bs', 'programs.spawnProbe file');
    eq(m.programs.spawnProbe.ramRows, 2048, 'programs.spawnProbe ramRows');
    eq(m.programs.spawnProbe.payloadBase, 2048, 'programs.spawnProbe payloadBase 2048');
    eq(m.programs.spawnProbe.spawnBase, 44032, 'programs.spawnProbe spawnBase 44032');
    eq(m.programs.spawnProbe.scriptBytes, Buffer.byteLength(spawnProbeText, 'utf8'), 'programs.spawnProbe scriptBytes');
    eq(m.programs.spawnProbe.compiledBytes, 1015, 'programs.spawnProbe compiledBytes 1015');
    eq(m.programs.spawnProbe.sha256, sha256(spawnProbeText), 'programs.spawnProbe sha matches text');
    eq(m.programs.spawnProbe.sha256, EXPECTED.spawnProbeScriptSha256, 'programs.spawnProbe frozen script sha');
    eq(sha256(fileA['bobomb_spawn_probe.bs']), EXPECTED.spawnProbeScriptSha256, 'spawn probe file frozen sha');
    eq(m.programs.spawnProbe.compiledSha256, EXPECTED.spawnProbeCompiledSha256, 'programs.spawnProbe frozen compiled sha');

    // ---------------------------------------------------- 4. marker view + markers
    const markersCam = m.spawnTable.markers.camera;
    eqJson(m.cameras.markers, { name: 'markers', position: [0, 12, 24], positionRawQ88: [0, 3072, 6144], yaw: 128, pitch: 238, fov: 85 }, 'cameras.markers overview position + fov 85');
    eqJson(markersCam, m.cameras.markers, 'spawnTable.markers.camera equals cameras.markers');
    eqJson(markersCam.positionRawQ88, markersCam.position.map((v) => Math.round(v * 256)), 'markers camera raw position matches world position');
    eq(markersCam.fov, 85, 'markers camera fov 85');
    eq(markersCam.yaw, 128, 'markers camera yaw 128');
    eq(markersCam.pitch, 238, 'markers camera pitch 238');
    eqJson(markersCam.position, [0, 12, 24], 'markers camera position (0,12,24)');

    eq(m.programs.spawnView.file, 'bobomb_spawn_view.bs', 'programs.spawnView file');
    eq(m.programs.spawnView.camera, 'markers', 'programs.spawnView camera markers');
    eq(m.programs.spawnView.ramRows, 2048, 'programs.spawnView ramRows');
    eq(m.programs.spawnView.ramBytes, RAM_BYTES, 'programs.spawnView ramBytes');
    eq(m.programs.spawnView.payloadBase, 2048, 'programs.spawnView payloadBase 2048');
    eq(m.programs.spawnView.compiledBytes, 886, 'programs.spawnView compiledBytes 886');
    eq(m.programs.spawnView.scriptBytes, Buffer.byteLength(spawnViewText, 'utf8'), 'programs.spawnView scriptBytes');
    eq(m.programs.spawnView.scriptBytes, 2397, 'programs.spawnView scriptBytes 2397');
    eq(sha256(spawnViewText), EXPECTED.spawnViewScriptSha256, 'spawnView script sha frozen');
    eq(m.programs.spawnView.sha256, EXPECTED.spawnViewScriptSha256, 'programs.spawnView sha frozen');
    eq(m.programs.spawnView.compiledSha256, EXPECTED.spawnViewCompiledSha256, 'programs.spawnView compiled sha frozen');
    ok(spawnViewText.includes('; View: markers; flat sky + linear fog;'), 'spawn view script view label markers');
    ok(spawnViewText.includes('scene(0, 3072, 6144, 128, 238, 85)'), 'spawn view script scene uses markers camera fov 85');
    ok(spawnViewText.includes('ramh16(2048)\noclk(1)\nfps16(30)\nromb(1)\nipt16(0u16, 2048u16, 29040u16)\n'), 'spawn view script loads payload bank 1');
    eq((spawnViewText.match(/^texmeshdef\(/gm) || []).length, 20, 'spawn view defines all 20 textured slots');
    eq((spawnViewText.match(/^mesh\(/gm) || []).length, 17, 'spawn view draws 17 map slots');
    ok(spawnViewText.includes('fog(160, 160, 160, 2149, 15000)'), 'spawn view uses derived fog');
    const normalizeView = (t) => t
      .replace(/^; View:.*$/m, '; View: X')
      .replace(/^scene\(.*$/m, 'scene(X)');
    eq(normalizeView(spawnViewText), normalizeView(overviewText), 'spawn view differs from overview only in view label + scene line');

    const markers = m.spawnTable.markers;
    eq(markers.file, 'bobomb_spawn_markers.bs', 'markers file');
    eq(markers.program, 'programs.spawnMarkers', 'markers program ref');
    eq(markers.baseFile, 'bobomb_spawn_view.bs', 'markers baseFile');
    eq(markers.baseProgram, 'programs.spawnView', 'markers baseProgram');
    ok(typeof markers.overlayNote === 'string' && markers.overlayNote.includes('spawnView') && markers.overlayNote.includes('without clearing'), 'markers overlay note');
    eq(markers.markerCount, 10, 'markers markerCount 10');
    eq(markers.markers.length, 10, 'markers array length 10');
    const expectedMarkerNames = ['spawn', 'red_coin_30', 'red_coin_31', 'red_coin_32', 'red_coin_33', 'red_coin_34', 'red_coin_35', 'red_coin_36', 'red_coin_37', 'hidden_red_coin_star'];
    eqJson(markers.markers.map((mk) => mk.name), expectedMarkerNames, 'marker names/draw order');
    eqJson(markers.markers.map((mk) => mk.recordIndex), [0, 30, 31, 32, 33, 34, 35, 36, 37, 111], 'marker recordIndices/draw order');
    eqJson(markers.markers.map((mk) => mk.typeKey), ['SPAWN', 'RED_COIN', 'RED_COIN', 'RED_COIN', 'RED_COIN', 'RED_COIN', 'RED_COIN', 'RED_COIN', 'RED_COIN', 'HIDDEN_RED_COIN_STAR'], 'marker typeKeys/order');
    const allMarkerPixels = new Set();
    let markerPixelCount = 0;
    for (let i = 0; i < markers.markers.length; i++) {
      const mk = markers.markers[i];
      const rec = m.placements[mk.recordIndex];
      const expColor = mk.typeKey === 'SPAWN' ? [0, 255, 0] : (mk.typeKey === 'RED_COIN' ? [255, 0, 0] : [255, 255, 0]);
      eqJson(mk.color, expColor, `marker ${mk.name} color`);
      eq(mk.typeKey, rec.typeKey, `marker ${mk.name} typeKey matches placement`);
      eq(Number.isInteger(mk.screenX) && mk.screenX >= 1 && mk.screenX <= 254, true, `marker ${mk.name} screenX in 1..254`);
      eq(Number.isInteger(mk.screenY) && mk.screenY >= 1 && mk.screenY <= 254, true, `marker ${mk.name} screenY in 1..254`);
      eq(mk.pixels.length, 5, `marker ${mk.name} has 5 pixels`);
      const expectedPixels = [[mk.screenX, mk.screenY], [mk.screenX - 1, mk.screenY], [mk.screenX + 1, mk.screenY], [mk.screenX, mk.screenY - 1], [mk.screenX, mk.screenY + 1]];
      eqJson(mk.pixels, expectedPixels, `marker ${mk.name} pixels form cross centered at screenX/Y`);
      eq(new Set(mk.pixels.map((p) => p.join(','))).size, 5, `marker ${mk.name} has 5 distinct cross pixels`);
      const ip = expectedProjection(markersCam, rec.positionSm64);
      eq(ip.visible, true, `marker ${mk.name} independent projection visible`);
      ok(ip.viewZ > 0 && ip.viewZ >= 0.0625, `marker ${mk.name} independent viewZ positive`);
      ok(ip.screenX >= 1 && ip.screenX <= 254 && ip.screenY >= 1 && ip.screenY <= 254, `marker ${mk.name} independent screen coords in 1..254`);
      eq(mk.screenX, ip.screenX, `marker ${mk.name} screenX matches independent projection`);
      eq(mk.screenY, ip.screenY, `marker ${mk.name} screenY matches independent projection`);
      ok(Math.abs(mk.viewZ - ip.viewZ) < 1e-9, `marker ${mk.name} viewZ matches independent projection`);
      ok(mk.viewZ > 0, `marker ${mk.name} manifest viewZ positive`);
      const exported = projectSm64Point(markersCam, rec.positionSm64);
      eq(exported.visible, true, `marker ${mk.name} exported projectSm64Point visible`);
      eq(exported.screenX, mk.screenX, `marker ${mk.name} exported projectSm64Point screenX`);
      eq(exported.screenY, mk.screenY, `marker ${mk.name} exported projectSm64Point screenY`);
      ok(Math.abs(exported.viewZ - mk.viewZ) < 1e-9, `marker ${mk.name} exported projectSm64Point viewZ`);
      const exportedFromWorld = projectSm64Point({ position: markersCam.position, yaw: markersCam.yaw, pitch: markersCam.pitch, fov: markersCam.fov }, rec.positionSm64);
      eq(exportedFromWorld.screenX, mk.screenX, `marker ${mk.name} exported projection via camera.position screenX`);
      eq(exportedFromWorld.screenY, mk.screenY, `marker ${mk.name} exported projection via camera.position screenY`);
      for (const [px, py] of mk.pixels) allMarkerPixels.add(`${px},${py}`);
      markerPixelCount += mk.pixels.length;
    }
    eq(markerPixelCount, 50, 'markers total pixel draws 50');
    eq(allMarkerPixels.size, 50, 'markers 50 pixels are non-overlapping');

    eq(m.programs.spawnMarkers.file, 'bobomb_spawn_markers.bs', 'programs.spawnMarkers file');
    eq(m.programs.spawnMarkers.camera, 'markers', 'programs.spawnMarkers camera');
    eq(m.programs.spawnMarkers.overlayOf, 'bobomb_spawn_view.bs', 'programs.spawnMarkers overlayOf');
    eq(m.programs.spawnMarkers.ramRows, 2048, 'programs.spawnMarkers ramRows');
    eq(m.programs.spawnMarkers.ramBytes, RAM_BYTES, 'programs.spawnMarkers ramBytes');
    eq(m.programs.spawnMarkers.compiledBytes, 447, 'programs.spawnMarkers compiledBytes 447');
    eq(m.programs.spawnMarkers.scriptBytes, Buffer.byteLength(markerText, 'utf8'), 'programs.spawnMarkers scriptBytes');
    eq(m.programs.spawnMarkers.scriptBytes, 2095, 'programs.spawnMarkers scriptBytes 2095');
    eq(sha256(markerText), EXPECTED.spawnMarkersScriptSha256, 'marker script sha frozen');
    eq(m.programs.spawnMarkers.sha256, EXPECTED.spawnMarkersScriptSha256, 'programs.spawnMarkers sha frozen');
    eq(m.programs.spawnMarkers.compiledSha256, EXPECTED.spawnMarkersCompiledSha256, 'programs.spawnMarkers compiled sha frozen');
    ok(markerText.includes('ramh16(2048)'), 'marker script sets ramh16(2048)');
    ok(!/\bclb\s*\(/i.test(markerText), 'marker script has no clb clear call');
    ok(!/\bmshow\s*\(/i.test(markerText), 'marker script has no mshow present call');
    ok(!/\bscene\s*\(/i.test(markerText), 'marker script has no scene call');
    ok(markerText.includes('loc:frame') && markerText.includes('syn()') && markerText.includes('jmp(to:frame)') && markerText.includes('ext()'), 'marker script frame loop');
    eq((markerText.match(/^rgb\(/gm) || []).length, 3, 'marker script has 3 rgb color changes');
    eqJson([...markerText.matchAll(/^rgb\((\d+), (\d+), (\d+)\)$/gm)].map((mm) => [Number(mm[1]), Number(mm[2]), Number(mm[3])]), [[0, 255, 0], [255, 0, 0], [255, 255, 0]], 'marker script rgb color order');
    eq((markerText.match(/^pnt\(/gm) || []).length, 50, 'marker script has 50 pnt calls');
    eq((markerText.match(/^inc\(/gm) || []).length, 20, 'marker script has 20 inc calls');
    eq((markerText.match(/^dec\(/gm) || []).length, 20, 'marker script has 20 dec calls');
    eq((markerText.match(/^mcx = /gm) || []).length, 10, 'marker script has 10 mcx assignments');
    eq((markerText.match(/^mcy = /gm) || []).length, 10, 'marker script has 10 mcy assignments');
    const scriptMx = [...markerText.matchAll(/^mcx = (\d+)$/gm)].map((mm) => Number(mm[1]));
    const scriptMy = [...markerText.matchAll(/^mcy = (\d+)$/gm)].map((mm) => Number(mm[1]));
    eqJson(scriptMx, markers.markers.map((mk) => mk.screenX), 'marker script mcx values match markers in draw order');
    eqJson(scriptMy, markers.markers.map((mk) => mk.screenY), 'marker script mcy values match markers in draw order');
    for (const mk of markers.markers) {
      const block = `mcx = ${mk.screenX}\nmcy = ${mk.screenY}\nmlx = mcx\ndec(mlx)\nmrx = mcx\ninc(mrx)\nmty = mcy\ndec(mty)\nmby = mcy\ninc(mby)\npnt(mcx, mcy)\npnt(mlx, mcy)\npnt(mrx, mcy)\npnt(mcx, mty)\npnt(mcx, mby)\n`;
      ok(markerText.includes(block), `marker script draws ${mk.name} cross at ${mk.screenX},${mk.screenY}`);
    }
    const greenIdx = markerText.indexOf('rgb(0, 255, 0)');
    const redIdx = markerText.indexOf('rgb(255, 0, 0)');
    const yellowIdx = markerText.indexOf('rgb(255, 255, 0)');
    ok(greenIdx >= 0 && greenIdx < redIdx && redIdx < yellowIdx, 'marker script color sections ordered green/red/yellow');
    ok(greenIdx < markerText.indexOf('mcx = 12'), 'green set before spawn marker');
    ok(redIdx < markerText.indexOf('mcx = 60'), 'red set before red coin markers');
    ok(yellowIdx < markerText.indexOf('mcx = 53'), 'yellow set before hidden star marker');

    // ---------------------------------------------------- 5. programs compile
    const programToPath = {
      overview: resA.paths.bs,
      spawn: resA.paths.spawnBs,
      probe: resA.paths.probeBs,
      spawnProbe: resA.paths.spawnProbeBs,
      spawnView: resA.paths.spawnViewBs,
      spawnMarkers: resA.paths.spawnMarkersBs,
    };
    const contractPrograms = {
      overview: { scriptBytes: 2398, compiledBytes: 886, scriptSha: EXPECTED.overviewScriptSha256, compiledSha: EXPECTED.overviewCompiledSha256 },
      spawn: { scriptBytes: 2395, compiledBytes: 884, scriptSha: EXPECTED.spawnScriptSha256, compiledSha: EXPECTED.spawnCompiledSha256 },
      probe: { scriptBytes: 1678, compiledBytes: 456, scriptSha: EXPECTED.probeScriptSha256, compiledSha: EXPECTED.probeCompiledSha256 },
      spawnProbe: { scriptBytes: 5094, compiledBytes: 1015, scriptSha: EXPECTED.spawnProbeScriptSha256, compiledSha: EXPECTED.spawnProbeCompiledSha256 },
      spawnView: { scriptBytes: 2397, compiledBytes: 886, scriptSha: EXPECTED.spawnViewScriptSha256, compiledSha: EXPECTED.spawnViewCompiledSha256 },
      spawnMarkers: { scriptBytes: 2095, compiledBytes: 447, scriptSha: EXPECTED.spawnMarkersScriptSha256, compiledSha: EXPECTED.spawnMarkersCompiledSha256 },
    };
    for (const [name, expectedProgram] of Object.entries(contractPrograms)) {
      const prog = m.programs[name];
      const fsPath = programToPath[name];
      ok(fs.existsSync(fsPath), `programs.${name} file path exists`);
      const text = fs.readFileSync(fsPath, 'utf8');
      eq(prog.text, undefined, `programs.${name} has no text field`);
      eq(prog.file.endsWith('.bs'), true, `programs.${name} file is a .bs file`);
      eq(prog.scriptBytes, Buffer.byteLength(text, 'utf8'), `programs.${name} scriptBytes matches file`);
      eq(prog.scriptBytes, expectedProgram.scriptBytes, `programs.${name} scriptBytes contract`);
      eq(prog.compiledBytes, expectedProgram.compiledBytes, `programs.${name} compiledBytes contract`);
      eq(prog.sha256, sha256(text), `programs.${name} sha256 matches file`);
      eq(prog.sha256, expectedProgram.scriptSha, `programs.${name} script sha contract`);
      eq(prog.compiledSha256, expectedProgram.compiledSha, `programs.${name} compiled sha contract`);
      eq(prog.ramRows, 2048, `programs.${name} ramRows 2048`);
      eq(prog.ramBytes, RAM_BYTES, `programs.${name} ramBytes 65536`);
      const compiled = await assembleBscript(text);
      eq(compiled.bytes.length, prog.compiledBytes, `programs.${name} assembleBscript byte count matches manifest`);
      eq(sha256(compiled.bytes), prog.compiledSha256, `programs.${name} assembleBscript hash matches manifest`);
      eq(compiled.bytes.length, expectedProgram.compiledBytes, `programs.${name} assembleBscript byte count contract`);
      eq(sha256(compiled.bytes), expectedProgram.compiledSha, `programs.${name} assembleBscript hash contract`);
    }
    eqJson(m.program, m.programs.overview, 'top-level program aliases overview program');
    eq(m.programs.overview.file, 'bobomb_map.bs', 'programs.overview file');
    eq(m.programs.overview.camera, 'overview', 'programs.overview camera');
    eq(m.programs.overview.payloadBase, 2048, 'programs.overview payloadBase 2048');
    eq(m.programs.spawn.file, 'bobomb_map_spawn.bs', 'programs.spawn file');
    eq(m.programs.spawn.camera, 'spawn', 'programs.spawn camera');
    eq(m.programs.spawn.payloadBase, 2048, 'programs.spawn payloadBase 2048');
    eq(m.programs.probe.file, 'bobomb_collision_probe.bs', 'programs.probe file');
    eq(m.programs.probe.payloadBase, 2048, 'programs.probe payloadBase 2048');
    eq(m.programs.probe.collisionBase, 31232, 'programs.probe collisionBase 31232');

    // ---------------------------------------------------- 6. budget / limits
    const b = m.budget;
    eq(b.limitBytes, RAM_BYTES, 'budget limitBytes 65536');
    eq(b.limitBytes, 65536, 'budget limit numeric 65536');
    eq(b.payloadBase, 2048, 'budget payloadBase 2048');
    eq(b.payloadBytes, 29040, 'budget payloadBytes 29040');
    eq(b.payloadBytes, m.payload.bytes, 'budget payloadBytes equals payload.bytes');
    eq(m.payload.sha256, EXPECTED.payloadSha256, 'payload hash unchanged');
    eq(b.collisionBase, 31232, 'budget collisionBase 31232');
    eq(b.collisionBase, align256(b.payloadBase + b.payloadBytes), 'collisionBase aligns after payload');
    eq(b.collisionBase % 256, 0, 'collisionBase 256-aligned');
    eq(b.collisionBytes, 12796, 'budget collisionBytes 12796');
    eq(b.collisionBytes, bank2.length, 'budget collisionBytes equals collision package bytes');
    eq(m.collision.package.sha256, EXPECTED.bank2Sha256, 'collision package hash unchanged');
    eq(b.spawnBase, 44032, 'budget spawnBase 44032');
    eq(b.spawnBase, align256(b.collisionBase + b.collisionBytes), 'spawnBase aligns after collision package');
    eq(b.spawnBase % 256, 0, 'spawnBase 256-aligned');
    eq(b.spawnBytes, 1372, 'budget spawnBytes 1372');
    eq(b.spawnBytes, bank3.length, 'budget spawnBytes equals spawn package bytes');
    eq(b.spawnBytes, m.spawnTable.package.bytes, 'budget spawnBytes equals manifest spawn package bytes');
    eq(b.runtimeReserveBytes, RUNTIME_RESERVE_BYTES, 'budget runtimeReserveBytes constant');
    eq(b.runtimeReserveBytes, 4096, 'budget runtimeReserveBytes 4096');
    eq(b.requiredBytes, 49500, 'budget requiredBytes 49500');
    eq(b.requiredBytes, b.spawnBase + b.spawnBytes + b.runtimeReserveBytes, 'requiredBytes = spawnBase+spawnBytes+reserve');
    eq(b.headroomBytes, 16036, 'budget headroomBytes 16036');
    eq(b.headroomBytes, b.limitBytes - b.requiredBytes, 'headroomBytes = limit - required');
    eq(b.ramRows, 2048, 'budget ramRows 2048');
    eq(b.programBytes, 1015, 'budget programBytes 1015');
    eq(b.overviewProgramBytes, 886, 'budget overviewProgramBytes 886');
    eq(b.spawnProgramBytes, 884, 'budget spawnProgramBytes 884');
    eq(b.probeProgramBytes, 456, 'budget probeProgramBytes 456');
    eq(b.spawnProbeProgramBytes, 1015, 'budget spawnProbeProgramBytes 1015');
    eq(b.spawnViewProgramBytes, 886, 'budget spawnViewProgramBytes 886');
    eq(b.spawnMarkersProgramBytes, 447, 'budget spawnMarkersProgramBytes 447');
    const sixProgramBytes = [
      m.programs.overview.compiledBytes, m.programs.spawn.compiledBytes,
      m.programs.probe.compiledBytes, m.programs.spawnProbe.compiledBytes,
      m.programs.spawnView.compiledBytes, m.programs.spawnMarkers.compiledBytes,
    ];
    eq(b.programBytes, Math.max(...sixProgramBytes), 'budget programBytes max of all six programs');
    eq(b.overviewProgramBytes, m.programs.overview.compiledBytes, 'budget overview bytes match program');
    eq(b.spawnProgramBytes, m.programs.spawn.compiledBytes, 'budget spawn bytes match program');
    eq(b.probeProgramBytes, m.programs.probe.compiledBytes, 'budget probe bytes match program');
    eq(b.spawnProbeProgramBytes, m.programs.spawnProbe.compiledBytes, 'budget spawnProbe bytes match program');
    eq(b.spawnViewProgramBytes, m.programs.spawnView.compiledBytes, 'budget spawnView bytes match program');
    eq(b.spawnMarkersProgramBytes, m.programs.spawnMarkers.compiledBytes, 'budget spawnMarkers bytes match program');
    eq(b.ok, true, 'budget.ok true');
    ok(b.requiredBytes <= b.limitBytes, 'required RAM <= limit');
    ok(b.programBytes <= b.payloadBase - 256, 'largest program fits below payloadBase with 256-byte gap');
    for (const name of Object.keys(contractPrograms)) {
      ok(m.programs[name].compiledBytes <= b.payloadBase - 256, `programs.${name} fits below payloadBase-256`);
    }
    ok(b.spawnBase + b.spawnBytes <= b.limitBytes, 'spawn package ends within RAM');
    ok(b.spawnBase + b.spawnBytes <= b.limitBytes - b.runtimeReserveBytes, 'spawn package leaves runtime reserve');
    eq(b.spawnBase + b.spawnBytes, 45404, 'spawn package end address 45404');

    const l = m.limits;
    eq(l.maxSlots, 32, 'limits.maxSlots 32');
    eq(l.slotCount, 20, 'limits.slotCount 20');
    eq(l.slotHeadroom, 12, 'limits.slotHeadroom 12');
    eq(l.textureBankLimitBytes, 65536, 'limits.textureBankLimitBytes 65536');
    eq(l.payloadBankLimitBytes, 65536, 'limits.payloadBankLimitBytes 65536');
    eq(l.spawnBankLimitBytes, 65536, 'limits.spawnBankLimitBytes 65536');
    eq(l.slotCountOk, true, 'limits.slotCountOk true');
    eq(l.textureBankOk, true, 'limits.textureBankOk true');
    eq(l.payloadBankOk, true, 'limits.payloadBankOk true');
    eq(l.spawnBankOk, true, 'limits.spawnBankOk true');
    ok(bank3.length <= l.spawnBankLimitBytes, 'spawn bank bytes within limit');
    eq(m.spawnTable.bases.ramBase, b.spawnBase, 'spawnTable.bases.ramBase equals budget spawnBase');
    eq(m.spawnTable.bases.bytes, b.spawnBytes, 'spawnTable.bases.bytes equals budget spawnBytes');
    eq(m.spawnTable.bases.ramBase, 44032, 'spawnTable.bases.ramBase 44032');
    eq(m.spawnTable.bases.bytes, 1372, 'spawnTable.bases.bytes 1372');

    // Existing Stage 2-4 outputs under the v2 handedness correction (texture bank 0 unchanged).
    eq(m.bsrom.bank0Sha256, EXPECTED.bank0Sha256, 'existing bank0 hash unchanged');
    eq(m.bsrom.bank1Sha256, EXPECTED.bank1Sha256, 'existing bank1 hash unchanged');
    eq(m.bsrom.bank2Sha256, EXPECTED.bank2Sha256, 'existing bank2 hash unchanged');
    eq(m.programs.overview.sha256, EXPECTED.overviewScriptSha256, 'existing overview script sha unchanged');
    eq(m.programs.overview.compiledSha256, EXPECTED.overviewCompiledSha256, 'existing overview compiled sha unchanged');
    eq(m.programs.probe.sha256, EXPECTED.probeScriptSha256, 'existing collision probe script sha unchanged');
    eq(m.programs.probe.compiledSha256, EXPECTED.probeCompiledSha256, 'existing collision probe compiled sha unchanged');
    eq(m.programs.overview.payloadBase, 2048, 'existing overview payloadBase 2048');
    eq(m.payload.bytes, 29040, 'existing payload byte count 29040');
    eq(m.counts.mapSlots, 17, 'legacy counts mapSlots 17');
    eq(m.counts.propSlots, 3, 'legacy counts propSlots 3');
    eq(m.counts.includedTextures, 17, 'legacy counts includedTextures 17');

    if (failures.length) {
      console.error('FAIL bobomb spawn');
      for (const f of failures) console.error('  - ' + f);
      process.exit(1);
    }
    console.log(`PASS bobomb spawn (${checks} checks)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
