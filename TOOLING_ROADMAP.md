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
- **Benchmarks** — emulator/raycaster performance benchmarks and probes.

## Stages

Each category is a numbered stage so items can be referenced consistently (for example, “Stage 3: sprite/tileset/level tools”).

### Stage 1 — Source-level debugger and profiler (status: mostly complete; highest impact)

`HALT` and the emulator inspector exist, but there is no complete debugging workflow:

- [x] Breakpoints placed in Bscript / Bssembly, with pause and resume
- [x] Step / step-over / run-to-cursor
- [x] Source-line ↔ Bssembly ↔ RAM-address mapping
- [x] Named registers/variables instead of raw register numbers
- [x] Watch values, memory watchpoints, and location/stack view
- [x] Per-frame instruction hot spots and frame-time breakdown
- [ ] Register-pressure and code-size display tied to source locations

This would make the biggest difference for raycaster-sized programs.

### Stage 2 — Sound and music editor (status: done — `soundEditor/`)

Implemented as **Sound Studio**, a standalone tracker and SFX bank for the existing five-voice `WAVE`/`SNDC` hardware:

- [x] Pattern tracker with five channels, notes, octaves, 10 ms tick durations, default waveforms and per-note wave overrides
- [x] Web Audio waveform audition, tracker playback, SFX audition and per-channel voice monitors
- [x] Export of readable snippets, packed standalone songs, reusable ROM player blocks and data-only tables with manifests
- [x] Shared SFX bank for gunshots, pickups, UI sounds, with channel-role collision warnings
- [x] Load/save `.bssound.json` projects plus browser autosave and undo/redo
- [ ] Future: non-blocking exported SFX scheduler/priority mixer and direct "send to main editor" handoff (currently exports are pasted/downloaded)

### Stage 3 — Sprite, tileset, and level tools (status: done — `spriteEditor/`)

Implemented as **Sprite & Tile Studio**, a standalone collection editor for existing hardware texture formats:

- [x] Multi-frame sprite sheet editor with animation playback and frame timing
- [x] Tileset editor and tilemap/level editor (walls, doors, entities, spawn points)
- [x] Export to repeated `put16` data, compact RAM tables, or ROM blocks
- [x] “Open in Bitmap Drawer” / “Send to ROM Editor” round-tripping
- [x] Raycaster-specific map and entity-table exporter
- [x] Sprite sheet / atlas import and slicing

### Stage 4 — Data, string, and table packer (status: planned)

A lot of Bscript authoring involves generating payload bytes and address constants:

- [ ] String/table builder that emits `put16` blocks or ROM payloads with correct `u16` addresses
- [ ] Vertex, palette, entity, and lookup-table generators
- [ ] Automatic label/address manifest and Bscript constant definitions
- [ ] Data layout planner that keeps tables clear of code and reports RAM usage
- [ ] Address patching when code or data sizes change

### Stage 5 — Editor intelligence (status: planned)

The compiler currently feels mostly textual:

- [ ] Errors linked to source line and column
- [ ] Inline documentation, signature help, and autocomplete for Bscript functions
- [ ] Type warnings (`u8` vs `u16` operands, overflowing literals)
- [ ] Register-pressure and code-size meter before compiling
- [ ] Formatter and cleanup tools
- [ ] Go-to-definition for labels and variables

### Stage 6 — Testing, capture, and snapshots (status: planned)

Useful once programs get larger:

- [ ] Input recording/replay for deterministic game testing
- [ ] RAM/register/ROM snapshots with diffing
- [ ] Time-travel stepping from snapshots
- [ ] Automated example regression runner with expected screen hashes/logs
- [ ] Screenshot / animated GIF capture from the emulator
- [ ] Replay fixtures for input-heavy examples

### Stage 7 — Project and example workflow (status: planned)

- [ ] Examples gallery with thumbnails and one-click load
- [ ] Templates for games, effects, sound, and ROM assets
- [ ] Recent files and simple project folder / multi-file support
- [ ] Shareable links or self-contained project export
- [ ] Project manifest tying together source, ROM, palette, and asset files

## Stage order

1. **Stage 1 — Source-level debugger and source mapping** — mostly done (`debugger.js`; remaining: register-pressure/code-size display)
2. **Stage 2 — Sound and music editor** — done (`soundEditor/`; remaining: non-blocking SFX scheduler export)
3. **Stage 3 — Sprite / tileset / tilemap tooling** — done (`spriteEditor/`; `examples/sprite_demo.bssprites.json`)
4. **Stage 4 — Data packer and address manifest** — next recommended
5. **Stage 5 — Editor intelligence and error mapping**
6. **Stage 6 — Testing, capture, and project workflow**
7. **Stage 7 — Project and example workflow**

The first three each unlock a whole category of programs rather than polishing existing tools.
