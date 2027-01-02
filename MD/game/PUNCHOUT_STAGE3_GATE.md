# Punch-Out Stage 3 Gate — Real-Art Dynamic Glass Joe Prototype and Path A/B Decision

Status: **Stage 3 gate closed (2027-01-02), Path A selected.** The full
Glass Joe fight window (`2034..5400`, 3367 contiguous frames) is extracted from
the frozen Rev 1 ROM with the deterministic reference harness, packed into a
BSROM 1 bank layout, and played back at 60 Hz in live Bssembler by a generated
Bscript program using **only pre-existing opcodes**. No Bssembler engine or
compiler source was changed. Every one of the 3367 frames matches the
reference harness RGB frame in pure-JS software playback of the exported
assets, and all 31 live checkpoints covering every phase match pixel-exactly in
isolated headless Chrome at scales 1 and 2 with 0 mismatches, 0 non-black
bottom-row pixels, deterministic repeats, 0 console errors and sustained
60 FPS.

**Decision: Path A (existing opcodes) is proven sufficient for dynamic
real-art Glass Joe fight playback. Path B engine additions are not needed
(required engine changes: none).**

Generated outputs live under git-ignored
`punchout-assets/proto/glass-joe-dynamic/`; this document, the generator tool
and the headless test carry only tooling, measurements, hashes, counts and
small metadata.

---

## 1. What actually changes across the dynamic Glass Joe fight

Source window: completed frames `2034..5400` (3367 frames at step 1), from
the existing locked `glass_joe` controller replay (Start at 700/1000, A at
2056-2059, no further input; no RAM pokes). The run passes through round start
(2034..2057), the fight (2058..5056, including the player punch, nine Joe
attacks, Mac hit reactions, the late `$90=$41` state from 4182 and split-lock
from 4199), KO fade (5057..5088), blackout (5089..5139) and the loss/rematch
screen (5140..5400).

### 1.1 Frame/state counts observed by the streaming extractor

| Metric | Value |
| --- | ---: |
| Frames extracted | 3367 |
| Unique reference screen RGB hashes | 1421 |
| Unique effective palette states | 13 |
| Unique BG screen-space 8x8 slot cells | 1073 |
| Unique rendered sprite 8x8 slot cells | 305 |
| Unique sprite draw states (precomputed vertex buffers) | 83 |
| Palette-state BG banks / sprite banks | 13 / 13 |
| Unique palette-independent BG slot layers | 1047 |
| Nametable-change frames (reference trace) | 1028 |
| Unique BG tile cells per nametable (NT0 / NT1) | 223 / 83 |
| BG master colours across all 13 palette states | 17 |
| Sprite master colours across all 13 palette states | 16 |
| OAM sprite height mode | 8x8 only (no 8x16) |
| OAM flips (H / V) across window | 0 / 0 |
| OAM priority-bit use | every frame; max 55 active OAM entries |
| Max behind-BG quads in one frame | 45 (frame 3060) |
| Max front sprite quads in one frame | 15 (frame 4749) |
| Max total sprite quads in one frame | 47 (32 behind + 15 front, frame 4749) |
| Sprite-0 split frames (line 94) | 2034..4199 (2166); lock `$22` set 4199 |
| Mid-frame split values | X=176 (and X=170 frames shifted by fine X=2) resolved at extraction |
| Visible PPU register writes / OAM DMA | only split writes (3/frame) plus loss setup; no visible OAM DMA |
| Decoder-vs-reference raw mismatch frames | 22 (all in top-left 16/17-pixel overshoot prefix) |
| Overshoot patch pixels total | 129 pixels across 22 frames |

### 1.2 Dynamic BG, HUD and nametable findings

- Dynamic background writes are not HUD-only. They are continuous nametable
  tile/attribute updates (for example 2035/2036 crowd tiles, 2062+ timer digit
  cells, attack/hit backdrop changes, late-bout changes and the loss-screen
  text load). The palette-independent decoded BG layer has **1047** unique
  states; the 13 palette states multiply that into 1421 unique screen hashes.
- Screen-space BG was decomposed into a small set of **fixed 8x8 tile layouts**
  plus a per-frame **incremental tile patch stream**:
  - arena layout (normal fight): 466 union screen-tile slots (typically
    342-351 non-empty tiles per frame; the union is larger because split/scroll
    and overlaid animation states make different screen cells non-empty),
    23 of those slots ever use a cell assigned to atlas B;
  - loss layout: 128 union slots (118-128 active in 5140..5400);
  - blackout layout: 0 slots (all-black frames 5089..5139 draw only the
    black/backdrop base).
- The BG cell atlas contains **1073** unique 8x8 slot cells. Atlas A is
  256x256 4bpp with 1024 cells (cell 0 reserved fully transparent, 1023 real
  cells); atlas B is 64x64 with 64 cells (cell 0 transparent, 50 real cells
  used). Total real capacity is 1086 cells, so 1073 occupies 98.8% of the
  chosen two-block capacity.
- Each BG atlas cell folds the 4 NES BG sub-palettes into 12 palette slots:
  slot 0 is transparent (BG colour 0), slots 1..12 are the three colours of
  BG palettes 0..3. Each palette state gets its own atlas block palette, so
  per-block palette limits (16 entries) are never exceeded even though 17
  distinct NES colours appear across the whole window.
- There is **no separate HUD/text renderer**. The scoreboard/timer digits,
  labels, loss-screen text and animated crowd/ring art are all just BG tile
  cells in the captured screen-space layer. HUD timer changes arrive through
  the same patch stream; the loss screen switches to the loss layout and then
  patches the "PUSH START!" row at 5204. This is exact because the source of
  truth is the real PPU-rendered frame, not an approximation of the tilemap.
- Incremental BG patch totals: **29,133 entries** (14,806 set / 14,327 clear)
  over 3367 frames, average 8.65 entries/frame, max 691 entries in one frame.
  A patch entry is 26 bytes (u16 destination vertex-UV RAM address + 24 bytes
  of six vertex UV pairs). Settled frames generate zero patches.

### 1.3 Sprites, CHR/MMC2, priority and compositing

- The reference trace's 300 canonical pattern cells become **305 slot-encoded
  8x8 sprite cells** here because the sprite palette id (0..3) is folded into
  the cell pattern slots (same shape under a different palette is a distinct
  cell). All 305 fit one 256x256 4bpp keyed atlas (1024-cell capacity).
- Each sprite is a canonical screen-oriented 8x8 cell with slots 0..12
  (transparent + 4 sprite palettes x 3 colours). The sprite block palette is
  duplicated per palette state so palette highlights/fades/loss screen work
  without any runtime palette opcode.
- Sprite instances are precomputed into per-state vertex buffers (83 unique
  draw states), split into behind-BG and front-priority lists in **descending
  OAM index** order, clipped to `0..255 x 0..239` with clipped UV ranges.
  Maximum per-list counts are 45 behind and 15 front quads; the largest single
  frame uses 47 total sprite quads. Transparent dummy OAM entries (bank-switch
  markers etc.) are omitted.
- Mixed priority (behind and front sprites in the same frame) occurs late in
  the bout (for example frame 5000: 640 front-visible pixels plus behind-BG
  sprites) and on many normal frames. The layered order
  **base backdrop -> behind sprites -> BG tiles -> front sprites** was checked
  against the PPU decoder over all 3367 frames: **0 priority-conflict pixels**
  in this trace (no frame has a lower-OAM behind sprite overlapped by a
  higher-OAM front sprite in a way that the layered painter order would get
  wrong), and full asset playback matches every frame.
- MMC2 CHR latch switching and bank register changes are resolved at extraction
  time into the cell contents of the 13 palette-state atlases; the runtime
  never emulates CHR banks or latches. The scanline-94 sprite-0 split and its
  X=170/176 variants are likewise resolved into final screen-space tiles and
  sprite positions; no runtime scroll/split instruction is needed for exact
  playback.
- **Reference harness frame-boundary overshoot:** 22 frames (CHR/state-change
  boundaries) have 1-17 top-left pixels rendered by the reference PPU's
  partial next-frame instruction overshoot (129 pixels total; max 17 dots).
  The software decoder is exact everywhere else. Each such frame gets a
  32x8 opaque 4bpp patch block drawn last, containing the exact reference
  top-left pixels. Checkpoints 2068, 5072, 5080 and 5088 exercise this path.
- The displayed frame boundary, scroll, palettes, OAM and nametable state are
  all real extracted reference data. Playback is descriptor-driven and does
  not yet include game logic/AI or input-driven animation (Stage 5).

---

## 2. Dynamic prototype architecture

### 2.1 Runtime strategy (existing opcodes only)

The generated runtime (`tools/punchout/glass-joe-dynamic.mjs`, output
`glass-joe-dynamic.bs`) executes one 60 Hz frame per `SYN`:

1. Copy an 18-byte frame record from bank 0 into RAM and read its fields
   (`bgBank`, `sprBank`, `layoutId`, `spriteDataBank`, `patchBank`, flags,
   offsets/counts).
2. Apply the frame's incremental BG patch entries from the active patch bank:
   each entry carries an absolute RAM destination (a layout vertex UV field)
   and six 4-byte UV chunks; six `IPT16` calls patch the fixed layout vertex
   buffer in place. Empty patch lists skip this entirely.
3. Select the palette-state BG bank and draw the **base call** (4 triangles:
   opaque black full 256x256 + opaque backdrop 256x240 using a 16x8 base block
   whose palette entry 1 is that palette state's backdrop colour).
4. Select the sprite data bank, copy the frame's behind-sprite vertex bytes
   via `IPT16`, switch to the palette-state sprite atlas bank and draw the
   behind list in one `TEXPOLY` call.
5. Select the palette-state BG bank and draw the current layout's fixed vertex
   buffers: atlas A chunks, then atlas B chunks, each chunk <=254 triangles
   (127 quads). Arena needs 4 A chunks + 1 B chunk (978 triangles, 5 calls);
   loss needs 2 A chunks (256 triangles, 2 calls); blackout draws no BG.
6. Copy and draw front-priority sprites in one `TEXPOLY` call.
7. If the frame has an overshoot patch block, draw its 2-triangle quad last.
8. Run gameplay workload stubs: poll eight NES keys with `BTN` (arrows, Z, X,
   Enter, Right Shift), update a lightweight controller/mac state, 16-bit
   frame timer, 20-frame HUD digit stub, and an audio-event scheduler stub
   driven by real trace events (28 hit/punch events + 1 KO trigger encoded in
   frame-record flags); scheduled events call `SNDC`/`WAVE` as a representative
   audio workload.
9. If the `H` verify key is held (`verifyMode`), checkpoint frames (flag bit 0)
   emit `OUT16(frameNumber)` and hold redrawing/awaiting `Space` (waiting for
   key release before advancing). Normal playback never holds.
10. `SYN`, advance record pointer by 18 bytes and frame counter; after the last
    frame the runtime holds the final canvas.

No runtime tilemap, palette, texture, scroll, mask or stencil engine feature is
used. Every visual update is either an `IPT16` vertex copy/patch into RAM, a
bank switch, or a batched `TEXPOLY` draw with bank-resident 4bpp blocks.

### 2.2 BSROM 1 layout (frozen proposal for Stage 4)

Default full window (`2034..5400`): **47 banks** (banks 0..46 of 256),
total footprint **1,895,552 B** (1.81 MiB), declared nonzero length
**1,601,898 B**, BSROM 1 text **2,164,719 B** (SHA-256
`222c1048d02bbb2f5cd890e3228c4e47d4c019fbfb456c21f8770e67f386c59a`).

| Banks | Role | Footprint / details |
| ---: | --- | --- |
| 0 | Frame records | 3367 x 18 B = 60,606 B footprint / 60,605 declared (last byte zero) |
| 1..13 | BG atlas + base per palette state | 35,064 B each: atlas A @0 (32,824 B 256x256 4bpp keyed), atlas B @32832 (2,104 B 64x64 4bpp keyed), base @34944 (120 B 16x8 4bpp opaque); 455,832 B total |
| 14..26 | Sprite atlas per palette state | 32,824 B each 256x256 4bpp keyed; 426,712 B footprint (133,068 B declared; zero lower rows trimmed) |
| 27 | Overshoot patch blocks + base/patch vertices | 22 x 184 B blocks (32x8 4bpp opaque) + 96 B base quad vertices + 48 B patch quad vertices; 4,192 B footprint |
| 28..30 | Layout initial vertex buffers | arena A 22,368 B (466 slots), arena B 1,104 B (23 slots), loss A 6,144 B (128 slots) |
| 31..33 | Precomputed sprite vertex data | 83 unique draw states, 161,136 B footprint |
| 34..46 | Incremental BG patch stream | 29,133 entries x 26 B = 757,458 B footprint, packed per frame without crossing a bank (max 691 entries = 17,966 B in one frame) |

Block geometry / palette rules (frozen for Stage 4):

- All atlases are **4bpp**, 8x8 cells, canonical unflipped, keyed on index 0
  (magenta placeholder `[255,0,255]`, transparent). Palette entries 1..12 are
  the 12 sub-palette slots (four 3-colour NES palettes), entries 13..15 black.
- BG atlas A: 256x256, 32x32 cells, 1023 real + 1 transparent cell.
  BG atlas B: 64x64, 8x8 cells, 50 real + 1 transparent cell (63 spare).
- Sprite atlas: 256x256, 32x32 cells, 305 used cells (719 spare).
- Base block: 16x8 4bpp opaque, index 0 black (left 8x8 cell), index 1
  per-state backdrop (right 8x8 cell).
- Patch block: 32x8 4bpp opaque, up to 16 unique colours, drawn at screen
  (0,0)..(32,8) with full-block UV.
- Frame record 18 B: `0 bgBank, 1 sprBank, 2 layoutId, 3 sprDataBank,
  4 patchBank, 5 flags, 6..7 behindOffset, 8..9 frontOffset, 10..11 patchOffset,
  12..13 patchQuadOffset (0xFFFF none), 14..15 patchCount, 16 behindQuads,
  17 frontQuads`. Flag bit 0 = live checkpoint; bits 1..3 = audio event stub id.
- Patch entry 26 B: `0..1` absolute destination RAM address of vertex-0 UV
  (each vertex UV fields at +0..3 with +8 stride across six vertices);
  `2..25` six 4-byte UV chunks (`u0lo,u0hi,v0lo,v0hi` for vertices
  v0,v1,v2,v0,v2,v3). Destination addresses refer to layout buffer RAM.
- Layout draw plan: TEXPOLY chunks <=127 quads (254 triangles); call order
  atlas A chunks then atlas B chunks. Arena has 5 calls / 978 triangles; loss
  2 calls / 256 triangles; per-frame extra calls: base (1), behind sprites (0-1),
  front sprites (0-1), overshoot patch (0-1). Worst observed full-window frame:
  978 BG triangles + 47 sprite quads (94 triangles) + 4 base + optional patch.

### 2.3 RAM layout (`RAMH16(1152)` = 36,864 B)

| RAM range | Use |
| --- | --- |
| 0..~1154 | Compiled binary (1154 B) / zero padding to 4096 |
| 4096..4191 | Base clear/backdrop vertices (96 B, 2 quads) |
| 4192..4239 | Overshoot patch quad vertices (48 B) |
| 4240..4271 | IPT16 scratch header (32 B reserved) |
| 4272..4303 | Frame record copy (18 B used) |
| 4352..26719 | Arena layout buffer A (466 x 48 B = 22,368 B) |
| 26720..27823 | Arena layout buffer B (23 x 48 B = 1,104 B) |
| 27824..33967 | Loss layout buffer A (128 x 48 B = 6,144 B) |
| 33968..36127 | Sprite behind vertex buffer (45 x 48 B = 2,160 B) |
| 36128..36847 | Sprite front vertex buffer (15 x 48 B = 720 B) |

Total RAM used: **36,848 B** (56.2% of the 65,536 B `RAMH16` maximum; 1152
of 2048 rows). Registers: all generated Bscript variables compile under the
256-register ceiling (compiler reported no errors; 5747-character Bssembly
listing).

### 2.4 Runtime script, binary and frame coverage

- `glass-joe-dynamic.bs`: 8,440 B text, 452 lines, SHA-256
  `cdd309a1b1dbcf9abc4a8fa374e160ad72ec71cc4a7db2097e2bc6ca6365f8c1`.
  Compiles to **9,232 bits = 1,154 B binary**, compiler errors empty.
- Opcodes used: `OCLK`, `FPS16`, `RAMH16`, `ROMB`, `IPT16`, `TEXPOLY`, `SYN`,
  `BTN`, `OUT16`, `PUT16`/`RET16`, `ADD16/SUB16/MLT16/BSL16/CPY16/CLR16`,
  `ADD/SUB/MLT/AND/OR/BSR/INC/DEC/LTH/LTH16/EQL/EQL16/JMP`, `SNDC`, `WAVE` —
  all existing.
- Frame coverage: **every frame 2034..5400 inclusive** (3367 frames, one frame
  per 60 Hz tick, ~56.1 s nominal playback), followed by a held final canvas.
  No frame is skipped, looped or duplicated in normal playback.
- Checkpoints (31): 2034, 2059, 2066, 2068, 2094, 2100, 2839, 3004, 3020,
  3048, 3069, 3096, 3200, 3364, 4140, 4182, 4199, 4200, 5000, 5057, 5064,
  5072, 5080, 5088, 5089, 5096, 5104, 5138, 5140, 5204, 5400 — covering round
  start, player punch, all milestone attacks/contact/hit/recovery, late bout
  `$41`, split lock, front/behind mix, KO trigger, four fade steps, blackout,
  render-disabled/game-over state reset, loss load/visible/PUSH START/stable,
  and overshoot-patch frames 2068, 5072, 5080, 5088.
- Windowed extraction (`--start/--end`) is supported for faster spot checks;
  the full default window is the gate artifact.

---

## 3. Verification results

### 3.1 Offline extraction and software playback

- Streaming real-ROM replay + decode extraction: 3367 frames; all 8 locked
  `glass_joe` milestone SHAs match `GOLDENS.glass_joe` (2034, 2066, 2100,
  3004, 3020, 3048, 3069, 3096).
- Decoder vs reference harness: raw mismatches on **22** frames (all confined
  to top-left 16x17 overshoot prefix; 129 total pixels; max 17 dots); after
  32x8 patch quads, **0** mismatch pixels.
- Pure-JS software playback of exported BSROM (parsed with `parseBsrom`) +
  manifest: all **3367/3367 frame hashes** match reference; all **31/31
  checkpoints** have 0 mismatched pixels, max delta 0, bbox `null`, bottom
  rows 240..255 non-black pixels 0; 29,133/29,133 patch entries applied.
- Reference checkpoint PNGs (256x240 RGBA) are pixel-exact against reference
  RGB. Build determinism: repeated build/pack from the same extraction and two
  independent CLI extraction processes (`--assets-only --start 2034 --end
  2034`) produce byte-identical BSROM, script, manifest and reference PNG.
- Timings (headless Node on this machine): extraction ~15.8-16.8 s, pack
  ~0.14 s, full software playback ~1.2 s.

### 3.2 Live Bssembler checkpoint pixel match

Isolated headless Chrome via `tools/lib/live-harness.mjs` (own temp profile),
scale 1. Every checkpoint was held by the runtime (`H` verify mode + `Space`
advance), canvas read as logical 256x256 RGBA, compared against the reference
harness 256x240 RGB frame, and bottom rows 240..255 checked for black.
**All rows: mismatched = 0, max channel delta = 0, bbox = null, bottom
non-black = 0; live top-frame SHA-256 equals the reference SHA-256.** The
16-char logical boolean column is intentionally not abbreviated: live
256x256 logical hashes are recorded in `results.json` for every checkpoint.

| Frame | Label | Reference RGB SHA-256 | Mismatch | MaxΔ | BBox | BottomBad |
| ---: | --- | --- | ---: | ---: | --- | ---: |
| 2034 | round_start | `7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2` | 0 | 0 | null | 0 |
| 2059 | mac_punch_start | `afb42cdcdf21e1798fe546e4305ff2d8faa936f697a9a39ce12ead85cf68c42d` | 0 | 0 | null | 0 |
| 2066 | player_control_punch | `f5a9c81bd64d6115ac4d65044295f85ae004d149ffa816fefccd2b53790c7b41` | 0 | 0 | null | 0 |
| 2068 | chr_bank_boundary_overshoot_patch | `ddce941d3450cf0404ee5d1493764b846cc38719a51dc956084dda4552e9bd4b` | 0 | 0 | null | 0 |
| 2094 | mac_punch_recovery_idle | `1a54a820c74df098fc91eeb748ad8bc778650f677472a47843df75f4691a2d7c` | 0 | 0 | null | 0 |
| 2100 | glass_joe_idle_stance | `e7983f7613e66b95118e5e1634ffd83d6d8aeadaa1c0fca37b1d87cca9d2ca15` | 0 | 0 | null | 0 |
| 2839 | late_idle_joe_state_19 | `6419b61ca2674af88bec336c1597469c0ab6ff81fe392d7be8ed3f415e406efc` | 0 | 0 | null | 0 |
| 3004 | glass_joe_first_attack_start | `f23b84f2a8cbbc001b8ffff695d9e0429cf94f7e365832d13571d5978740b06e` | 0 | 0 | null | 0 |
| 3020 | glass_joe_first_punch_windup | `1a085352e0dd3dc7145c0721623288638061a5aed4ed860ad7999aa1b92f7c94` | 0 | 0 | null | 0 |
| 3048 | glass_joe_first_punch_contact | `965af086203acdacafaa2ad23c81e0f3e9be8db5fb5b6f6f53b70842cea79f5a` | 0 | 0 | null | 0 |
| 3069 | little_mac_hit_reaction | `12f8d00ab8a757447ba5f70a9e864f7c41a35b5cb100b362b122e62f70de58f1` | 0 | 0 | null | 0 |
| 3096 | post_hit_idle | `43432d8abf18c57b766b0e69a552877976bbffde2652d148a5c2e87d18a6eb18` | 0 | 0 | null | 0 |
| 3200 | second_attack_contact | `5a01e67fd1f904e2cbd1b137dd122d417f301f5e44305f23cf6a65cdc30eca84` | 0 | 0 | null | 0 |
| 3364 | joe_state_16_contact | `398b0346771b6a17843263821be644a45c60c76de07330beb0462865a8e59935` | 0 | 0 | null | 0 |
| 4140 | last_attack_contact | `4d5d706b4843eb9789a634b18130a22a666759ae9d1ec8a232c63ec47ccecebc` | 0 | 0 | null | 0 |
| 4182 | joe_late_state_41 | `320b6e47c54fa504beee6d77b9e9226322e6b85ef22bb457d679420994bc8ddb` | 0 | 0 | null | 0 |
| 4199 | split_lock_set | `4205163d7797ed506c956c9b571369362e5a9843e6e38093d79099c0d908388f` | 0 | 0 | null | 0 |
| 4200 | split_stopped | `4205163d7797ed506c956c9b571369362e5a9843e6e38093d79099c0d908388f` | 0 | 0 | null | 0 |
| 5000 | late_bout_front_behind_mix | `fcc91a63c40af2ba5cdf040780a48e9ea8c955356d6ab343508a77b786a9f55f` | 0 | 0 | null | 0 |
| 5057 | ko_trigger | `5aad52f7f5214e95c7fb0cf3b12f8200e9c88faf6fe5dbc7f2056afde5442bef` | 0 | 0 | null | 0 |
| 5064 | palette_fade_step1 | `d4587aae8a1d96f620b4ab8b3c6a4bad61bb1b8304ac8d076a1ebae96ee62bdf` | 0 | 0 | null | 0 |
| 5072 | palette_fade_step2 | `674ff650db7797843625d5c9eb2b4b2d281872eb44ee9a4def3e405b6c1ced39` | 0 | 0 | null | 0 |
| 5080 | palette_fade_step3 | `215ea287f49cc27508ce1c4ace50972457ce1e1e4364da4c315c2cc54e1bcc9d` | 0 | 0 | null | 0 |
| 5088 | palette_fade_step4 | `c826495e3ebb692d58a5d10cc4653c39fae7a955e757fa4ca7f10eef3b5f8cfa` | 0 | 0 | null | 0 |
| 5089 | blackout_visible | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | 0 | 0 | null | 0 |
| 5096 | render_disabled | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | 0 | 0 | null | 0 |
| 5104 | gameover_state_reset | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | 0 | 0 | null | 0 |
| 5138 | loss_screen_load_black | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | 0 | 0 | null | 0 |
| 5140 | loss_screen_visible | `aea70019f3bece1f0e3c6bf19592bd1d7a22ac8250738c440991ae458e3f82a8` | 0 | 0 | null | 0 |
| 5204 | loss_screen_push_start | `c0bb09b83392d032c3a87549137fd4a9f496828558e93059287f01fa7928e068` | 0 | 0 | null | 0 |
| 5400 | loss_screen_stable | `c0bb09b83392d032c3a87549137fd4a9f496828558e93059287f01fa7928e068` | 0 | 0 | null | 0 |

Other live checks (full-window scale 1 unless noted):

| Check | Result |
| --- | --- |
| Internal repeat (reset+execute, re-hold 2034) | identical logical canvas; hash `246d044d07ca779f119801dad04fd7f6e8228079ed7c2f650f6c5f16001bcb4e`; repeat mismatches 0, bottom bad 0 |
| Two full live scale-1 runs | 96 asset/PNG files byte-identical (BSROM, script, manifest, 31 reference/live/diff PNGs x3); live checkpoint signatures identical |
| Scale 2 full-window run (`--scale 2`) | canvas internal 512x512, 31/31 exact, repeat identical, 0 errors, 0 dialogs |
| Worst-case window run (`4774..5073`, 300 frames, 9 checkpoints) | 9/9 exact, repeat identical, 0 errors (window has 47 sprite quads, palette changes every 4 frames in 4784..4960, fade steps, 781 patch entries) |
| Console errors / dialogs | 0 / 0 in all runs |
| Runtime state after perf run | RUNNING, RAM 1152, active element `BODY#`, compiler errors empty |
| Browser cleanup | isolated Chrome closed, temp profile removed, 0 orphan `bssembler-live-*` processes/profiles; local server untouched (HTTP 200) |

### 3.3 Live 60 Hz performance and budgets

Headless Chrome CDP metrics (`TaskDuration`/`ScriptDuration` deltas divided by
estimated rendered frames from FPS sampling), after 2.5 s warm-up; `FPS` is
the `#screen-fps` 1 s readout sampled every 200 ms. Windowed Chrome was not
measured (headless-only, matching the shared harness and prior prototype
convention).

| Run | Scale | Sample | FPS avg/min/max | Est. frames | CDP task ms/frame | CDP script ms/frame | Headroom vs 16.67 ms |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| Full 2034..5400 run 1 | 1 | 3019 ms | 60 / 60 / 60 | 181 | 1.704 | 1.139 | 14.963 ms |
| Full 2034..5400 run 2 | 1 | 3016 ms | 60 / 60 / 60 | 181 | 1.623 | 1.078 | 15.044 ms |
| Full 2034..5400, scale 2 | 2 | 3023 ms | 60 / 60 / 60 | 181 | 1.725 | 1.106 | 14.942 ms |
| Worst window 4774..5073 | 1 | 3024 ms | 60 / 60 / 60 | 181 | 1.561 | 0.960 | 15.106 ms |

The full-window script includes per-frame record decode, patch updates (up to
691 entries on transition frames), up to 978 BG triangles in 5 calls, up to
47 sprite quads in 2 calls, palette bank switches, base/patch quads, 8 `BTN`
polls, HUD/timer stubs and audio event scheduler stub calls. Headroom is
~15 ms per 16.67 ms frame in every measured run.

Budget summary vs Bssembler limits:

| Resource | Used | Limit / note |
| --- | ---: | --- |
| ROM banks | 47 (max index 46) | 256 banks x 64 KiB = 16 MiB (18.4% of banks) |
| ROM footprint / declared | 1,895,552 B / 1,601,898 B | 16 MiB; BSROM text 2,164,719 B |
| Texture block bank fit | largest 35,064 B (BG bank), 32,824 B blocks | 65,536 B per bank |
| RAM (`RAMH16`) | 36,848 B (1152 rows) | 65,536 B max (2048 rows) (56.2%) |
| Binary | 1,154 B / 9,232 bits | loaded at RAM 0; code+data fit below 4096 |
| Per-frame TEXPOLY calls | 2-9 calls (arena max 9 with patch) | 1..255 triangles per call |
| Per-frame triangles | 4 base + up to 978 BG + up to 94 sprites + 2 patch | 60 Hz budget measured above |

---

## 4. Path A vs Path B decision

**Decision: Path A — existing Bssembler opcodes are sufficient.** Required
engine additions: **none** (`engineChangesRequired: []`,
`engineChangesImplemented: []`, decision metadata `path: "A"`,
verdict `path-a-existing-opcodes-proven` in `results.json`).

Why Path B is not needed, with concrete evidence:

1. **Pixel fidelity:** all 31 live checkpoints across every phase are exact
   (0 mismatch, max delta 0, bbox null, bottom rows black), including
   behind-BG sprites, mixed front/behind priority at frame 5000, scanline-94
   split lock, palette highlights/4-step fade, blackout, loss screen, and
   overshoot-patch frames. Software playback verifies all 3367 frame hashes.
2. **Dynamic BG without a tilemap opcode:** fixed layout vertex buffers +
   29,133 compact UV patch entries reproduce 1047 unique BG states and all
   HUD/timer/crowd/loss nametable updates using `IPT16` + `TEXPOLY` only.
3. **Palette variants without palette opcode:** 13 palette states are baked
   into per-state 4bpp atlas blocks (BG A/B/base and sprite atlas) and chosen
   by bank selection; slot encoding fits all 17 BG / 16 sprite NES colours
   used across states inside each block's 16-entry palette.
4. **Dynamic sprites without a sprite/tile engine:** 305 cells fit one 4bpp
   atlas; precomputed per-state vertex buffers (83 states) are copied by
   `IPT16` and drawn in 1-2 `TEXPOLY` calls, preserving descending-OAM order,
   clipping and behind/front priority.
5. **Performance and size:** 60 FPS with ~1.6-1.7 ms/frame task time and
   ~0.96-1.14 ms/frame script time (~15 ms/frame headroom), 47/256 banks and
   36,848/65,536 B RAM. Nothing approaches an engine or platform limit that
   would justify new opcodes.

Path B would only be revisited if a future requirement cannot be expressed as
rom-resident blocks plus descriptor-driven vertices/patches (for example true
procedural per-scanline layers, runtime palettes beyond the 12-slot encoding,
or 8x16/flip-heavy scenes that break the layered painter order) and measured
budgets fail. None of those conditions occurs in this gate scope.

---

## 5. Risks, limitations and remaining work

### 5.1 Prototype limitations

- **Descriptor playback, not game logic.** The runtime replays captured frame
  records/patches; it does not run Glass Joe AI, input-driven Mac/Joe state
  machines, hitboxes, health/stars, knockdown/referee logic, or timer/score
  rules. Input/audio/HUD updates present are representative workload stubs
  (plus real event flags for a scheduler stub), not gameplay.
- **Captured-state scroll/split.** The scanline-94 split and its X variants are
  resolved into screen-space tile buffers at extraction. Runtime scrolling /
  dynamic camera is not implemented; future stages either bake states or build
  layout/patch drivers from gameplay.
- **Reference boundary overshoot.** 22 frames need a 32x8 objective patch block
  because the reference harness's `stepFrame` boundary can render a few
  top-left pixels of the next PPU frame. This is modeled explicitly; if the
  harness convention changes, extraction will detect and report mismatches
  rather than silently quantizing.
- **Sprite coverage.** This trace is 8x8 only, zero flips, no sprite overflow
  beyond 8-per-line evaluation effects captured in the grids. The layered
  behind/BG/front painter order had 0 conflict pixels here; other opponents or
  frame sequences with lower-OAM behind sprites overlapped by higher-OAM front
  sprites could require splitting/clipping sprite groups (still feasible with
  existing opcodes, but would need testing).
- **Asset scaling.** 47 banks / ~1.9 MiB footprint covers one full Glass Joe
  fight. Other opponents/rematches/scenes need their own extracted cells,
  patches and sprite states; the 256-bank ROM has headroom, but Stage 4 should
  plan sharing/deduplication across scenes (palette blocks/sprites/common
  cells) and keep patch streams bank-contained.
- **Audio stub only.** No NES APU audio assets are in this prototype; the
  audio scheduler calls `SNDC` on a small synthetic event workload. Stage 8
  owns music/SFX/DMC conversion.
- **Performance scope.** Measurements are isolated headless Chrome via CDP at
  scales 1 and 2 with 3 s samples after warm-up; no windowed Chrome, GPU
  variance, long-duration jank histogram, or full logic+AI+audio load yet.
- **Reference calibration.** All reference hashes remain provisional
  (harness-v1, not externally calibrated against an independent NES
  emulator/screenshot).

### 5.2 Remaining before Stage 4 / Stage 5

1. **External calibration** of the harness-v1 golden frames (and update locks
   if needed) before treating hashes as final.
2. **Stage 4 production importer:** promote this extractor/layout into the
   production asset pipeline: static screens (title/menu/cards) plus dynamic
   scene banks, documented frame-record/patch formats, deterministic hashes,
   and tests. Reuse the per-palette 4bpp atlas + slot encoding + fixed-layout
   patch stream conventions; decide shared cell palettes/atlases across scenes.
3. **Stage 5 real gameplay vertical slice:** implement actual controller-driven
   gameplay (Mac/Joe state machines, hit reactions, AI/pattern timing,
   health/stars, timer/score/HUD logic, knockdown/referee/KO/loss/rematch) and
   drive animation/descriptor selection or vertex updates from game state
   instead of the captured timeline; keep the 60 Hz loop and live pixel/FPS
   checks.
4. **Full audio integration** (Stage 8) and windowed-Chrome profiling/jank
   checks before shipping; extend the perf harness to exercise worst-case
   gameplay logic plus audio under the measured 15 ms headroom.
5. **Additional scene captures** for other opponents, rematches, menus, intro
   screens and any 8x16/flip or priority-conflict cases; keep the software
   playback + live checkpoint verifier as the regression gate.

---

## 6. Reproduction commands

```powershell
# full offline build + software playback + live verification (default 2034..5400)
node tools/punchout/glass-joe-dynamic.mjs

# offline only (no Chrome); writes BSROM/script/manifest/reference PNGs/results
node tools/punchout/glass-joe-dynamic.mjs --assets-only

# deterministic asset-only run for a fast small window
node tools/punchout/glass-joe-dynamic.mjs --assets-only --start 2034 --end 2034 --checkpoints 2034

# worst-case performance window (300 frames, 47 sprite quads, palette churn/fade)
node tools/punchout/glass-joe-dynamic.mjs --start 4774 --end 5073 --checkpoints 4774,4788,4800,4900,5000,5057,5064,5072,5073 --sample-ms 3000 --out punchout-assets/proto/glass-joe-dynamic/worst

# full scale 2 spot check
node tools/punchout/glass-joe-dynamic.mjs --scale 2 --sample-ms 3000 --out punchout-assets/proto/glass-joe-dynamic/scale2-check

# headless test (no Chrome; full extraction + software playback + CLI checks)
node tests/punchout-glass-joe-dynamic-test.mjs
# -> punchout-glass-joe-dynamic: 252 checks passed, 0 failed (about 28 s)

node --check tools/punchout/glass-joe-dynamic.mjs
node --check tests/punchout-glass-joe-dynamic-test.mjs
```

CLI flags: `--out DIR`, `--start N`, `--end N`, `--frames LIST` /
`--checkpoints LIST` (comma/space list and `a-b` ranges), `--url URL`,
`--scale N`, `--assets-only`, `--no-live`, `--live`, `--sample-ms N`,
`--json`, `--help`.

Generated files in `punchout-assets/proto/glass-joe-dynamic/`:
`glass-joe-dynamic.bsrom`, `glass-joe-dynamic.bs`, `manifest.json`,
`results.json`, `checkpoints/frame-NNNN-reference.png`, and on live runs
`checkpoints/frame-NNNN-live.png` + `checkpoints/frame-NNNN-diff.png`;
`scale2-check/` and `worst/` hold the additional verification runs and
`verification/` holds the deterministic run snapshots/logs.

---

## 7. Files

- `tools/punchout/glass-joe-dynamic.mjs` — deterministic real-ROM streaming
  capture/decode extraction, per-palette BG/sprite atlas and slot encoding,
  fixed layout buffers + incremental patch compiler, sprite state vertex
  precompute, patch blocks, BSROM packing, runtime script generator, pure-JS
  software playback/reconstruction, live checkpoint/perf verifier, results
  schema and CLI.
- `tests/punchout-glass-joe-dynamic-test.mjs` — 252 headless checks (real-ROM
  full-window extraction, frame counts/milestones, decoder overshoot patch,
  block headers/palettes/banks, descriptor/template consistency, generated
  script contents, pure-JS playback of parsed BSROM + manifest for all
  checkpoints and all frame hashes, reference PNG exactness/determinism,
  manifest/results schema, Path A decision metadata, CLI help/bad args/
  `--assets-only` deterministic repeat).
- `punchout-assets/proto/glass-joe-dynamic/` (git-ignored) — generated BSROM,
  script, manifest, results, reference/live/diff PNGs and verification runs.
- `MD/game/PUNCHOUT_STAGE3_GATE.md` — this gate report.
