#!/usr/bin/env node
// Deterministic Punch-Out CHR extractor CLI.
//
// Regenerates punchout-assets/chr/ (manifest.json + bank-00.png..bank-31.png)
// from the verified Rev 1 ROM. Repeat runs are byte-identical.
//
// Usage: node tools/punchout/extract-chr.mjs [--out <dir>] [--rom <path>]

import path from 'node:path';
import { loadRom, DEFAULT_ROM_PATH } from './rom.mjs';
import {
  extractChrAssets,
  writeChrAssets,
  DEFAULT_CHR_OUT_DIR,
  CHR_BANKS,
  TILES_PER_BANK,
} from './chr.mjs';

function parseArgs(argv) {
  const options = { outDir: DEFAULT_CHR_OUT_DIR, romPath: DEFAULT_ROM_PATH };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out requires a directory argument');
      options.outDir = path.resolve(value);
    } else if (arg === '--rom') {
      const value = argv[++i];
      if (!value) throw new Error('--rom requires a file path argument');
      options.romPath = value;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node tools/punchout/extract-chr.mjs [--out <dir>] [--rom <path>]');
    return 0;
  }
  const rom = loadRom(options.romPath);
  const extraction = extractChrAssets(rom);
  const written = writeChrAssets(extraction, options.outDir);
  const { manifest } = extraction;
  const { totals, banks } = manifest;

  const uniqueCounts = banks.map((bank) => bank.uniqueTiles);
  const minUnique = Math.min(...uniqueCounts);
  const maxUnique = Math.max(...uniqueCounts);
  const minBanks = banks.filter((bank) => bank.uniqueTiles === minUnique).map((bank) => bank.bank);
  const maxBanks = banks.filter((bank) => bank.uniqueTiles === maxUnique).map((bank) => bank.bank);
  const zeroBanks = banks.filter((bank) => bank.zeroTiles === 0).length;

  console.log('Punch-Out CHR extraction');
  console.log(`ROM: ${manifest.rom.fileName}`);
  console.log(`ROM SHA-1: ${manifest.rom.sha1}`);
  console.log(`ROM SHA-256: ${manifest.rom.sha256}`);
  console.log(`CHR SHA-256: ${manifest.rom.chrSha256}`);
  console.log(`Output directory: ${written.outDir}`);
  console.log(`CHR banks: ${totals.banks} (${CHR_BANKS} x ${TILES_PER_BANK} tiles = ${totals.totalSlots} slots)`);
  console.log(`Unique tiles: ${totals.uniqueTiles} (duplicate slots: ${totals.duplicateSlots})`);
  console.log(`Zero-tile slots: ${totals.zeroTileSlots} (zero tile present: ${totals.zeroTileUnique === 1 ? 'yes' : 'no'})`);
  console.log(`Unique tiles per bank: min ${minUnique} (bank ${minBanks.join(',')}), max ${maxUnique} (bank ${maxBanks.join(',')})`);
  console.log(`Banks without zero tiles: ${zeroBanks}`);
  console.log(`PNG files: ${extraction.bankPngs.length} (${manifest.sheet.width}x${manifest.sheet.height} each)`);
  console.log(`Files written: ${written.files.length}`);
  console.log(`Manifest SHA-256: ${written.manifestSha256}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`extract-chr failed: ${error.message}`);
  process.exitCode = 1;
}
