#!/usr/bin/env node
/* Inside the Castle area 1 (lobby) static-render profile CLI.
 *
 * Generates deterministic BSROM + Bscript + manifest for the castle lobby geo
 * branch castle_geo_000F30. Static geometry/textures only: no collision or
 * spawn export.
 *
 * Usage:
 *   node tools/import-castle-lobby.mjs [--out dir] [--decomp dir] [--rom file] [--quiet]
 */
'use strict';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DECOMP,
  DEFAULT_OUT,
  generateCastleLobby,
} from './sm64/profiles/castle-lobby.mjs';

export * from './sm64/profiles/castle-lobby.mjs';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') opts.outDir = argv[++i];
    else if (arg === '--decomp') opts.decompDir = argv[++i];
    else if (arg === '--rom') opts.romPath = argv[++i];
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Usage: node tools/import-castle-lobby.mjs [options]

Options:
  --out <dir>      output directory (default: ${DEFAULT_OUT})
  --decomp <dir>   SM64 decomp root (default: ${DEFAULT_DECOMP})
  --rom <file>     supplied US ROM (default: <decomp>/Super Mario 64 (USA).z64)
  --quiet          print less
`);
    } else {
      await generateCastleLobby(opts);
    }
  } catch (err) {
    console.error('import-castle-lobby failed: ' + (err && err.message ? err.message : err));
    if (process.env.DEBUG) console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}
