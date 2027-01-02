#!/usr/bin/env node
/* Standalone tests for Punch-Out!! Stage 2 dynamic scenarios and calibration.
 *
 * Node built-ins only. Covers:
 *  - scenario input timeline parsing/application
 *  - library + CLI scenario runs, golden hashes/counts, determinism
 *  - PNG/state/final-state output structure
 *  - calibration compare (synthetic exact/mismatch, RGB/filtered PNG, JSON, CLI)
 *  - output path containment under punchout-assets/reference/scenarios/
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  SCENARIO_SCHEMA,
  GOLDEN_SET,
  GOLDENS,
  SCENARIOS,
  DEFAULT_SCENARIO_OUT_ROOT,
  normalizeInputMask,
  parseInputSpec,
  parseInputScript,
  timelineMaskAtFrame,
  applyInputsUpToFrame,
  timelineToSummary,
  runScenario,
  resolveScenarioOutDir,
  writeScenarioOutput,
  verifyScenarioResult,
} from '../tools/punchout/refnes/scenario.mjs';
import {
  CALIBRATION_SCHEMA,
  CALIBRATION_WIDTH,
  CALIBRATION_HEIGHT,
  decodeReferencePng,
  loadReferenceFile,
  compareFrames,
} from '../tools/punchout/refnes/calibrate.mjs';
import { encodePngRgba, decodePngRgba, crc32, PNG_SIGNATURE } from '../tools/punchout/png.mjs';
import { loadRom, DEFAULT_ROM_PATH } from '../tools/punchout/rom.mjs';
import { NES, countNonBlankPixels } from '../tools/punchout/refnes/nes.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SCENARIO_SCRIPT = path.join(REPO_ROOT, 'tools', 'punchout', 'refnes', 'scenario.mjs');
const CALIBRATE_SCRIPT = path.join(REPO_ROOT, 'tools', 'punchout', 'refnes', 'calibrate.mjs');

let passed = 0;
let failed = 0;
const failures = [];

function check(condition, label, detail = '') {
  if (condition) {
    passed++;
  } else {
    failed++;
    failures.push(detail ? `${label}: ${detail}` : label);
    console.log(`FAIL: ${label}${detail ? ` (${detail})` : ''}`);
  }
}

function equal(actual, expected, label) {
  check(
    actual === expected,
    label,
    actual === expected ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

function section(name, fn) {
  try {
    fn();
  } catch (error) {
    failed++;
    const msg = `${name}: unexpected error: ${error && error.stack ? error.stack : error}`;
    failures.push(msg);
    console.log(`FAIL: ${msg}`);
  }
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function runNode(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function listFilesRecursive(dir) {
  const out = [];
  const walk = (current, rel) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, relPath);
      else if (entry.isFile()) out.push(relPath);
      else throw new Error(`unexpected non-file entry: ${abs}`);
    }
  };
  walk(dir, '');
  return out;
}

function dirsEqualBytes(dirA, dirB) {
  const filesA = listFilesRecursive(dirA);
  const filesB = listFilesRecursive(dirB);
  if (filesA.join('\n') !== filesB.join('\n')) {
    return { equal: false, detail: 'file lists differ' };
  }
  for (const rel of filesA) {
    const a = fs.readFileSync(path.join(dirA, rel));
    const b = fs.readFileSync(path.join(dirB, rel));
    if (!a.equals(b)) return { equal: false, detail: `bytes differ for ${rel}` };
  }
  return { equal: true, files: filesA };
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/* ------------------------------------------------------------------ */
/* Synthetic PNG helpers                                             */
/* ------------------------------------------------------------------ */

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'latin1');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function encodePngRgbWithFilters(width, height, rgb, filtersByRow) {
  const stride = width * 3;
  const raw = Buffer.alloc(height * (stride + 1));
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };
  for (let y = 0; y < height; y++) {
    const filter = filtersByRow[y % filtersByRow.length];
    const srcRow = y * stride;
    const dstRow = y * (stride + 1);
    raw[dstRow] = filter;
    for (let x = 0; x < stride; x++) {
      const value = rgb[srcRow + x];
      const a = x >= 3 ? rgb[srcRow + x - 3] : 0;
      const b = y > 0 ? rgb[srcRow - stride + x] : 0;
      const c = x >= 3 && y > 0 ? rgb[srcRow - stride + x - 3] : 0;
      let encoded;
      switch (filter) {
        case 0: encoded = value; break;
        case 1: encoded = value - a; break;
        case 2: encoded = value - b; break;
        case 3: encoded = value - ((a + b) >> 1); break;
        case 4: encoded = value - paeth(a, b, c); break;
        default: throw new Error(`bad filter ${filter}`);
      }
      raw[dstRow + 1 + x] = encoded & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildSyntheticFrame(width = CALIBRATION_WIDTH, height = CALIBRATION_HEIGHT) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = (y * width + x) * 4;
      rgba[d] = (x * 3 + y * 5) & 0xff;
      rgba[d + 1] = (x * 7 + y * 11 + 17) & 0xff;
      rgba[d + 2] = (x * 13 + y * 2 + 91) & 0xff;
      rgba[d + 3] = 255;
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* Test run                                                          */
/* ------------------------------------------------------------------ */

const createdDirs = [];
function makeWorkDir(name) {
  const dir = path.join(DEFAULT_SCENARIO_OUT_ROOT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

function cleanup() {
  for (const dir of createdDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

try {
  // ------------------------------------------------------------------
  section('input timeline parsing/application', () => {
    equal(normalizeInputMask('start'), 0x08, 'mask start');
    equal(normalizeInputMask('a+start'), 0x09, 'mask a+start');
    equal(normalizeInputMask('none'), 0x00, 'mask none');
    equal(normalizeInputMask('mask=0x81'), 0x81, 'mask hex');
    equal(normalizeInputMask('mask=129'), 0x81, 'mask decimal');
    equal(normalizeInputMask({ start: true, a: true }), 0x09, 'mask object');
    equal(normalizeInputMask(['b', 'select']), 0x06, 'mask array');

    const fromJson = parseInputSpec([
      { frame: 100, buttons: { start: true } },
      { frame: 10, buttons: 'a+start' },
      { frame: 20, mask: 0x81 },
    ]);
    equal(fromJson.length, 3, 'json entries count');
    equal(fromJson[0].frame, 10, 'json sorted first frame');
    equal(fromJson[0].mask, 0x09, 'json sorted first mask');
    equal(fromJson[1].mask, 0x81, 'json second mask');
    equal(fromJson[2].frame, 100, 'json third frame');
    equal(fromJson[2].port, 0, 'json default port');

    const fromText = parseInputSpec(`
      # comment
      60 start
      75 start,a
      90 a+start
      120 none
      130 mask=0x81
    `);
    equal(fromText.length, 5, 'text entries count');
    equal(fromText[0].frame, 60, 'text first frame');
    equal(fromText[0].mask, 0x08, 'text first mask');
    equal(fromText[1].mask, 0x09, 'text second mask');
    equal(fromText[2].mask, 0x09, 'text third mask');
    equal(fromText[3].mask, 0x00, 'text release mask');
    equal(fromText[4].mask, 0x81, 'text hex mask');

    const fromKeyed = parseInputSpec({ 30: { b: true }, 10: 'start' });
    equal(fromKeyed.length, 2, 'keyed entries count');
    equal(fromKeyed[0].frame, 10, 'keyed sorted first');
    equal(fromKeyed[0].mask, 0x08, 'keyed first mask');
    equal(fromKeyed[1].mask, 0x02, 'keyed second mask');

    equal(timelineMaskAtFrame(fromJson, 9, 0), 0, 'mask before timeline');
    equal(timelineMaskAtFrame(fromJson, 10, 0), 0x09, 'mask at entry frame');
    equal(timelineMaskAtFrame(fromJson, 99, 0), 0x81, 'mask between entries');
    equal(timelineMaskAtFrame(fromJson, 100, 0), 0x08, 'mask after release');
    equal(timelineMaskAtFrame(fromJson, 100, 1), 0, 'port 1 unaffected');

    const fakeNes = {
      setButtonMask(mask, port) {
        this.calls.push({ mask, port });
      },
      calls: [],
    };
    let cursor = applyInputsUpToFrame(fakeNes, fromJson, 0, 9);
    equal(cursor, 0, 'apply before first entry');
    cursor = applyInputsUpToFrame(fakeNes, fromJson, cursor, 10);
    equal(cursor, 1, 'apply at first entry cursor');
    equal(fakeNes.calls.length, 1, 'apply call count');
    equal(fakeNes.calls[0].mask, 0x09, 'apply call mask');
    cursor = applyInputsUpToFrame(fakeNes, fromJson, cursor, 50);
    equal(cursor, 2, 'apply entries through frame 50');
    equal(fakeNes.calls[1].mask, 0x81, 'apply frame 20 mask');
    cursor = applyInputsUpToFrame(fakeNes, fromJson, cursor, 100);
    equal(cursor, 3, 'apply all entries cursor');
    equal(fakeNes.calls[2].mask, 0x08, 'apply last mask');

    const summaryTimeline = timelineToSummary(fromJson);
    equal(summaryTimeline.length, 3, 'timeline summary length');
    equal(summaryTimeline[0].hex, '0x09', 'timeline summary hex');
    equal(summaryTimeline[0].buttons.start, true, 'timeline summary buttons');

    let threw = false;
    try {
      parseInputSpec([{ frame: -1, buttons: 'a' }]);
    } catch {
      threw = true;
    }
    check(threw, 'negative input frame rejected');

    threw = false;
    try {
      parseInputScript(path.join(REPO_ROOT, 'does-not-exist-input.json'));
    } catch {
      threw = true;
    }
    check(threw, 'missing input script rejected');
  });

  // ------------------------------------------------------------------
  const rom = loadRom(DEFAULT_ROM_PATH);
  let bootLibraryResult;
  let bootStatesResult;
  section('scenario golden definitions', () => {
    equal(SCENARIO_SCHEMA, 'punchout-refnes-scenario/1', 'scenario schema');
    equal(GOLDEN_SET, 'harness-v1', 'golden set name');
    check(SCENARIOS.length >= 3, 'at least three scenarios defined');
    for (const name of ['boot_title', 'menu_flow', 'glass_joe']) {
      check(SCENARIOS.some((s) => s.name === name), `scenario ${name} present`);
    }
    for (const scenario of SCENARIOS) {
      const golden = GOLDENS[scenario.name];
      check(Boolean(golden), `golden exists for ${scenario.name}`);
      if (!golden) continue;
      equal(golden.framesRun, scenario.frames, `${scenario.name} golden framesRun`);
      check(/^[0-9a-f]{64}$/.test(golden.finalStateSha256), `${scenario.name} golden final state sha format`);
      equal(
        Object.keys(golden.milestones).length,
        scenario.milestones.length,
        `${scenario.name} golden milestone count`,
      );
      for (const milestone of scenario.milestones) {
        const gm = golden.milestones[milestone.label];
        check(Boolean(gm), `${scenario.name}/${milestone.label} golden present`);
        if (!gm) continue;
        equal(gm.frame, milestone.frame, `${scenario.name}/${milestone.label} golden frame`);
        check(/^[0-9a-f]{64}$/.test(gm.sha256), `${scenario.name}/${milestone.label} golden sha format`);
        check(Number.isInteger(gm.nonBlankPixels) && gm.nonBlankPixels >= 0, `${scenario.name}/${milestone.label} golden nonblank`);
      }
    }
  });

  section('boot_title library run and output structure', () => {
    bootLibraryResult = runScenario('boot_title', { rom });
    equal(bootLibraryResult.summary.schema, SCENARIO_SCHEMA, 'library summary schema');
    equal(bootLibraryResult.summary.provisional, true, 'library summary provisional');
    equal(bootLibraryResult.summary.goldenSet, GOLDEN_SET, 'library summary goldenSet');
    equal(bootLibraryResult.summary.calibration.status, 'pending', 'library summary calibration pending');
    equal(bootLibraryResult.summary.scenario.name, 'boot_title', 'library scenario name');
    equal(bootLibraryResult.summary.framesRun, 720, 'library framesRun');
    equal(bootLibraryResult.summary.milestones.length, 3, 'library milestone count');
    equal(bootLibraryResult.summary.rom.sha256, rom.sha256, 'library rom sha256');
    equal(bootLibraryResult.summary.rom.mapper, 9, 'library rom mapper');
    equal(bootLibraryResult.summary.rom.prgSha256, rom.prgSha256, 'library rom prgSha256');
    check(Array.isArray(bootLibraryResult.summary.inputTimeline), 'library inputTimeline array');
    equal(bootLibraryResult.summary.inputTimeline.length, 0, 'library boot input timeline empty');
    equal(bootLibraryResult.entries.length, 0, 'library entries empty');
    check(Array.isArray(bootLibraryResult.summary.stateSnapshots), 'library stateSnapshots array');

    const verification = verifyScenarioResult(bootLibraryResult);
    check(verification.ok, 'boot_title library verify ok', verification.errors.join('; '));
    check(verification.checks.length >= 10, 'boot_title library verify checks count');

    // Milestone structure/hashes/PNG decode.
    for (const milestone of bootLibraryResult.summary.milestones) {
      check(Number.isInteger(milestone.frame), `milestone ${milestone.label} frame integer`);
      check(/^[0-9a-f]{64}$/.test(milestone.sha256), `milestone ${milestone.label} sha format`);
      check(/^[0-9a-f]{64}$/.test(milestone.pngSha256), `milestone ${milestone.label} png sha format`);
      check(milestone.nonBlankPixels >= 0, `milestone ${milestone.label} nonblank nonnegative`);
      equal(milestone.file, `frame-${String(milestone.frame).padStart(4, '0')}.png`, `milestone ${milestone.label} file name`);
      check(Boolean(milestone.stateSummary && milestone.stateSummary.ram), `milestone ${milestone.label} state summary`);
      const rec = bootLibraryResult.frameRecords.get(milestone.frame);
      check(Boolean(rec), `milestone ${milestone.label} frame record`);
      if (!rec) continue;
      equal(rec.png.length, milestone.pngBytes, `milestone ${milestone.label} pngBytes`);
      equal(rec.pngSha256, milestone.pngSha256, `milestone ${milestone.label} pngSha256`);
      equal(sha256(rec.png), milestone.pngSha256, `milestone ${milestone.label} png bytes hash`);
      const decoded = decodePngRgba(rec.png);
      equal(decoded.width, 256, `milestone ${milestone.label} width`);
      equal(decoded.height, 240, `milestone ${milestone.label} height`);
      let alphaOk = true;
      for (let p = 0; p < 256 * 240; p++) {
        if (decoded.rgba[p * 4 + 3] !== 255) alphaOk = false;
      }
      check(alphaOk, `milestone ${milestone.label} alpha 255`);
      const rgb = Buffer.alloc(256 * 240 * 3);
      for (let p = 0; p < 256 * 240; p++) {
        rgb[p * 3] = decoded.rgba[p * 4];
        rgb[p * 3 + 1] = decoded.rgba[p * 4 + 1];
        rgb[p * 3 + 2] = decoded.rgba[p * 4 + 2];
      }
      equal(sha256(rgb), milestone.sha256, `milestone ${milestone.label} decoded rgb sha`);
      equal(countNonBlankPixels(rgb), milestone.nonBlankPixels, `milestone ${milestone.label} decoded nonblank`);
    }
    equal(bootLibraryResult.summary.milestones[0].nonBlankPixels, 0, 'boot_blank nonblank 0');
    check(bootLibraryResult.summary.milestones[1].nonBlankPixels > 40000, 'opening card nonblank > 40000');
    check(bootLibraryResult.summary.milestones[2].nonBlankPixels > 10000, 'title screen nonblank > 10000');

    const state = JSON.parse(bootLibraryResult.finalStateJson);
    equal(state.format, 'punchout-refnes-state', 'state format');
    equal(state.version, 1, 'state version');
    check(typeof state.ram === 'string' && Buffer.from(state.ram, 'base64').length === 2048, 'state ram 2048 bytes');
    check(Boolean(state.cpu && state.ppu && state.mapper && state.apuTrace), 'state sections present');
    equal(state.ppu.frame, 720, 'state ppu frame 720');
    const reloaded = new NES(rom, { traceApu: false });
    reloaded.setState(state);
    equal(reloaded.ppu.frame, 720, 'state reload ppu frame');
    equal(reloaded.getState().cpu.pc, state.cpu.pc, 'state reload cpu pc');
    equal(reloaded.getState().ppu.frame, 720, 'state reload getState ppu frame');
    equal(reloaded.captureFrame().width, 256, 'state reload capture width');
    equal(reloaded.captureFrame().height, 240, 'state reload capture height');
    equal(reloaded.captureFrame().sha256, sha256(reloaded.captureFrame().rgb), 'state reload capture sha self-consistent');
    equal(JSON.stringify(reloaded.getState()) + '\n', bootLibraryResult.finalStateJson, 'state reload roundtrip json');

    // State prompt: verify final-state sha matches summary.
    equal(sha256(Buffer.from(bootLibraryResult.finalStateJson, 'utf8')), bootLibraryResult.summary.finalState.sha256, 'final state sha matches summary');
    equal(Buffer.byteLength(bootLibraryResult.finalStateJson), bootLibraryResult.summary.finalState.bytes, 'final state bytes matches summary');

    // Write via library and inspect files.
    const libOut = makeWorkDir('selftest-library');
    const written = writeScenarioOutput(bootLibraryResult, libOut);
    check(isInside(DEFAULT_SCENARIO_OUT_ROOT, written.outDir), 'library output inside scenarios root');
    const files = listFilesRecursive(written.outDir);
    check(files.includes('summary.json'), 'library write summary.json');
    check(files.includes('final-state.json'), 'library write final-state.json');
    check(files.includes('frame-0005.png'), 'library write frame-0005.png');
    check(files.includes('frame-0208.png'), 'library write frame-0208.png');
    check(files.includes('frame-0642.png'), 'library write frame-0642.png');
    equal(files.length, 5, 'library write file count');
    const summaryBytes = fs.readFileSync(path.join(written.outDir, 'summary.json'));
    const summaryText = summaryBytes.toString('utf8');
    check(!summaryText.includes(REPO_ROOT), 'summary has no absolute repo path');
    const parsedSummary = JSON.parse(summaryText);
    equal(parsedSummary.schema, SCENARIO_SCHEMA, 'file summary schema');
    equal(parsedSummary.finalState.file, 'final-state.json', 'file summary finalState file');
    equal(
      sha256(fs.readFileSync(path.join(written.outDir, 'final-state.json'))),
      parsedSummary.finalState.sha256,
      'written final state sha matches summary',
    );
    for (const m of parsedSummary.milestones) {
      const png = fs.readFileSync(path.join(written.outDir, m.file));
      equal(sha256(png), m.pngSha256, `written ${m.file} png sha matches summary`);
    }
    // Optional milestone state snapshots via library captureStates.
    const statesResult = runScenario('boot_title', { rom, captureStates: true });
    bootStatesResult = statesResult;
    const statesOut = makeWorkDir('selftest-library-states');
    const statesWritten = writeScenarioOutput(statesResult, statesOut);
    const stateFiles = listFilesRecursive(statesWritten.outDir);
    check(stateFiles.includes('states/state-0005.json'), 'milestone state 0005 written');
    check(stateFiles.includes('states/state-0208.json'), 'milestone state 0208 written');
    check(stateFiles.includes('states/state-0642.json'), 'milestone state 0642 written');
    equal(statesResult.summary.stateSnapshots.length, 3, 'milestone stateSnapshots count');
    for (const m of statesResult.summary.milestones) {
      check(Boolean(m.stateFile), `milestone ${m.label} stateFile`);
      check(/^[0-9a-f]{64}$/.test(m.stateSha256), `milestone ${m.label} stateSha256 format`);
      const st = JSON.parse(fs.readFileSync(path.join(statesWritten.outDir, m.stateFile), 'utf8'));
      equal(st.format, 'punchout-refnes-state', `milestone ${m.label} state format`);
      equal(st.ppu.frame, m.frame, `milestone ${m.label} state ppu frame`);
    }
  });

  // ------------------------------------------------------------------
  const baseRoot = path.join(DEFAULT_SCENARIO_OUT_ROOT, 'selftest-root1');
  const baseRoot2 = path.join(DEFAULT_SCENARIO_OUT_ROOT, 'selftest-root2');
  mkdirClean: {
    fs.rmSync(baseRoot, { recursive: true, force: true });
    fs.rmSync(baseRoot2, { recursive: true, force: true });
    createdDirs.push(baseRoot, baseRoot2);
  }

  section('CLI list/help', () => {
    const help = runNode(SCENARIO_SCRIPT, ['--help']);
    equal(help.status, 0, 'scenario --help exit 0');
    check(help.stdout.includes('--scenario'), 'scenario help mentions --scenario');
    check(help.stdout.includes('--verify'), 'scenario help mentions --verify');
    check(help.stdout.includes('boot_title') && help.stdout.includes('menu_flow') && help.stdout.includes('glass_joe'), 'scenario help lists scenarios');
    const list = runNode(SCENARIO_SCRIPT, ['--list']);
    equal(list.status, 0, 'scenario --list exit 0');
    check(list.stdout.includes('boot_title: frames=720'), 'list boot_title line');
    check(list.stdout.includes('menu_flow: frames=1220'), 'list menu_flow line');
    check(list.stdout.includes('glass_joe: frames=3100'), 'list glass_joe line');
    check(list.stdout.includes('glass_joe_profile_card'), 'list milestone label');
    const bad = runNode(SCENARIO_SCRIPT, ['--scenario', 'no-such-scenario']);
    check(bad.status !== 0, 'unknown scenario exits nonzero');
    const badOpt = runNode(SCENARIO_SCRIPT, ['--bogus']);
    check(badOpt.status !== 0, 'unknown option exits nonzero');
  });

  section('CLI boot_title determinism and containment', () => {
    const args1 = ['--scenario', 'boot_title', '--out', baseRoot, '--states'];
    const r1 = runNode(SCENARIO_SCRIPT, args1);
    equal(r1.status, 0, 'CLI run1 exit 0', r1.stderr);
    check(r1.stdout.includes('boot_title'), 'CLI run1 mentions scenario');
    check(r1.stdout.includes('PROVISIONAL'), 'CLI run1 prints provisional notice');
    const r2 = runNode(SCENARIO_SCRIPT, args1);
    equal(r2.status, 0, 'CLI run2 exit 0', r2.stderr);
    equal(r1.stdout, r2.stdout, 'CLI stdout identical repeated runs');
    const dir1 = path.join(baseRoot, 'boot_title');
    const dir2 = path.join(baseRoot, 'boot_title');
    check(fs.existsSync(dir1), 'CLI output dir exists');
    check(isInside(DEFAULT_SCENARIO_OUT_ROOT, dir1), 'CLI output dir inside scenarios root');
    for (const rel of listFilesRecursive(dir1)) {
      check(isInside(DEFAULT_SCENARIO_OUT_ROOT, path.join(dir1, rel)), `file inside scenarios root: ${rel}`);
    }
    // Compare repeated run by copying first run to root2-equivalent? run1 and run2 wrote same path;
    // run a third in baseRoot2 and compare byte-for-byte.
    const r3 = runNode(SCENARIO_SCRIPT, ['--scenario', 'boot_title', '--out', baseRoot2, '--states']);
    equal(r3.status, 0, 'CLI run3 exit 0', r3.stderr);
    const cmp = dirsEqualBytes(path.join(baseRoot, 'boot_title'), path.join(baseRoot2, 'boot_title'));
    check(cmp.equal, 'CLI repeated outputs byte-identical', cmp.detail);
    if (cmp.equal) {
      check(cmp.files.includes('summary.json'), 'deterministic tree has summary.json');
      check(cmp.files.includes('final-state.json'), 'deterministic tree has final-state.json');
      check(cmp.files.includes('states/state-0642.json'), 'deterministic tree has milestone state');
    }

    // Library result must match CLI-produced summary bytes exactly.
    const cliSummary = fs.readFileSync(path.join(dir1, 'summary.json'));
    const libSummary = Buffer.from(JSON.stringify(bootStatesResult.summary, null, 2) + '\n');
    check(cliSummary.equals(libSummary), 'CLI summary matches library summary bytes');

    // Verify summary content and files.
    const sum = JSON.parse(cliSummary.toString('utf8'));
    equal(sum.schema, SCENARIO_SCHEMA, 'CLI summary schema');
    equal(sum.scenario.name, 'boot_title', 'CLI summary scenario name');
    equal(sum.framesRun, 720, 'CLI summary framesRun');
    equal(sum.goldenSet, GOLDEN_SET, 'CLI summary goldenSet');
    equal(sum.calibration.status, 'pending', 'CLI summary calibration pending');
    equal(sum.deterministic, true, 'CLI summary deterministic flag');
    equal(sum.frameWidth, 256, 'CLI summary frameWidth');
    equal(sum.frameHeight, 240, 'CLI summary frameHeight');
    check(Array.isArray(sum.buttonOrder) && sum.buttonOrder.length === 8, 'CLI summary buttonOrder');
    equal(sum.milestones.length, 3, 'CLI summary milestone count');
    equal(sum.inputTimeline.length, 0, 'CLI summary timeline length');

    // Path traversal attempts rejected.
    let threw = false;
    try { resolveScenarioOutDir(DEFAULT_SCENARIO_OUT_ROOT, '../escape'); } catch { threw = true; }
    check(threw, 'resolveScenarioOutDir rejects ../escape');
    threw = false;
    try { resolveScenarioOutDir(DEFAULT_SCENARIO_OUT_ROOT, 'a/b'); } catch { threw = true; }
    check(threw, 'resolveScenarioOutDir rejects nested name');
    check(isInside(DEFAULT_SCENARIO_OUT_ROOT, resolveScenarioOutDir(DEFAULT_SCENARIO_OUT_ROOT, 'safe-name')), 'resolveScenarioOutDir safe name inside root');
    check(
      DEFAULT_SCENARIO_OUT_ROOT === path.join(REPO_ROOT, 'punchout-assets', 'reference', 'scenarios'),
      'default scenario root path',
    );
  });

  section('CLI all-scenarios verification', () => {
    const allRoot = path.join(DEFAULT_SCENARIO_OUT_ROOT, 'selftest-all');
    fs.rmSync(allRoot, { recursive: true, force: true });
    createdDirs.push(allRoot);
    const res = runNode(SCENARIO_SCRIPT, ['--scenario', 'all', '--out', allRoot, '--verify']);
    equal(res.status, 0, 'CLI all --verify exit 0', res.stderr);
    check(res.stdout.includes('verify: OK'), 'CLI all --verify reports OK');
    for (const scenario of SCENARIOS) {
      const dir = path.join(allRoot, scenario.name);
      check(fs.existsSync(dir), `all output dir ${scenario.name}`);
      check(isInside(DEFAULT_SCENARIO_OUT_ROOT, dir), `all output ${scenario.name} inside scenarios root`);
      const summaryPath = path.join(dir, 'summary.json');
      check(fs.existsSync(summaryPath), `all ${scenario.name} summary exists`);
      if (!fs.existsSync(summaryPath)) continue;
      const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      equal(summary.scenario.name, scenario.name, `all ${scenario.name} summary name`);
      equal(summary.framesRun, scenario.frames, `all ${scenario.name} framesRun`);
      equal(summary.milestones.length, scenario.milestones.length, `all ${scenario.name} milestone count`);
      equal(summary.inputTimeline.length, scenario.inputs.length, `all ${scenario.name} input timeline length`);
      check(summary.milestones.every((m) => m.nonBlankPixels >= 0), `all ${scenario.name} nonblank counts`);
      check(
        summary.milestones.every((m) => fs.existsSync(path.join(dir, m.file))),
        `all ${scenario.name} milestone PNGs exist`,
      );
      check(fs.existsSync(path.join(dir, 'final-state.json')), `all ${scenario.name} final state exists`);
      const golden = GOLDENS[scenario.name];
      for (const m of summary.milestones) {
        const gm = golden.milestones[m.label];
        check(Boolean(gm), `all ${scenario.name}/${m.label} golden exists`);
        if (!gm) continue;
        equal(m.frame, gm.frame, `all ${scenario.name}/${m.label} frame equals golden`);
        equal(m.sha256, gm.sha256, `all ${scenario.name}/${m.label} sha equals golden`);
        equal(m.nonBlankPixels, gm.nonBlankPixels, `all ${scenario.name}/${m.label} nonblank equals golden`);
      }
      const st = JSON.parse(fs.readFileSync(path.join(dir, 'final-state.json'), 'utf8'));
      check(typeof st.ram === 'string' && Buffer.from(st.ram, 'base64').length === 2048, `all ${scenario.name} final state ram 2048`);
      equal(st.ppu.frame, scenario.frames, `all ${scenario.name} final state ppu frame`);
    }
  });

  section('input timeline application in scenario summary', () => {
    const glassOut = path.join(DEFAULT_SCENARIO_OUT_ROOT, 'selftest-all', 'glass_joe');
    const summaryPath = path.join(glassOut, 'summary.json');
    check(fs.existsSync(summaryPath), 'glass_joe summary available');
    if (!fs.existsSync(summaryPath)) return;
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    const timeline = summary.inputTimeline;
    equal(timeline.length, 6, 'glass_joe timeline entries');
    equal(timeline[0].frame, 700, 'timeline 0 frame');
    equal(timeline[0].mask, 0x08, 'timeline 0 mask start');
    equal(timeline[0].buttons.start, true, 'timeline 0 buttons start');
    equal(timeline[1].frame, 704, 'timeline 1 frame');
    equal(timeline[1].mask, 0, 'timeline 1 release mask');
    equal(timeline[2].frame, 1000, 'timeline 2 frame');
    equal(timeline[2].mask, 0x08, 'timeline 2 start');
    equal(timeline[3].frame, 1004, 'timeline 3 frame');
    equal(timeline[3].mask, 0, 'timeline 3 release');
    equal(timeline[4].frame, 2056, 'timeline 4 frame');
    equal(timeline[4].mask, 0x01, 'timeline 4 A mask');
    equal(timeline[4].buttons.a, true, 'timeline 4 buttons a');
    equal(timeline[5].frame, 2060, 'timeline 5 frame');
    equal(timeline[5].mask, 0, 'timeline 5 release');
    const entries = parseInputSpec(summary.inputTimeline);
    equal(timelineMaskAtFrame(entries, 699), 0, 'glass mask before 700');
    equal(timelineMaskAtFrame(entries, 700), 0x08, 'glass mask 700');
    equal(timelineMaskAtFrame(entries, 703), 0x08, 'glass mask 703');
    equal(timelineMaskAtFrame(entries, 704), 0, 'glass mask 704');
    equal(timelineMaskAtFrame(entries, 1999), 0, 'glass mask 1999');
    equal(timelineMaskAtFrame(entries, 2056), 0x01, 'glass mask 2056');
    equal(timelineMaskAtFrame(entries, 2059), 0x01, 'glass mask 2059');
    equal(timelineMaskAtFrame(entries, 2060), 0, 'glass mask 2060');
    equal(timelineMaskAtFrame(entries, 3099), 0, 'glass mask final');
  });

  // ------------------------------------------------------------------
  section('calibration synthetic compare', () => {
    const calibDir = makeWorkDir('selftest-calib');
    equal(CALIBRATION_WIDTH, 256, 'calibration width constant');
    equal(CALIBRATION_HEIGHT, 240, 'calibration height constant');

    const base = buildSyntheticFrame();
    const basePng = encodePngRgba(base.width, base.height, base.rgba);
    const basePath = path.join(calibDir, 'reference.png');
    fs.writeFileSync(basePath, basePng);
    const decoded = decodeReferencePng(basePng);
    equal(decoded.width, 256, 'decoded png width');
    equal(decoded.height, 240, 'decoded png height');
    check(decoded.rgba.equals(base.rgba), 'decoded RGBA equals original');
    equal(decoded.decoder, 'decodePngRgba', 'decoded RGBA uses decodePngRgba fast path');

    const exact = compareFrames(base, base);
    equal(exact.schema, CALIBRATION_SCHEMA, 'exact report schema');
    equal(exact.exactMatch, true, 'exact match true');
    equal(exact.mismatchedPixels, 0, 'exact mismatched 0');
    equal(exact.maxChannelDelta, 0, 'exact max delta 0');
    equal(exact.boundingBox, null, 'exact bbox null');
    equal(exact.mismatchRatio, 0, 'exact mismatch ratio 0');
    const blackRgba = Buffer.alloc(256 * 240 * 4);
    for (let p = 0; p < 256 * 240; p++) blackRgba[p * 4 + 3] = 255;
    equal(exact.mismatchSha256, sha256(blackRgba), 'exact mismatch sha is black diff sha');
    equal(exact.diffFile, null, 'exact no diff file');
    check(/^[0-9a-f]{64}$/.test(exact.diffPngSha256), 'exact diff png sha format');

    // Deliberate mismatch: 3x2 rectangle at (10..12, 20..21), known channel deltas.
    const mismatched = { width: 256, height: 240, rgba: Buffer.from(base.rgba) };
    const deltas = [
      { x: 10, y: 20, dr: 5, dg: 0, db: 0 },
      { x: 11, y: 20, dr: 0, dg: 37, db: 0 },
      { x: 12, y: 20, dr: 0, dg: 0, db: 12 },
      { x: 10, y: 21, dr: 3, dg: 4, db: 5 },
      { x: 11, y: 21, dr: 1, dg: 1, db: 1 },
      { x: 12, y: 21, dr: 0, dg: 20, db: 2 },
    ];
    for (const d of deltas) {
      const idx = (d.y * 256 + d.x) * 4;
      mismatched.rgba[idx] = (mismatched.rgba[idx] + d.dr) & 0xff;
      mismatched.rgba[idx + 1] = (mismatched.rgba[idx + 1] + d.dg) & 0xff;
      mismatched.rgba[idx + 2] = (mismatched.rgba[idx + 2] + d.db) & 0xff;
    }
    const diffPath = path.join(calibDir, 'diff.png');
    const mismatch = compareFrames(base, mismatched, { diffPath });
    equal(mismatch.exactMatch, false, 'mismatch exact false');
    equal(mismatch.mismatchedPixels, 6, 'mismatch pixel count');
    equal(mismatch.maxChannelDelta, 37, 'mismatch max channel delta');
    equal(mismatch.maxDeltaPerChannel.r, 5, 'mismatch max r delta');
    equal(mismatch.maxDeltaPerChannel.g, 37, 'mismatch max g delta');
    equal(mismatch.maxDeltaPerChannel.b, 12, 'mismatch max b delta');
    equal(JSON.stringify(mismatch.boundingBox), JSON.stringify({ minX: 10, minY: 20, maxX: 12, maxY: 21, width: 3, height: 2 }), 'mismatch bbox');
    check(mismatch.mismatchSha256 !== exact.mismatchSha256, 'mismatch sha differs from exact sha');
    equal(mismatch.mismatchSha256, sha256((() => {
      const d = Buffer.alloc(256 * 240 * 4);
      for (let p = 0; p < 256 * 240; p++) d[p * 4 + 3] = 255;
      for (const e of deltas) {
        const idx = (e.y * 256 + e.x) * 4;
        d[idx] = e.dr; d[idx + 1] = e.dg; d[idx + 2] = e.db;
      }
      return d;
    })()), 'mismatch sha matches expected diff image');
    equal(mismatch.diffFile, 'diff.png', 'mismatch diffFile basename');
    check(fs.existsSync(diffPath), 'diff PNG written');
    const diffDecoded = decodePngRgba(fs.readFileSync(diffPath));
    equal(sha256(fs.readFileSync(diffPath)), mismatch.diffPngSha256, 'diff png sha matches report');
    const blackPixelIdx = (0 * 256 + 0) * 4;
    check(diffDecoded.rgba[blackPixelIdx] === 0 && diffDecoded.rgba[blackPixelIdx + 1] === 0 && diffDecoded.rgba[blackPixelIdx + 2] === 0 && diffDecoded.rgba[blackPixelIdx + 3] === 255, 'diff identical pixel is black opaque');
    const mismatchPixelIdx = (20 * 256 + 11) * 4;
    equal(diffDecoded.rgba[mismatchPixelIdx + 1], 37, 'diff mismatch pixel shows channel delta');

    // Deterministic repeat.
    const mismatchAgain = compareFrames(base, mismatched);
    equal(mismatchAgain.mismatchSha256, mismatch.mismatchSha256, 'mismatch sha deterministic');
    equal(mismatchAgain.diffPngSha256, mismatch.diffPngSha256, 'diff png sha deterministic');

    // RGB PNG with all scanline filters (color type 2).
    const rgb = Buffer.alloc(256 * 240 * 3);
    for (let p = 0; p < 256 * 240; p++) {
      rgb[p * 3] = base.rgba[p * 4];
      rgb[p * 3 + 1] = base.rgba[p * 4 + 1];
      rgb[p * 3 + 2] = base.rgba[p * 4 + 2];
    }
    const rgbPng = encodePngRgbWithFilters(256, 240, rgb, [0, 1, 2, 3, 4]);
    const decodedRgb = decodeReferencePng(rgbPng);
    equal(decodedRgb.width, 256, 'RGB png decoded width');
    equal(decodedRgb.height, 240, 'RGB png decoded height');
    equal(decodedRgb.colorType, 2, 'RGB png colorType');
    check(decodedRgb.rgba.equals(base.rgba), 'RGB png unfilter equals RGBA frame');
    const rgbCompare = compareFrames(decodedRgb, base);
    equal(rgbCompare.mismatchedPixels, 0, 'RGB png compare exact');

    // JSON reference formats: rgba base64, rgb base64, and PNG manifest.
    const rgbaJsonPath = path.join(calibDir, 'reference-rgba.json');
    fs.writeFileSync(rgbaJsonPath, JSON.stringify({ width: 256, height: 240, rgba: base.rgba.toString('base64') }));
    const loadedJsonRgba = loadReferenceFile(rgbaJsonPath);
    equal(loadedJsonRgba.meta.kind, 'json', 'JSON rgba meta kind');
    check(loadedJsonRgba.frame.rgba.equals(base.rgba), 'JSON rgba pixels equal');
    equal(compareFrames(loadedJsonRgba.frame, base).mismatchedPixels, 0, 'JSON rgba compare exact');

    const rgbJsonPath = path.join(calibDir, 'reference-rgb.json');
    fs.writeFileSync(rgbJsonPath, JSON.stringify({ width: 256, height: 240, rgb: rgb.toString('base64') }));
    const loadedJsonRgb = loadReferenceFile(rgbJsonPath);
    equal(loadedJsonRgb.frame.decoder, 'json-rgb', 'JSON rgb decoder');
    check(loadedJsonRgb.frame.rgba.equals(base.rgba), 'JSON rgb pixels equal');

    const manifestPath = path.join(calibDir, 'reference-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ png: 'reference.png' }));
    const loadedManifest = loadReferenceFile(manifestPath);
    check(loadedManifest.frame.rgba.equals(base.rgba), 'JSON PNG manifest pixels equal');

    // Alpha is ignored; RGB channels only.
    const alphaChanged = { width: 256, height: 240, rgba: Buffer.from(base.rgba) };
    alphaChanged.rgba[3] = 7;
    equal(compareFrames(base, alphaChanged).mismatchedPixels, 0, 'alpha differences ignored');

    // Dimension guard.
    let threw = false;
    try {
      compareFrames({ width: 10, height: 10, rgba: Buffer.alloc(400) }, { width: 10, height: 10, rgba: Buffer.alloc(400) });
    } catch { threw = true; }
    check(threw, 'non-256x240 compare rejected');

    // Candidate PNG decode + scenario milestone comparison.
    const scenarioDir = path.join(DEFAULT_SCENARIO_OUT_ROOT, 'selftest-all', 'boot_title');
    const scenarioSummaryPath = path.join(scenarioDir, 'summary.json');
    check(fs.existsSync(scenarioSummaryPath), 'scenario summary for calibration exists');
    if (fs.existsSync(scenarioSummaryPath)) {
      const scenarioSummary = JSON.parse(fs.readFileSync(scenarioSummaryPath, 'utf8'));
      const milestone = scenarioSummary.milestones.find((m) => m.label === 'title_screen');
      check(Boolean(milestone), 'title_screen milestone for calibration');
    }

    // Real scenario milestone exact comparison using a copied PNG reference.
    if (fs.existsSync(scenarioSummaryPath)) {
      const scenarioSummary = JSON.parse(fs.readFileSync(scenarioSummaryPath, 'utf8'));
      const milestone = scenarioSummary.milestones.find((m) => m.label === 'title_screen');
      if (milestone) {
        const candidatePath = path.join(scenarioDir, milestone.file);
        const copyPath = path.join(calibDir, 'trusted-title.png');
        fs.copyFileSync(candidatePath, copyPath);
        const refLoaded = loadReferenceFile(copyPath);
        const candLoaded = loadReferenceFile(candidatePath);
        const selfCompare = compareFrames(refLoaded.frame, candLoaded.frame);
        equal(selfCompare.exactMatch, true, 'scenario milestone copy compares exact');
        equal(selfCompare.mismatchedPixels, 0, 'scenario milestone copy mismatched 0');
        equal(selfCompare.referenceRgbSha256, milestone.sha256, 'scenario milestone reference RGB sha equals golden');

        // Calibration CLI: reference PNG vs scenario milestone.
        const reportPath = path.join(calibDir, 'calib-scenario-report.json');
        const cliRes = runNode(CALIBRATE_SCRIPT, [
          '--reference', copyPath,
          '--scenario', 'boot_title',
          '--milestone', 'title_screen',
          '--scenarios-dir', path.join(DEFAULT_SCENARIO_OUT_ROOT, 'selftest-all'),
          '--diff', path.join(calibDir, 'calib-scenario-diff.png'),
          '--report', reportPath,
          '--json',
        ]);
        equal(cliRes.status, 0, 'calibrate CLI scenario exit 0', cliRes.stderr);
        const cliReport = JSON.parse(cliRes.stdout);
        equal(cliReport.schema, CALIBRATION_SCHEMA, 'calibrate CLI report schema');
        equal(cliReport.exactMatch, true, 'calibrate CLI scenario exact');
        equal(cliReport.mismatchedPixels, 0, 'calibrate CLI scenario mismatched 0');
        equal(cliReport.candidate.kind, 'harness-scenario', 'calibrate CLI candidate kind');
        equal(cliReport.candidate.scenario, 'boot_title', 'calibrate CLI candidate scenario');
        equal(cliReport.candidate.milestone, 'title_screen', 'calibrate CLI candidate milestone');
        equal(cliReport.candidate.frame, 642, 'calibrate CLI candidate frame');
        equal(cliReport.candidate.frameSha256, milestone.sha256, 'calibrate CLI candidate frame sha');
        check(fs.existsSync(reportPath), 'calibrate CLI report file written');
        const fileReport = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        equal(fileReport.mismatchSha256, cliReport.mismatchSha256, 'calibrate CLI report file matches stdout');
        check(fs.existsSync(path.join(calibDir, 'calib-scenario-diff.png')), 'calibrate CLI diff png written');
      }
    }

    // Calibration CLI: synthetic exact + deliberate mismatch + report.
    const cliRoot = makeWorkDir('selftest-calib-cli');
    const refPath = path.join(cliRoot, 'ref.png');
    const candPath = path.join(cliRoot, 'cand.png');
    const diffOut = path.join(cliRoot, 'out-diff.png');
    const reportOut = path.join(cliRoot, 'out-report.json');
    fs.writeFileSync(refPath, basePng);
    const mismatchedPng = encodePngRgba(256, 240, mismatched.rgba);
    fs.writeFileSync(candPath, mismatchedPng);
    const cliMismatch = runNode(CALIBRATE_SCRIPT, [
      '--reference', refPath,
      '--candidate', candPath,
      '--diff', diffOut,
      '--report', reportOut,
      '--json',
    ]);
    equal(cliMismatch.status, 0, 'calibrate CLI mismatch exit 0', cliMismatch.stderr);
    const cliMismatchReport = JSON.parse(cliMismatch.stdout);
    equal(cliMismatchReport.mismatchedPixels, 6, 'calibrate CLI mismatch pixel count');
    equal(cliMismatchReport.maxChannelDelta, 37, 'calibrate CLI mismatch max delta');
    equal(cliMismatchReport.boundingBox.width, 3, 'calibrate CLI mismatch bbox width');
    check(fs.existsSync(diffOut), 'calibrate CLI diff file written');
    check(fs.existsSync(reportOut), 'calibrate CLI report file written');
    equal(JSON.parse(fs.readFileSync(reportOut, 'utf8')).mismatchSha256, cliMismatchReport.mismatchSha256, 'calibrate CLI report sha matches');

    const cliExact = runNode(CALIBRATE_SCRIPT, [
      '--reference', refPath,
      '--candidate', refPath,
      '--json',
    ]);
    equal(cliExact.status, 0, 'calibrate CLI exact exit 0', cliExact.stderr);
    equal(JSON.parse(cliExact.stdout).exactMatch, true, 'calibrate CLI exact match true');

    const calibHelp = runNode(CALIBRATE_SCRIPT, ['--help']);
    equal(calibHelp.status, 0, 'calibrate --help exit 0');
    check(calibHelp.stdout.includes('--reference') && calibHelp.stdout.includes('--diff'), 'calibrate help options');

    const calibBad = runNode(CALIBRATE_SCRIPT, ['--reference', refPath]);
    check(calibBad.status !== 0, 'calibrate CLI missing candidate exits nonzero');
  });

  // ------------------------------------------------------------------
} catch (error) {
  failed++;
  failures.push(`unexpected top-level error: ${error && error.stack ? error.stack : error}`);
  console.log(`FAIL: unexpected top-level error: ${error && error.stack ? error.stack : error}`);
} finally {
  cleanup();
}

const summaryLine = `punchout-scenario: ${passed} checks passed, ${failed} failed`;
console.log(summaryLine);
if (failed > 0) {
  console.log(`Failures:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
