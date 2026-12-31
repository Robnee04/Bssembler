# Bob-omb Battlefield — Data Format and ID Spec (Stage 0)

Status: Stage 0 conventions, verified by the Stage 2 importer (`tools/import-bobomb-map.mjs`) and Stage 3 static renderer (`bobomb_map.bs` / `bobomb_map_spawn.bs`, `tools/verify-bobomb-render.mjs`).
Related: [BOBOMB_BATTLEFIELD_PLAN.md](BOBOMB_BATTLEFIELD_PLAN.md)

---

## 1. Coordinate and angle conventions

- **World scale:** 1 Bssembler world unit = 512 SM64 units. All SM64 positions
  (`levels/bob/...` decomp source, collision, ROM-extracted data) convert identically:
  - `world = sm64 / 512`
  - `Q8.8 raw = round(sm64 / 2)` (because `raw = world * 256`)
- Y is up. No X mirror.
- **Angles:** SM64 level script and macro yaw values are in degrees.
  - Bssembler byte angle = `Math.round(deg * 256 / 360) & 255`
  - Equivalently for a 16-bit SM64 full-turn angle `a`: `(a >> 8) & 255`.
  - Bssembler yaw 0 looks along +Z, increasing yaw turns toward +X.
- **Decomp mesh conversion (frozen from prototype):**
  - Source is the decomp level geometry in `levels/bob/areas/1/{1..6}/model.inc.c`
    (vertex/display-list data) with layer/display-list bindings from
    `levels/bob/areas/1/geo.inc.c` and `levels/bob/leveldata.c`. The retired DAE/PNG
    folder is not used.
  - Traverse the display-list call graph from the area geo/leveldata, resolving
    `gsSPDisplayList`; parse `Vtx` arrays (`position`, UV, RGBA) and Gfx commands
    (`gsSPVertex` base/count/offset, `gsSP1Triangle`, `gsSP2Triangles`, `gsSPTexture`,
    `gsDPSetTextureImage`, `gsDPSetCombineMode`, `gsSPSetGeometryMode` /
    `gsSPClearGeometryMode`).
  - Use map geometry only (no duplicate/dark variants or alternate exports).
  - Merge triangles into material slots keyed by **layer + texture + combiner mode +
    geometry state** (not texture name alone), deduplicate vertices.
    - Stage 2 audit of the Bob-omb map: 15 opaque `G_CC_MODULATERGB` slots + 2 two-sided
      alpha `G_CC_DECALRGBA` slots; both alpha slots use `G_CULL_BACK` cleared and emit
      both windings. There are no untextured draw calls (`G_CC_SHADE` appears only in
      state-restoring epilogues), though the importer still supports `G_CC_SHADE` →
      untextured `MESHDEF` for other sources.
    - `G_CC_MODULATEIA` (IA16 `generic_0900B000`, soft shadow): excluded from the MVP map
      (34 tris; the only non-binary alpha in the map).
  - Scale positions `src / 2` into raw Q8.8 (same as `sm64 / 512` world).
  - UVs: SM64 `tc` is s10.5 (1 texel = 32), Bssembler UV is Q12.4 (1 texel = 16), so
    `raw = round(tc / 2) & 0xffff`. Both SM64 and Bssembler textures are top-down:
    **no V flip**. For textures drawn with `G_TX_CLAMP` (map slots: `generic_09009800`
    and `bob/4` clamp S), clamp the corner raw coord to `[0, (width-1)*16]` /
    `[0, (height-1)*16]`; otherwise wrap.
  - Reverse triangle winding (`(a,b,c) -> (a,c,b)`) for `G_CULL_BACK` faces; for
    two-sided materials (culling off) emit both windings so both faces render.
  - Textured mesh shading uses Bssembler's flat engine lighting, not SM64 per-vertex
    colors; untextured `MESHDEF` triangles carry baked RGB (fidelity tradeoff). Shading
    smoothness is recorded in the manifest but not used to split slots.
- **Fog/sky (frozen by Stage 3):** decomp uses `BACKGROUND_OCEAN_SKY` + `geo_skybox_main`
  (`levels/bob/areas/1/geo.inc.c`) and `levels/bob/level.yaml` has `skybox-bin: water`.
  - **Flat sky fallback:** extract `textures/skyboxes/water.png` from the US ROM (MIO0
    image 131,392 B = 64 unique 32x32 RGBA16 tiles in an 8x8 top-down atlas +
    80-entry big-endian pointer table 320 B). Sky half = tile rows 0-3 (y < 128);
    mean RGB over those 32,768 opaque texels = `(119, 158, 253)`. Emit
    `rgb(119, 158, 253)` as the scene clear color. The panorama is not rendered: the
    Bssembler software renderer has no textured scene background; recorded in the manifest
    (`sky.panorama.rendered: false`).
  - **Linear fog:** `gsDPSetFogColor(160,160,160)` + `gsSPFogPosition(980,1000)` with
    camera frustum near/far `100/30000` (`GEO_CAMERA_FRUSTUM_WITH_FUNC`). N64 depth fog
    uses `alpha = clamp(z_ndc * fm + fo, 0, 255)` with `fm = 128000/(far-near) = 6400`,
    `fo = (500-near)*256/(far-near) = -6144`; alpha 0 at `z_ndc = 0.96`, alpha 256 at
    `z_ndc = 1.0`. Solving `z_ndc = (f+n)/(f-n) - 2fn/((f-n)*d)` gives SM64 distances
    4,297.994..30,000 units -> Bssembler world 8.39453125..58.59375 -> Q8.8 raw
    **2,149..15,000**. Emit `fog(160, 160, 160, 2149, 15000)` each frame after
    `scene(...)`; this is a linear view-depth approximation of the N64 screen-depth curve.
    Manifest stores both `fog.sm64` and `fog.bssembler` forms and the instruction text.
  - The old `area1_fog.png` export and the retired DAE assets are not used.
- **Texture sources:** extracted from the supplied US ROM
  `J:/thesloppening/sm64-master/Super Mario 64 (USA).z64` using decomp `assets.json`
  US offsets (MIO0 decompression + RGBA16/IA16 decode in Node). Map textures:
  5 `levels/bob/0..4.rgba16.png` (32x32) + 12 map-referenced RGBA16
  `textures/generic/bob_textures.*` (11×32x32 + 1×32x64 `06000`), plus the excluded
  IA16 `0B000` soft shadow; actor textures from `actors/*`. Generated assets are local
  extraction output, not checked-in source.
- **Importer / renderer outputs:** `node tools/import-bobomb-map.mjs` writes (default
  `bobomb-assets/`, git-ignored):
  - `bobomb_map.bsrom`: bank 0 = 17 texture blocks (31,624 B); bank 1 = geometry
    payload (29,040 B), loaded to RAM base 2048 with `romb(1)`/`ipt16`.
  - `bobomb_map.bs`: loader + all 20 `TEXMESHDEF` slots + static **overview** render loop
    (`rgb(119, 158, 253)` -> `scene(0, 3072, 6144, 128, 238, 65)` ->
    `fog(160, 160, 160, 2149, 15000)` -> map slots 0-16 -> `mshow`).
  - `bobomb_map_spawn.bs`: same renderer with the fixed **spawn** camera
    `scene(62464, 896, 3328, 96, 0, 65)` (signed raw `(-3072, 896, 3328)` = world
    `(-12, 3.5, 13)`, yaw 96, pitch 0, fov 65); differs from overview only in view label
    + scene line.
  - `bobomb_map.manifest.json` (schema version 2): slot audit, per-model bounds, world
    metadata (spawn/red coins/hidden star/object counts), addresses, sizes, budget and
    hashes, plus `sky` (skybox hashes/sample/fallback reason), `fog` (SM64 + Bssembler
    conversions + instruction), `cameras` (`overview`/`spawn`), `programs`
    (`overview`/`spawn` hashes/byte counts), `program` alias, `files.spawnBs`.
  - Slots: 0–14 map opaque, 15–16 map alpha (two-sided `DECALRGBA`, color key 255),
    17 `chain_chomp_gate`, 18 `grate_door`, 19 `seesaw_platform` (20/32 total; 12 free).
    The static demo scripts draw map slots 0–16 only; prop slots are defined in ROM/RAM
    but not placed until Stage 5.
  - `bobomb-assets/reference/` (git-ignored): deterministic 256x256 logical reference
    screenshots `overview.png`, `spawn.png` and `verification.json` from
    `node tools/verify-bobomb-render.mjs` (live pixel-region sanity test; 46 checks,
    written only when all checks pass).

## 2. Texture block format (BSROM bank, shared by TEXPOLY / TEXMESHDEF)

8-byte header at `texAddr` relative to the bank start, followed by palette and pixels
at offsets stored in the header:

| Byte | Meaning |
| --- | --- |
| 0 | `mode` in bits 0-1: `0` = 1bpp (2 colors), `1` = 2bpp (4 colors), `2` = 4bpp (16 colors), `3` = 8bpp (256 colors). Bit 7 = color-key enabled (`0x80`). Bits 2-6 must be 0. |
| 1 | `log2(width)`, 1..8 (2..256 px) |
| 2 | `log2(height)`, 1..8 (2..256 px) |
| 3 | Transparent palette index (0..255) when byte 0 bit 7 is set; write 0 otherwise (legacy blocks have 0 here and are opaque) |
| 4-5 | `paletteOffset` u16 LE, relative to block start (canonical 8) |
| 6-7 | `dataOffset` u16 LE, relative to block start (canonical `8 + colors * 3`) |

- Palettes: `colors` RGB triples (3 bytes each): 6, 12, 48, or 768 bytes.
- Pixels: row-major, each row byte-aligned, MSB-first:
  - 1bpp: rowBytes = `ceil(width / 8)`, bit 7 = leftmost texel
  - 2bpp: rowBytes = `ceil(width / 4)`, 4 texels/byte, pixel 0 in bits 7-6
  - 4bpp: rowBytes = `ceil(width / 2)`, 2 texels/byte, high nibble = left texel
  - 8bpp: rowBytes = `width`, 1 byte per texel (palette index)
- **Color key:** texels whose palette index equals the key are transparent and are
  discarded without writing color or depth (binary alpha only; no blending). Applies to
  textured mesh rasterization (`TEXMESHDEF` + `MESH`/`BILLB`) and `TEXPOLY`/preview.
  `alphaKey = -1` when bit 7 is clear.
- Block size = `8 + paletteBytes + rowBytes * height`.
  - 32x32: 1bpp 136 B, 2bpp 264 B, 4bpp 520 B, 8bpp 1800 B
  - 32x64: 1bpp 264 B, 2bpp 520 B, 4bpp 1032 B, 8bpp 2824 B
- 17 textured map materials in 8bpp fit in one 64 KB bank; measured exact total **31,624
  B** (5 bob 32x32 + 11 generic 32x32 + 1 generic 32x64 `06000`, excluding IA16 `0B000`
  soft shadow). Slot audit: 17 map slots + 3 prop slots = 20/32.
- Packed from ROM-extracted textures via `assets.json` (`levels/bob/0..4` + used
  `textures/generic/bob_textures.*`). For alpha materials, reserve palette index 255 as
  the transparent key and quantize opaque colors into the remaining 255 entries; set
  byte 0 bit 7 and byte 3 = 255. Only `levels/bob/0` and `generic_09008800` need the key.
  `levels/bob/2`, `levels/bob/3` and `generic_09009800` exceed 256/255 opaque colors and
  use deterministic median-cut; the other blocks are exact palettes. The IA16
  soft-shadow gradient is excluded from the MVP map.

## 3. Mesh / rendering limits (Stage 1)

- 32 mesh slots (`0..31`), slot operand remains a byte.
- Textured mesh table layouts unchanged: vertices 6 bytes (Q8.8 x3), triangles 9 bytes
  (`u16` indices x3 + RGB), UVs 12 bytes/triangle (Q12.4, 16 = 1 texel).
- Untextured `G_CC_SHADE` geometry uses `MESHDEF` (same vertex/triangle tables; triangle
  RGB used). The current map has no untextured draw calls; all 20 imported slots are
  textured `TEXMESHDEF` (triangle RGB ignored; engine flat lighting).
- `TEXPOLY` 2D path also accepts 8bpp blocks and the color-key bit.

## 4. Object type IDs (draft, stable)

Shared by importer, spawn tables, runtime and debug metadata. String keys are canonical;
numeric IDs are for compact spawn tables (u8).

| ID | Key | Source | MVP |
| --- | --- | --- | --- |
| 0 | `NONE` | — | — |
| 1 | `SPAWN` | script.c MARIO_POS / warp node 0A | yes |
| 2 | `WARP_NODE` | script.c 7 warp nodes | later |
| 3 | `RED_COIN` | macro.inc.c (8 placements) | yes |
| 4 | `HIDDEN_RED_COIN_STAR` | script.c `bhvHiddenRedCoinStar` at (-6000,1000,2400) | yes |
| 5 | `YELLOW_COIN` | macro.inc.c (lines/rings/singles) | later |
| 6 | `BOBOMB` | macro.inc.c | later |
| 7 | `GOOMBA` | macro.inc.c (single/triplet spawners) | later |
| 8 | `SIGNPOST` | macro.inc.c | later |
| 9 | `TREE` | map geometry + special objects (17 bubble trees) | visual |
| 10 | `CANNON_CLOSED` | macro.inc.c / script.c | later |
| 11 | `CANNON_OPEN` | script.c | later |
| 12 | `BREAKABLE_BOX` | macro.inc.c | later |
| 13 | `ONE_UP` / `HEART` | macro.inc.c | later |
| 14 | `METAL_BALL` | script.c / `trajectory.inc.c` / `actors/bowling_ball` | later |
| 15 | `CHAIN_CHOMP_GATE` | script.c / `levels/bob/chain_chomp_gate/model.inc.c` | later |
| 16 | `SEESAW` | script.c / `levels/bob/seesaw_platform/model.inc.c` | later |
| 17 | `GRATE` | script.c / `levels/bob/grate_door/model.inc.c` | later |
| 18 | `CHECKERBOARD_ELEVATOR` | script.c | later |
| 19 | `PURPLE_SWITCH` | script.c | later |
| 20 | `BOBOMB_BUDDY` | script.c | later |
| 21 | `STAR` | script.c (other acts) | deferred |
| 22 | `KING_BOBOMB` | script.c | deferred |
| 23 | `KOOPA` | script.c | deferred |
| 24 | `BUBBLE_TREE` | special collision objects | visual |
| 25 | `WATER_BOMB_SPAWNER` | macro.inc.c | later |
| 26 | `HIDDEN_1UP` | macro.inc.c | later |
| 27 | `WING_CAP_BOX` | macro.inc.c | later |

Notes:
- Placements come from `levels/bob/areas/1/macro.inc.c` (88 macro objects) and
  `levels/bob/script.c` (30 scripted objects + 7 warp nodes).
- Static prop geometry comes from the decomp models (`levels/bob/chain_chomp_gate/`,
  `levels/bob/grate_door/`, `levels/bob/seesaw_platform/`); there are no DAE `obj_*`
  markers.
- Macro yaw is in degrees; convert per section 1.

## 5. Planned binary layouts (Stage 4/5, details finalized there)

### Collision (BSROM or RAM)

- Source: `levels/bob/areas/1/collision.inc.c` (570 vertices, 1,060 triangles) plus
  seesaw/gate/chain-chomp collision files.
- Vertex record (6 bytes): `x, y, z` i16 LE Q8.8 (SM64 coord / 2).
- Triangle record (8 bytes): `v0, v1, v2` u16 LE + `surface` u8 + `flags` u8.
- Surface types keep the SM64 `SURFACE_*` names; map to gameplay flags:
  - floor/ceiling determined by normal at query time,
  - slippery/very slippery, hangable, wall, camera-ignore flags.
- Quantized collision (~3.4 KB verts + ~8.5 KB tris) fits comfortably; may stay in ROM
  with a coarse XZ grid index, or be copied to RAM if query speed requires it. Combined
  with the measured 29,040 B Stage 3 geometry payload, 887 B worst-case fixed-camera
  program and runtime/scratch, budget for **64 KB RAM** (`ramh16(2048)`) rather than
  32 KB (measured required 35,184 B with 4 KB reserve, 30,352 B headroom).

### Spawn table (BSROM or source data)

- Header: count, version, offsets.
- Record (planned 8 bytes): `type` u8, `yaw` u8, `flags/act` u8, `param` u8,
  `x, y, z` i16 LE Q8.8.
- Positions/yaw in Bssembler world space per section 1.

## 6. MVP scope (single star)

- **Objective:** Act 1, red coin star only.
- Collect all 8 red coins (`macro_red_coin` placements) -> `HIDDEN_RED_COIN_STAR`
  spawns the star at SM64 `(-6000, 1000, 2400)` = world `(-11.71875, 3.90625, 2.34375)`
  (raw `(-3000, 2000, 1200)`), collect it to clear.
- Deferred: King Bob-omb, Koopa, other stars/acts, most NPC dialogs, soft shadow.
