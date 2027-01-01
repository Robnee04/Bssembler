let rCv = document.getElementById("registries");
let sCv = document.getElementById("screen");
let tCv = new OffscreenCanvas(256, 256);
let rCtx = rCv.getContext("2d");
let sCtx = sCv.getContext("2d");
let tCtx = tCv.getContext("2d");
let aCtx = null;
// Registers are reflowed into four bands of 64 registers so the visual stays
// readable in the side rail instead of becoming a 256-pixel-wide strip.
const REGISTER_BAND_COUNT = 4;
const REGISTER_BAND_COLS = 64;
const REGISTER_BAND_GAP = 1;
const REGISTER_GRID_W = REGISTER_BAND_COLS;
const REGISTER_GRID_H = REGISTER_BAND_COUNT * 8 + (REGISTER_BAND_COUNT - 1) * REGISTER_BAND_GAP;
const registerBaseCv = document.createElement("canvas");
registerBaseCv.width = REGISTER_GRID_W;
registerBaseCv.height = REGISTER_GRID_H;
const registerBaseCtx = registerBaseCv.getContext("2d");
// Cache decoded TEX16 textures for the current RAM contents/color.
let textureVersion = 0;
let textureCacheVersion = -1;
const textureCache = new Map();
// Cache decoded 16x16 4bpp TXCOL textures. Each entry is an array of 8
// pre-shaded canvases keyed by the texture's RAM address. Writes that overlap
// a cached texture block invalidate only that block, so per-frame RAM updates
// (raycaster depth/entity buffers) do not rebuild every texture.
const TXCOL_TEXTURE_BYTES = 176; // 16 RGB palette entries + 128 packed pixel bytes
const TXCOL_SHADE_FACTORS = [256, 220, 184, 150, 118, 88, 62, 42];
const txColCache = new Map();

function invalidateTxColCache(cpos) {
  if (txColCache.size === 0) return;
  for (const addr of txColCache.keys()) {
    if (cpos >= addr && cpos < addr + TXCOL_TEXTURE_BYTES) {
      txColCache.delete(addr);
      break;
    }
  }
}

function getTxColCanvas(texAddr, shade) {
  let variants = txColCache.get(texAddr);
  if (!variants) {
    variants = new Array(8).fill(null);
    txColCache.set(texAddr, variants);
  }
  let canvas = variants[shade];
  if (canvas) return canvas;
  canvas = new OffscreenCanvas(16, 16);
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(16, 16);
  const palette = new Array(16);
  for (let i = 0; i < 16; i++) {
    const p = texAddr + i * 3;
    palette[i] = [readByteNum(p), readByteNum(p + 1), readByteNum(p + 2)];
  }
  const factor = TXCOL_SHADE_FACTORS[shade];
  for (let y = 0; y < 16; y++) {
    const row = texAddr + 48 + y * 8;
    for (let x = 0; x < 16; x++) {
      const packed = readByteNum(row + (x >> 1));
      const idx = (x & 1) ? (packed & 15) : (packed >> 4);
      const rgb = palette[idx];
      const o = (y * 16 + x) * 4;
      img.data[o] = Math.min(255, Math.round(rgb[0] * factor / 256));
      img.data[o + 1] = Math.min(255, Math.round(rgb[1] * factor / 256));
      img.data[o + 2] = Math.min(255, Math.round(rgb[2] * factor / 256));
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  variants[shade] = canvas;
  return canvas;
}

// TEXPOLY: textured triangles sampled directly from the active ROM bank.
// Texture header (8 bytes): byte 0 = mode (bits 0-1: 0=1bpp, 1=2bpp, 2=4bpp,
// 3=8bpp) with bit 7 = color-key transparency enabled; log2(w), log2(h);
// byte 3 = transparent palette index when bit 7 is set (0 otherwise);
// paletteOffset u16 LE, dataOffset u16 LE. Pixels are packed MSB-first and
// UVs wrap via bitmask, so one texture can tile arbitrarily.
const TEXPOLY_HEADER_BYTES = 8;
const TEXPOLY_MAX_TRIS = 255;
const texPolyCache = new Map();
let texPolyCanvas = null;
let texPolyCtx = null;
let texPolyImage = null;
let texPolyPixels = null;
const texPolyVX = new Float64Array(TEXPOLY_MAX_TRIS * 3);
const texPolyVY = new Float64Array(TEXPOLY_MAX_TRIS * 3);
const texPolyVU = new Float64Array(TEXPOLY_MAX_TRIS * 3);
const texPolyVV = new Float64Array(TEXPOLY_MAX_TRIS * 3);
const texPolyAreas = new Float64Array(TEXPOLY_MAX_TRIS);
const texPolyBoxes = new Int16Array(TEXPOLY_MAX_TRIS * 4);

function clearTexPolyCache() {
  texPolyCache.clear();
}

function ensureTexPolyBuffers() {
  if (texPolyCanvas) return;
  texPolyCanvas = new OffscreenCanvas(256, 256);
  texPolyCtx = texPolyCanvas.getContext("2d");
  texPolyImage = texPolyCtx.createImageData(256, 256);
  texPolyPixels = new Uint32Array(texPolyImage.data.buffer);
}

function getTexPolyTexture(texAddr, bank) {
  const bankIndex = bank === undefined ? romBank : (bank & 0xFF);
  const bankBase = bankIndex * ROM_BANK_SIZE;
  const key = bankBase + texAddr;
  if (texPolyCache.has(key)) return texPolyCache.get(key);
  let tex = null;
  if (texAddr >= 0 && texAddr + TEXPOLY_HEADER_BYTES <= ROM_BANK_SIZE) {
    const h = bankBase + texAddr;
    const rawMode = romImage[h];
    const mode = rawMode & 3;
    const logW = romImage[h + 1];
    const logH = romImage[h + 2];
    if ((rawMode & 0x7C) === 0 && logW >= 1 && logW <= 8 && logH >= 1 && logH <= 8) {
      const width = 1 << logW;
      const height = 1 << logH;
      const bpp = mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : 8;
      const colors = 1 << bpp;
      const alphaEnabled = (rawMode & 0x80) !== 0;
      const alphaKey = alphaEnabled ? romImage[h + 3] : -1;
      const paletteOffset = romImage[h + 4] | (romImage[h + 5] << 8);
      const dataOffset = romImage[h + 6] | (romImage[h + 7] << 8);
      const rowBytes = ((width * bpp) + 7) >> 3;
      const paletteBytes = colors * 3;
      if ((!alphaEnabled || alphaKey < colors) &&
          texAddr + paletteOffset + paletteBytes <= ROM_BANK_SIZE &&
          texAddr + dataOffset + rowBytes * height <= ROM_BANK_SIZE) {
        tex = {
          mode,
          bpp,
          widthMask: width - 1,
          heightMask: height - 1,
          rowBytes,
          colors,
          alphaKey,
          paletteBase: bankBase + texAddr + paletteOffset,
          dataBase: bankBase + texAddr + dataOffset,
          palettes: new Array(8).fill(null)
        };
      }
    }
  }
  texPolyCache.set(key, tex);
  return tex;
}

function getTexPolyPalette(tex, shade) {
  let palette = tex.palettes[shade];
  if (palette) return palette;
  const factor = TXCOL_SHADE_FACTORS[shade];
  palette = new Uint32Array(tex.colors);
  for (let i = 0; i < tex.colors; i++) {
    const p = tex.paletteBase + i * 3;
    const r = Math.min(255, Math.round(romImage[p] * factor / 256));
    const g = Math.min(255, Math.round(romImage[p + 1] * factor / 256));
    const b = Math.min(255, Math.round(romImage[p + 2] * factor / 256));
    palette[i] = (0xFF000000 | (b << 16) | (g << 8) | r) >>> 0;
  }
  tex.palettes[shade] = palette;
  return palette;
}

function drawTexPoly(triCount, vertexAddr, texAddr, shade) {
  if (triCount <= 0) return;
  const tex = getTexPolyTexture(texAddr);
  if (!tex) return;
  if (shade > 7) shade = 7;
  const palette = getTexPolyPalette(tex, shade);
  const mode = tex.mode;
  const alphaKey = tex.alphaKey;
  const widthMask = tex.widthMask;
  const heightMask = tex.heightMask;
  const rowBytes = tex.rowBytes;
  const dataBase = tex.dataBase;
  const rom = romImage;

  let unionX0 = 256;
  let unionY0 = 256;
  let unionX1 = -1;
  let unionY1 = -1;

  for (let t = 0; t < triCount; t++) {
    const baseV = t * 3;
    let vaddr = vertexAddr + t * 24;
    for (let v = 0; v < 3; v++) {
      const x = signed16(readByteNum(vaddr) | (readByteNum(vaddr + 1) << 8)) / 128;
      const y = signed16(readByteNum(vaddr + 2) | (readByteNum(vaddr + 3) << 8)) / 128;
      const u = signed16(readByteNum(vaddr + 4) | (readByteNum(vaddr + 5) << 8)) / 16;
      const vv = signed16(readByteNum(vaddr + 6) | (readByteNum(vaddr + 7) << 8)) / 16;
      const i = baseV + v;
      texPolyVX[i] = x;
      texPolyVY[i] = y;
      texPolyVU[i] = u;
      texPolyVV[i] = vv;
      vaddr += 8;
    }
    const i0 = baseV;
    const i1 = baseV + 1;
    const i2 = baseV + 2;
    const x0 = texPolyVX[i0], y0 = texPolyVY[i0];
    const x1 = texPolyVX[i1], y1 = texPolyVY[i1];
    const x2 = texPolyVX[i2], y2 = texPolyVY[i2];
    let area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (area < 0) {
      const tx = texPolyVX[i1]; texPolyVX[i1] = texPolyVX[i2]; texPolyVX[i2] = tx;
      const ty = texPolyVY[i1]; texPolyVY[i1] = texPolyVY[i2]; texPolyVY[i2] = ty;
      const tu = texPolyVU[i1]; texPolyVU[i1] = texPolyVU[i2]; texPolyVU[i2] = tu;
      const tv = texPolyVV[i1]; texPolyVV[i1] = texPolyVV[i2]; texPolyVV[i2] = tv;
      area = -area;
    }
    texPolyAreas[t] = area;
    const box = t * 4;
    if (area <= 1e-9) {
      texPolyBoxes[box] = 1;
      texPolyBoxes[box + 1] = 0;
      texPolyBoxes[box + 2] = 1;
      texPolyBoxes[box + 3] = 0;
      continue;
    }
    const minX = Math.min(texPolyVX[i0], texPolyVX[i1], texPolyVX[i2]);
    const maxX = Math.max(texPolyVX[i0], texPolyVX[i1], texPolyVX[i2]);
    const minY = Math.min(texPolyVY[i0], texPolyVY[i1], texPolyVY[i2]);
    const maxY = Math.max(texPolyVY[i0], texPolyVY[i1], texPolyVY[i2]);
    const bx0 = Math.max(0, Math.floor(minX));
    const bx1 = Math.min(255, Math.ceil(maxX) - 1);
    const by0 = Math.max(0, Math.floor(minY));
    const by1 = Math.min(255, Math.ceil(maxY) - 1);
    texPolyBoxes[box] = bx0;
    texPolyBoxes[box + 1] = bx1;
    texPolyBoxes[box + 2] = by0;
    texPolyBoxes[box + 3] = by1;
    if (bx0 <= bx1 && by0 <= by1) {
      if (bx0 < unionX0) unionX0 = bx0;
      if (bx1 > unionX1) unionX1 = bx1;
      if (by0 < unionY0) unionY0 = by0;
      if (by1 > unionY1) unionY1 = by1;
    }
  }
  if (unionX0 > unionX1 || unionY0 > unionY1) return;

  ensureTexPolyBuffers();
  const pixels = texPolyPixels;
  for (let y = unionY0; y <= unionY1; y++) {
    pixels.fill(0, y * 256 + unionX0, y * 256 + unionX1 + 1);
  }

  for (let t = 0; t < triCount; t++) {
    const area = texPolyAreas[t];
    if (area <= 1e-9) continue;
    const box = t * 4;
    const bx0 = texPolyBoxes[box];
    const bx1 = texPolyBoxes[box + 1];
    const by0 = texPolyBoxes[box + 2];
    const by1 = texPolyBoxes[box + 3];
    if (bx0 > bx1 || by0 > by1) continue;
    const i0 = t * 3, i1 = i0 + 1, i2 = i0 + 2;
    const x0 = texPolyVX[i0], y0 = texPolyVY[i0];
    const x1 = texPolyVX[i1], y1 = texPolyVY[i1];
    const x2 = texPolyVX[i2], y2 = texPolyVY[i2];
    const u0 = texPolyVU[i0], v0 = texPolyVV[i0];
    const u1 = texPolyVU[i1], v1 = texPolyVV[i1];
    const u2 = texPolyVU[i2], v2 = texPolyVV[i2];
    const invArea = 1 / area;
    const dw0 = y1 - y2;
    const dw1 = y2 - y0;
    const dw2 = y0 - y1;
    const pxStart = bx0 + 0.5;
    for (let py = by0; py <= by1; py++) {
      const cy = py + 0.5;
      let w0 = (x1 - pxStart) * (y2 - cy) - (x2 - pxStart) * (y1 - cy);
      let w1 = (x2 - pxStart) * (y0 - cy) - (x0 - pxStart) * (y2 - cy);
      let w2 = (x0 - pxStart) * (y1 - cy) - (x1 - pxStart) * (y0 - cy);
      const rowBase = py * 256;
      for (let px = bx0; px <= bx1; px++) {
        if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
          const u = (w0 * u0 + w1 * u1 + w2 * u2) * invArea;
          const v = (w0 * v0 + w1 * v1 + w2 * v2) * invArea;
          const tx = Math.floor(u) & widthMask;
          const ty = Math.floor(v) & heightMask;
          let idx;
          if (mode === 0) {
            const packed = rom[dataBase + ty * rowBytes + (tx >> 3)];
            idx = (packed >> (7 - (tx & 7))) & 1;
          } else if (mode === 1) {
            const packed = rom[dataBase + ty * rowBytes + (tx >> 2)];
            idx = (packed >> (6 - ((tx & 3) << 1))) & 3;
          } else if (mode === 2) {
            const packed = rom[dataBase + ty * rowBytes + (tx >> 1)];
            idx = (tx & 1) ? (packed & 15) : (packed >> 4);
          } else {
            idx = rom[dataBase + ty * rowBytes + tx] & 255;
          }
          // Keyed texels stay transparent in the scratch buffer (pre-zeroed).
          if (idx !== alphaKey) pixels[rowBase + px] = palette[idx];
        }
        w0 += dw0;
        w1 += dw1;
        w2 += dw2;
      }
    }
  }

  const w = unionX1 - unionX0 + 1;
  const h = unionY1 - unionY0 + 1;
  texPolyCtx.putImageData(texPolyImage, 0, 0, unionX0, unionY0, w, h);
  sCtx.imageSmoothingEnabled = false;
  sCtx.drawImage(texPolyCanvas, unionX0, unionY0, w, h,
    unionX0 * scale, unionY0 * scale, w * scale, h * scale);
}
const SOUND_WAVES = ["square", "sawtooth", "triangle", "noise", "sine"];
const SOUND_CHANNELS = SOUND_WAVES.length;
let soundVoices = new Array(SOUND_CHANNELS).fill(null);
let soundChannelWaves = Array.from({ length: SOUND_CHANNELS }, (_, i) => i);
// PATCH assigns one of these per channel. Preset 0 is the built-in default;
// wave 255 means "keep the channel's WAVE setting".
const SOUND_DEFAULT_PATCH = Object.freeze({
  wave: 255, attack: 0, decay: 0, sustain: 255, release: 0, volume: 255, pulseWidth: 128
});
let soundChannelPatches = Array.from({ length: SOUND_CHANNELS }, () => ({ ...SOUND_DEFAULT_PATCH }));
let soundPatchTableBase = -1;
let soundMasterBus = null;
let soundMasterLimiter = null;
let soundMasterOut = null;
const SAMPLE_VOICES = 4;
const SAMPLE_FADE_SECONDS = 0.01;
const SAMPLE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
let sampleDirectoryBank = -1;
let sampleDirectoryOffset = 0;
let sampleVoices = new Array(SAMPLE_VOICES).fill(null);
let romAudioVersion = 0;
const sampleBufferCache = new Map();
let sampleBufferCacheBytes = 0;

function ensureAudioContext() {
  if(aCtx == null) aCtx = new AudioContext();
  if(aCtx.state === "suspended") aCtx.resume().catch(() => {});
  return aCtx;
}

function ensureSoundMaster() {
  if(soundMasterBus !== null && soundMasterLimiter !== null && soundMasterOut !== null) return;
  soundMasterBus = aCtx.createGain();
  soundMasterLimiter = aCtx.createDynamicsCompressor();
  soundMasterOut = aCtx.createGain();
  // Master limiter and headroom: several voices summed at a high UI volume
  // used to exceed full scale and hard-clip at the destination. The limiter
  // catches peaks, and the final 0.85 gain keeps its brief overshoot below 0 dBFS.
  soundMasterLimiter.threshold.value = -3;
  soundMasterLimiter.knee.value = 0;
  soundMasterLimiter.ratio.value = 20;
  soundMasterLimiter.attack.value = 0.001;
  soundMasterLimiter.release.value = 0.15;
  soundMasterOut.gain.value = 0.85;
  soundMasterBus.connect(soundMasterLimiter);
  soundMasterLimiter.connect(soundMasterOut);
  soundMasterOut.connect(aCtx.destination);
}

let rData = [];
let mData = [];
let bin = "";
const ROM_BANK_SIZE = 65536;
const ROM_BANK_COUNT = 256;
const ROM_SIZE = ROM_BANK_SIZE * ROM_BANK_COUNT; // 16 MB
let romImage = new Uint8Array(ROM_SIZE);
let romBank = 0;
const ROM_PAGE_DISPLAY = document.getElementById("rom-bank");
const STATUS_ROM_BANK = document.getElementById("status-rom-bank");

function updateRomBankDisplay() {
  if (ROM_PAGE_DISPLAY) ROM_PAGE_DISPLAY.textContent = romBank;
  if (STATUS_ROM_BANK) STATUS_ROM_BANK.textContent = romBank;
}

function setRomBank(bank) {
  romBank = bank & 0xFF;
  updateRomBankDisplay();
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function legacyBitsToRom(bits) {
  const next = new Uint8Array(ROM_SIZE);
  const limit = Math.min(bits.length, ROM_SIZE * 8);
  for (let i = 0; i < limit; i++) {
    if (bits[i] === "1") next[i >> 3] |= 1 << (7 - (i & 7));
  }
  return next;
}

// Text format:
// BSROM 1
// BANK <bank 0..255> <byte length 0..65536>
// <base64 data wrapped at 76 columns>
// Only non-empty banks are stored; unused banks are zero-filled on import.
function exportRomText() {
  const lines = ["BSROM 1", "; Bssembler banked ROM image (256 banks x 64 KB)"];
  for (let bank = 0; bank < ROM_BANK_COUNT; bank++) {
    const start = bank * ROM_BANK_SIZE;
    let last = ROM_BANK_SIZE - 1;
    while (last >= 0 && romImage[start + last] === 0) last--;
    if (last < 0) continue;
    const len = last + 1;
    lines.push(`BANK ${bank} ${len}`);
    const b64 = bytesToBase64(romImage.subarray(start, start + len));
    for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\n") + "\n";
}

function importRomText(text) {
  const cleaned = String(text ?? "").replace(/^\uFEFF/, "");
  const rawLines = cleaned.split(/\r?\n/);
  const firstLine = rawLines.find(line => {
    const t = line.trim();
    return t !== "" && !t.startsWith(";");
  });
  if (!firstLine) throw new Error("Empty ROM file");
  if (!/^BSROM\s+1$/i.test(firstLine.trim())) {
    if (/^[\s01]+$/.test(cleaned) && cleaned.replace(/\s+/g, "").length > 0) {
      romImage = legacyBitsToRom(cleaned.replace(/\s+/g, ""));
      clearTexPolyCache();
      invalidateSampleCache();
      setRomBank(0);
      return { banks: 1, legacy: true };
    }
    throw new Error("Not a BSROM 1 text file");
  }
  const next = new Uint8Array(ROM_SIZE);
  let bank = -1;
  let bankLen = 0;
  let parts = [];
  let bankCount = 0;
  let headerSeen = false;
  const flushBank = () => {
    if (bank < 0) return;
    let bytes;
    try {
      bytes = base64ToBytes(parts.join(""));
    } catch (err) {
      throw new Error(`Invalid base64 in bank ${bank}`);
    }
    const len = Math.min(bankLen, bytes.length, ROM_BANK_SIZE);
    next.set(bytes.subarray(0, len), bank * ROM_BANK_SIZE);
    bank = -1;
    parts = [];
    bankCount++;
  };
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(";")) continue;
    if (!headerSeen) {
      headerSeen = true;
      continue;
    }
    const bankMatch = /^BANK\s+(\d+)\s+(\d+)$/i.exec(trimmed);
    if (bankMatch) {
      flushBank();
      const b = Number(bankMatch[1]);
      const len = Number(bankMatch[2]);
      if (!Number.isInteger(b) || b < 0 || b >= ROM_BANK_COUNT) {
        throw new Error(`Invalid bank number ${bankMatch[1]}`);
      }
      if (!Number.isInteger(len) || len < 0 || len > ROM_BANK_SIZE) {
        throw new Error(`Invalid bank length ${bankMatch[2]}`);
      }
      bank = b;
      bankLen = len;
      parts = [];
      continue;
    }
    if (bank < 0) throw new Error("Unexpected data before BANK line");
    parts.push(trimmed.replace(/\s+/g, ""));
  }
  flushBank();
  romImage = next;
  clearTexPolyCache();
  invalidateSampleCache();
  setRomBank(0);
  return { banks: bankCount, legacy: false };
}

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
let nextRenderDeadline = 0;
let renderTargetFps = -1;
let memoryDirty = true;
let lastMemoryDraw = 0;
let memoryBaseCv = document.createElement("canvas");
let memoryBaseCtx = memoryBaseCv.getContext("2d");

// The memory bitmap lives in a separate quality window (with an in-page modal
// fallback if popups are blocked). The main page only renders it while open.
const MEMORY_VIEW_CELL_CSS = 2;
let memoryWindow = null;
let memoryWindowAttachTimer = 0;
let memoryWindowCanvas = null;
let memoryWindowCtx = null;
let memoryWindowPixel = 0;
let memoryWindowResizeBound = false;
let memoryFallbackOpen = false;
let memoryFallbackCanvas = null;
let memoryFallbackCtx = null;
let memoryFallbackPixel = 0;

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

const MIN_SCALE = 1;
const MAX_SCALE = 8;
let scaleMode = localStorage.getItem("scaleMode") === "manual" ? "manual" : "fit";
let scale = normalizeScale(localStorage.getItem("scale") ?? 2);
let cursor = 0;
let exeTimeout = 0;
let overclocked = false;
let fontMode = 0;
let toSync = false;
const RUN_STATE_LABELS = {
  ready: "Ready",
  running: "Running",
  paused: "Paused",
  halted: "Halted",
};
let runState = "ready";
let executionHalted = false;
let debugOneShot = false;
let debugHaltHit = false;
let debugStats = { instructions: 0, lineCounts: Object.create(null) };
const debugHooks = {
  active: false,
  stepping: false,
  ignoreBreakpointPc: -1,
  breakpointLines: new Set(),
  getSourceLine: null,
  onPause: null,
  onStateChange: null,
  onReset: null,
};
function resetDebugStats() {
  debugStats = { instructions: 0, lineCounts: Object.create(null) };
}
function debugSourceLineAt(pc) {
  if(!debugHooks.getSourceLine) return 0;
  const line = debugHooks.getSourceLine(pc);
  return line > 0 ? line : 0;
}
function notifyDebugPause(reason, pc, line) {
  if(line === undefined) line = debugSourceLineAt(pc);
  if(debugHooks.onPause) debugHooks.onPause(reason, pc, line);
}
let screenColor = localStorage.getItem("screenColor") ?? "#ffffff";
document.getElementById("screen-color").value = screenColor;
let popupElt = document.getElementById("popup");
let stageElt = document.getElementById("screen-stage");
let logElt = document.getElementById("log");
let fpsElt = document.getElementById("screen-fps");
let targetElt = document.getElementById("target-fps");
let overclockBtn = document.getElementById("emulate-overclock");
let memoryHeightElt = document.getElementById("memory-height");
let stopBtnElt = document.getElementById("emulate-stop");
let runStatePillElt = document.getElementById("run-state");
let statusStateElt = document.getElementById("status-state");
let statusTargetFpsElt = document.getElementById("status-target-fps");
let scaleValueElt = document.getElementById("scale-value");
let scaleFitBtn = document.getElementById("scale-fit");
let scaleDownBtn = document.getElementById("scale-down");
let scaleUpBtn = document.getElementById("scale-up");
let memorySizeElt = document.getElementById("memory-size");
let statusRamElt = document.getElementById("status-ram");
let memoryWindowOpenBtn = document.getElementById("memory-window-open");
let memoryWindowOpenLabel = document.getElementById("memory-window-open-label");
let memoryWindowStatusElt = document.getElementById("memory-window-status");
let memoryModalElt = document.getElementById("memory-modal");
let memoryModalTitleElt = document.getElementById("memory-modal-title");

function normalizeScale(value) {
  let s = parseInt(value, 10);
  if(!Number.isFinite(s)) s = 2;
  if(s < MIN_SCALE) s = MIN_SCALE;
  if(s > MAX_SCALE) s = MAX_SCALE;
  return s;
}

function formatByteSize(bytes) {
  if(bytes >= 1024) {
    const kb = bytes / 1024;
    return (Number.isInteger(kb) ? kb : kb.toFixed(1)) + " KB";
  }
  return bytes + " B";
}

function memoryViewTitle() {
  const rowLabel = height === 1 ? "row" : "rows";
  return "Memory — " + height + " " + rowLabel + " × " + width + " bits (" + formatByteSize(height * 32) + ")";
}

function updateMemoryWindowTitle() {
  if(memoryWindow && !memoryWindow.closed && memoryWindowCanvas) {
    try { memoryWindow.document.title = memoryViewTitle(); } catch(e) {}
  }
  if(memoryFallbackOpen && memoryModalTitleElt) {
    memoryModalTitleElt.textContent = memoryViewTitle();
  }
}

function updateMemoryInfo() {
  const size = formatByteSize(height * 32);
  if(memorySizeElt) memorySizeElt.textContent = size;
  if(statusRamElt) statusRamElt.textContent = height + (height === 1 ? " row" : " rows") + " · " + size;
  updateMemoryWindowTitle();
}

function updateStatusTargetFps() {
  if(statusTargetFpsElt) statusTargetFpsElt.textContent = targetFps;
}

function setRunState(state) {
  if(!Object.prototype.hasOwnProperty.call(RUN_STATE_LABELS, state)) state = "ready";
  runState = state;
  if(runStatePillElt) {
    runStatePillElt.textContent = RUN_STATE_LABELS[state];
    runStatePillElt.dataset.state = state;
  }
  if(statusStateElt) {
    statusStateElt.textContent = RUN_STATE_LABELS[state];
    statusStateElt.dataset.state = state;
  }
  if(popupElt) popupElt.dataset.runState = state;
  if(typeof debugHooks !== "undefined" && debugHooks.onStateChange) {
    debugHooks.onStateChange(state);
  }
}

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
updateMemoryInfo();
updateStatusTargetFps();
setRunState("ready");
let cursorElt = document.getElementById("cursor-pos");
let commandElt = document.getElementById("command");
let lastTime = performance.now();
let fpsWindowStart = lastTime;
let fpsWindowFrames = 0;
let lastCursorUiTime = 0;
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
  txColCache.clear();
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
  updateMemoryInfo();
  textureVersion++;
  txColCache.clear();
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
    nextRenderDeadline = 0;
    renderTargetFps = targetFps;
    renderRaf = requestAnimationFrame(render);
    return;
  }
  const interval = 1000 / targetFps;
  const now = performance.now();
  if(targetFps !== renderTargetFps) {
    nextRenderDeadline = 0;
    renderTargetFps = targetFps;
  }
  if(!nextRenderDeadline || nextRenderDeadline < now - interval) {
    nextRenderDeadline = now + interval;
  } else {
    nextRenderDeadline += interval;
    if(nextRenderDeadline <= now) {
      const missed = Math.floor((now - nextRenderDeadline) / interval) + 1;
      nextRenderDeadline += missed * interval;
    }
  }
  const delay = Math.max(0, nextRenderDeadline - now);
  renderTimeout = setTimeout(render, delay);
}

function applyTargetFps(rate, updateUser) {
  targetFps = normalizeTargetFps(rate);
  targetElt.value = targetFps;
  if(updateUser) userTargetFps = targetFps;
  localStorage.setItem("targetFps", targetFps);
  updateStatusTargetFps();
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
  updateStatusTargetFps();
  scheduleNextRender();
});
targetElt.addEventListener("change", function() {
  const rate = normalizeTargetFps(this.value);
  this.value = rate;
  targetFps = rate;
  userTargetFps = rate;
  localStorage.setItem("targetFps", rate);
  updateStatusTargetFps();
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

function layoutRegisterCanvas() {
  if(!rCv) return;
  const host = rCv.parentElement;
  const availCss = host ? Math.max(0, host.clientWidth - 16) : 0;
  if(availCss < 16) return;
  const ratio = window.devicePixelRatio || 1;
  let pixel = Math.floor((availCss * ratio) / REGISTER_GRID_W);
  pixel = Math.max(1, Math.min(16, pixel));
  const backingW = REGISTER_GRID_W * pixel;
  const backingH = REGISTER_GRID_H * pixel;
  if(rCv.width !== backingW || rCv.height !== backingH) {
    rCv.width = backingW;
    rCv.height = backingH;
  }
  rCv.style.width = (backingW / ratio) + "px";
  rCv.style.height = (backingH / ratio) + "px";
  rCtx.imageSmoothingEnabled = false;
}

function renderRegisters() {
  const imgData = registerBaseCtx.createImageData(REGISTER_GRID_W, REGISTER_GRID_H);
  const data = imgData.data;
  for(let reg = 0; reg < 256; reg++) {
    const band = reg >> 6;
    const col = reg & 63;
    for(let bit = 0; bit < 8; bit++) {
      const y = band * 9 + bit;
      const p = (y * REGISTER_GRID_W + col) * 4;
      const c = rData[reg * 8 + bit] ? 255 : 0;
      data[p] = c;
      data[p + 1] = c;
      data[p + 2] = c;
      data[p + 3] = 255;
    }
  }
  registerBaseCtx.putImageData(imgData, 0, 0);
  if(!rCv.width || !rCv.height) return;
  rCtx.clearRect(0, 0, rCv.width, rCv.height);
  rCtx.imageSmoothingEnabled = false;
  rCtx.drawImage(
    registerBaseCv,
    0, 0, REGISTER_GRID_W, REGISTER_GRID_H,
    0, 0, rCv.width, rCv.height
  );
}

function updateMemoryViewUi() {
  const windowOpen = !!(memoryWindow && !memoryWindow.closed);
  const open = windowOpen || memoryFallbackOpen;
  if(memoryWindowOpenBtn) memoryWindowOpenBtn.classList.toggle("active", open);
  if(memoryWindowOpenLabel) {
    memoryWindowOpenLabel.textContent = open ? "Focus memory view" : "Open memory window";
  }
  if(memoryWindowStatusElt) {
    memoryWindowStatusElt.textContent = windowOpen ? "Window open" : (memoryFallbackOpen ? "In-page view open" : "Window closed");
    memoryWindowStatusElt.dataset.state = open ? "open" : "closed";
  }
}

function layoutMemoryCanvas(canvas, dpr) {
  const ratio = dpr > 0 ? dpr : 1;
  const pixel = Math.max(1, Math.round(MEMORY_VIEW_CELL_CSS * ratio));
  const backingW = width * pixel;
  const backingH = height * pixel;
  if(canvas.width !== backingW || canvas.height !== backingH) {
    canvas.width = backingW;
    canvas.height = backingH;
  }
  canvas.style.width = (backingW / ratio) + "px";
  canvas.style.height = (backingH / ratio) + "px";
  const ctx = canvas.getContext("2d");
  if(ctx) ctx.imageSmoothingEnabled = false;
  return pixel;
}

function layoutMemoryWindowCanvas() {
  if(!memoryWindowCanvas || !memoryWindow || memoryWindow.closed) return;
  memoryWindowPixel = layoutMemoryCanvas(memoryWindowCanvas, memoryWindow.devicePixelRatio || 1);
  memoryWindowCtx = memoryWindowCanvas.getContext("2d");
  if(memoryWindowCtx) memoryWindowCtx.imageSmoothingEnabled = false;
}

function layoutMemoryFallbackCanvas() {
  if(!memoryFallbackCanvas) return;
  memoryFallbackPixel = layoutMemoryCanvas(memoryFallbackCanvas, window.devicePixelRatio || 1);
  memoryFallbackCtx = memoryFallbackCanvas.getContext("2d");
  if(memoryFallbackCtx) memoryFallbackCtx.imageSmoothingEnabled = false;
}

function layoutActiveMemoryViews() {
  if(memoryWindow && !memoryWindow.closed && memoryWindowCanvas) layoutMemoryWindowCanvas();
  if(memoryFallbackOpen && memoryFallbackCanvas) layoutMemoryFallbackCanvas();
}

function drawMemoryToActiveTarget(time, force) {
  let canvas = null;
  let ctx = null;
  let pixel = 0;
  if(memoryWindow) {
    if(memoryWindow.closed) {
      detachMemoryWindow(false);
      return;
    }
    if(!memoryWindowCanvas) return;
    canvas = memoryWindowCanvas;
    ctx = memoryWindowCtx;
    pixel = memoryWindowPixel;
  } else if(memoryFallbackOpen && memoryFallbackCanvas) {
    canvas = memoryFallbackCanvas;
    ctx = memoryFallbackCtx;
    pixel = memoryFallbackPixel;
  } else {
    return;
  }
  if(!canvas || !ctx || !pixel) return;
  const largeMemory = height > 512;
  if(!force && largeMemory && time - lastMemoryDraw < 100) return;
  redrawMemoryBase();
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(memoryBaseCv, 0, 0, width, height, 0, 0, width * pixel, height * pixel);
  ctx.fillStyle = "#f90";
  const bitIndex = cursor * 8;
  const cx = (bitIndex % width) * pixel;
  const cy = Math.floor(bitIndex / width) * pixel;
  if(cy < height * pixel) ctx.fillRect(cx, cy, pixel, pixel);
  lastMemoryDraw = time;
}

function attachMemoryWindow() {
  if(memoryWindowAttachTimer) {
    clearTimeout(memoryWindowAttachTimer);
    memoryWindowAttachTimer = 0;
  }
  if(!memoryWindow || memoryWindow.closed) {
    detachMemoryWindow(false);
    return;
  }
  let doc = null;
  try { doc = memoryWindow.document; } catch(e) { doc = null; }
  if(!doc) {
    detachMemoryWindow(false);
    return;
  }
  const canvas = doc.getElementById("memory-view");
  if(!canvas) {
    memoryWindowAttachTimer = setTimeout(attachMemoryWindow, 50);
    return;
  }
  memoryWindowCanvas = canvas;
  memoryWindowCtx = canvas.getContext("2d");
  try { doc.title = memoryViewTitle(); } catch(e) {}
  if(!memoryWindowResizeBound) {
    try {
      memoryWindow.addEventListener("resize", handleMemoryWindowResize);
      memoryWindowResizeBound = true;
    } catch(e) {}
  }
  layoutMemoryWindowCanvas();
  lastMemoryDraw = 0;
  drawMemoryToActiveTarget(performance.now(), true);
  updateMemoryViewUi();
}

function handleMemoryWindowResize() {
  if(!memoryWindow || memoryWindow.closed || !memoryWindowCanvas) return;
  layoutMemoryWindowCanvas();
  lastMemoryDraw = 0;
  drawMemoryToActiveTarget(performance.now(), true);
}

function detachMemoryWindow(closeWindow) {
  if(memoryWindowAttachTimer) {
    clearTimeout(memoryWindowAttachTimer);
    memoryWindowAttachTimer = 0;
  }
  const win = memoryWindow;
  const shouldClose = closeWindow && win && !win.closed;
  memoryWindow = null;
  memoryWindowCanvas = null;
  memoryWindowCtx = null;
  memoryWindowPixel = 0;
  memoryWindowResizeBound = false;
  lastMemoryDraw = 0;
  if(shouldClose) {
    try { win.close(); } catch(e) {}
  }
  updateMemoryViewUi();
}

function openMemoryFallback() {
  if(!memoryModalElt || memoryFallbackOpen) return;
  memoryFallbackOpen = true;
  memoryModalElt.classList.remove("hidden");
  memoryFallbackCanvas = document.getElementById("memory-modal-canvas");
  memoryFallbackCtx = memoryFallbackCanvas ? memoryFallbackCanvas.getContext("2d") : null;
  layoutMemoryFallbackCanvas();
  updateMemoryInfo();
  lastMemoryDraw = 0;
  drawMemoryToActiveTarget(performance.now(), true);
  updateMemoryViewUi();
  const closeBtn = document.getElementById("memory-modal-close");
  if(closeBtn) closeBtn.focus({ preventScroll: true });
}

function closeMemoryFallback() {
  if(!memoryFallbackOpen) return;
  memoryFallbackOpen = false;
  if(memoryModalElt) memoryModalElt.classList.add("hidden");
  memoryFallbackCanvas = null;
  memoryFallbackCtx = null;
  memoryFallbackPixel = 0;
  updateMemoryViewUi();
}

function openMemoryView() {
  if(memoryWindow && !memoryWindow.closed) {
    if(!memoryWindowCanvas) attachMemoryWindow();
    try { memoryWindow.focus(); } catch(e) {}
    return;
  }
  if(memoryFallbackOpen) {
    const closeBtn = document.getElementById("memory-modal-close");
    if(closeBtn) closeBtn.focus({ preventScroll: true });
    return;
  }
  let win = null;
  try {
    const ratio = window.devicePixelRatio || 1;
    const pixel = Math.max(1, Math.round(MEMORY_VIEW_CELL_CSS * ratio));
    const canvasCssWidth = width * pixel / ratio;
    const popupWidth = Math.max(560, Math.ceil(canvasCssWidth) + 64);
    win = window.open(
      "src/pages/memory.html",
      "bssembler-memory",
      "popup=yes,width=" + popupWidth + ",height=720,resizable=yes,scrollbars=yes"
    );
  } catch(e) {
    win = null;
  }
  if(!win) {
    openMemoryFallback();
    return;
  }
  memoryWindow = win;
  memoryWindowCanvas = null;
  memoryWindowCtx = null;
  memoryWindowPixel = 0;
  memoryWindowResizeBound = false;
  memoryWindowAttachTimer = 0;
  lastMemoryDraw = 0;
  updateMemoryViewUi();
  attachMemoryWindow();
  try { win.focus(); } catch(e) {}
}

function closeMemoryViews(closeWindow) {
  if(memoryWindow) detachMemoryWindow(closeWindow);
  closeMemoryFallback();
}

function render() {
  renderRaf = 0;
  renderTimeout = 0;
  let time = performance.now();
  frameCounter = (frameCounter + 1) & 0xFFFF;
  lastTime = time;
  fpsWindowFrames++;
  const fpsElapsed = time - fpsWindowStart;
  if (fpsElapsed >= 1000) {
    fpsElt.textContent = Math.min(999, Math.round(fpsWindowFrames * 1000 / fpsElapsed));
    fpsWindowStart = time;
    fpsWindowFrames = 0;
  }
  scheduleNextRender();
  renderRegisters();
  if(memoryWindow && memoryWindow.closed) detachMemoryWindow(false);
  drawMemoryToActiveTarget(time, false);
  if(toSync) {
    toSync = false;
    nextExecute(1);
  }
}
scheduleNextRender();

function emulate(str) {
  clearTimeout(exeTimeout);
  toSync = false;
  executionHalted = false;
  debugOneShot = false;
  debugHaltHit = false;
  debugHooks.stepping = false;
  debugHooks.ignoreBreakpointPc = -1;
  resetDebugStats();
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
  setRomBank(0);
  cursor = 0;
  if(cursorElt) cursorElt.textContent = "0";
  if(commandElt) commandElt.textContent = "0";
  timerStartTime = performance.now();
  fpsWindowStart = timerStartTime;
  fpsWindowFrames = 0;
  lastCursorUiTime = 0;
  frameCounter = 0;
  setFontMode(0);
  stopBtnElt.innerText = "Stop";
  lastDlyDeadline = 0;
  resetSoundVoices();
  r3dReset();
  colReset();
  logElt.innerText = "";
  prevLog = "";
  setRunState("ready");
  if(debugHooks.onReset) debugHooks.onReset(cursor);
  // nextExecute(1); don't auto execute
}

let jumpMode = 0;

// Precomputed opcode numbers (CMDs comes from sketch.js ARGs order).
const OP_SET16 = CMDs.indexOf("SET16");
const OP_CLR16 = CMDs.indexOf("CLR16");
const OP_CPY16 = CMDs.indexOf("CPY16");
const OP_INC16 = CMDs.indexOf("INC16");
const OP_DEC16 = CMDs.indexOf("DEC16");
const OP_ADD16 = CMDs.indexOf("ADD16");
const OP_SUB16 = CMDs.indexOf("SUB16");
const OP_MLT16 = CMDs.indexOf("MLT16");
const OP_BSL16 = CMDs.indexOf("BSL16");
const OP_BSR16 = CMDs.indexOf("BSR16");
const OP_EQL16 = CMDs.indexOf("EQL16");
const OP_NEQ16 = CMDs.indexOf("NEQ16");
const OP_LTH16 = CMDs.indexOf("LTH16");
const OP_GTH16 = CMDs.indexOf("GTH16");
const OP_INP16 = CMDs.indexOf("INP16");
const OP_OUT16 = CMDs.indexOf("OUT16");
const OP_IPT16 = CMDs.indexOf("IPT16");
const OP_PUT16 = CMDs.indexOf("PUT16");
const OP_RET16 = CMDs.indexOf("RET16");
const OP_TEX16 = CMDs.indexOf("TEX16");
const OP_TXT16 = CMDs.indexOf("TXT16");
const OP_PXL = CMDs.indexOf("PXL");
const OP_XPT16 = CMDs.indexOf("XPT16");
const OP_ROMB = CMDs.indexOf("ROMB");
const OP_GPBTN = CMDs.indexOf("GPBTN");
const OP_GPJOY = CMDs.indexOf("GPJOY");
const OP_POLY = CMDs.indexOf("POLY");
const OP_POLYAT = CMDs.indexOf("POLYAT");
const OP_SNDC = CMDs.indexOf("SNDC");
const OP_WAVE = CMDs.indexOf("WAVE");
const OP_PATCH = CMDs.indexOf("PATCH");
const OP_PTAB = CMDs.indexOf("PTAB");
const OP_AND = CMDs.indexOf("AND");
const OP_OR = CMDs.indexOf("OR");
const OP_XOR = CMDs.indexOf("XOR");
const OP_NOT = CMDs.indexOf("NOT");
const OP_DIV = CMDs.indexOf("DIV");
const OP_MOD = CMDs.indexOf("MOD");
const OP_AND16 = CMDs.indexOf("AND16");
const OP_OR16 = CMDs.indexOf("OR16");
const OP_XOR16 = CMDs.indexOf("XOR16");
const OP_NOT16 = CMDs.indexOf("NOT16");
const OP_DIV16 = CMDs.indexOf("DIV16");
const OP_MOD16 = CMDs.indexOf("MOD16");
const OP_RND16 = CMDs.indexOf("RND16");
const OP_SIN16 = CMDs.indexOf("SIN16");
const OP_COS16 = CMDs.indexOf("COS16");
const OP_TIME16 = CMDs.indexOf("TIME16");
const OP_FRAME16 = CMDs.indexOf("FRAME16");
const OP_OCLK = CMDs.indexOf("OCLK");
const OP_FPS16 = CMDs.indexOf("FPS16");
const OP_RAMH16 = CMDs.indexOf("RAMH16");
const OP_FONT = CMDs.indexOf("FONT");
const OP_MESHDEF = CMDs.indexOf("MESHDEF");
const OP_SCENE = CMDs.indexOf("SCENE");
const OP_MESH = CMDs.indexOf("MESH");
const OP_MSHOW = CMDs.indexOf("MSHOW");
const OP_RECT = CMDs.indexOf("RECT");
const OP_TXCOL = CMDs.indexOf("TXCOL");
const OP_HALT = CMDs.indexOf("HALT");
const OP_TEXPOLY = CMDs.indexOf("TEXPOLY");
const OP_TEXMESHDEF = CMDs.indexOf("TEXMESHDEF");
const OP_BILLB = CMDs.indexOf("BILLB");
const OP_FOG = CMDs.indexOf("FOG");
const OP_COLDEF = CMDs.indexOf("COLDEF");
const OP_COLCEIL = CMDs.indexOf("COLCEIL");
const OP_COLFLOOR = CMDs.indexOf("COLFLOOR");
const OP_COLWALL = CMDs.indexOf("COLWALL");
const OP_SMPTAB = CMDs.indexOf("SMPTAB");
const OP_SMP = CMDs.indexOf("SMP");
const OP_SMPSTOP = CMDs.indexOf("SMPSTOP");

// Overclocked execution runs in short wall-clock slices so the page stays
// responsive without splitting frames at an arbitrary instruction count.
// At a target frame rate, use most of one frame interval clamped to 12-14 ms
// so a 60 Hz frame can finish in one slice without long UI stalls; for uncapped
// rAF use a fixed slice. The instruction ceiling is only a safety bound.
const EXEC_SLICE_FRAME_RATIO = 0.75;
const EXEC_SLICE_MIN_MS = 12;
const EXEC_SLICE_MAX_MS = 14;
const EXEC_SLICE_RAF_MS = 8;
const EXEC_SLICE_HARD_LIMIT = 100000;
const EXEC_SLICE_TIME_CHECK_INTERVAL = 512;

function executionSliceBudgetMs() {
  if(targetFps > 0) {
    return Math.max(EXEC_SLICE_MIN_MS, Math.min(EXEC_SLICE_MAX_MS, (1000 / targetFps) * EXEC_SLICE_FRAME_RATIO));
  }
  return EXEC_SLICE_RAF_MS;
}

function execute() {
  executionHalted = false;
  debugHaltHit = false;
  let time = performance.now();
  let delta = time-emulatorTime;
  emulatorTime = time;
  const sliceBudgetMs = executionSliceBudgetMs();
  let loops = 0;
  while(loops < EXEC_SLICE_HARD_LIMIT) {
  if(cursor >= width*height/8) {
    executionHalted = true;
    setRunState("halted");
    notifyDebugPause("exit", cursor);
    return;
  }
  if(debugHooks.active && !debugHooks.stepping && debugHooks.getSourceLine) {
    if(cursor === debugHooks.ignoreBreakpointPc) {
      debugHooks.ignoreBreakpointPc = -1;
    } else {
      const dbgLine = debugSourceLineAt(cursor);
      if(dbgLine > 0 && debugHooks.breakpointLines.has(dbgLine)) {
        pauseAtDebug("breakpoint", cursor, dbgLine);
        return;
      }
    }
  }
  let command = readByteNum(cursor);
  if(debugHooks.active) {
    debugStats.instructions++;
    const statLine = debugSourceLineAt(cursor);
    if(statLine > 0) {
      debugStats.lineCounts[statLine] = (debugStats.lineCounts[statLine] || 0) + 1;
    }
  }
  if(loops == 0) {
    if(!overclocked || time - lastCursorUiTime >= 250 || lastCursorUiTime === 0) {
      lastCursorUiTime = time;
      cursorElt.textContent = cursor;
      commandElt.textContent = CMDs[command] ?? "EXT";
    }
  }
  switch(command) {
    case 0://EXT
      executionHalted = true;
      setRunState("halted");
      notifyDebugPause("exit", cursor);
      return;
    case 1://SET
      writePointerNum(cursor+1, readByteNum(cursor+2), false);
      cursor+=3;
      break;
    case 2://CLR
      writePointerNum(cursor+1, 0, false);
      cursor+=2;
      break;
    case 3://CPY
      writePointerNum(cursor+2, readPointerNum(cursor+1));
      cursor+=3;
      break;
    case 4://ADD
      writePointerNum(cursor+3, (readPointerNum(cursor+1)+readPointerNum(cursor+2)) & 255);
      cursor+=4;
      break;
    case 5://MLT
      writePointerNum(cursor+3, (readPointerNum(cursor+1)*readPointerNum(cursor+2)) & 255);
      cursor+=4;
      break;
    case 6://INC
      writePointerNum(cursor+1, (readPointerNum(cursor+1)+1) & 255);
      cursor+=2;
      break;
    case 7://JMP
      if(jumpMode == 0) cursor += 1+readWordNum(cursor+1)-32768;
      else cursor = readWordNum(cursor+1);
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
      debugLog(readPointerNum(cursor+1));
      cursor+=2;
      break;
    case 11://INP
      writePointer(cursor+1, dec2bin(prompt("input a number from 0 to 255")));
      cursor+=2;
      break;
    case 12://DLY
      const dlyTime = readPointerNum(cursor+1)*10;
      cursor+=2;
      if(debugOneShot) break;
      nextExecutePrecise(dlyTime);
      return;
      break;
    case 13://IPT
      //TODO: import memory bank
      (()=>{
        let source = bin2dec(readPointer16(cursor+1)+readPointer(cursor+2))*8;
        let target = bin2dec(readPointer16(cursor+2)+readPointer(cursor+4))*8;
        let length = bin2dec(readPointer16(cursor+3)+readPointer(cursor+6))*8;
        for (let i = 0; i < length; i++) {
          const bitIndex = source + i;
          const byteIndex = Math.floor(bitIndex / 8);
          let bit = 0;
          if (byteIndex >= 0 && byteIndex < ROM_BANK_SIZE) {
            bit = (romImage[byteIndex] >> (7 - (bitIndex & 7))) & 1;
          }
          mData[target+i] = bit;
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
      let subtract = readPointerNum(cursor+1)-readPointerNum(cursor+2);
      if(subtract < 0) subtract = 0;
      writePointerNum(cursor+3, subtract);
      cursor+=4;
      break;
    case 17://PUT
      writeByteNum(readPointerNum(cursor+2), readPointerNum(cursor+1));
      cursor+=4;
      break;
    case 18://RET
      writePointerNum(cursor+3, readByteNum(readPointerNum(cursor+1)+readPointerNum(cursor+2)));
      cursor+=4;
      break;
    case 19://EQL
      // console.log(readPointer(cursor+1),readPointer(cursor+2))
      if(readPointerNum(cursor+1) == readPointerNum(cursor+2)) {
        if(jumpMode == 0) cursor += 3+readWordNum(cursor+3)-32768;
        else cursor = readWordNum(cursor+3);
      } else cursor+=5;
      break;
    case 20://LFT
      {
        const x0 = readPointerNum(cursor+1);
        const y0 = readPointerNum(cursor+2);
        const x1 = readPointerNum(cursor+3);
        const y1 = readPointerNum(cursor+4);
        if(x0 === x1) {
          const yMin = Math.min(y0, y1);
          const yMax = Math.max(y0, y1);
          sCtx.fillStyle = screenColor;
          sCtx.fillRect(x0*scale, yMin*scale, scale, (yMax-yMin+1)*scale);
        } else if(y0 === y1) {
          const xMin = Math.min(x0, x1);
          const xMax = Math.max(x0, x1);
          sCtx.fillStyle = screenColor;
          sCtx.fillRect(xMin*scale, y0*scale, (xMax-xMin+1)*scale, scale);
        } else {
          drawLinePath(x0, y0, x1, y1);
        }
      }
      cursor+=5;
      break;
    case 21://LTH
      if(readPointerNum(cursor+1) < readPointerNum(cursor+2)) {
        if(jumpMode == 0) cursor += 3+readWordNum(cursor+3)-32768;
        else cursor = readWordNum(cursor+3);
      } else cursor+=5;
      break;
    case 22://GTH
      if(readPointerNum(cursor+1) > readPointerNum(cursor+2)) {
        if(jumpMode == 0) cursor += 3+readWordNum(cursor+3)-32768;
        else cursor = readWordNum(cursor+3);
      } else cursor+=5;
      break;
    case 23://DEC
      writePointerNum(cursor+1, (readPointerNum(cursor+1)-1+256) & 255);
      cursor+=2;
      break;
    case 24://BTN
      let btn = keys[readPointerNum(cursor+1)];
      if(typeof btn !== 'number') btn = 0;
      writePointerNum(cursor+2, btn);
      cursor+=3;
      break;
    case 25://RND
      writePointerNum(cursor+3, randRange(readPointerNum(cursor+1), readPointerNum(cursor+2)));
      cursor+=4;
      break;
    case 26://BSL
      writePointerNum(cursor+2, (readPointerNum(cursor+1) << 1) & 255);
      cursor+=3;
      break;
    case 27://BSR
      writePointerNum(cursor+2, readPointerNum(cursor+1) >> 1);
      cursor+=3;
      break;
    case 28://EXE
      //Deprecated
      alert("EXE is deprecated");
      break;
    case 29://PNT
      //TODO: draw point
      sCtx.fillStyle = screenColor;
      sCtx.fillRect(readPointerNum(cursor+1)*scale, readPointerNum(cursor+2)*scale, scale, scale);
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
        String.fromCharCode(readPointerNum(cursor+3)),
        readPointerNum(cursor+1),
        readPointerNum(cursor+2)
      );
      cursor+=4;
      break;
    case 32://DLT
      writePointerNum(cursor+1, delta);
      cursor+=2;
      break;
    case 33://SYN
      cursor+=1;
      if(debugOneShot) break;
      toSync = true;
      return;
      break;
    case 34://COL
      screenColor = colors[readPointerNum(cursor+1)];
      cursor+=2;
      break;
    case 35://RGB
      const r = readPointerNum(cursor+1);
      const g = readPointerNum(cursor+2);
      const b = readPointerNum(cursor+3);
      screenColor = `rgb(${r}, ${g}, ${b})`;
      cursor+=4;
      break;
    case 36://PSH
      posStack.push(cursor+2+readPointerNum(cursor+1));
      cursor+=2;
      break;
    case 37://POP
      cursor = posStack.pop();
      break;
    case 38://NEQ
      if(readPointerNum(cursor+1) != readPointerNum(cursor+2)) {
        if(jumpMode == 0) cursor += 3+readWordNum(cursor+3)-32768;
        else cursor = readWordNum(cursor+3);
      } else cursor+=5;
      break;
    case 39://SIN
      writePointerNum(cursor+2, Math.sin(readPointerNum(cursor+1)/128*Math.PI)*128+127.9);
      cursor+=3;
      break;
    case 40://COS
      writePointerNum(cursor+2, Math.cos(readPointerNum(cursor+1)/128*Math.PI)*128+127.9);
      cursor+=3;
      break;
    case 41://MPOS
      writePointerNum(cursor+1, mouseX);
      writePointerNum(cursor+2, mouseY);
      cursor+=3;
      break;
    case 42://MBTN
      writePointerNum(cursor+2, btns[readPointerNum(cursor+1)] ? 1 : 0);
      cursor+=3;
      break;
    case 43://SND
      playSound(
        readPointerNum(cursor+1),
        readPointerNum(cursor+2),
        readPointerNum(cursor+3),
        readPointerNum(cursor+4)
      );
      cursor+=5;
    break;
    case OP_SET16://SET16
      writePointer16Num(cursor+1, readWordNum(cursor+2), false);
      cursor+=4;
      break;
    case OP_CLR16://CLR16
      writePointer16Num(cursor+1, 0, false);
      cursor+=2;
      break;
    case OP_CPY16://CPY16
      writePointer16Num(cursor+2, readPointer16Num(cursor+1), false);
      cursor+=3;
      break;
    case OP_INC16://INC16
      writePointer16Num(cursor+1, (readPointer16Num(cursor+1)+1) & 65535);
      cursor+=2;
      break;
    case OP_DEC16://DEC16
      writePointer16Num(cursor+1, (readPointer16Num(cursor+1)-1+65536) & 65535);
      cursor+=2;
      break;
    case OP_ADD16://ADD16
      writePointer16Num(cursor+3, (readPointer16Num(cursor+1)+readPointer16Num(cursor+2)) & 65535);
      cursor+=4;
      break;
    case OP_SUB16://SUB16
      writePointer16Num(cursor+3, Math.max(readPointer16Num(cursor+1)-readPointer16Num(cursor+2), 0));
      cursor+=4;
      break;
    case OP_MLT16://MLT16
      writePointer16Num(cursor+3, (readPointer16Num(cursor+1)*readPointer16Num(cursor+2)) & 65535);
      cursor+=4;
      break;
    case OP_BSL16://BSL16
      writePointer16Num(cursor+1, (readPointer16Num(cursor+1)<<readPointer16Num(cursor+2)) & 65535);
      cursor+=3;
      break;
    case OP_BSR16://BSR16
      writePointer16Num(cursor+1, (readPointer16Num(cursor+1)>>readPointer16Num(cursor+2)) & 65535);
      cursor+=3;
      break;
    case OP_EQL16://EQL16
      writePointerNum(cursor+3, readPointer16Num(cursor+1)==readPointer16Num(cursor+2) ? 1 : 0);
      cursor+=4;
      break;
    case OP_NEQ16://NEQ16
      writePointerNum(cursor+3, readPointer16Num(cursor+1)!=readPointer16Num(cursor+2) ? 1 : 0);
      cursor+=4;
      break;
    case OP_LTH16://LTH16
      writePointerNum(cursor+3, readPointer16Num(cursor+1)<readPointer16Num(cursor+2) ? 1 : 0);
      cursor+=4;
      break;
    case OP_GTH16://GTH16
      writePointerNum(cursor+3, readPointer16Num(cursor+1)>readPointer16Num(cursor+2) ? 1 : 0);
      cursor+=4;
      break;
    case OP_INP16://INP16
      writePointer16(cursor+1, dec2bin(prompt("input a number from 0 to 65535")).padStart(16, '0'));
      cursor+=2;
      break;
    case OP_OUT16://OUT16
      debugLog(readPointer16Num(cursor+1));
      cursor+=2;
      break;
    case OP_IPT16://IPT16
      (()=>{
        let offset = readPointer16Num(cursor+1);
        let target = readPointer16Num(cursor+2)*8;
        let length = readPointer16Num(cursor+3);
        const bankBase = romBank * ROM_BANK_SIZE;
        for (let i = 0; i < length; i++) {
          const byte = romImage[bankBase + ((offset + i) & 0xFFFF)];
          const dest = target + i * 8;
          for (let bit = 0; bit < 8; bit++) {
            mData[dest + bit] = (byte >> (7 - bit)) & 1;
          }
        }
        textureVersion++;
        txColCache.clear();
        markMemoryDirty();
      })();
      cursor+=4;
      break;
    case OP_PUT16://PUT16
      writeByteNum(readPointer16Num(cursor+2), readPointerNum(cursor+1));
      cursor+=3;
      break;
    case OP_RET16://RET16
      writePointerNum(cursor+2, readByteNum(readPointer16Num(cursor+1)));
      cursor+=3;
      break;
    case OP_TEX16://TEX16
      (()=>{
        let texX = readPointerNum(cursor+1);
        let texY = readPointerNum(cursor+2);
        let texW = readPointerNum(cursor+3);
        let texH = readPointerNum(cursor+4);
        let loc = readPointer16Num(cursor+5);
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
    case OP_TXT16://TXT16
      (()=>{
        let length = readPointer16Num(cursor+4);
        let loc = readPointer16Num(cursor+3);
        let text = "";
        for(let pointer = 0; pointer < length; pointer++) {
          text += String.fromCharCode(readByteNum(loc+pointer));
        }
        drawBitmapText(text, readPointerNum(cursor+1), readPointerNum(cursor+2));
      })();
      cursor+=5;
      break;
    case OP_PXL://PXL
      let p = sCtx.getImageData(readPointerNum(cursor+1)*scale, readPointerNum(cursor+2)*scale, 1, 1).data;
      writePointerNum(cursor+3, p[0]);
      writePointerNum(cursor+4, p[1]);
      writePointerNum(cursor+5, p[2]);
      cursor+=6;
      break;
    case OP_XPT16://XPT16
      (()=>{
        let source = readPointer16Num(cursor+1)*8;
        let offset = readPointer16Num(cursor+2);
        let length = readPointer16Num(cursor+3);
        const bankBase = romBank * ROM_BANK_SIZE;
        for (let i = 0; i < length; i++) {
          let byte = 0;
          const src = source + i * 8;
          for (let bit = 0; bit < 8; bit++) {
            byte = (byte << 1) | (mData[src + bit] ? 1 : 0);
          }
          romImage[bankBase + ((offset + i) & 0xFFFF)] = byte;
        }
        clearTexPolyCache();
        invalidateSampleCache();
      })();
      cursor+=4;
    break;
    case OP_ROMB://ROMB
      setRomBank(readPointerNum(cursor+1));
      cursor+=2;
    break;
    case OP_GPBTN://GPBTN
      (()=>{
        let pad = readPointerNum(cursor+1);
        let button = readPointerNum(cursor+2);
        writePointerNum(cursor+3, gamepadButton(pad, button));
      })();
      cursor+=4;
    break;
    case OP_GPJOY://GPJOY
    (()=>{
      let pad = readPointerNum(cursor+1);
      let axis = readPointerNum(cursor+2);
      writePointerNum(cursor+3, gamepadAxis(pad, axis));
    })();
    cursor+=4;
    break;
    case OP_POLY://POLY
      drawPolygon(
        readPointer16Num(cursor+3),
        readPointerNum(cursor+2),
        readPointerNum(cursor+1)
      );
      cursor+=4;
    break;
    case OP_POLYAT://POLYAT
      drawPolygon(
        readPointer16Num(cursor+3),
        readPointerNum(cursor+2),
        readPointerNum(cursor+1),
        signed16(readPointer16Num(cursor+4)),
        signed16(readPointer16Num(cursor+5))
      );
      cursor+=6;
    break;
    case OP_SNDC://SNDC
      playChannel(
        readPointerNum(cursor+1),
        readPointerNum(cursor+2),
        readPointerNum(cursor+3),
        readPointerNum(cursor+4)
      );
      cursor+=5;
    break;
    case OP_WAVE://WAVE
      setChannelWave(
        readPointerNum(cursor+1),
        readPointerNum(cursor+2)
      );
      cursor+=3;
    break;
    case OP_PATCH://PATCH
      setChannelPatch(
        readPointerNum(cursor+1),
        readPointerNum(cursor+2)
      );
      cursor+=3;
    break;
    case OP_PTAB://PTAB
      setPatchTable(readPointer16Num(cursor+1));
      cursor+=2;
    break;
    case OP_SMPTAB://SMPTAB
      setSampleDirectory(
        readPointerNum(cursor+1),
        readPointer16Num(cursor+2)
      );
      cursor+=3;
    break;
    case OP_SMP://SMP
      startPcmSample(
        readPointerNum(cursor+1),
        readPointerNum(cursor+2),
        readPointerNum(cursor+3)
      );
      cursor+=4;
    break;
    case OP_SMPSTOP://SMPSTOP
      stopPcmSample(readPointerNum(cursor+1));
      cursor+=2;
    break;
    case OP_AND://AND
      writePointerNum(cursor+3, readPointerNum(cursor+1) & readPointerNum(cursor+2));
      cursor+=4;
    break;
    case OP_OR://OR
      writePointerNum(cursor+3, readPointerNum(cursor+1) | readPointerNum(cursor+2));
      cursor+=4;
    break;
    case OP_XOR://XOR
      writePointerNum(cursor+3, readPointerNum(cursor+1) ^ readPointerNum(cursor+2));
      cursor+=4;
    break;
    case OP_NOT://NOT
      writePointerNum(cursor+2, (~readPointerNum(cursor+1)) & 255);
      cursor+=3;
    break;
    case OP_DIV://DIV
      {
        const dividend = readPointerNum(cursor+1);
        const divisor = readPointerNum(cursor+2);
        writePointerNum(cursor+3, divisor === 0 ? 0 : Math.floor(dividend / divisor));
      }
      cursor+=4;
    break;
    case OP_MOD://MOD
      {
        const dividend = readPointerNum(cursor+1);
        const divisor = readPointerNum(cursor+2);
        writePointerNum(cursor+3, divisor === 0 ? 0 : dividend % divisor);
      }
      cursor+=4;
    break;
    case OP_AND16://AND16
      writePointer16Num(cursor+3, readPointer16Num(cursor+1) & readPointer16Num(cursor+2));
      cursor+=4;
    break;
    case OP_OR16://OR16
      writePointer16Num(cursor+3, readPointer16Num(cursor+1) | readPointer16Num(cursor+2));
      cursor+=4;
    break;
    case OP_XOR16://XOR16
      writePointer16Num(cursor+3, readPointer16Num(cursor+1) ^ readPointer16Num(cursor+2));
      cursor+=4;
    break;
    case OP_NOT16://NOT16
      writePointer16Num(cursor+2, (~readPointer16Num(cursor+1)) & 65535);
      cursor+=3;
    break;
    case OP_DIV16://DIV16
      {
        const dividend = readPointer16Num(cursor+1);
        const divisor = readPointer16Num(cursor+2);
        writePointer16Num(cursor+3, divisor === 0 ? 0 : Math.floor(dividend / divisor));
      }
      cursor+=4;
    break;
    case OP_MOD16://MOD16
      {
        const dividend = readPointer16Num(cursor+1);
        const divisor = readPointer16Num(cursor+2);
        writePointer16Num(cursor+3, divisor === 0 ? 0 : dividend % divisor);
      }
      cursor+=4;
    break;
    case OP_RND16://RND16
      writePointer16Num(cursor+3, randRange(readPointer16Num(cursor+1), readPointer16Num(cursor+2)));
      cursor+=4;
    break;
    case OP_SIN16://SIN16
      writePointer16Num(cursor+2, Math.round((Math.sin(readPointer16Num(cursor+1) / 32768 * Math.PI) + 1) * 32767.5 + 1e-9));
      cursor+=3;
    break;
    case OP_COS16://COS16
      writePointer16Num(cursor+2, Math.round((Math.cos(readPointer16Num(cursor+1) / 32768 * Math.PI) + 1) * 32767.5 + 1e-9));
      cursor+=3;
    break;
    case OP_TIME16://TIME16
      writePointer16Num(cursor+1, Math.floor(performance.now() - timerStartTime) & 0xFFFF);
      cursor+=2;
    break;
    case OP_FRAME16://FRAME16
      writePointer16Num(cursor+1, frameCounter);
      cursor+=2;
    break;
    case OP_OCLK://OCLK
      applyOverclock(readPointerNum(cursor+1) !== 0, false);
      cursor+=2;
    break;
    case OP_FPS16://FPS16
      applyTargetFps(readPointer16Num(cursor+1), false);
      cursor+=2;
    break;
    case OP_RAMH16://RAMH16
      programRamHeight(readPointer16Num(cursor+1));
      cursor+=2;
    break;
    case OP_FONT://FONT
      setFontMode(readPointerNum(cursor+1));
      cursor+=2;
    break;
    case OP_MESHDEF://MESHDEF
      r3dMeshDefine(
        readPointerNum(cursor+1),
        readPointer16Num(cursor+2),
        readPointer16Num(cursor+3),
        readPointer16Num(cursor+4),
        readPointer16Num(cursor+5)
      );
      cursor+=6;
    break;
    case OP_SCENE://SCENE
      r3dBeginScene(
        readPointer16Num(cursor+1),
        readPointer16Num(cursor+2),
        readPointer16Num(cursor+3),
        readPointerNum(cursor+4),
        readPointerNum(cursor+5),
        readPointerNum(cursor+6)
      );
      cursor+=7;
    break;
    case OP_MESH://MESH
      r3dDrawMesh(
        readPointerNum(cursor+1),
        readPointer16Num(cursor+2),
        readPointer16Num(cursor+3),
        readPointer16Num(cursor+4),
        readPointerNum(cursor+5),
        readPointerNum(cursor+6),
        readPointerNum(cursor+7),
        readPointer16Num(cursor+8)
      );
      cursor+=9;
    break;
    case OP_MSHOW://MSHOW
      r3dPresent();
      cursor+=1;
    break;
    case OP_RECT://RECT
      {
        const x0 = readPointerNum(cursor+1);
        const y0 = readPointerNum(cursor+2);
        const x1 = readPointerNum(cursor+3);
        const y1 = readPointerNum(cursor+4);
        const xMin = x0 <= x1 ? x0 : x1;
        const xMax = x0 <= x1 ? x1 : x0;
        const yMin = y0 <= y1 ? y0 : y1;
        const yMax = y0 <= y1 ? y1 : y0;
        sCtx.fillStyle = screenColor;
        sCtx.fillRect(xMin*scale, yMin*scale, (xMax-xMin+1)*scale, (yMax-yMin+1)*scale);
      }
      cursor+=5;
    break;
    case OP_TXCOL://TXCOL
      {
        const x = readPointerNum(cursor+1);
        let y0 = readPointerNum(cursor+2);
        let y1 = readPointerNum(cursor+3);
        const w = readPointerNum(cursor+4);
        let u = readPointerNum(cursor+5);
        const texAddr = readPointer16Num(cursor+6);
        let shade = readPointerNum(cursor+7);
        if(w > 0) {
          if(y0 > y1) {
            const swap = y0;
            y0 = y1;
            y1 = swap;
          }
          if(u > 15) u = 15;
          if(shade > 7) shade = 7;
          const texCanvas = getTxColCanvas(texAddr, shade);
          sCtx.imageSmoothingEnabled = false;
          sCtx.drawImage(texCanvas, u, 0, 1, 16, x*scale, y0*scale, w*scale, (y1-y0+1)*scale);
        }
      }
      cursor+=8;
    break;
    case OP_TEXPOLY://TEXPOLY
      drawTexPoly(
        readPointerNum(cursor+1),
        readPointer16Num(cursor+2),
        readPointer16Num(cursor+3),
        readPointerNum(cursor+4)
      );
      cursor+=5;
    break;
    case OP_TEXMESHDEF://TEXMESHDEF
      r3dTexMeshDefine(
        readPointerNum(cursor+1),
        readPointer16Num(cursor+2),
        readPointer16Num(cursor+3),
        readPointer16Num(cursor+4),
        readPointer16Num(cursor+5),
        readPointer16Num(cursor+6),
        readPointerNum(cursor+7),
        readPointer16Num(cursor+8)
      );
      cursor+=9;
    break;
    case OP_BILLB://BILLB
      r3dDrawMesh(
        readPointerNum(cursor+1),
        readPointer16Num(cursor+2),
        readPointer16Num(cursor+3),
        readPointer16Num(cursor+4),
        r3dScene.yaw,
        0,
        0,
        readPointer16Num(cursor+5),
        true
      );
      cursor+=6;
    break;
    case OP_FOG://FOG
      r3dSetFog(
        readPointerNum(cursor+1),
        readPointerNum(cursor+2),
        readPointerNum(cursor+3),
        readPointer16Num(cursor+4),
        readPointer16Num(cursor+5)
      );
      cursor+=6;
    break;
    case OP_COLDEF://COLDEF
      collisionDefine(
        readPointerNum(cursor+1),
        readPointer16Num(cursor+2),
        readPointer16Num(cursor+3),
        readPointer16Num(cursor+4),
        readPointer16Num(cursor+5)
      );
      cursor+=6;
    break;
    case OP_COLFLOOR://COLFLOOR
      {
        const slot = readPointerNum(cursor+1);
        const x = readPointer16Num(cursor+2);
        const y = readPointer16Num(cursor+3);
        const z = readPointer16Num(cursor+4);
        const r = collisionQuery("findFloor", slot, x, y, z);
        writePointer16Num(cursor+5, r.heightRaw & 0xffff);
        writePointer16Num(cursor+6, r.typeFlags & 0xffff);
        writePointer16Num(cursor+7, r.nxRaw & 0xffff);
        writePointer16Num(cursor+8, r.nyRaw & 0xffff);
        writePointer16Num(cursor+9, r.nzRaw & 0xffff);
      }
      cursor+=10;
    break;
    case OP_COLCEIL://COLCEIL
      {
        const slot = readPointerNum(cursor+1);
        const x = readPointer16Num(cursor+2);
        const y = readPointer16Num(cursor+3);
        const z = readPointer16Num(cursor+4);
        const r = collisionQuery("findCeil", slot, x, y, z);
        writePointer16Num(cursor+5, r.heightRaw & 0xffff);
        writePointer16Num(cursor+6, r.typeFlags & 0xffff);
        writePointer16Num(cursor+7, r.nxRaw & 0xffff);
        writePointer16Num(cursor+8, r.nyRaw & 0xffff);
        writePointer16Num(cursor+9, r.nzRaw & 0xffff);
      }
      cursor+=10;
    break;
    case OP_COLWALL://COLWALL
      {
        const slot = readPointerNum(cursor+1);
        const x = readPointer16Num(cursor+2);
        const y = readPointer16Num(cursor+3);
        const z = readPointer16Num(cursor+4);
        const offsetY = readPointer16Num(cursor+5);
        const radius = readPointer16Num(cursor+6);
        const ds = collisionDataset(slot);
        const api = collisionApi();
        let r;
        if(api && typeof api.findWall === "function") {
          r = api.findWall(ds, x, y, z, offsetY, radius);
        } else {
          r = { xRaw: signed16(x), zRaw: signed16(z), hitCount: 0, typeFlags: 0xffff };
        }
        writePointer16Num(cursor+7, r.xRaw & 0xffff);
        writePointer16Num(cursor+8, r.zRaw & 0xffff);
        writePointer16Num(cursor+9, r.hitCount & 0xffff);
        writePointer16Num(cursor+10, r.typeFlags & 0xffff);
      }
      cursor+=11;
    break;
    case OP_HALT: {
      // Debug breakpoint: leave the cursor on the next instruction so Step or
      // Resume continues from here. Unlike EXT, execution stays resumable.
      const haltPc = cursor;
      cursor+=1;
      toSync = false;
      clearTimeout(exeTimeout);
      stopBtnElt.innerText = "Resume";
      if(cursorElt) cursorElt.textContent = cursor;
      if(commandElt) commandElt.textContent = CMDs[readByteNum(cursor)] ?? "EXT";
      setRunState("paused");
      debugHaltHit = true;
      notifyDebugPause("halt", haltPc);
      return;
    }
  }
  if(!overclocked || debugOneShot) break;
  loops++;
  if((loops & (EXEC_SLICE_TIME_CHECK_INTERVAL - 1)) === 0 && performance.now() - time >= sliceBudgetMs) break;
  }
  if(!debugOneShot) nextExecute(0);
}

function pauseAtDebug(reason, pc, line) {
  clearTimeout(exeTimeout);
  toSync = false;
  debugHooks.stepping = false;
  debugOneShot = false;
  stopBtnElt.innerText = "Resume";
  if(cursorElt) cursorElt.textContent = cursor;
  if(commandElt) commandElt.textContent = CMDs[readByteNum(cursor)] ?? "EXT";
  setRunState("paused");
  if(reason === "breakpoint") debugHooks.ignoreBreakpointPc = cursor;
  notifyDebugPause(reason, pc, line);
}

function debugPauseNow() {
  if(!debugHooks.active) return;
  clearTimeout(exeTimeout);
  toSync = false;
  if(executionHalted) return;
  debugHooks.stepping = false;
  debugOneShot = false;
  debugHooks.ignoreBreakpointPc = -1;
  stopBtnElt.innerText = "Resume";
  if(cursorElt) cursorElt.textContent = cursor;
  if(commandElt) commandElt.textContent = CMDs[readByteNum(cursor)] ?? "EXT";
  setRunState("paused");
  notifyDebugPause("pause", cursor);
}

function debugContinue() {
  if(!debugHooks.active) return false;
  if(runState === "running") {
    debugPauseNow();
    return true;
  }
  if(executionHalted) return false;
  clearTimeout(exeTimeout);
  toSync = false;
  debugHooks.stepping = false;
  debugOneShot = false;
  stopBtnElt.innerText = "Stop";
  setRunState("running");
  nextExecute(0);
  return true;
}

function debugResetToEntry(binaryText) {
  if(!debugHooks.active) return;
  emulate(binaryText);
  debugHooks.stepping = true;
  debugHooks.ignoreBreakpointPc = -1;
  let guard = 0;
  while(!executionHalted && guard < 100000) {
    const line = debugSourceLineAt(cursor);
    if(line > 0) break;
    const before = cursor;
    debugOneShot = true;
    execute();
    clearTimeout(exeTimeout);
    toSync = false;
    debugOneShot = false;
    guard++;
    if(debugHaltHit || executionHalted) break;
    if(cursor === before) break;
  }
  debugHooks.stepping = false;
  debugOneShot = false;
  clearTimeout(exeTimeout);
  toSync = false;
  stopBtnElt.innerText = "Resume";
  if(cursorElt) cursorElt.textContent = cursor;
  if(commandElt) commandElt.textContent = CMDs[readByteNum(cursor)] ?? "EXT";
  if(executionHalted) {
    if(runState !== "halted") setRunState("halted");
    notifyDebugPause("exit", cursor);
  } else if(!debugHaltHit) {
    setRunState("paused");
    debugHooks.ignoreBreakpointPc = -1;
    notifyDebugPause("entry", cursor);
  }
}

function debugStepSourceLine() {
  if(!debugHooks.active) return false;
  if(executionHalted) return false;
  clearTimeout(exeTimeout);
  toSync = false;
  debugHooks.stepping = true;
  debugHooks.ignoreBreakpointPc = -1;
  const startLine = debugSourceLineAt(cursor);
  let guard = 0;
  while(!executionHalted && guard < 1000000) {
    const line = debugSourceLineAt(cursor);
    if(startLine > 0) {
      if(line > 0 && line !== startLine) break;
    } else if(line > 0) {
      break;
    }
    const before = cursor;
    debugOneShot = true;
    execute();
    clearTimeout(exeTimeout);
    toSync = false;
    debugOneShot = false;
    guard++;
    if(debugHaltHit || executionHalted) break;
    if(cursor === before) break;
  }
  debugHooks.stepping = false;
  debugOneShot = false;
  clearTimeout(exeTimeout);
  toSync = false;
  if(debugHaltHit) {
    debugHooks.ignoreBreakpointPc = -1;
    return true;
  }
  if(executionHalted) {
    if(runState !== "halted") setRunState("halted");
    return false;
  }
  stopBtnElt.innerText = "Resume";
  if(cursorElt) cursorElt.textContent = cursor;
  if(commandElt) commandElt.textContent = CMDs[readByteNum(cursor)] ?? "EXT";
  setRunState("paused");
  debugHooks.ignoreBreakpointPc = cursor;
  notifyDebugPause("step", cursor);
  return true;
}

window.BssVmDebug = {
  setActive(active) {
    debugHooks.active = !!active;
    if(!debugHooks.active) {
      debugHooks.stepping = false;
      debugOneShot = false;
      debugHooks.ignoreBreakpointPc = -1;
    }
  },
  isActive() {
    return debugHooks.active;
  },
  setSourceLineResolver(fn) {
    debugHooks.getSourceLine = typeof fn === "function" ? fn : null;
  },
  setBreakpoints(lines) {
    debugHooks.breakpointLines = new Set(lines || []);
  },
  setCallbacks(callbacks) {
    if(!callbacks) return;
    if("onPause" in callbacks) debugHooks.onPause = callbacks.onPause;
    if("onStateChange" in callbacks) debugHooks.onStateChange = callbacks.onStateChange;
    if("onReset" in callbacks) debugHooks.onReset = callbacks.onReset;
  },
  getSourceLineAt(pc) {
    return debugSourceLineAt(pc);
  },
  getCursor() {
    return cursor;
  },
  getRunState() {
    return runState;
  },
  getRegister(index) {
    return readByteNum(index, false);
  },
  getMemoryByte(address) {
    return readByteNum(address, true);
  },
  getRamByteCount() {
    return (width * height) >> 3;
  },
  getStats() {
    return {
      instructions: debugStats.instructions,
      lineCounts: Object.assign({}, debugStats.lineCounts),
    };
  },
  resetStats() {
    resetDebugStats();
  },
  resetToEntry(binaryText) {
    debugResetToEntry(binaryText);
  },
  continueExecution() {
    return debugContinue();
  },
  pauseNow() {
    debugPauseNow();
  },
  stepSourceLine() {
    return debugStepSourceLine();
  },
};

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
    invalidateTxColCache(cpos);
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

// Numeric fast paths for the bit-array backing store. They produce the same
// bytes as readByte/writeByte/readPointer*/writePointer* (the string helpers
// above remain as the exact fallback for negative/out-of-range edge cases).
function readByteNum(cpos, inMemory=true) {
  const data = inMemory ? mData : rData;
  const base = cpos * 8;
  if(cpos >= 0 && base + 8 <= data.length) {
    return (data[base] << 7) | (data[base+1] << 6) | (data[base+2] << 5) | (data[base+3] << 4) |
           (data[base+4] << 3) | (data[base+5] << 2) | (data[base+6] << 1) | data[base+7];
  }
  return bin2dec(readByte(cpos, inMemory));
}

function writeByteNum(cpos, value, inMemory=true) {
  const data = inMemory ? mData : rData;
  const base = cpos * 8;
  if(value >= 0 && value <= 255 && cpos >= 0 && base + 8 <= data.length) {
    if(inMemory) {
      textureVersion++;
      invalidateTxColCache(cpos);
      markMemoryDirty();
    }
    data[base]   = (value >> 7) & 1;
    data[base+1] = (value >> 6) & 1;
    data[base+2] = (value >> 5) & 1;
    data[base+3] = (value >> 4) & 1;
    data[base+4] = (value >> 3) & 1;
    data[base+5] = (value >> 2) & 1;
    data[base+6] = (value >> 1) & 1;
    data[base+7] = value & 1;
    return;
  }
  writeByte(cpos, dec2bin(value), inMemory);
}

function readWordNum(cpos) {
  return (readByteNum(cpos) << 8) | readByteNum(cpos + 1);
}

function readPointerNum(cpos, inMemory=false) {
  return readByteNum(readByteNum(cpos, true), inMemory);
}

function readPointer16Num(cpos, inMemory=false) {
  const addr = readByteNum(cpos, true);
  return (readByteNum(addr - 1, inMemory) << 8) | readByteNum(addr, inMemory);
}

function writePointerNum(cpos, value, inMemory=false) {
  writeByteNum(readByteNum(cpos, true), value, inMemory);
}

function writePointer16Num(cpos, value, inMemory=false) {
  if(!(value >= 0 && value <= 65535)) {
    writePointer16(cpos, dec2bin(value), inMemory);
    return;
  }
  const addr = readByteNum(cpos, true);
  writeByteNum(addr - 1, (value >> 8) & 255, inMemory);
  writeByteNum(addr, value & 255, inMemory);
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
// PATCH assigns a shared preset (ADSR, volume, pulse width and optional
// waveform override) to a channel for its future notes. Preset 0 is the
// built-in default, which exactly matches the pre-PATCH sound behavior.
// SNDC plays on an explicit channel using its assigned waveform/patch and
// fades out whatever was already playing there.
// SND is the legacy form: it uses channel `wave` and assigns that channel's
// waveform to `wave`, which preserves one-voice-per-wave behaviour.
function cloneDefaultPatch() {
  return { ...SOUND_DEFAULT_PATCH };
}

function readPatchTableByte(address) {
  if(!(address >= 0 && address * 8 + 8 <= mData.length)) return 0;
  return readByteNum(address);
}

function setPatchTable(address) {
  if(!(address >= 0 && address <= 65535)) return false;
  soundPatchTableBase = address;
  return true;
}

function setSampleDirectory(bank, offset) {
  if(!(bank >= 0 && bank <= 255 && offset >= 0 && offset <= 65535)) {
    sampleDirectoryBank = -1;
    sampleDirectoryOffset = 0;
    return false;
  }
  sampleDirectoryBank = bank;
  sampleDirectoryOffset = offset;
  return true;
}

function isValidPcmVoice(voice) {
  return Number.isInteger(voice) && voice >= 0 && voice < SAMPLE_VOICES;
}

function invalidateSampleCache() {
  romAudioVersion++;
  sampleBufferCache.clear();
  sampleBufferCacheBytes = 0;
}

function sampleBufferKey(entry) {
  return [
    romAudioVersion,
    entry.dataAddr,
    entry.encodedBytes,
    entry.frameCount,
    entry.sampleRate,
    entry.codec,
    entry.flags
  ].join(":");
}

function cacheDecodedSample(key, buffer) {
  // Mono Float32 PCM is four bytes per decoded frame.
  const bytes = buffer.length * 4;
  if(bytes > SAMPLE_CACHE_MAX_BYTES) return;
  const previous = sampleBufferCache.get(key);
  if(previous) {
    sampleBufferCache.delete(key);
    sampleBufferCacheBytes -= previous.bytes;
  }
  sampleBufferCache.set(key, { buffer, bytes });
  sampleBufferCacheBytes += bytes;
  while(sampleBufferCacheBytes > SAMPLE_CACHE_MAX_BYTES && sampleBufferCache.size > 0) {
    const oldestKey = sampleBufferCache.keys().next().value;
    const oldest = sampleBufferCache.get(oldestKey);
    sampleBufferCache.delete(oldestKey);
    sampleBufferCacheBytes -= oldest ? oldest.bytes : 0;
  }
}

function getDecodedSampleBuffer(entry) {
  const sampleCore = globalThis.BssSampleCore;
  if(!sampleCore) return null;
  const key = sampleBufferKey(entry);
  const cached = sampleBufferCache.get(key);
  if(cached) return cached.buffer;
  try {
    const payload = romImage.subarray(entry.dataAddr, entry.dataAddr + entry.encodedBytes);
    const samples = sampleCore.decodeImaAdpcm(payload, entry.frameCount);
    ensureAudioContext();
    if(aCtx == null) return null;
    const buffer = aCtx.createBuffer(1, entry.frameCount, entry.sampleRate);
    if(typeof buffer.copyToChannel === "function") buffer.copyToChannel(samples, 0);
    else buffer.getChannelData(0).set(samples);
    cacheDecodedSample(key, buffer);
    return buffer;
  } catch (error) {
    return null;
  }
}

function fadeOutSampleVoice(voice, fade = SAMPLE_FADE_SECONDS) {
  if(voice === null || voice.released || voice.ended) return;
  voice.released = true;
  const now = aCtx ? aCtx.currentTime : 0;
  const gain = voice.gain.gain;
  try {
    if(typeof gain.cancelAndHoldAtTime === "function") gain.cancelAndHoldAtTime(now);
    else {
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(voice.volume, now);
    }
    gain.linearRampToValueAtTime(0, now + fade);
  } catch (error) {}
  try {
    const stopTime = Math.max(now + fade + 0.002, voice.startAt + 0.002);
    voice.source.stop(stopTime);
  } catch (error) {}
}

function cleanupSampleVoice(voice) {
  if(voice === null || voice.ended) return;
  voice.ended = true;
  if(sampleVoices[voice.voice] === voice) sampleVoices[voice.voice] = null;
  try { voice.source.disconnect(); } catch (error) {}
  try { voice.gain.disconnect(); } catch (error) {}
}

function startPcmSample(voice, sampleId, volume) {
  if(!isValidPcmVoice(voice)) return false;
  if(!(sampleId >= 0 && sampleId <= 255)) return false;
  if(!(volume >= 0 && volume <= 255)) return false;
  if(sampleDirectoryBank < 0) return false;
  const sampleCore = globalThis.BssSampleCore;
  if(!sampleCore) return false;
  let directoryResult;
  try {
    directoryResult = sampleCore.readSampleEntry(
      romImage,
      sampleDirectoryBank,
      sampleDirectoryOffset,
      sampleId
    );
  } catch (error) {
    return false;
  }
  if(!directoryResult || !directoryResult.ok) return false;
  const entry = directoryResult.entry;
  if(!entry || !(entry.frameCount > 0)) return false;
  const buffer = getDecodedSampleBuffer(entry);
  if(buffer === null) return false;
  try {
    ensureSoundMaster();
  } catch (error) {
    return false;
  }
  const now = aCtx.currentTime;
  const oldVoice = sampleVoices[voice];
  let startAt = now;
  if(oldVoice !== null) {
    fadeOutSampleVoice(oldVoice);
    sampleVoices[voice] = null;
    startAt = now + SAMPLE_FADE_SECONDS;
  }
  let source = null;
  let gainNode = null;
  let voiceRecord = null;
  try {
    const uiVolume = +document.getElementById("volume").value;
    const peakVolume = uiVolume * (volume / 255);
    source = aCtx.createBufferSource();
    source.buffer = buffer;
    gainNode = aCtx.createGain();
    gainNode.gain.setValueAtTime(peakVolume, startAt);
    source.connect(gainNode);
    gainNode.connect(soundMasterBus);
    if(entry.loop) {
      source.loop = true;
      source.loopStart = 0;
      source.loopEnd = buffer.duration;
    }
    voiceRecord = {
      voice,
      source,
      gain: gainNode,
      buffer,
      volume: peakVolume,
      startAt,
      released: false,
      ended: false
    };
    sampleVoices[voice] = voiceRecord;
    source.onended = () => cleanupSampleVoice(voiceRecord);
    source.start(startAt);
    return true;
  } catch (error) {
    if(voiceRecord !== null) cleanupSampleVoice(voiceRecord);
    else {
      if(source !== null) { try { source.disconnect(); } catch (e) {} }
      if(gainNode !== null) { try { gainNode.disconnect(); } catch (e) {} }
    }
    return false;
  }
}

function stopPcmSample(voice) {
  if(!isValidPcmVoice(voice)) return false;
  const active = sampleVoices[voice];
  if(active === null) return false;
  fadeOutSampleVoice(active);
  sampleVoices[voice] = null;
  return true;
}

function stopAllPcmVoices(fade = SAMPLE_FADE_SECONDS) {
  let stopped = false;
  for(let i = 0; i < SAMPLE_VOICES; i++) {
    const active = sampleVoices[i];
    if(active !== null) {
      fadeOutSampleVoice(active, fade);
      sampleVoices[i] = null;
      stopped = true;
    }
  }
  return stopped;
}

function readPatchRecord(preset) {
  if(!(preset >= 1) || soundPatchTableBase < 0) return null;
  const base = soundPatchTableBase;
  const count = readPatchTableByte(base);
  if(preset > count) return null;
  const address = base + 1 + (preset - 1) * 7;
  const wave = readPatchTableByte(address);
  return {
    wave: wave <= SOUND_WAVES.length - 1 ? wave : 255,
    attack: readPatchTableByte(address + 1),
    decay: readPatchTableByte(address + 2),
    sustain: readPatchTableByte(address + 3),
    release: readPatchTableByte(address + 4),
    volume: readPatchTableByte(address + 5),
    pulseWidth: readPatchTableByte(address + 6)
  };
}

function setChannelPatch(channel, preset) {
  if(!(channel >= 0 && channel < SOUND_CHANNELS)) return false;
  if(preset === 0) {
    soundChannelPatches[channel] = cloneDefaultPatch();
    return true;
  }
  const record = readPatchRecord(preset);
  if(record === null) return false;
  soundChannelPatches[channel] = record;
  return true;
}

function isDefaultPatch(patch) {
  return patch.attack === 0 && patch.decay === 0 && patch.sustain === 255 &&
    patch.release === 0 && patch.volume === 255 && patch.pulseWidth === 128;
}

function getPulseWave(width) {
  const clamped = Math.max(1, Math.min(254, Math.round(width)));
  const cache = aCtx.__bssPulseWaveCache || (aCtx.__bssPulseWaveCache = new Map());
  if(cache.has(clamped)) return cache.get(clamped);
  const duty = clamped / 255;
  const harmonics = 32;
  const real = new Float32Array(harmonics + 1);
  const imag = new Float32Array(harmonics + 1);
  for(let k = 1; k <= harmonics; k++) {
    const a = Math.PI * k * duty;
    real[k] = (2 / (Math.PI * k)) * Math.sin(2 * a);
    imag[k] = (2 / (Math.PI * k)) * (1 - Math.cos(2 * a));
  }
  const wave = aCtx.createPeriodicWave(real, imag, { disableNormalization: false });
  cache.set(clamped, wave);
  return wave;
}

function schedulePatchEnvelope(param, start, noteEnd, patch, uiVolume) {
  const peak = uiVolume * (patch.volume / 255);
  const sustain = peak * (patch.sustain / 255);
  const A = Math.max(0, patch.attack * 0.01);
  const D = Math.max(0, patch.decay * 0.01);
  const R = Math.max(0, patch.release * 0.01);
  const tA = start + A;
  const tD = tA + D;
  const attackTarget = D > 0 ? peak : sustain;
  function coreEnv(t) {
    if(t <= start) return A > 0 ? 0 : (A === 0 && D > 0 ? peak : sustain);
    if(A > 0 && t < tA) return attackTarget * ((t - start) / A);
    if(D > 0 && t < tD) {
      const decayStart = Math.max(tA, start);
      const p0 = A > 0 ? peak : peak;
      return p0 + (sustain - p0) * ((t - decayStart) / D);
    }
    return sustain;
  }
  const fadeStart = Math.max(start, noteEnd - 0.005);
  function envelopeAt(t) {
    if(t <= start) return A > 0 ? 0 : (A === 0 && D > 0 ? peak : sustain);
    if(t < noteEnd) return Math.max(0, coreEnv(t));
    if(R > 0) {
      if(t >= noteEnd + R) return 0;
      return Math.max(0, coreEnv(noteEnd) * (1 - (t - noteEnd) / R));
    }
    if(t >= noteEnd) return 0;
    if(t <= fadeStart) return Math.max(0, coreEnv(t));
    const fadeEndVal = coreEnv(noteEnd);
    return Math.max(0, fadeEndVal * (1 - (t - fadeStart) / Math.max(0.000001, noteEnd - fadeStart)));
  }
  const candidates = [start, noteEnd];
  if(A > 0) candidates.push(tA);
  if(D > 0) candidates.push(tD);
  if(R > 0) candidates.push(noteEnd + R);
  else candidates.push(fadeStart);
  const times = candidates
    .filter(t => t >= start)
    .sort((a, b) => a - b)
    .filter((t, i, arr) => i === 0 || t - arr[i - 1] > 0.0000005);
  if(times[times.length - 1] < noteEnd + R) times.push(noteEnd + R);
  param.setValueAtTime(envelopeAt(times[0]), times[0]);
  for(let i = 1; i < times.length; i++) {
    param.linearRampToValueAtTime(envelopeAt(times[i]), times[i]);
  }
}

function setChannelWave(channel, wave) {
  if(channel >= SOUND_CHANNELS || wave >= SOUND_WAVES.length) return false;
  soundChannelWaves[channel] = wave;
  return true;
}

function playChannel(channel, note, octave, duration) {
  if(channel >= SOUND_CHANNELS || duration <= 0) return false;
  const patch = soundChannelPatches[channel] || SOUND_DEFAULT_PATCH;
  const wave = patch.wave <= SOUND_WAVES.length - 1 ? patch.wave : soundChannelWaves[channel];
  return startChannelSound(channel, wave, note, octave, duration, patch);
}

function playSound(wave, note, octave, duration) {
  if(wave >= SOUND_WAVES.length || duration <= 0) return false;
  soundChannelWaves[wave] = wave;
  return startChannelSound(wave, wave, note, octave, duration, soundChannelPatches[wave] || SOUND_DEFAULT_PATCH);
}

function startChannelSound(channel, wave, note, octave, duration, patch) {
  ensureAudioContext();
  if(soundVoices[channel] !== null) fadeOutSoundVoice(soundVoices[channel]);
  return startSoundVoice(channel, wave, note, octave, duration, patch || SOUND_DEFAULT_PATCH);
}

function startSoundVoice(channel, wave, note, octave, duration, patch) {
  patch = patch || SOUND_DEFAULT_PATCH;
  const now = aCtx.currentTime;
  const endTime = now + duration / 100;
  const uiVolume = +document.getElementById("volume").value;
  const defaultPatch = isDefaultPatch(patch);
  const peakVolume = defaultPatch ? uiVolume : uiVolume * (patch.volume / 255);
  const releaseSeconds = patch.release * 0.01;
  const stopTime = defaultPatch ? endTime + 0.001 : (patch.release > 0 ? endTime + releaseSeconds : endTime) + 0.001;
  ensureSoundMaster();
  const gainNode = aCtx.createGain();
  gainNode.connect(soundMasterBus);
  if(defaultPatch) {
    gainNode.gain.setValueAtTime(uiVolume, now);
    gainNode.gain.setValueAtTime(uiVolume, Math.max(now, endTime - 0.005));
    gainNode.gain.linearRampToValueAtTime(0, endTime);
  } else {
    schedulePatchEnvelope(gainNode.gain, now, endTime, patch, uiVolume);
  }

  const frequency = 440 * Math.pow(2, (octave - 4) + (note - 9) / 12);
  let source, filter = null;
  if(wave === 3) {
    const bufferSize = Math.max(1, Math.round(aCtx.sampleRate * (stopTime - now)));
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
    if(wave === 0 && patch.pulseWidth !== 128) {
      source.setPeriodicWave(getPulseWave(patch.pulseWidth));
    } else {
      source.type = SOUND_WAVES[wave];
    }
    source.frequency.value = frequency;
    source.connect(gainNode);
  }

  const voice = {
    channel, source, gain: gainNode, filter, wave, note, octave, volume: peakVolume,
    released: false, ended: false
  };
  soundVoices[channel] = voice;
  source.onended = () => cleanupSoundVoice(voice);
  source.start(now);
  source.stop(stopTime);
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
    soundChannelPatches[i] = cloneDefaultPatch();
  }
  soundPatchTableBase = -1;
  stopAllPcmVoices();
  sampleDirectoryBank = -1;
  sampleDirectoryOffset = 0;
}

function nextExecute(time) {
  clearTimeout(exeTimeout);
  lastDlyDeadline = 0;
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
// Repeating DLY calls also chain from the previous deadline when the program
// wakes close to it, so per-row timer overshoot and instruction work do not
// accumulate into a slow tempo over a long song or game loop.
let exeDeadline = 0;
let lastDlyDeadline = 0;
function nextExecutePrecise(time) {
  clearTimeout(exeTimeout);
  if(time <= 0) {
    lastDlyDeadline = 0;
    exeTimeout = setTimeout(execute, 0);
    return;
  }
  const now = performance.now();
  let deadline = now + time;
  if(lastDlyDeadline > 0) {
    const sinceLast = now - lastDlyDeadline;
    const tolerance = Math.min(time * 0.5, 10);
    if(sinceLast < tolerance) {
      const chained = lastDlyDeadline + time;
      if(chained > now) deadline = chained;
    }
  }
  lastDlyDeadline = deadline;
  exeDeadline = deadline;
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

// Diagonal LFT fast path: Bresenham pixels are merged into horizontal or
// vertical runs, accumulated into one path and filled once per line instead
// of issuing one fillRect per pixel.
function drawLinePath(x0, y0, x1, y1) {
  var dx = Math.abs(x1-x0), sx = x0<x1 ? 1 : -1;
  var dy = -Math.abs(y1-y0), sy = y0<y1 ? 1 : -1;
  var err = dx+dy, e2;
  const s = scale;
  sCtx.fillStyle = screenColor;
  sCtx.beginPath();
  let runX = x0, runY = y0, runLen = 1, runDir = 0;
  for (;;) {
    if (x0 == x1 && y0 == y1) break;
    e2 = 2*err;
    let nx = x0, ny = y0;
    if (e2 >= dy) { err += dy; nx += sx; }
    if (e2 <= dx) { err += dx; ny += sy; }
    if (ny === y0) {
      if (runDir === 1) {
        runLen++;
      } else {
        if (runDir === 0) {
          sCtx.rect(runX*s, runY*s, s, s);
        } else {
          const yTop = sy > 0 ? runY : runY - (runLen - 1);
          sCtx.rect(runX*s, yTop*s, s, runLen*s);
        }
        runX = x0; runY = y0; runLen = 2; runDir = 1;
      }
    } else if (nx === x0) {
      if (runDir === 2) {
        runLen++;
      } else {
        if (runDir === 0) {
          sCtx.rect(runX*s, runY*s, s, s);
        } else {
          const xLeft = sx > 0 ? runX : runX - (runLen - 1);
          sCtx.rect(xLeft*s, runY*s, runLen*s, s);
        }
        runX = x0; runY = y0; runLen = 2; runDir = 2;
      }
    } else {
      if (runDir === 0) {
        sCtx.rect(runX*s, runY*s, s, s);
      } else if (runDir === 1) {
        const xLeft = sx > 0 ? runX : runX - (runLen - 1);
        sCtx.rect(xLeft*s, runY*s, runLen*s, s);
      } else {
        const yTop = sy > 0 ? runY : runY - (runLen - 1);
        sCtx.rect(runX*s, yTop*s, s, runLen*s);
      }
      runX = nx; runY = ny; runLen = 1; runDir = 0;
    }
    x0 = nx; y0 = ny;
  }
  if (runDir === 0) {
    sCtx.rect(runX*s, runY*s, s, s);
  } else if (runDir === 1) {
    const xLeft = sx > 0 ? runX : runX - (runLen - 1);
    sCtx.rect(xLeft*s, runY*s, runLen*s, s);
  } else {
    const yTop = sy > 0 ? runY : runY - (runLen - 1);
    sCtx.rect(runX*s, yTop*s, s, runLen*s);
  }
  sCtx.fill();
}

// Scratch buffers reused across polygon draws (no callbacks or reentrancy).
const polyXs = [];
const polyYs = [];
const polyEdgeX = [];
const polyEdgeY = [];
const polyEdgeDx = [];
const polyEdgeDy = [];
const polyEdgeStart = [];
const polyEdgeEnd = [];
const polyHits = [];

// POLY / POLYAT helper: draws a polygon whose local vertices are stored in
// RAM as consecutive (x, y) byte pairs starting at byte address `base`.
// originX/originY are signed screen-space offsets added to every vertex.
// mode 0 = filled, 1 = outline, 2 = filled then outlined.
function drawPolygon(base, count, mode, originX = 0, originY = 0) {
  if(count < 3) return;
  const xs = polyXs;
  const ys = polyYs;
  for(let i = 0; i < count; i++) {
    xs[i] = originX + readByteNum(base + i*2);
    ys[i] = originY + readByteNum(base + i*2 + 1);
  }
  if(mode === 0 || mode === 2) {
    const edgeX = polyEdgeX;
    const edgeY = polyEdgeY;
    const edgeDx = polyEdgeDx;
    const edgeDy = polyEdgeDy;
    const edgeStart = polyEdgeStart;
    const edgeEnd = polyEdgeEnd;
    let edgeCount = 0;
    for(let i = 0; i < count; i++) {
      const j = i + 1 === count ? 0 : i + 1;
      const y0 = ys[i], y1 = ys[j];
      if(y0 === y1) continue;
      const lo = y0 < y1 ? y0 : y1;
      const hi = y0 < y1 ? y1 : y0;
      const start = lo < 0 ? 0 : lo;
      const end = hi - 1 > 255 ? 255 : hi - 1;
      if(start > end) continue;
      const x0 = xs[i];
      edgeX[edgeCount] = x0;
      edgeY[edgeCount] = y0;
      edgeDx[edgeCount] = xs[j] - x0;
      edgeDy[edgeCount] = y1 - y0;
      edgeStart[edgeCount] = start;
      edgeEnd[edgeCount] = end;
      edgeCount++;
    }
    if(edgeCount > 0) {
      let firstY = 255;
      let lastY = 0;
      for(let e = 0; e < edgeCount; e++) {
        if(edgeStart[e] < firstY) firstY = edgeStart[e];
        if(edgeEnd[e] > lastY) lastY = edgeEnd[e];
      }
      const hits = polyHits;
      sCtx.fillStyle = screenColor;
      sCtx.beginPath();
      let drew = false;
      for(let y = firstY; y <= lastY; y++) {
        const yc = y + 0.5;
        let hitCount = 0;
        for(let e = 0; e < edgeCount; e++) {
          if(y < edgeStart[e] || y > edgeEnd[e]) continue;
          hits[hitCount++] = edgeX[e] + (yc - edgeY[e]) * edgeDx[e] / edgeDy[e];
        }
        if(hitCount < 2) continue;
        for(let i = 1; i < hitCount; i++) {
          const v = hits[i];
          let j = i - 1;
          while(j >= 0 && hits[j] > v) {
            hits[j + 1] = hits[j];
            j--;
          }
          hits[j + 1] = v;
        }
        for(let k = 0; k + 1 < hitCount; k += 2) {
          let x0 = Math.ceil(hits[k] - 0.5);
          let x1 = Math.floor(hits[k + 1] - 0.5);
          if(x1 < 0 || x0 > 255) continue;
          if(x0 < 0) x0 = 0;
          if(x1 > 255) x1 = 255;
          if(x1 >= x0) {
            sCtx.rect(x0*scale, y*scale, (x1 - x0 + 1)*scale, scale);
            drew = true;
          }
        }
      }
      if(drew) sCtx.fill();
    }
  }
  if(mode === 1 || mode === 2) {
    sCtx.beginPath();
    let drew = false;
    for(let i = 0; i < count; i++) {
      const j = i + 1 === count ? 0 : i + 1;
      if(appendPolygonEdge(xs[i], ys[i], xs[j], ys[j])) drew = true;
    }
    if(drew) {
      sCtx.fillStyle = screenColor;
      sCtx.fill();
    }
  }
}

// Add a clipped pixel-space rectangle to the current path. Returns true when
// at least one pixel was inside the 256x256 screen.
function appendClippedRun(px0, py0, px1, py1) {
  if(px1 < 0 || px0 > 255 || py1 < 0 || py0 > 255) return false;
  if(px0 < 0) px0 = 0;
  if(px1 > 255) px1 = 255;
  if(py0 < 0) py0 = 0;
  if(py1 > 255) py1 = 255;
  sCtx.rect(px0*scale, py0*scale, (px1 - px0 + 1)*scale, (py1 - py0 + 1)*scale);
  return true;
}

// Bresenham edge for polygon outlines. Pixels are merged into horizontal or
// vertical runs, clipped to the 256x256 screen, and appended to the current
// path. Polygon local coordinates are bytes, so every edge takes at most 255
// steps even when the origin is far off-screen.
function appendPolygonEdge(x0, y0, x1, y1) {
  var dx = Math.abs(x1-x0), sx = x0<x1 ? 1 : -1;
  var dy = -Math.abs(y1-y0), sy = y0<y1 ? 1 : -1;
  var err = dx+dy, e2;
  let runX = x0, runY = y0, runLen = 1, runDir = 0;
  let drew = false;

  for (;;) {
    if (x0 == x1 && y0 == y1) break;
    e2 = 2*err;
    let nx = x0, ny = y0;
    if (e2 >= dy) { err += dy; nx += sx; }
    if (e2 <= dx) { err += dx; ny += sy; }
    if (ny === y0) {
      if (runDir === 1) {
        runLen++;
      } else {
        if (runDir === 0) {
          if (appendClippedRun(runX, runY, runX, runY)) drew = true;
        } else {
          const yTop = sy > 0 ? runY : runY - (runLen - 1);
          if (appendClippedRun(runX, yTop, runX, yTop + runLen - 1)) drew = true;
        }
        runX = x0; runY = y0; runLen = 2; runDir = 1;
      }
    } else if (nx === x0) {
      if (runDir === 2) {
        runLen++;
      } else {
        if (runDir === 0) {
          if (appendClippedRun(runX, runY, runX, runY)) drew = true;
        } else {
          const xLeft = sx > 0 ? runX : runX - (runLen - 1);
          if (appendClippedRun(xLeft, runY, xLeft + runLen - 1, runY)) drew = true;
        }
        runX = x0; runY = y0; runLen = 2; runDir = 2;
      }
    } else {
      if (runDir === 0) {
        if (appendClippedRun(runX, runY, runX, runY)) drew = true;
      } else if (runDir === 1) {
        const xLeft = sx > 0 ? runX : runX - (runLen - 1);
        if (appendClippedRun(xLeft, runY, xLeft + runLen - 1, runY)) drew = true;
      } else {
        const yTop = sy > 0 ? runY : runY - (runLen - 1);
        if (appendClippedRun(runX, yTop, runX, yTop + runLen - 1)) drew = true;
      }
      runX = nx; runY = ny; runLen = 1; runDir = 0;
    }
    x0 = nx; y0 = ny;
  }
  if (runDir === 0) {
    if (appendClippedRun(runX, runY, runX, runY)) drew = true;
  } else if (runDir === 1) {
    const xLeft = sx > 0 ? runX : runX - (runLen - 1);
    if (appendClippedRun(xLeft, runY, xLeft + runLen - 1, runY)) drew = true;
  } else {
    const yTop = sy > 0 ? runY : runY - (runLen - 1);
    if (appendClippedRun(runX, yTop, runX, yTop + runLen - 1)) drew = true;
  }
  return drew;
}

function drawPolygonEdge(x0, y0, x1, y1) {
  sCtx.beginPath();
  if(appendPolygonEdge(x0, y0, x1, y1)) {
    sCtx.fillStyle = screenColor;
    sCtx.fill();
  }
}

// ============================================================
// MESH / SCENE 3D software renderer
// ------------------------------------------------------------
// A separate 256x256 RGBA framebuffer with an inverse-depth buffer.
// SCENE sets the camera and clears the buffers; MESH draws an uploaded
// flat-shaded triangle mesh with near-plane clipping, backface culling
// and a fixed directional light; MSHOW blits the result to #screen.
// The existing Canvas2D drawing path is left untouched.
// ============================================================
const R3D_SIZE = 256;
const R3D_SLOTS = 32;
const R3D_NEAR = 0.0625;       // near clip plane, world units
const R3D_AMBIENT = 0.35;
const R3D_DIFFUSE = 0.65;
const R3D_TAU = Math.PI * 2;
const R3D_VERT_BYTES = 6;      // 3 signed 16-bit little-endian fixed-point values
const R3D_TRI_BYTES = 9;       // 3 u16 LE indices + R, G, B
const R3D_UV_BYTES = 12;       // 3 corners * (u, v) u16 LE Q12.4 texel coordinates
const R3D_LIGHT_X = -0.35;
const R3D_LIGHT_Y = 0.80;
const R3D_LIGHT_Z = -0.45;

const r3dImage = new ImageData(R3D_SIZE, R3D_SIZE);
const r3dPixels = new Uint32Array(r3dImage.data.buffer);
const r3dDepth = new Float32Array(R3D_SIZE * R3D_SIZE);
const r3dPresentCv = new OffscreenCanvas(R3D_SIZE, R3D_SIZE);
const r3dPresentCtx = r3dPresentCv.getContext("2d");
const r3dMeshes = new Array(R3D_SLOTS).fill(null);
// Transformed view-space vertices reused for every MESH draw (up to 65535 verts).
const r3dView = new Float64Array(65536 * 3);
const r3dClipX = new Float64Array(8);
const r3dClipY = new Float64Array(8);
const r3dClipZ = new Float64Array(8);
const r3dClipU = new Float64Array(8);
const r3dClipV = new Float64Array(8);
const r3dTriX = new Float64Array(3);
const r3dTriY = new Float64Array(3);
const r3dTriZ = new Float64Array(3);
const r3dTriU = new Float64Array(3);
const r3dTriV = new Float64Array(3);
const r3dTexPalette = new Uint32Array(256);

const r3dScene = {
  cx: 0, cy: 0, cz: 0,
  yaw: 0, pitch: 0, fov: 60,
  v00: 1, v01: 0, v02: 0,
  v10: 0, v11: 1, v12: 0,
  v20: 0, v21: 0, v22: 1,
  focal: 128 / Math.tan(30 * Math.PI / 180),
  lx: 0, ly: 0, lz: 0
};
// Optional linear fog. Disabled on reset and whenever end <= start, so the
// default render path is unchanged. start/invRange are in view-space world
// units; r3dRaster blends shaded pixels toward the packed fog color.
const r3dFog = {
  enabled: false,
  r: 0, g: 0, b: 0,
  packed: 0xFF000000,
  start: 0,
  invRange: 0
};

function r3dClearFog() {
  r3dFog.enabled = false;
  r3dFog.r = 0;
  r3dFog.g = 0;
  r3dFog.b = 0;
  r3dFog.packed = 0xFF000000;
  r3dFog.start = 0;
  r3dFog.invRange = 0;
}

function r3dSetFog(r, g, b, start16, end16) {
  const start = start16 / 256;
  const end = end16 / 256;
  if (!(end > start)) {
    r3dClearFog();
    return;
  }
  r3dFog.enabled = true;
  r3dFog.r = r & 255;
  r3dFog.g = g & 255;
  r3dFog.b = b & 255;
  r3dFog.packed = r3dPack(r3dFog.r, r3dFog.g, r3dFog.b);
  r3dFog.start = start;
  r3dFog.invRange = 1 / (end - start);
}

function r3dPack(r, g, b) {
  return ((0xFF000000 | (b << 16) | (g << 8) | r) >>> 0);
}

function r3dSetCamera(cx, cy, cz, yawByte, pitchUnits, fov) {
  const sc = r3dScene;
  sc.cx = cx; sc.cy = cy; sc.cz = cz;
  sc.yaw = yawByte & 255;
  sc.pitch = pitchUnits;
  sc.fov = fov;
  const yaw = sc.yaw / 256 * R3D_TAU;
  const pitch = pitchUnits / 256 * R3D_TAU;
  const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  // Rview = Rx(pitch) * Ry(-yaw), camera looks along +Z in view space.
  sc.v00 = cyaw;       sc.v01 = 0;    sc.v02 = -syaw;
  sc.v10 = -sp * syaw; sc.v11 = cp;   sc.v12 = -sp * cyaw;
  sc.v20 = cp * syaw;  sc.v21 = sp;   sc.v22 = cp * cyaw;
  sc.focal = 128 / Math.tan((fov * Math.PI / 180) / 2);
  let ll = Math.hypot(R3D_LIGHT_X, R3D_LIGHT_Y, R3D_LIGHT_Z) || 1;
  const lwx = R3D_LIGHT_X / ll, lwy = R3D_LIGHT_Y / ll, lwz = R3D_LIGHT_Z / ll;
  sc.lx = sc.v00 * lwx + sc.v01 * lwy + sc.v02 * lwz;
  sc.ly = sc.v10 * lwx + sc.v11 * lwy + sc.v12 * lwz;
  sc.lz = sc.v20 * lwx + sc.v21 * lwy + sc.v22 * lwz;
}

// --- Collision query slots (COLDEF / COLFLOOR / COLCEIL / COLWALL) ---
const COL_SLOTS = 8;
const COL_VERT_BYTES = 6;      // 3 signed i16 LE Q8.8 values (x, y, z)
const COL_TRI_BYTES = 8;       // 3 u16 LE indices + u8 surface type + u8 flags
const collisionSlots = new Array(COL_SLOTS).fill(null);

function colReset() {
  for(let i = 0; i < COL_SLOTS; i++) collisionSlots[i] = null;
}

function collisionApi() {
  return (typeof BssCollision !== "undefined" && BssCollision) ? BssCollision : null;
}

function collisionDataset(slot) {
  if(!(slot >= 0 && slot < COL_SLOTS)) return null;
  return collisionSlots[slot] || null;
}

function collisionDefine(slot, vaddr, vcount, taddr, tcount) {
  if(!(slot >= 0 && slot < COL_SLOTS)) return;
  const ramBytes = (mData.length / 8) | 0;
  if(vaddr < 0 || taddr < 0 || vcount < 0 || tcount < 0 ||
     vcount > 65535 || tcount > 65535 ||
     vaddr + vcount * COL_VERT_BYTES > ramBytes ||
     taddr + tcount * COL_TRI_BYTES > ramBytes) {
    collisionSlots[slot] = null;
    return;
  }
  const api = collisionApi();
  if(!api || typeof api.buildDataset !== "function") {
    collisionSlots[slot] = null;
    return;
  }
  const vertices = new Array(vcount);
  for(let i = 0, a = vaddr; i < vcount; i++, a += COL_VERT_BYTES) {
    vertices[i] = {
      x: signed16(readByteNum(a) | (readByteNum(a + 1) << 8)),
      y: signed16(readByteNum(a + 2) | (readByteNum(a + 3) << 8)),
      z: signed16(readByteNum(a + 4) | (readByteNum(a + 5) << 8))
    };
  }
  const triangles = new Array(tcount);
  for(let i = 0, a = taddr; i < tcount; i++, a += COL_TRI_BYTES) {
    triangles[i] = {
      v0: readByteNum(a) | (readByteNum(a + 1) << 8),
      v1: readByteNum(a + 2) | (readByteNum(a + 3) << 8),
      v2: readByteNum(a + 4) | (readByteNum(a + 5) << 8),
      type: readByteNum(a + 6),
      flags: readByteNum(a + 7)
    };
  }
  collisionSlots[slot] = api.buildDataset(vertices, triangles);
}

function collisionQuery(name, slot, x, y, z) {
  const api = collisionApi();
  if(api && typeof api[name] === "function") {
    return api[name](collisionDataset(slot), x, y, z);
  }
  if(name === "findCeil") {
    return { heightRaw: 10000, typeFlags: 0xffff, nxRaw: 0, nyRaw: 0, nzRaw: 0 };
  }
  return { heightRaw: -5500, typeFlags: 0xffff, nxRaw: 0, nyRaw: 0, nzRaw: 0 };
}

function r3dReset() {
  r3dPixels.fill(0xFF000000);
  r3dDepth.fill(0);
  for(let i = 0; i < R3D_SLOTS; i++) r3dMeshes[i] = null;
  r3dSetCamera(0, 0, 0, 0, 0, 60);
  r3dClearFog();
}

function r3dReadFixed16(addr) {
  const lo = readByteNum(addr);
  const hi = readByteNum(addr + 1);
  const v = lo | (hi << 8);
  return v >= 32768 ? v - 65536 : v;
}

function r3dMeshBounds(verts, vcount) {
  if(vcount === 0) return { cx: 0, cy: 0, cz: 0, r: 0 };
  let minX = verts[0], minY = verts[1], minZ = verts[2];
  let maxX = minX, maxY = minY, maxZ = minZ;
  for(let i = 1; i < vcount; i++) {
    const x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
    if(x < minX) minX = x; else if(x > maxX) maxX = x;
    if(y < minY) minY = y; else if(y > maxY) maxY = y;
    if(z < minZ) minZ = z; else if(z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  let r = 0;
  for(let i = 0; i < vcount; i++) {
    const dx = verts[i * 3] - cx, dy = verts[i * 3 + 1] - cy, dz = verts[i * 3 + 2] - cz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if(d > r) r = d;
  }
  return { cx, cy, cz, r };
}

function r3dMeshDefine(slot, vaddr, vcount, taddr, tcount) {
  if(slot < 0 || slot >= R3D_SLOTS) return;
  if(vcount < 0 || tcount < 0 || vcount > 65535 || tcount > 65535) return;
  const ramBytes = (width * height) >> 3;
  if(vaddr < 0 || taddr < 0) return;
  if(vaddr + vcount * R3D_VERT_BYTES > ramBytes) return;
  if(taddr + tcount * R3D_TRI_BYTES > ramBytes) return;
  const verts = new Float64Array(vcount * 3);
  for(let i = 0, a = vaddr; i < vcount; i++, a += R3D_VERT_BYTES) {
    verts[i * 3]     = r3dReadFixed16(a) / 256;
    verts[i * 3 + 1] = r3dReadFixed16(a + 2) / 256;
    verts[i * 3 + 2] = r3dReadFixed16(a + 4) / 256;
  }
  const indices = new Uint16Array(tcount * 3);
  const colors = new Uint8Array(tcount * 3);
  for(let i = 0, a = taddr; i < tcount; i++, a += R3D_TRI_BYTES) {
    indices[i * 3]     = readByteNum(a) | (readByteNum(a + 1) << 8);
    indices[i * 3 + 1] = readByteNum(a + 2) | (readByteNum(a + 3) << 8);
    indices[i * 3 + 2] = readByteNum(a + 4) | (readByteNum(a + 5) << 8);
    colors[i * 3]      = readByteNum(a + 6);
    colors[i * 3 + 1]  = readByteNum(a + 7);
    colors[i * 3 + 2]  = readByteNum(a + 8);
  }
  r3dMeshes[slot] = { vcount, tcount, verts, indices, colors, bounds: r3dMeshBounds(verts, vcount) };
}

function r3dTexMeshDefine(slot, vaddr, vcount, taddr, tcount, uvaddr, texBank, texAddr) {
  if(slot < 0 || slot >= R3D_SLOTS) return;
  if(vcount < 0 || tcount < 0 || vcount > 65535 || tcount > 65535) return;
  if(texBank < 0 || texBank > 255 || texAddr < 0 || texAddr > 0xFFFF) return;
  const ramBytes = (width * height) >> 3;
  if(vaddr < 0 || taddr < 0 || uvaddr < 0) return;
  if(vaddr + vcount * R3D_VERT_BYTES > ramBytes) return;
  if(taddr + tcount * R3D_TRI_BYTES > ramBytes) return;
  if(uvaddr + tcount * R3D_UV_BYTES > ramBytes) return;
  const verts = new Float64Array(vcount * 3);
  for(let i = 0, a = vaddr; i < vcount; i++, a += R3D_VERT_BYTES) {
    verts[i * 3]     = r3dReadFixed16(a) / 256;
    verts[i * 3 + 1] = r3dReadFixed16(a + 2) / 256;
    verts[i * 3 + 2] = r3dReadFixed16(a + 4) / 256;
  }
  const indices = new Uint16Array(tcount * 3);
  const colors = new Uint8Array(tcount * 3);
  for(let i = 0, a = taddr; i < tcount; i++, a += R3D_TRI_BYTES) {
    indices[i * 3]     = readByteNum(a) | (readByteNum(a + 1) << 8);
    indices[i * 3 + 1] = readByteNum(a + 2) | (readByteNum(a + 3) << 8);
    indices[i * 3 + 2] = readByteNum(a + 4) | (readByteNum(a + 5) << 8);
    colors[i * 3]      = readByteNum(a + 6);
    colors[i * 3 + 1]  = readByteNum(a + 7);
    colors[i * 3 + 2]  = readByteNum(a + 8);
  }
  const uvs = new Float64Array(tcount * 6);
  for(let i = 0, a = uvaddr; i < tcount; i++, a += R3D_UV_BYTES) {
    for(let j = 0; j < 6; j++) {
      const rawUv = readByteNum(a + j * 2) | (readByteNum(a + j * 2 + 1) << 8);
      uvs[i * 6 + j] = signed16(rawUv) / 16;
    }
  }
  r3dMeshes[slot] = {
    vcount, tcount, verts, indices, colors,
    textured: true, uvs, texBank, texAddr,
    bounds: r3dMeshBounds(verts, vcount)
  };
}

function r3dBeginScene(x16, y16, z16, yawByte, pitchByte, fovByte) {
  const cx = signed16(x16) / 256;
  const cy = signed16(y16) / 256;
  const cz = signed16(z16) / 256;
  let pitch = pitchByte >= 128 ? pitchByte - 256 : pitchByte;
  if(pitch < -64) pitch = -64;
  if(pitch > 64) pitch = 64;
  let fov = fovByte;
  if(fov < 20) fov = 20;
  if(fov > 140) fov = 140;
  r3dSetCamera(cx, cy, cz, yawByte, pitch, fov);
  const col = hexToRgb(screenColor) || { r: 0, g: 0, b: 0 };
  r3dPixels.fill(r3dPack(col.r, col.g, col.b));
  r3dDepth.fill(0);
}

// Rasterize one screen-space triangle with inverse depth values.
// Front faces are counter-clockwise when viewed from outside, which on the
// Y-down screen has a negative signed area.
function r3dRaster(x0, y0, z0, x1, y1, z1, x2, y2, z2, color) {
  if(r3dFog.enabled) {
    r3dRasterFog(x0, y0, z0, x1, y1, z1, x2, y2, z2, color);
    return;
  }
  let area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  if(area >= -1e-9) return;
  // Swap v1/v2 so the winding has positive area for barycentric stepping.
  let t = x1; x1 = x2; x2 = t;
  t = y1; y1 = y2; y2 = t;
  t = z1; z1 = z2; z2 = t;
  area = -area;
  let minX = Math.floor(Math.min(x0, x1, x2));
  let maxX = Math.ceil(Math.max(x0, x1, x2));
  let minY = Math.floor(Math.min(y0, y1, y2));
  let maxY = Math.ceil(Math.max(y0, y1, y2));
  if(maxX < 0 || maxY < 0 || minX > 255 || minY > 255) return;
  if(minX < 0) minX = 0;
  if(minY < 0) minY = 0;
  if(maxX > 255) maxX = 255;
  if(maxY > 255) maxY = 255;
  const d0x = -(y2 - y1), d0y = x2 - x1;
  const d1x = -(y0 - y2), d1y = x0 - x2;
  const d2x = -(y1 - y0), d2y = x1 - x0;
  const iz0 = z0 / area, iz1 = z1 / area, iz2 = z2 / area;
  const pixels = r3dPixels;
  const depth = r3dDepth;
  for(let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    const px = minX + 0.5;
    let w0 = d0y * (py - y1) + d0x * (px - x1);
    let w1 = d1y * (py - y2) + d1x * (px - x2);
    let w2 = d2y * (py - y0) + d2x * (px - x0);
    let idx = y * R3D_SIZE + minX;
    for(let x = minX; x <= maxX; x++, idx++) {
      // Tiny tolerance keeps shared triangle edges watertight despite FP
      // rounding; depth testing resolves any pixel claimed by both sides.
      if(w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
        const iz = w0 * iz0 + w1 * iz1 + w2 * iz2;
        if(iz > depth[idx]) {
          depth[idx] = iz;
          pixels[idx] = color;
        }
      }
      w0 += d0x; w1 += d1x; w2 += d2x;
    }
  }
}

// Fog-enabled flat raster path. Kept separate so the common fog-off path above
// stays free of per-pixel fog checks and unchanged in performance.
function r3dRasterFog(x0, y0, z0, x1, y1, z1, x2, y2, z2, color) {
  let area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  if(area >= -1e-9) return;
  let t = x1; x1 = x2; x2 = t;
  t = y1; y1 = y2; y2 = t;
  t = z1; z1 = z2; z2 = t;
  area = -area;
  let minX = Math.floor(Math.min(x0, x1, x2));
  let maxX = Math.ceil(Math.max(x0, x1, x2));
  let minY = Math.floor(Math.min(y0, y1, y2));
  let maxY = Math.ceil(Math.max(y0, y1, y2));
  if(maxX < 0 || maxY < 0 || minX > 255 || minY > 255) return;
  if(minX < 0) minX = 0;
  if(minY < 0) minY = 0;
  if(maxX > 255) maxX = 255;
  if(maxY > 255) maxY = 255;
  const d0x = -(y2 - y1), d0y = x2 - x1;
  const d1x = -(y0 - y2), d1y = x0 - x2;
  const d2x = -(y1 - y0), d2y = x1 - x0;
  const iz0 = z0 / area, iz1 = z1 / area, iz2 = z2 / area;
  const pixels = r3dPixels;
  const depth = r3dDepth;
  const fogR = r3dFog.r, fogG = r3dFog.g, fogB = r3dFog.b;
  const fogStart = r3dFog.start, fogInvRange = r3dFog.invRange;
  const fogPacked = r3dFog.packed;
  const baseR = color & 255, baseG = (color >> 8) & 255, baseB = (color >> 16) & 255;
  for(let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    const px = minX + 0.5;
    let w0 = d0y * (py - y1) + d0x * (px - x1);
    let w1 = d1y * (py - y2) + d1x * (px - x2);
    let w2 = d2y * (py - y0) + d2x * (px - x0);
    let idx = y * R3D_SIZE + minX;
    for(let x = minX; x <= maxX; x++, idx++) {
      if(w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
        const iz = w0 * iz0 + w1 * iz1 + w2 * iz2;
        if(iz > depth[idx]) {
          depth[idx] = iz;
          let f = (1 / iz - fogStart) * fogInvRange;
          if(f <= 0) {
            pixels[idx] = color;
          } else if(f >= 1) {
            pixels[idx] = fogPacked;
          } else {
            const fi = (f * 256) | 0;
            const inv = 256 - fi;
            const rr = (baseR * inv + fogR * fi) >> 8;
            const gg = (baseG * inv + fogG * fi) >> 8;
            const bb = (baseB * inv + fogB * fi) >> 8;
            pixels[idx] = (0xFF000000 | (bb << 16) | (gg << 8) | rr) >>> 0;
          }
        }
      }
      w0 += d0x; w1 += d1x; w2 += d2x;
    }
  }
}

function r3dEmitTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, color) {
  const focal = r3dScene.focal;
  const x0 = 128 + focal * ax / az, y0 = 128 - focal * ay / az, z0 = 1 / az;
  const x1 = 128 + focal * bx / bz, y1 = 128 - focal * by / bz, z1 = 1 / bz;
  const x2 = 128 + focal * cx / cz, y2 = 128 - focal * cy / cz, z2 = 1 / cz;
  r3dRaster(x0, y0, z0, x1, y1, z1, x2, y2, z2, color);
}

function r3dRenderTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, color) {
  if(az >= R3D_NEAR && bz >= R3D_NEAR && cz >= R3D_NEAR) {
    r3dEmitTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, color);
    return;
  }
  if(az < R3D_NEAR && bz < R3D_NEAR && cz < R3D_NEAR) return;
  // Sutherland-Hodgman clip against z >= R3D_NEAR.
  const px = r3dTriX, py = r3dTriY, pz = r3dTriZ;
  px[0] = ax; py[0] = ay; pz[0] = az;
  px[1] = bx; py[1] = by; pz[1] = bz;
  px[2] = cx; py[2] = cy; pz[2] = cz;
  const qx = r3dClipX, qy = r3dClipY, qz = r3dClipZ;
  let count = 0;
  for(let i = 0; i < 3; i++) {
    const j = i === 2 ? 0 : i + 1;
    const azIn = pz[i] >= R3D_NEAR, bzIn = pz[j] >= R3D_NEAR;
    if(azIn) {
      qx[count] = px[i]; qy[count] = py[i]; qz[count] = pz[i]; count++;
    }
    if(azIn !== bzIn) {
      const t = (R3D_NEAR - pz[i]) / (pz[j] - pz[i]);
      qx[count] = px[i] + (px[j] - px[i]) * t;
      qy[count] = py[i] + (py[j] - py[i]) * t;
      qz[count] = R3D_NEAR;
      count++;
    }
  }
  for(let i = 1; i + 1 < count; i++) {
    r3dEmitTriangle(qx[0], qy[0], qz[0], qx[i], qy[i], qz[i], qx[i + 1], qy[i + 1], qz[i + 1], color);
  }
}

function r3dBuildTexturePalette(tex, shade) {
  const colors = tex.colors;
  const paletteBase = tex.paletteBase;
  for(let i = 0; i < colors; i++) {
    const p = paletteBase + i * 3;
    let r = (romImage[p] * shade) | 0;
    let g = (romImage[p + 1] * shade) | 0;
    let b = (romImage[p + 2] * shade) | 0;
    if(r > 255) r = 255;
    if(g > 255) g = 255;
    if(b > 255) b = 255;
    r3dTexPalette[i] = r3dPack(r, g, b);
  }
}

// Textured variant of r3dRaster: perspective-correct UV interpolation with a
// per-face shaded palette, sharing the same depth test and coverage rules.
function r3dRasterTextured(x0, y0, z0, u0, v0, x1, y1, z1, u1, v1, x2, y2, z2, u2, v2, tex) {
  if(r3dFog.enabled) {
    r3dRasterTexturedFog(x0, y0, z0, u0, v0, x1, y1, z1, u1, v1, x2, y2, z2, u2, v2, tex);
    return;
  }
  let area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  if(area >= -1e-9) return;
  let t = x1; x1 = x2; x2 = t;
  t = y1; y1 = y2; y2 = t;
  t = z1; z1 = z2; z2 = t;
  t = u1; u1 = u2; u2 = t;
  t = v1; v1 = v2; v2 = t;
  area = -area;
  let minX = Math.floor(Math.min(x0, x1, x2));
  let maxX = Math.ceil(Math.max(x0, x1, x2));
  let minY = Math.floor(Math.min(y0, y1, y2));
  let maxY = Math.ceil(Math.max(y0, y1, y2));
  if(maxX < 0 || maxY < 0 || minX > 255 || minY > 255) return;
  if(minX < 0) minX = 0;
  if(minY < 0) minY = 0;
  if(maxX > 255) maxX = 255;
  if(maxY > 255) maxY = 255;
  const d0x = -(y2 - y1), d0y = x2 - x1;
  const d1x = -(y0 - y2), d1y = x0 - x2;
  const d2x = -(y1 - y0), d2y = x1 - x0;
  const iz0 = z0 / area, iz1 = z1 / area, iz2 = z2 / area;
  const uz0 = iz0 * u0, uz1 = iz1 * u1, uz2 = iz2 * u2;
  const vz0 = iz0 * v0, vz1 = iz1 * v1, vz2 = iz2 * v2;
  const mode = tex.mode;
  const alphaKey = tex.alphaKey;
  const widthMask = tex.widthMask;
  const heightMask = tex.heightMask;
  const rowBytes = tex.rowBytes;
  const dataBase = tex.dataBase;
  const palette = r3dTexPalette;
  const rom = romImage;
  const pixels = r3dPixels;
  const depth = r3dDepth;
  for(let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    const px = minX + 0.5;
    let w0 = d0y * (py - y1) + d0x * (px - x1);
    let w1 = d1y * (py - y2) + d1x * (px - x2);
    let w2 = d2y * (py - y0) + d2x * (px - x0);
    let idx = y * R3D_SIZE + minX;
    for(let x = minX; x <= maxX; x++, idx++) {
      if(w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
        const iz = w0 * iz0 + w1 * iz1 + w2 * iz2;
        if(iz > depth[idx]) {
          const u = (w0 * uz0 + w1 * uz1 + w2 * uz2) / iz;
          const v = (w0 * vz0 + w1 * vz1 + w2 * vz2) / iz;
          const tx = Math.floor(u) & widthMask;
          const ty = Math.floor(v) & heightMask;
          const row = dataBase + ty * rowBytes;
          let ti;
          if(mode === 0) {
            const packed = rom[row + (tx >> 3)];
            ti = (packed >> (7 - (tx & 7))) & 1;
          } else if(mode === 1) {
            const packed = rom[row + (tx >> 2)];
            ti = (packed >> (6 - ((tx & 3) << 1))) & 3;
          } else if(mode === 2) {
            const packed = rom[row + (tx >> 1)];
            ti = (tx & 1) ? (packed & 15) : (packed >> 4);
          } else {
            ti = rom[row + tx] & 255;
          }
          if(ti !== alphaKey) {
            depth[idx] = iz;
            pixels[idx] = palette[ti];
          }
        }
      }
      w0 += d0x; w1 += d1x; w2 += d2x;
    }
  }
}

// Fog-enabled textured raster path (separate to keep the fog-off path fast).
function r3dRasterTexturedFog(x0, y0, z0, u0, v0, x1, y1, z1, u1, v1, x2, y2, z2, u2, v2, tex) {
  let area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  if(area >= -1e-9) return;
  let t = x1; x1 = x2; x2 = t;
  t = y1; y1 = y2; y2 = t;
  t = z1; z1 = z2; z2 = t;
  t = u1; u1 = u2; u2 = t;
  t = v1; v1 = v2; v2 = t;
  area = -area;
  let minX = Math.floor(Math.min(x0, x1, x2));
  let maxX = Math.ceil(Math.max(x0, x1, x2));
  let minY = Math.floor(Math.min(y0, y1, y2));
  let maxY = Math.ceil(Math.max(y0, y1, y2));
  if(maxX < 0 || maxY < 0 || minX > 255 || minY > 255) return;
  if(minX < 0) minX = 0;
  if(minY < 0) minY = 0;
  if(maxX > 255) maxX = 255;
  if(maxY > 255) maxY = 255;
  const d0x = -(y2 - y1), d0y = x2 - x1;
  const d1x = -(y0 - y2), d1y = x0 - x2;
  const d2x = -(y1 - y0), d2y = x1 - x0;
  const iz0 = z0 / area, iz1 = z1 / area, iz2 = z2 / area;
  const uz0 = iz0 * u0, uz1 = iz1 * u1, uz2 = iz2 * u2;
  const vz0 = iz0 * v0, vz1 = iz1 * v1, vz2 = iz2 * v2;
  const mode = tex.mode;
  const alphaKey = tex.alphaKey;
  const widthMask = tex.widthMask;
  const heightMask = tex.heightMask;
  const rowBytes = tex.rowBytes;
  const dataBase = tex.dataBase;
  const palette = r3dTexPalette;
  const rom = romImage;
  const pixels = r3dPixels;
  const depth = r3dDepth;
  const fogR = r3dFog.r, fogG = r3dFog.g, fogB = r3dFog.b;
  const fogStart = r3dFog.start, fogInvRange = r3dFog.invRange;
  const fogPacked = r3dFog.packed;
  for(let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    const px = minX + 0.5;
    let w0 = d0y * (py - y1) + d0x * (px - x1);
    let w1 = d1y * (py - y2) + d1x * (px - x2);
    let w2 = d2y * (py - y0) + d2x * (px - x0);
    let idx = y * R3D_SIZE + minX;
    for(let x = minX; x <= maxX; x++, idx++) {
      if(w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
        const iz = w0 * iz0 + w1 * iz1 + w2 * iz2;
        if(iz > depth[idx]) {
          const u = (w0 * uz0 + w1 * uz1 + w2 * uz2) / iz;
          const v = (w0 * vz0 + w1 * vz1 + w2 * vz2) / iz;
          const tx = Math.floor(u) & widthMask;
          const ty = Math.floor(v) & heightMask;
          const row = dataBase + ty * rowBytes;
          let ti;
          if(mode === 0) {
            const packed = rom[row + (tx >> 3)];
            ti = (packed >> (7 - (tx & 7))) & 1;
          } else if(mode === 1) {
            const packed = rom[row + (tx >> 2)];
            ti = (packed >> (6 - ((tx & 3) << 1))) & 3;
          } else if(mode === 2) {
            const packed = rom[row + (tx >> 1)];
            ti = (tx & 1) ? (packed & 15) : (packed >> 4);
          } else {
            ti = rom[row + tx] & 255;
          }
          if(ti !== alphaKey) {
            depth[idx] = iz;
            const sample = palette[ti];
            let f = (1 / iz - fogStart) * fogInvRange;
            if(f <= 0) {
              pixels[idx] = sample;
            } else if(f >= 1) {
              pixels[idx] = fogPacked;
            } else {
              const fi = (f * 256) | 0;
              const inv = 256 - fi;
              const rr = ((sample & 255) * inv + fogR * fi) >> 8;
              const gg = (((sample >> 8) & 255) * inv + fogG * fi) >> 8;
              const bb = (((sample >> 16) & 255) * inv + fogB * fi) >> 8;
              pixels[idx] = (0xFF000000 | (bb << 16) | (gg << 8) | rr) >>> 0;
            }
          }
        }
      }
      w0 += d0x; w1 += d1x; w2 += d2x;
    }
  }
}

function r3dEmitTexturedTriangle(ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, tex) {
  const focal = r3dScene.focal;
  const x0 = 128 + focal * ax / az, y0 = 128 - focal * ay / az, z0 = 1 / az;
  const x1 = 128 + focal * bx / bz, y1 = 128 - focal * by / bz, z1 = 1 / bz;
  const x2 = 128 + focal * cx / cz, y2 = 128 - focal * cy / cz, z2 = 1 / cz;
  r3dRasterTextured(x0, y0, z0, au, av, x1, y1, z1, bu, bv, x2, y2, z2, cu, cv, tex);
}

function r3dRenderTexturedTriangle(ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, tex) {
  if(az >= R3D_NEAR && bz >= R3D_NEAR && cz >= R3D_NEAR) {
    r3dEmitTexturedTriangle(ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, tex);
    return;
  }
  if(az < R3D_NEAR && bz < R3D_NEAR && cz < R3D_NEAR) return;
  // Sutherland-Hodgman clip against z >= R3D_NEAR, carrying UVs along.
  const px = r3dTriX, py = r3dTriY, pz = r3dTriZ;
  const pu = r3dTriU, pv = r3dTriV;
  px[0] = ax; py[0] = ay; pz[0] = az; pu[0] = au; pv[0] = av;
  px[1] = bx; py[1] = by; pz[1] = bz; pu[1] = bu; pv[1] = bv;
  px[2] = cx; py[2] = cy; pz[2] = cz; pu[2] = cu; pv[2] = cv;
  const qx = r3dClipX, qy = r3dClipY, qz = r3dClipZ;
  const qu = r3dClipU, qv = r3dClipV;
  let count = 0;
  for(let i = 0; i < 3; i++) {
    const j = i === 2 ? 0 : i + 1;
    const azIn = pz[i] >= R3D_NEAR, bzIn = pz[j] >= R3D_NEAR;
    if(azIn) {
      qx[count] = px[i]; qy[count] = py[i]; qz[count] = pz[i];
      qu[count] = pu[i]; qv[count] = pv[i];
      count++;
    }
    if(azIn !== bzIn) {
      const t = (R3D_NEAR - pz[i]) / (pz[j] - pz[i]);
      qx[count] = px[i] + (px[j] - px[i]) * t;
      qy[count] = py[i] + (py[j] - py[i]) * t;
      qz[count] = R3D_NEAR;
      qu[count] = pu[i] + (pu[j] - pu[i]) * t;
      qv[count] = pv[i] + (pv[j] - pv[i]) * t;
      count++;
    }
  }
  for(let i = 1; i + 1 < count; i++) {
    r3dEmitTexturedTriangle(
      qx[0], qy[0], qz[0], qu[0], qv[0],
      qx[i], qy[i], qz[i], qu[i], qv[i],
      qx[i + 1], qy[i + 1], qz[i + 1], qu[i + 1], qv[i + 1],
      tex
    );
  }
}

function r3dShade(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const vx = cx - ax, vy = cy - ay, vz = cz - az;
  // Outward normal for a front-facing triangle in our view coordinates.
  const nx = vy * uz - vz * uy;
  const ny = vz * ux - vx * uz;
  const nz = vx * uy - vy * ux;
  const lenSq = nx * nx + ny * ny + nz * nz;
  if(lenSq < 1e-24) return 1;
  const len = Math.sqrt(lenSq);
  let d = (nx * r3dScene.lx + ny * r3dScene.ly + nz * r3dScene.lz) / len;
  if(d < 0) d = 0;
  return R3D_AMBIENT + R3D_DIFFUSE * d;
}

function r3dDrawMesh(slot, x16, y16, z16, yawByte, pitchByte, rollByte, scale16, unlit) {
  if(slot < 0 || slot >= R3D_SLOTS) return;
  const mesh = r3dMeshes[slot];
  if(!mesh) return;
  const vcount = mesh.vcount, tcount = mesh.tcount;
  if(vcount === 0 || tcount === 0) return;
  const textured = !!mesh.textured;
  let tex = null;
  if(textured) {
    tex = getTexPolyTexture(mesh.texAddr, mesh.texBank);
    if(!tex) return;
  }
  const sc = r3dScene;
  const ox = signed16(x16) / 256, oy = signed16(y16) / 256, oz = signed16(z16) / 256;
  const scale = scale16 / 256;
  const yaw = (yawByte & 255) / 256 * R3D_TAU;
  const pitch = (pitchByte & 255) / 256 * R3D_TAU;
  const roll = (rollByte & 255) / 256 * R3D_TAU;
  const cyw = Math.cos(yaw), syw = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  // R_obj = Ry(yaw) * Rx(pitch) * Rz(roll), scaled uniformly.
  const m00 = (cyw * cr + syw * sp * sr) * scale;
  const m01 = (-cyw * sr + syw * sp * cr) * scale;
  const m02 = (syw * cp) * scale;
  const m10 = (cp * sr) * scale;
  const m11 = (cp * cr) * scale;
  const m12 = (-sp) * scale;
  const m20 = (-syw * cr + cyw * sp * sr) * scale;
  const m21 = (syw * sr + cyw * sp * cr) * scale;
  const m22 = (cyw * cp) * scale;
  // Combined local->view: A = Rview * R_obj_scaled, t = Rview * (origin - camera).
  const a00 = sc.v00 * m00 + sc.v01 * m10 + sc.v02 * m20;
  const a01 = sc.v00 * m01 + sc.v01 * m11 + sc.v02 * m21;
  const a02 = sc.v00 * m02 + sc.v01 * m12 + sc.v02 * m22;
  const a10 = sc.v10 * m00 + sc.v11 * m10 + sc.v12 * m20;
  const a11 = sc.v10 * m01 + sc.v11 * m11 + sc.v12 * m21;
  const a12 = sc.v10 * m02 + sc.v11 * m12 + sc.v12 * m22;
  const a20 = sc.v20 * m00 + sc.v21 * m10 + sc.v22 * m20;
  const a21 = sc.v20 * m01 + sc.v21 * m11 + sc.v22 * m21;
  const a22 = sc.v20 * m02 + sc.v21 * m12 + sc.v22 * m22;
  const dx = ox - sc.cx, dy = oy - sc.cy, dz = oz - sc.cz;
  const tx = sc.v00 * dx + sc.v01 * dy + sc.v02 * dz;
  const ty = sc.v10 * dx + sc.v11 * dy + sc.v12 * dz;
  const tz = sc.v20 * dx + sc.v21 * dy + sc.v22 * dz;
  const b = mesh.bounds;
  if(b) {
    const vcx = a00 * b.cx + a01 * b.cy + a02 * b.cz + tx;
    const vcy = a10 * b.cx + a11 * b.cy + a12 * b.cz + ty;
    const vcz = a20 * b.cx + a21 * b.cy + a22 * b.cz + tz;
    const vr = b.r * scale;
    if(isFinite(vcx) && isFinite(vcy) && isFinite(vcz) && isFinite(vr)) {
      if(vcz + vr < R3D_NEAR) return;
      const halfK = 128 / sc.focal;
      if(Math.abs(vcx) - vr > (vcz + vr) * halfK) return;
      if(Math.abs(vcy) - vr > (vcz + vr) * halfK) return;
    }
  }
  const verts = mesh.verts;
  const view = r3dView;
  for(let i = 0; i < vcount; i++) {
    const vx = verts[i * 3], vy = verts[i * 3 + 1], vz = verts[i * 3 + 2];
    const o = i * 3;
    view[o]     = a00 * vx + a01 * vy + a02 * vz + tx;
    view[o + 1] = a10 * vx + a11 * vy + a12 * vz + ty;
    view[o + 2] = a20 * vx + a21 * vy + a22 * vz + tz;
  }
  const indices = mesh.indices, colors = mesh.colors;
  const uvs = mesh.uvs;
  for(let t = 0, o = 0; t < tcount; t++, o += 3) {
    const i0 = indices[o], i1 = indices[o + 1], i2 = indices[o + 2];
    if(i0 >= vcount || i1 >= vcount || i2 >= vcount) continue;
    const p0 = i0 * 3, p1 = i1 * 3, p2 = i2 * 3;
    const ax = view[p0], ay = view[p0 + 1], az = view[p0 + 2];
    const bx = view[p1], by = view[p1 + 1], bz = view[p1 + 2];
    const cx = view[p2], cy = view[p2 + 1], cz = view[p2 + 2];
    if(az < R3D_NEAR && bz < R3D_NEAR && cz < R3D_NEAR) continue;
    const shade = unlit ? 1 : r3dShade(ax, ay, az, bx, by, bz, cx, cy, cz);
    if(textured) {
      const uo = t * 6;
      r3dBuildTexturePalette(tex, shade);
      r3dRenderTexturedTriangle(
        ax, ay, az, uvs[uo], uvs[uo + 1],
        bx, by, bz, uvs[uo + 2], uvs[uo + 3],
        cx, cy, cz, uvs[uo + 4], uvs[uo + 5],
        tex
      );
    } else {
      let cr8 = (colors[o] * shade) | 0;
      let cg8 = (colors[o + 1] * shade) | 0;
      let cb8 = (colors[o + 2] * shade) | 0;
      if(cr8 > 255) cr8 = 255;
      if(cg8 > 255) cg8 = 255;
      if(cb8 > 255) cb8 = 255;
      r3dRenderTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, r3dPack(cr8, cg8, cb8));
    }
  }
}

function r3dPresent() {
  r3dPresentCtx.putImageData(r3dImage, 0, 0);
  sCtx.imageSmoothingEnabled = false;
  sCtx.drawImage(r3dPresentCv, 0, 0, R3D_SIZE, R3D_SIZE, 0, 0, sCv.width, sCv.height);
}

r3dReset();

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
  if(memoryFallbackOpen && e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeMemoryFallback();
    return;
  }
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

function canvasSize (cv, w, h, s=1) {
  const ratio = window.devicePixelRatio || 1;
  const backingW = w * s;
  const backingH = h * s;
  cv.style.width = Math.round(w / ratio * s) + 'px';
  cv.style.height = Math.round(h / ratio * s) + 'px';
  if(cv.width !== backingW || cv.height !== backingH) {
    cv.width = backingW;
    cv.height = backingH;
  }
}

function computeFitScale() {
  if(!stageElt) return scale;
  const dpr = window.devicePixelRatio || 1;
  const style = window.getComputedStyle(stageElt);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const availW = stageElt.clientWidth - padX - 8;
  const availH = stageElt.clientHeight - padY - 8;
  if(availW < 64 || availH < 64) return scale;
  for(let s = MAX_SCALE; s >= MIN_SCALE; s--) {
    const cssSize = Math.round(256 / dpr * s);
    if(cssSize <= availW && cssSize <= availH) return s;
  }
  return MIN_SCALE;
}

function updateScaleUi() {
  if(scaleValueElt) scaleValueElt.textContent = scale + "×";
  const isFit = scaleMode === "fit";
  if(scaleFitBtn) {
    scaleFitBtn.classList.toggle("active", isFit);
    scaleFitBtn.setAttribute("aria-pressed", isFit ? "true" : "false");
  }
  if(scaleDownBtn) scaleDownBtn.disabled = scale <= MIN_SCALE;
  if(scaleUpBtn) scaleUpBtn.disabled = scale >= MAX_SCALE;
}

function applyScaleChange(nextScale, mode) {
  scaleMode = mode === "manual" ? "manual" : "fit";
  scale = normalizeScale(nextScale);
  localStorage.setItem("scaleMode", scaleMode);
  if(scaleMode === "manual") localStorage.setItem("scale", scale);
  resize();
}

function resize() {
  if(scaleMode === "fit") scale = computeFitScale();
  canvasSize(sCv, 256, 256, scale);
  sCtx.imageSmoothingEnabled = false;
  tCtx.imageSmoothingEnabled = false;
  layoutRegisterCanvas();
  layoutActiveMemoryViews();
  updateScaleUi();
}

window.addEventListener('resize', resize);
resize();

if(typeof ResizeObserver !== "undefined") {
  if(stageElt) {
    const stageResizeObserver = new ResizeObserver(() => {
      if(!popupVisible()) return;
      if(scaleMode === "fit") {
        const fit = computeFitScale();
        if(fit !== scale) resize();
      }
    });
    stageResizeObserver.observe(stageElt);
  }
  if(rCv && rCv.parentElement) {
    const registerResizeObserver = new ResizeObserver(() => {
      if(!popupVisible()) return;
      layoutRegisterCanvas();
    });
    registerResizeObserver.observe(rCv.parentElement);
  }
}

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
  popupElt.classList.add("hidden");
  document.getElementById("main").style.display = "";
  clearTimeout(exeTimeout);
  toSync = false;
  stopAllPcmVoices();
  closeMemoryViews(true);
  setRunState("ready");
});

document.getElementById("emulate-reset").addEventListener("click", () => {
  emulate(binary.value);
});

document.getElementById("emulate-execute").addEventListener("click", () => {
  emulate(binary.value);
  nextExecute(1);
  setRunState("running");
});

document.getElementById("emulate-stop").addEventListener("click", () => {
  if (stopBtnElt.innerText === "Resume") {
    nextExecute(1);
    stopBtnElt.innerText = "Stop";
    setRunState("running");
  } else {
    clearTimeout(exeTimeout);
    toSync = false;
    stopAllPcmVoices();
    stopBtnElt.innerText = "Resume";
    setRunState("paused");
  }
});

document.getElementById("emulate-step").addEventListener("click", () => {
  execute();
  clearTimeout(exeTimeout);
  toSync = false;
  stopBtnElt.innerText = "Resume";
  if(!executionHalted) {
    if(cursorElt) cursorElt.textContent = cursor;
    if(commandElt) commandElt.textContent = CMDs[readByteNum(cursor)] ?? "EXT";
    setRunState("paused");
  }
});

overclockBtn.addEventListener("click", () => {
  applyOverclock(!overclocked, true);
});

document.getElementById("screen-color").addEventListener("change", (e) => {
  screenColor = e.target.value;
  localStorage.setItem("screenColor", screenColor);
});

if(scaleFitBtn) {
  scaleFitBtn.addEventListener("click", () => applyScaleChange(scale, "fit"));
}
if(scaleDownBtn) {
  scaleDownBtn.addEventListener("click", () => applyScaleChange(scale - 1, "manual"));
}
if(scaleUpBtn) {
  scaleUpBtn.addEventListener("click", () => applyScaleChange(scale + 1, "manual"));
}

if(memoryWindowOpenBtn) {
  memoryWindowOpenBtn.addEventListener("click", openMemoryView);
}
const memoryModalCloseBtn = document.getElementById("memory-modal-close");
if(memoryModalCloseBtn) {
  memoryModalCloseBtn.addEventListener("click", closeMemoryFallback);
}

const volumeElt = document.getElementById("volume");
const volumeValueElt = document.getElementById("volume-value");
function updateVolumeLabel() {
  if(!volumeElt || !volumeValueElt) return;
  const value = Math.max(0, Math.min(1, parseFloat(volumeElt.value) || 0));
  volumeValueElt.textContent = Math.round(value * 100) + "%";
}
if(volumeElt) {
  volumeElt.addEventListener("input", updateVolumeLabel);
  updateVolumeLabel();
}

const staticJumpElt = document.getElementById("static-jump");
if(staticJumpElt) {
  jumpMode = staticJumpElt.checked ? 1 : 0;
  staticJumpElt.addEventListener("change", () => {
    jumpMode = staticJumpElt.checked ? 1 : 0;
  });
}

function setSideTab(name) {
  if(!popupElt) return;
  if(name !== "inspect" && name !== "output" && name !== "settings") name = "inspect";
  popupElt.dataset.sideTab = name;
  const tabs = document.querySelectorAll("[data-side-tab-button]");
  for(const tab of tabs) {
    tab.setAttribute("aria-selected", tab.dataset.sideTabButton === name ? "true" : "false");
  }
  requestAnimationFrame(() => {
    if(popupVisible()) resize();
  });
}
for(const tab of document.querySelectorAll("[data-side-tab-button]")) {
  tab.addEventListener("click", () => setSideTab(tab.dataset.sideTabButton));
}

window.addEventListener("pagehide", () => {
  closeMemoryViews(true);
});

updateMemoryViewUi();

const keyCode = {
  "ArrowLeft":1,
  "ArrowUp":2,
  "ArrowRight":3,
  "ArrowDown":4,
  "Space":5,
};

// Migrate one legacy bit-text ROM (localStorage "hdd") into bank 0 once.
(function migrateLegacyRom() {
  try {
    const legacy = localStorage.getItem("hdd");
    if (legacy !== null) {
      if (/^[\s01]+$/.test(legacy)) {
        const bits = legacy.replace(/\s+/g, "");
        if (bits.length) {
          romImage = legacyBitsToRom(bits);
          clearTexPolyCache();
          invalidateSampleCache();
        }
      }
      localStorage.removeItem("hdd");
    }
  } catch (e) {}
  updateRomBankDisplay();
})();