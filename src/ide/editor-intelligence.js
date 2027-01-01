/* Bssembler editor intelligence UI layer.
 * Wires diagnostics, type warnings, register/code-size meters, autocomplete,
 * signature help, inline docs, formatter/cleanup and go-to-definition into
 * the main Bscript editor. Core logic lives in editor-intelligence-core.js.
 */
import {
  getInstruction,
  analyzeSource,
  mapCompilerErrorToLocation,
  getCompletions,
  getCompletionContext,
  getSignatureHelp,
  getGoToDefinition,
  getInlineHelp,
  formatBscript,
  cleanupBscript,
  estimateResourceUsage,
  summarizeCompilation,
  offsetToLineColumn,
  lineColumnToOffset,
} from "./editor-intelligence-core.js";

const state = {
  initialized: false,
  ta: null,
  scroll: null,
  els: {},
  source: "",
  compileError: null,
  lastCompiledSource: null,
  actualBytes: null,
  analysis: null,
  estimate: null,
  diagnostics: [],
  debounceTimer: 0,
  flashTimer: 0,
  flashMsg: "",
  helpStatus: "",
  suppressAutoOpen: false,
  completions: { open: false, items: [], index: 0, replaceStart: 0, replaceEnd: 0 },
};

function byId(id) { return document.getElementById(id); }

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = text;
  return el;
}

function setHidden(el, hidden) {
  if (!el) return;
  el.classList.toggle("hidden", !!hidden);
}

function ensureUiElements() {
  const e = state.els;
  e.status = byId("ei-status");
  e.diag = byId("ei-diagnostics");
  e.regMeter = byId("ei-register-meter");
  e.regText = byId("ei-register-text");
  e.regFill = byId("ei-register-fill");
  e.regBreak = byId("ei-register-breakdown");
  e.codeMeter = byId("ei-code-meter");
  e.codeText = byId("ei-code-text");
  e.codeFill = byId("ei-code-fill");
  e.codeBreak = byId("ei-code-breakdown");
  e.warnings = byId("ei-warnings");
  e.helpBody = byId("ei-help-body");
  e.statusbar = byId("ei-statusbar");
  e.cursorPos = byId("ei-cursor-pos");
  e.statusMsg = byId("ei-status-msg");
  e.auto = byId("ei-autocomplete");
  e.sig = byId("ei-signature");
  if (!e.auto) {
    e.auto = makeEl("div", "ei-popup hidden");
    e.auto.id = "ei-autocomplete";
    e.auto.setAttribute("role", "listbox");
    e.auto.setAttribute("aria-label", "Bscript completions");
    document.body.appendChild(e.auto);
  }
  if (!e.sig) {
    e.sig = makeEl("div", "ei-signature hidden");
    e.sig.id = "ei-signature";
    e.sig.setAttribute("role", "status");
    document.body.appendChild(e.sig);
  }
}

function debounceRefresh(delay = 220) {
  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  state.debounceTimer = setTimeout(() => {
    state.debounceTimer = 0;
    refreshLive();
  }, delay);
}

function buildDiagnostics() {
  const list = [];
  if (state.compileError) {
    const loc = mapCompilerErrorToLocation(state.source, state.compileError);
    list.push({
      severity: "error", code: "compiler-error", source: "compiler",
      message: state.compileError,
      line: loc.line, column: loc.column, length: loc.length,
    });
  }
  const analysis = state.analysis;
  if (analysis && Array.isArray(analysis.diagnostics)) {
    for (const d of analysis.diagnostics) {
      if (state.compileError && d.parseError) continue;
      if (state.compileError && (d.code === "syntax-error" || d.code === "wrong-argument-count")) continue;
      list.push(d);
    }
  }
  const seen = new Set();
  const out = [];
  for (const d of list) {
    const key = [d.severity, d.code, d.line, d.column, d.message].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  out.sort((a, b) => a.line - b.line || a.column - b.column || (a.severity === "error" ? -1 : 1));
  return out;
}

function renderDiagnostics() {
  const el = state.els.diag;
  if (!el) return;
  el.textContent = "";
  const frag = document.createDocumentFragment();
  state.diagnostics.forEach((d, index) => {
    const item = makeEl("button", "ei-diag-item");
    item.type = "button";
    item.dataset.severity = d.severity;
    item.dataset.line = String(d.line);
    item.dataset.column = String(d.column);
    item.dataset.index = String(index);
    item.dataset.source = d.source || "analyzer";
    item.title = `${d.severity.toUpperCase()} ${d.code} at line ${d.line}, column ${d.column}: ${d.message}`;
    const loc = makeEl("span", "ei-diag-loc", `${d.line}:${d.column}`);
    const msg = makeEl("span", "ei-diag-msg", d.message);
    item.append(loc, msg);
    frag.appendChild(item);
  });
  el.appendChild(frag);
  const errors = state.diagnostics.filter(d => d.severity === "error").length;
  const warnings = state.diagnostics.filter(d => d.severity === "warning").length;
  const badge = state.els.status;
  if (badge) {
    if (errors) { badge.textContent = `${errors} error${errors === 1 ? "" : "s"}`; badge.dataset.state = "error"; }
    else if (warnings) { badge.textContent = `${warnings} warning${warnings === 1 ? "" : "s"}`; badge.dataset.state = "warn"; }
    else { badge.textContent = state.lastCompiledSource === state.source ? "Compiled" : "Live"; badge.dataset.state = "ok"; }
  }
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return "—";
  return `${Math.max(0, Math.round(n))} B`;
}

function setMeterLevel(meterEl, fillEl, level) {
  if (meterEl) meterEl.dataset.level = level || "ok";
  if (fillEl) fillEl.dataset.level = level || "ok";
}

function renderMeter() {
  const e = state.els;
  const est = state.estimate;
  if (!est || !est.ok) {
    if (e.regText) e.regText.textContent = "— / 256";
    if (e.regBreak) e.regBreak.textContent = est && est.error ? `Unavailable: ${est.error}` : "Waiting for valid source";
    if (e.regFill) e.regFill.style.width = "0%";
    setMeterLevel(e.regMeter, e.regFill, "error");
    if (e.codeText) e.codeText.textContent = "— B";
    if (e.codeBreak) e.codeBreak.textContent = est && est.error ? "Fix compile errors to estimate" : "No code yet";
    if (e.codeFill) e.codeFill.style.width = "0%";
    setMeterLevel(e.codeMeter, e.codeFill, "error");
    if (e.warnings) {
      e.warnings.textContent = "";
      if (est && est.error) {
        const line = makeEl("div", "ei-warning-item");
        line.dataset.severity = "error";
        line.textContent = est.error;
        e.warnings.appendChild(line);
      }
    }
    return;
  }
  const reg = est.registers;
  if (reg) {
    if (e.regText) e.regText.textContent = `${reg.used} / ${reg.capacity} used · ${reg.free} free`;
    if (e.regFill) e.regFill.style.width = `${Math.min(100, reg.percent)}%`;
    setMeterLevel(e.regMeter, e.regFill, est.registerState || "ok");
    if (e.regBreak) {
      const b = reg.breakdown || {};
      const parts = [
        `vars u8 ${reg.variables.u8} · u16 ${reg.variables.u16} (${reg.variables.slots} slots)`,
        `constants ${reg.constants.slots} slots`,
        `temps ${reg.temporaries}`,
      ];
      if (b.definedSlots !== undefined) parts.push(`${reg.percent.toFixed(1)}%`);
      e.regBreak.textContent = parts.join(" · ");
    }
  }
  const code = est.code;
  if (code) {
    const useActual = state.actualBytes != null && state.lastCompiledSource === state.source;
    const bytes = useActual ? state.actualBytes : code.estimatedBytes;
    const pct = (bytes / 4096) * 100;
    if (e.codeText) {
      let txt = `${formatBytes(bytes)} / 4096 (${pct.toFixed(1)}%)`;
      if (useActual) txt += " · actual";
      else txt += " · estimated";
      if (est.configuredRamBytes && est.configuredRamBytes !== 4096) txt += ` · RAMH16 ${est.configuredRamBytes} B`;
      e.codeText.textContent = txt;
    }
    if (e.codeFill) e.codeFill.style.width = `${Math.min(100, pct)}%`;
    const codeLevel = useActual ? (bytes > (est.configuredRamBytes || 4096) ? "error" : bytes > 4096 ? "warn" : "ok") : (est.codeState || "ok");
    setMeterLevel(e.codeMeter, e.codeFill, codeLevel);
    if (e.codeBreak) {
      const parts = [];
      if (useActual) parts.push(`${formatBytes(code.constBytes)} const + ${formatBytes(Math.max(0, bytes - code.constBytes))} program`);
      else parts.push(`${formatBytes(code.constBytes)} const + ${formatBytes(code.programBytes)} program`);
      parts.push(`bin ${formatBytes(bytes)}`);
      if (code.actualBytes != null && !useActual) parts.push(`last actual ${formatBytes(code.actualBytes)}`);
      e.codeBreak.textContent = parts.join(" · ");
    }
  }
  if (e.warnings) {
    e.warnings.textContent = "";
    for (const w of (est.warnings || [])) {
      const line = makeEl("div", "ei-warning-item", w.message);
      line.dataset.severity = w.severity || "warning";
      e.warnings.appendChild(line);
    }
  }
}

function renderHelp(help) {
  const body = state.els.helpBody;
  if (!body) return;
  body.textContent = "";
  if (!help) {
    body.appendChild(makeEl("div", "ei-help-muted", "Place the caret on a function or variable to see details."));
    state.helpStatus = "";
    renderStatus();
    return;
  }
  if (help.kind === "function" && help.instruction) {
    const inst = help.instruction;
    const head = makeEl("div", "ei-help-head");
    head.appendChild(makeEl("span", "ei-help-name", inst.name));
    head.appendChild(makeEl("span", "ei-help-sig", inst.signature));
    if (inst.legacy) head.appendChild(makeEl("span", "ei-help-tag", "legacy"));
    body.appendChild(head);
    const metaLine = `${inst.category}${inst.operands ? ` · ${inst.operands}` : ""}`;
    body.appendChild(makeEl("div", "ei-help-meta", metaLine));
    if (inst.params && inst.params.length) {
      const params = inst.params.map(p => `${p.name} (${p.type})`).join(", ");
      body.appendChild(makeEl("div", "ei-help-params", `Parameters: ${params}`));
    }
    body.appendChild(makeEl("div", "ei-help-desc", inst.description || ""));
    if (inst.note) body.appendChild(makeEl("div", "ei-help-note", inst.note));
    state.helpStatus = `${inst.name} — ${inst.signature}`;
  } else if (help.kind === "variable") {
    const head = makeEl("div", "ei-help-head");
    head.appendChild(makeEl("span", "ei-help-name", help.name));
    head.appendChild(makeEl("span", "ei-help-tag", help.type));
    body.appendChild(head);
    body.appendChild(makeEl("div", "ei-help-meta", `Declared at line ${help.line}, column ${help.column}${help.occurrences ? ` · ${help.occurrences} use${help.occurrences === 1 ? "" : "s"}` : ""}`));
    body.appendChild(makeEl("div", "ei-help-desc", help.description || ""));
    state.helpStatus = `Variable ${help.name} · ${help.type} · line ${help.line}`;
  } else if (help.kind === "label") {
    const head = makeEl("div", "ei-help-head");
    head.appendChild(makeEl("span", "ei-help-name", help.name));
    head.appendChild(makeEl("span", "ei-help-tag", help.defined ? "label" : "undefined"));
    body.appendChild(head);
    body.appendChild(makeEl("div", "ei-help-desc", help.message || ""));
    state.helpStatus = help.defined ? `Label ${help.name} · line ${help.definition ? help.definition.line : "?"}` : `Undefined label ${help.name}`;
  } else if (help.kind === "type") {
    body.appendChild(makeEl("div", "ei-help-desc", help.description || ""));
    state.helpStatus = help.name === "u16" ? "u16 · 16-bit register pair" : "u8 · 8-bit register";
  } else if (help.kind === "identifier") {
    body.appendChild(makeEl("div", "ei-help-desc", help.message || `'${help.name}' is not declared.`));
    state.helpStatus = `Unknown identifier ${help.name}`;
  }
  renderStatus();
}

function renderStatus() {
  const e = state.els;
  if (e.statusMsg) {
    const msg = state.flashMsg || state.helpStatus || "Ready";
    e.statusMsg.textContent = msg;
    e.statusMsg.dataset.state = state.flashMsg ? "flash" : (state.helpStatus ? "help" : "idle");
  }
}

function flashStatus(message, ms = 2400) {
  state.flashMsg = String(message || "");
  if (state.flashTimer) clearTimeout(state.flashTimer);
  state.flashTimer = setTimeout(() => {
    state.flashTimer = 0;
    state.flashMsg = "";
    renderStatus();
  }, ms);
  renderStatus();
}

function updateCursorReadout() {
  if (!state.ta) return;
  const pos = offsetToLineColumn(state.ta.value, state.ta.selectionStart);
  if (state.els.cursorPos) state.els.cursorPos.textContent = `Ln ${pos.line}, Col ${pos.column}`;
}

function updateCursorContext() {
  if (!state.ta) return;
  state.source = state.ta.value;
  updateCursorReadout();
  const offset = state.ta.selectionStart;
  const help = getInlineHelp(state.source, offset);
  renderHelp(help);
  updateSignatureHelp();
}

/* ------------------------------------------------------------------------- *
 * Compile/assembly hooks (called from index.js)
 * ------------------------------------------------------------------------- */

function renderAll() {
  state.diagnostics = buildDiagnostics();
  renderDiagnostics();
  renderMeter();
  updateCursorReadout();
  if (state.ta) {
    const help = getInlineHelp(state.source, state.ta.selectionStart);
    renderHelp(help);
    updateSignatureHelp();
  }
}

function refreshLive() {
  if (!state.ta) return;
  state.source = state.ta.value;
  state.analysis = analyzeSource(state.source);
  state.estimate = estimateResourceUsage(state.source);
  renderAll();
}

export function notifyEditorCompile(result) {
  if (!state.initialized) return;
  const source = result && result.source != null ? String(result.source) : state.ta.value;
  if (result && result.ok) {
    state.compileError = null;
    state.lastCompiledSource = source;
    state.actualBytes = null;
    state.source = source;
    state.analysis = analyzeSource(source);
    try {
      if (result.generator && result.assembly) {
        state.estimate = summarizeCompilation({
          source,
          assembly: result.assembly,
          generator: result.generator,
        });
      } else {
        state.estimate = estimateResourceUsage(source);
      }
    } catch (err) {
      state.estimate = estimateResourceUsage(source);
    }
    renderAll();
  } else {
    state.compileError = result && (result.message || (result.error && result.error.message)) || "Compile error";
    state.lastCompiledSource = null;
    state.actualBytes = null;
    refreshLive();
  }
}

export function notifyEditorAssembly(binaryBits) {
  if (!state.initialized) return;
  if (!state.lastCompiledSource || state.lastCompiledSource !== state.ta.value) return;
  const bits = String(binaryBits ?? "").replace(/\s+/g, "");
  const bytes = Math.floor(bits.length / 8);
  if (bytes <= 0) return;
  state.actualBytes = bytes;
  renderMeter();
}

/* ------------------------------------------------------------------------- *
 * Editing helpers
 * ------------------------------------------------------------------------- */

function applySourceValue(newValue, selStart, selEnd, options = {}) {
  const ta = state.ta;
  if (!ta) return false;
  const old = ta.value;
  if (newValue === old) {
    try { ta.setSelectionRange(selStart, selEnd); } catch (_) {}
    return false;
  }
  state.suppressAutoOpen = true;
  let appliedNatively = false;
  if (options.nativeUndo !== false && typeof document.execCommand === "function") {
    try {
      ta.focus();
      ta.setSelectionRange(0, old.length);
      appliedNatively = document.execCommand("insertText", false, newValue) && ta.value === newValue;
    } catch (_) { appliedNatively = false; }
  }
  if (!appliedNatively) ta.value = newValue;
  try { ta.setSelectionRange(selStart, selEnd); } catch (_) {}
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  setTimeout(() => { state.suppressAutoOpen = false; }, 0);
  return true;
}

function selectSourceRange(start, end) {
  const ta = state.ta;
  if (!ta) return;
  const s = Math.max(0, Math.min(ta.value.length, start));
  const e = Math.max(s, Math.min(ta.value.length, end));
  ta.focus();
  ta.setSelectionRange(s, e);
  const loc = offsetToLineColumn(ta.value, s);
  scrollToLine(loc.line);
  updateCursorContext();
}

function scrollToLine(line) {
  const scroll = state.scroll;
  const ta = state.ta;
  if (!scroll || !ta) return;
  let lineHeight = 20;
  try { lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 20; } catch (_) {}
  const target = Math.max(0, (line - 1) * lineHeight - scroll.clientHeight / 2 + lineHeight / 2 + 10);
  scroll.scrollTop = target;
}

function selectSourceLineColumn(line, column, length = 0) {
  if (!state.ta) return;
  const start = lineColumnToOffset(state.ta.value, line, column);
  const end = length > 1 ? Math.min(state.ta.value.length, start + length) : start;
  selectSourceRange(start, end);
  flashStatus(`Jumped to line ${line}, column ${column}`);
}

function runFormat(kind) {
  if (!state.ta) return;
  const src = state.ta.value;
  const next = kind === "cleanup" ? cleanupBscript(src) : formatBscript(src);
  if (next === src) {
    flashStatus(kind === "cleanup" ? "Already clean" : "Already formatted");
    return;
  }
  const pos = Math.min(next.length, state.ta.selectionStart);
  applySourceValue(next, pos, pos, { nativeUndo: true });
  closeCompletions();
  hideSignature();
  refreshLive();
  flashStatus(kind === "cleanup" ? "Cleaned whitespace" : "Formatted Bscript");
}

/* ------------------------------------------------------------------------- *
 * Caret coordinates / popups
 * ------------------------------------------------------------------------- */

function getCaretCoordinates(position) {
  const ta = state.ta;
  if (!ta) return { left: 0, top: 0, bottom: 0, lineHeight: 20 };
  const style = getComputedStyle(ta);
  const rect = ta.getBoundingClientRect();
  const mirror = document.createElement("div");
  const props = [
    "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "lineHeight",
    "tabSize", "textTransform", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
    "boxSizing", "whiteSpace", "overflowWrap", "wordBreak",
  ];
  for (const p of props) mirror.style[p] = style[p];
  mirror.style.position = "fixed";
  mirror.style.left = rect.left + "px";
  mirror.style.top = rect.top + "px";
  mirror.style.width = ta.clientWidth + "px";
  mirror.style.height = "auto";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.margin = "0";
  mirror.style.overflow = "hidden";
  const pos = Math.max(0, Math.min(ta.value.length, position));
  mirror.textContent = ta.value.slice(0, pos);
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const mrect = marker.getBoundingClientRect();
  document.body.removeChild(mirror);
  return {
    left: mrect.left,
    top: mrect.top,
    bottom: mrect.bottom,
    lineHeight: parseFloat(style.lineHeight) || 20,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  };
}

function positionPopup(el, coords, preferAbove = false) {
  if (!el) return;
  el.style.left = "0px";
  el.style.top = "0px";
  const rect = el.getBoundingClientRect();
  const margin = 8;
  let left = Math.max(margin, Math.min(coords.left, window.innerWidth - rect.width - margin));
  let top = coords.bottom + 4;
  if (preferAbove || top + rect.height > window.innerHeight - margin) {
    const above = coords.top - rect.height - 4;
    if (above >= margin) top = above;
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - rect.height - margin));
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

/* ------------------------------------------------------------------------- *
 * Autocomplete
 * ------------------------------------------------------------------------- */

function closeCompletions() {
  state.completions.open = false;
  state.completions.items = [];
  state.completions.index = 0;
  const el = state.els.auto;
  if (el) {
    el.classList.add("hidden");
    el.textContent = "";
  }
}

function updateCompletionSelection(scroll = true) {
  const el = state.els.auto;
  if (!el) return;
  const items = el.querySelectorAll(".ei-comp-item");
  items.forEach((node, i) => {
    const active = i === state.completions.index;
    node.classList.toggle("selected", active);
    node.setAttribute("aria-selected", active ? "true" : "false");
    if (active && scroll) node.scrollIntoView({ block: "nearest" });
  });
  const active = state.completions.items[state.completions.index];
  if (active && state.els.statusMsg) {
    // Keep the status bar readable without losing the save/help message.
  }
}

function openCompletions(force = false) {
  const ta = state.ta;
  if (!ta) return;
  const source = ta.value;
  const offset = ta.selectionStart;
  const ctx = getCompletionContext(source, offset);
  if (!force && ctx.kind === "none") { closeCompletions(); return; }
  if (!force && ctx.kind === "identifier" && !ctx.prefix) { closeCompletions(); return; }
  const items = getCompletions(source, offset);
  if (!items.length) { closeCompletions(); return; }
  state.completions.open = true;
  state.completions.items = items;
  state.completions.index = 0;
  state.completions.replaceStart = items[0].replaceStart;
  state.completions.replaceEnd = items[0].replaceEnd;
  const el = state.els.auto;
  if (!el) return;
  el.textContent = "";
  const list = makeEl("div", "ei-comp-list");
  items.forEach((item, i) => {
    const row = makeEl("div", "ei-comp-item");
    row.id = `ei-comp-item-${i}`;
    row.dataset.index = String(i);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", i === 0 ? "true" : "false");
    if (i === 0) row.classList.add("selected");
    const head = makeEl("div", "ei-comp-head");
    head.appendChild(makeEl("span", "ei-comp-label", item.label));
    const kindLabel = item.kind === "function" ? "fn" : item.kind === "variable" ? "var" : item.kind === "label" ? "label" : item.kind === "directive" ? "dir" : "kw";
    head.appendChild(makeEl("span", `ei-comp-kind ei-kind-${item.kind}`, kindLabel));
    if (item.kind === "function" && item.signature) {
      head.appendChild(makeEl("span", "ei-comp-signature", item.signature));
    } else if (item.detail) {
      head.appendChild(makeEl("span", "ei-comp-signature", item.detail));
    }
    row.appendChild(head);
    const desc = item.description || item.detail || "";
    if (desc) row.appendChild(makeEl("div", "ei-comp-desc", desc));
    row.addEventListener("mousedown", ev => ev.preventDefault());
    row.addEventListener("click", () => {
      const idx = parseInt(row.dataset.index, 10);
      if (Number.isFinite(idx)) {
        state.completions.index = idx;
        acceptCompletion();
      }
    });
    list.appendChild(row);
  });
  el.appendChild(list);
  el.classList.remove("hidden");
  const coords = getCaretCoordinates(offset);
  positionPopup(el, coords, false);
  updateCompletionSelection(false);
  el.setAttribute("aria-activedescendant", "ei-comp-item-0");
}

function moveCompletion(delta) {
  const c = state.completions;
  if (!c.open || !c.items.length) return;
  c.index = (c.index + delta + c.items.length) % c.items.length;
  updateCompletionSelection(true);
  const el = state.els.auto;
  if (el) el.setAttribute("aria-activedescendant", `ei-comp-item-${c.index}`);
}

function acceptCompletion() {
  const c = state.completions;
  if (!c.open || !c.items.length) return;
  const item = c.items[c.index];
  const ta = state.ta;
  if (!ta) return;
  const source = ta.value;
  let insert = item.insertText != null ? item.insertText : item.label;
  let cursor = item.cursorOffset != null ? item.cursorOffset : insert.length;
  const nextChar = source[c.replaceEnd] || "";
  if (item.kind === "function" && nextChar === "(") {
    insert = item.label;
    cursor = insert.length;
  }
  const newValue = source.slice(0, c.replaceStart) + insert + source.slice(c.replaceEnd);
  const newCaret = c.replaceStart + cursor;
  closeCompletions();
  hideSignature();
  applySourceValue(newValue, newCaret, newCaret, { nativeUndo: true });
  updateCursorContext();
  flashStatus(`Inserted ${item.kind === "function" ? item.instruction ? item.instruction.name : item.label : item.label}`);
}

/* ------------------------------------------------------------------------- *
 * Signature help
 * ------------------------------------------------------------------------- */

function hideSignature() {
  const el = state.els.sig;
  if (el) {
    el.classList.add("hidden");
    el.textContent = "";
  }
}

function updateSignatureHelp() {
  const ta = state.ta;
  const el = state.els.sig;
  if (!ta || !el) return;
  const result = getSignatureHelp(ta.value, ta.selectionStart);
  if (!result) { hideSignature(); return; }
  el.textContent = "";
  const head = makeEl("div", "ei-sig-head");
  const name = result.instruction ? result.instruction.lowerName || result.functionName.toLowerCase() : result.functionName;
  head.appendChild(makeEl("span", "ei-sig-name", name));
  head.appendChild(document.createTextNode("("));
  const params = result.params || [];
  params.forEach((p, i) => {
    if (i > 0) head.appendChild(document.createTextNode(", "));
    const isActive = result.activeParam < params.length
      ? i === result.activeParam
      : (result.instruction && result.instruction.variadic && i === params.length - 1);
    const span = makeEl("span", isActive ? "ei-sig-param active" : "ei-sig-param", p.name);
    head.appendChild(span);
  });
  head.appendChild(document.createTextNode(")"));
  el.appendChild(head);
  if (result.activeParamSpec) {
    const detail = `Param ${result.activeParam + 1}: ${result.activeParamSpec.name} (${result.activeParamSpec.type})`;
    el.appendChild(makeEl("div", "ei-sig-detail", detail));
  } else if (result.instruction && result.instruction.variadic) {
    el.appendChild(makeEl("div", "ei-sig-detail", `Arg ${result.activeParam + 1} (variadic)`));
  } else if (result.instruction) {
    el.appendChild(makeEl("div", "ei-sig-detail", `Extra argument ${result.activeParam + 1}`));
  } else {
    el.appendChild(makeEl("div", "ei-sig-detail", "Unknown function"));
  }
  el.appendChild(makeEl("div", "ei-sig-desc", result.description || ""));
  el.classList.remove("hidden");
  const coords = getCaretCoordinates(ta.selectionStart);
  positionPopup(el, coords, state.completions.open);
}

/* ------------------------------------------------------------------------- *
 * Go-to-definition
 * ------------------------------------------------------------------------- */

function goToDefinitionAtOffset(offset) {
  if (!state.ta) return null;
  const res = getGoToDefinition(state.ta.value, offset);
  if (res.found) {
    selectSourceRange(res.nameStart != null ? res.nameStart : res.start, res.nameEnd != null ? res.nameEnd : res.end);
    flashStatus(`Definition: ${res.message}`);
    return res;
  }
  if (res.kind === "function" && res.instruction) {
    renderHelp({ kind: "function", name: res.instruction.name, instruction: res.instruction });
    state.helpStatus = `${res.instruction.name} — ${res.instruction.signature}`;
    flashStatus(res.message, 3200);
    return res;
  }
  flashStatus(res.message || "No definition found", 2600);
  return res;
}

function goToDefinitionAtCaret() {
  if (!state.ta) return null;
  return goToDefinitionAtOffset(state.ta.selectionStart);
}

function textareaOffsetFromPoint(clientX, clientY) {
  const ta = state.ta;
  if (!ta) return null;
  try {
    if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos && pos.offsetNode === ta) return pos.offset;
    }
    if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(clientX, clientY);
      if (range && range.startContainer === ta) return range.startOffset;
    }
  } catch (_) {}
  return null;
}

/* ------------------------------------------------------------------------- *
 * Event handlers
 * ------------------------------------------------------------------------- */

function handleInput(event) {
  const ta = state.ta;
  if (!ta) return;
  const trustedInsert = event && event.isTrusted && typeof event.inputType === "string" &&
    event.inputType.startsWith("insert") && !event.inputType.includes("Composition");
  state.source = ta.value;
  state.compileError = null;
  if (state.lastCompiledSource !== state.source) {
    state.lastCompiledSource = null;
    state.actualBytes = null;
  }
  updateCursorReadout();
  debounceRefresh(220);
  if (!state.suppressAutoOpen && trustedInsert && !state.completions.open) {
    const ch = state.source[ta.selectionStart - 1] || "";
    if (/[A-Za-z_]/.test(ch)) openCompletions(false);
  } else if (!state.completions.open) {
    // update signature/help immediately
  }
  updateCursorContext();
  if (state.completions.open) {
    // Refresh the list as the prefix changes while typing.
    const ctx = getCompletionContext(state.source, ta.selectionStart);
    if (ctx.kind === "none") closeCompletions();
    else {
      const items = getCompletions(state.source, ta.selectionStart);
      if (!items.length) closeCompletions();
      else {
        const c = state.completions;
        const oldItem = c.items[c.index] || null;
        const oldLabel = oldItem ? oldItem.label : null;
        const oldKind = oldItem ? oldItem.kind : null;
        openCompletions(false);
        if (oldLabel && c.open) {
          const found = c.items.findIndex(it => it.label === oldLabel && it.kind === oldKind);
          if (found >= 0) {
            c.index = found;
            updateCompletionSelection(true);
            if (state.els.auto) state.els.auto.setAttribute("aria-activedescendant", `ei-comp-item-${c.index}`);
          }
        }
      }
    }
  }
}

function handleKeyDown(event) {
  const ta = state.ta;
  if (!ta) return;
  const c = state.completions;
  if (c.open) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveCompletion(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveCompletion(-1);
      return;
    }
    if (event.key === "Tab" || event.key === "Enter") {
      if (!event.shiftKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        acceptCompletion();
        return;
      }
    }
    if (event.key === "PageDown") {
      event.preventDefault();
      moveCompletion(8);
      return;
    }
    if (event.key === "PageUp") {
      event.preventDefault();
      moveCompletion(-8);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeCompletions();
      return;
    }
  }
  if ((event.ctrlKey || event.metaKey) && (event.code === "Space" || event.key === " ")) {
    event.preventDefault();
    openCompletions(true);
    return;
  }
  if (event.altKey && event.shiftKey && (event.key === "F" || event.key === "f")) {
    event.preventDefault();
    runFormat("format");
    return;
  }
  if (event.key === "F12") {
    event.preventDefault();
    goToDefinitionAtCaret();
    return;
  }
}

function handleKeyUp(event) {
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
    updateCursorContext();
  }
}

/* ------------------------------------------------------------------------- *
 * Public controller / init
 * ------------------------------------------------------------------------- */

let controller = null;

export function initEditorIntelligence() {
  if (state.initialized && controller) return controller;
  const ta = byId("bscript-code");
  if (!ta) return null;
  state.ta = ta;
  state.scroll = byId("bscript-scroll");
  ensureUiElements();
  state.initialized = true;
  state.source = ta.value;

  ta.addEventListener("input", handleInput);
  ta.addEventListener("keydown", handleKeyDown);
  ta.addEventListener("keyup", handleKeyUp);
  ta.addEventListener("click", (event) => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const offset = textareaOffsetFromPoint(event.clientX, event.clientY);
      if (offset != null) {
        ta.setSelectionRange(offset, offset);
        goToDefinitionAtOffset(offset);
      } else {
        goToDefinitionAtCaret();
      }
      return;
    }
    updateCursorContext();
  });
  ta.addEventListener("select", () => updateCursorContext());
  ta.addEventListener("mouseup", () => updateCursorContext());
  if (state.scroll) {
    state.scroll.addEventListener("scroll", () => {
      if (state.completions.open) closeCompletions();
      if (state.els.sig && !state.els.sig.classList.contains("hidden")) updateSignatureHelp();
    });
  }

  const formatBtn = byId("bscript-format");
  if (formatBtn) formatBtn.addEventListener("click", () => runFormat("format"));
  const cleanupBtn = byId("bscript-cleanup");
  if (cleanupBtn) cleanupBtn.addEventListener("click", () => runFormat("cleanup"));
  const defBtn = byId("bscript-goto-def");
  if (defBtn) defBtn.addEventListener("click", () => goToDefinitionAtCaret());

  if (state.els.diag) {
    state.els.diag.addEventListener("click", (event) => {
      const item = event.target.closest ? event.target.closest(".ei-diag-item") : null;
      if (!item) return;
      const line = parseInt(item.dataset.line, 10) || 1;
      const column = parseInt(item.dataset.column, 10) || 1;
      const diag = state.diagnostics[parseInt(item.dataset.index, 10)];
      selectSourceLineColumn(line, column, diag ? diag.length : 0);
    });
  }
  if (state.els.auto) {
    state.els.auto.addEventListener("mousedown", (event) => event.preventDefault());
  }
  for (const id of ["binary-emulate-v2", "popup-close", "debug-open"]) {
    const btn = byId(id);
    if (btn) btn.addEventListener("click", () => {
      closeCompletions();
      hideSignature();
    });
  }
  window.addEventListener("resize", () => {
    closeCompletions();
    if (state.els.sig && !state.els.sig.classList.contains("hidden")) updateSignatureHelp();
  });

  controller = {
    version: "5.0",
    refresh: () => refreshLive(),
    analyze: () => analyzeSource(state.ta ? state.ta.value : ""),
    format: () => runFormat("format"),
    cleanup: () => runFormat("cleanup"),
    goToDefinition: () => goToDefinitionAtCaret(),
    selectLineColumn: (line, column, length) => selectSourceLineColumn(line, column, length),
    openCompletions: (force = true) => openCompletions(force),
    closeCompletions,
    acceptCompletion,
    moveCompletion,
    getState: () => ({
      source: state.source,
      diagnostics: state.diagnostics.slice(),
      estimate: state.estimate,
      actualBytes: state.actualBytes,
      completionsOpen: state.completions.open,
      completionCount: state.completions.items.length,
      completionIndex: state.completions.index,
      helpTitle: state.helpStatus,
    }),
  };
  window.BssEditorIntelligence = controller;

  refreshLive();
  return controller;
}
