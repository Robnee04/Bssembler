# Bssembler Tooling Roadmap

Tracking ideas for tools that would strengthen the Bscript / Bssembly workflow.

## Existing workflow

- **Main editor** — Bscript source, collapsible Bssembly/Binary debug panels, Diagnostics, reference links, Emulate launch.
- **Emulator** — 256×256 display, registers/RAM inspector, ROM bank/import/export, OUT log, execution controls, `HALT` pause/resume.
- **Bitmap Drawer** — 1-bit `BMP`/`TEX16`, `TXCOL` 16×16 4bpp textures, `TEXPOLY` 1/2/4bpp ROM textures, PNG import, BSROM blocks.
- **ROM Editor** — 256-bank × 64 KB ROM workspace, BSROM 1 import/export/merge, hex editing, `TEXPOLY` scanning/preview, `TXCOL` inspection.
- **Mesh Builder** — visual mesh authoring for `MESHDEF`/`MESH`, with Bscript export.
- **Benchmarks** — emulator/raycaster performance benchmarks and probes.

## Missing tools / opportunities

### 1. Source-level debugger and profiler — highest impact

`HALT` and the emulator inspector exist, but there is no complete debugging workflow:

- [ ] Breakpoints placed in Bscript / Bssembly, with pause and resume
- [ ] Step / step-over / run-to-cursor
- [ ] Source-line ↔ Bssembly ↔ RAM-address mapping
- [ ] Named registers/variables instead of raw register numbers
- [ ] Watch values, memory watchpoints, and location/stack view
- [ ] Per-frame instruction hot spots and frame-time breakdown
- [ ] Register-pressure and code-size display tied to source locations

This would make the biggest difference for raycaster-sized programs.

### 2. Sound and music editor

There is no dedicated tool for `WAVE`, `SNDC`, or `SND`:

- [ ] Pattern tracker with channels, notes, octaves, durations, and waveform selection
- [ ] Waveform preview and playback
- [ ] Export of Bscript note sequences / data tables
- [ ] Shared SFX bank for gunshots, pickups, UI sounds
- [ ] Load/save sound projects

### 3. Sprite, tileset, and level tools

Bitmap Drawer handles single images well, but games need collections:

- [ ] Multi-frame sprite sheet editor with animation playback and frame timing
- [ ] Tileset editor and tilemap/level editor (walls, doors, entities, spawn points)
- [ ] Export to repeated `put16` data, compact RAM tables, or ROM blocks
- [ ] “Open in Bitmap Drawer” / “Send to ROM Editor” round-tripping
- [ ] Raycaster-specific map and entity-table exporter
- [ ] Sprite sheet / atlas import and slicing

### 4. Data, string, and table packer

A lot of Bscript authoring involves generating payload bytes and address constants:

- [ ] String/table builder that emits `put16` blocks or ROM payloads with correct `u16` addresses
- [ ] Vertex, palette, entity, and lookup-table generators
- [ ] Automatic label/address manifest and Bscript constant definitions
- [ ] Data layout planner that keeps tables clear of code and reports RAM usage
- [ ] Address patching when code or data sizes change

### 5. Editor intelligence

The compiler currently feels mostly textual:

- [ ] Errors linked to source line and column
- [ ] Inline documentation, signature help, and autocomplete for Bscript functions
- [ ] Type warnings (`u8` vs `u16` operands, overflowing literals)
- [ ] Register-pressure and code-size meter before compiling
- [ ] Formatter and cleanup tools
- [ ] Go-to-definition for labels and variables

### 6. Testing, capture, and snapshots

Useful once programs get larger:

- [ ] Input recording/replay for deterministic game testing
- [ ] RAM/register/ROM snapshots with diffing
- [ ] Time-travel stepping from snapshots
- [ ] Automated example regression runner with expected screen hashes/logs
- [ ] Screenshot / animated GIF capture from the emulator
- [ ] Replay fixtures for input-heavy examples

### 7. Project and example workflow

- [ ] Examples gallery with thumbnails and one-click load
- [ ] Templates for games, effects, sound, and ROM assets
- [ ] Recent files and simple project folder / multi-file support
- [ ] Shareable links or self-contained project export
- [ ] Project manifest tying together source, ROM, palette, and asset files

## Suggested order

1. **Source-level debugger and source mapping**
2. **Sound and music editor**
3. **Sprite / tileset / tilemap tooling**
4. **Data packer and address manifest**
5. **Editor intelligence and error mapping**
6. **Testing, capture, and project workflow**

The first three each unlock a whole category of programs rather than polishing existing tools.
