#!/usr/bin/env node
/* Build the Stage 6/7 Bob-omb Battlefield playable artifacts.
 *
 * Reads the frozen Stage 0-5 map artifacts (`bobomb_map.manifest.json`,
 * `bobomb_map.bsrom`) plus the SM64 decomp/ROM for Stage 7 prop models,
 * medium-poly Mario, and Tier 2 entity assets, and writes:
 *   bobomb_play.bs             playable generated Bscript
 *   bobomb_play.bsrom          10-bank ROM: frozen 0-3 + prop 4-5 + Mario 6-7 + entities 8-9
 *   bobomb_props_view.bs       static overview renderer for live prop checks
 *   bobomb_props_warp_view.bs  close-up renderer for the warp marker
 *   bobomb_entities_view.bs    isolated Tier 2 entity showcase renderer
 *   bobomb_play.manifest.json  play metadata / hashes / slots / budgets
 *   bobomb_reachability.json   red-coin / mountain / bridge / fall route proof
 *
 * The frozen map manifest, BSROM and Stage 3-5 scripts are never modified.
 *
 * Usage:
 *   node tools/build-bobomb-play.mjs [--assets dir] [--out dir] [--decomp dir]
 *                                    [--rom file] [--quiet] [--json]
 */
'use strict';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ASSETS_DIR,
  generateBobombPlay,
} from './sm64/profiles/bobomb-stage6.mjs';

function parseArgs(argv) {
  const opts = { assetsDir: DEFAULT_ASSETS_DIR, outDir: null, decompDir: null, romPath: null, quiet: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--assets') opts.assetsDir = path.resolve(argv[++i]);
    else if (arg === '--out') opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--decomp') opts.decompDir = path.resolve(argv[++i]);
    else if (arg === '--rom') opts.romPath = path.resolve(argv[++i]);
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
  --assets <dir>   frozen map asset folder (default: ${DEFAULT_ASSETS_DIR})
  --out <dir>      output folder for play artifacts (default: --assets)
  --decomp <dir>   SM64 decomp folder for actor prop assets (default: J:/thesloppening/sm64-master)
  --rom <file>     supplied US ROM (default: <decomp>/Super Mario 64 (USA).z64)
  --quiet          print less
  --json           print the play manifest as JSON
`);
    return;
  }
  try {
    const res = await generateBobombPlay({
      assetsDir: opts.assetsDir,
      outDir: opts.outDir || opts.assetsDir,
      decompDir: opts.decompDir || undefined,
      romPath: opts.romPath || undefined,
    });
    if (opts.json) {
      console.log(JSON.stringify(res.playManifest, null, 2));
      return;
    }
    if (!opts.quiet) {
      const m = res.playManifest;
      const r = res.reachability;
      console.log('Bob-omb Battlefield Stage 7 Tier 2 play build');
      console.log(`  script: ${m.script.file} (${m.script.scriptBytes} B source, ${m.script.compiledBytes} B compiled, sha256 ${m.script.sha256.slice(0, 16)}...)`);
      console.log(`  bases: payload ${m.bases.payloadBase}, collision ${m.bases.collisionBase}, spawn ${m.bases.spawnBase}, prop ${m.bases.propBase}, player ${m.bases.playerGeomBase}, entity ${m.bases.entityDataBase}, mesh data ${m.bases.meshDataBase}`);
      console.log(`  RAM: required ${m.budget.requiredBytes}/65536 B (headroom ${m.budget.headroomBytes}); mesh tables ${m.budget.meshBytes} B; prop package ${m.budget.propBytes} B; entity data ${m.budget.entityDataBytes} B; prop textures ${m.budget.propTextureBytes} B; entity textures ${m.budget.entityTextureBytes} B`);
      console.log(`  BSROM: ${m.bsrom.file} (${m.bsrom.bytes} B, ${m.bsrom.banks} banks, sha256 ${m.bsrom.sha256.slice(0, 16)}...)`);
      console.log(`  props: seesaw_platform (dataset 4 + slot 19), checkerboard_lift (slot ${m.props.checkerboard_lift.meshSlot}), cannon_launcher (slot ${m.props.cannon_launcher.meshSlot})`);
      console.log(`         trees ${m.props.bubble_trees.count} (slots ${m.props.bubble_trees.runtimeSlots.join(',')}), signs ${m.props.signposts.count} (slots ${m.props.signposts.runtimeSlots.join(',')}), warps ${m.props.warp_nodes.count} (slot ${m.props.warp_nodes.runtimeSlot}), gate slot ${m.props.chain_chomp_gate.runtimeSlot}, grate slot ${m.props.grate_door.runtimeSlot}; slots ${m.slots.used}/${m.slots.limit}`);
      console.log(`  entities: yellow coins ${m.entities.tables.yellowCoin.count}, red coins ${m.entities.tables.redCoin.count}, bob-ombs ${m.entities.tables.bobomb.count}, goombas ${m.entities.tables.goomba.count}, boxes ${m.entities.tables.breakableBox.count}, 1-up ${m.entities.tables.oneUp.count}, heart ${m.entities.tables.heart.count}, star ${m.entities.tables.star.count}; slot ${m.slots.entityRuntime[0]} dynamic`);
      console.log(`  routes: ${r.validation.allOk ? 'all valid' : 'FAILED'} (${r.routes.redCoins.length} red coins, mountain, bridge, fall)`);
      console.log(`  output: ${res.paths.play}`);
      console.log(`          ${res.paths.manifest}`);
      console.log(`          ${res.paths.reachability}`);
      console.log(`          ${res.paths.bsrom}`);
      console.log(`          ${res.paths.propsView}`);
      console.log(`          ${res.paths.propsWarpView}`);
      console.log(`          ${res.paths.entitiesView}`);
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
