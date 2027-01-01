#!/usr/bin/env node
/* Headless checks for tools/make-sample-bank.mjs and examples/sample_player_demo.
 * Run with: node sample-bank-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as tool from '../tools/make-sample-bank.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const core = require('../src/engine/sample-core.js');
const romCore = require('../romEditor/rom-core.js');
const soundCore = require('../soundEditor/sound-core.js');

let checks = 0;
const failures = [];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bss-sample-bank-test-'));

function ok(condition, message) {
  checks++;
  if (!condition) failures.push(message);
}

function eq(actual, expected, message) {
  checks++;
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${message} (expected ${b}, got ${a})`);
}

function near(actual, expected, tolerance, message) {
  checks++;
  if (!(Math.abs(actual - expected) <= tolerance)) {
    failures.push(`${message} (expected ${expected} +/- ${tolerance}, got ${actual})`);
  }
}

function throws(fn, pattern, message) {
  checks++;
  try {
    fn();
    failures.push(`${message} (did not throw)`);
  } catch (error) {
    if (pattern && !pattern.test(String((error && error.message) || error))) {
      failures.push(`${message} (wrong error: ${(error && error.message) || error})`);
    }
  }
}

function tmpPath(name) {
  return path.join(tmpRoot, name);
}

function pcm16(value) {
  const scaled = Math.round(value * 32768);
  return Math.max(-32768, Math.min(32767, scaled));
}

function makeChunks(options) {
  const opts = options || {};
  const channels = opts.channels == null ? 1 : opts.channels;
  const bitsPerSample = opts.bitsPerSample == null ? 16 : opts.bitsPerSample;
  const sampleRate = opts.sampleRate == null ? 16000 : opts.sampleRate;
  const audioFormat = opts.audioFormat == null ? 1 : opts.audioFormat;
  const blockAlign = opts.blockAlign == null ? Math.max(1, channels * (bitsPerSample / 8)) : opts.blockAlign;
  const byteRate = opts.byteRate == null ? sampleRate * blockAlign : opts.byteRate;
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 4, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(audioFormat, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(byteRate, 16);
  fmt.writeUInt16LE(blockAlign, 20);
  fmt.writeUInt16LE(bitsPerSample, 22);

  let data;
  if (opts.dataBytes != null) {
    data = Buffer.from(opts.dataBytes);
  } else {
    const samples = opts.samples || new Float32Array(0);
    if (channels === 1 && bitsPerSample === 16) {
      data = Buffer.alloc(samples.length * 2);
      for (let i = 0; i < samples.length; i++) data.writeInt16LE(pcm16(samples[i]), i * 2);
    } else if (channels === 1 && bitsPerSample === 8) {
      data = Buffer.alloc(samples.length);
      for (let i = 0; i < samples.length; i++) {
        data[i] = Math.max(0, Math.min(255, Math.round(samples[i] * 128 + 128)));
      }
    } else if (channels === 2 && bitsPerSample === 16) {
      data = Buffer.alloc(samples.length * 4);
      for (let i = 0; i < samples.length; i++) {
        const value = pcm16(samples[i]);
        data.writeInt16LE(value, i * 4);
        data.writeInt16LE(value, i * 4 + 2);
      }
    } else if (bitsPerSample === 32) {
      data = Buffer.alloc(Math.max(1, samples.length) * 4);
      for (let i = 0; i < samples.length; i++) data.writeFloatLE(samples[i], i * 4);
    } else {
      data = Buffer.alloc(Math.max(2, samples.length * 2));
    }
  }
  if (opts.omitFmt) return [{ id: 'data', bytes: data }];
  return [
    ...(opts.beforeFmt || []),
    { id: 'fmt ', bytes: fmt.subarray(8) },
    ...(opts.between || []),
    ...(opts.omitData ? [] : [{ id: 'data', bytes: data }]),
  ];
}

function assembleWav(chunks, options) {
  const opts = options || {};
  const parts = [];
  for (const chunk of chunks) {
    const header = Buffer.alloc(8);
    header.write(chunk.id, 0, 4, 'ascii');
    header.writeUInt32LE(chunk.declaredSize == null ? chunk.bytes.length : chunk.declaredSize, 4);
    parts.push(header, chunk.bytes);
    if (chunk.bytes.length & 1) parts.push(Buffer.from([0]));
  }
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(12);
  riff.write(opts.riffId || 'RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write(opts.waveId || 'WAVE', 8, 4, 'ascii');
  return Buffer.concat([riff, body]);
}

function makeWav(options) {
  return assembleWav(makeChunks(options));
}

function writeWav(filePath, options) {
  fs.writeFileSync(filePath, makeWav(options));
}

function makeSine(rate, frequency, frames, amplitude) {
  const amp = amplitude == null ? 0.5 : amplitude;
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * frequency * i) / rate);
  }
  return out;
}

function rms(samples, start, end) {
  const s = start == null ? 0 : start;
  const e = end == null ? samples.length : end;
  let sum = 0;
  for (let i = s; i < e; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, e - s));
}

function snrDb(expected, actual) {
  let signal = 0;
  let noise = 0;
  const n = Math.min(expected.length, actual.length);
  for (let i = 0; i < n; i++) {
    signal += expected[i] * expected[i];
    const delta = expected[i] - actual[i];
    noise += delta * delta;
  }
  return 10 * Math.log10(signal / Math.max(noise, 1e-30));
}

function buffersEqual(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

function checkEntryAgainstRom(rom, entry, message) {
  const parsed = core.readSampleEntry(rom, 3, 64, entry.id);
  ok(parsed.ok, `${message}: directory reads entry ${entry.id}`);
  if (!parsed.ok) return;
  eq(parsed.entry.dataAddr, entry.dataAddr, `${message}: dataAddr matches`);
  eq(parsed.entry.encodedBytes, entry.encodedBytes, `${message}: encodedBytes matches`);
  eq(parsed.entry.frameCount, entry.frameCount, `${message}: frameCount matches`);
  eq(parsed.entry.sampleRate, entry.sampleRate, `${message}: sampleRate matches`);
  eq(parsed.entry.codec, entry.codec, `${message}: codec matches`);
  eq(parsed.entry.flags, entry.flags, `${message}: flags match`);
  eq(parsed.entry.loop, entry.loop, `${message}: loop matches`);
}

/* -------------------------------------------------------------------------- */
/* 1. WAV reader                                                               */
/* -------------------------------------------------------------------------- */
function testWavReader() {
  const samples = new Float32Array([0, 0.5, -0.5, 0.25]);
  const parsed = tool.readWavPcm16Mono(makeWav({ sampleRate: 22050, samples }));
  eq(parsed.sampleRate, 22050, 'WAV reader returns sampleRate');
  eq(parsed.channels, 1, 'WAV reader returns channels');
  eq(parsed.bitsPerSample, 16, 'WAV reader returns bit depth');
  eq(parsed.frameCount, 4, 'WAV reader returns frameCount');
  near(parsed.samples[0], 0, 1e-9, 'WAV reader normalizes silence');
  near(parsed.samples[1], 0.5, 1e-9, 'WAV reader normalizes positive PCM16');
  near(parsed.samples[2], -0.5, 1e-9, 'WAV reader normalizes negative PCM16');
  near(parsed.samples[3], 0.25, 1e-9, 'WAV reader normalizes quarter-scale PCM16');

  const withPad = assembleWav([
    { id: 'JUNK', bytes: Buffer.from([1, 2, 3]) },
    { id: 'data', bytes: makeChunks({ sampleRate: 16000, samples: new Float32Array([0.1, -0.2]) })[1].bytes },
    { id: 'fmt ', bytes: makeChunks({ sampleRate: 16000, samples: new Float32Array([0.1, -0.2]) })[0].bytes },
  ]);
  const ordered = tool.readWavPcm16Mono(withPad);
  eq(ordered.frameCount, 2, 'WAV reader handles data before fmt and odd-sized chunks');

  throws(() => tool.readWavPcm16Mono(Buffer.alloc(4)), /too short/, 'WAV reader rejects short file');
  throws(() => tool.readWavPcm16Mono(assembleWav(makeChunks({ samples }), { riffId: 'NOPE' })),
    /RIFF/, 'WAV reader rejects non-RIFF header');
  throws(() => tool.readWavPcm16Mono(assembleWav(makeChunks({ samples }), { riffId: 'RIFX' })),
    /RIFX/, 'WAV reader rejects big-endian RIFX');
  throws(() => tool.readWavPcm16Mono(assembleWav(makeChunks({ samples }), { waveId: 'AVI ' })),
    /WAVE/, 'WAV reader rejects non-WAVE form');
  throws(() => tool.readWavPcm16Mono(makeWav({ channels: 2, samples: new Float32Array([0.1, 0.2]) })),
    /mono/, 'WAV reader rejects stereo WAV');
  throws(() => tool.readWavPcm16Mono(makeWav({ audioFormat: 3, bitsPerSample: 32, samples: new Float32Array([0.1]) })),
    /format tag 3|PCM 16-bit mono/, 'WAV reader rejects IEEE float WAV');
  throws(() => tool.readWavPcm16Mono(makeWav({ audioFormat: 6, bitsPerSample: 16, samples: new Float32Array([0.1]) })),
    /format tag 6/, 'WAV reader rejects compressed WAV');
  throws(() => tool.readWavPcm16Mono(makeWav({ bitsPerSample: 8, samples: new Float32Array([0.1, -0.1]) })),
    /bit depth 8/, 'WAV reader rejects 8-bit WAV');
  throws(() => tool.readWavPcm16Mono(makeWav({ samples, omitFmt: true })),
    /fmt chunk/, 'WAV reader rejects missing fmt chunk');
  throws(() => tool.readWavPcm16Mono(makeWav({ samples, omitData: true })),
    /data chunk/, 'WAV reader rejects missing data chunk');
  throws(() => tool.readWavPcm16Mono(makeWav({ dataBytes: Buffer.alloc(0) })),
    /no audio frames/, 'WAV reader rejects empty data chunk');
  throws(() => tool.readWavPcm16Mono(makeWav({ dataBytes: Buffer.from([1, 2, 3]) })),
    /odd byte length/, 'WAV reader rejects odd data byte count');
  const badAlign = makeWav({ samples, blockAlign: 4 });
  throws(() => tool.readWavPcm16Mono(badAlign), /block alignment/, 'WAV reader rejects invalid block alignment');
  const truncated = makeWav({ samples });
  truncated.writeUInt32LE(0xffff, 16);
  throws(() => tool.readWavPcm16Mono(truncated), /extends past/, 'WAV reader rejects truncated chunk');
  throws(() => tool.readWavFile(path.join(tmpRoot, 'missing.wav')), /Cannot read WAV/, 'WAV file reader reports missing file');
}

/* -------------------------------------------------------------------------- */
/* 2. Resampler                                                                */
/* -------------------------------------------------------------------------- */
function testResampler() {
  const same = new Float32Array([0.1, -0.2, 0.3, 0.4]);
  const identity = tool.resampleWindowedSinc(same, 16000, 16000);
  ok(identity !== same, 'resampler returns a copy for identity rate');
  eq(Array.from(identity), Array.from(same), 'resampler preserves samples exactly at same rate');

  eq(tool.resampleWindowedSinc(new Float32Array(22050), 22050, 16000).length, 16000,
    'resampler 22050 -> 16000 produces 16000 frames from one second');
  eq(tool.resampleWindowedSinc(new Float32Array(8000), 8000, 16000).length, 16000,
    'resampler 8000 -> 16000 doubles frame count');
  eq(tool.resampleWindowedSinc(new Float32Array(48000), 48000, 16000).length, 16000,
    'resampler 48000 -> 16000 thirds frame count');
  eq(tool.resampleWindowedSinc(new Float32Array(44100), 44100, 16000).length, 16000,
    'resampler 44100 -> 16000 matches rounded duration');
  eq(tool.resampleWindowedSinc(new Float32Array([0.2]), 16000, 32000).length, 2,
    'resampler upsamples a single frame to at least the rounded count');

  const dc = new Float32Array(1000).fill(0.25);
  const dcDown = tool.resampleWindowedSinc(dc, 16000, 8000);
  let maxDcError = 0;
  for (const value of dcDown) maxDcError = Math.max(maxDcError, Math.abs(value - 0.25));
  ok(maxDcError < 1e-5, `resampler holds DC including edges (max error ${maxDcError})`);

  const sineIn = makeSine(22050, 440, 11025, 0.5);
  const sineOut = tool.resampleWindowedSinc(sineIn, 22050, 16000);
  eq(sineOut.length, 8000, 'resampler 0.5 s at 22050 -> 16000 yields 8000 frames');
  const midRms = rms(sineOut, 32, sineOut.length - 32);
  near(midRms, 0.5 / Math.SQRT2, 0.012, 'resampled 440 Hz sine keeps expected RMS');
  let dot = 0;
  let outEnergy = 0;
  let refEnergy = 0;
  for (let i = 32; i < sineOut.length - 32; i++) {
    const ref = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 16000);
    dot += sineOut[i] * ref;
    outEnergy += sineOut[i] * sineOut[i];
    refEnergy += ref * ref;
  }
  const correlation = dot / Math.sqrt(outEnergy * refEnergy);
  ok(correlation > 0.995, `resampled sine stays phase/frequency aligned (corr ${correlation.toFixed(5)})`);

  const upIn = makeSine(8000, 1000, 4000, 0.5);
  const upOut = tool.resampleWindowedSinc(upIn, 8000, 16000);
  near(rms(upOut, 32, upOut.length - 32), 0.5 / Math.SQRT2, 0.012, 'upsampled 1 kHz sine keeps RMS');

  const aliasIn = makeSine(48000, 11000, 24000, 0.5);
  const aliasOut = tool.resampleWindowedSinc(aliasIn, 48000, 16000);
  const aliasRms = rms(aliasOut, 48, aliasOut.length - 48);
  ok(aliasRms < 0.015, `downsampling attenuates above-Nyquist content (RMS ${aliasRms.toFixed(4)})`);
  const passIn = makeSine(48000, 1000, 24000, 0.5);
  const passOut = tool.resampleWindowedSinc(passIn, 48000, 16000);
  near(rms(passOut, 48, passOut.length - 48), 0.5 / Math.SQRT2, 0.015, 'downsampled 1 kHz sine keeps RMS');

  throws(() => tool.resampleWindowedSinc(new Float32Array(0), 16000, 16000), /at least one/, 'resampler rejects empty input');
  throws(() => tool.resampleWindowedSinc(new Float32Array(8), 0, 16000), /positive integer/, 'resampler rejects zero input rate');
  throws(() => tool.resampleWindowedSinc(new Float32Array(8), 16000, 0), /positive integer/, 'resampler rejects zero output rate');
  throws(() => tool.resampleWindowedSinc(new Float32Array(8), 16000, 8000, { radius: 0 }), /at least 1/, 'resampler rejects bad radius');
}

/* -------------------------------------------------------------------------- */
/* 3. Normalization                                                            */
/* -------------------------------------------------------------------------- */
function testNormalization() {
  const samples = new Float32Array([0.25, -0.5, 0.125]);
  near(tool.peakOf(samples), 0.5, 1e-9, 'peakOf finds maximum absolute sample');
  const norm = tool.normalizePeakDbfs(samples, -1);
  const target = Math.pow(10, -1 / 20);
  ok(norm.applied, 'normalizePeakDbfs marks non-silent input applied');
  near(norm.sourcePeak, 0.5, 1e-9, 'normalizePeakDbfs reports source peak');
  near(tool.peakOf(norm.samples), target, 1e-6, 'normalizePeakDbfs reaches -1 dBFS peak');
  near(norm.samples[0] / norm.samples[1], 0.25 / -0.5, 1e-6, 'normalizePeakDbfs preserves relative levels');
  near(norm.gain, target / 0.5, 1e-6, 'normalizePeakDbfs reports gain');

  const zero = tool.normalizePeakDbfs(new Float32Array(4), -6);
  eq(zero.applied, false, 'normalizePeakDbfs leaves silence unapplied');
  eq(Array.from(zero.samples), [0, 0, 0, 0], 'normalizePeakDbfs keeps silence at zero');
  eq(zero.gain, 1, 'normalizePeakDbfs silence gain is 1');

  const full = tool.normalizePeakDbfs(samples, 0);
  near(tool.peakOf(full.samples), 1, 1e-6, 'normalizePeakDbfs accepts 0 dBFS target');
  throws(() => tool.normalizePeakDbfs(samples, 1), /<= 0/, 'normalizePeakDbfs rejects clipping target');
  throws(() => tool.normalizePeakDbfs(samples, NaN), /finite/, 'normalizePeakDbfs rejects NaN target');
  throws(() => tool.normalizePeakDbfs(new Float32Array(0), -1), /at least one/, 'normalizePeakDbfs rejects empty input');
  throws(() => tool.peakOf(new Float32Array(0)), /at least one/, 'peakOf rejects empty input');
}

/* -------------------------------------------------------------------------- */
/* 4. Directory/payload layout, manifest, BSROM round-trip                     */
/* -------------------------------------------------------------------------- */
function testBuildAndRoundTrip() {
  const inputs = [
    { name: 'lead.wav', sampleRate: 22050, samples: makeSine(22050, 440, 5512, 0.4) },
    { name: 'pad_loop.wav', sampleRate: 16000, samples: makeSine(16000, 220, 16000, 0.3) },
    { name: 'blip.wav', sampleRate: 8000, samples: makeSine(8000, 1000, 2000, 0.25) },
  ];
  const result = tool.buildSampleBank(inputs, {
    bank: 3,
    offset: 64,
    rate: 16000,
    normalizeDb: -1,
    loopIds: [1],
  });
  eq(result.snippet, 'smptab(3, 64)', 'builder snippet uses bank and offset');
  eq(result.bank, 3, 'builder result bank');
  eq(result.offset, 64, 'builder result offset');
  eq(result.directoryAddr, 3 * 65536 + 64, 'builder directory absolute address');

  const expectedFrames = [
    Math.round(5512 * 16000 / 22050),
    16000,
    Math.round(2000 * 16000 / 8000),
  ];
  const manifest = result.manifest;
  eq(manifest.format, 'BSMP', 'manifest format is BSMP');
  eq(manifest.version, 1, 'manifest version is 1');
  eq(manifest.bank, 3, 'manifest bank');
  eq(manifest.offset, 64, 'manifest offset');
  eq(manifest.directoryAddr, result.directoryAddr, 'manifest directoryAddr');
  eq(manifest.entryCount, 3, 'manifest entryCount');
  eq(manifest.entries.length, 3, 'manifest entries length');
  eq(manifest.snippet, 'smptab(3, 64)', 'manifest snippet');
  eq(manifest.entries.map((e) => e.name), ['lead.wav', 'pad_loop.wav', 'blip.wav'], 'manifest names');
  eq(manifest.entries.map((e) => e.id), [0, 1, 2], 'manifest entry IDs');
  eq(manifest.entries.map((e) => e.sourceRate), [22050, 16000, 8000], 'manifest source rates');
  eq(manifest.entries.map((e) => e.sampleRate), [16000, 16000, 16000], 'manifest target rates');
  eq(manifest.entries.map((e) => e.sourceFrames), [5512, 16000, 2000], 'manifest source frame counts');
  eq(manifest.entries.map((e) => e.frameCount), expectedFrames, 'manifest resampled frame counts');
  eq(manifest.entries.map((e) => e.loop), [false, true, false], 'manifest loop flags');
  eq(manifest.entries.map((e) => e.flags), [0, 1, 0], 'manifest loop flag bytes');
  eq(manifest.entries.map((e) => e.codec), [1, 1, 1], 'manifest codec IDs');
  eq(manifest.entries.map((e) => e.codecName), ['ima_adpcm', 'ima_adpcm', 'ima_adpcm'], 'manifest codec names');

  const tableBytes = 8 + 3 * 16;
  eq(result.rom[result.directoryAddr], 0x42, 'ROM directory magic B');
  eq(result.rom[result.directoryAddr + 1], 0x53, 'ROM directory magic S');
  eq(result.rom[result.directoryAddr + 2], 0x4d, 'ROM directory magic M');
  eq(result.rom[result.directoryAddr + 3], 0x50, 'ROM directory magic P');
  eq(result.rom[result.directoryAddr + 4], 1, 'ROM directory version');
  eq(result.rom[result.directoryAddr + 5], 8, 'ROM directory header size');
  eq(core.readU16LE(result.rom, result.directoryAddr + 6), 3, 'ROM directory entry count');

  const parsedDir = core.parseSampleDirectory(result.rom, 3, 64);
  ok(parsedDir.ok, `generated directory parses (${parsedDir.error})`);
  eq(parsedDir.entryCount, 3, 'parsed directory entry count');
  const firstExpectedAddr = Math.ceil((result.directoryAddr + tableBytes) / 16) * 16;
  eq(manifest.entries[0].dataAddr, firstExpectedAddr, 'first payload starts aligned after directory');
  let lastEnd = 0;
  for (const entry of manifest.entries) {
    ok(entry.dataAddr % 16 === 0, `entry ${entry.id} payload is 16-byte aligned`);
    ok(entry.dataAddr >= firstExpectedAddr, `entry ${entry.id} payload follows directory`);
    ok(entry.dataAddr >= lastEnd, `entry ${entry.id} payload does not overlap previous`);
    eq(entry.encodedBytes, Math.ceil(entry.frameCount / 2), `entry ${entry.id} IMA byte count`);
    checkEntryAgainstRom(result.rom, entry, 'generated bank');
    lastEnd = entry.dataAddr + entry.encodedBytes;
    const record = result.directoryAddr + 8 + entry.id * 16;
    eq(result.rom[record + 13] | result.rom[record + 14] | result.rom[record + 15], 0,
      `entry ${entry.id} reserved bytes are zero`);
    const normalizedExpected = tool.normalizePeakDbfs(
      entry.id === 0
        ? tool.resampleWindowedSinc(inputs[0].samples, 22050, 16000)
        : entry.id === 1
          ? inputs[1].samples
          : tool.resampleWindowedSinc(inputs[2].samples, 8000, 16000),
      -1
    ).samples;
    const decoded = core.decodeImaAdpcm(
      result.rom.subarray(entry.dataAddr, entry.dataAddr + entry.encodedBytes),
      entry.frameCount
    );
    const snr = snrDb(normalizedExpected, decoded);
    ok(snr > 15, `entry ${entry.id} decoded payload matches resampled/normalized audio (SNR ${snr.toFixed(1)} dB)`);
  }

  const roundTrip = romCore.parseBsrom(result.romText);
  eq(roundTrip.warnings.length, 0, 'generated BSROM parses without warnings');
  ok(roundTrip.bankCount >= 1, 'generated BSROM contains at least one bank section');
  ok(buffersEqual(roundTrip.rom, result.rom), 'parsed BSROM reproduces the full 16 MB ROM');
  ok(result.romText.startsWith('BSROM 1\n'), 'generated BSROM starts with header');
  ok(result.romText.includes('BANK 3 '), 'generated BSROM contains the touched bank 3');
  eq(result.romText, romCore.exportBsrom(result.rom, {
    comment: '; Bssembler BSMP sample bank (bank 3 offset 64, 3 samples)',
  }), 'generated BSROM matches romEditor exportBsrom output');
  eq(parsedDir.entries.map((e) => ({
    id: e.id, dataAddr: e.dataAddr, encodedBytes: e.encodedBytes,
    frameCount: e.frameCount, sampleRate: e.sampleRate, codec: e.codec,
    flags: e.flags, loop: e.loop,
  })), manifest.entries.map((e) => ({
    id: e.id, dataAddr: e.dataAddr, encodedBytes: e.encodedBytes,
    frameCount: e.frameCount, sampleRate: e.sampleRate, codec: e.codec,
    flags: e.flags, loop: e.loop,
  })), 'manifest entries match parsed directory exactly');
}

/* -------------------------------------------------------------------------- */
/* 5. CLI end-to-end                                                           */
/* -------------------------------------------------------------------------- */
function testCli() {
  const leadPath = tmpPath('cli_lead.wav');
  const chimePath = tmpPath('cli_chime.wav');
  writeWav(leadPath, { sampleRate: 16000, samples: makeSine(16000, 440, 800, 0.4) });
  writeWav(chimePath, { sampleRate: 22050, samples: makeSine(22050, 660, 2205, 0.3) });
  const outPath = tmpPath('cli-bank.bsrom');
  const manifestPath = tmpPath('cli-bank.bsmp.json');

  const run = spawnSync(process.execPath, [
    path.join(ROOT, 'tools', 'make-sample-bank.mjs'),
    '--bank', '3',
    '--offset', '64',
    '--rate', '16000',
    '--normalize-db', '-1',
    '--out', outPath,
    '--manifest', manifestPath,
    '--loop', '1',
    leadPath,
    chimePath,
  ], { encoding: 'utf8' });
  eq(run.status, 0, `CLI exits 0 (stderr: ${run.stderr})`);
  eq(run.stderr, '', 'CLI writes no stderr on success');
  eq(run.stdout.trim(), 'smptab(3, 64)', 'CLI prints the smptab snippet to stdout');
  ok(fs.existsSync(outPath), 'CLI writes the BSROM file');
  ok(fs.existsSync(manifestPath), 'CLI writes the manifest file');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  eq(manifest.bank, 3, 'CLI manifest bank');
  eq(manifest.offset, 64, 'CLI manifest offset');
  eq(manifest.entries.map((e) => e.name), ['cli_lead.wav', 'cli_chime.wav'], 'CLI manifest names use WAV basenames');
  eq(manifest.entries.map((e) => e.loop), [false, true], 'CLI --loop selects zero-based sample ID 1');
  eq(manifest.entries.map((e) => e.sampleRate), [16000, 16000], 'CLI resamples to --rate');
  eq(manifest.entries.map((e) => e.frameCount), [800, 1600], 'CLI resampled frame counts');
  const bsromText = fs.readFileSync(outPath, 'utf8');
  ok(bsromText.startsWith('BSROM 1\n'), 'CLI BSROM starts with BSROM 1');
  const parsedRom = romCore.parseBsrom(bsromText);
  eq(parsedRom.warnings.length, 0, 'CLI BSROM parses without warnings');
  const dir = core.parseSampleDirectory(parsedRom.rom, 3, 64);
  ok(dir.ok, `CLI BSROM contains a valid BSMP directory (${dir.error})`);
  eq(dir.entryCount, 2, 'CLI BSROM directory entry count');
  const decodedLead = core.decodeImaAdpcm(
    parsedRom.rom.subarray(dir.entries[0].dataAddr, dir.entries[0].dataAddr + dir.entries[0].encodedBytes),
    dir.entries[0].frameCount
  );
  near(tool.peakOf(decodedLead), Math.pow(10, -1 / 20), 0.08,
    'CLI normalized sample decodes near -1 dBFS');

  const keepOut = tmpPath('cli-keep.bsrom');
  const keepManifest = tmpPath('cli-keep.bsmp.json');
  const keepRun = spawnSync(process.execPath, [
    path.join(ROOT, 'tools', 'make-sample-bank.mjs'),
    '--rate', 'keep',
    '--out', keepOut,
    '--manifest', keepManifest,
    '--loop', 'all',
    leadPath,
    chimePath,
  ], { encoding: 'utf8' });
  eq(keepRun.status, 0, `CLI --rate keep exits 0 (stderr: ${keepRun.stderr})`);
  eq(keepRun.stdout.trim(), 'smptab(0, 0)', 'CLI default bank/offset snippet');
  const keep = JSON.parse(fs.readFileSync(keepManifest, 'utf8'));
  eq(keep.entries.map((e) => e.sampleRate), [16000, 22050], 'CLI --rate keep preserves native sample rates');
  eq(keep.entries.map((e) => e.frameCount), [800, 2205], 'CLI --rate keep preserves frame counts');
  eq(keep.entries.map((e) => e.loop), [true, true], 'CLI --loop all marks every entry as looped');

  const badPath = tmpPath('cli-bad.wav');
  fs.writeFileSync(badPath, makeWav({ channels: 2, samples: new Float32Array([0.1, 0.2]) }));
  const badRun = spawnSync(process.execPath, [
    path.join(ROOT, 'tools', 'make-sample-bank.mjs'),
    '--out', tmpPath('bad.bsrom'),
    '--manifest', tmpPath('bad.json'),
    badPath,
  ], { encoding: 'utf8' });
  eq(badRun.status, 1, 'CLI exits 1 on invalid WAV');
  ok(/make-sample-bank:.*mono/.test(badRun.stderr), 'CLI reports the mono WAV error on stderr');

  const parsed = tool.parseArgs(['--loop', '0,1', '--bank=2', '--offset=0x20', 'a.wav', 'b.wav', '--out', 'x.bsrom', '--manifest', 'x.json']);
  eq(parsed.loopIds, [0, 1], 'parseArgs accepts comma-separated --loop IDs');
  eq(parsed.bank, 2, 'parseArgs accepts --bank=value');
  eq(parsed.offset, 32, 'parseArgs accepts hexadecimal --offset');
  throws(() => tool.parseArgs(['--unknown', 'x', 'a.wav']), /Unknown option/, 'parseArgs rejects unknown options');
  throws(() => tool.parseArgs(['a.wav']), /--out/, 'parseArgs requires --out');
  throws(() => tool.parseArgs(['--loop', '2', 'a.wav', '--out', 'x', '--manifest', 'y']),
    /outside 0\.\.0/, 'parseArgs rejects out-of-range loop IDs');
  throws(() => tool.parseArgs(['--bank', '256', 'a.wav', '--out', 'x', '--manifest', 'y']),
    /Bank must be/, 'parseArgs validates bank range');
  eq(tool.parseArgs(['--help']).help, true, 'parseArgs recognizes --help');
}

/* -------------------------------------------------------------------------- */
/* 6. Payload bank crossing                                                    */
/* -------------------------------------------------------------------------- */
function testBankCrossing() {
  const input = { name: 'cross.wav', sampleRate: 16000, samples: makeSine(16000, 300, 1000, 0.4) };
  const crossing = tool.buildSampleBank([input], { bank: 0, offset: 0xff00 });
  eq(crossing.entries[0].dataAddr, 0xff20, 'payload starts 16-byte aligned after directory near bank end');
  ok(crossing.entries[0].dataAddr + crossing.entries[0].encodedBytes > 65536,
    'payload spans the 64 KB bank boundary');
  const crossingDir = core.parseSampleDirectory(crossing.rom, 0, 0xff00);
  ok(crossingDir.ok, `directory accepts payload crossing bank boundary (${crossingDir.error})`);
  const crossingDecoded = core.decodeImaAdpcm(
    crossing.rom.subarray(crossing.entries[0].dataAddr,
      crossing.entries[0].dataAddr + crossing.entries[0].encodedBytes),
    crossing.entries[0].frameCount
  );
  near(tool.peakOf(crossingDecoded), tool.peakOf(input.samples), 0.15,
    'cross-bank payload decodes with expected amplitude');
  const sections = romCore.parseBsrom(crossing.romText).sections.map((s) => s.bank).sort((a, b) => a - b);
  eq(sections, [0, 1], 'cross-bank BSROM emits both touched banks');

  const exactDirOffset = 65536 - (8 + 16);
  const nextBank = tool.buildSampleBank([input], { bank: 0, offset: exactDirOffset });
  eq(nextBank.entries[0].dataAddr, 65536, 'payload starts in the next bank when directory ends at bank boundary');
  ok(core.parseSampleDirectory(nextBank.rom, 0, exactDirOffset).ok, 'directory ending at bank boundary parses');
  const nextSections = romCore.parseBsrom(nextBank.romText).sections.map((s) => s.bank).sort((a, b) => a - b);
  ok(nextSections.includes(0) && nextSections.includes(1), 'directory and payload banks both appear in BSROM');
}

/* -------------------------------------------------------------------------- */
/* 7. Limits and validation errors                                             */
/* -------------------------------------------------------------------------- */
function testLimitsAndErrors() {
  const tiny = (name, frames) => ({
    name,
    sampleRate: 16000,
    samples: new Float32Array(frames).fill(0.25),
  });

  throws(() => tool.buildSampleBank([], {}), /At least one/, 'builder rejects zero inputs');
  const tooMany = Array.from({ length: 257 }, (_, i) => tiny(`s${i}.wav`, 2));
  throws(() => tool.buildSampleBank(tooMany, {}), /at most 256/, 'builder rejects 257 inputs');

  const maxEntries = Array.from({ length: 256 }, (_, i) => ({
    name: `max${i}.wav`,
    sampleRate: 16000,
    samples: new Float32Array([0, (i % 2 ? 0.1 : -0.1)]),
  }));
  const maxBank = tool.buildSampleBank(maxEntries, { bank: 0, offset: 0, loopIds: [255] });
  eq(maxBank.manifest.entryCount, 256, 'builder accepts the 256-entry limit');
  eq(maxBank.manifest.entries[255].id, 255, '256th entry has ID 255');
  eq(maxBank.manifest.entries[255].loop, true, '256th entry can be looped');
  eq(maxBank.manifest.entries[0].loop, false, 'first entry stays one-shot');
  ok(core.parseSampleDirectory(maxBank.rom, 0, 0).ok, '256-entry directory parses');
  eq(romCore.parseBsrom(maxBank.romText).warnings.length, 0, '256-entry BSROM parses without warnings');

  throws(() => tool.buildSampleBank([tiny('bad.wav', 4)], { offset: 65536 - 23 }),
    /bank boundary/, 'builder rejects a directory crossing its 64 KB bank');
  throws(() => tool.buildSampleBank([tiny('overflow.wav', 1000)], { bank: 255, offset: 0xff00 }),
    /16 MB ROM/, 'builder rejects payloads beyond the 16 MB ROM');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4), tiny('b.wav', 4)], { loopIds: [2] }),
    /outside 0\.\.1/, 'builder rejects loop ID beyond entry count');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { bank: -1 }), /Bank must be/, 'builder rejects negative bank');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { bank: 256 }), /Bank must be/, 'builder rejects bank 256');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { offset: -1 }), /Offset must be/, 'builder rejects negative offset');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { offset: 65536 }), /Offset must be/, 'builder rejects offset 65536');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { rate: 7999 }), /Target sample rate/, 'builder rejects target rate below 8000');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { rate: 65536 }), /Target sample rate/, 'builder rejects target rate above 65535');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { normalizeDb: 1 }), /<= 0/, 'builder rejects positive normalization dBFS');
  throws(() => tool.buildSampleBank([tiny('a.wav', 4)], { normalizeDb: NaN }), /finite/, 'builder rejects NaN normalization');
  throws(() => tool.buildSampleBank([{ name: 'low.wav', sampleRate: 4000, samples: new Float32Array([0.1]) }], { rate: 'keep' }),
    /sample rate/, 'builder --rate keep rejects source rate below 8000');
  throws(() => tool.buildSampleBank([{ name: 'hi.wav', sampleRate: 70000, samples: new Float32Array([0.1]) }], { rate: 'keep' }),
    /sample rate/, 'builder --rate keep rejects source rate above 65535');
  throws(() => tool.buildSampleBank([{ name: 'empty.wav', sampleRate: 16000, samples: new Float32Array(0) }], {}),
    /at least one/, 'builder rejects empty sample');
  throws(() => tool.buildSampleBank([{ name: 'nan.wav', sampleRate: 16000, samples: new Float32Array([NaN]) }], {}),
    /non-finite/, 'builder rejects non-finite sample data');
  throws(() => tool.buildSampleBank([{ name: 'loud.wav', sampleRate: 16000, samples: new Float32Array([1.5, -0.2]) }], {}),
    /exceeds full scale/, 'builder rejects clipping instead of silently clipping');

  const loudNormalized = tool.buildSampleBank(
    [{ name: 'loud.wav', sampleRate: 16000, samples: new Float32Array([1.5, -0.2]) }],
    { normalizeDb: -1 }
  );
  eq(loudNormalized.manifest.entries[0].frameCount, 2, 'normalized loud input builds successfully');

  const silence = tool.buildSampleBank(
    [{ name: 'zero.wav', sampleRate: 16000, samples: new Float32Array(4) }],
    { normalizeDb: -1 }
  );
  eq(silence.manifest.entries[0].encodedBytes, 2, 'silence encodes to ceil(frames/2) bytes');
  eq(Array.from(core.decodeImaAdpcm(
    silence.rom.subarray(silence.entries[0].dataAddr, silence.entries[0].dataAddr + 2), 4)), [0, 0, 0, 0],
  'silence payload decodes to zeros');

  const odd = tool.buildSampleBank(
    [{ name: 'odd.wav', sampleRate: 16000, samples: new Float32Array([0.2, -0.1, 0.3, -0.2, 0.1]) }],
    { rate: 'keep' }
  );
  eq(odd.manifest.entries[0].frameCount, 5, 'odd frame count is preserved');
  eq(odd.manifest.entries[0].encodedBytes, 3, 'odd frame count encodes to ceil(5/2) bytes');
  ok(core.parseSampleDirectory(odd.rom, 0, 0).ok, 'odd-frame directory parses');
}

/* -------------------------------------------------------------------------- */
/* 8. Repository example                                                       */
/* -------------------------------------------------------------------------- */
async function testExample() {
  const examplesDir = path.join(ROOT, 'examples');
  const sourcePath = path.join(examplesDir, 'sample_player_demo.bs');
  const romPath = path.join(examplesDir, 'sample_player_demo.bsrom');
  ok(fs.existsSync(sourcePath), 'examples/sample_player_demo.bs exists');
  ok(fs.existsSync(romPath), 'examples/sample_player_demo.bsrom exists');
  if (!fs.existsSync(sourcePath) || !fs.existsSync(romPath)) return;

  const source = fs.readFileSync(sourcePath, 'utf8');
  ok(/smptab\s*\(\s*3\s*,\s*64\s*\)/.test(source), 'example selects bank 3 offset 64 with smptab');
  ok(/smp\s*\(\s*0\s*,\s*0\s*,/.test(source), 'example triggers sample 0 on voice 0');
  ok(/smp\s*\(\s*1\s*,\s*1\s*,/.test(source), 'example starts looping sample 1 on voice 1');
  ok(/smp\s*\(\s*2\s*,\s*2\s*,/.test(source), 'example triggers sample 2 on voice 2');
  ok(/smpstop\s*\(/.test(source), 'example demonstrates smpstop');
  ok(/btn\s*\(/.test(source), 'example handles keyboard input');
  ok(!/peak|Peach|\.aiff|\.m64/i.test(source), 'example source does not reference raw extracted assets');

  const compiled = await soundCore.assembleBscript(source);
  ok(compiled.bytes.length > 0, 'example compiles through Sound Studio compiler');
  eq(compiled.bits.replace(/\n/g, '').length, compiled.bytes.length * 8, 'example bit length matches byte length');

  const romText = fs.readFileSync(romPath, 'utf8');
  ok(romText.startsWith('BSROM 1\n'), 'example BSROM starts with BSROM 1');
  const parsedRom = romCore.parseBsrom(romText);
  eq(parsedRom.warnings.length, 0, 'example BSROM parses without warnings');
  const dir = core.parseSampleDirectory(parsedRom.rom, 3, 64);
  ok(dir.ok, `example bank has a valid BSMP directory at bank 3 offset 64 (${dir.error})`);
  if (!dir.ok) return;
  ok(dir.entryCount >= 3, 'example bank has at least three samples');
  eq(dir.entries.map((e) => e.loop), [false, true, false], 'example bank has one-shot, loop, one-shot entries');
  eq(dir.entries.map((e) => e.sampleRate), [16000, 16000, 16000], 'example samples are 16 kHz');
  eq(dir.entries.map((e) => e.codec), [1, 1, 1], 'example samples use IMA ADPCM');
  eq(dir.entries[0].frameCount, 16000, 'example lead chime is 1.0 s');
  eq(dir.entries[1].frameCount, 32000, 'example pad loop is 2.0 s');
  eq(dir.entries[2].frameCount, 6400, 'example blip is 0.4 s');
  for (const entry of dir.entries) {
    const decoded = core.decodeImaAdpcm(
      parsedRom.rom.subarray(entry.dataAddr, entry.dataAddr + entry.encodedBytes),
      entry.frameCount
    );
    ok(tool.peakOf(decoded) > 0.1, `example entry ${entry.id} decodes to audible audio`);
    ok(tool.peakOf(decoded) <= 1 + 1e-6, `example entry ${entry.id} does not exceed full scale`);
  }
  const loopDecoded = core.decodeImaAdpcm(
    parsedRom.rom.subarray(dir.entries[1].dataAddr, dir.entries[1].dataAddr + dir.entries[1].encodedBytes),
    dir.entries[1].frameCount
  );
  ok(Math.abs(loopDecoded[0]) < 0.15 && Math.abs(loopDecoded[loopDecoded.length - 1]) < 0.15,
    'example loop pad ends near its starting value for a seamless loop');

  const gallery = JSON.parse(fs.readFileSync(path.join(examplesDir, 'gallery.json'), 'utf8'));
  const item = gallery.items.find((entry) => entry.id === 'sample_player_demo');
  ok(!!item, 'gallery includes sample_player_demo');
  if (item) {
    eq(item.file, 'sample_player_demo.bs', 'gallery sample_player_demo file');
    eq(item.rom, 'sample_player_demo.bsrom', 'gallery sample_player_demo rom');
    eq(item.category, 'Sound', 'gallery sample_player_demo category');
    if (item.thumbnail) {
      ok(fs.existsSync(path.join(examplesDir, item.thumbnail)), 'gallery sample_player_demo thumbnail exists');
    }
  }

  // Repository examples must not contain raw WAV/AIFF/ROM-extracted audio assets.
  const forbidden = [];
  function scan(dirPath) {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) scan(full);
      else if (/\.(?:wav|aiff?|m64)$/i.test(entry.name)) forbidden.push(path.relative(ROOT, full));
    }
  }
  scan(examplesDir);
  eq(forbidden, [], 'examples directory contains no raw WAV/AIFF/M64 audio files');
}

async function main() {
  try {
    testWavReader();
    testResampler();
    testNormalization();
    testBuildAndRoundTrip();
    testCli();
    testBankCrossing();
    testLimitsAndErrors();
    await testExample();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`sample bank: ${failures.length} of ${checks} checks failed`);
    for (const failure of failures) console.error('  - ' + failure);
    process.exitCode = 1;
    return;
  }
  console.log(`sample bank: ${checks} checks passed`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
