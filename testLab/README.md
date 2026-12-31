# Bssembler Test & Capture Lab (Stage 6)

Standalone, dependency-free browser tool for deterministic testing, input replay,
snapshots/time travel, and screenshot / animated GIF capture of Bssembler programs.
It embeds `../index.html` in an offscreen same-origin iframe, injects a small harness
into the app frame, and drives the real Bscript compiler / Bssembly assembler /
emulator without changing any editor or emulator source file.

## Files

| File | Purpose |
| --- | --- |
| `index.html`, `style.css`, `app.js` | Dark UI with four workspaces: Regression Runner, Input Record & Replay, Snapshots & Time Travel, Capture. Shares a script source + live preview sidebar. |
| `test-core.js` | Pure UMD/CommonJS core (snapshots, screen hashing/RLE, diffs, replay fixtures/scheduling, regression manifest comparison, GIF89a/LZW encoder, PNG data-URL helper) plus a headless self-test suite. |
| `harness.js` | Injected into the hidden app iframe: deterministic compile/reset/frame & instruction stepping, real DOM input dispatch/capture, snapshot capture/restore, PNG/RGBA capture, replay/regression runners, safe `alert`/`confirm`/`prompt` overrides. |
| `manifest.json` | Built-in regression manifest (12 deterministic cases) with expected values. |
| `fixtures/` | Built-in `.bsreplay.json` key/mouse fixtures and four Sky Isle Arena gameplay replays, plus `demo_animation.bs` and `3d_billboard_fog.bs` used by the preview / GIF capture / manifest. |

## Running

1. Serve the repository root (already normally at `http://127.0.0.1:8000/`):
   `http://127.0.0.1:8000/testLab/`.
2. Headless core checks (298 checks):
   `node testLab/test-core.js`
3. Syntax checks:
   `node --check testLab/test-core.js && node --check testLab/harness.js && node --check testLab/app.js`

The page uses the local server only for static files (`manifest.json`, fixtures,
and repository examples); no external libraries or network calls are required.

## Workspaces

### Regression Runner
- Loads `manifest.json` or a saved / imported / downloaded `.bsregress.json` manifest.
- Cases reference repository scripts by relative `file` (`../bench/scripts/...`,
  `../examples/...`, `fixtures/...`) or carry inline `source` (added local `.bs` files).
- **Run all** / **Run selected** resets the isolated iframe for each case (RAM, registers,
  screen, inputs, log, RNG seed, virtual clock, ROM cleared/loaded from `romFile`) and
  records `framesRun`, `halted`, `binaryBytes`, `cursor`, `instructions`, `screenHash`,
  `lit`, `ramHash`, `regsHash`, `romHash` and `log`.
- Each row compares expected vs actual; failures show field-level details in the
  selected-case JSON panel. **Update expectations** writes the last results back into
  the manifest, saves it to `localStorage`, and recomputes passes.
- Manifest storage key: `bsTestLab.manifest.v1` (Save / Load saved / Restore built-in).

### Input Record & Replay
- **Record** compiles the current sidebar source, resets to frame 0, starts the preview,
  and captures input from the preview canvas (keyboard events are forwarded to the
  iframe as real DOM events; mouse coordinates map to 0..255 logical pixels).
- Events are assigned `atFrame = completed frame index`, so replay dispatches frame `N`
  events before executing frame `N` from a reset state. Repeated keydown/keyup and
  intermediate mouse moves in the same frame are merged per the fixture schema.
- **Replay** runs the fixture deterministically with a seeded RNG and virtual clock
  reset each time; if the fixture has a stored `result` it reports PASS/FAIL checks.
- **Save fixture** persists to `bsTestLab.fixtures.v1`; download/import uses
  `.bsreplay.json` (format `bsreplay`, version 1). Built-in fixtures live in
  `fixtures/key_input.bsreplay.json`, `fixtures/mouse_input.bsreplay.json`
  and the four `fixtures/arena_*.bsreplay.json` gameplay replays: controls +
  restart (90 frames), waves + respawn (541 frames), gems + win flow (1,911
  frames, score 297), and time-up + restart (2,708 frames).

### Snapshots & Time Travel
- Snapshots store cursor, frame counter, jump mode, overclock/font/screen color,
  bit-packed RAM (4 KB default / RAM-height dependent), 256 registers, non-empty ROM
  banks (trimmed per bank), logical 256x256 screen as RLE32, input-held state, mouse
  position, log entries (including stack counts), `prevLog`/`stacks`, metadata and
  source/scale info. Format `bssnap`, version 1.
- Timeline supports restore, export to `.bssnap.json`, import (collision-safe ids),
  and **Step frame** / **Step 1 instr**.
- Diff A/B where each side is any snapshot or **Current state**. Reports RAM,
  register, ROM bank/byte, screen pixel/bbox/percent/hash and scalar/log changes, with
  a 256x256 visual diff (unchanged pixels dimmed, changed pixels highlighted).
- Timeline storage key: `bsTestLab.snapshots.v1` (capped at 40 in the page).

### Capture
- **Capture PNG** grabs the current preview canvas at the sidebar preview scale
  (1x-4x) as a PNG data URL, shows a preview, and enables download.
- **Animated GIF** captures the next N deterministic frames (frame count 1-60,
  interval ms, scale 1x-4x, loop on/off, optional reset+compile first), encodes with
  the pure JS GIF89a encoder (median-cut/global palette, LZW, NETSCAPE2.0 loop
  extension, GCE delay per frame), and previews/downloads the result.

## Determinism & isolation notes

- The harness sets `debugOneShot = true` for each `execute()` call so exactly one VM
  instruction runs per iteration, independent of the program's `OCLK` state and wall
  time. `SYN`/`DLY` end a frame; `EXT`/`HALT` end execution; a per-case instruction
  budget yields `budget` deterministically for tight loops.
- `performance.now()` inside the iframe is virtualized (base 100000 ms, advancing by
  `frameIntervalMs` per frame) and `Math.random()` is replaced by a seeded generator
  during harness use, making `DLT`/`TIME16`/`RND` reproducible for a fixed seed.
- During snapshot restore, the virtual clock is rebased to the snapshot frame; a
  program reading absolute `TIME16` right after restoring an imported snapshot should
  not rely on the original wall-clock phase.
- `alert`/`confirm`/`prompt` inside the app frame are intercepted (dialogs are logged;
  confirm returns false, prompt returns `"0"` by default, configurable via
  `setPromptReply`) so deprecated opcodes or `INP` cannot block automation.
- **App state protection:** before the iframe is created, an inline head script snapshots
  `localStorage`. After the iframe finishes loading, non-`bsTestLab.*` keys are restored
  and the iframe's `Storage.prototype.setItem`/`removeItem` are silenced. The parent page
  only writes `bsTestLab.*` keys and no longer overwrites other keys on unload (so edits
  in another tab are not clobbered). The "Restore app storage" button manually restores
  the original snapshot if needed.
- The iframe is positioned offscreen and kept out of the user's normal editor tab; it can
  be disposed via `window.__testLabHarness.dispose()`.

## Harness API (injected into app frame)

`window.__testLabHarness` exposes: `init`, `stopTimers`, `compile(source)`,
`loadRom(text)`, `clearRom()`, `setScale(scale)`, `resize()`, `clearCanvas()`,
`reset(binary|null, options)`, `stepFrame(maxInstructions, options)`,
`stepInstruction(count)`, `runFrames(count, options)`,
`runRegression(binary, options)`, `runReplay(binary, fixture, options)`,
`captureSnapshot(input)`, `restoreSnapshot(snapshot)`, `captureLogical()`,
`exportRom()`, `capturePNG()`, `canvasInfo()`, `getState()`,
`startRecording()`, `stopRecording()`, `forwardInput(event)`, `dispatchInput(event, options)`,
`getRecordedEvents()`, `setPromptReply(value)`, `getDialogs()`, `clearDialogs()`,
`getSoundLog()`, `clearSoundLog()`, `readRamByte(address)`, `readRamU16(address)`,
`readRegByte(index)`, `readRegU16(index)`, `dispose()`. The harness intercepts
`WAVE`/`SNDC` while installed so deterministic replays can inspect sound
assignments and notes without starting real Web Audio voices, and resets the
sound log on every reset.

The harness requires `window.BssTestCore` in the same frame; `app.js` fetches and
injects `test-core.js` before `harness.js`. `compile()` drives the real
`#bscript-compile-v2` button and checks `#compiler-errors` / `#binary-code`.

## Fixture / manifest schemas

- **Replay fixture** (`format: "bsreplay"`, `version: 1`): `name`, `description`,
  `createdAt`, `sourceName`, `source`, `romText`, `settings {frames,
  maxInstructionsPerFrame, seed, scale, frameIntervalMs}`, `events[]` (`keydown`/`keyup`
  with `which/key/code`, `mousemove`/`mousedown`/`mouseup` with `x/y/button/buttons`,
  all with `atFrame`), optional `result` summary, `notes`.
- **Snapshot** (`format: "bssnap"`, `version: 1`): `id`, `createdAt`, `label`, `meta`,
  `state` as described above.
- **Regression manifest** (`format: "bsregress"`, `version: 1`): `name`, `description`,
  `updatedAt`, `defaults {frames, maxInstructions, timeoutMs, scale, seed, stopAtHalt}`,
  `cases[]` with `id/title/file/source/romFile` and optional
  `expect {framesRun, halted, binaryBytes, cursor, screenHash, lit, ramHash, regsHash,
  romHash, log}`.

## Integration with the main app

No main-app files, opcodes, or VM behavior were changed. To add an example to the
built-in regression suite, append a case to `testLab/manifest.json` (or use the page's
**+ Add local .bs** flow and **Save manifest** / **Download JSON**), run it, and use
**Update expectations**. New replay fixtures can be recorded in the page or dropped into
`testLab/fixtures/` and referenced from the built-in fixture list in `app.js`.
