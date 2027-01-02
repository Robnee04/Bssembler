# Punch-Out!! Stage 2 Glass Joe gameplay trace catalog

Dynamic gameplay trace for the deterministic reference NES harness
(`tools/punchout/refnes/nes.mjs`, mapper 9 / MMC2) replaying the real
`glass_joe` controller timeline (Start pulses at frames 700 and 1000, A pulse
at frames 2056-2059, release at 2060; no RAM patches). The window is extended
past `scenario.frames = 3100` with the same frozen timeline (no further input)
through the KO/loss sequence to frame 5400.

> **Status: PROVISIONAL harness-v1 values.** Hashes are deterministic outputs
> of the reference harness and are not externally calibrated against a trusted
> NES emulator/screenshot yet. They match the locked `glass_joe` milestone
> goldens for all eight milestones inside the window.

## 1. Tooling and reproduction

Capture tool (`tools/punchout/gameplay-capture.mjs`, library + CLI, Node
built-ins only):

- Replays through `NES.setButtonMask` / `stepFrame` (no state writes).
- Emits compact per-frame `trace.json` (RGB SHA-256, non-blank count, PPU
  scroll/CTRL/MASK/STATUS, palette hash/indices, OAM hash/active count/attribute
  stats, CHR registers/latches/effective banks, VRAM hash/write counts, key CPU
  RAM fields, controller mask, HUD text, sprite tile/cell counts, change flags
  vs previous sampled frame).
- Emits raw `capture.json` (per-frame state + per-frame active OAM tile IDs and
  rendered sprite pattern-cell IDs + global 16-byte planar cell dictionary),
  `catalog.json` (phases, events, cadence, OAM/atlas/palette/CHR/scroll/HUD/
  key-RAM metrics), `report.md`, selected key-frame PNGs (`frames/`) and
  key-frame state dumps (`states/`).
- `--analyze [DIR|capture.json]` recomputes `trace.json`, `catalog.json` and
  `report.md` from an existing `capture.json` without replaying.
- `--out` is rejected unless it resolves inside
  `punchout-assets/analysis/gameplay/`; all generated outputs are git-ignored.
- Capturing the full 2034..5400 window replays from reset and takes about 9-10
  seconds on this machine; two consecutive full runs produced byte-identical
  `capture.json`, `trace.json`, `catalog.json` and `report.md`.

Commands (repo root):

```powershell
node tools/punchout/gameplay-capture.mjs --start 2034 --end 5400 `
  --key-frames 2034,2056,2057,2058,2059,2066,2094,2100,2839,3004,3020,3048,3069,3096,3200,3364,4140,4141,4181,4182,4199,4200,5000,5057,5064,5072,5080,5088,5089,5096,5104,5137,5138,5139,5140,5204,5400
node tools/punchout/gameplay-capture.mjs --analyze punchout-assets/analysis/gameplay
node tools/punchout/gameplay-capture.mjs --start 2034 --end 2100 --summary-only
node tests/punchout-gameplay-capture-test.mjs
```

Generated outputs (git-ignored, not linked from tracked docs):
`punchout-assets/analysis/gameplay/` with `capture.json`, `trace.json`,
`catalog.json`, `report.md`, `frames/frame-<NNNN>.png` and
`states/frame-<NNNN>.json`.

Frame numbering matches the scenario/capture convention: frame `N` is the state
after `N` completed `stepFrame()` calls; input entries with `frame <= N` are
applied before stepping frame `N`. Milestones inside the window:
2034, 2066, 2100, 3004, 3020, 3048, 3069, 3096 (all 8 match `GOLDENS.glass_joe`
SHA-256 and non-blank pixel count exactly).

## 2. Phases and timeline

Window: 2034..5400, 3367 captured frames at step 1.

| Phase | Frames | Frames | Start SHA-256 (RGB24) | End SHA-256 (RGB24) | Notes |
| --- | --- | ---: | --- | --- | --- |
| `round_start` | 2034..2057 | 24 | `7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2` | `1369918fc21633c30842d7ce844aa077a3825f5343516939d2c9bad0c7639173` | Pre-input pose; `$00=1`, `$50/$90=$40->$81->1`; scene record loaded; 6 distinct screen hashes |
| `fight` | 2058..5056 | 2999 | `1369918fc21633c30842d7ce844aa077a3825f5343516939d2c9bad0c7639173` | `5aad52f7f5214e95c7fb0cf3b12f8200e9c88faf6fe5dbc7f2056afde5442bef` | Player punch, 9 Joe attacks, Mac hit reactions, late `$90=$41` state; 1396 distinct screen hashes |
| `ko_fade` | 5057..5088 | 32 | `5aad52f7f5214e95c7fb0cf3b12f8200e9c88faf6fe5dbc7f2056afde5442bef` | `c826495e3ebb692d58a5d10cc4653c39fae7a955e757fa4ca7f10eef3b5f8cfa` | `$00` becomes `$FD` at 5057; 4-step palette fade updates at 5064/5072/5080/5088; 19 distinct screen hashes (the 4 held frames still animate background) |
| `blackout` | 5089..5139 | 51 | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | Non-blank 0 from 5089; `PPUMASK=$06` rendering off from 5096; game-over state setup 5104 and 5137-5139; 1 distinct screen hash |
| `loss_screen` | 5140..5400 | 261 | `aea70019f3bece1f0e3c6bf19592bd1d7a22ac8250738c440991ae458e3f82a8` | `c0bb09b83392d032c3a87549137fd4a9f496828558e93059287f01fa7928e068` | "YOU LOST!" / "LET'S REMATCH!" visible from 5140; "PUSH START!" appears at 5204; 2 distinct screen hashes |

Locked milestone table (all verified against `GOLDENS.glass_joe`):

| Frame | Label | SHA-256 (RGB24) | Non-blank px | PNG |
| ---: | --- | --- | ---: | --- |
| 2034 | `round_start` | `7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2` | 56542 | `frames/frame-2034.png` |
| 2066 | `player_control_punch` | `f5a9c81bd64d6115ac4d65044295f85ae004d149ffa816fefccd2b53790c7b41` | 56470 | `frames/frame-2066.png` |
| 2100 | `glass_joe_idle_stance` | `e7983f7613e66b95118e5e1634ffd83d6d8aeadaa1c0fca37b1d87cca9d2ca15` | 56508 | `frames/frame-2100.png` |
| 3004 | `glass_joe_first_attack_start` | `f23b84f2a8cbbc001b8ffff695d9e0429cf94f7e365832d13571d5978740b06e` | 56531 | `frames/frame-3004.png` |
| 3020 | `glass_joe_first_punch_windup` | `1a085352e0dd3dc7145c0721623288638061a5aed4ed860ad7999aa1b92f7c94` | 56526 | `frames/frame-3020.png` |
| 3048 | `glass_joe_first_punch_contact` | `965af086203acdacafaa2ad23c81e0f3e9be8db5fb5b6f6f53b70842cea79f5a` | 56521 | `frames/frame-3048.png` |
| 3069 | `little_mac_hit_reaction` | `12f8d00ab8a757447ba5f70a9e864f7c41a35b5cb100b362b122e62f70de58f1` | 57893 | `frames/frame-3069.png` |
| 3096 | `post_hit_idle` | `43432d8abf18c57b766b0e69a552877976bbffde2652d148a5c2e87d18a6eb18` | 56567 | `frames/frame-3096.png` |

Additional key frames/events (selected; full list in `catalog.json`):

| Frame | Event | SHA-256 (RGB24) | Notes |
| ---: | --- | --- | --- |
| 2059 | `mac_punch_start` | `afb42cdcdf21e1798fe546e4305ff2d8faa936f697a9a39ce12ead85cf68c42d` | `$50=$09` action segment 2059..2092 |
| 4140 | last Joe attack contact | `4d5d706b4843eb9789a634b18130a22a666759ae9d1ec8a232c63ec47ccecebc` | `$50` enters hit state 3048..5103; `$03C1/$03C3/$03C4` change at 4140 |
| 4182 | `joe_state_41` | `320b6e47c54fa504beee6d77b9e9226322e6b85ef22bb457d679420994bc8ddb` | `$90=$41` late-bout state 4182..5103; split lock `$22` set at 4199 stops scanline-94 split from 4200 |
| 5057 | `ko_trigger` | `5aad52f7f5214e95c7fb0cf3b12f8200e9c88faf6fe5dbc7f2056afde5442bef` | `$00: 1 -> $FD`; `$04C8: 0 -> $40` |
| 5064 | fade step 1 | `d4587aae8a1d96f620b4ab8b3c6a4bad61bb1b8304ac8d076a1ebae96ee62bdf` | `$04C8=48`; palette hash `b3e3bbde...` |
| 5072 | fade step 2 | `674ff650db7797843625d5c9eb2b4b2d281872eb44ee9a4def3e405b6c1ced39` | `$04C8=32`; palette hash `67b3e578...` |
| 5080 | fade step 3 | `215ea287f49cc27508ce1c4ace50972457ce1e1e4364da4c315c2cc54e1bcc9d` | `$04C8=16`; palette hash `ce16e86c...` |
| 5088 | fade step 4 | `c826495e3ebb692d58a5d10cc4653c39fae7a955e757fa4ca7f10eef3b5f8cfa` | `$04C8=0`; palette hash `9b68d49b...`; all entries `$0F` |
| 5089 | visible black | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | non-blank 0; `$1F` wait countdown 7->0 5088..5095 |
| 5096 | render disabled | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | `PPUMASK=$06` |
| 5104 | game-over state reset | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | `$50/$51/$90/$92/$93=0`, `$1C=1`, `$1D=$FF`, `$04=1`, `$22=0` |
| 5137 | ctrl/mirroring change | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | `PPUCTRL=$94`, horizontal mirroring, `t=0` |
| 5138 | loss screen load | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | `PPUCTRL=$90`, `$1D=3`, CHR `4/4/0/7`, `t=$23A0`, 2183 VRAM writes |
| 5139 | loss palette / mask | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | `PPUMASK=$1E`, palette loaded, `$1D=$FF`, 171 VRAM writes |
| 5140 | `loss_screen_visible` | `aea70019f3bece1f0e3c6bf19592bd1d7a22ac8250738c440991ae458e3f82a8` | "YOU LOST!" / "LET'S REMATCH!" screen |
| 5204 | `loss_screen_update` | `c0bb09b83392d032c3a87549137fd4a9f496828558e93059287f01fa7928e068` | "PUSH START!" appears; stable through 5400 |

Joe attack / Little Mac hit segments (`$90` attack states; `$50` hit states):

| # | Joe attack (`$90`) | Attack frames | Contact frame | Contact SHA-256 | Mac hit (`$50`) |
| ---: | --- | --- | ---: | --- | --- |
| 1 | `$15` | 3004..3088 | 3048 | `965af086...` | 3048..3088 (`$90 -> $10`) |
| 2 | `$15` | 3156..3240 | 3200 | `5a01e67f...` | 3200..3240 |
| 3 | `$16` | 3306..3402 | 3364 | `398b0346...` | 3364..3402 (`$91 -> $11`) |
| 4 | `$15` | 3436..3518 | 3478 | `30a4f870...` | 3478..3518 |
| 5 | `$15` | 3616..3697 | 3657 | `ede7f9c2...` | 3657..3697 |
| 6 | `$15` | 3763..3843 | 3803 | `17ca5573...` | 3803..3843 |
| 7 | `$15` | 3909..3988 | 3948 | `e15da1e6...` | 3948..3988 |
| 8 | `$15` | 3999..4083 | 4043 | `7af1cc9a...` | 4043..4083 |
| 9 | `$15` | 4097..4180 | 4140 | `4d5d706b...` | 4140..5103 (persists until reset) |

Note: after attack 1 (`3048..3088`) Mac is idle from 3090 until the next hit.
The final hit at 4140 keeps `$50=$10` for the rest of the bout; `$90=$41` from
4182; the KO/game-over trigger is not caused by a new hit in this window.

## 3. Per-frame change and animation cadence

Captured 3367 frames (2034..5400). Change flags are relative to the previous
sampled frame (first frame all false).

- Unique screen RGB hashes: 1421; screen hash changes: 1445; holds: 1921;
  hash runs: 1446.
- Change-frame counts by field: screen 1445, OAM 476, scroll 6, palette 86,
  CHR state 32, nametable 1028, PPUCTRL 2, PPUMASK 2, mirroring 1, OAM
  attributes 120.
- OAM config runs: 477; palette runs: 87; CHR register-state runs: 33;
  nametable runs: 1029.
- Hold-length histogram (frames): 1:639, 2:489, 3:121, 4:87, 5:39, 6:29, 7:10,
  8:12, 9:4, 10:5, 12:5, 15:2, 16:1, 51:1, 64:1, 197:1. Most animation poses
  change every 1-2 frames; background/pose holds are mostly <=16 frames during
  the fight.
- Longest holds: loss prompt 5204..5400 (197, hash `c0bb09b8...`), loss intro
  5140..5203 (64, `aea70019...`), blackout 5089..5139 (51, `dd493585...`),
  round-start stance 2043..2058 (16, `1369918f...`), 2440..2454 (15), 3072..3086
  (15).

## 4. OAM, attributes, behind-BG and clipping

- Distinct OAM configurations: 171 (477 runs). Active sprite count histogram:
  38 sprites: 519 frames; 41: 96; 47: 248; 51: 295; 55: 2209.
- Sprite height mode: **8x8 only** (`PPUCTRL` bit5 clear for the entire
  window). `PPUCTRL` values: `$95` (gameplay), `$94` (5137), `$90`
  (5138-5400). `PPUMASK` values: `$1E` (gameplay/loss) and `$06` (5096-5138
  blackout; rendering bits off, left-8 bits set in the value but layers off).
- Flip usage: **zero** flipH and **zero** flipV across all 3367 frames (all OAM
  attribute flip bits 0); no horizontally mirrored sprite cells are needed in
  this trace.
- Priority bit: used every frame (3367/3367). Total priority sprites over
  frames 153,849; maximum 55 per frame. Sprite palette occupancy totals:
  pal0 109,058; pal1 25,778; pal2 8,952; pal3 28,066. 19 distinct per-frame
  attribute maps (active counts + palette/priority mixes).
- Left-8 clipping: both `showBgLeft8` and `showSpritesLeft8` bits are set for
  all 3367 frames (`PPUMASK` `$1E` or `$06`); 0 clipped left-8 frames.
- Behind-BG probe (actual rendered layer counts at key frames; 61,440 pixels
  each, verified identical to normal frame hash):

| Frame | BG opaque | Sprite opaque | Priority opaque | Hidden behind BG | Priority visible | Front visible | Sprite visible |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2034 | 13771 | 1585 | 1531 | 4 | 1527 | 54 | 1581 |
| 2066 | 13954 | 1639 | 1639 | 275 | 1364 | 0 | 1364 |
| 3004 | 13774 | 1543 | 1543 | 2 | 1541 | 0 | 1541 |
| 3020 | 13907 | 1454 | 1454 | 270 | 1184 | 0 | 1184 |
| 3048 | 13927 | 1507 | 1507 | 292 | 1215 | 0 | 1215 |
| 3069 | 11904 | 1619 | 1619 | 7 | 1612 | 0 | 1612 |
| 3096 | 13812 | 1543 | 1543 | 18 | 1525 | 0 | 1525 |
| 5000 | 14166 | 1870 | 1230 | 4 | 1226 | 640 | 1866 |
| 5057 | 14015 | 1870 | 1230 | 4 | 1226 | 640 | 1866 |
| 5104 | 0 | 0 | 0 | 0 | 0 | 0 | 0 (rendering disabled) |
| 5140 | 2404 | 1918 | 1918 | 114 | 1804 | 0 | 1804 |
| 5204 | 2670 | 1918 | 1918 | 114 | 1804 | 0 | 1804 |

  Most sprites have the priority bit set, which places them behind opaque BG
  pixels (small hidden counts during the fight: 2-330 pixels; higher around
  hit/contact frames), while transparent BG lets them stay visible. The late
  bout (`$90=$41`) shifts 640 sprite pixels to non-priority front-visible and
  the loss screen uses 114 hidden-behind-BG pixels. Note: a frame's rendered
  pixels correspond to the previous PPU render frame (instruction-granular
  frame boundary); probe layer counts cover all 61,440 pixels without loss.

## 5. Sprite tile and pattern-cell atlas requirements

- Unique active OAM tile IDs across all frames: **178**; ranges `$00..$52`
  (83), `$60..$85` (38), `$B3..$E5` (51), `$FA..$FF` (6). These are active
  OAM tile bytes (Y < `$EF`), including blank marker tiles `$FA..$FF` used for
  MMC2 latch switching.
- Unique rendered sprite pattern cells: **300** total, of which **299 are
  non-blank** and **1 is the all-zero blank cell**. Cells are captured from
  actual PPU sprite preparation, canonicalized against OAM flip bits (all
  flips are 0 in this trace), and encoded as 8x8 2bpp NES planar 16-byte tiles
  (8 low-plane rows + 8 high-plane rows). Content deduplication is by planar
  bytes/hash, so identical tiles from different bank selections collapse.
- Atlas layout in `catalog.json`: 300 cells sorted by SHA-256 of planar bytes;
  columns `ceil(sqrt(300)) = 18`, rows `ceil(300/18) = 17`; **144x136 px**
  bounding grid (next power-of-two 256x256 px); cell size 8x8. Each cell entry
  has `hash`, `planarHex`, `blank`, first/last frame and frames-used count.
- Frames with rendered sprite cells: 3324 of 3367 (no cells when rendering is
  disabled); prepared sprite count min 0 / max 55 per frame. 8x16 mode is not
  used in this trace, but the tool supports it (two 8x8 cells per sprite).
- Dynamic playback needs a 300-cell (144x136, 256x256 pow2) sprite atlas for
  this bout sequence, plus per-frame OAM tile/attribute/position data and CHR
  bank selection. The 178 OAM tile IDs include non-sprite UI/marker tiles;
  the 300 pattern cells are the actual rendered set.

## 6. Palette and fade

- Unique effective palette states: **13**; palette change frames: 86; palette
  runs: 87. Palette hash is SHA-256 of 32 effective NES indices at
  `$3F00-$3F1F` (including mirroring). Base fight palette (`b788c7b6...`) has
  11 unique NES colors and spans 2034..3947 (1820 frames, recurring); shadow
  `$0480-$049F` matches effective palette in stable frames.
- Recurring palette variants during the bout:
  - sprite color-3 highlight (`6810669e...`, 10 colors): first at 3022, 28
    frames total, recurring around attacks/animations.
  - hit flash variant (`69ce441e...`, 12 colors, BG color at index 13 changes):
    first at 3048, 222 frames total; another late variant (`71ea7fab...`, 12
    colors) first at 3959, 162 frames; sprite highlight + late BG variant
    (`b9300da5...`, 11 colors) 8 frames.
  - late-bout variants (`d17bb730...` 10 colors from 4274; `21e829e6...` 9
    colors from 4784; `670bb21a...` 10 colors 44 frames) change BG palette
    entries while the fight continues.
- Fade sequence after KO (palette upload/visible lag as in the reference
  harness): palette state steps at 5064, 5072, 5080, 5088 (`$04C8` values
  `$40 -> $30 -> $20 -> $10 -> $00`), palette hashes `b3e3bbde...`,
  `67b3e578...`, `ce16e86c...`, `9b68d49b...`; unique colors 9 -> 8 -> 7 ->
  1. All entries `$0F` from 5088; visible frames turn black at 5089.
- Loss screen palette (`1ba261e7...`, 11 colors) loaded at 5139 and stable
  through 5400.

## 7. HUD, nametable, scroll and split behavior

- Visible HUD row3/row4 text (decoded from the visible nametable using current
  scroll `t`) changes in 102 runs. Row3 is `"0 00"` at 2034..2061 (`"0 01"`
  from 2062), increments roughly every 20 frames through `"0 59"` and
  `"1 00"` .. `"1 39"` at 4130..5137; row4 is `"POINTS 0"` for the entire bout
  (score BCD `$03E8-$03ED` stays zero). Notable cadence holds:
  2842..2965 `"0 40"` (124 frames), 2966..2981 `"0 41"` (16), 2982..3005
  `"0 42"` (24), 3726..3749 `"1 19"` (24), 3970..3993 `"1 31"` (24),
  3994..4009 `"1 32"` (16), 4130..5137 `"1 39"` (1008 frames). Row3 is blank
  at 5138; loss screen row3/row4 are `"THE W.V.B.A."` / `"MINOR"` from 5139.
  HUD digit state bytes `$030A` (update flag bit7), `$030B-$030E` update at
  related frames (e.g. `$030A` toggles at 2055/2062, `$030D/$030E` wrap on
  HUD ticks); exact digit encoding is HYPOTHESIS. Full loss-screen text from
  nametable rows: "YOU LOST!" (row10), "DON'T CRY MAC!" (row8), "LET'S
  REMATCH!" (row16), "ARE YOU READY / FOR THE / NEXT CHALLENGE" (rows
  20/22/24); "PUSH START!" row26 appears at 5204 while the visible frame
  changes from `aea70019...` to `c0bb09b8...`.
- VRAM/nametable writes: 10,690 non-palette `$2007` writes (all mapped to
  nametables/attributes) and 7,744 palette writes over the window. Distinct
  CIRAM hashes: 1029; nametable change frames: 1028 (round_start 3, fight 996,
  ko_fade 16, blackout 12, loss_screen 1). These are **not only HUD updates**:
  dynamic background tilemap writes occur throughout the fight (for example
  frame 2035 writes 33 tiles around `$2243..$2346`, 2036 writes `$20E9`, 2105
  writes `$253C/$253D`, 2107 `$20F0`); HUD/timer digit updates are a subset.
  VRAM writes by phase: round_start 44, fight 8223, ko_fade 34, blackout 2378
  (loss-screen load), loss_screen 11 (PUSH START update). Palette writes by
  phase: fight 7584 (periodic 32-byte uploads), ko_fade 128, blackout 32.
- Scroll states: 6 unique `(t, v, fineX)` states. Gameplay uses
  `t=v=$0416` (coarseX=22, nametableX=1, scrollX=176, scrollY=0, fineX=0) for
  2034..5095. Transition states: 5096..5136 `v=$2152`, 5100..5101
  `v=$214D`, 5137 `t=0 v=$2152`, 5138 `t=v=$23A0`, 5139..5400 `t=v=0`.
- Mid-frame split (sprite-0): frames **2034..4199** (2166 frames) poll `$2002`
  and observe sprite-0 hit bit6 on scanline **94** (first frame 2034, line 94,
  dot 258). Each frame then performs three mid-frame control writes around
  scanline 94: `$2005=$B0`, `$2005=$00`, `$2000=$95` (exact dots vary by
  frame; e.g. frame 2034: `94:294:2005=B0, 94:312:2005=00, 94:324:2000=95`).
  Vblank then restores scroll (`$2005=$B0`, `$2005=$00` at ~line 242-248).
  `$22` sprite-0 split lock changes `0 -> 1` at 4199, so the split stops from
  4200 through 5103, then clears at 5104. Non-gameplay mid-frame writes:
  5104 line 46 (`$2000=$95`), 5138 line 15 (`$2000=$90` + VRAM/PPUADDR load),
  5139 `$2006/$2007` loss-screen load. `sprite0Hit` observed on `$2002` reads
  at scanline 94 in all 2166 split frames; PPUCTRL/PPUMASK/scroll changes at
  5096/5137/5138/5139 correspond to game-over/loss setup.

## 8. CHR / MMC2 banks

- 33 CHR register-state runs, 32 value-change frames, 726 bank-register writes
  total: `$B000` 1, `$C000` 486, `$D000` 1, `$E000` 238. Many `$C000` writes
  rewrite the same bank; frame-to-frame value changes occur at 32 frames.
- Gameplay baseline: `FD0=5, FE0=29, FD1=0, FE1=1`, latches `FE/FE`, effective
  banks lower 29 / upper 1. `$C000` (FE0) and `$E000` (FE1) change with
  animation states: e.g. FE1 `1->2` at 2068..2085 (back at 2086), FE0
  `29->31` at 3013..3048 for Joe `$15` attack, FE1 `1->2` at 3049..3089 for
  first contact/hit, FE0 `29->28` at 3355..3364 for the `$16` attack, back to
  base at 3090, 3404, 3520, etc.; late bout 4182..4183 has FE1=2. Loss screen
  load at 5138 sets `FD0=4, FE0=4, FD1=0, FE1=7` with latches `FE/FE`
  (effective 4/7); frame 5140 latches become `FE/FD` (effective upper 0).
- Latch activity at probed key frames (from `attachChrLatchTracker`):
  - frame 2034: 16 transitions, 16,240 reads; lower banks `{5:16, 29:864}`,
    upper `{1:15360}`.
  - frame 2066: 18 transitions, 16,530 reads; upper `{0:2, 1:15648}` (two
    marker fetches from bank 0).
  - frame 3020: 16 transitions, 15,968 reads; lower `{5:16, 31:592}`.
  - frame 3069: 16 transitions, 16,112 reads; upper `{2:15360}`.
  - frame 5104 (rendering off): 0 reads, 0 transitions.
  - frame 5140: 1 transition, 15,970 reads; lower `{4:608}`, upper
    `{0:15360, 7:2}`, final latch1 FD -> effective upper 0.
  `$FD/$FE` marker tiles drive latch switching; exact trigger addresses are in
  the data-format doc section 12.9.

## 9. Key RAM fields observed in the window

Captured field legend (43 fields; full values per frame are in `trace.json`):

- `$00` input/status flow: `1` during fight (2034..5056) -> `$FD` at 5057.
- `$01=0`, `$02=0`, `$03=0` throughout (Glass Joe scene/record0; dynamic bank0
  record offset `$00`); `$04` `$FF -> $01` at 5104; `$1C` `0 -> 1` at 5104;
  `$1D` `0 -> $FF` at 5104, `$FF -> 3 -> $FF` at 5138/5139; `$22` split lock
  `0 -> 1` at 4199 -> `0` at 5104.
- `$1E` global frame counter increments every frame (3365 changes);
  `$1F` wait countdown runs `7..0` during 5088..5095.
- `$50` Mac state: values `{0,1,2,9,16,17,64,129,130,144,145}`; segments:
  `$40` 2034..2056, `$81` 2057, `1` 2058, `9` 2059..2092, `1` 2094..3047,
  `$90` 3048, `$10` 3049..3088, `1` 3090..3199, `$90` 3200, `$10`
  3201..3240, ... `$91` 3364, `$11` 3365..3402, ... final `$90` 4140, `$10`
  4141..5103, `0` 5104..5400. `$51` companion values
  `{0,128,129,131}`.
- `$90` Joe state: values `{0,1,7,11,21,22,25,64,65,129,135,193}`; `$40`
  2034..2056, `$81` 2057, `1` 2058..2064, `$0B` 2065..2069, `$87` 2070,
  `$07` 2071..2092, `1` 2094..2838, `$19` 2839..3001, `$15` attack segments
  (nine, table above), `$16` 3306..3402, `$C1` 4181, `$41` 4182..5103, `0`
  from 5104. `$91` companion values `{0,128,129,131}`.
- `$92` changes almost every frame (186 distinct values, 2961 changes) and
  `$93` 52 distinct values / 530 changes; `$9A` changes 71 times (`0..3`).
  Exact semantics remain HYPOTHESIS (animation/script counters).
- HUD/clock/timer: `$0300=1` throughout (round clock enabled); `$0301` 0/1;
  `$0304`/`$0305` step counters; `$0306/$0307` 16-bit timer updated every
  frame; `$030A` bit7 update flag toggles with HUD updates (first at 2055);
  `$030B-$030E` digit state (`$030C` constant `44`; `$030B` 1->2 at 3344;
  `$030D` wraps 1..6; `$030E` wraps 1..10), `$0311` changes with HUD ticks.
  Score BCD `$03E8-$03ED` stays 0; `$03E7=1` constant.
- Late-fight bytes `$03C1/$03C3/$03C4` change once at frame 4140 from
  `0/0/0` to `2/7/17` (candidate health/KO counters; HYPOTHESIS, exact
  semantics UNKNOWN).
- `$04C8` fade timer: `0 -> $40` at 5057 -> `$30` 5064 -> `$20` 5072 -> `$10`
  5080 -> `0` 5088.

## 10. Correspondence to gameplay scripts / ROM data

Verified dynamic-to-static correspondences:

- Scene descriptor `$06E0-$06EF` at frame 2034 equals bank 9 descriptor record
  0 (pointer `$8C5E` from table `$827B`); fields decode to `scriptTablePtr
  $8C88`, `spriteTablePtr $8CFD`, palette/secondary `$8C7D`, OAM-init pointer
  `$8C70`, upper/lower CHR banks 6/5. The same record persists through the
  bout (`$06E0-$06EF` unchanged).
- Parameter block `$05A0-$05FF` at 2034 matches bank 0 record0 word7 target
  `$9316` (SHA-256 `ff2c8e0291a537969be71163329b5c89da8f06815d9a4f3f062360edf094f4a1`
  for both RAM copy and bank0 ROM bytes). Dynamic bank/index `$02=0`, `$03=0`.
- Bank0 record0 words: `$8030, $8AEF, $8B23, $92B6, $0000, $0000, $0000,
  $9316`. `$C890` code (`LDY $03; LDA $8000,Y / LDA $8001,Y`) selects word0
  `$8030` at `$03=0` as its base table pointer. This matches the static
  `$C890` dispatcher path; exact bytecode streams for `$C890`/`$D3FE`/`$D3DB`
  remain to be decoded against the dynamic OAM configs.
- CHR bank registers change at animation boundaries (attack start, hit,
  recovery) and return to base; this is consistent with static `$BF55`/`$BD00`
  bank-programming sites (Section 6.4), though per-write CPU call-site PCs
  were not traced here.
- Scroll/split: sprite-0 scanline-94 split writes `$2005/$2005/$2000` every
  active frame, gated by `$22` split lock (`$A09A` gate condition) set at 4199
  and cleared at 5104; mid-frame writes match the `$A09A` static description
  in Section 12.6.
- HUD/loss setup: `$0300`/`$030A-$030E` and `$04C8` fade timer align with
  static Section 12.1/12.4; loss screen uses title/loss C113/nametable path
  with horizontal mirroring and CHR 4/4/0/7; "PUSH START!" appears at 5204
  after a 64-frame hold. Bank 7 per-frame helpers (`$86D0`/`$8759`/`$881E`/
  `$890D`/`$8974` in the data-format doc) are consistent with the observed
  timer/OAM/score state; bank 9/10/12 data supplies the scene/loss assets, but
  per-call PCs and exact C113/BC03 loss script ops were not traced here
  (HYPOTHESIS/open).

## 11. Open items for dynamic playback / Stage 5

- External calibration of reference harness hashes is still pending.
- The exact `$C890`/`$D3FE`/`$D3DB`/`$C0xx` OAM script bytecodes and
  `$C113`/`$BC03` gameplay text/nametable streams are not fully decoded; the
  dynamic OAM/VRAM traces give the target output but script-level
  correspondence beyond the verified record/pointer matches is HYPOTHESIS.
- The 178 OAM tile IDs and 300 rendered pattern cells cover this Glass Joe
  no-rematch timeline; other opponents/rounds/rematches will need additional
  cells and bank states.
- Dynamic background nametable tile changes (1028 change frames) are not
  decomposed into per-animation scripts here; playback may need the full VRAM
  write stream or per-frame nametable tiles if the background animation is
  reproduced exactly.
- Meaning of `$0306/$0307`, `$030B-$030E`, `$92/$93/$9A`, and late
  `$03C1/$03C3/$03C4` remains partially HYPOTHESIS; score stays zero because
  the scripted player never connects a scoring punch.
- Audio is not captured (`traceApu=false`); use the separate APU trace tooling.
- The 120-frame `0 40` HUD hold and other non-20-frame HUD intervals should be
  checked against the game's timer/update routine before gameplay speed/clock
  emulation.
