// Mesh Builder application logic.

import {
  R3D, SoftwareRenderer, decodeMesh, hexToRgb, objectWorldMatrix, parseTextureBlock,
} from "./renderer.js";
import {
  clamp, worldToRaw, normalizeHex,
  createCube, createGrid, createSphere, createCylinder, createCone, createPyramid, createPrism,
  flipAllWinding, orientOutward, centerMesh, scaleMesh, mergeVertices, deleteVertex,
  validateMesh, meshByteSize, parseObj, exportObj, newProject, normalizeProject, cloneMesh, makeMesh,
  PROJECT_VERSION, serializeTexture, makeBlankTexture, cloneTexture, uniqueTextureId,
  textureFromRgba, requantizeTexture, resamplePixelsNearest, boxProjectUVs, hasUsableUVs,
  paletteColorCount, isValidTextureSize, nearestPowerOfTwo, TEXTURE_BPPS, remapTextureToPalette,
  ensureUVTable, uvBounds, uvRawFromTexel, uvTexelFromRaw, UV_RAW_PER_TEXEL, MAX_UV,
  flipUVs, rotateUVs90, fitUVs, scaleUVs, offsetUVs, snapUVs, projectUVs,
} from "./core.js";
import { buildStandalone, buildSnippet, buildRomImage, ramBytesForHeight } from "./exporter.js";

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
  { tab: "verts", wire: true, culled: true, grid: true, axes: true, verts: true, spin: false, texture: null, uvTiles: 1, uvScope: "selected" },
  (() => { try { return JSON.parse(localStorage.getItem(UI_KEY) || "{}"); } catch (e) { return {}; } })()
);

let currentTextureId = null;
if (project.textures && project.textures.length) {
  currentTextureId = project.textures.some((t) => t.id === ui.texture) ? ui.texture : project.textures[0].id;
}
const textureBlockCache = new Map();

let selectedVertex = null;
let selectedTri = null;
let spinOffset = 0;
let currentAnalysis = null;
let dragging = null;
let cameraDrag = null;
let viewportHovered = false;
let exportResult = null;
let exportText = "";
let exportRomResult = null;
let exportRomText = "";
let exportSeq = 0;
let exportTimer = null;
let refreshTimer = null;
let saveTimer = null;

// UV tab state
const UV_SIZE = 512;
let uvView = { cx: null, cy: null, scale: null, key: null };
let uvBgCanvas = null;
let uvBgDirty = true;
let uvDrag = null;
let uvHoverCorner = null;
let uvHoverUV = null;
let uvTexBitmap = null;
let uvTexBitmapId = null;
let uvSelectedCorner = null;
let uvInputSession = null;
const UV_HISTORY_LIMIT = 60;
const uvHistory = { undo: [], redo: [] };
let modelRevision = 0;
const decodedCache = new WeakMap();

const currentMesh = () => project.meshes[clamp(project.current, 0, project.meshes.length - 1)];
const textureById = (id) => project.textures.find((t) => t.id === id) || null;
const meshTexture = (mesh) => (mesh && mesh.textureId ? textureById(mesh.textureId) : null);

function currentTexture() {
  return currentTextureId ? textureById(currentTextureId) : null;
}

function invalidateTextureCache(id) {
  if (id) textureBlockCache.delete(id);
  else textureBlockCache.clear();
  if (!id || id === uvTexBitmapId) { uvTexBitmap = null; uvTexBitmapId = null; }
  uvBgDirty = true;
  modelRevision++;
  if (ui.tab === "uv") markDirty();
}

function texturePaletteRgb(tex) {
  return tex.palette.map((hex) => {
    const c = hexToRgb(hex);
    return [c.r, c.g, c.b];
  });
}

function getTextureBlockInfo(tex) {
  let info = textureBlockCache.get(tex.id);
  if (info) return info;
  try {
    const AssetCore = globalThis.BssAssetCore;
    if (!AssetCore) throw new Error("BssAssetCore is not loaded");
    const res = AssetCore.buildTexpolyBlock({
      width: tex.width, height: tex.height, bpp: tex.bpp,
      palette: texturePaletteRgb(tex),
      pixels: tex.pixels,
      transparentIndex: tex.transparentIndex == null ? null : tex.transparentIndex,
    });
    info = { bytes: res.bytes, meta: res.meta, parsed: parseTextureBlock(res.bytes) };
  } catch (err) {
    info = { error: err && err.message ? err.message : String(err), bytes: null, meta: null, parsed: null };
  }
  textureBlockCache.set(tex.id, info);
  return info;
}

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
const uvCanvas = $("uv-canvas");
const uvCtx = uvCanvas ? uvCanvas.getContext("2d") : null;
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

function cachedDecodedMesh(mesh, tex, parsedTexture) {
  const texId = tex ? tex.id : null;
  const hit = decodedCache.get(mesh);
  if (hit && hit.rev === modelRevision && hit.texId === texId && hit.parsed === parsedTexture) {
    return hit.dec;
  }
  const dec = decodeMesh(mesh, parsedTexture);
  decodedCache.set(mesh, { rev: modelRevision, texId, parsed: parsedTexture, dec });
  return dec;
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
    const tex = meshTexture(mesh);
    const texInfo = tex ? getTextureBlockInfo(tex) : null;
    const parsed = texInfo && texInfo.parsed ? texInfo.parsed : null;
    const dec = cachedDecodedMesh(mesh, tex, parsed);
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

  // Selected textured triangle: show each corner's UV texel coordinates.
  if (selectedTri !== null && currentAnalysis && currentAnalysis.tris[selectedTri]) {
    const mesh = currentMesh();
    const tex = meshTexture(mesh);
    const uv = Array.isArray(mesh.uvs) ? mesh.uvs[selectedTri] : null;
    const tri = currentAnalysis.tris[selectedTri];
    const [pa, pb, pc] = (tri && tri.pts) || [];
    if (tex && Array.isArray(uv) && pa && pb && pc) {
      const pts = [pa, pb, pc];
      const cols = ["#ffd84a", "#ff8b6b", "#7dff9b"];
      octx.font = "6px ui-monospace, Consolas, monospace";
      octx.textBaseline = "middle";
      for (let c = 0; c < 3; c++) {
        const p = pts[c];
        const text = `${c}:${fmtUV(uv[c * 2])},${fmtUV(uv[c * 2 + 1])}`;
        const tw = octx.measureText(text).width;
        const lx = clamp(p.x + 4, 1, Math.max(1, 255 - tw));
        const ly = clamp(p.y - 5, 4, 252);
        octx.fillStyle = "rgba(8,14,20,0.78)";
        octx.fillRect(lx - 1, ly - 3.5, tw + 4, 8);
        octx.fillStyle = cols[c];
        octx.fillText(text, lx + 1, ly + 0.5);
      }
      octx.textBaseline = "alphabetic";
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
    version: PROJECT_VERSION,
    ramHeight: project.ramHeight,
    camera: project.camera,
    current: project.current,
    textures: project.textures.map(serializeTexture),
    meshes: project.meshes.map((m) => ({
      name: m.name, slot: m.slot, visible: m.visible !== false,
      transform: m.transform, verts: m.verts, tris: m.tris,
      textureId: m.textureId || null,
      uvs: Array.isArray(m.uvs) ? m.uvs : null,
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
  modelRevision++;
  markDirty();
  scheduleSave();
  if (opts.structural) {
    resetUVHistory();
    uvSelectedCorner = null;
    uvInputSession = null;
    rebuildMeshList();
    rebuildVertexList();
    rebuildTriangleList();
    syncMeshCard();
  }
  if (opts.counts !== false) updateCountsAndStatus();
  if (ui.tab === "uv") syncUVPanel();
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
  for (let s = 0; s < R3D.SLOTS; s++) if (!used.has(s)) return s;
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

function rebuildTextureAssignment() {
  const sel = $("mesh-texture");
  if (!sel) return;
  const m = currentMesh();
  sel.innerHTML = `<option value="">None (flat)</option>` + project.textures.map((t) =>
    `<option value="${esc(t.id)}">${esc(t.name)} · ${t.width}&times;${t.height} ${t.bpp}bpp</option>`
  ).join("");
  sel.value = m.textureId && project.textures.some((t) => t.id === m.textureId) ? m.textureId : "";
}

function syncMeshCard() {
  const m = currentMesh();
  $("mesh-name").value = m.name;
  $("mesh-slot").value = m.slot;
  $("mesh-visible").checked = m.visible !== false;
  rebuildTextureAssignment();
  const tiles = Number.isFinite(+ui.uvTiles) && +ui.uvTiles > 0 ? +ui.uvTiles : 1;
  const tilesEl = $("mesh-uv-tiles");
  if (tilesEl) tilesEl.value = tiles;
  const uvTilesEl = $("uv-proj-tiles");
  if (uvTilesEl) uvTilesEl.value = tiles;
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
  const m = currentMesh();
  const next = (index === null || index === undefined || !m.tris[index]) ? null : index;
  if (next !== selectedTri) {
    uvSelectedCorner = null;
    uvInputSession = null;
  }
  selectedTri = next;
  if (selectedTri !== null) selectedVertex = null;
  syncSelectionClasses();
  updateCountsAndStatus();
  if (ui.tab === "uv") syncUVPanel();
  markDirty();
}

// --------------------------------------------------------------- status/check

function updateCountsAndStatus() {
  const m = currentMesh();
  $("tab-verts-count").textContent = m.verts.length;
  $("tab-tris-count").textContent = m.tris.length;
  $("tab-textures-count").textContent = project.textures.length;
  let s = `slot ${m.slot} "${m.name}" · V ${m.verts.length} · T ${m.tris.length} · ${meshByteSize(m)} bytes`;
  if (m.textureId) {
    const tex = meshTexture(m);
    s += tex ? ` · tex "${tex.name}"${hasUsableUVs(m) ? "" : " (UVs missing)"}` : " · missing texture";
  }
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

  let totalBytes = 0, totalVBytes = 0, totalTBytes = 0, totalUvBytes = 0, texturedMeshCount = 0, errorCount = 0, warnCount = 0;
  const groups = [];
  project.meshes.forEach((m) => {
    const tex = meshTexture(m);
    const res = validateMesh(m, tex);
    const issues = res.issues.slice();
    if (m.textureId && !tex) {
      issues.unshift({ level: "error", msg: `Assigned texture "${m.textureId}" does not exist.` });
    }
    totalBytes += res.stats.bytes;
    totalVBytes += res.stats.vbytes;
    totalTBytes += res.stats.tbytes;
    totalUvBytes += res.stats.uvbytes;
    if (res.stats.textured) texturedMeshCount++;
    for (const iss of issues) {
      if (iss.level === "error") errorCount++; else if (iss.level === "warn") warnCount++;
    }
    const issuesHtml = issues.length
      ? issues.map((iss) => `<div class="issue ${iss.level}"><span class="tag">${iss.level}</span><span>${esc(iss.msg)}</span></div>`).join("")
      : `<div class="issue ok">✓ No problems found.</div>`;
    groups.push(`
      <div class="issue-group">
        <h3>slot ${m.slot} · ${esc(m.name)} <span class="mono" style="color:var(--muted)">V ${res.stats.vcount} · T ${res.stats.tcount} · ${res.stats.bytes} B${tex ? ` · tex ${esc(tex.name)}` : ""}</span></h3>
        ${issuesHtml}
      </div>`);
  });

  const textureGroups = [];
  const bankRanges = new Map();
  project.textures.forEach((tex) => {
    const issues = [];
    const block = getTextureBlockInfo(tex);
    const blockBytes = block.meta ? block.meta.blockBytes : 0;
    if (block.error) issues.push({ level: "error", msg: "Cannot encode texture block: " + block.error });
    if (!isValidTextureSize(tex.width) || !isValidTextureSize(tex.height)) {
      issues.push({ level: "error", msg: `Texture size ${tex.width}×${tex.height} must be a power of two from 2 to 256.` });
    }
    if (tex.palette.length !== paletteColorCount(tex.bpp) || tex.pixels.length !== tex.width * tex.height) {
      issues.push({ level: "error", msg: "Palette or pixel grid size does not match the texture dimensions/bpp." });
    }
    const end = tex.offset + blockBytes;
    if (!Number.isInteger(tex.bank) || tex.bank < 0 || tex.bank > 255) issues.push({ level: "error", msg: `Bank ${tex.bank} is outside 0..255.` });
    if (!Number.isInteger(tex.offset) || tex.offset < 0 || tex.offset > 65535) issues.push({ level: "error", msg: `Offset ${tex.offset} is outside 0..65535.` });
    if (blockBytes && end > 65536) {
      issues.push({ level: "error", msg: `Block is ${blockBytes} bytes at offset ${tex.offset}, past the 64 KB bank boundary (end ${end}). Move it earlier or lower the size/bpp.` });
    }
    if (blockBytes && end <= 65536) {
      const list = bankRanges.get(tex.bank) || [];
      for (const other of list) {
        if (tex.offset < other.end && end > other.start) {
          issues.push({ level: "error", msg: `Overlaps texture "${other.name}" (${other.start}..${other.end}) in bank ${tex.bank}. Move one block to a different offset or bank.` });
        }
      }
      list.push({ name: tex.name, start: tex.offset, end });
      bankRanges.set(tex.bank, list);
    }
    for (const iss of issues) { if (iss.level === "error") errorCount++; else warnCount++; }
    const issuesHtml = issues.length
      ? issues.map((iss) => `<div class="issue ${iss.level}"><span class="tag">${iss.level}</span><span>${esc(iss.msg)}</span></div>`).join("")
      : `<div class="issue ok">✓ Texture block fits its ROM bank.</div>`;
    textureGroups.push(`
      <div class="issue-group">
        <h3>texture · ${esc(tex.name)} <span class="mono" style="color:var(--muted)">${tex.width}×${tex.height} · ${tex.bpp}bpp · bank ${tex.bank} @ ${tex.offset}${blockBytes ? ` · ${blockBytes} B` : ""}</span></h3>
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
    const breakdown = `V ${totalVBytes} + T ${totalTBytes}${totalUvBytes ? ` + UV ${totalUvBytes}` : ""}`;
    globalParts.push(`<div class="issue-group"><div class="issue info"><span class="tag">info</span><span>Total mesh data: ${totalBytes} bytes (${breakdown}) of ${ramBytes} bytes RAM (${project.ramHeight} height). ${Math.max(0, ramBytes - totalBytes)} bytes remain for code, other data and the exported program's BMP header/tables.</span></div></div>`);
  }
  if (texturedMeshCount > 0) {
    try {
      const rom = buildRomImage(project, { allMeshes: true });
      globalParts.push(`<div class="issue-group"><div class="issue info"><span class="tag">info</span><span>Textured export: ${rom.entries.length} unique texture block(s), ${rom.totalBytes} bytes across ${rom.bankCount} ROM bank(s). Import the .bsrom from the Export tab in Bssembler before running the program.</span></div></div>`);
    } catch (err) {
      if (!errorCount) errorCount++;
      globalParts.push(`<div class="issue-group"><div class="issue error"><span class="tag">error</span><span>Textured export blocked: ${esc(err && err.message ? err.message : String(err))}</span></div></div>`);
    }
  } else {
    globalParts.push(`<div class="issue-group"><div class="issue info"><span class="tag">info</span><span>No textured meshes: exported programs are flat-shaded and need no .bsrom import.</span></div></div>`);
  }
  $("check-list").innerHTML = globalParts.join("") + groups.join("") + textureGroups.join("");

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
    <tr>
      <td>${r.slot}</td><td>${esc(r.name)}</td>
      <td>${r.vcount} @ ${r.vaddr}</td>
      <td>${r.tcount} @ ${r.taddr}</td>
      <td>${r.textured ? `${r.tcount} @ ${r.uvaddr}` : "&mdash;"}</td>
      <td>${r.vbytes + r.tbytes + r.uvbytes}</td>
      <td>${r.textured ? `textured &middot; ${esc(r.textureName || r.textureId)} &middot; bank ${r.texBank} @ ${r.texAddr}` : "flat"}</td>
    </tr>`).join("");
  let html = `<table>
    <thead><tr><th>slot</th><th>mesh</th><th>verts @ RAM</th><th>tris @ RAM</th><th>UVs @ RAM</th><th>bytes</th><th>shading</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
  const uvBytes = res.pkg.table.reduce((n, r) => n + r.uvbytes, 0);
  const end = res.pkg.endAddress;
  const ramBytes = res.ramBytes;
  const fitCls = res.fits ? "ok" : "bad";
  html += `<div style="margin-top:5px">Data bytes: <b>${res.pkg.totalBytes}</b>${uvBytes ? ` (incl. ${uvBytes} UV bytes)` : ""} &middot; RAM ${ramBytes} B (ramh16(${res.ramHeight})) &middot; end address ${end} &middot; <span class="${fitCls}">${res.fits ? "fits in RAM" : "DOES NOT FIT in RAM"}</span></div>`;
  if (mode === "standalone") {
    html += `<div>Program size: <b>${res.programBytes}</b> bytes &middot; mesh data starts at RAM address <b>${res.dataStart}</b></div>`;
    html += `<div>Layout check: <span class="${res.verified ? "ok" : "bad"}">${res.verified ? "verified &mdash; embedded blob and MESHDEF/TEXMESHDEF addresses match the compiled binary" : "mismatch &mdash; please report"}</span></div>`;
  } else {
    html += `<div>Blob address supplied by you: <b>${res.baseAddress}</b>. Run the meshdef/texmeshdef lines before your main loop and append the <span class="mono">bmp(1, 8, ...)</span> line after <span class="mono">ext()</span>.</div>`;
  }
  if (res.pkg.textureBlocks && res.pkg.textureBlocks.length) {
    html += `<div>Textured export: import the <span class="mono">.bsrom</span> below first (${res.pkg.textureBlocks.length} texture block(s) in ROM).</div>`;
  }
  $("export-info").innerHTML = html;
}

function setRomButtonsDisabled(disabled) {
  const copyBtn = $("export-rom-copy");
  const dlBtn = $("export-rom-download");
  if (copyBtn) copyBtn.disabled = disabled;
  if (dlBtn) dlBtn.disabled = disabled;
}

function resetRomExport(message) {
  exportRomResult = null;
  exportRomText = "";
  $("export-rom-out").value = "";
  $("export-rom-info").innerHTML = `<div class="bad">${esc(message)}</div>`;
  $("export-rom-note").textContent = "";
  setRomButtonsDisabled(true);
}

function renderRomInfo(rom, err) {
  if (err) {
    resetRomExport("ROM export failed: " + (err && err.message ? err.message : String(err)));
    $("export-rom-note").textContent = "Fix the texture/bank issues listed in the Check tab, then export again.";
    return;
  }
  exportRomResult = rom;
  exportRomText = rom && !rom.empty ? rom.text : "";
  $("export-rom-out").value = exportRomText;
  const has = !!exportRomText;
  setRomButtonsDisabled(!has);
  if (!rom || rom.empty) {
    $("export-rom-info").innerHTML = `<div>No textured meshes in this export selection &mdash; no <span class="mono">.bsrom</span> import is needed.</div>`;
    $("export-rom-note").textContent = "Flat meshes run without a ROM image. Assign a texture to a mesh to generate one here.";
    return;
  }
  const rows = rom.entries.map((e) => `
    <tr><td>${esc(e.name)}</td><td>${e.width}&times;${e.height} ${e.bpp}bpp</td><td>${e.bank} @ ${e.offset}</td><td>${e.length} B (end ${e.end})</td></tr>`).join("");
  const bankList = rom.banks.map((b) => `bank ${b.bank}: ${b.usedEnd} B used, ${b.storedBytes} B stored${b.trimmedTrailingZeros ? ` (${b.trimmedTrailingZeros} trailing zeros trimmed)` : ""}`).join("; ");
  $("export-rom-info").innerHTML = `<table>
    <thead><tr><th>texture</th><th>format</th><th>bank @ offset</th><th>block</th></tr></thead>
    <tbody>${rows}</tbody></table>
    <div style="margin-top:5px">ROM blocks: <b>${rom.entries.length}</b> &middot; block bytes: <b>${rom.totalBytes}</b> &middot; banks: <b>${rom.bankCount}</b> &middot; stored bank bytes: <b>${rom.storedBytes}</b></div>
    <div>${esc(bankList)}</div>`;
  $("export-rom-note").textContent = "Save this .bsrom next to the .bs file, import it in Bssembler with Import .bsrom before compiling/running, then press Emulate. TEXMESHDEF stores the bank and offset, so ROMB does not need to be called.";
}

async function runExport() {
  if (ui.tab !== "export") return;
  const seq = ++exportSeq;
  const mode = $("exp-mode").value;
  const allMeshes = $("exp-all").checked;
  const meshes = exportMeshes();
  if (!meshes.some((m) => m.verts.length && m.tris.length)) {
    exportResult = null;
    exportText = "";
    $("export-out").value = "";
    $("export-info").innerHTML = `<div class="bad">Nothing to export: add vertices and triangles first.</div>`;
    resetRomExport("Nothing to export.");
    return;
  }
  try {
    if (mode === "standalone") {
      const res = await buildStandalone(project, { ramHeight: project.ramHeight, allMeshes });
      if (seq !== exportSeq) return;
      exportResult = res;
      exportText = res.program;
      $("export-out").value = res.program;
      renderExportInfo(res, mode);
      $("export-note").textContent = "Paste into Bssembler and press Compile Bscript - the program is complete and runnable once its .bsrom (if any) is imported. Mesh tables, UV tables and ROM bank/offset arguments are embedded and filled in automatically for the preview camera and transforms.";
    } else {
      const baseAddress = clamp(Math.round(Number($("snippet-addr").value) || 0), 1, 65535);
      const res = buildSnippet(project, { ramHeight: project.ramHeight, allMeshes, baseAddress });
      if (seq !== exportSeq) return;
      exportResult = res;
      exportText = res.text;
      $("export-out").value = res.text;
      renderExportInfo(res, mode);
      $("export-note").textContent = "For an existing program: compile it first, then set the data address to (compiled binary size in bytes) + 3. Keep the meshdef/texmeshdef lines before your frame loop and put the bmp(1, 8, ...) line last, right after ext(), so the blob lands at that address.";
    }
  } catch (err) {
    if (seq !== exportSeq) return;
    exportResult = null;
    exportText = "";
    $("export-out").value = "";
    $("export-info").innerHTML = `<div class="bad">Export failed: ${esc(err && err.message ? err.message : String(err))}</div>`;
    $("export-note").textContent = "";
  }
  if (seq !== exportSeq) return;
  let romRes = null, romErr = null;
  try { romRes = buildRomImage(project, { allMeshes }); } catch (err) { romErr = err; }
  if (seq !== exportSeq) return;
  renderRomInfo(romRes, romErr);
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

// ------------------------------------------------------------- textures UI

function uniqueTextureName(base) {
  const names = new Set(project.textures.map((t) => t.name));
  const clean = String(base || "texture").slice(0, 32);
  if (!names.has(clean)) return clean;
  for (let i = 2; i < 2000; i++) {
    const n = (clean + i).slice(0, 32);
    if (!names.has(n)) return n;
  }
  return clean.slice(0, 24) + Date.now();
}

function normalizeTextureSelection() {
  if (!project.textures.some((t) => t.id === currentTextureId)) {
    currentTextureId = project.textures.length ? project.textures[0].id : null;
  }
  ui.texture = currentTextureId;
}

function drawTexturePreview(tex) {
  const canvas = $("tex-preview");
  if (!canvas || !tex) return;
  canvas.width = tex.width;
  canvas.height = tex.height;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(tex.width, tex.height);
  const pal = texturePaletteRgb(tex);
  const colors = paletteColorCount(tex.bpp);
  const data = img.data;
  for (let i = 0; i < tex.width * tex.height; i++) {
    const c = pal[tex.pixels[i] & (colors - 1)] || [0, 0, 0];
    data[i * 4] = c[0];
    data[i * 4 + 1] = c[1];
    data[i * 4 + 2] = c[2];
    data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

function drawSourcePreview(tex) {
  const canvas = $("tex-source-preview");
  if (!canvas) return;
  const seq = drawSourcePreview._seq = (drawSourcePreview._seq || 0) + 1;
  if (!tex || !tex.source) {
    canvas.classList.add("hidden");
    return;
  }
  const img = new Image();
  img.onload = () => {
    if (seq !== drawSourcePreview._seq || currentTextureId !== tex.id) return;
    canvas.width = img.naturalWidth || tex.width;
    canvas.height = img.naturalHeight || tex.height;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    canvas.classList.remove("hidden");
  };
  img.onerror = () => { canvas.classList.add("hidden"); };
  img.src = tex.source;
}

function updateTextureInfo(tex) {
  const infoEl = $("tex-info");
  if (!infoEl || !tex) return;
  const block = getTextureBlockInfo(tex);
  const keyText = tex.transparentIndex == null ? "opaque" : `color key index ${tex.transparentIndex}`;
  let html = `<div><b>${esc(tex.name)}</b> · ${tex.width}×${tex.height} · ${tex.bpp} bpp (${paletteColorCount(tex.bpp)} colors) · ${keyText}</div>`;
  if (block.error) {
    html += `<div class="bad">${esc(block.error)}</div>`;
  } else {
    const meta = block.meta;
    const end = tex.offset + meta.blockBytes;
    const fits = tex.bank >= 0 && tex.bank <= 255 && tex.offset >= 0 && end <= 65536;
    html += `<div>Block: <b>${meta.blockBytes}</b> B (8 header + ${meta.paletteBytes} palette + ${meta.pixelBytes} pixels)</div>`;
    html += `<div>ROM bank ${tex.bank} @ offset ${tex.offset} &rarr; end ${end} · <span class="${fits ? "ok" : "bad"}">${fits ? "fits bank" : "overflows bank"}</span></div>`;
  }
  infoEl.innerHTML = html;
}

function rebuildTextureList() {
  const box = $("texture-list");
  if (!box) return;
  if (!project.textures.length) {
    box.innerHTML = "";
    return;
  }
  box.innerHTML = project.textures.map((t) => {
    const block = getTextureBlockInfo(t);
    const bytes = block.meta ? block.meta.blockBytes : "?";
    return `<button class="texture-item ${t.id === currentTextureId ? "active" : ""}" data-texture="${esc(t.id)}" title="${esc(t.name)} · ${t.width}×${t.height} ${t.bpp}bpp · bank ${t.bank} @ ${t.offset}">
      <span class="t-name">${esc(t.name)}</span>
      <span class="t-meta">${t.width}×${t.height} ${t.bpp}bpp · B${t.bank}@${t.offset} · ${bytes}B</span>
    </button>`;
  }).join("");
}

function rebuildTextureEditor() {
  const tex = currentTexture();
  const controls = $("tex-controls");
  const empty = $("tex-empty");
  if (!controls || !empty) return;
  if (!tex) {
    controls.classList.add("hidden");
    empty.classList.remove("hidden");
    return;
  }
  controls.classList.remove("hidden");
  empty.classList.add("hidden");
  $("tex-name").value = tex.name;
  $("tex-bank").value = tex.bank;
  $("tex-offset").value = tex.offset;
  $("tex-width").value = String(tex.width);
  $("tex-height").value = String(tex.height);
  $("tex-bpp").value = String(tex.bpp);
  if ($("tex-transparent")) {
    $("tex-transparent").max = String(paletteColorCount(tex.bpp) - 1);
    $("tex-transparent").value = tex.transparentIndex == null ? "" : String(tex.transparentIndex);
  }
  drawTexturePreview(tex);
  drawSourcePreview(tex);
  updateTextureInfo(tex);
  const colors = paletteColorCount(tex.bpp);
  let swatches = "";
  for (let i = 0; i < colors; i++) {
    swatches += `<label class="pal-swatch" title="Palette index ${i}"><input type="color" data-pal="${i}" value="${normalizeHex(tex.palette[i], "#000000")}"><span>${i}</span></label>`;
  }
  $("tex-palette").innerHTML = swatches;
}

function refreshTexturePanels() {
  normalizeTextureSelection();
  rebuildTextureList();
  rebuildTextureEditor();
  rebuildTextureAssignment();
}

function bindTextures() {
  $("texture-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-texture]");
    if (!btn) return;
    currentTextureId = btn.dataset.texture;
    ui.texture = currentTextureId;
    rebuildTextureList();
    rebuildTextureEditor();
    scheduleSave();
  });

  $("tex-new").addEventListener("click", () => {
    const id = uniqueTextureId(project.textures);
    const tex = makeBlankTexture({ id, name: uniqueTextureName("texture") });
    project.textures.push(tex);
    currentTextureId = id;
    invalidateTextureCache();
    refreshTexturePanels();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Added blank texture "${tex.name}" (${tex.width}×${tex.height} ${tex.bpp}bpp). Assign it to a mesh in the Model card.`);
  });

  $("tex-import").addEventListener("click", () => $("input-texture").click());
  $("input-texture").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    let url = "";
    try {
      url = URL.createObjectURL(file);
      const img = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("could not decode image"));
        im.src = url;
      });
      const w = nearestPowerOfTwo(img.naturalWidth || img.width || 16);
      const h = nearestPowerOfTwo(img.naturalHeight || img.height || 16);
      const cv = document.createElement("canvas");
      cv.width = w; cv.height = h;
      const ctx = cv.getContext("2d");
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = (img.naturalWidth !== w || img.naturalHeight !== h);
      ctx.drawImage(img, 0, 0, w, h);
      const rgba = ctx.getImageData(0, 0, w, h).data;
      const id = uniqueTextureId(project.textures);
      const base = file.name.replace(/\.[^.]+$/, "").slice(0, 24) || "texture";
      const tex = textureFromRgba(rgba, w, h, 4, { id, name: uniqueTextureName(base) });
      tex.source = cv.toDataURL("image/png");
      project.textures.push(tex);
      currentTextureId = id;
      ui.texture = id;
      invalidateTextureCache();
      refreshTexturePanels();
      updateCountsAndStatus();
      markDirty();
      scheduleSave();
      scheduleRefreshPanels();
      setTemporaryStatus(`Imported ${file.name} as ${w}×${h} 4bpp texture "${tex.name}".`);
    } catch (err) {
      alert("Could not import image: " + (err && err.message ? err.message : err));
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  });

  $("tex-duplicate").addEventListener("click", () => {
    const src = currentTexture();
    if (!src) { setTemporaryStatus("No texture selected to duplicate."); return; }
    const id = uniqueTextureId(project.textures);
    const copy = cloneTexture(src, id, uniqueTextureName(src.name + "_copy"));
    project.textures.push(copy);
    currentTextureId = id;
    ui.texture = id;
    invalidateTextureCache();
    refreshTexturePanels();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Duplicated texture as "${copy.name}".`);
  });

  $("tex-delete").addEventListener("click", () => {
    const tex = currentTexture();
    if (!tex) return;
    if (!confirm(`Delete texture "${tex.name}"? Meshes using it will become flat.`)) return;
    project.textures = project.textures.filter((t) => t.id !== tex.id);
    for (const m of project.meshes) {
      if (m.textureId === tex.id) { m.textureId = null; m.uvs = null; }
    }
    invalidateTextureCache(tex.id);
    currentTextureId = project.textures.length ? project.textures[0].id : null;
    if (!project.textures.some((t) => t.id === currentTextureId)) currentTextureId = project.textures.length ? project.textures[0].id : null;
    ui.texture = currentTextureId;
    refreshTexturePanels();
    syncMeshCard();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Deleted texture "${tex.name}".`);
  });

  $("tex-name").addEventListener("input", (e) => {
    const tex = currentTexture();
    if (!tex) return;
    tex.name = e.target.value.slice(0, 32) || "texture";
    rebuildTextureList();
    rebuildTextureAssignment();
    updateTextureInfo(tex);
    updateCountsAndStatus();
    scheduleSave();
    scheduleRefreshPanels();
  });

  $("tex-bank").addEventListener("input", (e) => {
    const tex = currentTexture();
    if (!tex) return;
    const v = Math.round(Number(e.target.value));
    if (!Number.isFinite(v)) return;
    tex.bank = clamp(v, 0, 255);
    rebuildTextureList();
    updateTextureInfo(tex);
    scheduleSave();
    scheduleRefreshPanels();
  });
  $("tex-bank").addEventListener("change", (e) => {
    const tex = currentTexture();
    if (tex) e.target.value = tex.bank;
  });

  $("tex-offset").addEventListener("input", (e) => {
    const tex = currentTexture();
    if (!tex) return;
    const v = Math.round(Number(e.target.value));
    if (!Number.isFinite(v)) return;
    tex.offset = clamp(v, 0, 65535);
    rebuildTextureList();
    updateTextureInfo(tex);
    scheduleSave();
    scheduleRefreshPanels();
  });
  $("tex-offset").addEventListener("change", (e) => {
    const tex = currentTexture();
    if (tex) e.target.value = tex.offset;
  });

  $("tex-width").addEventListener("change", (e) => {
    const tex = currentTexture();
    if (!tex) return;
    const nw = clamp(Math.round(Number(e.target.value) || tex.width), 2, 256);
    if (!isValidTextureSize(nw) || nw === tex.width) { e.target.value = String(tex.width); return; }
    tex.pixels = resamplePixelsNearest(tex.pixels, tex.width, tex.height, nw, tex.height);
    tex.width = nw;
    invalidateTextureCache(tex.id);
    refreshTexturePanels();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Resized texture to ${tex.width}×${tex.height}. Re-run Box-project UVs to remap faces.`);
  });

  $("tex-height").addEventListener("change", (e) => {
    const tex = currentTexture();
    if (!tex) return;
    const nh = clamp(Math.round(Number(e.target.value) || tex.height), 2, 256);
    if (!isValidTextureSize(nh) || nh === tex.height) { e.target.value = String(tex.height); return; }
    tex.pixels = resamplePixelsNearest(tex.pixels, tex.width, tex.height, tex.width, nh);
    tex.height = nh;
    invalidateTextureCache(tex.id);
    refreshTexturePanels();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Resized texture to ${tex.width}×${tex.height}. Re-run Box-project UVs to remap faces.`);
  });

  $("tex-bpp").addEventListener("change", (e) => {
    const tex = currentTexture();
    if (!tex) return;
    const nbpp = Number(e.target.value);
    if (!TEXTURE_BPPS.includes(nbpp) || nbpp === tex.bpp) { e.target.value = String(tex.bpp); return; }
    const idx = project.textures.indexOf(tex);
    const updated = requantizeTexture(tex, nbpp);
    project.textures[idx] = updated;
    invalidateTextureCache(updated.id);
    refreshTexturePanels();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Re-quantized "${updated.name}" to ${updated.bpp}bpp (${paletteColorCount(updated.bpp)} colors).`);
  });

  if ($("tex-transparent")) {
    $("tex-transparent").addEventListener("change", (e) => {
      const tex = currentTexture();
      if (!tex) return;
      const raw = e.target.value.trim();
      const colors = paletteColorCount(tex.bpp);
      if (raw === "") {
        tex.transparentIndex = null;
      } else {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n >= colors) {
          e.target.value = tex.transparentIndex == null ? "" : String(tex.transparentIndex);
          setTemporaryStatus(`Transparent index must be an integer from 0 to ${colors - 1}.`);
          return;
        }
        tex.transparentIndex = n;
      }
      invalidateTextureCache(tex.id);
      refreshTexturePanels();
      updateCountsAndStatus();
      markDirty();
      scheduleSave();
      scheduleRefreshPanels();
      setTemporaryStatus(tex.transparentIndex == null
        ? `"${tex.name}" is opaque (color key off).`
        : `"${tex.name}" treats palette index ${tex.transparentIndex} as transparent.`);
    });
  }

  $("tex-auto").addEventListener("click", () => {
    const tex = currentTexture();
    if (!tex) return;
    const idx = project.textures.indexOf(tex);
    const updated = requantizeTexture(tex, tex.bpp, tex.width, tex.height);
    project.textures[idx] = updated;
    invalidateTextureCache(updated.id);
    refreshTexturePanels();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Auto-quantized "${updated.name}" (${updated.bpp}bpp).`);
  });

  $("tex-apply-preset").addEventListener("click", () => {
    const tex = currentTexture();
    if (!tex) return;
    const AssetCore = globalThis.BssAssetCore;
    if (!AssetCore || !AssetCore.makePresetPalette) { setTemporaryStatus("BssAssetCore palette helper is unavailable."); return; }
    const name = $("tex-preset").value || "builtin";
    const count = paletteColorCount(tex.bpp);
    const rgb = AssetCore.makePresetPalette(name, count);
    const hex = rgb.map((c) => "#" + [c[0], c[1], c[2]].map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join(""));
    const idx = project.textures.indexOf(tex);
    const updated = remapTextureToPalette(tex, hex);
    project.textures[idx] = updated;
    invalidateTextureCache(updated.id);
    refreshTexturePanels();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Applied ${name} preset palette to "${updated.name}".`);
  });

  $("tex-palette").addEventListener("input", (e) => {
    const inp = e.target.closest("input[data-pal]");
    if (!inp) return;
    const tex = currentTexture();
    if (!tex) return;
    const i = Number(inp.dataset.pal);
    if (!Number.isInteger(i) || i < 0 || i >= tex.palette.length) return;
    tex.palette[i] = normalizeHex(inp.value, "#000000");
    invalidateTextureCache(tex.id);
    drawTexturePreview(tex);
    updateTextureInfo(tex);
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
  });

  $("mesh-texture").addEventListener("change", (e) => {
    const m = currentMesh();
    const id = e.target.value || null;
    if (!id) {
      m.textureId = null;
    } else {
      const tex = textureById(id);
      if (!tex) { e.target.value = ""; return; }
      m.textureId = id;
      if (!hasUsableUVs(m)) {
        const tiles = clamp(Number($("mesh-uv-tiles").value) || 1, 0.0625, 64);
        ui.uvTiles = tiles;
        boxProjectUVs(m, tex, tiles);
      }
    }
    modelRevision++;
    resetUVHistory();
    uvSelectedCorner = null;
    uvInputSession = null;
    if (ui.tab === "uv") syncUVPanel();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(m.textureId ? `Assigned texture "${textureById(m.textureId).name}" to "${m.name}".` : `"${m.name}" is now flat-shaded.`);
  });

  $("mesh-uv-tiles").addEventListener("input", (e) => {
    setUVTiles(e.target.value, "mesh-uv-tiles");
  });
  $("mesh-uv-tiles").addEventListener("change", (e) => {
    setUVTiles(e.target.value, "mesh-uv-tiles");
    e.target.value = ui.uvTiles;
    const other = $("uv-proj-tiles");
    if (other) other.value = ui.uvTiles;
  });

  $("mesh-uv-box").addEventListener("click", () => {
    const m = currentMesh();
    const tex = meshTexture(m);
    if (!tex) { setTemporaryStatus("Assign a texture to this mesh first."); return; }
    const tiles = currentUVTiles();
    boxProjectUVs(m, tex, tiles);
    if (ui.tab === "uv") syncUVPanel();
    updateCountsAndStatus();
    markDirty();
    scheduleSave();
    scheduleRefreshPanels();
    setTemporaryStatus(`Box-projected UVs for "${m.name}" using "${tex.name}" at ${tiles} tile(s)/unit.`);
  });

  normalizeTextureSelection();
  rebuildTextureList();
  rebuildTextureEditor();
}

// ---------------------------------------------------------------- UV editor

const UV_CORNER_COLORS = ["#ffd84a", "#ff8b6b", "#7dff9b"];

function cloneUVTable(uvs) {
  if (!Array.isArray(uvs)) return null;
  return uvs.map((u) => (Array.isArray(u) ? u.slice(0, 6) : [0, 0, 0, 0, 0, 0]));
}

function uvTablesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    for (let k = 0; k < 6; k++) {
      if ((Number(a[i] && a[i][k]) || 0) !== (Number(b[i] && b[i][k]) || 0)) return false;
    }
  }
  return true;
}

function makeUVHistoryEntry(before, after, meshIndex = project.current) {
  if (!before || !after || uvTablesEqual(before, after)) return null;
  return { meshIndex, before: cloneUVTable(before), after: cloneUVTable(after) };
}

function updateUVHistoryButtons() {
  const undo = $("uv-undo"), redo = $("uv-redo");
  if (undo) undo.disabled = uvHistory.undo.length === 0;
  if (redo) redo.disabled = uvHistory.redo.length === 0;
}

function resetUVHistory() {
  uvHistory.undo.length = 0;
  uvHistory.redo.length = 0;
  uvInputSession = null;
  updateUVHistoryButtons();
}

function pushUVHistoryEntry(entry) {
  if (!entry) return false;
  uvHistory.undo.push(entry);
  if (uvHistory.undo.length > UV_HISTORY_LIMIT) uvHistory.undo.shift();
  uvHistory.redo.length = 0;
  updateUVHistoryButtons();
  return true;
}

function finishUVInputHistory() {
  const session = uvInputSession;
  uvInputSession = null;
  if (!session || session.meshIndex !== project.current) return;
  const mesh = project.meshes[session.meshIndex];
  if (!mesh) return;
  pushUVHistoryEntry(makeUVHistoryEntry(session.before, cloneUVTable(mesh.uvs), session.meshIndex));
}

function applyUVHistoryEntry(entry, side) {
  if (!entry || entry.meshIndex !== project.current) return false;
  const mesh = project.meshes[entry.meshIndex];
  if (!mesh) return false;
  const source = side === "before" ? entry.before : entry.after;
  if (!source) return false;
  mesh.uvs = cloneUVTable(source);
  uvInputSession = null;
  if (selectedTri !== null && !mesh.tris[selectedTri]) {
    selectedTri = mesh.tris.length ? clamp(selectedTri, 0, mesh.tris.length - 1) : null;
  }
  uvAfterEdit();
  updateUVHistoryButtons();
  return true;
}

function undoUV() {
  finishUVInputHistory();
  const entry = uvHistory.undo.pop();
  if (!entry) { setTemporaryStatus("Nothing to undo in the UV editor."); updateUVHistoryButtons(); return; }
  if (!applyUVHistoryEntry(entry, "before")) { updateUVHistoryButtons(); return; }
  uvHistory.redo.push(entry);
  updateUVHistoryButtons();
  setTemporaryStatus("Undid UV edit.");
}

function redoUV() {
  finishUVInputHistory();
  const entry = uvHistory.redo.pop();
  if (!entry) { setTemporaryStatus("Nothing to redo in the UV editor."); updateUVHistoryButtons(); return; }
  if (!applyUVHistoryEntry(entry, "after")) { updateUVHistoryButtons(); return; }
  uvHistory.undo.push(entry);
  if (uvHistory.undo.length > UV_HISTORY_LIMIT) uvHistory.undo.shift();
  updateUVHistoryButtons();
  setTemporaryStatus("Redid UV edit.");
}

function nudgeUVSelection(deltaU, deltaV) {
  const ctx = uvContext();
  if (!ctx) return;
  const { mesh } = ctx;
  if (selectedTri === null || !Array.isArray(mesh.uvs) || !Array.isArray(mesh.uvs[selectedTri])) {
    setTemporaryStatus("Select a triangle in the UV editor to nudge its UVs.");
    return;
  }
  const u = mesh.uvs[selectedTri];
  const before = cloneUVTable(mesh.uvs);
  const du = Math.round(deltaU * UV_RAW_PER_TEXEL);
  const dv = Math.round(deltaV * UV_RAW_PER_TEXEL);
  if (uvSelectedCorner !== null) {
    const iu = uvSelectedCorner * 2, iv = iu + 1;
    u[iu] = clamp(u[iu] + du, 0, MAX_UV);
    u[iv] = clamp(u[iv] + dv, 0, MAX_UV);
  } else {
    for (let c = 0; c < 3; c++) {
      u[c * 2] = clamp(u[c * 2] + du, 0, MAX_UV);
      u[c * 2 + 1] = clamp(u[c * 2 + 1] + dv, 0, MAX_UV);
    }
  }
  const entry = makeUVHistoryEntry(before, cloneUVTable(mesh.uvs));
  if (!entry) return;
  pushUVHistoryEntry(entry);
  uvDragChanged();
  const target = uvSelectedCorner !== null ? `corner ${uvSelectedCorner}` : `triangle ${selectedTri}`;
  setTemporaryStatus(`Nudged ${target} by (${deltaU}, ${deltaV}) texel.`);
}

function resetUVState() {
  uvView = { cx: null, cy: null, scale: null, key: null };
  uvBgDirty = true;
  uvDrag = null;
  uvHoverCorner = null;
  uvHoverUV = null;
  uvTexBitmap = null;
  uvTexBitmapId = null;
  uvSelectedCorner = null;
  resetUVHistory();
  modelRevision++;
}

function fmtTexel(texel) {
  const t = Math.round((Number(texel) || 0) * 10000) / 10000;
  return String(t);
}

function fmtUV(raw) {
  return fmtTexel((Number(raw) || 0) / UV_RAW_PER_TEXEL);
}

function currentUVTiles() {
  const fromUi = Number(ui.uvTiles);
  if (Number.isFinite(fromUi) && fromUi > 0) return clamp(fromUi, 0.0625, 64);
  const el = $("uv-proj-tiles") || $("mesh-uv-tiles");
  const fromEl = el ? Number(el.value) : NaN;
  return Number.isFinite(fromEl) && fromEl > 0 ? clamp(fromEl, 0.0625, 64) : 1;
}

function setUVTiles(value, sourceId) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return;
  ui.uvTiles = clamp(v, 0.0625, 64);
  for (const id of ["mesh-uv-tiles", "uv-proj-tiles"]) {
    const el = $(id);
    if (el && id !== sourceId) el.value = ui.uvTiles;
  }
  scheduleSave();
}

function uvContext() {
  const mesh = currentMesh();
  const tex = meshTexture(mesh);
  if (!tex) { setTemporaryStatus("Assign a texture to this mesh in the Model card first."); return null; }
  if (!mesh.tris.length) { setTemporaryStatus("Current mesh has no triangles to UV-map."); return null; }
  if (!hasUsableUVs(mesh)) boxProjectUVs(mesh, tex, currentUVTiles());
  return { mesh, tex };
}

function uvScopeIndices(quiet = false) {
  if (ui.uvScope === "mesh") return null;
  const m = currentMesh();
  if (selectedTri === null || !m.tris[selectedTri]) {
    if (!quiet) setTemporaryStatus("Select a triangle first (or set Apply tools to Whole mesh).");
    return undefined;
  }
  return [selectedTri];
}

function uvViewKey(mesh, tex) {
  return `${project.current}:${mesh.textureId || ""}:${tex.id}:${tex.width}x${tex.height}`;
}

function fitTextureView(tex) {
  const m = Math.max(tex.width, tex.height);
  uvView.cx = tex.width / 2;
  uvView.cy = tex.height / 2;
  uvView.scale = (UV_SIZE * 0.8) / m;
  uvBgDirty = true;
}

function ensureUVView() {
  const mesh = currentMesh();
  const tex = meshTexture(mesh);
  if (!tex) return;
  const key = uvViewKey(mesh, tex);
  if (uvView.key !== key || !(uvView.scale > 0) || !Number.isFinite(uvView.cx) || !Number.isFinite(uvView.cy)) {
    uvView.key = key;
    fitTextureView(tex);
  }
}

function fitSelectedView() {
  const mesh = currentMesh();
  const tex = meshTexture(mesh);
  if (!tex) return;
  const indices = selectedTri !== null && mesh.tris[selectedTri] ? [selectedTri] : null;
  const b = uvBounds(mesh, indices);
  if (!b) {
    fitTextureView(tex);
    uvBgDirty = true;
    drawUVCanvas();
    updateUVInfo();
    return;
  }
  const minU = b.minU / UV_RAW_PER_TEXEL, maxU = b.maxU / UV_RAW_PER_TEXEL;
  const minV = b.minV / UV_RAW_PER_TEXEL, maxV = b.maxV / UV_RAW_PER_TEXEL;
  const spanU = Math.max(maxU - minU, 1), spanV = Math.max(maxV - minV, 1);
  const fitScale = (UV_SIZE * 0.8) / Math.max(tex.width, tex.height);
  const scale = clamp(Math.min((UV_SIZE * 0.8) / spanU, (UV_SIZE * 0.8) / spanV), fitScale * 0.25, 96);
  uvView.cx = (minU + maxU) / 2;
  uvView.cy = (minV + maxV) / 2;
  uvView.scale = scale;
  uvBgDirty = true;
  drawUVCanvas();
  updateUVInfo();
}

function getUVTextureBitmap(tex) {
  if (uvTexBitmap && uvTexBitmapId === tex.id) return uvTexBitmap;
  const cv = document.createElement("canvas");
  cv.width = tex.width;
  cv.height = tex.height;
  const ctx = cv.getContext("2d");
  const img = ctx.createImageData(tex.width, tex.height);
  const pal = texturePaletteRgb(tex);
  const colors = paletteColorCount(tex.bpp);
  const data = img.data;
  for (let i = 0; i < tex.width * tex.height; i++) {
    const c = pal[tex.pixels[i] & (colors - 1)] || [0, 0, 0];
    data[i * 4] = c[0];
    data[i * 4 + 1] = c[1];
    data[i * 4 + 2] = c[2];
    data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  uvTexBitmap = cv;
  uvTexBitmapId = tex.id;
  return cv;
}

function renderUVBackground() {
  if (!uvBgCanvas) {
    uvBgCanvas = document.createElement("canvas");
    uvBgCanvas.width = UV_SIZE;
    uvBgCanvas.height = UV_SIZE;
  }
  const bctx = uvBgCanvas.getContext("2d");
  bctx.setTransform(1, 0, 0, 1, 0, 0);
  bctx.imageSmoothingEnabled = false;
  bctx.fillStyle = "#0f1419";
  bctx.fillRect(0, 0, UV_SIZE, UV_SIZE);
  uvBgDirty = false;
  const mesh = currentMesh();
  const tex = meshTexture(mesh);
  if (!tex || !(uvView.scale > 0)) return;
  const texCv = getUVTextureBitmap(tex);
  const tw = tex.width, th = tex.height, sc = uvView.scale, half = UV_SIZE / 2;
  const cx = uvView.cx, cy = uvView.cy;
  const uMin = cx - half / sc, uMax = cx + half / sc;
  const vMin = cy - half / sc, vMax = cy + half / sc;
  const tx0 = Math.floor(uMin / tw), tx1 = Math.floor(uMax / tw);
  const ty0 = Math.floor(vMin / th), ty1 = Math.floor(vMax / th);
  const tileW = tw * sc, tileH = th * sc;
  const cols = tx1 - tx0 + 1, rows = ty1 - ty0 + 1;
  if (cols * rows <= 4096) {
    for (let ty = ty0; ty <= ty1; ty++) {
      const y = half + (ty * th - cy) * sc;
      for (let tx = tx0; tx <= tx1; tx++) {
        const x = half + (tx * tw - cx) * sc;
        bctx.drawImage(texCv, x, y, tileW, tileH);
      }
    }
  } else {
    bctx.fillStyle = "#26313d";
    bctx.fillRect(0, 0, UV_SIZE, UV_SIZE);
  }
  // Tile grid and origin tile outline.
  bctx.strokeStyle = "rgba(255,255,255,0.18)";
  bctx.lineWidth = 1;
  bctx.beginPath();
  for (let tx = tx0; tx <= tx1 + 1; tx++) {
    const x = Math.round(half + (tx * tw - cx) * sc) + 0.5;
    bctx.moveTo(x, 0);
    bctx.lineTo(x, UV_SIZE);
  }
  for (let ty = ty0; ty <= ty1 + 1; ty++) {
    const y = Math.round(half + (ty * th - cy) * sc) + 0.5;
    bctx.moveTo(0, y);
    bctx.lineTo(UV_SIZE, y);
  }
  bctx.stroke();
  const ox = half + (0 - cx) * sc, oy = half + (0 - cy) * sc;
  if (ox < UV_SIZE && oy < UV_SIZE && ox + tileW > 0 && oy + tileH > 0) {
    bctx.strokeStyle = "rgba(255,255,255,0.72)";
    bctx.lineWidth = 1.5;
    bctx.strokeRect(Math.round(ox) + 0.5, Math.round(oy) + 0.5, Math.round(tileW), Math.round(tileH));
  }
}

function uvToScreen(u, v) {
  return {
    x: UV_SIZE / 2 + (u - uvView.cx) * uvView.scale,
    y: UV_SIZE / 2 + (v - uvView.cy) * uvView.scale,
  };
}

function screenToUV(x, y) {
  return {
    u: uvView.cx + (x - UV_SIZE / 2) / uvView.scale,
    v: uvView.cy + (y - UV_SIZE / 2) / uvView.scale,
  };
}

function uvEventPos(e) {
  const rect = uvCanvas.getBoundingClientRect();
  return {
    x: (e.clientX - rect.left) / Math.max(1, rect.width) * UV_SIZE,
    y: (e.clientY - rect.top) / Math.max(1, rect.height) * UV_SIZE,
  };
}

function uvTriScreenPoints(u) {
  return [
    uvToScreen(u[0] / UV_RAW_PER_TEXEL, u[1] / UV_RAW_PER_TEXEL),
    uvToScreen(u[2] / UV_RAW_PER_TEXEL, u[3] / UV_RAW_PER_TEXEL),
    uvToScreen(u[4] / UV_RAW_PER_TEXEL, u[5] / UV_RAW_PER_TEXEL),
  ];
}

function drawUVCanvas() {
  if (!uvCtx) return;
  if (uvBgDirty || !uvBgCanvas) renderUVBackground();
  uvCtx.setTransform(1, 0, 0, 1, 0, 0);
  uvCtx.globalAlpha = 1;
  uvCtx.clearRect(0, 0, UV_SIZE, UV_SIZE);
  if (uvBgCanvas) uvCtx.drawImage(uvBgCanvas, 0, 0);
  const mesh = currentMesh();
  const tex = meshTexture(mesh);
  if (!tex) return;
  const uvs = Array.isArray(mesh.uvs) ? mesh.uvs : null;
  if (!uvs || !(uvView.scale > 0)) return;

  const traceTri = (u) => {
    const pts = uvTriScreenPoints(u);
    uvCtx.beginPath();
    uvCtx.moveTo(pts[0].x, pts[0].y);
    uvCtx.lineTo(pts[1].x, pts[1].y);
    uvCtx.lineTo(pts[2].x, pts[2].y);
    uvCtx.closePath();
    return pts;
  };

  // Faint outlines of all other UV triangles, batched into one path.
  uvCtx.beginPath();
  let hasOutline = false;
  for (let ti = 0; ti < mesh.tris.length; ti++) {
    if (ti === selectedTri) continue;
    const u = uvs[ti];
    if (!Array.isArray(u) || u.length < 6) continue;
    const pts = uvTriScreenPoints(u);
    uvCtx.moveTo(pts[0].x, pts[0].y);
    uvCtx.lineTo(pts[1].x, pts[1].y);
    uvCtx.lineTo(pts[2].x, pts[2].y);
    uvCtx.closePath();
    hasOutline = true;
  }
  if (hasOutline) {
    uvCtx.strokeStyle = "rgba(255,255,255,0.30)";
    uvCtx.lineWidth = 1;
    uvCtx.stroke();
  }

  if (selectedTri !== null && mesh.tris[selectedTri] && Array.isArray(uvs[selectedTri])) {
    const u = uvs[selectedTri];
    const pts = traceTri(u);
    uvCtx.fillStyle = "rgba(79,240,255,0.16)";
    uvCtx.fill();
    uvCtx.lineJoin = "round";
    uvCtx.lineCap = "round";
    uvCtx.strokeStyle = "rgba(5,10,16,0.82)";
    uvCtx.lineWidth = 5;
    uvCtx.stroke();
    uvCtx.strokeStyle = "#4ff0ff";
    uvCtx.lineWidth = 2.2;
    uvCtx.stroke();
    const cx = (pts[0].x + pts[1].x + pts[2].x) / 3;
    const cy = (pts[0].y + pts[1].y + pts[2].y) / 3;
    uvCtx.font = "11px ui-monospace, Consolas, monospace";
    for (let c = 0; c < 3; c++) {
      const p = pts[c];
      const active = (uvDrag && uvDrag.type === "corner" && uvDrag.corner === c)
        || (!uvDrag && (uvHoverCorner === c || uvSelectedCorner === c));
      const r = active ? 9 : 7;
      if (active) {
        uvCtx.beginPath();
        uvCtx.arc(p.x, p.y, r + 4, 0, Math.PI * 2);
        uvCtx.fillStyle = "rgba(79,240,255,0.20)";
        uvCtx.fill();
      }
      uvCtx.beginPath();
      uvCtx.arc(p.x, p.y, r, 0, Math.PI * 2);
      uvCtx.fillStyle = UV_CORNER_COLORS[c];
      uvCtx.fill();
      uvCtx.lineWidth = 2;
      uvCtx.strokeStyle = active ? "#ffffff" : "#10151b";
      uvCtx.stroke();
      const text = `${c}  ${fmtUV(u[c * 2])}, ${fmtUV(u[c * 2 + 1])}`;
      const tw = uvCtx.measureText(text).width;
      const bw = tw + 8, bh = 17;
      let dx = p.x - cx, dy = p.y - cy;
      const len = Math.hypot(dx, dy) || 1;
      dx /= len; dy /= len;
      let lx = p.x + dx * (r + 12) - bw / 2;
      let ly = p.y + dy * (r + 12) - bh / 2;
      lx = clamp(lx, 3, UV_SIZE - bw - 3);
      ly = clamp(ly, 3, UV_SIZE - bh - 3);
      uvCtx.fillStyle = "rgba(8,14,20,0.82)";
      uvCtx.fillRect(lx, ly, bw, bh);
      uvCtx.strokeStyle = "rgba(255,255,255,0.18)";
      uvCtx.lineWidth = 1;
      uvCtx.strokeRect(lx + 0.5, ly + 0.5, bw - 1, bh - 1);
      uvCtx.fillStyle = UV_CORNER_COLORS[c];
      uvCtx.textBaseline = "middle";
      uvCtx.fillText(text, lx + 4, ly + bh / 2 + 0.5);
      uvCtx.textBaseline = "alphabetic";
    }
  }
}

function updateUVFields() {
  const mesh = currentMesh();
  const tri = selectedTri !== null ? mesh.tris[selectedTri] : null;
  const u = tri && Array.isArray(mesh.uvs) ? mesh.uvs[selectedTri] : null;
  const vIds = tri ? [tri.a, tri.b, tri.c] : [];
  for (let c = 0; c < 3; c++) {
    const label = $("uv-corner-v" + c);
    if (label) label.textContent = tri ? `v${vIds[c]}` : "";
    for (let axis = 0; axis < 2; axis++) {
      const inp = $(`uv-${axis === 0 ? "u" : "v"}${c}`);
      if (!inp) continue;
      const has = !!(u && Array.isArray(u) && u.length >= 6);
      inp.disabled = !has;
      if (!has) { inp.value = ""; continue; }
      if (document.activeElement === inp) continue;
      inp.value = fmtUV(u[c * 2 + axis]);
    }
  }
  const triIdx = $("uv-tri-index");
  if (triIdx) {
    triIdx.max = String(Math.max(0, mesh.tris.length - 1));
    if (document.activeElement !== triIdx) triIdx.value = selectedTri === null ? "" : String(selectedTri);
  }
}

function updateUVInfo() {
  const info = $("uv-info");
  if (!info) return;
  const mesh = currentMesh();
  const tex = meshTexture(mesh);
  if (!tex) return;
  const meshInfo = $("uv-mesh-info");
  if (meshInfo) meshInfo.textContent = `"${mesh.name}" · tex "${tex.name}" ${tex.width}×${tex.height}`;
  let txt;
  const u = selectedTri !== null && mesh.tris[selectedTri] && Array.isArray(mesh.uvs) ? mesh.uvs[selectedTri] : null;
  if (!u) {
    txt = "No triangle selected — click a UV triangle in the canvas (or pick one in Triangles).";
  } else {
    const t = mesh.tris[selectedTri];
    txt = `Tri ${selectedTri}: v${t.a}→(${fmtUV(u[0])}, ${fmtUV(u[1])}) · v${t.b}→(${fmtUV(u[2])}, ${fmtUV(u[3])}) · v${t.c}→(${fmtUV(u[4])}, ${fmtUV(u[5])}) texels · raw [${u.join(", ")}]`;
  }
  if (uvHoverUV) txt += ` · pointer (${fmtTexel(uvHoverUV.u)}, ${fmtTexel(uvHoverUV.v)})`;
  if (uvDrag) {
    if (uvDrag.type === "corner") txt += " · dragging corner";
    else if (uvDrag.type === "triangle") txt += " · sliding triangle";
  } else if (uvSelectedCorner !== null && u) {
    txt += ` · corner ${uvSelectedCorner} selected (arrows nudge it)`;
  }
  info.textContent = txt;
}

function syncUVPanel() {
  const empty = $("uv-empty"), editor = $("uv-editor");
  if (!empty || !editor) return;
  const mesh = currentMesh();
  const tex = meshTexture(mesh);
  if (selectedTri === null || !mesh.tris[selectedTri]) uvSelectedCorner = null;
  updateUVHistoryButtons();
  if (!tex || !mesh.tris.length) {
    editor.classList.add("hidden");
    empty.classList.remove("hidden");
    if (!tex) {
      empty.textContent = mesh.textureId
        ? `Assigned texture "${mesh.textureId}" is missing. Reassign one in the Model card.`
        : "Current mesh has no texture. Assign one in the Model card to edit UVs.";
    } else {
      empty.textContent = "Current mesh has no triangles. Add triangles first.";
    }
    return;
  }
  empty.classList.add("hidden");
  editor.classList.remove("hidden");
  if (!hasUsableUVs(mesh)) {
    boxProjectUVs(mesh, tex, currentUVTiles());
    scheduleSave();
    markDirty();
  }
  ensureUVView();
  const scope = $("uv-scope");
  if (scope) scope.value = ui.uvScope === "mesh" ? "mesh" : "selected";
  const tiles = currentUVTiles();
  for (const id of ["mesh-uv-tiles", "uv-proj-tiles"]) {
    const el = $(id);
    if (el && document.activeElement !== el) el.value = tiles;
  }
  updateUVFields();
  drawUVCanvas();
  updateUVInfo();
}

function uvAfterEdit(msg) {
  modelRevision++;
  markDirty();
  scheduleSave();
  updateCountsAndStatus();
  if (ui.tab === "uv") syncUVPanel();
  scheduleRefreshPanels();
  if (msg) setTemporaryStatus(msg);
}

function uvDragChanged() {
  modelRevision++;
  markDirty();
  scheduleSave();
  updateCountsAndStatus();
  drawUVCanvas();
  updateUVFields();
  updateUVInfo();
  scheduleRefreshPanels();
}

function runUVTool(label, fn) {
  finishUVInputHistory();
  const ctx = uvContext();
  if (!ctx) return;
  const indices = uvScopeIndices();
  if (indices === undefined) return;
  const before = cloneUVTable(ctx.mesh.uvs);
  fn(ctx.mesh, ctx.tex, indices);
  const entry = makeUVHistoryEntry(before, cloneUVTable(ctx.mesh.uvs));
  if (entry) pushUVHistoryEntry(entry);
  uvAfterEdit(label);
}

function pointInTri(px, py, a, b, c) {
  const d1 = (px - b.x) * (a.y - b.y) - (a.x - b.x) * (py - b.y);
  const d2 = (px - c.x) * (b.y - c.y) - (b.x - c.x) * (py - c.y);
  const d3 = (px - a.x) * (c.y - a.y) - (c.x - a.x) * (py - a.y);
  const hasNeg = d1 < -0.001 || d2 < -0.001 || d3 < -0.001;
  const hasPos = d1 > 0.001 || d2 > 0.001 || d3 > 0.001;
  return !(hasNeg && hasPos);
}

function uvHitTest(x, y) {
  const mesh = currentMesh();
  const uvs = Array.isArray(mesh.uvs) ? mesh.uvs : null;
  if (!uvs || !(uvView.scale > 0)) return { type: "none" };
  const cornerR = 15;
  if (selectedTri !== null && mesh.tris[selectedTri] && Array.isArray(uvs[selectedTri])) {
    const pts = uvTriScreenPoints(uvs[selectedTri]);
    let best = -1, bestD = cornerR * cornerR;
    for (let c = 0; c < 3; c++) {
      const dx = x - pts[c].x, dy = y - pts[c].y;
      const d = dx * dx + dy * dy;
      if (d <= bestD) { bestD = d; best = c; }
    }
    if (best >= 0) return { type: "corner", tri: selectedTri, corner: best };
    if (pointInTri(x, y, pts[0], pts[1], pts[2])) return { type: "triangle", tri: selectedTri };
  }
  for (let ti = mesh.tris.length - 1; ti >= 0; ti--) {
    if (ti === selectedTri) continue;
    const u = uvs[ti];
    if (!Array.isArray(u) || u.length < 6) continue;
    const pts = uvTriScreenPoints(u);
    const minX = Math.min(pts[0].x, pts[1].x, pts[2].x);
    const maxX = Math.max(pts[0].x, pts[1].x, pts[2].x);
    const minY = Math.min(pts[0].y, pts[1].y, pts[2].y);
    const maxY = Math.max(pts[0].y, pts[1].y, pts[2].y);
    if (x < minX - 1 || x > maxX + 1 || y < minY - 1 || y > maxY + 1) continue;
    if (pointInTri(x, y, pts[0], pts[1], pts[2])) return { type: "triangle", tri: ti };
  }
  return { type: "none" };
}

function uvReadOffsets() {
  const u = Number($("uv-offset-u") ? $("uv-offset-u").value : 0);
  const v = Number($("uv-offset-v") ? $("uv-offset-v").value : 0);
  return {
    u: Number.isFinite(u) ? u : 0,
    v: Number.isFinite(v) ? v : 0,
  };
}

function bindUV() {
  const canvas = $("uv-canvas");
  if (!canvas || !uvCtx) return;

  $("uv-scope").addEventListener("change", (e) => {
    ui.uvScope = e.target.value === "mesh" ? "mesh" : "selected";
    scheduleSave();
    updateUVInfo();
  });

  $("uv-tri-index").addEventListener("change", (e) => {
    const m = currentMesh();
    if (!m.tris.length) { e.target.value = ""; return; }
    if (String(e.target.value).trim() === "") { setSelectedTri(null); return; }
    const n = Number(e.target.value);
    if (Number.isFinite(n)) setSelectedTri(clamp(Math.round(n), 0, m.tris.length - 1));
    else e.target.value = selectedTri === null ? "" : String(selectedTri);
  });

  for (let c = 0; c < 3; c++) {
    for (let axis = 0; axis < 2; axis++) {
      const inp = $(`uv-${axis === 0 ? "u" : "v"}${c}`);
      if (!inp) continue;
      inp.addEventListener("input", () => {
        const mesh = currentMesh();
        const u = selectedTri !== null && Array.isArray(mesh.uvs) ? mesh.uvs[selectedTri] : null;
        if (!u || String(inp.value).trim() === "") return;
        const v = Number(inp.value);
        if (!Number.isFinite(v)) return;
        if (!uvInputSession) uvInputSession = { meshIndex: project.current, before: cloneUVTable(mesh.uvs) };
        u[c * 2 + axis] = uvRawFromTexel(v);
        uvDragChanged();
      });
      inp.addEventListener("change", () => {
        const mesh = currentMesh();
        const u = selectedTri !== null && Array.isArray(mesh.uvs) ? mesh.uvs[selectedTri] : null;
        if (!u) { uvInputSession = null; return; }
        const v = Number(inp.value);
        if (String(inp.value).trim() !== "" && Number.isFinite(v)) {
          if (!uvInputSession) uvInputSession = { meshIndex: project.current, before: cloneUVTable(mesh.uvs) };
          u[c * 2 + axis] = uvRawFromTexel(v);
          uvDragChanged();
        }
        finishUVInputHistory();
        inp.value = fmtUV(u[c * 2 + axis]);
        updateUVInfo();
      });
    }
  }

  $("uv-flip-u").addEventListener("click", () => {
    runUVTool("Flipped U.", (m, tex, idx) => flipUVs(m, "u", idx));
  });
  $("uv-flip-v").addEventListener("click", () => {
    runUVTool("Flipped V.", (m, tex, idx) => flipUVs(m, "v", idx));
  });
  $("uv-rot90").addEventListener("click", (e) => {
    const clockwise = !e.shiftKey;
    runUVTool(clockwise ? "Rotated UVs 90° clockwise." : "Rotated UVs 90° counter-clockwise.", (m, tex, idx) => {
      rotateUVs90(m, idx, clockwise);
    });
  });
  $("uv-fit-range").addEventListener("click", () => {
    runUVTool("Fit UVs to the 0..1 tile.", (m, tex, idx) => fitUVs(m, tex, idx));
  });
  $("uv-snap").addEventListener("click", () => {
    runUVTool("Snapped UVs to whole texels.", (m, tex, idx) => snapUVs(m, idx));
  });
  $("uv-reset").addEventListener("click", () => {
    const off = uvReadOffsets();
    runUVTool("Reset UVs with box projection.", (m, tex, idx) => {
      boxProjectUVs(m, tex, currentUVTiles(), { offsetU: off.u, offsetV: off.v, indices: idx });
    });
  });
  $("uv-scale-apply").addEventListener("click", () => {
    const factor = Number($("uv-scale-factor").value);
    if (!Number.isFinite(factor) || factor <= 0) { setTemporaryStatus("Enter a positive scale factor."); return; }
    runUVTool(`Scaled UVs by ${factor}×.`, (m, tex, idx) => scaleUVs(m, factor, factor, idx));
  });
  $("uv-offset-apply").addEventListener("click", () => {
    const off = uvReadOffsets();
    runUVTool(`Offset UVs by (${off.u}, ${off.v}) texels.`, (m, tex, idx) => offsetUVs(m, off.u, off.v, idx));
  });

  const projButtons = [
    ["uv-proj-x", "x", "Planar X"],
    ["uv-proj-y", "y", "Planar Y"],
    ["uv-proj-z", "z", "Planar Z"],
    ["uv-proj-box", "box", "Box"],
    ["uv-proj-cyl", "cylindrical", "Cylindrical"],
    ["uv-proj-sph", "spherical", "Spherical"],
  ];
  for (const [id, mode, label] of projButtons) {
    $(id).addEventListener("click", () => {
      const off = uvReadOffsets();
      runUVTool(`${label} projection applied.`, (m, tex, idx) => {
        projectUVs(m, tex, mode, { tilesPerUnit: currentUVTiles(), offsetU: off.u, offsetV: off.v, indices: idx });
      });
    });
  }

  $("uv-proj-tiles").addEventListener("input", (e) => setUVTiles(e.target.value, "uv-proj-tiles"));
  $("uv-proj-tiles").addEventListener("change", (e) => {
    setUVTiles(e.target.value, "uv-proj-tiles");
    e.target.value = ui.uvTiles;
    const other = $("mesh-uv-tiles");
    if (other) other.value = ui.uvTiles;
  });

  $("uv-fit-tex").addEventListener("click", () => {
    const mesh = currentMesh();
    const tex = meshTexture(mesh);
    if (!tex) return;
    fitTextureView(tex);
    drawUVCanvas();
    updateUVInfo();
  });
  $("uv-fit-tri").addEventListener("click", () => fitSelectedView());
  $("uv-undo").addEventListener("click", () => undoUV());
  $("uv-redo").addEventListener("click", () => redoUV());

  // Keyboard: nudging, undo/redo. Only while the UV tab is open and no text
  // field is focused; arrows go to the viewport when the pointer is over it.
  window.addEventListener("keydown", (e) => {
    if (ui.tab !== "uv" || isTextInputTarget(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (e.shiftKey) redoUV(); else undoUV();
      return;
    }
    if (mod && !e.altKey && (e.key === "y" || e.key === "Y")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) redoUV();
      return;
    }
    if (mod) return;
    const dirs = {
      ArrowLeft: [-1, 0], ArrowRight: [1, 0],
      ArrowUp: [0, -1], ArrowDown: [0, 1],
    };
    const d = dirs[e.key];
    if (!d) return;
    if (viewportHovered && document.activeElement !== canvas) return;
    const mesh = currentMesh();
    if (!meshTexture(mesh) || selectedTri === null || !hasUsableUVs(mesh)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const step = e.shiftKey ? 4 : (e.altKey ? 0.25 : 1);
    nudgeUVSelection(d[0] * step, d[1] * step);
  });

  // Canvas interactions.
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const mesh = currentMesh();
    const tex = meshTexture(mesh);
    if (!tex || !(uvView.scale > 0)) return;
    const p = uvEventPos(e);
    const before = screenToUV(p.x, p.y);
    let delta = e.deltaY;
    if (e.deltaMode === 1) delta *= 33;
    else if (e.deltaMode === 2) delta *= 300;
    const fitScale = (UV_SIZE * 0.8) / Math.max(tex.width, tex.height);
    const factor = Math.exp(-delta * 0.0015);
    uvView.scale = clamp(uvView.scale * factor, fitScale * 0.25, 96);
    const after = screenToUV(p.x, p.y);
    uvView.cx += before.u - after.u;
    uvView.cy += before.v - after.v;
    uvBgDirty = true;
    uvHoverUV = screenToUV(p.x, p.y);
    drawUVCanvas();
    updateUVInfo();
  }, { passive: false });

  canvas.addEventListener("pointerdown", (e) => {
    if (ui.tab !== "uv") return;
    const mesh = currentMesh();
    const tex = meshTexture(mesh);
    if (!tex || !(uvView.scale > 0) || !hasUsableUVs(mesh)) return;
    canvas.focus({ preventScroll: true });
    const p = uvEventPos(e);
    const isPan = e.button === 1 || e.button === 2 || (e.button === 0 && e.altKey);
    if (isPan) {
      e.preventDefault();
      uvDrag = { type: "pan", pointerId: e.pointerId, startX: p.x, startY: p.y, lastX: p.x, lastY: p.y, moved: false };
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      canvas.style.cursor = "grabbing";
      return;
    }
    if (e.button !== 0) return;
    const hit = uvHitTest(p.x, p.y);
    uvHoverUV = screenToUV(p.x, p.y);
    if (hit.type === "corner") {
      e.preventDefault();
      uvHoverCorner = hit.corner;
      uvSelectedCorner = hit.corner;
      uvInputSession = null;
      uvDrag = {
        type: "corner", pointerId: e.pointerId, tri: hit.tri, corner: hit.corner,
        startX: p.x, startY: p.y, moved: false,
        beforeUvs: cloneUVTable(mesh.uvs),
      };
    } else if (hit.type === "triangle") {
      e.preventDefault();
      if (hit.tri !== selectedTri) setSelectedTri(hit.tri);
      uvSelectedCorner = null;
      uvInputSession = null;
      const u = mesh.uvs[hit.tri];
      uvHoverCorner = null;
      uvDrag = {
        type: "triangle", pointerId: e.pointerId, tri: hit.tri,
        startX: p.x, startY: p.y, startTexel: screenToUV(p.x, p.y),
        startRaw: u ? u.slice(0, 6) : [0, 0, 0, 0, 0, 0], moved: false,
        beforeUvs: cloneUVTable(mesh.uvs),
      };
    } else {
      e.preventDefault();
      uvDrag = {
        type: "panPending", pointerId: e.pointerId,
        startX: p.x, startY: p.y, lastX: p.x, lastY: p.y, moved: false,
      };
    }
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    canvas.style.cursor = "grabbing";
    drawUVCanvas();
  });

  canvas.addEventListener("pointermove", (e) => {
    if (ui.tab !== "uv") return;
    const p = uvEventPos(e);
    if (uvView.scale > 0) uvHoverUV = screenToUV(p.x, p.y);
    if (!uvDrag) {
      const hit = uvHitTest(p.x, p.y);
      const nh = hit.type === "corner" ? hit.corner : null;
      if (nh !== uvHoverCorner) {
        uvHoverCorner = nh;
        drawUVCanvas();
      }
      canvas.style.cursor = hit.type === "corner" ? "grab" : (hit.type === "triangle" ? "move" : "crosshair");
      updateUVInfo();
      return;
    }
    const d = uvDrag;
    const mesh = currentMesh();
    if (d.type === "corner") {
      const u = Array.isArray(mesh.uvs) ? mesh.uvs[d.tri] : null;
      if (!u) return;
      const uv = screenToUV(p.x, p.y);
      const rawU = uvRawFromTexel(uv.u), rawV = uvRawFromTexel(uv.v);
      const iu = d.corner * 2, iv = iu + 1;
      if (u[iu] !== rawU || u[iv] !== rawV) {
        u[iu] = rawU;
        u[iv] = rawV;
        d.moved = true;
        uvDragChanged();
      } else {
        updateUVInfo();
      }
    } else if (d.type === "triangle") {
      const u = Array.isArray(mesh.uvs) ? mesh.uvs[d.tri] : null;
      if (!u) return;
      const uv = screenToUV(p.x, p.y);
      const duRaw = Math.round((uv.u - d.startTexel.u) * UV_RAW_PER_TEXEL);
      const dvRaw = Math.round((uv.v - d.startTexel.v) * UV_RAW_PER_TEXEL);
      let changed = false;
      for (let c = 0; c < 3; c++) {
        const nu = clamp(d.startRaw[c * 2] + duRaw, 0, MAX_UV);
        const nv = clamp(d.startRaw[c * 2 + 1] + dvRaw, 0, MAX_UV);
        if (u[c * 2] !== nu || u[c * 2 + 1] !== nv) changed = true;
        u[c * 2] = nu;
        u[c * 2 + 1] = nv;
      }
      if (changed) {
        d.moved = true;
        uvDragChanged();
      } else {
        updateUVInfo();
      }
    } else if (d.type === "panPending" || d.type === "pan") {
      const dx = p.x - d.lastX, dy = p.y - d.lastY;
      if (d.type === "panPending") {
        if (Math.hypot(p.x - d.startX, p.y - d.startY) < 3.5) return;
        d.type = "pan";
        d.moved = true;
      }
      uvView.cx -= dx / uvView.scale;
      uvView.cy -= dy / uvView.scale;
      d.lastX = p.x;
      d.lastY = p.y;
      uvBgDirty = true;
      drawUVCanvas();
      updateUVInfo();
    }
  });

  const endUVDrag = (e, cancelled) => {
    const d = uvDrag;
    if (!d) return;
    uvDrag = null;
    try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    if (d.moved && d.beforeUvs) {
      pushUVHistoryEntry(makeUVHistoryEntry(d.beforeUvs, cloneUVTable(currentMesh().uvs), project.current));
    }
    if (!cancelled && d.type === "panPending" && !d.moved) {
      // A plain left click on empty canvas clears the triangle selection.
      uvSelectedCorner = null;
      uvInputSession = null;
      if (selectedTri !== null) {
        setSelectedTri(null);
        canvas.style.cursor = "crosshair";
        return;
      }
    }
    canvas.style.cursor = "crosshair";
    uvHoverCorner = null;
    drawUVCanvas();
    updateUVFields();
    updateUVInfo();
  };
  canvas.addEventListener("pointerup", (e) => endUVDrag(e, false));
  canvas.addEventListener("pointercancel", (e) => endUVDrag(e, true));
  canvas.addEventListener("pointerleave", () => {
    if (uvDrag) return;
    uvHoverUV = null;
    if (uvHoverCorner !== null) {
      uvHoverCorner = null;
      drawUVCanvas();
    }
    updateUVInfo();
  });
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
    uvSelectedCorner = null;
    uvInputSession = null;
    resetUVHistory();
    syncControlsFromState();
    syncMeshCard();
    rebuildMeshList();
    rebuildVertexList();
    rebuildTriangleList();
    if (ui.tab === "uv") {
      uvHoverCorner = null;
      uvHoverUV = null;
      if (currentMesh().tris.length && selectedTri === null) {
        selectedTri = 0;
        syncSelectionClasses();
      }
      syncUVPanel();
    }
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
    const s = clamp(Math.round(Number(e.target.value) || 0), 0, R3D.SLOTS - 1);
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
    if (slot < 0) { setTemporaryStatus("All 32 mesh slots are in use - delete a mesh or reuse a slot before duplicating."); return; }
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
      if (slot < 0) { setTemporaryStatus("All 32 mesh slots are in use - delete a mesh or change a slot before adding a primitive."); return; }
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

function appendTriangle(mesh, tri) {
  mesh.tris.push(tri);
  if (Array.isArray(mesh.uvs)) mesh.uvs.push([0, 0, 0, 0, 0, 0]);
}

function removeTriangleAt(mesh, index) {
  if (index < 0 || index >= mesh.tris.length) return;
  mesh.tris.splice(index, 1);
  if (Array.isArray(mesh.uvs) && index < mesh.uvs.length) mesh.uvs.splice(index, 1);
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
      removeTriangleAt(currentMesh(), i);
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
    appendTriangle(m, {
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
    removeTriangleAt(currentMesh(), selectedTri);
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
      textureBlockCache.clear();
      resetUVState();
      currentTextureId = project.textures.some((t) => t.id === ui.texture)
        ? ui.texture
        : (project.textures.length ? project.textures[0].id : null);
      ui.texture = currentTextureId;
      syncControlsFromState(); syncMeshCard();
      rebuildTextureList(); rebuildTextureEditor();
      switchTab("verts");
      touch({ structural: true });
      markDirty();
      setTemporaryStatus(`Loaded ${file.name}: ${project.meshes.length} mesh(es), ${project.textures.length} texture(s).`);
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
    if (slot < 0) { alert("All 32 mesh slots are in use - delete a mesh or change a slot first."); return; }
    try {
      const refTex = currentTexture();
      const mesh = parseObj(await file.text(), "#ffb060", refTex ? { texture: refTex } : {});
      if (!mesh.verts.length || !mesh.tris.length) { alert("No vertices/triangles found in the OBJ file."); return; }
      mesh.name = uniqueName(file.name.replace(/\.[^.]+$/, "").slice(0, 24) || "obj");
      mesh.slot = slot;
      const uvNote = hasUsableUVs(mesh)
        ? (refTex
          ? ` UVs mapped to "${refTex.name}" (${refTex.width}×${refTex.height}); assign that texture to use them.`
          : " UVs mapped to 16×16 texel space; assign a 16×16 texture or re-project UVs if needed.")
        : "";
      project.meshes.push(mesh);
      project.current = project.meshes.length - 1;
      selectedVertex = null; selectedTri = null;
      syncControlsFromState(); syncMeshCard();
      switchTab("verts");
      touch({ structural: true });
      setTemporaryStatus(`Imported OBJ as slot ${slot} "${mesh.name}": ${mesh.verts.length} verts, ${mesh.tris.length} tris.${uvNote} Use "Fix winding" if faces are culled.`);
    } catch (err) {
      alert("Could not import OBJ: " + (err && err.message ? err.message : err));
    }
  });
  $("file-obj-export").addEventListener("click", () => {
    const mesh = currentMesh();
    downloadFile(safeFilename(mesh.name, ".obj"), exportObj(mesh, meshTexture(mesh)), "text/plain");
    setTemporaryStatus(hasUsableUVs(mesh)
      ? `Exported OBJ with UVs for "${mesh.name}"${meshTexture(mesh) ? " (normalized to its texture size)" : " (16×16 reference)"}.`
      : `Exported geometry-only OBJ for "${mesh.name}".`);
  });
  $("file-new").addEventListener("click", () => {
    if (!confirm("Replace the current project with a fresh cube project? Save first if you want to keep it.")) return;
    project = newProject();
    selectedVertex = null; selectedTri = null;
    textureBlockCache.clear();
    resetUVState();
    currentTextureId = null;
    ui.texture = null;
    syncControlsFromState(); syncMeshCard();
    rebuildTextureList(); rebuildTextureEditor();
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
  for (const id of ["verts", "tris", "uv", "textures", "export", "check"]) {
    $("tab-" + id).classList.toggle("hidden", id !== name);
  }
  if (name === "uv") {
    const m = currentMesh();
    if ((selectedTri === null || !m.tris[selectedTri]) && m.tris.length) {
      selectedTri = 0;
      selectedVertex = null;
      syncSelectionClasses();
      updateCountsAndStatus();
      markDirty();
    }
    uvBgDirty = true;
    syncUVPanel();
  }
  if (name === "textures") { rebuildTextureList(); rebuildTextureEditor(); }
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
  $("export-rom-copy").addEventListener("click", async () => {
    const text = $("export-rom-out").value;
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (e) {
      try {
        const ta = $("export-rom-out");
        ta.focus(); ta.select();
        ok = document.execCommand("copy");
      } catch (e2) { ok = false; }
    }
    const btn = $("export-rom-copy");
    const old = btn.textContent;
    btn.textContent = ok ? "Copied!" : "Copy failed";
    setTimeout(() => { btn.textContent = old; }, 1200);
  });
  $("export-rom-download").addEventListener("click", () => {
    if (!exportRomText) return;
    downloadFile(safeFilename("mesh_" + currentMesh().name, ".bsrom"), exportRomText, "text/plain");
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
        removeTriangleAt(currentMesh(), selectedTri);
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
  bindTextures();
  bindUV();
  updateUVHistoryButtons();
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
  switchTab(["verts", "tris", "uv", "textures", "export", "check"].includes(ui.tab) ? ui.tab : "verts");
  updateCountsAndStatus();
  renderCheckPanel();
  markDirty();
  scheduleExport(120);
}

init();
