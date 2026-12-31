import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const core = require(path.join(ROOT, 'soundEditor', 'sound-core.js'));

const midPath = process.argv[2] || path.join(ROOT, 'examples', 'bobomb_battlefield_game_accurate.mid');
const outDir = process.argv[3] || path.join(ROOT, 'examples');
fs.mkdirSync(outDir, { recursive: true });

// ---------- MIDI reader ----------
const buf = fs.readFileSync(midPath);
let pos = 0;
function u16() { const v = buf.readUInt16BE(pos); pos += 2; return v; }
function u32() { const v = buf.readUInt32BE(pos); pos += 4; return v; }
function vlq() {
  let v = 0, b;
  do { b = buf[pos++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80);
  return v;
}
if (buf.toString('ascii', 0, 4) !== 'MThd') throw new Error('Not a MIDI file');
const hlen = buf.readUInt32BE(4);
const fmt = buf.readUInt16BE(8);
const ntrks = buf.readUInt16BE(10);
const div = buf.readUInt16BE(12);
if (fmt !== 1) throw new Error('Expected format 1 MIDI');

const chunkList = [];
let q = 8 + hlen;
for (let t = 0; t < ntrks; t++) {
  if (buf.toString('ascii', q, q + 4) !== 'MTrk') throw new Error('Expected MTrk at ' + q);
  const len = buf.readUInt32BE(q + 4);
  chunkList.push({ dataStart: q + 8, len, end: q + 8 + len });
  q += 8 + len;
}

function parseTrack(c) {
  let p = c.dataStart, tick = 0, status = 0;
  const notes = [], progs = [], metas = [];
  const active = new Map();
  function nextVlq() {
    let v = 0, b;
    do { b = buf[p++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80);
    return v;
  }
  while (p < c.end) {
    tick += nextVlq();
    let b0 = buf[p];
    if (b0 & 0x80) { status = b0; p++; } else { b0 = status; }
    if (status === 0xff) {
      const type = buf[p++];
      const l = nextVlq();
      const data = buf.subarray(p, p + l);
      p += l;
      if (type === 0x03) metas.push({ type: 'name', text: data.toString('latin1'), tick });
      else if (type === 0x51) metas.push({ type: 'tempo', tick, value: data.readUIntBE(0, 3) });
      continue;
    }
    if (status === 0xf0 || status === 0xf7) {
      const l = nextVlq();
      p += l;
      continue;
    }
    const type = status & 0xf0;
    const ch = status & 0x0f;
    if (type === 0xc0) {
      progs.push({ tick, ch, program: buf[p++] });
      continue;
    }
    if (type === 0xd0) { p += 1; continue; }
    const d1 = buf[p++], d2 = buf[p++];
    if (type === 0x90 && d2 > 0) {
      const key = ch + ':' + d1;
      if (!active.has(key)) active.set(key, []);
      active.get(key).push({ tick, vel: d2 });
    } else if (type === 0x80 || (type === 0x90 && d2 === 0)) {
      const key = ch + ':' + d1;
      const list = active.get(key);
      if (list && list.length) {
        const a = list.shift();
        notes.push({ ch, pitch: d1, start: a.tick, dur: Math.max(1, tick - a.tick), vel: a.vel });
      }
    }
  }
  return { notes, progs, metas };
}
const parsed = chunkList.map(parseTrack);

function trackByChannel(ch) {
  const idx = parsed.findIndex(t => t.notes.some(n => n.ch === ch));
  if (idx < 0) throw new Error('Missing MIDI track for channel ' + ch);
  return parsed[idx].notes;
}
const brass = trackByChannel(0);
const bass = trackByChannel(6);
const calliope = trackByChannel(7);
const guitar = trackByChannel(8);
const drums = trackByChannel(9);
console.log('MIDI tracks: brass', brass.length, 'bass', bass.length, 'calliope', calliope.length, 'guitar', guitar.length, 'drums', drums.length);

// ---------- Arrangement ----------
const STEP_TICKS = 2;      // 20 ms per tracker row
const ROWS = 106;          // one bar at 113.2 BPM (2.12 s)
const BARS = 34;
const MS_PER_MIDI_TICK = 530973 / 96 / 1000;
const HARDWARE_TICKS_PER_MIDI = MS_PER_MIDI_TICK / 10;
const ROWS_PER_MIDI_TICK = HARDWARE_TICKS_PER_MIDI / STEP_TICKS;
console.log({ msPerMidiTick: MS_PER_MIDI_TICK, hardwareTicksPerMidi: HARDWARE_TICKS_PER_MIDI, rowsPerMidiTick: ROWS_PER_MIDI_TICK });

function scaledDur(midiDur) {
  return Math.max(1, Math.min(255, Math.round(midiDur * HARDWARE_TICKS_PER_MIDI)));
}
function rowFor(bar, tick) {
  const local = tick - bar * 384;
  let r = Math.round(local * ROWS / 384);
  if (r < 0) r = 0;
  if (r >= ROWS) r = ROWS - 1;
  return r;
}
function emptyBars() {
  return Array.from({ length: BARS }, () => Array.from({ length: ROWS }, () => [null, null, null, null, null]));
}

// ---------- Shared sound preset table ----------
// Preset 0 is built in. Presets 1+ are 7-byte records in the shared table;
// each note pays only a channel/default change when its preset differs.
const presets = [
  // 1: round triangle bass, gentle sustain
  { id: 'bass', name: 'Bass', wave: null, attack: 0, decay: 5, sustain: 160, release: 4, volume: 235, pulseWidth: 128 },
  // 2: warm square/pulse brass lead
  { id: 'lead', name: 'Brass Lead', wave: null, attack: 2, decay: 10, sustain: 165, release: 7, volume: 190, pulseWidth: 112 },
  // 3: saw brass harmony bed
  { id: 'harmony', name: 'Brass Harmony', wave: null, attack: 2, decay: 12, sustain: 130, release: 8, volume: 140, pulseWidth: 128 },
  // 4: narrow-pulse calliope / carnival lead
  { id: 'calliope', name: 'Calliope', wave: null, attack: 1, decay: 4, sustain: 170, release: 5, volume: 175, pulseWidth: 64 },
  // 5: plucked clean guitar (square override, narrow pulse)
  { id: 'guitar', name: 'Clean Guitar', wave: 0, attack: 0, decay: 6, sustain: 70, release: 4, volume: 160, pulseWidth: 72 },
  // 6-10: noise percussion envelopes (wave override to noise for ch4 split low drums)
  { id: 'kick', name: 'Kick', wave: 3, attack: 0, decay: 4, sustain: 110, release: 2, volume: 240, pulseWidth: 128 },
  { id: 'snare', name: 'Snare', wave: 3, attack: 0, decay: 3, sustain: 80, release: 3, volume: 200, pulseWidth: 128 },
  { id: 'hat', name: 'Hat', wave: 3, attack: 0, decay: 1, sustain: 0, release: 1, volume: 135, pulseWidth: 128 },
  { id: 'cymbal', name: 'Cymbal', wave: 3, attack: 0, decay: 4, sustain: 60, release: 9, volume: 135, pulseWidth: 128 },
  { id: 'tom', name: 'Tom', wave: 3, attack: 0, decay: 4, sustain: 70, release: 3, volume: 190, pulseWidth: 128 },
  // 11: sustained lead guitar for the later solo section
  { id: 'guitarLead', name: 'Lead Guitar', wave: 1, attack: 1, decay: 10, sustain: 140, release: 7, volume: 190, pulseWidth: 128 },
];
const P = {};
presets.forEach((p, i) => { P[p.id] = i + 1; });

const rowsByBar = emptyBars();
const stats = { collisions: [], droppedGuitarChordNotes: [] };

function put(bar, row, ch, cell, info, priority = 0) {
  const cur = rowsByBar[bar][row][ch];
  if (cur) {
    const keepNew = info.start > cur._start || (info.start === cur._start && priority >= cur._priority);
    if (keepNew) {
      stats.collisions.push({ bar, row, ch, dropped: cur._info, kept: info });
      rowsByBar[bar][row][ch] = { ...cell, _priority: priority, _start: info.start, _info: info };
      return true;
    }
    stats.collisions.push({ bar, row, ch, dropped: info, kept: cur._info });
    return false;
  }
  rowsByBar[bar][row][ch] = { ...cell, _priority: priority, _start: info.start, _info: info };
  return true;
}

function cellFor(note, octave, duration, presetId) {
  return { note, octave, duration, wave: null, patch: presetId };
}

// Bass -> ch0 (triangle, preset 1)
for (const n of bass) {
  if (n.start >= BARS * 384) continue;
  const bar = Math.floor(n.start / 384);
  const row = rowFor(bar, n.start);
  const cell = cellFor(n.pitch % 12, Math.floor(n.pitch / 12) - 1, scaledDur(n.dur), P.bass);
  put(bar, row, 0, cell, { source: 'bass', pitch: n.pitch, start: n.start, dur: n.dur, vel: n.vel }, n.vel);
}

// Brass: dyads split into square lead (ch2) + saw harmony (ch3); harmony cells
// carry an explicit patch because ch3 defaults to the clean guitar.
const brassInRange = brass.filter(n => n.start < BARS * 384).sort((a, b) => a.start - b.start || b.pitch - a.pitch);
const dyads = [];
for (let i = 0; i < brassInRange.length; i++) {
  const a = brassInRange[i];
  if (a._paired) continue;
  let partner = -1;
  for (let j = i + 1; j < brassInRange.length; j++) {
    const b = brassInRange[j];
    if (b.start - a.start > 10) break;
    if (b._paired) continue;
    if (b.start < a.start + a.dur && Math.abs(b.pitch - a.pitch) >= 3) { partner = j; break; }
  }
  if (partner >= 0) {
    a._paired = true;
    brassInRange[partner]._paired = true;
    const hi = a.pitch >= brassInRange[partner].pitch ? a : brassInRange[partner];
    const lo = hi === a ? brassInRange[partner] : a;
    dyads.push([hi, lo]);
    lo._brassCh = 3;
    hi._brassCh = 2;
  }
}
for (const n of brassInRange) if (!n._brassCh) n._brassCh = 2;
console.log('Brass dyads', dyads.length, 'harmony', brassInRange.filter(n => n._brassCh === 3).length, 'lead', brassInRange.filter(n => n._brassCh === 2).length);
for (const n of brassInRange) {
  const bar = Math.floor(n.start / 384);
  const row = rowFor(bar, n.start);
  const ch = n._brassCh;
  const presetId = ch === 3 ? P.harmony : P.lead;
  const cell = cellFor(n.pitch % 12, Math.floor(n.pitch / 12) - 1, scaledDur(n.dur), presetId);
  put(bar, row, ch, cell, { source: ch === 3 ? 'brassHarmony' : 'brassLead', pitch: n.pitch, start: n.start, dur: n.dur, vel: n.vel }, n.vel);
}

// Calliope -> ch4 (square, narrow pulse preset 4); bars 0..17.
for (const n of calliope) {
  if (n.start >= BARS * 384) continue;
  const bar = Math.floor(n.start / 384);
  const row = rowFor(bar, n.start);
  const cell = cellFor(n.pitch % 12, Math.floor(n.pitch / 12) - 1, scaledDur(n.dur), P.calliope);
  put(bar, row, 4, cell, { source: 'calliope', pitch: n.pitch, start: n.start, dur: n.dur, vel: n.vel }, n.vel);
}

// Drums
function drumPresetId(p) {
  if (p === 35 || p === 36) return P.kick;
  if (p === 38 || p === 40) return P.snare;
  if (p === 42 || p === 44) return P.hat;
  if (p === 46 || p === 49 || p === 51 || p === 52 || p === 55 || p === 57) return P.cymbal;
  if (p === 37 || p === 41 || p === 43 || p === 45 || p === 47 || p === 48 || p === 50) return P.tom;
  return P.snare;
}
function drumSpec(p) {
  const durOf = (q) => {
    if (q === 42) return 3;
    if (q === 51) return 6;
    if (q === 46) return 14;
    if (q === 43 || q === 45 || q === 37) return 8;
    return 10;
  };
  let spec;
  if (p === 36) spec = { note: 0, octave: 2, duration: durOf(p) };
  else if (p === 40) spec = { note: 0, octave: 6, duration: durOf(p) };
  else if (p === 42) spec = { note: 11, octave: 8, duration: durOf(p) };
  else if (p === 46) spec = { note: 0, octave: 8, duration: durOf(p) };
  else if (p === 51) spec = { note: 7, octave: 8, duration: durOf(p) };
  else if (p === 43 || p === 45 || p === 37) spec = { note: 4, octave: 3, duration: durOf(p) };
  else spec = { note: 0, octave: 6, duration: durOf(p) };
  return { ...spec, patchId: drumPresetId(p) };
}
function drumChoice(pitches, maxDur, split) {
  const has = p => pitches.includes(p);
  const withDur = (p) => {
    const s = drumSpec(p);
    if (p === 36 || p === 40 || p === 49) s.duration = Math.max(4, Math.min(20, scaledDur(maxDur)));
    return s;
  };
  if (split) {
    let cym = null;
    if (has(46)) cym = 46; else if (has(51)) cym = 51; else if (has(42)) cym = 42; else if (has(49)) cym = 49;
    let low = null;
    if (has(40)) low = 40; else if (has(36)) low = 36; else if (has(43)) low = 43; else if (has(45)) low = 45; else if (has(37)) low = 37;
    return { cym: cym != null ? withDur(cym) : null, low: low != null ? withDur(low) : null };
  }
  let pick = null;
  const order = [46, 49, 40, 36, 51, 42, 43, 45, 37];
  for (const p of order) if (has(p)) { pick = p; break; }
  if (pick === null) pick = Math.min(...pitches);
  return { merged: withDur(pick) };
}
const drumGroups = new Map();
for (const n of drums) {
  if (n.start >= BARS * 384) continue;
  const bar = Math.floor(n.start / 384);
  const row = rowFor(bar, n.start);
  const key = bar + ':' + row;
  if (!drumGroups.has(key)) drumGroups.set(key, { bar, row, notes: [] });
  drumGroups.get(key).notes.push(n);
}
for (const { bar, row, notes } of drumGroups.values()) {
  const pitches = [...new Set(notes.map(n => n.pitch))];
  const maxDur = Math.max(...notes.map(n => n.dur));
  const start = Math.min(...notes.map(n => n.start));
  const split = bar >= 18 && bar <= 33;
  if (split) {
    const ch = drumChoice(pitches, maxDur, true);
    if (ch.cym) {
      const cell = cellFor(ch.cym.note, ch.cym.octave, ch.cym.duration, ch.cym.patchId);
      put(bar, row, 1, cell, { source: 'drumCym', pitches, start, dur: maxDur }, 50);
    }
    if (ch.low) {
      const cell = cellFor(ch.low.note, ch.low.octave, ch.low.duration, ch.low.patchId);
      put(bar, row, 4, cell, { source: 'drumLow', pitches, start, dur: maxDur }, 50);
    }
  } else {
    const ch = drumChoice(pitches, maxDur, false);
    const cell = cellFor(ch.merged.note, ch.merged.octave, ch.merged.duration, ch.merged.patchId);
    put(bar, row, 1, cell, { source: 'drum', pitches, start, dur: maxDur }, 50);
  }
}

// Clean Guitar -> ch3 (square pulse pluck; later solo uses saw lead patch).
// The channel default is the regular guitar preset, so only harmony, solo and
// drum cells need explicit patch bytes.
const guitarInRange = guitar.filter(n => n.start < BARS * 384).sort((a, b) => a.start - b.start || a.pitch - b.pitch);
for (const n of guitarInRange) {
  const bar = Math.floor(n.start / 384);
  const row = rowFor(bar, n.start);
  const presetId = bar >= 26 ? P.guitarLead : P.guitar;
  const cell = cellFor(n.pitch % 12, Math.floor(n.pitch / 12) - 1, scaledDur(n.dur), presetId);
  const ok = put(bar, row, 3, cell, { source: 'guitar', pitch: n.pitch, start: n.start, dur: n.dur, vel: n.vel }, n.vel);
  if (!ok) stats.droppedGuitarChordNotes.push({ bar, row, pitch: n.pitch, vel: n.vel });
}

// Choose most frequent drum patch on ch1 as its channel default.
const freq = new Map();
for (let b = 0; b < BARS; b++) for (let r = 0; r < ROWS; r++) {
  const c = rowsByBar[b][r][1];
  if (c) freq.set(c.patch, (freq.get(c.patch) || 0) + 1);
}
let drumDefault = P.hat;
let best = -1;
for (const [id, count] of freq) if (count > best) { best = count; drumDefault = id; }
console.log('Drum patch frequency on ch1', [...freq.entries()].map(([id, n]) => `${presets[id - 1].id}:${n}`).join(', '), '=> default', presets[drumDefault - 1].id);
const channelPatches = [P.bass, drumDefault, P.lead, P.guitar, P.calliope];

// Clean internal markers into final cells (patch null when equal to channel default).
const bars = [];
for (let b = 0; b < BARS; b++) {
  const rows = rowsByBar[b].map(row => row.map((cell, ch) => {
    if (!cell) return null;
    const { _priority, _start, _info, ...clean } = cell;
    clean.patch = clean.patch === channelPatches[ch] ? null : clean.patch;
    return clean;
  }));
  bars.push(rows);
}

// Deduplicate identical bars into patterns.
const sigToId = new Map();
const patterns = [];
const order = [];
for (let b = 0; b < BARS; b++) {
  const sig = JSON.stringify(bars[b]);
  let id = sigToId.get(sig);
  if (!id) {
    id = 'p' + (patterns.length + 1);
    sigToId.set(sig, id);
    patterns.push({ id, name: 'Bar ' + String(b).padStart(2, '0'), rows: bars[b] });
  }
  order.push(id);
}
console.log('Bars', BARS, 'unique patterns', patterns.length, 'order length', order.length);
console.log('Collisions', stats.collisions.length);
for (const c of stats.collisions.slice(0, 40)) console.log('  coll', c.bar, c.row, 'ch' + c.ch, 'drop', JSON.stringify(c.dropped), 'keep', JSON.stringify(c.kept));
if (stats.droppedGuitarChordNotes.length) console.log('Dropped guitar chord notes (mono channel):', stats.droppedGuitarChordNotes);

let totalEvents = 0;
const perCh = [0, 0, 0, 0, 0], perChPerBar = {};
for (let b = 0; b < BARS; b++) {
  perChPerBar[b] = [0, 0, 0, 0, 0];
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < 5; c++) if (bars[b][r][c]) { totalEvents++; perCh[c]++; perChPerBar[b][c]++; }
}
console.log('Total events', totalEvents, 'per channel', perCh);
for (let b = 0; b < BARS; b++) console.log('  ' + String(b).padStart(2) + ': ' + perChPerBar[b].join(','));

const projectInput = {
  format: 'bssound',
  version: 1,
  title: 'Bob-omb Battlefield (3D Game Mix)',
  stepTicks: STEP_TICKS,
  rowsPerPattern: ROWS,
  loop: true,
  channelWaves: [2, 3, 0, 1, 0],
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

// Compilation checks.
const sa = await core.assembleBscript(standalone.text);
const pl = await core.assembleBscript(player.text);
console.log('compiled standalone bytes', sa.bytes.length, 'player bytes', pl.bytes.length);

fs.writeFileSync(path.join(outDir, 'bobomb_battlefield_3d.bssound.json'), JSON.stringify(project, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'bobomb_battlefield_3d.bs'), standalone.text);
fs.writeFileSync(path.join(outDir, 'bobomb_battlefield_3d_player.bs'), player.text);
fs.writeFileSync(path.join(outDir, 'bobomb_battlefield_3d.bsrom'), data.romText);
console.log('Wrote Bob-omb Battlefield 3D audio assets to', outDir);
