// Shared live-browser harness for Bssembler verification tools.
//
// Launches an isolated Chrome/Chromium instance with a temporary profile,
// attaches through the Chrome DevTools Protocol (CDP), and exposes the
// repeated live-test plumbing used by the verify-*.mjs scripts:
//   * deterministic navigation/readiness waits and console capture
//   * page-side localStorage backup/restore
//   * ROM upload, source compile, emulate/reset/execute helpers
//   * state, #log and logical 256x256 canvas helpers
//   * real trusted keyboard down/up/press/hold events (Input.dispatchKeyEvent)
//
// It intentionally does not use synthetic DOM KeyboardEvents and does not
// touch the user's normal browser tabs/profile. Requires Node's built-in
// WebSocket (Node 22+).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const LIVE_HARNESS_SCHEMA = 'bssembler-live-harness';
export const DEFAULT_MIN_FPS = 24;
const DEFAULT_COMMAND_TIMEOUT_MS = 60000;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findBrowserExecutable(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.BSSEMBLER_LIVE_BROWSER) candidates.push(process.env.BSSEMBLER_LIVE_BROWSER);
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === 'win32') {
    const roots = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    for (const root of roots) {
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      candidates.push(name);
    }
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
        const full = path.join(dir, candidate);
        if (fs.existsSync(full)) return full;
      }
    }
  }
  return null;
}

class CdpConnection {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Set();
  }

  async connect() {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onError = (err) => { cleanup(); reject(new Error('CDP WebSocket error: ' + (err && err.message ? err.message : 'connection failed'))); };
      const cleanup = () => {
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
    });
    ws.addEventListener('message', (ev) => this._onMessage(ev.data));
    ws.addEventListener('close', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  _onMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch (_) { return; }
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
      else entry.resolve(msg.result || {});
      return;
    }
    for (const handler of this.handlers) {
      try { handler(msg); } catch (_) { /* keep event dispatch alive */ }
    }
  }

  send(method, params = {}, sessionId, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP connection is not open (${method})`));
    }
    const id = this.nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs} ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify(message));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  onEvent(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  close() {
    try { this.ws && this.ws.close(); } catch (_) { /* ignore */ }
  }
}

// Installed in the page's main world once per document. All methods run in
// the page context and only return small JSON-serializable results (except
// readLogical, which stays in-page for pixel analysis helpers).
function pageHelpersInstaller() {
  const H = {};
  const byId = (id) => document.getElementById(id);
  const state = () => {
    const bankEl = byId('rom-bank');
    return {
      err: byId('compiler-errors').innerText,
      run: byId('run-state').innerText,
      fps: byId('screen-fps').innerText,
      ram: byId('memory-height').value,
      bank: bankEl ? bankEl.textContent : '',
      cursor: byId('cursor-pos').innerText,
      cmd: byId('command').innerText,
      popupHidden: byId('popup').classList.contains('hidden'),
      active: document.activeElement
        ? document.activeElement.tagName + '#' + document.activeElement.id
        : '',
    };
  };
  const readLog = () => {
    const values = [];
    const rows = document.querySelectorAll('#log p');
    for (const row of rows) {
      const content = row.children[0];
      const stack = row.children[1];
      const value = parseInt(content ? content.innerText : row.innerText, 10);
      let count = 1;
      if (stack && /(?:^|\s)stack(?:\s|$)/.test(stack.className)) {
        const n = parseInt(stack.innerText, 10);
        if (Number.isFinite(n)) count = n + 1;
      }
      for (let i = 0; i < count; i++) values.push(value);
    }
    return values;
  };
  const readLogical = () => {
    const cv = byId('screen');
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = false;
    x.drawImage(cv, 0, 0, 256, 256);
    return x.getImageData(0, 0, 256, 256).data;
  };
  const bytesToBase64 = (bytes) => {
    let out = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(out);
  };
  const digest = async (data) => {
    const d = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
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
  const pngDataUrl = () => {
    const cv = byId('screen');
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = false;
    x.drawImage(cv, 0, 0, 256, 256);
    return c.toDataURL('image/png');
  };
  const setSource = (src) => {
    const ta = byId('bscript-code');
    ta.value = src;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    byId('bscript-compile-v2').click();
    return state().err;
  };
  const blur = () => {
    const active = document.activeElement;
    if (active && active !== document.body && typeof active.blur === 'function') active.blur();
    return state().active;
  };

  H.state = state;
  H.readLog = readLog;
  H.readLogical = readLogical;
  H.readLogicalBase64 = () => bytesToBase64(readLogical());
  H.digest = digest;
  H.regionStats = regionStats;
  H.diffInfo = diffInfo;
  H.pngDataUrl = pngDataUrl;
  H.setSource = setSource;
  H.blur = blur;
  window.__bssHarness = H;
}

const KEY_ALIASES = new Map([
  [' ', 'Space'],
  ['space', 'Space'],
  ['spacebar', 'Space'],
  ['esc', 'Escape'],
  ['escape', 'Escape'],
  ['enter', 'Enter'],
  ['tab', 'Tab'],
  ['left', 'ArrowLeft'],
  ['right', 'ArrowRight'],
  ['up', 'ArrowUp'],
  ['down', 'ArrowDown'],
]);

function keyDefinition(key) {
  if (typeof key !== 'string' || key.length === 0) throw new Error('key must be a non-empty string');
  const canonical = KEY_ALIASES.get(key.toLowerCase()) || key;
  if (/^[a-z]$/i.test(canonical)) {
    const lower = canonical.toLowerCase();
    const upper = canonical.toUpperCase();
    return { key: lower, code: 'Key' + upper, vk: upper.charCodeAt(0) };
  }
  if (/^[0-9]$/.test(canonical)) {
    return { key: canonical, code: 'Digit' + canonical, vk: canonical.charCodeAt(0) };
  }
  const named = {
    Space: { key: ' ', code: 'Space', vk: 32 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    Enter: { key: 'Enter', code: 'Enter', vk: 13 },
    Escape: { key: 'Escape', code: 'Escape', vk: 27 },
    Tab: { key: 'Tab', code: 'Tab', vk: 9 },
    Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    Delete: { key: 'Delete', code: 'Delete', vk: 46 },
    Home: { key: 'Home', code: 'Home', vk: 36 },
    End: { key: 'End', code: 'End', vk: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
    Shift: { key: 'Shift', code: 'ShiftLeft', vk: 16 },
    Control: { key: 'Control', code: 'ControlLeft', vk: 17 },
    Alt: { key: 'Alt', code: 'AltLeft', vk: 18 },
  };
  if (named[canonical]) return named[canonical];
  throw new Error('Unsupported key: ' + key);
}

export class LiveHarness {
  constructor(options) {
    this.options = options;
    this.child = options.child;
    this.userDataDir = options.userDataDir;
    this.chromePath = options.chromePath;
    this.url = options.url;
    this.cdp = options.cdp;
    this.sessionId = options.sessionId;
    this.targetId = options.targetId;
    this.consoleMessages = [];
    this.dialogs = [];
    this.storageSnapshot = null;
    this.closed = false;
    this._unsubscribe = null;
  }

  async evaluate(fn, ...args) {
    let expression;
    if (typeof fn === 'string') {
      expression = args.length
        ? `(${fn})(${args.map((a) => JSON.stringify(a)).join(', ')})`
        : fn;
    } else {
      expression = `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(', ')})`;
    }
    const res = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, this.sessionId);
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'page evaluation failed';
      throw new Error(String(text));
    }
    return res.result ? res.result.value : undefined;
  }

  async waitFor(predicate, options = {}) {
    const timeout = options.timeout ?? 5000;
    const interval = options.interval ?? 25;
    const label = options.label || 'condition';
    const args = options.args || [];
    const deadline = Date.now() + timeout;
    let lastError = null;
    for (;;) {
      try {
        const ok = await this.evaluate(predicate, ...args);
        if (ok) return ok;
        lastError = null;
      } catch (err) {
        lastError = err;
      }
      if (Date.now() >= deadline) {
        const detail = lastError ? ` (${lastError.message})` : '';
        throw new Error(`Timed out after ${timeout} ms waiting for ${label}${detail}`);
      }
      await sleep(interval);
    }
  }

  async navigate(url, options = {}) {
    const timeout = options.timeout ?? 15000;
    await this.cdp.send('Page.navigate', { url }, this.sessionId);
    await this.waitFor(
      () => document.readyState === 'complete' && !!document.getElementById('bscript-code') && !!document.getElementById('screen'),
      { timeout, label: 'Bssembler page ready' }
    );
    await this.cdp.send('Page.bringToFront', {}, this.sessionId);
    await this.installHelpers();
  }

  async installHelpers() {
    await this.evaluate(`(${pageHelpersInstaller.toString()})()`);
  }

  async uploadFile(selector, filePath) {
    await this.cdp.send('DOM.enable', {}, this.sessionId);
    const doc = await this.cdp.send('DOM.getDocument', { depth: 0, pierce: true }, this.sessionId);
    const found = await this.cdp.send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector,
    }, this.sessionId);
    if (!found || !found.nodeId) throw new Error('Could not find file input: ' + selector);
    await this.cdp.send('DOM.setFileInputFiles', {
      files: [path.resolve(filePath)],
      nodeId: found.nodeId,
    }, this.sessionId);
  }

  async loadRom(filePath) {
    await this.uploadFile('#rom-file', filePath);
    // The change handler awaits file.text(), calls importRomText(), then
    // clears the input value. Waiting for that clear is a deterministic
    // completion signal (no fixed sleep needed).
    await this.waitFor(
      () => {
        const el = document.getElementById('rom-file');
        return !!el && el.files && el.files.length === 0;
      },
      { timeout: 5000, label: 'ROM import completed' }
    );
    await sleep(40);
  }

  async backupStorage() {
    const entries = await this.evaluate(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        out[k] = localStorage.getItem(k);
      }
      return out;
    });
    this.storageSnapshot = entries;
    return entries;
  }

  async restoreStorage(snapshot) {
    const entries = snapshot ?? this.storageSnapshot;
    if (!entries) return;
    await this.evaluate((values) => {
      localStorage.clear();
      for (const [k, v] of Object.entries(values)) localStorage.setItem(k, v);
    }, entries);
  }

  async readState() {
    return this.evaluate(() => window.__bssHarness.state());
  }

  async readLog() {
    return this.evaluate(() => window.__bssHarness.readLog());
  }

  async readLogicalBase64() {
    return this.evaluate(() => window.__bssHarness.readLogicalBase64());
  }

  async captureLogicalPng() {
    const dataUrl = await this.evaluate(() => window.__bssHarness.pngDataUrl());
    const prefix = 'data:image/png;base64,';
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) {
      throw new Error('unexpected logical canvas PNG data URL');
    }
    const png = Buffer.from(dataUrl.slice(prefix.length), 'base64');
    if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('invalid logical canvas PNG');
    return png;
  }

  async compileSource(source) {
    return this.evaluate((src) => window.__bssHarness.setSource(src), source);
  }

  async ensurePopup() {
    const hidden = await this.evaluate(() => document.getElementById('popup').classList.contains('hidden'));
    if (hidden) {
      await this.evaluate(() => document.getElementById('binary-emulate-v2').click());
      await this.waitFor(
        () => !document.getElementById('popup').classList.contains('hidden'),
        { timeout: 4000, label: 'emulator popup visible' }
      );
    }
  }

  async resetEmulator() {
    await this.evaluate(() => document.getElementById('emulate-reset').click());
    await this.blurActive();
  }

  async execute() {
    await this.ensurePopup();
    await this.evaluate(() => document.getElementById('emulate-execute').click());
    await this.blurActive();
    await this.waitFor(
      () => window.__bssHarness.state().run === 'RUNNING',
      { timeout: 4000, label: 'emulator running' }
    );
  }

  async waitForLogCount(count, options = {}) {
    return this.waitFor(
      (expected) => window.__bssHarness.readLog().length >= expected,
      { args: [count], timeout: options.timeout ?? 4000, label: `log count >= ${count}` }
    );
  }

  async runSource(source, options = {}) {
    const compileError = await this.compileSource(source);
    if (compileError) {
      return { compileError, state: await this.readState(), log: null };
    }
    await this.ensurePopup();
    await this.evaluate(() => document.getElementById('emulate-execute').click());
    await this.blurActive();
    await this.waitFor(
      () => window.__bssHarness.state().run === 'RUNNING',
      { timeout: options.runTimeoutMs ?? 4000, label: 'emulator running' }
    );
    if (options.logCount !== undefined) {
      try {
        await this.waitForLogCount(options.logCount, { timeout: options.logTimeoutMs ?? 4000 });
      } catch (_) { /* state/log checks report the failure */ }
    }
    if (options.waitFps !== false) {
      const minFps = options.minFps ?? DEFAULT_MIN_FPS;
      try {
        await this.waitFor(
          (fps) => {
            const st = window.__bssHarness.state();
            return st.run === 'RUNNING'
              && Number(st.fps) >= fps
              && (st.cmd === 'JMP' || st.cmd === 'SYN' || st.cmd === 'DLY');
          },
          { args: [minFps], timeout: options.fpsTimeoutMs ?? 4000, label: `emulator settled at >= ${minFps} fps` }
        );
      } catch (_) { /* state checks report the failure */ }
    }
    if (options.settleMs) await sleep(options.settleMs);
    const state = await this.readState();
    const log = options.readLog === false ? null : await this.readLog();
    return { compileError: '', state, log };
  }

  async blurActive() {
    return this.evaluate(() => window.__bssHarness.blur());
  }

  async keyDown(key) {
    const def = keyDefinition(key);
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.vk,
      nativeVirtualKeyCode: def.vk,
      autoRepeat: false,
      isKeypad: false,
      location: 0,
    }, this.sessionId);
  }

  async keyUp(key) {
    const def = keyDefinition(key);
    await this.cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.vk,
      nativeVirtualKeyCode: def.vk,
      autoRepeat: false,
      isKeypad: false,
      location: 0,
    }, this.sessionId);
  }

  async hold(key, durationMs) {
    const started = Date.now();
    await this.keyDown(key);
    try {
      await sleep(durationMs);
    } finally {
      await this.keyUp(key);
    }
    return Date.now() - started;
  }

  async press(key, options = {}) {
    const holdMs = options.holdMs ?? 50;
    return this.hold(key, holdMs);
  }

  get consoleErrors() {
    return this.consoleMessages.filter((m) =>
      m.kind === 'exception'
      || (m.kind === 'console' && (m.type === 'error' || m.type === 'assert'))
      || (m.kind === 'log' && m.level === 'error')
    );
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this._unsubscribe) this._unsubscribe();
    try { await this.cdp.send('Browser.close', {}, undefined, 3000); } catch (_) { /* ignore */ }
    await sleep(100);
    try { this.cdp.close(); } catch (_) { /* ignore */ }
    if (this.child && !this.child.killed) {
      try { this.child.kill(); } catch (_) { /* ignore */ }
      await Promise.race([
        new Promise((resolve) => this.child.once('exit', resolve)),
        sleep(1500),
      ]);
      try { if (this.child.exitCode === null) this.child.kill('SIGKILL'); } catch (_) { /* ignore */ }
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        break;
      } catch (_) {
        await sleep(150);
      }
    }
  }
}

export async function openLiveHarness(options = {}) {
  const url = options.url || 'http://127.0.0.1:8000/index.html';
  const chromePath = findBrowserExecutable(options.chromePath);
  if (!chromePath) throw new Error('No Chrome/Edge executable found for live harness');
  const headless = options.headless !== false;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-live-'));
  const width = options.width ?? 1200;
  const height = options.height ?? 900;
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=Translate,TranslateUI,MediaRouter,OptimizationHints',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--force-device-scale-factor=1',
    `--window-size=${width},${height}`,
    '--window-position=0,0',
  ];
  if (headless) args.unshift('--headless=new');
  args.push('about:blank');

  let stderr = '';
  const child = spawn(chromePath, args, {
    cwd: options.cwd || process.cwd(),
    windowsHide: headless,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 8000) stderr += String(chunk);
  });
  let exitedEarly = null;
  child.once('exit', (code, signal) => { exitedEarly = { code, signal }; });

  const cleanupFailure = async () => {
    try { child.kill(); } catch (_) { /* ignore */ }
    await sleep(100);
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (_) { /* ignore */ }
  };

  try {
    const activePortFile = path.join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + 15000;
    let port = null;
    let wsPath = null;
    while (Date.now() < deadline) {
      if (exitedEarly) throw new Error(`Browser exited during startup (code ${exitedEarly.code}): ${stderr.slice(-1000)}`);
      if (fs.existsSync(activePortFile)) {
        const lines = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
        if (lines.length >= 2 && lines[0]) {
          port = Number(lines[0]);
          wsPath = lines[1];
          break;
        }
      }
      await sleep(50);
    }
    if (!port || !wsPath) throw new Error('Timed out waiting for browser DevTools port: ' + stderr.slice(-1000));

    const cdp = new CdpConnection(`ws://127.0.0.1:${port}${wsPath}`);
    await cdp.connect();
    const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const attached = await cdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    const sessionId = attached.sessionId;
    if (!sessionId) throw new Error('CDP attach did not return a session id');

    const harness = new LiveHarness({
      options, child, userDataDir, chromePath, url, cdp, sessionId, targetId: created.targetId,
    });

    harness._unsubscribe = cdp.onEvent((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === 'Runtime.consoleAPICalled') {
        const p = msg.params || {};
        const text = (p.args || []).map((a) => {
          if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
          if (a.description !== undefined) return a.description;
          if (a.type === 'undefined') return 'undefined';
          return a.type || '';
        }).join(' ');
        harness.consoleMessages.push({ kind: 'console', type: p.type || 'log', text });
        if (harness.consoleMessages.length > 400) harness.consoleMessages.shift();
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails ? msg.params.exceptionDetails : {};
        const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'uncaught exception';
        harness.consoleMessages.push({ kind: 'exception', text: String(text) });
        if (harness.consoleMessages.length > 400) harness.consoleMessages.shift();
      } else if (msg.method === 'Log.entryAdded') {
        const e = msg.params && msg.params.entry ? msg.params.entry : {};
        harness.consoleMessages.push({ kind: 'log', level: e.level || 'info', text: String(e.text || '') });
        if (harness.consoleMessages.length > 400) harness.consoleMessages.shift();
      } else if (msg.method === 'Page.javascriptDialogOpening') {
        const d = msg.params || {};
        harness.dialogs.push({ type: d.type || 'alert', message: d.message || '' });
        cdp.send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {});
      }
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('DOM.enable', {}, sessionId);
    await harness.navigate(url, { timeout: options.navigateTimeoutMs ?? 15000 });
    return harness;
  } catch (err) {
    await cleanupFailure();
    throw err;
  }
}
