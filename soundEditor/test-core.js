/* Headless checks for Bssembler Sound Studio's model, packing and exports.
 * Run with: node soundEditor/test-core.js
 */
'use strict';

const assert = require('node:assert/strict');
const core = require('./sound-core.js');
const { PreviewEngine } = require('./sound-engine.js');

function makeBigProject() {
  let big = core.createProject();
  big.title = 'Big Test';
  big.rowsPerPattern = 64;
  big.patterns = [];
  big.order = [];
  for (let p = 0; p < 8; p++) {
    const pat = core.createPattern('p' + (p + 1), 'P' + (p + 1), 64);
    for (let r = 0; r < 64; r++) {
      for (let c = 0; c < 5; c++) {
        if ((r + c + p) % 2 === 0) {
          pat.rows[r][c] = core.makeCell((r * 3 + p) % 12, 3 + (c % 3), 4 + ((r + p) % 5), (c + r) % 4 === 0 ? (p + c) % 5 : null);
        }
      }
    }
    big.patterns.push(pat);
    big.order.push(pat.id);
  }
  return core.normalizeProject(big);
}

async function main() {
  let checks = 0;
  function ok(cond, msg) {
    assert.ok(cond, msg || 'assertion failed');
    checks++;
  }
  function eq(a, b, msg) {
    assert.deepEqual(a, b, msg || 'values differ');
    checks++;
  }

  // Model / demo
  const demo = core.createDemoProject();
  eq(demo.title, 'Neon Drive');
  eq(demo.patterns.length, 2);
  eq(demo.order, ['p1', 'p2', 'p1', 'p2']);
  eq(demo.sfx.length, 4);
  eq(demo.sfx.map((s) => s.priority), [40, 90, 160, 20]);
  eq(core.DEFAULT_PRIORITY, 128);
  eq(core.newSfx(core.createProject()).priority, 128);
  eq(core.countPatternEvents(demo.patterns[0]), 26);
  eq(core.countProjectEvents(demo), 60);
  ok(Math.abs(core.noteToFrequency(9, 4) - 440) < 1e-9, 'A4 is 440 Hz');
  ok(Math.abs(core.noteToFrequency(0, 4) - 261.6256) < 0.01, 'C4 frequency');
  eq(core.formatNote({ note: 0, octave: 4 }), 'C-4');
  eq(core.formatNote({ note: 1, octave: 4 }), 'C#4');

  // Malformed import normalizes safely
  const normalized = core.normalizeProject({
    title: '  Bad\u0000 title  ',
    rowsPerPattern: 999,
    stepTicks: 0,
    patterns: [{ id: 'bad id!', rows: [[{ note: 99, octave: -2, duration: 9999, wave: 9 }]] }],
    order: ['missing'],
    channelWaves: [99],
    sfx: [{ id: 'x', events: [{ channel: 99, delay: -5, duration: 0, wave: 7 }] }],
    export: { songBase: -100, songBank: 999, songRomOffset: -1 },
  });
  eq(normalized.rowsPerPattern, 128);
  eq(normalized.stepTicks, 1);
  eq(normalized.patterns[0].id, 'p1');
  eq(normalized.order, ['p1']);
  eq(normalized.channelWaves, [4, 1, 2, 3, 4]);
  eq(normalized.export.songBase, 0);
  eq(normalized.export.songBank, 255);
  eq(normalized.sfx[0].events[0].channel, 4);
  eq(normalized.sfx[0].events[0].duration, 1);
  eq(normalized.sfx[0].priority, 128);
  const prioProject = core.normalizeProject({
    sfx: [
      { id: 'a', priority: 999, events: [] },
      { id: 'b', priority: -5, events: [] },
      { id: 'c', priority: 42, events: [] },
    ],
  });
  eq(prioProject.sfx.map((s) => s.priority), [255, 0, 42]);
  // Cell at row 0 was populated and clamped
  eq(normalized.patterns[0].rows[0][0].note, 11);
  eq(normalized.patterns[0].rows[0][0].wave, 4);

  // Row resizing preserves in-range cells and reports dropped ones
  const resized = core.resizeProjectRows(demo, 8);
  eq(resized.rowsPerPattern, 8);
  eq(core.countEventsBeyondRows(demo, 8), core.countProjectEvents(demo) - core.countProjectEvents(resized));
  ok(core.countEventsBeyondRows(demo, 8) > 0, 'shrinking drops some notes');

  // Ringing map: short note in 12-tick step doesn't ring; long note does
  const ringProj = core.normalizeProject({
    stepTicks: 12,
    rowsPerPattern: 4,
    patterns: [{
      id: 'a', name: 'A', rows: [
        [core.makeCell(0, 4, 60, null), null, null, null, null],
        [null, null, null, null, null],
        [null, null, null, null, null],
        [null, null, null, null, null],
      ],
    }],
    order: ['a'],
  });
  const ring = core.patternRinging(ringProj, ringProj.patterns[0]);
  eq(ring.ringing[0], [false, false, false, false, false]);
  eq(ring.ringing[1][0], true);
  eq(ring.ringing[2][0], true);
  eq(ring.overflow[0][0], true);

  // Pattern packing: two mask bytes, wave changes resolve relative to defaults
  const waveProj = core.normalizeProject({
    rowsPerPattern: 4,
    channelWaves: [0, 1, 2, 3, 4],
    patterns: [{
      id: 'a', name: 'A', rows: [
        [core.makeCell(0, 4, 5, 4), null, null, null, null],
        [core.makeCell(2, 4, 5, null), null, null, null, null],
        [core.makeCell(4, 4, 5, 0), null, null, null, null],
        [null, null, null, null, null],
      ],
    }],
    order: ['a'],
  });
  eq(Array.from(core.packPattern(waveProj, waveProj.patterns[0])), [
    1, 1, 64, 5, 4,
    1, 1, 66, 5, 0,
    1, 0, 68, 5,
    0, 0,
  ]);

  // Song data block layout
  const packed = core.packSong(demo);
  eq(packed.orderLength, 4);
  eq(packed.order, [0, 1, 0, 1]);
  eq(packed.patternCount, 2);
  eq(packed.bytes[0], 4);
  eq(Array.from(packed.bytes.slice(1, 5)), [0, 1, 0, 1]);
  eq(packed.bytes[5], 2);
  eq(packed.patternStreamOffset, 2 + 4 + 2 * 3);
  eq(packed.patternOffsets[0], 0);
  eq(packed.patternOffsets[2], packed.patternOffsets[1] + packed.patterns[1].length);
  eq(packed.patternStreamOffset + packed.patternOffsets[2], packed.bytes.length);
  eq(packed.patterns[0].bytes.length, 84);
  eq(packed.patterns[1].bytes.length, 84);

  // SFX block layout and sorting
  const sfxPacked = core.packSfxBank(demo);
  eq(sfxPacked.count, 4);
  eq(sfxPacked.streamOffset, 1 + 2 * 5);
  eq(sfxPacked.entries.map((e) => e.eventCount), [3, 2, 2, 1]);
  eq(sfxPacked.entries.map((e) => e.length), [15, 10, 10, 5]);
  eq(sfxPacked.entries[0].offset, 0);
  eq(sfxPacked.bytes.length, 51);
  eq(sfxPacked.bytes[0], 4);
  eq(sfxPacked.offsets[0], 0);
  eq(sfxPacked.offsets[1], 15);

  // Scheduler data layout: count, per-SFX priority+eventCount, sorted 5-byte events
  const schedData = core.packSfxScheduler(demo);
  eq(schedData.count, 4);
  eq(schedData.totalEvents, 8);
  eq(schedData.bytes.length, 1 + 4 * 2 + 8 * 5);
  eq(schedData.bytes[0], 4);
  eq(schedData.entries.map((e) => e.priority), [40, 90, 160, 20]);
  eq(schedData.entries.map((e) => e.offset), [1, 18, 30, 42]);
  eq(schedData.entries.map((e) => e.length), [17, 12, 12, 7]);
  eq(Array.from(schedData.bytes.slice(1, 3)), [40, 3]);
  eq(Array.from(schedData.bytes.slice(3, 8)), [0, 1, 80, 4, 0]);
  eq(Array.from(schedData.bytes.slice(8, 13)), [2, 1, 84, 4, 0]);
  eq(Array.from(schedData.bytes.slice(13, 18)), [4, 1, 87, 8, 0]);
  const unsortedSched = core.packSfxScheduler(core.normalizeProject({
    channelWaves: [2, 0, 3, 4, 1],
    sfx: [{
      id: 'z', priority: 77,
      events: [
        { delay: 5, channel: 1, note: 2, octave: 4, duration: 3 },
        { delay: 0, channel: 0, note: 0, octave: 3, duration: 2 },
      ],
    }],
  }));
  eq(Array.from(unsortedSched.bytes), [1, 77, 2, 0, 0, 48, 2, 2, 5, 1, 66, 3, 0]);
  let manyEvents = null;
  try {
    const evs = [];
    for (let i = 0; i < 256; i++) evs.push({ delay: i, channel: 0, note: 0, octave: 4, duration: 1 });
    manyEvents = core.normalizeProject({ sfx: [{ id: 'big', name: 'Big', events: evs }] });
  } catch (e) { manyEvents = null; }
  ok(!!manyEvents && manyEvents.sfx[0].events.length === 256, '256-event SFX normalizes');
  let manyThrew = false;
  try { core.packSfxScheduler(manyEvents); } catch (e) { manyThrew = /at most 255/.test(e.message); }
  ok(manyThrew, 'scheduler rejects SFX with more than 255 events');

  // SFX with first event delayed keeps leading silence in snippets
  const delayed = core.normalizeProject({
    sfx: [{ id: 'x', name: 'Late', events: [{ delay: 5, channel: 1, note: 0, octave: 4, duration: 3, wave: 0 }] }],
  });
  const lateDirect = core.buildDirectSfx(delayed, 'x');
  ok(lateDirect.ok && /dly\(5\)/.test(lateDirect.text), 'direct SFX emits leading delay');
  const lateBank = core.buildSfxBankSnippet(delayed);
  ok(lateBank.ok && /dly\(5\)/.test(lateBank.text), 'SFX bank emits leading delay');

  // BSROM helper
  const rom = core.encodeBsrom(Uint8Array.from([1, 2, 3, 0]), { bank: 2, offset: 3, comment: 'test' });
  ok(rom.startsWith('BSROM 1\n; Bssembler Sound Studio - test\nBANK 2 6\n'), 'BSROM header and trimmed bank length');
  let threw = false;
  try { core.encodeBsrom(new Uint8Array(10), { bank: 0, offset: 65530 }); } catch (e) { threw = true; }
  ok(threw, 'BSROM rejects overflow');

  // Shared sound preset patches: optional and only change the packed format
  // when the project actually defines presets.
  const patchProject = core.normalizeProject({
    title: 'Patch Test',
    rowsPerPattern: 4,
    stepTicks: 10,
    loop: false,
    channelWaves: [0, 1, 2, 3, 4],
    patches: [
      { id: 'pluck', name: 'Pluck', wave: 0, attack: 2, decay: 10, sustain: 120, release: 8, volume: 220, pulseWidth: 96 },
      { id: 'pad', name: 'Pad', wave: 2, attack: 30, decay: 20, sustain: 180, release: 40, volume: 160, pulseWidth: 999 },
    ],
    channelPatches: [0, 1, 0, 0, 0],
    patterns: [{
      id: 'p1', name: 'A', rows: [
        [core.makeCell(0, 4, 20, null, 2), core.makeCell(4, 4, 20, null, 0), null, null, null],
        [core.makeCell(2, 4, 20, null, 0), core.makeCell(5, 4, 20, null, 1), null, null, null],
        [core.makeCell(4, 4, 20, null, 1), null, null, null, null],
        [null, null, null, null, null],
      ],
    }],
    order: ['p1'],
    sfx: [{
      id: 's1', name: 'Zap', priority: 99,
      events: [
        { delay: 0, channel: 1, note: 7, octave: 5, duration: 10, wave: 0, patch: 2 },
        { delay: 2, channel: 1, note: 9, octave: 5, duration: 10, wave: 0, patch: 0 },
      ],
    }],
  });
  const addedPatch = core.newPatch(patchProject);
  ok(addedPatch.id && !patchProject.patches.some((p) => p.id === addedPatch.id), 'newPatch generates a unique id');
  eq(patchProject.patches.length, 2);
  eq(patchProject.patches[1].pulseWidth, 254);
  eq(patchProject.channelPatches, [0, 1, 0, 0, 0]);
  eq(patchProject.patterns[0].rows[0][0].patch, 2);
  eq(patchProject.sfx[0].events[0].patch, 2);
  const clearedPatches = core.normalizeProject({
    patches: [],
    patterns: [{ id: 'a', rows: [[core.makeCell(0, 4, 5, null, 7)]] }],
    sfx: [{ id: 'x', events: [{ delay: 0, channel: 0, note: 0, octave: 4, duration: 5, patch: 3 }] }],
  });
  eq(clearedPatches.patterns[0].rows[0][0].patch, null);
  eq(clearedPatches.sfx[0].events[0].patch, null);
  const patchSong = core.packSong(patchProject);
  eq(patchSong.usesPatches, true);
  eq(patchSong.presetTableLength, 15);
  eq(patchSong.presetTableOffset, patchSong.patternStreamOffset + patchSong.patternOffsets[1]);
  eq(Array.from(patchSong.bytes.slice(patchSong.presetTableOffset)), [
    2, 0, 2, 10, 120, 8, 220, 96,
    2, 30, 20, 180, 40, 160, 254,
  ]);
  eq(Array.from(patchSong.patterns[0].bytes), [
    3, 0, 3, 64, 20, 2, 68, 20, 0,
    3, 0, 3, 66, 20, 0, 69, 20, 1,
    1, 0, 1, 68, 20, 1,
    0, 0, 0,
  ]);
  const patchSfx = core.packSfxBank(patchProject);
  eq(patchSfx.eventBytes, 6);
  eq(patchSfx.bytes.length, 1 + 2 * 2 + 2 * 6 + 15);
  eq(Array.from(patchSfx.bytes.slice(5)), [0, 1, 87, 10, 0, 2, 2, 1, 89, 10, 0, 0, 2, 0, 2, 10, 120, 8, 220, 96, 2, 30, 20, 180, 40, 160, 254]);
  eq(patchSfx.presetTableOffset, 17);
  const patchSched = core.packSfxScheduler(patchProject);
  eq(patchSched.eventBytes, 6);
  eq(patchSched.presetTableOffset, 15);
  eq(Array.from(patchSched.bytes), [
    1, 99, 2, 0, 1, 87, 10, 0, 2, 2, 1, 89, 10, 0, 0,
    2, 0, 2, 10, 120, 8, 220, 96, 2, 30, 20, 180, 40, 160, 254,
  ]);
  const patchKinds = [
    ['direct-pattern', { patternId: 'p1' }],
    ['direct-sfx', { sfxId: 's1' }],
    ['sfx-bank', {}],
    ['sfx-scheduler', {}],
    ['sfx-data', {}],
    ['song-data', {}],
    ['song-player', {}],
    ['song-standalone', {}],
  ];
  const patchBuilt = {};
  for (const [kind, opts] of patchKinds) {
    const result = await core.exportProject(patchProject, kind, opts);
    ok(result.ok, 'patch ' + kind + ' exports: ' + (result.error || ''));
    patchBuilt[kind] = result;
    if (result.text) {
      const compiled = await core.assembleBscript(result.text);
      ok(compiled.bytes.length > 0, 'patch ' + kind + ' compiles');
    }
  }
  ok(/ptab\(3200\)/.test(patchBuilt['direct-pattern'].text), 'direct pattern initializes preset table');
  ok(/patch\(0, 2\)/.test(patchBuilt['direct-pattern'].text), 'direct pattern emits patch changes');
  ok(/patch\(1, 2\)/.test(patchBuilt['direct-sfx'].text), 'direct sfx emits event patch');
  ok(/ptab\(3234\)/.test(patchBuilt['song-player'].text), 'song player sets base-relative preset table');
  ok(/patch\(_snd_patch\)/.test(patchBuilt['song-player'].text) || /patch\(\d+, _snd_patch\)/.test(patchBuilt['song-player'].text), 'song player applies packed patch changes');
  ok(/patch\(_snd_sfx_ev_ch, _snd_sfx_ev_patch\)/.test(patchBuilt['sfx-scheduler'].text), 'scheduler applies event patch byte');
  const patchStandalone = patchBuilt['song-standalone'];
  eq(patchStandalone.summary.dataBytes, patchSong.bytes.length);
  eq(Array.from(patchStandalone.binary.slice(patchStandalone.summary.dataStart)), Array.from(patchSong.bytes));
  ok(patchStandalone.text.includes('ptab(' + (patchStandalone.summary.dataStart + patchSong.presetTableOffset) + ')'), 'standalone points ptab at embedded table');
  const patchAsm = await core.assembleBscript('ptab(3200)\npatch(2, 1)\nsndc(2, 9, 4, 10)\n');
  ok(/\bPTAB\b/.test(patchAsm.bssembly) && /\bPATCH\b/.test(patchAsm.bssembly), 'Bscript compiles ptab/patch mnemonics');

  // Preview engine mirrors preset envelopes, wave override and pulse width
  {
    const engine = new PreviewEngine();
    const notes = [];
    let periodic = 0;
    const ctx = {
      currentTime: 10,
      sampleRate: 44100,
      destination: {},
      createGain() {
        const node = { events: [], connect() {}, disconnect() {} };
        node.gain = {
          setValueAtTime(v, t) { node.events.push(['set', v, t]); },
          linearRampToValueAtTime(v, t) { node.events.push(['ramp', v, t]); },
          cancelScheduledValues() {},
          cancelAndHoldAtTime() {},
        };
        return node;
      },
      createOscillator() {
        const node = {
          type: 'sine', frequency: { value: 0 }, connect() {}, disconnect() {},
          setPeriodicWave() { node.type = 'periodic'; periodic++; },
          start() {}, stop() {},
        };
        notes.push(node);
        return node;
      },
      createPeriodicWave(real, imag) { return { real, imag }; },
    };
    engine.ctx = ctx;
    engine.setVolume(0.2);
    engine.setPatches([
      { wave: 0, attack: 2, decay: 8, sustain: 140, release: 10, volume: 210, pulseWidth: 96 },
      { wave: null, attack: 0, decay: 0, sustain: 255, release: 0, volume: 255, pulseWidth: 128 },
    ]);
    eq(engine.schedulePatch(2, 99), false, 'preview rejects missing preset');
    eq(engine.schedulePatch(2, 1), true);
    const voice = engine.scheduleNote(2, 4, 4, 10, 10);
    ok(voice && voice.wave === 0, 'preview applies preset wave override');
    eq(notes[notes.length - 1].type, 'periodic', 'preview uses a custom pulse wave');
    eq(periodic, 1);
    eq(voice.endTime, 10.2, 'preview extends voice by release time');
    const events = engine.voices[engine.voices.length - 1].gain.events;
    ok(events[0][0] === 'set' && events[0][1] === 0 && Math.abs(events[0][2] - 10) < 1e-9);
    ok(events.some(e => e[0] === 'ramp' && Math.abs(e[1] - 0.2 * 210 / 255) < 1e-9 && Math.abs(e[2] - 10.02) < 1e-9), 'preview attack ramp');
    ok(events.some(e => e[0] === 'ramp' && Math.abs(e[1] - 0.2 * 210 / 255 * 140 / 255) < 1e-9 && Math.abs(e[2] - 10.1) < 1e-9), 'preview decay to sustain');
    ok(events.some(e => e[0] === 'ramp' && Math.abs(e[1]) < 1e-9 && Math.abs(e[2] - 10.2) < 1e-9), 'preview release ramp');
    eq(engine.schedulePatch(2, 0), true);
    const voice2 = engine.scheduleNote(2, 4, 4, 10, 20);
    ok(voice2 && voice2.wave === 2, 'preview patch 0 restores channel wave');
    eq(notes[notes.length - 1].type, 'triangle');
    eq(voice2.endTime, 20.1);
    engine.schedulePatch(2, 2);
    const voice3 = engine.scheduleNote(2, 4, 4, 10, 30);
    ok(voice3 && voice3.wave === 2, 'preview null wave override keeps channel wave');
    engine.resetPatches();
    eq(engine.patchForChannel(2), 0);
  }

  // All demo exports build and compile
  const kinds = [
    ['direct-pattern', { patternId: 'p1' }],
    ['direct-sfx', { sfxId: 'pickup' }],
    ['sfx-bank', {}],
    ['sfx-scheduler', {}],
    ['sfx-data', {}],
    ['song-data', {}],
    ['song-player', {}],
    ['song-standalone', {}],
  ];
  const built = {};
  for (const [kind, opts] of kinds) {
    const result = await core.exportProject(demo, kind, opts);
    ok(result.ok, kind + ' exports: ' + (result.error || ''));
    built[kind] = result;
    if (result.text) {
      const compiled = await core.assembleBscript(result.text);
      ok(compiled.bytes.length > 0, kind + ' compiles');
    }
  }
  eq(built['song-data'].binary.length, packed.bytes.length);
  eq(built['sfx-data'].binary.length, sfxPacked.bytes.length);
  eq(built['sfx-scheduler'].binary.length, schedData.bytes.length);
  ok(built['sfx-scheduler'].romText.startsWith('BSROM 1'), 'scheduler includes BSROM');
  ok(/time16\(_snd_sfx_now\)/.test(built['sfx-scheduler'].text), 'scheduler uses TIME16 timing');
  ok(/loc:_snd_sfx_play/.test(built['sfx-scheduler'].text) && /loc:_snd_sfx_tick/.test(built['sfx-scheduler'].text), 'scheduler exposes play/tick labels');
  ok(/wave\(_snd_sfx_ev_ch, _snd_sfx_ev_wave\)/.test(built['sfx-scheduler'].text), 'scheduler uses WAVE');
  ok(/sndc\(_snd_sfx_ev_ch, _snd_sfx_note, _snd_sfx_oct, _snd_sfx_ev_dur\)/.test(built['sfx-scheduler'].text), 'scheduler uses SNDC');
  ok(!/\bdly\(/.test(built['sfx-scheduler'].text), 'scheduler is non-blocking (no DLY)');
  ok(/gth\(_snd_sfx_chprio, _snd_sfx_s0_prio/.test(built['sfx-scheduler'].text), 'scheduler has channel priority guard');
  ok(/ipt16\(0u16, 3200u16, 49u16\)/.test(built['sfx-scheduler'].text), 'scheduler copies data from ROM');
  eq(built['sfx-scheduler'].summary.entries.map((e) => e.priority), [40, 90, 160, 20]);
  eq(built['sfx-scheduler'].summary.slotCount, 4);
  ok(built['sfx-scheduler'].warnings.some((w) => /marked Music/.test(w)), 'scheduler warns about music-role channels');
  ok(built['song-player'].romText.startsWith('BSROM 1'), 'player includes BSROM');
  ok(/ipt16\(0u16, 3200u16, 180u16\)/.test(built['song-player'].text), 'player initializes from ROM');
  ok(built['song-player'].text.includes('psh(3)'), 'player call idiom documented');

  // Standalone embeds the packed bytes exactly and recomputes addresses
  const standalone = built['song-standalone'];
  eq(standalone.summary.dataBytes, packed.bytes.length);
  eq(standalone.binary.length, standalone.summary.programBytes);
  const start = standalone.summary.dataStart;
  eq(start, standalone.binary.length - packed.bytes.length);
  eq(Array.from(standalone.binary.slice(start)), Array.from(packed.bytes));
  ok(standalone.text.includes('oclk(1)'), 'standalone keeps schedule with overclock');
  ok(standalone.text.includes('bmp(1, 8,'), 'data embedded after EXT/BMP');
  const asmText = await core.assembleBscript(standalone.text);
  // No SET immediate may exceed a byte (regression guard for mask constants).
  const badSets = asmText.bssembly.split('\n').filter((line) => /^SET\s+\d+\s+(\d+)/.test(line) && Number(line.match(/^SET\s+\d+\s+(\d+)/)[1]) > 255);
  eq(badSets.length, 0);

  // Reusable player / data export base + ROM options
  const customPlayer = await core.exportProject(demo, 'song-player', { base: 4000, bank: 2, romOffset: 128 });
  ok(customPlayer.ok, 'custom placement player builds');
  ok(/ramh16\(131u16\)/.test(customPlayer.text), 'player expands RAM when base+data > 4 KB');
  ok(/romb\(2\)/.test(customPlayer.text), 'player selects requested bank');
  ok(/ipt16\(128u16, 4000u16, 180u16\)/.test(customPlayer.text), 'player copies from requested ROM location');
  ok(customPlayer.warnings.some((w) => /beyond the default 4 KB/.test(w)), 'player warns about RAM expansion');

  const overflow = await core.exportProject(demo, 'song-player', { base: 65500 });
  ok(!overflow.ok && /exceeds 64 KB/.test(overflow.error), 'RAM overflow is rejected');
  const romOverflow = await core.exportProject(demo, 'sfx-data', { romOffset: 65500 });
  ok(!romOverflow.ok && /exceeds the 64 KB bank/.test(romOverflow.error), 'ROM overflow is rejected');
  const emptySfx = core.createProject();
  const noSfx = await core.exportProject(emptySfx, 'sfx-bank');
  ok(!noSfx.ok, 'empty SFX bank export fails cleanly');
  const noScheduler = await core.exportProject(emptySfx, 'sfx-scheduler');
  ok(!noScheduler.ok, 'empty SFX scheduler export fails cleanly');

  // Scheduler placement options and overflow validation
  const customSched = await core.exportProject(demo, 'sfx-scheduler', { base: 4100, bank: 2, romOffset: 128 });
  ok(customSched.ok, 'custom scheduler placement builds: ' + (customSched.error || ''));
  ok(/ramh16\(130u16\)/.test(customSched.text), 'scheduler expands RAM when state crosses 4 KB');
  ok(/romb\(2\)/.test(customSched.text), 'scheduler selects requested bank');
  ok(/ipt16\(128u16, 4100u16, 49u16\)/.test(customSched.text), 'scheduler copies from requested ROM location');
  ok(customSched.warnings.some((w) => /beyond the default 4 KB/.test(w)), 'scheduler warns about RAM expansion');
  const schedOverflow = await core.exportProject(demo, 'sfx-scheduler', { base: 65500 });
  ok(!schedOverflow.ok && /exceeds 64 KB/.test(schedOverflow.error), 'scheduler RAM overflow is rejected');
  const schedRomOverflow = await core.exportProject(demo, 'sfx-scheduler', { romOffset: 65500 });
  ok(!schedRomOverflow.ok && /exceeds the 64 KB bank/.test(schedRomOverflow.error), 'scheduler ROM overflow is rejected');

  // Direct main-editor handoff payloads
  const exportHandoff = core.buildMainEditorExportHandoff(demo, built['sfx-scheduler']);
  ok(exportHandoff.ok, 'export handoff builds');
  eq(exportHandoff.payload.v, 1);
  eq(exportHandoff.payload.source, 'soundStudio');
  eq(exportHandoff.payload.kind, 'export');
  eq(exportHandoff.payload.sourceText, built['sfx-scheduler'].text);
  eq(exportHandoff.payload.romText, built['sfx-scheduler'].romText);
  eq(exportHandoff.payload.filename, built['sfx-scheduler'].filename);
  ok(exportHandoff.payload.name.includes('Neon Drive'), 'export handoff keeps project title');
  const noRomHandoff = core.buildMainEditorExportHandoff(demo, built['direct-sfx']);
  ok(noRomHandoff.ok && noRomHandoff.payload.romText === null, 'source-only export handoff omits ROM');
  ok(!core.buildMainEditorExportHandoff(demo, { ok: false, error: 'nope' }).ok, 'failed export handoff rejected');
  ok(!core.buildMainEditorExportHandoff(demo, { ok: true, text: '   ' }).ok, 'empty export handoff rejected');
  const projectHandoff = core.buildMainEditorSoundProjectHandoff(demo);
  ok(projectHandoff.ok, 'sound project handoff builds');
  eq(projectHandoff.payload.v, 1);
  eq(projectHandoff.payload.source, 'soundStudio');
  eq(projectHandoff.payload.kind, 'attach-sound-project');
  ok(/\.bssound\.json$/.test(projectHandoff.payload.asset.name), 'project asset has sound filename');
  eq(projectHandoff.payload.asset.kind, 'sound');
  eq(projectHandoff.payload.asset.format, 'bssound');
  const parsedHandoffProject = JSON.parse(projectHandoff.payload.asset.content);
  eq(parsedHandoffProject.format, 'bssound');
  eq(parsedHandoffProject.sfx.length, 4);
  eq(parsedHandoffProject.sfx[2].priority, 160);
  eq(parsedHandoffProject.sfx[0].events.length, 3);
  const namedHandoff = core.buildMainEditorSoundProjectHandoff(demo, { filename: 'custom' });
  eq(namedHandoff.payload.asset.name, 'custom.bssound.json');

  // Non-looping standalone still builds; large song expands RAM and relocates data.
  const noLoop = core.clone(demo);
  noLoop.loop = false;
  const noLoopResult = await core.exportProject(noLoop, 'song-standalone');
  ok(noLoopResult.ok, 'non-looping standalone builds');
  const big = makeBigProject();
  const bigResult = await core.exportProject(big, 'song-standalone');
  ok(bigResult.ok, 'large standalone builds: ' + (bigResult.error || ''));
  ok(bigResult.summary.programBytes > 4096, 'large standalone exceeds default RAM');
  ok(/ramh16\(\d+u16\)/.test(bigResult.text), 'large standalone emits ramh16');
  eq(bigResult.summary.dataStart, bigResult.binary.length - bigResult.summary.dataBytes);
  eq(Array.from(bigResult.binary.slice(bigResult.summary.dataStart)), Array.from(core.packSong(big).bytes));
  ok(bigResult.warnings.length > 0, 'large standalone reports RAM expansion');

  console.log('Sound Studio core: ' + checks + ' checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
