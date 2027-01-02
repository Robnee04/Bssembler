# Punch-Out Stage 4 — Production Importer and Static Screens

Status: **Stage 4 complete (2027-01-02).** The production importer builds a
deterministic combined `punchout.bsrom` + manifest from the frozen Rev 1 ROM
using only existing Bssembler Path A opcodes. Banks `0..46` are the frozen
Stage 3 dynamic Glass Joe scene (byte-identical to the Stage 3 gate artifact);
banks `47..67` hold seven static screens (opening card, title, ring quote,
Glass Joe profile card, arena intro, fight arena/HUD, and loss screen). All
seven screens render pixel-exactly in live isolated Chrome at 60+ FPS with
0 pixel mismatches, black bottom 16 rows, deterministic repeats, 0 console
errors and 0 dialogs. The full import test suite passes **1409 checks, 0
failed**. No Bssembler engine or compiler source was changed.

All generated assets, screenshots and live results live under git-ignored
`punchout-assets/`; only tooling, tests and docs are tracked.

---

## 1. Deliverables

| File | Role |
| --- | --- |
| `tools/punchout/static-screens.mjs` | Generalized Path A static-screen baker/verifier: scenario-timeline capture, PPU decode, palette-slot cell atlases, vertex buffers, generated Bscript, software reconstruction, optional patch/priority handling, CLI + live verifier. |
| `tools/punchout/import-punchout.mjs` | Production package importer: merges frozen Glass Joe dynamic banks `0..46` with static-screen banks, validates locked bank hashes, emits combined BSROM/manifest/scripts/reference PNGs, runs live pixel/FPS verification and writes `punchout-assets/reference/stage4/`. |
| `tests/punchout-import-test.mjs` | Headless Node test (**1409 checks**, ~53 s): determinism, bank map/limits, dynamic bank equality, static offline reconstruction/goldens, script contents/headless compilation, BSROM roundtrip, manifest/file hashes, PNG references and CLI behavior. Registered in `tools/run-all-tests.js`. |

Commands:

```powershell
# offline deterministic package build (no browser)
node tools/punchout/import-punchout.mjs --assets-only --out punchout-assets/import

# full offline build + live Chrome verification (all 7 static screens + dynamic spot checks)
node tools/punchout/import-punchout.mjs --live --out punchout-assets/import

# standalone static-screen baker/verifier (all 7 screens)
node tools/punchout/static-screens.mjs --live --sample-ms 1200

# headless regression test (no Chrome)
node tests/punchout-import-test.mjs

# full repo regression + docs links
node tools/run-all-tests.js
node tools/check-links.js
```

CLI flags for both tools include `--out DIR`, `--assets-only` / `--no-live`,
`--live`, `--url URL`, `--scale N`, `--sample-ms N`, `--json`, `--help`
(`static-screens.mjs` also accepts `--ids LIST`). Node built-ins only; no
network dependency; the local server on `127.0.0.1:8000` is not modified.

---

## 2. Combined package layout

Combined `punchout.bsrom` (BSROM 1 sparse banks):

| Metric | Value |
| --- | ---: |
| Banks used | 68 of 256 (max bank 67) |
| Footprint | 2,501,952 B |
| Declared nonzero bytes | 1,990,845 B |
| BSROM 1 text bytes | 2,690,450 B |
| BSROM SHA-256 | `494540e0c95c32c888896bacca34dc51d38fab0c7530300383ea11a6fa2ddde9` |
| Manifest schema | `punchout-import-manifest` v1 |
| Dynamic script SHA-256 | `cdd309a1b1dbcf9abc4a8fa374e160ad72ec71cc4a7db2097e2bc6ca6365f8c1` (unchanged) |

| Banks | Contents |
| ---: | --- |
| 0..46 | Frozen Stage 3 dynamic Glass Joe playback: frame records, 13 palette-state BG atlases + base blocks, 13 sprite atlases, patch blocks/vertices, layout initial vertex buffers, 83 precomputed sprite vertex states, incremental BG patch stream. All 47 bank SHA-256 values match the Stage 3 gate; standalone `glass-joe-dynamic.bsrom` banks are byte-identical. |
| 47..49 | `opening_card` (boot_title frame 208) |
| 50..52 | `title` (boot_title frame 642) |
| 53..55 | `ring_quote` (menu_flow frame 790) |
| 56..58 | `profile_card` (menu_flow frame 945) |
| 59..61 | `arena_intro` (menu_flow frame 1174) |
| 62..64 | `fight_arena` (glass_joe frame 2034) |
| 65..67 | `loss_screen` (glass_joe frame 5400) |

Each static screen uses three contiguous local banks, remapped by its
cumulative `bankBase`:

- local bank 0: BG atlas (256×256 4bpp keyed, cell 0 transparent, palette
  slots 1..12 = four BG subpalettes × 3 colours, 13..15 black), 16×8 4bpp
  opaque base block (black + backdrop), and optional 32×8 4bpp opaque
  overshoot patch block;
- local bank 1: sprite atlas (256×256 4bpp keyed, slot 0 transparent,
  slots 1..12 = four sprite subpalettes × 3 colours);
- local bank 2: vertex data (base 2 quads, behind/front sprite quads, BG
  8×8 cell quads split into ≤127-quad draw chunks, optional patch quad).

---

## 3. Static screen catalog and verification

All static screens are captured from the real ROM through the deterministic
reference harness using each scenario's exact controller timeline. The PPU
state is decoded in software and baked into assets; software reconstruction
from the exported banks and the live Bssembler canvas are both compared
against the reference RGB frame over the full 256×240 region.

| id | Scenario@frame | Ref SHA-256 | Nonblank | Banks | Calls / quads / tris | Script B / SHA-256 | Offline (SW/asset) | Live mismatch |
| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: |
| opening_card | boot_title@208 | `f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01` | 49,286 | 47–49 | 9 / 838 / 1676 | 1288 / `dcb0e17d53a25e268fd1d141d4a92858fbc71bf767b3013fad11421a1fb60fc6` | 0 / 0 | 0 |
| title | boot_title@642 | `ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def` | 15,233 | 50–52 | 7 / 449 / 898 | 1117 / `24a3c598e59f55c05c5e62b92cf7f033b0b471d13cac4ad204b0504d050c41b6` | 0 / 0 | 0 |
| ring_quote | menu_flow@790 | `33329a0860d31129172c55322b1daed2f08532ef08ba35e6ccf41dbbb9b416b7` | 51,022 | 53–55 | 6 / 419 / 838 | 1033 / `adbb799284e71fee2ce20529fc20da34c740706d4ccb9db7301bd8348ab385ff` | 0 / 0 | 0 |
| profile_card | menu_flow@945 | `4f0985940c918d1050ea375b67d9b6ae472714176e51989589d8e96e2f501c6b` | 13,624 | 56–58 | 5 / 388 / 776 | 942 / `b27d7083262655a45ee2d36bdfec437c01392aefa7dd97ad4566085da8820969` | 0 / 0 | 0 |
| arena_intro | menu_flow@1174 | `ee76eb5e172a027a879b7ed7ea8e1d96c9434cd4a7a06e1e7cc7fb6ad074c2b5` | 56,537 | 59–61 | 6 / 396 / 792 | 1041 / `931a541c6ce0cca29a70fd7e13ee37b9370d3af5de0319fad9807040e8b558b5` | 0 / 0 | 0 |
| fight_arena | glass_joe@2034 | `7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2` | 56,542 | 62–64 | 6 / 383 / 766 | 1050 / `9266a6a8cee267827685be01c5700addc1b968a4b8d9c7e88e733253634225e9` | 0 / 0 | 0 |
| loss_screen | glass_joe@5400 | `c0bb09b83392d032c3a87549137fd4a9f496828558e93059287f01fa7928e068` | 61,346 | 65–67 | 4 / 168 / 336 | 857 / `c15af36b804fa9bb22f13db0dcb3c4db6a8512b3ed499dd136683536b7bca44d` | 0 / 0 | 0 |

Additional verification:

| Check | Result |
| --- | --- |
| Locked reference goldens | All 7 reference SHA-256 and nonblank counts match locked scenario/Stage 3 goldens. |
| Live canvas comparison (latest run) | 7/7 top 256×240 exact (mismatch 0, max delta 0, bbox null); bottom rows 240..255 non-black pixels 0 on every screen. |
| Deterministic reset repeat | 7/7 identical logical/canvas repeat, 0 second-run mismatches, 0 bottom-row failures. |
| Live FPS (1.2 s samples, scale 1) | 68 / 67.67 / 67 / 66.67 / 66.33 / 66.33 / 65 avg for opening/title/quote/profile/arena/fight/loss (gate ≥55). |
| Console errors / dialogs | 0 / 0. |
| Compiler errors | Empty string on every static script; binary sizes 202–229 B. |
| Dynamic spot check on combined ROM | Checkpoints 2034 and 2059: mismatch 0, bottomBad 0 (full 31-checkpoint run remains in `glass-joe-dynamic.mjs`). |
| Package determinism | In-process build vs CLI `--assets-only` produce byte-identical BSROM, manifest, scripts and reference PNGs; test **1409 checks, 0 failed**. |
| Cleanup | Browser closed, temp profile removed, 0 orphan Chrome; local server untouched (HTTP 200). |

### 3.1 Static rendering pipeline (Path A)

For each frame the baker captures the scenario-timeline PPU/mapper snapshot,
visible register writes and OAM DMA at the PPU frame boundary, decodes the
reference layers (BG, sprites, palette, scroll/split) in software, then packs:

1. BG 8×8 screen cells with palette-slot encoding (one quad per non-empty
   cell, cell 0 reserved transparent) into a 256×256 4bpp atlas;
2. sprite cells (8×8 and 8×16 supported, flips resolved at bake time) clipped
   to `0..255 × 0..239`, split into behind-BG and front-priority lists in
   descending OAM index order;
3. base/backdrop block and optional 32×8 overshoot patch block;
4. vertex buffer in RAM (`RAMH16` rows sized per screen: 384–1385 rows),
   copied via `ROMB` + `IPT16`;
5. generated Bscript using only `OCLK`, `FPS16`, `RAMH16`, `ROMB`, `IPT16`,
   `TEXPOLY`, `SYN`, `JMP`, held in a 60 Hz `FPS16(60)`/`SYN` loop.

Draw order is base → behind sprites → BG cells → front sprites → optional
overshoot patch. `TEXPOLY` calls are chunked to ≤127 quads (≤254 triangles).
The baker detects lower-OAM behind-BG vs higher-OAM front-sprite priority
conflicts and clips/splits front quads around behind pixels as a fallback; all
seven screens measured **0 priority-conflict pixels**, so no splitting was
needed. All seven screens also have **0 raw decoder mismatches** and need no
overshoot patch; the patch path was validated separately on Stage 3 frame 2068
(1 raw pixel patched, asset reconstruction 0 mismatch).

Notes/limitations:

- Static screens are baked frames: they demonstrate exact Path A rendering of
  the reference timeline, not interactive UI flow yet (Stage 5/7).
- Reference frames/hashes remain provisional harness-v1 values pending
  trusted external NES calibration.
- Dynamic Glass Joe playback continues to own the full fight window; the
  production importer preserves its frozen banks `0..46` and script unchanged.

---

## 4. Generated outputs (git-ignored)

Under `punchout-assets/import/`:

- `punchout.bsrom` — combined 68-bank BSROM 1 image;
- `punchout-manifest.json` — deterministic bank map, role hashes, static
  draw plans (remapped absolute banks), script hashes, reference hashes,
  offline checks and (after a live run) embedded live summary;
- `scripts/glass-joe-dynamic.bs` + `scripts/static-<id>.bs` (8 scripts);
- `references/<id>.png` — 256×240 reference frames;
- `results.json` — run summary (not part of deterministic manifest).

Under `punchout-assets/reference/stage4/`:

- `verification.json` — live pixel/FPS/repeat/console/cleanup summary;
- `<id>/{reference,live,diff}.png` — compared 256×256/256×240 captures;
- `dynamic/frame-{2034,2059}-{live,diff}.png` — combined-ROM dynamic checks.

Under `punchout-assets/static-screens/`: standalone static-screen baker
outputs (`static-screens.bsrom`, aggregate/per-screen manifests, scripts,
reference/live/diff PNGs, results).

---

## 5. Next step

Stage 4 exits green. Stage 5 (first playable Glass Joe bout) is next:
implement the 60 Hz runtime with real `BTN` controller input, Mac/Joe state
machines, hit/stamina/knockdown/KO flow, HUD timer/score, Glass Joe
behavior/AI from traces/tables, and replay verification against the Stage 2
reference traces. External calibration remains a Stage 2 follow-up pending a
trusted NES capture.
