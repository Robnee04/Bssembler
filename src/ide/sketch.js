let bssemblyElt, bssemblyLines;
let binary, decimal, binaryLines;
let compile;
let download1, download2;
let registries = [];
let storedVars = {};
let constants = {};
let insts = [];
let constSets = "";
let editorFitRaf = 0;

const BUILD_STATE_LABELS = {
  ready: "Ready",
  compiled: "Compiled",
  assembled: "Assembled",
  error: "Compile error",
};

function setBuildState(state) {
  if(!Object.prototype.hasOwnProperty.call(BUILD_STATE_LABELS, state)) state = "ready";
  const el = document.getElementById("build-state");
  if(!el) return;
  el.textContent = BUILD_STATE_LABELS[state];
  el.dataset.state = state;
}

function updateEditorRowCollapseState() {
  const row = document.querySelector("#left .editor-bottom-row");
  if(!row) return;
  const cards = Array.from(row.children);
  row.classList.toggle("all-collapsed", cards.length > 0 && cards.every(card => card.classList.contains("collapsed")));
}

function setup() {
  // let pre = document.getElementById("documentation");
  // pre.innerText = "Documentation:\n\n"+doc;
  // pre.innerHTML += '<a href="https://editor.p5js.org/ask.plays03/full/eIyf4mZZu" target="_blank">bitmap drawer</a>';

  const cheatSheet = document.getElementById("cheat-sheet");
  if(cheatSheet) {
    const savedCheatSheet = localStorage.getItem("cheatSheetOpen");
    if(savedCheatSheet !== null) cheatSheet.open = savedCheatSheet === "true";
    cheatSheet.addEventListener("toggle", () => {
      localStorage.setItem("cheatSheetOpen", cheatSheet.open ? "true" : "false");
    });
  }

  // Bscript
  bscriptLines = document.getElementById("bscript-lines");
  bscriptElt = document.getElementById("bscript-code");
  bscriptElt.value = localStorage.getItem("bscript") || "";
  updateLines(bscriptLines, bscriptElt.value, 1);
  bscriptElt.addEventListener("input", (e)=>{
    updateLines(bscriptLines, e.target.value, 1);
    document.getElementById("bscript-syntax").innerHTML = syntaxBscript(e.target.value);
  });
  // document.getElementById("bscript-compile").addEventListener("click", (event)=>{
  //   localStorage.setItem("bscript", bscriptElt.value);
  //   bscript(bscriptElt.value);
  //   bssembly(bssemblyElt.value);
  //   readable(bssemblyElt.value);
  // });
  document.getElementById("bscript-download").addEventListener("click", (event)=>{
    let a = document.createElement('a');
    a.href = "data:application/octet-stream,"+encodeURIComponent(bscriptElt.value);
    a.download = 'bscript.txt';
    a.click();
  });
  document.getElementById("bscript-open").onclick = async ()=>{
    bscriptFile = await openFile();
    let fileData = await bscriptFile.getFile();
    bscriptElt.value = await fileData.text();
    updateLines(bscriptLines, bscriptElt.value, 1);
    document.getElementById("bscript-syntax").innerHTML = syntaxBscript(bscriptElt.value);
    scheduleEditorFit();
  }
  document.getElementById("bscript-save").onclick = ()=>{
    saveFile(bscriptFile, bscriptElt.value);
  }
  document.getElementById("bscript-save-as").onclick = async ()=>{
    bscriptFile = await saveFileAs(bscriptElt.value);
    document.getElementById("bscript-save-as").classList.add("hidden");
    document.getElementById("bscript-save").classList.remove("hidden");
  }

  // Bssembly
  bssemblyLines = document.getElementById("bssembly-lines");
  bssemblyElt = document.getElementById("bssembly-code");
  if(localStorage.getItem("code") != null) bssemblyElt.value = localStorage.getItem("code") || "";
  updateLines(bssemblyLines, bssemblyElt.value);
  bssemblyElt.addEventListener("input", (e)=>{
    updateLines(bssemblyLines, e.target.value);
  })
  compile = document.getElementById("bssembly-compile");
  compile.addEventListener("click", (event)=>{
    localStorage.setItem("code", bssemblyElt.value);
    bssembly(bssemblyElt.value);
    readable(bssemblyElt.value);
    setBuildState("assembled");
  });
  download1 = document.getElementById("bssembly-download");
  download1.addEventListener("mousedown", (event)=>{
    if(event.button == 0) {
      let a = document.createElement('a');
      a.href = "data:application/octet-stream,"+encodeURIComponent(bssemblyElt.value);
      a.download = 'bssembly.txt';
      a.click();
    }
  });
  document.getElementById("bssembly-open").onclick = async ()=>{
    bssemblyFile = await openFile();
    let fileData = await bssemblyFile.getFile();
    bssemblyElt.value = await fileData.text();
    updateLines(bssemblyLines, bssemblyElt.value);
    scheduleEditorFit();
  }
  document.getElementById("bssembly-save").onclick = ()=>{
    saveFile(bssemblyFile, bssemblyElt.value);
  }
  document.getElementById("bssembly-save-as").onclick = async ()=>{
    bssemblyFile = await saveFileAs(bssemblyElt.value);
    document.getElementById("bssembly-save-as").classList.add("hidden");
    document.getElementById("bssembly-save").classList.remove("hidden");
  }

  // Binary
  binaryLines = document.getElementById("binary-lines");
  binary = document.getElementById("binary-code");
  binary.placeholder = "Binary Output";
  decimal = document.getElementById("readable-code");
  decimal.placeholder = "Readable Output";
  //bscript(bscriptElt.value);
  // compileBscript(bscriptElt.value);
  // bssembly(bssemblyElt.value);
  // readable(bssemblyElt.value); 
  // updateLines(binaryLines, binary.value);
  // document.getElementById("bscript-syntax").innerHTML = syntaxBscript(bscriptElt.value);
  // binary.addEventListener("input", (e)=>{
  //   updateLines(binaryLines, e.target.value);
  //   // binary.style.height = "5px";
  //   // binary.style.height = (binary.scrollHeight)+"px";
  // });
  
  // decimal.addEventListener("input", (e)=>{
  //   updateLines(binaryLines, e.target.value);
  //   decimal.style.height = "5px";
  //   decimal.style.height = (decimal.scrollHeight)+"px";
  // });
  
  // createElement("br");
  download2 = document.getElementById("binary-download");//createElement("button", "download");
  download2.addEventListener("mousedown", (event)=>{
    if(event.button == 0) {
      let a = document.createElement('a');
      a.href = "data:application/octet-stream,"+encodeURIComponent(binary.value);
      a.download = 'binary.txt';
      a.click();
    }
  });
  document.getElementById("binary-open").onclick = async ()=>{
    binaryFile = await openFile();
    let fileData = await binaryFile.getFile();
    binary.value = await fileData.text();
    updateLines(binaryLines, binary.value);
    scheduleEditorFit();
  }
  document.getElementById("binary-save").onclick = ()=>{
    saveFile(binaryFile, binary.value);
  }
  document.getElementById("binary-save-as").onclick = async ()=>{
    binaryFile = await saveFileAs(binary.value);
    document.getElementById("binary-save-as").classList.add("hidden");
    document.getElementById("binary-save").classList.remove("hidden");
  }

  const setCloserState = (closer, card, target, collapsed) => {
    if(target) {
      target.classList.toggle("hidden", collapsed);
    }
    closer.classList.toggle("collapsed", collapsed);
    closer.setAttribute("aria-expanded", collapsed ? "false" : "true");
    const label = card && card.querySelector("h2") ? card.querySelector("h2").textContent.trim() : "panel";
    closer.setAttribute("aria-label", (collapsed ? "Expand " : "Collapse ") + label + " panel");
    closer.title = collapsed ? "Expand panel" : "Collapse panel";
    if(card) card.classList.toggle("collapsed", collapsed);
  };
  for (const closer of document.querySelectorAll("#main .closer")) {
    const targetId = closer.dataset.target;
    const target = targetId ? document.getElementById(targetId) : null;
    const card = closer.closest(".app-card");
    setCloserState(closer, card, target, target ? target.classList.contains("hidden") : closer.classList.contains("collapsed"));
    closer.addEventListener("click", () => {
      const collapsed = target ? !target.classList.contains("hidden") : !closer.classList.contains("collapsed");
      setCloserState(closer, card, target, collapsed);
      updateEditorRowCollapseState();
      scheduleEditorFit();
    });
  }

  if(typeof ResizeObserver !== "undefined") {
    const editorResizeObserver = new ResizeObserver(() => scheduleEditorFit());
    for (const scroll of document.querySelectorAll("#main .editor-scroll")) {
      editorResizeObserver.observe(scroll);
    }
  }
  updateEditorRowCollapseState();
  window.addEventListener("resize", scheduleEditorFit);
  scheduleEditorFit();

  // ROM image import/export (.bsrom text file)
  const romFile = document.getElementById("rom-file");
  document.getElementById("rom-import").addEventListener("click", () => {
    romFile.value = "";
    romFile.click();
  });
  romFile.addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      importRomText(text);
    } catch (err) {
      alert("Could not import ROM: " + err.message);
    }
    e.target.value = "";
  });
  document.getElementById("rom-export").addEventListener("click", () => {
    const blob = new Blob([exportRomText()], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "rom.bsrom";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

function dec2bin(dec) {
  const bin = ((dec << 2) >>> 2).toString(2);
  return bin.padStart(Math.ceil(bin.length/8)*8, '0');
}

function hex2bin(hex) {return (parseInt(hex, 16).toString(2)).padStart(8, '0');}

function bssembly(code) {
  if(code == "") return;

  // Tokenize while retaining each token's Bssembly line number. The old
  // whole-string replaceP passes collapsed comments/blank lines; doing the
  // same work per line keeps the output identical while giving the debugger
  // a reliable byte -> Bssembly-line -> Bscript-line map.
  const items = [];
  const rawLines = code.split("\n");
  for(let lineId=0; lineId<rawLines.length; lineId++) {
    let line = rawLines[lineId].replace(/;.*?$/, "");
    line = line.replace(/(?<=^|\s|\n|\(|,)(\d+)([a-zA-Z]\d+)(?=$|\s|\n|\)|,)/ig, (match, p1, p2) => {
      if(p2 == "u16") {
        const major = Math.floor(parseInt(p1)/256);
        const minor = parseInt(p1)%256;
        return major+" "+minor;
      }
      return p1;
    });
    const tokens = line.split(/\s/);
    for(const token of tokens) {
      if(token === "") continue;
      items.push({ text: token, lineId });
    }
  }

  const replaceToken = (item, text) => {
    const parts = text.split("\n");
    return parts.map(part => ({ text: part, lineId: item.lineId }));
  };

  // Number literals -> packed bytes.
  let nextItems = [];
  for(const item of items) {
    if(item.text.length > 0 && /^\d+$/.test(item.text)) {
      const bin = dec2bin(item.text);
      const text = bin.padStart(Math.ceil(bin.length/8)*8, '0').match(/.{1,8}/g).join("\n");
      nextItems.push(...replaceToken(item, text));
    } else {
      nextItems.push(item);
    }
  }
  items.length = 0;
  items.push(...nextItems);

  // Mnemonics -> opcode bytes.
  for(const item of items) {
    if(/^[A-Z][0-9A-Z]{1,15}$/i.test(item.text)) {
      const index = CMDs.indexOf(item.text.toUpperCase());
      if(index != -1) item.text = dec2bin(index).padStart(8, '0');
    }
  }

  // 0x-prefixed byte runs -> packed bytes.
  nextItems = [];
  for(const item of items) {
    const hexMatch = /^0x(([0-9A-Z]{1,2})+)$/i.exec(item.text);
    if(hexMatch) {
      let res = "";
      for(const str of hexMatch[1].match(/.{1,2}/gi)) {
        res += hex2bin(str).padStart(8, '0') + "\n";
      }
      nextItems.push(...replaceToken(item, res.slice(0, -1)));
    } else {
      nextItems.push(item);
    }
  }
  items.length = 0;
  items.push(...nextItems);

  const arr = items;
  const locs = {};
  for(let i=0; i<arr.length; i++) {
    const text = arr[i].text;
    const match = text.match(/^TO:(-*\d+)$/i);
    if(match) {
      const loc = dec2bin((match[1]-i)+32768).padStart(16, '0');
      const lineId = arr[i].lineId;
      arr[i] = { text: loc.slice(0, 8), lineId };
      arr.splice(i+1, 0, { text: loc.slice(8, 16), lineId });
      i++;
    } else if(text.match(/^TO:(.*)$/i)) {
      arr.splice(i+1, 0, { text: "REMOVE", lineId: arr[i].lineId });
      i++;
    }
    if(arr[i] && arr[i].text.match(/^LOC:(.*)$/i)) {
      const found = arr[i].text.match(/^LOC:(.*)$/i);
      locs[found[1]] = i;
      arr.splice(i, 1);
      i--;
    }
  }

  const locKeys = Object.keys(locs);
  for(const anchor of locKeys) {
    const i = locs[anchor];
    const toRegex = new RegExp('TO:' + anchor + '$', 'i');
    for(let j=0; j<arr.length; j++) {
      if(arr[j] && arr[j].text.match(toRegex)) {
        if(!arr[j+1] || arr[j+1].text !== "REMOVE") alert("compiler failed to compile jump instruction");
        const lineId = arr[j].lineId;
        const diff = i-j;
        const loc = dec2bin(diff+32768).padStart(16, '0');
        arr[j] = { text: loc.slice(0, 8), lineId };
        if(arr[j+1]) {
          arr[j+1] = { text: loc.slice(8, 16), lineId };
        } else {
          arr.splice(j+1, 0, { text: loc.slice(8, 16), lineId });
        }
      }
    }
  }

  const kept = arr.filter(item => item.text !== "REMOVE");
  const originLines = [];
  for(const item of kept) {
    if(/^[01]{8}$/.test(item.text)) {
      originLines.push(item.lineId);
    } else if(item.text !== "") {
      originLines.push(null);
    }
  }
  code = kept.map(item => item.text).join("\n");
  binary.value = code;
  window.__bssAssemblerByteLineOrigins = originLines;
  updateLines(binaryLines, binary.value);
}
function readable(code) {
  if(code == "") return;
  code = code.replace(/;.*?$/gm, "");
  code = code.replace(/^\n+/, "").replace(/\n+$/, "");
  code = code.replace(/\n+/g, "\n");
  code = code.replace(/(?<=^|\s|\n|\(|,)(\d+)([a-zA-Z]\d+)(?=$|\s|\n|\)|,)/ig, (match, p1, p2) => {
    if(p2 == "u16") return p1+"\n";
    return p1
  });
  code = code.replaceP(/^\d+$/g, match => {
    const bin = dec2bin(match);
    return bin.padStart(8, '0');
  });
  
  // code = code.replaceP(/^[A-Z]{3}$/gi, match => {
  //   if(CMDs.indexOf(match.toUpperCase()) != -1) return dec2bin(CMDs.indexOf(match.toUpperCase())).padStart(8, '0');
  //   else return match;
  // });
  code = code.replaceP(/^0x(([0-9A-Z]{1,2})+)$/ig, (match, p1) => {
    let res = "";
    for(let str of p1.match(/.{1,2}/gi)) {
      res += hex2bin(str).padStart(8, '0')+"\n";
    }
    return res.slice(0, -1);
  });
  
  let arr = code.split(/\n/);
  let locs = {};
  for(let i=0; i<arr.length; i++) {
    const match = arr[i].match(/^TO:(-*\d+)$/i);
    if(match) {
      arr[i] = (match[1]-i);
      arr.splice(i+1, 0, "");
      i++;
    } else if(arr[i].match(/^TO:(.*)$/i)) {
      arr.splice(i+1, 0, "REMOVE");
      i++;
    }
    if(arr[i].match(/^LOC:(.*)$/i)) {
      let found = arr[i].match(/^LOC:(.*)$/i);
      locs[found[1]] = i;
      arr.splice(i, 1);
      i--;
    }
  }
  let locKeys = Object.keys(locs);
  for(const anchor of locKeys) {
    let i = locs[anchor];
    // console.log(anchor, i);
    for(let j=0; j<arr.length; j++) {
      if(typeof arr[j] === 'string' && arr[j].match(new RegExp('TO:'+anchor+'$', 'i'))) {
        if(arr[j+1] != "REMOVE") alert("compiler failed to compile jump instruction");
        let diff = i-j;
        //let loc = dec2bin(diff+32768).padStart(16, '0');
        // if(diff < 0) loc = dec2bin(-diff).padStart(16, '0');
        arr[j] = diff;//loc.slice(0, 8);
        arr[j+1] = '';//loc.slice(8, 16);
      }
    }
  }
  // console.log(arr.slice(0));
  // arr = arr.map((a, b)=> b+":"+a); //line numbers
  arr = arr.filter((a)=> a !== "REMOVE");
  arr = arr.map((a)=> a === 'EMPTY' ? '' : a);
  code = arr.join("\n");
  // binary.value = code;
  decimal.value = code.split("\n").map((a)=>{
    if(typeof a === 'number') return a;
    else if(!isNaN(parseInt(a, 2))) return parseInt(a, 2);
    else return a;
  }).join("\n");
  scheduleEditorFit();
}

function bscript(code) {
  if(code == "") return;
  constSets = "";
  registries = [];
  storedVars = {};
  constants = {};
  code = code.replace(/;.*?$/gm, "");
  code = code.replace(/^\n+/, "").replace(/\n+$/, "");
  code = code.replace(/(?<=^|\s|\n|\(|,)0x(([0-9A-Z]{1,2})+)(?=$|\s|\n|\)|,)/ig, (match, p1) => {
    let res = "";
    for(let str of p1.match(/.{1,4}/gi)) {
      // console.log(str);
      res += parseInt(str, 16)+" ";//hex2bin(str).padStart(8, '0')+"\n";
    }
    return res.slice(0, -1);
  });
  code = code.replace(/(?<=^|\s|\n|\(|,)(\d+)([a-zA-Z]\d+)(?=$|\s|\n|\)|,)/ig, (match, p1, p2) => {
    // console.log(match);
    if(p2 == "u16") {
      let major = Math.floor(parseInt(p1)/256);
      let minor = parseInt(p1)%256;
      return major+", "+minor;
    } else {
      return p1;
    }
  });
  code = code.replace(/\n+/g, "\n");
  // code = code.replace(/[^\S\r\n]+/g, "");//No whitespace
  insts = code.split("\n");
  let ifStack = [];
  for(let i=0; i<insts.length; i++) {
    let found = insts[i].match(/^(.+?)\s*=\s*(.+?)\s*\+\s*(.+)$/);
    if(found) {
      insts[i] = `ADD ${parseParam(found[2])} ${parseParam(found[3])} ${parseParam(found[1])}`;
      continue;
    }
    found = insts[i].match(/^(.+?)\s*\+=\s*(.+)$/);
    if(found) {
      insts[i] = `ADD ${parseParam(found[1])} ${parseParam(found[2])} ${parseParam(found[1])}`;
      continue;
    }
    found = insts[i].match(/^(.+?)\s*=\s*(.+?)\s*\*\s*(.+)$/);
    if(found) {
      insts[i] = `MLT ${parseParam(found[2])} ${parseParam(found[3])} ${parseParam(found[1])}`;
      continue;
    }
    found = insts[i].match(/^(.+?)\s*\*=\s*(.+)$/);
    if(found) {
      insts[i] = `MLT ${parseParam(found[1])} ${parseParam(found[2])} ${parseParam(found[1])}`;
      continue;
    }
    found = insts[i].match(/^(.+?)\s*=\s*(.+?)\s*\-\s*(.+)$/);
    if(found) {
      insts[i] = `SUB ${parseParam(found[2])} ${parseParam(found[3])} ${parseParam(found[1])}`;
      continue;
    }
    found = insts[i].match(/^(.+?)\s*\-=\s*(.+)$/);
    if(found) {
      insts[i] = `SUB ${parseParam(found[1])} ${parseParam(found[2])} ${parseParam(found[1])}`;
      continue;
    }
    found = insts[i].match(/^if\s*\((.+?)\)\s*{$/);
    if(found) {
      insts[i] = `EQL ${parseParam(found[2])} ${parseParam(found[3])} ${parseParam(found[1])}`;
      continue;
    }
    found = insts[i].match(/^(.+?)\s*=\s*(.+?)\((.*)\)\s*$/);
    if(found) {
      insts[i] = found[2].toUpperCase()+" ";
      if(found[3] != "") {
        let params = found[3].split(",");
        for(let j=0; j<params.length; j++) {
          let param = params[j].replace(/\s+/g, "");
          // console.log(param);
          insts[i] += parseParam(param)+" ";
        }
      }
      insts[i] += getVarIndex(found[1]);
      continue;
    }
    found = insts[i].match(/^(.+?)\((.*)\)\s*$/);
    if(found) {
      insts[i] = found[1].toUpperCase()+" ";
      if(found[2] != "") {
        let params = found[2].split(",");
        for(let j=0; j<params.length; j++) {
          let param = params[j].replace(/\s+/g, "");
          // console.log(param);
          insts[i] += parseParam(param)+" ";
        }
      }
      continue;
    }
    found = insts[i].match(/^const\s*(.+?)\s*=\s*(\d+)$/);
    if(found) {
      insts[i] = `SET ${getVarIndex(found[1])} ${found[2]}`;
      constants[found[2]] = getVarIndex(found[1]);
      continue;
    }
    found = insts[i].match(/^const\s*(.+?)\s*=\s*(.+)$/);
    if(found) {
      insts[i] = `CPY ${getVarIndex(found[2])} ${getVarIndex(found[1])}`;
      constants[found[2]] = getVarIndex(found[1]);
      continue;
    }
    found = insts[i].match(/^var\s*(.+?)\s*=\s*(\d+)$/);
    if(found) {
      if(found[2] != 0) insts[i] = `SET ${getVarIndex(found[1])} ${found[2]}`;
      else {
        getVarIndex(found[1]);
        insts.splice(i, 1);
        i--;
      }
      continue;
    }
    found = insts[i].match(/^var\s*(.+?)\s*=\s*(.+)$/);
    if(found) {
      if(found[2] != 0) insts[i] = `CPY ${getVarIndex(found[2])} ${getVarIndex(found[1])}`;
      else {//optimize away sets to 0
        getVarIndex(found[1]);
        insts.splice(i, 1);
        i--;
      }
      continue;
    }
    found = insts[i].match(/^(.+?)\s*=\s*(\d+)$/);
    if(found) {
      insts[i] = `SET ${getVarIndex(found[1])} ${found[2]}`;
      continue;
    }
    found = insts[i].match(/^(.+?)\s*=\s*(.+)$/);
    if(found) {
      insts[i] = `CPY ${getVarIndex(found[2])} ${getVarIndex(found[1])}`;
      continue;
    }
  }
  
  // res = res.replace(/\n+$/, "");
  // insts = insts.filter((a)=> a !== "REMOVE");
  code = insts.join("\n");
  code = constSets+code;
  // console.log(code);
  bssemblyElt.value = code;
  updateLines(bssemblyLines, bssemblyElt.value);
}

function getVarIndex(str) {
  let found = registries.indexOf(str);
  if(found != -1) {
    return found;
  } else {
    for(let i = 0; i<256; i++) {
      if(typeof registries[i] === 'undefined') {
        registries[i] = str;
        return i;
      }
    }
    alert("no registries");
  }
}

function getNumIndex(str) {
  if(typeof constants[str] !== 'undefined') {
    return constants[str];
  } else {
    for(let i = 0; i<256; i++) {
      if(typeof registries[i] === 'undefined') {
        if(str != 0) constSets += `SET ${i} ${str}\n`;
        registries[i] = str;
        constants[str] = i;
        return i;
      }
    }
    alert("no registries");
  }
}

function parseParam(param) {
  // let p = param.replace(/\s/g, ''); //TODO: better number parsing
  let int = parseInt(param);
  if(!isNaN(int)) {
    return getNumIndex(int);
  } else if(param.match(/^\s*TO:/i)) {
    return param;
  } else {
    return getVarIndex(param);
  }
}

String.prototype.replaceP = function (str, callback) {
  let arr = this.split(/\s/);
  for(let i in arr) {
    arr[i] = arr[i].replace(str, callback);
  }
  return arr.join("\n");
}

function makeLines(elt, str) {
  let len = str.match(/\n/g).length+1;
  elt.innerHTML = "";
  for(let i=0; i<len; i++) {
    elt.innerHTML += `<span>${i}</span>`;
    // if(i != arr.length-1) binaryLines.innerText += "\n";
  }
}

function updateLines(elt, str, start=0) {
  let len = 1;
  if(str.match(/\n/g)) len = str.match(/\n/g).length+1;
  if(len > 2000) {
    if(elt.childElementCount) elt.innerHTML = "";
    scheduleEditorFit();
    return;
  }
  let spans = '';
  let i = elt.childElementCount;
  while (len > i) {
    // spans += `${i}\n`;
    spans += `<span>${i+start}</span>`;
    i++;
    // elt.innerHTML += `<span>${elt.childElementCount}</span>`;
  }
  if(spans != '') elt.innerHTML += spans;
  while (len < elt.childElementCount) {
    elt.lastChild.remove();
  }
  scheduleEditorFit();
}

function editorLineCount(str) {
  const value = String(str ?? "");
  const matches = value.match(/\n/g);
  return 1 + (matches ? matches.length : 0);
}

function editorMaxLineLength(str) {
  let max = 1;
  const lines = String(str ?? "").split("\n");
  for (const line of lines) {
    const len = line.replace(/\t/g, "  ").length;
    if(len > max) max = len;
  }
  return max;
}

function editorMetrics(ta) {
  const style = getComputedStyle(ta);
  const container = ta.closest(".code-container");
  const containerStyle = container ? getComputedStyle(container) : null;
  return {
    lineHeight: parseFloat(style.lineHeight) || 20,
    padX: (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0),
    padY: containerStyle
      ? (parseFloat(containerStyle.paddingTop) || 0) + (parseFloat(containerStyle.paddingBottom) || 0)
      : 0,
  };
}

// Measure how many visual rows each logical line occupies at the given
// content width. The mirror uses the same wrapping rules as the textarea so
// line numbers can grow with wrapped lines and stay aligned with the code.
function measureWrappedRows(ta, contentWidth, lines, lineHeight) {
  const style = getComputedStyle(ta);
  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.cssText =
    "position:absolute;left:-100000px;top:0;visibility:hidden;pointer-events:none;" +
    "margin:0;padding:0;border:0;box-sizing:border-box;white-space:pre-wrap;" +
    "overflow-wrap:anywhere;word-break:normal;" +
    "font-family:" + style.fontFamily + ";font-size:" + style.fontSize +
    ";font-weight:" + style.fontWeight + ";font-style:" + style.fontStyle +
    ";line-height:" + style.lineHeight + ";letter-spacing:" + style.letterSpacing +
    ";tab-size:" + style.tabSize + ";width:" + contentWidth + "px;";
  const rowEls = [];
  for(let i = 0; i < lines.length; i++) {
    const row = document.createElement("div");
    row.style.cssText =
      "margin:0;padding:0;white-space:pre-wrap;overflow-wrap:anywhere;min-height:" + lineHeight + "px;";
    row.textContent = lines[i].length ? lines[i] : "\u200b";
    mirror.appendChild(row);
    rowEls.push(row);
  }
  document.body.appendChild(mirror);
  const rows = new Array(lines.length);
  for(let i = 0; i < rowEls.length; i++) {
    const height = rowEls[i].getBoundingClientRect().height;
    rows[i] = Math.max(1, Math.round(height / lineHeight));
  }
  mirror.remove();
  return rows;
}

// The editors auto-size their textareas to their wrapped content and let the
// surrounding .editor-scroll element own vertical scrolling. This keeps line
// numbers, the syntax overlay, and the editable text in lockstep.
function fitSingleEditor(ta, scroll) {
  if(!ta || !scroll) return;
  if(ta.closest(".hidden")) return;
  if(scroll.clientWidth <= 0 || scroll.clientHeight <= 0) return;
  const metrics = editorMetrics(ta);
  const lines = ta.value.split("\n");
  const container = ta.closest(".code-container");
  const gutter = container ? container.querySelector(".line-numbers") : null;
  const hasGutter = !!(gutter && gutter.childElementCount);
  const gutterWidth = hasGutter ? gutter.getBoundingClientRect().width : 0;
  const width = Math.max(80, scroll.clientWidth - gutterWidth);
  ta.style.width = width + "px";
  const contentWidth = Math.max(1, width - metrics.padX);
  const rows = (!hasGutter && lines.length > 1000)
    ? lines.map(() => 1)
    : measureWrappedRows(ta, contentWidth, lines, metrics.lineHeight);
  let totalRows = 0;
  for(let i = 0; i < rows.length; i++) totalRows += rows[i];
  if(hasGutter && gutter.children.length === rows.length) {
    for(let i = 0; i < rows.length; i++) {
      gutter.children[i].style.height = (rows[i] * metrics.lineHeight) + "px";
    }
  }
  const minHeight = Math.max(metrics.lineHeight, scroll.clientHeight - metrics.padY);
  ta.style.height = Math.max(minHeight, totalRows * metrics.lineHeight) + "px";
}

function fitBinaryEditors() {
  if(!binary || !decimal) return;
  const scroll = document.getElementById("binary-scroll");
  if(!scroll || scroll.classList.contains("hidden")) return;
  if(scroll.clientWidth <= 0 || scroll.clientHeight <= 0) return;
  const binaryMetrics = editorMetrics(binary);
  const readableMetrics = editorMetrics(decimal);
  const lines = Math.max(editorLineCount(binary.value), editorLineCount(decimal.value));
  const container = document.getElementById("binary-container");
  const gutter = container ? container.querySelector(".line-numbers") : null;
  const gutterWidth = gutter && gutter.childElementCount ? gutter.getBoundingClientRect().width : 0;
  const binaryWidth = binary.offsetWidth || (8 * (parseFloat(getComputedStyle(binary).fontSize) || 13) + binaryMetrics.padX);
  const readableMin = Math.max(80, scroll.clientWidth - gutterWidth - binaryWidth);
  const readableLen = editorMaxLineLength(decimal.value);
  decimal.style.width = `max(${readableMin}px, calc(${readableLen}ch + ${readableMetrics.padX}px))`;
  const minHeight = Math.max(binaryMetrics.lineHeight, scroll.clientHeight - binaryMetrics.padY);
  const height = Math.max(minHeight, lines * binaryMetrics.lineHeight) + "px";
  binary.style.height = height;
  decimal.style.height = height;
}

function fitAllEditors() {
  fitSingleEditor(bscriptElt, document.getElementById("bscript-scroll"));
  fitSingleEditor(bssemblyElt, document.getElementById("bssembly-scroll"));
  fitBinaryEditors();
}

function scheduleEditorFit() {
  if(editorFitRaf) return;
  editorFitRaf = requestAnimationFrame(() => {
    editorFitRaf = 0;
    fitAllEditors();
  });
}

/*  Syntax highlighting */

function removeRegex (match, p1, p2) {
  var res = p2;
  while (res.match(/\{'.*?'\{.*?\}'.*?'\}/g)) {
      res = res.replace(/\{'.*?'\{(.*?)\}'.*?'\}/g, '$1');
  }
  return "{'" + p1 + "'{" + res + "}'" + p1 + "'}";
}

function syntaxBscript(code) {
  var res = code
  .replace(/(".*?"|'.*?')/g, "{'str'{$1}'str'}")
  .replace(/(;.*)(?=$|\n)/g, "{'cmnt'{$1}'cmnt'}")
  .replace(/([^\w]|^)([\d\.]+([a-zA-Z]\d+){0,1})(?=[^\w]|$)/g, "$1{'num'{$2}'num'}")
  //.replace(/(\=|\+|\-|\*|\/)/g, "{'math'{$1}'math'}")
  .replace(/(\s|\n|{|}|^)(var|print|func|end|if|else|input|new|class|this|import|export|from|as|jmp)(\s|\(|\.|$)/g, "$1{'term'{$2}'term'}$3")
  .replace(/(?<=\s|\n|\(|{|}|^)((loc|to):)/ig, "{'term'{$1}'term'}")
  .replace(/(\s|\n|\()([A-Z0-9]+)(\s|=|;|\)|,|$)/g, "$1{'cnst'{$2}'cnst'}$3")
  .replace(/(\s|\n|\()([A-Z]\w*?[a-z]+\w*?)(\s|=|;|\(|\)|,|$)/g, "$1{'cls'{$2}'cls'}$3")
  .replace(/(?<=\s|\n|.|\(|^)([a-z]\w*?)(\s*)\(/g, "{'fun'{$1}'fun'}$2\(")
  .replace(/(\.)(\w+)/g, "$1{'obj'{$2}'obj'}")
  .replace(/(\w+)(\.)/g, "{'obj'{$1}'obj'}$2")
  .replace(/\{'(str)'\{(.*?)\}'str'\}/g, removeRegex)
  .replace(/\{'(cmnt)'\{(.*?)\}'cmnt'\}/g, removeRegex)
  .replace(/\&/g, '&amp;');
  while(res.match(/\{'.*?'\{.*?\}'.*?'\}/g)) res = res.replace(/\{'(.*?)'\{(.*?)\}'.*?'\}/g, "<span class='$1'>$2</span>");
  return res.replace(/\n/g, "<br>");
}

/**
 * STR - store <source> {[location][location]}
 * GET - read {[location][location]} <target>
 * EXE - execute code in registries <location>
 */

// let fileHandle;



async function openFile() {
  let [fileHandle] = await window.showOpenFilePicker();
  return fileHandle;
}

async function saveFile(fileHandle, fileData) {
  let stream = await fileHandle.createWritable();
  await stream.write(fileData);
  await stream.close();
}

async function saveFileAs(fileData) {
  const opts = {
    types: [{
      description: 'Text file',
      accept: {'text/plain': ['.txt']},
    }],
  };
  let fileHandle = await window.showSaveFilePicker(opts);
  saveFile(fileHandle, fileData);
  return fileHandle;
}

const registerServiceWorker = async () => {
  if ("serviceWorker" in navigator) {
    try {
      // Default scope is the directory containing sw.js, so this works both at
      // the local server root and when hosted under a deployment subpath.
      const registration = await navigator.serviceWorker.register("./sw.js");
      if (registration.installing) {
        console.log("Service worker installing");
      } else if (registration.waiting) {
        console.log("Service worker installed");
      } else if (registration.active) {
        console.log("Service worker active");
      }
    } catch (error) {
      console.error(`Registration failed with ${error}`);
    }
  }
};

// CMD name : number of arguments
const ARGs = {
  'EXT': 0,
  'SET': 2,
  'CLR': 0,
  'CPY': 2,
  'ADD': 3,
  'MLT': 3,
  'INC': 1,
  'JMP': 1,
  'BMP': -3,
  'CLB': 0,
  'OUT': 1,
  'INP': 1,
  'DLY': 1,
  'IPT': 6,//deprecated
  'STR': 0,//deprecated
  'GET': 0,//deprecated
  'SUB': 3,
  'PUT': 3,//deprecated
  'RET': 3,//deprecated
  'EQL': 3,
  'LFT': 4,
  'LTH': 3,
  'GTH': 3,
  'DEC': 1,
  'BTN': 2,
  'RND': 3,
  'BSL': 2,
  'BSR': 2,
  'EXE': 0,//deprecated
  'PNT': 2,
  'TEX': 6,//deprecated
  'TXT': 3,//deprecated
  'DLT': 1,
  'SYN': 0,
  'COL': 1,
  'RGB': 3,
  'PSH': 1,
  'POP': 0,
  'NEQ': 3,
  'SIN': 2,
  'COS': 2,
  'MPOS': 2,
  'MBTN': 2,
  'SND': 4,
  'SET16': 3,
  'CLR16': 1,
  'CPY16': 2,
  'INC16': 1,
  'DEC16': 1,
  'ADD16': 3,
  'SUB16': 3,
  'MLT16': 3,
  'BSL16': 2,
  'BSR16': 2,
  'EQL16': 3,
  'NEQ16': 3,
  'LTH16': 3,
  'GTH16': 3,
  'INP16': 1,
  'OUT16': 1,
  'IPT16': 3,
  'PUT16': 2,
  'RET16': 2,
  'TEX16': 5,
  'TXT16': 4,
  'PXL': 5,
  'XPT16': 3,
  'GPBTN': 3,
  'GPJOY': 3,
  'POLY': 3,
  'POLYAT': 5,
  'SNDC': 4,
  'WAVE': 2,
  'AND': 3,
  'OR': 3,
  'XOR': 3,
  'NOT': 2,
  'DIV': 3,
  'MOD': 3,
  'AND16': 3,
  'OR16': 3,
  'XOR16': 3,
  'NOT16': 2,
  'DIV16': 3,
  'MOD16': 3,
  'RND16': 3,
  'SIN16': 2,
  'COS16': 2,
  'TIME16': 1,
  'FRAME16': 1,
  'OCLK': 1,
  'FPS16': 1,
  'RAMH16': 1,
  'FONT': 1,
  'ROMB': 1,
  'MESHDEF': 5,
  'SCENE': 6,
  'MESH': 8,
  'MSHOW': 0,
  'RECT': 4,
  'TXCOL': 7,
  'HALT': 0,
  'TEXPOLY': 4,
  'TEXMESHDEF': 8,
  'BILLB': 5,
  'FOG': 5,
  'PATCH': 2,
  'PTAB': 1,
  'COLDEF': 5,
  'COLFLOOR': 9,
  'COLCEIL': 9,
  'COLWALL': 10,
  'SMPTAB': 2,
  'SMP': 3,
  'SMPSTOP': 1,
}

const CMDs = Object.keys(ARGs);
setup();
registerServiceWorker();