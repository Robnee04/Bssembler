# Bssembler Tooling Roadmap

Tracking ideas for tools that would strengthen the Bscript / Bssembly workflow.

## Existing workflow

- **Main editor** — Bscript source, collapsible Bssembly/Binary debug panels, Diagnostics, reference links, Emulate launch.
- **Emulator** — 256×256 display, registers/RAM inspector, ROM bank/import/export, OUT log, execution controls, `HALT` pause/resume.
- **Bitmap Drawer** — 1-bit `BMP`/`TEX16`, `TXCOL` 16×16 4bpp textures, `TEXPOLY` 1/2/4bpp ROM textures, PNG import, BSROM blocks.
- **ROM Editor** — 256-bank × 64 KB ROM workspace, BSROM 1 import/export/merge, hex editing, `TEXPOLY` scanning/preview, `TXCOL` inspection.
- **Mesh Builder** — visual mesh authoring for `MESHDEF`/`MESH`, with Bscript export.
- **Sound Studio** — five-channel tracker and SFX bank for `WAVE`/`SNDC`, Web Audio preview, `.bssound.json` projects, standalone/reusable/ROM/data/snippet exports.
- **Sprite & Tile Studio** — multi-frame sprite sheets with animations, PNG slicing, palette-indexed tilesets, tilemaps with entities/spawn, RAM/BSROM/raycaster exports, Bitmap Drawer/ROM Editor handoff.
- **Data Packer & Manifest Studio** — string/table builders, layout planner, `put16`/BSROM/`.bin` exports, address manifest/constants and source patching.
- **Test & Capture Lab** — deterministic regression runner, input recording/replay fixtures, RAM/register/ROM snapshots with diff/time travel, PNG and animated GIF capture.
- **Projects workflow** — examples gallery, templates, recent files, multi-file `.bsproj.json` manifests, palette/source/ROM/assets bundling and LZ1 share links.
- **Benchmarks** — emulator/raycaster performance benchmarks and probes.

## Stages

Each category is a numbered stage so items can be referenced consistently (for example, “Stage 3: sprite/tileset/level tools”).

### Stage 1 — Source-level debugger and profiler (status: done — `debugger.js` + editor code-health meters)

`HALT`, the emulator inspector and the editor intelligence meters provide a complete debugging workflow:

- [x] Breakpoints placed in Bscript / Bssembly, with pause and resume
- [x] Step / step-over / run-to-cursor
- [x] Source-line ↔ Bssembly ↔ RAM-address mapping
- [x] Named registers/variables instead of raw register numbers
- [x] Watch values, memory watchpoints, and location/stack view
- [x] Per-frame instruction hot spots and frame-time breakdown
- [x] Register-pressure and code-size display tied to source locations

### Stage 2 — Sound and music editor (status: done — `soundEditor/`)

Implemented as **Sound Studio**, a standalone tracker and SFX bank for the existing five-voice `WAVE`/`SNDC` hardware:

- [x] Pattern tracker with five channels, notes, octaves, 10 ms tick durations, default waveforms and per-note wave overrides
- [x] Web Audio waveform audition, tracker playback, SFX audition and per-channel voice monitors
- [x] Export of readable snippets, packed standalone songs, reusable ROM player blocks and data-only tables with manifests
- [x] Shared SFX bank for gunshots, pickups, UI sounds, with channel-role collision warnings
- [x] Load/save `.bssound.json` projects plus browser autosave and undo/redo
- [x] Non-blocking exported SFX scheduler/priority mixer (`sfx-scheduler`, TIME16-driven, 4 slots, per-SFX priority and channel guard) and direct "send export/attach project to main editor" handoff via one-shot localStorage payload

### Stage 3 — Sprite, tileset, and level tools (status: done — `spriteEditor/`)

Implemented as **Sprite & Tile Studio**, a standalone collection editor for existing hardware texture formats:

- [x] Multi-frame sprite sheet editor with animation playback and frame timing
- [x] Tileset editor and tilemap/level editor (walls, doors, entities, spawn points)
- [x] Export to repeated `put16` data, compact RAM tables, or ROM blocks
- [x] “Open in Bitmap Drawer” / “Send to ROM Editor” round-tripping
- [x] Raycaster-specific map and entity-table exporter
- [x] Sprite sheet / atlas import and slicing

### Stage 4 — Data, string, and table packer (status: done — `dataPacker/`)

Implemented as **Data Packer & Manifest Studio**, a standalone editor for generating Bscript data payloads and address manifests (`examples/data_demo.bspack.json`, 498 headless checks):

- [x] String/table builder that emits `put16` blocks or ROM payloads with correct `u16` addresses
- [x] Vertex, palette, entity, and lookup-table generators
- [x] Automatic label/address manifest and Bscript constant definitions
- [x] Data layout planner that keeps tables clear of code and reports RAM usage
- [x] Address patching when code or data sizes change

### Stage 5 — Editor intelligence (status: done — `editor-intelligence*.js/.css`)

Implemented directly in the main editor (`editor-intelligence-core.js`, `editor-intelligence.js`, 960 headless checks):

- [x] Errors linked to source line and column
- [x] Inline documentation, signature help, and autocomplete for Bscript functions
- [x] Type warnings (`u8` vs `u16` operands, overflowing literals)
- [x] Register-pressure and code-size meter before compiling
- [x] Formatter and cleanup tools
- [x] Go-to-definition for labels and variables

### Stage 6 — Testing, capture, and snapshots (status: done — `testLab/`)

Implemented as **Test & Capture Lab**, a standalone deterministic harness around the real compiler and emulator (`MD/tooling/TEST_LAB.md`, 298 headless checks, 9 bundled regression cases):

- [x] Input recording/replay for deterministic game testing
- [x] RAM/register/ROM snapshots with diffing
- [x] Time-travel stepping from snapshots
- [x] Automated example regression runner with expected screen hashes/logs
- [x] Screenshot / animated GIF capture from the emulator
- [x] Replay fixtures for input-heavy examples

### Stage 7 — Project and example workflow (status: done — `project-workflow*.js/.css`, `examples/gallery.json`, `templates/`)

Implemented as the main page's **Projects** panel (334 headless checks):

- [x] Examples gallery with thumbnails and one-click load
- [x] Templates for games, effects, sound, and ROM assets
- [x] Recent files and simple project folder / multi-file support
- [x] Shareable links or self-contained project export
- [x] Project manifest tying together source, ROM, palette, and asset files

## Stage order

1. **Stage 1 — Source-level debugger and source mapping** — done (`debugger.js` + code-health register/code-size meter)
2. **Stage 2 — Sound and music editor** — done (`soundEditor/`; includes non-blocking SFX scheduler/priority mixer and main-editor handoff)
3. **Stage 3 — Sprite / tileset / tilemap tooling** — done (`spriteEditor/`; `examples/sprite_demo.bssprites.json`)
4. **Stage 4 — Data packer and address manifest** — done (`dataPacker/`; `examples/data_demo.bspack.json`)
5. **Stage 5 — Editor intelligence and error mapping** — done (`editor-intelligence*.js/.css`)
6. **Stage 6 — Testing, capture, and snapshots** — done (`testLab/`; `testLab/manifest.json`)
7. **Stage 7 — Project and example workflow** — done (`project-workflow*.js/.css`, `examples/gallery.json`, `templates/`)

All seven roadmap stages are now implemented with headless test suites; they build on existing compiler/emulator behavior without adding opcodes or changing VM semantics.
