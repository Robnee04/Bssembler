#!/usr/bin/env node
/* Headless checks for the shared BSMP directory format and IMA ADPCM codec.
 * Run with: node tests/sample-core-test.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require(path.join(__dirname, '..', 'src', 'engine', 'sample-core.js'));

let checks = 0;
const failures = [];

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

function makeEntry(overrides) {
  const entry = {
    dataAddr: 0x2000,
    encodedBytes: 1,
    frameCount: 2,
    sampleRate: 16000,
    codec: core.BSMP_CODEC_IMA_ADPCM,
    flags: 0,
    reserved: [0, 0, 0],
  };
  return Object.assign(entry, overrides || {});
}

function buildDirectoryRom(entries, options) {
  const opts = options || {};
  const bank = opts.bank == null ? 3 : opts.bank;
  const offset = opts.offset == null ? 0 : opts.offset;
  const rom = new Uint8Array(core.ROM_SIZE);
  const address = bank * core.ROM_BANK_SIZE + offset;
  rom[address] = 0x42;
  rom[address + 1] = 0x53;
  rom[address + 2] = 0x4d;
  rom[address + 3] = 0x50;
  rom[address + 4] = core.BSMP_VERSION;
  rom[address + 5] = core.BSMP_HEADER_SIZE;
  core.writeU16LE(rom, address + 6, opts.entryCount == null ? entries.length : opts.entryCount);
  for (let i = 0; i < entries.length; i++) {
    const entry = makeEntry(entries[i]);
    const record = address + core.BSMP_HEADER_SIZE + i * core.BSMP_ENTRY_SIZE;
    core.writeU24LE(rom, record, entry.dataAddr);
    core.writeU24LE(rom, record + 3, entry.encodedBytes);
    core.writeU24LE(rom, record + 6, entry.frameCount);
    core.writeU16LE(rom, record + 9, entry.sampleRate);
    rom[record + 11] = entry.codec;
    rom[record + 12] = entry.flags;
    rom[record + 13] = entry.reserved[0] & 0xff;
    rom[record + 14] = entry.reserved[1] & 0xff;
    rom[record + 15] = entry.reserved[2] & 0xff;
    if (entry.payload) {
      rom.set(entry.payload, entry.dataAddr);
    }
  }
  return { rom, bank, offset, address };
}

function testUmdGlobal() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine', 'sample-core.js'), 'utf8');
  const sandbox = {};
  vm.runInNewContext(source, sandbox, { filename: 'sample-core.js' });
  ok(sandbox.BssSampleCore && typeof sandbox.BssSampleCore.parseSampleDirectory === 'function',
    '_sample-core.js exposes globalThis.BssSampleCore in a browser-like context');
  ok(sandbox.BssSampleCore && sandbox.BssSampleCore.BSMP_VERSION === 1,
    'browser global reports BSMP version 1');
}

function testLittleEndianHelpers() {
  const buf = new Uint8Array(8);
  core.writeU16LE(buf, 0, 0xabcd);
  eq(Array.from(buf.slice(0, 2)), [0xcd, 0xab], 'writeU16LE writes little-endian bytes');
  eq(core.readU16LE(buf, 0), 0xabcd, 'readU16LE reads little-endian value');

  core.writeU24LE(buf, 2, 0x123456);
  eq(Array.from(buf.slice(2, 5)), [0x56, 0x34, 0x12], 'writeU24LE writes little-endian bytes');
  eq(core.readU24LE(buf, 2), 0x123456, 'readU24LE reads little-endian value');

  core.writeU24LE(buf, 5, 0);
  eq(core.readU24LE(buf, 5), 0, 'readU24LE handles zero');
  core.writeU24LE(buf, 5, 0xffffff);
  eq(Array.from(buf.slice(5, 8)), [0xff, 0xff, 0xff], 'writeU24LE supports max 24-bit value');
  eq(core.readU24LE(buf, 5), 0xffffff, 'readU24LE handles max 24-bit value');

  throws(() => core.writeU24LE(buf, 0, 0x1000000), /0\.\.16777215/, 'writeU24LE rejects 0x1000000');
  throws(() => core.writeU24LE(buf, 0, -1), /0\.\.16777215/, 'writeU24LE rejects negative values');
  throws(() => core.writeU24LE(buf, 0, 1.5), /0\.\.16777215/, 'writeU24LE rejects fractional values');
  throws(() => core.writeU16LE(buf, 0, 0x10000), /0\.\.65535/, 'writeU16LE rejects 0x10000');
  throws(() => core.writeU16LE(buf, 0, -1), /0\.\.65535/, 'writeU16LE rejects negative values');
  throws(() => core.writeU24LE(buf, 6, 1), /bounds/, 'writeU24LE rejects out-of-bounds writes');
  throws(() => core.readU24LE(buf, 6), /bounds/, 'readU24LE rejects out-of-bounds reads');
  throws(() => core.readU16LE(buf, 7), /bounds/, 'readU16LE rejects out-of-bounds reads');
}

function testImaReferenceVectors() {
  eq(core.IMA_STEP_TABLE.length, 89, 'IMA step table has 89 entries');
  eq(core.IMA_STEP_TABLE[0], 7, 'IMA step table starts at 7');
  eq(core.IMA_STEP_TABLE[88], 32767, 'IMA step table ends at 32767');
  eq(core.IMA_INDEX_TABLE, [-1, -1, -1, -1, 2, 4, 6, 8], 'IMA index table matches standard');
  ok(core.IMA_STEP_TABLE.every((v) => Number.isInteger(v) && v > 0 && v <= 32767),
    'IMA step table values are positive integers up to 32767');

  // Frames with nibble codes 0..15 from reset state 0/0, low nibble first.
  const vectorBytes = Uint8Array.from([0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe]);
  const expectedPredictors = [0, 1, 4, 8, 15, 27, 47, 88, 82, 66, 41, 10, -28, -84, -181, -380];
  const decoded = core.decodeImaAdpcm(vectorBytes, 16);
  eq(decoded.length, 16, 'reference decode returns 16 frames');
  for (let i = 0; i < expectedPredictors.length; i++) {
    near(decoded[i], expectedPredictors[i] / 32768, 1e-9, `reference code ${i} predicts ${expectedPredictors[i]}`);
  }

  // Low nibble first: 0xC4 = frame code 4 then frame code 12.
  const pair = core.decodeImaAdpcm(Uint8Array.from([0xc4]), 2);
  near(pair[0], 7 / 32768, 1e-9, 'low nibble decodes first');
  near(pair[1], -3 / 32768, 1e-9, 'high nibble decodes second');
  const highIgnored = core.decodeImaAdpcm(Uint8Array.from([0xc4]), 1);
  near(highIgnored[0], 7 / 32768, 1e-9, 'high nibble is ignored when frameCount is odd');
  eq(Array.from(core.decodeImaAdpcm(Uint8Array.from([0x04]), 1)), Array.from(highIgnored),
    'different high nibble does not affect one-frame decode');

  // Feeding exact decoded targets back into the encoder reproduces codes 4..11.
  const seqPredictors = [7, 19, 39, 80, 74, 58, 33, 2];
  const seqSamples = Float32Array.from(seqPredictors, (v) => v / 32768);
  const encodedSeq = core.encodeImaAdpcm(seqSamples);
  eq(Array.from(encodedSeq), [0x54, 0x76, 0x98, 0xba],
    'encoder emits the same low-nibble-first code sequence');

  const zeros = core.encodeImaAdpcm(new Float32Array(8));
  eq(Array.from(zeros), [0, 0, 0, 0], 'silence encodes as zero nibbles');
  const zeroDecoded = core.decodeImaAdpcm(zeros, 8);
  ok(Array.from(zeroDecoded).every((v) => v === 0), 'silence decodes to zero');
}

function testImaClampingAndEdges() {
  ok(core.advanceImaState(0, 0, 0).index === 0, 'IMA index clamps at 0');
  ok(core.advanceImaState(0, 88, 7).index === 88, 'IMA index clamps at 88');
  ok(core.advanceImaState(32767, 88, 7).predictor === 32767, 'IMA predictor clamps at 32767');
  ok(core.advanceImaState(-32768, 0, 15).predictor === -32768, 'IMA predictor clamps at -32768');

  const positive = core.decodeImaAdpcm(new Uint8Array(80).fill(0x77), 160);
  eq(positive[159], 32767 / 32768, 'repeated positive code saturates at 32767/32768');
  const negative = core.decodeImaAdpcm(new Uint8Array(200).fill(0xff), 400);
  eq(negative[399], -1, 'repeated negative code saturates at -32768/32768');

  const emptyEncoded = core.encodeImaAdpcm(new Float32Array(0));
  eq(emptyEncoded.length, 0, 'encoding zero frames produces empty payload');
  const emptyDecoded = core.decodeImaAdpcm(emptyEncoded, 0);
  eq(emptyDecoded.length, 0, 'decoding zero frames produces empty output');
  const defaultDecoded = core.decodeImaAdpcm(Uint8Array.from([0x04]));
  eq(defaultDecoded.length, 2, 'decodeImaAdpcm defaults frameCount to bytes * 2');

  const oddInput = Float32Array.from([0, 0.1, 0.2, 0.1, 0]);
  const oddEncoded = core.encodeImaAdpcm(oddInput);
  eq(oddEncoded.length, 3, 'odd frame count encodes ceil(n/2) bytes');
  eq(oddEncoded[2] >> 4, 0, 'odd final frame leaves the high nibble zero');
  const oddDecoded = core.decodeImaAdpcm(oddEncoded, 5);
  eq(oddDecoded.length, 5, 'odd frame count decodes exact requested frames');
  throws(() => core.decodeImaAdpcm(oddEncoded, 7), /exceeds/, 'decoder rejects frameCount beyond payload capacity');
  throws(() => core.decodeImaAdpcm(oddEncoded, -1), /non-negative/, 'decoder rejects negative frameCount');
  throws(() => core.decodeImaAdpcm(oddEncoded, 1.5), /non-negative/, 'decoder rejects fractional frameCount');
  throws(() => core.encodeImaAdpcm(null), /array/, 'encoder rejects missing samples');

  const clamped = core.encodeImaAdpcm(Float32Array.from([NaN, Infinity, -Infinity, 5, -5]));
  ok(clamped.length === 3, 'encoder handles non-finite and out-of-range samples without throwing');
  const clampedDecoded = core.decodeImaAdpcm(clamped, 5);
  ok(Array.from(clampedDecoded).every((v) => Number.isFinite(v) && v >= -1 && v <= 1),
    'encoded anomalous samples decode within normalized bounds');
}

function normalizedSineSnr() {
  const rate = 16000;
  const frames = 8000;
  const input = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    input[i] = Math.sin((2 * Math.PI * 440 * i) / rate) * 0.8;
  }
  const encoded = core.encodeImaAdpcm(input);
  eq(encoded.length, Math.ceil(frames / 2), 'sine encodes to expected byte count');
  const decoded = core.decodeImaAdpcm(encoded, frames);
  let signal = 0;
  let noise = 0;
  let peak = 0;
  for (let i = 0; i < frames; i++) {
    const err = input[i] - decoded[i];
    signal += input[i] * input[i];
    noise += err * err;
    peak = Math.max(peak, Math.abs(decoded[i]));
  }
  ok(peak <= 1, 'decoded sine peak stays within normalized range');
  const snr = 10 * Math.log10(signal / Math.max(noise, 1e-30));
  ok(snr > 20, `IMA sine round-trip SNR is usable (${snr.toFixed(1)} dB)`);
}

function testDirectoryLayoutAndRead() {
  // Raw literal bytes verify the documented layout independently of write helpers.
  const rom = new Uint8Array(core.ROM_SIZE);
  const bank = 1;
  const offset = 0x100;
  const address = bank * core.ROM_BANK_SIZE + offset;
  rom.set([
    0x42, 0x53, 0x4d, 0x50, // "BSMP"
    1, 8,                   // version 1, header size 8
    1, 0,                   // entry count 1 (u16 LE)
    0x56, 0x34, 0x12,       // dataAddr 0x123456
    2, 0, 0,                // encodedBytes 2
    4, 0, 0,                // frameCount 4
    0x80, 0x3e,             // sampleRate 16000
    1,                      // codec IMA ADPCM
    1,                      // flags loop
    0xaa, 0xbb, 0xcc,       // reserved bytes ignored
  ], address);
  rom.set([0x12, 0x34], 0x123456);

  const parsed = core.parseSampleDirectory(rom, bank, offset);
  ok(parsed.ok, 'raw literal directory parses');
  eq(parsed.address, address, 'parsed directory reports absolute address');
  eq(parsed.entryCount, 1, 'parsed directory reports entry count');
  const entry = parsed.entries[0];
  eq(entry.id, 0, 'parsed entry id is zero-based');
  eq(entry.dataAddr, 0x123456, 'parsed entry dataAddr');
  eq(entry.encodedBytes, 2, 'parsed entry encodedBytes');
  eq(entry.frameCount, 4, 'parsed entry frameCount');
  eq(entry.sampleRate, 16000, 'parsed entry sampleRate');
  eq(entry.codec, 1, 'parsed entry codec');
  eq(entry.flags, 1, 'parsed entry flags');
  eq(entry.loop, true, 'parsed entry loop flag true');

  const direct = core.readSampleEntry(rom, bank, offset, 0);
  ok(direct.ok, 'readSampleEntry returns entry 0');
  eq(direct.entry.dataAddr, 0x123456, 'readSampleEntry entry matches parsed directory');
  eq(direct.bank, bank, 'readSampleEntry reports bank');
  eq(direct.offset, offset, 'readSampleEntry reports offset');

  const two = buildDirectoryRom([
    { dataAddr: 0x2000, frameCount: 2, encodedBytes: 1, sampleRate: 8000, flags: 0, payload: [0x01] },
    { dataAddr: 0x3000, frameCount: 3, encodedBytes: 2, sampleRate: 65535, flags: 1, payload: [0x02, 0x03] },
  ], { bank: 7, offset: 0x123 });
  const parsedTwo = core.parseSampleDirectory(two.rom, 7, 0x123);
  ok(parsedTwo.ok, 'two-entry directory parses');
  eq(parsedTwo.entryCount, 2, 'two-entry count');
  eq(parsedTwo.entries[0].loop, false, 'flags 0 means no loop');
  eq(parsedTwo.entries[1].loop, true, 'flags 1 means loop');
  eq(parsedTwo.entries[0].sampleRate, 8000, 'minimum sample rate 8000 accepted');
  eq(parsedTwo.entries[1].sampleRate, 65535, 'u16 maximum sample rate 65535 accepted');

  ok(core.readSampleEntry(two.rom, 7, 0x123, 1).ok, 'readSampleEntry reads second entry');
  ok(!core.readSampleEntry(two.rom, 7, 0x123, 2).ok, 'readSampleEntry rejects id == count');
  ok(!core.readSampleEntry(two.rom, 7, 0x123, -1).ok, 'readSampleEntry rejects negative id');
  ok(!core.readSampleEntry(two.rom, 7, 0x123, 0.5).ok, 'readSampleEntry rejects fractional id');
  ok(!core.readSampleEntry(two.rom, 7, 0x123, '0').ok, 'readSampleEntry rejects string id');

  const empty = buildDirectoryRom([], { bank: 0, offset: 0 });
  const parsedEmpty = core.parseSampleDirectory(empty.rom, 0, 0);
  ok(parsedEmpty.ok, 'zero-entry directory parses');
  eq(parsedEmpty.entryCount, 0, 'zero-entry count');
  eq(parsedEmpty.entries.length, 0, 'zero-entry entries array is empty');
  ok(!core.readSampleEntry(empty.rom, 0, 0, 0).ok, 'readSampleEntry rejects id in empty directory');

  const maxEntries = [];
  for (let i = 0; i < 256; i++) {
    maxEntries.push({ dataAddr: 0x8000, frameCount: 1, encodedBytes: 1, sampleRate: 16000 });
  }
  const maxRom = buildDirectoryRom(maxEntries, { bank: 0, offset: 0 });
  const parsedMax = core.parseSampleDirectory(maxRom.rom, 0, 0);
  ok(parsedMax.ok, '256-entry directory parses');
  eq(parsedMax.entries.length, 256, '256 entries are retained');
  ok(core.readSampleEntry(maxRom.rom, 0, 0, 255).ok, 'readSampleEntry can read entry 255');
  ok(!core.readSampleEntry(maxRom.rom, 0, 0, 256).ok, 'readSampleEntry rejects id 256');
}

function testDirectoryRejects() {
  const base = buildDirectoryRom([
    { dataAddr: 0x2000, frameCount: 4, encodedBytes: 2, sampleRate: 16000, flags: 0 },
  ], { bank: 2, offset: 16 });
  ok(core.parseSampleDirectory(base.rom, 2, 16).ok, 'base directory is valid');

  function expectBad(mutate, pattern, message, bank, offset) {
    const copy = base.rom.slice();
    mutate(copy, base.address);
    const result = core.parseSampleDirectory(copy, bank == null ? 2 : bank, offset == null ? 16 : offset);
    checks++;
    if (result.ok || !pattern.test(String(result.error))) {
      failures.push(`${message} (got ok=${result.ok}, error="${result.error}")`);
    }
  }

  expectBad((rom, addr) => { rom[addr] = 0x00; }, /magic/, 'rejects bad magic');
  expectBad((rom, addr) => { rom[addr + 4] = 2; }, /version/, 'rejects version != 1');
  expectBad((rom, addr) => { rom[addr + 5] = 9; }, /header size/, 'rejects header size != 8');
  expectBad((rom, addr) => { core.writeU16LE(rom, addr + 6, 257); }, /entry count/, 'rejects entry count 257');

  // Directory header and table bounds.
  ok(!core.parseSampleDirectory(base.rom, -1, 0).ok, 'rejects negative bank');
  ok(!core.parseSampleDirectory(base.rom, 256, 0).ok, 'rejects bank 256');
  ok(!core.parseSampleDirectory(base.rom, 0, -1).ok, 'rejects negative offset');
  ok(!core.parseSampleDirectory(base.rom, 0, 65536).ok, 'rejects offset 65536');
  ok(!core.parseSampleDirectory(base.rom, 0, 1.5).ok, 'rejects fractional offset');
  ok(!core.parseSampleDirectory(null, 0, 0).ok, 'rejects missing ROM image');
  ok(!core.parseSampleDirectory(new Uint8Array(4), 0, 0).ok, 'rejects ROM shorter than header');

  const edge = new Uint8Array(core.ROM_SIZE);
  const edgeBank = 5;
  const edgeStart = edgeBank * core.ROM_BANK_SIZE;
  edge.set([0x42, 0x53, 0x4d, 0x50, 1, 8, 1, 0], edgeStart + 65520);
  let res = core.parseSampleDirectory(edge, edgeBank, 65520);
  ok(!res.ok && /table|directory|crosses/i.test(res.error), 'rejects directory entries crossing bank end');

  edge.set([0x42, 0x53, 0x4d, 0x50, 1, 8, 0, 0], edgeStart + 65532);
  res = core.parseSampleDirectory(edge, edgeBank, 65532);
  ok(!res.ok, 'rejects directory header crossing bank end');

  const edgeHeader = new Uint8Array(core.ROM_SIZE);
  edgeHeader.set([0x42, 0x53, 0x4d, 0x50, 1, 8, 0, 0], edgeStart + 65528);
  ok(core.parseSampleDirectory(edgeHeader, edgeBank, 65528).ok,
    'accepts directory header ending exactly at bank end');

  // Per-entry validation.
  expectBad((rom, addr) => { rom[addr + 8 + 11] = 0; }, /codec/, 'rejects codec 0');
  expectBad((rom, addr) => { rom[addr + 8 + 11] = 2; }, /codec/, 'rejects reserved codec 2');
  expectBad((rom, addr) => { rom[addr + 8 + 12] = 2; }, /reserved flag/, 'rejects reserved flag bit 1');
  expectBad((rom, addr) => { rom[addr + 8 + 12] = 0x80; }, /reserved flag/, 'rejects reserved flag bit 7');
  expectBad((rom, addr) => { core.writeU16LE(rom, addr + 8 + 9, 7999); }, /sample rate/, 'rejects rate 7999');
  expectBad((rom, addr) => { core.writeU16LE(rom, addr + 8 + 9, 0); }, /sample rate/, 'rejects rate 0');
  expectBad((rom, addr) => {
    core.writeU24LE(rom, addr + 8 + 6, 0);
    core.writeU24LE(rom, addr + 8 + 3, 0);
  }, /zero frames/, 'rejects zero frame count');
  expectBad((rom, addr) => { core.writeU24LE(rom, addr + 8 + 3, 3); }, /encoded byte count/,
    'rejects encoded byte count larger than ceil(frames/2)');
  expectBad((rom, addr) => { core.writeU24LE(rom, addr + 8 + 3, 1); }, /encoded byte count/,
    'rejects encoded byte count smaller than ceil(frames/2)');

  const atEnd = buildDirectoryRom([
    { dataAddr: 0xffffff, frameCount: 2, encodedBytes: 1, sampleRate: 16000 },
  ], { bank: 0, offset: 0 });
  ok(core.parseSampleDirectory(atEnd.rom, 0, 0).ok, 'accepts payload ending exactly at 16 MB');

  const pastEnd = buildDirectoryRom([
    { dataAddr: 0xffffff, frameCount: 4, encodedBytes: 2, sampleRate: 16000 },
  ], { bank: 0, offset: 0 });
  res = core.parseSampleDirectory(pastEnd.rom, 0, 0);
  ok(!res.ok && /16 MB/.test(res.error), 'rejects payload extending past 16 MB ROM end');

  const small = buildDirectoryRom([
    { dataAddr: 0x2000, frameCount: 2, encodedBytes: 1, sampleRate: 16000 },
  ], { bank: 0, offset: 0 });
  ok(core.parseSampleDirectory(small.rom.slice(0, 0x2001), 0, 0).ok,
    'accepts payload ending exactly at a shorter ROM image end');
  res = core.parseSampleDirectory(small.rom.slice(0, 0x2000), 0, 0);
  ok(!res.ok && /ROM image/.test(res.error), 'rejects payload outside a shorter ROM image');
}

function main() {
  testUmdGlobal();
  testLittleEndianHelpers();
  testImaReferenceVectors();
  testImaClampingAndEdges();
  normalizedSineSnr();
  testDirectoryLayoutAndRead();
  testDirectoryRejects();

  if (failures.length) {
    console.error(`sample core: ${failures.length} of ${checks} checks failed`);
    for (const failure of failures) console.error("  - " + failure);
    process.exitCode = 1;
    return;
  }
  console.log(`sample core: ${checks} checks passed`);
}

main();
