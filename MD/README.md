# Bssembler Documentation Index

All project Markdown documents live under `MD/`, grouped by category. The root
`README.md` is the public overview, and `AGENTS.md` stays at the repository root
because agent tooling loads it automatically.

Use this file as the entry point when looking for plans, specs, or tool guides.
When adding, moving, or renaming a document, update its row here and fix any
references to the old path.

## Categories

| Category | Scope |
| --- | --- |
| [`engine/`](engine/) | Core Bssembler emulator, renderer, and authoring-tool implementation plans |
| [`game/`](game/) | Game implementation plans and data specifications (Bob-omb Battlefield, Punch-Out!! NES port) |
| [`tooling/`](tooling/) | Tooling roadmap and guides for individual tools |

## Documents

### Engine

| Document | Description |
| --- | --- |
| [`TEXTURED_MESH_PLAN.md`](engine/TEXTURED_MESH_PLAN.md) | Textured meshes + UV tools implementation plan for `MESH`/`MSHOW` and Mesh Builder. Status: Stages 0–5 complete. |
| [`DIGITAL_SAMPLE_PLAYER_PLAN.md`](engine/DIGITAL_SAMPLE_PLAYER_PLAN.md) | ROM-resident digital sample playback plan: BSMP directory, IMA ADPCM 16 kHz, `SMPTAB`/`SMP`/`SMPSTOP`, WAV bank builder, tests and stages. Status: implemented; Stages 0-5 complete, including documentation/reference updates, synthetic `examples/sample_player_demo`, full regression/benchmark/audio verification, and recorded deviations/timings. |
| [`AUDIO_MUSIC_CONVERSION_HANDOFF.md`](engine/AUDIO_MUSIC_CONVERSION_HANDOFF.md) | Handoff brief for extracting SM64 audio/sequence data and converting game music into Bssembler Sound Studio projects: sources, temp artifacts, commands, generators, and sound constraints. |
| [`3D_PLAN.txt`](engine/3D_PLAN.txt) | Legacy plain-text 3D rendering plan and milestone status notes for meshes, arena gameplay, audio, and benchmarks. |

### Game

| Document | Description |
| --- | --- |
| [`BOBOMB_BATTLEFIELD_PLAN.md`](game/BOBOMB_BATTLEFIELD_PLAN.md) | Bob-omb Battlefield implementation plan (Stages 0-9) with progress checklist. Status: Slice 0-2 complete; Stages 0-5 regenerated under the approved v2 handedness correction (+ signed-UV decode fix); Stage 6, Stage 7 Tier 1, medium-poly Mario player model, and Stage 7 Tier 2 core-loop entities complete; Tiers 3-4 next. |
| [`BOBOMB_DATA_FORMAT.md`](game/BOBOMB_DATA_FORMAT.md) | Bob-omb Battlefield data format and ID specification (coordinate/angle conventions, texture/material slots, ROM layout, Stage 4 collision package and runtime query formats, Stage 5 `BSPN` spawn table, Stage 7 Tier 1 `BPRP` prop package/banks 4-5, play manifest v4-v5 Mario/entity banks 6-9, Tier 2 entity tables/rules, object IDs, probe/marker specs). |
| [`SM64_COURSE_SLICES.md`](game/SM64_COURSE_SLICES.md) | Delivery tracker: Slice 0-2 complete (shared live harness, SM64 course toolkit + Castle lobby profile, shared gameplay runtime + Stage 6); v2 handedness correction and signed-UV fix applied; Stage 7 Tier 1 complete (trees, signs, warps, gate, grate), medium-poly Mario player model complete (slots 17/28, banks 6/7), and Stage 7 Tier 2 core-loop entities complete (banks 8/9, dynamic slot 29; 30/32 slots); Stage 7 Tiers 3-4 next, Slice 3 audio reproducibility later. |
| [`PUNCHOUT_PLAN.md`](game/PUNCHOUT_PLAN.md) | Punch-Out!! NES to Bssembler staged implementation plan (Stages 0-9): ROM/MMC2 audit, extraction toolkit, reference NES capture harness, rendering/60 FPS gate, Glass Joe vertical slice, full roster, game flow, audio, and hardening. Status: Stages 0-4 complete (Path A selected; full dynamic Glass Joe playback plus production importer and 7 static screens pixel-exact at 60 FPS in live Chrome); external calibration and remaining opponent captures tracked in Stage 2; Stage 5 playable Glass Joe bout next. |
| [`PUNCHOUT_DATA_FORMAT.md`](game/PUNCHOUT_DATA_FORMAT.md) | Punch-Out!! NES Rev 1 data-format and architecture notes: static analysis (verified/hypothesis labels, reset/NMI/IRQ/main-loop flow, controller handling, MMC2 PRG/CHR banking, PPU bytecode interpreter, palette/OAM/VRAM buffers, APU/DMC clues, PRG bank map) plus Stage 2 dynamic verification (boot/fade timing, OAM/sprite composition, palette sources, scene/opponent tables, text/font encoding, nametable/scroll queues, MMC2 latches, PRNG) and Glass Joe gameplay trace section (phases, animation cadence, HUD/VRAM, split, sprite catalogue, key RAM). |
| [`PUNCHOUT_SCENARIO_TRACES.md`](game/PUNCHOUT_SCENARIO_TRACES.md) | Punch-Out Stage 2 reference-harness scenario traces: exact controller input timelines for boot/title, menu flow, and Glass Joe through first exchange; provisional harness-v1 golden frames/hashes, key RAM/PPU state, deterministic capture commands, and external calibration procedure. |
| [`PUNCHOUT_GAMEPLAY_TRACES.md`](game/PUNCHOUT_GAMEPLAY_TRACES.md) | Punch-Out Glass Joe dynamic gameplay trace catalog (frames 2034-5400): phases and milestone hashes, animation/hold cadence, OAM and 300-cell sprite atlas requirements, 13 palette states and KO fade, HUD/nametable writes, sprite-0 scroll split, CHR/MMC2 runs, key RAM segments, and open items. |
| [`PUNCHOUT_DISPATCH_RECOVERY.md`](game/PUNCHOUT_DISPATCH_RECOVERY.md) | Punch-Out `$AED4` computed-dispatch static recovery: dispatcher byte format at `$AED4`/`$9134`/`$860F`, 10 inline pointer-table call sites, recovered fixed-bank coverage (6,123→6,876 instructions, 0 conflicts), named recovered regions, all 31 bank-7 slots and bank 6-12 entry-point verification. |
| [`PUNCHOUT_RENDER_AUDIT.md`](game/PUNCHOUT_RENDER_AUDIT.md) | Punch-Out Stage 3 pre-work: Bssembler display/TEXPOLY/ROM/RAM/input limits with source references and live synthetic benchmark results (4 bpp BG + up to 64 sprite quads at 60 FPS), risks, and Path A/B gate input. |
| [`PUNCHOUT_STAGE3_TITLE_PROTOTYPE.md`](game/PUNCHOUT_STAGE3_TITLE_PROTOTYPE.md) | Punch-Out Stage 3 real-art title-screen prototype: real NES title state extracted from the reference harness, baked 4 bpp BG + sprite atlas blocks, generated `TEXPOLY` Bscript, live Bssembler verification with 0 pixel mismatches at 60 FPS. |
| [`PUNCHOUT_STAGE3_GLASS_JOE_PROTOTYPE.md`](game/PUNCHOUT_STAGE3_GLASS_JOE_PROTOTYPE.md) | Punch-Out Stage 3 real-art Glass Joe static-frame prototype: frame 2100/2066 composition (sprite-0 split, behind-BG priority, palette counts), layered keyed BG + sprite atlas assets, draw plan, live Bssembler 0-mismatch verification and limits. |
| [`PUNCHOUT_STAGE3_GATE.md`](game/PUNCHOUT_STAGE3_GATE.md) | Punch-Out Stage 3 gate report and decision: full 2034-5400 dynamic Glass Joe playback (3367 frames, 47 ROM banks, 36.8 KB RAM), per-palette 4bpp cell atlases + incremental vertex patches, 31/31 live checkpoints pixel-exact at 60 FPS, frozen layout, and **Path A selected** (no engine changes). |
| [`PUNCHOUT_STAGE4_IMPORTER.md`](game/PUNCHOUT_STAGE4_IMPORTER.md) | Punch-Out Stage 4 production importer and static-screen baker: deterministic combined 68-bank `punchout.bsrom` + manifest (frozen Glass Joe banks 0-46 + 7 static screens on banks 47-67), palette-slot atlases/draw plan/scripts, offline reconstruction + live Chrome 0-mismatch verification at 60+ FPS, 1409-check headless test, and commands. |
| [`PUNCHOUT_AUDIO_AUDIT.md`](game/PUNCHOUT_AUDIO_AUDIT.md) | Punch-Out Stage 8 input + Stage 2 audio format extraction: Bssembler synth/PCM/BSMP/Sound Studio capabilities, NES APU mapping proposal, decoded DMC table/samples, bank-6 boot DAC player, bank 8/15 music/SFX grammar and cue catalog, APU trace timing, conversion plan, and open audio risks/limitations. |

### Tooling

| Document | Description |
| --- | --- |
| [`TOOLING_ROADMAP.md`](tooling/TOOLING_ROADMAP.md) | Tooling roadmap across the Bscript/Bssembly workflow, organized as numbered stages. |
| [`BENCH.md`](tooling/BENCH.md) | Stage A benchmark suite guide: browser runner, workloads, and recorded results. |
| [`TEST_LAB.md`](tooling/TEST_LAB.md) | Test & Capture Lab guide: regression runner, input replay, snapshots/time travel, capture, schemas and harness API. |

## Path map

These documents were moved from the repository root and from tool folders during
the Markdown consolidation:

| Old path | New path |
| --- | --- |
| `TEXTURED_MESH_PLAN.md` | `MD/engine/TEXTURED_MESH_PLAN.md` |
| `BOBOMB_BATTLEFIELD_PLAN.md` | `MD/game/BOBOMB_BATTLEFIELD_PLAN.md` |
| `BOBOMB_DATA_FORMAT.md` | `MD/game/BOBOMB_DATA_FORMAT.md` |
| `TOOLING_ROADMAP.md` | `MD/tooling/TOOLING_ROADMAP.md` |
| `bench/README.md` | `MD/tooling/BENCH.md` |
| `testLab/README.md` | `MD/tooling/TEST_LAB.md` |
| `3D_PLAN.txt` | `MD/engine/3D_PLAN.txt` |

## Source layout

Application code lives under `src/` (`compiler/`, `engine/`, `ide/`, `pages/`,
`styles/`), shared static assets under `assets/`, and headless suites under
`tests/`. Older plans may still refer to files by their former root names; see
the repository layout table in [`README.md`](../README.md#repository-layout) for
the current paths.
