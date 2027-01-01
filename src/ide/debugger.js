// Source-level debugger workspace. This is a presentation layer over the VM
// debug hooks exposed by emulator.js (window.BssVmDebug).
(() => {
  const $ = id => document.getElementById(id);
  const vm = window.BssVmDebug;
  if(!vm) return;

  const REASON_LABELS = {
    entry: "Paused · entry",
    breakpoint: "Paused · breakpoint",
    step: "Paused · step",
    pause: "Paused · manual",
    halt: "Paused · HALT",
    exit: "Halted · EXT",
    running: "Running",
    ready: "Ready",
    halted: "Halted",
  };
  const REASON_SHORT = {
    entry: "entry",
    breakpoint: "breakpoint",
    step: "step",
    pause: "manual",
    halt: "HALT",
    exit: "EXT",
    running: "running",
    ready: "ready",
    halted: "halted",
  };

  const state = {
    active: false,
    compileInfo: null,
    sourceLines: [],
    symbols: [],
    stats: null,
    byteToSourceLine: new Uint32Array(0),
    sourceLineToFirstAddr: new Map(),
    lineRows: new Map(),
    breakpoints: new Set(),
    tempBreakpointLine: 0,
    selectedLine: 0,
    currentLine: 0,
    currentPc: 0,
    currentReason: "ready",
    lastPause: null,
    variableFilter: "",
    variableRows: [],
    variablesEmptyEl: null,
    watches: [],
    registerCells: null,
    registerNames: [],
    memoryBase: 0,
    memoryRows: [],
    listingTab: "bssembly",
    inspectorTab: "variables",
    displayVisible: true,
    refreshRaf: 0,
    lastRefreshTime: 0,
  };

  function safeRead(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch(err) {
      return fallback;
    }
  }
  function safeWrite(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch(err) {}
  }

  function parseNumber(text) {
    const raw = String(text ?? "").trim();
    if(!raw) return null;
    if(/^0x[0-9a-f]+$/i.test(raw)) {
      const value = parseInt(raw, 16);
      return Number.isFinite(value) ? value : null;
    }
    if(/^\d+$/.test(raw)) {
      const value = parseInt(raw, 10);
      return Number.isFinite(value) ? value : null;
    }
    return null;
  }

  function hex(v, width) {
    return (v >>> 0).toString(16).toUpperCase().padStart(width, "0");
  }

  function formatSymbolValue(value, type) {
    if(type === "u16") return `${value} · 0x${hex(value, 4)}`;
    return `${value} · 0x${hex(value, 2)}`;
  }

  function readSymbolValue(sym) {
    if(sym.type === "u16") {
      if(sym.index < 1) return 0;
      const high = vm.getRegister(sym.index - 1) & 255;
      const low = vm.getRegister(sym.index) & 255;
      return ((high << 8) | low) >>> 0;
    }
    return vm.getRegister(sym.index) & 255;
  }

  function symbolLocationText(sym) {
    if(sym.type === "u16") return `r${sym.index - 1}/${sym.index} · u16`;
    return `r${sym.index} · u8`;
  }

  function buildMapping(info) {
    const origins = Array.isArray(window.__bssAssemblerByteLineOrigins)
      ? window.__bssAssemblerByteLineOrigins
      : [];
    const binaryBits = String($("binary-code").value || "").replace(/\s+/g, "");
    const byteCount = Math.floor(binaryBits.length / 8);
    const byteToSourceLine = new Uint32Array(byteCount);
    const lineMap = Array.isArray(info.bssemblyLineMap) ? info.bssemblyLineMap : [];
    for(let i = 0; i < byteCount; i++) {
      const asmLine = origins[i];
      if(asmLine === null || asmLine === undefined) continue;
      const sourceLine = lineMap[asmLine] || 0;
      if(sourceLine > 0) byteToSourceLine[i] = sourceLine;
    }
    const lineFirst = new Map();
    for(let i = 0; i < byteCount; i++) {
      const line = byteToSourceLine[i];
      if(line > 0 && !lineFirst.has(line)) lineFirst.set(line, i);
    }
    return { byteToSourceLine, lineFirst, byteCount };
  }

  function displayLineForPc(pc) {
    if(!state.byteToSourceLine.length) return 0;
    let address = Number.isFinite(pc) ? Math.max(0, Math.min(state.byteToSourceLine.length - 1, pc | 0)) : 0;
    if(state.byteToSourceLine[address]) return state.byteToSourceLine[address];
    for(let i = address; i < state.byteToSourceLine.length; i++) {
      if(state.byteToSourceLine[i]) return state.byteToSourceLine[i];
    }
    return 0;
  }

  function resolveExecutableLine(line) {
    const number = Number(line) | 0;
    if(number <= 0) return 0;
    if(state.sourceLineToFirstAddr.has(number)) return number;
    let best = 0;
    for(const candidate of state.sourceLineToFirstAddr.keys()) {
      if(candidate > number && (best === 0 || candidate < best)) best = candidate;
    }
    return best;
  }

  function normalizeLoadedBreakpoints() {
    const stored = safeRead("bsDebugger.breakpoints", []);
    const next = new Set();
    if(Array.isArray(stored)) {
      for(const raw of stored) {
        const resolved = resolveExecutableLine(raw);
        if(resolved) next.add(resolved);
      }
    }
    state.breakpoints = next;
  }

  function persistBreakpoints() {
    safeWrite("bsDebugger.breakpoints", [...state.breakpoints].sort((a, b) => a - b));
  }

  function pushBreakpointsToVm() {
    const lines = [...state.breakpoints];
    if(state.tempBreakpointLine) lines.push(state.tempBreakpointLine);
    vm.setBreakpoints(lines);
  }

  function lineRow(line) {
    return state.lineRows.get(line) || null;
  }

  function updateLineClasses() {
    for(const [line, row] of state.lineRows) {
      row.classList.toggle("has-breakpoint", state.breakpoints.has(line));
      row.classList.toggle("has-temp-breakpoint", line === state.tempBreakpointLine);
      row.classList.toggle("current-line", line === state.currentLine);
      row.classList.toggle("selected-line", line === state.selectedLine);
    }
  }

  function scrollLineIntoView(line) {
    const row = lineRow(line);
    const scroll = $("debug-source-scroll");
    if(!row || !scroll) return;
    const rowRect = row.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    if(rowRect.top < scrollRect.top || rowRect.bottom > scrollRect.bottom) {
      scroll.scrollTop += rowRect.top - scrollRect.top - Math.max(0, (scroll.clientHeight - rowRect.height) / 2);
    }
  }

  function setCurrentLine(line, pc) {
    state.currentPc = pc;
    state.currentLine = line || 0;
    updateLineClasses();
    const position = $("debug-source-position");
    const statusLine = $("debug-status-line");
    if(state.currentLine > 0) {
      const text = `Line ${state.currentLine}`;
      if(position) position.textContent = text;
      if(statusLine) statusLine.textContent = String(state.currentLine);
      scrollLineIntoView(state.currentLine);
    } else {
      if(position) position.textContent = "Line —";
      if(statusLine) statusLine.textContent = "—";
    }
  }

  function updateReason(reason) {
    state.currentReason = reason || "";
    const label = REASON_LABELS[state.currentReason] || "Paused";
    const shortLabel = REASON_SHORT[state.currentReason] || state.currentReason || "—";
    const reasonEl = $("debug-reason");
    const statusReason = $("debug-status-reason");
    if(reasonEl) reasonEl.textContent = label;
    if(statusReason) statusReason.textContent = shortLabel;
  }

  function renderSource() {
    const container = $("debug-source-scroll");
    if(!container) return;
    container.textContent = "";
    state.lineRows.clear();
    state.sourceLines = state.compileInfo ? String(state.compileInfo.source || "").split("\n") : [];
    if(!state.sourceLines.length || (state.sourceLines.length === 1 && state.sourceLines[0] === "")) {
      const empty = document.createElement("div");
      empty.className = "debug-source-empty";
      empty.textContent = "No Bscript source available. Write a program and launch Debug from the editor.";
      container.appendChild(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for(let i = 0; i < state.sourceLines.length; i++) {
      const lineNumber = i + 1;
      const row = document.createElement("div");
      row.className = "debug-source-line";
      row.dataset.line = String(lineNumber);

      const gutter = document.createElement("button");
      gutter.type = "button";
      gutter.className = "debug-gutter-btn";
      gutter.title = "Toggle breakpoint";
      gutter.setAttribute("aria-label", `Toggle breakpoint at line ${lineNumber}`);
      gutter.addEventListener("click", event => {
        event.stopPropagation();
        toggleBreakpoint(lineNumber);
      });

      const lineNo = document.createElement("span");
      lineNo.className = "debug-line-no";
      lineNo.textContent = String(lineNumber);

      const code = document.createElement("code");
      code.className = "debug-line-text";
      code.textContent = state.sourceLines[i].length ? state.sourceLines[i] : " ";

      row.append(gutter, lineNo, code);
      row.addEventListener("click", event => {
        if(event.target.closest(".debug-gutter-btn")) return;
        selectLine(lineNumber);
      });
      state.lineRows.set(lineNumber, row);
      fragment.appendChild(row);
    }
    container.appendChild(fragment);
  }

  function selectLine(line) {
    state.selectedLine = Number(line) | 0;
    updateLineClasses();
    updateTransportState();
    scrollLineIntoView(state.selectedLine);
  }

  function toggleBreakpoint(line) {
    const resolved = resolveExecutableLine(line);
    if(!resolved) {
      updateReason(state.currentReason);
      return;
    }
    if(state.breakpoints.has(resolved)) state.breakpoints.delete(resolved);
    else state.breakpoints.add(resolved);
    persistBreakpoints();
    pushBreakpointsToVm();
    updateLineClasses();
    renderBreakpointList();
  }

  function updateBreakpointList() {
    renderBreakpointList();
  }

  function renderBreakpointList() {
    const list = $("debug-breakpoints-list");
    const countEl = $("debug-breakpoint-count");
    if(!list) return;
    list.textContent = "";
    const lines = [...state.breakpoints].sort((a, b) => a - b);
    if(countEl) countEl.textContent = `${lines.length} breakpoint${lines.length === 1 ? "" : "s"}`;
    if(!lines.length) {
      const empty = document.createElement("div");
      empty.className = "debug-empty";
      empty.textContent = "No breakpoints. Click a line gutter in the source pane to add one.";
      list.appendChild(empty);
      return;
    }
    for(const line of lines) {
      const row = document.createElement("div");
      row.className = "debug-row";
      row.title = "Select this source line";
      row.addEventListener("click", () => {
        selectLine(line);
      });

      const name = document.createElement("span");
      name.className = "debug-row-name";
      name.textContent = `Line ${line}`;

      const snippet = document.createElement("span");
      snippet.className = "debug-row-meta";
      snippet.style.overflow = "hidden";
      snippet.style.textOverflow = "ellipsis";
      snippet.style.whiteSpace = "nowrap";
      snippet.style.maxWidth = "150px";
      snippet.textContent = (state.sourceLines[line - 1] || "").trim() || "(blank)";

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "debug-row-remove";
      remove.title = "Remove breakpoint";
      remove.setAttribute("aria-label", `Remove breakpoint at line ${line}`);
      remove.textContent = "×";
      remove.addEventListener("click", event => {
        event.stopPropagation();
        state.breakpoints.delete(line);
        persistBreakpoints();
        pushBreakpointsToVm();
        updateLineClasses();
        renderBreakpointList();
      });

      row.append(name, snippet, remove);
      list.appendChild(row);
    }
  }

  function buildVariablesDom() {
    const list = $("debug-variables-list");
    const countEl = $("debug-variable-count");
    if(!list) return;
    list.textContent = "";
    state.variableRows = [];
    state.variablesEmptyEl = null;
    if(!state.symbols.length) {
      const empty = document.createElement("div");
      empty.className = "debug-empty";
      empty.textContent = "No named variables in this program.";
      list.appendChild(empty);
      state.variablesEmptyEl = empty;
      if(countEl) countEl.textContent = "0";
      return;
    }
    const fragment = document.createDocumentFragment();
    for(const sym of state.symbols) {
      const row = document.createElement("div");
      row.className = "debug-row";
      row.dataset.symbol = sym.name;
      row.title = `${sym.name} (${sym.type})`;

      const name = document.createElement("span");
      name.className = "debug-row-name";
      name.textContent = sym.name;

      const meta = document.createElement("span");
      meta.className = "debug-row-meta";
      meta.textContent = symbolLocationText(sym);

      const value = document.createElement("span");
      value.className = "debug-row-value";
      value.textContent = "—";

      row.append(name, meta, value);
      fragment.appendChild(row);
      state.variableRows.push({ sym, row, name, meta, value });
    }
    const empty = document.createElement("div");
    empty.className = "debug-empty";
    empty.textContent = "No variables match this filter.";
    empty.style.display = "none";
    fragment.appendChild(empty);
    state.variablesEmptyEl = empty;
    list.appendChild(fragment);
    applyVariableFilter();
  }

  function applyVariableFilter() {
    const filter = (state.variableFilter || "").trim().toLowerCase();
    let visible = 0;
    for(const entry of state.variableRows) {
      const matches = !filter || entry.sym.name.toLowerCase().includes(filter);
      entry.row.style.display = matches ? "" : "none";
      if(matches) visible++;
    }
    const countEl = $("debug-variable-count");
    if(countEl) countEl.textContent = `${visible} / ${state.variableRows.length}`;
    if(state.variablesEmptyEl && state.variableRows.length) {
      state.variablesEmptyEl.style.display = visible === 0 ? "" : "none";
    }
  }

  function refreshVariables() {
    for(const entry of state.variableRows) {
      const value = readSymbolValue(entry.sym);
      entry.value.textContent = formatSymbolValue(value, entry.sym.type);
    }
  }

  function loadWatches() {
    const stored = safeRead("bsDebugger.watches", []);
    state.watches = Array.isArray(stored) ? stored.map(String).filter(Boolean) : [];
  }

  function persistWatches() {
    safeWrite("bsDebugger.watches", state.watches);
  }

  function renderWatchList() {
    const list = $("debug-watch-list");
    if(!list) return;
    list.textContent = "";
    state.watchRows = [];
    if(!state.watches.length) {
      const empty = document.createElement("div");
      empty.className = "debug-empty";
      empty.textContent = "No watches yet. Add a variable name, rN register, or @RAM address above.";
      list.appendChild(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for(let i = 0; i < state.watches.length; i++) {
      const raw = state.watches[i];
      const row = document.createElement("div");
      row.className = "debug-row";

      const name = document.createElement("span");
      name.className = "debug-row-name";
      name.textContent = raw;
      name.title = raw;

      const meta = document.createElement("span");
      meta.className = "debug-row-meta";

      const value = document.createElement("span");
      value.className = "debug-row-value";
      value.textContent = "—";

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "debug-row-remove";
      remove.title = "Remove watch";
      remove.setAttribute("aria-label", `Remove watch ${raw}`);
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        state.watches.splice(i, 1);
        persistWatches();
        renderWatchList();
        refreshWatches();
      });

      row.append(name, meta, value, remove);
      fragment.appendChild(row);
      state.watchRows.push({ raw, row, meta, value });
    }
    list.appendChild(fragment);
  }

  function resolveWatch(raw) {
    const text = String(raw ?? "").trim();
    if(!text) return null;
    if(text.startsWith("@")) {
      const address = parseNumber(text.slice(1));
      if(address === null) return { meta: "RAM", value: "invalid address", error: true };
      const max = vm.getRamByteCount();
      if(address < 0 || address >= max) return { meta: "RAM", value: "out of range", error: true };
      return {
        meta: `RAM 0x${hex(address, 4)}`,
        value: formatSymbolValue(vm.getMemoryByte(address), "u8"),
      };
    }
    const registerMatch = /^r(?:eg)?\s*(\d+)$/i.exec(text);
    if(registerMatch) {
      const index = Number(registerMatch[1]);
      if(index < 0 || index > 255) return { meta: "register", value: "out of range", error: true };
      return {
        meta: `register ${index}`,
        value: formatSymbolValue(vm.getRegister(index) & 255, "u8"),
      };
    }
    const sym = state.symbols.find(item => item.name === text);
    if(sym) {
      return {
        meta: symbolLocationText(sym),
        value: formatSymbolValue(readSymbolValue(sym), sym.type),
      };
    }
    return { meta: "unknown", value: "?", error: true };
  }

  function refreshWatches() {
    if(!state.watchRows) return;
    for(const row of state.watchRows) {
      const resolved = resolveWatch(row.raw);
      if(!resolved) {
        row.meta.textContent = "";
        row.value.textContent = "—";
        row.value.style.color = "";
        continue;
      }
      row.meta.textContent = resolved.meta;
      row.value.textContent = resolved.value;
      row.value.style.color = resolved.error ? "#f2a2a2" : "";
    }
  }

  function buildRegisterNames() {
    const names = Array.from({ length: 256 }, () => []);
    for(const sym of state.symbols) {
      if(sym.type === "u16") {
        if(sym.index > 0 && sym.index < 256) {
          names[sym.index - 1].push(sym.name + ".hi");
          names[sym.index].push(sym.name + ".lo");
        }
      } else if(sym.index >= 0 && sym.index < 256) {
        names[sym.index].push(sym.name);
      }
    }
    state.registerNames = names;
  }

  function buildRegistersDom() {
    const grid = $("debug-registers-grid");
    if(!grid) return;
    grid.textContent = "";
    buildRegisterNames();
    const cells = new Array(256);
    const fragment = document.createDocumentFragment();
    for(let i = 0; i < 256; i++) {
      const cell = document.createElement("div");
      cell.className = "debug-register-cell" + (state.registerNames[i].length ? " named" : "");
      cell.textContent = "00";
      fragment.appendChild(cell);
      cells[i] = cell;
    }
    grid.appendChild(fragment);
    state.registerCells = cells;
  }

  function refreshRegisters() {
    if(!state.registerCells) return;
    for(let i = 0; i < 256; i++) {
      const value = vm.getRegister(i) & 255;
      const cell = state.registerCells[i];
      cell.textContent = hex(value, 2);
      const names = state.registerNames[i];
      cell.title = `r${i} = ${value} (0x${hex(value, 2)})` + (names.length ? ` · ${names.join(", ")}` : "");
    }
  }

  function memoryPageCount() {
    return Math.max(1, Math.ceil(vm.getRamByteCount() / 256));
  }

  function clampMemoryBase(base) {
    const maxPages = memoryPageCount();
    const page = Math.max(0, Math.min(maxPages - 1, Math.floor((Number(base) || 0) / 256)));
    state.memoryBase = page * 256;
    const input = $("debug-memory-address");
    if(input) input.value = String(state.memoryBase);
  }

  function renderMemoryPage() {
    clampMemoryBase(state.memoryBase);
    const view = $("debug-memory-view");
    if(!view) return;
    view.textContent = "";
    state.memoryRows = [];
    const total = vm.getRamByteCount();
    const start = state.memoryBase;
    const end = Math.min(total, start + 256);
    const rangeEl = $("debug-memory-range");
    if(rangeEl) {
      const last = Math.max(start, end - 1);
      rangeEl.textContent = `0x${hex(start, 4)} – 0x${hex(last, 4)}`;
    }
    const prev = $("debug-memory-prev");
    const next = $("debug-memory-next");
    if(prev) prev.disabled = state.memoryBase <= 0;
    if(next) next.disabled = state.memoryBase + 256 >= total;
    const fragment = document.createDocumentFragment();
    for(let address = start; address < end; address += 8) {
      const row = document.createElement("div");
      row.className = "debug-memory-row";
      const addr = document.createElement("span");
      addr.className = "debug-memory-addr";
      addr.textContent = hex(address, 4);
      const bytes = document.createElement("span");
      bytes.className = "debug-memory-hex";
      const ascii = document.createElement("span");
      ascii.className = "debug-memory-ascii";
      row.append(addr, bytes, ascii);
      fragment.appendChild(row);
      state.memoryRows.push({ address, bytes, ascii });
    }
    view.appendChild(fragment);
    refreshMemory();
  }

  function refreshMemory() {
    if(!state.memoryRows) return;
    const total = vm.getRamByteCount();
    for(const row of state.memoryRows) {
      const hexParts = [];
      let ascii = "";
      for(let i = 0; i < 8; i++) {
        const address = row.address + i;
        if(address >= total) {
          hexParts.push("  ");
          ascii += " ";
          continue;
        }
        const value = vm.getMemoryByte(address) & 255;
        hexParts.push(hex(value, 2));
        ascii += value >= 32 && value <= 126 ? String.fromCharCode(value) : ".";
      }
      row.bytes.textContent = hexParts.join(" ");
      row.ascii.textContent = ascii;
    }
  }

  function refreshProfile() {
    const stats = vm.getStats();
    state.stats = stats;
    const totalEl = $("debug-profile-total");
    if(totalEl) totalEl.textContent = `${stats.instructions} instructions`;
    const list = $("debug-profile-list");
    if(!list) return;
    list.textContent = "";
    const entries = Object.entries(stats.lineCounts)
      .map(([line, count]) => ({ line: Number(line), count }))
      .filter(entry => entry.line > 0 && entry.count > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, 30);
    if(!entries.length) {
      const empty = document.createElement("div");
      empty.className = "debug-empty";
      empty.textContent = "No executed Bscript lines yet.";
      list.appendChild(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    for(const entry of entries) {
      const row = document.createElement("div");
      row.className = "debug-profile-row";
      const line = document.createElement("span");
      line.className = "debug-profile-line";
      line.textContent = `L${entry.line}`;
      const count = document.createElement("span");
      count.className = "debug-profile-count";
      count.textContent = String(entry.count);
      const code = document.createElement("span");
      code.className = "debug-profile-code";
      code.textContent = (state.sourceLines[entry.line - 1] || "").trim() || "(blank)";
      row.append(line, count, code);
      fragment.appendChild(row);
    }
    list.appendChild(fragment);
  }

  function refreshInspector() {
    if(!state.active) return;
    switch(state.inspectorTab) {
      case "variables": refreshVariables(); break;
      case "watches": refreshWatches(); break;
      case "registers": refreshRegisters(); break;
      case "memory": refreshMemory(); break;
      case "breakpoints": break;
      case "profile": refreshProfile(); break;
      default: break;
    }
    updateTransportState();
  }

  function startRefreshLoop() {
    stopRefreshLoop();
    const tick = time => {
      if(!state.active) {
        state.refreshRaf = 0;
        return;
      }
      if(time - state.lastRefreshTime >= 120) {
        state.lastRefreshTime = time;
        refreshInspector();
      }
      state.refreshRaf = requestAnimationFrame(tick);
    };
    state.refreshRaf = requestAnimationFrame(tick);
  }

  function stopRefreshLoop() {
    if(state.refreshRaf) cancelAnimationFrame(state.refreshRaf);
    state.refreshRaf = 0;
  }

  function setListingTab(tab) {
    state.listingTab = tab === "binary" ? "binary" : "bssembly";
    const codeEl = $("debug-listing-code");
    if(codeEl) {
      if(state.listingTab === "binary") {
        codeEl.textContent = $("binary-code").value || "";
      } else {
        codeEl.textContent = (state.compileInfo && state.compileInfo.assembly) || $("bssembly-code").value || "";
      }
      codeEl.scrollTop = 0;
      codeEl.scrollLeft = 0;
    }
    for(const button of document.querySelectorAll("[data-listing-tab]")) {
      const active = button.dataset.listingTab === state.listingTab;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function setInspectorTab(tab) {
    state.inspectorTab = tab;
    for(const button of document.querySelectorAll("[data-debug-tab]")) {
      const active = button.dataset.debugTab === tab;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
    }
    for(const panel of document.querySelectorAll("[data-debug-panel]")) {
      panel.classList.toggle("active", panel.dataset.debugPanel === tab);
    }
    safeWrite("bsDebugger.tab", tab);
    refreshInspector();
  }

  function updateAttachButton() {
    const button = $("debug-open-from-emulator");
    const popup = $("popup");
    if(!button || !popup) return;
    const canAttach = !state.active &&
      !popup.classList.contains("hidden") &&
      !popup.classList.contains("debug-mode") &&
      !!state.compileInfo &&
      vm.getRunState() === "paused";
    button.classList.toggle("hidden", !canAttach);
  }

  function updateTransportState() {
    updateAttachButton();
    if(!state.active) return;
    const runState = vm.getRunState();
    const running = runState === "running";
    const halted = runState === "halted";
    const continueBtn = $("debug-continue");
    if(continueBtn) {
      continueBtn.textContent = running ? "Pause" : "Continue";
      continueBtn.disabled = !running && halted;
      continueBtn.title = running ? "Pause execution" : "Continue until a breakpoint, HALT or manual pause";
    }
    const stepBtn = $("debug-step");
    if(stepBtn) stepBtn.disabled = running || halted;
    const stepOverBtn = $("debug-step-over");
    if(stepOverBtn) stepOverBtn.disabled = running || halted;
    const runCursorBtn = $("debug-run-cursor");
    if(runCursorBtn) {
      const resolved = resolveExecutableLine(state.selectedLine);
      runCursorBtn.disabled = running || halted || !resolved;
    }
    const resetBtn = $("debug-reset");
    if(resetBtn) resetBtn.disabled = false;
  }

  function onStateChange(runState) {
    if(state.active) {
      updateTransportState();
      if(runState === "running") updateReason("running");
      else if(runState === "halted" && state.currentReason !== "exit") updateReason("halted");
    } else {
      updateAttachButton();
    }
  }

  function onReset() {
    state.tempBreakpointLine = 0;
    state.currentLine = 0;
    state.currentReason = "ready";
    if(state.active) {
      pushBreakpointsToVm();
      updateLineClasses();
      updateReason("ready");
      updateTransportState();
      refreshInspector();
    }
    updateAttachButton();
  }

  function onPause(reason, pc, line) {
    state.lastPause = { reason, pc, line };
    if(!state.active) {
      updateAttachButton();
      return;
    }
    if(state.tempBreakpointLine) {
      state.tempBreakpointLine = 0;
      pushBreakpointsToVm();
      updateLineClasses();
    }
    const displayLine = line || displayLineForPc(pc);
    state.currentReason = reason;
    setCurrentLine(displayLine, pc);
    updateReason(reason);
    updateTransportState();
    refreshInspector();
  }

  function clearTemporaryBreakpoint() {
    if(!state.tempBreakpointLine) return;
    state.tempBreakpointLine = 0;
    pushBreakpointsToVm();
    updateLineClasses();
  }

  function runToCursor() {
    if(!state.active) return;
    const resolved = resolveExecutableLine(state.selectedLine);
    if(!resolved || vm.getRunState() === "halted") return;
    state.tempBreakpointLine = resolved;
    pushBreakpointsToVm();
    updateLineClasses();
    vm.continueExecution();
  }

  function setDisplayVisible(visible, refresh) {
    state.displayVisible = !!visible;
    const popup = $("popup");
    const toggle = $("debug-toggle-display");
    if(popup) popup.classList.toggle("debug-hide-display", !state.displayVisible);
    if(toggle) {
      toggle.setAttribute("aria-pressed", state.displayVisible ? "true" : "false");
      toggle.title = state.displayVisible ? "Hide the emulator display" : "Show the emulator display";
    }
    safeWrite("bsDebugger.display", state.displayVisible);
    if(refresh) {
      requestAnimationFrame(() => {
        if(typeof resize === "function") resize();
      });
    }
  }

  function updateDebugTitle() {
    const title = $("emu-title");
    if(title) title.textContent = state.active ? "Debugger" : "Emulator";
  }

  function prepareSession(reset) {
    if(!state.compileInfo) return;
    const mapping = buildMapping(state.compileInfo);
    state.byteToSourceLine = mapping.byteToSourceLine;
    state.sourceLineToFirstAddr = mapping.lineFirst;
    state.symbols = state.compileInfo.symbols || [];
    state.tempBreakpointLine = 0;
    state.selectedLine = 0;
    state.currentLine = 0;
    state.currentPc = vm.getCursor();
    state.currentReason = "ready";
    normalizeLoadedBreakpoints();
    renderSource();
    buildVariablesDom();
    buildRegistersDom();
    buildRegisterNamesForCells();
    clampMemoryBase(0);
    renderMemoryPage();
    renderWatchList();
    renderBreakpointList();
    updateBreakpointList();
    setListingTab(state.listingTab);
    updateLineClasses();
    updateReason("ready");
    updateTransportState();

    vm.setSourceLineResolver(pc => state.byteToSourceLine[pc] || 0);
    vm.setBreakpoints([...state.breakpoints]);
    vm.setActive(true);
    pushBreakpointsToVm();

    if(reset) {
      vm.resetToEntry($("binary-code").value);
    } else {
      const pc = vm.getCursor();
      const displayLine = (state.lastPause && state.lastPause.line) || displayLineForPc(pc);
      setCurrentLine(displayLine, pc);
      updateReason(state.lastPause ? state.lastPause.reason : (vm.getRunState() === "halted" ? "exit" : vm.getRunState()));
      updateTransportState();
      refreshInspector();
    }
    startRefreshLoop();
  }

  function buildRegisterNamesForCells() {
    const names = state.registerNames;
    if(!state.registerCells || !names) return;
    for(let i = 0; i < 256; i++) {
      if(names[i] && names[i].length) state.registerCells[i].classList.add("named");
    }
  }

  function showWorkspace() {
    const popup = $("popup");
    const main = $("main");
    if(popup) {
      popup.classList.remove("hidden");
      popup.classList.add("debug-mode");
      popup.classList.remove("debug-hide-display");
    }
    if(main) main.style.display = "none";
    state.active = true;
    updateDebugTitle();
  }

  function openFromEditor() {
    if(!state.compileInfo) {
      const errors = $("compiler-errors");
      if(errors) errors.innerText = "Debugger: compile the program first.";
      return;
    }
    loadWatches();
    state.inspectorTab = safeRead("bsDebugger.tab", "variables");
    if(!["variables", "watches", "registers", "memory", "breakpoints", "profile"].includes(state.inspectorTab)) {
      state.inspectorTab = "variables";
    }
    const storedDisplay = safeRead("bsDebugger.display", true);
    state.displayVisible = storedDisplay !== false;
    state.lastPause = null;
    showWorkspace();
    setInspectorTab(state.inspectorTab);
    setDisplayVisible(state.displayVisible, false);
    prepareSession(true);
    requestAnimationFrame(() => {
      if(typeof resize === "function") resize();
    });
  }

  function openFromEmulator() {
    if(!state.compileInfo) return;
    loadWatches();
    const popup = $("popup");
    if(!popup || popup.classList.contains("hidden")) return;
    const storedDisplay = safeRead("bsDebugger.display", true);
    state.displayVisible = storedDisplay !== false;
    popup.classList.add("debug-mode");
    popup.classList.remove("debug-hide-display");
    state.active = true;
    updateDebugTitle();
    setInspectorTab(state.inspectorTab);
    setDisplayVisible(state.displayVisible, false);
    prepareSession(false);
    requestAnimationFrame(() => {
      if(typeof resize === "function") resize();
    });
  }

  function exitDebugMode() {
    const popup = $("popup");
    const wasActive = state.active;
    state.active = false;
    if(wasActive) {
      vm.setActive(false);
      stopRefreshLoop();
      clearTemporaryBreakpoint();
    }
    if(popup) {
      popup.classList.remove("debug-mode");
      popup.classList.remove("debug-hide-display");
    }
    updateDebugTitle();
    updateAttachButton();
  }

  function toggleContinue() {
    if(!state.active) return;
    vm.continueExecution();
    updateTransportState();
  }

  function stepOnce() {
    if(!state.active) return;
    vm.stepSourceLine();
    updateTransportState();
  }

  function resetDebugSession() {
    if(!state.active) return;
    vm.resetToEntry($("binary-code").value);
    updateTransportState();
  }

  function onMemoryGo() {
    const input = $("debug-memory-address");
    if(!input) return;
    const parsed = parseNumber(input.value);
    if(parsed === null) {
      input.value = String(state.memoryBase);
      return;
    }
    const max = vm.getRamByteCount();
    const address = Math.max(0, Math.min(max - 1, parsed));
    clampMemoryBase(address);
    renderMemoryPage();
    refreshMemory();
  }

  function init() {
    vm.setCallbacks({ onPause, onStateChange, onReset });
    state.inspectorTab = safeRead("bsDebugger.tab", "variables");
    if(!["variables", "watches", "registers", "memory", "breakpoints", "profile"].includes(state.inspectorTab)) {
      state.inspectorTab = "variables";
    }
    state.displayVisible = safeRead("bsDebugger.display", true) !== false;
    loadWatches();

    const continueBtn = $("debug-continue");
    if(continueBtn) continueBtn.addEventListener("click", toggleContinue);
    const stepBtn = $("debug-step");
    if(stepBtn) stepBtn.addEventListener("click", stepOnce);
    const stepOverBtn = $("debug-step-over");
    if(stepOverBtn) stepOverBtn.addEventListener("click", stepOnce);
    const runCursorBtn = $("debug-run-cursor");
    if(runCursorBtn) runCursorBtn.addEventListener("click", runToCursor);
    const resetBtn = $("debug-reset");
    if(resetBtn) resetBtn.addEventListener("click", resetDebugSession);
    const toggleDisplayBtn = $("debug-toggle-display");
    if(toggleDisplayBtn) toggleDisplayBtn.addEventListener("click", () => setDisplayVisible(!state.displayVisible, true));
    const attachBtn = $("debug-open-from-emulator");
    if(attachBtn) attachBtn.addEventListener("click", openFromEmulator);
    const popupClose = $("popup-close");
    if(popupClose) popupClose.addEventListener("click", () => {
      if(state.active) exitDebugMode();
      else updateAttachButton();
    });

    for(const tabBtn of document.querySelectorAll("[data-debug-tab]")) {
      tabBtn.addEventListener("click", () => setInspectorTab(tabBtn.dataset.debugTab));
    }
    for(const listingBtn of document.querySelectorAll("[data-listing-tab]")) {
      listingBtn.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        const details = $("debug-listing");
        if(details) details.open = true;
        setListingTab(listingBtn.dataset.listingTab);
      });
    }
    const details = $("debug-listing");
    if(details) {
      details.addEventListener("toggle", () => {
        if(details.open) setListingTab(state.listingTab);
      });
    }

    const filter = $("debug-variable-filter");
    if(filter) filter.addEventListener("input", () => {
      state.variableFilter = filter.value;
      applyVariableFilter();
    });

    const watchForm = $("debug-watch-form");
    if(watchForm) watchForm.addEventListener("submit", event => {
      event.preventDefault();
      const input = $("debug-watch-input");
      if(!input) return;
      const raw = input.value.trim();
      if(!raw) return;
      if(!state.watches.includes(raw)) {
        state.watches.push(raw);
        persistWatches();
        renderWatchList();
        refreshWatches();
      }
      input.value = "";
    });

    const clearBreakpoints = $("debug-breakpoints-clear");
    if(clearBreakpoints) clearBreakpoints.addEventListener("click", () => {
      state.breakpoints.clear();
      state.tempBreakpointLine = 0;
      persistBreakpoints();
      pushBreakpointsToVm();
      updateLineClasses();
      renderBreakpointList();
    });

    const memoryInput = $("debug-memory-address");
    if(memoryInput) memoryInput.addEventListener("keydown", event => {
      if(event.key === "Enter") {
        event.preventDefault();
        onMemoryGo();
      }
    });
    const memoryGo = $("debug-memory-go");
    if(memoryGo) memoryGo.addEventListener("click", onMemoryGo);
    const memoryPrev = $("debug-memory-prev");
    if(memoryPrev) memoryPrev.addEventListener("click", () => {
      clampMemoryBase(state.memoryBase - 256);
      renderMemoryPage();
      refreshMemory();
    });
    const memoryNext = $("debug-memory-next");
    if(memoryNext) memoryNext.addEventListener("click", () => {
      clampMemoryBase(state.memoryBase + 256);
      renderMemoryPage();
      refreshMemory();
    });

    const profileReset = $("debug-profile-reset");
    if(profileReset) profileReset.addEventListener("click", () => {
      vm.resetStats();
      refreshProfile();
    });

    setInspectorTab(state.inspectorTab);
    setDisplayVisible(state.displayVisible, false);
    updateAttachButton();
  }

  window.BssDebug = {
    setCompileInfo(info) {
      state.compileInfo = info || null;
      updateAttachButton();
    },
    clearCompileInfo() {
      state.compileInfo = null;
      updateAttachButton();
    },
    openFromEditor,
    openFromEmulator,
    exitDebugMode,
  };

  init();
})();
