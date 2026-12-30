// Pure mesh model helpers for the Mesh Builder: primitives, editing tools,
// validation, binary encoding and OBJ / .bsmesh import-export.
//
// Conventions (matching emulator.js):
//  - Vertex coordinates are stored as raw signed 16-bit Q8.8 integers
//    (256 = 1 world unit, range -32768..32767).
//  - A triangle (a, b, c) is front-facing when viewed from its outside with
//    its outward normal (c - a) x (b - a) pointing outward.
//  - Colors are "#rrggbb" strings.

export const VERT_BYTES = 6;
export const TRI_BYTES = 9;
export const MAX_COORD = 32767;
export const MIN_COORD = -32768;

export const DEFAULT_COLORS = [
  "#ff783c", "#3cb4ff", "#78ff78", "#a078ff",
  "#ffdc50", "#ff50a0", "#50ffe0", "#ffb060",
];

export function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

export function worldToRaw(w) {
  if (!Number.isFinite(w)) return 0;
  return clamp(Math.round(w * 256), MIN_COORD, MAX_COORD);
}

export function rawToWorld(r) {
  return r / 256;
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  const n = m ? parseInt(m[1], 16) : 0xffffff;
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function normalizeHex(hex, fallback = "#ffffff") {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  if (!m) return fallback;
  return "#" + m[1].toLowerCase();
}

export function makeMesh(name = "mesh", slot = 0) {
  return {
    name,
    slot,
    verts: [],
    tris: [],
    visible: true,
    transform: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, scale: 1 },
  };
}

export function cloneMesh(mesh) {
  return {
    name: mesh.name,
    slot: mesh.slot,
    verts: mesh.verts.map((v) => [v[0], v[1], v[2]]),
    tris: mesh.tris.map((t) => ({ a: t.a, b: t.b, c: t.c, color: t.color })),
    visible: mesh.visible !== false,
    transform: { ...mesh.transform },
  };
}

function rawVec(x, y, z) {
  return [worldToRaw(x), worldToRaw(y), worldToRaw(z)];
}

function addTri(mesh, a, b, c, color) {
  mesh.tris.push({ a, b, c, color });
}

// ---------------------------------------------------------------- primitives

export function createCube(size = 1) {
  const h = worldToRaw(size / 2);
  const mesh = makeMesh("cube", 0);
  mesh.verts = [
    [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h],
    [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h],
  ];
  const c = ["#ff783c", "#3cb4ff", "#78ff78", "#a078ff", "#ffdc50", "#ff50a0"];
  // z-, z+, y+, y-, x-, x+ (same layout as examples/3d_mesh_demo.bs)
  addTri(mesh, 0, 1, 2, c[0]); addTri(mesh, 0, 2, 3, c[0]);
  addTri(mesh, 5, 4, 7, c[1]); addTri(mesh, 5, 7, 6, c[1]);
  addTri(mesh, 3, 2, 6, c[2]); addTri(mesh, 3, 6, 7, c[2]);
  addTri(mesh, 4, 5, 1, c[3]); addTri(mesh, 4, 1, 0, c[3]);
  addTri(mesh, 4, 0, 3, c[4]); addTri(mesh, 4, 3, 7, c[4]);
  addTri(mesh, 1, 5, 6, c[5]); addTri(mesh, 1, 6, 2, c[5]);
  return mesh;
}

// Horizontal floor grid on y = 0, facing up (+Y).
export function createGrid(cells = 4, size = 4, colorA = "#8a9a8a", colorB = "#b8c8b8") {
  cells = clamp(Math.round(cells) || 1, 1, 32);
  const mesh = makeMesh("floor", 0);
  const n = cells;
  const half = worldToRaw(size / 2);
  const p = (i) => Math.round(-half + (2 * half * i) / n);
  for (let iz = 0; iz <= n; iz++) {
    for (let ix = 0; ix <= n; ix++) {
      mesh.verts.push([p(ix), 0, p(iz)]);
    }
  }
  const idx = (ix, iz) => iz * (n + 1) + ix;
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const A = idx(ix, iz), B = idx(ix + 1, iz), C = idx(ix + 1, iz + 1), D = idx(ix, iz + 1);
      const col = (ix + iz) % 2 === 0 ? colorA : colorB;
      addTri(mesh, A, B, C, col);
      addTri(mesh, A, C, D, col);
    }
  }
  return mesh;
}

export function createSphere(radius = 0.5, segs = 8, rings = 6, color = "#6fb1ff") {
  segs = clamp(Math.round(segs) || 3, 3, 32);
  rings = clamp(Math.round(rings) || 3, 2, 24);
  const mesh = makeMesh("sphere", 0);
  const r = radius;
  // top pole
  mesh.verts.push(rawVec(0, r, 0));
  const ringStart = [];
  for (let lat = 1; lat < rings; lat++) {
    const theta = Math.PI * lat / rings;
    const y = Math.cos(theta) * r;
    const rr = Math.sin(theta) * r;
    ringStart.push(mesh.verts.length);
    for (let lon = 0; lon < segs; lon++) {
      const phi = 2 * Math.PI * lon / segs;
      mesh.verts.push(rawVec(Math.sin(phi) * rr, y, Math.cos(phi) * rr));
    }
  }
  const south = mesh.verts.length;
  mesh.verts.push(rawVec(0, -r, 0));

  const top = 0;
  const firstRing = ringStart[0];
  for (let lon = 0; lon < segs; lon++) {
    const a = firstRing + lon;
    const b = firstRing + (lon + 1) % segs;
    addTri(mesh, top, a, b, color);
  }
  for (let lat = 0; lat < ringStart.length - 1; lat++) {
    const r0 = ringStart[lat], r1 = ringStart[lat + 1];
    for (let lon = 0; lon < segs; lon++) {
      const a = r0 + lon, b = r0 + (lon + 1) % segs;
      const c = r1 + (lon + 1) % segs, d = r1 + lon;
      addTri(mesh, a, b, c, color);
      addTri(mesh, a, c, d, color);
    }
  }
  const lastRing = ringStart[ringStart.length - 1];
  for (let lon = 0; lon < segs; lon++) {
    const a = lastRing + lon;
    const b = lastRing + (lon + 1) % segs;
    addTri(mesh, a, south, b, color);
  }
  orientOutward(mesh);
  return mesh;
}

export function createCylinder(radius = 0.5, height = 1, segs = 10, color = "#8fd16f") {
  segs = clamp(Math.round(segs) || 3, 3, 32);
  const mesh = makeMesh("cylinder", 0);
  const r = radius, hy = height / 2;
  for (let i = 0; i < segs; i++) {
    const a = 2 * Math.PI * i / segs;
    mesh.verts.push(rawVec(Math.sin(a) * r, hy, Math.cos(a) * r));
  }
  for (let i = 0; i < segs; i++) {
    const a = 2 * Math.PI * i / segs;
    mesh.verts.push(rawVec(Math.sin(a) * r, -hy, Math.cos(a) * r));
  }
  const topC = mesh.verts.length; mesh.verts.push(rawVec(0, hy, 0));
  const botC = mesh.verts.length; mesh.verts.push(rawVec(0, -hy, 0));
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    addTri(mesh, i, j, segs + j, color);
    addTri(mesh, i, segs + j, segs + i, color);
    addTri(mesh, topC, i, j, color);
    addTri(mesh, botC, segs + j, segs + i, color);
  }
  orientOutward(mesh);
  return mesh;
}

export function createCone(radius = 0.5, height = 1, segs = 10, color = "#ffb060") {
  segs = clamp(Math.round(segs) || 3, 3, 32);
  const mesh = makeMesh("cone", 0);
  const r = radius, hy = height / 2;
  for (let i = 0; i < segs; i++) {
    const a = 2 * Math.PI * i / segs;
    mesh.verts.push(rawVec(Math.sin(a) * r, -hy, Math.cos(a) * r));
  }
  const apex = mesh.verts.length; mesh.verts.push(rawVec(0, hy, 0));
  const baseC = mesh.verts.length; mesh.verts.push(rawVec(0, -hy, 0));
  for (let i = 0; i < segs; i++) {
    const j = (i + 1) % segs;
    addTri(mesh, i, apex, j, color);
    addTri(mesh, baseC, j, i, color);
  }
  orientOutward(mesh);
  return mesh;
}

export function createPyramid(size = 1, height = 1, color = "#e08cff") {
  const hy = height / 2;
  const mesh = makeMesh("pyramid", 0);
  mesh.verts = [
    rawVec(-0.5 * size, -hy, -0.5 * size),
    rawVec(0.5 * size, -hy, -0.5 * size),
    rawVec(0.5 * size, -hy, 0.5 * size),
    rawVec(-0.5 * size, -hy, 0.5 * size),
    rawVec(0, hy, 0),
  ];
  addTri(mesh, 0, 1, 2, color); addTri(mesh, 0, 2, 3, color);
  for (let i = 0; i < 4; i++) addTri(mesh, i, 4, (i + 1) % 4, color);
  orientOutward(mesh);
  return mesh;
}

export function createPrism(radius = 0.5, height = 1, sides = 6, color = "#6fd1d1") {
  return createCylinder(radius, height, sides, color);
}

// ------------------------------------------------------------------- editing

export function flipAllWinding(mesh) {
  for (const t of mesh.tris) {
    const tmp = t.b; t.b = t.c; t.c = tmp;
  }
}

function triNormalAndCentroid(mesh, t) {
  const a = mesh.verts[t.a], b = mesh.verts[t.b], c = mesh.verts[t.c];
  if (!a || !b || !c) return null;
  const ux = (b[0] - a[0]) / 256, uy = (b[1] - a[1]) / 256, uz = (b[2] - a[2]) / 256;
  const vx = (c[0] - a[0]) / 256, vy = (c[1] - a[1]) / 256, vz = (c[2] - a[2]) / 256;
  // outward normal = (c - a) x (b - a)
  const nx = vy * uz - vz * uy;
  const ny = vz * ux - vx * uz;
  const nz = vx * uy - vy * ux;
  const cx = (a[0] + b[0] + c[0]) / (3 * 256);
  const cy = (a[1] + b[1] + c[1]) / (3 * 256);
  const cz = (a[2] + b[2] + c[2]) / (3 * 256);
  return { nx, ny, nz, cx, cy, cz, area2: Math.hypot(nx, ny, nz) * 2 };
}

// Heuristic: flip faces whose normal points toward the mesh's vertex centroid.
// Works well for closed convex-ish shapes; a flat plane is left untouched.
export function orientOutward(mesh) {
  if (!mesh.verts.length) return 0;
  let mx = 0, my = 0, mz = 0;
  for (const v of mesh.verts) { mx += v[0]; my += v[1]; mz += v[2]; }
  mx /= mesh.verts.length * 256; my /= mesh.verts.length * 256; mz /= mesh.verts.length * 256;
  let flipped = 0;
  for (const t of mesh.tris) {
    const info = triNormalAndCentroid(mesh, t);
    if (!info || info.area2 < 1e-9) continue;
    const dx = info.cx - mx, dy = info.cy - my, dz = info.cz - mz;
    if (info.nx * dx + info.ny * dy + info.nz * dz < -1e-6) {
      const tmp = t.b; t.b = t.c; t.c = tmp;
      flipped++;
    }
  }
  return flipped;
}

export function centerMesh(mesh) {
  if (!mesh.verts.length) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const v of mesh.verts) {
    minX = Math.min(minX, v[0]); maxX = Math.max(maxX, v[0]);
    minY = Math.min(minY, v[1]); maxY = Math.max(maxY, v[1]);
    minZ = Math.min(minZ, v[2]); maxZ = Math.max(maxZ, v[2]);
  }
  const cx = Math.round((minX + maxX) / 2), cy = Math.round((minY + maxY) / 2), cz = Math.round((minZ + maxZ) / 2);
  for (const v of mesh.verts) {
    v[0] = clamp(v[0] - cx, MIN_COORD, MAX_COORD);
    v[1] = clamp(v[1] - cy, MIN_COORD, MAX_COORD);
    v[2] = clamp(v[2] - cz, MIN_COORD, MAX_COORD);
  }
}

export function scaleMesh(mesh, factor) {
  if (!Number.isFinite(factor) || factor === 0) return;
  for (const v of mesh.verts) {
    v[0] = clamp(Math.round(v[0] * factor), MIN_COORD, MAX_COORD);
    v[1] = clamp(Math.round(v[1] * factor), MIN_COORD, MAX_COORD);
    v[2] = clamp(Math.round(v[2] * factor), MIN_COORD, MAX_COORD);
  }
}

export function mergeVertices(mesh) {
  const map = new Map();
  const remap = new Array(mesh.verts.length);
  const out = [];
  for (let i = 0; i < mesh.verts.length; i++) {
    const v = mesh.verts[i];
    const key = v[0] + "," + v[1] + "," + v[2];
    let ni = map.get(key);
    if (ni === undefined) {
      ni = out.length;
      map.set(key, ni);
      out.push([v[0], v[1], v[2]]);
    }
    remap[i] = ni;
  }
  const removed = mesh.verts.length - out.length;
  mesh.verts = out;
  for (const t of mesh.tris) {
    t.a = remap[t.a]; t.b = remap[t.b]; t.c = remap[t.c];
  }
  return removed;
}

export function deleteVertex(mesh, index) {
  if (index < 0 || index >= mesh.verts.length) return;
  mesh.verts.splice(index, 1);
  const tris = [];
  for (const t of mesh.tris) {
    if (t.a === index || t.b === index || t.c === index) continue;
    if (t.a > index) t.a--;
    if (t.b > index) t.b--;
    if (t.c > index) t.c--;
    tris.push(t);
  }
  mesh.tris = tris;
}

// ----------------------------------------------------------------- validation

export function validateMesh(mesh) {
  const issues = [];
  const vcount = mesh.verts.length;
  const tcount = mesh.tris.length;
  const add = (level, msg) => issues.push({ level, msg });
  if (vcount > 65535) add("error", `Vertex count ${vcount} exceeds 65535.`);
  if (tcount > 65535) add("error", `Triangle count ${tcount} exceeds 65535.`);
  let clamped = 0;
  for (const v of mesh.verts) {
    for (let k = 0; k < 3; k++) if (v[k] < MIN_COORD || v[k] > MAX_COORD) clamped++;
  }
  if (clamped) add("error", `${clamped} vertex coordinate(s) outside the signed 16-bit Q8.8 range.`);
  let badIdx = 0, dupIdx = 0, degenerate = 0, inward = 0;
  let mx = 0, my = 0, mz = 0;
  if (vcount) {
    for (const v of mesh.verts) { mx += v[0]; my += v[1]; mz += v[2]; }
    mx /= vcount * 256; my /= vcount * 256; mz /= vcount * 256;
  }
  for (const t of mesh.tris) {
    if (t.a < 0 || t.b < 0 || t.c < 0 || t.a >= vcount || t.b >= vcount || t.c >= vcount) { badIdx++; continue; }
    if (t.a === t.b || t.b === t.c || t.a === t.c) { dupIdx++; continue; }
    const info = triNormalAndCentroid(mesh, t);
    if (!info || info.area2 < 1e-7) { degenerate++; continue; }
    const dx = info.cx - mx, dy = info.cy - my, dz = info.cz - mz;
    const facing = info.nx * dx + info.ny * dy + info.nz * dz;
    if (facing < -1e-6) inward++;
  }
  if (badIdx) add("error", `${badIdx} triangle(s) reference a vertex index that does not exist (skipped by MESH).`);
  if (dupIdx) add("warn", `${dupIdx} triangle(s) repeat a vertex index and have no area.`);
  if (degenerate) add("warn", `${degenerate} degenerate triangle(s) with zero area.`);
  if (inward) add("warn", `${inward} triangle(s) appear wound inward (heuristic: normal points toward the mesh centre); they will be culled when seen from outside. Use "Fix winding".`);
  const bytes = vcount * VERT_BYTES + tcount * TRI_BYTES;
  return { issues, stats: { vcount, tcount, bytes, inward } };
}

// ------------------------------------------------------------------- encoding

function writeU16LE(buf, offset, value) {
  buf[offset] = value & 255;
  buf[offset + 1] = (value >> 8) & 255;
}

export function encodeMesh(mesh) {
  const vcount = mesh.verts.length;
  const tcount = mesh.tris.length;
  const vbytes = new Uint8Array(vcount * VERT_BYTES);
  for (let i = 0; i < vcount; i++) {
    const v = mesh.verts[i];
    for (let k = 0; k < 3; k++) {
      const raw = clamp(Math.round(v[k]) | 0, MIN_COORD, MAX_COORD) & 0xFFFF;
      writeU16LE(vbytes, i * VERT_BYTES + k * 2, raw);
    }
  }
  const tbytes = new Uint8Array(tcount * TRI_BYTES);
  for (let i = 0; i < tcount; i++) {
    const t = mesh.tris[i];
    const o = i * TRI_BYTES;
    writeU16LE(tbytes, o, clamp(t.a | 0, 0, 65535));
    writeU16LE(tbytes, o + 2, clamp(t.b | 0, 0, 65535));
    writeU16LE(tbytes, o + 4, clamp(t.c | 0, 0, 65535));
    const rgb = hexToRgb(t.color);
    tbytes[o + 6] = rgb.r;
    tbytes[o + 7] = rgb.g;
    tbytes[o + 8] = rgb.b;
  }
  return { vbytes, tbytes };
}

export function meshByteSize(mesh) {
  return mesh.verts.length * VERT_BYTES + mesh.tris.length * TRI_BYTES;
}

// ----------------------------------------------------------------------- OBJ

export function parseObj(text, defaultColor = "#ffb060") {
  const verts = [];
  const tris = [];
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const parts = s.split(/\s+/);
    const tag = parts[0];
    if (tag === "v" && parts.length >= 4) {
      verts.push([
        worldToRaw(parseFloat(parts[1])),
        worldToRaw(parseFloat(parts[2])),
        worldToRaw(parseFloat(parts[3])),
      ]);
    } else if (tag === "f" && parts.length >= 4) {
      const idx = [];
      for (let i = 1; i < parts.length; i++) {
        const tok = parts[i].split("/")[0];
        let n = parseInt(tok, 10);
        if (!Number.isFinite(n) || n === 0) continue;
        n = n < 0 ? verts.length + n : n - 1;
        idx.push(n);
      }
      for (let i = 1; i + 1 < idx.length; i++) {
        tris.push({ a: idx[0], b: idx[i], c: idx[i + 1], color: defaultColor });
      }
    }
  }
  const mesh = makeMesh("imported", 0);
  mesh.verts = verts;
  mesh.tris = tris;
  return mesh;
}

export function exportObj(mesh) {
  const lines = ["# Bssembler Mesh Builder OBJ export"];
  for (const v of mesh.verts) {
    lines.push(`v ${(v[0] / 256).toFixed(4)} ${(v[1] / 256).toFixed(4)} ${(v[2] / 256).toFixed(4)}`);
  }
  for (const t of mesh.tris) {
    lines.push(`f ${t.a + 1} ${t.b + 1} ${t.c + 1}`);
  }
  return lines.join("\n") + "\n";
}

// --------------------------------------------------------------- project JSON

export function newProject(ramHeight = 128) {
  const mesh = createCube(1);
  mesh.name = "cube";
  mesh.slot = 0;
  return {
    version: 1,
    ramHeight,
    camera: { x: 0, y: 1.2, z: -2.8, yaw: 0, pitch: -18, fov: 60, bg: "#5a96e6" },
    current: 0,
    meshes: [mesh],
  };
}

export function normalizeProject(raw) {
  if (!raw || typeof raw !== "object") return newProject();
  const proj = newProject();
  proj.ramHeight = clamp(Math.round(Number(raw.ramHeight) || 128), 1, 256);
  if (raw.camera && typeof raw.camera === "object") {
    const c = raw.camera;
    let pitch = Math.round(+c.pitch) || 0;
    if (pitch > 127) pitch -= 256; // accept unsigned byte form (e.g. 235 = -21)
    proj.camera = {
      x: Number.isFinite(+c.x) ? +c.x : 0,
      y: Number.isFinite(+c.y) ? +c.y : 1.2,
      z: Number.isFinite(+c.z) ? +c.z : -2.8,
      yaw: (Math.round(+c.yaw) || 0) & 255,
      pitch: clamp(pitch, -64, 64),
      fov: clamp(Math.round(+c.fov) || 60, 20, 140),
      bg: normalizeHex(c.bg, "#5a96e6"),
    };
  }
  if (Array.isArray(raw.meshes) && raw.meshes.length) {
    proj.meshes = raw.meshes.map((m, i) => {
      const mesh = makeMesh(String(m.name || ("mesh" + i)), clamp(Math.round(+m.slot) || 0, 0, 15));
      if (Array.isArray(m.verts)) {
        mesh.verts = m.verts.map((v) => [
          clamp(Math.round(+v[0]) || 0, MIN_COORD, MAX_COORD),
          clamp(Math.round(+v[1]) || 0, MIN_COORD, MAX_COORD),
          clamp(Math.round(+v[2]) || 0, MIN_COORD, MAX_COORD),
        ]);
      }
      if (Array.isArray(m.tris)) {
        mesh.tris = m.tris.map((t) => ({
          a: Math.round(+t.a) || 0,
          b: Math.round(+t.b) || 0,
          c: Math.round(+t.c) || 0,
          color: normalizeHex(t.color, "#ffffff"),
        }));
      }
      mesh.visible = m.visible !== false;
      const tr = m.transform || {};
      mesh.transform = {
        x: Number.isFinite(+tr.x) ? +tr.x : 0,
        y: Number.isFinite(+tr.y) ? +tr.y : 0,
        z: Number.isFinite(+tr.z) ? +tr.z : 0,
        yaw: (Math.round(+tr.yaw) || 0) & 255,
        pitch: (Math.round(+tr.pitch) || 0) & 255,
        roll: (Math.round(+tr.roll) || 0) & 255,
        scale: Number.isFinite(+tr.scale) && +tr.scale !== 0 ? +tr.scale : 1,
      };
      return mesh;
    });
    proj.current = clamp(Math.round(+raw.current) || 0, 0, proj.meshes.length - 1);
  }
  return proj;
}
