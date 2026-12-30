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
