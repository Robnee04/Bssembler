import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Builds a from-scratch five-voice Sound Studio cover of the Metal Cap /
// Metallic Mario theme, closely following the reference remaster
// (Super Mario 64 Remastered - Metallic Mario, 147 BPM):
//
//   intro bar 1  chromatic chord fanfare (D -> F -> G -> G# blossom)
//   intro bar 2  F / D power-chord riff following the melody rhythm (quiet)
//   intro bar 3  E / C chord riff with full kick/bass/crash entrance
//   loop bars 0-11  full band: organ melody, saw bass, 16th arp, brass stabs
//                   (bars 0-3 & 8-11) or organ harmony (bars 4-7), full drums
//   loop bars 12-13 F/D then E/C chord riff breakdown with melody, arp, kick
//
// The six-string-like power chords, the organ lead/harmony, the saw bass, the
// square/sine arpeggio, the brass stabs and the individual drum hits all switch
// presets on the fly per cell (cell.patch), so one channel covers several
// instruments as the song moves between sections.
//
// Source note table: examples/metal_cap_seq.json, produced from Super Mario 64
// (US) sound/sequences/us/0F_event_metal_cap.m64 (offset 8134848, size 2770)
// and sound bank 18. Note data is only used for the source-timed melody, bass,
// arpeggio, stabs and harmony; intro/breakdown riffs, drums and the whole
// orchestration are authored here.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const core = require(path.join(ROOT, 'soundEditor', 'sound-core.js'));

const srcPath = process.argv[2] || path.join(ROOT, 'examples', 'metal_cap_seq.json');
const outDir = process.argv[3] || path.join(ROOT, 'examples');
fs.mkdirSync(outDir, { recursive: true });
const source = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
const introSec = source.sections.find(s => s.name === 'Intro');
const loopSec = source.sections.find(s => s.name === 'Loop');
if (!introSec || !loopSec) throw new Error('Missing Intro/Loop sections in source');

// ---------- Tracker grid ----------
const STEP_TICKS = 2; // 20 ms tracker row
const ROW_MS = STEP_TICKS * 10;
const ROWS = 82;
const BARS = 17; // 3 intro bars + 14 loop bars (12 full + 2 breakdown)
const SOURCE_TICKS_PER_BAR = source.ticksPerBar;
const ROWS_PER_SOURCE_TICK = ROWS / SOURCE_TICKS_PER_BAR;
const MAX_NOTE_TICKS = 255;
const MAX_CHUNK_ROWS = Math.floor(MAX_NOTE_TICKS / STEP_TICKS);
const INTRO_BARS = 3;

// 16th-note positions in the 82-row bar grid (147 BPM, one 16th = 102.04 ms).
const S16 = [];
for (let s = 0; s < 16; s++) S16.push(Math.round(s * ROWS / 16));

console.log('Source sequence', source.sequence, 'bank', source.soundBank, 'tempo', source.tempo, 'BPM');

// ---------- Instrument presets ----------
// Melodic voices
//   organLead  25% pulse - reedy lead organ
//   organBright thinner pulse - intro/chromatic top line
//   organChord  50% pulse - organ harmony and chord layer
//   bassSaw     sawtooth - thick low end with harmonics
//   arpSquare   narrow pluck - 16th arpeggio D5
//   arpChime    sine bell    - arpeggio D6 answer / pickup top notes
//   chimePing   brighter sine - pickup chord tops
//   brassBig    sawtooth long stab - power-chord hits
//   brassStab   sawtooth short stab - loop orchestra hits
//   stabSquare  pulse stab - D/C chord contrast (switched per chord)
// Drums / percussion (ch4 and intro crash)
//   kickHigh sine 103.8 Hz (G#2) - beats 1 & 3
//   kickLow  sine 98.0 Hz  (G2)  - beats 2 & 4 (source kick-tom layer)
//   snare, hat, shaker, crash    - band-passed noise
const presets = [
  { id: 'organLead', name: 'Pulse Organ', wave: 0, attack: 2, decay: 6, sustain: 200, release: 9, volume: 98, pulseWidth: 64 },
  { id: 'organBright', name: 'Bright Organ', wave: 0, attack: 1, decay: 4, sustain: 185, release: 7, volume: 100, pulseWidth: 40 },
  { id: 'organChord', name: 'Chord Organ', wave: 0, attack: 1, decay: 5, sustain: 185, release: 7, volume: 88, pulseWidth: 128 },
  { id: 'bassSaw', name: 'Saw Bass', wave: 1, attack: 0, decay: 5, sustain: 215, release: 4, volume: 195, pulseWidth: 128 },
  { id: 'arpSquare', name: 'Square Arp', wave: 0, attack: 0, decay: 3, sustain: 20, release: 2, volume: 78, pulseWidth: 96 },
  { id: 'arpChime', name: 'Arp Chime', wave: 4, attack: 0, decay: 7, sustain: 0, release: 3, volume: 82, pulseWidth: 128 },
  { id: 'chimePing', name: 'Chime Ping', wave: 4, attack: 0, decay: 10, sustain: 0, release: 4, volume: 190, pulseWidth: 128 },
  { id: 'pickupBrass', name: 'Pickup Warm', wave: 2, attack: 0, decay: 10, sustain: 120, release: 10, volume: 58, pulseWidth: 128 },
  { id: 'pickupSquare', name: 'Pickup Hollow', wave: 0, attack: 0, decay: 10, sustain: 120, release: 10, volume: 48, pulseWidth: 128 },
  { id: 'pickupOrgan', name: 'Pickup Reed', wave: 0, attack: 1, decay: 8, sustain: 160, release: 8, volume: 42, pulseWidth: 96 },
  { id: 'pickupPing', name: 'Pickup Ping', wave: 4, attack: 0, decay: 12, sustain: 0, release: 5, volume: 42, pulseWidth: 128 },
  { id: 'chromBrass', name: 'Riser Brass', wave: 1, attack: 0, decay: 8, sustain: 110, release: 8, volume: 120, pulseWidth: 128 },
  { id: 'chromSquare', name: 'Riser Square', wave: 0, attack: 0, decay: 5, sustain: 40, release: 5, volume: 110, pulseWidth: 64 },
  { id: 'chromLead', name: 'Riser Organ', wave: 0, attack: 2, decay: 6, sustain: 200, release: 9, volume: 135, pulseWidth: 64 },
  { id: 'chromBright', name: 'Riser Top', wave: 0, attack: 1, decay: 4, sustain: 185, release: 7, volume: 135, pulseWidth: 40 },
  { id: 'chromRoot', name: 'Riser Bass', wave: 1, attack: 0, decay: 5, sustain: 215, release: 4, volume: 105, pulseWidth: 128 },
  { id: 'chromCrash', name: 'Riser Crash', wave: 3, attack: 0, decay: 14, sustain: 110, release: 10, volume: 220, pulseWidth: 128 },
  { id: 'brassBig', name: 'Big Brass', wave: 1, attack: 0, decay: 8, sustain: 110, release: 8, volume: 160, pulseWidth: 128 },
  { id: 'brassStab', name: 'Brass Stab', wave: 1, attack: 0, decay: 5, sustain: 55, release: 6, volume: 125, pulseWidth: 128 },
  { id: 'stabSquare', name: 'Square Stab', wave: 0, attack: 0, decay: 5, sustain: 40, release: 5, volume: 138, pulseWidth: 64 },
  { id: 'kickHigh', name: 'Kick Hi', wave: 4, attack: 0, decay: 12, sustain: 0, release: 3, volume: 255, pulseWidth: 128 },
  { id: 'kickLow', name: 'Kick Lo', wave: 4, attack: 0, decay: 15, sustain: 0, release: 4, volume: 255, pulseWidth: 128 },
  { id: 'snare', name: 'Snare', wave: 3, attack: 0, decay: 3, sustain: 0, release: 3, volume: 220, pulseWidth: 128 },
  { id: 'hat', name: 'Hi-Hat', wave: 3, attack: 0, decay: 1, sustain: 0, release: 1, volume: 130, pulseWidth: 128 },
  { id: 'shaker', name: 'Shaker', wave: 3, attack: 0, decay: 1, sustain: 0, release: 1, volume: 90, pulseWidth: 128 },
  { id: 'crash', name: 'Crash', wave: 3, attack: 0, decay: 16, sustain: 70, release: 10, volume: 200, pulseWidth: 128 },
];
const P = {};
presets.forEach((p, i) => { P[p.id] = i + 1; });

const channelWaves = [0, 1, 0, 1, 3];
const channelPatches = [P.organLead, P.bassSaw, P.arpSquare, P.brassStab, P.hat];

// ---------- Tracker builder ----------
const rowsByBar = Array.from({ length: BARS }, () => Array.from({ length: ROWS }, () => [null, null, null, null, null]));
const stats = { notes: 0, perCh: [0, 0, 0, 0, 0], perBarCh: [] };

function midiToNoteOct(midi) {
  return { note: ((midi % 12) + 12) % 12, octave: Math.floor(midi / 12) - 1 };
}
// cell kinds: fixedTicks (drums/chords/stabs), durRows (source melody/chime),
// holdToNext (bass)
function place(bar, row, ch, midi, patchId, kind, info) {
  if (bar < 0 || bar >= BARS || row < 0 || row >= ROWS) throw new Error('Out of range: ' + JSON.stringify({ bar, row, ch, midi, info }));
  if (rowsByBar[bar][row][ch]) throw new Error(`Collision bar ${bar} row ${row} ch ${ch}: ${JSON.stringify(info)} vs ${JSON.stringify(rowsByBar[bar][row][ch]._info)}`);
  const { note, octave } = midiToNoteOct(midi);
  const cell = { note, octave, duration: 0, wave: null, patch: patchId, _info: info, ...kind };
  rowsByBar[bar][row][ch] = cell;
  stats.notes++;
  stats.perCh[ch]++;
}

// Source stream sources (MIDI = SM64 note + 21).
const loopEvents = (chNum, layerNum) => loopSec.channels.find(c => c.channel === chNum).layers.find(l => l.layer === layerNum).events;
const organLoop = loopEvents(0, 0);
const harmLoop = loopEvents(0, 1);
const bassLoop = loopEvents(1, 0);
const arpLoop = loopEvents(2, 0);
const stabLoop = loopEvents(3, 0);
const organIntro = introSec.channels.find(c => c.channel === 0).layers.find(l => l.layer === 0).events;

// Place helper for a source loop event into loop bar `lb` (global bar 3+lb).
function loopLocalRow(t, lb) {
  // Use global source tick to keep rounding consistent with the 82-row grid.
  return Math.round((loopSec.startTick + t) * ROWS_PER_SOURCE_TICK) - (INTRO_BARS + lb) * ROWS;
}
function loopEventsInBar(events, lb) {
  const t0 = lb * SOURCE_TICKS_PER_BAR, t1 = t0 + SOURCE_TICKS_PER_BAR;
  return events.filter(e => e[0] >= t0 && e[0] < t1);
}

// Event kind helpers
const fixed = (ticks) => ({ _fixedTicks: ticks });
const durRows = (rows) => ({ _durRows: rows });
const hold = () => ({ _holdToNext: true });

// =====================================================================
// INTRO BAR 0 - chromatic chord fanfare (D, F, G, G#; second pass 8va top)
// =====================================================================
{
  const chordSteps = [
    // [root midi bass, mid tone ch2, mid tone ch3, top ch0, top8 ch0]
    [38, 57, 62, 66, 78], // D major: D2 / A3 / D4 / F#4 / F#5
    [41, 60, 65, 69, 81], // F major: F2 / C4 / F4 / A4 / A5
    [43, 62, 67, 71, 83], // G major: G2 / D4 / G4 / B4 / B5
    [44, 63, 68, 72, 84], // G# major: G#2 / D#4 / G#4 / C5 / C6
  ];
  for (let i = 0; i < 8; i++) {
    const c = chordSteps[i % 4];
    const s = i * 2;
    const row = S16[s];
    const second = i >= 4;
    // 2nd pass switches the inner chord voices from brassBig to stabSquare
    // and the top line to organBright.
    const innerPatch = second ? P.chromSquare : P.chromBrass;
    const topPatch = second ? P.chromBright : P.chromLead;
    place(0, row, 0, second ? c[4] : c[3], topPatch, fixed(16), { section: 'Intro', part: 'chrom-top', i });
    place(0, row, 1, c[0], P.chromRoot, fixed(16), { section: 'Intro', part: 'chrom-root', i });
    place(0, row, 2, c[1], innerPatch, fixed(16), { section: 'Intro', part: 'chrom-mid', i });
    place(0, row, 3, c[2], innerPatch, fixed(16), { section: 'Intro', part: 'chrom-mid', i });
  }
  // Crash cymbal shimmer on both 4-chord passes.
  place(0, S16[0], 4, 103, P.chromCrash, fixed(40), { section: 'Intro', part: 'crash' });
  place(0, S16[8], 4, 103, P.chromCrash, fixed(40), { section: 'Intro', part: 'crash' });
}

// =====================================================================
// INTRO BAR 1 - pickup F / D power-chord riff (melody rhythm)
// F hits at 16ths 0,2,4,7,9,12,14; D hits at 6,11,13.
// Voicings mirror the reference: F3 C4 F4 C5 G5 and D3 D4 A4 D5 D6.
// =====================================================================
const RIFF_F = [0, 2, 4, 7, 9, 12, 14];
const RIFF_D = [6, 11, 13];
for (const s of RIFF_F) {
  const row = S16[s];
  place(1, row, 0, 65, P.pickupOrgan, fixed(14), { section: 'Intro', part: 'pickup-F' }); // F4
  place(1, row, 1, 53, P.pickupBrass, fixed(14), { section: 'Intro', part: 'pickup-F' });  // F3
  place(1, row, 2, 60, P.pickupBrass, fixed(14), { section: 'Intro', part: 'pickup-F' });  // C4
  place(1, row, 3, 72, P.pickupBrass, fixed(14), { section: 'Intro', part: 'pickup-F' });  // C5
  place(1, row, 4, 79, P.pickupPing, fixed(14), { section: 'Intro', part: 'pickup-F' }); // G5
}
for (const s of RIFF_D) {
  const row = S16[s];
  place(1, row, 0, 62, P.pickupOrgan, fixed(14), { section: 'Intro', part: 'pickup-D' }); // D4
  place(1, row, 1, 50, P.pickupSquare, fixed(14), { section: 'Intro', part: 'pickup-D' });  // D3
  place(1, row, 2, 69, P.pickupSquare, fixed(14), { section: 'Intro', part: 'pickup-D' });  // A4
  place(1, row, 3, 74, P.pickupSquare, fixed(14), { section: 'Intro', part: 'pickup-D' });  // D5
  place(1, row, 4, 86, P.pickupPing, fixed(14), { section: 'Intro', part: 'pickup-D' });   // D6
}

// =====================================================================
// INTRO BAR 2 - full-band E / C chord riff (same rhythm as pickup)
// E hits: E3 B3 E4 G#4; C hits: C3 G3 C4 G4. Bass C2 on beats 2 & 4,
// four-on-the-floor kick + offbeat hats/shakers, crash on the entrance.
// =====================================================================
for (const s of RIFF_F) { // E chord hits
  const row = S16[s];
  place(2, row, 0, 64, P.organLead, fixed(14), { section: 'Intro', part: 'bar2-E' }); // E4
  // ch2 plays a crash instead of B3 on the very first hit (full-band entrance).
  if (s !== 0) place(2, row, 2, 59, P.brassBig, fixed(14), { section: 'Intro', part: 'bar2-E' }); // B3
  place(2, row, 3, 68, P.brassBig, fixed(14), { section: 'Intro', part: 'bar2-E' });  // G#4
  if (s === 4 || s === 12) {
    place(2, row, 1, 36, P.bassSaw, fixed(20), { section: 'Intro', part: 'bar2-C2' }); // C2 bass on beats 2 & 4
  } else {
    place(2, row, 1, 52, P.brassBig, fixed(14), { section: 'Intro', part: 'bar2-E' }); // E3
  }
}
for (const s of RIFF_D) { // C chord hits
  const row = S16[s];
  place(2, row, 0, 60, P.organLead, fixed(14), { section: 'Intro', part: 'bar2-C' }); // C4
  place(2, row, 1, 48, P.stabSquare, fixed(14), { section: 'Intro', part: 'bar2-C' }); // C3
  place(2, row, 2, 55, P.stabSquare, fixed(14), { section: 'Intro', part: 'bar2-C' }); // G3
  place(2, row, 3, 67, P.stabSquare, fixed(14), { section: 'Intro', part: 'bar2-C' }); // G4
}
place(2, S16[0], 2, 103, P.crash, fixed(18), { section: 'Intro', part: 'bar2-crash' });
for (const s of [0, 4, 8, 12]) {
  const row = S16[s];
  const isLow = s === 4 || s === 12;
  place(2, row, 4, isLow ? 43 : 44, isLow ? P.kickLow : P.kickHigh, fixed(isLow ? 16 : 13), { section: 'Intro', part: 'bar2-kick' });
}
for (const s of [2, 6, 10, 14]) {
  place(2, S16[s], 4, 112, P.hat, fixed(2), { section: 'Intro', part: 'bar2-hat' });
}
for (const s of [1, 3, 5, 11, 13, 15]) {
  place(2, S16[s], 4, 103, P.shaker, fixed(2), { section: 'Intro', part: 'bar2-shaker' });
}

// =====================================================================
// MAIN LOOP BARS (global bars 3-16, loop bars 0-13)
// =====================================================================
for (let lb = 0; lb < 14; lb++) {
  const bar = INTRO_BARS + lb;
  const isBreakdown = lb >= 12;
  const isCBar = lb % 2 === 1;
  const hasStabs = !isBreakdown && (lb < 4 || (lb >= 8 && lb < 12));

  // ---- ch0: organ melody (source loop ch0 layer 0) ----
  for (const [t, sm64Note, dur] of loopEventsInBar(organLoop, lb)) {
    const row = loopLocalRow(t, lb);
    const r = Math.max(1, Math.round(dur * ROWS_PER_SOURCE_TICK));
    place(bar, row, 0, sm64Note + 21, P.organLead, durRows(r), { section: 'Loop', part: 'melody', lb });
  }

  // ---- ch2: 16th arpeggio (source loop ch2 layer 0), instrument switches per note ----
  for (const [t, sm64Note] of loopEventsInBar(arpLoop, lb)) {
    const row = loopLocalRow(t, lb);
    const midi = sm64Note + 21; // D5 (74) / D6 (86)
    const patch = midi >= 80 ? P.arpChime : P.arpSquare;
    place(bar, row, 2, midi, patch, fixed(8), { section: 'Loop', part: 'arp', lb });
  }

  if (!isBreakdown) {
    // ---- ch1: bass riff (source loop ch1 layer 0), held to next note ----
    for (const [t, sm64Note] of loopEventsInBar(bassLoop, lb)) {
      const row = loopLocalRow(t, lb);
      place(bar, row, 1, sm64Note + 21, P.bassSaw, hold(), { section: 'Loop', part: 'bass', lb });
    }

    // ---- ch3: brass stabs on orchestra bars; organ harmony on bars 4-7 ----
    if (hasStabs) {
      for (const [t, sm64Note] of loopEventsInBar(stabLoop, lb)) {
        const row = loopLocalRow(t, lb);
        place(bar, row, 3, sm64Note + 21, P.brassStab, fixed(16), { section: 'Loop', part: 'stab', lb });
      }
    } else {
      for (const [t, sm64Note, dur] of loopEventsInBar(harmLoop, lb)) {
        const row = loopLocalRow(t, lb);
        const r = Math.max(1, Math.round(dur * ROWS_PER_SOURCE_TICK));
        place(bar, row, 3, sm64Note + 21, P.organChord, durRows(r), { section: 'Loop', part: 'harmony', lb });
      }
    }

    // ---- ch4: drums ----
    // Kick every beat: beats 1 & 3 kickHigh (~103.8 Hz), beats 2 & 4 kickLow (~98 Hz).
    for (const s of [0, 4, 8, 12]) {
      const isLow = s === 4 || s === 12;
      place(bar, S16[s], 4, isLow ? 43 : 44, isLow ? P.kickLow : P.kickHigh, fixed(isLow ? 16 : 13), { section: 'Loop', part: 'kick', lb });
    }
    // Offbeat 8th hats.
    for (const s of [2, 6, 10, 14]) {
      place(bar, S16[s], 4, 112, P.hat, fixed(2), { section: 'Loop', part: 'hat', lb });
    }
    // 16th shaker on the remaining free 16ths.
    for (const s of [1, 3, 5, 11, 13, 15]) {
      place(bar, S16[s], 4, 103, P.shaker, fixed(2), { section: 'Loop', part: 'shaker', lb });
    }
    // Source snare syncopation: rows 37 & 46 on Dm bars, row 46 on C bars.
    const snareRow1 = 37, snareRow2 = 46;
    if (!isCBar) {
      place(bar, snareRow1, 4, 84, P.snare, fixed(6), { section: 'Loop', part: 'snare', lb });
    }
    place(bar, snareRow2, 4, 84, P.snare, fixed(6), { section: 'Loop', part: 'snare', lb });
  } else {
    // ---- Breakdown bars 12-13: F/D then E/C chord riff ----
    // Bar 12: F (F3 C4) / D (D3 A3); bar 13: E (E3 C4? use G#4?) / C (C3 G3).
    // Use the same rhythm as the pickup: F/E hits on RIFF_F, D/C hits on RIFF_D.
    const isSecond = lb === 13; // E/C riff
    const mainRoot = isSecond ? 52 : 53;   // E3 (52) / F3 (53)
    const mainInner = isSecond ? 68 : 60;  // G#4 (68) / C4 (60)
    const altRoot = isSecond ? 48 : 50;    // C3 (48) / D3 (50)
    const altInner = isSecond ? 67 : 69;   // G4 (67) / A4 (69)
    for (const s of RIFF_F) {
      const row = S16[s];
      place(bar, row, 1, mainRoot, P.brassBig, fixed(14), { section: 'Loop', part: 'break-chord-root', lb });
      place(bar, row, 3, mainInner, P.brassBig, fixed(14), { section: 'Loop', part: 'break-chord-inner', lb });
    }
    for (const s of RIFF_D) {
      const row = S16[s];
      place(bar, row, 1, altRoot, P.stabSquare, fixed(14), { section: 'Loop', part: 'break-chord-root', lb });
      place(bar, row, 3, altInner, P.stabSquare, fixed(14), { section: 'Loop', part: 'break-chord-inner', lb });
    }
    // Breakdown drums: kick on every beat only (alternating kickHi/kickLo).
    for (const s of [0, 4, 8, 12]) {
      const isLow = s === 4 || s === 12;
      place(bar, S16[s], 4, isLow ? 43 : 44, isLow ? P.kickLow : P.kickHigh, fixed(isLow ? 16 : 13), { section: 'Loop', part: 'break-kick', lb });
    }
  }
}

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
    const barEnd = (item.bar + 1) * ROWS;
    if (item.cell._fixedTicks) {
      finalBars[item.bar][item.row][ch] = { note: item.cell.note, octave: item.cell.octave, duration: Math.min(MAX_NOTE_TICKS, item.cell._fixedTicks), wave: null, patch: item.cell.patch };
      continue;
    }
    if (item.cell._holdToNext) {
      const endRow = Math.min(nextRow, barEnd);
      const ticks = Math.min(MAX_NOTE_TICKS, Math.max(1, endRow - item.globalRow) * STEP_TICKS);
      finalBars[item.bar][item.row][ch] = { note: item.cell.note, octave: item.cell.octave, duration: ticks, wave: null, patch: item.cell.patch };
      continue;
    }
    // durRows clipped to next event on channel
    const span = Math.max(1, nextRow - item.globalRow);
    const rows = Math.min(item.cell._durRows, span);
    let remaining = rows, offset = 0, first = true;
    while (remaining > 0) {
      const chunk = Math.min(remaining, MAX_CHUNK_ROWS);
      const ticks = Math.min(MAX_NOTE_TICKS, chunk * STEP_TICKS);
      const startGlobal = item.globalRow + offset;
      const b = Math.floor(startGlobal / ROWS), r = startGlobal % ROWS;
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

fs.writeFileSync(path.join(outDir, 'metal_cap_3d.bssound.json'), JSON.stringify(project, null, 2) + '\n');
fs.writeFileSync(path.join(outDir, 'metal_cap_3d.bs'), standalone.text);
fs.writeFileSync(path.join(outDir, 'metal_cap_3d_player.bs'), player.text);
fs.writeFileSync(path.join(outDir, 'metal_cap_3d.bsrom'), data.romText);
console.log('Wrote Metal Cap 3D audio assets to', outDir);
