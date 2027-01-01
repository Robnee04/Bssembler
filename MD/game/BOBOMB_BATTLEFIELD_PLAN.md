# Bob-omb Battlefield — Implementation Plan

Status: Stages 0-5 complete and regenerated under the user-approved **v2
handedness correction** (2027-01-01); the original `d88e6b3` baseline is
recorded for history but superseded for Bob-omb and castle outputs by that
versioned visual correction. Stage 6 and Slice 2 are **complete** under the
revised gate (deterministic regression + live component/subset checks + manual
play; per-star automated live reachability is a diagnostic, not a gate).
**Stage 7 Tier 1** world/visual props and entities is **complete**, the
**medium-poly Mario player model** is **complete**, and **Stage 7 Tier 2**
core-loop entities (coins, red coins/star, bob-ombs, goombas, boxes,
1-up/heart, star) are **complete** (Tiers 3-4 pending): props are rendered
from ROM-extracted textures/models and frozen map data, the player is the
real SM64 second-LOD medium-poly Mario mesh in a static A-pose, and entities
use real extracted textures/geometry in banks 8-9 on a dynamic slot 29. Infrastructure delivery order and gates are tracked in
[SM64_COURSE_SLICES.md](SM64_COURSE_SLICES.md). Slice 0 (shared live harness),
Slice 1 (generic SM64 course toolkit + Inside the Castle lobby static profile),
and Slice 2 (shared gameplay runtime + Stage 6) are complete.

## Progress checklist

- [x] Stage 0 — Freeze conventions and scope (COMPLETE — `BOBOMB_DATA_FORMAT.md`)
- [x] Stage 1 — Rendering prerequisites in Bssembler (COMPLETE — 32 slots, color key, 8bpp; tests + live probe pass)
- [x] Stage 2 — Production map importer (COMPLETE — `tools/import-bobomb-map.mjs`, deterministic test, live overview verified)
- [x] Stage 3 — Complete static map renderer (COMPLETE — sampled water-sky flat color, derived fog, overview + spawn scripts, 46-check live pixel verification + reference screenshots)
- [x] Stage 4 — Collision pipeline and runtime (COMPLETE — collision package bank 2, 7 datasets, `collision.js` query core, `COLDEF`/`COLFLOOR`/`COLCEIL`/`COLWALL` opcodes, probe + live verification)
- [x] Stage 5 - World data export (placements) (COMPLETE - `BSPN` v1 bank 3 spawn table, 136 placements, 7 warps, 3 trajectories, spawn probe, marker overlay + live verification)
- [x] v2 handedness correction + signed-UV decode fix (COMPLETE, 2027-01-01 - approved versioned visual correction)
- [x] Stage 6 - First playable vertical slice (COMPLETE - shared runtime, deterministic verification, live subset + manual play; Slice 2)
- [x] Stage 7 Tier 1 — World/visual props and entities (COMPLETE - 17 trees, 13 signposts, 5 warp-node markers, gate + two-half grate; 28/32 slots)
- [x] Stage 7 medium-poly Mario player model (COMPLETE - real SM64 LOD2 `mario_geo_medium_poly_body`, `MARIO_ANIM_A_POSE`, 514 tris, banks 6/7, slots 17/28)
- [x] Stage 7 Tier 2 — Core-loop entities (COMPLETE - 68 yellow coins, 8 red coins + hidden star, 12 bob-ombs, 11 goombas, 5 boxes, 1-up/heart, star; banks 8/9, dynamic slot 29, `I` telemetry)
- [ ] Stage 7 Tiers 3-4 — Interactive props, cosmetics/audio
- [ ] Stage 8 — Game loop (red coin star), HUD, audio
- [ ] Stage 9 — Hardening, docs, packaging

> Note: measured numbers, hashes and old coordinate examples in the Stage 0-5
> sections below describe the original `d88e6b3`/pre-correction baseline or the
> adjacent stage as implemented at that time. Current v2-corrected versions,
> hashes, live results and visual fixes are recorded in
> [v2 handedness correction and signed-UV fix](#v2-handedness-correction-and-signed-uv-fix-2027-01-01---complete).

Sources:
- SM64 decompilation (source): `J:/thesloppening/sm64-master/`
- Supplied SM64 ROM: `J:/thesloppening/sm64-master/Super Mario 64 (USA).z64`
  (8,388,608 bytes, big-endian `.z64`; SHA-1 `9bef1128717f958171a4afac3ed78ee2bb4e86ce`
  matches `sm64.us.sha1`)
- Throwaway prototype converter (historical reference only, built against the retired
  DAE export): `C:/Users/robin/AppData/Local/Temp/opencode/bobomb_map_spike.mjs`
  (prototype output: `.bs`, `.bsrom`, metadata, reference screenshots in `bobomb_map_spike/`)

The former `J:/thesloppening/Nintendo 64 - Super Mario 64 - Locations - Bob-omb Battlefield/`
DAE/PNG folder has been retired and is no longer a source. All map geometry, textures,
gameplay data and actor assets now come from the decomp tree plus the supplied US ROM.

---

## 1. What the source data provides

### 1.1 Level geometry and textures (decomp)

- **Map geometry:** `levels/bob/areas/1/1/model.inc.c` … `levels/bob/areas/1/6/model.inc.c`
  — 158 `Vtx` arrays and 23 `Gfx` display-list arrays, containing 508 `gsSP2Triangles`
  + 85 `gsSP1Triangle` = 1,101 triangles. Vertex positions, UVs, vertex colors and
  layer/render flags are in source form; no DAE needed.
- **Scene wiring:** `levels/bob/areas/1/geo.inc.c`, `levels/bob/geo.c` and
  `levels/bob/leveldata.c` bind display lists to render layers (`LAYER_OPAQUE`,
  `LAYER_TRANSPARENT_DECAL`, `LAYER_ALPHA`), geometry modes (`G_LIGHTING`,
  `G_CULL_BACK`, `G_SHADING_SMOOTH`, `G_FOG`) and camera/background setup.
- **Textures:** 18 material/texture bindings referenced by the map display lists:
  - 5 level-specific `bob_seg7_texture_07000000/0800/1000/1800/2000` defined in
    `levels/bob/texture.inc.c` → ROM assets `levels/bob/0..4.rgba16.png`;
  - 13 shared `generic_0900xxxx` textures → ROM assets
    `textures/generic/bob_textures.*.rgba16.png` (plus the one IA16
    `.0B000.ia16.png` soft shadow).
  - Pixel data is not checked into the decomp tree; it is extracted from the supplied ROM
    (see 1.3).
  - Display-list state audit (verified by importer): the six `G_CC_SHADE` +
    `gsSPTexture(..., G_OFF)` occurrences are epilogues restoring state **after** the
    last child, so there are **no untextured draw calls**. Draws are 15 opaque slots
    under `G_CC_MODULATERGB` (1,043 tris), 2 alpha slots under `G_CC_DECALRGBA`
    (24 source tris; both are two-sided with `G_CULL_BACK` cleared), and 1 IA16
    `G_CC_MODULATEIA` soft-shadow slot (34 tris). 23 display lists are linked through
    `gsSPDisplayList` (6 geo-bound top lists → 23 reachable lists, 1,101 source tris).
  - `generic_0900B000` is the IA16 soft shadow and is excluded from the MVP map mesh.
  - `.rgba16` alpha is strictly 1-bit; the only non-binary alpha in the map is the
    excluded IA16 soft-shadow gradient.
- **Props:** `levels/bob/chain_chomp_gate/`, `levels/bob/grate_door/`,
  `levels/bob/seesaw_platform/` each have `model.inc.c`, `geo.inc.c`, `collision.inc.c`.

### 1.2 SM64 decompilation gameplay data

- Authoritative collision: `levels/bob/areas/1/collision.inc.c` — 570 vertices, 1,060
  triangles in 11 surface-type groups (`SURFACE_DEFAULT`, `HANGABLE`, `CLOSE_CAMERA`,
  `VERY_SLIPPERY`, `SLIPPERY`, `NOT_SLIPPERY`, `WALL_MISC`, `NOISE_DEFAULT`,
  `NOISE_SLIPPERY`, `BOSS_FIGHT_CAMERA`, `CAMERA_ROTATE_LEFT`) plus 17 bubble-tree special
  objects. Separate collision files exist for the seesaw, grate door, and chain-chomp gate.
- Placements: `levels/bob/areas/1/macro.inc.c` has 88 macro objects; `levels/bob/script.c`
  has 30 scripted objects and 7 warp nodes (spawn, 4 fading warps, success/death).
- Trajectories: `levels/bob/areas/1/trajectory.inc.c` (metal balls, Koopa).
- Behavior reference: `src/game/behaviors/*.inc.c` (bob-omb, goomba, coin, cannons, chain
  chomp, seesaw, King Bob-omb, etc.) and player/collision code in `src/game/`.
- Actor geometry/display lists: `actors/<name>/model.inc.c`, `geo.inc.c` and `anims/`.

### 1.3 Asset extraction from the supplied ROM

- The supplied US ROM is hash-verified against `sm64.us.sha1`, so it is the exact ROM the
  decomp addresses.
- `assets.json` maps all ROM-extractable assets to US ROM offsets, including 3,998 PNG
  textures (`textures/` 3,076, `levels/` 457, `actors/` 465) and audio. This covers the
  map textures, shared/generic textures, prop textures, and actor textures (coins, star,
  bob-ombs, trees, etc.).
- Extraction method for this repo: implement the extractor in **Node** (`tools/extract-sm64-assets.mjs`
  or inside the importer), reading `assets.json` US offsets directly from the supplied
  ROM and decoding the N64 texture formats needed (RGBA16, IA16; RGBA32/IA8/IA4/CI if
  required later). This avoids depending on `extract_assets.py`, `python` or `make`, none
  of which are available on this Windows shell's PATH (the decomp script remains a
  reference; it also requires the ROM copied to `baserom.us.z64` and built
  `tools/sm64tools`).
- Extraction output is generated data (write to an ignored/generated folder such as
  `bobomb-assets/`); do not depend on the retired DAE/PNG folder.
- Audio: existing Sound Studio assets (`examples/bobomb_battlefield_3d.*`) remain the
  implementation audio source; extracted ROM sequences/samples may be referenced for
  behavior fidelity only.

### 1.4 Prototype findings (carried over to decomp geometry)

- Geometry conversion: scale 1/512 into Q8.8 (`raw = round(sm64 / 2)`), reverse
  triangle winding for Bssembler front faces, merge by material, deduplicate vertices.
  Decomp positions are already the same SM64 integer coordinates the DAE export
  used, so the same conversion applies. UVs use SM64 `tc` s10.5 → Bssembler Q12.4
  with `raw = round(tc / 2)` and **no V flip** (both formats are top-down); clamp-mode
  UVs are baked per corner. Verified live against the prototype overview screenshot.
- Earlier broken renders were converter bugs (triangle record packing, mixed vertex stride
  on `Mesh13` / `Mesh16` with COLOR inputs), not source data problems.
- Live prototype (retired DAE source) rendered 15 materials / 1,043 triangles in 4bpp with
  no engine changes: 27,291-byte mesh payload, 27,993-byte program, 9,032-byte `.bsrom`,
  32 KB RAM.
- Render-only benchmark: ~0.6–0.8 ms/frame at 256x256 including presentation.
- Excluded from prototype: soft shadow, fence, gate (needed alpha). Full map has 18
  material/texture bindings (17 excluding soft shadow).

---

## 2. Engine gaps (required before full map)

1. **32 mesh slots** — DONE in Stage 1 (`R3D_SLOTS = 32`).
2. **Color-key transparency** — DONE in Stage 1 (header byte 0 bit 7 + byte 3 key index;
   keyed texels discard color and depth; emulator, preview, asset tools, docs).
3. **Mode 3 = 8bpp / 256-color textures** — DONE in Stage 1 (emulator, preview, Mesh
   Builder, Bitmap Drawer, docs).
4. **Still missing:** entity runtime, player, camera, HUD, and game loop. Collision queries
   are available as `COLDEF`/`COLFLOOR`/`COLCEIL`/`COLWALL` (Stage 4).

---

## 3. Multi-stage plan

### Stage 0 — Freeze conventions and scope — COMPLETE
- Lock world conversion: scale 1/512 into Q8.8, reversed winding, `SURFACE_*`
  flag mapping; verify collision and render meshes share the same space.
- Define one stable object-type ID table shared by importer, runtime, and metadata JSON
  (generic types like `COIN`, `RED_COIN`, `BOBOMB`, `GOOMBA`, `SIGN`, `CANNON`, `STAR`,
  `TREE`; map-specific types like `SEESAW`, `GRATE`, `CHAIN_CHOMP_GATE`, `BRIDGE`,
  `ELEVATOR`, `WARP`, `BUBBLE_TREE`, `METAL_BALL`).
- **Single-star MVP:** implement only the **red coin star** first — Act 1, collect the 8
  red coins, `bhvHiddenRedCoinStar` spawns the star at `(-6000, 1000, 2400)` (SM64 units),
  collect it to clear. No King Bob-omb/Koopa/other stars in the first playable build.
- Back up saved editor state; create a feature branch (no push unless asked).

Exit: written data-format + ID spec (`BOBOMB_DATA_FORMAT.md`); no code yet. (met —
see [BOBOMB_DATA_FORMAT.md](BOBOMB_DATA_FORMAT.md))

### Stage 1 — Rendering prerequisites in Bssembler (hard blocker) — COMPLETE
- 32 mesh slots across emulator, Mesh Builder, docs, metadata, tests.
- Color-key transparency in texture header/raster paths/preview/assets/docs.
- Mode-3 8bpp/256-color textures in emulator, preview renderer, asset tools, UI, docs.
- Transparency index / bpp exposed in Mesh Builder and Bitmap Drawer texture UIs.
- Tests added in `asset-formats-test.js` (58 checks) and registered in
  `tools/run-all-tests.js`.
- Live verified: slot 31 textured mesh with 8bpp texture + color key renders opaque
  texels and discards keyed texels (background visible) at 30 fps; Mesh Builder and
  Bitmap Drawer pages load with the new UI; full suite passes (9 groups).

Exit: `node tools/run-all-tests.js` passes; probes draw 32 slots, 8bpp textures, and
transparent texels correctly in both Mesh Builder and emulator. (met)

### Stage 2 — Production map importer (decomp + ROM) — COMPLETE
- Implemented `tools/import-bobomb-map.mjs`:
  - Parses the decomp display-list call graph starting from `levels/bob/areas/1/geo.inc.c`
    (and validates against `leveldata.c`), resolving `gsSPDisplayList` into
    `levels/bob/areas/1/{1..6}/model.inc.c` rather than blindly dumping `Vtx` arrays.
  - Parses `gsSPVertex` base/count/offset, `gsSP1Triangle`/`gsSP2Triangles`,
    `gsSPTexture` on/off, `gsDPSetTextureImage`, `gsDPSetCombineMode`,
    `gsSPSetGeometryMode`/`gsSPClearGeometryMode` (`G_LIGHTING`, `G_CULL_BACK`,
    `G_SHADING_SMOOTH`, `G_FOG`), fog color/range, and tile wrap/clamp.
  - Extracts referenced textures from the supplied US ROM via `assets.json` US offsets:
    MIO0 decompression + RGBA16/IA16 decode in Node (no Python/make dependency):
    5 `levels/bob/*.rgba16.png` (32x32) + 12 reusable
    `textures/generic/bob_textures.*` RGBA16 (11×32x32 + one 32x64 `06000`), excluding
    IA16 `0B000` soft shadow.
  - Converts geometry with the frozen conventions: Q8.8 `sm64/2`, **no V flip**
    (SM64 `tc` s10.5 → Q12.4 `raw = round(tc / 2)`, top-down rows), reversed winding
    for `G_CULL_BACK`, two-sided duplication where culling is off, per-slot vertex
    dedupe. Clamp S/T UVs are baked to the edge texel.
  - Material audit result: **15 opaque `MODULATERGB` + 2 alpha `DECALRGBA` = 17 map
    slots**; no untextured `G_CC_SHADE` draw calls exist (those are state-restoring
    epilogues). Slot key = layer + texture/format + combiner + cull/light/fog state;
    shading smoothness is recorded but not split because Bssembler uses flat engine
    lighting.
  - Texture bank: 17 8bpp blocks, 31,624 bytes in BSROM bank 0. Alpha slots
    (`levels/bob/0`, `generic_09008800`) use key index 255 (`0x83`/byte 3 = 255);
    lossless palettes where ≤ capacity, deterministic median-cut for `levels/bob/2`
    (318 colors), `levels/bob/3` (303) and `generic_09009800` (258).
  - Geometry payload: 29,040 bytes in BSROM bank 1 (2-byte-aligned per-slot vertex,
    triangle, UV tables); script loads it with `romb(1)`/`ipt16` into RAM at 2048.
    Compiled program 863 bytes; required RAM 35,184 / 65,536 bytes (`ramh16(2048)`,
    4 KB runtime reserve; headroom 30,352).
  - Props included after alpha: `chain_chomp_gate` (slot 17, 2 tris),
    `grate_door` (slot 18, 3→6 two-sided tris), `seesaw_platform` (slot 19, 12 tris).
    Total **20/32 slots** (12 free for entities); IA16 shadow excluded (34 tris).
  - Emits `bobomb-assets/bobomb_map.bs` (compilable loader + static overview harness),
    `bobomb_map.bsrom` (bank 0 textures, bank 1 geometry) and
    `bobomb_map.manifest.json` (materials, bounds, spawn, object counts, payload/ROM
    sizes, RAM budget, source/texture/output hashes). Output folder is git-ignored.
  - Manifest world audit: spawn `(-6558, 0, 6464)` yaw 135 (byte 96), 8 red coins,
    hidden red-coin star `(-6000, 1000, 2400)`, 88 macro objects, 30 scripted objects,
    7 warp nodes.
- Deterministic regression test: `bobomb-map-test.mjs` (registered in
  `tools/run-all-tests.js`) verifies ROM/MIO0/decode sanity, frozen payload/texture/
  BSROM/program hashes, slot/material/triangle audit, payload table invariants, exact
  texture blocks, 64 KB RAM budget, world metadata, and byte-identical second import.

Verified: `node tools/import-bobomb-map.mjs` regenerates all outputs from
`sm64-master` + supplied ROM; `node tools/run-all-tests.js` passes (12 groups,
13,928 suite assertions with the committed Bob-omb suites only). Live emulator probe rendered the imported map at 30 fps and matched
the historical overview composition (winding/UVs/camera/colors verified).
Note: `bobomb_map.bs` was the Stage 2 render harness; Stage 3 completed the
sky/fog polish, fixed overview + spawn scripts and live pixel verification below.

### Stage 3 — Complete static map renderer — COMPLETE
- Demo `.bs` using production ROM: all map materials including fence/gate alpha, optional
  soft shadow disabled/excluded as budgeted, fixed overview/spawn cameras.
- **Sky/fog decision:** decomp uses `BACKGROUND_OCEAN_SKY` + `geo_skybox_main` and
  `levels/bob/level.yaml` has `skybox-bin: water`. MVP uses a flat sky/fog fallback color
  (sampled from the extracted water skybox or the old `(160,160,160)` grey, recorded in
  the manifest); render the ROM-extracted water skybox panorama as a 2D background only
  if budget/scope allows.
- Verify live: materials correct, transparency layers correctly, performance, RAM/ROM sizes.
- Reference screenshots + pixel-region sanity test.

Implemented:
- Importer now emits two fixed-camera static renderers sharing the same BSROM and map
  slots: `bobomb_map.bs` (overview) and `bobomb_map_spawn.bs` (low spawn view matching
  the historical `fixed_spawn.png` camera: raw `(-3072, 896, 3328)`, yaw 96, pitch 0,
  fov 65). Both draw slots 0-16 in layer order (opaque 0-14 then two-sided alpha 15-16);
  prop slots 17-19 remain defined; their placements are exported in the Stage 5 spawn table.
- **Sky (flat fallback):** extracted `textures/skyboxes/water.png` (MIO0 image
  131,392 B = 64 unique 32x32 RGBA16 tiles + 80-entry pointer table) directly from the
  supplied US ROM. Sampled mean RGB of the upper sky half (tile rows 0-3, 32,768 texels,
  all opaque) = **`(119, 158, 253)`**, emitted via `rgb(119, 158, 253)`. The water-sky
  panorama is not rendered because the software renderer clears to one RGB sky color and
  has no textured scene background; recorded in the manifest (`sky.panorama.rendered:false`).
- **Fog:** decomp `gsSPFogColor(160,160,160)` + `gsSPFogPosition(980,1000)` with camera
  frustum near/far `100/30000` converted through the N64 depth-fog formula (`fm=6400`,
  `fo=-6144`, z_ndc 0.96..1.0 -> SM64 4,297.994..30,000 units) to Bssembler world units
  8.3945..58.59375, raw Q8.8 **`2149..15000`**. Emitted as
  `fog(160, 160, 160, 2149, 15000)` each frame after `scene(...)` (linear view-depth
  approximation of N64 screen-depth fog). Manifest records both SM64 and Bssembler forms.
- Manifest schema bumped to version 2: `sky`, `fog.sm64`/`fog.bssembler`, `cameras`
  (`overview`/`spawn`), `programs` (`overview`/`spawn` hashes/bytes), `program` alias,
  `files.spawnBs`, and budget uses the larger of the two compiled programs (overview
  886 B, spawn 887 B; payload base 2048 unchanged).
- Live verified in the real emulator (new `tools/verify-bobomb-render.mjs`, 46 checks):
  both views run at 30 fps (settled), RAM rows 2048 / 64 KB, geometry bank 1, frame
  loop `JMP`, no compile errors. Overview corners (16x16) are exactly flat sky
  `119,158,253`; center 64x64 is all terrain; removing alpha slots 15/16 changes 361
  pixels inside their reference regions with sparse fills (slot 15 bbox `141,86..160,105`
  fill 0.155; slot 16 fill 0.012) proving keyed holes; removing fog changes 37,040
  pixels and every changed pixel moves toward `(160,160,160)`. A wrong-unit control
  (`fog(160,160,160,8,58)` instead of Q8.8 `2149,15000`) overfogs 37,043 terrain pixels,
  all farther from the fog color than the expected render, proving live fog scale/units.
  Spawn view: sky corners flat, bottom corners terrain, center 89% terrain; alpha
  slot 15 bbox `187,130..253,141` fill 0.531, slot 16 fill 0.062; all 21,688 fogged
  pixels move toward fog color.
- Reference screenshots and report saved in git-ignored `bobomb-assets/reference/`:
  `overview.png` (256x256 logical, hash `4ff3ac4c...`), `spawn.png` (256x256 logical,
  hash `08ac81f5...`), `verification.json`. Captures are deterministic 256x256 PNGs
  built from the logical pixel buffer (independent of display scale/DPR) and are only
  written on a passing run. Pixel-region checks use logical 256x256 canvas coordinates
  against fixed in-canvas reference regions (sky corners, terrain center, alpha
  slot 15/16 diff bboxes, fog diff).
- Deterministic regression test updated (`bobomb-map-test.mjs`, 3,497 checks after Stage 4, 3,515 after Stage 5; original Stage 3 suite 3,429): skybox
  decode/hashes/sample, fog conversion, camera presets, new script/program hashes,
  20 slot definitions vs 17 map draws, render order (`rgb` -> `scene` -> `fog` -> mesh
  slots -> alpha slots -> `mshow`), alpha-slot projection into the live reference
  regions, spawn-vs-overview script equivalence, byte-identical repeat import.

Exit: full map renders correctly in live emulator with headroom for props/entities.
(met — 20/32 slots used (12 free), RAM 35,184/65,536 B required with 4 KB reserve,
headroom 30,352 B; live 46-check verify passes and reference screenshots captured.)

### Stage 4 — Collision pipeline and runtime — COMPLETE
- `tools/import-bobomb-map.mjs` parses `levels/bob/areas/1/collision.inc.c` (570 verts /
  1,060 tris in 11 surface groups + 17 bubble trees) plus `seesaw_platform`
  (`bob_seg7_collision_bridge`, 8/12), `grate_door` (15/14) and `chain_chomp_gate`
  (4/2) collision files. Surface names are resolved from `include/surface_terrains.h`.
  It also parses the three prop placements from `levels/bob/script.c` and emits both
  raw local and world-placed copies.
- Quantized collision package: BSROM **bank 2**, **12,796 B** including the `BEND`
  trailer. Header `BCOL` v1 + directory (7 × 16 B) + 7 vertex/triangle tables:
  vertex record 6 B (`i16` x,y,z Q8.8, `raw = round(sm64/2)`), triangle record 8 B
  (`u16` v0,v1,v2 + surface type u8 + gameplay flags u8). Datasets: `area1` (id 0),
  `seesaw_local`/`grate_local`/`chain_chomp_gate_local` (ids 1–3),
  `seesaw_placed`/`grate_placed`/`chain_chomp_gate_placed` (ids 4–6). Format details in
  [BOBOMB_DATA_FORMAT.md](BOBOMB_DATA_FORMAT.md) section 5.
- Runtime query layer: shared UMD `collision.js` (`window.BssCollision` / Node), ported
  from `surface_collision.c` / `surface_load.c` static semantics — 16×16 cell partition
  (SM64 cell 1024, boundary ±8192, 50-unit cell buffer, floor/ceiling sorted lists with
  stable source order, walls in source order), 78-unit floor/ceiling buffer, camera
  boundary ignore, intangible-floor rescan, 200-unit wall radius clamp. Native VM
  instructions (opcodes 108–111): `COLDEF` (5 args, 8 slots, decode 6 B/8 B RAM tables
  at call time, cleared on reset), `COLFLOOR` (9 args, height + type/surface-flags +
  normal Q8.8, miss `-5500`/`0xFFFF`), `COLCEIL` (miss `10000`/`0xFFFF`), `COLWALL`
  (10 args, pushed x/z + hit count + first wall type/flags). All compiler/assembler
  `ARGS` copies, forced-u16 operand positions, editor intelligence metadata, main-page
  cheat sheet and `documentation.html` cards updated; `collision.js` is precached
  (service worker `v17`).
- Probe: generated `bobomb_collision_probe.bs` loads geometry (bank 1 → 2048) and
  collision (bank 2 → 31,232), defines all 7 sets, logs **42** `OUT16` values (5 floor,
  1 ceiling, 3 wall cases) and idles in a 30 fps `SYN`/`JMP` loop. Exact output values
  are in the manifest `collision.probe.expected` and verified live by
  `tools/verify-bobomb-collision.mjs` (plus a no-`COLDEF` control that must return the
  documented miss sentinels; report saved to git-ignored
  `bobomb-assets/reference/collision-verification.json` on pass; 39 checks live).
- Budget: probe program compiles to **456 B** (below the 2,048 B payload base);
  overview/spawn remain 886/887 B, so worst-case program stays **887 B**.
- Exit floor heights (Q8.8 raw; SM64-equivalent = raw × 2):
  - spawn `(-3279, 0, 3232)` → `0` raw, type `0x29` (SM64 0)
  - mountain summit `(818, 2150, -2783)` → `2147` raw, `BOSS_FIGHT_CAMERA` `0x65`/flags `0x20` (SM64 4294; original decomp f32 4293.0)
  - fortress plateau `(-1200, 750, -2500)` → `510` raw, normal `(-50,250,25)` (SM64 1020; decomp 1019.955)
  - seesaw center `(-1151, 500, 512)` on `seesaw_placed` → `384` raw (SM64 768)
  - bridge end `(-904, 500, 759)` on `seesaw_placed` → `384` raw (SM64 768)
  - ceiling `(-1377, 0, -2041)` → `320` raw, normal `(0,-256,0)`; wall pushes:
    fortress `-1125,550,-2425` → `(-1139,-2452)` hit 1; seesaw side `-1063,365,424`
    → `(-1059,420)` hit 1; wall miss leaves x/z unchanged, hit 0, flags `0xFFFF`.
- `node tools/run-all-tests.js` passes with the deterministic
  `bobomb-collision-test.mjs` suite (**3,547 checks** after Stage 5; Stage 4 suite was
  3,536; package/BSROM/record checks, flags, probe expected values, independent
  quantized + decomp-f32 reference comparisons, budget gate), the expanded
  `bobomb-map-test.mjs` (**3,515 checks**) and the Stage 5 `bobomb-spawn-test.mjs`
  (**3,962 checks**): **12 groups (10 suites + 2 asset checks), 13,928 suite
  assertions**. The Stage 3 render verifier still passes 46/46, the Stage 4 live
  collision verifier passes 39/39, and the Stage 5 live spawn verifier passes 181/181.

Exit: probe drops a point and reports exact floor heights at spawn, mountain, fortress,
seesaw, and bridge; 64 KB budget gate passes. (met — 42-value live probe + no-COLDEF
control; RAM required **48,124 / 65,536 B** including 4 KB reserve, headroom **17,412 B**;
geometry 29,040 B + collision 12,796 B, payload base 2,048, collision base 31,232; no mesh
slot changes (20/32). Stage 5 later adds the 1,372 B spawn table and raises required RAM to
49,500 B with 16,036 B headroom.)

### Stage 5 - World data export (placements) - COMPLETE
- `tools/import-bobomb-map.mjs` parses `levels/bob/areas/1/macro.inc.c` (88 macro objects),
  `levels/bob/script.c` (30 scripted objects, 7 `WARP_NODE` entries, `MARIO_POS`),
  `levels/bob/areas/1/trajectory.inc.c` (3 trajectories, 81 points), the 17 special bubble
  trees in `areas/1/collision.inc.c`, and `levels/bob/leveldata.c` includes. It resolves
  macro presets/behavior params (C define/enum expression evaluator), model IDs, dialog IDs,
  warp node IDs, behavior names, yaws and Q8.8 positions.
- BSROM bank 3 = `BSPN` v1 spawn package (**1,372 B**, 136 records): 8-byte header (`BSPN`,
  version 1, reserved 0, u16 record count), 10-byte records (`type`, `yaw`, `act`, `param`,
  x/y/z i16 LE Q8.8), `BEND` trailer. Stage 0 pencilled in 8-byte records, but four metadata
  bytes + three i16 coordinates require 10 bytes; this is corrected and documented in
  [BOBOMB_DATA_FORMAT.md](BOBOMB_DATA_FORMAT.md). Record order: index 0 derived `SPAWN`
  from `MARIO_POS` `(-6558,0,6464)` yaw 135 param 10 (`WARP_NODE_0A`); 1-88 macro objects
  (8 red coins at indices 30-37); 89-118 scripted objects (hidden red-coin star at index 111,
  `(-6000,1000,2400)`); 119-135 bubble trees. Manifest `placements` stores all 136 full
  records with source lines, type IDs, positions/yaw/acts/params, resolved models/behaviors
  and `bhvParam` values; object type IDs 28-32 were appended for source placements omitted
  from the Stage 0 draft table (28 `WOODEN_POST`, 29 `HIDDEN_STAR_TRIGGER`, 30 `CHAIN_CHOMP`,
  31 `EXCLAMATION_BOX`, 32 `KOOPA_RACE_ENDPOINT`).
- Generated `bobomb_spawn_probe.bs` (1,015 B) loads bank 3 at `spawnBase = 44,032` and logs
  108 bytes (header + selected spawn/red-coin/star records); live `tools/verify-bobomb-spawn.mjs`
  passes **181 checks** (the 108 values, no-loader control all zero, 83-byte diff, state, and
  all marker/overlay pixels). `bobomb_spawn_view.bs` (886 B)
  renders the map from the `markers` camera (overview position/yaw/pitch, fov 85);
  `bobomb_spawn_markers.bs` (447 B) overlays 5-pixel crosses for spawn (green), 8 red coins
  (red) and hidden star (yellow) without clearing the canvas; the live verifier checks every
  overlay pixel and confirms all other map pixels are unchanged. Reference artifacts:
  `bobomb-assets/reference/spawn-markers.png` and `spawn-verification.json`.
- RAM/RAM budget: geometry 29,040 B at 2,048 (ends 31,088); collision 12,796 B at 31,232
  (ends 44,028); spawn 1,372 B at 44,032 (ends 45,404); + 4,096 reserve = **49,500 / 65,536 B**
  (`ramh16(2048)`), headroom **16,036 B**. BSROM 4 banks / 101,221 B: textures 31,624 +
  geometry 29,040 + collision 12,796 + spawn 1,372. Largest program 1,015 B (all fit below the
  2,048 B payload base). 20/32 mesh slots remain.
- Deterministic regression `bobomb-spawn-test.mjs` (**3,962 checks**) covers importer
  determinism, independent decomp parsing, macro preset/param resolution, package
  layout/records/rejections, BSROM bank 3, budget, probe expectations and marker
  projection; `bobomb-map-test.mjs` (**3,515 checks**) and `bobomb-collision-test.mjs`
  (**3,547 checks**) were updated for manifest version 4 / bank 3 / revised budget.
  `node tools/run-all-tests.js` passes **12 groups (10 suites + 2 asset checks),
  13,928 suite assertions** with the committed Bob-omb suites; Stage 4 live collision
  (39/39), Stage 3 render (46/46) and Stage 5 spawn (181/181) verifiers all pass.

Exit met: manifest lists every placement with type/position/yaw/params and cross-checks;
debug markers are live-verified pixel-for-pixel against the rendered map.

### Stage 6 - First playable vertical slice - COMPLETE (Slice 2)

Status: implementation, deterministic verification, live component checks,
mountain/bridge/fall live subset, and manual play validation complete. The
shared runtime lives in `tools/sm64/gameplay-runtime.mjs`, the pure-JS
physics/collision reference in `tools/sm64/play-sim.mjs`, route
planning/validation in `tools/sm64/reachability.mjs`, and the Stage 6 profile
in `tools/sm64/profiles/bobomb-stage6.mjs`. `tools/build-bobomb-play.mjs`
writes only `bobomb_play.bs`, `bobomb_play.manifest.json`, and
`bobomb_reachability.json` without rewriting the map-import artifacts. The
automated all-11-route live run is no longer a gate: deterministic reachability
validates all routes, a live subset covers the emulator/runtime, and per-star
live reachability remains a diagnostic when the user reports an issue while
playing.
- Player entity + third-person camera + collision in Bscript/Bssembly: movement, turning,
  simplified jump(s), gravity, ground/wall collision, fall-out death; use the Stage 5
  `SPAWN` record from `MARIO_POS` at `(-6558, 0, 6464)`, yaw 135 (the scripted
  `bhvSpinAirborneWarp` object is at y=1000); 30 Hz fixed timestep; keyboard input.
- Placeholder sprite/quad player first.
- Add an early static-collision reachability check for all 8 red coins; if any requires
  seesaw/bridge/gate/elevator/cannon/warp, include only the minimum needed piece.

Exit: live emulator — walk, jump, climb mountain, cross bridge, fall and respawn without
clipping, at 30 fps; measured RAM/frame-time reported.

#### Stage 6 measured result (complete, v2 handedness-corrected)

- Runtime: 30 Hz fixed step (`fps16(30)` + one `syn()` per frame, `oclk(1)`),
  camera-relative walk, jump/gravity, ground/wall collision via
  `COLFLOOR`/`COLWALL`, fall-out respawn, third-person camera, keyboard input,
  placeholder billboard player, optional shared lift platform, and cannon
  launcher trigger. Controls: W/S forward/back, A/D strafe, Left/Right orbit
  camera (Left adds +2 yaw to orbit the boom left; Right adds 254 / -2 yaw to
  orbit the boom right), Space jump, R respawn, P OUT16 telemetry, E use
  launcher.
- Minimum props: seesaw geometry slot 19 + collision dataset 4 (static fixed
  floor at raw y=`384`; no tilt/weight physics until Stage 7 Tier 3;
  checkerboard lift mesh slot 20 (decomp child 0 deck top `yMin/yStart=170`,
  `yMax=370`, `halfX=90`, `halfZ=54`, speed 5, `xRaw -806, zRaw 2233`),
  cannon launcher mesh slot 21 (`xRaw 2900, zRaw 2800`, target
  `(-2050, 1536, 815)`, `drawTargetMarker:false`). Seesaw draw placement under
  v2 mirror: `xRaw 1151, yRaw 359, zRaw 512, yawByte 224`. Gate, chain-chomp
  gate, and scripted warps excluded.
- Build: `bobomb_play.bs` 18,718 B source / 2,942 B compiled (SHA-256
  `5421618a3a363e3e16b2174260da2a63e2038166c7bb5f4681a5be1bbcc402fd`;
  compiled SHA-256
  `c7f302657b1c4258d513978f788db5202e7a9181405ba516712366c2169afba7`).
  Payload base 4,096, collision base 33,280, spawn base 46,080, mesh data base
  2,660 (282 B mesh tables embedded in the compiled program image after `EXT`).
  Required RAM 51,548 / 65,536 B with 13,988 B headroom. Spawn record 0 raw
  `(3279, 0, 3232)`, yaw 160 (source MARIO_POS `(-6558, 0, 6464)`, yaw 135;
  mirrored by the v2 correction).
- Reachability: all 11 routes headlessly valid — 8 red-coin routes plus
  mountain (38 waypoints), bridge (22), and fall (8); pure-JS validation
  `allOk: true`, zero route respawns except the intentional fall-respawn route.
- Deterministic suites: `tests/bobomb-play-test.mjs` (**820 checks**) and
  `tests/bobomb-handedness-test.mjs` (**59 checks**), registered as **Bob-omb
  play** and **Bob-omb handedness** in `tools/run-all-tests.js`. Legacy suite
  counts unchanged: map 3,515 / collision 3,547 / spawn 3,967 / toolkit 176.
  Full regression: **20 groups (17 suites + 3 asset checks), 15,565 suite
  assertions**; `node tools/check-links.js` passes **578 checks**.
- Live verification (v2-corrected artifacts): play component checks
  `--skip-routes` **70 checks pass, 1 skipped**; mountain/bridge/fall route
  subset **81/81 checks pass** at 30 fps target with 60 fps headroom readout,
  213 grounded samples, 0 clips, 0 floor mismatches. Reference screenshots
  `play-initial.png`, `play-mountain.png`, `play-bridge.png` and report
  `bobomb-assets/reference/play-verification.json` regenerated. Per-star live
  red-coin routes are intentionally not an automated gate; deterministic
  reachability is used as a diagnostic when manual play reports an issue.
- Post-live-play fixes (2027-01-01): `--skip-routes` **70 checks pass, 1
  skipped**; subset `red_coin_5,bridge` **77 checks pass** (112 grounded
  samples, 0 clips, 0 floor mismatches) exercising jump-to-deck + lift ride and
  seesaw bridge crossing.

### v2 handedness correction and signed-UV fix (2027-01-01) - COMPLETE

User-approved versioned visual correction for the two visual defects reported
from Stage 6 live play; legacy suite assertion counts are unchanged and new
coverage lives in `tests/bobomb-handedness-test.mjs` (59 checks).

- **Mirrored map (root cause + fix):** SM64 data is right-handed while
  Bssembler's camera/projection is left-handed; the import was individually
  consistent but rendered reflected left-right. The import pipeline now mirrors
  world X **after** Q8.8 quantization (normalizing `-0`), negates yaw bytes,
  reverses mesh front winding / collision `v1/v2` ordering, mirrors fixed
  cameras (`x -> -x`, `yaw -> -yaw`) and Stage 6 authored coordinates. The
  Bssembler engine projection is unchanged. Implementation:
  `tools/sm64/geometry.mjs` (`quantizeMirroredXQ88`, `mirrorYawByte`,
  `buildSlotGeometry`), `tools/sm64/profiles/bobomb.mjs`,
  `tools/sm64/static-course.mjs`, `tools/sm64/convert.mjs`,
  `tools/sm64/profiles/bobomb-stage6.mjs`, `tools/sm64/profiles/castle-lobby.mjs`,
  `tools/sm64/gameplay-runtime.mjs`, `tools/bombomb-play-program.mjs`.
  Orbit controls later reverted to the SM64/arena third-person convention
  after live play still reported mirrored controls: Left adds +2 yaw (boom
  orbits left), Right adds 254 / -2 yaw (boom orbits right); movement axes
  stay camera-relative.
- **UV distortion (root cause + fix):** SM64 UVs are stored as valid signed
  two's-complement Q12.4 values; the emulator decoded them unsigned, so any
  triangle crossing the sign boundary swept ~4096 extra texels. Fixed in
  `src/engine/emulator.js` (`r3dTexMeshDefine` and `TEXPOLY` decode
  `signed16(raw) / 16`) and `meshEditor/renderer.js` preview parity. Frozen UV
  bytes/geometry payloads were already valid and required no UV regeneration;
  this is the same issue that affected wall/path textures and the seesaw plank.
- **Version/manifest changes:** map manifest v5 (`coordinateSystem.xMirrored:
  true`, `handednessCorrection`, mirrored winding/angles text); static-course
  manifest v2; play manifest v2. Collision/spawn binary package layouts remain
  v1 because record formats are unchanged.
- **v2 artifact hashes:** map manifest
  `f4c4749edaefe559aabdb4edacc35ebca8675dca3f5685b705a55061523d2bcb`;
  BSROM `d25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef`
  (101,221 B); geometry bank `21f7737c988c6a5dacf3acd043bcda533307628a1643e08ab6866d493ccb88b0`;
  collision bank `892b8eb99084eeb270d22082bc774d56eca922a0fa1b8bec127c38295b549b73`;
  spawn bank `0fa1c4a716fdd9af688580794988dc3b25ed65ab276f1aba6732597c7a4af80a`;
  play manifest `3c0081894d53d9e67eaf65bfe60b8f8b26bfb0f155b051d258ddf8dd5b20fcfb`;
  reachability `0099f93a7b72b9e5b878ff240b7610d763d0403b3a53ec72e80ce9c1512637b0`.
  Castle lobby static outputs also regenerated: script
  `8f0226103d3b29ee14ce634c65ce01bedc0547b76f1d42bb547da2a044182552` (1,307 B,
  compiled 465 B `b97c960c...`), BSROM
  `44b57a6305d2069d8e0d7305da6d09e18164c24ea8229db8b0d3ff526d0e61f8`, manifest
  `8a3297619255521b08b3da11313d7f8fbd3b1e2e179b1555432e89fd40d8b439`, camera raw
  `(512, 1024, 2560)`.
- **Live/reference rebaseline:** legacy live verifiers all pass:
  render **46/46** (overview hash `f9643ae1ad5c15c041a3d303c48c555485c27c5db97cd170a6db44afabe9ad10`,
  spawn hash `67f05c68f934ec8586fa315b51791fd9116e18fa44d1829c66c3650b5621cabd`),
  collision **39/39**, spawn **181/181**; castle lobby render **48/48** (render
  hash `fe40ab3107742c375a17fee85672a0c011bdb8e0f77105d3f9cd89a1bbcb8fe9`);
  play subset **81/81** (above). Reference PNG/JSON files under
  `bobomb-assets/reference/`, `castle-lobby-assets/reference/` and
  `bobomb-assets/*.json` were regenerated as explicit visual-correction evidence.
- **Visual issues resolved:** the map is no longer left-right mirrored; wall/path
  textures and the seesaw plank decode signed UVs correctly. Manual play test
  state remains with the user's open demo tab; reload the page to pick up the
  new engine/util files.

### Stage 7 — Props and entities in tiers — TIER 1 COMPLETE (Tiers 2-4 NOT STARTED)
Port simplified state machines from decomp behaviors (not 1:1), in priority order:
1. Tier 1 (world/visual): trees (alpha billboards using ROM-extracted tree textures),
   signs, warp nodes, bubble trees, bridge/seesaw/gate/cage meshes from decomp prop
   models.
2. Tier 2 (core loop): yellow coins, red coins, bob-ombs, goombas, breakable boxes,
   1-ups/hearts, stars.
3. Tier 3 (interactive): cannons (closed/open + firing), seesaw, purple switch + grate,
   chain chomp gate + chain chomp, checkered elevator, metal balls (trajectories).
   Deferred post-MVP: King Bob-omb, Koopa, other star objectives.
4. Tier 4 (cosmetic/audio): water bombs/bubbles, explosions, particles, SFX.
5. Animation/model extraction from `sm64-master` (`actors/*/model.inc.c`, `geo.inc.c`,
   `anims/`, textures extracted from the supplied ROM via `assets.json`). Use real
   ROM-extracted textures/models as the default for props and entities (coins, star,
   bob-omb, tree, etc.); placeholders only where a model port is not done yet (e.g. the
   player before the Mario model is wired up).

Runtime notes: small entities as 2D sprites/billboards where possible to conserve mesh slots
(~18 map + ~5 props is tight against 32); spatial activation; per-frame budget; only the
~25–30 actors used in Bob-omb Battlefield, many trivial.

Exit: each tier live-verified; hitboxes work; 30 fps and RAM budgets hold.

#### Stage 7 Tier 1 result (COMPLETE, 2027-01-01)

- **Scope delivered (world/visual only, no new collision slots or routes):**
  - **Bubble trees:** all 17 `BUBBLE_TREE` placements (records 119-135) drawn
    as two camera-facing alpha billboard halves using ROM-extracted
    `actors/tree/tree_left_side` / `tree_right_side` 32x64 RGBA16 textures
    (`bubbly_tree_geo`, 2 triangles, binary color-key index 255). 34 `billb`
    draws at frozen v2-mirrored positions; tree winding reversed once for
    Bssembler's BILLB front face.
  - **Wooden signposts:** all 13 `SIGNPOST` placements drawn with ROM-extracted
    `actors/wooden_signpost` back/front 32x32 textures (`wooden_signpost_geo`,
    21 source triangles, 2 material slots) at decomp `GEO_SCALE` 0.25
    (`scale16 = 64`) and frozen mirrored yaw/positions. 26 `mesh` draws.
  - **Gate + grate/cage meshes:** frozen map slot 17 (`chain_chomp_gate`, raw
    `(-728, 384, 223)` yaw 24) drawn at runtime slot 22; frozen map slot 18
    (`grate_door` / bars grill) drawn as **two derived half-doors** matching
    `bhvOpenableGrill` (`halfWidth = 320`: raw `(880, 0, -1602)` yaw 110 and
    `(1170, 0, -1467)` yaw 238) at runtime slot 18. Zero new geometry/texture
    bytes (frozen bank 1 payload + bank 0 `generic_09008800`). Static only;
    no collision datasets 5/6 enabled yet.
  - **Warp nodes:** 5 scripted `WARP_NODE` placements (records 114-118) shown
    as generated cyan `(0,220,255)` 32x48 upright marker billboards (slot 27)
    so warp spots are visible; teleport/fade behavior is deferred/documented.
  - **Bridge/seesaw:** Stage 6 seesaw platform (slot 19, dataset 4) retained
    unchanged.
  - **Deferred:** signpost dialogs, tree pole hitboxes, warp teleport/fade,
    gate/grate opening or breaking, seesaw tilt, particles/audio; Tier 2-4
    entities remain pending.
- **Artifacts and format:** frozen Stage 0-5 `bobomb_map.*` bytes are
  unchanged. Play build evolves `bobomb_play.bs` (28,027 B source / 5,125 B
  compiled) and `bobomb_play.manifest.json` (schema version 3) plus new
  `bobomb_play.bsrom` (6 banks: frozen banks 0-3 byte-identical + bank 4
  textures 9,248 B + bank 5 prop package 904 B; 115,027 B total) and static
  verification views `bobomb_props_view.bs` / `bobomb_props_warp_view.bs`.
  Bank 4/5 layout, prop tables, `BPRP` header and slot allocation are
  documented in [BOBOMB_DATA_FORMAT.md](BOBOMB_DATA_FORMAT.md).
- **Budgets:** 28/32 mesh slots used (free 28-31); RAM required 54,152 /
  65,536 B (headroom 11,384 B); bases payload 5,632 / collision 34,816 /
  spawn 47,616 / prop 49,152; mesh blob 324 B embedded after `EXT`.
- **Hashes:** play script `ba9ef8ce…`, compiled program `d4923820…` (5,125 B),
  play BSROM `a05fb6a7…` (115,027 B), play manifest `94afbe99…`, props view
  `59731d32…`, warp view `7436f4c6…`; reachability `0099f93a…` unchanged.
  Legacy frozen map files and legacy suite counts (map 3,515 / collision
  3,547 / spawn 3,967 / toolkit 176 / handedness 59) remain unchanged.
- **Verification:** `node tools/run-all-tests.js` passes 21 groups / 16,355
  suite assertions (new `tests/bobomb-stage7-test.mjs`: 783 checks; play suite
  now 827 checks). `node tools/check-links.js` passes 580 checks.
  `node tools/verify-bobomb-props.mjs` passes 113 checks (72 static + 41 live
  isolated-browser checks): props view baselines/diffs (trees 604 px, signs
  19 px, gate/grate 92 px), warp close-up 384 cyan px, play spawn 30 fps and
  telemetry/player pixels, reference shots under
  `bobomb-assets/reference/stage7-*.png`. `verify-bobomb-play.mjs
  --skip-routes` passes 72 checks (1 skipped) and `--routes red_coin_5,bridge`
  passes 79 checks with 0 clips/floor mismatches.

#### Stage 7 Mario player model result (COMPLETE, 2027-01-01)

- **Scope delivered:** replaced the red 48x80 billboard placeholder with the
  real SM64 second-LOD `mario_geo_medium_poly_body` model (including the
  high-poly face branch, cap-on/eyes-front default, closed fists) in the
  static one-frame `MARIO_ANIM_A_POSE` (`anim_0E`) pose, root scale 0.25,
  grounded to 77 raw height, facing +Z and rotated by runtime `faceYaw`.
  514 source triangles: 466 untextured `Lights1`-colored + 48 textured across
  five face/emblem textures packed into one lossless 128x64 8bpp atlas. No
  skeletal animation is ported; idle/walk motion remains a static mesh.
- **Build/artifacts:** new `tools/sm64/player-model.mjs` emits bank 6 (atlas
  8,968 B) and bank 7 (geometry 7,122 B); `bobomb_play.bsrom` is now 8 banks /
  136,835 B (frozen 0-3 + Tier 1 4-5 byte-identical), with the v4 manifest.
  Slots used 29/32 (free 29-31): slot 17 flat `MESHDEF`, slot 28 atlas
  `TEXMESHDEF`; embedded blob drops the 42-byte placeholder (324 -> 282 B,
  slots 20/21/27). Bases add `playerGeomBase = 50,176`; compiled 5,195 B;
  required RAM 61,394/65,536 B (headroom 4,142 B). Hashes: script `560e364d...`,
  compiled `e7ef2c21...`, BSROM `9bcbdfd9...`, manifest `ed2dcc13...`; frozen
  map/reachability and Tier 1 prop views unchanged.
- **Verification:** deterministic `node tools/run-all-tests.js` 21 groups /
  16,531 suite assertions (Stage 7 895, play 891, handedness 59); live
  `verify-bobomb-props.mjs` 124 checks (player spawn diff 665 px, red 231 /
  blue 122 / brown 42 signature colors, 30 fps) and
  `verify-bobomb-play.mjs --skip-routes` 75 checks / 1 skipped. Live demo tab
  shows Mario on the spawn slope at 30 fps; previous editor/localStorage state
  backed up under `__bobomb_pre_mario_2027-01-01`.

#### Stage 7 Tier 2 core-loop entities result (COMPLETE, 2027-01-01)

- **Scope delivered:** real-asset core-loop entities rendered and interactive:
  68 yellow coins (9 frozen coin formations expanded: 1 horizontal ring,
  3 horizontal lines, 5 vertical flying rings; plus 5 single coins), 8 red coins, 12
  bob-ombs, 11 goombas (3 triplet spawners expanded x3 + 2 singles), 5
  breakable boxes (2 small), 1-up, recovery heart, direct star, and the
  hidden red-coin star at raw `(3000,500,1200)` after 8 red coins. Runtime
  handles coin/red-coin pickup, star activation/collection, goomba/bob-omb
  stomp defeat vs side-contact damage with 30-frame invulnerability, box
  break loot, lives/heart/health caps, and respawn reset. Deferred: hidden
  star triggers, hidden 1-up triggers, animations, explosion/particles, box
  item spawns.
- **Build/assets:** new `tools/sm64/entity-props.mjs` (bank 8 real textures
  21,568 B; 858 B geometry), `tools/sm64/entity-tables.mjs` (856 B, 107
  expanded 8-byte records), `tools/sm64/entity-sim.mjs` (pure-JS mirror).
  Bank 9 (1,714 B) loaded at `entityDataBase = 58,880`; state 107 B at
  `entityStateBase = 60,594`; single dynamic slot 29 rebound per type with
  `TEXMESHDEF` (30/32 slots used, free 30-31). New
  `bobomb_entities_view.bs` live showcase (8 sprites on sky, 30 fps, compiled
  566 B).
- **Budgets/hashes:** play script 39,328 B / 6,732 B compiled `51c035db...` /
  `3d194e3d...`; manifest v5 `5cb99aa7...`; BSROM 10 banks / 168,324 B
  `30209d58...`; bases payload 7,168 / collision 36,352 / spawn 49,152 /
  prop 50,688 / playerGeom 51,712 / entityData 58,880; RAM required 64,690 /
  65,536 B (headroom 846 B including 4,096 reserve). Frozen Stage 0-5,
  reachability and Tier 1 warp view hashes unchanged.
- **Verification:** deterministic `node tools/run-all-tests.js` passes 22
  groups / 18,025 suite assertions (new `tests/bobomb-entities-test.mjs` 1,332;
  Stage 7 1,002; play 946; handedness 59; frozen map/collision/spawn/toolkit
  counts unchanged), `node tools/check-links.js` 580. Live
  `tools/verify-bobomb-entities.mjs` passes 69 checks (entity showcase 1,675
  non-sky px, 489 unique colors, fps 28-31, per-sprite diffs; view hash
  `92161aeb...`); `verify-bobomb-props.mjs` 131 checks; `verify-bobomb-play.mjs
  --skip-routes` 81 checks / 1 skipped (fps 32, I telemetry initial
  `[0,0,8,3,0,0,0,0]`). Manual live yellow-coin spawn probe returned
  `[1,0,8,3,0,0,0,0]`, confirming runtime pickup. References under
  `bobomb-assets/reference/stage7-tier2-*`.

### Stage 8 — Game loop (red coin star), HUD, audio — NOT STARTED
- **MVP objective:** single star — the red coin star. Collect 8 red coins, show the
  hidden red coin star at `(-6000, 1000, 2400)` (SM64 units), collect it → Star Get /
  course clear. No other stars or bosses in MVP.
- HUD: coins, red coin count (0–8), star collected state, health, minimal text banner.
- Optional sign dialogs using decomp dialog table as reference (nice-to-have, not MVP).
- Audio: reuse `examples/bobomb_battlefield_3d.bssound.json` and
  `examples/bobomb_battlefield_3d_player.bs`; add SFX via Sound Studio (coin, red coin,
  jump, star spawn, star collect).
- Optional localStorage save/checkpoint.

Exit: complete single-star loop: spawn → collect 8 red coins → star appears → collect star
→ clear/reset, with music/SFX.

### Stage 9 — Hardening, docs, packaging — NOT STARTED
- Regression suites: importer, collision, ROM budget, 32-slot/alpha/8bpp engine tests,
  example compile checks.
- Docs: map example, converter usage, asset requirements/credits (SM64 decomp + supplied
  US ROM; generated assets are extracted locally, not redistributed).
- Run `node tools/run-all-tests.js`; keep local server running; preserve editor state.

Exit: all suites green; example project reproducible.

---

## 4. Risks and decisions

- **Asset pipeline:** all assets come from the supplied US ROM + decomp source
  (`sm64-master`). No retired DAE folder dependency and no external rips. Map/actor
  textures and actor geometry are available through `assets.json` offsets and decomp
  display lists; extraction is done in Node (no Python/make dependency), stays
  deterministic, and generated outputs are ignored by git.
- **Material/state fidelity:** decomp display lists encode combiner/cull state that the
  DAE export hid. Stage 2 audit verified **15 opaque + 2 alpha = 17 map slots** and no
  untextured `G_CC_SHADE` draws (the six `G_CC_SHADE` occurrences are epilogues). The
  importer still supports untextured `MESHDEF` for future sources. Slots are keyed by
  layer + texture/format + combiner + cull/light/fog; props add 3 slots, total **20/32**.
- **Vertex shading:** SM64 per-vertex RGBA/shading is flattened to per-triangle RGB for
  untextured meshes; textured meshes use Bssembler's flat lighting. Smooth vs flat
  shading is recorded in the manifest but not used to split slots. Acceptable v1
  fidelity tradeoff.
- **RAM/ROM budget:** Stage 5 measured **29,040 B** geometry payload at bank 1 RAM base
  2,048 (ends 31,088) + **12,796 B** collision package from BSROM bank 2 at aligned base
  **31,232** (ends 44,028) + **1,372 B** spawn package from BSROM bank 3 at aligned base
  **44,032** (ends 45,404) + 4 KB runtime reserve = **49,500 / 65,536 B** (`ramh16(2048)`),
  headroom **16,036 B**. Generated programs: overview 886 B, map spawn view 887 B, collision
  probe 456 B, spawn probe 1,015 B, marker view 886 B, marker overlay 447 B (all below the
  2,048 B payload base; budget worst case 1,015 B). BSROM uses 4 banks and 101,221 B: textures
  31,624 B (bank 0), geometry 29,040 B (bank 1), collision 12,796 B (bank 2), spawn 1,372 B
  (bank 3); skybox is sampled from ROM only (not stored in a bank). Verify measured budget per
  stage. Sky/fog `FOG` adds per-pixel fog raster cost: settled FPS measured 29-30 at 30 fps
  target/live display; keep an eye on it as entities and collision are added.

- **Collision fidelity:** the quantized Q8.8 collision matches decomp query semantics
  (16x16 cells, sorted floor/ceiling/wall lists, 78-unit floor/ceiling buffer, 50-unit
  cell buffer, 200-unit wall radius clamp) on the quantized records; compared with the
  original unquantized decomp f32 floors, the sampled probe points agree within 1 SM64
  unit, while steep slopes elsewhere can differ more (up to ~14 units in random checks)
  because vertex quantization rounds odd SM64 coordinates. This is accepted for MVP
  and documented in [BOBOMB_DATA_FORMAT.md](BOBOMB_DATA_FORMAT.md).
- **Slot pressure:** Stage 2 map + props used 20/32 slots; Stage 6 runtime meshes
  added 3 more and Stage 7 Tier 1 props (gate/grate, tree halves, sign faces, warp
  marker) bring the play build to **28/32** with 4 free slots (28-31) and 11,384 B RAM
  headroom. Use the 2D sprite path / texture atlases and shared prop banks for small
  Tier 2-4 entities so slots go to larger actors; do not overwrite frozen map slots
  without a versioned correction.
- **Fidelity vs effort:** simplified behavior ports for v1, not full SM64 AI/physics.
- **Texture colors:** Stage 2 packed **17 × 8bpp blocks = 31,624 B** (5 bob + 11 generic
  32x32 + one 32x64 `06000`, excluding IA16 `0B000`). Most palettes are lossless; only
  `levels/bob/2` (318→255), `levels/bob/3` (303→254 opaque + key) and
  `generic_09009800` (258) are quantized. Alpha textures (`levels/bob/0` and
  `generic_09008800`) use reserved index 255 as the binary color key. The IA16 soft
  shadow is the only non-binary alpha source and stays excluded.
- **Stage 6 visual issues (resolved 2027-01-01 via approved v2 correction):**
  - **Map appeared mirrored:** root cause was right-handed SM64 world data in
    Bssembler's left-handed camera/projection. Fixed by mirroring X once in the
    import pipeline (geometry, collision, placements, cameras, Stage 6
    coordinates) and inverting winding; engine projection unchanged. Orbit
    controls kept SM64/arena boom semantics (Left +2 yaw, Right -2 yaw) after
    the initial v2 flip was reported mirrored in live play. Batched into the approved versioned visual
    correction with updated hashes/tests/references recorded above.
  - **Wall/path UV distortion and seesaw plank mismatch:** root cause was valid
    signed two's-complement Q12.4 UVs decoded unsigned in the emulator/preview.
    Fixed in `src/engine/emulator.js` and `meshEditor/renderer.js` with no
    artifact/hash changes.
- **Post-live-play prop fixes (2027-01-01):**
  - **Checkerboard elevator placement:** decomp `OBJECT(MODEL_CHECKERBOARD_PLATFORM,
    1612,300,4611, ...)` spawns a scaled child at `(1612,300,4466)` (raw
    `(-806,150,2233)`, top surface ~raw y=170, collision scale 0.7/1.5 -> half
    extents 90/54). The Stage 6 lift had started at raw y=8 with half extents
    120/80, so it sat on the slope and intersected the nearby decomp map post.
    Fixed `PLAY_PLATFORMS[0]` to `halfX=90, halfZ=54, yMin=yStart=170, yMax=370,
    speed=5`; red_coin_5 route now jumps onto the deck then rides to `y=350`.
  - **Bridge/seesaw:** verified slot 19 placement (`xRaw 1151, yRaw 359, zRaw
    512, yawByte 224`) and rendered vertices match decomp placement math and
    collision dataset 4 to <=1.24 raw (0.74 raw XZ). The tall
    cream-colored plank seen near the elevator is decomp map geometry (slots
    2/13 post at raw x=-891, z=2279..2330) sharing the seesaw texture; lifting
    and shrinking the lift removes its overlap with the platform.
  - **Yellow sky box:** it was the cannon launcher's optional target marker
    billboard drawn at the floating-island warp target `(-2050,1536,815)`.
    Disabled with `drawTargetMarker:false` (runtime default now also requires
    explicit `true`), while keeping the launcher marker at the cannon position
    and retaining target coordinates for the E-trigger warp. Regenerated play
    artifacts (script 18,718 B / 2,942 B compiled; manifest/reachability hashes
    updated in the measured result above).

## 5. Immediate next step

Stage 6, Slice 2, **Stage 7 Tier 1**, the **medium-poly Mario player model**,
and **Stage 7 Tier 2 core-loop entities** are complete with full deterministic
and live verification (new entity suite/verifier and updated props/play
verifiers recorded in the measured results above). Next: **Stage 7 Tier 3**
(interactive props: cannons, seesaw, purple switch + grate, chain chomp
gate, checkered elevator, metal balls), then Tier 4 cosmetics/audio, Stage 8
red-coin star/HUD/audio, and Stage 9 hardening. Use deterministic reachability
as a diagnostic when manual play reports an issue; do not gate per-star
progress on long automated red-coin browser runs. Keep 30/32 slot accounting
(free 30-31, dynamic entity slot 29) and the tight RAM budget (846 B headroom
beyond the 4,096 B reserve) in mind; use real ROM-extracted textures/models
as the default. Important: do not commit/push unless requested, keep the local
server on `http://127.0.0.1:8000/`, and preserve the user's open demo
tab/editor state (reload only when ready to pick up new engine utilities).
