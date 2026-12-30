// Injected into the hidden Bssembler app frame by bench/runner.js.
// Runs in the app frame's own JavaScript world so it can read and control
// the emulator's lexical state without changing the real editor tab.
(function () {
  const original = {
    scale: scale,
    scaleMode: scaleMode,
    targetFps: targetFps,
    overclocked: overclocked,
    fontMode: fontMode,
    screenColor: screenColor,
  };

  function stopTimers() {
    clearTimeout(exeTimeout);
    clearTimeout(renderTimeout);
    cancelAnimationFrame(renderRaf);
    renderTimeout = 0;
    renderRaf = 0;
  }

  function readMemory(start, length) {
    const out = new Array(length);
    for (let n = 0; n < length; n++) {
      const base = (start + n) * 8;
      let v = 0;
      for (let bit = 0; bit < 8; bit++) {
        v = (v << 1) | (mData[base + bit] ? 1 : 0);
      }
      out[n] = v;
    }
    return out;
  }

  function getLogLines() {
    const lines = [];
    for (const child of logElt.children) {
      const value = child.children[0] ? child.children[0].textContent : child.textContent;
      const count = child.children[1] && child.children[1].className === "stack"
        ? "x" + child.children[1].textContent
        : "";
      lines.push(value + count);
    }
    return lines;
  }

  function canvasInfo(hashPixels) {
    const width = sCv.width;
    const height = sCv.height;
    const img = sCtx.getImageData(0, 0, width, height).data;
    if (!hashPixels) return { width, height };
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    let lit = 0;
    for (let i = 0; i < img.length; i += 4) {
      const a = img[i + 3];
      if (a !== 0) lit++;
      h1 ^= img[i]; h1 = Math.imul(h1, 0x01000193);
      h1 ^= img[i + 1]; h1 = Math.imul(h1, 0x01000193);
      h1 ^= img[i + 2]; h1 = Math.imul(h1, 0x01000193);
      h1 ^= a; h1 = Math.imul(h1, 0x01000193);
      h2 = (h2 + img[i] * 3 + img[i + 1] * 5 + img[i + 2] * 7 + a * 11) | 0;
    }
    return {
      width,
      height,
      lit,
      hash: (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0"),
    };
  }

  function init() {
    stopTimers();
  }

  function setScale(value) {
    scaleMode = "manual";
    scale = normalizeScale(value);
    resize();
  }

  function clearCanvas() {
    sCtx.clearRect(0, 0, sCv.width, sCv.height);
  }

  function runFinite(binaryText, options) {
    options = options || {};
    const timeoutMs = options.timeoutMs || 15000;
    const flush = !!options.flush;
    stopTimers();
    emulate(binaryText);
    stopTimers();
    const start = performance.now();
    let calls = 0;
    let timedOut = false;
    let error = null;
    try {
      while (!executionHalted) {
        if (performance.now() - start > timeoutMs) {
          timedOut = true;
          break;
        }
        execute();
        calls++;
        if (calls > 2000000) {
          timedOut = true;
          break;
        }
      }
      if (flush && !error) sCtx.getImageData(0, 0, 1, 1);
    } catch (e) {
      error = e && e.message ? e.message : String(e);
    }
    const elapsedMs = performance.now() - start;
    stopTimers();
    toSync = false;
    return {
      elapsedMs,
      calls,
      halted: executionHalted,
      timedOut,
      error,
      cursor,
      log: getLogLines(),
    };
  }

  function runFrames(binaryText, options) {
    options = options || {};
    const frames = options.frames || 8;
    const warmup = options.warmup == null ? 1 : options.warmup;
    const timeoutMs = options.timeoutMs || 10000;
    stopTimers();
    emulate(binaryText);
    stopTimers();
    const times = [];
    const calls = [];
    let totalSyncs = 0;
    let timedOut = false;
    let error = null;
    for (let f = 0; f < warmup + frames; f++) {
      const frameStart = performance.now();
      let frameCalls = 0;
      try {
        while (!toSync && !executionHalted) {
          if (performance.now() - frameStart > timeoutMs) {
            timedOut = true;
            break;
          }
          execute();
          frameCalls++;
        }
      } catch (e) {
        error = e && e.message ? e.message : String(e);
        break;
      }
      const frameMs = performance.now() - frameStart;
      stopTimers();
      if (timedOut || error || executionHalted) break;
      totalSyncs++;
      if (f >= warmup) {
        times.push(frameMs);
        calls.push(frameCalls);
      }
      toSync = false;
    }
    stopTimers();
    toSync = false;
    return { times, calls, totalSyncs, timedOut, error, halted: executionHalted };
  }

  function restore() {
    stopTimers();
    toSync = false;
    applyOverclock(original.overclocked, false);
    targetFps = original.targetFps;
    targetElt.value = targetFps;
    updateStatusTargetFps();
    scaleMode = original.scaleMode;
    scale = original.scale;
    fontMode = original.fontMode;
    screenColor = original.screenColor;
    resize();
    scheduleNextRender();
  }

  window.__benchHarness = {
    init,
    setScale,
    clearCanvas,
    canvasInfo,
    readMemory,
    runFinite,
    runFrames,
    restore,
  };
})();
