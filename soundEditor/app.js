/* Sound Studio UI and interaction logic. */
(function () {
  'use strict';

  var Core = window.BssSoundCore;
  var PreviewEngine = window.BssSoundEngine.PreviewEngine;

  var $ = function (id) { return document.getElementById(id); };

  var STORAGE_KEY = 'bsSoundStudio.project.v1';
  var UI_KEY = 'bsSoundStudio.ui.v1';
  var MAIN_HANDOFF_KEY = 'bsMainEditorHandoff';

  var NOTE_KEYS = {
    z: 0, s: 1, x: 2, d: 3, c: 4, v: 5,
    g: 6, b: 7, h: 8, n: 9, j: 10, m: 11,
  };

  var EXPORT_KINDS = {
    'song-standalone': {
      label: 'Standalone song',
      desc: 'A complete runnable Bscript program. Packed song data is embedded after EXT/BMP and loaded with the binary, so no ROM import or RAM address setup is needed.',
    },
    'song-player': {
      label: 'Reusable player + ROM data',
      desc: 'A pasteable player block plus a .bsrom. One-time init copies the packed data from ROM to RAM with ipt16, then you call _snd_tick once per step from your game loop.',
    },
    'song-data': {
      label: 'Song data + loader',
      desc: 'Packed song tables in .bsrom/.bin plus a loader snippet, for your own player. Includes the full data manifest and pattern addresses.',
    },
    'sfx-bank': {
      label: 'Callable SFX bank snippet',
      desc: 'All SFX as callable Bscript routines (_snd_sfx_play plus _snd_sfx_0..). Delayed events use blocking DLY.',
    },
    'sfx-scheduler': {
      label: 'Non-blocking SFX scheduler',
      desc: 'Reusable priority mixer for game loops: up to 4 active SFX slots, priority preemption, per-channel voice guard, TIME16-driven ticks (no DLY), plus .bsrom/.bin data with per-SFX priorities and an ipt16 loader.',
    },
    'sfx-data': {
      label: 'SFX bank data + loader',
      desc: 'Packed SFX tables in .bsrom/.bin plus a loader snippet, for your own SFX scheduler.',
    },
    'direct-pattern': {
      label: 'Direct pattern snippet',
      desc: 'Readable wave()/sndc() calls for one pass of a pattern, separated by dly(). Great for pasting into a small program or debugging.',
    },
    'direct-sfx': {
      label: 'Direct SFX snippet',
      desc: 'Readable wave()/sndc() calls for one effect, with dly() between delayed event groups.',
    },
  };

  var STAT_LABELS = {
    programBytes: 'Program bytes',
    dataStart: 'Embedded data address',
    dataBytes: 'Packed data bytes',
    patternBase: 'Pattern stream base',
    patternCount: 'Patterns',
    orderLength: 'Order entries',
    patternStreamOffset: 'Pattern stream offset',
    stepTicks: 'Step ticks',
    stepMs: 'Step length (ms)',
    ramRows: 'RAM rows',
    ramBytes: 'RAM bytes',
    ramBase: 'RAM base',
    ramEnd: 'RAM end',
    romBank: 'ROM bank',
    romOffset: 'ROM offset',
    events: 'Events',
    sfxCount: 'SFX count',
    totalDelayTicks: 'Total delay (ticks)',
    totalDelayMs: 'Total delay (ms)',
    rows: 'Rows',
    pattern: 'Pattern',
    sfx: 'SFX',
    streamOffset: 'Event stream offset',
    stateBase: 'Channel state base',
    stateEnd: 'Channel state end',
    slotCount: 'Mixer slots',
  };

  var ui = {
    mode: 'tracker',
    currentPatternId: null,
    currentSfxId: null,
    entryOctave: 4,
    entryDuration: 10,
    entryWave: null,
    entryPatch: null,
    exportKind: 'song-standalone',
    exportPatternId: null,
    exportSfxId: null,
    volume: 0.2,
  };

  var project;
  var currentPatternId = null;
  var currentSfxId = null;
  var selectedCell = { row: 0, channel: 0 };
  var undoStack = [];
  var redoStack = [];
  var undoTag = null;
  var undoTime = 0;
  var autosaveTimer = null;
  var exportTimer = null;
  var exportRequest = 0;
  var currentExport = null;
  var lastPlayheadKey = '';
  var lastOrderPlayed = -1;
  var sfxTimelineMaxTicks = 16;
  var lastMonitorUpdate = 0;
  var toastTimer = null;

  var engine = new PreviewEngine();
  var playback = null;

  var mode = 'tracker';

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function clampNumber(value, min, max, fallback) {
    var n = Number(value);
    if (!Number.isFinite(n)) n = fallback;
    n = Math.round(n);
    if (min != null && n < min) n = min;
    if (max != null && n > max) n = max;
    return n;
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function hex(n, width) { return Core.hex(n, width || 4); }

  function currentPattern() {
    return Core.findPattern(project, currentPatternId) || project.patterns[0];
  }

  function currentSfx() {
    return currentSfxId ? Core.findSfx(project, currentSfxId) : null;
  }

  function isTypingTarget(target) {
    if (!target || !target.tagName) return false;
    var tag = target.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  function showToast(message, isError) {
    var el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast' + (isError ? ' err' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3200);
  }

  function downloadBlob(filename, blob) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1800);
  }

  function downloadText(filename, text, mime) {
    downloadBlob(filename, new Blob([text], { type: mime || 'text/plain;charset=utf-8' }));
  }

  function downloadBytes(filename, bytes, mime) {
    downloadBlob(filename, new Blob([bytes], { type: mime || 'application/octet-stream' }));
  }

  function flashButton(btn, text) {
    if (!btn) return;
    if (!btn.dataset.originalLabel) btn.dataset.originalLabel = btn.textContent;
    btn.textContent = text;
    clearTimeout(btn.__flashTimer);
    btn.__flashTimer = setTimeout(function () {
      btn.textContent = btn.dataset.originalLabel;
    }, 1300);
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

  function copyText(text, button) {
    function done(ok) {
      if (ok) {
        if (button) flashButton(button, '✓ Copied!');
        showToast('Copied to clipboard');
      } else {
        showToast('Copy failed — select the text and press Ctrl+C', true);
      }
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(copyTextFallback(text)); });
    } else {
      done(copyTextFallback(text));
    }
  }

  // ---------------------------------------------------------------------------
  // Persistence and history
  // ---------------------------------------------------------------------------

  function loadUiPrefs() {
    var stored = null;
    try { stored = JSON.parse(localStorage.getItem(UI_KEY) || 'null'); } catch (e) { stored = null; }
    var src = stored && typeof stored === 'object' ? stored : {};
    var nextMode = src.mode;
    ui.mode = ['tracker', 'sfx', 'export'].indexOf(nextMode) !== -1 ? nextMode : 'tracker';
    ui.currentPatternId = typeof src.currentPatternId === 'string' ? src.currentPatternId : null;
    ui.currentSfxId = typeof src.currentSfxId === 'string' ? src.currentSfxId : null;
    ui.entryOctave = clampNumber(src.entryOctave, 0, 8, 4);
    ui.entryDuration = clampNumber(src.entryDuration, 1, 255, 10);
    if (src.entryWave === null || src.entryWave === undefined || src.entryWave === 'default') {
      ui.entryWave = null;
    } else {
      var ew = Number(src.entryWave);
      ui.entryWave = Number.isFinite(ew) ? clampNumber(ew, 0, 4, 0) : null;
    }
    if (src.entryPatch === null || src.entryPatch === undefined || src.entryPatch === 'default') {
      ui.entryPatch = null;
    } else {
      var ep = Number(src.entryPatch);
      ui.entryPatch = Number.isFinite(ep) ? clampNumber(ep, 0, 255, 0) : null;
    }
    var ek = typeof src.exportKind === 'string' && EXPORT_KINDS[src.exportKind] ? src.exportKind : 'song-standalone';
    ui.exportKind = ek;
    ui.exportPatternId = typeof src.exportPatternId === 'string' ? src.exportPatternId : null;
    ui.exportSfxId = typeof src.exportSfxId === 'string' ? src.exportSfxId : null;
    var vol = Number(src.volume);
    ui.volume = Number.isFinite(vol) ? Math.min(1, Math.max(0, vol)) : 0.2;
  }

  function saveUiPrefs() {
    ui.mode = mode;
    ui.currentPatternId = currentPatternId;
    ui.currentSfxId = currentSfxId;
    ui.exportKind = $('export-kind') ? $('export-kind').value : ui.exportKind;
    try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch (e) {}
  }

  function loadStoredProject() {
    var stored = null;
    try { stored = localStorage.getItem(STORAGE_KEY); } catch (e) { stored = null; }
    if (stored) {
      try {
        var parsed = JSON.parse(stored);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.patterns)) {
          return Core.normalizeProject(parsed);
        }
      } catch (e) {}
    }
    return Core.createDemoProject();
  }

  function validateSelections() {
    if (!Core.findPattern(project, currentPatternId)) {
      currentPatternId = project.patterns[0] ? project.patterns[0].id : null;
    }
    if (!currentSfxId || !Core.findSfx(project, currentSfxId)) {
      currentSfxId = project.sfx.length ? project.sfx[0].id : null;
    }
    if (!Core.findPattern(project, ui.currentPatternId)) ui.currentPatternId = currentPatternId;
    else currentPatternId = ui.currentPatternId;
    if (ui.currentSfxId && Core.findSfx(project, ui.currentSfxId)) currentSfxId = ui.currentSfxId;
    ui.currentPatternId = currentPatternId;
    ui.currentSfxId = currentSfxId;
    if (!Core.findPattern(project, ui.exportPatternId)) ui.exportPatternId = currentPatternId;
    if (!ui.exportSfxId || !Core.findSfx(project, ui.exportSfxId)) ui.exportSfxId = currentSfxId;
    if (!selectedCell) selectedCell = { row: 0, channel: 0 };
    selectedCell.row = clampNumber(selectedCell.row, 0, project.rowsPerPattern - 1, 0);
    selectedCell.channel = clampNumber(selectedCell.channel, 0, 4, 0);
  }

  function clearHistory() {
    undoStack = [];
    redoStack = [];
    undoTag = null;
    updateUndoButtons();
  }

  function updateUndoButtons() {
    var u = $('btn-undo');
    var r = $('btn-redo');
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
    if (undoStack.length > 120) undoStack.shift();
    redoStack = [];
    undoTag = tag || null;
    undoTime = now;
    updateUndoButtons();
  }

  function setAutosavePill(text, cls) {
    var el = $('autosave-state');
    if (!el) return;
    el.textContent = text;
    el.className = 'pill' + (cls ? ' ' + cls : '');
  }

  function saveNow() {
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
      saveUiPrefs();
      setAutosavePill('Saved in browser', '');
    } catch (e) {
      setAutosavePill('Save failed', 'error');
      showToast('Could not autosave project in localStorage', true);
    }
  }

  function scheduleSave() {
    setAutosavePill('Saving…', 'saving');
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(saveNow, 320);
  }

  function undo() {
    if (!undoStack.length) return;
    stopPlayback();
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
    scheduleExport(0);
    updateUndoButtons();
    showToast('Undo');
  }

  function redo() {
    if (!redoStack.length) return;
    stopPlayback();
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
    scheduleExport(0);
    updateUndoButtons();
    showToast('Redo');
  }

  function importProjectText(text) {
    var raw;
    try { raw = JSON.parse(text); } catch (e) {
      showToast('Could not read project: not valid JSON', true);
      return false;
    }
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.patterns)) {
      showToast('Could not read project: missing patterns array', true);
      return false;
    }
    stopPlayback();
    checkpoint();
    project = Core.normalizeProject(raw);
    if (!Core.findSfx(project, ui.currentSfxId)) ui.currentSfxId = null;
    if (!Core.findPattern(project, ui.currentPatternId)) ui.currentPatternId = null;
    validateSelections();
    selectedCell = { row: 0, channel: 0 };
    renderAll();
    scheduleSave();
    scheduleExport(0);
    showToast('Project loaded');
    return true;
  }

  // ---------------------------------------------------------------------------
  // Preview engine and playback
  // ---------------------------------------------------------------------------

  function syncVolumeUi() {
    var input = $('volume');
    var out = $('volume-out');
    if (input) input.value = String(ui.volume);
    if (out) out.textContent = Math.round(ui.volume * 100) + '%';
    engine.setVolume(ui.volume);
  }

  function updateLoopControl() {
    var loop = $('transport-loop');
    if (!loop) return;
    loop.checked = !!project.loop;
    loop.disabled = mode !== 'tracker';
  }

  function updateTransportButton() {
    var btn = $('btn-play');
    if (!btn) return;
    var active = !!playback;
    btn.classList.toggle('is-playing', active);
    if (mode === 'export') {
      btn.disabled = true;
      btn.textContent = '▶ Play';
    } else if (mode === 'sfx') {
      btn.disabled = !currentSfx() && !active;
      btn.textContent = active ? '■ Stop' : '▶ Play SFX';
    } else {
      btn.disabled = false;
      btn.textContent = active ? '■ Stop' : '▶ Play';
    }
  }

  function updateTransportContext() {
    var loop = $('transport-loop');
    if (loop) loop.disabled = mode !== 'tracker';
    var hint = $('transport-hint');
    if (!hint) return;
    if (mode === 'tracker') {
      hint.textContent = '5 voices · square / saw / triangle / noise / sine';
    } else if (mode === 'sfx') {
      var sfx = currentSfx();
      hint.textContent = sfx ? ('Selected SFX: ' + sfx.name + ' · ' + sfx.events.length + ' events') : 'Select or create an SFX to audition';
    } else {
      hint.textContent = 'Audition from Tracker or SFX Bank · export options on the left';
    }
  }

  function idlePositionText() {
    if (mode === 'export') return 'Stopped · Export workspace';
    if (mode === 'sfx') {
      var sfx = currentSfx();
      return sfx ? ('Stopped · SFX · ' + sfx.name + ' · ' + sfx.events.length + ' events') : 'Stopped · No SFX selected';
    }
    var p = currentPattern();
    var orderIndex = project.order.indexOf(currentPatternId);
    var row = selectedCell ? pad2(selectedCell.row) : '--';
    return 'Stopped · ' + (p ? p.name : '—') + ' · Row ' + row + ' · Order ' + (orderIndex >= 0 ? pad2(orderIndex + 1) : '--') + '/' + pad2(project.order.length);
  }

  function updateTransportPosition(text) {
    var el = $('transport-position');
    if (!el) return;
    el.textContent = text || idlePositionText();
  }

  function stopPlayback(updateUi) {
    if (playback && playback.timer) clearInterval(playback.timer);
    playback = null;
    lastPlayheadKey = '';
    lastOrderPlayed = -1;
    try { engine.stopAll(); } catch (e) {}
    var rows = document.querySelectorAll('.tracker-row.playing-row');
    for (var i = 0; i < rows.length; i++) rows[i].classList.remove('playing-row');
    var orders = document.querySelectorAll('.order-item.playing-order');
    for (var j = 0; j < orders.length; j++) orders[j].classList.remove('playing-order');
    var ph = $('tl-playhead');
    if (ph) ph.classList.remove('visible');
    if (updateUi !== false) {
      updateTransportButton();
      updateTransportPosition();
    }
  }

  function playCurrent() {
    if (playback) {
      stopPlayback();
      return;
    }
    if (mode === 'tracker') {
      startTrackerPlayback();
    } else if (mode === 'sfx') {
      var sfx = currentSfx();
      if (sfx) playSfx(sfx);
      else showToast('Add an SFX first', true);
    }
  }

  function startTrackerPlayback() {
    stopPlayback(false);
    if (!project.order.length) {
      showToast('The order list is empty', true);
      return;
    }
    try {
      engine.ensureContext();
    } catch (e) {
      showToast(e && e.message ? e.message : 'Audio is not available', true);
      return;
    }
    var ctx = engine.ctx;
    engine.resetWaves(project.channelWaves);
    engine.setPatches(project.patches);
    engine.resetPatches();
    playback = {
      mode: 'tracker',
      nextTime: ctx.currentTime + 0.07,
      row: 0,
      orderPos: 0,
      rowsQueue: [],
      timer: null,
      endAt: null,
      startedAt: ctx.currentTime,
    };
    playback.timer = setInterval(scheduleTrackerRows, 25);
    scheduleTrackerRows();
    updateTransportButton();
    updateTransportPosition('Starting…');
  }

  function scheduleTrackerRows() {
    if (!playback || playback.mode !== 'tracker' || playback.endAt != null) return;
    var ctx = engine.ctx;
    if (!ctx) return;
    var lookahead = 0.12;
    var guard = 0;
    while (playback.nextTime < ctx.currentTime + lookahead && guard++ < 64) {
      if (playback.orderPos >= project.order.length) {
        if (project.loop) {
          playback.orderPos = 0;
        } else {
          var maxEnd = playback.nextTime;
          for (var vi = 0; vi < engine.voices.length; vi++) {
            if (engine.voices[vi].endTime > maxEnd) maxEnd = engine.voices[vi].endTime;
          }
          playback.endAt = maxEnd + 0.04;
          break;
        }
      }
      var pattern = Core.findPattern(project, project.order[playback.orderPos]);
      if (!pattern) {
        playback.orderPos++;
        playback.row = 0;
        continue;
      }
      var row = Math.min(playback.row, project.rowsPerPattern - 1);
      if (playback.row === 0) {
        for (var c = 0; c < Core.SOUND_CHANNELS; c++) engine.scheduleWave(c, project.channelWaves[c]);
        for (var pc = 0; pc < Core.SOUND_CHANNELS; pc++) engine.schedulePatch(pc, project.channelPatches[pc] || 0);
      }
      var cells = pattern.rows[row] || [];
      for (var ch = 0; ch < Core.SOUND_CHANNELS; ch++) {
        var cell = cells[ch];
        if (!cell) continue;
        var desired = cell.wave == null ? project.channelWaves[ch] : cell.wave;
        if (desired !== engine.waveForChannel(ch)) engine.scheduleWave(ch, desired);
        var desiredPatch = cell.patch == null ? (project.channelPatches[ch] || 0) : cell.patch;
        if (desiredPatch !== engine.patchForChannel(ch)) engine.schedulePatch(ch, desiredPatch);
        engine.scheduleNote(ch, cell.note, cell.octave, cell.duration, playback.nextTime);
      }
      playback.rowsQueue.push({
        time: playback.nextTime,
        orderPos: playback.orderPos,
        patternId: pattern.id,
        row: row,
      });
      if (playback.rowsQueue.length > 64) playback.rowsQueue.splice(0, playback.rowsQueue.length - 48);
      playback.nextTime += project.stepTicks * 0.01;
      playback.row++;
      if (playback.row >= project.rowsPerPattern) {
        playback.row = 0;
        playback.orderPos++;
      }
    }
  }

  function applyTrackerPlayhead(active) {
    var rows = document.querySelectorAll('.tracker-row.playing-row');
    for (var i = 0; i < rows.length; i++) rows[i].classList.remove('playing-row');
    if (active.patternId === currentPatternId) {
      var rowEl = $('tracker-row-' + active.row);
      if (rowEl) rowEl.classList.add('playing-row');
    }
    var orders = document.querySelectorAll('.order-item.playing-order');
    for (var j = 0; j < orders.length; j++) orders[j].classList.remove('playing-order');
    if (lastOrderPlayed !== active.orderPos) lastOrderPlayed = active.orderPos;
    var orderEl = document.querySelector('.order-item[data-index="' + active.orderPos + '"]');
    if (orderEl) orderEl.classList.add('playing-order');
    var pattern = Core.findPattern(project, active.patternId);
    var name = pattern ? pattern.name : '—';
    updateTransportPosition('Playing · ' + name + ' · Row ' + pad2(active.row) + ' · Order ' + pad2(active.orderPos + 1) + '/' + pad2(project.order.length));
  }

  function updateTrackerPlayhead(now) {
    if (!playback || playback.mode !== 'tracker') return;
    if (playback.endAt != null && now >= playback.endAt) {
      stopPlayback();
      return;
    }
    var active = null;
    for (var i = 0; i < playback.rowsQueue.length; i++) {
      var item = playback.rowsQueue[i];
      if (item.time <= now + 0.025) active = item;
      else break;
    }
    if (!active) return;
    var key = active.time.toFixed(3) + '|' + active.patternId + '|' + active.row + '|' + active.orderPos;
    if (key === lastPlayheadKey) return;
    lastPlayheadKey = key;
    applyTrackerPlayhead(active);
  }

  function sortedSfxEvents(sfx) {
    return sfx.events.map(function (ev, idx) { return { ev: ev, idx: idx }; }).sort(function (a, b) {
      if (a.ev.delay !== b.ev.delay) return a.ev.delay - b.ev.delay;
      return a.idx - b.idx;
    }).map(function (item) { return item.ev; });
  }

  function playSfx(sfx) {
    stopPlayback(false);
    if (!sfx.events.length) {
      showToast('This SFX has no events yet', true);
      return;
    }
    var ctx;
    try { ctx = engine.ensureContext(); } catch (e) {
      showToast(e && e.message ? e.message : 'Audio is not available', true);
      return;
    }
    var start = ctx.currentTime + 0.05;
    engine.setPatches(project.patches);
    var events = sortedSfxEvents(sfx);
    var maxEnd = start;
    var maxTicks = 1;
    for (var i = 0; i < events.length; i++) {
      var ev = events[i];
      var wave = ev.wave == null ? project.channelWaves[ev.channel] : ev.wave;
      var evPatch = ev.patch == null ? (project.channelPatches[ev.channel] || 0) : ev.patch;
      var t = start + ev.delay * 0.01;
      engine.scheduleWave(ev.channel, wave);
      engine.schedulePatch(ev.channel, evPatch);
      engine.scheduleNote(ev.channel, ev.note, ev.octave, ev.duration, t);
      var end = t + ev.duration * 0.01;
      if (end > maxEnd) maxEnd = end;
      if (ev.delay + ev.duration > maxTicks) maxTicks = ev.delay + ev.duration;
    }
    playback = {
      mode: 'sfx',
      sfxId: sfx.id,
      startTime: start,
      maxTicks: maxTicks,
      endAt: maxEnd + 0.09,
    };
    updateTransportButton();
    updateTransportPosition('Playing SFX · ' + sfx.name);
  }

  function playSfxEvent(sfx, index) {
    var ev = sfx && sfx.events[index];
    if (!ev) return;
    try {
      var ctx = engine.ensureContext();
      var wave = ev.wave == null ? project.channelWaves[ev.channel] : ev.wave;
      var evPatch = ev.patch == null ? (project.channelPatches[ev.channel] || 0) : ev.patch;
      var t = ctx.currentTime + 0.02;
      engine.setPatches(project.patches);
      engine.scheduleWave(ev.channel, wave);
      engine.schedulePatch(ev.channel, evPatch);
      engine.scheduleNote(ev.channel, ev.note, ev.octave, ev.duration, t);
    } catch (e) {
      showToast(e && e.message ? e.message : 'Audio is not available', true);
    }
  }

  function updateSfxPlayhead(now) {
    if (!playback || playback.mode !== 'sfx') return;
    if (now >= playback.endAt) {
      stopPlayback();
      return;
    }
    var ph = $('tl-playhead');
    if (!ph) return;
    if (playback.sfxId !== currentSfxId) {
      ph.classList.remove('visible');
      return;
    }
    var frac = (now - playback.startTime) / Math.max(0.01, playback.maxTicks * 0.01);
    frac = Math.max(0, Math.min(1, frac));
    ph.classList.add('visible');
    ph.style.left = 'calc(41px + (100% - 41px) * ' + frac.toFixed(4) + ')';
  }

  // ---------------------------------------------------------------------------
  // Voice monitors and waveform audition
  // ---------------------------------------------------------------------------

  function buildVoiceMonitors() {
    var containers = [$('voice-monitor'), $('voice-monitor-sfx')];
    containers.forEach(function (container) {
      if (!container) return;
      var html = '';
      for (var c = 0; c < 5; c++) {
        html += '<div class="voice-row ch-' + c + '" data-channel="' + c + '">' +
          '<div class="voice-main"><span class="voice-ch">CH ' + c + '</span>' +
          '<span class="voice-wave">' + Core.WAVE_LABELS[c] + '</span>' +
          '<span class="voice-role">Music</span></div>' +
          '<div class="voice-status"><span class="voice-note">idle</span><span class="voice-rem"></span></div>' +
          '<div class="voice-bar"><span></span></div></div>';
      }
      container.innerHTML = html;
    });
  }

  function updateVoiceMonitors(now) {
    var activity = engine.getActivity(now);
    var containers = [$('voice-monitor'), $('voice-monitor-sfx')];
    containers.forEach(function (container) {
      if (!container) return;
      var rows = container.querySelectorAll('.voice-row');
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var ch = Number(row.dataset.channel);
        var act = activity[ch];
        var waveEl = row.querySelector('.voice-wave');
        var roleEl = row.querySelector('.voice-role');
        var noteEl = row.querySelector('.voice-note');
        var remEl = row.querySelector('.voice-rem');
        var barEl = row.querySelector('.voice-bar span');
        var roleLabel = Core.ROLE_LABELS[project.channelRoles[ch]] || 'Music';
        if (roleEl && roleEl.textContent !== roleLabel) roleEl.textContent = roleLabel;
        if (act.active && act.voice) {
          var v = act.voice;
          if (!row.classList.contains('active')) row.classList.add('active');
          var wl = Core.WAVE_LABELS[v.wave];
          if (waveEl.textContent !== wl) waveEl.textContent = wl;
          var noteTxt = Core.formatNote({ note: v.note, octave: v.octave }) + ' · ' + Math.round(v.frequency) + ' Hz';
          if (v.released) noteTxt += ' · fade';
          if (noteEl.textContent !== noteTxt) noteEl.textContent = noteTxt;
          var rem = Math.max(0, Math.round((v.endTime - now) * 1000)) + ' ms';
          if (remEl.textContent !== rem) remEl.textContent = rem;
          var span = Math.max(0.001, v.endTime - v.startTime);
          var pct = Math.max(0, Math.min(1, (v.endTime - now) / span)) * 100;
          barEl.style.width = pct.toFixed(1) + '%';
        } else {
          if (row.classList.contains('active')) row.classList.remove('active');
          var idleWave = Core.WAVE_LABELS[project.channelWaves[ch]];
          if (waveEl.textContent !== idleWave) waveEl.textContent = idleWave;
          if (noteEl.textContent !== 'idle') noteEl.textContent = 'idle';
          if (remEl.textContent !== '') remEl.textContent = '';
          if (barEl.style.width !== '0%') barEl.style.width = '0%';
        }
      }
    });
  }

  function drawWaveform(canvas, wave) {
    var ctx = canvas.getContext('2d');
    var w = canvas.width;
    var h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(94, 125, 151, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2 + 0.5);
    ctx.lineTo(w, h / 2 + 0.5);
    ctx.stroke();
    var color = Core.CHANNEL_COLORS[wave] || '#55e0c0';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    var amp = h * 0.34;
    var mid = h / 2;
    var cycles = 2;
    var lastNoise = 0;
    for (var x = 0; x < w; x++) {
      var phases = (x / (w - 1)) * cycles;
      var phase = phases - Math.floor(phases);
      var v = 0;
      if (wave === 0) v = phase < 0.5 ? 1 : -1;
      else if (wave === 1) v = phase * 2 - 1;
      else if (wave === 2) v = phase < 0.5 ? (phase * 4 - 1) : (3 - phase * 4);
      else if (wave === 3) {
        if (x % 3 === 0) {
          var cell = Math.floor(x / 3) + 13;
          var hash = Math.sin(cell * 127.1 + 311.7) * 43758.5453;
          lastNoise = (hash - Math.floor(hash)) * 2 - 1;
        }
        v = lastNoise;
      } else v = Math.sin(phase * Math.PI * 2);
      var y = mid - v * amp;
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  function initWaveAudition() {
    var container = $('wave-audition');
    if (!container) return;
    var descriptions = ['brash hollow', 'bright buzz', 'soft flute-like', 'band-passed hiss', 'pure tone'];
    var html = '';
    for (var w = 0; w < Core.SOUND_WAVES.length; w++) {
      html += '<div class="wave-row">' +
        '<canvas width="104" height="28" data-wave="' + w + '" aria-hidden="true"></canvas>' +
        '<div class="wave-row-info"><span class="wave-row-name">' + Core.WAVE_LABELS[w] + '</span>' +
        '<span class="wave-row-desc">' + w + ' · ' + descriptions[w] + '</span></div>' +
        '<button type="button" class="btn" data-audition-wave="' + w + '" title="Audition ' + Core.WAVE_LABELS[w] + ' at A4 for 240 ms" aria-label="Audition ' + Core.WAVE_LABELS[w] + '">▶</button>' +
        '</div>';
    }
    container.innerHTML = html;
    var canvases = container.querySelectorAll('canvas');
    for (var i = 0; i < canvases.length; i++) {
      drawWaveform(canvases[i], Number(canvases[i].dataset.wave));
    }
  }

  // ---------------------------------------------------------------------------
  // Static selects and entry controls
  // ---------------------------------------------------------------------------

  function waveOptionsHtml(selected, includeDefault) {
    var html = '';
    if (includeDefault) {
      html += '<option value="default"' + (selected == null ? ' selected' : '') + '>Channel default</option>';
    }
    for (var w = 0; w < Core.SOUND_WAVES.length; w++) {
      html += '<option value="' + w + '"' + (selected === w ? ' selected' : '') + '>' + w + ' · ' + Core.WAVE_LABELS[w] + '</option>';
    }
    return html;
  }

  function patchOptionsHtml(selected, includeDefault) {
    var html = '';
    if (includeDefault) {
      html += '<option value="default"' + (selected == null ? ' selected' : '') + '>Channel default</option>';
    }
    html += '<option value="0"' + (selected === 0 ? ' selected' : '') + '>0 - Built-in default</option>';
    var list = project && project.patches ? project.patches : [];
    for (var i = 0; i < list.length; i++) {
      var id = i + 1;
      html += '<option value="' + id + '"' + (selected === id ? ' selected' : '') + '>' + id + ' - ' + esc(list[i].name) + '</option>';
    }
    return html;
  }

  function octaveOptionsHtml(selected) {
    var html = '';
    for (var o = 0; o <= 8; o++) {
      html += '<option value="' + o + '"' + (selected === o ? ' selected' : '') + '>' + o + '</option>';
    }
    return html;
  }

  function noteSelectOptionsHtml(selected, includeRest) {
    var html = '';
    if (includeRest) html += '<option value=""' + (selected == null ? ' selected' : '') + '>— Rest / empty —</option>';
    for (var n = 0; n < Core.NOTE_NAMES.length; n++) {
      html += '<option value="' + n + '"' + (selected === n ? ' selected' : '') + '>' + Core.NOTE_NAMES[n] + '</option>';
    }
    return html;
  }

  function initStaticSelects() {
    $('entry-octave').innerHTML = octaveOptionsHtml(ui.entryOctave);
    $('entry-wave').innerHTML = waveOptionsHtml(ui.entryWave, true);
    if ($('entry-patch')) $('entry-patch').innerHTML = patchOptionsHtml(ui.entryPatch, true);
    $('cell-note').innerHTML = noteSelectOptionsHtml(null, true);
    $('cell-octave').innerHTML = octaveOptionsHtml(4);
    $('cell-wave').innerHTML = waveOptionsHtml(null, true);
    if ($('cell-patch')) $('cell-patch').innerHTML = patchOptionsHtml(null, true);
  }

  function syncEntryControls() {
    ui.entryOctave = clampNumber(ui.entryOctave, 0, 8, 4);
    ui.entryDuration = clampNumber(ui.entryDuration, 1, 255, 10);
    if (ui.entryWave != null) ui.entryWave = clampNumber(ui.entryWave, 0, 4, 0);
    if (ui.entryPatch != null) {
      ui.entryPatch = clampNumber(ui.entryPatch, 0, 255, 0);
      if (ui.entryPatch > project.patches.length) ui.entryPatch = 0;
    }
    $('entry-octave').value = String(ui.entryOctave);
    $('entry-duration').value = String(ui.entryDuration);
    $('entry-wave').value = ui.entryWave == null ? 'default' : String(ui.entryWave);
    if ($('entry-patch')) $('entry-patch').value = ui.entryPatch == null ? 'default' : String(ui.entryPatch);
    $('entry-duration-ms').textContent = '= ' + (ui.entryDuration * 10) + ' ms';
  }

  // ---------------------------------------------------------------------------
  // Rendering: shell, song, channels, order, pattern, tracker
  // ---------------------------------------------------------------------------

  function syncModeUi() {
    var modes = ['tracker', 'sfx', 'export'];
    modes.forEach(function (m) {
      var tab = $('mode-' + m);
      var ws = $('workspace-' + m);
      if (tab) {
        tab.classList.toggle('active', m === mode);
        tab.setAttribute('aria-selected', m === mode ? 'true' : 'false');
      }
      if (ws) ws.classList.toggle('hidden', m !== mode);
    });
  }

  function setMode(nextMode) {
    if (['tracker', 'sfx', 'export'].indexOf(nextMode) === -1) nextMode = 'tracker';
    if (nextMode !== mode) stopPlayback();
    mode = nextMode;
    ui.mode = mode;
    syncModeUi();
    updateTransportButton();
    updateLoopControl();
    updateTransportContext();
    if (playback) updateTransportPosition();
    else updateTransportPosition();
    if (mode === 'export') scheduleExport(0);
    saveUiPrefs();
  }

  function renderSong() {
    $('song-title').value = project.title;
    $('song-step-ms').value = String(project.stepTicks * 10);
    $('song-rows').value = String(project.rowsPerPattern);
    var stepMs = project.stepTicks * 10;
    $('song-step-info').textContent = project.stepTicks + ' hardware ticks × 10 ms = ' + stepMs + ' ms per row (' + (1000 / stepMs).toFixed(2) + ' rows/s, ' + (60 / (stepMs / 1000)).toFixed(1) + ' rows/min).';
    var p = currentPattern();
    $('song-summary').textContent = project.patterns.length + ' pat · ' + project.order.length + ' order · ' + (p ? Core.countPatternEvents(p) : 0) + ' in view';
  }

  function channelSettingsHtml() {
    var html = '';
    for (var c = 0; c < Core.SOUND_CHANNELS; c++) {
      var wave = project.channelWaves[c];
      var role = project.channelRoles[c];
      var waveOpts = '';
      for (var w = 0; w < Core.SOUND_WAVES.length; w++) {
        waveOpts += '<option value="' + w + '"' + (w === wave ? ' selected' : '') + '>' + Core.WAVE_LABELS[w] + '</option>';
      }
      var roleOpts = '';
      for (var r = 0; r < Core.ROLES.length; r++) {
        var rv = Core.ROLES[r];
        roleOpts += '<option value="' + rv + '"' + (rv === role ? ' selected' : '') + '>' + Core.ROLE_LABELS[rv] + '</option>';
      }
      var patchOpts = patchOptionsHtml(project.channelPatches[c] || 0, false);
      html += '<div class="channel-setting ch-' + c + '">' +
        '<span class="ch-label"><i class="ch-dot"></i>CH ' + c + '</span>' +
        '<label><small>Wave</small><select data-channel="' + c + '" data-field="wave" aria-label="Channel ' + c + ' default waveform">' + waveOpts + '</select></label>' +
        '<label><small>Patch</small><select data-channel="' + c + '" data-field="patch" aria-label="Channel ' + c + ' default preset">' + patchOpts + '</select></label>' +
        '<label><small>Role</small><select data-channel="' + c + '" data-field="role" aria-label="Channel ' + c + ' role">' + roleOpts + '</select></label>' +
        '</div>';
    }
    return html;
  }

  function refreshPatchSelectOptions() {
    var entry = $('entry-patch');
    if (entry) {
      entry.innerHTML = patchOptionsHtml(ui.entryPatch, true);
      entry.value = ui.entryPatch == null ? 'default' : String(ui.entryPatch);
    }
    var cell = $('cell-patch');
    if (cell) {
      var cur = cell.value;
      var sel = cur == null || cur === '' || cur === 'default' ? null : clampNumber(cur, 0, 255, 0);
      cell.innerHTML = patchOptionsHtml(sel, true);
      cell.value = sel == null ? 'default' : String(sel);
    }
  }

  function renderPatches() {
    var list = $('patch-list');
    if (!list) return;
    var html = '';
    if (!project.patches.length) {
      html = '<p class="hint">No preset patches yet. Preset 0 is built in (no envelope, full volume, 50% square).</p>';
    } else {
      project.patches.forEach(function (p, i) {
        var waveOpts = '<option value="keep"' + (p.wave == null ? ' selected' : '') + '>Keep channel wave</option>';
        for (var w = 0; w < Core.SOUND_WAVES.length; w++) {
          waveOpts += '<option value="' + w + '"' + (p.wave === w ? ' selected' : '') + '>' + w + ' - ' + Core.WAVE_LABELS[w] + '</option>';
        }
        html += '<div class="patch-row" data-patch-index="' + i + '">' +
          '<div class="patch-head"><strong>' + (i + 1) + '</strong>' +
          '<input type="text" data-patch-index="' + i + '" data-patch-field="name" maxlength="40" value="' + esc(p.name) + '" aria-label="Preset ' + (i + 1) + ' name">' +
          '<button type="button" class="btn danger" data-patch-remove="' + i + '" title="Delete preset" aria-label="Delete preset ' + (i + 1) + '">x</button></div>' +
          '<div class="patch-fields">' +
          '<label><small>Wave</small><select data-patch-index="' + i + '" data-patch-field="wave" aria-label="Preset ' + (i + 1) + ' waveform">' + waveOpts + '</select></label>' +
          '<label><small>A</small><input type="number" data-patch-index="' + i + '" data-patch-field="attack" min="0" max="255" step="1" value="' + p.attack + '" aria-label="Preset ' + (i + 1) + ' attack"></label>' +
          '<label><small>D</small><input type="number" data-patch-index="' + i + '" data-patch-field="decay" min="0" max="255" step="1" value="' + p.decay + '" aria-label="Preset ' + (i + 1) + ' decay"></label>' +
          '<label><small>S</small><input type="number" data-patch-index="' + i + '" data-patch-field="sustain" min="0" max="255" step="1" value="' + p.sustain + '" aria-label="Preset ' + (i + 1) + ' sustain"></label>' +
          '<label><small>R</small><input type="number" data-patch-index="' + i + '" data-patch-field="release" min="0" max="255" step="1" value="' + p.release + '" aria-label="Preset ' + (i + 1) + ' release"></label>' +
          '<label><small>Vol</small><input type="number" data-patch-index="' + i + '" data-patch-field="volume" min="0" max="255" step="1" value="' + p.volume + '" aria-label="Preset ' + (i + 1) + ' volume"></label>' +
          '<label><small>PW</small><input type="number" data-patch-index="' + i + '" data-patch-field="pulseWidth" min="1" max="254" step="1" value="' + p.pulseWidth + '" aria-label="Preset ' + (i + 1) + ' pulse width"></label>' +
          '</div></div>';
      });
    }
    list.innerHTML = html;
    refreshPatchSelectOptions();
  }

  function handlePatchFieldChange(el) {
    var idx = Number(el.dataset.patchIndex);
    var field = el.dataset.patchField;
    var p = project.patches[idx];
    if (!p || !field) return;
    var next;
    var value = el.value;
    if (field === 'name') {
      next = Core.cleanText(value, 'Preset ' + (idx + 1), 40);
      el.value = next;
    } else if (field === 'wave') {
      next = value === 'keep' ? null : clampNumber(value, 0, 4, 0);
    } else {
      var limits = {
        attack: [0, 255, 0],
        decay: [0, 255, 0],
        sustain: [0, 255, 255],
        release: [0, 255, 0],
        volume: [0, 255, 255],
        pulseWidth: [1, 254, 128],
      };
      if (!limits[field]) return;
      var lim = limits[field];
      next = clampNumber(value, lim[0], lim[1], lim[2]);
      el.value = String(next);
    }
    if (p[field] === next) return;
    checkpoint('patch-' + (idx + 1) + '-' + field);
    p[field] = next;
    stopPlayback();
    renderPatches();
    renderChannelSettings();
    renderSfxEditor();
    scheduleSave();
    scheduleExport();
  }

  function removePatchAt(idx) {
    var p = project.patches[idx];
    if (!p) return;
    stopPlayback();
    checkpoint('patch-delete');
    var removedId = idx + 1;
    project.patches.splice(idx, 1);
    function remap(ref) {
      if (ref == null) return null;
      if (ref === removedId) return 0;
      if (ref > removedId) return ref - 1;
      return ref;
    }
    for (var c = 0; c < Core.SOUND_CHANNELS; c++) {
      project.channelPatches[c] = remap(project.channelPatches[c] || 0);
    }
    project.patterns.forEach(function (pat) {
      pat.rows.forEach(function (row) {
        row.forEach(function (cell) { if (cell && cell.patch != null) cell.patch = remap(cell.patch); });
      });
    });
    project.sfx.forEach(function (sfx) {
      sfx.events.forEach(function (ev) { if (ev.patch != null) ev.patch = remap(ev.patch); });
    });
    renderAll();
    scheduleSave();
    scheduleExport(0);
    showToast('Deleted preset "' + p.name + '" (Ctrl+Z to undo)');
  }

  function renderChannelSettings() {
    var html = channelSettingsHtml();
    var a = $('channel-settings');
    var b = $('sfx-channel-map');
    if (a) a.innerHTML = html;
    if (b) b.innerHTML = html;
    var hint = $('sfx-channel-hint');
    if (hint) {
      var sfxCount = project.channelRoles.filter(function (r) { return r === 'sfx'; }).length;
      hint.textContent = sfxCount + ' reserved for SFX';
    }
  }

  function patternOptionsHtml(selectedId) {
    return project.patterns.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === selectedId ? ' selected' : '') + '>' + esc(p.name) + ' (' + p.rows.length + ')</option>';
    }).join('');
  }

  function renderOrder() {
    var list = $('order-list');
    if (!list) return;
    var html = '';
    for (var i = 0; i < project.order.length; i++) {
      var pid = project.order[i];
      var idx = 0;
      for (var pi = 0; pi < project.patterns.length; pi++) {
        if (project.patterns[pi].id === pid) { idx = pi; break; }
      }
      var p = project.patterns[idx];
      html += '<div class="order-item" data-index="' + i + '">' +
        '<span class="order-num">' + pad2(i + 1) + '</span>' +
        '<select data-order-field="pattern" data-index="' + i + '" aria-label="Order entry ' + (i + 1) + ' pattern">' + patternOptionsHtml(pid) + '</select>' +
        '<button type="button" class="btn" data-order-action="up" data-index="' + i + '" title="Move up" aria-label="Move order entry up"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button type="button" class="btn" data-order-action="down" data-index="' + i + '" title="Move down" aria-label="Move order entry down"' + (i === project.order.length - 1 ? ' disabled' : '') + '>↓</button>' +
        '<button type="button" class="btn danger" data-order-action="remove" data-index="' + i + '" title="Remove from order" aria-label="Remove order entry"' + (project.order.length <= 1 ? ' disabled' : '') + '>×</button>' +
        '</div>';
    }
    list.innerHTML = html;
    $('order-count').textContent = project.order.length + (project.order.length === 1 ? ' entry' : ' entries');
    var addSel = $('order-add-select');
    if (addSel) {
      var prev = addSel.value;
      addSel.innerHTML = project.patterns.map(function (p) {
        return '<option value="' + esc(p.id) + '">' + esc(p.name) + ' (' + p.rows.length + ')</option>';
      }).join('');
      if (prev && Core.findPattern(project, prev)) addSel.value = prev;
      else addSel.value = currentPatternId;
    }
  }

  function renderPatternToolbar() {
    var select = $('pattern-select');
    if (!select) return;
    select.innerHTML = patternOptionsHtml(currentPatternId);
    select.value = currentPatternId;
    var p = currentPattern();
    $('pattern-name').value = p ? p.name : '';
    $('pattern-del').disabled = project.patterns.length <= 1;
    $('pattern-clear').disabled = !p || Core.countPatternEvents(p) === 0;
  }

  function trackerRowHtml(pattern, r, ringMap) {
    var cellsHtml = '';
    var rows = pattern.rows;
    for (var c = 0; c < Core.SOUND_CHANNELS; c++) {
      var cell = rows[r][c];
      var selected = selectedCell && selectedCell.row === r && selectedCell.channel === c;
      var ring = ringMap.ringing[r][c];
      var over = ringMap.overflow[r][c];
      var cls = 'track-cell ch-' + c;
      if (!cell) cls += ' empty';
      if (selected) cls += ' selected';
      if (ring) cls += ' ringing';
      if (over) cls += ' ring-overflow';
      var title = 'Row ' + r + ', channel ' + c + ': ';
      if (cell) {
        title += Core.formatNote(cell) + ' · ' + cell.duration + ' ticks (' + (cell.duration * 10) + ' ms) · wave ' +
          (cell.wave == null ? 'default (' + Core.WAVE_LABELS[project.channelWaves[c]] + ')' : Core.WAVE_LABELS[cell.wave]);
      } else {
        title += ring ? 'resting (previous note still ringing)' : 'empty';
      }
      if (over) title += ' · rings past pattern end';
      var aria = 'Row ' + (r + 1) + ', channel ' + c + ': ' + (cell ? Core.formatNote(cell) + ' for ' + cell.duration + ' ticks' : (ring ? 'resting, ringing' : 'empty'));
      var inner = '';
      if (cell) {
        inner += '<span class="cell-note">' + esc(Core.formatNote(cell)) + '</span>';
        inner += '<span class="cell-meta">';
        inner += '<span class="cell-duration">' + cell.duration + '</span>';
        if (cell.wave != null) inner += '<span class="cell-wave-badge">' + Core.WAVE_SHORT[cell.wave] + '</span>';
        if (cell.patch != null) inner += '<span class="cell-wave-badge">P' + cell.patch + '</span>';
        inner += '</span>';
      } else {
        inner += '<span class="cell-note">···</span>';
      }
      cellsHtml += '<button type="button" class="' + cls + '" data-row="' + r + '" data-channel="' + c + '" role="gridcell" title="' + esc(title) + '" aria-label="' + esc(aria) + '">' + inner + '</button>';
    }
    return '<div class="tracker-row' + (r % 4 === 0 ? ' beat' : '') + '" id="tracker-row-' + r + '" data-row="' + r + '" role="row">' +
      '<div class="row-num" aria-hidden="true">' + pad2(r) + '</div>' + cellsHtml + '</div>';
  }

  function renderTrackerGrid() {
    var grid = $('tracker-grid');
    if (!grid) return;
    var pattern = currentPattern();
    if (!pattern) {
      grid.innerHTML = '';
      return;
    }
    var ringMap = Core.patternRinging(project, pattern);
    var header = '<div class="tracker-header" role="row"><div class="row-num-head" role="columnheader">Row</div>';
    for (var c = 0; c < Core.SOUND_CHANNELS; c++) {
      header += '<div class="track-head ch-' + c + '" role="columnheader">' +
        '<div class="track-head-main"><span class="ch-label">CH ' + c + '</span>' +
        '<span class="wave-tag">' + Core.WAVE_SHORT[project.channelWaves[c]] + '</span></div>' +
        '<div class="channel-role-tag">' + (Core.ROLE_LABELS[project.channelRoles[c]] || 'Music') + ' · ' + Core.WAVE_LABELS[project.channelWaves[c]] + '</div>' +
        '</div>';
    }
    header += '</div>';
    var html = header;
    for (var r = 0; r < pattern.rows.length; r++) {
      html += trackerRowHtml(pattern, r, ringMap);
    }
    grid.innerHTML = html;
    updateTrackerSelectionDom();
    populateCellInspector();
  }

  function updateTrackerSelectionDom() {
    var grid = $('tracker-grid');
    if (!grid) return;
    var old = grid.querySelectorAll('.track-cell.selected');
    for (var i = 0; i < old.length; i++) old[i].classList.remove('selected');
    if (!selectedCell) return;
    var cell = grid.querySelector('.track-cell[data-row="' + selectedCell.row + '"][data-channel="' + selectedCell.channel + '"]');
    if (cell) cell.classList.add('selected');
  }

  function populateCellInspector() {
    var sel = selectedCell;
    var noteEl = $('cell-note');
    var octEl = $('cell-octave');
    var durEl = $('cell-duration');
    var waveEl = $('cell-wave');
    var patchEl = $('cell-patch');
    var apply = $('cell-apply');
    var clear = $('cell-clear');
    var pos = $('cell-position');
    if (!sel) {
      pos.textContent = 'No cell selected';
      [noteEl, octEl, durEl, waveEl, patchEl, apply, clear].forEach(function (el) { if (el) el.disabled = true; });
      return;
    }
    var p = currentPattern();
    var cell = p && p.rows[sel.row] ? p.rows[sel.row][sel.channel] : null;
    pos.textContent = 'Row ' + pad2(sel.row) + ' · CH ' + sel.channel + (cell ? ' · ' + Core.formatNote(cell) : ' · empty');
    [noteEl, octEl, durEl, waveEl, patchEl, apply].forEach(function (el) { if (el) el.disabled = false; });
    if (clear) clear.disabled = !cell;
    if (cell) {
      noteEl.value = String(cell.note);
      octEl.value = String(cell.octave);
      durEl.value = String(cell.duration);
      waveEl.value = cell.wave == null ? 'default' : String(cell.wave);
      if (patchEl) {
        patchEl.innerHTML = patchOptionsHtml(cell.patch, true);
        patchEl.value = cell.patch == null ? 'default' : String(cell.patch);
      }
    } else {
      noteEl.value = '';
      octEl.value = String(ui.entryOctave);
      durEl.value = String(ui.entryDuration);
      waveEl.value = ui.entryWave == null ? 'default' : String(ui.entryWave);
      if (patchEl) {
        patchEl.innerHTML = patchOptionsHtml(ui.entryPatch, true);
        patchEl.value = ui.entryPatch == null ? 'default' : String(ui.entryPatch);
      }
    }
  }

  function renderAll() {
    syncModeUi();
    renderSong();
    renderPatches();
    renderChannelSettings();
    renderOrder();
    renderPatternToolbar();
    renderTrackerGrid();
    renderSfxList();
    renderSfxEditor();
    renderExportSettings();
    syncEntryControls();
    updateTransportButton();
    updateLoopControl();
    updateTransportContext();
    if (!playback) updateTransportPosition();
    scheduleExport();
    saveUiPrefs();
  }

  // ---------------------------------------------------------------------------
  // Tracker actions
  // ---------------------------------------------------------------------------

  function selectCell(row, channel, options) {
    var p = currentPattern();
    if (!p) return;
    var active = document.activeElement;
    var wasCell = !!(active && active.classList && active.classList.contains('track-cell'));
    selectedCell = {
      row: clampNumber(row, 0, p.rows.length - 1, 0),
      channel: clampNumber(channel, 0, 4, 0),
    };
    updateTrackerSelectionDom();
    populateCellInspector();
    if (!playback) updateTransportPosition();
    var el = document.querySelector('.track-cell[data-row="' + selectedCell.row + '"][data-channel="' + selectedCell.channel + '"]');
    if (el) {
      if (wasCell && document.activeElement !== el && el.focus) el.focus({ preventScroll: true });
      if (options && options.scroll && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function afterCellEdit() {
    renderPatternToolbar();
    renderSong();
    renderTrackerGrid();
    scheduleSave();
    scheduleExport();
  }

  function setCellAt(row, channel, cell, moveDown) {
    var p = currentPattern();
    if (!p) return;
    checkpoint('cell-note');
    p.rows[row][channel] = cell;
    if (moveDown && row + 1 < p.rows.length) selectedCell.row = row + 1;
    afterCellEdit();
  }

  function clearCellAt(row, channel, moveDown) {
    var p = currentPattern();
    if (!p) return;
    if (!p.rows[row][channel]) return;
    checkpoint('cell-clear');
    p.rows[row][channel] = null;
    if (moveDown && row + 1 < p.rows.length) selectedCell.row = row + 1;
    afterCellEdit();
  }

  function applyCellInspector() {
    if (!selectedCell) return;
    var p = currentPattern();
    if (!p) return;
    var noteVal = $('cell-note').value;
    var row = selectedCell.row;
    var ch = selectedCell.channel;
    if (noteVal === '') {
      if (p.rows[row][ch]) clearCellAt(row, ch, false);
      return;
    }
    var note = clampNumber(noteVal, 0, 11, 0);
    var oct = clampNumber($('cell-octave').value, 0, 8, 4);
    var dur = clampNumber($('cell-duration').value, 1, 255, 10);
    var wv = $('cell-wave').value;
    var wave = wv === 'default' ? null : clampNumber(wv, 0, 4, 0);
    var pv = $('cell-patch') ? $('cell-patch').value : 'default';
    var patch = pv === 'default' ? null : clampNumber(pv, 0, 255, 0);
    setCellAt(row, ch, Core.makeCell(note, oct, dur, wave, patch), false);
  }

  function selectPattern(patternId) {
    if (!Core.findPattern(project, patternId)) return;
    currentPatternId = patternId;
    ui.currentPatternId = patternId;
    selectedCell = { row: 0, channel: 0 };
    renderPatternToolbar();
    renderTrackerGrid();
    renderOrder();
    updateTransportPosition();
    updateTransportButton();
    updateTransportContext();
    saveUiPrefs();
    scheduleExport();
  }

  function addPattern() {
    stopPlayback();
    checkpoint();
    var p = Core.newPattern(project);
    project.patterns.push(p);
    project.order.push(p.id);
    currentPatternId = p.id;
    ui.currentPatternId = p.id;
    selectedCell = { row: 0, channel: 0 };
    renderAll();
    scheduleSave();
    scheduleExport(0);
    showToast('Added ' + p.name);
  }

  function duplicatePattern() {
    var base = currentPattern();
    if (!base) return;
    stopPlayback();
    checkpoint();
    var p = Core.newPattern(project, base.name + ' copy');
    p.rows = Core.clone(base.rows);
    project.patterns.push(p);
    project.order.push(p.id);
    currentPatternId = p.id;
    ui.currentPatternId = p.id;
    selectedCell = { row: 0, channel: 0 };
    renderAll();
    scheduleSave();
    scheduleExport(0);
    showToast('Duplicated pattern');
  }

  function deletePattern() {
    if (project.patterns.length <= 1) {
      showToast('At least one pattern is required', true);
      return;
    }
    var base = currentPattern();
    if (!base) return;
    if (!window.confirm('Delete pattern "' + base.name + '"? You can undo this action.')) return;
    stopPlayback();
    checkpoint();
    var index = project.patterns.indexOf(base);
    project.patterns.splice(index, 1);
    project.order = project.order.filter(function (id) { return id !== base.id; });
    if (!project.order.length) project.order.push(project.patterns[0].id);
    var next = project.patterns[Math.min(index, project.patterns.length - 1)];
    currentPatternId = next.id;
    ui.currentPatternId = currentPatternId;
    selectedCell = { row: 0, channel: 0 };
    renderAll();
    scheduleSave();
    scheduleExport(0);
    showToast('Deleted pattern (Ctrl+Z to undo)');
  }

  function clearPattern() {
    var p = currentPattern();
    if (!p) return;
    if (!Core.countPatternEvents(p)) return;
    stopPlayback();
    checkpoint();
    for (var r = 0; r < p.rows.length; r++) {
      for (var c = 0; c < Core.SOUND_CHANNELS; c++) p.rows[r][c] = null;
    }
    afterCellEdit();
    renderOrder();
    showToast('Cleared pattern (Ctrl+Z to undo)');
  }

  // ---------------------------------------------------------------------------
  // SFX rendering and actions
  // ---------------------------------------------------------------------------

  function renderSfxList() {
    var list = $('sfx-list');
    if (!list) return;
    if (!currentSfxId || !Core.findSfx(project, currentSfxId)) {
      currentSfxId = project.sfx.length ? project.sfx[0].id : null;
    }
    $('sfx-count').textContent = project.sfx.length + (project.sfx.length === 1 ? ' effect' : ' effects');
    var html = '';
    project.sfx.forEach(function (sfx, i) {
      var active = sfx.id === currentSfxId;
      var maxEnd = 0;
      sfx.events.forEach(function (ev) { maxEnd = Math.max(maxEnd, ev.delay + ev.duration); });
      html += '<button type="button" class="sfx-item' + (active ? ' active' : '') + '" data-sfx-id="' + esc(sfx.id) + '" role="option" aria-selected="' + (active ? 'true' : 'false') + '">' +
        '<span><span class="sfx-item-name">' + esc(sfx.name) + '</span><br><span class="sfx-item-id">#' + i + ' · ' + esc(sfx.id) + '</span></span>' +
        '<span class="sfx-item-meta">P' + sfx.priority + ' · ' + sfx.events.length + ' ev · ' + (maxEnd * 10) + ' ms</span></button>';
    });
    list.innerHTML = html;
    $('sfx-dup').disabled = !currentSfxId;
    $('sfx-del').disabled = !currentSfxId;
    updateTransportButton();
    updateTransportContext();
  }

  function setSfxEditorVisible(has) {
    var card = $('sfx-editor-card');
    if (!card) return;
    var parts = card.querySelectorAll('.pattern-toolbar, .sfx-timeline-wrap, .sfx-event-toolbar, .table-scroll');
    for (var i = 0; i < parts.length; i++) parts[i].classList.toggle('hidden', !has);
    $('sfx-editor-hint').classList.toggle('hidden', !has);
    $('sfx-empty').classList.toggle('hidden', has);
  }

  function renderSfxTimeline(sfx) {
    var el = $('sfx-timeline');
    if (!el) return;
    if (!sfx) {
      el.innerHTML = '';
      return;
    }
    var maxTicks = 16;
    sfx.events.forEach(function (ev) { maxTicks = Math.max(maxTicks, ev.delay + ev.duration); });
    maxTicks = Math.ceil(maxTicks / 4) * 4;
    sfxTimelineMaxTicks = maxTicks;
    var html = '';
    for (var c = 0; c < Core.SOUND_CHANNELS; c++) {
      html += '<div class="tl-row ch-' + c + '"><span class="tl-row-label">CH ' + c + '</span><div class="tl-track">';
      sfx.events.forEach(function (ev) {
        if (ev.channel !== c) return;
        var left = Math.max(0, Math.min(100, ev.delay / maxTicks * 100));
        var width = Math.max(1.2, Math.min(100 - left, ev.duration / maxTicks * 100));
        var title = 'Delay ' + ev.delay + 't · CH ' + ev.channel + ' · ' + Core.formatNote(ev) + ' · ' + ev.duration + 't (' + (ev.duration * 10) + ' ms)';
        html += '<div class="tl-block' + (ev.delay > 0 ? ' delayed' : '') + '" style="left:' + left.toFixed(2) + '%;width:' + width.toFixed(2) + '%" title="' + esc(title) + '"></div>';
      });
      html += '</div></div>';
    }
    html += '<div class="tl-axis"><span>0</span><span>' + Math.round(maxTicks / 2) + '</span><span>' + maxTicks + ' ticks</span></div>';
    html += '<div id="tl-playhead" class="tl-playhead"></div>';
    el.innerHTML = html;
    if (playback && playback.mode === 'sfx' && playback.sfxId !== currentSfxId) {
      var ph = $('tl-playhead');
      if (ph) ph.classList.remove('visible');
    }
  }

  function renderSfxEventsTable(sfx) {
    var body = $('sfx-events-body');
    if (!body) return;
    if (!sfx) {
      body.innerHTML = '';
      return;
    }
    var dupCount = {};
    sfx.events.forEach(function (ev) {
      var key = ev.channel + ':' + ev.delay;
      dupCount[key] = (dupCount[key] || 0) + 1;
    });
    if (!sfx.events.length) {
      body.innerHTML = '<tr><td colspan="9" class="empty-cell">No events yet — click “+ Add event” to add a channel hit.</td></tr>';
      return;
    }
    var html = '';
    sfx.events.forEach(function (ev, i) {
      var dup = dupCount[ev.channel + ':' + ev.delay] > 1;
      var steals = project.channelRoles[ev.channel] === 'music';
      var delayTitle = dup ? 'Another event uses channel ' + ev.channel + ' at delay ' + ev.delay + '; the later call cuts the earlier voice.' : 'Delay in 10 ms ticks';
      var channelWarn = steals ? '<span class="sfx-channel-warn" title="Channel ' + ev.channel + ' is marked Music; this SFX steals a music voice.">⚠</span>' : '';
      var chanOpts = '';
      for (var c = 0; c < 5; c++) {
        chanOpts += '<option value="' + c + '"' + (c === ev.channel ? ' selected' : '') + '>CH ' + c + '</option>';
      }
      var waveOpts = waveOptionsHtml(ev.wave, true);
      var patchOpts = patchOptionsHtml(ev.patch, true);
      html += '<tr data-event-index="' + i + '">' +
        '<td class="index">' + (i + 1) + '</td>' +
        '<td><input type="number" data-index="' + i + '" data-field="delay" min="0" max="255" step="1" value="' + ev.delay + '" title="' + esc(delayTitle) + '">' +
        (dup ? '<span class="sfx-same-delay" title="' + esc(delayTitle) + '">⚠</span>' : '') + '</td>' +
        '<td><span class="sfx-channel-cell"><select data-index="' + i + '" data-field="channel" aria-label="Event ' + (i + 1) + ' channel">' + chanOpts + '</select>' + channelWarn + '</span></td>' +
        '<td><select class="note-select" data-index="' + i + '" data-field="note" aria-label="Event ' + (i + 1) + ' note">' + noteSelectOptionsHtml(ev.note, false) + '</select></td>' +
        '<td><select class="oct-select" data-index="' + i + '" data-field="octave" aria-label="Event ' + (i + 1) + ' octave">' + octaveOptionsHtml(ev.octave) + '</select></td>' +
        '<td><input type="number" data-index="' + i + '" data-field="duration" min="1" max="255" step="1" value="' + ev.duration + '" title="Length in 10 ms ticks"></td>' +
        '<td><select class="wave-select" data-index="' + i + '" data-field="wave" aria-label="Event ' + (i + 1) + ' waveform">' + waveOpts + '</select></td>' +
        '<td><select class="wave-select" data-index="' + i + '" data-field="patch" aria-label="Event ' + (i + 1) + ' patch">' + patchOpts + '</select></td>' +
        '<td class="actions"><button type="button" class="btn" data-action="audition" data-index="' + i + '" title="Audition this event now">▶</button>' +
        '<button type="button" class="btn danger" data-action="delete" data-index="' + i + '" title="Delete event" aria-label="Delete event ' + (i + 1) + '">×</button></td>' +
        '</tr>';
    });
    body.innerHTML = html;
  }

  function updateSfxInfo(sfx) {
    var info = $('sfx-total-info');
    if (!info) return;
    if (!sfx || !sfx.events.length) {
      info.textContent = sfx ? '0 events · silent' : '';
      return;
    }
    var maxDelay = 0;
    var maxEnd = 0;
    var seen = {};
    var overlaps = 0;
    sfx.events.forEach(function (ev) {
      maxDelay = Math.max(maxDelay, ev.delay);
      maxEnd = Math.max(maxEnd, ev.delay + ev.duration);
      var key = ev.channel + ':' + ev.delay;
      if (seen[key]) overlaps++;
      seen[key] = true;
    });
    var steals = sfx.events.filter(function (ev) { return project.channelRoles[ev.channel] === 'music'; }).length;
    var text = sfx.events.length + (sfx.events.length === 1 ? ' event' : ' events') +
      ' · last start ' + maxDelay + 't (' + (maxDelay * 10) + ' ms) · end ' + maxEnd + 't (' + (maxEnd * 10) + ' ms)';
    if (overlaps) text += ' · ' + overlaps + ' same-channel/same-delay overlap' + (overlaps === 1 ? '' : 's');
    if (steals) text += ' · ' + steals + ' event' + (steals === 1 ? '' : 's') + ' on Music-role channels';
    info.textContent = text;
  }

  function renderSfxEditor() {
    var sfx = currentSfx();
    setSfxEditorVisible(!!sfx);
    if (!sfx) {
      renderSfxTimeline(null);
      renderSfxEventsTable(null);
      updateSfxInfo(null);
      return;
    }
    $('sfx-name').value = sfx.name;
    $('sfx-description').value = sfx.description || '';
    if ($('sfx-priority')) $('sfx-priority').value = String(sfx.priority);
    renderSfxTimeline(sfx);
    renderSfxEventsTable(sfx);
    updateSfxInfo(sfx);
    updateTransportButton();
    updateTransportContext();
  }

  function afterSfxEdit() {
    renderSfxList();
    renderSfxEditor();
    if (!playback) updateTransportPosition();
    scheduleSave();
    scheduleExport();
  }

  function selectSfx(sfxId) {
    if (!Core.findSfx(project, sfxId)) return;
    stopPlayback();
    currentSfxId = sfxId;
    ui.currentSfxId = sfxId;
    renderSfxList();
    renderSfxEditor();
    updateTransportPosition();
    updateTransportButton();
    saveUiPrefs();
  }

  function addSfx() {
    stopPlayback();
    checkpoint();
    var sfx = Core.newSfx(project);
    project.sfx.push(sfx);
    currentSfxId = sfx.id;
    ui.currentSfxId = sfx.id;
    renderChannelSettings();
    renderSfxList();
    renderSfxEditor();
    renderExportSettings();
    updateTransportPosition();
    scheduleSave();
    scheduleExport(0);
    showToast('Added ' + sfx.name);
  }

  function duplicateSfx() {
    var base = currentSfx();
    if (!base) return;
    stopPlayback();
    checkpoint();
    var copy = Core.newSfx(project, base.name + ' copy');
    copy.description = base.description;
    copy.priority = base.priority;
    copy.events = Core.clone(base.events);
    project.sfx.push(copy);
    currentSfxId = copy.id;
    ui.currentSfxId = copy.id;
    renderSfxList();
    renderSfxEditor();
    renderExportSettings();
    updateTransportPosition();
    scheduleSave();
    scheduleExport(0);
    showToast('Duplicated SFX');
  }

  function deleteSfx() {
    var sfx = currentSfx();
    if (!sfx) return;
    if (!window.confirm('Delete SFX "' + sfx.name + '"? You can undo this action.')) return;
    stopPlayback();
    checkpoint();
    var idx = project.sfx.indexOf(sfx);
    project.sfx.splice(idx, 1);
    currentSfxId = project.sfx.length ? project.sfx[Math.min(idx, project.sfx.length - 1)].id : null;
    ui.currentSfxId = currentSfxId;
    if (!ui.exportSfxId || !Core.findSfx(project, ui.exportSfxId)) ui.exportSfxId = currentSfxId;
    renderSfxList();
    renderSfxEditor();
    renderExportSettings();
    updateTransportPosition();
    scheduleSave();
    scheduleExport(0);
    showToast('Deleted SFX (Ctrl+Z to undo)');
  }

  function addSfxEvent() {
    var sfx = currentSfx();
    if (!sfx) return;
    stopPlayback();
    checkpoint();
    sfx.events.push(Core.newSfxEvent(project, sfx));
    afterSfxEdit();
    updateTransportPosition();
  }

  function deleteSfxEvent(index) {
    var sfx = currentSfx();
    if (!sfx || !sfx.events[index]) return;
    stopPlayback();
    checkpoint();
    sfx.events.splice(index, 1);
    afterSfxEdit();
    updateTransportPosition();
  }

  function handleSfxFieldChange(input) {
    var sfx = currentSfx();
    if (!sfx) return;
    var idx = Number(input.dataset.index);
    var field = input.dataset.field;
    var ev = sfx.events[idx];
    if (!ev) return;
    var value = input.value;
    if (field === 'wave') {
      checkpoint('sfx-' + sfx.id + '-' + idx + '-' + field);
      ev.wave = value === 'default' ? null : clampNumber(value, 0, 4, 0);
    } else if (field === 'patch') {
      checkpoint('sfx-' + sfx.id + '-' + idx + '-' + field);
      ev.patch = value === 'default' ? null : clampNumber(value, 0, 255, 0);
    } else {
      var limits = {
        delay: [0, 255, 0],
        channel: [0, 4, 0],
        note: [0, 11, 9],
        octave: [0, 8, 4],
        duration: [1, 255, 10],
      };
      if (!limits[field]) return;
      var lim = limits[field];
      var n = clampNumber(value, lim[0], lim[1], lim[2]);
      checkpoint('sfx-' + sfx.id + '-' + idx + '-' + field);
      ev[field] = n;
      if (String(n) !== String(value)) input.value = String(n);
    }
    renderSfxList();
    renderSfxTimeline(sfx);
    updateSfxInfo(sfx);
    updateTransportContext();
    scheduleSave();
    scheduleExport();
  }

  // ---------------------------------------------------------------------------
  // Export UI
  // ---------------------------------------------------------------------------

  function renderExportSettings() {
    var kindSel = $('export-kind');
    if (!kindSel) return;
    if (!EXPORT_KINDS[ui.exportKind]) ui.exportKind = 'song-standalone';
    kindSel.value = ui.exportKind;
    var meta = EXPORT_KINDS[ui.exportKind];
    $('export-kind-desc').textContent = meta.desc;
    var isDirectPattern = ui.exportKind === 'direct-pattern';
    var isDirectSfx = ui.exportKind === 'direct-sfx';
    $('export-context').hidden = !isDirectPattern && !isDirectSfx;
    $('export-pattern-row').hidden = !isDirectPattern;
    $('export-sfx-row').hidden = !isDirectSfx;

    if (!Core.findPattern(project, ui.exportPatternId)) ui.exportPatternId = currentPatternId;
    if (!Core.findSfx(project, ui.exportSfxId)) ui.exportSfxId = currentSfxId;
    $('export-pattern').innerHTML = patternOptionsHtml(ui.exportPatternId || currentPatternId);
    $('export-pattern').value = ui.exportPatternId || currentPatternId;
    if (project.sfx.length) {
      $('export-sfx').innerHTML = project.sfx.map(function (s, i) {
        return '<option value="' + esc(s.id) + '">#' + i + ' · ' + esc(s.name) + ' (' + s.events.length + ' ev)</option>';
      }).join('');
      $('export-sfx').value = ui.exportSfxId || currentSfxId || project.sfx[0].id;
    } else {
      $('export-sfx').innerHTML = '<option value="">(no SFX)</option>';
    }

    var usesRoman = ['song-player', 'song-data', 'sfx-data', 'sfx-scheduler'].indexOf(ui.exportKind) !== -1;
    $('export-settings').hidden = !usesRoman;
    if (usesRoman) {
      var sfxKind = ui.exportKind === 'sfx-data' || ui.exportKind === 'sfx-scheduler';
      $('export-base').value = String(sfxKind ? project.export.sfxBase : project.export.songBase);
      $('export-bank').value = String(sfxKind ? project.export.sfxBank : project.export.songBank);
      $('export-rom-offset').value = String(sfxKind ? project.export.sfxRomOffset : project.export.songRomOffset);
      $('export-settings-note').textContent = ui.exportKind === 'sfx-scheduler'
        ? 'SFX scheduler loader target: copies scheduler records and priorities from ROM into RAM base, followed by 10 bytes of channel state (max 64 KB RAM).'
        : sfxKind
          ? 'SFX data loader target: copies from ROM bank/offset into RAM base (max 64 KB RAM).'
          : 'Song loader target: copies from ROM bank/offset into RAM base (max 64 KB RAM).';
    }

    var info = $('export-project-info');
    if (info) {
      var songBytes = 0;
      var sfxBytes = 0;
      try { songBytes = Core.packSong(project).bytes.length; } catch (e) {}
      try { sfxBytes = project.sfx.length ? Core.packSfxBank(project).bytes.length : 0; } catch (e) {}
      info.textContent = project.title + ' · ' + project.patterns.length + ' patterns · order ' + project.order.length +
        ' · song ' + songBytes + ' B · SFX ' + project.sfx.length + ' (' + sfxBytes + ' B) · loop ' + (project.loop ? 'on' : 'off');
    }
  }

  function updateExportInputsFromProject(kind) {
    var sfxKind = kind === 'sfx-data' || kind === 'sfx-scheduler';
    $('export-base').value = String(sfxKind ? project.export.sfxBase : project.export.songBase);
    $('export-bank').value = String(sfxKind ? project.export.sfxBank : project.export.songBank);
    $('export-rom-offset').value = String(sfxKind ? project.export.sfxRomOffset : project.export.songRomOffset);
  }

  function statValue(key, value) {
    if (value == null) return '—';
    if (typeof value === 'boolean') return value ? 'yes' : 'no';
    if (typeof value === 'number') {
      if (/(Base|End|Start|Address|Offset)$/.test(key)) {
        if (key === 'patternStreamOffset' || key === 'streamOffset' || key === 'dataStart') {
          return value + ' (0x' + hex(value) + ')';
        }
        return value + ' (0x' + hex(value) + ')';
      }
      return String(value);
    }
    return String(value);
  }

  function renderExportStats(result) {
    var container = $('export-stats');
    if (!container) return;
    if (!result || !result.ok) {
      container.innerHTML = '<span class="manifest-empty">No stats available.</span>';
      return;
    }
    var summary = result.summary || {};
    var html = '';
    Object.keys(summary).forEach(function (key) {
      var value = summary[key];
      if (key === 'patternAddresses' || key === 'entries') return;
      if (Array.isArray(value)) {
        html += '<div class="stat-row"><span class="stat-label">' + esc(STAT_LABELS[key] || key) + '</span><span class="stat-value">' + esc(value.join(', ')) + '</span></div>';
        return;
      }
      if (value && typeof value === 'object') return;
      html += '<div class="stat-row"><span class="stat-label">' + esc(STAT_LABELS[key] || key) + '</span><span class="stat-value">' + esc(statValue(key, value)) + '</span></div>';
    });
    if (Array.isArray(summary.patternAddresses)) {
      html += '<div class="stat-row"><span class="stat-label">Pattern addresses</span><span class="stat-value">' + summary.patternAddresses.length + '</span></div>';
      html += '<ul class="stat-list">';
      summary.patternAddresses.forEach(function (p) {
        html += '<li>P' + p.index + ' ' + esc(p.name) + ': ' + p.address + ' (0x' + hex(p.address) + ') · ' + p.length + ' B</li>';
      });
      html += '</ul>';
    }
    if (Array.isArray(summary.entries)) {
      html += '<div class="stat-row"><span class="stat-label">SFX entries</span><span class="stat-value">' + summary.entries.length + '</span></div>';
      html += '<ul class="stat-list">';
      summary.entries.forEach(function (e) {
        var prio = e.priority != null ? ' · P' + e.priority : '';
        html += '<li>' + esc(e.name) + prio + ': ' + e.eventCount + ' ev at ' + e.address + ' (0x' + hex(e.address) + ') · ' + e.length + ' B</li>';
      });
      html += '</ul>';
    }
    var text = result.text || '';
    html += '<div class="stat-row"><span class="stat-label">Generated text</span><span class="stat-value">' + text.length.toLocaleString() + ' chars · ' + (text ? text.split('\n').length : 0) + ' lines</span></div>';
    container.innerHTML = html;
  }

  function renderExportManifest(result) {
    var container = $('export-manifest');
    if (!container) return;
    if (!result || !result.ok) {
      container.innerHTML = '<span class="manifest-empty">No manifest.</span>';
      return;
    }
    var m = result.manifest || { data: [], variables: [], labels: [], notes: [] };
    var html = '';
    if (m.data && m.data.length) {
      html += '<div class="manifest-section"><h3>Data sections</h3><table class="manifest-table"><thead><tr><th>Section</th><th>Address range</th><th>Bytes</th></tr></thead><tbody>';
      m.data.forEach(function (d) {
        html += '<tr><td>' + esc(d.section) + '</td><td class="addr">0x' + hex(d.address) + '–0x' + hex(d.end) + '</td><td>' + d.length + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    if (m.variables && m.variables.length) {
      html += '<div class="manifest-section"><h3>Variables</h3><table class="manifest-table"><thead><tr><th>Name</th><th>Width</th><th>Purpose</th></tr></thead><tbody>';
      m.variables.forEach(function (v) {
        html += '<tr><td class="addr">' + esc(v.name) + '</td><td>' + esc(v.width) + '</td><td>' + esc(v.purpose) + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    if (m.labels && m.labels.length) {
      html += '<div class="manifest-section"><h3>Entry points</h3><table class="manifest-table"><thead><tr><th>Label</th><th>Purpose</th></tr></thead><tbody>';
      m.labels.forEach(function (l) {
        html += '<tr><td class="addr">' + esc(l.name) + '</td><td>' + esc(l.purpose) + '</td></tr>';
      });
      html += '</tbody></table></div>';
    }
    if (m.notes && m.notes.length) {
      html += '<div class="manifest-section"><h3>Notes</h3><ul class="manifest-list">';
      m.notes.forEach(function (n) { html += '<li>' + esc(n) + '</li>'; });
      html += '</ul></div>';
    }
    if (!html) html = '<span class="manifest-empty">No manifest data for this export.</span>';
    container.innerHTML = html;
  }

  function renderExportResult(result, kind) {
    var warningsEl = $('export-warnings');
    var stateEl = $('export-check-state');
    var titleEl = $('export-title');
    var summaryEl = $('export-summary');
    var textEl = $('export-text');
    var copyBtn = $('export-copy');
    var dlBs = $('export-download-bs');
    var dlRom = $('export-download-rom');
    var dlBin = $('export-download-bin');
    var sendMain = $('export-send-main');
    var warnings = result && result.ok && Array.isArray(result.warnings) ? result.warnings.slice() : [];
    if (!result || !result.ok) {
      var err = result && result.error ? result.error : 'Export failed.';
      titleEl.textContent = 'Export error';
      summaryEl.textContent = '';
      textEl.value = '; ' + err + '\n';
      copyBtn.disabled = true;
      dlBs.disabled = true;
      dlRom.hidden = true;
      dlBin.hidden = true;
      if (sendMain) sendMain.disabled = true;
      warningsEl.innerHTML = '<div class="warn-item err">' + esc(err) + '</div>';
      stateEl.textContent = 'Error';
      renderExportStats(null);
      renderExportManifest(null);
      return;
    }
    var summary = result.summary || {};
    titleEl.textContent = result.title || 'Generated output';
    var bits = [];
    if (summary.programBytes != null) bits.push(summary.programBytes + ' B program');
    if (summary.dataBytes != null) bits.push(summary.dataBytes + ' B packed data');
    if (summary.sfx) bits.push(summary.sfx);
    if (summary.sfxCount != null) bits.push(summary.sfxCount + ' SFX');
    if (summary.events != null) bits.push(summary.events + ' events');
    if (summary.patternCount != null) bits.push(summary.patternCount + ' patterns');
    if (summary.orderLength != null) bits.push(summary.orderLength + ' order entries');
    if (summary.rows != null) bits.push(summary.rows + ' rows');
    if (summary.stepMs != null) bits.push(summary.stepMs + ' ms / row');
    if (summary.totalDelayMs != null) bits.push(summary.totalDelayMs + ' ms total delay');
    summaryEl.textContent = bits.join(' · ') || 'Ready';
    textEl.value = result.text || '';
    copyBtn.disabled = !result.text;
    dlBs.disabled = !result.text;
    if (sendMain) sendMain.disabled = !result.text;
    dlRom.hidden = !result.romText;
    dlBin.hidden = !result.binary;
    dlRom.disabled = !result.romText;
    dlBin.disabled = !result.binary;
    if (warnings.length) {
      warningsEl.innerHTML = warnings.map(function (w) {
        return '<div class="warn-item">' + esc(w) + '</div>';
      }).join('');
      stateEl.textContent = warnings.length + (warnings.length === 1 ? ' warning' : ' warnings');
    } else {
      warningsEl.innerHTML = '<div class="warn-item ok">No warnings for this export.</div>';
      stateEl.textContent = 'OK';
    }
    renderExportStats(result);
    renderExportManifest(result);
  }

  function exportOptions() {
    return {
      patternId: ui.exportPatternId || currentPatternId,
      sfxId: ui.exportSfxId || currentSfxId,
    };
  }

  function runExport() {
    var myRequest = exportRequest;
    var kind = ui.exportKind;
    if (!EXPORT_KINDS[kind]) kind = 'song-standalone';
    if (!currentExport) {
      $('export-title').textContent = 'Generating…';
      $('export-summary').textContent = '';
    }
    Core.exportProject(project, kind, exportOptions()).then(function (result) {
      if (myRequest !== exportRequest) return;
      currentExport = result;
      renderExportResult(result, kind);
    }).catch(function (e) {
      if (myRequest !== exportRequest) return;
      currentExport = { ok: false, error: e && e.message ? e.message : String(e) };
      renderExportResult(currentExport, kind);
    });
  }

  function scheduleExport(delay) {
    exportRequest++;
    if (mode !== 'export') return;
    clearTimeout(exportTimer);
    var wait = delay == null ? 140 : delay;
    exportTimer = setTimeout(function () {
      exportTimer = null;
      if (mode === 'export') runExport();
    }, wait);
  }

  function downloadCurrentExport(kind) {
    if (!currentExport || !currentExport.ok) return;
    if (kind === 'bs') {
      downloadText(currentExport.filename || 'export.bs', currentExport.text || '', 'text/plain;charset=utf-8');
    } else if (kind === 'rom' && currentExport.romText) {
      downloadText(currentExport.romFilename || 'sound.bsrom', currentExport.romText, 'text/plain;charset=utf-8');
    } else if (kind === 'bin' && currentExport.binary) {
      downloadBytes(currentExport.binaryFilename || 'sound.bin', currentExport.binary, 'application/octet-stream');
    }
    showToast('Download started');
  }

  // ---------------------------------------------------------------------------
  // Main editor handoff
  // ---------------------------------------------------------------------------

  function openMainHandoff(payload, message) {
    if (!payload) return;
    try {
      saveNow();
      localStorage.setItem(MAIN_HANDOFF_KEY, JSON.stringify(payload));
      var win = window.open('../index.html?handoff=1', '_blank');
      showToast(win ? message : 'Handoff saved — open the main Bssembler page with ?handoff=1 to load it');
    } catch (e) {
      showToast('Could not prepare main editor handoff: ' + e.message, true);
    }
  }

  function sendExportToMain() {
    if (!currentExport || !currentExport.ok) {
      showToast('Generate a successful export first', true);
      return;
    }
    var handoff = Core.buildMainEditorExportHandoff(project, currentExport);
    if (!handoff.ok) {
      showToast(handoff.error, true);
      return;
    }
    openMainHandoff(handoff.payload, 'Opened export in main editor');
  }

  function attachProjectInMain() {
    var handoff = Core.buildMainEditorSoundProjectHandoff(project);
    if (!handoff.ok) {
      showToast(handoff.error, true);
      return;
    }
    openMainHandoff(handoff.payload, 'Attached sound project in main editor');
  }

  // ---------------------------------------------------------------------------
  // Event bindings
  // ---------------------------------------------------------------------------

  function bindEvents() {
    // topbar
    $('btn-undo').addEventListener('click', undo);
    $('btn-redo').addEventListener('click', redo);
    $('btn-new-project').addEventListener('click', function () {
      if (!window.confirm('Start a new empty project? The current project is already autosaved, and can also be downloaded with Save .json.')) return;
      stopPlayback();
      clearTimeout(autosaveTimer);
      project = Core.createProject();
      currentPatternId = project.patterns[0].id;
      currentSfxId = null;
      ui.currentPatternId = currentPatternId;
      ui.currentSfxId = null;
      ui.exportPatternId = currentPatternId;
      ui.exportSfxId = null;
      selectedCell = { row: 0, channel: 0 };
      clearHistory();
      renderAll();
      currentExport = null;
      scheduleSave();
      scheduleExport(0);
      showToast('New project');
    });
    $('btn-save-project').addEventListener('click', function () {
      var file = Core.slugify(project.title, 'sound-project') + '.bssound.json';
      downloadText(file, JSON.stringify(project, null, 2) + '\n', 'application/json;charset=utf-8');
      showToast('Saved ' + file);
    });
    $('btn-load-project').addEventListener('click', function () { $('file-project').click(); });
    $('file-project').addEventListener('change', function () {
      var input = $('file-project');
      var file = input.files && input.files[0];
      if (!file) return;
      file.text().then(function (text) { importProjectText(text); }).catch(function () {
        showToast('Could not read project file', true);
      }).then(function () { input.value = ''; });
    });
    $('btn-demo').addEventListener('click', function () {
      stopPlayback();
      checkpoint();
      project = Core.createDemoProject();
      currentPatternId = project.patterns[0].id;
      currentSfxId = project.sfx.length ? project.sfx[0].id : null;
      ui.currentPatternId = currentPatternId;
      ui.currentSfxId = currentSfxId;
      ui.exportPatternId = currentPatternId;
      ui.exportSfxId = currentSfxId;
      selectedCell = { row: 0, channel: 0 };
      renderAll();
      scheduleSave();
      scheduleExport(0);
      showToast('Loaded demo song — Ctrl+Z restores your previous project');
    });

    // mode tabs
    var tabs = document.querySelectorAll('.mode-tab');
    for (var ti = 0; ti < tabs.length; ti++) {
      tabs[ti].addEventListener('click', function () {
        var next = this.dataset.mode;
        if (next !== mode) {
          stopPlayback();
          setMode(next);
        }
      });
    }

    // transport
    $('btn-play').addEventListener('click', playCurrent);
    $('btn-panic').addEventListener('click', function () { stopPlayback(); });
    $('transport-loop').addEventListener('change', function () {
      checkpoint('loop');
      project.loop = this.checked;
      scheduleSave();
      scheduleExport();
    });
    $('volume').addEventListener('input', function () {
      var v = Number(this.value);
      if (!Number.isFinite(v)) v = 0.2;
      ui.volume = Math.min(1, Math.max(0, v));
      syncVolumeUi();
      saveUiPrefs();
    });

    // song fields
    $('song-title').addEventListener('input', function () {
      checkpoint('song-title');
      project.title = this.value.slice(0, 80);
      scheduleSave();
      scheduleExport();
    });
    $('song-title').addEventListener('change', function () {
      project.title = Core.cleanText(this.value, 'Untitled song', 80);
      this.value = project.title;
      renderSong();
      renderSfxList();
      scheduleSave();
      scheduleExport();
    });
    $('song-step-ms').addEventListener('change', function () {
      var v = Number(this.value);
      if (!Number.isFinite(v)) v = project.stepTicks * 10;
      v = Math.round(v / 10) * 10;
      v = Math.min(2550, Math.max(10, v));
      var ticks = v / 10;
      if (ticks === project.stepTicks) { this.value = String(v); return; }
      stopPlayback();
      checkpoint('step-ms');
      project.stepTicks = ticks;
      renderSong();
      scheduleSave();
      scheduleExport();
    });
    $('song-rows').addEventListener('change', function () {
      var nextRows = clampNumber(this.value, 4, 128, project.rowsPerPattern);
      if (nextRows === project.rowsPerPattern) { this.value = String(nextRows); return; }
      var lost = Core.countEventsBeyondRows(project, nextRows);
      if (lost > 0) {
        if (!window.confirm('Shrinking to ' + nextRows + ' rows will remove ' + lost + ' event' + (lost === 1 ? '' : 's') + ' below row ' + (nextRows - 1) + '. Continue? (Undo restores them.)')) {
          this.value = String(project.rowsPerPattern);
          return;
        }
      }
      stopPlayback();
      checkpoint('rows');
      project = Core.resizeProjectRows(project, nextRows);
      selectedCell.row = Math.min(selectedCell.row, project.rowsPerPattern - 1);
      renderAll();
      updateTransportPosition();
      scheduleSave();
      scheduleExport(0);
    });

    // entry controls
    $('entry-octave').addEventListener('change', function () {
      ui.entryOctave = clampNumber(this.value, 0, 8, 4);
      this.value = String(ui.entryOctave);
      saveUiPrefs();
      populateCellInspector();
    });
    $('entry-duration').addEventListener('change', function () {
      ui.entryDuration = clampNumber(this.value, 1, 255, 10);
      $('entry-duration-ms').textContent = '= ' + (ui.entryDuration * 10) + ' ms';
      this.value = String(ui.entryDuration);
      saveUiPrefs();
      populateCellInspector();
    });
    $('entry-wave').addEventListener('change', function () {
      ui.entryWave = this.value === 'default' ? null : clampNumber(this.value, 0, 4, 0);
      saveUiPrefs();
      populateCellInspector();
    });
    if ($('entry-patch')) $('entry-patch').addEventListener('change', function () {
      ui.entryPatch = this.value === 'default' ? null : clampNumber(this.value, 0, 255, 0);
      saveUiPrefs();
      populateCellInspector();
    });

    // tracker grid
    $('tracker-grid').addEventListener('click', function (e) {
      var cell = e.target.closest ? e.target.closest('.track-cell') : null;
      if (!cell) return;
      selectCell(Number(cell.dataset.row), Number(cell.dataset.channel), { scroll: false });
    });

    // cell inspector
    $('cell-apply').addEventListener('click', applyCellInspector);
    $('cell-clear').addEventListener('click', function () {
      if (selectedCell) clearCellAt(selectedCell.row, selectedCell.channel, false);
    });
    $('cell-inspector').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target && e.target.tagName !== 'BUTTON') {
        e.preventDefault();
        applyCellInspector();
      }
    });

    // pattern toolbar
    $('pattern-select').addEventListener('change', function () { selectPattern(this.value); });
    $('pattern-name').addEventListener('input', function () {
      var p = currentPattern();
      if (!p) return;
      checkpoint('pattern-name-' + p.id);
      p.name = this.value.slice(0, 40);
      scheduleSave();
      scheduleExport();
      // Keep the pattern dropdown/order labels in sync without rebuilding the focused input.
      var sel = $('pattern-select');
      var opt = sel.querySelector('option[value="' + CSS.escape(p.id) + '"]');
      if (opt) opt.textContent = p.name + ' (' + p.rows.length + ')';
      var orderOpts = document.querySelectorAll('.order-item select[data-order-field="pattern"] option[value="' + CSS.escape(p.id) + '"]');
      for (var i = 0; i < orderOpts.length; i++) orderOpts[i].textContent = p.name + ' (' + p.rows.length + ')';
    });
    $('pattern-name').addEventListener('change', function () {
      var p = currentPattern();
      if (!p) return;
      p.name = Core.cleanText(this.value, 'Pattern', 40);
      this.value = p.name;
      renderPatternToolbar();
      renderOrder();
      scheduleSave();
      scheduleExport();
    });
    $('pattern-new').addEventListener('click', addPattern);
    $('pattern-dup').addEventListener('click', duplicatePattern);
    $('pattern-del').addEventListener('click', deletePattern);
    $('pattern-clear').addEventListener('click', clearPattern);

    // channel settings (both tracker and sfx channel map)
    var channelContainers = [$('channel-settings'), $('sfx-channel-map')];
    channelContainers.forEach(function (container) {
      if (!container) return;
      container.addEventListener('change', function (e) {
        var sel = e.target.closest ? e.target.closest('select[data-channel]') : null;
        if (!sel) return;
        var ch = clampNumber(sel.dataset.channel, 0, 4, 0);
        var field = sel.dataset.field;
        checkpoint('channel-' + ch + '-' + field);
        if (field === 'wave') {
          project.channelWaves[ch] = clampNumber(sel.value, 0, 4, ch);
          renderChannelSettings();
          renderTrackerGrid();
          renderExportSettings();
        } else if (field === 'patch') {
          project.channelPatches[ch] = clampNumber(sel.value, 0, project.patches.length, 0);
          renderChannelSettings();
          renderSfxEditor();
          renderExportSettings();
        } else if (field === 'role') {
          project.channelRoles[ch] = Core.ROLES.indexOf(sel.value) !== -1 ? sel.value : 'music';
          renderChannelSettings();
          renderTrackerGrid();
          if (mode === 'sfx') renderSfxEditor();
          renderExportSettings();
        }
        scheduleSave();
        scheduleExport();
      });
    });

    // order
    $('order-add').addEventListener('click', function () {
      var pid = $('order-add-select').value;
      if (!Core.findPattern(project, pid)) return;
      stopPlayback();
      checkpoint();
      project.order.push(pid);
      renderOrder();
      renderSong();
      updateTransportPosition();
      scheduleSave();
      scheduleExport();
    });
    $('order-list').addEventListener('change', function (e) {
      var sel = e.target.closest ? e.target.closest('select[data-order-field="pattern"]') : null;
      if (!sel) return;
      var idx = Number(sel.dataset.index);
      if (!project.order[idx] || !Core.findPattern(project, sel.value)) return;
      stopPlayback();
      checkpoint();
      project.order[idx] = sel.value;
      renderOrder();
      updateTransportPosition();
      scheduleSave();
      scheduleExport();
    });
    $('order-list').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button[data-order-action]') : null;
      if (!btn) return;
      var idx = Number(btn.dataset.index);
      var action = btn.dataset.orderAction;
      if (idx < 0 || idx >= project.order.length) return;
      stopPlayback();
      checkpoint();
      if (action === 'up' && idx > 0) {
        var tmp = project.order[idx - 1];
        project.order[idx - 1] = project.order[idx];
        project.order[idx] = tmp;
      } else if (action === 'down' && idx < project.order.length - 1) {
        var tmp2 = project.order[idx + 1];
        project.order[idx + 1] = project.order[idx];
        project.order[idx] = tmp2;
      } else if (action === 'remove' && project.order.length > 1) {
        project.order.splice(idx, 1);
      } else {
        return;
      }
      renderOrder();
      updateTransportPosition();
      scheduleSave();
      scheduleExport();
    });

    // waveform audition
    $('wave-audition').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button[data-audition-wave]') : null;
      if (!btn) return;
      try {
        engine.auditionWave(Number(btn.dataset.auditionWave));
      } catch (err) {
        showToast(err && err.message ? err.message : 'Audio is not available', true);
      }
    });

    // SFX list and actions
    $('sfx-list').addEventListener('click', function (e) {
      var item = e.target.closest ? e.target.closest('.sfx-item') : null;
      if (!item) return;
      selectSfx(item.dataset.sfxId);
    });
    $('sfx-add').addEventListener('click', addSfx);
    $('sfx-add-empty').addEventListener('click', addSfx);
    $('sfx-dup').addEventListener('click', duplicateSfx);
    $('sfx-del').addEventListener('click', deleteSfx);
    $('sfx-play').addEventListener('click', function () {
      var sfx = currentSfx();
      if (sfx) playSfx(sfx);
    });
    $('sfx-add-event').addEventListener('click', addSfxEvent);
    $('sfx-name').addEventListener('input', function () {
      var sfx = currentSfx();
      if (!sfx) return;
      checkpoint('sfx-name-' + sfx.id);
      sfx.name = this.value.slice(0, 40);
      renderSfxList();
      updateTransportContext();
      if (!playback) updateTransportPosition();
      scheduleSave();
      scheduleExport();
    });
    $('sfx-name').addEventListener('change', function () {
      var sfx = currentSfx();
      if (!sfx) return;
      sfx.name = Core.cleanText(this.value, 'SFX', 40);
      this.value = sfx.name;
      renderSfxList();
      updateTransportContext();
      updateTransportPosition();
      scheduleSave();
      scheduleExport();
    });
    $('sfx-description').addEventListener('input', function () {
      var sfx = currentSfx();
      if (!sfx) return;
      checkpoint('sfx-desc-' + sfx.id);
      sfx.description = this.value.slice(0, 160);
      scheduleSave();
      scheduleExport();
    });
    $('sfx-description').addEventListener('change', function () {
      var sfx = currentSfx();
      if (!sfx) return;
      sfx.description = Core.cleanText(this.value, '', 160);
      this.value = sfx.description;
      scheduleSave();
      scheduleExport();
    });
    if ($('sfx-priority')) {
      $('sfx-priority').addEventListener('change', function () {
        var sfx = currentSfx();
        if (!sfx) return;
        var n = clampNumber(this.value, 0, 255, Core.DEFAULT_PRIORITY);
        checkpoint('sfx-priority-' + sfx.id);
        sfx.priority = n;
        this.value = String(n);
        renderSfxList();
        scheduleSave();
        scheduleExport();
      });
    }
    $('sfx-events-body').addEventListener('change', function (e) {
      var fieldEl = e.target.closest ? e.target.closest('[data-field][data-index]') : null;
      if (!fieldEl) return;
      handleSfxFieldChange(fieldEl);
    });
    $('sfx-events-body').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button[data-action]') : null;
      if (!btn) return;
      var sfx = currentSfx();
      if (!sfx) return;
      var idx = Number(btn.dataset.index);
      if (btn.dataset.action === 'audition') playSfxEvent(sfx, idx);
      else if (btn.dataset.action === 'delete') deleteSfxEvent(idx);
    });

    // shared sound presets
    if ($('patch-add')) $('patch-add').addEventListener('click', function () {
      stopPlayback();
      checkpoint('patch-add');
      project.patches.push(Core.newPatch(project));
      renderAll();
      scheduleSave();
      scheduleExport(0);
    });
    if ($('patch-list')) $('patch-list').addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('button[data-patch-remove]') : null;
      if (!btn) return;
      removePatchAt(Number(btn.dataset.patchRemove));
    });
    if ($('patch-list')) $('patch-list').addEventListener('change', function (e) {
      var el = e.target.closest ? e.target.closest('[data-patch-field][data-patch-index]') : null;
      if (!el) return;
      handlePatchFieldChange(el);
    });

    // project shortcuts
    $('btn-export-shortcut').addEventListener('click', function () {
      setMode('export');
    });

    // export controls
    $('export-kind').addEventListener('change', function () {
      ui.exportKind = EXPORT_KINDS[this.value] ? this.value : 'song-standalone';
      saveUiPrefs();
      renderExportSettings();
      scheduleExport(0);
    });
    $('export-pattern').addEventListener('change', function () {
      ui.exportPatternId = this.value;
      saveUiPrefs();
      scheduleExport(0);
    });
    $('export-sfx').addEventListener('change', function () {
      ui.exportSfxId = this.value;
      saveUiPrefs();
      scheduleExport(0);
    });
    ['export-base', 'export-bank', 'export-rom-offset'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        var kind = ui.exportKind;
        var sfxKind = kind === 'sfx-data' || kind === 'sfx-scheduler';
        if (!sfxKind && kind !== 'song-player' && kind !== 'song-data') return;
        var baseId = 'export-base';
        checkpoint('export-' + id);
        if (id === 'export-base') {
          var b = clampNumber(this.value, 0, 65535, sfxKind ? project.export.sfxBase : project.export.songBase);
          if (sfxKind) project.export.sfxBase = b; else project.export.songBase = b;
        } else if (id === 'export-bank') {
          var bank = clampNumber(this.value, 0, 255, sfxKind ? project.export.sfxBank : project.export.songBank);
          if (sfxKind) project.export.sfxBank = bank; else project.export.songBank = bank;
        } else {
          var off = clampNumber(this.value, 0, 65535, sfxKind ? project.export.sfxRomOffset : project.export.songRomOffset);
          if (sfxKind) project.export.sfxRomOffset = off; else project.export.songRomOffset = off;
        }
        updateExportInputsFromProject(kind);
        renderExportSettings();
        scheduleSave();
        scheduleExport(0);
      });
    });
    $('export-copy').addEventListener('click', function () {
      if (currentExport && currentExport.ok) copyText(currentExport.text || '', this);
    });
    $('export-download-bs').addEventListener('click', function () { downloadCurrentExport('bs'); });
    $('export-download-rom').addEventListener('click', function () { downloadCurrentExport('rom'); });
    $('export-download-bin').addEventListener('click', function () { downloadCurrentExport('bin'); });
    if ($('export-send-main')) $('export-send-main').addEventListener('click', sendExportToMain);
    if ($('btn-attach-main')) $('btn-attach-main').addEventListener('click', attachProjectInMain);

    // global keyboard
    document.addEventListener('keydown', handleGlobalKeydown);
    window.addEventListener('beforeunload', function () {
      if (autosaveTimer) saveNow();
    });
  }

  function handleGlobalKeydown(e) {
    var target = e.target;
    var typing = isTypingTarget(target);
    var mod = e.ctrlKey || e.metaKey;

    if (mod && !typing && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (mod && !typing && (e.key === 'y' || e.key === 'Y')) {
      e.preventDefault();
      redo();
      return;
    }
    if (e.key === 'Escape' && playback) {
      stopPlayback();
      return;
    }
    var onTrackCell = !!(target.closest && target.closest('.track-cell'));
    if (e.code === 'Space' && !typing && (onTrackCell || !(target.closest && target.closest('button, a')))) {
      e.preventDefault();
      playCurrent();
      return;
    }
    if (mode !== 'tracker' || typing) return;

    var active = document.activeElement;
    var inGrid = active && (active.id === 'tracker-grid' || (active.closest && active.closest('#tracker-grid')));
    var onBody = !active || active === document.body || active === document.documentElement;
    if (!onBody && !inGrid) return;
    if (!selectedCell) return;

    var p = currentPattern();
    if (!p) return;

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectCell(selectedCell.row - 1, selectedCell.channel, { scroll: true });
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'Enter') {
      e.preventDefault();
      selectCell(selectedCell.row + 1, selectedCell.channel, { scroll: true });
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      selectCell(selectedCell.row, selectedCell.channel - 1, { scroll: true });
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      selectCell(selectedCell.row, selectedCell.channel + 1, { scroll: true });
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      selectCell(0, selectedCell.channel, { scroll: true });
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      selectCell(p.rows.length - 1, selectedCell.channel, { scroll: true });
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      clearCellAt(selectedCell.row, selectedCell.channel, true);
      return;
    }
    if (mod || e.altKey) return;
    if (/^[0-8]$/.test(e.key)) {
      e.preventDefault();
      ui.entryOctave = Number(e.key);
      syncEntryControls();
      saveUiPrefs();
      populateCellInspector();
      return;
    }
    var lower = e.key.length === 1 ? e.key.toLowerCase() : '';
    if (Object.prototype.hasOwnProperty.call(NOTE_KEYS, lower)) {
      e.preventDefault();
      var note = NOTE_KEYS[lower];
      setCellAt(selectedCell.row, selectedCell.channel, Core.makeCell(note, ui.entryOctave, ui.entryDuration, ui.entryWave, ui.entryPatch), true);
    }
  }

  // ---------------------------------------------------------------------------
  // Animation loop and init
  // ---------------------------------------------------------------------------

  function uiTick(ts) {
    if (ts - lastMonitorUpdate > 45) {
      lastMonitorUpdate = ts;
      updateVoiceMonitors(engine.ctx ? engine.ctx.currentTime : 0);
    }
    var now = engine.ctx ? engine.ctx.currentTime : 0;
    if (playback && playback.mode === 'tracker') updateTrackerPlayhead(now);
    else if (playback && playback.mode === 'sfx') updateSfxPlayhead(now);
    requestAnimationFrame(uiTick);
  }

  function init() {
    loadUiPrefs();
    mode = ui.mode;
    project = loadStoredProject();
    currentPatternId = ui.currentPatternId;
    currentSfxId = ui.currentSfxId;
    validateSelections();
    initStaticSelects();
    syncVolumeUi();
    buildVoiceMonitors();
    initWaveAudition();
    bindEvents();
    renderAll();
    updateUndoButtons();
    setAutosavePill('Saved in browser', '');
    // Expose read-only diagnostics for testing and troubleshooting.
    window.BssSoundStudio = {
      getProject: function () { return Core.clone(project); },
      getState: function () {
        return {
          mode: mode,
          currentPatternId: currentPatternId,
          currentSfxId: currentSfxId,
          selectedCell: selectedCell ? { row: selectedCell.row, channel: selectedCell.channel } : null,
          playback: playback ? { mode: playback.mode, row: playback.row, orderPos: playback.orderPos } : null,
          exportKind: ui.exportKind,
          exportOk: currentExport ? !!currentExport.ok : null,
          undoDepth: undoStack.length,
          redoDepth: redoStack.length,
        };
      },
    };
    if (mode === 'export') scheduleExport(0);
    requestAnimationFrame(uiTick);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
