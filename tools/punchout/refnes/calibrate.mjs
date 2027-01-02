#!/usr/bin/env node
/* Reference-harness calibration comparison (Punch-Out!! Stage 2).
 *
 * Compares a user-supplied trusted reference frame (256x240 PNG or JSON)
 * pixel-by-pixel against a harness-captured frame (PNG or a scenario
 * milestone under punchout-assets/reference/scenarios/<name>/).
 *
 * Reports mismatched pixel count, max channel delta, mismatch bounding box,
 * mismatch SHA-256 (sha256 of the deterministic diff RGBA image), and can
 * write the diff PNG. No trusted external emulator is installed in this
 * environment; external calibration is therefore still pending (see
 * MD/game/PUNCHOUT_SCENARIO_TRACES.md).
 *
 * Reference PNG support: 8-bit non-interlaced RGB (color type 2) or RGBA
 * (color type 6), all five scanline filters. Chunk/CRC validation and the
 * simple RGBA filter-0 fast path reuse tools/punchout/png.mjs parsePng /
 * decodePngRgba; the RGB / filtered fallback is implemented here with Node
 * built-ins only (node:zlib).
 *
 * Usage: node tools/punchout/refnes/calibrate.mjs --reference FILE
 *          (--candidate FILE | --scenario NAME --milestone LABEL)
 *          [--diff OUT.png] [--report OUT.json] [--json]
 * Run with --help for details.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parsePng, decodePngRgba, encodePngRgba } from '../png.mjs';
import { DEFAULT_SCENARIO_OUT_ROOT } from './scenario.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');

export const CALIBRATION_SCHEMA = 'punchout-calibration-report/1';
export const CALIBRATION_WIDTH = 256;
export const CALIBRATION_HEIGHT = 240;

const HELP = `Punch-Out!! reference calibration comparison (256x240)

Usage:
  node tools/punchout/refnes/calibrate.mjs --reference FILE \\
      (--candidate FILE | --scenario NAME --milestone LABEL) [options]

Required:
  --reference FILE       Trusted reference frame: 256x240 PNG (RGBA or RGB,
                         8-bit, non-interlaced, any scanline filter) or JSON
  --candidate FILE       Harness-captured frame (PNG or same JSON formats)
  --scenario NAME        Or: scenario name under the scenarios output root
  --milestone LABEL      Milestone label from that scenario's summary.json

Options:
  --scenarios-dir DIR    Scenario output root (default: punchout-assets/reference/scenarios)
  --diff PATH            Write a diff PNG (identical pixels black; mismatches show
                         |channel delta| as RGB on black, alpha 255)
  --report PATH          Write the JSON calibration report to PATH
  --json                 Print the JSON report instead of the text summary
  --help, -h             Show this help and exit

JSON reference formats (all 256x240):
  { "width": 256, "height": 240, "rgba": "<base64>" }
  { "width": 256, "height": 240, "rgb": "<base64 or byte array>" }
  { "width": 256, "height": 240, "pixels": [..], "format": "rgba"|"rgb" }
  { "png": "relative/or/absolute/frame.png" }   (also "pngFile"/"frameFile"/"file")

Report fields (schema ${CALIBRATION_SCHEMA}):
  mismatchedPixels, mismatchRatio, exactMatch, maxChannelDelta,
  maxDeltaPerChannel {r,g,b}, boundingBox {minX,minY,maxX,maxY,width,height}|null,
  mismatchSha256 (sha256 of the diff RGBA image buffer), diffPngSha256,
  totalPixels, width, height, reference/candidate metadata.

The comparison ignores PNG alpha (RGB channels only). Exit code is 0 when the
comparison completes (even if pixels differ); use the report fields to decide.
This tool does not download anything and uses no network.`;

function parseCli(argv) {
  const opts = {
    reference: null,
    candidate: null,
    scenario: null,
    milestone: null,
    scenariosDir: null,
    diff: null,
    report: null,
    json: false,
    help: false,
  };
  const args = [];
  for (const raw of argv) {
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      args.push(raw.slice(0, idx), raw.slice(idx + 1));
    } else {
      args.push(raw);
    }
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const needValue = () => {
      if (i + 1 >= args.length) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--reference':
        opts.reference = needValue();
        break;
      case '--candidate':
        opts.candidate = needValue();
        break;
      case '--scenario':
        opts.scenario = needValue();
        break;
      case '--milestone':
        opts.milestone = needValue();
        break;
      case '--scenarios-dir':
        opts.scenariosDir = needValue();
        break;
      case '--diff':
        opts.diff = needValue();
        break;
      case '--report':
        opts.report = needValue();
        break;
      case '--json':
        opts.json = true;
        break;
      default:
        throw new Error(`unknown option "${arg}"`);
    }
  }
  return opts;
}

/* ------------------------------------------------------------------------- */
/* Frame decoding                                                            */
/* ------------------------------------------------------------------------- */

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function expandRgbToRgba(rgb, width, height) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let p = 0, s = 0, d = 0; p < width * height; p++, s += 3, d += 4) {
    rgba[d] = rgb[s];
    rgba[d + 1] = rgb[s + 1];
    rgba[d + 2] = rgb[s + 2];
    rgba[d + 3] = 255;
  }
  return rgba;
}

/**
 * Decode a PNG reference frame (8-bit non-interlaced RGB or RGBA).
 * Returns {width, height, rgba, colorType, bitDepth, decoder}.
 */
export function decodeReferencePng(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    if (buffer instanceof Uint8Array) buffer = Buffer.from(buffer);
    else throw new TypeError('decodeReferencePng expects a Buffer or Uint8Array');
  }
  const parsed = parsePng(buffer);
  if (parsed.bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth ${parsed.bitDepth} (expected 8)`);
  }
  if (parsed.colorType !== 6 && parsed.colorType !== 2) {
    throw new Error(
      `Unsupported PNG color type ${parsed.colorType} (expected 6=RGBA or 2=RGB)`,
    );
  }
  if (parsed.compression !== 0 || parsed.filter !== 0) {
    throw new Error('Unsupported PNG compression/filter method');
  }
  if (parsed.interlace !== 0) {
    throw new Error('Unsupported interlaced PNG');
  }
  const { width, height, colorType } = parsed;

  // Fast path for the common RGBA8 / filter-0 capture PNGs emitted by png.mjs.
  if (colorType === 6) {
    try {
      const decoded = decodePngRgba(buffer);
      return {
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba,
        colorType,
        bitDepth: 8,
        decoder: 'decodePngRgba',
      };
    } catch (error) {
      // Fall through to the general unfilter implementation (e.g. non-zero
      // per-scanline filters are valid PNG; decodePngRgba only accepts 0).
      if (!/scanline filter/i.test(String(error.message))) throw error;
    }
  }

  const channels = colorType === 6 ? 4 : 3;
  const bpp = channels;
  const stride = width * channels;
  const raw = zlib.inflateSync(parsed.idat);
  const expected = height * (stride + 1);
  if (raw.length !== expected) {
    throw new Error(`Inflated PNG data length ${raw.length} != expected ${expected}`);
  }
  const recon = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const filter = raw[srcRow];
    if (filter > 4) throw new Error(`Unsupported PNG scanline filter ${filter} on row ${y}`);
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[srcRow + 1 + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[dstRow - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstRow - stride + x - bpp] : 0;
      let value;
      switch (filter) {
        case 0:
          value = rawByte;
          break;
        case 1:
          value = rawByte + a;
          break;
        case 2:
          value = rawByte + b;
          break;
        case 3:
          value = rawByte + ((a + b) >> 1);
          break;
        case 4:
          value = rawByte + paethPredictor(a, b, c);
          break;
        default:
          value = rawByte;
      }
      recon[dstRow + x] = value & 0xff;
    }
  }
  const rgba = channels === 4 ? recon : expandRgbToRgba(recon, width, height);
  return {
    width,
    height,
    rgba,
    colorType,
    bitDepth: 8,
    decoder: 'rfc2083-unfilter',
  };
}

function decodeByteField(value, expectedLength, label) {
  let bytes;
  if (typeof value === 'string') {
    bytes = Buffer.from(value.trim(), 'base64');
  } else if (Array.isArray(value)) {
    if (!value.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
      throw new Error(`${label}: byte array must contain integers 0..255`);
    }
    bytes = Buffer.from(value);
  } else {
    throw new Error(`${label}: expected base64 string or byte array`);
  }
  if (bytes.length !== expectedLength) {
    throw new Error(`${label}: got ${bytes.length} bytes, expected ${expectedLength}`);
  }
  return bytes;
}

function decodeFrameFromJsonObject(data, baseDir) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('reference JSON must be an object');
  }
  // A JSON manifest may simply point at a PNG file next to it.
  for (const key of ['png', 'pngFile', 'frameFile', 'file']) {
    if (typeof data[key] === 'string') {
      const pngPath = path.resolve(baseDir, data[key]);
      const ref = decodeReferencePng(fs.readFileSync(pngPath));
      return { ...ref, sourceFile: pngPath };
    }
  }
  const width = data.width;
  const height = data.height;
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new Error('reference JSON requires positive integer width and height');
  }
  let bytes = null;
  let channels = 0;
  let decoder = 'json-rgba';
  if (data.rgba !== undefined) {
    channels = 4;
    bytes = decodeByteField(data.rgba, width * height * 4, 'rgba');
  } else if (data.rgb !== undefined) {
    channels = 3;
    bytes = decodeByteField(data.rgb, width * height * 3, 'rgb');
    decoder = 'json-rgb';
  } else if (data.pixels !== undefined) {
    const format = String(data.format || 'rgba').toLowerCase();
    if (format !== 'rgba' && format !== 'rgb') {
      throw new Error(`reference JSON pixels format must be "rgba" or "rgb", got "${data.format}"`);
    }
    channels = format === 'rgba' ? 4 : 3;
    bytes = decodeByteField(data.pixels, width * height * channels, 'pixels');
    decoder = `json-${format}`;
  } else {
    throw new Error('reference JSON needs rgba, rgb, pixels, or a PNG file field');
  }
  const rgba = channels === 4 ? Buffer.from(bytes) : expandRgbToRgba(bytes, width, height);
  return { width, height, rgba, colorType: channels === 4 ? 6 : 2, bitDepth: 8, decoder };
}

/**
 * Decode a reference frame from a file: PNG (detected by signature) or JSON.
 */
export function loadReferenceFile(filePath) {
  const resolved = path.resolve(process.cwd(), filePath);
  const buffer = fs.readFileSync(resolved);
  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (isPng) {
    const decoded = decodeReferencePng(buffer);
    return {
      frame: decoded,
      meta: {
        kind: 'png',
        file: path.basename(resolved),
        decoder: decoded.decoder,
        colorType: decoded.colorType,
        bitDepth: decoded.bitDepth,
        bytes: buffer.length,
      },
    };
  }
  const ext = path.extname(resolved).toLowerCase();
  const textPrefix = buffer.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (ext === '.json' || textPrefix.startsWith('{') || textPrefix.startsWith('[')) {
    let data;
    try {
      data = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`invalid reference JSON: ${error.message}`);
    }
    const decoded = decodeFrameFromJsonObject(data, path.dirname(resolved));
    return {
      frame: decoded,
      meta: {
        kind: 'json',
        file: path.basename(resolved),
        decoder: decoded.decoder,
        colorType: decoded.colorType,
        bitDepth: decoded.bitDepth,
        bytes: buffer.length,
      },
    };
  }
  throw new Error(`reference file is neither a PNG nor JSON: ${filePath}`);
}

function normalizeFrame(frame, label) {
  if (!frame || typeof frame !== 'object') {
    throw new TypeError(`${label}: expected a frame object with width/height/rgba or rgb`);
  }
  const { width, height } = frame;
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new Error(`${label}: width/height must be positive integers`);
  }
  if (frame.rgba !== undefined) {
    const rgba = Buffer.isBuffer(frame.rgba)
      ? frame.rgba
      : Buffer.from(frame.rgba.buffer, frame.rgba.byteOffset, frame.rgba.byteLength);
    if (rgba.length !== width * height * 4) {
      throw new Error(`${label}: rgba length ${rgba.length} != width*height*4`);
    }
    return { width, height, rgba };
  }
  if (frame.rgb !== undefined) {
    const rgb = Buffer.isBuffer(frame.rgb)
      ? frame.rgb
      : Buffer.from(frame.rgb.buffer, frame.rgb.byteOffset, frame.rgb.byteLength);
    if (rgb.length !== width * height * 3) {
      throw new Error(`${label}: rgb length ${rgb.length} != width*height*3`);
    }
    return { width, height, rgba: expandRgbToRgba(rgb, width, height) };
  }
  throw new Error(`${label}: frame needs rgba or rgb bytes`);
}

function rgbHash(rgba, width, height) {
  const rgb = Buffer.alloc(width * height * 3);
  for (let p = 0, s = 0, d = 0; p < width * height; p++, s += 4, d += 3) {
    rgb[d] = rgba[s];
    rgb[d + 1] = rgba[s + 1];
    rgb[d + 2] = rgba[s + 2];
  }
  return crypto.createHash('sha256').update(rgb).digest('hex');
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Pixel-by-pixel comparison of two 256x240 frames ({width,height,rgba|rgb}).
 * Optionally writes the diff PNG when diffPath is supplied.
 */
export function compareFrames(referenceInput, candidateInput, options = {}) {
  const { diffPath = null, allowAnySize = false } = options;
  const reference = normalizeFrame(referenceInput, 'reference');
  const candidate = normalizeFrame(candidateInput, 'candidate');
  if (!allowAnySize) {
    if (
      reference.width !== CALIBRATION_WIDTH ||
      reference.height !== CALIBRATION_HEIGHT ||
      candidate.width !== CALIBRATION_WIDTH ||
      candidate.height !== CALIBRATION_HEIGHT
    ) {
      throw new Error(
        `calibration requires ${CALIBRATION_WIDTH}x${CALIBRATION_HEIGHT} frames; got reference ` +
        `${reference.width}x${reference.height}, candidate ${candidate.width}x${candidate.height}`,
      );
    }
  }
  if (reference.width !== candidate.width || reference.height !== candidate.height) {
    throw new Error(
      `frame dimensions differ: reference ${reference.width}x${reference.height}, candidate ` +
      `${candidate.width}x${candidate.height}`,
    );
  }
  const { width, height } = reference;
  const totalPixels = width * height;
  const refRgba = reference.rgba;
  const candRgba = candidate.rgba;
  const diffRgba = Buffer.alloc(totalPixels * 4);
  let mismatchedPixels = 0;
  let maxChannelDelta = 0;
  const maxDeltaPerChannel = { r: 0, g: 0, b: 0 };
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const s = p * 4;
      const dr = Math.abs(refRgba[s] - candRgba[s]);
      const dg = Math.abs(refRgba[s + 1] - candRgba[s + 1]);
      const db = Math.abs(refRgba[s + 2] - candRgba[s + 2]);
      if (dr || dg || db) {
        mismatchedPixels++;
        if (dr > maxChannelDelta) maxChannelDelta = dr;
        if (dg > maxChannelDelta) maxChannelDelta = dg;
        if (db > maxChannelDelta) maxChannelDelta = db;
        if (dr > maxDeltaPerChannel.r) maxDeltaPerChannel.r = dr;
        if (dg > maxDeltaPerChannel.g) maxDeltaPerChannel.g = dg;
        if (db > maxDeltaPerChannel.b) maxDeltaPerChannel.b = db;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        diffRgba[s] = dr;
        diffRgba[s + 1] = dg;
        diffRgba[s + 2] = db;
        diffRgba[s + 3] = 255;
      } else {
        // identical pixel: black in the diff image
        diffRgba[s + 3] = 255;
      }
    }
  }

  const boundingBox = mismatchedPixels
    ? { minX, minY, maxX, maxY, width: maxX - minX + 1, height: maxY - minY + 1 }
    : null;
  const diffPng = encodePngRgba(width, height, diffRgba);
  let diffFile = null;
  if (diffPath) {
    const resolved = path.resolve(process.cwd(), diffPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, diffPng);
    diffFile = path.basename(resolved);
  }

  return {
    schema: CALIBRATION_SCHEMA,
    provisional: true,
    calibrationStatus: mismatchedPixels === 0 ? 'exact-match' : 'mismatch',
    note:
      'Comparison against a supplied reference frame. Harness-v1 goldens remain provisional until ' +
      'a trusted external NES emulator/screenshot reference is supplied and checked.',
    width,
    height,
    totalPixels,
    exactMatch: mismatchedPixels === 0,
    mismatchedPixels,
    mismatchRatio: mismatchedPixels / totalPixels,
    maxChannelDelta,
    maxDeltaPerChannel,
    boundingBox,
    mismatchSha256: sha256Buffer(diffRgba),
    diffPngSha256: sha256Buffer(diffPng),
    diffFile,
    referenceRgbSha256: rgbHash(refRgba, width, height),
    candidateRgbSha256: rgbHash(candRgba, width, height),
  };
}

function loadCandidateFromScenario(scenarioName, milestoneLabel, scenariosDirOption) {
  const root = scenariosDirOption
    ? path.resolve(process.cwd(), scenariosDirOption)
    : DEFAULT_SCENARIO_OUT_ROOT;
  const scenarioDir = path.join(root, scenarioName);
  const summaryPath = path.join(scenarioDir, 'summary.json');
  if (!fs.existsSync(summaryPath)) {
    throw new Error(
      `scenario summary not found: ${summaryPath} (run tools/punchout/refnes/scenario.mjs --scenario ${scenarioName} first)`,
    );
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  const milestone = (summary.milestones || []).find((m) => m.label === milestoneLabel);
  if (!milestone) {
    throw new Error(`scenario ${scenarioName}: no milestone "${milestoneLabel}" in ${summaryPath}`);
  }
  const framePath = path.join(scenarioDir, milestone.file);
  const loaded = loadReferenceFile(framePath);
  return {
    ...loaded,
    meta: {
      ...loaded.meta,
      kind: 'harness-scenario',
      scenario: scenarioName,
      milestone: milestoneLabel,
      frame: milestone.frame,
      frameSha256: milestone.sha256,
      pngSha256: milestone.pngSha256,
      file: `punchout-assets/reference/scenarios/${scenarioName}/${milestone.file}`,
    },
  };
}

function printTextReport(report) {
  console.log('Punch-Out!! reference calibration comparison');
  console.log(`Reference: ${JSON.stringify(report.reference)}`);
  console.log(`Candidate: ${JSON.stringify(report.candidate)}`);
  console.log(`Size: ${report.width}x${report.height} (${report.totalPixels} pixels)`);
  console.log(`Exact match: ${report.exactMatch}`);
  console.log(`Mismatched pixels: ${report.mismatchedPixels} (ratio ${report.mismatchRatio})`);
  console.log(`Max channel delta: ${report.maxChannelDelta} (per channel R=${report.maxDeltaPerChannel.r} G=${report.maxDeltaPerChannel.g} B=${report.maxDeltaPerChannel.b})`);
  console.log(`Bounding box: ${report.boundingBox ? JSON.stringify(report.boundingBox) : 'null'}`);
  console.log(`Mismatch SHA-256: ${report.mismatchSha256}`);
  console.log(`Diff PNG SHA-256: ${report.diffPngSha256}${report.diffFile ? ` (written: ${report.diffFile})` : ''}`);
  console.log('Status: PROVISIONAL harness-v1; external calibration requires a trusted reference capture.');
}

function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`calibrate: ${error.message}`);
    console.error('Run with --help for usage.');
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  if (!opts.reference) throw new Error('--reference FILE is required');
  if (opts.candidate && (opts.scenario || opts.milestone)) {
    throw new Error('use either --candidate or --scenario/--milestone, not both');
  }
  if (!opts.candidate && !(opts.scenario && opts.milestone)) {
    throw new Error('provide --candidate FILE or both --scenario NAME and --milestone LABEL');
  }

  const reference = loadReferenceFile(opts.reference);
  let candidate;
  if (opts.candidate) {
    candidate = loadReferenceFile(opts.candidate);
  } else {
    candidate = loadCandidateFromScenario(opts.scenario, opts.milestone, opts.scenariosDir);
  }
  const report = compareFrames(reference.frame, candidate.frame, { diffPath: opts.diff });
  const fullReport = {
    ...report,
    reference: {
      ...reference.meta,
      rgbSha256: report.referenceRgbSha256,
    },
    candidate: {
      ...candidate.meta,
      rgbSha256: report.candidateRgbSha256,
    },
  };
  if (opts.report) {
    const resolved = path.resolve(process.cwd(), opts.report);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify(fullReport, null, 2) + '\n');
  }
  if (opts.json) console.log(JSON.stringify(fullReport, null, 2));
  else printTextReport(fullReport);
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  try {
    main();
  } catch (error) {
    console.error(`calibrate: ${error.message}`);
    process.exit(1);
  }
}

export default {
  CALIBRATION_SCHEMA,
  CALIBRATION_WIDTH,
  CALIBRATION_HEIGHT,
  decodeReferencePng,
  loadReferenceFile,
  compareFrames,
};
