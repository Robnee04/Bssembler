// Bscript export for the Mesh Builder.
//
// The Bssembler has no data directive, so mesh tables are embedded the same
// way examples/3d_mesh_demo.bs does it: after EXT, a BMP instruction carries
// raw argument bytes in the binary; the blob starts right after EXT + the
// BMP opcode/width/height (4 bytes total after the EXT opcode? see below).
//
// To make the generated standalone program work out of the box, its exact
// machine size is computed with the real Bscript compiler (../src/compiler/parser.js and
// ../src/compiler/codegen.js) plus a port of the assembler from sketch.js. The first pass
// measures where the embedded blob lands; the second pass writes that address
// into the MESHDEF constants and the result is verified byte-for-byte.

import {
  encodeMesh, encodeUVs, hasUsableUVs, clamp, hexToRgb,
  VERT_BYTES, TRI_BYTES, UV_BYTES, MIN_COORD, MAX_COORD,
} from "./core.js";

// Must stay in sync with the ARGs table in ../src/ide/sketch.js (order defines the
// opcode numbers used by the assembler).
export const ARGS = {
  'EXT': 0, 'SET': 2, 'CLR': 0, 'CPY': 2, 'ADD': 3, 'MLT': 3, 'INC': 1, 'JMP': 1,
  'BMP': -3, 'CLB': 0, 'OUT': 1, 'INP': 1, 'DLY': 1, 'IPT': 6, 'STR': 0, 'GET': 0,
  'SUB': 3, 'PUT': 3, 'RET': 3, 'EQL': 3, 'LFT': 4, 'LTH': 3, 'GTH': 3, 'DEC': 1,
  'BTN': 2, 'RND': 3, 'BSL': 2, 'BSR': 2, 'EXE': 0, 'PNT': 2, 'TEX': 6, 'TXT': 3,
  'DLT': 1, 'SYN': 0, 'COL': 1, 'RGB': 3, 'PSH': 1, 'POP': 0, 'NEQ': 3, 'SIN': 2,
  'COS': 2, 'MPOS': 2, 'MBTN': 2, 'SND': 4, 'SET16': 3, 'CLR16': 1, 'CPY16': 2,
  'INC16': 1, 'DEC16': 1, 'ADD16': 3, 'SUB16': 3, 'MLT16': 3, 'BSL16': 2, 'BSR16': 2,
  'EQL16': 3, 'NEQ16': 3, 'LTH16': 3, 'GTH16': 3, 'INP16': 1, 'OUT16': 1,
  'IPT16': 3, 'PUT16': 2, 'RET16': 2, 'TEX16': 5, 'TXT16': 4, 'PXL': 5, 'XPT16': 3,
  'GPBTN': 3, 'GPJOY': 3, 'POLY': 3, 'POLYAT': 5, 'SNDC': 4, 'WAVE': 2, 'AND': 3,
  'OR': 3, 'XOR': 3, 'NOT': 2, 'DIV': 3, 'MOD': 3, 'AND16': 3, 'OR16': 3, 'XOR16': 3,
  'NOT16': 2, 'DIV16': 3, 'MOD16': 3, 'RND16': 3, 'SIN16': 2, 'COS16': 2,
  'TIME16': 1, 'FRAME16': 1, 'OCLK': 1, 'FPS16': 1, 'RAMH16': 1, 'FONT': 1, 'ROMB': 1,
  'MESHDEF': 5, 'SCENE': 6, 'MESH': 8, 'MSHOW': 0, 'RECT': 4, 'TXCOL': 7,
  'HALT': 0, 'TEXPOLY': 4, 'TEXMESHDEF': 8, 'BILLB': 5, 'FOG': 5,
  'PATCH': 2, 'PTAB': 1, 'COLDEF': 5, 'COLFLOOR': 9, 'COLCEIL': 9, 'COLWALL': 10,
};
const CMDS = Object.keys(ARGS);

function dec2bin(dec) {
  const bin = ((dec << 2) >>> 2).toString(2);
  return bin.padStart(Math.ceil(bin.length / 8) * 8, '0');
}

function hex2bin(hex) {
  return (parseInt(hex, 16).toString(2)).padStart(8, '0');
}

// Port of String.prototype.replaceP + bssembly() from ../src/ide/sketch.js.
function replaceP(str, regex, callback) {
  const arr = str.split(/\s/);
  for (let i = 0; i < arr.length; i++) arr[i] = arr[i].replace(regex, callback);
  return arr.join("\n");
}

export function assembleBssembly(code) {
  if (code === "") return { bits: "", bytes: new Uint8Array(0) };
  code = code.replace(/;.*?$/gm, "");
  code = code.replace(/^\n+/, "").replace(/\n+$/, "");
  code = code.replace(/(?<=^|\s|\n|\(|,)(\d+)([a-zA-Z]\d+)(?=$|\s|\n|\)|,)/ig, (match, p1, p2) => {
    if (p2 === "u16") {
      const major = Math.floor(parseInt(p1) / 256);
      const minor = parseInt(p1) % 256;
      return major + " " + minor;
    }
    return p1;
  });
  code = replaceP(code, /^\d+$/g, (match) => {
    const bin = dec2bin(match);
    return bin.padStart(Math.ceil(bin.length / 8) * 8, '0').match(/.{1,8}/g).join("\n");
  });
  code = replaceP(code, /^[A-Z][0-9A-Z]{1,15}$/gi, (match) => {
    if (CMDS.indexOf(match.toUpperCase()) !== -1) {
      return dec2bin(CMDS.indexOf(match.toUpperCase())).padStart(8, '0');
    }
    return match;
  });
  code = replaceP(code, /^0x(([0-9A-Z]{1,2})+)$/ig, (match, p1) => {
    let res = "";
    for (const str of p1.match(/.{1,2}/gi)) res += hex2bin(str).padStart(8, '0') + "\n";
    return res.slice(0, -1);
  });
  code = code.replace(/\n+/g, "\n");
  let arr = code.split(/\n/);
  const locs = {};
  for (let i = 0; i < arr.length; i++) {
    const numMatch = arr[i].match(/^TO:(-*\d+)$/i);
    if (numMatch) {
      const loc = dec2bin((numMatch[1] - i) + 32768).padStart(16, '0');
      arr[i] = loc.slice(0, 8);
      arr.splice(i + 1, 0, loc.slice(8, 16));
      i++;
    } else if (arr[i].match(/^TO:(.*)$/i)) {
      arr.splice(i + 1, 0, "REMOVE");
      i++;
    }
    if (arr[i].match(/^LOC:(.*)$/i)) {
      const found = arr[i].match(/^LOC:(.*)$/i);
      locs[found[1]] = i;
      arr.splice(i, 1);
      i--;
    }
  }
  for (const anchor of Object.keys(locs)) {
    const i = locs[anchor];
    for (let j = 0; j < arr.length; j++) {
      if (arr[j].match(new RegExp('TO:' + anchor + '$', 'i'))) {
        const diff = i - j;
        const loc = dec2bin(diff + 32768).padStart(16, '0');
        arr[j] = loc.slice(0, 8);
        arr[j + 1] = loc.slice(8, 16);
      }
    }
  }
  arr = arr.filter((a) => a !== "REMOVE");
  const bits = arr.join("\n");
  const flat = bits.replace(/\n/g, "");
  const bytes = new Uint8Array(Math.floor(flat.length / 8));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(flat.slice(i * 8, i * 8 + 8), 2);
  }
  return { bits, bytes };
}

let compilerPromise = null;
function loadCompiler() {
  if (!compilerPromise) {
    compilerPromise = (async () => {
      if (!globalThis.ARGs) globalThis.ARGs = ARGS;
      const parserMod = await import("../src/compiler/parser.js");
      const codegenMod = await import("../src/compiler/codegen.js");
      return { Parser: parserMod.Parser, Bssemblygen: codegenMod.Bssemblygen };
    })();
  }
  return compilerPromise;
}

// Bscript source -> Bssembly text -> binary bytes, like compileBscript() +
// bssembly() in the main page.
export async function assembleBscript(source) {
  const { Parser, Bssemblygen } = await loadCompiler();
  let code = String(source);
  code = code.replace(/;.*?$/gm, "");
  code = code.replace(/^\n+/, "").replace(/\n+$/, "");
  code = code.replace(/(?<=^|\s|\n|\(|,)0x(([0-9A-Z]{1,2})+)(?=$|\s|\n|\)|,)/ig, (match, p1) => {
    let res = "";
    for (const str of p1.match(/.{1,4}/gi)) res += parseInt(str, 16) + " ";
    return res.slice(0, -1);
  });
  const ast = new Parser().parse(code);
  const origLog = console.log;
  let bssemblyText;
  try {
    console.log = () => {};
    bssemblyText = new Bssemblygen().parse(new Parser().parse(code));
  } finally {
    console.log = origLog;
  }
  const assembled = assembleBssembly(bssemblyText);
  return { bssembly: bssemblyText, ...assembled };
}

function raw16(world) {
  if (!Number.isFinite(world)) return 0;
  return clamp(Math.round(world * 256), MIN_COORD, MAX_COORD);
}

function u16(v) {
  return (v & 0xFFFF);
}

function sanitizeTransform(t) {
  const tr = t || {};
  const pos = (v) => clamp(Math.round((Number.isFinite(+v) ? +v : 0) * 256), MIN_COORD, MAX_COORD);
  return {
    x16: pos(tr.x), y16: pos(tr.y), z16: pos(tr.z),
    yaw: (Math.round(+tr.yaw) || 0) & 255,
    pitch: (Math.round(+tr.pitch) || 0) & 255,
    roll: (Math.round(+tr.roll) || 0) & 255,
    scale16: clamp(Math.round((Number.isFinite(+tr.scale) && +tr.scale ? +tr.scale : 1) * 256), 0, 65535),
  };
}

// ----------------------------------------------------------------- textures

function getAssetCore() {
  const core = globalThis.BssAssetCore;
  if (!core || typeof core.buildTexpolyBlock !== "function" || typeof core.buildBsrom !== "function") {
    throw new Error("BssAssetCore texture helpers are not loaded.");
  }
  return core;
}

function texturePaletteRgb(tex) {
  return (tex.palette || []).map((hex) => {
    const c = hexToRgb(hex);
    return [c.r, c.g, c.b];
  });
}

export function encodeTextureBlock(tex) {
  const core = getAssetCore();
  return core.buildTexpolyBlock({
    width: tex.width,
    height: tex.height,
    bpp: tex.bpp,
    palette: texturePaletteRgb(tex),
    pixels: tex.pixels,
    transparentIndex: tex.transparentIndex == null ? null : tex.transparentIndex,
  });
}

// Collect, encode and validate the unique textures referenced by `meshes`.
// Throws a descriptive error for a missing texture, unencodable block, or a
// block that overlaps another referenced block in the same ROM bank.
export function collectTextureBlocks(projectOrTextures, meshes) {
  const textures = Array.isArray(projectOrTextures)
    ? projectOrTextures
    : (projectOrTextures && Array.isArray(projectOrTextures.textures) ? projectOrTextures.textures : []);
  const byId = new Map(textures.map((t) => [t.id, t]));
  const seen = new Set();
  const entries = [];
  for (const mesh of meshes) {
    if (!mesh.textureId || seen.has(mesh.textureId)) continue;
    seen.add(mesh.textureId);
    const tex = byId.get(mesh.textureId);
    if (!tex) throw new Error(`Mesh "${mesh.name}" references missing texture "${mesh.textureId}".`);
    let block;
    try {
      block = encodeTextureBlock(tex);
    } catch (err) {
      throw new Error(`Texture "${tex.name}" cannot be encoded: ${err && err.message ? err.message : String(err)}`);
    }
    const bank = Number(tex.bank);
    const offset = Number(tex.offset);
    if (!Number.isInteger(bank) || bank < 0 || bank > 255) {
      throw new Error(`Texture "${tex.name}" bank ${tex.bank} is outside 0..255.`);
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > 65535) {
      throw new Error(`Texture "${tex.name}" offset ${tex.offset} is outside 0..65535.`);
    }
    const length = block.bytes.length;
    const end = offset + length;
    if (end > 65536) {
      throw new Error(`Texture "${tex.name}" block is ${length} bytes at bank ${bank} offset ${offset}, past the 64 KB bank boundary (end ${end}).`);
    }
    const entry = {
      id: tex.id, name: tex.name, texture: tex,
      bank, offset, length, end,
      blockBytes: block.meta.blockBytes, meta: block.meta, bytes: block.bytes,
    };
    for (const other of entries) {
      if (other.bank === entry.bank && entry.offset < other.end && entry.end > other.offset) {
        throw new Error(`Texture "${entry.name}" (bank ${entry.bank} @ ${entry.offset}..${entry.end}) overlaps "${other.name}" (${other.offset}..${other.end}). Move one of them to a different offset or bank.`);
      }
    }
    entries.push(entry);
  }
  return { entries, totalBytes: entries.reduce((n, e) => n + e.length, 0) };
}

export function packageMeshData(meshes, baseAddress = 0, textures = []) {
  const blocks = collectTextureBlocks(textures, meshes);
  const blockById = new Map(blocks.entries.map((e) => [e.id, e]));
  let cursor = baseAddress;
  const parts = [];
  const table = [];
  for (const mesh of meshes) {
    const enc = encodeMesh(mesh);
    const textured = !!mesh.textureId;
    let uvbytes = null;
    let block = null;
    if (textured) {
      block = blockById.get(mesh.textureId);
      if (!hasUsableUVs(mesh)) {
        throw new Error(`Textured mesh "${mesh.name}" has no usable UV table (${mesh.tris.length} triangle(s) need ${mesh.tris.length * UV_BYTES} UV bytes). Use Box-project UVs in the UV tab or reassign the texture.`);
      }
      uvbytes = encodeUVs(mesh);
    }
    const vaddr = cursor;
    cursor += enc.vbytes.length;
    const taddr = cursor;
    cursor += enc.tbytes.length;
    let uvaddr = null;
    if (textured) {
      uvaddr = cursor;
      cursor += uvbytes.length;
    }
    parts.push(enc.vbytes, enc.tbytes);
    if (uvbytes) parts.push(uvbytes);
    table.push({
      mesh,
      slot: mesh.slot,
      name: mesh.name,
      vaddr, taddr, uvaddr,
      vcount: mesh.verts.length,
      tcount: mesh.tris.length,
      vbytes: enc.vbytes.length,
      tbytes: enc.tbytes.length,
      uvbytes: uvbytes ? uvbytes.length : 0,
      textured,
      texBank: block ? block.bank : null,
      texAddr: block ? block.offset : null,
      textureId: block ? block.id : null,
      textureName: block ? block.name : null,
    });
  }
  const total = cursor - baseAddress;
  const blob = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { blob.set(p, o); o += p.length; }
  const textureBlocks = blocks.entries.map((e) => ({
    id: e.id, name: e.name, bank: e.bank, offset: e.offset,
    length: e.length, end: e.end, blockBytes: e.blockBytes,
    width: e.texture.width, height: e.texture.height, bpp: e.texture.bpp,
  }));
  return { baseAddress, blob, table, endAddress: cursor, totalBytes: total, textureBlocks };
}

export function ramBytesForHeight(ramHeight) {
  return 256 * clamp(Math.round(ramHeight) || 128, 1, 256) / 8;
}

function bmpLine(bytes) {
  return "bmp(1, 8, " + Array.from(bytes).join(", ") + ")";
}

function selectMeshes(project, opts) {
  if (opts && opts.allMeshes === false) {
    return [project.meshes[project.current] || project.meshes[0]];
  }
  return project.meshes.slice();
}

function buildProgram(pkg, project, ramHeight, blobBytes) {
  const cam = project.camera || {};
  const camX = raw16(cam.x), camY = raw16(cam.y), camZ = raw16(cam.z);
  const camYaw = (Math.round(+cam.yaw) || 0) & 255;
  const camPitch = (Math.round(+cam.pitch) || 0) & 255;
  const camFov = clamp(Math.round(+cam.fov) || 60, 20, 140);
  const bg = hexToRgb(cam.bg || "#000000");
  const lines = [];
  lines.push("; Generated by Bssembler Mesh Builder");
  lines.push("; Mesh tables are embedded after EXT in the BMP byte stream.");
  const texBlocks = pkg.textureBlocks || [];
  if (texBlocks.length) {
    lines.push("; Textured meshes need the exported .bsrom imported first:");
    lines.push(";   Bssembler emulator -> Import .bsrom");
    for (const tb of texBlocks) {
      lines.push(";   texture \"" + String(tb.name).replace(/[\r\n]/g, " ") + "\" ("
        + tb.width + "x" + tb.height + " " + tb.bpp + "bpp) at ROM bank " + tb.bank + " offset " + tb.offset);
    }
  }
  lines.push("ramh16(" + ramHeight + ")");
  pkg.table.forEach((row, i) => {
    lines.push("var MV" + i + ":u16 = " + u16(row.vaddr) + "u16");
    lines.push("var MT" + i + ":u16 = " + u16(row.taddr) + "u16");
    lines.push("var MVN" + i + ":u16 = " + row.vcount + "u16");
    lines.push("var MTN" + i + ":u16 = " + row.tcount + "u16");
    if (row.textured) lines.push("var MU" + i + ":u16 = " + u16(row.uvaddr) + "u16");
  });
  pkg.table.forEach((row, i) => {
    if (row.textured) {
      lines.push("texmeshdef(" + row.slot + ", MV" + i + ", MVN" + i + ", MT" + i + ", MTN" + i
        + ", MU" + i + ", " + row.texBank + ", " + row.texAddr + "u16)");
    } else {
      lines.push("meshdef(" + row.slot + ", MV" + i + ", MVN" + i + ", MT" + i + ", MTN" + i + ")");
    }
  });
  lines.push("fps16(30)");
  lines.push("loc:frame");
  lines.push("rgb(" + bg.r + ", " + bg.g + ", " + bg.b + ")");
  lines.push("scene(" + u16(camX) + ", " + u16(camY) + ", " + u16(camZ) + ", " + camYaw + ", " + camPitch + ", " + camFov + ")");
  pkg.table.forEach((row) => {
    const t = sanitizeTransform(row.mesh.transform);
    lines.push("mesh(" + row.slot + ", " + u16(t.x16) + ", " + u16(t.y16) + ", " + u16(t.z16) + ", "
      + t.yaw + ", " + t.pitch + ", " + t.roll + ", " + t.scale16 + ")");
  });
  lines.push("mshow()");
  lines.push("syn()");
  lines.push("jmp(to:frame)");
  lines.push("ext()");
  lines.push(bmpLine(blobBytes));
  return lines.join("\n") + "\n";
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Standalone, runnable Bscript program with the mesh blob embedded after EXT
// and the exact RAM addresses filled in.
export async function buildStandalone(project, opts = {}) {
  const ramHeight = clamp(Math.round(Number(opts.ramHeight) || project.ramHeight || 128), 1, 256);
  const meshes = selectMeshes(project, opts);
  // Pass 1 uses non-zero placeholder addresses: the compiler omits zero-valued
  // variable initialisations, so zero placeholders would shrink the program.
  const placeholderPkg = packageMeshData(meshes, 1, project);
  const blobLen = placeholderPkg.blob.length;
  if (!blobLen) throw new Error("Nothing to export: the mesh has no vertices or triangles.");
  const placeholder = new Uint8Array(blobLen);
  const pass1 = buildProgram(placeholderPkg, project, ramHeight, placeholder);
  const asm1 = await assembleBscript(pass1);
  const dataStart = asm1.bytes.length - blobLen;
  if (dataStart < 0) throw new Error("Could not locate the embedded mesh data.");
  const pkg = packageMeshData(meshes, dataStart, project);
  const program = buildProgram(pkg, project, ramHeight, pkg.blob);
  const asm2 = await assembleBscript(program);
  const measured = asm2.bytes.length - blobLen;
  const verified = measured === dataStart && bytesEqual(asm2.bytes.subarray(dataStart, dataStart + blobLen), pkg.blob);
  return {
    program,
    pkg,
    dataStart,
    ramHeight,
    ramBytes: ramBytesForHeight(ramHeight),
    fits: pkg.endAddress <= ramBytesForHeight(ramHeight),
    programBytes: asm2.bytes.length,
    verified,
    binary: asm2.bytes,
    textureBlocks: pkg.textureBlocks,
  };
}

// Data blob + meshdef lines for pasting into an existing program after EXT.
export function buildSnippet(project, opts = {}) {
  const ramHeight = clamp(Math.round(Number(opts.ramHeight) || project.ramHeight || 128), 1, 256);
  const base = clamp(Math.round(Number(opts.baseAddress) || 0), 0, 65535);
  const meshes = selectMeshes(project, opts);
  const pkg = packageMeshData(meshes, base, project);
  const lines = [];
  lines.push("; --- Mesh Builder data (paste after your program's ext()) ---");
  lines.push("; Data blob starts at RAM address " + base + " (right after EXT, BMP width and height).");
  for (const row of pkg.table) {
    const texNote = row.textured
      ? ", UVs at " + row.uvaddr + " (" + row.uvbytes + " B), texture \"" + String(row.textureName || "").replace(/[\r\n]/g, " ") + "\" in ROM bank " + row.texBank + " offset " + row.texAddr
      : "";
    lines.push("; slot " + row.slot + " \"" + String(row.name).replace(/[\r\n]/g, " ") + "\": "
      + row.vcount + " verts at " + row.vaddr + ", " + row.tcount + " tris at " + row.taddr + texNote);
  }
  if (pkg.textureBlocks.length) {
    lines.push("; Textures need the .bsrom exported from the Export tab imported in Bssembler first:");
    for (const tb of pkg.textureBlocks) {
      lines.push(";   texture \"" + String(tb.name).replace(/[\r\n]/g, " ") + "\" ("
        + tb.width + "x" + tb.height + " " + tb.bpp + "bpp) at ROM bank " + tb.bank + " offset " + tb.offset);
    }
  }
  pkg.table.forEach((row) => {
    if (row.textured) {
      lines.push("texmeshdef(" + row.slot + ", " + u16(row.vaddr) + "u16, " + row.vcount + "u16, "
        + u16(row.taddr) + "u16, " + row.tcount + "u16, " + u16(row.uvaddr) + "u16, "
        + row.texBank + ", " + u16(row.texAddr) + "u16)");
    } else {
      lines.push("meshdef(" + row.slot + ", " + u16(row.vaddr) + "u16, " + row.vcount + "u16, " + u16(row.taddr) + "u16, " + row.tcount + "u16)");
    }
  });
  lines.push("; The data line below must be the last thing in the file (after ext()):");
  lines.push(bmpLine(pkg.blob));
  return {
    text: lines.join("\n") + "\n",
    pkg,
    baseAddress: base,
    ramHeight,
    ramBytes: ramBytesForHeight(ramHeight),
    fits: pkg.endAddress <= ramBytesForHeight(ramHeight),
    textureBlocks: pkg.textureBlocks,
  };
}

// Build a single BSROM 1 text image containing the unique textures referenced
// by the exported meshes, placed at each texture's bank/offset.
export function buildRomImage(project, opts = {}) {
  const meshes = selectMeshes(project, opts);
  const blocks = collectTextureBlocks(project, meshes);
  const entries = blocks.entries.map((e) => ({
    id: e.id, name: e.name, bank: e.bank, offset: e.offset,
    length: e.length, end: e.end, blockBytes: e.blockBytes,
    width: e.texture.width, height: e.texture.height, bpp: e.texture.bpp,
  }));
  if (!blocks.entries.length) {
    return { text: "", empty: true, entries, banks: [], totalBytes: 0, storedBytes: 0, bankCount: 0 };
  }
  const AssetCore = getAssetCore();
  const groups = new Map();
  for (const e of blocks.entries) {
    let group = groups.get(e.bank);
    if (!group) {
      group = { bank: e.bank, end: 0, entries: [], chunks: [] };
      groups.set(e.bank, group);
    }
    group.entries.push(e);
    group.chunks.push({ offset: e.offset, bytes: e.bytes });
    if (e.end > group.end) group.end = e.end;
  }
  const sorted = [...groups.values()].sort((a, b) => a.bank - b.bank);
  const lines = ["BSROM 1", "; Bssembler Mesh Builder ROM image (256 banks x 64 KB)"];
  for (const group of sorted) {
    for (const e of group.entries) {
      lines.push("; bank " + group.bank + " " + e.offset + ".." + e.end + ": texture \""
        + String(e.name).replace(/[\r\n]/g, " ") + "\" " + e.texture.width + "x" + e.texture.height
        + " " + e.texture.bpp + "bpp (" + e.length + " bytes)");
    }
  }
  const banks = [];
  for (const group of sorted) {
    const image = new Uint8Array(group.end);
    for (const chunk of group.chunks) image.set(chunk.bytes, chunk.offset);
    const built = AssetCore.buildBsrom({ bank: group.bank, offset: 0, bytes: image, comment: "" });
    const section = built.text.split(/\r?\n/).filter((line) => line && !/^BSROM\s+1$/i.test(line) && !line.startsWith(";"));
    lines.push(...section);
    banks.push({
      bank: group.bank,
      usedEnd: group.end,
      storedBytes: built.bankLength,
      trimmedTrailingZeros: built.trimmedTrailingZeros,
      entries: group.entries.map((e) => ({ id: e.id, name: e.name, offset: e.offset, end: e.end, length: e.length })),
    });
  }
  return {
    text: lines.join("\n") + "\n",
    empty: false,
    entries,
    banks,
    totalBytes: blocks.totalBytes,
    storedBytes: banks.reduce((n, b) => n + b.storedBytes, 0),
    bankCount: banks.length,
  };
}
