// SM64 decomp C source parsers and integer/macro expression helpers.

import path from 'node:path';
import { readText } from './util.mjs';

function stripComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

// Extracts all top-level brace-delimited bodies for declarations matching a
// regex whose final token is the opening brace. Returns [{ name, body }].
function extractDeclBodies(source, declRegex) {
  const out = [];
  const re = new RegExp(declRegex.source, declRegex.flags.includes('g') ? declRegex.flags : declRegex.flags + 'g');
  let match;
  while ((match = re.exec(source))) {
    const name = match[1];
    const open = source.indexOf('{', re.lastIndex - 1);
    if (open < 0) continue;
    let depth = 0;
    let end = -1;
    for (let i = open; i < source.length; i++) {
      const ch = source[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) throw new Error('Unbalanced braces for ' + name);
    out.push({ name, body: source.slice(open + 1, end) });
    re.lastIndex = end + 1;
  }
  return out;
}

function splitTopLevelArgs(argText) {
  const args = [];
  let start = 0;
  let round = 0, curly = 0, square = 0;
  for (let i = 0; i < argText.length; i++) {
    const ch = argText[i];
    if (ch === '(') round++;
    else if (ch === ')') round--;
    else if (ch === '{') curly++;
    else if (ch === '}') curly--;
    else if (ch === '[') square++;
    else if (ch === ']') square--;
    else if (ch === ',' && round === 0 && curly === 0 && square === 0) {
      args.push(argText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = argText.slice(start).trim();
  if (last) args.push(last);
  return args;
}

function num(token) {
  const t = String(token).trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
  if (/^-?0x[0-9a-f]+$/i.test(t)) return -parseInt(t.slice(1), 16);
  const v = Number(t);
  if (!Number.isFinite(v)) throw new Error('Expected number, got: ' + token);
  return v;
}

const VTX_RE = /\{\{\{\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\}\s*,\s*(-?\d+)\s*,\s*\{\s*(-?\d+)\s*,\s*(-?\d+)\s*\}\s*,\s*\{\s*(0x[0-9a-fA-F]+|-?\d+)\s*,\s*(0x[0-9a-fA-F]+|-?\d+)\s*,\s*(0x[0-9a-fA-F]+|-?\d+)\s*,\s*(0x[0-9a-fA-F]+|-?\d+)\s*\}\s*\}\}/g;

function parseVtxArray(name, body) {
  const out = [];
  VTX_RE.lastIndex = 0;
  let m;
  while ((m = VTX_RE.exec(body))) {
    out.push({
      x: Number(m[1]), y: Number(m[2]), z: Number(m[3]),
      flag: Number(m[4]),
      s: Number(m[5]), t: Number(m[6]),
      r: Number(m[7]), g: Number(m[8]), b: Number(m[9]), a: Number(m[10]),
      rgba: [Number(m[7]), Number(m[8]), Number(m[9]), Number(m[10])],
    });
  }
  const expectedBraces = (body.match(/\{\{\{/g) || []).length;
  if (out.length !== expectedBraces) {
    throw new Error('Parsed ' + out.length + ' of ' + expectedBraces + ' Vtx entries in ' + name);
  }
  return out;
}

function parseGfxCalls(body) {
  const calls = [];
  const re = /(gs[A-Za-z0-9_]+)\s*\(/g;
  let m;
  while ((m = re.exec(body))) {
    const name = m[1];
    let depth = 1;
    let i = re.lastIndex;
    for (; i < body.length && depth > 0; i++) {
      if (body[i] === '(') depth++;
      else if (body[i] === ')') depth--;
    }
    if (depth !== 0) throw new Error('Unbalanced parentheses in ' + name);
    const argText = body.slice(re.lastIndex, i - 1);
    calls.push({ name, args: splitTopLevelArgs(argText), rawArgs: argText });
    re.lastIndex = i;
  }
  return calls;
}

function parseModelSource(source) {
  const clean = stripComments(source);
  const vtx = new Map();
  for (const { name, body } of extractDeclBodies(clean, /(?:static\s+)?const\s+Vtx\s+(\w+)\[\]\s*=\s*\{/g)) {
    vtx.set(name, parseVtxArray(name, body));
  }
  const displayLists = new Map();
  for (const { name, body } of extractDeclBodies(clean, /(?:static\s+)?const\s+Gfx\s+(\w+)\[\]\s*=\s*\{/g)) {
    displayLists.set(name, parseGfxCalls(body));
  }
  return { vtx, displayLists, sourcePath: null };
}

function resolveGeometrySymbols(source, model) {
  // Some single-file models declare vertices/DLs inline; resolve all there.
  const parsed = parseModelSource(source);
  for (const [name, arr] of parsed.vtx) {
    if (model.vtx.has(name)) throw new Error('Duplicate Vtx symbol ' + name);
    model.vtx.set(name, arr);
  }
  for (const [name, calls] of parsed.displayLists) {
    if (model.displayLists.has(name)) throw new Error('Duplicate Gfx symbol ' + name);
    model.displayLists.set(name, calls);
  }
}

function parseGeoDisplayLists(source, options = {}) {
  const clean = stripComments(source);
  let region = clean;
  if (options.branch) {
    const decls = extractDeclBodies(clean, /const\s+GeoLayout\s+(\w+)\[\]\s*=\s*\{/g);
    const match = decls.find((d) => d.name === options.branch);
    if (!match) throw new Error('Unknown GeoLayout branch ' + options.branch);
    region = match.body;
  }
  const out = [];
  const re = /GEO_DISPLAY_LIST\s*\(\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*\)/g;
  let m;
  while ((m = re.exec(region))) out.push({ layer: m[1], dl: m[2] });
  return out;
}

function preprocessVersionConditionals(source, options = {}) {
  const version = String(options.version || 'us').toLowerCase();
  const isJp = version === 'jp';
  const lines = String(source).split(/\r?\n/);
  const out = [];
  const stack = [];
  const active = () => stack.every((s) => s.active);
  for (const line of lines) {
    const t = line.trim();
    let m;
    if ((m = /^#\s*ifdef\s+(\w+)/.exec(t))) {
      const parent = active();
      const cond = parent && (m[1] !== 'VERSION_JP' ? true : isJp);
      stack.push({ parent, active: cond, taken: cond });
      continue;
    }
    if ((m = /^#\s*ifndef\s+(\w+)/.exec(t))) {
      const parent = active();
      const cond = parent && (m[1] !== 'VERSION_JP' ? true : !isJp);
      stack.push({ parent, active: cond, taken: cond });
      continue;
    }
    if (/^#\s*if\b/.test(t)) {
      const parent = active();
      stack.push({ parent, active: parent, taken: parent });
      continue;
    }
    if (/^#\s*else\b/.test(t)) {
      const top = stack[stack.length - 1];
      if (top) {
        top.active = top.parent && !top.taken;
        top.taken = true;
      }
      continue;
    }
    if (/^#\s*endif\b/.test(t)) {
      stack.pop();
      continue;
    }
    if (active()) out.push(line);
  }
  return out.join('\n');
}

function parseTextureIncludes(source, options = {}) {
  const clean = preprocessVersionConditionals(stripComments(source), options);
  const map = new Map();
  const re = /const\s+Texture\s+(\w+)\[\]\s*=\s*\{\s*#include\s+"([^"]+)"/g;
  let m;
  while ((m = re.exec(clean))) {
    map.set(m[1], m[2].replace(/\.inc\.c$/, '.png'));
  }
  return map;
}

function stripCommentsKeepSpace(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');
}

function parseDefineMacros(source, target) {
  const clean = stripCommentsKeepSpace(source);
  const re = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(\(([^)]*)\))?[ \t]+(.+)$/gm;
  let m;
  while ((m = re.exec(clean))) {
    const name = m[1];
    const paramsText = m[3];
    const body = m[4].trim().replace(/\\\s*$/, '').trim();
    if (!body) continue;
    if (paramsText != null) {
      const params = paramsText.split(',').map((p) => p.trim()).filter(Boolean);
      target.funcs[name] = { params, body };
    } else {
      target.objects[name] = body;
    }
  }
  return target;
}

function parseEnumConstants(source, enumName) {
  const clean = stripCommentsKeepSpace(source);
  const re = new RegExp(`enum\\s+${enumName}\\s*\\{([\\s\\S]*?)\\}`);
  const m = re.exec(clean);
  if (!m) throw new Error(`Could not find enum ${enumName}`);
  const entries = [];
  const seen = {};
  let value = 0;
  for (const raw of m[1].split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const eq = entry.indexOf('=');
    let name, expr;
    if (eq >= 0) {
      name = entry.slice(0, eq).trim();
      expr = entry.slice(eq + 1).trim();
    } else {
      name = entry;
      expr = null;
    }
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`Malformed ${enumName} entry: ${entry}`);
    if (expr !== null) {
      const parsed = evalCInteger(expandIntegerExpression(expr, { objects: seen, funcs: {} }, {}, `${enumName}.${name}`));
      value = parsed;
    }
    entries.push({ name, value });
    seen[name] = String(value);
    value++;
  }
  return entries;
}

function tokenizeCInteger(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i;
      if (/^0[xX]/.test(expr.slice(i))) {
        j = i + 2;
        while (j < expr.length && /[0-9a-fA-F]/.test(expr[j])) j++;
      } else {
        while (j < expr.length && /[0-9]/.test(expr[j])) j++;
      }
      if (j < expr.length && /[uUlL]/.test(expr[j])) {
        while (j < expr.length && /[uUlL]/.test(expr[j])) j++;
      }
      const raw = expr.slice(i, j).replace(/[uUlL]+$/g, '');
      const value = /^0[xX]/.test(raw) ? parseInt(raw, 16) : parseInt(raw, 10);
      if (!Number.isFinite(value)) throw new Error(`Bad integer literal: ${raw}`);
      tokens.push({ kind: 'num', value });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j++;
      tokens.push({ kind: 'id', value: expr.slice(i, j) });
      i = j;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (['<<', '>>', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/%()~!&|^<>?:'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character in integer expression: ${ch} (${expr})`);
  }
  return tokens;
}

function evalCInteger(expr) {
  const tokens = tokenizeCInteger(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const binaryPrec = new Map([
    ['||', 1], ['&&', 2], ['|', 3], ['^', 4], ['&', 5],
    ['==', 6], ['!=', 6], ['<', 7], ['>', 7], ['<=', 7], ['>=', 7],
    ['<<', 8], ['>>', 8], ['+', 9], ['-', 9], ['*', 10], ['/', 10], ['%', 10],
  ]);
  function parseUnary() {
    const t = peek();
    if (!t) throw new Error(`Unexpected end of integer expression: ${expr}`);
    if (t.kind === 'op' && ['+', '-', '~', '!'].includes(t.value)) {
      take();
      const v = parseUnary();
      if (t.value === '+') return v;
      if (t.value === '-') return -v;
      if (t.value === '~') return (~v) >>> 0;
      return v ? 0 : 1;
    }
    if (t.kind === 'op' && t.value === '(') {
      take();
      const v = parseBinary(0);
      const close = take();
      if (!close || close.kind !== 'op' || close.value !== ')') throw new Error(`Missing ')' in integer expression: ${expr}`);
      return v;
    }
    if (t.kind === 'num') { take(); return t.value; }
    throw new Error(`Unexpected token ${t.value} in integer expression: ${expr}`);
  }
  function parseBinary(minPrec) {
    let left = parseUnary();
    while (true) {
      const t = peek();
      if (!t || t.kind !== 'op') break;
      const prec = binaryPrec.get(t.value);
      if (prec == null || prec < minPrec) break;
      take();
      const right = parseBinary(prec + 1);
      switch (t.value) {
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
        case '>>': left = (left >>> right); break;
        case '+': left = left + right; break;
        case '-': left = left - right; break;
        case '*': left = left * right; break;
        case '/': left = right === 0 ? 0 : Math.trunc(left / right); break;
        case '%': left = right === 0 ? 0 : left % right; break;
        default: throw new Error(`Unsupported operator ${t.value}`);
      }
    }
    return left;
  }
  if (!tokens.length) throw new Error('Empty integer expression');
  const value = parseBinary(0);
  if (pos !== tokens.length) throw new Error(`Trailing tokens in integer expression: ${expr}`);
  return value;
}

function expandIntegerExpression(expr, table, locals = {}, label = '') {
  let out = stripCommentsKeepSpace(expr).trim();
  if (!out) throw new Error(`Empty expression ${label}`);
  for (let pass = 0; pass < 80; pass++) {
    let changed = false;
    out = out.replace(/\b([A-Za-z_]\w*)\s*\(([^()]*)\)/g, (whole, name, argsText) => {
      const fn = table.funcs && table.funcs[name];
      if (!fn) return whole;
      const args = splitTopLevelArgs(argsText);
      if (args.length !== fn.params.length) {
        throw new Error(`Macro ${name} expects ${fn.params.length} args, got ${args.length} (${label})`);
      }
      let body = fn.body;
      for (let i = 0; i < fn.params.length; i++) {
        const p = fn.params[i];
        body = body.replace(new RegExp(`\\b${p}\\b`, 'g'), `(${args[i]})`);
      }
      changed = true;
      return `(${body})`;
    });
    out = out.replace(/\b([A-Za-z_]\w*)\b/g, (name) => {
      if (Object.prototype.hasOwnProperty.call(locals, name)) {
        changed = true;
        return String(locals[name]);
      }
      if (table.objects && Object.prototype.hasOwnProperty.call(table.objects, name)) {
        changed = true;
        return `(${table.objects[name]})`;
      }
      return name;
    });
    if (!changed) break;
    if (pass === 79) throw new Error(`Macro expansion did not converge for ${expr} (${label})`);
  }
  const leftover = out.match(/\b[A-Za-z_]\w*\b/);
  if (leftover) throw new Error(`Unknown symbol ${leftover[0]} in expression ${expr} (${label})`);
  return out;
}

function makeIntegerResolver(table) {
  return function resolve(expr, locals = {}, label = '') {
    const expanded = expandIntegerExpression(expr, table, locals, label);
    return evalCInteger(expanded);
  };
}

function parseMacroPresetTable(resolve, decompDir) {
  const hPath = path.join(decompDir, 'include', 'macro_presets.h');
  const incPath = path.join(decompDir, 'include', 'macro_presets.inc.c');
  const hSource = readText(hPath);
  const incSource = readText(incPath);
  const enumEntries = parseEnumConstants(hSource, 'MacroPresets').filter((e) => e.name !== 'macro_count');
  const clean = stripCommentsKeepSpace(incSource);
  const bodyMatch = /sMacroObjectPresets\s*\[\s*\]\s*=\s*\{([\s\S]*?)\n\};/.exec(clean);
  if (!bodyMatch) throw new Error('Could not find sMacroObjectPresets table in ' + incPath);
  const entries = [];
  let depth = 0, start = -1;
  for (let i = 0; i < bodyMatch[1].length; i++) {
    const ch = bodyMatch[1][i];
    if (ch === '{') {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        entries.push(bodyMatch[1].slice(start, i).trim());
        start = -1;
      }
    }
  }
  if (entries.length !== enumEntries.length) {
    throw new Error(`Macro preset table has ${entries.length} rows but enum has ${enumEntries.length} entries`);
  }
  const byName = {};
  for (let i = 0; i < enumEntries.length; i++) {
    const args = splitTopLevelArgs(entries[i]);
    if (args.length !== 3) throw new Error(`Malformed macro preset row ${i}: ${entries[i]}`);
    const behavior = args[0].trim();
    const modelSymbol = args[1].trim();
    const paramExpr = args[2].trim();
    const param = resolve(paramExpr, {}, `macro preset ${enumEntries[i].name} param`);
    const modelId = resolve(modelSymbol, {}, `macro preset ${enumEntries[i].name} model`);
    byName[enumEntries[i].name] = {
      index: i,
      behavior,
      model: modelSymbol,
      modelId,
      param,
      paramExpr,
    };
  }
  return byName;
}

function parseCallLine(line) {
  const clean = stripCommentsKeepSpace(line).trim().replace(/,$/, '').trim();
  const m = /^([A-Za-z_]\w*)\s*\(/.exec(clean);
  if (!m) return null;
  let depth = 0, close = -1;
  for (let i = m[0].length - 1; i < clean.length; i++) {
    if (clean[i] === '(') depth++;
    else if (clean[i] === ')') {
      depth--;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close < 0) throw new Error('Unbalanced call parenthesis: ' + line.trim());
  return { name: m[1], args: splitTopLevelArgs(clean.slice(m[0].length, close)) };
}

function parseSurfaceTerrainDefines(source) {
  const byName = {};
  const byCode = new Map();
  const re = /^\s*#define\s+(SURFACE_[A-Z0-9_]+)\s+(0x[0-9a-fA-F]+)\b/gm;
  let m;
  while ((m = re.exec(source))) {
    const name = m[1];
    const code = parseInt(m[2], 16);
    if (!Number.isInteger(code) || code < 0 || code > 0xff) {
      throw new Error(`Surface type ${name} value out of byte range: ${m[2]}`);
    }
    byName[name] = code;
    if (!byCode.has(code)) byCode.set(code, name);
  }
  return { byName, byCode };
}

function parseCollisionSource(source, relPath, expectedSymbol, surfaceDefines, expected = {}) {
  const clean = stripComments(source);
  const decls = extractDeclBodies(clean, /(?:static\s+)?const\s+Collision\s+(\w+)\[\]\s*=\s*\{/g);
  const matches = decls.filter((d) => d.name === expectedSymbol);
  if (matches.length !== 1) {
    throw new Error(`${relPath}: expected one Collision symbol ${expectedSymbol}, found ${matches.length}`);
  }
  const body = matches[0].body;
  const vertices = [];
  const groups = [];
  const specials = [];
  let declaredVertices = null;
  let declaredSpecials = null;
  let currentGroup = null;
  let sawEnd = false;

  const allowed = new Set([
    'COL_INIT', 'COL_VERTEX_INIT', 'COL_VERTEX', 'COL_TRI_INIT', 'COL_TRI',
    'COL_TRI_STOP', 'COL_SPECIAL_INIT', 'SPECIAL_OBJECT', 'COL_END',
  ]);
  const finishGroup = () => {
    if (!currentGroup) return;
    if (currentGroup.triangles.length !== currentGroup.declaredCount) {
      throw new Error(
        `${relPath}: COL_TRI_INIT(${currentGroup.typeName}) declared ${currentGroup.declaredCount} ` +
        `triangles, parsed ${currentGroup.triangles.length}`
      );
    }
    groups.push(currentGroup);
    currentGroup = null;
  };

  const stmtRe = /\b(COL_[A-Z0-9_]+|SPECIAL_OBJECT)\s*\(/g;
  let m;
  while ((m = stmtRe.exec(body))) {
    const macro = m[1];
    if (!allowed.has(macro)) {
      throw new Error(`${relPath}: unsupported collision macro ${macro}`);
    }
    let depth = 1;
    let i = stmtRe.lastIndex;
    for (; i < body.length && depth > 0; i++) {
      if (body[i] === '(') depth++;
      else if (body[i] === ')') depth--;
    }
    if (depth !== 0) throw new Error(`${relPath}: unbalanced parentheses in ${macro}`);
    const args = splitTopLevelArgs(body.slice(stmtRe.lastIndex, i - 1));
    stmtRe.lastIndex = i;

    switch (macro) {
      case 'COL_INIT':
        if (args.length !== 0) throw new Error(`${relPath}: COL_INIT expects no arguments`);
        break;
      case 'COL_VERTEX_INIT':
        if (declaredVertices !== null) throw new Error(`${relPath}: duplicate COL_VERTEX_INIT`);
        if (args.length !== 1) throw new Error(`${relPath}: COL_VERTEX_INIT expects one argument`);
        declaredVertices = num(args[0]);
        break;
      case 'COL_VERTEX': {
        if (declaredVertices === null) throw new Error(`${relPath}: COL_VERTEX before COL_VERTEX_INIT`);
        if (currentGroup) throw new Error(`${relPath}: COL_VERTEX after COL_TRI_INIT`);
        if (args.length !== 3) throw new Error(`${relPath}: COL_VERTEX expects three arguments`);
        vertices.push({ x: num(args[0]), y: num(args[1]), z: num(args[2]) });
        if (vertices.length > declaredVertices) {
          throw new Error(`${relPath}: parsed more vertices than declared ${declaredVertices}`);
        }
        break;
      }
      case 'COL_TRI_INIT': {
        finishGroup();
        if (declaredVertices === null) throw new Error(`${relPath}: COL_TRI_INIT before COL_VERTEX_INIT`);
        if (vertices.length !== declaredVertices) {
          throw new Error(`${relPath}: COL_TRI_INIT before all ${declaredVertices} vertices were parsed`);
        }
        if (args.length !== 2) throw new Error(`${relPath}: COL_TRI_INIT expects two arguments`);
        const typeName = String(args[0]).trim();
        const type = surfaceDefines.byName[typeName];
        if (type === undefined) {
          throw new Error(`${relPath}: unknown surface type ${typeName}`);
        }
        currentGroup = {
          typeName,
          type,
          declaredCount: num(args[1]),
          triangles: [],
        };
        break;
      }
      case 'COL_TRI': {
        if (!currentGroup) throw new Error(`${relPath}: COL_TRI outside COL_TRI_INIT`);
        if (args.length !== 3) throw new Error(`${relPath}: COL_TRI expects three arguments`);
        const idx = args.map((a) => num(a));
        for (const v of idx) {
          if (!Number.isInteger(v) || v < 0 || v >= vertices.length) {
            throw new Error(`${relPath}: COL_TRI index ${v} out of range (${vertices.length} vertices)`);
          }
        }
        currentGroup.triangles.push({
          v0: idx[0], v1: idx[1], v2: idx[2],
          type: currentGroup.type,
          typeName: currentGroup.typeName,
        });
        break;
      }
      case 'COL_TRI_STOP':
        finishGroup();
        break;
      case 'COL_SPECIAL_INIT':
        finishGroup();
        if (declaredSpecials !== null) throw new Error(`${relPath}: duplicate COL_SPECIAL_INIT`);
        if (args.length !== 1) throw new Error(`${relPath}: COL_SPECIAL_INIT expects one argument`);
        declaredSpecials = num(args[0]);
        break;
      case 'SPECIAL_OBJECT': {
        if (declaredSpecials === null) throw new Error(`${relPath}: SPECIAL_OBJECT before COL_SPECIAL_INIT`);
        if (args.length !== 4) throw new Error(`${relPath}: SPECIAL_OBJECT expects four arguments`);
        const preset = String(args[0]).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(preset)) {
          throw new Error(`${relPath}: malformed special object preset ${preset}`);
        }
        specials.push({
          preset,
          position: [num(args[1]), num(args[2]), num(args[3])],
        });
        if (specials.length > declaredSpecials) {
          throw new Error(`${relPath}: parsed more special objects than declared ${declaredSpecials}`);
        }
        break;
      }
      case 'COL_END':
        finishGroup();
        sawEnd = true;
        break;
    }
  }
  finishGroup();

  if (!sawEnd) throw new Error(`${relPath}: missing COL_END`);
  if (declaredVertices === null) throw new Error(`${relPath}: missing COL_VERTEX_INIT`);
  if (vertices.length !== declaredVertices) {
    throw new Error(`${relPath}: declared ${declaredVertices} vertices, parsed ${vertices.length}`);
  }
  if (declaredSpecials !== null && specials.length !== declaredSpecials) {
    throw new Error(`${relPath}: declared ${declaredSpecials} special objects, parsed ${specials.length}`);
  }
  const triangles = groups.flatMap((g) => g.triangles);
  if (expected.vertexCount != null && vertices.length !== expected.vertexCount) {
    throw new Error(`${relPath}: parsed ${vertices.length} vertices, expected ${expected.vertexCount}`);
  }
  if (expected.triangleCount != null && triangles.length !== expected.triangleCount) {
    throw new Error(`${relPath}: parsed ${triangles.length} triangles, expected ${expected.triangleCount}`);
  }
  if (expected.groupCount != null && groups.length !== expected.groupCount) {
    throw new Error(`${relPath}: parsed ${groups.length} COL_TRI_INIT groups, expected ${expected.groupCount}`);
  }
  if (expected.specialCount != null && specials.length !== expected.specialCount) {
    throw new Error(`${relPath}: parsed ${specials.length} special objects, expected ${expected.specialCount}`);
  }
  return {
    symbol: expectedSymbol,
    vertices,
    groups,
    triangles,
    specials,
    declared: { vertices: declaredVertices, specialObjects: declaredSpecials },
  };
}

export {
  stripComments,
  extractDeclBodies,
  splitTopLevelArgs,
  num,
  parseVtxArray,
  parseGfxCalls,
  parseModelSource,
  resolveGeometrySymbols,
  parseGeoDisplayLists,
  parseTextureIncludes,
  stripCommentsKeepSpace,
  parseDefineMacros,
  parseEnumConstants,
  tokenizeCInteger,
  evalCInteger,
  expandIntegerExpression,
  makeIntegerResolver,
  parseMacroPresetTable,
  parseCallLine,
  parseSurfaceTerrainDefines,
  parseCollisionSource,
};
