# Bob-omb Battlefield — Implementation Plan

Status: Stages 0-3 complete. Next: Stage 4 (collision pipeline and runtime).

## Progress checklist

- [x] Stage 0 — Freeze conventions and scope (COMPLETE — `BOBOMB_DATA_FORMAT.md`)
- [x] Stage 1 — Rendering prerequisites in Bssembler (COMPLETE — 32 slots, color key, 8bpp; tests + live probe pass)
- [x] Stage 2 — Production map importer (COMPLETE — `tools/import-bobomb-map.mjs`, deterministic test, live overview verified)
- [x] Stage 3 — Complete static map renderer (COMPLETE — sampled water-sky flat color, derived fog, overview + spawn scripts, 46-check live pixel verification + reference screenshots)
- [ ] Stage 4 — Collision pipeline and runtime (NEXT)
- [ ] Stage 5 — World data export (placements)
- [ ] Stage 6 — First playable vertical slice
- [ ] Stage 7 — Props and entities in tiers
- [ ] Stage 8 — Game loop (red coin star), HUD, audio
- [ ] Stage 9 — Hardening, docs, packaging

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
4. **Still missing:** collision, entity runtime, player, camera, HUD, and game loop.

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
`sm64-master` + supplied ROM; `node tools/run-all-tests.js` passes (10 groups, 6,273
suite assertions). Live emulator probe rendered the imported map at 30 fps and matched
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
  prop slots 17-19 remain defined but unplaced until Stage 5.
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
- Deterministic regression test updated (`bobomb-map-test.mjs`, 3,429 checks): skybox
  decode/hashes/sample, fog conversion, camera presets, new script/program hashes,
  20 slot definitions vs 17 map draws, render order (`rgb` -> `scene` -> `fog` -> mesh
  slots -> alpha slots -> `mshow`), alpha-slot projection into the live reference
  regions, spawn-vs-overview script equivalence, byte-identical repeat import.

Exit: full map renders correctly in live emulator with headroom for props/entities.
(met — 20/32 slots used (12 free), RAM 35,184/65,536 B required with 4 KB reserve,
headroom 30,352 B; live 46-check verify passes and reference screenshots captured.)

### Stage 4 — Collision pipeline and runtime — NEXT
- `tools/import-bobomb-data.mjs` (or collision-split) parses `collision.inc.c` plus
  seesaw/gate/chain-chomp collision files into compact quantized data (~3.4 KB vertices +
  ~8.5 KB triangles with surface-type byte; consider coarse XZ grid index).
- Port simplified query layer from `surface_collision.c`: floor height/normal, ceiling,
  wall push-out; surface flags (slippery, hangable, camera types, boss camera).
- Verify against decomp semantics via probe comparing sampled floor heights.
- **RAM budget:** Stage 2 mesh payload (29,040 B) + collision (~12 KB) +
  spawn/runtime/scratch requires **64 KB RAM (`ramh16(2048)`)**; keep ROM-resident data
  in banks. Record measured usage in the manifest/checks.

Exit: probe drops a point and reports exact floor heights at spawn, mountain, fortress,
seesaw, and bridge; 64 KB budget gate passes.

### Stage 5 — World data export (placements) — NOT STARTED
- Same importer parses `macro.inc.c` (88 objects), `script.c` (30 objects, 7 warps),
  `trajectory.inc.c`, special bubble trees, with model IDs / behavior params / yaw.
- Emit compact spawn table in `.bsrom` or source data with documented layout; for MVP
  only spawn, 8 red coins, hidden red-coin star are required at runtime.
- Placement cross-checks use decomp source geometry/scene (`levels/bob/...`) and
  `leveldata.c`; there are no DAE `obj_*` markers anymore.

Exit: manifest lists every placement with type/position/yaw/params; debug markers match map.

### Stage 6 — First playable vertical slice — NOT STARTED
- Player entity + third-person camera + collision in Bscript/Bssembly: movement, turning,
  simplified jump(s), gravity, ground/wall collision, fall-out death; spawn at
  `(-6558, 1000, 6464)`, yaw 135; 30 Hz fixed timestep; keyboard input.
- Placeholder sprite/quad player first.
- Add an early static-collision reachability check for all 8 red coins; if any requires
  seesaw/bridge/gate/elevator/cannon/warp, include only the minimum needed piece.

Exit: live emulator — walk, jump, climb mountain, cross bridge, fall and respawn without
clipping, at 30 fps; measured RAM/frame-time reported.

### Stage 7 — Props and entities in tiers — NOT STARTED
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
- **RAM/ROM budget:** Stage 3 measured **29,040 B** geometry payload + fixed-camera
  programs 886/887 B (budget worst case 887 B) + 4 KB reserve = **35,184 / 65,536 B**
  (`ramh16(2048)`), headroom 30,352 B. Texture bank is **31,624 B** in bank 0; geometry
  is bank 1; skybox is sampled from ROM only (not stored in a bank). Collision (~12 KB)
  and runtime/spawn data still must fit the remaining headroom on the 64 KB target.
  Verify measured budget per stage. Sky/fog `FOG` adds per-pixel fog raster cost:
  settled FPS measured 29-30 at 30 fps target/live display; keep an eye on it as
  entities and collision are added.
- **Slot pressure:** 20 slots used (map + props), 12 free under the 32-slot cap; use the
  2D sprite path for small entities so slots go to larger actors.
- **Fidelity vs effort:** simplified behavior ports for v1, not full SM64 AI/physics.
- **Texture colors:** Stage 2 packed **17 × 8bpp blocks = 31,624 B** (5 bob + 11 generic
  32x32 + one 32x64 `06000`, excluding IA16 `0B000`). Most palettes are lossless; only
  `levels/bob/2` (318→255), `levels/bob/3` (303→254 opaque + key) and
  `generic_09009800` (258) are quantized. Alpha textures (`levels/bob/0` and
  `generic_09008800`) use reserved index 255 as the binary color key. The IA16 soft
  shadow is the only non-binary alpha source and stays excluded.

## 5. Immediate next step

Stage 4: build the collision pipeline + simplified runtime query layer from
`levels/bob/areas/1/collision.inc.c` (plus seesaw/gate/chain-chomp collision files):
emit quantized vertices/triangles/surface flags, port floor/ceiling/wall queries, and
verify sampled floor heights at spawn, mountain, fortress, seesaw, and bridge while
keeping the 64 KB budget gate. Stage 3 static renderer (sky/fog, overview + spawn views)
is complete and live-verified; rerun `node tools/verify-bobomb-render.mjs` when touching
emulator rendering.
