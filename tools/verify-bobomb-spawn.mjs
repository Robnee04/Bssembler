#!/usr/bin/env node
/* Stage 5 live verification for the Bob-omb Battlefield world-data export and
 * spawn table marker overlay.
 *
 * Drives the real Bssembler page through the shared isolated live browser
 * harness (tools/lib/live-harness.mjs):
 * - uploads bobomb_map.bsrom, runs bobomb_spawn_probe.bs (loads spawn package
 *   bank 3 and logs 108 bytes through OUT), and checks the header (BSPN, v1,
 *   reserved 0, 136 records) plus 10 selected 10-byte records against the
 *   manifest's expected byte array and decoded fields.
 * - strips the package loader `ipt16(0u16, 44032u16, 1372u16)` line and runs
 *   the probe as a control; all 108 outputs must be 0 and the full/control
 *   diff count must equal the number of nonzero expected bytes.
 * - runs bobomb_spawn_view.bs (markers camera, fov 85) to render the baseline
 *   map, checks sky corners / terrain center / non-blank image, then runs
 *   bobomb_spawn_markers.bs in the SAME page without reloading or clearing the
 *   canvas. Marker script is overlay-only, so all pixels outside the expected
 *   50 cross pixels (10 markers x 5 pixels) must stay byte-for-byte identical
 *   to the baseline map, while every expected marker pixel must be its exact
 *   color (spawn green, red coins red, hidden star yellow).
 * Writes spawn-verification.json and spawn-markers.png (256x256 logical) under
 * bobomb-assets/reference/ only when every check passes.
 *
 * Usage:
 *   node tools/verify-bobomb-spawn.mjs [--url http://127.0.0.1:8000/index.html]
 *                                      [--assets bobomb-assets] [--out bobomb-assets/reference]
 *                                      [--require-browser] [--json]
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

function decodeRecord(bytes) {
  const b = bytes.map((v) => v & 0xff);
  const i16 = (lo, hi) => {
    const u = (b[lo] | (b[hi] << 8)) & 0xffff;
    return u >= 0x8000 ? u - 0x10000 : u;
  };
  return {
    type: b[0],
    yaw: b[1],
    act: b[2],
    param: b[3],
    x: i16(4, 5),
    y: i16(6, 7),
    z: i16(8, 9),
  };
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
    console.log(`Usage: node tools/verify-bobomb-spawn.mjs [options]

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
  const manifestPath = path.join(assetsDir, 'bobomb_map.manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`Missing manifest: ${manifestPath} (run node tools/import-bobomb-map.mjs first)`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const mf = manifest.files || {};
  const files = {
    bsrom: path.join(assetsDir, mf.bsrom || 'bobomb_map.bsrom'),
    probeBs: path.join(assetsDir, mf.spawnProbeBs || 'bobomb_spawn_probe.bs'),
    viewBs: path.join(assetsDir, mf.spawnViewBs || 'bobomb_spawn_view.bs'),
    markersBs: path.join(assetsDir, mf.spawnMarkersBs || 'bobomb_spawn_markers.bs'),
    manifest: manifestPath,
  };
  for (const [name, p] of Object.entries(files)) {
    if (!fs.existsSync(p)) {
      console.error(`Missing ${name}: ${p} (run node tools/import-bobomb-map.mjs first)`);
      process.exit(1);
    }
  }
  const stTable = manifest.spawnTable;
  if (!stTable || !stTable.probe || !stTable.markers) {
    console.error('Manifest has no spawnTable.probe / spawnTable.markers data (run node tools/import-bobomb-map.mjs first)');
    process.exit(1);
  }
  const probe = stTable.probe;
  const expected = (probe.expected || []).map((v) => v & 0xff);
  const cases = probe.cases || [];
  const markerDef = stTable.markers;
  const markers = markerDef.markers || [];

  const assetsRel = path.relative(ROOT, assetsDir).split(path.sep).join('/');
  if (!assetsRel || assetsRel.startsWith('..') || path.isAbsolute(assetsRel)) {
    console.error('--assets must be inside the served repository root (' + ROOT + ')');
    process.exit(1);
  }

  if (!findBrowserExecutable()) {
    const msg = 'SKIP bobomb spawn verification (no local Chrome/Chromium executable for live harness)';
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

    const probeSrc = fs.readFileSync(files.probeBs, 'utf8');
    const controlSrc = probeSrc.split('\n').filter((line) => !/^\s*ipt16\(/.test(line)).join('\n');
    const fullRun = await harness.runSource(probeSrc, { logCount: 108 });
    const controlRun = await harness.runSource(controlSrc, { logCount: 108 });

    const viewSrc = fs.readFileSync(files.viewBs, 'utf8');
    const markersSrc = fs.readFileSync(files.markersBs, 'utf8');
    const baseRun = await harness.runSource(viewSrc, { readLog: false });
    let baseStats = null;
    if (!baseRun.compileError) {
      baseStats = await harness.evaluate(async (skyColor) => {
        const H = window.__bssHarness;
        const data = H.readLogical();
        window.__bssBaselineData = new Uint8ClampedArray(data);
        const skyKey = skyColor.join(',');
        const regions = {
          topLeft: H.regionStats(data, 0, 0, 8, 8, skyColor),
          topRight: H.regionStats(data, 248, 0, 256, 8, skyColor),
          bottomLeft: H.regionStats(data, 0, 248, 8, 256, skyColor),
          bottomRight: H.regionStats(data, 248, 248, 256, 256, skyColor),
          center: H.regionStats(data, 96, 96, 160, 160, skyColor),
        };
        let nonSky = 0;
        const colors = new Set();
        for (let p = 0; p < 256 * 256; p++) {
          const i = p * 4;
          const k = data[i] + ',' + data[i + 1] + ',' + data[i + 2];
          colors.add(k);
          if (k !== skyKey) nonSky++;
        }
        return {
          hash: await H.digest(data),
          regions,
          nonSky,
          uniqueColors: colors.size,
        };
      }, manifest.skyColor);
    }
    const baseline = baseStats ? {
      compileError: baseRun.compileError,
      state: baseRun.state,
      ...baseStats,
    } : null;

    let finalRun = null;
    let finalStats = null;
    if (!baseRun.compileError) {
      // Same page/tab, no reload and no canvas clear: spawn_markers.bs is
      // overlay-only and must paint on top of the preserved map canvas.
      finalRun = await harness.runSource(markersSrc, { readLog: false });
      if (!finalRun.compileError) {
        finalStats = await harness.evaluate(async ({ skyColor, markerDefs }) => {
          const H = window.__bssHarness;
          const b = window.__bssBaselineData;
          const f = H.readLogical();
          const regions = {
            topLeft: H.regionStats(f, 0, 0, 8, 8, skyColor),
            topRight: H.regionStats(f, 248, 0, 256, 8, skyColor),
            bottomLeft: H.regionStats(f, 0, 248, 8, 256, skyColor),
            bottomRight: H.regionStats(f, 248, 248, 256, 256, skyColor),
            center: H.regionStats(f, 96, 96, 160, 160, skyColor),
          };
          const markColors = { green: [0, 255, 0], red: [255, 0, 0], yellow: [255, 255, 0] };
          const colorCounts = {
            baseline: { green: 0, red: 0, yellow: 0 },
            final: { green: 0, red: 0, yellow: 0 },
          };
          for (let p = 0; p < 256 * 256; p++) {
            const i = p * 4;
            for (const [name, c] of Object.entries(markColors)) {
              const hit = (d) => d[i] === c[0] && d[i + 1] === c[1] && d[i + 2] === c[2];
              if (hit(b)) colorCounts.baseline[name]++;
              if (hit(f)) colorCounts.final[name]++;
            }
          }
          const expectedOverlay = new Map();
          const duplicatePixels = [];
          for (const mk of markerDefs) {
            for (const p of mk.pixels) {
              const key = p[0] + ',' + p[1];
              if (expectedOverlay.has(key)) duplicatePixels.push(key);
              expectedOverlay.set(key, mk.color.join(','));
            }
          }
          let expectedMatched = 0;
          let diffCount = 0;
          let diffInside = 0;
          let diffOutside = 0;
          const outsideSample = [];
          for (let y = 0; y < 256; y++) {
            for (let x = 0; x < 256; x++) {
              const i = (y * 256 + x) * 4;
              const same = b[i] === f[i] && b[i + 1] === f[i + 1] && b[i + 2] === f[i + 2] && b[i + 3] === f[i + 3];
              const expKey = expectedOverlay.get(x + ',' + y);
              if (!same) {
                diffCount++;
                if (expKey !== undefined) diffInside++;
                else {
                  diffOutside++;
                  if (outsideSample.length < 10) outsideSample.push([x, y]);
                }
              }
              if (expKey !== undefined) {
                const c = expKey.split(',').map(Number);
                if (f[i] === c[0] && f[i + 1] === c[1] && f[i + 2] === c[2]) expectedMatched++;
              }
            }
          }
          const markerResults = markerDefs.map((mk) => {
            const pixels = mk.pixels.map(([x, y]) => {
              const i = (y * 256 + x) * 4;
              const rgb = [f[i], f[i + 1], f[i + 2]];
              return {
                x, y, rgb,
                match: rgb[0] === mk.color[0] && rgb[1] === mk.color[1] && rgb[2] === mk.color[2],
              };
            });
            const ci = (mk.screenY * 256 + mk.screenX) * 4;
            const centerRgb = [f[ci], f[ci + 1], f[ci + 2]];
            return {
              name: mk.name,
              recordIndex: mk.recordIndex,
              typeKey: mk.typeKey,
              expectedColor: mk.color,
              screenX: mk.screenX,
              screenY: mk.screenY,
              centerRgb,
              centerMatch: centerRgb[0] === mk.color[0] && centerRgb[1] === mk.color[1] && centerRgb[2] === mk.color[2],
              pixels,
              allMatch: pixels.every((p) => p.match) && pixels.length === 5,
            };
          });
          return {
            hash: await H.digest(f),
            regions,
            markers: {
              markerCount: markerDefs.length,
              expectedPixelCount: expectedOverlay.size,
              duplicatePixels,
              expectedMatched,
              markerResults,
              colorCounts,
              diffCount,
              diffInside,
              diffOutside,
              outsideSample,
            },
          };
        }, { skyColor: manifest.skyColor, markerDefs: markers });
      }
    }
    const final = finalStats ? {
      compileError: finalRun.compileError,
      state: finalRun.state,
      hash: finalStats.hash,
      regions: finalStats.regions,
    } : null;
    let pngBuf = null;
    let png = { file: 'spawn-markers.png', width: 0, height: 0, bytes: 0 };
    if (finalStats) {
      pngBuf = await harness.captureLogicalPng();
      if (pngBuf.length < 24 || pngBuf.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid PNG');
      png = {
        file: 'spawn-markers.png',
        width: pngBuf.readUInt32BE(16),
        height: pngBuf.readUInt32BE(20),
        bytes: pngBuf.length,
      };
    }

    const result = {
      probe: {
        probeLines: probeSrc.split('\n').length,
        controlLines: controlSrc.split('\n').length,
        full: { compileError: fullRun.compileError, state: fullRun.state, log: fullRun.log },
        control: { compileError: controlRun.compileError, state: controlRun.state, log: controlRun.log },
      },
      baseline,
      final,
      markers: finalStats ? finalStats.markers : null,
    };

    // ---- Probe + control checks ----
    const probeRes = result.probe || {};
    const full = probeRes.full || {};
    const control = probeRes.control || {};
    const st = full.state || {};
    const actual = Array.isArray(full.log) ? full.log : [];
    const controlLog = Array.isArray(control.log) ? control.log : [];
    const cst = control.state || {};

    check(!full.compileError && !st.err, 'spawn probe compiles without errors', full.compileError || st.err || undefined);
    check(st.run === 'RUNNING', 'spawn probe emulator is running', st.run);
    check(st.ram === '2048', 'spawn probe RAM rows 2048 (64 KB)', st.ram);
    check(st.bank === '3', 'spawn probe active ROM bank is 3 after loading spawn package', st.bank);
    check(st.popupHidden === false, 'spawn probe emulator popup visible', st.popupHidden);
    check(st.cmd === 'SYN' || st.cmd === 'JMP', 'spawn probe is idling in the SYN/JMP frame loop', st.cmd);
    check(Number(st.fps) >= 24, 'spawn probe settled FPS >= 24', st.fps);
    check(Number(st.cursor) > 0, 'spawn probe cursor advanced after execution', st.cursor);

    check(expected.length === 108 && probe.outputCount === 108, 'manifest spawn probe expects 108 output bytes', { expected: expected.length, outputCount: probe.outputCount });
    check(actual.length === 108, 'live spawn probe log emits exactly 108 byte values', actual.length);

    const headerExpected = [66, 83, 80, 78, 1, 0, 136, 0];
    const headerLive = actual.slice(0, 8);
    const magicAscii = String.fromCharCode(...headerLive.slice(0, 4));
    check(JSON.stringify(headerLive) === JSON.stringify(headerExpected), 'live probe header bytes are BSPN v1 reserved 0 recordCount 136 LE', headerLive);
    check(magicAscii === 'BSPN' && headerLive[0] === 66 && headerLive[1] === 83 && headerLive[2] === 80 && headerLive[3] === 78, 'probe header magic decodes to BSPN', { live: magicAscii, bytes: headerLive.slice(0, 4) });
    check(headerLive[4] === 1, 'probe header version is 1', headerLive[4]);
    check(headerLive[5] === 0, 'probe header reserved byte is 0', headerLive[5]);
    const recordCountLive = (headerLive[6] || 0) | ((headerLive[7] || 0) << 8);
    check(recordCountLive === 136 && recordCountLive === stTable.package.recordCount, 'probe header recordCount is 136 little-endian', { live: recordCountLive, manifest: stTable.package.recordCount });

    check(JSON.stringify(actual) === JSON.stringify(expected), 'live probe output matches manifest expected 108 bytes', { actual, expected });

    let offset = 8;
    const byName = {};
    for (const c of cases) {
      // The probe logs the 8-byte header followed by each selected 10-byte
      // record in manifest case order; case.offset points into the package.
      const sliceOffset = offset;
      const want = expected.slice(sliceOffset, sliceOffset + c.length);
      const got = actual.slice(sliceOffset, sliceOffset + c.length);
      const expectedDecoded = decodeRecord(want);
      const actualDecoded = decodeRecord(got);
      byName[c.name] = {
        recordIndex: c.recordIndex,
        typeKey: c.typeKey,
        offset: sliceOffset,
        packageOffset: c.offset,
        expected: want,
        actual: got,
        expectedDecoded,
        actualDecoded,
      };
      check(c.length === 10 && want.length === 10, `probe case ${c.name}: 10-byte record slice from expected`, { offset: sliceOffset, length: c.length });
      check(c.offset === 8 + c.recordIndex * 10, `probe case ${c.name}: manifest package offset matches recordIndex ${c.recordIndex}`, { offset: c.offset, expected: 8 + c.recordIndex * 10 });
      check(JSON.stringify(got) === JSON.stringify(want), `probe case ${c.name} (${c.typeKey}) matches expected bytes`, { got, want });
      check(actualDecoded.x === expectedDecoded.x && actualDecoded.y === expectedDecoded.y && actualDecoded.z === expectedDecoded.z, `probe case ${c.name}: decoded i16 LE Q8.8 position matches manifest`, { actualDecoded, expectedDecoded });
      offset = sliceOffset + c.length;
    }
    check(cases.length === 10 && offset === 108, 'manifest probe cases cover all 100 payload bytes after the 8-byte header', { cases: cases.length, end: offset });

    if (byName.spawn) {
      const d = byName.spawn.actualDecoded;
      check(d.type === 1 && d.yaw === 96 && d.act === 63 && d.param === 10, 'spawn record fields: type 1 yaw 96 act 63 param 10', d);
      check(d.x === -3279 && d.y === 0 && d.z === 3232, 'spawn record signed i16 position: x=-3279 y=0 z=3232', d);
    }
    let redCoinFieldsOk = true;
    let redCoinPositionsOk = true;
    const redCoinPositions = [];
    for (let i = 1; i <= 8; i++) {
      const entry = byName['red_coin_' + i];
      if (!entry) { redCoinFieldsOk = false; redCoinPositionsOk = false; continue; }
      const d = entry.actualDecoded;
      const e = entry.expectedDecoded;
      if (!(d.type === 3 && d.yaw === 0 && d.act === 31 && d.param === 0)) redCoinFieldsOk = false;
      if (!(d.x === e.x && d.y === e.y && d.z === e.z)) redCoinPositionsOk = false;
      redCoinPositions.push({ name: entry.name || ('red_coin_' + i), x: d.x, y: d.y, z: d.z });
    }
    check(redCoinFieldsOk, 'red coin records 1..8 fields: type 3 yaw 0 act 31 param 0', redCoinPositions);
    check(redCoinPositionsOk, 'red coin records 1..8 signed i16 positions match manifest expected', redCoinPositions);
    if (byName.hidden_red_coin_star) {
      const d = byName.hidden_red_coin_star.actualDecoded;
      check(d.type === 4 && d.yaw === 0 && d.act === 63 && d.param === 0, 'hidden red-coin star fields: type 4 yaw 0 act 63 param 0', d);
      check(d.x === -3000 && d.y === 500 && d.z === 1200, 'hidden red-coin star signed i16 position: x=-3000 y=500 z=1200', d);
    }

    // ---- Control run: strip the spawn package loader ipt16(...) line ----
    const nonzeroExpected = expected.filter((v) => v !== 0).length;
    check(!control.compileError && !cst.err, 'control spawn probe (ipt16 package loader stripped) compiles without errors', control.compileError || cst.err || undefined);
    check(cst.run === 'RUNNING', 'control spawn probe emulator is running', cst.run);
    check(cst.ram === '2048', 'control spawn probe RAM rows 2048 (64 KB)', cst.ram);
    check(cst.bank === '3', 'control spawn probe active ROM bank is still 3', cst.bank);
    check(cst.popupHidden === false, 'control spawn probe emulator popup visible', cst.popupHidden);
    check(cst.cmd === 'SYN' || cst.cmd === 'JMP', 'control spawn probe is idling in the SYN/JMP frame loop', cst.cmd);
    check(Number(cst.fps) >= 24, 'control spawn probe settled FPS >= 24', cst.fps);
    check(controlLog.length === 108, 'control spawn probe emits 108 byte values', controlLog.length);
    check(controlLog.length === 108 && controlLog.every((v) => v === 0), 'control spawn probe log is all zeros (bank 3 package not copied into RAM)', { zeroCount: controlLog.filter((v) => v === 0).length, sample: controlLog.slice(0, 16) });
    let diffCount = 0;
    for (let i = 0; i < Math.min(actual.length, controlLog.length); i++) if (actual[i] !== controlLog[i]) diffCount++;
    check(diffCount === nonzeroExpected && diffCount >= 60 && nonzeroExpected >= 60, 'full probe and control differ on exactly the nonzero expected byte positions', { diffCount, nonzeroExpected, total: expected.length });
    check(nonzeroExpected === 83, 'manifest probe output has 83 nonzero bytes worth of loaded bank data', nonzeroExpected);

    // ---- Baseline view + marker overlay checks ----
    const base = result.baseline || {};
    const fin = result.final || {};
    const liveMarkers = result.markers || {};
    const bst = base.state || {};
    const fst = fin.state || {};
    const skyColor = manifest.skyColor || [];
    const skyKey = skyColor.join(',');

    check(!base.compileError && !bst.err, 'spawn view base map compiles without errors', base.compileError || bst.err || undefined);
    check(bst.run === 'RUNNING', 'spawn view base map emulator is running', bst.run);
    check(bst.ram === '2048', 'spawn view base map RAM rows 2048 (64 KB)', bst.ram);
    check(bst.bank === '1', 'spawn view base map active ROM bank is 1 (geometry)', bst.bank);
    check(bst.cmd === 'JMP', 'spawn view base map frame loop is at JMP', bst.cmd);
    check(bst.popupHidden === false, 'spawn view base map emulator popup visible', bst.popupHidden);
    check(Number(bst.fps) >= 24, 'spawn view base map settled FPS >= 24', bst.fps);

    const breg = base.regions || {};
    const isSkyCorner = (r) => {
      if (!r || !r.n) return false;
      const topKey = r.top && r.top[0] ? r.top[0][0] : '';
      return topKey === skyKey && (r.unique === 1 && r.sky === r.n || r.sky / r.n >= 0.5);
    };
    check(isSkyCorner(breg.topLeft), 'baseline: top-left 8x8 corner is flat sky color', breg.topLeft);
    check(isSkyCorner(breg.topRight), 'baseline: top-right 8x8 corner is flat sky color', breg.topRight);
    check(isSkyCorner(breg.bottomRight), 'baseline: bottom-right 8x8 corner is flat sky color (or mostly sky)', breg.bottomRight);
    check(!!breg.center && breg.center.nonSky / breg.center.n >= 0.9, 'baseline: center 64x64 has substantial non-sky terrain (>= 90%)', breg.center && { nonSky: breg.center.nonSky, n: breg.center.n, ratio: breg.center.nonSky / breg.center.n });
    check(base.nonSky > 1000 && base.uniqueColors >= 8, 'baseline: map image is not blank', { nonSky: base.nonSky, uniqueColors: base.uniqueColors });
    check(typeof base.hash === 'string' && base.hash.length === 64, 'baseline: SHA-256 hash of 256x256 RGBA recorded', base.hash);

    // Manifest marker table: 10 markers, consistent with probe cases, valid
    // colors and positive viewZ, in-bounds screen coords, cross pixel layout.
    check(markerDef.markerCount === 10 && markers.length === 10, 'manifest spawn marker count is 10', { markerCount: markerDef.markerCount, markers: markers.length });
    const markerCaseMap = new Map();
    for (const c of cases) markerCaseMap.set(c.recordIndex, c);
    const wantColors = new Map([
      ['SPAWN', [0, 255, 0]],
      ['RED_COIN', [255, 0, 0]],
      ['HIDDEN_RED_COIN_STAR', [255, 255, 0]],
    ]);
    const typeCounts = { SPAWN: 0, RED_COIN: 0, HIDDEN_RED_COIN_STAR: 0 };
    for (const mk of markers) {
      const c = markerCaseMap.get(mk.recordIndex);
      check(!!c && c.typeKey === mk.typeKey, `marker ${mk.name}: recordIndex ${mk.recordIndex} matches probe case typeKey ${mk.typeKey}`, c ? { marker: mk.typeKey, case: c.typeKey, recordIndex: mk.recordIndex } : { recordIndex: mk.recordIndex });
      const wantColor = wantColors.get(mk.typeKey);
      check(!!wantColor && Array.isArray(mk.color) && JSON.stringify(mk.color) === JSON.stringify(wantColor), `marker ${mk.name}: expected color ${wantColor ? wantColor.join(',') : '?'}`, mk.color);
      check(typeof mk.viewZ === 'number' && Number.isFinite(mk.viewZ) && mk.viewZ > 0, `marker ${mk.name}: positive viewZ`, mk.viewZ);
      check(Number.isInteger(mk.screenX) && Number.isInteger(mk.screenY) && mk.screenX >= 1 && mk.screenX <= 254 && mk.screenY >= 1 && mk.screenY <= 254, `marker ${mk.name}: screen coords within 1..254`, [mk.screenX, mk.screenY]);
      const wantPixels = [
        [mk.screenX, mk.screenY],
        [mk.screenX - 1, mk.screenY],
        [mk.screenX + 1, mk.screenY],
        [mk.screenX, mk.screenY - 1],
        [mk.screenX, mk.screenY + 1],
      ];
      check(Array.isArray(mk.pixels) && JSON.stringify(mk.pixels) === JSON.stringify(wantPixels), `marker ${mk.name}: pixels form 5-pixel cross at (${mk.screenX},${mk.screenY})`, mk.pixels);
      if (typeCounts[mk.typeKey] !== undefined) typeCounts[mk.typeKey]++;
    }
    check(typeCounts.SPAWN === 1 && typeCounts.RED_COIN === 8 && typeCounts.HIDDEN_RED_COIN_STAR === 1, 'manifest markers contain 1 spawn, 8 red coins, 1 hidden star', typeCounts);

    const expectedOverlay = new Map();
    let manifestDupPixels = 0;
    for (const mk of markers) {
      for (const p of mk.pixels || []) {
        const key = p[0] + ',' + p[1];
        if (expectedOverlay.has(key)) manifestDupPixels++;
        expectedOverlay.set(key, mk.color.join(','));
      }
    }
    check(expectedOverlay.size === 50 && manifestDupPixels === 0, 'manifest marker pixels are 50 unique 5-pixel crosses with no duplicates', { unique: expectedOverlay.size, duplicates: manifestDupPixels });
    check(JSON.stringify(liveMarkers.duplicatePixels || []) === '[]', 'live overlay expected pixel set has no duplicate pixels', liveMarkers.duplicatePixels);

    check(!fin.compileError && !fst.err, 'spawn markers overlay script compiles without errors', fin.compileError || fst.err || undefined);
    check(fst.run === 'RUNNING', 'spawn markers overlay emulator is running', fst.run);
    check(fst.ram === '2048', 'spawn markers overlay RAM rows 2048 (64 KB)', fst.ram);
    check(fst.popupHidden === false, 'spawn markers overlay emulator popup visible', fst.popupHidden);
    check(Number(fst.fps) >= 24, 'spawn markers overlay settled FPS >= 24', fst.fps);
    check(fst.cmd === 'SYN' || fst.cmd === 'JMP', 'spawn markers overlay is idling in the SYN/JMP frame loop', fst.cmd);
    check(typeof fin.hash === 'string' && fin.hash.length === 64 && fin.hash !== base.hash, 'final marker image hash differs from baseline map hash', { baseline: base.hash, final: fin.hash });

    check(liveMarkers.markerCount === 10 && Array.isArray(liveMarkers.markerResults) && liveMarkers.markerResults.length === 10, 'live marker overlay covers all 10 manifest markers', liveMarkers.markerCount);
    for (const mk of markers) {
      const mr = (liveMarkers.markerResults || []).find((r) => r.name === mk.name);
      const colorKey = mk.color.join(',');
      check(!!mr && mr.recordIndex === mk.recordIndex && mr.typeKey === mk.typeKey && mr.centerMatch === true && (mr.centerRgb || []).join(',') === colorKey, `live marker ${mk.name}: center (${mk.screenX},${mk.screenY}) is ${colorKey}`, mr ? { centerRgb: mr.centerRgb, recordIndex: mr.recordIndex, typeKey: mr.typeKey } : undefined);
      check(!!mr && Array.isArray(mr.pixels) && mr.pixels.length === 5 && mr.pixels.every((p) => p.match) && mr.allMatch === true, `live marker ${mk.name}: all 5 cross pixels match ${colorKey}`, mr ? { pixels: mr.pixels } : undefined);
    }
    const spawnLive = (liveMarkers.markerResults || []).find((r) => r.typeKey === 'SPAWN');
    check(!!spawnLive && spawnLive.centerRgb.join(',') === '0,255,0' && spawnLive.pixels.every((p) => p.match), 'spawn marker is a green cross at (244,182)', spawnLive);
    const redLive = (liveMarkers.markerResults || []).filter((r) => r.typeKey === 'RED_COIN');
    check(redLive.length === 8 && redLive.every((r) => r.centerRgb.join(',') === '255,0,0' && r.pixels.every((p) => p.match)), '8 red coin markers are red crosses', redLive.map((r) => ({ name: r.name, center: [r.screenX, r.screenY], centerRgb: r.centerRgb })));
    const hiddenLive = (liveMarkers.markerResults || []).find((r) => r.typeKey === 'HIDDEN_RED_COIN_STAR');
    check(!!hiddenLive && hiddenLive.centerRgb.join(',') === '255,255,0' && hiddenLive.pixels.every((p) => p.match), 'hidden red-coin star marker is a yellow cross at (203,133)', hiddenLive);

    check(liveMarkers.expectedMatched === 50, 'all 50 expected marker overlay pixels equal their exact marker color', liveMarkers.expectedMatched + '/' + expectedOverlay.size);
    const cc = liveMarkers.colorCounts || { baseline: {}, final: {} };
    check((cc.final.green || 0) >= 5, 'final image contains at least 5 exact green (0,255,0) marker pixels', { baseline: cc.baseline.green, final: cc.final.green });
    check((cc.final.red || 0) >= 40, 'final image contains at least 40 exact red (255,0,0) marker pixels', { baseline: cc.baseline.red, final: cc.final.red });
    check((cc.final.yellow || 0) >= 5, 'final image contains at least 5 exact yellow (255,255,0) marker pixels', { baseline: cc.baseline.yellow, final: cc.final.yellow });
    check(liveMarkers.diffCount > 40 && liveMarkers.diffCount <= 50, 'markers change more than 40 of the 50 expected overlay pixels vs baseline', liveMarkers.diffCount + '/' + expectedOverlay.size);
    check(liveMarkers.diffOutside === 0, 'all pixels outside the expected marker overlay are byte-for-byte identical to baseline', { diffOutside: liveMarkers.diffOutside, sample: liveMarkers.outsideSample });
    check(liveMarkers.diffCount === liveMarkers.diffInside, 'all differing pixels between baseline and marker images are in the expected overlay set', { diffCount: liveMarkers.diffCount, diffInside: liveMarkers.diffInside, diffOutside: liveMarkers.diffOutside });
    check(liveMarkers.diffCount === 50, 'all 50 expected marker overlay pixels changed vs baseline (ideal)', liveMarkers.diffCount + '/' + expectedOverlay.size);
    check(png.width === 256 && png.height === 256, 'marker reference PNG is 256x256 logical pixels', png);

    const failures = checks.filter((c) => !c.ok);
    const report = {
      schema: 'bssembler-bobomb-spawn-verify',
      version: 1,
      generator: 'tools/verify-bobomb-spawn.mjs',
      probeFile: mf.spawnProbeBs || 'bobomb_spawn_probe.bs',
      viewFile: mf.spawnViewBs || 'bobomb_spawn_view.bs',
      markersFile: mf.spawnMarkersBs || 'bobomb_spawn_markers.bs',
      spawnPackage: {
        bytes: stTable.package.bytes,
        bank: stTable.package.bank,
        romOffset: stTable.package.romOffset,
        magic: stTable.package.magic,
        version: stTable.package.version,
        recordCount: stTable.package.recordCount,
        headerBytes: stTable.package.headerBytes,
        recordBytes: stTable.package.recordBytes,
        trailer: stTable.package.trailer,
        sha256: stTable.package.sha256,
        ramBase: stTable.bases ? stTable.bases.ramBase : undefined,
      },
      budget: manifest.budget,
      probe: {
        state: st,
        expected,
        actual,
        header: {
          bytes: headerLive,
          magic: magicAscii,
          version: headerLive[4],
          reserved: headerLive[5],
          recordCount: recordCountLive,
        },
        cases: byName,
        control: {
          state: cst,
          log: controlLog,
          allZero: controlLog.length === 108 && controlLog.every((v) => v === 0),
          diffCount,
          nonzeroExpected,
        },
        lines: { probe: probeRes.probeLines, control: probeRes.controlLines },
      },
      baseline: {
        state: bst,
        hash: base.hash,
        regions: breg,
        nonSky: base.nonSky,
        uniqueColors: base.uniqueColors,
      },
      final: {
        state: fst,
        hash: fin.hash,
        regions: fin.regions,
      },
      markers: {
        markerCount: markers.length,
        expectedPixels: expectedOverlay.size,
        expectedMatched: liveMarkers.expectedMatched,
        diffCount: liveMarkers.diffCount,
        diffInside: liveMarkers.diffInside,
        diffOutside: liveMarkers.diffOutside,
        outsideSample: liveMarkers.outsideSample,
        duplicatePixels: liveMarkers.duplicatePixels,
        colorCounts: liveMarkers.colorCounts,
        markerResults: liveMarkers.markerResults,
        png,
      },
      checks: { total: checks.length, passed: checks.length - failures.length, failed: failures.length },
      checksList: checks,
    };
    // Never overwrite the last good reference artifacts on a failing run.
    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, 'spawn-verification.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
      if (pngBuf) fs.writeFileSync(path.join(opts.out, 'spawn-markers.png'), pngBuf);
    }
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of checks) {
        if (!c.ok) console.error('FAIL ' + c.name + (c.detail !== undefined ? ' :: ' + JSON.stringify(c.detail) : ''));
      }
      if (failures.length) {
        console.error(`FAIL bobomb spawn verify (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS bobomb spawn verify (${checks.length} checks)`);
        console.log(`  probe outputs (${actual.length}): header ${magicAscii} v${headerLive[4]} reserved ${headerLive[5]} records ${recordCountLive}`);
        if (byName.spawn) {
          const d = byName.spawn.actualDecoded;
          console.log(`  spawn: type ${d.type}, yaw ${d.yaw}, act ${d.act}, param ${d.param}, x=${d.x}, y=${d.y}, z=${d.z}`);
        }
        for (let i = 1; i <= 8; i++) {
          const e = byName['red_coin_' + i];
          if (e) {
            const d = e.actualDecoded;
            console.log(`  red_coin_${i}: type ${d.type}, yaw ${d.yaw}, act ${d.act}, param ${d.param}, x=${d.x}, y=${d.y}, z=${d.z}`);
          }
        }
        if (byName.hidden_red_coin_star) {
          const d = byName.hidden_red_coin_star.actualDecoded;
          console.log(`  hidden_red_coin_star: type ${d.type}, yaw ${d.yaw}, act ${d.act}, param ${d.param}, x=${d.x}, y=${d.y}, z=${d.z}`);
        }
        console.log(`  state: probe ${st.run}, RAM ${st.ram}, bank ${st.bank}, fps ${st.fps}, cmd ${st.cmd}; markers ${fst.run}, RAM ${fst.ram}, fps ${fst.fps}, cmd ${fst.cmd}`);
        console.log(`  control diff: ${diffCount}/${expected.length} bytes differ without spawn package (all ${controlLog.length} control bytes are 0)`);
        console.log(`  baseline hash: ${base.hash}`);
        console.log(`  markers visible: ${liveMarkers.expectedMatched}/${expectedOverlay.size}; changed pixels ${liveMarkers.diffCount}/${expectedOverlay.size} (outside overlay diff ${liveMarkers.diffOutside})`);
        console.log(`  report: ${path.join(opts.out, 'spawn-verification.json')}`);
        console.log(`  image:  ${path.join(opts.out, 'spawn-markers.png')} (${png.width}x${png.height})`);
      }
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL bobomb spawn verify: ' + (err && err.stack ? err.stack : err));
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
