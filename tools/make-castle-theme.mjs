import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Builds the Inside the Castle Walls (SM64 castle theme) Sound Studio project,
// standalone song, reusable player and BSROM data from the extracted sequence
// note table. Source table: examples/castle_inside_walls_seq.json, produced
// from Super Mario 64 (US) sound/sequences/us/04_level_inside_castle.m64
// (assets.json offset 8090832, size 2494) and sound bank 0E.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const core = require(path.join(ROOT, 'soundEditor', 'sound-core.js'));

const srcPath = process.argv[2] || path.join(ROOT, 'examples', 'castle_inside_walls_seq.json');
const outDir = process.argv[3] || path.join(ROOT, 'examples');
fs.mkdirSync(outDir, { recursive: true });
const source = JSON.parse(fs.readFileSync(srcPath, 'utf8'));

// ---------- Tracker grid ----------
// 145 BPM, 4/4: one source bar is 192 SM64 sequence ticks (1.655 s).
// 20 ms rows give 82.76 rows per bar; 83 rows is within 0.3% of the source
// tempo and stays under the 128-row pattern limit.
const STEP_TICKS = 2; // 20 ms tracker row
const ROW_MS = STEP_TICKS * 10;
const ROWS = 83;
const BARS = source.loopBars;
const SOURCE_TICKS_PER_BAR = source.ticksPerBar;
const ROWS_PER_SOURCE_TICK = ROWS / SOURCE_TICKS_PER_BAR;
const MAX_NOTE_TICKS = 255; // per-note SND duration limit (2.55 s)
const MAX_CHUNK_ROWS = Math.floor(MAX_NOTE_TICKS / STEP_TICKS); // 127 rows = 2.54 s

console.log('Source', source.sequence, 'bank', source.soundBank, 'tempo', source.tempo, 'BPM', 'bars', BARS);

// ---------- Shared sound preset table ----------
// Timbre / envelope choices follow sound bank 0E:
//   inst0-2 strings   envelope [6,32700][1,32700][32700,29430] hang, release 15
//   inst3    pizz     envelope [2,32700][136,0][32700,0] hang, release 43
//   inst4    trombone envelope [2,32700][1,32700][32700,29430] hang, release 119
// The N64 samples cannot be reproduced by the 5-channel synth. Sine waves
// (wave 4) keep the strings and trombone smooth instead of buzzy, while the
// ADSR shapes and faster decay preserve the pizzicato pluck. Sine voices have
// fewer harmonics and sound quieter at the same gain, so their preset volumes
// are raised to sit alongside the rest of the mix.
//
// Attack is 1 tick (10 ms) on purpose: the emulator crossfades a retriggered
// channel out over 10 ms, so a slower attack left a hole in the line on every
// note change. Pure tones turned that amplitude gating into audible sidebands
// (a buzzy/crunchy edge), especially on the short tracker notes.
const presets = [
  { id: 'strings', name: 'Castle Strings', wave: 4, attack: 1, decay: 2, sustain: 230, release: 14, volume: 175, pulseWidth: 128 },
  { id: 'pizz', name: 'Pizzicato Strings', wave: 4, attack: 1, decay: 34, sustain: 16, release: 5, volume: 220, pulseWidth: 128 },
  { id: 'trombone', name: 'Trombone', wave: 4, attack: 1, decay: 2, sustain: 225, release: 12, volume: 155, pulseWidth: 128 },
];
const P = {};
presets.forEach((p, i) => { P[p.id] = i + 1; });

// Project defaults: channels 0-2 strings, channel 3 pizzicato, channel 4 strings.
const channelWaves = [4, 4, 4, 4, 4];
const channelPatches = [P.strings, P.strings, P.strings, P.pizz, P.strings];

// ---------- Five-channel folding map ----------
// The N64 sequence has five channels, but channels 0-2 (and channel 4 in the
// last section) each run two simultaneous monophonic layers. Bssembler has
// five monophonic channels, so spare channels are used for the sustained
// secondary layers and the remaining layer pairs are merged, with layer 0
// taking priority when two notes land on the same tracker row:
//   S1/S2: ch0+L1, ch1+L1, ch2 L0, pizz, ch2 L1 (spare ch4)
//   S3:    ch0 L0, ch0 L1, ch1 L0, ch1 L1 (spare ch3), ch2 L0+L1
//   S4:    ch0+L1, ch1 L0, ch2+L1, ch1 L1 (spare ch3), ch4 L0+L1 (trombone)
// This preserves the dense lead lines while keeping the long bass layer and
// the second string line intact whenever a channel is free.
const SECTION_MAP = {
  S1: [
    [{ ch: 0, layer: 0, prio: 2 }, { ch: 0, layer: 1, prio: 1 }],
    [{ ch: 1, layer: 0, prio: 2 }, { ch: 1, layer: 1, prio: 1 }],
    [{ ch: 2, layer: 0, prio: 2 }],
    [{ ch: 3, layer: 0, prio: 2 }],
    [{ ch: 2, layer: 1, prio: 1 }],
  ],
  S2: [
    [{ ch: 0, layer: 0, prio: 2 }, { ch: 0, layer: 1, prio: 1 }],
    [{ ch: 1, layer: 0, prio: 2 }, { ch: 1, layer: 1, prio: 1 }],
    [{ ch: 2, layer: 0, prio: 2 }],
    [{ ch: 3, layer: 0, prio: 2 }],
    [{ ch: 2, layer: 1, prio: 1 }],
  ],
  S3: [
    [{ ch: 0, layer: 0, prio: 2 }],
    [{ ch: 0, layer: 1, prio: 2 }],
    [{ ch: 1, layer: 0, prio: 2 }],
    [{ ch: 1, layer: 1, prio: 2, patch: 'strings' }],
    [{ ch: 2, layer: 0, prio: 2 }, { ch: 2, layer: 1, prio: 1 }],
  ],
  S4: [
    [{ ch: 0, layer: 0, prio: 2 }, { ch: 0, layer: 1, prio: 1 }],
    [{ ch: 1, layer: 0, prio: 2 }],
    [{ ch: 2, layer: 0, prio: 2 }, { ch: 2, layer: 1, prio: 1 }],
    [{ ch: 1, layer: 1, prio: 2, patch: 'strings' }],
    [{ ch: 4, layer: 0, prio: 2, patch: 'trombone' }, { ch: 4, layer: 1, prio: 1, patch: 'trombone' }],
  ],
};

function emptyBars() {
  return Array.from({ length: BARS }, () => Array.from({ length: ROWS }, () => [null, null, null, null, null]));
}
const rowsByBar = emptyBars();
const stats = { collisions: [], longExtensions: 0, notes: 0, perCh: [0, 0, 0, 0, 0], perSection: {} };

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
    return false;
  }
  rowsByBar[bar][row][ch] = { ...cell, _priority: priority, _info: info };
  return true;
}

function midiFromSm64Note(note) {
  // gNoteFrequencies: index 39 is middle C (MIDI 60).
  return note + 21;
}
function cellFor(note, durationTicks, patchId) {
  const midi = midiFromSm64Note(note);
  return { note: midi % 12, octave: Math.floor(midi / 12) - 1, duration: durationTicks, wave: null, patch: patchId };
}

for (const sec of source.sections) {
  const map = SECTION_MAP[sec.name];
  if (!map) throw new Error('Missing channel map for section ' + sec.name);
  stats.perSection[sec.name] = 0;
  const sectionEndRow = (sec.startBar + sec.bars) * ROWS;
  for (let outCh = 0; outCh < 5; outCh++) {
    for (const spec of map[outCh]) {
      const srcCh = sec.channels.find(c => c.channel === spec.ch);
      const layer = srcCh && srcCh.layers.find(l => l.layer === spec.layer);
      if (!layer) throw new Error(`Missing source stream ${sec.name} ch${spec.ch} layer${spec.layer}`);
      const patchId = spec.patch ? P[spec.patch] : channelPatches[outCh];
      for (const ev of layer.events) {
        const [t, note, dur, vel] = ev;
        const absTick = sec.startBar * SOURCE_TICKS_PER_BAR + t;
        const globalRow = sec.startBar * ROWS + Math.round(t * ROWS_PER_SOURCE_TICK);
        const bar = Math.floor(globalRow / ROWS);
        const row = globalRow % ROWS;
        if (bar < 0 || bar >= BARS) throw new Error('Event outside loop: ' + JSON.stringify(ev));
        const durRows = Math.max(1, Math.round(dur * ROWS_PER_SOURCE_TICK));
        const cell = cellFor(note, durRows, patchId); // duration is converted to ticks after clipping
        const info = { source: `${sec.name}:ch${spec.ch}L${spec.layer}`, start: absTick, note, dur, vel, sectionEndRow };
        put(bar, row, outCh, { ...cell, _durRows: durRows, _sectionEndRow: sectionEndRow }, info, spec.prio);
      }
    }
  }
}

// Convert row durations to SND ticks (10 ms each), clip notes at the next event
// on the same channel / section boundary, and split notes longer than the
// 255-tick hardware duration limit into seamless same-pitch sustains.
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
    const endRow = Math.min(nextRow, item.cell._sectionEndRow, BARS * ROWS);
    const span = Math.max(1, endRow - item.globalRow);
    let remaining = Math.min(item.cell._durRows, span);
    let offset = 0;
    let first = true;
    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_CHUNK_ROWS);
      const durationTicks = Math.min(MAX_NOTE_TICKS, chunk * STEP_TICKS);
      const startGlobalRow = item.globalRow + offset;
      const bar = Math.floor(startGlobalRow / ROWS);
      const row = startGlobalRow % ROWS;
      if (finalBars[bar][row][ch]) throw new Error(`Finalize collision ch${ch} bar${bar} row${row}`);
      const { _priority, _info, _durRows, _sectionEndRow, ...clean } = item.cell;
      finalBars[bar][row][ch] = { ...clean, duration: durationTicks };
      if (!first) stats.longExtensions++;
      first = false;
      stats.notes++;
      stats.perCh[ch]++;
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
console.log('Placed notes', stats.notes, 'per channel', stats.perCh, 'merges/row collisions', stats.collisions.length, 'long-note sustain extensions', stats.longExtensions);
for (const c of stats.collisions.slice(0, 12)) console.log('  collision', c.bar, c.row, 'ch' + c.ch, 'drop', c.dropped.source, 'keep', c.kept.source);
for (let b = 0; b < BARS; b++) {
  const counts = [0, 0, 0, 0, 0];
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < 5; c++) if (finalBars[b][r][c]) counts[c]++;
  if (b < 4 || b === 8 || b === 16 || b === 27 || b === BARS - 1) console.log('  bar ' + String(b).padStart(2) + ': ' + counts.join(','));
}

const projectInput = {
  format: 'bssound',
  version: 1,
  title: 'Inside the Castle Walls (3D Game Mix)',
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

fs.writeFileSync(path.join(outDir, 'castle_inside_walls_3d.bssound.json'), JSON.stringify(project, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'castle_inside_walls_3d.bs'), standalone.text);
fs.writeFileSync(path.join(outDir, 'castle_inside_walls_3d_player.bs'), player.text);
fs.writeFileSync(path.join(outDir, 'castle_inside_walls_3d.bsrom'), data.romText);
console.log('Wrote Inside the Castle Walls 3D audio assets to', outDir);
