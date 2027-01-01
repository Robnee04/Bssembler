# SM64 Course Toolkit & Gameplay Delivery Slices

Status: Slices 0, 1, and 2 complete. Stages 0-5 of the Bob-omb Battlefield plan
are complete and were regenerated under the user-approved **v2 handedness
correction** (2027-01-01); Stage 6 is complete under the revised gate
(deterministic regression + live component/subset checks + manual play; per-star
automated live reachability is a diagnostic, not a gate). **Stage 7 Tier 1**
world/visual props/entities is complete (trees, signposts, warp markers, gate
and two-half grate; 28/32 slots); Stage 7 Tiers 2-4 remain next, with Slice 3
audio reproducibility following when audio work settles.

Related:
- [Bob-omb Battlefield implementation plan](BOBOMB_BATTLEFIELD_PLAN.md)
- [Bob-omb data format specification](BOBOMB_DATA_FORMAT.md)

---

## Baseline / golden gate

Frozen at commit `d88e6b3` (`Reorganize project layout and include pending feature work`)
on `main` before Slice 1 edits:

- Full regression: `node tools/run-all-tests.js` passes **17 groups**
  (14 suites + 3 asset/link checks), **14,510 suite assertions**.
  - Templates & examples: 6 templates, 27 examples, 8 ROM images.
  - Service worker cache: `v20`, 27 assets.
  - Links & references: 263 links.
- Legacy Bob-omb Stage 3-5 outputs must remain byte-identical:
  - BSROM SHA-256 `748b8ed8a0032d7cee671bbb2c7a1ed2eebbbcdb0a0aab26db7a2a888be6b00e`
    (4 banks, 101,221 bytes).
  - Map manifest SHA-256 `5fc3033c387fc925af4fbaee9d7256bff96ce1f5ffee564923e65383ed65807c`.
  - Reference pixel hashes: overview
    `4ff3ac4c71f23babfb45139dcfc42f517db583c44347d68b1b4c7c5ef369a1a5`;
    spawn `08ac81f500bea1fd3ede6b4a72b50e4e8c51a9766d0fd0c4ae53e4e1b12bfa17`.
- Legacy suite counts at the baseline: Bob-omb map 3,515 checks, collision
  3,547 checks, spawn 3,967 checks.
- Live verifiers at the baseline: render 46, collision 39, spawn 181 checks pass.

**v2 correction note:** the `d88e6b3` hashes/counts above are the historical
pre-correction baseline. On 2027-01-01 the user explicitly approved a versioned
v2 visual correction (SM64 X-mirror handedness correction + signed-Q12.4 UV
decode fix); Bob-omb Stage 0-5 artifacts and the castle lobby static profile were
regenerated and references/tests rebaselined with matching hashes/evidence.
Legacy suite assertion counts remain unchanged; the original baseline is
preserved here for provenance (see
[v2 handedness correction and signed-UV fix](#v2-handedness-correction-and-signed-uv-fix-2027-01-01)
below).

Any slice must keep the current v2-corrected outputs, legacy suite assertion
counts unchanged, and `node tools/run-all-tests.js` green. New behavior gets new
tests/suites where practical; do not weaken or rewrite legacy assertions to make
new work pass.

---

## Agreed slice order and boundaries

The infrastructure slices come before expanding gameplay. Each slice is a
self-contained, verifiable step and should leave the repository runnable.

### Slice 0 - Shared live-browser harness (COMPLETE, `f05ec3b`)

- Shared headless/live Chrome + CDP harness in `tools/lib/live-harness.mjs`.
- Ported Bob-omb render, collision, and spawn verifiers onto the shared harness.
- Baseline live result: render 46, collision 39, spawn 181 checks pass.

### Slice 1 - Generic SM64 course toolkit + second course profile (COMPLETE)

Goal: stop growing Bob-omb-specific code in a one-off importer before adding
gameplay.

Scope:
1. Extract the reusable SM64 course toolkit into `tools/sm64/`:
   - asset layer: ROM verification, `assets.json` lookup, MIO0, RGBA16/IA16
     decode, texture extraction, skybox sampling;
   - decomp parsers: comments, brace declarations, integer/macro/enum
     evaluation, Vtx/Gfx parsing, geo display-list binding, model source
     loading, texture includes, collision parsing, placement parsing helpers;
   - encoders: 8bpp texture packing, slot geometry tables, geometry payload
     packing, BSROM text writer, collision/spawn package codecs;
   - manifest/budget helpers: hashing, alignment, RAM/ROM budgets, slot limits,
     manifest/report construction.
2. Reduce `tools/import-bobomb-map.mjs` to a thin Bob-omb profile/CLI. All
   existing exports used by tests must keep working, and legacy generated
   outputs must stay byte-identical.
3. Add a second static-render profile proof: **Inside the Castle area 1
   (lobby)** - geometry, textures, manifest, generated loader/render script,
   deterministic regression test, and live render check proof. No collision or
   spawn export for this profile.
   - Fallback if the area scope balloons: `levels/wf` static geometry instead,
     with the reason and measured scope recorded here.
4. Add deterministic toolkit/profile tests (new suite) and keep all existing
   suites/suite counts green.

Out of scope for Slice 1:
- Stage 7 entities/props, red-coin game loop, HUD.
- Full SM64 physics/AI or new playable courses.
- Broader audio fidelity work.
- Exporting collision/spawn data for the second course profile.

Exit / gate:
- `tools/sm64/` contains the generic toolkit; Bob-omb importer is a thin
  profile.
- Legacy BSROM, manifest, scripts, and Stage 3-5 live hashes are byte-identical
  to the `d88e6b3` baseline.
- Existing suite counts unchanged and green; new Slice 1 suite green.
- `node tools/run-all-tests.js` green.
- Second course static profile generates a deterministic manifest/BSROM/script
  and has a live browser render proof (pixel/reference check).
- Local server stays running at `http://127.0.0.1:8000/`.

#### Slice 1 measured result (complete)

Toolkit and profiles:
- Generic modules: `tools/sm64/constants.mjs`, `util.mjs`, `assets.mjs`,
  `decomp.mjs`, `geometry.mjs`, `encoders.mjs`, `manifest.mjs`, `convert.mjs`,
  `static-course.mjs`, with `tools/sm64/index.mjs` as the public toolkit surface.
  Generic asset, decomp parser, encoder, geometry, manifest/budget and static
  course pipeline helpers have profile hooks for texture banks, material policy,
  geo branches, US/JP texture includes, sky/fog and render-script metadata.
- Bob-omb profile moved to `tools/sm64/profiles/bobomb.mjs`; the legacy
  `tools/import-bobomb-map.mjs` is now a 173-line facade/CLI that re-exports all
  existing names and delegates to the profile. All legacy generated outputs
  remain byte-identical (see gate verification below).
- Second profile: **Inside the Castle area 1 lobby**, geo branch
  `castle_geo_000F30` (the `levels/wf` fallback was not needed). The profile
  reads `levels/castle_inside/areas/1/geo.inc.c`, model subdirs 2, 3, 4, 6, 7,
  and `levels/castle_inside/texture.inc.c` with US texture variants and
  `inside_0900xxxx` -> `textures/inside/inside_castle_textures.*` resolution.
  It emits only static-render outputs (no collision or spawn export); v2-corrected
  values below replace the pre-correction Slice 1 hashes:
  - `castle_lobby.bs` - script SHA-256
    `8f0226103d3b29ee14ce634c65ce01bedc0547b76f1d42bb547da2a044182552`,
    1,307 bytes, compiled 465 bytes (compiled SHA-256
    `b97c960cef3143ab5909b1ac0a1fa592133a3e810452b712f69b24ccb44b0ef6`).
  - `castle_lobby.bsrom` - 49,774 bytes, 2 banks, SHA-256
    `44b57a6305d2069d8e0d7305da6d09e18164c24ea8229db8b0d3ff526d0e61f8`.
    Bank 0 textures 19,272 bytes (`a64c0762...`), bank 1 payload 17,494 bytes
    (`31ef8ea1...`).
  - `castle_lobby.manifest.json` - SHA-256
    `8a3297619255521b08b3da11313d7f8fbd3b1e2e179b1555432e89fd40d8b439`
    (schema version 2, `coordinateSystem.xMirrored: true`).
  - Scope: 9/32 material slots, 637 output vertices, 619 source triangles ->
    651 output triangles (two-sided alpha adds 32), 9 RGBA16 textures (no IA16
    draws), 0 excluded materials. Required RAM 23,638/65,536 bytes (payload base
    2,048 + payload 17,494 + 4,096 reserve; headroom 41,898).
  - Camera: fixed lobby view at raw `(512, 1024, 2560)` (source x=-2 mirrored),
    yaw 128, pitch 238, fov 65; flat fixed background `rgb(18,16,26)`; no fog.
- Commands:
  - `node tools/import-bobomb-map.mjs --out <dir> --quiet`
  - `node tools/import-castle-lobby.mjs` (default output `castle-lobby-assets/`,
    git-ignored)
  - `node tools/verify-castle-lobby-render.mjs` (optional live browser check;
    writes `castle-lobby-assets/reference/castle_lobby.png` and
    `verification.json` on success)
- New deterministic suite: `tests/sm64-toolkit-test.mjs` (176 checks),
  registered in `tools/run-all-tests.js` as **SM64 course toolkit**. It covers
  synthetic parser edge cases, codecs/budgets/BSROM, Bob-omb facade exports and
  castle profile determinism/hashes/script compile.
- Live castle render proof (v2 rebaseline): **48 checks pass**, render hash
  `fe40ab3107742c375a17fee85672a0c011bdb8e0f77105d3f9cd89a1bbcb8fe9`
  (256x256 logical reference; confirms flat background corners, rendered
  lobby center, textured slot contributions, decal/alpha layers and runtime
  state at >= 24 fps). Slot 8 is 2 included triangles occluded in this camera;
  its manifest/script presence is checked.

Original Slice 1 gate verification (pre-v2 baseline, kept for provenance; current
v2 hashes/counts are in the Slice 2/v2 sections above):
- Legacy Bob-omb import to a temp directory matched all 9 baseline files
  byte-for-byte: BSROM `748b8ed8...`, manifest `5fc3033c...`, overview script
  `09254929...`, spawn script `172988ed...`, collision probe `7a72037b...`,
  spawn view `fd14b7a7...`, spawn probe `a41ab08e...`, markers
  `aa67dcf4...`, play WIP `63ea4103...`.
- Full regression: `node tools/run-all-tests.js` passes **18 groups**
  (15 suites + 3 asset/link checks), **14,686 suite assertions**. Legacy suite
  counts unchanged: Bob-omb map 3,515, collision 3,547, spawn 3,967. Service
  worker cache `v20`/27 assets; templates/examples 6/27/8.
- Legacy live verifiers unchanged: render **46** checks (overview hash
  `4ff3ac4c...`, spawn hash `08ac81f5...`), collision **39**, spawn **181**.
- Local server remains up at `http://127.0.0.1:8000/`.

### Slice 2 - Shared gameplay runtime + finish Stage 6 (COMPLETE)

Goal: complete the first playable vertical slice on top of the shared toolkit,
without a meta-DSL.

Scope:
- Shared gameplay runtime generated as Bscript fragments/options (movement,
  30 Hz fixed timestep, jump/gravity, ground/wall collision via Stage 4
  opcodes, fall-out respawn, third-person camera, keyboard input).
- Finish Bob-omb Stage 6:
  - red-coin reachability check and minimum prop collision needed (seesaw /
    bridge / gate / elevator / cannon / warp only if required);
  - minimum prop geometry/collision selection;
  - jump/landing and fall-out respawn;
  - live wall collision;
  - mountain climb and bridge crossing;
  - 30 fps routes;
  - play test suite and validated live play verifier (`tools/verify-bobomb-play.mjs`);
  - docs and measured RAM/frame-time.
- Deterministic headless play checks and pure-JS collision tests; any VM
  harness only if explicitly budgeted.
- Preserve Slice 1 and Stage 0-5 gates.

Exit: live emulator demonstrates walk, jump, climb mountain, cross bridge,
fall/respawn without clipping at 30 fps; Stage 6 is complete and documented.

#### Slice 2 measured result (complete, v2 handedness-corrected)

Implementation:
- Shared gameplay runtime: `tools/sm64/gameplay-runtime.mjs` generates Bscript
  fragments/options for the 30 Hz fixed timestep (`fps16(30)` + one `syn()` per
  frame, `oclk(1)`), camera-relative walk, jump/gravity, ground/wall collision
  via `COLFLOOR`/`COLWALL`, fall-out respawn, third-person camera, keyboard
  input, placeholder billboard player, optional shared lift platform
  (`rises-while-player-stands-descends-when-empty`), and a cannon launcher
  trigger. Controls: W/S forward/back, A/D strafe, Left/Right orbit camera
  (Left adds +2 yaw to orbit the boom left; Right adds 254 / -2 yaw to orbit
  the boom right), Space jump, R respawn, P OUT16 telemetry, E use launcher.
- Pure-JS reference physics/collision simulator: `tools/sm64/play-sim.mjs`.
- Route planning/validation: `tools/sm64/reachability.mjs`.
- Stage 6 profile: `tools/sm64/profiles/bobomb-stage6.mjs`. The separate play
  builder `tools/build-bobomb-play.mjs` reads the v2-corrected map artifacts and
  writes only `bobomb_play.bs`, `bobomb_play.manifest.json`, and
  `bobomb_reachability.json` without rewriting the Stage 0-5 map importer
  outputs.
- Minimum Stage 6 props selected: seesaw geometry slot 19 + collision dataset 4
  (static fixed floor at raw y=`384`; no tilt/weight physics until Stage 7
  Tier 3; v2 draw placement `xRaw 1151, yRaw 359, zRaw 512, yawByte 224`),
  checkerboard lift mesh slot 20 (decomp child 0 deck top `yMin/yStart=170`,
  `yMax=370`, `halfX=90`, `halfZ=54`, speed 5, `xRaw -806, zRaw 2233`), and
  cannon launcher mesh slot 21 (`xRaw 2900, yRaw 64, zRaw 2800`, target
  `(-2050, 1536, 815)`, `drawTargetMarker:false`). Gate, chain-chomp gate, and
  scripted warps excluded.
- Stage 6 build: `bobomb_play.bs` is 18,718 B source / 2,942 B compiled
  (SHA-256 `5421618a3a363e3e16b2174260da2a63e2038166c7bb5f4681a5be1bbcc402fd`;
  compiled SHA-256
  `c7f302657b1c4258d513978f788db5202e7a9181405ba516712366c2169afba7`).
  Payload base 4,096, collision base 33,280, spawn base 46,080, mesh data base
  2,660 (282 B mesh tables embedded in the compiled program image after `EXT`).
  Required RAM 51,548 / 65,536 B with 13,988 B headroom. Spawn record 0 raw
  `(3279, 0, 3232)`, yaw 160 (source MARIO_POS `(-6558, 0, 6464)`, yaw 135,
  mirrored). Play manifest SHA-256
  `3c0081894d53d9e67eaf65bfe60b8f8b26bfb0f155b051d258ddf8dd5b20fcfb`;
  reachability SHA-256
  `0099f93a7b72b9e5b878ff240b7610d763d0403b3a53ec72e80ce9c1512637b0`.
- Reachability: all 11 routes headlessly valid — 8 red-coin routes plus
  mountain (38 waypoints), bridge (22), and fall (8). Pure-JS validation:
  allOk true, zero route respawns except the intentional fall-respawn route.
- Deterministic suites: `tests/bobomb-play-test.mjs` (**820 checks**) and
  `tests/bobomb-handedness-test.mjs` (**59 checks**), registered in
  `tools/run-all-tests.js` as **Bob-omb play** and **Bob-omb handedness**. CLIs:
  `tools/build-bobomb-play.mjs` and `tools/check-bobomb-reachability.mjs`.
- v2-corrected audit: map manifest v5 SHA-256 `f4c4749e...`; BSROM
  `d25db535...` (101,221 B); map payload `21f7737c...`; collision bank
  `892b8eb9...`; spawn bank `0fa1c4a7...`; legacy suite counts unchanged at map
  3,515 / collision 3,547 / spawn 3,967 / toolkit 176. Full regression:
  **20 groups (17 suites + 3 asset checks), 15,565 suite assertions**;
  `node tools/check-links.js` passes **578 checks**.

Live verification (complete under revised gate):
- Play components `--skip-routes`: **70 checks pass, 1 skipped** (controls,
  walk/strafe/orbit/jump/respawn, spawn telemetry, initial view, headroom).
- Live traversal subset mountain/bridge/fall: **81/81 checks pass** at 30 fps
  target, 60 fps headroom readout; 213 grounded samples, 0 floor clips, 0
  collision-floor mismatches. Reference screenshots `play-initial.png`,
  `play-mountain.png`, `play-bridge.png` and report
  `bobomb-assets/reference/play-verification.json` regenerated.
- Post-live-play fix verification (2027-01-01): `--skip-routes` **70 checks
  pass, 1 skipped**; subset `red_coin_5,bridge` **77 checks pass** (112 grounded
  samples, 0 clips, 0 floor mismatches) exercising jump-to-deck + lift ride and
  seesaw bridge crossing.
- Legacy live verifiers after v2 rebaseline: render **46/46** (overview hash
  `f9643ae1...`, spawn hash `67f05c68...`), collision **39/39**, spawn
  **181/181**; castle lobby render **48/48**. Full 11-route automated live
  red-coin traversal is intentionally not a gate; per-star live reachability is
  a diagnostic for issues reported during manual play.

#### v2 handedness correction and signed-UV fix (2027-01-01)

User-approved versioned visual correction for mirrored map + UV distortion
reported from Stage 6 live play:
- **Mirrored map:** SM64 right-handed world data vs Bssembler left-handed
  camera/projection. Import now mirrors X after Q8.8 quantization, negates yaw
  bytes, reverses mesh/collision winding, mirrors fixed cameras and Stage 6
  coordinates. Orbit controls keep the SM64/arena third-person convention:
  Left adds +2 yaw (boom orbits left), Right adds 254 / -2 yaw (boom orbits
  right); strafe/movement axes stay camera-relative and unchanged.
  Engine projection is unchanged. `coordinateSystem.xMirrored: true`; map
  manifest v5, static-course manifest v2, play manifest v2.
- **UV distortion:** valid signed two's-complement Q12.4 UVs were decoded
  unsigned in `r3dTexMeshDefine`/`TEXPOLY` and Mesh Builder preview; fixed by
  `signed16(raw) / 16` decode in `src/engine/emulator.js` and
  `meshEditor/renderer.js`. No UV/geometry payload regeneration was required.
- Rebaselined deterministic tests (legacy assertion counts unchanged; new
  handedness suite 59 checks) and live references/verifiers; hashes and live
  counts are recorded in the Slice 2 measured result above.

### Stage 7 Tier 1 - World/visual props (COMPLETE, 2027-01-01)

- **Delivered:** 17 bubble-tree billboards (ROM-extracted 32x64 alpha
  textures, 2 slots), 13 wooden signposts (ROM-extracted 32x32 back/front
  textures, `GEO_SCALE` 0.25, 2 slots), gate (map slot 17 geometry remapped to
  runtime slot 22) and two-half grate door (map slot 18, runtime slot 18)
  drawn from frozen payload/texture data, and 5 warp-node marker billboards
  (embedded cyan 32x48 mesh, slot 27). Seesaw slot 19 stays unchanged; no new
  collision sets or reachability changes.
- **Build:** `tools/sm64/actor-props.mjs` extracts actor models/textures and
  packs BSROM bank 4 (9,248 B) + bank 5 (`BPRP` prop package, 904 B);
  `tools/build-bobomb-play.mjs` emits `bobomb_play.bs` (28,027 B source /
  5,125 B compiled), `bobomb_play.bsrom` (6 banks, frozen 0-3 byte-identical,
  115,027 B), `bobomb_props_view.bs`, `bobomb_props_warp_view.bs` and play
  manifest v3 while keeping frozen Stage 0-5 map files byte-identical.
- **Budgets:** 28/32 slots (free 28-31); RAM 54,152/65,536 B required
  (headroom 11,384 B); bases payload 5,632 / collision 34,816 / spawn 47,616 /
  prop 49,152; meshes 324 B. Hashes: play script `ba9ef8ce…`, compiled
  `d4923820…`, BSROM `a05fb6a7…`, manifest `94afbe99…`, reachability
  `0099f93a…` unchanged.
- **Verification:** `node tools/run-all-tests.js` passes 21 groups / 16,355
  suite assertions (play 827, new Stage 7 783; frozen map/collision/spawn/
  toolkit/handedness counts unchanged); `node tools/check-links.js` 580 checks;
  `node tools/verify-bobomb-props.mjs` 113 checks (72 static + 41 live isolated
  browser; props overview pixel diffs trees 604 / signs 19 / gate+grate 92,
  warp close-up 384 cyan px, play spawn 30 fps); `verify-bobomb-play.mjs
  --skip-routes` 72 checks / 1 skipped and `--routes red_coin_5,bridge` 79
  checks with 0 clips or floor mismatches.
- **Deferred:** sign dialogs, tree pole hitboxes, warp teleport/fade,
  gate/grate opening, seesaw tilt, particles; Tier 2-4 entities.

### Stage 7 Mario player model (COMPLETE, 2027-01-01)

- **Delivered:** replaced the red 48x80 player billboard with the real SM64
  second-LOD `mario_geo_medium_poly_body` model in the static
  `MARIO_ANIM_A_POSE` frame-0 pose, including the high-poly face branch,
  cap-on/eyes-front default, closed fists, root scale 0.25 and A-pose bone
  transforms. 514 source triangles (466 untextured `Lights1`-colored + 48
  textured) grounded to 77 raw height, facing +Z and yawed with movement
  (`faceYaw`). No animation playback.
- **Assets/build:** new `tools/sm64/player-model.mjs` packs a single 128x64
  8bpp atlas (bank 6, 8,968 B) and 7,122 B geometry payload (bank 7); slots
  17 (flat `MESHDEF`) and 28 (atlas `TEXMESHDEF`). Placeholder removed from
  the embedded mesh blob (324 -> 282 B). Play manifest v4, play BSROM 8 banks
  (136,835 B), script 28,574 B / 5,195 B compiled; 29/32 slots used (free
  29-31), RAM 61,394/65,536 B (headroom 4,142 B).
- **Hashes:** play script `560e364d...`, compiled `e7ef2c21...`, BSROM
  `9bcbdfd9...`, manifest `ed2dcc13...`; frozen map artifacts, reachability
  `0099f93a...`, Tier 1 prop views `59731d32...` / `7436f4c6...` unchanged.
- **Verification:** `node tools/run-all-tests.js` passes 21 groups / 16,531
  suite assertions (Stage 7 895, play 891, handedness 59; frozen map/
  collision/spawn/toolkit counts unchanged); `verify-bobomb-props.mjs` 124
  checks (live Mario spawn diff 665 px, signature colors red 231 / blue 122 /
  brown 42, 30 fps); `verify-bobomb-play.mjs --skip-routes` 75 checks / 1
  skipped (fps 28, budget/headroom pass). Live demo tab shows Mario on spawn.

### Stage 7 Tier 2 - Core-loop entities (COMPLETE, 2027-01-01)

- **Delivered:** real-asset yellow coins (68 expanded from 9 formations + 5
  singles), red coins (8), bob-ombs (12), goombas (11 from 3 triplet spawners
  + 2 singles), breakable boxes (5; 2 small), 1-up, heart, direct star, and
  the 8-red-coin hidden star at raw `(3000, 500, 1200)`. Runtime supports
  pickup/health/lives/coins/stars, stomp vs side contact, 30-frame
  invulnerability, box loot (`+3` / `+5` coins), cap-8 heart heal, respawn
  reset, and a new `I` entity telemetry sequence. Hidden star triggers,
  hidden 1-ups, animations, particles, and box item drops remain deferred.
- **Build/assets:** new `tools/sm64/entity-props.mjs` (texture bank 8,
  21,568 B; geometry 858 B), `tools/sm64/entity-tables.mjs` (856 B, 107
  records), `tools/sm64/entity-sim.mjs` (pure-JS interaction mirror).
  `bobomb_play.bsrom` is 10 banks / 168,324 B; bank 9 = geometry + tables at
  `entityDataBase = 58,880`; state at 60,594 (107 B). One dynamic slot 29 is
  rebound per type with `TEXMESHDEF`; slots 30/32 used, free 30-31. New
  `bobomb_entities_view.bs` showcase (566 B compiled) renders all eight
  sprites on live sky.
- **Budgets/hashes:** compiled 6,732 B; bases payload 7,168 / collision
  36,352 / spawn 49,152 / prop 50,688 / playerGeom 51,712 / entityData
  58,880 / meshData 6,450; RAM required 64,690/65,536 B (headroom 846 B
  including 4,096 reserve). Script `51c035db...` (39,328 B), compiled
  `3d194e3d...`, BSROM `30209d58...`, manifest `5cb99aa7...` (v5), entity
  view `f4bfc603...`; frozen map/reachability and Tier 1 warp view unchanged.
- **Verification:** `node tools/run-all-tests.js` passes 22 groups / 18,025
  suite assertions (Stage 7 1,002, new entities 1,332, play 946, handedness
  59; frozen map 3,515 / collision 3,547 / spawn 3,967 / toolkit 176
  unchanged); `node tools/check-links.js` 580 checks. Live
  `tools/verify-bobomb-entities.mjs` passes 69 checks (32 static + 37 live):
  entity showcase fps 28-31, non-sky 1,675 px, 489 unique colors, view hash
  `92161aeb...`, per-sprite draw-strip diffs yellow coin 41 / red coin 54 /
  bob-omb 185 / goomba 323 / box 717 / 1-up 66 / heart 86 / star 203, all
  draws removed collapses to 0 non-sky. `verify-bobomb-props.mjs` passes 131
  checks (props view `84671635...`, warp 384 cyan px, play spawn
  `de4417e3...`). `verify-bobomb-play.mjs --skip-routes` passes 81 checks / 1
  skipped (RUNNING, fps 32, compiled 6,732 B, budget 64,690/65,536, I
  telemetry initial `[0,0,8,3,0,0,0,0]`). Manual live probe spawning on
  yellow-coin record 28 reported `[1,0,8,3,0,0,0,0]`, confirming real runtime
  pickup.

### Slice 3 - Audio reproducibility

Goal: make the SM64 audio/theme pipeline reproducible after the music work
settles.

Scope:
- Revisit audio/theme extraction and reproduction against the current macOS/
  Windows tooling and Sound Studio/player constraints.
- Document commands, generated outputs, hashes, and reference checks.
- Preserve prior slices and existing tests.

Exit: audio/theme generation is reproducible from the documented sources, with
reference checks and updated docs.

---

## Next work / handoff notes

1. Keep `MD/game/BOBOMB_BATTLEFIELD_PLAN.md` aligned with this tracker:
   Stages 0-5 complete and regenerated under the approved v2 handedness
   correction, Slice 0-2 complete, Stage 6 complete, Stage 7 Tier 1, the
   medium-poly Mario player model, and Stage 7 Tier 2 core-loop entities
   complete (Tiers 3-4 pending).
2. Continue **Stage 7 Tier 3** (interactive props: cannons, seesaw, purple
   switch + grate, chain chomp gate, checkered elevator, metal balls), then
   Tier 4 cosmetics/audio, Stage 8 red-coin star/HUD/audio, and Stage 9
   hardening, with Slice 3 audio reproducibility when audio work settles.
   Respect the 30/32 slot usage (free 30-31, slot 29 dynamically rebound) and
   846 B headroom beyond the 4,096 B reserve; add new entities to the
   data-driven entity bank layout rather than regenerating frozen Stage 0-5
   map artifacts.
3. Use deterministic reachability (`tools/check-bobomb-reachability.mjs` /
   `tests/bobomb-play-test.mjs` / `tests/bobomb-stage7-test.mjs`) as a fast
   diagnostic when manual play reports an issue; do not reintroduce per-star
   long live-browser gates. Keep `tools/verify-bobomb-props.mjs` thresholds in
   sync when prop draw code changes.
4. Visual defects from Stage 6 live play (mirrored map, wall/path UV
   distortion, seesaw plank UV mismatch) are resolved via the v2 correction and
   signed-UV decode fix. Stage 7 tree billboards reverse winding once for
   Bssembler's `BILLB` front face. Keep the explicit v2 hashes/references in
   sync if future work regenerates artifacts; do not silently overwrite them.
5. Do not commit/push unless requested. Do not stop the local server
   (`http://127.0.0.1:8000/`). Preserve user work/editor state and the open demo
   tab; reload only when ready to pick up the new engine/util files. The demo
   ROM is now `bobomb-assets/bobomb_play.bsrom` (ten banks), not the frozen
   `bobomb_map.bsrom`.
