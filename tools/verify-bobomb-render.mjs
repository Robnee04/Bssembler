#!/usr/bin/env node
/* Stage 3 live verification for the Bob-omb Battlefield static map renderer.
 *
 * Drives the real Bssembler page through the local `browse` browser bridge:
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
 * Requires the local web server and a connected browse browser bridge; if the
 * bridge is unavailable the tool prints SKIP and exits 0 unless --require-browser.
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSE = process.env.BROWSE_BIN || (process.platform === 'win32' ? 'browse.exe' : 'browse');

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

function runBrowse(args, timeoutMs = 240000) {
  return spawnSync(BROWSE, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  });
}

function parseJsonOutput(text) {
  const t = String(text || '').trim();
  if (!t) throw new Error('empty browser bridge output');
  try { return JSON.parse(t); } catch (_) { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
  throw new Error('no JSON in browser bridge output: ' + t.slice(0, 200));
}

function makeDriveScript(cfg) {
  return `
const backup = await page.evaluate(() => {
  const names = [];
  for (let i = 0; i < localStorage.length; i++) names.push(localStorage.key(i));
  const keep = ['bscript', 'code', 'hdd', 'scale', 'scaleMode', 'targetFps', 'screenColor', 'cheatSheetOpen', 'bsRecentFiles.v1'];
  const values = {};
  for (const k of keep) {
    const v = localStorage.getItem(k);
    if (v !== null) values[k] = v;
  }
  return { names, values };
});
let result;
try {
  let ok = false;
  try {
    await page.locator('#rom-file').setInputFiles(${JSON.stringify(cfg.bsromPath)});
    ok = true;
  } catch (err) {
    ok = false;
  }
  if (!ok) throw new Error('could not upload bsrom');
  await page.waitForTimeout(250);

  result = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const readLogical = () => {
      const cv = document.getElementById('screen');
      const c = document.createElement('canvas');
      c.width = 256; c.height = 256;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.imageSmoothingEnabled = false;
      x.drawImage(cv, 0, 0, 256, 256);
      return x.getImageData(0, 0, 256, 256).data;
    };
    const stateOf = () => ({
      err: document.getElementById('compiler-errors').innerText,
      run: document.getElementById('run-state').innerText,
      fps: document.getElementById('screen-fps').innerText,
      ram: document.getElementById('memory-height').value,
      bank: (document.getElementById('rom-bank') || {}).textContent || '',
      cursor: document.getElementById('cursor-pos').innerText,
      cmd: document.getElementById('command').innerText,
      popupHidden: document.getElementById('popup').classList.contains('hidden'),
    });
    const runSource = async (src, settleMs = 950) => {
      const ta = document.getElementById('bscript-code');
      ta.value = src;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('bscript-compile-v2').click();
      await sleep(120);
      const err = document.getElementById('compiler-errors').innerText;
      if (err) throw new Error('compile error: ' + err);
      if (document.getElementById('popup').classList.contains('hidden')) {
        document.getElementById('binary-emulate-v2').click();
        await sleep(300);
      }
      document.getElementById('emulate-execute').click();
      await sleep(settleMs);
      return { data: readLogical(), state: stateOf() };
    };
    const diffInfo = (a, b, fogColor) => {
      let n = 0, minx = 999, maxx = -1, miny = 999, maxy = -1;
      let towardFog = 0, awayFog = 0, maxDelta = 0;
      for (let y = 0; y < 256; y++) {
        for (let x = 0; x < 256; x++) {
          const i = (y * 256 + x) * 4;
          if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2]) continue;
          n++;
          if (x < minx) minx = x;
          if (x > maxx) maxx = x;
          if (y < miny) miny = y;
          if (y > maxy) maxy = y;
          if (fogColor) {
            const dA = Math.abs(a[i] - fogColor[0]) + Math.abs(a[i + 1] - fogColor[1]) + Math.abs(a[i + 2] - fogColor[2]);
            const dB = Math.abs(b[i] - fogColor[0]) + Math.abs(b[i + 1] - fogColor[1]) + Math.abs(b[i + 2] - fogColor[2]);
            if (dA < dB) towardFog++;
            else if (dA > dB) awayFog++;
            const delta = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
            if (delta > maxDelta) maxDelta = delta;
          }
        }
      }
      const bboxArea = n ? (maxx - minx + 1) * (maxy - miny + 1) : 0;
      return {
        n,
        bbox: n ? [minx, miny, maxx, maxy] : null,
        bboxArea,
        fill: bboxArea ? Math.round((n / bboxArea) * 1000) / 1000 : 0,
        ...(fogColor ? { towardFog, awayFog, maxDelta } : {}),
      };
    };
    const regionStats = (data, x0, y0, x1, y1, skyColor) => {
      const colors = new Map();
      let sky = 0;
      const key = skyColor.join(',');
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * 256 + x) * 4;
          const k = data[i] + ',' + data[i + 1] + ',' + data[i + 2];
          colors.set(k, (colors.get(k) || 0) + 1);
          if (k === key) sky++;
        }
      }
      const n = (x1 - x0) * (y1 - y0);
      return {
        n,
        sky,
        nonSky: n - sky,
        unique: colors.size,
        top: [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
      };
    };
    const digest = async (data) => {
      const d = await crypto.subtle.digest('SHA-256', data);
      return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
    };

    const overviewSrc = await (await fetch(${JSON.stringify(cfg.overviewRel)})).text();
    const spawnSrc = await (await fetch(${JSON.stringify(cfg.spawnRel)})).text();
    const manifest = await (await fetch(${JSON.stringify(cfg.manifestRel)})).text().then(JSON.parse);
    const skyColor = manifest.skyColor;
    const fogColor = manifest.fog.color;
    const noSlots = (src, ids) => src.split('\\n').filter((line) => !new RegExp('^mesh\\\\(' + '(?:' + ids + ')' + ',').test(line)).join('\\n');
    const noFog = (src) => src.split('\\n').filter((line) => !/^fog\\(/.test(line)).join('\\n');
    const wrongUnitFog = (src) => src.replace(/^fog\\([^)]*\\)/m, 'fog(160, 160, 160, 8, 58)');

    const out = {};
    for (const [name, src] of [['overview', overviewSrc], ['spawn', spawnSrc]]) {
      const full = await runSource(src, 1050);
      const no15 = await runSource(noSlots(src, '15'));
      const no16 = await runSource(noSlots(src, '16'));
      const noBoth = await runSource(noSlots(src, '15|16'));
      const clearFog = await runSource(noFog(src));
      // Wrong-unit control for overview: raw world units 8..58 (instead of
      // Q8.8 2149..15000) fog almost the whole map, which must differ strongly
      // from the expected render and be closer to the fog color everywhere.
      const overfog = name === 'overview' ? await runSource(wrongUnitFog(src)) : null;
      out[name] = {
        state: full.state,
        hash: await digest(full.data),
        regions: {
          topLeft: regionStats(full.data, 0, 0, 16, 16, skyColor),
          topRight: regionStats(full.data, 240, 0, 256, 16, skyColor),
          bottomLeft: regionStats(full.data, 0, 240, 16, 256, skyColor),
          bottomRight: regionStats(full.data, 240, 240, 256, 256, skyColor),
          center: regionStats(full.data, 96, 96, 160, 160, skyColor),
        },
        alpha: {
          slot15: diffInfo(full.data, no15.data),
          slot16: diffInfo(full.data, no16.data),
          both: diffInfo(full.data, noBoth.data),
        },
        fog: diffInfo(full.data, clearFog.data, fogColor),
        ...(overfog ? { overfog: diffInfo(full.data, overfog.data, fogColor) } : {}),
      };
    }
    return out;
  });

  const loadShot = async (rel, id) => {
    await page.evaluate(async (f) => {
      const src = await (await fetch(f)).text();
      const ta = document.getElementById('bscript-code');
      ta.value = src;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('bscript-compile-v2').click();
    }, rel);
    await page.waitForTimeout(150);
    const err = await page.evaluate(() => document.getElementById('compiler-errors').innerText);
    if (err) throw new Error('compile error: ' + err);
    await page.evaluate(() => document.getElementById('emulate-execute').click());
    await page.waitForTimeout(1700);
    return await page.evaluate((shotId) => {
      const cv = document.getElementById('screen');
      const c = document.createElement('canvas');
      c.width = 256; c.height = 256;
      const x = c.getContext('2d');
      x.imageSmoothingEnabled = false;
      x.drawImage(cv, 0, 0, 256, 256);
      let ta = document.getElementById('__bobomb_shot_' + shotId);
      if (!ta) {
        ta = document.createElement('textarea');
        ta.id = '__bobomb_shot_' + shotId;
        ta.style.display = 'none';
        document.body.appendChild(ta);
      }
      ta.value = c.toDataURL('image/png');
      return {
        run: document.getElementById('run-state').innerText,
        fps: document.getElementById('screen-fps').innerText,
        ram: document.getElementById('memory-height').value,
        bank: (document.getElementById('rom-bank') || {}).textContent || '',
        cmd: document.getElementById('command').innerText,
      };
    }, id);
  };
  result.shots = {
    overview: await loadShot(${JSON.stringify(cfg.overviewRel)}, 'overview'),
    spawn: await loadShot(${JSON.stringify(cfg.spawnRel)}, 'spawn'),
  };
} finally {
  await page.evaluate((b) => {
    for (const k of Object.keys(b.values)) localStorage.setItem(k, b.values[k]);
    const original = new Set(b.names);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!original.has(k)) localStorage.removeItem(k);
    }
  }, backup).catch(() => {});
}
return result;
`;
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
    console.log(`Usage: node tools/verify-bobomb-render.mjs [options]

Options:
  --url <url>         Bssembler page URL (default: http://127.0.0.1:8000/index.html)
  --assets <dir>      Generated asset folder (default: <repo>/bobomb-assets)
  --out <dir>         Reference output folder (default: <repo>/bobomb-assets/reference)
  --require-browser   Fail instead of skipping when the browser bridge is unavailable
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

  const statusRes = runBrowse(['status', '--json'], 30000);
  let connected = false;
  if (!statusRes.error && statusRes.status === 0) {
    try { connected = parseJsonOutput(statusRes.stdout).connected === true; } catch (_) { connected = false; }
  }
  if (!connected) {
    const msg = 'SKIP bobomb render verification (browse browser bridge not connected)';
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-verify-'));
  const tabId = 'bobomb-verify-' + process.pid + '-' + Date.now().toString(36);
  let opened = false;
  let exitCode = 0;
  try {
    const tmpRom = path.join(tmpDir, 'bobomb_map.bsrom');
    fs.copyFileSync(files.bsrom, tmpRom);
    const tmpOverviewPng = path.join(tmpDir, 'overview.png');
    const tmpSpawnPng = path.join(tmpDir, 'spawn.png');
    const tmpDrive = path.join(tmpDir, 'drive.js');

    fs.writeFileSync(tmpDrive, makeDriveScript({
      bsromPath: tmpRom,
      overviewRel: assetsRel + '/bobomb_map.bs',
      spawnRel: assetsRel + '/bobomb_map_spawn.bs',
      manifestRel: assetsRel + '/bobomb_map.manifest.json',
    }), 'utf8');

    const openRes = runBrowse(['tabs', 'new', '--url', opts.url, '--id', tabId, '--keepOpen'], 60000);
    if (openRes.error || openRes.status !== 0) {
      throw new Error('browse tabs new failed: ' + (openRes.error || openRes.stderr || openRes.stdout));
    }
    const openedTab = parseJsonOutput(openRes.stdout);
    opened = true;
    const tab = openedTab.id || openedTab.tab;

    const execRes = runBrowse(['execute', '--tab', String(tab), '--timeoutMs', '180000', '--file', tmpDrive], 220000);
    if (execRes.error) throw execRes.error;
    if (execRes.status !== 0) throw new Error('browse execute failed: ' + (execRes.stderr || execRes.stdout));
    const rawOut = String(execRes.stdout || '');
    const jsonLine = rawOut.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
    if (!jsonLine) throw new Error('browse execute returned no JSON: ' + rawOut.slice(-400));
    const result = JSON.parse(jsonLine);

    const readShotPng = (tabIdForEval, shotId, outPath) => {
      const elId = '__bobomb_shot_' + shotId;
      const CHUNK = 60000;
      let dataUrl = '';
      for (let start = 0; ; start += CHUNK) {
        const expr = '({ chunk: document.getElementById(' + JSON.stringify(elId) + ').value.slice(' + start + ', ' + (start + CHUNK) + ') })';
        const evalRes = runBrowse(['eval', String(tabIdForEval), expr], 60000);
        if (evalRes.error) throw evalRes.error;
        if (evalRes.status !== 0) throw new Error('browse eval failed: ' + (evalRes.stderr || evalRes.stdout));
        const parsed = parseJsonOutput(evalRes.stdout);
        const chunk = parsed && parsed.chunk !== undefined ? parsed.chunk : (parsed && parsed.value && parsed.value.chunk);
        if (typeof chunk !== 'string') throw new Error('unexpected screenshot chunk response');
        dataUrl += chunk;
        if (chunk.length < CHUNK) break;
      }
      const prefix = 'data:image/png;base64,';
      if (!dataUrl.startsWith(prefix)) throw new Error('unexpected screenshot data URL for ' + shotId);
      const png = Buffer.from(dataUrl.slice(prefix.length), 'base64');
      if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid PNG for ' + shotId);
      fs.writeFileSync(outPath, png);
      return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length };
    };
    const ovPng = readShotPng(tab, 'overview', tmpOverviewPng);
    const spPng = readShotPng(tab, 'spawn', tmpSpawnPng);

    const ov = result.overview;
    const sp = result.spawn;
    const ovShots = result.shots.overview;
    const spShots = result.shots.spawn;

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
      fs.copyFileSync(tmpOverviewPng, path.join(opts.out, 'overview.png'));
      fs.copyFileSync(tmpSpawnPng, path.join(opts.out, 'spawn.png'));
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
    if (opened) {
      try { runBrowse(['tabs', 'close', '--tab', tabId], 30000); } catch (_) { /* ignore */ }
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  process.exit(exitCode);
}

main();
