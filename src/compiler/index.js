import { Parser } from "./parser.js";
import { Codegen, Bssemblygen } from "./codegen.js";
import {
  initEditorIntelligence,
  notifyEditorCompile,
  notifyEditorAssembly,
} from "../ide/editor-intelligence.js";

const parser = new Parser();

const program = `var wow = 1
var hmm = 69
wow = hmm
add(1, 2, wow)`;

const result = parser.parse(program);
// console.log(JSON.stringify(result, null, 2));

const codegen = new Codegen();
let code = codegen.parse(result);
// console.log(code);
const bssemblygen = new Bssemblygen();
code = bssemblygen.parse(result);
// console.log(code);

function buildDebugSymbols(generator) {
  const symbols = [];
  const registries = generator.registries || [];
  const varTypes = generator.varTypes || {};
  const seen = new Set();
  for(let i = 0; i < 256; i++) {
    const raw = registries[i];
    if(typeof raw !== "string") continue;
    const name = raw.trim();
    if(!name || name === "temp" || seen.has(name)) continue;
    const type = varTypes[name];
    if(type !== "u8" && type !== "u16") continue;
    if(type === "u16") {
      if(raw.endsWith(" ")) continue;
      if(i === 0 || String(registries[i - 1]).trim() !== name) continue;
    }
    seen.add(name);
    symbols.push({ name, type, index: i });
  }
  symbols.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));
  return symbols;
}

function compileBscript(code) {
  document.getElementById("compiler-errors").innerText  = "";
  const originalSource = String(code ?? "");
  let stripped = originalSource.replace(/;.*?$/gm, "");
  const leadingMatch = stripped.match(/^\n*/);
  const leadingLines = leadingMatch ? leadingMatch[0].length : 0;
  code = stripped.replace(/^\n+/, "").replace(/\n+$/, "");
  code = code.replace(/(?<=^|\s|\n|\(|,)0x(([0-9A-Z]{1,2})+)(?=$|\s|\n|\)|,)/ig, (match, p1) => {
    let res = "";
    for(let str of p1.match(/.{1,4}/gi)) {
      res += parseInt(str, 16)+" ";//hex2bin(str).padStart(8, '0')+"\n";
    }
    return res.slice(0, -1);
  });
  try {
    const AST = parser.parse(code);
    const bssemblyCode = bssemblygen.parse(AST);
    const rawLines = bssemblyCode.split("\n");
    const rawMap = (bssemblygen.sourceLineMap || []).slice();
    const displayLines = [];
    const displayMap = [];
    for(let i = 0; i < rawLines.length; i++) {
      let line = rawLines[i];
      let sourceLine = rawMap[i] || 0;
      // Match the original display normalization: (jmp)\n -> "$1 ".
      while(/jmp$/i.test(line) && i + 1 < rawLines.length) {
        i++;
        line += " " + rawLines[i];
        if(!sourceLine) sourceLine = rawMap[i] || 0;
      }
      displayLines.push(line);
      displayMap.push(sourceLine ? sourceLine + leadingLines : 0);
    }
    const displayCode = displayLines.join("\n");
    bssemblyElt.value = displayCode;
    updateLines(bssemblyLines, bssemblyElt.value);
    console.log(bssemblygen.registries);
    setBuildState("compiled");
    if(window.BssDebug && typeof window.BssDebug.setCompileInfo === "function") {
      window.BssDebug.setCompileInfo({
        source: originalSource,
        sourceLineOffset: leadingLines,
        bssemblyLineMap: displayMap,
        symbols: buildDebugSymbols(bssemblygen),
        assembly: displayCode,
        assemblyLineCount: displayLines.length,
      });
    }
    notifyEditorCompile({
      ok: true,
      source: originalSource,
      assembly: displayCode,
      generator: bssemblygen,
      sourceLineOffset: leadingLines,
      lineMap: displayMap,
    });
    return true;
  } catch (error) {
    console.log(error);
    document.getElementById("compiler-errors").innerText += error.message;
    setBuildState("error");
    if(window.BssDebug && typeof window.BssDebug.clearCompileInfo === "function") {
      window.BssDebug.clearCompileInfo();
    }
    notifyEditorCompile({
      ok: false,
      source: originalSource,
      message: error && error.message ? error.message : String(error),
      error,
    });
    return false;
  }
}

initEditorIntelligence();
compileBscript(bscriptElt.value);
bssembly(bssemblyElt.value);
notifyEditorAssembly(binary.value);
readable(bssemblyElt.value); 
updateLines(binaryLines, binary.value);
document.getElementById("bscript-syntax").innerHTML = syntaxBscript(bscriptElt.value);
binary.addEventListener("input", (e)=>{
  updateLines(binaryLines, e.target.value);
});

document.getElementById("bscript-compile-v2").addEventListener("click", () => {
  localStorage.setItem("bscript", bscriptElt.value);
  compileBscript(bscriptElt.value);
  bssembly(bssemblyElt.value);
  notifyEditorAssembly(binary.value);
  readable(bssemblyElt.value);
});

document.getElementById("debug-open").addEventListener("click", () => {
  if(!bscriptElt.value.trim()) {
    document.getElementById("compiler-errors").innerText = "Nothing to debug: write some Bscript first.";
    document.getElementById("compiler-errors").focus?.();
    return;
  }
  localStorage.setItem("bscript", bscriptElt.value);
  const ok = compileBscript(bscriptElt.value);
  if(!ok) return;
  bssembly(bssemblyElt.value);
  notifyEditorAssembly(binary.value);
  readable(bssemblyElt.value);
  if(window.BssDebug) window.BssDebug.openFromEditor();
});

document.getElementById("binary-emulate-v2").addEventListener("click", () => {
  if(window.BssDebug && typeof window.BssDebug.exitDebugMode === "function") {
    window.BssDebug.exitDebugMode();
  }
  document.getElementById("log").innerText  = "";
  document.getElementById("popup").classList.toggle("hidden");
  document.getElementById("main").style.display = "none";
  localStorage.setItem("bscript", bscriptElt.value);
  if(bscriptElt.value != "") {
	compileBscript(bscriptElt.value);
  }
  if(bssemblyElt.value != "") {
	bssembly(bssemblyElt.value);
  }
  notifyEditorAssembly(binary.value);
  readable(bssemblyElt.value);
  emulate(binary.value);
  document.getElementById("screen").focus({ preventScroll: true });
});
