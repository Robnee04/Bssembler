/* Bssembler Test & Capture Lab harness.
 * Injected into a hidden same-origin iframe running ../index.html.
 * Runs in the app frame's own JavaScript world so it can drive the real
 * compiler / assembler / emulator deterministically without touching the
 * user's editor tab or persistent localStorage.
 *
 * Requires window.BssTestCore (testLab/test-core.js injected first).
 */
(function () {
  'use strict';

  var core = window.BssTestCore;
  if (!core) throw new Error('BssTestLab harness requires BssTestCore in the app frame');

  var realNow = performance.now.bind(performance);
  var sCv = document.getElementById('screen');
  var sCtx = sCv.getContext('2d');
  var logElt = document.getElementById('log');
  var SYN_OP = CMDs.indexOf('SYN');
  var DLY_OP = CMDs.indexOf('DLY');

  // ---- saved originals ------------------------------------------------------
  var original = {
    scale: scale,
    scaleMode: scaleMode,
    targetFps: targetFps,
    userTargetFps: userTargetFps,
    overclocked: overclocked,
    userOverclocked: userOverclocked,
    userMemoryHeight: userMemoryHeight,
    fontMode: fontMode,
    screenColor: screenColor,
    jumpMode: jumpMode,
    random: Math.random,
    perfNow: performance.now,
    alert: window.alert,
    confirm: window.confirm,
    prompt: window.prompt,
    bscript: document.getElementById('bscript-code').value,
    bssembly: document.getElementById('bssembly-code').value,
    binary: document.getElementById('binary-code').value,
    logHTML: logElt ? logElt.innerHTML : '',
    setChannelWave: window.setChannelWave,
    playChannel: window.playChannel,
  };
  var originalRomText = null;
  try { originalRomText = exportRomText(); } catch (e) { originalRomText = null; }

  var perfPatched = false;
  var virtualBase = 100000;
  var virtualTime = virtualBase;
  var virtualPerFrame = 16;
  var rngState = 0x1234abcd;

  // ---- runtime bookkeeping --------------------------------------------------
  var currentBinary = '';
  var frameInterval = 16;
  var perFrameBudget = 50000;
  var recording = false;
  var recordingStart = 0;
  var recordedEvents = [];
  var captureSuppressed = 0;
  var dialogLog = [];
  var soundLog = [];
  var promptReply = '0';
  var counters = {
    frame: 0,
    step: 0,
    instructions: 0,
    yieldReason: 'ready',
    sourceName: '',
    binaryBytes: 0,
    binaryHash: '',
    elapsedMs: 0,
  };
  var installed = false;

  // ---- timers / clock / dialog overrides -----------------------------------
  function stopTimers() {
    try { clearTimeout(exeTimeout); } catch (e) {}
    try { clearTimeout(renderTimeout); } catch (e) {}
    try { if (renderRaf) cancelAnimationFrame(renderRaf); } catch (e) {}
    try { exeTimeout = 0; renderTimeout = 0; renderRaf = 0; } catch (e) {}
    try { toSync = false; } catch (e) {}
  }

  function installOverrides() {
    if (installed) return;
    installed = true;

    // Virtual performance.now(): deterministic DLT / TIME16, no rAF timing.
    try {
      Object.defineProperty(performance, 'now', {
        configurable: true,
        writable: true,
        value: function () { return virtualTime; },
      });
      perfPatched = (performance.now !== original.perfNow);
    } catch (e) {
      perfPatched = false;
    }

    Math.random = function () {
      rngState = (rngState + 0x6D2B79F5) >>> 0;
      var t = rngState;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    window.alert = function (message) {
      dialogLog.push({ type: 'alert', message: String(message == null ? '' : message) });
    };
    window.confirm = function (message) {
      dialogLog.push({ type: 'confirm', message: String(message == null ? '' : message) });
      return false;
    };
    window.prompt = function (message, fallback) {
      dialogLog.push({ type: 'prompt', message: String(message == null ? '' : message) });
      return promptReply != null ? String(promptReply) : (fallback == null ? '' : String(fallback));
    };

    window.setChannelWave = function (channel, wave) {
      if (!(channel >= 0 && channel < SOUND_CHANNELS && wave >= 0 && wave < SOUND_WAVES.length)) return false;
      soundChannelWaves[channel] = wave;
      soundLog.push({ type: 'wave', channel: channel, wave: wave });
      return true;
    };
    window.playChannel = function (channel, note, octave, duration) {
      if (!(channel >= 0 && channel < SOUND_CHANNELS) || !(duration > 0)) return false;
      soundLog.push({
        type: 'note', channel: channel, wave: soundChannelWaves[channel],
        note: note, octave: octave, duration: duration,
      });
      return true;
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    sCv.addEventListener('mousemove', onMouseMove);
    sCv.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mouseup', onMouseUp);
  }

  function resetRandom(seed) {
    rngState = (seed == null ? 0x1234abcd : seed) >>> 0;
  }

  function setVirtualFrame(frameIndex) {
    virtualTime = virtualBase + Math.max(0, frameIndex | 0) * frameInterval;
  }

  function stopTimersPublic() {
    stopTimers();
  }

  // ---- log / screen helpers -------------------------------------------------
  function readLogEntries() {
    var out = [];
    if (!logElt) return out;
    var children = logElt.children;
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      var text = child.children[0] ? child.children[0].textContent : child.textContent;
      var stackEl = child.children[1];
      var count = 0;
      if (stackEl && stackEl.className === 'stack') {
        count = core.asInt(stackEl.textContent, 0, 0, 1000000000);
      }
      out.push({ text: text == null ? '' : String(text), count: count });
    }
    return out;
  }

  function readLogLines() {
    return readLogEntries().map(function (e) {
      return e.text + (e.count ? 'x' + e.count : '');
    });
  }

  function writeLogEntries(entries) {
    if (!logElt) return;
    logElt.innerHTML = '';
    for (var i = 0; i < entries.length; i++) {
      var p = document.createElement('p');
      var content = document.createElement('span');
      content.textContent = entries[i].text;
      var stackEl = document.createElement('span');
      if (entries[i].count > 0) {
        stackEl.className = 'stack';
        stackEl.textContent = String(entries[i].count);
      } else {
        stackEl.className = 'hidden';
      }
      p.appendChild(content);
      p.appendChild(stackEl);
      logElt.appendChild(p);
    }
  }

  function getLogicalRGBA() {
    var width = sCv.width;
    var height = sCv.height;
    if (!width || !height) return new Uint8ClampedArray(256 * 256 * 4);
    var img = sCtx.getImageData(0, 0, width, height).data;
    return core.sampleLogicalRGBA(img, width, height, 256);
  }

  function drawLogicalRGBA(rgba, width, height) {
    width = core.asInt(width, 256, 1, 4096);
    height = core.asInt(height, 256, 1, 4096);
    var tmp = document.createElement('canvas');
    tmp.width = width;
    tmp.height = height;
    var tctx = tmp.getContext('2d');
    var imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
    tctx.putImageData(imgData, 0, 0);
    sCtx.save();
    sCtx.imageSmoothingEnabled = false;
    sCtx.clearRect(0, 0, sCv.width, sCv.height);
    sCtx.drawImage(tmp, 0, 0, width, height, 0, 0, sCv.width, sCv.height);
    sCtx.restore();
  }

  function clearCanvas() {
    sCtx.clearRect(0, 0, sCv.width, sCv.height);
  }

  function canvasInfo() {
    var logical = getLogicalRGBA();
    var hashInfo = core.screenHashFromRGBA(logical);
    return {
      width: sCv.width,
      height: sCv.height,
      scale: scale,
      logicalSize: 256,
      hash: hashInfo.hash,
      lit: hashInfo.lit,
      pixels: hashInfo.pixels,
    };
  }

  function captureLogical() {
    return { width: 256, height: 256, rgba: getLogicalRGBA() };
  }

  function exportRom() {
    try { return exportRomText(); } catch (e) { return ''; }
  }

  function capturePNG() {
    var url = sCv.toDataURL('image/png');
    var info = null;
    try { info = core.parsePngDataUrl(url); } catch (e) { info = null; }
    return {
      dataUrl: url,
      width: info ? info.width : sCv.width,
      height: info ? info.height : sCv.height,
      scale: scale,
      bytes: info ? info.bytes : null,
      info: info,
    };
  }

  // ---- ROM helpers ----------------------------------------------------------
  function collectRomBanks() {
    var banks = [];
    for (var bank = 0; bank < ROM_BANK_COUNT; bank++) {
      var start = bank * ROM_BANK_SIZE;
      var last = ROM_BANK_SIZE - 1;
      while (last >= 0 && romImage[start + last] === 0) last--;
      if (last < 0) continue;
      var len = last + 1;
      banks.push({
        bank: bank,
        length: len,
        data: core.bytesToBase64(romImage.subarray(start, start + len)),
      });
    }
    return banks;
  }

  function clearRom() {
    stopTimers();
    romImage.fill(0);
    clearTexPolyCache();
    setRomBank(0);
    try { updateRomBankDisplay(); } catch (e) {}
    return { ok: true };
  }

  function loadRom(text) {
    stopTimers();
    try {
      var res = importRomText(String(text == null ? '' : text));
      try { updateRomBankDisplay(); } catch (e) {}
      return { ok: true, banks: res.banks, legacy: !!res.legacy };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  // ---- compile / assemble ---------------------------------------------------
  function compile(source) {
    stopTimers();
    var d = document;
    var ta = d.getElementById('bscript-code');
    ta.value = String(source == null ? '' : source);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    var beforeDialogs = dialogLog.length;
    d.getElementById('bscript-compile-v2').click();
    var errEl = d.getElementById('compiler-errors');
    var err = ((errEl && (errEl.innerText || errEl.textContent)) || '').trim();
    var binaryText = (d.getElementById('binary-code').value || '');
    var bits = binaryText.replace(/\s+/g, '');
    var newDialogs = dialogLog.slice(beforeDialogs);
    var bssembly = d.getElementById('bssembly-code').value || '';
    if (err) return { ok: false, error: err, bits: 0, binaryBytes: 0, bssembly: bssembly, dialogs: newDialogs };
    if (!bits || !/^[01]+$/.test(bits)) {
      return { ok: false, error: 'Compilation produced no binary', bits: bits.length, binaryBytes: 0, bssembly: bssembly, dialogs: newDialogs };
    }
    return {
      ok: true,
      error: '',
      binary: binaryText,
      bits: bits.length,
      binaryBytes: Math.ceil(bits.length / 8),
      bssembly: bssembly,
      dialogs: newDialogs,
    };
  }

  // ---- scale / reset --------------------------------------------------------
  function setScale(value) {
    var logical = null;
    try { logical = getLogicalRGBA(); } catch (e) { logical = null; }
    scaleMode = 'manual';
    scale = normalizeScale(value);
    resize();
    if (logical) {
      try { drawLogicalRGBA(logical, 256, 256); } catch (e) {}
    }
    return { scale: scale, width: sCv.width, height: sCv.height };
  }

  function reset(binaryText, options) {
    options = options || {};
    stopTimers();
    if (binaryText != null) currentBinary = String(binaryText).replace(/\s+/g, '');
    if (typeof options.sourceName === 'string') counters.sourceName = options.sourceName;
    frameInterval = core.asInt(options.frameIntervalMs != null ? options.frameIntervalMs : 16, 16, 1, 1000);
    perFrameBudget = core.asInt(options.maxInstructionsPerFrame != null ? options.maxInstructionsPerFrame : 50000, 50000, 1, 10000000);
    resetRandom(options.seed != null ? options.seed : 0x1234abcd);
    setScale(options.scale != null ? options.scale : (scale || 2));

    // Deterministic panel defaults; restored by dispose().
    userOverclocked = false;
    userTargetFps = 0;
    userMemoryHeight = 128;
    jumpMode = 0;
    virtualBase = 100000;
    virtualTime = virtualBase;
    if (perfPatched) { /* already virtual */ }

    keys = [];
    btns = [];
    posStack = [];
    mouseX = 0;
    mouseY = 0;
    debugOneShot = false;
    executionHalted = false;
    debugHaltHit = false;
    emulate(currentBinary);
    stopTimers();
    emulatorTime = virtualTime;
    timerStartTime = virtualTime;
    toSync = false;
    debugOneShot = false;
    keys = [];
    btns = [];
    posStack = [];
    mouseX = 0;
    mouseY = 0;
    clearCanvas();
    dialogLog = [];
    soundLog = [];
    counters = {
      frame: 0,
      step: 0,
      instructions: 0,
      yieldReason: 'ready',
      sourceName: options.sourceName || counters.sourceName || '',
      binaryBytes: Math.ceil(currentBinary.length / 8),
      binaryHash: core.hashString(currentBinary),
      elapsedMs: 0,
    };
    try { if (cursorElt) cursorElt.textContent = '0'; } catch (e) {}
    return {
      ok: true,
      bits: currentBinary.length,
      binaryBytes: counters.binaryBytes,
      frameIntervalMs: frameInterval,
      scale: scale,
      canvas: { width: sCv.width, height: sCv.height },
    };
  }

  // ---- instruction / frame stepping ----------------------------------------
  function isHalted() {
    return !!(executionHalted || debugHaltHit);
  }

  function runOneInstruction() {
    var opcode = -1;
    try { opcode = readByteNum(cursor); } catch (e) { opcode = -1; }
    debugOneShot = true;
    execute();
    stopTimers();
    counters.instructions++;
    counters.step++;
    if (executionHalted) return { halted: true, yieldReason: 'exit', opcode: opcode };
    if (debugHaltHit) return { halted: true, yieldReason: 'halt', opcode: opcode };
    if (opcode === SYN_OP) return { halted: false, yieldReason: 'syn', opcode: opcode };
    if (opcode === DLY_OP) return { halted: false, yieldReason: 'dly', opcode: opcode };
    return { halted: false, yieldReason: '', opcode: opcode };
  }

  function stepFrame(maxInstructions, options) {
    options = options || {};
    var limit = core.asInt(maxInstructions != null ? maxInstructions : perFrameBudget, perFrameBudget, 1, 10000000);
    if (isHalted()) {
      return {
        frame: counters.frame,
        userFrame: counters.frame,
        executed: 0,
        instructions: counters.instructions,
        cursor: cursor,
        halted: true,
        yieldReason: counters.yieldReason,
        timedOut: false,
      };
    }
    setVirtualFrame(counters.frame);
    var startReal = realNow();
    var timeoutMs = options.timeoutMs != null ? Math.max(1, core.asInt(options.timeoutMs, 10000, 1, 600000)) : 0;
    var executed = 0;
    var reason = 'budget';
    var halted = false;
    var timedOut = false;
    while (executed < limit) {
      var r = runOneInstruction();
      executed++;
      if (r.halted) { halted = true; reason = r.yieldReason; break; }
      if (r.yieldReason) { reason = r.yieldReason; break; }
      if (timeoutMs && (executed & 1023) === 0 && realNow() - startReal > timeoutMs) {
        timedOut = true;
        reason = 'timeout';
        break;
      }
    }
    if (!halted && !timedOut && reason === 'budget' && executed < limit) reason = 'budget';
    counters.frame++;
    counters.yieldReason = reason;
    return {
      frame: counters.frame,
      userFrame: counters.frame - 1,
      executed: executed,
      instructions: counters.instructions,
      cursor: cursor,
      halted: halted,
      yieldReason: reason,
      timedOut: timedOut,
    };
  }

  function stepInstruction(count) {
    var n = core.asInt(count != null ? count : 1, 1, 1, 10000000);
    if (isHalted()) {
      return { executed: 0, instructions: counters.instructions, cursor: cursor, halted: true, yieldReason: counters.yieldReason };
    }
    var executed = 0;
    var halted = false;
    var reason = '';
    for (var i = 0; i < n; i++) {
      var r = runOneInstruction();
      executed++;
      reason = r.yieldReason || 'step';
      if (r.halted) { halted = true; break; }
      if (r.yieldReason === 'syn' || r.yieldReason === 'dly') {
        counters.frame++;
        break;
      }
    }
    counters.yieldReason = reason;
    return {
      executed: executed,
      instructions: counters.instructions,
      cursor: cursor,
      halted: halted,
      yieldReason: reason,
      frame: counters.frame,
    };
  }

  function runFrames(count, options) {
    options = options || {};
    var limit = core.asInt(count != null ? count : 1, 1, 0, 1000000);
    var frames = [];
    var start = realNow();
    var timedOut = false;
    var timeoutMs = options.timeoutMs != null ? core.asInt(options.timeoutMs, 10000, 1, 600000) : 10000;
    for (var i = 0; i < limit; i++) {
      if (isHalted()) break;
      if (realNow() - start > timeoutMs) { timedOut = true; break; }
      var r = stepFrame(options.maxInstructionsPerFrame, { timeoutMs: timeoutMs });
      frames.push(r);
      if (r.timedOut) { timedOut = true; break; }
      if (r.halted && options.stopOnHalt !== false) break;
    }
    return {
      frames: frames,
      framesRun: frames.length,
      halted: isHalted(),
      timedOut: timedOut,
      counters: Object.assign({}, counters),
    };
  }

  // ---- snapshots ------------------------------------------------------------
  function captureSnapshot(input) {
    input = input || {};
    var logical = getLogicalRGBA();
    var ramPacked = core.packBits(mData);
    var regBits = Math.min(rData.length, 256 * 8);
    var regsPacked = core.packBits(rData.slice(0, regBits));
    var banks = collectRomBanks();
    var screen = core.encodeScreenRGBA(logical, 256, 256);
    var logEntries = readLogEntries();
    var state = {
      cursor: cursor,
      frameCounter: frameCounter,
      jumpMode: jumpMode,
      overclocked: overclocked,
      fontMode: fontMode,
      screenColor: screenColor,
      halted: isHalted(),
      runState: executionHalted ? 'halted' : 'paused',
      ram: { bits: mData.length, data: core.bytesToBase64(ramPacked) },
      registers: { bits: regBits, data: core.bytesToBase64(regsPacked) },
      rom: { bank: typeof romBank === 'number' ? romBank : 0, banks: banks },
      screen: screen,
      posStack: posStack.slice(),
      keysOn: [],
      btnsOn: [],
      mouseX: mouseX,
      mouseY: mouseY,
      log: logEntries,
      prevLog: typeof prevLog === 'string' ? prevLog : String(prevLog == null ? '' : prevLog),
      stacks: typeof stacks === 'number' ? stacks : 0,
      elapsedMs: counters.elapsedMs || 0,
    };
    for (var k = 0; k < keys.length; k++) if (keys[k]) state.keysOn.push(k);
    for (var b = 0; b < btns.length; b++) if (btns[b]) state.btnsOn.push(b);
    var meta = {
      label: input.label || 'Snapshot',
      sourceName: input.sourceName != null ? input.sourceName : counters.sourceName,
      frame: counters.frame,
      step: counters.step,
      instructions: counters.instructions,
      yieldReason: counters.yieldReason,
      scale: scale,
      binaryBytes: Math.ceil(currentBinary.length / 8),
      binaryHash: core.hashString(currentBinary),
    };
    return core.createSnapshot({
      id: input.id,
      label: input.label || 'Snapshot',
      createdAt: input.createdAt,
      meta: meta,
      state: state,
    });
  }

  function restoreSnapshot(snapshot) {
    var snap = core.normalizeSnapshot(snapshot);
    stopTimers();
    var st = snap.state;

    var ramBytes = core.base64ToBytes(st.ram.data);
    var rowCount = Math.max(1, Math.ceil(st.ram.bits / 256));
    rowCount = Math.min(rowCount, MAX_RAM_HEIGHT);
    setMemoryHeight(rowCount, false);
    var ramBits = core.unpackBits(ramBytes, Math.min(st.ram.bits, mData.length));
    mData.fill(0);
    for (var i = 0; i < ramBits.length; i++) mData[i] = ramBits[i];

    rData.fill(0);
    var regBytes = core.base64ToBytes(st.registers.data);
    var regBits = core.unpackBits(regBytes, Math.min(st.registers.bits, rData.length));
    for (var j = 0; j < regBits.length; j++) rData[j] = regBits[j];

    romImage = new Uint8Array(ROM_SIZE);
    for (var bi = 0; bi < st.rom.banks.length; bi++) {
      var bank = st.rom.banks[bi];
      var bankBytes = core.base64ToBytes(bank.data);
      var start = bank.bank * ROM_BANK_SIZE;
      romImage.set(bankBytes.subarray(0, Math.min(bank.length, ROM_BANK_SIZE)), start);
    }
    clearTexPolyCache();
    setRomBank(st.rom.bank);
    try { updateRomBankDisplay(); } catch (e) {}

    var screen = core.decodeScreenRGBA(st.screen);
    drawLogicalRGBA(screen.rgba, screen.width, screen.height);

    cursor = st.cursor;
    frameCounter = st.frameCounter;
    jumpMode = st.jumpMode;
    applyOverclock(st.overclocked, false);
    setFontMode(st.fontMode);
    screenColor = st.screenColor;
    var colorInput = document.getElementById('screen-color');
    if (colorInput) colorInput.value = screenColor;
    posStack = st.posStack.slice();
    keys = [];
    for (var ki = 0; ki < st.keysOn.length; ki++) keys[st.keysOn[ki]] = 1;
    btns = [];
    for (var bj = 0; bj < st.btnsOn.length; bj++) btns[st.btnsOn[bj]] = true;
    mouseX = st.mouseX;
    mouseY = st.mouseY;
    writeLogEntries(st.log);
    prevLog = st.prevLog;
    stacks = st.stacks;
    toSync = false;
    debugOneShot = false;
    debugHaltHit = !!(st.halted && snap.meta.yieldReason === 'halt');
    executionHalted = !!(st.halted && snap.meta.yieldReason !== 'halt');

    counters = {
      frame: snap.meta.frame,
      step: snap.meta.step,
      instructions: snap.meta.instructions,
      yieldReason: snap.meta.yieldReason || 'restored',
      sourceName: snap.meta.sourceName,
      binaryBytes: snap.meta.binaryBytes,
      binaryHash: snap.meta.binaryHash,
      elapsedMs: st.elapsedMs,
    };
    var restoreBits = Math.min(mData.length, Math.max(0, snap.meta.binaryBytes) * 8);
    if (restoreBits > 0) {
      var chars = new Array(restoreBits);
      for (var cb = 0; cb < restoreBits; cb++) chars[cb] = mData[cb] ? '1' : '0';
      currentBinary = chars.join('');
    }
    frameInterval = core.clamp(frameInterval || 16, 1, 1000);
    virtualBase = 100000;
    setVirtualFrame(counters.frame);
    emulatorTime = virtualTime;
    timerStartTime = virtualTime;
    if (cursorElt) cursorElt.textContent = String(cursor);
    if (commandElt) {
      var cmdOp = -1;
      try { cmdOp = readByteNum(cursor); } catch (e) { cmdOp = -1; }
      commandElt.textContent = CMDs[cmdOp] != null ? CMDs[cmdOp] : 'EXT';
    }
    return core.snapshotSummary(snap);
  }

  // ---- input capture / dispatch --------------------------------------------
  function clampCoord(v) {
    return core.clamp(Math.floor(v), 0, 255);
  }

  function eventLogicalPos(e) {
    var ratio = window.devicePixelRatio || 1;
    var x, y;
    if (typeof e.offsetX === 'number' && isFinite(e.offsetX)) {
      x = (e.offsetX * ratio) / scale;
      y = (e.offsetY * ratio) / scale;
    } else {
      var rect = sCv.getBoundingClientRect();
      x = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * 256 : 0;
      y = rect.height > 0 ? ((e.clientY - rect.top) / rect.height) * 256 : 0;
    }
    return { x: clampCoord(x), y: clampCoord(y) };
  }

  function eventMods(e) {
    var mods = {};
    if (e.shiftKey) mods.shiftKey = true;
    if (e.ctrlKey) mods.ctrlKey = true;
    if (e.altKey) mods.altKey = true;
    if (e.metaKey) mods.metaKey = true;
    return mods;
  }

  function recordEvent(ev) {
    recordedEvents.push(ev);
  }

  function onKeyDown(e) {
    if (!recording || captureSuppressed > 0) return;
    if (e.repeat) return;
    var which = typeof e.which === 'number' && e.which ? e.which : (e.keyCode || core.whichFromKey(e.key));
    var ev = Object.assign({
      type: 'keydown',
      atFrame: counters.frame,
      tMs: Math.max(0, Math.round(realNow() - recordingStart)),
      which: core.asInt(which, 0, 0, 255),
      key: e.key == null ? '' : String(e.key),
      code: e.code == null ? '' : String(e.code),
    }, eventMods(e));
    recordEvent(ev);
  }

  function onKeyUp(e) {
    if (!recording || captureSuppressed > 0) return;
    var which = typeof e.which === 'number' && e.which ? e.which : (e.keyCode || core.whichFromKey(e.key));
    var ev = Object.assign({
      type: 'keyup',
      atFrame: counters.frame,
      tMs: Math.max(0, Math.round(realNow() - recordingStart)),
      which: core.asInt(which, 0, 0, 255),
      key: e.key == null ? '' : String(e.key),
      code: e.code == null ? '' : String(e.code),
    }, eventMods(e));
    recordEvent(ev);
  }

  function onMouseMove(e) {
    if (!recording || captureSuppressed > 0) return;
    var pos = eventLogicalPos(e);
    recordEvent({
      type: 'mousemove',
      atFrame: counters.frame,
      tMs: Math.max(0, Math.round(realNow() - recordingStart)),
      x: pos.x, y: pos.y, button: 0,
      buttons: core.asInt(e.buttons, 0, 0, 255),
    });
  }

  function onMouseDown(e) {
    if (!recording || captureSuppressed > 0) return;
    var pos = eventLogicalPos(e);
    recordEvent({
      type: 'mousedown',
      atFrame: counters.frame,
      tMs: Math.max(0, Math.round(realNow() - recordingStart)),
      x: pos.x, y: pos.y,
      button: core.asInt(e.button, 0, 0, 31),
      buttons: core.asInt(e.buttons, 0, 0, 255),
    });
  }

  function onMouseUp(e) {
    if (!recording || captureSuppressed > 0) return;
    var pos = eventLogicalPos(e);
    recordEvent({
      type: 'mouseup',
      atFrame: counters.frame,
      tMs: Math.max(0, Math.round(realNow() - recordingStart)),
      x: pos.x, y: pos.y,
      button: core.asInt(e.button, 0, 0, 31),
      buttons: core.asInt(e.buttons, 0, 0, 255),
    });
  }

  function attachCaptureIfNeeded() {
    // listeners are installed once in installOverrides()
  }

  function dispatchInput(rawEvent, options) {
    options = options || {};
    var ev = core.normalizeEvent(rawEvent);
    if (!ev) return { ok: false, error: 'Invalid input event' };
    var suppress = options.skipRecord !== false ? options.skipRecord : false;
    if (suppress) captureSuppressed++;
    try {
      if (ev.type === 'keydown' || ev.type === 'keyup') {
        var init = core.keyEventInit(ev);
        var ke = new KeyboardEvent(ev.type, init);
        try {
          if (ke.which !== init.which) Object.defineProperty(ke, 'which', { value: init.which });
          if (ke.keyCode !== init.keyCode) Object.defineProperty(ke, 'keyCode', { value: init.keyCode });
        } catch (e) {}
        window.dispatchEvent(ke);
      } else {
        var rect = sCv.getBoundingClientRect();
        if (!rect || !rect.width || !rect.height) {
          var ratio = window.devicePixelRatio || 1;
          rect = { left: 0, top: 0, width: sCv.width / ratio, height: sCv.height / ratio };
        }
        var initM = core.mouseEventInit(ev, rect);
        var me = new MouseEvent(ev.type, initM);
        var pos = core.mouseClientPosition(ev, rect);
        try {
          Object.defineProperty(me, 'offsetX', { value: pos.clientX - rect.left });
          Object.defineProperty(me, 'offsetY', { value: pos.clientY - rect.top });
        } catch (e) {}
        sCv.dispatchEvent(me);
      }
    } finally {
      if (suppress) captureSuppressed--;
    }
    return { ok: true, event: ev };
  }

  function startRecording() {
    recording = true;
    recordedEvents = [];
    recordingStart = realNow();
    return { ok: true, frame: counters.frame };
  }

  function stopRecording() {
    recording = false;
    var events = recordedEvents.slice();
    recordedEvents = [];
    return events;
  }

  function forwardInput(rawEvent) {
    // Called by the parent page for real user input on its preview surface.
    return dispatchInput(rawEvent, { skipRecord: false });
  }

  function getRecordedEvents() {
    return recordedEvents.slice();
  }

  // ---- results / regression / replay ---------------------------------------
  function gatherResult(extra) {
    var logical = getLogicalRGBA();
    var screenInfo = core.screenHashFromRGBA(logical);
    var ramHash = core.hashBytes(core.packBits(mData));
    var regBits = Math.min(rData.length, 256 * 8);
    var regHash = core.hashBytes(core.packBits(rData.slice(0, regBits)));
    var romHash = core.hashSparseRom(collectRomBanks());
    var halted = isHalted();
    var out = {
      framesRun: counters.frame,
      halted: halted,
      timedOut: false,
      budgetExceeded: false,
      binaryBytes: Math.ceil(currentBinary.length / 8),
      bits: currentBinary.length,
      cursor: cursor,
      instructions: counters.instructions,
      screenHash: screenInfo.hash,
      lit: screenInfo.lit,
      ramHash: ramHash,
      regsHash: regHash,
      romHash: romHash,
      log: readLogLines(),
      yieldReason: counters.yieldReason,
      scale: scale,
      elapsedMs: Math.round((counters.elapsedMs || 0) * 1000) / 1000,
      dialogs: dialogLog.slice(),
    };
    if (extra) Object.assign(out, extra);
    return out;
  }

  function runRegression(binaryText, options) {
    options = options || {};
    var start = realNow();
    reset(binaryText, options);
    if (options.clearRom !== false) clearRom();
    if (options.romText) {
      var romRes = loadRom(options.romText);
      if (!romRes.ok) {
        counters.elapsedMs = realNow() - start;
        return gatherResult({ error: 'ROM: ' + romRes.error });
      }
    }
    var maxFrames = core.asInt(options.frames != null ? options.frames : 2, 2, 0, 100000);
    var maxInstructions = core.asInt(options.maxInstructions != null ? options.maxInstructions : 500000, 500000, 1, 100000000);
    var timeoutMs = core.asInt(options.timeoutMs != null ? options.timeoutMs : 10000, 10000, 100, 600000);
    var perFrame = core.asInt(options.maxInstructionsPerFrame != null ? options.maxInstructionsPerFrame : maxInstructions, maxInstructions, 1, 10000000);
    var timedOut = false;
    var budgetExceeded = false;
    var error = null;

    for (var f = 0; f < maxFrames; f++) {
      if (isHalted()) break;
      if (realNow() - start > timeoutMs) { timedOut = true; break; }
      if (counters.instructions >= maxInstructions) { budgetExceeded = true; break; }
      var remaining = maxInstructions - counters.instructions;
      var limit = Math.min(perFrame, remaining);
      try {
        var r = stepFrame(limit, { timeoutMs: timeoutMs });
        if (r.timedOut) { timedOut = true; break; }
        if (r.halted) break;
        if (counters.instructions >= maxInstructions && !isHalted()) { budgetExceeded = true; break; }
      } catch (e) {
        error = e && e.message ? e.message : String(e);
        break;
      }
    }
    counters.elapsedMs = realNow() - start;
    var result = gatherResult({ timedOut: timedOut, budgetExceeded: budgetExceeded });
    if (error) result.error = error;
    return result;
  }

  function runReplay(binaryText, fixture, options) {
    options = options || {};
    var fix = core.normalizeReplayFixture(fixture);
    var totalFrames = options.frames != null ? core.asInt(options.frames, fix.settings.frames, 0, 1000000) : fix.settings.frames;
    var start = realNow();
    reset(binaryText, {
      scale: fix.settings.scale,
      seed: fix.settings.seed,
      frameIntervalMs: fix.settings.frameIntervalMs,
      maxInstructionsPerFrame: fix.settings.maxInstructionsPerFrame,
      sourceName: fix.sourceName,
    });
    if (options.clearRom !== false) clearRom();
    if (fix.romText) {
      var romRes = loadRom(fix.romText);
      if (!romRes.ok) {
        counters.elapsedMs = realNow() - start;
        return gatherResult({ error: 'ROM: ' + romRes.error, eventsDispatched: 0, ignoredEvents: 0 });
      }
    }
    var schedule = core.scheduleReplay(fix.events, totalFrames);
    var dispatched = 0;
    var timeoutMs = core.asInt(options.timeoutMs != null ? options.timeoutMs : 10000, 10000, 100, 600000);
    var timedOut = false;
    var error = null;
    for (var f = 0; f < totalFrames; f++) {
      if (isHalted()) break;
      if (realNow() - start > timeoutMs) { timedOut = true; break; }
      var frameEvents = schedule.frames[f] || [];
      for (var ei = 0; ei < frameEvents.length; ei++) {
        dispatchInput(frameEvents[ei], { skipRecord: true });
        dispatched++;
      }
      try {
        var r = stepFrame(fix.settings.maxInstructionsPerFrame, { timeoutMs: timeoutMs });
        if (r.timedOut) { timedOut = true; break; }
        if (r.halted) break;
      } catch (e) {
        error = e && e.message ? e.message : String(e);
        break;
      }
    }
    counters.elapsedMs = realNow() - start;
    var result = gatherResult({
      timedOut: timedOut,
      eventsDispatched: dispatched,
      ignoredEvents: schedule.ignored,
      totalFrames: totalFrames,
    });
    if (error) result.error = error;
    return result;
  }

  function getState() {
    var op = -1;
    try { op = readByteNum(cursor); } catch (e) { op = -1; }
    return {
      cursor: cursor,
      command: CMDs[op] != null ? CMDs[op] : 'EXT',
      frame: counters.frame,
      step: counters.step,
      instructions: counters.instructions,
      yieldReason: counters.yieldReason,
      halted: isHalted(),
      executionHalted: !!executionHalted,
      log: readLogLines(),
      scale: scale,
      canvas: { width: sCv.width, height: sCv.height },
      binaryBits: currentBinary.length,
      binaryBytes: Math.ceil(currentBinary.length / 8),
      binaryHash: core.hashString(currentBinary),
      virtualTime: virtualTime,
      frameIntervalMs: frameInterval,
      maxInstructionsPerFrame: perFrameBudget,
      recording: recording,
      recordedEvents: recordedEvents.length,
      dialogs: dialogLog.slice(),
      cssWidth: sCv.getBoundingClientRect().width,
      cssHeight: sCv.getBoundingClientRect().height,
      dpr: window.devicePixelRatio || 1,
    };
  }

  function setPromptReply(value) {
    promptReply = value == null ? '0' : String(value);
  }

  function getDialogs() { return dialogLog.slice(); }
  function clearDialogs() { dialogLog = []; }

  function dispose() {
    stopTimers();
    if (recording) recording = false;
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    sCv.removeEventListener('mousemove', onMouseMove);
    sCv.removeEventListener('mousedown', onMouseDown);
    window.removeEventListener('mouseup', onMouseUp);
    try { performance.now = original.perfNow; } catch (e) {}
    perfPatched = false;
    Math.random = original.random;
    window.alert = original.alert;
    window.confirm = original.confirm;
    window.prompt = original.prompt;
    try {
      userMemoryHeight = original.userMemoryHeight;
      userOverclocked = original.userOverclocked;
      userTargetFps = original.userTargetFps;
      applyOverclock(original.userOverclocked, false);
      applyTargetFps(original.userTargetFps, false);
      setMemoryHeight(original.userMemoryHeight, false);
      jumpMode = original.jumpMode;
      setFontMode(original.fontMode);
      screenColor = original.screenColor;
      scaleMode = original.scaleMode;
      scale = original.scale;
      resize();
      if (originalRomText != null) {
        try { importRomText(originalRomText); } catch (e) {}
      }
      document.getElementById('bscript-code').value = original.bscript;
      document.getElementById('bssembly-code').value = original.bssembly;
      document.getElementById('binary-code').value = original.binary;
      emulate(original.binary);
      stopTimers();
      if (logElt) logElt.innerHTML = original.logHTML;
    } catch (e) {}
    try {
      if (original.setChannelWave) window.setChannelWave = original.setChannelWave;
      if (original.playChannel) window.playChannel = original.playChannel;
    } catch (e) {}
    soundLog = [];
    installed = false;
  }

  window.__testLabHarness = {
    api: 'testLabHarness',
    init: function () { installOverrides(); stopTimers(); return { ok: true }; },
    stopTimers: stopTimersPublic,
    compile: compile,
    loadRom: loadRom,
    clearRom: clearRom,
    setScale: setScale,
    resize: function () { resize(); return { scale: scale, width: sCv.width, height: sCv.height }; },
    clearCanvas: clearCanvas,
    reset: reset,
    isHalted: isHalted,
    stepFrame: stepFrame,
    stepInstruction: stepInstruction,
    runFrames: runFrames,
    runRegression: runRegression,
    runReplay: runReplay,
    captureSnapshot: captureSnapshot,
    restoreSnapshot: restoreSnapshot,
    captureLogical: captureLogical,
    exportRom: exportRom,
    capturePNG: capturePNG,
    canvasInfo: canvasInfo,
    getState: getState,
    startRecording: startRecording,
    stopRecording: stopRecording,
    forwardInput: forwardInput,
    dispatchInput: dispatchInput,
    getRecordedEvents: getRecordedEvents,
    setPromptReply: setPromptReply,
    getDialogs: getDialogs,
    clearDialogs: clearDialogs,
    getSoundLog: function () { return soundLog.map(function (e) { return Object.assign({}, e); }); },
    clearSoundLog: function () { soundLog = []; return { ok: true }; },
    readRamByte: function (address) { return readByteNum(address); },
    readRamU16: function (address) { return readByteNum(address) | (readByteNum(address + 1) << 8); },
    readRegByte: function (index) { return readByteNum(index, false); },
    readRegU16: function (index) { return (readByteNum(index - 1, false) << 8) | readByteNum(index, false); },
    dispose: dispose,
  };
})();
