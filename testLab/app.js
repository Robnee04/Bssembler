(function () {
  'use strict';

  var C = window.BssTestCore;
  var STORE_PREFIX = 'bsTestLab.';
  var KEYS = {
    manifest: 'bsTestLab.manifest.v1',
    fixtures: 'bsTestLab.fixtures.v1',
    snapshots: 'bsTestLab.snapshots.v1',
  };
  var MAX_SNAPSHOTS = 40;

  function $(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function safeFile(name, fallback) {
    var s = String(name || fallback || 'file').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
    return s || fallback || 'file';
  }
  function shortHash(h, n) {
    h = String(h || '');
    return h.length > (n || 12) ? h.slice(0, n || 12) + '…' : h;
  }
  function nextTick() {
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  }
  function cloneJson(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

  function readStore(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }
  function writeStore(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      toast('Could not save to localStorage: ' + (e && e.message ? e.message : e), 'error');
      return false;
    }
  }

  // ---- application state ----------------------------------------------------
  var state = {
    frameReady: false,
    harness: null,
    ready: false,
    running: false,
    raf: 0,
    recording: false,
    dragging: false,
    binary: '',
    sourceName: '',
    sourceText: '',
    romText: '',
    scale: 2,
    seed: 0x1234abcd,
    maxPerFrame: 50000,
    frameIntervalMs: 16,
    heldKeys: new Map(),
    liveState: null,
    manifest: null,
    manifestSource: 'built-in',
    checkedCases: {},
    lastResults: {},
    selectedCaseId: null,
    builtinFixtures: [],
    savedFixtures: [],
    savedFixtureRaw: [],
    currentFixture: null,
    currentFixtureKey: null,
    lastReplayResult: null,
    snapshots: [],
    selectedSnapshotId: null,
    lastDiff: null,
    lastPng: null,
    lastGif: null,
    toastTimer: 0,
  };

  // ---- storage restoration --------------------------------------------------
  function snapshotStorageNow() {
    var copy = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        copy[k] = localStorage.getItem(k);
      }
    } catch (e) {}
    return copy;
  }
  function restoreOriginalStorage() {
    var orig = window.__testLabOriginalStorage;
    if (!orig) return false;
    try {
      var remove = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(STORE_PREFIX) !== 0 && !Object.prototype.hasOwnProperty.call(orig, k)) remove.push(k);
      }
      for (var r = 0; r < remove.length; r++) localStorage.removeItem(remove[r]);
      Object.keys(orig).forEach(function (key) {
        if (key.indexOf(STORE_PREFIX) === 0) return;
        if (localStorage.getItem(key) !== orig[key]) localStorage.setItem(key, orig[key]);
      });
    } catch (e) {}
    return true;
  }

  // ---- toast / status helpers ----------------------------------------------
  function toast(message, kind) {
    var el = $('toast');
    if (!el) return;
    el.textContent = String(message == null ? '' : message);
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3400);
  }
  function setAppStatus(text, kind) {
    var el = $('app-status');
    if (!el) return;
    el.textContent = text;
    el.className = 'pill' + (kind ? ' ' + kind : '');
  }
  function setSourceStatus(text, kind) {
    var el = $('source-status');
    if (!el) return;
    el.textContent = text;
    el.className = 'hint' + (kind ? ' ' + kind : '');
  }
  function setPreviewStatus(text, kind) {
    var el = $('preview-status');
    if (!el) return;
    el.textContent = text;
  }
  function setStatus(which, text, kind) {
    var el = $(which);
    if (!el) return;
    el.textContent = text;
    el.className = 'hint' + (kind ? ' ' + kind : '');
  }
  function setReplayStatus(text, kind) { setStatus('replay-status', text, kind); }
  function setSnapshotStatus(text, kind) { setStatus('snapshot-status', text, kind); }
  function setCaptureStatus(text, kind) { setStatus('capture-status', text, kind); }
  function setRegressionStatus(text, kind) { setStatus('regression-status', text, kind); }

  function downloadBlob(filename, blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }
  function downloadText(filename, text, mime) {
    downloadBlob(filename, new Blob([text], { type: mime || 'text/plain;charset=utf-8' }));
  }
  function downloadDataUrl(filename, dataUrl) {
    var a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  function fileText(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result == null ? '' : reader.result)); };
      reader.onerror = function () { reject(reader.error || new Error('Could not read file')); };
      reader.readAsText(file);
    });
  }

  // ---- app frame bootstrap --------------------------------------------------
  function waitForFrame() {
    var frame = $('app-frame');
    return new Promise(function (resolve, reject) {
      var deadline = performance.now() + 15000;
      function check() {
        var w = frame.contentWindow;
        var d = frame.contentDocument;
        if (w && d && d.readyState === 'complete' && d.getElementById('binary-code') && typeof w.emulate === 'function') {
          resolve({ w: w, d: d });
          return;
        }
        if (performance.now() > deadline) {
          reject(new Error('Timed out waiting for the Bssembler app frame'));
          return;
        }
        setTimeout(check, 25);
      }
      check();
    });
  }
  function silenceIframeStorage(w) {
    try {
      var proto = w.Storage && w.Storage.prototype;
      if (proto && proto !== window.Storage.prototype) {
        if (!proto.__testLabOrig) {
          proto.__testLabOrig = { setItem: proto.setItem, removeItem: proto.removeItem };
          proto.setItem = function () { return undefined; };
          proto.removeItem = function () { return undefined; };
        }
      }
    } catch (e) {}
  }
  async function injectHarness(w) {
    var coreSrc = await (await fetch('test-core.js', { cache: 'no-store' })).text();
    var harnessSrc = await (await fetch('harness.js', { cache: 'no-store' })).text();
    function inject(src) {
      var script = w.document.createElement('script');
      script.textContent = src;
      (w.document.body || w.document.documentElement).appendChild(script);
      if (script.parentNode) script.parentNode.removeChild(script);
    }
    inject(coreSrc);
    if (!w.BssTestCore) throw new Error('Core script failed to load in app frame');
    inject(harnessSrc);
    if (!w.__testLabHarness) throw new Error('Harness failed to install in app frame');
    w.__testLabHarness.init();
    return w.__testLabHarness;
  }
  async function ensureFrame() {
    if (state.frameReady && state.harness) return state.harness;
    setAppStatus('Loading app frame…');
    var loaded = await waitForFrame();
    restoreOriginalStorage();
    silenceIframeStorage(loaded.w);
    var h = await injectHarness(loaded.w);
    state.harness = h;
    state.frameReady = true;
    setAppStatus('App frame ready', 'ok');
    return h;
  }

  // ---- workspace tabs -------------------------------------------------------
  function switchTab(name) {
    var tabs = document.querySelectorAll('.mode-tab');
    for (var i = 0; i < tabs.length; i++) {
      var active = tabs[i].dataset.tab === name;
      tabs[i].classList.toggle('active', active);
      tabs[i].setAttribute('aria-selected', active ? 'true' : 'false');
    }
    var spaces = document.querySelectorAll('.workspace');
    for (var j = 0; j < spaces.length; j++) {
      spaces[j].classList.toggle('hidden', spaces[j].dataset.workspace !== name);
    }
  }

  // ---- manifest / regression runner ----------------------------------------
  function findCase(id) {
    if (!state.manifest) return null;
    for (var i = 0; i < state.manifest.cases.length; i++) {
      if (state.manifest.cases[i].id === id) return state.manifest.cases[i];
    }
    return null;
  }
  async function loadCaseSource(c) {
    if (c.source && c.source.trim()) return c.source;
    if (!c.file) throw new Error('Case has no source or file');
    var res = await fetch(c.file, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' loading ' + c.file);
    return await res.text();
  }
  async function loadManifest(forceBuiltin) {
    state.manifest = null;
    state.manifestSource = 'built-in';
    if (!forceBuiltin) {
      var saved = readStore(KEYS.manifest, null);
      if (saved) {
        try {
          state.manifest = C.normalizeManifest(saved);
          state.manifestSource = 'localStorage';
        } catch (e) {
          state.manifest = null;
        }
      }
    }
    if (!state.manifest) {
      try {
        var res = await fetch('manifest.json', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        state.manifest = C.normalizeManifest(await res.json());
      } catch (e) {
        state.manifest = C.createManifest([
          { id: 'demo_animation', title: 'Demo animation (fixture)', file: 'fixtures/demo_animation.bs', frames: 4, maxInstructions: 200000 },
        ], { name: 'Fallback manifest', description: 'manifest.json could not be loaded: ' + e.message });
        toast('Could not load manifest.json: ' + e.message, 'warn');
      }
    }
    state.lastResults = {};
    state.selectedCaseId = null;
    state.checkedCases = {};
    state.manifest.cases.forEach(function (c) { state.checkedCases[c.id] = true; });
    var selectAll = $('regression-select-all');
    if (selectAll) selectAll.checked = true;
    renderManifest();
    populateSourceSelect();
  }
  function renderManifest() {
    if (!state.manifest) return;
    var summary = C.manifestSummary(state.manifest);
    $('manifest-name').textContent = summary.name;
    $('manifest-source').textContent = state.manifestSource;
    $('manifest-summary').textContent = summary.cases + ' case(s) · ' + summary.withExpect + ' with expectations · ' + summary.withoutExpect + ' without (NEW)' + (state.manifest.updatedAt ? ' · updated ' + state.manifest.updatedAt : '');
    renderRegressionTable();
    renderRegressionDetail();
  }
  function caseStatus(entry) {
    if (!entry) return { cls: 'idle', text: 'NOT RUN' };
    if (entry.running) return { cls: 'run', text: 'RUNNING' };
    if (entry.error) return { cls: 'error', text: 'ERROR' };
    if (!entry.compare) return { cls: 'idle', text: '—' };
    if (entry.compare.empty) return { cls: 'new', text: 'NEW' };
    if (entry.compare.pass) return { cls: 'pass', text: 'PASS' };
    return { cls: 'fail', text: 'FAIL' };
  }
  function expectSub(entry, field, actualValue, formatter) {
    if (!entry || !entry.case) return '';
    var exp = entry.case.expect || {};
    if (!Object.prototype.hasOwnProperty.call(exp, field)) return '';
    var expected = exp[field];
    var pass = true;
    if (entry.compare) {
      for (var i = 0; i < entry.compare.checks.length; i++) {
        var chk = entry.compare.checks[i];
        if (chk.field === field) { pass = chk.pass; break; }
      }
    } else if (entry.result) {
      pass = false;
    }
    var text = formatter ? formatter(expected) : String(expected);
    return '<span class="sub ' + (pass ? 'ok' : 'bad') + '">exp: ' + esc(text) + '</span>';
  }
  function renderRegressionTable() {
    var tb = $('regression-tbody');
    if (!tb) return;
    tb.innerHTML = '';
    if (!state.manifest) return;
    state.manifest.cases.forEach(function (c, idx) {
      var entry = state.lastResults[c.id] || null;
      var row = { case: c, result: entry && entry.result, compare: entry && entry.compare, error: entry && entry.error, running: entry && entry.running };
      var status = caseStatus(entry);
      var tr = document.createElement('tr');
      tr.dataset.caseId = c.id;
      if (state.selectedCaseId === c.id) tr.classList.add('selected');

      var tdCheck = document.createElement('td');
      tdCheck.className = 'col-check';
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'case-check';
      cb.id = 'case-check-' + idx;
      cb.dataset.caseId = c.id;
      cb.checked = state.checkedCases[c.id] !== false;
      cb.setAttribute('aria-label', 'Select case ' + c.title);
      cb.addEventListener('click', function (ev) { ev.stopPropagation(); });
      cb.addEventListener('change', function () { state.checkedCases[c.id] = cb.checked; });
      tdCheck.appendChild(cb);
      tr.appendChild(tdCheck);

      var tdCase = document.createElement('td');
      tdCase.className = 'case-cell';
      tdCase.innerHTML = '<div class="case-title">' + esc(c.title) + '</div>' +
        '<div class="case-file">' + esc(c.id) + ' · ' + esc(c.file || 'inline source') + '</div>';
      tr.appendChild(tdCase);

      var tdStatus = document.createElement('td');
      var failInfo = entry && entry.compare && entry.compare.failures && entry.compare.failures.length
        ? '<span class="sub bad">' + entry.compare.failures.length + ' mismatch' + (entry.compare.failures.length === 1 ? '' : 'es') + '</span>'
        : '';
      var errInfo = entry && entry.error ? '<span class="sub bad">' + esc(String(entry.error).slice(0, 70)) + '</span>' : '';
      tdStatus.innerHTML = '<span class="status-badge ' + status.cls + '">' + status.text + '</span>' + failInfo + errInfo;
      tr.appendChild(tdStatus);

      var res = entry && entry.result;
      var tdBytes = document.createElement('td');
      tdBytes.innerHTML = res ? String(res.binaryBytes) + expectSub(row, 'binaryBytes', res.binaryBytes) : '—';
      tr.appendChild(tdBytes);

      var tdScreen = document.createElement('td');
      if (res) {
        tdScreen.innerHTML = '<span title="' + esc(res.screenHash) + '">' + esc(shortHash(res.screenHash, 10)) + '</span>' +
          '<span class="sub">lit ' + res.lit + '</span>' +
          expectSub(row, 'screenHash', res.screenHash, function (v) { return shortHash(v, 10); }) +
          expectSub(row, 'lit', res.lit);
      } else tdScreen.textContent = '—';
      tr.appendChild(tdScreen);

      var tdLog = document.createElement('td');
      if (res) {
        var logText = res.log.length ? res.log.slice(0, 2).join(' | ') + (res.log.length > 2 ? ' +' + (res.log.length - 2) : '') : '(empty)';
        tdLog.innerHTML = '<span title="' + esc(res.log.join('\n')) + '">' + esc(logText.slice(0, 34)) + '</span>' +
          expectSub(row, 'log', res.log, function (v) { return (v.length ? v.join(' | ') : '(empty)').slice(0, 24); });
      } else tdLog.textContent = '—';
      tr.appendChild(tdLog);

      var tdCursor = document.createElement('td');
      if (res) {
        tdCursor.innerHTML = String(res.cursor) + expectSub(row, 'cursor', res.cursor) +
          (entry.compare ? expectSub(row, 'halted', res.halted, function (v) { return v ? 'halted' : 'running'; }) : '');
      } else tdCursor.textContent = '—';
      tr.appendChild(tdCursor);

      var tdInstr = document.createElement('td');
      tdInstr.textContent = res ? String(res.instructions) : '—';
      tr.appendChild(tdInstr);

      var tdElapsed = document.createElement('td');
      tdElapsed.textContent = res ? (Number(res.elapsedMs || 0).toFixed(1) + ' ms') : '—';
      tr.appendChild(tdElapsed);

      tr.addEventListener('click', function () {
        state.selectedCaseId = c.id;
        renderRegressionTable();
        renderRegressionDetail();
      });
      tb.appendChild(tr);
    });
  }
  function renderRegressionDetail() {
    var el = $('regression-detail');
    if (!el) return;
    var c = state.selectedCaseId ? findCase(state.selectedCaseId) : null;
    if (!c) {
      el.textContent = 'Select a table row to inspect its result.';
      return;
    }
    var entry = state.lastResults[c.id] || null;
    var payload = {
      case: { id: c.id, title: c.title, file: c.file || '(inline source)', sourceBytes: (c.source || '').length, frames: c.frames, maxInstructions: c.maxInstructions, timeoutMs: c.timeoutMs, scale: c.scale, seed: c.seed },
      expected: c.expect,
      actual: entry ? (entry.error ? { error: entry.error } : entry.result) : null,
      compare: entry && entry.compare ? { pass: entry.compare.pass, empty: entry.compare.empty, failures: entry.compare.failures, checks: entry.compare.checks } : null,
    };
    el.textContent = JSON.stringify(payload, null, 2);
  }
  async function runCases(ids) {
    try {
      await ensureFrame();
    } catch (e) {
      setAppStatus('App frame error', 'bad');
      setRegressionStatus('App frame error: ' + e.message, 'bad');
      toast('App frame error: ' + e.message, 'error');
      return;
    }
    if (state.recording) stopRecordingFlow(false);
    pausePreviewLoop();
    releaseHeldInputs();
    var cases = state.manifest.cases.filter(function (c) { return ids.indexOf(c.id) >= 0; });
    if (!cases.length) {
      toast('No cases selected', 'warn');
      return;
    }
    cases.forEach(function (c) { state.lastResults[c.id] = { running: true }; });
    renderRegressionTable();
    var done = 0;
    for (var i = 0; i < cases.length; i++) {
      var c = cases[i];
      setRegressionStatus('Running ' + (i + 1) + '/' + cases.length + ': ' + c.title + '…');
      state.selectedCaseId = c.id;
      await nextTick();
      try {
        var source = await loadCaseSource(c);
        var romText = '';
        if (c.romFile) {
          var romRes = await fetch(c.romFile, { cache: 'no-store' });
          if (!romRes.ok) throw new Error('HTTP ' + romRes.status + ' loading ' + c.romFile);
          romText = await romRes.text();
        }
        var comp = state.harness.compile(source);
        if (!comp.ok) throw new Error(comp.error || 'compile failed');
        var res = state.harness.runRegression(comp.binary, {
          frames: c.frames,
          maxInstructions: c.maxInstructions,
          timeoutMs: c.timeoutMs,
          scale: c.scale,
          seed: c.seed,
          stopAtHalt: c.stopAtHalt,
          clearRom: true,
          romText: romText,
          sourceName: c.file || c.title,
        });
        if (res.error) throw new Error(res.error);
        var cmp = C.compareResult(c.expect, res);
        state.lastResults[c.id] = { result: res, compare: cmp, error: null };
        done++;
      } catch (e) {
        state.lastResults[c.id] = { result: null, compare: null, error: e && e.message ? e.message : String(e) };
      }
      renderRegressionTable();
      renderRegressionDetail();
      if (state.frameReady) {
        try {
          state.harness.setScale(state.scale);
          refreshPreviewCanvas();
          updateStateSummary();
          updatePreviewButtons();
        } catch (e2) {}
      }
      await nextTick();
    }
    // Return the shared preview to the script currently loaded in the sidebar.
    try { await applySource({ reset: true, start: false }); } catch (e3) {}
    var pass = 0, fail = 0, fresh = 0, errors = 0;
    cases.forEach(function (c) {
      var e = state.lastResults[c.id];
      if (!e) return;
      if (e.error) errors++;
      else if (e.compare && e.compare.empty) fresh++;
      else if (e.compare && e.compare.pass) pass++;
      else fail++;
    });
    setRegressionStatus('Done: ' + pass + ' pass · ' + fail + ' fail · ' + fresh + ' new · ' + errors + ' error (' + cases.length + ' case(s))', fail || errors ? 'bad' : 'ok');
    toast('Regression run finished: ' + pass + ' pass, ' + fail + ' fail, ' + fresh + ' new', fail || errors ? 'warn' : '');
  }
  function saveManifestToStore(silent) {
    if (!state.manifest) return false;
    var ok = writeStore(KEYS.manifest, state.manifest);
    if (ok) {
      state.manifestSource = 'localStorage';
      renderManifest();
      if (!silent) toast('Manifest saved to localStorage');
    }
    return ok;
  }
  function recomputeComparisons() {
    Object.keys(state.lastResults).forEach(function (id) {
      var entry = state.lastResults[id];
      var c = findCase(id);
      if (entry && entry.result && c) entry.compare = C.compareResult(c.expect, entry.result);
    });
  }
  function updateExpectations() {
    if (!state.manifest) return;
    var mapped = {};
    Object.keys(state.lastResults).forEach(function (id) {
      var e = state.lastResults[id];
      if (e && e.result && !e.error && !e.result.timedOut) mapped[id] = { result: e.result };
    });
    if (!Object.keys(mapped).length) {
      toast('Run cases before updating expectations', 'warn');
      return;
    }
    var upd = C.updateManifestFromResults(state.manifest, mapped, { fields: C.DEFAULT_EXPECT_FIELDS });
    state.manifest = upd.manifest;
    recomputeComparisons();
    saveManifestToStore(true);
    var passing = 0, total = 0;
    Object.keys(state.lastResults).forEach(function (id) {
      var e = state.lastResults[id];
      if (e && e.result) { total++; if (e.compare && e.compare.pass) passing++; }
    });
    setRegressionStatus('Updated expectations for ' + upd.updatedCount + ' case(s) · ' + passing + '/' + total + ' recorded result(s) now pass', passing === total ? 'ok' : '');
    toast('Updated expectations for ' + upd.updatedCount + ' case(s)');
  }

  // ---- source selection / compile / preview --------------------------------
  function populateSourceSelect() {
    var sel = $('source-select');
    if (!sel || !state.manifest) return;
    var prev = sel.value;
    sel.innerHTML = '';
    state.manifest.cases.forEach(function (c) {
      var opt = document.createElement('option');
      opt.value = 'case:' + c.id;
      opt.textContent = c.title + ' · ' + (c.file || 'inline');
      sel.appendChild(opt);
    });
    var custom = document.createElement('option');
    custom.value = 'custom';
    custom.textContent = 'Custom / local .bs (edited)';
    sel.appendChild(custom);
    if (prev && Array.prototype.some.call(sel.options, function (o) { return o.value === prev; })) sel.value = prev;
    else {
      var preferred = null;
      for (var i = 0; i < state.manifest.cases.length; i++) {
        if (state.manifest.cases[i].id === 'demo_animation') { preferred = state.manifest.cases[i]; break; }
      }
      if (!preferred && state.manifest.cases.length) preferred = state.manifest.cases[0];
      sel.value = preferred ? 'case:' + preferred.id : 'custom';
    }
  }
  async function loadCaseIntoEditor(caseId, applyNow) {
    var c = findCase(caseId);
    if (!c) return;
    setSourceStatus('Loading ' + c.title + '…');
    try {
      var source = await loadCaseSource(c);
      var romText = '';
      if (c.romFile) {
        var r = await fetch(c.romFile, { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status + ' loading ' + c.romFile);
        romText = await r.text();
      }
      state.sourceName = c.file || c.title;
      state.romText = romText;
      $('source-code').value = source;
      state.sourceText = source;
      var sel = $('source-select');
      if (sel) sel.value = 'case:' + c.id;
      if (applyNow) await applySource({ reset: true, start: false });
      else setSourceStatus('Loaded ' + (c.file || c.title));
    } catch (e) {
      setSourceStatus('Load failed: ' + (e && e.message ? e.message : e), 'bad');
      toast('Could not load ' + c.title + ': ' + (e && e.message ? e.message : e), 'error');
    }
  }
  async function loadSelectedSourceFromSelect(applyNow) {
    var sel = $('source-select');
    if (!sel) return;
    if (sel.value.indexOf('case:') !== 0) return;
    var id = sel.value.slice(5);
    await loadCaseIntoEditor(id, applyNow !== false);
  }

  function updatePreviewButtons() {
    var run = $('btn-preview-run');
    if (run) run.textContent = state.running ? '⏸ Pause' : '▶ Run';
    var ready = state.ready && !state.running;
    var step = $('btn-preview-step');
    if (step) step.disabled = !state.ready;
    var reset = $('btn-preview-reset');
    if (reset) reset.disabled = !state.ready;
    var startRec = $('btn-record-start');
    if (startRec) startRec.disabled = state.recording || !state.frameReady;
    var stopRec = $('btn-record-stop');
    if (stopRec) stopRec.disabled = !state.recording;
    var replay = $('btn-record-replay');
    if (replay) replay.disabled = !state.currentFixture;
    var save = $('btn-record-save');
    if (save) save.disabled = !state.currentFixture;
    var dl = $('btn-record-download');
    if (dl) dl.disabled = !state.currentFixture;
    if (state.running === false && run && !state.ready) run.disabled = false;
  }

  function refreshPreviewCanvas() {
    if (!state.frameReady || !state.harness) return;
    var canvas = $('preview-canvas');
    var ctx = canvas.getContext('2d');
    try {
      var frame = state.harness.captureLogical();
      var data = new Uint8ClampedArray(frame.rgba);
      ctx.putImageData(new ImageData(data, frame.width, frame.height), 0, 0);
    } catch (e) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }
  function updateStateSummary() {
    var el = $('state-summary');
    if (!state.frameReady || !state.harness || !state.ready) {
      if (el) el.textContent = '—';
      return;
    }
    var st;
    try { st = state.harness.getState(); } catch (e) { return; }
    state.liveState = st;
    if (el) {
      var lines = [
        'frame ' + st.frame + ' · cursor ' + st.cursor + ' · ' + st.command + ' · ' + st.instructions + ' instr',
        'scale ' + st.scale + '× (' + st.canvas.width + '×' + st.canvas.height + ') · ' + st.binaryBytes + ' bytes · ' + (st.halted ? 'halted' : 'live') + ' · ' + (st.yieldReason || 'ready'),
        'log: ' + (st.log.length ? st.log.join(' / ').slice(0, 160) : '(empty)') + (st.dialogs && st.dialogs.length ? ' · dialogs ' + st.dialogs.length : ''),
      ];
      el.textContent = lines.join('\n');
    }
    updateRecordUi();
  }

  async function applySource(opts) {
    opts = opts || {};
    if (!state.harness) {
      toast('App frame is not ready yet', 'error');
      return false;
    }
    if (state.recording) stopRecordingFlow(false);
    pausePreviewLoop();
    releaseHeldInputs();
    var source = $('source-code').value;
    if (!source.trim()) {
      setSourceStatus('Source is empty', 'bad');
      toast('Source is empty', 'warn');
      return false;
    }
    var comp = state.harness.compile(source);
    if (!comp.ok) {
      setSourceStatus('Compile error: ' + comp.error, 'bad');
      toast('Compile error: ' + comp.error, 'error');
      return false;
    }
    state.sourceText = source;
    state.binary = comp.binary;
    state.harness.clearRom();
    if (state.romText && state.romText.trim()) {
      var rr = state.harness.loadRom(state.romText);
      if (!rr.ok) {
        setSourceStatus('ROM error: ' + rr.error, 'bad');
        toast('ROM error: ' + rr.error, 'error');
        return false;
      }
    }
    var did = state.harness.reset(comp.binary, {
      scale: state.scale,
      seed: state.seed,
      frameIntervalMs: state.frameIntervalMs,
      maxInstructionsPerFrame: state.maxPerFrame,
      sourceName: state.sourceName || 'source',
    });
    state.ready = true;
    setSourceStatus('Compiled ' + comp.binaryBytes + ' bytes · ' + comp.bits + ' bits', 'ok');
    setPreviewStatus('Ready · frame 0');
    refreshPreviewCanvas();
    updateStateSummary();
    updatePreviewButtons();
    if (did && did.scale && did.scale !== state.scale) {
      state.scale = did.scale;
      $('preview-scale').value = String(state.scale);
    }
    if (opts.start) startPreviewLoop();
    return true;
  }

  function startPreviewLoop() {
    if (!state.ready) {
      toast('Compile a script first', 'warn');
      return;
    }
    if (state.running) return;
    state.running = true;
    updatePreviewButtons();
    setPreviewStatus(state.recording ? 'Recording…' : 'Running…');
    function tick() {
      if (!state.running) return;
      var r;
      try {
        r = state.harness.stepFrame(state.maxPerFrame);
      } catch (e) {
        state.running = false;
        updatePreviewButtons();
        setPreviewStatus('Run error');
        toast('Run error: ' + (e && e.message ? e.message : e), 'error');
        return;
      }
      refreshPreviewCanvas();
      updateStateSummary();
      if (state.recording) updateRecordUi();
      if (r.halted) {
        state.running = false;
        updatePreviewButtons();
        setPreviewStatus('Halted · frame ' + r.frame + ' · ' + r.yieldReason);
        return;
      }
      state.raf = requestAnimationFrame(tick);
    }
    state.raf = requestAnimationFrame(tick);
  }
  function pausePreviewLoop() {
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
    state.running = false;
    updatePreviewButtons();
  }
  function resetPreview() {
    if (!state.ready) return;
    if (state.recording) {
      toast('Stop recording before resetting', 'warn');
      return;
    }
    pausePreviewLoop();
    releaseHeldInputs();
    state.harness.clearRom();
    if (state.romText && state.romText.trim()) state.harness.loadRom(state.romText);
    // Passing null keeps the harness's current binary (works after snapshot restores too).
    state.harness.reset(null, {
      scale: state.scale,
      seed: state.seed,
      frameIntervalMs: state.frameIntervalMs,
      maxInstructionsPerFrame: state.maxPerFrame,
      sourceName: state.sourceName || 'source',
    });
    refreshPreviewCanvas();
    updateStateSummary();
    updatePreviewButtons();
    setPreviewStatus('Reset · frame 0');
  }
  async function stepPreviewFrame() {
    if (!state.ready) return;
    if (state.running) pausePreviewLoop();
    var r = state.harness.stepFrame(state.maxPerFrame);
    refreshPreviewCanvas();
    updateStateSummary();
    if (state.recording) updateRecordUi();
    setPreviewStatus('Frame ' + r.frame + ' · ' + r.yieldReason + (r.halted ? ' (halted)' : ''));
  }

  // ---- preview input forwarding --------------------------------------------
  function previewPosFromMouse(e) {
    var rect = $('preview-canvas').getBoundingClientRect();
    var x = Math.floor(((e.clientX - rect.left) / Math.max(1, rect.width)) * 256);
    var y = Math.floor(((e.clientY - rect.top) / Math.max(1, rect.height)) * 256);
    return { x: C.clamp(x, 0, 255), y: C.clamp(y, 0, 255) };
  }
  function forwardKeyEvent(e, type) {
    if (!state.frameReady || !state.harness) return;
    var which = typeof e.which === 'number' && e.which ? e.which : (e.keyCode || C.whichFromKey(e.key));
    if (!which) return;
    var info = { key: e.key || '', code: e.code || '', shiftKey: !!e.shiftKey, ctrlKey: !!e.ctrlKey, altKey: !!e.altKey, metaKey: !!e.metaKey, repeat: !!e.repeat };
    try {
      state.harness.forwardInput({
        type: type,
        which: which,
        key: info.key,
        code: info.code,
        repeat: info.repeat,
        shiftKey: info.shiftKey,
        ctrlKey: info.ctrlKey,
        altKey: info.altKey,
        metaKey: info.metaKey,
      });
    } catch (err) {}
    if (type === 'keydown') state.heldKeys.set(which, info);
    else state.heldKeys.delete(which);
  }
  function releaseHeldInputs() {
    if (!state.harness || !state.frameReady) {
      state.heldKeys.clear();
      return;
    }
    state.heldKeys.forEach(function (info, which) {
      try {
        state.harness.forwardInput({ type: 'keyup', which: which, key: info.key, code: info.code });
      } catch (e) {}
    });
    state.heldKeys.clear();
  }
  function bindPreviewInput() {
    var canvas = $('preview-canvas');
    canvas.addEventListener('keydown', function (e) {
      if (!state.frameReady) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      forwardKeyEvent(e, 'keydown');
    });
    canvas.addEventListener('keyup', function (e) {
      if (!state.frameReady) return;
      if (!(e.ctrlKey || e.metaKey || e.altKey)) e.preventDefault();
      forwardKeyEvent(e, 'keyup');
    });
    canvas.addEventListener('blur', function () {
      setTimeout(function () { if (document.activeElement !== canvas) releaseHeldInputs(); }, 0);
    });
    canvas.addEventListener('mousemove', function (e) {
      if (!state.frameReady || !state.harness) return;
      var p = previewPosFromMouse(e);
      state.harness.forwardInput({ type: 'mousemove', x: p.x, y: p.y, buttons: e.buttons || 0 });
    });
    canvas.addEventListener('mousedown', function (e) {
      if (!state.frameReady || !state.harness) return;
      if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
      e.preventDefault();
      canvas.focus();
      var p = previewPosFromMouse(e);
      state.dragging = true;
      state.harness.forwardInput({
        type: 'mousedown', x: p.x, y: p.y,
        button: e.button,
        buttons: e.buttons || (1 << e.button),
      });
      canvas.focus();
    });
    window.addEventListener('mouseup', function (e) {
      if (!state.dragging) return;
      state.dragging = false;
      if (!state.frameReady || !state.harness) return;
      var p = previewPosFromMouse(e);
      state.harness.forwardInput({
        type: 'mouseup', x: p.x, y: p.y,
        button: e.button,
        buttons: e.buttons || 0,
      });
      canvas.focus();
    });
    window.addEventListener('blur', function () { releaseHeldInputs(); });
  }

  // ---- replay fixtures ------------------------------------------------------
  async function loadFixtures() {
    state.builtinFixtures = [];
    var files = [
      'fixtures/key_input.bsreplay.json',
      'fixtures/mouse_input.bsreplay.json',
      'fixtures/arena_controls_restart.bsreplay.json',
      'fixtures/arena_waves_respawn.bsreplay.json',
      'fixtures/arena_gems_win.bsreplay.json',
      'fixtures/arena_timeup_restart.bsreplay.json'
    ];
    for (var i = 0; i < files.length; i++) {
      try {
        var res = await fetch(files[i], { cache: 'no-store' });
        if (!res.ok) continue;
        var fx = C.parseReplayFixture(await res.text());
        state.builtinFixtures.push({ key: 'builtin:' + files[i].split('/').pop(), builtin: true, fixture: fx, file: files[i] });
      } catch (e) {}
    }
    loadSavedFixtures();
    renderFixtureList();
    updateRecordUi();
  }
  function loadSavedFixtures() {
    state.savedFixtures = [];
    var raw = readStore(KEYS.fixtures, []);
    if (!Array.isArray(raw)) raw = [];
    state.savedFixtureRaw = raw;
    for (var i = 0; i < raw.length; i++) {
      try {
        var entry = raw[i];
        var id = entry && entry.id ? entry.id : ('fx-' + i);
        var fx = C.normalizeReplayFixture(entry && entry.fixture ? entry.fixture : entry);
        state.savedFixtures.push({ key: 'saved:' + id, id: id, builtin: false, fixture: fx });
      } catch (e) {}
    }
  }
  function allFixtureEntries() {
    return state.builtinFixtures.concat(state.savedFixtures);
  }
  function findFixtureEntry(key) {
    var all = allFixtureEntries();
    for (var i = 0; i < all.length; i++) if (all[i].key === key) return all[i];
    return null;
  }
  function renderFixtureList() {
    var list = $('fixture-list');
    if (!list) return;
    list.innerHTML = '';
    var all = allFixtureEntries();
    if (!all.length) {
      list.innerHTML = '<div class="empty-state">No fixtures loaded. Record input or import a .bsreplay.json file.</div>';
      return;
    }
    all.forEach(function (entry) {
      var fx = entry.fixture;
      var sum = C.replayFixtureSummary(fx);
      var card = document.createElement('div');
      card.className = 'item-card' + (state.currentFixtureKey === entry.key ? ' selected' : '');
      card.tabIndex = 0;
      card.dataset.fixtureKey = entry.key;
      var main = document.createElement('div');
      main.className = 'item-main';
      main.innerHTML = '<div class="item-title">' + esc(fx.name) +
        ' <span class="badge ' + (entry.builtin ? 'accent' : 'blue') + '">' + (entry.builtin ? 'built-in' : 'saved') + '</span>' +
        (sum.hasResult ? ' <span class="badge warn">has result</span>' : '') + '</div>' +
        '<div class="item-meta">' + sum.events + ' event(s) · ' + sum.keyEvents + ' key / ' + sum.mouseEvents + ' mouse · ' + sum.frames + ' frame(s) · seed ' + sum.seed + ' · scale ' + sum.scale + '×</div>' +
        (fx.description ? '<div class="item-desc">' + esc(fx.description) + '</div>' : '');
      var actions = document.createElement('div');
      actions.className = 'item-actions';
      var replayBtn = document.createElement('button');
      replayBtn.type = 'button';
      replayBtn.className = 'btn';
      replayBtn.textContent = '▶ Replay';
      replayBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        selectFixture(entry.key, false);
        replayCurrentFixture();
      });
      actions.appendChild(replayBtn);
      if (!entry.builtin) {
        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn danger';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          deleteSavedFixture(entry.id);
        });
        actions.appendChild(delBtn);
      }
      card.appendChild(main);
      card.appendChild(actions);
      card.addEventListener('click', function () { selectFixture(entry.key, false); });
      card.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectFixture(entry.key, false); }
      });
      list.appendChild(card);
    });
  }
  function selectFixture(key, opts) {
    var entry = findFixtureEntry(key);
    if (!entry) return;
    state.currentFixtureKey = key;
    state.currentFixture = cloneJson(entry.fixture);
    $('fixture-name').value = state.currentFixture.name || '';
    renderFixtureList();
    renderRecordEvents();
    updateRecordUi();
    setReplayStatus('Selected "' + state.currentFixture.name + '" · ' + state.currentFixture.events.length + ' event(s) across ' + state.currentFixture.settings.frames + ' frame(s)');
    if (state.currentFixture.result) {
      $('replay-result').textContent = 'Stored result:\n' + JSON.stringify(state.currentFixture.result, null, 2);
    } else {
      $('replay-result').textContent = 'Run a replay to see its result.';
    }
    $('record-replay-frames').textContent = '—';
  }
  function deleteSavedFixture(id) {
    var raw = readStore(KEYS.fixtures, []);
    if (!Array.isArray(raw)) raw = [];
    raw = raw.filter(function (e) { return !(e && e.id === id); });
    writeStore(KEYS.fixtures, raw);
    if (state.currentFixtureKey === 'saved:' + id) state.currentFixtureKey = null;
    loadSavedFixtures();
    renderFixtureList();
    updateRecordUi();
    toast('Deleted saved fixture');
  }
  function updateRecordUi() {
    var recStatus = $('record-status');
    var recording = state.recording;
    var st = state.liveState;
    var events = recording && state.frameReady && state.harness
      ? state.harness.getRecordedEvents()
      : (state.currentFixture ? state.currentFixture.events : []);
    if (recStatus) {
      if (recording) {
        recStatus.textContent = '● Recording · frame ' + (st ? st.frame : 0) + ' · ' + events.length + ' event(s)';
        recStatus.classList.add('recording');
      } else {
        recStatus.classList.remove('recording');
        recStatus.textContent = state.currentFixture
          ? 'Idle · fixture "' + state.currentFixture.name + '" · ' + events.length + ' event(s)'
          : 'Idle · not recording';
      }
    }
    var frameEl = $('record-frame');
    if (frameEl) frameEl.textContent = String(st ? st.frame : (state.currentFixture ? state.currentFixture.settings.frames : 0));
    var evEl = $('record-event-count');
    if (evEl) evEl.textContent = String(events.length);
    updatePreviewButtons();
    if (recording) renderRecordEvents(events);
  }
  function eventLine(e) {
    var head = 'f' + e.atFrame + ' ' + e.type;
    if (e.type === 'keydown' || e.type === 'keyup') {
      var label = e.key ? '"' + e.key + '"' : '';
      return head + ' ' + label + ' (which ' + e.which + (e.code ? ', ' + e.code : '') + ')' + (e.repeat ? ' [repeat]' : '');
    }
    return head + ' (' + e.x + ', ' + e.y + ')' + (e.type === 'mousemove' ? ' buttons=' + e.buttons : ' button=' + e.button + ' buttons=' + e.buttons);
  }
  function renderRecordEvents(eventsOverride) {
    var el = $('record-events');
    if (!el) return;
    var events = eventsOverride;
    if (!events) {
      if (state.recording && state.frameReady && state.harness) events = state.harness.getRecordedEvents();
      else events = state.currentFixture ? state.currentFixture.events : [];
    }
    if (!events.length) {
      el.textContent = 'No events recorded yet.';
      return;
    }
    el.textContent = events.map(eventLine).join('\n');
  }
  function updateRecordingLive() {
    if (!state.recording || !state.frameReady || !state.harness) return;
    var events = state.harness.getRecordedEvents();
    var st = state.liveState || (function () { try { return state.harness.getState(); } catch (e) { return null; } })();
    var recStatus = $('record-status');
    if (recStatus) recStatus.textContent = '● Recording · frame ' + (st ? st.frame : 0) + ' · ' + events.length + ' event(s)';
    $('record-frame').textContent = String(st ? st.frame : 0);
    $('record-event-count').textContent = String(events.length);
    renderRecordEvents(events);
  }
  async function startRecordingFlow() {
    try { await ensureFrame(); } catch (e) { toast('App frame error: ' + e.message, 'error'); return; }
    if (state.recording) return;
    // Start from a clean frame-0 reset so recorded frame indices replay identically.
    var ok = await applySource({ reset: true, start: false });
    if (!ok) return;
    var name = $('fixture-name').value.trim();
    if (!name) name = 'Recording ' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    state.currentFixtureKey = null;
    state.currentFixture = C.createReplayFixture({
      name: name,
      description: 'Recorded in Test Lab preview',
      sourceName: state.sourceName || 'recorded.bs',
      source: state.sourceText,
      romText: state.romText || '',
      events: [],
      settings: { frames: 1, maxInstructionsPerFrame: state.maxPerFrame, seed: state.seed, scale: state.scale, frameIntervalMs: state.frameIntervalMs },
    });
    state.harness.startRecording();
    state.recording = true;
    renderFixtureList();
    renderRecordEvents([]);
    updateRecordUi();
    setReplayStatus('Recording from frame 0… use the preview canvas for keyboard / mouse input.');
    setPreviewStatus('Recording · frame 0');
    $('preview-canvas').focus();
    startPreviewLoop();
  }
  function stopRecordingFlow(pause) {
    if (!state.recording || !state.harness) return;
    var events = state.harness.stopRecording();
    state.recording = false;
    if (pause !== false) pausePreviewLoop();
    releaseHeldInputs();
    var st = state.harness.getState();
    var maxEventFrame = 0;
    events.forEach(function (e) { if (e.atFrame + 1 > maxEventFrame) maxEventFrame = e.atFrame + 1; });
    var frames = Math.max(maxEventFrame, st.frame, 1);
    var base = state.currentFixture || {};
    var fx = C.createReplayFixture({
      name: $('fixture-name').value.trim() || base.name || 'Recording',
      description: 'Recorded in Test Lab preview',
      sourceName: state.sourceName || base.sourceName || 'recorded.bs',
      source: state.sourceText || base.source || '',
      romText: state.romText || '',
      events: events,
      settings: { frames: frames, maxInstructionsPerFrame: state.maxPerFrame, seed: state.seed, scale: state.scale, frameIntervalMs: state.frameIntervalMs },
      result: null,
    });
    state.currentFixture = fx;
    state.currentFixtureKey = null;
    $('fixture-name').value = fx.name;
    $('record-replay-frames').textContent = '—';
    renderFixtureList();
    renderRecordEvents();
    updateRecordUi();
    var keptEvents = fx.events.length;
    $('replay-result').textContent = 'Recorded ' + keptEvents + ' event(s) over ' + fx.settings.frames + ' frame(s). Save it or press Replay.';
    setReplayStatus('Recorded ' + keptEvents + ' event(s) over ' + fx.settings.frames + ' frame(s). Save or replay the fixture.');
    setPreviewStatus('Stopped · frame ' + st.frame);
    toast('Recorded ' + keptEvents + ' event(s)', keptEvents ? '' : 'warn');
  }
  async function replayCurrentFixture() {
    try { await ensureFrame(); } catch (e) { toast('App frame error: ' + e.message, 'error'); return; }
    var fx = state.currentFixture;
    if (!fx) { toast('Select or record a fixture first', 'warn'); return; }
    if (state.recording) stopRecordingFlow(false);
    pausePreviewLoop();
    releaseHeldInputs();
    var source = fx.source && fx.source.trim() ? fx.source : $('source-code').value;
    if (!source.trim()) { toast('Fixture has no source; load a script first', 'warn'); return; }
    if (fx.source && fx.source.trim()) {
      $('source-code').value = fx.source;
      state.sourceName = fx.sourceName || state.sourceName;
      state.sourceText = fx.source;
      state.romText = fx.romText || '';
      if (fx.sourceName && state.manifest) {
        var sel = $('source-select');
        if (sel) sel.value = 'custom';
      }
    }
    var comp = state.harness.compile(source);
    if (!comp.ok) {
      setReplayStatus('Compile error: ' + comp.error, 'bad');
      toast('Compile error: ' + comp.error, 'error');
      return;
    }
    state.binary = comp.binary;
    state.sourceText = source;
    state.ready = true;
    state.harness.clearRom();
    if (fx.romText && fx.romText.trim()) state.harness.loadRom(fx.romText);
    var res = state.harness.runReplay(comp.binary, fx, { frames: fx.settings.frames });
    state.lastReplayResult = res;
    state.ready = true;
    state.scale = res.scale || fx.settings.scale || state.scale;
    $('preview-scale').value = String(C.clamp(state.scale, 1, 4));
    refreshPreviewCanvas();
    updateStateSummary();
    updatePreviewButtons();
    setSourceStatus('Compiled ' + comp.binaryBytes + ' bytes (replay)', 'ok');
    $('record-replay-frames').textContent = String(res.framesRun) + ' / ' + fx.settings.frames;
    var expected = fx.result && !fx.result.error ? fx.result : null;
    var cmp = expected ? C.compareResult(expected, res) : null;
    var passText = cmp ? (cmp.pass ? 'PASS' : 'FAIL') : 'no stored expectation';
    var out = {
      fixture: { name: fx.name, frames: fx.settings.frames, events: fx.events.length, seed: fx.settings.seed, scale: fx.settings.scale },
      verdict: cmp ? { pass: cmp.pass, failures: cmp.failures } : null,
      result: res,
    };
    $('replay-result').textContent = JSON.stringify(out, null, 2);
    var msg = 'Replayed "' + fx.name + '" · ' + res.framesRun + ' frame(s) · ' + res.eventsDispatched + ' event(s) dispatched · ' + passText;
    if (res.halted) msg += ' · halted';
    setReplayStatus(msg, cmp && !cmp.pass ? 'bad' : 'ok');
    setPreviewStatus('Replay complete · frame ' + res.framesRun + (res.halted ? ' (halted)' : ''));
    fx.result = res;
    renderRecordEvents();
  }
  function saveCurrentFixture() {
    var fx = state.currentFixture;
    if (!fx) { toast('No fixture to save', 'warn'); return; }
    fx.name = $('fixture-name').value.trim() || fx.name || 'Replay fixture';
    var ser = C.normalizeReplayFixture(fx);
    var raw = readStore(KEYS.fixtures, []);
    if (!Array.isArray(raw)) raw = [];
    var id;
    if (state.currentFixtureKey && state.currentFixtureKey.indexOf('saved:') === 0) {
      id = state.currentFixtureKey.slice(6);
      var found = false;
      for (var i = 0; i < raw.length; i++) {
        if (raw[i] && raw[i].id === id) { raw[i].fixture = ser; found = true; break; }
      }
      if (!found) raw.push({ id: id, fixture: ser });
    } else {
      id = 'fx-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000).toString(36);
      raw.push({ id: id, fixture: ser });
    }
    if (!writeStore(KEYS.fixtures, raw)) return;
    state.currentFixtureKey = 'saved:' + id;
    loadSavedFixtures();
    state.currentFixture = cloneJson(ser);
    renderFixtureList();
    updateRecordUi();
    toast('Saved fixture "' + ser.name + '"');
  }

  // ---- snapshots / time travel ---------------------------------------------
  function loadSnapshotsFromStore() {
    state.snapshots = [];
    var raw = readStore(KEYS.snapshots, []);
    if (!Array.isArray(raw)) raw = [];
    for (var i = 0; i < raw.length; i++) {
      try { state.snapshots.push(C.normalizeSnapshot(raw[i])); } catch (e) {}
    }
  }
  function persistSnapshots() {
    var slice = state.snapshots.slice(-MAX_SNAPSHOTS);
    writeStore(KEYS.snapshots, slice);
  }
  function renderSnapshotList() {
    var list = $('snapshot-list');
    if (!list) return;
    list.innerHTML = '';
    if (!state.snapshots.length) {
      list.innerHTML = '<div class="empty-state">No snapshots yet. Compile or run a preview, then press “Take snapshot”.</div>';
      updateDiffSelects();
      return;
    }
    for (var idx = state.snapshots.length - 1; idx >= 0; idx--) {
      (function (i, snap) {
        var sum = C.snapshotSummary(snap);
        var card = document.createElement('div');
        card.className = 'item-card' + (state.selectedSnapshotId === snap.id ? ' selected' : '');
        card.tabIndex = 0;
        card.dataset.snapshotId = snap.id;
        var badge = document.createElement('span');
        badge.className = 'timeline-index';
        badge.textContent = String(i + 1);
        var main = document.createElement('div');
        main.className = 'item-main';
        main.innerHTML = '<div class="item-title">' + esc(snap.label) + ' <span class="badge">' + esc(snap.id) + '</span></div>' +
          '<div class="item-meta">frame ' + sum.frame + ' · step ' + sum.step + ' · cursor ' + sum.cursor + ' · screen ' + esc(shortHash(sum.screenHash, 10)) + ' · lit ' + sum.lit + ' · log ' + sum.logLines + '</div>' +
          '<div class="item-desc">RAM ' + sum.ramBytes + ' B · regs ' + sum.regBytes + ' B · ROM ' + sum.romBanks + ' bank(s)/' + sum.romBytes + ' B · created ' + esc(snap.createdAt) + '</div>';
        var actions = document.createElement('div');
        actions.className = 'item-actions';
        var restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'btn primary';
        restoreBtn.textContent = 'Restore';
        restoreBtn.addEventListener('click', function (ev) { ev.stopPropagation(); restoreSnapshotById(snap.id); });
        var expBtn = document.createElement('button');
        expBtn.type = 'button';
        expBtn.className = 'btn';
        expBtn.textContent = 'Export';
        expBtn.addEventListener('click', function (ev) { ev.stopPropagation(); state.selectedSnapshotId = snap.id; exportSelectedSnapshot(snap); });
        actions.appendChild(restoreBtn);
        actions.appendChild(expBtn);
        card.appendChild(badge);
        card.appendChild(main);
        card.appendChild(actions);
        card.addEventListener('click', function () { state.selectedSnapshotId = snap.id; renderSnapshotList(); });
        card.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); state.selectedSnapshotId = snap.id; renderSnapshotList(); }
        });
        list.appendChild(card);
      })(idx, state.snapshots[idx]);
    }
    updateDiffSelects();
  }
  function updateDiffSelects() {
    var a = $('snapshot-diff-a');
    var b = $('snapshot-diff-b');
    if (!a || !b) return;
    var prevA = a.value;
    var prevB = b.value;
    function fill(sel) {
      sel.innerHTML = '';
      for (var i = 0; i < state.snapshots.length; i++) {
        var snap = state.snapshots[i];
        var opt = document.createElement('option');
        opt.value = 'snap:' + snap.id;
        opt.textContent = '#' + (i + 1) + ' ' + snap.label + ' (frame ' + snap.meta.frame + ')';
        sel.appendChild(opt);
      }
      var cur = document.createElement('option');
      cur.value = 'current';
      cur.textContent = 'Current state';
      sel.appendChild(cur);
    }
    fill(a);
    fill(b);
    function has(sel, val) { return Array.prototype.some.call(sel.options, function (o) { return o.value === val; }); }
    if (prevA && has(a, prevA)) a.value = prevA;
    else if (state.snapshots.length) a.value = 'snap:' + state.snapshots[state.snapshots.length - 1].id;
    else a.value = 'current';
    if (prevB && has(b, prevB)) b.value = prevB;
    else b.value = 'current';
  }
  async function takeSnapshot() {
    try { await ensureFrame(); } catch (e) { toast('App frame error: ' + e.message, 'error'); return; }
    if (state.recording) { toast('Stop recording before taking a snapshot', 'warn'); return; }
    if (!state.ready) { toast('Compile a script first', 'warn'); return; }
    pausePreviewLoop();
    var label = $('snapshot-label').value.trim() || ('Snapshot ' + (state.snapshots.length + 1));
    var snap;
    try {
      snap = state.harness.captureSnapshot({ label: label, sourceName: state.sourceName || 'source' });
    } catch (e) {
      toast('Snapshot failed: ' + (e && e.message ? e.message : e), 'error');
      return;
    }
    state.snapshots.push(snap);
    if (state.snapshots.length > MAX_SNAPSHOTS) state.snapshots.shift();
    state.selectedSnapshotId = snap.id;
    persistSnapshots();
    renderSnapshotList();
    var sum = C.snapshotSummary(snap);
    setSnapshotStatus('Captured “' + snap.label + '” · frame ' + sum.frame + ' · cursor ' + sum.cursor + ' · screen ' + shortHash(sum.screenHash, 10) + ' · ROM ' + sum.romBanks + ' bank(s)', 'ok');
    var a = $('snapshot-diff-a');
    if (a) a.value = 'snap:' + snap.id;
    var b = $('snapshot-diff-b');
    if (b) b.value = 'current';
    toast('Snapshot captured');
  }
  function restoreSnapshotById(id) {
    var snap = null;
    for (var i = 0; i < state.snapshots.length; i++) if (state.snapshots[i].id === id) snap = state.snapshots[i];
    if (!snap) { toast('Snapshot not found', 'warn'); return; }
    if (state.recording) { toast('Stop recording before restoring a snapshot', 'warn'); return; }
    pausePreviewLoop();
    releaseHeldInputs();
    try {
      var sum = state.harness.restoreSnapshot(snap);
      state.ready = true;
      if (snap.meta.sourceName) state.sourceName = snap.meta.sourceName;
      state.selectedSnapshotId = id;
      refreshPreviewCanvas();
      updateStateSummary();
      updatePreviewButtons();
      renderSnapshotList();
      setSnapshotStatus('Restored “' + snap.label + '” · frame ' + sum.frame + ' · cursor ' + sum.cursor + ' · screen ' + shortHash(sum.screenHash, 10) + ' · ROM ' + sum.romBanks + ' bank(s)', 'ok');
      setPreviewStatus('Restored snapshot · frame ' + sum.frame);
      toast('Snapshot restored');
    } catch (e) {
      setSnapshotStatus('Restore failed: ' + (e && e.message ? e.message : e), 'bad');
      toast('Restore failed: ' + (e && e.message ? e.message : e), 'error');
    }
  }
  async function stepSnapshot(kind) {
    if (!state.ready || !state.harness) { toast('Compile a script first', 'warn'); return; }
    pausePreviewLoop();
    try {
      var r = kind === 'instr'
        ? state.harness.stepInstruction(1)
        : state.harness.stepFrame(state.maxPerFrame);
      refreshPreviewCanvas();
      updateStateSummary();
      updatePreviewButtons();
      setSnapshotStatus('Stepped ' + (kind === 'instr' ? '1 instruction' : '1 frame') + ' · frame ' + (state.liveState ? state.liveState.frame : '?') + ' · cursor ' + r.cursor + (r.halted ? ' · halted' : ''), 'ok');
    } catch (e) {
      toast('Step failed: ' + (e && e.message ? e.message : e), 'error');
    }
  }
  function exportSelectedSnapshot(explicitSnap) {
    var snap = explicitSnap || null;
    if (!snap && state.selectedSnapshotId) {
      for (var i = 0; i < state.snapshots.length; i++) if (state.snapshots[i].id === state.selectedSnapshotId) snap = state.snapshots[i];
    }
    if (!snap && state.snapshots.length) snap = state.snapshots[state.snapshots.length - 1];
    if (!snap) { toast('No snapshot to export', 'warn'); return; }
    downloadText(safeFile(snap.id, 'snapshot') + '.bssnap.json', C.serializeSnapshot(snap), 'application/json;charset=utf-8');
    toast('Exported snapshot JSON');
  }
  function getCurrentOrSnapshot(optionValue) {
    if (optionValue === 'current') {
      if (!state.ready || !state.frameReady) throw new Error('No current emulator state; compile or run a preview first');
      return state.harness.captureSnapshot({ id: 'current', label: 'Current state', sourceName: state.sourceName || 'source' });
    }
    if (optionValue && optionValue.indexOf('snap:') === 0) {
      var id = optionValue.slice(5);
      for (var i = 0; i < state.snapshots.length; i++) if (state.snapshots[i].id === id) return state.snapshots[i];
    }
    throw new Error('Snapshot not found');
  }
  function drawVisualDiff(snapA, snapB, diff) {
    var canvas = $('snapshot-diff-canvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0b1117';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    try {
      var A = C.decodeScreenRGBA(snapA.state.screen);
      var B = C.decodeScreenRGBA(snapB.state.screen);
      if (A.width !== B.width || A.height !== B.height) return;
      var out = ctx.createImageData(A.width, A.height);
      var ra = A.rgba, rb = B.rgba, o = out.data;
      for (var i = 0; i < ra.length; i += 4) {
        var changed = ra[i] !== rb[i] || ra[i + 1] !== rb[i + 1] || ra[i + 2] !== rb[i + 2] || ra[i + 3] !== rb[i + 3];
        if (changed) {
          o[i] = 255; o[i + 1] = 77; o[i + 2] = 109; o[i + 3] = 255;
        } else {
          var lum = Math.round((ra[i] * 0.299 + ra[i + 1] * 0.587 + ra[i + 2] * 0.114) * 0.35);
          var alphaDim = ra[i + 3] ? 255 : 24;
          o[i] = lum; o[i + 1] = lum; o[i + 2] = lum; o[i + 3] = alphaDim;
        }
      }
      // Draw logical diff scaled to the canvas display backing size (256x256).
      var tmp = document.createElement('canvas');
      tmp.width = A.width;
      tmp.height = A.height;
      tmp.getContext('2d').putImageData(out, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, canvas.width, canvas.height);
    } catch (e) {}
  }
  function compareSnapshots() {
    var A, B;
    try {
      A = getCurrentOrSnapshot($('snapshot-diff-a').value);
      B = getCurrentOrSnapshot($('snapshot-diff-b').value);
    } catch (e) {
      toast(e.message, 'warn');
      setSnapshotStatus(e.message, 'bad');
      return;
    }
    var diff = C.diffSnapshots(A, B);
    state.lastDiff = diff;
    var summary = $('snapshot-diff-summary');
    if (diff.identical) {
      summary.innerHTML = '<span class="ok">✓ Identical</span> — no differences in RAM, registers, ROM, screen, log or state fields.' +
        '<div class="kv">screen ' + esc(shortHash(diff.screen.hashA, 16)) + ' · cursor ' + A.state.cursor + ' · frame ' + A.meta.frame + '</div>';
    } else {
      var parts = [];
      parts.push('<span class="bad">Differences found</span> in: ' + esc(diff.changedSections.join(', ')));
      if (diff.ram.changed) parts.push('<span class="kv">RAM: ' + diff.ram.differCount + ' byte(s) differ' + (diff.ram.first ? ' · first @' + diff.ram.first.index + ' (' + diff.ram.first.a + ' → ' + diff.ram.first.b + ')' : '') + '</span>');
      if (diff.registers.changed) parts.push('<span class="kv">Registers: ' + diff.registers.differCount + ' byte(s) differ' + (diff.registers.first ? ' · first @' + diff.registers.first.index + ' (' + diff.registers.first.a + ' → ' + diff.registers.first.b + ')' : '') + '</span>');
      if (diff.rom.changed) parts.push('<span class="kv">ROM: ' + diff.rom.differCount + ' byte(s) differ · banks ' + esc(diff.rom.banksChanged.join(', ')) + (diff.rom.first ? ' · first bank ' + diff.rom.first.bank + ' @' + diff.rom.first.offset : '') + '</span>');
      if (diff.screen.changed) {
        parts.push('<span class="kv">Screen: ' + diff.screen.differCount + ' / ' + diff.screen.totalPixels + ' px (' + diff.screen.changedPercent.toFixed(3) + '%)' +
          (diff.screen.bbox ? ' · bbox (' + diff.screen.bbox.x0 + ',' + diff.screen.bbox.y0 + ')-(' + diff.screen.bbox.x1 + ',' + diff.screen.bbox.y1 + ')' : '') +
          ' · max Δ ' + diff.screen.maxChannelDelta + '</span>');
      }
      if (diff.stateChanges.length) {
        var listItems = diff.stateChanges.slice(0, 12).map(function (c) {
          var av = Array.isArray(c.a) ? JSON.stringify(c.a) : c.a;
          var bv = Array.isArray(c.b) ? JSON.stringify(c.b) : c.b;
          return '<li><code>' + esc(c.field) + '</code>: ' + esc(String(av).slice(0, 80)) + ' → ' + esc(String(bv).slice(0, 80)) + '</li>';
        }).join('');
        parts.push('<div class="kv">State / log changes:</div><ul>' + listItems + '</ul>');
      }
      summary.innerHTML = parts.map(function (p) { return '<div>' + p + '</div>'; }).join('');
    }
    var detail = {
      identical: diff.identical,
      changedSections: diff.changedSections,
      meta: diff.meta,
      ram: { changed: diff.ram.changed, differCount: diff.ram.differCount, first: diff.ram.first, lengthA: diff.ram.lengthA, lengthB: diff.ram.lengthB },
      registers: { changed: diff.registers.changed, differCount: diff.registers.differCount, first: diff.registers.first, lengthA: diff.registers.lengthA, lengthB: diff.registers.lengthB },
      rom: { changed: diff.rom.changed, differCount: diff.rom.differCount, first: diff.rom.first, banksChanged: diff.rom.banksChanged, nonZeroBanksA: diff.rom.nonZeroBanksA, nonZeroBanksB: diff.rom.nonZeroBanksB },
      screen: { changed: diff.screen.changed, differCount: diff.screen.differCount, totalPixels: diff.screen.totalPixels, changedPercent: diff.screen.changedPercent, bbox: diff.screen.bbox, maxChannelDelta: diff.screen.maxChannelDelta, hashA: diff.screen.hashA, hashB: diff.screen.hashB },
      stateChanges: diff.stateChanges,
      logChanged: diff.logChanged,
    };
    $('snapshot-diff-detail').textContent = JSON.stringify(detail, null, 2);
    drawVisualDiff(A, B, diff);
    setSnapshotStatus('Compared “' + A.label + '” vs “' + B.label + '”: ' + (diff.identical ? 'identical' : 'changed (' + diff.changedSections.join(', ') + ')'), diff.identical ? 'ok' : '');
  }

  // ---- capture --------------------------------------------------------------
  function capturePng() {
    if (!state.ready || !state.frameReady) { toast('Compile a script first', 'warn'); return; }
    pausePreviewLoop();
    try {
      var shot = state.harness.capturePNG();
      state.lastPng = shot;
      var img = $('png-preview');
      img.src = shot.dataUrl;
      img.hidden = false;
      $('btn-png-download').disabled = false;
      var info = shot.info || C.parsePngDataUrl(shot.dataUrl);
      var ci = state.harness.canvasInfo();
      $('png-info').textContent = 'PNG ' + info.width + '×' + info.height + ' · ' + info.bytes + ' bytes · scale ' + shot.scale + '× · screen ' + shortHash(ci.hash, 12) + ' · lit ' + ci.lit + ' px';
      setCaptureStatus('PNG captured from frame ' + (state.liveState ? state.liveState.frame : '?') + '.', 'ok');
      updateStateSummary();
    } catch (e) {
      setCaptureStatus('PNG capture failed: ' + (e && e.message ? e.message : e), 'bad');
      toast('PNG capture failed: ' + (e && e.message ? e.message : e), 'error');
    }
  }
  function downloadPng() {
    if (!state.lastPng) { toast('Capture a PNG first', 'warn'); return; }
    downloadDataUrl('bssembler-' + Date.now() + '.png', state.lastPng.dataUrl);
    toast('PNG download started');
  }
  async function captureGif() {
    try { await ensureFrame(); } catch (e) { toast('App frame error: ' + e.message, 'error'); return; }
    if (state.recording) { toast('Stop recording before capturing a GIF', 'warn'); return; }
    pausePreviewLoop();
    releaseHeldInputs();
    var framesWanted = C.clamp(parseInt($('gif-frames').value, 10) || 12, 1, 60);
    var interval = Math.max(10, Math.min(2000, Math.round(Number($('gif-interval').value) || 100)));
    var gifScale = C.clamp(parseInt($('gif-scale').value, 10) || 2, 1, 4);
    var loop = $('gif-loop').checked;
    var resetFirst = $('gif-reset-first').checked;
    setCaptureStatus('Capturing GIF: ' + framesWanted + ' frame(s) at ' + gifScale + '×…');
    try {
      if (resetFirst || !state.ready) {
        var ok = await applySource({ reset: true, start: false });
        if (!ok) { setCaptureStatus('GIF capture aborted: fix compile errors first.', 'bad'); return; }
      }
      var frames = [];
      var haltedEarly = false;
      var t0 = performance.now();
      for (var i = 0; i < framesWanted; i++) {
        await new Promise(function (r) { setTimeout(r, 0); });
        var step = state.harness.stepFrame(state.maxPerFrame);
        var logical = state.harness.captureLogical();
        var scaled = C.scaleRGBA(logical.rgba, 256, 256, gifScale);
        frames.push({ width: 256 * gifScale, height: 256 * gifScale, rgba: scaled, delayMs: interval });
        refreshPreviewCanvas();
        updateStateSummary();
        if (step.halted) { haltedEarly = true; break; }
      }
      if (!frames.length) { setCaptureStatus('No frames captured.', 'bad'); return; }
      await new Promise(function (r) { setTimeout(r, 0); });
      var gif = C.encodeGIF({
        frames: frames,
        width: 256 * gifScale,
        height: 256 * gifScale,
        delayMs: interval,
        loop: loop ? true : false,
        paletteMode: 'global',
        maxColors: 256,
      });
      state.lastGif = gif;
      var url = C.bytesToDataUrl('image/gif', gif.bytes);
      var img = $('gif-preview');
      img.src = url;
      img.hidden = false;
      $('btn-gif-download').disabled = false;
      var elapsed = Math.round(performance.now() - t0);
      $('gif-info').textContent = 'GIF89a · ' + gif.width + '×' + gif.height + ' · ' + gif.frameCount + ' frame(s) · ' + interval + ' ms/frame · ' + (loop ? 'loop forever' : 'play once') + ' · ' + gif.bytes.length + ' bytes' + (haltedEarly ? ' · halted after ' + gif.frameCount + ' frame(s)' : '') + ' · encoded in ' + elapsed + ' ms';
      setCaptureStatus('GIF captured: ' + gif.frameCount + ' frame(s), ' + gif.bytes.length + ' bytes' + (haltedEarly ? ' (program halted early)' : '') + '.', 'ok');
      updatePreviewButtons();
      if (haltedEarly) toast('Program halted after ' + gif.frameCount + ' frame(s); GIF contains those frames', 'warn');
    } catch (e) {
      setCaptureStatus('GIF capture failed: ' + (e && e.message ? e.message : e), 'bad');
      toast('GIF capture failed: ' + (e && e.message ? e.message : e), 'error');
    }
  }
  function downloadGif() {
    if (!state.lastGif) { toast('Capture a GIF first', 'warn'); return; }
    downloadBlob('bssembler-' + Date.now() + '.gif', new Blob([state.lastGif.bytes], { type: 'image/gif' }));
    toast('GIF download started');
  }

  // ---- event wiring ---------------------------------------------------------
  function bindEvents() {
    // tabs
    var tabs = document.querySelectorAll('.mode-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].addEventListener('click', function () { switchTab(this.dataset.tab); });
    }

    // top actions
    $('btn-restore-storage').addEventListener('click', function () {
      if (restoreOriginalStorage()) toast('Restored app localStorage keys (Test Lab keys preserved)');
      else toast('No storage snapshot available', 'warn');
    });

    // manifest buttons
    $('btn-run-all').addEventListener('click', function () {
      if (!state.manifest) return;
      runCases(state.manifest.cases.map(function (c) { return c.id; }));
    });
    $('btn-run-selected').addEventListener('click', function () {
      if (!state.manifest) return;
      var ids = state.manifest.cases.filter(function (c) { return state.checkedCases[c.id] !== false; }).map(function (c) { return c.id; });
      runCases(ids);
    });
    $('regression-select-all').addEventListener('change', function () {
      var checked = this.checked;
      if (state.manifest) state.manifest.cases.forEach(function (c) { state.checkedCases[c.id] = checked; });
      renderRegressionTable();
    });
    $('btn-update-expect').addEventListener('click', updateExpectations);
    $('btn-save-manifest').addEventListener('click', function () { saveManifestToStore(false); });
    $('btn-load-manifest').addEventListener('click', function () {
      var saved = readStore(KEYS.manifest, null);
      if (!saved) { toast('No saved manifest in localStorage', 'warn'); return; }
      try {
        state.manifest = C.normalizeManifest(saved);
        state.manifestSource = 'localStorage';
        state.lastResults = {};
        state.selectedCaseId = null;
        state.checkedCases = {};
        state.manifest.cases.forEach(function (c) { state.checkedCases[c.id] = true; });
        $('regression-select-all').checked = true;
        renderManifest();
        populateSourceSelect();
        toast('Loaded saved manifest from localStorage');
      } catch (e) { toast('Saved manifest is invalid: ' + e.message, 'error'); }
    });
    $('btn-reset-manifest').addEventListener('click', async function () {
      try {
        localStorage.removeItem(KEYS.manifest);
      } catch (e) {}
      await loadManifest(true);
      selectDefaultSource();
      toast('Restored built-in manifest');
    });
    $('btn-download-manifest').addEventListener('click', function () {
      if (!state.manifest) return;
      downloadText(safeFile(state.manifest.name, 'testlab-manifest') + '.bsregress.json', JSON.stringify(state.manifest, null, 2) + '\n', 'application/json;charset=utf-8');
      toast('Manifest download started');
    });
    $('btn-import-manifest').addEventListener('click', function () { $('manifest-file-input').click(); });
    $('manifest-file-input').addEventListener('change', async function () {
      var file = this.files && this.files[0];
      this.value = '';
      if (!file) return;
      try {
        var raw = JSON.parse(await fileText(file));
        state.manifest = C.normalizeManifest(raw);
        state.manifestSource = 'localStorage';
        state.lastResults = {};
        state.selectedCaseId = null;
        state.checkedCases = {};
        state.manifest.cases.forEach(function (c) { state.checkedCases[c.id] = true; });
        $('regression-select-all').checked = true;
        writeStore(KEYS.manifest, state.manifest);
        renderManifest();
        populateSourceSelect();
        toast('Imported manifest: ' + state.manifest.name);
      } catch (e) { toast('Invalid manifest JSON: ' + e.message, 'error'); }
    });
    $('btn-add-case-file').addEventListener('click', function () { $('case-file-input').click(); });
    $('case-file-input').addEventListener('change', async function () {
      var file = this.files && this.files[0];
      this.value = '';
      if (!file || !state.manifest) return;
      try {
        var text = await fileText(file);
        var combined = cloneJson(state.manifest);
        var baseId = C.cleanId(file.name.replace(/\.[^.]+$/, ''), 'local-case');
        combined.cases.push({
          id: baseId,
          title: file.name,
          source: text,
          frames: state.manifest.defaults.frames,
          maxInstructions: state.manifest.defaults.maxInstructions,
          timeoutMs: state.manifest.defaults.timeoutMs,
          scale: state.manifest.defaults.scale,
          seed: state.manifest.defaults.seed,
          stopAtHalt: state.manifest.defaults.stopAtHalt,
          expect: {},
        });
        state.manifest = C.normalizeManifest(combined);
        var added = state.manifest.cases[state.manifest.cases.length - 1];
        state.checkedCases[added.id] = true;
        state.manifestSource = 'modified (local file)';
        renderManifest();
        populateSourceSelect();
        toast('Added local case “' + added.title + '” (id ' + added.id + ') — run it and Update expectations');
      } catch (e) { toast('Could not add local case: ' + e.message, 'error'); }
    });

    // source / preview
    $('source-select').addEventListener('change', function () { loadSelectedSourceFromSelect(true); });
    $('btn-source-file').addEventListener('click', function () { $('source-file-input').click(); });
    $('source-file-input').addEventListener('change', async function () {
      var file = this.files && this.files[0];
      this.value = '';
      if (!file) return;
      try {
        var text = await fileText(file);
        $('source-code').value = text;
        state.sourceName = file.name;
        state.romText = '';
        $('source-select').value = 'custom';
        await applySource({ reset: true, start: false });
        toast('Loaded local source ' + file.name);
      } catch (e) { toast('Could not read file: ' + e.message, 'error'); }
    });
    $('source-code').addEventListener('input', function () {
      setSourceStatus('Edited — press “Compile & Reset” to apply');
    });
    $('btn-source-compile').addEventListener('click', function () { applySource({ reset: true, start: false }); });
    $('btn-preview-run').addEventListener('click', function () {
      if (state.running) {
        pausePreviewLoop();
        setPreviewStatus('Paused · frame ' + (state.liveState ? state.liveState.frame : 0));
      } else {
        if (!state.ready) { applySource({ reset: true, start: true }); return; }
        startPreviewLoop();
      }
    });
    $('btn-preview-step').addEventListener('click', stepPreviewFrame);
    $('btn-preview-reset').addEventListener('click', resetPreview);
    $('preview-scale').addEventListener('change', function () {
      state.scale = C.clamp(parseInt(this.value, 10) || 2, 1, 4);
      if (state.frameReady && state.harness && state.ready) {
        state.harness.setScale(state.scale);
        refreshPreviewCanvas();
        updateStateSummary();
      }
    });
    bindPreviewInput();

    // record buttons
    $('btn-record-start').addEventListener('click', startRecordingFlow);
    $('btn-record-stop').addEventListener('click', function () { stopRecordingFlow(true); });
    $('btn-record-replay').addEventListener('click', replayCurrentFixture);
    $('btn-record-save').addEventListener('click', saveCurrentFixture);
    $('btn-record-download').addEventListener('click', function () {
      if (!state.currentFixture) { toast('No fixture to download', 'warn'); return; }
      var fx = C.normalizeReplayFixture(state.currentFixture);
      fx.name = $('fixture-name').value.trim() || fx.name;
      downloadText(safeFile(fx.name, 'replay') + '.bsreplay.json', C.serializeReplayFixture(fx) + '\n', 'application/json;charset=utf-8');
      toast('Fixture download started');
    });
    $('btn-record-import').addEventListener('click', function () { $('replay-file-input').click(); });
    $('replay-file-input').addEventListener('change', async function () {
      var file = this.files && this.files[0];
      this.value = '';
      if (!file) return;
      try {
        var fx = C.parseReplayFixture(await fileText(file));
        state.currentFixture = fx;
        state.currentFixtureKey = null;
        $('fixture-name').value = fx.name;
        if (fx.source) {
          $('source-code').value = fx.source;
          state.sourceName = fx.sourceName || file.name;
          state.romText = fx.romText || '';
          $('source-select').value = 'custom';
        }
        renderFixtureList();
        renderRecordEvents();
        updateRecordUi();
        setReplayStatus('Imported fixture “' + fx.name + '” · ' + fx.events.length + ' event(s). Press Replay (or Save to keep it).');
        toast('Imported replay fixture');
      } catch (e) { toast('Invalid replay fixture: ' + e.message, 'error'); }
    });
    $('fixture-name').addEventListener('input', function () {
      if (state.currentFixture) state.currentFixture.name = this.value;
    });

    // snapshots
    $('btn-snapshot-take').addEventListener('click', takeSnapshot);
    $('btn-snapshot-step-frame').addEventListener('click', function () { stepSnapshot('frame'); });
    $('btn-snapshot-step-instr').addEventListener('click', function () { stepSnapshot('instr'); });
    $('btn-snapshot-export').addEventListener('click', function () { exportSelectedSnapshot(); });
    $('btn-snapshot-import').addEventListener('click', function () { $('snapshot-file-input').click(); });
    $('snapshot-file-input').addEventListener('change', async function () {
      var file = this.files && this.files[0];
      this.value = '';
      if (!file) return;
      try {
        var snap = C.parseSnapshot(await fileText(file));
        var existing = state.snapshots.some(function (s) { return s.id === snap.id; });
        if (existing) {
          var nextId = C.cleanId(snap.id + '-' + Date.now().toString(36), 'snap');
          snap = C.normalizeSnapshot(Object.assign({}, snap, { id: nextId }));
        }
        state.snapshots.push(snap);
        if (state.snapshots.length > MAX_SNAPSHOTS) state.snapshots.shift();
        state.selectedSnapshotId = snap.id;
        persistSnapshots();
        renderSnapshotList();
        setSnapshotStatus('Imported snapshot “' + snap.label + '” (' + snap.id + ')', 'ok');
        toast('Imported snapshot JSON');
      } catch (e) { toast('Invalid snapshot JSON: ' + e.message, 'error'); }
    });
    $('btn-snapshot-clear').addEventListener('click', function () {
      state.snapshots = [];
      state.selectedSnapshotId = null;
      writeStore(KEYS.snapshots, []);
      renderSnapshotList();
      $('snapshot-diff-summary').textContent = 'No comparison yet.';
      $('snapshot-diff-detail').textContent = 'Choose A and B and press Compare.';
      var canvas = $('snapshot-diff-canvas');
      if (canvas) {
        var c = canvas.getContext('2d');
        c.fillStyle = '#0b1117';
        c.fillRect(0, 0, canvas.width, canvas.height);
      }
      setSnapshotStatus('Timeline cleared.');
      toast('Snapshot timeline cleared');
    });
    $('btn-snapshot-diff').addEventListener('click', compareSnapshots);

    // capture
    $('btn-png-capture').addEventListener('click', capturePng);
    $('btn-png-download').addEventListener('click', downloadPng);
    $('btn-gif-capture').addEventListener('click', captureGif);
    $('btn-gif-download').addEventListener('click', downloadGif);

    // Iframe storage writes are silenced after load and this page only writes
    // bsTestLab.* keys, so we intentionally do not overwrite non-Test-Lab keys
    // on unload (that could clobber edits the user made in another tab).
    window.addEventListener('pagehide', function () {
      try { if (state.frameReady && state.harness) state.harness.dispose(); } catch (e) {}
    });
  }

  async function selectDefaultSource() {
    if (!state.manifest) return;
    var preferred = null;
    for (var i = 0; i < state.manifest.cases.length; i++) {
      if (state.manifest.cases[i].id === 'demo_animation') { preferred = state.manifest.cases[i]; break; }
    }
    if (!preferred && state.manifest.cases.length) preferred = state.manifest.cases[0];
    if (!preferred) return;
    var sel = $('source-select');
    if (sel) sel.value = 'case:' + preferred.id;
    await loadCaseIntoEditor(preferred.id, true);
  }

  async function boot() {
    if (!window.__testLabOriginalStorage) window.__testLabOriginalStorage = snapshotStorageNow();
    bindEvents();
    updatePreviewButtons();
    try {
      await ensureFrame();
    } catch (e) {
      setAppStatus('App frame error', 'bad');
      setSourceStatus('App frame error: ' + e.message, 'bad');
      setRegressionStatus('App frame error: ' + e.message, 'bad');
      toast('App frame error: ' + e.message, 'error');
      return;
    }
    await loadManifest(false);
    await loadFixtures();
    loadSnapshotsFromStore();
    renderSnapshotList();
    populateSourceSelect();
    await selectDefaultSource();
    updatePreviewButtons();
    updateRecordUi();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
