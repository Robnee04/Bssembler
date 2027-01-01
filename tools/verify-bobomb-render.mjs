#!/usr/bin/env node
/* Stage 3 live verification for the Bob-omb Battlefield static map renderer.
 *
 * Drives the real Bssembler page through the shared isolated live browser
 * harness (tools/lib/live-harness.mjs):
 * loads bobomb_map.bsrom + bobomb_map.bs (overview) and bobomb_map_spawn.bs
 * (fixed spawn view) into the live emulator, captures 256x256 logical pixels,
 * and checks:
 * - flat water-sky background in the empty corners, real terrain in the center
 * - two-sided alpha map slots 15/16 draw opaque texels with keyed holes
 *   (by diffing against a script with those mesh draws removed)
 * - linear fog blends changed pixels toward its RGB color and is less saturated
 *   than a wrong-unit control (`fog(..., 8, 58)` instead of Q8.8 2149..15000)
 * - runtime state (RUNNING, 64 KB RAM rows, bank 1, JMP frame loop)
 * It also saves deterministic 256x256 logical reference screenshots and
 * verification.json under bobomb-assets/reference/ only when every check passes.
 *
 * Usage:
 *   node tools/verify-bobomb-render.mjs [--url http://127.0.0.1:8000/index.html]
 *                                       [--assets bobomb-assets] [--out bobomb-assets/reference]
 *                                       [--require-browser] [--json]
 *
 * Requires the local web server and a local Chrome/Chromium executable; if no
 * browser is available the tool prints SKIP and exits 0 unless --require-browser.
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLiveHarness, findBrowserExecutable } from './lib/live-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8000/index.html',
    assets: path.join(ROOT, 'bobomb-assets'),
    out: path.join(ROOT, 'bobomb-assets', 'reference'),
    requireBrowser: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') opts.url = argv[++i];
    else if (arg === '--assets') opts.assets = path.resolve(argv[++i]);
    else if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--require-browser') opts.requireBrowser = true;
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
    console.log(`Usage: node tools/verify-bobomb-render.mjs [options]

Options:
  --url <url>         Bssembler page URL (default: http://127.0.0.1:8000/index.html)
  --assets <dir>      Generated asset folder (default: <repo>/bobomb-assets)
  --out <dir>         Reference output folder (default: <repo>/bobomb-assets/reference)
  --require-browser   Fail instead of skipping when no local browser is available
  --json              Print the full verification report as JSON
`);
    return;
  }

  const assetsDir = opts.assets;
  const files = {
    overviewBs: path.join(assetsDir, 'bobomb_map.bs'),
    spawnBs: path.join(assetsDir, 'bobomb_map_spawn.bs'),
    bsrom: path.join(assetsDir, 'bobomb_map.bsrom'),
    manifest: path.join(assetsDir, 'bobomb_map.manifest.json'),
  };
  for (const [name, p] of Object.entries(files)) {
    if (!fs.existsSync(p)) {
      console.error(`Missing ${name}: ${p} (run node tools/import-bobomb-map.mjs first)`);
      process.exit(1);
    }
  }
  const manifest = JSON.parse(fs.readFileSync(files.manifest, 'utf8'));
  const skyKey = manifest.skyColor.join(',');
  const fogColor = manifest.fog.color;
  const assetsRel = path.relative(ROOT, assetsDir).split(path.sep).join('/');
  if (!assetsRel || assetsRel.startsWith('..') || path.isAbsolute(assetsRel)) {
    console.error('--assets must be inside the served repository root (' + ROOT + ')');
    process.exit(1);
  }

  if (!findBrowserExecutable()) {
    const msg = 'SKIP bobomb render verification (no local Chrome/Chromium executable for live harness)';
    if (opts.requireBrowser) {
      console.error(msg.replace('SKIP', 'FAIL'));
      process.exit(1);
    }
    console.log(msg);
    return;
  }

  const checks = [];
  const check = (cond, name, detail) => {
    checks.push({ name, ok: !!cond, ...(detail !== undefined ? { detail } : {}) });
  };

  let harness = null;
  let exitCode = 0;
  try {
    harness = await openLiveHarness({ url: opts.url });
    await harness.backupStorage();
    await harness.loadRom(files.bsrom);

    const overviewSrc = fs.readFileSync(files.overviewBs, 'utf8');
    const spawnSrc = fs.readFileSync(files.spawnBs, 'utf8');
    const skyColor = manifest.skyColor;
    const noSlots = (src, ids) => src.split('\n')
      .filter((line) => !new RegExp('^mesh\\(' + '(?:' + ids + ')' + ',').test(line))
      .join('\n');
    const noFog = (src) => src.split('\n').filter((line) => !/^fog\(/.test(line)).join('\n');
    const wrongUnitFog = (src) => src.replace(/^fog\([^)]*\)/m, 'fog(160, 160, 160, 8, 58)');

    const runChecked = async (label, src) => {
      const run = await harness.runSource(src, { readLog: false });
      if (run.compileError) throw new Error(label + ' compile error: ' + run.compileError);
      return run.state;
    };
    const captureView = async (src) => {
      const state = await runChecked('view', src);
      const captured = await harness.evaluate(async (sky) => {
        const H = window.__bssHarness;
        const data = H.readLogical();
        window.__bssFullData = new Uint8ClampedArray(data);
        return {
          hash: await H.digest(data),
          regions: {
            topLeft: H.regionStats(data, 0, 0, 16, 16, sky),
            topRight: H.regionStats(data, 240, 0, 256, 16, sky),
            bottomLeft: H.regionStats(data, 0, 240, 16, 256, sky),
            bottomRight: H.regionStats(data, 240, 240, 256, 256, sky),
            center: H.regionStats(data, 96, 96, 160, 160, sky),
          },
        };
      }, skyColor);
      return { state, ...captured };
    };
    const variantDiff = async (src, fogColorArg) => {
      await runChecked('variant', src);
      return harness.evaluate((fog) => {
        const H = window.__bssHarness;
        return H.diffInfo(window.__bssFullData, H.readLogical(), fog);
      }, fogColorArg ?? null);
    };

    const out = {};
    for (const [name, src] of [['overview', overviewSrc], ['spawn', spawnSrc]]) {
      const full = await captureView(src);
      const no15 = await variantDiff(noSlots(src, '15'));
      const no16 = await variantDiff(noSlots(src, '16'));
      const noBoth = await variantDiff(noSlots(src, '15|16'));
      const clearFog = await variantDiff(noFog(src), fogColor);
      // Wrong-unit control for overview: raw world units 8..58 (instead of
      // Q8.8 2149..15000) fog almost the whole map, which must differ strongly
      // from the expected render and be closer to the fog color everywhere.
      const overfog = name === 'overview' ? await variantDiff(wrongUnitFog(src), fogColor) : null;
      out[name] = {
        state: full.state,
        hash: full.hash,
        regions: full.regions,
        alpha: { slot15: no15, slot16: no16, both: noBoth },
        fog: clearFog,
        ...(overfog ? { overfog } : {}),
      };
    }

    const loadShot = async (src) => {
      const state = await runChecked('shot', src);
      const png = await harness.captureLogicalPng();
      return {
        state: { run: state.run, fps: state.fps, ram: state.ram, bank: state.bank, cmd: state.cmd },
        png,
      };
    };
    const overviewShot = await loadShot(overviewSrc);
    const spawnShot = await loadShot(spawnSrc);
    const pngInfo = (buf, label) => {
      if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid PNG for ' + label);
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
    };
    const ovPngBuf = overviewShot.png;
    const spPngBuf = spawnShot.png;
    const ovPng = pngInfo(ovPngBuf, 'overview');
    const spPng = pngInfo(spPngBuf, 'spawn');

    const ov = out.overview;
    const sp = out.spawn;
    const ovShots = overviewShot.state;
    const spShots = spawnShot.state;

    for (const [name, view] of [['overview', ov], ['spawn', sp]]) {
      const st = view.state;
      check(!st.err, `${name}: compiles without errors`, st.err || undefined);
      check(st.run === 'RUNNING', `${name}: emulator is running`, st.run);
      check(st.ram === '2048', `${name}: RAM rows 2048 (64 KB)`, st.ram);
      check(st.bank === '1', `${name}: geometry bank 1 selected`, st.bank);
      check(st.cmd === 'JMP', `${name}: frame loop is at JMP`, st.cmd);
      check(st.popupHidden === false, `${name}: emulator popup visible`, st.popupHidden);
      check(Number(st.fps) >= 24, `${name}: render FPS >= 24`, st.fps);
    }

    // Sky corners and terrain center (logical 256x256 regions).
    check(ov.regions.topLeft.unique === 1 && ov.regions.topLeft.sky === ov.regions.topLeft.n && ov.regions.topLeft.top[0][0] === skyKey, 'overview: top-left 16x16 is flat water-sky color', ov.regions.topLeft);
    check(ov.regions.topRight.unique === 1 && ov.regions.topRight.sky === ov.regions.topRight.n, 'overview: top-right 16x16 is flat water-sky color', ov.regions.topRight);
    check(ov.regions.bottomLeft.unique === 1 && ov.regions.bottomLeft.sky === ov.regions.bottomLeft.n, 'overview: bottom-left 16x16 is flat water-sky color', ov.regions.bottomLeft);
    check(ov.regions.bottomRight.unique === 1 && ov.regions.bottomRight.sky === ov.regions.bottomRight.n, 'overview: bottom-right 16x16 is flat water-sky color', ov.regions.bottomRight);
    check(ov.regions.center.nonSky / ov.regions.center.n >= 0.9, 'overview: center 64x64 is terrain (not sky)', ov.regions.center.nonSky + '/' + ov.regions.center.n);

    check(sp.regions.topLeft.unique === 1 && sp.regions.topLeft.sky === sp.regions.topLeft.n && sp.regions.topLeft.top[0][0] === skyKey, 'spawn: top-left 16x16 is flat water-sky color', sp.regions.topLeft);
    check(sp.regions.topRight.unique === 1 && sp.regions.topRight.sky === sp.regions.topRight.n, 'spawn: top-right 16x16 is flat water-sky color', sp.regions.topRight);
    check(sp.regions.bottomLeft.nonSky / sp.regions.bottomLeft.n >= 0.8, 'spawn: bottom-left 16x16 is terrain', sp.regions.bottomLeft.nonSky + '/' + sp.regions.bottomLeft.n);
    check(sp.regions.bottomRight.nonSky / sp.regions.bottomRight.n >= 0.8, 'spawn: bottom-right 16x16 is terrain', sp.regions.bottomRight.nonSky + '/' + sp.regions.bottomRight.n);
    check(sp.regions.center.nonSky / sp.regions.center.n >= 0.5, 'spawn: center 64x64 has terrain', sp.regions.center.nonSky + '/' + sp.regions.center.n);

    // Alpha slots 15/16: two-sided, keyed texels leave holes; diff bboxes define
    // the reference regions for the fence/gate layer in each fixed view.
    const inBox = (bbox, minx, miny, maxx, maxy) => !!bbox && bbox[0] >= minx && bbox[1] >= miny && bbox[2] <= maxx && bbox[3] <= maxy;
    check(ov.alpha.slot15.n > 0 && inBox(ov.alpha.slot15.bbox, 130, 75, 170, 115), 'overview: alpha slot 15 opaque texels inside expected region', ov.alpha.slot15);
    check(ov.alpha.slot15.fill > 0.03 && ov.alpha.slot15.fill < 0.6, 'overview: alpha slot 15 has keyed holes (sparse fill)', ov.alpha.slot15.fill);
    check(ov.alpha.slot16.n > 0 && inBox(ov.alpha.slot16.bbox, 30, 75, 255, 215), 'overview: alpha slot 16 opaque texels inside expected region', ov.alpha.slot16);
    check(ov.alpha.slot16.fill > 0 && ov.alpha.slot16.fill < 0.25, 'overview: alpha slot 16 has keyed holes (sparse fill)', ov.alpha.slot16.fill);
    check(ov.alpha.both.n >= Math.max(ov.alpha.slot15.n, ov.alpha.slot16.n) && ov.alpha.both.n <= ov.alpha.slot15.n + ov.alpha.slot16.n, 'overview: combined alpha diff bounded by slot diffs', ov.alpha.both.n);

    check(sp.alpha.slot15.n > 0 && inBox(sp.alpha.slot15.bbox, 175, 120, 255, 150), 'spawn: alpha slot 15 opaque texels inside expected region', sp.alpha.slot15);
    check(sp.alpha.slot15.fill > 0.2 && sp.alpha.slot15.fill < 0.85, 'spawn: alpha slot 15 has keyed holes (partial fill)', sp.alpha.slot15.fill);
    check(sp.alpha.slot16.n > 0 && inBox(sp.alpha.slot16.bbox, 0, 115, 255, 225), 'spawn: alpha slot 16 opaque texels inside expected region', sp.alpha.slot16);
    check(sp.alpha.slot16.fill > 0 && sp.alpha.slot16.fill < 0.25, 'spawn: alpha slot 16 has keyed holes (sparse fill)', sp.alpha.slot16.fill);
    check(sp.alpha.both.n >= Math.max(sp.alpha.slot15.n, sp.alpha.slot16.n) && sp.alpha.both.n <= sp.alpha.slot15.n + sp.alpha.slot16.n, 'spawn: combined alpha diff bounded by slot diffs', sp.alpha.both.n);

    // Fog: overview must visibly blend far pixels toward the fog color and never
    // away from it; spawn fog is only checked if it affects pixels. The
    // wrong-unit control (`fog(..., 8, 58)` instead of Q8.8 2149..15000) must
    // overfog the map relative to the expected render, proving live units/scale.
    check(ov.fog.n > 1000, 'overview: fog changes far terrain pixels', ov.fog.n);
    check(ov.fog.towardFog === ov.fog.n && ov.fog.awayFog === 0, 'overview: every fogged pixel moves toward fog color', { toward: ov.fog.towardFog, away: ov.fog.awayFog, n: ov.fog.n });
    check(ov.fog.maxDelta > 30, 'overview: fog blend is visible (max channel-sum delta > 30)', ov.fog.maxDelta);
    check(ov.overfog.n > 1000, 'overview: wrong-unit fog control changes terrain', ov.overfog.n);
    check(ov.overfog.awayFog === ov.overfog.n && ov.overfog.towardFog === 0, 'overview: expected fog is less saturated than wrong-unit overfog control', { n: ov.overfog.n, away: ov.overfog.awayFog, toward: ov.overfog.towardFog });
    check(sp.fog.n === 0 || (sp.fog.towardFog === sp.fog.n && sp.fog.awayFog === 0), 'spawn: fog pixels move toward fog color', { n: sp.fog.n, toward: sp.fog.towardFog, away: sp.fog.awayFog });

    // Final screenshot-run state (longer settle, stable FPS) and PNG checks.
    for (const [name, shot] of [['overview', ovShots], ['spawn', spShots]]) {
      check(shot.run === 'RUNNING' && shot.ram === '2048' && shot.bank === '1' && shot.cmd === 'JMP', `${name}: reference screenshot run state`, shot);
      check(Number(shot.fps) >= 24, `${name}: settled render FPS >= 24`, shot.fps);
    }
    check(ovPng.width === 256 && ovPng.height === 256, 'overview: reference PNG is 256x256 logical pixels', ovPng);
    check(spPng.width === 256 && spPng.height === 256, 'spawn: reference PNG is 256x256 logical pixels', spPng);

    const failures = checks.filter((c) => !c.ok);
    const report = {
      schema: 'bssembler-bobomb-render-verify',
      version: 2,
      generator: 'tools/verify-bobomb-render.mjs',
      skyColor: manifest.skyColor,
      fog: manifest.fog.instruction,
      cameras: Object.fromEntries(Object.entries(manifest.cameras).map(([k, v]) => [k, v.positionRawQ88])),
      views: {
        overview: { hash: ov.hash, state: ov.state, regions: ov.regions, alpha: ov.alpha, fog: ov.fog, overfog: ov.overfog, shots: ovShots },
        spawn: { hash: sp.hash, state: sp.state, regions: sp.regions, alpha: sp.alpha, fog: sp.fog, shots: spShots },
      },
      checks: { total: checks.length, passed: checks.length - failures.length, failed: failures.length },
      checksList: checks,
      screenshots: {
        overview: { file: 'overview.png', width: ovPng.width, height: ovPng.height },
        spawn: { file: 'spawn.png', width: spPng.width, height: spPng.height },
      },
    };
    // Never overwrite the last good reference artifacts on a failing run.
    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, 'overview.png'), ovPngBuf);
      fs.writeFileSync(path.join(opts.out, 'spawn.png'), spPngBuf);
      fs.writeFileSync(path.join(opts.out, 'verification.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of checks) {
        if (!c.ok) console.error('FAIL ' + c.name + (c.detail !== undefined ? ' :: ' + JSON.stringify(c.detail) : ''));
      }
      if (failures.length) {
        console.error(`FAIL bobomb render (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS bobomb render (${checks.length} checks)`);
        console.log(`  overview hash ${ov.hash}`);
        console.log(`  spawn hash    ${sp.hash}`);
        console.log(`  reference: ${path.join(opts.out, 'overview.png')}, ${path.join(opts.out, 'spawn.png')}, ${path.join(opts.out, 'verification.json')}`);
      }
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL bobomb render: ' + (err && err.stack ? err.stack : err));
    exitCode = 1;
  } finally {
    if (harness) {
      try { await harness.restoreStorage(); } catch (_) { /* ignore */ }
      try { await harness.close(); } catch (_) { /* ignore */ }
    }
  }
  process.exit(exitCode);
}

main();
