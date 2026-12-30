/* Bssembler Data Packer & Manifest Studio core: project model, packing,
 * layout planning, exports, and source patching.
 * Works as a classic browser script (window.BssDataCore) and as a Node
 * CommonJS module for headless tests.
 */
(function (root) {
  'use strict';

  var FORMAT = 'bspack';
  var VERSION = 1;
  var DEFAULT_DATA_BASE = 3200;
  var DEFAULT_RAM_LIMIT = 4096;
  var DEFAULT_ROM_BANK = 0;
  var DEFAULT_ROM_OFFSET = 0;
  var MAX_ROWS = 4096;
  var MAX_FIELDS = 16;

  var TABLE_TYPES = ['string', 'bytes', 'u16', 'palette', 'vertices', 'entities', 'lookup', 'raw'];
  var TABLE_TYPE_LABELS = {
    string: 'UTF-8 / ASCII string',
    bytes: 'Byte array',
    u16: 'u16 array (LE)',
    palette: 'Palette (16 RGB)',
    vertices: 'Vertex table',
    entities: 'Entity records',
    lookup: 'Lookup table',
    raw: 'Raw hex bytes',
  };
  var TABLE_TYPE_SHORT = {
    string: 'string', bytes: 'bytes', u16: 'u16', palette: 'palette',
    vertices: 'vertices', entities: 'entities', lookup: 'lookup', raw: 'raw',
  };
  var TYPE_CODES = {
    string: 1, bytes: 2, u16: 3, palette: 4, vertices: 5, entities: 6, lookup: 7, raw: 8,
  };
  var FIELD_TYPES = ['u8', 'i8', 'u16', 'i16', 'q8.8'];
  var FIELD_TYPE_LABELS = {
    'u8': 'u8 (0..255)',
    'i8': 'i8 signed (-128..127)',
    'u16': 'u16 LE (0..65535)',
    'i16': 'i16 signed LE',
    'q8.8': 'Q8.8 signed fixed (LE)',
  };
  var ALIGNMENTS = [1, 2, 4, 8, 16, 32, 64, 128, 256];

  // Built-in COL palette (0-15) from emulator.js, matching the other tools.
  var BUILTIN_PALETTE = Object.freeze([
    '#000000', '#626262', '#898989', '#adadad',
    '#ffffff', '#9f4e44', '#cb7e75', '#6d5412',
    '#a1683c', '#c9d487', '#9ae29b', '#5cab5e',
    '#6abfc6', '#887ecb', '#50459b', '#a057a3',
  ]);

  var DEFAULT_VERTEX_FIELDS = [
    { name: 'x', type: 'i16' },
    { name: 'y', type: 'i16' },
    { name: 'z', type: 'i16' },
  ];
  var DEFAULT_ENTITY_FIELDS = [
    { name: 'type', type: 'u8' },
    { name: 'x', type: 'i16' },
    { name: 'y', type: 'i16' },
    { name: 'flags', type: 'u8' },
    { name: 'data', type: 'u16' },
  ];

  var CONST_START_MARKER = '; >>> BSSEMBLER DATA MANIFEST >>>';
  var CONST_END_MARKER = '; <<< BSSEMBLER DATA MANIFEST <<<';

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function clamp(value, lo, hi) {
    value = Number(value);
    if (!Number.isFinite(value)) return lo;
    return value < lo ? lo : value > hi ? hi : value;
  }

  function asInt(value, fallback, min, max) {
    var n = Number(value);
    if (!Number.isFinite(n)) n = fallback;
    n = Math.trunc(n);
    if (min != null && n < min) n = min;
    if (max != null && n > max) n = max;
    return n;
  }

  function cleanText(value, fallback, maxLen) {
    var s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (!s) s = fallback || '';
    if (maxLen && s.length > maxLen) s = s.slice(0, maxLen);
    return s;
  }

  function cleanComment(value) {
    return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').replace(/;/g, ':').trim();
  }

  function slugify(text, fallback) {
    var s = String(text == null ? '' : text).toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return s || fallback || 'data';
  }

  function hex(n, width) {
    n = Math.max(0, Math.trunc(Number(n) || 0));
    return n.toString(16).toUpperCase().padStart(width || 4, '0');
  }

  function pad(n, width) {
    return String(Math.max(0, Math.trunc(n))).padStart(width || 2, '0');
  }

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function cleanId(value, fallback) {
    var s = String(value == null ? '' : value).trim();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(s)) return fallback;
    return s;
  }

  function uniqueId(base, used) {
    var root = cleanId(base, 'id');
    if (!used[root]) return root;
    var i = 2;
    while (used[root + i]) i++;
    return root + i;
  }

  function isPowerOfTwo(n) {
    n = Number(n);
    return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
  }

  function normalizeAlign(value, fallback) {
    var n = asInt(value, fallback || 1, 1, 4096);
    if (!isPowerOfTwo(n)) {
      // Snap to the nearest lower power of two so layout stays deterministic.
      var p = 1;
      while (p * 2 <= n) p *= 2;
      n = p;
    }
    return n;
  }

  function alignUp(value, alignment) {
    var a = normalizeAlign(alignment, 1);
    return Math.ceil(value / a) * a;
  }

  function parseNumber(value, fallback) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
    if (typeof value !== 'string') return fallback;
    var s = value.trim().toLowerCase();
    if (!s) return fallback;
    s = s.replace(/u16$|u8$/i, '').trim();
    if (/^[+-]?0x[0-9a-f]+$/.test(s)) {
      var sign = s.charAt(0) === '-' ? -1 : 1;
      var body = s.replace(/^[+-]?0x/, '');
      var n = parseInt(body, 16) * sign;
      return Number.isFinite(n) ? n : fallback;
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
      var v = Number(s);
      return Number.isFinite(v) ? v : fallback;
    }
    return fallback;
  }

  function parseNumberList(text) {
    var source = Array.isArray(text) ? text.join(' ') : String(text == null ? '' : text);
    var tokens = source.split(/[\s,]+/).filter(function (t) { return t.length > 0; });
    var values = [];
    var invalid = [];
    for (var i = 0; i < tokens.length; i++) {
      var n = parseNumber(tokens[i], NaN);
      if (!Number.isFinite(n)) invalid.push(tokens[i]);
      else values.push(n);
    }
    return {
      ok: invalid.length === 0,
      values: values,
      invalid: invalid,
      error: invalid.length ? 'Invalid number' + (invalid.length > 1 ? 's' : '') + ': ' + invalid.slice(0, 4).join(', ') : '',
    };
  }

  function parseHexBytes(text) {
    var source = String(text == null ? '' : text).trim();
    if (!source) return new Uint8Array(0);
    var tokens = source.split(/[\s,;]+/).filter(function (t) { return t.length > 0; });
    var out = [];
    for (var ti = 0; ti < tokens.length; ti++) {
      var token = tokens[ti];
      var hadPrefix = /^0x/i.test(token);
      var body = hadPrefix ? token.slice(2) : token;
      if (!body) throw new Error('Empty hex byte near token "' + token + '"');
      if (!/^[0-9A-Fa-f]+$/.test(body)) {
        throw new Error('Invalid hex character in "' + token + '"');
      }
      if (hadPrefix && body.length <= 2) {
        out.push(parseInt(body, 16));
      } else {
        if (body.length % 2 !== 0) {
          throw new Error('Hex byte "' + token + '" has an odd number of digits');
        }
        for (var p = 0; p < body.length; p += 2) {
          out.push(parseInt(body.slice(p, p + 2), 16));
        }
      }
    }
    return Uint8Array.from(out);
  }

  function bytesToHex(bytes, separator) {
    var sep = separator == null ? ' ' : separator;
    var parts = [];
    for (var i = 0; i < bytes.length; i++) {
      parts.push((bytes[i] & 255).toString(16).toUpperCase().padStart(2, '0'));
    }
    return parts.join(sep);
  }

  function encodeUtf8(value) {
    var s = String(value == null ? '' : value);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
        var next = s.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
          code = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00);
          i++;
        }
      }
      if (code <= 0x7F) out.push(code);
      else if (code <= 0x7FF) {
        out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
      } else if (code <= 0xFFFF) {
        out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
      } else {
        out.push(0xF0 | (code >> 18), 0x80 | ((code >> 12) & 0x3F), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
      }
    }
    return Uint8Array.from(out);
  }

  function encodeAscii(value) {
    var s = String(value == null ? '' : value);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      if (code > 0x7F) {
        throw new Error('ASCII string contains non-ASCII character "' + s.charAt(i) + '" at index ' + i + ' (use UTF-8 encoding).');
      }
      out.push(code);
    }
    return Uint8Array.from(out);
  }

  function bytesToBase64(bytes) {
    if (!bytes || !bytes.length) return '';
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + chunk)));
    }
    if (typeof btoa === 'function') return btoa(bin);
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    throw new Error('No base64 encoder available');
  }

  function base64ToBytes(text) {
    var clean = String(text == null ? '' : text).replace(/\s+/g, '');
    if (!clean) return new Uint8Array(0);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
      throw new Error('Invalid base64 data');
    }
    if (typeof atob === 'function') {
      var bin = atob(clean);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(clean, 'base64'));
    }
    throw new Error('No base64 decoder available');
  }

  function normalizeHexColor(value, fallback) {
    fallback = fallback || '#000000';
    if (Array.isArray(value)) {
      var r = clamp(Math.round(Number(value[0]) || 0), 0, 255);
      var g = clamp(Math.round(Number(value[1]) || 0), 0, 255);
      var b = clamp(Math.round(Number(value[2]) || 0), 0, 255);
      return '#' + [r, g, b].map(function (v) { return v.toString(16).padStart(2, '0'); }).join('');
    }
    var s = String(value == null ? '' : value).trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
      return ('#' + s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2) + s.charAt(3) + s.charAt(3)).toLowerCase();
    }
    if (/^[0-9a-fA-F]{6}$/.test(s)) return ('#' + s).toLowerCase();
    return fallback;
  }

  function hexColorToRgb(hexColor) {
    var h = normalizeHexColor(hexColor, '#000000');
    return [
      parseInt(h.slice(1, 3), 16),
      parseInt(h.slice(3, 5), 16),
      parseInt(h.slice(5, 7), 16),
    ];
  }

  function normalizeLabel(value, fallback) {
    var s = String(value == null ? '' : value).toUpperCase()
      .replace(/[^A-Z0-9_]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!s) s = String(fallback || 'TABLE').toUpperCase().replace(/[^A-Z0-9_]+/g, '_');
    if (/^[0-9]/.test(s)) s = 'T_' + s;
    if (s.length > 32) s = s.slice(0, 32).replace(/_+$/g, '');
    return s || 'TABLE';
  }

  function uniqueLabel(base, used) {
    var root = normalizeLabel(base, 'TABLE');
    if (!used[root]) return root;
    var i = 2;
    var candidate = root;
    while (used[candidate]) {
      candidate = root + '_' + i;
      i++;
      if (candidate.length > 40) candidate = root.slice(0, 30) + '_' + i;
    }
    return candidate;
  }

  function normalizeFieldType(value, fallback) {
    var s = String(value == null ? '' : value).trim().toLowerCase();
    if (s === 's8') s = 'i8';
    if (s === 's16') s = 'i16';
    if (s === 'f8.8' || s === 'q8_8' || s === 'fixed' || s === 'q8.8') s = 'q8.8';
    if (FIELD_TYPES.indexOf(s) !== -1) return s;
    return fallback || 'u16';
  }

  function normalizeField(raw, index, usedNames) {
    raw = raw && typeof raw === 'object' ? raw : {};
    var name = cleanText(raw.name, 'f' + (index + 1), 24).replace(/\s+/g, '_');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) name = 'f' + (index + 1);
    var base = name;
    var n = 2;
    while (usedNames[name]) {
      name = base + '_' + n;
      n++;
    }
    usedNames[name] = true;
    return { name: name, type: normalizeFieldType(raw.type, 'u16') };
  }

  function defaultFieldsFor(type) {
    if (type === 'vertices') return clone(DEFAULT_VERTEX_FIELDS);
    if (type === 'entities') return clone(DEFAULT_ENTITY_FIELDS);
    return [];
  }

  function fieldWidth(type) {
    return type === 'u8' || type === 'i8' ? 1 : 2;
  }

  function encodeFieldValue(type, value) {
    var v = Number(value);
    if (!Number.isFinite(v)) v = 0;
    if (type === 'u8') return [clamp(Math.round(v), 0, 255)];
    if (type === 'i8') return [Math.round(v) & 255];
    if (type === 'u16') {
      var u16 = Math.round(v) & 0xFFFF;
      return [u16 & 255, (u16 >> 8) & 255];
    }
    if (type === 'i16') {
      var i16 = Math.round(v) & 0xFFFF;
      return [i16 & 255, (i16 >> 8) & 255];
    }
    if (type === 'q8.8') {
      var q = Math.round(v * 256) & 0xFFFF;
      return [q & 255, (q >> 8) & 255];
    }
    return [clamp(Math.round(v), 0, 255)];
  }

  function decodeFieldValue(type, bytes, offset) {
    if (type === 'u8') return bytes[offset];
    if (type === 'i8') {
      var b8 = bytes[offset];
      return b8 > 127 ? b8 - 256 : b8;
    }
    var lo = bytes[offset] || 0;
    var hi = bytes[offset + 1] || 0;
    var u = lo | (hi << 8);
    if (type === 'u16') return u;
    if (type === 'i16') return u > 32767 ? u - 65536 : u;
    if (type === 'q8.8') return (u > 32767 ? u - 65536 : u) / 256;
    return u;
  }

  // ---------------------------------------------------------------------------
  // Table model
  // ---------------------------------------------------------------------------

  function normalizeTable(raw, index, usedIds, usedLabels) {
    raw = raw && typeof raw === 'object' ? raw : {};
    var typeRaw = String(raw.type == null ? 'bytes' : raw.type).trim().toLowerCase();
    var type = TABLE_TYPES.indexOf(typeRaw) !== -1 ? typeRaw : 'bytes';
    var idBase = cleanId(raw.id, '');
    if (!idBase) idBase = 't' + (index + 1);
    var id = uniqueId(idBase, usedIds);
    usedIds[id] = true;
    var labelBase = normalizeLabel(raw.label != null ? raw.label : (raw.name != null ? raw.name : (type + '_' + (index + 1))), 'TABLE_' + (index + 1));
    var label = uniqueLabel(labelBase, usedLabels);
    usedLabels[label] = true;

    var table = {
      id: id,
      label: label,
      type: type,
      placement: String(raw.placement == null ? '' : raw.placement).trim().toLowerCase() === 'rom' ? 'rom' : 'ram',
      align: null,
      fixedAddress: null,
      romBank: null,
      romOffset: null,
      note: cleanText(raw.note, '', 160),
    };

    if (raw.align !== null && raw.align !== undefined && raw.align !== '') {
      table.align = normalizeAlign(raw.align, 1);
    }
    if (raw.fixedAddress !== null && raw.fixedAddress !== undefined && raw.fixedAddress !== '') {
      var fa = parseNumber(raw.fixedAddress, NaN);
      if (Number.isFinite(fa)) table.fixedAddress = clamp(Math.round(fa), 0, 65535);
    }
    if (raw.romBank !== null && raw.romBank !== undefined && raw.romBank !== '') {
      var rb = parseNumber(raw.romBank, NaN);
      if (Number.isFinite(rb)) table.romBank = clamp(Math.round(rb), 0, 255);
    }
    if (raw.romOffset !== null && raw.romOffset !== undefined && raw.romOffset !== '') {
      var ro = parseNumber(raw.romOffset, NaN);
      if (Number.isFinite(ro)) table.romOffset = clamp(Math.round(ro), 0, 65535);
    }

    if (type === 'string') {
      table.value = String(raw.value == null ? '' : raw.value);
      table.encoding = String(raw.encoding || 'utf8').toLowerCase() === 'ascii' ? 'ascii' : 'utf8';
      table.nullTerminate = !(raw.nullTerminate === false || raw.nullTerminate === 0 || raw.nullTerminate === 'false' || raw.nullTerminate === '0');
    } else if (type === 'bytes') {
      var bvals = raw.values != null ? raw.values : [];
      if (typeof bvals === 'string') bvals = parseNumberList(bvals).values;
      if (!Array.isArray(bvals)) bvals = [];
      table.values = bvals.slice(0, 65536).map(function (v) { return clamp(Math.round(parseNumber(v, 0)), 0, 255); });
    } else if (type === 'u16') {
      var uvals = raw.values != null ? raw.values : [];
      if (typeof uvals === 'string') uvals = parseNumberList(uvals).values;
      if (!Array.isArray(uvals)) uvals = [];
      table.values = uvals.slice(0, 65536).map(function (v) { return clamp(Math.round(parseNumber(v, 0)), 0, 65535); });
    } else if (type === 'palette') {
      var colorsRaw = raw.colors != null ? raw.colors : (raw.palette != null ? raw.palette : (Array.isArray(raw.values) ? raw.values : []));
      if (!Array.isArray(colorsRaw)) colorsRaw = [];
      table.colors = [];
      for (var ci = 0; ci < 16; ci++) {
        table.colors.push(normalizeHexColor(colorsRaw[ci], BUILTIN_PALETTE[ci]));
      }
    } else if (type === 'vertices' || type === 'entities') {
      var srcFields = Array.isArray(raw.fields) && raw.fields.length ? raw.fields : defaultFieldsFor(type);
      if (srcFields.length > MAX_FIELDS) srcFields = srcFields.slice(0, MAX_FIELDS);
      var usedFieldNames = {};
      table.fields = srcFields.map(function (f, fi) { return normalizeField(f, fi, usedFieldNames); });
      var srcRows = Array.isArray(raw.rows) ? raw.rows : [];
      if (srcRows.length > MAX_ROWS) srcRows = srcRows.slice(0, MAX_ROWS);
      table.rows = srcRows.map(function (row) {
        var out = [];
        for (var fi2 = 0; fi2 < table.fields.length; fi2++) {
          var val;
          if (Array.isArray(row)) val = row[fi2];
          else if (row && typeof row === 'object') val = row[table.fields[fi2].name];
          out.push(parseNumber(val, 0));
        }
        return out;
      });
    } else if (type === 'lookup') {
      table.elementType = normalizeFieldType(raw.elementType || raw.valueType || 'u16', 'u16');
      var lvals = raw.values != null ? raw.values : [];
      if (typeof lvals === 'string') lvals = parseNumberList(lvals).values;
      if (!Array.isArray(lvals)) lvals = [];
      table.values = lvals.slice(0, 65536).map(function (v) { return parseNumber(v, 0); });
    } else if (type === 'raw') {
      table.hex = String(raw.hex != null ? raw.hex : (raw.value != null ? raw.value : '')).trim();
    }
    return table;
  }

  function layoutDefaults(rawLayout) {
    rawLayout = rawLayout && typeof rawLayout === 'object' ? rawLayout : {};
    var dataBase = asInt(rawLayout.dataBase != null ? rawLayout.dataBase : DEFAULT_DATA_BASE, DEFAULT_DATA_BASE, 0, 65535);
    var codeReserve = asInt(rawLayout.codeReserve != null ? rawLayout.codeReserve : dataBase, dataBase, 0, 65536);
    return {
      dataBase: dataBase,
      codeReserve: codeReserve,
      alignment: normalizeAlign(rawLayout.alignment != null ? rawLayout.alignment : 1, 1),
      ramLimit: asInt(rawLayout.ramLimit != null ? rawLayout.ramLimit : DEFAULT_RAM_LIMIT, DEFAULT_RAM_LIMIT, 0, 65536),
      romBank: asInt(rawLayout.romBank != null ? rawLayout.romBank : DEFAULT_ROM_BANK, DEFAULT_ROM_BANK, 0, 255),
      romOffset: asInt(rawLayout.romOffset != null ? rawLayout.romOffset : DEFAULT_ROM_OFFSET, DEFAULT_ROM_OFFSET, 0, 65535),
    };
  }

  function normalizeProject(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var project = {
      format: FORMAT,
      version: VERSION,
      title: cleanText(src.title, 'Untitled Data Pack', 80),
      layout: layoutDefaults(src.layout),
      tables: [],
    };
    var srcTables = Array.isArray(src.tables) ? src.tables : [];
    if (srcTables.length > 256) srcTables = srcTables.slice(0, 256);
    var usedIds = {};
    var usedLabels = {};
    for (var i = 0; i < srcTables.length; i++) {
      project.tables.push(normalizeTable(srcTables[i], i, usedIds, usedLabels));
    }
    return project;
  }

  function createProject(title) {
    return {
      format: FORMAT,
      version: VERSION,
      title: cleanText(title, 'Untitled Data Pack', 80),
      layout: layoutDefaults({}),
      tables: [],
    };
  }

  function usedTableIds(project) {
    var used = {};
    if (project && Array.isArray(project.tables)) {
      project.tables.forEach(function (t) { if (t && t.id) used[t.id] = true; });
    }
    return used;
  }

  function usedTableLabels(project) {
    var used = {};
    if (project && Array.isArray(project.tables)) {
      project.tables.forEach(function (t) { if (t && t.label) used[t.label] = true; });
    }
    return used;
  }

  function findTable(project, idOrLabel) {
    if (!project || !Array.isArray(project.tables)) return null;
    for (var i = 0; i < project.tables.length; i++) {
      var t = project.tables[i];
      if (t.id === idOrLabel || t.label === idOrLabel) return t;
    }
    return null;
  }

  function tableIndex(project, idOrLabel) {
    if (!project || !Array.isArray(project.tables)) return -1;
    for (var i = 0; i < project.tables.length; i++) {
      var t = project.tables[i];
      if (t.id === idOrLabel || t.label === idOrLabel) return i;
    }
    return -1;
  }

  function defaultTableFieldsFor(type) {
    if (type === 'string') return { value: 'Hello, Bssembler!', encoding: 'utf8', nullTerminate: true };
    if (type === 'bytes') return { values: [0, 1, 2, 3] };
    if (type === 'u16') return { values: [1, 2, 3] };
    if (type === 'palette') return { colors: BUILTIN_PALETTE.slice() };
    if (type === 'vertices') return { fields: clone(DEFAULT_VERTEX_FIELDS), rows: [[0, 0, 0], [64, 0, 0], [64, 64, 0], [0, 64, 0]] };
    if (type === 'entities') return { fields: clone(DEFAULT_ENTITY_FIELDS), rows: [[1, 100, 200, 0, 0]] };
    if (type === 'lookup') return { elementType: 'u16', values: [0, 2, 4, 6] };
    if (type === 'raw') return { hex: 'DE AD BE EF' };
    return {};
  }

  function newTable(project, type, fields) {
    if (TABLE_TYPES.indexOf(type) === -1) type = 'bytes';
    var usedIds = usedTableIds(project);
    var usedLabels = usedTableLabels(project);
    var defaults = defaultTableFieldsFor(type);
    var raw = Object.assign({}, defaults, fields || {}, { type: type });
    var idx = project && project.tables ? project.tables.length : 0;
    // Pick a deterministic id/label that does not collide with existing tables.
    raw.id = uniqueId((fields && fields.id) || ('t' + (idx + 1)), usedIds);
    raw.label = (fields && fields.label) || (type + '_' + (idx + 1));
    return normalizeTable(raw, idx, usedIds, usedLabels);
  }

  function addTable(project, type, fields) {
    if (!project || !Array.isArray(project.tables)) return null;
    var table = newTable(project, type, fields);
    project.tables.push(table);
    return table;
  }

  function duplicateTable(project, idOrLabel) {
    if (!project || !Array.isArray(project.tables)) return null;
    var idx = tableIndex(project, idOrLabel);
    if (idx === -1) return null;
    var source = project.tables[idx];
    var copyRaw = clone(source);
    delete copyRaw.id;
    copyRaw.label = source.label + '_COPY';
    var usedIds = usedTableIds(project);
    var usedLabels = usedTableLabels(project);
    var copy = normalizeTable(copyRaw, project.tables.length, usedIds, usedLabels);
    project.tables.splice(idx + 1, 0, copy);
    return copy;
  }

  function deleteTable(project, idOrLabel) {
    if (!project || !Array.isArray(project.tables)) return false;
    var idx = tableIndex(project, idOrLabel);
    if (idx === -1) return false;
    project.tables.splice(idx, 1);
    return true;
  }

  function moveTable(project, idOrLabel, delta) {
    if (!project || !Array.isArray(project.tables)) return -1;
    var idx = tableIndex(project, idOrLabel);
    if (idx === -1) return -1;
    var next = idx + (delta < 0 ? -1 : (delta > 0 ? 1 : 0));
    if (next < 0 || next >= project.tables.length || next === idx) return idx;
    var tmp = project.tables[idx];
    project.tables[idx] = project.tables[next];
    project.tables[next] = tmp;
    return next;
  }

  function setTableLabel(project, idOrLabel, newLabel) {
    var table = findTable(project, idOrLabel);
    if (!table) return null;
    var usedLabels = {};
    project.tables.forEach(function (t) { if (t !== table) usedLabels[t.label] = true; });
    var label = uniqueLabel(normalizeLabel(newLabel, table.label), usedLabels);
    table.label = label;
    return table;
  }

  // ---------------------------------------------------------------------------
  // Packing
  // ---------------------------------------------------------------------------

  function packTable(table) {
    var errors = [];
    var warnings = [];
    var bytes = new Uint8Array(0);
    var meta = {};
    if (!table || typeof table !== 'object') {
      return { ok: false, bytes: bytes, errors: ['Invalid table object.'], warnings: warnings, meta: meta };
    }
    var type = table.type;
    try {
      if (type === 'string') {
        var encoded;
        if (table.encoding === 'ascii') encoded = encodeAscii(table.value != null ? table.value : '');
        else encoded = encodeUtf8(table.value != null ? table.value : '');
        var out = Array.prototype.slice.call(encoded);
        if (table.nullTerminate !== false) out.push(0);
        bytes = Uint8Array.from(out);
        meta.encoding = table.encoding === 'ascii' ? 'ascii' : 'utf8';
        meta.characters = Array.from(String(table.value != null ? table.value : '')).length;
      } else if (type === 'bytes') {
        var vals = Array.isArray(table.values) ? table.values : [];
        bytes = Uint8Array.from(vals.map(function (v) { return clamp(Math.round(Number(v) || 0), 0, 255); }));
        meta.count = bytes.length;
      } else if (type === 'u16') {
        var uvals = Array.isArray(table.values) ? table.values : [];
        var arr = [];
        for (var i = 0; i < uvals.length; i++) {
          var n = Number(uvals[i]);
          if (!Number.isFinite(n)) n = 0;
          var u = Math.round(n) & 0xFFFF;
          arr.push(u & 255, (u >> 8) & 255);
        }
        bytes = Uint8Array.from(arr);
        meta.count = uvals.length;
        meta.elementSize = 2;
      } else if (type === 'palette') {
        var colors = Array.isArray(table.colors) ? table.colors : [];
        var rgb = [];
        for (var ci = 0; ci < 16; ci++) {
          var c = hexColorToRgb(colors[ci]);
          rgb.push(c[0], c[1], c[2]);
        }
        bytes = Uint8Array.from(rgb);
        meta.count = 16;
        meta.colors = 16;
      } else if (type === 'vertices' || type === 'entities') {
        var fields = Array.isArray(table.fields) && table.fields.length ? table.fields : defaultFieldsFor(type);
        var rowSize = 0;
        for (var fi = 0; fi < fields.length; fi++) rowSize += fieldWidth(fields[fi].type);
        var rows = Array.isArray(table.rows) ? table.rows : [];
        var rec = [];
        for (var ri = 0; ri < rows.length; ri++) {
          var row = Array.isArray(rows[ri]) ? rows[ri] : [];
          for (var fj = 0; fj < fields.length; fj++) {
            var cell = row[fj];
            var num = Number(cell);
            if (!Number.isFinite(num)) num = 0;
            var encodedField = encodeFieldValue(fields[fj].type, num);
            for (var bi = 0; bi < encodedField.length; bi++) rec.push(encodedField[bi]);
          }
        }
        bytes = Uint8Array.from(rec);
        meta.rowSize = rowSize;
        meta.rowCount = rows.length;
        meta.fields = fields.map(function (f) { return { name: f.name, type: f.type, bytes: fieldWidth(f.type) }; });
        meta.columns = fields.length;
      } else if (type === 'lookup') {
        var elementType = normalizeFieldType(table.elementType || 'u16', 'u16');
        var lvals = Array.isArray(table.values) ? table.values : [];
        var larr = [];
        var ewidth = fieldWidth(elementType);
        for (var li = 0; li < lvals.length; li++) {
          var lv = Number(lvals[li]);
          if (!Number.isFinite(lv)) lv = 0;
          var enc = encodeFieldValue(elementType, lv);
          for (var lj = 0; lj < enc.length; lj++) larr.push(enc[lj]);
        }
        bytes = Uint8Array.from(larr);
        meta.elementType = elementType;
        meta.elementSize = ewidth;
        meta.count = lvals.length;
      } else if (type === 'raw') {
        bytes = parseHexBytes(table.hex != null ? table.hex : '');
        meta.count = bytes.length;
      } else {
        errors.push('Unknown table type "' + type + '".');
      }
    } catch (e) {
      errors.push(e && e.message ? e.message : String(e));
      bytes = new Uint8Array(0);
    }
    return { ok: errors.length === 0, bytes: bytes, errors: errors, warnings: warnings, meta: meta };
  }

  // ---------------------------------------------------------------------------
  // Layout planning
  // ---------------------------------------------------------------------------

  function requiredRamRows(endAddress) {
    return Math.min(2048, Math.max(128, Math.ceil(Math.max(0, endAddress) / 32)));
  }

  function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && bStart < aEnd;
  }

  function buildConstantsList(infos, summary) {
    var constants = [];
    function add(name, value, note, group) {
      constants.push({
        name: name,
        type: 'u16',
        value: Math.max(0, Math.round(Number(value) || 0)),
        note: note || '',
        group: group || 'layout',
      });
    }
    add('DATA_BASE', summary.dataBase, 'configured data base address', 'layout');
    add('DATA_END', summary.ramHasData ? summary.ramEnd : summary.dataBase, 'last used RAM byte (inclusive)', 'layout');
    add('DATA_BYTES', summary.ramUsedBytes, 'total packed RAM table bytes', 'layout');
    add('CODE_RESERVE', summary.codeReserve, 'end of reserved code region (exclusive)', 'layout');
    add('RAM_LIMIT', summary.ramLimit, 'configured RAM limit', 'layout');
    for (var i = 0; i < infos.length; i++) {
      var info = infos[i];
      var label = info.label;
      var group = label;
      if (info.placement === 'ram') {
        add(label + '_ADDR', info.address, 'RAM address of ' + label, group);
        add(label + '_SIZE', info.size, label + ' size in bytes', group);
        add(label + '_END', info.size > 0 ? info.address + info.size - 1 : info.address, label + ' last RAM byte (inclusive)', group);
        add(label + '_TYPE', info.typeCode, label + ' type code (' + info.type + ')', group);
      } else {
        add(label + '_ADDR', info.address, 'ROM offset of ' + label + ' in bank ' + info.romBank, group);
        add(label + '_SIZE', info.size, label + ' size in bytes', group);
        add(label + '_END', info.size > 0 ? info.address + info.size - 1 : info.address, label + ' last ROM offset (inclusive)', group);
        add(label + '_TYPE', info.typeCode, label + ' type code (' + info.type + ')', group);
        add(label + '_ROMBANK', info.romBank, label + ' ROM bank (0..255)', group);
      }
    }
    return constants;
  }

  function analyzeLoader(infos, constants) {
    var uniqueSet = {};
    var totalBytes = 0;
    var tableCount = 0;
    var ramTables = [];
    for (var i = 0; i < infos.length; i++) {
      var info = infos[i];
      if (info.placement !== 'ram' || info.size <= 0) continue;
      ramTables.push(info);
      tableCount++;
      totalBytes += info.size;
      for (var b = 0; b < info.bytes.length; b++) uniqueSet[info.bytes[b]] = true;
    }
    var uniqueBytes = Object.keys(uniqueSet).length;
    var varRegisters = constants.length * 2 + 3; // DP_PTR (u16) + DP_VAL (u8)
    var directAdvice = varRegisters + uniqueBytes;
    var compact = uniqueBytes > 140 || directAdvice > 235;
    var estimatedRegisters = varRegisters + (compact ? 20 : uniqueBytes);
    var estimatedCode = totalBytes > 0
      ? Math.ceil(totalBytes * (compact ? 15.5 : 8.1) + (compact ? 420 : 140) + tableCount * 24)
      : 0;
    return {
      compact: compact,
      uniqueBytes: uniqueBytes,
      tableCount: tableCount,
      totalBytes: totalBytes,
      varRegisters: varRegisters,
      estimatedRegisters: estimatedRegisters,
      estimatedCode: estimatedCode,
      ramTables: ramTables,
    };
  }

  function planLayout(project) {
    project = project && Array.isArray(project.tables) && project.layout ? project : normalizeProject(project);
    var cfg = layoutDefaults(project.layout);
    var dataBase = cfg.dataBase;
    var codeReserve = cfg.codeReserve;
    var defaultAlign = cfg.alignment;
    var ramLimit = cfg.ramLimit;
    var defaultRomBank = cfg.romBank;
    var defaultRomOffset = cfg.romOffset;

    var errors = [];
    var warnings = [];
    var infos = [];

    for (var ti = 0; ti < project.tables.length; ti++) {
      var table = project.tables[ti];
      var packed = packTable(table);
      var alignment = table.align != null ? table.align : defaultAlign;
      var info = {
        id: table.id,
        label: table.label,
        type: table.type,
        typeCode: TYPE_CODES[table.type] || 0,
        typeLabel: TABLE_TYPE_LABELS[table.type] || table.type,
        placement: table.placement === 'rom' ? 'rom' : 'ram',
        align: alignment,
        fixed: table.fixedAddress != null,
        fixedAddress: table.fixedAddress != null ? table.fixedAddress : null,
        size: packed.ok ? packed.bytes.length : 0,
        bytes: packed.bytes,
        packOk: packed.ok,
        packErrors: packed.errors.slice(),
        packWarnings: packed.warnings.slice(),
        note: table.note || '',
        meta: packed.meta || {},
        address: null,
        end: null,
        ramAddress: null,
        ramEnd: null,
        romBank: null,
        romOffset: null,
        romEnd: null,
        overlaps: [],
        codeOverlap: false,
      };
      if (!packed.ok) {
        for (var pe = 0; pe < packed.errors.length; pe++) {
          var msg = 'Table "' + info.label + '": ' + packed.errors[pe];
          info.packErrors[pe] = msg;
          errors.push(msg);
        }
      }
      if (packed.ok && info.size === 0) warnings.push('Table "' + info.label + '" is empty (0 bytes).');
      infos.push(info);
    }

    if (codeReserve > dataBase) {
      errors.push('Code reserve ends at ' + codeReserve + ' but data base starts at ' + dataBase +
        '; RAM addresses ' + dataBase + '..' + (codeReserve - 1) + ' overlap reserved code.');
    }

    // --- RAM placement -----------------------------------------------------
    var fixedRamIntervals = [];
    for (var r0 = 0; r0 < infos.length; r0++) {
      var ri0 = infos[r0];
      if (ri0.placement !== 'ram' || ri0.size <= 0 || ri0.fixedAddress == null) continue;
      var fs = ri0.fixedAddress;
      var fe = fs + ri0.size;
      if (fe > 65536) {
        errors.push('RAM table "' + ri0.label + '" fixed address ' + fs + ' + ' + ri0.size + ' bytes exceeds the 64 KB address space.');
      } else {
        fixedRamIntervals.push({ info: ri0, start: fs, end: fe });
      }
      if (fs < codeReserve) {
        ri0.codeOverlap = true;
        errors.push('RAM table "' + ri0.label + '" at fixed address ' + fs + ' overlaps the reserved code region (0..' + (codeReserve - 1) + ').');
      }
    }
    var ramCursor = dataBase;
    for (var ri = 0; ri < infos.length; ri++) {
      var info = infos[ri];
      if (info.placement !== 'ram') continue;
      var addr;
      if (info.size <= 0) {
        addr = info.fixedAddress != null ? info.fixedAddress : alignUp(ramCursor, info.align);
        info.address = addr;
        info.ramAddress = addr;
        info.end = addr;
        info.ramEnd = addr;
        continue;
      }
      if (info.fixedAddress != null) {
        addr = info.fixedAddress;
      } else {
        addr = alignUp(ramCursor, info.align);
        var moved = true;
        while (moved) {
          moved = false;
          for (var fi = 0; fi < fixedRamIntervals.length; fi++) {
            var fint = fixedRamIntervals[fi];
            if (intervalsOverlap(addr, addr + info.size, fint.start, fint.end)) {
              addr = alignUp(fint.end, info.align);
              moved = true;
            }
          }
        }
        ramCursor = addr + info.size;
        if (addr + info.size > 65536) {
          errors.push('RAM table "' + info.label + '" at ' + addr + ' + ' + info.size + ' bytes exceeds the 64 KB address space.');
        }
      }
      if (addr + info.size > 65536 && info.fixedAddress == null) {
        // already reported above
      } else if (addr + info.size > 65536) {
        // already reported in fixed interval pass
      }
      info.address = addr;
      info.ramAddress = addr;
      info.end = addr + info.size - 1;
      info.ramEnd = info.end;
    }

    // Pairwise RAM overlap check (fixed tables may overlap each other).
    for (var a = 0; a < infos.length; a++) {
      var ia = infos[a];
      if (ia.placement !== 'ram' || ia.size <= 0) continue;
      for (var b = a + 1; b < infos.length; b++) {
        var ib = infos[b];
        if (ib.placement !== 'ram' || ib.size <= 0) continue;
        if (intervalsOverlap(ia.ramAddress, ia.ramAddress + ia.size, ib.ramAddress, ib.ramAddress + ib.size)) {
          if (ia.overlaps.indexOf(ib.label) === -1) ia.overlaps.push(ib.label);
          if (ib.overlaps.indexOf(ia.label) === -1) ib.overlaps.push(ia.label);
          errors.push('RAM tables "' + ia.label + '" (' + ia.ramAddress + '..' + ia.ramEnd + ') and "' + ib.label +
            '" (' + ib.ramAddress + '..' + ib.ramEnd + ') overlap.');
        }
      }
    }

    // --- ROM placement -----------------------------------------------------
    var fixedRomIntervals = {}; // bank -> [{info,start,end}]
    for (var x0 = 0; x0 < infos.length; x0++) {
      var ix0 = infos[x0];
      if (ix0.placement !== 'rom') continue;
      var srcTable0 = project.tables[x0];
      var bank0 = srcTable0.romBank != null ? srcTable0.romBank : defaultRomBank;
      ix0.romBank = bank0;
      if (ix0.size <= 0) continue;
      if (srcTable0.romOffset != null) {
        var off0 = srcTable0.romOffset;
        ix0.romOffset = off0;
        if (off0 + ix0.size > 65536) {
          errors.push('ROM table "' + ix0.label + '" (bank ' + bank0 + ', offset ' + off0 + ', ' + ix0.size +
            ' bytes) exceeds the 64 KB bank boundary.');
        } else {
          if (!fixedRomIntervals[bank0]) fixedRomIntervals[bank0] = [];
          fixedRomIntervals[bank0].push({ info: ix0, start: off0, end: off0 + ix0.size });
        }
      }
    }
    var romCursors = {};
    function romCursorFor(bank) {
      if (romCursors[bank] == null) {
        romCursors[bank] = bank === defaultRomBank ? defaultRomOffset : 0;
      }
      return romCursors[bank];
    }
    for (var rx = 0; rx < infos.length; rx++) {
      var ri2 = infos[rx];
      if (ri2.placement !== 'rom') continue;
      var srcTable = project.tables[rx];
      var bank = srcTable.romBank != null ? srcTable.romBank : defaultRomBank;
      ri2.romBank = bank;
      var off;
      if (ri2.size <= 0) {
        off = srcTable.romOffset != null ? srcTable.romOffset : alignUp(romCursorFor(bank), ri2.align);
        ri2.romOffset = off;
        ri2.address = off;
        ri2.end = off;
        ri2.romEnd = off;
        continue;
      }
      if (srcTable.romOffset != null) {
        off = srcTable.romOffset;
      } else {
        off = alignUp(romCursorFor(bank), ri2.align);
        var fmoved = true;
        var fixedList = fixedRomIntervals[bank] || [];
        while (fmoved) {
          fmoved = false;
          for (var fri = 0; fri < fixedList.length; fri++) {
            var fr = fixedList[fri];
            if (intervalsOverlap(off, off + ri2.size, fr.start, fr.end)) {
              off = alignUp(fr.end, ri2.align);
              fmoved = true;
            }
          }
        }
        romCursors[bank] = off + ri2.size;
        if (off + ri2.size > 65536) {
          errors.push('ROM table "' + ri2.label + '" (bank ' + bank + ', offset ' + off + ', ' + ri2.size +
            ' bytes) exceeds the 64 KB bank boundary.');
        }
      }
      ri2.romOffset = off;
      ri2.address = off;
      ri2.end = off + ri2.size - 1;
      ri2.romEnd = ri2.end;
    }
    // Pairwise ROM overlap per bank.
    for (var ra = 0; ra < infos.length; ra++) {
      var ja = infos[ra];
      if (ja.placement !== 'rom' || ja.size <= 0) continue;
      for (var rb = ra + 1; rb < infos.length; rb++) {
        var jb = infos[rb];
        if (jb.placement !== 'rom' || jb.size <= 0) continue;
        if (ja.romBank !== jb.romBank) continue;
        if (intervalsOverlap(ja.romOffset, ja.romOffset + ja.size, jb.romOffset, jb.romOffset + jb.size)) {
          if (ja.overlaps.indexOf(jb.label) === -1) ja.overlaps.push(jb.label);
          if (jb.overlaps.indexOf(ja.label) === -1) jb.overlaps.push(ja.label);
          errors.push('ROM tables "' + ja.label + '" and "' + jb.label + '" overlap in bank ' + ja.romBank +
            ' (offsets ' + ja.romOffset + '..' + ja.romEnd + ' and ' + jb.romOffset + '..' + jb.romEnd + ').');
        }
      }
    }

    // --- Summary -----------------------------------------------------------
    var ramTables = infos.filter(function (info) { return info.placement === 'ram'; });
    var romTables = infos.filter(function (info) { return info.placement === 'rom'; });
    var nonEmptyRam = ramTables.filter(function (info) { return info.size > 0; });
    var nonEmptyRom = romTables.filter(function (info) { return info.size > 0; });
    var ramUsedBytes = 0;
    var ramDataStart = dataBase;
    var ramEndExclusive = dataBase;
    if (nonEmptyRam.length) {
      ramDataStart = Infinity;
      ramEndExclusive = 0;
      nonEmptyRam.forEach(function (info) {
        ramUsedBytes += info.size;
        if (info.ramAddress < ramDataStart) ramDataStart = info.ramAddress;
        if (info.ramAddress + info.size > ramEndExclusive) ramEndExclusive = info.ramAddress + info.size;
      });
    }
    var ramEnd = nonEmptyRam.length ? ramEndExclusive - 1 : dataBase;
    var ramFreeBytes = Math.max(0, 65536 - ramEndExclusive);
    var ramFreeToLimit = Math.max(0, ramLimit - ramEndExclusive);
    var ramSpanBytes = Math.max(0, ramEndExclusive - Math.min(dataBase, ramDataStart));
    var ramRows = requiredRamRows(nonEmptyRam.length ? ramEndExclusive : 0);

    if (nonEmptyRam.length && ramEndExclusive > 4096) {
      warnings.push('RAM data ends at byte ' + (ramEndExclusive - 1) + ' (' + ramEndExclusive + ' bytes used range), beyond the default 4 KB (4096-byte) boundary; ' +
        'the loader snippet emits ramh16(' + ramRows + 'u16).');
    }
    if (nonEmptyRam.length && ramLimit !== 4096 && ramEndExclusive > ramLimit) {
      warnings.push('RAM data ends at byte ' + (ramEndExclusive - 1) + ', beyond the configured RAM limit of ' + ramLimit + ' bytes.');
    }
    if (nonEmptyRam.length && ramEndExclusive > 65536) {
      errors.push('RAM data ends at byte ' + (ramEndExclusive - 1) + ', exceeding the 64 KB address space.');
    }

    var romBanksMap = {};
    var romUsedBytes = 0;
    nonEmptyRom.forEach(function (info) {
      romUsedBytes += info.size;
      if (!romBanksMap[info.romBank]) {
        romBanksMap[info.romBank] = { bank: info.romBank, start: info.romOffset, endExclusive: info.romOffset + info.size, usedBytes: 0, tables: [] };
      }
      var entry = romBanksMap[info.romBank];
      entry.usedBytes += info.size;
      if (info.romOffset < entry.start) entry.start = info.romOffset;
      if (info.romOffset + info.size > entry.endExclusive) entry.endExclusive = info.romOffset + info.size;
      entry.tables.push(info.label);
    });
    var romBanks = Object.keys(romBanksMap).map(function (k) { return Number(k); })
      .sort(function (x, y) { return x - y; })
      .map(function (bank) { return romBanksMap[bank]; });

    var summary = {
      dataBase: dataBase,
      codeReserve: codeReserve,
      alignment: defaultAlign,
      ramLimit: ramLimit,
      romBank: defaultRomBank,
      romOffset: defaultRomOffset,
      tableCount: infos.length,
      ramTableCount: ramTables.length,
      romTableCount: romTables.length,
      ramUsedBytes: ramUsedBytes,
      ramDataStart: ramDataStart,
      ramEndExclusive: ramEndExclusive,
      ramEnd: ramEnd,
      ramEndInclusive: ramEnd,
      ramFreeBytes: ramFreeBytes,
      ramFreeToLimit: ramFreeToLimit,
      ramSpanBytes: ramSpanBytes,
      ramHasData: nonEmptyRam.length > 0,
      ramRows: ramRows,
      ramLimitExceeded: nonEmptyRam.length > 0 && ramEndExclusive > ramLimit,
      romUsedBytes: romUsedBytes,
      romBankCount: romBanks.length,
      romBanks: romBanks,
    };

    var constants = buildConstantsList(infos, summary);
    var loader = analyzeLoader(infos, constants);
    summary.loaderEstimateBytes = loader.estimatedCode;
    summary.loaderCompact = loader.compact;
    summary.loaderUniqueBytes = loader.uniqueBytes;
    summary.constantsCount = constants.length;

    if (loader.estimatedCode > 0 && dataBase < loader.estimatedCode + 64) {
      var suggested = Math.ceil((loader.estimatedCode + 64) / 32) * 32;
      warnings.push('The repeated put16 loader compiles to roughly ' + loader.estimatedCode +
        ' bytes of code, so RAM data base ' + dataBase + ' would overlap/under-run the loader itself. ' +
        'Choose a RAM data base of at least ' + suggested + ', or use ROM payloads with romb/ipt16 instead.');
    }
    if (constants.length * 2 + 3 > 230) {
      warnings.push('The generated constants and loader variables reserve about ' + (constants.length * 2 + 3) +
        ' Bscript registers of the 256 available; reduce the number of tables or move constants to a separate source file.');
    }
    if (loader.varRegisters + (loader.compact ? 20 : loader.uniqueBytes) > 250) {
      warnings.push('The generated snippet may approach Bscript\'s 256-register limit; prefer ROM payloads (romb/ipt16) for large or many-table projects.');
    }

    var manifestTables = infos.map(function (info) {
      var tbl = {
        id: info.id,
        label: info.label,
        type: info.type,
        typeCode: info.typeCode,
        typeLabel: info.typeLabel,
        size: info.size,
        placement: info.placement,
        align: info.align,
        fixed: info.fixed,
        fixedAddress: info.fixedAddress,
        address: info.address,
        end: info.end,
        ramAddress: info.placement === 'ram' ? info.ramAddress : null,
        ramEnd: info.placement === 'ram' ? info.ramEnd : null,
        romBank: info.placement === 'rom' ? info.romBank : null,
        romOffset: info.placement === 'rom' ? info.romOffset : null,
        romEnd: info.placement === 'rom' ? info.romEnd : null,
        overlaps: info.overlaps.slice(),
        constants: {
          address: info.label + '_ADDR',
          size: info.label + '_SIZE',
          end: info.label + '_END',
          type: info.label + '_TYPE',
        },
      };
      if (info.type === 'vertices' || info.type === 'entities') {
        tbl.fields = clone(info.meta.fields || []);
        tbl.rowSize = info.meta.rowSize || 0;
        tbl.rowCount = info.meta.rowCount || 0;
        if (info.note) tbl.note = info.note;
      } else if (info.type === 'lookup') {
        tbl.elementType = info.meta.elementType || 'u16';
        tbl.elementSize = info.meta.elementSize || 2;
        tbl.count = info.meta.count || 0;
      } else if (info.type === 'string' || info.type === 'bytes' || info.type === 'u16' || info.type === 'raw') {
        tbl.count = info.meta.count != null ? info.meta.count : info.size;
        if (info.type === 'string') {
          tbl.encoding = info.meta.encoding;
          tbl.characters = info.meta.characters;
          tbl.count = info.size;
        }
      } else if (info.type === 'palette') {
        tbl.count = 16;
      }
      if (info.note) tbl.note = info.note;
      if (info.placement === 'rom') tbl.constants.romBank = info.label + '_ROMBANK';
      return tbl;
    });

    var manifest = {
      format: 'bspack-manifest',
      version: VERSION,
      title: project.title,
      generatedBy: 'Bssembler Data Packer & Manifest Studio',
      layout: summary,
      tables: manifestTables,
      constants: constants,
      warnings: warnings.slice(),
      errors: errors.slice(),
      notes: [
        'u16 values are little-endian (low byte first), matching Bssembler PUT16/IPT16/RET16.',
        'For RAM tables ADDR/END are RAM addresses; for ROM tables ADDR/END are offsets inside ROM bank.',
        'ROM payloads use BSROM 1 (BANK n len + 76-column base64) and load with romb(bank) + ipt16(offsetu16, destu16, lengthu16).',
        'RAM tables use repeated put16(DP_VAL, DP_PTR) + inc16(DP_PTR) loaders; nibble composition is used when byte values/constants are many.',
      ],
    };

    return {
      ok: errors.length === 0,
      title: project.title,
      errors: errors,
      warnings: warnings,
      tables: infos,
      summary: summary,
      constants: constants,
      loader: loader,
      manifest: manifest,
      project: project,
    };
  }

  // ---------------------------------------------------------------------------
  // Text generation: constants, snippet, manifest, BSROM
  // ---------------------------------------------------------------------------

  function isLayoutResult(value) {
    return !!(value && typeof value === 'object' && Array.isArray(value.tables) &&
      value.manifest && value.summary && !value.format);
  }

  function ensureLayout(projectOrLayout, maybeLayout) {
    if (maybeLayout) return maybeLayout;
    if (isLayoutResult(projectOrLayout)) return projectOrLayout;
    return planLayout(projectOrLayout);
  }

  function resolveManifest(manifestOrLayout) {
    if (!manifestOrLayout) return { format: 'bspack-manifest', version: VERSION, title: '', layout: {}, tables: [], constants: [], warnings: [], errors: [], notes: [] };
    if (manifestOrLayout.manifest && typeof manifestOrLayout.manifest === 'object') return manifestOrLayout.manifest;
    return manifestOrLayout;
  }

  function constantsFor(manifestOrLayout) {
    var m = resolveManifest(manifestOrLayout);
    if (Array.isArray(m.constants)) return m.constants;
    return [];
  }

  function constantLine(c) {
    var type = c.type || 'u16';
    var line = 'var ' + c.name + ':' + type + ' = ' + Math.max(0, Math.round(Number(c.value) || 0)) + (type === 'u16' ? 'u16' : '');
    if (c.note) line += ' ; ' + cleanComment(c.note);
    return line;
  }

  function constantsBodyLines(constants, options) {
    options = options || {};
    var lines = [];
    var lastGroup = null;
    for (var i = 0; i < constants.length; i++) {
      var c = constants[i];
      if (options.includeGroups && c.group && c.group !== lastGroup) {
        if (lines.length) lines.push('');
        lines.push('; --- ' + cleanComment(c.group) + ' ---');
        lastGroup = c.group;
      }
      lines.push(constantLine(c));
    }
    return lines;
  }

  function buildConstants(manifestOrLayout) {
    var m = resolveManifest(manifestOrLayout);
    var constants = constantsFor(m);
    var lines = [];
    lines.push('; ' + '='.repeat(64));
    lines.push('; Bssembler Data Packer constants - ' + cleanComment(m.title || 'data'));
    lines.push('; Generated by Bssembler Data Packer & Manifest Studio');
    var layout = m.layout || {};
    if (layout.dataBase != null) {
      lines.push('; RAM base ' + layout.dataBase + ' (0x' + hex(layout.dataBase) + ') | code reserve ' + (layout.codeReserve != null ? layout.codeReserve : '?') +
        ' | RAM end ' + (layout.ramEnd != null ? layout.ramEnd : '?') + ' | ' + (layout.ramUsedBytes != null ? layout.ramUsedBytes : 0) + ' bytes');
    }
    lines.push('; ' + '='.repeat(64));
    if (!constants.length) {
      lines.push('; No constants (project has no tables).');
    } else {
      var body = constantsBodyLines(constants, { includeGroups: true });
      for (var i = 0; i < body.length; i++) lines.push(body[i]);
    }
    return lines.join('\n') + '\n';
  }

  function buildManifestJson(manifestOrLayout) {
    var m = resolveManifest(manifestOrLayout);
    return JSON.stringify(m, null, 2) + '\n';
  }

  function buildManifestText(manifestOrLayout) {
    var m = resolveManifest(manifestOrLayout);
    var layout = m.layout || {};
    var lines = [];
    lines.push('Bssembler Data Packer Manifest');
    lines.push('==============================');
    lines.push('Title: ' + (m.title || ''));
    lines.push('Format: ' + (m.format || 'bspack-manifest') + ' v' + (m.version != null ? m.version : VERSION));
    lines.push('RAM: data base ' + layout.dataBase + ' (0x' + hex(layout.dataBase) + ') | code reserve ' +
      (layout.codeReserve || 0) + ' bytes | data start ' + layout.ramDataStart + ' | end ' + layout.ramEnd +
      ' | used ' + layout.ramUsedBytes + ' B | free ' + layout.ramFreeBytes + ' B | loader est ~' + (layout.loaderEstimateBytes || 0) + ' B');
    lines.push('ROM: default bank ' + layout.romBank + ' offset ' + layout.romOffset + ' | used ' + (layout.romUsedBytes || 0) +
      ' B across ' + (layout.romBankCount || 0) + ' bank' + ((layout.romBankCount || 0) === 1 ? '' : 's'));
    if (layout.romBanks && layout.romBanks.length) {
      layout.romBanks.forEach(function (b) {
        lines.push('  bank ' + b.bank + ': offsets ' + b.start + '..' + (b.endExclusive - 1) + ' (' + b.usedBytes + ' B) tables: ' + b.tables.join(', '));
      });
    }
    lines.push('');
    lines.push('Tables (' + (m.tables || []).length + '):');
    (m.tables || []).forEach(function (t, i) {
      var where = t.placement === 'ram'
        ? 'RAM ' + t.address + '..' + (t.size > 0 ? t.ramEnd : t.address) + ' (0x' + hex(t.address) + '..0x' + hex(t.size > 0 ? t.ramEnd : t.address) + ')'
        : 'ROM bank ' + t.romBank + ' offset ' + t.address + '..' + (t.size > 0 ? t.romEnd : t.address) + ' (0x' + hex(t.address) + '..0x' + hex(t.size > 0 ? t.romEnd : t.address) + ')';
      var extra = '';
      if (t.rowSize) extra = ' | ' + t.rowCount + ' rows x ' + t.rowSize + ' B';
      else if (t.count != null && t.type === 'lookup') extra = ' | ' + t.count + ' x ' + (t.elementType || 'u16');
      else if (t.type === 'palette') extra = ' | 16 RGB colors';
      else if (t.type === 'string') extra = ' | ' + t.encoding + (t.count != null ? ', ' + t.count + ' bytes' : '');
      lines.push('  [' + (i + 1) + '] ' + t.label + '  type=' + t.type + '  placement=' + t.placement +
        '  address=' + t.address + '  end=' + t.end + '  size=' + t.size + '  align=' + t.align + extra);
    });
    lines.push('');
    lines.push('Constants (' + (m.constants || []).length + '):');
    (m.constants || []).forEach(function (c) {
      lines.push('  ' + constantLine(c));
    });
    if (m.warnings && m.warnings.length) {
      lines.push('');
      lines.push('Warnings (' + m.warnings.length + '):');
      m.warnings.forEach(function (w) { lines.push('  - ' + w); });
    }
    if (m.errors && m.errors.length) {
      lines.push('');
      lines.push('Errors (' + m.errors.length + '):');
      m.errors.forEach(function (e) { lines.push('  - ' + e); });
    }
    if (m.notes && m.notes.length) {
      lines.push('');
      lines.push('Notes:');
      m.notes.forEach(function (n) { lines.push('  - ' + n); });
    }
    return lines.join('\n') + '\n';
  }

  function buildSnippet(projectOrLayout, maybeLayout) {
    var layout = ensureLayout(projectOrLayout, maybeLayout);
    var manifest = layout.manifest;
    var summary = layout.summary;
    var constants = layout.constants || [];
    var loader = layout.loader;
    var lines = [];
    lines.push('; ' + '='.repeat(64));
    lines.push('; Bssembler Data Packer snippet - ' + cleanComment(layout.title || manifest.title || 'data'));
    lines.push('; Generated by Bssembler Data Packer & Manifest Studio');
    lines.push('; RAM base ' + summary.dataBase + ' (0x' + hex(summary.dataBase) + ') .. ' + summary.ramEnd + ' (0x' + hex(summary.ramEnd) + ')' +
      ' | ' + summary.ramTableCount + ' RAM table' + (summary.ramTableCount === 1 ? '' : 's') + ', ' + summary.ramUsedBytes + ' bytes');
    if (summary.romBankCount) {
      lines.push('; ROM payload: ' + summary.romTableCount + ' table' + (summary.romTableCount === 1 ? '' : 's') + ', ' + summary.romUsedBytes + ' bytes in ' +
        summary.romBankCount + ' bank' + (summary.romBankCount === 1 ? '' : 's') + ' (see .bsrom export)');
    } else {
      lines.push('; ROM payload: none (no tables placed in ROM)');
    }
    lines.push('; ' + '='.repeat(64));

    if (summary.ramEndExclusive > 4096 && summary.ramHasData) {
      lines.push('ramh16(' + summary.ramRows + 'u16)');
    }
    lines.push('');
    lines.push('; --- generated constants (managed by Patch source) ---');
    var constLines = constantsBodyLines(constants, { includeGroups: true });
    for (var ci = 0; ci < constLines.length; ci++) lines.push(constLines[ci]);

    if (loader.totalBytes > 0) {
      lines.push('');
      lines.push('; --- RAM loader variables (shared by all tables) ---');
      var firstAddr = loader.ramTables[0].address;
      lines.push('var DP_PTR:u16 = ' + firstAddr + 'u16');
      lines.push('var DP_VAL = 0');
      if (loader.compact) {
        lines.push('; Bytes are composed from nibbles (uses only constants 0..16) to keep register pressure low.');
      }
      for (var ti = 0; ti < loader.ramTables.length; ti++) {
        var info = loader.ramTables[ti];
        var addr = info.address;
        var end = addr + info.size - 1;
        lines.push('');
        lines.push('; --- RAM table ' + info.label + ' (' + info.type + ', ' + info.size + ' B) -> ' + addr + '..' + end +
          ' (0x' + hex(addr) + '..0x' + hex(end) + ') ---');
        lines.push('DP_PTR = ' + addr + 'u16');
        for (var bi = 0; bi < info.bytes.length; bi++) {
          var byte = info.bytes[bi] & 255;
          if (!loader.compact) {
            lines.push('DP_VAL = ' + byte);
          } else {
            var hi = byte >> 4;
            var lo = byte & 15;
            if (hi === 0) {
              lines.push('DP_VAL = ' + lo);
            } else {
              lines.push('DP_VAL = ' + hi);
              lines.push('mlt(DP_VAL, 16, DP_VAL)');
              if (lo) lines.push('or(DP_VAL, ' + lo + ', DP_VAL)');
            }
          }
          lines.push('put16(DP_VAL, DP_PTR)');
          if (bi < info.bytes.length - 1) lines.push('inc16(DP_PTR)');
        }
      }
    } else {
      lines.push('');
      lines.push('; No RAM tables: nothing to load with put16 (use the .bsrom export).');
    }

    var romTables = layout.tables.filter(function (t) { return t.placement === 'rom'; });
    if (romTables.length) {
      lines.push('');
      lines.push('; --- ROM payload tables (copy from the .bsrom export) ---');
      romTables.forEach(function (info) {
        lines.push('; ' + info.label + ' (' + info.type + ', ' + info.size + ' B): bank ' + info.romBank +
          ', offset ' + info.romOffset + '..' + (info.size > 0 ? info.romOffset + info.size - 1 : info.romOffset) +
          ' (0x' + hex(info.romOffset) + '..0x' + hex(info.size > 0 ? info.romOffset + info.size - 1 : info.romOffset) + ')');
        if (info.size > 0) {
          lines.push(';   romb(' + info.romBank + ')');
          lines.push(';   ipt16(' + info.romOffset + 'u16, <ramDest>u16, ' + info.size + 'u16)');
        }
      });
    }
    return lines.join('\n') + '\n';
  }

  function trimmedLength(bytes) {
    var len = bytes.length;
    while (len > 0 && bytes[len - 1] === 0) len--;
    return len;
  }

  function encodeBsromBanks(banksInput, options) {
    options = options || {};
    var bankBuffers = {};
    function ensureBank(bank) {
      bank = asInt(bank, 0, 0, 255);
      if (!bankBuffers[bank]) bankBuffers[bank] = new Uint8Array(65536);
      return bankBuffers[bank];
    }
    if (banksInput instanceof Uint8Array) {
      var single = ensureBank(options.bank != null ? options.bank : 0);
      var sOff = asInt(options.offset, 0, 0, 65535);
      if (sOff + banksInput.length > 65536) throw new Error('ROM placement exceeds the 64 KB bank.');
      single.set(banksInput, sOff);
    } else if (Array.isArray(banksInput)) {
      banksInput.forEach(function (entry) {
        var bank = asInt(entry.bank, 0, 0, 255);
        var buf = ensureBank(bank);
        var bytes = entry.bytes instanceof Uint8Array ? entry.bytes : Uint8Array.from(entry.bytes || []);
        var off = asInt(entry.offset, 0, 0, 65535);
        if (off + bytes.length > 65536) {
          throw new Error('ROM placement (bank ' + bank + ', offset ' + off + ', ' + bytes.length + ' bytes) exceeds the 64 KB bank.');
        }
        buf.set(bytes, off);
      });
    } else if (banksInput && typeof banksInput === 'object') {
      Object.keys(banksInput).forEach(function (key) {
        var bank = asInt(key, 0, 0, 255);
        var bytes = banksInput[key];
        if (!(bytes instanceof Uint8Array)) bytes = Uint8Array.from(bytes || []);
        if (bytes.length > 65536) throw new Error('ROM bank ' + bank + ' exceeds 64 KB.');
        ensureBank(bank).set(bytes, 0);
      });
    }
    var lines = ['BSROM 1', '; Bssembler Data Packer & Manifest Studio - ' + cleanComment(options.comment || 'data payload')];
    var entries = [];
    var bankNumbers = Object.keys(bankBuffers).map(Number).sort(function (a, b) { return a - b; });
    bankNumbers.forEach(function (bank) {
      var buf = bankBuffers[bank];
      var len = trimmedLength(buf);
      if (len <= 0) return;
      lines.push('BANK ' + bank + ' ' + len);
      var sliced = buf.subarray(0, len);
      var b64 = bytesToBase64(sliced);
      for (var p = 0; p < b64.length; p += 76) lines.push(b64.slice(p, p + 76));
      entries.push({ bank: bank, length: len, bytes: sliced.slice(), rawLength: buf.length });
    });
    return { text: lines.join('\n') + '\n', banks: entries, bankCount: entries.length };
  }

  function encodeBsrom(bytes, options) {
    options = options || {};
    var bank = asInt(options.bank, 0, 0, 255);
    var offset = asInt(options.offset, 0, 0, 65535);
    if (!(bytes instanceof Uint8Array)) bytes = Uint8Array.from(bytes || []);
    if (offset + bytes.length > 65536) {
      throw new Error('ROM placement (bank ' + bank + ', offset ' + offset + ', ' + bytes.length + ' bytes) exceeds the 64 KB bank.');
    }
    var result = encodeBsromBanks([{ bank: bank, offset: offset, bytes: bytes }], { comment: options.comment });
    return result.text;
  }

  function parseBsrom(text) {
    var cleaned = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    var lines = cleaned.split(/\r?\n/);
    var headerIndex = -1;
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();
      if (t !== '' && t.charAt(0) !== ';') { headerIndex = i; break; }
    }
    if (headerIndex === -1) throw new Error('Empty ROM file');
    var first = lines[headerIndex].trim();
    if (!/^BSROM\s+1$/i.test(first)) throw new Error('Not a BSROM 1 text file');
    var warnings = [];
    var bankEntries = {};
    var sections = [];
    var current = null;
    var parts = [];
    function flush() {
      if (!current) return;
      var joined = parts.join('');
      var decoded;
      try {
        decoded = base64ToBytes(joined);
      } catch (e) {
        throw new Error('Invalid base64 in bank ' + current.bank + ': ' + e.message);
      }
      if (decoded.length < current.length) {
        warnings.push('Bank ' + current.bank + ' declares ' + current.length + ' bytes but decodes to ' + decoded.length + '; missing bytes are zero.');
      } else if (decoded.length > current.length) {
        warnings.push('Bank ' + current.bank + ' declares ' + current.length + ' bytes but decodes to ' + decoded.length + '; extra bytes ignored.');
      }
      var out = new Uint8Array(current.length);
      out.set(decoded.subarray(0, Math.min(decoded.length, current.length)));
      if (bankEntries[current.bank]) warnings.push('Bank ' + current.bank + ' appears more than once; later section overwrote earlier bytes.');
      bankEntries[current.bank] = { bank: current.bank, length: current.length, bytes: out };
      sections.push({ bank: current.bank, declaredLength: current.length, decodedBytes: decoded.length });
      current = null;
      parts = [];
    }
    for (var li = headerIndex + 1; li < lines.length; li++) {
      var trimmed = lines[li].trim();
      if (!trimmed || trimmed.charAt(0) === ';') continue;
      if (/^BANK\b/i.test(trimmed)) {
        var m = /^BANK\s+(\d+)\s+(\d+)$/i.exec(trimmed);
        if (!m) throw new Error('Malformed BANK header on line ' + (li + 1));
        flush();
        var bank = Number(m[1]);
        var len = Number(m[2]);
        if (!Number.isInteger(bank) || bank < 0 || bank > 255) throw new Error('Invalid bank number ' + m[1] + ' on line ' + (li + 1));
        if (!Number.isInteger(len) || len < 0 || len > 65536) throw new Error('Invalid bank length ' + m[2] + ' on line ' + (li + 1));
        current = { bank: bank, length: len };
        parts = [];
      } else {
        if (!current) throw new Error('Unexpected data outside BANK section on line ' + (li + 1));
        parts.push(trimmed);
      }
    }
    flush();
    return {
      ok: true,
      banks: bankEntries,
      bankCount: Object.keys(bankEntries).length,
      sections: sections,
      warnings: warnings,
    };
  }

  function buildRomImage(projectOrLayout, maybeLayout) {
    var layout = ensureLayout(projectOrLayout, maybeLayout);
    var bankBuffers = {};
    var entries = [];
    layout.tables.forEach(function (info) {
      if (info.placement !== 'rom' || info.size <= 0) return;
      if (!bankBuffers[info.romBank]) bankBuffers[info.romBank] = new Uint8Array(65536);
      bankBuffers[info.romBank].set(info.bytes, info.romOffset);
      entries.push({
        label: info.label,
        type: info.type,
        size: info.size,
        bank: info.romBank,
        offset: info.romOffset,
        end: info.romOffset + info.size - 1,
      });
    });
    var encoded = encodeBsromBanks(bankBuffers, { comment: layout.title || layout.manifest.title || 'data payload' });
    return {
      text: encoded.text,
      banks: encoded.banks,
      bankCount: encoded.bankCount,
      totalUsedBytes: entries.reduce(function (n, e) { return n + e.size; }, 0),
      entries: entries,
    };
  }

  function buildBinary(projectOrLayout, maybeLayout) {
    var layout = ensureLayout(projectOrLayout, maybeLayout);
    var ramTables = layout.tables.filter(function (info) { return info.placement === 'ram' && info.size > 0; });
    if (ramTables.length) {
      var min = Infinity;
      var max = 0;
      ramTables.forEach(function (info) {
        min = Math.min(min, info.ramAddress);
        max = Math.max(max, info.ramAddress + info.size);
      });
      var buf = new Uint8Array(max - min);
      ramTables.forEach(function (info) { buf.set(info.bytes, info.ramAddress - min); });
      return { bytes: buf, kind: 'ram', baseAddress: min, spanBytes: buf.length, baseBank: null };
    }
    var romTables = layout.tables.filter(function (info) { return info.placement === 'rom' && info.size > 0; });
    if (romTables.length) {
      var bank = Math.min.apply(null, romTables.map(function (info) { return info.romBank; }));
      var bankTables = romTables.filter(function (info) { return info.romBank === bank; });
      var end = Math.max.apply(null, bankTables.map(function (info) { return info.romOffset + info.size; }));
      var rbuf = new Uint8Array(end);
      bankTables.forEach(function (info) { rbuf.set(info.bytes, info.romOffset); });
      return { bytes: rbuf, kind: 'rom', baseAddress: 0, spanBytes: rbuf.length, baseBank: bank };
    }
    return { bytes: new Uint8Array(0), kind: 'none', baseAddress: 0, spanBytes: 0, baseBank: null };
  }

  function buildExport(project, options) {
    options = options || {};
    var proj = normalizeProject(project);
    var layout = planLayout(proj);
    if (!layout.ok) {
      return {
        ok: false,
        error: layout.errors.join(' | '),
        errors: layout.errors.slice(),
        warnings: layout.warnings.slice(),
        layout: layout,
        manifest: layout.manifest,
      };
    }
    var snippet = buildSnippet(proj, layout);
    var constants = buildConstants(layout.manifest);
    var manifestJson = buildManifestJson(layout.manifest);
    var manifestText = buildManifestText(layout.manifest);
    var romImage = buildRomImage(proj, layout);
    var binInfo = buildBinary(proj, layout);
    var baseSlug = slugify(proj.title, 'data');
    var summary = Object.assign({}, layout.summary, {
      dataBytes: layout.tables.reduce(function (n, info) { return n + info.size; }, 0),
      constantsCount: layout.constants.length,
      snippetBytes: snippet.length,
      romTextBytes: romImage.text.length,
      binaryBytes: binInfo.bytes.length,
      binaryBase: binInfo.baseAddress,
      binaryKind: binInfo.kind,
      binaryBank: binInfo.baseBank,
    });
    return {
      ok: true,
      kind: 'data-pack',
      title: 'Data Packer export',
      text: snippet,
      snippet: snippet,
      constants: constants,
      manifestJson: manifestJson,
      manifestText: manifestText,
      romText: romImage.text,
      romImage: romImage,
      binary: binInfo.bytes,
      binaryInfo: binInfo,
      manifest: layout.manifest,
      layout: layout,
      warnings: layout.warnings.slice(),
      errors: [],
      summary: summary,
      filename: baseSlug + '.bs',
      constantsFilename: baseSlug + '-constants.bs',
      romFilename: baseSlug + '.bsrom',
      binaryFilename: baseSlug + '.bin',
      manifestJsonFilename: baseSlug + '.manifest.json',
      manifestTextFilename: baseSlug + '.manifest.txt',
      patchedFilename: baseSlug + '-patched.bs',
    };
  }

  function exportProject(project, options) {
    return buildExport(project, options);
  }

  // ---------------------------------------------------------------------------
  // Source patching
  // ---------------------------------------------------------------------------

  function deriveConstantsFromManifest(manifest) {
    if (Array.isArray(manifest.constants) && manifest.constants.length) return manifest.constants;
    var list = [];
    var layout = manifest.layout || {};
    function add(name, value, note, group) {
      list.push({ name: name, type: 'u16', value: Math.max(0, Math.round(Number(value) || 0)), note: note || '', group: group || 'layout' });
    }
    if (layout.dataBase != null) {
      add('DATA_BASE', layout.dataBase, '', 'layout');
      add('DATA_END', layout.ramEnd != null ? layout.ramEnd : layout.dataBase, '', 'layout');
      add('DATA_BYTES', layout.ramUsedBytes || 0, '', 'layout');
      add('CODE_RESERVE', layout.codeReserve || 0, '', 'layout');
      add('RAM_LIMIT', layout.ramLimit != null ? layout.ramLimit : DEFAULT_RAM_LIMIT, '', 'layout');
    }
    (manifest.tables || []).forEach(function (t) {
      add(t.label + '_ADDR', t.address != null ? t.address : 0, '', t.label);
      add(t.label + '_SIZE', t.size || 0, '', t.label);
      add(t.label + '_END', t.end != null ? t.end : 0, '', t.label);
      add(t.label + '_TYPE', t.typeCode != null ? t.typeCode : TYPE_CODES[t.type] || 0, '', t.label);
      if (t.placement === 'rom' && t.romBank != null) add(t.label + '_ROMBANK', t.romBank, '', t.label);
    });
    return list;
  }

  function patchSourceConstants(source, manifestOrLayout, options) {
    options = options || {};
    var m = resolveManifest(manifestOrLayout);
    var constants = deriveConstantsFromManifest(m);
    var constMap = {};
    var constOrder = [];
    constants.forEach(function (c) {
      constMap[c.name] = c;
      constOrder.push(c);
    });
    var src = String(source == null ? '' : source);
    var newline = src.indexOf('\r\n') !== -1 ? '\r\n' : '\n';
    var norm = src.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var hadTrailing = norm.endsWith('\n');
    var lines = norm === '' ? [] : norm.split('\n');
    if (hadTrailing) lines.pop();

    var startMarker = options.startMarker || CONST_START_MARKER;
    var endMarker = options.endMarker || CONST_END_MARKER;
    var warnings = [];
    var startIdx = -1;
    var endIdx = -1;
    for (var i = 0; i < lines.length; i++) {
      var trimmed = lines[i].trim();
      if (trimmed.toUpperCase() === startMarker.trim().toUpperCase()) { startIdx = i; break; }
    }
    if (startIdx !== -1) {
      for (var j = startIdx + 1; j < lines.length; j++) {
        if (lines[j].trim().toUpperCase() === endMarker.trim().toUpperCase()) { endIdx = j; break; }
      }
      if (endIdx === -1) {
        warnings.push('Start marker found without a matching end marker; marked block was not replaced.');
        startIdx = -1;
      }
    } else {
      for (var k = 0; k < lines.length; k++) {
        if (lines[k].trim().toUpperCase() === endMarker.trim().toUpperCase()) {
          warnings.push('End marker found without a matching start marker; marked block was not replaced.');
          break;
        }
      }
    }

    var updated = [];
    var unchanged = [];
    var added = [];
    var missing = [];
    var foundNames = {};
    var changes = [];
    var blockReplaced = false;
    var blockChanged = false;
    var newBlockLines = [];
    var indentMatch = '';
    if (startIdx !== -1) {
      var indentM = /^(\s*)/.exec(lines[startIdx]);
      indentMatch = indentM ? indentM[1] : '';
      var body = constantsBodyLines(constants, { includeGroups: true });
      newBlockLines = body.map(function (l) { return l ? indentMatch + l : l; });
      var oldBlock = lines.slice(startIdx + 1, endIdx);
      blockReplaced = true;
      blockChanged = oldBlock.join('\n') !== newBlockLines.join('\n');
    }

    var constRe = /^(\s*var\s+)([A-Za-z_][A-Za-z0-9_]*)(\s*:\s*u16\b)?(\s*=\s*)([+-]?0x[0-9A-Fa-f]+|[+-]?\d+)(\s*u16\b)?(.*)$/i;
    var outLines = [];
    var li = 0;
    while (li < lines.length) {
      if (blockReplaced && li === startIdx) {
        outLines.push(lines[li]);
        for (var nb = 0; nb < newBlockLines.length; nb++) outLines.push(newBlockLines[nb]);
        li = endIdx;
        continue;
      }
      if (blockReplaced && li > startIdx && li < endIdx) { li++; continue; }
      var line = lines[li];
      var mline = constRe.exec(line);
      if (mline) {
        var name = mline[2];
        var c = constMap[name];
        if (c) {
          var oldNum = parseNumber(mline[5], NaN);
          var newNum = Math.max(0, Math.round(Number(c.value) || 0));
          foundNames[name] = true;
          if (oldNum !== newNum) {
            var newLine = mline[1] + name + (mline[3] || '') + mline[4] + newNum + (mline[6] || '') + mline[7];
            outLines.push(newLine);
            var change = {
              name: name,
              oldValue: oldNum,
              newValue: newNum,
              line: li + 1,
              oldLine: line,
              newLine: newLine,
              kind: 'updated',
            };
            updated.push(change);
            changes.push(change);
          } else {
            outLines.push(line);
            unchanged.push(name);
          }
          li++;
          continue;
        }
      }
      outLines.push(line);
      li++;
    }
    if (blockReplaced) {
      constants.forEach(function (c) { foundNames[c.name] = true; });
      if (blockChanged) {
        changes.push({ kind: 'block', oldLine: lines.slice(startIdx + 1, endIdx).join('\n'), newLine: newBlockLines.join('\n') });
      }
    }

    // Missing constants are those not present anywhere in the source.
    var missingList = constOrder.filter(function (c) { return !foundNames[c.name]; }).map(function (c) { return c.name; });

    if (options.appendMissing !== false && missingList.length) {
      // Always append missing constants unless appendMissing is explicitly false.
      if (outLines.length && outLines[outLines.length - 1].trim() !== '') outLines.push('');
      outLines.push('; --- Bssembler Data Packer constants (appended by Patch source) ---');
      for (var mi = 0; mi < constOrder.length; mi++) {
        var mc = constOrder[mi];
        if (foundNames[mc.name]) continue;
        var lineText = constantLine(mc);
        outLines.push(lineText);
        foundNames[mc.name] = true;
        var addedChange = {
          name: mc.name,
          oldValue: null,
          newValue: Math.max(0, Math.round(Number(mc.value) || 0)),
          line: outLines.length,
          oldLine: '',
          newLine: lineText,
          kind: 'added',
        };
        added.push(addedChange);
        changes.push(addedChange);
      }
      missingList = constOrder.filter(function (c) { return !foundNames[c.name]; }).map(function (c) { return c.name; });
    }
    missing = missingList;
    if (missing.length) {
      warnings.push(missing.length + ' managed constant' + (missing.length === 1 ? ' is' : 's are') +
        ' not present in the source: ' + missing.slice(0, 8).join(', ') + (missing.length > 8 ? ', ...' : '') +
        '. Enable "Append missing constants" to add them.');
    }

    var changed = updated.length > 0 || added.length > 0 || (blockReplaced && blockChanged);
    var output = outLines.join('\n');
    if ((hadTrailing || added.length > 0) && outLines.length) output += '\n';
    if (newline !== '\n') output = output.replace(/\n/g, newline);

    var summaryParts = [];
    if (blockReplaced) summaryParts.push(blockChanged ? 'marked constants block updated' : 'marked constants block already current');
    if (updated.length) summaryParts.push('updated ' + updated.length + ' constant' + (updated.length === 1 ? '' : 's'));
    if (added.length) summaryParts.push('appended ' + added.length + ' missing constant' + (added.length === 1 ? '' : 's'));
    if (unchanged.length) summaryParts.push(unchanged.length + ' already current');
    if (!summaryParts.length) summaryParts.push('no managed constants found');

    return {
      ok: true,
      text: output,
      changed: changed,
      updated: updated,
      added: added,
      unchanged: unchanged,
      missing: missing,
      changes: changes,
      blockReplaced: blockReplaced,
      blockChanged: blockChanged,
      warnings: warnings,
      summary: summaryParts.join('; ') + '.',
    };
  }

  // ---------------------------------------------------------------------------
  // Demo project
  // ---------------------------------------------------------------------------

  function createDemoProject() {
    var raw = {
      format: FORMAT,
      version: VERSION,
      title: 'Data Packer Demo',
      layout: {
        dataBase: 3200,
        codeReserve: 3200,
        alignment: 1,
        ramLimit: 4096,
        romBank: 1,
        romOffset: 0,
      },
      tables: [
        {
          id: 't_title',
          label: 'TITLE_STR',
          type: 'string',
          placement: 'ram',
          align: 2,
          value: 'BSSEMBLER DATA PACKER',
          encoding: 'utf8',
          nullTerminate: true,
          note: 'Title text (UTF-8, null-terminated)',
        },
        {
          id: 't_hint',
          label: 'HINT_STR',
          type: 'string',
          placement: 'ram',
          align: 1,
          value: 'WASD move  Z fire',
          encoding: 'ascii',
          nullTerminate: true,
          note: 'ASCII hint line',
        },
        {
          id: 't_scores',
          label: 'SCORE_TABLE',
          type: 'u16',
          placement: 'ram',
          align: 2,
          values: [0, 100, 250, 500, 1000, 2000, 4000, 8000],
          note: 'u16 little-endian score thresholds',
        },
        {
          id: 't_palette',
          label: 'UI_PALETTE',
          type: 'palette',
          placement: 'rom',
          align: 16,
          romBank: 1,
          romOffset: 0,
          colors: [
            '#0b1020', '#1b2a41', '#324a5f', '#4f6d8a',
            '#7fa7c9', '#b8d8ef', '#ffffff', '#ffe08a',
            '#ffb347', '#ff7b5a', '#d63d5a', '#8f2d56',
            '#5a4fcf', '#3f8efc', '#3ddc97', '#b8f2d0',
          ],
          note: '16-color RGB UI palette, stored in ROM bank 1',
        },
        {
          id: 't_quad',
          label: 'QUAD_VERTS',
          type: 'vertices',
          placement: 'ram',
          align: 2,
          fields: [
            { name: 'x', type: 'i16' },
            { name: 'y', type: 'i16' },
            { name: 'z', type: 'i16' },
            { name: 'u', type: 'q8.8' },
            { name: 'v', type: 'q8.8' },
          ],
          rows: [
            [-64, -32, 0, 0, 0],
            [64, -32, 0, 255.996, 0],
            [64, 32, 24, 255.996, 255.996],
            [-64, 32, 24, 0, 255.996],
          ],
          note: 'Textured quad: signed i16 positions and Q8.8 UVs',
        },
        {
          id: 't_entities',
          label: 'ENEMY_TABLE',
          type: 'entities',
          placement: 'rom',
          align: 2,
          fields: clone(DEFAULT_ENTITY_FIELDS),
          rows: [
            [1, 512, 300, 0, 10],
            [1, 640, 320, 1, 11],
            [2, 768, 304, 0, 12],
            [4, 900, 288, 2, 20],
            [4, 1020, 336, 3, 21],
            [5, 420, 352, 0, 30],
          ],
          note: 'Entity records (8 bytes each) in ROM bank 1',
        },
        {
          id: 't_lookup',
          label: 'LEVEL_LUT',
          type: 'lookup',
          placement: 'rom',
          align: 2,
          elementType: 'u16',
          values: [0, 128, 384, 640, 1024, 1536, 2048, 2560, 3072, 3584, 3900, 4096],
          note: 'u16 little-endian lookup offsets in ROM bank 1',
        },
        {
          id: 't_raw',
          label: 'BOOT_BYTES',
          type: 'raw',
          placement: 'ram',
          align: 4,
          hex: 'DE AD BE EF 01 02 03 04',
          note: 'Raw bytes',
        },
        {
          id: 't_fixed',
          label: 'SAVE_HEADER',
          type: 'bytes',
          placement: 'ram',
          align: 4,
          fixedAddress: 3456,
          values: [0x42, 0x53, 0x50, 0x4B, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          note: 'Fixed-address save header (BSPK)',
        },
      ],
    };
    return normalizeProject(raw);
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  var api = {
    FORMAT: FORMAT,
    VERSION: VERSION,
    TABLE_TYPES: TABLE_TYPES,
    TABLE_TYPE_LABELS: TABLE_TYPE_LABELS,
    TABLE_TYPE_SHORT: TABLE_TYPE_SHORT,
    TYPE_CODES: TYPE_CODES,
    FIELD_TYPES: FIELD_TYPES,
    FIELD_TYPE_LABELS: FIELD_TYPE_LABELS,
    ALIGNMENTS: ALIGNMENTS,
    BUILTIN_PALETTE: BUILTIN_PALETTE,
    DEFAULT_DATA_BASE: DEFAULT_DATA_BASE,
    DEFAULT_RAM_LIMIT: DEFAULT_RAM_LIMIT,
    DEFAULT_ROM_BANK: DEFAULT_ROM_BANK,
    DEFAULT_ROM_OFFSET: DEFAULT_ROM_OFFSET,
    CONST_START_MARKER: CONST_START_MARKER,
    CONST_END_MARKER: CONST_END_MARKER,
    clamp: clamp,
    asInt: asInt,
    cleanText: cleanText,
    cleanComment: cleanComment,
    slugify: slugify,
    hex: hex,
    pad: pad,
    clone: clone,
    cleanId: cleanId,
    uniqueId: uniqueId,
    uniqueLabel: uniqueLabel,
    normalizeLabel: normalizeLabel,
    normalizeAlign: normalizeAlign,
    alignUp: alignUp,
    parseNumber: parseNumber,
    parseNumberList: parseNumberList,
    parseHexBytes: parseHexBytes,
    bytesToHex: bytesToHex,
    encodeUtf8: encodeUtf8,
    encodeAscii: encodeAscii,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    normalizeHexColor: normalizeHexColor,
    hexColorToRgb: hexColorToRgb,
    normalizeFieldType: normalizeFieldType,
    encodeFieldValue: encodeFieldValue,
    decodeFieldValue: decodeFieldValue,
    fieldWidth: fieldWidth,
    normalizeProject: normalizeProject,
    createProject: createProject,
    createDemoProject: createDemoProject,
    layoutDefaults: layoutDefaults,
    findTable: findTable,
    tableIndex: tableIndex,
    newTable: newTable,
    addTable: addTable,
    duplicateTable: duplicateTable,
    deleteTable: deleteTable,
    moveTable: moveTable,
    setTableLabel: setTableLabel,
    packTable: packTable,
    planLayout: planLayout,
    requiredRamRows: requiredRamRows,
    buildConstants: buildConstants,
    buildManifestJson: buildManifestJson,
    buildManifestText: buildManifestText,
    constantLine: constantLine,
    buildSnippet: buildSnippet,
    encodeBsrom: encodeBsrom,
    encodeBsromBanks: encodeBsromBanks,
    parseBsrom: parseBsrom,
    buildRomImage: buildRomImage,
    buildBinary: buildBinary,
    buildExport: buildExport,
    exportProject: exportProject,
    deriveConstantsFromManifest: deriveConstantsFromManifest,
    patchSourceConstants: patchSourceConstants,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BssDataCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
