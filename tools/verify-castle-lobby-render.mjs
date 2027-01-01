#!/usr/bin/env node
/* Live verification for the Inside the Castle area 1 (lobby) static profile.
 *
 * Drives the real Bssembler page through the shared isolated live browser
 * harness: loads castle_lobby.bsrom + castle_lobby.bs into the emulator,
 * captures 256x256 logical pixels, and checks:
 * - deterministic geometry/texture/manifest hashes match the static outputs
 * - flat fixed background, rendered lobby geometry and textured slots
 * - decal/alpha layers contribute live pixels (mesh-removal diffs)
 * - runtime state (RUNNING, 64 KB RAM rows, geometry bank 1, JMP frame loop)
 * - no fog command is emitted for this no-fog profile
 * It saves the deterministic 256x256 logical reference PNG and verification.json
 * under <assets>/reference/ only when every check passes.
 *
 * Usage:
 *   node tools/verify-castle-lobby-render.mjs [--url http://127.0.0.1:8000/index.html]
 *                                             [--assets castle-lobby-assets]
 *                                             [--out castle-lobby-assets/reference]
 *                                             [--require-browser] [--json]
 */
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLiveHarness, findBrowserExecutable } from './lib/live-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_RENDER_HASH = 'fe40ab3107742c375a17fee85672a0c011bdb8e0f77105d3f9cd89a1bbcb8fe9';
const EXPECTED_SCRIPT_SHA256 = '8f0226103d3b29ee14ce634c65ce01bedc0547b76f1d42bb547da2a044182552';
const EXPECTED_BSROM_SHA256 = '44b57a6305d2069d8e0d7305da6d09e18164c24ea8229db8b0d3ff526d0e61f8';

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8000/index.html',
    assets: path.join(ROOT, 'castle-lobby-assets'),
    out: path.join(ROOT, 'castle-lobby-assets', 'reference'),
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

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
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
    console.log(`Usage: node tools/verify-castle-lobby-render.mjs [options]

Options:
  --url <url>         Bssembler page URL (default: http://127.0.0.1:8000/index.html)
  --assets <dir>      Generated asset folder (default: <repo>/castle-lobby-assets)
  --out <dir>         Reference output folder (default: <repo>/castle-lobby-assets/reference)
  --require-browser   Fail instead of skipping when no local browser is available
  --json              Print the full verification report as JSON
`);
    return;
  }

  const assetsDir = opts.assets;
  const files = {
    bs: path.join(assetsDir, 'castle_lobby.bs'),
    bsrom: path.join(assetsDir, 'castle_lobby.bsrom'),
    manifest: path.join(assetsDir, 'castle_lobby.manifest.json'),
  };
  for (const [name, p] of Object.entries(files)) {
    if (!fs.existsSync(p)) {
      console.error(`Missing ${name}: ${p} (run node tools/import-castle-lobby.mjs first)`);
      process.exit(1);
    }
  }
  const manifest = JSON.parse(fs.readFileSync(files.manifest, 'utf8'));
  const bsromText = fs.readFileSync(files.bsrom, 'utf8');
  const scriptText = fs.readFileSync(files.bs, 'utf8');
  const bsromBytes = Buffer.from(bsromText, 'utf8');
  const assetsRel = path.relative(ROOT, assetsDir).split(path.sep).join('/');
  if (!assetsRel || assetsRel.startsWith('..') || path.isAbsolute(assetsRel)) {
    console.error('--assets must be inside the served repository root (' + ROOT + ')');
    process.exit(1);
  }

  const checks = [];
  const check = (cond, name, detail) => {
    checks.push({ name, ok: !!cond, ...(detail !== undefined ? { detail } : {}) });
  };

  // Static checks first (they do not require a browser).
  check(manifest.schema === 'bssembler-sm64-static-course-manifest', 'manifest schema is static-course manifest', manifest.schema);
  check(manifest.version === 2, 'manifest version is 2 (v2 handedness correction)', manifest.version);
  check(manifest.coordinateSystem && manifest.coordinateSystem.xMirrored === true, 'coordinate system X mirrored', manifest.coordinateSystem);
  check(manifest.profile === 'castle-inside-lobby-area1', 'manifest profile id', manifest.profile);
  check(manifest.generator === 'tools/import-castle-lobby.mjs', 'manifest generator', manifest.generator);
  check(manifest.slots.length === 9 && manifest.limits.slotCount === 9, '9 material slots', manifest.slots.length);
  check(manifest.slots.reduce((s, x) => s + x.sourceTriangles, 0) === 619, '619 source triangles', manifest.counts.sourceTriangles);
  check(manifest.slots.reduce((s, x) => s + x.triangleCount, 0) === 651, '651 output triangles', manifest.counts.outputTriangles);
  check(manifest.textures.length === 9, '9 packed textures', manifest.textures.length);
  check(manifest.fog === null, 'profile has no fog', manifest.fog);
  check(manifest.skyColor.join(',') === '18,16,26', 'fixed sky color 18,16,26', manifest.skyColor);
  check(manifest.limits.slotCountOk && manifest.limits.textureBankOk && manifest.limits.payloadBankOk, 'slot/bank limits ok', manifest.limits);
  check(manifest.budget.ok && manifest.budget.requiredBytes === 23638 && manifest.budget.headroomBytes === 41898, 'RAM budget ok (23,638 / 65,536)', manifest.budget);
  check(!Object.prototype.hasOwnProperty.call(manifest, 'collision'), 'no collision export in manifest');
  check(!Object.prototype.hasOwnProperty.call(manifest, 'spawnTable'), 'no spawn export in manifest');
  check(!Object.prototype.hasOwnProperty.call(manifest, 'play'), 'no play program export in manifest');
  check(sha256(Buffer.from(scriptText, 'utf8')) === manifest.program.sha256, 'script file hash matches manifest', manifest.program.sha256);
  check(sha256(bsromBytes) === manifest.bsrom.sha256, 'BSROM file hash matches manifest', manifest.bsrom.sha256);
  check(manifest.program.sha256 === EXPECTED_SCRIPT_SHA256, 'script hash matches frozen Slice 1 reference', manifest.program.sha256);
  check(manifest.bsrom.sha256 === EXPECTED_BSROM_SHA256, 'BSROM hash matches frozen Slice 1 reference', manifest.bsrom.sha256);
  check(manifest.bsrom.banks === 2 && manifest.bsrom.bank0Bytes === 19272 && manifest.bsrom.bank1Bytes === 17494, '2-bank BSROM sizes', manifest.bsrom);
  check((scriptText.match(/^texmeshdef\(/gm) || []).length === 9, 'script has 9 texmeshdef lines');
  check(!/^fog\(/m.test(scriptText), 'script omits fog command');
  check(scriptText.includes('scene(512, 1024, 2560, 128, 238, 65)'), 'script uses lobby camera');
  check(manifest.slots.find((s) => s.slot === 8)?.triangleCount === 2 && /^mesh\(8,/m.test(scriptText), 'slot 8 is included in manifest and script (occluded in reference view)');

  if (!findBrowserExecutable()) {
    const msg = 'SKIP castle lobby render verification (no local Chrome/Chromium executable for live harness)';
    if (opts.requireBrowser) {
      console.error(msg.replace('SKIP', 'FAIL'));
      process.exit(1);
    }
    console.log(msg);
    return;
  }

  let harness = null;
  let exitCode = 0;
  try {
    harness = await openLiveHarness({ url: opts.url });
    await harness.backupStorage();
    await harness.loadRom(files.bsrom);

    const noSlots = (src, ids) => src.split('\n')
      .filter((line) => !new RegExp('^mesh\\((' + ids + '),').test(line))
      .join('\n');

    const run = await harness.runSource(scriptText, { readLog: false });
    const state = run.state;
    const captured = await harness.evaluate(async (sky) => {
      const H = window.__bssHarness;
      const data = H.readLogical();
      window.__bssFullData = new Uint8ClampedArray(data);
      let minX = 256, minY = 256, maxX = -1, maxY = -1, nonSky = 0;
      const key = sky.join(',');
      for (let y = 0; y < 256; y++) {
        for (let x = 0; x < 256; x++) {
          const i = (y * 256 + x) * 4;
          if (data[i] + ',' + data[i + 1] + ',' + data[i + 2] !== key) {
            nonSky++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      return {
        hash: await H.digest(data),
        regions: {
          topLeft: H.regionStats(data, 0, 0, 16, 16, sky),
          topRight: H.regionStats(data, 240, 0, 256, 16, sky),
          bottomLeft: H.regionStats(data, 0, 240, 16, 256, sky),
          bottomRight: H.regionStats(data, 240, 240, 256, 256, sky),
          center: H.regionStats(data, 96, 96, 160, 160, sky),
        },
        nonSky,
        bbox: [minX, minY, maxX, maxY],
      };
    }, manifest.skyColor);

    const variantDiff = async (src) => {
      const vr = await harness.runSource(src, { readLog: false });
      if (vr.compileError) throw new Error('variant compile error: ' + vr.compileError);
      return harness.evaluate(() => {
        const H = window.__bssHarness;
        return H.diffInfo(window.__bssFullData, H.readLogical(), null);
      });
    };
    const diff = {
      slot0: await variantDiff(noSlots(scriptText, '0')),
      slot6: await variantDiff(noSlots(scriptText, '6')),
      slot7: await variantDiff(noSlots(scriptText, '7')),
      opaqueSlot4: await variantDiff(noSlots(scriptText, '4')),
    };

    // Restore the canonical render for the reference capture.
    const finalRun = await harness.runSource(scriptText, { readLog: false });
    const finalState = finalRun.state;
    const finalHash = await harness.evaluate(async () => {
      const H = window.__bssHarness;
      return H.digest(H.readLogical());
    });
    const png = await harness.captureLogicalPng();
    if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid PNG reference');
    const pngInfo = { width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length };

    check(!state.err, 'compiles without errors', state.err || undefined);
    check(state.run === 'RUNNING', 'emulator is running', state.run);
    check(state.ram === '2048', 'RAM rows 2048 (64 KB)', state.ram);
    check(state.bank === '1', 'geometry bank 1 selected', state.bank);
    check(state.cmd === 'JMP', 'frame loop is at JMP', state.cmd);
    check(state.popupHidden === false, 'emulator popup visible', state.popupHidden);
    check(Number(state.fps) >= 24, 'render FPS >= 24', state.fps);

    check(captured.hash === EXPECTED_RENDER_HASH, 'render hash matches frozen live reference', captured.hash);
    check(finalHash === EXPECTED_RENDER_HASH, 'settled reference render hash matches', finalHash);
    for (const [name, reg] of Object.entries(captured.regions)) {
      if (name === 'center') continue;
      check(reg.unique === 1 && reg.sky === reg.n && reg.top[0][0] === '18,16,26', `${name} 16x16 is flat fixed sky`, reg);
    }
    check(captured.regions.center.nonSky / captured.regions.center.n >= 0.5, 'center 64x64 contains rendered lobby geometry', captured.regions.center);
    check(captured.nonSky >= 10000 && captured.nonSky <= 30000, 'whole view has substantial rendered pixels', captured.nonSky);
    check(captured.bbox[0] > 0 && captured.bbox[1] > 0 && captured.bbox[2] < 255 && captured.bbox[3] < 255, 'lobby render fits inside frame', captured.bbox);
    check(diff.slot0.n > 3000, 'opaque slot 0 contributes large geometry area', diff.slot0);
    check(diff.opaqueSlot4.n > 1000, 'opaque slot 4 contributes live geometry pixels', diff.opaqueSlot4);
    check(diff.slot6.n > 0, 'transparent decal slot 6 contributes live pixels', diff.slot6);
    check(diff.slot7.n > 0 && diff.slot7.fill < 0.6, 'alpha slot 7 contributes keyed pixels', diff.slot7);

    check(finalState.run === 'RUNNING' && finalState.ram === '2048' && finalState.bank === '1' && finalState.cmd === 'JMP', 'reference screenshot run state', finalState);
    check(Number(finalState.fps) >= 24, 'settled render FPS >= 24', finalState.fps);
    check(pngInfo.width === 256 && pngInfo.height === 256, 'reference PNG is 256x256 logical pixels', pngInfo);

    const failures = checks.filter((c) => !c.ok);
    const report = {
      schema: 'bssembler-castle-lobby-render-verify',
      version: 1,
      generator: 'tools/verify-castle-lobby-render.mjs',
      profile: manifest.profile,
      skyColor: manifest.skyColor,
      fog: manifest.fog,
      camera: manifest.camera.positionRawQ88,
      renderHash: captured.hash,
      state: captured,
      diffs: diff,
      shots: { ...finalState },
      checks: { total: checks.length, passed: checks.length - failures.length, failed: failures.length },
      checksList: checks,
      screenshots: { lobby: { file: 'castle_lobby.png', width: pngInfo.width, height: pngInfo.height } },
    };
    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, 'castle_lobby.png'), png);
      fs.writeFileSync(path.join(opts.out, 'verification.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of checks) {
        if (!c.ok) console.error('FAIL ' + c.name + (c.detail !== undefined ? ' :: ' + JSON.stringify(c.detail) : ''));
      }
      if (failures.length) {
        console.error(`FAIL castle lobby render (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS castle lobby render (${checks.length} checks)`);
        console.log(`  render hash ${captured.hash}`);
        console.log(`  reference: ${path.join(opts.out, 'castle_lobby.png')}, ${path.join(opts.out, 'verification.json')}`);
      }
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL castle lobby render: ' + (err && err.stack ? err.stack : err));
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
