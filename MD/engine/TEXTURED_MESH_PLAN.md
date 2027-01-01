# Textured Meshes + UV Tools — Implementation Plan

Status: Stages 0-5 complete
Baseline: `meshEditor/` + Mesh Builder link/docs at commit `d4455d6`
Target: proper per-pixel textured meshes in Bssembler (`MESH` / `MSHOW` renderer) and texture/UV authoring tools in the Mesh Builder (`meshEditor/`).

> Update (2027-01-01): Q12.4 UV words are now decoded as **signed** two's-complement values (`signed16(raw) / 16`) in `TEXPOLY`, `TEXMESHDEF` and the Mesh Builder preview, fixing triangles with negative SM64 UVs. Plan-era notes below that call Q12.4 UVs unsigned describe the original Stage 0 layout; the on-disk `u16` word/table layout is unchanged.

> Working-tree warning: as of this writing the repo has unrelated uncommitted work in
> `codegen.js`, `emulator.js`, `index.html`, `index.js`, `parser.js`, `sketch.js`, `style.css`
> (debugger work), plus untracked `MD/tooling/TOOLING_ROADMAP.md`. Do not revert or overwrite those.
> Check `git status` / `git diff` before editing, keep changes scoped, and only stage the
> files for this task when committing. Line numbers below are approximate; prefer function names.

---

## 1. Goal and non-goals

### Goal
1. Render true texture-mapped triangles in the existing z-buffered software mesh renderer (`MESHDEF`/`SCENE`/`MESH`/`MSHOW`) with perspective-correct UVs, near clipping, backface culling and shading.
2. Let the Mesh Builder create/edit/import textures, assign them to meshes, edit UVs, preview the result with the same math as the emulator, and export a complete working Bscript program + ROM texture data.
3. Stay backward compatible: existing `MESHDEF` meshes, binaries, opcodes and all existing examples must behave exactly as before.

### Non-goals (MVP)
- Textured `TEXPOLY` changes (leave it as-is; only reuse its texture block format/decoder).
- Per-texel lighting, mipmaps, alpha blending, texture filtering, normal maps, texture atlases with multiple materials per face (single texture per mesh slot is enough for MVP; multi-material can be a later extension).
- Changing the 9-byte flat triangle record or the 6-byte vertex record.
- Texturing `TXCOL`/raycaster path.

---

## 2. Current architecture (facts to rely on)

### 2.1 Mesh format and opcodes
- `MESHDEF slot vertexAddr vertexCount triAddr triCount` (5 args, opcode 95).
  - Slots `0..15`; copied/decoded at call time; redefining replaces the slot; reset clears all slots.
  - Vertex record: 6 bytes, three signed 16-bit little-endian **Q8.8** values X,Y,Z (256 = 1 world unit).
  - Triangle record: 9 bytes, three little-endian `u16` vertex indices `v0,v1,v2`, then R,G,B bytes.
  - Counts are 16-bit; definitions beyond current RAM bytes are ignored; out-of-range triangle indices are skipped at draw.
- `SCENE x16 y16 z16 yaw pitch fov` (6 args, opcode 96): camera pos signed16 Q8.8 (passed as unsigned literals), yaw byte, signed pitch byte clamped `-64..64`, fov clamped `20..140`.
  - Camera basis: `forward = (cp*sy, sp, cp*cy)`, `right = (cy, 0, -sy)`, `up = (-sp*sy, cp, -sp*cy)` where `yaw = yawByte/256*2π`, `pitch = pitchSigned/256*2π`.
  - Projection: `focal = 128 / tan(fov/2)`, `sx = 128 + focal*vx/vz`, `sy = 128 - focal*vy/vz`.
  - Background/clear colour comes from current `RGB`/`COL`.
- `MESH slot x y z yaw pitch roll scale` (8 args, opcode 97): object rotation `R = Ry(yaw)*Rx(pitch)*Rz(roll)`, position signed16 Q8.8, scale u16 Q8.8.
- `MSHOW` (opcode 98): blits the software 256×256 RGBA framebuffer to `#screen`; 2D canvas drawing after `MSHOW` overlays HUD.
- Renderer in `emulator.js` (search `// MESH / SCENE 3D software renderer`, ~line 2900+ after debugger edits):
  - constants `R3D_SIZE=256`, `R3D_SLOTS=16`, `R3D_NEAR=0.0625`, `R3D_AMBIENT=0.35`, `R3D_DIFFUSE=0.65`, light `(-0.35, 0.80, -0.45)` normalized.
  - `r3dImage`, `r3dPixels` (`Uint32Array` RGBA), `r3dDepth` (`Float32Array`, stores **inverse depth 1/z**, larger = closer), `r3dMeshes[16]`.
  - `r3dMeshDefine`, `r3dBeginScene`, `r3dSetCamera`, `r3dDrawMesh`, `r3dShade`, `r3dRenderTriangle` (near clip Sutherland–Hodgman; clip vertex buffers `r3dClipX/Y/Z`), `r3dEmitTriangle`, `r3dRaster` (screen-space area test: front face has negative signed area; swaps v1/v2 for positive area barycentric stepping), `r3dPresent`.
  - Flat shading: `shade = 0.35 + 0.65 * max(0, dot(normal, light))`, normal = `(c-a) × (b-a)` in view space (CCW outward front faces), colour = `(channel * shade) | 0` clamped 255.
  - Raster inner loop currently computes barycentric weights `w0,w1,w2`, interpolates `iz = w0*iz0+w1*iz1+w2*iz2`, depth-tests `iz > depth[idx]`, writes constant colour.
- Bscript opcode plumbing:
  - `sketch.js`: `ARGs` object — **key order defines opcode numbers**. Append new opcodes at the end to preserve existing numbers. Each value = argument count (`-3` for variable-arg `BMP`).
  - `codegen.js`: `U16_ARG_INSTRUCTIONS` maps instruction -> zero-based arg indexes that accept/require u16.
  - `parser.js` uses global `ARGs` to validate function arg counts.
  - `index.html`: cheat sheet / docs links if instruction should be listed.
  - `documentation.html`: opcode reference cards + 3D mesh section.
  - **`meshEditor/exporter.js` duplicates the `ARGs` table** (`export const ARGS`) for standalone assembly — it must stay byte-identical in key order to `sketch.js` `ARGs`.

### 2.2 Texture format (reuse from `TEXPOLY`)
- Texture block layout (same as `TEXPOLY`, docs `#op-texpoly`):
  - byte 0: mode/bpp: `0` = 1bpp/2 colours, `1` = 2bpp/4 colours, `2` = 4bpp/16 colours
  - byte 1: `log2(width)` 1..8 (2..256, power of two)
  - byte 2: `log2(height)` 1..8
  - byte 3: reserved 0
  - bytes 4–5: `paletteOffset` u16 LE rel. to block start
  - bytes 6–7: `dataOffset` u16 LE rel. to block start
  - palette at `block+paletteOffset`: 2/4/16 RGB triples
  - pixels at `block+dataOffset`: row-major, rows byte-aligned, MSB-first:
    - 1bpp: `rowBytes = ceil(w/8)`, bit 7 = leftmost
    - 2bpp: `rowBytes = ceil(w/4)`, pixel 0 in bits 7–6
    - 4bpp: `rowBytes = ceil(w/2)`, high nibble = left texel
  - Full block sizes: 1bpp 8,198 B; 2bpp 16,396 B; 4bpp 32,816 B for 256×256 (+8 header per docs in one place = 8,206 / 16,404 / 32,824 including header).
- `TEXPOLY` uses 8-byte vertex records (not shared with mesh format): x,y signed16 Q9.7 (`128=1px`), u,v u16 Q12.4 (`16 = 1 texel`, 0..4095.9375), wrap via `width-1` / `height-1` mask.
- Emulator helpers (top of `emulator.js`):
  - `getTexPolyTexture(texAddr)` reads from **active ROM bank** (`romBank` global) using `romImage`; cache key `bankBase + texAddr`, `texPolyCache`. Returns `{mode,widthMask,heightMask,rowBytes,colors,paletteBase,dataBase,palettes}`.
  - `getTexPolyPalette(tex, shade)` builds shaded `Uint32Array` palette for `shade 0..7` using `TXCOL_SHADE_FACTORS = [256,220,184,150,118,88,62,42]` (used by TEXPOLY and TXCOL).
  - `clearTexPolyCache()` clears texture cache; `XPT16`/`.bsrom` import invalidates it.
- `bitmapDrawer/core.js` is a reusable UMD module (`window.BssAssetCore` in browser, `module.exports` in Node) with `buildTexpolyBlock`, `parseTexpolyBlock`, `buildBsrom`, `parseBsrom`, `packRows`, `unpackRows`, `shadePalette`, `paletteFromHex`, etc. It is **not** an ES module.
- ROM editing/import: main page has Import/Export `.bsrom` controls (inspect `index.html` for current selectors); standalone programs running in Bssembler need the `.bsrom` imported for ROM texture blocks to exist.

### 2.3 Mesh Builder (`meshEditor/`)
Files at commit `d4455d6`:
- `index.html` — page layout; loaded scripts: `<script type="module" src="app.js">`; top bar links to Bssembler and docs.
- `style.css` — dark editor UI, panels, tabs, viewport, controls help.
- `renderer.js` — faithful port of emulator `r3d*`: `R3D` constants, `decodeMesh(mesh)` (accepts `mesh.verts` raw ints + `mesh.tris` `{a,b,c,color}`), `SoftwareRenderer` with `setCameraFromWorld`, `beginScene`, `compose`, `objectWorldMatrix(t)`, `projectWorld`, `drawMesh`, `analyzeMesh`, `raster`, etc. Preview was verified pixel-identical to emulator output (same colours/counts) for flat mesh.
- `core.js` — pure helpers: `makeMesh`, `cloneMesh`, primitives (`createCube`, `createGrid`, `createSphere`, `createCylinder`, `createCone`, `createPyramid`, `createPrism`), `flipAllWinding`, `orientOutward`, `centerMesh`, `scaleMesh`, `mergeVertices`, `deleteVertex`, `validateMesh`, `encodeMesh`, `meshByteSize`, `parseObj`, `exportObj`, `newProject`, `normalizeProject`. Winding convention: outward normal `(c-a) × (b-a)`.
- `exporter.js` — Bscript export. `ARGS` copy; `assembleBssembly` port of `sketch.js` assembler; `assembleBscript` dynamically imports `../parser.js` + `../codegen.js` with `globalThis.ARGs = ARGS`; `packageMeshData(meshes, baseAddress)` packs per mesh `[vertex bytes][triangle bytes]` sequentially into a blob; `buildStandalone(project, opts)` two-pass compile to find blob address (uses nonzero placeholder base `1` because compiler omits zero-valued var init!), emits template:
  ```
  ramh16(N)
  var MV0:u16 = <vAddr>u16
  var MT0:u16 = <tAddr>u16
  var MVN0:u16 = <vCount>u16
  var MTN0:u16 = <tCount>u16
  meshdef(slot, MV0, MVN0, MT0, MTN0)
  fps16(30)
  loc:frame
  rgb(...)
  scene(...)
  mesh(...)
  mshow()
  syn()
  jmp(to:frame)
  ext()
  bmp(1, 8, <blob bytes...>)
  ```
  verifies compiled bytes contain blob at computed address; `buildSnippet` outputs `meshdef` lines + `bmp(1,8,...)` line with user-supplied base address.
- `app.js` — state + UI wiring. Project persisted in `localStorage` key `meshBuilder.project.v1`, UI prefs `meshBuilder.ui.v1`.
  - Project shape: `{version:1, ramHeight, camera:{x,y,z,yaw,pitch,fov,bg}, current, meshes:[{name, slot, visible, transform:{x,y,z,yaw,pitch,roll,scale}, verts:[[rawX,rawY,rawZ]], tris:[{a,b,c,color:"#rrggbb"}]}]}`.
  - Vertex coords stored as raw Q8.8 signed integers; display 3 decimals (`fmtWorld`) round-trips exactly.
  - Camera controls: keyboard fly (`WASD`/`QE`/arrows, Shift fast, Alt fine, `[`/`]` or `-`/`=` FOV, `F` frame mesh, `Home` reset); mouse orbit (RMB/MMB/Alt+LMB/empty-background drag), Shift-pan, wheel dolly, Shift+wheel FOV; context menu prevented on overlay. `cameraInteractiveChanged()` updates inputs + marks dirty + debounced save/export refresh.
  - Tabs: Vertices, Triangles, Export, Check. Export deferred unless Export tab active (`scheduleExport` returns if `ui.tab !== "export"`).
  - `cameraDrag`, `dragging` vertex drag (inverse of `renderer.compose` matrix including object rotation/scale); spin pauses during drags.
  - Viewport overlays: grid, axes, wireframe, culled faces (red, occlusion-tested against depth buffer), vertex dots, selected vertex/triangle highlight.
- Export tab UI: all-meshes checkbox, mode select (`standalone` / `snippet`), snippet address input, info table (slot/mesh/verts@addr/tris@addr/bytes, RAM info, program size, layout verification), code textarea, copy/download buttons.
- Check tab: RAM height (`ramh16`) input, per-mesh issues, duplicate-slot warnings, RAM footprint check.
- File features: `.bsmesh` save/load, OBJ import/export, new project. No automatic localStorage clear on load.

### 2.4 Main page / emulator test notes
- Local server: `http://127.0.0.1:8000/` (do not stop it).
- Main page `localStorage` keys: `bscript`, `code`, `hdd`, `scale`, `targetFps`, `screenColor`, `ramHeight`. **Back up before testing in main page**, restore after (user's program may be `texpoly_demo.bs` etc.).
- Main page UI: `#bscript-code`, `#bscript-compile-v2`, `#bssembly-code`, `#binary-code`, `#compiler-errors`, `#binary-emulate-v2`, `#emulate-execute`, `#emulate-reset`, `#screen`, `#cursor-pos`, `#command`, `#screen-fps`, `#popup`, `#popup-close`; `.bsrom` import/export controls exist in page (inspect actual ids).
- Main page computes `.bssembly-code` via `compileBscript` (strips comments, converts `0x` literals) → parser → `Bssemblygen` → `sketch.js` `bssembly()` assembler.
- Background tabs throttle rAF/timers heavily (fps ~1, SYN loop stalls). For execution tests use a visible tab (`browse tabs new --keepVisible --keepOpen`) or step manually; close test tabs and restore localStorage afterwards.
- `browse` CLI / browser bridge is connected; `browse execute --file` can drive Playwright `page.keyboard`, locators; `browse drag` needs JSON args passed via `child_process.execFileSync` from Node to avoid PowerShell quoting issues.
- Mesh Builder export verification pattern already used: compile generated program in real main page, confirm 0 compiler errors, `#binary-code` byte length equals exporter's `programBytes`, compare embedded blob at computed `dataStart`, then run visible tab and compare screen pixel histogram against preview canvas. For texturing, additionally import the exported `.bsrom` before emulating.

---

## 3. Proposed runtime spec (MVP — lock in Stage 0)

### 3.1 New opcode: `TEXMESHDEF` (only one new opcode)
Append to the **end** of `ARGs` (after `TEXPOLY`), argument count 8:

```
texmeshdef(slot, vertexAddr, vertexCount, triAddr, triCount, uvAddr, texBank, texAddr)
```

- `slot` byte 0–15 (shared with flat slots).
- `vertexAddr`, `triAddr`, `uvAddr`: u16 RAM byte addresses.
- `vertexCount`, `triCount`: u16; same vertex/triangle tables as `MESHDEF` (6-byte verts, 9-byte tris; triangle RGB is **ignored** for textured slots, or kept for optional fallback/debug only).
- `uvAddr`: u16 RAM byte address of UV table, `triCount * 12` bytes:
  - per triangle, 6 × u16 LE in triangle corner order `v0,v1,v2`: `(u0,v0, u1,v1, u2,v2)`.
  - Q12.4 texel coordinates, 16 = 1 texel (same as `TEXPOLY`), unsigned 0..65535, wraps modulo texture size via power-of-two mask.
- `texBank`: byte 0–255; `texAddr`: u16 offset within that ROM bank, pointing at a `TEXPOLY`-format texture block in `romImage`.
- Definition validates ranges at call time like `MESHDEF`:
  - `slot` 0–15, counts 0..65535.
  - `vertexAddr + vcount*6`, `triAddr + tcount*9`, `uvAddr + tcount*12` all within current RAM bytes; otherwise the definition is ignored (slot unchanged).
  - `texBank` 0–255, `texAddr` within 64 KB bank. Store bank + offset + slot data; texture lookup uses that explicit bank (do **not** depend on current `ROMB` at draw time).
  - Calling `MESHDEF` on a slot replaces it with a flat mesh; calling `TEXMESHDEF` replaces it with a textured mesh; reset clears all slots (and texture references).
- `MESH` remains unchanged (8 args) and draws whichever kind of mesh is in the slot.
- `MSHOW` unchanged.
- Invalid/malformed texture block at draw time: mesh draws nothing (consistent with `TEXPOLY` malformed header drawing nothing); optionally validate earlier to report in Check tab.

### 3.2 Texture sampling and shading
- Use `TEXPOLY` block format directly (bpp mode 0/1/2, palette, row packing, power-of-two wrap).
- Refactor emulator `getTexPolyTexture(texAddr)` → support explicit bank, e.g. `getTexPolyTextureForBank(bank, texAddr)` or `getTexPolyTexture(texAddr, bank = romBank)`, cache key already `bankBase + texAddr`. Keep `TEXPOLY` behaviour unchanged.
- Per face, compute flat `shade = r3dShade(...)` (same as current mesh) and build/copy a shaded palette for the texture's palette (palette colours × shade, truncating like flat: `min(255, (c * shade) | 0)`; precompute into `Uint32Array` once per face — 2/4/16 entries, cheap).
- Rasterization (perspective-correct):
  - During clipping, interpolate UVs at the near plane the same way as x/y/z (`t = (NEAR - pz[i]) / (pz[j] - pz[i])`, `u = ui + (uj-ui)*t`, `v = ...`). Extend clip buffers `r3dClipU/V` (or packed arrays).
  - In the raster inner loop, with barycentric `w0,w1,w2` and `iz = w0*iz0 + w1*iz1 + w2*iz2`:
    - `u = (w0*iz0*u0 + w1*iz1*u1 + w2*iz2*u2) / iz`
    - `v = (w0*iz0*v0 + w1*iz1*v1 + w2*iz2*v2) / iz`
    - texel wrap: `tx = (Math.floor(u) >> 4) & widthMask` (since Q12.4; or just floor(u/16) & mask; works for negatives/over-range via mask), same for `ty`.
    - fetch palette index from `romImage[dataBase + ty*rowBytes + (tx*bpp >> 3)]` shifted/masked per mode, then `pixels[idx] = shadedPalette[index]`.
  - Keep existing flat `r3dRaster` fast path untouched; add textured variant/parallel function to avoid regressing flat meshes.
  - Backface culling/near plane/z-buffer stay identical.
- Suggested TS/JS helpers could live in emulator.js near `r3d*`; no new global arrays per frame (preallocate).

### 3.3 Opcode plumbing checklist
- `sketch.js` `ARGs`: add `'TEXMESHDEF': 8` at end (after `'TEXPOLY'`). Verify opcode number = previous max + 1.
- `codegen.js` `U16_ARG_INSTRUCTIONS`: add `'TEXMESHDEF': [1, 2, 3, 4, 5, 7]` (slot 0/texBank 6 are bytes).
- `emulator.js`: add `const OP_TEXMESHDEF = CMDs.indexOf("TEXMESHDEF");` near other OP_ consts; add `case OP_TEXMESHDEF:` reading 8 operands like `OP_MESHDEF` (`readPointerNum(cursor+1)`, `readPointer16Num` for args 1,2,3,4,5,7; byte for 6; `cursor += 9`), call `r3dTexMeshDefine(...)`.
- `parser.js` needs no special edit (reads global `ARGs`), but verify arg count error text works.
- `meshEditor/exporter.js` `ARGS` copy: append same key at same position; **must match `sketch.js` key order exactly**.
- Docs: `documentation.html` add `TEXMESHDEF` opcode card (near `MESHDEF`/`TEXPOLY`), update 3D meshes section/format bullets and scenario example; maybe `index.html` cheat sheet if it lists opcodes.

---

## 4. Proposed Mesh Builder additions

### 4.1 Data model (project schema v2, backward compatible)
Extend normalized project:
```js
{
  version: 2,
  ramHeight, camera, current,
  textures: [
    {
      id: "tex0", name: "brick",
      width: 16, height: 16, bpp: 4,           // power-of-two 2..256, bpp 1|2|4
      palette: ["#rrggbb", ...],               // length 2^bpp
      pixels: [index, ...] or packed base64,   // width*height palette indices 0..(2^bpp-1)
      bank: 0, offset: 0                        // intended ROM placement (byte bank, u16 offset)
    }
  ],
  meshes: [
    {
      ...existing fields...,
      textureId: "tex0" | null,                // null/undefined = flat mesh
      uvs: [ [u0,v0,u1,v1,u2,v2], ... ]        // per-triangle Q12.4 ints; missing = default/flat
    }
  ]
}
```
- `normalizeProject` must accept v1 files (fill `textures: []`, `textureId: null`, `uvs` absent) without losing data.
- Store UVs as Q12.4 integers (u16 fields? use JS ints 0..65535, allow negatives? keep 0..65535 wrap) so export is exact and preview matches emulator; UV edit UI converts texel units (1 texel = 16 units) or tile repeats.
- Default UV generation when assigning a texture to an existing mesh: box/planar projection per face (e.g., project dominant-axis plane with scale 1 world unit = 1 texture repeat or auto-fit to bounds); for primitives could bake sensible defaults (cube faces 0..size, grid tiled coordinates, sphere lat/long) — optional but makes first use good.
- `encodeMesh`/export add UV bytes `triCount * 12`; `validateMesh` add texture/UV checks.

### 4.2 Texture authoring in Mesh Builder
- Load `bitmapDrawer/core.js` as classic script in `meshEditor/index.html` to expose `window.BssAssetCore`; reuse `buildTexpolyBlock`, `parseTexpolyBlock`, `buildBsrom`, `parseBsrom`, row pack/unpack, shade helpers (or port needed helpers if coupling is undesirable — preferred reuse to stay consistent).
- Texture panel/UI:
  - import PNG (file input) → draw to canvas → resize to chosen power-of-two (2..256) → quantize to 2/4/16-colour palette at chosen bpp (MVP: nearest-colour quantization with auto palette; allow palette swatch editing + preset palettes from BssAssetCore).
  - list textures, thumbnail, size/bpp/block-bytes/bank/offset fields; duplicate/delete/rename.
  - new blank texture (2×2..256×256) with palette editor / simple pixel painting? MVP: PNG import + palette editing is enough; optional small texture paint grid if cheap.
  - preview of palette-quantized result vs source.
- Mesh assignment: per-mesh "Texture" select (None = flat colours; or texture id). With texture assigned, triangle RGB colors are unused for rendering; hide/dim colour column or keep for flat fallback; show texture name.
- Export `.bsrom` via `buildBsrom` merging all referenced textures at their `(bank, offset)` with overlap validation; download button + copyable text; if only one texture maybe also allow using bitmapDrawer separately.
- Remember textures live in ROM; RAM footprint check for UV table: mesh bytes = `6V + 9T + 12T` for textured (flat `6V + 9T`).

### 4.3 Preview renderer
- `meshEditor/renderer.js`:
  - Add texture registry/decoder matching emulator: accepts texture `{mode,bpp,width,height,palette RGB, packed rows}`; can decode from editor texture model and/or block bytes.
  - Extend `decodeMesh` to include UVs and texture reference; or `SoftwareRenderer` accepts a `textures` map and current texture; `drawMesh(decoded, t, opts)` draws flat if no texture else textured.
  - Add textured `raster` matching emulator algorithm exactly (perspective-correct UV, palette shading with same truncation, wrap mask, near-clip UV interpolation). Keep flat path for untextured meshes and existing verification.
  - `analyzeMesh` unchanged for wireframe/culling; optional overlay of UV wireframe in UV view.
- Preview parity test: render same textured cube with editor renderer and emulator, compare colour histograms / pixel samples exactly (account for display scale).

### 4.4 UV editing tools
- UI: new tab/section (e.g. right-panel tab "UV" or split within Triangles/Textures; layout decision in Stage 3) + a canvas showing the assigned texture image with the selected triangle's UV triangle overlay (and optionally all faces faintly/wireframe).
- Interactions:
  - select triangle in Triangles tab or UV view; drag the 3 UV corners on the texture canvas (updates Q12.4 UVs, wraps/tiles allowed; show coordinates in texels).
  - drag whole UV triangle / box-select multiple? MVP single triangle + multi-face projection; group drag if time.
  - numeric UV inputs for selected triangle corners.
  - tools applying to selected face(s) or whole mesh:
    - Planar projection (axis X/Y/Z or dominant normal axis) with scale (texture repeats per world unit) and offset.
    - Box projection (per-face dominant axis) — great default for cubes/buildings.
    - Cylindrical/spherical wrap for round primitives (optional/nice-to-have).
    - Flip U/V, rotate 90°, fit to 0..1, tile multiplier (integer/repeat), snap to texels.
  - per-face reset/default UV.
- Selected triangle UV overlay in viewport/UV view; indicate texture tiling.

### 4.5 Export changes
- Standalone program generation in `exporter.js`:
  - For textured mesh: emit `texmeshdef(slot, MVn, MVNn, MTn, MTNn, MUn, <texBank>, <texAddr>u16)`? Note u16 args vs byte: `texBank` literal 0-255, `texAddr` u16 literal/variable. Add `MUn` var for UV address.
  - Blob packing: per mesh `[verts][tris][uvs]` (keep order clear; addresses tracked per table).
  - Emit `var MUn:u16 = <uvAddr>u16` only for textured meshes; ensure zero/nonzero placeholder behavior remains correct in two-pass compile (use nonzero placeholder base; actual addresses > 0). For textures with bank/offset, program references ROM bank+offset directly; no ROM init code needed (Bssembler ROM imported separately via `.bsrom`). Optionally emit comment listing required `.bsrom` import.
  - The template's `ARGS` table update handles new opcode. Export info table should show UV @ RAM and texture (bank:offset).
  - Also export `.bsrom` download in Export tab when textures exist; and/or allow "download program + .bsrom". Update `export-note` instructions: import `.bsrom` in Bssembler (via main page Import .bsrom) before running; standalone compile verification still valid without ROM; live verification run must import ROM first.
  - Snippet mode: include `texmeshdef` lines, UV data blob addresses (user must include UV bytes in their blob/address calculation — consider making snippet only support whole generated data blob or documented layout), texture `.bsrom`/bank info.
- `file-save`/load `.bsmesh` includes textures + uvs.
- OBJ: parse `vt` + `f v/vt/vn` into UV table on import; export `vt` lines + `f v/vt` if UVs present (nice; keep optional Stage 4/5).
- Validation/Check tab:
  - texture dimensions/power-of-two/palette/bpp/mode, quoted block byte size vs bank offset overlap;
  - UV table present for textured faces; missing/out-of-range UVs default; warn if UVs outside 0..1 with wrap note;
  - RAM footprint total includes UV bytes; ensure fit vs `ramh16`;
  - exported ROM banks validity (e.g., all banks 0..255, offsets within 64 KB, blocks don't overlap).
- Export info verification: standalone compile check must still pass and include UV bytes in blob compare.

---

## 5. Multi-stage plan (execute in order)

### Stage 0 — Spec lock + baseline (small)
1. Confirm runtime spec above (arg order, bank semantics, UV layout, shading, fallback). Record decision in this file if changed.
2. Check `git status`; note existing uncommitted debugger work; create a branch/worktree if requested (otherwise work in tree without touching unrelated files).
3. Baseline tests before edits:
   - Node: `SoftwareRenderer` flat preview still matches saved expected colour counts for default cube (use stubbed `ImageData`), primitives validate.
   - Browser: open Mesh Builder, confirm default project loads, Export standalone verifies; main page backup localStorage → compile/run existing `3d_mesh_demo.bs` or exported cube → restore.
4. Create hand-authored emulator test fixture (not necessarily committed):
   - simple triangle/cube in RAM with known vertex/triangle/UV bytes and a 16×16 4bpp texture `.bsrom` block (use `BssAssetCore.buildTexpolyBlock` / `buildBsrom`), plus expected screen colours.
- **Done when**: spec finalized, baseline passes, fixture bytes/ROM ready.

### Stage 1 — Runtime: `TEXMESHDEF` in emulator/opcodes (medium-hard)
Files: `sketch.js`, `codegen.js`, `emulator.js`, `parser.js` (verify), `meshEditor/exporter.js` (ARGS sync), `documentation.html`, `index.html` (cheat sheet if needed).
Tasks:
1. Append opcode to `ARGs` + `U16_ARG_INSTRUCTIONS` + OP_ constant + execute case + `meshEditor/exporter.js` ARGS.
2. Implement `r3dTexMeshDefine(slot, vaddr, vcount, taddr, tcount, uvaddr, bank, texaddr)`:
   - validate ranges incl. UV table; decode vertices/UVs as Float64 (texel units = raw/16? keep raw Q12.4 float units then convert during sampling; or convert to texels float), indices/colors as existing; store `{textured:true, ..., uv: Float64Array(tcount*6) / u0..v2, texBank, texAddr}`. Flat `r3dMeshDefine` stores `textured:false` or leaves uv undefined.
   - clear slot texture state when redefined flat.
3. Texture lookup helpers:
   - refactor `getTexPolyTexture` to accept explicit bank; reuse `texPolyCache`; verify `TEXPOLY` unaffected; ensure `clearTexPolyCache` invalidation still covers runtime ROM writes/imports.
   - build shaded palette per face in `r3dDrawMesh` (palette entries × shade with flat truncation; cache per texture+shade if convenient, palette tiny).
4. Textured rasterization:
   - extend clip interpolation for UVs (`r3dClipU/V` arrays, initialized); make textured triangle emit path.
   - implement textured raster (perspective-correct UV from barycentric/inverse depth; bpp sampling with wrap masks; depth test identical; writes shaded palette colour). Keep flat `r3dRaster` unchanged.
5. Hook `MESH` `case` (same opcode) / `r3dDrawMesh`: branch on `mesh.textured`; for textured skip RGB colours, use shaded palette; culling/clip/z-buffer shared.
6. Docs: `TEXMESHDEF` opcode card, 3D meshes section explanation + example, memory/UV layout.
7. Manual emulator tests with fixture:
   - Hand-written Bscript/Bssembly program with TEXMESHDEF, SCENE, MESH, MSHOW, ROMB/import `.bsrom`; verify textured quad/cube renders expected pixels/colours on screen; test perspective correctness (rotated/angled quad, compare UV at corners/center vs formula), near clipping (camera close/through), backface culling, invalid texture draws nothing, UV wrapping/tiling, 1/2/4 bpp, bank switching, redefinition/reset.
   - Regression: existing `examples/3d_mesh_demo.bs` and flat export still run identically (pixel histograms/pixel hash).
- **Done when**: emulator draws textured mesh correctly and flat path unchanged; docs added.

**Stage 1 implementation notes (done):**
- `TEXMESHDEF` is opcode 103 (appended after `TEXPOLY`/`HALT`); `ARGs` in `sketch.js` and `meshEditor/exporter.js` are in sync, `U16_ARG_INSTRUCTIONS` lists argument indexes `[1,2,3,4,5,7]` (0-based).
- The assembler mnemonic-token regex was widened from 2-7 chars to 2-16 chars in `sketch.js` and `meshEditor/exporter.js` because `TEXMESHDEF` is 10 characters.
- UVs are decoded into texel units (`raw u16 / 16`) as `Float64Array`; clipping interpolates `r3dClipU/V`; textured raster is a separate `r3dRasterTextured` path, flat `r3dRaster` untouched.
- Explicit-bank texture lookup reuses `getTexPolyTexture(texAddr, bank?)` / `texPolyCache`; runtime `XPT16`/`.bsrom` imports still invalidate the shared cache.
- Verified in the real Bssembler page with 17 fixture cases (exact pixel hash parity with an independent reference rasterizer): 1/2/4 bpp, UV repeat/wrap, perspective rotation, near clipping with UVs, backface culling, non-absolute bank selection, malformed/empty texture skipping, flat↔textured redefinition, mixed textured/flat z-buffer, reset slot clearing, out-of-RAM UV table ignored, arg-count validation. Flat cube screen hash is bit-identical before/after; a minimal `TEXPOLY` quad still renders 16 palette colours correctly.

### Stage 2 — Mesh Builder texture data model + import + preview (moderate)
Files: `meshEditor/index.html`, `core.js`, `renderer.js`, `app.js`, `style.css`, `bitmapDrawer/core.js` reuse.
Tasks:
1. Add `BssAssetCore` script tag in `meshEditor/index.html`; confirm `window.BssAssetCore` available in browser and Node-compatible helpers in tests.
2. Project schema v2: textures array + `mesh.textureId` + `mesh.uvs`; update `newProject`, `normalizeProject`, `serializableProject`, `cloneMesh`, file save/load, mesh duplicate/delete (texture ref handling), `.bsmesh`.
3. Texture panel/tab:
   - add texture (blank / import PNG): power-of-two resize, bpp choice, palette auto-quantization + palette editing, thumbnail, bank/offset fields, delete/duplicate/rename;
   - quantize/encode via `BssAssetCore.buildTexpolyBlock` (or equivalent) and show block byte size; keep source image/quantized pixel grid in model.
4. Mesh texture assignment control (None / texture list) in Model card or Textures tab; when assigned, generate default box-projected UVs for faces lacking UVs (simple world-space planar per dominant face-normal axis; world units per texel/repeat option), store in `mesh.uvs`.
5. Preview renderer: decode editor texture → emulate emulator sampling (perspective-correct raster, shaded palette, wrap); preview textured faces; keep flat colours for untextured. Add overlay/tinting? no.
6. Verify preview parity against Stage 1 emulator fixture program (same camera/transform/texture via `.bsrom`): compare rendered pixels/histograms exactly.
- **Done when**: user can import a PNG texture, assign to cube, see textured preview matching emulator, save/load `.bsmesh`.

**Stage 2 implementation notes (done):**
- `meshEditor/index.html` loads `../bitmapDrawer/core.js` as a classic script before the module app, exposing `window.BssAssetCore`.
- Project schema is v2 (`PROJECT_VERSION = 2`), with `textures` plus per-mesh `textureId` and `uvs` (per-triangle six Q12.4 ints). `normalizeProject` accepts v1 files and fills v2 defaults; `serializeTexture` stores palette pixels as base64 and keeps an optional imported-source PNG data URL (`source`) for side-by-side preview. `meshEditor/core.js` owns texture normalization, quantize/requantize, box UV projection, UV/winding/delete sync, and v2 project normalization; existing `meshBuilder.project.v1` localStorage key still migrates in place.
- Textures tab supports new blank, PNG import (nearest power-of-two resize, median-cut palette quantization, source + quantized preview), width/height/bpp changes, auto palette, preset palettes via `BssAssetCore.makePresetPalette`, per-swatch color editing, bank/offset with 64KB fit info, duplicate/delete/rename, and block byte size from `BssAssetCore.buildTexpolyBlock`.
- Model card has texture assignment and tiles-per-world-unit box projection; assigning a texture generates box UVs when the mesh lacks a usable UV table. Mesh duplication copies the texture reference and UVs; deleting a texture clears mesh references. Check tab reports texture block placement/overlap, UV completeness, and includes `12*T` UV bytes in RAM footprint.
- `meshEditor/renderer.js` parses packed TEXPOLY blocks and adds the exact emulator textured raster path (`rasterTextured`, perspective-correct UVs, shaded palette with byte truncation, wrap masks, near clip UV interpolation, shared depth buffer); flat rendering is unchanged.
- Verified in Node: 20 checks covering schema/migration, texture/source roundtrip, quantization at 1/2/4 bpp, block parse, UV sync on flip/delete, box projection, and exact renderer hash parity with seven Stage 1 emulator fixtures (4bpp front/repeat/perspective/near-clip/backface, 1bpp, 2bpp). Flat Mesh Builder renderer hash is identical to pre-Stage-2. Browser-tested the Mesh Builder UI end to end: PNG import, quantization, palette edits/presets, resize/bpp, bank/offset, assignment/box UVs, duplicate/delete, `.bsmesh` roundtrip via file input, check panel, and reload persistence with zero page errors. Test project data was removed afterward; user's fixed mesh project was left in place.

### Stage 3 — UV editing tools (moderate-large UI)
Files: `meshEditor/app.js`, `index.html`, `style.css`, maybe `core.js` helpers.
Tasks:
1. UV editing UI/tab: canvas showing assigned texture (zoomed/pixelated) with selected triangle UV overlay; optional faint all-tri unwrap; select triangle sync with Triangles tab; handle no texture selected.
2. Interaction: drag UV corners (Q12.4 precision, wrap/tiling display), numeric UV fields, flip/rotate/fit/scale/offset actions; optional multi-select vertices/faces if cheap.
3. Projection tools on current mesh or triangle selection: planar X/Y/Z, box projection, cylindrical/spherical (at least optional for sphere/cylinder), scale/repeat, offset, reset UVs; defaults for new primitives.
4. Viewport overlay: selected textured triangle UV highlight maybe UV coords tooltip; keep existing overlays working.
5. Validation: UV table completeness, texture presence for textured mesh; `.bsmesh` roundtrip preserves UVs/textures.
6. Verify preview updates live while dragging UVs (performance: debounce export, redraw rAF).
- **Done when**: user can create UV layouts, see live textured preview, and UV edits persist/export.

**Stage 3 implementation notes (done):**
- Added a **UV** right-panel tab in `meshEditor/index.html` with a 512×512 texture canvas showing the assigned texture tiled with a tile grid and highlighted origin tile, faint outlines for all UV triangles, and the selected triangle with colour-coded corner handles and texel/raw labels. Supports Fit texture / Fit selection, wheel zoom around the cursor, and middle/right-drag pan; shows empty-state guidance when the mesh has no texture or triangles.
- Canvas interactions in `app.js`: hit-testing for selected corners and triangles, corner drag at Q12.4 precision (raw pointer position rounded to 1/16 texel), whole-triangle sliding from inside the selected triangle, triangle selection synced with the Triangles tab and `#uv-tri-index`, click empty canvas to deselect. Live preview updates via `markDirty()` rAF while dragging; saves/export/check refreshes are debounced.
- Numeric U/V corner fields, scope selector (Selected triangle / Whole mesh), and transform tools: Flip U/V, Rotate 90° (Shift-click counter-clockwise), Fit 0..1, Snap texels, Reset UVs via box projection, scale/tile multiplier, and offset in texels.
- Projection tools: planar X/Y/Z, box, cylindrical and spherical wrap, using the synced Tiles/unit setting and Offset U/V texels. Cylindrical/spherical wrap around the mesh bbox Y axis with per-triangle seam unwrapping and axis-vertex longitude handling so caps/poles do not stretch across the texture.
- Core helpers in `meshEditor/core.js`: `ensureUVTable`, `uvBounds`, `flipUVs`, `rotateUVs90`, `fitUVs`, `scaleUVs`, `offsetUVs`, `snapUVs`, `projectUVs` (plus `boxProjectUVs` wrapper preserving the Stage 2 result); all return clamped raw Q12.4 entries and preserve unaffected triangles when given an index subset. `validateMesh(mesh, texture)` adds an info issue counting triangles whose UVs leave the first tile (wrap/repeat note) and includes UV footprint bytes; Check tab shows the info and does not count it as an error/warning.
- Viewport overlay shows the selected textured triangle's corner UV texel coordinates next to the existing cyan highlight.
- Verified: 26 Node checks covering bounds, flip/rotate/scale/offset/snap/fit on subsets, planar/box/cylindrical/spherical projections, seam continuity, validation/wrap info, UV footprint, project roundtrip and clone deep-copy; Stage 2 20-check suite still passes. Browser UI test covered texture creation/assignment, UV tab rendering, corner drag, whole-triangle slide, numeric edits, all transform/projection buttons, scope switching, tiles sync, Check tab info, zoom/pan, triangle-table selection sync, `.bsmesh` UV/texture roundtrip, empty/assigned texture transitions, with zero page errors. Live preview during a drag was verified in a temporary page with a timer-based rAF shim (the user's tab is hidden so Chrome pauses rAF): the preview canvas hash and numeric field changed before pointerup and matched the final frame; the temporary page and test data were removed and the user's project restored.

### Stage 4 — Export + `.bsrom` + validation (moderate)
Files: `meshEditor/exporter.js`, `core.js`, `app.js`, `index.html`.
Tasks:
1. Update `ARGS` copy (if not already in Stage 1); handle mixed flat/textured meshes in template: flat slots use `meshdef`, textured slots use `texmeshdef(..., MUn, texBank, texAddr)`; add `var MUn:u16 = <uvAddr>u16` per textured mesh.
2. `packageMeshData`: include UV table bytes per textured mesh; addresses table includes `uvaddr`, `uvbytes`; update RAM footprint/end address checks (`6V+9T+12T` textured).
3. Two-pass standalone compile/verification must still pass; verify blob includes UV bytes at addresses; update export info columns.
4. `.bsrom` export: collect unique referenced textures → `BssAssetCore.buildBsrom` blocks/merges at bank/offset (validate overlap, bank 0-255, offset + block <= 65536); download button/copy in Export tab; update note to import `.bsrom` into Bssembler before running; snippet mode outputs appropriate instructions/placeholders.
5. Validation/Check tab additions (texture/bpp/palette/block size/bank overlap, UV table footprint, textured mesh needs texture); update `.bsmesh`/OBJ (`vt`/`f v/vt`) if included.
6. Live end-to-end test: export standalone + `.bsrom` from Mesh Builder; in main page backup localStorage; import `.bsrom`, paste generated Bscript, compile (0 errors, byte size matches), emulate visible tab, screenshot/pixel histogram compare with Mesh Builder preview; restore localStorage; close test tabs.
- **Done when**: full authoring → export → import `.bsrom` → run in Bssembler produces the same textured scene as preview.

**Stage 4 implementation notes (done):**
- `meshEditor/core.js` adds `encodeUVs(mesh)` writing the `triangleCount * 12`-byte UV table (six little-endian u16 Q12.4 values per triangle in corner order); `meshByteSize` already matched the textured footprint `6V + 9T + 12T`.
- `meshEditor/exporter.js` now validates and packages textured meshes alongside flat ones:
  - `encodeTextureBlock(tex)` builds the TEXPOLY block through `BssAssetCore.buildTexpolyBlock`.
  - `collectTextureBlocks(projectOrTextures, meshes)` collects unique textures referenced by the exported mesh selection and throws descriptive errors for missing textures, unencodable blocks, invalid bank/offset, blocks past the 64 KB bank boundary, and overlapping blocks in the same bank.
  - `packageMeshData(meshes, baseAddress, texturesOrProject)` appends each textured mesh's UV table after its vertex/triangle tables; table rows now include `uvaddr`, `uvbytes`, `textured`, `texBank`, `texAddr`, `textureId`, `textureName`. Flat layout is unchanged.
  - Standalone programs emit `var MUn:u16 = <uvAddr>u16` and `texmeshdef(slot, MVn, MVNn, MTn, MTNn, MUn, bank, offsetu16)` for textured slots, `meshdef(...)` for flat slots, and header comments naming the required `.bsrom` import and texture placements. The two-pass layout check still verifies the whole blob (including UV bytes) against the real Bscript compiler output.
  - Snippet mode emits `texmeshdef(slot, vaddr u16, vcount u16, taddr u16, tcount u16, uvaddr u16, bank, texAddr u16)` plus UV/texture comments and the same flat `meshdef` lines; the data blob includes UV bytes.
  - `buildRomImage(project, { allMeshes })` collects the referenced unique textures, merges blocks that share a bank into one bank image, trims trailing zeros via `BssAssetCore.buildBsrom`, and returns one BSROM 1 text file with one `BANK n len` section per used bank plus a summary (`entries`, `banks`, `totalBytes`, `storedBytes`, `bankCount`). Selecting a single flat mesh returns `empty: true` and no ROM text.
- Export tab (`meshEditor/index.html`, `app.js`, `style.css`): the export table now has UVs @ RAM and shading columns and reports UV bytes in the data/RAM totals; a new **ROM image (.bsrom)** section shows referenced texture blocks, bank/offset ranges and stored bank bytes, with `#export-rom-out`, Copy .bsrom and Download .bsrom buttons. ROM export is independent of standalone/snippet mode, disables buttons when no textured meshes are selected, and surfaces block/bank/overlap failures. The export notes tell the user to import the `.bsrom` in Bssembler before compiling/running; `TEXMESHDEF` stores bank/offset so `ROMB` is not required.
- Check tab (`app.js`): overlap in a ROM bank is now an error (blocks cannot share bytes); bank/offset values must be integers in range; the RAM total shows the `V + T + UV` breakdown; a global **Textured export** summary reports unique referenced blocks/bytes/banks when `buildRomImage` succeeds or a "Textured export blocked: ..." error when it cannot build. Untextured projects report that no `.bsrom` is needed.
- Verification:
  - Node Stage 4 suite: **32/32** checks (UV encoding, flat unchanged, mixed flat/textured standalone verified against the real compiler, embedded UV bytes in compiled output, snippet addresses, single/multi-bank `.bsrom` build/parse, same-bank merging, per-mesh selection, overlap/64 KB/missing-texture/missing-UV/unencodable errors).
  - Regressions: Stage 3 suite **26/26**, Stage 2 suite **20/20**.
  - Browser Mesh Builder UI driver: **37/37** checks (flat export, ROM panel empty/disabled; texture creation/placement; textured `texmeshdef`/MU0 output; verified layout; ROM block decoding via `BssAssetCore.parseBsrom`/`parseTexpolyBlock`; snippet mode/base address; Check tab breakdown/ROM summary; overlap error + blocked export + disabled buttons; 64 KB boundary error and recovery; merged same-bank blocks; current-mesh-only export; flat current-mesh export; mixed textured+flat export), plus copy/download button checks (`mesh_<name>.bs` and `.bsrom`, copied BSROM text), with zero page errors.
  - Live end-to-end: built a mixed scene in Mesh Builder (rotated textured cube 16x16 4bpp at bank 1 offset 100, textured floor grid 8x8 2bpp at bank 1 offset 2048, flat sphere, custom camera), exported the standalone program and `.bsrom` from the UI, backed up main-page localStorage, imported the `.bsrom` through the real `#rom-file` input, pasted/compiled the generated Bscript (0 compiler errors, 2,547 bytes, bit-for-bit identical to the Node exporter build), emulated a rendered SYN frame, and sampled the logical 256x256 `#screen` pixels: hash **246107484** / 60,968 lit pixels / top-colour histogram matched the Mesh Builder software renderer preview exactly. Main-page localStorage and the user's Mesh Builder project/UI were restored afterward and test tabs/temp harness removed.
- Optional OBJ `vt` / `f v/vt` import/export was not included in Stage 4; `.bsmesh` v2 already round-trips textures, UV tables, and embedded pixel/palette data.

### Stage 5 — Polish, docs, tests, examples (moderate)
1. UI polish: controls help text, tooltips, keyboard/undo? (undo optional), texture/UV hints, empty states, performance for larger meshes (export debounce already deferred unless Export tab active; ensure texture preview efficient).
2. Add example: `examples/3d_textured_mesh_demo.bs` + `examples/3d_textured_mesh_demo.bsrom` (or extend docs with snippet) demonstrating textured cube/floor, spin/rotation, HUD.
3. Documentation: Mesh Builder note in `documentation.html` mention textures/UV/ROM workflow; `TEXMESHDEF` reference; `3D_PLAN.txt`/this file status update.
4. Regression suite/scripts kept concise: Node checks for primitives/validation/encoding/UV packing; emulator flat demo regression; pixel parity preview vs emulator for flat and textured.
5. Final cleanup: no temp files, unrelated working-tree changes untouched; ask before committing/pushing (or commit only relevant files when requested).
- **Done when**: docs/examples updated, all acceptance checks pass.

**Stage 5 implementation notes (done):**
- UI polish (`meshEditor/index.html`): top subtitle now lists `TEXMESHDEF`; texture/UV controls gained concise help/tooltips (texture assignment, tiles/unit, bank/offset constraints, bit depth, UV empty state); Export tab snippet wording now names `meshdef`/`texmeshdef`; texture hint explains the 8-byte header + palette + packed-pixel TEXPOLY block and 64 KB/no-overlap bank rules; Check tab data-format notes mention exporting/importing `.bsrom` for textured programs.
- Example: added `examples/3d_textured_mesh_demo.bs` + `examples/3d_textured_mesh_demo.bsrom`. It uses a 16x16 4bpp crate texture at bank 0 offset 0 (184 B) and a 16x16 2bpp floor tile at bank 0 offset 512 (84 B); a 4x4 tiled floor and spinning textured cube render via `TEXMESHDEF`/`MESH`/`MSHOW`, then HUD bars + `TXT16` labels are drawn after `MSHOW`. Program data is 1,173 B starting at RAM 239 (1,412 B total), verified against the real Bscript compiler with the two-pass layout check.
- Documentation (`documentation.html`): Mesh Builder note now covers textures/palette quantization, UV corner drag/slide/transforms/projections, `.bsrom` export and `.bsmesh` v2 round-trip, and geometry-only OBJ; 3D meshes section adds a textured working example note; `TEXMESHDEF` reference notes the example + Mesh Builder workflow. `3D_PLAN.txt` records the textured follow-up and related files.
- Verification:
  - Live example run: loaded the example `.bsrom` into the real emulator (`importRomText`; file-block bytes verified at bank 0 offsets 0 and 512), pasted the example into the real Bscript editor and compiled with 0 errors, confirmed the compile matched the Node exporter (1,412 bytes / 11,296 bits, hash `763169148`), executed to the first `SYN` frame, and confirmed a screenshot (`stage5-example.png`) shows the crate cube, tiled floor and both HUD bars/text. The 3D region (rows 16-235) matched the Mesh Builder software preview exactly: FNV hash `1994711402`, 56,320 lit pixels, identical top-colour histogram. The next two spun frames also matched preview yaw 1 and yaw 2 exactly (`3331594846`, `1612713760`).
  - Note: background Chrome tabs stall `File.text()`/timer-driven waits, so the live run imported the ROM through `importRomText` directly; real `#rom-file` input import was verified in the Stage 4 live test.
  - Regressions: Stage 4 Node suite 32/32, Stage 3 26/26, Stage 2 20/20; flat `examples/3d_mesh_demo.bs` emulator hash regression rechecked; Mesh Builder UI smoke check with localStorage backup/restore.
  - Test tabs/artifacts cleaned up; main-page localStorage restored to its original 19 keys, user Mesh Builder project/UI untouched.

---

## 5b. Post-plan follow-ups (done)

Stages 0-5 above are complete. Optional follow-ups completed afterward:

- **OBJ UV support:** `parseObj` reads `vt` records and `f v/vt` / `f v/vt/vn` faces (negative indices and polygon triangulation included) into Q12.4 UV tables; `exportObj` writes `vt` records and `f v/vt` when the mesh has a usable UV table. UVs are normalized against the selected/assigned texture size, with a 16×16 fallback when no texture exists. The Mesh Builder import/export buttons and status messages expose this flow; `.bsmesh` v2 remains the full-project format with embedded textures.
- **UV editor polish:** arrow keys nudge the selected corner (click a corner handle to select it) or the whole selected triangle by 1 texel, with Shift = 4 texels and Alt = ¼ texel; UV edits support Ctrl+Z / Ctrl+Y and Undo/Redo buttons, including drags, numeric edits and tool actions. Preview decode caching (reused across camera moves/spin, invalidated on model/texture edits) and batched UV wireframe strokes improve large-mesh responsiveness.
- **Broader 3D roadmap:** Milestone 3 benchmark workloads (`bench/scripts/3d_poly_bench.bs`, `bench/scripts/3d_mesh_bench.bs`) compare the POLY and MESH paths over the same fixed 120-frame icosphere scene; Milestone 4 adds `examples/3d_arena_demo.bs`, a 30 fps third-person arena with floor/walls, capsule player, moving collidable crates and HUD. See `3D_PLAN.txt`.

## 6. Test plan / verification details

### Node-side checks (fast, no browser)
- Stub `globalThis.ImageData` for `renderer.js` (`class ImageData { constructor(w,h){ this.width=w; this.height=h; this.data=new Uint8ClampedArray(w*h*4); } }`).
- Core: primitives validate no issues; flip/orient/merge/center/scale; encode bytes; OBJ roundtrip; v1 `.bsmesh` normalize to v2 defaults.
- Exporter: standalone build `verified === true`; blob address layout; snippet base formula (`binary bytes before blob + 3`); mixed flat/textured program compiles in real page with 0 errors and matching byte count.
- Texture helpers: `BssAssetCore.buildTexpolyBlock` / `parseTexpolyBlock` roundtrip; compare with emulator `getTexPolyTexture` header parsing for 1/2/4 bpp, 2..256 sizes.

### Browser live checks (Mesh Builder tab, `http://127.0.0.1:8000/meshEditor/`)
- Always back up `localStorage` keys `meshBuilder.project.v1` / `meshBuilder.ui.v1` (sessionStorage) before destructive tests; restore + reload after.
- `browse` tools: `browse eval`, `browse drag` via Node `execFileSync` for JSON args, Playwright `browse execute --file` for keyboard; check console/DOM; screenshots at `C:\Users\robin\AppData\Local\Temp\opencode\...`.
- Preview parity: read `#view` canvas pixel histogram (512×512) vs emulator `#screen` canvas (scaled 768×768 etc): colour proportions should match to rounding; sample exact pixels for known quadrants/faces.
- Camera/controls regression: existing camera controls and vertex drag tests may be re-run.

### Emulator live checks
- Use visible tab (`browse tabs new --id bs-test --url ... --keepVisible --keepOpen`); background tabs stall rAF/SYN.
- Backup main-page localStorage (`bscript`, `code`, `hdd`, plus any new keys like ROM image storage — inspect before) and restore after; close test tabs.
- Import `.bsrom` via UI file input; if automation is awkward, use `setInputFiles`/DOM file input with generated temp `.bsrom`.
- Check `#compiler-errors`, `#binary-code` bytes, `#screen` pixels/histograms, `#screen-fps`, `#cursor-pos`, `#command`.

### Acceptance criteria (textured feature)
- [x] `TEXMESHDEF` compiles from Bscript and Bssembly; existing opcodes/binaries unchanged.
- [x] Textured mesh renders correct perspective-correct UVs, wrap/tiling, 1/2/4 bpp, shading, near clipping, backface culling, z-buffer with multiple meshes; invalid texture draws nothing.
- [x] Mesh Builder can import texture, quantize/palette edit, assign texture, edit UVs (drag + projections), preview matches emulator, save/load `.bsmesh`.
- [x] Export standalone `.bs` + `.bsrom` runs in Bssembler to the same result as preview; flat meshes still export/run identically.
- [x] Validation reports texture/UV/RAM/ROM issues.
- [x] Documentation + example added.

---

## 7. Risks / open questions
- **`TEXMESHDEF` arg order/semantics**: bank/offset at define time vs active ROM bank at draw time; error handling for malformed texture (skip mesh vs flat fallback). Recommended: explicit bank+offset, skip draw if invalid.
- **Shading**: texture × continuous flat shade matches `MESH` look; `TEXPOLY` uses 8-level `SHADE_FACTORS`. Preview/emulator must use identical formula (truncation vs rounding).
- **UV seams**: per-corner UV table avoids vertex duplication; UV editor still needs per-corner editing. UV storage doubles triangle data (9→21 bytes per triangle incl. UV); check RAM budgets and validation.
- **ROM dependency**: textured exported programs need `.bsrom` imported. Alternative later: RAM-resident textures for small single-file demos (would need another format/opcode); ROM blocks are the primary plan because 256×256 4bpp is ~32 KB and won't fit RAM.
- **Texture quantizer**: auto-quantization quality/palette editing scope — keep MVP simple (nearest palette + editable palette), revisit if needed.
- **Uncommitted debugger work** in `emulator.js`/`sketch.js`/etc. may shift line numbers and conflict; inspect current files before editing and don't overwrite unrelated changes.
- **`meshEditor/exporter.js` duplicated `ARGS`** can silently desync if new opcode is added on only one side; add a test asserting key order matches `sketch.js` or extract shared table later if safe.
- **`bitmapDrawer/core.js` UMD global** requires loaded script before `app.js`; make sure file order in `meshEditor/index.html` is correct and Node tests can `require`/`vm` it.
- **Performance**: per-pixel texture sampling in JS raster adds cost; 256×256 low-poly target likely fine, keep flat fast path and per-face shaded palette (no per-pixel palette math).
- **Existing user state**: Mesh Builder localStorage may hold user work; tests must restore it. Main page localStorage may hold user scripts; back up/restore.

---

## 8. Working agreements for the implementing agent
- Read `AGENTS.md` at repo root; never stop the local web server.
- Back up user work before destructive edits (`.bsmesh`, `localStorage` keys, main-page `bscript`/`code`/`hdd`).
- Use real keyboard/mouse events for emulator input; blur focus before keys where applicable.
- Keep preview renderer and emulator renderer in lockstep; when changing one, update the other and verify pixel parity.
- Only stage/commit files related to this task; keep unrelated uncommitted debugger work untouched.
- Report what changed and what was verified, including pixel-parity and emulator run results.
