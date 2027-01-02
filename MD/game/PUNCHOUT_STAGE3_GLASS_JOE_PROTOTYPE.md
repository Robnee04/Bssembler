# Punch-Out Stage 3 — Real-Art Glass Joe Static-Frame Prototype

Status: **Stage 3 real-art Glass Joe arena/gameplay static-frame prototype
(2027-01-02).** Real PPU/mapper state for the locked `glass_joe` scenario is
extracted from the deterministic reference harness using only real controller
inputs (no RAM pokes or state patches), reconstructed in software, then baked
into BSROM 1 texture blocks and rendered pixel-exactly in live Bssembler by a
generated Bscript program using only existing opcodes (`ROMB`, `IPT16`,
`TEXPOLY`, `SYN`, `JMP`). No Bssembler engine or compiler source was changed.
Generated assets and captures live under git-ignored
`punchout-assets/proto/glass-joe/`; this document, the tooling and the tests
carry only measurements, hashes, palette/coordinate metadata and small code.

Primary targets achieved:

- **Frame 2100 (`glass_joe_idle_stance`)**: live Bssembler, **0 pixel
  mismatches** across 256x240, max channel delta 0, rows 240..255 all black.
- **Frame 2066 (`player_control_punch`)**: live Bssembler, **0 pixel
  mismatches** across 256x240, max channel delta 0, rows 240..255 all black.
- **Frames 3048 (`glass_joe_first_punch_contact`) and 3069
  (`little_mac_hit_reaction`)**: offline extraction, software PPU
  reconstruction and layered asset reconstruction all exact (**0 mismatches**);
  not live-verified in this pass.

**Existing Bssembler opcodes suffice for these static Glass Joe frames**,
including the behind-BG sprite layer and the mid-frame scroll split, with no
new opcodes or engine extension. This is still **not** the Path A vs Path B
gate decision: dynamic animation, HUD updates, scrolling/runtime splits,
input/audio and a full 60 Hz gameplay loop remain to be proven (section 9).

---

## 1. Goal and scope

The prototype answers four focused questions for a real gameplay scene:

1. Can the authentic Glass Joe arena frame be captured from the real ROM at a
   gameplay milestone by replaying the locked `glass_joe` controller timeline
   (Start -> New, Start -> arena, A -> player punch), and does a software PPU
   decoder reproduce the reference harness RGB frame pixel-for-pixel?
2. What is the real frame composition (nametables/mirroring/scroll/split,
   BG and sprite palettes/colour counts, OAM sprite counts, 8x8 vs 8x16,
   flips, priorities, behind-BG pixels, bottom rows)?
3. Can that frame be encoded with ordinary 4bpp BSROM texture blocks and a
   generated existing-opcode Bscript program, handling BG transparency,
   behind-BG sprites and black canvas rows 240..255?
4. Does live Bssembler (isolated headless Chrome via
   `tools/lib/live-harness.mjs`) match the reference frame pixel-for-pixel,
   deterministically, at 60 Hz, with no console errors?

Out of scope: dynamic animation, input polling, audio, AI/game logic, HUD
updates beyond the baked pixels, runtime scrolling/splits and any engine or
compiler modification.

---

## 2. Extraction method and PPU mapping

### 2.1 Real controller replay and frame capture

`tools/punchout/glass-joe-prototype.mjs` (`captureGlassJoeFrameState`) boots
the frozen Rev 1 ROM from cold reset in `tools/punchout/refnes/nes.mjs`
(`traceApu: false`) and replays the locked `glass_joe` scenario timeline from
`tools/punchout/refnes/scenario.mjs` through the standard controller API
(`NES.setButtonMask`):

| Frame | Hold | Buttons | Mask | Effect |
| ---: | --- | --- | --- | --- |
| 700 | 4 frames (700-703) | Start | `0x08` | Title menu NEW |
| 704 | release | none | `0x00` | |
| 1000 | 4 frames (1000-1003) | Start | `0x08` | Leave profile card into arena |
| 1004 | release | none | `0x00` | |
| 2056 | 4 frames (2056-2059) | A | `0x01` | Player punch input |
| 2060 | release | none | `0x00` | No further input; Joe idles/AI |

Frame convention matches the scenario goldens: completed frame N is the
framebuffer after N `stepFrame()` calls (rendered during PPU frame N-1), with
input entries applied before stepping frame N. For frame 2100 the captured
state is taken at the start of PPU frame 2099 (scanline 0, dot 0), together
with CPU PPU register writes and OAM DMA events traced during visible
scanlines 0..239 and the end-of-frame reference RGB buffer. No RAM is poked
and no emulator state is patched; only real controller input events are
injected.

The software decoder is the exported `decodePpuFrame(snapshot, rom, {writes,
dmaEvents})` from `tools/punchout/title-prototype.mjs`, reused unchanged. It
models loopy `v`/`t`/fine X scroll, mirroring, attribute palettes, MMC2 CHR
latch switching (`$FD`/`$FE`), per-scanline sprite evaluation (up to 8
sprites, 8x8/8x16, H/V flips, palettes, behind-BG priority), left-8 clipping,
greyscale, universal backdrop and timed mid-frame `$2000-$2007` writes/OAM
DMA. The decoder reproduced the reference harness RGB frame exactly (0
mismatches) for all four tested frames: 2100, 2066, 3048 and 3069.

### 2.2 Frame composition analysis

All four tested frames share the same arena burst layout and setup; the table
below lists per-frame measurements from the manifests.

| Metric | 2100 idle | 2066 punch | 3048 contact | 3069 hit |
| --- | ---: | ---: | ---: | ---: |
| Label | `glass_joe_idle_stance` | `player_control_punch` | `glass_joe_first_punch_contact` | `little_mac_hit_reaction` |
| Reference RGB SHA-256 (prefix) | `e7983f7613e66b95` | `f5a9c81bd64d6115` | `965af086203acdac` | `12f8d00ab8a75744` |
| Non-blank pixels | 56,508 | 56,470 | 56,521 | 57,893 |
| BG opaque pixels | 14,040 | 13,954 | 13,927 | 11,904 |
| Visible sprite pixels | 1,525 | 1,364 | 1,215 | 1,612 |
| Backdrop pixels | 45,875 | 46,122 | 46,298 | 47,924 |
| BG opaque unique colours | 7 | 7 | 7 | 7 |
| Sprite opaque unique colours | 5 | 5 | 5 | 5 |
| Final unique colours (incl. backdrop) | 11 | 11 | 11 | 11 |
| OAM entries Y < 240 | 55 | 55 | 41 | 47 |
| Prepared sprite grids | 55 | 55 | 41 | 47 |
| Drawn opaque sprites | 39 | 41 | 38 | 45 |
| All-transparent dummy sprites | 16 | 14 | 3 | 2 |
| Behind-BG / front-priority drawn sprites | 39 / 0 | 41 / 0 | 38 / 0 | 45 / 0 |
| H-flips / V-flips | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Sprite mode | 8x8 | 8x8 | 8x8 | 8x8 |
| Unique sprite cells / draw quads | 39 / 39 | 41 / 41 | 36 / 38 | 45 / 45 |
| Behind-BG raw sprite pixels | 1,543 | 1,639 | 1,507 | 1,619 |
| Behind-BG hidden over opaque BG | 18 | 275 | 292 | 7 |
| Behind-BG visible over backdrop | 1,525 | 1,364 | 1,215 | 1,612 |
| Visible PPU writes / OAM DMA | 3 / 0 | 3 / 0 | 3 / 0 | 3 / 0 |
| Split write effect (changed pixels) | 0 | 966 | 0 | 0 |
| MMC2 latch switches | 16 | 18 | 16 | 16 |
| BG tile fetches / sprite fetches | 7,680 / 440 | 7,825 / 440 | 7,680 / 328 | 7,680 / 376 |
| Sprite palette histogram (pal 0..3) | 23/6/3/7 | 25/6/3/7 | 18/8/6/6 | 27/8/2/8 |

#### PPU / MMC2 / palette state (frames 2100 and 2066)

| Field | Value |
| --- | --- |
| PPUCTRL | `0x95` — NMI enabled, **8x8 sprites** (`$20` clear), BG pattern table `$1000`, sprite pattern table `$0000`, VRAM increment +32, base nametable 1 |
| PPUMASK | `0x1E` — BG + sprites + both left-8 columns enabled; greyscale/emphasis off |
| Scroll at frame start | `v = t = 0x416`: base nametable 1, coarse X 22, coarse Y 0, fine X 0, fine Y 0 → **X scroll 176 px, Y scroll 0** |
| Nametable mirroring | **vertical** (2 KiB CIRAM, horizontal nametable neighbours distinct) |
| MMC2 mapper | PRG bank 7; CHR `0FD = 5`, `0FE = 29` (2100/2066; `0FE = 31` at 3048/3069), `1FD = 0`, `1FE = 1` (frame 2066; `1FE = 2` at 3069); latches `$FE`/`$FE` at frame start |
| Palette RAM `$3F00-$3F1F` | `11 30 38 0f  11 16 38 0f  11 30 26 0f  11 2a 0f 36  00 35 30 08  00 35 16 08  00 16 30 08  00 35 27 08` |
| Universal backdrop | NES `$11` = RGB `(21,95,217)` (blue); palette[0] |
| BG palettes | BG0 `$11/$30/$38/$0F`, BG1 `$11/$16/$38/$0F`, BG2 `$11/$30/$26/$0F`, BG3 `$11/$2A/$0F/$36` |
| Sprite palettes | SP0 `$00/$35/$30/$08`, SP1 `$00/$35/$16/$08`, SP2 `$00/$16/$30/$08`, SP3 `$00/$35/$27/$08` |
| Sprite-0 hit / overflow | true / false (sprite 0 at y=93, x=252 triggers the split timing) |
| Left-8 clipping observed | 0 BG / 0 sprite clipped pixels |
| VRAM / OAM | 2 KiB VRAM (2,043 nonzero bytes at 2100), 256-byte OAM (55 entries Y < 240) |

Frame composition in words: the top ~94 scanlines are dense BG tiles for the
crowd, ring apron and HUD scoreboard/clock. Below that, the arena ring is the
universal blue backdrop with transparent BG (BG colour index 0 everywhere
except a few bottom-arena tile details), and Little Mac / Glass Joe / gloves
are **behind-BG priority sprites** that show through the transparent BG over
the blue backdrop. This is why the BG block must be keyed on BG colour index
0 and the backdrop must be painted underneath the sprites.

#### Mid-frame scroll / sprite-0 split

Both frames issue three PPU register writes around scanline 94 (the game's
`$A09A` sprite-0 split scroll routine: `$2005` X, `$2005` Y, `$2000`):

- **Frame 2100**: writes at `(scanline 94, dot 306) reg 5 = 176`,
  `(94, 324) reg 5 = 0`, `(94, 336) reg 0 = 0x95`. This repeats the
  frame-start scroll (X 176, nametable 1), so decoding with the writes removed
  produces **0 changed pixels**.
- **Frame 2066**: writes at `(scanline 94, dot 296) reg 5 = 170` (`0xAA`;
  fine X 2, coarse X 21 → X scroll 170), `(94, 314) reg 5 = 0`,
  `(94, 326) reg 0 = 0x95`. The lower region after the split is shifted
  horizontally by 6 px relative to X 176: decoding with writes removed differs
  by **966 pixels**, bbox `[0, 95, 253, 210]` (rows 95..210; sparse BG/sprites
  below only exist there).
- Frames 3048 and 3069 also write X = 176 (same as frame start), so their
  split writes cause **0 changed pixels**; 3048's third write lands at
  `(95, 1)`.

The static baker resolves the split at extraction time: the 256x240 BG layer
and sprite quads are captured in final screen space, so a single static draw
reproduces the split exactly without any runtime scroll/split instruction.
Vertical mirroring and base nametable 1 are likewise resolved into the baked
layer. Dynamic scrolling/split support is a separate future requirement.

#### Colour, palette and sprite capacity

- **BG**: 7 unique opaque colours plus the transparent colour-0 key → 8 entries
  including key, comfortably inside a 16-entry 4bpp palette (15 opaque + 1 key
  capacity). Every non-opaque BG pixel equals the universal backdrop (47,400 of
  47,400 at frame 2100), so a single keyed BG block suffices.
- **Sprites**: 5 unique opaque colours plus key → 6 entries, fits 15 opaque + 1
  key. All drawn sprites share `$35`, `$30`, `$16`, `$08`, `$27` across the
  four sprite palettes; the distinct per-palette colours collapse into one
  16-entry atlas palette. One 64x64 4bpp atlas (64 8x8 cells) holds all 39/41
  cells (and would hold 3048's 36 / 3069's 45); no second atlas or bank is
  needed for these frames.
- **Final frame**: 11 unique RGB colours including the blue backdrop
  (`$0F, $08, $11, $16, $26, $27, $2A, $30, $35, $36, $38`). BG and sprite
  blocks have independent palettes, so 11 ≤ 16 is not a hard limit, but these
  frames would even fit a single shared palette.
- The 16 all-transparent dummy sprites at frame 2100 (and 14/3/2 at
  2066/3048/3069) are rows whose fetched pattern is all colour 0 (sprite-0/
  MMC2 bank-switch/dummy entries); they are excluded from the atlas/draw list
  exactly as the title prototype excludes its 2 transparent bank-switch
  sprites.

#### Differences from the title frame

| Aspect | Title (frame 240) | Glass Joe (2100 / 2066) |
| --- | --- | --- |
| Mirroring / base nametable | vertical, base NT 0, X scroll 72 | vertical, base NT 1, X scroll 176 (2066 split to 170) |
| Mid-frame writes | 0 | 3 at scanline 94 (sprite-0 split); 2066 changes 966 pixels |
| Behind-BG sprite pixels | 0 | 1,543 raw (18 over opaque BG) / 1,639 raw (275 over opaque BG) |
| Visible sprite pixels | 2,656 (front priority) | 1,525 / 1,364 (all behind-BG over backdrop) |
| Drawn sprites / dummy | 53 / 2 | 39 / 16 (2100), 41 / 14 (2066) |
| BG colours (opaque) | 9 incl. black | 7 opaque + backdrop key |
| Sprite colours | 5 | 5 |
| Final unique colours | 10 | 11 |
| Sprite flips | 3 H-flips | 0 flips in these frames |
| Compositing | opaque BG then keyed front sprites | opaque base fill → keyed behind sprites → keyed BG → (front sprites) |

---

## 3. Exported assets, BSROM layout and hashes

Generated deterministically under git-ignored `punchout-assets/proto/glass-joe/`
(frame 2100 default) and `punchout-assets/proto/glass-joe/frame-2066/`
(`--frame 2066`):

| File | Frame 2100 | SHA-256 | Frame 2066 | SHA-256 |
| --- | ---: | --- | ---: | --- |
| `glass-joe.bsrom` | 50,185 B text | `5d6f543ae99118d665815b4586988f8d769d1a577cdff7c4194d05bd779ff393` | 50,315 B text | `8d2ceb1c8aab5909cb8a6d29ea9b69d6dda30dc513baadb2ae345a3a91cb1ca5` |
| `glass-joe.bs` | 914 B | `e657ef586d3c177d5d6b51758604d6a94366608c691294a70a21671fe98a6663` | 914 B | `98bcf8e4af8825c593f859002fa952f4c35cf6fb60db49e963b99a3041a06bc0` |
| `manifest.json` | 49,352 B | `a11c2d4a38d423810aee4a8b6ee52091d8cde3151149f9c6c41a2cb11e20bf0e` | 50,962 B | `92ee5ace5c428eb30a1269264c45d83fab49cb3464910692659bfc296d99ef39` |
| `glass-joe-reference.png` | 256x240 RGBA | `fb18abbe53586c91b98fafd0b39bdd6f3a9937900481a1caf2ee56d8b9b76e3d` | 256x240 RGBA | `827e4675610d4ba5411155564f9d6b7b736ecd89e8497687b97557843180f1f8` |

Live runs also write `results.json`, `glass-joe-live.png` (256x256),
`glass-joe-diff.png` (256x256) and `glass-joe-comparison.png` (768x256:
reference, live, diff). Final live PNG hashes: frame 2100 live
`75076f313a8c3119bbf5ed87e6b4b8796f789d8ff96a14996b3ddf8ded622b2b`, diff
`2d2cc4def0943a0dd44d1f21307c3ef4442ea1b9459ad50b1c2a80742f1a8b21`, comparison
`dd56bac42e6a09f32d271366df14220b408ecb292fb4971f3a2d72310eff97b6`; frame 2066
live `f14aeb34c0bfe238ad57f7814576346a99996f022f8a4488ceb7242f685e0caa`, diff
`85917211a576af8affc7d8d1da174272ea7893b557c6d4f287ab1757f045f086`, comparison
`7a0e67a9f023f5c68b9214bc2ff21b96e879909e7412fb945b83f252f9423f3d`.
Identical bytes are produced by repeated live runs (section 5).

### 3.1 BSROM 1 banks

Both banks fit comfortably in the 64 KiB bank limit.

- **Bank 0** (footprint 33,104 B; declared `BANK 0 33104` for all frames):
  - offset 0: **BG keyed block**, 256x256, 4bpp, color key **index 0**, 32,824 B:
    header `0x82` (4bpp + key), `log2(w)=8`, `log2(h)=8`, key byte 0,
    palette offset 8, data offset 56, row bytes 128, data 32,768 B. 16-entry
    palette: entry 0 = magenta key placeholder `[255,0,255]` (never visible);
    entries 1..7 = 7 opaque BG colours sorted by packed RGB
    (`[0,0,0]`, `[92,228,48]`, `[181,49,32]`, `[228,229,148]`, `[254,129,112]`,
    `[254,204,197]`, `[255,254,255]`); entries 8..15 black. Key texels map NES
    BG colour index 0 **and** block rows 240..255 (all index 0). Block SHA-256
    frame 2100 `0055c44ef2c09bdd20468fadf190013ebafee75d2f06f0e2286e8a9457e5ea03`;
    frame 2066 `23c167f1f35ea01fea2dcf432c9fef522ab879ed1a69c7070281cace3849fcc2`.
  - offset 32,832: **base block**, 16x8, 4bpp, opaque (no key), 120 B:
    header `0x02`, `log2(w)=4`, `log2(h)=3`, key byte 0, palette offset 8, data
    offset 56, row bytes 8. Palette entry 0 = black `[0,0,0]` (left 8x8 cell),
    entry 1 = universal backdrop `[21,95,217]` (right 8x8 cell). Block SHA-256
    `804dff70bcc5c36bd9fb4fbe78afcf9f4825fc4ff0e3763c6f79c6abca6c63da`
    (same for all frames).
  - offset 32,960: **base quad vertices**, 96 B (2 quads = 4 triangles; black
    full 256x256 + backdrop 256x240 rect). SHA-256
    `3e92ea1ec41fc7c4101eb20b0b24f3863e8680c429d1f17034d253c33b353041`
    (same for all frames).
  - offset 33,056: **BG quad vertices**, 48 B (1 quad = 2 triangles, full
    256x256, UV 0..4096 Q12.4). SHA-256
    `e70b38bd7064d2f4eb0539cd3ad7cffd41eaae2c34836851f542c99e56c6c0bc`
    (same for all frames).
- **Bank 1**:
  - offset 0: **sprite atlas block**, 64x64, 4bpp, color key **index 0**,
    2,104 B: header `0x82`, `log2(w)=6`, `log2(h)=6`, key byte 0, palette
    offset 8, data offset 56, row bytes 32. Palette entry 0 = magenta key
    `[255,0,255]`; entries 1..5 = 5 opaque sprite colours sorted by packed RGB
    (`[51,53,0]`, `[181,49,32]`, `[234,158,34]`, `[254,196,234]`,
    `[255,254,255]`); entries 6..15 black. 8x8 cells packed row-major:
    39 cells used at frame 2100 (block SHA-256
    `88f1835b771db087410ee6388a0f507a7915e39c9d77c1c831971c7dbb5e83e7`),
    41 cells at frame 2066
    (`2693ec3493f9faf08825b97eb1de78b0366032f3e89f12ed41d2533079d53028`);
    unused cells are all key 0. Duplicate cells share slots (frame 3048 has
    38 drawn sprites in 36 cells; 3069 has 45 in 45).
  - offset 2,112 (16-byte aligned): **sprite quad vertices**, 48 B per quad
    (frame 2100: 39 quads = 1,872 B, SHA-256
    `0a19b8fa88d8fe3119516c6697907d2ced7bb8c40dfafe433b7d358407d42437`;
    frame 2066: 41 quads = 1,968 B, SHA-256
    `919c4d829d614d67ecd95658ef58f706093f452cb9cd25f7e04939b70c7ed82f`).
    Frame 2100 bank 1 footprint 3,984 B (declared 3,983 because the final zero
    byte is trimmed by BSROM); frame 2066 footprint 4,080 B (declared 4,079).
- Vertex format: x/y signed 16-bit Q7 (128 = 1 px), u/v signed 16-bit Q12.4
  (16 = 1 texel). Each sprite quad is 8x8 screen pixels clipped to x 0..255 /
  y 0..239, UVs spanning the canonical unflipped atlas cell (uv direction
  reversed for flips; these frames have no flips). Sprite draw lists are
  ordered by **descending OAM index** within each priority layer so lower OAM
  indices overwrite higher indices in painter order.

---

## 4. Draw plan, compositing and generated Bscript

### 4.1 Layered draw list

The static frame uses **3 `TEXPOLY` calls** (all existing opcodes; no engine
change):

| Call | Layer | Bank | texAddr | Triangles | Quads | Vertex RAM | Source bank offset |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | base fill | 0 | 32832 | 4 | 2 | 4096 (`VBASE`) | 32960 |
| 2 | behind-BG sprites | 1 | 0 | 78 (2100) / 82 (2066) | 39 / 41 | 4240 (`VSPR`) | 2112 |
| 3 | keyed BG | 0 | 0 | 2 | 1 | 4192 (`VBG`) | 33056 |

- Totals: frame 2100 = **42 quads / 84 triangles / 3 calls**, 2,016 vertex
  bytes; frame 2066 = **44 quads / 88 triangles / 3 calls**, 2,112 vertex
  bytes. No front-sprite call exists in these frames (front list empty).
- Base call quads: (a) opaque black full canvas 0,0..256,256 with UV 0..128
  Q12.4 sampling the left 8x8 black cell; (b) opaque backdrop rect 0,0..256,240
  with UV 128..256 × 0..128 sampling the right 8x8 backdrop cell. The base
  call's 2 quads are triangles 0..3 in order, so the backdrop overwrites the
  black clear inside rows 0..239, while rows 240..255 remain opaque black.
- Sprite call: all behind-priority covered sprites in descending OAM order
  (one 8x8 quad each for 8x8 mode; 8x16 sprites would emit two 8x8 quads per
  sprite; chunks capped at 127 quads / 254 triangles per call).
- BG call: one keyed full-screen quad; transparent BG texels leave the base
  and behind sprites underneath untouched.
- Future front-priority sprites (none here) would be drawn after the BG call
  in descending OAM order.

### 4.2 RAM layout, vertex loading and binary size

- `RAMH16(384)` = 12,288 bytes. Vertex tables copied once with `ROMB` +
  `IPT16`: bank 0's base+BG vertices (144 B) at `32960 -> VBASE = 4096`
  (`VBASE` 4096..4191, `VBG` 4192..4239); bank 1's sprite vertices
  (1,872 B at frame 2100 / 1,968 B at frame 2066) at `2112 -> VSPR = 4240`.
  RAM end: **6,112 B** (2100) / **6,208 B** (2066), well inside 12,288 B.
- Generated script (914 B, LF endings), frame 2100 as emitted:

```text
oclk(1)
fps16(60)
ramh16(384)
var VBASE:u16 = 4096u16
var VBG:u16 = 4192u16
var VSPR:u16 = 4240u16
romb(0)
ipt16(32960u16, VBASE, 144u16)
romb(1)
ipt16(2112u16, VSPR, 1872u16)
loc:frame
romb(0)
texpoly(4, VBASE, 32832u16, 0)
romb(1)
texpoly(78, VSPR, 0u16, 0)
romb(0)
texpoly(2, VBG, 0u16, 0)
syn()
jmp(to:frame)
```

  Frame 2066 differs only in `ipt16(..., 1968u16)` and
  `texpoly(82, VSPR, 0u16, 0)`.
- Compiled binary: **95 bytes (760 bits)** (`#binary-code`), assembly listing
  400 chars, compiler errors empty.
- Opcodes used: `oclk`, `fps16`, `ramh16`, `var`, `romb`, `ipt16`, `texpoly`,
  `syn`, `jmp` — all pre-existing; `loc:frame` is a label.

### 4.3 Priority, transparency and bottom rows

- **Behind-BG priority** is the central difference from the title. NES
  compositing rule: a behind-priority sprite pixel is visible only where the
  BG colour index is 0 (transparent), otherwise the opaque BG wins. The
  generated draw order reproduces this exactly:

  1. base fill paints opaque black over all 256x256, then opaque backdrop
     (blue `$11`) only over rows 0..239;
  2. behind-BG sprites, keyed on sprite colour index 0, paint over the base
     (visible over the backdrop where BG will be transparent);
  3. the keyed BG block draws only non-key texels (NES BG colour index ≠ 0),
     so it overwrites behind sprites wherever BG is opaque — covering the 18
     hidden pixels at 2100 and 275 at 2066 — and leaves the blue backdrop and
     behind sprites visible wherever BG colour index is 0;
  4. the front sprite call (empty in these frames) would draw on top last.
- All key indices are 0; key palette entry is magenta `[255,0,255]` as an
  obvious placeholder and is never visible because keyed texels are skipped by
  `TEXPOLY`. Opaque black pixels use non-key palette entries so they overwrite
  rather than become transparent.
- **Bottom rows 240..255**: the black full-canvas base quad clears them to
  opaque black every frame; the backdrop quad ends at y=240, the keyed BG block
  has key index 0 in rows 240..255, and all sprite quads are clipped to
  y <= 240. Rows 240..255 are therefore exact black on every frame and after
  repeated reset/execute even on a persistent canvas.
- Pure-JS twin `reconstructGlassJoeFromAssets(banks, manifest)` executes the
  same ordered layered calls with the engine's nearest-texel sampling
  (`floor(u)&mask`, key skip, later opaque overwrite). It reproduces the
  reference frame with **0 mismatched pixels** and bottom rows all black for
  both 2100 and 2066 (and 3048/3069).

---

## 5. Verification results

### 5.1 Offline (reference vs software decoder vs baked assets)

- Frame 2100 reference: SHA-256
  `e7983f7613e66b95118e5e1634ffd83d6d8aeadaa1c0fca37b1d87cca9d2ca15`,
  56,508 non-blank pixels; frame 2066:
  `f5a9c81bd64d6115ac4d65044295f85ae004d149ffa816fefccd2b53790c7b41`,
  56,470 non-blank; both match locked `glass_joe` scenario goldens.
- Software PPU/MMC2 reconstruction: **0 mismatches**, max channel delta **0**,
  bbox `null`, identical SHA-256 for 2100, 2066, 3048 and 3069.
- Exported BSROM + manifest pure-JS reconstruction for 2100 and 2066:
  **0 mismatches** across 256x240, max channel delta **0**, bottom rows 240..255
  non-black pixels **0**; 256x256 canvas SHA-256 frame 2100
  `4dd2fe003516ad5db99f49813fdf3992cd38e9fa66fafe4b7d790e545fea123e`,
  frame 2066 `3fcf776a713c62c48169ea0304984e8dc3b97faa519c48d99ddd82ee863dc085`.
- Asset reconstruction from **parsed BSROM** (after `parseBsrom`) + JSON-round
  tripped manifest: 0 mismatches for both frames; behind-BG pixels over opaque
  BG verified to equal the BG colour (not overwritten by sprites).
- Frame 3048/3069 offline extraction (`--assets-only`) also reports software
  and asset reconstruction mismatches 0, bottomRowsBad 0 (BSROM hashes
  `d1a76060f14e6d6a...` / `8e6ab1a312b7ac75...`, scripts
  `ec295666d1455d3c...` / `b96f9f2b4bc60b6c...`).

### 5.2 Live Bssembler (isolated headless Chrome, shared harness)

Two consecutive full live runs of `node tools/punchout/glass-joe-prototype.mjs`
into `punchout-assets/proto/glass-joe/` (frame 2100) and two into
`punchout-assets/proto/glass-joe/frame-2066/` (`--frame 2066`) all reported
pixel-exact matches. Final-code run metrics:

| Metric | 2100 run 1 | 2100 run 2 | 2066 run 1 | 2066 run 2 |
| --- | --- | --- | --- | --- |
| Live pixel mismatches (256x240 top) | **0** | **0** | **0** | **0** |
| Max channel delta | **0** | **0** | **0** | **0** |
| Mismatch bounding box | `null` | `null` | `null` | `null` |
| Non-black pixels rows 240..255 | **0** | **0** | **0** | **0** |
| Live top-frame SHA-256 | matches reference | same | matches reference | same |
| Logical 256x256 RGBA hash | `4537db47...fb58bb75` | same | `593ff24d...ed41a00` | same |
| 256x256 canvas RGB SHA-256 | `4dd2fe00...fea123e` | same | `3fcf776a...63dc085` | same |
| Repeat reset+execute identical | true (2/2) | true (2/2) | true (2/2) | true (2/2) |
| Repeat mismatches | 0 | 0 | 0 | 0 |
| Scale / canvas internal size | 1 / 256x256 | 1 / 256x256 | 1 / 256x256 | 1 / 256x256 |
| FPS avg (`#screen-fps`) | 57.9 | 57.9 | 59.4 | 59.4 |
| FPS min / max (saved run 2) | 53 / 60 | 53 / 60 | 58 / 60 | 58 / 60 |
| Sample window / estimated frames | 2513 ms / 146 | 2512 ms / 145 | 2514 ms / 149 | 2512 ms / 149 |
| CDP task ms/frame | 1.781 | 1.815 | 1.770 | 1.676 |
| CDP script ms/frame | 1.125 | 1.126 | 1.114 | 1.049 |
| Console errors / dialogs | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Runtime state | RUNNING, `JMP` | same | RUNNING, `JMP` | same |
| Active element after blur | `BODY#` | `BODY#` | `BODY#` | `BODY#` |
| Compiler errors / binary | empty / 95 B (760 bits) | same | empty / 95 B (760 bits) | same |

Earlier live runs before a manifest-only deduplication change also measured
60.6 / 59.4 FPS (2100) and 60.6 / 57.9 FPS (2066) with task time
1.70-1.80 ms/frame; headless timer jitter accounts for the min/max spread.

Additional live checks:

- `--scale 2 --sample-ms 1500` live run on frame 2100: canvas internal size
  512x512 (`scale 2x`), **0 mismatches**, max delta 0, bottom rows 0 non-black,
  repeat identical, logical hash identical to scale 1
  (`4537db47...fb58bb75`), FPS avg 59.0 (min 58 / max 60), CDP task
  2.023 ms/frame, script 1.265 ms/frame, estFrames 89 over 1507 ms, 0 console
  errors.
- Determinism: repeated offline extractions are byte-identical (reference RGB,
  decoded RGB, BSROM text, script, manifest, bank bytes). Two live CLI
  invocations per frame produced byte-identical `glass-joe.bsrom`,
  `glass-joe.bs`, `manifest.json`, `glass-joe-reference.png`,
  `glass-joe-live.png`, `glass-joe-diff.png` and `glass-joe-comparison.png`
  (verified by SHA-256 comparisons across runs for both frames). Live
  verification itself also resets/executes twice and requires byte-identical
  logical canvas output.
- Cleanup: after live runs there were no `bssembler-live-*` temp profile
  directories and no headless Chrome processes using `bssembler-live-`; the
  local server on `127.0.0.1:8000` was only read (HTTP 200), never restarted or
  stopped.

---

## 6. Reproduction commands

```powershell
# full live verification, frame 2100 default (writes punchout-assets/proto/glass-joe/*)
node tools/punchout/glass-joe-prototype.mjs

# live verification frame 2066 (writes punchout-assets/proto/glass-joe/frame-2066/*)
node tools/punchout/glass-joe-prototype.mjs --frame 2066

# same with explicit output directory
node tools/punchout/glass-joe-prototype.mjs --frame 2066 --out punchout-assets/proto/glass-joe/frame-2066

# offline only (no Chrome): assets + manifest + results
node tools/punchout/glass-joe-prototype.mjs --assets-only
node tools/punchout/glass-joe-prototype.mjs --frame 2066 --assets-only --out punchout-assets/proto/glass-joe/frame-2066
node tools/punchout/glass-joe-prototype.mjs --frame 3048 --assets-only --out punchout-assets/proto/glass-joe/frame-3048

# alternate scale / sample window
node tools/punchout/glass-joe-prototype.mjs --scale 2 --sample-ms 1500 --out punchout-assets/proto/glass-joe/scale2-check

# headless test (real ROM extraction, decoder, composition, blocks, script, manifest, CLI; no Chrome)
node tests/punchout-glass-joe-prototype-test.mjs
# -> punchout-glass-joe-prototype: 414 checks passed, 0 failed (about 17-19 s)

node --check tools/punchout/glass-joe-prototype.mjs
node --check tests/punchout-glass-joe-prototype-test.mjs
```

CLI flags: `--frame N` (default 2100; any completed frame >= 2 works),
`--out DIR` (default `punchout-assets/proto/glass-joe` for frame 2100,
`punchout-assets/proto/glass-joe/frame-<N>` otherwise), `--url URL`, `--scale N`
(1..8, default 1), `--assets-only`, `--no-live`, `--live`, `--sample-ms N`
(default 2500), `--json`, `--help`.

Outputs per directory: `glass-joe.bsrom`, `glass-joe.bs`, `manifest.json`,
`glass-joe-reference.png`, plus on live runs `results.json`,
`glass-joe-live.png`, `glass-joe-diff.png`, `glass-joe-comparison.png`.

Manifest notes: `manifest.json` carries scenario/input timeline metadata, PPU
state, palette RGB tables, layer statistics, composition measurements, block
headers/palettes/hashes, coordinate draw lists (screen rects/UVs/OAM metadata),
draw-plan call descriptors and offline reconstruction results; it contains no
pixel dumps or ROM image data.

---

## 7. Reusable module API

`tools/punchout/glass-joe-prototype.mjs` exports:

- `captureGlassJoeFrameState(rom, frame, {scenarioName})` — real controller
  timeline replay + start-of-PPU-frame state/writes/DMA/reference RGB capture.
- `analyzeGlassJoeFrame(snapshot, decoded, rom, {writes, dmaEvents})` —
  composition analysis (palette/colour counts, sprite/OAM/priority/flip/cell
  stats, layer counts, split write effect).
- `buildBaseAsset`, `buildBgKeyedAsset`, `buildSpriteAsset` — reusable layer
  baking for the base fill, keyed BG block and keyed/split-priority sprite
  atlas; `buildGlassJoeScript` generates the layered existing-opcode Bscript.
- `buildGlassJoeAssetData({rom, frame})` — full extraction -> decode ->
  verification -> baking -> manifest/BSROM/script pipeline.
- `reconstructGlassJoeFromAssets(banks, manifest)` — pure-JS twin of the
  layered `TEXPOLY` draw plan for offline verification and tests.
- `runLiveVerification`, `writeGlassJoeAssets`, `buildOfflineChecks`,
  `buildOfflineResults`, `parseArgs`, `main` — live harness verification,
  file writing, checks/results schema and CLI.

The later dynamic Glass Joe prototype can reuse the frame capture, composition
analysis, keyed BG/sprite/atlas baking, layered reconstruction and manifest
schema, replacing only the fixed draw lists with per-frame OAM/scroll-driven
vertex generation.

---

## 8. Files

- `tools/punchout/glass-joe-prototype.mjs` — extraction, composition analysis,
  layered asset baking, BSROM/script generation, reconstruction, live
  verification, CLI.
- `tests/punchout-glass-joe-prototype-test.mjs` — 414 headless checks
  (real-ROM deterministic extraction at 2100 and 2066, real controller
  timeline, software decoder exactness, composition/palette/priority/split
  checks, BSROM block headers/palettes/key indices/dimensions/bank fit,
  vertex/draw-list/order checks, layered reconstruction equals reference,
  generated script opcodes/coordinates, manifest/results schema, file export,
  CLI `--assets-only`/`--help`/bad args).
- `punchout-assets/proto/glass-joe/` (git-ignored) — default frame 2100
  outputs, `frame-2066/`, `frame-3048/`, `frame-3069/`, `scale2-check/`.
- `MD/game/PUNCHOUT_STAGE3_GLASS_JOE_PROTOTYPE.md` — this document.

---

## 9. Limitations and remaining work before the Path A / Path B gate

### 9.1 Limitations of this prototype

- **Static single frame per output.** Each BSROM bakes one completed frame's
  BG pixels, split scroll result, sprite positions/cells and palette. There is
  no animation, HUD timer update, score update, palette fade/flash handling
  beyond what is already in the captured pixels, or Glass Joe/Little Mac pose
  sequence.
- **Extraction-time split/scroll/CHR resolution.** MMC2 latch switches (16-18
  per frame) and the scanline-94 scroll split are resolved by the software
  decoder into final screen-space pixels. Runtime scrolling, per-scanline
  splits, CHR-bank latch animation and dynamic nametable updates are not
  performed by the generated program.
- **Scene coverage of live paths.** The live frames exercise 8x8 sprites, zero
  flips, all-behind-BG priority, no front-priority sprites, no greyscale, no
  emphasis, no left-8 clipping, no sprite overflow, no visible OAM DMA and
  3 `TEXPOLY` calls. The decoder/atlas support 8x16 sprites, flips and
  front-priority lists (code paths present, offline-unit-ready), but no live
  Glass Joe frame exercises them here. Other opponents/animations will have
  more/different cells and colours.
- **Palette/atlas capacity.** One 4bpp block allows 15 opaque colours + key;
  these frames use 7 BG + 5 sprite colours and 39-45 cells (one 64x64 atlas).
  Denser scenes, palette variants/flashes or >15 sprite colours would require
  multiple palette-variant blocks/atlases or banks; the baker currently throws
  a clear error rather than silently quantising, and only one sprite atlas is
  supported.
- **Priority mixing caveat.** The layered order (behind sprites -> BG -> front
  sprites) matches NES for sprites vs BG and for same-priority overlaps
  (descending OAM painter order). If a future frame has a lower-OAM
  behind-priority sprite overlapping a higher-OAM front-priority sprite over
  transparent BG, drawing all front sprites after the BG would let the higher
  OAM front sprite win incorrectly; these frames have no front sprites. Dynamic
  frames need per-pixel/per-scanline ordering or priority-aware layering.
- **Performance scope.** Measurements are headless Chrome via CDP at scales 1
  and 2 with a 2.5 s (1.5 s scale-2) sample; no windowed Chrome/GPU variance,
  jank histogram, gameplay-load budget or worst-case sprite count benchmark is
  included. FPS averages were 57.9-60.6 with occasional min 53 in headless
  sampling; task time ~1.7-2.0 ms/frame.
- **Fire-and-forget static loop.** The script copies fixed vertices once and
  redraws the same 3 calls every `SYN`; it has no input (`BTN`), logic,
  animation, audio or per-frame RAM vertex rebuild. Binary is only 95 B and
  12,288 B RAM because nothing dynamic is present yet.

### 9.2 What dynamic animation / HUD / 60 Hz gameplay still requires

1. **Dynamic sprite composition and vertex generation.** Per-frame NES OAM
   (`$0200-$02FF`) or scene animation tables must drive per-frame sprite quad
   vertex construction in Bscript: a runtime OAM→atlas-cell mapper, flip-aware
   UVs/clipping, descending-OAM ordering, front vs behind list split, and
   double-buffered RAM vertex tables. Multi-frame animation atlases (across
   poses/states and CHR latch banks) will exceed one 64x64 atlas and may need
   multiple atlases/banks (and possibly >127-quad multi-call chunking, already
   supported by the layout).
2. **Runtime BG scrolling / split handling.** The arena uses base nametable 1,
   X scroll 176, and a sprite-0-driven scanline-94 split whose X changes
   frame-by-frame (176 vs 170 in 2066). Static baking resolves this once; real
   gameplay needs per-frame BG rendering that changes window/UV offsets or
   redraws strip quads at the split line, or a precomputed strip table, without
   exceeding the frame budget. Vertical mirroring/nametable arithmetic and
   dynamic HUD tile updates must match.
3. **HUD and text updates.** The scoreboard/clock/crowd region is BG tile art
   in the top 94 scanlines. Dynamic timer/score digits require either updated
   BG strip quads/blocks per frame or a runtime tile-style HUD renderer;
   `TXT`/`TXT16` canvas fonts do not match NES tiles.
4. **Battle logic, input, AI, audio and timing.** Full 60 Hz gameplay needs
   button polling (`BTN` with real key events), Little Mac/Glass Joe state
   machines, hit reactions, AI, health/timer state, and audio scheduling in the
   existing 60 Hz `FCLK` loop — all unproven here.
5. **Dynamic priority and palette effects.** Flash frames (`3069` palette
   flash), fades, referee/KO overlays, mixed front/behind sprite overlap and
   worst-case sprite counts need concrete handling and tests.
6. **Full runtime budget.** Measure windowed Chrome, worst-case quads/calls,
   bank switches, RAM/binary/register budget and jank histograms with all of
   the above active. Path B additions are only justified if a concrete dynamic
   requirement (e.g. runtime scissor/mask, dynamic palette, or per-scanline
   layer ordering) cannot be met within 60 Hz using existing opcodes.

### 9.3 Path A / Path B statement

**Existing Bssembler opcodes suffice for these static Glass Joe frames**
(2100 and 2066 live at 0 pixel mismatches, 60 Hz target, 3 `TEXPOLY` calls,
95 B binary, 12 KiB RAM; 3048/3069 offline exact). The layered keyed BG/base/
behind-sprite draw plan reproduces NES behind-BG compositing, the mid-frame
scroll split and black bottom rows without any engine change. This narrows the
Path A/B question to dynamic gameplay: if per-frame OAM→vertex generation,
runtime scrolling/split strips, HUD updates and the full logic/audio loop fit
within the 60 Hz budget using these same opcodes, Path A remains viable; any
capability that cannot (runtime masking, dynamic palettes, per-scanline layer
ordering, or excessive per-frame vertex work) becomes the concrete input for a
minimal appended Path B engine addition with its own tests and live proof.
