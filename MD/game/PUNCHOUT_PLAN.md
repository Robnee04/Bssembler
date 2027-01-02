# Punch-Out!! NES -> Bssembler — Implementation Plan

Status: **Stages 0-4 complete (2027-01-02); Path A (existing opcodes), no
Bssembler engine changes and no game port code yet.** Stage 1's extraction
toolkit, disassembler, static/dynamic data-format docs, audio format
extraction, and `$AED4` dispatch recovery are complete. The Stage 2 reference
harness has scripted boot/title/menu/Glass Joe traces through the KO/loss
screen (frames 2034-5400) with locked provisional harness-v1 goldens and a
dynamic trace catalog; trusted external calibration and remaining opponent
scenarios stay tracked as Stage 2 follow-ups. Stage 3 proves pixel-exact
real-art title, static Glass Joe frames, and full dynamic Glass Joe playback
(3367 contiguous frames, 31 live checkpoints, 0 mismatches) at 60 FPS using
existing `TEXPOLY`/ROM/RAM opcodes, with frozen ROM/RAM budgets. Stage 4 adds
the deterministic production importer (`punchout.bsrom`: 68 banks = frozen
Glass Joe 0-46 + seven static screens 47-67), all seven static screens
pixel-exact live at 60+ FPS, and a 1409-check headless import test. Stage 5
(playable Glass Joe bout) is next. This document fixes the source baseline,
conventions, stage order, deliverables, and exit gates for porting *Mike
Tyson's Punch-Out!!* (NES, Rev 1) to Bssembler/Bscript.

Source ROM:
`J:/thesloppening/Mike tyson punchout/Mike Tyson's Punch-Out!! (Japan, USA) (En) (Rev 1).nes`

Related prior-project examples for structure and verification conventions:
- [Bob-omb Battlefield plan](BOBOMB_BATTLEFIELD_PLAN.md)
- [Bob-omb data format spec](BOBOMB_DATA_FORMAT.md)
- [SM64 course slices](../../MD/game/SM64_COURSE_SLICES.md)
- [Test & Capture Lab guide](../tooling/TEST_LAB.md)

---

## Progress checklist

- [x] Stage 0 — Source audit, scope, conventions, and staged plan (this document)
- [x] Stage 1 — ROM analysis toolkit and static asset extraction (toolkit, bank audit, CHR sheets/manifest, disasm, deterministic `extract-punchout.mjs` + 71-file manifest, static+dynamic `PUNCHOUT_DATA_FORMAT.md`, audio format extraction, `$AED4` dispatch recovery closing the disasm conflict/coverage gap, and Glass Joe gameplay trace catalog complete; deeper `$C113`/`$BC03` script opcode details remain as implementation needs arise)
- [ ] Stage 2 — Reference NES capture harness (dynamic oracle) (CPU, PPU, MMC2, APU trace, system bus/controller/DMA, frame capture, save/load state, scenario runner with boot/title/menu/Glass Joe traces through first exchange and KO/loss, state-dump/dynamic-table tools, audio extractor, gameplay trace catalog, and calibration comparator implemented; trusted external calibration, remaining opponent scenarios/signature mechanics, and full win-path Glass Joe trace pending)
- [x] Stage 3 — Bssembler rendering/runtime foundation and 60 FPS decision gate (synthetic benchmark, real-art title, static Glass Joe frame 2100/2066, and full dynamic Glass Joe 2034-5400 playback all pixel-exact live; 31/31 checkpoints, 0 mismatches, 60 FPS with ~15 ms headroom, 47 ROM banks/36.8 KB RAM; **Path A selected** — no engine changes; ROM/RAM layout frozen)
- [x] Stage 4 — Production asset importer and static screen renderer (`tools/punchout/static-screens.mjs` + `import-punchout.mjs`: deterministic 68-bank `punchout.bsrom` + manifest with frozen Glass Joe banks 0-46 byte-identical to Stage 3 and seven static screens on banks 47-67; title, opening card, ring quote, profile card, arena intro, fight arena/HUD, loss screen all offline 0 mismatch and live pixel-exact at 60+ FPS; package determinism, 1409-check headless test, CLI + live verification)
- [ ] Stage 5 — First playable vertical slice: complete Glass Joe bout
- [ ] Stage 6 — General fight framework and all 14 bouts / 11 unique opponents
- [ ] Stage 7 — Full game flow, menus, attract/demo, ending
- [ ] Stage 8 — Music, SFX, and voice/DMC audio integration
- [ ] Stage 9 — Hardening, regression/live verification, docs, and packaging

---

## Implementation snapshot (2027-01-02)

- **Tooling** under `tools/punchout/`: Stage 1 `rom.mjs` (frozen identity/MMC2
  map), `palette.mjs`, `rom-info.mjs`, `disasm6502.mjs` / `disasm-cli.mjs`,
  `png.mjs`, `chr.mjs` / `extract-chr.mjs`, `rom-scan.mjs`,
  `extract-punchout.mjs`, `dispatch-recovery.mjs`; dynamic/format tools
  `state-dump.mjs`, `dynamic-tables.mjs`, `audio-format.mjs`,
  `gameplay-capture.mjs`; prototype tools `render-bench.mjs`,
  `title-prototype.mjs`, `glass-joe-prototype.mjs`, `glass-joe-dynamic.mjs`,
  `static-screens.mjs`, `import-punchout.mjs`;
  reference harness `refnes/{cpu6502,mmc2,ppu2c02,apu-trace,nes,capture,scenario,calibrate}.mjs`.
  18 standalone tests under `tests/punchout-*.mjs` are registered in
  `tools/run-all-tests.js`.
- **Extraction**: `node tools/punchout/extract-punchout.mjs` regenerates 71
  outputs + `punchout-assets/manifest.json` byte-identically (CHR 32 banks /
  8,192 slots / 7,292 unique tiles; original fixed disassembly 6,123
  instructions, 786 labels, 1,425 xrefs; dispatch recovery recovers +753
  instructions to 6,876 / 954 labels / 1,586 xrefs / 0 conflicts, all 31
  bank-7 slots and bank 6-12 entry points verified). All generated under
  git-ignored `punchout-assets/`.
- **Stage 2 reference harness & traces**: deterministic scenario goldens cover
  boot/title (opening card 208, title 642), menu flow (Start 780, quote 790,
  Glass Joe profile 945, arena intro 1174), and Glass Joe through first
  exchange, KO/loss (frames 2034-5400: markers 2034/2066/2100/3004/3020/3048/
  3069/3096, KO 5057, blackout 5089, loss 5140, "PUSH START!" 5204, 3367-frame
  trace with 1421 unique screens, 171 OAM configs, 300 sprite cells, 13
  palette states, sprite-0 split to 4199). `state-dump`/`dynamic-tables`
  verify boot/fade timing, palettes, OAM, scene records, font/text, nametable
  queue, MMC2 latches, PRNG. `audio-format` decodes 8 DMC entries, bank-6 boot
  DAC player (50,177 matched `$4011` writes), bank 8/15 music/SFX and 32-cue
  catalog, 240-frame APU trace timing. Goldens remain provisional pending
  external trusted calibration.
- **Stage 3 gate (Path A)**: title prototype (2 `TEXPOLY` calls, 0 mismatch);
  static Glass Joe frame 2100/2066 (3 calls, 42-44 quads, 0 mismatch, split +
  behind-BG priority handled); dynamic Glass Joe 2034-5400 playback using
  per-palette 4bpp cell atlases, palette-state blocks, precomputed sprite
  vertex buffers and incremental `IPT16` patch lists: 3367/3367 software frame
  hashes exact, 31/31 live checkpoints pixel-exact at scales 1/2, 60 FPS
  (~1.6-1.7 ms/frame task, ~1.1 ms script, ~15 ms headroom), 47/256 ROM banks
  (1.9 MB footprint), 36.8 KB RAM (`RAMH16(1152)`), binary 1,154 B. Frozen
  layout documented in [PUNCHOUT_STAGE3_GATE.md](PUNCHOUT_STAGE3_GATE.md).
- **Stage 4 importer + static screens**: `tools/punchout/import-punchout.mjs`
  builds deterministic `punchout.bsrom` (68/256 banks, footprint 2,501,952 B,
  declared 1,990,845 B, SHA-256 `494540e0c95c32c888896bacca34dc51d38fab0c7530300383ea11a6fa2ddde9`)
  with frozen Glass Joe banks 0-46 byte-identical to Stage 3 and seven static
  screens on banks 47-67 (opening_card 47-49, title 50-52, ring_quote 53-55,
  profile_card 56-58, arena_intro 59-61, fight_arena 62-64, loss_screen
  65-67). `static-screens.mjs` bakes each scenario frame into palette-slot
  4bpp BG/sprite atlases + base + vertex data with generated Bscript;
  software decode/asset reconstruction 0 mismatches and live Chrome 7/7
  pixel-exact (0 mismatch, bottom rows black, deterministic repeats, 65-68
  FPS, 0 console errors/dialogs), plus dynamic spot checks on combined ROM.
  Headless `tests/punchout-import-test.mjs` passes 1409 checks (~53 s).
  Details in [PUNCHOUT_STAGE4_IMPORTER.md](PUNCHOUT_STAGE4_IMPORTER.md).
- **Docs**: [PUNCHOUT_DATA_FORMAT.md](PUNCHOUT_DATA_FORMAT.md),
  [PUNCHOUT_SCENARIO_TRACES.md](PUNCHOUT_SCENARIO_TRACES.md),
  [PUNCHOUT_GAMEPLAY_TRACES.md](PUNCHOUT_GAMEPLAY_TRACES.md),
  [PUNCHOUT_DISPATCH_RECOVERY.md](PUNCHOUT_DISPATCH_RECOVERY.md),
  [PUNCHOUT_RENDER_AUDIT.md](PUNCHOUT_RENDER_AUDIT.md),
  [PUNCHOUT_STAGE3_TITLE_PROTOTYPE.md](PUNCHOUT_STAGE3_TITLE_PROTOTYPE.md),
  [PUNCHOUT_STAGE3_GLASS_JOE_PROTOTYPE.md](PUNCHOUT_STAGE3_GLASS_JOE_PROTOTYPE.md),
  [PUNCHOUT_STAGE3_GATE.md](PUNCHOUT_STAGE3_GATE.md),
  [PUNCHOUT_STAGE4_IMPORTER.md](PUNCHOUT_STAGE4_IMPORTER.md), and
  [PUNCHOUT_AUDIO_AUDIT.md](PUNCHOUT_AUDIO_AUDIT.md).

Stage order is dependency order, not a calendar estimate. A stage does not
start until the previous stage's exit gate is green, unless a stage is
explicitly split or reordered in a recorded decision.

---

## 1. Verified source baseline (Stage 0)

### 1.1 What is in `J:/thesloppening`

- `Mike tyson punchout/` contains only the supplied NES ROM. It is the complete
  asset and behavior source for this project.
- `sm64-master/` belongs to the previous Bob-omb Battlefield project and is not
  used for Punch-Out.

No decompilation/disassembly tree, graphics dump, or audio rip for Punch-Out is
present locally. Tooling must therefore derive assets and behavior from the
supplied ROM. Public reference material (for example a Punch-Out disassembly or
ROM map) may be used only to cross-check annotations; it must be verified
against this exact ROM, and our tools must not require network access at build
or runtime.

### 1.2 ROM audit

File: `Mike Tyson's Punch-Out!! (Japan, USA) (En) (Rev 1).nes`

| Field | Value |
| --- | --- |
| File size | 262,160 bytes (16-byte header + 128 KiB PRG + 128 KiB CHR) |
| Header bytes | `4E 45 53 1A 08 10 90 08 00 00 00 00 00 00 00 01` |
| Format | iNES / NES 2.0 identifier (`flags7` bits 2-3 = 2), mapper **9** (MMC2) |
| PRG ROM | 128 KiB = 16 x 8 KiB banks |
| CHR ROM | 128 KiB = 32 x 4 KiB banks |
| Header mirroring bit | 0 (horizontal/vertical bit; final behavior also follows MMC2 wiring/writes) |
| Trainer / battery PRG RAM | none |
| Vectors | NMI `$A008`, RESET `$A000`, IRQ `$A000` |
| SHA-1 | `61c3a89eef9dd09790d22a897ae876ceeec944a3` |
| MD5 | `2e3d646eecbcdb6e7da3d0a6edfb325b` |
| SHA-256 | `e1e7ea03309e370240e90ad80815b484e1c537107d8620e2479f8169cf237c8f` |

Mapper 9 facts that shape the whole port:

- PRG `$8000-$9FFF` is one switchable 8 KiB window. The upper 24 KiB
  (`$A000-$FFFF`) is fixed to the last three 8 KiB PRG banks. Bank selects are
  written around `$AFFF`; RESET points at fixed-bank `$A000`.
- CHR is 32 x 4 KiB banks behind four 4 KiB bank registers. MMC2 latches switch
  the `$1000-$1FFF` pair while rendering when the PPU fetches tiles `$FD` /
  `$FE`, which Punch-Out uses to show large animated characters with far more
  tiles than a single 256-tile pattern table holds. An accurate reference
  renderer must model the latch behavior, not just dump CHR contiguously.
- The ROM is mostly 6502 code plus packed scene/tilemap/sprite/animation/audio
  data, not a modern asset container. Formats have to be documented as they are
  discovered.

### 1.3 Current Bssembler capabilities and constraints

- Display: 256 x 256 persistent 24-bit RGB canvas; one drawing color at a time
  (`RGB`/`COL`), primitives (`PNT`, `LFT`, `RECT`, `POLY`, `POLYAT`, `BMP`,
  `TEX16`, `TXT`, `TXT16`, `TXCOL`), and ROM-resident textured triangles
  (`TEXPOLY` with 1/2/4/8 bpp textures, palette in the block, one color-key
  index, affine Q12.4 UVs, bitmask wrap, max 255 triangles per call).
- ROM: 256 banks x 64 KiB (16 MiB), selected by `ROMB` and read with `IPT16`/
  `XPT16`. A `TEXPOLY` block must fit inside one 64 KiB bank. A full 256 x 256
  4 bpp block is 32,824 bytes (fits); a full 256 x 256 8 bpp block is 65,800
  bytes (does **not** fit one bank). A 4 bpp block has a 16-entry palette, so it
  can carry up to 13 distinct NES colors (shared backdrop + 4 three-color
  palettes) or 12 sprite colors + transparent key.
- RAM: default 4,096 bytes, expandable at runtime with `RAMH16` up to 65,536
  bytes. Code/data layout, compiler register pressure (256 registers), and
  binary size need explicit budgeting in Stage 3.
- Timing: `SYN` paces execution to rendered frames; `FPS16(60)` targets 60 Hz.
  NES NTSC is ~60.0988 Hz. Gameplay logic will be written as a fixed 60 Hz tick,
  not as a cycle-accurate 6502/PPU emulation.
- Input: `BTN` reads Windows virtual-key codes for keyboard keys; real keyboard
  events are required for live input tests.
- Audio: 5 synth channels (`WAVE`/`SNDC`, shared `PATCH`/`PTAB` presets) plus 4
  PCM sample voices (`BSMP` IMA ADPCM via `SMPTAB`/`SMP`/`SMPSTOP`), authored
  through Sound Studio and `tools/make-sample-bank.mjs`. The NES APU (2 pulse,
  triangle, noise, DMC) is not cycle-exact on Bssembler; music/SFX/envelopes
  and DMC voice clips need conversion/approximation.
- Rendering: Bssembler has **no native NES PPU tile/sprite layer**, no
  4-color-per-palette hardware, and no 256 x 240 mode. Stage 3 must prove the
  rendering approach at 60 FPS before gameplay work begins.

---

## 2. Scope and frozen conventions

These are the Stage 0 defaults; change them only with an explicit recorded
decision.

### 2.1 Player-facing scope

Target: the complete single-player US Rev 1 game:

- Boot/title, attract/demo behavior present in the ROM, circuit intro/menu
  screens, between-bout flow, game-over/continue, ending/credits.
- All 14 bouts across the Minor, Major, and World Circuits plus Mike Tyson:
  11 unique opponents (Glass Joe, Von Kaiser, Piston Honda, Don Flamenco,
  King Hippo, Great Tiger, Bald Bull, Soda Popinski, Mr. Sandman,
  Super Macho Man, Mike Tyson), including the three rematches
  (Piston Honda, Bald Bull, Don Flamenco).
- Little Mac's full move set, health/stamina, hit reactions, knockdowns,
  referee counts, timers, stars, opponent special mechanics, win/loss results,
  and circuit progression.
- Music, fight jingles, SFX, and voice/DMC clips converted as faithfully as
  Bssembler's synth/PCM hardware allows.

Non-goals:

- A NES emulator or cycle-accurate 6502/PPU/APU inside Bssembler.
- NES glitches, PAL/Japanese releases, PlayChoice variants, cheat devices.
- Shipping the copyrighted ROM or extracted assets in the repository (generate
  them locally from the user-supplied ROM into git-ignored outputs, matching the
  SM64/Bob-omb workflow).
- 2-player play (the game is single-player).

### 2.2 Display and color

- Logical NES frame: 256 x 240. Render rows `0..239` at Bssembler `y = 0..239`;
  rows `240..255` stay black and are excluded from pixel comparisons (or must
  remain cleared at every frame). Record the choice in the data-format doc.
- Use a frozen 64-entry 2C02 NES master-palette -> RGB24 lookup table representing
  the standard NTSC palette used by the reference harness. All extracted
  palettes convert through this one table.
- Render at 60 FPS target (`FPS16(60)` + `SYN`), clear/redraw game view each
  tick, and keep HUD/timing aligned to 60 Hz logic. 30 FPS is **not** accepted
  as a silent fallback; it requires a recorded decision and user approval.

### 2.3 Input mapping (default; remappable in code)

| NES input | Key |
| --- | --- |
| D-pad | Arrow keys |
| A | Z |
| B | X |
| Start | Enter |
| Select | Right Shift |

Input is polled once per 60 Hz logic tick using real keyboard events. Tests use
real key events through the shared live harness; deterministic logic tests can
inject the same key codes.

### 2.4 Coordinate/data conventions

- NES tile/sprite coordinates and packed tables stay in their source form in
  extracted manifests and convert at import/export boundaries. Do not silently
  rescale source coordinates.
- Source ROM offsets in manifests are absolute file offsets **and** bank/window
  addresses (CPU `$8000-$FFFF`, PPU `$0000-$1FFF` CHR bank/index).
- Extracted manifests, PNG reference captures, `.bsrom`, and generated `.bs`
  files live under `punchout-assets/` (git-ignored). Reusable parsers/extractors
  and deterministic tests live under `tools/punchout/` and `tests/`.
- Final game artifacts follow the examples/asset pattern (for example
  `examples/punchout.bs` + git-ignored `examples/punchout.bsrom`), decided and
  registered in Stage 9.

### 2.5 Fidelity bar

- **Visual:** static screens and key gameplay animation frames match reference
  NES captures pixel-for-pixel within the 256 x 240 logical frame, using the
  frozen RGB palette and transparent color-key compositing. Large-character
  sprite composition/ordering and palette assignments match.
- **Behavior:** bout state transitions, input timing windows, hit/stun/KO
  outcomes, opponent patterns, health/stamina, timers, and scores match the
  reference harness for scripted deterministic tests. Exact NES cycle internals
  and sub-frame glitches are out of scope.
- **Audio:** song structure, loop points, tempo, note/pitch/duration data, SFX
  triggers, and voice clip timing match APU register/event traces from the
  reference harness; timbre is approximated within Bssembler's available synth
  and PCM voices.

---

## 3. Architecture direction (to be proven in Stages 1-3)

Preferred rendering path: **existing opcodes only**, using `TEXPOLY` for
precomposed backgrounds and dynamic sprite quads, plus `RGB`/`RECT`/`TXT` for
HUD pieces if needed. Backgrounds with 4 or fewer NES sub-palettes fit a 4 bpp
texture block (<=16 colors); sprites fit a 4 bpp atlas with index 0 as the
transparent color key (<=15 opaque colors, enough for one shared sprite
palette set). Per-scene palette changes can be baked into separate texture
blocks/atlases or handled by sprites. Full-screen 8 bpp blocks do not fit a
64 KiB ROM bank, so 8 bpp is limited to smaller atlases/blocks.

Fallback path (only if Stage 3 measurements show existing opcodes cannot hit
60 FPS or cannot reproduce required frame/scanline effects): add the minimum
engine support needed (for example a 2D tile/sprite or paletted-blit opcode)
with its own plan section, opcode append-only compatibility, unit tests, and
live verification. Do not add engine features speculatively before the
benchmark gate.

This path is attractive because it reuses the `TEXPOLY` palette/color-key/~2x
affine triangle pipeline already used by 3D examples, but it has real risks:
TEXPOLY triangle/vertex overhead per sprite, 255-triangle call limits, sprite
counts/overdraw at 60 FPS, background palette variants, and ROM/RAM budgets.
Stage 3 exists to measure those risks with a real prototype.

---

## 4. Staged plan

### Stage 0 — Source audit, scope, conventions, and staged plan

Deliverables:
- This document (`MD/game/PUNCHOUT_PLAN.md`) and its index entry.
- Frozen ROM identity, display/color/input/fidelity conventions, scope, and
  baseline test/link status.

Exit gate:
- Plan reviewed/accepted; `node tools/check-links.js` green; no engine or game
  code changed yet.

### Stage 1 — ROM analysis toolkit and static asset extraction

Goal: make the ROM's code and data inspectable and produce deterministic
extracted assets/formats before writing the game.

Work:
1. Create reusable Node toolkit under `tools/punchout/` (Node is available;
   Python is not on PATH):
   - iNES/NES 2.0 header parser, ROM identity checks, PRG/CHR bank slicing,
     fixed/switchable PRG window mapping, MMC2 CHR bank/latch model.
   - 6502 disassembler/annotator for PRG banks, with cross-reference and table
     scanning helpers.
2. Identify and document in `MD/game/PUNCHOUT_DATA_FORMAT.md`:
   - reset/NMI/IRQ flow, main loop, PPU update queues, OAM buffers, palette
     buffers, bank-switch routine(s), controller handling;
   - scene/screen tables, nametables/metatiles, tilemap compression if any,
     text/font tables, palette tables, opponent/match tables, animation and
     sprite composition tables, timing/AI lookup data, sound engine + music/SFX
     tables and DMC sample data.
3. Extract static assets to git-ignored `punchout-assets/`:
   - all 32 x 4 KiB CHR banks as indexed tile sheets/PNG contact sheets plus
     deduplicated tile metadata and bank usage map;
   - NES master palette table and per-screen/palette sets;
   - title/menu/arena tilemap compositions and text/font sheets;
   - sprite/character tile sets and animation/OAM composition tables where
     statically identifiable;
   - sound/music/DMC data blobs with addresses and provenance.
4. Write deterministic tests for the parser/extractor and include the manifest
   schema and checksums. Record exact metrics (tile/bank counts, unique tiles,
   screens, opponents, audio assets).

Exit gate:
- `node tools/punchout/extract-punchout.mjs` (name final once) regenerates the
  same manifest/assets byte-for-byte on repeat runs from the supplied ROM.
- Every PRG/CHR bank is accounted for or explicitly marked padding/unused.
- Data-format doc captures enough of the scene/sprite/animation/palette/audio
  formats to drive Stage 4 generation; toolkit tests pass.

### Stage 2 — Reference NES capture harness (dynamic oracle)

Goal: because the source is a ROM rather than a decompilation, build a
deterministic reference NES runtime in Node to capture ground-truth frames,
state transitions, and audio events for the port.

Work:
1. Implement `tools/punchout/refnes/` (self-contained ES modules):
   - 6502 CPU (all official opcodes + needed undocumented behavior found in
     the ROM), cycle/frame stepping, NMI/IRQ;
   - MMC2 mapper 9: PRG window, CHR bank registers, `$FD`/`$FE` latch switching
     during PPU fetches, nametable mirroring, IRQ behavior if used;
   - PPU: 2C02 registers, nametables, attribute tables, 4 BG + 4 sprite
     palettes, 8x8/8x16 sprites, sprite priority/flip/overflow/zero-hit,
     left-column clipping, 256 x 240 RGB output through the frozen palette;
   - controller input injection, deterministic save/load state;
   - trace hooks: CPU PC/registers, RAM snapshots, OAM/nametable/palette dumps,
     CHR bank state, frame hashes, APU register/event log (optional WAV output
     later).
2. Calibrate the harness against trusted reference captures (known-good
   emulator output/screenshots supplied or manually verified once) so we are
   not validating our port against a buggy oracle. Record harness-versioned
   golden hashes.
3. Build scripted capture scenarios in `tools/punchout/refnes-scenarios.mjs`:
   - boot to title/attract loop and menus;
   - all 14 bout intros and arenas;
   - complete Glass Joe bout input script(s) covering win by KO/decision, loss,
     knockdowns, dodging/blocking/punching, timer;
   - each later opponent's signature mechanics and one complete reference
     trace per opponent (use controlled input macros and, only where needed,
     documented dev RAM pokes to reach a scene quickly; gameplay traces must
     use real controller input).
4. Save golden captures under `punchout-assets/reference/` (PNG frames, JSON
   state/OAM/palette dumps, event logs, hashes) and summarize verified behavior
   and timing constants in `PUNCHOUT_DATA_FORMAT.md` or a companion behavior
   notes section.

Exit gate:
- Harness deterministically boots the supplied ROM from reset to a stable
  title frame; repeated runs and save/load-state runs produce identical frame
  hashes.
- Title + Glass Joe arena/character frames are visually calibrated against a
  trusted reference and locked as golden hashes.
- Full Glass Joe scripted fight trace demonstrates health/stamina, hits,
  knockdown/referee count, KO/decision, timer, and win/loss transitions.
- At least the signature mechanics of every opponent are captured or queued
  with a concrete capture scenario.

### Stage 3 — Bssembler rendering/runtime foundation and 60 FPS decision gate

Goal: prove the chosen rendering/runtime design in the real live browser before
building game logic.

Work:
1. Audit Bssembler limits with measurements, not guesses: `TEXPOLY` throughput
   for full-screen backgrounds plus max NES sprite counts, ROM bank packing,
   `RAMH16`/code size/register pressure, keyboard input via `BTN`, `FPS16(60)`
   + `SYN` pacing, and canvas clearing/persistence.
2. Build a disposable live probe in `punchout-assets/` (or a small example
   under `tools/`), driven by the shared harness (`tools/lib/live-harness.mjs`):
   - render a captured Glass Joe arena as a 4 bpp background block;
   - render representative composed sprite frames as `TEXPOLY` quads with
     color-key transparency, flips, and correct draw order;
   - animate and move a full representative OAM load for 300+ frames.
3. Measure frame time/FPS in Chrome at scale 1-4 and compare a static rendered
   frame pixel-for-pixel against the Stage 2 reference frame. Test palette
   variations, HUD/timer text, and any PPU effects needed for fights.
4. Record an architecture decision in this plan:
   - **Path A:** existing `TEXPOLY`/2D opcodes only; document texture blocks,
     atlas packing, quad/flip conventions, and draw pipeline.
   - **Path B:** if insufficient, write a concrete engine-addition section
     (opcode(s), formats, tests) and implement only that minimum before Stage 4.
5. Freeze the runtime layout: ROM bank allocation, texture/atlas block format,
   RAM map/expansion strategy (`RAMH16`), generated manifest constants, input
   map, 60 Hz main loop, and test/verification strategy.

Exit gate:
- Live browser prototype draws the Glass Joe arena + representative dynamic
  sprites at a measured sustained 60 FPS (within the agreed tolerance) while
  matching the reference frame pixel-for-pixel in the 256 x 240 area.
- Chosen rendering path and RAM/ROM budgets are documented and backed by a
  committed verification script/test; if Path B is needed, its engine change
  has tests and live verification before gameplay starts.
- `node tools/run-all-tests.js` stays green (baseline suite counts intact).

### Stage 4 — Production asset importer and static screen renderer

Goal: turn extracted assets into the port's ROM/data package and render static
screens pixel-exactly.

Work:
1. Implement `tools/punchout/import-punchout.mjs` (and sub-importers) that
   deterministically builds `punchout-assets/punchout.bsrom` + manifest:
   - background/arena textures and palette sets (per scene/palette variant);
   - sprite atlases, frame tables, OAM/composition lists, flip/priority data,
     animation sequences and timing;
   - HUD/font/text tiles or text tables;
   - menu/title/circuit card assets;
   - game logic tables (opponent descriptors, match table, moves, timings)
     in frozen formats from Stage 1/2.
   Pack each block into documented ROM banks, respecting the 64 KiB bank limit
   and BSROM sparse text format.
2. Build static-screen renderer script(s) using only the Stage 3 approved path:
   title, menu/circuit cards, HUD, static fight arenas, intro screens.
3. Add pixel-verification script/tests comparing live browser canvas captures
   against Stage 2 reference PNGs for a representative set of screens (full
   256 x 240 frame), plus deterministic manifest/hash tests and live FPS check.

Exit gate:
- Import is deterministic (repeat run byte-identical, manifest hashes fixed).
- Title screen, at least one menu/circuit card, and one arena/HUD render
  pixel-identical to reference captures in live Chrome.
- Static scenes sustain 60 FPS; `punchout-assets/reference/` stores the
  compared screenshots and verification JSON.

### Stage 5 — First playable vertical slice: complete Glass Joe bout

Goal: one complete, real fight playable end-to-end in Bssembler using extracted
data and reference-derived behavior.

Work:
1. Implement the 60 Hz runtime in Bscript (generated where data-heavy):
   - input mapping/polling, pause-free match state machine;
   - Little Mac state/move set: movement/dodge/duck/block, left/right punches,
     stamina/health, stars, hit reactions, knockdowns/stun, KO/decision logic;
   - Glass Joe behavior/AI from reference traces/tables (idle, attacks,
     recover/taunt windows, hurt/KO, histrionics/patterns, rematch not yet);
   - HUD (timer, hearts, score, opponent name/label), referee count, crowd/
     arena state, win/lose screens;
   - intro/round-start flow and input gating.
2. Add deterministic replay tests (scripted key frames -> assert state,
   scores, outcomes, frame hashes at key milestones) plus live pixel checks of
   representative animation frames against Stage 2 captures and manual live
   play verification.
3. Profile the live build for sustained 60 FPS during the fight.

Exit gate:
- Complete Glass Joe fight playable from intro through win by KO/decision and
  loss, including knockdown/referee count and timer behavior.
- Deterministic replay tests cover at least: hit/counter, block/dodge, star
  gain/use if applicable, knockdown/KO, decision win/loss, timer/game over.
- Representative fight frames match reference captures; live FPS stays 60.
- All existing and new tests pass.

### Stage 6 — General fight framework and full roster

Goal: make the Stage 5 slice a data-driven framework and port all remaining
bouts.

Work:
1. Extract from Glass-Joe-specific code into shared runtime components:
   - generic opponent descriptor + action/pattern interpreter, animation
     driver (tile composition -> atlas frames -> timed OAM layering), hitbox/
     hurtbox and damage/health model, knockdown/KO/count framework, special
     move hook table, score/hearts/timer rules, music/SFX event triggers.
2. Port all 14 bouts / 11 unique opponents using Stage 1 tables + Stage 2
   reference traces, including:
   - rematch differences for Piston Honda, Bald Bull, and Don Flamenco;
   - signature mechanics (e.g., King Hippo's mouth/weak point, Great Tiger's
     magic, Bald Bull's charge, Piston Honda/Soda Popinski/Mr. Sandman/Super
     Macho Man/Mike Tyson special moves and patterns). Record per-opponent
     behavior notes and constants in the data-format/behavior doc.
3. Add per-opponent deterministic scenario tests (signature mechanics, pattern
   transitions, win/loss outcomes) and live capture comparisons of key frames.
   Performance-check heaviest scenes.

Exit gate:
- All 14 bouts are selectable/reachable through legitimate progression or a
  documented dev shortcut and can be completed with expected win/loss results.
- Every opponent has automated coverage of signature mechanics and animation
  state; complete Glass Joe replay remains green.
- Representative frames for every opponent match reference captures; 60 FPS
  holds in the heaviest fight.

### Stage 7 — Full game flow, menus, attract/demo, ending

Goal: finish the non-fight shell around the fights.

Work:
1. Implement boot/title, attract/demo sequence (as verified in the ROM),
   circuit intro cards, match pairings/progression, loss/continue/game-over
   behavior, ending/credits, and all menu navigation.
2. Wire music/SFX event hooks where audio assets are ready (Stage 8 can swap in
   real playback without changing flow); handle transition timing/palettes/
   text updates from reference traces.
3. Add flow scripts/tests: deterministic boot -> minor circuit -> major circuit
   -> world circuit -> Mike Tyson -> ending using reference-verified inputs or
   documented dev shortcuts for unreached sections, plus pixel comparisons of
   all unique full-screen/menu states.

Exit gate:
- Scripted flow tests pass for boot/title, all circuit transitions, game
  over/continue, and ending; no soft-locks or missing screens.
- All static flow screens pixel-match reference captures; live play confirms
  menu timing/input handling; 60 FPS remains green.

### Stage 8 — Audio: music, SFX, voice/DMC

Goal: integrate converted NES audio and synchronize triggers with gameplay.

Work:
1. From Stage 1/2 music/SFX data and APU event logs, extract note sequences,
   instruments/envelopes, tempo, loop points, duty-cycle changes, noise
   percussion, and SFX triggers. Author/convert `.bssound.json` projects with
   existing Sound Studio tooling (`tools/make-*-theme.mjs` patterns) and export
   ROM player/song blocks or data tables plus constants.
2. Extract DMC/voice clips (if present/usable) to PCM, encode with
   `tools/make-sample-bank.mjs` (16 kHz IMA ADPCM BSMP bank), and schedule them
   through PCM voices; route synth channels for pulse/triangle/noise music+SFX
   with priority mixing/non-blocking SFX scheduler. Map all triggers (menu,
   fight intro, hits, KO, count, crowd/referee, win/loss, ending) to gameplay
   event IDs.
3. Verify event alignment against reference APU/frame logs, test no frame-rate
   regression, and perform manual listening checks. Document approximations/
   deviations in the data-format doc.

Exit gate:
- Title/menu/fight/ending music and all significant SFX/voice triggers are
  present, loop correctly, and align with reference event timestamps within
  the agreed tolerance.
- Live 60 FPS holds with music + SFX + voice simultaneously; audio toggle/stop/
  reset behavior clean; audio tests pass.

### Stage 9 — Hardening, verification, docs, packaging

Goal: make the port reproducible, maintainable, and verifiable as a first-class
Bssembler deliverable without regressing existing projects.

Work:
1. Complete deterministic and live test suites under `tests/punchout-*.mjs`
   and `tools/verify-punchout-*.mjs` (extraction, reference harness, data
   format, static screens, replay fights, full flow, audio, performance).
2. Run full regression (`node tools/run-all-tests.js`), link checks, live
   verifier, and record results/evidence (counts, hashes, FPS, screenshots).
3. Finalize docs: `PUNCHOUT_PLAN.md` status/checklist, data-format/behavior
   spec, asset regeneration instructions (ROM path, commands, ignored outputs),
   controls, known deviations/limitations, and `MD/README.md` links.
4. Package final artifacts/examples and gallery registration per Bssembler
   conventions; ensure generated assets remain out of git while generator
   scripts/docs are committed.

Exit gate:
- Fresh checkout can reproduce assets from the ROM with documented Node-only
  commands.
- Full test suite + link check + live verification green, baseline counts
  preserved, final build playable through the whole game at 60 FPS.

---

## 5. Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| ROM only (no decomp source) | Behavior/formats take reverse engineering time | Stage 1 disassembler + Stage 2 reference harness; cross-check public disassembly/maps against our exact ROM hash; capture traces early |
| MMC2 CHR latch + 6502/PPU accuracy in reference harness | Oracle could be wrong | Stage 2 calibration against trusted captures; lock golden hashes; document harness version |
| `TEXPOLY` performance / triangle limits / bank-size limits | Cannot hit 60 FPS or fit assets with existing opcodes | Stage 3 live prototype + explicit Path B engine-change decision gate before gameplay |
| Bscript register pressure / 256-register limit / RAM and binary size | Large game logic hard to author/optimize | RAM tables in expanded RAM/ROM banks; generated data-heavy script sections; measure budgets in Stage 3; split tables from logic |
| 4 bpp palette limit / palette animation / split-screen effects | Color or effect mismatch | Batch palette variants as texture blocks/atlases; document deviations if an NES trick cannot be represented; Stage 3 tests representative effects |
| Large roster/AI behavior | Schedule/scope creep | Data-driven framework after Glass Joe; per-opponent trace + signature-mechanic gates; captured reference scenarios |
| NES APU vs Bssembler synth/PCM | Audio timbre/timing mismatch | Convert note/event data with Sound Studio; use PCM voices for DMC/voice; verify event alignment against APU logs; document approximations |
| Copyright / repo bloat | ROM/extracted assets cannot be committed | Keep all generated assets in git-ignored `punchout-assets/`; commit only tools/manifests/tests/docs |

---

## 6. Immediate next step

1. Keep Stage 0 conventions frozen and retain the Stage 2 calibration item:
   when a trusted NES reference capture is supplied, run
   `tools/punchout/refnes/calibrate.mjs` against the scenario frames and lock
   confirmed goldens; add remaining opponent scenarios/signature mechanics as
   Stages 5-6 need them.
2. Stage 4 is complete: `import-punchout.mjs` emits the deterministic 68-bank
   `punchout.bsrom` + manifest (frozen Glass Joe banks 0-46 + seven static
   screens 47-67) and verified all static screens live (see
   [PUNCHOUT_STAGE4_IMPORTER.md](PUNCHOUT_STAGE4_IMPORTER.md)). Keep
   `--assets-only` / `tests/punchout-import-test.mjs` green in Stage 5.
3. Begin **Stage 5** (first playable Glass Joe bout): replace descriptor
   replay with the real 60 Hz runtime — controller input (`BTN`), Mac/Joe
   state machines, hit/stamina/knockdown/KO flow, Glass Joe AI/timing tables
   from the gameplay traces, HUD clock/score, KO/loss/rematch transitions,
   audio scheduler hookup, and replay verification against Stage 2 traces.
   Start with Stage 5a minimal playable core (real input polling, movement,
   punch/dodge/block, Joe attacks, health/stamina, timer, KO/win/loss).

No Bssembler engine or game port code has been changed yet (Path A requires
no engine additions).
