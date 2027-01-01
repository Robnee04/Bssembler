#!/usr/bin/env node
/* Stage 4 live verification for the Bob-omb Battlefield collision runtime.
 *
 * Drives the real Bssembler page through the local `browse` browser bridge:
 * loads bobomb_map.bsrom (textures, geometry, collision package) and runs
 * bobomb_collision_probe.bs in the live emulator. The probe loads geometry +
 * collision RAM tables, defines all 7 collision sets with COLDEF, then logs 42
 * u16 values from COLFLOOR / COLCEIL / COLWALL. The verifier checks:
 * - clean compile, RUNNING 30 fps loop, 64 KB RAM rows, active ROM bank 2
 * - the live 42-value log equals the manifest's expected probe output
 * - named floor heights at spawn, mountain, fortress, seesaw, and bridge
 * - ceiling probe and wall push-out probes
 * - a control run with all COLDEF lines stripped returns the documented miss
 *   sentinels (proving queries actually read the decoded RAM collision data)
 * It writes collision-verification.json under bobomb-assets/reference/ only
 * when every check passes.
 *
 * Usage:
 *   node tools/verify-bobomb-collision.mjs [--url http://127.0.0.1:8000/index.html]
 *                                          [--assets bobomb-assets] [--out bobomb-assets/reference]
 *                                          [--require-browser] [--json]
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
  await page.waitForTimeout(300);

  result = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const readLog = () => {
      const values = [];
      const rows = document.querySelectorAll('#log p');
      for (const row of rows) {
        const content = row.children[0];
        const stack = row.children[1];
        const value = parseInt(content ? content.innerText : row.innerText, 10);
        let count = 1;
        if (stack && /(?:^|\\s)stack(?:\\s|$)/.test(stack.className)) {
          const n = parseInt(stack.innerText, 10);
          if (Number.isFinite(n)) count = n + 1;
        }
        for (let i = 0; i < count; i++) values.push(value);
      }
      return values;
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
    const runSource = async (src) => {
      const ta = document.getElementById('bscript-code');
      ta.value = src;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('bscript-compile-v2').click();
      await sleep(180);
      const err = document.getElementById('compiler-errors').innerText;
      if (err) return { log: null, state: stateOf(), compileError: err };
      if (document.getElementById('popup').classList.contains('hidden')) {
        document.getElementById('binary-emulate-v2').click();
        await sleep(350);
      }
      document.getElementById('emulate-execute').click();
      await sleep(1650);
      return { log: readLog(), state: stateOf(), compileError: '' };
    };
    const src = await (await fetch(${JSON.stringify(cfg.probeRel)})).text();
    const controlSrc = src.split('\\n').filter((line) => !/^\\s*coldef\\(/.test(line)).join('\\n');
    const full = await runSource(src);
    const control = await runSource(controlSrc);
    return { full, control, probeLines: src.split('\\n').length, controlLines: controlSrc.split('\\n').length };
  });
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
    console.log(`Usage: node tools/verify-bobomb-collision.mjs [options]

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
    bsrom: path.join(assetsDir, 'bobomb_map.bsrom'),
    probeBs: path.join(assetsDir, 'bobomb_collision_probe.bs'),
    manifest: path.join(assetsDir, 'bobomb_map.manifest.json'),
  };
  for (const [name, p] of Object.entries(files)) {
    if (!fs.existsSync(p)) {
      console.error(`Missing ${name}: ${p} (run node tools/import-bobomb-map.mjs first)`);
      process.exit(1);
    }
  }
  const manifest = JSON.parse(fs.readFileSync(files.manifest, 'utf8'));
  if (!manifest.collision || !manifest.collision.probe) {
    console.error('Manifest has no collision.probe data (run node tools/import-bobomb-map.mjs first)');
    process.exit(1);
  }
  const probe = manifest.collision.probe;
  const expected = probe.expected.map((v) => v & 0xffff);
  const cases = probe.cases || [];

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
    const msg = 'SKIP bobomb collision verification (browse browser bridge not connected)';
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

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-collision-'));
  const tabId = 'bobomb-collision-' + process.pid + '-' + Date.now().toString(36);
  let opened = false;
  let exitCode = 0;
  try {
    const tmpRom = path.join(tmpDir, 'bobomb_map.bsrom');
    fs.copyFileSync(files.bsrom, tmpRom);
    const tmpDrive = path.join(tmpDir, 'drive.js');
    fs.writeFileSync(tmpDrive, makeDriveScript({
      bsromPath: tmpRom,
      probeRel: assetsRel + '/' + (manifest.files.probeBs || 'bobomb_collision_probe.bs'),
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

    const full = result.full;
    const control = result.control;
    const st = full.state || {};
    const actual = Array.isArray(full.log) ? full.log : [];
    const controlLog = Array.isArray(control.log) ? control.log : [];

    check(!full.compileError && !st.err, 'probe compiles without errors', full.compileError || st.err || undefined);
    check(st.run === 'RUNNING', 'probe emulator is running', st.run);
    check(st.ram === '2048', 'probe RAM rows 2048 (64 KB)', st.ram);
    check(st.bank === '2', 'probe active ROM bank is 2 after loading collision package', st.bank);
    check(st.popupHidden === false, 'probe emulator popup visible', st.popupHidden);
    check(st.cmd === 'SYN' || st.cmd === 'JMP', 'probe is idling in the SYN/JMP frame loop', st.cmd);
    check(Number(st.fps) >= 24, 'probe settled FPS >= 24', st.fps);
    check(Number(st.cursor) > 0, 'probe cursor advanced after execution', st.cursor);

    check(expected.length === (probe.outputCount || 42), 'manifest probe expected output count is 42', expected.length);
    check(actual.length === expected.length, 'live log emits exactly the expected number of 16-bit values', actual.length + '/' + expected.length);
    check(JSON.stringify(actual) === JSON.stringify(expected), 'live probe log matches manifest expected values', { actual, expected });

    // Per-case comparisons for readable diagnostics and named exit checks.
    let offset = 0;
    const byName = {};
    for (const c of cases) {
      const width = c.kind === 'wall' ? 4 : 5;
      const want = expected.slice(offset, offset + width);
      const got = actual.slice(offset, offset + width);
      byName[c.name] = { expected: want, actual: got, inputs: c.inputs, datasetId: c.datasetId };
      check(JSON.stringify(got) === JSON.stringify(want), `probe case ${c.name} (${c.kind}) matches expected`, { got, want });
      offset += width;
    }
    check(offset === expected.length, 'manifest probe cases cover the full expected array', offset + '/' + expected.length);

    if (byName.spawn) check(byName.spawn.actual[0] === 0, 'floor height at spawn is 0 raw (SM64 0)', byName.spawn.actual);
    if (byName.mountain) check(byName.mountain.actual[0] === 2147, 'floor height at mountain summit is 2147 raw (SM64 4294)', byName.mountain.actual);
    if (byName.fortress) check(byName.fortress.actual[0] === 510, 'floor height at fortress plateau is 510 raw (SM64 1020)', byName.fortress.actual);
    if (byName.seesaw) check(byName.seesaw.actual[0] === 384, 'floor height on placed seesaw center is 384 raw (SM64 768)', byName.seesaw.actual);
    if (byName.bridge) check(byName.bridge.actual[0] === 384, 'floor height on placed bridge/seesaw end is 384 raw (SM64 768)', byName.bridge.actual);
    if (byName.ceiling) check(byName.ceiling.actual[0] === 320 && byName.ceiling.actual[1] === 32779 && (byName.ceiling.actual[3] & 0xffff) === 65280, 'ceiling probe hits 320 raw with CLOSE_CAMERA/0x80 flags and downward normal (ny=-256)', byName.ceiling.actual);
    if (byName.wall_fortress) check(byName.wall_fortress.actual[2] === 1 && byName.wall_fortress.actual[0] === 64397 && byName.wall_fortress.actual[1] === 63084 && byName.wall_fortress.actual[3] === 40, 'fortress wall probe pushes to expected Q8.8 point with WALL_MISC typeFlags', byName.wall_fortress.actual);
    if (byName.wall_seesaw) check(byName.wall_seesaw.actual[2] === 1 && byName.wall_seesaw.actual[0] === 64477 && byName.wall_seesaw.actual[1] === 420 && byName.wall_seesaw.actual[3] === 0, 'seesaw side wall probe pushes to expected Q8.8 point', byName.wall_seesaw.actual);
    if (byName.wall_miss) check(byName.wall_miss.actual[2] === 0 && byName.wall_miss.actual[3] === 65535 && byName.wall_miss.actual[0] === 62257 && byName.wall_miss.actual[1] === 3232, 'wall miss keeps x/z and reports zero hits + 0xFFFF flags', byName.wall_miss.actual);

    // Control: no COLDEF lines means all datasets are empty, so every query
    // must return the documented miss sentinels from the native instructions.
    check(!control.compileError && !control.state.err, 'control probe (COLDEF lines stripped) compiles without errors', control.compileError || control.state.err || undefined);
    const controlExpected = [];
    for (const c of cases) {
      const x = c.inputs.x & 0xffff;
      const z = c.inputs.z & 0xffff;
      if (c.kind === 'floor') controlExpected.push(60036, 65535, 0, 0, 0);
      else if (c.kind === 'ceil') controlExpected.push(10000, 65535, 0, 0, 0);
      else controlExpected.push(x, z, 0, 65535);
    }
    check(controlLog.length === expected.length, 'control probe emits the same 42 log values', controlLog.length + '/' + expected.length);
    check(JSON.stringify(controlLog) === JSON.stringify(controlExpected), 'control probe (no COLDEF) returns miss sentinels for every case', { controlLog, controlExpected });
    let diffCount = 0;
    for (let i = 0; i < Math.min(actual.length, controlLog.length); i++) if (actual[i] !== controlLog[i]) diffCount++;
    check(diffCount >= 24, 'full probe and no-COLDEF control differ on most values (queries read decoded RAM data)', diffCount + '/' + expected.length);

    // Confirm the control's actual expected miss values for the five named
    // floor probes (negative floor sentinel -5500 = unsigned 60036).
    const controlByName = {};
    let coff = 0;
    for (const c of cases) {
      const width = c.kind === 'wall' ? 4 : 5;
      controlByName[c.name] = controlLog.slice(coff, coff + width);
      coff += width;
    }
    for (const name of ['spawn', 'mountain', 'fortress', 'seesaw', 'bridge']) {
      if (controlByName[name]) {
        check(controlByName[name][0] === 60036 && controlByName[name][1] === 65535, `control ${name} floor query returns -5500/0xFFFF miss sentinels`, controlByName[name]);
      }
    }

    const failures = checks.filter((c) => !c.ok);
    const report = {
      schema: 'bssembler-bobomb-collision-verify',
      version: 1,
      generator: 'tools/verify-bobomb-collision.mjs',
      probeFile: manifest.files.probeBs || 'bobomb_collision_probe.bs',
      collisionPackage: {
        bytes: manifest.collision.package.bytes,
        sha256: manifest.collision.package.sha256,
      },
      budget: manifest.budget,
      state: st,
      expected,
      actual,
      cases: byName,
      control: { state: control.state, log: controlLog, expected: controlExpected, diffCount },
      checks: { total: checks.length, passed: checks.length - failures.length, failed: failures.length },
      checksList: checks,
    };
    if (!failures.length) {
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, 'collision-verification.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of checks) {
        if (!c.ok) console.error('FAIL ' + c.name + (c.detail !== undefined ? ' :: ' + JSON.stringify(c.detail) : ''));
      }
      if (failures.length) {
        console.error(`FAIL bobomb collision verify (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS bobomb collision verify (${checks.length} checks)`);
        console.log(`  probe outputs (${actual.length}): ${actual.join(', ')}`);
        console.log(`  state: ${st.run}, RAM ${st.ram}, bank ${st.bank}, fps ${st.fps}, cmd ${st.cmd}`);
        console.log(`  control diff: ${diffCount}/${expected.length} values differ without COLDEF`);
        console.log(`  report: ${path.join(opts.out, 'collision-verification.json')}`);
      }
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL bobomb collision verify: ' + (err && err.stack ? err.stack : err));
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
