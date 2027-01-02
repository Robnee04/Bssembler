# Punch-Out Stage 3 — Real-Art Title Screen Prototype

Status: **Stage 3 real-art prototype (2027-01-02), title screen only.** The
captured NES title frame is extracted from the deterministic reference harness
and rendered pixel-exactly in live Bssembler by a generated Bscript program
using only existing opcodes (`ROMB`, `IPT16`, `TEXPOLY`, `SYN`, `JMP`). No
Bssembler engine or compiler source was changed. Generated assets and captures
live under git-ignored `punchout-assets/proto/title/`; this document and
`tools/punchout/title-prototype.mjs` + `tests/punchout-title-prototype-test.mjs`
carry only tooling, measurements, hashes and small palette/coordinate metadata.

This is **not** the Path A vs Path B gate decision. It proves that existing
`TEXPOLY` + paletted blocks can reproduce the captured real-art title frame at
60 FPS with zero pixel mismatches; the Glass Joe real-art scene, dynamic
sprites, scrolling/splits and gameplay-budget performance still have to be
proven before the gate can close.

---

## 1. Goal and scope

The prototype answers three narrow questions:

1. Can the authentic title screen be extracted from the real ROM's PPU state
   (including MMC2 CHR bank latches) and reconstructed in software to match the
   reference harness RGB frame for all 256x240 pixels?
2. Can that frame be encoded as ordinary BSROM 1 texture blocks + an existing-
   opcode Bscript program, with black canvas rows 240..255 preserved?
3. Does live Bssembler (isolated headless Chrome via `tools/lib/live-harness.mjs`)
   match the reference frame pixel-for-pixel at 60 FPS, deterministically, with
   no console errors?

Out of scope: gameplay logic, input, audio, HUD updates, Glass Joe, dynamic
sprites/animation, interactive scrolling, and any engine change.

---

## 2. Extraction method and PPU mapping

### 2.1 Boot and frame ownership

`tools/punchout/title-prototype.mjs` boots the frozen Rev 1 ROM with
`tools/punchout/refnes/nes.mjs` (`traceApu: false`) from cold reset. It follows
the reference capture convention: **completed frame N** is the framebuffer
after N `stepFrame()` calls, which is rendered during PPU frame `N-1`. The
default N = 240 therefore captures PPU frame 239; `--frame 208` captures PPU
frame 207 and yields the same stable title (same SHA-256, same BSROM/script).

The authentic state is snapshotted at the exact moment PPU frame 239 starts
(scanline 0, dot 0, before any visible pixel is rendered), by observing the PPU
dot tick that crosses into the frame. Captured state:

- `PPUCTRL = 0x90` (NMI enabled; BG pattern table `$1000`; 8x8 sprites;
  sprite pattern table `$0000`; base nametable 0).
- `PPUMASK = 0x1E` (background + sprites + both left-8 columns enabled;
  greyscale and colour emphasis off).
- Scroll: `v = t = 0x0009`, `fineX = 0` → nametable 0, coarse X = 9 (72 pixels
  horizontal scroll), coarse Y = 0, fine Y = 0.
- Active mirroring: **vertical** (MMC2 register state; 2 KiB nametable RAM).
- Palette RAM `$3F00-$3F1F` (raw bytes, hex):
  `0f 0f 0f 0f 0f 0f 02 12 0f 21 1a 3a 0f 30 22 07 00 07 17 0f 00 3a 1a 27 00 0f 0f 0f 00 0f 0f 0f`.
  Universal backdrop is NES `$0F` (black). BG palettes use `$02/$12`,
  `$21/$1A/$3A`, `$30/$22/$07`; sprite palettes use `$07/$17/$0F` and
  `$3A/$1A/$27`.
- Full 2 KiB VRAM (all 2,048 bytes nonzero), full 256-byte OAM (55 entries with
  Y < 240), and the prepared line-0 sprite list carried by the PPU from
  pre-render (no sprites are visible on line 0; this keeps the decoder exact at
  the frame boundary).
- MMC2 state: CHR bank `0FD = 4`, `0FE = 8`, `1FD = 0`, `1FE = 7`; latches at
  frame start `latch0 = $FD`, `latch1 = $FE`; PRG bank 12. The selected 4 KiB
  CHR pattern tables are dumped from the reference ROM and their SHA-256
  hashes recorded in the manifest (`chrBank0FD`, `chrBank0FE`, `chrBank1FD`,
  `chrBank1FE`); pixel fetch paths read through the reference CHR ROM.
- Visible-frame trace: CPU writes to PPU registers and OAM DMA events while
  scanlines 0..239 are active. For the title this trace is **empty**
  (0 register writes, 0 DMA); all animation-visible latch changes are internal
  PPU pattern fetches, not CPU writes.

### 2.2 Why MMC2 latches matter for the title

Punch-Out uses MMC2's tile `$FD`/`$FE` CHR latch switching as part of normal
rendering. The title frame is not a single static CHR bank:

- BG fetches come from pattern table `$1000` through `latch1`, alternating
  between CHR bank 0 (`$FD`) and bank 7 (`$FE`). During the title frame the
  decoder observes **34 latch switches** (7680 BG tile fetches); rows such as
  176..183 and 192..199 switch mid-scanline at tile `$FD`/`$FE` fetches.
- Sprites come from pattern table `$0000` through `latch0`, using CHR banks 4
  and 8; OAM entries 2 (tile `$FE`, X=0, Y=0) and 33 (tile `$FD`, X=96, Y=143)
  are all-transparent bank-switch dummy sprites (`ghostBankSwitchSprites = 2`),
  excluded from the baked atlas/draw list.
- A naive "dump pattern table once" decoder would be wrong; the prototype
  models the exact PPU fetch order and latch trigger rules (`$0FD8-$0FDF`,
  `$0FE8-$0FEF`, `$1FD8-$1FDF`, `$1FE8-$1FEF` trigger after the triggering
  byte is returned).

### 2.3 Software PPU reconstruction

`decodePpuFrame(snapshot, rom, {writes, dmaEvents})` is a standalone Node
software decoder of the reference PPU's visible-frame behavior. It runs
scanlines 0..239 and dots 0..340 and reproduces:

- loopy `v`/`t`/`fineX` background fetches, horizontal/vertical increment
  (`coarse Y` wrap at 29/31) and horizontal copy at dot 257;
- nametable mirroring (vertical/horizontal), attribute-byte 2x2-tile quadrant
  palette selection and 16x16 attribute groups;
- MMC2 latch switching during pattern fetches (background and sprite prepare),
  including the line-0 prepared sprite list captured from the PPU state;
- per-scanline sprite evaluation: up to 8 sprites in OAM order, 8x8 and 8x16
  modes, vertical/horizontal flips, palette bits, behind-background priority,
  left-8 clipping, overflow flag approximation;
- compositing rules: first non-transparent sprite in OAM order, then priority
  vs BG, BG colour 0 → universal backdrop, rendering-disabled backdrop path,
  greyscale (`mask & 1`) and optional timed PPU register writes / OAM DMA
  events;
- RGB conversion through the frozen 2C02 palette (`tools/punchout/palette.mjs`).

Title-frame reconstruction facts:

| Item | Value |
| --- | --- |
| Reference frame | 256x240, SHA-256 `f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01` |
| Reference nonblank pixels | 49,286 |
| Software reconstruction mismatches | **0** (max channel delta 0, bbox null, identical SHA-256) |
| BG opaque / visible sprite / backdrop pixels | 47,055 / 2,656 / 11,729 (sum 61,440) |
| BG tile fetches / sprite pattern fetches | 7,680 / 440 |
| MMC2 latch switches during visible frame | 34 |
| Visible PPU register writes / OAM DMA events | 0 / 0 |
| Sprite 0 hit / sprite overflow | false / false |
| BG left-8 clip / sprite left-8 clip observed pixels | 0 / 0 |
| Behind-BG priority pixels (raw / over opaque BG) | 0 / 0 |
| OAM entries with Y < 240 | 55 (53 drawn sprites + 2 transparent bank-switch dummies) |
| Sprite flips | H-flip on OAM 28, 31, 32; no V-flips |
| BG unique colours (incl. black) | 9 (fits one 4bpp palette) |
| Sprite unique opaque colours | 5 (fits 15 opaque + 1 key in 4bpp) |

The decoded layer split is preserved for reuse: `layers.bg` (BG-only master
palette index per pixel), `layers.bgOpaque`, `layers.bgPaletteId`,
`layers.sprite` (candidate sprite master index), `layers.spriteOam`,
`layers.spritePriority`, plus effective screen-oriented per-OAM tile grids in
`spriteGrids`.

### 2.4 Reusable extraction vs title-specific generation

The module deliberately separates reusable NES→layer logic from title asset
generation:

- Reusable: `captureFrameState`, `decodePpuFrame`, `compareRgb`,
  `parseBsrom`/`parseTextureBlock`, `reconstructFromAssets`,
  `compareCanvasToReference`, `runLiveVerification`.
- Layer baking: `buildBgAsset(decoded)` / `buildSpriteAsset(decoded, snapshot)`
  (currently internal to `buildTitleAssetData`) convert decoded layers into
  4bpp blocks, canonical sprite cells, atlases and a quad draw list. `reconstructFromAssets`
  is the pure-JS twin of the `TEXPOLY` draw plan and is used by tests.
- Title-specific: `buildTitleAssetData` chooses the 2-call static draw plan,
  places vertices in banks 0/1, and `buildTitleScript` emits the title `.bs`
  program.

What a Glass Joe scene will additionally require is listed in section 7.

---

## 3. Exported assets, ROM layout and draw plan

Generated deterministically under git-ignored `punchout-assets/proto/title/`:

| File | Size | SHA-256 |
| --- | --- | --- |
| `title.bsrom` | 50,781 B text | `2e896a052be77bde547c43bcf4221ff525abf1bfcedaa06b2b79ad9a8746f63a` |
| `title.bs` | 688 B | `7e027b02351d39231dc0ff379a74287fa7c74ea73bc1d883fa36ee03fb6a750d` |
| `manifest.json` | 46,721 B | `9ea15af6ddd3932ee2d99905ed07d389e1d2b68579951c7059f137bf1a533bb8` |
| `title-reference.png` | 256x240 RGBA | `fa30edd8b6f28e5478a4afd19076f552637e19ad72689d795437c0c43257c89e` |

Live runs additionally write `results.json`, `title-live.png` (256x256),
`title-diff.png` (256x256) and `title-comparison.png` (768x256: reference,
live, diff panels; red = mismatched pixel, orange = non-black bottom row).

### 3.1 BSROM 1 banks

Both banks fit comfortably inside the 64 KiB bank limit.

- **Bank 0** (footprint 32,872 B; declared `BANK 0 32872`):
  - offset 0: BG block, 256x256, 4bpp, opaque (no key), 32,824 B:
    header `0x02`, `log2(w)=8`, `log2(h)=8`, key byte 0, palette offset 8,
    data offset 56, row bytes 128, data 32,768 B. 16 palette entries; entry 0
    is `[0,0,0]` and entries 1..8 are the 8 non-black BG colours sorted by
    packed RGB (`[12,147,0]`, `[20,18,167]`, `[66,64,255]`, `[86,29,0]`,
    `[100,176,255]`, `[146,144,255]`, `[189,244,171]`, `[255,254,255]`);
    entries 9..15 are black. Rows 240..255 use palette index 0.
    Block SHA-256 `39d6f7bed4ddb0be178100effa196a32ed03742350e36f2df4fc90b1d131ff59`.
  - offset 32,824: BG quad vertices, 48 B (6 vertices = 2 triangles).
- **Bank 1** (footprint 4,656 B; declared `BANK 1 4655` because the trailing
  zero byte of the last vertex is trimmed by BSROM; bank memory beyond the
  declared length is zero):
  - offset 0: sprite atlas block, **64x64**, 4bpp, key index **0**, 2,104 B:
    header `0x82`, `log2(w)=6`, `log2(h)=6`, key byte 0, palette offset 8,
    data offset 56, row bytes 32, data 2,048 B. Block SHA-256
    `9845d23b739e22d247030031e9a76b0dbf82622349b0e019517046e3c5461509`.
    Palette entry 0 is the magenta
    key placeholder `[255,0,255]` (never visible); entries 1..5 are the 5
    opaque sprite colours sorted by packed RGB (`[0,0,0]`, `[12,147,0]`,
    `[86,29,0]`, `[153,78,0]`, `[189,244,171]`); entries 6..15 are black.
  - 8x8 cells packed row-major, 8x8 = 64 cell capacity, 50 unique cells used
    from 53 non-empty sprites (duplicate tile patterns share cells); cells
    50..63 are all key index 0.
  - offset 2,112 (16-byte aligned after the block): sprite quad vertices,
    2,544 B = 53 quads x 6 vertices x 8 B.
- Vertex format: x/y signed 16-bit Q7 (128 = 1 px), u/v signed 16-bit Q12.4
  (16 = 1 texel). BG quad = full 256x256 with x/y `0..32767`, UV `0..4096`
  (same full-screen geometry as `render-bench.mjs`). Each sprite quad = 8x8
  screen pixels, UVs spanning 8 texels (128 Q12.4 units), with canonical
  unflipped atlas cells and UV direction swapped for the 3 H-flipped sprites.

### 3.2 Draw list, opcodes and triangle counts

- Total: **54 quads, 108 triangles, 2 `TEXPOLY` calls per frame**:
  1. BG call: 2 triangles, 1 opaque full-screen quad (bank 0, tex offset 0).
  2. Sprite call: 106 triangles, 53 keyed 8x8 quads (bank 1, tex offset 0),
     ordered by **descending OAM index** so lower OAM indices overwrite higher
     indices in painter order (NES lower-OAM priority).
- Vertex tables are copied into RAM once at startup via `ROMB` + `IPT16`
  (`VBG = 4096`, `VSPR = 4144`, end 6,688 B; `RAMH16(384)` = 12,288 B).
- The loop redraws the title into the persistent canvas every `SYN` tick; the
  opaque BG quad covers all 256x256 pixels (including black rows 240..255), so
  no explicit clear is required and sprite quads never extend past y=239.
- Generated `.bs` (compiled binary 77 bytes, 616 bits):
  `OCLK(1)`, `FPS16(60)`, `RAMH16(384)`, `ROMB(0)`, `IPT16(32824, VBG, 48)`,
  `ROMB(1)`, `IPT16(2112, VSPR, 2544)`, then `loc:frame`:
  `ROMB(0)`, `TEXPOLY(2, VBG, 0, 0)`, `ROMB(1)`,
  `TEXPOLY(106, VSPR, 0, 0)`, `SYN()`, `JMP(frame)`.
- If a future frame needs more than 255 triangles, `buildTitleAssetData`
  already chunks sprite quads into 127-quad (254-triangle) calls, preserving
  order. Title uses a single sprite call.

### 3.3 NES priority and transparency handling

- The title frame has **zero** behind-background visible sprite pixels and zero
  sprite pixels over opaque BG with priority set; all 53 drawn sprites are
  front-priority. The sprite atlas uses a single binary color key (index 0) for
  transparent texels, matching `TEXPOLY`'s only transparency mode.
- Opaque black sprite pixels (NES `$0F`) map to a non-key palette index
  (index 1), so they overwrite the BG rather than becoming transparent.
- All sprite quads are drawn after the opaque BG quad in descending OAM index
  order. On overlap, the lower OAM index is drawn last and wins, matching the
  PPU's first-opaque-sprite-in-OAM-order selection for front sprites.
- The decoder explicitly measures `behindBgRawPixels`,
  `behindBgHiddenPixels` (behind-priority sprite over opaque BG, where naive
  "sprites after BG" would be wrong) and `behindBgOverBackdropPixels`. The
  asset builder records `behindBgOverOpaquePixels` in the manifest and notes
  when a fallback is needed. For the title it is 0.
- For a future scene with behind-priority sprites, a static frame can be
  handled with layered blocks (opaque backdrop fill; behind-priority sprite
  layer clipped to BG-transparent pixels; BG block keyed so BG colour-index-0
  pixels are transparent; then front sprites), but dynamic behind-priority
  sprites crossing BG boundaries need a real stencil/mask strategy or an engine
  extension; this is a Glass Joe/gameplay item (section 7).

---

## 4. Exact pixel-match results

### 4.1 Offline (reference vs software reconstruction vs baked assets)

- Reference harness frame 240: SHA-256
  `f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01`,
  49,286 nonblank pixels, 256x240.
- Software PPU/MMC2 reconstruction: **0 mismatched pixels**, max channel delta
  **0**, mismatch bbox `null`, identical SHA-256.
- Exported BSROM + manifest pure-JS reconstruction (`reconstructFromAssets`):
  **0 mismatched pixels** across 256x240, max channel delta **0**, bottom
  rows 240..255 non-black pixels **0**; 256x256 canvas RGB SHA-256
  `37687a3e5d5a960eb753232b9343a4e664b09ec9997c8b9fa032bf6901c54288`.
- Frame 208 extraction produces the same reference RGB, BSROM and `.bs` as
  frame 240 (title stable after frame 208; frame 240 reference is the stable
  title frame).

### 4.2 Live Bssembler (isolated headless Chrome, shared harness)

Two consecutive full live runs of `node tools/punchout/title-prototype.mjs`
into `punchout-assets/proto/title/` both reported:

| Metric | Run 1 | Run 2 |
| --- | --- | --- |
| Live pixel mismatches (256x240 top) | **0** | **0** |
| Max channel delta | **0** | **0** |
| Mismatch bounding box | `null` | `null` |
| Non-black pixels in rows 240..255 | **0** | **0** |
| Live top-frame SHA-256 | `f7ccfd...f5d01` (matches reference) | same |
| Live 256x256 canvas RGB SHA-256 | `37687a3e...1c54288` | same |
| Live logical RGBA hash | `546a6682c90d233d7f2ad5ee8c57af5b192477f6f24427be12b68dc40135951a` | same |
| Repeat reset+execute canvas identical | true (2/2) | true (2/2) |
| Repeat mismatches | 0 | 0 |
| Scale / canvas internal size | 1 / 256x256 | 1 / 256x256 |
| FPS avg / min / max (`#screen-fps`) | 59.7 / 59 / 60 | 59.7 / 59 / 60 |
| Sample window / estimated frames | 2510 ms / 150 | 2512 ms / 150 |
| CDP task ms/frame | 0.868 | 0.928 |
| CDP script ms/frame | 0.419 | 0.447 |
| Console errors / dialogs | 0 / 0 | 0 / 0 |
| Runtime state | RUNNING, `JMP`, RAM 384, bank 1, cursor 74, popup visible | same |
| Active element after blur | `BODY#` | `BODY#` |
| Compiler errors / binary | empty / 77 B (616 bits) | same |
| Generated assets byte-identical | `title.bsrom`, `title.bs`, `manifest.json`, `title-reference.png`, `title-live.png` identical across runs | verified |

Additional spot checks:

- `--scale 2` live run: 0 mismatches, bottom rows 0 non-black, repeat
  identical, FPS avg 60.75 over a 1,003 ms window, CDP task 0.892 ms/frame,
  0 console errors.
- `--assets-only` twice: `title.bsrom` SHA-256 `2e896a05...746f63a`, `title.bs`
  SHA-256 `7e027b02...a750d`, `manifest.json` SHA-256 `9ea15af6...533bb8`,
  `title-reference.png` SHA-256 `fa30edd8...57c89e` are byte-identical.
- Live harness cleanup: no `bssembler-live-*` temp profile directories and no
  headless Chrome processes using `bssembler-live-` remain; the local server on
  `127.0.0.1:8000` was only read, never restarted.

### 4.3 Determinism and repeatability

- The reference boot, PPU snapshot, software decode, baked blocks, BSROM text,
  `.bs` source and manifest are deterministic for the same ROM and `--frame`.
- Live verification resets/executes twice inside one harness session and
  requires byte-identical logical canvas output; both live CLI invocations ran
  that internal repeat and matched each other.
- The manifest carries small metadata only (PPU registers, palette RAM/values,
  block headers/palettes, quad coordinates, hashes, counts); pixel data lives
  only in git-ignored generated outputs.

---

## 5. Live verification behaviour

`runLiveVerification` uses `openLiveHarness({url})` (temporary-profile Chrome,
CDP) and:

1. backs up `localStorage`, uploads `title.bsrom` through `#rom-file`;
2. sets canvas scale via the `#scale-up`/`#scale-down` controls and checks the
   internal canvas is `256*scale` square;
3. compiles/runs `title.bs` through the page (`#bscript-compile-v2`,
   `#emulate-execute`), checks `#compiler-errors` is empty;
4. waits for a stable running canvas (three consecutive identical 256x256
   logical reads, blurring the active element so it is `BODY#`);
5. samples `#screen-fps` and CDP `Performance.getMetrics` for `--sample-ms`
   (default 2,500 ms) and reports avg/min/max FPS + script/task ms/frame;
6. compares the logical 256x256 RGBA canvas (nearest-neighbour downscale from
   any scale) against the reference 256x240 RGB frame and requires rows 240..255
   to be pure black;
7. performs the internal repeat via `#emulate-execute` and compares the second
   canvas byte-for-byte and against the reference;
8. writes `results.json`, `title-live.png`, `title-diff.png` and
   `title-comparison.png`, stops the emulator, restores `localStorage`, and
   closes the isolated browser in `finally`.

`--assets-only` and `--no-live` skip steps 1..8 (offline extraction, baking,
software/asset reconstruction and checks still run; `results.json` records
`live.ran: false` and a reason). Any live mismatch, bottom-row error, repeat
difference, console error/dialog or compile error exits nonzero
(`failed-checks`, or `blocked` if Chrome/page launch fails).

---

## 6. Reproduction commands

```powershell
# full live verification (writes punchout-assets/proto/title/* and results.json)
node tools/punchout/title-prototype.mjs

# offline only (no Chrome); deterministic assets + manifest + offline results
node tools/punchout/title-prototype.mjs --assets-only

# alternate stable title frame / custom output / different canvas scale
node tools/punchout/title-prototype.mjs --frame 208 --out punchout-assets/proto/title-208
node tools/punchout/title-prototype.mjs --no-live --out punchout-assets/proto/title-offline
node tools/punchout/title-prototype.mjs --scale 2 --sample-ms 1500

# headless test (real ROM extraction, decoder, assets, script, schemas; no Chrome)
node tests/punchout-title-prototype-test.mjs
# -> punchout-title-prototype: 260 checks passed, 0 failed (about 1.5 s)

node --check tools/punchout/title-prototype.mjs
node --check tests/punchout-title-prototype-test.mjs
```

CLI flags: `--out DIR`, `--frame N` (default 240), `--url URL`, `--scale N`
(1..8, default 1), `--assets-only`, `--no-live`, `--live`, `--sample-ms N`,
`--json`, `--help`.

Generated files in `punchout-assets/proto/title/`: `title.bsrom`, `title.bs`,
`manifest.json`, `title-reference.png`, and after a live run `results.json`,
`title-live.png`, `title-diff.png`, `title-comparison.png`.

---

## 7. Limitations and remaining work before the Path A / Path B gate

### 7.1 Limitations of this prototype

- **Static single frame.** The title is stable from frame 208 until later
  animation (reference captures change at frame 596 and beyond, using MMC2 CHR
  swaps/updated OAM). The prototype bakes one static frame; it does not animate.
- **Baked CHR state.** MMC2 latch switching (34 switches) is resolved at
  extraction time into the 256x240 BG block and per-sprite canonical cells.
  There is no runtime palette/CHR cycling in Bssembler.
- **Palette capacity.** One 4bpp block allows 16 BG colours (including black)
  and 15 opaque sprite colours + one key. Title uses 9 BG colours and 5 sprite
  colours; denser scenes can overflow and need multiple blocks/banks or palette
  variants. The reference 2C02 palette is still provisional/uncalibrated.
- **Priority coverage.** No behind-BG sprite pixels occur in the title, so
  only the front-sprite descending-OAM painter order is exercised live.
  `decodePpuFrame` supports 8x16 sprites, clipping, greyscale, timed register
  writes and OAM DMA events, but the title exercises only 8x8, no clipping, no
  greyscale, and zero visible writes; 8x16 and split paths need real-scene
  tests.
- **Dynamic updates.** The generated script copies fixed vertices once and
  redraws the same 108 triangles every `SYN` tick; no per-frame OAM/vertex
  rebuild, logic, input (`BTN`) polling or audio scheduling is included.
- **Performance scope.** Measurements are headless Chrome via CDP at scales
  1 and 2, with a 2.5 s sample; no windowed Chrome, GPU variance, jank
  histogram, gameplay-load or worst-case sprite count benchmark is included.
- **Title-specific assets.** The two-bank layout and `.bs` generator are
  tailored to this static 54-quad frame. The decoder/layer split is reusable,
  but Glass Joe asset packing/script generation still needs its own layout
  driver.

### 7.2 What a Glass Joe scene will additionally require

1. **Multiple nametables / scrolling / scroll splits.** Glass Joe's arena and
   HUD use different scroll positions and likely sprite-0-hit scroll splits
   (the ROM's NMI path has a sprite-0 split scroll routine). The decoder
   already consumes traced PPU register writes with scanline/dot timing, but
   the static baker collapses everything into one 256x256 BG image. Dynamic
   scrolling needs either per-nametable BG blocks with UV offset/quad windows,
   or a per-scanline split plan (multiple clipped BG quads), plus verification
   of horizontal/vertical nametable crossing and mid-frame `$2005/$2006/$2000`
   writes.
2. **Dynamic sprites and animation.** Glass Joe opponents/player/referee/HUD
   use OAM updates each frame, many frames of character animation, 8x8/8x16
   sprites, flips, palettes and possibly sprite overflow. That requires a
   per-frame sprite composer/vertex generator in Bscript (or precomputed
   animation atlases/frame descriptor tables), CHR-bank-aware atlas packing
   for all animation tiles (not just one frame), dynamic RAM vertex buffers,
   and clipped quads that never draw into rows 240..255.
3. **Priority and layering.** If Glass Joe or later arenas put sprites behind
   BG (ropes, ring aprons, crowd overlays), the static single-key block scheme
   is insufficient for dynamic sprites: the prototype detects those pixels and
   documents the layered alternative; the gate needs a concrete tested strategy
   (keyed BG holes + backdrop fill + behind layer before BG + front layer, or
   a minimal engine addition such as a stencil/mask or multi-layer draw).
4. **Palette dynamics and capacity.** Palette fades/updates during gameplay and
   16-colour block limits need handling (multiple palette-variant blocks or
   precomputed fade palettes), including checking BG+sprite unique colour
   counts per scene/frame.
5. **Full runtime budget.** A real 60 Hz loop with BTN polling, game
   state/AI/animation tables, HUD updates, audio scheduling, RAM/binary/register
   budgets (title is only 77 B binary / 6,688 B vertex RAM), sprite counts over
   127 quads (multi-call chunking), and worst-case opponent scenes. Measure
   frame time/jitter in windowed Chrome as well as headless.
6. **GLASS JOE static proof first.** Extract and pixel-match a real Glass Joe
   arena/static frame (and a representative gameplay frame with composed
   sprites/HUD), then scale to animated gameplay frames. Stage 2 capture
   calibration for Glass Joe scenarios is still pending from other workstreams.

### 7.3 Path A / Path B statement

This title prototype **supports Path A (existing opcodes)** for static
real-art screens: `ROMB`/`IPT16` vertex loading plus two `TEXPOLY` calls render
the authentic title frame at the 60 Hz target with large per-frame headroom and
zero pixel mismatches, black bottom rows and deterministic repeats. It does
**not** close the Path A/B gate by itself. Before deciding, the project still
needs a real-art Glass Joe scene and representative dynamic gameplay frame with
pixel-exact rendering, handling of scrolling/splits, dynamic/8x16 sprites,
behind-BG priority (if present), palette capacity/fades, HUD updates and the
full 60 Hz logic/input/audio frame budget under worst-case sprite counts. Any
capability that cannot be met with existing opcodes becomes the concrete input
for a minimal appended Path B engine addition with its own tests and live proof.

---

## 8. Files

- `tools/punchout/title-prototype.mjs` — extraction, software PPU/MMC2
  decoder, layer baking, BSROM/block/vertex encoders, title `.bs` generator,
  offline/live verification, CLI.
- `tests/punchout-title-prototype-test.mjs` — 260 headless checks (real-ROM
  deterministic repeat, frame 208/240 title, decoder match, BSROM block headers/
  palettes/key indices/bank fit, layer-to-RGB reconstruction, script contents,
  manifest/results schema, file export and CLI `--assets-only`/`--help`/bad
  args).
- `punchout-assets/proto/title/` (git-ignored) — generated BSROM, script,
  manifest, reference/live/diff/comparison PNGs, `results.json`.
- `MD/game/PUNCHOUT_STAGE3_TITLE_PROTOTYPE.md` — this document.
