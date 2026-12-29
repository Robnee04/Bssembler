let rCv = document.getElementById("registries");
let mCv = document.getElementById("memory");
let sCv = document.getElementById("screen");
let tCv = new OffscreenCanvas(256, 256);
let rCtx = rCv.getContext("2d");
let mCtx = mCv.getContext("2d");
let sCtx = sCv.getContext("2d");
let tCtx = tCv.getContext("2d");
let aCtx = null;
// Cache decoded TEX16 textures for the current RAM contents/color.
let textureVersion = 0;
let textureCacheVersion = -1;
const textureCache = new Map();
const SOUND_WAVES = ["square", "sawtooth", "triangle", "noise", "sine"];
const SOUND_CHANNELS = SOUND_WAVES.length;
let soundVoices = new Array(SOUND_CHANNELS).fill(null);
let soundChannelWaves = Array.from({ length: SOUND_CHANNELS }, (_, i) => i);

let rData = [];
let mData = [];
let bin = "";
let hdd = "";

let width = 256;
let height = 128;
let ramHeight = 8;
let bits = 8;
const MAX_RAM_HEIGHT = 2048; // 2048 rows * 32 bytes = 65536 bytes (64 KB)
const MAX_TARGET_FPS = 360;
let userMemoryHeight = 128;
let userTargetFps = 0;
let targetFps = 0;
let userOverclocked = false;
let renderTimeout = 0;
let renderRaf = 0;
let memoryDirty = true;
let lastMemoryDraw = 0;
let memoryBaseCv = document.createElement("canvas");
let memoryBaseCtx = memoryBaseCv.getContext("2d");

let emulatorTime = performance.now();
// Hardware timer block: a free-running millisecond counter and a rendered
// frame counter, both 16-bit and reset with the machine.
let timerStartTime = performance.now();
let frameCounter = 0;
let posStack = [];
let mouseX = 0;
let mouseY = 0;
let keys = [];
let btns = [];

let scale = +(localStorage.getItem("scale") ?? 2);
document.getElementById("scale").value = scale;
let cursor = 0;
let exeTimeout = 0;
let overclocked = false;
let fontMode = 0;
let toSync = false;
let screenColor = localStorage.getItem("screenColor") ?? "#ffffff";
document.getElementById("screen-color").value = screenColor;
let logElt = document.getElementById("log");
let fpsElt = document.getElementById("screen-fps");
let targetElt = document.getElementById("target-fps");
let overclockBtn = document.getElementById("emulate-overclock");
let memoryHeightElt = document.getElementById("memory-height");

function normalizeTargetFps(value) {
  let rate = parseInt(value, 10);
  if(!Number.isFinite(rate) || rate < 0) rate = 0;
  if(rate > MAX_TARGET_FPS) rate = MAX_TARGET_FPS;
  return rate;
}

function normalizeRamHeight(value) {
  let rows = parseInt(value, 10);
  if(!Number.isFinite(rows)) rows = 128;
  if(rows < 1) rows = 1;
  if(rows > MAX_RAM_HEIGHT) rows = MAX_RAM_HEIGHT;
  return rows;
}

userTargetFps = normalizeTargetFps(localStorage.getItem("targetFps") || 0);
targetFps = userTargetFps;
targetElt.value = targetFps;
userMemoryHeight = normalizeRamHeight(memoryHeightElt.value);
height = userMemoryHeight;
memoryHeightElt.value = height;
let cursorElt = document.getElementById("cursor-pos");
let commandElt = document.getElementById("command");
let lastTime = performance.now();
let prevLog = "";
let stacks = 0;
let colors = [
  "#000000",
  "#626262",
  "#898989",
  "#ADADAD",
  "#FFFFFF",
  "#9F4E44",
  "#CB7E75",
  "#6D5412",
  "#A1683C",
  "#C9D487",
  "#9AE29B",
  "#5CAB5E",
  "#6ABFC6",
  "#887ECB",
  "#50459B",
  "#A057A3",
];

function initData() {
  rData.length = width * ramHeight;
  rData.fill(0);
  mData.length = width * height;
  mData.fill(0);
  textureVersion++;
  memoryDirty = true;
}

function markMemoryDirty() {
  memoryDirty = true;
}

function setMemoryHeight(rows, preserve) {
  rows = normalizeRamHeight(rows);
  const newLength = width * rows;
  if(preserve && rows === height && mData.length === newLength) return;
  if(preserve) {
    if(newLength > mData.length) {
      const oldLength = mData.length;
      mData.length = newLength;
      mData.fill(0, oldLength);
    } else if(newLength < mData.length) {
      mData.length = newLength;
    }
  } else {
    mData.length = newLength;
    mData.fill(0);
  }
  height = rows;
  memoryHeightElt.value = rows;
  textureVersion++;
  resize();
  markMemoryDirty();
}

function applyOverclock(flag, updateUser) {
  overclocked = !!flag;
  if(updateUser) userOverclocked = overclocked;
  overclockBtn.classList.toggle("active", overclocked);
  overclockBtn.setAttribute("aria-pressed", overclocked ? "true" : "false");
}

function cancelNextRender() {
  if(renderRaf) {
    cancelAnimationFrame(renderRaf);
    renderRaf = 0;
  }
  if(renderTimeout) {
    clearTimeout(renderTimeout);
    renderTimeout = 0;
  }
}

function scheduleNextRender() {
  cancelNextRender();
  if(targetFps <= 0) {
    renderRaf = requestAnimationFrame(render);
  } else {
    renderTimeout = setTimeout(render, 1000 / targetFps);
  }
}

function applyTargetFps(rate, updateUser) {
  targetFps = normalizeTargetFps(rate);
  targetElt.value = targetFps;
  if(updateUser) userTargetFps = targetFps;
  localStorage.setItem("targetFps", targetFps);
  scheduleNextRender();
}

function programRamHeight(rows) {
  if(rows <= 0) return;
  rows = normalizeRamHeight(rows);
  const newBytes = rows * (width / 8);
  const binaryBytes = Math.ceil(bin.length / 8);
  if(newBytes < binaryBytes || cursor >= newBytes) return;
  setMemoryHeight(rows, true);
}

function normalizeFontMode(mode) {
  mode = parseInt(mode, 10);
  if(!Number.isFinite(mode) || mode < 0) return 0;
  if(mode > 5) return 5;
  return mode;
}

function setFontMode(mode) {
  fontMode = normalizeFontMode(mode);
}

// caseMode: 0 = force uppercase, 1 = force lowercase, 2 = preserve case
function mapGlyphCode(code, caseMode) {
  if(caseMode === 2) return code;
  const upper = caseMode === 0;
  if(code >= 97 && code <= 122) return upper ? code - 32 : code;
  if(code >= 65 && code <= 90) return upper ? code : code + 32;
  return code;
}

const LARGE_SPECIAL_SHIFT = { 94: 2, 96: 2 }; // ^, `
// Large glyphs that extended taller or lower than the normal alphabet
// (rows 0..8, the 9 px cap height) are shortened to fit the same band:
// 36 $, 37 %, 40 (, 41 ), 44 ,, 47 /, 59 ;, 81 Q, 91 [, 92 \, 93 ],
// 95 _, 103 g, 106 j, 112 p, 113 q, 121 y, 123 {, 124 |, 125 }
const LARGE_FIT_ROWS = {
  36: ["...##...", "..####..", ".##..##.", ".##.....", "...##...", ".....##.", ".##..##.", "..####..", "...##..."],
  37: [".###....", "##.##...", "##.##.#.", ".###.##.", "...##...", "..##....", ".##.###.", "...##.##", "....###."],
  40: ["....##..", "...##...", "...##...", "..##....", "..##....", "..##....", "...##...", "...##...", "....##.."],
  41: ["..##....", "...##...", "...##...", "....##..", "....##..", "....##..", "...##...", "...##...", "..##...."],
  44: ["........", "........", "........", "........", "........", "........", "...###..", "...###..", "....##.."],
  47: [".....##.", ".....##.", "....##..", "....##..", "...##...", "...##...", "..##....", "..##....", ".##....."],
  59: ["........", "........", "...###..", "...###..", "........", "........", "...###..", "...###..", "....##.."],
  81: ["..####..", ".##..##.", ".##..##.", ".##..##.", ".##..##.", ".##..##.", ".##..##.", "..####..", ".....##."],
  91: ["..####..", "..##....", "..##....", "..##....", "..##....", "..##....", "..##....", "..##....", "..####.."],
  92: [".##.....", ".##.....", "..##....", "..##....", "...##...", "...##...", "....##..", "....##..", ".....##."],
  93: ["..####..", "....##..", "....##..", "....##..", "....##..", "....##..", "....##..", "....##..", "..####.."],
  95: ["........", "........", "........", "........", "........", "........", "........", "........", "########"],
 103: ["........", "........", "..#####.", ".##..##.", ".##..##.", ".##..##.", "..#####.", ".....##.", ".#####.."],
 106: ["....##..", "........", "..####..", "....##..", "....##..", "....##..", "....##..", "....##..", ".####..."],
 112: ["........", "........", ".#####..", ".##..##.", ".##..##.", ".##..##.", ".#####..", ".##.....", ".##....."],
 113: ["........", "........", "..#####.", ".##..##.", ".##..##.", ".##..##.", "..#####.", ".....##.", ".....##."],
 121: ["........", "........", ".##..##.", ".##..##.", ".##..##.", "..####..", "....##..", "...##...", "####...."],
 123: ["....##..", "...##...", "...##...", "..##....", ".##.....", "..##....", "...##...", "...##...", "....##.."],
 124: ["...##...", "...##...", "...##...", "...##...", "...##...", "...##...", "...##...", "...##...", "...##..."],
 125: ["..##....", "...##...", "...##...", "....##..", ".....##.", "....##..", "...##...", "...##...", "..##...."],
};

function isLargeSpecial(code) {
  return code === 94 || code === 96 || code === 105 || LARGE_FIT_ROWS[code] !== undefined;
}

function addGlyphToPath(rows, width, height, cellX, py) {
  for(let row = 0; row < height; row++) {
    const line = rows[row];
    let runStart = -1;
    for(let col = 0; col <= width; col++) {
      const lit = col < width && line.charCodeAt(col) === 35;
      if(lit && runStart < 0) runStart = col;
      else if(!lit && runStart >= 0) {
        sCtx.rect(cellX + runStart * scale, py + row * scale, (col - runStart) * scale, scale);
        runStart = -1;
      }
    }
  }
}

function drawLargeGlyph(code, x, y) {
  const cx = x * scale;
  const cy = y * scale;
  sCtx.fillStyle = screenColor;
  const fitRows = LARGE_FIT_ROWS[code];
  if(fitRows) {
    sCtx.beginPath();
    addGlyphToPath(fitRows, 8, 9, cx, cy);
    sCtx.fill();
    return;
  }
  sCtx.font = (16 * scale) + "px slkscr";
  sCtx.textBaseline = "alphabetic";
  const shift = LARGE_SPECIAL_SHIFT[code] || 0;
  const baseline = (y + BSS_FONTS.large.baseline + shift) * scale;
  if(code === 105) { // i: clip the overflowing top dot row
    sCtx.save();
    sCtx.beginPath();
    sCtx.rect(cx, cy, 8 * scale, 9 * scale);
    sCtx.clip();
    sCtx.fillText(String.fromCharCode(code), cx, baseline);
    sCtx.restore();
  } else {
    sCtx.fillText(String.fromCharCode(code), cx, baseline);
  }
}

function drawLargeText(text, x, y, caseMode) {
  sCtx.fillStyle = screenColor;
  sCtx.font = (16 * scale) + "px slkscr";
  sCtx.textBaseline = "alphabetic";
  let runStart = -1;
  let run = "";
  const flush = () => {
    if(!run.length) return;
    sCtx.fillText(run, (x + runStart * 8) * scale, (y + BSS_FONTS.large.baseline) * scale);
    run = "";
    runStart = -1;
  };
  for(let i = 0; i < text.length; i++) {
    let code = mapGlyphCode(text.charCodeAt(i), caseMode);
    if(code < 32 || code > 126) code = 32;
    if(isLargeSpecial(code)) {
      flush();
      drawLargeGlyph(code, x + i * 8, y);
    } else {
      if(runStart < 0) runStart = i;
      run += String.fromCharCode(code);
    }
  }
  flush();
}

function drawSmallText(text, x, y, caseMode) {
  const font = BSS_FONTS.small;
  const px = Math.round(x * scale);
  const py = Math.round(y * scale);
  sCtx.fillStyle = screenColor;
  sCtx.beginPath();
  for(let i = 0; i < text.length; i++) {
    let code = mapGlyphCode(text.charCodeAt(i), caseMode);
    if(code < 32 || code > 126) code = 32;
    addGlyphToPath(font.rows[code - 32], font.width, font.height, px + i * font.advance * scale, py);
  }
  sCtx.fill();
}

function drawBitmapText(text, x, y) {
  const mode = normalizeFontMode(fontMode);
  const small = mode === 2 || mode === 3 || mode === 5;
  const caseMode = (mode === 0 || mode === 2) ? 0 : ((mode === 1 || mode === 3) ? 1 : 2);
  if(small) drawSmallText(text, x, y, caseMode);
  else drawLargeText(text, x, y, caseMode);
}

initData();

memoryHeightElt.addEventListener("change", function() {
  const rows = normalizeRamHeight(this.value);
  this.value = rows;
  userMemoryHeight = rows;
  setMemoryHeight(rows, false);
});

targetElt.addEventListener("input", function() {
  const rate = normalizeTargetFps(this.value);
  targetFps = rate;
  userTargetFps = rate;
  localStorage.setItem("targetFps", rate);
  scheduleNextRender();
});
targetElt.addEventListener("change", function() {
  const rate = normalizeTargetFps(this.value);
  this.value = rate;
  targetFps = rate;
  userTargetFps = rate;
  localStorage.setItem("targetFps", rate);
  scheduleNextRender();
});

function redrawMemoryBase() {
  if(memoryBaseCv.width !== width || memoryBaseCv.height !== height) {
    memoryBaseCv.width = width;
    memoryBaseCv.height = height;
    memoryBaseCtx.imageSmoothingEnabled = false;
    memoryDirty = true;
  }
  if(!memoryDirty) return;
  const imgData = memoryBaseCtx.createImageData(width, height);
  let idx = 0;
  for (let i = 0; i < imgData.data.length; i += 4) {
    const bit = mData[idx] || 0;
    imgData.data[i + 0] = bit * 255;
    if(idx % 8 != 0) {
      imgData.data[i + 1] = bit * 255;
      imgData.data[i + 2] = bit * 255;
    }
    imgData.data[i + 3] = 255;
    idx++;
  }
  memoryBaseCtx.putImageData(imgData, 0, 0);
  memoryDirty = false;
}

function render() {
  renderRaf = 0;
  renderTimeout = 0;
  let time = performance.now();
  frameCounter = (frameCounter + 1) & 0xFFFF;
  fpsElt.innerText = Math.floor(1000/(time-lastTime));
  lastTime = time;
  scheduleNextRender();
  let imgData = rCtx.createImageData(width, ramHeight);
  let idx = 0;
  for (let i = 0; i < imgData.data.length; i += 4) {
    imgData.data[i + 0] = rData[idx]*255;
    imgData.data[i + 1] = rData[idx]*255;
    imgData.data[i + 2] = rData[idx]*255;
    imgData.data[i + 3] = 255;
    idx++;
  }
  rCtx.putImageData(imgData, 0, 0);
  rCtx.drawImage(rCtx.canvas, 0, 0, width, ramHeight, 0, 0, width*scale, ramHeight*scale);
  const largeMemory = height > 512;
  if(!largeMemory || time - lastMemoryDraw >= 100) {
    redrawMemoryBase();
    mCtx.imageSmoothingEnabled = false;
    mCtx.drawImage(memoryBaseCv, 0, 0, width, height, 0, 0, mCv.width, mCv.height);
    mCtx.fillStyle = "#f90";
    mCtx.fillRect((cursor*8)%width*scale, Math.floor(cursor*8/width)*scale, scale, scale);
    lastMemoryDraw = time;
  }
  if(toSync) {
    toSync = false;
    nextExecute(1);
  }
}
scheduleNextRender();

function emulate(str) {
  // Restore the user's panel defaults. Programs can override these live with
  // OCLK, FPS16 and RAMH16, but a reset starts from the panel settings again.
  applyOverclock(userOverclocked, false);
  applyTargetFps(userTargetFps, false);
  setMemoryHeight(userMemoryHeight, false);
  bin = str.replace(/\n/g, "");
  initData();
  for(let i=0; i<bin.length; i++) {
    mData[i] = +(bin[i] ?? 0);
  }
  textureVersion++;
  markMemoryDirty();
  hdd = hddElt.value.replace(/\n+/g, "").split("");
  cursor = 0;
  timerStartTime = performance.now();
  frameCounter = 0;
  setFontMode(0);
  document.getElementById("emulate-stop").innerText = "Stop";
  resetSoundVoices();
  document.getElementById("log").innerText  = "";
  prevLog = "";
  // nextExecute(1); don't auto execute
}

let jumpMode = 0;

function execute() {
  let time = performance.now();
  let delta = time-emulatorTime;
  emulatorTime = time;
  let loops = 0;
  while(loops < 10000) {
  if(cursor >= width*height/8) return;
  let command = bin2dec(readByte(cursor));
  if(loops == 0) {
    cursorElt.innerText = cursor;
    commandElt.innerText = CMDs[command] ?? "EXT";
  }
  switch(command) {
    case 0://EXT
      return;
    case 1://SET
      writePointer(cursor+1, readByte(cursor+2), false);
      cursor+=3;
      break;
    case 2://CLR
      writePointer(cursor+1, '00000000', false);
      cursor+=2;
      break;
    case 3://CPY
      writePointer(cursor+2, readPointer(cursor+1));
      cursor+=3;
      break;
    case 4://ADD
      writePointer(cursor+3, dec2bin((bin2dec(readPointer(cursor+1))+bin2dec(readPointer(cursor+2)))%256));
      cursor+=4;
      break;
    case 5://MLT
      writePointer(cursor+3, dec2bin((bin2dec(readPointer(cursor+1))*bin2dec(readPointer(cursor+2)))%256));
      cursor+=4;
      break;
    case 6://INC
      writePointer(cursor+1, dec2bin((bin2dec(readPointer(cursor+1))+1)%256));
      cursor+=2;
      break;
    case 7://JMP
      if(jumpMode == 0) cursor += 1+bin2dec(readByte(cursor+1)+readByte(cursor+2))-32768;
      else cursor = bin2dec(readByte(cursor+1)+readByte(cursor+2));
      break;
    case 8://BMP
      //TODO: put image onscreen
      (()=>{
        let texW = bin2dec(readPointer(cursor+1));
        let texH = bin2dec(readPointer(cursor+2));
        console.log(texW, texH);
        let imgData = tCtx.createImageData(texW, texH);
        let idx = (cursor+3)*8;
        let col = hexToRgb(screenColor);
        for (let i = 0; i < imgData.data.length; i += 4) {
          imgData.data[i + 0] = mData[idx]*col.r;
          imgData.data[i + 1] = mData[idx]*col.g;
          imgData.data[i + 2] = mData[idx]*col.b;
          imgData.data[i + 3] = 255;
          idx++;
        }
        tCtx.clearRect(0, 0, 256, 256);
        tCtx.putImageData(imgData, 0, 0);
        sCtx.drawImage(tCtx.canvas, 0, 0, texW, texH, 0, 0, texW*scale, texH*scale);
        cursor += 3+Math.ceil(texW*texH/8);
      })();
      break;
    case 9://CLB
      //TODO: clear screen
      sCtx.clearRect(0, 0, 256*scale, 256*scale);
      cursor+=1;
      break;
    case 10://OUT
      // console.log(bin2dec(readPointer(cursor+1)));
      debugLog(bin2dec(readPointer(cursor+1)));
      cursor+=2;
      break;
    case 11://INP
      writePointer(cursor+1, dec2bin(prompt("input a number from 0 to 255")));
      cursor+=2;
      break;
    case 12://DLY
      nextExecutePrecise(bin2dec(readPointer(cursor+1))*10);
      cursor+=2;
      return;
      break;
    case 13://IPT
      //TODO: import memory bank
      (()=>{
        let source = bin2dec(readPointer16(cursor+1)+readPointer(cursor+2))*8;
        let target = bin2dec(readPointer16(cursor+2)+readPointer(cursor+4))*8;
        let length = bin2dec(readPointer16(cursor+3)+readPointer(cursor+6))*8;
        for (let i = 0; i < length; i++) {
          mData[target+i] = hdd[source+i]-0;
        }
        textureVersion++;
        markMemoryDirty();
      })();
      cursor+=7;
      break;
    case 14://STR
      //TODO: replace with new code
      alert("STR is deprecated");
      cursor+=4;
      break;
    case 15://GET
      //TODO: replace with new code
      alert("GET is deprecated");
      cursor+=4;
      break;
    case 16://SUB
      let subtract = bin2dec(readPointer(cursor+1))-bin2dec(readPointer(cursor+2));
      if(subtract < 0) subtract = 0;
      writePointer(cursor+3, dec2bin(subtract));
      cursor+=4;
      break;
    case 17://PUT
      writeByte(bin2dec(readPointer(cursor+2)+readPointer(cursor+3)), readPointer(cursor+1));
      cursor+=4;
      break;
    case 18://RET
      writePointer(cursor+3, readByte(bin2dec(readPointer(cursor+1)+readPointer(cursor+2))));
      cursor+=4;
      break;
    case 19://EQL
      // console.log(readPointer(cursor+1),readPointer(cursor+2))
      if(readPointer(cursor+1) == readPointer(cursor+2)) {
        if(jumpMode == 0) cursor += 3+bin2dec(readByte(cursor+3)+readByte(cursor+4))-32768;
        else cursor = bin2dec(readByte(cursor+3)+readByte(cursor+4));
      } else cursor+=5;
      break;
    case 20://LFT
      sCtx.strokeStyle = screenColor;
      plotLine(bin2dec(readPointer(cursor+1)), bin2dec(readPointer(cursor+2)), bin2dec(readPointer(cursor+3)),bin2dec(readPointer(cursor+4)));
      // sCtx.beginPath();
      // sCtx.moveTo(bin2dec(readPointer(cursor+1))*scale+0.5,bin2dec(readPointer(cursor+2))*scale+0.5);
      // sCtx.lineTo(bin2dec(readPointer(cursor+3))*scale+0.5,bin2dec(readPointer(cursor+4))*scale+0.5);
      // sCtx.stroke();
      cursor+=5;
      break;
    case 21://LTH
      if(readPointer(cursor+1) < readPointer(cursor+2)) {
        if(jumpMode == 0) cursor += 3+bin2dec(readByte(cursor+3)+readByte(cursor+4))-32768;
        else cursor = bin2dec(readByte(cursor+3)+readByte(cursor+4));
      } else cursor+=5;
      break;
    case 22://GTH
      if(readPointer(cursor+1) > readPointer(cursor+2)) {
        if(jumpMode == 0) cursor += 3+bin2dec(readByte(cursor+3)+readByte(cursor+4))-32768;
        else cursor = bin2dec(readByte(cursor+3)+readByte(cursor+4));
      } else cursor+=5;
      break;
    case 23://DEC
      writePointer(cursor+1, dec2bin((bin2dec(readPointer(cursor+1))-1+256)%256));
      cursor+=2;
      break;
    case 24://BTN
      let btn = keys[bin2dec(readPointer(cursor+1))];
      if(typeof btn !== 'number') btn = 0;
      writePointer(cursor+2, dec2bin(btn));
      cursor+=3;
      break;
    case 25://RND
      writePointer(cursor+3, dec2bin(randRange(bin2dec(readPointer(cursor+1)), bin2dec(readPointer(cursor+2)))));
      cursor+=4;
      break;
    case 26://BSL
      writePointer(cursor+2, readPointer(cursor+1).slice(1, 8)+'0');
      cursor+=3;
      break;
    case 27://BSR
      writePointer(cursor+2, '0'+readPointer(cursor+1).slice(0, 7));
      cursor+=3;
      break;
    case 28://EXE
      //Deprecated
      alert("EXE is deprecated");
      break;
    case 29://PNT
      //TODO: draw point
      sCtx.fillStyle = screenColor;
      sCtx.fillRect(bin2dec(readPointer(cursor+1))*scale, bin2dec(readPointer(cursor+2))*scale, scale, scale);
      // console.log(bin2dec(readPointer(cursor+1)), bin2dec(readPointer(cursor+2)));
      cursor+=3;
      break;
    case 30://TEX
      (()=>{
        let texX = bin2dec(readPointer(cursor+1));
        let texY = bin2dec(readPointer(cursor+2));
        let texW = bin2dec(readPointer(cursor+3));
        let texH = bin2dec(readPointer(cursor+4));
        let loc = bin2dec(readPointer(cursor+5)+readPointer(cursor+6));
        let imgData = tCtx.createImageData(texW, texH);
        let idx = loc*8;
        let col = hexToRgb(screenColor);
        for (let i = 0; i < imgData.data.length; i += 4) {
          if(mData[idx]) {
            imgData.data[i + 0] = mData[idx]*col.r;
            imgData.data[i + 1] = mData[idx]*col.g;
            imgData.data[i + 2] = mData[idx]*col.b;
            imgData.data[i + 3] = 255;
          }
          idx++;
        }
        tCtx.clearRect(0, 0, 256, 256);
        tCtx.putImageData(imgData, 0, 0);
        sCtx.drawImage(tCtx.canvas, 0, 0, texW, texH, texX*scale, texY*scale, texW*scale, texH*scale);
      })();
      cursor+=7;
      break;
    case 31://TXT
      drawBitmapText(
        String.fromCharCode(bin2dec(readPointer(cursor+3))),
        bin2dec(readPointer(cursor+1)),
        bin2dec(readPointer(cursor+2))
      );
      cursor+=4;
      break;
    case 32://DLT
      writePointer(cursor+1, dec2bin(delta));
      cursor+=2;
      break;
    case 33://SYN
      //TODO: add TEX
      toSync = true;
      cursor+=1;
      // loops = 10000;
      return;
      break;
    case 34://COL
      screenColor = colors[bin2dec(readPointer(cursor+1))];
      cursor+=2;
      break;
    case 35://RGB
      const r = bin2dec(readPointer(cursor+1));
      const g = bin2dec(readPointer(cursor+2));
      const b = bin2dec(readPointer(cursor+3));
      screenColor = `rgb(${r}, ${g}, ${b})`;
      cursor+=4;
      break;
    case 36://PSH
      posStack.push(cursor+2+bin2dec(readPointer(cursor+1)));
      cursor+=2;
      break;
    case 37://POP
      cursor = posStack.pop();
      break;
    case 38://NEQ
      if(readPointer(cursor+1) != readPointer(cursor+2)) {
        if(jumpMode == 0) cursor += 3+bin2dec(readByte(cursor+3)+readByte(cursor+4))-32768;
        else cursor = bin2dec(readByte(cursor+3)+readByte(cursor+4));
      } else cursor+=5;
      break;
    case 39://SIN
      writePointer(cursor+2, dec2bin(Math.sin(bin2dec(readPointer(cursor+1))/128*Math.PI)*128+127.9));
      cursor+=3;
      break;
    case 40://COS
      writePointer(cursor+2, dec2bin(Math.cos(bin2dec(readPointer(cursor+1))/128*Math.PI)*128+127.9));
      cursor+=3;
      break;
    case 41://MPOS
      writePointer(cursor+1, dec2bin(mouseX));
      writePointer(cursor+2, dec2bin(mouseY));
      cursor+=3;
      break;
    case 42://MBTN
      writePointer(cursor+2, dec2bin(btns[bin2dec(readPointer(cursor+1))] ? 1 : 0));
      cursor+=3;
      break;
    case 43://SND
      playSound(
        bin2dec(readPointer(cursor+1)),
        bin2dec(readPointer(cursor+2)),
        bin2dec(readPointer(cursor+3)),
        bin2dec(readPointer(cursor+4))
      );
      cursor+=5;
    break;
    case CMDs.indexOf("SET16")://SET16
      writePointer16(cursor+1, readByte(cursor+2)+readByte(cursor+3), false);
      cursor+=4;
      break;
    case CMDs.indexOf("CLR16")://CLR16
      writePointer16(cursor+1, '0000000000000000', false);
      cursor+=2;
      break;
    case CMDs.indexOf("CPY16")://CPY16
      writePointer16(cursor+2, readPointer16(cursor+1), false);
      cursor+=3;
      break;
    case CMDs.indexOf("INC16")://INC16
      writePointer16(cursor+1, dec2bin((bin2dec(readPointer16(cursor+1))+1)%65536));
      cursor+=2;
      break;
    case CMDs.indexOf("DEC16")://DEC16
      writePointer16(cursor+1, dec2bin((bin2dec(readPointer16(cursor+1))-1+65536)%65536));
      cursor+=2;
      break;
    case CMDs.indexOf("ADD16")://ADD16
      writePointer16(cursor+3, dec2bin((bin2dec(readPointer16(cursor+1))+bin2dec(readPointer16(cursor+2)))%65536));
      cursor+=4;
      break;
    case CMDs.indexOf("SUB16")://SUB16
      writePointer16(cursor+3, dec2bin(Math.max(bin2dec(readPointer16(cursor+1))-bin2dec(readPointer16(cursor+2)), 0)));
      cursor+=4;
      break;
    case CMDs.indexOf("MLT16")://MLT16
      writePointer16(cursor+3, dec2bin((bin2dec(readPointer16(cursor+1))*bin2dec(readPointer16(cursor+2)))%65536));
      cursor+=4;
      break;
    case CMDs.indexOf("BSL16")://BSL16
      writePointer16(cursor+1, dec2bin((bin2dec(readPointer16(cursor+1))<<bin2dec(readPointer16(cursor+2)))%65536));
      cursor+=3;
      break;
    case CMDs.indexOf("BSR16")://BSR16
      writePointer16(cursor+1, dec2bin((bin2dec(readPointer16(cursor+1))>>bin2dec(readPointer16(cursor+2)))%65536));
      cursor+=3;
      break;
    case CMDs.indexOf("EQL16")://EQL16
      writePointer(cursor+3, (""+(+(bin2dec(readPointer16(cursor+1))==bin2dec(readPointer16(cursor+2))))).padStart(8, '0'));
      cursor+=4;
      break;
    case CMDs.indexOf("NEQ16")://NEQ16
      writePointer(cursor+3, (""+(+(bin2dec(readPointer16(cursor+1))!=bin2dec(readPointer16(cursor+2))))).padStart(8, '0'));
      cursor+=4;
      break;
    case CMDs.indexOf("LTH16")://LTH16
      writePointer(cursor+3, (""+(+(bin2dec(readPointer16(cursor+1))<bin2dec(readPointer16(cursor+2))))).padStart(8, '0'));
      cursor+=4;
      break;
    case CMDs.indexOf("GTH16")://GTH16
      writePointer(cursor+3, (""+(+(bin2dec(readPointer16(cursor+1))>bin2dec(readPointer16(cursor+2))))).padStart(8, '0'));
      cursor+=4;
      break;
    case CMDs.indexOf("INP16")://INP16
      writePointer16(cursor+1, dec2bin(prompt("input a number from 0 to 65535")).padStart(16, '0'));
      cursor+=2;
      break;
    case CMDs.indexOf("OUT16")://OUT16
      debugLog(bin2dec(readPointer16(cursor+1)));
      cursor+=2;
      break;
    case CMDs.indexOf("IPT16")://IPT16
      (()=>{
        let source = bin2dec(readPointer16(cursor+1))*8;
        let target = bin2dec(readPointer16(cursor+2))*8;
        let length = bin2dec(readPointer16(cursor+3))*8;
        for (let i = 0; i < length; i++) {
          mData[target+i] = (hdd[source+i]??0)-0;
        }
        textureVersion++;
        markMemoryDirty();
      })();
      cursor+=4;
      break;
    case CMDs.indexOf("PUT16")://PUT16
      writeByte(bin2dec(readPointer16(cursor+2)), readPointer(cursor+1));
      cursor+=3;
      break;
    case CMDs.indexOf("RET16")://RET16
      writePointer(cursor+2, readByte(bin2dec(readPointer16(cursor+1))));
      cursor+=3;
      break;
    case CMDs.indexOf("TEX16")://TEX16
      (()=>{
        let texX = bin2dec(readPointer(cursor+1));
        let texY = bin2dec(readPointer(cursor+2));
        let texW = bin2dec(readPointer(cursor+3));
        let texH = bin2dec(readPointer(cursor+4));
        let loc = bin2dec(readPointer16(cursor+5));
        if(texW <= 0 || texH <= 0) return;
        if(textureCacheVersion !== textureVersion) {
          textureCache.clear();
          textureCacheVersion = textureVersion;
        }
        const key = loc + "|" + texW + "|" + texH + "|" + screenColor;
        let texCanvas = textureCache.get(key);
        if(!texCanvas) {
          texCanvas = new OffscreenCanvas(texW, texH);
          const texCtx = texCanvas.getContext("2d");
          let imgData = texCtx.createImageData(texW, texH);
          let idx = loc*8;
          let col = hexToRgb(screenColor);
          for (let i = 0; i < imgData.data.length; i += 4) {
            if(mData[idx]) {
              imgData.data[i + 0] = mData[idx]*col.r;
              imgData.data[i + 1] = mData[idx]*col.g;
              imgData.data[i + 2] = mData[idx]*col.b;
              imgData.data[i + 3] = 255;
            }
            idx++;
          }
          texCtx.putImageData(imgData, 0, 0);
          textureCache.set(key, texCanvas);
        }
        sCtx.drawImage(texCanvas, 0, 0, texW, texH, texX*scale, texY*scale, texW*scale, texH*scale);
      })();
      cursor+=6;
      break;
    case CMDs.indexOf("TXT16")://TXT16
      (()=>{
        let length = bin2dec(readPointer16(cursor+4));
        let loc = bin2dec(readPointer16(cursor+3));
        let text = "";
        for(let pointer = 0; pointer < length; pointer++) {
          text += String.fromCharCode(bin2dec(readByte(loc+pointer)));
        }
        drawBitmapText(text, bin2dec(readPointer(cursor+1)), bin2dec(readPointer(cursor+2)));
      })();
      cursor+=5;
      break;
    case CMDs.indexOf("PXL")://PXL
      let p = sCtx.getImageData(bin2dec(readPointer(cursor+1))*scale, bin2dec(readPointer(cursor+2))*scale, 1, 1).data;
      writePointer(cursor+3, dec2bin(p[0]));
      writePointer(cursor+4, dec2bin(p[1]));
      writePointer(cursor+5, dec2bin(p[2]));
      cursor+=6;
      break;
    case CMDs.indexOf("XPT16")://XPT16
      (()=>{
        let source = bin2dec(readPointer16(cursor+1))*8;
        let target = bin2dec(readPointer16(cursor+2))*8;
        let length = bin2dec(readPointer16(cursor+3))*8;
        for (let i = 0; i < length; i++) {
          hdd[target+i] = mData[source+i]-0;
        }
        hddElt.value = hdd.join("").replace(/(.{8})/g, "$1\n");
      })();
      cursor+=4;
    break;
    case CMDs.indexOf("GPBTN")://GPBTN
      (()=>{
        let pad = bin2dec(readPointer(cursor+1));
        let button = bin2dec(readPointer(cursor+2));
        writePointer(cursor+3, dec2bin(gamepadButton(pad, button)));
      })();
      cursor+=4;
    break;
    case CMDs.indexOf("GPJOY")://GPJOY
    (()=>{
      let pad = bin2dec(readPointer(cursor+1));
      let axis = bin2dec(readPointer(cursor+2));
      writePointer(cursor+3, dec2bin(gamepadAxis(pad, axis)));
    })();
    cursor+=4;
    break;
    case CMDs.indexOf("POLY")://POLY
      drawPolygon(
        bin2dec(readPointer16(cursor+3)),
        bin2dec(readPointer(cursor+2)),
        bin2dec(readPointer(cursor+1))
      );
      cursor+=4;
    break;
    case CMDs.indexOf("POLYAT")://POLYAT
      drawPolygon(
        bin2dec(readPointer16(cursor+3)),
        bin2dec(readPointer(cursor+2)),
        bin2dec(readPointer(cursor+1)),
        signed16(bin2dec(readPointer16(cursor+4))),
        signed16(bin2dec(readPointer16(cursor+5)))
      );
      cursor+=6;
    break;
    case CMDs.indexOf("SNDC")://SNDC
      playChannel(
        bin2dec(readPointer(cursor+1)),
        bin2dec(readPointer(cursor+2)),
        bin2dec(readPointer(cursor+3)),
        bin2dec(readPointer(cursor+4))
      );
      cursor+=5;
    break;
    case CMDs.indexOf("WAVE")://WAVE
      setChannelWave(
        bin2dec(readPointer(cursor+1)),
        bin2dec(readPointer(cursor+2))
      );
      cursor+=3;
    break;
    case CMDs.indexOf("AND")://AND
      writePointer(cursor+3, dec2bin(bin2dec(readPointer(cursor+1)) & bin2dec(readPointer(cursor+2))));
      cursor+=4;
    break;
    case CMDs.indexOf("OR")://OR
      writePointer(cursor+3, dec2bin(bin2dec(readPointer(cursor+1)) | bin2dec(readPointer(cursor+2))));
      cursor+=4;
    break;
    case CMDs.indexOf("XOR")://XOR
      writePointer(cursor+3, dec2bin(bin2dec(readPointer(cursor+1)) ^ bin2dec(readPointer(cursor+2))));
      cursor+=4;
    break;
    case CMDs.indexOf("NOT")://NOT
      writePointer(cursor+2, dec2bin((~bin2dec(readPointer(cursor+1))) & 255));
      cursor+=3;
    break;
    case CMDs.indexOf("DIV")://DIV
      (() => {
        const dividend = bin2dec(readPointer(cursor+1));
        const divisor = bin2dec(readPointer(cursor+2));
        writePointer(cursor+3, dec2bin(divisor === 0 ? 0 : Math.floor(dividend / divisor)));
      })();
      cursor+=4;
    break;
    case CMDs.indexOf("MOD")://MOD
      (() => {
        const dividend = bin2dec(readPointer(cursor+1));
        const divisor = bin2dec(readPointer(cursor+2));
        writePointer(cursor+3, dec2bin(divisor === 0 ? 0 : dividend % divisor));
      })();
      cursor+=4;
    break;
    case CMDs.indexOf("AND16")://AND16
      writePointer16(cursor+3, dec2bin(bin2dec(readPointer16(cursor+1)) & bin2dec(readPointer16(cursor+2))));
      cursor+=4;
    break;
    case CMDs.indexOf("OR16")://OR16
      writePointer16(cursor+3, dec2bin(bin2dec(readPointer16(cursor+1)) | bin2dec(readPointer16(cursor+2))));
      cursor+=4;
    break;
    case CMDs.indexOf("XOR16")://XOR16
      writePointer16(cursor+3, dec2bin(bin2dec(readPointer16(cursor+1)) ^ bin2dec(readPointer16(cursor+2))));
      cursor+=4;
    break;
    case CMDs.indexOf("NOT16")://NOT16
      writePointer16(cursor+2, dec2bin((~bin2dec(readPointer16(cursor+1))) & 65535));
      cursor+=3;
    break;
    case CMDs.indexOf("DIV16")://DIV16
      (() => {
        const dividend = bin2dec(readPointer16(cursor+1));
        const divisor = bin2dec(readPointer16(cursor+2));
        writePointer16(cursor+3, dec2bin(divisor === 0 ? 0 : Math.floor(dividend / divisor)));
      })();
      cursor+=4;
    break;
    case CMDs.indexOf("MOD16")://MOD16
      (() => {
        const dividend = bin2dec(readPointer16(cursor+1));
        const divisor = bin2dec(readPointer16(cursor+2));
        writePointer16(cursor+3, dec2bin(divisor === 0 ? 0 : dividend % divisor));
      })();
      cursor+=4;
    break;
    case CMDs.indexOf("RND16")://RND16
      writePointer16(cursor+3, dec2bin(randRange(bin2dec(readPointer16(cursor+1)), bin2dec(readPointer16(cursor+2)))));
      cursor+=4;
    break;
    case CMDs.indexOf("SIN16")://SIN16
      writePointer16(cursor+2, dec2bin(Math.round((Math.sin(bin2dec(readPointer16(cursor+1)) / 32768 * Math.PI) + 1) * 32767.5 + 1e-9)));
      cursor+=3;
    break;
    case CMDs.indexOf("COS16")://COS16
      writePointer16(cursor+2, dec2bin(Math.round((Math.cos(bin2dec(readPointer16(cursor+1)) / 32768 * Math.PI) + 1) * 32767.5 + 1e-9)));
      cursor+=3;
    break;
    case CMDs.indexOf("TIME16")://TIME16
      writePointer16(cursor+1, dec2bin(Math.floor(performance.now() - timerStartTime) & 0xFFFF));
      cursor+=2;
    break;
    case CMDs.indexOf("FRAME16")://FRAME16
      writePointer16(cursor+1, dec2bin(frameCounter));
      cursor+=2;
    break;
    case CMDs.indexOf("OCLK")://OCLK
      applyOverclock(bin2dec(readPointer(cursor+1)) !== 0, false);
      cursor+=2;
    break;
    case CMDs.indexOf("FPS16")://FPS16
      applyTargetFps(bin2dec(readPointer16(cursor+1)), false);
      cursor+=2;
    break;
    case CMDs.indexOf("RAMH16")://RAMH16
      programRamHeight(bin2dec(readPointer16(cursor+1)));
      cursor+=2;
    break;
    case CMDs.indexOf("FONT")://FONT
      setFontMode(bin2dec(readPointer(cursor+1)));
      cursor+=2;
    break;
  }
  if(!overclocked) break;
  loops++;
  }
  if(loops == 50000) debugLog("WARNING: Ran out of iterations during overclock, rendering incomplete frame", true);
  nextExecute(0);
}

function readByte(cpos, inMemory=true) {
  let byte = "";
  if(inMemory) {
    for(let i=0; i<bits; i++) {
      byte += mData[cpos*8+i] ?? 0;
    }
  } else {
    for(let i=0; i<bits; i++) {
      byte += rData[cpos*8+i] ?? 0;
    }
  }
  return byte;
}

function writeByte(cpos, byte, inMemory=true) {
  if(inMemory) {
    textureVersion++;
    markMemoryDirty();
    for(let i=0; i<bits; i++) {
      if(cpos*8+i >= mData.length) break;
      mData[cpos*8+i] = +(byte[i] ?? 0);
    }
  } else {
    for(let i=0; i<bits; i++) {
      if(cpos*8+i >= rData.length) break;
      rData[cpos*8+i] = +(byte[i] ?? 0);
    }
  }
}

function readPointer(cpos, inMemory=false) {
  return readByte(bin2dec(readByte(cpos, true)), inMemory);
}
function readPointer16(cpos, inMemory=false) {
  return readByte(bin2dec(readByte(cpos, true))-1, inMemory)+readByte(bin2dec(readByte(cpos, true)), inMemory);
}

function writePointer(cpos, byte, inMemory=false) {
  writeByte(bin2dec(readByte(cpos, true)), byte, inMemory);
}
function writePointer16(cpos, byte, inMemory=false) {
  // console.log(byte.slice(0, 8), byte.slice(8));
  byte = byte.padStart(16, '0');
  writeByte(bin2dec(readByte(cpos, true))-1, byte.slice(0, 8), inMemory);
  writeByte(bin2dec(readByte(cpos, true)), byte.slice(8), inMemory);
}

function bin2dec(bin) {return parseInt(bin, 2);}

function signed16(value) {return value >= 32768 ? value - 65536 : value;}

function hexToRgb(color) {
  if(typeof color !== "string") return null;
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(color);
  if(rgb) {
    return {
      r: Math.min(255, parseInt(rgb[1], 10)),
      g: Math.min(255, parseInt(rgb[2], 10)),
      b: Math.min(255, parseInt(rgb[3], 10))
    };
  }
  var result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(color);
  return result ? {
    r: parseInt(result[1], 16),
    g: parseInt(result[2], 16),
    b: parseInt(result[3], 16)
  } : null;
}

function randRange(min, max) {
  return Math.floor(min+Math.random()*(max-min+1));
}

// --- Sound engine: 5 channels, one per waveform ---
// WAVE assigns a waveform to a channel; channels default to one of each wave
// (0 square, 1 sawtooth, 2 triangle, 3 noise, 4 sine).
// SNDC plays on an explicit channel using its assigned waveform and fades out
// whatever was already playing there.
// SND is the legacy form: it uses channel `wave` and assigns that channel's
// waveform to `wave`, which preserves one-voice-per-wave behaviour.
function setChannelWave(channel, wave) {
  if(channel >= SOUND_CHANNELS || wave >= SOUND_WAVES.length) return false;
  soundChannelWaves[channel] = wave;
  return true;
}

function playChannel(channel, note, octave, duration) {
  if(channel >= SOUND_CHANNELS || duration <= 0) return false;
  return startChannelSound(channel, soundChannelWaves[channel], note, octave, duration);
}

function playSound(wave, note, octave, duration) {
  if(wave >= SOUND_WAVES.length || duration <= 0) return false;
  soundChannelWaves[wave] = wave;
  return startChannelSound(wave, wave, note, octave, duration);
}

function startChannelSound(channel, wave, note, octave, duration) {
  if(aCtx == null) aCtx = new AudioContext();
  if(aCtx.state === "suspended") aCtx.resume().catch(() => {});
  if(soundVoices[channel] !== null) fadeOutSoundVoice(soundVoices[channel]);
  return startSoundVoice(channel, wave, note, octave, duration);
}

function startSoundVoice(channel, wave, note, octave, duration) {
  const now = aCtx.currentTime;
  const endTime = now + duration / 100;
  const volume = +document.getElementById("volume").value;
  const gainNode = aCtx.createGain();
  gainNode.connect(aCtx.destination);
  gainNode.gain.setValueAtTime(volume, now);
  gainNode.gain.setValueAtTime(volume, Math.max(now, endTime - 0.005));
  gainNode.gain.linearRampToValueAtTime(0, endTime);

  const frequency = 440 * Math.pow(2, (octave - 4) + (note - 9) / 12);
  let source, filter = null;
  if(wave === 3) {
    const bufferSize = Math.max(1, Math.round(aCtx.sampleRate * duration / 100));
    const noiseBuffer = aCtx.createBuffer(1, bufferSize, aCtx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for(let i = 0; i < bufferSize; i++) data[i] = Math.random() * 2 - 1;
    source = aCtx.createBufferSource();
    source.buffer = noiseBuffer;
    filter = aCtx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = frequency;
    source.connect(filter);
    filter.connect(gainNode);
  } else {
    source = aCtx.createOscillator();
    source.type = SOUND_WAVES[wave];
    source.frequency.value = frequency;
    source.connect(gainNode);
  }

  const voice = {
    channel, source, gain: gainNode, filter, wave, note, octave, volume,
    released: false, ended: false
  };
  soundVoices[channel] = voice;
  source.onended = () => cleanupSoundVoice(voice);
  source.start(now);
  source.stop(endTime + 0.001);
  return true;
}

function fadeOutSoundVoice(voice, fade = 0.01) {
  if(voice.released || voice.ended) return;
  voice.released = true;
  const now = aCtx.currentTime;
  const gain = voice.gain.gain;
  try {
    if(typeof gain.cancelAndHoldAtTime === "function") gain.cancelAndHoldAtTime(now);
    else {
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(voice.volume, now);
    }
    gain.linearRampToValueAtTime(0, now + fade);
  } catch (e) {}
  try { voice.source.stop(now + fade + 0.002); } catch (e) {}
}

function cleanupSoundVoice(voice) {
  voice.ended = true;
  if(soundVoices[voice.channel] === voice) soundVoices[voice.channel] = null;
  try { voice.source.disconnect(); } catch (e) {}
  try { voice.gain.disconnect(); } catch (e) {}
  if(voice.filter) { try { voice.filter.disconnect(); } catch (e) {} }
}

function resetSoundVoices() {
  for(let i = 0; i < SOUND_CHANNELS; i++) {
    const voice = soundVoices[i];
    if(voice !== null) {
      fadeOutSoundVoice(voice, 0.005);
      soundVoices[i] = null;
    }
    soundChannelWaves[i] = i;
  }
}

function nextExecute(time) {
  clearTimeout(exeTimeout);
  exeTimeout = setTimeout(execute, time);
  /*if(overclocked && time == 0) {
    execute();
  } else {
    clearTimeout(exeTimeout);
    exeTimeout = setTimeout(execute, time);
  }*/
}

// DLY waits aim at an absolute deadline and use short timer slices. On some
// platforms setTimeout() on longer delays is rounded up to the next OS timer
// tick, which adds ~16 ms per wait and makes music drift noticeably slow.
let exeDeadline = 0;
function nextExecutePrecise(time) {
  clearTimeout(exeTimeout);
  if(time <= 0) {
    exeTimeout = setTimeout(execute, 0);
    return;
  }
  exeDeadline = performance.now() + time;
  scheduleExecuteSlice();
}

function scheduleExecuteSlice() {
  const remaining = exeDeadline - performance.now();
  if(remaining <= 1) {
    execute();
    return;
  }
  const slice = Math.min(remaining, 25);
  exeTimeout = setTimeout(() => {
    if(performance.now() >= exeDeadline - 1) execute();
    else scheduleExecuteSlice();
  }, slice);
}

function setPixel(x, y) {
  sCtx.fillStyle = screenColor;
  sCtx.fillRect(x*scale, y*scale, scale, scale);
}

// POLY / POLYAT helper: draws a polygon whose local vertices are stored in
// RAM as consecutive (x, y) byte pairs starting at byte address `base`.
// originX/originY are signed screen-space offsets added to every vertex.
// mode 0 = filled, 1 = outline, 2 = filled then outlined.
function drawPolygon(base, count, mode, originX = 0, originY = 0) {
  if(count < 3) return;
  const xs = new Array(count);
  const ys = new Array(count);
  for(let i = 0; i < count; i++) {
    xs[i] = originX + bin2dec(readByte(base + i*2));
    ys[i] = originY + bin2dec(readByte(base + i*2 + 1));
  }
  if(mode === 0 || mode === 2) {
    let minY = Infinity;
    let maxY = -Infinity;
    for(let i = 0; i < count; i++) {
      if(ys[i] < minY) minY = ys[i];
      if(ys[i] > maxY) maxY = ys[i];
    }
    minY = Math.max(0, minY);
    maxY = Math.min(255, maxY);
    sCtx.fillStyle = screenColor;
    const hits = [];
    for(let y = minY; y <= maxY; y++) {
      const yc = y + 0.5;
      hits.length = 0;
      for(let i = 0; i < count; i++) {
        const j = (i + 1) % count;
        const y0 = ys[i], y1 = ys[j];
        if((y0 <= yc && y1 > yc) || (y1 <= yc && y0 > yc)) {
          const x0 = xs[i], x1 = xs[j];
          hits.push(x0 + (yc - y0) * (x1 - x0) / (y1 - y0));
        }
      }
      hits.sort((a, b) => a - b);
      for(let k = 0; k + 1 < hits.length; k += 2) {
        let x0 = Math.ceil(hits[k] - 0.5);
        let x1 = Math.floor(hits[k + 1] - 0.5);
        if(x1 < 0 || x0 > 255) continue;
        if(x0 < 0) x0 = 0;
        if(x1 > 255) x1 = 255;
        if(x1 >= x0) {
          sCtx.fillRect(x0*scale, y*scale, (x1 - x0 + 1)*scale, scale);
        }
      }
    }
  }
  if(mode === 1 || mode === 2) {
    for(let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      drawPolygonEdge(xs[i], ys[i], xs[j], ys[j]);
    }
  }
}

// Bresenham edge for polygon outlines that clips by skipping pixels outside
// the 256x256 screen. Polygon local coordinates are bytes, so every edge
// takes at most 255 steps even when the origin is far off-screen.
function drawPolygonEdge(x0, y0, x1, y1) {
  var dx = Math.abs(x1-x0), sx = x0<x1 ? 1 : -1;
  var dy = -Math.abs(y1-y0), sy = y0<y1 ? 1 : -1;
  var err = dx+dy, e2;

  for (;;) {
    if (x0 >= 0 && x0 <= 255 && y0 >= 0 && y0 <= 255) setPixel(x0, y0);
    if (x0 == x1 && y0 == y1) break;
    e2 = 2*err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

function gamepadAxis(gamepad, axis) {
  try {
    gamepads = navigator.getGamepads ? navigator.getGamepads() : navigator.webkitGetGamepads ? navigator.webkitGetGamepads() : [];
  } catch (e) {
    console.error("Error polling gamepads: " + e);
  }
  if (gamepads[gamepad]) {
    return Math.round((gamepads[gamepad].axes[axis]+1)/2*255);
  }
}

function gamepadButton(gamepad, button) {
  try {
    gamepads = navigator.getGamepads ? navigator.getGamepads() : navigator.webkitGetGamepads ? navigator.webkitGetGamepads() : [];
  } catch (e) {
    console.error("Error polling gamepads: " + e);
  }
  if (gamepads[gamepad]) {
    return Math.round(gamepads[gamepad].buttons[button].value*255);
  }
}


function debugLog(val, error=false) {
  let log = document.createElement("p");
  let logContent = document.createElement("span");
  let logStack = document.createElement("span");
  logStack.className = "hidden";
  logContent.innerText = val;
  if(error) log.style.color = "#f55";
  log.appendChild(logContent);
  log.appendChild(logStack);
  if(prevLog == val && logElt.lastChild) {
    stacks++;
    logElt.lastChild.children[1].className = "stack";
    logElt.lastChild.children[1].innerHTML = stacks;
  } else {
    stacks = 0;
    logElt.appendChild(log);
    logElt.scrollTop = logElt.scrollHeight;
    prevLog = val;
  }
  
}

function popupVisible() {
  const popup = document.getElementById("popup");
  return popup && !popup.classList.contains("hidden");
}

function isFormControl(target) {
  if(!(target instanceof HTMLElement)) return false;
  if(target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

// While the emulator popup is open, keyboard input belongs to the running
// program unless the user is editing one of the popup's form controls.
// Capture on keydown/keyup so browser shortcuts (Tab focus change, Ctrl+A
// select-all, Ctrl+S, scrolling, button activation, etc.) do not fire.
window.addEventListener('keydown', keyDown, true);
function keyDown(e) {
  if(popupVisible()) {
    if(isFormControl(e.target)) return;
    e.preventDefault();
  }
  // keys[keyCode[e.code]] = 1;
  keys[e.which] = 1;
}

window.addEventListener('keyup', keyUp, true);
function keyUp(e) {
  if(popupVisible() && !isFormControl(e.target)) {
    e.preventDefault();
  }
  // keys[keyCode[e.code]] = 0;
  keys[e.which] = 0;
}

sCv.addEventListener('mousemove', mouseMove);
function mouseMove(e) {
  const ratio = window.devicePixelRatio;
  mouseX = Math.floor(e.offsetX*ratio/scale);
  mouseY = Math.floor(e.offsetY*ratio/scale);
}
sCv.addEventListener('mousedown', mouseDown);
function mouseDown(e) {
  sCv.focus({ preventScroll: true });
  btns[e.button] = true;
}
window.addEventListener('mouseup', mouseUp);
function mouseUp(e) {
  btns[e.button] = false;
}

function canvasSize (cv, w, h, scale=1) {
  const ratio = window.devicePixelRatio;
  cv.style.width = Math.round(w/ratio*scale)+'px';
  cv.style.height = Math.round(h/ratio*scale)+'px';
  cv.width = w*scale;
  cv.height = h*scale;
}

window.addEventListener('resize', resize);
function resize() {
  canvasSize(rCv, width, ramHeight, scale); 
  canvasSize(mCv, width, height, scale);
  canvasSize(sCv, 256, 256, scale);
  rCtx.imageSmoothingEnabled = false;
  mCtx.imageSmoothingEnabled = false;
  sCtx.imageSmoothingEnabled = false;
  tCtx.imageSmoothingEnabled = false;
}
resize();

// document.getElementById("binary-emulate").addEventListener("click", () => {
//   document.getElementById("log").innerText  = "";
//   document.getElementById("popup").classList.toggle("hidden");
//   localStorage.setItem("bscript", bscriptElt.value);
//   bscript(bscriptElt.value);
//   bssembly(bssemblyElt.value);
//   readable(bssemblyElt.value);
//   emulate(binary.value);
// });
document.getElementById("popup-close").addEventListener("click", () => {
  document.getElementById("popup").classList.toggle("hidden");
  document.getElementById("main").style.display = "";
  clearTimeout(exeTimeout);
  toSync = false;
});

document.getElementById("emulate-reset").addEventListener("click", () => {
  emulate(binary.value);
});

document.getElementById("emulate-execute").addEventListener("click", () => {
  emulate(binary.value);
  nextExecute(1);
});

document.getElementById("emulate-stop").addEventListener("click", () => {
  const stopBtn = document.getElementById("emulate-stop");
  if (stopBtn.innerText === "Resume") {
    nextExecute(1);
    stopBtn.innerText = "Stop";
  } else {
    clearTimeout(exeTimeout);
    toSync = false;
    stopBtn.innerText = "Resume";
  }
});

document.getElementById("emulate-step").addEventListener("click", () => {
  execute();
  clearTimeout(exeTimeout);
  toSync = false;
  document.getElementById("emulate-stop").innerText = "Resume";
});

overclockBtn.addEventListener("click", () => {
  applyOverclock(!overclocked, true);
});

document.getElementById("copy-rom").addEventListener("click", () => {
  var copyText = document.getElementById("copy-rom-text");
  copyText.value = hdd.replace(/(.{8})/g, "$1\n");

  // Select the text field
  copyText.select();
  copyText.setSelectionRange(0, 99999); // For mobile devices

   // Copy the text inside the text field
  navigator.clipboard.writeText(copyText.value);
});

document.getElementById("screen-color").addEventListener("change", (e) => {
  screenColor = e.target.value;
  localStorage.setItem("screenColor", screenColor);
});
document.getElementById("scale").addEventListener("change", (e) => {
  scale = +e.target.value;
  localStorage.setItem("scale", scale);
});

const keyCode = {
  "ArrowLeft":1,
  "ArrowUp":2,
  "ArrowRight":3,
  "ArrowDown":4,
  "Space":5,
}