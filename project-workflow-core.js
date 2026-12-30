/* Bssembler project-workflow core.
 * Pure helpers used by project-workflow.js (browser) and project-workflow-test.js (Node).
 * No external dependencies and no browser-only APIs required.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.BssProjectCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FORMAT = 'bsproj';
  var VERSION = 1;
  var RECENT_KEY = 'bsRecentFiles.v1';
  var MAX_RECENT = 12;
  var MAX_RECENT_BYTES = 650000;
  var DEFAULT_PALETTE = [
    '#000000', '#626262', '#898989', '#ADADAD',
    '#FFFFFF', '#9F4E44', '#CB7E75', '#6D5412',
    '#A1683C', '#C9D487', '#9AE29B', '#5CAB5E',
    '#6ABFC6', '#887ECB', '#50459B', '#A057A3',
  ];

  function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function cleanText(value, max) {
    var text = String(value == null ? '' : value).replace(/\u0000/g, '');
    if (max && text.length > max) text = text.slice(0, max);
    return text;
  }

  function cleanName(value, fallback) {
    var text = cleanText(value || fallback || 'untitled').trim().replace(/[\\/:*?"<>|]+/g, '_');
    if (!text) text = fallback || 'untitled';
    if (text.length > 140) text = text.slice(0, 140);
    return text;
  }

  function slugify(value) {
    var text = cleanText(value || 'project').trim().toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return text || 'project';
  }

  function basename(name) {
    return cleanText(name || '').replace(/\\/g, '/').split('/').pop() || 'file';
  }

  function normalizeHexColor(value, fallback) {
    var text = cleanText(value).trim();
    if (/^#[0-9a-f]{6}$/i.test(text)) return text.toUpperCase();
    if (/^#[0-9a-f]{3}$/i.test(text)) {
      return ('#' + text[1] + text[1] + text[2] + text[2] + text[3] + text[3]).toUpperCase();
    }
    return fallback || '#000000';
  }

  function normalizePalette(palette) {
    var out = [];
    var list = Array.isArray(palette) ? palette : [];
    for (var i = 0; i < 16; i++) {
      out.push(normalizeHexColor(list[i], DEFAULT_PALETTE[i]));
    }
    return out;
  }

  function utf8Encode(text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(text));
    var escaped = unescape(encodeURIComponent(String(text)));
    var out = new Uint8Array(escaped.length);
    for (var i = 0; i < escaped.length; i++) out[i] = escaped.charCodeAt(i);
    return out;
  }

  function utf8Decode(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(bytes);
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return decodeURIComponent(escape(binary));
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    var binary = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + 0x8000)));
    }
    return btoa(binary);
  }

  function base64ToBytes(text) {
    var raw = String(text || '').replace(/\s+/g, '');
    if (typeof Buffer !== 'undefined') {
      var buf = Buffer.from(raw, 'base64');
      return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    }
    var binary = atob(raw);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function base64UrlEncode(bytes) {
    return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlDecode(text) {
    var raw = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
    while (raw.length % 4) raw += '=';
    return base64ToBytes(raw);
  }

  // ---------------------------------------------------------------------------
  // LZ77-style byte compression for shareable links.
  // Stream: 4-byte original length (LE), then blocks of a flag byte and up to
  // 8 tokens. Flag bit 1 = back-reference (12-bit offset, 4-bit length-3),
  // flag bit 0 = literal byte.
  // ---------------------------------------------------------------------------
  function lzCompressBytes(input) {
    var src = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    var n = src.length;
    var body = [];
    body.push(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255);
    if (!n) return new Uint8Array(body);
    var HEAD_SIZE = 1 << 16;
    var head = new Int32Array(HEAD_SIZE);
    head.fill(-1);
    var prev = new Int32Array(n);
    prev.fill(-1);
    var hash = function (pos) {
      return ((src[pos] << 8) ^ (src[pos + 1] << 4) ^ src[pos + 2]) & (HEAD_SIZE - 1);
    };
    var insert = function (pos) {
      if (pos + 2 >= n) return;
      var h = hash(pos);
      prev[pos] = head[h];
      head[h] = pos;
    };
    var pos = 0;
    var flagPos = -1;
    var flag = 0;
    var tokensInBlock = 0;
    var emitFlag = function () {
      body[flagPos] = flag;
      flag = 0;
      tokensInBlock = 0;
    };
    var nextBlock = function () {
      flagPos = body.length;
      body.push(0);
      flag = 0;
      tokensInBlock = 0;
    };
    nextBlock();
    while (pos < n) {
      var bestLen = 0;
      var bestOff = 0;
      if (pos + 2 < n) {
        var h = hash(pos);
        var cand = head[h];
        var chain = 0;
        while (cand >= 0 && chain < 32) {
          var off = pos - cand;
          if (off > 4096) break;
          if (src[cand] === src[pos] && src[cand + 1] === src[pos + 1] && src[cand + 2] === src[pos + 2]) {
            var len = 3;
            var maxLen = Math.min(18, n - pos);
            while (len < maxLen && src[cand + len] === src[pos + len]) len++;
            if (len > bestLen) {
              bestLen = len;
              bestOff = off;
              if (len === maxLen) break;
            }
          }
          cand = prev[cand];
          chain++;
        }
      }
      if (tokensInBlock === 8) {
        emitFlag();
        nextBlock();
      }
      if (bestLen >= 3) {
        flag |= 1 << tokensInBlock;
        tokensInBlock++;
        var offCode = bestOff - 1;
        body.push((offCode >> 4) & 255, ((offCode & 15) << 4) | (bestLen - 3));
        for (var k = 0; k < bestLen; k++) insert(pos + k);
        pos += bestLen;
      } else {
        tokensInBlock++;
        body.push(src[pos]);
        insert(pos);
        pos++;
      }
    }
    if (tokensInBlock > 0) emitFlag();
    return new Uint8Array(body);
  }

  function lzDecompressBytes(input) {
    var src = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    if (src.length < 4) throw new Error('Compressed data is too short');
    var n = (src[0] | (src[1] << 8) | (src[2] << 16) | (src[3] << 24)) >>> 0;
    var out = new Uint8Array(n);
    var ip = 4;
    var op = 0;
    while (op < n) {
      if (ip >= src.length) throw new Error('Truncated compressed stream');
      var flagByte = src[ip++];
      for (var bit = 0; bit < 8 && op < n; bit++) {
        if (flagByte & (1 << bit)) {
          if (ip + 1 >= src.length) throw new Error('Truncated back-reference');
          var b0 = src[ip++];
          var b1 = src[ip++];
          var off = (((b0 << 4) | (b1 >> 4)) & 4095) + 1;
          var len = (b1 & 15) + 3;
          if (off > op) throw new Error('Invalid back-reference offset');
          for (var k = 0; k < len && op < n; k++) out[op] = out[op - off], op++;
        } else {
          if (ip >= src.length) throw new Error('Truncated literal');
          out[op++] = src[ip++];
        }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Project/manifest normalization
  // ---------------------------------------------------------------------------
  function summarizeBsrom(text) {
    var raw = cleanText(text);
    if (!raw.trim()) return { valid: false, banks: 0, bytes: 0, bankNumbers: [] };
    var lines = raw.split(/\r?\n/);
    var headerSeen = false;
    var bankNumbers = [];
    var total = 0;
    var valid = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line || line.charAt(0) === ';') continue;
      if (!headerSeen) {
        headerSeen = true;
        if (/^BSROM\s+1$/i.test(line)) valid = true;
        else if (/^[01\s]+$/.test(raw) && /\S/.test(raw)) {
          var bits = raw.replace(/\s+/g, '').length;
          return { valid: true, legacy: true, banks: 1, bytes: Math.ceil(bits / 8), bankNumbers: [0] };
        } else {
          return { valid: false, banks: 0, bytes: 0, bankNumbers: [] };
        }
        continue;
      }
      var match = /^BANK\s+(\d+)\s+(\d+)$/i.exec(line);
      if (match) {
        var bank = Number(match[1]);
        var len = Number(match[2]);
        if (bank >= 0 && bank < 256 && len >= 0 && len <= 65536) {
          bankNumbers.push(bank);
          total += len;
        }
      }
    }
    return { valid: valid, banks: bankNumbers.length, bytes: total, bankNumbers: bankNumbers };
  }

  function normalizeRom(rom) {
    var text = '';
    if (typeof rom === 'string') text = rom;
    else if (isObject(rom)) text = cleanText(rom.text != null ? rom.text : (rom.bsrom != null ? rom.bsrom : ''));
    if (!text.trim()) return null;
    var summary = summarizeBsrom(text);
    return {
      format: 'BSROM 1',
      text: text,
      bytes: summary.bytes,
      banks: summary.banks,
      valid: summary.valid,
    };
  }

  function inferAssetFormat(name, text) {
    var lower = cleanText(name).toLowerCase();
    if (lower.endsWith('.bssound.json')) return { kind: 'sound', format: 'bssound' };
    if (lower.endsWith('.bssprites.json')) return { kind: 'sprite', format: 'bssprites' };
    if (lower.endsWith('.bspack.json')) return { kind: 'data', format: 'bspack' };
    if (lower.endsWith('.bsrom')) return { kind: 'rom', format: 'bsrom' };
    if (lower.endsWith('.bs')) return { kind: 'source', format: 'bscript' };
    if (lower.endsWith('.json')) {
      try {
        var parsed = JSON.parse(text);
        var fmt = String(parsed && (parsed.format || parsed.FORMAT || parsed.type) || '').toLowerCase();
        if (fmt.indexOf('sound') >= 0 || parsed && Array.isArray(parsed.patterns) && Array.isArray(parsed.sfx)) return { kind: 'sound', format: 'bssound' };
        if (fmt.indexOf('sprite') >= 0 || parsed && parsed.sprite && parsed.tileset && typeof parsed.sprite === 'object' && typeof parsed.tileset === 'object') return { kind: 'sprite', format: 'bssprites' };
        if (fmt.indexOf('pack') >= 0 || parsed && (Array.isArray(parsed.tables) || parsed.tables && typeof parsed.tables === 'object')) return { kind: 'data', format: 'bspack' };
        if (fmt.indexOf('bsproj') >= 0) return { kind: 'project', format: 'bsproj' };
        if (Array.isArray(parsed) && parsed.length <= 16 && parsed.every(function (c) { return typeof c === 'string' && /^#[0-9a-f]{3,6}$/i.test(c); })) return { kind: 'palette', format: 'palette' };
      } catch (e) { /* generic asset */ }
    }
    if (lower.endsWith('.txt')) return { kind: 'text', format: 'text' };
    return { kind: 'asset', format: 'binary' };
  }

  function normalizeAsset(asset, index) {
    if (!isObject(asset)) return null;
    var name = cleanName(basename(asset.name || ('asset-' + (index + 1))));
    var content = cleanText(asset.content != null ? asset.content : (asset.text != null ? asset.text : ''));
    var detected = inferAssetFormat(name, content);
    var kind = cleanText(asset.kind || detected.kind || 'asset');
    var format = cleanText(asset.format || detected.format || 'text');
    return {
      name: name,
      kind: kind,
      format: format,
      size: content.length,
      content: content,
      description: cleanText(asset.description || '', 300),
    };
  }

  function normalizeAssets(assets) {
    var out = [];
    var seen = {};
    var list = Array.isArray(assets) ? assets : [];
    for (var i = 0; i < list.length; i++) {
      var item = normalizeAsset(list[i], i);
      if (!item) continue;
      var key = item.name.toLowerCase();
      if (seen[key]) {
        var baseName = item.name;
        var n = 2;
        do {
          item.name = baseName.replace(/(\.[a-z0-9]+(?:\.[a-z0-9]+)?)?$/i, function (ext) { return '-' + n + (ext || ''); });
          key = item.name.toLowerCase();
          n++;
        } while (seen[key]);
      }
      seen[key] = true;
      out.push(item);
      if (out.length >= 64) break;
    }
    return out;
  }

  function normalizeProject(input) {
    var src = isObject(input) ? input : {};
    var now = new Date().toISOString();
    var source = cleanText(src.source != null ? src.source : (src.bscript != null ? src.bscript : ''));
    var project = {
      format: FORMAT,
      version: VERSION,
      name: cleanName(src.name || src.title || 'Untitled project'),
      description: cleanText(src.description || '', 2000),
      author: cleanText(src.author || '', 160),
      entry: cleanName(src.entry || 'main.bs'),
      source: source,
      assembly: cleanText(src.assembly != null ? src.assembly : '', 2000000),
      rom: normalizeRom(src.rom),
      palette: normalizePalette(src.palette),
      assets: normalizeAssets(src.assets),
      tags: (Array.isArray(src.tags) ? src.tags : []).map(function (t) { return cleanText(t, 40).trim(); }).filter(Boolean).slice(0, 24),
      createdAt: cleanText(src.createdAt || now, 60),
      updatedAt: cleanText(src.updatedAt || now, 60),
    };
    return project;
  }

  function createProject(partial) {
    return normalizeProject(partial);
  }

  function projectToJson(project, compact) {
    var normalized = normalizeProject(project);
    return JSON.stringify(normalized, null, compact ? 0 : 2);
  }

  function parseProjectJson(text) {
    var parsed;
    try {
      parsed = JSON.parse(cleanText(text).replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new Error('Project file is not valid JSON: ' + e.message);
    }
    if (!isObject(parsed)) throw new Error('Project file must be a JSON object');
    if (parsed.format && String(parsed.format).toLowerCase() !== FORMAT) {
      throw new Error('Unsupported project format "' + parsed.format + '" (expected ' + FORMAT + ')');
    }
    if (parsed.version != null && Number(parsed.version) > VERSION) {
      throw new Error('Project version ' + parsed.version + ' is newer than supported version ' + VERSION);
    }
    return normalizeProject(parsed);
  }

  // ---------------------------------------------------------------------------
  // Multi-file import bundle
  // ---------------------------------------------------------------------------
  function buildProjectFromFiles(files) {
    var list = Array.isArray(files) ? files : [];
    var errors = [];
    var warnings = [];
    var projectFile = null;
    var sourceFile = null;
    var romFile = null;
    var paletteFile = null;
    var assets = [];
    var consumed = [];
    for (var i = 0; i < list.length; i++) {
      var file = list[i] || {};
      var name = basename(file.name || 'file');
      var text = cleanText(file.text != null ? file.text : (file.content != null ? file.content : ''));
      var lower = name.toLowerCase();
      if (!projectFile && lower.endsWith('.bsproj.json')) {
        try {
          projectFile = parseProjectJson(text);
          consumed.push(name);
        } catch (e) {
          errors.push(name + ': ' + e.message);
        }
        continue;
      }
      if (lower.endsWith('.bs')) {
        if (!sourceFile || lower === 'main.bs') sourceFile = { name: name, text: text };
        else assets.push({ name: name, kind: 'source', format: 'bscript', content: text });
        consumed.push(name);
        continue;
      }
      if (lower.endsWith('.bsrom')) {
        if (!romFile) romFile = { name: name, text: text };
        else assets.push({ name: name, kind: 'rom', format: 'bsrom', content: text });
        consumed.push(name);
        continue;
      }
      if (lower === 'palette.json') {
        try {
          var parsedPalette = JSON.parse(text);
          if (isObject(parsedPalette) && Array.isArray(parsedPalette.palette)) parsedPalette = parsedPalette.palette;
          if (Array.isArray(parsedPalette)) {
            paletteFile = parsedPalette;
            consumed.push(name);
            continue;
          }
        } catch (e) { /* asset */ }
      }
      if (lower.endsWith('.json') || lower.endsWith('.txt') || lower.endsWith('.bsrom') || lower.endsWith('.bin')) {
        assets.push({ name: name, content: text });
        consumed.push(name);
      } else {
        warnings.push('Skipped unsupported file ' + name);
      }
    }
    if (projectFile) {
      if (sourceFile && sourceFile.text && !projectFile.source) projectFile.source = sourceFile.text;
      if (romFile && romFile.text && !projectFile.rom) projectFile.rom = normalizeRom(romFile.text);
      if (assets.length) projectFile.assets = normalizeAssets(projectFile.assets.concat(assets));
      return { project: normalizeProject(projectFile), errors: errors, warnings: warnings, consumed: consumed };
    }
    if (!sourceFile && !romFile && !assets.length && !paletteFile) {
      errors.push('No supported files selected (.bsproj.json, .bs, .bsrom, .bssound.json, .bssprites.json, .bspack.json)');
      return { project: null, errors: errors, warnings: warnings, consumed: consumed };
    }
    var name = sourceFile ? sourceFile.name.replace(/\.bs$/i, '') : (romFile ? romFile.name.replace(/\.bsrom$/i, '') : 'Imported project');
    if (sourceFile && !/^main\.bs$/i.test(sourceFile.name) && assets.some(function (a) { return a.kind === 'source'; })) {
      var srcAssets = assets.filter(function (a) { return a.kind === 'source'; });
      srcAssets.unshift({ name: sourceFile.name, content: sourceFile.text, kind: 'source', format: 'bscript' });
      assets = assets.filter(function (a) { return a.kind !== 'source'; }).concat(srcAssets);
      sourceFile = { name: 'main.bs', text: sourceFile.text };
    }
    var project = normalizeProject({
      name: name,
      entry: sourceFile ? sourceFile.name : 'main.bs',
      source: sourceFile ? sourceFile.text : '',
      rom: romFile ? normalizeRom(romFile.text) : null,
      palette: paletteFile || DEFAULT_PALETTE,
      assets: assets,
    });
    return { project: project, errors: errors, warnings: warnings, consumed: consumed };
  }

  // ---------------------------------------------------------------------------
  // Direct one-shot handoff from standalone editors (Sound Studio)
  // ---------------------------------------------------------------------------
  function applyMainEditorHandoff(payload) {
    if (!isObject(payload)) return { ok: false, error: 'Handoff payload is missing or invalid.' };
    if (Number(payload.v) !== 1) return { ok: false, error: 'Unsupported handoff payload version.' };
    if (String(payload.source || '') !== 'soundStudio') return { ok: false, error: 'Unknown handoff source.' };
    var kind = cleanText(payload.kind);
    if (kind === 'export') {
      var source = cleanText(payload.sourceText);
      if (!source.trim()) return { ok: false, error: 'Handoff export has no Bscript source.' };
      var rom = null;
      if (payload.romText != null && String(payload.romText).trim()) {
        rom = normalizeRom(String(payload.romText));
        if (!rom || !rom.valid) return { ok: false, error: 'Handoff ROM data is not a valid BSROM 1 image.' };
      }
      var filename = cleanName(payload.filename || 'main.bs');
      var name = cleanText(payload.name || filename.replace(/\.bs$/i, ''), 200).trim() || 'Sound Studio export';
      var assets = [];
      if (payload.asset) {
        var extra = normalizeAsset(payload.asset, 0);
        if (extra) assets.push(extra);
      }
      var project = normalizeProject({
        name: name,
        entry: filename,
        source: source,
        rom: rom,
        assets: assets,
        description: 'Imported from Bssembler Sound Studio',
      });
      return {
        ok: true,
        action: 'replace',
        project: project,
        name: project.name,
        filename: filename,
        hasRom: !!project.rom,
      };
    }
    if (kind === 'attach-sound-project') {
      var raw = payload.asset && isObject(payload.asset) ? payload.asset : null;
      var content = cleanText(raw ? (raw.content != null ? raw.content : raw.text) : payload.projectJson);
      if (!content.trim()) return { ok: false, error: 'Handoff sound project is empty.' };
      try {
        var parsed = JSON.parse(content.replace(/^\uFEFF/, ''));
        if (!isObject(parsed) || !Array.isArray(parsed.patterns) || !Array.isArray(parsed.sfx)) {
          return { ok: false, error: 'Handoff sound project is not a valid .bssound.json file.' };
        }
      } catch (e) {
        return { ok: false, error: 'Handoff sound project is not valid JSON: ' + e.message };
      }
      var assetName = cleanName((raw && raw.name) || payload.filename || 'sound-project.bssound.json');
      if (!/\.bssound\.json$/i.test(assetName)) assetName += '.bssound.json';
      var asset = normalizeAsset({
        name: assetName,
        kind: 'sound',
        format: 'bssound',
        content: content,
        description: (raw && raw.description) || 'Bssembler Sound Studio project',
      }, 0);
      return {
        ok: true,
        action: 'attach',
        asset: asset,
        assetName: asset.name,
        name: cleanText(payload.name || asset.name, 200),
      };
    }
    return { ok: false, error: 'Unsupported handoff kind "' + kind + '".' };
  }

  // ---------------------------------------------------------------------------
  // Share tokens / links
  // ---------------------------------------------------------------------------
  function minimalProjectForShare(project) {
    var normalized = normalizeProject(project);
    // Preserve everything that defines the project, but drop the derived ROM
    // summary fields (recomputed when decoding) to keep links smaller.
    return {
      format: normalized.format,
      version: normalized.version,
      name: normalized.name,
      description: normalized.description,
      author: normalized.author,
      entry: normalized.entry,
      source: normalized.source,
      assembly: normalized.assembly,
      rom: normalized.rom ? { text: normalized.rom.text } : null,
      palette: normalized.palette,
      assets: normalized.assets.map(function (a) {
        return { name: a.name, kind: a.kind, format: a.format, content: a.content, description: a.description };
      }),
      tags: normalized.tags,
      createdAt: normalized.createdAt,
      updatedAt: normalized.updatedAt,
    };
  }

  function encodeShareToken(project) {
    var json = JSON.stringify(minimalProjectForShare(project));
    var bytes = utf8Encode(json);
    var compressed = lzCompressBytes(bytes);
    return 'LZ1.' + base64UrlEncode(compressed);
  }

  function decodeShareToken(token) {
    var raw = String(token || '').trim();
    if (!raw) throw new Error('Empty project share token');
    if (raw.indexOf('LZ1.') === 0) {
      var bytes = lzDecompressBytes(base64UrlDecode(raw.slice(4)));
      return parseProjectJson(utf8Decode(bytes));
    }
    if (raw.indexOf('B64.') === 0) {
      return parseProjectJson(utf8Decode(base64UrlDecode(raw.slice(4))));
    }
    throw new Error('Unsupported project share token');
  }

  function extractShareTokenFromUrl(urlOrHash) {
    var text = String(urlOrHash || '');
    var hashIndex = text.indexOf('#');
    var hash = hashIndex >= 0 ? text.slice(hashIndex + 1) : '';
    var query = '';
    var qIndex = text.indexOf('?');
    if (qIndex >= 0) {
      query = text.slice(qIndex + 1, hashIndex >= 0 ? hashIndex : undefined);
    }
    var parsePart = function (part) {
      if (!part) return '';
      var pieces = part.split('&');
      for (var i = 0; i < pieces.length; i++) {
        var eq = pieces[i].indexOf('=');
        if (eq < 0) continue;
        var key = decodeURIComponent(pieces[i].slice(0, eq));
        if (key === 'proj' || key === 'project') {
          try { return decodeURIComponent(pieces[i].slice(eq + 1)); }
          catch (e) { return pieces[i].slice(eq + 1); }
        }
      }
      return '';
    };
    return parsePart(hash) || parsePart(query);
  }

  function encodeShareUrl(project, baseUrl) {
    var base = cleanText(baseUrl || '').split('#')[0];
    return base + '#proj=' + encodeURIComponent(encodeShareToken(project));
  }

  // ---------------------------------------------------------------------------
  // Export bundle
  // ---------------------------------------------------------------------------
  function exportFiles(project) {
    var normalized = normalizeProject(project);
    var slug = slugify(normalized.name);
    var files = [];
    files.push({ name: slug + '.bsproj.json', mime: 'application/json', text: projectToJson(normalized, false) });
    if (normalized.source.trim()) {
      files.push({ name: normalized.entry || 'main.bs', mime: 'text/plain', text: normalized.source });
    }
    if (normalized.rom && normalized.rom.text) {
      files.push({ name: slug + '.bsrom', mime: 'text/plain', text: normalized.rom.text });
    }
    files.push({
      name: 'palette.json',
      mime: 'application/json',
      text: JSON.stringify({ palette: normalized.palette }, null, 2) + '\n',
    });
    for (var i = 0; i < normalized.assets.length; i++) {
      var a = normalized.assets[i];
      files.push({ name: a.name, mime: a.name.toLowerCase().endsWith('.json') ? 'application/json' : 'text/plain', text: a.content });
    }
    return files;
  }

  function summarizeProject(project) {
    var p = normalizeProject(project);
    var lines = p.source ? p.source.split(/\r?\n/).length : 0;
    return {
      name: p.name,
      sourceBytes: utf8Encode(p.source).length,
      sourceLines: lines,
      romBytes: p.rom ? p.rom.bytes : 0,
      romBanks: p.rom ? p.rom.banks : 0,
      assetCount: p.assets.length,
      assetBytes: p.assets.reduce(function (sum, a) { return sum + a.content.length; }, 0),
      paletteCount: p.palette.length,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Recent files
  // ---------------------------------------------------------------------------
  function normalizeRecentEntry(entry) {
    if (!isObject(entry)) return null;
    var source = cleanText(entry.source || '');
    var project = null;
    if (isObject(entry.project)) {
      try { project = normalizeProject(entry.project); } catch (e) { project = null; }
    }
    if (!source && project) source = project.source;
    return {
      key: cleanText(entry.key || (entry.kind + ':' + (entry.path || entry.name)) || entry.name || 'recent', 300),
      name: cleanName(entry.name || 'Untitled'),
      kind: cleanText(entry.kind || 'local', 30),
      description: cleanText(entry.description || '', 240),
      path: cleanText(entry.path || '', 300),
      source: source,
      romText: cleanText(entry.romText || (project && project.rom ? project.rom.text : '') || ''),
      project: project,
      updatedAt: cleanText(entry.updatedAt || new Date().toISOString(), 60),
    };
  }

  function bytesOfRecent(entry) {
    return utf8Encode(JSON.stringify(entry)).length;
  }

  function pushRecent(list, entry, max, budget) {
    var normalized = normalizeRecentEntry(entry);
    if (!normalized) return Array.isArray(list) ? list.slice() : [];
    max = max || MAX_RECENT;
    budget = budget || MAX_RECENT_BYTES;
    var out = [normalized];
    var existing = Array.isArray(list) ? list : [];
    for (var i = 0; i < existing.length; i++) {
      var item = normalizeRecentEntry(existing[i]);
      if (!item || item.key === normalized.key) continue;
      out.push(item);
      if (out.length >= max) break;
    }
    // If the newest project is huge, retain it but drop the embedded project
    // payload (keeping source only) so localStorage stays usable.
    if (bytesOfRecent(out[0]) > budget) {
      var trimmed = Object.assign({}, out[0]);
      trimmed.project = null;
      trimmed.romText = trimmed.romText && trimmed.romText.length < 60000 ? trimmed.romText : '';
      if (bytesOfRecent(trimmed) > budget) trimmed.source = trimmed.source.slice(0, Math.max(0, 120000));
      out[0] = trimmed;
    }
    while (out.length > 1) {
      var total = 0;
      for (var j = 0; j < out.length; j++) total += bytesOfRecent(out[j]);
      if (total <= budget) break;
      out.pop();
    }
    return out;
  }

  function normalizeGalleryIndex(data) {
    var items = Array.isArray(data) ? data : (isObject(data) && Array.isArray(data.items) ? data.items : []);
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (!isObject(it) || !it.file) continue;
      out.push({
        id: cleanText(it.id || ('item-' + (i + 1)), 80),
        title: cleanText(it.title || it.name || basename(it.file), 120),
        description: cleanText(it.description || '', 600),
        category: cleanText(it.category || 'example', 40),
        tags: (Array.isArray(it.tags) ? it.tags : []).map(function (t) { return cleanText(t, 30); }).filter(Boolean),
        file: cleanText(it.file, 300),
        rom: it.rom ? cleanText(it.rom, 300) : '',
        thumbnail: cleanText(it.thumbnail || '', 300),
        difficulty: cleanText(it.difficulty || '', 20),
        controls: cleanText(it.controls || '', 300),
      });
    }
    return out;
  }

  return {
    FORMAT: FORMAT,
    VERSION: VERSION,
    RECENT_KEY: RECENT_KEY,
    MAX_RECENT: MAX_RECENT,
    MAX_RECENT_BYTES: MAX_RECENT_BYTES,
    DEFAULT_PALETTE: DEFAULT_PALETTE,
    cleanText: cleanText,
    cleanName: cleanName,
    slugify: slugify,
    basename: basename,
    normalizeHexColor: normalizeHexColor,
    normalizePalette: normalizePalette,
    utf8Encode: utf8Encode,
    utf8Decode: utf8Decode,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    base64UrlEncode: base64UrlEncode,
    base64UrlDecode: base64UrlDecode,
    lzCompressBytes: lzCompressBytes,
    lzDecompressBytes: lzDecompressBytes,
    summarizeBsrom: summarizeBsrom,
    normalizeRom: normalizeRom,
    inferAssetFormat: inferAssetFormat,
    normalizeAsset: normalizeAsset,
    normalizeAssets: normalizeAssets,
    normalizeProject: normalizeProject,
    createProject: createProject,
    projectToJson: projectToJson,
    parseProjectJson: parseProjectJson,
    buildProjectFromFiles: buildProjectFromFiles,
    applyMainEditorHandoff: applyMainEditorHandoff,
    minimalProjectForShare: minimalProjectForShare,
    encodeShareToken: encodeShareToken,
    decodeShareToken: decodeShareToken,
    extractShareTokenFromUrl: extractShareTokenFromUrl,
    encodeShareUrl: encodeShareUrl,
    exportFiles: exportFiles,
    summarizeProject: summarizeProject,
    normalizeRecentEntry: normalizeRecentEntry,
    pushRecent: pushRecent,
    normalizeGalleryIndex: normalizeGalleryIndex,
  };
});
