#!/usr/bin/env node
/* Standalone tests for Punch-Out!! gameplay trace/catalog capture.
 *
 * Node built-ins only. Covers:
 *  - deterministic replay/trace/catalog on bounded Glass Joe windows
 *  - locked harness-v1 milestone hashes at 2034/2066/2100/3004/3020/3048/3069/3096
 *  - per-frame trace fields and change-flag consistency
 *  - catalog metrics (phases, events, OAM/ATLAS/palette/CHR/scroll/HUD)
 *  - CLI capture, --analyze, --summary-only, --help and error behavior
 *  - output containment under punchout-assets/analysis/gameplay/
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  GAMEPLAY_CAPTURE_SCHEMA,
  GAMEPLAY_TRACE_SCHEMA,
  GAMEPLAY_CATALOG_SCHEMA,
  DEFAULT_OUT_ROOT,
  KEY_RAM_FIELDS,
  parseFrameList,
  parseCliArgs,
  resolveOutDir,
  assertOutputContained,
  captureGameplay,
  analyzeCapture,
  writeGameplayOutputs,
} from '../tools/punchout/gameplay-capture.mjs';
import { GOLDENS } from '../tools/punchout/refnes/scenario.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const TOOL = path.join(REPO_ROOT, 'tools', 'punchout', 'gameplay-capture.mjs');
const OUT_ROOT = path.resolve(DEFAULT_OUT_ROOT);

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
    failures.push(`${name}: ${error.message}`);
    console.log(`FAIL: ${name}: ${error.stack || error.message}`);
  }
}

function runNode(args) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const TEST_ROOT = path.join(OUT_ROOT, `test-gameplay-capture-${process.pid}`);
const CLI_DIR = path.join(TEST_ROOT, 'cli');
const SUMMARY_DIR = path.join(TEST_ROOT, 'summary');

let fullRun = null; // 2034..3096
let repeatA = null; // 2034..2100
let repeatB = null;

try {
  /* --------------------------------------------------------------------- */
  /* 1. Library capture + all locked milestones through 3096               */
  /* --------------------------------------------------------------------- */
  section('library full milestone window 2034..3096', () => {
    fullRun = captureGameplay({ scenario: 'glass_joe', start: 2034, end: 3096 });
    fullRun.analysis = analyzeCapture(fullRun.rawCapture);

    equal(fullRun.rawCapture.schema, GAMEPLAY_CAPTURE_SCHEMA, 'capture schema');
    equal(fullRun.analysis.trace.schema, GAMEPLAY_TRACE_SCHEMA, 'trace schema');
    equal(fullRun.analysis.catalog.schema, GAMEPLAY_CATALOG_SCHEMA, 'catalog schema');
    equal(fullRun.rawFrames.length, 3096 - 2034 + 1, 'full window frame count');

    const trace = fullRun.analysis.trace;
    const catalog = fullRun.analysis.catalog;
    equal(trace.frames.length, fullRun.rawFrames.length, 'trace frame count matches raw');
    equal(trace.frames[0].frame, 2034, 'trace starts at 2034');
    equal(trace.frames[trace.frames.length - 1].frame, 3096, 'trace ends at 3096');

    const golden = GOLDENS.glass_joe.milestones;
    const checks = [
      [2034, 'round_start'],
      [2066, 'player_control_punch'],
      [2100, 'glass_joe_idle_stance'],
      [3004, 'glass_joe_first_attack_start'],
      [3020, 'glass_joe_first_punch_windup'],
      [3048, 'glass_joe_first_punch_contact'],
      [3069, 'little_mac_hit_reaction'],
      [3096, 'post_hit_idle'],
    ];
    for (const [frame, label] of checks) {
      const rec = trace.frames.find((f) => f.frame === frame);
      const exp = golden[label];
      check(!!rec, `trace frame ${frame} present`);
      if (!rec) continue;
      equal(rec.rgbSha256, exp.sha256, `locked milestone ${frame} ${label} sha256`);
      equal(rec.nonBlankPixels, exp.nonBlankPixels, `locked milestone ${frame} ${label} nonblank`);
      equal(exp.frame, frame, `locked golden frame ${label}`);
      const ms = catalog.milestones.find((m) => m.label === label);
      check(!!ms && ms.golden && ms.golden.ok, `catalog milestone ${label} golden ok`);
    }
    equal(catalog.lockedGolden.checked, 8, 'locked golden checked count');
    equal(catalog.lockedGolden.passed, 8, 'locked golden passed count');
    equal(catalog.lockedGolden.failed, 0, 'locked golden failed count');
    check(catalog.lockedGolden.ok === true, 'locked golden overall OK');

    // Phases on the bounded window.
    const phaseNames = catalog.phases.map((p) => p.name);
    equal(phaseNames.join(','), 'round_start,fight', 'bounded phase sequence');
    equal(catalog.phases[0].startFrame, 2034, 'round_start start');
    equal(catalog.phases[0].endFrame, 2057, 'round_start end');
    equal(catalog.phases[1].startFrame, 2058, 'fight start');
    equal(catalog.phases[1].endFrame, 3096, 'fight end');

    // Catalog metrics on full window.
    check(catalog.sprites.uniqueSpriteTileIds.count > 100, 'unique sprite tile ids > 100');
    check(catalog.sprites.uniquePatternCells.total > 50, 'unique sprite pattern cells > 50');
    const atlas = catalog.sprites.uniquePatternCells.atlas;
    const cells = catalog.sprites.uniquePatternCells.cells;
    equal(cells.length, catalog.sprites.uniquePatternCells.total, 'atlas cell list length matches total');
    equal(atlas.cellWidth, 8, 'atlas cell width 8');
    equal(atlas.cellHeight, 8, 'atlas cell height 8');
    equal(atlas.widthPx, atlas.columns * 8, 'atlas width px = columns*8');
    equal(atlas.heightPx, atlas.rows * 8, 'atlas height px = rows*8');
    check(atlas.columns * atlas.rows >= cells.length, 'atlas grid covers all cells');
    check(atlas.powerOfTwoWidthPx >= atlas.widthPx, 'atlas pow2 width >= width');
    check(atlas.powerOfTwoHeightPx >= atlas.heightPx, 'atlas pow2 height >= height');
    const planarHexes = new Set(cells.map((c) => c.planarHex));
    equal(planarHexes.size, cells.length, 'pattern cells are unique by planar bytes');
    check(cells.every((c) => /^[0-9a-f]{32}$/.test(c.planarHex)), 'cell planar hex is 32 chars');
    check(cells.every((c) => /^[0-9a-f]{64}$/.test(c.hash)), 'cell hash is sha256 hex');
    equal(catalog.sprites.uniquePatternCells.nonBlank + catalog.sprites.uniquePatternCells.blank, cells.length, 'nonblank+blank = total cells');
    check(catalog.sprites.uniquePatternCells.blank >= 1, 'blank marker cell present');

    // OAM/attribute facts on this window.
    equal(catalog.oam.spriteHeightModes.join(','), '8', 'sprite height mode 8x8');
    equal(catalog.oam.attributeTotals.flipH, 0, 'no horizontal flips in window');
    equal(catalog.oam.attributeTotals.flipV, 0, 'no vertical flips in window');
    equal(catalog.oam.framesWithPriority, catalog.capture.frameCount, 'priority bit used every frame');
    check(catalog.oam.distinctOamConfigs > 10, 'multiple distinct OAM configurations');
    check(catalog.oam.left8Clipping.showBgLeft8Frames === catalog.capture.frameCount, 'BG left-8 shown all frames');
    check(catalog.oam.left8Clipping.showSpritesLeft8Frames === catalog.capture.frameCount, 'sprite left-8 shown all frames');

    // Palette/CHR/scroll/HUD facts.
    check(catalog.palette.uniquePalettes >= 3, 'multiple palette states observed');
    check(catalog.chr.registerStateRuns.length >= 5, 'multiple CHR register state runs');
    check(catalog.chr.bankValueChangeFrameCount >= 2, 'CHR bank value changes observed');
    check(catalog.scroll.midFrameSplits.gameplaySplitFramesAtScanline94 > 1000, 'scanline-94 split observed across fight');
    check(catalog.scroll.sprite0Hit.frameCount > 1000, 'sprite-0 hit polling observed');
    check(catalog.scroll.midFrameSplits.firstFrame === 2034, 'midframe split starts 2034');
    check(catalog.hud.runs >= 20, 'HUD row3/row4 runs tracked');
    check(catalog.vram.nametableChangeFrames > 100 && catalog.vram.totalVramWrites > 1000, 'dynamic nametable writes observed');
    check(catalog.events.some((e) => e.type === 'joe_attack_start' && e.frame === 3004), 'joe attack event 3004');
    const attack1 = catalog.keyRam.joeAttackSegments.find((a) => a.startFrame === 3004);
    check(!!attack1 && attack1.contactFrame === 3048 && attack1.endFrame === 3088, 'first Joe attack segment 3004..3088 contact 3048');
    const hit1 = catalog.keyRam.macHitSegments.find((h) => h.startFrame === 3048);
    check(!!hit1 && hit1.endFrame === 3088, 'first Mac hit segment 3048..3088');
    check(catalog.behindBgStats.length === 8, '8 key-frame behind-BG probes');
    check(catalog.behindBgStats.every((b) => b.pixels === 61440), 'behind-BG probe covers all 61440 pixels');
    check(catalog.behindBgStats.every((b) => b.spriteOpaquePixels >= b.spriteBehindBgPixels), 'behind-BG hidden <= opaque sprites');
    check(catalog.staticCorrespondence.sceneRecord.matchesBank9Record0 === true, 'scene record matches bank9 record0');
    check(catalog.staticCorrespondence.paramBlock.matchesBank0ParamBlock === true, 'param block matches bank0 record0 param block');
    check(catalog.keyFrames.some((k) => k.frame === 2034 && k.behindBg && k.behindBg.pixels === 61440), 'key frame 2034 probed');
  });

  /* --------------------------------------------------------------------- */
  /* 2. Deterministic repeat on 2034..2100                                 */
  /* --------------------------------------------------------------------- */
  section('deterministic repeat 2034..2100', () => {
    const opts = { scenario: 'glass_joe', start: 2034, end: 2100, keyFrames: [2034, 2066, 2100] };
    repeatA = captureGameplay(opts);
    repeatA.analysis = analyzeCapture(repeatA.rawCapture);
    repeatB = captureGameplay(opts);
    repeatB.analysis = analyzeCapture(repeatB.rawCapture);
    equal(JSON.stringify(repeatA.rawCapture), JSON.stringify(repeatB.rawCapture), 'raw capture deterministic');
    equal(JSON.stringify(repeatA.analysis.trace), JSON.stringify(repeatB.analysis.trace), 'trace deterministic');
    equal(JSON.stringify(repeatA.analysis.catalog), JSON.stringify(repeatB.analysis.catalog), 'catalog deterministic');
    equal(repeatA.analysis.report, repeatB.analysis.report, 'report deterministic');
    equal(repeatA.analysis.trace.frames.length, 67, '2034..2100 has 67 frames');
    equal(repeatA.analysis.catalog.phases.length, 2, '2034..2100 has 2 phases');
    equal(repeatA.analysis.catalog.phases[0].name, 'round_start', '2034..2100 phase 1');
    equal(repeatA.analysis.catalog.phases[1].name, 'fight', '2034..2100 phase 2');
    equal(repeatA.analysis.catalog.phases[1].startFrame, 2058, '2034..2100 fight starts 2058');
    equal(repeatA.analysis.catalog.hud.runs, 4, '2034..2100 HUD runs');
    equal(repeatA.analysis.catalog.behindBgStats.length, 3, '2034..2100 probed key frames');
    // First frame flags all false.
    const firstFlags = repeatA.analysis.trace.frames[0].changes;
    check(Object.values(firstFlags).every((v) => v === false), 'first trace changes flags all false');
  });

  /* --------------------------------------------------------------------- */
  /* 3. Per-frame field presence and change-flag invariants                */
  /* --------------------------------------------------------------------- */
  section('trace fields and change flags', () => {
    const trace = fullRun.analysis.trace;
    const raw = fullRun.rawCapture;
    const requiredTop = [
      'frame', 'rgbSha256', 'nonBlankPixels', 'ppuCtrl', 'ppuMask', 'ppuStatus',
      'mirroring', 'ppuT', 'ppuV', 'fineX', 'scrollX', 'scrollY', 'coarseX', 'coarseY',
      'nametableX', 'nametableY', 'baseNametable', 'spriteHeight', 'spritePatternTable',
      'bgPatternTable', 'paletteSha256', 'paletteHex', 'paletteUniqueColors',
      'paletteShadowSha256', 'paletteShadowMatches', 'paletteBlack', 'oamSha256',
      'oamShadowSha256', 'oamActiveCount', 'oamShadowMatches', 'oamAttr', 'chr',
      'vramSha256', 'vramWriteCount', 'paletteWriteCount', 'nametableWriteCount',
      'ppuWrites', 'midFrameWriteCount', 'midFrameControlWriteCount', 'splitScanline',
      'midFrameOps', 'sprite0Hit', 'sprite0HitScanline', 'sprite0HitDot', 'keyRam',
      'controllerMask', 'hudRow3', 'hudRow4', 'spriteTileCount', 'spriteCellCount',
      'phase', 'changes',
    ];
    let missingFields = 0;
    let badHashes = 0;
    let badFlags = 0;
    let badScrollFlags = 0;
    let badChrFlags = 0;
    let badOamFlags = 0;
    let badCounts = 0;
    for (let i = 0; i < trace.frames.length; i++) {
      const cur = trace.frames[i];
      const prev = i > 0 ? trace.frames[i - 1] : null;
      for (const key of requiredTop) if (!(key in cur)) missingFields++;
      if (!/^[0-9a-f]{64}$/.test(cur.rgbSha256)) badHashes++;
      if (!/^[0-9a-f]{64}$/.test(cur.paletteSha256)) badHashes++;
      if (!/^[0-9a-f]{64}$/.test(cur.oamSha256)) badHashes++;
      if (!/^[0-9a-f]{64}$/.test(cur.vramSha256)) badHashes++;
      
      if (!/^[0-9A-F]{64}$/.test(cur.paletteHex)) badHashes++;
      if (cur.nonBlankPixels < 0 || cur.nonBlankPixels > 61440) badCounts++;
      if (cur.oamActiveCount < 0 || cur.oamActiveCount > 64) badCounts++;
      if (cur.spriteTileCount !== cur.spriteTileCount || cur.spriteCellCount < 0) badCounts++;
      for (const f of KEY_RAM_FIELDS) {
        if (!(ramKeyOf(f.addr) in cur.keyRam)) missingFields++;
      }
      const flags = cur.changes;
      const expected = {
        screen: prev ? prev.rgbSha256 !== cur.rgbSha256 : false,
        oam: prev ? prev.oamSha256 !== cur.oamSha256 : false,
        palette: prev ? prev.paletteSha256 !== cur.paletteSha256 : false,
        nametable: prev ? prev.vramSha256 !== cur.vramSha256 : false,
        ppuCtrl: prev ? prev.ppuCtrl !== cur.ppuCtrl : false,
        ppuMask: prev ? prev.ppuMask !== cur.ppuMask : false,
        mirroring: prev ? prev.mirroring !== cur.mirroring : false,
        oamAttrs: prev
          ? prev.oamAttr.flipH !== cur.oamAttr.flipH ||
            prev.oamAttr.flipV !== cur.oamAttr.flipV ||
            prev.oamAttr.priority !== cur.oamAttr.priority ||
            prev.oamAttr.palette.join(',') !== cur.oamAttr.palette.join(',')
          : false,
      };
      for (const [k, v] of Object.entries(expected)) {
        if (flags[k] !== v) badFlags++;
      }
      if (prev) {
        const scrollChanged =
          prev.ppuT !== cur.ppuT || prev.ppuV !== cur.ppuV || prev.fineX !== cur.fineX ||
          prev.scrollX !== cur.scrollX || prev.scrollY !== cur.scrollY ||
          prev.coarseX !== cur.coarseX || prev.coarseY !== cur.coarseY ||
          prev.nametableX !== cur.nametableX || prev.nametableY !== cur.nametableY;
        if (flags.scroll !== scrollChanged) badScrollFlags++;
        const chrChanged =
          prev.chr.fd0 !== cur.chr.fd0 || prev.chr.fe0 !== cur.chr.fe0 ||
          prev.chr.fd1 !== cur.chr.fd1 || prev.chr.fe1 !== cur.chr.fe1 ||
          prev.chr.latch0 !== cur.chr.latch0 || prev.chr.latch1 !== cur.chr.latch1 ||
          prev.chr.effectiveLower !== cur.chr.effectiveLower ||
          prev.chr.effectiveUpper !== cur.chr.effectiveUpper;
        if (flags.chr !== chrChanged) badChrFlags++;
        if (prev.oamAttr.priority !== cur.oamAttr.priority && !flags.oamAttrs) badOamFlags++;
      }
    }
    equal(missingFields, 0, 'no missing per-frame trace fields');
    equal(badHashes, 0, 'trace hashes/hex well-formed');
    equal(badCounts, 0, 'trace counts in range');
    equal(badFlags, 0, 'change flags consistent with field diffs');
    equal(badScrollFlags, 0, 'scroll change flag consistent');
    equal(badChrFlags, 0, 'chr change flag consistent');
    equal(badOamFlags, 0, 'oam attachment change flag consistent');
    // Raw frame tracks sprite cell/tile id arrays; trace only counts.
    equal(raw.frames[0].spriteCellIds.length, trace.frames[0].spriteCellCount, 'raw/trace sprite cell count match');
    equal(raw.frames[0].spriteTileIds.length, trace.frames[0].spriteTileCount, 'raw/trace sprite tile count match');
  });

  /* --------------------------------------------------------------------- */
  /* 4. CLI behavior + output containment + analyze mode                   */
  /* --------------------------------------------------------------------- */
  section('CLI behavior and output containment', () => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    fs.mkdirSync(TEST_ROOT, { recursive: true });

    // Args parsing helpers.
    const args = parseCliArgs(['--start', '2034', '--end', '2100', '--key-frames', '2034,2066-2067', '--summary-only']);
    equal(args.start, 2034, 'parseCliArgs start');
    equal(args.end, 2100, 'parseCliArgs end');
    equal(JSON.stringify(args.keyFrames), JSON.stringify([2034, 2066, 2067]), 'parseCliArgs key ranges');
    check(args.summaryOnly === true, 'parseCliArgs summary-only');
    equal(JSON.stringify(parseFrameList('2034, 2066-2067')), JSON.stringify([2034, 2066, 2067]), 'parseFrameList');

    // Containment helpers.
    check(isInside(OUT_ROOT, resolveOutDir('punchout-assets/analysis/gameplay/test-inside')), 'resolveOutDir accepts inside relative');
    check(isInside(OUT_ROOT, resolveOutDir(path.join(OUT_ROOT, 'nested', 'inside'))), 'resolveOutDir accepts inside absolute');
    let threwOutside = false;
    try { resolveOutDir(path.join(REPO_ROOT, 'artifacts', 'outside')); } catch { threwOutside = true; }
    check(threwOutside, 'resolveOutDir rejects path outside root');
    let threwEscape = false;
    try { resolveOutDir('punchout-assets/analysis/gameplay/../escape'); } catch { threwEscape = true; }
    check(threwEscape, 'resolveOutDir rejects .. escape');
    let assertThrew = false;
    try { assertOutputContained(path.join(REPO_ROOT, 'artifacts', 'outside')); } catch { assertThrew = true; }
    check(assertThrew, 'assertOutputContained rejects outside');

    // CLI --help
    const help = runNode(['--help']);
    equal(help.status, 0, 'CLI --help exit 0');
    check(help.stdout.includes('Usage:') && help.stdout.includes('--key-frames'), 'CLI --help text');
    check(help.stdout.includes('--analyze'), 'CLI --help mentions analyze');

    // CLI unknown option
    const bad = runNode(['--not-a-real-option']);
    check(bad.status !== 0, 'CLI unknown option exits nonzero');

    // CLI outside --out rejected
    const escape = runNode(['--start', '2034', '--end', '2034', '--out', path.join(REPO_ROOT, 'artifacts', 'escape-test')]);
    check(escape.status !== 0, 'CLI rejects outside --out');
    check(!fs.existsSync(path.join(REPO_ROOT, 'artifacts', 'escape-test')), 'CLI did not write outside root');

    // CLI bounded capture 2034..2066 into contained subdir.
    const relCliDir = path.relative(REPO_ROOT, CLI_DIR).replace(/\\/g, '/');
    const cli = runNode(['--start', '2034', '--end', '2066', '--out', relCliDir, '--key-frames', '2034,2066']);
    equal(cli.status, 0, 'CLI bounded capture exit 0');
    if (cli.status !== 0) {
      console.log('CLI stderr:', cli.stderr);
      console.log('CLI stdout:', cli.stdout);
    }
    check(cli.stdout.includes('locked milestones: 2/2 matched harness-v1 goldens (OK)'), 'CLI reports 2/2 locked milestones OK');
    check(cli.stdout.includes('wrote'), 'CLI reports wrote files');
    for (const f of ['capture.json', 'trace.json', 'catalog.json', 'report.md']) {
      check(fs.existsSync(path.join(CLI_DIR, f)), `CLI wrote ${f}`);
      check(isInside(OUT_ROOT, path.join(CLI_DIR, f)), `CLI ${f} contained under output root`);
    }
    check(fs.existsSync(path.join(CLI_DIR, 'frames', 'frame-2034.png')), 'CLI wrote frame-2034.png');
    check(fs.existsSync(path.join(CLI_DIR, 'frames', 'frame-2066.png')), 'CLI wrote frame-2066.png');
    check(fs.existsSync(path.join(CLI_DIR, 'states', 'frame-2034.json')), 'CLI wrote state-2034');
    const cliTrace = JSON.parse(fs.readFileSync(path.join(CLI_DIR, 'trace.json'), 'utf8'));
    const cliCat = JSON.parse(fs.readFileSync(path.join(CLI_DIR, 'catalog.json'), 'utf8'));
    const cliCap = JSON.parse(fs.readFileSync(path.join(CLI_DIR, 'capture.json'), 'utf8'));
    equal(cliTrace.schema, GAMEPLAY_TRACE_SCHEMA, 'CLI trace schema');
    equal(cliCat.schema, GAMEPLAY_CATALOG_SCHEMA, 'CLI catalog schema');
    equal(cliCap.schema, GAMEPLAY_CAPTURE_SCHEMA, 'CLI capture schema');
    equal(cliTrace.frames.length, 2066 - 2034 + 1, 'CLI trace frame count');
    equal(cliCat.lockedGolden.checked, 2, 'CLI locked checked count');
    check(cliCat.lockedGolden.ok === true, 'CLI locked milestones ok');
    check(cliTrace.frames.find((f) => f.frame === 2034).rgbSha256 === GOLDENS.glass_joe.milestones.round_start.sha256, 'CLI 2034 sha matches golden');
    check(cliTrace.frames.find((f) => f.frame === 2066).rgbSha256 === GOLDENS.glass_joe.milestones.player_control_punch.sha256, 'CLI 2066 sha matches golden');
    check(fs.readFileSync(path.join(CLI_DIR, 'report.md'), 'utf8').includes('Locked milestone verification'), 'CLI report has milestone section');

    // CLI --analysis mode regenerates identical trace/catalog/report from capture.json.
    const traceBefore = fs.readFileSync(path.join(CLI_DIR, 'trace.json'), 'utf8');
    const catBefore = fs.readFileSync(path.join(CLI_DIR, 'catalog.json'), 'utf8');
    const reportBefore = fs.readFileSync(path.join(CLI_DIR, 'report.md'), 'utf8');
    const analyze = runNode(['--analyze', relCliDir]);
    equal(analyze.status, 0, 'CLI --analyze exit 0');
    if (analyze.status !== 0) console.log('analyze stderr:', analyze.stderr);
    equal(fs.readFileSync(path.join(CLI_DIR, 'trace.json'), 'utf8'), traceBefore, 'analyze trace byte-identical');
    equal(fs.readFileSync(path.join(CLI_DIR, 'catalog.json'), 'utf8'), catBefore, 'analyze catalog byte-identical');
    equal(fs.readFileSync(path.join(CLI_DIR, 'report.md'), 'utf8'), reportBefore, 'analyze report byte-identical');

    // Library analyzeCapture on the CLI capture matches catalog/trace bytes.
    const analysisFromFile = analyzeCapture(cliCap);
    equal(JSON.stringify(analysisFromFile.trace), JSON.stringify(cliTrace), 'analyzeCapture(trace) matches CLI');
    equal(JSON.stringify(analysisFromFile.catalog), JSON.stringify(cliCat), 'analyzeCapture(catalog) matches CLI');

    // Summary-only writer writes only catalog + report and stays contained.
    const summaryResult = writeGameplayOutputs(
      { ...repeatA, ...repeatA.analysis },
      { out: SUMMARY_DIR, summaryOnly: true },
    );
    check(isInside(OUT_ROOT, summaryResult.outDir), 'summary-only out dir contained');
    check(fs.existsSync(path.join(SUMMARY_DIR, 'catalog.json')), 'summary-only wrote catalog.json');
    check(fs.existsSync(path.join(SUMMARY_DIR, 'report.md')), 'summary-only wrote report.md');
    check(!fs.existsSync(path.join(SUMMARY_DIR, 'capture.json')), 'summary-only omitted capture.json');
    check(!fs.existsSync(path.join(SUMMARY_DIR, 'trace.json')), 'summary-only omitted trace.json');
    check(!fs.existsSync(path.join(SUMMARY_DIR, 'frames')), 'summary-only omitted frames dir');
    check(!fs.existsSync(path.join(SUMMARY_DIR, 'states')), 'summary-only omitted states dir');
  });
} finally {
  try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch { /* ignore cleanup failure */ }
}

function ramKeyOf(addr) {
  return addr.toString(16).toUpperCase().padStart(addr <= 0xff ? 2 : 4, '0');
}

console.log(`punchout-gameplay-capture: ${passed} checks passed, ${failed} failed`);
if (failed > 0) {
  console.log(`Failures:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
