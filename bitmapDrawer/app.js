/*
 * Bssembler Asset Studio - Bitmap Drawer application logic.
 * Vanilla JS, no external dependencies. Uses window.BssAssetCore (core.js).
 */
(function () {
  'use strict';

  var core = window.BssAssetCore;
  if (!core) {
    document.body.innerHTML = '<pre style="color:#ff9b9b;padding:20px;font:13px monospace">Failed to load core.js — make sure core.js sits next to app.js.</pre>';
    return;
  }

  var STORAGE_KEY = 'bsAssetEditor';
  var TOOL_LIST = ['pencil', 'eraser', 'line', 'rect', 'rectFill', 'ellipse', 'ellipseFill', 'fill', 'eyedropper'];
  var TOOL_LABELS = {
    pencil: 'Pencil', eraser: 'Eraser', line: 'Line', rect: 'Rectangle outline',
    rectFill: 'Filled rectangle', ellipse: 'Ellipse outline', ellipseFill: 'Filled ellipse',
    fill: 'Flood fill', eyedropper: 'Eyedropper'
  };
  var MAX_HISTORY = 80;
  var SHADE_FACTORS = core.SHADE_FACTORS;
  var STRIP_W = 8 * 32 + 7 * 6; // 298 logical px, matches renderShadeStrip
  var STRIP_TILE_STEP = 32 + 6;

  function $(id) { return document.getElementById(id); }
  function setText(id, text) { var el = $(id); if (el && el.textContent !== text) el.textContent = text; }
  function setValue(id, value) { var el = $(id); if (el && el.value !== value) el.value = value; }
  function setNote(id, text, cls) {
    var el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'inline-note' + (cls ? ' ' + cls : '');
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function setCopyDisabled(targetId, disabled) {
    var buttons = document.querySelectorAll('.copy-btn[data-copy="' + targetId + '"]');
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = !!disabled;
  }

  // ---------------------------------------------------------------------------
  // Default sample art
  // ---------------------------------------------------------------------------

  function createDefaultBmpData() {
    var pattern = [
      '.XX....XX.',
      'XXXX..XXXX',
      'XXXXXXXXXX',
      'XXXXXXXXXX',
      'XXXXXXXXXX',
      '.XXXXXXXX.',
      '..XXXXXX..',
      '...XXXX...',
      '....XX....',
      '..........'
    ];
    var w = 20, h = 20;
    var data = new Uint8Array(w * h);
    for (var y = 0; y < 10; y++) {
      for (var x = 0; x < 10; x++) {
        if (pattern[y].charAt(x) !== 'X') continue;
        data[(y * 2) * w + x * 2] = 1;
        data[(y * 2) * w + x * 2 + 1] = 1;
        data[(y * 2 + 1) * w + x * 2] = 1;
        data[(y * 2 + 1) * w + x * 2 + 1] = 1;
      }
    }
    return data;
  }

  function createDefaultTxcolPixels() {
    var data = new Uint8Array(256);
    for (var y = 0; y < 16; y++) {
      for (var x = 0; x < 16; x++) {
        var band = y >> 3;
        var ly = y & 7;
        var lx = (x + (band ? 4 : 0)) & 7;
        var idx;
        if (ly === 0 || lx === 0) idx = 3;        // light grey mortar
        else if (ly === 1 || lx === 1) idx = 6;   // salmon highlight
        else if (ly === 7) idx = 7;               // dark bottom shadow
        else idx = 5;                             // brick body
        data[y * 16 + x] = idx;
      }
    }
    return data;
  }

  function createDefaultTexpolyPixels(w, h) {
    var data = new Uint8Array(w * h);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var bx = x & 7, by = y & 7;
        var block = (((x >> 3) + (y >> 3)) & 1);
        var d = Math.abs(bx + 0.5 - 4) + Math.abs(by + 0.5 - 4);
        var idx;
        if (d < 1.5) idx = 4;                     // white
        else if (d < 3) idx = block ? 10 : 11;    // light green / green
        else if (d < 4.5) idx = block ? 12 : 13;  // cyan / lavender
        else if (d < 6) idx = block ? 5 : 14;     // brick red / royal blue
        else idx = block ? 0 : 2;                 // black / grey border
        data[y * w + x] = idx;
      }
    }
    return data;
  }

  function createDefaultState() {
    return {
      mode: 'bmp',
      tool: 'pencil',
      view: { grid: true, autoFit: true, cell: 8 },
      importMode: 'scale',
      importMethod: 'threshold',
      threshold: 128,
      bmp: {
        width: 20, height: 20, data: createDefaultBmpData(),
        drawBit: 1, ink: '#f2f5f9', asmWReg: 250, asmHReg: 251,
        tex16: { x: 8, y: 8, address: 1024, includeInit: true, bank: 0, offset: 0 }
      },
      txcol: {
        data: createDefaultTxcolPixels(),
        palette: core.makePresetPalette('builtin', 16),
        drawIndex: 5, shade: 0,
        export: { address: 1024, x: 40, y0: 32, y1: 95, w: 4, u: 0, shade: 0, bank: 0, offset: 0 }
      },
      texpoly: {
        width: 32, height: 32, bpp: 4, data: createDefaultTexpolyPixels(32, 32),
        palette: core.makePresetPalette('builtin', 16),
        drawIndex: 4, shade: 0, tiles: 2, transparentIndex: null,
        vertexAddr: 2048, triangleCount: 2, usageShade: 0, bank: 0, offset: 0
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Persistence (namespaced localStorage key bsAssetEditor)
  // ---------------------------------------------------------------------------

  function intInRange(value, min, max, fallback) {
    value = Number(value);
    if (!Number.isFinite(value)) return fallback;
    value = Math.trunc(value);
    return value < min ? min : value > max ? max : value;
  }

  function parseSavedPalette(arr, count) {
    if (!Array.isArray(arr) || arr.length < count) return null;
    var out = [];
    for (var i = 0; i < count; i++) {
      var rgb = core.parseHexColor(arr[i]);
      if (!rgb) return null;
      out.push(rgb);
    }
    return out;
  }

  function restoreFromSaved(raw, def) {
    if (!raw || typeof raw !== 'object') return def;
    var s = def;
    if (raw.mode === 'bmp' || raw.mode === 'txcol' || raw.mode === 'texpoly') s.mode = raw.mode;
    if (TOOL_LIST.indexOf(raw.tool) >= 0) s.tool = raw.tool;
    if (raw.view && typeof raw.view === 'object') {
      s.view.grid = raw.view.grid !== false;
      s.view.autoFit = raw.view.autoFit !== false;
      s.view.cell = intInRange(raw.view.cell, 1, 64, 8);
    }
    if (raw.importMode === 'scale' || raw.importMode === 'contain' || raw.importMode === 'exact') s.importMode = raw.importMode;
    if (raw.importMethod === 'threshold' || raw.importMethod === 'dither' || raw.importMethod === 'nearest' || raw.importMethod === 'luma') s.importMethod = raw.importMethod;
    s.threshold = intInRange(raw.threshold, 0, 255, 128);

    try {
      var b = raw.bmp;
      if (b && typeof b === 'object') {
        var bw = intInRange(b.width, 1, 255, 0);
        var bh = intInRange(b.height, 1, 255, 0);
        if (bw >= 1 && bh >= 1 && typeof b.data === 'string') {
          var bytes = core.base64Decode(b.data);
          if (bytes.length === Math.ceil(bw * bh / 8)) {
            s.bmp.width = bw;
            s.bmp.height = bh;
            s.bmp.data = core.unpackBits1bppContinuous(bytes, bw, bh);
          }
        }
        s.bmp.drawBit = intInRange(b.drawBit, 0, 1, 1);
        if (core.parseHexColor(b.ink)) s.bmp.ink = core.rgbToHex.apply(null, core.hexToRgb(b.ink));
        s.bmp.asmWReg = intInRange(b.asmWReg, 0, 255, 250);
        s.bmp.asmHReg = intInRange(b.asmHReg, 0, 255, 251);
        if (b.tex16 && typeof b.tex16 === 'object') {
          s.bmp.tex16.x = intInRange(b.tex16.x, 0, 255, 8);
          s.bmp.tex16.y = intInRange(b.tex16.y, 0, 255, 8);
          s.bmp.tex16.address = intInRange(b.tex16.address, 0, 65535, 1024);
          s.bmp.tex16.includeInit = b.tex16.includeInit !== false;
          s.bmp.tex16.bank = intInRange(b.tex16.bank, 0, 255, 0);
          s.bmp.tex16.offset = intInRange(b.tex16.offset, 0, 65535, 0);
        }
      }
    } catch (e) { /* keep default bmp */ }

    try {
      var t = raw.txcol;
      if (t && typeof t === 'object') {
        if (typeof t.data === 'string') {
          var td = core.base64Decode(t.data);
          if (td.length === 256) s.txcol.data = td;
        }
        var tp = parseSavedPalette(t.palette, 16);
        if (tp) s.txcol.palette = tp;
        s.txcol.drawIndex = intInRange(t.drawIndex, 0, 15, 5);
        s.txcol.shade = intInRange(t.shade, 0, 7, 0);
        if (t.export && typeof t.export === 'object') {
          var te = t.export;
          s.txcol.export.address = intInRange(te.address, 0, 65535, 1024);
          s.txcol.export.x = intInRange(te.x, 0, 255, 40);
          s.txcol.export.y0 = intInRange(te.y0, 0, 255, 32);
          s.txcol.export.y1 = intInRange(te.y1, 0, 255, 95);
          s.txcol.export.w = intInRange(te.w, 0, 255, 4);
          s.txcol.export.u = intInRange(te.u, 0, 15, 0);
          s.txcol.export.shade = intInRange(te.shade, 0, 7, 0);
          s.txcol.export.bank = intInRange(te.bank, 0, 255, 0);
          s.txcol.export.offset = intInRange(te.offset, 0, 65535, 0);
        }
      }
    } catch (e) { /* keep default txcol */ }

    try {
      var p = raw.texpoly;
      if (p && typeof p === 'object') {
        var bpp = p.bpp === 1 || p.bpp === 2 || p.bpp === 4 || p.bpp === 8 ? p.bpp : 4;
        var colors = 1 << bpp;
        var pw = core.isValidTexpolySize(Number(p.width)) ? Number(p.width) : 32;
        var ph = core.isValidTexpolySize(Number(p.height)) ? Number(p.height) : 32;
        var pp = parseSavedPalette(p.palette, colors);
        var pd = null;
        if (typeof p.data === 'string') {
          var decoded = core.base64Decode(p.data);
          if (decoded.length === pw * ph) pd = decoded;
        }
        if (pp) s.texpoly.palette = pp;
        if (pd) {
          s.texpoly.width = pw;
          s.texpoly.height = ph;
          s.texpoly.bpp = bpp;
          s.texpoly.data = pd;
        }
        var savedKey = p.transparentIndex;
        if (savedKey !== null && savedKey !== undefined && savedKey !== '') {
          var keyNum = Number(savedKey);
          if (Number.isInteger(keyNum) && keyNum >= 0 && keyNum < (1 << s.texpoly.bpp)) s.texpoly.transparentIndex = keyNum;
        }
        s.texpoly.drawIndex = intInRange(p.drawIndex, 0, (1 << s.texpoly.bpp) - 1, 4);
        s.texpoly.shade = intInRange(p.shade, 0, 7, 0);
        s.texpoly.tiles = p.tiles === 1 || p.tiles === 2 || p.tiles === 3 ? p.tiles : 2;
        s.texpoly.vertexAddr = intInRange(p.vertexAddr, 0, 65535, 2048);
        s.texpoly.triangleCount = intInRange(p.triangleCount, 1, 255, 2);
        s.texpoly.usageShade = intInRange(p.usageShade, 0, 7, 0);
        s.texpoly.bank = intInRange(p.bank, 0, 255, 0);
        s.texpoly.offset = intInRange(p.offset, 0, 65535, 0);
      }
    } catch (e) { /* keep default texpoly */ }

    return s;
  }

  function loadState() {
    var def = createDefaultState();
    try {
      var rawText = localStorage.getItem(STORAGE_KEY);
      if (!rawText) return def;
      return restoreFromSaved(JSON.parse(rawText), def);
    } catch (e) {
      return def;
    }
  }

  function serializeState() {
    var s = state;
    return {
      v: 1,
      mode: s.mode,
      tool: s.tool,
      view: { grid: s.view.grid, autoFit: s.view.autoFit, cell: s.view.cell },
      importMode: s.importMode,
      importMethod: s.importMethod,
      threshold: s.threshold,
      bmp: {
        width: s.bmp.width,
        height: s.bmp.height,
        data: core.base64Encode(core.packBits1bppContinuous(s.bmp.data, s.bmp.width, s.bmp.height)),
        drawBit: s.bmp.drawBit,
        ink: s.bmp.ink,
        asmWReg: s.bmp.asmWReg,
        asmHReg: s.bmp.asmHReg,
        tex16: {
          x: s.bmp.tex16.x, y: s.bmp.tex16.y, address: s.bmp.tex16.address,
          includeInit: s.bmp.tex16.includeInit, bank: s.bmp.tex16.bank, offset: s.bmp.tex16.offset
        }
      },
      txcol: {
        data: core.base64Encode(s.txcol.data),
        palette: core.shallowHexPalette(s.txcol.palette),
        drawIndex: s.txcol.drawIndex,
        shade: s.txcol.shade,
        export: {
          address: s.txcol.export.address, x: s.txcol.export.x, y0: s.txcol.export.y0,
          y1: s.txcol.export.y1, w: s.txcol.export.w, u: s.txcol.export.u,
          shade: s.txcol.export.shade, bank: s.txcol.export.bank, offset: s.txcol.export.offset
        }
      },
      texpoly: {
        width: s.texpoly.width, height: s.texpoly.height, bpp: s.texpoly.bpp,
        data: core.base64Encode(s.texpoly.data),
        palette: core.shallowHexPalette(s.texpoly.palette),
        drawIndex: s.texpoly.drawIndex, shade: s.texpoly.shade, tiles: s.texpoly.tiles,
        transparentIndex: s.texpoly.transparentIndex == null ? null : s.texpoly.transparentIndex,
        vertexAddr: s.texpoly.vertexAddr, triangleCount: s.texpoly.triangleCount,
        usageShade: s.texpoly.usageShade, bank: s.texpoly.bank, offset: s.texpoly.offset
      }
    };
  }

  var state = loadState();

  // ---------------------------------------------------------------------------
  // Runtime variables
  // ---------------------------------------------------------------------------

  var history = {
    bmp: { undo: [], redo: [] },
    txcol: { undo: [], redo: [] },
    texpoly: { undo: [], redo: [] }
  };
  var paletteSession = false;
  var stroke = null;
  var lightTimer = 0;
  var autosaveTimer = 0;
  var toastTimer = 0;
  var resizeTimer = 0;
  var importedRom = null;

  var BINDINGS = [
    { id: 'asm-wreg', get: function () { return state.bmp; }, key: 'asmWReg', min: 0, max: 255, def: 250 },
    { id: 'asm-hreg', get: function () { return state.bmp; }, key: 'asmHReg', min: 0, max: 255, def: 251 },
    { id: 'tex16-x', get: function () { return state.bmp.tex16; }, key: 'x', min: 0, max: 255, def: 8 },
    { id: 'tex16-y', get: function () { return state.bmp.tex16; }, key: 'y', min: 0, max: 255, def: 8 },
    { id: 'tex16-addr', get: function () { return state.bmp.tex16; }, key: 'address', min: 0, max: 65535, def: 1024 },
    { id: 'tex16-bank', get: function () { return state.bmp.tex16; }, key: 'bank', min: 0, max: 255, def: 0 },
    { id: 'tex16-offset', get: function () { return state.bmp.tex16; }, key: 'offset', min: 0, max: 65535, def: 0 },
    { id: 'txcol-addr', get: function () { return state.txcol.export; }, key: 'address', min: 0, max: 65535, def: 1024 },
    { id: 'txcol-x', get: function () { return state.txcol.export; }, key: 'x', min: 0, max: 255, def: 40 },
    { id: 'txcol-y0', get: function () { return state.txcol.export; }, key: 'y0', min: 0, max: 255, def: 32 },
    { id: 'txcol-y1', get: function () { return state.txcol.export; }, key: 'y1', min: 0, max: 255, def: 95 },
    { id: 'txcol-w', get: function () { return state.txcol.export; }, key: 'w', min: 0, max: 255, def: 4 },
    { id: 'txcol-u', get: function () { return state.txcol.export; }, key: 'u', min: 0, max: 15, def: 0 },
    { id: 'txcol-out-shade', get: function () { return state.txcol.export; }, key: 'shade', min: 0, max: 7, def: 0 },
    { id: 'txcol-bank', get: function () { return state.txcol.export; }, key: 'bank', min: 0, max: 255, def: 0 },
    { id: 'txcol-offset', get: function () { return state.txcol.export; }, key: 'offset', min: 0, max: 65535, def: 0 },
    { id: 'tp-bank', get: function () { return state.texpoly; }, key: 'bank', min: 0, max: 255, def: 0 },
    { id: 'tp-offset', get: function () { return state.texpoly; }, key: 'offset', min: 0, max: 65535, def: 0 },
    { id: 'tp-vertex-addr', get: function () { return state.texpoly; }, key: 'vertexAddr', min: 0, max: 65535, def: 2048 },
    { id: 'tp-tri-count', get: function () { return state.texpoly; }, key: 'triangleCount', min: 1, max: 255, def: 2 },
    { id: 'tp-usage-shade', get: function () { return state.texpoly; }, key: 'usageShade', min: 0, max: 7, def: 0 }
  ];

  // ---------------------------------------------------------------------------
  // Basic accessors
  // ---------------------------------------------------------------------------

  function isPaletteMode() { return state.mode === 'txcol' || state.mode === 'texpoly'; }
  function getBucket() { return state[state.mode]; }
  function getDims() {
    if (state.mode === 'bmp') return { w: state.bmp.width, h: state.bmp.height };
    if (state.mode === 'txcol') return { w: 16, h: 16 };
    return { w: state.texpoly.width, h: state.texpoly.height };
  }
  function getData() { return getBucket().data; }
  function getPaletteRef() {
    if (state.mode === 'txcol') return state.txcol.palette;
    if (state.mode === 'texpoly') return state.texpoly.palette;
    return null;
  }
  function currentColors() {
    if (state.mode === 'txcol') return 16;
    if (state.mode === 'texpoly') return 1 << state.texpoly.bpp;
    return 2;
  }
  function getDrawIndex() {
    if (state.mode === 'txcol') return state.txcol.drawIndex;
    if (state.mode === 'texpoly') return state.texpoly.drawIndex;
    return 0;
  }

  // ---------------------------------------------------------------------------
  // Toast + clipboard + downloads + autosave UI
  // ---------------------------------------------------------------------------

  function showToast(message, isError) {
    var el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('error', !!isError);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 1900);
  }

  function setAutosavePill(kind) {
    var el = $('autosave-state');
    if (!el) return;
    el.classList.remove('saving', 'warn');
    if (kind === 'saving') { el.textContent = 'Saving…'; el.classList.add('saving'); }
    else if (kind === 'error') { el.textContent = 'Local save failed'; el.classList.add('warn'); }
    else if (kind === 'saved') { el.textContent = 'Saved locally'; }
    else { el.textContent = 'Autosave ready'; }
  }

  function saveStateNow() {
    clearTimeout(autosaveTimer);
    autosaveTimer = 0;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(serializeState()));
      setAutosavePill('saved');
    } catch (e) {
      setAutosavePill('error');
    }
  }

  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    setAutosavePill('saving');
    autosaveTimer = setTimeout(saveStateNow, 350);
  }

  function copyTextFallback(text, done) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (ok) done();
    else showToast('Copy failed — select the text and press Ctrl+C', true);
  }

  function copyText(text, button) {
    var done = function () {
      if (button) {
        if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
        button.textContent = '✓ Copied!';
        button.classList.add('copied');
        clearTimeout(button.__copyTimer);
        button.__copyTimer = setTimeout(function () {
          button.textContent = button.dataset.originalLabel;
          button.classList.remove('copied');
        }, 1300);
      }
      showToast('Copied to clipboard');
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(done).catch(function () {
        copyTextFallback(text, done);
      });
    } else {
      copyTextFallback(text, done);
    }
  }

  function downloadBlob(filename, blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1600);
  }
  function downloadText(filename, text, mime) {
    downloadBlob(filename, new Blob([text], { type: mime || 'text/plain;charset=utf-8' }));
  }
  function downloadBytes(filename, bytes, mime) {
    downloadBlob(filename, new Blob([bytes], { type: mime || 'application/octet-stream' }));
  }

  // ---------------------------------------------------------------------------
  // Dirty helpers for lighting fast rendering
  // ---------------------------------------------------------------------------

  function scheduleLight() {
    if (lightTimer) return;
    lightTimer = setTimeout(function () {
      lightTimer = 0;
      renderPreviews();
      flushOutputs();
      updateStatusDraw();
      updateStatusDims();
    }, 45);
  }

  function flushLightNow() {
    if (lightTimer) { clearTimeout(lightTimer); lightTimer = 0; }
    renderPreviews();
    flushOutputs();
    updateStatusDraw();
    updateStatusDims();
  }

  // ---------------------------------------------------------------------------
  // Canvas sizing + rendering
  // ---------------------------------------------------------------------------

  function computeFitCell(w, h) {
    var vp = $('canvas-viewport');
    var availW = Math.max(180, (vp ? vp.clientWidth : 600) - 28);
    var availH = Math.max(200, Math.min(620, (window.innerHeight || 800) * 0.64));
    var cell = Math.floor(Math.min(availW / w, availH / h));
    if (!Number.isFinite(cell) || cell < 1) cell = 1;
    return Math.min(cell, 64);
  }

  function maxCellFor(w, h) {
    return Math.max(1, Math.min(64, Math.floor(1360 / Math.max(w, h))));
  }

  function getCellSize() {
    var d = getDims();
    var maxC = maxCellFor(d.w, d.h);
    if (state.view.autoFit) return Math.min(computeFitCell(d.w, d.h), maxC);
    return core.clamp(Math.round(state.view.cell) || 1, 1, maxC);
  }

  function renderEditorCanvas() {
    var cv = $('editor-canvas');
    if (!cv) return;
    var d = getDims(), w = d.w, h = d.h;
    var cell = getCellSize();
    var pixels = getData();

    var logical = document.createElement('canvas');
    logical.width = w;
    logical.height = h;
    var lctx = logical.getContext('2d');
    var img = lctx.createImageData(w, h);
    var buf = img.data;

    if (state.mode === 'bmp') {
      var ink = core.hexToRgb(state.bmp.ink);
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var o = (y * w + x) * 4;
          if (pixels[y * w + x]) {
            buf[o] = ink[0]; buf[o + 1] = ink[1]; buf[o + 2] = ink[2];
          } else {
            var light = ((x + y) & 1) === 0;
            buf[o] = light ? 14 : 21;
            buf[o + 1] = light ? 20 : 29;
            buf[o + 2] = light ? 28 : 39;
          }
          buf[o + 3] = 255;
        }
      }
    } else {
      var pal = getPaletteRef();
      var colors = currentColors();
      var n = w * h;
      for (var i = 0; i < n; i++) {
        var idx = pixels[i];
        if (idx >= colors) idx = 0;
        var c = pal[idx];
        var o2 = i * 4;
        buf[o2] = c[0]; buf[o2 + 1] = c[1]; buf[o2 + 2] = c[2]; buf[o2 + 3] = 255;
      }
    }
    lctx.putImageData(img, 0, 0);

    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var cssW = w * cell, cssH = h * cell;
    cv.width = Math.max(1, Math.round(cssW * dpr));
    cv.height = Math.max(1, Math.round(cssH * dpr));
    cv.style.width = cssW + 'px';
    cv.style.height = cssH + 'px';
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(logical, 0, 0, w, h, 0, 0, cssW, cssH);

    if (state.view.grid && cell >= 4) {
      ctx.fillStyle = 'rgba(255,255,255,0.15)';
      for (var gx = 1; gx < w; gx++) ctx.fillRect(gx * cell, 0, 1, cssH);
      for (var gy = 1; gy < h; gy++) ctx.fillRect(0, gy * cell, cssW, 1);
    }

    cv.classList.toggle('tool-eyedropper', state.tool === 'eyedropper');
    cv.classList.toggle('tool-fill', state.tool === 'fill');

    var zoomLabel = cell + ' px/px' + (state.view.autoFit ? ' · fit' : '');
    setText('zoom-label', zoomLabel);
    var fitBtn = $('zoom-fit');
    if (fitBtn) {
      fitBtn.classList.toggle('primary', state.view.autoFit);
      fitBtn.setAttribute('aria-pressed', state.view.autoFit ? 'true' : 'false');
    }
  }

  // ---------------------------------------------------------------------------
  // Previews + shade strip
  // ---------------------------------------------------------------------------

  function makeLogicalCanvas(w, h, fillFn) {
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    var ctx = c.getContext('2d');
    var img = ctx.createImageData(w, h);
    fillFn(img.data);
    ctx.putImageData(img, 0, 0);
    return c;
  }

  function buildBmpLogical(opaque) {
    var w = state.bmp.width, h = state.bmp.height;
    var px = state.bmp.data;
    var ink = core.hexToRgb(state.bmp.ink);
    return makeLogicalCanvas(w, h, function (buf) {
      var n = w * h;
      for (var i = 0; i < n; i++) {
        var o = i * 4;
        if (px[i]) {
          buf[o] = ink[0]; buf[o + 1] = ink[1]; buf[o + 2] = ink[2]; buf[o + 3] = 255;
        } else if (opaque) {
          buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 255;
        } else {
          buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 0;
        }
      }
    });
  }

  function buildPaletteLogical(pixels, w, h, palette, shade, transparentIndex) {
    var colors = palette.length;
    var shaded = core.shadePalette(palette, shade);
    return makeLogicalCanvas(w, h, function (buf) {
      var n = w * h;
      for (var i = 0; i < n; i++) {
        var idx = pixels[i];
        if (idx >= colors) idx = 0;
        var c = shaded[idx];
        var o = i * 4;
        if (transparentIndex != null && idx === transparentIndex) {
          buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 0;
        } else {
          buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2]; buf[o + 3] = 255;
        }
      }
    });
  }

  function paintScaledCanvas(canvas, src, destW, destH, opts) {
    opts = opts || {};
    destW = Math.max(1, Math.round(destW));
    destH = Math.max(1, Math.round(destH));
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(destW * dpr));
    canvas.height = Math.max(1, Math.round(destH * dpr));
    canvas.style.width = destW + 'px';
    canvas.style.height = destH + 'px';
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, destW, destH);
    if (opts.checker) {
      var cs = opts.checkerSize || 8;
      var ca = opts.checkerA || '#3d4a5a';
      var cb = opts.checkerB || '#2b3542';
      for (var cy = 0; cy < destH; cy += cs) {
        for (var cx = 0; cx < destW; cx += cs) {
          ctx.fillStyle = (((Math.floor(cx / cs) + Math.floor(cy / cs)) & 1) === 0) ? ca : cb;
          ctx.fillRect(cx, cy, Math.min(cs, destW - cx), Math.min(cs, destH - cy));
        }
      }
    }
    ctx.imageSmoothingEnabled = false;
    var tiles = opts.tiles || 1;
    if (tiles > 1) {
      var tw = destW / tiles, th = destH / tiles;
      for (var ty = 0; ty < tiles; ty++) {
        for (var tx = 0; tx < tiles; tx++) {
          ctx.drawImage(src, tx * tw, ty * th, tw + 0.02, th + 0.02);
        }
      }
    } else {
      ctx.drawImage(src, 0, 0, destW, destH);
    }
  }

  function renderShadeStrip(canvas, pixels, w, h, palette, selectedShade, transparentIndex) {
    if (!canvas) return;
    var tile = 32, gap = 6, labelH = 14;
    var totalW = 8 * tile + 7 * gap;
    var totalH = tile + labelH;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(totalW * dpr));
    canvas.height = Math.max(1, Math.round(totalH * dpr));
    canvas.style.width = totalW + 'px';
    canvas.style.height = totalH + 'px';
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, totalW, totalH);
    ctx.fillStyle = '#10161d';
    ctx.fillRect(0, 0, totalW, totalH);
    ctx.imageSmoothingEnabled = false;
    ctx.font = '700 10px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    var colors = palette.length;
    var temp = document.createElement('canvas');
    temp.width = tile;
    temp.height = tile;
    var tctx = temp.getContext('2d');
    for (var s = 0; s < 8; s++) {
      var shaded = core.shadePalette(palette, s);
      var img = tctx.createImageData(tile, tile);
      var dd = img.data;
      for (var ty = 0; ty < tile; ty++) {
        var sy = Math.min(h - 1, Math.floor((ty + 0.5) * h / tile));
        for (var tx = 0; tx < tile; tx++) {
          var sx = Math.min(w - 1, Math.floor((tx + 0.5) * w / tile));
          var idx = pixels[sy * w + sx];
          if (idx >= colors) idx = 0;
          var c = shaded[idx];
          var o = (ty * tile + tx) * 4;
          if (transparentIndex != null && idx === transparentIndex) {
            dd[o] = 52; dd[o + 1] = 52; dd[o + 2] = 52; dd[o + 3] = 255;
          } else {
            dd[o] = c[0]; dd[o + 1] = c[1]; dd[o + 2] = c[2]; dd[o + 3] = 255;
          }
        }
      }
      tctx.putImageData(img, 0, 0);
      var x = s * (tile + gap);
      ctx.drawImage(temp, x, 0, tile, tile);
      if (s === selectedShade) {
        ctx.strokeStyle = '#5da5ff';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, 1, tile - 2, tile - 2);
      }
      ctx.fillStyle = s === selectedShade ? '#bfe0ff' : '#8296ab';
      ctx.fillText(String(s), x + tile / 2, tile + labelH / 2 + 1);
    }
  }

  function renderPreviews() {
    var d = getDims();
    if (state.mode === 'bmp') {
      var maxBox = 220;
      var scale = Math.min(maxBox / d.w, maxBox / d.h, 14);
      if (scale >= 1) scale = Math.floor(scale);
      var dw = Math.max(1, Math.round(d.w * scale));
      var dh = Math.max(1, Math.round(d.h * scale));
      if (d.w === d.h) { var sq = Math.min(dw, dh); dw = sq; dh = sq; }
      paintScaledCanvas($('preview-bmp-opaque'), buildBmpLogical(true), dw, dh, {});
      paintScaledCanvas($('preview-bmp-transparent'), buildBmpLogical(false), dw, dh, {
        checker: true, checkerSize: 8, checkerA: '#3d4a5b', checkerB: '#2a3442'
      });
      setText('preview-badge', d.w + '×' + d.h + ' px · ' + Math.ceil(d.w * d.h / 8) + ' payload bytes');
    } else if (state.mode === 'txcol') {
      var shade = state.txcol.shade;
      var factor = SHADE_FACTORS[shade];
      var src = buildPaletteLogical(state.txcol.data, 16, 16, state.txcol.palette, shade);
      paintScaledCanvas($('preview-txcol-canvas'), src, 16 * 12, 16 * 12, {});
      setText('txcol-preview-caption', '16×16 at shade ' + shade + ' (×' + factor + '/256 = ' + (factor / 256).toFixed(3) + ')');
      setText('txcol-shade-label', shade + ' · ' + factor + '/256');
      renderShadeStrip($('preview-txcol-strip'), state.txcol.data, 16, 16, state.txcol.palette, shade);
      setText('preview-badge', 'shade ' + shade + ' · ×' + factor + '/256');
    } else {
      var t = state.texpoly;
      var shadeT = t.shade;
      var factorT = SHADE_FACTORS[shadeT];
      var tiles = t.tiles;
      var srcT = buildPaletteLogical(t.data, t.width, t.height, t.palette, shadeT, t.transparentIndex);
      var totalW = t.width * tiles, totalH = t.height * tiles;
      var scaleT = Math.min(280 / totalW, 280 / totalH, 12);
      if (scaleT >= 1) scaleT = Math.floor(scaleT);
      var destW = Math.max(1, Math.round(totalW * scaleT));
      var destH = Math.max(1, Math.round(totalH * scaleT));
      paintScaledCanvas($('preview-tp-canvas'), srcT, destW, destH, {
        tiles: tiles,
        checker: t.transparentIndex != null,
        checkerSize: 8, checkerA: '#3d4a5b', checkerB: '#2a3442'
      });
      setText('tp-preview-caption', t.width + '×' + t.height + ' tiled ' + tiles + '×' + tiles + ' at shade ' + shadeT + ' (×' + factorT + '/256)' + (t.transparentIndex != null ? ' · key index ' + t.transparentIndex : ''));
      setText('tp-shade-label', shadeT + ' · ' + factorT + '/256');
      renderShadeStrip($('preview-tp-strip'), t.data, t.width, t.height, t.palette, shadeT, t.transparentIndex);
      setText('preview-badge', 'shade ' + shadeT + ' · ×' + factorT + '/256');
    }
  }

  // ---------------------------------------------------------------------------
  // Export output generation
  // ---------------------------------------------------------------------------

  function flushOutputs() {
    if (lightTimer) { clearTimeout(lightTimer); lightTimer = 0; }
    try {
      if (state.mode === 'bmp') updateBmpOutputs();
      else if (state.mode === 'txcol') updateTxcolOutputs();
      else updateTexpolyOutputs();
    } catch (err) {
      console.error(err);
    }
  }

  function updateBmpOutputs() {
    var w = state.bmp.width, h = state.bmp.height;
    var bytes = core.packBits1bppContinuous(state.bmp.data, w, h);
    setValue('out-bmp-bscript', core.makeBmpBscriptLine(w, h, bytes));
    setText('payload-info', bytes.length + ' byte' + (bytes.length === 1 ? '' : 's') + ' · ' + (w * h) + ' bits');
    setText('bmp-bscript-note', 'Ready to paste into Bscript (' + bytes.length + ' pixel bytes = ceil(' + w + ' × ' + h + ' / 8)). Width/height are ordinary operands; trailing values must be numeric literals 0-255. Anchored at (0, 0).');
    setValue('out-1bpp-dec', core.formatDecimalBytes(bytes, 16));
    setValue('out-1bpp-hex', core.formatHexBytes(bytes, 16));

    var wreg = core.clamp(state.bmp.asmWReg, 0, 255);
    var hreg = core.clamp(state.bmp.asmHReg, 0, 255);
    setValue('out-bmp-asm', core.makeBmpAsmSnippet(w, h, bytes, { wreg: wreg, hreg: hreg }));
    var warn = $('asm-reg-warning');
    if (warn) {
      warn.hidden = wreg !== hreg;
      warn.textContent = wreg === hreg
        ? 'Width and height registers are both ' + wreg + '. BMP reads width from one register and height from the other — choose two different register numbers.'
        : '';
    }

    var tx = state.bmp.tex16;
    var snip = core.makeTex16Snippet({
      x: tx.x, y: tx.y, width: w, height: h, address: tx.address,
      bytes: bytes, includeInit: tx.includeInit
    });
    setValue('out-tex16-snippet', snip.text);
    if (snip.warning) {
      setNote('tex16-addr-note', snip.warning + ' → using ' + snip.address + '.', 'error');
    } else {
      var initNote = snip.initIncluded
        ? ' · put16 initializer included (u16 pointer + inc16)'
        : snip.initOmitted
          ? ' · initializer omitted (> ' + core.MAX_TEX16_INLINE_INIT + ' bytes); use raw payload / .bin / BSROM'
          : ' · initializer unchecked; raw payload is in the bytes card';
      var ramNote = (snip.address + bytes.length > 4096)
        ? ' Exceeds the default 4096-byte RAM height; raise RAM height (e.g. ramh16) if needed.'
        : '';
      setNote('tex16-addr-note', bytes.length + ' payload bytes · RAM ' + snip.address + '..' + (snip.address + bytes.length - 1) + initNote + '.' + ramNote, 'info');
    }

    try {
      var rom = core.buildBsrom({
        bank: tx.bank, offset: tx.offset, bytes: bytes,
        comment: 'TEX16 raw 1bpp payload ' + w + 'x' + h + ' (' + bytes.length + ' bytes) at bank ' + tx.bank + ' offset ' + tx.offset
      });
      setValue('out-tex16-bsrom', rom.text);
      $('dl-out-tex16-bsrom').disabled = false;
      setCopyDisabled('out-tex16-bsrom', false);
      $('dl-out-tex16-bsrom').dataset.filename = 'tex16_bank' + tx.bank + '_off' + tx.offset + '.bsrom';
      if (rom.bankLength === 0) {
        setNote('tex16-rom-note', 'Payload is all zeros; the BSROM file has no BANK section (imports as an all-zero ROM).', 'info');
      } else if (rom.trimmedTrailingZeros > 0) {
        setNote('tex16-rom-note', 'Bank ' + tx.bank + ': ' + rom.bankLength + ' stored bytes (' + rom.trimmedTrailingZeros + ' trailing zero bytes trimmed) · payload ends at offset ' + rom.endOffset + '.', 'ok');
      } else {
        setNote('tex16-rom-note', 'Bank ' + tx.bank + ': ' + rom.bankLength + ' stored bytes · payload offsets ' + tx.offset + '..' + (rom.endOffset - 1) + '.', 'ok');
      }
    } catch (err) {
      setValue('out-tex16-bsrom', '; ERROR: ' + err.message);
      $('dl-out-tex16-bsrom').disabled = true;
      setCopyDisabled('out-tex16-bsrom', true);
      setNote('tex16-rom-note', err.message, 'error');
    }
  }

  function updateTxcolOutputs() {
    var block = core.packTxcolBlock(state.txcol.data, state.txcol.palette);
    if (block.length !== 176) throw new Error('Internal error: TXCOL block length is ' + block.length + ', expected 176');
    setValue('out-txcol-hex', core.formatHexBytes(block, 16));
    setValue('out-txcol-dec', core.formatDecimalBytes(block, 16));
    setText('txcol-block-info', '176 bytes = 48 palette + 128 pixels');
    var cfg = state.txcol.export;
    var snip = core.makeTxcolSnippet({
      address: cfg.address, bytes: block, x: cfg.x, y0: cfg.y0, y1: cfg.y1,
      w: cfg.w, u: cfg.u, shade: cfg.shade
    });
    setValue('out-txcol-snippet', snip.text);
    if (snip.warning) {
      setNote('txcol-addr-note', snip.warning + ' → using ' + snip.address + '.', 'error');
    } else {
      var note = '176 bytes at RAM ' + snip.address + '..' + (snip.address + 175) + '.';
      if (snip.address + 176 > 4096) note += ' Exceeds the default 4096-byte RAM height; raise RAM height (e.g. ramh16) if needed.';
      setNote('txcol-addr-note', note, 'info');
    }
    try {
      var rom = core.buildBsrom({
        bank: cfg.bank, offset: cfg.offset, bytes: block,
        comment: 'TXCOL 16x16 4bpp block (176 bytes) at bank ' + cfg.bank + ' offset ' + cfg.offset
      });
      setValue('out-txcol-bsrom', rom.text);
      $('dl-out-txcol-bsrom').disabled = false;
      setCopyDisabled('out-txcol-bsrom', false);
      $('dl-out-txcol-bsrom').dataset.filename = 'txcol_bank' + cfg.bank + '_off' + cfg.offset + '.bsrom';
      if (rom.bankLength === 0) {
        setNote('txcol-rom-note', 'Block is all zeros; BSROM file has no BANK section (imports as an all-zero ROM).', 'info');
      } else if (rom.trimmedTrailingZeros > 0) {
        setNote('txcol-rom-note', 'Bank ' + cfg.bank + ': ' + rom.bankLength + ' stored bytes (' + rom.trimmedTrailingZeros + ' trailing zero bytes trimmed; zeros come back on import).', 'ok');
      } else {
        setNote('txcol-rom-note', 'Bank ' + cfg.bank + ': ' + rom.bankLength + ' stored bytes · ends at offset ' + rom.endOffset + '.', 'ok');
      }
    } catch (err) {
      setValue('out-txcol-bsrom', '; ERROR: ' + err.message);
      $('dl-out-txcol-bsrom').disabled = true;
      setCopyDisabled('out-txcol-bsrom', true);
      setNote('txcol-rom-note', err.message, 'error');
    }
  }

  function updateTexpolyOutputs() {
    var t = state.texpoly;
    var built;
    try {
      built = core.buildTexpolyBlock({
        width: t.width, height: t.height, bpp: t.bpp, pixels: t.data, palette: t.palette,
        transparentIndex: t.transparentIndex == null ? null : t.transparentIndex
      });
    } catch (err) {
      setNote('tp-placement-msg', 'Block build error: ' + err.message, 'error');
      return;
    }
    var block = built.bytes;
    var meta = built.meta;
    setValue('out-tp-hex', core.formatHexBytes(block, 16));
    setText('tp-block-info', meta.blockBytes + ' bytes');
    setValue('out-tp-b64', core.wrapBase64(core.base64Encode(block), 76));

    var fits = t.offset + meta.blockBytes <= core.ROM_BANK_SIZE;
    var stats = [
      ['Mode', meta.mode + ' (' + meta.bpp + 'bpp)'],
      ['Dimensions', meta.width + '×' + meta.height + ' px'],
      ['Colors', String(meta.colors)],
      ['Color key', meta.transparentIndex == null ? 'off (opaque)' : 'palette index ' + meta.transparentIndex],
      ['Row bytes', meta.rowBytes + ' (' + meta.width + '×' + meta.bpp + 'b / 8)'],
      ['paletteOffset', String(meta.paletteOffset)],
      ['dataOffset', String(meta.dataOffset)],
      ['Palette / pixels', meta.paletteBytes + ' B / ' + meta.pixelBytes + ' B'],
      ['Block bytes', meta.blockBytes + ' B'],
      ['Bank / offset', t.bank + ' @ ' + t.offset],
      ['Bank end', fits ? (t.offset + meta.blockBytes) + ' / 65536' : 'OVERFLOW']
    ];
    var summary = $('tp-summary');
    if (summary) {
      summary.innerHTML = stats.map(function (pair) {
        return '<div class="stat"><span class="k">' + pair[0] + '</span><span class="v">' + pair[1] + '</span></div>';
      }).join('');
    }

    var bankLength = null;
    try {
      var rom = core.buildBsrom({
        bank: t.bank, offset: t.offset, bytes: block,
        comment: 'TEXPOLY ' + meta.width + 'x' + meta.height + ' ' + meta.bpp + 'bpp (mode ' + meta.mode + ', ' + meta.colors + ' colors) at bank ' + t.bank + ' offset ' + t.offset
      });
      bankLength = rom.bankLength;
      setValue('out-tp-bsrom', rom.text);
      $('dl-out-tp-bsrom').disabled = false;
      setCopyDisabled('out-tp-bsrom', false);
      $('dl-out-tp-bsrom').dataset.filename = 'texpoly_bank' + t.bank + '_off' + t.offset + '.bsrom';
      if (rom.bankLength === 0) {
        setNote('tp-bsrom-note', 'Block is all zeros; BSROM file has no BANK section.', 'info');
      } else if (rom.trimmedTrailingZeros > 0) {
        setNote('tp-bsrom-note', 'Bank ' + t.bank + ': ' + rom.bankLength + ' stored bytes (' + rom.trimmedTrailingZeros + ' trailing zero bytes trimmed; zeros return on import) · block ends at offset ' + (t.offset + meta.blockBytes) + '.', 'ok');
      } else {
        setNote('tp-bsrom-note', 'Bank ' + t.bank + ': ' + rom.bankLength + ' stored bytes · block offsets ' + t.offset + '..' + (t.offset + meta.blockBytes - 1) + '.', 'ok');
      }
      setNote('tp-placement-msg', 'Placed in bank ' + t.bank + ' at offsets ' + t.offset + '..' + (t.offset + meta.blockBytes - 1) + ' (' + meta.blockBytes + ' bytes, ' + (core.ROM_BANK_SIZE - t.offset - meta.blockBytes) + ' bytes free after block).', 'ok');
    } catch (err) {
      setValue('out-tp-bsrom', '; ERROR: ' + err.message);
      $('dl-out-tp-bsrom').disabled = true;
      setCopyDisabled('out-tp-bsrom', true);
      setNote('tp-bsrom-note', err.message + ' Adjust bank offset so offset + ' + meta.blockBytes + ' ≤ 65536.', 'error');
      setNote('tp-placement-msg', err.message + ' This ' + meta.width + '×' + meta.height + ' ' + meta.bpp + 'bpp block is ' + meta.blockBytes + ' bytes; max offset is ' + (core.ROM_BANK_SIZE - meta.blockBytes) + '.', 'error');
    }

    var manifest = core.makeTexpolyManifest({ bank: t.bank, offset: t.offset, meta: meta, bankLength: bankLength });
    setValue('out-tp-json', JSON.stringify(manifest, null, 2));
    setValue('out-tp-snippet', core.makeTexpolySnippet({
      bank: t.bank, offset: t.offset, triangleCount: t.triangleCount,
      vertexAddr: t.vertexAddr, shade: t.usageShade, meta: meta
    }));
    $('dl-out-tp-json').dataset.filename = 'texpoly_bank' + t.bank + '_off' + t.offset + '_manifest.json';
  }

  // ---------------------------------------------------------------------------
  // Status bar
  // ---------------------------------------------------------------------------

  function updateStatusDims() {
    var d = getDims();
    if (state.mode === 'bmp') {
      setText('status-dims', d.w + '×' + d.h + ' px · 1bpp · ' + Math.ceil(d.w * d.h / 8) + ' bytes · continuous stream');
    } else if (state.mode === 'txcol') {
      setText('status-dims', '16×16 px · 4bpp · 176-byte block (48 palette + 128 pixels)');
    } else {
      var t = state.texpoly;
      var rb = core.rowBytesFor(t.width, t.bpp);
      var colors = 1 << t.bpp;
      setText('status-dims', t.width + '×' + t.height + ' px · ' + t.bpp + 'bpp · ' + colors + ' colors · rowBytes ' + rb + ' · block ' + (8 + colors * 3 + rb * t.height) + ' B');
    }
  }

  function updateStatusDraw() {
    if (state.mode === 'bmp') {
      setText('status-draw', 'draw bit: ' + state.bmp.drawBit + ' · right-click: ' + (1 - state.bmp.drawBit) + ' · ink ' + state.bmp.ink);
    } else {
      var pal = getPaletteRef();
      var idx = getDrawIndex();
      var c = pal[idx] || [0, 0, 0];
      setText('status-draw', 'draw index: ' + idx + ' (' + core.rgbToHex(c[0], c[1], c[2]).toUpperCase() + ') · right-click: 0');
    }
  }

  function updateHoverStatus(cell) {
    if (!cell || !cell.inside) {
      setText('status-cursor', 'x: –, y: –');
      setText('status-value', 'value: –');
      return;
    }
    var d = getDims();
    var v = getData()[cell.y * d.w + cell.x];
    setText('status-cursor', 'x: ' + cell.x + ', y: ' + cell.y);
    if (state.mode === 'bmp') {
      setText('status-value', 'bit: ' + (v ? 1 : 0) + (v ? ' (1 = ink)' : ' (0 = black / clear)'));
    } else {
      var pal = getPaletteRef();
      var c = pal[v] || [0, 0, 0];
      setText('status-value', 'index: ' + v + ' · ' + core.rgbToHex(c[0], c[1], c[2]).toUpperCase());
    }
  }

  // ---------------------------------------------------------------------------
  // Palette editor
  // ---------------------------------------------------------------------------

  function buildPaletteEditor() {
    var wrap = $('palette-editor');
    if (!wrap) return;
    if (!isPaletteMode()) { wrap.innerHTML = ''; return; }
    var pal = getPaletteRef();
    var drawIdx = getDrawIndex();
    var html = '';
    for (var i = 0; i < pal.length; i++) {
      var rgb = pal[i];
      var hex = core.rgbToHex(rgb[0], rgb[1], rgb[2]);
      html += '<div class="palette-row' + (i === drawIdx ? ' active' : '') + '" data-row="' + i + '">' +
        '<button type="button" class="pal-index-btn" data-action="select-index" data-index="' + i + '" title="Draw with palette index ' + i + '" aria-pressed="' + (i === drawIdx ? 'true' : 'false') + '">' +
          '<span class="pal-index-num">' + i + '</span><span class="pal-chip" style="background:' + hex + '"></span>' +
        '</button>' +
        '<input type="color" class="pal-color" data-pal-color="' + i + '" value="' + hex + '" aria-label="Palette entry ' + i + ' color">' +
        '<input type="text" class="pal-hex" data-pal-hex="' + i + '" value="' + hex + '" maxlength="7" spellcheck="false" aria-label="Palette entry ' + i + ' hex">' +
        '<span class="pal-rgb" data-pal-rgb="' + i + '">' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + '</span>' +
      '</div>';
    }
    wrap.innerHTML = html;
    updatePaletteInfo();
    updatePaletteActiveDisplay();
  }

  function updatePaletteInfo() {
    if (!isPaletteMode()) { setText('palette-info', ''); return; }
    var pal = getPaletteRef();
    setText('palette-info', pal.length + ' RGB entries · ' + (pal.length * 3) + ' palette bytes · indices 0-' + (pal.length - 1) + '. Click an index to draw with it.');
  }

  function updatePaletteActive() {
    var wrap = $('palette-editor');
    if (!wrap || !isPaletteMode()) return;
    var drawIdx = getDrawIndex();
    var rows = wrap.querySelectorAll('.palette-row');
    for (var i = 0; i < rows.length; i++) {
      var active = Number(rows[i].dataset.row) === drawIdx;
      rows[i].classList.toggle('active', active);
      var btn = rows[i].querySelector('[data-action="select-index"]');
      if (btn) btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    updatePaletteActiveDisplay();
  }

  function updatePaletteActiveDisplay() {
    var el = $('palette-active-display');
    if (!el) return;
    if (!isPaletteMode()) { el.textContent = ''; return; }
    var pal = getPaletteRef();
    var idx = getDrawIndex();
    var c = pal[idx] || [0, 0, 0];
    var hex = core.rgbToHex(c[0], c[1], c[2]);
    el.innerHTML = '<span class="big-chip" style="background:' + hex + '"></span>' +
      '<span>Index ' + idx + ' · ' + hex.toUpperCase() + ' · rgb(' + c[0] + ', ' + c[1] + ', ' + c[2] + ')</span>';
  }

  function updatePaletteRow(idx) {
    var wrap = $('palette-editor');
    if (!wrap || !isPaletteMode()) return;
    var row = wrap.querySelector('.palette-row[data-row="' + idx + '"]');
    if (!row) return;
    var pal = getPaletteRef();
    var c = pal[idx];
    var hex = core.rgbToHex(c[0], c[1], c[2]);
    var chip = row.querySelector('.pal-chip');
    if (chip) chip.style.background = hex;
    var hexInput = row.querySelector('.pal-hex');
    if (hexInput && document.activeElement !== hexInput) hexInput.value = hex;
    var colorInput = row.querySelector('.pal-color');
    if (colorInput && document.activeElement !== colorInput) colorInput.value = hex;
    var rgbEl = row.querySelector('.pal-rgb');
    if (rgbEl) rgbEl.textContent = c[0] + ',' + c[1] + ',' + c[2];
    updatePaletteActiveDisplay();
  }

  function setDrawIndex(index, quiet) {
    if (!isPaletteMode()) return;
    var colors = currentColors();
    index = core.clamp(Math.round(Number(index) || 0), 0, colors - 1);
    if (state.mode === 'txcol') state.txcol.drawIndex = index;
    else state.texpoly.drawIndex = index;
    updatePaletteActive();
    updateStatusDraw();
    if (!quiet) scheduleAutosave();
  }

  function setBmpDrawBit(bit, quiet) {
    state.bmp.drawBit = bit ? 1 : 0;
    updateBitButtons();
    updateStatusDraw();
    if (!quiet) scheduleAutosave();
  }

  function updateBitButtons() {
    var b0 = $('bit-btn-0'), b1 = $('bit-btn-1');
    if (b0 && b1) {
      var v = state.bmp.drawBit;
      b0.classList.toggle('active', v === 0);
      b1.classList.toggle('active', v === 1);
      b0.setAttribute('aria-pressed', v === 0 ? 'true' : 'false');
      b1.setAttribute('aria-pressed', v === 1 ? 'true' : 'false');
    }
  }

  // ---------------------------------------------------------------------------
  // History (undo / redo)
  // ---------------------------------------------------------------------------

  function snapshotCurrent() {
    var b = getBucket();
    if (state.mode === 'bmp') {
      return { width: b.width, height: b.height, data: b.data.slice() };
    }
    if (state.mode === 'txcol') {
      return { data: b.data.slice(), palette: core.clonePalette(b.palette) };
    }
    return {
      width: b.width, height: b.height, bpp: b.bpp,
      data: b.data.slice(), palette: core.clonePalette(b.palette)
    };
  }

  function applySnapshot(snap) {
    var b = getBucket();
    if (state.mode === 'bmp') {
      b.width = snap.width; b.height = snap.height; b.data = snap.data.slice();
    } else if (state.mode === 'txcol') {
      b.data = snap.data.slice(); b.palette = core.clonePalette(snap.palette);
    } else {
      b.width = snap.width; b.height = snap.height; b.bpp = snap.bpp;
      b.data = snap.data.slice(); b.palette = core.clonePalette(snap.palette);
      b.drawIndex = Math.min(b.drawIndex, (1 << b.bpp) - 1);
    }
  }

  function pushHistory() {
    var stack = history[state.mode];
    stack.undo.push(snapshotCurrent());
    if (stack.undo.length > MAX_HISTORY) stack.undo.shift();
    stack.redo.length = 0;
    paletteSession = false;
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    var stack = history[state.mode];
    var u = $('btn-undo'), r = $('btn-redo');
    if (u) u.disabled = stack.undo.length === 0;
    if (r) r.disabled = stack.redo.length === 0;
  }

  function undo() {
    var stack = history[state.mode];
    if (!stack.undo.length) return;
    if (stroke) cancelStroke(true);
    stack.redo.push(snapshotCurrent());
    applySnapshot(stack.undo.pop());
    paletteSession = false;
    renderAll();
    scheduleAutosave();
  }

  function redo() {
    var stack = history[state.mode];
    if (!stack.redo.length) return;
    if (stroke) cancelStroke(true);
    stack.undo.push(snapshotCurrent());
    applySnapshot(stack.redo.pop());
    paletteSession = false;
    renderAll();
    scheduleAutosave();
  }

  // ---------------------------------------------------------------------------
  // High level render / commit
  // ---------------------------------------------------------------------------

  function renderAll() {
    syncControls();
    renderEditorCanvas();
    if (lightTimer) { clearTimeout(lightTimer); lightTimer = 0; }
    renderPreviews();
    flushOutputs();
    updateStatusDims();
    updateStatusDraw();
    updateHistoryButtons();
  }

  function commitImmediate() {
    renderEditorCanvas();
    if (lightTimer) { clearTimeout(lightTimer); lightTimer = 0; }
    renderPreviews();
    flushOutputs();
    updateStatusDims();
    updateStatusDraw();
    updateHistoryButtons();
    scheduleAutosave();
  }

  // ---------------------------------------------------------------------------
  // Mode / controls sync
  // ---------------------------------------------------------------------------

  function syncBmpPresetSelect() {
    var sel = $('bmp-preset');
    if (!sel) return;
    var key = state.bmp.width + 'x' + state.bmp.height;
    var matched = false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === key) { matched = true; break; }
    }
    sel.value = matched ? key : '';
  }

  function updateQuantizeSelect() {
    var sel = $('png-quantize');
    if (!sel) return;
    var mode = state.mode;
    var validBmp = state.importMethod === 'threshold' || state.importMethod === 'dither';
    var validPal = state.importMethod === 'nearest' || state.importMethod === 'luma';
    if (sel.dataset.mode !== mode) {
      sel.dataset.mode = mode;
      if (mode === 'bmp') {
        sel.innerHTML = '<option value="threshold">Threshold → 1 bit</option><option value="dither">Floyd–Steinberg dither</option>';
      } else {
        sel.innerHTML = '<option value="nearest">Nearest palette RGB</option><option value="luma">Luminance → palette index</option>';
      }
    }
    if (mode === 'bmp') {
      if (!validBmp) state.importMethod = 'threshold';
    } else {
      if (!validPal) state.importMethod = 'nearest';
    }
    sel.value = state.importMethod;
  }

  function syncControls() {
    var mode = state.mode;

    var tabs = document.querySelectorAll('.mode-tab');
    for (var ti = 0; ti < tabs.length; ti++) {
      var on = tabs[ti].dataset.mode === mode;
      tabs[ti].classList.toggle('active', on);
      tabs[ti].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    var modeEls = document.querySelectorAll('.mode-only');
    for (var mi = 0; mi < modeEls.length; mi++) {
      var list = (modeEls[mi].dataset.for || '').split(/\s+/);
      modeEls[mi].hidden = list.indexOf(mode) < 0;
    }
    var toolBtns = document.querySelectorAll('.tool-btn');
    for (var tbi = 0; tbi < toolBtns.length; tbi++) {
      var ton = toolBtns[tbi].dataset.tool === state.tool;
      toolBtns[tbi].classList.toggle('active', ton);
      toolBtns[tbi].setAttribute('aria-pressed', ton ? 'true' : 'false');
    }
    setText('active-tool-label', TOOL_LABELS[state.tool] || state.tool);

    $('bmp-width').value = state.bmp.width;
    $('bmp-height').value = state.bmp.height;
    syncBmpPresetSelect();
    updateBitButtons();
    $('ink-color').value = state.bmp.ink;
    setText('ink-hex-label', state.bmp.ink.toLowerCase());

    $('tp-width').value = String(state.texpoly.width);
    $('tp-height').value = String(state.texpoly.height);
    $('tp-bpp').value = String(state.texpoly.bpp);
    var tpTransEl = $('tp-transparent');
    if (tpTransEl) {
      tpTransEl.max = String((1 << state.texpoly.bpp) - 1);
      if (document.activeElement !== tpTransEl) {
        tpTransEl.value = state.texpoly.transparentIndex == null ? '' : String(state.texpoly.transparentIndex);
      }
    }
    $('txcol-shade').value = String(state.txcol.shade);
    $('tp-shade').value = String(state.texpoly.shade);
    $('tp-tile').value = String(state.texpoly.tiles);
    setText('txcol-shade-label', state.txcol.shade + ' · ' + SHADE_FACTORS[state.txcol.shade] + '/256');
    setText('tp-shade-label', state.texpoly.shade + ' · ' + SHADE_FACTORS[state.texpoly.shade] + '/256');

    $('toggle-grid').checked = !!state.view.grid;
    $('png-import-mode').value = state.importMode;
    $('threshold').value = String(state.threshold);
    setText('threshold-label', String(state.threshold));
    updateQuantizeSelect();
    $('threshold-row').hidden = !(mode === 'bmp' && (state.importMethod === 'threshold' || state.importMethod === 'dither'));

    for (var bi = 0; bi < BINDINGS.length; bi++) {
      var b = BINDINGS[bi];
      var el = $(b.id);
      if (!el) continue;
      // Do not clobber a field while the user is actively typing in it.
      if (document.activeElement !== el) el.value = String(b.get()[b.key]);
    }
    $('tex16-include-init').checked = !!state.bmp.tex16.includeInit;

    $('format-badge').textContent = mode === 'bmp' ? '1 bpp' : mode === 'txcol' ? '4 bpp · 16×16' : (state.texpoly.bpp + ' bpp');
    $('color-mode-badge').textContent = mode === 'bmp' ? '1-bit' : mode === 'txcol' ? '16 colors' : (state.texpoly.bpp + 'bpp · ' + currentColors() + ' colors');

    if (isPaletteMode()) {
      buildPaletteEditor();
    } else {
      $('palette-editor').innerHTML = '';
      setText('palette-info', '');
    }

    var titles = {
      bmp: 'Bitmap canvas — BMP / TEX16 (1 bpp)',
      txcol: 'TXCOL canvas — 16×16 4 bpp',
      texpoly: 'TEXPOLY canvas — ROM texture'
    };
    setText('canvas-title', titles[mode]);
    if (mode === 'bmp') {
      setText('canvas-mode-detail', state.bmp.width + ' × ' + state.bmp.height + ' px · 1 bit per pixel');
      setText('canvas-hint', 'Left-drag draw · Right-drag opposite bit · X toggles bit');
      setText('bmp-size-info', state.bmp.width + ' × ' + state.bmp.height + ' px · ' + (state.bmp.width * state.bmp.height) +
        ' bits · ' + Math.ceil(state.bmp.width * state.bmp.height / 8) + ' packed bytes (continuous, no row padding).');
    } else if (mode === 'txcol') {
      setText('canvas-mode-detail', '16 × 16 px · 4 bits per pixel · palette indices 0-15');
      setText('canvas-hint', 'Left-drag draw · Right-drag index 0 · Click palette row to change index');
    } else {
      var t = state.texpoly;
      var rb = core.rowBytesFor(t.width, t.bpp);
      var colors = 1 << t.bpp;
      setText('canvas-mode-detail', t.width + ' × ' + t.height + ' px · ' + t.bpp + ' bpp · ' + colors + ' colors');
      setText('canvas-hint', 'Left-drag draw · Right-drag index 0 · Power-of-two texture');
      setText('tp-dims-info', t.width + ' × ' + t.height + ' px · ' + t.bpp + ' bpp (' + colors + ' colors) · rowBytes ' +
        rb + ' · palette ' + (colors * 3) + ' B · dataOffset ' + (8 + colors * 3) + ' · total ' + (8 + colors * 3 + rb * t.height) + ' B.');
    }
    setText('export-heading', mode === 'bmp'
      ? 'BMP & TEX16 output · shared 1bpp payload'
      : mode === 'txcol'
        ? 'TXCOL 16×16 4bpp · 176-byte block output'
        : 'TEXPOLY ROM texture block output');

    updatePaletteActiveDisplay();
    updateHistoryButtons();
  }

  // ---------------------------------------------------------------------------
  // Mode switching, tools, grid operations
  // ---------------------------------------------------------------------------

  function setMode(mode) {
    if (mode !== 'bmp' && mode !== 'txcol' && mode !== 'texpoly') return;
    if (state.mode === mode) return;
    if (stroke) cancelStroke(true);
    state.mode = mode;
    paletteSession = false;
    renderAll();
    scheduleAutosave();
  }

  function setTool(tool) {
    if (TOOL_LIST.indexOf(tool) < 0) return;
    if (stroke) cancelStroke(true);
    state.tool = tool;
    var toolBtns = document.querySelectorAll('.tool-btn');
    for (var i = 0; i < toolBtns.length; i++) {
      var on = toolBtns[i].dataset.tool === tool;
      toolBtns[i].classList.toggle('active', on);
      toolBtns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    setText('active-tool-label', TOOL_LABELS[tool] || tool);
    renderEditorCanvas();
    updateStatusDraw();
    scheduleAutosave();
  }

  function applyBmpSize() {
    var nw = core.clamp(core.parseInteger($('bmp-width').value, state.bmp.width), 1, 255);
    var nh = core.clamp(core.parseInteger($('bmp-height').value, state.bmp.height), 1, 255);
    $('bmp-width').value = nw;
    $('bmp-height').value = nh;
    if (nw === state.bmp.width && nh === state.bmp.height) {
      syncBmpPresetSelect();
      return;
    }
    pushHistory();
    var oldW = state.bmp.width, oldH = state.bmp.height, old = state.bmp.data;
    var next = new Uint8Array(nw * nh);
    var cw = Math.min(oldW, nw), ch = Math.min(oldH, nh);
    for (var y = 0; y < ch; y++) next.set(old.subarray(y * oldW, y * oldW + cw), y * nw);
    state.bmp.width = nw;
    state.bmp.height = nh;
    state.bmp.data = next;
    renderAll();
    scheduleAutosave();
  }

  function palettesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]) return false;
    }
    return true;
  }

  function detectPalettePreset(pal) {
    var names = ['bssembler', 'grayscale', 'rainbow'];
    for (var i = 0; i < names.length; i++) {
      if (palettesEqual(pal, core.makePresetPalette(names[i], pal.length))) return names[i];
    }
    return null;
  }

  function applyTexpolySettings() {
    var nw = core.parseInteger($('tp-width').value, state.texpoly.width);
    var nh = core.parseInteger($('tp-height').value, state.texpoly.height);
    var nb = core.parseInteger($('tp-bpp').value, state.texpoly.bpp);
    if (!core.isValidTexpolySize(nw) || !core.isValidTexpolySize(nh) || [1, 2, 4, 8].indexOf(nb) < 0) {
      renderAll();
      return;
    }
    if (nw === state.texpoly.width && nh === state.texpoly.height && nb === state.texpoly.bpp) return;
    pushHistory();
    var t = state.texpoly;
    var oldW = t.width, oldH = t.height, oldData = t.data, oldPal = t.palette;
    var colors = 1 << nb;
    var base = core.makePresetPalette('bssembler', colors);
    var oldPreset = detectPalettePreset(oldPal);
    var newPal = [];
    if (oldPreset) {
      // Keep palette presets coherent when switching depth (e.g. built-in 16 -> black/white 2).
      newPal = core.makePresetPalette(oldPreset, colors);
    } else {
      for (var i = 0; i < colors; i++) {
        if (i < oldPal.length) newPal.push([oldPal[i][0], oldPal[i][1], oldPal[i][2]]);
        else newPal.push([base[i][0], base[i][1], base[i][2]]);
      }
    }
    var newData = new Uint8Array(nw * nh);
    var mask = colors - 1;
    var cw = Math.min(oldW, nw), ch = Math.min(oldH, nh);
    for (var y = 0; y < ch; y++) {
      for (var x = 0; x < cw; x++) {
        newData[y * nw + x] = oldData[y * oldW + x] & mask;
      }
    }
    t.width = nw; t.height = nh; t.bpp = nb;
    t.data = newData; t.palette = newPal;
    if (t.transparentIndex != null && t.transparentIndex >= colors) t.transparentIndex = null;
    t.drawIndex = Math.min(t.drawIndex, colors - 1);
    paletteSession = false;
    renderAll();
    scheduleAutosave();
  }

  function clearGrid() {
    pushHistory();
    getData().fill(0);
    commitImmediate();
  }

  function invertGrid() {
    pushHistory();
    var data = getData();
    if (state.mode === 'bmp') {
      for (var i = 0; i < data.length; i++) data[i] = data[i] ? 0 : 1;
    } else {
      var max = currentColors() - 1;
      for (var j = 0; j < data.length; j++) data[j] = max - data[j];
    }
    commitImmediate();
  }

  function toggleGrid() {
    state.view.grid = !state.view.grid;
    $('toggle-grid').checked = state.view.grid;
    renderEditorCanvas();
    scheduleAutosave();
  }

  function zoomBy(direction) {
    var d = getDims();
    var maxC = maxCellFor(d.w, d.h);
    var current = getCellSize();
    if (state.view.autoFit) {
      state.view.autoFit = false;
      state.view.cell = current;
    }
    var next;
    if (direction > 0) {
      next = current < 4 ? current + 1 : Math.max(current + 1, Math.round(current * 1.25));
    } else {
      next = current <= 4 ? current - 1 : Math.min(current - 1, Math.floor(current / 1.25));
    }
    state.view.cell = core.clamp(next, 1, maxC);
    state.view.autoFit = false;
    renderEditorCanvas();
    scheduleAutosave();
  }

  function zoomFit() {
    state.view.autoFit = true;
    renderEditorCanvas();
    scheduleAutosave();
  }

  // ---------------------------------------------------------------------------
  // Raster drawing primitives
  // ---------------------------------------------------------------------------

  function plot(data, w, h, x, y, value) {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    data[y * w + x] = value;
  }

  function drawLine(data, w, h, x0, y0, x1, y1, value) {
    var dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    var dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    var err = dx + dy;
    var guard = 0;
    while (guard++ < 100000) {
      plot(data, w, h, x0, y0, value);
      if (x0 === x1 && y0 === y1) break;
      var e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }

  function drawRect(data, w, h, x0, y0, x1, y1, value, filled) {
    var minX = Math.min(x0, x1), maxX = Math.max(x0, x1);
    var minY = Math.min(y0, y1), maxY = Math.max(y0, y1);
    if (filled) {
      for (var y = minY; y <= maxY; y++) {
        for (var x = minX; x <= maxX; x++) plot(data, w, h, x, y, value);
      }
    } else {
      for (var xx = minX; xx <= maxX; xx++) {
        plot(data, w, h, xx, minY, value);
        plot(data, w, h, xx, maxY, value);
      }
      for (var yy = minY; yy <= maxY; yy++) {
        plot(data, w, h, minX, yy, value);
        plot(data, w, h, maxX, yy, value);
      }
    }
  }

  function drawEllipse(data, w, h, x0, y0, x1, y1, value, filled) {
    var minX = Math.min(x0, x1), maxX = Math.max(x0, x1);
    var minY = Math.min(y0, y1), maxY = Math.max(y0, y1);
    if (minX === maxX || minY === maxY) {
      drawLine(data, w, h, minX, minY, maxX, maxY, value);
      return;
    }
    var rx = (maxX - minX) / 2, ry = (maxY - minY) / 2;
    var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    if (filled) {
      for (var y = minY; y <= maxY; y++) {
        var dy = (y - cy) / ry;
        var inside = 1 - dy * dy;
        if (inside < 0) inside = 0;
        var dx = Math.sqrt(inside) * rx;
        var xa = Math.round(cx - dx);
        var xb = Math.round(cx + dx);
        for (var x = xa; x <= xb; x++) plot(data, w, h, x, y, value);
      }
    } else {
      var steps = Math.max(64, Math.ceil(2 * Math.PI * Math.max(rx, ry) * 2));
      for (var i = 0; i < steps; i++) {
        var t = (i / steps) * Math.PI * 2;
        var px = Math.round(cx + rx * Math.cos(t));
        var py = Math.round(cy + ry * Math.sin(t));
        plot(data, w, h, px, py, value);
      }
    }
  }

  function floodFill(data, w, h, sx, sy, value) {
    var target = data[sy * w + sx];
    if (target === value) return;
    var stack = [sy * w + sx];
    while (stack.length) {
      var idx = stack.pop();
      if (data[idx] !== target) continue;
      data[idx] = value;
      var x = idx % w;
      var y = (idx - x) / w;
      if (x > 0) stack.push(idx - 1);
      if (x < w - 1) stack.push(idx + 1);
      if (y > 0) stack.push(idx - w);
      if (y < h - 1) stack.push(idx + w);
    }
  }

  // ---------------------------------------------------------------------------
  // Pointer interaction
  // ---------------------------------------------------------------------------

  function eventToCell(e, clamp) {
    var cv = $('editor-canvas');
    if (!cv) return null;
    var rect = cv.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    var d = getDims();
    var x = Math.floor((e.clientX - rect.left) / rect.width * d.w);
    var y = Math.floor((e.clientY - rect.top) / rect.height * d.h);
    var inside = x >= 0 && y >= 0 && x < d.w && y < d.h;
    if (clamp) {
      x = core.clamp(x, 0, d.w - 1);
      y = core.clamp(y, 0, d.h - 1);
      return { x: x, y: y, inside: inside };
    }
    return { x: x, y: y, inside: inside };
  }

  function effectiveValue(e, tool) {
    if (state.mode === 'bmp') {
      if (tool === 'eraser') return 0;
      if (e && e.button === 2) return 1 - state.bmp.drawBit;
      return state.bmp.drawBit;
    }
    if (tool === 'eraser') return 0;
    if (e && e.button === 2) return 0;
    return getDrawIndex();
  }

  function pickAt(x, y) {
    var d = getDims();
    var v = getData()[y * d.w + x];
    if (state.mode === 'bmp') setBmpDrawBit(v ? 1 : 0, false);
    else setDrawIndex(v, false);
  }

  function setStrokeCapture(cv, pointerId, on) {
    try {
      if (on) cv.setPointerCapture(pointerId);
      else if (cv.hasPointerCapture && cv.hasPointerCapture(pointerId)) cv.releasePointerCapture(pointerId);
    } catch (e) { /* ignore */ }
  }

  function applyStrokeShape(cx, cy) {
    if (!stroke) return;
    var d = getDims();
    var data = getData();
    data.set(stroke.base);
    if (stroke.tool === 'line') {
      drawLine(data, d.w, d.h, stroke.startX, stroke.startY, cx, cy, stroke.value);
    } else if (stroke.tool === 'rect') {
      drawRect(data, d.w, d.h, stroke.startX, stroke.startY, cx, cy, stroke.value, false);
    } else if (stroke.tool === 'rectFill') {
      drawRect(data, d.w, d.h, stroke.startX, stroke.startY, cx, cy, stroke.value, true);
    } else if (stroke.tool === 'ellipse') {
      drawEllipse(data, d.w, d.h, stroke.startX, stroke.startY, cx, cy, stroke.value, false);
    } else if (stroke.tool === 'ellipseFill') {
      drawEllipse(data, d.w, d.h, stroke.startX, stroke.startY, cx, cy, stroke.value, true);
    }
  }

  function cancelStroke(silent) {
    if (!stroke) return;
    var s = stroke;
    stroke = null;
    var cv = $('editor-canvas');
    setStrokeCapture(cv, s.pointerId, false);
    if (s.tool !== 'eyedropper' && s.base) {
      var data = getData();
      if (data.length === s.base.length) data.set(s.base);
      if (s.pushed) {
        var stack = history[state.mode];
        if (stack.undo.length) stack.undo.pop();
      }
      if (!silent) {
        renderEditorCanvas();
        if (lightTimer) { clearTimeout(lightTimer); lightTimer = 0; }
        renderPreviews();
        flushOutputs();
        updateStatusDims();
        updateStatusDraw();
        updateHistoryButtons();
      }
    }
  }

  function onPointerDown(e) {
    if (e.button !== 0 && e.button !== 2) return;
    var cell = eventToCell(e, false);
    if (!cell || !cell.inside) return;
    e.preventDefault();
    var cv = $('editor-canvas');
    var d = getDims();
    var data = getData();
    var tool = state.tool;

    if (tool === 'eyedropper') {
      stroke = { tool: 'eyedropper', pointerId: e.pointerId, button: e.button, base: data.slice(), pushed: false };
      setStrokeCapture(cv, e.pointerId, true);
      pickAt(cell.x, cell.y);
      updateHoverStatus(cell);
      return;
    }

    var value = effectiveValue(e, tool);

    if (tool === 'fill') {
      var fi = cell.y * d.w + cell.x;
      if (data[fi] === value) return;
      pushHistory();
      floodFill(data, d.w, d.h, cell.x, cell.y, value);
      commitImmediate();
      updateHoverStatus(cell);
      return;
    }

    pushHistory();
    stroke = {
      tool: tool, pointerId: e.pointerId, button: e.button, base: data.slice(), pushed: true,
      startX: cell.x, startY: cell.y, lastX: cell.x, lastY: cell.y, value: value
    };
    setStrokeCapture(cv, e.pointerId, true);
    if (tool === 'pencil' || tool === 'eraser') {
      data[cell.y * d.w + cell.x] = value;
    } else {
      applyStrokeShape(cell.x, cell.y);
    }
    renderEditorCanvas();
    updateHoverStatus(cell);
    scheduleLight();
    updateHistoryButtons();
  }

  function onPointerMove(e) {
    if (!stroke) {
      updateHoverStatus(eventToCell(e, false));
      return;
    }
    if (e.pointerId !== stroke.pointerId) return;
    var cell = eventToCell(e, true);
    if (!cell) return;
    e.preventDefault();
    if (stroke.tool === 'eyedropper') {
      if (cell.inside) pickAt(cell.x, cell.y);
      updateHoverStatus(cell);
      return;
    }
    var d = getDims();
    if (stroke.tool === 'pencil' || stroke.tool === 'eraser') {
      var data = getData();
      drawLine(data, d.w, d.h, stroke.lastX, stroke.lastY, cell.x, cell.y, stroke.value);
      stroke.lastX = cell.x;
      stroke.lastY = cell.y;
    } else {
      applyStrokeShape(cell.x, cell.y);
    }
    renderEditorCanvas();
    updateHoverStatus(cell);
    scheduleLight();
  }

  function onPointerUp(e) {
    if (!stroke || e.pointerId !== stroke.pointerId) return;
    var cv = $('editor-canvas');
    setStrokeCapture(cv, e.pointerId, false);
    var wasPicker = stroke.tool === 'eyedropper';
    stroke = null;
    if (wasPicker) {
      updateHistoryButtons();
      scheduleAutosave();
    } else {
      commitImmediate();
    }
  }

  function onPointerCancel(e) {
    if (!stroke || e.pointerId !== stroke.pointerId) return;
    cancelStroke(false);
    scheduleAutosave();
  }

  // ---------------------------------------------------------------------------
  // PNG import / export
  // ---------------------------------------------------------------------------

  function loadImageSource(file) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file).catch(function () { return loadViaImage(file); });
    }
    return loadViaImage(file);
  }

  function loadViaImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        resolve(img);
        setTimeout(function () { URL.revokeObjectURL(url); }, 200);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('Could not decode image'));
      };
      img.src = url;
    });
  }

  async function handlePngFile(file) {
    if (!file) return;
    setNote('png-import-msg', 'Reading ' + file.name + '…', 'info');
    try {
      var src = await loadImageSource(file);
      var iw = src.width || src.naturalWidth;
      var ih = src.height || src.naturalHeight;
      if (!iw || !ih) throw new Error('Image has no dimensions');
      var c = document.createElement('canvas');
      c.width = iw;
      c.height = ih;
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(src, 0, 0, iw, ih);
      if (src.close) src.close();
      var imgData = ctx.getImageData(0, 0, iw, ih);
      var msg = importImageData(imgData, file.name);
      setNote('png-import-msg', msg, 'ok');
      showToast('PNG imported');
    } catch (err) {
      setNote('png-import-msg', 'Import failed: ' + err.message, 'error');
      showToast('PNG import failed', true);
    }
  }

  function importImageData(imgData, fileName) {
    var img = imgData.data;
    var iw = imgData.width, ih = imgData.height;
    var mode = state.mode;
    var sizing = $('png-import-mode').value;
    state.importMode = sizing;
    var cur = getDims();
    var tw = cur.w, th = cur.h;
    var exact = false;

    if (sizing === 'exact') {
      if (mode === 'txcol') {
        if (iw !== 16 || ih !== 16) throw new Error('TXCOL grids are fixed 16×16 px; PNG is ' + iw + '×' + ih + ' px');
        tw = 16; th = 16;
      } else if (mode === 'bmp') {
        if (iw < 1 || iw > 255 || ih < 1 || ih > 255) throw new Error('BMP dimensions must be 1..255 px; PNG is ' + iw + '×' + ih + ' px');
        tw = iw; th = ih;
      } else {
        if (!core.isValidTexpolySize(iw) || !core.isValidTexpolySize(ih)) {
          throw new Error('TEXPOLY needs power-of-two dimensions from 2 to 256; PNG is ' + iw + '×' + ih + ' px. Use "Scale to grid" or a power-of-two PNG.');
        }
        tw = iw; th = ih;
      }
      exact = true;
    }

    var total = tw * th;
    var sxArr = new Int32Array(total);
    var syArr = new Int32Array(total);
    var valid = new Uint8Array(total);

    if (sizing === 'contain') {
      var scale = Math.min(tw / iw, th / ih);
      var dw = Math.max(1, Math.floor(iw * scale));
      var dh = Math.max(1, Math.floor(ih * scale));
      var ox = Math.floor((tw - dw) / 2);
      var oy = Math.floor((th - dh) / 2);
      for (var y = 0; y < th; y++) {
        for (var x = 0; x < tw; x++) {
          if (x < ox || x >= ox + dw || y < oy || y >= oy + dh) continue;
          var ux = x - ox, uy = y - oy;
          var idx = y * tw + x;
          sxArr[idx] = Math.min(iw - 1, Math.floor(ux * iw / dw));
          syArr[idx] = Math.min(ih - 1, Math.floor(uy * ih / dh));
          valid[idx] = 1;
        }
      }
    } else {
      for (var y2 = 0; y2 < th; y2++) {
        for (var x2 = 0; x2 < tw; x2++) {
          var idx2 = y2 * tw + x2;
          sxArr[idx2] = exact ? x2 : Math.min(iw - 1, Math.floor(x2 * iw / tw));
          syArr[idx2] = exact ? y2 : Math.min(ih - 1, Math.floor(y2 * ih / th));
          valid[idx2] = 1;
        }
      }
    }

    var methodSel = $('png-quantize').value || state.importMethod;
    state.importMethod = methodSel;
    var out = new Uint8Array(total);
    var detail;

    if (mode === 'bmp') {
      var threshold = core.clamp(state.threshold, 0, 255);
      var lum = new Float32Array(total);
      var opaque = new Uint8Array(total);
      for (var i = 0; i < total; i++) {
        if (!valid[i]) continue;
        var p = (syArr[i] * iw + sxArr[i]) * 4;
        if (img[p + 3] < 128) { opaque[i] = 0; continue; }
        opaque[i] = 1;
        lum[i] = 0.299 * img[p] + 0.587 * img[p + 1] + 0.114 * img[p + 2];
      }
      if (methodSel === 'dither') {
        for (var dy = 0; dy < th; dy++) {
          for (var dx = 0; dx < tw; dx++) {
            var di = dy * tw + dx;
            if (!opaque[di]) { out[di] = 0; continue; }
            var old = lum[di];
            var nv = old >= threshold ? 1 : 0;
            out[di] = nv;
            var err = old - (nv ? 255 : 0);
            if (dx + 1 < tw && opaque[di + 1]) lum[di + 1] += err * 7 / 16;
            if (dy + 1 < th) {
              if (dx > 0 && opaque[di + tw - 1]) lum[di + tw - 1] += err * 3 / 16;
              if (opaque[di + tw]) lum[di + tw] += err * 5 / 16;
              if (dx + 1 < tw && opaque[di + tw + 1]) lum[di + tw + 1] += err * 1 / 16;
            }
          }
        }
        detail = 'Floyd–Steinberg dither, threshold ' + threshold;
      } else {
        for (var ti = 0; ti < total; ti++) out[ti] = (opaque[ti] && lum[ti] >= threshold) ? 1 : 0;
        detail = 'brightness threshold ' + threshold;
      }
      pushHistory();
      if (exact) { state.bmp.width = tw; state.bmp.height = th; }
      state.bmp.data = out;
    } else {
      var pal = getPaletteRef();
      var colors = currentColors();
      var lumaMode = methodSel === 'luma';
      for (var pi = 0; pi < total; pi++) {
        if (!valid[pi]) continue;
        var pp = (syArr[pi] * iw + sxArr[pi]) * 4;
        if (img[pp + 3] < 128) { out[pi] = 0; continue; }
        var r = img[pp], g = img[pp + 1], b = img[pp + 2];
        if (lumaMode) {
          var l = 0.299 * r + 0.587 * g + 0.114 * b;
          out[pi] = core.clamp(Math.round(l / 255 * (colors - 1)), 0, colors - 1);
        } else {
          var best = 0, bestD = Infinity;
          for (var ci = 0; ci < colors; ci++) {
            var pc = pal[ci];
            var dr = r - pc[0], dg = g - pc[1], db = b - pc[2];
            var dist = dr * dr + dg * dg + db * db;
            if (dist < bestD) { bestD = dist; best = ci; }
          }
          out[pi] = best;
        }
      }
      detail = (lumaMode ? 'luminance → index' : 'nearest palette RGB') + ' (' + colors + ' colors)';
      pushHistory();
      if (mode === 'txcol') {
        state.txcol.data = out;
      } else {
        if (exact) { state.texpoly.width = tw; state.texpoly.height = th; }
        state.texpoly.data = out;
      }
    }

    paletteSession = false;
    renderAll();
    scheduleAutosave();
    var sizingLabel = sizing === 'exact' ? 'exact size' : sizing === 'contain' ? 'fit inside' : 'scaled to grid';
    return 'Imported ' + (fileName ? '"' + fileName + '" ' : '') + '(' + iw + '×' + ih + ' px) → ' + tw + '×' + th + ' grid, ' + sizingLabel + ', ' + detail + '.';
  }

  function buildExportCanvas(variant) {
    var c = document.createElement('canvas');
    if (state.mode === 'bmp') {
      var w = state.bmp.width, h = state.bmp.height;
      var px = state.bmp.data;
      var ink = core.hexToRgb(state.bmp.ink);
      c.width = w; c.height = h;
      var ctx = c.getContext('2d');
      var img = ctx.createImageData(w, h);
      var d = img.data;
      var opaque = variant !== 'bmp-transparent';
      for (var i = 0; i < w * h; i++) {
        var o = i * 4;
        if (px[i]) {
          d[o] = ink[0]; d[o + 1] = ink[1]; d[o + 2] = ink[2]; d[o + 3] = 255;
        } else if (opaque) {
          d[o] = 0; d[o + 1] = 0; d[o + 2] = 0; d[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      return c;
    }
    var w2, h2, pixels, palette, shade;
    if (state.mode === 'txcol') {
      w2 = 16; h2 = 16; pixels = state.txcol.data; palette = state.txcol.palette; shade = state.txcol.shade;
    } else {
      w2 = state.texpoly.width; h2 = state.texpoly.height; pixels = state.texpoly.data;
      palette = state.texpoly.palette; shade = state.texpoly.shade;
    }
    var pal = variant === 'shaded' ? core.shadePalette(palette, shade) : palette;
    var colors = pal.length;
    c.width = w2; c.height = h2;
    var ctx2 = c.getContext('2d');
    var img2 = ctx2.createImageData(w2, h2);
    var d2 = img2.data;
    for (var j = 0; j < w2 * h2; j++) {
      var idx = pixels[j];
      if (idx >= colors) idx = 0;
      var col = pal[idx];
      var o2 = j * 4;
      d2[o2] = col[0]; d2[o2 + 1] = col[1]; d2[o2 + 2] = col[2]; d2[o2 + 3] = 255;
    }
    ctx2.putImageData(img2, 0, 0);
    return c;
  }

  function pngBlobForVariant(variant) {
    return new Promise(function (resolve, reject) {
      try {
        var canvas = buildExportCanvas(variant);
        canvas.toBlob(function (blob) {
          if (blob) resolve(blob);
          else reject(new Error('PNG encoding failed'));
        }, 'image/png');
      } catch (err) {
        reject(err);
      }
    });
  }

  async function handlePngDownload(variant) {
    try {
      var blob = await pngBlobForVariant(variant);
      var mode = state.mode;
      var d = getDims();
      var name;
      if (mode === 'bmp') {
        name = variant === 'bmp-transparent'
          ? 'bitmap_' + d.w + 'x' + d.h + '_tex16-transparent.png'
          : 'bitmap_' + d.w + 'x' + d.h + '_bmp-opaque.png';
      } else if (mode === 'txcol') {
        name = variant === 'shaded' ? 'txcol_16x16_shade' + state.txcol.shade + '.png' : 'txcol_16x16.png';
      } else {
        name = variant === 'shaded'
          ? 'texpoly_' + d.w + 'x' + d.h + '_' + state.texpoly.bpp + 'bpp_shade' + state.texpoly.shade + '.png'
          : 'texpoly_' + d.w + 'x' + d.h + '_' + state.texpoly.bpp + 'bpp.png';
      }
      downloadBlob(name, blob);
      showToast('Downloaded ' + name);
    } catch (err) {
      showToast('PNG export failed: ' + err.message, true);
    }
  }

  async function handlePngCopy() {
    try {
      var variant = state.mode === 'bmp' ? 'bmp-transparent' : 'full';
      var blob = await pngBlobForVariant(variant);
      if (navigator.clipboard && typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        showToast('PNG copied to clipboard');
      } else {
        showToast('Image clipboard copy is not supported in this browser', true);
      }
    } catch (err) {
      showToast('Copy PNG failed: ' + err.message, true);
    }
  }

  // ---------------------------------------------------------------------------
  // BSROM import for TEXPOLY editing
  // ---------------------------------------------------------------------------

  // Find canonical TEXPOLY blocks inside imported banks so they can be picked as chips.
  function findTexpolyBlocks(rom) {
    var blocks = [];
    var maxBanks = Math.min(rom.order.length, 64);
    for (var bi = 0; bi < maxBanks; bi++) {
      var bank = rom.order[bi];
      var data = rom.banks.get(bank);
      for (var off = 0; off + 8 <= core.ROM_BANK_SIZE; off++) {
        var rawMode = data[off];
        if (rawMode & 0x7C) continue;
        var mode = rawMode & 3;
        var alphaEnabled = (rawMode & 0x80) !== 0;
        var lw = data[off + 1], lh = data[off + 2];
        if (lw < 1 || lw > 8 || lh < 1 || lh > 8) continue;
        if (!alphaEnabled && data[off + 3] !== 0) continue;
        if (data[off + 4] !== 8 || data[off + 5] !== 0) continue; // canonical paletteOffset = 8
        var bpp = mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : 8;
        var colors = 1 << bpp;
        if (alphaEnabled && data[off + 3] >= colors) continue;
        var dataOff = 8 + colors * 3;
        if ((data[off + 6] | (data[off + 7] << 8)) !== dataOff) continue;
        var rb = core.rowBytesFor(1 << lw, bpp);
        if (off + dataOff + rb * (1 << lh) > core.ROM_BANK_SIZE) continue;
        var parsed = core.parseTexpolyBlock(data, off);
        if (parsed.ok) {
          blocks.push({
            bank: bank, offset: off, width: parsed.width, height: parsed.height,
            bpp: parsed.bpp, blockBytes: parsed.blockBytes
          });
          if (blocks.length >= 64) return blocks;
        }
      }
    }
    return blocks;
  }

  async function handleBsromImport(file) {
    if (!file) return;
    try {
      var text = await file.text();
      var rom = core.parseBsrom(text);
      rom.fileName = file.name;
      rom.blocks = findTexpolyBlocks(rom);
      importedRom = rom;
      var wrap = $('tp-import-banks');
      if (rom.order.length === 0) {
        wrap.innerHTML = 'Parsed ' + escapeHtml(file.name) + ' — no non-empty banks (all-zero ROM).';
      } else if (rom.blocks.length > 0) {
        var blockChips = rom.blocks.map(function (b) {
          return '<button type="button" class="bank-chip" data-bank="' + b.bank + '" data-offset="' + b.offset +
            '" title="Read ' + b.width + '×' + b.height + ' ' + b.bpp + 'bpp block at bank ' + b.bank + ' offset ' + b.offset +
            '">bank ' + b.bank + ' @ ' + b.offset + ' · ' + b.width + '×' + b.height + ' ' + b.bpp + 'bpp</button>';
        }).join(' ');
        wrap.innerHTML = 'TEXPOLY blocks in ' + escapeHtml(file.name) + ': ' + blockChips;
      } else {
        var chips = rom.order.map(function (bank) {
          var len = core.effectiveBankLength(rom.banks.get(bank));
          return '<button type="button" class="bank-chip" data-bank="' + bank +
            '" title="Read a TEXPOLY block from bank ' + bank + ' at offset ' + state.texpoly.offset +
            '">bank ' + bank + ' · ' + len + ' B</button>';
        }).join(' ');
        wrap.innerHTML = 'Banks in ' + escapeHtml(file.name) + ': ' + chips + ' (no canonical TEXPOLY header found while scanning; use bank/offset fields).';
      }
      // Try the current bank/offset right away; if that fails, pick the first detected block.
      var res = readBlockFromImported();
      if (!res.ok && rom.blocks.length > 0) {
        var first = rom.blocks[0];
        state.texpoly.bank = first.bank;
        state.texpoly.offset = first.offset;
        $('tp-bank').value = String(first.bank);
        $('tp-offset').value = String(first.offset);
        res = readBlockFromImported();
      }
      if (res.ok) {
        setNote('tp-import-status', 'Loaded "' + file.name + '" · ' + res.message, 'ok');
      } else {
        flushOutputs();
        setNote('tp-import-status', 'Loaded "' + file.name + '". ' + res.error + ' Pick a bank chip / offset and click "Read block at bank/offset".', 'error');
      }
    } catch (err) {
      importedRom = null;
      $('tp-import-banks').innerHTML = '';
      setNote('tp-import-status', 'Import failed: ' + err.message, 'error');
    }
  }

  function readBlockFromImported() {
    if (!importedRom) return { ok: false, error: 'No .bsrom file imported yet.' };
    var bank = state.texpoly.bank;
    var offset = state.texpoly.offset;
    var bankData = importedRom.banks.get(bank);
    if (!bankData) {
      var avail = importedRom.order.length ? importedRom.order.join(', ') : 'none';
      return { ok: false, error: 'Bank ' + bank + ' is not present in ' + importedRom.fileName + ' (available banks: ' + avail + ').' };
    }
    var parsed = core.parseTexpolyBlock(bankData, offset);
    if (!parsed.ok) {
      return { ok: false, error: 'Bank ' + bank + ' @ ' + offset + ': ' + parsed.error + '.' };
    }
    pushHistory();
    state.texpoly.width = parsed.width;
    state.texpoly.height = parsed.height;
    state.texpoly.bpp = parsed.bpp;
    state.texpoly.data = parsed.pixels;
    state.texpoly.palette = parsed.palette;
    state.texpoly.transparentIndex = parsed.transparentIndex;
    state.texpoly.drawIndex = Math.min(state.texpoly.drawIndex, (1 << parsed.bpp) - 1);
    paletteSession = false;
    renderAll();
    scheduleAutosave();
    var canonicalPal = 8, canonicalData = 8 + parsed.colors * 3;
    var extra = '';
    if (parsed.paletteOffset !== canonicalPal || parsed.dataOffset !== canonicalData) {
      extra = ' (header offsets palette@' + parsed.paletteOffset + ', data@' + parsed.dataOffset + '; re-export uses canonical palette@8, data@' + canonicalData + ')';
    } else if (!parsed.alphaEnabled && parsed.reservedByte !== 0) {
      extra = ' (reserved header byte was ' + parsed.reservedByte + '; re-export writes 0)';
    } else if (parsed.alphaEnabled) {
      extra = ' (color key index ' + parsed.transparentIndex + ')';
    }
    return {
      ok: true, width: parsed.width, height: parsed.height, bpp: parsed.bpp, blockBytes: parsed.blockBytes,
      message: 'Read ' + parsed.width + '×' + parsed.height + ' ' + parsed.bpp + 'bpp TEXPOLY block (' + parsed.blockBytes + ' bytes) from bank ' + bank + ' @ ' + offset + extra + '.'
    };
  }

  // Keep numeric text inputs with their stored values, without destroying the current text while editing.
  function normalizeNumericInput(el, obj, key, min, max, def) {
    var n = core.parseInteger(el.value, NaN);
    if (!Number.isFinite(n)) n = def;
    n = core.clamp(n, min, max);
    obj[key] = n;
    el.value = String(n);
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function wireEvents() {
    // Mode tabs
    document.querySelectorAll('.mode-tab').forEach(function (btn) {
      btn.addEventListener('click', function () { setMode(btn.dataset.mode); });
    });

    // BMP size
    $('bmp-apply-size').addEventListener('click', applyBmpSize);
    ['bmp-width', 'bmp-height'].forEach(function (id) {
      $(id).addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); applyBmpSize(); }
      });
    });
    $('bmp-preset').addEventListener('change', function () {
      var v = $('bmp-preset').value;
      if (!v) return;
      var parts = v.split('x');
      $('bmp-width').value = parts[0];
      $('bmp-height').value = parts[1];
      applyBmpSize();
    });

    // TEXPOLY settings
    ['tp-width', 'tp-height', 'tp-bpp'].forEach(function (id) {
      $(id).addEventListener('change', applyTexpolySettings);
    });
    $('tp-transparent').addEventListener('change', function () {
      var t = state.texpoly;
      var raw = $('tp-transparent').value.trim();
      if (raw === '') {
        pushHistory();
        t.transparentIndex = null;
      } else {
        var n = core.parseInteger(raw, NaN);
        var colors = 1 << t.bpp;
        if (!Number.isFinite(n) || n < 0 || n >= colors) {
          $('tp-transparent').value = t.transparentIndex == null ? '' : String(t.transparentIndex);
          showToast('Color-key index must be an integer from 0 to ' + (colors - 1), true);
          return;
        }
        pushHistory();
        t.transparentIndex = n;
      }
      renderAll();
      scheduleAutosave();
    });

    // Bit controls
    $('bit-btn-0').addEventListener('click', function () { setBmpDrawBit(0); });
    $('bit-btn-1').addEventListener('click', function () { setBmpDrawBit(1); });
    $('swap-bit-btn').addEventListener('click', function () { setBmpDrawBit(1 - state.bmp.drawBit); });
    $('ink-color').addEventListener('input', function () {
      var rgb = core.parseHexColor($('ink-color').value);
      if (!rgb) return;
      state.bmp.ink = core.rgbToHex(rgb[0], rgb[1], rgb[2]);
      setText('ink-hex-label', state.bmp.ink.toLowerCase());
      renderEditorCanvas();
      scheduleLight();
      updateStatusDraw();
      scheduleAutosave();
    });

    // Palette presets + editor
    $('apply-palette-preset').addEventListener('click', function () {
      if (!isPaletteMode()) return;
      var name = $('palette-preset').value;
      var colors = currentColors();
      pushHistory();
      var pal = core.makePresetPalette(name, colors);
      if (state.mode === 'txcol') state.txcol.palette = pal;
      else state.texpoly.palette = pal;
      paletteSession = false;
      renderAll();
      scheduleAutosave();
      showToast('Applied palette preset: ' + $('palette-preset').options[$('palette-preset').selectedIndex].textContent);
    });

    var palWrap = $('palette-editor');
    palWrap.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('[data-action="select-index"]');
      if (!btn) return;
      setDrawIndex(Number(btn.dataset.index), false);
    });
    palWrap.addEventListener('input', function (e) {
      var t = e.target;
      if (t && t.matches && t.matches('input[data-pal-color]')) {
        if (!isPaletteMode()) return;
        var idx = Number(t.dataset.palColor);
        var rgb = core.parseHexColor(t.value);
        if (!rgb) return;
        if (!paletteSession) { pushHistory(); paletteSession = true; }
        getPaletteRef()[idx] = rgb;
        updatePaletteRow(idx);
        renderEditorCanvas();
        scheduleLight();
        updateStatusDraw();
        scheduleAutosave();
      }
    });
    palWrap.addEventListener('change', function (e) {
      var t = e.target;
      if (!t || !t.matches || !isPaletteMode()) return;
      if (t.matches('input[data-pal-color]')) {
        paletteSession = false;
        var cidx = Number(t.dataset.palColor);
        updatePaletteRow(cidx);
        renderEditorCanvas();
        flushLightNow();
        updateStatusDraw();
        scheduleAutosave();
      } else if (t.matches('input[data-pal-hex]')) {
        var hidx = Number(t.dataset.palHex);
        var rgb2 = core.parseHexColor(t.value);
        var pal = getPaletteRef();
        var cur = pal[hidx];
        if (!rgb2) {
          t.value = core.rgbToHex(cur[0], cur[1], cur[2]);
          paletteSession = false;
          return;
        }
        if (rgb2[0] !== cur[0] || rgb2[1] !== cur[1] || rgb2[2] !== cur[2]) {
          pushHistory();
          pal[hidx] = rgb2;
          paletteSession = false;
          updatePaletteRow(hidx);
          renderEditorCanvas();
          flushLightNow();
          updateStatusDraw();
          scheduleAutosave();
        } else {
          t.value = core.rgbToHex(cur[0], cur[1], cur[2]);
          paletteSession = false;
        }
      }
    });
    palWrap.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target && e.target.matches && e.target.matches('input[data-pal-hex]')) {
        e.preventDefault();
        e.target.blur();
      }
    });

    // Tools
    document.querySelectorAll('.tool-btn').forEach(function (btn) {
      btn.addEventListener('click', function () { setTool(btn.dataset.tool); });
    });
    $('btn-undo').addEventListener('click', undo);
    $('btn-redo').addEventListener('click', redo);
    $('btn-clear').addEventListener('click', clearGrid);
    $('btn-invert').addEventListener('click', invertGrid);

    // View
    $('toggle-grid').addEventListener('change', function () {
      state.view.grid = $('toggle-grid').checked;
      renderEditorCanvas();
      scheduleAutosave();
    });
    $('zoom-out').addEventListener('click', function () { zoomBy(-1); });
    $('zoom-in').addEventListener('click', function () { zoomBy(1); });
    $('zoom-fit').addEventListener('click', zoomFit);

    // PNG import controls
    $('png-import-btn').addEventListener('click', function () {
      var f = $('png-file');
      f.value = '';
      f.click();
    });
    $('png-file').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) handlePngFile(file);
    });
    $('png-import-mode').addEventListener('change', function () {
      state.importMode = $('png-import-mode').value;
      scheduleAutosave();
    });
    $('png-quantize').addEventListener('change', function () {
      state.importMethod = $('png-quantize').value;
      $('threshold-row').hidden = !(state.mode === 'bmp' && (state.importMethod === 'threshold' || state.importMethod === 'dither'));
      scheduleAutosave();
    });
    $('threshold').addEventListener('input', function () {
      state.threshold = core.clamp(core.parseInteger($('threshold').value, 128), 0, 255);
      setText('threshold-label', String(state.threshold));
      scheduleAutosave();
    });
    $('png-download-full').addEventListener('click', function () { handlePngDownload('full'); });
    $('png-download-shaded').addEventListener('click', function () { handlePngDownload('shaded'); });
    $('png-download-bmp').addEventListener('click', function () { handlePngDownload('bmp-opaque'); });
    $('png-download-tex').addEventListener('click', function () { handlePngDownload('bmp-transparent'); });
    $('png-copy').addEventListener('click', handlePngCopy);

    // Preview controls
    $('txcol-shade').addEventListener('input', function () {
      state.txcol.shade = core.clamp(core.parseInteger($('txcol-shade').value, 0), 0, 7);
      setText('txcol-shade-label', state.txcol.shade + ' · ' + SHADE_FACTORS[state.txcol.shade] + '/256');
      renderPreviews();
      scheduleAutosave();
    });
    $('tp-shade').addEventListener('input', function () {
      state.texpoly.shade = core.clamp(core.parseInteger($('tp-shade').value, 0), 0, 7);
      setText('tp-shade-label', state.texpoly.shade + ' · ' + SHADE_FACTORS[state.texpoly.shade] + '/256');
      renderPreviews();
      scheduleAutosave();
    });
    $('tp-tile').addEventListener('change', function () {
      state.texpoly.tiles = core.clamp(core.parseInteger($('tp-tile').value, 2), 1, 3);
      renderPreviews();
      scheduleAutosave();
    });

    function shadeFromStripClick(canvas, e, setter) {
      var rect = canvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      var logicalX = (e.clientX - rect.left) * (STRIP_W / rect.width);
      var idx = core.clamp(Math.floor(logicalX / STRIP_TILE_STEP), 0, 7);
      setter(idx);
    }
    $('preview-txcol-strip').addEventListener('click', function (e) {
      shadeFromStripClick($('preview-txcol-strip'), e, function (s) {
        state.txcol.shade = s;
        $('txcol-shade').value = String(s);
        setText('txcol-shade-label', s + ' · ' + SHADE_FACTORS[s] + '/256');
        renderPreviews();
        scheduleAutosave();
      });
    });
    $('preview-tp-strip').addEventListener('click', function (e) {
      shadeFromStripClick($('preview-tp-strip'), e, function (s) {
        state.texpoly.shade = s;
        $('tp-shade').value = String(s);
        setText('tp-shade-label', s + ' · ' + SHADE_FACTORS[s] + '/256');
        renderPreviews();
        scheduleAutosave();
      });
    });

    // Generic export config bindings
    BINDINGS.forEach(function (b) {
      var el = $(b.id);
      if (!el) return;
      el.addEventListener('input', function () {
        var n = core.parseInteger(el.value, NaN);
        if (Number.isFinite(n)) {
          b.get()[b.key] = core.clamp(n, b.min, b.max);
          scheduleLight();
          scheduleAutosave();
        }
      });
      el.addEventListener('change', function () {
        normalizeNumericInput(el, b.get(), b.key, b.min, b.max, b.def);
        flushOutputs();
        scheduleAutosave();
      });
    });
    $('tex16-include-init').addEventListener('change', function () {
      state.bmp.tex16.includeInit = $('tex16-include-init').checked;
      flushOutputs();
      scheduleAutosave();
    });

    // Generic copy buttons
    document.querySelectorAll('.copy-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var target = $(btn.dataset.copy);
        if (!target) return;
        var text = (typeof target.value === 'string') ? target.value : target.textContent;
        copyText(text, btn);
      });
    });

    // Generic text downloads
    document.querySelectorAll('[data-download]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var target = $(btn.dataset.download);
        if (!target) return;
        var text = (typeof target.value === 'string') ? target.value : target.textContent;
        var filename = btn.dataset.filename || 'download.txt';
        downloadText(filename, text, btn.dataset.mime || 'text/plain;charset=utf-8');
        showToast('Downloaded ' + filename);
      });
    });

    // Binary downloads
    $('dl-1bpp-bin').addEventListener('click', function () {
      if (state.mode !== 'bmp') return;
      var bytes = core.packBits1bppContinuous(state.bmp.data, state.bmp.width, state.bmp.height);
      var name = 'bitmap_' + state.bmp.width + 'x' + state.bmp.height + '_1bpp.bin';
      downloadBytes(name, bytes);
      showToast('Downloaded ' + name);
    });
    $('dl-txcol-bin').addEventListener('click', function () {
      if (state.mode !== 'txcol') return;
      var block = core.packTxcolBlock(state.txcol.data, state.txcol.palette);
      downloadBytes('txcol_16x16.bin', block);
      showToast('Downloaded txcol_16x16.bin');
    });
    $('dl-tp-bin').addEventListener('click', function () {
      if (state.mode !== 'texpoly') return;
      var t = state.texpoly;
      var built = core.buildTexpolyBlock({
        width: t.width, height: t.height, bpp: t.bpp, pixels: t.data, palette: t.palette,
        transparentIndex: t.transparentIndex == null ? null : t.transparentIndex
      });
      var name = 'texpoly_' + t.width + 'x' + t.height + '_' + t.bpp + 'bpp.bin';
      downloadBytes(name, built.bytes);
      showToast('Downloaded ' + name);
    });

    // BSROM import (TEXPOLY)
    $('tp-bsrom-pick').addEventListener('click', function () {
      var f = $('tp-bsrom-file');
      f.value = '';
      f.click();
    });
    $('tp-bsrom-file').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) handleBsromImport(file);
    });
    $('tp-read-block').addEventListener('click', function () {
      normalizeNumericInput($('tp-bank'), state.texpoly, 'bank', 0, 255, 0);
      normalizeNumericInput($('tp-offset'), state.texpoly, 'offset', 0, 65535, 0);
      var res = readBlockFromImported();
      if (res.ok) {
        setNote('tp-import-status', res.message, 'ok');
      } else {
        flushOutputs();
        setNote('tp-import-status', res.error, 'error');
      }
      scheduleAutosave();
    });
    $('tp-import-banks').addEventListener('click', function (e) {
      var chip = e.target.closest && e.target.closest('[data-bank]');
      if (!chip) return;
      state.texpoly.bank = core.clamp(core.parseInteger(chip.dataset.bank, 0), 0, 255);
      $('tp-bank').value = String(state.texpoly.bank);
      if (chip.dataset.offset != null) {
        state.texpoly.offset = core.clamp(core.parseInteger(chip.dataset.offset, 0), 0, 65535);
        $('tp-offset').value = String(state.texpoly.offset);
      }
      var res = readBlockFromImported();
      if (res.ok) {
        setNote('tp-import-status', res.message, 'ok');
      } else {
        flushOutputs();
        setNote('tp-import-status', res.error, 'error');
      }
      scheduleAutosave();
    });

    // Canvas pointer input
    var cv = $('editor-canvas');
    cv.addEventListener('pointerdown', onPointerDown);
    cv.addEventListener('pointermove', onPointerMove);
    cv.addEventListener('pointerup', onPointerUp);
    cv.addEventListener('pointercancel', onPointerCancel);
    cv.addEventListener('pointerleave', function () {
      if (!stroke) updateHoverStatus(null);
    });
    cv.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    // Keyboard shortcuts
    window.addEventListener('keydown', function (e) {
      var t = e.target;
      var tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
      var key = e.key;
      var lower = key.length === 1 ? key.toLowerCase() : key;
      var mod = e.ctrlKey || e.metaKey;
      if (mod && lower === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
        return;
      }
      if (mod && lower === 'y') { e.preventDefault(); redo(); return; }
      if (mod && lower === 's') { e.preventDefault(); saveStateNow(); showToast('Saved local state'); return; }
      if (mod || e.altKey) return;
      if (key === 'Escape') {
        if (stroke) { e.preventDefault(); cancelStroke(false); }
        return;
      }
      if (key === 'Delete' || key === 'Backspace') { e.preventDefault(); clearGrid(); return; }
      if (lower === 'b' || lower === 'p') { e.preventDefault(); setTool('pencil'); return; }
      if (lower === 'e') { e.preventDefault(); setTool('eraser'); return; }
      if (lower === 'l') { e.preventDefault(); setTool('line'); return; }
      if (lower === 'r') { e.preventDefault(); setTool(e.shiftKey ? 'rectFill' : 'rect'); return; }
      if (lower === 'o') { e.preventDefault(); setTool(e.shiftKey ? 'ellipseFill' : 'ellipse'); return; }
      if (lower === 'f') { e.preventDefault(); setTool('fill'); return; }
      if (lower === 'i') { e.preventDefault(); setTool('eyedropper'); return; }
      if (lower === 'x') {
        e.preventDefault();
        if (state.mode === 'bmp') setBmpDrawBit(1 - state.bmp.drawBit);
        return;
      }
      if (lower === 'g') { e.preventDefault(); toggleGrid(); return; }
      if (key === '[' || key === ']') {
        e.preventDefault();
        var dir = key === ']' ? 1 : -1;
        if (state.mode === 'bmp') setBmpDrawBit(1 - state.bmp.drawBit);
        else {
          var colors = currentColors();
          setDrawIndex(((getDrawIndex() + dir) % colors + colors) % colors, false);
        }
        return;
      }
      if (key === '+' || key === '=') { e.preventDefault(); zoomBy(1); return; }
      if (key === '-' || key === '_') { e.preventDefault(); zoomBy(-1); return; }
      if (key === '0') { e.preventDefault(); zoomFit(); return; }
    });

    // Responsive canvas re-fit + autosave on hide
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        resizeTimer = 0;
        renderEditorCanvas();
      }, 100);
    });
    window.addEventListener('pagehide', function () { saveStateNow(); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) saveStateNow();
    });
  }

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------

  // One-shot handoff from Sprite & Tile Studio / other helpers:
  // localStorage bsBitmapDrawerHandoff + ?handoff=1.
  function consumeSpriteStudioHandoff() {
    if (!/[?&]handoff=1(?:&|$)/.test(window.location.search)) return false;
    var raw;
    try { raw = localStorage.getItem('bsBitmapDrawerHandoff'); } catch (e) { return false; }
    if (!raw) return false;
    try { localStorage.removeItem('bsBitmapDrawerHandoff'); } catch (e) { /* ignore */ }
    var payload;
    try { payload = JSON.parse(raw); } catch (e) { return false; }
    if (!payload || payload.v !== 1 || !payload.mode || !Array.isArray(payload.pixels)) return false;
    var pal = [];
    if (Array.isArray(payload.palette)) {
      for (var i = 0; i < 16; i++) {
        pal.push(core.parseHexColor(payload.palette[i]) || core.parseHexColor(core.makePresetPalette('builtin', 16)[i]));
      }
    } else {
      pal = core.makePresetPalette('builtin', 16);
    }
    var pixels = payload.pixels;
    if (payload.mode === 'bmp') {
      var w = intInRange(payload.width, 1, 255, 1);
      var h = intInRange(payload.height, 1, 255, 1);
      if (pixels.length < w * h) return false;
      var data = new Uint8Array(w * h);
      for (var b = 0; b < data.length; b++) data[b] = pixels[b] ? 1 : 0;
      state.mode = 'bmp';
      state.bmp.width = w;
      state.bmp.height = h;
      state.bmp.data = data;
      state.bmp.drawBit = 1;
      state.bmp.ink = payload.ink || core.rgbToHex(pal[4][0], pal[4][1], pal[4][2]) || '#f2f5f9';
      history.bmp.undo = [];
      history.bmp.redo = [];
      state.view.autoFit = true;
      return true;
    }
    if (payload.mode === 'txcol') {
      if (pixels.length < 256) return false;
      var td = new Uint8Array(256);
      for (var t = 0; t < 256; t++) td[t] = intInRange(pixels[t], 0, 15, 0);
      state.mode = 'txcol';
      state.txcol.data = td;
      state.txcol.palette = pal.map(function (c) { return [c[0], c[1], c[2]]; });
      state.txcol.drawIndex = intInRange(state.txcol.drawIndex, 0, 15, 4);
      state.txcol.shade = 0;
      history.txcol.undo = [];
      history.txcol.redo = [];
      state.view.autoFit = true;
      return true;
    }
    if (payload.mode === 'texpoly') {
      var tw = intInRange(payload.width, 2, 256, 16);
      var th = intInRange(payload.height, 2, 256, 16);
      var tbpp = payload.bpp === 1 || payload.bpp === 2 || payload.bpp === 4 || payload.bpp === 8 ? payload.bpp : 4;
      if (!core.isValidTexpolySize(tw) || !core.isValidTexpolySize(th)) return false;
      if (pixels.length < tw * th) return false;
      var maxV = (1 << tbpp) - 1;
      var pd = new Uint8Array(tw * th);
      for (var p = 0; p < pd.length; p++) pd[p] = intInRange(pixels[p], 0, maxV, 0);
      state.mode = 'texpoly';
      state.texpoly.width = tw;
      state.texpoly.height = th;
      state.texpoly.bpp = tbpp;
      state.texpoly.data = pd;
      state.texpoly.palette = pal.map(function (c) { return [c[0], c[1], c[2]]; });
      state.texpoly.transparentIndex = null;
      state.texpoly.drawIndex = intInRange(state.texpoly.drawIndex, 0, maxV, 0);
      state.texpoly.shade = 0;
      history.texpoly.undo = [];
      history.texpoly.redo = [];
      state.view.autoFit = true;
      return true;
    }
    return false;
  }

  function init() {
    setAutosavePill('ready');
    var handoffLoaded = consumeSpriteStudioHandoff();
    wireEvents();
    renderAll();
    // If restored state had an unsupported importMethod for the current mode, sync already fixed it.
    // Re-apply view-dependent fit now that layout has been measured.
    renderEditorCanvas();
    if (handoffLoaded) {
      setNote('png-import-msg', 'Loaded from Sprite & Tile Studio handoff.', 'ok');
      showToast('Loaded Sprite & Tile Studio handoff');
      scheduleAutosave();
    } else {
      setNote('png-import-msg', 'Choose a PNG to map into the current grid.', 'info');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // Expose a tiny read-only-ish debug hook for automated browser checks (not required by the UI).
  window.BssAssetEditorDebug = {
    getState: function () { return state; },
    getDims: getDims,
    renderAll: renderAll,
    flushOutputs: flushOutputs,
    buildExportCanvas: buildExportCanvas
  };
})();
