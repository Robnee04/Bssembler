#!/usr/bin/env node
/* Self-test for tools/lib/live-harness.mjs.
 *
 * Proves the harness can drive the real emulator with trusted keyboard input:
 * - a minimal Bscript loop emits OUT 1 once per frame while W (virtual-key 87)
 *   is held via CDP Input.dispatchKeyEvent
 * - window keydown/keyup listeners see distinct trusted events with the right
 *   which/code and a real hold duration (no synthetic KeyboardEvents)
 * - OUT stops after keyup
 * - activeElement is blurred to BODY and localStorage restores exactly
 *
 * Usage:
 *   node tools/live-harness-test.mjs [--url http://127.0.0.1:8000/index.html]
 *                                    [--require-browser] [--json]
 * Requires the local web server and a local Chrome/Chromium executable; if no
 * browser is available it prints SKIP and exits 0 unless --require-browser.
 */
'use strict';

import { openLiveHarness, findBrowserExecutable, sleep } from './lib/live-harness.mjs';

function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8000/index.html',
    requireBrowser: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') opts.url = argv[++i];
    else if (arg === '--require-browser') opts.requireBrowser = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  return opts;
}

const KEY_PROBE_SOURCE = `ramh16(2048)
fps16(30)
var k = 0
loc:frame
btn(87, k)
eql(k, 0, to:skip)
out(1)
loc:skip
syn()
jmp(to:frame)
`;

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (opts.help) {
    console.log(`Usage: node tools/live-harness-test.mjs [options]

Options:
  --url <url>         Bssembler page URL (default: http://127.0.0.1:8000/index.html)
  --require-browser   Fail instead of skipping when no local browser is available
  --json              Print the full self-test report as JSON
`);
    return;
  }
  if (!findBrowserExecutable()) {
    const msg = 'SKIP live harness test (no local Chrome/Chromium executable)';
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
    const storageBefore = await harness.backupStorage();

    // Verify a test key can be written and then removed by exact restore later.
    await harness.evaluate(() => localStorage.setItem('__live_harness_selftest__', '1'));

    await harness.evaluate(() => {
      window.__liveHarnessEvents = [];
      const record = (type, e) => {
        window.__liveHarnessEvents.push({
          type,
          time: performance.now(),
          which: e.which,
          keyCode: e.keyCode,
          code: e.code,
          key: e.key,
          trusted: e.isTrusted,
          repeat: e.repeat,
        });
      };
      window.addEventListener('keydown', (e) => record('down', e), true);
      window.addEventListener('keyup', (e) => record('up', e), true);
    });

    const run = await harness.runSource(KEY_PROBE_SOURCE, { minFps: 20 });
    check(!run.compileError, 'key probe compiles without errors', run.compileError || undefined);
    check(run.state.run === 'RUNNING', 'key probe is running', run.state.run);
    check(run.state.active === 'BODY#', 'active element is blurred to BODY after execute', run.state.active);
    check(Array.isArray(run.log) && run.log.length === 0, 'no OUT values before W is held', run.log && run.log.length);

    await harness.evaluate(() => { window.__liveHarnessEvents = []; });
    const holdStarted = Date.now();
    const holdReturnedMs = await harness.hold('w', 500);
    const holdWallMs = Date.now() - holdStarted;
    await sleep(180);
    const logAfterHold = await harness.readLog();
    const eventsAfterHold = await harness.evaluate(() => window.__liveHarnessEvents.slice());
    await sleep(250);
    const logAfterRelease = await harness.readLog();

    const down = eventsAfterHold.filter((e) => e.type === 'down');
    const up = eventsAfterHold.filter((e) => e.type === 'up');
    check(down.length === 1 && up.length === 1, 'one keydown and one keyup recorded during hold', { down: down.length, up: up.length });
    const d = down[0] || {};
    const u = up[0] || {};
    check(d.trusted === true && u.trusted === true, 'keydown/keyup are trusted (isTrusted=true)', { down: d.trusted, up: u.trusted });
    check(d.which === 87 && u.which === 87 && d.keyCode === 87 && u.keyCode === 87, 'events carry Windows virtual-key 87 (W)', { down: { which: d.which, keyCode: d.keyCode }, up: { which: u.which, keyCode: u.keyCode } });
    check(d.code === 'KeyW' && u.code === 'KeyW' && d.key === 'w' && u.key === 'w', 'events carry KeyW code and w key', { down: { code: d.code, key: d.key }, up: { code: u.code, key: u.key } });
    const eventHoldMs = typeof d.time === 'number' && typeof u.time === 'number' ? u.time - d.time : -1;
    check(eventHoldMs >= 450 && eventHoldMs <= 650, 'keydown-to-keyup span matches the ~500 ms hold', eventHoldMs);
    check(holdReturnedMs >= 480 && holdWallMs >= 480, 'hold() duration is a real wall-clock hold', { holdReturnedMs, holdWallMs });

    const framesHeld = logAfterHold.length;
    check(framesHeld >= 8 && framesHeld <= 24, 'W held at 30 Hz emits a continuous run of OUT frames (~15)', framesHeld);
    check(logAfterRelease.length === framesHeld, 'OUT stops after keyup (no held-key repeat)', { afterHold: framesHeld, afterRelease: logAfterRelease.length });
    check(logAfterRelease.every((v) => v === 1), 'held-frame OUT values are 1', logAfterRelease.slice(0, 8));

    // Arrow key mapping through press() (short real tap, not a hold).
    await harness.evaluate(() => { window.__liveHarnessEvents = []; });
    await harness.press('ArrowRight', { holdMs: 80 });
    await sleep(120);
    const arrowEvents = await harness.evaluate(() => window.__liveHarnessEvents.slice());
    const arrowDown = arrowEvents.find((e) => e.type === 'down');
    const arrowUp = arrowEvents.find((e) => e.type === 'up');
    check(!!arrowDown && !!arrowUp && arrowDown.trusted === true && arrowUp.trusted === true, 'press() sends trusted ArrowRight down/up', arrowEvents);
    check(!!arrowDown && arrowDown.which === 39 && arrowDown.code === 'ArrowRight' && !!arrowUp && arrowUp.which === 39, 'ArrowRight maps to virtual-key 39', arrowDown);

    // Exact localStorage restore removes the test key and restores all originals.
    await harness.restoreStorage(storageBefore);
    const storageAfter = await harness.evaluate(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        out[k] = localStorage.getItem(k);
      }
      return out;
    });
    check(JSON.stringify(storageAfter) === JSON.stringify(storageBefore), 'localStorage restored exactly (no leftover test keys)', { beforeKeys: Object.keys(storageBefore).length, afterKeys: Object.keys(storageAfter).length });
    check(!('__live_harness_selftest__' in storageAfter), 'test localStorage key removed on restore');

    // Console capture surface (the page logs during startup/compile).
    check(Array.isArray(harness.consoleMessages) && harness.consoleMessages.length > 0, 'console messages are captured by the harness', harness.consoleMessages.length);
    check(harness.dialogs.length === 0, 'no unexpected browser dialogs appeared', harness.dialogs);

    const failures = checks.filter((c) => !c.ok);
    const report = {
      schema: 'bssembler-live-harness-test',
      version: 1,
      generator: 'tools/live-harness-test.mjs',
      browser: harness.chromePath,
      checks: { total: checks.length, passed: checks.length - failures.length, failed: failures.length },
      checksList: checks,
      hold: { events: eventsAfterHold, eventHoldMs, holdReturnedMs, holdWallMs, framesHeld },
    };
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const c of checks) {
        if (!c.ok) console.error('FAIL ' + c.name + (c.detail !== undefined ? ' :: ' + JSON.stringify(c.detail) : ''));
      }
      if (failures.length) {
        console.error(`FAIL live harness test (${checks.length - failures.length}/${checks.length} checks)`);
      } else {
        console.log(`PASS live harness test (${checks.length} checks)`);
        console.log(`  browser: ${harness.chromePath}`);
        console.log(`  trusted hold: keydown->keyup ${eventHoldMs.toFixed(1)} ms, ${framesHeld} frames at 30 Hz, stopped after keyup`);
      }
    }
    if (failures.length) exitCode = 1;
  } catch (err) {
    console.error('FAIL live harness test: ' + (err && err.stack ? err.stack : err));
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
