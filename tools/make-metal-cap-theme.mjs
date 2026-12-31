import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Builds the Metal Cap (SM64 event jingle / power-up theme) Sound Studio
// project, standalone song, reusable player and BSROM data from the extracted
// sequence note table. Source table: examples/metal_cap_seq.json, produced
// from Super Mario 64 (US) sound/sequences/us/0F_event_metal_cap.m64
// (assets.json offset 8134848, size 2770) and sound bank 18.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const core = require(path.join(ROOT, 'soundEditor', 'sound-core.js'));

const srcPath = process.argv[2] || path.join(ROOT, 'examples', 'metal_cap_seq.json');
const outDir = process.argv[3] || path.join(ROOT, 'examples');
fs.mkdirSync(outDir, { recursive: true });
const source = JSON.parse(fs.readFileSync(srcPath, 'utf8'));

// ---------- Tracker grid ----------
// 147 BPM, 4/4: one source bar is 192 SM64 sequence ticks (1.633 s).
// 20 ms rows give 81.63 rows per bar; 82 rows is within 0.45% of the source
// tempo and stays under the 128-row pattern limit. The sequence has a 3-bar
// intro (first 96 ticks silent, then 2.5 bars of organ/orchestra) followed by
// a 14-bar main loop, 17 bars total.
const STEP_TICKS = 2; // 20 ms tracker row
const ROW_MS = STEP_TICKS * 10;
const ROWS = 82;
const BARS = source.totalBars;
const SOURCE_TICKS_PER_BAR = source.ticksPerBar;
const ROWS_PER_SOURCE_TICK = ROWS / SOURCE_TICKS_PER_BAR;
const MAX_NOTE_TICKS = 255; // per-note SND duration limit (2.55 s)
const MAX_CHUNK_ROWS = Math.floor(MAX_NOTE_TICKS / STEP_TICKS); // 127 rows = 2.54 s

console.log('Source', source.sequence, 'bank', source.soundBank, 'tempo', source.tempo, 'BPM', 'bars', BARS, '(intro', source.introBars, '+ loop', source.loopBars, ')');

// ---------- Shared sound preset table ----------
// Timbre / envelope choices follow sound bank 18:
//   inst0 organ          envelope0/2/1/32700 decay, hang, release 208
//   inst1 sawtooth synth envelope1, release 208
//   inst2 square synth   envelope2, release 208
//   inst3 orchestra hit  envelope3, release 208 (one-shot sample, short stab decay)
//   inst4 hi-hat         envelope5, release 10
//   inst5 triangle       envelope6 (closed/open triangle percussive ping)
//   inst6 snare          envelope7 (fast decay), release 10
//   inst7 kick/kick-tom  envelope8, release 10
//   percussion note 33   tambourine, release 10
// The N64 samples cannot be reproduced by the 5-channel synth, so these are
// wave/ADSR approximations. Attack stays at 1 tick (10 ms) on melodic voices
// because the emulator crossfades retriggered voices over ~10 ms; this keeps
// the fast organ/square/bass retriggers continuous without a buzzy hole.
const presets = [
  { id: 'organ', name: 'Gospel Organ', wave: 0, attack: 1, decay: 2, sustain: 225, release: 12, volume: 135, pulseWidth: 128 },
  { id: 'sawbass', name: 'Saw Synth Bass', wave: 1, attack: 1, decay: 5, sustain: 185, release: 6, volume: 165, pulseWidth: 128 },
  { id: 'square', name: 'Square Synth', wave: 0, attack: 1, decay: 2, sustain: 190, release: 8, volume: 125, pulseWidth: 64 },
  { id: 'orchhit', name: 'Orchestra Hit', wave: 1, attack: 1, decay: 14, sustain: 45, release: 10, volume: 180, pulseWidth: 128 },
  { id: 'triangle', name: 'Triangle Ping', wave: 0, attack: 0, decay: 3, sustain: 0, release: 2, volume: 120, pulseWidth: 32 },
  { id: 'kick', name: 'Kick', wave: 3, attack: 0, decay: 4, sustain: 100, release: 2, volume: 235, pulseWidth: 128 },
  { id: 'snare', name: 'Snare', wave: 3, attack: 0, decay: 3, sustain: 70, release: 3, volume: 195, pulseWidth: 128 },
  { id: 'hat', name: 'Hi-Hat', wave: 3, attack: 0, decay: 1, sustain: 0, release: 1, volume: 105, pulseWidth: 128 },
  { id: 'openhat', name: 'Open Hi-Hat', wave: 3, attack: 0, decay: 3, sustain: 20, release: 3, volume: 100, pulseWidth: 128 },
  { id: 'tamb', name: 'Tambourine', wave: 3, attack: 0, decay: 1, sustain: 0, release: 1, volume: 120, pulseWidth: 128 },
  { id: 'tom', name: 'Kick Tom', wave: 3, attack: 0, decay: 4, sustain: 70, release: 3, volume: 190, pulseWidth: 128 },
];
const P = {};
presets.forEach((p, i) => { P[p.id] = i + 1; });

// Project defaults: ch0 organ, ch1 square synth, ch2 organ (saw bass notes
// carry a patch marker), ch3 orchestra hit, ch4 tambourine (other percussion
// hits carry a patch marker).
const channelWaves = [0, 0, 0, 1, 3];
const channelPatches = [P.organ, P.square, P.organ, P.orchhit, P.tamb];

// ---------- Five-channel folding map ----------
// The N64 sequence runs up to 9 channels with multi-layer polyphony:
//   Intro: organ (melody + harmony), orchestra hit (4 layers, octave dyads),
//          triangle, tambourine, hi-hat, snare, kick.
//   Loop:  organ (melody + harmony), saw bass, square synth trill,
//          orchestra hit (2 layers), tambourine, hi-hat, snare, kick
//          (2 layers: kick + kick-tom).
// Five monophonic channels are used as follows:
//   Intro: ch0 organ melody, ch1 orchestra low octave, ch2 organ harmony,
//          ch3 orchestra high octave, ch4 triangle then merged drums.
//   Loop:  ch0 organ melody, ch1 square trill, ch2 saw bass with organ
//          harmony filling non-colliding gaps, ch3 orchestra hit lead (with
//          its second layer filling gaps), ch4 merged 16th-note drums.
// Drums are folded onto one channel by 16th-note grid: kick/kick-tom on the
// beats, snare on its syncopations, closed hi-hat on 8ths and tambourine on
// the remaining 16ths. Lower-priority hits are dropped when they collide
// with, or land one row next to, a stronger hit.
const SECTION_MAP = {
  Intro: {
    0: [{ ch: 0, layer: 0, prio: 2, patch: 'organ' }],
    1: [
      { ch: 3, layer: 0, prio: 2, patch: 'orchhit' },
      { ch: 3, layer: 2, prio: 1, patch: 'orchhit' },
    ],
    2: [{ ch: 0, layer: 1, prio: 2, patch: 'organ' }],
    3: [
      { ch: 3, layer: 1, prio: 2, patch: 'orchhit' },
      { ch: 3, layer: 3, prio: 1, patch: 'orchhit' },
    ],
  },
  Loop: {
    0: [{ ch: 0, layer: 0, prio: 2, patch: 'organ' }],
    1: [{ ch: 2, layer: 0, prio: 2, patch: 'square' }],
    2: [
      { ch: 1, layer: 0, prio: 3, patch: 'sawbass' },
      { ch: 0, layer: 1, prio: 1, patch: 'organ' },
    ],
    3: [
      { ch: 3, layer: 0, prio: 2, patch: 'orchhit' },
      { ch: 3, layer: 1, prio: 1, patch: 'orchhit' },
    ],
  },
};

// Drum fold definitions. Note numbers are MIDI-style cells (octave 2 C = 36)
// chosen so the band-passed noise wave lands on a kick/snare/hat band.
const DRUMS = {
  kick: { preset: 'kick', midi: 36, duration: 8, prio: 5 },
  tom: { preset: 'tom', midi: 45, duration: 6, prio: 6 },
  snare: { preset: 'snare', midi: 84, duration: 4, prio: 7 },
  hat: { preset: 'hat', midi: 119, duration: 2, prio: 3 },
  openhat: { preset: 'openhat', midi: 112, duration: 5, prio: 3 },
  tamb: { preset: 'tamb', midi: 100, duration: 3, prio: 2 },
};

function midiToCell(midi, duration) {
  return { note: midi % 12, octave: Math.floor(midi / 12) - 1, duration, wave: null, patch: null };
}
function sourceCellFor(midi, duration, patchId) {
  return { ...midiToCell(midi, duration), patch: patchId };
}

function emptyBars() {
  return Array.from({ length: BARS }, () => Array.from({ length: ROWS }, () => [null, null, null, null, null]));
}
const rowsByBar = emptyBars();
const stats = {
  collisions: [], drumDrops: [], longExtensions: 0, notes: 0, perCh: [0, 0, 0, 0, 0], perSection: {},
  perChPerSection: {}, dropped: 0,
};

function put(bar, row, ch, cell, info, priority) {
  const cur = rowsByBar[bar][row][ch];
  if (cur) {
    const keepNew = info.start > cur._info.start || (info.start === cur._info.start && priority >= cur._priority);
    if (keepNew) {
      stats.collisions.push({ bar, row, ch, dropped: cur._info, kept: info });
      rowsByBar[bar][row][ch] = { ...cell, _priority: priority, _info: info };
      return true;
    }
    stats.collisions.push({ bar, row, ch, dropped: info, kept: cur._info });
    stats.dropped++;
    return false;
  }
  rowsByBar[bar][row][ch] = { ...cell, _priority: priority, _info: info };
  return true;
}

function srcChannel(sec, num) {
  return sec.channels.find(c => c.channel === num);
}

for (const sec of source.sections) {
  const map = SECTION_MAP[sec.name];
  if (!map) throw new Error('Missing channel map for section ' + sec.name);
  stats.perSection[sec.name] = 0;
  stats.perChPerSection[sec.name] = [0, 0, 0, 0, 0];
  const sectionEndRow = (sec.startBar + sec.bars) * ROWS;
  const mapForOut = map;

  // Melodic streams.
  for (let outCh = 0; outCh < 5; outCh++) {
    for (const spec of mapForOut[outCh] || []) {
      const src = srcChannel(sec, spec.ch);
      const layer = src && src.layers.find(l => l.layer === spec.layer);
      if (!layer) throw new Error(`Missing source stream ${sec.name} ch${spec.ch} layer${spec.layer}`);
      const patchId = spec.patch ? P[spec.patch] : channelPatches[outCh];
      for (const ev of layer.events) {
        const [t, sm64Note, dur, vel] = ev;
        const absTick = sec.startTick + t;
        const globalRow = Math.round(absTick * ROWS_PER_SOURCE_TICK);
        const bar = Math.floor(globalRow / ROWS);
        const row = globalRow % ROWS;
        if (bar < 0 || bar >= BARS) throw new Error('Event outside song: ' + JSON.stringify(ev));
        const midi = sm64Note + 21;
        const durRows = Math.max(1, Math.round(dur * ROWS_PER_SOURCE_TICK));
        const cell = { ...sourceCellFor(midi, 0, patchId), _durRows: durRows, _fixed: false };
        const info = { source: `${sec.name}:ch${spec.ch}L${spec.layer}`, start: absTick, sm64Note, midi, dur, vel, sectionEndRow };
        if (put(bar, row, outCh, cell, info, spec.prio)) {
          stats.notes++;
          stats.perCh[outCh]++;
          stats.perSection[sec.name]++;
          stats.perChPerSection[sec.name][outCh]++;
        }
      }
    }
  }

  // Intro triangle: source ch12 inst12 (closed/open triangle samples) mapped to
  // the high square ping preset on ch4 before the drums enter.
  if (sec.name === 'Intro') {
    const tri = srcChannel(sec, 12);
    const layer = tri && tri.layers.find(l => l.layer === 0);
    for (const [t, sm64Note, dur, vel] of layer.events) {
      const absTick = sec.startTick + t;
      const globalRow = Math.round(absTick * ROWS_PER_SOURCE_TICK);
      const bar = Math.floor(globalRow / ROWS);
      const row = globalRow % ROWS;
      const cell = { ...sourceCellFor(sm64Note + 21, 0, P.triangle), _durRows: Math.max(1, Math.round(dur * ROWS_PER_SOURCE_TICK)), _fixed: false };
      const info = { source: 'Intro:ch12L0(triangle)', start: absTick, sm64Note, midi: sm64Note + 21, dur, vel, sectionEndRow };
      if (put(bar, row, 4, cell, info, 2)) {
        stats.notes++;
        stats.perCh[4]++;
        stats.perSection[sec.name]++;
        stats.perChPerSection[sec.name][4]++;
      }
    }
  }

  // Drums folded onto ch4.
  const drumEvents = [];
  function addDrum(stream, kind, srcCh, layerIndex, fixedOverride) {
    const src = srcChannel(sec, srcCh);
    const layer = src && src.layers.find(l => l.layer === layerIndex);
    if (!layer) return;
    for (const [t, sm64Note, dur, vel] of layer.events) {
      let k = kind;
      if (typeof kind === 'function') k = kind(sm64Note);
      if (!k) continue;
      const spec = DRUMS[k];
      const absTick = sec.startTick + t;
      const globalRow = Math.round(absTick * ROWS_PER_SOURCE_TICK);
      drumEvents.push({
        globalRow, kind: k, spec, absTick,
        cell: { ...midiToCell(spec.midi, spec.duration), patch: P[spec.preset], _fixed: true, _fixedDuration: spec.duration },
        info: { source: `${sec.name}:ch${srcCh}L${layerIndex}(${k})`, start: absTick, sm64Note, dur, vel, sectionEndRow },
      });
    }
  }
  if (sec.name === 'Intro') {
    addDrum('tamb', 'tamb', 9, 0);
    addDrum('hihat', (note) => (note < 24 ? 'hat' : 'openhat'), 10, 0);
    addDrum('snare', 'snare', 13, 0);
    addDrum('kick', 'kick', 14, 0);
  } else {
    addDrum('tamb', 'tamb', 9, 0);
    addDrum('hihat', 'hat', 10, 0);
    addDrum('snare', 'snare', 13, 0);
    addDrum('kick', 'kick', 14, 0);
    addDrum('tom', 'tom', 14, 1);
  }
  // Resolve same-row collisions by priority (stronger hit wins).
  const drumByRow = new Map();
  for (const ev of drumEvents) {
    const cur = drumByRow.get(ev.globalRow);
    if (!cur || ev.spec.prio > cur.spec.prio) drumByRow.set(ev.globalRow, ev);
  }
  // Drop lower-priority drum hits immediately adjacent (within 1 row) to a
  // stronger hit so the monophonic channel does not machine-gun two bursts
  // 20 ms apart (e.g. source tambourine 1 tick before a snare).
  const sortedDrum = [...drumByRow.values()].sort((a, b) => a.globalRow - b.globalRow);
  for (let i = 0; i < sortedDrum.length; i++) {
    const ev = sortedDrum[i];
    let drop = false;
    for (const j of [i - 1, i + 1]) {
      const nb = sortedDrum[j];
      if (!nb) continue;
      if (Math.abs(nb.globalRow - ev.globalRow) <= 1 && nb.spec.prio > ev.spec.prio) { drop = true; break; }
    }
    if (drop) {
      stats.drumDrops.push({ row: ev.globalRow, kind: ev.kind });
      continue;
    }
    const bar = Math.floor(ev.globalRow / ROWS);
    const row = ev.globalRow % ROWS;
    if (bar < 0 || bar >= BARS) continue;
    if (put(bar, row, 4, ev.cell, ev.info, ev.spec.prio)) {
      stats.notes++;
      stats.perCh[4]++;
      stats.perSection[sec.name]++;
      stats.perChPerSection[sec.name][4]++;
    }
  }
}

// Convert source durations to SND ticks, clip notes at the next event on the
// same channel / section boundary, and split notes longer than the 255-tick
// hardware limit into seamless same-pitch sustains. Fixed drum hits keep
// their short fixed duration (also clipped by the next event).
const finalBars = emptyBars();
for (let ch = 0; ch < 5; ch++) {
  const list = [];
  for (let b = 0; b < BARS; b++) {
    for (let r = 0; r < ROWS; r++) {
      const cell = rowsByBar[b][r][ch];
      if (cell) list.push({ globalRow: b * ROWS + r, bar: b, row: r, cell });
    }
  }
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const nextRow = i + 1 < list.length ? list[i + 1].globalRow : BARS * ROWS;
    const endRow = Math.min(nextRow, item.cell._info.sectionEndRow, BARS * ROWS);
    const span = Math.max(1, endRow - item.globalRow);
    if (item.cell._fixed) {
      const durationTicks = Math.max(1, Math.min(item.cell._fixedDuration, span * STEP_TICKS, MAX_NOTE_TICKS));
      const bar = Math.floor(item.globalRow / ROWS);
      const row = item.globalRow % ROWS;
      if (finalBars[bar][row][ch]) throw new Error(`Finalize collision ch${ch} bar${bar} row${row}`);
      const { _durRows, _fixed, _fixedDuration, _priority, _info, ...clean } = item.cell;
      finalBars[bar][row][ch] = { ...clean, duration: durationTicks };
      continue;
    }
    const durRows = Math.min(item.cell._durRows, span);
    let remaining = durRows;
    let offset = 0;
    let first = true;
    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_CHUNK_ROWS);
      const durationTicks = Math.min(MAX_NOTE_TICKS, chunk * STEP_TICKS);
      const startGlobalRow = item.globalRow + offset;
      const bar = Math.floor(startGlobalRow / ROWS);
      const row = startGlobalRow % ROWS;
      if (finalBars[bar][row][ch]) throw new Error(`Finalize collision ch${ch} bar${bar} row${row}`);
      const { _durRows, _fixed, _fixedDuration, _priority, _info, ...clean } = item.cell;
      finalBars[bar][row][ch] = { ...clean, duration: durationTicks };
      if (!first) stats.longExtensions++;
      first = false;
      remaining -= chunk;
      offset += chunk;
    }
  }
}

// Clean patch markers: omit patch when it equals the channel default.
for (let b = 0; b < BARS; b++) {
  for (let r = 0; r < ROWS; r++) {
    for (let ch = 0; ch < 5; ch++) {
      const cell = finalBars[b][r][ch];
      if (!cell) continue;
      if (cell.patch === channelPatches[ch]) cell.patch = null;
    }
  }
}

// Deduplicate identical bars into patterns.
const sigToId = new Map();
const patterns = [];
const order = [];
for (let b = 0; b < BARS; b++) {
  const sig = JSON.stringify(finalBars[b]);
  let id = sigToId.get(sig);
  if (!id) {
    id = 'p' + (patterns.length + 1);
    sigToId.set(sig, id);
    patterns.push({ id, name: 'Bar ' + String(b).padStart(2, '0'), rows: finalBars[b] });
  }
  order.push(id);
}

console.log('Bars', BARS, 'rows/bar', ROWS, 'step', STEP_TICKS + ' ticks (' + ROW_MS + ' ms)', 'unique patterns', patterns.length, 'order length', order.length);
console.log('Placed notes', stats.notes, 'per channel', stats.perCh, 'merges/row collisions', stats.collisions.length, 'drum adjacency drops', stats.drumDrops.length, 'long-note sustain extensions', stats.longExtensions);
console.log('Per section', JSON.stringify(stats.perChPerSection));
for (const c of stats.collisions.slice(0, 20)) console.log('  collision', c.bar, c.row, 'ch' + c.ch, 'drop', c.dropped.source, 'keep', c.kept.source);
for (let b = 0; b < BARS; b++) {
  const counts = [0, 0, 0, 0, 0];
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < 5; c++) if (finalBars[b][r][c]) counts[c]++;
  console.log('  bar ' + String(b).padStart(2) + ': ' + counts.join(','));
}

const projectInput = {
  format: 'bssound',
  version: 1,
  title: 'Metal Cap (3D Game Mix)',
  stepTicks: STEP_TICKS,
  rowsPerPattern: ROWS,
  loop: true,
  channelWaves,
  channelRoles: ['music', 'music', 'music', 'music', 'music'],
  patches: presets,
  channelPatches,
  patterns,
  order,
  sfx: [],
  export: { songBase: 13000, songBank: 0, songRomOffset: 0, sfxBase: 13000, sfxBank: 0, sfxRomOffset: 0 },
};
const project = core.normalizeProject(projectInput);
const packed = core.packSong(project);
console.log('Packed bytes', packed.bytes.length, 'patterns', packed.patternCount, 'order', packed.orderLength, 'streamOffset', packed.patternStreamOffset, 'presetTableOffset', packed.presetTableOffset, 'presetTableLength', packed.presetTableLength);

const standalone = await core.exportProject(project, 'song-standalone');
if (!standalone.ok) throw new Error('standalone: ' + standalone.error);
const player = core.buildSongPlayer(project, {});
if (!player.ok) throw new Error('player: ' + player.error);
const data = core.buildSongData(project, {});
if (!data.ok) throw new Error('data: ' + data.error);
console.log('standalone bytes', standalone.binary.length, 'warnings', standalone.warnings);
console.log('player text len', player.text.length, 'warnings', player.warnings);
console.log('data bytes', data.binary.length, 'ram end', data.summary.ramEnd, 'rom', data.summary.romBank, data.summary.romOffset);

const sa = await core.assembleBscript(standalone.text);
const pl = await core.assembleBscript(player.text);
console.log('compiled standalone bytes', sa.bytes.length, 'player bytes', pl.bytes.length);

fs.writeFileSync(path.join(outDir, 'metal_cap_3d.bssound.json'), JSON.stringify(project, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'metal_cap_3d.bs'), standalone.text);
fs.writeFileSync(path.join(outDir, 'metal_cap_3d_player.bs'), player.text);
fs.writeFileSync(path.join(outDir, 'metal_cap_3d.bsrom'), data.romText);
console.log('Wrote Metal Cap 3D audio assets to', outDir);
