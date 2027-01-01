import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Builds a drum-free, five-voice Sound Studio cover of the Super Mario 64
// water theme "Dire, Dire Docks", remade from the SM64Water-3.mid reference.
//
// The MIDI reference is three progressive 50-bar passes (137.9999 BPM) over
// the same loop plus an 8-bar tail:
//   pass 1  Intro/Background + Lead (lead enters at bar 12)
//   pass 2  + Strings
//   pass 3  + Ocean Cave 2nd Background + Drums
// The four musical tracks are folded back into one 50-bar loop; the Drums
// track is removed completely and no percussion presets are generated.
//
// MIDI tracks in the reference:
//   Intro/Background (program 5, electric piano)  sustained low chord tones
//                                                  plus upper comp and D5/G5
//                                                  sparkle dyads
//   Lead (program 5/99 duplicates)                 electric piano melody
//   Strings (program 50)                           sustained chord pads
//   Ocean Cave 2nd Background (program 5/99)       low eighth-note arpeggio
//   Drums (channel 9)                              omitted
//
// Five monophonic tracker channels (all musical), each locked to one fixed
// instrument for the entire loop so no melody changes timbre mid-sequence:
//   ch0  strings pad top line                  (Warm Strings, triangle)
//   ch1  electric piano lead                   (Rhodes Lead, pulse)
//   ch2  background comp and high sparkle     (Rhodes Tri, triangle)
//   ch3  Ocean Cave low arpeggio               (Ocean Glass, sine)
//   ch4  background foundation bass            (Round Bass, triangle) --
//        replaces the removed drum channel with the low sustained harmony
//
// Source note table: examples/dire_docks_mid.json, a compact derived metadata
// file (no raw MIDI is stored in the repository).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const core = require(path.join(ROOT, 'soundEditor', 'sound-core.js'));

const srcPath = process.argv[2] || path.join(ROOT, 'examples', 'dire_docks_mid.json');
const outDir = process.argv[3] || path.join(ROOT, 'examples');
fs.mkdirSync(outDir, { recursive: true });
const source = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
if (!source.loopBars || !source.tracks) throw new Error('Missing loop/tracks data in MIDI note table');

// ---------- Tracker grid ----------
// Source is 137.9999 BPM 4/4: one bar is 4 * 434783 us = 1.73913 s.
// 20 ms tracker rows give 86.9565 rows/bar, so 87 rows is within 0.05% of
// the reference tempo (and fits the 128-row pattern limit).
const STEP_TICKS = 2; // 20 ms tracker row
const ROWS = 87;
const BARS = source.loopBars; // 50
const SOURCE_TICKS_PER_BAR = source.ticksPerBar; // 3840
const ROWS_PER_SOURCE_TICK = ROWS / SOURCE_TICKS_PER_BAR;
const MAX_NOTE_TICKS = 255;
const MAX_CHUNK_ROWS = Math.floor(MAX_NOTE_TICKS / STEP_TICKS); // 127 rows
const ROW_SECONDS = STEP_TICKS * 0.01;
const GRID_BAR_SECONDS = ROWS * ROW_SECONDS;
const SOURCE_BAR_SECONDS = (source.usPerQuarter * 4) / 1e6;
const TEMPO_ERROR_PCT = Math.abs(GRID_BAR_SECONDS - SOURCE_BAR_SECONDS) / SOURCE_BAR_SECONDS * 100;

// Song sections by bar, kept for diagnostics only (instrument choice is fixed).
function sectionOfBar(bar) {
  if (bar < 12) return 'A';   // intro vamp / first statement
  if (bar < 24) return 'B';   // main theme
  if (bar < 36) return 'C';   // descending progression
  if (bar < 44) return 'D';   // variation
  return 'E';                 // turnaround back to bar 0
}

console.log('Source MIDI', source.source, 'tempo', source.tempoBpm, 'BPM', 'bars', BARS,
  'bar', GRID_BAR_SECONDS.toFixed(3) + 's grid vs', SOURCE_BAR_SECONDS.toFixed(3) + 's source',
  '(' + TEMPO_ERROR_PCT.toFixed(3) + '% error)');

// ---------- Fixed instrument table ----------
// The reference uses electric piano (program 5), synth strings (program 50),
// and no pitched-drums track. Each of the five channels is locked to one
// instrument for the whole song: no per-note or per-section patch switching,
// so every melodic sequence keeps a consistent timbre from start to finish.
const presets = [
  { id: 'strings', name: 'Warm Strings', wave: 2, attack: 8, decay: 12, sustain: 180, release: 20, volume: 84, pulseWidth: 128 },
  { id: 'lead', name: 'Rhodes Lead', wave: 0, attack: 1, decay: 10, sustain: 110, release: 10, volume: 128, pulseWidth: 128 },
  { id: 'comp', name: 'Rhodes Tri', wave: 2, attack: 0, decay: 8, sustain: 60, release: 6, volume: 160, pulseWidth: 128 },
  { id: 'ocean', name: 'Ocean Glass', wave: 4, attack: 0, decay: 7, sustain: 42, release: 5, volume: 100, pulseWidth: 128 },
  { id: 'bass', name: 'Round Bass', wave: 2, attack: 0, decay: 4, sustain: 210, release: 5, volume: 68, pulseWidth: 128 },
];
const P = {};
presets.forEach((p, i) => { P[p.id] = i + 1; });

// No noise wave (3) is used anywhere: the drum track and all percussion
// presets have been removed.
if (presets.some(p => p.wave === 3)) throw new Error('Percussion/noise preset found in drum-free project');

const channelWaves = [2, 0, 2, 4, 2];
const channelPatches = [P.strings, P.lead, P.comp, P.ocean, P.bass];

// ---------- Tracker builder ----------
const rowsByBar = Array.from({ length: BARS }, () => Array.from({ length: ROWS }, () => [null, null, null, null, null]));
const stats = { notes: 0, perCh: [0, 0, 0, 0, 0], perBarCh: [] };

function midiToNoteOct(midi) {
  return { note: ((midi % 12) + 12) % 12, octave: Math.floor(midi / 12) - 1 };
}
function place(bar, row, ch, midi, patchId, kind, info) {
  if (bar < 0 || bar >= BARS || row < 0 || row >= ROWS) throw new Error('Out of range: ' + JSON.stringify({ bar, row, ch, midi, info }));
  if (rowsByBar[bar][row][ch]) throw new Error(`Collision bar ${bar} row ${row} ch ${ch}: ${JSON.stringify(info)} vs ${JSON.stringify(rowsByBar[bar][row][ch]._info)}`);
  const { note, octave } = midiToNoteOct(midi);
  const cell = { note, octave, duration: 0, wave: null, patch: patchId, _info: info, ...kind };
  rowsByBar[bar][row][ch] = cell;
  stats.notes++;
  stats.perCh[ch]++;
}

const fixed = (ticks) => ({ _fixedTicks: ticks });
const durRows = (rows) => ({ _durRows: rows });

// ---------- MIDI stream extraction ----------
const MIDI_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = (midi) => MIDI_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);

// Collapse notes that share an onset into one monophonic event; the compare
// function chooses which note carries the line.
function dedupeOnset(notes, compare) {
  const byTick = new Map();
  for (const n of notes) {
    if (!(n.dur > 0)) continue;
    const list = byTick.get(n.t) || [];
    list.push(n);
    byTick.set(n.t, list);
  }
  const out = [];
  for (const t of [...byTick.keys()].sort((a, b) => a - b)) {
    const list = byTick.get(t);
    list.sort(compare);
    out.push(list[0]);
  }
  return out;
}

const backgroundNotes = source.tracks.background.notes.map(n => ({ t: n.t, midi: n.m, dur: n.dur }));
const leadNotes = source.tracks.lead.notes.map(n => ({ t: n.t, midi: n.m, dur: n.dur }));
const stringsNotes = source.tracks.strings.notes.map(n => ({ t: n.t, midi: n.m, dur: n.dur }));
const oceanNotes = source.tracks.ocean.notes.map(n => ({ t: n.t, midi: n.m, dur: n.dur }));

// Split the polyphonic Intro/Background track into two mono voices:
//   ch4 foundation: low sustained chord tones up to G3 (MIDI 55)
//   ch2 comp:       upper broken-chord tones and high sparkle dyads (A3+)
const foundation = dedupeOnset(backgroundNotes.filter(n => n.midi <= 55), (a, b) => a.midi - b.midi || b.dur - a.dur);
const backgroundComp = dedupeOnset(backgroundNotes.filter(n => n.midi > 55), (a, b) => b.midi - a.midi || b.dur - a.dur);
const lead = dedupeOnset(leadNotes, (a, b) => b.midi - a.midi || b.dur - a.dur);
// Strings are mostly two-note pads: keep the top line as the pad melody.
const strings = dedupeOnset(stringsNotes, (a, b) => b.midi - a.midi || b.dur - a.dur);
// Ocean Cave background is already monophonic; dedupe protects against any
// overlapping duplicate just in case.
const ocean = dedupeOnset(oceanNotes, (a, b) => b.midi - a.midi || b.dur - a.dur);

// Convert a source-tick duration/position to tracker rows.
const toRows = (ticks) => Math.max(1, Math.round(ticks * ROWS_PER_SOURCE_TICK));
const globalRowOf = (t) => Math.round(t * ROWS_PER_SOURCE_TICK);

// Place a monophonic stream onto a tracker channel. Each note is clipped at
// the next onset on that channel (monophonic tracker behaviour) and its
// source duration, capped by roleMaxRows when given.
function placeStream(stream, ch, info, opts) {
  for (let i = 0; i < stream.length; i++) {
    const ev = stream[i];
    const gRow = globalRowOf(ev.t);
    const bar = Math.floor(gRow / ROWS);
    const row = gRow % ROWS;
    if (bar >= BARS) continue;
    const nextT = i + 1 < stream.length ? stream[i + 1].t : source.loopTicks;
    const gapTicks = Math.max(1, nextT - ev.t);
    const gapRows = toRows(gapTicks);
    let rowsWanted = toRows(ev.dur);
    if (opts.fillToNext) {
      rowsWanted = gapRows;
    } else {
      rowsWanted = Math.min(rowsWanted, gapRows);
      if (opts.maxRows) rowsWanted = Math.min(rowsWanted, opts.maxRows);
      if (opts.minRows) rowsWanted = Math.max(rowsWanted, Math.min(opts.minRows, gapRows));
    }
    place(bar, row, ch, ev.midi, channelPatches[ch], durRows(Math.max(1, rowsWanted)), {
      ...info, t: ev.t, dur: ev.dur, section: sectionOfBar(bar), noteName: noteName(ev.midi),
    });
  }
}

// ---------- ch0: strings pad top line (Warm Strings only) ----------
placeStream(strings, 0, { part: 'strings' }, {
  minRows: 4,
});

// ---------- ch1: electric piano lead (Rhodes Lead only) ----------
// All 127 melody notes keep the same pulse tone across bars 12-49.
placeStream(lead, 1, { part: 'lead' }, {
  maxRows: 44,
  minRows: 2,
});

// ---------- ch2: background comp and high sparkle (Rhodes Tri only) ----------
// Upper notes of the polyphonic Intro/Background track; the high D5/G5 dyads
// collapse to the top G5, all on the same triangle comp instrument.
placeStream(backgroundComp, 2, { part: 'comp' }, {
  maxRows: 65,
  minRows: 2,
});

// ---------- ch3: Ocean Cave low arpeggio (Ocean Glass only) ----------
// The eighth-note Ocean Cave 2nd Background arpeggio keeps one glassy sine
// timbre through every register and section.
placeStream(ocean, 3, { part: 'ocean' }, {
  maxRows: 44,
  minRows: 2,
});

// ---------- ch4: foundation bass (Round Bass only; replaces drum channel) ----------
// Low sustained chord tones from the Intro/Background track (D2..G3), played
// on one consistent triangle bass across the whole loop.
placeStream(foundation, 4, { part: 'foundation' }, {
  fillToNext: true,
});

console.log('Streams (after mono reduction):', {
  strings: strings.length,
  lead: lead.length,
  comp: backgroundComp.length,
  ocean: ocean.length,
  foundation: foundation.length,
  total: strings.length + lead.length + backgroundComp.length + ocean.length + foundation.length,
});
console.log('Presets', presets.length, presets.map(p => p.name).join(', '));

// =====================================================================
// DURATION FINALIZATION
// =====================================================================
const finalBars = Array.from({ length: BARS }, () => Array.from({ length: ROWS }, () => [null, null, null, null, null]));
let longExtensions = 0;
for (let ch = 0; ch < 5; ch++) {
  const list = [];
  for (let b = 0; b < BARS; b++) for (let r = 0; r < ROWS; r++) if (rowsByBar[b][r][ch]) list.push({ bar: b, row: r, globalRow: b * ROWS + r, cell: rowsByBar[b][r][ch] });
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const nextRow = i + 1 < list.length ? list[i + 1].globalRow : BARS * ROWS;
    if (item.cell._fixedTicks) {
      finalBars[item.bar][item.row][ch] = { note: item.cell.note, octave: item.cell.octave, duration: Math.min(MAX_NOTE_TICKS, item.cell._fixedTicks), wave: null, patch: item.cell.patch };
      continue;
    }
    // durRows clipped to next event on channel. Notes longer than 127 rows
    // are split into seamless same-pitch blocks at the 255-tick limit.
    const span = Math.max(1, nextRow - item.globalRow);
    const rows = Math.min(item.cell._durRows, span);
    let remaining = rows, offset = 0, first = true;
    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_CHUNK_ROWS);
      const ticks = Math.min(MAX_NOTE_TICKS, chunk * STEP_TICKS);
      const startGlobal = item.globalRow + offset;
      const b = Math.floor(startGlobal / ROWS), r = startGlobal % ROWS;
      if (b >= BARS) break;
      if (finalBars[b][r][ch]) throw new Error(`Finalize collision ch${ch} bar${b} row${r}`);
      finalBars[b][r][ch] = { note: item.cell.note, octave: item.cell.octave, duration: ticks, wave: null, patch: item.cell.patch };
      if (!first) longExtensions++;
      first = false;
      remaining -= chunk;
      offset += chunk;
    }
  }
}

// Clean default patches
for (let b = 0; b < BARS; b++) for (let r = 0; r < ROWS; r++) for (let ch = 0; ch < 5; ch++) {
  const c = finalBars[b][r][ch];
  if (c && c.patch === channelPatches[ch]) c.patch = null;
}

// Deduplicate bars into patterns
const sigToId = new Map();
const patterns = [];
const order = [];
stats.perBarCh = [];
for (let b = 0; b < BARS; b++) {
  const counts = [0, 0, 0, 0, 0];
  for (let r = 0; r < ROWS; r++) for (let ch = 0; ch < 5; ch++) if (finalBars[b][r][ch]) counts[ch]++;
  stats.perBarCh.push(counts);
  const sig = JSON.stringify(finalBars[b]);
  let id = sigToId.get(sig);
  if (!id) {
    id = 'p' + (patterns.length + 1);
    sigToId.set(sig, id);
    patterns.push({ id, name: 'Bar ' + String(b).padStart(2, '0'), rows: finalBars[b] });
  }
  order.push(id);
}

console.log('Bars', BARS, 'rows/bar', ROWS, 'unique patterns', patterns.length, 'order', order.join(' '));
console.log('Notes placed', stats.notes, 'per channel', stats.perCh, 'long extensions', longExtensions);
for (let b = 0; b < BARS; b++) console.log('  bar ' + String(b).padStart(2) + ': ' + stats.perBarCh[b].join(','));

const projectInput = {
  format: 'bssound',
  version: 1,
  title: 'Dire, Dire Docks (No-Drum MIDI Mix)',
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
console.log('Packed bytes', packed.bytes.length, 'patterns', packed.patternCount, 'order', packed.orderLength);

const standalone = await core.exportProject(project, 'song-standalone');
if (!standalone.ok) throw new Error('standalone: ' + standalone.error);
const player = core.buildSongPlayer(project, {});
if (!player.ok) throw new Error('player: ' + player.error);
const data = core.buildSongData(project, {});
if (!data.ok) throw new Error('data: ' + data.error);
const sa = await core.assembleBscript(standalone.text);
const pl = await core.assembleBscript(player.text);
console.log('compiled standalone bytes', sa.bytes.length, 'player bytes', pl.bytes.length, 'data bytes', data.binary.length);

fs.writeFileSync(path.join(outDir, 'dire_docks_3d.bssound.json'), JSON.stringify(project, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'dire_docks_3d.bs'), standalone.text);
fs.writeFileSync(path.join(outDir, 'dire_docks_3d_player.bs'), player.text);
fs.writeFileSync(path.join(outDir, 'dire_docks_3d.bsrom'), data.romText);
console.log('Wrote Dire, Dire Docks no-drum MIDI-mix audio assets to', outDir);
