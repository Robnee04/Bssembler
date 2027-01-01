#!/usr/bin/env node
/*
 * make-sample-bank.mjs - build a BSMP v1 sample bank from PCM16 mono WAV files.
 *
 * Node ESM CLI using only Node built-ins, src/engine/sample-core.js (format + IMA ADPCM
 * codec), and romEditor/rom-core.js (BSROM 1 sparse image writer/parser).
 *
 * Usage:
 *   node tools/make-sample-bank.mjs --bank 3 --offset 64 --rate 16000 \
 *     --normalize-db -1 --out bank.bsrom --manifest bank.bsmp.json \
 *     --loop 1 lead.wav pad.wav blip.wav
 *
 * Inputs must be uncompressed PCM 16-bit mono RIFF WAV. The tool resamples
 * with a windowed-sinc filter (unless --rate keep), optionally peak-normalizes
 * each sample, encodes IMA ADPCM, packs the directory and 16-byte-aligned
 * payloads into the 16 MB sparse ROM image, writes the .bsrom + JSON manifest,
 * and prints the smptab(bank, offset) snippet to stdout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sampleCore = require('../src/engine/sample-core.js');
const romCore = require('../romEditor/rom-core.js');

export const DEFAULT_BANK = 0;
export const DEFAULT_OFFSET = 0;
export const DEFAULT_RATE = 16000;
export const SINC_RADIUS = 8;
const MIN_RATE = sampleCore.BSMP_MIN_SAMPLE_RATE;
const MAX_RATE = sampleCore.BSMP_MAX_SAMPLE_RATE;
const ROM_SIZE = sampleCore.ROM_SIZE;
const BANK_SIZE = sampleCore.ROM_BANK_SIZE;
const MAX_ENTRIES = sampleCore.BSMP_MAX_ENTRIES;

export const USAGE = `Usage: node tools/make-sample-bank.mjs [options] input.wav [input2.wav ...]

Build a BSMP v1 sample bank (.bsrom + manifest) from PCM 16-bit mono WAV files.

Options:
  --bank <0-255>          Directory bank (default: ${DEFAULT_BANK})
  --offset <bytes>        Directory offset inside the bank (default: ${DEFAULT_OFFSET})
  --rate <Hz|keep>        Target sample rate 8000-65535, or "keep" to preserve
                          each input's native rate (default: ${DEFAULT_RATE})
  --normalize-db <dBFS>   Peak-normalize each sample to this dBFS level (<= 0)
  --loop <ids|all>        Zero-based sample IDs to mark as whole-sample loops
                          (comma-separated, repeatable; e.g. --loop 1 or --loop 0,2)
  --out <file.bsrom>      Output BSROM 1 image (required)
  --manifest <file.json>  Output JSON manifest (required)
  -h, --help              Show this help

Inputs are encoded in command-line order starting at sample ID 0. Payloads are
packed after the directory, each start aligned to 16 bytes, and may cross 64 KB
bank boundaries. The ROM Editor and emulator import the generated .bsrom
without conversion.`;

function fail(message) {
  throw new Error(message);
}

function isInteger(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

function align16(value) {
  return Math.ceil(value / 16) * 16;
}

function fourCC(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

/* -------------------------------------------------------------------------- */
/* WAV reader                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Read an uncompressed PCM 16-bit mono RIFF WAV file.
 * Returns { sampleRate, channels, bitsPerSample, frameCount, samples }.
 * Throws a descriptive Error for compressed, float, stereo, or malformed input.
 */
export function readWavPcm16Mono(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 12) fail('WAV file is too short to contain a RIFF header');
  if (fourCC(bytes, 0) === 'RIFX') fail('Big-endian RIFX WAV is not supported; convert to PCM 16-bit mono WAV');
  if (fourCC(bytes, 0) !== 'RIFF') fail('Not a RIFF WAV file (missing RIFF header)');
  if (fourCC(bytes, 8) !== 'WAVE') fail('Not a WAVE file (missing WAVE form type)');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let fmt = null;
  let dataBytes = null;
  let dataOffset = -1;
  let position = 12;

  while (position + 8 <= bytes.length) {
    const id = fourCC(bytes, position);
    const size = view.getUint32(position + 4, true);
    const chunkStart = position + 8;
    const chunkEnd = chunkStart + size;
    if (chunkEnd > bytes.length) {
      fail(`WAV ${JSON.stringify(id)} chunk extends past the end of the file`);
    }
    if (id === 'fmt ') {
      if (size < 16) fail('WAV fmt chunk is too short (expected at least 16 bytes)');
      fmt = {
        audioFormat: view.getUint16(chunkStart, true),
        channels: view.getUint16(chunkStart + 2, true),
        sampleRate: view.getUint32(chunkStart + 4, true),
        byteRate: view.getUint32(chunkStart + 8, true),
        blockAlign: view.getUint16(chunkStart + 12, true),
        bitsPerSample: view.getUint16(chunkStart + 14, true),
      };
    } else if (id === 'data') {
      if (dataBytes !== null) fail('WAV contains more than one data chunk');
      dataBytes = bytes.subarray(chunkStart, chunkEnd);
      dataOffset = chunkStart;
    }
    // Chunks are word-aligned; skip the pad byte after an odd-sized chunk.
    position = chunkEnd + (size & 1);
  }

  if (!fmt) fail('WAV is missing an fmt chunk');
  if (fmt.audioFormat === 3) {
    fail('Unsupported WAV format tag 3 (IEEE float); only uncompressed PCM 16-bit mono is supported');
  }
  if (fmt.audioFormat !== 1) {
    fail(`Unsupported WAV format tag ${fmt.audioFormat}; only uncompressed PCM 16-bit mono is supported`);
  }
  if (fmt.channels !== 1) {
    fail(`Unsupported WAV channel count ${fmt.channels}; only mono is supported (downmixing is not done)`);
  }
  if (fmt.bitsPerSample !== 16) {
    fail(`Unsupported WAV bit depth ${fmt.bitsPerSample}; only 16-bit PCM is supported`);
  }
  if (fmt.blockAlign !== 2) {
    fail(`Unsupported WAV block alignment ${fmt.blockAlign}; expected 2 bytes per mono 16-bit frame`);
  }
  if (!isInteger(fmt.sampleRate) || fmt.sampleRate <= 0) {
    fail('WAV sample rate must be a positive integer');
  }
  if (dataBytes === null) fail('WAV is missing a data chunk');
  if (dataBytes.length === 0) fail('WAV data chunk contains no audio frames');
  if (dataBytes.length & 1) {
    fail('WAV data chunk has an odd byte length; expected complete 16-bit frames');
  }

  const frameCount = dataBytes.length / 2;
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
  }
  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bitsPerSample,
    frameCount,
    samples,
  };
}

export function readWavFile(filePath) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (error) {
    fail(`Cannot read WAV file "${filePath}": ${error.message}`);
  }
  const wav = readWavPcm16Mono(bytes);
  return { ...wav, name: path.basename(filePath) };
}

/* -------------------------------------------------------------------------- */
/* Resampling, normalization, encoding                                         */
/* -------------------------------------------------------------------------- */

function checkSampleArray(samples, label) {
  if (!samples || typeof samples.length !== 'number' || samples.length === 0) {
    fail(`${label} must contain at least one sample frame`);
  }
}

function checkRate(rate, label) {
  if (!isInteger(rate) || rate < MIN_RATE || rate > MAX_RATE) {
    fail(`${label} must be an integer in ${MIN_RATE}..${MAX_RATE} Hz (got ${rate})`);
  }
}

function blackmanWindow(x, support) {
  if (x <= -support || x >= support) return 0;
  const t = x / support;
  return 0.42 + 0.5 * Math.cos(Math.PI * t) + 0.08 * Math.cos(2 * Math.PI * t);
}

/**
 * Anti-aliased windowed-sinc resampler. Returns a new Float32Array whose length
 * is round(inputFrames * outputRate / inputRate), at least one frame.
 * Weights are normalized per output sample so DC/edges stay stable.
 */
export function resampleWindowedSinc(samples, inputRate, outputRate, options) {
  checkSampleArray(samples, 'resampleWindowedSinc input');
  if (!isInteger(inputRate) || inputRate <= 0) fail('Input sample rate must be a positive integer');
  if (!isInteger(outputRate) || outputRate <= 0) fail('Output sample rate must be a positive integer');
  if (inputRate === outputRate) return Float32Array.from(samples);

  const opts = options || {};
  const radius = opts.radius == null ? SINC_RADIUS : Number(opts.radius);
  if (!Number.isFinite(radius) || radius < 1) fail('SINC radius must be at least 1');

  const ratio = outputRate / inputRate;
  const outputLength = Math.max(1, Math.round(samples.length * ratio));
  const out = new Float32Array(outputLength);
  const cutoff = Math.min(1, ratio);
  const support = radius / cutoff;

  for (let j = 0; j < outputLength; j++) {
    const center = (j * inputRate) / outputRate;
    let start = Math.ceil(center - support);
    let end = Math.floor(center + support);
    if (start < 0) start = 0;
    if (end >= samples.length) end = samples.length - 1;
    let sum = 0;
    let weightSum = 0;
    for (let i = start; i <= end; i++) {
      const dx = center - i;
      const x = cutoff * dx;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const window = blackmanWindow(dx, support);
      const weight = cutoff * sinc * window;
      sum += samples[i] * weight;
      weightSum += weight;
    }
    out[j] = weightSum === 0 ? 0 : sum / weightSum;
  }
  return out;
}

export function peakOf(samples) {
  checkSampleArray(samples, 'peakOf input');
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = Math.abs(samples[i]);
    if (value > peak) peak = value;
  }
  return peak;
}

/**
 * Peak-normalize a copy of samples to targetDb dbfs (must be <= 0).
 * Returns { samples, sourcePeak, targetPeak, gain, applied }. Silence is left
 * silent with applied=false and gain=1.
 */
export function normalizePeakDbfs(samples, targetDb) {
  checkSampleArray(samples, 'normalizePeakDbfs input');
  if (typeof targetDb !== 'number' || !Number.isFinite(targetDb)) {
    fail('Normalization target must be a finite dBFS value');
  }
  if (targetDb > 0) fail('Normalization target must be <= 0 dBFS (positive values would clip)');
  const sourcePeak = peakOf(samples);
  if (sourcePeak === 0) {
    return {
      samples: Float32Array.from(samples),
      sourcePeak: 0,
      targetPeak: 0,
      gain: 1,
      applied: false,
    };
  }
  const targetPeak = Math.pow(10, targetDb / 20);
  const gain = targetPeak / sourcePeak;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] * gain;
  return { samples: out, sourcePeak, targetPeak, gain, applied: true };
}

/* -------------------------------------------------------------------------- */
/* Bank builder                                                                */
/* -------------------------------------------------------------------------- */

function normalizeOptions(options, sampleCount) {
  const opts = options || {};
  const bank = opts.bank == null ? DEFAULT_BANK : opts.bank;
  const offset = opts.offset == null ? DEFAULT_OFFSET : opts.offset;
  const rate = opts.rate == null ? DEFAULT_RATE : opts.rate;
  const normalizeDb = opts.normalizeDb == null ? null : opts.normalizeDb;
  const loopIds = opts.loopIds == null ? [] : opts.loopIds;

  if (!isInteger(bank) || bank < 0 || bank >= sampleCore.ROM_BANK_COUNT) {
    fail(`Bank must be an integer in 0..${sampleCore.ROM_BANK_COUNT - 1} (got ${bank})`);
  }
  if (!isInteger(offset) || offset < 0 || offset >= BANK_SIZE) {
    fail(`Offset must be an integer in 0..${BANK_SIZE - 1} (got ${offset})`);
  }
  if (rate !== 'keep') checkRate(rate, 'Target sample rate');
  if (normalizeDb !== null) {
    if (typeof normalizeDb !== 'number' || !Number.isFinite(normalizeDb)) {
      fail('Normalization target must be a finite dBFS value');
    }
    if (normalizeDb > 0) fail('Normalization target must be <= 0 dBFS (positive values would clip)');
  }
  if (!Array.isArray(loopIds)) fail('loopIds must be an array of zero-based sample IDs');
  const loopSet = new Set();
  for (const rawId of loopIds) {
    if (!isInteger(rawId) || rawId < 0 || rawId >= sampleCount) {
      fail(`Loop sample ID ${rawId} is outside 0..${sampleCount - 1}`);
    }
    loopSet.add(rawId);
  }
  return { bank, offset, rate, normalizeDb, loopSet };
}

function buildEntry(input, index, options) {
  if (!input || typeof input !== 'object') fail(`Sample ${index} must be an object`);
  const name = input.name == null ? `sample_${index}.wav` : String(input.name);
  const sourceSamples = input.samples;
  checkSampleArray(sourceSamples, `Sample ${index} ("${name}")`);
  const sourceRate = input.sampleRate;
  if (!isInteger(sourceRate) || sourceRate <= 0) {
    fail(`Sample ${index} ("${name}") has an invalid source sample rate`);
  }
  for (let i = 0; i < sourceSamples.length; i++) {
    if (!Number.isFinite(sourceSamples[i])) {
      fail(`Sample ${index} ("${name}") contains a non-finite sample value`);
    }
  }
  const rate = options.rate === 'keep' ? sourceRate : options.rate;
  checkRate(rate, `Sample ${index} ("${name}") sample rate`);

  let frames;
  if (sourceRate === rate) frames = Float32Array.from(sourceSamples);
  else frames = resampleWindowedSinc(sourceSamples, sourceRate, rate);

  let peak = peakOf(frames);
  if (options.normalizeDb !== null) {
    const normalized = normalizePeakDbfs(frames, options.normalizeDb);
    frames = normalized.samples;
    peak = peakOf(frames);
  }
  if (peak > 1 + 1e-6) {
    fail(
      `Sample ${index} ("${name}") exceeds full scale after resampling (peak ` +
        `${peak.toFixed(4)}); pass --normalize-db -1 to avoid clipping`
    );
  }

  const frameCount = frames.length;
  if (frameCount > 0xffffff) {
    fail(`Sample ${index} ("${name}") has ${frameCount} frames, exceeding the 24-bit frame count field`);
  }
  const encoded = sampleCore.encodeImaAdpcm(frames);
  if (encoded.length === 0 || encoded.length > 0xffffff) {
    fail(`Sample ${index} ("${name}") encodes to an invalid byte count ${encoded.length}`);
  }

  return {
    id: index,
    name,
    sourceRate,
    sourceFrames: sourceSamples.length,
    sampleRate: rate,
    frameCount,
    encodedBytes: encoded.length,
    codec: sampleCore.BSMP_CODEC_IMA_ADPCM,
    loop: options.loopSet.has(index),
    encoded,
  };
}

/**
 * Build a BSMP sample bank from in-memory samples.
 * samples: [{ name, sampleRate, samples: Float32Array|number[] }]
 * options: { bank, offset, rate (Hz|'keep'), normalizeDb (number|null), loopIds }
 * Returns { bank, offset, directoryAddr, snippet, entries, manifest, rom, romText }.
 */
export function buildSampleBank(samples, options) {
  if (!Array.isArray(samples) || samples.length === 0) {
    fail('At least one WAV input file is required');
  }
  if (samples.length > MAX_ENTRIES) {
    fail(`Sample bank supports at most ${MAX_ENTRIES} entries (got ${samples.length})`);
  }
  const opts = normalizeOptions(options, samples.length);
  const { bank, offset } = opts;
  const directoryAddr = bank * BANK_SIZE + offset;
  const tableBytes = sampleCore.BSMP_HEADER_SIZE + samples.length * sampleCore.BSMP_ENTRY_SIZE;
  if (offset + tableBytes > BANK_SIZE) {
    fail(
      `BSMP directory (${tableBytes} bytes) at bank ${bank} offset ${offset} ` +
        `crosses the ${BANK_SIZE}-byte bank boundary; lower --offset or use fewer samples`
    );
  }

  const entries = samples.map((input, index) => buildEntry(input, index, opts));

  let cursor = align16(directoryAddr + tableBytes);
  for (const entry of entries) {
    entry.dataAddr = align16(cursor);
    const end = entry.dataAddr + entry.encodedBytes;
    if (entry.dataAddr > 0xffffff || end > ROM_SIZE) {
      fail(
        `Payload for sample ${entry.id} ("${entry.name}") at ROM address ${entry.dataAddr} ` +
          `(${entry.encodedBytes} bytes) exceeds the 16 MB ROM`
      );
    }
    cursor = end;
  }

  const rom = new Uint8Array(ROM_SIZE);
  rom[directoryAddr] = 0x42; // B
  rom[directoryAddr + 1] = 0x53; // S
  rom[directoryAddr + 2] = 0x4d; // M
  rom[directoryAddr + 3] = 0x50; // P
  rom[directoryAddr + 4] = sampleCore.BSMP_VERSION;
  rom[directoryAddr + 5] = sampleCore.BSMP_HEADER_SIZE;
  sampleCore.writeU16LE(rom, directoryAddr + 6, entries.length);

  for (const entry of entries) {
    const flags = entry.loop ? sampleCore.BSMP_FLAG_LOOP : 0;
    entry.flags = flags;
    const record = directoryAddr + sampleCore.BSMP_HEADER_SIZE + entry.id * sampleCore.BSMP_ENTRY_SIZE;
    sampleCore.writeU24LE(rom, record, entry.dataAddr);
    sampleCore.writeU24LE(rom, record + 3, entry.encodedBytes);
    sampleCore.writeU24LE(rom, record + 6, entry.frameCount);
    sampleCore.writeU16LE(rom, record + 9, entry.sampleRate);
    rom[record + 11] = entry.codec;
    rom[record + 12] = flags;
    rom[record + 13] = 0;
    rom[record + 14] = 0;
    rom[record + 15] = 0;
    rom.set(entry.encoded, entry.dataAddr);
  }

  const parsed = sampleCore.parseSampleDirectory(rom, bank, offset);
  if (!parsed.ok) fail(`Generated BSMP directory failed validation: ${parsed.error}`);

  const snippet = `smptab(${bank}, ${offset})`;
  const manifestEntries = entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    sourceRate: entry.sourceRate,
    sourceFrames: entry.sourceFrames,
    sampleRate: entry.sampleRate,
    frameCount: entry.frameCount,
    encodedBytes: entry.encodedBytes,
    dataAddr: entry.dataAddr,
    codec: entry.codec,
    codecName: 'ima_adpcm',
    loop: entry.loop,
    flags: entry.flags,
  }));
  const manifest = {
    format: 'BSMP',
    version: sampleCore.BSMP_VERSION,
    bank,
    offset,
    directoryAddr,
    entryCount: entries.length,
    snippet,
    entries: manifestEntries,
  };
  const romText = romCore.exportBsrom(rom, {
    comment: `; Bssembler BSMP sample bank (bank ${bank} offset ${offset}, ${entries.length} samples)`,
  });
  return {
    bank,
    offset,
    directoryAddr,
    snippet,
    entries: manifestEntries,
    manifest,
    rom,
    romText,
  };
}

export function buildSampleBankFromFiles(files, options) {
  if (!Array.isArray(files) || files.length === 0) {
    fail('At least one WAV input file is required');
  }
  if (files.length > MAX_ENTRIES) {
    fail(`Sample bank supports at most ${MAX_ENTRIES} entries (got ${files.length})`);
  }
  const samples = files.map((file) => readWavFile(file));
  return buildSampleBank(samples, options);
}

export function writeSampleBank(result, outPath, manifestPath) {
  if (!outPath) fail('Missing --out <file.bsrom>');
  if (!manifestPath) fail('Missing --manifest <file.json>');
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.mkdirSync(path.dirname(path.resolve(manifestPath)), { recursive: true });
  fs.writeFileSync(outPath, result.romText, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(result.manifest, null, 2) + '\n', 'utf8');
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                         */
/* -------------------------------------------------------------------------- */

function parseStrictInteger(text, label) {
  const trimmed = String(text).trim();
  if (!/^(?:0[xX][0-9a-fA-F]+|\d+)$/.test(trimmed)) {
    fail(`${label} must be an integer (got ${JSON.stringify(text)})`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) fail(`${label} is outside the safe integer range`);
  return value;
}

function parseNumber(text, label) {
  const trimmed = String(text).trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    fail(`${label} must be a number (got ${JSON.stringify(text)})`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) fail(`${label} must be finite`);
  return value;
}

export function parseArgs(argv) {
  const opts = {
    bank: DEFAULT_BANK,
    offset: DEFAULT_OFFSET,
    rate: DEFAULT_RATE,
    normalizeDb: null,
    out: null,
    manifest: null,
    loopTokens: [],
    files: [],
    help: false,
  };
  let endOptions = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (endOptions) {
      opts.files.push(arg);
      continue;
    }
    if (arg === '--') {
      endOptions = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      opts.files.push(arg);
      continue;
    }

    let name = arg;
    let inlineValue = null;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      name = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    const takeValue = () => {
      if (inlineValue !== null) return inlineValue;
      if (i + 1 >= argv.length) fail(`Option ${name} requires a value`);
      i++;
      return argv[i];
    };

    if (name === '--bank') opts.bank = parseStrictInteger(takeValue(), '--bank');
    else if (name === '--offset') opts.offset = parseStrictInteger(takeValue(), '--offset');
    else if (name === '--rate') {
      const value = takeValue();
      if (String(value).toLowerCase() === 'keep') opts.rate = 'keep';
      else opts.rate = parseStrictInteger(value, '--rate');
    } else if (name === '--normalize-db') {
      opts.normalizeDb = parseNumber(takeValue(), '--normalize-db');
    } else if (name === '--out') {
      opts.out = takeValue();
    } else if (name === '--manifest') {
      opts.manifest = takeValue();
    } else if (name === '--loop') {
      opts.loopTokens.push(takeValue());
    } else {
      fail(`Unknown option ${name}\n\n${USAGE}`);
    }
  }

  if (opts.help) return opts;
  if (opts.files.length === 0) fail(`At least one WAV input file is required\n\n${USAGE}`);
  if (!opts.out) fail('Missing required option --out <file.bsrom>');
  if (!opts.manifest) fail('Missing required option --manifest <file.json>');

  const loopIds = [];
  let loopAll = false;
  for (const token of opts.loopTokens) {
    for (const part of String(token).split(',')) {
      const item = part.trim();
      if (!item) fail('Empty --loop sample ID');
      if (item.toLowerCase() === 'all') {
        loopAll = true;
        continue;
      }
      if (item.toLowerCase() === 'none') continue;
      const id = parseStrictInteger(item, '--loop sample ID');
      if (id < 0 || id >= opts.files.length) {
        fail(`Loop sample ID ${id} is outside 0..${opts.files.length - 1}`);
      }
      if (!loopIds.includes(id)) loopIds.push(id);
    }
  }
  if (loopAll) {
    for (let id = 0; id < opts.files.length; id++) {
      if (!loopIds.includes(id)) loopIds.push(id);
    }
  }

  // Validate numeric option ranges before reading any files.
  normalizeOptions(
    {
      bank: opts.bank,
      offset: opts.offset,
      rate: opts.rate,
      normalizeDb: opts.normalizeDb,
      loopIds,
    },
    opts.files.length
  );

  return {
    bank: opts.bank,
    offset: opts.offset,
    rate: opts.rate,
    normalizeDb: opts.normalizeDb,
    out: opts.out,
    manifest: opts.manifest,
    loopIds,
    files: opts.files,
    help: false,
  };
}

export function runCli(opts) {
  if (opts.help) return null;
  const result = buildSampleBankFromFiles(opts.files, {
    bank: opts.bank,
    offset: opts.offset,
    rate: opts.rate,
    normalizeDb: opts.normalizeDb,
    loopIds: opts.loopIds,
  });
  writeSampleBank(result, opts.out, opts.manifest);
  return result;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(USAGE + '\n');
    } else {
      const result = runCli(opts);
      process.stdout.write(result.snippet + '\n');
    }
  } catch (error) {
    process.stderr.write(`make-sample-bank: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  }
}
