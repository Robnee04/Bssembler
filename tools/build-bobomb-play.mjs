#!/usr/bin/env node
/* Build the Stage 6 Bob-omb Battlefield playable artifacts (Slice 2).
 *
 * Reads the frozen Stage 0-5 map artifacts (`bobomb_map.manifest.json`,
 * `bobomb_map.bsrom`) and writes:
 *   bobomb_play.bs             playable generated Bscript
 *   bobomb_play.manifest.json  Stage 6 play metadata / hashes / budgets
 *   bobomb_reachability.json   red-coin / mountain / bridge / fall route proof
 *
 * The frozen map manifest, BSROM and Stage 3-5 scripts are never modified.
 *
 * Usage:
 *   node tools/build-bobomb-play.mjs [--assets dir] [--out dir] [--quiet]
 */
'use strict';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ASSETS_DIR,
  generateBobombPlay,
} from './sm64/profiles/bobomb-stage6.mjs';

function parseArgs(argv) {
  const opts = { assetsDir: DEFAULT_ASSETS_DIR, outDir: null, quiet: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--assets') opts.assetsDir = path.resolve(argv[++i]);
    else if (arg === '--out') opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (opts.help) {
    console.log(`Usage: node tools/build-bobomb-play.mjs [options]

Options:
  --assets <dir>   frozen frozen map asset folder (default: ${DEFAULT_ASSETS_DIR})
  --out <dir>      output folder for play artifacts (default: --assets)
  --quiet          print less
  --json           print the play manifest as JSON
`);
    return;
  }
  try {
    const res = await generateBobombPlay({
      assetsDir: opts.assetsDir,
      outDir: opts.outDir || opts.assetsDir,
    });
    if (opts.json) {
      console.log(JSON.stringify(res.playManifest, null, 2));
      return;
    }
    if (!opts.quiet) {
      const m = res.playManifest;
      const r = res.reachability;
      console.log('Bob-omb Battlefield Stage 6 play build');
      console.log(`  script: ${m.script.file} (${m.script.scriptBytes} B source, ${m.script.compiledBytes} B compiled, sha256 ${m.script.sha256.slice(0, 16)}...)`);
      console.log(`  bases: payload ${m.bases.payloadBase}, collision ${m.bases.collisionBase}, spawn ${m.bases.spawnBase}, mesh data ${m.bases.meshDataBase}`);
      console.log(`  RAM: required ${m.budget.requiredBytes}/65536 B (headroom ${m.budget.headroomBytes}); mesh tables ${m.budget.meshBytes} B`);
      console.log(`  props: seesaw_platform (dataset 4 + slot 19), checkerboard_lift (slot ${m.props.checkerboard_lift.meshSlot}), cannon_launcher (slot ${m.props.cannon_launcher.meshSlot})`);
      console.log(`  routes: ${r.validation.allOk ? 'all valid' : 'FAILED'} (${r.routes.redCoins.length} red coins, mountain, bridge, fall)`);
      console.log(`  output: ${res.paths.play}`);
      console.log(`          ${res.paths.manifest}`);
      console.log(`          ${res.paths.reachability}`);
    }
  } catch (err) {
    console.error('build-bobomb-play failed: ' + (err && err.message ? err.message : err));
    if (process.env.DEBUG && err && err.stack) console.error(err.stack);
    process.exitCode = 1;
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) main();

export { parseArgs, main };
