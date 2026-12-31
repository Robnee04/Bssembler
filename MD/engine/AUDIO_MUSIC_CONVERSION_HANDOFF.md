# Audio Extraction & Game Music Conversion - Handoff Brief

Status: handoff for a fresh thread. Read this before starting, inspect the current repo if
needed, then **wait for further instruction**. Do not start converting a track or extracting
new assets until the user names the next target.

At handoff the working tree was clean at `ece3b21` (`Implement Bob-omb Battlefield map
rendering stages 1-3`); this document lives under `MD/engine/` and is indexed from
[`MD/README.md`](../README.md).

---

## 1. What this thread is taking over

The task is **converting game music (primarily Super Mario 64 sequences) into Bssembler
Sound Studio projects and generated demo assets** using the existing extraction and
converter pipeline. The Castle theme and Bob-omb Battlefield theme are the two completed
reference conversions.

Do not confuse this with digital sample playback: the planned ROM sample player
([`DIGITAL_SAMPLE_PLAYER_PLAN.md`](DIGITAL_SAMPLE_PLAYER_PLAN.md)) is still **not
implemented**, and voice lines / PCM clips cannot be replicated by the five-channel synth.
That is a separate future implementation. This handoff is about synth music/sequencing.

---

## 2. Source locations and ground truth

| What | Path |
| --- | --- |
| SM64 decompilation | `J:/thesloppening/sm64-master/` |
| Supplied US ROM | `J:/thesloppening/sm64-master/Super Mario 64 (USA).z64` |
| Asset size/offset table | `J:/thesloppening/sm64-master/assets.json` |
| Sequence -> bank list | `J:/thesloppening/sm64-master/sound/sequences.json` |
| Sound bank definitions | `J:/thesloppening/sm64-master/sound/sound_banks/*.json` |
| Sound format notes | `J:/thesloppening/sm64-master/sound/README.md` |
| Sequence decoder | `J:/thesloppening/sm64-master/tools/seq_decoder.py` |
| Audio extractor | `J:/thesloppening/sm64-master/tools/disassemble_sound.py` |
| AIFC decoder source | `J:/thesloppening/sm64-master/tools/aifc_decode.c` |
| Python (not on PATH) | `C:/msys64/ucrt64/bin/python.exe` (3.14.7) |
| Scratch workspace | `C:/Users/robin/AppData/Local/Temp/opencode/` |

ROM facts: 8,388,608 bytes, big-endian `.z64`, SHA-1
`9bef1128717f958171a4afac3ed78ee2bb4e86ce` (matches `sm64.us.sha1`).

### Extracting any US sequence or sample

`assets.json` is authoritative. US sequence entries have the shape:

```json
"sound/sequences/us/04_level_inside_castle.m64": [2494, {"us": [8090832]}]
```

US sample entries point at a global sample index:

```json
"sound/samples/sfx_mario_peach/0E_peach_dear_mario.aiff": [0, {"us": ["@sound", 132]}]
```

US sound-table offsets from `assets.json`:

| Asset | Offset (dec) | Offset (hex) | Size (dec) | Size (hex) |
| --- | ---: | ---: | ---: | ---: |
| `@sound ctl us` | 5748512 | `0x57B720` | 97856 | `0x17E40` |
| `@sound tbl us` | 5846368 | `0x593560` | 2216704 | `0x21D300` |

Selected US sequences (all 34 are listed in `assets.json`; extract the `.m64` bytes
directly from the ROM at the US offset):

| Sequence | Size | US offset |
| --- | ---: | ---: |
| `02_menu_title_screen` | 8254 | 8077440 |
| `03_level_grass` | 5122 | 8085696 |
| `04_level_inside_castle` | 2494 | 8090832 |
| `05_level_water` | 4780 | 8093328 |
| `06_level_hot` | 2451 | 8098112 |
| `07_level_boss_koopa` | 3418 | 8100576 |
| `08_level_snow` | 8143 | 8104000 |
| `09_level_slide` | 7432 | 8112144 |
| `0A_level_spooky` | 5674 | 8119584 |
| `0C_level_underground` | 4887 | 8126672 |
| `11_level_koopa_road` | 4741 | 8138192 |
| `13_event_merry_go_round` | 1657 | 8143216 |
| `19_level_boss_koopa_final` | 3515 | 8151648 |
| `1A_cutscene_credits` | 14313 | 8155168 |
| `20_cutscene_ending` | 1882 | 8174192 |
| `21_menu_file_select` | 781 | 8176080 |

Sequence-to-sound-bank mapping comes from `sound/sequences.json`, for example
`04_level_inside_castle` -> bank `0E`, `03_level_grass` -> `22`, `06_level_hot` -> `0F`,
`08_level_snow` -> `0B`, `0A_level_spooky` -> `10`/`21`, `1A_cutscene_credits` -> `25`.
A sequence can switch banks with `chan_setbank`; check the disassembly. Then read
`sound/sound_banks/<bank>.json` for instruments, envelopes, sample names, release rates,
pan/volume ranges, and percussion. **Do not use a MIDI transcription as the primary source
when the actual `.m64` and bank JSON are available.**

---

## 3. Scratch artifacts already extracted (outside the repo)

Nothing below is committed to the Bssembler repository. Do not add raw ROM-derived audio or
sequences to git. Temp files may be cleaned, so be ready to regenerate them.

### `C:/Users/robin/AppData/Local/Temp/opencode/peach_speech/`

- `0E_peach_dear_mario.aiff`, `0F_peach_mario.aiff`, `14_peach_bake_a_cake.aiff`,
  `15_peach_for_mario.aiff`, `16_peach_mario2.aiff` - extracted Peach voice samples.
- `aifc_decode.exe` - compiled AIFC decoder used by `disassemble_sound.py` (54030 bytes).
- `disassemble_sound.py` - copy of the decomp audio extractor.
- `analyze.mjs` - reads the AIFF, normalizes to -1 dBFS, resamples with a Blackman-windowed
  sinc (half=24, cutoff `0.94 * min(1, ratio)`), encodes candidate formats, writes WAVs and
  `results.json`.
- `results.json`, `index.html`, `inline.html` - codec comparison data and browser audition
  pages (inline page embeds base64 clips).
- Candidate files generated by `analyze.mjs`: `pcm16_22k.wav`, `pcm16_16k.wav`,
  `pcm8_16k.wav`, `ulaw_16k.wav`, `ulaw_8k.wav`, `ima_22k.wav`, `ima_16k.wav`,
  `ima_11k.wav`.

Key Peach facts for the sample-player work (not this thread's task):

- `0E_peach_dear_mario` is sample index **132** in sample bank `sfx_mario_peach`
  (sound bank `0A_mario_peach`). The `0E_` filename prefix is **not** sound bank `0E`.
- Extracted AIFF: mono 16-bit, 22.05 kHz (`22,049.999` Hz), 155,264 frames, 7.041 s,
  source peak `0.7284`, normalized to `0.89125` (-1 dBFS).
- Chosen encoding in the plan: IMA ADPCM 4-bit mono at 16 kHz, 112,663 decoded frames,
  56,332 payload bytes (plus 24-byte one-entry BSMP directory), ~27.3 dB SNR.
- Full analysis and codec table live in [`DIGITAL_SAMPLE_PLAYER_PLAN.md`](DIGITAL_SAMPLE_PLAYER_PLAN.md).

### `C:/Users/robin/AppData/Local/Temp/opencode/sm64_extract/`

- `us/04_level_inside_castle.m64` - 2,494-byte raw sequence extracted from ROM at
  8,090,832 (`0x7B74D0`).
- `04_level_inside_castle.s` - disassembled sequence (`.include "seq_macros.inc"`,
  labels such as `.chan_81`, `.layer_187`, `layer_note0`, etc.).
- `seq_err.txt` - empty decoder stderr log.

### Other temp analysis files

- `castle_parse2.js` - parser that turns the `.s` disassembly into structured notes and
  writes `castle_sections.json`.
- `parse_castle_seq.js` - earlier summary script; prints per-layer event counts/ranges.
- `castle_sections.json` - raw parsed sections/channels/layers/events for the Castle theme.
- `castle_layers.txt` - human-readable layer/event dump.
- `sm64_inside_the_castle2.mid`, `sm64_itcw_themushroomkingdom.mid` - reference MIDI files
  (secondary/reference only; not the source of truth).
- `midi_dump.json`, `parse_midi.ps1`, `analyze_castle_midi.js`, `dump_midi_bars.js` -
  MIDI inspection helpers.
- `make_bobomb_3d.js` - old Bob-omb theme build prototype; **not** the current generator.
- `make_bobomb_accurate.mjs` - older Bob-omb asset builder; inspect only if relevant.
- `bobomb_map.bsrom`, `bobomb-*` screenshots/manifests - unrelated map stages, leave alone.

---

## 4. How the audio samples were extracted

The decomp's `tools/disassemble_sound.py` reads the `.z64` sound control/table blobs and
can write selected samples as AIFF. Its `--only-samples file:index ...` mode writes only
the requested global sample indices; for US, use the offsets/sizes above.

The scratch copy lives in `peach_speech/` with `aifc_decode.exe` beside it because
`write_aiff()` invokes `aifc_decode` from the script's own directory. If you run the
decomp copy elsewhere, either copy `aifc_decode.exe` beside it or build the decomp tool
(`make -s -C tools aifc_decode` in the decomp tree).

Exact command pattern (PowerShell, Python path explicit):

```powershell
$py  = 'C:\msys64\ucrt64\bin\python.exe'
$ds  = 'C:\Users\robin\AppData\Local\Temp\opencode\peach_speech\disassemble_sound.py'
$rom = 'J:\thesloppening\sm64-master\Super Mario 64 (USA).z64'
$out = 'C:\Users\robin\AppData\Local\Temp\opencode\peach_speech'

& $py $ds $rom 5748512 97856 5846368 2216704 --only-samples `
  "$out\0E_peach_dear_mario.aiff:132" `
  "$out\0F_peach_mario.aiff:133" `
  "$out\14_peach_bake_a_cake.aiff:138" `
  "$out\15_peach_for_mario.aiff:139" `
  "$out\16_peach_mario2.aiff:140"
```

Why those indices: `assets.json` maps those Peach file names to `["@sound", 132]`,
`133`, `138`, `139`, and `140`. Other Peach lines exist at indices 134-137 (not extracted
here). For any other sample, look up its `sound/samples/<sample_bank>/<name>.aiff` entry in
`assets.json` and pass `output.aiff:<index>` the same way.

`disassemble_sound.py` writes a temporary `.aifc` (N64 VADPCM with codebook/loop metadata)
and runs `aifc_decode` to decode it to plain mono s16 AIFF. `analyze.mjs` reads the AIFF
directly (`COMM`/`SSND`), confirms mono s16, and handles resampling/encoding for the codec
comparison. The repository never contains these AIFF/WAV files.

If you later need to inspect more samples, note the global index is assigned across all
sample banks sorted by ROM offset; the bank directory names and instrument mapping come from
`sound/sound_banks/*.json` and the sample names.

---

## 5. How the sequence/music information was extracted

### 5.1 Extract the raw `.m64`

Read the ROM bytes at the US offset from `assets.json` (do not use the EU/JP/SH offsets):

```js
const fs = require('fs');
const romPath = 'J:/thesloppening/sm64-master/Super Mario 64 (USA).z64';
const assets = JSON.parse(fs.readFileSync('J:/thesloppening/sm64-master/assets.json', 'utf8'));
const name = 'sound/sequences/us/04_level_inside_castle.m64';
const [size, locs] = assets[name];
const offset = locs.us[0];
const rom = fs.readFileSync(romPath);
const outDir = 'C:/Users/robin/AppData/Local/Temp/opencode/sm64_extract/us';
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outDir + '/04_level_inside_castle.m64', rom.subarray(offset, offset + size));
```

For Castle: `size = 2494`, `offset = 8090832` (`0x7B74D0`).

### 5.2 Disassemble the `.m64`

```powershell
$py = 'C:\msys64\ucrt64\bin\python.exe'
$dec = 'J:\thesloppening\sm64-master\tools\seq_decoder.py'
$m64 = 'C:/Users/robin/AppData/Local/Temp/opencode/sm64_extract/us/04_level_inside_castle.m64'
$s   = 'C:/Users/robin/AppData/Local/Temp/opencode/sm64_extract/04_level_inside_castle.s'
& $py $dec $m64 1> $s 2> 'C:/Users/robin/AppData/Local/Temp/opencode/sm64_extract/seq_err.txt'
```

`seq_decoder.py` needs the path to contain `/us/` (or `/eu/`, `/sh/`) so it picks the right
opcode dialect; use forward slashes in the argument. The existing `.s` content matches this
decoder output. PowerShell 5 `>` writes UTF-16LE, so use `Out-File -Encoding ascii` or a
byte redirect if downstream tools expect ASCII; the existing `.s` is plain ASCII.

### 5.3 Parse the disassembly into note data

`castle_parse2.js` is the reference parser:

- Parses labels `.chan_*`, `.layer_*`, and instructions from the `.s`.
- Expands `layer_call` recursively (depth limit 20) and ignores `.include`/`.section`/
  `.align`/labels.
- Reads channel properties: `chan_setinstr`, `chan_setvol`, `chan_setpan`,
  `chan_setlayer`.
- Simulates layer timing:
  - `layer_delay` uses its argument in SM64 sequence ticks.
  - `layer_note0(note, dly, vel, rawDur)` advances by `dly`; duration is
    `Math.round(rawDur * dly / 256)`.
  - `layer_note1(note, dly, vel)` is a short/tail note lasting one delay (`dur = dly`).
  - `layer_note2(note, vel, rawDur)` uses the previous `dly` and duration
    `Math.round(rawDur * dly / 256)`; advances by `dly`.
  - Events are `[t, note, dur, vel]` with `t` relative to the section start.
- Castle sections were defined from the sequence's main script (`seq_startchannel` /
  `seq_delay` blocks):
  - `S1`: bars 0-7, 8 bars, 1536 ticks, channels `.chan_81`, `.chan_94`, `.chan_A7`,
    `.chan_BA`, `.chan_CA`.
  - `S2`: bars 8-15, 8 bars, 1536 ticks, channels `.chan_DD`, `.chan_E7`, `.chan_F1`,
    `.chan_FB`, `.chan_102`.
  - `S3`: bars 16-26, 11 bars, 2112 ticks, channels `.chan_10C`, `.chan_117`,
    `.chan_122`, `.chan_12C`, `.chan_133`.
  - `S4`: bars 27-36, 10 bars, 1920 ticks, channels `.chan_13D`, `.chan_147`,
    `.chan_151`, `.chan_15B`, `.chan_160`.
  - Total loop: 7104 ticks = 37 bars at 192 ticks/bar (`48` ticks/beat, 4 beats/bar),
    tempo command 145 BPM.

The cleaned file `examples/castle_inside_walls_seq.json` is the committed derived input to
the Castle generator. It has format `sm64-sequence-notes` and records:

- `game`, `sequence`, `sequenceOffset`, `sequenceSize`, `soundBank`, `sequenceId`
- `tempo` (145), `ticksPerBeat` (48), `ticksPerBar` (192), `loopTicks` (7104),
  `loopBars` (37)
- `noteEncoding`: SM64 piano key index; MIDI note = value + 21; 39 = middle C (MIDI 60).
- `durationEncoding`: durations are already converted from SM64 play percentage, and
  `note1` tail notes last one delay.
- `bank`: bank `0E` instruments/envelopes copied for reference.
- `sections[].channels[].layers[].events` as `[t, note, dur, vel]` arrays. Empty/no-sound
  layers are omitted in the cleaned file; the raw `castle_sections.json` keeps all layers.

### 5.4 Bank instrumentation and session notes

Read `sound/sound_banks/0E.json` alongside the sequence. Bank 0E uses:

- `inst0`, `inst1`, `inst2`: strings, envelopes 0-2
  `[[6, 32700], [1, 32700], [32700, 29430], "hang"]`, release rate 15.
- `inst3`: pizzicato strings, envelope 3 `[[2, 32700], [136, 0], [32700, 0], "hang"]`,
  release rate 43.
- `inst4`: trombone, envelope 4 `[[2, 32700], [1, 32700], [32700, 29430], "hang"]`,
  release rate 119.
- `inst5`, `inst6`: crystal rhodes definitions exist in the bank JSON but are not used by
  the four Castle sections.

The N64 sample timbres cannot be reproduced by the Bssembler synth. The Castle conversion
approximates them with sine-wave presets whose ADSR shapes are based on the bank
envelopes (see below). Reference MIDI files in temp were only used for cross-checking, not
as the note source.

---

## 6. Existing conversion generators and outputs

Both generators are Node ESM scripts using the shared compiler/tracker core
`J:/Bssembler-main/soundEditor/sound-core.js` (CommonJS required from ESM via
`createRequire`). They are the authoritative way to rebuild the demo assets; generated
`.bs`, `.bsrom`, and `.bssound.json` files should be regenerated rather than hand-edited.

### 6.1 Castle theme (SM64 sequence 04, bank 0E)

Script: `J:/Bssembler-main/tools/make-castle-theme.mjs`

```powershell
node tools/make-castle-theme.mjs
# optional: node tools/make-castle-theme.mjs <source-seq.json> <output-dir>
```

Default input: `examples/castle_inside_walls_seq.json`. Default output directory:
`examples/`. Writes:

- `examples/castle_inside_walls_3d.bssound.json` (Sound Studio project)
- `examples/castle_inside_walls_3d.bs` (standalone song with embedded packed data)
- `examples/castle_inside_walls_3d_player.bs` (reusable player + ROM-copy init)
- `examples/castle_inside_walls_3d.bsrom` (packed song data in a sparse BSROM)

Important choices baked into the script (preserve unless intentionally redesigning):

- Tracker grid: `stepTicks = 2` (20 ms per row), `rowsPerPattern = 83`, `37` bars,
  `145 BPM`, 4/4. One source bar = 192 SM64 ticks = 1.655 s; 83 rows is within 0.3% of
  source tempo and stays under the 128-row pattern limit.
- Five channels, mapped from the N64 multi-layer channels by section-specific
  `SECTION_MAP` (see source comments for S1-S4). Sustained secondary layers get spare
  channels; collisions use layer priority.
- Max note duration is 255 ticks; longer notes are split into seamless same-pitch sustains
  (127 rows max per chunk). Notes are clipped at the next event on the same channel and at
  section boundaries.
- Deduplicates identical bars into unique patterns and builds the order list.
- Presets:
  - `Castle Strings`: wave 4 (sine), attack 1, decay 2, sustain 230, release 14, volume 175.
  - `Pizzicato Strings`: wave 4, attack 1, decay 34, sustain 16, release 5, volume 220.
  - `Trombone`: wave 4, attack 1, decay 2, sustain 225, release 12, volume 155.
  - Channel defaults: `[strings, strings, strings, pizz, strings]`, channel waves all 4.
- Attack is 1 tick on purpose: the emulator crossfades retriggered voices over ~10 ms; a
  slower attack left holes that turned into audible crunch on pure sine notes. Do not
  casually revert this.
- Recent commits in this area: `3044c56` (initial Castle theme), `bc00e51` (mellow sine
  presets), `1cf5e54` (sine transition fix). Check `git log` before editing.

### 6.2 Bob-omb Battlefield theme (MIDI source)

Script: `J:/Bssembler-main/tools/make-bobomb-battlefield-theme.mjs`

```powershell
node tools/make-bobomb-battlefield-theme.mjs
# optional: node tools/make-bobomb-battlefield-theme.mjs <midi> <output-dir>
```

Default input: `examples/bobomb_battlefield_game_accurate.mid`. Writes the corresponding
`examples/bobomb_battlefield_3d.bssound.json`, `.bs`, `_player.bs`, `.bsrom`.

Important choices:

- 113.2 BPM from MIDI tempo 530,973 us/quarter, 96 ticks/quarter -> ~5.53097 ms per MIDI
  tick; 20 ms rows, `106` rows per bar, `34` bars.
- Five channels: triangle bass (ch0), noise drums/hats (ch1), square brass lead (ch2), saw
  brass harmony (ch3), square calliope + extra low drums (ch4).
- Brass dyads are split into lead/harmony; drums are mapped to noise-band pitches; the
  MIDI's **Clean Guitar track (GM program 27 / channel 8) is intentionally ignored** because
  the strummed part does not fit the five monophonic channels cleanly. Do not restore it
  unless explicitly asked.
- Recent commits: `4bd5203`, `cfd7ec4`, `7eea6c8` (removed clean guitar and fixed FPS/DLY
  pacing drift). The generator has a 9-entry preset table (Bass, Brass Lead, Brass Harmony,
  Calliope, Kick, Snare, Hat, Cymbal, Tom).

### 6.3 Sound Studio core API used by generators

`soundEditor/sound-core.js` is both the standalone compiler and tracker project library:

- `normalizeProject(projectInput)` - validates/clamps project fields and cells.
- `packSong(project)` - packs pattern stream and optional preset table.
- `exportProject(project, 'song-standalone')` - emits standalone Bscript (`text`, `binary`,
  `warnings`); async because it assembles/compiles.
- `buildSongPlayer(project, options)` - reusable player snippet + manifest.
- `buildSongData(project, options)` - `binary` and sparse ROM text for `.bsrom`.
- `assembleBscript(source)` - compiler check used by generators.

Generated projects use `export: { songBase: 13000, songBank: 0, songRomOffset: 0,
sfxBase: 13000, sfxBank: 0, sfxRomOffset: 0 }` for these demos. Standalone output enables
`oclk(1)` and calls `ptab(...)` with the preset table; player output documents the expected
`_snd_tick` cadence (once per 20 ms) and ROM-copy init.

---

## 7. Bssembler sound constraints and gotchas

- **Five monophonic synth channels (0-4)**; `SNDC`/`WAVE`/`PATCH`/`PTAB` are unchanged.
  Waveforms: 0 square, 1 sawtooth, 2 triangle, 3 noise, 4 sine.
- **Shared presets**: `PATCH(channel, preset)` selects preset 0 (built-in) or 1+ from a
  7-byte table set by `PTAB(ramAddress)`: count byte then `[wave, attack, decay, sustain,
  release, volume, pulseWidth]`. `wave = 255` keeps the channel's `WAVE`. Attack/decay/
  release are in 10 ms ticks; sustain/volume/pulse width are 0-255; pulse width only
  affects square. A note changing preset costs a patch byte.
- **Tracker limits** (`sound-core.js`): `MAX_TICKS = 255` per-note duration (2.55 s),
  `MAX_ROWS = 128` per pattern, up to 255 patterns, `stepTicks` 1-255 (10 ms per tick).
  Typical music row is 20 ms (`stepTicks = 2`). Note cell stores `note` 0-11 (C..B),
  `octave`, `duration`, optional `wave`/`patch`; SNDC pitch byte is `(octave << 4) | note`.
  `sound-core.js` normalizes/clamps out-of-range values, so generator diagnostics matter.
- **Master chain** in `emulator.js`: `channel gain -> soundMasterBus -> soundMasterLimiter
  (DynamicsCompressor: threshold -3, knee 0, ratio 20, attack 0.001, release 0.15) ->
  soundMasterOut (gain 0.85) -> aCtx.destination`. Synth peak gain is
  `uiVolume * (patch.volume / 255)` (or `uiVolume` for default preset), sampled at note
  trigger. The master limiter was added because summing several voices at high volume
  hard-clipped.
- **Retrigger/transition behavior**: `startChannelSound` fades/retriggers voices with a
  ~10 ms crossfade; Castle uses attack 1 to keep transitions continuous. Test by listening
  at 50% and 100% volume; watch for crunch and clipping with music + SFX.
- **Tempo/pacing**: emulator runs on timers/rAF; `SYN`/`DLY` and overclock affect timing.
  `oclk(1)` is used by standalone songs to keep the loop running between waits. Do not click
  `#emulate-overclock` casually in the live page per `AGENTS.md`. Bob-omb should hold near
  30 FPS at correct tempo.
- **Bscript/Bssembly compatibility**: never reorder/remove existing opcodes; append only.
  `sketch.js` and `soundEditor/sound-core.js` each have an `ARGs` table that must stay in
  sync (tests check this). Do not change existing compiled binaries, pixel-hash goldens,
  or 3D benchmark hashes while doing music work.
- **Service worker/tests**: `sw.js` is versioned (currently v15 / 25 assets at plan time;
  adding assets requires updating precache and bumping the cache name as appropriate).
  Run `node tools/run-all-tests.js` for the full regression suite (at handoff baseline:
  10 groups, 8 suites, 2 asset checks, 6,273 suite assertions).
- **Docs/assets rules**: `AGENTS.md` stays at repo root; all other project Markdown lives
  under `MD/` and must be added/moved with a matching row in `MD/README.md` and old-path
  fixes. Never commit the US ROM, raw extracted `.m64`/`.aiff` files, Peach audio, or raw
  sound assets. Repository examples use synthetic or derived compact note metadata only.
- **Concurrent work**: other agents regularly edit `emulator.js`, `documentation.html`,
  `index.html`, `bitmapDrawer/`, `meshEditor/`, `sw.js`, `tools/run-all-tests.js`, and
  game files. Always run `git status` / `git diff`, preserve unrelated changes, and stage
  only the files/hunks for the current task. `git status` was clean at handoff, but check
  again before committing.
- **Local server/browser** (from `AGENTS.md`): the app is served at
  `http://127.0.0.1:8000/index.html`; do not stop/close the local server unless asked.
  Use real input events and let frames settle before measuring. Sound Studio and the
  emulator both use Web Audio; audition changes in the browser rather than relying only on
  headless assertions.

---

## 8. Suggested workflow for the next song conversion

1. Confirm the target with the user (sequence name/song, desired use: standalone demo,
   embedded in a game example, or Sound Studio project).
2. Read `sound/sequences.json` for its bank(s), and `sound/sound_banks/<bank>.json` for
   instruments/envelopes. Check whether the sequence switches banks.
3. Extract the US `.m64` to temp using the `assets.json` offset; disassemble with
   `seq_decoder.py` to temp (keep raw `.m64`/`.s` out of git unless the user asks for a
   compact derived JSON).
4. Parse the disassembly with a script based on `castle_parse2.js` (handle all sequence
   commands used by that track, including loops/calls/branches and channel/bank changes;
   verify event counts and ranges before converting). Commit only the compact derived
   sequence JSON if following the Castle pattern.
5. Design a 5-channel mapping and tracker grid:
   - choose rows/tempo so a bar fits <=128 rows and note durations stay <=255 ticks
     (split long notes into same-pitch sustains);
   - map multi-layer N64 channels to the five monophonic channels with priorities;
   - choose synth wave/preset approximations based on the bank envelopes, check transitions
     and mix headroom;
   - deduplicate repeated bars into patterns and an order list.
6. Write a generator `tools/make-<name>-theme.mjs` using `sound-core.js`; do not hand-edit
   the generated `.bssound.json`/`.bs`/player/ROM. Run it, inspect diagnostics (collisions,
   dropped notes, pattern/order counts, packed bytes, warnings).
7. Add/refresh the gallery entry or example references if the user wants it exposed, and
   update docs under `MD/` plus `MD/README.md` for any new plan/handoff.
8. Verify: compile with `core.assembleBscript`; run `node tools/run-all-tests.js`; audition
   in Sound Studio/emulator at multiple volumes; confirm timing/FPS and no clipping; check
   `git status` and report exactly what changed/verified and what remains uncertain.

If the user asks for voice lines or PCM clips instead of synth music, stop and refer to
[`DIGITAL_SAMPLE_PLAYER_PLAN.md`](DIGITAL_SAMPLE_PLAYER_PLAN.md) - do not fake them with
the synth or commit extracted audio.
