(() => {
  const frame = document.getElementById("app-frame");
  const statusEl = document.getElementById("status");
  const jsonEl = document.getElementById("json");

  let H = null;
  let iframeStorageProto = null;
  let iframeSetItem = null;
  let originalStorage = null;

  function setStatus(text) {
    statusEl.textContent = text;
  }

  function snapshotStorage() {
    const snapshot = {};
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      snapshot[key] = localStorage.getItem(key);
    }
    return snapshot;
  }

  function restoreStorage(snapshot) {
    const current = [];
    for (let i = 0; i < localStorage.length; i++) current.push(localStorage.key(i));
    for (const key of current) {
      if (!Object.prototype.hasOwnProperty.call(snapshot, key)) localStorage.removeItem(key);
    }
    for (const key of Object.keys(snapshot)) {
      localStorage.setItem(key, snapshot[key]);
    }
  }

  function silenceIframeStorage(w) {
    try {
      const proto = w.Storage && w.Storage.prototype;
      if (proto && proto !== window.Storage.prototype) {
        iframeStorageProto = proto;
        iframeSetItem = proto.setItem;
        proto.setItem = function () { return undefined; };
      }
    } catch (e) {}
  }

  function restoreIframeStorage() {
    if (iframeStorageProto && iframeSetItem) {
      iframeStorageProto.setItem = iframeSetItem;
      iframeStorageProto = null;
      iframeSetItem = null;
    }
  }

  function waitForFrameLoad() {
    return new Promise((resolve, reject) => {
      const deadline = performance.now() + 15000;
      const check = () => {
        const w = frame.contentWindow;
        const d = frame.contentDocument;
        if (w && d && d.readyState === "complete" && d.getElementById("binary-code") && typeof w.emulate === "function") {
          resolve();
          return;
        }
        if (performance.now() > deadline) {
          reject(new Error("Timed out waiting for the Bssembler app frame"));
          return;
        }
        setTimeout(check, 25);
      };
      check();
    });
  }

  async function injectHarness(w) {
    const source = await (await fetch("harness.js", { cache: "no-store" })).text();
    const script = w.document.createElement("script");
    script.textContent = source;
    (w.document.body || w.document.documentElement).appendChild(script);
    if (!w.__benchHarness) throw new Error("Benchmark harness failed to install");
    return w.__benchHarness;
  }

  function compileScript(source) {
    const d = frame.contentDocument;
    const textarea = d.getElementById("bscript-code");
    textarea.value = source;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    d.getElementById("bscript-compile-v2").click();
    const error = (d.getElementById("compiler-errors").innerText || "").trim();
    if (error) throw new Error(error);
    const binary = d.getElementById("binary-code").value;
    if (!binary.replace(/\s+/g, "")) throw new Error("Compilation produced no binary");
    return binary;
  }

  function stats(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const sum = values.reduce((a, b) => a + b, 0);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return {
      min: +sorted[0].toFixed(3),
      median: +median.toFixed(3),
      mean: +(sum / values.length).toFixed(3),
      max: +sorted[sorted.length - 1].toFixed(3),
    };
  }

  function roundList(values) {
    return values.map((v) => +v.toFixed(3));
  }

  async function runBenchmark(bench, config) {
    setStatus("Compiling " + bench.id + "...");
    const source = await (await fetch(bench.file, { cache: "no-store" })).text();
    const binary = compileScript(source);
    const bits = binary.replace(/\s+/g, "").length;

    if (bench.kind === "probes") {
      setStatus("Running " + bench.id + "...");
      H.clearCanvas();
      const run = H.runFinite(binary, { timeoutMs: config.timeoutMs, flush: false });
      const actual = H.readMemory(bench.address, bench.length);
      const expected = bench.expected || [];
      const mismatches = [];
      for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
        if (actual[i] !== expected[i]) {
          mismatches.push({ index: i, expected: expected[i], actual: actual[i] });
        }
      }
      return {
        id: bench.id,
        kind: bench.kind,
        bits,
        pass: !run.error && !run.timedOut && run.halted && mismatches.length === 0,
        elapsedMs: +run.elapsedMs.toFixed(3),
        calls: run.calls,
        actual,
        mismatches,
        error: run.error || null,
      };
    }

    if (bench.kind === "frames") {
      setStatus("Running " + bench.id + "...");
      const run = H.runFrames(binary, {
        frames: bench.frames || 8,
        warmup: bench.warmup == null ? 1 : bench.warmup,
        timeoutMs: config.timeoutMs,
      });
      if (run.error || run.timedOut || run.halted) {
        return { id: bench.id, kind: bench.kind, bits, error: run.error || (run.timedOut ? "timeout" : "halted") };
      }
      return {
        id: bench.id,
        kind: bench.kind,
        bits,
        frames: run.times.length,
        timesMs: roundList(run.times),
        calls: run.calls,
        timeMs: stats(run.times),
        callsPerFrame: stats(run.calls),
      };
    }

    const repeats = bench.repeats || 3;
    const warmups = bench.warmup == null ? 1 : bench.warmup;
    const times = [];
    const callCounts = [];
    const hashes = [];
    let log = [];
    let error = null;
    let timedOut = false;
    for (let i = 0; i < warmups; i++) {
      setStatus("Warming " + bench.id + " (" + (i + 1) + "/" + warmups + ")...");
      H.clearCanvas();
      const run = H.runFinite(binary, {
        timeoutMs: config.timeoutMs,
        flush: !!bench.flush,
      });
      if (run.error || run.timedOut || !run.halted) {
        error = run.error || (run.timedOut ? "timeout" : "did not halt");
        break;
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    for (let i = 0; i < repeats && !error; i++) {
      setStatus("Running " + bench.id + " (" + (i + 1) + "/" + repeats + ")...");
      H.clearCanvas();
      const run = H.runFinite(binary, {
        timeoutMs: config.timeoutMs,
        flush: !!bench.flush,
      });
      if (run.error || run.timedOut || !run.halted) {
        error = run.error || (run.timedOut ? "timeout" : "did not halt");
        break;
      }
      times.push(run.elapsedMs);
      callCounts.push(run.calls);
      log = run.log;
      if (bench.hash) hashes.push(H.canvasInfo(true));
      await new Promise((r) => setTimeout(r, 0));
    }
    const result = {
      id: bench.id,
      kind: bench.kind,
      bits,
      repeats,
      timesMs: roundList(times),
      timeMs: stats(times),
      calls: callCounts,
      log,
      error,
    };
    if (bench.hash) {
      result.canvas = hashes[0] || null;
      result.pixelStable = hashes.every((h) => h.hash === hashes[0].hash && h.lit === hashes[0].lit);
    }
    if (timedOut) result.timedOut = true;
    return result;
  }

  async function main() {
    originalStorage = snapshotStorage();
    let results = null;
    try {
      await waitForFrameLoad();
      const w = frame.contentWindow;
      silenceIframeStorage(w);
      H = await injectHarness(w);
      H.init();

      const config = await (await fetch("benchmarks.json", { cache: "no-store" })).json();
      H.setScale(config.scale || 4);
      const out = {
        scale: config.scale || 4,
        userAgent: navigator.userAgent,
        startedAt: new Date().toISOString(),
        benchmarks: [],
      };
      for (const bench of config.benchmarks) {
        try {
          const result = await runBenchmark(bench, config);
          out.benchmarks.push(result);
        } catch (e) {
          out.benchmarks.push({ id: bench.id, error: e && e.message ? e.message : String(e) });
        }
        jsonEl.textContent = JSON.stringify(out, null, 2);
        await new Promise((r) => setTimeout(r, 0));
      }
      out.finishedAt = new Date().toISOString();
      results = out;
      setStatus("Done. " + out.benchmarks.length + " benchmark(s).");
      jsonEl.textContent = JSON.stringify(out, null, 2);
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      results = { error: message };
      setStatus("Error: " + message);
      jsonEl.textContent = JSON.stringify(results, null, 2);
    } finally {
      try {
        if (H) H.restore();
      } catch (e) {}
      restoreIframeStorage();
      if (originalStorage) restoreStorage(originalStorage);
      window.__benchResults = results;
      document.body.dataset.done = "1";
    }
  }

  main();
})();
