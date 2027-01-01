// Software 3D renderer for the Mesh Builder preview.
//
// This is a faithful port of the MESH / SCENE / MSHOW software renderer in
// ../src/engine/emulator.js (r3d* functions). Keep the math in sync with the emulator:
// same Q8.8 fixed point, same yaw/pitch/roll rotation order, same backface
// culling (CCW front faces), same flat-light direction, same near plane and
// the same inverse-depth rasterizer, so the preview matches what MESH draws.

export const R3D = Object.freeze({
  SIZE: 256,
  SLOTS: 32,
  NEAR: 0.0625,
  AMBIENT: 0.35,
  DIFFUSE: 0.65,
  TAU: Math.PI * 2,
  VERT_BYTES: 6,
  TRI_BYTES: 9,
  UV_BYTES: 12,
  LIGHT_X: -0.35,
  LIGHT_Y: 0.80,
  LIGHT_Z: -0.45,
});

// Parse a TEXPOLY texture block (the editor's packed block bytes). Mirrors
// getTexPolyTexture() in emulator.js with the block itself acting as the ROM
// image, so preview sampling uses the exact same header fields and packing.
export function parseTextureBlock(bytes) {
  const rom = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
  if (rom.length < 8) return null;
  const rawMode = rom[0];
  const mode = rawMode & 3;
  if (rawMode & 0x7C) return null;
  const logW = rom[1], logH = rom[2];
  if (logW < 1 || logW > 8 || logH < 1 || logH > 8) return null;
  const width = 1 << logW, height = 1 << logH;
  const bpp = mode === 0 ? 1 : mode === 1 ? 2 : mode === 2 ? 4 : 8;
  const colors = 1 << bpp;
  const alphaEnabled = (rawMode & 0x80) !== 0;
  const alphaKey = alphaEnabled ? rom[3] : -1;
  if (alphaEnabled && alphaKey >= colors) return null;
  const paletteOffset = rom[4] | (rom[5] << 8);
  const dataOffset = rom[6] | (rom[7] << 8);
  const rowBytes = ((width * bpp) + 7) >> 3;
  const paletteBytes = colors * 3;
  if (paletteOffset + paletteBytes > rom.length) return null;
  if (dataOffset + rowBytes * height > rom.length) return null;
  return {
    rom, mode, bpp, width, height, colors,
    alphaEnabled, alphaKey,
    widthMask: width - 1,
    heightMask: height - 1,
    rowBytes,
    paletteBase: paletteOffset,
    dataBase: dataOffset,
  };
}

export function signed16(v) {
  v = v & 0xFFFF;
  return v >= 32768 ? v - 65536 : v;
}

export function unsigned16(v) {
  return v & 0xFFFF;
}

// Decode a mesh { verts: [[x,y,z] Q8.8 ints], tris: [{a,b,c,color}] } into the
// same layout r3dMeshDefine builds after reading RAM. When a parsed texture is
// supplied and mesh.uvs has one 6-value entry per triangle, decode the UV table
// like r3dTexMeshDefine (raw Q12.4 / 16 = texels).
export function decodeMesh(mesh, texture = null) {
  const vcount = mesh.verts.length;
  const tcount = mesh.tris.length;
  const verts = new Float64Array(vcount * 3);
  for (let i = 0; i < vcount; i++) {
    const v = mesh.verts[i];
    verts[i * 3] = signed16(v[0]) / 256;
    verts[i * 3 + 1] = signed16(v[1]) / 256;
    verts[i * 3 + 2] = signed16(v[2]) / 256;
  }
  const indices = new Uint16Array(tcount * 3);
  const colors = new Uint8Array(tcount * 3);
  for (let i = 0; i < tcount; i++) {
    const t = mesh.tris[i];
    indices[i * 3] = t.a & 0xFFFF;
    indices[i * 3 + 1] = t.b & 0xFFFF;
    indices[i * 3 + 2] = t.c & 0xFFFF;
    const rgb = hexToRgb(t.color);
    colors[i * 3] = rgb.r;
    colors[i * 3 + 1] = rgb.g;
    colors[i * 3 + 2] = rgb.b;
  }
  let uvs = null;
  let textured = false;
  if (texture && Array.isArray(mesh.uvs) && mesh.uvs.length === tcount) {
    uvs = new Float64Array(tcount * 6);
    let ok = true;
    for (let i = 0; i < tcount; i++) {
      const u = mesh.uvs[i];
      if (!Array.isArray(u) || u.length < 6) { ok = false; break; }
      for (let k = 0; k < 6; k++) uvs[i * 6 + k] = signed16(u[k] & 0xFFFF) / 16;
    }
    if (ok) textured = true; else uvs = null;
  }
  return { vcount, tcount, verts, indices, colors, textured, uvs, texture: textured ? texture : null };
}

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
  const n = m ? parseInt(m[1], 16) : 0xffffff;
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function rgbToHex(r, g, b) {
  const to = (v) => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, "0");
  return "#" + to(r) + to(g) + to(b);
}

// Object-to-world transform for MESH: R_obj = Ry(yaw) * Rx(pitch) * Rz(roll),
// uniformly scaled, plus the object's world origin. Same math as compose()
// without the camera/view rotation.
export function objectWorldMatrix(t) {
  const ox = signed16(t.x16) / 256, oy = signed16(t.y16) / 256, oz = signed16(t.z16) / 256;
  const scale = (t.scale16 & 0xFFFF) / 256;
  const yaw = (t.yaw & 255) / 256 * R3D.TAU;
  const pitch = (t.pitch & 255) / 256 * R3D.TAU;
  const roll = (t.roll & 255) / 256 * R3D.TAU;
  const cyw = Math.cos(yaw), syw = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const m00 = (cyw * cr + syw * sp * sr) * scale;
  const m01 = (-cyw * sr + syw * sp * cr) * scale;
  const m02 = (syw * cp) * scale;
  const m10 = (cp * sr) * scale;
  const m11 = (cp * cr) * scale;
  const m12 = (-sp) * scale;
  const m20 = (-syw * cr + cyw * sp * sr) * scale;
  const m21 = (syw * sr + cyw * sp * cr) * scale;
  const m22 = (cyw * cp) * scale;
  return { m00, m01, m02, m10, m11, m12, m20, m21, m22, ox, oy, oz };
}

export class SoftwareRenderer {
  constructor() {
    const N = R3D.SIZE;
    this.image = new ImageData(N, N);
    this.pixels = new Uint32Array(this.image.data.buffer);
    this.depth = new Float32Array(N * N);
    this.view = new Float64Array(65536 * 3);
    this.clipX = new Float64Array(8);
    this.clipY = new Float64Array(8);
    this.clipZ = new Float64Array(8);
    this.clipU = new Float64Array(8);
    this.clipV = new Float64Array(8);
    this.triX = new Float64Array(3);
    this.triY = new Float64Array(3);
    this.triZ = new Float64Array(3);
    this.triU = new Float64Array(3);
    this.triV = new Float64Array(3);
    this.texPalette = new Uint32Array(256);
    this.scene = {
      cx: 0, cy: 0, cz: 0,
      yaw: 0, pitch: 0, fov: 60,
      v00: 1, v01: 0, v02: 0,
      v10: 0, v11: 1, v12: 0,
      v20: 0, v21: 0, v22: 1,
      focal: 128 / Math.tan(30 * Math.PI / 180),
      lx: 0, ly: 0, lz: 0,
    };
    this.setCamera(0, 0, 0, 0, 0, 60);
    this.pixels.fill(0xFF000000);
  }

  pack(r, g, b) {
    return ((0xFF000000 | (b << 16) | (g << 8) | r) >>> 0);
  }

  // Same as r3dSetCamera. Position is in world units; yaw is a byte angle;
  // pitch is the signed byte value (-64..64); fov is clamped to 20..140.
  setCamera(cx, cy, cz, yawByte, pitchUnits, fov) {
    const sc = this.scene;
    sc.cx = cx; sc.cy = cy; sc.cz = cz;
    sc.yaw = yawByte & 255;
    sc.pitch = pitchUnits;
    sc.fov = fov;
    const yaw = sc.yaw / 256 * R3D.TAU;
    const pitch = pitchUnits / 256 * R3D.TAU;
    const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    // Rview = Rx(pitch) * Ry(-yaw), camera looks along +Z in view space.
    sc.v00 = cyaw;       sc.v01 = 0;    sc.v02 = -syaw;
    sc.v10 = -sp * syaw; sc.v11 = cp;   sc.v12 = -sp * cyaw;
    sc.v20 = cp * syaw;  sc.v21 = sp;   sc.v22 = cp * cyaw;
    sc.focal = 128 / Math.tan((fov * Math.PI / 180) / 2);
    const ll = Math.hypot(R3D.LIGHT_X, R3D.LIGHT_Y, R3D.LIGHT_Z) || 1;
    const lwx = R3D.LIGHT_X / ll, lwy = R3D.LIGHT_Y / ll, lwz = R3D.LIGHT_Z / ll;
    sc.lx = sc.v00 * lwx + sc.v01 * lwy + sc.v02 * lwz;
    sc.ly = sc.v10 * lwx + sc.v11 * lwy + sc.v12 * lwz;
    sc.lz = sc.v20 * lwx + sc.v21 * lwy + sc.v22 * lwz;
  }

  // Camera position (world units) -> the Q8.8 signed 16-bit operands of SCENE.
  setCameraFromWorld(cam) {
    const x16 = Math.max(-32768, Math.min(32767, Math.round(cam.x * 256)));
    const y16 = Math.max(-32768, Math.min(32767, Math.round(cam.y * 256)));
    const z16 = Math.max(-32768, Math.min(32767, Math.round(cam.z * 256)));
    const yaw = cam.yaw & 255;
    let pitch = cam.pitch | 0;
    if (pitch > 127) pitch -= 256;
    if (pitch < -64) pitch = -64;
    if (pitch > 64) pitch = 64;
    let fov = Math.round(cam.fov);
    if (fov < 20) fov = 20;
    if (fov > 140) fov = 140;
    this.setCamera(x16 / 256, y16 / 256, z16 / 256, yaw, pitch, fov);
    return { x16, y16, z16, yaw, pitch, fov };
  }

  // Same as r3dBeginScene: clear color + depth buffers.
  beginScene(r, g, b) {
    this.setCamera(this.scene.cx, this.scene.cy, this.scene.cz, this.scene.yaw, this.scene.pitch, this.scene.fov);
    this.pixels.fill(this.pack(r, g, b));
    this.depth.fill(0);
  }

  // Object transform from UI values (positions/scale in Q8.8 raw units,
  // rotations as byte angles). Mirrors r3dDrawMesh.
  compose(t) {
    const sc = this.scene;
    const { m00, m01, m02, m10, m11, m12, m20, m21, m22, ox, oy, oz } = objectWorldMatrix(t);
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
    return { a00, a01, a02, a10, a11, a12, a20, a21, a22, tx, ty, tz };
  }

  // World-space point -> screen pixel + view depth.
  projectWorld(wx, wy, wz) {
    const sc = this.scene;
    const dx = wx - sc.cx, dy = wy - sc.cy, dz = wz - sc.cz;
    const vx = sc.v00 * dx + sc.v01 * dy + sc.v02 * dz;
    const vy = sc.v10 * dx + sc.v11 * dy + sc.v12 * dz;
    const vz = sc.v20 * dx + sc.v21 * dy + sc.v22 * dz;
    if (vz < R3D.NEAR) return null;
    return { x: 128 + sc.focal * vx / vz, y: 128 - sc.focal * vy / vz, z: vz };
  }

  // Rasterize one screen-space triangle with inverse depth values.
  // Front faces are counter-clockwise when viewed from outside, which on the
  // Y-down screen has a negative signed area.
  raster(x0, y0, z0, x1, y1, z1, x2, y2, z2, color) {
    let area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (area >= -1e-9) return;
    let t = x1; x1 = x2; x2 = t;
    t = y1; y1 = y2; y2 = t;
    t = z1; z1 = z2; z2 = t;
    area = -area;
    let minX = Math.floor(Math.min(x0, x1, x2));
    let maxX = Math.ceil(Math.max(x0, x1, x2));
    let minY = Math.floor(Math.min(y0, y1, y2));
    let maxY = Math.ceil(Math.max(y0, y1, y2));
    if (maxX < 0 || maxY < 0 || minX > 255 || minY > 255) return;
    if (minX < 0) minX = 0;
    if (minY < 0) minY = 0;
    if (maxX > 255) maxX = 255;
    if (maxY > 255) maxY = 255;
    const d0x = -(y2 - y1), d0y = x2 - x1;
    const d1x = -(y0 - y2), d1y = x0 - x2;
    const d2x = -(y1 - y0), d2y = x1 - x0;
    const iz0 = z0 / area, iz1 = z1 / area, iz2 = z2 / area;
    const pixels = this.pixels;
    const depth = this.depth;
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      const px = minX + 0.5;
      let w0 = d0y * (py - y1) + d0x * (px - x1);
      let w1 = d1y * (py - y2) + d1x * (px - x2);
      let w2 = d2y * (py - y0) + d2x * (px - x0);
      let idx = y * 256 + minX;
      for (let x = minX; x <= maxX; x++, idx++) {
        if (w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
          const iz = w0 * iz0 + w1 * iz1 + w2 * iz2;
          if (iz > depth[idx]) {
            depth[idx] = iz;
            pixels[idx] = color;
          }
        }
        w0 += d0x; w1 += d1x; w2 += d2x;
      }
    }
  }

  emitTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, color) {
    const focal = this.scene.focal;
    const x0 = 128 + focal * ax / az, y0 = 128 - focal * ay / az, z0 = 1 / az;
    const x1 = 128 + focal * bx / bz, y1 = 128 - focal * by / bz, z1 = 1 / bz;
    const x2 = 128 + focal * cx / cz, y2 = 128 - focal * cy / cz, z2 = 1 / cz;
    this.raster(x0, y0, z0, x1, y1, z1, x2, y2, z2, color);
  }

  renderTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, color) {
    if (az >= R3D.NEAR && bz >= R3D.NEAR && cz >= R3D.NEAR) {
      this.emitTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, color);
      return;
    }
    if (az < R3D.NEAR && bz < R3D.NEAR && cz < R3D.NEAR) return;
    // Sutherland-Hodgman clip against z >= R3D_NEAR.
    const px = this.triX, py = this.triY, pz = this.triZ;
    px[0] = ax; py[0] = ay; pz[0] = az;
    px[1] = bx; py[1] = by; pz[1] = bz;
    px[2] = cx; py[2] = cy; pz[2] = cz;
    const qx = this.clipX, qy = this.clipY, qz = this.clipZ;
    let count = 0;
    for (let i = 0; i < 3; i++) {
      const j = i === 2 ? 0 : i + 1;
      const azIn = pz[i] >= R3D.NEAR, bzIn = pz[j] >= R3D.NEAR;
      if (azIn) {
        qx[count] = px[i]; qy[count] = py[i]; qz[count] = pz[i]; count++;
      }
      if (azIn !== bzIn) {
        const t = (R3D.NEAR - pz[i]) / (pz[j] - pz[i]);
        qx[count] = px[i] + (px[j] - px[i]) * t;
        qy[count] = py[i] + (py[j] - py[i]) * t;
        qz[count] = R3D.NEAR;
        count++;
      }
    }
    for (let i = 1; i + 1 < count; i++) {
      this.emitTriangle(qx[0], qy[0], qz[0], qx[i], qy[i], qz[i], qx[i + 1], qy[i + 1], qz[i + 1], color);
    }
  }

  buildTexturePalette(tex, shade) {
    const colors = tex.colors;
    const paletteBase = tex.paletteBase;
    const rom = tex.rom;
    const palette = this.texPalette;
    for (let i = 0; i < colors; i++) {
      const p = paletteBase + i * 3;
      let r = (rom[p] * shade) | 0;
      let g = (rom[p + 1] * shade) | 0;
      let b = (rom[p + 2] * shade) | 0;
      if (r > 255) r = 255;
      if (g > 255) g = 255;
      if (b > 255) b = 255;
      palette[i] = this.pack(r, g, b);
    }
  }

  // Textured variant of raster(): perspective-correct UV interpolation with a
  // per-face shaded palette, sharing the same depth test and coverage rules.
  rasterTextured(x0, y0, z0, u0, v0, x1, y1, z1, u1, v1, x2, y2, z2, u2, v2, tex) {
    let area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (area >= -1e-9) return;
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
    if (maxX < 0 || maxY < 0 || minX > 255 || minY > 255) return;
    if (minX < 0) minX = 0;
    if (minY < 0) minY = 0;
    if (maxX > 255) maxX = 255;
    if (maxY > 255) maxY = 255;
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
    const palette = this.texPalette;
    const rom = tex.rom;
    const pixels = this.pixels;
    const depth = this.depth;
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      const px = minX + 0.5;
      let w0 = d0y * (py - y1) + d0x * (px - x1);
      let w1 = d1y * (py - y2) + d1x * (px - x2);
      let w2 = d2y * (py - y0) + d2x * (px - x0);
      let idx = y * 256 + minX;
      for (let x = minX; x <= maxX; x++, idx++) {
        if (w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
          const iz = w0 * iz0 + w1 * iz1 + w2 * iz2;
          if (iz > depth[idx]) {
            const u = (w0 * uz0 + w1 * uz1 + w2 * uz2) / iz;
            const v = (w0 * vz0 + w1 * vz1 + w2 * vz2) / iz;
            const tx = Math.floor(u) & widthMask;
            const ty = Math.floor(v) & heightMask;
            const row = dataBase + ty * rowBytes;
            let ti;
            if (mode === 0) {
              const packed = rom[row + (tx >> 3)];
              ti = (packed >> (7 - (tx & 7))) & 1;
            } else if (mode === 1) {
              const packed = rom[row + (tx >> 2)];
              ti = (packed >> (6 - ((tx & 3) << 1))) & 3;
            } else if (mode === 2) {
              const packed = rom[row + (tx >> 1)];
              ti = (tx & 1) ? (packed & 15) : (packed >> 4);
            } else {
              ti = rom[row + tx] & 255;
            }
            if (ti !== alphaKey) {
              depth[idx] = iz;
              pixels[idx] = palette[ti];
            }
          }
        }
        w0 += d0x; w1 += d1x; w2 += d2x;
      }
    }
  }

  emitTexturedTriangle(ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, tex) {
    const focal = this.scene.focal;
    const x0 = 128 + focal * ax / az, y0 = 128 - focal * ay / az, z0 = 1 / az;
    const x1 = 128 + focal * bx / bz, y1 = 128 - focal * by / bz, z1 = 1 / bz;
    const x2 = 128 + focal * cx / cz, y2 = 128 - focal * cy / cz, z2 = 1 / cz;
    this.rasterTextured(x0, y0, z0, au, av, x1, y1, z1, bu, bv, x2, y2, z2, cu, cv, tex);
  }

  renderTexturedTriangle(ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, tex) {
    if (az >= R3D.NEAR && bz >= R3D.NEAR && cz >= R3D.NEAR) {
      this.emitTexturedTriangle(ax, ay, az, au, av, bx, by, bz, bu, bv, cx, cy, cz, cu, cv, tex);
      return;
    }
    if (az < R3D.NEAR && bz < R3D.NEAR && cz < R3D.NEAR) return;
    const px = this.triX, py = this.triY, pz = this.triZ;
    const pu = this.triU, pv = this.triV;
    px[0] = ax; py[0] = ay; pz[0] = az; pu[0] = au; pv[0] = av;
    px[1] = bx; py[1] = by; pz[1] = bz; pu[1] = bu; pv[1] = bv;
    px[2] = cx; py[2] = cy; pz[2] = cz; pu[2] = cu; pv[2] = cv;
    const qx = this.clipX, qy = this.clipY, qz = this.clipZ;
    const qu = this.clipU, qv = this.clipV;
    let count = 0;
    for (let i = 0; i < 3; i++) {
      const j = i === 2 ? 0 : i + 1;
      const azIn = pz[i] >= R3D.NEAR, bzIn = pz[j] >= R3D.NEAR;
      if (azIn) {
        qx[count] = px[i]; qy[count] = py[i]; qz[count] = pz[i];
        qu[count] = pu[i]; qv[count] = pv[i];
        count++;
      }
      if (azIn !== bzIn) {
        const t = (R3D.NEAR - pz[i]) / (pz[j] - pz[i]);
        qx[count] = px[i] + (px[j] - px[i]) * t;
        qy[count] = py[i] + (py[j] - py[i]) * t;
        qz[count] = R3D.NEAR;
        qu[count] = pu[i] + (pu[j] - pu[i]) * t;
        qv[count] = pv[i] + (pv[j] - pv[i]) * t;
        count++;
      }
    }
    for (let i = 1; i + 1 < count; i++) {
      this.emitTexturedTriangle(
        qx[0], qy[0], qz[0], qu[0], qv[0],
        qx[i], qy[i], qz[i], qu[i], qv[i],
        qx[i + 1], qy[i + 1], qz[i + 1], qu[i + 1], qv[i + 1],
        tex
      );
    }
  }

  shade(ax, ay, az, bx, by, bz, cx, cy, cz) {
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    // Outward normal for a front-facing triangle in our view coordinates.
    const nx = vy * uz - vz * uy;
    const ny = vz * ux - vx * uz;
    const nz = vx * uy - vy * ux;
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (lenSq < 1e-24) return 1;
    const len = Math.sqrt(lenSq);
    let d = (nx * this.scene.lx + ny * this.scene.ly + nz * this.scene.lz) / len;
    if (d < 0) d = 0;
    return R3D.AMBIENT + R3D.DIFFUSE * d;
  }

  // Draw one decoded mesh with transform t = {x16,y16,z16,yaw,pitch,roll,scale16}.
  drawMesh(decoded, t) {
    if (!decoded) return;
    const vcount = decoded.vcount, tcount = decoded.tcount;
    if (vcount === 0 || tcount === 0) return;
    const c = this.compose(t);
    const verts = decoded.verts;
    const view = this.view;
    for (let i = 0; i < vcount; i++) {
      const vx = verts[i * 3], vy = verts[i * 3 + 1], vz = verts[i * 3 + 2];
      const o = i * 3;
      view[o] = c.a00 * vx + c.a01 * vy + c.a02 * vz + c.tx;
      view[o + 1] = c.a10 * vx + c.a11 * vy + c.a12 * vz + c.ty;
      view[o + 2] = c.a20 * vx + c.a21 * vy + c.a22 * vz + c.tz;
    }
    const indices = decoded.indices, colors = decoded.colors;
    for (let t = 0, o = 0; t < tcount; t++, o += 3) {
      const i0 = indices[o], i1 = indices[o + 1], i2 = indices[o + 2];
      if (i0 >= vcount || i1 >= vcount || i2 >= vcount) continue;
      const p0 = i0 * 3, p1 = i1 * 3, p2 = i2 * 3;
      const ax = view[p0], ay = view[p0 + 1], az = view[p0 + 2];
      const bx = view[p1], by = view[p1 + 1], bz = view[p1 + 2];
      const cx = view[p2], cy = view[p2 + 1], cz = view[p2 + 2];
      const shade = this.shade(ax, ay, az, bx, by, bz, cx, cy, cz);
      if (decoded.textured && decoded.texture) {
        const uo = t * 6;
        const uvs = decoded.uvs;
        this.buildTexturePalette(decoded.texture, shade);
        this.renderTexturedTriangle(
          ax, ay, az, uvs[uo], uvs[uo + 1],
          bx, by, bz, uvs[uo + 2], uvs[uo + 3],
          cx, cy, cz, uvs[uo + 4], uvs[uo + 5],
          decoded.texture
        );
        continue;
      }
      let cr8 = (colors[o] * shade) | 0;
      let cg8 = (colors[o + 1] * shade) | 0;
      let cb8 = (colors[o + 2] * shade) | 0;
      if (cr8 > 255) cr8 = 255;
      if (cg8 > 255) cg8 = 255;
      if (cb8 > 255) cb8 = 255;
      this.renderTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, this.pack(cr8, cg8, cb8));
    }
  }

  // Analysis for the wireframe / culled-face overlay. Uses the same view
  // transform and the same screen-space winding test as the rasterizer.
  analyzeMesh(decoded, t) {
    const result = { points: [], tris: [] };
    if (!decoded) return result;
    const vcount = decoded.vcount;
    const c = this.compose(t);
    const view = this.view;
    const focal = this.scene.focal;
    for (let i = 0; i < vcount; i++) {
      const vx = decoded.verts[i * 3], vy = decoded.verts[i * 3 + 1], vz = decoded.verts[i * 3 + 2];
      const X = c.a00 * vx + c.a01 * vy + c.a02 * vz + c.tx;
      const Y = c.a10 * vx + c.a11 * vy + c.a12 * vz + c.ty;
      const Z = c.a20 * vx + c.a21 * vy + c.a22 * vz + c.tz;
      const p = { viewX: X, viewY: Y, viewZ: Z, x: 0, y: 0, ok: Z >= R3D.NEAR };
      if (p.ok) {
        p.x = 128 + focal * X / Z;
        p.y = 128 - focal * Y / Z;
      }
      result.points.push(p);
    }
    const indices = decoded.indices;
    for (let tri = 0, o = 0; tri < decoded.tcount; tri++, o += 3) {
      const a = indices[o], b = indices[o + 1], d = indices[o + 2];
      if (a >= vcount || b >= vcount || d >= vcount) {
        result.tris.push({ status: "invalid", pts: [] });
        continue;
      }
      const pa = result.points[a], pb = result.points[b], pd = result.points[d];
      const pts = [pa, pb, pd];
      if (pa.ok && pb.ok && pd.ok) {
        const area = (pb.x - pa.x) * (pd.y - pa.y) - (pb.y - pa.y) * (pd.x - pa.x);
        const visible = pa.x === pa.x && // NaN guard
          Math.max(pa.x, pb.x, pd.x) >= 0 && Math.min(pa.x, pb.x, pd.x) <= 255 &&
          Math.max(pa.y, pb.y, pd.y) >= 0 && Math.min(pa.y, pb.y, pd.y) <= 255;
        result.tris.push({ status: area < -1e-9 ? "front" : "culled", pts, visible });
      } else {
        // Partly behind the camera: the rasterizer clips it, orientation may
        // differ after clipping, so mark it separately.
        result.tris.push({ status: "clipped", pts });
      }
    }
    return result;
  }
}
