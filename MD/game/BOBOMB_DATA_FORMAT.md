# Bob-omb Battlefield — Data Format and ID Spec (Stage 0)

Status: Stage 0 conventions, verified by the Stage 2 importer (`tools/import-bobomb-map.mjs`), Stage 3 static renderer (`bobomb_map.bs` / `bobomb_map_spawn.bs`, `tools/verify-bobomb-render.mjs`), Stage 4 collision pipeline/runtime (`collision.js`, `bobomb_collision_probe.bs`, `tools/verify-bobomb-collision.mjs`) and Stage 5 world-data export (BSROM bank 3 `BSPN` spawn table, `bobomb_spawn_probe.bs`, `bobomb_spawn_view.bs` + `bobomb_spawn_markers.bs`, `tools/verify-bobomb-spawn.mjs`).

**v2 handedness correction (2027-01-01, user-approved versioned visual correction):** SM64 is right-handed while Bssembler's camera/projection is left-handed. The import pipeline now mirrors world X after Q8.8 quantization (`xRaw = -round(sm64.x / 2)`), negates yaw bytes, reverses mesh front winding / collision triangle winding, mirrors fixed cameras (`x -> -x`, `yawByte -> -yawByte`) and mirrors Stage 6 authored coordinates. The Bssembler engine projection is unchanged. Source-provenance fields (`positionSm64`, `sourceYawDegrees`, `sourceYawByte`, script angles) remain in decomp space; converted fields (`positionRawQ88`, `positionWorld`, `yawByte`, `yawDegrees`, collision/geometry payloads, probes, markers, play routes) are Bssembler-space. Manifest schema is now map **v5**, static course **v2**, play **v2** (`coordinateSystem.xMirrored: true`, `handednessCorrection`).
**UV decode fix (same date):** the emulator (`r3dTexMeshDefine` / `TEXPOLY`) and Mesh Builder preview now decode Q12.4 UV words as signed two's-complement values (`signed16(raw) / 16`), fixing smeared triangles whose SM64 UVs cross the sign boundary. Frozen UV bytes were already valid; no geometry payload change was needed for that fix.
**Stage 7 Tier 1 (2027-01-01):** play manifest **v3** adds a separate `bobomb_play.bsrom` (frozen map banks 0-3 byte-identical + prop texture bank 4 + `BPRP` prop package bank 5) and static prop views; frozen Stage 0-5 map files and formats are unchanged. See "Stage 7 Tier 1 prop bank and play additions" below.
**Stage 7 Mario player model (2027-01-01):** play manifest **v4** adds bank 6 (128x64 Mario texture atlas, 8,968 B) and bank 7 (7,122 B medium-poly Mario geometry payload) and replaces the red player billboard with the ROM-extracted medium-poly Mario model on slots 17 (flat `MESHDEF`) and 28 (atlas `TEXMESHDEF`). Frozen Stage 0-5 files and Tier 1 banks 4-5 remain byte-identical. See "Medium-poly Mario player model" below.
**Stage 7 Tier 2 entities (2027-01-01):** play manifest **v5** adds bank 8 (21,568 B entity texture blocks) and bank 9 (858 B entity geometry + 856 B expanded placement tables) and binds entity types dynamically onto runtime slot 29 (30/32 slots used, free 30-31). It adds the `I` key entity telemetry, `bobomb_entities_view.bs`, and deterministic/live entity verification. See "Stage 7 Tier 2 core-loop entities" below.
Related: [BOBOMB_BATTLEFIELD_PLAN.md](BOBOMB_BATTLEFIELD_PLAN.md)

---

## 1. Coordinate and angle conventions

- **World scale:** 1 Bssembler world unit = 512 SM64 units. All SM64 positions
  (`levels/bob/...` decomp source, collision, ROM-extracted data) convert identically:
  - source SM64 coordinate -> Bssembler world: X mirrored `worldX = -sm64X / 512`, `worldY = sm64Y / 512`, `worldZ = sm64Z / 512`
  - `Q8.8 raw = round(sm64 / 2)` per axis; X is negated **after** rounding (`rawX = -q`, with `-0` normalized to `0`) to avoid half-unit asymmetry at odd coordinates.
- **Handedness (v2):** SM64 is right-handed, Bssembler's camera/projection is left-handed. The import correction mirrors X once at the final integer/byte boundary for geometry vertices, collision vertices (placed collision transforms stay source-space then quantize + mirror X), placements, trajectories, spawn records, probes, markers and fixed cameras. Mesh front winding and collision `v1/v2` order are inverted under the mirror; two-sided materials still emit both windings. Y is up.
- **Angles:** SM64 level script and macro yaw values are in degrees.
  - Source byte angle = `Math.round(deg * 256 / 360) & 255`
  - Mirrored Bssembler yaw byte = `(-sourceByte) & 255`
  - `yawDegrees` metadata is `yawByte * 360 / 256`; source degrees/bytes are retained separately where recorded.
  - Bssembler yaw 0 looks along +Z, increasing yaw turns toward +X; because world X is mirrored, authored yaws are negated.
- **Decomp mesh conversion (v2 handedness-corrected; originally frozen from prototype):**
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
  - Scale positions into raw Q8.8 with v2 X mirroring: `rawX = -round(srcX / 2)` (with `-0` normalized to `0`), `rawY = round(srcY / 2)`, `rawZ = round(srcZ / 2)` (same `sm64 / 512` world scale on Y/Z).
  - UVs: SM64 `tc` is s10.5 (1 texel = 32), Bssembler UV is Q12.4 (1 texel = 16), so
    `raw = round(tc / 2)` stored as a two's-complement `u16` word. Both SM64 and Bssembler textures are top-down:
    **no V flip**. For textures drawn with `G_TX_CLAMP` (map slots: `generic_09009800`
    and `bob/4` clamp S), clamp the corner raw coord to `[0, (width-1)*16]` /
    `[0, (height-1)*16]`; otherwise wrap. UVs are decoded signed (`signed16(raw) / 16`); negative values wrap through the texture mask.
  - Triangle winding: under v2 X mirroring, SM64 triangle `(a,b,c)` maps to Bssembler front `(a,b,c)` for `G_CULL_BACK` faces (the unmirrored conversion was `(a,c,b)`); for two-sided materials (culling off) emit both windings so both faces render. Collision triangles swap `v1/v2` to preserve normals/facing.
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
    payload (29,040 B), loaded to RAM base 2048 with `romb(1)`/`ipt16`; bank 2 = Stage 4
    collision package (12,796 B including the `BEND` trailer), loaded at aligned base
    31,232 with `romb(2)`/`ipt16`; bank 3 = Stage 5 spawn package (1,372 B including the
    `BEND` trailer), loaded at aligned base 44,032 with `romb(3)`/`ipt16`. The same
    bank images are complete package images. Total BSROM 101,221 B, 4 banks.
  - `bobomb_map.bs`: loader + all 20 `TEXMESHDEF` slots + static **overview** render loop
    (`rgb(119, 158, 253)` -> `scene(0, 3072, 6144, 128, 238, 65)` ->
    `fog(160, 160, 160, 2149, 15000)` -> map slots 0-16 -> `mshow`).
  - `bobomb_map_spawn.bs`: same renderer with the fixed **spawn** camera
    `scene(35840, 896, 3328, 160, 0, 65)` (signed raw `(3072, 896, 3328)` = world
    `(12, 3.5, 13)`, yaw 160, pitch 0, fov 65; source SM64 view `(-12,3.5,13)`, yaw 96
    mirrored for the left-handed projection); differs from overview only in view label
    + scene line.
  - `bobomb_collision_probe.bs`: Stage 4 probe loader. Loads geometry (bank 1 at 2048)
    and collision (bank 2 at 31,232), defines all 7 collision sets with `COLDEF`, emits
    the 42 probe values below via `OUT16`, then idles in a 30 fps `SYN`/`JMP` loop.
  - `bobomb_spawn_view.bs`: map render with the Stage 5 **markers** camera (same
    overview position/yaw/pitch, fov 85 so spawn + red coins + star all project
    on-screen); used as the baseline for the marker overlay.
  - `bobomb_spawn_markers.bs`: overlay-only marker script (does not clear or redraw the
    2D canvas). Run after `bobomb_spawn_view.bs`: draws 5-pixel cross markers — spawn
    green `(0,255,0)`, 8 red coins red `(255,0,0)`, hidden red-coin star yellow
    `(255,255,0)` — at the manifest's projected coordinates.
  - `bobomb_spawn_probe.bs`: Stage 5 probe loader. Loads bank 3 at 44,032 and logs 108
    byte values via `ret16`/`out`: the 8 header bytes plus the 10-byte records for spawn
    (index 0), the 8 red coins (indices 30..37), and the hidden red-coin star (index
    111). Compiles to 1,015 B.
  - `bobomb_map.manifest.json` (schema version 5, `coordinateSystem.xMirrored: true` + `handednessCorrection`): slot audit, per-model bounds, legacy
    `models[0].world` metadata, addresses, sizes, budget and hashes, `sky`, `fog`,
    `cameras` (`overview`/`spawn`/`markers`), `programs`
    (`overview`/`spawn`/`probe`/`spawnProbe`/`spawnView`/`spawnMarkers`), `program`
    alias, `files`, `collision` (package/datasets/probe), plus Stage 5 `placements` (all
    136 placement records with source lines, type/position/yaw/act/param, resolved
    model/behavior/bhvParam) and `spawnTable` (package, record format, object types,
    counts, warps, trajectories, cross-checks, probe, markers, RAM bases), and top-level
    `world` summary (spawn/red-coin/star record indices and counts).
  - Slots: 0–14 map opaque, 15–16 map alpha (two-sided `DECALRGBA`, color key 255),
    17 `chain_chomp_gate`, 18 `grate_door`, 19 `seesaw_platform` (20/32 total; 12 free).
    The static demo scripts draw map slots 0–16 only; prop slots are defined in ROM/RAM
    and their placements are exported in the Stage 5 spawn table.
  - `bobomb-assets/reference/` (git-ignored): deterministic 256x256 logical reference
    screenshots `overview.png`, `spawn.png`, `verification.json` from
    `node tools/verify-bobomb-render.mjs` (live pixel-region sanity test; 46 checks,
    written only when all checks pass) and `collision-verification.json` from
    `node tools/verify-bobomb-collision.mjs` (live collision probe + no-`COLDEF`
    control, 39 checks, written only when all checks pass), and `spawn-markers.png` +
    `spawn-verification.json` from `node tools/verify-bobomb-spawn.mjs` (live spawn
    probe/control + marker overlay pixel verification, 181 checks, written only when all
    checks pass).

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

## 4. Object type IDs (frozen; IDs 0-27 from the Stage 0 draft + 28-32 appended in Stage 5)

Shared by importer, spawn tables, runtime and debug metadata. String keys are canonical;
numeric IDs are for compact spawn tables (u8). Existing IDs 0-27 are unchanged; Stage 5
appended 28-32 for source placements the draft table omitted.

| ID | Key | Source | MVP |
| --- | --- | --- | --- |
| 0 | `NONE` | — | — |
| 1 | `SPAWN` | script.c MARIO_POS / warp node 0A | yes |
| 2 | `WARP_NODE` | script.c warp objects (1 spin + 4 fading; manifest also lists all 7 `WARP_NODE` commands) | later |
| 3 | `RED_COIN` | macro.inc.c (8 placements) | yes |
| 4 | `HIDDEN_RED_COIN_STAR` | script.c `bhvHiddenRedCoinStar` at (-6000,1000,2400) | yes |
| 5 | `YELLOW_COIN` | macro.inc.c (lines/rings/singles) | later |
| 6 | `BOBOMB` | macro.inc.c | later |
| 7 | `GOOMBA` | macro.inc.c (single/triplet spawners) | later |
| 8 | `SIGNPOST` | macro.inc.c | later |
| 9 | `TREE` | map geometry + special objects (17 bubble trees) | visual |
| 10 | `CANNON_CLOSED` | macro.inc.c / script.c | later |
| 11 | `CANNON_OPEN` | script.c / macro.inc.c water-bomb cannon | later |
| 12 | `BREAKABLE_BOX` | macro.inc.c | later |
| 13 | `ONE_UP_HEART` | macro.inc.c (1-up / recovery heart) | later |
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
| 27 | `WING_CAP_BOX` | macro.inc.c `macro_box_wing_cap` (exclamation box param 0) | later |
| 28 | `WOODEN_POST` | macro.inc.c `macro_wooden_post_1` (appended) | later |
| 29 | `HIDDEN_STAR_TRIGGER` | macro.inc.c `macro_hidden_star_trigger` (appended) | later |
| 30 | `CHAIN_CHOMP` | macro.inc.c `macro_chain_chomp` (appended) | later |
| 31 | `EXCLAMATION_BOX` | macro.inc.c non-wing-cap boxes, e.g. `macro_box_star_act_3` (appended) | later |
| 32 | `KOOPA_RACE_ENDPOINT` | script.c `bhvKoopaRaceEndpoint` (appended) | later |

Notes:
- Placements come from `levels/bob/areas/1/macro.inc.c` (88 macro objects),
  `levels/bob/script.c` (30 scripted objects + 7 warp nodes + `MARIO_POS`),
  `levels/bob/areas/1/trajectory.inc.c` (3 trajectories, 81 points) and the 17
  `SPECIAL_OBJECT` bubble trees in `areas/1/collision.inc.c`.
- The table has **136 records**: 1 derived `SPAWN` record (from `MARIO_POS`, index 0),
  88 macro records (indices 1..88), 30 scripted records (indices 89..118) and 17
  special bubble-tree records (indices 119..135). Counts by type and category are in
  `spawnTable.counts`.
- Static prop geometry comes from the decomp models (`levels/bob/chain_chomp_gate/`,
  `levels/bob/grate_door/`, `levels/bob/seesaw_platform/`); there are no DAE `obj_*`
  markers.
- Macro and script yaws in decomp source are degrees; convert per section 1. The
  derived `SPAWN` record uses `MARIO_POS` `(-6558, 0, 6464)`, yaw 135, param
  `WARP_NODE_0A` (10); the scripted `bhvSpinAirborneWarp` object at the same X/Z but
  y=1000 is a separate `WARP_NODE` record (index preserved in `placements`).

## 5. Binary layouts (Stages 4-5 finalized)

### Collision package (Stage 4, BSROM bank 2 + RAM)

- Sources: `levels/bob/areas/1/collision.inc.c` (570 vertices, 1,060 triangles in 11
  `COL_TRI_INIT` surface groups, 17 `special_bubble_tree` placements) plus
  `levels/bob/seesaw_platform/collision.inc.c` (`bob_seg7_collision_bridge`: 8 vertices,
  12 triangles), `levels/bob/grate_door/collision.inc.c` (`bob_seg7_collision_gate`: 15
  vertices, 14 triangles, `SURFACE_NO_CAM_COLLISION`) and
  `levels/bob/chain_chomp_gate/collision.inc.c` (`bob_seg7_collision_chain_chomp_gate`:
  4 vertices, 2 triangles). Total 597 source vertices / 1,088 source triangles; with the
  3 placed copies the package holds 624 vertices / 1,116 triangles.
- Package layout (little-endian, BSROM bank 2 offset 0, **12,796 B** including trailer):
  - Header: bytes 0–3 ASCII `BCOL`, byte 4 version `1`, byte 5 dataset count `7`,
    bytes 6–7 reserved `0`.
  - Directory from byte 8, 16 bytes per dataset: `+0` u16 id, `+2` u16 vertexOffset
    (relative to package start), `+4` u16 vertexCount, `+6` u16 triangleOffset,
    `+8` u16 triangleCount, `+10` u16 flags (bit 0 = placed in world space, bit 1 =
    raw/local dataset), `+12` u32 reserved `0`.
  - Data blocks in dataset id order: vertex table then triangle table.
  - Vertex record (6 B): `x, y, z` i16 LE Q8.8 raw, `raw = round(sm64 / 2)`.
  - Triangle record (8 B): `v0, v1, v2` u16 LE vertex indices + `surface` u8 (SM64
    `SURFACE_*` code) + `flags` u8 (gameplay flags above).
  - Trailer: 4 B ASCII `BEND` so BSROM's trailing-zero trim never shortens the bank.
- Datasets (ids fixed):
  | id | name | kind | source / placement |
  | --- | --- | --- | --- |
  | 0 | `area1` | map | `areas/1/collision.inc.c` (static world) |
  | 1 | `seesaw_local` | local | `bob_seg7_collision_bridge` raw local vertices |
  | 2 | `grate_local` | local | `bob_seg7_collision_gate` raw local vertices |
  | 3 | `chain_chomp_gate_local` | local | `bob_seg7_collision_chain_chomp_gate` raw local vertices |
  | 4 | `seesaw_placed` | placed | id 1 at script.c `(-2303, 717, 1024)` yaw 45° |
  | 5 | `grate_placed` | placed | id 2 at script.c `(-2050, 0, -3069)` yaw 25° |
  | 6 | `chain_chomp_gate_placed` | placed | id 3 at script.c `(1456, 768, 446)` yaw 326° |
- Placement follows SM64's yaw-only object transform with truncation to SM64 integers:
  `x' = trunc(x*cos + z*sin + tx)`, `y' = trunc(y + ty)`,
  `z' = trunc(-x*sin + z*cos + tz)`, then quantize (`round(v / 2)`) to Q8.8. The
  placement values are parsed from the `OBJECT(...)` lines in `levels/bob/script.c`,
  not hardcoded.
- Gameplay flags byte (`Collision.gameplayFlagsForType`, mapped from the surface type):
  `0x01` SLIPPERY (`0x14`, `0x2A`, `0x35`, `0x79`), `0x02` VERY_SLIPPERY (`0x13`,
  `0x2E`, `0x36`, `0x73`–`0x75`, `0x78`), `0x04` NOT_SLIPPERY (`0x15`, `0x37`, `0x7A`),
  `0x08` HANGABLE (`0x05`), `0x10` NO_CAM_COLLISION (`0x76`–`0x78`, `0x7A`),
  `0x20` BOSS_FIGHT_CAMERA (`0x65`), `0x40` CAMERA_ROTATE_LEFT (`0x70`),
  `0x80` CLOSE_CAMERA (`0x0B`). The exact SM64 surface type byte is preserved, so camera
  and gameplay code can also test any type directly.
- Runtime query layer: shared UMD `collision.js` (`window.BssCollision` / Node
  `require`) ports SM64 `surface_collision.c` / `surface_load.c` static semantics:
  16×16 cell partition (SM64 cell size 1024, level boundary ±8192, 50-unit cell buffer),
  per-cell floor/ceiling lists sorted by vertex1 Y (descending/ascending, stable source
  order) and wall lists in source order; floor/ceiling 78-unit vertical buffer;
  player-mode queries ignore `SURFACE_CAMERA_BOUNDARY`; `SURFACE_INTANGIBLE` floors are
  re-scanned 200 units below; wall radius clamps to 200 SM64 units. Runtime `COLDEF`
  rebuilds the partition in JS when it decodes a slot; geometry and collision stay in
  RAM (32 slot array not affected).
- VM instructions (appended after `PTAB`, opcodes 108–111):
  - `COLDEF slot vertexAddress vertexCount triangleAddress triangleCount` (5 args):
    decode 6 B vertex / 8 B triangle tables from RAM into collision slot 0–7 (copy at
    call time, like `MESHDEF`); invalid slot ignored, out-of-bounds definition clears
    the slot; Reset/Execute clears all 8 slots.
  - `COLFLOOR slot x y z outHeight outTypeFlags outNx outNy outNz` (9 args) and
    `COLCEIL` (same layout): inputs Q8.8 raw; outputs signed Q8.8 height/normal raw
    (flat floor ny=256), `outTypeFlags = type | (flags << 8)`. No-hit sentinels:
    floor height `-5500` (unsigned 60036), ceiling height `10000`, typeFlags `0xFFFF`,
    normals `0`.
  - `COLWALL slot x y z offsetY radius outX outZ outHit outTypeFlags` (10 args):
    pushes Q8.8 x/z by all overlapping walls (radius clamped to 100 raw = 200 SM64),
    writes pushed x/z, wall count and first wall typeFlags; no hit leaves x/z unchanged,
    hit `0`, typeFlags `0xFFFF`.
  - Bscript forced-u16 literal positions: `COLDEF` args 2–5, `COLFLOOR`/`COLCEIL` args
    2–4, `COLWALL` args 2–6; output operands must be `u16` variables.
- Probe (`bobomb_collision_probe.bs`, generated): loads geometry (bank 1 → 2048) and
  collision (bank 2 → 31,232) into 64 KB RAM (`ramh16(2048)`), defines all 7 sets,
  then logs 42 u16 values with `OUT16`. Fixed cases (raw Q8.8 inputs, dataset id):
  | name | kind | dataset | inputs (x,y,z[,offsetY,radius]) | expected (masked u16) |
  | --- | --- | --- | --- | --- |
  | spawn | floor | 0 | `3279, 0, 3232` | height `0`, typeFlags `0x0029`, normal `(0,256,0)` |
  | mountain | floor | 0 | `-818, 2150, -2783` | height `2147`, typeFlags `0x2065`, normal `(0,256,0)` |
  | fortress | floor | 0 | `1200, 750, -2500` | height `510`, typeFlags `0x0000`, normal `(50,250,25)` |
  | seesaw | floor | 4 | `1151, 500, 512` | height `384`, typeFlags `0x0000`, normal `(0,256,0)` |
  | bridge | floor | 4 | `904, 500, 759` | height `384`, typeFlags `0x0000`, normal `(0,256,0)` |
  | ceiling | ceil | 0 | `1377, 0, -2041` | height `320`, typeFlags `0x800B` (CLOSE_CAMERA `0x0B` + flag `0x80`), normal `(0,-256,0)` |
  | wall_fortress | wall | 0 | `1125, 550, -2425, 15, 40` | x `1139`, z `-2452`, hits `1`, typeFlags `0x0028` (WALL_MISC) |
  | wall_seesaw | wall | 4 | `1063, 365, 424, 15, 40` | x `1059`, z `420`, hits `1`, typeFlags `0` |
  | wall_miss | wall | 0 | `3279, 0, 3232, 15, 40` | x `3279`, z `3232`, hits `0`, typeFlags `0xFFFF` |
  Heights are Q8.8 raw (world = raw / 256; SM64-equivalent = raw × 2); the probe values
  match the quantized collision semantics exactly and differ from the original unquantized
  SM64 decomp floor by at most 1 SM64 unit at the five floor points.
- RAM/RAM budget (Stages 4-5): geometry payload 29,040 B at 2,048 (ends 31,088);
  collision package 12,796 B at `collisionBase = align256(31088) = 31,232` (ends
  44,028); spawn package 1,372 B at `spawnBase = align256(44028) = 44,032` (ends
  45,404). Program sizes (v2 correction): overview 886 B, map spawn view 884 B, collision probe 456 B,
  spawn probe 1,015 B, marker view 886 B, marker overlay 447 B (largest 1,015 B, all
  below the 2,048 B payload base with 256 B gap); required RAM = 45,404 + 4,096 reserve
  = **49,500 / 65,536 B**, headroom **16,036 B**. No slot changes (20/32 mesh slots
  remain). BSROM uses 4 banks: bank 0 textures 31,624 B, bank 1 geometry 29,040 B,
  bank 2 collision 12,796 B, bank 3 spawn 1,372 B (101,221 B total, SHA-256
  `d25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef` under v2 correction). Live
  verification `tools/verify-bobomb-collision.mjs` passes 39 checks; Stage 5 live
  verification is `tools/verify-bobomb-spawn.mjs`.

### Spawn table (BSROM bank 3 + RAM, Stage 5 finalized)

- Package `BSPN` v1, **1,372 B total**, SHA-256
  `0fa1c4a716fdd9af688580794988dc3b25ed65ab276f1aba6732597c7a4af80a` (v2 correction; source baseline was `9be45762...`), stored as BSROM bank
  3 offset 0 and loaded to RAM `spawnBase = 44,032` with `romb(3)`/`ipt16`.
- Header **8 B** (little-endian): bytes 0-3 ASCII `BSPN`; byte 4 version `1`; byte 5
  reserved `0`; bytes 6-7 u16 record count (`136`).
- Records **10 B each**, 136 records in source-category order: index 0 derived `SPAWN`
  (`MARIO_POS`), indices 1-88 macro objects in `macro.inc.c` order, indices 89-118
  scripted `OBJECT`/`OBJECT_WITH_ACTS` in `script.c` order, indices 119-135 special
  bubble trees in `collision.inc.c` order.
  - `+0` u8 `type` (object type ID from section 4)
  - `+1` u8 `yaw` (Bssembler byte yaw = `(-round(deg*256/360)) & 255` after v2 mirroring)
  - `+2` u8 `act` (resolved act bitmask: `0x1F` for `OBJECT`/macro records, `0x3F` for
    `ALL_ACTS` and derived spawn/special records; manifest lists effective acts 1-6)
  - `+3` u8 `param` (SM64 `oBhvParams2ndByte`: for scripted objects bits 16-23 of the
    resolved `bhvParam`; for macro objects the effective low byte after SM64's preset
    parameter substitution; derived spawn uses `WARP_NODE_0A` = 10)
  - `+4` i16 LE x, `+6` i16 LE y, `+8` i16 LE z (Q8.8 raw; X mirrored after rounding under v2 correction, Y/Z `round(sm64 / 2)`).
- Trailer **4 B** ASCII `BEND` so BSROM trailing-zero trimming never shortens bank 3.
- **Correction from the Stage 0 sketch:** the plan pencilled in 8-byte records, but four
  metadata bytes plus three i16 coordinates require **10 bytes**; Stage 5 freezes the
  10-byte layout and records `recordFormats.correction` in the manifest.
- Manifest `placements` contains all 136 full records (category, type id/key, yaw byte
  and source degrees, act mask/effective acts, param, SM64/raw/world positions, source
  file/line/text, and resolved macro/script model, behavior and `bhvParam`), plus
  `spawnTable` package metadata, 7 warps, 3 trajectories (81 points), object-type table
  (33 IDs, 0-32), cross-checks and probe/marker expectations. Top-level `world`
  summarizes spawn, hidden star, red-coin indices and counts.
- Probe `bobomb_spawn_probe.bs` loads bank 3 at 44,032 and logs 108 bytes = 8 header
  bytes + 10 selected records (spawn index 0, red coins indices 30-37, hidden star
  index 111). Live verifier checks the 108-value match and a control with the loader
  line stripped (all 108 values zero) to prove records come from bank 3 RAM.
- Marker overlay: `bobomb_spawn_view.bs` renders the map with camera `markers`
  (overview position `(0,12,24)`, yaw 128, pitch 238, fov 85); `bobomb_spawn_markers.bs`
  overlays 5-pixel crosses after `mshow` without clearing the 2D canvas: spawn green,
  red coins red, hidden red-coin star yellow. Live verification compares the final
  image against the baseline pixel-for-pixel: every expected overlay pixel has its
  marker color and every other pixel is unchanged.

### Stage 7 Tier 1 prop bank and play additions (BSROM banks 4-5)

- **Frozen boundary:** `bobomb_map.bsrom` (4 banks, 101,221 B), `bobomb_map.manifest.json`
  (v5) and the Stage 3-5 scripts are never rewritten by the play builder. The
  play artifact `bobomb_play.bsrom` (`BSROM 1`, 6 banks, 115,027 B) copies banks
  0-3 byte-identically (padded to their declared 31,624 / 29,040 / 12,796 /
  1,372 B lengths) and appends banks 4-5. `bobomb_play.manifest.json` v3
  records the bank bytes/hashes and prop tables.
- **Bank 4 — prop textures (9,248 B), 8bpp TEXPOLY blocks from `assets.json` + ROM:**
  - offset 0, 2,824 B: `actors/tree/tree_left_side.rgba16.png` (32x64, color key 255);
  - offset 2,824, 2,824 B: `actors/tree/tree_right_side.rgba16.png` (32x64, color key 255);
  - offset 5,648, 1,800 B: `actors/wooden_signpost/wooden_signpost_back.rgba16.png` (32x32, opaque);
  - offset 7,448, 1,800 B: `actors/wooden_signpost/wooden_signpost_front.rgba16.png` (32x32, opaque).
- **Bank 5 — `BPRP` prop package (904 B), loaded at `propBase = 49,152`:** header
  bytes 0-3 `BPRP`, bytes 4-5 u16 LE version 1, bytes 6-7 reserved 0; geometry
  payload at offset 8 (636 B) using normal vertex (6 B)/triangle (9 B)/signed
  Q12.4 UV (12 B) tables; then 2-byte-aligned tables:
  - `bubbleTrees` offset 644, 17 x 6 B = 102 B (`x,y,z` i16 LE raw Q8.8) -> end 746;
  - `signposts` offset 746, 13 x 8 B = 104 B (`x,y,z` i16 LE, `yawByte` u8, pad u8) -> end 850;
  - `warps` offset 850, 5 x 6 B = 30 B (raw coords) -> end 880;
  - `chainChompGate` offset 880, 1 x 8 B = 8 B -> end 888;
  - `grateHalves` offset 888, 2 x 8 B = 16 B -> end 904.
  All placements are read from the frozen mirrored `bobomb_map.manifest.json`
  placements (`BUBBLE_TREE` records 119-135, `SIGNPOST` 13 records,
  `WARP_NODE` records 114-118, `CHAIN_CHOMP_GATE` index 89, `GRATE` index 91).
  The grate halves are derived from the parent placement like decomp
  `bhvOpenableGrill` (`halfWidth = 320`: local +320/yaw+180 and local -320/yaw,
  converted with v2 mirroring to `(880,0,-1602,yaw 110)` and
  `(1170,0,-1467,yaw 238)`).
- **Geometry slots in bank 5 (`propPackage.slots`):** treeLeft/treeRight each
  3 verts / 1 tri (winding reversed once for the engine's `BILLB` front face),
  signBack 15 verts / 19 tris, signFront 4 verts / 2 tris; sign geometry is
  intentionally unscaled and drawn with 16-bit scale 64 (decomp `GEO_SCALE`
  16384 = 0.25). Tree billboards saturate `billb(slot, x, y, z, 256)`; signs
  use `mesh(slot, x, y, z, yawByte, 0, 0, 64)`.
- **Play runtime slots (28/32 used, free 28-31):** map 0-16; player placeholder
  17; grate 18; seesaw 19; lift 20; cannon marker 21; gate 22; tree halves
  23/24; sign back/front 25/26; warp marker 27. Gate reuses frozen payload slot
  17 geometry/texture; grate reuses frozen slot 18; tree/sign slots resolve
  bank 5 geometry via `ramBase = propBase + 8` and bank 4 texture offsets.
  Collision remains datasets 0 (area1) and 4 (seesaw_placed) only — gate/grate
  are visual Tier 1 props; datasets 5/6 stay unloaded.
- **Warp markers:** SM64 warps have no model. Slot 27 is a generated cyan
  `(0,220,255)` 32x48 flat billboard mesh (`buildMarkerMesh`, 42 B) embedded
  after `EXT` with the other runtime meshes (mesh blob 324 B) and drawn at the
  5 warp placements. Teleport/fade behavior is deferred.
- **Static verification views:** `bobomb_props_view.bs` renders map + seesaw +
  gate/grate + signs + trees from camera `(0,3072,6144,yaw 128,pitch 238,fov 65)`
  with no embedded blob and no warp group, so prop-group sections can be
  stripped for live pixel-diff checks. `bobomb_props_warp_view.bs` is a
  blob-carrying close-up of warp marker 0A at camera `(3279,500,2832,0,0,65)`
  (384 cyan pixels baseline; removing the warp group/meshdef/BMP collapses to
  sky). The play build also adds `extraMeshes` support and `propDrawGroups`
  emission to the shared runtime; defaults without those options remain
  byte-identical.
- **Budget (play v3):** compiled program 5,125 B (< payloadBase 5,632 with
  256 B gap), payload 29,040 B, collision 12,796 B, spawn 1,372 B, prop
  package 904 B; required RAM 54,152/65,536 B (headroom 11,384 B).

### Medium-poly Mario player model (play manifest v4, BSROM banks 6-7)

- **Source and pose:** `tools/sm64/player-model.mjs` parses the real SM64
  GeoLayout tree and GBI display lists for `mario_geo_medium_poly_body`
  (the second LOD, including its high-poly `mario_geo_face_and_wings` branch,
  cap-on / eyes-front default and closed fists). It bakes the static
  `MARIO_ANIM_A_POSE` (`assets/anims/anim_0E.inc.c`) frame-0 pose: root
  translation `(0,189,0)` plus the 20 animated-part rotations, root
  `GEO_SCALE` 0.25, grounded at the soles, converted with the standard v2
  Q8.8 mirrored-X convention. No animation playback is ported.
- **Geometry:** 514 source triangles (646 source Vtx entries): 466 untextured
  triangles colored by the `Lights1` diffuse groups (blue 139, red 108, beige
  80, white 68, brown1 44, brown2 27) plus 48 textured face/emblem triangles
  (logo 5, eyes 11, sideburn 8, mustache 16, yellow button 8). Flat slot 17:
  270 vertices / 466 triangles (no UV table); atlas slot 28: 50 vertices / 48
  triangles / 288 UV words. Post-ground bounds raw Q8.8
  `min [-32,0,-17]`, `max [32,77,23]` (height 77 raw, depth 40 raw).
- **Bank 6 - texture atlas (8,968 B):** one 128x64 8bpp TEXPOLY block,
  header byte 0 `0x83` (8bpp + color key), color key 255, 32x32 tiles for
  `mario_texture_m_logo` `(0,0)`, `mario_texture_eyes_front` `(32,0)`,
  `mario_texture_hair_sideburn` `(64,0)`, `mario_texture_mustache` `(96,0)`
  and `mario_texture_yellow_button` `(0,32)`; 217 opaque colors, 5,872
  transparent atlas texels (2,800 source + 3,072 unused-tile padding). Tile
  UVs are clamped to the 32x32 source tile before adding the atlas origin.
  Atlas block sha256 `2ccd7bfbab226348021bd254b0291ea75324db55d0a702dde2306f75bb0a57c1`.
- **Bank 7 - geometry payload (7,122 B):** plain packed slot geometry loaded
  by `romb(7)` + `ipt16` at `playerGeomBase = 50,176` (no package header).
  Flat layout: vertices 0-1,620, triangles 1,620-5,814. Atlas layout:
  vertices 5,814-6,114, triangles 6,114-6,546, signed Q12.4 UVs 6,546-7,122.
  Geometry sha256 `5db4bef5fb7b04b894683e92c19b7cd76d7446564a13281596af50862e709a7b`.
- **Runtime wire-up:** the 42-byte slot-17 placeholder is dropped from the
  embedded mesh blob, which shrinks 324 -> 282 B (slots 20/21/27 only).
  Slot 17 is a bank-7 `meshdef` (flat body); slot 28 is a bank-6
  `texmeshdef` (atlas face/emblem). Both are drawn with `mesh(...)` using
  `faceYaw` (initialized to `spawnYaw`, set to `camYaw` while moving), flat
  first then atlas. `props_view` / `props_warp_view` remain unchanged.
- **Slots and budget (v4):** 29/32 slots used (free 29-31); bases payload
  5,632 / collision 34,816 / spawn 47,616 / prop 49,152 / player geometry
  50,176; compiled program 5,195 B; required RAM 61,394/65,536 B (headroom
  4,142 B, still >= the 4,096 B reserve). Play script `560e364d...` (28,574 B
  source), compiled `e7ef2c21...`, play BSROM `9bcbdfd9...` (136,835 B),
  play manifest `ed2dcc13...`; frozen map artifacts, reachability and Tier 1
  prop views keep their previous hashes.

### Stage 7 Tier 2 core-loop entities (play manifest v5, BSROM banks 8-9)

- **Scope delivered:** yellow coins (expanded coin formations), red coins with
  the 8-red-coin hidden star, bob-ombs, goombas (expanded triplet spawners),
  breakable boxes, 1-up, recovery heart, direct star, and the hidden red-coin
  star. Hidden star trigger puzzle and hidden 1-up triggers remain deferred;
  spin/walk animations, fuse/explosion particles, item drops from boxes, and
  full skeleton/animation playback are deferred to Tiers 3-4.
- **Sources:** `tools/sm64/entity-props.mjs` extracts real SM64 textures/models
  for the eight entity visuals (`actors/coin`, `bob-omb`, `goomba`,
  `breakable_box`, `mushroom_1up`, `heart`, `star`) and packs one 8bpp TEXPOLY
  block per entity key in bank 8 (21,568 B). `tools/sm64/entity-tables.mjs`
  expands frozen placement records into 107 fixed 8-byte records (856 B):
  x/y/z i16 raw Q8.8, param u8, flags u8. Bank 9 is the 858 B geometry payload
  followed directly by the 856 B table payload (1,714 B total, loaded at
  `entityDataBase = 58,880`). A 107-byte state array lives at
  `entityStateBase = 60,594` inside the runtime reserve.
- **Bank 8 blocks (offset, bytes):** yellowCoin 0/1,800; redCoin 1,800/1,800;
  bobomb 3,600/4,872; goomba 8,472/1,800; breakableBox 10,272/1,800; oneUp
  12,072/2,824; heart 14,896/1,800; star 16,696/4,872. Coins are pre-tinted
  `coin_front` IA16 (yellow / red); bob-omb is a 64x64 composite of real side
  textures + eyes; goomba uses the real face texture; box uses the real cork
  surface on a 24-vertex/12-triangle cube; star is a 64x64 offline render of
  the real star model + surface + eye textures; 1-up/heart use their real
  textures. `bytes`/hashes are recorded in the manifest `entityTextures`.
- **Geometry and tables:** bank 9 geometry starts at offset 0 (858 B):
  yellowCoin 0-66, redCoin 66-132, bobomb 132-198, goomba 198-264,
  breakableBox 264-660, oneUp 660-726, heart 726-792, star 792-858 (quads 4
  vertices / 2 triangles; box 24 vertices / 12 triangles; all with signed
  Q12.4 UVs). Tables start at offset 858 (856 B, 107 records total):
  yellowCoin 68 records (from 14 placements: 9 formations expanded to
  rings/lines + 5 singles), redCoin 8, bobomb 12, goomba 11 (from 5 placements:
  3 triplet spawners expand to 3 each + 2 singles), breakableBox 5 (flags bit 0
  = small box), oneUp 1, heart 1, star 1 (direct `bhvStar`). Record tables and
  SHA-256s are in manifest `entityTables`; expanded placements are recorded in
  manifest `entities.tables`.
- **Runtime slot 29:** one dynamic slot is rebound per entity type each frame
  with `TEXMESHDEF` (bank 8 texture + bank 9 geometry), avoiding 8 static
  slots. Slot summary is 30/32 used (0-28 fixed, 29 dynamic), free 30-31.
  Billboards use `BILLB`; the breakable box uses `MESH` (small boxes scale
  102/256). Entity loops read `rawX/Y/Z`, param/flags via the
  `read_entity_record` subroutine and test AABB overlap via
  `check_entity_overlap` using each entity's pick radius/height.
- **Interaction rules:** yellow coin overlap -> coin +1, state cleared; red
  coin -> red count +1, 8th sets red-star active; bob-omb/goomba falling
  stomp from above -> state cleared + coin +1, side overlap -> health -1 and
  30-frame invulnerability (floor 0); box falling stomp -> state cleared,
  small/param 1 -> +3 coins, param 2 -> +5; 1-up -> lives +1; heart -> health
  +4 capped at 8 (starting health 8 / lives 3); direct star -> +1 star; red
  coin star at raw `(3000, 500, 1200)` appears after 8 red coins and can be
  collected once. `R` respawn restores initial entity/counter/health/lives
  state. Boxes/enemies are not solid collision meshes in Tier 2.
- **Entity telemetry (`I` key = 73):** edge-triggered `OUT16` sequence of 8
  values: `coins, redCoins, health, lives, invuln, stars,
  redStarCollected, redStarActive`. Existing `P` telemetry remains exactly 8
  values; controls document 11 entries now.
- **View and budget (v5):** `bobomb_entities_view.bs` is a fixed sky-backdrop
  showcase of all 8 entity types in two rows (camera `(0,112,860,yaw 128,
  pitch 0,fov 65)`; 566 B compiled), with per-type slots 0-7 bound directly
  for isolated verification. Budget: compiled 6,732 B; bases payload 7,168 /
  collision 36,352 / spawn 49,152 / prop 50,688 / player geometry 51,712 /
  entity data 58,880 / entity state 60,594; required RAM 64,690/65,536 B
  (headroom 846 B, still includes the 4,096 B runtime reserve). BSROM is 10
  banks / 168,324 B. Hashes: play script `51c035db...` (39,328 B source),
  compiled `3d194e3d...`, play BSROM `30209d58...`, manifest `5cb99aa7...`,
  entities view `f4bfc603...`; frozen map bytes/reachability unchanged and
  Tier 1 prop warp view unchanged.

## 6. MVP scope (single star)

- **Objective:** Act 1, red coin star only.
- Collect all 8 red coins (`macro_red_coin` placements) -> `HIDDEN_RED_COIN_STAR`
  spawns at SM64 source `(-6000, 1000, 2400)`; in v2 Bssembler world this is
  `(11.71875, 1.953125, 4.6875)` (raw Q8.8 `(3000, 500, 1200)`), collect it to clear.
  (The earlier Stage 0 note mistakenly listed raw y=2000; the frozen `sm64 / 2` rule
  gives raw y=500.)
- Deferred: King Bob-omb, Koopa, other stars/acts, most NPC dialogs, soft shadow.
