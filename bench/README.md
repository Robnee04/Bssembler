# Stage A benchmarks

The benchmark workloads are small Bscript programs in `bench/scripts/`.
They are compiled by the app's own Bscript compiler and assembled by the app's
own assembler; no duplicate compiler is used for timing.

`bench/index.html` is the browser runner:

1. Serve the repository root (for example at `http://127.0.0.1:8000/`).
2. Open `http://127.0.0.1:8000/bench/index.html`.
3. The runner loads the app in an isolated iframe, compiles each `.bs` script
   listed in `benchmarks.json`, executes it with the emulator, and prints JSON
   results (times, checksums, canvas hashes, slice counts).

The runner snapshots and restores `localStorage`, uses manual scale 4 for
canvas tests, and leaves the normal editor tab untouched. Drawing benchmarks
hash the full 1024x1024 canvas so pixel-parity changes are obvious.

`bench/scripts/lft_mixed.bs` is a pixel-parity fixture containing vertical and
horizontal lines in both directions, diagonals, single pixels, and edge lines.

Focused drawing benchmarks added for polygon/line optimization:

- `poly_fill_tris.bs` - 512 filled triangles via `POLY` (64 deterministic
  triangles repeated 8 passes) to isolate scanline fill cost.
- `poly_fill_concave.bs` - 16-vertex concave star (multiple spans per row) and
  a self-intersecting pentagram (even-odd span pairing), both filled.
- `poly_stroke_tris.bs` - 256 outlined triangles via `POLY` mode 1.
- `poly_stroke_clip.bs` - 128 outlined triangles shifted partially off-screen
  with `POLYAT`, checking clipped edge output.
- `lft_diagonal.bs` - 512 diagonal lines across all slopes and directions.

`bench/benchmarks.json` also includes `ray_frame`, which runs
`../examples/raycaster.bs` (textured walls via `TXCOL`) with the `frames`
benchmark kind (around 0.8-1.0 ms/frame as a CPU/reference measurement), while
`dda_short`, `dda_long`, `wall_columns` and `background_poly` remain component
workloads.

## 3D renderer workloads (Milestone 3)

- `3d_poly_bench.bs` is a finite 120-frame copy of `examples/3d_bench.bs`:
  the same 162-vertex / 320-face icosphere with per-frame Bscript Y/X rotation,
  orthographic projection, backface culling and `POLY` fills. It exits after
  120 frames so the standard `run` benchmark can time it with `flush` and
  `hash` checks.
- `3d_mesh_bench.bs` stores the same icosphere in `MESHDEF` vertex/triangle
  tables and renders it for 120 frames through `SCENE` -> `MESH` -> `MSHOW`
  with overclocked execution and no `SYN` (perspective projection, near
  clipping, z-buffer and fixed directional lighting included).
- Both use `kind: "run"`, 5 repeats, `flush: true` and `hash: true`; the
  canvas hash is checked for repeat stability.

Live bench-runner result (Chrome 150, 1024x1024 canvas, median of 5 runs):

| workload | 120 frames (median) | CPU ms/frame | internal fps |
| --- | ---: | ---: | ---: |
| `3d_poly_bench` (POLY + Bscript transforms) | 177.3 ms | 1.478 | ~677 |
| `3d_mesh_bench` (MESH/SCENE/MSHOW) | 34.0 ms | 0.283 | ~3,529 |

The new renderer path is about **5.2x** faster for this scene despite adding
perspective, near clipping, depth testing and lighting. These are un-SYNced
CPU throughput numbers, not presented game frame rates.

The renderer now also performs conservative per-mesh bounding-sphere/frustum
culling plus a pre-shade skip for triangles entirely behind the near plane.
Re-running the full 21-workload benchmark runner after those additions kept
every workload's canvas hash, lit count, log and probe result identical to the
pre-culling baseline and all canvases repeat-stable (`3d_poly_bench` hash
`789262e5936d5319`, `3d_mesh_bench` hash `77501ee57d3bdb49`); timings vary with
machine load. After adding the optional `BILLB` billboard and `FOG` opcodes
(Milestone 6), the full 21-workload runner again kept every canvas hash, lit
count, log and probe result identical to the baseline and repeat-stable;
fog-off scenes stay on the original raster path, so fog has no per-pixel cost
when disabled. Milestone 7 added Sky Isle Arena gameplay/audio polish in
Bscript only (title/win/time-up cards, 90-second timer, score, three enemy
waves and SNDC/WAVE effects) without touching renderer or opcode code, so all
benchmark hashes remain unchanged. The updated arena example
(`examples/3d_arena_demo.bs`, 12,865 bytes) uses `BILLB` for
trees/checkpoint flag, `FOG` toward the sky color, `FPS16(30) + SYN`, and
measured **1.33 ms/frame** CPU median across five 300-frame playing samples
(401, 399, 394, 399, 396 ms); its full 1,911-frame deterministic win replay
averaged **1.18 ms/frame**, still well within 30 fps.
