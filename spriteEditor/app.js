/* Sprite & Tile Studio UI and interaction logic. */
(function () {
  'use strict';

  var Core = window.BssSpriteCore;
  var $ = function (id) { return document.getElementById(id); };

  if (!Core) {
    document.body.innerHTML = '<pre style="color:#ff9b9b;padding:20px;font:13px monospace">Failed to load sprite-core.js - make sure it sits next to app.js.</pre>';
    return;
  }

  var STORAGE_KEY = 'bsSpriteStudio.project.v1';
  var UI_KEY = 'bsSpriteStudio.ui.v1';
  var BMP_HANDOFF_KEY = 'bsBitmapDrawerHandoff';
  var ROM_HANDOFF_KEY = 'bsRomEditorHandoff';

  var TOOL_LABELS = {
    pencil: 'Pencil', eraser: 'Eraser', fill: 'Fill', line: 'Line',
    rect: 'Rect outline', rectFill: 'Filled rect', ellipse: 'Ellipse', picker: 'Picker'
  };
  var MAP_TOOL_LABELS = {
    paint: 'Paint', fill: 'Fill', rect: 'Fill rect', pick: 'Pick tile',
    entity: 'Place entity', spawn: 'Set spawn'
  };

  var EXPORT_KINDS = {
    'sprites-ram': {
      label: 'Sprite sheet RAM data + loader',
      desc: 'All sprite frames packed into compact RAM tables (frame data, frame offsets/lengths, durations, animation sequences) with a repeated put16 loader, .bsrom and .bin. 1bpp frames are TEX16-compatible continuous bitstreams; 2/4bpp frames are row-aligned.'
    },
    'sprites-texpoly': {
      label: 'Sprite frames as TEXPOLY blocks',
      desc: 'One TEXPOLY ROM texture block per frame (power-of-two 2..256 dimensions, 1/2/4bpp) with a block-address loader and manifest. Use the block addresses with TEXPOLY or TEXMESHDEF.'
    },
    'tileset-ram': {
      label: 'Tileset RAM data + loader',
      desc: 'Palette (48 bytes), packed tile pixels, and a 5-byte-per-tile table (offset, length, solid/door/wall flags) with a repeated put16 loader, .bsrom and .bin.'
    },
    'tileset-texpoly': {
      label: 'Tileset as TEXPOLY blocks',
      desc: 'One TEXPOLY block per tile for power-of-two tile sizes at 1/2/4bpp with a fixed block stride, loader snippet, .bsrom and .bin.'
    },
    'tileset-txcol': {
      label: 'Tileset as TXCOL blocks',
      desc: 'Fixed 16x16 4bpp tiles exported as 176-byte TXCOL blocks (48 palette bytes + 128 packed pixel bytes), one per tile, with a fixed 176-byte stride.'
    },
    'map-ram': {
      label: 'Tilemap data + loader',
      desc: 'Map cells, 5-byte entity records (x16 u16, y16 u16, type u8) and a 5-byte spawn record with a loader snippet, .bsrom and .bin. Pair with a tileset export for tile pixels and flags.'
    },
    'raycaster': {
      label: 'Raycaster map + entities + wall textures',
      desc: 'Raycaster-ready layout: row-major map bytes, 3-byte entity records (x16, y16, type), TXCOL wall-texture blocks, Q8.8 spawn coordinates and address constants. Matches the data shapes used by examples/raycaster.bs.'
    }
  };

  var STAT_LABELS = {
    dataBytes: 'Data bytes',
    ramBase: 'RAM base',
    ramEnd: 'RAM end',
    romBank: 'ROM bank',
    romOffset: 'ROM offset',
    ramRows: 'RAM rows',
    frameCount: 'Frames',
    frameDataBytes: 'Frame data bytes',
    frameTableOffset: 'Frame table offset',
    durationTableOffset: 'Durations offset',
    animationTableOffset: 'Animations offset',
    animationCount: 'Animations',
    spriteWidth: 'Sprite width',
    spriteHeight: 'Sprite height',
    spriteBpp: 'Sprite bpp',
    blockBytes: 'Block bytes',
    blockOffset: 'Block offset',
    tileCount: 'Tiles',
    tileDataStart: 'Tile data start',
    tileDataBytes: 'Tile data bytes',
    tileTableOffset: 'Tile table offset',
    tileWidth: 'Tile width',
    tileHeight: 'Tile height',
    tileBpp: 'Tile bpp',
    mapWidth: 'Map width',
    mapHeight: 'Map height',
    mapBytes: 'Map bytes',
    cellsLength: 'Map cell bytes',
    entityCount: 'Entities',
    entityOffset: 'Entity offset',
    entityBytes: 'Entity bytes',
    entityLength: 'Entity bytes',
    spawnOffset: 'Spawn offset',
    entityRecords: 'Entity records',
    wallTextureCount: 'Wall textures',
    wallTextureBytes: 'Wall texture bytes',
    spawnPx: 'Spawn px (Q8.8)',
    spawnPy: 'Spawn py (Q8.8)',
    spawnAngle: 'Spawn angle',
  };

  var defaultUi = {
    mode: 'sprites',
    spriteFrameId: null,
    spriteAnimId: null,
    tileIndex: 0,
    entityId: null,
    spriteTool: 'pencil',
    tileTool: 'pencil',
    mapTool: 'paint',
    mapBrush: 1,
    mapEntityType: 1,
    spriteZoom: 24,
    tileZoom: 24,
    mapZoom: 24,
    gridSprite: true,
    gridTile: true,
    gridMap: true,
    spriteColor: 1,
    tileColor: 4,
    exportKind: 'sprites-ram',
    exportBase: 3200,
    exportBank: 0,
    exportRomOffset: 0,
    importSliceMode: 'grid',
    importAlpha: 128,
    importCols: 4,
    importRows: 1,
    importSpacing: 0,
    importMarginX: 0,
    importMarginY: 0,
    importMarginEnd: 0,
    importMergeGap: 0,
    importReplace: true
  };

  function loadProject() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return Core.normalizeProject(JSON.parse(raw));
    } catch (e) { /* fall back to demo */ }
    return Core.createDemoProject();
  }

  function loadUi() {
    var out = Object.assign({}, defaultUi);
    try {
      var raw = localStorage.getItem(UI_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        if (saved && typeof saved === 'object') {
          Object.keys(defaultUi).forEach(function (k) {
            if (saved[k] !== undefined) out[k] = saved[k];
          });
        }
      }
    } catch (e) { /* defaults */ }
    if (!EXPORT_KINDS[out.exportKind]) out.exportKind = 'sprites-ram';
    if (['sprites', 'tileset', 'map', 'export'].indexOf(out.mode) < 0) out.mode = 'sprites';
    if (['pencil', 'eraser', 'fill', 'line', 'rect', 'rectFill', 'ellipse', 'picker'].indexOf(out.spriteTool) < 0) out.spriteTool = 'pencil';
    if (['pencil', 'eraser', 'fill', 'line', 'rect', 'rectFill', 'ellipse', 'picker'].indexOf(out.tileTool) < 0) out.tileTool = 'pencil';
    if (!MAP_TOOL_LABELS[out.mapTool]) out.mapTool = 'paint';
    if (out.importSliceMode !== 'grid' && out.importSliceMode !== 'auto') out.importSliceMode = 'grid';
    out.exportBase = Core.asInt(out.exportBase, 3200, 0, 65535);
    out.exportBank = Core.asInt(out.exportBank, 0, 0, 255);
    out.exportRomOffset = Core.asInt(out.exportRomOffset, 0, 0, 65535);
    out.spriteZoom = Core.asInt(out.spriteZoom, 24, 4, 64);
    out.tileZoom = Core.asInt(out.tileZoom, 24, 4, 64);
    out.mapZoom = Core.asInt(out.mapZoom, 24, 6, 64);
    out.mapEntityType = Core.asInt(out.mapEntityType, 1, 1, 255);
    return out;
  }

  var project = loadProject();
  var ui = loadUi();

  var undoStack = [];
  var redoStack = [];
  var undoTag = null;
  var undoTime = 0;
  var autosaveTimer = null;
  var exportTimer = null;
  var currentExport = null;
  var pixelStroke = null;
  var mapStroke = null;
  var toastTimer = null;
  var preview = {
    playing: false,
    animId: null,
    framePos: 0,
    started: 0,
    raf: 0,
    lastKey: ''
  };
  var importState = {
    target: 'sprites',
    image: null,
    imageData: null,
    width: 0,
    height: 0,
    filename: '',
    slices: null,
    sliceMeta: null,
    previewUrl: null
  };

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function fmtCell(v16) {
    var s = (v16 / 16).toFixed(2);
    return s.replace(/\.?0+$/, '') || '0';
  }

  function fmtBytes(n) {
    return Number(n).toLocaleString('en-US');
  }

  function downloadBlob(filename, blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function downloadText(filename, text, mime) {
    downloadBlob(filename, new Blob([text], { type: mime || 'text/plain;charset=utf-8' }));
  }

  function downloadBytes(filename, bytes, mime) {
    downloadBlob(filename, new Blob([bytes], { type: mime || 'application/octet-stream' }));
  }

  function copyTextFallback(text) {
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
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast('Copied to clipboard');
      }, function () {
        if (copyTextFallback(text)) showToast('Copied to clipboard');
        else showToast('Could not copy to clipboard', true);
      });
    } else if (copyTextFallback(text)) {
      showToast('Copied to clipboard');
    } else {
      showToast('Could not copy to clipboard', true);
    }
  }

  function showToast(message, isError) {
    var el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('err', !!isError);
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 2200);
  }

  function setAutosavePill(text, cls) {
    var el = $('autosave-state');
    if (!el) return;
    el.textContent = text;
    el.className = 'pill' + (cls ? ' ' + cls : '');
  }

  function updateUndoButtons() {
    var u = $('btn-undo'), r = $('btn-redo');
    if (u) u.disabled = undoStack.length === 0;
    if (r) r.disabled = redoStack.length === 0;
  }

  function checkpoint(tag) {
    var now = Date.now();
    if (tag && tag === undoTag && now - undoTime < 700) {
      undoTime = now;
      return;
    }
    undoStack.push(JSON.stringify(project));
    if (undoStack.length > 100) undoStack.shift();
    redoStack = [];
    undoTag = tag || null;
    undoTime = now;
    updateUndoButtons();
  }

  function clearHistory() {
    undoStack = [];
    redoStack = [];
    undoTag = null;
    updateUndoButtons();
  }

  function saveUiPrefs() {
    try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch (e) { /* ignore */ }
  }

  function saveNow() {
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
      localStorage.setItem(UI_KEY, JSON.stringify(ui));
      setAutosavePill('Saved in browser', '');
    } catch (e) {
      setAutosavePill('Save failed', 'error');
      showToast('Could not autosave project in localStorage', true);
    }
  }

  function scheduleSave() {
    setAutosavePill('Saving...', 'saving');
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(saveNow, 300);
  }

  function scheduleExport(delay) {
    clearTimeout(exportTimer);
    exportTimer = setTimeout(function () {
      exportTimer = null;
      if (ui.mode === 'export') generateExport();
    }, delay == null ? 120 : delay);
  }

  function currentFrame() {
    return Core.findFrame(project, ui.spriteFrameId) || project.sprite.frames[0];
  }

  function currentAnimation() {
    return Core.findAnimation(project, ui.spriteAnimId) || project.sprite.animations[0];
  }

  function currentTile() {
    return project.tileset.tiles[clamp(ui.tileIndex, 0, project.tileset.tiles.length - 1)];
  }

  function currentEntity() {
    return ui.entityId ? Core.findEntity(project, ui.entityId) : null;
  }

  function validateSelections() {
    if (!Core.findFrame(project, ui.spriteFrameId)) {
      ui.spriteFrameId = project.sprite.frames[0] ? project.sprite.frames[0].id : null;
    }
    if (!Core.findAnimation(project, ui.spriteAnimId)) {
      ui.spriteAnimId = project.sprite.animations[0] ? project.sprite.animations[0].id : null;
    }
    ui.tileIndex = clamp(Core.asInt(ui.tileIndex, 0, 0, project.tileset.tiles.length - 1), 0, project.tileset.tiles.length - 1);
    ui.mapBrush = clamp(Core.asInt(ui.mapBrush, 0, 0, project.tileset.tiles.length - 1), 0, project.tileset.tiles.length - 1);
    if (ui.entityId && !Core.findEntity(project, ui.entityId)) ui.entityId = null;
    var spriteColors = 1 << project.sprite.bpp;
    var tileColors = 1 << project.tileset.bpp;
    ui.spriteColor = clamp(Core.asInt(ui.spriteColor, 1, 0, spriteColors - 1), 0, spriteColors - 1);
    ui.tileColor = clamp(Core.asInt(ui.tileColor, tileColors - 1, 0, tileColors - 1), 0, tileColors - 1);
  }

  function markDirty(opts) {
    renderAll();
    scheduleSave();
    if (ui.mode === 'export' || (opts && opts.export)) scheduleExport();
  }

  // ---------------------------------------------------------------------------
  // Undo / redo / project files
  // ---------------------------------------------------------------------------

  function undo() {
    if (!undoStack.length) return;
    stopPreview();
    redoStack.push(JSON.stringify(project));
    try {
      project = Core.normalizeProject(JSON.parse(undoStack.pop()));
    } catch (e) {
      showToast('Undo history was malformed', true);
      return;
    }
    undoTag = null;
    validateSelections();
    renderAll();
    scheduleSave();
    scheduleExport();
    updateUndoButtons();
    showToast('Undo');
  }

  function redo() {
    if (!redoStack.length) return;
    stopPreview();
    undoStack.push(JSON.stringify(project));
    try {
      project = Core.normalizeProject(JSON.parse(redoStack.pop()));
    } catch (e) {
      showToast('Redo history was malformed', true);
      return;
    }
    undoTag = null;
    validateSelections();
    renderAll();
    scheduleSave();
    scheduleExport();
    updateUndoButtons();
    showToast('Redo');
  }

  function replaceProject(next, message) {
    stopPreview();
    project = Core.normalizeProject(next);
    clearHistory();
    validateSelections();
    renderAll();
    saveNow();
    scheduleExport(0);
    showToast(message || 'Project loaded');
  }

  function saveProjectFile() {
    saveNow();
    var file = Core.slugify(project.title, 'assets') + '.bssprites.json';
    downloadText(file, JSON.stringify(project, null, 2) + '\n', 'application/json;charset=utf-8');
    showToast('Saved ' + file);
  }

  function importProjectText(text) {
    var raw;
    try { raw = JSON.parse(text); } catch (e) {
      showToast('Could not read project: not valid JSON', true);
      return false;
    }
    if (!raw || typeof raw !== 'object' || !raw.sprite || !raw.tileset || !raw.map) {
      showToast('Could not read project: missing sprite, tileset or map data', true);
      return false;
    }
    replaceProject(raw, 'Project loaded');
    return true;
  }

  function newProject() {
    if (!window.confirm('Start a new empty project? The current project is autosaved and can also be downloaded with Save .json.')) return;
    replaceProject(Core.createProject(), 'New project started');
  }

  function loadDemoProject() {
    if (!window.confirm('Load the built-in Crystal Vault demo project? The current project can also be downloaded with Save .json.')) return;
    replaceProject(Core.createDemoProject(), 'Demo project loaded');
  }

  // ---------------------------------------------------------------------------
  // Mode switching
  // ---------------------------------------------------------------------------

  function setMode(mode) {
    if (['sprites', 'tileset', 'map', 'export'].indexOf(mode) < 0) mode = 'sprites';
    if (ui.mode === 'sprites' && mode !== 'sprites') stopPreview();
    ui.mode = mode;
    validateSelections();
    renderAll();
    saveUiPrefs();
    if (mode === 'export') generateExport();
  }

  function syncModeDom() {
    var tabs = document.querySelectorAll('.mode-tab');
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].dataset.mode === ui.mode;
      tabs[i].classList.toggle('active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    var names = ['sprites', 'tileset', 'map', 'export'];
    for (i = 0; i < names.length; i++) {
      var el = $('workspace-' + names[i]);
      if (el) el.classList.toggle('hidden', names[i] !== ui.mode);
    }
  }

  function renderAll() {
    validateSelections();
    syncModeDom();
    updateUndoButtons();
    renderSprites();
    renderTileset();
    renderPalette();
    renderMap();
    if (ui.mode === 'export') renderExportControls();
  }

  // ---------------------------------------------------------------------------
  // Palette card
  // ---------------------------------------------------------------------------

  function paletteContext(card) {
    var ws = card.closest ? card.closest('.workspace') : null;
    return ws && ws.id === 'workspace-tileset' ? 'tileset' : 'sprites';
  }

  function paletteMax(ctx) { return 1 << (ctx === 'tileset' ? project.tileset.bpp : project.sprite.bpp); }
  function paletteActive(ctx) { return ctx === 'tileset' ? ui.tileColor : ui.spriteColor; }
  function setPaletteActive(ctx, idx) {
    if (ctx === 'tileset') ui.tileColor = idx; else ui.spriteColor = idx;
  }

  function renderPalette() {
    var cards = document.querySelectorAll('[data-palette-card]');
    for (var ci = 0; ci < cards.length; ci++) {
      var card = cards[ci];
      var ctx = paletteContext(card);
      var maxColors = paletteMax(ctx);
      var active = clamp(paletteActive(ctx), 0, maxColors - 1);
      var swatches = '';
      for (var i = 0; i < 16; i++) {
        var unused = i >= maxColors;
        swatches += '<button type="button" class="palette-swatch' + (i === active ? ' active' : '') + (unused ? ' unused' : '') +
          '" data-index="' + i + '" style="background:' + project.palette[i] + '" title="Index ' + i + ' ' + project.palette[i] +
          (unused ? ' (unused at current depth)' : '') + '"><span class="swatch-index">' + i + '</span></button>';
      }
      var editor = card.querySelector('[data-palette-editor]');
      if (editor) editor.innerHTML = swatches;
      var badge = card.querySelector('[data-palette-badge]');
      if (badge) badge.textContent = maxColors + ' colors';
      var activeEl = card.querySelector('[data-palette-active]');
      if (activeEl) activeEl.textContent = active + ' (' + project.palette[active] + ')';
      var colorInput = card.querySelector('.palette-color');
      if (colorInput) colorInput.value = project.palette[active];
      var hexInput = card.querySelector('.palette-hex');
      if (hexInput && document.activeElement !== hexInput) hexInput.value = project.palette[active];
      var hint = card.querySelector('[data-palette-hint]');
      if (hint) hint.textContent = 'First ' + maxColors + ' entries are active at ' + (ctx === 'tileset' ? project.tileset.bpp : project.sprite.bpp) +
        'bpp. Click a swatch to draw with it; the color picker or hex field edits that palette entry for the whole project.';
      var preset = card.querySelector('.palette-preset');
      if (preset && document.activeElement !== preset) {
        // Keep select stable; applying is explicit.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Pixel rendering and editing
  // ---------------------------------------------------------------------------

  function paletteCss() {
    var rgb = Core.paletteRgb(project.palette);
    return rgb.map(function (c) { return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')'; });
  }

  function drawChecker(ctx, w, h, size) {
    size = size || 8;
    for (var y = 0; y < h; y += size) {
      for (var x = 0; x < w; x += size) {
        ctx.fillStyle = (((x / size) + (y / size)) & 1) ? '#22323f' : '#192630';
        ctx.fillRect(x, y, size, size);
      }
    }
  }

  function pixelsToCanvas(pixels, w, h, paletteRgbArr, transparentZero) {
    var c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    var ctx = c.getContext('2d');
    var img = ctx.createImageData(w, h);
    for (var i = 0; i < w * h; i++) {
      var v = pixels[i] | 0;
      if (transparentZero && v === 0) {
        img.data[i * 4 + 3] = 0;
      } else {
        var col = paletteRgbArr[v] || [0, 0, 0];
        img.data[i * 4] = col[0];
        img.data[i * 4 + 1] = col[1];
        img.data[i * 4 + 2] = col[2];
        img.data[i * 4 + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  function pixelEditorInfo(which) {
    if (which === 'sprite') {
      var frame = currentFrame();
      if (!frame) return null;
      return {
        which: 'sprite',
        canvas: $('sprite-canvas'),
        pixels: frame.pixels,
        width: project.sprite.width,
        height: project.sprite.height,
        bpp: project.sprite.bpp,
        maxColors: 1 << project.sprite.bpp,
        color: ui.spriteColor,
        tool: ui.spriteTool,
        zoom: ui.spriteZoom,
        grid: ui.gridSprite,
        transparentZero: true,
        statusPos: $('sprite-status-pos'),
        statusValue: $('sprite-status-value'),
        statusDims: $('sprite-status-dims'),
        zoomLabel: $('sprite-zoom-label'),
        title: $('sprite-canvas-title')
      };
    }
    var tile = currentTile();
    if (!tile) return null;
    return {
      which: 'tile',
      canvas: $('tile-canvas'),
      pixels: tile.pixels,
      width: project.tileset.tileWidth,
      height: project.tileset.tileHeight,
      bpp: project.tileset.bpp,
      maxColors: 1 << project.tileset.bpp,
      color: ui.tileColor,
      tool: ui.tileTool,
      zoom: ui.tileZoom,
      grid: ui.gridTile,
      transparentZero: false,
      statusPos: $('tile-status-pos'),
      statusValue: $('tile-status-value'),
      statusDims: $('tile-status-dims'),
      zoomLabel: $('tile-zoom-label'),
      title: $('tile-canvas-title')
    };
  }

  function renderPixelCanvas(which) {
    var info = pixelEditorInfo(which);
    if (!info) return;
    var cv = info.canvas;
    if (!cv) return;
    var maxDim = Math.max(info.width, info.height);
    var zoom = Math.max(1, Math.min(info.zoom, Math.floor(1536 / Math.max(1, maxDim))));
    cv.width = info.width * zoom;
    cv.height = info.height * zoom;
    var ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    drawChecker(ctx, cv.width, cv.height, Math.max(8, zoom * 2));
    var pal = Core.paletteRgb(project.palette);
    var src = pixelsToCanvas(info.pixels, info.width, info.height, pal, info.transparentZero);
    ctx.drawImage(src, 0, 0, info.width * zoom, info.height * zoom);
    if (info.grid && zoom >= 4) {
      ctx.lineWidth = 1;
      for (var x = 0; x <= info.width; x++) {
        ctx.strokeStyle = (x % 8 === 0 && info.width >= 16) ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.12)';
        ctx.beginPath();
        ctx.moveTo(x * zoom + 0.5, 0);
        ctx.lineTo(x * zoom + 0.5, cv.height);
        ctx.stroke();
      }
      for (var y = 0; y <= info.height; y++) {
        ctx.strokeStyle = (y % 8 === 0 && info.height >= 16) ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.12)';
        ctx.beginPath();
        ctx.moveTo(0, y * zoom + 0.5);
        ctx.lineTo(cv.width, y * zoom + 0.5);
        ctx.stroke();
      }
    }
    if (info.zoomLabel) info.zoomLabel.textContent = 'x' + zoom;
    if (info.statusDims) {
      info.statusDims.textContent = info.width + 'x' + info.height + ' ' + info.bpp + 'bpp x' + zoom + ' - ' +
        Core.packedBytesFor(info.width, info.height, info.bpp) + ' B/' + (which === 'sprite' ? 'frame' : 'tile');
    }
  }

  function drawPixelThumb(canvas, pixels, w, h, bpp, transparentZero) {
    if (!canvas) return;
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    var pal = Core.paletteRgb(project.palette);
    var src = pixelsToCanvas(pixels, w, h, pal, transparentZero);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(src, 0, 0);
  }

  function eventToPixel(which, e) {
    var info = pixelEditorInfo(which);
    if (!info || !info.canvas) return null;
    var rect = info.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    var fx = (e.clientX - rect.left) / rect.width;
    var fy = (e.clientY - rect.top) / rect.height;
    if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) return null;
    return {
      x: clamp(Math.floor(fx * info.width), 0, info.width - 1),
      y: clamp(Math.floor(fy * info.height), 0, info.height - 1)
    };
  }

  function plotPixel(pixels, w, h, x, y, value) {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    pixels[y * w + x] = value;
  }

  function linePixels(pixels, w, h, x0, y0, x1, y1, value) {
    var dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    var dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    var err = dx + dy;
    for (;;) {
      plotPixel(pixels, w, h, x0, y0, value);
      if (x0 === x1 && y0 === y1) break;
      var e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }

  function rectPixels(pixels, w, h, x0, y0, x1, y1, value, fill) {
    var ax = Math.min(x0, x1), bx = Math.max(x0, x1);
    var ay = Math.min(y0, y1), by = Math.max(y0, y1);
    for (var y = ay; y <= by; y++) {
      for (var x = ax; x <= bx; x++) {
        if (fill || x === ax || x === bx || y === ay || y === by) plotPixel(pixels, w, h, x, y, value);
      }
    }
  }

  function ellipsePixels(pixels, w, h, x0, y0, x1, y1, value, fill) {
    var ax = Math.min(x0, x1), bx = Math.max(x0, x1);
    var ay = Math.min(y0, y1), by = Math.max(y0, y1);
    var cx = (ax + bx) / 2, cy = (ay + by) / 2;
    var rx = (bx - ax) / 2 + 0.5, ry = (by - ay) / 2 + 0.5;
    if (rx <= 0.5 || ry <= 0.5) {
      linePixels(pixels, w, h, x0, y0, x1, y1, value);
      return;
    }
    function inside(x, y) {
      var dx = (x - cx) / rx;
      var dy = (y - cy) / ry;
      return dx * dx + dy * dy <= 1;
    }
    for (var y = ay; y <= by; y++) {
      for (var x = ax; x <= bx; x++) {
        if (!inside(x, y)) continue;
        if (fill || !inside(x - 1, y) || !inside(x + 1, y) || !inside(x, y - 1) || !inside(x, y + 1)) {
          plotPixel(pixels, w, h, x, y, value);
        }
      }
    }
  }

  function floodFillPixels(pixels, w, h, x, y, value) {
    var target = pixels[y * w + x];
    if (target === value) return;
    var stack = [[x, y]];
    while (stack.length) {
      var pt = stack.pop();
      var px = pt[0], py = pt[1];
      if (px < 0 || py < 0 || px >= w || py >= h) continue;
      var idx = py * w + px;
      if (pixels[idx] !== target) continue;
      pixels[idx] = value;
      stack.push([px + 1, py], [px - 1, py], [px, py + 1], [px, py - 1]);
    }
  }

  function restorePixels(pixels, base) {
    for (var i = 0; i < base.length; i++) pixels[i] = base[i];
  }

  function applyShape(info, stroke, x, y) {
    restorePixels(info.pixels, stroke.basePixels);
    if (stroke.tool === 'line') linePixels(info.pixels, info.width, info.height, stroke.startX, stroke.startY, x, y, stroke.value);
    else if (stroke.tool === 'rect') rectPixels(info.pixels, info.width, info.height, stroke.startX, stroke.startY, x, y, stroke.value, false);
    else if (stroke.tool === 'rectFill') rectPixels(info.pixels, info.width, info.height, stroke.startX, stroke.startY, x, y, stroke.value, true);
    else if (stroke.tool === 'ellipse') ellipsePixels(info.pixels, info.width, info.height, stroke.startX, stroke.startY, x, y, stroke.value, false);
  }

  function finishPixelStroke(cancelled) {
    var s = pixelStroke;
    pixelStroke = null;
    if (!s) return;
    if (cancelled) {
      var info = pixelEditorInfo(s.which);
      if (info) {
        restorePixels(info.pixels, s.basePixels);
        renderPixelCanvas(s.which);
      }
      return;
    }
    renderAll();
    scheduleSave();
    scheduleExport();
    if (s.which === 'sprite') renderAnimPreview();
  }

  function onPixelPointerDown(which, e) {
    if (e.button !== 0 && e.button !== 2) return;
    var info = pixelEditorInfo(which);
    if (!info) return;
    var p = eventToPixel(which, e);
    if (!p) return;
    e.preventDefault();
    if (info.canvas.focus) info.canvas.focus({ preventScroll: true });
    var idx = p.y * info.width + p.x;
    if (info.tool === 'picker') {
      if (e.button === 0) {
        var picked = clamp(info.pixels[idx] | 0, 0, info.maxColors - 1);
        setPaletteActive(which, picked);
        renderPalette();
        renderPixelCanvas(which);
        updateHoverStatus(which, p.x, p.y);
        saveUiPrefs();
      }
      return;
    }
    var value = e.button === 2 ? 0 : clamp(info.color, 0, info.maxColors - 1);
    var tool = info.tool;
    if (e.button === 2) tool = 'pencil';
    if (tool === 'eraser') { value = 0; tool = 'pencil'; }
    checkpoint();
    pixelStroke = {
      which: which, tool: tool, value: value,
      startX: p.x, startY: p.y, lastX: p.x, lastY: p.y,
      basePixels: info.pixels.slice()
    };
    if (tool === 'pencil') {
      plotPixel(info.pixels, info.width, info.height, p.x, p.y, value);
      renderPixelCanvas(which);
      updateHoverStatus(which, p.x, p.y);
    } else if (tool === 'fill') {
      floodFillPixels(info.pixels, info.width, info.height, p.x, p.y, value);
      finishPixelStroke(false);
    } else if (tool === 'line' || tool === 'rect' || tool === 'rectFill' || tool === 'ellipse') {
      applyShape(info, pixelStroke, p.x, p.y);
      renderPixelCanvas(which);
      updateHoverStatus(which, p.x, p.y);
    } else {
      finishPixelStroke(false);
    }
  }

  function updateHoverStatus(which, x, y) {
    var info = pixelEditorInfo(which);
    if (!info) return;
    if (info.statusPos) info.statusPos.textContent = 'x: ' + x + ', y: ' + y;
    if (info.statusValue && x >= 0 && y >= 0) info.statusValue.textContent = 'index: ' + (info.pixels[y * info.width + x] | 0);
  }

  function onWindowPointerMove(e) {
    if (pixelStroke) {
      var info = pixelEditorInfo(pixelStroke.which);
      if (!info) { pixelStroke = null; return; }
      var p = eventToPixel(pixelStroke.which, e);
      if (!p) return;
      if (p.x === pixelStroke.lastX && p.y === pixelStroke.lastY) return;
      if (pixelStroke.tool === 'pencil') {
        linePixels(info.pixels, info.width, info.height, pixelStroke.lastX, pixelStroke.lastY, p.x, p.y, pixelStroke.value);
      } else {
        applyShape(info, pixelStroke, p.x, p.y);
      }
      pixelStroke.lastX = p.x;
      pixelStroke.lastY = p.y;
      renderPixelCanvas(pixelStroke.which);
      updateHoverStatus(pixelStroke.which, p.x, p.y);
      return;
    }
    if (mapStroke) {
      var mp = eventToMap(mapStroke.target, e);
      if (!mp) return;
      if (mapStroke.tool === 'paint') {
        if (mp.x !== mapStroke.lastX || mp.y !== mapStroke.lastY) {
          mapLineCells(mapStroke.lastX, mapStroke.lastY, mp.x, mp.y, mapStroke.value);
          mapStroke.lastX = mp.x;
          mapStroke.lastY = mp.y;
        }
      } else if (mapStroke.tool === 'rect') {
        restorePixels(project.map.cells, mapStroke.baseCells);
        mapFillRect(mapStroke.startX, mapStroke.startY, mp.x, mp.y, mapStroke.value);
        mapStroke.lastX = mp.x;
        mapStroke.lastY = mp.y;
      }
      renderMapCanvas();
      updateMapStatus(mp.x, mp.y);
    }
  }

  function onWindowPointerUp() {
    if (pixelStroke) finishPixelStroke(false);
    if (mapStroke) finishMapStroke();
  }

  // ---------------------------------------------------------------------------
  // Sprites workspace
  // ---------------------------------------------------------------------------

  function drawAnimFrame(frame) {
    var canvas = $('anim-preview');
    if (!canvas || !frame) return;
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawChecker(ctx, canvas.width, canvas.height, 16);
    var pal = Core.paletteRgb(project.palette);
    var src = pixelsToCanvas(frame.pixels, project.sprite.width, project.sprite.height, pal, true);
    var scale = Math.max(1, Math.floor(Math.min(canvas.width, canvas.height) / Math.max(project.sprite.width, project.sprite.height)));
    var dw = project.sprite.width * scale;
    var dh = project.sprite.height * scale;
    var dx = Math.floor((canvas.width - dw) / 2);
    var dy = Math.floor((canvas.height - dh) / 2);
    ctx.drawImage(src, dx, dy, dw, dh);
  }

  function updatePreviewButtons() {
    var play = $('anim-play'), stop = $('anim-stop');
    if (play) play.textContent = preview.playing ? 'Pause animation' : 'Play animation';
    if (stop) stop.disabled = !preview.playing;
  }

  function renderAnimPreview() {
    var anim = currentAnimation();
    var info = $('anim-preview-info');
    if (!anim) {
      if (info) info.textContent = 'No animation';
      return;
    }
    if (preview.playing) {
      var frames = anim.frames.map(function (id) { return Core.findFrame(project, id); }).filter(Boolean);
      if (frames.length) {
        var idx = clamp(preview.framePos, 0, frames.length - 1);
        drawAnimFrame(frames[idx]);
        if (info) info.textContent = 'Playing ' + anim.name + ' - frame ' + (idx + 1) + '/' + frames.length;
      }
    } else {
      var first = anim.frames.length ? Core.findFrame(project, anim.frames[0]) : currentFrame();
      drawAnimFrame(first || currentFrame());
      if (info) info.textContent = 'Stopped - ' + anim.name + ' - ' + anim.frames.length + ' entries';
    }
    updatePreviewButtons();
  }

  function startPreview() {
    var anim = currentAnimation();
    if (!anim || !anim.frames.length) {
      showToast('Add at least one frame to the animation', true);
      return;
    }
    stopPreview(true);
    preview.playing = true;
    preview.animId = anim.id;
    preview.framePos = 0;
    preview.started = performance.now();
    preview.lastKey = '';
    updatePreviewButtons();
    preview.raf = requestAnimationFrame(previewTick);
  }

  function previewTick(now) {
    if (!preview.playing) return;
    var anim = Core.findAnimation(project, preview.animId);
    if (!anim || !anim.frames.length) { stopPreview(); return; }
    var frames = anim.frames.map(function (id) { return Core.findFrame(project, id); }).filter(Boolean);
    if (!frames.length) { stopPreview(); return; }
    var total = 0, i;
    for (i = 0; i < frames.length; i++) total += frames[i].duration;
    var elapsed = now - preview.started;
    if (!anim.loop && elapsed >= total) {
      preview.playing = false;
      preview.raf = 0;
      preview.framePos = frames.length - 1;
      drawAnimFrame(frames[preview.framePos]);
      updatePreviewButtons();
      var info = $('anim-preview-info');
      if (info) info.textContent = 'Finished ' + anim.name + ' - ' + frames.length + ' entries';
      return;
    }
    var t = ((elapsed % total) + total) % total;
    var acc = 0;
    var idx = 0;
    for (i = 0; i < frames.length; i++) {
      acc += frames[i].duration;
      if (t < acc) { idx = i; break; }
      idx = i;
    }
    preview.framePos = idx;
    var key = anim.id + ':' + idx;
    if (key !== preview.lastKey) {
      preview.lastKey = key;
      drawAnimFrame(frames[idx]);
      var info2 = $('anim-preview-info');
      if (info2) info2.textContent = 'Playing ' + anim.name + ' - frame ' + (idx + 1) + '/' + frames.length;
    }
    preview.raf = requestAnimationFrame(previewTick);
  }

  function stopPreview(silent) {
    if (preview.raf) cancelAnimationFrame(preview.raf);
    preview.raf = 0;
    var wasPlaying = preview.playing;
    preview.playing = false;
    updatePreviewButtons();
    if (wasPlaying && !silent) renderAnimPreview();
    else if (wasPlaying && silent) updatePreviewButtons();
  }

  function renderSprites() {
    var s = project.sprite;
    var projectTitle = $('project-title');
    if (projectTitle && document.activeElement !== projectTitle) projectTitle.value = project.title;
    var sw = $('sprite-width'), sh = $('sprite-height'), sb = $('sprite-bpp');
    if (sw && document.activeElement !== sw) sw.value = s.width;
    if (sh && document.activeElement !== sh) sh.value = s.height;
    if (sb && document.activeElement !== sb) sb.value = String(s.bpp);
    if ($('sprite-sheet-summary')) $('sprite-sheet-summary').textContent = s.frames.length + ' frames - ' + s.animations.length + ' anims';
    if ($('sprite-size-info')) {
      $('sprite-size-info').textContent = s.width + 'x' + s.height + 'px - ' + s.bpp + 'bpp - ' +
        Core.packedBytesFor(s.width, s.height, s.bpp) + ' bytes/frame (' +
        (s.bpp === 1 ? 'continuous MSB-first' : 'row-aligned MSB-first') + ')';
    }
    var frame = currentFrame();
    var frameName = $('sprite-frame-name'), frameDur = $('sprite-frame-duration');
    if (frame) {
      if (frameName && document.activeElement !== frameName) frameName.value = frame.name;
      if (frameDur && document.activeElement !== frameDur) frameDur.value = frame.duration;
      if ($('sprite-canvas-title')) $('sprite-canvas-title').textContent = 'Frame ' + (Core.frameIndex(project, frame.id) + 1) + ' - ' + frame.name;
    }
    var grid = $('sprite-grid');
    if (grid) grid.checked = !!ui.gridSprite;
    var toolBtns = document.querySelectorAll('#sprite-tools .tool-btn');
    for (var i = 0; i < toolBtns.length; i++) {
      var on = toolBtns[i].dataset.tool === ui.spriteTool;
      toolBtns[i].classList.toggle('active', on);
      toolBtns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if ($('sprite-tool-label')) $('sprite-tool-label').textContent = TOOL_LABELS[ui.spriteTool] || ui.spriteTool;

    // frame list
    var list = $('frame-list');
    if (list) {
      var html = '';
      s.frames.forEach(function (f, idx) {
        html += '<button type="button" class="frame-item' + (f.id === ui.spriteFrameId ? ' active' : '') + '" data-frame-id="' + esc(f.id) + '" role="option" aria-selected="' + (f.id === ui.spriteFrameId ? 'true' : 'false') + '">' +
          '<canvas class="frame-thumb" data-thumb-frame="' + esc(f.id) + '"></canvas>' +
          '<span><span class="frame-item-name">' + esc(f.name) + '</span><span class="frame-item-meta">' + f.duration + ' ms</span></span>' +
          '<span class="frame-item-index">#' + (idx + 1) + '</span></button>';
      });
      list.innerHTML = html;
      s.frames.forEach(function (f) {
        var cv = list.querySelector('[data-thumb-frame="' + (window.CSS && CSS.escape ? CSS.escape(f.id) : f.id) + '"]');
        if (cv) drawPixelThumb(cv, f.pixels, s.width, s.height, s.bpp, true);
      });
    }
    if ($('frame-count')) $('frame-count').textContent = s.frames.length + ' / 255';
    if ($('sprite-frame-del')) $('sprite-frame-del').disabled = s.frames.length <= 1;

    // animation controls
    var anim = currentAnimation();
    var animSel = $('anim-select');
    if (animSel) {
      var opts = '';
      s.animations.forEach(function (a) {
        opts += '<option value="' + esc(a.id) + '">' + esc(a.name) + ' (' + a.frames.length + ')</option>';
      });
      animSel.innerHTML = opts;
      if (anim) animSel.value = anim.id;
    }
    if (anim) {
      var an = $('anim-name'), al = $('anim-loop');
      if (an && document.activeElement !== an) an.value = anim.name;
      if (al) al.checked = !!anim.loop;
      var seq = $('anim-sequence');
      if (seq) {
        if (!anim.frames.length) {
          seq.innerHTML = '<div class="anim-empty">No frames in this animation. Click "Add current frame".</div>';
        } else {
          var sh = '';
          anim.frames.forEach(function (fid, idx) {
            var fr = Core.findFrame(project, fid);
            sh += '<div class="anim-item" data-seq-index="' + idx + '">' +
              '<span class="anim-item-index">' + idx + '</span>' +
              '<span class="anim-item-name">' + esc(fr ? fr.name : '(missing)') + '</span>' +
              '<span class="anim-item-ms">' + (fr ? fr.duration : 0) + ' ms</span>' +
              '<button type="button" class="btn tiny" data-seq-action="up" title="Move up">^</button>' +
              '<button type="button" class="btn tiny" data-seq-action="down" title="Move down">v</button>' +
              '<button type="button" class="btn tiny" data-seq-action="remove" title="Remove from animation">x</button></div>';
          });
          seq.innerHTML = sh;
        }
      }
      if ($('anim-del')) $('anim-del').disabled = s.animations.length <= 1;
    }
    if ($('anim-count')) $('anim-count').textContent = s.animations.length + ' / 255';

    renderPixelCanvas('sprite');
    if (!preview.playing) renderAnimPreview();
  }

  function applySpriteSize() {
    var newW = Core.asInt($('sprite-width').value, project.sprite.width, 1, Core.MAX_SPRITE_DIM);
    var newH = Core.asInt($('sprite-height').value, project.sprite.height, 1, Core.MAX_SPRITE_DIM);
    if (newW === project.sprite.width && newH === project.sprite.height) {
      $('sprite-width').value = newW;
      $('sprite-height').value = newH;
      return;
    }
    checkpoint('sprite-size');
    var oldW = project.sprite.width, oldH = project.sprite.height;
    project.sprite.frames.forEach(function (f) {
      f.pixels = Core.resizePixels(f.pixels, oldW, oldH, newW, newH, 0);
    });
    project.sprite.width = newW;
    project.sprite.height = newH;
    markDirty();
  }

  function applySpriteBpp() {
    var bpp = Number($('sprite-bpp').value);
    if (Core.BPPS.indexOf(bpp) < 0 || bpp === project.sprite.bpp) return;
    checkpoint('sprite-bpp');
    project.sprite.bpp = bpp;
    var maxV = (1 << bpp) - 1;
    project.sprite.frames.forEach(function (f) {
      for (var i = 0; i < f.pixels.length; i++) f.pixels[i] = Math.min(f.pixels[i], maxV);
    });
    validateSelections();
    markDirty();
  }

  // ---------------------------------------------------------------------------
  // Tileset workspace
  // ---------------------------------------------------------------------------

  function renderTileRepeatPreview() {
    var cv = $('tile-repeat-preview');
    var tile = currentTile();
    if (!cv || !tile) return;
    var ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, cv.width, cv.height);
    drawChecker(ctx, cv.width, cv.height, 16);
    var tw = project.tileset.tileWidth, th = project.tileset.tileHeight;
    var pal = Core.paletteRgb(project.palette);
    var src = pixelsToCanvas(tile.pixels, tw, th, pal, false);
    var scale = Math.max(1, Math.floor(cv.width / (3 * Math.max(tw, th))));
    var dw = tw * scale, dh = th * scale;
    var startX = Math.floor((cv.width - dw * 3) / 2);
    var startY = Math.floor((cv.height - dh * 3) / 2);
    for (var r = 0; r < 3; r++) {
      for (var c = 0; c < 3; c++) {
        ctx.drawImage(src, startX + c * dw, startY + r * dh, dw, dh);
      }
    }
    var flags = [];
    if (tile.solid) flags.push('solid');
    if (tile.door) flags.push('door');
    if (tile.wall) flags.push('wall texture');
    if ($('tile-preview-info')) {
      $('tile-preview-info').textContent = 'Tile ' + ui.tileIndex + ' "' + tile.name + '" - ' + Core.packedBytesFor(tw, th, project.tileset.bpp) +
        ' B/tile' + (flags.length ? ' - ' + flags.join(', ') : '');
    }
  }

  function renderTileset() {
    var t = project.tileset;
    var twSel = $('tile-width'), thSel = $('tile-height'), tbSel = $('tile-bpp');
    if (twSel && document.activeElement !== twSel) {
      if (!Array.prototype.some.call(twSel.options, function (o) { return Number(o.value) === t.tileWidth; })) {
        var o = document.createElement('option'); o.value = String(t.tileWidth); o.textContent = String(t.tileWidth); twSel.appendChild(o);
      }
      twSel.value = String(t.tileWidth);
    }
    if (thSel && document.activeElement !== thSel) {
      if (!Array.prototype.some.call(thSel.options, function (o) { return Number(o.value) === t.tileHeight; })) {
        var o2 = document.createElement('option'); o2.value = String(t.tileHeight); o2.textContent = String(t.tileHeight); thSel.appendChild(o2);
      }
      thSel.value = String(t.tileHeight);
    }
    if (tbSel && document.activeElement !== tbSel) tbSel.value = String(t.bpp);
    if ($('tile-set-summary')) $('tile-set-summary').textContent = t.tiles.length + ' tiles - ' + (1 << t.bpp) + ' colors';
    if ($('tile-size-info')) {
      $('tile-size-info').textContent = t.tileWidth + 'x' + t.tileHeight + 'px - ' + t.bpp + 'bpp - ' +
        Core.packedBytesFor(t.tileWidth, t.tileHeight, t.bpp) + ' B/tile (' +
        (t.bpp === 1 ? 'continuous MSB-first' : 'row-aligned MSB-first') + ')';
    }
    var tile = currentTile();
    if (tile) {
      var tn = $('tile-name');
      if (tn && document.activeElement !== tn) tn.value = tile.name;
      var ts = $('tile-solid'), td = $('tile-door'), twall = $('tile-wall');
      if (ts) ts.checked = !!tile.solid;
      if (td) td.checked = !!tile.door;
      if (twall) twall.checked = !!tile.wall;
      if ($('tile-canvas-title')) $('tile-canvas-title').textContent = 'Tile ' + ui.tileIndex + ' - ' + tile.name;
    }
    var grid = $('tile-grid');
    if (grid) grid.checked = !!ui.gridTile;
    var toolBtns = document.querySelectorAll('#tile-tools .tool-btn');
    for (var i = 0; i < toolBtns.length; i++) {
      var on = toolBtns[i].dataset.tool === ui.tileTool;
      toolBtns[i].classList.toggle('active', on);
      toolBtns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if ($('tile-tool-label')) $('tile-tool-label').textContent = TOOL_LABELS[ui.tileTool] || ui.tileTool;

    var list = $('tile-list');
    if (list) {
      var html = '';
      t.tiles.forEach(function (tl, idx) {
        var chips = '';
        if (tl.solid) chips += '<span class="flag-chip">S</span>';
        if (tl.door) chips += '<span class="flag-chip door">D</span>';
        if (tl.wall) chips += '<span class="flag-chip wall">W</span>';
        html += '<button type="button" class="tile-item' + (idx === ui.tileIndex ? ' active' : '') + '" data-tile-index="' + idx + '" role="option" aria-selected="' + (idx === ui.tileIndex ? 'true' : 'false') + '">' +
          '<span class="tile-item-flags">' + chips + '</span>' +
          '<canvas data-tile-thumb="' + idx + '"></canvas>' +
          '<span class="tile-item-name">' + esc(tl.name) + '</span>' +
          '<span class="tile-item-index">#' + idx + '</span></button>';
      });
      list.innerHTML = html;
      t.tiles.forEach(function (tl, idx) {
        var cv = list.querySelector('[data-tile-thumb="' + idx + '"]');
        if (cv) drawPixelThumb(cv, tl.pixels, t.tileWidth, t.tileHeight, t.bpp, false);
      });
    }
    if ($('tile-count')) $('tile-count').textContent = t.tiles.length + ' / 256';
    if ($('tile-del')) $('tile-del').disabled = ui.tileIndex <= 0 || t.tiles.length <= 1;
    renderPixelCanvas('tile');
    renderTileRepeatPreview();
  }

  function applyTileSize() {
    var newW = Core.asInt($('tile-width').value, project.tileset.tileWidth, 2, Core.MAX_TILE_DIM);
    var newH = Core.asInt($('tile-height').value, project.tileset.tileHeight, 2, Core.MAX_TILE_DIM);
    if (newW === project.tileset.tileWidth && newH === project.tileset.tileHeight) return;
    checkpoint('tile-size');
    var oldW = project.tileset.tileWidth, oldH = project.tileset.tileHeight;
    project.tileset.tiles.forEach(function (tile) {
      tile.pixels = Core.resizePixels(tile.pixels, oldW, oldH, newW, newH, 0);
    });
    project.tileset.tileWidth = newW;
    project.tileset.tileHeight = newH;
    markDirty();
  }

  function applyTileBpp() {
    var bpp = Number($('tile-bpp').value);
    if (Core.BPPS.indexOf(bpp) < 0 || bpp === project.tileset.bpp) return;
    checkpoint('tile-bpp');
    project.tileset.bpp = bpp;
    var maxV = (1 << bpp) - 1;
    project.tileset.tiles.forEach(function (tile) {
      for (var i = 0; i < tile.pixels.length; i++) tile.pixels[i] = Math.min(tile.pixels[i], maxV);
    });
    validateSelections();
    markDirty();
  }

  // ---------------------------------------------------------------------------
  // Map workspace
  // ---------------------------------------------------------------------------

  function renderMapCanvas() {
    var cv = $('map-canvas');
    if (!cv) return;
    var map = project.map;
    var maxDim = Math.max(map.width, map.height);
    var zoom = Math.max(6, Math.min(ui.mapZoom, Math.floor(2048 / Math.max(1, maxDim))));
    var cw = map.width * zoom, ch = map.height * zoom;
    if (cv.width !== cw) cv.width = cw;
    if (cv.height !== ch) cv.height = ch;
    var ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = '#0c141c';
    ctx.fillRect(0, 0, cw, ch);
    var pal = Core.paletteRgb(project.palette);
    var tw = project.tileset.tileWidth, th = project.tileset.tileHeight;
    var tileCache = project.tileset.tiles.map(function (tile) {
      return pixelsToCanvas(tile.pixels, tw, th, pal, false);
    });
    for (var y = 0; y < map.height; y++) {
      for (var x = 0; x < map.width; x++) {
        var idx = map.cells[y * map.width + x] | 0;
        var tileCanvas = tileCache[idx];
        if (tileCanvas) ctx.drawImage(tileCanvas, x * zoom, y * zoom, zoom, zoom);
        else {
          ctx.fillStyle = '#101820';
          ctx.fillRect(x * zoom, y * zoom, zoom, zoom);
        }
      }
    }
    if (ui.gridMap) {
      ctx.lineWidth = 1;
      for (var gx = 0; gx <= map.width; gx++) {
        ctx.strokeStyle = gx % 4 === 0 ? 'rgba(255,255,255,0.32)' : 'rgba(255,255,255,0.14)';
        ctx.beginPath();
        ctx.moveTo(gx * zoom + 0.5, 0);
        ctx.lineTo(gx * zoom + 0.5, ch);
        ctx.stroke();
      }
      for (var gy = 0; gy <= map.height; gy++) {
        ctx.strokeStyle = gy % 4 === 0 ? 'rgba(255,255,255,0.32)' : 'rgba(255,255,255,0.14)';
        ctx.beginPath();
        ctx.moveTo(0, gy * zoom + 0.5);
        ctx.lineTo(cw, gy * zoom + 0.5);
        ctx.stroke();
      }
    }
    // entities
    var entityColors = { 1: '#ffd166', 2: '#6abfc6', 3: '#ff7b86', 4: '#c792ea', 5: '#9ae29b' };
    map.entities.forEach(function (ent) {
      var ex = (ent.x16 / 16) * zoom;
      var ey = (ent.y16 / 16) * zoom;
      var r = Math.max(5, zoom * 0.34);
      var col = entityColors[ent.type] || '#9bd7ff';
      ctx.beginPath();
      ctx.arc(ex, ey, r, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.lineWidth = ent.id === ui.entityId ? 3 : 1.5;
      ctx.strokeStyle = ent.id === ui.entityId ? '#ffffff' : '#081018';
      ctx.stroke();
      if (ent.id === ui.entityId) {
        ctx.beginPath();
        ctx.arc(ex, ey, r + 4, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255,255,255,0.8)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.fillStyle = '#081018';
      ctx.font = 'bold ' + Math.max(8, Math.round(r * 1.05)) + 'px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(ent.type), ex, ey + 0.5);
    });
    // spawn marker
    var sx = (map.spawn.x16 / 16) * zoom;
    var sy = (map.spawn.y16 / 16) * zoom;
    var ang = (map.spawn.angle / 256) * Math.PI * 2;
    var len = Math.max(12, zoom * 0.65);
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(len, 0);
    ctx.lineTo(-len * 0.15, -len * 0.45);
    ctx.lineTo(len * 0.15, 0);
    ctx.lineTo(-len * 0.15, len * 0.45);
    ctx.closePath();
    ctx.fillStyle = '#55e0c0';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#06211c';
    ctx.stroke();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(4, zoom * 0.24), 0, Math.PI * 2);
    ctx.strokeStyle = '#d7fff6';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function mapCellFromEvent(e) {
    var cv = $('map-canvas');
    if (!cv) return null;
    var rect = cv.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    var fx = (e.clientX - rect.left) / rect.width;
    var fy = (e.clientY - rect.top) / rect.height;
    if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) return null;
    var map = project.map;
    var x = clamp(Math.floor(fx * map.width), 0, map.width - 1);
    var y = clamp(Math.floor(fy * map.height), 0, map.height - 1);
    var x16 = clamp(Math.floor(fx * map.width * 16), 0, map.width * 16 - 1);
    var y16 = clamp(Math.floor(fy * map.height * 16), 0, map.height * 16 - 1);
    return { x: x, y: y, x16: x16, y16: y16 };
  }

  function mapSet(x, y, value) {
    if (x < 0 || y < 0 || x >= project.map.width || y >= project.map.height) return;
    project.map.cells[y * project.map.width + x] = value;
  }

  function mapLineCells(x0, y0, x1, y1, value) {
    var dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    var dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    var err = dx + dy;
    for (;;) {
      mapSet(x0, y0, value);
      if (x0 === x1 && y0 === y1) break;
      var e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  }

  function mapFillRect(x0, y0, x1, y1, value) {
    var ax = Math.min(x0, x1), bx = Math.max(x0, x1);
    var ay = Math.min(y0, y1), by = Math.max(y0, y1);
    for (var y = ay; y <= by; y++) {
      for (var x = ax; x <= bx; x++) mapSet(x, y, value);
    }
  }

  function mapFloodFill(x, y, value) {
    var map = project.map;
    var w = map.width, h = map.height;
    var target = map.cells[y * w + x];
    if (target === value) return;
    var stack = [[x, y]];
    while (stack.length) {
      var pt = stack.pop();
      var px = pt[0], py = pt[1];
      if (px < 0 || py < 0 || px >= w || py >= h) continue;
      var idx = py * w + px;
      if (map.cells[idx] !== target) continue;
      map.cells[idx] = value;
      stack.push([px + 1, py], [px - 1, py], [px, py + 1], [px, py - 1]);
    }
  }

  function entitiesNear(x16, y16, radius) {
    return project.map.entities.filter(function (e) {
      return Math.abs(e.x16 - x16) <= radius && Math.abs(e.y16 - y16) <= radius;
    });
  }

  function nearestEntity(x16, y16, radius) {
    var best = null, bestD = Infinity;
    project.map.entities.forEach(function (e) {
      var dx = e.x16 - x16, dy = e.y16 - y16;
      var d = dx * dx + dy * dy;
      if (Math.abs(dx) <= radius && Math.abs(dy) <= radius && d < bestD) { best = e; bestD = d; }
    });
    return best;
  }

  function onMapPointerDown(e) {
    if (e.button !== 0 && e.button !== 2) return;
    var p = mapCellFromEvent(e);
    if (!p) return;
    e.preventDefault();
    var cv = $('map-canvas');
    if (cv && cv.focus) cv.focus({ preventScroll: true });
    var tool = ui.mapTool;
    var value = e.button === 2 ? 0 : ui.mapBrush;
    if (tool === 'pick') {
      if (e.button === 0) {
        ui.mapBrush = clamp(project.map.cells[p.y * project.map.width + p.x] | 0, 0, project.tileset.tiles.length - 1);
        renderAll();
        saveUiPrefs();
      }
      return;
    }
    if (tool === 'entity') {
      if (e.button === 2) {
        var near = nearestEntity(p.x16, p.y16, Math.max(12, 12));
        if (near) {
          checkpoint();
          Core.deleteEntity(project, near.id);
          if (ui.entityId === near.id) ui.entityId = null;
          markDirty();
        }
        return;
      }
      var existing = nearestEntity(p.x16, p.y16, 6);
      if (existing) {
        ui.entityId = existing.id;
        renderAll();
        saveUiPrefs();
        return;
      }
      checkpoint();
      var ent = Core.newEntity(project, ui.mapEntityType, p.x16, p.y16);
      if (ent) {
        ui.entityId = ent.id;
        markDirty();
      }
      return;
    }
    if (tool === 'spawn') {
      if (e.button !== 0) return;
      checkpoint();
      project.map.spawn.x16 = p.x16;
      project.map.spawn.y16 = p.y16;
      markDirty();
      return;
    }
    var cellValue = e.button === 2 ? 0 : ui.mapBrush;
    checkpoint();
    mapStroke = {
      tool: tool, value: cellValue,
      target: p,
      startX: p.x, startY: p.y, lastX: p.x, lastY: p.y,
      baseCells: project.map.cells.slice()
    };
    if (tool === 'paint') {
      mapSet(p.x, p.y, cellValue);
      renderMapCanvas();
      updateMapStatus(p.x, p.y);
    } else if (tool === 'rect') {
      mapSet(p.x, p.y, cellValue);
      renderMapCanvas();
      updateMapStatus(p.x, p.y);
    } else if (tool === 'fill') {
      mapFloodFill(p.x, p.y, cellValue);
      finishMapStroke();
    }
  }

  function finishMapStroke() {
    if (!mapStroke) return;
    mapStroke = null;
    renderAll();
    scheduleSave();
    scheduleExport();
  }

  function updateMapStatus(x, y) {
    var map = project.map;
    if (x == null || y == null || x < 0 || y < 0 || x >= map.width || y >= map.height) {
      if ($('map-status-cell')) $('map-status-cell').textContent = 'cell: --';
      if ($('map-status-tile')) $('map-status-tile').textContent = 'tile: --';
      if ($('map-status-entity')) $('map-status-entity').textContent = 'entity: --';
      if ($('map-hover-info')) $('map-hover-info').textContent = '';
      return;
    }
    var idx = map.cells[y * map.width + x] | 0;
    var tile = project.tileset.tiles[idx];
    if ($('map-status-cell')) $('map-status-cell').textContent = 'cell: ' + x + ', ' + y;
    if ($('map-status-tile')) $('map-status-tile').textContent = 'tile: ' + idx + (tile ? ' (' + tile.name + ')' : '');
    var x16 = x * 16 + 8, y16 = y * 16 + 8;
    var ents = entitiesNear(x16, y16, 8);
    if ($('map-status-entity')) {
      $('map-status-entity').textContent = 'entity: ' + (ents.length ? ents.map(function (en) { return en.id + ':' + Core.entityTypeLabel(en.type); }).join(', ') : 'none');
    }
    if ($('map-hover-info')) {
      $('map-hover-info').textContent = 'x ' + x + ', y ' + y + ' - tile ' + idx + (tile ? ' ' + tile.name : '') +
        (ents.length ? ' - entity ' + ents[0].id : '');
    }
  }

  function renderMap() {
    var map = project.map;
    var inputs = { 'map-name': map.name, 'map-width': map.width, 'map-height': map.height };
    Object.keys(inputs).forEach(function (id) {
      var el = $(id);
      if (el && document.activeElement !== el) el.value = inputs[id];
    });
    if ($('map-summary')) $('map-summary').textContent = map.width + 'x' + map.height + ' cells';
    if ($('map-size-info')) {
      $('map-size-info').textContent = map.width + ' x ' + map.height + ' = ' + (map.width * map.height) +
        ' cell bytes; ' + map.entities.length + ' entities. Map coordinates 0..' + (map.width - 1) + ' / 0..' + (map.height - 1) + '.';
    }
    if ($('map-canvas-title')) $('map-canvas-title').textContent = map.name || 'Level';

    // map tile palette
    var paletteEl = $('map-tile-palette');
    if (paletteEl) {
      var ph = '';
      project.tileset.tiles.forEach(function (tl, idx) {
        var chips = '';
        if (tl.door) chips += '<span class="flag-chip door">D</span>';
        else if (tl.wall) chips += '<span class="flag-chip wall">W</span>';
        else if (tl.solid) chips += '<span class="flag-chip">S</span>';
        ph += '<button type="button" class="tile-item' + (idx === ui.mapBrush ? ' active' : '') + '" data-map-tile="' + idx + '" role="option" aria-selected="' + (idx === ui.mapBrush ? 'true' : 'false') + '" title="' + esc(tl.name) + '">' +
          '<span class="tile-item-flags">' + chips + '</span>' +
          '<canvas data-map-tile-thumb="' + idx + '"></canvas>' +
          '<span class="tile-item-name">' + esc(tl.name) + '</span>' +
          '<span class="tile-item-index">#' + idx + '</span></button>';
      });
      paletteEl.innerHTML = ph;
      project.tileset.tiles.forEach(function (tl, idx) {
        var cv = paletteEl.querySelector('[data-map-tile-thumb="' + idx + '"]');
        if (cv) drawPixelThumb(cv, tl.pixels, project.tileset.tileWidth, project.tileset.tileHeight, project.tileset.bpp, false);
      });
    }
    var brushTile = project.tileset.tiles[ui.mapBrush];
    if ($('map-brush-label')) $('map-brush-label').textContent = '#' + ui.mapBrush + (brushTile ? ' ' + brushTile.name : '');

    var toolBtns = document.querySelectorAll('#map-tools .tool-btn');
    for (var i = 0; i < toolBtns.length; i++) {
      var on = toolBtns[i].dataset.mapTool === ui.mapTool;
      toolBtns[i].classList.toggle('active', on);
      toolBtns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if ($('map-tool-label')) $('map-tool-label').textContent = MAP_TOOL_LABELS[ui.mapTool] || ui.mapTool;
    if ($('map-entity-type-row')) $('map-entity-type-row').hidden = ui.mapTool !== 'entity';
    var et = $('map-entity-type');
    if (et && document.activeElement !== et) et.value = ui.mapEntityType;
    if ($('map-entity-type-label')) $('map-entity-type-label').textContent = Core.entityTypeLabel(ui.mapEntityType);

    var gridEl = $('map-grid');
    if (gridEl) gridEl.checked = !!ui.gridMap;
    renderMapCanvas();

    // entity list and props
    var list = $('entity-list');
    if (list) {
      if (!map.entities.length) {
        list.innerHTML = '<div class="anim-empty">No entities placed yet. Use the Place entity tool on the map or "+ Add entity".</div>';
      } else {
        var eh = '';
        map.entities.forEach(function (ent, idx) {
          eh += '<button type="button" class="entity-item' + (ent.id === ui.entityId ? ' active' : '') + '" data-entity-id="' + esc(ent.id) + '" role="option" aria-selected="' + (ent.id === ui.entityId ? 'true' : 'false') + '">' +
            '<span class="entity-id">' + (idx + 1) + '</span>' +
            '<span class="entity-name">' + esc(Core.entityTypeLabel(ent.type)) + ' (type ' + ent.type + ')</span>' +
            '<span class="entity-pos">' + fmtCell(ent.x16) + ', ' + fmtCell(ent.y16) + '</span></button>';
        });
        list.innerHTML = eh;
      }
    }
    if ($('entity-count')) $('entity-count').textContent = map.entities.length + ' / 255';
    var ent = currentEntity();
    var props = $('entity-props');
    if (props) props.classList.toggle('disabled', !ent);
    if ($('entity-delete')) $('entity-delete').disabled = !ent;
    if ($('entity-add')) $('entity-add').disabled = map.entities.length >= Core.MAX_ENTITIES;
    if (ent) {
      var eType = $('entity-type'), eX = $('entity-x'), eY = $('entity-y'), eLabel = $('entity-type-label');
      if (eType && document.activeElement !== eType) eType.value = ent.type;
      if (eLabel) eLabel.value = Core.entityTypeLabel(ent.type);
      if (eX && document.activeElement !== eX) eX.value = fmtCell(ent.x16);
      if (eY && document.activeElement !== eY) eY.value = fmtCell(ent.y16);
    } else {
      if ($('entity-type-label')) $('entity-type-label').value = '';
    }

    // spawn
    var sp = map.spawn;
    [['spawn-x', fmtCell(sp.x16)], ['spawn-y', fmtCell(sp.y16)], ['spawn-angle', sp.angle]].forEach(function (pair) {
      var el = $(pair[0]);
      if (el && document.activeElement !== el) el.value = pair[1];
    });
    if ($('spawn-info')) {
      $('spawn-info').textContent = 'x16=' + sp.x16 + ', y16=' + sp.y16 + ' -> Q8.8 px=' + (sp.x16 * 16) + 'u16, py=' + (sp.y16 * 16) +
        'u16, pang=' + sp.angle;
    }

    // summary
    var sc = $('map-summary-card');
    if (sc) {
      var counts = { solid: 0, doors: 0, walls: 0, coins: 0, keys: 0, guns: 0 };
      map.cells.forEach(function (idx) {
        var tl = project.tileset.tiles[idx];
        if (tl) {
          if (tl.solid) counts.solid++;
          if (tl.door) counts.doors++;
          if (tl.wall) counts.walls++;
        }
      });
      map.entities.forEach(function (e) {
        if (e.type === 1) counts.coins++;
        else if (e.type === 2) counts.keys++;
        else if (e.type === 3) counts.guns++;
      });
      sc.innerHTML = '<div class="summary-grid">' +
        '<div class="summary-box"><span class="stat-label">Cells</span><span class="stat-value">' + map.width + ' x ' + map.height + '</span></div>' +
        '<div class="summary-box"><span class="stat-label">Entities</span><span class="stat-value">' + map.entities.length + '</span></div>' +
        '<div class="summary-box"><span class="stat-label">Solid cells</span><span class="stat-value">' + counts.solid + '</span></div>' +
        '<div class="summary-box"><span class="stat-label">Door cells</span><span class="stat-value">' + counts.doors + '</span></div>' +
        '<div class="summary-box"><span class="stat-label">Wall textures</span><span class="stat-value">' + counts.walls + '</span></div>' +
        '<div class="summary-box"><span class="stat-label">Coins / keys / guns</span><span class="stat-value">' + counts.coins + ' / ' + counts.keys + ' / ' + counts.guns + '</span></div>' +
        '</div>';
    }
  }

  function applyMapResize() {
    var newW = Core.asInt($('map-width').value, project.map.width, 1, Core.MAX_MAP_DIM);
    var newH = Core.asInt($('map-height').value, project.map.height, 1, Core.MAX_MAP_DIM);
    if (newW === project.map.width && newH === project.map.height) {
      $('map-width').value = newW;
      $('map-height').value = newH;
      return;
    }
    checkpoint('map-size');
    var oldW = project.map.width, oldH = project.map.height;
    project.map.cells = Core.resizeMapCells(project.map.cells, oldW, oldH, newW, newH);
    project.map.width = newW;
    project.map.height = newH;
    project.map.entities = project.map.entities.filter(function (e) { return e.x16 < newW * 16 && e.y16 < newH * 16; });
    project.map.entities.forEach(function (e) {
      e.x16 = clamp(e.x16, 0, newW * 16 - 1);
      e.y16 = clamp(e.y16, 0, newH * 16 - 1);
    });
    project.map.spawn.x16 = clamp(project.map.spawn.x16, 0, newW * 16 - 1);
    project.map.spawn.y16 = clamp(project.map.spawn.y16, 0, newH * 16 - 1);
    if (ui.entityId && !Core.findEntity(project, ui.entityId)) ui.entityId = null;
    markDirty();
  }

  // ---------------------------------------------------------------------------
  // Import modal and PNG slicing
  // ---------------------------------------------------------------------------

  function openImport(target) {
    importState.target = target;
    importState.image = null;
    importState.imageData = null;
    importState.width = 0;
    importState.height = 0;
    importState.filename = '';
    importState.slices = null;
    importState.sliceMeta = null;
    if (importState.previewUrl) {
      URL.revokeObjectURL(importState.previewUrl);
      importState.previewUrl = null;
    }
    $('import-title').textContent = target === 'tileset' ? 'Import tilesheet' : 'Import sprite sheet';
    $('import-file-info').textContent = 'No image loaded.';
    $('import-file').value = '';
    $('import-slice-mode').value = ui.importSliceMode;
    $('import-alpha').value = ui.importAlpha;
    $('import-merge-gap').value = ui.importMergeGap;
    $('import-cols').value = ui.importCols;
    $('import-rows').value = ui.importRows;
    $('import-spacing').value = ui.importSpacing;
    $('import-margin-x').value = ui.importMarginX;
    $('import-margin-y').value = ui.importMarginY;
    $('import-margin-end').value = ui.importMarginEnd;
    $('import-replace').checked = ui.importReplace !== false;
    $('import-apply').disabled = true;
    updateImportModeFields();
    updateImportPreview();
    $('import-modal').classList.remove('hidden');
  }

  function closeImport() {
    $('import-modal').classList.add('hidden');
    if (importState.previewUrl) {
      URL.revokeObjectURL(importState.previewUrl);
      importState.previewUrl = null;
    }
    importState.image = null;
    importState.imageData = null;
    importState.slices = null;
  }

  function readImportSettings() {
    return {
      mode: $('import-slice-mode').value === 'auto' ? 'auto' : 'grid',
      alpha: Core.asInt($('import-alpha').value, 128, 0, 255),
      mergeGap: Core.asInt($('import-merge-gap').value, 0, 0, 64),
      cols: Core.asInt($('import-cols').value, 4, 1, 64),
      rows: Core.asInt($('import-rows').value, 1, 1, 64),
      spacing: Core.asInt($('import-spacing').value, 0, 0, 255),
      marginX: Core.asInt($('import-margin-x').value, 0, 0, 255),
      marginY: Core.asInt($('import-margin-y').value, 0, 0, 255),
      marginEnd: Core.asInt($('import-margin-end').value, 0, 0, 255),
      replace: $('import-replace').checked
    };
  }

  function updateImportModeFields() {
    var auto = $('import-slice-mode').value === 'auto';
    $('import-grid-fields').style.display = auto ? 'none' : '';
    $('import-grid-fields-2').style.display = auto ? 'none' : '';
    $('import-merge-gap').closest('label').style.opacity = auto ? '1' : '0.45';
  }

  function persistImportSettings() {
    var s = readImportSettings();
    ui.importSliceMode = s.mode;
    ui.importAlpha = s.alpha;
    ui.importMergeGap = s.mergeGap;
    ui.importCols = s.cols;
    ui.importRows = s.rows;
    ui.importSpacing = s.spacing;
    ui.importMarginX = s.marginX;
    ui.importMarginY = s.marginY;
    ui.importMarginEnd = s.marginEnd;
    ui.importReplace = s.replace;
    saveUiPrefs();
  }

  function autoSliceBoxes(rgba, w, h, alphaThreshold, mergeGap) {
    var mask = new Uint8Array(w * h);
    for (var i = 0; i < w * h; i++) mask[i] = rgba[i * 4 + 3] >= alphaThreshold ? 1 : 0;
    var seen = new Uint8Array(w * h);
    var boxes = [];
    var stack = [];
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var start = y * w + x;
        if (!mask[start] || seen[start]) continue;
        var minX = x, maxX = x, minY = y, maxY = y;
        seen[start] = 1;
        stack.push(start);
        while (stack.length) {
          var idx = stack.pop();
          var cx = idx % w, cy = Math.floor(idx / w);
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
          var neighbors = [];
          if (cx > 0) neighbors.push(idx - 1);
          if (cx < w - 1) neighbors.push(idx + 1);
          if (cy > 0) neighbors.push(idx - w);
          if (cy < h - 1) neighbors.push(idx + w);
          for (var k = 0; k < neighbors.length; k++) {
            var ni = neighbors[k];
            if (mask[ni] && !seen[ni]) {
              seen[ni] = 1;
              stack.push(ni);
            }
          }
        }
        boxes.push({ x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 });
      }
    }
    if (!boxes.length) return [];
    // Merge boxes that are closer than mergeGap (or overlapping after expansion).
    var merged = true;
    while (merged) {
      merged = false;
      for (var a = 0; a < boxes.length && !merged; a++) {
        for (var b = a + 1; b < boxes.length; b++) {
          var A = boxes[a], B = boxes[b];
          var overlapX = A.x - mergeGap <= B.x + B.w && B.x - mergeGap <= A.x + A.w;
          var overlapY = A.y - mergeGap <= B.y + B.h && B.y - mergeGap <= A.y + A.h;
          if (overlapX && overlapY) {
            var nx = Math.min(A.x, B.x), ny = Math.min(A.y, B.y);
            var nr = Math.max(A.x + A.w, B.x + B.w), nb = Math.max(A.y + A.h, B.y + B.h);
            boxes[a] = { x: nx, y: ny, w: nr - nx, h: nb - ny };
            boxes.splice(b, 1);
            merged = true;
            break;
          }
        }
      }
    }
    // Reading order: group boxes into rows by vertical overlap, then x.
    boxes.sort(function (p, q) {
      if (p.y !== q.y) return p.y - q.y;
      return p.x - q.x;
    });
    return boxes;
  }

  function computeImportSlices() {
    if (!importState.imageData) return null;
    var s = readImportSettings();
    var imgW = importState.width, imgH = importState.height;
    var slices = [];
    var frameW = 0, frameH = 0;
    if (s.mode === 'grid') {
      var usableW = imgW - s.marginX - s.marginEnd - s.spacing * (s.cols - 1);
      var usableH = imgH - s.marginY - s.marginEnd - s.spacing * (s.rows - 1);
      if (usableW <= 0 || usableH <= 0 || s.cols < 1 || s.rows < 1) {
        return { error: 'Grid cells do not fit inside the image. Check columns, rows, margins and spacing.', slices: [], frameW: 0, frameH: 0, settings: s };
      }
      frameW = Math.floor(usableW / s.cols);
      frameH = Math.floor(usableH / s.rows);
      if (frameW < 1 || frameH < 1) {
        return { error: 'Computed grid cell size is empty.', slices: [], frameW: 0, frameH: 0, settings: s };
      }
      for (var r = 0; r < s.rows; r++) {
        for (var c = 0; c < s.cols; c++) {
          slices.push({
            x: s.marginX + c * (frameW + s.spacing),
            y: s.marginY + r * (frameH + s.spacing),
            w: frameW, h: frameH
          });
        }
      }
    } else {
      slices = autoSliceBoxes(importState.imageData.data, imgW, imgH, s.alpha, s.mergeGap);
      if (!slices.length) return { error: 'No opaque pixels found above the alpha threshold.', slices: [], frameW: 0, frameH: 0, settings: s };
      frameW = slices.reduce(function (m, b) { return Math.max(m, b.w); }, 0);
      frameH = slices.reduce(function (m, b) { return Math.max(m, b.h); }, 0);
    }
    var limit = importState.target === 'tileset' ? 255 : Core.MAX_FRAMES;
    var truncated = false;
    if (slices.length > limit) { slices = slices.slice(0, limit); truncated = true; }
    return { slices: slices, frameW: frameW, frameH: frameH, settings: s, truncated: truncated };
  }

  function updateImportPreview() {
    var cv = $('import-preview');
    if (!cv) return;
    var ctx = cv.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, cv.width, cv.height);
    drawChecker(ctx, cv.width, cv.height, 16);
    var info = $('import-slice-info');
    var applyBtn = $('import-apply');
    if (!importState.imageData) {
      if (info) info.textContent = 'Choose an image to slice. Opaque pixels map to the nearest palette entry; transparent pixels (alpha below threshold) become index 0.';
      applyBtn.disabled = true;
      importState.slices = null;
      return;
    }
    var result = computeImportSlices();
    var imgW = importState.width, imgH = importState.height;
    var scale = Math.max(1, Math.min(4, Math.floor(Math.min(cv.width / imgW, cv.height / imgH))));
    var dw = imgW * scale, dh = imgH * scale;
    var dx = Math.floor((cv.width - dw) / 2);
    var dy = Math.floor((cv.height - dh) / 2);
    ctx.drawImage(importState.image, dx, dy, dw, dh);
    importState.slices = result && result.slices ? result.slices : null;
    importState.sliceMeta = result || null;
    if (result && result.error) {
      if (info) info.textContent = result.error;
      applyBtn.disabled = true;
      return;
    }
    if (result && result.slices && result.slices.length) {
      ctx.strokeStyle = '#55e0c0';
      ctx.lineWidth = 1;
      result.slices.forEach(function (sl) {
        ctx.strokeRect(dx + sl.x * scale + 0.5, dy + sl.y * scale + 0.5, sl.w * scale - 1, sl.h * scale - 1);
      });
      var target = importState.target;
      var bytesPer = target === 'tileset'
        ? Core.packedBytesFor(result.frameW, result.frameH, project.tileset.bpp)
        : Core.packedBytesFor(result.frameW, result.frameH, project.sprite.bpp);
      info.textContent = result.slices.length + ' slices - ' + result.frameW + 'x' + result.frameH + ' px - ' +
        bytesPer + ' B each' +
        (result.truncated ? ' (limited to ' + result.slices.length + ' slices by the 256-tile / 255-frame limit)' : '') +
        ' - ' + result.settings.mode + ' slicing';
      applyBtn.disabled = false;
    } else {
      if (info) info.textContent = 'No slices detected.';
      applyBtn.disabled = true;
    }
  }

  function loadImportFile(file) {
    if (!file) return;
    importState.filename = file.name || 'image';
    if (importState.previewUrl) URL.revokeObjectURL(importState.previewUrl);
    var url = URL.createObjectURL(file);
    importState.previewUrl = url;
    var img = new Image();
    img.onload = function () {
      var c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      try {
        importState.imageData = ctx.getImageData(0, 0, c.width, c.height);
      } catch (e) {
        $('import-file-info').textContent = 'Could not read image pixels: ' + e.message;
        $('import-apply').disabled = true;
        return;
      }
      importState.image = img;
      importState.width = c.width;
      importState.height = c.height;
      $('import-file-info').textContent = importState.filename + ' - ' + c.width + 'x' + c.height + ' px';
      updateImportPreview();
    };
    img.onerror = function () {
      $('import-file-info').textContent = 'Could not decode image "' + importState.filename + '".';
      $('import-apply').disabled = true;
    };
    img.src = url;
  }

  function mapRgbaIndex(data, offset, bpp, palRgb, alphaThreshold) {
    var a = data[offset + 3];
    if (a < alphaThreshold) return 0;
    var r = data[offset], g = data[offset + 1], b = data[offset + 2];
    if (bpp === 1) {
      var lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      return lum >= 128 ? 1 : 0;
    }
    var colors = 1 << bpp;
    var best = 0, bestD = Infinity;
    for (var i = 0; i < colors; i++) {
      var c = palRgb[i];
      var dr = r - c[0], dg = g - c[1], db = b - c[2];
      var d = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  function sliceToPixels(slice, targetW, targetH, bpp, palRgb, alphaThreshold) {
    var data = importState.imageData.data;
    var imgW = importState.width;
    var out = Core.makePixels(targetW, targetH, 0);
    var pal = Core.paletteRgb(project.palette);
    for (var y = 0; y < slice.h && y < targetH; y++) {
      for (var x = 0; x < slice.w && x < targetW; x++) {
        var sx = slice.x + x, sy = slice.y + y;
        if (sx < 0 || sy < 0 || sx >= importState.width || sy >= importState.height) continue;
        var off = (sy * imgW + sx) * 4;
        out[y * targetW + x] = mapRgbaIndex(data, off, bpp, pal, alphaThreshold);
      }
    }
    return out;
  }

  function applyImport() {
    if (!importState.imageData) return;
    var meta = computeImportSlices();
    if (!meta || meta.error || !meta.slices.length) {
      showToast(meta && meta.error ? meta.error : 'No slices to import', true);
      return;
    }
    var settings = meta.settings;
    var palRgb = Core.paletteRgb(project.palette);
    var target = importState.target;
    if (target === 'sprites') {
      var fw = clamp(meta.frameW, 1, Core.MAX_SPRITE_DIM);
      var fh = clamp(meta.frameH, 1, Core.MAX_SPRITE_DIM);
      if (!settings.replace) {
        if (fw !== project.sprite.width || fh !== project.sprite.height) {
          showToast('Append requires slices matching the current frame size (' + project.sprite.width + 'x' + project.sprite.height + '); use Replace or set the slice grid to match.', true);
          return;
        }
      }
      checkpoint();
      var s = project.sprite;
      if (settings.replace) {
        s.width = fw;
        s.height = fh;
        s.frames = [];
      } else if (fw !== s.width || fh !== s.height) {
        showToast('Slice size does not match the current frame size', true);
        return;
      }
      var created = [];
      meta.slices.forEach(function (sl, idx) {
        if (s.frames.length >= Core.MAX_FRAMES) return;
        var frame = {
          id: Core.nextId('f', s.frames),
          name: (settings.replace ? 'Frame ' : 'Imported ') + (s.frames.length + 1),
          pixels: sliceToPixels(sl, s.width, s.height, s.bpp, palRgb, settings.alpha),
          duration: 120
        };
        s.frames.push(frame);
        created.push(frame.id);
      });
      if (s.frames.length && (settings.replace || !s.animations.length)) {
        s.animations = [{ id: 'a1', name: 'Animation 1', loop: true, frames: created.slice() }];
      } else if (created.length) {
        if (!s.animations.length) s.animations.push({ id: 'a1', name: 'Animation 1', loop: true, frames: created.slice() });
        else s.animations[0].frames = s.animations[0].frames.concat(created);
      }
      ui.spriteFrameId = created.length ? created[0] : (s.frames[0] ? s.frames[0].id : null);
      ui.spriteAnimId = s.animations[0] ? s.animations[0].id : null;
      persistImportSettings();
      closeImport();
      validateSelections();
      markDirty();
      showToast('Imported ' + created.length + ' sprite frame' + (created.length === 1 ? '' : 's'));
      return;
    }
    // tileset target
    var tw = clamp(meta.frameW, 2, Core.MAX_TILE_DIM);
    var th = clamp(meta.frameH, 2, Core.MAX_TILE_DIM);
    if (!settings.replace) {
      if (tw !== project.tileset.tileWidth || th !== project.tileset.tileHeight) {
        showToast('Append requires slices matching the current tile size (' + project.tileset.tileWidth + 'x' + project.tileset.tileHeight + ').', true);
        return;
      }
    }
    checkpoint();
    var ts = project.tileset;
    if (settings.replace) {
      ts.tileWidth = tw;
      ts.tileHeight = th;
      ts.tiles = [{
        id: 't0', name: 'Empty', pixels: Core.makePixels(tw, th, 0),
        solid: false, door: false, wall: false
      }];
    }
    var firstNewIndex = ts.tiles.length;
    var added = 0;
    meta.slices.forEach(function (sl) {
      if (ts.tiles.length >= Core.MAX_TILES) return;
      var index = ts.tiles.length;
      ts.tiles.push({
        id: Core.nextId('t', ts.tiles),
        name: 'Imported ' + index,
        pixels: sliceToPixels(sl, ts.tileWidth, ts.tileHeight, ts.bpp, palRgb, settings.alpha),
        solid: false, door: false, wall: false
      });
      added++;
    });
    if (settings.replace) {
      // Remap old map cells now outside the new tile list to 0.
      var maxIndex = ts.tiles.length - 1;
      project.map.cells.forEach(function (v, i) {
        if (v > maxIndex) project.map.cells[i] = 0;
      });
    }
    ui.tileIndex = clamp(firstNewIndex, 0, ts.tiles.length - 1);
    ui.mapBrush = clamp(ui.mapBrush, 0, ts.tiles.length - 1);
    persistImportSettings();
    closeImport();
    validateSelections();
    markDirty();
    showToast('Imported ' + added + ' tile' + (added === 1 ? '' : 's'));
  }

  // ---------------------------------------------------------------------------
  // Export workspace
  // ---------------------------------------------------------------------------

  function generateExport() {
    if (!project) return;
    var result = Core.exportProject(project, ui.exportKind, {
      base: ui.exportBase,
      bank: ui.exportBank,
      romOffset: ui.exportRomOffset
    });
    currentExport = result;
    renderExportResult(result);
  }

  function renderExportControls() {
    var kindSel = $('export-kind');
    if (kindSel) kindSel.value = ui.exportKind;
    var meta = EXPORT_KINDS[ui.exportKind] || EXPORT_KINDS['sprites-ram'];
    if ($('export-kind-desc')) $('export-kind-desc').textContent = meta.desc;
    var baseEl = $('export-base'), bankEl = $('export-bank'), offEl = $('export-rom-offset');
    if (baseEl && document.activeElement !== baseEl) baseEl.value = ui.exportBase;
    if (bankEl && document.activeElement !== bankEl) bankEl.value = ui.exportBank;
    if (offEl && document.activeElement !== offEl) offEl.value = ui.exportRomOffset;
    if ($('export-settings-note')) {
      $('export-settings-note').textContent = 'RAM base controls the put16 loader destination; ROM bank/offset place the downloadable .bsrom/.bin block. The repeated put16 loader itself is code: keep RAM base above your program + loader code (Checks warns if the base looks too low), or use the commented romb/ipt16 ROM loader alternative.';
    }
    if ($('export-project-info')) {
      $('export-project-info').textContent = project.title + ' - ' + project.sprite.frames.length + ' sprite frames, ' +
        project.tileset.tiles.length + ' tiles, ' + project.map.width + 'x' + project.map.height + ' map, ' +
        project.map.entities.length + ' entities.';
    }
  }

  function formatStatValue(key, value) {
    if (value == null) return '-';
    if (Array.isArray(value)) return value.length + ' items';
    if (typeof value === 'object') return JSON.stringify(value);
    if (/^(ramBase|ramEnd|romOffset|frameTableOffset|durationTableOffset|animationTableOffset|tileDataStart|tileTableOffset|entityOffset|spawnOffset|blockOffset)$/.test(key) && typeof value === 'number') {
      return value + ' (0x' + Core.hex(value) + ')';
    }
    if (/Bytes$/.test(key) && typeof value === 'number') return fmtBytes(value) + ' B';
    return String(value);
  }

  function renderStats(summary) {
    var el = $('export-stats');
    if (!el) return;
    var html = '';
    Object.keys(summary || {}).forEach(function (key) {
      var label = STAT_LABELS[key] || key;
      html += '<div class="stat-row"><span class="stat-label">' + esc(label) + '</span><span class="stat-value">' + esc(formatStatValue(key, summary[key])) + '</span></div>';
    });
    el.innerHTML = html || '<div class="manifest-empty">No stats.</div>';
  }

  function tableHtml(headers, rows) {
    if (!rows.length) return '';
    var h = '<table class="manifest-table"><thead><tr>';
    headers.forEach(function (head) { h += '<th>' + esc(head) + '</th>'; });
    h += '</tr></thead><tbody>';
    rows.forEach(function (row) {
      h += '<tr>';
      row.forEach(function (cell, idx) {
        h += '<td' + (idx > 0 && typeof cell === 'string' && /^0x/.test(cell) ? ' class="addr"' : '') + '>' + esc(cell == null ? '' : cell) + '</td>';
      });
      h += '</tr>';
    });
    return h + '</tbody></table>';
  }

  function renderManifest(manifest) {
    var el = $('export-manifest');
    if (!el) return;
    if (!manifest) { el.innerHTML = '<div class="manifest-empty">No manifest for this export.</div>'; return; }
    var h = '';
    if (manifest.data && manifest.data.length) {
      var rows = manifest.data.map(function (d) {
        return [d.section, String(d.offset), fmtBytes(d.length), d.address + ' (0x' + Core.hex(d.address) + ')..' + d.end];
      });
      h += '<div class="manifest-section"><h3>Data layout</h3>' + tableHtml(['Section', 'Offset', 'Length', 'RAM address'], rows) + '</div>';
    }
    if (manifest.variables && manifest.variables.length) {
      var vrows = manifest.variables.map(function (v) {
        return [v.name, v.type || '', v.value, v.note || ''];
      });
      h += '<div class="manifest-section"><h3>Variables</h3>' + tableHtml(['Name', 'Type', 'Value', 'Note'], vrows) + '</div>';
    }
    var tables = manifest.tables || {};
    if (tables.frames && tables.frames.length) {
      var frows = tables.frames.map(function (f) {
        return [f.index, f.name, f.duration + ' ms', f.offset, f.length, f.address + ' (0x' + Core.hex(f.address) + ')'];
      });
      h += '<div class="manifest-section"><h3>Frames</h3>' + tableHtml(['#', 'Name', 'Duration', 'Offset', 'Bytes', 'Address'], frows) + '</div>';
    }
    if (tables.animations && tables.animations.length) {
      var arows = tables.animations.map(function (a) {
        return [a.index, a.name, a.loop ? 'loop' : 'once', a.frameIndices.join(', '), a.address + ' (0x' + Core.hex(a.address) + ')', a.length];
      });
      h += '<div class="manifest-section"><h3>Animations</h3>' + tableHtml(['#', 'Name', 'Mode', 'Frame indices', 'Address', 'Bytes'], arows) + '</div>';
    }
    if (tables.blocks && tables.blocks.length) {
      var brows = tables.blocks.map(function (b) {
        return [b.index, b.name || '', b.width + 'x' + b.height + ' ' + b.bpp + 'bpp', b.offset, b.length, b.address + ' (0x' + Core.hex(b.address) + ')'];
      });
      h += '<div class="manifest-section"><h3>Blocks</h3>' + tableHtml(['#', 'Name', 'Size', 'Offset', 'Bytes', 'Address'], brows) + '</div>';
    }
    if (tables.tiles && tables.tiles.length) {
      var trows = tables.tiles.map(function (t) {
        var flags = [];
        if (t.solid) flags.push('solid');
        if (t.door) flags.push('door');
        if (t.wall) flags.push('wall');
        return [t.index, t.name, flags.join(', ') || '-', t.offset, t.length, t.address + ' (0x' + Core.hex(t.address) + ')', t.tableAddress + ' (0x' + Core.hex(t.tableAddress) + ')'];
      });
      h += '<div class="manifest-section"><h3>Tiles</h3>' + tableHtml(['#', 'Name', 'Flags', 'Data offset', 'Bytes', 'Data address', 'Table entry'], trows) + '</div>';
    }
    if (tables.entities && tables.entities.length) {
      var erows = tables.entities.map(function (e) {
        return [e.index, Core.entityTypeLabel(e.type) + ' (' + e.type + ')', fmtCell(e.x16) + ' (' + e.x16 + ')', fmtCell(e.y16) + ' (' + e.y16 + ')', e.address + ' (0x' + Core.hex(e.address) + ')'];
      });
      h += '<div class="manifest-section"><h3>Entities</h3>' + tableHtml(['#', 'Type', 'X cell (x16)', 'Y cell (y16)', 'Address'], erows) + '</div>';
    }
    if (tables.wallTextures && tables.wallTextures.length) {
      var wrows = tables.wallTextures.map(function (w) {
        return [w.tileIndex, w.name || w.tileName || '', w.slot, w.offset, w.length, w.address + ' (0x' + Core.hex(w.address) + ')'];
      });
      h += '<div class="manifest-section"><h3>Wall textures</h3>' + tableHtml(['Tile', 'Name', 'Slot', 'Offset', 'Bytes', 'Address'], wrows) + '</div>';
    }
    if (manifest.notes && manifest.notes.length) {
      h += '<div class="manifest-section"><h3>Notes</h3><ul class="manifest-list">';
      manifest.notes.forEach(function (n) { h += '<li>' + esc(n) + '</li>'; });
      h += '</ul></div>';
    }
    el.innerHTML = h || '<div class="manifest-empty">No manifest entries.</div>';
  }

  function renderExportResult(result) {
    var meta = EXPORT_KINDS[ui.exportKind] || { label: 'Export' };
    var textEl = $('export-text');
    var warningsEl = $('export-warnings');
    var checkEl = $('export-check-state');
    if (!result || !result.ok) {
      var err = result && result.error ? result.error : 'Export failed';
      if ($('export-title')) $('export-title').textContent = meta.label + ' - error';
      if ($('export-summary')) $('export-summary').textContent = 'Fix the reported issue to generate output.';
      if (textEl) textEl.value = '; ERROR: ' + err;
      if (warningsEl) warningsEl.innerHTML = '<div class="warn-item err">' + esc(err) + '</div>';
      if (checkEl) checkEl.textContent = 'Error';
      renderStats({});
      renderManifest(null);
      ['export-copy', 'export-download-bs', 'export-download-rom', 'export-download-bin'].forEach(function (id) {
        var b = $(id); if (b) b.disabled = true;
      });
      return;
    }
    if ($('export-title')) $('export-title').textContent = result.title;
    var summaryParts = [];
    if (result.summary) {
      summaryParts.push(fmtBytes(result.summary.dataBytes) + ' B');
      summaryParts.push('RAM ' + result.summary.ramBase + '..' + result.summary.ramEnd);
      if (result.summary.frameCount != null) summaryParts.push(result.summary.frameCount + ' frames');
      if (result.summary.tileCount != null) summaryParts.push(result.summary.tileCount + ' tiles');
      if (result.summary.entityCount != null) summaryParts.push(result.summary.entityCount + ' entities');
      if (result.summary.wallTextureCount != null) summaryParts.push(result.summary.wallTextureCount + ' wall textures');
      summaryParts.push('ROM bank ' + result.summary.romBank + ' @ ' + result.summary.romOffset);
    }
    if ($('export-summary')) $('export-summary').textContent = summaryParts.join(' - ');
    if (textEl) textEl.value = result.text || '';
    var warnings = result.warnings || [];
    if (warningsEl) {
      var wh = '';
      warnings.forEach(function (w) { wh += '<div class="warn-item">' + esc(w) + '</div>'; });
      if (!warnings.length) wh += '<div class="warn-item ok">No placement or format issues. Output compiles with the documented instructions.</div>';
      warningsEl.innerHTML = wh;
    }
    if (checkEl) checkEl.textContent = warnings.length ? warnings.length + ' note' + (warnings.length === 1 ? '' : 's') : 'OK';
    ['export-copy', 'export-download-bs', 'export-download-rom', 'export-download-bin'].forEach(function (id) {
      var b = $(id); if (b) b.disabled = false;
    });
    renderStats(result.summary || {});
    renderManifest(result.manifest || null);
  }

  function downloadCurrentExport(kind) {
    if (!currentExport || !currentExport.ok) { showToast('Nothing to download - fix the export error first', true); return; }
    if (kind === 'bs') downloadText(currentExport.filename || 'assets.bs', currentExport.text || '', 'text/plain;charset=utf-8');
    else if (kind === 'rom') downloadText(currentExport.romFilename || 'assets.bsrom', currentExport.romText || '', 'text/plain;charset=utf-8');
    else if (kind === 'bin') downloadBytes(currentExport.binaryFilename || 'assets.bin', currentExport.binary);
    showToast('Download started');
  }

  // ---------------------------------------------------------------------------
  // Bitmap Drawer / ROM Editor handoff
  // ---------------------------------------------------------------------------

  function openBitmapHandoff(payload) {
    if (!payload) return;
    if (payload.error) {
      showToast(payload.error, true);
      return;
    }
    try {
      saveNow();
      localStorage.setItem(BMP_HANDOFF_KEY, JSON.stringify(payload));
      var win = window.open('../bitmapDrawer/?handoff=1', '_blank');
      showToast(win ? 'Opened in Bitmap Drawer' : 'Handoff saved - open Bitmap Drawer to load it');
    } catch (e) {
      showToast('Could not prepare Bitmap Drawer handoff: ' + e.message, true);
    }
  }

  function handoffFrameToBitmap() {
    var frame = currentFrame();
    if (!frame) return;
    var payload = Core.bitmapHandoffForPixels(frame.pixels, project.sprite.width, project.sprite.height, project.sprite.bpp, project.palette, frame.name);
    openBitmapHandoff(payload);
  }

  function handoffTileToBitmap() {
    var tile = currentTile();
    if (!tile) return;
    var payload = Core.bitmapHandoffForPixels(tile.pixels, project.tileset.tileWidth, project.tileset.tileHeight, project.tileset.bpp, project.palette, tile.name);
    openBitmapHandoff(payload);
  }

  function sendRomToEditor() {
    generateExport();
    if (!currentExport || !currentExport.ok || !currentExport.romText) {
      showToast('No ROM block is available for this export', true);
      return;
    }
    try {
      saveNow();
      localStorage.setItem(ROM_HANDOFF_KEY, JSON.stringify({
        v: 1,
        source: 'spriteStudio',
        bsrom: currentExport.romText,
        name: currentExport.romFilename || 'assets.bsrom'
      }));
      var win = window.open('../romEditor/?handoff=1', '_blank');
      showToast(win ? 'Opened .bsrom in ROM Editor' : 'ROM handoff saved - open ROM Editor to load it');
    } catch (e) {
      showToast('Could not prepare ROM Editor handoff: ' + e.message, true);
    }
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function wirePixelEditor(which) {
    var canvas = $(which === 'sprite' ? 'sprite-canvas' : 'tile-canvas');
    if (!canvas) return;
    canvas.addEventListener('pointerdown', function (e) { onPixelPointerDown(which, e); });
    canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    canvas.addEventListener('pointermove', function (e) {
      var p = eventToPixel(which, e);
      if (p) updateHoverStatus(which, p.x, p.y);
    });
    canvas.addEventListener('pointerleave', function () {
      if (pixelStroke) return;
      var info = pixelEditorInfo(which);
      if (info) {
        if (info.statusPos) info.statusPos.textContent = 'x: --, y: --';
        if (info.statusValue) info.statusValue.textContent = 'index: --';
      }
    });
  }

  function wireEvents() {
    document.querySelectorAll('.mode-tab').forEach(function (btn) {
      btn.addEventListener('click', function () { setMode(btn.dataset.mode); });
    });
    $('btn-undo').addEventListener('click', undo);
    $('btn-redo').addEventListener('click', redo);
    $('btn-new-project').addEventListener('click', newProject);
    $('btn-save-project').addEventListener('click', saveProjectFile);
    $('btn-load-project').addEventListener('click', function () { $('file-project').click(); });
    $('file-project').addEventListener('change', function () {
      var f = this.files && this.files[0];
      this.value = '';
      if (!f) return;
      f.text().then(function (text) { importProjectText(text); }, function (err) {
        showToast('Could not read project file: ' + err.message, true);
      });
    });

    // ---------------- sprites ----------------
    $('project-title').addEventListener('change', function () {
      checkpoint('project-title');
      project.title = Core.cleanText(this.value, 'Untitled asset set', 80);
      markDirty();
    });
    $('sprite-width').addEventListener('change', applySpriteSize);
    $('sprite-height').addEventListener('change', applySpriteSize);
    $('sprite-bpp').addEventListener('change', applySpriteBpp);
    $('sprite-grid').addEventListener('change', function () { ui.gridSprite = this.checked; renderAll(); saveUiPrefs(); });
    $('sprite-zoom-in').addEventListener('click', function () { ui.spriteZoom = clamp(ui.spriteZoom + 2, 4, 64); renderAll(); saveUiPrefs(); });
    $('sprite-zoom-out').addEventListener('click', function () { ui.spriteZoom = clamp(ui.spriteZoom - 2, 4, 64); renderAll(); saveUiPrefs(); });
    $('sprite-frame-name').addEventListener('change', function () {
      var f = currentFrame();
      if (!f) return;
      checkpoint('frame-name');
      f.name = Core.cleanText(this.value, f.name, 40);
      markDirty();
    });
    $('sprite-frame-duration').addEventListener('change', function () {
      var f = currentFrame();
      if (!f) return;
      checkpoint('frame-duration');
      f.duration = Core.asInt(this.value, f.duration, 10, 10000);
      markDirty();
    });
    $('sprite-frame-add').addEventListener('click', function () {
      checkpoint();
      var f = Core.newFrame(project);
      ui.spriteFrameId = f.id;
      var anim = currentAnimation();
      if (anim) anim.frames.push(f.id);
      markDirty();
    });
    $('sprite-frame-dup').addEventListener('click', function () {
      checkpoint();
      var f = Core.duplicateFrame(project, ui.spriteFrameId);
      if (f) ui.spriteFrameId = f.id;
      markDirty();
    });
    $('sprite-frame-dup-top').addEventListener('click', function () {
      checkpoint();
      var f = Core.duplicateFrame(project, ui.spriteFrameId);
      if (f) ui.spriteFrameId = f.id;
      markDirty();
    });
    $('sprite-frame-del').addEventListener('click', function () {
      if (project.sprite.frames.length <= 1) return;
      checkpoint();
      if (Core.deleteFrame(project, ui.spriteFrameId)) {
        validateSelections();
        markDirty();
      }
    });
    $('frame-list').addEventListener('click', function (e) {
      var item = e.target.closest ? e.target.closest('.frame-item') : null;
      if (!item) return;
      ui.spriteFrameId = item.dataset.frameId;
      validateSelections();
      renderAll();
      saveUiPrefs();
      if (!preview.playing) renderAnimPreview();
    });
    $('sprite-tools').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.tool-btn') : null;
      if (!btn) return;
      ui.spriteTool = btn.dataset.tool;
      renderAll();
      saveUiPrefs();
    });

    // animation
    $('anim-select').addEventListener('change', function () {
      ui.spriteAnimId = this.value;
      stopPreview();
      validateSelections();
      renderAll();
      saveUiPrefs();
    });
    $('anim-name').addEventListener('change', function () {
      var a = currentAnimation();
      if (!a) return;
      checkpoint('anim-name');
      a.name = Core.cleanText(this.value, a.name, 40);
      markDirty();
    });
    $('anim-loop').addEventListener('change', function () {
      var a = currentAnimation();
      if (!a) return;
      checkpoint('anim-loop');
      a.loop = this.checked;
      markDirty();
    });
    $('anim-add').addEventListener('click', function () {
      checkpoint();
      var a = Core.newAnimation(project);
      ui.spriteAnimId = a.id;
      stopPreview();
      markDirty();
    });
    $('anim-dup').addEventListener('click', function () {
      checkpoint();
      var a = Core.duplicateAnimation(project, ui.spriteAnimId);
      if (a) ui.spriteAnimId = a.id;
      stopPreview();
      markDirty();
    });
    $('anim-del').addEventListener('click', function () {
      if (project.sprite.animations.length <= 1) return;
      checkpoint();
      var a = currentAnimation();
      if (a && Core.deleteAnimation(project, a.id)) {
        stopPreview();
        ui.spriteAnimId = null;
        validateSelections();
        markDirty();
      }
    });
    $('anim-add-frame').addEventListener('click', function () {
      var a = currentAnimation();
      if (!a) return;
      checkpoint();
      a.frames.push(ui.spriteFrameId);
      markDirty();
      if (!preview.playing) renderAnimPreview();
    });
    $('anim-clear').addEventListener('click', function () {
      var a = currentAnimation();
      if (!a) return;
      checkpoint();
      a.frames = [];
      stopPreview();
      markDirty();
    });
    $('anim-sequence').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-seq-action]') : null;
      if (!btn) return;
      var item = btn.closest('.anim-item');
      var a = currentAnimation();
      if (!a || !item) return;
      var idx = Number(item.dataset.seqIndex);
      var action = btn.dataset.seqAction;
      checkpoint();
      if (action === 'remove') a.frames.splice(idx, 1);
      else if (action === 'up' && idx > 0) {
        var t = a.frames[idx - 1]; a.frames[idx - 1] = a.frames[idx]; a.frames[idx] = t;
      } else if (action === 'down' && idx < a.frames.length - 1) {
        var t2 = a.frames[idx + 1]; a.frames[idx + 1] = a.frames[idx]; a.frames[idx] = t2;
      }
      if (!preview.playing) renderAnimPreview();
      markDirty();
    });
    $('anim-play').addEventListener('click', function () {
      if (preview.playing) stopPreview(); else startPreview();
    });
    $('anim-stop').addEventListener('click', function () { stopPreview(); });

    $('sprite-import-btn').addEventListener('click', function () { openImport('sprites'); });
    $('tile-import-btn').addEventListener('click', function () { openImport('tileset'); });
    $('frame-to-bitmap').addEventListener('click', handoffFrameToBitmap);
    $('tile-to-bitmap').addEventListener('click', handoffTileToBitmap);
    $('export-to-bitmap').addEventListener('click', handoffFrameToBitmap);
    $('export-to-tile-bitmap').addEventListener('click', handoffTileToBitmap);
    $('export-to-rom').addEventListener('click', sendRomToEditor);

    // palette cards
    document.querySelectorAll('[data-palette-card]').forEach(function (card) {
      card.addEventListener('click', function (e) {
        var sw = e.target.closest ? e.target.closest('.palette-swatch') : null;
        if (sw) {
          var ctx = paletteContext(card);
          var idx = Number(sw.dataset.index);
          if (idx >= paletteMax(ctx)) return;
          setPaletteActive(ctx, idx);
          renderPalette();
          renderPixelCanvas(ctx === 'tileset' ? 'tile' : 'sprite');
          saveUiPrefs();
          return;
        }
        var applyBtn = e.target.closest ? e.target.closest('.palette-apply') : null;
        if (applyBtn) {
          var preset = card.querySelector('.palette-preset');
          checkpoint();
          project.palette = Core.makePresetPalette(preset ? preset.value : 'builtin');
          markDirty();
        }
      });
      var colorInput = card.querySelector('.palette-color');
      if (colorInput) {
        colorInput.addEventListener('input', function () {
          var ctx = paletteContext(card);
          var idx = paletteActive(ctx);
          checkpoint('palette-' + ctx + '-' + idx);
          project.palette[idx] = Core.normalizeHexColor(colorInput.value, project.palette[idx]);
          renderPalette();
          renderPixelCanvas(ctx === 'tileset' ? 'tile' : 'sprite');
          if (ctx === 'tileset') renderTileRepeatPreview();
          if (ctx === 'sprites') renderAnimPreview();
          scheduleSave();
        });
        colorInput.addEventListener('change', function () { markDirty(); });
      }
      var hexInput = card.querySelector('.palette-hex');
      if (hexInput) {
        hexInput.addEventListener('change', function () {
          var ctx = paletteContext(card);
          var idx = paletteActive(ctx);
          var parsed = Core.parseHexColor(hexInput.value);
          if (!parsed) {
            hexInput.value = project.palette[idx];
            showToast('Enter a 6-digit hex color like #ffcc00', true);
            return;
          }
          checkpoint('palette-hex-' + idx);
          project.palette[idx] = Core.rgbToHex(parsed[0], parsed[1], parsed[2]);
          markDirty();
        });
      }
    });

    // ---------------- tileset ----------------
    $('tile-width').addEventListener('change', applyTileSize);
    $('tile-height').addEventListener('change', applyTileSize);
    $('tile-bpp').addEventListener('change', applyTileBpp);
    $('tile-grid').addEventListener('change', function () { ui.gridTile = this.checked; renderAll(); saveUiPrefs(); });
    $('tile-zoom-in').addEventListener('click', function () { ui.tileZoom = clamp(ui.tileZoom + 2, 4, 64); renderAll(); saveUiPrefs(); });
    $('tile-zoom-out').addEventListener('click', function () { ui.tileZoom = clamp(ui.tileZoom - 2, 4, 64); renderAll(); saveUiPrefs(); });
    $('tile-name').addEventListener('change', function () {
      var tile = currentTile();
      if (!tile) return;
      checkpoint('tile-name');
      tile.name = Core.cleanText(this.value, tile.name, 40);
      markDirty();
    });
    ['tile-solid', 'tile-door', 'tile-wall'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        var tile = currentTile();
        if (!tile) return;
        checkpoint('tile-' + id);
        if (id === 'tile-solid') tile.solid = this.checked;
        else if (id === 'tile-door') tile.door = this.checked;
        else tile.wall = this.checked;
        markDirty();
      });
    });
    $('tile-add').addEventListener('click', function () {
      checkpoint();
      var tile = Core.newTile(project);
      if (tile) ui.tileIndex = project.tileset.tiles.length - 1;
      validateSelections();
      markDirty();
    });
    $('tile-dup').addEventListener('click', function () {
      checkpoint();
      var tile = Core.duplicateTile(project, ui.tileIndex);
      if (tile) ui.tileIndex = project.tileset.tiles.length - 1;
      validateSelections();
      markDirty();
    });
    $('tile-del').addEventListener('click', function () {
      if (ui.tileIndex <= 0 || project.tileset.tiles.length <= 1) return;
      checkpoint();
      if (Core.deleteTile(project, ui.tileIndex)) {
        validateSelections();
        markDirty();
      }
    });
    $('tile-list').addEventListener('click', function (e) {
      var item = e.target.closest ? e.target.closest('.tile-item') : null;
      if (!item) return;
      ui.tileIndex = clamp(Number(item.dataset.tileIndex) || 0, 0, project.tileset.tiles.length - 1);
      ui.mapBrush = clamp(ui.mapBrush, 0, project.tileset.tiles.length - 1);
      validateSelections();
      renderAll();
      saveUiPrefs();
    });
    $('tile-tools').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.tool-btn') : null;
      if (!btn) return;
      ui.tileTool = btn.dataset.tool;
      renderAll();
      saveUiPrefs();
    });

    // ---------------- map ----------------
    $('map-name').addEventListener('change', function () {
      checkpoint('map-name');
      project.map.name = Core.cleanText(this.value, 'Level 1', 60);
      markDirty();
    });
    $('map-width').addEventListener('change', applyMapResize);
    $('map-height').addEventListener('change', applyMapResize);
    $('map-grid').addEventListener('change', function () { ui.gridMap = this.checked; renderAll(); saveUiPrefs(); });
    $('map-zoom-in').addEventListener('click', function () { ui.mapZoom = clamp(ui.mapZoom + 2, 6, 64); renderAll(); saveUiPrefs(); });
    $('map-zoom-out').addEventListener('click', function () { ui.mapZoom = clamp(ui.mapZoom - 2, 6, 64); renderAll(); saveUiPrefs(); });
    $('map-tile-palette').addEventListener('click', function (e) {
      var item = e.target.closest ? e.target.closest('.tile-item') : null;
      if (!item) return;
      ui.mapBrush = clamp(Number(item.dataset.mapTile) || 0, 0, project.tileset.tiles.length - 1);
      renderMap();
      saveUiPrefs();
    });
    $('map-tools').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.tool-btn') : null;
      if (!btn) return;
      ui.mapTool = btn.dataset.mapTool;
      renderMap();
      saveUiPrefs();
    });
    $('map-entity-type').addEventListener('input', function () {
      ui.mapEntityType = Core.asInt(this.value, 1, 1, 255);
      if ($('map-entity-type-label')) $('map-entity-type-label').textContent = Core.entityTypeLabel(ui.mapEntityType);
      saveUiPrefs();
    });
    $('map-canvas').addEventListener('pointerdown', onMapPointerDown);
    $('map-canvas').addEventListener('contextmenu', function (e) { e.preventDefault(); });
    $('map-canvas').addEventListener('pointermove', function (e) {
      if (mapStroke) return;
      var p = mapCellFromEvent(e);
      if (p) updateMapStatus(p.x, p.y);
    });
    $('map-canvas').addEventListener('pointerleave', function () {
      if (!mapStroke) updateMapStatus(null, null);
    });
    $('map-zoom-label').textContent = 'x' + ui.mapZoom;

    $('entity-list').addEventListener('click', function (e) {
      var item = e.target.closest ? e.target.closest('.entity-item') : null;
      if (!item) return;
      ui.entityId = item.dataset.entityId;
      renderAll();
      saveUiPrefs();
    });
    $('entity-add').addEventListener('click', function () {
      if (project.map.entities.length >= Core.MAX_ENTITIES) return;
      checkpoint();
      var x16 = Math.floor(project.map.width / 2) * 16 + 8;
      var y16 = Math.floor(project.map.height / 2) * 16 + 8;
      var ent = Core.newEntity(project, ui.mapEntityType, x16, y16);
      if (ent) ui.entityId = ent.id;
      markDirty();
    });
    $('entity-delete').addEventListener('click', function () {
      if (!ui.entityId) return;
      checkpoint();
      if (Core.deleteEntity(project, ui.entityId)) ui.entityId = null;
      markDirty();
    });
    $('entity-type').addEventListener('change', function () {
      var ent = currentEntity();
      if (!ent) return;
      checkpoint('entity-type-' + ent.id);
      ent.type = Core.asInt(this.value, ent.type, 1, 255);
      markDirty();
    });
    $('entity-x').addEventListener('change', function () {
      var ent = currentEntity();
      if (!ent) return;
      checkpoint('entity-x-' + ent.id);
      var cells = Number(this.value);
      if (!Number.isFinite(cells)) cells = ent.x16 / 16;
      ent.x16 = clamp(Math.round(cells * 16), 0, project.map.width * 16 - 1);
      markDirty();
    });
    $('entity-y').addEventListener('change', function () {
      var ent = currentEntity();
      if (!ent) return;
      checkpoint('entity-y-' + ent.id);
      var cells = Number(this.value);
      if (!Number.isFinite(cells)) cells = ent.y16 / 16;
      ent.y16 = clamp(Math.round(cells * 16), 0, project.map.height * 16 - 1);
      markDirty();
    });
    $('spawn-x').addEventListener('change', function () {
      checkpoint('spawn-x');
      var cells = Number(this.value);
      if (!Number.isFinite(cells)) cells = project.map.spawn.x16 / 16;
      project.map.spawn.x16 = clamp(Math.round(cells * 16), 0, project.map.width * 16 - 1);
      markDirty();
    });
    $('spawn-y').addEventListener('change', function () {
      checkpoint('spawn-y');
      var cells = Number(this.value);
      if (!Number.isFinite(cells)) cells = project.map.spawn.y16 / 16;
      project.map.spawn.y16 = clamp(Math.round(cells * 16), 0, project.map.height * 16 - 1);
      markDirty();
    });
    $('spawn-angle').addEventListener('change', function () {
      checkpoint('spawn-angle');
      project.map.spawn.angle = Core.asInt(this.value, project.map.spawn.angle, 0, 255);
      markDirty();
    });

    // ---------------- export ----------------
    $('export-kind').addEventListener('change', function () {
      ui.exportKind = EXPORT_KINDS[this.value] ? this.value : 'sprites-ram';
      renderExportControls();
      generateExport();
      saveUiPrefs();
    });
    [['export-base', 'exportBase', 0, 65535], ['export-bank', 'exportBank', 0, 255], ['export-rom-offset', 'exportRomOffset', 0, 65535]].forEach(function (cfg) {
      $(cfg[0]).addEventListener('change', function () {
        ui[cfg[1]] = Core.asInt(this.value, ui[cfg[1]], cfg[2], cfg[3]);
        this.value = ui[cfg[1]];
        generateExport();
        saveUiPrefs();
      });
    });
    $('export-copy').addEventListener('click', function () {
      if (currentExport && currentExport.ok) copyText(currentExport.text || '');
    });
    $('export-download-bs').addEventListener('click', function () { downloadCurrentExport('bs'); });
    $('export-download-rom').addEventListener('click', function () { downloadCurrentExport('rom'); });
    $('export-download-bin').addEventListener('click', function () { downloadCurrentExport('bin'); });
    $('btn-demo').addEventListener('click', loadDemoProject);

    // ---------------- import modal ----------------
    $('import-choose').addEventListener('click', function () { $('import-file').click(); });
    $('import-file').addEventListener('change', function () {
      var f = this.files && this.files[0];
      this.value = '';
      if (f) loadImportFile(f);
    });
    $('import-close').addEventListener('click', closeImport);
    $('import-cancel').addEventListener('click', closeImport);
    $('import-modal').addEventListener('click', function (e) {
      if (e.target === $('import-modal')) closeImport();
    });
    $('import-slice-mode').addEventListener('change', function () { updateImportModeFields(); updateImportPreview(); });
    ['import-alpha', 'import-cols', 'import-rows', 'import-spacing', 'import-margin-x', 'import-margin-y', 'import-margin-end', 'import-merge-gap', 'import-replace'].forEach(function (id) {
      $(id).addEventListener('change', function () { if ($('import-modal').classList.contains('hidden')) return; updateImportPreview(); });
    });
    $('import-apply').addEventListener('click', applyImport);

    window.addEventListener('pointermove', onWindowPointerMove, { passive: false });
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', function () {
      if (pixelStroke) finishPixelStroke(true);
      if (mapStroke) finishMapStroke();
    });
    window.addEventListener('pagehide', saveNow);

    window.addEventListener('keydown', function (e) {
      var t = e.target || {};
      var tag = (t.tagName || '').toLowerCase();
      var typing = tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
      var ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && !typing && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
        return;
      }
      if (ctrl && !typing && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
        return;
      }
      if (e.key === 'Escape') {
        if (!$('import-modal').classList.contains('hidden')) { closeImport(); return; }
        if (pixelStroke) { finishPixelStroke(true); return; }
        if (mapStroke) { mapStroke = null; renderMapCanvas(); renderMap(); return; }
      }
      if (!typing && ui.mode === 'sprites') {
        if (e.code === 'Space' && !(t.closest && t.closest('button, a'))) {
          e.preventDefault();
          if (preview.playing) stopPreview(); else startPreview();
          return;
        }
        var key = e.key.toLowerCase();
        var map = { p: 'pencil', e: 'eraser', f: 'fill', i: 'picker', l: 'line', r: 'rect', o: 'ellipse' };
        if (map[key] && !ctrl && !e.altKey) {
          ui.spriteTool = map[key];
          renderAll();
          saveUiPrefs();
        }
      } else if (!typing && ui.mode === 'tileset') {
        var key2 = e.key.toLowerCase();
        var map2 = { p: 'pencil', e: 'eraser', f: 'fill', i: 'picker', l: 'line', r: 'rect', o: 'ellipse' };
        if (map2[key2] && !ctrl && !e.altKey) {
          ui.tileTool = map2[key2];
          renderAll();
          saveUiPrefs();
        }
      }
    });
  }

  function init() {
    setAutosavePill('Autosave ready', '');
    wirePixelEditor('sprite');
    wirePixelEditor('tile');
    wireEvents();
    validateSelections();
    renderAll();
    if (ui.mode === 'export') generateExport();
    $('map-zoom-label').textContent = 'x' + ui.mapZoom;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.BssSpriteStudio = {
    getProject: function () { return project; },
    getState: function () {
      return {
        mode: ui.mode,
        playback: preview.playing,
        selectedFrame: ui.spriteFrameId,
        selectedAnimation: ui.spriteAnimId,
        selectedTile: ui.tileIndex,
        selectedEntity: ui.entityId,
        selectedCell: pixelStroke ? { which: pixelStroke.which, x: pixelStroke.lastX, y: pixelStroke.lastY } : null,
        mapBrush: ui.mapBrush,
        mapTool: ui.mapTool,
        exportKind: ui.exportKind,
        exportOk: currentExport ? currentExport.ok : null,
        undoDepth: undoStack.length,
        redoDepth: redoStack.length
      };
    },
    getUi: function () { return ui; },
    getExport: function () { return currentExport; },
    renderAll: renderAll,
    generateExport: generateExport
  };
})();
