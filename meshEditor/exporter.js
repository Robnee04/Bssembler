// Bscript export for the Mesh Builder.
//
// The Bssembler has no data directive, so mesh tables are embedded the same
// way examples/3d_mesh_demo.bs does it: after EXT, a BMP instruction carries
// raw argument bytes in the binary; the blob starts right after EXT + the
// BMP opcode/width/height (4 bytes total after the EXT opcode? see below).
//
// To make the generated standalone program work out of the box, its exact
// machine size is computed with the real Bscript compiler (../parser.js and
// ../codegen.js) plus a port of the assembler from sketch.js. The first pass
// measures where the embedded blob lands; the second pass writes that address
// into the MESHDEF constants and the result is verified byte-for-byte.

import {
  encodeMesh, clamp, hexToRgb, VERT_BYTES, TRI_BYTES, MIN_COORD, MAX_COORD,
} from "./core.js";

// Must stay in sync with the ARGs table in ../sketch.js (order defines the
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
  'HALT': 0, 'TEXPOLY': 4,
};
const CMDS = Object.keys(ARGS);

function dec2bin(dec) {
  const bin = ((dec << 2) >>> 2).toString(2);
  return bin.padStart(Math.ceil(bin.length / 8) * 8, '0');
}

function hex2bin(hex) {
  return (parseInt(hex, 16).toString(2)).padStart(8, '0');
}

// Port of String.prototype.replaceP + bssembly() from ../sketch.js.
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
  code = replaceP(code, /^[A-Z][0-9A-Z]{1,6}$/gi, (match) => {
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
      const parserMod = await import("../parser.js");
      const codegenMod = await import("../codegen.js");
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

export function packageMeshData(meshes, baseAddress = 0) {
  let cursor = baseAddress;
  const parts = [];
  const table = [];
  for (const mesh of meshes) {
    const enc = encodeMesh(mesh);
    const vaddr = cursor;
    cursor += enc.vbytes.length;
    const taddr = cursor;
    cursor += enc.tbytes.length;
    parts.push(enc.vbytes, enc.tbytes);
    table.push({
      mesh,
      slot: mesh.slot,
      name: mesh.name,
      vaddr, taddr,
      vcount: mesh.verts.length,
      tcount: mesh.tris.length,
      vbytes: enc.vbytes.length,
      tbytes: enc.tbytes.length,
    });
  }
  const total = cursor - baseAddress;
  const blob = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { blob.set(p, o); o += p.length; }
  return { baseAddress, blob, table, endAddress: cursor, totalBytes: total };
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
  lines.push("ramh16(" + ramHeight + ")");
  pkg.table.forEach((row, i) => {
    lines.push("var MV" + i + ":u16 = " + u16(row.vaddr) + "u16");
    lines.push("var MT" + i + ":u16 = " + u16(row.taddr) + "u16");
    lines.push("var MVN" + i + ":u16 = " + row.vcount + "u16");
    lines.push("var MTN" + i + ":u16 = " + row.tcount + "u16");
  });
  pkg.table.forEach((row, i) => {
    lines.push("meshdef(" + row.slot + ", MV" + i + ", MVN" + i + ", MT" + i + ", MTN" + i + ")");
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
  const placeholderPkg = packageMeshData(meshes, 1);
  const blobLen = placeholderPkg.blob.length;
  if (!blobLen) throw new Error("Nothing to export: the mesh has no vertices or triangles.");
  const placeholder = new Uint8Array(blobLen);
  const pass1 = buildProgram(placeholderPkg, project, ramHeight, placeholder);
  const asm1 = await assembleBscript(pass1);
  const dataStart = asm1.bytes.length - blobLen;
  if (dataStart < 0) throw new Error("Could not locate the embedded mesh data.");
  const pkg = packageMeshData(meshes, dataStart);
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
  };
}

// Data blob + meshdef lines for pasting into an existing program after EXT.
export function buildSnippet(project, opts = {}) {
  const ramHeight = clamp(Math.round(Number(opts.ramHeight) || project.ramHeight || 128), 1, 256);
  const base = clamp(Math.round(Number(opts.baseAddress) || 0), 0, 65535);
  const meshes = selectMeshes(project, opts);
  const pkg = packageMeshData(meshes, base);
  const lines = [];
  lines.push("; --- Mesh Builder data (paste after your program's ext()) ---");
  lines.push("; Data blob starts at RAM address " + base + " (right after EXT, BMP width and height).");
  for (const row of pkg.table) {
    lines.push("; slot " + row.slot + " \"" + String(row.name).replace(/[\r\n]/g, " ") + "\": "
      + row.vcount + " verts at " + row.vaddr + ", " + row.tcount + " tris at " + row.taddr);
  }
  pkg.table.forEach((row) => {
    lines.push("meshdef(" + row.slot + ", " + u16(row.vaddr) + "u16, " + row.vcount + "u16, " + u16(row.taddr) + "u16, " + row.tcount + "u16)");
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
  };
}
