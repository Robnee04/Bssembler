#!/usr/bin/env node
/* Static-collision reachability check / route proof for Bob-omb Stage 6.
 *
 * Computes the deterministic route graph from the frozen collision package and
 * the pure-JS gameplay simulator, verifies all 8 red coins, the mountain climb,
 * bridge crossing and fall-out respawn, and reports which props are required.
 *
 * Usage:
 *   node tools/check-bobomb-reachability.mjs [--assets dir] [--json] [--out file]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ASSETS_DIR,
  DEFAULT_REACHABILITY_FILE,
  generateBobombReachability,
} from './sm64/profiles/bobomb-stage6.mjs';

function parseArgs(argv) {
  const opts = { assetsDir: DEFAULT_ASSETS_DIR, json: false, out: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--assets') opts.assetsDir = path.resolve(argv[++i]);
    else if (arg === '--json') opts.json = true;
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (opts.help) {
    console.log(`Usage: node tools/check-bobomb-reachability.mjs [options]

Options:
  --assets <dir>   asset folder with frozen map manifest/BSROM (default: ${DEFAULT_ASSETS_DIR})
  --json           print the full reachability JSON
  --out <file>     write the reachability JSON to a file (default: <assets>/${DEFAULT_REACHABILITY_FILE})
`);
    return;
  }
  try {
    const result = generateBobombReachability({ assetsDir: opts.assetsDir });
    const outPath = opts.out || path.join(opts.assetsDir, DEFAULT_REACHABILITY_FILE);
    if (opts.out) fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Bob-omb Battlefield reachability: ${result.validation.allOk ? 'PASS' : 'FAIL'}`);
      for (const c of result.redCoins) {
        const v = c.validation || {};
        console.log(`  ${c.name}: ${v.ok ? 'reachable' : 'FAIL'} (final=${JSON.stringify(v.final)}, dist=${v.targetDist}, dy=${v.verticalDiff})`);
      }
      for (const name of ['mountain', 'bridge', 'fall']) {
        const r = result.routes[name];
        console.log(`  ${name}: ${r.validation.ok ? 'reachable' : 'FAIL'} (${r.waypoints.length} waypoints, ${r.validation.frames} frames, final=${JSON.stringify(r.validation.final)})`);
      }
      console.log('  required props: ' + Object.entries(result.propRequirements)
        .filter(([, v]) => v.required).map(([k]) => k).join(', '));
      if (opts.out) console.log(`  wrote ${outPath}`);
    }
    if (!result.validation.allOk) process.exitCode = 1;
  } catch (err) {
    console.error('check-bobomb-reachability failed: ' + (err && err.message ? err.message : err));
    if (process.env.DEBUG && err && err.stack) console.error(err.stack);
    process.exitCode = 1;
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) main();

export { parseArgs, main, generateBobombReachability };
