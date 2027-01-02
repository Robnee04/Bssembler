#!/usr/bin/env node
/*
 * tests/punchout-audio-format-test.mjs - Stage 2 audio format extraction tests.
 *
 * Node built-ins only. Verifies:
 *   - ROM identity / DMC sample table parse, metadata, payload bounds, hashes
 *   - deterministic DMC + bank-6 extraction (to temp dirs) and WAV layout
 *   - DMC delta decoding / clamping synthetic fixtures
 *   - bank-15 tables and bank-8 cue/descriptor/stream grammar on real ROM data
 *   - synthetic sequence-decoder fixtures (durations, rests, sweep tokens,
 *     noise loop, descriptor/playlist advance, looping cue semantics)
 *   - bank-6 $9000 2-bit DAC player simulation (50,177 values, table schedule)
 *   - 240-frame reference boot/title APU trace classification, invariants and
 *     exact match of the simulator against the trace $4011 stream
 *   - CLI basics (--help/--tables/--extract/--trace/invalid option)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadRom, ROM_IDENTITY } from '../tools/punchout/rom.mjs';
import {
  AUDIO_ADDRESSES,
  parseDmcTable,
  getDmcSampleData,
  decodeDmcDelta,
  dmcLevelsToPcm16,
  buildWavPcm16,
  parseBank6Player,
  simulateBank6Dac,
  parseMusicTables,
  parseCuePlaylist,
  decodeDurationCommand,
  decodeNoteToken,
  decodeNoiseToken,
  decodeCueEvents,
  parseCueCatalog,
  createMusicMemory,
  runBootTitleTrace,
  classifyApuTrace,
  extractAudio,
  buildAudioSummary,
  BSSEMBLER_CONVERSION_PLAN,
  sha256Hex,
} from '../tools/punchout/audio-format.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const CLI = path.join(REPO_ROOT, 'tools', 'punchout', 'audio-format.mjs');

let passed = 0;
let failed = 0;
function check(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message}`);
  }
}
function checkEqual(actual, expected, message) {
  check(actual === expected, `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function checkJsonEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  check(a === b, `${message} (expected ${b}, got ${a})`);
}
function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}
function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}
function treeHashes(dir) {
  return walkFiles(dir).map((f) => [path.relative(dir, f).replace(/\\/g, '/'), sha256File(f)]);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-audio-test-'));

try {
  const rom = loadRom();

  /* ------------------------------------------------------------------ */
  /* 1. ROM identity and audio window bounds                            */
  /* ------------------------------------------------------------------ */
  checkEqual(rom.sha256, ROM_IDENTITY.sha256, 'ROM SHA-256 matches frozen identity');
  checkEqual(rom.bytes.length, ROM_IDENTITY.fileSize, 'ROM file size matches identity');
  checkEqual(rom.header.mapper, 9, 'ROM mapper is 9');
  check(AUDIO_ADDRESSES.bank6StreamStart === 0x9200 && AUDIO_ADDRESSES.bank6StreamEnd === 0x9d00, 'bank-6 stream window $9200-$9CFF');
  check(AUDIO_ADDRESSES.musicStreamsStart === 0x9166 && AUDIO_ADDRESSES.dmcTable === 0xf766, 'music stream / DMC table addresses');
  check(AUDIO_ADDRESSES.periodTable === 0xf53c && AUDIO_ADDRESSES.durationTable === 0xf5bc, 'bank-15 period/duration table addresses');

  /* ------------------------------------------------------------------ */
  /* 2. DMC table parse + metadata + extraction determinism             */
  /* ------------------------------------------------------------------ */
  const dmc = parseDmcTable(rom);
  checkEqual(dmc.entryCount, 8, 'DMC table has 8 entries');
  checkEqual(dmc.tableCpu, '0xF766', 'DMC table CPU address');
  const expectedDmc = [
    { start: '0xC200', len: 1, bank: 14, end: '0xC200', loop: false, file: '0x1c210' },
    { start: '0xE000', len: 3073, bank: 15, end: '0xEC00', loop: true, file: '0x1e010' },
    { start: '0xECC0', len: 449, bank: 15, end: '0xEE80', loop: false, file: '0x1ecd0' },
    { start: '0xEE80', len: 385, bank: 15, end: '0xF000', loop: false, file: '0x1ee90' },
    { start: '0xF000', len: 321, bank: 15, end: '0xF140', loop: false, file: '0x1f010' },
    { start: '0xF140', len: 385, bank: 15, end: '0xF2C0', loop: false, file: '0x1f150' },
    { start: '0xF2C0', len: 241, bank: 15, end: '0xF3B0', loop: false, file: '0x1f2d0' },
    { start: '0xEC00', len: 193, bank: 15, end: '0xECC0', loop: false, file: '0x1ec10' },
  ];
  let dmcBoundsOk = true;
  for (let i = 0; i < 8; i++) {
    const e = dmc.entries[i];
    const x = expectedDmc[i];
    checkEqual(e.startCpu, x.start, `DMC entry ${i} start CPU`);
    checkEqual(e.lengthBytes, x.len, `DMC entry ${i} length bytes`);
    checkEqual(e.endCpuInclusive, x.end, `DMC entry ${i} inclusive end CPU`);
    checkEqual(e.prgBank, x.bank, `DMC entry ${i} PRG bank`);
    checkEqual(e.loopFlag, x.loop, `DMC entry ${i} loop flag`);
    checkEqual(e.fileOffset, x.file, `DMC entry ${i} file offset`);
    checkEqual(e.rateIndex, 15, `DMC entry ${i} rate index 15`);
    checkEqual(e.rateHz, 33143.944, `DMC entry ${i} rate Hz`);
    checkEqual(e.rateByte, i === 1 ? '0x4F' : '0x0F', `DMC entry ${i} $4010 rate byte`);
    if (Number.parseInt(e.endFileOffsetExclusive, 16) > rom.bytes.length) dmcBoundsOk = false;
  }
  check(dmcBoundsOk, 'DMC payload offsets stay inside ROM');
  checkEqual(dmc.entries[0].placeholder, true, 'DMC entry 0 is placeholder');
  checkEqual(dmc.entries[1].sha256, '64a738772d6c5404411b846ec26c39545759809d03914a119f1f4457c30f4ae3', 'DMC sample 1 SHA-256');
  checkEqual(dmc.entries[6].sha256, '55fe924cab0af0d39c62fa6d65724ed7a03708621d4e130260eee9aeee089d97', 'DMC sample 6 SHA-256');
  checkEqual(dmc.entries[7].sha256, '7a46e54afcac00ea93ed539bf068f3496f6048f5b23fefea4a33bd4d76370b26', 'DMC sample 7 SHA-256');
  // DMC payload boundaries are shared 1-byte overlaps for the contiguous
  // $E000-$F3B0 region: 6 shared boundary bytes across 7 samples.
  checkEqual(dmc.entries[1].endCpuInclusive, dmc.entries[7].startCpu, 'sample 1 ends at sample 7 start byte');
  checkEqual(dmc.entries[7].endCpuInclusive, dmc.entries[2].startCpu, 'sample 7 ends at sample 2 start byte');
  checkEqual(dmc.entries[2].endCpuInclusive, dmc.entries[3].startCpu, 'sample 2 ends at sample 3 start byte');
  checkEqual(dmc.entries[3].endCpuInclusive, dmc.entries[4].startCpu, 'sample 3 ends at sample 4 start byte');
  checkEqual(dmc.entries[4].endCpuInclusive, dmc.entries[5].startCpu, 'sample 4 ends at sample 5 start byte');
  checkEqual(dmc.entries[5].endCpuInclusive, dmc.entries[6].startCpu, 'sample 5 ends at sample 6 start byte');

  // Synthetic DMC delta decode + clamp
  const syntheticLevels = decodeDmcDelta(Uint8Array.from([0x00, 0xff, 0xaa, 0x55]));
  checkJsonEqual(Array.from(syntheticLevels.subarray(0, 8)), [0, 0, 0, 0, 0, 0, 0, 0], 'DMC delta zero byte stays at 0');
  checkJsonEqual(Array.from(syntheticLevels.subarray(8, 16)), [2, 4, 6, 8, 10, 12, 14, 16], 'DMC delta 0xFF increments +2 per bit');
  checkJsonEqual(Array.from(syntheticLevels.subarray(16, 24)), [14, 16, 14, 16, 14, 16, 14, 16], 'DMC delta 0xAA LSB-first alternates');
  const clampedUp = decodeDmcDelta(new Uint8Array(16).fill(0xff));
  checkEqual(clampedUp[clampedUp.length - 1], 127, 'DMC delta clamps at 127');
  const clampedDown = decodeDmcDelta(Uint8Array.from([...new Uint8Array(16).fill(0xff), ...new Uint8Array(16).fill(0x00)]));
  checkEqual(clampedDown[clampedDown.length - 1], 0, 'DMC delta clamps at 0');
  const pcm = dmcLevelsToPcm16(Uint8Array.from([0, 64, 127]));
  checkJsonEqual(Array.from(pcm), [-32768, 0, 32256], 'DMC level->PCM16 centering');
  const wavTiny = buildWavPcm16(Int16Array.from([0, 1, -1]), 16000);
  checkEqual(wavTiny.subarray(0, 4).toString('ascii'), 'RIFF', 'WAV RIFF magic');
  checkEqual(wavTiny.subarray(8, 12).toString('ascii'), 'WAVE', 'WAV WAVE magic');
  checkEqual(wavTiny.readUInt32LE(24), 16000, 'WAV sample rate field');
  checkEqual(wavTiny.readUInt32LE(40), 6, 'WAV data byte size');

  // Deterministic extraction twice to temp dirs
  const extractA = path.join(tempRoot, 'extract-a');
  const extractB = path.join(tempRoot, 'extract-b');
  const exA = extractAudio(rom, extractA);
  const exB = extractAudio(rom, extractB);
  checkJsonEqual(treeHashes(extractA), treeHashes(extractB), 'extraction outputs are byte-deterministic');
  checkEqual(treeHashes(extractA).some(([p]) => p === 'dmc/sample-1.wav'), true, 'DMC sample 1 WAV extracted');
  checkEqual(treeHashes(extractA).some(([p]) => p === 'bank6-dac.wav'), true, 'bank-6 DAC WAV extracted');
  checkEqual(exA.bank6.simulation.outputCount, 50177, 'extracted bank-6 DAC sim count');
  const sample1Data = getDmcSampleData(rom, dmc.entries[1]);
  checkEqual(sample1Data.levels.length, 3073 * 8, 'sample 1 decodes 8 bits per byte');
  checkEqual(sample1Data.wavSampleRate, 33144, 'sample WAV rounded rate 33144 Hz');
  checkEqual(sha256Hex(sample1Data.raw), dmc.entries[1].sha256, 'sample payload hash matches metadata');
  const rawFromDisk = fs.readFileSync(path.join(extractA, 'dmc', 'sample-1.bin'));
  checkEqual(rawFromDisk.length, 3073, 'extracted sample 1 raw length');
  check(rawFromDisk.equals(sample1Data.raw), 'extracted sample 1 raw bytes match ROM slice');

  /* ------------------------------------------------------------------ */
  /* 3. Bank-6 $9000 DAC player parse + simulation                      */
  /* ------------------------------------------------------------------ */
  const player = parseBank6Player(rom);
  checkEqual(player.streamLengthBytes, 2816, 'bank-6 stream length 2816');
  checkEqual(player.streamSha256, 'b57a50a894f8a22245d2a0355c35eae3776493932e36d707cf7a38f9995b21ed', 'bank-6 stream SHA-256');
  checkEqual(player.thresholds.length, 26, 'bank-6 page threshold table length');
  checkJsonEqual(player.thresholds, [1, 2, 3, 4, 6, 12, 17, 20, 22, 23, 24, 26, 28, 32, 37, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50], 'bank-6 thresholds');
  checkEqual(player.modeBytes.length, 27, 'bank-6 mode table length incl terminator');
  checkEqual(player.modeBytes[0], 50, 'mode byte 0 shared/unused value');
  checkEqual(player.modeBytes[player.modeBytes.length - 1], 0, 'mode table terminates with 0');
  checkJsonEqual(player.eventTable, [1, 6, 11, 16, 32, 37, 42, 47], 'bank-6 pulse trigger pages');
  checkEqual(player.eventTableTrailingByte, 120, 'bank-6 event table trailing unreachable byte');
  checkEqual(player.deltaBlocks.length, 15, 'bank-6 delta blocks 1..15');
  const blockLast = player.deltaBlocks[14];
  checkEqual(blockLast.baseCpu, '0x9192', 'last delta block address');
  checkJsonEqual(blockLast.deltas, [0xe7 - 256, 0xfb - 256, 5, 0x19, 0xe5 - 256, 0xfb - 256, 5, 0x1a], 'last delta block signed values');
  const sim = simulateBank6Dac(rom, player);
  checkEqual(sim.outputCount, 50177, 'bank-6 simulation produces 50177 samples');
  checkEqual(sim.pageCount, 50, 'bank-6 simulation terminates at page 50');
  checkEqual(sim.bytesProcessed, 12545, 'bank-6 simulation processes 12545 bytes');
  checkEqual(sim.finalAccumulator, 36, 'bank-6 simulation final accumulator');
  checkEqual(sim.outputSha256, '98bd799c4ecb7361359e40d306719a20ca3b37abff07e74e23a9fdd6031c91d2', 'bank-6 simulated output SHA-256');
  checkJsonEqual(sim.eventPages, [1, 6, 11, 16, 32, 37, 42, 47], 'bank-6 simulated pulse event pages');
  checkEqual(sim.modeSequence.length, 25, 'bank-6 mode sequence has 25 used entries');
  checkEqual(sim.modeSequence[0].mode, '0x20', 'bank-6 first used mode 0x20');
  checkEqual(sim.modeSequence[sim.modeSequence.length - 1].mode, '0x10', 'bank-6 last used mode 0x10');
  checkJsonEqual(Array.from(sim.outputs.subarray(0, 8)), [0, 0, 1, 1, 1, 0, 0, 0], 'bank-6 output first 8 levels');
  checkJsonEqual(Array.from(sim.outputs.subarray(-8)), [18, 18, 18, 19, 18, 17, 17, 18], 'bank-6 output last 8 levels');
  checkEqual(sim.pulseTriggers.length, 8, 'bank-6 pulse trigger count 8');

  /* ------------------------------------------------------------------ */
  /* 4. Real-ROM music tables / catalog / cue decode                    */
  /* ------------------------------------------------------------------ */
  const mem = createMusicMemory(rom);
  const tables = parseMusicTables(mem);
  checkEqual(tables.periodTable.length, 64, 'period table has 64 entries');
  checkEqual(tables.periodTable[0].period, 0, 'period[0] empty');
  checkEqual(tables.periodTable[1].period, 0, 'period[1] empty/rest');
  checkEqual(tables.periodTable[2].period, 0x6ae, 'period[2] = C2 0x06AE');
  checkEqual(tables.periodTable[2].name, 'C2', 'period[2] note name C2');
  checkEqual(tables.periodTable[63].period, 0x32, 'period[63] = 0x0032');
  checkEqual(tables.periodTable.length, 64, 'period entry count stable');
  checkEqual(tables.durationTable.length, 184, 'duration table 184 bytes');
  checkEqual(tables.controlTable.length, 160, 'pulse control table 160 bytes');
  checkEqual(tables.noiseEnvelopeTable.length, 40, 'noise envelope table 40 bytes');
  checkEqual(tables.controlTable[0x70 + 15], 0x9a, 'pulse2 cue2 first tick env ctrl byte $9A');
  checkEqual(tables.controlTable[0x60], 0x50, 'pulse1 env index $60 -> ctrl $50');
  checkEqual(tables.noiseInstruments.length, 11, 'noise instrument count 11');
  const noise1e = decodeNoiseToken(0x1e, mem);
  checkEqual(noise1e.ctrl, 0x80, 'noise token 0x1E ctrl');
  checkEqual(noise1e.period, 0x01, 'noise token 0x1E period');
  checkEqual(noise1e.length, 0x08, 'noise token 0x1E length');
  checkEqual(noise1e.usesEnvelope, false, 'noise token 0x1E no envelope');
  const noise26 = decodeNoiseToken(0x26, mem);
  checkEqual(noise26.ctrl, 0x1d, 'noise token 0x26 ctrl');
  checkEqual(noise26.period, 0x02, 'noise token 0x26 period');
  checkEqual(noise26.length, 0x08, 'noise token 0x26 length');
  checkEqual(noise26.usesEnvelope, true, 'noise token 0x26 uses envelope');

  checkEqual(decodeDurationCommand(0x83, 0x17, tables.durationTable), 28, 'decodeDurationCommand cue2 base 0x17 + 3 -> 28 ticks');
  const noteG4 = decodeNoteToken(0x42, tables.periodTable, 'pulse');
  checkEqual(noteG4.type, 'note', 'note token 0x42 type');
  checkEqual(noteG4.noteIndex, 33, 'note token 0x42 index 33');
  checkEqual(noteG4.noteName, 'G4', 'note token 0x42 name G4');
  checkEqual(noteG4.period, 0x11c, 'note token 0x42 period 0x11C');
  checkEqual(noteG4.frequencyHz, 392.494, 'note token 0x42 pulse frequency');
  checkEqual(decodeNoteToken(0x02, tables.periodTable).type, 'rest', 'token 0x02 is rest');

  const cue2List = parseCuePlaylist(mem, 2);
  checkJsonEqual(cue2List.playlistBytes, [0x35, 0x15], 'cue 2 playlist bytes');
  checkEqual(cue2List.descriptors[0].address, '0x909E', 'cue 2 first descriptor address');
  checkEqual(cue2List.descriptors[0].pointer, 0x93e2, 'cue 2 first descriptor pointer');
  checkEqual(cue2List.descriptors[0].pulse2Env, 0x70, 'cue 2 first descriptor pulse2 env');
  checkEqual(cue2List.descriptors[0].pulse1Env, 0x60, 'cue 2 first descriptor pulse1 env');
  checkEqual(cue2List.descriptors[1].address, '0x907E', 'cue 2 second descriptor address');
  checkEqual(cue2List.descriptors[1].pointer, 0x9296, 'cue 2 second descriptor pointer');
  const cue3List = parseCuePlaylist(mem, 3);
  checkJsonEqual(cue3List.playlistBytes, [0x05, 0x0d, 0x15], 'cue 3 playlist bytes');
  checkJsonEqual(cue3List.descriptors.map((d) => d.pointer), [0x9166, 0x91ef, 0x9296], 'cue 3 descriptor pointers');
  const cue1fList = parseCuePlaylist(mem, 31);
  checkJsonEqual(cue1fList.playlistBytes, [0x58, 0x60, 0x68, 0x70], 'cue 0x1F playlist bytes');
  checkJsonEqual(cue1fList.descriptors.map((d) => d.address), ['0x9136', '0x913E', '0x9146', '0x914E'], 'cue 0x1F descriptor addresses');
  checkJsonEqual(cue1fList.descriptors.map((d) => d.pointer), [0x9c5a, 0x9ccd, 0x9d35, 0x9da3], 'cue 0x1F descriptor pointers');

  const cue2 = decodeCueEvents(mem, 2, { tables });
  checkEqual(cue2.loops, false, 'cue 2 does not loop');
  checkEqual(cue2.totalTicks, 478, 'cue 2 total ticks 478');
  checkJsonEqual(cue2.segments.map((s) => s.ticks), [29, 449], 'cue 2 segment ticks 29+449');
  checkEqual(cue2.segments[0].events.pulse2.length, 1, 'cue 2 segment 0 one pulse2 event');
  checkEqual(cue2.segments[0].events.pulse2[0].tokenInt, 0x42, 'cue 2 segment 0 first note token');
  checkEqual(cue2.segments[0].events.pulse2[0].durationTicks, 28, 'cue 2 segment 0 note duration 28 ticks');
  checkEqual(cue2.segments[0].events.pulse1[0].type, 'rest', 'cue 2 segment 0 pulse1 rest');
  checkEqual(cue2.segments[0].events.triangle[0].type, 'rest', 'cue 2 segment 0 triangle rest');
  checkEqual(cue2.segments[1].events.pulse2[0].tokenInt, 0x5a, 'cue 2 segment 1 first pulse2 token 0x5A');
  checkEqual(cue2.segments[1].events.noise.length > 0, true, 'cue 2 has noise events');
  checkEqual(cue2.segments[1].events.noise[0].tokenInt, 0x1e, 'cue 2 noise first token 0x1E');

  const cue3 = decodeCueEvents(mem, 3, { tables });
  checkEqual(cue3.totalTicks, 1347, 'cue 3 total ticks 1347');
  checkJsonEqual(cue3.segments.map((s) => s.ticks), [449, 449, 449], 'cue 3 three 449-tick segments');
  const cue11 = decodeCueEvents(mem, 0x11, { tables });
  checkEqual(cue11.totalTicks, 385, 'cue 0x11 total ticks 385');
  const cue0a = decodeCueEvents(mem, 0x0a, { tables });
  checkEqual(cue0a.totalTicks, 193, 'cue 0x0A total ticks 193');
  const cue1f = decodeCueEvents(mem, 0x1f, { tables });
  checkEqual(cue1f.loops, true, 'cue 0x1F is a looping cue');
  checkEqual(cue1f.totalTicks, 1944, 'cue 0x1F loop cycle total ticks 1944');
  checkJsonEqual(cue1f.segments.map((s) => s.ticks), [529, 355, 355, 705], 'cue 0x1F segment ticks');
  checkEqual(cue1f.segments[0].events.pulse2[0].tokenInt, 0x3c, 'cue 0x1F first pulse2 token 0x3C');
  checkEqual(cue1f.segments[0].events.noise.length, 0, 'cue 0x1F has no noise stream');
  const cue1a = decodeCueEvents(mem, 0x1a, { tables });
  checkEqual(cue1a.loops, true, 'cue 0x1A loops');
  checkEqual(cue1a.totalTicks, 1603, 'cue 0x1A total ticks 1603');
  checkJsonEqual(cue1a.segments.map((s) => s.ticks), [961, 481, 161], 'cue 0x1A segment ticks');
  checkEqual(decodeCueEvents(mem, 0x1d, { tables }).totalTicks, 321, 'cue 0x1D total ticks 321');
  checkEqual(decodeCueEvents(mem, 0x1e, { tables }).totalTicks, 321, 'cue 0x1E total ticks 321');
  checkEqual(decodeCueEvents(mem, 0x0b, { tables }).status, 'empty-playlist', 'cue 0x0B empty playlist');
  checkEqual(decodeCueEvents(mem, 0x00, { tables }).status, 'invalid-cue', 'cue 0 invalid/no-music');

  const catalog = parseCueCatalog(mem, { tables });
  checkEqual(catalog.cueCount, 32, 'cue catalog has 32 IDs');
  checkEqual(catalog.cues.filter((c) => c.status === 'ok').length, 23, '23 active cues decoded');
  checkEqual(catalog.cues.filter((c) => c.status === 'empty-playlist').length, 8, '8 empty-playlist cues');
  const loopCues = catalog.cues.filter((c) => c.status === 'ok' && c.loops).map((c) => c.cue);
  checkJsonEqual(loopCues, [0x1a, 0x1d, 0x1e, 0x1f], 'looping cue IDs >= 0x1A');
  checkEqual(catalog.cues[2].totalTicks, 478, 'catalog cue 2 ticks');
  check(catalog.cues[2].descriptors.length === 2 && catalog.cues[31].descriptors.length === 4, 'catalog descriptor lists');

  /* ------------------------------------------------------------------ */
  /* 5. Synthetic decoder fixtures                                      */
  /* ------------------------------------------------------------------ */
  function makeSyntheticMemory() {
    const b8 = new Map();
    const b15 = new Map();
    const set8 = (addr, bytes) => bytes.forEach((v, i) => b8.set(addr + i, v & 0xff));
    const set15 = (addr, bytes) => bytes.forEach((v, i) => b15.set(addr + i, v & 0xff));
    // duration table base 0: [4,6,8,10]
    set15(0xf5bc, [4, 6, 8, 10]);
    // period table: index 5 -> 0x0123, index 6 -> 0x0080, index 7 -> 0x0100
    const setPeriod = (idx, period) => set15(0xf53c + idx * 2, [(period >> 8) & 0xff, period & 0xff]);
    setPeriod(5, 0x0123);
    setPeriod(6, 0x0080);
    setPeriod(7, 0x0100);
    // noise instrument at token 0x02 (F73A+2): ctrl 0x11, period 0x02, length 0x08
    set15(0xf73a + 2, [0x11, 0x02, 0x08]);
    const read8 = (a) => b8.get(a) ?? 0;
    const read15 = (a) => b15.get(a) ?? 0;
    return { read8, read15, set8, set15 };
  }

  // Fixture A: cue 5 (< 0x10), one descriptor at playlist byte 0x05 -> $906E.
  // Pulse2: dur 4, note n5, dur 6, rest, end (segment ticks = 11).
  // Pulse1: dur 8, sweep token 0x00 0xAA, note n6, dur 10, rest.
  // Triangle: dur 4, note n7, dur 6, rest.
  // Noise: dur 4, token 0x02, 0x00 -> wraps to noiseOffset, dur 4, token 0x02.
  {
    const memSyn = makeSyntheticMemory();
    memSyn.set8(0x8fff + 5, [0x20]); // cue 5 start offset into $9000
    memSyn.set8(0x9000 + 0x20, [0x05, 0x00]); // playlist: descriptor offset 5, end
    const ptr = 0x9300;
    // descriptor at $9069 + 5 = $906E
    memSyn.set8(0x9069 + 5, [0x00, ptr & 0xff, (ptr >> 8) & 0xff, 11, 5, 15, 0x00, 0x00]);
    const stream = [
      0x80, 0x0a, 0x81, 0x02, 0x00, // 0..4 pulse2 (end at idx4)
      0x82, 0x00, 0xaa, 0x0c, 0x83, 0x02, // 5..10 pulse1 (sweep 0xAA)
      0x80, 0x0e, 0x81, 0x02, // 11..14 triangle (offset 11)
      0x80, 0x02, 0x00, 0x02, // 15..18 noise (offset 15), 0x00 wraps
    ];
    memSyn.set8(ptr, stream);
    const tablesSyn = parseMusicTables(memSyn);
    const decoded = decodeCueEvents(memSyn, 5, { tables: tablesSyn });
    checkEqual(decoded.status, 'ok', 'synthetic cue 5 decodes');
    checkEqual(decoded.loops, false, 'synthetic cue 5 non-looping');
    checkEqual(decoded.totalTicks, 11, 'synthetic segment lasts 11 ticks');
    const seg = decoded.segments[0];
    checkJsonEqual(seg.events.pulse2.map((e) => [e.tick, e.tokenInt, e.type, e.durationTicks]), [
      [1, 0x0a, 'note', 4],
      [5, 0x02, 'rest', 6],
    ], 'synthetic pulse2 duration/note/rest timeline');
    checkEqual(seg.events.pulse2[0].noteIndex, 5, 'synthetic pulse2 note index 5');
    checkEqual(seg.events.pulse2[0].period, 0x0123, 'synthetic pulse2 period lookup');
    checkJsonEqual(seg.events.pulse1.map((e) => [e.tick, e.tokenInt, e.type, e.durationTicks, e.sweep]), [
      [1, 0x0c, 'note', 8, 0xaa],
      [9, 0x02, 'rest', 10, 0xaa],
    ], 'synthetic pulse1 sweep token skipped and applied');
    checkJsonEqual(seg.events.triangle.map((e) => [e.tick, e.tokenInt, e.type, e.durationTicks]), [
      [1, 0x0e, 'note', 4],
      [5, 0x02, 'rest', 6],
    ], 'synthetic triangle timeline');
    checkJsonEqual(seg.events.triangle[0].frequencyHz >= 0, true, 'synthetic triangle frequency present');
    checkJsonEqual(seg.events.noise.map((e) => [e.tick, e.tokenInt, e.durationTicks, e.ctrl, e.period, e.length]), [
      [1, 0x02, 4, 0x11, 0x02, 0x08],
      [5, 0x02, 4, 0x11, 0x02, 0x08],
      [9, 0x02, 4, 0x11, 0x02, 0x08],
    ], 'synthetic noise instrument + zero-wrap loop');
  }

  // Fixture B: looping cue ID 0x1F uses descriptor base $90DE, two descriptors.
  {
    const memSyn = makeSyntheticMemory();
    memSyn.set8(0x8fff + 0x1f, [0x10]);
    memSyn.set8(0x9000 + 0x10, [0x10, 0x18, 0x00]); // high-cue playlist offsets 0x10, 0x18
    // descriptor 0 at $90DE + 0x10 = $90EE; descriptor 1 at $90DE + 0x18 = $90F6
    memSyn.set8(0x90ee, [0x00, 0x00, 0x93, 0x04, 0x06, 0x00, 0x00, 0x00]);
    memSyn.set8(0x90f6, [0x00, 0x40, 0x93, 0x04, 0x06, 0x00, 0x00, 0x00]);
    memSyn.set8(0x9300, [0x80, 0x0a, 0x00, 0x00, 0x80, 0x0e, 0x80, 0x0c]); // p2, pad, tri@4, p1@6
    memSyn.set8(0x9340, [0x80, 0x0c, 0x00, 0x00, 0x80, 0x0e, 0x80, 0x0c]);
    const decoded = decodeCueEvents(memSyn, 0x1f, { tables: parseMusicTables(memSyn) });
    checkEqual(decoded.loops, true, 'synthetic cue 0x1F loops');
    checkEqual(decoded.segments.length, 2, 'synthetic playlist has two descriptors');
    checkJsonEqual(decoded.segments.map((s) => s.descriptor.address), ['0x90EE', '0x90F6'], 'synthetic high-cue descriptor addresses');
    checkJsonEqual(decoded.segments.map((s) => s.ticks), [5, 5], 'synthetic looping segments each 5 ticks');
    checkEqual(decoded.totalTicks, 10, 'synthetic looping cycle total 10 ticks');
  }

  // Fixture C: invalid tokens throw
  {
    const memSyn = makeSyntheticMemory();
    let threwOdd = false;
    try { decodeNoteToken(0x05, parseMusicTables(memSyn).periodTable); } catch { threwOdd = true; }
    check(threwOdd, 'odd note token rejected');
    let threwNoiseZero = false;
    try { decodeNoiseToken(0, memSyn); } catch { threwNoiseZero = true; }
    check(threwNoiseZero, 'noise token 0 rejected as instruction');
    let threwDur = false;
    try { decodeDurationCommand(0x7f, 0, [1]); } catch { threwDur = true; }
    check(threwDur, 'duration command < 0x80 rejected');
  }

  /* ------------------------------------------------------------------ */
  /* 6. Reference boot/title APU trace (240 frames) + classification    */
  /* ------------------------------------------------------------------ */
  const trace = runBootTitleTrace({ rom, frames: 240 });
  checkEqual(trace.frames, 240, 'trace frames 240');
  checkEqual(trace.events.length, 50545, 'trace event count 50545');
  checkEqual(trace.apuSnapshot.dropped, 0, 'trace dropped 0');
  checkEqual(trace.traceSha256, '8aafa4a656143882881a8587f0b9034ce2329a40728700c702cb303eb895d111', 'trace JSONL SHA-256 deterministic');
  const trace2 = runBootTitleTrace({ rom, frames: 240 });
  checkEqual(trace2.traceSha256, trace.traceSha256, 'repeated trace identical');
  const stats = classifyApuTrace(trace);
  checkEqual(stats.eventCount, 50545, 'classified event count');
  checkEqual(stats.byKind.write, 50545, 'all trace events are writes');
  checkEqual(stats.byKind.read, undefined, 'no $4015 read events on boot/title path');
  checkJsonEqual(stats.byChannel, {
    dmc: 50179,
    frame: 40,
    status: 40,
    pulse1: 109,
    pulse2: 167,
    noise: 4,
    triangle: 6,
  }, 'trace counts by channel');
  checkEqual(stats.byRegister.DMC_DIRECT_LOAD, 50178, 'byRegister DMC_DIRECT_LOAD 50178');
  checkEqual(stats.byRegister.DMC_CTRL, 1, 'byRegister DMC_CTRL 1');
  checkEqual(stats.byRegister.FRAME_COUNTER, 40, 'byRegister FRAME_COUNTER 40');
  checkEqual(stats.byRegister.STATUS, 40, 'byRegister STATUS 40');
  checkEqual(stats.byRegister.PULSE1_CTRL, 43, 'byRegister PULSE1_CTRL 43');
  checkEqual(stats.byRegister.PULSE2_CTRL, 43, 'byRegister PULSE2_CTRL 43');
  checkEqual(stats.byRegister.PULSE2_TIMER_LO, 72, 'byRegister PULSE2_TIMER_LO 72');
  checkEqual(stats.byRegister.PULSE1_TIMER_LO, 15, 'byRegister PULSE1_TIMER_LO 15');
  checkEqual(stats.byAddress['0x4011'], 50178, 'byAddress 0x4011 50178');
  checkEqual(stats.byAddress['0x4012'], undefined, 'no $4012 writes');
  checkEqual(stats.byAddress['0x4013'], undefined, 'no $4013 writes');
  checkEqual(stats.frameSpan.firstEventFrame, 2, 'first trace event frame 2');
  checkEqual(stats.frameSpan.lastEventFrame, 239, 'last trace event frame 239');
  checkEqual(stats.frameCounterWrites.count, 40, 'frame counter write count 40');
  checkJsonEqual(stats.frameCounterWrites.values, ['0x40', '0xC0'], 'frame counter values $40 init then $C0 (5-step, IRQ inhibit)');
  checkJsonEqual(stats.frameCounterWrites.firstFrames, [2, 3, 202, 203], 'frame counter resumes at frame 202');
  checkEqual(stats.frameCounterWrites.lastFrames[3], 239, 'frame counter last frame 239');
  checkEqual(stats.frameCounterWrites.consecutiveFrameCycleInterval.count, 38, 'frame counter consecutive intervals 38');
  checkEqual(stats.frameCounterWrites.consecutiveFrameCycleInterval.median, 29782, 'frame counter median NMI spacing ~29782 cycles');
  checkEqual(stats.frameCounterWrites.consecutiveFrameCycleInterval.min, 29197, 'frame counter min spacing');
  checkEqual(stats.frameCounterWrites.consecutiveFrameCycleInterval.max, 31324, 'frame counter max spacing');
  checkEqual(stats.statusWrites.count, 40, 'status write count 40');
  checkJsonEqual(stats.statusWrites.values, ['0xF'], 'status value $0F during title');
  checkEqual(stats.dmc.controlRegisterWrites.length, 1, 'one DMC control write ($4010=0 init)');
  checkJsonEqual(stats.dmc.controlRegisterWrites[0], { frame: 2, cpuCycle: 57347, address: '0x4010', value: '0x0' }, 'DMC $4010 init write details');
  checkEqual(stats.dmc.dmcSampleStartWrites, 0, 'no DMC delta sample start writes in 240 frames');
  checkEqual(stats.bootDac.firstEventFrame, 4, 'boot DAC first event frame 4');
  checkEqual(stats.bootDac.lastEventFrame, 202, 'boot DAC last event frame 202');
  checkEqual(stats.bootDac.writeCount, 50177, 'boot DAC write count 50177');
  checkEqual(stats.bootDac.initWriteFrame, 2, 'boot DAC init $4011 write frame 2');
  checkEqual(stats.bootDac.firstCycle, 91632, 'boot DAC first cycle');
  checkEqual(stats.bootDac.lastCycle, 6000363, 'boot DAC last cycle');
  checkEqual(stats.bootDac.levelMin, 0, 'boot DAC min output level');
  checkEqual(stats.bootDac.levelMax, 124, 'boot DAC max output level');
  checkEqual(stats.bootDac.cycleInterval.count, 50176, 'boot DAC interval count');
  checkEqual(stats.bootDac.cycleInterval.min, 117, 'boot DAC min interval');
  checkEqual(stats.bootDac.cycleInterval.median, 117, 'boot DAC median interval');
  checkEqual(stats.bootDac.cycleInterval.max, 205, 'boot DAC max interval');
  checkEqual(stats.bootDac.cycleInterval.averageCycles, 117.76, 'boot DAC avg interval');
  checkEqual(stats.bootDac.cycleInterval.approximateHz, 15198.47, 'boot DAC approx sample rate');
  checkEqual(stats.titleMusic.cueId, 2, 'title music cue id 2');
  checkEqual(stats.titleMusic.decodedCueTicks, 478, 'title cue decoded ticks 478');
  checkJsonEqual(stats.titleMusic.requestF2, { ppuFrame: 206, completedFrame: 207, value: '0x2', pc: '0xA523' }, 'title F2 request metadata');
  checkEqual(stats.titleMusic.activeF6.ppuFrame, 206, 'active F6 written same ppu frame');
  checkEqual(stats.titleMusic.firstMusicControlWriteFrame, 206, 'title first control writes frame 206');
  checkEqual(stats.titleMusic.firstMusicNoteWriteFrame, 207, 'title first note writes frame 207');
  checkEqual(stats.titleMusic.firstMusicEvents[0].address, '0x4006', 'first title note write address 0x4006');
  checkEqual(stats.titleMusic.firstMusicEvents[0].value, 28, 'first title pulse2 timer low 28');
  checkEqual(stats.titleMusic.firstMusicEvents[1].address, '0x4007', 'second title note write address 0x4007');
  checkEqual(stats.titleMusic.firstMusicEvents[1].value, 9, 'first title pulse2 timer high 9');
  checkEqual(stats.titleMusic.postBootMusicEventCount > 0, true, 'title music events counted');

  // Simulator vs trace exact match for every boot $4011 write
  const trace4011 = trace.events.filter((e) => e.address === 0x4011 && e.frame >= 4).map((e) => e.value);
  checkEqual(trace4011.length, sim.outputCount, 'trace $4011 count equals simulator output count');
  let mismatch = -1;
  for (let i = 0; i < trace4011.length; i++) {
    if (trace4011[i] !== sim.outputs[i]) { mismatch = i; break; }
  }
  checkEqual(mismatch, -1, 'bank-6 simulator matches every trace $4011 write');
  const init4011 = trace.events.find((e) => e.address === 0x4011);
  checkEqual(init4011.frame, 2, 'first $4011 write is frame-2 fixed init');
  checkEqual(init4011.value, 0, 'frame-2 $4011 init value 0');

  // Audio request instrumentation during the 240-frame boot/title path
  checkEqual(trace.audioRequests.length, 2, 'two nonzero audio request writes (F2/F6=2)');
  checkJsonEqual(trace.audioRequests.map((r) => `${r.register}=${r.value}@${r.ppuFrame}/${r.loopFrame}`), ['F2=0x2@206/207', 'F6=0x2@206/207'], 'audio request order/frames');
  checkEqual(trace.fadeRam.count, 4, 'four $06BF-$06C2 init writes (palette fade state, not audio)');
  check(trace.fadeRam.frames.every((w) => w.pc === '0xA23F'), 'palette fade init writes come from $A23F clear loop');

  /* ------------------------------------------------------------------ */
  /* 7. Summary object and conversion mapping                           */
  /* ------------------------------------------------------------------ */
  const summary = buildAudioSummary(rom, { frames: 60 });
  checkEqual(summary.schema, 'punchout-audio-format-summary/1', 'summary schema');
  checkEqual(summary.dmc.entryCount, 8, 'summary DMC entry count');
  checkEqual(summary.bank6Dac.simulation.outputCount, 50177, 'summary bank6 DAC sample count');
  checkEqual(summary.cues.cueCount, 32, 'summary cue count');
  checkEqual(summary.cueHighlights['0x02'].totalTicks, 478, 'summary cue 0x02 ticks');
  checkEqual(summary.cueHighlights['0x03'].totalTicks, 1347, 'summary cue 0x03 ticks');
  checkEqual(summary.cueHighlights['0x1F'].loops, true, 'summary cue 0x1F loops');
  checkEqual(summary.cueHighlights['0x1F'].totalTicks, 1944, 'summary cue 0x1F ticks');
  checkEqual(summary.cueHighlights['0x1F'].segments[0].events.pulse2[0].tokenInt, 0x3c, 'summary cue 0x1F first pulse2 token');
  checkEqual(summary.trace.frames, 60, 'summary trace frames option respected');
  checkEqual(BSSEMBLER_CONVERSION_PLAN.sourceMapping.channelMapping.length, 6, 'conversion plan maps pulse1/pulse2/triangle/noise/DMC/bank6 DAC');
  check(BSSEMBLER_CONVERSION_PLAN.sourceMapping.channelMapping.some((m) => m.nes.startsWith('DMC') && m.bssembler.includes('PCM voices')), 'conversion plan maps DMC to PCM voices');
  check(BSSEMBLER_CONVERSION_PLAN.sourceMapping.timing.bssemblerSndcTickMs === 10, 'conversion plan timing uses 10ms SNDC ticks');
  checkEqual(BSSEMBLER_CONVERSION_PLAN.sourceMapping.timing.referenceTickHz, 60.0988, 'conversion plan uses NTSC NMI rate ~60.0988 Hz');
  const engineTiming = summary.engine.timing;
  checkEqual(engineTiming.nmiHz, 60.0985, 'engine timing NMI Hz from PPU frame length');
  checkEqual(engineTiming.msPerTick, 16.6394, 'engine timing ms per NMI tick');
  check(BSSEMBLER_CONVERSION_PLAN.sourceMapping.dmcSampleExport.pipeline.includes('make-sample-bank.mjs'), 'conversion plan references make-sample-bank.mjs');
  check(BSSEMBLER_CONVERSION_PLAN.knownLimitations.length >= 4, 'conversion plan lists limitations');

  /* ------------------------------------------------------------------ */
  /* 8. CLI basics                                                      */
  /* ------------------------------------------------------------------ */
  const cliHelp = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  checkEqual(cliHelp.status, 0, 'CLI --help exit 0');
  check(cliHelp.stdout.includes('Usage:') && cliHelp.stdout.includes('--extract') && cliHelp.stdout.includes('--summary'), 'CLI --help prints usage/modes');

  const cliBad = spawnSync(process.execPath, [CLI, '--bogus'], { encoding: 'utf8' });
  checkEqual(cliBad.status, 2, 'CLI unknown option exits 2');
  check(cliBad.stderr.includes('unknown option'), 'CLI unknown option reports error');

  const cliTablesDir = path.join(tempRoot, 'cli-tables');
  const cliTables = spawnSync(process.execPath, [CLI, '--tables', '--out', cliTablesDir], { encoding: 'utf8' });
  checkEqual(cliTables.status, 0, 'CLI --tables exit 0');
  check(fs.existsSync(path.join(cliTablesDir, 'audio-tables.json')), 'CLI --tables writes audio-tables.json');
  const tablesJson = JSON.parse(fs.readFileSync(path.join(cliTablesDir, 'audio-tables.json'), 'utf8'));
  checkEqual(tablesJson.schema, 'punchout-audio-tables/1', 'CLI tables JSON schema');
  checkEqual(tablesJson.cueCatalog.cueCount, 32, 'CLI tables JSON cue count');

  const cliExtractA = path.join(tempRoot, 'cli-extract-a');
  const cliExtractB = path.join(tempRoot, 'cli-extract-b');
  const cliExtract1 = spawnSync(process.execPath, [CLI, '--extract', '--out', cliExtractA], { encoding: 'utf8' });
  const cliExtract2 = spawnSync(process.execPath, [CLI, '--extract', '--out', cliExtractB], { encoding: 'utf8' });
  checkEqual(cliExtract1.status, 0, 'CLI --extract exit 0 (run 1)');
  checkEqual(cliExtract2.status, 0, 'CLI --extract exit 0 (run 2)');
  checkJsonEqual(treeHashes(cliExtractA), treeHashes(cliExtractB), 'CLI --extract deterministic across runs');
  check(fs.existsSync(path.join(cliExtractA, 'extract-manifest.json')), 'CLI --extract manifest written');
  check(fs.existsSync(path.join(cliExtractA, 'cues.json')), 'CLI --extract cues.json written');

  const cliTraceDir = path.join(tempRoot, 'cli-trace');
  const cliTrace = spawnSync(process.execPath, [CLI, '--trace', '--frames', '30', '--out', cliTraceDir], { encoding: 'utf8' });
  checkEqual(cliTrace.status, 0, 'CLI --trace exit 0');
  const cliTraceJson = JSON.parse(fs.readFileSync(path.join(cliTraceDir, 'apu-trace-summary.json'), 'utf8'));
  checkEqual(cliTraceJson.frames, 30, 'CLI --trace frames 30');
  check(cliTraceJson.eventCount > 0 && cliTraceJson.bootDac.lastEventFrame <= 29, 'CLI --trace boot DAC active in 30 frames');

  const cliSummaryDir = path.join(tempRoot, 'cli-summary');
  const cliSummary = spawnSync(process.execPath, [CLI, '--summary', '--frames', '10', '--out', cliSummaryDir], { encoding: 'utf8' });
  checkEqual(cliSummary.status, 0, 'CLI --summary exit 0');
  const cliSummaryJson = JSON.parse(fs.readFileSync(path.join(cliSummaryDir, 'audio-format-summary.json'), 'utf8'));
  checkEqual(cliSummaryJson.schema, 'punchout-audio-format-summary/1', 'CLI summary schema');
  checkEqual(cliSummaryJson.trace.frames, 10, 'CLI summary frames option');

  // CLI outputs are deterministic JSON with LF endings
  const rawSummary = fs.readFileSync(path.join(cliSummaryDir, 'audio-format-summary.json'), 'utf8');
  check(!rawSummary.includes('\r'), 'CLI JSON uses LF line endings');
  check(rawSummary.endsWith('\n'), 'CLI JSON ends with trailing LF');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`punchout-audio-format: ${passed} checks passed, ${failed} failed`);
  process.exit(1);
}
console.log(`punchout-audio-format: ${passed} checks passed, 0 failed`);

