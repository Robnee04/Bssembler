/* Bssembler ROM Editor — UI controller (vanilla JS, no dependencies). */
(function () {
  "use strict";

  var C = window.RomCore;
  if (!C) {
    document.body.textContent = "ROM Editor failed to start: rom-core.js did not load.";
    return;
  }

  var BANK = C.ROM_BANK_SIZE; // 65536
  var NBANKS = C.ROM_BANK_COUNT; // 256
  var PREFS_KEY = "bsRomEditor.prefs";
  var MAX_UNDO = 100;
  var MAX_ROM_HISTORY = 6;

  function $(id) {
    return document.getElementById(id);
  }

  function clampInt(n, lo, hi) {
    n = Math.round(Number(n));
    if (!isFinite(n)) n = lo;
    return Math.max(lo, Math.min(hi, n));
  }

  function fmt(n) {
    return Number(n).toLocaleString("en-US");
  }

  function hexFixed(n, width) {
    return (n >>> 0).toString(16).padStart(width, "0");
  }

  function asciiChar(v) {
    return v >= 32 && v <= 126 ? String.fromCharCode(v) : ".";
  }

  function asciiDisplay(v) {
    return v >= 32 && v <= 126 ? String.fromCharCode(v) : "";
  }

  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function labelKey(bank, offset) {
    return bank + ":" + offset;
  }

  /* ------------------------------------------------------------------ */
  /* State                                                               */
  /* ------------------------------------------------------------------ */

  var state = {
    rom: new Uint8Array(C.ROM_SIZE),
    bank: 0,
    pageSize: 512,
    page: 0,
    selStart: 0,
    selLen: 0,
    active: 0,
    anchor: 0,
    dirty: false,
    undoStack: [],
    redoStack: [],
    used: new Uint32Array(NBANKS),
    totalUsed: 0,
    scanMode: "bank",
    scanLoose: false,
    scanResults: [],
    scanTruncated: false,
    texOffset: 0,
    texInfo: null,
    txOffset: 0,
    txInfo: null,
    labels: {},
    previewOpen: false,
    previewStale: true,
    pageCells: null,
    bankCells: [],
    dragging: false,
    inlineEdit: null,
    focusAfterRender: false,
    scheduleTimer: 0,
    prefsPageSize: 512,
    prefsRamAddr: "0x0400",
    dragDepth: 0
  };

  var dom = {};
  var previewTmpCanvas = null;

  function cacheDom() {
    var ids = [
      "dirty-badge", "btn-undo", "btn-redo", "btn-new-rom",
      "rom-summary", "bank-prev", "bank-input", "bank-next", "bank-go", "bank-abs",
      "bank-status", "bank-used", "bank-trailing", "bank-crc", "bank-fnv", "bank-meter",
      "bank-map", "nonempty-count", "nonempty-list",
      "btn-import-bsrom", "btn-merge-bsrom", "btn-export-bsrom", "btn-copy-bsrom",
      "btn-export-bank-bsrom", "btn-preview-bsrom", "bsrom-preview", "bsrom-preview-size",
      "bsrom-output", "btn-copy-bsrom-preview", "btn-download-bsrom-preview",
      "raw-offset", "btn-import-raw", "btn-export-bank-raw", "btn-export-sel-raw",
      "btn-clear-bank", "file-message",
      "hex-bank-label", "page-size", "page-first", "page-prev", "page-label", "page-next", "page-last",
      "goto-form", "goto-offset", "search-form", "search-input", "search-mode", "search-next",
      "search-prev", "search-wrap", "selection-summary", "hex-scroll", "hex-grid", "hex-head-bytes",
      "hex-rows", "edit-offset", "edit-hex", "edit-ascii", "btn-apply-byte",
      "copy-format", "btn-copy-sel", "btn-select-all", "btn-clear-sel",
      "fill-form", "fill-byte", "btn-fill", "btn-zero-sel",
      "paste-mode", "paste-input", "btn-paste",
      "ram-addr", "snippet-mode", "btn-copy-snippet", "snippet-output", "snippet-warnings",
      "scan-count", "btn-scan-bank", "btn-scan-all", "scan-loose", "scan-list",
      "texpoly-offset-form", "texpoly-offset", "texpoly-status", "texpoly-preview",
      "texpoly-shade", "texpoly-shade-label", "texpoly-shade-factor", "texpoly-caption",
      "texpoly-facts", "texpoly-palette", "texpoly-notes", "texpoly-label",
      "btn-texpoly-jump", "btn-texpoly-extract", "btn-texpoly-copy-ipt",
      "txcol-offset-form", "txcol-offset", "txcol-status", "txcol-preview",
      "txcol-shade", "txcol-shade-label", "txcol-shade-factor", "txcol-facts",
      "txcol-notes", "txcol-palette", "btn-txcol-jump", "btn-txcol-copy-ipt",
      "help-panel", "status-message", "status-right",
      "file-bsrom-import", "file-bsrom-merge", "file-raw-import",
      "drop-overlay"
    ];
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var camel = id.replace(/-([a-z])/g, function (m, ch) {
        return ch.toUpperCase();
      });
      dom[camel] = $(id);
    }
    /* Readable aliases for multi-word element ids. */
    dom.nonEmptyList = dom.nonemptyList;
    dom.nonEmptyCount = dom.nonemptyCount;
    dom.texShade = dom.texpolyShade;
    dom.texShadeLabel = dom.texpolyShadeLabel;
    dom.texShadeFactor = dom.texpolyShadeFactor;
    dom.texFacts = dom.texpolyFacts;
    dom.texStatus = dom.texpolyStatus;
    dom.texPolyPreview = dom.texpolyPreview;
    dom.texCaption = dom.texpolyCaption;
    dom.texPalette = dom.texpolyPalette;
    dom.texNotes = dom.texpolyNotes;
    dom.texLabel = dom.texpolyLabel;
    dom.btnTexJump = dom.btnTexpolyJump;
    dom.btnTexExtract = dom.btnTexpolyExtract;
    dom.btnTexCopyIpt = dom.btnTexpolyCopyIpt;
    dom.txShade = dom.txcolShade;
    dom.txShadeLabel = dom.txcolShadeLabel;
    dom.txShadeFactor = dom.txcolShadeFactor;
    dom.txFacts = dom.txcolFacts;
    dom.txStatus = dom.txcolStatus;
    dom.txColPreview = dom.txcolPreview;
    dom.txPalette = dom.txcolPalette;
    dom.txNotes = dom.txcolNotes;
    dom.btnTxJump = dom.btnTxcolJump;
    dom.btnTxCopyIpt = dom.btnTxcolCopyIpt;
  }

  function getBankView() {
    var base = state.bank * BANK;
    return state.rom.subarray(base, base + BANK);
  }

  /* ------------------------------------------------------------------ */
  /* Preferences (namespaced; never touches emulator keys)               */
  /* ------------------------------------------------------------------ */

  function loadPrefs() {
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      var p = JSON.parse(raw);
      if (!p || typeof p !== "object") return;
      if ([256, 512, 1024, 2048].indexOf(p.pageSize) !== -1) state.prefsPageSize = p.pageSize;
      if (typeof p.scanLoose === "boolean") state.scanLoose = p.scanLoose;
      if (typeof p.ramAddr === "string" && p.ramAddr.length <= 16) state.prefsRamAddr = p.ramAddr;
      if (p.labels && typeof p.labels === "object") {
        var keys = Object.keys(p.labels);
        for (var i = 0; i < keys.length; i++) {
          if (typeof p.labels[keys[i]] === "string" && /^\d+:\d+$/.test(keys[i])) {
            state.labels[keys[i]] = p.labels[keys[i]].slice(0, 48);
          }
        }
      }
    } catch (e) {
      /* localStorage unavailable or malformed; use defaults */
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          pageSize: state.pageSize,
          scanLoose: state.scanLoose,
          ramAddr: dom.ramAddr.value,
          labels: state.labels
        })
      );
    } catch (e) {
      /* ignore quota / privacy errors */
    }
  }

  /* ------------------------------------------------------------------ */
  /* Status / messages                                                   */
  /* ------------------------------------------------------------------ */

  function setStatus(msg, type) {
    dom.statusMessage.textContent = msg;
    dom.statusMessage.className = "status-message" + (type ? " " + type : "");
  }

  function setFileMessage(msg, type) {
    dom.fileMessage.hidden = false;
    dom.fileMessage.className = "inline-msg" + (type ? " " + type : "");
    dom.fileMessage.textContent = msg;
  }

  function clearFileMessage() {
    dom.fileMessage.hidden = true;
    dom.fileMessage.textContent = "";
    dom.fileMessage.className = "inline-msg";
  }

  function fileError(msg) {
    setFileMessage(msg, "err");
    setStatus(msg, "err");
  }

  function markDirty() {
    state.previewStale = true;
    if (!state.dirty) {
      state.dirty = true;
      dom.dirtyBadge.hidden = false;
      document.title = "● ROM Editor — Bssembler";
    }
  }

  function setClean() {
    state.dirty = false;
    dom.dirtyBadge.hidden = true;
    document.title = "ROM Editor — Bssembler";
  }

  /* ------------------------------------------------------------------ */
  /* Clipboard / downloads                                               */
  /* ------------------------------------------------------------------ */

  function copyText(text, label) {
    return new Promise(function (resolve) {
      var settled = false;
      function finish(ok) {
        if (settled) return;
        settled = true;
        resolve(ok);
      }
      function fallback() {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        ta.setAttribute("readonly", "");
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try {
          ok = document.execCommand("copy");
        } catch (e) {
          ok = false;
        }
        ta.remove();
        if (ok) setStatus("Copied " + label + " to clipboard.", "ok");
        else setStatus("Clipboard unavailable — could not copy " + label + ".", "err");
        finish(ok);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        /* Some browsers leave writeText pending without focus/permission; fall back after a short wait. */
        var timer = setTimeout(function () {
          if (!settled) fallback();
        }, 350);
        navigator.clipboard.writeText(text).then(
          function () {
            if (settled) return;
            clearTimeout(timer);
            setStatus("Copied " + label + " to clipboard.", "ok");
            finish(true);
          },
          function () {
            if (settled) return;
            clearTimeout(timer);
            fallback();
          }
        );
      } else {
        fallback();
      }
    });
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 2000);
  }

  function downloadBytes(bytes, filename, mime) {
    downloadBlob(new Blob([bytes], { type: mime || "application/octet-stream" }), filename);
  }

  function downloadText(text, filename) {
    downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), filename);
  }

  function readFileText(file) {
    if (file.text) return file.text();
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () {
        resolve(String(r.result));
      };
      r.onerror = function () {
        reject(new Error("file read error"));
      };
      r.readAsText(file);
    });
  }

  function readFileBytes(file) {
    if (file.arrayBuffer) {
      return file.arrayBuffer().then(function (buf) {
        return new Uint8Array(buf);
      });
    }
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () {
        resolve(new Uint8Array(r.result));
      };
      r.onerror = function () {
        reject(new Error("file read error"));
      };
      r.readAsArrayBuffer(file);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Usage, bank stats, map, list                                        */
  /* ------------------------------------------------------------------ */

  function recomputeUsage() {
    var total = 0;
    for (var b = 0; b < NBANKS; b++) {
      var len = C.trimmedLength(state.rom, b * BANK, BANK);
      state.used[b] = len;
      total += len;
    }
    state.totalUsed = total;
  }

  function recomputeBankUsage(bank) {
    var old = state.used[bank];
    var len = C.trimmedLength(state.rom, bank * BANK, BANK);
    state.used[bank] = len;
    state.totalUsed += len - old;
  }

  function initBankMap() {
    var frag = document.createDocumentFragment();
    state.bankCells = new Array(NBANKS);
    for (var b = 0; b < NBANKS; b++) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bank-cell";
      btn.dataset.bank = String(b);
      btn.textContent = String(b);
      btn.setAttribute("aria-pressed", "false");
      frag.appendChild(btn);
      state.bankCells[b] = btn;
    }
    dom.bankMap.appendChild(frag);
  }

  function updateBankMap() {
    for (var b = 0; b < NBANKS; b++) {
      var el = state.bankCells[b];
      var used = state.used[b];
      var isCurrent = b === state.bank;
      el.classList.toggle("used", used > 0);
      el.classList.toggle("current", isCurrent);
      el.setAttribute("aria-pressed", isCurrent ? "true" : "false");
      if (used > 0) {
        var k = Math.sqrt(used / BANK);
        el.style.backgroundColor = "rgba(93, 165, 255, " + (0.22 + 0.72 * k).toFixed(2) + ")";
      } else {
        el.style.backgroundColor = "";
      }
      el.title =
        "Bank " +
        b +
        " — " +
        fmt(used) +
        " / 65,536 bytes used" +
        (used > 0 ? " (" + ((used / BANK) * 100).toFixed(1) + "%)" : " (empty)");
      el.setAttribute("aria-label", el.title);
    }
  }

  function rebuildBankList() {
    var list = dom.nonEmptyList;
    list.textContent = "";
    var nonEmpty = [];
    for (var b = 0; b < NBANKS; b++) if (state.used[b] > 0) nonEmpty.push(b);
    dom.nonEmptyCount.textContent = "(" + nonEmpty.length + ")";
    if (nonEmpty.length === 0) {
      var empty = document.createElement("div");
      empty.className = "bank-list-empty";
      empty.textContent = "No non-empty banks — the ROM is all zeros.";
      list.appendChild(empty);
      return;
    }
    var frag = document.createDocumentFragment();
    for (var i = 0; i < nonEmpty.length; i++) {
      var bank = nonEmpty[i];
      var used = state.used[bank];
      var pct = ((used / BANK) * 100).toFixed(1);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bank-item" + (bank === state.bank ? " current" : "");
      btn.dataset.bank = String(bank);
      btn.title = "Bank " + bank + " — " + fmt(used) + " / 65,536 bytes used (" + pct + "%)";
      var name = document.createElement("span");
      name.className = "bank-item-name";
      name.textContent = "Bank " + bank;
      var meter = document.createElement("span");
      meter.className = "bank-item-meter";
      var fill = document.createElement("span");
      fill.style.width = pct + "%";
      meter.appendChild(fill);
      var val = document.createElement("span");
      val.className = "bank-item-val";
      val.textContent = fmt(used) + " B";
      btn.appendChild(name);
      btn.appendChild(meter);
      btn.appendChild(val);
      frag.appendChild(btn);
    }
    list.appendChild(frag);
  }

  function updateStatusRight() {
    var base = state.bank * BANK;
    dom.statusRight.textContent =
      "Bank " +
      state.bank +
      " · ROM 0x" +
      hexFixed(base, 6) +
      "–0x" +
      hexFixed(base + BANK - 1, 6) +
      " · " +
      fmt(state.used[state.bank]) +
      " B used" +
      (state.selLen > 0 ? " · sel " + fmt(state.selLen) + " B @ 0x" + C.hexOffset(state.selStart) : " · no selection");
  }

  function updateBankStats() {
    var bank = state.bank;
    var used = state.used[bank];
    var base = bank * BANK;
    if (document.activeElement !== dom.bankInput) dom.bankInput.value = String(bank);
    dom.bankAbs.textContent = "Absolute ROM 0x" + hexFixed(base, 6) + "–0x" + hexFixed(base + BANK - 1, 6);
    dom.bankAbs.title = "Bank " + bank + " of 256 (bank-relative offsets 0x0000–0xFFFF map to these absolute ROM addresses)";
    dom.bankStatus.textContent = used === 0 ? "Empty" : "In use";
    dom.bankUsed.textContent = fmt(used) + " / 65,536 B (" + ((used / BANK) * 100).toFixed(1) + "%)";
    if (used === 0) {
      dom.bankTrailing.textContent = "65,536 bytes after 0x0000 (bank empty)";
    } else if (used >= BANK) {
      dom.bankTrailing.textContent = "0 bytes — bank is full (last byte 0xFFFF is non-zero)";
    } else {
      dom.bankTrailing.textContent = fmt(BANK - used) + " bytes after 0x" + C.hexOffset(used);
    }
    dom.bankCrc.textContent = C.hex32(C.crc32(state.rom, base, base + BANK));
    dom.bankFnv.textContent = C.hex32(C.fnv1a32(state.rom, base, base + BANK));
    dom.bankMeter.style.width = ((used / BANK) * 100).toFixed(2) + "%";
    dom.bankMeter.parentElement.setAttribute(
      "aria-label",
      "Bank fill: " + fmt(used) + " of 65,536 bytes (" + ((used / BANK) * 100).toFixed(1) + "%)"
    );
    dom.hexBankLabel.textContent = String(bank);
    var nonEmpty = 0;
    for (var b = 0; b < NBANKS; b++) if (state.used[b] > 0) nonEmpty++;
    dom.romSummary.textContent = nonEmpty + " / 256 banks · " + fmt(state.totalUsed) + " B";
    updateStatusRight();
  }

  function refreshUsageUI() {
    updateBankMap();
    rebuildBankList();
    updateBankStats();
  }

  /* ------------------------------------------------------------------ */
  /* Hex view                                                            */
  /* ------------------------------------------------------------------ */

  function buildHexHeader() {
    var host = dom.hexHeadBytes;
    host.textContent = "";
    for (var c = 0; c < 16; c++) {
      var s = document.createElement("button");
      s.type = "button";
      s.className = "byte";
      s.style.visibility = "hidden";
      s.textContent = C.hexByte(c);
      s.tabIndex = -1;
      s.setAttribute("aria-hidden", "true");
      host.appendChild(s);
    }
  }

  function updatePageLabel() {
    var count = BANK / state.pageSize;
    var start = state.page * state.pageSize;
    var end = start + state.pageSize - 1;
    dom.pageLabel.textContent = "0x" + C.hexOffset(start) + "–0x" + C.hexOffset(end) + " · page " + (state.page + 1) + " / " + count;
    dom.pageFirst.disabled = state.page === 0;
    dom.pagePrev.disabled = state.page === 0;
    dom.pageNext.disabled = state.page === count - 1;
    dom.pageLast.disabled = state.page === count - 1;
  }

  function renderHexPage(opts) {
    opts = opts || {};
    var bankView = getBankView();
    var start = state.page * state.pageSize;
    var pageLen = Math.min(state.pageSize, BANK - start);
    var rows = pageLen / 16;
    var absBase = state.bank * BANK;
    var frag = document.createDocumentFragment();
    var byteEls = new Array(pageLen);
    var ascEls = new Array(pageLen);
    var idx = 0;
    for (var r = 0; r < rows; r++) {
      var rowStart = start + r * 16;
      var row = document.createElement("div");
      row.className = "hex-row";
      row.setAttribute("role", "row");
      var off = document.createElement("span");
      off.className = "row-off";
      var offHex = document.createElement("span");
      offHex.className = "row-off-hex";
      offHex.textContent = C.hexOffset(rowStart);
      var offDec = document.createElement("span");
      offDec.className = "row-off-dec";
      offDec.textContent = String(rowStart);
      off.appendChild(offHex);
      off.appendChild(offDec);
      off.title = "Bank offset " + rowStart + " (0x" + C.hexOffset(rowStart) + ") · absolute ROM 0x" + hexFixed(absBase + rowStart, 6);
      row.appendChild(off);
      var hexBox = document.createElement("div");
      hexBox.className = "hex-bytes";
      var ascBox = document.createElement("div");
      ascBox.className = "ascii-bytes";
      for (var c = 0; c < 16; c++) {
        var addr = rowStart + c;
        var v = bankView[addr];
        var absAddr = absBase + addr;
        var b = document.createElement("button");
        b.type = "button";
        b.className = "byte " + (v === 0 ? "zero" : "nonzero");
        b.dataset.off = String(addr);
        b.textContent = C.hexByte(v);
        b.tabIndex = -1;
        b.setAttribute("role", "gridcell");
        b.setAttribute("aria-label", "Offset 0x" + C.hexOffset(addr) + " value 0x" + C.hexByte(v) + " (" + v + ")");
        b.title = "0x" + C.hexOffset(addr) + " · " + C.hexByte(v) + " · " + v + " · abs 0x" + hexFixed(absAddr, 6);
        var a = document.createElement("button");
        a.type = "button";
        a.className = "asc " + (v === 0 ? "zero" : "nonzero");
        a.dataset.off = String(addr);
        a.tabIndex = -1;
        a.textContent = asciiChar(v);
        a.setAttribute("aria-label", "ASCII at 0x" + C.hexOffset(addr) + ": " + (v === 0 ? "NUL" : JSON.stringify(v >= 32 && v <= 126 ? String.fromCharCode(v) : ".")));
        a.title = "0x" + C.hexOffset(addr) + " ASCII · value " + v;
        hexBox.appendChild(b);
        ascBox.appendChild(a);
        byteEls[idx] = b;
        ascEls[idx] = a;
        idx++;
      }
      row.appendChild(hexBox);
      row.appendChild(ascBox);
      frag.appendChild(row);
    }
    dom.hexRows.textContent = "";
    dom.hexRows.appendChild(frag);
    state.pageCells = { start: start, end: start + pageLen, len: pageLen, byteEls: byteEls, ascEls: ascEls };
    applySelectionStyles();
    updatePageLabel();
    if (state.focusAfterRender) {
      state.focusAfterRender = false;
      focusActiveCell();
    }
    if (opts.revealActive) revealActiveCell();
  }

  function setHexCell(addr) {
    var pc = state.pageCells;
    if (!pc) return;
    var i = addr - pc.start;
    if (i < 0 || i >= pc.len) return;
    var bankView = getBankView();
    var v = bankView[addr];
    var b = pc.byteEls[i];
    var a = pc.ascEls[i];
    b.textContent = C.hexByte(v);
    b.classList.toggle("zero", v === 0);
    b.classList.toggle("nonzero", v !== 0);
    b.setAttribute("aria-label", "Offset 0x" + C.hexOffset(addr) + " value 0x" + C.hexByte(v) + " (" + v + ")");
    b.title = "0x" + C.hexOffset(addr) + " · " + C.hexByte(v) + " · " + v + " · abs 0x" + hexFixed(state.bank * BANK + addr, 6);
    a.textContent = asciiChar(v);
    a.classList.toggle("zero", v === 0);
    a.classList.toggle("nonzero", v !== 0);
    a.setAttribute("aria-label", "ASCII at 0x" + C.hexOffset(addr) + ": " + (v === 0 ? "NUL" : JSON.stringify(v >= 32 && v <= 126 ? String.fromCharCode(v) : ".")));
  }

  function updateHexCells(offset, end) {
    var pc = state.pageCells;
    if (!pc) return;
    var s = Math.max(offset, pc.start);
    var e = Math.min(end, pc.end);
    for (var addr = s; addr < e; addr++) setHexCell(addr);
  }

  function applySelectionStyles() {
    var pc = state.pageCells;
    if (!pc) return;
    var hasSel = state.selLen > 0;
    var selStart = state.selStart;
    var selEnd = state.selStart + state.selLen;
    for (var i = 0; i < pc.len; i++) {
      var addr = pc.start + i;
      var inSel = hasSel && addr >= selStart && addr < selEnd;
      var isActive = addr === state.active;
      var b = pc.byteEls[i];
      var a = pc.ascEls[i];
      b.classList.toggle("in-sel", inSel);
      a.classList.toggle("in-sel", inSel);
      b.classList.toggle("active", isActive);
      a.classList.toggle("active", isActive);
      b.tabIndex = isActive ? 0 : -1;
    }
  }

  function focusActiveCell() {
    var pc = state.pageCells;
    if (!pc) return;
    var i = state.active - pc.start;
    if (i < 0 || i >= pc.len) return;
    var el = pc.byteEls[i];
    if (el && !el.querySelector("input")) {
      try {
        el.focus({ preventScroll: true });
      } catch (e) {
        el.focus();
      }
    }
  }

  function revealActiveCell() {
    var pc = state.pageCells;
    if (!pc) return;
    var i = state.active - pc.start;
    if (i < 0 || i >= pc.len) return;
    var el = pc.byteEls[i];
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function updateEditInputsFromActive(force) {
    var ae = document.activeElement;
    if (force || ae !== dom.editOffset) dom.editOffset.value = "0x" + C.hexOffset(state.active);
    if (force || (ae !== dom.editHex && ae !== dom.editAscii)) {
      var bankView = getBankView();
      var v = bankView[state.active];
      dom.editHex.value = C.hexByte(v);
      dom.editAscii.value = asciiDisplay(v);
    }
  }

  function updateSelectionUI() {
    applySelectionStyles();
    var hasSel = state.selLen > 0;
    var need = document.querySelectorAll("[data-needs-selection]");
    for (var i = 0; i < need.length; i++) need[i].disabled = !hasSel;
    var host = dom.selectionSummary;
    host.textContent = "";
    if (!hasSel) {
      var strong0 = document.createElement("span");
      strong0.className = "sel-strong";
      strong0.textContent = "No selection";
      host.appendChild(strong0);
      host.appendChild(
        document.createTextNode(
          " — click a byte or drag to select (Shift+click extends). Copy / fill / zero / paste-into-selection need a selection; the Bscript snippet uses the whole 64 KB bank."
        )
      );
    } else {
      var start = state.selStart;
      var len = state.selLen;
      var end = start + len - 1;
      var bankView = getBankView();
      var crc = C.crc32(bankView, start, start + len);
      var previewLen = Math.min(8, len);
      var preview = C.bytesToHex(bankView.subarray(start, start + previewLen)) + (len > 8 ? " …" : "");
      var strong = document.createElement("span");
      strong.className = "sel-strong";
      strong.textContent = "Selection ";
      host.appendChild(strong);
      host.appendChild(
        document.createTextNode(
          "0x" +
            C.hexOffset(start) +
            "–0x" +
            C.hexOffset(end) +
            " · " +
            fmt(len) +
            " byte" +
            (len === 1 ? "" : "s") +
            " · start " +
            start +
            ", end " +
            end +
            " · CRC32 "
        )
      );
      var code = document.createElement("code");
      code.textContent = C.hex32(crc);
      host.appendChild(code);
      var tail = document.createElement("span");
      tail.className = "sel-dim";
      tail.textContent = " · first bytes: " + preview;
      host.appendChild(tail);
      if (len === 1) {
        var v = bankView[start];
        host.appendChild(document.createTextNode(" · value 0x" + C.hexByte(v) + " (" + v + ")"));
      }
    }
    updateSnippet();
    updateStatusRight();
  }

  /* ------------------------------------------------------------------ */
  /* Selection and navigation                                            */
  /* ------------------------------------------------------------------ */

  function selectRange(start, len, opts) {
    opts = opts || {};
    start = clampInt(start, 0, 65535);
    len = clampInt(len, 0, BANK - start);
    var active = opts.active == null ? (len > 0 ? start : state.active) : clampInt(opts.active, 0, 65535);
    state.selStart = start;
    state.selLen = len;
    state.active = active;
    state.anchor = opts.anchor == null ? start : clampInt(opts.anchor, 0, 65535);
    if (opts.reveal) {
      var wantedPage = Math.floor(state.active / state.pageSize);
      if (wantedPage !== state.page) {
        state.page = wantedPage;
        renderHexPage();
      } else {
        applySelectionStyles();
      }
    } else {
      applySelectionStyles();
    }
    updateSelectionUI();
    updateEditInputsFromActive();
    if (opts.focus) focusActiveCell();
    if (opts.reveal) revealActiveCell();
    if (opts.follow) syncTexOffsetToSelection();
    else highlightScanActive();
  }

  function clearSelection() {
    state.selLen = 0;
    state.anchor = state.active;
    applySelectionStyles();
    updateSelectionUI();
    updateEditInputsFromActive();
    highlightScanActive();
  }

  function selectWholeBank() {
    selectRange(0, BANK, { active: state.active, reveal: false, focus: false });
    setStatus("Selected the whole bank (" + fmt(BANK) + " bytes).", "info");
  }

  function dragSelectTo(addr, sync) {
    var base = state.anchor;
    var a = Math.min(base, addr);
    var b = Math.max(base, addr);
    state.selStart = a;
    state.selLen = b - a + 1;
    state.active = addr;
    applySelectionStyles();
    updateSelectionUI();
    updateEditInputsFromActive();
    if (sync) syncTexOffsetToSelection();
  }

  function moveActive(newAddr, extend) {
    newAddr = clampInt(newAddr, 0, 65535);
    if (extend) {
      var a = Math.min(state.anchor, newAddr);
      var b = Math.max(state.anchor, newAddr);
      state.selStart = a;
      state.selLen = b - a + 1;
      state.active = newAddr;
    } else {
      state.anchor = newAddr;
      state.selStart = newAddr;
      state.selLen = 1;
      state.active = newAddr;
    }
    var wantedPage = Math.floor(newAddr / state.pageSize);
    if (wantedPage !== state.page) {
      state.page = wantedPage;
      state.focusAfterRender = true;
      renderHexPage();
    } else {
      applySelectionStyles();
      focusActiveCell();
    }
    updateSelectionUI();
    updateEditInputsFromActive();
    if (!extend) syncTexOffsetToSelection();
    else highlightScanActive();
    revealActiveCell();
  }

  function goToPage(p, opts) {
    opts = opts || {};
    var count = BANK / state.pageSize;
    p = clampInt(p, 0, count - 1);
    if (p === state.page && !opts.force) {
      updatePageLabel();
      return;
    }
    cancelInlineEdit();
    state.page = p;
    var pageStart = p * state.pageSize;
    var pageEnd = pageStart + state.pageSize - 1;
    renderHexPage();
    if (state.active < pageStart || state.active > pageEnd) {
      state.active = pageStart;
      applySelectionStyles();
      updateSelectionUI();
      updateEditInputsFromActive();
    }
    if (opts.scrollTop) dom.hexScroll.scrollTop = 0;
    if (opts.focus) focusActiveCell();
  }

  function switchBank(bank, opts) {
    opts = opts || {};
    bank = clampInt(bank, 0, 255);
    if (bank === state.bank && !opts.force) {
      dom.bankInput.value = String(state.bank);
      return;
    }
    cancelInlineEdit();
    state.bank = bank;
    state.texOffset = state.selLen > 0 ? state.selStart : state.active;
    dom.texpolyOffset.value = "0x" + C.hexOffset(state.texOffset);
    refreshUsageUI();
    renderHexPage();
    updateSelectionUI();
    updateEditInputsFromActive(true);
    inspectTexPoly();
    inspectTxCol();
    if (!opts.keepScan) {
      if (state.scanMode === "bank") runScan("bank");
      else highlightScanActive();
    } else {
      highlightScanActive();
    }
    if (!opts.silent) {
      setStatus(
        "Viewing bank " + bank + " (ROM 0x" + hexFixed(bank * BANK, 6) + "–0x" + hexFixed((bank + 1) * BANK - 1, 6) + ").",
        "info"
      );
    }
  }

  function goToBankInput() {
    var raw = dom.bankInput.value.trim();
    if (!/^\d+$/.test(raw)) {
      setStatus("Bank must be an integer from 0 to 255.", "err");
      dom.bankInput.value = String(state.bank);
      return;
    }
    var b = parseInt(raw, 10);
    if (b < 0 || b > 255) {
      setStatus("Bank must be an integer from 0 to 255.", "err");
      dom.bankInput.value = String(state.bank);
      return;
    }
    dom.bankInput.blur();
    switchBank(b);
  }

  function syncTexOffsetToSelection() {
    var off = state.selLen > 0 ? state.selStart : state.active;
    state.texOffset = clampInt(off, 0, 65535);
    dom.texpolyOffset.value = "0x" + C.hexOffset(state.texOffset);
    inspectTexPoly();
  }

  function jumpToHex(offset, len) {
    offset = clampInt(offset, 0, 65535);
    len = Math.max(1, Math.min(len || 1, BANK - offset));
    revealInAnotherBankIfNeeded();
    selectRange(offset, len, { active: offset, reveal: true, focus: false });
    revealActiveCell();
    setStatus(
      "Selected 0x" +
        C.hexOffset(offset) +
        "–0x" +
        C.hexOffset(offset + len - 1) +
        " (" +
        fmt(len) +
        " byte" +
        (len === 1 ? "" : "s") +
        ") in bank " +
        state.bank +
        ".",
      "info"
    );
  }

  function revealInAnotherBankIfNeeded() {
    /* placeholder for symmetry; jumpToHex always targets the current bank */
  }

  /* ------------------------------------------------------------------ */
  /* Inline byte editing                                                 */
  /* ------------------------------------------------------------------ */

  function cancelInlineEdit() {
    var ie = state.inlineEdit;
    if (!ie) return;
    ie.done = true;
    state.inlineEdit = null;
    setHexCell(ie.addr);
    focusActiveCell();
  }

  function openInlineEdit(addr, type, initialDigit) {
    if (state.inlineEdit) commitInlineEdit(false);
    var pc = state.pageCells;
    if (!pc) return;
    var idx = addr - pc.start;
    if (idx < 0 || idx >= pc.len) return;
    var cell = type === "ascii" ? pc.ascEls[idx] : pc.byteEls[idx];
    var bankView = getBankView();
    var v = bankView[addr];
    var input = document.createElement("input");
    input.type = "text";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.className = "inline-edit" + (type === "ascii" ? " asc" : "");
    input.setAttribute("aria-label", (type === "ascii" ? "Edit ASCII byte at 0x" : "Edit hex byte at 0x") + C.hexOffset(addr));
    var ie = { addr: addr, type: type, input: input, done: false };
    if (type === "hex") {
      input.maxLength = 2;
      input.value = initialDigit != null ? String(initialDigit).toLowerCase() : C.hexByte(v);
    } else {
      input.maxLength = 1;
      input.value = asciiDisplay(v);
    }
    state.inlineEdit = ie;
    cell.textContent = "";
    cell.appendChild(input);
    input.addEventListener("input", function () {
      if (state.inlineEdit !== ie) return;
      if (type === "hex") {
        input.value = input.value.replace(/[^0-9a-fA-F]/g, "").slice(0, 2).toLowerCase();
        if (input.value.length === 2) commitInlineEdit(true);
      } else {
        input.value = input.value.slice(-1);
        if (input.value.length === 1) commitInlineEdit(true);
      }
    });
    input.addEventListener("keydown", function (ev) {
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ev.preventDefault();
        cancelInlineEdit();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        commitInlineEdit(false);
      } else if (ev.key === "Tab") {
        ev.preventDefault();
        commitInlineEdit(true, ev.shiftKey ? -1 : 1);
      }
    });
    input.addEventListener("blur", function () {
      if (state.inlineEdit === ie) commitInlineEdit(false);
    });
    input.addEventListener("mousedown", function (ev) {
      ev.stopPropagation();
    });
    input.addEventListener("click", function (ev) {
      ev.stopPropagation();
    });
    input.focus();
    if (type === "hex" && initialDigit == null) {
      input.select();
    } else if (type === "hex") {
      input.setSelectionRange(1, 1);
    }
  }

  function commitInlineEdit(advance, delta) {
    var ie = state.inlineEdit;
    if (!ie || ie.done) return;
    ie.done = true;
    state.inlineEdit = null;
    var bankView = getBankView();
    var oldVal = bankView[ie.addr];
    var raw = ie.input.value;
    var newVal = null;
    if (ie.type === "hex") {
      if (/^[0-9a-fA-F]{1,2}$/.test(raw)) newVal = parseInt(raw, 16);
    } else if (raw.length >= 1) {
      newVal = raw.charCodeAt(0) & 0xff;
    }
    /* Restoring the cell text also removes the input from the DOM. */
    setHexCell(ie.addr);
    if (newVal === null) {
      focusActiveCell();
      return;
    }
    if (newVal !== oldVal) {
      applyEdit(state.bank, ie.addr, new Uint8Array([newVal]), "Edit byte 0x" + C.hexOffset(ie.addr));
      setStatus(
        "Byte at 0x" + C.hexOffset(ie.addr) + " changed: 0x" + C.hexByte(oldVal) + " → 0x" + C.hexByte(newVal) + ".",
        "ok"
      );
    }
    var inSel = state.selLen > 0 && ie.addr >= state.selStart && ie.addr < state.selStart + state.selLen;
    if (!inSel) {
      state.anchor = ie.addr;
      state.selStart = ie.addr;
      state.selLen = 1;
      state.active = ie.addr;
      applySelectionStyles();
      updateSelectionUI();
      updateEditInputsFromActive();
      syncTexOffsetToSelection();
    } else {
      updateSelectionUI();
      updateEditInputsFromActive();
    }
    if (advance) {
      var next = clampInt(ie.addr + (delta || 1), 0, 65535);
      moveActive(next, false);
    } else {
      focusActiveCell();
    }
  }

  function applyEditForm() {
    var off = C.parseNumber(dom.editOffset.value);
    if (off == null || off > 65535) {
      setStatus("Edit offset must be 0–65535 (decimal or 0x hex).", "err");
      dom.editOffset.focus();
      return;
    }
    var hexStr = dom.editHex.value.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{1,2}$/.test(hexStr)) {
      setStatus("Hex byte must be 1–2 hex digits (00–ff).", "err");
      dom.editHex.focus();
      return;
    }
    var val = parseInt(hexStr, 16);
    var oldVal = getBankView()[off];
    if (!(state.selLen === 1 && state.selStart === off)) {
      selectRange(off, 1, { active: off, reveal: true, focus: false });
    }
    if (oldVal === val) {
      updateEditInputsFromActive(true);
      syncTexOffsetToSelection();
      setStatus("Byte at 0x" + C.hexOffset(off) + " is already 0x" + C.hexByte(val) + ".", "info");
      return;
    }
    applyEdit(state.bank, off, new Uint8Array([val]), "Edit byte 0x" + C.hexOffset(off));
    setStatus("Byte at 0x" + C.hexOffset(off) + " changed: 0x" + C.hexByte(oldVal) + " → 0x" + C.hexByte(val) + ".", "ok");
    updateEditInputsFromActive(true);
    syncTexOffsetToSelection();
  }

  /* ------------------------------------------------------------------ */
  /* Mutations and history                                               */
  /* ------------------------------------------------------------------ */

  function updateHistoryButtons() {
    dom.btnUndo.disabled = state.undoStack.length === 0;
    dom.btnRedo.disabled = state.redoStack.length === 0;
    var top = state.undoStack[state.undoStack.length - 1];
    dom.btnUndo.title = top ? "Undo " + top.label + " (Ctrl+Z)" : "Nothing to undo (Ctrl+Z)";
    var next = state.redoStack[state.redoStack.length - 1];
    dom.btnRedo.title = next ? "Redo " + next.label + " (Ctrl+Y)" : "Nothing to redo (Ctrl+Y)";
  }

  function pushHistory(entry) {
    state.undoStack.push(entry);
    if (state.undoStack.length > MAX_UNDO) state.undoStack.splice(0, state.undoStack.length - MAX_UNDO);
    /* Bound memory held by whole-ROM snapshots (16 MB each). */
    for (;;) {
      var romCount = 0;
      var firstRom = -1;
      for (var i = 0; i < state.undoStack.length; i++) {
        if (state.undoStack[i].type === "rom") {
          romCount++;
          if (firstRom < 0) firstRom = i;
        }
      }
      if (romCount > MAX_ROM_HISTORY && firstRom >= 0) state.undoStack.splice(0, firstRom + 1);
      else break;
    }
    state.redoStack.length = 0;
    updateHistoryButtons();
  }

  /* Apply bytes without history (used by undo/redo of byte edits). */
  function applyByteChange(bank, offset, bytes) {
    var abs = bank * BANK + offset;
    state.rom.set(bytes, abs);
    recomputeBankUsage(bank);
    if (bank === state.bank) {
      updateHexCells(offset, offset + bytes.length);
      updateEditInputsFromActive();
    }
    refreshUsageUI();
    if (bank === state.bank) {
      updateSelectionUI();
      scheduleContentRefresh();
    }
  }

  /* Apply bytes as one undoable edit. Returns true when bytes changed. */
  function applyEdit(bank, offset, bytes, label) {
    if (!bytes || bytes.length === 0) return false;
    var abs = bank * BANK + offset;
    var before = state.rom.slice(abs, abs + bytes.length);
    var after = bytes.slice();
    if (bytesEqual(before, after)) return false;
    state.rom.set(after, abs);
    recomputeBankUsage(bank);
    pushHistory({ type: "bytes", bank: bank, offset: offset, before: before, after: after, label: label });
    markDirty();
    refreshUsageUI();
    if (bank === state.bank) {
      if (state.pageCells) updateHexCells(offset, offset + after.length);
      updateSelectionUI();
      updateEditInputsFromActive();
      scheduleContentRefresh();
    } else {
      scheduleContentRefresh();
    }
    return true;
  }

  function undo() {
    if (state.undoStack.length === 0) {
      setStatus("Nothing to undo.", "info");
      return;
    }
    var e = state.undoStack.pop();
    if (e.type === "bytes") {
      applyByteChange(e.bank, e.offset, e.before);
      markDirty();
      setStatus("Undid: " + e.label + ".", "ok");
    } else {
      state.rom = e.before;
      recomputeUsage();
      state.bank = clampInt(e.beforeBank != null ? e.beforeBank : state.bank, 0, 255);
      clampViewState();
      markDirty();
      refreshAllViews();
      setStatus("Undid: " + e.label + " (restored previous ROM image, bank " + state.bank + ").", "ok");
    }
    state.redoStack.push(e);
    updateHistoryButtons();
  }

  function redo() {
    if (state.redoStack.length === 0) {
      setStatus("Nothing to redo.", "info");
      return;
    }
    var e = state.redoStack.pop();
    if (e.type === "bytes") {
      applyByteChange(e.bank, e.offset, e.after);
      markDirty();
      setStatus("Redid: " + e.label + ".", "ok");
    } else {
      state.rom = e.after;
      recomputeUsage();
      state.bank = clampInt(e.afterBank != null ? e.afterBank : state.bank, 0, 255);
      clampViewState();
      markDirty();
      refreshAllViews();
      setStatus("Redid: " + e.label + " (bank " + state.bank + ").", "ok");
    }
    state.undoStack.push(e);
    updateHistoryButtons();
  }

  function clampViewState() {
    state.bank = clampInt(state.bank, 0, 255);
    state.selStart = clampInt(state.selStart, 0, 65535);
    state.selLen = clampInt(state.selLen, 0, BANK - state.selStart);
    state.active = clampInt(state.active, 0, 65535);
    state.anchor = clampInt(state.anchor, 0, 65535);
    state.page = clampInt(state.page, 0, BANK / state.pageSize - 1);
    state.texOffset = clampInt(state.texOffset, 0, 65535);
    state.txOffset = clampInt(state.txOffset, 0, 65535);
  }

  function refreshAllViews() {
    clampViewState();
    dom.pageSize.value = String(state.pageSize);
    dom.scanLoose.checked = state.scanLoose;
    dom.texpolyOffset.value = "0x" + C.hexOffset(state.texOffset);
    dom.txcolOffset.value = "0x" + C.hexOffset(state.txOffset);
    dom.bankInput.value = String(state.bank);
    refreshUsageUI();
    renderHexPage();
    updateSelectionUI();
    updateEditInputsFromActive(true);
    runScan(state.scanMode);
    inspectTexPoly();
    inspectTxCol();
    updateSnippet();
    updateHistoryButtons();
    if (state.previewOpen) refreshBsromPreview();
  }

  function resetViewState(bank) {
    state.bank = clampInt(bank, 0, 255);
    state.page = 0;
    state.selStart = 0;
    state.selLen = 0;
    state.active = 0;
    state.anchor = 0;
    state.texOffset = 0;
    state.txOffset = 0;
    dom.texpolyOffset.value = "0x0000";
    dom.txcolOffset.value = "0x0000";
    refreshAllViews();
  }

  function setPageSize(size) {
    if ([256, 512, 1024, 2048].indexOf(size) === -1) size = 512;
    if (size === state.pageSize) return;
    state.pageSize = size;
    state.page = Math.floor(state.active / size);
    state.pageCells = null;
    renderHexPage({ revealActive: true });
    applySelectionStyles();
    savePrefs();
  }

  /* ------------------------------------------------------------------ */
  /* Deferred content refresh (scan + texture inspectors + preview)      */
  /* ------------------------------------------------------------------ */

  function scheduleContentRefresh() {
    state.previewStale = true;
    if (state.previewOpen) dom.bsromPreviewSize.textContent = "Updating preview…";
    if (state.scheduleTimer) clearTimeout(state.scheduleTimer);
    state.scheduleTimer = setTimeout(function () {
      state.scheduleTimer = 0;
      if (state.scanMode === "bank") runScan("bank");
      else updateScanForBank(state.bank);
      inspectTexPoly();
      inspectTxCol();
      if (state.previewOpen) refreshBsromPreview();
    }, 90);
  }

  /* ------------------------------------------------------------------ */
  /* TEXPOLY scanning                                                    */
  /* ------------------------------------------------------------------ */

  function runScan(mode) {
    state.scanMode = mode === "all" ? "all" : "bank";
    state.scanLoose = dom.scanLoose.checked;
    state.scanTruncated = false;
    var results = [];
    if (state.scanMode === "bank") {
      var view = getBankView();
      var list = C.scanBankForTexPoly(view, { loose: state.scanLoose });
      for (var i = 0; i < list.length; i++) results.push({ bank: state.bank, info: list[i] });
    } else {
      var MAX_RESULTS = 2000;
      for (var b = 0; b < NBANKS; b++) {
        if (state.used[b] === 0) continue;
        var bv = state.rom.subarray(b * BANK, (b + 1) * BANK);
        var found = C.scanBankForTexPoly(bv, { loose: state.scanLoose });
        for (var j = 0; j < found.length; j++) {
          if (results.length >= MAX_RESULTS) {
            state.scanTruncated = true;
            break;
          }
          results.push({ bank: b, info: found[j] });
        }
        if (state.scanTruncated) break;
      }
    }
    state.scanResults = results;
    renderScanList();
  }

  function updateScanForBank(bank) {
    var bv = state.rom.subarray(bank * BANK, (bank + 1) * BANK);
    var fresh = [];
    if (state.used[bank] > 0) {
      var found = C.scanBankForTexPoly(bv, { loose: state.scanLoose });
      for (var i = 0; i < found.length; i++) fresh.push({ bank: bank, info: found[i] });
    }
    var kept = [];
    for (var k = 0; k < state.scanResults.length; k++) {
      if (state.scanResults[k].bank !== bank) kept.push(state.scanResults[k]);
    }
    state.scanResults = kept.concat(fresh).sort(function (a, b) {
      return a.bank - b.bank || a.info.offset - b.info.offset;
    });
    renderScanList();
  }

  function renderScanList() {
    var list = dom.scanList;
    list.textContent = "";
    dom.scanCount.textContent =
      state.scanResults.length +
      " found" +
      (state.scanMode === "all" ? " · all banks" : "") +
      (state.scanTruncated ? " (limit)" : "");
    if (state.scanResults.length === 0) {
      var empty = document.createElement("div");
      empty.className = "scan-empty";
      if (state.scanMode === "bank") {
        empty.textContent =
          state.used[state.bank] === 0
            ? "Bank " + state.bank + " is empty — nothing to scan."
            : "No TEXPOLY textures matched in bank " + state.bank + ". Try the Loose filter or inspect an offset manually.";
      } else {
        empty.textContent = "No TEXPOLY textures matched in any non-empty bank. Try the Loose filter.";
      }
      list.appendChild(empty);
      return;
    }
    var frag = document.createDocumentFragment();
    for (var i = 0; i < state.scanResults.length; i++) {
      var r = state.scanResults[i];
      var info = r.info;
      var label = state.labels[labelKey(r.bank, info.offset)] || "";
      var isActive = r.bank === state.bank && info.offset === state.texOffset;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "scan-item" + (isActive ? " active" : "");
      btn.dataset.bank = String(r.bank);
      btn.dataset.offset = String(info.offset);
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
      var title = document.createElement("span");
      title.className = "scan-title";
      var name = document.createElement("span");
      name.className = "scan-name";
      name.textContent = label || "TEX_b" + r.bank + "_" + C.hexOffset(info.offset);
      var where = document.createElement("span");
      where.className = "scan-where";
      where.textContent = "bank " + r.bank + " @ 0x" + C.hexOffset(info.offset);
      title.appendChild(name);
      title.appendChild(where);
      var meta = document.createElement("span");
      meta.className = "scan-meta";
      meta.textContent =
        info.width +
        "×" +
        info.height +
        " · " +
        info.bpp +
        " bpp · " +
        info.colors +
        " colors · " +
        fmt(info.blockBytes) +
        " B";
      btn.appendChild(title);
      btn.appendChild(meta);
      frag.appendChild(btn);
    }
    list.appendChild(frag);
  }

  function highlightScanActive() {
    var items = dom.scanList.querySelectorAll(".scan-item");
    for (var i = 0; i < items.length; i++) {
      var active = +items[i].dataset.bank === state.bank && +items[i].dataset.offset === state.texOffset;
      items[i].classList.toggle("active", active);
      items[i].setAttribute("aria-selected", active ? "true" : "false");
      if (active && items[i].scrollIntoView) {
        /* keep scroll position calm; only ensure visibility when requested by selection */
      }
    }
  }

  function selectCandidate(bank, offset) {
    if (bank !== state.bank) switchBank(bank, { keepScan: true, silent: true });
    var view = getBankView();
    var info = C.parseTexPoly(view, offset);
    state.texOffset = clampInt(offset, 0, 65535);
    dom.texpolyOffset.value = "0x" + C.hexOffset(state.texOffset);
    var len = info.valid ? Math.min(info.blockBytes, BANK - offset) : 1;
    selectRange(offset, len, { active: offset, reveal: true, focus: false });
    inspectTexPoly();
    highlightScanActive();
    var item = dom.scanList.querySelector('.scan-item[data-bank="' + bank + '"][data-offset="' + offset + '"]');
    if (item && item.scrollIntoView) item.scrollIntoView({ block: "nearest" });
    setStatus(
      info.valid
        ? "Selected TEXPOLY block at bank " +
            bank +
            " offset 0x" +
            C.hexOffset(offset) +
            " (" +
            info.width +
            "×" +
            info.height +
            ", " +
            info.bpp +
            " bpp, " +
            fmt(info.blockBytes) +
            " bytes)."
        : "Inspected offset 0x" + C.hexOffset(offset) + " in bank " + bank + ".",
      info.valid ? "ok" : "info"
    );
  }

  /* ------------------------------------------------------------------ */
  /* TEXPOLY / TXCOL inspectors                                          */
  /* ------------------------------------------------------------------ */

  function addFact(host, label, value, jumpOffset, jumpLen) {
    var row = document.createElement("div");
    row.className = "fact";
    var k = document.createElement("span");
    k.textContent = label;
    row.appendChild(k);
    if (jumpOffset != null) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "link-fact";
      b.dataset.jump = String(jumpOffset);
      b.dataset.jumpLen = String(jumpLen || 1);
      b.textContent = value;
      b.title = "Select bytes at 0x" + C.hexOffset(jumpOffset) + " in the hex view";
      row.appendChild(b);
    } else {
      var v = document.createElement("strong");
      v.textContent = value;
      row.appendChild(v);
    }
    host.appendChild(row);
  }

  function renderNotes(host, notes) {
    host.textContent = "";
    if (!notes || notes.length === 0) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    for (var i = 0; i < notes.length; i++) {
      var d = document.createElement("div");
      d.textContent = "• " + notes[i];
      host.appendChild(d);
    }
  }

  function paintChecker(ctx, size) {
    var cell = 16;
    for (var y = 0; y < size; y += cell) {
      for (var x = 0; x < size; x += cell) {
        ctx.fillStyle = ((x / cell + y / cell) & 1) === 0 ? "#1b2430" : "#131a22";
        ctx.fillRect(x, y, cell, cell);
      }
    }
  }

  function drawPreview(canvas, w, h, rgba) {
    var ctx = canvas.getContext("2d");
    var size = canvas.width;
    paintChecker(ctx, size);
    if (!previewTmpCanvas) previewTmpCanvas = document.createElement("canvas");
    previewTmpCanvas.width = w;
    previewTmpCanvas.height = h;
    var tctx = previewTmpCanvas.getContext("2d");
    var img = tctx.createImageData(w, h);
    img.data.set(rgba);
    tctx.putImageData(img, 0, 0);
    var scale = Math.min(size / w, size / h);
    var dw = Math.max(1, Math.floor(w * scale));
    var dh = Math.max(1, Math.floor(h * scale));
    var dx = Math.floor((size - dw) / 2);
    var dy = Math.floor((size - dh) / 2);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(previewTmpCanvas, 0, 0, w, h, dx, dy, dw, dh);
  }

  function drawEmptyPreview(canvas, text) {
    var ctx = canvas.getContext("2d");
    var size = canvas.width;
    paintChecker(ctx, size);
    ctx.fillStyle = "rgba(9, 14, 20, 0.72)";
    ctx.fillRect(0, size / 2 - 17, size, 34);
    ctx.fillStyle = "#98a8ba";
    ctx.font = "12px ui-monospace, Consolas, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text || "no valid block", size / 2, size / 2);
  }

  function renderPalette(container, bankView, paletteAbs, colors, shade, entryLen) {
    container.textContent = "";
    var factor = C.shadeFactor(shade);
    var frag = document.createDocumentFragment();
    for (var i = 0; i < colors; i++) {
      var p = paletteAbs + i * 3;
      var r = bankView[p] || 0;
      var g = bankView[p + 1] || 0;
      var b = bankView[p + 2] || 0;
      var sr = Math.min(255, Math.round((r * factor) / 256));
      var sg = Math.min(255, Math.round((g * factor) / 256));
      var sb = Math.min(255, Math.round((b * factor) / 256));
      var sw = document.createElement("button");
      sw.type = "button";
      sw.className = "swatch";
      sw.style.backgroundColor = "rgb(" + sr + "," + sg + "," + sb + ")";
      sw.dataset.jump = String(p);
      sw.dataset.jumpLen = String(entryLen || 3);
      sw.title =
        "#" + i + " raw rgb(" + r + ", " + g + ", " + b + ") · shaded rgb(" + sr + ", " + sg + ", " + sb + ") · bank 0x" + C.hexOffset(p);
      sw.setAttribute("aria-label", "Palette entry " + i + " raw RGB " + r + ", " + g + ", " + b + " at 0x" + C.hexOffset(p));
      frag.appendChild(sw);
    }
    container.appendChild(frag);
  }

  function inspectTexPoly() {
    var bankView = getBankView();
    var offset = clampInt(state.texOffset, 0, 65535);
    var info = C.parseTexPoly(bankView, offset);
    state.texInfo = info;
    var shade = clampInt(+dom.texShade.value, 0, 7);
    var factor = C.shadeFactor(shade);
    dom.texShadeLabel.textContent = String(shade);
    dom.texShadeFactor.textContent = "×" + factor + "/256";
    var used = state.used[state.bank];
    var facts = dom.texFacts;
    facts.textContent = "";
    var headerFits = info.paletteOffset !== undefined;

    if (info.valid) {
      var beyond = info.endAbs > used ? info.endAbs - used : 0;
      dom.texStatus.className = "verdict good";
      dom.texStatus.textContent =
        "Valid TEXPOLY · " +
        info.width +
        "×" +
        info.height +
        " · " +
        info.bpp +
        " bpp · " +
        info.colors +
        " colors · " +
        fmt(info.blockBytes) +
        "-byte block" +
        (beyond > 0 ? " · extends " + fmt(beyond) + " B past stored length (zero-padded)" : "");
      addFact(facts, "Offset", "0x" + C.hexOffset(offset) + " (" + offset + ")");
      addFact(facts, "Header", C.bytesToHex(bankView.subarray(offset, offset + 8)));
      addFact(
        facts,
        "Mode",
        info.mode + " — " + info.bpp + " bpp" + (info.modeRaw !== info.mode ? " (byte 0 = " + info.modeRaw + ")" : "")
      );
      addFact(facts, "Size", info.width + "×" + info.height + " px (log2 " + info.logW + ", " + info.logH + ")");
      addFact(facts, "Colors", String(info.colors));
      addFact(facts, "Row bytes", String(info.rowBytes));
      addFact(
        facts,
        "Palette off",
        info.paletteOffset + " (0x" + C.hexOffset(info.paletteOffset) + ")",
        offset + info.paletteOffset,
        1
      );
      addFact(
        facts,
        "Palette range",
        "0x" + C.hexOffset(info.paletteAbs) + "–0x" + C.hexOffset(info.paletteEnd - 1) + " · " + info.paletteBytes + " B"
      );
      addFact(
        facts,
        "Data off",
        info.dataOffset + " (0x" + C.hexOffset(info.dataOffset) + ")",
        offset + info.dataOffset,
        1
      );
      addFact(
        facts,
        "Data range",
        "0x" + C.hexOffset(info.dataAbs) + "–0x" + C.hexOffset(info.dataEnd - 1) + " · " + fmt(info.dataBytes) + " B"
      );
      addFact(facts, "Block size", fmt(info.blockBytes) + " B");
      addFact(facts, "Block end", "0x" + C.hexOffset(info.endAbs) + (info.endAbs === BANK ? " (bank end)" : ""));
      addFact(facts, "Reserved", String(info.reserved));

      var rgba = C.decodeTexPolyRGBA(bankView, info, shade);
      drawPreview(dom.texPolyPreview, info.width, info.height, rgba);
      dom.texPolyPreview.setAttribute(
        "aria-label",
        "TEXPOLY preview: " + info.width + " by " + info.height + ", " + info.bpp + " bpp, shade " + shade
      );
      dom.texCaption.textContent =
        info.width + "×" + info.height + " · " + info.bpp + " bpp · shade " + shade + " (×" + factor + "/256)";
      renderPalette(dom.texPalette, bankView, info.paletteAbs, info.colors, shade, 3);

      var notes = info.notes.slice();
      if (beyond > 0) {
        notes.push(
          "Block nominal end 0x" +
            C.hexOffset(info.endAbs) +
            " is past the bank's stored length 0x" +
            C.hexOffset(used) +
            "; those bytes are zero in the trimmed bank and still inside the 64 KB bank."
        );
      }
      renderNotes(dom.texNotes, notes);
      dom.texLabel.disabled = false;
      dom.texLabel.value = state.labels[labelKey(state.bank, offset)] || "";
      dom.texLabel.dataset.key = labelKey(state.bank, offset);
      dom.btnTexJump.disabled = false;
      dom.btnTexExtract.disabled = false;
      dom.btnTexCopyIpt.disabled = false;
    } else {
      dom.texStatus.className = "verdict bad";
      dom.texStatus.textContent = "Invalid TEXPOLY header at 0x" + C.hexOffset(offset) + ": " + info.reason;
      addFact(facts, "Offset", "0x" + C.hexOffset(offset) + " (" + offset + ")");
      if (headerFits) {
        addFact(facts, "Header", C.bytesToHex(bankView.subarray(offset, offset + 8)));
        addFact(facts, "Byte 0", info.modeRaw + " → mode " + info.mode + " (byte0 & 3)");
        addFact(facts, "log2 width", String(info.logW));
        addFact(facts, "log2 height", String(info.logH));
        addFact(facts, "Reserved", String(info.reserved));
        addFact(facts, "Palette off", String(info.paletteOffset));
        addFact(facts, "Data off", String(info.dataOffset));
      } else {
        addFact(facts, "Available bytes", String(Math.max(0, BANK - offset)) + " (need 8 for the header)");
      }
      drawEmptyPreview(dom.texPolyPreview, "invalid header");
      dom.texPolyPreview.setAttribute("aria-label", "TEXPOLY preview: invalid header at offset " + offset);
      dom.texCaption.textContent = "No valid texture at this offset";
      dom.texPalette.textContent = "";
      renderNotes(dom.texNotes, info.notes || []);
      dom.texLabel.disabled = true;
      dom.texLabel.value = "";
      dom.texLabel.dataset.key = "";
      dom.btnTexJump.disabled = !headerFits;
      dom.btnTexExtract.disabled = true;
      dom.btnTexCopyIpt.disabled = true;
    }
    highlightScanActive();
  }

  function inspectTxCol() {
    var bankView = getBankView();
    var offset = clampInt(state.txOffset, 0, 65535);
    var info = C.parseTxColRaw(bankView, offset);
    state.txInfo = info;
    var shade = clampInt(+dom.txShade.value, 0, 7);
    var factor = C.shadeFactor(shade);
    dom.txShadeLabel.textContent = String(shade);
    dom.txShadeFactor.textContent = "×" + factor + "/256";
    var used = state.used[state.bank];
    var facts = dom.txFacts;
    facts.textContent = "";
    if (info.valid) {
      dom.txStatus.className = "verdict good";
      dom.txStatus.textContent =
        "Raw 176-byte block at 0x" + C.hexOffset(offset) + " (48-byte RGB palette + 128-byte 4bpp pixel data)";
      addFact(facts, "Offset", "0x" + C.hexOffset(offset) + " (" + offset + ")");
      addFact(
        facts,
        "Palette",
        "0x" + C.hexOffset(offset) + "–0x" + C.hexOffset(offset + 47) + " · 48 B",
        offset,
        48
      );
      addFact(
        facts,
        "Pixels",
        "0x" + C.hexOffset(offset + 48) + "–0x" + C.hexOffset(offset + 175) + " · 128 B",
        offset + 48,
        128
      );
      addFact(facts, "Block end", "0x" + C.hexOffset(offset + 176));
      addFact(facts, "Pixel order", "4bpp, high nibble left");
      var rgba = C.decodeTxColRGBA(bankView, offset, shade);
      drawPreview(dom.txColPreview, 16, 16, rgba);
      dom.txColPreview.setAttribute("aria-label", "TXCOL preview: 16 by 16, shade " + shade + ", offset " + offset);
      renderPalette(dom.txPalette, bankView, offset, 16, shade, 3);
      var notes = [];
      if (offset + 176 > used) {
        notes.push(
          "Block end 0x" +
            C.hexOffset(offset + 176) +
            " is past the bank's stored length 0x" +
            C.hexOffset(used) +
            "; missing bytes are zero-padded. Copy the full 176 bytes to RAM before TXCOL."
        );
      }
      if (C.isAllZero(bankView, offset, offset + 176)) {
        notes.push("All 176 bytes are zero — the palette and all pixels are black.");
      }
      renderNotes(dom.txNotes, notes);
      dom.btnTxJump.disabled = false;
      dom.btnTxCopyIpt.disabled = false;
    } else {
      dom.txStatus.className = "verdict bad";
      dom.txStatus.textContent = "Invalid TXCOL block: " + info.reason;
      addFact(facts, "Offset", "0x" + C.hexOffset(offset) + " (" + offset + ")");
      addFact(facts, "Available bytes", String(Math.max(0, BANK - offset)) + " (need 176)");
      drawEmptyPreview(dom.txColPreview, "block does not fit");
      dom.txColPreview.setAttribute("aria-label", "TXCOL preview: block does not fit in bank");
      dom.txPalette.textContent = "";
      renderNotes(dom.txNotes, []);
      dom.btnTxJump.disabled = true;
      dom.btnTxCopyIpt.disabled = true;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Bscript snippet                                                     */
  /* ------------------------------------------------------------------ */

  function updateSnippet() {
    var ram = C.parseNumber(dom.ramAddr.value);
    var mode = dom.snippetMode.value;
    var useSel = state.selLen > 0;
    var offset = useSel ? state.selStart : 0;
    var length = useSel ? state.selLen : BANK;
    dom.snippetWarnings.textContent = "";
    dom.snippetWarnings.hidden = true;
    if (ram == null || ram > 65535) {
      dom.snippetOutput.textContent = "; Enter a valid RAM address (0..65535, decimal or 0x hex).";
      return;
    }
    try {
      var res = C.buildRomCopyBscript({ mode: mode, bank: state.bank, offset: offset, length: length, ramAddress: ram });
      var prefix = useSel ? "" : "; No selection: using the whole bank (0x0000..0xFFFF, 65536 bytes).\n";
      dom.snippetOutput.textContent = prefix + res.code;
      if (res.warnings.length) {
        dom.snippetWarnings.hidden = false;
        for (var i = 0; i < res.warnings.length; i++) {
          var d = document.createElement("div");
          d.textContent = "⚠ " + res.warnings[i];
          dom.snippetWarnings.appendChild(d);
        }
      }
    } catch (err) {
      dom.snippetOutput.textContent = "; " + err.message;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Hex operations                                                      */
  /* ------------------------------------------------------------------ */

  function copySelection() {
    if (!state.selLen) {
      setStatus("Select bytes first.", "err");
      return;
    }
    var bytes = getBankView().subarray(state.selStart, state.selStart + state.selLen);
    var format = dom.copyFormat.value;
    var text;
    if (format === "hex") text = C.bytesToHex(bytes);
    else if (format === "base64") text = C.bytesToBase64(bytes);
    else if (format === "decimal") text = C.bytesToDecimal(bytes);
    else if (format === "c") text = C.bytesToCArray(bytes);
    else text = C.bytesToAsciiString(bytes);
    copyText(text, fmt(state.selLen) + " byte(s) as " + format + " from 0x" + C.hexOffset(state.selStart));
  }

  function fillSelection() {
    if (!state.selLen) {
      setStatus("Select bytes first (click or drag in the hex view).", "err");
      return;
    }
    var v = C.parseByteValue(dom.fillByte.value);
    if (v == null) {
      setStatus("Fill byte must be 1–2 hex digits (00–ff).", "err");
      dom.fillByte.focus();
      return;
    }
    var bytes = new Uint8Array(state.selLen);
    bytes.fill(v);
    var changed = applyEdit(
      state.bank,
      state.selStart,
      bytes,
      "Fill " + fmt(state.selLen) + " bytes at 0x" + C.hexOffset(state.selStart) + " with 0x" + C.hexByte(v)
    );
    setStatus(
      changed
        ? "Filled " + fmt(state.selLen) + " byte(s) at 0x" + C.hexOffset(state.selStart) + " with 0x" + C.hexByte(v) + "."
        : "Selection already contains 0x" + C.hexByte(v) + ".",
      changed ? "ok" : "info"
    );
  }

  function zeroSelection() {
    if (!state.selLen) {
      setStatus("Select bytes first (click or drag in the hex view).", "err");
      return;
    }
    var bytes = new Uint8Array(state.selLen);
    var changed = applyEdit(
      state.bank,
      state.selStart,
      bytes,
      "Zero " + fmt(state.selLen) + " bytes at 0x" + C.hexOffset(state.selStart)
    );
    setStatus(
      changed
        ? "Zeroed " + fmt(state.selLen) + " byte(s) at 0x" + C.hexOffset(state.selStart) + "."
        : "Selection is already all zeros.",
      changed ? "ok" : "info"
    );
  }

  function pasteIntoRom() {
    var text = dom.pasteInput.value;
    if (!text.trim()) {
      setStatus("Paste something first: hex, Base64 or ASCII.", "err");
      dom.pasteInput.focus();
      return;
    }
    var bytes;
    try {
      bytes = C.decodeByteInput(text, dom.pasteMode.value);
    } catch (err) {
      setStatus("Paste failed: " + err.message, "err");
      return;
    }
    if (!bytes.length) {
      setStatus("Paste produced 0 bytes.", "err");
      return;
    }
    var start = state.selLen > 0 ? state.selStart : state.active;
    var fit = Math.min(bytes.length, BANK - start);
    if (fit <= 0) {
      setStatus("No room to paste at 0x" + C.hexOffset(start) + ".", "err");
      return;
    }
    var payload = bytes.slice(0, fit);
    var changed = applyEdit(state.bank, start, payload, "Paste " + fmt(fit) + " bytes at 0x" + C.hexOffset(start));
    selectRange(start, fit, { active: start, reveal: true, focus: false, follow: true });
    updateEditInputsFromActive(true);
    setStatus(
      "Pasted " +
        fmt(fit) +
        " byte(s) at 0x" +
        C.hexOffset(start) +
        " (" +
        dom.pasteMode.value +
        (fit < bytes.length ? ", " + fmt(bytes.length - fit) + " byte(s) truncated at bank end" : "") +
        ")." +
        (changed ? "" : " Bytes were unchanged."),
      "ok"
    );
  }

  function doSearch(dir) {
    var q = dom.searchInput.value;
    var mode = dom.searchMode.value;
    var needle;
    try {
      if (mode === "hex") needle = C.hexToBytes(q);
      else needle = C.asciiToBytes(q);
    } catch (err) {
      setStatus("Search: " + err.message, "err");
      return;
    }
    if (!needle.length) {
      setStatus("Enter something to search for.", "err");
      dom.searchInput.focus();
      return;
    }
    var wrap = dom.searchWrap.checked;
    var bankView = getBankView();
    var start;
    if (dir > 0) start = state.selLen > 0 ? state.selStart + state.selLen : 0;
    else start = state.selLen > 0 ? state.selStart - 1 : bankView.length - needle.length;
    var res = C.findBytes(bankView, needle, start, dir, { wrap: wrap });
    var label = mode === "hex" ? C.bytesToHex(needle) : JSON.stringify(q);
    if (res.index < 0) {
      setStatus(
        "Search: " + label + " not found in bank " + state.bank + (wrap ? "." : " (wrap search is off)."),
        "warn"
      );
      return;
    }
    selectRange(res.index, needle.length, { active: res.index, reveal: true, focus: true, follow: true });
    revealActiveCell();
    setStatus(
      "Found " +
        label +
        " at 0x" +
        C.hexOffset(res.index) +
        " (" +
        fmt(needle.length) +
        " byte" +
        (needle.length === 1 ? "" : "s") +
        ")" +
        (res.wrapped ? " — wrapped to start of bank." : "."),
      "ok"
    );
  }

  function doGoto() {
    var off = C.parseNumber(dom.gotoOffset.value);
    if (off == null || off > 65535) {
      setStatus("Go to: enter an offset 0–65535 as decimal or 0x hex (for example 0x0100 or 256).", "err");
      dom.gotoOffset.focus();
      return;
    }
    selectRange(off, 1, { active: off, reveal: true, focus: true, follow: true });
    revealActiveCell();
    setStatus("Moved to 0x" + C.hexOffset(off) + " (" + off + ") in bank " + state.bank + ".", "info");
  }

  /* ------------------------------------------------------------------ */
  /* BSROM / raw import & export                                         */
  /* ------------------------------------------------------------------ */

  function showWarnings(warnings) {
    if (!warnings || !warnings.length) return;
    var lines = ["Warnings:"];
    for (var i = 0; i < warnings.length; i++) lines.push("• " + warnings[i]);
    setFileMessage(lines.join("\n"), "warn");
  }

  function importBsromText(text, name, opts) {
    opts = opts || {};
    clearFileMessage();
    var parsed;
    try {
      parsed = C.parseBsrom(text);
    } catch (err) {
      var msg = "BSROM " + (opts.merge ? "merge" : "import") + " failed for " + name + ": " + err.message;
      fileError(msg);
      return false;
    }
    var summary = C.bsromSummary(parsed.rom);
    var kind = parsed.legacy ? "legacy bit text" : "BSROM 1";
    if (opts.merge) {
      if (summary.bankCount === 0) {
        var none = name + ": no non-empty banks to merge.";
        setFileMessage(none, "warn");
        setStatus(none, "warn");
        return false;
      }
      var bankList =
        summary.banks
          .slice(0, 8)
          .map(function (b) {
            return b.bank;
          })
          .join(", ") + (summary.banks.length > 8 ? ", …" : "");
      var okMerge = confirm(
        'Merge ' +
          kind +
          ' from "' +
          name +
          '" into the current ROM?\n\n' +
          "Non-empty banks in the file: " +
          bankList +
          " (" +
          summary.bankCount +
          ").\n" +
          "Only non-zero bytes from the file are overlaid; existing bytes elsewhere are kept."
      );
      if (!okMerge) {
        setStatus("Merge cancelled.", "info");
        return false;
      }
      var next = state.rom.slice();
      var res = C.mergeRomInto(next, parsed.rom);
      if (res.bytesWritten === 0) {
        setStatus("Merge from " + name + ": no bytes changed (the current ROM already contains those values).", "info");
        return false;
      }
      pushHistory({
        type: "rom",
        before: state.rom,
        after: next,
        label: "Merge " + name,
        beforeBank: state.bank,
        afterBank: state.bank
      });
      state.rom = next;
      markDirty();
      recomputeUsage();
      refreshAllViews();
      showWarnings(parsed.warnings);
      setStatus(
        "Merged " +
          name +
          ": " +
          fmt(res.bytesWritten) +
          " byte(s) written across " +
          res.banksTouched +
          " bank(s) (" +
          fmt(res.bytesOverwritten) +
          " overwritten, " +
          fmt(res.bytesAdded) +
          " added).",
        "ok"
      );
      return true;
    }

    if (state.totalUsed > 0 || state.dirty) {
      var okReplace = confirm(
        'Replace the entire 16 MB ROM with "' +
          name +
          '"?\n\n' +
          "Current ROM: " +
          fmt(state.totalUsed) +
          " used byte(s) in " +
          countNonEmpty() +
          " bank(s).\n" +
          "Undo (Ctrl+Z) can restore the previous image during this session."
      );
      if (!okReplace) {
        setStatus("Import cancelled.", "info");
        return false;
      }
    }
    pushHistory({
      type: "rom",
      before: state.rom,
      after: parsed.rom,
      label: "Import " + name,
      beforeBank: state.bank,
      afterBank: 0
    });
    state.rom = parsed.rom;
    markDirty();
    recomputeUsage();
    resetViewState(0);
    showWarnings(parsed.warnings);
    var extra = parsed.legacy
      ? "legacy bit text (" + fmt(parsed.bitCount) + " bits)"
      : kind + " with " + parsed.sections.length + " bank section(s)";
    setStatus(
      "Imported " +
        name +
        ": " +
        extra +
        ", " +
        summary.bankCount +
        " non-empty bank(s), " +
        fmt(summary.usedBytes) +
        " byte(s) used." +
        (parsed.warnings.length ? " See warnings." : ""),
      "ok"
    );
    return true;
  }

  function countNonEmpty() {
    var n = 0;
    for (var b = 0; b < NBANKS; b++) if (state.used[b] > 0) n++;
    return n;
  }

  function importRawBytes(bytes, name) {
    clearFileMessage();
    if (!bytes || !bytes.length) {
      fileError('Raw import failed: "' + name + '" is empty.');
      return false;
    }
    var off = C.parseNumber(dom.rawOffset.value);
    if (off == null || off > 65535) {
      var offMsg = "Raw import offset must be 0–65535 (decimal or 0x hex).";
      fileError(offMsg);
      dom.rawOffset.focus();
      return false;
    }
    var fit = Math.min(bytes.length, BANK - off);
    var truncated = bytes.length - fit;
    if (fit <= 0) {
      fileError("Raw import failed: offset 0x" + C.hexOffset(off) + " leaves no room in the bank.");
      return false;
    }
    var bankView = getBankView();
    var changedCount = 0;
    var nonZeroOverwritten = 0;
    for (var i = 0; i < fit; i++) {
      if (bankView[off + i] !== bytes[i]) {
        changedCount++;
        if (bankView[off + i] !== 0) nonZeroOverwritten++;
      }
    }
    var lines = [
      'Import "' + name + '" (' + fmt(bytes.length) + " bytes) into bank " + state.bank + " at offset 0x" + C.hexOffset(off) + " (" + off + ")?",
      "",
      fmt(fit) + " byte(s) will be written; " + fmt(changedCount) + " existing byte(s) change (" + fmt(nonZeroOverwritten) + " currently non-zero)."
    ];
    if (truncated > 0) lines.push(fmt(truncated) + " byte(s) past the 64 KB bank end will be dropped.");
    if (changedCount > 0 && !confirm(lines.join("\n"))) {
      setStatus("Raw import cancelled.", "info");
      return false;
    }
    var payload = bytes.slice(0, fit);
    var changed = applyEdit(
      state.bank,
      off,
      payload,
      "Import raw " + name + " (" + fmt(fit) + " B at 0x" + C.hexOffset(off) + ")"
    );
    selectRange(off, fit, { active: off, reveal: true, focus: false, follow: true });
    updateEditInputsFromActive(true);
    setStatus(
      changed
        ? "Imported " +
            fmt(fit) +
            " byte(s) from " +
            name +
            " into bank " +
            state.bank +
            " at 0x" +
            C.hexOffset(off) +
            (truncated ? "; " + fmt(truncated) + " byte(s) dropped past bank end" : "") +
            "."
        : "Raw import: bytes were already identical.",
      changed ? "ok" : "info"
    );
    return true;
  }

  function exportBsromDownload() {
    var text = C.exportBsrom(state.rom);
    var s = C.bsromSummary(state.rom);
    downloadText(text, "bssembler-rom.bsrom");
    setStatus(
      "Downloaded bssembler-rom.bsrom: " + s.bankCount + " non-empty bank(s), " + fmt(s.usedBytes) + " used byte(s).",
      "ok"
    );
  }

  function copyBsromText() {
    var text = C.exportBsrom(state.rom);
    var s = C.bsromSummary(state.rom);
    copyText(text, "BSROM 1 text (" + fmt(s.usedBytes) + " bytes in " + s.bankCount + " bank(s))");
  }

  function exportBankBsromDownload() {
    var bank = state.bank;
    if (state.used[bank] === 0) {
      var msg = "Bank " + bank + " is empty — nothing to export as .bsrom.";
      setFileMessage(msg, "warn");
      setStatus(msg, "warn");
      return;
    }
    var text = C.exportBsrom(state.rom, { banks: [bank] });
    var filename = "bank-" + String(bank).padStart(3, "0") + ".bsrom";
    downloadText(text, filename);
    setStatus("Downloaded " + filename + " (" + fmt(state.used[bank]) + " used byte(s)).", "ok");
  }

  function exportBankRaw() {
    var bank = state.bank;
    var len = state.used[bank];
    if (len === 0) {
      var msg = "Bank " + bank + " is empty — nothing to export as .bin.";
      setFileMessage(msg, "warn");
      setStatus(msg, "warn");
      return;
    }
    var bytes = getBankView().slice(0, len);
    var filename = "bank-" + String(bank).padStart(3, "0") + ".bin";
    downloadBytes(bytes, filename);
    setStatus(
      "Downloaded " +
        filename +
        ": " +
        fmt(len) +
        " byte(s) (0x0000–0x" +
        C.hexOffset(len - 1) +
        "; trailing zeros trimmed).",
      "ok"
    );
  }

  function exportSelRaw() {
    if (!state.selLen) {
      setStatus("Select bytes first.", "err");
      return;
    }
    var bytes = getBankView().slice(state.selStart, state.selStart + state.selLen);
    var filename = "bank" + state.bank + "_0x" + C.hexOffset(state.selStart) + "_" + state.selLen + "b.bin";
    downloadBytes(bytes, filename);
    setStatus("Downloaded " + filename + " (" + fmt(state.selLen) + " byte(s)).", "ok");
  }

  function refreshBsromPreview() {
    if (!state.previewOpen) return;
    var text = C.exportBsrom(state.rom);
    var s = C.bsromSummary(state.rom);
    dom.bsromOutput.value = text;
    dom.bsromPreviewSize.textContent =
      fmt(s.bankCount) + " non-empty bank(s) · " + fmt(s.usedBytes) + " used bytes · " + fmt(text.length) + " chars";
    state.previewStale = false;
  }

  function toggleBsromPreview() {
    if (state.previewOpen) {
      if (state.previewStale) {
        refreshBsromPreview();
        return;
      }
      state.previewOpen = false;
      dom.bsromPreview.hidden = true;
      dom.btnPreviewBsrom.setAttribute("aria-expanded", "false");
      dom.btnPreviewBsrom.textContent = "Preview text";
      return;
    }
    state.previewOpen = true;
    dom.bsromPreview.hidden = false;
    dom.btnPreviewBsrom.setAttribute("aria-expanded", "true");
    dom.btnPreviewBsrom.textContent = "Hide preview";
    refreshBsromPreview();
  }

  function extractTexBlock() {
    var info = state.texInfo;
    if (!info || !info.valid) return;
    var bytes = getBankView().slice(info.offset, info.offset + info.blockBytes);
    var filename = "tex_b" + state.bank + "_0x" + C.hexOffset(info.offset) + "_" + info.width + "x" + info.height + "_" + info.bpp + "bpp.bin";
    downloadBytes(bytes, filename);
    setStatus(
      "Downloaded " + filename + " (" + fmt(bytes.length) + " byte(s); nominal block 0x" + C.hexOffset(info.offset) + "–0x" + C.hexOffset(info.endAbs - 1) + ").",
      "ok"
    );
  }

  function copyTexIptSnippet() {
    var info = state.texInfo;
    if (!info || !info.valid) return;
    var ram = C.parseNumber(dom.ramAddr.value);
    if (ram == null || ram > 65535) {
      setStatus("Enter a valid RAM address (0..65535) first.", "err");
      dom.ramAddr.focus();
      return;
    }
    try {
      var res = C.buildRomCopyBscript({ mode: "ipt16", bank: state.bank, offset: info.offset, length: info.blockBytes, ramAddress: ram });
      var text = res.code + "\n; then: texpoly(triangleCount, vertexAddr, " + info.offset + "u16, shade)";
      copyText(text, "TEXPOLY block IPT16 snippet (" + fmt(info.blockBytes) + " bytes)");
    } catch (err) {
      setStatus("Cannot build snippet: " + err.message, "err");
    }
  }

  function copyTxColIptSnippet() {
    var info = state.txInfo;
    if (!info || !info.valid) return;
    var ram = C.parseNumber(dom.ramAddr.value);
    if (ram == null || ram > 65535) {
      setStatus("Enter a valid RAM address (0..65535) first.", "err");
      dom.ramAddr.focus();
      return;
    }
    try {
      var res = C.buildRomCopyBscript({ mode: "ipt16", bank: state.bank, offset: state.txOffset, length: 176, ramAddress: ram });
      var text = res.code + "\n; then: txcol(x, y0, y1, w, u, " + ram + "u16, shade)";
      copyText(text, "TXCOL IPT16 snippet (176 bytes)");
    } catch (err) {
      setStatus("Cannot build snippet: " + err.message, "err");
    }
  }

  function clearBank() {
    var bank = state.bank;
    if (state.used[bank] === 0) {
      setStatus("Bank " + bank + " is already empty.", "info");
      return;
    }
    if (!confirm("Clear bank " + bank + " (zero all 65,536 bytes)?\n\nUndo (Ctrl+Z) can restore it during this session.")) {
      setStatus("Clear bank cancelled.", "info");
      return;
    }
    var bytes = new Uint8Array(BANK);
    applyEdit(bank, 0, bytes, "Clear bank " + bank);
    setStatus("Cleared bank " + bank + " (all 65,536 bytes zeroed). Undo restores it.", "ok");
  }

  function newRom() {
    if (state.totalUsed > 0 || state.dirty) {
      if (
        !confirm(
          "Start a new empty 16 MB ROM?\n\nCurrent ROM: " +
            fmt(state.totalUsed) +
            " used byte(s) in " +
            countNonEmpty() +
            " bank(s).\nUndo (Ctrl+Z) can restore the previous image during this session."
        )
      ) {
        setStatus("New ROM cancelled.", "info");
        return;
      }
    }
    var zeros = new Uint8Array(C.ROM_SIZE);
    pushHistory({
      type: "rom",
      before: state.rom,
      after: zeros,
      label: "New ROM",
      beforeBank: state.bank,
      afterBank: 0
    });
    state.rom = zeros;
    setClean();
    recomputeUsage();
    resetViewState(0);
    clearFileMessage();
    setStatus("Started a new empty 16 MB ROM. Undo restores the previous image.", "ok");
  }

  /* ------------------------------------------------------------------ */
  /* File input / drag & drop                                            */
  /* ------------------------------------------------------------------ */

  function onBsromFileChosen(merge, input) {
    var f = input.files && input.files[0];
    input.value = "";
    if (!f) return;
    readFileText(f).then(
      function (text) {
        importBsromText(text, f.name || "file", { merge: merge });
      },
      function (err) {
        fileError('Could not read "' + (f.name || "file") + '": ' + err.message);
      }
    );
  }

  function onRawFileChosen(input) {
    var f = input.files && input.files[0];
    input.value = "";
    if (!f) return;
    readFileBytes(f).then(
      function (bytes) {
        importRawBytes(bytes, f.name || "file");
      },
      function (err) {
        fileError('Could not read "' + (f.name || "file") + '": ' + err.message);
      }
    );
  }

  function handleDroppedFile(f) {
    if (!f) return;
    var name = f.name || "dropped-file";
    var lower = name.toLowerCase();
    var isText = /\.(bsrom|txt|bits)$/.test(lower) || (f.type && f.type.indexOf("text/") === 0);
    if (isText) {
      readFileText(f).then(
        function (text) {
          importBsromText(text, name, { merge: false });
        },
        function (err) {
          fileError('Could not read "' + name + '": ' + err.message);
        }
      );
    } else {
      readFileBytes(f).then(
        function (bytes) {
          importRawBytes(bytes, name);
        },
        function (err) {
          fileError('Could not read "' + name + '": ' + err.message);
        }
      );
    }
  }

  /* ------------------------------------------------------------------ */
  /* Event wiring                                                        */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    /* Top bar */
    dom.btnUndo.addEventListener("click", undo);
    dom.btnRedo.addEventListener("click", redo);
    dom.btnNewRom.addEventListener("click", newRom);

    /* Bank navigation */
    dom.bankPrev.addEventListener("click", function () {
      switchBank((state.bank + 255) % 256);
    });
    dom.bankNext.addEventListener("click", function () {
      switchBank((state.bank + 1) % 256);
    });
    dom.bankGo.addEventListener("click", goToBankInput);
    dom.bankInput.addEventListener("change", goToBankInput);
    dom.bankInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        goToBankInput();
      }
    });
    dom.bankMap.addEventListener("click", function (e) {
      var c = e.target.closest ? e.target.closest(".bank-cell") : null;
      if (c) switchBank(+c.dataset.bank);
    });
    dom.nonEmptyList.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest(".bank-item") : null;
      if (b) switchBank(+b.dataset.bank);
    });

    /* Files */
    dom.btnImportBsrom.addEventListener("click", function () {
      dom.fileBsromImport.click();
    });
    dom.btnMergeBsrom.addEventListener("click", function () {
      dom.fileBsromMerge.click();
    });
    dom.fileBsromImport.addEventListener("change", function () {
      onBsromFileChosen(false, dom.fileBsromImport);
    });
    dom.fileBsromMerge.addEventListener("change", function () {
      onBsromFileChosen(true, dom.fileBsromMerge);
    });
    dom.btnExportBsrom.addEventListener("click", exportBsromDownload);
    dom.btnCopyBsrom.addEventListener("click", copyBsromText);
    dom.btnExportBankBsrom.addEventListener("click", exportBankBsromDownload);
    dom.btnPreviewBsrom.addEventListener("click", toggleBsromPreview);
    dom.btnCopyBsromPreview.addEventListener("click", function () {
      var text = C.exportBsrom(state.rom);
      copyText(text, "BSROM 1 preview text");
    });
    dom.btnDownloadBsromPreview.addEventListener("click", exportBsromDownload);
    dom.btnImportRaw.addEventListener("click", function () {
      dom.fileRawImport.click();
    });
    dom.fileRawImport.addEventListener("change", function () {
      onRawFileChosen(dom.fileRawImport);
    });
    dom.btnExportBankRaw.addEventListener("click", exportBankRaw);
    dom.btnExportSelRaw.addEventListener("click", exportSelRaw);
    dom.btnClearBank.addEventListener("click", clearBank);

    /* Hex page controls */
    dom.pageSize.addEventListener("change", function () {
      setPageSize(parseInt(dom.pageSize.value, 10));
    });
    dom.pageFirst.addEventListener("click", function () {
      goToPage(0, { scrollTop: true });
    });
    dom.pagePrev.addEventListener("click", function () {
      goToPage(state.page - 1, { scrollTop: true });
    });
    dom.pageNext.addEventListener("click", function () {
      goToPage(state.page + 1, { scrollTop: true });
    });
    dom.pageLast.addEventListener("click", function () {
      goToPage(BANK / state.pageSize - 1, { scrollTop: true });
    });

    dom.gotoForm.addEventListener("submit", function (e) {
      e.preventDefault();
      doGoto();
    });
    dom.searchForm.addEventListener("submit", function (e) {
      e.preventDefault();
      doSearch(1);
    });
    dom.searchPrev.addEventListener("click", function () {
      doSearch(-1);
    });

    /* Hex grid mouse */
    dom.hexRows.addEventListener("mousedown", function (e) {
      if (e.button !== 0) return;
      var t = e.target;
      if (t && t.tagName === "INPUT") return;
      var cell = t && t.closest ? t.closest("[data-off]") : null;
      if (!cell) return;
      e.preventDefault();
      var addr = +cell.dataset.off;
      var type = cell.classList.contains("asc") ? "ascii" : "hex";
      if (e.detail >= 2) {
        if (!(state.selLen > 0 && addr >= state.selStart && addr < state.selStart + state.selLen)) {
          state.anchor = addr;
          state.selStart = addr;
          state.selLen = 1;
          state.active = addr;
          applySelectionStyles();
          updateSelectionUI();
          updateEditInputsFromActive();
        } else {
          state.active = addr;
          state.anchor = addr;
          applySelectionStyles();
          updateEditInputsFromActive();
        }
        openInlineEdit(addr, type);
        return;
      }
      if (state.inlineEdit) commitInlineEdit(false);
      if (e.shiftKey) {
        dragSelectTo(addr, false);
      } else {
        state.anchor = addr;
        dragSelectTo(addr, false);
      }
      state.dragging = true;
      focusActiveCell();
      syncTexOffsetToSelection();
    });
    dom.hexRows.addEventListener("mouseover", function (e) {
      if (!state.dragging) return;
      if (e.buttons !== undefined && (e.buttons & 1) === 0) {
        state.dragging = false;
        return;
      }
      var t = e.target;
      if (t && t.tagName === "INPUT") return;
      var cell = t && t.closest ? t.closest("[data-off]") : null;
      if (!cell) return;
      var addr = +cell.dataset.off;
      if (addr === state.active) return;
      dragSelectTo(addr, false);
    });
    window.addEventListener("mouseup", function () {
      if (!state.dragging) return;
      state.dragging = false;
      syncTexOffsetToSelection();
    });
    dom.hexRows.addEventListener("keydown", function (e) {
      var t = e.target;
      if (t && t.tagName === "INPUT") return;
      var cell = t && t.closest ? t.closest("[data-off]") : null;
      if (!cell) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      var addr = state.active;
      var extend = e.shiftKey;
      var handled = true;
      switch (e.key) {
        case "ArrowLeft":
          moveActive(addr - 1, extend);
          break;
        case "ArrowRight":
          moveActive(addr + 1, extend);
          break;
        case "ArrowUp":
          moveActive(addr - 16, extend);
          break;
        case "ArrowDown":
          moveActive(addr + 16, extend);
          break;
        case "Home":
          moveActive(addr & ~15, extend);
          break;
        case "End":
          moveActive((addr & ~15) + 15, extend);
          break;
        case "PageUp":
          moveActive(Math.max(0, addr - state.pageSize), extend);
          break;
        case "PageDown":
          moveActive(Math.min(65535, addr + state.pageSize), extend);
          break;
        case "Enter":
        case "F2":
          e.preventDefault();
          openInlineEdit(state.active, "hex");
          return;
        default:
          if (/^[0-9a-fA-F]$/.test(e.key)) {
            e.preventDefault();
            openInlineEdit(state.active, "hex", e.key.toLowerCase());
            return;
          }
          handled = false;
      }
      if (handled) e.preventDefault();
    });

    /* Edit form */
    dom.btnApplyByte.addEventListener("click", applyEditForm);
    dom.editOffset.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        applyEditForm();
      } else if (e.key === "Escape") {
        updateEditInputsFromActive(true);
      }
    });
    dom.editHex.addEventListener("input", function () {
      dom.editHex.value = dom.editHex.value.replace(/[^0-9a-fA-F]/g, "").slice(0, 2).toLowerCase();
      if (/^[0-9a-fA-F]{1,2}$/.test(dom.editHex.value)) {
        var v = parseInt(dom.editHex.value, 16);
        dom.editAscii.value = asciiDisplay(v);
      }
    });
    dom.editHex.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        applyEditForm();
      } else if (e.key === "Escape") {
        updateEditInputsFromActive(true);
      }
    });
    dom.editAscii.addEventListener("input", function () {
      dom.editAscii.value = dom.editAscii.value.slice(0, 1);
      if (dom.editAscii.value.length === 1) {
        dom.editHex.value = C.hexByte(dom.editAscii.value.charCodeAt(0) & 0xff);
      }
    });
    dom.editAscii.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        applyEditForm();
      } else if (e.key === "Escape") {
        updateEditInputsFromActive(true);
      }
    });

    /* Selection operations */
    dom.btnCopySel.addEventListener("click", copySelection);
    dom.btnSelectAll.addEventListener("click", selectWholeBank);
    dom.btnClearSel.addEventListener("click", clearSelection);
    dom.fillForm.addEventListener("submit", function (e) {
      e.preventDefault();
      fillSelection();
    });
    dom.btnZeroSel.addEventListener("click", zeroSelection);
    dom.btnPaste.addEventListener("click", pasteIntoRom);
    dom.pasteInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        pasteIntoRom();
      }
    });

    /* Snippet */
    dom.ramAddr.addEventListener("input", function () {
      updateSnippet();
      savePrefs();
    });
    dom.snippetMode.addEventListener("change", updateSnippet);
    dom.btnCopySnippet.addEventListener("click", function () {
      var text = dom.snippetOutput.textContent;
      if (text.indexOf("Enter a valid RAM address") !== -1) {
        setStatus("Enter a valid RAM address before copying the snippet.", "err");
        dom.ramAddr.focus();
        return;
      }
      copyText(text, "Bscript snippet");
    });

    /* TEXPOLY scan */
    dom.btnScanBank.addEventListener("click", function () {
      runScan("bank");
      inspectTexPoly();
      var n = state.scanResults.length;
      setStatus(
        "Scanned bank " +
          state.bank +
          " (" +
          (state.scanLoose ? "loose" : "tight") +
          " filter): " +
          n +
          " TEXPOLY candidate" +
          (n === 1 ? "" : "s") +
          ".",
        "info"
      );
    });
    dom.btnScanAll.addEventListener("click", function () {
      setStatus("Scanning all non-empty banks…", "info");
      setTimeout(function () {
        runScan("all");
        inspectTexPoly();
        setStatus(
          "Scanned all non-empty banks (" +
            (state.scanLoose ? "loose" : "tight") +
            " filter): " +
            state.scanResults.length +
            " TEXPOLY candidate" +
            (state.scanResults.length === 1 ? "" : "s") +
            (state.scanTruncated ? " (result limit reached)" : "") +
            ".",
          "info"
        );
      }, 20);
    });
    dom.scanLoose.addEventListener("change", function () {
      state.scanLoose = dom.scanLoose.checked;
      savePrefs();
      runScan(state.scanMode);
      inspectTexPoly();
    });
    dom.scanList.addEventListener("click", function (e) {
      var item = e.target.closest ? e.target.closest(".scan-item") : null;
      if (item) selectCandidate(+item.dataset.bank, +item.dataset.offset);
    });

    /* TEXPOLY inspector */
    dom.texpolyOffsetForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var off = C.parseNumber(dom.texpolyOffset.value);
      if (off == null || off > 65535) {
        setStatus("TEXPOLY offset must be 0–65535 (decimal or 0x hex).", "err");
        dom.texpolyOffset.focus();
        return;
      }
      state.texOffset = off;
      dom.texpolyOffset.value = "0x" + C.hexOffset(off);
      inspectTexPoly();
      setStatus("Inspected TEXPOLY header at bank " + state.bank + " offset 0x" + C.hexOffset(off) + ".", "info");
    });
    dom.texShade.addEventListener("input", inspectTexPoly);
    dom.texFacts.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-jump]") : null;
      if (b) jumpToHex(+b.dataset.jump, +(b.dataset.jumpLen || 1));
    });
    dom.texPalette.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-jump]") : null;
      if (b) jumpToHex(+b.dataset.jump, +(b.dataset.jumpLen || 3));
    });
    dom.texLabel.addEventListener("input", function () {
      var key = dom.texLabel.dataset.key;
      if (!key) return;
      var val = dom.texLabel.value.trim().slice(0, 48);
      if (val) state.labels[key] = val;
      else delete state.labels[key];
      savePrefs();
      renderScanList();
    });
    dom.btnTexJump.addEventListener("click", function () {
      var info = state.texInfo;
      var len = info && info.valid ? info.blockBytes : 1;
      jumpToHex(state.texOffset, len);
    });
    dom.btnTexExtract.addEventListener("click", extractTexBlock);
    dom.btnTexCopyIpt.addEventListener("click", copyTexIptSnippet);

    /* TXCOL inspector */
    dom.txcolOffsetForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var off = C.parseNumber(dom.txcolOffset.value);
      if (off == null || off > 65535) {
        setStatus("TXCOL offset must be 0–65535 (decimal or 0x hex).", "err");
        dom.txcolOffset.focus();
        return;
      }
      state.txOffset = off;
      dom.txcolOffset.value = "0x" + C.hexOffset(off);
      inspectTxCol();
      setStatus("Inspected TXCOL raw block at bank " + state.bank + " offset 0x" + C.hexOffset(off) + ".", "info");
    });
    dom.txShade.addEventListener("input", inspectTxCol);
    dom.txPalette.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-jump]") : null;
      if (b) jumpToHex(+b.dataset.jump, +(b.dataset.jumpLen || 3));
    });
    dom.btnTxJump.addEventListener("click", function () {
      jumpToHex(state.txOffset, 176);
    });
    dom.btnTxCopyIpt.addEventListener("click", copyTxColIptSnippet);

    /* Global keyboard shortcuts */
    document.addEventListener("keydown", function (e) {
      var t = e.target;
      var typing =
        t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (e.ctrlKey || e.metaKey) {
        var k = e.key.toLowerCase();
        if (k === "z" && !typing) {
          e.preventDefault();
          if (e.shiftKey) redo();
          else undo();
        } else if (k === "y" && !typing) {
          e.preventDefault();
          redo();
        } else if (k === "a" && !typing) {
          e.preventDefault();
          selectWholeBank();
        } else if (k === "f") {
          e.preventDefault();
          dom.searchInput.focus();
          dom.searchInput.select();
        } else if (k === "g") {
          e.preventDefault();
          dom.gotoOffset.focus();
          dom.gotoOffset.select();
        }
      }
    });

    /* Drag and drop files */
    window.addEventListener("dragenter", function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") === -1) return;
      e.preventDefault();
      state.dragDepth++;
      dom.dropOverlay.hidden = false;
    });
    window.addEventListener("dragover", function (e) {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") === -1) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("dragleave", function (e) {
      if (!e.dataTransfer) return;
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (state.dragDepth === 0) dom.dropOverlay.hidden = true;
    });
    window.addEventListener("drop", function (e) {
      if (!e.dataTransfer) return;
      e.preventDefault();
      state.dragDepth = 0;
      dom.dropOverlay.hidden = true;
      var files = e.dataTransfer.files;
      if (!files || !files.length) return;
      handleDroppedFile(files[0]);
      if (files.length > 1) setStatus("Dropped " + files.length + " files; only the first (" + files[0].name + ") was imported.", "warn");
    });

    /* Unload guard */
    window.addEventListener("beforeunload", function (e) {
      if (!state.dirty) return;
      e.preventDefault();
      e.returnValue = "";
      return "";
    });
  }

  /* ------------------------------------------------------------------ */
  /* Init                                                                */
  /* ------------------------------------------------------------------ */

  function consumeSpriteStudioHandoff() {
    if (!/[?&]handoff=1(?:&|$)/.test(window.location.search)) return false;
    var raw;
    try { raw = localStorage.getItem("bsRomEditorHandoff"); } catch (e) { return false; }
    if (!raw) return false;
    try { localStorage.removeItem("bsRomEditorHandoff"); } catch (e) { /* ignore */ }
    var payload;
    try { payload = JSON.parse(raw); } catch (e) { return false; }
    if (!payload || payload.v !== 1 || typeof payload.bsrom !== "string" || !payload.bsrom.trim()) return false;
    return importBsromText(payload.bsrom, payload.name || "Sprite & Tile Studio.bsrom", { merge: false });
  }

  function init() {
    cacheDom();
    if (!dom.romSummary) {
      document.body.textContent = "ROM Editor failed to start: page markup is missing.";
      return;
    }
    loadPrefs();
    state.pageSize = state.prefsPageSize;
    dom.pageSize.value = String(state.pageSize);
    dom.scanLoose.checked = state.scanLoose;
    dom.ramAddr.value = state.prefsRamAddr || "0x0400";
    buildHexHeader();
    initBankMap();
    bindEvents();
    recomputeUsage();
    resetViewState(0);
    setClean();
    setStatus("Ready. Import a .bsrom file, drop one on the page, or start editing bank 0.", "info");
    consumeSpriteStudioHandoff();
  }

  init();
})();
