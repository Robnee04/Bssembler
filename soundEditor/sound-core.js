/* Bssembler Sound Studio core: project model, packing, and Bscript export.
 * Works as a classic browser script (window.BssSoundCore) and as a Node
 * CommonJS module for headless tests.
 */
(function (root) {
  'use strict';

  var FORMAT = 'bssound';
  var VERSION = 1;
  var SOUND_CHANNELS = 5;
  var SOUND_WAVES = ['square', 'sawtooth', 'triangle', 'noise', 'sine'];
  var WAVE_LABELS = ['Square', 'Sawtooth', 'Triangle', 'Noise', 'Sine'];
  var WAVE_SHORT = ['SQR', 'SAW', 'TRI', 'NOI', 'SIN'];
  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var ROLE_LABELS = { music: 'Music', sfx: 'SFX', reserved: 'Reserved' };
  var ROLES = ['music', 'sfx', 'reserved'];
  var MS_PER_TICK = 10;
  var MAX_TICKS = 255;
  var MAX_ROWS = 128;
  var DEFAULT_ROWS = 16;
  var DEFAULT_STEP_TICKS = 12;
  var DEFAULT_BASE = 3200;
  var DEFAULT_PRIORITY = 128;
  var SCHEDULER_VOICES = 4;
  var SCHEDULER_STATE_BYTES = 10; // 5 channel timers + 5 channel owners

  var CHANNEL_COLORS = ['#ffb86b', '#5da5ff', '#c792ea', '#ff6b9d', '#4fd6be'];

  // Must stay in sync with the ARGs table in ../src/ide/sketch.js (order defines opcodes).
  var ARGS = {
    'EXT': 0, 'SET': 2, 'CLR': 0, 'CPY': 2, 'ADD': 3, 'MLT': 3, 'INC': 1, 'JMP': 1,
    'BMP': -3, 'CLB': 0, 'OUT': 1, 'INP': 1, 'DLY': 1, 'IPT': 6, 'STR': 0, 'GET': 0,
    'SUB': 3, 'PUT': 3, 'RET': 3, 'EQL': 3, 'LFT': 4, 'LTH': 3, 'GTH': 3, 'DEC': 1,
    'BTN': 2, 'RND': 3, 'BSL': 2, 'BSR': 2, 'EXE': 0, 'PNT': 2, 'TEX': 6, 'TXT': 3,
    'DLT': 1, 'SYN': 0, 'COL': 1, 'RGB': 3, 'PSH': 1, 'POP': 0, 'NEQ': 3, 'SIN': 2,
    'COS': 2, 'MPOS': 2, 'MBTN': 2, 'SND': 4, 'SET16': 3, 'CLR16': 1, 'CPY16': 2,
    'INC16': 1, 'DEC16': 1, 'ADD16': 3, 'SUB16': 3, 'MLT16': 3, 'BSL16': 2, 'BSR16': 2,
    'EQL16': 3, 'NEQ16': 3, 'LTH16': 3, 'GTH16': 3, 'INP16': 1, 'OUT16': 1,
    'IPT16': 3, 'PUT16': 2, 'RET16': 2, 'TEX16': 5, 'TXT16': 4, 'PXL': 5, 'XPT16': 3,
    'GPBTN': 3, 'GPJOY': 3, 'POLY': 3, 'POLYAT': 5, 'SNDC': 4, 'WAVE': 2, 'AND': 3,
    'OR': 3, 'XOR': 3, 'NOT': 2, 'DIV': 3, 'MOD': 3, 'AND16': 3, 'OR16': 3, 'XOR16': 3,
    'NOT16': 2, 'DIV16': 3, 'MOD16': 3, 'RND16': 3, 'SIN16': 2, 'COS16': 2,
    'TIME16': 1, 'FRAME16': 1, 'OCLK': 1, 'FPS16': 1, 'RAMH16': 1, 'FONT': 1, 'ROMB': 1,
    'MESHDEF': 5, 'SCENE': 6, 'MESH': 8, 'MSHOW': 0, 'RECT': 4, 'TXCOL': 7,
    'HALT': 0, 'TEXPOLY': 4, 'TEXMESHDEF': 8, 'BILLB': 5, 'FOG': 5,
    'PATCH': 2, 'PTAB': 1,
    'COLDEF': 5, 'COLFLOOR': 9, 'COLCEIL': 9, 'COLWALL': 10,
    'SMPTAB': 2, 'SMP': 3, 'SMPSTOP': 1,
  };
  var CMDS = Object.keys(ARGS);

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------

  function clamp(n, min, max) {
    n = Number(n);
    if (!Number.isFinite(n)) n = min;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function asInt(value, fallback, min, max) {
    var n = Number(value);
    if (!Number.isFinite(n)) n = fallback;
    n = Math.round(n);
    if (min != null && n < min) n = min;
    if (max != null && n > max) n = max;
    return n;
  }

  function cleanText(value, fallback, maxLen) {
    if (value == null) return fallback;
    var s = String(value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return fallback;
    if (maxLen && s.length > maxLen) s = s.slice(0, maxLen).trim();
    return s || fallback;
  }

  function cleanComment(value) {
    return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').replace(/;/g, ',').trim();
  }

  function cleanId(value) {
    if (value == null) return '';
    var s = String(value).trim();
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(s)) return '';
    return s;
  }

  function uniqueId(base, used) {
    var id = base;
    var n = 2;
    while (used[id]) {
      id = base + '_' + n;
      n++;
    }
    used[id] = true;
    return id;
  }

  function nextId(prefix, used) {
    var n = 1;
    while (used[prefix + n]) n++;
    var id = prefix + n;
    used[id] = true;
    return id;
  }

  function clampBase(v, fallback) {
    return asInt(v, fallback == null ? DEFAULT_BASE : fallback, 0, 65535);
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function hex(n, width) {
    var s = (Math.round(Number(n)) || 0).toString(16).toUpperCase();
    while (s.length < (width || 4)) s = '0' + s;
    return s;
  }

  function pad(n, width) {
    var s = String(n);
    while (s.length < width) s = '0' + s;
    return s;
  }

  function slugify(text, fallback) {
    var s = String(text == null ? '' : text).toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return s || (fallback || 'sound-project');
  }

  function bytesToBase64(bytes) {
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + chunk)));
    }
    if (typeof btoa === 'function') return btoa(bin);
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    throw new Error('No base64 encoder available');
  }

  // ---------------------------------------------------------------------------
  // Data model
  // ---------------------------------------------------------------------------

  function normalizePatchValue(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    var n = Number(raw);
    return Number.isFinite(n) ? clamp(n, 0, 255) : null;
  }

  function normalizeCell(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var note = Number(raw.note);
    if (!Number.isFinite(note)) return null;
    var wave = null;
    if (raw.wave !== null && raw.wave !== undefined && raw.wave !== '') {
      var w = Number(raw.wave);
      if (Number.isFinite(w)) wave = clamp(w, 0, 4);
    }
    return {
      note: asInt(note, 0, 0, 11),
      octave: asInt(raw.octave, 4, 0, 8),
      duration: asInt(raw.duration, 10, 1, MAX_TICKS),
      wave: wave,
      patch: normalizePatchValue(raw.patch),
    };
  }

  function makeCell(note, octave, duration, wave, patch) {
    return normalizeCell({
      note: note, octave: octave, duration: duration,
      wave: wave === undefined ? null : wave,
      patch: patch === undefined ? null : patch,
    });
  }

  function normalizePatch(raw, index, usedIds) {
    var baseId = cleanId(raw && raw.id) || ('patch' + (index + 1));
    var id = uniqueId(baseId, usedIds);
    var name = cleanText(raw && raw.name, 'Preset ' + (index + 1), 40);
    var wave = null;
    if (raw && raw.wave !== null && raw.wave !== undefined && raw.wave !== '') {
      var w = Number(raw.wave);
      if (Number.isFinite(w)) wave = clamp(w, 0, 4);
    }
    return {
      id: id,
      name: name,
      wave: wave,
      attack: asInt(raw && raw.attack, 0, 0, 255),
      decay: asInt(raw && raw.decay, 0, 0, 255),
      sustain: asInt(raw && raw.sustain, 255, 0, 255),
      release: asInt(raw && raw.release, 0, 0, 255),
      volume: asInt(raw && raw.volume, 255, 0, 255),
      pulseWidth: asInt(raw && raw.pulseWidth, 128, 1, 254),
    };
  }

  function createPatch(overrides) {
    var src = overrides || {};
    return normalizePatch({
      id: src.id, name: src.name, wave: src.wave,
      attack: src.attack, decay: src.decay, sustain: src.sustain,
      release: src.release, volume: src.volume, pulseWidth: src.pulseWidth,
    }, 0, {});
  }

  function emptyRow() {
    return [null, null, null, null, null];
  }

  function createPattern(id, name, rows) {
    var out = [];
    for (var r = 0; r < rows; r++) out.push(emptyRow());
    return { id: id, name: name, rows: out };
  }

  function normalizePattern(raw, index, rowsPerPattern, usedIds) {
    var baseId = cleanId(raw && raw.id) || ('p' + (index + 1));
    var id = uniqueId(baseId, usedIds);
    var name = cleanText(raw && raw.name, 'Pattern ' + (index + 1), 40);
    var srcRows = raw && Array.isArray(raw.rows) ? raw.rows : [];
    var rows = [];
    for (var r = 0; r < rowsPerPattern; r++) {
      var outRow = [];
      var srcRow = Array.isArray(srcRows[r]) ? srcRows[r] : [];
      for (var c = 0; c < SOUND_CHANNELS; c++) {
        var cell = normalizeCell(srcRow[c]);
        outRow.push(cell);
      }
      rows.push(outRow);
    }
    return { id: id, name: name, rows: rows };
  }

  function normalizeSfxEvent(raw, channelWaves) {
    if (!raw || typeof raw !== 'object') return null;
    var channel = asInt(raw.channel, 0, 0, 4);
    var wave = null;
    if (raw.wave !== null && raw.wave !== undefined && raw.wave !== '') {
      var w = Number(raw.wave);
      if (Number.isFinite(w)) wave = clamp(w, 0, 4);
    }
    return {
      delay: asInt(raw.delay, 0, 0, MAX_TICKS),
      channel: channel,
      note: asInt(raw.note, 9, 0, 11),
      octave: asInt(raw.octave, 4, 0, 8),
      duration: asInt(raw.duration, 10, 1, MAX_TICKS),
      wave: wave,
      patch: normalizePatchValue(raw.patch),
    };
  }

  function normalizeSfx(raw, index, usedIds, channelWaves) {
    var baseId = cleanId(raw && raw.id) || ('s' + (index + 1));
    var id = uniqueId(baseId, usedIds);
    var name = cleanText(raw && raw.name, 'SFX ' + (index + 1), 40);
    var desc = cleanText(raw && raw.description, '', 160);
    var priority = asInt(raw && raw.priority, DEFAULT_PRIORITY, 0, 255);
    var srcEvents = raw && Array.isArray(raw.events) ? raw.events : [];
    var events = [];
    for (var i = 0; i < srcEvents.length && i < 512; i++) {
      var ev = normalizeSfxEvent(srcEvents[i], channelWaves);
      if (ev) events.push(ev);
    }
    return { id: id, name: name, description: desc, priority: priority, events: events };
  }

  function normalizeProject(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var rowsPerPattern = asInt(src.rowsPerPattern, DEFAULT_ROWS, 1, MAX_ROWS);
    var stepTicks = asInt(src.stepTicks, DEFAULT_STEP_TICKS, 1, MAX_TICKS);
    var title = cleanText(src.title, 'Untitled song', 80);

    var wavesSrc = Array.isArray(src.channelWaves) ? src.channelWaves : [];
    var channelWaves = [];
    for (var c = 0; c < SOUND_CHANNELS; c++) {
      channelWaves.push(asInt(wavesSrc[c], c, 0, 4));
    }

    var rolesSrc = Array.isArray(src.channelRoles) ? src.channelRoles : [];
    var channelRoles = [];
    for (var cr = 0; cr < SOUND_CHANNELS; cr++) {
      var role = String(rolesSrc[cr] || 'music').toLowerCase();
      if (ROLES.indexOf(role) === -1) role = 'music';
      channelRoles.push(role);
    }

    var srcPatches = Array.isArray(src.patches) ? src.patches : [];
    if (srcPatches.length > 255) srcPatches = srcPatches.slice(0, 255);
    var patchIds = {};
    var patches = [];
    for (var pt = 0; pt < srcPatches.length; pt++) {
      patches.push(normalizePatch(srcPatches[pt], pt, patchIds));
    }
    var channelPatchesSrc = Array.isArray(src.channelPatches) ? src.channelPatches : [];
    var channelPatches = [];
    for (var cp = 0; cp < SOUND_CHANNELS; cp++) {
      var cpVal = asInt(channelPatchesSrc[cp], 0, 0, 255);
      if (cpVal > patches.length) cpVal = 0;
      channelPatches.push(cpVal);
    }

    var srcPatterns = Array.isArray(src.patterns) && src.patterns.length ? src.patterns : [];
    if (!srcPatterns.length) {
      srcPatterns = [{ id: 'p1', name: 'Pattern A', rows: [] }];
    }
    if (srcPatterns.length > 255) srcPatterns = srcPatterns.slice(0, 255);
    var patternIds = {};
    var patterns = [];
    for (var p = 0; p < srcPatterns.length; p++) {
      patterns.push(normalizePattern(srcPatterns[p], p, rowsPerPattern, patternIds));
    }
    var patternSet = {};
    for (var pi = 0; pi < patterns.length; pi++) patternSet[patterns[pi].id] = patterns[pi];

    var srcOrder = Array.isArray(src.order) ? src.order : [];
    var order = [];
    for (var oi = 0; oi < srcOrder.length && order.length < 255; oi++) {
      var ref = srcOrder[oi];
      var pid = '';
      if (typeof ref === 'string') pid = ref;
      else if (Number.isInteger(ref) && patterns[ref]) pid = patterns[ref].id;
      if (pid && patternSet[pid]) order.push(pid);
    }
    if (!order.length) order.push(patterns[0].id);

    var srcSfx = Array.isArray(src.sfx) ? src.sfx : [];
    if (srcSfx.length > 255) srcSfx = srcSfx.slice(0, 255);
    var sfxIds = {};
    var sfx = [];
    for (var s = 0; s < srcSfx.length; s++) {
      sfx.push(normalizeSfx(srcSfx[s], s, sfxIds, channelWaves));
    }

    if (!patches.length) {
      for (var pc = 0; pc < SOUND_CHANNELS; pc++) channelPatches[pc] = 0;
      patterns.forEach(function (pat) {
        pat.rows.forEach(function (row) {
          row.forEach(function (cell) { if (cell) cell.patch = null; });
        });
      });
      sfx.forEach(function (s) {
        s.events.forEach(function (ev) { ev.patch = null; });
      });
    } else {
      function cleanPatchRef(value) {
        if (value === null || value === undefined) return null;
        return value > patches.length ? 0 : value;
      }
      patterns.forEach(function (pat) {
        pat.rows.forEach(function (row) {
          row.forEach(function (cell) { if (cell) cell.patch = cleanPatchRef(cell.patch); });
        });
      });
      sfx.forEach(function (s) {
        s.events.forEach(function (ev) { ev.patch = cleanPatchRef(ev.patch); });
      });
    }

    var expSrc = src.export && typeof src.export === 'object' ? src.export : {};
    var exp = {
      songBase: clampBase(expSrc.songBase, DEFAULT_BASE),
      songBank: asInt(expSrc.songBank, 0, 0, 255),
      songRomOffset: asInt(expSrc.songRomOffset, 0, 0, 65535),
      sfxBase: clampBase(expSrc.sfxBase, DEFAULT_BASE),
      sfxBank: asInt(expSrc.sfxBank, 0, 0, 255),
      sfxRomOffset: asInt(expSrc.sfxRomOffset, 0, 0, 65535),
    };

    return {
      format: FORMAT,
      version: VERSION,
      title: title,
      stepTicks: stepTicks,
      rowsPerPattern: rowsPerPattern,
      loop: src.loop !== false,
      channelWaves: channelWaves,
      channelRoles: channelRoles,
      patches: patches,
      channelPatches: channelPatches,
      patterns: patterns,
      order: order,
      sfx: sfx,
      export: exp,
    };
  }

  function createProject() {
    return normalizeProject({
      title: 'Untitled song',
      stepTicks: DEFAULT_STEP_TICKS,
      rowsPerPattern: DEFAULT_ROWS,
      loop: true,
      channelWaves: [0, 1, 2, 3, 4],
      channelRoles: ['music', 'music', 'music', 'music', 'music'],
      patches: [],
      channelPatches: [0, 0, 0, 0, 0],
      patterns: [{ id: 'p1', name: 'Pattern A' }],
      order: ['p1'],
      sfx: [],
      export: {},
    });
  }

  function buildDemoPatternA() {
    var rows = [];
    for (var r = 0; r < DEFAULT_ROWS; r++) rows.push(emptyRow());
    // ch0 triangle bass: C2 / C2 / G2 / G2 (ringing per beat)
    rows[0][0] = makeCell(0, 2, 18);
    rows[4][0] = makeCell(0, 2, 18);
    rows[8][0] = makeCell(7, 2, 18);
    rows[12][0] = makeCell(7, 2, 18);
    // ch1 square arpeggio, every 2 rows
    var arpA = [[0, 4, 10], [4, 4, 10], [7, 4, 10], [0, 5, 10], [7, 4, 10], [4, 4, 10], [0, 4, 10], [4, 4, 10]];
    for (var a = 0; a < arpA.length; a++) {
      rows[a * 2][1] = makeCell(arpA[a][0], arpA[a][1], arpA[a][2]);
    }
    // ch2 sine lead
    rows[0][2] = makeCell(4, 5, 30);
    rows[4][2] = makeCell(2, 5, 30);
    rows[8][2] = makeCell(0, 5, 30);
    rows[12][2] = makeCell(7, 4, 30);
    // ch3 noise drums
    rows[0][3] = makeCell(9, 3, 7);
    rows[2][3] = makeCell(0, 8, 2);
    rows[4][3] = makeCell(4, 5, 5);
    rows[6][3] = makeCell(0, 8, 2);
    rows[8][3] = makeCell(9, 3, 7);
    rows[10][3] = makeCell(0, 8, 2);
    rows[12][3] = makeCell(4, 5, 5);
    rows[14][3] = makeCell(0, 8, 2);
    // ch4 saw pad
    rows[0][4] = makeCell(0, 3, 30);
    rows[8][4] = makeCell(7, 3, 30);
    return { id: 'p1', name: 'Verse', rows: rows };
  }

  function buildDemoPatternB() {
    var rows = [];
    for (var r = 0; r < DEFAULT_ROWS; r++) rows.push(emptyRow());
    // F / C bass movement
    rows[0][0] = makeCell(5, 2, 18);
    rows[4][0] = makeCell(5, 2, 18);
    rows[8][0] = makeCell(0, 3, 18);
    rows[12][0] = makeCell(0, 3, 18);
    // F major arpeggio
    var arpB = [[5, 4, 10], [9, 4, 10], [0, 5, 10], [5, 5, 10], [0, 5, 10], [9, 4, 10], [5, 4, 10], [9, 4, 10]];
    for (var a = 0; a < arpB.length; a++) {
      rows[a * 2][1] = makeCell(arpB[a][0], arpB[a][1], arpB[a][2]);
    }
    // lead variation
    rows[0][2] = makeCell(9, 4, 30);
    rows[4][2] = makeCell(0, 5, 30);
    rows[8][2] = makeCell(5, 5, 30);
    rows[12][2] = makeCell(4, 5, 30);
    // drums same groove, last bar variation
    rows[0][3] = makeCell(9, 3, 7);
    rows[2][3] = makeCell(0, 8, 2);
    rows[4][3] = makeCell(4, 5, 5);
    rows[6][3] = makeCell(0, 8, 2);
    rows[8][3] = makeCell(9, 3, 7);
    rows[10][3] = makeCell(0, 8, 2);
    rows[12][3] = makeCell(4, 5, 5);
    rows[14][3] = makeCell(0, 8, 2);
    // pad shift
    rows[0][4] = makeCell(5, 3, 30);
    rows[8][4] = makeCell(0, 4, 30);
    return { id: 'p2', name: 'Lift', rows: rows };
  }

  function createDemoProject() {
    return normalizeProject({
      title: 'Neon Drive',
      stepTicks: 12,
      rowsPerPattern: DEFAULT_ROWS,
      loop: true,
      channelWaves: [2, 0, 4, 3, 1],
      channelRoles: ['music', 'music', 'music', 'music', 'music'],
      patterns: [buildDemoPatternA(), buildDemoPatternB()],
      order: ['p1', 'p2', 'p1', 'p2'],
      sfx: [
        {
          id: 'pickup', name: 'Pickup', description: 'Quick rising square arpeggio.', priority: 40,
          events: [
            { delay: 0, channel: 1, note: 0, octave: 5, duration: 4, wave: 0 },
            { delay: 2, channel: 1, note: 4, octave: 5, duration: 4, wave: 0 },
            { delay: 4, channel: 1, note: 7, octave: 5, duration: 8, wave: 0 },
          ],
        },
        {
          id: 'laser', name: 'Laser', description: 'Short saw falling zap.', priority: 90,
          events: [
            { delay: 0, channel: 4, note: 9, octave: 5, duration: 12, wave: 1 },
            { delay: 2, channel: 4, note: 4, octave: 5, duration: 10, wave: 1 },
          ],
        },
        {
          id: 'impact', name: 'Impact', description: 'Noise burst layered with a low triangle thud.', priority: 160,
          events: [
            { delay: 0, channel: 3, note: 0, octave: 6, duration: 8, wave: 3 },
            { delay: 0, channel: 0, note: 9, octave: 2, duration: 6, wave: 2 },
          ],
        },
        {
          id: 'blip', name: 'Blip', description: 'Short sine UI blip.', priority: 20,
          events: [
            { delay: 0, channel: 2, note: 0, octave: 5, duration: 4, wave: 4 },
          ],
        },
      ],
      export: {
        songBase: 3200, songBank: 0, songRomOffset: 0,
        sfxBase: 3200, sfxBank: 0, sfxRomOffset: 0,
      },
    });
  }

  function findPattern(project, patternId) {
    for (var i = 0; i < project.patterns.length; i++) {
      if (project.patterns[i].id === patternId) return project.patterns[i];
    }
    return null;
  }

  function findSfx(project, sfxId) {
    for (var i = 0; i < project.sfx.length; i++) {
      if (project.sfx[i].id === sfxId) return project.sfx[i];
    }
    return null;
  }

  function usedPatternIds(project) {
    var used = {};
    project.patterns.forEach(function (p) { used[p.id] = true; });
    return used;
  }

  function usedSfxIds(project) {
    var used = {};
    project.sfx.forEach(function (s) { used[s.id] = true; });
    return used;
  }

  function usedPatchIds(project) {
    var used = {};
    var list = project && project.patches ? project.patches : [];
    for (var i = 0; i < list.length; i++) used[list[i].id] = true;
    return used;
  }

  function newPatch(project, name) {
    var count = project && project.patches ? project.patches.length : 0;
    return normalizePatch({ name: name || ('Preset ' + (count + 1)) }, count, usedPatchIds(project || {}));
  }

  function newPattern(project, name) {
    var id = nextId('p', usedPatternIds(project));
    return createPattern(id, name || ('Pattern ' + (project.patterns.length + 1)), project.rowsPerPattern);
  }

  function newSfx(project, name) {
    return {
      id: nextId('s', usedSfxIds(project)),
      name: name || ('SFX ' + (project.sfx.length + 1)),
      description: '',
      priority: DEFAULT_PRIORITY,
      events: [],
    };
  }

  function newSfxEvent(project, sfx) {
    var usedChannels = {};
    var events = (sfx && sfx.events) || [];
    events.forEach(function (e) { usedChannels[e.channel] = true; });
    var channel = 0;
    for (var c = 0; c < SOUND_CHANNELS; c++) {
      if (!usedChannels[c]) { channel = c; break; }
    }
    return {
      delay: 0,
      channel: channel,
      note: 0,
      octave: 4,
      duration: 10,
      wave: null,
      patch: null,
    };
  }

  function formatNote(cell) {
    if (!cell) return '···';
    var name = NOTE_NAMES[cell.note];
    return (name.length === 1 ? name + '-' : name) + cell.octave;
  }

  function noteToFrequency(note, octave) {
    return 440 * Math.pow(2, (octave - 4) + (note - 9) / 12);
  }

  function effectiveWave(project, cell) {
    if (!cell) return null;
    return cell.wave == null ? project.channelWaves[cell.channel || 0] : cell.wave;
  }

  function cellWave(project, channel, cell) {
    if (!cell) return project.channelWaves[channel];
    return cell.wave == null ? project.channelWaves[channel] : cell.wave;
  }

  function waveLabel(wave) {
    return WAVE_LABELS[clamp(wave, 0, 4)] || 'Square';
  }

  function countPatternEvents(pattern) {
    var count = 0;
    if (!pattern) return 0;
    for (var r = 0; r < pattern.rows.length; r++) {
      for (var c = 0; c < SOUND_CHANNELS; c++) {
        if (pattern.rows[r][c]) count++;
      }
    }
    return count;
  }

  function countProjectEvents(project) {
    var count = 0;
    project.patterns.forEach(function (p) { count += countPatternEvents(p); });
    project.sfx.forEach(function (s) { count += s.events.length; });
    return count;
  }

  function countEventsBeyondRows(project, rows) {
    var count = 0;
    project.patterns.forEach(function (p) {
      for (var r = rows; r < p.rows.length; r++) {
        for (var c = 0; c < SOUND_CHANNELS; c++) {
          if (p.rows[r][c]) count++;
        }
      }
    });
    return count;
  }

  function resizeProjectRows(project, rows) {
    var next = clone(project);
    next.rowsPerPattern = asInt(rows, DEFAULT_ROWS, 1, MAX_ROWS);
    next.patterns.forEach(function (p) {
      if (p.rows.length > next.rowsPerPattern) p.rows.length = next.rowsPerPattern;
      while (p.rows.length < next.rowsPerPattern) p.rows.push(emptyRow());
    });
    return normalizeProject(next);
  }

  /* Per-pattern ringing map. ringing[r][c] is true when an earlier note on the
   * channel is still sounding at row r. overflow[r][c] is true when a note
   * started at r extends past the end of the pattern. */
  function patternRinging(project, pattern) {
    var rows = pattern.rows.length;
    var step = project.stepTicks;
    var ringing = [];
    var overflow = [];
    var activeEnd = [-1, -1, -1, -1, -1];
    for (var r = 0; r < rows; r++) {
      var ringRow = [false, false, false, false, false];
      var overRow = [false, false, false, false, false];
      for (var c = 0; c < SOUND_CHANNELS; c++) {
        var cell = pattern.rows[r][c];
        if (cell) {
          var end = r * step + cell.duration;
          activeEnd[c] = end;
          if (end > rows * step) overRow[c] = true;
        } else if (activeEnd[c] > r * step) {
          ringRow[c] = true;
        }
      }
      ringing.push(ringRow);
      overflow.push(overRow);
    }
    return { ringing: ringing, overflow: overflow };
  }

  // ---------------------------------------------------------------------------
  // Packing
  // ---------------------------------------------------------------------------

  function projectUsesPatches(project) {
    return !!(project && project.patches && project.patches.length);
  }

  /* Shared preset table layout:
   *   +0                 preset count (0..255, records follow for IDs 1..count)
   *   per preset (7 bytes): waveform override (0..4, or 255 = keep channel WAVE),
   *                         attack, decay, sustain, release, volume, pulse width
   * Preset 0 is the emulator's built-in default and is not stored. */
  function packPresetTable(project) {
    var list = project.patches || [];
    if (list.length > 255) throw new Error('Too many sound presets (maximum 255).');
    var bytes = [list.length];
    list.forEach(function (p) {
      bytes.push(p.wave == null ? 255 : p.wave);
      bytes.push(asInt(p.attack, 0, 0, 255));
      bytes.push(asInt(p.decay, 0, 0, 255));
      bytes.push(asInt(p.sustain, 255, 0, 255));
      bytes.push(asInt(p.release, 0, 0, 255));
      bytes.push(asInt(p.volume, 255, 0, 255));
      bytes.push(asInt(p.pulseWidth, 128, 1, 254));
    });
    return Uint8Array.from(bytes);
  }

  function channelPatchAt(project, channel) {
    if (!projectUsesPatches(project)) return 0;
    return (project.channelPatches && project.channelPatches[channel]) || 0;
  }

  function eventPatch(project, channel, patch) {
    return patch == null ? channelPatchAt(project, channel) : patch;
  }

  /* Pattern stream format (uncompressed, row-oriented):
   *   event mask byte (bits 0-4 = channel has an event)
   *   wave-change mask byte (bits 0-4 = channel emits a wave byte before its note)
   *   patch-change mask byte (bits 0-4) only when the project defines presets
   *   for each channel 0..4 with an event, in channel order:
   *     pitch byte  = (octave << 4) | note
   *     duration byte (1..255)
   *     wave byte (0..4) only when the channel's wave-change bit is set
   *     patch byte (0..255) only when the channel's patch-change bit is set
   * Each pattern starts with every channel on its project default wave/patch, so
   * packed changes are relative to those defaults. Projects without presets keep
   * the original two-mask layout and byte-identical data. */
  function packPattern(project, pattern) {
    var out = [];
    var currentWave = project.channelWaves.slice();
    var usesPatches = projectUsesPatches(project);
    var currentPatch = [];
    for (var ci = 0; ci < SOUND_CHANNELS; ci++) currentPatch.push(channelPatchAt(project, ci));
    var rows = pattern.rows.length;
    for (var r = 0; r < rows; r++) {
      var eventMask = 0;
      var waveMask = 0;
      var patchMask = 0;
      var rowBytes = [];
      for (var c = 0; c < SOUND_CHANNELS; c++) {
        var cell = pattern.rows[r][c];
        if (!cell) continue;
        eventMask |= (1 << c);
        var desired = cell.wave == null ? project.channelWaves[c] : cell.wave;
        var changed = desired !== currentWave[c];
        if (changed) {
          waveMask |= (1 << c);
          currentWave[c] = desired;
        }
        var desiredPatch = eventPatch(project, c, cell.patch);
        var patchChanged = usesPatches && desiredPatch !== currentPatch[c];
        if (patchChanged) {
          patchMask |= (1 << c);
          currentPatch[c] = desiredPatch;
        }
        rowBytes.push((cell.octave << 4) | cell.note);
        rowBytes.push(cell.duration);
        if (changed) rowBytes.push(desired);
        if (patchChanged) rowBytes.push(desiredPatch);
      }
      out.push(eventMask, waveMask);
      if (usesPatches) out.push(patchMask);
      for (var b = 0; b < rowBytes.length; b++) out.push(rowBytes[b]);
    }
    return Uint8Array.from(out);
  }

  /* Song data block layout:
   *   +0                   order length (u8)
   *   +1                   order entries (pattern indices, u8)
   *   +1+orderLen          pattern count (u8)
   *   +2+orderLen          (patternCount + 1) * u16 LE offsets, relative to stream
   *   patternStreamOffset  packed pattern streams concatenated
   */
  function packSong(project) {
    var patterns = project.patterns.map(function (p) {
      return { id: p.id, name: p.name, bytes: packPattern(project, p) };
    });
    if (patterns.length > 255) throw new Error('Too many patterns (maximum 255).');
    var idToIndex = {};
    patterns.forEach(function (p, i) { idToIndex[p.id] = i; });
    var order = [];
    project.order.forEach(function (id) {
      if (Object.prototype.hasOwnProperty.call(idToIndex, id)) order.push(idToIndex[id]);
    });
    if (!order.length) order.push(0);
    if (order.length > 255) throw new Error('Order list is too long (maximum 255 entries).');

    var offsets = [];
    var streamLen = 0;
    patterns.forEach(function (p) {
      offsets.push(streamLen);
      streamLen += p.bytes.length;
    });
    offsets.push(streamLen);
    if (streamLen > 65535) throw new Error('Packed song data is too large (pattern stream exceeds 65535 bytes).');

    var bytes = [];
    bytes.push(order.length);
    for (var o = 0; o < order.length; o++) bytes.push(order[o]);
    bytes.push(patterns.length);
    for (var i = 0; i < offsets.length; i++) {
      bytes.push(offsets[i] & 255);
      bytes.push((offsets[i] >> 8) & 255);
    }
    var streamOffset = bytes.length;
    for (var p = 0; p < patterns.length; p++) {
      var arr = patterns[p].bytes;
      for (var j = 0; j < arr.length; j++) bytes.push(arr[j]);
    }
    var presetTableOffset = bytes.length;
    var presetTableLength = 0;
    if (projectUsesPatches(project)) {
      var presetTable = packPresetTable(project);
      presetTableLength = presetTable.length;
      for (var pb = 0; pb < presetTable.length; pb++) bytes.push(presetTable[pb]);
    }
    if (bytes.length > 65535) throw new Error('Packed song data is too large (maximum 65535 bytes).');

    var outPatterns = patterns.map(function (p, idx) {
      return {
        id: p.id,
        name: p.name,
        offset: offsets[idx],
        length: p.bytes.length,
        bytes: p.bytes,
        index: idx,
      };
    });
    return {
      bytes: Uint8Array.from(bytes),
      order: order,
      orderLength: order.length,
      patternCount: patterns.length,
      patternStreamOffset: streamOffset,
      patternOffsets: offsets,
      patterns: outPatterns,
      usesPatches: projectUsesPatches(project),
      presetTableOffset: presetTableOffset,
      presetTableLength: presetTableLength,
    };
  }

  /* SFX data block layout:
   *   +0                 sfx count (u8)
   *   +1                 (sfxCount + 1) * u16 LE offsets, relative to stream
   *   sfxStreamOffset    events concatenated. Each event is 5 bytes:
   *                      delay, channel, pitch ((octave<<4)|note), duration, wave
   * Events are sorted by delay (stable) per SFX. Wave is resolved to 0..4.
   */
  function packSfxBank(project) {
    var count = project.sfx.length;
    if (count > 255) throw new Error('Too many SFX entries (maximum 255).');
    var stream = [];
    var offsets = [];
    var entries = [];
    project.sfx.forEach(function (sfx) {
      offsets.push(stream.length);
      var sorted = sfx.events.map(function (ev, idx) { return { ev: ev, idx: idx }; });
      sorted.sort(function (a, b) {
        if (a.ev.delay !== b.ev.delay) return a.ev.delay - b.ev.delay;
        return a.idx - b.idx;
      });
      var start = stream.length;
      sorted.forEach(function (item) {
        var ev = item.ev;
        var wave = ev.wave == null ? project.channelWaves[ev.channel] : ev.wave;
        stream.push(ev.delay, ev.channel, (ev.octave << 4) | ev.note, ev.duration, wave);
        if (projectUsesPatches(project)) stream.push(eventPatch(project, ev.channel, ev.patch));
      });
      var length = stream.length - start;
      if (length > 65535) throw new Error('SFX "' + sfx.name + '" is too large.');
      entries.push({
        id: sfx.id,
        name: sfx.name,
        offset: start,
        length: length,
        eventCount: sorted.length,
        events: sorted.map(function (item) { return item.ev; }),
      });
    });
    offsets.push(stream.length);
    if (stream.length > 65535) throw new Error('Packed SFX data is too large (maximum 65535 bytes).');
    var bytes = [count];
    for (var i = 0; i < offsets.length; i++) {
      bytes.push(offsets[i] & 255, (offsets[i] >> 8) & 255);
    }
    var streamOffset = bytes.length;
    for (var s = 0; s < stream.length; s++) bytes.push(stream[s]);
    var presetTableOffset = bytes.length;
    var presetTableLength = 0;
    if (projectUsesPatches(project)) {
      var presetTable = packPresetTable(project);
      presetTableLength = presetTable.length;
      for (var pb = 0; pb < presetTable.length; pb++) bytes.push(presetTable[pb]);
    }
    if (bytes.length > 65535) throw new Error('Packed SFX bank is too large (maximum 65535 bytes).');
    return {
      bytes: Uint8Array.from(bytes),
      count: count,
      streamOffset: streamOffset,
      offsets: offsets,
      entries: entries,
      eventBytes: projectUsesPatches(project) ? 6 : 5,
      usesPatches: projectUsesPatches(project),
      presetTableOffset: presetTableOffset,
      presetTableLength: presetTableLength,
    };
  }

  // ---------------------------------------------------------------------------
  // BSROM 1 helper
  // ---------------------------------------------------------------------------

  function encodeBsrom(bytes, options) {
    options = options || {};
    var bank = asInt(options.bank, 0, 0, 255);
    var offset = asInt(options.offset, 0, 0, 65535);
    if (offset + bytes.length > 65536) {
      throw new Error('ROM placement (bank ' + bank + ', offset ' + offset + ', ' + bytes.length + ' bytes) exceeds the 64 KB bank.');
    }
    var buffer = new Uint8Array(offset + bytes.length);
    buffer.set(bytes, offset);
    var len = buffer.length;
    while (len > 0 && buffer[len - 1] === 0) len--;
    var lines = ['BSROM 1', '; Bssembler Sound Studio - ' + cleanComment(options.comment || 'sound data')];
    if (len > 0) {
      lines.push('BANK ' + bank + ' ' + len);
      var b64 = bytesToBase64(buffer.subarray(0, len));
      for (var p = 0; p < b64.length; p += 76) lines.push(b64.slice(p, p + 76));
    }
    return lines.join('\n') + '\n';
  }

  // ---------------------------------------------------------------------------
  // Bscript compiler bridge (parser + codegen + local assembler port)
  // ---------------------------------------------------------------------------

  function dec2bin(dec) {
    var bin = ((dec << 2) >>> 2).toString(2);
    return bin.padStart(Math.ceil(bin.length / 8) * 8, '0');
  }

  function hex2bin(h) {
    return parseInt(h, 16).toString(2).padStart(8, '0');
  }

  function replaceP(str, regex, callback) {
    var arr = str.split(/\s/);
    for (var i = 0; i < arr.length; i++) arr[i] = arr[i].replace(regex, callback);
    return arr.join('\n');
  }

  function assembleBssembly(code) {
    if (code === '') return { bits: '', bytes: new Uint8Array(0) };
    code = code.replace(/;.*?$/gm, '');
    code = code.replace(/^\n+/, '').replace(/\n+$/, '');
    code = code.replace(/(?<=^|\s|\n|\(|,)(\d+)([a-zA-Z]\d+)(?=$|\s|\n|\)|,)/ig, function (match, p1, p2) {
      if (p2 === 'u16') {
        var major = Math.floor(parseInt(p1) / 256);
        var minor = parseInt(p1) % 256;
        return major + ' ' + minor;
      }
      return p1;
    });
    code = replaceP(code, /^\d+$/g, function (match) {
      var bin = dec2bin(match);
      return bin.padStart(Math.ceil(bin.length / 8) * 8, '0').match(/.{1,8}/g).join('\n');
    });
    code = replaceP(code, /^[A-Z][0-9A-Z]{1,15}$/gi, function (match) {
      if (CMDS.indexOf(match.toUpperCase()) !== -1) {
        return dec2bin(CMDS.indexOf(match.toUpperCase())).padStart(8, '0');
      }
      return match;
    });
    code = replaceP(code, /^0x(([0-9A-Z]{1,2})+)$/ig, function (match, p1) {
      var res = '';
      for (var str of p1.match(/.{1,2}/gi)) res += hex2bin(str).padStart(8, '0') + '\n';
      return res.slice(0, -1);
    });
    code = code.replace(/\n+/g, '\n');
    var arr = code.split(/\n/);
    var locs = {};
    for (var i = 0; i < arr.length; i++) {
      var numMatch = arr[i].match(/^TO:(-*\d+)$/i);
      if (numMatch) {
        var loc = dec2bin((parseInt(numMatch[1], 10) - i) + 32768).padStart(16, '0');
        arr[i] = loc.slice(0, 8);
        arr.splice(i + 1, 0, loc.slice(8, 16));
        i++;
      } else if (arr[i].match(/^TO:(.*)$/i)) {
        arr.splice(i + 1, 0, 'REMOVE');
        i++;
      }
      if (arr[i].match(/^LOC:(.*)$/i)) {
        var found = arr[i].match(/^LOC:(.*)$/i);
        locs[found[1]] = i;
        arr.splice(i, 1);
        i--;
      }
    }
    for (var anchor of Object.keys(locs)) {
      var ai = locs[anchor];
      for (var j = 0; j < arr.length; j++) {
        if (arr[j].match(new RegExp('TO:' + anchor + '$', 'i'))) {
          var diff = ai - j;
          var loc2 = dec2bin(diff + 32768).padStart(16, '0');
          arr[j] = loc2.slice(0, 8);
          arr[j + 1] = loc2.slice(8, 16);
        }
      }
    }
    arr = arr.filter(function (a) { return a !== 'REMOVE'; });
    var bits = arr.join('\n');
    var flat = bits.replace(/\n/g, '');
    var bytes = new Uint8Array(Math.floor(flat.length / 8));
    for (var b = 0; b < bytes.length; b++) {
      bytes[b] = parseInt(flat.slice(b * 8, b * 8 + 8), 2);
    }
    return { bits: bits, bytes: bytes };
  }

  var compilerPromise = null;

  function loadCompiler() {
    if (!compilerPromise) {
      compilerPromise = (async function () {
        if (!globalThis.ARGs) globalThis.ARGs = ARGS;
        var parserMod = await import('../src/compiler/parser.js');
        var codegenMod = await import('../src/compiler/codegen.js');
        return { Parser: parserMod.Parser, Bssemblygen: codegenMod.Bssemblygen };
      })();
      compilerPromise.catch(function () { compilerPromise = null; });
    }
    return compilerPromise;
  }

  async function assembleBscript(source) {
    var mods = await loadCompiler();
    var code = String(source);
    code = code.replace(/;.*?$/gm, '');
    code = code.replace(/^\n+/, '').replace(/\n+$/, '');
    code = code.replace(/(?<=^|\s|\n|\(|,)0x(([0-9A-F]{1,2})+)(?=$|\s|\n|\)|,)/ig, function (match, p1) {
      var res = '';
      for (var str of p1.match(/.{1,4}/gi)) res += parseInt(str, 16) + ' ';
      return res.slice(0, -1);
    });
    var Parser = mods.Parser;
    var Bssemblygen = mods.Bssemblygen;
    var ast = new Parser().parse(code);
    var origLog = console.log;
    var bssembly;
    try {
      console.log = function () {};
      bssembly = new Bssemblygen().parse(ast);
    } finally {
      console.log = origLog;
    }
    var assembled = assembleBssembly(bssembly);
    return { bssembly: bssembly, bits: assembled.bits, bytes: assembled.bytes };
  }

  // ---------------------------------------------------------------------------
  // Text generation helpers
  // ---------------------------------------------------------------------------

  function commentHeader(lines, title, extra) {
    lines.push('; ' + '='.repeat(64));
    lines.push('; ' + title);
    lines.push('; Generated by Bssembler Sound Studio');
    if (extra) {
      for (var i = 0; i < extra.length; i++) lines.push('; ' + extra[i]);
    }
    lines.push('; ' + '='.repeat(64));
  }

  function dataSectionCommentsSong(base, packed) {
    var marks = {};
    marks[0] = 'order length + order list (' + packed.orderLength + ' entries)';
    marks[1 + packed.orderLength] = 'pattern count + pattern directory';
    marks[packed.patternStreamOffset] = 'packed pattern stream (' + (packed.presetTableOffset - packed.patternStreamOffset) + ' bytes)';
    if (packed.presetTableLength > 0) marks[packed.presetTableOffset] = 'shared sound preset table (' + packed.presetTableLength + ' bytes)';
    packed.patterns.forEach(function (p) {
      marks[packed.patternStreamOffset + p.offset] = 'pattern ' + p.index + ': ' + cleanComment(p.name) + ' (' + p.length + ' bytes)';
    });
    var marksAt = {};
    Object.keys(marks).forEach(function (k) { marksAt[Number(k)] = marks[k]; });
    return marksAt;
  }

  function dataSectionCommentsSfx(packed) {
    var marks = {};
    marks[0] = 'SFX count + offset directory';
    marks[packed.streamOffset] = 'SFX event stream (' + packed.count + ' effects)';
    packed.entries.forEach(function (e) {
      marks[packed.streamOffset + e.offset] = 'SFX ' + cleanComment(e.name) + ' (' + e.eventCount + ' events, ' + e.length + ' bytes)';
    });
    var out = {};
    Object.keys(marks).forEach(function (k) { out[Number(k)] = marks[k]; });
    return out;
  }

  function initLinesFromBytes(bytes, base, sectionComments) {
    var lines = [];
    for (var i = 0; i < bytes.length; i++) {
      if (sectionComments && sectionComments[i]) lines.push('; --- ' + sectionComments[i]);
      lines.push('put16(' + bytes[i] + ', ' + (base + i) + 'u16)');
    }
    return lines;
  }

  function manifestData(base, sections) {
    return sections.map(function (s) {
      return {
        section: s.section,
        offset: s.offset,
        length: s.length,
        address: base + s.offset,
        end: base + s.offset + s.length - 1,
      };
    });
  }

  function songSections(packed) {
    var list = [
      { section: 'order header + order list', offset: 0, length: 1 + packed.orderLength },
      { section: 'pattern count + offset directory', offset: 1 + packed.orderLength, length: 1 + 2 * (packed.patternCount + 1) },
      { section: 'packed pattern stream', offset: packed.patternStreamOffset, length: packed.presetTableOffset - packed.patternStreamOffset },
    ];
    if (packed.presetTableLength > 0) {
      list.push({ section: 'shared sound preset table', offset: packed.presetTableOffset, length: packed.presetTableLength });
    }
    packed.patterns.forEach(function (p) {
      list.push({
        section: 'pattern ' + p.index + ' "' + p.name + '"',
        offset: packed.patternStreamOffset + p.offset,
        length: p.length,
      });
    });
    return list;
  }

  function sfxSections(packed) {
    var list = [
      { section: 'SFX count + offset directory', offset: 0, length: packed.streamOffset },
      { section: 'SFX event stream', offset: packed.streamOffset, length: packed.presetTableOffset - packed.streamOffset },
    ];
    if (packed.presetTableLength > 0) {
      list.push({ section: 'shared sound preset table', offset: packed.presetTableOffset, length: packed.presetTableLength });
    }
    packed.entries.forEach(function (e) {
      list.push({
        section: 'SFX "' + e.name + '" events',
        offset: packed.streamOffset + e.offset,
        length: e.length,
      });
    });
    return list;
  }

  function requiredRamRows(endAddress) {
    return Math.min(2048, Math.max(128, Math.ceil(endAddress / 32)));
  }

  function romPlacementWarnings(kind, base, length, bank, romOffset) {
    var warnings = [];
    var end = base + length;
    if (end > 65536) warnings.push(kind + ' RAM destination (' + base + '..' + (end - 1) + ') exceeds the 64 KB address space.');
    if (romOffset + length > 65536) warnings.push(kind + ' ROM placement (bank ' + bank + ', offset ' + romOffset + '..' + (romOffset + length - 1) + ') exceeds the 64 KB bank.');
    if (end > 4096 && end <= 65536) {
      warnings.push(kind + ' ends at RAM byte ' + (end - 1) + ', beyond the default 4 KB; the snippet includes ramh16(' + requiredRamRows(end) + 'u16).');
    }
    return warnings;
  }

  // ---------------------------------------------------------------------------
  // Direct snippets
  // ---------------------------------------------------------------------------

  var DIRECT_PRESET_BASE = 3200;

  function directPresetTableInfo(project) {
    if (!projectUsesPatches(project)) return { used: false, lines: [], ramRows: 128 };
    var bytes = packPresetTable(project);
    var base = DIRECT_PRESET_BASE;
    var ramRows = Math.max(128, Math.ceil((base + bytes.length) / 32));
    var lines = [];
    lines.push('; --- shared sound preset table (' + bytes.length + ' bytes at RAM ' + base + ') ---');
    for (var i = 0; i < bytes.length; i++) lines.push('put16(' + bytes[i] + ', ' + (base + i) + 'u16)');
    lines.push('ptab(' + base + ')');
    return { used: true, base: base, ramRows: ramRows, bytes: bytes, lines: lines };
  }

  function buildDirectPattern(project, patternId) {
    var pattern = findPattern(project, patternId) || project.patterns[0];
    if (!pattern) return { ok: false, error: 'No pattern selected.' };
    var lines = [];
    commentHeader(lines, 'Direct pattern snippet - ' + cleanComment(pattern.name), [
      'Song: ' + cleanComment(project.title),
      'One pass of this pattern only; rows are separated by dly(' + project.stepTicks + ') (' + (project.stepTicks * MS_PER_TICK) + ' ms).',
      'Resets all five channel waveforms to this project\'s defaults at the start.',
    ]);
    var tableInfo = directPresetTableInfo(project);
    if (tableInfo.used && tableInfo.ramRows > 128) lines.push('ramh16(' + tableInfo.ramRows + 'u16)');
    lines.push('');
    var currentWave = project.channelWaves.slice();
    for (var c = 0; c < SOUND_CHANNELS; c++) {
      lines.push('wave(' + c + ', ' + project.channelWaves[c] + ') ; ch' + c + ' default ' + WAVE_SHORT[project.channelWaves[c]]);
    }
    var usesPatches = projectUsesPatches(project);
    var currentPatch = [];
    for (var cp = 0; cp < SOUND_CHANNELS; cp++) currentPatch.push(usesPatches ? channelPatchAt(project, cp) : 0);
    if (tableInfo.used) {
      for (var tl = 0; tl < tableInfo.lines.length; tl++) lines.push(tableInfo.lines[tl]);
      for (var tc = 0; tc < SOUND_CHANNELS; tc++) {
        if (currentPatch[tc] !== 0) lines.push('patch(' + tc + ', ' + currentPatch[tc] + ')');
      }
    }
    var rows = project.rowsPerPattern;
    var lastEventRow = -1;
    for (var r = 0; r < rows; r++) {
      for (var ch = 0; ch < SOUND_CHANNELS; ch++) {
        if (pattern.rows[r][ch]) { lastEventRow = Math.max(lastEventRow, r); }
      }
    }
    for (var r2 = 0; r2 < rows; r2++) {
      var rowEvents = [];
      for (var c2 = 0; c2 < SOUND_CHANNELS; c2++) {
        var cell = pattern.rows[r2][c2];
        if (!cell) continue;
        var desired = cell.wave == null ? project.channelWaves[c2] : cell.wave;
        if (desired !== currentWave[c2]) {
          rowEvents.push('wave(' + c2 + ', ' + desired + ')');
          currentWave[c2] = desired;
        }
        if (usesPatches) {
          var desiredPatch = cell.patch == null ? channelPatchAt(project, c2) : cell.patch;
          if (desiredPatch !== currentPatch[c2]) {
            rowEvents.push('patch(' + c2 + ', ' + desiredPatch + ')');
            currentPatch[c2] = desiredPatch;
          }
        }
        rowEvents.push('sndc(' + c2 + ', ' + cell.note + ', ' + cell.octave + ', ' + cell.duration + ')');
      }
      if (rowEvents.length) {
        lines.push('');
        lines.push('; row ' + pad(r2, 2));
        for (var e = 0; e < rowEvents.length; e++) lines.push(rowEvents[e]);
      } else if (r2 < lastEventRow) {
        lines.push('');
        lines.push('; row ' + pad(r2, 2) + ' (rest)');
      }
      if (r2 < rows - 1) lines.push('dly(' + project.stepTicks + ')');
    }
    if (lastEventRow === -1) {
      lines.push('');
      lines.push('; This pattern has no notes.');
    }
    return {
      ok: true,
      kind: 'direct-pattern',
      title: 'Direct pattern snippet',
      text: lines.join('\n') + '\n',
      binary: null,
      romText: null,
      filename: slugify(project.title, 'song') + '-' + slugify(pattern.name, 'pattern') + '-pattern.bs',
      manifest: { data: [], variables: [], labels: [], notes: ['One pass only. Loop it from your own code if needed.'] },
      warnings: ['Direct snippets use one Bscript literal per distinct value; for long songs prefer the packed player.'],
      summary: {
        pattern: pattern.name,
        rows: rows,
        events: countPatternEvents(pattern),
        stepTicks: project.stepTicks,
        stepMs: project.stepTicks * MS_PER_TICK,
      },
    };
  }

  function sfxEventText(ev, project) {
    var wave = ev.wave == null ? project.channelWaves[ev.channel] : ev.wave;
    var lines = ['wave(' + ev.channel + ', ' + wave + ')'];
    if (projectUsesPatches(project)) {
      lines.push('patch(' + ev.channel + ', ' + eventPatch(project, ev.channel, ev.patch) + ')');
    }
    lines.push('sndc(' + ev.channel + ', ' + ev.note + ', ' + ev.octave + ', ' + ev.duration + ')');
    return { wave: wave, lines: lines };
  }

  function groupSfxEvents(sfx) {
    var sorted = sfx.events.map(function (ev, idx) { return { ev: ev, idx: idx }; });
    sorted.sort(function (a, b) {
      if (a.ev.delay !== b.ev.delay) return a.ev.delay - b.ev.delay;
      return a.idx - b.idx;
    });
    var groups = [];
    sorted.forEach(function (item) {
      var last = groups.length ? groups[groups.length - 1] : null;
      if (!last || last.delay !== item.ev.delay) {
        last = { delay: item.ev.delay, events: [] };
        groups.push(last);
      }
      last.events.push(item.ev);
    });
    return groups;
  }

  function buildDirectSfx(project, sfxId) {
    var sfx = findSfx(project, sfxId) || project.sfx[0];
    if (!sfx) return { ok: false, error: 'Add an SFX entry first.' };
    var lines = [];
    commentHeader(lines, 'Direct SFX snippet - ' + cleanComment(sfx.name), [
      'Song: ' + cleanComment(project.title),
      'Delay between event groups uses blocking dly() calls.',
    ]);
    var tableInfo = directPresetTableInfo(project);
    if (tableInfo.used && tableInfo.ramRows > 128) lines.push('ramh16(' + tableInfo.ramRows + 'u16)');
    lines.push('');
    if (tableInfo.used) {
      for (var tl = 0; tl < tableInfo.lines.length; tl++) lines.push(tableInfo.lines[tl]);
      lines.push('');
    }
    var groups = groupSfxEvents(sfx);
    var warnings = [];
    if (!groups.length) {
      lines.push('; This SFX has no events (silent).');
    } else {
      var current = 0;
      var overlaps = {};
      groups.forEach(function (group, gi) {
        var delta = group.delay - current;
        if (delta > 0) {
          lines.push('dly(' + delta + ') ; ' + (delta * MS_PER_TICK) + ' ms');
        }
        current = group.delay;
        lines.push('');
        lines.push('; delay ' + group.delay + ' ticks' + (gi === 0 ? '' : ' (+' + (group.delay - groups[gi - 1].delay) + ')'));
        group.events.forEach(function (ev) {
          if (overlaps[ev.channel + ':' + group.delay]) {
            warnings.push('Two events target channel ' + ev.channel + ' at delay ' + group.delay + '; the later one cuts the earlier one.');
          }
          overlaps[ev.channel + ':' + group.delay] = true;
          var info = sfxEventText(ev, project);
          info.lines.forEach(function (line) { lines.push(line); });
        });
      });
    }
    var totalTicks = groups.length ? Math.max.apply(null, groups.map(function (g) { return g.delay; })) : 0;
    return {
      ok: true,
      kind: 'direct-sfx',
      title: 'Direct SFX snippet',
      text: lines.join('\n') + '\n',
      binary: null,
      romText: null,
      filename: slugify(sfx.name, 'sfx') + '-sfx.bs',
      manifest: {
        data: [], variables: {}, labels: [],
        notes: ['Blocking total delay: ' + totalTicks + ' ticks (' + (totalTicks * MS_PER_TICK) + ' ms).'],
      },
      warnings: warnings,
      summary: {
        sfx: sfx.name,
        events: sfx.events.length,
        totalDelayTicks: totalTicks,
        totalDelayMs: totalTicks * MS_PER_TICK,
      },
    };
  }

  function buildSfxBankSnippet(project) {
    if (!project.sfx.length) return { ok: false, error: 'The SFX bank is empty. Add an SFX entry first.' };
    var lines = [];
    commentHeader(lines, 'Callable SFX bank snippet', [
      'Song/project: ' + cleanComment(project.title),
      'Call an effect by ID:  _snd_sfx_id = N  then  psh(3) / jmp(to:_snd_sfx_play)',
      'Or call an effect directly:  psh(3) / jmp(to:_snd_sfx_<index>)',
      'Editing _snd_sfx_id and calling _snd_sfx_play uses one variable slot.',
      'Delayed events use blocking DLY; simultaneous layers share the 5 channels.',
    ]);
    var tableInfo = directPresetTableInfo(project);
    if (tableInfo.used && tableInfo.ramRows > 128) lines.push('ramh16(' + tableInfo.ramRows + 'u16)');
    lines.push('');
    if (tableInfo.used) {
      for (var tl = 0; tl < tableInfo.lines.length; tl++) lines.push(tableInfo.lines[tl]);
      lines.push('');
    }
    lines.push('var _snd_sfx_id = 0');
    lines.push('');
    lines.push('; --- play by ID ---');
    lines.push('loc:_snd_sfx_play');
    project.sfx.forEach(function (sfx, i) {
      lines.push('eql(_snd_sfx_id, ' + i + ', to:_snd_sfx_' + i + ')');
    });
    lines.push('jmp(to:_snd_sfx_done)');
    lines.push('');
    var warnings = [];
    project.sfx.forEach(function (sfx, i) {
      lines.push('; --- ' + i + ': ' + cleanComment(sfx.name) + ' ---');
      lines.push('loc:_snd_sfx_' + i);
      var groups = groupSfxEvents(sfx);
      if (!groups.length) {
        lines.push('; (no events)');
      } else {
        var current = 0;
        var overlaps = {};
        groups.forEach(function (group) {
          var delta = group.delay - current;
          if (delta > 0) lines.push('dly(' + delta + ')');
          current = group.delay;
          group.events.forEach(function (ev) {
            if (overlaps[ev.channel + ':' + group.delay]) {
              warnings.push(sfx.name + ': two events on channel ' + ev.channel + ' at delay ' + group.delay + '; the later cuts the earlier.');
            }
            overlaps[ev.channel + ':' + group.delay] = true;
            var info = sfxEventText(ev, project);
            info.lines.forEach(function (line) { lines.push(line); });
          });
        });
      }
      lines.push('jmp(to:_snd_sfx_done)');
      lines.push('');
    });
    lines.push('loc:_snd_sfx_done');
    lines.push('pop()');
    return {
      ok: true,
      kind: 'sfx-bank',
      title: 'Callable SFX bank snippet',
      text: lines.join('\n') + '\n',
      binary: null,
      romText: null,
      filename: slugify(project.title, 'sound') + '-sfx-bank.bs',
      manifest: {
        data: [],
        variables: [{ name: '_snd_sfx_id', width: 'u8', purpose: 'SFX ID for _snd_sfx_play (0..' + (project.sfx.length - 1) + ')' }],
        labels: [{ name: '_snd_sfx_play', purpose: 'call with psh(3)/jmp; uses _snd_sfx_id' }].concat(
          project.sfx.map(function (s, i) {
            return { name: '_snd_sfx_' + i, purpose: 'call directly: ' + s.name };
          })
        ),
        notes: project.sfx.map(function (s, i) {
          var total = s.events.length ? Math.max.apply(null, s.events.map(function (e) { return e.delay; })) : 0;
          return i + ' = ' + s.name + ' (' + s.events.length + ' events, ' + total + ' tick delay = ' + (total * MS_PER_TICK) + ' ms)';
        }),
      },
      warnings: warnings.concat(['Delayed events block with DLY; for non-blocking game SFX use the SFX data export in a scheduler.']),
      summary: {
        sfxCount: project.sfx.length,
        events: project.sfx.reduce(function (n, s) { return n + s.events.length; }, 0),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Song player generation
  // ---------------------------------------------------------------------------

  var PLAYER_PATCH_VARS = [
    { name: '_snd_patchmask', width: 'u8', purpose: 'row patch-change bitmask (bits 0-4)' },
    { name: '_snd_patch', width: 'u8', purpose: 'preset ID passed to patch' },
  ];

  var PLAYER_VARS = [
    { name: '_snd_row', width: 'u8', purpose: 'current row (0..rowsPerPattern-1)' },
    { name: '_snd_order', width: 'u8', purpose: 'current order-list position' },
    { name: '_snd_mask', width: 'u8', purpose: 'row event bitmask (bits 0-4)' },
    { name: '_snd_wavemask', width: 'u8', purpose: 'row wave-change bitmask (bits 0-4)' },
    { name: '_snd_pitch', width: 'u8', purpose: 'packed (octave << 4) | note byte' },
    { name: '_snd_note', width: 'u8', purpose: 'note 0..11 passed to sndc' },
    { name: '_snd_oct', width: 'u8', purpose: 'octave 0..8 passed to sndc' },
    { name: '_snd_dur', width: 'u8', purpose: 'duration ticks passed to sndc' },
    { name: '_snd_wave', width: 'u8', purpose: 'waveform override byte' },
    { name: '_snd_tmp', width: 'u8', purpose: 'branch/bit test scratch' },
    { name: '_snd_done', width: 'u8', purpose: '1 when a non-looping song finishes' },
    { name: '_snd_rowptr', width: 'u16', purpose: 'read pointer into the packed pattern stream' },
  ];

  function playerVariableLines(lines, usesPatches) {
    lines.push('; --- generated variables (reserved names) ---');
    var vars = usesPatches ? PLAYER_VARS.concat(PLAYER_PATCH_VARS) : PLAYER_VARS;
    vars.forEach(function (v) {
      lines.push(v.width === 'u16' ? 'var ' + v.name + ':u16 = 0u16' : 'var ' + v.name + ' = 0');
    });
  }

  function playerBodyLines(project, packed, mode, patternBase, dataBase) {
    var usesPatches = projectUsesPatches(project);
    var lines = [];
    var order = packed.order;
    var orderLen = packed.orderLength;
    var rowsPerPattern = project.rowsPerPattern;
    var stepTicks = project.stepTicks;
    var stepMs = stepTicks * MS_PER_TICK;
    lines.push('; --- initialize playback state ---');
    if (usesPatches) {
      lines.push('ptab(' + (dataBase + packed.presetTableOffset) + ') ; shared sound preset table');
    }
    lines.push('_snd_order = 0');
    lines.push('_snd_row = 0');
    lines.push('_snd_done = 0');
    lines.push('jmp(to:_snd_start)');
    lines.push('');
    lines.push('; --- row-step routine: call once every ' + stepMs + ' ms (' + stepTicks + ' ticks) ---');
    lines.push(';     psh(3)');
    lines.push(';     jmp(to:_snd_tick)');
    lines.push('loc:_snd_tick');
    lines.push('eql(_snd_done, 0, to:_snd_tick_live)');
    lines.push('jmp(to:_snd_return)');
    lines.push('loc:_snd_tick_live');
    lines.push('eql(_snd_row, 0, to:_snd_row0)');
    lines.push('jmp(to:_snd_process)');
    lines.push('');
    lines.push('loc:_snd_row0');
    lines.push('lth(_snd_order, ' + orderLen + ', to:_snd_order_ok)');
    if (project.loop) {
      lines.push('_snd_order = 0');
      lines.push('jmp(to:_snd_order_ok)');
    } else {
      lines.push('jmp(to:_snd_finish)');
    }
    lines.push('loc:_snd_order_ok');
    for (var oi = 0; oi < orderLen; oi++) {
      lines.push('eql(_snd_order, ' + oi + ', to:_snd_order_' + oi + ')');
    }
    lines.push('jmp(to:_snd_finish)');
    lines.push('');
    for (var oj = 0; oj < orderLen; oj++) {
      var patIndex = order[oj];
      var pat = packed.patterns[patIndex];
      var addr = patternBase + pat.offset;
      lines.push('loc:_snd_order_' + oj);
      lines.push('_snd_rowptr = ' + addr + 'u16');
      lines.push('jmp(to:_snd_pattern_start)');
    }
    lines.push('');
    lines.push('loc:_snd_pattern_start');
    for (var c = 0; c < SOUND_CHANNELS; c++) {
      lines.push('wave(' + c + ', ' + project.channelWaves[c] + ')');
    }
    if (usesPatches) {
      for (var pc = 0; pc < SOUND_CHANNELS; pc++) {
        lines.push('patch(' + pc + ', ' + channelPatchAt(project, pc) + ')');
      }
    }
    lines.push('jmp(to:_snd_process)');
    lines.push('');
    lines.push('loc:_snd_process');
    lines.push('ret16(_snd_rowptr, _snd_mask)');
    lines.push('inc16(_snd_rowptr)');
    lines.push('ret16(_snd_rowptr, _snd_wavemask)');
    lines.push('inc16(_snd_rowptr)');
    if (usesPatches) {
      lines.push('ret16(_snd_rowptr, _snd_patchmask)');
      lines.push('inc16(_snd_rowptr)');
    }
    for (var ch = 0; ch < SOUND_CHANNELS; ch++) {
      var maskBit = 1 << ch;
      var waveBit = 1 << ch;
      lines.push('; channel ' + ch);
      lines.push('and(_snd_mask, ' + maskBit + ', _snd_tmp)');
      lines.push('eql(_snd_tmp, 0, to:_snd_skip_' + ch + ')');
      lines.push('ret16(_snd_rowptr, _snd_pitch)');
      lines.push('inc16(_snd_rowptr)');
      lines.push('ret16(_snd_rowptr, _snd_dur)');
      lines.push('inc16(_snd_rowptr)');
      lines.push('and(_snd_wavemask, ' + waveBit + ', _snd_tmp)');
      lines.push('eql(_snd_tmp, 0, to:_snd_nowave_' + ch + ')');
      lines.push('ret16(_snd_rowptr, _snd_wave)');
      lines.push('inc16(_snd_rowptr)');
      lines.push('wave(' + ch + ', _snd_wave)');
      lines.push('loc:_snd_nowave_' + ch);
      if (usesPatches) {
        lines.push('and(_snd_patchmask, ' + waveBit + ', _snd_tmp)');
        lines.push('eql(_snd_tmp, 0, to:_snd_nopatch_' + ch + ')');
        lines.push('ret16(_snd_rowptr, _snd_patch)');
        lines.push('inc16(_snd_rowptr)');
        lines.push('patch(' + ch + ', _snd_patch)');
        lines.push('loc:_snd_nopatch_' + ch);
      }
      lines.push('and(_snd_pitch, 15, _snd_note)');
      lines.push('div(_snd_pitch, 16, _snd_oct)');
      lines.push('sndc(' + ch + ', _snd_note, _snd_oct, _snd_dur)');
      lines.push('loc:_snd_skip_' + ch);
      lines.push('');
    }
    lines.push('inc(_snd_row)');
    lines.push('lth(_snd_row, ' + rowsPerPattern + ', to:_snd_return)');
    lines.push('_snd_row = 0');
    lines.push('inc(_snd_order)');
    lines.push('jmp(to:_snd_return)');
    lines.push('');
    lines.push('loc:_snd_finish');
    lines.push('_snd_done = 1');
    lines.push('loc:_snd_return');
    lines.push('pop()');
    lines.push('');
    lines.push('loc:_snd_start');
    if (mode === 'standalone') {
      lines.push('; --- standalone playback loop ---');
      lines.push('loc:_snd_demo_loop');
      lines.push('psh(3)');
      lines.push('jmp(to:_snd_tick)');
      lines.push('eql(_snd_done, 0, to:_snd_demo_wait)');
      lines.push('ext()');
      lines.push('loc:_snd_demo_wait');
      lines.push('dly(' + stepTicks + ')');
      lines.push('jmp(to:_snd_demo_loop)');
    } else {
      lines.push('; Playback is initialized. Continue with your program here.');
      lines.push('; Call _snd_tick once per ' + stepMs + ' ms step using psh(3) / jmp(to:_snd_tick).');
      lines.push('; When _snd_done becomes 1 (non-looping songs) stop calling it.');
    }
    return lines;
  }

  function estimatedPlayerConstants(packed) {
    // u16 pattern addresses use 2 register slots, each order index uses 1;
    // small mask/extract literals share roughly 20 slots. Used for warnings only.
    var uniquePatternAddresses = {};
    packed.order.forEach(function (idx) { uniquePatternAddresses[idx] = true; });
    return Object.keys(uniquePatternAddresses).length * 2 + packed.orderLength + 24;
  }

  function buildStandaloneProgram(project, packed, patternBase, dataBytes, ramRows, dataBase) {
    var lines = [];
    commentHeader(lines, 'Standalone song - ' + cleanComment(project.title), [
      'Step: ' + project.stepTicks + ' ticks (' + (project.stepTicks * MS_PER_TICK) + ' ms) | rows/pattern: ' + project.rowsPerPattern,
      'Order: ' + packed.orderLength + ' entries over ' + packed.patternCount + ' patterns | loop: ' + (project.loop ? 'yes' : 'no'),
      'Packed data (' + dataBytes.length + ' bytes) is embedded after ext()/bmp and loads with the binary.',
    ]);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('oclk(1) ; keep the song loop running between DLY waits');
    lines.push('');
    playerVariableLines(lines, projectUsesPatches(project));
    lines.push('');
    lines.push('; --- packed data is appended after EXT at the end of this file ---');
    lines.push('');
    var body = playerBodyLines(project, packed, 'standalone', patternBase, dataBase == null ? patternBase : dataBase);
    // Insert the skipped-if-data comment not needed; append body then EXT + BMP.
    for (var i = 0; i < body.length; i++) lines.push(body[i]);
    lines.push('');
    lines.push('; --- embedded song data (do not move or edit) ---');
    lines.push('ext()');
    var dataLine = 'bmp(1, 8, ' + Array.from(dataBytes).join(', ') + ')';
    lines.push(dataLine);
    return lines.join('\n') + '\n';
  }

  function buildRomPlayerProgram(project, packed, base, bank, romOffset, ramRows) {
    var lines = [];
    commentHeader(lines, 'Reusable song player - ' + cleanComment(project.title), [
      'Step: ' + project.stepTicks + ' ticks (' + (project.stepTicks * MS_PER_TICK) + ' ms) | rows/pattern: ' + project.rowsPerPattern,
      'Order: ' + packed.orderLength + ' entries over ' + packed.patternCount + ' patterns | loop: ' + (project.loop ? 'yes' : 'no'),
      'Paste this block before your program code. Its init runs once, then execution jumps over the routine.',
      'Data lives in ROM bank ' + bank + ' at offset ' + romOffset + ' (' + packed.bytes.length + ' bytes) and is copied to RAM ' + base + ' by ipt16.',
      'After reset, call _snd_tick once every ' + (project.stepTicks * MS_PER_TICK) + ' ms: psh(3) / jmp(to:_snd_tick).',
      'Tip: enable overclock (oclk(1) once at startup) so row steps do not drift behind the game loop.',
    ]);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    playerVariableLines(lines, projectUsesPatches(project));
    lines.push('');
    lines.push('; --- one-time init: load packed song data from ROM ---');
    lines.push('romb(' + bank + ')');
    lines.push('ipt16(' + romOffset + 'u16, ' + base + 'u16, ' + packed.bytes.length + 'u16)');
    lines.push('');
    var body = playerBodyLines(project, packed, 'player', base + packed.patternStreamOffset, base);
    for (var i = 0; i < body.length; i++) lines.push(body[i]);
    return lines.join('\n') + '\n';
  }

  function variableManifest(usesPatches) {
    var vars = usesPatches ? PLAYER_VARS.concat(PLAYER_PATCH_VARS) : PLAYER_VARS;
    return vars.map(function (v) {
      return { name: v.name, width: v.width, purpose: v.purpose };
    });
  }

  function songPlayerManifest(project, packed, base, patternBase, extraLabels, extraNotes) {
    var usesPatches = projectUsesPatches(project);
    return {
      data: manifestData(base, songSections(packed)),
      variables: variableManifest(usesPatches),
      labels: [
        { name: '_snd_tick', purpose: 'call with psh(3) / jmp(to:_snd_tick) once per step' },
        { name: '_snd_start', purpose: 'after init, execution continues here' },
      ].concat(extraLabels || []),
      notes: [
        'Packed data base: RAM ' + base + ' (0x' + hex(base) + '), ' + packed.bytes.length + ' bytes, ends at ' + (base + packed.bytes.length - 1) + ' (0x' + hex(base + packed.bytes.length - 1) + ').',
        'Pattern stream starts at RAM ' + patternBase + ' (0x' + hex(patternBase) + '); order table at +0, directory at +' + (1 + packed.orderLength) + ', stream at +' + packed.patternStreamOffset + '.',
        usesPatches
          ? 'Pattern stream format: event mask + wave-change mask + patch-change mask (each bits 0-4), then per active channel pitch ((oct<<4)|note), duration, optional wave, optional patch.'
          : 'Pattern stream format: event mask + wave-change mask (each bits 0-4), then per active channel pitch ((oct<<4)|note), duration, optional wave.',
        'Every pattern entry resets channels 0-4 to project default waves (' + project.channelWaves.join(', ') + ')' + (usesPatches ? ' and default patches (' + project.channelPatches.join(', ') + ').' : '.'),
      ].concat(usesPatches ? [
        'Shared preset table starts at RAM ' + (base + packed.presetTableOffset) + ' (0x' + hex(base + packed.presetTableOffset) + '), ' + packed.presetTableLength + ' bytes.',
      ] : []).concat(extraNotes || []),
    };
  }

  function buildSongData(project, options) {
    options = options || {};
    var packed;
    try { packed = packSong(project); } catch (e) { return { ok: false, error: e.message }; }
    var exp = project.export;
    var base = asInt(options.base != null ? options.base : exp.songBase, exp.songBase, 0, 65535);
    var bank = asInt(options.bank != null ? options.bank : exp.songBank, exp.songBank, 0, 255);
    var romOffset = asInt(options.romOffset != null ? options.romOffset : exp.songRomOffset, exp.songRomOffset, 0, 65535);
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var ramRows = requiredRamRows(end);
    var lines = [];
    commentHeader(lines, 'Song data-only export - ' + cleanComment(project.title), [
      'Data block: ' + bytes.length + ' bytes | RAM base: ' + base + ' (0x' + hex(base) + ') | ROM: bank ' + bank + ' offset ' + romOffset + ' (0x' + hex(romOffset) + ')',
      'Layout: order table, pattern directory, packed pattern stream. See manifest in the editor.',
    ]);
    lines.push('');
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('; Loader only - pair this with your own playback routine.');
    lines.push('romb(' + bank + ')');
    lines.push('ipt16(' + romOffset + 'u16, ' + base + 'u16, ' + bytes.length + 'u16)');
    var romText;
    try {
      romText = encodeBsrom(bytes, { bank: bank, offset: romOffset, comment: 'Sound Studio song data - ' + project.title });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    var patternBase = base + packed.patternStreamOffset;
    var notes = [
      'ROM placement: bank ' + bank + ', offset ' + romOffset + '..' + (romOffset + bytes.length - 1) + '. Download the .bsrom and import it in the emulator or ROM Editor.',
      'Loader copies ' + bytes.length + ' bytes to RAM ' + base + '..' + (end - 1) + '.',
      'Pattern stream starts at RAM ' + patternBase + ' (0x' + hex(patternBase) + ').',
      'Song data layout: order length at +0, order entries at +1, pattern count at +' + (1 + packed.orderLength) + ', ' + (packed.patternCount + 1) + ' offsets at +' + (2 + packed.orderLength) + ', pattern stream at +' + packed.patternStreamOffset + '.',
      projectUsesPatches(project)
        ? 'Pattern stream format: event mask + wave-change mask + patch-change mask (each bits 0-4), then per active channel pitch ((oct<<4)|note), duration, optional wave, optional patch. Preset table follows the pattern stream at +' + packed.presetTableOffset + ' (' + packed.presetTableLength + ' bytes).'
        : 'Pattern stream format: event mask + wave-change mask (each bits 0-4), then per active channel pitch ((oct<<4)|note), duration, optional wave. Each pattern starts on project default waves.',
    ];
    return {
      ok: true,
      kind: 'song-data',
      title: 'Song data + loader',
      text: lines.join('\n') + '\n',
      binary: bytes,
      romText: romText,
      filename: slugify(project.title, 'song') + '-song-data.bs',
      binaryFilename: slugify(project.title, 'song') + '-song-data.bin',
      romFilename: slugify(project.title, 'song') + '-song-data.bsrom',
      manifest: {
        data: manifestData(base, songSections(packed)),
        variables: [],
        labels: [],
        notes: notes,
      },
      warnings: romPlacementWarnings('Song', base, bytes.length, bank, romOffset),
      summary: {
        dataBytes: bytes.length,
        ramBase: base,
        ramEnd: end - 1,
        romBank: bank,
        romOffset: romOffset,
        patternCount: packed.patternCount,
        orderLength: packed.orderLength,
        patternStreamOffset: packed.patternStreamOffset,
        patternAddresses: packed.patterns.map(function (p) {
          return { index: p.index, name: p.name, address: patternBase + p.offset, length: p.length };
        }),
        ramRows: ramRows,
      },
    };
  }

  function buildSongPlayer(project, options) {
    options = options || {};
    var packed;
    try { packed = packSong(project); } catch (e) { return { ok: false, error: e.message }; }
    var exp = project.export;
    var base = asInt(options.base != null ? options.base : exp.songBase, exp.songBase, 0, 65535);
    var bank = asInt(options.bank != null ? options.bank : exp.songBank, exp.songBank, 0, 255);
    var romOffset = asInt(options.romOffset != null ? options.romOffset : exp.songRomOffset, exp.songRomOffset, 0, 65535);
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var ramRows = requiredRamRows(end);
    var text = buildRomPlayerProgram(project, packed, base, bank, romOffset, ramRows);
    var romText;
    try {
      romText = encodeBsrom(bytes, { bank: bank, offset: romOffset, comment: 'Sound Studio song data - ' + project.title });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    var warnings = romPlacementWarnings('Song', base, bytes.length, bank, romOffset);
    var est = estimatedPlayerConstants(packed);
    if (est > 225) warnings.push('This song uses many patterns/order entries; Bscript literal constants may exhaust the 256-register limit when compiled. If that happens, shorten the order list or use the data-only export.');
    var patternBase = base + packed.patternStreamOffset;
    return {
      ok: true,
      kind: 'song-player',
      title: 'Reusable song player',
      text: text,
      binary: bytes,
      romText: romText,
      filename: slugify(project.title, 'song') + '-player.bs',
      binaryFilename: slugify(project.title, 'song') + '-song-data.bin',
      romFilename: slugify(project.title, 'song') + '-song-data.bsrom',
      manifest: songPlayerManifest(project, packed, base, patternBase, [], [
        'ROM placement: bank ' + bank + ', offset ' + romOffset + '..' + (romOffset + bytes.length - 1) + '. Import the .bsrom before running.',
      ]),
      warnings: warnings,
      summary: {
        dataBytes: bytes.length,
        ramBase: base,
        ramEnd: end - 1,
        romBank: bank,
        romOffset: romOffset,
        patternCount: packed.patternCount,
        orderLength: packed.orderLength,
        patternStreamOffset: packed.patternStreamOffset,
        patternAddresses: packed.patterns.map(function (p) {
          return { index: p.index, name: p.name, address: patternBase + p.offset, length: p.length };
        }),
        stepTicks: project.stepTicks,
        stepMs: project.stepTicks * MS_PER_TICK,
        ramRows: ramRows,
      },
    };
  }

  function placeholderData(length) {
    var out = new Array(length);
    for (var i = 0; i < length; i++) out[i] = 0;
    return out;
  }

  async function buildSongStandalone(project) {
    var packed;
    try { packed = packSong(project); } catch (e) { return { ok: false, error: e.message }; }
    var bytes = packed.bytes;
    var data = Array.from(bytes);
    var dataLen = data.length;
    var ramRows = 128;
    var attempts = 0;

    while (attempts < 8) {
      attempts++;
      // Pass A: measure the assembled program with the same data length and a
      // non-zero placeholder pattern base (zero initializers are omitted).
      var placeholder = placeholderData(dataLen);
      var passA = buildStandaloneProgram(project, packed, 1, placeholder, ramRows);
      var asmA;
      try {
        asmA = await assembleBscript(passA);
      } catch (e) {
        return { ok: false, error: 'Bscript compiler rejected the generated player: ' + e.message };
      }
      var totalA = asmA.bytes.length;
      if (totalA > ramRows * 32 && ramRows < 2048) {
        ramRows = Math.min(2048, Math.ceil(totalA / 32));
        continue;
      }
      if (totalA > 2048 * 32) return { ok: false, error: 'Generated song program is larger than the emulator\'s 64 KB RAM limit.' };
      var dataStart = totalA - dataLen;
      if (dataStart < 0) return { ok: false, error: 'Could not locate embedded song data in the generated program.' };
      var patternBase = dataStart + packed.patternStreamOffset;

      // Pass B: write real pattern addresses and real embedded data.
      var program = buildStandaloneProgram(project, packed, patternBase, data, ramRows, dataStart);
      var asmB;
      try {
        asmB = await assembleBscript(program);
      } catch (e) {
        return { ok: false, error: 'Bscript compiler rejected the generated player: ' + e.message };
      }
      var totalB = asmB.bytes.length;
      if (totalB > ramRows * 32 && ramRows < 2048) {
        ramRows = Math.min(2048, Math.ceil(totalB / 32));
        continue;
      }
      if (totalB > 2048 * 32) return { ok: false, error: 'Generated song program is larger than the emulator\'s 64 KB RAM limit.' };
      var measured = totalB - dataLen;
      if (measured !== dataStart) {
        // Code size shifted (for example, a ramh16 threshold); retry so both
        // passes agree on where the data begins.
        continue;
      }
      var tailOk = true;
      for (var i = 0; i < dataLen; i++) {
        if (asmB.bytes[dataStart + i] !== data[i]) { tailOk = false; break; }
      }
      if (!tailOk) return { ok: false, error: 'Internal verification failed: embedded song data did not match the packed bytes.' };
      var warnings = [];
      var end = totalB;
      if (end > 4096) warnings.push('Program + data is ' + end + ' bytes; the program includes ramh16(' + ramRows + 'u16) to expand RAM.');
      var est = estimatedPlayerConstants(packed);
      if (est > 225) warnings.push('This song uses many patterns/order entries; if compilation fails with a register-limit error, shorten the order list or use the reusable/data export.');
      var manifest = songPlayerManifest(project, packed, dataStart, patternBase, [], [
        'Packed data is embedded after ext() at RAM ' + dataStart + '..' + (dataStart + dataLen - 1) + '.',
        'Installed program size: ' + totalB + ' bytes; RAM rows used: ' + ramRows + ' (' + (ramRows * 32) + ' bytes).',
      ]);
      return {
        ok: true,
        kind: 'song-standalone',
        title: 'Standalone song program',
        text: program,
        binary: asmB.bytes,
        romText: null,
        filename: slugify(project.title, 'song') + '-standalone.bs',
        binaryFilename: slugify(project.title, 'song') + '-standalone.bin',
        manifest: manifest,
        warnings: warnings,
        summary: {
          programBytes: totalB,
          dataStart: dataStart,
          dataBytes: dataLen,
          patternBase: patternBase,
          patternCount: packed.patternCount,
          orderLength: packed.orderLength,
          patternStreamOffset: packed.patternStreamOffset,
          patternAddresses: packed.patterns.map(function (p) {
            return { index: p.index, name: p.name, address: patternBase + p.offset, length: p.length };
          }),
          stepTicks: project.stepTicks,
          stepMs: project.stepTicks * MS_PER_TICK,
          ramRows: ramRows,
          ramBytes: ramRows * 32,
        },
      };
    }
    return { ok: false, error: 'Could not stabilize the generated program size while embedding data. Try the reusable player export.' };
  }

  // ---------------------------------------------------------------------------
  // Non-blocking SFX scheduler / priority mixer
  // ---------------------------------------------------------------------------

  /* Scheduler data block layout (self-contained, copied from ROM by ipt16):
   *   +0                 sfx count (u8)
   *   per SFX:          priority (u8), eventCount (u8), then eventCount records
   *   each event:       delay, channel, (octave<<4)|note, duration, wave (5 bytes)
   * Events are sorted by delay (stable). Wave is resolved to 0..4.
   * Runtime channel state (10 bytes in RAM after this block): 5 remaining-tick
   * counters followed by 5 owner priorities.
   */
  function packSfxScheduler(project) {
    var bytes = [project.sfx.length];
    var entries = [];
    var totalEvents = 0;
    project.sfx.forEach(function (sfx, index) {
      var events = [];
      var ordered = sfx.events.map(function (ev, idx) { return { ev: ev, idx: idx }; });
      ordered.sort(function (a, b) {
        if (a.ev.delay !== b.ev.delay) return a.ev.delay - b.ev.delay;
        return a.idx - b.idx;
      });
      ordered.forEach(function (item) { events.push(item.ev); });
      if (events.length > 255) {
        throw new Error('SFX "' + sfx.name + '" has ' + events.length + ' events; the non-blocking scheduler supports at most 255 events per effect.');
      }
      var priority = asInt(sfx.priority, DEFAULT_PRIORITY, 0, 255);
      var offset = bytes.length;
      bytes.push(priority, events.length);
      events.forEach(function (ev) {
        var wave = ev.wave == null ? project.channelWaves[ev.channel] : ev.wave;
        bytes.push(ev.delay, ev.channel, (ev.octave << 4) | ev.note, ev.duration, wave);
        if (projectUsesPatches(project)) bytes.push(eventPatch(project, ev.channel, ev.patch));
      });
      entries.push({
        index: index,
        id: sfx.id,
        name: sfx.name,
        priority: priority,
        offset: offset,
        length: bytes.length - offset,
        eventCount: events.length,
      });
      totalEvents += events.length;
    });
    var presetTableOffset = bytes.length;
    var presetTableLength = 0;
    if (projectUsesPatches(project)) {
      var presetTable = packPresetTable(project);
      presetTableLength = presetTable.length;
      for (var pb = 0; pb < presetTable.length; pb++) bytes.push(presetTable[pb]);
    }
    if (bytes.length > 65535) throw new Error('Scheduler SFX data is too large (maximum 65535 bytes).');
    return {
      bytes: Uint8Array.from(bytes),
      count: project.sfx.length,
      entries: entries,
      totalEvents: totalEvents,
      eventBytes: projectUsesPatches(project) ? 6 : 5,
      usesPatches: projectUsesPatches(project),
      presetTableOffset: presetTableOffset,
      presetTableLength: presetTableLength,
    };
  }

  var SCHEDULER_VARS = [
    { name: '_snd_sfx_id', width: 'u8', init: '0', purpose: 'public: SFX index passed to _snd_sfx_play (0..count-1)' },
    { name: '_snd_sfx_flag', width: 'u8', purpose: 'comparison/timing scratch flag' },
    { name: '_snd_sfx_step', width: 'u8', purpose: '10 ms ticks elapsed since the last scheduler tick (capped at 32)' },
    { name: '_snd_sfx_idx', width: 'u8', purpose: 'record-scan index' },
    { name: '_snd_sfx_left', width: 'u8', purpose: 'record-scan event count scratch' },
    { name: '_snd_sfx_newprio', width: 'u8', purpose: 'priority of the requested effect' },
    { name: '_snd_sfx_newleft', width: 'u8', purpose: 'event count of the requested effect' },
    { name: '_snd_sfx_lowprio', width: 'u8', purpose: 'lowest active slot priority' },
    { name: '_snd_sfx_lowslot', width: 'u8', purpose: 'lowest active slot index' },
    { name: '_snd_sfx_ci', width: 'u8', purpose: 'channel scratch loop counter' },
    { name: '_snd_sfx_chrem', width: 'u8', purpose: 'channel countdown/ownership scratch' },
    { name: '_snd_sfx_chprio', width: 'u8', purpose: 'priority of the channel owner scratch' },
    { name: '_snd_sfx_ev_delay', width: 'u8', purpose: 'current event delay byte' },
    { name: '_snd_sfx_ev_ch', width: 'u8', purpose: 'current event channel byte' },
    { name: '_snd_sfx_ev_pitch', width: 'u8', purpose: 'current event packed pitch byte' },
    { name: '_snd_sfx_ev_dur', width: 'u8', purpose: 'current event duration byte' },
    { name: '_snd_sfx_ev_wave', width: 'u8', purpose: 'current event wave byte' },
    { name: '_snd_sfx_note', width: 'u8', purpose: 'decoded note for sndc' },
    { name: '_snd_sfx_oct', width: 'u8', purpose: 'decoded octave for sndc' },
    { name: '_snd_sfx_room', width: 'u8', purpose: 'elapsed-tick saturation scratch' },
    { name: '_snd_sfx_255', width: 'u8', init: '255', purpose: 'constant 255' },
  ];
  for (var svi = 0; svi < SCHEDULER_VOICES; svi++) {
    SCHEDULER_VARS.push(
      { name: '_snd_sfx_s' + svi + '_left', width: 'u8', purpose: 'slot ' + svi + ' remaining events (0 = free)' },
      { name: '_snd_sfx_s' + svi + '_prio', width: 'u8', purpose: 'slot ' + svi + ' effect priority' },
      { name: '_snd_sfx_s' + svi + '_elapsed', width: 'u8', purpose: 'slot ' + svi + ' elapsed 10 ms ticks' }
    );
  }
  [
    { name: '_snd_sfx_now', width: 'u16', purpose: 'TIME16 reading (ms)' },
    { name: '_snd_sfx_last', width: 'u16', purpose: 'previous TIME16 reading (ms)' },
    { name: '_snd_sfx_acc', width: 'u16', purpose: 'accumulated milliseconds before 10 ms tick conversion' },
    { name: '_snd_sfx_delta', width: 'u16', purpose: 'elapsed milliseconds since previous tick call' },
    { name: '_snd_sfx_scan', width: 'u16', purpose: 'record/event scan pointer' },
    { name: '_snd_sfx_chbase', width: 'u16', purpose: 'RAM base of the 10-byte channel ownership state' },
    { name: '_snd_sfx_chptr', width: 'u16', purpose: 'channel state pointer scratch' },
    { name: '_snd_sfx_chprioptr', width: 'u16', purpose: 'channel owner-priority pointer scratch' },
    { name: '_snd_sfx_max16', width: 'u16', init: '65535u16', purpose: 'constant 65535' },
    { name: '_snd_sfx_one16', width: 'u16', init: '1u16', purpose: 'constant 1' },
    { name: '_snd_sfx_ten16', width: 'u16', init: '10u16', purpose: 'constant 10' },
    { name: '_snd_sfx_five16', width: 'u16', init: '5u16', purpose: 'constant 5' },
  ].forEach(function (v) { SCHEDULER_VARS.push(v); });
  for (var svj = 0; svj < SCHEDULER_VOICES; svj++) {
    SCHEDULER_VARS.push({ name: '_snd_sfx_s' + svj + '_ptr', width: 'u16', purpose: 'slot ' + svj + ' next event pointer' });
  }

  var SCHEDULER_PATCH_VARS = [
    { name: '_snd_sfx_ev_patch', width: 'u8', purpose: 'current event patch byte' },
  ];

  function schedulerVars(usesPatches) {
    if (!usesPatches) return SCHEDULER_VARS;
    var insertAt = 0;
    for (var i = 0; i < SCHEDULER_VARS.length; i++) {
      if (SCHEDULER_VARS[i].name === '_snd_sfx_ev_wave') { insertAt = i + 1; break; }
    }
    return SCHEDULER_VARS.slice(0, insertAt).concat(SCHEDULER_PATCH_VARS, SCHEDULER_VARS.slice(insertAt));
  }

  function schedulerVariableLines(lines, usesPatches) {
    schedulerVars(usesPatches).forEach(function (v) {
      var is16 = v.width === 'u16';
      var init = v.init != null ? v.init : (is16 ? '0u16' : '0');
      lines.push('var ' + v.name + (is16 ? ':u16' : '') + ' = ' + init);
    });
  }

  function buildSfxSchedulerProgram(project, packed, base, bank, romOffset, stateBase, ramRows) {
    var lines = [];
    var evBytes = packed.eventBytes || 5;
    var usesPatches = !!packed.usesPatches;
    commentHeader(lines, 'Non-blocking SFX scheduler + priority mixer - ' + cleanComment(project.title), [
      'Play an effect: set _snd_sfx_id to its index (0..' + (packed.count - 1) + ') then psh(3) / jmp(to:_snd_sfx_play).',
      'Call once per frame: psh(3) / jmp(to:_snd_sfx_tick). No DLY; timing comes from TIME16 in 10 ms ticks.',
      'Priority 0..255: higher wins. Up to ' + SCHEDULER_VOICES + ' active slots; when full, the lowest-priority slot is replaced if the new priority is >= it.',
      'Channel guard: a due event is dropped while its channel is still sounding for a higher-priority effect.',
      'Data: ' + packed.bytes.length + ' bytes at RAM ' + base + ' (ROM bank ' + bank + ', offset ' + romOffset + ') | state: ' + SCHEDULER_STATE_BYTES + ' bytes at RAM ' + stateBase + '.',
      'Paste this block before your program; its init runs once and jumps to _snd_sfx_start.',
    ]);
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('');
    schedulerVariableLines(lines, usesPatches);
    lines.push('');
    lines.push('; --- one-time init: copy data from ROM and clear channel state ---');
    lines.push('romb(' + bank + ')');
    lines.push('ipt16(' + romOffset + 'u16, ' + base + 'u16, ' + packed.bytes.length + 'u16)');
    if (usesPatches) lines.push('ptab(' + (base + packed.presetTableOffset) + ')');
    lines.push('_snd_sfx_chbase = ' + stateBase + 'u16');
    lines.push('_snd_sfx_chptr = ' + stateBase + 'u16');
    lines.push('_snd_sfx_ci = 0');
    lines.push('loc:_snd_sfx_init_loop');
    lines.push('put16(0, _snd_sfx_chptr)');
    lines.push('inc16(_snd_sfx_chptr)');
    lines.push('inc(_snd_sfx_ci)');
    lines.push('lth(_snd_sfx_ci, ' + SCHEDULER_STATE_BYTES + ', to:_snd_sfx_init_loop)');
    lines.push('time16(_snd_sfx_last)');
    lines.push('jmp(to:_snd_sfx_start)');
    lines.push('');

    // --- play routine ---
    lines.push('; --- request an SFX by index; respects priority and slot availability ---');
    lines.push('loc:_snd_sfx_play');
    lines.push('ret16(' + base + 'u16, _snd_sfx_idx)');
    lines.push('lth(_snd_sfx_id, _snd_sfx_idx, to:_snd_sfx_id_ok)');
    lines.push('jmp(to:_snd_sfx_return)');
    lines.push('loc:_snd_sfx_id_ok');
    lines.push('_snd_sfx_scan = ' + (base + 1) + 'u16');
    lines.push('_snd_sfx_idx = 0');
    lines.push('loc:_snd_sfx_scan_loop');
    lines.push('eql(_snd_sfx_idx, _snd_sfx_id, to:_snd_sfx_found)');
    lines.push('inc16(_snd_sfx_scan)');
    lines.push('ret16(_snd_sfx_scan, _snd_sfx_left)');
    lines.push('inc16(_snd_sfx_scan)');
    lines.push('loc:_snd_sfx_skip_events');
    lines.push('eql(_snd_sfx_left, 0, to:_snd_sfx_skip_done)');
    for (var sb = 0; sb < evBytes; sb++) lines.push('inc16(_snd_sfx_scan)');
    lines.push('dec(_snd_sfx_left)');
    lines.push('jmp(to:_snd_sfx_skip_events)');
    lines.push('loc:_snd_sfx_skip_done');
    lines.push('inc(_snd_sfx_idx)');
    lines.push('jmp(to:_snd_sfx_scan_loop)');
    lines.push('loc:_snd_sfx_found');
    lines.push('ret16(_snd_sfx_scan, _snd_sfx_newprio)');
    lines.push('inc16(_snd_sfx_scan)');
    lines.push('ret16(_snd_sfx_scan, _snd_sfx_newleft)');
    lines.push('inc16(_snd_sfx_scan)');
    lines.push('eql(_snd_sfx_newleft, 0, to:_snd_sfx_return)');
    lines.push('eql(_snd_sfx_s0_left, 0, to:_snd_sfx_use0)');
    lines.push('eql(_snd_sfx_s1_left, 0, to:_snd_sfx_use1)');
    lines.push('eql(_snd_sfx_s2_left, 0, to:_snd_sfx_use2)');
    lines.push('eql(_snd_sfx_s3_left, 0, to:_snd_sfx_use3)');
    lines.push('_snd_sfx_lowprio = _snd_sfx_s0_prio');
    lines.push('_snd_sfx_lowslot = 0');
    lines.push('lth(_snd_sfx_s1_prio, _snd_sfx_lowprio, to:_snd_sfx_low1)');
    lines.push('jmp(to:_snd_sfx_chk2)');
    lines.push('loc:_snd_sfx_low1');
    lines.push('_snd_sfx_lowprio = _snd_sfx_s1_prio');
    lines.push('_snd_sfx_lowslot = 1');
    lines.push('loc:_snd_sfx_chk2');
    lines.push('lth(_snd_sfx_s2_prio, _snd_sfx_lowprio, to:_snd_sfx_low2)');
    lines.push('jmp(to:_snd_sfx_chk3)');
    lines.push('loc:_snd_sfx_low2');
    lines.push('_snd_sfx_lowprio = _snd_sfx_s2_prio');
    lines.push('_snd_sfx_lowslot = 2');
    lines.push('loc:_snd_sfx_chk3');
    lines.push('lth(_snd_sfx_s3_prio, _snd_sfx_lowprio, to:_snd_sfx_low3)');
    lines.push('jmp(to:_snd_sfx_low_done)');
    lines.push('loc:_snd_sfx_low3');
    lines.push('_snd_sfx_lowprio = _snd_sfx_s3_prio');
    lines.push('_snd_sfx_lowslot = 3');
    lines.push('loc:_snd_sfx_low_done');
    lines.push('lth(_snd_sfx_newprio, _snd_sfx_lowprio, to:_snd_sfx_return)');
    lines.push('eql(_snd_sfx_lowslot, 0, to:_snd_sfx_use0)');
    lines.push('eql(_snd_sfx_lowslot, 1, to:_snd_sfx_use1)');
    lines.push('eql(_snd_sfx_lowslot, 2, to:_snd_sfx_use2)');
    lines.push('jmp(to:_snd_sfx_use3)');
    for (var ui = 0; ui < SCHEDULER_VOICES; ui++) {
      lines.push('loc:_snd_sfx_use' + ui);
      lines.push('_snd_sfx_s' + ui + '_prio = _snd_sfx_newprio');
      lines.push('_snd_sfx_s' + ui + '_left = _snd_sfx_newleft');
      lines.push('_snd_sfx_s' + ui + '_elapsed = 0');
      lines.push('_snd_sfx_s' + ui + '_ptr = _snd_sfx_scan');
      lines.push('jmp(to:_snd_sfx_return)');
    }
    lines.push('');

    // --- tick routine ---
    lines.push('; --- advance by elapsed TIME16 milliseconds; call once per frame ---');
    lines.push('loc:_snd_sfx_tick');
    lines.push('time16(_snd_sfx_now)');
    lines.push('gth16(_snd_sfx_now, _snd_sfx_last, _snd_sfx_flag)');
    lines.push('eql(_snd_sfx_flag, 1, to:_snd_sfx_tick_nowrap)');
    lines.push('eql16(_snd_sfx_now, _snd_sfx_last, _snd_sfx_flag)');
    lines.push('eql(_snd_sfx_flag, 1, to:_snd_sfx_tick_same)');
    lines.push('sub16(_snd_sfx_max16, _snd_sfx_last, _snd_sfx_delta)');
    lines.push('add16(_snd_sfx_delta, _snd_sfx_now, _snd_sfx_delta)');
    lines.push('add16(_snd_sfx_delta, _snd_sfx_one16, _snd_sfx_delta)');
    lines.push('jmp(to:_snd_sfx_tick_got)');
    lines.push('loc:_snd_sfx_tick_nowrap');
    lines.push('sub16(_snd_sfx_now, _snd_sfx_last, _snd_sfx_delta)');
    lines.push('jmp(to:_snd_sfx_tick_got)');
    lines.push('loc:_snd_sfx_tick_same');
    lines.push('_snd_sfx_delta = 0u16');
    lines.push('loc:_snd_sfx_tick_got');
    lines.push('_snd_sfx_last = _snd_sfx_now');
    lines.push('add16(_snd_sfx_acc, _snd_sfx_delta, _snd_sfx_acc)');
    lines.push('_snd_sfx_step = 0');
    lines.push('loc:_snd_sfx_tick_count');
    lines.push('lth16(_snd_sfx_acc, _snd_sfx_ten16, _snd_sfx_flag)');
    lines.push('eql(_snd_sfx_flag, 1, to:_snd_sfx_tick_counted)');
    lines.push('sub16(_snd_sfx_acc, _snd_sfx_ten16, _snd_sfx_acc)');
    lines.push('inc(_snd_sfx_step)');
    lines.push('lth(_snd_sfx_step, 32, to:_snd_sfx_tick_count)');
    lines.push('_snd_sfx_acc = 0u16');
    lines.push('loc:_snd_sfx_tick_counted');
    lines.push('eql(_snd_sfx_step, 0, to:_snd_sfx_return)');
    lines.push('; decrement channel ownership timers');
    lines.push('_snd_sfx_chptr = _snd_sfx_chbase');
    lines.push('_snd_sfx_ci = 0');
    lines.push('loc:_snd_sfx_chdec_loop');
    lines.push('ret16(_snd_sfx_chptr, _snd_sfx_chrem)');
    lines.push('sub(_snd_sfx_chrem, _snd_sfx_step, _snd_sfx_chrem)');
    lines.push('put16(_snd_sfx_chrem, _snd_sfx_chptr)');
    lines.push('inc16(_snd_sfx_chptr)');
    lines.push('inc(_snd_sfx_ci)');
    lines.push('lth(_snd_sfx_ci, 5, to:_snd_sfx_chdec_loop)');
    for (var si = 0; si < SCHEDULER_VOICES; si++) {
      var pre = '_snd_sfx_s' + si;
      var left = pre + '_left';
      var prio = pre + '_prio';
      var elapsed = pre + '_elapsed';
      var ptr = pre + '_ptr';
      lines.push('');
      lines.push('; --- slot ' + si + ' ---');
      lines.push('eql(' + left + ', 0, to:' + pre + '_end)');
      lines.push('sub(_snd_sfx_255, ' + elapsed + ', _snd_sfx_room)');
      lines.push('gth(_snd_sfx_step, _snd_sfx_room, to:' + pre + '_saturate)');
      lines.push('add(_snd_sfx_step, ' + elapsed + ', ' + elapsed + ')');
      lines.push('jmp(to:' + pre + '_events)');
      lines.push('loc:' + pre + '_saturate');
      lines.push(elapsed + ' = 255');
      lines.push('loc:' + pre + '_events');
      lines.push('eql(' + left + ', 0, to:' + pre + '_end)');
      lines.push('ret16(' + ptr + ', _snd_sfx_ev_delay)');
      lines.push('lth(' + elapsed + ', _snd_sfx_ev_delay, to:' + pre + '_end)');
      lines.push('inc16(' + ptr + ')');
      lines.push('ret16(' + ptr + ', _snd_sfx_ev_ch)');
      lines.push('inc16(' + ptr + ')');
      lines.push('ret16(' + ptr + ', _snd_sfx_ev_pitch)');
      lines.push('inc16(' + ptr + ')');
      lines.push('ret16(' + ptr + ', _snd_sfx_ev_dur)');
      lines.push('inc16(' + ptr + ')');
      lines.push('ret16(' + ptr + ', _snd_sfx_ev_wave)');
      lines.push('inc16(' + ptr + ')');
      if (usesPatches) {
        lines.push('ret16(' + ptr + ', _snd_sfx_ev_patch)');
        lines.push('inc16(' + ptr + ')');
      }
      lines.push('dec(' + left + ')');
      lines.push('_snd_sfx_chptr = _snd_sfx_chbase');
      lines.push('_snd_sfx_ci = 0');
      lines.push('loc:' + pre + '_chwalk');
      lines.push('eql(_snd_sfx_ci, _snd_sfx_ev_ch, to:' + pre + '_chfound)');
      lines.push('inc16(_snd_sfx_chptr)');
      lines.push('inc(_snd_sfx_ci)');
      lines.push('jmp(to:' + pre + '_chwalk)');
      lines.push('loc:' + pre + '_chfound');
      lines.push('add16(_snd_sfx_chptr, _snd_sfx_five16, _snd_sfx_chprioptr)');
      lines.push('ret16(_snd_sfx_chptr, _snd_sfx_chrem)');
      lines.push('eql(_snd_sfx_chrem, 0, to:' + pre + '_play)');
      lines.push('ret16(_snd_sfx_chprioptr, _snd_sfx_chprio)');
      lines.push('gth(_snd_sfx_chprio, ' + prio + ', to:' + pre + '_events)');
      lines.push('loc:' + pre + '_play');
      lines.push('wave(_snd_sfx_ev_ch, _snd_sfx_ev_wave)');
      if (usesPatches) lines.push('patch(_snd_sfx_ev_ch, _snd_sfx_ev_patch)');
      lines.push('and(_snd_sfx_ev_pitch, 15, _snd_sfx_note)');
      lines.push('div(_snd_sfx_ev_pitch, 16, _snd_sfx_oct)');
      lines.push('sndc(_snd_sfx_ev_ch, _snd_sfx_note, _snd_sfx_oct, _snd_sfx_ev_dur)');
      lines.push('put16(_snd_sfx_ev_dur, _snd_sfx_chptr)');
      lines.push('put16(' + prio + ', _snd_sfx_chprioptr)');
      lines.push('jmp(to:' + pre + '_events)');
      lines.push('loc:' + pre + '_end');
    }
    lines.push('');
    lines.push('loc:_snd_sfx_return');
    lines.push('pop()');
    lines.push('');
    lines.push('loc:_snd_sfx_start');
    lines.push('; --- continue with your program here ---');
    lines.push('; Example:');
    lines.push(';   _snd_sfx_id = 0');
    lines.push(';   psh(3)');
    lines.push(';   jmp(to:_snd_sfx_play)');
    lines.push('; Call once per frame:');
    lines.push(';   psh(3)');
    lines.push(';   jmp(to:_snd_sfx_tick)');
    return lines.join('\n') + '\n';
  }

  function buildSfxScheduler(project, options) {
    options = options || {};
    if (!project.sfx.length) return { ok: false, error: 'The SFX bank is empty. Add an SFX entry first.' };
    var packed;
    try { packed = packSfxScheduler(project); } catch (e) { return { ok: false, error: e.message }; }
    var exp = project.export;
    var base = asInt(options.base != null ? options.base : exp.sfxBase, exp.sfxBase, 0, 65535);
    var bank = asInt(options.bank != null ? options.bank : exp.sfxBank, exp.sfxBank, 0, 255);
    var romOffset = asInt(options.romOffset != null ? options.romOffset : exp.sfxRomOffset, exp.sfxRomOffset, 0, 65535);
    var bytes = packed.bytes;
    var end = base + bytes.length;
    var stateBase = end;
    var stateEnd = stateBase + SCHEDULER_STATE_BYTES;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (stateEnd > 65536) return { ok: false, error: 'RAM base ' + base + ' + data ' + bytes.length + ' bytes + ' + SCHEDULER_STATE_BYTES + ' state bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var ramRows = requiredRamRows(stateEnd);
    var romText;
    try {
      romText = encodeBsrom(bytes, { bank: bank, offset: romOffset, comment: 'Sound Studio SFX scheduler data - ' + project.title });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    var text = buildSfxSchedulerProgram(project, packed, base, bank, romOffset, stateBase, ramRows);
    var warnings = romPlacementWarnings('SFX scheduler', base, bytes.length, bank, romOffset);
    if (end <= 4096 && stateEnd > 4096) {
      warnings.push('SFX scheduler channel state ends at RAM byte ' + (stateEnd - 1) + ', beyond the default 4 KB; the snippet includes ramh16(' + ramRows + 'u16).');
    }
    var musicHits = 0;
    project.sfx.forEach(function (sfx) {
      sfx.events.forEach(function (ev) {
        if (project.channelRoles[ev.channel] === 'music') musicHits++;
      });
    });
    if (musicHits) {
      warnings.push(musicHits + ' SFX event' + (musicHits === 1 ? '' : 's') + ' use channel' + (musicHits === 1 ? ' marked' : 's marked') + ' Music; mark dedicated SFX channels in the channel map or only play them while those voices are free.');
    }
    var evBytes = packed.eventBytes || 5;
    var usesPatches = !!packed.usesPatches;
    var dataList = [{ section: 'SFX scheduler records (priority, event count, ' + evBytes + '-byte events' + (usesPatches ? ' + preset table' : '') + ')', offset: 0, length: bytes.length }];
    packed.entries.forEach(function (e) {
      dataList.push({
        section: 'SFX "' + e.name + '" (priority ' + e.priority + ', ' + e.eventCount + ' events)',
        offset: e.offset,
        length: e.length,
      });
    });
    var notes = [
      'ROM placement: bank ' + bank + ', offset ' + romOffset + '..' + (romOffset + bytes.length - 1) + '. Download the .bsrom and import it in the emulator or ROM Editor.',
      'Loader copies ' + bytes.length + ' bytes to RAM ' + base + '..' + (end - 1) + ', then clears ' + SCHEDULER_STATE_BYTES + ' bytes of channel state at RAM ' + stateBase + '..' + (stateEnd - 1) + '.',
      'Data layout: count at +0, then per SFX: priority (u8), eventCount (u8), then eventCount records of [delay, channel, (octave<<4)|note, duration, wave' + (usesPatches ? ', patch' : '') + ']. Events sorted by delay.' + (usesPatches ? ' Shared preset table follows the SFX records at +' + packed.presetTableOffset + ' (' + packed.presetTableLength + ' bytes).' : ''),
      'Pure non-blocking scheduler: no DLY in the generated routines. _snd_sfx_tick uses TIME16 to convert real elapsed milliseconds to 10 ms ticks and caps a single call at 32 ticks.',
      'Priority 0..255 (higher wins). Up to ' + SCHEDULER_VOICES + ' concurrent effect slots. When all slots are busy, the lowest-priority slot is replaced if the requested priority >= it; lower requests are dropped.',
      'Channel ownership guard: while a channel is still sounding for a higher-priority effect, a lower-priority due event on that same channel is skipped. Equal or higher priority events take the channel.',
      'Call _snd_sfx_play after setting _snd_sfx_id; call _snd_sfx_tick once per frame. Both use the psh(3) / jmp(to:...) + pop() call idiom.',
    ];
    return {
      ok: true,
      kind: 'sfx-scheduler',
      title: 'Non-blocking SFX scheduler',
      text: text,
      binary: bytes,
      romText: romText,
      filename: slugify(project.title, 'sound') + '-sfx-scheduler.bs',
      binaryFilename: slugify(project.title, 'sound') + '-sfx-scheduler.bin',
      romFilename: slugify(project.title, 'sound') + '-sfx-scheduler.bsrom',
      manifest: {
        data: manifestData(base, dataList),
        variables: schedulerVars(usesPatches).map(function (v) { return { name: v.name, width: v.width, purpose: v.purpose }; }),
        labels: [
          { name: '_snd_sfx_play', purpose: 'request SFX _snd_sfx_id using psh(3) / jmp(to:_snd_sfx_play)' },
          { name: '_snd_sfx_tick', purpose: 'advance active SFX once per frame using psh(3) / jmp(to:_snd_sfx_tick)' },
          { name: '_snd_sfx_start', purpose: 'after one-time init, continue your program here' },
        ],
        notes: notes,
      },
      warnings: warnings,
      summary: {
        dataBytes: bytes.length,
        ramBase: base,
        ramEnd: end - 1,
        stateBase: stateBase,
        stateEnd: stateEnd - 1,
        romBank: bank,
        romOffset: romOffset,
        sfxCount: packed.count,
        events: packed.totalEvents,
        slotCount: SCHEDULER_VOICES,
        ramRows: ramRows,
        eventBytes: evBytes,
        usesPatches: usesPatches,
        presetTableOffset: packed.presetTableOffset,
        presetTableLength: packed.presetTableLength,
        entries: packed.entries.map(function (e) {
          return {
            id: e.id,
            name: e.name,
            priority: e.priority,
            eventCount: e.eventCount,
            offset: e.offset,
            length: e.length,
            address: base + e.offset,
          };
        }),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Main-editor handoff payloads
  // ---------------------------------------------------------------------------

  function buildMainEditorExportHandoff(project, exportResult, options) {
    options = options || {};
    if (!exportResult || !exportResult.ok) return { ok: false, error: 'No successful export is available to send.' };
    if (typeof exportResult.text !== 'string' || !exportResult.text.trim()) return { ok: false, error: 'The export does not contain Bscript source text.' };
    var filename = cleanText(options.filename || exportResult.filename || 'sound-export.bs', 'sound-export.bs', 120);
    var name = cleanText(options.name || (project && project.title) || filename.replace(/\.bs$/i, ''), 'Sound Studio export', 140);
    return {
      ok: true,
      payload: {
        v: 1,
        source: 'soundStudio',
        kind: 'export',
        name: name,
        filename: filename,
        sourceText: exportResult.text,
        romText: exportResult.romText ? String(exportResult.romText) : null,
        createdAt: new Date().toISOString(),
      },
    };
  }

  function buildMainEditorSoundProjectHandoff(project, options) {
    options = options || {};
    if (!project || typeof project !== 'object') return { ok: false, error: 'No sound project is available to attach.' };
    var normalized = normalizeProject(project);
    var filename = cleanText(options.filename || (slugify(normalized.title, 'sound-project') + '.bssound.json'), 'sound-project.bssound.json', 160);
    if (!/\.bssound\.json$/i.test(filename)) filename += '.bssound.json';
    var content = JSON.stringify(normalized, null, 2) + '\n';
    return {
      ok: true,
      payload: {
        v: 1,
        source: 'soundStudio',
        kind: 'attach-sound-project',
        name: normalized.title || 'Sound project',
        filename: filename,
        asset: {
          name: filename,
          kind: 'sound',
          format: 'bssound',
          content: content,
          description: 'Bssembler Sound Studio project (' + normalized.patterns.length + ' pattern' + (normalized.patterns.length === 1 ? '' : 's') + ', ' + normalized.sfx.length + ' SFX)',
        },
        createdAt: new Date().toISOString(),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // SFX data export
  // ---------------------------------------------------------------------------

  function buildSfxData(project, options) {
    options = options || {};
    if (!project.sfx.length) return { ok: false, error: 'The SFX bank is empty. Add an SFX entry first.' };
    var packed;
    try { packed = packSfxBank(project); } catch (e) { return { ok: false, error: e.message }; }
    var exp = project.export;
    var base = asInt(options.base != null ? options.base : exp.sfxBase, exp.sfxBase, 0, 65535);
    var bank = asInt(options.bank != null ? options.bank : exp.sfxBank, exp.sfxBank, 0, 255);
    var romOffset = asInt(options.romOffset != null ? options.romOffset : exp.sfxRomOffset, exp.sfxRomOffset, 0, 65535);
    var bytes = packed.bytes;
    var end = base + bytes.length;
    if (end > 65536) return { ok: false, error: 'RAM base ' + base + ' + ' + bytes.length + ' data bytes exceeds 64 KB. Lower the base address.' };
    if (romOffset + bytes.length > 65536) return { ok: false, error: 'ROM bank ' + bank + ' offset ' + romOffset + ' + ' + bytes.length + ' data bytes exceeds the 64 KB bank. Lower the ROM offset.' };
    var ramRows = requiredRamRows(end);
    var lines = [];
    commentHeader(lines, 'SFX bank data-only export - ' + cleanComment(project.title), [
      'Data block: ' + bytes.length + ' bytes | RAM base: ' + base + ' (0x' + hex(base) + ') | ROM: bank ' + bank + ' offset ' + romOffset + ' (0x' + hex(romOffset) + ')',
      'Events are sorted by delay per effect; each event is ' + packed.eventBytes + ' bytes: delay, channel, (oct<<4)|note, duration, wave' + (packed.eventBytes === 6 ? ', patch' : '') + '.',
    ]);
    lines.push('');
    if (ramRows > 128) lines.push('ramh16(' + ramRows + 'u16)');
    lines.push('; Loader only - pair this with your own SFX scheduler.');
    lines.push('romb(' + bank + ')');
    lines.push('ipt16(' + romOffset + 'u16, ' + base + 'u16, ' + bytes.length + 'u16)');
    var romText;
    try {
      romText = encodeBsrom(bytes, { bank: bank, offset: romOffset, comment: 'Sound Studio SFX data - ' + project.title });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    var notes = [
      'ROM placement: bank ' + bank + ', offset ' + romOffset + '..' + (romOffset + bytes.length - 1) + '. Download the .bsrom and import it in the emulator or ROM Editor.',
      'Loader copies ' + bytes.length + ' bytes to RAM ' + base + '..' + (end - 1) + '.',
      'Layout: count at +0, (count+1) u16 LE stream offsets at +1, event stream at +' + packed.streamOffset + '. Each event is ' + packed.eventBytes + ' bytes: delay, channel, pitch ((oct<<4)|note), duration, wave' + (packed.eventBytes === 6 ? ', patch' : '') + '.',
      'Event count for SFX i = (offset[i+1] - offset[i]) / ' + packed.eventBytes + '. Wave is fully resolved (0..4).' + (packed.eventBytes === 6 ? ' Patch is fully resolved (0..preset count).' : ''),
    ].concat(packed.presetTableLength ? [
      'Shared preset table follows the event stream at +' + packed.presetTableOffset + ' (' + packed.presetTableLength + ' bytes); pass its RAM address to ptab before playing patched events.',
    ] : []);
    return {
      ok: true,
      kind: 'sfx-data',
      title: 'SFX bank data + loader',
      text: lines.join('\n') + '\n',
      binary: bytes,
      romText: romText,
      filename: slugify(project.title, 'sound') + '-sfx-data.bs',
      binaryFilename: slugify(project.title, 'sound') + '-sfx-data.bin',
      romFilename: slugify(project.title, 'sound') + '-sfx-data.bsrom',
      manifest: {
        data: manifestData(base, sfxSections(packed)),
        variables: [],
        labels: [],
        notes: notes,
      },
      warnings: romPlacementWarnings('SFX bank', base, bytes.length, bank, romOffset),
      summary: {
        dataBytes: bytes.length,
        ramBase: base,
        ramEnd: end - 1,
        romBank: bank,
        romOffset: romOffset,
        sfxCount: packed.count,
        streamOffset: packed.streamOffset,
        entries: packed.entries.map(function (e) {
          return {
            id: e.id, name: e.name, eventCount: e.eventCount,
            offset: e.offset, length: e.length,
            address: base + packed.streamOffset + e.offset,
          };
        }),
        ramRows: ramRows,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Export dispatcher
  // ---------------------------------------------------------------------------

  async function exportProject(project, kind, options) {
    options = options || {};
    try {
      switch (kind) {
        case 'song-standalone':
          return await buildSongStandalone(project);
        case 'song-player':
          return buildSongPlayer(project, options);
        case 'song-data':
          return buildSongData(project, options);
        case 'sfx-bank':
          return buildSfxBankSnippet(project);
        case 'sfx-data':
          return buildSfxData(project, options);
        case 'sfx-scheduler':
          return buildSfxScheduler(project, options);
        case 'direct-pattern':
          return buildDirectPattern(project, options.patternId);
        case 'direct-sfx':
          return buildDirectSfx(project, options.sfxId);
        default:
          return { ok: false, error: 'Unknown export kind: ' + kind };
      }
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  var api = {
    FORMAT: FORMAT,
    VERSION: VERSION,
    SOUND_CHANNELS: SOUND_CHANNELS,
    SOUND_WAVES: SOUND_WAVES,
    WAVE_LABELS: WAVE_LABELS,
    WAVE_SHORT: WAVE_SHORT,
    NOTE_NAMES: NOTE_NAMES,
    ROLE_LABELS: ROLE_LABELS,
    ROLES: ROLES,
    CHANNEL_COLORS: CHANNEL_COLORS,
    MAX_TICKS: MAX_TICKS,
    MAX_ROWS: MAX_ROWS,
    DEFAULT_ROWS: DEFAULT_ROWS,
    DEFAULT_STEP_TICKS: DEFAULT_STEP_TICKS,
    DEFAULT_BASE: DEFAULT_BASE,
    DEFAULT_PRIORITY: DEFAULT_PRIORITY,
    SCHEDULER_VOICES: SCHEDULER_VOICES,
    SCHEDULER_STATE_BYTES: SCHEDULER_STATE_BYTES,
    ARGS: ARGS,
    clamp: clamp,
    asInt: asInt,
    cleanText: cleanText,
    clone: clone,
    hex: hex,
    pad: pad,
    slugify: slugify,
    normalizeCell: normalizeCell,
    makeCell: makeCell,
    normalizePatch: normalizePatch,
    createPatch: createPatch,
    emptyRow: emptyRow,
    createPattern: createPattern,
    createProject: createProject,
    createDemoProject: createDemoProject,
    normalizeProject: normalizeProject,
    findPattern: findPattern,
    findSfx: findSfx,
    usedPatternIds: usedPatternIds,
    usedSfxIds: usedSfxIds,
    newPattern: newPattern,
    newPatch: newPatch,
    newSfx: newSfx,
    newSfxEvent: newSfxEvent,
    formatNote: formatNote,
    noteToFrequency: noteToFrequency,
    waveLabel: waveLabel,
    cellWave: cellWave,
    countPatternEvents: countPatternEvents,
    countProjectEvents: countProjectEvents,
    countEventsBeyondRows: countEventsBeyondRows,
    resizeProjectRows: resizeProjectRows,
    patternRinging: patternRinging,
    packPattern: packPattern,
    packPresetTable: packPresetTable,
    packSong: packSong,
    packSfxBank: packSfxBank,
    encodeBsrom: encodeBsrom,
    assembleBssembly: assembleBssembly,
    assembleBscript: assembleBscript,
    buildDirectPattern: buildDirectPattern,
    buildDirectSfx: buildDirectSfx,
    buildSfxBankSnippet: buildSfxBankSnippet,
    packSfxScheduler: packSfxScheduler,
    buildSfxScheduler: buildSfxScheduler,
    buildMainEditorExportHandoff: buildMainEditorExportHandoff,
    buildMainEditorSoundProjectHandoff: buildMainEditorSoundProjectHandoff,
    buildSongData: buildSongData,
    buildSongPlayer: buildSongPlayer,
    buildSongStandalone: buildSongStandalone,
    buildSfxData: buildSfxData,
    exportProject: exportProject,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BssSoundCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
