#!/usr/bin/env node
/* Root regression runner for Bssembler.
 *
 * Runs all headless core suites sequentially, then checks that bundled
 * templates/examples compile and that the service-worker precache manifest is
 * internally consistent and covers the app shell assets.
 *
 * Usage: node tools/run-all-tests.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { checkLinks } = require('./check-links.js');

const ROOT = path.resolve(__dirname, '..');
const SUITE_TIMEOUT_MS = 180000;

const SUITES = [
  { name: 'Sound Studio', script: 'soundEditor/test-core.js' },
  { name: 'Project workflow', script: 'tests/project-workflow-test.js' },
  { name: 'Sprite & Tile Studio', script: 'spriteEditor/test-core.js' },
  { name: 'Data Packer', script: 'dataPacker/test-core.js' },
  { name: 'Asset formats', script: 'tests/asset-formats-test.js' },
  { name: 'Sample core', script: 'tests/sample-core-test.js' },
  { name: 'Sample instructions', script: 'tests/sample-instruction-test.js' },
  { name: 'Sample playback', script: 'tests/sample-playback-test.js' },
  { name: 'Sample bank', script: 'tests/sample-bank-test.mjs' },
  { name: 'Bob-omb map', script: 'tests/bobomb-map-test.mjs' },
  { name: 'Bob-omb collision', script: 'tests/bobomb-collision-test.mjs' },
  { name: 'Bob-omb spawn', script: 'tests/bobomb-spawn-test.mjs' },
  { name: 'SM64 course toolkit', script: 'tests/sm64-toolkit-test.mjs' },
  { name: 'Bob-omb play', script: 'tests/bobomb-play-test.mjs' },
  { name: 'Bob-omb Stage 7 props', script: 'tests/bobomb-stage7-test.mjs' },
  { name: 'Bob-omb Stage 7 entities', script: 'tests/bobomb-entities-test.mjs' },
  { name: 'Bob-omb handedness', script: 'tests/bobomb-handedness-test.mjs' },
  { name: 'Punch-Out ROM audit', script: 'tests/punchout-rom-test.mjs' },
  { name: 'Punch-Out disassembler', script: 'tests/punchout-disasm-test.mjs' },
  { name: 'Punch-Out CHR extraction', script: 'tests/punchout-chr-test.mjs' },
  { name: 'Punch-Out ROM scan', script: 'tests/punchout-rom-scan-test.mjs' },
  { name: 'Punch-Out extraction pipeline', script: 'tests/punchout-extract-test.mjs' },
  { name: 'Punch-Out reference CPU', script: 'tests/punchout-refcpu-test.mjs' },
  { name: 'Punch-Out reference PPU/MMC2', script: 'tests/punchout-refppu-test.mjs' },
  { name: 'Punch-Out APU trace', script: 'tests/punchout-apu-trace-test.mjs' },
  { name: 'Punch-Out reference NES', script: 'tests/punchout-refnes-test.mjs' },
  { name: 'Punch-Out scenarios', script: 'tests/punchout-scenario-test.mjs' },
  { name: 'Punch-Out state dump', script: 'tests/punchout-state-dump-test.mjs' },
  { name: 'Punch-Out audio format', script: 'tests/punchout-audio-format-test.mjs' },
  { name: 'Punch-Out title prototype', script: 'tests/punchout-title-prototype-test.mjs' },
  { name: 'Punch-Out Glass Joe prototype', script: 'tests/punchout-glass-joe-prototype-test.mjs' },
  { name: 'Punch-Out gameplay capture', script: 'tests/punchout-gameplay-capture-test.mjs' },
  { name: 'Punch-Out dispatch recovery', script: 'tests/punchout-dispatch-recovery-test.mjs' },
  { name: 'Punch-Out Glass Joe dynamic', script: 'tests/punchout-glass-joe-dynamic-test.mjs' },
  { name: 'Punch-Out import pipeline', script: 'tests/punchout-import-test.mjs' },
  { name: 'Test Lab', script: 'testLab/test-core.js' },
  { name: 'Editor intelligence', script: 'tests/editor-intelligence-test.js' },
];

function formatDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function indentLines(text, prefix) {
  return text.split(/\r?\n/).map((line) => prefix + line).join('\n');
}

function runSuite(suite) {
  const started = Date.now();
  const scriptPath = path.join(ROOT, suite.script);
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: SUITE_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
  });
  const durationMs = Date.now() - started;
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  const timedOut = !!(result.error && result.error.code === 'ETIMEDOUT');
  const ok = !result.error && result.status === 0;

  let checks = null;
  if (ok) {
    const matches = [...output.matchAll(/(\d+)(?:\/\d+)? checks?\b/g)];
    if (matches.length) {
      checks = Math.max(...matches.map((match) => Number(match[1])));
    }
  }

  return {
    name: suite.name,
    script: suite.script,
    ok,
    checks,
    durationMs,
    output,
    timedOut,
    status: result.status,
    signal: result.signal,
    error: result.error,
  };
}

function createChecks() {
  const failures = [];
  let total = 0;
  function ok(condition, message) {
    total++;
    if (!condition) failures.push(message);
  }
  return { failures, ok, get total() { return total; } };
}

async function checkTemplatesAndExamples() {
  const { failures, ok } = createChecks();
  const summary = { templates: 0, examples: 0, romImages: 0 };

  let compiler;
  try {
    compiler = require(path.join(ROOT, 'soundEditor', 'sound-core.js'));
  } catch (error) {
    failures.push(`could not load compiler (soundEditor/sound-core.js): ${error.message}`);
    return { ok: false, failures, summary };
  }
  ok(typeof compiler.assembleBscript === 'function', 'sound-core.assembleBscript is available');

  function readJson(relPath) {
    try {
      return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
    } catch (error) {
      failures.push(`${relPath}: ${error.message}`);
      return null;
    }
  }

  function checkRegistry(relPath, key) {
    const doc = readJson(relPath);
    if (!doc) return;
    ok(Array.isArray(doc[key]) && doc[key].length > 0, `${relPath}: ${key} must be a non-empty array`);
    if (!Array.isArray(doc[key])) return;
    const seenIds = new Set();
    for (const [index, item] of doc[key].entries()) {
      const prefix = `${relPath}: ${key}[${index}]`;
      if (!item || typeof item !== 'object') {
        failures.push(`${prefix} is not an object`);
        continue;
      }
      ok(typeof item.id === 'string' && item.id.length > 0, `${prefix} has an id`);
      if (typeof item.id === 'string' && item.id.length > 0) {
        ok(!seenIds.has(item.id), `${prefix} has duplicate id "${item.id}"`);
        seenIds.add(item.id);
      }
      ok(typeof item.file === 'string' && item.file.length > 0, `${prefix} has a file`);
      if (typeof item.file === 'string' && item.file.length > 0) {
        const filePath = path.join(ROOT, path.dirname(relPath), item.file);
        ok(fs.existsSync(filePath), `${prefix} file exists: ${item.file}`);
      }
      if (typeof item.thumbnail === 'string' && item.thumbnail.length > 0) {
        const thumbPath = path.join(ROOT, path.dirname(relPath), item.thumbnail);
        ok(fs.existsSync(thumbPath), `${prefix} thumbnail exists: ${item.thumbnail}`);
      }
      if (typeof item.rom === 'string' && item.rom.length > 0) {
        const romPath = path.join(ROOT, path.dirname(relPath), item.rom);
        ok(fs.existsSync(romPath), `${prefix} ROM file exists: ${item.rom}`);
      }
    }
    return doc;
  }

  checkRegistry('templates/index.json', 'templates');
  checkRegistry('examples/gallery.json', 'items');

  async function compileDirectory(dirName, counterKey) {
    const dir = path.join(ROOT, dirName);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((name) => name.endsWith('.bs')).sort();
    } catch (error) {
      failures.push(`${dirName}: ${error.message}`);
      return;
    }
    ok(files.length > 0, `${dirName}: found at least one .bs file`);
    for (const file of files) {
      const relPath = `${dirName}/${file}`;
      const sourcePath = path.join(dir, file);
      try {
        const source = fs.readFileSync(sourcePath, 'utf8');
        ok(source.trim().length > 0, `${relPath}: source is not empty`);
        const result = await compiler.assembleBscript(source);
        const byteLength = result && result.bytes ? result.bytes.length : 0;
        ok(byteLength > 0, `${relPath}: compiled binary is not empty`);
        ok(
          !!(result && result.bits) && result.bits.replace(/\n/g, '').length === byteLength * 8,
          `${relPath}: bit length matches byte length`
        );
        summary[counterKey]++;
      } catch (error) {
        failures.push(`${relPath}: compile failed: ${error.message}`);
      }
    }
  }

  await compileDirectory('templates', 'templates');
  await compileDirectory('examples', 'examples');

  const examplesDir = path.join(ROOT, 'examples');
  let romFiles = [];
  try {
    romFiles = fs.readdirSync(examplesDir).filter((name) => name.endsWith('.bsrom')).sort();
  } catch (error) {
    failures.push(`examples: ${error.message}`);
  }
  for (const file of romFiles) {
    const relPath = `examples/${file}`;
    try {
      const text = fs.readFileSync(path.join(examplesDir, file), 'utf8');
      ok(text.startsWith('BSROM 1'), `${relPath}: starts with BSROM 1 header`);
      summary.romImages++;
    } catch (error) {
      failures.push(`${relPath}: ${error.message}`);
    }
  }

  return { ok: failures.length === 0, failures, summary };
}

async function checkServiceWorker() {
  const { failures, ok } = createChecks();
  const summary = { cacheName: '(none)', assetCount: 0 };

  let source;
  try {
    source = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  } catch (error) {
    failures.push(`sw.js: ${error.message}`);
    return { ok: false, failures, summary };
  }

  const cacheNames = [...source.matchAll(/caches\.open\(\s*(['"])([^'"]+)\1\s*\)/g)].map((match) => match[2]);
  const uniqueCacheNames = [...new Set(cacheNames)];
  ok(uniqueCacheNames.length === 1, `sw.js must use one cache name (found: ${uniqueCacheNames.join(', ') || 'none'})`);
  const cacheName = uniqueCacheNames[0] || '(none)';
  summary.cacheName = cacheName;
  ok(/^v\d+$/.test(cacheName), `sw.js cache name must be versioned as v<number> (found: ${cacheName})`);

  let installHandler = null;
  let activateHandler = null;
  let fetchHandler = null;
  let precached = null;
  let cachedResponse;
  const openedCaches = [];
  const deletedCaches = [];
  const runtimePuts = [];
  const networkResponse = { ok: true, type: 'basic', status: 200, clone() { return this; } };

  const cacheStub = {
    async addAll(resources) {
      precached = Array.from(resources);
    },
    async put(request, response) {
      runtimePuts.push({ request, response });
    },
    async match() {
      return cachedResponse;
    },
  };
  const sandbox = {
    self: {
      addEventListener(type, handler) {
        if (type === 'install') installHandler = handler;
        if (type === 'activate') activateHandler = handler;
        if (type === 'fetch') fetchHandler = handler;
      },
      skipWaiting() {},
      clients: {
        async claim() {},
      },
    },
    caches: {
      async open(name) {
        openedCaches.push(name);
        return cacheStub;
      },
      async match() {
        return cachedResponse;
      },
      async keys() {
        return [cacheName, 'v0-stale'];
      },
      async delete(name) {
        deletedCaches.push(name);
        return true;
      },
    },
    fetch: async () => networkResponse,
    console: { log() {}, warn() {}, error() {} },
  };

  try {
    vm.runInNewContext(source, sandbox, { filename: 'sw.js', timeout: 1000 });
  } catch (error) {
    failures.push(`sw.js: failed to evaluate: ${error.message}`);
    return { ok: false, failures, summary };
  }

  ok(typeof installHandler === 'function', 'sw.js registers an install handler');
  ok(typeof activateHandler === 'function', 'sw.js registers an activate handler');
  ok(typeof fetchHandler === 'function', 'sw.js registers a fetch handler');

  if (typeof installHandler === 'function') {
    const waits = [];
    try {
      installHandler({
        waitUntil(promise) {
          waits.push(promise);
        },
      });
      await Promise.all(waits);
    } catch (error) {
      failures.push(`sw.js: install handler failed: ${error.message}`);
    }
  }

  if (typeof activateHandler === 'function') {
    const waits = [];
    try {
      activateHandler({
        waitUntil(promise) {
          waits.push(promise);
        },
      });
      await Promise.all(waits);
    } catch (error) {
      failures.push(`sw.js: activate handler failed: ${error.message}`);
    }
    ok(deletedCaches.includes('v0-stale'), 'sw.js activate handler deletes stale cache versions');
    ok(!deletedCaches.includes(cacheName), 'sw.js activate handler keeps the current cache');
  }

  ok(Array.isArray(precached), 'sw.js install handler precaches a resource list');
  if (Array.isArray(precached)) {
    summary.assetCount = precached.length;
    ok(precached.length > 0, 'sw.js precache list is not empty');
    const seen = new Set();
    const precachedNorm = new Set();

    for (const resource of precached) {
      ok(typeof resource === 'string' && resource.length > 0, `sw.js precache entry is a non-empty string: ${String(resource)}`);
      if (typeof resource !== 'string' || resource.length === 0) continue;
      ok(!seen.has(resource), `sw.js precache list has duplicate entry: ${resource}`);
      seen.add(resource);
      ok(resource.startsWith('./'), `sw.js precache entry must be relative (./...): ${resource}`);
      ok(!resource.includes('\\') && !resource.includes('?') && !resource.includes('#'), `sw.js precache entry is a clean path: ${resource}`);
      const relativePath = resource.replace(/^\.\//, '');
      const absolutePath = relativePath ? path.resolve(ROOT, relativePath) : ROOT;
      const withinRoot = absolutePath === ROOT || absolutePath.startsWith(ROOT + path.sep);
      ok(withinRoot, `sw.js precache entry stays inside the repository: ${resource}`);
      if (withinRoot) {
        let stat = null;
        try {
          stat = fs.statSync(absolutePath);
        } catch (error) {
          // Reported below.
        }
        ok(!!stat, `sw.js precache entry exists: ${resource}`);
        if (stat && stat.isFile()) {
          ok(stat.size > 0, `sw.js precache entry is not empty: ${resource}`);
        }
        if (stat && stat.isDirectory()) {
          ok(fs.existsSync(path.join(absolutePath, 'index.html')), `sw.js cached directory has index.html: ${resource}`);
        }
      }
      if (resource !== './') precachedNorm.add('./' + relativePath.replace(/\\/g, '/'));
    }

    // Shell pages must not reference local scripts/styles that are absent
    // from the install-time cache (runtime cache-first would miss them offline
    // after a fresh install).
    const shellPages = ['index.html', 'src/pages/memory.html', 'src/pages/documentation.html'];
    for (const page of shellPages) {
      let html = '';
      try {
        html = fs.readFileSync(path.join(ROOT, page), 'utf8');
      } catch (error) {
        failures.push(`${page}: ${error.message}`);
        continue;
      }
      const refs = new Set();
      for (const match of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) refs.add(match[1]);
      for (const match of html.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) refs.add(match[1]);
      const pageDir = path.posix.dirname(page);
      for (const ref of refs) {
        if (/^(?:[a-z]+:)?\/\//i.test(ref) || /^(?:data:|#)/i.test(ref)) continue;
        const cleanRef = ref.split(/[?#]/)[0];
        if (!cleanRef || cleanRef.endsWith('/')) continue;
        const resolvedRef = cleanRef.startsWith('/')
          ? cleanRef.slice(1)
          : path.posix.normalize(path.posix.join(pageDir === '.' ? '' : pageDir, cleanRef));
        const normalizedRef = './' + resolvedRef.replace(/^\.\//, '');
        ok(precachedNorm.has(normalizedRef), `sw.js precaches ${normalizedRef} referenced by ${page}`);
      }
    }
  }

  if (typeof fetchHandler === 'function') {
    // Online GET: the network response wins over a stale cached copy and refreshes the cache.
    cachedResponse = { ok: true, stale: true, clone() { return this; } };
    let onlinePromise = null;
    try {
      fetchHandler({
        request: { method: 'GET', url: 'http://127.0.0.1:8000/index.html' },
        respondWith(promise) {
          onlinePromise = promise;
        },
      });
    } catch (error) {
      failures.push(`sw.js: fetch handler threw for GET: ${error.message}`);
    }
    const onlineResponse = onlinePromise ? await onlinePromise : null;
    ok(onlineResponse === networkResponse, 'sw.js fetch handler prefers the network response for GET requests');
    ok(runtimePuts.length === 1, 'sw.js fetch handler refreshes the runtime cache from the network');

    // Offline GET: fall back to the cached copy when the network fails.
    sandbox.fetch = async () => {
      throw new Error('offline');
    };
    cachedResponse = { ok: true, offline: true, clone() { return this; } };
    let offlinePromise = null;
    try {
      fetchHandler({
        request: { method: 'GET', url: 'http://127.0.0.1:8000/index.html' },
        respondWith(promise) {
          offlinePromise = promise;
        },
      });
    } catch (error) {
      failures.push(`sw.js: fetch handler threw for offline GET: ${error.message}`);
    }
    const offlineResponse = offlinePromise ? await offlinePromise : null;
    ok(offlineResponse === cachedResponse, 'sw.js fetch handler falls back to the cache when offline');

    // Non-GET requests are left to the browser.
    let interceptedNonGet = false;
    fetchHandler({
      request: { method: 'POST' },
      respondWith() {
        interceptedNonGet = true;
      },
    });
    ok(!interceptedNonGet, 'sw.js fetch handler ignores non-GET requests');
  }

  let sketchSource = '';
  try {
    sketchSource = fs.readFileSync(path.join(ROOT, 'src', 'ide', 'sketch.js'), 'utf8');
  } catch (error) {
    failures.push(`src/ide/sketch.js: ${error.message}`);
  }
  if (sketchSource) {
    const registration = sketchSource.match(/navigator\.serviceWorker\.register\(([\s\S]{0,400}?)\);/);
    ok(!!registration && registration[1].includes('./sw.js'), 'sketch.js registers ./sw.js');
    ok(!!registration && !/\bscope\s*:/.test(registration[1]), 'sketch.js lets sw.js use its default relative scope');
    ok(!/askplays/i.test(registration ? registration[0] : ''), 'sketch.js service worker registration does not hard-code a deployment path');
  }

  return { ok: failures.length === 0, failures, summary };
}

async function main() {
  const results = [];
  console.log('Bssembler regression checks');
  console.log('');

  for (const suite of SUITES) {
    const result = runSuite(suite);
    results.push(result);
    if (result.ok) {
      const checkText = result.checks === null ? '' : `, ${result.checks} checks`;
      console.log(`PASS  ${result.name} (${formatDuration(result.durationMs)}${checkText})`);
    } else {
      const reason = result.timedOut
        ? `timed out after ${SUITE_TIMEOUT_MS} ms`
        : result.error
          ? `error: ${result.error.message}`
          : result.signal
            ? `signal ${result.signal}`
            : `exit ${result.status}`;
      console.log(`FAIL  ${result.name} (${formatDuration(result.durationMs)}, ${reason})`);
      const lines = [result.output];
      if (result.error && !result.timedOut && !result.output.includes(result.error.message)) {
        lines.push(result.error.message);
      }
      const details = lines.filter(Boolean).join('\n');
      if (details) console.log(indentLines(details, '      '));
      console.log(`      script: ${result.script}`);
    }
  }

  const staticTasks = [
    { name: 'Templates & examples', run: checkTemplatesAndExamples },
    { name: 'Service worker cache', run: checkServiceWorker },
    { name: 'Links & references', run: async () => checkLinks() },
  ];

  for (const task of staticTasks) {
    const started = Date.now();
    let result;
    try {
      result = await task.run();
    } catch (error) {
      result = { ok: false, failures: [error && error.stack ? error.stack : String(error)], summary: {} };
    }
    const durationMs = Date.now() - started;
    results.push({ name: task.name, ok: result.ok });
    if (result.ok) {
      let detail = '';
      if (task.name === 'Templates & examples') {
        detail = `, ${result.summary.templates} templates, ${result.summary.examples} examples, ${result.summary.romImages} ROM images`;
      } else if (task.name === 'Service worker cache') {
        detail = `, cache ${result.summary.cacheName}, ${result.summary.assetCount} assets`;
      } else if (task.name === 'Links & references') {
        detail = `, ${result.summary.linksChecked} links in ${result.summary.markdownFiles} Markdown + ${result.summary.htmlFiles} HTML files, ${result.summary.manifestRefs} manifest refs`;
      }
      console.log(`PASS  ${task.name} (${formatDuration(durationMs)}${detail})`);
    } else {
      console.log(`FAIL  ${task.name} (${formatDuration(durationMs)})`);
      for (const failure of result.failures) {
        console.log(`      - ${failure}`);
      }
    }
  }

  console.log('');
  const failed = results.filter((result) => !result.ok);
  if (failed.length) {
    console.log(`${failed.length} of ${results.length} groups failed:`);
    for (const result of failed) console.log(`  - ${result.name}`);
    process.exitCode = 1;
    return;
  }

  const suiteChecks = results
    .filter((result) => typeof result.checks === 'number')
    .reduce((sum, result) => sum + result.checks, 0);
  console.log(`All ${results.length} groups passed (${SUITES.length} suites, ${results.length - SUITES.length} asset checks, ${suiteChecks} suite assertions).`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
