// Mesh Builder application logic.

import {
  R3D, SoftwareRenderer, decodeMesh, hexToRgb, objectWorldMatrix,
} from "./renderer.js";
import {
  clamp, worldToRaw, normalizeHex,
  createCube, createGrid, createSphere, createCylinder, createCone, createPyramid, createPrism,
  flipAllWinding, orientOutward, centerMesh, scaleMesh, mergeVertices, deleteVertex,
  validateMesh, meshByteSize, parseObj, exportObj, newProject, normalizeProject, cloneMesh, makeMesh,
} from "./core.js";
import { buildStandalone, buildSnippet, ramBytesForHeight } from "./exporter.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const PROJECT_KEY = "meshBuilder.project.v1";
const UI_KEY = "meshBuilder.ui.v1";

// ------------------------------------------------------------------- state

let project;
try {
  const stored = localStorage.getItem(PROJECT_KEY);
  project = stored ? normalizeProject(JSON.parse(stored)) : newProject();
} catch (e) {
  project = newProject();
}

const ui = Object.assign(
  { tab: "verts", wire: true, culled: true, grid: true, axes: true, verts: true, spin: false },
  (() => { try { return JSON.parse(localStorage.getItem(UI_KEY) || "{}"); } catch (e) { return {}; } })()
);

let selectedVertex = null;
let selectedTri = null;
let spinOffset = 0;
let currentAnalysis = null;
let dragging = null;
let cameraDrag = null;
let viewportHovered = false;
let exportResult = null;
let exportText = "";
let exportSeq = 0;
let exportTimer = null;
let refreshTimer = null;
let saveTimer = null;

const currentMesh = () => project.meshes[clamp(project.current, 0, project.meshes.length - 1)];

// ---------------------------------------------------------------- renderer

const renderer = new SoftwareRenderer();
const presentCanvas = document.createElement("canvas");
presentCanvas.width = 256;
presentCanvas.height = 256;
const presentCtx = presentCanvas.getContext("2d");
const viewCanvas = $("view");
const viewCtx = viewCanvas.getContext("2d");
const overlay = $("overlay");
const octx = overlay.getContext("2d");
const OVERLAY_SCALE = 2; // overlay logical coordinate space is 256x256, backing store 512x512

function renderTransform(mesh) {
  const t = mesh.transform;
  let yaw = (Math.round(t.yaw) || 0) & 255;
  if (ui.spin && mesh === currentMesh()) yaw = (yaw + Math.round(spinOffset)) & 255;
  return {
    x16: worldToRaw(t.x), y16: worldToRaw(t.y), z16: worldToRaw(t.z),
    yaw,
    pitch: (Math.round(t.pitch) || 0) & 255,
    roll: (Math.round(t.roll) || 0) & 255,
    scale16: clamp(Math.round((Number.isFinite(t.scale) && t.scale ? t.scale : 1) * 256), 0, 65535),
  };
}

let dirty = true;
let rafId = 0;
let frameRunning = false;
let lastFrameTime = 0;

const CAM_LIMIT = 127.99;
const CAMERA_DEFAULT = { x: 0, y: 1.2, z: -2.8, yaw: 0, pitch: -18, fov: 60, bg: "#5a96e6" };
const heldKeys = new Set();
const camKeyAcc = { yaw: 0, pitch: 0, fov: 0 };
const camWheelAcc = { fov: 0 };
const CAMERA_MOVE_KEYS = new Set([
  "KeyW", "KeyS", "KeyA", "KeyD", "KeyQ", "KeyE",
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "BracketLeft", "BracketRight", "Minus", "Equal",
]);

function ensureLoop() {
  if (!rafId && !frameRunning) rafId = requestAnimationFrame(frame);
}

function markDirty() {
  dirty = true;
  ensureLoop();
}

function needsContinuousLoop() {
  return ui.spin || isCameraKeyActive();
}

function frame(now) {
  frameRunning = true;
  rafId = 0;
  const dt = lastFrameTime ? Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000)) : 0;
  lastFrameTime = now;
  if (ui.spin) {
    // Hold the preview rotation still while a vertex or the camera is dragged.
    if (!dragging && !cameraDrag) spinOffset = (now * 0.045) % 256;
    dirty = true;
  }
  updateCameraFromKeys(dt);
  if (dirty) {
    dirty = false;
    drawScene();
  }
  frameRunning = false;
  if (needsContinuousLoop() && !rafId) rafId = requestAnimationFrame(frame);
  else if (!needsContinuousLoop()) lastFrameTime = 0;
}

// ---------------------------------------------------------- camera controls

function cameraBasis(yawByte, pitchSigned) {
  const yaw = (yawByte & 255) / 256 * Math.PI * 2;
  const pitch = clamp(pitchSigned | 0, -64, 64) / 256 * Math.PI * 2;
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  return {
    forward: { x: cp * sy, y: sp, z: cp * cy },
    right: { x: cy, y: 0, z: -sy },
    up: { x: -sp * sy, y: cp, z: -sp * cy },
  };
}

function vertexWorldPosition(mesh, index) {
  const v = mesh.verts[index];
  if (!v) return null;
  const m = objectWorldMatrix(renderTransform(mesh));
  const lx = v[0] / 256, ly = v[1] / 256, lz = v[2] / 256;
  return {
    x: m.m00 * lx + m.m01 * ly + m.m02 * lz + m.ox,
    y: m.m10 * lx + m.m11 * ly + m.m12 * lz + m.oy,
    z: m.m20 * lx + m.m21 * ly + m.m22 * lz + m.oz,
  };
}

// Point the orbit/zoom controls pivot around: selected vertex, else the
// current mesh's origin (usually world origin).
function getViewportPivot() {
  const mesh = currentMesh();
  if (selectedVertex !== null && mesh.verts[selectedVertex]) {
    const p = vertexWorldPosition(mesh, selectedVertex);
    if (p) return p;
  }
  const t = mesh.transform;
  return {
    x: clamp(Number.isFinite(+t.x) ? +t.x : 0, -CAM_LIMIT, CAM_LIMIT),
    y: clamp(Number.isFinite(+t.y) ? +t.y : 0, -CAM_LIMIT, CAM_LIMIT),
    z: clamp(Number.isFinite(+t.z) ? +t.z : 0, -CAM_LIMIT, CAM_LIMIT),
  };
}

function resetCamera() {
  project.camera = { ...CAMERA_DEFAULT };
  syncCameraControls();
  markDirty();
  scheduleSave();
  scheduleRefreshPanels();
}

function frameCurrentMesh() {
  const mesh = currentMesh();
  if (!mesh.verts.length) { setTemporaryStatus("Current mesh has no vertices to frame."); return; }
  const cam = project.camera;
  const m = objectWorldMatrix(renderTransform(mesh));
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const v of mesh.verts) {
    const lx = v[0] / 256, ly = v[1] / 256, lz = v[2] / 256;
    const x = m.m00 * lx + m.m01 * ly + m.m02 * lz + m.ox;
    const y = m.m10 * lx + m.m11 * ly + m.m12 * lz + m.oy;
    const z = m.m20 * lx + m.m21 * ly + m.m22 * lz + m.oz;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  let radius = 0;
  for (const v of mesh.verts) {
    const lx = v[0] / 256, ly = v[1] / 256, lz = v[2] / 256;
    const x = m.m00 * lx + m.m01 * ly + m.m02 * lz + m.ox - cx;
    const y = m.m10 * lx + m.m11 * ly + m.m12 * lz + m.oy - cy;
    const z = m.m20 * lx + m.m21 * ly + m.m22 * lz + m.oz - cz;
    radius = Math.max(radius, Math.hypot(x, y, z));
  }
  if (radius < 0.01) radius = 0.25;
  const fov = clamp(Math.round(+cam.fov) || 60, 20, 140);
  const dist = clamp(radius / Math.sin(fov * Math.PI / 360) * 1.2, 0.2, 300);
  const f = cameraBasis(cam.yaw, cam.pitch).forward;
  cam.x = clamp(cx - f.x * dist, -CAM_LIMIT, CAM_LIMIT);
  cam.y = clamp(cy - f.y * dist, -CAM_LIMIT, CAM_LIMIT);
  cam.z = clamp(cz - f.z * dist, -CAM_LIMIT, CAM_LIMIT);
  cameraInteractiveChanged();
  setTemporaryStatus(`Framed "${mesh.name}" (${mesh.verts.length} verts).`);
}

// Lightweight live update while the camera is being navigated with keys or
// mouse: redraw immediately, debounce saving and recompiling the export.
function cameraInteractiveChanged() {
  syncCameraControls();
  markDirty();
  scheduleSave();
  scheduleRefreshPanels();
}

function modifierFactor() {
  const shift = heldKeys.has("ShiftLeft") || heldKeys.has("ShiftRight");
  const alt = heldKeys.has("AltLeft") || heldKeys.has("AltRight");
  return shift ? 3.5 : (alt ? 0.25 : 1);
}

function isCameraKeyActive() {
  for (const k of heldKeys) if (CAMERA_MOVE_KEYS.has(k)) return true;
  return false;
}

function updateCameraFromKeys(dt) {
  if (dt <= 0 || !isCameraKeyActive()) return false;
  const cam = project.camera;
  const mod = modifierFactor();
  const basis = cameraBasis(cam.yaw, cam.pitch);
  let changed = false;

  let mx = 0, my = 0, mz = 0;
  if (heldKeys.has("KeyW")) { mx += basis.forward.x; my += basis.forward.y; mz += basis.forward.z; }
  if (heldKeys.has("KeyS")) { mx -= basis.forward.x; my -= basis.forward.y; mz -= basis.forward.z; }
  if (heldKeys.has("KeyD")) { mx += basis.right.x; mz += basis.right.z; }
  if (heldKeys.has("KeyA")) { mx -= basis.right.x; mz -= basis.right.z; }
  if (heldKeys.has("KeyE")) my += 1;
  if (heldKeys.has("KeyQ")) my -= 1;
  const len = Math.hypot(mx, my, mz);
  if (len > 1e-9) {
    const step = 3 * mod * dt / len;
    cam.x = clamp(cam.x + mx * step, -CAM_LIMIT, CAM_LIMIT);
    cam.y = clamp(cam.y + my * step, -CAM_LIMIT, CAM_LIMIT);
    cam.z = clamp(cam.z + mz * step, -CAM_LIMIT, CAM_LIMIT);
    changed = true;
  }

  const yawDir = (heldKeys.has("ArrowRight") ? 1 : 0) - (heldKeys.has("ArrowLeft") ? 1 : 0);
  const pitchDir = (heldKeys.has("ArrowUp") ? 1 : 0) - (heldKeys.has("ArrowDown") ? 1 : 0);
  const fovDir = ((heldKeys.has("BracketRight") || heldKeys.has("Equal")) ? 1 : 0)
    - ((heldKeys.has("BracketLeft") || heldKeys.has("Minus")) ? 1 : 0);
  camKeyAcc.yaw += yawDir * 64 * mod * dt;
  camKeyAcc.pitch += pitchDir * 42 * mod * dt;
  camKeyAcc.fov += fovDir * 30 * mod * dt;

  const dYaw = Math.trunc(camKeyAcc.yaw);
  if (dYaw) { camKeyAcc.yaw -= dYaw; cam.yaw = (cam.yaw + dYaw) & 255; changed = true; }
  const dPitch = Math.trunc(camKeyAcc.pitch);
  if (dPitch) {
    camKeyAcc.pitch -= dPitch;
    const np = clamp(cam.pitch + dPitch, -64, 64);
    if (np !== cam.pitch) { cam.pitch = np; changed = true; }
  }
  const dFov = Math.trunc(camKeyAcc.fov);
  if (dFov) {
    camKeyAcc.fov -= dFov;
    const nf = clamp(cam.fov + dFov, 20, 140);
    if (nf !== cam.fov) { cam.fov = nf; changed = true; }
  }
  if (changed) cameraInteractiveChanged();
  return changed;
}

function syncCameraControls() {
  const cam = project.camera;
  const r3 = (v) => Math.round((+v || 0) * 1000) / 1000;
  $("cam-x").value = r3(cam.x);
  $("cam-y").value = r3(cam.y);
  $("cam-z").value = r3(cam.z);
  $("cam-yaw").value = cam.yaw & 255;
  $("cam-yaw-out").textContent = String(cam.yaw & 255);
  $("cam-pitch").value = cam.pitch;
  $("cam-pitch-out").textContent = String(cam.pitch);
  $("cam-fov").value = cam.fov;
  $("cam-fov-out").textContent = String(cam.fov);
  $("cam-bg").value = cam.bg;
}

function drawScene() {
  const cam = project.camera;
  renderer.setCameraFromWorld(cam);
  const bg = hexToRgb(cam.bg);
  renderer.beginScene(bg.r, bg.g, bg.b);

  const analyses = [];
  let currentDecoded = null;
  let currentAnalysisLocal = null;
  for (const mesh of project.meshes) {
    if (!mesh.visible) { analyses.push(null); continue; }
    const dec = decodeMesh(mesh);
    const tr = renderTransform(mesh);
    renderer.drawMesh(dec, tr);
    analyses.push({ mesh, tr, analysis: renderer.analyzeMesh(dec, tr) });
    if (mesh === currentMesh()) {
      currentDecoded = dec;
      currentAnalysisLocal = analyses[analyses.length - 1].analysis;
    }
  }
  currentAnalysis = currentAnalysisLocal;

  // present software framebuffer
  presentCtx.putImageData(renderer.image, 0, 0);
  viewCtx.imageSmoothingEnabled = false;
  viewCtx.drawImage(presentCanvas, 0, 0, 256, 256, 0, 0, 512, 512);

  // overlay
  octx.setTransform(OVERLAY_SCALE, 0, 0, OVERLAY_SCALE, 0, 0);
  octx.clearRect(0, 0, 256, 256);
  octx.lineJoin = "round";
  octx.lineCap = "round";

  if (ui.grid) {
    octx.strokeStyle = "rgba(255,255,255,0.13)";
    octx.lineWidth = 0.6;
    octx.beginPath();
    for (let i = -5; i <= 5; i++) {
      const a1 = renderer.projectWorld(i, 0, -5), a2 = renderer.projectWorld(i, 0, 5);
      const b1 = renderer.projectWorld(-5, 0, i), b2 = renderer.projectWorld(5, 0, i);
      if (a1 && a2) { octx.moveTo(a1.x, a1.y); octx.lineTo(a2.x, a2.y); }
      if (b1 && b2) { octx.moveTo(b1.x, b1.y); octx.lineTo(b2.x, b2.y); }
    }
    octx.stroke();
  }

  if (ui.axes) {
    const o = renderer.projectWorld(0, 0, 0);
    if (o) {
      const axes = [
        [renderer.projectWorld(1, 0, 0), "#ff6b6b"],
        [renderer.projectWorld(0, 1, 0), "#7dff9b"],
        [renderer.projectWorld(0, 0, 1), "#6bb8ff"],
      ];
      octx.lineWidth = 1.2;
      for (const [p, col] of axes) {
        if (!p) continue;
        octx.strokeStyle = col;
        octx.beginPath();
        octx.moveTo(o.x, o.y);
        octx.lineTo(p.x, p.y);
        octx.stroke();
      }
    }
  }

  // wireframe + culled faces for every visible mesh
  if (ui.wire || ui.culled) {
    for (const item of analyses) {
      if (!item) continue;
      const { analysis, mesh } = item;
      for (let ti = 0; ti < analysis.tris.length; ti++) {
        const tri = analysis.tris[ti];
        if (tri.status === "invalid") continue;
        const [pa, pb, pc] = tri.pts;
        if (!pa || !pb || !pc) continue;
        if (tri.status === "culled") {
          if (!ui.culled) continue;
          // Only call attention to culled faces that are not hidden behind
          // already-drawn front geometry (the overlay has no depth buffer).
          const cxs = Math.floor((pa.x + pb.x + pc.x) / 3);
          const cys = Math.floor((pa.y + pb.y + pc.y) / 3);
          if (cxs >= 0 && cxs < 256 && cys >= 0 && cys < 256) {
            const iz = (1 / pa.viewZ + 1 / pb.viewZ + 1 / pc.viewZ) / 3;
            if (renderer.depth[cys * 256 + cxs] > iz + 1e-9) continue;
          }
          octx.fillStyle = "rgba(255,70,70,0.34)";
          octx.beginPath();
          octx.moveTo(pa.x, pa.y); octx.lineTo(pb.x, pb.y); octx.lineTo(pc.x, pc.y);
          octx.closePath();
          octx.fill();
          octx.strokeStyle = "rgba(255,110,110,0.9)";
          octx.lineWidth = 0.7;
          octx.stroke();
        } else if (ui.wire) {
          octx.strokeStyle = tri.status === "front" ? "rgba(255,255,255,0.38)" : "rgba(255,255,255,0.16)";
          octx.lineWidth = 0.45;
          octx.beginPath();
          octx.moveTo(pa.x, pa.y); octx.lineTo(pb.x, pb.y); octx.lineTo(pc.x, pc.y);
          octx.closePath();
          octx.stroke();
        }
        if (mesh === currentMesh() && selectedTri === ti) {
          octx.strokeStyle = "#4ff0ff";
          octx.lineWidth = 1.1;
          octx.beginPath();
          octx.moveTo(pa.x, pa.y); octx.lineTo(pb.x, pb.y); octx.lineTo(pc.x, pc.y);
          octx.closePath();
          octx.stroke();
        }
      }
    }
  } else if (selectedTri !== null && currentAnalysis && currentAnalysis.tris[selectedTri]) {
    const tri = currentAnalysis.tris[selectedTri];
    const [pa, pb, pc] = tri.pts || [];
    if (pa && pb && pc) {
      octx.strokeStyle = "#4ff0ff";
      octx.lineWidth = 1.1;
      octx.beginPath();
      octx.moveTo(pa.x, pa.y); octx.lineTo(pb.x, pb.y); octx.lineTo(pc.x, pc.y);
      octx.closePath();
      octx.stroke();
    }
  }

  if (ui.verts && currentAnalysis) {
    const pts = currentAnalysis.points;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!p.ok) continue;
      const sel = i === selectedVertex;
      octx.beginPath();
      octx.arc(p.x, p.y, sel ? 3 : 1.7, 0, Math.PI * 2);
      octx.fillStyle = sel ? "#ffd84a" : "#9bd0ff";
      octx.fill();
      octx.lineWidth = 0.7;
      octx.strokeStyle = sel ? "#1b1b1b" : "rgba(10,16,24,0.85)";
      octx.stroke();
      if (sel) {
        octx.font = "6px ui-monospace, Consolas, monospace";
        octx.fillStyle = "#ffe98a";
        octx.fillText("v" + i, p.x + 4, p.y - 3);
      }
    }
  }
}

// -------------------------------------------------------------- persistence

function serializableProject() {
  return {
    version: 1,
    ramHeight: project.ramHeight,
    camera: project.camera,
    current: project.current,
    meshes: project.meshes.map((m) => ({
      name: m.name, slot: m.slot, visible: m.visible !== false,
      transform: m.transform, verts: m.verts, tris: m.tris,
    })),
  };
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(PROJECT_KEY, JSON.stringify(serializableProject())); } catch (e) { /* ignore */ }
    try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch (e) { /* ignore */ }
  }, 250);
}

// Called after any model/camera/transform edit.
function touch(opts = {}) {
  markDirty();
  scheduleSave();
  if (opts.structural) {
    rebuildMeshList();
    rebuildVertexList();
    rebuildTriangleList();
    syncMeshCard();
  }
  if (opts.counts !== false) updateCountsAndStatus();
  scheduleRefreshPanels();
}

function scheduleRefreshPanels() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    renderCheckPanel();
    scheduleExport(0);
  }, 220);
}

// -------------------------------------------------------------- formatting

function fmtWorld(raw) {
  // 3 decimals round-trips exactly to the same Q8.8 integer (max error 0.128).
  const v = Math.round((raw / 256) * 1000) / 1000;
  return String(v);
}

function setTemporaryStatus(msg) {
  const el = $("status");
  el.textContent = msg;
  clearTimeout(setTemporaryStatus._t);
  setTemporaryStatus._t = setTimeout(updateCountsAndStatus, 2500);
}

function uniqueName(base) {
  const names = new Set(project.meshes.map((m) => m.name));
  if (!names.has(base)) return base;
  for (let i = 2; i < 999; i++) {
    const n = base + i;
    if (!names.has(n)) return n;
  }
  return base + Date.now();
}

function nextFreeSlot() {
  const used = new Set(project.meshes.map((m) => m.slot));
  for (let s = 0; s < 16; s++) if (!used.has(s)) return s;
  return -1;
}

// ------------------------------------------------------------- mesh list UI

function rebuildMeshList() {
  const box = $("mesh-list");
  box.innerHTML = project.meshes.map((m, i) => `
    <button class="mesh-item ${i === project.current ? "active" : ""} ${m.visible === false ? "offscreen" : ""}" data-mesh="${i}" title="slot ${m.slot} · ${m.verts.length} verts · ${m.tris.length} tris">
      <span class="slot">${m.slot}</span>
      <span class="m-name">${esc(m.name || "mesh")}</span>
      <span class="m-counts">${m.verts.length}v ${m.tris.length}t</span>
    </button>`).join("");
}

function syncMeshCard() {
  const m = currentMesh();
  $("mesh-name").value = m.name;
  $("mesh-slot").value = m.slot;
  $("mesh-visible").checked = m.visible !== false;
}

// ------------------------------------------------------------- vertex table

function rebuildVertexList() {
  const m = currentMesh();
  const rows = m.verts.map((v, i) => `
    <tr data-index="${i}" class="${i === selectedVertex ? "selected" : ""}">
      <td class="num">${i}</td>
      <td><input type="number" step="0.25" data-axis="0" value="${fmtWorld(v[0])}"></td>
      <td><input type="number" step="0.25" data-axis="1" value="${fmtWorld(v[1])}"></td>
      <td><input type="number" step="0.25" data-axis="2" value="${fmtWorld(v[2])}"></td>
      <td class="raw">${v[0]}, ${v[1]}, ${v[2]}</td>
      <td class="act"><button class="small danger" data-del-vert="${i}" title="Delete vertex">×</button></td>
    </tr>`).join("");
  $("vert-list").innerHTML = `
    <table class="mesh-table">
      <thead><tr><th>#</th><th>X</th><th>Y</th><th>Z</th><th>Q8.8 raw</th><th></th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6" style="color:var(--muted);padding:8px">No vertices. Add one or load a primitive.</td></tr>`}</tbody>
    </table>`;
}

function updateVertexRow(index) {
  const m = currentMesh();
  const v = m.verts[index];
  const row = $("vert-list").querySelector(`tr[data-index="${index}"]`);
  if (!v || !row) return;
  for (let a = 0; a < 3; a++) {
    const inp = row.querySelector(`input[data-axis="${a}"]`);
    if (inp && document.activeElement !== inp) inp.value = fmtWorld(v[a]);
  }
  const raw = row.querySelector("td.raw");
  if (raw) raw.textContent = `${v[0]}, ${v[1]}, ${v[2]}`;
}

// ----------------------------------------------------------- triangle table

function rebuildTriangleList() {
  const m = currentMesh();
  const rows = m.tris.map((t, i) => `
    <tr data-index="${i}" class="${i === selectedTri ? "selected" : ""}">
      <td class="num">${i}</td>
      <td><input class="idx" type="number" min="0" max="65535" step="1" data-tri="a" value="${t.a}"></td>
      <td><input class="idx" type="number" min="0" max="65535" step="1" data-tri="b" value="${t.b}"></td>
      <td><input class="idx" type="number" min="0" max="65535" step="1" data-tri="c" value="${t.c}"></td>
      <td><input type="color" data-tri="color" value="${normalizeHex(t.color, "#ffffff")}"></td>
      <td class="act"><button class="small danger" data-del-tri="${i}" title="Delete triangle">×</button></td>
    </tr>`).join("");
  $("tri-list").innerHTML = `
    <table class="mesh-table">
      <thead><tr><th>#</th><th>v0</th><th>v1</th><th>v2</th><th>Color</th><th></th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6" style="color:var(--muted);padding:8px">No triangles. Add one or load a primitive.</td></tr>`}</tbody>
    </table>`;
}

function syncSelectionClasses() {
  for (const [wrap, sel] of [[$("vert-list"), selectedVertex], [$("tri-list"), selectedTri]]) {
    wrap.querySelectorAll("tr[data-index]").forEach((tr) => {
      tr.classList.toggle("selected", Number(tr.dataset.index) === sel);
    });
  }
}

function setSelectedVertex(index, opts = {}) {
  selectedVertex = index;
  if (opts.rebuild) rebuildVertexList(); else syncSelectionClasses();
  updateCountsAndStatus();
  markDirty();
}

function setSelectedTri(index) {
  selectedTri = index;
  syncSelectionClasses();
  markDirty();
}

// --------------------------------------------------------------- status/check

function updateCountsAndStatus() {
  const m = currentMesh();
  $("tab-verts-count").textContent = m.verts.length;
  $("tab-tris-count").textContent = m.tris.length;
  let s = `slot ${m.slot} "${m.name}" · V ${m.verts.length} · T ${m.tris.length} · ${meshByteSize(m)} bytes`;
  if (selectedVertex !== null && m.verts[selectedVertex]) {
    const v = m.verts[selectedVertex];
    s += ` · v#${selectedVertex} = (${fmtWorld(v[0])}, ${fmtWorld(v[1])}, ${fmtWorld(v[2])}) Q8.8 (${v[0]}, ${v[1]}, ${v[2]})`;
  } else if (selectedTri !== null && m.tris[selectedTri]) {
    const t = m.tris[selectedTri];
    s += ` · t#${selectedTri} = (${t.a}, ${t.b}, ${t.c}) ${t.color}`;
  }
  $("status").textContent = s;
}

function renderCheckPanel() {
  const ramBytes = ramBytesForHeight(project.ramHeight);
  $("ram-height").value = project.ramHeight;
  $("ram-info").innerHTML = `RAM size: 256 &times; ${project.ramHeight} / 8 = <b>${ramBytes.toLocaleString()}</b> bytes (${esc(project.ramHeight)} = <span class="mono">ramh16(${project.ramHeight})</span>)`;

  let totalBytes = 0, errorCount = 0, warnCount = 0;
  const groups = [];
  project.meshes.forEach((m) => {
    const res = validateMesh(m);
    totalBytes += res.stats.bytes;
    for (const iss of res.issues) {
      if (iss.level === "error") errorCount++; else warnCount++;
    }
    const issuesHtml = res.issues.length
      ? res.issues.map((iss) => `<div class="issue ${iss.level}"><span class="tag">${iss.level}</span><span>${esc(iss.msg)}</span></div>`).join("")
      : `<div class="issue ok">✓ No problems found.</div>`;
    groups.push(`
      <div class="issue-group">
        <h3>slot ${m.slot} · ${esc(m.name)} <span class="mono" style="color:var(--muted)">V ${res.stats.vcount} · T ${res.stats.tcount} · ${res.stats.bytes} B</span></h3>
        ${issuesHtml}
      </div>`);
  });
  const globalParts = [];
  const slotUse = new Map();
  project.meshes.forEach((m) => {
    const list = slotUse.get(m.slot) || [];
    list.push(m.name);
    slotUse.set(m.slot, list);
  });
  const dupSlots = [...slotUse.entries()].filter(([, names]) => names.length > 1);
  if (dupSlots.length) {
    warnCount++;
    globalParts.push(`<div class="issue-group"><div class="issue warn"><span class="tag">warn</span><span>Slot${dupSlots.length > 1 ? "s" : ""} ${dupSlots.map(([s, names]) => `${s} (${names.map(esc).join(", ")})`).join("; ")} used by more than one mesh. A later meshdef replaces the earlier slot, so both mesh calls will draw the same geometry.</span></div></div>`);
  }
  if (totalBytes > ramBytes) {
    errorCount++;
    globalParts.push(`<div class="issue-group"><div class="issue error"><span class="tag">error</span><span>Total mesh data is ${totalBytes} bytes, which exceeds the ${ramBytes}-byte RAM for ramh16(${project.ramHeight}). Increase RAM height or reduce geometry.</span></div></div>`);
  } else {
    globalParts.push(`<div class="issue-group"><div class="issue info"><span class="tag">info</span><span>Total mesh data: ${totalBytes} bytes of ${ramBytes} bytes RAM (${project.ramHeight} height). ${Math.max(0, ramBytes - totalBytes)} bytes remain for code and other data.</span></div></div>`);
  }
  $("check-list").innerHTML = globalParts.join("") + groups.join("");

  const badge = $("tab-check-badge");
  if (errorCount) {
    badge.textContent = errorCount + "!";
    badge.className = "badge err";
  } else if (warnCount) {
    badge.textContent = warnCount + "!";
    badge.className = "badge warn";
  } else {
    badge.textContent = "";
    badge.className = "badge hidden";
  }
}

// ------------------------------------------------------------------- export

function exportMeshes() {
  return $("exp-all").checked ? project.meshes : [currentMesh()];
}

function renderExportInfo(res, mode) {
  const rows = res.pkg.table.map((r) => `
    <tr><td>${r.slot}</td><td>${esc(r.name)}</td><td>${r.vcount} @ ${r.vaddr}</td><td>${r.tcount} @ ${r.taddr}</td><td>${r.vbytes + r.tbytes}</td></tr>`).join("");
  let html = `<table>
    <thead><tr><th>slot</th><th>mesh</th><th>verts @ RAM</th><th>tris @ RAM</th><th>bytes</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
  const end = res.pkg.endAddress;
  const ramBytes = res.ramBytes;
  const fitCls = res.fits ? "ok" : "bad";
  html += `<div style="margin-top:5px">Data bytes: <b>${res.pkg.totalBytes}</b> · RAM ${ramBytes} B (ramh16(${res.ramHeight})) · end address ${end} · <span class="${fitCls}">${res.fits ? "fits in RAM" : "DOES NOT FIT in RAM"}</span></div>`;
  if (mode === "standalone") {
    html += `<div>Program size: <b>${res.programBytes}</b> bytes · mesh data starts at RAM address <b>${res.dataStart}</b></div>`;
    html += `<div>Layout check: <span class="${res.verified ? "ok" : "bad"}">${res.verified ? "verified — embedded blob and MESHDEF addresses match the compiled binary" : "mismatch — please report"}</span></div>`;
  } else {
    html += `<div>Blob address supplied by you: <b>${res.baseAddress}</b>. Run <span class="mono">meshdef(...)</span> lines before your main loop and append the <span class="mono">bmp(1, 8, ...)</span> line after <span class="mono">ext()</span>.</div>`;
  }
  $("export-info").innerHTML = html;
}

async function runExport() {
  if (ui.tab !== "export") return;
  const seq = ++exportSeq;
  const mode = $("exp-mode").value;
  const allMeshes = $("exp-all").checked;
  try {
    if (!exportMeshes().some((m) => m.verts.length && m.tris.length)) {
      if (seq !== exportSeq) return;
      exportText = "";
      $("export-out").value = "";
      $("export-info").innerHTML = `<div class="bad">Nothing to export: add vertices and triangles first.</div>`;
      return;
    }
    if (mode === "standalone") {
      const res = await buildStandalone(project, { ramHeight: project.ramHeight, allMeshes });
      if (seq !== exportSeq) return;
      exportResult = res;
      exportText = res.program;
      $("export-out").value = res.program;
      renderExportInfo(res, mode);
      $("export-note").textContent = "Paste into Bssembler and press Compile Bscript — the program is complete and runnable as-is. Mesh tables are embedded after EXT in a BMP byte stream; addresses, counts and the MESHDEF/SCENE/MESH calls are filled in automatically for the preview camera and transforms.";
    } else {
      const baseAddress = clamp(Math.round(Number($("snippet-addr").value) || 0), 1, 65535);
      const res = buildSnippet(project, { ramHeight: project.ramHeight, allMeshes, baseAddress });
      if (seq !== exportSeq) return;
      exportResult = res;
      exportText = res.text;
      $("export-out").value = res.text;
      renderExportInfo(res, mode);
      $("export-note").textContent = "For an existing program: compile it first, then set the data address to (compiled binary size in bytes) + 3. Keep the meshdef lines before your frame loop and put the bmp(1, 8, ...) line last, right after ext(), so the blob lands at that address.";
    }
  } catch (err) {
    if (seq !== exportSeq) return;
    exportText = "";
    $("export-out").value = "";
    $("export-info").innerHTML = `<div class="bad">Export failed: ${esc(err && err.message ? err.message : String(err))}</div>`;
  }
}

function scheduleExport(delay = 260) {
  clearTimeout(exportTimer);
  exportSeq++; // invalidate any in-flight compile
  if (ui.tab !== "export") return;
  exportTimer = setTimeout(runExport, delay);
}

function downloadFile(name, text, type = "text/plain") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeFilename(base, ext) {
  const n = String(base || "mesh").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "mesh";
  return n + ext;
}

// ------------------------------------------------------- controls sync/bind

function syncControlsFromState() {
  syncCameraControls();

  const m = currentMesh();
  const t = m.transform;
  $("obj-x").value = t.x;
  $("obj-y").value = t.y;
  $("obj-z").value = t.z;
  $("obj-yaw").value = t.yaw & 255;
  $("obj-yaw-out").textContent = String(t.yaw & 255);
  $("obj-pitch").value = t.pitch & 255;
  $("obj-pitch-out").textContent = String(t.pitch & 255);
  $("obj-roll").value = t.roll & 255;
  $("obj-roll-out").textContent = String(t.roll & 255);
  $("obj-scale").value = t.scale;
  $("obj-scale-out").textContent = t.scale + "×";
}

function bindCameraControls() {
  for (const axis of ["x", "y", "z"]) {
    $("cam-" + axis).addEventListener("input", (e) => {
      const v = parseFloat(e.target.value);
      if (Number.isFinite(v)) { project.camera[axis] = clamp(v, -127.99, 127.99); touch(); }
    });
  }
  $("cam-yaw").addEventListener("input", (e) => {
    project.camera.yaw = Number(e.target.value) & 255;
    $("cam-yaw-out").textContent = String(project.camera.yaw);
    touch();
  });
  $("cam-pitch").addEventListener("input", (e) => {
    project.camera.pitch = clamp(Number(e.target.value) | 0, -64, 64);
    $("cam-pitch-out").textContent = String(project.camera.pitch);
    touch();
  });
  $("cam-fov").addEventListener("input", (e) => {
    project.camera.fov = clamp(Number(e.target.value) | 0, 20, 140);
    $("cam-fov-out").textContent = String(project.camera.fov);
    touch();
  });
  $("cam-bg").addEventListener("input", (e) => {
    project.camera.bg = e.target.value;
    touch();
  });
  $("cam-reset").addEventListener("click", () => resetCamera());
  $("cam-frame").addEventListener("click", () => frameCurrentMesh());
}

function bindObjectControls() {
  for (const axis of ["x", "y", "z"]) {
    $("obj-" + axis).addEventListener("input", (e) => {
      const v = parseFloat(e.target.value);
      if (Number.isFinite(v)) { currentMesh().transform[axis] = clamp(v, -127.99, 127.99); touch(); }
    });
  }
  for (const ang of ["yaw", "pitch", "roll"]) {
    $("obj-" + ang).addEventListener("input", (e) => {
      const v = Number(e.target.value) & 255;
      currentMesh().transform[ang] = v;
      $("obj-" + ang + "-out").textContent = String(v);
      touch();
    });
  }
  $("obj-scale").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v)) {
      currentMesh().transform.scale = v;
      $("obj-scale-out").textContent = v + "×";
      touch();
    }
  });
}

function bindMeshCard() {
  $("mesh-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mesh]");
    if (!btn) return;
    project.current = Number(btn.dataset.mesh);
    selectedVertex = null;
    selectedTri = null;
    syncControlsFromState();
    syncMeshCard();
    rebuildMeshList();
    rebuildVertexList();
    rebuildTriangleList();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
  });
  $("mesh-name").addEventListener("input", (e) => {
    currentMesh().name = e.target.value.slice(0, 24);
    rebuildMeshList();
    updateCountsAndStatus();
    scheduleSave();
    scheduleExport();
  });
  $("mesh-slot").addEventListener("change", (e) => {
    const s = clamp(Math.round(Number(e.target.value) || 0), 0, 15);
    currentMesh().slot = s;
    e.target.value = s;
    rebuildMeshList();
    updateCountsAndStatus();
    scheduleSave();
    scheduleRefreshPanels();
  });
  $("mesh-visible").addEventListener("change", (e) => {
    currentMesh().visible = e.target.checked;
    rebuildMeshList();
    markDirty();
    scheduleSave();
  });
  $("mesh-duplicate").addEventListener("click", () => {
    const slot = nextFreeSlot();
    if (slot < 0) { setTemporaryStatus("All 16 mesh slots are in use — delete a mesh or reuse a slot before duplicating."); return; }
    const copy = cloneMesh(currentMesh());
    copy.slot = slot;
    copy.name = uniqueName(currentMesh().name + "_copy");
    project.meshes.push(copy);
    project.current = project.meshes.length - 1;
    selectedVertex = null; selectedTri = null;
    syncControlsFromState(); syncMeshCard();
    touch({ structural: true });
  });
  $("mesh-delete").addEventListener("click", () => {
    if (project.meshes.length === 1) {
      if (!confirm("Delete the only mesh and start with an empty one?")) return;
      project.meshes = [makeMesh("mesh", 0)];
      project.current = 0;
    } else {
      const idx = project.current;
      project.meshes.splice(idx, 1);
      project.current = clamp(idx, 0, project.meshes.length - 1);
    }
    selectedVertex = null; selectedTri = null;
    syncControlsFromState(); syncMeshCard();
    touch({ structural: true });
  });
}

function bindPrimitives() {
  const num = (id, fallback) => {
    const v = parseFloat($(id).value);
    return Number.isFinite(v) ? v : fallback;
  };
  const prims = {
    cube: () => createCube(clamp(num("opt-size", 1), 0.125, 32)),
    grid: () => createGrid(clamp(Math.round(num("opt-cells", 4)), 1, 32), clamp(num("opt-size", 4), 0.125, 32)),
    sphere: () => createSphere(clamp(num("opt-radius", 0.5), 0.0625, 16), clamp(Math.round(num("opt-segs", 10)), 3, 32), clamp(Math.round(num("opt-rings", 6)), 2, 24)),
    cylinder: () => createCylinder(clamp(num("opt-radius", 0.5), 0.0625, 16), clamp(num("opt-height", 1), 0.125, 32), clamp(Math.round(num("opt-segs", 10)), 3, 32)),
    cone: () => createCone(clamp(num("opt-radius", 0.5), 0.0625, 16), clamp(num("opt-height", 1), 0.125, 32), clamp(Math.round(num("opt-segs", 10)), 3, 32)),
    pyramid: () => createPyramid(clamp(num("opt-size", 1), 0.125, 32), clamp(num("opt-height", 1), 0.125, 32)),
    prism: () => createPrism(clamp(num("opt-radius", 0.5), 0.0625, 16), clamp(num("opt-height", 1), 0.125, 32), 6),
  };
  document.querySelectorAll("[data-prim]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const slot = nextFreeSlot();
      if (slot < 0) { setTemporaryStatus("All 16 mesh slots are in use — delete a mesh or change a slot before adding a primitive."); return; }
      const kind = btn.dataset.prim;
      const mesh = prims[kind]();
      mesh.name = uniqueName(mesh.name);
      mesh.slot = slot;
      project.meshes.push(mesh);
      project.current = project.meshes.length - 1;
      selectedVertex = null; selectedTri = null;
      syncControlsFromState(); syncMeshCard();
      switchTab("verts");
      touch({ structural: true });
      setTemporaryStatus(`Added ${mesh.name} in slot ${slot} (${mesh.verts.length} verts, ${mesh.tris.length} tris).`);
    });
  });
}

function bindVertexTable() {
  const wrap = $("vert-list");
  wrap.addEventListener("input", (e) => {
    const inp = e.target.closest("input[data-axis]");
    if (!inp) return;
    const tr = inp.closest("tr[data-index]");
    if (!tr) return;
    const i = Number(tr.dataset.index);
    const axis = Number(inp.dataset.axis);
    const v = currentMesh().verts[i];
    if (!v) return;
    v[axis] = worldToRaw(parseFloat(inp.value));
    const raw = tr.querySelector("td.raw");
    if (raw) raw.textContent = `${v[0]}, ${v[1]}, ${v[2]}`;
    touch();
  });
  wrap.addEventListener("change", (e) => {
    const inp = e.target.closest("input[data-axis]");
    if (!inp) return;
    const tr = inp.closest("tr[data-index]");
    if (!tr) return;
    const i = Number(tr.dataset.index);
    const v = currentMesh().verts[i];
    if (!v) return;
    inp.value = fmtWorld(v[Number(inp.dataset.axis)]);
  });
  wrap.addEventListener("click", (e) => {
    const del = e.target.closest("[data-del-vert]");
    if (del) {
      e.stopPropagation();
      const i = Number(del.dataset.delVert);
      deleteVertex(currentMesh(), i);
      selectedVertex = null;
      selectedTri = null;
      touch({ structural: true });
      return;
    }
    if (e.target.closest("input")) return;
    const tr = e.target.closest("tr[data-index]");
    if (tr) setSelectedVertex(Number(tr.dataset.index));
  });
  $("vert-add").addEventListener("click", () => {
    const m = currentMesh();
    const t = m.transform;
    // place new vertex at the object-space origin
    m.verts.push([0, 0, 0]);
    selectedVertex = m.verts.length - 1;
    selectedTri = null;
    touch({ structural: true });
    const row = $("vert-list").querySelector(`tr[data-index="${selectedVertex}"]`);
    if (row) row.scrollIntoView({ block: "nearest" });
  });
  $("vert-delete").addEventListener("click", () => deleteSelectedVertex());
}

function deleteSelectedVertex() {
  if (selectedVertex === null) return;
  deleteVertex(currentMesh(), selectedVertex);
  selectedVertex = null;
  selectedTri = null;
  touch({ structural: true });
}

function bindTriangleTable() {
  const wrap = $("tri-list");
  wrap.addEventListener("input", (e) => {
    const inp = e.target.closest("[data-tri]");
    if (!inp) return;
    const tr = inp.closest("tr[data-index]");
    if (!tr) return;
    const t = currentMesh().tris[Number(tr.dataset.index)];
    if (!t) return;
    const key = inp.dataset.tri;
    if (key === "color") {
      t.color = normalizeHex(inp.value, "#ffffff");
    } else {
      const n = Math.round(Number(inp.value));
      if (Number.isFinite(n)) t[key] = n;
    }
    touch();
  });
  wrap.addEventListener("click", (e) => {
    const del = e.target.closest("[data-del-tri]");
    if (del) {
      e.stopPropagation();
      const i = Number(del.dataset.delTri);
      currentMesh().tris.splice(i, 1);
      selectedTri = null;
      touch({ structural: true });
      return;
    }
    if (e.target.closest("input")) return;
    const tr = e.target.closest("tr[data-index]");
    if (tr) setSelectedTri(Number(tr.dataset.index));
  });
  $("tri-add").addEventListener("click", () => {
    const m = currentMesh();
    const maxIdx = Math.max(0, m.verts.length - 1);
    m.tris.push({
      a: Math.min(0, maxIdx),
      b: Math.min(1, maxIdx),
      c: Math.min(2, maxIdx),
      color: normalizeHex($("tri-new-color").value, "#ffb060"),
    });
    selectedTri = m.tris.length - 1;
    selectedVertex = null;
    touch({ structural: true });
    const row = $("tri-list").querySelector(`tr[data-index="${selectedTri}"]`);
    if (row) row.scrollIntoView({ block: "nearest" });
  });
  $("tri-delete").addEventListener("click", () => {
    if (selectedTri === null) return;
    currentMesh().tris.splice(selectedTri, 1);
    selectedTri = null;
    touch({ structural: true });
  });
}

function bindTools() {
  const afterGeometryTool = (msg) => {
    selectedVertex = null;
    selectedTri = null;
    touch({ structural: true });
    if (msg) setTemporaryStatus(msg);
  };
  $("tool-center").addEventListener("click", () => { centerMesh(currentMesh()); afterGeometryTool("Mesh centred on the origin (bounding-box centre)."); });
  $("tool-flip").addEventListener("click", () => { flipAllWinding(currentMesh()); afterGeometryTool("Flipped the winding of all triangles."); });
  $("tool-fix").addEventListener("click", () => {
    const n = orientOutward(currentMesh());
    afterGeometryTool(`Winding check: flipped ${n} inward-facing triangle(s). Check the red culled faces in the preview.`);
  });
  $("tool-merge").addEventListener("click", () => {
    const removed = mergeVertices(currentMesh());
    afterGeometryTool(`Merged vertices: removed ${removed} duplicate(s).`);
  });
  $("tool-half").addEventListener("click", () => { scaleMesh(currentMesh(), 0.5); afterGeometryTool("Scaled all vertices by 0.5."); });
  $("tool-double").addEventListener("click", () => { scaleMesh(currentMesh(), 2); afterGeometryTool("Scaled all vertices by 2."); });
  $("tool-scale-apply").addEventListener("click", () => {
    const f = parseFloat($("tool-scale-factor").value);
    if (!Number.isFinite(f) || f <= 0) { setTemporaryStatus("Enter a positive scale factor."); return; }
    scaleMesh(currentMesh(), f);
    afterGeometryTool(`Scaled all vertices by ${f}.`);
  });
}

function bindFiles() {
  $("file-save").addEventListener("click", () => {
    downloadFile(safeFilename(currentMesh().name, ".bsmesh"), JSON.stringify(serializableProject(), null, 1), "application/json");
  });
  $("file-load").addEventListener("click", () => $("input-bsmesh").click());
  $("input-bsmesh").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      project = normalizeProject(data);
      selectedVertex = null; selectedTri = null;
      syncControlsFromState(); syncMeshCard();
      switchTab("verts");
      touch({ structural: true });
      markDirty();
      setTemporaryStatus(`Loaded ${file.name}: ${project.meshes.length} mesh(es).`);
    } catch (err) {
      alert("Could not load .bsmesh file: " + (err && err.message ? err.message : err));
    }
  });
  $("file-obj-import").addEventListener("click", () => $("input-obj").click());
  $("input-obj").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const slot = nextFreeSlot();
    if (slot < 0) { alert("All 16 mesh slots are in use — delete a mesh or change a slot first."); return; }
    try {
      const mesh = parseObj(await file.text());
      if (!mesh.verts.length || !mesh.tris.length) { alert("No vertices/triangles found in the OBJ file."); return; }
      mesh.name = uniqueName(file.name.replace(/\.[^.]+$/, "").slice(0, 24) || "obj");
      mesh.slot = slot;
      project.meshes.push(mesh);
      project.current = project.meshes.length - 1;
      selectedVertex = null; selectedTri = null;
      syncControlsFromState(); syncMeshCard();
      switchTab("verts");
      touch({ structural: true });
      setTemporaryStatus(`Imported OBJ as slot ${slot} "${mesh.name}": ${mesh.verts.length} verts, ${mesh.tris.length} tris. Use "Fix winding" if faces are culled.`);
    } catch (err) {
      alert("Could not import OBJ: " + (err && err.message ? err.message : err));
    }
  });
  $("file-obj-export").addEventListener("click", () => {
    downloadFile(safeFilename(currentMesh().name, ".obj"), exportObj(currentMesh()), "text/plain");
  });
  $("file-new").addEventListener("click", () => {
    if (!confirm("Replace the current project with a fresh cube project? Save first if you want to keep it.")) return;
    project = newProject();
    selectedVertex = null; selectedTri = null;
    syncControlsFromState(); syncMeshCard();
    switchTab("verts");
    touch({ structural: true });
    setTemporaryStatus("Started a new project.");
  });
}

function bindTabs() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });
}

function switchTab(name) {
  ui.tab = name;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  for (const id of ["verts", "tris", "export", "check"]) {
    $("tab-" + id).classList.toggle("hidden", id !== name);
  }
  if (name === "export") scheduleExport(0);
  if (name === "check") renderCheckPanel();
  scheduleSave();
}

function bindOverlayToggles() {
  const map = { wire: "ov-wire", culled: "ov-culled", grid: "ov-grid", axes: "ov-axes", verts: "ov-verts", spin: "ov-spin" };
  for (const [key, id] of Object.entries(map)) {
    $(id).checked = !!ui[key];
    $(id).addEventListener("change", (e) => {
      ui[key] = e.target.checked;
      if (key === "spin") {
        spinOffset = 0;
        if (ui.spin) { markDirty(); } else { markDirty(); }
      } else {
        markDirty();
      }
      scheduleSave();
    });
  }
}

function bindExport() {
  $("exp-all").addEventListener("change", () => { scheduleExport(80); });
  $("exp-mode").addEventListener("change", () => {
    $("snippet-addr-row").classList.toggle("hidden", $("exp-mode").value !== "snippet");
    scheduleExport(80);
  });
  $("snippet-addr").addEventListener("input", () => { scheduleExport(200); });
  $("export-copy").addEventListener("click", async () => {
    const text = $("export-out").value;
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (e) {
      try {
        const ta = $("export-out");
        ta.focus(); ta.select();
        ok = document.execCommand("copy");
      } catch (e2) { ok = false; }
    }
    const btn = $("export-copy");
    const old = btn.textContent;
    btn.textContent = ok ? "Copied!" : "Copy failed";
    setTimeout(() => { btn.textContent = old; }, 1200);
  });
  $("export-download").addEventListener("click", () => {
    if (!exportText) return;
    const mode = $("exp-mode").value;
    if (mode === "standalone") downloadFile(safeFilename("mesh_" + currentMesh().name, ".bs"), exportText, "text/plain");
    else downloadFile(safeFilename("mesh_" + currentMesh().name, "_data.txt"), exportText, "text/plain");
  });
}

function bindRamHeight() {
  $("ram-height").addEventListener("input", (e) => {
    const v = clamp(Math.round(Number(e.target.value) || 128), 1, 256);
    project.ramHeight = v;
    scheduleSave();
    scheduleRefreshPanels();
  });
  $("ram-height").addEventListener("change", (e) => {
    e.target.value = project.ramHeight;
  });
}

// --------------------------------------------------------- overlay editing

function mouseLogical(e) {
  const rect = overlay.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) / rect.width) * 256,
    y: ((e.clientY - rect.top) / rect.height) * 256,
  };
}

function pickVertex(mx, my) {
  if (!currentAnalysis) return null;
  const pts = currentAnalysis.points;
  const R2 = 7 * 7;
  let best = null, bestD = Infinity, bestZ = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!p.ok) continue;
    const dx = p.x - mx, dy = p.y - my;
    const d = dx * dx + dy * dy;
    if (d > R2) continue;
    // Nearest dot wins; when a front and a back vertex overlap almost
    // exactly, prefer the one closer to the camera.
    if (d < bestD - 2.25 || (d <= bestD + 2.25 && p.viewZ < bestZ)) {
      best = i; bestD = d; bestZ = p.viewZ;
    }
  }
  return best;
}

function cameraDragStart(e, mode, x, y, pending) {
  const cam = project.camera;
  const pivot = getViewportPivot();
  let dist = Math.hypot(cam.x - pivot.x, cam.y - pivot.y, cam.z - pivot.z);
  if (!(dist > 0.05)) dist = 3;
  cameraDrag = {
    pointerId: e.pointerId, mode, pending: !!pending, pendingPan: e.shiftKey,
    startX: x, startY: y, lastX: x, lastY: y,
    pivot, dist, yawAcc: 0, pitchAcc: 0,
  };
  try { overlay.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  overlay.style.cursor = "grabbing";
}

function cameraDragMove(x, y) {
  const cd = cameraDrag;
  if (!cd) return;
  if (cd.pending) {
    // Left-drag on empty background only becomes an orbit once it clearly moves.
    if (Math.hypot(x - cd.startX, y - cd.startY) < 3.5) return;
    cd.pending = false;
    cd.mode = cd.pendingPan ? "pan" : "orbit";
    cd.lastX = cd.startX;
    cd.lastY = cd.startY;
  }
  const cam = project.camera;
  const dx = x - cd.lastX, dy = y - cd.lastY;
  cd.lastX = x; cd.lastY = y;

  if (cd.mode === "orbit") {
    // Drag right -> yaw increases, drag down -> camera moves higher over pivot.
    cd.yawAcc += dx * 0.55;
    cd.pitchAcc += -dy * 0.55;
    const dYaw = Math.trunc(cd.yawAcc); cd.yawAcc -= dYaw;
    const dPitch = Math.trunc(cd.pitchAcc); cd.pitchAcc -= dPitch;
    if (!dYaw && !dPitch) return;
    cam.yaw = (cam.yaw + dYaw) & 255;
    cam.pitch = clamp(cam.pitch + dPitch, -64, 64);
    const f = cameraBasis(cam.yaw, cam.pitch).forward;
    cam.x = clamp(cd.pivot.x - f.x * cd.dist, -CAM_LIMIT, CAM_LIMIT);
    cam.y = clamp(cd.pivot.y - f.y * cd.dist, -CAM_LIMIT, CAM_LIMIT);
    cam.z = clamp(cd.pivot.z - f.z * cd.dist, -CAM_LIMIT, CAM_LIMIT);
    cameraInteractiveChanged();
  } else if (cd.mode === "pan") {
    if (!dx && !dy) return;
    const basis = cameraBasis(cam.yaw, cam.pitch);
    const fov = clamp(Number(cam.fov) || 60, 20, 140);
    const wpp = (2 * cd.dist * Math.tan(fov * Math.PI / 360)) / 256;
    // Grab-the-scene pan: camera moves opposite the horizontal drag and along
    // the view-up axis for vertical drags.
    const sx = -dx * wpp, sy = dy * wpp;
    const ddx = basis.right.x * sx + basis.up.x * sy;
    const ddy = basis.right.y * sx + basis.up.y * sy;
    const ddz = basis.right.z * sx + basis.up.z * sy;
    cam.x = clamp(cam.x + ddx, -CAM_LIMIT, CAM_LIMIT);
    cam.y = clamp(cam.y + ddy, -CAM_LIMIT, CAM_LIMIT);
    cam.z = clamp(cam.z + ddz, -CAM_LIMIT, CAM_LIMIT);
    cd.pivot.x += ddx; cd.pivot.y += ddy; cd.pivot.z += ddz;
    cameraInteractiveChanged();
  }
}

function handleOverlayWheel(e) {
  if (e.ctrlKey || e.metaKey) return; // leave browser zoom alone
  e.preventDefault();
  const cam = project.camera;
  let delta = e.deltaY;
  if (e.deltaMode === 1) delta *= 33;
  else if (e.deltaMode === 2) delta *= 300;
  if (e.shiftKey) {
    // Shift+wheel adjusts FOV (~2 degrees per notch).
    camWheelAcc.fov += delta / 50;
    const step = Math.trunc(camWheelAcc.fov);
    if (step) {
      camWheelAcc.fov -= step;
      const nf = clamp(cam.fov + step, 20, 140);
      if (nf !== cam.fov) { cam.fov = nf; cameraInteractiveChanged(); }
    }
    return;
  }
  const pivot = getViewportPivot();
  let dist = Math.hypot(cam.x - pivot.x, cam.y - pivot.y, cam.z - pivot.z);
  if (!(dist > 0.05)) dist = 3;
  // Scroll up (deltaY < 0) moves toward the pivot; scaled by current distance.
  const amount = -(delta / 100) * Math.max(0.12, dist * 0.12);
  const f = cameraBasis(cam.yaw, cam.pitch).forward;
  cam.x = clamp(cam.x + f.x * amount, -CAM_LIMIT, CAM_LIMIT);
  cam.y = clamp(cam.y + f.y * amount, -CAM_LIMIT, CAM_LIMIT);
  cam.z = clamp(cam.z + f.z * amount, -CAM_LIMIT, CAM_LIMIT);
  cameraInteractiveChanged();
}

function bindOverlayEditing() {
  overlay.addEventListener("contextmenu", (e) => e.preventDefault());
  overlay.addEventListener("pointerenter", () => { viewportHovered = true; });
  overlay.addEventListener("pointerleave", () => { viewportHovered = false; });
  overlay.addEventListener("wheel", handleOverlayWheel, { passive: false });

  overlay.addEventListener("pointerdown", (e) => {
    overlay.focus({ preventScroll: true });
    if (e.ctrlKey || e.metaKey) return;
    const { x, y } = mouseLogical(e);
    if (dirty || !currentAnalysis) drawScene();

    const isMiddle = e.button === 1;
    const isRight = e.button === 2;
    const isAltLeft = e.button === 0 && e.altKey;
    if (isMiddle || isRight || isAltLeft) {
      e.preventDefault();
      cameraDragStart(e, e.shiftKey ? "pan" : "orbit", x, y, false);
      return;
    }
    if (e.button !== 0) return;

    const hit = pickVertex(x, y);
    if (hit === null) {
      // Empty background: a plain click clears the selection, a drag orbits.
      e.preventDefault();
      cameraDragStart(e, "orbit", x, y, true);
      return;
    }
    selectedVertex = hit;
    selectedTri = null;
    activeTabVertices();
    syncSelectionClasses();
    updateCountsAndStatus();
    markDirty();
    const p = currentAnalysis.points[hit];
    // Invert the object's rotation + uniform scale so a mouse delta in the
    // view plane maps to the matching local-space vertex delta, whatever the
    // camera and the object transform are.
    const tr = renderTransform(currentMesh());
    const scale = (tr.scale16 & 0xFFFF) / 256;
    dragging = {
      index: hit, lastX: x, lastY: y, accum: [0, 0, 0], viewZ: p.viewZ,
      a: renderer.compose(tr), invScale2: scale > 1e-9 ? 1 / (scale * scale) : 0,
    };
    try { overlay.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    overlay.style.cursor = "grabbing";
    e.preventDefault();
  });

  overlay.addEventListener("pointermove", (e) => {
    const { x, y } = mouseLogical(e);
    if (cameraDrag) {
      cameraDragMove(x, y);
      return;
    }
    if (!dragging) {
      const hit = pickVertex(x, y);
      overlay.style.cursor = hit === null ? "crosshair" : "grab";
      return;
    }
    const sc = renderer.scene;
    const dx = x - dragging.lastX, dy = y - dragging.lastY;
    dragging.lastX = x; dragging.lastY = y;
    if (!Number.isFinite(dragging.viewZ) || dragging.viewZ < R3D.NEAR) return;
    if (!dragging.invScale2) return;
    const dvx = (dx * dragging.viewZ) / sc.focal;
    const dvy = (-dy * dragging.viewZ) / sc.focal;
    // view delta -> local vertex delta: A^-1 = A^T / scale^2, where
    // A = Rview * Robj * scale is the matrix returned by renderer.compose().
    const a = dragging.a, inv = dragging.invScale2;
    const wx = (a.a00 * dvx + a.a10 * dvy) * inv;
    const wy = (a.a01 * dvx + a.a11 * dvy) * inv;
    const wz = (a.a02 * dvx + a.a12 * dvy) * inv;
    const m = currentMesh();
    const v = m.verts[dragging.index];
    if (!v) return;
    const stepX = Math.trunc(dragging.accum[0] + wx * 256);
    const stepY = Math.trunc(dragging.accum[1] + wy * 256);
    const stepZ = Math.trunc(dragging.accum[2] + wz * 256);
    dragging.accum[0] += wx * 256 - stepX;
    dragging.accum[1] += wy * 256 - stepY;
    dragging.accum[2] += wz * 256 - stepZ;
    v[0] = clamp(v[0] + stepX, -32768, 32767);
    v[1] = clamp(v[1] + stepY, -32768, 32767);
    v[2] = clamp(v[2] + stepZ, -32768, 32767);
    updateVertexRow(dragging.index);
    touch();
  });

  overlay.addEventListener("pointerup", (e) => {
    if (cameraDrag) {
      const wasPending = cameraDrag.pending;
      cameraDrag = null;
      overlay.style.cursor = "crosshair";
      try { overlay.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (wasPending && selectedVertex !== null) setSelectedVertex(null);
      return;
    }
    if (dragging) {
      dragging = null;
      overlay.style.cursor = "crosshair";
      try { overlay.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
  });

  overlay.addEventListener("pointercancel", (e) => {
    cameraDrag = null;
    dragging = null;
    overlay.style.cursor = "crosshair";
    try { overlay.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });
}

function activeTabVertices() {
  if (ui.tab !== "verts") switchTab("verts");
}

function isTextInputTarget(t) {
  if (!t) return false;
  if (t.isContentEditable) return true;
  if (t.tagName === "TEXTAREA" || t.tagName === "SELECT") return true;
  if (t.tagName === "INPUT") {
    const type = String(t.type || "text").toLowerCase();
    return ["text", "number", "search", "email", "url", "tel", "password"].includes(type);
  }
  return false;
}

function cameraKeyboardAllowed() {
  if (isTextInputTarget(document.activeElement)) return false;
  return document.activeElement === overlay || viewportHovered;
}

function bindCameraKeyboard() {
  window.addEventListener("keydown", (e) => {
    if (!cameraKeyboardAllowed()) return;
    if (e.ctrlKey || e.metaKey) return; // leave browser shortcuts
    const code = e.code;
    if (code === "ShiftLeft" || code === "ShiftRight" || code === "AltLeft" || code === "AltRight") {
      heldKeys.add(code);
      if (code === "AltLeft" || code === "AltRight") e.preventDefault();
      return;
    }
    if (code === "Home") {
      e.preventDefault();
      if (!e.repeat) resetCamera();
      return;
    }
    if (code === "KeyF") {
      e.preventDefault();
      if (!e.repeat) frameCurrentMesh();
      return;
    }
    if (CAMERA_MOVE_KEYS.has(code)) {
      e.preventDefault();
      heldKeys.add(code);
      ensureLoop();
    }
  });
  window.addEventListener("keyup", (e) => {
    heldKeys.delete(e.code);
    if ((e.code === "AltLeft" || e.code === "AltRight") && cameraKeyboardAllowed()) e.preventDefault();
  });
  window.addEventListener("blur", () => {
    heldKeys.clear();
  });
}

function bindKeyboard() {
  window.addEventListener("keydown", (e) => {
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (e.key === "Escape") {
      if (selectedVertex !== null) setSelectedVertex(null);
      if (selectedTri !== null) setSelectedTri(null);
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      if (ui.tab === "verts" && selectedVertex !== null) { e.preventDefault(); deleteSelectedVertex(); }
      else if (ui.tab === "tris" && selectedTri !== null) {
        e.preventDefault();
        currentMesh().tris.splice(selectedTri, 1);
        selectedTri = null;
        touch({ structural: true });
      }
    }
  });
}

// -------------------------------------------------------------------- init

function init() {
  // ensure camera values are sane
  project.camera.pitch = clamp(Math.round(project.camera.pitch) || 0, -64, 64);
  bindCameraControls();
  bindObjectControls();
  bindMeshCard();
  bindPrimitives();
  bindVertexTable();
  bindTriangleTable();
  bindTools();
  bindFiles();
  bindTabs();
  bindOverlayToggles();
  bindExport();
  bindRamHeight();
  bindOverlayEditing();
  bindKeyboard();
  bindCameraKeyboard();
  syncControlsFromState();
  syncMeshCard();
  rebuildMeshList();
  rebuildVertexList();
  rebuildTriangleList();
  switchTab(["verts", "tris", "export", "check"].includes(ui.tab) ? ui.tab : "verts");
  updateCountsAndStatus();
  renderCheckPanel();
  markDirty();
  scheduleExport(120);
}

init();
