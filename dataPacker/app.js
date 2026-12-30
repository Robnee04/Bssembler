/* Bssembler Data Packer & Manifest Studio UI and interaction logic. */
(function () {
  'use strict';

  var Core = window.BssDataCore;
  var $ = function (id) { return document.getElementById(id); };

  if (!Core) {
    document.body.innerHTML = '<pre style="color:#ff9b9b;padding:20px;font:13px monospace">Failed to load data-core.js - make sure it sits next to app.js.</pre>';
    return;
  }

  var STORAGE_KEY = 'bsDataPacker.project.v1';
  var UI_KEY = 'bsDataPacker.ui.v1';
  var PATCH_KEY = 'bsDataPacker.patch.v1';

  var EXPORT_TABS = ['snippet', 'constants', 'manifest-json', 'manifest-text', 'bsrom', 'bin', 'patched'];
  var MODES = ['tables', 'planner', 'export'];

  var defaultUi = {
    mode: 'tables',
    selectedTableId: null,
    exportTab: 'snippet'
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
          if (typeof saved.selectedTableId === 'string') out.selectedTableId = saved.selectedTableId;
          if (MODES.indexOf(saved.mode) >= 0) out.mode = saved.mode;
          if (EXPORT_TABS.indexOf(saved.exportTab) >= 0) out.exportTab = saved.exportTab;
        }
      }
    } catch (e) { /* defaults */ }
    if (EXPORT_TABS.indexOf(out.exportTab) < 0) out.exportTab = 'snippet';
    if (MODES.indexOf(out.mode) < 0) out.mode = 'tables';
    return out;
  }

  function loadPatchPrefs() {
    var out = { source: '', append: true };
    try {
      var raw = localStorage.getItem(PATCH_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        if (saved && typeof saved === 'object') {
          if (typeof saved.source === 'string') out.source = saved.source;
          if (typeof saved.append === 'boolean') out.append = saved.append;
        }
      }
    } catch (e) { /* defaults */ }
    return out;
  }

  var project = loadProject();
  var ui = loadUi();
  var patchPrefs = loadPatchPrefs();

  var layout = null;
  var currentExport = null;
  var currentTabInfo = null;
  var patchResult = null;
  var undoStack = [];
  var redoStack = [];
  var undoTag = null;
  var undoTime = 0;
  var autosaveTimer = null;
  var exportTimer = null;
  var toastTimer = null;
  var patchSaveTimer = null;

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function fmtBytes(n) {
    return Number(n || 0).toLocaleString('en-US');
  }

  function addrText(n) {
    if (n == null) return '-';
    return n + ' (0x' + Core.hex(n) + ')';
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
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 2400);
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

  function savePatchPrefs() {
    try {
      localStorage.setItem(PATCH_KEY, JSON.stringify({
        source: $('patch-source') ? $('patch-source').value : patchPrefs.source,
        append: $('patch-append') ? $('patch-append').checked : patchPrefs.append
      }));
    } catch (e) { /* ignore */ }
  }

  function schedulePatchSave() {
    clearTimeout(patchSaveTimer);
    patchSaveTimer = setTimeout(savePatchPrefs, 400);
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
    }, delay == null ? 100 : delay);
  }

  function validateSelections() {
    if (!Array.isArray(project.tables)) project.tables = [];
    if (!Core.findTable(project, ui.selectedTableId)) {
      ui.selectedTableId = project.tables[0] ? project.tables[0].id : null;
    }
    if (EXPORT_TABS.indexOf(ui.exportTab) < 0) ui.exportTab = 'snippet';
    if (MODES.indexOf(ui.mode) < 0) ui.mode = 'tables';
  }

  function selectedTable() {
    return Core.findTable(project, ui.selectedTableId);
  }

  function tableInfoFor(id) {
    if (!layout || !Array.isArray(layout.tables)) return null;
    for (var i = 0; i < layout.tables.length; i++) {
      if (layout.tables[i].id === id) return layout.tables[i];
    }
    return null;
  }

  function markDirty() {
    renderAll();
    scheduleSave();
    if (ui.mode === 'export') scheduleExport();
  }

  // ---------------------------------------------------------------------------
  // Undo / redo / project files
  // ---------------------------------------------------------------------------

  function undo() {
    if (!undoStack.length) return;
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
    updateUndoButtons();
    showToast('Undo');
  }

  function redo() {
    if (!redoStack.length) return;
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
    updateUndoButtons();
    showToast('Redo');
  }

  function replaceProject(next, message) {
    project = Core.normalizeProject(next);
    clearHistory();
    validateSelections();
    renderAll();
    saveNow();
    showToast(message || 'Project loaded');
  }

  function saveProjectFile() {
    saveNow();
    var file = Core.slugify(project.title, 'data') + '.bspack.json';
    downloadText(file, JSON.stringify(project, null, 2) + '\n', 'application/json;charset=utf-8');
    showToast('Saved ' + file);
  }

  function importProjectText(text) {
    var raw;
    try { raw = JSON.parse(text); } catch (e) {
      showToast('Could not read project: not valid JSON', true);
      return false;
    }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tables)) {
      showToast('Could not read project: missing tables array', true);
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
    if (!window.confirm('Load the built-in Data Packer demo project? The current project can also be downloaded with Save .json.')) return;
    replaceProject(Core.createDemoProject(), 'Demo project loaded');
  }

  // ---------------------------------------------------------------------------
  // Mode switching and render orchestration
  // ---------------------------------------------------------------------------

  function setMode(mode) {
    if (MODES.indexOf(mode) < 0) mode = 'tables';
    ui.mode = mode;
    validateSelections();
    saveUiPrefs();
    renderAll();
    if (mode === 'export') generateExport();
  }

  function syncModeDom() {
    var tabs = document.querySelectorAll('.mode-tab');
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].dataset.mode === ui.mode;
      tabs[i].classList.toggle('active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    for (var j = 0; j < MODES.length; j++) {
      var el = $('workspace-' + MODES[j]);
      if (el) el.classList.toggle('hidden', MODES[j] !== ui.mode);
    }
  }

  function renderAll() {
    validateSelections();
    layout = Core.planLayout(project);
    syncModeDom();
    updateUndoButtons();
    renderProjectInputs();
    renderLayoutInputs();
    renderTableList();
    renderEditor();
    renderDerivedPanels();
    if (ui.mode === 'export') generateExport();
  }

  function refreshDerived() {
    layout = Core.planLayout(project);
    renderTableList();
    renderDerivedPanels();
    scheduleSave();
    if (ui.mode === 'export') scheduleExport();
  }

  function renderProjectInputs() {
    var el = $('project-title');
    if (el && document.activeElement !== el) el.value = project.title;
  }

  function renderLayoutInputs() {
    var cfg = project.layout;
    var fields = [
      ['layout-data-base', cfg.dataBase],
      ['layout-code-reserve', cfg.codeReserve],
      ['layout-ram-limit', cfg.ramLimit],
      ['layout-rom-bank', cfg.romBank],
      ['layout-rom-offset', cfg.romOffset]
    ];
    fields.forEach(function (pair) {
      var el = $(pair[0]);
      if (el && document.activeElement !== el) el.value = pair[1];
    });
    var alignEl = $('layout-alignment');
    if (alignEl) {
      if (!alignEl.options.length) {
        Core.ALIGNMENTS.forEach(function (a) {
          var opt = document.createElement('option');
          opt.value = String(a);
          opt.textContent = String(a);
          alignEl.appendChild(opt);
        });
      }
      if (document.activeElement !== alignEl) alignEl.value = String(cfg.alignment);
    }
    var hint = $('layout-hint');
    if (hint && layout) {
      var s = layout.summary;
      hint.textContent = 'Code reserve protects 0..' + (cfg.codeReserve > 0 ? cfg.codeReserve - 1 : 0) +
        '. Non-fixed RAM tables start at ' + s.dataBase + ' and advance with alignment. ' +
        'Loader estimate ~' + s.loaderEstimateBytes + ' B (' + (s.loaderCompact ? 'nibble-composed' : 'direct literals') + ').';
    }
  }

  function renderTableList() {
    var listEl = $('table-list');
    var countEl = $('table-count');
    if (!listEl) return;
    if (!project.tables.length) {
      listEl.innerHTML = '<div class="empty-cell">No tables yet. Add one from the left sidebar.</div>';
      if (countEl) countEl.textContent = '0 tables';
      return;
    }
    var totalBytes = 0;
    var html = '';
    project.tables.forEach(function (table, index) {
      var info = tableInfoFor(table.id);
      totalBytes += info ? info.size : 0;
      var meta = Core.TABLE_TYPE_LABELS[table.type] || table.type;
      var place = info ? info.placement.toUpperCase() : table.placement.toUpperCase();
      var where = '';
      if (info) {
        if (info.placement === 'ram') {
          where = info.size > 0 ? addrText(info.ramAddress) + '..' + info.ramEnd : addrText(info.ramAddress);
        } else {
          where = 'bank ' + info.romBank + ' @ ' + (info.size > 0 ? info.romOffset + '..' + info.romEnd : info.romOffset);
        }
      }
      var hasProblem = info && (info.overlaps.length || info.codeOverlap || !info.packOk);
      html += '<div class="table-item' + (table.id === ui.selectedTableId ? ' active' : '') + '" data-id="' + esc(table.id) + '" role="option" aria-selected="' + (table.id === ui.selectedTableId ? 'true' : 'false') + '">' +
        '<button type="button" class="table-select" data-action="select" title="Edit ' + esc(table.label) + '">' +
          '<span class="table-item-top"><span class="table-item-label">' + esc(table.label) + '</span>' +
          '<span class="table-item-type">' + esc(meta) + '</span></span>' +
          '<span class="table-item-meta"><span class="place-badge place-' + esc(place.toLowerCase()) + '">' + esc(place) + '</span>' +
          '<span class="mono">' + fmtBytes(info ? info.size : 0) + ' B</span><span class="table-item-addr mono">' + esc(where) + '</span></span>' +
        '</button>' +
        '<div class="table-item-actions">' +
          '<button type="button" data-action="up" title="Move up"' + (index === 0 ? ' disabled' : '') + '>↑</button>' +
          '<button type="button" data-action="down" title="Move down"' + (index === project.tables.length - 1 ? ' disabled' : '') + '>↓</button>' +
          '<button type="button" data-action="dup" title="Duplicate">⧉</button>' +
          '<button type="button" data-action="del" class="danger" title="Delete">×</button>' +
        '</div>' +
      '</div>';
    });
    listEl.innerHTML = html;
    if (countEl) countEl.textContent = project.tables.length + ' table' + (project.tables.length === 1 ? '' : 's') + ' · ' + fmtBytes(totalBytes) + ' B';
  }

  // ---------------------------------------------------------------------------
  // Table editor
  // ---------------------------------------------------------------------------

  function optionsHtml(values, labels, selected) {
    var out = '';
    values.forEach(function (v) {
      var label = labels && typeof labels === 'object' ? (labels[v] || v) : v;
      out += '<option value="' + esc(v) + '"' + (String(v) === String(selected) ? ' selected' : '') + '>' + esc(label) + '</option>';
    });
    return out;
  }

  function palettePresets() {
    var out = { builtin: Core.BUILTIN_PALETTE.slice() };
    var gray = [];
    for (var i = 0; i < 16; i++) {
      var v = i * 17;
      gray.push('#' + [v, v, v].map(function (c) { return c.toString(16).padStart(2, '0'); }).join(''));
    }
    out.grayscale = gray;
    var rainbow = [];
    for (var h = 0; h < 16; h++) rainbow.push(hslToHex((h * 360 / 16) % 360, 0.82, 0.56));
    out.rainbow = rainbow;
    return out;
  }

  function hslToHex(h, s, l) {
    var c = (1 - Math.abs(2 * l - 1)) * s;
    var x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    var m = l - c / 2;
    var r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    function ch(v) { return Math.round((v + m) * 255).toString(16).padStart(2, '0'); }
    return '#' + ch(r) + ch(g) + ch(b);
  }

  function fieldNameUnique(name, fields, ignoreIndex) {
    var s = String(name == null ? '' : name).trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    if (!s) s = 'field';
    if (!/^[A-Za-z_]/.test(s)) s = 'f_' + s;
    if (s.length > 24) s = s.slice(0, 24);
    var used = {};
    fields.forEach(function (f, i) { if (i !== ignoreIndex) used[f.name] = true; });
    if (!used[s]) return s;
    var base = s;
    var n = 2;
    while (used[base + '_' + n]) n++;
    return base + '_' + n;
  }

  function rowsToText(rows) {
    return (rows || []).map(function (row) {
      return (row || []).join(', ');
    }).join('\n');
  }

  function parseRowsText(text, fields) {
    var lines = String(text == null ? '' : text).split(/\r?\n/);
    var rows = [];
    var errors = [];
    for (var li = 0; li < lines.length; li++) {
      var line = lines[li].trim();
      if (!line || line.charAt(0) === ';') continue;
      var tokens = line.split(/[\s,]+/).filter(function (t) { return t.length > 0; });
      if (tokens.length !== fields.length) {
        errors.push('Line ' + (li + 1) + ' has ' + tokens.length + ' values, expected ' + fields.length);
        continue;
      }
      var row = [];
      for (var ti = 0; ti < tokens.length; ti++) {
        var n = Core.parseNumber(tokens[ti], NaN);
        if (!Number.isFinite(n)) errors.push('Line ' + (li + 1) + ' value ' + (ti + 1) + ' ("' + tokens[ti] + '") is not a number');
        row.push(Number.isFinite(n) ? n : 0);
      }
      rows.push(row);
    }
    return { ok: errors.length === 0, rows: rows, error: errors.slice(0, 4).join('; ') };
  }

  function renderEditor() {
    var table = selectedTable();
    var titleEl = $('editor-title');
    var subEl = $('editor-subtitle');
    var host = $('table-editor');
    var dupBtn = $('editor-dup');
    var delBtn = $('editor-del');
    if (!host) return;
    if (!table) {
      if (titleEl) titleEl.textContent = 'Table editor';
      if (subEl) subEl.textContent = '';
      if (dupBtn) dupBtn.disabled = true;
      if (delBtn) delBtn.disabled = true;
      host.innerHTML = '<div class="empty-state"><p>No table selected. Add a table from the left sidebar to start building data.</p></div>';
      if ($('editor-meta-hint')) { $('editor-meta-hint').textContent = ''; $('editor-meta-hint').classList.remove('err-text'); }
      if ($('editor-type-hint')) { $('editor-type-hint').textContent = ''; $('editor-type-hint').classList.remove('err-text'); }
      return;
    }
    if (dupBtn) dupBtn.disabled = false;
    if (delBtn) delBtn.disabled = false;
    if (titleEl) titleEl.textContent = table.label;
    if (subEl) subEl.textContent = (Core.TABLE_TYPE_LABELS[table.type] || table.type) + ' · ' + table.placement.toUpperCase() + ' · id ' + table.id;

    var cfg = project.layout;
    var alignOptions = '<option value=""' + (table.align == null ? ' selected' : '') + '>Default (' + cfg.alignment + ')</option>' +
      optionsHtml(Core.ALIGNMENTS, Core.ALIGNMENTS, table.align == null ? '' : table.align);
    var html = '<div class="field-grid four editor-meta">' +
      '<label>Label <input type="text" id="editor-label" maxlength="32" spellcheck="false" autocomplete="off" value="' + esc(table.label) + '"></label>' +
      '<label>Placement <select id="editor-placement">' +
        '<option value="ram"' + (table.placement === 'ram' ? ' selected' : '') + '>RAM (put16 loader)</option>' +
        '<option value="rom"' + (table.placement === 'rom' ? ' selected' : '') + '>ROM payload (BSROM)</option>' +
      '</select></label>' +
      '<label>Alignment <select id="editor-align">' + alignOptions + '</select></label>' +
      '<label>Fixed address <input type="number" id="editor-fixed" min="0" max="65535" step="1" inputmode="numeric" placeholder="auto" value="' + (table.fixedAddress != null ? table.fixedAddress : '') + '"' + (table.placement === 'rom' ? ' disabled title="ROM tables use ROM offset instead"' : '') + '></label>' +
      '<label>ROM bank <input type="number" id="editor-rom-bank" min="0" max="255" step="1" inputmode="numeric" placeholder="default ' + cfg.romBank + '" value="' + (table.romBank != null ? table.romBank : '') + '"' + (table.placement === 'rom' ? '' : ' disabled') + '></label>' +
      '<label>ROM offset <input type="number" id="editor-rom-offset" min="0" max="65535" step="1" inputmode="numeric" placeholder="auto" value="' + (table.romOffset != null ? table.romOffset : '') + '"' + (table.placement === 'rom' ? '' : ' disabled') + '></label>' +
      '<label class="editor-note-field">Note <input type="text" id="editor-note" maxlength="160" spellcheck="false" autocomplete="off" value="' + esc(table.note || '') + '"></label>' +
    '</div>';

    if (table.type === 'string') {
      html += '<div class="editor-section">' +
        '<label class="field">String value' +
          '<textarea id="editor-string-value" class="code-input" rows="3" spellcheck="false" wrap="off">' + esc(table.value || '') + '</textarea>' +
        '</label>' +
        '<div class="field-grid three" style="margin-top:7px">' +
          '<label>Encoding <select id="editor-string-encoding">' +
            '<option value="utf8"' + (table.encoding !== 'ascii' ? ' selected' : '') + '>UTF-8</option>' +
            '<option value="ascii"' + (table.encoding === 'ascii' ? ' selected' : '') + '>ASCII</option>' +
          '</select></label>' +
          '<label class="check-label"><input type="checkbox" id="editor-string-null"' + (table.nullTerminate !== false ? ' checked' : '') + '> Null-terminated (append 0x00)</label>' +
        '</div>' +
      '</div>';
    } else if (table.type === 'bytes' || table.type === 'u16' || table.type === 'lookup') {
      var isLookup = table.type === 'lookup';
      if (isLookup) {
        html += '<div class="field-grid two" style="margin-top:8px">' +
          '<label>Element type <select id="editor-lookup-type">' + optionsHtml(Core.FIELD_TYPES, Core.FIELD_TYPE_LABELS, table.elementType || 'u16') + '</select></label>' +
        '</div>';
      }
      var vals = Array.isArray(table.values) ? table.values : [];
      var maxNote = table.type === 'bytes' ? '0..255' : (table.type === 'u16' ? '0..65535' : 'signed/unsigned numbers allowed');
      html += '<div class="editor-section">' +
        '<label class="field">Values (' + maxNote + ', comma or space separated)' +
          '<textarea id="' + (isLookup ? 'editor-lookup-values' : 'editor-values') + '" class="code-input" rows="4" spellcheck="false" wrap="off">' + esc(vals.join(', ')) + '</textarea>' +
        '</label>' +
      '</div>';
    } else if (table.type === 'palette') {
      html += '<div class="editor-section">' +
        '<div class="section-label">16 RGB colors (index 0..15, stored as 48 bytes R,G,B)</div>' +
        '<div class="palette-editor-grid" id="editor-palette">';
      for (var pi = 0; pi < 16; pi++) {
        var col = (table.colors && table.colors[pi]) || Core.BUILTIN_PALETTE[pi];
        html += '<div class="palette-row">' +
          '<span class="palette-idx">' + pi + '</span>' +
          '<input type="color" class="palette-color" data-palette-index="' + pi + '" value="' + esc(col) + '" title="Palette color ' + pi + '">' +
          '<input type="text" class="palette-hex" data-palette-index="' + pi + '" maxlength="7" spellcheck="false" autocomplete="off" value="' + esc(col) + '" aria-label="Palette color ' + pi + ' hex">' +
        '</div>';
      }
      html += '</div>' +
        '<div class="button-row wrap" style="margin-top:8px">' +
          '<select id="editor-palette-preset" style="width:auto">' +
            '<option value="builtin">Built-in COL 0-15</option>' +
            '<option value="grayscale">Grayscale ramp</option>' +
            '<option value="rainbow">Rainbow ramp</option>' +
          '</select>' +
          '<button type="button" id="editor-palette-apply" class="btn">Apply preset</button>' +
        '</div>' +
      '</div>';
    } else if (table.type === 'vertices' || table.type === 'entities') {
      var fields = Array.isArray(table.fields) ? table.fields : [];
      var rows = Array.isArray(table.rows) ? table.rows : [];
      html += '<div class="editor-section">' +
        '<div class="section-label">Fields <span class="muted">(' + fields.length + ' fields, ' + fields.reduce(function (n, f) { return n + Core.fieldWidth(f.type); }, 0) + ' bytes/row)</span></div>' +
        '<div class="fields-list" id="editor-fields">';
      fields.forEach(function (field, fi) {
        html += '<div class="fields-row">' +
          '<input type="text" class="field-name" data-field-index="' + fi + '" maxlength="24" spellcheck="false" autocomplete="off" value="' + esc(field.name) + '" aria-label="Field ' + fi + ' name">' +
          '<select class="field-type" data-field-index="' + fi + '" aria-label="Field ' + fi + ' type">' + optionsHtml(Core.FIELD_TYPES, Core.FIELD_TYPE_LABELS, field.type) + '</select>' +
          '<button type="button" class="btn tiny danger" data-action="remove-field" data-field-index="' + fi + '" title="Remove field">×</button>' +
        '</div>';
      });
      html += '</div>' +
        '<div class="button-row wrap" style="margin-top:6px">' +
          '<button type="button" id="editor-add-field" class="btn">+ Add field</button>' +
        '</div>' +
      '</div>' +
      '<div class="editor-section">' +
        '<div class="section-label">Rows <span class="muted" id="editor-rows-count">' + rows.length + ' rows</span></div>';
      if (rows.length <= 250) {
        html += '<div class="rows-scroll"><table class="rows-table" id="editor-rows-table"><thead><tr><th>#</th>';
        fields.forEach(function (field) {
          html += '<th title="' + esc(field.type) + '">' + esc(field.name) + '<small>' + esc(field.type) + '</small></th>';
        });
        html += '<th></th></tr></thead><tbody>';
        rows.forEach(function (row, ri) {
          html += '<tr><td class="row-index">' + (ri + 1) + '</td>';
          fields.forEach(function (field, ci) {
            var cell = Array.isArray(row) ? row[ci] : 0;
            if (!Number.isFinite(Number(cell))) cell = 0;
            html += '<td><input type="number" class="row-cell" step="any" data-row="' + ri + '" data-col="' + ci + '" inputmode="decimal" value="' + esc(cell) + '" aria-label="Row ' + (ri + 1) + ' ' + esc(field.name) + '"></td>';
          });
          html += '<td><button type="button" class="btn tiny danger" data-action="remove-row" data-row="' + ri + '" title="Remove row">×</button></td></tr>';
        });
        html += '</tbody></table></div>';
      } else {
        html += '<p class="hint">Large table: edit rows as one line per record, values separated by spaces or commas.</p>' +
          '<textarea id="editor-rows-bulk" class="code-input" rows="8" spellcheck="false" wrap="off">' + esc(rowsToText(rows)) + '</textarea>';
      }
      html += '<div class="button-row wrap" style="margin-top:6px">' +
        '<button type="button" id="editor-add-row" class="btn">+ Add row</button>' +
      '</div></div>';
    } else if (table.type === 'raw') {
      html += '<div class="editor-section">' +
        '<label class="field">Hex bytes (e.g. <code>DE AD BE EF</code> or <code>0xDE 0xAD</code>)' +
          '<textarea id="editor-raw-hex" class="code-input" rows="4" spellcheck="false" wrap="off">' + esc(table.hex || '') + '</textarea>' +
        '</label>' +
      '</div>';
    }

    host.innerHTML = html;
    updateEditorHint();
  }

  function updateEditorHint() {
    var hintEl = $('editor-type-hint');
    var metaEl = $('editor-meta-hint');
    var table = selectedTable();
    if (!table) return;
    var packed = Core.packTable(table);
    if (hintEl) {
      if (!packed.ok) {
        hintEl.textContent = 'Packing error: ' + packed.errors.join(' | ');
        hintEl.classList.add('err-text');
      } else {
        var meta = packed.meta || {};
        var parts = ['Packed size: ' + packed.bytes.length + ' byte' + (packed.bytes.length === 1 ? '' : 's')];
        if (table.type === 'string') {
          parts.push(meta.encoding + ', ' + meta.characters + ' character' + (meta.characters === 1 ? '' : 's') + (table.nullTerminate !== false ? ', null-terminated' : ', no terminator'));
        } else if (table.type === 'u16' || table.type === 'bytes') {
          parts.push((meta.count || 0) + ' values');
        } else if (table.type === 'palette') {
          parts.push('16 RGB colors');
        } else if (table.type === 'vertices' || table.type === 'entities') {
          parts.push((meta.rowCount || 0) + ' rows x ' + (meta.rowSize || 0) + ' bytes');
        } else if (table.type === 'lookup') {
          parts.push((meta.count || 0) + ' x ' + (meta.elementType || 'u16') + ' (' + (meta.elementSize || 2) + ' B each)');
        } else if (table.type === 'raw') {
          parts.push((meta.count || 0) + ' raw bytes');
        }
        hintEl.textContent = parts.join(' · ');
        hintEl.classList.remove('err-text');
      }
    }
    if (metaEl) {
      var info = tableInfoFor(table.id);
      if (info) {
        var where = info.placement === 'ram'
          ? 'RAM ' + info.ramAddress + '..' + (info.size > 0 ? info.ramEnd : info.ramAddress) + ' (0x' + Core.hex(info.ramAddress) + '..0x' + Core.hex(info.size > 0 ? info.ramEnd : info.ramAddress) + ')'
          : 'ROM bank ' + info.romBank + ' offset ' + info.romOffset + '..' + (info.size > 0 ? info.romEnd : info.romOffset) + ' (0x' + Core.hex(info.romOffset) + '..0x' + Core.hex(info.size > 0 ? info.romEnd : info.romOffset) + ')';
        var extra = info.fixed && info.placement === 'ram' ? ' · fixed' : '';
        metaEl.textContent = 'Placed at ' + where + ' · alignment ' + info.align + extra;
        if (info.packErrors && info.packErrors.length) metaEl.classList.add('err-text');
        else metaEl.classList.remove('err-text');
      }
    }
  }

  function showEditorHintMessage(message) {
    var hintEl = $('editor-type-hint');
    if (!hintEl) return;
    hintEl.textContent = message;
    hintEl.classList.add('err-text');
  }

  function handleEditorInput(target) {
    var table = selectedTable();
    if (!table) return;
    var id = target.id || '';
    var cls = target.className || '';
    if (id === 'editor-string-value') {
      checkpoint('editor-string-value');
      table.value = target.value;
      refreshDerived();
    } else if (id === 'editor-values') {
      var parsed = Core.parseNumberList(target.value);
      if (!parsed.ok) { showEditorHintMessage(parsed.error); return; }
      checkpoint('editor-values');
      var max = table.type === 'bytes' ? 255 : 65535;
      table.values = parsed.values.map(function (v) { return Core.clamp(Math.round(v), 0, max); });
      refreshDerived();
    } else if (id === 'editor-lookup-values') {
      var lparsed = Core.parseNumberList(target.value);
      if (!lparsed.ok) { showEditorHintMessage(lparsed.error); return; }
      checkpoint('editor-lookup-values');
      table.values = lparsed.values.slice();
      refreshDerived();
    } else if (id === 'editor-raw-hex') {
      checkpoint('editor-raw-hex');
      table.hex = target.value;
      refreshDerived();
    } else if (id === 'editor-rows-bulk') {
      var fields = table.fields || [];
      var parsedRows = parseRowsText(target.value, fields);
      if (!parsedRows.ok) { showEditorHintMessage(parsedRows.error); return; }
      checkpoint('editor-rows-bulk');
      table.rows = parsedRows.rows;
      refreshDerived();
    } else if (id === 'editor-note') {
      checkpoint('editor-note');
      table.note = target.value;
      refreshDerived();
    } else if (cls.indexOf('row-cell') !== -1) {
      var r = Number(target.dataset.row), c = Number(target.dataset.col);
      if (!table.rows || !table.rows[r]) return;
      checkpoint('row-' + r + '-' + c);
      table.rows[r][c] = Core.parseNumber(target.value, 0);
      refreshDerived();
    } else if (cls.indexOf('palette-color') !== -1) {
      var idx = Number(target.dataset.paletteIndex);
      checkpoint('palette-' + idx);
      table.colors[idx] = Core.normalizeHexColor(target.value, table.colors[idx]);
      var sibling = target.parentNode ? target.parentNode.querySelector('.palette-hex') : null;
      if (sibling) sibling.value = table.colors[idx];
      refreshDerived();
    }
  }

  function handleEditorChange(target) {
    var table = selectedTable();
    if (!table) return;
    var id = target.id || '';
    var cls = target.className || '';
    if (id === 'editor-label') {
      checkpoint('editor-label');
      Core.setTableLabel(project, table.id, target.value);
      renderAll();
      scheduleSave();
    } else if (id === 'editor-placement') {
      checkpoint('editor-placement');
      table.placement = target.value === 'rom' ? 'rom' : 'ram';
      renderAll();
      scheduleSave();
    } else if (id === 'editor-align') {
      checkpoint('editor-align');
      table.align = target.value === '' ? null : Core.normalizeAlign(target.value, 1);
      refreshDerived();
      target.value = table.align == null ? '' : String(table.align);
    } else if (id === 'editor-fixed') {
      checkpoint('editor-fixed');
      var raw = String(target.value || '').trim();
      if (raw === '') table.fixedAddress = null;
      else {
        var n = Core.parseNumber(raw, NaN);
        if (!Number.isFinite(n)) { showToast('Fixed address must be a number', true); target.value = table.fixedAddress != null ? table.fixedAddress : ''; return; }
        table.fixedAddress = Core.clamp(Math.round(n), 0, 65535);
        target.value = table.fixedAddress;
      }
      refreshDerived();
    } else if (id === 'editor-rom-bank') {
      checkpoint('editor-rom-bank');
      var rbRaw = String(target.value || '').trim();
      if (rbRaw === '') table.romBank = null;
      else {
        var rb = Core.parseNumber(rbRaw, NaN);
        if (!Number.isFinite(rb)) { showToast('ROM bank must be a number', true); target.value = table.romBank != null ? table.romBank : ''; return; }
        table.romBank = Core.clamp(Math.round(rb), 0, 255);
        target.value = table.romBank;
      }
      refreshDerived();
    } else if (id === 'editor-rom-offset') {
      checkpoint('editor-rom-offset');
      var roRaw = String(target.value || '').trim();
      if (roRaw === '') table.romOffset = null;
      else {
        var ro = Core.parseNumber(roRaw, NaN);
        if (!Number.isFinite(ro)) { showToast('ROM offset must be a number', true); target.value = table.romOffset != null ? table.romOffset : ''; return; }
        table.romOffset = Core.clamp(Math.round(ro), 0, 65535);
        target.value = table.romOffset;
      }
      refreshDerived();
    } else if (id === 'editor-note') {
      checkpoint('editor-note');
      table.note = Core.cleanText(target.value, '', 160);
      target.value = table.note;
      refreshDerived();
    } else if (id === 'editor-string-encoding') {
      checkpoint('editor-string-encoding');
      table.encoding = target.value === 'ascii' ? 'ascii' : 'utf8';
      refreshDerived();
    } else if (id === 'editor-string-null') {
      checkpoint('editor-string-null');
      table.nullTerminate = !!target.checked;
      refreshDerived();
    } else if (id === 'editor-lookup-type') {
      checkpoint('editor-lookup-type');
      table.elementType = Core.normalizeFieldType(target.value, 'u16');
      refreshDerived();
    } else if (id === 'editor-values') {
      var parsed = Core.parseNumberList(target.value);
      if (!parsed.ok) {
        showToast(parsed.error, true);
        target.value = (table.values || []).join(', ');
      }
    } else if (id === 'editor-lookup-values') {
      var lparsed = Core.parseNumberList(target.value);
      if (!lparsed.ok) {
        showToast(lparsed.error, true);
        target.value = (table.values || []).join(', ');
      }
    } else if (id === 'editor-raw-hex') {
      var packed = Core.packTable(table);
      if (packed.ok) {
        table.hex = Core.bytesToHex(packed.bytes);
        target.value = table.hex;
        refreshDerived();
      }
    } else if (id === 'editor-rows-bulk') {
      var parsedRows = parseRowsText(target.value, table.fields || []);
      if (!parsedRows.ok) {
        showToast(parsedRows.error, true);
        target.value = rowsToText(table.rows || []);
      }
    } else if (cls.indexOf('field-name') !== -1) {
      var fi = Number(target.dataset.fieldIndex);
      if (!table.fields || !table.fields[fi]) return;
      checkpoint('field-name-' + fi);
      var name = fieldNameUnique(target.value, table.fields, fi);
      table.fields[fi].name = name;
      renderAll();
      scheduleSave();
    } else if (cls.indexOf('field-type') !== -1) {
      var fti = Number(target.dataset.fieldIndex);
      if (!table.fields || !table.fields[fti]) return;
      checkpoint('field-type-' + fti);
      table.fields[fti].type = Core.normalizeFieldType(target.value, 'u16');
      renderAll();
      scheduleSave();
    } else if (cls.indexOf('palette-hex') !== -1) {
      var pidx = Number(target.dataset.paletteIndex);
      var normalized = Core.normalizeHexColor(target.value, '');
      if (!normalized) {
        showToast('Invalid hex color: ' + target.value, true);
        target.value = table.colors[pidx];
        return;
      }
      checkpoint('palette-hex-' + pidx);
      table.colors[pidx] = normalized;
      target.value = normalized;
      var colorInput = target.parentNode ? target.parentNode.querySelector('.palette-color') : null;
      if (colorInput) colorInput.value = normalized;
      refreshDerived();
    }
  }

  function handleEditorClick(target) {
    var table = selectedTable();
    if (!table) return;
    var actionBtn = target.closest ? target.closest('[data-action]') : null;
    var action = actionBtn ? actionBtn.dataset.action : (target.id || '');
    if (action === 'editor-add-field') {
      checkpoint('add-field');
      table.fields = table.fields || [];
      table.fields.push({ name: fieldNameUnique('field' + (table.fields.length + 1), table.fields, -1), type: 'u16' });
      table.rows = table.rows || [];
      table.rows.forEach(function (row) { row.push(0); });
      renderAll();
      scheduleSave();
    } else if (action === 'remove-field') {
      var rfi = Number(actionBtn.dataset.fieldIndex);
      if (!table.fields || table.fields.length <= 1) { showToast('A vertex/entity table needs at least one field', true); return; }
      checkpoint('remove-field');
      table.fields.splice(rfi, 1);
      (table.rows || []).forEach(function (row) { row.splice(rfi, 1); });
      renderAll();
      scheduleSave();
    } else if (action === 'editor-add-row') {
      checkpoint('add-row');
      var width = (table.fields || []).length;
      var newRow = [];
      for (var i = 0; i < width; i++) newRow.push(0);
      table.rows = table.rows || [];
      table.rows.push(newRow);
      renderAll();
      scheduleSave();
    } else if (action === 'remove-row') {
      var rri = Number(actionBtn.dataset.row);
      checkpoint('remove-row');
      table.rows.splice(rri, 1);
      renderAll();
      scheduleSave();
    } else if (action === 'editor-palette-apply') {
      var sel = document.querySelector('#editor-palette-preset');
      var presets = palettePresets();
      var chosen = presets[sel ? sel.value : 'builtin'] || presets.builtin;
      checkpoint('palette-preset');
      table.colors = chosen.slice();
      renderAll();
      scheduleSave();
      showToast('Palette preset applied');
    }
  }

  // ---------------------------------------------------------------------------
  // Derived panels: stats, checks, constants preview, planner
  // ---------------------------------------------------------------------------

  function statEntries() {
    if (!layout) return [];
    var s = layout.summary;
    var totalBytes = layout.tables.reduce(function (n, info) { return n + info.size; }, 0);
    var entries = [
      ['Tables', s.tableCount + ' (' + s.ramTableCount + ' RAM, ' + s.romTableCount + ' ROM)'],
      ['RAM base', addrText(s.dataBase)],
      ['Code reserve end', addrText(s.codeReserve)],
      ['RAM data', s.ramHasData ? addrText(s.ramDataStart) + ' .. ' + addrText(s.ramEnd) : 'empty'],
      ['RAM used (tables)', fmtBytes(s.ramUsedBytes) + ' B'],
      ['RAM span incl. gaps', fmtBytes(s.ramSpanBytes) + ' B'],
      ['RAM free to limit', fmtBytes(s.ramFreeToLimit) + ' B (limit ' + s.ramLimit + ')'],
      ['4 KB boundary', s.ramHasData && s.ramEndExclusive > 4096 ? 'beyond 4096 B (ramh16 rows ' + s.ramRows + ')' : 'within 4096 B'],
      ['RAM limit exceeded', s.ramLimitExceeded ? 'yes' : 'no'],
      ['ROM used', fmtBytes(s.romUsedBytes) + ' B in ' + s.romBankCount + ' bank' + (s.romBankCount === 1 ? '' : 's')],
      ['ROM default', 'bank ' + s.romBank + ', offset ' + s.romOffset],
      ['Total packed bytes', fmtBytes(totalBytes) + ' B'],
      ['Constants', String(s.constantsCount)],
      ['Loader estimate', s.ramUsedBytes > 0 ? '~' + fmtBytes(s.loaderEstimateBytes) + ' B (' + (s.loaderCompact ? 'nibbles' : 'direct') + ', ' + s.loaderUniqueBytes + ' unique byte values)' : 'n/a']
    ];
    return entries;
  }

  function renderStatsInto(el, entries) {
    if (!el) return;
    var html = '';
    entries.forEach(function (pair) {
      html += '<div class="stat-row"><span class="stat-label">' + esc(pair[0]) + '</span><span class="stat-value">' + esc(pair[1]) + '</span></div>';
    });
    el.innerHTML = html || '<div class="manifest-empty">No stats.</div>';
  }

  function renderChecksInto(el, errors, warnings, okText) {
    if (!el) return;
    var html = '';
    (errors || []).forEach(function (msg) { html += '<div class="warn-item err">' + esc(msg) + '</div>'; });
    (warnings || []).forEach(function (msg) { html += '<div class="warn-item">' + esc(msg) + '</div>'; });
    if (!html) html = '<div class="warn-item ok">' + esc(okText || 'No layout errors or warnings.') + '</div>';
    el.innerHTML = html;
  }

  function renderDerivedPanels() {
    renderStatsInto($('layout-stats'), statEntries());
    renderStatsInto($('planner-stats'), statEntries());
    renderChecksInto($('check-list'), layout.errors, layout.warnings, 'No layout errors or warnings. RAM base, ROM banks and loader estimate look healthy.');
    renderChecksInto($('planner-checks'), layout.errors, layout.warnings, 'No layout errors or warnings. RAM base, ROM banks and loader estimate look healthy.');
    var checkCount = $('check-count');
    if (checkCount) {
      var errN = layout.errors.length, warnN = layout.warnings.length;
      checkCount.textContent = errN || warnN ? errN + ' err · ' + warnN + ' warn' : 'OK';
    }
    var constEl = $('constants-preview');
    if (constEl) constEl.value = Core.buildConstants(layout.manifest);
    renderPlannerMaps();
    updateEditorHint();
  }

  function pct(value, span) {
    var p = (value / span) * 100;
    return Math.max(0, Math.min(100, p)).toFixed(4);
  }

  function segHtml(start, end, cls, title) {
    if (!(end > start)) return '';
    var left = pct(start, 65536);
    var width = (parseFloat(pct(end, 65536)) - parseFloat(left));
    if (width <= 0) width = 0.03;
    return '<span class="map-seg ' + cls + '" style="left:' + left + '%;width:' + width.toFixed(4) + '%" title="' + esc(title) + '"></span>';
  }

  function markerHtml(pos, title) {
    if (!(pos > 0 && pos < 65536)) return '';
    return '<span class="map-marker" style="left:' + pct(pos, 65536) + '%" title="' + esc(title) + '"></span>';
  }

  function mapBarHtml(segmentsHtml, markersHtml, axis) {
    return '<div class="map-bar">' + segmentsHtml + markersHtml + '</div>' +
      '<div class="map-axis">' + axis.map(function (t) { return '<span>' + esc(t) + '</span>'; }).join('') + '</div>';
  }

  function renderPlannerMaps() {
    if (!layout) return;
    var s = layout.summary;
    var ramEl = $('ram-map');
    var romEl = $('rom-map');
    var ramCap = $('ram-map-caption');
    var romCap = $('rom-map-caption');
    if (ramCap) ramCap.textContent = s.ramHasData
      ? s.dataBase + '..' + s.ramEnd + ' · ' + fmtBytes(s.ramUsedBytes) + ' B used · ' + fmtBytes(s.ramFreeToLimit) + ' B free to limit'
      : 'no RAM tables';
    if (romCap) romCap.textContent = 'default bank ' + s.romBank + ' @ ' + s.romOffset + ' · ' + fmtBytes(s.romUsedBytes) + ' B used';

    if (ramEl) {
      var segs = '';
      var markers = '';
      if (s.codeReserve > 0) {
        segs += segHtml(0, Math.min(s.codeReserve, 65536), 'seg-code', 'Reserved code region 0..' + (s.codeReserve - 1));
      }
      layout.tables.forEach(function (info) {
        if (info.placement !== 'ram' || info.size <= 0) return;
        var tip = info.label + ' (' + info.type + ') RAM ' + info.ramAddress + '..' + info.ramEnd + ', ' + info.size + ' B';
        if (info.overlaps.length) tip += ' — overlaps ' + info.overlaps.join(', ');
        if (info.codeOverlap) tip += ' — overlaps reserved code';
        segs += segHtml(info.ramAddress, info.ramAddress + info.size, info.overlaps.length || info.codeOverlap ? 'seg-ram seg-over' : 'seg-ram', tip);
      });
      markers += markerHtml(4096, 'Default 4 KB boundary (byte 4096)');
      if (s.ramLimit !== 4096) markers += markerHtml(s.ramLimit, 'Configured RAM limit (' + s.ramLimit + ' bytes)');

      // Detailed 0..4096 view.
      var segs4 = '';
      if (s.codeReserve > 0) {
        var c4 = Math.min(s.codeReserve, 4096);
        var cw = (c4 / 4096) * 100;
        segs4 += '<span class="map-seg seg-code" style="left:0%;width:' + cw.toFixed(4) + '%" title="Reserved code region 0..' + (s.codeReserve - 1) + '"></span>';
      }
      layout.tables.forEach(function (info) {
        if (info.placement !== 'ram' || info.size <= 0) return;
        if (info.ramAddress >= 4096) return;
        var end = Math.min(info.ramAddress + info.size, 4096);
        var left = (info.ramAddress / 4096) * 100;
        var width = ((end - info.ramAddress) / 4096) * 100;
        if (width < 0.15) width = 0.15;
        segs4 += '<span class="map-seg ' + (info.overlaps.length || info.codeOverlap ? 'seg-ram seg-over' : 'seg-ram') + '" style="left:' + left.toFixed(4) + '%;width:' + width.toFixed(4) + '%" title="' + esc(info.label + ' RAM ' + info.ramAddress + '..' + info.ramEnd + ' (' + info.size + ' B)') + '"></span>';
      });

      var overflowNote = s.ramHasData && s.ramEndExclusive > 4096
        ? '<p class="hint err-text">RAM data extends past 4096 bytes (ends at ' + s.ramEnd + '); the snippet emits ramh16(' + s.ramRows + 'u16) to expand emulator memory height.</p>'
        : '';
      ramEl.innerHTML =
        '<div class="map-block"><div class="map-title">Full address space (0 .. 65536)</div>' +
        mapBarHtml(segs, markers, ['0', '16K', '32K', '48K', '64K']) + '</div>' +
        '<div class="map-block"><div class="map-title">Default 4 KB view (0 .. 4096)</div>' +
        mapBarHtml(segs4, '', ['0', '1024', '2048', '3072', '4096']) + '</div>' +
        overflowNote +
        '<p class="hint">Segments are drawn in table order. Overlapping fixed tables or code-reserve collisions are highlighted in red.</p>';
    }

    if (romEl) {
      var romTables = layout.tables.filter(function (info) { return info.placement === 'rom'; });
      var bankSet = {};
      romTables.forEach(function (info) { if (info.romBank != null) bankSet[info.romBank] = true; });
      var banks = Object.keys(bankSet).map(Number).sort(function (a, b) { return a - b; });
      if (!banks.length) {
        romEl.innerHTML = '<div class="empty-cell">No ROM tables. Set a table placement to ROM to place its payload in BSROM 1 banks.</div>';
      } else {
        var html = '';
        banks.forEach(function (bank) {
          var tables = romTables.filter(function (info) { return info.romBank === bank; });
          var segs = '';
          var chips = '';
          var used = 0;
          tables.forEach(function (info) {
            used += info.size;
            if (info.size > 0) {
              var tip = info.label + ' (' + info.type + ') bank ' + bank + ' offset ' + info.romOffset + '..' + info.romEnd + ', ' + info.size + ' B';
              if (info.overlaps.length) tip += ' — overlaps ' + info.overlaps.join(', ');
              segs += segHtml(info.romOffset, Math.min(info.romOffset + info.size, 65536), info.overlaps.length ? 'seg-rom seg-over' : 'seg-rom', tip);
            }
            chips += '<span class="map-chip"><b>' + esc(info.label) + '</b> ' + (info.size > 0 ? info.romOffset + '..' + info.romEnd : info.romOffset) + ' · ' + info.size + ' B</span>';
          });
          html += '<div class="map-block"><div class="map-title">Bank ' + bank + ' <span class="muted">(' + fmtBytes(used) + ' B used)</span></div>' +
            mapBarHtml(segs, '', ['0', '16K', '32K', '48K', '64K']) +
            '<div class="map-chips">' + chips + '</div></div>';
        });
        romEl.innerHTML = html;
      }
    }

    var tableEl = $('planner-table');
    if (tableEl) {
      if (!layout.tables.length) {
        tableEl.innerHTML = '<div class="empty-cell">No tables to place yet.</div>';
      } else {
        var th = '<table class="manifest-table planner-table"><thead><tr><th>#</th><th>Label</th><th>Type</th><th>Place</th><th>Address</th><th>End</th><th>Size</th><th>Align</th><th>ROM bank</th></tr></thead><tbody>';
        layout.tables.forEach(function (info, idx) {
          th += '<tr><td>' + (idx + 1) + '</td><td>' + esc(info.label) + '</td><td>' + esc(info.type) + '</td><td>' + esc(info.placement.toUpperCase()) + '</td>' +
            '<td class="addr">' + esc(addrText(info.address)) + '</td><td class="addr">' + esc(addrText(info.end)) + '</td>' +
            '<td>' + fmtBytes(info.size) + '</td><td>' + info.align + '</td><td>' + (info.placement === 'rom' ? info.romBank : '-') + '</td></tr>';
        });
        tableEl.innerHTML = th + '</tbody></table>';
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Export tabs, download, copy
  // ---------------------------------------------------------------------------

  function buildHexDump(bytes, info) {
    var lines = [];
    var kind = info ? info.kind : 'data';
    var base = info && info.baseAddress != null ? info.baseAddress : 0;
    lines.push('; Raw binary preview - ' + kind + ' · base ' + base + ' (0x' + Core.hex(base) + ') · ' + bytes.length + ' bytes');
    if (info && info.kind === 'ram') lines.push('; RAM image spans from the lowest to highest RAM table address; gaps are zero-filled.');
    if (info && info.kind === 'rom') lines.push('; ROM image starts at offset 0 of the lowest used ROM bank' + (info.baseBank != null ? ' (bank ' + info.baseBank + ')' : '') + '.');
    if (info && info.kind === 'none') lines.push('; No packed data bytes (no tables, or all tables empty).');
    if (!bytes.length) return lines.join('\n') + '\n';
    lines.push('');
    for (var i = 0; i < bytes.length; i += 16) {
      var chunk = Array.prototype.slice.call(bytes.subarray(i, Math.min(bytes.length, i + 16)));
      var hexBytes = chunk.map(function (b) { return b.toString(16).toUpperCase().padStart(2, '0'); }).join(' ');
      var ascii = chunk.map(function (b) { return b >= 32 && b < 127 ? String.fromCharCode(b) : '.'; }).join('');
      var addr = (base + i).toString(16).toUpperCase().padStart(4, '0');
      lines.push(addr + '  ' + hexBytes.padEnd(47, ' ') + '  ' + ascii);
    }
    return lines.join('\n') + '\n';
  }

  function generateExport() {
    currentExport = Core.buildExport(project);
    if (currentExport && currentExport.layout) layout = currentExport.layout;
    renderExportTabs();
    renderExportSide();
    renderExportTab();
  }

  function renderExportTabs() {
    var tabs = document.querySelectorAll('.export-tab');
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].dataset.tab === ui.exportTab;
      tabs[i].classList.toggle('active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
  }

  function layoutErrorText() {
    if (!currentExport || currentExport.ok) return '';
    return (currentExport.errors && currentExport.errors.length ? currentExport.errors.join(' | ') : (currentExport.error || 'Layout has errors.'));
  }

  function tabContent(tab) {
    var slug = Core.slugify(project.title, 'data');
    if (tab === 'patched') {
      if (!patchResult) {
        return {
          title: 'Patched source', summary: 'Paste code in the Patch source card and click Patch source.',
          text: '; No patched source yet.\n; Paste Bscript in the Patch source card and click "Patch source" to update managed address constants.\n',
          filename: slug + '-patched.bs', downloadLabel: 'Download patched .bs', copyLabel: 'Copy text', canCopy: false, canDownload: false, kind: 'placeholder'
        };
      }
      return {
        title: 'Patched source', summary: patchResult.summary + (patchResult.changed ? ' Output updated.' : ' Source was already current.'),
        text: patchResult.text, filename: slug + '-patched.bs', downloadLabel: 'Download patched .bs', copyLabel: 'Copy patched source',
        canCopy: true, canDownload: true, kind: 'text'
      };
    }
    if (!currentExport || !currentExport.ok) {
      return {
        title: 'Export unavailable', summary: 'Fix the layout errors reported in Checks to generate output.',
        text: '; ERROR: ' + layoutErrorText() + '\n', filename: slug + '.txt', downloadLabel: 'Download',
        copyLabel: 'Copy text', canCopy: false, canDownload: false, kind: 'error'
      };
    }
    if (tab === 'snippet') {
      return {
        title: 'Bscript snippet (.bs)', summary: 'Repeatable put16 RAM loader + constants + ROM payload notes · ' + fmtBytes(currentExport.layout.summary.ramUsedBytes) + ' RAM bytes',
        text: currentExport.snippet, filename: currentExport.filename, downloadLabel: 'Download .bs', copyLabel: 'Copy snippet',
        canCopy: true, canDownload: true, kind: 'text'
      };
    }
    if (tab === 'constants') {
      return {
        title: 'Bscript constants (.bs)', summary: currentExport.layout.constants.length + ' u16 constants (DATA_* + per-table ADDR/SIZE/END/TYPE/ROMBANK)',
        text: currentExport.constants, filename: currentExport.constantsFilename, downloadLabel: 'Download constants .bs', copyLabel: 'Copy constants',
        canCopy: true, canDownload: true, kind: 'text'
      };
    }
    if (tab === 'manifest-json') {
      return {
        title: 'Manifest JSON', summary: 'Machine-readable layout manifest (format bspack-manifest v1)',
        text: currentExport.manifestJson, filename: currentExport.manifestJsonFilename, downloadLabel: 'Download .json', copyLabel: 'Copy JSON',
        canCopy: true, canDownload: true, kind: 'json'
      };
    }
    if (tab === 'manifest-text') {
      return {
        title: 'Human-readable manifest', summary: 'Plain-text address table, constants, warnings and notes',
        text: currentExport.manifestText, filename: currentExport.manifestTextFilename, downloadLabel: 'Download .txt', copyLabel: 'Copy manifest',
        canCopy: true, canDownload: true, kind: 'text'
      };
    }
    if (tab === 'bsrom') {
      var rom = currentExport.romImage || { bankCount: 0, totalUsedBytes: 0 };
      return {
        title: 'BSROM 1 payload (.bsrom)', summary: rom.bankCount + ' active bank' + (rom.bankCount === 1 ? '' : 's') + ' · ' + fmtBytes(rom.totalUsedBytes || 0) + ' payload bytes · import in the emulator ROM editor',
        text: currentExport.romText, filename: currentExport.romFilename, downloadLabel: 'Download .bsrom', copyLabel: 'Copy BSROM',
        canCopy: true, canDownload: true, kind: 'text'
      };
    }
    if (tab === 'bin') {
      var bin = currentExport.binary || new Uint8Array(0);
      var info = currentExport.binaryInfo || { kind: 'none', baseAddress: 0 };
      var summary = 'kind: ' + info.kind + ' · base ' + (info.kind === 'ram' ? info.baseAddress : 0) + ' · ' + fmtBytes(bin.length) + ' bytes';
      if (info.kind === 'rom' && info.baseBank != null) summary += ' · bank ' + info.baseBank;
      return {
        title: 'Raw binary (.bin) - hex preview', summary: summary + ' · use Download to save the raw bytes',
        text: buildHexDump(bin, info), filename: currentExport.binaryFilename, downloadLabel: 'Download .bin', copyLabel: 'Copy hex dump',
        canCopy: true, canDownload: true, kind: 'bin', bytes: bin
      };
    }
    return { title: 'Export', summary: '', text: '', filename: slug + '.txt', downloadLabel: 'Download', copyLabel: 'Copy text', canCopy: false, canDownload: false, kind: 'placeholder' };
  }

  function renderExportTab() {
    renderExportTabs();
    var info = tabContent(ui.exportTab);
    currentTabInfo = info;
    var titleEl = $('export-title');
    var sumEl = $('export-summary');
    var textEl = $('export-text');
    var copyBtn = $('export-copy');
    var dlBtn = $('export-download');
    if (titleEl) titleEl.textContent = info.title;
    if (sumEl) sumEl.textContent = info.summary;
    if (textEl) textEl.value = info.text;
    if (copyBtn) {
      copyBtn.textContent = info.copyLabel || 'Copy text';
      copyBtn.disabled = !info.canCopy;
    }
    if (dlBtn) {
      dlBtn.textContent = info.downloadLabel || 'Download';
      dlBtn.disabled = !info.canDownload;
    }
  }

  function renderManifestPreview(manifest) {
    var el = $('export-manifest');
    if (!el) return;
    if (!manifest || !Array.isArray(manifest.tables) || !manifest.tables.length) {
      el.innerHTML = '<div class="manifest-empty">No tables in this project.</div>';
      return;
    }
    var html = '<div class="manifest-section"><h3>Tables (' + manifest.tables.length + ')</h3>' +
      '<table class="manifest-table"><thead><tr><th>Label</th><th>Type</th><th>Place</th><th>Address</th><th>Size</th><th>End</th></tr></thead><tbody>';
    manifest.tables.forEach(function (t) {
      html += '<tr><td>' + esc(t.label) + '</td><td>' + esc(t.type) + '</td><td>' + esc(t.placement.toUpperCase()) + '</td>' +
        '<td class="addr">' + esc(t.address == null ? '-' : String(t.address)) + '</td><td>' + esc(String(t.size)) + '</td>' +
        '<td class="addr">' + esc(t.end == null ? '-' : String(t.end)) + '</td></tr>';
    });
    html += '</tbody></table></div>';
    if (manifest.constants && manifest.constants.length) {
      html += '<div class="manifest-section"><h3>Constants</h3><div class="manifest-empty">' + manifest.constants.length + ' generated constants. See Manifest JSON/text or the Constants tab.</div></div>';
    }
    el.innerHTML = html;
  }

  function renderExportSide() {
    if (!currentExport) return;
    var entries = statEntries();
    if (currentExport.ok) {
      entries = entries.concat([
        ['Snippet size', fmtBytes((currentExport.snippet || '').length) + ' chars'],
        ['BSROM size', fmtBytes((currentExport.romText || '').length) + ' chars'],
        ['Binary file', fmtBytes((currentExport.binary || []).length) + ' B']
      ]);
    }
    renderStatsInto($('export-stats'), entries);
    var srcLayout = currentExport.layout || layout;
    renderChecksInto($('export-checks'), srcLayout.errors || [], srcLayout.warnings || [], 'No layout errors or warnings. Snippet, BSROM and binary are ready.');
    renderManifestPreview(srcLayout.manifest || (layout && layout.manifest));
  }

  function downloadCurrentTab() {
    if (!currentTabInfo || !currentTabInfo.canDownload) {
      showToast('Nothing to download for this tab yet', true);
      return;
    }
    if (currentTabInfo.kind === 'bin') {
      downloadBytes(currentTabInfo.filename || 'data.bin', currentTabInfo.bytes || new Uint8Array(0), 'application/octet-stream');
    } else {
      var mime = currentTabInfo.kind === 'json' ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8';
      downloadText(currentTabInfo.filename || 'data.txt', currentTabInfo.text || '', mime);
    }
    showToast('Download started: ' + (currentTabInfo.filename || ''));
  }

  function copyCurrentTab() {
    if (!currentTabInfo || !currentTabInfo.canCopy) {
      showToast('Nothing to copy for this tab yet', true);
      return;
    }
    copyText(currentTabInfo.text || '');
  }

  // ---------------------------------------------------------------------------
  // Patch source UI
  // ---------------------------------------------------------------------------

  function renderPatchResult() {
    var summaryEl = $('patch-summary');
    var diffEl = $('patch-diff');
    if (!patchResult) {
      if (summaryEl) summaryEl.innerHTML = '';
      if (diffEl) diffEl.innerHTML = '';
      return;
    }
    if (summaryEl) {
      var sh = '<div class="warn-item ' + (patchResult.changed ? '' : 'ok') + '">' + esc(patchResult.summary) + '</div>';
      (patchResult.warnings || []).forEach(function (w) { sh += '<div class="warn-item">' + esc(w) + '</div>'; });
      summaryEl.innerHTML = sh;
    }
    if (!diffEl) return;
    var changes = patchResult.changes || [];
    if (!changes.length) {
      diffEl.innerHTML = '<div class="manifest-empty">No managed constants changed; output is identical to the input.</div>';
      return;
    }
    var html = '';
    var maxShown = 80;
    changes.slice(0, maxShown).forEach(function (c) {
      if (c.kind === 'updated') {
        html += '<div class="diff-item"><div class="diff-head">Updated ' + esc(c.name) + ': ' + esc(c.oldValue) + ' → ' + esc(c.newValue) + ' (line ' + c.line + ')</div>' +
          '<pre class="diff-old">- ' + esc(c.oldLine) + '</pre><pre class="diff-new">+ ' + esc(c.newLine) + '</pre></div>';
      } else if (c.kind === 'added') {
        html += '<div class="diff-item"><div class="diff-head">Added ' + esc(c.name) + ' = ' + esc(c.newValue) + ' (line ' + c.line + ')</div>' +
          '<pre class="diff-new">+ ' + esc(c.newLine) + '</pre></div>';
      } else if (c.kind === 'block') {
        html += '<div class="diff-item"><div class="diff-head">Replaced marked constants block</div>' +
          '<pre class="diff-old">' + esc(c.oldLine.split('\n').map(function (l) { return '- ' + l; }).join('\n')) + '</pre>' +
          '<pre class="diff-new">' + esc(c.newLine.split('\n').map(function (l) { return '+ ' + l; }).join('\n')) + '</pre></div>';
      }
    });
    if (changes.length > maxShown) {
      html += '<div class="manifest-empty">' + (changes.length - maxShown) + ' more changes not shown.</div>';
    }
    diffEl.innerHTML = html;
  }

  function runPatch() {
    var sourceEl = $('patch-source');
    if (!sourceEl) return;
    var source = sourceEl.value;
    if (!source.trim()) {
      showToast('Paste Bscript source into the Patch source box first', true);
      return;
    }
    var manifest = layout && layout.manifest ? layout.manifest : Core.planLayout(project).manifest;
    var opts = { appendMissing: $('patch-append') ? $('patch-append').checked : true };
    try {
      patchResult = Core.patchSourceConstants(source, manifest, opts);
    } catch (e) {
      showToast('Patch failed: ' + (e && e.message ? e.message : e), true);
      return;
    }
    sourceEl.value = patchResult.text;
    savePatchPrefs();
    renderPatchResult();
    ui.exportTab = 'patched';
    saveUiPrefs();
    renderExportTab();
    showToast(patchResult.changed ? 'Source patched in place' : 'Source already current');
  }

  function loadSnippetIntoPatch() {
    var text;
    try {
      if (currentExport && currentExport.ok) text = currentExport.snippet;
      else text = Core.buildExport(project).snippet || Core.buildSnippet(project);
    } catch (e) {
      showToast('Could not build snippet: ' + e.message, true);
      return;
    }
    if ($('patch-source')) $('patch-source').value = text;
    savePatchPrefs();
    runPatch();
  }

  function clearPatch() {
    if ($('patch-source')) $('patch-source').value = '';
    patchResult = null;
    renderPatchResult();
    savePatchPrefs();
    if (ui.exportTab === 'patched') renderExportTab();
    showToast('Patch source cleared');
  }

  // ---------------------------------------------------------------------------
  // Event wiring
  // ---------------------------------------------------------------------------

  function applyLayoutChange(key, value) {
    checkpoint('layout-' + key);
    project.layout[key] = value;
    project.layout = Core.layoutDefaults(project.layout);
    renderAll();
    scheduleSave();
  }

  function wireEvents() {
    document.querySelectorAll('.mode-tab').forEach(function (btn) {
      btn.addEventListener('click', function () { setMode(btn.dataset.mode); });
    });

    $('btn-undo').addEventListener('click', undo);
    $('btn-redo').addEventListener('click', redo);
    $('btn-new-project').addEventListener('click', newProject);
    $('btn-demo-project').addEventListener('click', loadDemoProject);
    $('btn-save-project').addEventListener('click', saveProjectFile);
    $('btn-load-project').addEventListener('click', function () { $('file-project').click(); });
    $('btn-export-shortcut').addEventListener('click', function () { setMode('export'); });
    $('file-project').addEventListener('change', function () {
      var f = this.files && this.files[0];
      this.value = '';
      if (!f) return;
      f.text().then(function (text) { importProjectText(text); }, function (err) {
        showToast('Could not read project file: ' + err.message, true);
      });
    });

    $('project-title').addEventListener('change', function () {
      checkpoint('project-title');
      project.title = Core.cleanText(this.value, 'Untitled Data Pack', 80);
      this.value = project.title;
      renderAll();
      scheduleSave();
    });

    $('layout-data-base').addEventListener('change', function () {
      var v = Core.parseNumber(this.value, project.layout.dataBase);
      v = Core.clamp(Math.round(v), 0, 65535);
      this.value = v;
      applyLayoutChange('dataBase', v);
    });
    $('layout-code-reserve').addEventListener('change', function () {
      var v = Core.parseNumber(this.value, project.layout.codeReserve);
      v = Core.clamp(Math.round(v), 0, 65536);
      this.value = v;
      applyLayoutChange('codeReserve', v);
    });
    $('layout-ram-limit').addEventListener('change', function () {
      var v = Core.parseNumber(this.value, project.layout.ramLimit);
      v = Core.clamp(Math.round(v), 0, 65536);
      this.value = v;
      applyLayoutChange('ramLimit', v);
    });
    $('layout-alignment').addEventListener('change', function () {
      var v = Core.normalizeAlign(this.value, 1);
      this.value = v;
      applyLayoutChange('alignment', v);
    });
    $('layout-rom-bank').addEventListener('change', function () {
      var v = Core.parseNumber(this.value, project.layout.romBank);
      v = Core.clamp(Math.round(v), 0, 255);
      this.value = v;
      applyLayoutChange('romBank', v);
    });
    $('layout-rom-offset').addEventListener('change', function () {
      var v = Core.parseNumber(this.value, project.layout.romOffset);
      v = Core.clamp(Math.round(v), 0, 65535);
      this.value = v;
      applyLayoutChange('romOffset', v);
    });

    $('table-add').addEventListener('click', function () {
      var type = $('table-add-type').value;
      checkpoint('table-add');
      var t = Core.addTable(project, type);
      if (t) {
        ui.selectedTableId = t.id;
        saveUiPrefs();
        renderAll();
        scheduleSave();
        showToast('Added ' + t.label);
      }
    });

    $('table-list').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('[data-action]') : null;
      var item = e.target.closest ? e.target.closest('.table-item') : null;
      if (!btn || !item) return;
      var id = item.dataset.id;
      var action = btn.dataset.action;
      if (action === 'select') {
        ui.selectedTableId = id;
        saveUiPrefs();
        renderAll();
      } else if (action === 'up' || action === 'down') {
        checkpoint('move');
        Core.moveTable(project, id, action === 'up' ? -1 : 1);
        renderAll();
        scheduleSave();
      } else if (action === 'dup') {
        checkpoint('dup');
        var copy = Core.duplicateTable(project, id);
        if (copy) {
          ui.selectedTableId = copy.id;
          saveUiPrefs();
          renderAll();
          scheduleSave();
          showToast('Duplicated as ' + copy.label);
        }
      } else if (action === 'del') {
        checkpoint('delete');
        Core.deleteTable(project, id);
        validateSelections();
        renderAll();
        scheduleSave();
        showToast('Table deleted');
      }
    });

    $('editor-dup').addEventListener('click', function () {
      if (!selectedTable()) return;
      checkpoint('editor-dup');
      var copy = Core.duplicateTable(project, ui.selectedTableId);
      if (copy) {
        ui.selectedTableId = copy.id;
        saveUiPrefs();
        renderAll();
        scheduleSave();
        showToast('Duplicated as ' + copy.label);
      }
    });
    $('editor-del').addEventListener('click', function () {
      if (!selectedTable()) return;
      checkpoint('editor-del');
      Core.deleteTable(project, ui.selectedTableId);
      validateSelections();
      renderAll();
      scheduleSave();
      showToast('Table deleted');
    });

    var editorHost = $('table-editor');
    editorHost.addEventListener('input', function (e) {
      if (e.target && e.target.id === 'editor-note') {
        // handled on change to avoid normalizing on every keystroke
        return;
      }
      if (e.target) handleEditorInput(e.target);
    });
    editorHost.addEventListener('change', function (e) {
      if (e.target) handleEditorChange(e.target);
    });
    editorHost.addEventListener('click', function (e) {
      if (e.target) handleEditorClick(e.target);
    });

    $('constants-copy').addEventListener('click', function () {
      copyText($('constants-preview').value || '');
    });

    document.querySelectorAll('.export-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        ui.exportTab = btn.dataset.tab;
        saveUiPrefs();
        renderExportTab();
      });
    });
    $('export-copy').addEventListener('click', copyCurrentTab);
    $('export-download').addEventListener('click', downloadCurrentTab);

    $('patch-run').addEventListener('click', runPatch);
    $('patch-load-snippet').addEventListener('click', loadSnippetIntoPatch);
    $('patch-clear').addEventListener('click', clearPatch);
    $('patch-append').addEventListener('change', savePatchPrefs);
    $('patch-source').addEventListener('input', schedulePatchSave);
    $('patch-source').addEventListener('change', savePatchPrefs);
    $('patch-source').addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        runPatch();
      }
    });

    window.addEventListener('pagehide', function () {
      saveNow();
      savePatchPrefs();
    });

    window.addEventListener('keydown', function (e) {
      var t = e.target || {};
      var tag = (t.tagName || '').toLowerCase();
      var typing = tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
      var ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && !typing && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      } else if (ctrl && !typing && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      }
    });
  }

  function populateStaticSelects() {
    var typeSel = $('table-add-type');
    if (typeSel) {
      Core.TABLE_TYPES.forEach(function (type) {
        var opt = document.createElement('option');
        opt.value = type;
        opt.textContent = Core.TABLE_TYPE_LABELS[type] || type;
        typeSel.appendChild(opt);
      });
    }
    var patchSource = $('patch-source');
    if (patchSource) patchSource.value = patchPrefs.source || '';
    var patchAppend = $('patch-append');
    if (patchAppend) patchAppend.checked = patchPrefs.append !== false;
  }

  function init() {
    setAutosavePill('Autosave ready', '');
    populateStaticSelects();
    wireEvents();
    validateSelections();
    renderAll();
    if (ui.mode === 'export') generateExport();
    else renderPatchResult();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.BssDataPacker = {
    getProject: function () { return project; },
    getLayout: function () { return layout; },
    getExport: function () { return currentExport; },
    getPatchResult: function () { return patchResult; },
    getState: function () {
      return {
        mode: ui.mode,
        selectedTableId: ui.selectedTableId,
        exportTab: ui.exportTab,
        tableCount: project.tables.length,
        layoutOk: layout ? layout.ok : null,
        errorCount: layout ? layout.errors.length : 0,
        warningCount: layout ? layout.warnings.length : 0,
        exportOk: currentExport ? currentExport.ok : null,
        patchChanged: patchResult ? patchResult.changed : null,
        undoDepth: undoStack.length,
        redoDepth: redoStack.length
      };
    },
    renderAll: renderAll,
    generateExport: generateExport,
    runPatch: runPatch
  };
})();
