#!/usr/bin/env node
/* Stage 1 Punch-Out unified extraction orchestrator regression test.
 *
 * Verifies:
 * - unit behavior of manifest inventory/hashing/verification on a small fixture
 * - --help, bad ROM paths, malformed ROMs, unknown arguments, missing manifest
 * - --skip-disasm fast mode into temp dirs, repeat-run byte identity (two dirs)
 * - full extraction into a temp dir: schema, required files, every listed size
 *   and SHA-256, metrics consistency with individual stage manifests/JSON,
 *   deterministic JSON formatting (2-space, LF, no timestamps)
 * - --verify-only pass and tamper detection
 * - shared non-disasm outputs are identical between skip-disasm and full runs
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MANIFEST_SCHEMA,
  MANIFEST_VERSION,
  GENERATOR_REL_PATH,
  DEFAULT_OUT_DIR,
  MANIFEST_FILE_NAME,
  buildFileInventory,
  buildPaletteMetadata,
  serializeManifest,
  verifyManifestFiles,
} from '../tools/punchout/extract-punchout.mjs';
import { DEFAULT_ROM_PATH, ROM_IDENTITY } from '../tools/punchout/rom.mjs';
import { NES_PALETTE_HEX, NES_PALETTE_RGB } from '../tools/punchout/palette.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'tools', 'punchout', 'extract-punchout.mjs');

let checks = 0;
const failures = [];
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) failures.push(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function eqJson(actual, expected, msg) {
  checks++;
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${msg}: expected ${b}, got ${a}`);
}
function includes(haystack, needle, msg) {
  checks++;
  if (!String(haystack).includes(needle)) failures.push(`${msg}: missing ${JSON.stringify(needle)} in ${JSON.stringify(String(haystack).slice(0, 400))}`);
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function walkFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function snapshotDir(dir) {
  const map = {};
  for (const rel of walkFiles(dir)) {
    map[rel] = sha256(fs.readFileSync(path.join(dir, ...rel.split('/'))));
  }
  return map;
}

function checkManifestAgainstDisk(outDir, manifest, label, { expectedFileCount } = {}) {
  ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest), `${label}: manifest is an object`);
  eq(manifest.schema, MANIFEST_SCHEMA, `${label}: schema`);
  eq(manifest.version, MANIFEST_VERSION, `${label}: version`);
  eq(manifest.generatedBy, GENERATOR_REL_PATH, `${label}: generatedBy`);

  // ROM identity summary.
  eq(manifest.rom.fileSize, ROM_IDENTITY.fileSize, `${label}: rom fileSize`);
  eq(manifest.rom.mapper, ROM_IDENTITY.mapper, `${label}: rom mapper`);
  eq(manifest.rom.prgBanks, ROM_IDENTITY.prgBanks, `${label}: rom prgBanks`);
  eq(manifest.rom.chrBanks, ROM_IDENTITY.chrBanks, `${label}: rom chrBanks`);
  eq(manifest.rom.sha1, ROM_IDENTITY.sha1, `${label}: rom sha1`);
  eq(manifest.rom.md5, ROM_IDENTITY.md5, `${label}: rom md5`);
  eq(manifest.rom.sha256, ROM_IDENTITY.sha256, `${label}: rom sha256`);
  eq(manifest.rom.identityMatchesExpected, true, `${label}: rom identityMatchesExpected`);
  eq(manifest.rom.vectors.reset.hex, '$A000', `${label}: reset vector`);
  eq(manifest.rom.vectors.nmi.hex, '$A008', `${label}: nmi vector`);
  eq(manifest.rom.vectors.irq.hex, '$A000', `${label}: irq vector`);

  // Palette checksums.
  eq(manifest.palette.entries, 64, `${label}: palette entries`);
  ok(/^[0-9a-f]{64}$/.test(manifest.palette.hexTableSha256), `${label}: palette hex checksum format`);
  ok(/^[0-9a-f]{64}$/.test(manifest.palette.rgbTableSha256), `${label}: palette rgb checksum format`);
  eqJson(manifest.palette, buildPaletteMetadata(), `${label}: palette metadata deterministic`);

  // File inventory.
  ok(Array.isArray(manifest.files), `${label}: files is array`);
  const paths = manifest.files.map((entry) => entry.path);
  const sortedPaths = [...paths].sort();
  eqJson(paths, sortedPaths, `${label}: files sorted by path`);
  eq(new Set(paths).size, paths.length, `${label}: no duplicate paths`);
  if (expectedFileCount !== undefined) {
    eq(manifest.files.length, expectedFileCount, `${label}: inventory file count`);
  }
  let totalBytes = 0;
  let allDiskEntriesOk = true;
  for (const entry of manifest.files) {
    ok(!path.isAbsolute(entry.path) && !entry.path.includes('\\') && !entry.path.includes('..'), `${label}: relative POSIX path ${entry.path}`);
    const abs = path.join(outDir, ...entry.path.split('/'));
    if (!fs.existsSync(abs)) {
      allDiskEntriesOk = false;
      failures.push(`${label}: missing listed file ${entry.path}`);
      continue;
    }
    const buf = fs.readFileSync(abs);
    totalBytes += buf.length;
    if (buf.length !== entry.size) {
      allDiskEntriesOk = false;
      failures.push(`${label}: size mismatch for ${entry.path}: manifest ${entry.size}, actual ${buf.length}`);
    }
    const actualSha = sha256(buf);
    if (actualSha !== entry.sha256) {
      allDiskEntriesOk = false;
      failures.push(`${label}: sha256 mismatch for ${entry.path}`);
    }
  }
  ok(allDiskEntriesOk, `${label}: every listed file exists with matching size and sha256`);
  eq(manifest.metrics.files.count, manifest.files.length, `${label}: metrics.files.count`);
  eq(manifest.metrics.files.totalBytes, totalBytes, `${label}: metrics.files.totalBytes`);
  eq(manifest.metrics.files.excludesManifest, true, `${label}: inventory excludes manifest`);

  // Disk set equals manifest plus manifest.json.
  const diskFiles = walkFiles(outDir);
  const expectedDisk = [...paths, MANIFEST_FILE_NAME].sort();
  eqJson(diskFiles, expectedDisk, `${label}: output directory contains exactly manifest + listed files`);

  // Stage outputs are all in files and partition the inventory.
  const stageNames = ['romInfo', 'chr', 'romScan', 'disasm'];
  let stageOutputCount = 0;
  const fileSet = new Set(paths);
  for (const stageName of stageNames) {
    ok(manifest.stages[stageName] && typeof manifest.stages[stageName] === 'object', `${label}: stage ${stageName} present`);
    const stage = manifest.stages[stageName];
    ok(Array.isArray(stage.outputs), `${label}: stage ${stageName} outputs array`);
    for (const output of stage.outputs) ok(fileSet.has(output), `${label}: stage ${stageName} output listed in files: ${output}`);
    stageOutputCount += stage.outputs.length;
  }
  eq(stageOutputCount, manifest.files.length, `${label}: stage outputs partition inventory`);

  // Bank counts and individual manifest consistency.
  eq(manifest.metrics.banks.prg, 16, `${label}: PRG bank count`);
  eq(manifest.metrics.banks.prgSwitchable, 13, `${label}: PRG switchable bank count`);
  eq(manifest.metrics.banks.prgFixed, 3, `${label}: PRG fixed bank count`);
  eq(manifest.metrics.banks.chr, 32, `${label}: CHR bank count`);

  const romInfo = JSON.parse(fs.readFileSync(path.join(outDir, 'analysis', 'rom-info.json'), 'utf8'));
  eq(romInfo.schema, 'punchout-rom-info/1', `${label}: rom-info schema`);
  eq(romInfo.hashes.wholeRom.sha256, manifest.rom.sha256, `${label}: rom-info sha256 matches manifest`);
  eq(romInfo.vectors.nmi.address, manifest.rom.vectors.nmi.address, `${label}: rom-info nmi matches manifest`);
  eq(romInfo.identity.matchesExpected, true, `${label}: rom-info identity matches`);

  const audit = JSON.parse(fs.readFileSync(path.join(outDir, 'analysis', 'prg-bank-audit.json'), 'utf8'));
  eq(audit.schema, 'punchout-bank-audit/1', `${label}: bank audit schema`);
  eq(audit.totals.prg.banks, manifest.metrics.prgAudit.banks, `${label}: audit prg bank count`);
  eqJson(audit.totals.prg.heuristicClassCounts, manifest.metrics.prgAudit.heuristicClassCounts, `${label}: audit heuristic counts`);
  eq(audit.totals.chr.banks, manifest.metrics.banks.chr, `${label}: audit chr bank count`);

  const chrManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'chr', 'manifest.json'), 'utf8'));
  eq(chrManifest.schema, 'punchout-chr-manifest', `${label}: chr manifest schema`);
  eq(chrManifest.totals.banks, manifest.metrics.chr.banks, `${label}: chr banks`);
  eq(chrManifest.totals.tilesPerBank, manifest.metrics.chr.tilesPerBank, `${label}: chr tilesPerBank`);
  eq(chrManifest.totals.totalSlots, manifest.metrics.chr.slots, `${label}: chr slots`);
  eq(chrManifest.totals.uniqueTiles, manifest.metrics.chr.uniqueTiles, `${label}: chr unique tiles`);
  eq(chrManifest.totals.duplicateSlots, manifest.metrics.chr.duplicateSlots, `${label}: chr duplicate slots`);
  eq(chrManifest.totals.zeroTileSlots, manifest.metrics.chr.zeroTileSlots, `${label}: chr zero tile slots`);
  eq(chrManifest.totals.zeroTileUnique, manifest.metrics.chr.zeroTileUnique, `${label}: chr zero tile unique`);
  eq(manifest.metrics.chr.banks, 32, `${label}: chr bank metric`);
  eq(manifest.metrics.chr.slots, 8192, `${label}: chr slots metric`);
  eq(manifest.metrics.chr.uniqueTiles, 7292, `${label}: chr unique tiles metric`);
  eq(manifest.metrics.chr.zeroTileSlots, 303, `${label}: chr zero tile slots metric`);

  const scan = JSON.parse(fs.readFileSync(path.join(outDir, 'analysis', 'scan.json'), 'utf8'));
  eq(scan.schema, 'punchout.rom-scan', `${label}: scan schema`);
  eq(scan.strings.summary.distinctCount, manifest.metrics.scan.distinctStrings, `${label}: scan distinct strings`);
  eq(scan.strings.summary.distinctAtLeast5, manifest.metrics.scan.distinctStringsAtLeast5, `${label}: scan distinct >=5`);
  eq(scan.strings.summary.occurrenceCount, manifest.metrics.scan.stringOccurrences, `${label}: scan string occurrences`);
  eq(scan.strings.summary.totalOccurrenceBytes, manifest.metrics.scan.stringOccurrenceBytes, `${label}: scan occurrence bytes`);
  eq(scan.pointerCandidates.summary.candidateCount, manifest.metrics.scan.pointerCandidates, `${label}: scan pointer candidates`);
  eq(scan.pointerCandidates.summary.candidateTargetCount, manifest.metrics.scan.pointerCandidateTargets, `${label}: scan pointer targets`);
  eq(scan.paletteLikeCandidates.summary.candidateCount, manifest.metrics.scan.paletteLikeCandidates, `${label}: scan palette-like candidates`);
  eq(scan.options.minString, manifest.metrics.scan.minString, `${label}: scan minString`);
  eq(scan.options.minPointers, manifest.metrics.scan.minPointers, `${label}: scan minPointers`);

  if (manifest.stages.disasm.status === 'skipped') {
    eq(manifest.stages.disasm.outputs.length, 0, `${label}: skipped disasm has no outputs`);
    eq(manifest.metrics.disasm.skipped, true, `${label}: disasm metric skipped`);
    eq(manifest.metrics.disasm.fixed, null, `${label}: disasm fixed metric null when skipped`);
    eq(manifest.metrics.disasm.banks, null, `${label}: disasm banks metric null when skipped`);
    ok(!paths.some((p) => p.startsWith('disasm/')), `${label}: no disasm files inventoried when skipped`);
    ok(!fs.existsSync(path.join(outDir, 'disasm')), `${label}: no disasm dir created when skipped`);
  } else {
    eq(manifest.stages.disasm.status, 'completed', `${label}: disasm stage completed`);
    eq(manifest.stages.disasm.outputs.length, 34, `${label}: disasm output count`);
    eq(manifest.metrics.disasm.skipped, false, `${label}: disasm metric not skipped`);
    const fixed = JSON.parse(fs.readFileSync(path.join(outDir, 'disasm', 'fixed-bank.json'), 'utf8'));
    eq(fixed.mode, 'recursive', `${label}: fixed disasm mode recursive`);
    eq(fixed.verified, true, `${label}: fixed disasm verified`);
    const fc = fixed.coverage;
    const fm = manifest.metrics.disasm.fixed;
    eq(fm.mode, fixed.mode, `${label}: fixed mode`);
    eq(fm.verified, fixed.verified, `${label}: fixed verified`);
    eq(fm.base, fixed.target.base, `${label}: fixed base`);
    eq(fm.windowStart, fixed.window.start, `${label}: fixed window start`);
    eq(fm.windowEnd, fixed.window.end, `${label}: fixed window end`);
    eq(fm.instructions, fc.instructionCount, `${label}: fixed instructions`);
    eq(fm.codeInstructions, fc.codeInstructionCount, `${label}: fixed code instructions`);
    eq(fm.dataInstructions, fc.dataInstructionCount, `${label}: fixed data instructions`);
    eq(fm.labels, fc.labelCount, `${label}: fixed labels`);
    eq(fm.xrefs, fc.xrefCount, `${label}: fixed xrefs`);
    eq(fm.conflicts, fc.conflictCount, `${label}: fixed conflicts`);
    eq(fm.outOfWindowXrefs, fc.outOfWindowXrefCount, `${label}: fixed out-of-window xrefs`);
    eq(fm.indirectJumps, fc.indirectJumpCount, `${label}: fixed indirect jumps`);
    eq(fm.codeBytes, fc.codeBytes, `${label}: fixed code bytes`);
    eq(fm.dataBytes, fc.dataBytes, `${label}: fixed data bytes`);
    eq(fm.totalBytes, fc.totalBytes, `${label}: fixed total bytes`);
    eq(fm.codePercent, fc.codePercent, `${label}: fixed code percent`);
    eq(fm.instructions > 0, true, `${label}: fixed instructions positive`);
    eq(fm.labels > 0, true, `${label}: fixed labels positive`);
    eq(fm.xrefs > 0, true, `${label}: fixed xrefs positive`);

    const banks = manifest.metrics.disasm.banks;
    eq(banks.count, 16, `${label}: disasm banks count`);
    eq(banks.perBank.length, 16, `${label}: disasm perBank length`);
    let sumInsn = 0;
    let sumLabels = 0;
    let sumXrefs = 0;
    let sumConflicts = 0;
    for (let bank = 0; bank < 16; bank++) {
      const name = `bank-${String(bank).padStart(2, '0')}`;
      const doc = JSON.parse(fs.readFileSync(path.join(outDir, 'disasm', `${name}.json`), 'utf8'));
      const c = doc.coverage;
      const entry = banks.perBank[bank];
      eq(entry.bank, bank, `${label}: perBank[${bank}] bank id`);
      eq(entry.mode, doc.mode, `${label}: bank ${bank} mode`);
      eq(entry.mode, 'linear', `${label}: bank ${bank} linear mode`);
      eq(entry.verified, doc.verified, `${label}: bank ${bank} verified`);
      eq(entry.base, doc.target.base, `${label}: bank ${bank} base`);
      eq(entry.instructions, c.instructionCount, `${label}: bank ${bank} instructions`);
      eq(entry.labels, c.labelCount, `${label}: bank ${bank} labels`);
      eq(entry.xrefs, c.xrefCount, `${label}: bank ${bank} xrefs`);
      eq(entry.conflicts, c.conflictCount, `${label}: bank ${bank} conflicts`);
      sumInsn += entry.instructions;
      sumLabels += entry.labels;
      sumXrefs += entry.xrefs;
      sumConflicts += entry.conflicts;
    }
    eq(banks.totalInstructions, sumInsn, `${label}: disasm bank total instructions`);
    eq(banks.totalLabels, sumLabels, `${label}: disasm bank total labels`);
    eq(banks.totalXrefs, sumXrefs, `${label}: disasm bank total xrefs`);
    eq(banks.totalConflicts, sumConflicts, `${label}: disasm bank total conflicts`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-extract-test-'));
try {
  // -------------------------------------------------------------------------
  // A. Metadata + help.
  // -------------------------------------------------------------------------
  eq(MANIFEST_SCHEMA, 'punchout-extraction-manifest', 'exported manifest schema');
  eq(MANIFEST_VERSION, 1, 'exported manifest version');
  eq(DEFAULT_OUT_DIR.endsWith(path.join('punchout-assets')), true, 'default out dir is punchout-assets');
  eq(NES_PALETTE_HEX.length, 64, 'frozen palette has 64 entries');
  eq(NES_PALETTE_RGB.length, 64, 'frozen RGB palette has 64 entries');

  const help = runCli(['--help']);
  eq(help.status, 0, '--help exits 0');
  eq(help.stderr.trim(), '', '--help writes no stderr');
  includes(help.stdout, 'Usage: node tools/punchout/extract-punchout.mjs', '--help prints usage');
  includes(help.stdout, '--rom PATH', '--help mentions --rom');
  includes(help.stdout, '--out DIR', '--help mentions --out');
  includes(help.stdout, '--skip-disasm', '--help mentions --skip-disasm');
  includes(help.stdout, '--verify-only', '--help mentions --verify-only');

  // -------------------------------------------------------------------------
  // B. Unit tests: inventory/hashing/verification on a small fixture.
  // -------------------------------------------------------------------------
  const fixtureDir = path.join(tmpRoot, 'fixture');
  fs.mkdirSync(path.join(fixtureDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, 'a.txt'), 'first\n', 'utf8');
  fs.writeFileSync(path.join(fixtureDir, 'b.txt'), 'second file\n', 'utf8');
  fs.writeFileSync(path.join(fixtureDir, 'nested', 'c.bin'), Buffer.from([0, 1, 2, 3, 255]));
  fs.writeFileSync(path.join(fixtureDir, 'ignored.txt'), 'should not be inventoried\n', 'utf8');

  const inv = buildFileInventory(fixtureDir, ['b.txt', 'nested/c.bin', 'a.txt']);
  eqJson(inv.files.map((entry) => entry.path), ['a.txt', 'b.txt', 'nested/c.bin'], 'fixture inventory sorted by path');
  eq(inv.count, 3, 'fixture inventory count');
  eq(inv.totalBytes, 6 + 12 + 5, 'fixture inventory total bytes');
  eq(inv.files[0].size, fs.statSync(path.join(fixtureDir, 'a.txt')).size, 'fixture entry size');
  eq(inv.files[0].sha256, sha256(Buffer.from('first\n', 'utf8')), 'fixture entry sha256');
  eqJson(buildFileInventory(fixtureDir, ['b.txt', 'nested/c.bin', 'a.txt']), inv, 'fixture inventory deterministic');
  ok(!inv.files.some((entry) => entry.path === 'ignored.txt'), 'fixture inventory ignores unlisted files');

  let missingThrew = false;
  try {
    buildFileInventory(fixtureDir, ['nope.txt']);
  } catch (error) {
    missingThrew = /nope\.txt/.test(error.message);
  }
  ok(missingThrew, 'buildFileInventory throws clear error for missing file');

  let unsafeThrew = false;
  try {
    buildFileInventory(fixtureDir, ['../escape.txt']);
  } catch (error) {
    unsafeThrew = /Invalid inventory path/.test(error.message);
  }
  ok(unsafeThrew, 'buildFileInventory rejects unsafe relative path');

  const fixtureManifest = {
    schema: MANIFEST_SCHEMA,
    version: MANIFEST_VERSION,
    generatedBy: GENERATOR_REL_PATH,
    stages: {
      testStage: { status: 'completed', outputs: inv.files.map((entry) => entry.path) },
    },
    metrics: { files: { count: inv.count, totalBytes: inv.totalBytes } },
    files: inv.files,
  };
  const fixtureOk = verifyManifestFiles(fixtureDir, fixtureManifest);
  eq(fixtureOk.ok, true, 'fixture manifest verification passes');
  eq(fixtureOk.filesChecked, 3, 'fixture verification checked 3 files');
  eq(fixtureOk.totalBytes, inv.totalBytes, 'fixture verification total bytes');

  // Mutate a file -> SHA/size mismatch detected.
  fs.writeFileSync(path.join(fixtureDir, 'a.txt'), 'changed content!\n', 'utf8');
  const tampered = verifyManifestFiles(fixtureDir, fixtureManifest);
  eq(tampered.ok, false, 'fixture tampered file fails verification');
  ok(tampered.errors.some((msg) => msg.includes('Size mismatch for a.txt')), 'fixture tamper reports size mismatch');
  ok(tampered.errors.some((msg) => msg.includes('SHA-256 mismatch for a.txt')), 'fixture tamper reports sha mismatch');

  // Missing file detected.
  fs.rmSync(path.join(fixtureDir, 'nested', 'c.bin'));
  const missingVerification = verifyManifestFiles(fixtureDir, fixtureManifest);
  eq(missingVerification.ok, false, 'fixture missing file fails verification');
  ok(missingVerification.errors.some((msg) => msg.includes('Missing file: nested/c.bin')), 'fixture reports missing file');

  // Unsafe/duplicate entries detected.
  const unsafeManifest = {
    schema: MANIFEST_SCHEMA,
    version: MANIFEST_VERSION,
    stages: { testStage: { status: 'completed', outputs: ['../x'] } },
    metrics: { files: { count: 1, totalBytes: 0 } },
    files: [{ path: '../x', size: 0, sha256: '0'.repeat(64) }],
  };
  const unsafeVerification = verifyManifestFiles(fixtureDir, unsafeManifest);
  eq(unsafeVerification.ok, false, 'unsafe manifest path fails verification');
  ok(unsafeVerification.errors.some((msg) => msg.includes('Unsafe or invalid relative file path')), 'unsafe path reported');

  // Serialization is deterministic 2-space JSON with LF, no CR/timestamps.
  const serializedA = serializeManifest(fixtureManifest);
  const serializedB = serializeManifest(fixtureManifest);
  eq(serializedA, serializedB, 'serializeManifest repeat call identical');
  eq(serializedA, `${JSON.stringify(fixtureManifest, null, 2)}\n`, 'serializeManifest is 2-space JSON + LF');
  ok(!serializedA.includes('\r'), 'serializeManifest contains no CR');
  ok(!/"(timestamp|generatedAt|createdAt|duration|elapsedMs)"/.test(serializedA), 'serializeManifest has no timestamp fields');

  const paletteA = buildPaletteMetadata();
  const paletteB = buildPaletteMetadata();
  eqJson(paletteA, paletteB, 'palette metadata deterministic');
  eq(paletteA.entries, 64, 'palette metadata entries');

  // -------------------------------------------------------------------------
  // C. Fast mode (--skip-disasm) into two temp dirs: determinism + full checks.
  // -------------------------------------------------------------------------
  const fastDirA = path.join(tmpRoot, 'fast-a');
  const fastDirB = path.join(tmpRoot, 'fast-b');
  const fastRun1 = runCli(['--out', fastDirA, '--skip-disasm']);
  eq(fastRun1.status, 0, 'skip-disasm run 1 exits 0');
  eq(fastRun1.stderr.trim(), '', 'skip-disasm run 1 writes no stderr');
  includes(fastRun1.stdout, 'Punch-Out NES Rev 1 extraction', 'skip-disasm prints header');
  includes(fastRun1.stdout, 'Stage rom-info: 2 files', 'skip-disasm prints rom-info stage line');
  includes(fastRun1.stdout, 'Stage chr: 33 files', 'skip-disasm prints chr stage line');
  includes(fastRun1.stdout, 'Stage scan: 2 files', 'skip-disasm prints scan stage line');
  includes(fastRun1.stdout, 'Stage disasm: skipped (--skip-disasm)', 'skip-disasm prints disasm skipped line');
  includes(fastRun1.stdout, 'Manifest SHA-256: ', 'skip-disasm prints manifest sha');
  includes(fastRun1.stdout, 'Files: 37 stage files (excluding manifest)', 'skip-disasm prints file totals');
  includes(fastRun1.stdout, 'Time: ', 'skip-disasm prints elapsed time');

  const fastManifestAPath = path.join(fastDirA, MANIFEST_FILE_NAME);
  const fastTextA = fs.readFileSync(fastManifestAPath, 'utf8');
  const fastManifestA = JSON.parse(fastTextA);
  ok(fastTextA.endsWith('\n'), 'skip-disasm manifest ends with LF');
  ok(!fastTextA.includes('\r'), 'skip-disasm manifest has no CR');
  ok(fastTextA.startsWith('{\n  "schema": "punchout-extraction-manifest",\n  "version": 1,\n'), 'skip-disasm manifest uses 2-space JSON');
  ok(!/"(timestamp|generatedAt|createdAt|duration|elapsedMs|outDir|romPath)"/.test(fastTextA), 'skip-disasm manifest has no timestamps or absolute paths');
  includes(fastRun1.stdout, sha256(Buffer.from(fastTextA, 'utf8')), 'skip-disasm printed manifest sha matches file');
  checkManifestAgainstDisk(fastDirA, fastManifestA, 'skip-disasm run 1', { expectedFileCount: 37 });
  eq(fastManifestA.metrics.scan.distinctStrings, 405, 'skip-disasm scan distinct strings count');
  eq(fastManifestA.metrics.scan.pointerCandidates, 2803, 'skip-disasm scan pointer candidate count');
  eq(fastManifestA.metrics.scan.paletteLikeCandidates, 80, 'skip-disasm scan palette-like count');
  eq(fastManifestA.metrics.chr.uniqueTiles, 7292, 'skip-disasm chr unique tiles');
  eq(fastManifestA.metrics.chr.zeroTileSlots, 303, 'skip-disasm chr zero tile slots');

  const fastSnapshotA = snapshotDir(fastDirA);

  // Repeat run into a second directory: manifest + all files byte-identical.
  const fastRun2 = runCli(['--out', fastDirB, '--skip-disasm']);
  eq(fastRun2.status, 0, 'skip-disasm run 2 exits 0');
  eq(fastRun2.stderr.trim(), '', 'skip-disasm run 2 writes no stderr');
  const fastTextB = fs.readFileSync(path.join(fastDirB, MANIFEST_FILE_NAME), 'utf8');
  eq(fastTextB, fastTextA, 'skip-disasm repeat run manifest byte-identical');
  eq(sha256(Buffer.from(fastTextB, 'utf8')), sha256(Buffer.from(fastTextA, 'utf8')), 'skip-disasm repeat run manifest sha identical');
  const fastSnapshotB = snapshotDir(fastDirB);
  eqJson(fastSnapshotB, fastSnapshotA, 'skip-disasm repeat run all output files byte-identical');

  // --verify-only passes on valid output.
  const verifyFast = runCli(['--out', fastDirA, '--verify-only']);
  eq(verifyFast.status, 0, '--verify-only exits 0 on valid skip-disasm output');
  eq(verifyFast.stderr.trim(), '', '--verify-only writes no stderr on success');
  includes(verifyFast.stdout, 'Verified ', '--verify-only prints success summary');
  includes(verifyFast.stdout, '37 files', '--verify-only reports checked file count');
  includes(verifyFast.stdout, sha256(Buffer.from(fastTextA, 'utf8')), '--verify-only reports manifest sha');

  // -------------------------------------------------------------------------
  // D. Full extraction into a temp dir (includes disassembly stage).
  // -------------------------------------------------------------------------
  const fullDir = path.join(tmpRoot, 'full');
  const fullRun = runCli(['--out', fullDir]);
  eq(fullRun.status, 0, 'full extraction exits 0');
  eq(fullRun.stderr.trim(), '', 'full extraction writes no stderr');
  includes(fullRun.stdout, 'Stage disasm: 34 files', 'full extraction prints disasm stage line');
  includes(fullRun.stdout, 'Manifest SHA-256: ', 'full extraction prints manifest sha');
  includes(fullRun.stdout, 'Files: 71 stage files (excluding manifest)', 'full extraction prints file totals');
  includes(fullRun.stdout, 'Metrics: PRG 16 banks (13 switchable, 3 fixed)', 'full extraction prints metrics');
  includes(fullRun.stdout, 'fixed disasm ', 'full extraction prints fixed disasm metrics');
  includes(fullRun.stdout, 'bank disasm 16 banks', 'full extraction prints bank disasm metrics');

  const fullManifestPath = path.join(fullDir, MANIFEST_FILE_NAME);
  const fullText = fs.readFileSync(fullManifestPath, 'utf8');
  const fullManifest = JSON.parse(fullText);
  ok(!fullText.includes('\r'), 'full manifest has no CR');
  ok(fullText.endsWith('\n'), 'full manifest ends with LF');
  includes(fullRun.stdout, sha256(Buffer.from(fullText, 'utf8')), 'full extraction printed manifest sha matches file');
  checkManifestAgainstDisk(fullDir, fullManifest, 'full run', { expectedFileCount: 71 });

  // Shared non-disasm stage files are identical between skip-disasm and full runs.
  const nonDisasmPaths = fullManifest.files
    .map((entry) => entry.path)
    .filter((rel) => !rel.startsWith('disasm/'));
  eq(nonDisasmPaths.length, 37, 'full run has 37 non-disasm stage files');
  let sharedIdentical = true;
  for (const rel of nonDisasmPaths) {
    const fullHash = fullManifest.files.find((entry) => entry.path === rel)?.sha256;
    const fastHash = fastManifestA.files.find((entry) => entry.path === rel)?.sha256;
    if (fullHash !== fastHash) sharedIdentical = false;
  }
  ok(sharedIdentical, 'non-disasm file hashes identical between skip-disasm and full manifests');
  eqJson(
    {
      banks: fullManifest.metrics.banks,
      prgAudit: fullManifest.metrics.prgAudit,
      chr: fullManifest.metrics.chr,
      scan: fullManifest.metrics.scan,
      palette: fullManifest.palette,
      rom: fullManifest.rom,
    },
    {
      banks: fastManifestA.metrics.banks,
      prgAudit: fastManifestA.metrics.prgAudit,
      chr: fastManifestA.metrics.chr,
      scan: fastManifestA.metrics.scan,
      palette: fastManifestA.palette,
      rom: fastManifestA.rom,
    },
    'full and skip-disasm manifests agree on ROM/palette/bank/CHR/scan metrics',
  );

  // Explicit --rom PATH works even when PUNCHOUT_ROM env points elsewhere; the
  // child disasm process must receive the resolved --rom via PUNCHOUT_ROM.
  const customRomDir = path.join(tmpRoot, 'custom-rom-src');
  fs.mkdirSync(customRomDir, { recursive: true });
  const customRomPath = path.join(customRomDir, path.basename(DEFAULT_ROM_PATH));
  fs.copyFileSync(DEFAULT_ROM_PATH, customRomPath);
  const customOutDir = path.join(tmpRoot, 'custom-out');
  const customRun = runCli(['--out', customOutDir, '--rom', customRomPath], {
    env: { ...process.env, PUNCHOUT_ROM: path.join(tmpRoot, 'bogus-env-rom.nes') },
  });
  eq(customRun.status, 0, 'explicit --rom full run exits 0 even with bogus PUNCHOUT_ROM env');
  eq(customRun.stderr.trim(), '', 'explicit --rom full run writes no stderr');
  const customManifest = JSON.parse(fs.readFileSync(path.join(customOutDir, MANIFEST_FILE_NAME), 'utf8'));
  checkManifestAgainstDisk(customOutDir, customManifest, 'explicit --rom run', { expectedFileCount: 71 });
  eq(customManifest.rom.fileName, path.basename(DEFAULT_ROM_PATH), 'explicit --rom manifest fileName');
  eqJson(customManifest.metrics.disasm, fullManifest.metrics.disasm, 'explicit --rom disasm metrics match full run');
  // With the same basename, disasm outputs are deterministic and identical;
  // only analysis/rom-info.json records the absolute ROM path and may differ.
  const customByPath = new Map(customManifest.files.map((entry) => [entry.path, entry.sha256]));
  let customSharedOk = true;
  for (const entry of fullManifest.files) {
    if (entry.path === 'analysis/rom-info.json') continue;
    if (customByPath.get(entry.path) !== entry.sha256) customSharedOk = false;
  }
  ok(customSharedOk, 'explicit --rom run outputs match default full run except rom-info.json path field');

  // --verify-only passes on full output, then catches tampering and missing files.
  const verifyFull = runCli(['--out', fullDir, '--verify-only']);
  eq(verifyFull.status, 0, '--verify-only exits 0 on valid full output');
  eq(verifyFull.stderr.trim(), '', '--verify-only full output writes no stderr');
  includes(verifyFull.stdout, 'Verified ', '--verify-only full prints success');
  includes(verifyFull.stdout, '71 files', '--verify-only full reports 71 files');
  includes(verifyFull.stdout, sha256(Buffer.from(fullText, 'utf8')), '--verify-only full reports manifest sha');

  const tamperTarget = path.join(fullDir, 'analysis', 'scan-report.md');
  fs.appendFileSync(tamperTarget, 'tamper');
  const verifyTampered = runCli(['--out', fullDir, '--verify-only']);
  eq(verifyTampered.status, 1, '--verify-only exits 1 on tampered file');
  includes(verifyTampered.stderr, 'Size mismatch for analysis/scan-report.md', '--verify-only reports size mismatch');
  includes(verifyTampered.stderr, 'SHA-256 mismatch for analysis/scan-report.md', '--verify-only reports sha mismatch');

  fs.rmSync(tamperTarget);
  const verifyMissing = runCli(['--out', fullDir, '--verify-only']);
  eq(verifyMissing.status, 1, '--verify-only exits 1 on missing file');
  includes(verifyMissing.stderr, 'Missing file: analysis/scan-report.md', '--verify-only reports missing file');

  // -------------------------------------------------------------------------
  // E. Bad arguments / bad ROMs / missing manifest fail clearly and cleanly.
  // -------------------------------------------------------------------------
  const badOutDir = path.join(tmpRoot, 'bad-missing-rom');
  const missingRomPath = path.join(tmpRoot, 'does-not-exist.nes');
  const badMissing = runCli(['--out', badOutDir, '--rom', missingRomPath, '--skip-disasm']);
  eq(badMissing.status, 1, 'missing ROM exits 1');
  includes(badMissing.stderr, 'extract-punchout:', 'missing ROM error has CLI prefix');
  includes(badMissing.stderr, 'Could not read Punch-Out ROM', 'missing ROM error is clear');
  includes(badMissing.stderr, 'does-not-exist.nes', 'missing ROM error names path');
  ok(!fs.existsSync(badOutDir), 'missing ROM does not create output directory');

  const garbageRomPath = path.join(tmpRoot, 'garbage.nes');
  fs.writeFileSync(garbageRomPath, Buffer.from('this is definitely not an NES ROM file!!', 'utf8'));
  const badOutDir2 = path.join(tmpRoot, 'bad-garbage-rom');
  const badGarbage = runCli(['--out', badOutDir2, '--rom', garbageRomPath, '--skip-disasm']);
  eq(badGarbage.status, 1, 'non-iNES ROM exits 1');
  includes(badGarbage.stderr, 'extract-punchout:', 'non-iNES ROM error has CLI prefix');
  includes(badGarbage.stderr, 'Not an iNES ROM', 'non-iNES ROM error is clear');
  ok(!fs.existsSync(badOutDir2), 'non-iNES ROM does not create output directory');

  const badArg = runCli(['--bogus']);
  eq(badArg.status, 1, 'unknown argument exits 1');
  includes(badArg.stderr, 'Unknown argument "--bogus"', 'unknown argument error is clear');

  const badOutValue = runCli(['--out']);
  eq(badOutValue.status, 1, '--out without value exits 1');
  includes(badOutValue.stderr, '--out requires a directory argument', '--out missing value error is clear');

  const badRomValue = runCli(['--rom']);
  eq(badRomValue.status, 1, '--rom without value exits 1');
  includes(badRomValue.stderr, '--rom requires a path argument', '--rom missing value error is clear');

  const emptyVerifyDir = path.join(tmpRoot, 'empty-verify');
  fs.mkdirSync(emptyVerifyDir, { recursive: true });
  const verifyMissingManifest = runCli(['--out', emptyVerifyDir, '--verify-only']);
  eq(verifyMissingManifest.status, 1, '--verify-only with missing manifest exits 1');
  includes(verifyMissingManifest.stderr, 'Manifest not found', '--verify-only missing manifest error is clear');

  // Real ROM path fixture check: default ROM exists (for clear context).
  ok(typeof DEFAULT_ROM_PATH === 'string' && DEFAULT_ROM_PATH.length > 0, 'DEFAULT_ROM_PATH exported');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`Punch-Out extraction orchestrator: ${failures.length} failure(s) out of ${checks} checks`);
  for (const failure of failures) console.error(`  FAIL: ${failure}`);
  process.exit(1);
}
console.log(`Punch-Out extraction orchestrator: ${checks} checks passed`);
