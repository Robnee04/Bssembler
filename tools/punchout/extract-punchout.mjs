#!/usr/bin/env node
// Unified deterministic Punch-Out NES Rev 1 extraction entrypoint.
//
// Orchestrates the Stage 1 extraction stages:
//   1. ROM info + PRG/CHR bank audit  -> analysis/rom-info.json, analysis/prg-bank-audit.json
//   2. CHR bank contact sheets        -> chr/manifest.json, chr/bank-00.png..bank-31.png
//   3. ROM reconnaissance scan        -> analysis/scan.json, analysis/scan-report.md
//   4. 6502 disassembly               -> disasm/fixed-bank.{asm,json}, disasm/bank-00..15.{asm,json}
//      (fixed-bank recursive + linear banks 0-15; skipped with --skip-disasm)
//
// Then writes punchout-assets/manifest.json (or OUT/manifest.json) with ROM
// identity, frozen palette checksums, stage inventory (relative path, byte
// size, SHA-256) and metrics. The manifest is deterministic: sorted paths,
// 2-space JSON, LF, no timestamps or durations. Repeat runs are byte-identical.
//
// Usage: node tools/punchout/extract-punchout.mjs [options]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRom, DEFAULT_ROM_PATH } from './rom.mjs';
import {
  buildRomInfo,
  buildBankAudit,
  INFO_FILE_NAME,
  AUDIT_FILE_NAME,
} from './rom-info.mjs';
import {
  extractChrAssets,
  writeChrAssets,
  CHR_BANKS,
} from './chr.mjs';
import {
  scanRom,
  writeScanOutputs,
  DEFAULT_MIN_STRING,
  DEFAULT_MIN_POINTERS,
} from './rom-scan.mjs';
import {
  NES_PALETTE_HEX,
  NES_PALETTE_RGB,
  paletteTableHex,
} from './palette.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'punchout-assets');
export const MANIFEST_FILE_NAME = 'manifest.json';
export const MANIFEST_SCHEMA = 'punchout-extraction-manifest';
export const MANIFEST_VERSION = 1;
export const GENERATOR_REL_PATH = 'tools/punchout/extract-punchout.mjs';

const DISASM_CLI_PATH = path.join(MODULE_DIR, 'disasm-cli.mjs');
const PRG_BANK_COUNT = 16;
const PRG_FIXED_BANK_COUNT = 3;
const PRG_SWITCHABLE_BANK_COUNT = PRG_BANK_COUNT - PRG_FIXED_BANK_COUNT;

export const USAGE = `Usage: node tools/punchout/extract-punchout.mjs [options]

Deterministic Punch-Out NES Rev 1 Stage 1 extraction orchestrator.

Options:
  --rom PATH        Input ROM path (default: PUNCHOUT_ROM env or frozen Rev 1 path)
  --out DIR         Output root directory (default: punchout-assets under repo root)
  --skip-disasm     Skip the 6502 disassembly stage (fast mode; disasm stage is
                    recorded as skipped in the manifest and no disasm files are
                    inventoried)
  --verify-only     Verify an existing OUT/manifest.json and all listed files
                    (byte sizes + SHA-256) without regenerating anything
  --help, -h        Show this help and exit

Outputs (under OUT):
  manifest.json                  Unified deterministic manifest
  analysis/rom-info.json         ROM identity, hashes, header parse, vectors
  analysis/prg-bank-audit.json   PRG/CHR bank hashes + heuristic bank audit
  analysis/scan.json             Full ROM scan data
  analysis/scan-report.md        Human-readable scan report
  chr/manifest.json              CHR extraction manifest
  chr/bank-00.png..bank-31.png   CHR contact sheets (256x256)
  disasm/fixed-bank.{asm,json}   Recursive fixed-window disassembly (unless --skip-disasm)
  disasm/bank-00..15.{asm,json}  Linear per-bank disassembly (unless --skip-disasm)
`;

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function roundMs(nanoseconds) {
  return Number(nanoseconds) / 1e6;
}

function nowNs() {
  return process.hrtime.bigint();
}

function elapsedMs(startNs) {
  return Number(nowNs() - startNs) / 1e6;
}

function formatMs(ms) {
  return `${ms.toFixed(1)} ms`;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** SHA-256 + byte size for one file. Throws a clear error if unreadable. */
export function hashFile(filePath) {
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (error) {
    throw new Error(`Could not read generated file "${filePath}": ${error.message}`);
  }
  return { size: buffer.length, sha256: sha256Hex(buffer) };
}

/** Write deterministic pretty JSON (2 spaces + trailing LF, UTF-8). */
export function writeJsonFile(filePath, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
  return { bytes: Buffer.byteLength(text, 'utf8'), text };
}

/** Serialize the unified manifest deterministically (2-space JSON, LF). */
export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * Build the sorted file inventory for the given relative POSIX paths.
 * Returns { files: [{path,size,sha256}], count, totalBytes }.
 */
export function buildFileInventory(outDir, relativePaths) {
  const resolvedOutDir = path.resolve(outDir);
  const uniquePaths = [...new Set(relativePaths)].sort(compareStrings);
  const files = [];
  let totalBytes = 0;
  for (const relPath of uniquePaths) {
    if (
      typeof relPath !== 'string' ||
      !relPath ||
      path.isAbsolute(relPath) ||
      relPath.includes('\\') ||
      relPath.split('/').some((segment) => segment === '..' || segment === '')
    ) {
      throw new Error(`Invalid inventory path: ${JSON.stringify(relPath)}`);
    }
    const absolutePath = path.join(resolvedOutDir, ...relPath.split('/'));
    const { size, sha256 } = hashFile(absolutePath);
    files.push({ path: relPath, size, sha256 });
    totalBytes += size;
  }
  return { files, count: files.length, totalBytes };
}

/** Frozen palette identity checksums (deterministic canonical strings). */
export function buildPaletteMetadata() {
  const hexTable = paletteTableHex();
  const rgbTable = NES_PALETTE_RGB.map((rgb) => rgb.join(',')).join(';');
  return {
    source: 'tools/punchout/palette.mjs',
    entries: NES_PALETTE_HEX.length,
    hexTableFormat: 'NES_PALETTE_HEX comma-separated lowercase #rrggbb',
    rgbTableFormat: 'NES_PALETTE_RGB semicolon-separated r,g,b',
    hexTableSha256: sha256Hex(Buffer.from(hexTable, 'utf8')),
    rgbTableSha256: sha256Hex(Buffer.from(rgbTable, 'utf8')),
  };
}

function buildScanMetrics(scan) {
  const summary = scan.strings.summary;
  const ptr = scan.pointerCandidates.summary;
  return {
    minString: scan.options.minString,
    minPointers: scan.options.minPointers,
    distinctStrings: summary.distinctCount,
    distinctStringsAtLeast5: summary.distinctAtLeast5,
    stringOccurrences: summary.occurrenceCount,
    stringOccurrenceBytes: summary.totalOccurrenceBytes,
    pointerCandidates: ptr.candidateCount,
    pointerCandidateTargets: ptr.candidateTargetCount,
    paletteLikeCandidates: scan.paletteLikeCandidates.summary.candidateCount,
  };
}

function buildChrMetrics(chrManifest) {
  const totals = chrManifest.totals;
  return {
    banks: totals.banks,
    tilesPerBank: totals.tilesPerBank,
    slots: totals.totalSlots,
    uniqueTiles: totals.uniqueTiles,
    duplicateSlots: totals.duplicateSlots,
    zeroTileSlots: totals.zeroTileSlots,
    zeroTileUnique: totals.zeroTileUnique,
  };
}

function readJsonFile(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`Could not read ${label} "${filePath}": ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Could not parse ${label} "${filePath}": ${error.message}`);
  }
}

function runDisasmCli(args, romPathAbsolute) {
  const result = spawnSync(process.execPath, [DISASM_CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, PUNCHOUT_ROM: romPathAbsolute },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`Failed to launch disasm-cli: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(
      `disasm-cli failed (exit ${result.status}) for args [${args.join(' ')}]` +
        (detail ? `: ${detail}` : ''),
    );
  }
  return result.stdout;
}

/** Build disassembly metrics from the generated fixed-bank and per-bank JSON. */
export function buildDisasmMetrics(disasmDir) {
  const resolvedDir = path.resolve(disasmDir);
  const fixedDoc = readJsonFile(path.join(resolvedDir, 'fixed-bank.json'), 'fixed-bank disassembly');
  const fc = fixedDoc.coverage;
  const fixed = {
    mode: fixedDoc.mode,
    verified: fixedDoc.verified,
    base: fixedDoc.target.base,
    windowStart: fixedDoc.window.start,
    windowEnd: fixedDoc.window.end,
    instructions: fc.instructionCount,
    codeInstructions: fc.codeInstructionCount,
    dataInstructions: fc.dataInstructionCount,
    labels: fc.labelCount,
    xrefs: fc.xrefCount,
    conflicts: fc.conflictCount,
    outOfWindowXrefs: fc.outOfWindowXrefCount,
    indirectJumps: fc.indirectJumpCount,
    codeBytes: fc.codeBytes,
    dataBytes: fc.dataBytes,
    totalBytes: fc.totalBytes,
    codePercent: fc.codePercent,
  };

  const perBank = [];
  let totalInstructions = 0;
  let totalLabels = 0;
  let totalXrefs = 0;
  let totalConflicts = 0;
  for (let bank = 0; bank < PRG_BANK_COUNT; bank++) {
    const name = `bank-${pad2(bank)}`;
    const doc = readJsonFile(path.join(resolvedDir, `${name}.json`), `${name} disassembly`);
    const c = doc.coverage;
    perBank.push({
      bank,
      mode: doc.mode,
      verified: doc.verified,
      base: doc.target.base,
      instructions: c.instructionCount,
      labels: c.labelCount,
      xrefs: c.xrefCount,
      conflicts: c.conflictCount,
    });
    totalInstructions += c.instructionCount;
    totalLabels += c.labelCount;
    totalXrefs += c.xrefCount;
    totalConflicts += c.conflictCount;
  }

  return {
    skipped: false,
    fixed,
    banks: {
      count: perBank.length,
      totalInstructions,
      totalLabels,
      totalXrefs,
      totalConflicts,
      perBank,
    },
  };
}

/**
 * Compose the unified manifest object from stage results.
 * Pure/deterministic: no timestamps, paths are relative POSIX paths and sorted.
 */
export function composeManifest({
  romInfo,
  bankAudit,
  chrManifest,
  scan,
  disasmMetrics,
  stageOutputs,
  inventory,
  disasmSkipped = false,
}) {
  const info = romInfo;
  const rom = {
    fileName: info.rom.fileName,
    fileSize: info.rom.fileSize,
    format: info.rom.format,
    mapper: info.rom.mapper,
    submapper: info.rom.submapper,
    mirroring: info.rom.mirroring,
    prgSize: info.rom.prgSize,
    chrSize: info.rom.chrSize,
    prgBanks: info.rom.prgBanks,
    chrBanks: info.rom.chrBanks,
    prgBankSize: info.rom.prgBankSize,
    chrBankSize: info.rom.chrBankSize,
    sha1: info.hashes.wholeRom.sha1,
    md5: info.hashes.wholeRom.md5,
    sha256: info.hashes.wholeRom.sha256,
    prgSha256: info.hashes.prgSha256,
    chrSha256: info.hashes.chrSha256,
    vectors: {
      nmi: info.vectors.nmi,
      reset: info.vectors.reset,
      irq: info.vectors.irq,
      vectorTableFileOffset: info.vectors.vectorTableFileOffset,
    },
    identityMatchesExpected: info.identity.matchesExpected,
  };

  const stages = {
    romInfo: {
      status: 'completed',
      outputs: [...stageOutputs.romInfo].sort(compareStrings),
    },
    chr: {
      status: 'completed',
      outputs: [...stageOutputs.chr].sort(compareStrings),
    },
    romScan: {
      status: 'completed',
      outputs: [...stageOutputs.romScan].sort(compareStrings),
    },
    disasm: {
      status: disasmSkipped ? 'skipped' : 'completed',
      outputs: [...stageOutputs.disasm].sort(compareStrings),
    },
  };

  const metrics = {
    banks: {
      prg: info.rom.prgBanks,
      prgSwitchable: PRG_SWITCHABLE_BANK_COUNT,
      prgFixed: PRG_FIXED_BANK_COUNT,
      chr: info.rom.chrBanks,
    },
    prgAudit: {
      banks: bankAudit.totals.prg.banks,
      heuristicOnly: true,
      heuristicClassCounts: bankAudit.totals.prg.heuristicClassCounts,
      zeroBytes: bankAudit.totals.prg.zeroBytes,
      nonzeroBytes: bankAudit.totals.prg.nonzeroBytes,
      trailingZeroBytes: bankAudit.totals.prg.trailingZeroBytes,
    },
    chr: buildChrMetrics(chrManifest),
    disasm: disasmMetrics,
    scan: buildScanMetrics(scan),
    files: {
      count: inventory.count,
      totalBytes: inventory.totalBytes,
      excludesManifest: true,
    },
  };

  return {
    schema: MANIFEST_SCHEMA,
    version: MANIFEST_VERSION,
    generatedBy: GENERATOR_REL_PATH,
    rom,
    palette: buildPaletteMetadata(),
    stages,
    metrics,
    files: inventory.files,
  };
}

function stageSummaryFor(label, status, outputs, filesByPath, ms) {
  let bytes = 0;
  for (const relPath of outputs) {
    bytes += filesByPath.get(relPath).size;
  }
  return {
    label,
    status,
    files: outputs.length,
    bytes,
    ms,
  };
}

/**
 * Run the full extraction pipeline into outDir and write manifest.json.
 * Returns metadata about the run (timings are for display only, never in the manifest).
 */
export function runExtraction({
  romPath = DEFAULT_ROM_PATH,
  outDir = DEFAULT_OUT_DIR,
  skipDisasm = false,
} = {}) {
  const resolvedOutDir = path.resolve(outDir);
  const analysisDir = path.join(resolvedOutDir, 'analysis');
  const chrDir = path.join(resolvedOutDir, 'chr');
  const disasmDir = path.join(resolvedOutDir, 'disasm');

  const startedNs = nowNs();

  // Validate/load before creating output directories so bad ROMs fail cleanly.
  const rom = loadRom(romPath);
  const absoluteRomPath = path.resolve(process.cwd(), romPath);

  // Stage 1: ROM info + bank audit.
  let stageStart = nowNs();
  const romInfo = buildRomInfo(rom);
  const bankAudit = buildBankAudit(rom);
  writeJsonFile(path.join(analysisDir, INFO_FILE_NAME), romInfo);
  writeJsonFile(path.join(analysisDir, AUDIT_FILE_NAME), bankAudit);
  const romInfoMs = elapsedMs(stageStart);
  const romInfoOutputs = [`analysis/${INFO_FILE_NAME}`, `analysis/${AUDIT_FILE_NAME}`];

  // Stage 2: CHR extraction.
  stageStart = nowNs();
  const chrExtraction = extractChrAssets(rom);
  writeChrAssets(chrExtraction, chrDir);
  const chrMs = elapsedMs(stageStart);
  const chrOutputs = [
    'chr/manifest.json',
    ...chrExtraction.bankPngs.map((png) => `chr/${png.fileName}`),
  ];

  // Stage 3: ROM scan.
  stageStart = nowNs();
  const scan = scanRom(rom, {
    minString: DEFAULT_MIN_STRING,
    minPointers: DEFAULT_MIN_POINTERS,
  });
  writeScanOutputs(scan, analysisDir);
  const scanMs = elapsedMs(stageStart);
  const scanOutputs = ['analysis/scan.json', 'analysis/scan-report.md'];

  // Stage 4: disassembly (fixed recursive + linear banks 0-15).
  let disasmOutputs = [];
  let disasmMetrics;
  let disasmMs = 0;
  if (skipDisasm) {
    disasmMetrics = { skipped: true, fixed: null, banks: null };
  } else {
    stageStart = nowNs();
    const fixedPrefix = path.join(disasmDir, 'fixed-bank');
    runDisasmCli(['--out', fixedPrefix], absoluteRomPath);
    for (let bank = 0; bank < PRG_BANK_COUNT; bank++) {
      const name = `bank-${pad2(bank)}`;
      const prefix = path.join(disasmDir, name);
      runDisasmCli(['--bank', String(bank), '--out', prefix], absoluteRomPath);
    }
    disasmOutputs = ['disasm/fixed-bank.asm', 'disasm/fixed-bank.json'];
    for (let bank = 0; bank < PRG_BANK_COUNT; bank++) {
      const name = `bank-${pad2(bank)}`;
      disasmOutputs.push(`disasm/${name}.asm`, `disasm/${name}.json`);
    }
    disasmMetrics = buildDisasmMetrics(disasmDir);
    disasmMs = elapsedMs(stageStart);
  }

  const stageOutputs = {
    romInfo: romInfoOutputs,
    chr: chrOutputs,
    romScan: scanOutputs,
    disasm: disasmOutputs,
  };
  const allOutputs = [
    ...romInfoOutputs,
    ...chrOutputs,
    ...scanOutputs,
    ...disasmOutputs,
  ];
  const inventory = buildFileInventory(resolvedOutDir, allOutputs);
  const filesByPath = new Map(inventory.files.map((entry) => [entry.path, entry]));

  const manifest = composeManifest({
    romInfo,
    bankAudit,
    chrManifest: chrExtraction.manifest,
    scan,
    disasmMetrics,
    stageOutputs,
    inventory,
    disasmSkipped: skipDisasm,
  });
  const manifestText = serializeManifest(manifest);
  const manifestPath = path.join(resolvedOutDir, MANIFEST_FILE_NAME);
  fs.mkdirSync(resolvedOutDir, { recursive: true });
  fs.writeFileSync(manifestPath, manifestText, 'utf8');
  const manifestBytes = Buffer.byteLength(manifestText, 'utf8');
  const manifestSha256 = sha256Hex(Buffer.from(manifestText, 'utf8'));

  const totalMs = elapsedMs(startedNs);
  const stageSummary = [
    stageSummaryFor('rom-info', 'completed', romInfoOutputs, filesByPath, romInfoMs),
    stageSummaryFor('chr', 'completed', chrOutputs, filesByPath, chrMs),
    stageSummaryFor('scan', 'completed', scanOutputs, filesByPath, scanMs),
    stageSummaryFor(
      'disasm',
      skipDisasm ? 'skipped' : 'completed',
      disasmOutputs,
      filesByPath,
      disasmMs,
    ),
  ];

  return {
    outDir: resolvedOutDir,
    manifestPath,
    manifest,
    manifestText,
    manifestBytes,
    manifestSha256,
    inventory,
    stageSummary,
    timings: { romInfoMs, chrMs, scanMs, disasmMs, totalMs },
    info: romInfo,
    audit: bankAudit,
    chrManifest: chrExtraction.manifest,
    scan,
  };
}

/**
 * Verify every file listed in a manifest (relative path, size, SHA-256) and
 * basic manifest structure/stage/metrics consistency. Does not regenerate.
 */
export function verifyManifestFiles(outDir, manifest) {
  const resolvedOutDir = path.resolve(outDir);
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      ok: false,
      errors: ['Manifest root must be a JSON object'],
      filesChecked: 0,
      totalBytes: 0,
    };
  }
  if (manifest.schema !== MANIFEST_SCHEMA) {
    errors.push(
      `Unexpected manifest schema ${JSON.stringify(manifest.schema)} (expected "${MANIFEST_SCHEMA}")`,
    );
  }
  if (manifest.version !== MANIFEST_VERSION) {
    errors.push(
      `Unexpected manifest version ${JSON.stringify(manifest.version)} (expected ${MANIFEST_VERSION})`,
    );
  }
  if (!Array.isArray(manifest.files)) {
    errors.push('Manifest "files" must be an array');
    return { ok: false, errors, filesChecked: 0, totalBytes: 0 };
  }

  const seen = new Set();
  let filesChecked = 0;
  let totalBytes = 0;
  let manifestBytesTotal = 0;
  let entriesValid = true;
  for (let i = 0; i < manifest.files.length; i++) {
    const entry = manifest.files[i];
    if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') {
      errors.push(`files[${i}] must be an object with a string path`);
      entriesValid = false;
      continue;
    }
    const relPath = entry.path;
    if (seen.has(relPath)) {
      errors.push(`Duplicate file entry: ${relPath}`);
      entriesValid = false;
      continue;
    }
    seen.add(relPath);
    if (
      !relPath ||
      path.isAbsolute(relPath) ||
      relPath.includes('\\') ||
      relPath.split('/').some((segment) => segment === '..' || segment === '')
    ) {
      errors.push(`Unsafe or invalid relative file path: ${JSON.stringify(relPath)}`);
      entriesValid = false;
      continue;
    }
    if (typeof entry.size !== 'number' || !Number.isInteger(entry.size) || entry.size < 0) {
      errors.push(`Invalid size for ${relPath}: ${JSON.stringify(entry.size)}`);
      entriesValid = false;
    } else {
      manifestBytesTotal += entry.size;
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      errors.push(`Invalid SHA-256 for ${relPath}: ${JSON.stringify(entry.sha256)}`);
      entriesValid = false;
    }
    const absolutePath = path.join(resolvedOutDir, ...relPath.split('/'));
    let stat;
    try {
      stat = fs.statSync(absolutePath);
    } catch {
      errors.push(`Missing file: ${relPath}`);
      entriesValid = false;
      continue;
    }
    if (!stat.isFile()) {
      errors.push(`Not a regular file: ${relPath}`);
      entriesValid = false;
      continue;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(absolutePath);
    } catch (error) {
      errors.push(`Could not read ${relPath}: ${error.message}`);
      entriesValid = false;
      continue;
    }
    filesChecked++;
    totalBytes += buffer.length;
    if (buffer.length !== entry.size) {
      errors.push(
        `Size mismatch for ${relPath}: manifest ${entry.size}, actual ${buffer.length}`,
      );
    }
    const actualSha = sha256Hex(buffer);
    if (actualSha !== entry.sha256) {
      errors.push(
        `SHA-256 mismatch for ${relPath}: manifest ${entry.sha256}, actual ${actualSha}`,
      );
    }
  }

  if (manifest.stages && typeof manifest.stages === 'object' && !Array.isArray(manifest.stages)) {
    for (const [stageName, stage] of Object.entries(manifest.stages)) {
      if (!stage || typeof stage !== 'object' || !Array.isArray(stage.outputs)) {
        errors.push(`Stage "${stageName}" missing outputs array`);
        continue;
      }
      if (stage.status === 'completed') {
        for (const relPath of stage.outputs) {
          if (!seen.has(relPath)) {
            errors.push(`Stage "${stageName}" output not listed in files: ${relPath}`);
          }
        }
      } else if (stage.status === 'skipped' && stage.outputs.length !== 0) {
        errors.push(`Skipped stage "${stageName}" must have no outputs`);
      }
    }
  } else {
    errors.push('Manifest "stages" must be an object');
  }

  if (manifest.metrics && typeof manifest.metrics === 'object' && manifest.metrics.files) {
    const mf = manifest.metrics.files;
    if (mf.count !== manifest.files.length) {
      errors.push(
        `metrics.files.count ${JSON.stringify(mf.count)} does not match files length ${manifest.files.length}`,
      );
    }
    if (entriesValid && mf.totalBytes !== manifestBytesTotal) {
      errors.push(
        `metrics.files.totalBytes ${JSON.stringify(mf.totalBytes)} does not match sum of file sizes ${manifestBytesTotal}`,
      );
    }
  } else {
    errors.push('Manifest "metrics.files" is missing');
  }

  return {
    ok: errors.length === 0,
    errors,
    filesChecked,
    totalBytes,
  };
}

/** Read OUT/manifest.json and verify it (for --verify-only). */
export function verifyManifestAt(outDir) {
  const resolvedOutDir = path.resolve(outDir);
  const manifestPath = path.join(resolvedOutDir, MANIFEST_FILE_NAME);
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`Manifest not found: ${manifestPath}`],
      manifestPath,
      manifest: null,
      manifestSha256: null,
      filesChecked: 0,
      totalBytes: 0,
    };
  }
  let text;
  try {
    text = fs.readFileSync(manifestPath, 'utf8');
  } catch (error) {
    return {
      ok: false,
      errors: [`Could not read manifest ${manifestPath}: ${error.message}`],
      manifestPath,
      manifest: null,
      manifestSha256: null,
      filesChecked: 0,
      totalBytes: 0,
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      errors: [`Could not parse manifest ${manifestPath}: ${error.message}`],
      manifestPath,
      manifest: null,
      manifestSha256: sha256Hex(Buffer.from(text, 'utf8')),
      filesChecked: 0,
      totalBytes: 0,
    };
  }
  const result = verifyManifestFiles(resolvedOutDir, manifest);
  return {
    ...result,
    manifestPath,
    manifest,
    manifestSha256: sha256Hex(Buffer.from(text, 'utf8')),
  };
}

export function parseArgs(argv) {
  const options = {
    romPath: DEFAULT_ROM_PATH,
    outDir: DEFAULT_OUT_DIR,
    skipDisasm: false,
    verifyOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--skip-disasm') {
      options.skipDisasm = true;
    } else if (arg === '--verify-only') {
      options.verifyOnly = true;
    } else if (arg === '--rom' || arg.startsWith('--rom=')) {
      let value;
      if (arg === '--rom') {
        if (i + 1 >= argv.length) throw new Error('--rom requires a path argument');
        value = argv[++i];
      } else {
        value = arg.slice('--rom='.length);
      }
      if (!value) throw new Error('--rom requires a non-empty path argument');
      options.romPath = value;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      let value;
      if (arg === '--out') {
        if (i + 1 >= argv.length) throw new Error('--out requires a directory argument');
        value = argv[++i];
      } else {
        value = arg.slice('--out='.length);
      }
      if (!value) throw new Error('--out requires a non-empty directory argument');
      options.outDir = path.resolve(process.cwd(), value);
    } else {
      throw new Error(`Unknown argument "${arg}" (try --help)`);
    }
  }
  return options;
}

function formatMetricsLine(metrics) {
  const chr = metrics.chr;
  const scan = metrics.scan;
  const parts = [];
  parts.push(
    `PRG ${metrics.banks.prg} banks (${metrics.banks.prgSwitchable} switchable, ${metrics.banks.prgFixed} fixed)`,
  );
  parts.push(
    `CHR ${chr.banks} banks / ${chr.slots} slots / ${chr.uniqueTiles} unique tiles / ${chr.zeroTileSlots} zero-tile slots`,
  );
  if (metrics.disasm && metrics.disasm.skipped) {
    parts.push('fixed disasm skipped (--skip-disasm)');
  } else {
    const fixed = metrics.disasm.fixed;
    const banks = metrics.disasm.banks;
    parts.push(
      `fixed disasm ${fixed.instructions} instructions / ${fixed.labels} labels / ${fixed.xrefs} xrefs / ${fixed.conflicts} conflicts`,
    );
    parts.push(
      `bank disasm ${banks.count} banks (${banks.totalInstructions} instructions)`,
    );
  }
  parts.push(
    `scan ${scan.distinctStrings} distinct strings (${scan.stringOccurrences} occurrences), ${scan.pointerCandidates} pointer candidates, ${scan.paletteLikeCandidates} palette-like candidates`,
  );
  return parts.join('; ');
}

export function formatSummary(result) {
  const lines = [];
  lines.push('Punch-Out NES Rev 1 extraction');
  const rom = result.manifest.rom;
  lines.push(`ROM: ${rom.fileName} (${rom.fileSize} bytes, sha256 ${rom.sha256})`);
  for (const stage of result.stageSummary) {
    if (stage.status === 'skipped') {
      lines.push(`Stage ${stage.label}: skipped (--skip-disasm)`);
    } else {
      lines.push(
        `Stage ${stage.label}: ${stage.files} files, ${stage.bytes} bytes, ${formatMs(stage.ms)}`,
      );
    }
  }
  lines.push(`Manifest: ${result.manifestPath} (${result.manifestBytes} bytes)`);
  lines.push(`Manifest SHA-256: ${result.manifestSha256}`);
  lines.push(
    `Files: ${result.inventory.count} stage files (excluding manifest), ${result.inventory.totalBytes} bytes`,
  );
  lines.push(`Time: ${formatMs(result.timings.totalMs)}`);
  lines.push(`Metrics: ${formatMetricsLine(result.manifest.metrics)}`);
  return `${lines.join('\n')}\n`;
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`extract-punchout: ${error.message}\n`);
    return 1;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (options.verifyOnly) {
    const result = verifyManifestAt(options.outDir);
    if (!result.ok) {
      process.stderr.write(
        `extract-punchout: manifest verification failed (${result.errors.length} error(s)) for ${result.manifestPath}\n`,
      );
      for (const error of result.errors) {
        process.stderr.write(`extract-punchout:   ${error}\n`);
      }
      return 1;
    }
    process.stdout.write(
      `Verified ${result.manifestPath}: ${result.filesChecked} files, ${result.totalBytes} bytes, manifest SHA-256 ${result.manifestSha256}\n`,
    );
    return 0;
  }
  try {
    const result = runExtraction({
      romPath: options.romPath,
      outDir: options.outDir,
      skipDisasm: options.skipDisasm,
    });
    process.stdout.write(formatSummary(result));
    return 0;
  } catch (error) {
    process.stderr.write(
      `extract-punchout: ${error && error.message ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(process.argv[1]) === selfPath;
  }
}

if (isMainModule()) {
  process.exitCode = main();
}

export default {
  REPO_ROOT,
  DEFAULT_OUT_DIR,
  MANIFEST_FILE_NAME,
  MANIFEST_SCHEMA,
  MANIFEST_VERSION,
  GENERATOR_REL_PATH,
  USAGE,
  hashFile,
  writeJsonFile,
  serializeManifest,
  buildFileInventory,
  buildPaletteMetadata,
  buildDisasmMetrics,
  composeManifest,
  runExtraction,
  verifyManifestFiles,
  verifyManifestAt,
  parseArgs,
  formatSummary,
  main,
};
