/* Bssembler project workflow UI: examples gallery, templates, recent files,
 * multi-file projects, manifest editing, share links and self-contained export.
 * Classic script; expects BssProjectCore and the main Bssembler page.
 */
(function () {
  'use strict';
  var core = window.BssProjectCore;
  if (!core) return;

  var HANDOFF_KEY = 'bsMainEditorHandoff';

  var state = {
    project: core.createProject({ name: 'Untitled project' }),
    activeTab: 'gallery',
    gallery: [],
    templates: [],
    recents: [],
    galleryLoaded: false,
    templatesLoaded: false,
    gallerySearch: '',
    galleryCategory: 'All',
    templateSearch: '',
    templateCategory: 'All',
    modalEl: null,
    toastTimer: 0,
    suppressCompileRecord: false,
    loadError: '',
  };

  function $(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }
  function formatTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function assetUrl(path) {
    return './examples/' + String(path || '').split('/').map(encodeURIComponent).join('/');
  }
  function templateUrl(path) {
    return './templates/' + String(path || '').split('/').map(encodeURIComponent).join('/');
  }
  function safeReadRecents() {
    try {
      var raw = localStorage.getItem(core.RECENT_KEY);
      var list = raw ? JSON.parse(raw) : [];
      return (Array.isArray(list) ? list : []).map(core.normalizeRecentEntry).filter(Boolean);
    } catch (e) { return []; }
  }
  function writeRecents() {
    try { localStorage.setItem(core.RECENT_KEY, JSON.stringify(state.recents)); } catch (e) { /* quota */ }
  }
  function addRecent(entry) {
    state.recents = core.pushRecent(state.recents, entry);
    writeRecents();
    renderRecent();
  }
  function notify(message, kind) {
    var toast = $('pw-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.dataset.kind = kind || 'info';
    toast.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { toast.classList.add('hidden'); }, 3200);
    var status = $('pw-status');
    if (status) status.textContent = message;
  }

  function readCurrentRomText() {
    if (typeof window.exportRomText === 'function') {
      try {
        var text = window.exportRomText();
        if (text && /(^|\n)BANK\s+\d+\s+\d+/i.test(text)) return text;
      } catch (e) { /* ignore */ }
    }
    return '';
  }

  function currentEditorSource() {
    var el = $('bscript-code');
    return el ? el.value : '';
  }
  function currentEditorAssembly() {
    var el = $('bssembly-code');
    return el ? el.value : '';
  }

  function captureProject(options) {
    options = options || {};
    var p = core.normalizeProject(state.project);
    p.source = currentEditorSource();
    p.assembly = currentEditorAssembly();
    if (options.syncRom !== false) {
      var romText = readCurrentRomText();
      if (romText) p.rom = core.normalizeRom(romText);
    }
    p.updatedAt = new Date().toISOString();
    state.project = p;
    return p;
  }

  function setEditorSource(source, compile) {
    var el = $('bscript-code');
    if (!el) return;
    el.value = String(source == null ? '' : source);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    try { localStorage.setItem('bscript', el.value); } catch (e) { /* ignore */ }
    if (compile && el.value.trim()) {
      state.suppressCompileRecord = true;
      try {
        var btn = $('bscript-compile-v2');
        if (btn) btn.click();
      } finally {
        state.suppressCompileRecord = false;
      }
    }
  }

  function applyProjectRom(project) {
    if (typeof window.importRomText !== 'function') return { ok: false, error: 'ROM importer unavailable' };
    try {
      if (project.rom && project.rom.text) {
        window.importRomText(project.rom.text);
        return { ok: true };
      }
      window.importRomText('BSROM 1\n');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  function loadProject(input, options) {
    options = options || {};
    var project;
    try {
      project = core.normalizeProject(input);
    } catch (e) {
      notify('Could not load project: ' + e.message, 'error');
      return false;
    }
    state.project = project;
    setEditorSource(project.source, options.compile !== false && !!project.source.trim());
    if (options.compile !== false && project.source.trim()) {
      project.assembly = currentEditorAssembly();
    }
    var romResult = applyProjectRom(project);
    if (!romResult.ok && project.rom) {
      notify('Project loaded, but ROM import failed: ' + romResult.error, 'error');
    }
    if (options.record !== false) {
      addRecent({
        key: (options.kind || 'project') + ':' + (options.path || project.name),
        name: project.name,
        kind: options.kind || 'project',
        description: project.description || options.description || '',
        path: options.path || '',
        source: project.source,
        romText: project.rom ? project.rom.text : '',
        project: project,
      });
    }
    refreshProjectForm();
    refreshSharePanel();
    updateModalHeader();
    if (options.close !== false) closeModal();
    if (options.message !== false) notify('Loaded ' + project.name, 'ok');
    return true;
  }

  function recordCurrentEditor(forceName) {
    var p = captureProject({ syncRom: false });
    var name = forceName || p.name;
    if (!p.source.trim() && !p.assembly.trim() && !p.rom) return;
    if (forceName) {
      p.name = forceName;
      state.project.name = forceName;
    }
    addRecent({
      key: 'editor:' + name,
      name: name,
      kind: 'editor',
      description: p.description || 'Editor workspace snapshot',
      path: '',
      source: p.source,
      romText: p.rom ? p.rom.text : '',
      project: p,
    });
  }

  function downloadText(name, text, mime) {
    var blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function copyText(text, message) {
    var done = function () { notify(message || 'Copied to clipboard', 'ok'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text);
      done();
    }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* ignore */ }
    ta.remove();
  }

  // ---------------------------------------------------------------------------
  // Index loading
  // ---------------------------------------------------------------------------
  async function fetchText(url) {
    var response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status + ' for ' + url);
    return response.text();
  }

  async function loadGalleryIndex() {
    if (state.galleryLoaded) return;
    try {
      var text = await fetchText('./examples/gallery.json');
      var parsed = JSON.parse(text);
      state.gallery = core.normalizeGalleryIndex(parsed);
      state.galleryLoaded = true;
    } catch (e) {
      state.gallery = [];
      state.galleryLoaded = true;
      notify('Could not load examples gallery: ' + e.message, 'error');
    }
    renderGallery();
  }
  async function loadTemplateIndex() {
    if (state.templatesLoaded) return;
    try {
      var text = await fetchText('./templates/index.json');
      var parsed = JSON.parse(text);
      state.templates = core.normalizeGalleryIndex({ items: (parsed.templates || []).map(function (t) {
        return Object.assign({}, t, { description: t.description, category: t.category });
      }) });
      state.templatesLoaded = true;
    } catch (e) {
      state.templates = [];
      state.templatesLoaded = true;
      notify('Could not load templates: ' + e.message, 'error');
    }
    renderTemplates();
  }

  async function loadExample(id) {
    var item = state.gallery.find(function (x) { return x.id === id; });
    if (!item) return;
    try {
      notify('Loading ' + item.title + '...');
      var source = await fetchText(assetUrl(item.file));
      var romText = '';
      var warnings = [];
      if (item.rom) {
        try { romText = await fetchText(assetUrl(item.rom)); }
        catch (e) { warnings.push('ROM file unavailable: ' + e.message); }
      }
      var project = core.createProject({
        name: item.title,
        description: item.description,
        entry: core.basename(item.file),
        source: source,
        rom: romText ? { text: romText } : null,
        palette: core.DEFAULT_PALETTE,
        tags: item.tags,
        assets: [],
      });
      loadProject(project, {
        kind: 'example',
        path: item.file,
        description: item.description,
        message: false,
      });
      if (warnings.length) notify(warnings.join(' '), 'error');
      else notify('Loaded example: ' + item.title + (romText ? ' (ROM imported)' : ''), 'ok');
      // Load any companion project note as an asset? Keep manifest small; no.
    } catch (e) {
      notify('Could not load example: ' + e.message, 'error');
    }
  }

  async function loadTemplate(id) {
    var item = state.templates.find(function (x) { return x.id === id; });
    if (!item) return;
    try {
      notify('Loading template ' + item.title + '...');
      var source = await fetchText(templateUrl(item.file));
      var project = core.createProject({
        name: item.title,
        description: item.description,
        entry: item.file,
        source: source,
        palette: core.DEFAULT_PALETTE,
        tags: item.tags,
      });
      loadProject(project, { kind: 'template', path: item.file, description: item.description, message: false });
      notify('Started from template: ' + item.title, 'ok');
    } catch (e) {
      notify('Could not load template: ' + e.message, 'error');
    }
  }

  // ---------------------------------------------------------------------------
  // Gallery / templates / recent rendering
  // ---------------------------------------------------------------------------
  function uniqueCategories(items) {
    var set = {};
    items.forEach(function (x) { if (x.category) set[x.category] = true; });
    return Object.keys(set).sort();
  }
  function renderGallery() {
    var grid = $('pw-gallery-grid');
    if (!grid) return;
    var categories = uniqueCategories(state.gallery);
    var select = $('pw-gallery-category');
    if (select) {
      var current = state.galleryCategory;
      select.innerHTML = '<option value="All">All categories</option>' + categories.map(function (c) {
        return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
      }).join('');
      select.value = categories.indexOf(current) >= 0 ? current : 'All';
      state.galleryCategory = select.value;
    }
    var search = state.gallerySearch.trim().toLowerCase();
    var items = state.gallery.filter(function (item) {
      if (state.galleryCategory !== 'All' && item.category !== state.galleryCategory) return false;
      if (!search) return true;
      return (item.title + ' ' + item.description + ' ' + item.tags.join(' ') + ' ' + item.category).toLowerCase().indexOf(search) >= 0;
    });
    if (!items.length) {
      grid.innerHTML = '<p class="pw-empty">No examples match that filter.</p>';
      return;
    }
    grid.innerHTML = items.map(function (item) {
      var thumb = item.thumbnail ? '<img class="pw-thumb" loading="lazy" src="' + esc(assetUrl(item.thumbnail)) + '" alt="' + esc(item.title) + ' thumbnail">' : '<div class="pw-thumb pw-thumb-fallback">' + esc(item.category) + '</div>';
      return '<article class="pw-card" data-id="' + esc(item.id) + '">' +
        thumb +
        '<div class="pw-card-body">' +
          '<div class="pw-card-head"><h3>' + esc(item.title) + '</h3><span class="pw-chip">' + esc(item.category) + '</span></div>' +
          '<p class="pw-card-desc">' + esc(item.description) + '</p>' +
          (item.controls ? '<p class="pw-controls"><strong>Controls:</strong> ' + esc(item.controls) + '</p>' : '') +
          '<div class="pw-tag-row">' + item.tags.map(function (t) { return '<span class="pw-tag">' + esc(t) + '</span>'; }).join('') + '</div>' +
          '<div class="pw-card-actions">' +
            '<button type="button" class="pw-btn primary" data-pw-action="load-example" data-id="' + esc(item.id) + '">Load example</button>' +
            (item.rom ? '<span class="pw-rom-note">+ .bsrom</span>' : '') +
            (item.difficulty ? '<span class="pw-difficulty">' + esc(item.difficulty) + '</span>' : '') +
          '</div>' +
        '</div>' +
      '</article>';
    }).join('');
  }

  function renderTemplates() {
    var grid = $('pw-template-grid');
    if (!grid) return;
    var categories = uniqueCategories(state.templates);
    var select = $('pw-template-category');
    if (select) {
      var current = state.templateCategory;
      select.innerHTML = '<option value="All">All categories</option>' + categories.map(function (c) {
        return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
      }).join('');
      select.value = categories.indexOf(current) >= 0 ? current : 'All';
      state.templateCategory = select.value;
    }
    var search = state.templateSearch.trim().toLowerCase();
    var items = state.templates.filter(function (item) {
      if (state.templateCategory !== 'All' && item.category !== state.templateCategory) return false;
      if (!search) return true;
      return (item.title + ' ' + item.description + ' ' + item.tags.join(' ') + ' ' + item.category).toLowerCase().indexOf(search) >= 0;
    });
    if (!items.length) {
      grid.innerHTML = '<p class="pw-empty">No templates match that filter.</p>';
      return;
    }
    grid.innerHTML = items.map(function (item) {
      return '<article class="pw-template-card">' +
        '<div class="pw-template-icon" aria-hidden="true">' + esc((item.category || 'T').slice(0, 2).toUpperCase()) + '</div>' +
        '<div class="pw-card-head"><h3>' + esc(item.title) + '</h3><span class="pw-chip">' + esc(item.category) + '</span></div>' +
        '<p class="pw-card-desc">' + esc(item.description) + '</p>' +
        '<div class="pw-tag-row">' + item.tags.map(function (t) { return '<span class="pw-tag">' + esc(t) + '</span>'; }).join('') + '</div>' +
        '<div class="pw-card-actions"><button type="button" class="pw-btn primary" data-pw-action="load-template" data-id="' + esc(item.id) + '">Use template</button></div>' +
      '</article>';
    }).join('');
  }

  function renderRecent() {
    var list = $('pw-recent-list');
    if (!list) return;
    if (!state.recents.length) {
      list.innerHTML = '<p class="pw-empty">No recent files yet. Load an example or template, save a project, or compile in the editor.</p>';
      return;
    }
    list.innerHTML = state.recents.map(function (item, index) {
      var kind = item.kind || 'project';
      var size = item.source ? core.utf8Encode(item.source).length : 0;
      var sub = [];
      if (size) sub.push(size + ' B source');
      if (item.romText) sub.push('ROM');
      if (item.project && item.project.assets && item.project.assets.length) sub.push(item.project.assets.length + ' assets');
      if (item.updatedAt) sub.push(formatTime(item.updatedAt));
      return '<div class="pw-recent-row" data-index="' + index + '">' +
        '<div class="pw-recent-main">' +
          '<div class="pw-recent-title"><span class="pw-chip">' + esc(kind) + '</span> <strong>' + esc(item.name) + '</strong></div>' +
          '<div class="pw-recent-sub">' + esc(sub.join(' · ')) + (item.description ? ' — ' + esc(item.description) : '') + '</div>' +
        '</div>' +
        '<div class="pw-recent-actions">' +
          '<button type="button" class="pw-btn primary" data-pw-action="open-recent" data-index="' + index + '">Open</button>' +
          '<button type="button" class="pw-btn ghost" data-pw-action="remove-recent" data-index="' + index + '" title="Remove from recent list">Remove</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  async function openRecent(index) {
    var item = state.recents[index];
    if (!item) return;
    if (item.project) {
      loadProject(item.project, { kind: item.kind, path: item.path, description: item.description, record: false });
      return;
    }
    if (item.source || item.romText) {
      loadProject(core.createProject({
        name: item.name,
        description: item.description,
        source: item.source,
        rom: item.romText ? { text: item.romText } : null,
      }), { kind: item.kind, path: item.path, description: item.description, record: false });
      return;
    }
    if (item.kind === 'example' && item.path) {
      await loadGalleryIndex();
      var ex = state.gallery.find(function (x) { return x.file === item.path; });
      if (ex) { await loadExample(ex.id); return; }
    }
    if (item.kind === 'template' && item.path) {
      await loadTemplateIndex();
      var tm = state.templates.find(function (x) { return x.file === item.path; });
      if (tm) { await loadTemplate(tm.id); return; }
    }
    notify('That recent entry has no stored content. Load the file again to refresh it.', 'error');
  }

  // ---------------------------------------------------------------------------
  // Project form and manifest
  // ---------------------------------------------------------------------------
  function renderProjectTab() {
    if (!state.modalEl) return;
    var p = state.project;
    var set = function (id, value) { var el = $(id); if (el) el.value = value == null ? '' : value; };
    set('pw-project-name', p.name);
    set('pw-project-desc', p.description);
    set('pw-project-author', p.author);
    set('pw-project-tags', (p.tags || []).join(', '));
    var paletteEl = $('pw-palette-grid');
    if (paletteEl) {
      paletteEl.innerHTML = p.palette.map(function (color, index) {
        return '<label class="pw-swatch" title="Palette entry ' + index + '">' +
          '<input type="color" data-pw-palette="' + index + '" value="' + esc(color.toLowerCase()) + '" aria-label="Palette color ' + index + '">' +
          '<span>' + index + '</span>' +
        '</label>';
      }).join('');
    }
    renderRomStatus();
    renderAssets();
    updateProjectSummary();
  }

  function renderRomStatus() {
    var el = $('pw-rom-status');
    if (!el) return;
    var rom = state.project.rom;
    if (!rom || !rom.text) {
      el.innerHTML = '<span class="pw-status-pill off">No ROM attached</span><span class="pw-muted">The project manifest can carry a BSROM 1 image.</span>';
    } else {
      var s = core.summarizeBsrom(rom.text);
      el.innerHTML = '<span class="pw-status-pill ' + (s.valid ? 'on' : 'bad') + '">' + (s.valid ? 'BSROM 1' : 'Invalid ROM') + '</span>' +
        '<span class="pw-muted">' + s.banks + ' bank' + (s.banks === 1 ? '' : 's') + ' · ' + formatBytes(s.bytes) + ' · ' + formatBytes(rom.text.length) + ' manifest text</span>';
    }
  }

  function renderAssets() {
    var el = $('pw-asset-list');
    if (!el) return;
    var assets = state.project.assets || [];
    if (!assets.length) {
      el.innerHTML = '<p class="pw-empty small">No asset files attached. Add .bssound.json, .bssprites.json, .bspack.json, .bsrom or other text files to bundle them with this project.</p>';
      return;
    }
    el.innerHTML = assets.map(function (asset, index) {
      return '<div class="pw-asset-row">' +
        '<div class="pw-asset-main"><span class="pw-chip">' + esc(asset.kind || 'asset') + '</span> <strong>' + esc(asset.name) + '</strong> <span class="pw-muted">' + formatBytes(asset.content.length) + '</span></div>' +
        '<div class="pw-asset-actions">' +
          '<button type="button" class="pw-btn ghost" data-pw-action="download-asset" data-index="' + index + '">Download</button>' +
          '<button type="button" class="pw-btn danger" data-pw-action="remove-asset" data-index="' + index + '">Remove</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  function updateProjectSummary() {
    var summaryEl = $('pw-summary');
    var previewEl = $('pw-manifest-preview');
    var el = $('pw-project-stats');
    if (el) el.textContent = formatBytes(core.utf8Encode(currentEditorSource()).length) + ' source · ' + formatBytes((state.project.rom ? state.project.rom.text.length : 0)) + ' ROM';
    if (summaryEl) {
      var summary = core.summarizeProject(captureProject({ syncRom: false }));
      summaryEl.innerHTML =
        '<div><span>Source</span><strong>' + summary.sourceLines + ' lines · ' + formatBytes(summary.sourceBytes) + '</strong></div>' +
        '<div><span>ROM</span><strong>' + (summary.romBanks ? summary.romBanks + ' banks · ' + formatBytes(summary.romBytes) : 'none') + '</strong></div>' +
        '<div><span>Assets</span><strong>' + summary.assetCount + ' · ' + formatBytes(summary.assetBytes) + '</strong></div>' +
        '<div><span>Palette</span><strong>' + summary.paletteCount + ' colors</strong></div>';
    }
    if (previewEl) {
      var p = captureProject({ syncRom: false });
      p.updatedAt = new Date().toISOString();
      var preview = JSON.parse(core.projectToJson(p, true));
      if (preview.source && preview.source.length > 20000) preview.source = preview.source.slice(0, 20000) + '\n… (' + (p.source.length - 20000) + ' more chars)';
      if (preview.rom && preview.rom.text && preview.rom.text.length > 12000) preview.rom.text = preview.rom.text.slice(0, 12000) + '\n… (truncated in preview)';
      previewEl.textContent = JSON.stringify(preview, null, 2);
    }
  }

  function updateModalHeader() {
    var el = $('project-modal-current');
    if (el) el.textContent = state.project.name + ' · ' + state.project.palette.length + '-color palette';
    var stats = $('pw-project-stats');
    if (stats) stats.textContent = formatBytes(core.utf8Encode(currentEditorSource()).length) + ' source';
  }

  function renderSharePanel() {
    var textarea = $('pw-share-link');
    var preview = $('pw-share-preview');
    var filesEl = $('pw-share-files');
    if (!textarea) return;
    var p = captureProject({ syncRom: true });
    var link = '';
    try { link = core.encodeShareUrl(p, window.location.href.split('#')[0]); }
    catch (e) { notify('Could not encode share link: ' + e.message, 'error'); }
    textarea.value = link;
    if (preview) {
      var token = link.indexOf('#proj=') >= 0 ? link.slice(link.indexOf('#proj=') + 6) : '';
      preview.innerHTML = '<div><span>Project</span><strong>' + esc(p.name) + '</strong></div>' +
        '<div><span>Share link length</span><strong>' + link.length.toLocaleString() + ' chars</strong></div>' +
        '<div><span>Compressed payload</span><strong>' + Math.max(0, token.length - 4).toLocaleString() + ' base64 chars</strong></div>' +
        '<div><span>Changes</span><strong>' + (p.source.length ? 'source + manifest included' : 'manifest only') + '</strong></div>';
    }
    var files = core.exportFiles(p);
    if (filesEl) {
      filesEl.innerHTML = files.map(function (file, index) {
        return '<div class="pw-file-row"><div class="pw-asset-main"><strong>' + esc(file.name) + '</strong> <span class="pw-muted">' + formatBytes(core.utf8Encode(file.text).length) + '</span></div>' +
          '<div class="pw-asset-actions"><button type="button" class="pw-btn ghost" data-pw-action="download-export" data-index="' + index + '">Download</button></div></div>';
      }).join('');
      state.lastExportFiles = files;
    }
  }
  function refreshSharePanel() {
    if (state.activeTab === 'share') renderSharePanel();
  }
  function refreshProjectForm() {
    if (state.activeTab === 'project') renderProjectTab();
    updateModalHeader();
  }

  function updateProjectField(name, value) {
    state.project = core.normalizeProject(Object.assign({}, state.project, (function () {
      var o = {}; o[name] = value; return o;
    })()));
    updateModalHeader();
    if (state.activeTab === 'project') {
      if (name === 'tags') { /* normalized */ } else if ($('pw-manifest-preview')) updateProjectSummary();
    }
  }

  // ---------------------------------------------------------------------------
  // Modal markup / events
  // ---------------------------------------------------------------------------
  function ensureModal() {
    if (state.modalEl) return state.modalEl;
    var wrapper = document.createElement('div');
    wrapper.id = 'project-modal';
    wrapper.className = 'pw-modal hidden';
    wrapper.setAttribute('role', 'dialog');
    wrapper.setAttribute('aria-modal', 'true');
    wrapper.setAttribute('aria-labelledby', 'project-modal-title');
    wrapper.innerHTML =
      '<div class="pw-panel" role="document">' +
        '<header class="pw-head">' +
          '<div class="pw-head-title"><span class="pw-mark" aria-hidden="true">P</span><div><h2 id="project-modal-title">Projects &amp; examples</h2><div id="project-modal-current" class="pw-head-sub"></div></div></div>' +
          '<button type="button" class="pw-btn ghost" id="pw-close" title="Close (Escape)">Close</button>' +
        '</header>' +
        '<nav class="pw-tabs" role="tablist" aria-label="Project workflow">' +
          '<button type="button" class="pw-tab active" role="tab" aria-selected="true" data-pw-tab="gallery">Examples gallery</button>' +
          '<button type="button" class="pw-tab" role="tab" aria-selected="false" data-pw-tab="templates">Templates</button>' +
          '<button type="button" class="pw-tab" role="tab" aria-selected="false" data-pw-tab="recent">Recent files</button>' +
          '<button type="button" class="pw-tab" role="tab" aria-selected="false" data-pw-tab="project">Project &amp; manifest</button>' +
          '<button type="button" class="pw-tab" role="tab" aria-selected="false" data-pw-tab="share">Share &amp; export</button>' +
        '</nav>' +
        '<div class="pw-body">' +
          '<section class="pw-section active" data-pw-panel="gallery" role="tabpanel">' +
            '<div class="pw-toolbar">' +
              '<input type="search" id="pw-gallery-search" placeholder="Search examples, tags, controls…" aria-label="Search examples">' +
              '<select id="pw-gallery-category" aria-label="Filter examples by category"></select>' +
              '<button type="button" class="pw-btn ghost" id="pw-gallery-refresh">Reload list</button>' +
              '<span class="pw-muted pw-toolbar-note">One click loads source and any bundled ROM into the editor.</span>' +
            '</div>' +
            '<div id="pw-gallery-grid" class="pw-card-grid"><p class="pw-empty">Loading examples…</p></div>' +
          '</section>' +
          '<section class="pw-section" data-pw-panel="templates" role="tabpanel">' +
            '<div class="pw-toolbar">' +
              '<input type="search" id="pw-template-search" placeholder="Search templates…" aria-label="Search templates">' +
              '<select id="pw-template-category" aria-label="Filter templates by category"></select>' +
              '<button type="button" class="pw-btn ghost" id="pw-template-refresh">Reload list</button>' +
              '<span class="pw-muted pw-toolbar-note">Templates compile as valid Bscript starters you can edit.</span>' +
            '</div>' +
            '<div id="pw-template-grid" class="pw-template-grid"><p class="pw-empty">Loading templates…</p></div>' +
          '</section>' +
          '<section class="pw-section" data-pw-panel="recent" role="tabpanel">' +
            '<div class="pw-toolbar">' +
              '<span class="pw-toolbar-note">The last ' + core.MAX_RECENT + ' examples, templates, saved projects and editor snapshots are stored in this browser.</span>' +
              '<button type="button" class="pw-btn danger" id="pw-clear-recent">Clear recent</button>' +
            '</div>' +
            '<div id="pw-recent-list" class="pw-recent-list"></div>' +
          '</section>' +
          '<section class="pw-section" data-pw-panel="project" role="tabpanel">' +
            '<div class="pw-project-layout">' +
              '<div class="pw-form-col">' +
                '<div class="pw-card-block">' +
                  '<div class="pw-block-head"><h3>Project manifest</h3><span class="pw-chip">bsproj v1</span></div>' +
                  '<div class="pw-field-grid two">' +
                    '<label class="pw-field">Name <input type="text" id="pw-project-name" maxlength="120" autocomplete="off" spellcheck="false"></label>' +
                    '<label class="pw-field">Author <input type="text" id="pw-project-author" maxlength="120" autocomplete="off" spellcheck="false"></label>' +
                  '</div>' +
                  '<label class="pw-field">Description <textarea id="pw-project-desc" rows="2" maxlength="2000"></textarea></label>' +
                  '<label class="pw-field">Tags (comma separated) <input type="text" id="pw-project-tags" autocomplete="off" spellcheck="false" placeholder="game, 3d, raycaster"></label>' +
                  '<div class="pw-button-row">' +
                    '<label class="pw-btn primary pw-file-btn">Import project / files<input type="file" id="pw-import-files" multiple accept=".bsproj.json,.bs,.bsrom,.bssound.json,.bssprites.json,.bspack.json,.json,.txt"></label>' +
                    '<button type="button" class="pw-btn" id="pw-export-project">Save .bsproj.json</button>' +
                    '<button type="button" class="pw-btn ghost" id="pw-save-recent">Save to recent</button>' +
                  '</div>' +
                  '<p class="pw-hint">Multi-file import accepts a .bsproj.json bundle, or a selection of .bs + .bsrom + asset JSON files. Imported text is treated as data only.</p>' +
                '</div>' +
                '<div class="pw-card-block">' +
                  '<div class="pw-block-head"><h3>ROM image</h3><span class="pw-chip">BSROM 1</span></div>' +
                  '<div id="pw-rom-status" class="pw-rom-status"></div>' +
                  '<div class="pw-button-row">' +
                    '<label class="pw-btn pw-file-btn">Import .bsrom<input type="file" id="pw-rom-file" accept=".bsrom,.txt"></label>' +
                    '<button type="button" class="pw-btn" id="pw-sync-rom" title="Read the current emulator ROM image into this project">Sync from emulator</button>' +
                    '<button type="button" class="pw-btn danger" id="pw-clear-rom">Clear ROM</button>' +
                  '</div>' +
                  '<p class="pw-hint">The emulator ROM image is in memory; saving a project embeds the current ROM as BSROM text so the project is self-contained.</p>' +
                '</div>' +
                '<div class="pw-card-block">' +
                  '<div class="pw-block-head"><h3>Bundled assets</h3><span class="pw-chip" id="pw-asset-count">0 files</span></div>' +
                  '<div class="pw-button-row">' +
                    '<label class="pw-btn pw-file-btn">Add asset files<input type="file" id="pw-asset-files" multiple accept=".json,.bssound.json,.bssprites.json,.bspack.json,.bsrom,.txt"></label>' +
                  '</div>' +
                  '<div id="pw-asset-list" class="pw-asset-list"></div>' +
                  '<p class="pw-hint">Asset files are embedded as text in the manifest so a .bsproj.json export remains a single self-contained file. Project JSON is data and is never executed on import.</p>' +
                '</div>' +
              '</div>' +
              '<aside class="pw-side-col">' +
                '<div class="pw-card-block">' +
                  '<div class="pw-block-head"><h3>Palette</h3><span class="pw-chip">16 colors</span></div>' +
                  '<div id="pw-palette-grid" class="pw-palette-grid"></div>' +
                  '<div class="pw-button-row"><button type="button" class="pw-btn ghost" id="pw-palette-reset">Reset default palette</button></div>' +
                  '<p class="pw-hint">The shared 16-color palette is stored in the manifest and exported as palette.json for bitmap, sprite and data tools.</p>' +
                '</div>' +
                '<div class="pw-card-block">' +
                  '<div class="pw-block-head"><h3>Summary</h3><span class="pw-muted" id="pw-project-stats"></span></div>' +
                  '<div id="pw-summary" class="pw-summary"></div>' +
                '</div>' +
                '<div class="pw-card-block">' +
                  '<div class="pw-block-head"><h3>Manifest preview</h3><span class="pw-muted">source truncated if huge</span></div>' +
                  '<pre id="pw-manifest-preview" class="pw-manifest-preview"></pre>' +
                '</div>' +
              '</aside>' +
            '</div>' +
          '</section>' +
          '<section class="pw-section" data-pw-panel="share" role="tabpanel">' +
            '<div class="pw-share-layout">' +
              '<div class="pw-card-block">' +
                '<div class="pw-block-head"><h3>Shareable link</h3><span class="pw-chip">LZ1 compressed</span></div>' +
                '<p class="pw-hint">The project source, ROM, palette and assets are compressed into the link fragment after #proj=. Opening the link loads the project into Bssembler.</p>' +
                '<textarea id="pw-share-link" class="pw-link-box" readonly rows="4" aria-label="Shareable project link"></textarea>' +
                '<div class="pw-button-row">' +
                  '<button type="button" class="pw-btn primary" id="pw-copy-link">Copy link</button>' +
                  '<button type="button" class="pw-btn" id="pw-open-link">Open link in new tab</button>' +
                  '<button type="button" class="pw-btn ghost" id="pw-refresh-share">Regenerate</button>' +
                '</div>' +
                '<div id="pw-share-preview" class="pw-summary"></div>' +
              '</div>' +
              '<div class="pw-card-block">' +
                '<div class="pw-block-head"><h3>Load a shared link</h3><span class="pw-chip">Import</span></div>' +
                '<p class="pw-hint">Paste a full Bssembler share URL or just the token from after #proj=.</p>' +
                '<textarea id="pw-share-input" class="pw-link-box" rows="3" placeholder="http://…/index.html#proj=LZ1.…" aria-label="Shared project link or token"></textarea>' +
                '<div class="pw-button-row"><button type="button" class="pw-btn primary" id="pw-load-share">Load shared project</button></div>' +
              '</div>' +
              '<div class="pw-card-block pw-wide">' +
                '<div class="pw-block-head"><h3>Self-contained project export</h3><span class="pw-chip">.bsproj.json</span></div>' +
                '<p class="pw-hint">The manifest embeds source, BSROM text, palette and asset files. Save the bundle or download individual files below.</p>' +
                '<div class="pw-button-row">' +
                  '<button type="button" class="pw-btn primary" id="pw-share-save-project">Save .bsproj.json</button>' +
                  '<button type="button" class="pw-btn" id="pw-share-copy-manifest">Copy manifest JSON</button>' +
                '</div>' +
                '<div id="pw-share-files" class="pw-file-list"></div>' +
              '</div>' +
            '</div>' +
          '</section>' +
        '</div>' +
        '<footer class="pw-foot"><span id="pw-status" class="pw-status" role="status" aria-live="polite">Ready</span><span id="pw-foot-hint" class="pw-muted">Projects are stored locally; nothing is uploaded.</span></footer>' +
      '</div>';
    document.body.appendChild(wrapper);
    var toast = document.createElement('div');
    toast.id = 'pw-toast';
    toast.className = 'pw-toast hidden';
    toast.setAttribute('role', 'status');
    document.body.appendChild(toast);
    state.modalEl = wrapper;
    bindModal(wrapper);
    return wrapper;
  }

  function bindModal(modal) {
    modal.addEventListener('mousedown', function (e) {
      if (e.target === modal) closeModal();
    });
    modal.addEventListener('click', function (e) {
      var tabBtn = e.target.closest('[data-pw-tab]');
      if (tabBtn) { setTab(tabBtn.dataset.pwTab); return; }
      var actionBtn = e.target.closest('[data-pw-action]');
      if (actionBtn) {
        var action = actionBtn.dataset.pwAction;
        if (action === 'load-example') loadExample(actionBtn.dataset.id);
        else if (action === 'load-template') loadTemplate(actionBtn.dataset.id);
        else if (action === 'open-recent') openRecent(Number(actionBtn.dataset.index));
        else if (action === 'remove-recent') {
          state.recents.splice(Number(actionBtn.dataset.index), 1);
          writeRecents(); renderRecent();
        } else if (action === 'download-asset') {
          var asset = state.project.assets[Number(actionBtn.dataset.index)];
          if (asset) downloadText(asset.name, asset.content, asset.name.endsWith('.json') ? 'application/json' : 'text/plain');
        } else if (action === 'remove-asset') {
          state.project.assets.splice(Number(actionBtn.dataset.index), 1);
          renderAssets();
          var count = $('pw-asset-count'); if (count) count.textContent = state.project.assets.length + ' files';
          updateProjectSummary();
        } else if (action === 'download-export') {
          var files = state.lastExportFiles || core.exportFiles(captureProject({ syncRom: true }));
          var file = files[Number(actionBtn.dataset.index)];
          if (file) downloadText(file.name, file.text, file.mime);
        }
        return;
      }
    });
    modal.addEventListener('input', function (e) {
      var t = e.target;
      if (t.id === 'pw-gallery-search') { state.gallerySearch = t.value; renderGallery(); }
      else if (t.id === 'pw-template-search') { state.templateSearch = t.value; renderTemplates(); }
      else if (t.id === 'pw-project-name') updateProjectField('name', t.value);
      else if (t.id === 'pw-project-desc') updateProjectField('description', t.value);
      else if (t.id === 'pw-project-author') updateProjectField('author', t.value);
      else if (t.id === 'pw-project-tags') updateProjectField('tags', t.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean));
      else if (t.dataset && t.dataset.pwPalette != null) {
        var idx = Number(t.dataset.pwPalette);
        if (idx >= 0 && idx < 16) {
          state.project.palette = core.normalizePalette(state.project.palette);
          state.project.palette[idx] = core.normalizeHexColor(t.value, state.project.palette[idx]);
          updateProjectSummary();
        }
      }
    });
    modal.addEventListener('change', function (e) {
      var t = e.target;
      if (t.id === 'pw-gallery-category') { state.galleryCategory = t.value; renderGallery(); }
      else if (t.id === 'pw-template-category') { state.templateCategory = t.value; renderTemplates(); }
      else if (t.id === 'pw-import-files') handleImportFiles(t.files).finally(function () { t.value = ''; });
      else if (t.id === 'pw-rom-file') handleRomFile(t.files && t.files[0]).finally(function () { t.value = ''; });
      else if (t.id === 'pw-asset-files') handleAssetFiles(t.files).finally(function () { t.value = ''; });
    });
    var closeBtn = $('pw-close');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    var bindClick = function (id, fn) { var el = $(id); if (el) el.addEventListener('click', fn); };
    bindClick('pw-gallery-refresh', function () { state.galleryLoaded = false; $('pw-gallery-grid').innerHTML = '<p class="pw-empty">Loading examples…</p>'; loadGalleryIndex(); });
    bindClick('pw-template-refresh', function () { state.templatesLoaded = false; $('pw-template-grid').innerHTML = '<p class="pw-empty">Loading templates…</p>'; loadTemplateIndex(); });
    bindClick('pw-clear-recent', function () { state.recents = []; writeRecents(); renderRecent(); notify('Recent files cleared', 'ok'); });
    bindClick('pw-export-project', function () { saveProjectFile(); });
    bindClick('pw-save-recent', function () { recordCurrentEditor(); notify('Saved current project to recent files', 'ok'); });
    bindClick('pw-sync-rom', function () {
      var text = readCurrentRomText();
      if (!text) { notify('The emulator ROM is empty. Import a .bsrom first.', 'error'); return; }
      state.project.rom = core.normalizeRom(text);
      renderRomStatus(); updateProjectSummary();
      notify('Synced ROM from emulator (' + formatBytes(text.length) + ')', 'ok');
    });
    bindClick('pw-clear-rom', function () {
      state.project.rom = null;
      if (typeof window.importRomText === 'function') { try { window.importRomText('BSROM 1\n'); } catch (e) { /* ignore */ } }
      renderRomStatus(); updateProjectSummary();
      notify('ROM cleared from project and emulator', 'ok');
    });
    bindClick('pw-palette-reset', function () {
      state.project.palette = core.normalizePalette(core.DEFAULT_PALETTE);
      renderProjectTab();
      notify('Palette reset to Bssembler defaults', 'ok');
    });
    bindClick('pw-copy-link', function () {
      var ta = $('pw-share-link');
      if (ta) copyText(ta.value, 'Share link copied');
    });
    bindClick('pw-open-link', function () {
      var ta = $('pw-share-link');
      if (ta && ta.value) window.open(ta.value, '_blank', 'noopener');
    });
    bindClick('pw-refresh-share', function () { renderSharePanel(); notify('Share link regenerated', 'ok'); });
    bindClick('pw-load-share', function () { loadShareFromInput(); });
    bindClick('pw-share-save-project', function () { saveProjectFile(); });
    bindClick('pw-share-copy-manifest', function () { copyText(core.projectToJson(captureProject({ syncRom: true }), false), 'Manifest copied'); });
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && state.modalEl && !state.modalEl.classList.contains('hidden')) {
        e.preventDefault();
        closeModal();
      }
    });
  }

  async function handleRomFile(file) {
    if (!file) return;
    try {
      var text = await file.text();
      state.project.rom = core.normalizeRom(text);
      var result = applyProjectRom(state.project);
      renderRomStatus();
      updateProjectSummary();
      if (!result.ok) notify('Could not import ROM: ' + result.error, 'error');
      else notify('Attached ' + file.name + ' to project and emulator', 'ok');
    } catch (e) {
      notify('Could not read ROM file: ' + e.message, 'error');
    }
  }

  async function handleAssetFiles(fileList) {
    var files = Array.from(fileList || []);
    if (!files.length) return;
    var added = 0;
    for (var i = 0; i < files.length; i++) {
      try {
        var text = await files[i].text();
        var info = core.inferAssetFormat(files[i].name, text);
        if (info.kind === 'rom') {
          state.project.rom = core.normalizeRom(text);
          applyProjectRom(state.project);
        } else {
          state.project.assets.push({
            name: files[i].name,
            kind: info.kind,
            format: info.format,
            content: text,
            size: text.length,
          });
          added++;
        }
      } catch (e) {
        notify('Could not read ' + files[i].name + ': ' + e.message, 'error');
      }
    }
    state.project = core.normalizeProject(state.project);
    renderProjectTab();
    notify(added ? 'Attached ' + added + ' asset file' + (added === 1 ? '' : 's') : 'Attached ROM file', 'ok');
  }

  async function handleImportFiles(fileList) {
    var files = Array.from(fileList || []);
    if (!files.length) return;
    var bundle = [];
    for (var i = 0; i < files.length; i++) {
      try { bundle.push({ name: files[i].name, text: await files[i].text() }); }
      catch (e) { bundle.push({ name: files[i].name, text: '' }); }
    }
    var result = core.buildProjectFromFiles(bundle);
    if (!result.project) {
      notify(result.errors.join('; ') || 'No supported files found', 'error');
      return;
    }
    loadProject(result.project, {
      kind: 'import',
      path: result.consumed.join(', '),
      message: false,
    });
    if (result.errors.length) notify(result.errors.join('; '), 'error');
    else if (result.warnings.length) notify(result.warnings.join('; '), 'error');
    else notify('Imported project from ' + result.consumed.length + ' file' + (result.consumed.length === 1 ? '' : 's'), 'ok');
  }

  function saveProjectFile() {
    var p = captureProject({ syncRom: true });
    var slug = core.slugify(p.name);
    downloadText(slug + '.bsproj.json', core.projectToJson(p, false), 'application/json');
    addRecent({
      key: 'project:' + p.name,
      name: p.name,
      kind: 'project',
      description: p.description,
      path: slug + '.bsproj.json',
      source: p.source,
      romText: p.rom ? p.rom.text : '',
      project: p,
    });
    notify('Saved ' + slug + '.bsproj.json', 'ok');
  }

  function loadShareFromInput() {
    var input = $('pw-share-input');
    if (!input) return;
    var raw = input.value.trim();
    if (!raw) { notify('Paste a share link or token first.', 'error'); return; }
    var token = core.extractShareTokenFromUrl(raw);
    if (!token && /^(LZ1|B64)\./.test(raw)) token = raw;
    if (!token) { notify('No #proj= token found in that link.', 'error'); return; }
    try {
      var project = core.decodeShareToken(token);
      loadProject(project, { kind: 'share', path: 'Shared link', record: true });
      input.value = '';
    } catch (e) {
      notify('Could not load shared project: ' + e.message, 'error');
    }
  }

  function setTab(name) {
    var allowed = ['gallery', 'templates', 'recent', 'project', 'share'];
    if (allowed.indexOf(name) < 0) name = 'gallery';
    state.activeTab = name;
    if (!state.modalEl) return;
    var tabs = state.modalEl.querySelectorAll('[data-pw-tab]');
    for (var i = 0; i < tabs.length; i++) {
      var active = tabs[i].dataset.pwTab === name;
      tabs[i].classList.toggle('active', active);
      tabs[i].setAttribute('aria-selected', active ? 'true' : 'false');
    }
    var panels = state.modalEl.querySelectorAll('[data-pw-panel]');
    for (var j = 0; j < panels.length; j++) {
      panels[j].classList.toggle('active', panels[j].dataset.pwPanel === name);
    }
    if (name === 'gallery') loadGalleryIndex();
    else if (name === 'templates') loadTemplateIndex();
    else if (name === 'recent') renderRecent();
    else if (name === 'project') { renderProjectTab(); }
    else if (name === 'share') { renderSharePanel(); }
  }

  function openModal(tab) {
    ensureModal();
    state.recents = safeReadRecents();
    state.modalEl.classList.remove('hidden');
    document.body.classList.add('pw-modal-open');
    renderRecent();
    renderProjectTab();
    setTab(tab || state.activeTab || 'gallery');
    var closeBtn = $('pw-close');
    if (closeBtn) closeBtn.focus();
  }
  function closeModal() {
    if (!state.modalEl) return;
    state.modalEl.classList.add('hidden');
    document.body.classList.remove('pw-modal-open');
  }
  function toggleModal() {
    if (state.modalEl && !state.modalEl.classList.contains('hidden')) closeModal();
    else openModal();
  }

  function checkHandoff() {
    var search = window.location.search || '';
    if (!/(?:^|[?&])handoff=1(?:&|$)/.test(search)) return false;
    var raw = null;
    try {
      raw = localStorage.getItem(HANDOFF_KEY);
      localStorage.removeItem(HANDOFF_KEY);
    } catch (e) { raw = null; }
    try {
      var url = new URL(window.location.href);
      url.searchParams.delete('handoff');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch (e) { /* ignore URL cleanup */ }
    if (!raw) {
      notify('No handoff payload was waiting. Send an export or project from Sound Studio first.', 'error');
      return true;
    }
    var payload;
    try { payload = JSON.parse(raw); } catch (e) {
      notify('Handoff data was not valid JSON: ' + e.message, 'error');
      return true;
    }
    var result = core.applyMainEditorHandoff(payload);
    if (!result.ok) {
      notify('Could not open handoff: ' + result.error, 'error');
      return true;
    }
    if (result.action === 'replace') {
      var ok = loadProject(result.project, {
        kind: 'handoff',
        path: result.filename || result.name,
        record: true,
        message: false,
      });
      if (ok) notify('Loaded ' + result.name + ' from Sound Studio' + (result.project.rom ? ' with ROM data.' : '.'), 'ok');
      return true;
    }
    if (result.action === 'attach') {
      var current = captureProject({ syncRom: false });
      current.assets.push(result.asset);
      state.project = core.normalizeProject(current);
      openModal('project');
      updateModalHeader();
      notify('Attached ' + result.asset.name + ' to the current project. Save the project bundle to keep it.', 'ok');
      return true;
    }
    return true;
  }

  function checkShareLink() {
    var hash = window.location.hash || '';
    var search = window.location.search || '';
    var token = core.extractShareTokenFromUrl(window.location.href);
    if (!token) return;
    try {
      var project = core.decodeShareToken(token);
      loadProject(project, { kind: 'share', path: 'Shared link', record: true, message: false });
      notify('Loaded shared project: ' + project.name, 'ok');
      try { history.replaceState(null, '', window.location.pathname + search); } catch (e) { /* ignore */ }
    } catch (e) {
      notify('Shared link could not be opened: ' + e.message, 'error');
    }
  }

  function addProjectButton() {
    var actions = document.querySelector('.app-topbar-actions');
    if (!actions || $('project-open')) return;
    var btn = document.createElement('button');
    btn.id = 'project-open';
    btn.type = 'button';
    btn.className = 'app-btn';
    btn.textContent = 'Projects';
    btn.title = 'Examples gallery, templates, recent files, project manifest and sharing';
    btn.addEventListener('click', function () { toggleModal(); });
    var docs = actions.querySelector('a[href*="documentation"]');
    if (docs) actions.insertBefore(btn, docs);
    else actions.insertBefore(btn, actions.firstChild);
  }

  function hookEditorEvents() {
    var compileBtn = $('bscript-compile-v2');
    if (compileBtn) {
      compileBtn.addEventListener('click', function () {
        if (state.suppressCompileRecord) return;
        var p = captureProject({ syncRom: false });
        p.assembly = currentEditorAssembly();
        state.project = p;
        recordCurrentEditor();
        updateModalHeader();
      });
    }
    var openBtn = $('bscript-open');
    if (openBtn) openBtn.addEventListener('click', function () {
      setTimeout(function () {
        var name = window.bscriptFile && window.bscriptFile.name ? window.bscriptFile.name.replace(/\.bs$/i, '') : '';
        if (name) {
          state.project.name = name;
          recordCurrentEditor(name);
          updateModalHeader();
        }
      }, 900);
    });
    var saveAs = $('bscript-save-as');
    if (saveAs) saveAs.addEventListener('click', function () {
      setTimeout(function () {
        if (window.bscriptFile && window.bscriptFile.name) {
          var name = window.bscriptFile.name.replace(/\.bs$/i, '');
          state.project.name = name;
          recordCurrentEditor(name);
          updateModalHeader();
        }
      }, 900);
    });
  }

  function init() {
    state.recents = safeReadRecents();
    try { state.project.source = currentEditorSource(); } catch (e) { /* ignore */ }
    addProjectButton();
    ensureModal();
    hookEditorEvents();
    // Let index.js finish its initial compile before reading a handoff or share link.
    setTimeout(function () {
      var handled = false;
      try { handled = checkHandoff(); } catch (e) { handled = false; }
      if (!handled) checkShareLink();
    }, 0);
  }

  window.BssProjectWorkflow = {
    open: openModal,
    close: closeModal,
    toggle: toggleModal,
    setTab: setTab,
    loadProject: function (project, options) { return loadProject(project, options); },
    loadExample: loadExample,
    loadTemplate: loadTemplate,
    getProject: function () { return captureProject({ syncRom: false }); },
    getRecents: function () { return state.recents.slice(); },
    addRecent: addRecent,
    decodeShareToken: function (token) { return core.decodeShareToken(token); },
    encodeShareToken: function (project) { return core.encodeShareToken(project || captureProject({ syncRom: false })); },
    refresh: function () {
      state.recents = safeReadRecents();
      renderRecent(); renderProjectTab(); updateModalHeader();
      if (state.activeTab === 'share') renderSharePanel();
    },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
