# Bssembler

Bssembler is a browser-based IDE, compiler, emulator, and asset workshop for
**Bscript** and **Bssembly** — a small language and virtual machine built around a
256×256 pixel display, 4 KB of RAM, 256 registers, and expandable ROM banks.

Open [index.html](index.html) through a local web server to get started.

## Features

- **Main editor** with Bscript syntax highlighting, diagnostics, inline reference,
  autocomplete, register/code-size meters, and formatter.
- **Compiler pipeline** — tokenizer, parser, codegen, and Bssembly assembler with a
  readable listing and binary output.
- **Emulator** — 256×256 persistent canvas, 256 registers, 4 KB RAM, expandable ROM,
  keyboard/mouse/gamepad input, OUT logging, and timer/sync-driven execution.
- **3D rendering** — textured and flat-shaded meshes, polygon fills, depth handling,
  skyboxes, fog, and collision helpers.
- **Audio** — five-channel `WAVE`/`SNDC` synth voices plus four digital PCM sample
  voices (16 kHz IMA ADPCM over a `BSMP` ROM directory).
- **Tools** — Bitmap Drawer, Mesh Builder, ROM Editor, Sound Studio, Sprite & Tile
  Studio, Data Packer & Manifest Studio, Test & Capture Lab, and the Projects panel
  with an examples gallery and templates.

## Quick start

There is no build step; the app is served directly from this folder. From the
repository root:

```sh
python -m http.server 8000
```

Then open <http://localhost:8000/> in a current desktop browser. A local HTTP
server is needed because parts of the app use ES modules and service workers.

## Documentation

- In-app instruction reference and language guide: [src/pages/documentation.html](src/pages/documentation.html)
- Project documentation index: [MD/README.md](MD/README.md)
- Agent and contributor working notes: [AGENTS.md](AGENTS.md)

## Repository layout

| Path | Purpose |
| --- | --- |
| `index.html`, `sw.js` | App entry page and offline service worker |
| `src/ide/` | Main IDE shell, UI wiring, debugging, editor intelligence, projects (`sketch.js`, `debugger.js`, `editor-intelligence*.js`, `project-workflow*.js`) |
| `src/compiler/` | Bscript compiler pipeline (`tokenizer.js`, `parser.js`, `codegen.js`, `index.js`) |
| `src/engine/` | Virtual machine, drawing, input, audio, RAM/ROM, collision and sample core (`emulator.js`, `bresenham.js`, `bitmap_font.js`, `collision.js`, `sample-core.js`) |
| `src/pages/`, `src/styles/` | Documentation and memory pages, and their stylesheets |
| `assets/` | Shared font and favicon |
| `tests/` | Headless regression suites |
| `bitmapDrawer/`, `meshEditor/`, `romEditor/`, `soundEditor/`, `spriteEditor/`, `dataPacker/`, `testLab/` | Standalone authoring tools |
| `examples/`, `templates/` | Example programs, ROM images, gallery and templates |
| `tools/` | Build/import/export generators, verification scripts, checkers |
| `MD/` | Plans, specs, and tool guides |
| `bench/` | Emulator and renderer benchmarks |
| `artifacts/` | Local scratch/render outputs (git-ignored) |

## Tests

Run the headless regression suite (suites plus template/example compilation,
service-worker cache, and link/reference checks):

```sh
node tools/run-all-tests.js
```

Run the documentation and site link checker on its own:

```sh
node tools/check-links.js
```

Live browser verifiers for the Bob-omb Battlefield renderer, collision, and spawn
pipelines are under `tools/` and need a running local server and browser bridge.

## Notes

- Generated and large binary assets are intentionally kept out of version control;
  use the generator scripts in `tools/` to rebuild them.
- The service worker precaches the main app shell. It is network-first for fresh
  loads and falls back to the runtime cache when offline.
