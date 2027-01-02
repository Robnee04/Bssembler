# Punch-Out!! Stage 2 scenario traces (reference harness v1)

Dynamic scenario captures for the deterministic Node reference NES harness
(`tools/punchout/refnes/nes.mjs`, v1). All inputs below are real controller
inputs injected through the standard NES controller API (`NES.setButtonMask`);
no RAM pokes or state patches are used to reach gameplay.

> **Status: PROVISIONAL harness-v1 goldens.** No trusted external NES
> emulator/screenshot is installed in this environment, so none of these
> frames has been calibrated against an independent reference yet. The
> hashes/counts below are locked as *provisional reference-harness goldens*
> (`GOLDENS` in `tools/punchout/refnes/scenario.mjs`) pending external
> calibration via `tools/punchout/refnes/calibrate.mjs`.

Generated outputs live under `punchout-assets/reference/scenarios/<name>/`
(git-ignored; never commit them, and do not link to them from Markdown docs):

- `summary.json` - deterministic schema `punchout-refnes-scenario/1`
- `frame-<NNNN>.png` - milestone frames (256x240 RGBA8, alpha 255)
- `final-state.json` - full deterministic NES state at the final frame
- `states/state-<NNNN>.json` - optional milestone states (CLI `--states`)

## 1. Reproduce

```powershell
node tools/punchout/refnes/scenario.mjs --list
node tools/punchout/refnes/scenario.mjs --scenario all --verify
node tools/punchout/refnes/scenario.mjs --scenario boot_title --out punchout-assets/reference/scenarios --states
node tests/punchout-scenario-test.mjs
```

`--verify` re-runs each scenario and compares every milestone against the
locked frame number / RGB24 SHA-256 / non-blank pixel count plus the final
state SHA-256. Two consecutive `--scenario all` runs produce byte-identical
`summary.json`, PNGs, and `final-state.json` (verified by
`tests/punchout-scenario-test.mjs` and by manual hash comparison: 31 files
byte-identical). Scenario runs disable APU event tracing (`traceApu: false`)
so `final-state.json` stays small (~100 KB); the `apuTrace` section is present
but empty and the state reloads cleanly through `NES.setState`.

Frame numbering matches `tools/punchout/refnes/capture.mjs`: frame `N` is the
state after `N` completed frames, with input entries for frame `N` applied
before stepping completed frame `N`.

## 2. Controller mapping and input timeline semantics

Standard NES serial order is `a, b, select, start, up, down, left, right`
(masks 1, 2, 4, 8, 16, 32, 64, 128). Verified from RAM `$06A0-$06A7` /
`$D0-$DB` during live runs:

- The game's `$AF8D` serial poll reverses the bit order into `$D0` (A lands in
  bit 7, Right in bit 0), then `$AFBD` splits it into edge/hold pairs:
  d-pad low nibble -> `$D2/$D3`, A -> `$D4/$D5`, B -> `$D6/$D7`,
  Start -> `$D8/$D9`, Select -> `$DA/$DB`.
- `$B001` debounces each pair: the first held frame records the pressed mask;
  the second consecutive frame sets bit 7 of the edge byte (e.g. Start in
  `$D9`) and later frames cycle the repeat state. The menu checks bit 7 of
  `$D9` for Start and of `$D3` for d-pad input.
- Scenario inputs therefore use 4-frame pulses (`start` at frame 700..703,
  released at 704; `a` at 2056..2059, released at 2060). Long releases
  (`none`) replace the held state from that frame onward.
- Input parser formats are compatible with `capture.mjs`: JSON array,
  `{frames:[...]}`, keyed object, or text script lines
  `<frame>[:] buttons` (`none`, `a+start`, `mask=0x81`, `#` comments).

## 3. Scenarios and input sequences

### 3.1 `boot_title` (no controller input, 720 frames)

Timeline: no input entries.

Milestones:

| Frame | Label | Frame SHA-256 (RGB24) | Non-blank px | State notes |
| ---: | --- | --- | ---: | --- |
| 5 | `boot_blank` | `dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401` | 0 | Reset screen cleared; `$04=0`, `$1D=2`, `$1E=1`, PC `$90AF`, PPUCTRL `$90` / PPUMASK `$1E` |
| 208 | `opening_mike_tyson_card` | `f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01` | 49286 | "Mike Tyson is waiting for your challenge!!" card; `$04=2`, `$1D=FF`, PC `$AF08` |
| 642 | `title_screen` | `ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def` | 15233 | Title / NEW-CONTINUE screen; `$04=1`, `$1D=FF`, `$1E=181`, PC `$AFA9` |

Final state: frame 720, `finalStateSha256 =
cc16ec273a397750e1db5010f0032664d86fb968d3ad15bba3d7f1ebd7ea7803`.

Observed boot behavior constants (frames from the no-input run):

- Opening card first complete at completed frame 208 and holds the same
  RGB hash through frame 596.
- Palette fade (`$04C8` decremented by `$10` every 8 frames in `$A774`)
  starts at frame 597 (hash changes at 597, 605, 613); screen is black at 621.
- Title screen first complete at frame 642; without input its hash is
  constant over frames 642-720 (`ad728d...`).

### 3.2 `menu_flow` (1220 frames)

Input timeline:

| Frame | Hold | Buttons | Mask | Effect |
| ---: | ---: | --- | --- | --- |
| 700 | 4 frames (700-703) | Start | `0x08` | Title menu NEW selected; first visual change vs no-input at frame 703 |
| 704 | release | none | `0x00` | |
| 1000 | 4 frames (1000-1003) | Start | `0x08` | Profile card "PUSH START!" acknowledged; first difference at frame 1002 |
| 1004 | release | none | `0x00` | |

Milestones:

| Frame | Label | Frame SHA-256 (RGB24) | Non-blank px | State notes |
| ---: | --- | --- | ---: | --- |
| 208 | `opening_mike_tyson_card` | `f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01` | 49286 | opening card |
| 642 | `title_screen` | `ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def` | 15233 | `$04=1`, `$1D=FF`, PC `$AFA9` |
| 780 | `title_start_transition` | `e04bf5e870de5b30ca490e5ecba0b9d8d2df07adedf1c3015dff83578cc9bb6f` | 15854 | title/boxer logo animation before quote wipe; `$04=1`, `$1D=FF`, PC `$AFB6` |
| 790 | `ring_quote_screen` | `33329a0860d31129172c55322b1daed2f08532ef08ba35e6ccf41dbbb9b416b7` | 51022 | "LET'S KEEP IT CLEAN! NOW COME OUT BOXING!" quote screen, fully rendered |
| 945 | `glass_joe_profile_card` | `4f0985940c918d1050ea375b67d9b6ae472714176e51989589d8e96e2f501c6b` | 13624 | Minor Circuit / Little Mac vs Glass Joe profile card with "PUSH START!"; `$04=1`, `$1D=FF`, `$1E=227`, PC `$AFAC` |
| 1002 | `profile_start_ack` | `fc5219f157a3dc5551134ad125be6ee4475550279e89d0aad015928370266acf` | 13681 | first frame after second Start pulse differs from held-profile baseline |
| 1026 | `profile_transition` | `1cb153b928dd3da6a4520823288fd4538e32618ee88cc19c37abbdd55d203465` | 12946 | profile card slide/transition out |
| 1174 | `fight_arena_intro` | `ee76eb5e172a027a879b7ed7ea8e1d96c9434cd4a7a06e1e7cc7fb6ad074c2b5` | 56537 | Glass Joe arena visible; `$04=FF`, `$1D=0`, `$1E=199`, `$00=1`, `$50/$51=$40/$81`, `$90=$40`, PC `$AFB6` |
| 1200 | `fight_arena_intro_idle` | `6a9e1ad8e55919145ef07e97e4dfcdb07d977ae3b0417f6acbf146d92accc1a0` | 56548 | arena intro animation; `$04=FF`, `$1D=0`, `$1E=225` |

Final state: frame 1220, `finalStateSha256 =
d78b5d21a514647fe599c27f4814620ddacd10da1d22fd5bad8a87b83525b68e`.

Observed menu behavior constants:

- Title Start at 700: first hash difference at 703; animated title logo
  frames 703-779; transition wipe at 780-789; quote screen complete at 790
  (hash `33329a...`); profile screen first complete at 945 (hash `4f09...`).
- Profile card stays on screen indefinitely without a second Start (probed to
  frame 1200 with no second pulse; it loops its internal animation).
- After the second Start at 1000: profile acknowledgement at 1002, profile
  transition from 1026, fade to black at 1152, gameplay NMI mode
  (`$04=$FF`, `$1D=0`) and arena load starting at 1169; full arena frame
  first captured at 1174.

### 3.3 `glass_joe` (3100 frames)

Input timeline:

| Frame | Hold | Buttons | Mask | Effect |
| ---: | ---: | --- | --- | --- |
| 700 | 4 frames (700-703) | Start | `0x08` | title NEW |
| 704 | release | none | `0x00` | |
| 1000 | 4 frames (1000-1003) | Start | `0x08` | leave profile card into arena intro |
| 1004 | release | none | `0x00` | |
| 2056 | 4 frames (2056-2059) | A | `0x01` | player punch input during round; Little Mac punch visible from frame 2066 |
| 2060 | release | none | `0x00` | no further input; Glass Joe acts idle/AI |

Milestones:

| Frame | Label | Frame SHA-256 (RGB24) | Non-blank px | State notes |
| ---: | --- | --- | ---: | --- |
| 642 | `title_screen` | `ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def` | 15233 | title |
| 945 | `glass_joe_profile_card` | `4f0985940c918d1050ea375b67d9b6ae472714176e51989589d8e96e2f501c6b` | 13624 | opponent intro card |
| 1174 | `fight_arena_intro` | `ee76eb5e172a027a879b7ed7ea8e1d96c9434cd4a7a06e1e7cc7fb6ad074c2b5` | 56537 | arena loaded; `$04=FF`, `$1D=0`, `$00=1` |
| 1500 | `glass_joe_arena_entrance` | `ee262b95a5f1d159bbab62abacfe81259d858c9ceff98914964923a93f21d4f6` | 56514 | arena intro / Glass Joe entrance pose; `$04=FF`, `$1D=0`, `$50/$51=$40/$81` |
| 2000 | `fighters_approach` | `4c1063905e2d402378786fee96c8bdd1a54982ab9da93c2e77c3d40fc0fb9d3e` | 56398 | fighters in ring approaching positions; `$00=1`, `$0300=0` |
| 2034 | `round_start` | `7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2` | 56542 | round clock enable `$0300` 0->1; `$04=FF`, `$1D=0`, `$1E=35`, `$50/$51=$40/$81`, `$90=$40`, `$92=1`, `$93=11` |
| 2066 | `player_control_punch` | `f5a9c81bd64d6115ac4d65044295f85ae004d149ffa816fefccd2b53790c7b41` | 56470 | Little Mac punch pose after A held 2056-2059; `$50=9`, `$51=$80`, `$90=11`, `$0305=1`, `$030E=2` |
| 2100 | `glass_joe_idle_stance` | `e7983f7613e66b95118e5e1634ffd83d6d8aeadaa1c0fca37b1d87cca9d2ca15` | 56508 | post-punch idle; `$50=1`, `$51=0`, `$90=1`, `$92=5`, `$93=14`, `$0305=3`, `$030E=4` |
| 3004 | `glass_joe_first_attack_start` | `f23b84f2a8cbbc001b8ffff695d9e0429cf94f7e365832d13571d5978740b06e` | 56531 | first Glass Joe attack state `$90=$15` (21); `$92=1`, `$93=5` |
| 3020 | `glass_joe_first_punch_windup` | `1a085352e0dd3dc7145c0721623288638061a5aed4ed860ad7999aa1b92f7c94` | 56526 | windup/animation in progress; `$90=$15`, `$92=2`, `$93=$1A` (26) |
| 3048 | `glass_joe_first_punch_contact` | `965af086203acdacafaa2ad23c81e0f3e9be8db5fb5b6f6f53b70842cea79f5a` | 56521 | Glass Joe glove contacts Little Mac; hit state `$50=$90` (144), `$51=$81`, `$90=$15`, `$92=1`, `$93=$32` (50) |
| 3069 | `little_mac_hit_reaction` | `12f8d00ab8a757447ba5f70a9e864f7c41a35b5cb100b362b122e62f70de58f1` | 57893 | Little Mac hit/stun pose with palette flash active (non-blank count rises because of palette flash); `$50=$10`, `$51=$81`, `$90=$15`, `$92=$0F`, `$93=$42` |
| 3096 | `post_hit_idle` | `43432d8abf18c57b766b0e69a552877976bbffde2652d148a5c2e87d18a6eb18` | 56567 | recovered idle; `$50=1`, `$51=0`, `$90=1`, `$92=5`, `$93=14` |

Final state: frame 3100, `finalStateSha256 =
014f699f9646f024dffb1ca6a6962f99d881e4ce55801e79553933ef5ef03650`.

Observed Glass Joe bout constants (probed with real controller input only):

- Player control is verified active by frame 2056: holding A on 2056-2059
  produces Little Mac's punch pose from frame 2066. Earlier 2-4 frame A
  pulses starting at 2052-2055 produced no punch in probes (edge-debounce
  timing; a longer hold beginning at 2054 could also span the active window).
- Round clock/timer enable `$0300` becomes 1 at frame 2034; the first HUD
  timer digit update (`$030A` bit 7 / `$030B-$030E`) occurs at frame 2055.
- Glass Joe idles/bounces in place after the round starts; his first attack
  state `$90=$15` begins at frame 3004, with contact on Little Mac at frame
  3048 (44 frames later). The contact frame hash was also frame 3048 in a
  no-player-punch probe (the A pulse at 2056 perturbs `$18/$19` PRNG/crowd
  animation but did not shift this first contact).
- Hit reaction/knockback of Little Mac runs through frames 3049-3089
  (`$50=$90` at 3048, `$50=$10` by 3069); idle state is restored by frame
  3090 (`$50=1`, `$90=1`), captured at 3096.
- Beyond this scenario (exploratory probe, not locked golden): if no further
  input is given, the bout continues and Little Mac is knocked out; frame
  5200 shows the referee "K.O.!" pose, frame 5201 sets `$00=$FD`, fade-out
  runs 5201-5232, and the "YOU LOST! / LET'S REMATCH!" screen appears around
  frame 5300. The next Joe punch contact in the idle probe occurred at frame
  3200 (152-frame cadence from 3048).

## 4. Harness-v1 golden lock summary

The same values are locked in `GOLDENS` in
`tools/punchout/refnes/scenario.mjs` and checked by
`tests/punchout-scenario-test.mjs` and CLI `--verify`:

- `boot_title`: 720 frames; 3 milestones; final state
  `cc16ec273a397750e1db5010f0032664d86fb968d3ad15bba3d7f1ebd7ea7803`.
- `menu_flow`: 1220 frames; 9 milestones; final state
  `d78b5d21a514647fe599c27f4814620ddacd10da1d22fd5bad8a87b83525b68e`.
- `glass_joe`: 3100 frames; 13 milestones; final state
  `014f699f9646f024dffb1ca6a6962f99d881e4ce55801e79553933ef5ef03650`.

All milestone frame hashes and non-blank pixel counts are in the tables above
and in `summary.json`. They are **provisional** until external calibration.

## 5. Calibration procedure (external reference pending)

No trusted external NES emulator or reference screenshot is available in this
environment. Therefore external calibration is **PENDING**; the locked
goldens are self-consistent reference-harness values only. When a trusted
capture is supplied:

1. Capture the reference frame at the same completed-frame index in the
   trusted emulator/tool, as a 256x240 PNG (RGBA or RGB, 8-bit,
   non-interlaced, any standard PNG scanline filter) or JSON (see below).
2. Compare it with the harness scenario milestone:

   ```powershell
   node tools/punchout/refnes/calibrate.mjs `
     --reference C:\path\to\trusted-title.png `
     --scenario boot_title --milestone title_screen `
     --scenarios-dir punchout-assets/reference/scenarios `
     --diff punchout-assets/reference/scenarios/calibration-diff.png `
     --report punchout-assets/reference/scenarios/calibration-report.json
   ```

   Or compare two files directly with `--candidate <harness-frame.png>`.
   Add `--json` to print the report JSON instead of the text summary.
3. Inspect the report: `mismatchedPixels`, `mismatchRatio`, `exactMatch`,
   `maxChannelDelta`, `maxDeltaPerChannel`, `boundingBox`, `mismatchSha256`
   (SHA-256 of the diff RGBA image buffer, identical pixels black opaque and
   mismatched pixels `|channel delta|` RGB on black), `diffPngSha256`, plus
   `reference`/`candidate` metadata (RGB24 hashes, scenario/milestone/frame).
   Alpha is ignored (RGB channels compared only).
4. If the trusted reference differs, inspect `--diff` and decide whether the
   reference-harness bug is in PPU/CPU/MMC2/scenario timing before updating
   any golden. Record the calibrated reference identity/hash in a future doc
   update (do not store ROM-derived images in tracked files).

JSON reference formats accepted by `--reference`:

```json
{ "width": 256, "height": 240, "rgba": "<base64 of 256*240*4 bytes>" }
{ "width": 256, "height": 240, "rgb": "<base64 or byte array of 256*240*3>" }
{ "width": 256, "height": 240, "pixels": [0, 0, 0], "format": "rgba" }
{ "png": "relative/or/absolute/frame.png" }
```

Calibration comparison is also covered by synthetic tests in
`tests/punchout-scenario-test.mjs`: exact RGBA PNG/JSON compare, deliberate
6-pixel mismatch (bbox 3x2, max delta 37, mismatch SHA, diff PNG), RGB PNG
with all five scanline filters, JSON RGBA/RGB/PNG-manifest references, and
calibration CLI against a scenario milestone copy.

## 6. Limitations and open items

- **Calibration pending:** all goldens are provisional harness-v1 output; no
  external emulator screenshot has been compared yet.
- Scenarios stop at frame 3100 (`glass_joe`), ~51.7 s of emulated time. They
  lock the full flow into the first Glass Joe bout, one scripted player
  punch, Joe idle, Joe's first punch/contact, Little Mac hit reaction, and
  recovery. They do **not** yet lock a full bout, knockdown/KO/decision,
  win/loss, or rematch sequence (exploratory probes reached the K.O./
  "YOU LOST!" screens at ~frames 5200/5300, but those are not goldens).
- Scenario state snapshots use `traceApu: false`; audio register events are
  not included in `final-state.json` (separate APU trace tooling covers
  audio). Replay/state loading still works with the frozen NES runtime.
- Scenarios currently drive controller port 1 only (`port: 0` in harness
  terms); the NES runtime and parser support port 2, but no scenario uses it.
- Additional later opponents, alternate menu choices (CONTINUE), and
  attract/demo modes are not yet scripted.
