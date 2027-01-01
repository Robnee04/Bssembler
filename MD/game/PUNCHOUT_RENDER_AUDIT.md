# Punch-Out Stage 3 — Bssembler Render/Runtime Capability Audit (pre-work)

Status: **Stage 3 pre-work synthetic benchmark (2027-01-02)**. This is a
capability audit and a disposable probe, not the final Punch-Out renderer and
not a Path A/B decision. No Bssembler engine, compiler, or other project files
were changed. Measurements live in `punchout-assets/bench/results.json`
(git-ignored); generated probe sources/BSROM live beside it.

## 1. Verified Bssembler limits relevant to Punch-Out

### Display and canvas
- Screen is a persistent **256 x 256, 24-bit RGB Canvas2D** framebuffer; `CLB`
  clears it explicitly and Reset/Execute does not clear pixels
  (`src/pages/documentation.html:198-202`, `:380`, `:399`, `:1751`;
  `AGENTS.md:180-186`).
- Display scale is 1-8; the backing canvas is `256*scale` square and
  `drawTexPoly` scales its blit by the current scale
  (`index.html:490-499`, `src/engine/emulator.js:309-314`, `:4361-4388`).
  There is no native 256x240 mode: Punch-Out must render rows 0..239 and keep
  rows 240..255 black every frame.
- Changing scale clears/resizes the canvas (`documentation.html:399`), so
  scale changes require a redraw.
- One drawing color is active at a time for 2D primitives (`RGB` arbitrary
  24-bit, `COL` 16 fixed entries); `TEXPOLY` does not use `screenColor`
  (`documentation.html:380-404`, `:2093-2114`).
- Text `TXT`/`TXT16` uses Canvas2D fonts selected by `FONT` (0-5), composites
  glyph ink without erasing the cell, and is not an NES 8x8 tile loader
  (`AGENTS.md:183-185`, `documentation.html:1924-1962`). HUD/timer text needs
  explicit repaint/clearing or a baked texture/atlas approach.

### TEXPOLY texture blocks and calls
- `texpoly(triCount, vertexAddr, texAddr, shade)` draws textured triangles
  from the **active ROM bank** selected by `ROMB`; vertices are 8-byte records
  in RAM: signed 16-bit LE x/y Q7 (128 = 1 px), signed 16-bit LE Q12.4 u/v
  (16 = 1 texel). UVs wrap by bitmask; geometry is affine (no perspective
  divide); either winding accepted (`documentation.html:456-460`, `:2093-2119`;
  `src/engine/emulator.js:169-244`).
- `triCount` is a byte, **1-255 triangles per call**; a quad is 2 triangles
  (48 bytes). `TEXPOLY` reads vertices sequentially from `vertexAddr`
  (`src/engine/emulator.js:82-94`, `:188-244`).
- Block header is 8 bytes at `texAddr` in the active bank: byte 0 mode in
  bits 0-1 (`0`=1bpp/2 colors, `1`=2bpp/4, `2`=4bpp/16, `3`=8bpp/256) plus
  bit 7 = color-key transparency enable; byte 1/2 log2(width)/log2(height)
  (1-8); byte 3 = key palette index; bytes 4-7 = LE paletteOffset/dataOffset
  relative to block start. Palette = 2/4/16/256 RGB triples. Pixel rows are
  byte-aligned, row-major, MSB-first (4bpp: 2 texels/byte, high nibble left;
  8bpp: 1 byte/texel) (`documentation.html:462`, `:2095-2112`;
  `src/engine/emulator.js:76-150`).
- A block **must fit entirely in one 64 KiB ROM bank**; header/size checks are
  enforced in `getTexPolyTexture` (`src/engine/emulator.js:114-145`).
  Complete block sizes: 1bpp 8,206 B; 2bpp 16,404 B; 4bpp 32,824 B;
  8bpp 65,800 B (`documentation.html:462`). A full 256x256 **8bpp** block does
  NOT fit one 64 KiB bank (65,800 > 65,536), and a full 4bpp 256x256 block
  leaves only 32,712 B in its bank (not enough for a second full-size 4bpp
  block). Smaller 8bpp atlases can fit (e.g. 256x128 = 33,544 B).
- Color key is binary transparency: texels with `idx == alphaKey` are
  discarded (no blend, no depth write); `shade` is a byte clamped to 0-7 and
  multiplies palette RGB by `[256,220,184,150,118,88,62,42]/256`
  (`src/engine/emulator.js:28`, `:126`, `:153-167`, `:299-300`;
  `documentation.html:2111-2113`).
- Decoded blocks are cached per bank+offset; re-importing ROM or runtime
  `XPT16` writes clear the cache (`src/engine/emulator.js:96-151`, `:411-501`).
- `drawTexPoly` clears an offscreen 256x256 scratch over the union bounding
  box, rasterizes triangles in vertex order, then blits the union bbox to
  `#screen` with nearest scaling. Within one call, later triangles overwrite
  earlier non-key pixels; each separate call does its own scratch clear and
  blit (`src/engine/emulator.js:247-315`). This makes batched multi-sprite
  calls draw-order-correct within one texture block, while many calls pay
  per-call clear/blit overhead and have smaller bboxes.

### ROM, BSROM, bank packing
- ROM is **256 banks x 64 KiB = 16 MiB**, selected by `ROMB` 0-255; reset
  selects bank 0; `IPT16`/`XPT16` wrap inside the active 64 KiB bank. ROM
  contents survive reset/execute (`src/engine/emulator.js:368-384`, `:1324`;
  `documentation.html:814`, `:838-844`).
- `BSROM 1` is sparse text: header line, `BANK <n> <length>` followed by
  base64 lines; omitted banks import as zero; import replaces the whole ROM
  and clears texture caches (`src/engine/emulator.js:411-501`;
  `documentation.html:823-844`).
- The probe loaded `bench.bsrom` with bank 0 = BG block (32,824 B at offset 0)
  and bank 1 = 128x128 4bpp atlas (8,248 B at offset 0).

### RAM and registers
- Default RAM is **4,096 bytes** (128 rows x 32 B/row); `RAMH16` grows/shifts
  to at most **65,536 bytes** (2048 rows), preserving existing bytes when
  growing. Compiled binary is loaded at RAM address 0
  (`src/engine/emulator.js:503-509`, `:816-823`; `documentation.html:2468-2480`).
- The VM has **256 8-bit registers**; `u16` pairs consume two adjacent
  registers and numeric literals are allocated to compiler-managed constant
  registers too. Exhaustion throws `No registries remaining`
  (`src/compiler/codegen.js:344-399`; `documentation.html:198`, `:250-252`).
- Probe binaries compiled to 322-1,435 bytes and used `ramh16(384)` = 12,288 B
  RAM: vertices at 4,096..10,191, motion state at 10,240, static BG vertices
  at 11,840. Register pressure was tiny (loops with ~20 byte vars + ~15 u16
  pairs).

### Timing, frame loop, execution model
- `FPS16(rate)` sets render target: 0 = `requestAnimationFrame`, 1-360 =
  deadline-scheduled timer. `#screen-fps` is updated once per second from
  actual rendered frames (`src/engine/emulator.js:780-813`, `:1279-1300`,
  `:2106-2109`; `documentation.html:2453-2465`). Our probes use
  `FPS16(60)`.
- `SYN` sets `toSync` and returns; the next `render()` tick calls
  `nextExecute(1)` to resume at the instruction after `SYN`. This is the
  60 Hz logic pacing mechanism (`src/engine/emulator.js:1296-1299`,
  `:1713-1718`; `documentation.html:1963-1977`).
- Overclocked execution (`OCLK(1)`, used by `examples/texpoly_demo.bs`) runs
  instructions in wall-clock slices until `SYN` or slice expiry; the slice is
  ~12-14 ms at a target FPS (~75% of frame interval). If frame work exceeds
  the slice, continuation is deferred and FPS drops
  (`src/engine/emulator.js:1421-1438`, `:1440-1452`, `:2320-2325`).
  With overclocking off, one instruction runs
  per timer step, so a real 60 Hz Punch-Out loop must set `oclk(1)` or
  account for that model.

### Input and BTN key codes
- `BTN keycode target` reads `keys[event.which]` where window `keydown`/`keyup`
  listeners write 1/0 using **Windows virtual-key codes**; the popup must be
  focused and key events are ignored while a form control has focus
  (`src/engine/emulator.js:1647-1651`, `:4288-4315`;
  `documentation.html:2269-2281`; `tools/lib/live-harness.mjs:312-344`).
- Plan default NES mapping uses VK codes: D-pad arrows 37/38/39/40, A = Z
  (90), B = X (88), Start = Enter (13), Select = Right Shift (16). Caveat:
  `event.which` reports generic Shift (16) for both left and right Shift, so
  BTN cannot distinguish them (`MD/game/PUNCHOUT_PLAN.md:163-170`). State
  polling should read once per 60 Hz tick; live tests must use real key events
  through the harness (`tools/lib/live-harness.mjs:576-618`).

## 2. Measured synthetic benchmark

Probe assets (deterministically generated under `punchout-assets/bench/`):
- `bench.bsrom`: bank 0 = 256x256 4bpp BG block (32,824 B; 16-color palette
  grouped into four 3-color NES-like sub-palettes + backdrop/extras; rows
  240..255 black); bank 1 = 128x128 4bpp sprite atlas (8,248 B; 16 cells of
  32x32; index 0 color-key transparent; 15 opaque colors; cell 0 has a known
  solid square for pixel checks; cells are asymmetric for flip testing).
- `probe_*.bs`: `OCLK(1)`, `FPS16(60)`, `RAMH16(384)`, background quad plus 0
  to 126 animated 32x32 texturised quads (bouncing positions, 16-cell atlas
  cells with UV-swapped flips on col/row >= 2) and a fixed probe quad at
  `(200,8)-(232,40)`. Tiers use either one batched sprite `TEXPOLY` call
  (`triCount` up to 254 for the sprite call) or one `TEXPOLY` call per sprite.
  `OUT(1)` every 60 SYN frames gives a DOM-visible logic-frame marker.
- Live run: `tools/lib/live-harness.mjs` isolated headless Chrome
  (`C:\Program Files\Google\Chrome\Application\chrome.exe`), page
  `http://127.0.0.1:8000/index.html`; each tier ran to 540 logic frames
  (9 markers), sampled `#screen-fps` for 4.5 s, and captured/decoded the
  logical 256x256 canvas. `ms/frame` is CDP `TaskDuration` delta / estimated
  rendered frames over the sample window (includes engine render/Vm/UI work,
  not a pure TEXPOLY timer).
- All 21 runs passed pixel checks and ran at the FPS16(60) target at scales
  1, 2, and 4.

All 21 runs (7 tiers x scales 1/2/4) measured FPS avg/min = **60/60**, 540
frames, pixel checks **ok**; table lists FPS and CDP task ms/frame per scale.
`Tris` includes the 2-tri background; 126-sprite batch uses a 254-tri sprite
call (<=255); `Quads` includes the static probe quad for sprite tiers.

| Tier | Sprites | Quads | Tris | Calls | FPS s1 | ms/f s1 | FPS s2 | ms/f s2 | FPS s4 | ms/f s4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| bg_only | 0 | 0 | 2 | 1 | 60/60 | 0.843 | 60/60 | 0.826 | 60/60 | 0.822 |
| bg_s20_batch | 20 | 21 | 44 | 2 | 60/60 | 1.025 | 60/60 | 1.020 | 60/60 | 0.978 |
| bg_s48_batch | 48 | 49 | 100 | 2 | 60/60 | 1.238 | 60/60 | 1.271 | 60/60 | 1.122 |
| bg_s64_batch | 64 | 65 | 132 | 2 | 60/60 | 1.388 | 60/60 | 1.384 | 60/60 | 1.273 |
| bg_s48_persprite | 48 | 49 | 100 | 50 | 60/60 | 1.570 | 60/60 | 1.571 | 60/60 | 1.647 |
| bg_s64_persprite | 64 | 65 | 132 | 66 | 60/60 | 1.823 | 60/60 | 1.585 | 60/60 | 1.875 |
| bg_s126_batch | 126 | 127 | 256 | 2 | 60/60 | 1.788 | 60/60 | 1.652 | 60/60 | 1.813 |

Pixel sanity (checked in every run at all three scales): all 4,096 pixels in
rows 240..255 are RGB `0,0,0`; four background probe pixels match generated
palette colors exactly; the fixed sprite center `(216,24)` is `254,110,204`;
the color-key transparent corner `(202,10)` shows the background color
`146,144,255` (not magenta key); lit fraction = 0.9375 (240/256 rows, as
expected); at least 18 distinct colors visible. Hash/check details are in
`results.json` (`pixel.checks`).

## 3. Risks and limitations of this measurement

- **Synthetic scope:** proves TEXPOLY/Canvas can sustain 60 Hz for a
  256x240-style BG plus 64/126 keyed, flipped, moving quads in headless Chrome
  (~1-2 ms/frame measured task time); does **not** prove pixel-matching, real
  asset complexity, or Path A for the actual game.
- **Block/call overhead:** all sprites shared one 128x128 atlas in one bank
  and BG was one 256x256 4bpp block. Multiple BG atlases, palette variants, or
  split sprite banks add `ROMB` switches and more `TEXPOLY` clear/blit calls.
  Per-call cost was visible (48-64 per-sprite calls ≈ 0.3-0.5 ms/frame more
  than batched calls) but still small.
- **Palette limits:** one 4bpp block has one 16-color palette, not four
  hardware tile palettes. Our probe packed four 3-color NES-like groups into
  index ranges; real Punch-Out scene palettes must fit 16 colors or use
  separate blocks/banks. Full 256x256 8bpp cannot fit one bank; shade is
  uniform per call (0-7), with no blending/gradient alpha.
- **Draw order/overdraw:** batched triangles preserve order within a call;
  separate calls each clear/blit their union bbox. Large overlapping
  characters/referee/crowd increase fill cost and need real OAM-order tests;
  color-key holes are binary and ordering mistakes change pixels.
- **HUD/text and timing:** canvas fonts will not match NES glyph tiles;
  Stage 3 must pick/verify baked HUD glyphs/atlas quads or `TXCOL` + explicit
  erase. Readings are headless Chrome via CDP; windowed Chrome, other GPUs,
  audio, real AI/logic, and jank histograms are not measured. The probe sets
  `OCLK(1)`; `#screen-fps` is integer 1 s output and `ms/frame` is CDP task
  time, not a TEXPOLY-only or worst-case timer.
- **ROM/RAM budget:** probe binaries were 322-1,435 B, RAM use 12,288 B;
  real code/tables and register pressure (256 cap) need measurement on the
  Stage 3 prototype. 4bpp blocks consume ~32.8 KiB of a 64 KiB bank, so
  background/atlas/palette-variant bank packing remains a Stage 4 item.

## 4. Input to the Stage 3 gate (not a final path decision)

Synthetic evidence favors trying **Path A** first: existing `TEXPOLY` +
`RGB`/`RECT` can draw a 256x240 frame with black bottom rows, 4bpp paletted
background, keyed/flipped quads, batched or per-sprite calls, and hold
`FPS16(60)` at scales 1/2/4 with large apparent headroom. It does not justify
closing Path B. Before the Stage 3 gate is green the live prototype must prove:
1. **Pixel fidelity:** extracted Glass Joe arena + composed sprite/OAM frames
   + HUD match Stage 2 reference pixel-for-pixel in 256x240 at scales 1-4,
   including flips, key transparency, overlap order, black rows 240..255.
2. **Palette/asset mapping:** verify scenes fit 4bpp 16-color blocks (or
   multi-block/bank variants); test palette changes and required PPU effects.
3. **Full runtime budget:** measure the real 60 Hz loop with BTN input polling,
   game state/AI/animation tables, HUD updates, and audio scheduling,
   including worst-case opponent scenes; re-measure in windowed Chrome and
   inspect frame-time jitter.
4. **Pipeline choices:** verify batched vs per-sprite order/counts, bank
   switches, atlas sizes (including limited 8bpp), ROM bank packing, and
   `RAMH16`/binary/register budgets.
5. **HUD/text and clearing:** pick and verify a pixel-exact HUD/text and
   clear/redraw strategy, including `CLB`/text erase behavior.

If any fail 60 FPS or cannot represent required NES pixels/effects, that
failure becomes the concrete input for a minimal appended Path B engine
addition with its own tests and live verification.

## 5. Reproduction
```powershell
node tools/punchout/render-bench.mjs --assets-only   # assets, no browser
node tools/punchout/render-bench.mjs                  # full live benchmark
node tools/punchout/render-bench.mjs --tiers bg_s64_batch --scales 1 --sample-ms 2000
```
Outputs: `punchout-assets/bench/bench.bsrom`, `probe_*.bs`,
`bench_manifest.json`, `results.json`. If no browser is available the script
still generates assets, records a `blocked` result with reproduction
commands, and exits nonzero; it launches/closes only its own isolated browser
and never stops the local web server.
