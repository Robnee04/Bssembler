#!/usr/bin/env node
/* Deterministic reference NES capture CLI (Punch-Out!! Stage 2 oracle).
 *
 * Boots the real ROM (or --rom path) in tools/punchout/refnes/nes.mjs, runs a
 * number of frames, optionally injects a controller input timeline, writes
 * provisional PNG frames + capture.json + optional state snapshots, and prints
 * a deterministic summary.
 *
 * Captures produced here are PROVISIONAL: they are not calibrated against a
 * trusted reference emulator/screenshot yet.
 *
 * Usage: node tools/punchout/refnes/capture.mjs [options]
 * Run with --help for the option list and input-script formats.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom, DEFAULT_ROM_PATH } from '../rom.mjs';
import {
  NES,
  SCREEN_WIDTH,
  SCREEN_HEIGHT,
  BUTTON_ORDER,
  buttonsToMask,
  maskToButtons,
  countNonBlankPixels,
} from './nes.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'punchout-assets', 'reference');

const HELP = `Punch-Out!! reference NES capture CLI (PROVISIONAL captures)

Usage:
  node tools/punchout/refnes/capture.mjs [options]

Options:
  --frames N          Number of complete frames to run (default: 120)
  --out DIR           Output directory (default: punchout-assets/reference)
  --rom PATH          iNES ROM path (default: Punch-Out!! Rev 1 source ROM)
  --input FILE        Controller input script (JSON or simple text; see below)
  --frames-list LIST  Comma-separated frame numbers to save as PNG
                      (frame 0 = initial blank state before stepping;
                      default: capture the last completed frame)
  --save-every N      Save a full deterministic state JSON every N frames
                      under OUT/states/state-<frame>.json
  --save-state        Save the final state JSON to OUT/capture-state.json
  --state-out PATH    Save the final state JSON to PATH (implies --save-state)
  --help, -h          Show this help and exit

Frame numbering:
  NES starts at PPU frame counter 0. After the first completed frame the
  counter is 1; frame-0001.png is that first completed frame and frame-00N.png
  is the state after N completed frames. perFrame in capture.json lists all
  completed frames 1..N.

Input script formats (--input):
  JSON:
    [ { "frame": 60, "buttons": { "start": true } },
      { "frame": 90, "buttons": { "start": false, "a": true } } ]
    Entries may use "mask": 129 instead of "buttons"; "buttons" accepts an
    object ({a:true,...}), an array of names, a string ("a+start"), or a mask.
    A top-level { "frames": [...] } or { "60": { "start": true } } mapping and
    an optional "port" (0 or 1, default 0) are also accepted. Each entry
    replaces the held button state for its port from that frame onward.
  Text:
    # comment
    60 start
    75 start,a
    90 a+start
    120 none          # releases all buttons
    130 mask=0x81
    Line format: <frame>[:] <button names separated by space/comma/+>.
    Unknown names are ignored. Frame 0 and frame 1 both apply before the
    first completed frame; later entries apply before the frame with that
    index is stepped (i.e. held while producing completed frame N).

Outputs:
  OUT/frame-<NNNN>.png    PNG (RGBA8, alpha 255) for each captured frame
  OUT/capture.json        ROM identity, per-frame hashes/nonblank counts,
                          APU event count, final PPU scanline/dot, etc.
  OUT/states/state-*.json full deterministic NES state snapshots (optional)
  OUT/capture-state.json  final deterministic NES state (optional)

All outputs are deterministic for the same ROM/options; captures are
provisional and not visually calibrated against a trusted emulator.`;

function parseInteger(text, name, { min = 0 } = {}) {
  if (!/^\d+$/.test(String(text))) {
    throw new Error(`${name} must be a non-negative integer, got "${text}"`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`${name} must be an integer >= ${min}, got "${text}"`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    frames: 120,
    out: DEFAULT_OUT_DIR,
    rom: null,
    input: null,
    framesList: null,
    saveEvery: null,
    saveState: false,
    stateOut: null,
    help: false,
  };
  const args = [];
  for (const raw of argv) {
    if (raw.startsWith('--') && raw.includes('=') && !raw.startsWith('--save-state=')) {
      const idx = raw.indexOf('=');
      args.push(raw.slice(0, idx), raw.slice(idx + 1));
    } else {
      args.push(raw);
    }
  }
  for (let i = 0; i < args.length; i++) {
    let arg = args[i];
    const needValue = () => {
      if (i + 1 >= args.length) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--frames':
        opts.frames = parseInteger(needValue(), '--frames', { min: 1 });
        break;
      case '--out':
        opts.out = needValue();
        break;
      case '--rom':
        opts.rom = needValue();
        break;
      case '--input':
        opts.input = needValue();
        break;
      case '--save-every':
        opts.saveEvery = parseInteger(needValue(), '--save-every', { min: 1 });
        break;
      case '--frames-list': {
        const value = needValue();
        const parts = value.split(/[\s,]+/).filter(Boolean);
        if (!parts.length) throw new Error('--frames-list requires at least one frame number');
        opts.framesList = parts.map((p) => parseInteger(p, '--frames-list frame'));
        break;
      }
      case '--save-state':
        opts.saveState = true;
        break;
      case '--state-out':
        opts.stateOut = needValue();
        opts.saveState = true;
        break;
      default:
        if (arg.startsWith('--save-state=')) {
          opts.stateOut = arg.slice('--save-state='.length);
          opts.saveState = true;
        } else {
          throw new Error(`unknown option "${arg}"`);
        }
    }
  }
  return opts;
}

function normalizeInputMask(spec) {
  if (spec === undefined || spec === null) return 0;
  if (typeof spec === 'number') return spec & 0xff;
  if (typeof spec === 'string') {
    const s = spec.trim();
    if (!s || /^(none|release|-)$/i.test(s)) return 0;
    const maskMatch = /^(?:mask=)?(0x[0-9a-f]+)$/i.exec(s);
    if (maskMatch) return parseInt(maskMatch[1], 16) & 0xff;
    const decMaskMatch = /^mask=(\d+)$/i.exec(s);
    if (decMaskMatch) return parseInt(decMaskMatch[1], 10) & 0xff;
    return buttonsToMask(s);
  }
  return buttonsToMask(spec);
}

function parseInputScript(filePath) {
  const resolved = path.resolve(process.cwd(), filePath);
  const text = fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '');
  const ext = path.extname(resolved).toLowerCase();
  let rawEntries = [];

  const looksJson = ext === '.json' || /^\s*[\[{]/.test(text);
  let jsonParsed = false;
  if (looksJson) {
    let data;
    try {
      data = JSON.parse(text);
      jsonParsed = true;
    } catch (error) {
      if (ext === '.json' || /^\s*[\[{]/.test(text)) {
        throw new Error(`invalid JSON input script: ${error.message}`);
      }
    }
    if (jsonParsed) {
      if (Array.isArray(data)) rawEntries = data;
      else if (data && Array.isArray(data.frames)) rawEntries = data.frames;
      else if (data && Array.isArray(data.entries)) rawEntries = data.entries;
      else if (data && typeof data === 'object') {
        rawEntries = Object.keys(data)
          .filter((key) => /^\d+$/.test(key))
          .map((key) => ({ frame: Number(key), buttons: data[key] }));
      } else {
        throw new Error('JSON input script must be an array or object');
      }
    }
  }
  if (!jsonParsed) {
    rawEntries = [];
    const lines = text.split(/\r?\n/);
    for (let lineNo = 0; lineNo < lines.length; lineNo++) {
      let line = lines[lineNo];
      const commentIdx = line.indexOf('#');
      if (commentIdx >= 0) line = line.slice(0, commentIdx);
      line = line.trim();
      if (!line) continue;
      const tokens = line.split(/\s+/);
      let frameToken = tokens.shift();
      if (frameToken.endsWith(':')) frameToken = frameToken.slice(0, -1);
      if (!/^\d+$/.test(frameToken)) {
        throw new Error(`input script line ${lineNo + 1}: bad frame "${frameToken}"`);
      }
      rawEntries.push({ frame: Number(frameToken), buttons: tokens.join(' ') });
    }
  }

  const entries = [];
  rawEntries.forEach((entry, order) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`input entry ${order}: expected an object`);
    }
    const frameRaw = entry.frame !== undefined ? entry.frame : entry.at;
    if (!Number.isInteger(frameRaw) || frameRaw < 0) {
      throw new Error(`input entry ${order}: frame must be a non-negative integer`);
    }
    const port = entry.port === 1 ? 1 : 0;
    let mask;
    if (entry.mask !== undefined) mask = normalizeInputMask(entry.mask);
    else if (entry.buttons !== undefined) mask = normalizeInputMask(entry.buttons);
    else if (entry.pressed !== undefined) mask = normalizeInputMask(entry.pressed);
    else if (entry.state !== undefined) mask = normalizeInputMask(entry.state);
    else mask = 0;
    entries.push({ frame: frameRaw, port, mask, order });
  });
  entries.sort((a, b) => (a.frame - b.frame) || (a.order - b.order));
  return { filePath: resolved, entries };
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n');
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`capture: ${error.message}`);
    console.error('Run with --help for usage.');
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }

  const outDir = path.isAbsolute(opts.out)
    ? opts.out
    : (opts.out === DEFAULT_OUT_DIR ? DEFAULT_OUT_DIR : path.resolve(process.cwd(), opts.out));
  fs.mkdirSync(outDir, { recursive: true });

  let input = null;
  if (opts.input) {
    input = parseInputScript(opts.input);
  }

  const rom = opts.rom ? loadRom(opts.rom) : loadRom(DEFAULT_ROM_PATH);
  const nes = new NES(rom, { traceApu: true });

  const captureFrames = opts.framesList
    ? Array.from(new Set(opts.framesList)).sort((a, b) => a - b)
    : [opts.frames];
  for (const frame of captureFrames) {
    if (frame < 0 || frame > opts.frames) {
      throw new Error(`--frames-list frame ${frame} is outside 0..${opts.frames}`);
    }
  }
  const captureSet = new Set(captureFrames);

  const capturedFrames = [];
  const stateFiles = [];

  const writeCapture = (frameNumber) => {
    const cap = nes.captureFrame();
    const fileName = `frame-${String(frameNumber).padStart(4, '0')}.png`;
    fs.writeFileSync(path.join(outDir, fileName), cap.png);
    capturedFrames.push({
      frame: frameNumber,
      file: fileName,
      sha256: cap.sha256,
      nonBlankPixels: countNonBlankPixels(cap.rgb),
      pngBytes: cap.png.length,
      pngSha256: sha256Buffer(cap.png),
    });
  };

  if (captureSet.has(0)) writeCapture(0);

  const perFrame = [];
  let inputIndex = 0;
  const entries = input ? input.entries : [];
  const applyInputsUpTo = (frame) => {
    while (inputIndex < entries.length && entries[inputIndex].frame <= frame) {
      const entry = entries[inputIndex++];
      nes.setButtonMask(entry.mask, entry.port);
    }
  };

  for (let frame = 1; frame <= opts.frames; frame++) {
    applyInputsUpTo(frame);
    nes.stepFrame();
    const rgb = nes.ppu.getFrameRgb();
    const frameHash = sha256Buffer(rgb);
    perFrame.push({
      frame,
      sha256: frameHash,
      nonBlankPixels: countNonBlankPixels(rgb),
    });
    if (opts.saveEvery && frame % opts.saveEvery === 0) {
      const statesDir = path.join(outDir, 'states');
      fs.mkdirSync(statesDir, { recursive: true });
      const rel = `states/state-${String(frame).padStart(4, '0')}.json`;
      fs.writeFileSync(path.join(outDir, rel), JSON.stringify(nes.getState()) + '\n');
      stateFiles.push(rel);
    }
    if (captureSet.has(frame)) writeCapture(frame);
  }

  let finalStateFile = null;
  if (opts.saveState) {
    if (opts.stateOut) {
      const target = path.isAbsolute(opts.stateOut)
        ? opts.stateOut
        : path.resolve(process.cwd(), opts.stateOut);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(nes.getState()) + '\n');
      finalStateFile = target;
    } else {
      const rel = 'capture-state.json';
      fs.writeFileSync(path.join(outDir, rel), JSON.stringify(nes.getState()) + '\n');
      finalStateFile = rel;
    }
  }

  const apuSnapshot = nes.snapshotApuEvents();
  const finalCtrlMask = nes.getButtonMask(0);
  const romInfo = {
    path: rom.path || null,
    format: rom.header ? rom.header.format : null,
    mapper: rom.header ? rom.header.mapper : null,
    headerMirroring: rom.header ? rom.header.mirroring : null,
    fileSize: rom.bytes ? rom.bytes.length : null,
    prgSize: rom.prg.length,
    chrSize: rom.chr.length,
    prgBanks: rom.prg.length / 8192,
    chrBanks: rom.chr.length / 4096,
    sha1: rom.sha1 || null,
    md5: rom.md5 || null,
    sha256: rom.sha256 || null,
    prgSha256: rom.prgSha256 || null,
    chrSha256: rom.chrSha256 || null,
    vectors: rom.info ? rom.info.vectors : null,
  };

  const report = {
    schema: 'punchout-refnes-capture/1',
    provisional: true,
    calibration: 'provisional; not visually calibrated against a trusted reference emulator',
    generator: 'tools/punchout/refnes/capture.mjs',
    runtime: 'tools/punchout/refnes/nes.mjs (v1)',
    rom: romInfo,
    options: {
      frames: opts.frames,
      captureFrames,
      saveEvery: opts.saveEvery || null,
      inputFile: input ? path.basename(input.filePath) : null,
      inputEntryCount: input ? input.entries.length : 0,
    },
    framesRun: opts.frames,
    capturedFrames,
    perFrame,
    apu: {
      eventCount: apuSnapshot.eventCount,
      dropped: apuSnapshot.dropped,
      nextSequence: apuSnapshot.nextSequence,
      maxEvents: apuSnapshot.maxEvents,
      traceFrame: apuSnapshot.frame,
    },
    controller: {
      port0: {
        mask: finalCtrlMask,
        hex: `0x${finalCtrlMask.toString(16).toUpperCase().padStart(2, '0')}`,
        buttons: maskToButtons(finalCtrlMask),
        state: nes.controllers[0].getState(),
      },
      port1: {
        mask: nes.getButtonMask(1),
        state: nes.controllers[1].getState(),
      },
    },
    final: {
      frame: nes.ppu.frame,
      scanline: nes.ppu.scanline,
      dot: nes.ppu.dot,
      cpuPC: nes.cpu.pc,
      cpuCycle: nes.cpu.cycles,
      cpuInstructions: nes.instructions,
      ppuCtrl: nes.ppu.ctrl,
      ppuMask: nes.ppu.mask,
      ppuStatus: nes.ppu.status,
      mapper: nes.mapper.getDebugState(),
    },
    stateFiles,
    finalStateFile,
    frameWidth: SCREEN_WIDTH,
    frameHeight: SCREEN_HEIGHT,
    buttonOrder: Array.from(BUTTON_ORDER),
  };

  writeJson(path.join(outDir, 'capture.json'), report);

  console.log('Punch-Out!! reference capture (PROVISIONAL - not calibrated against a trusted emulator)');
  console.log(`ROM: ${romInfo.sha256} (mapper ${romInfo.mapper}, PRG ${romInfo.prgSize} B, CHR ${romInfo.chrSize} B)`);
  console.log(`Ran ${opts.frames} frames; final PPU frame=${nes.ppu.frame} scanline=${nes.ppu.scanline} dot=${nes.ppu.dot}`);
  console.log(`Captured PNG frames (${capturedFrames.length}):`);
  for (const cap of capturedFrames) {
    console.log(`  ${cap.file}: frame=${cap.frame} sha256=${cap.sha256} nonBlankPixels=${cap.nonBlankPixels} pngBytes=${cap.pngBytes}`);
  }
  const last = perFrame.length ? perFrame[perFrame.length - 1] : null;
  if (last) {
    console.log(`Last frame #${last.frame}: sha256=${last.sha256} nonBlankPixels=${last.nonBlankPixels}`);
  }
  const firstNonBlank = perFrame.find((f) => f.nonBlankPixels > 0);
  const firstPostBootNonBlank = perFrame.find((f) => f.frame > 5 && f.nonBlankPixels > 0);
  if (firstNonBlank) {
    console.log(`First nonblank completed frame: #${firstNonBlank.frame} (sha256=${firstNonBlank.sha256}, nonBlankPixels=${firstNonBlank.nonBlankPixels})`);
    if (firstNonBlank.frame <= 5 && firstPostBootNonBlank) {
      console.log(`First nonblank after frame 5: #${firstPostBootNonBlank.frame} (sha256=${firstPostBootNonBlank.sha256}, nonBlankPixels=${firstPostBootNonBlank.nonBlankPixels})`);
    }
  } else {
    console.log('No nonblank completed frames in this run (screen remained all-black).');
  }
  console.log(`APU trace events: ${apuSnapshot.eventCount} (dropped ${apuSnapshot.dropped})`);
  console.log(`Final controller port 0 mask: 0x${finalCtrlMask.toString(16).toUpperCase().padStart(2, '0')} ${JSON.stringify(maskToButtons(finalCtrlMask))}`);
  if (stateFiles.length) console.log(`State snapshots: ${stateFiles.length} file(s) under ${path.join(outDir, 'states')}`);
  if (finalStateFile) console.log(`Final state: ${finalStateFile}`);
  console.log(`Wrote ${path.join(outDir, 'capture.json')}`);
}

try {
  main();
} catch (error) {
  console.error(`capture: ${error.message}`);
  process.exit(1);
}
