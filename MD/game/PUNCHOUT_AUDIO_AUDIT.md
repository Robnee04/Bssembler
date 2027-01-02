# Punch-Out!! Audio Capability Audit (Stage 8 Input)

Status: **Stage 0/2 reference audit + Stage 2 audio format extraction completed (2027-01-02)**. Read-only review of Bssembler's audio engine, tooling, and authoring formats to plan the Stage 8 NES APU music/SFX/DMC port. No engine, sound, or asset code was changed for this audit. Companion reference tools: `tools/punchout/refnes/apu-trace.mjs` (NES APU register trace + decoders) and `tools/punchout/audio-format.mjs` (Stage 2 DMC/table/sequence extractor, bank-6 DAC simulator, trace classifier, CLI). Stage 2 verified data formats, corrections, trace statistics and the concrete conversion plan are in section 7; test suite: `tests/punchout-audio-format-test.mjs`.

Files reviewed: `src/pages/documentation.html` (Sound guide + op cards), `src/engine/emulator.js` (sound/PCM sections), `src/engine/sample-core.js`, `soundEditor/sound-core.js`, `soundEditor/sound-engine.js`, `tools/make-sample-bank.mjs`, `tools/make-*-theme.mjs`, `examples/music_demo.bs`, `examples/sample_player_demo.bs`, `examples/sfx_scheduler_demo.bs`, `examples/sound_demo.bssound.json`, `tests/sample-*.js`, `tests/sample-bank-test.mjs`, `MD/engine/AUDIO_MUSIC_CONVERSION_HANDOFF.md`, `MD/engine/DIGITAL_SAMPLE_PLAYER_PLAN.md`.

## 1. Synth path (WAVE / SNDC / PATCH / PTAB)

- **Five monophonic channels (0-4)**, one active voice per channel. Default waveforms: `0` square (ch0), `1` sawtooth (ch1), `2` triangle (ch2), `3` band-passed noise (ch3), `4` sine (ch4). `WAVE(channel, wave)` changes future notes only; `SNDC(channel, note, octave, duration)` starts a note; `SND` is the legacy channel-=wave form. Changing a note on a channel fades the old voice out over ~10 ms (`fadeOutSoundVoice`, `startChannelSound` in `emulator.js`). Reset restores per-channel default waves.
- **Pitch/duration**: frequency is `440 * 2^((octave-4)+(note-9)/12)` (A4 = note 9, octave 4); duration is in **10 ms ticks**, 1-255 (max 2.55 s; `0` ignored). Tracker cells clamp note 0-11, octave 0-8. There is no vibrato, pitch bend, portamento, or true note-off; a note simply ends (with a 5 ms fade in the default patch, or release tail).
- **Patches** (`PATCH channel, preset` + `PTAB baseAddress`): preset 0 is the built-in default (instant full volume, no envelope, 50% square, channel waveform). Presets 1..N live in a RAM byte table: byte +0 = count, then 7-byte records `[wave, attack, decay, sustain, release, volume, pulseWidth]`. `wave` 0-4 overrides the channel wave, 255 keeps it. Attack/decay/release are 10 ms ticks; sustain/volume 0-255; pulse width 0-255 is clamped 1-254 (128 = 50%), affects only square wave 0 and uses a 32-harmonic `PeriodicWave` (`getPulseWave`). `PATCH` applies to future notes only and is read from RAM at `PATCH` time; reset clears the table address and restores preset 0.
- **Noise channel** is random white noise (`Math.random`) through a `BiquadFilter`
  (`bandpass`) centered on the note frequency, not a periodic LFSR; pitch selects the
  band center. It has no metallic/short-mode or 15-bit noise period table.
- **Mix/master**: per-note gain (UI volume sampled at trigger, optionally scaled by
  `patch.volume/255`; default patch is not scaled) -> `soundMasterBus` ->
  `DynamicsCompressor` limiter (threshold -3, knee 0, ratio 20, attack 0.001, release
  0.15) -> master gain 0.85 -> destination. Retriggered notes fade out over ~10 ms while
  the new note starts, so slow attacks can leave holes/crunch (see
  `AUDIO_MUSIC_CONVERSION_HANDOFF.md`; Castle presets use attack 1 tick).
- **Hard limits**: 5 channels total shared by music and SFX; 255 preset records max; no
  arbitrary user waveforms, stereo, pan, or per-note envelope; durations >255 ticks must
  be split into same-pitch sustains.

## 2. PCM sample voices (BSMP / IMA ADPCM / SMP)

- **Four dedicated PCM voices (0-3)**, separate from synth channels 0-4 (8-channel total
  capacity: 5 synth + 4 PCM). They do not use `WAVE`/`PATCH`/`PTAB`.
- **Instructions** (appended opcodes, `sketch.js`/`sound-core.js` ARGS tables):
  `SMPTAB(bank, offset)` (opcode 112) selects a BSMP v1 directory in ROM bank 0-255
  without changing `ROMB`; offset is a u16 register-pair operand (3-byte encoding).
  `SMP(voice, sampleId, volume)` (113) starts a sample; volume 0-255 scales UI volume.
  `SMPSTOP(voice)` (114) fades a voice (~10 ms). Retriggering a voice fades the old
  buffer before starting the new one. Reset clears voices and the `SMPTAB` selection;
  Stop/popup-close fade active PCM voices; ROM import or `XPT16` clears the decode cache.
- **Format** (`src/engine/sample-core.js`, `DIGITAL_SAMPLE_PLAYER_PLAN.md`): BSMP v1
  little-endian directory at `bank * 65536 + offset`: 8-byte header (`BSMP`, version 1,
  header size 8, u16 entry count <=256) then 16-byte entries: 24-bit absolute payload
  address, 24-bit encoded byte count, 24-bit decoded frame count, u16 sample rate
  (**8000-65535 Hz**; plan deviation due to u16), codec (1 = IMA ADPCM 4-bit mono, low
  nibble first, predictor/index reset at 0; 2 reserved for u-law), flags (bit 0 =
  whole-sample loop only), 3 reserved bytes. Directory must fit one 64 KiB bank;
  payloads may cross banks and live anywhere in the 16 MB ROM.
- **Playback/cache**: first `SMP` decodes IMA ADPCM synchronously into an `AudioBuffer`
  and caches it by ROM version + entry fields (cache cap 16 MB of Float32 PCM); later
  triggers reuse it. No pitch shift, pan, per-sample ADSR, loop start/end points, or
  playback-position readback; whole-sample loop repeats frame 0..end. Web Audio handles
  output resampling. `examples/sample_player_demo.bs` demonstrates one-shots, loop,
  two voices, volumes, keys, and `smpstop`; its bank is `examples/sample_player_demo.bsrom`
  (three synthetic 16 kHz samples at bank 3 offset 64).
- **Authoring** (`tools/make-sample-bank.mjs`): Node built-ins + `sample-core.js` +
  `romEditor/rom-core.js`. Inputs must be uncompressed PCM16 mono RIFF WAV (float/stereo/
  compressed rejected). Resamples with a windowed-sinc filter (radius 8), optional
  `--normalize-db` peak normalization (refuses >0 dBFS), IMA encodes, lays out directory
  then 16-byte-aligned payloads, writes a sparse `.bsrom` + JSON manifest, and prints
  `smptab(bank, offset)`. CLI flags: `--bank`, `--offset`, `--rate <Hz|keep>` (default
  16000), `--normalize-db`, `--loop <ids|all>` (whole-sample), `--out`, `--manifest`.
  Size math: 4-bit IMA = 0.5 byte/frame; at 16 kHz = 8,000 B/s, so one 64 KiB bank holds
  ~8.19 s of audio (minus directory/alignment). A 256-entry directory needs 4,104 bytes.

## 3. Sound Studio, data model, and SFX scheduler

- **Project model** (`soundEditor/sound-core.js`, `.bssound.json`, `format: "bssound"`,
  version 1): `title`, `stepTicks` (10 ms ticks, 1-255, default 12), `rowsPerPattern`
  (1-128), `loop`, `channelWaves[5]`, `channelRoles[5]` (`music`/`sfx`/`reserved`),
  `patches` (<=255 records), `channelPatches[5]`, `patterns` (<=255; each has `rows`, each
  row 5 cells `{note 0-11, octave 0-8, duration 1-255, wave 0-4|null, patch|null}`),
  `order` (<=255 pattern ids), `sfx` (<=255; each `{id,name,description,priority 0-255
  (default 128), events}` and events `{delay 0-255, channel 0-4, note, octave, duration,
  wave, patch}` sorted by delay, <=512 events per SFX), and `export` placement settings
  (`songBase/songBank/songRomOffset`, `sfxBase/sfxBank/sfxRomOffset`).
- **Constants**: `MAX_TICKS = 255`, `MAX_ROWS = 128`, `SCHEDULER_VOICES = 4`,
  `SCHEDULER_STATE_BYTES = 10` (5 channel timers + 5 channel owner-priority bytes).
- **Packing/export**: `packPattern` uses event-mask and wave-mask bytes (plus patch-mask
  and per-note wave/patch bytes only when the project defines presets; projects without
  presets stay byte-identical to the original format). `packSong` emits order list,
  pattern count, u16 offsets, pattern streams, then an optional shared preset table.
  `packSfxBank` stores count, u16 offsets, and 5-byte events (6 with presets).
  `packSfxScheduler` stores per SFX priority + event count + events. `exportProject`
  supports `song-standalone`, `song-player`, `song-data`, `sfx-bank`, `sfx-data`,
  `sfx-scheduler`, `direct-pattern`, `direct-sfx`. Standalone songs embed data after
  `EXT`/`BMP` and enable `oclk(1)`; the reusable player exposes `_snd_tick` and copies
  tables with `romb`/`ipt16`. `encodeBsrom` places one block inside one 64 KiB bank.
- **Existing generators**: `tools/make-castle-theme.mjs` (SM64 sequence JSON -> 5 channel
  tracker, 20 ms rows, dedup bars, presets), `tools/make-bobomb-battlefield-theme.mjs`
  (MIDI -> 5 channels incl. noise-band drums), `tools/make-dire-docks-theme.mjs` (drum-free
  five-voice cover), `tools/make-metal-cap-theme.mjs` (25 presets, pulse widths, noise
  percussion, per-cell patch changes). Generated examples: `*.bssound.json`, `*.bs`,
  `*_player.bs`, `*.bsrom`. `examples/music_demo.bs` is hand-written 5-voice WAVE/SNDC;
  `examples/sfx_scheduler_demo.bs` is a generated 5-SFX priority mixer demo.
- **SFX priority mechanics** (`sound-core.js` `buildSfxScheduler`/`_snd_sfx_play`,
  `_snd_sfx_tick`): up to **4 concurrent effect slots**; priority 0-255, higher wins;
  when all slots are busy the lowest-priority slot is replaced only if new priority >=
  that slot's priority, otherwise the request is dropped. A **channel guard** tracks a
  10 ms remaining-time counter and owner priority per synth channel: a due event is
  skipped while its channel still sounds for a higher-priority effect (equal/higher
  priority takes the channel). `_snd_sfx_tick` uses `TIME16` milliseconds, converts to
  10 ms ticks (single call capped at 32 ticks), and never uses `DLY`. SFX banks use
  `WAVE` + `SNDC` (opcode bytes via compact table data) and are non-blocking; the
  callable-bank export uses blocking `dly`.
- **Tests**: `soundEditor/test-core.js`, `tests/sample-core-test.js` (codec/directory),
  `tests/sample-instruction-test.js` (opcode/ARG drift), `tests/sample-playback-test.js`
  (emulator PCM lifecycle), `tests/sample-bank-test.mjs` (WAV->BSMP CLI, BSROM, example).
  Live browser audition is required for actual audio/limiter behavior.

## 4. Mapping the NES APU onto Bssembler

NES NTSC APU reference (constants/decoders in `tools/punchout/refnes/apu-trace.mjs`,
CPU 1,789,773 Hz): two pulse channels (4 duty cycles 12.5/25/50/75%, 11-bit timer, length
counter, envelope, sweep), one triangle (11-bit timer, linear counter, 32-step triangle,
no volume), one noise (15-bit LFSR long/short modes, 16 NTSC periods 4-4068 cycles),
one DMC (1-bit delta PCM, 16 rates 4181.7-33143.9 Hz, 7-bit direct load, loop/IRQ,
sample address `$C000 + 64*n`, length `16*n + 1` bytes), `$4015` status/enable, and
`$4017` frame counter (4/5-step, IRQ inhibit).

Proposed channel mapping:

| NES APU | Bssembler target | Notes |
| --- | --- | --- |
| Pulse 1 | Synth channel, square `wave 0`, preset pulse width 32/64/128/191 -> ~12.5/25/50/75% | Duty via shared preset (switch costs bytes); per-note volume/decay via ADSR preset or note duration. |
| Pulse 2 | Second synth channel, square `wave 0` | Two pulse voices fit two of five channels; both also carry music/SFX/arps. |
| Triangle | Synth channel, triangle `wave 2` | Flat-volume bass line; linear counter approximated by gate/duration or preset. |
| Noise | Synth channel, noise `wave 3` | Band-passed white noise pitched by note/octave; approximates NES noise periods with short envelope presets for percussion. |
| DMC | PCM voices 0-3 via BSMP/IMA ADPCM | Decode 1-bit DMC delta stream to PCM, resample, encode 4-bit IMA; whole-sample loop only; 4 voices can cover DMC + extra SFX/voice clips. |

- **Pitch**: NES timers map exactly to Hz via `CPU/(16*(t+1))` (pulse) and
  `CPU/(32*(t+1))` (triangle); Bssembler synth accepts only semitone `note`/octave, so
  quantize to 12-TET (or shift octave) and accept detune/sweep loss.
- **Envelopes/sweep**: NES per-channel volume envelope/decay/loop, sweep pitch slides,
  and length-counter gates have no direct per-channel hardware equivalent. Approximate
  with shared ADSR presets, split sustained notes, and explicit rapid SNDC note steps for
  sweeps/arpeggios; there is no runtime pitch bend or per-note envelope.
- **DMC**: DMC output is 1-bit delta PCM at 4-33 kHz (7-bit accumulator); decode to
  linear PCM (stateful predictor, clamp 0-127) in Node, resample to >=8 kHz (16 kHz
  matches the BSMP default and existing voice plan), encode with `make-sample-bank.mjs`.
  Four PCM voices cover multiple clips concurrently; note BSMP has no per-sample loop
  points/IRQ or pitch shift, so DMC loops/retriggers must be baked or triggered by code.

## 5. Proposed Stage 8 conversion/export pipeline

1. **Reference capture**: in the Stage 2 `refnes` harness, construct `APUTrace` and call
   `write(addr, value, cpuCycle, frame)` for every CPU write to `$4000-$4013`, `$4015`,
   `$4017` (ignore `$4014`). Use `frame` = NES frame index and `cpuCycle` = CPU cycle.
   Save deterministic JSONL under git-ignored `punchout-assets/reference/` together with
   scenario/trigger metadata (menu, intro, hit, KO, count, win/loss, ending).
2. **Trace analysis**: use the exported decoders/constants (`decodePulse1/2`,
   `decodeTriangle`, `decodeNoise`, `decodeDmc`, `decodeStatus`, `decodeFrameCounter`,
   rate/period tables) to reconstruct per-channel state: timer/frequency, duty, envelope
   level/period, length counter, sweep, noise period/mode, DMC rate/addr/length and
   `$4015` enable/status events. Segment into note events (start/end frame + cpuCycle,
   pitch, gate, envelope), SFX one-shots, DMC clips, loop points, and tempo/beat grid
   (NES frame counter / driver tick). Write a compact derived manifest (no raw ROM data
   in git) with provenance.
3. **Authoring conversion**: generate a 5-channel `.bssound.json` project with a
   deterministic Node script modeled on `tools/make-castle-theme.mjs`/`metal-cap-theme`:
   map channels per section, choose `stepTicks`/`rowsPerPattern` so bars fit <=128 rows
   and note durations fit <=255 ticks (split sustained notes), create presets from NES
   duty/envelope shapes (pulse width + ADSR approximations), fold noise into percussion
   patterns, and map SFX into the SFX bank with priorities. Quantize to 10 ms/row grid
   and record quantization error/alignment stats.
4. **Sample export**: decode DMC payloads from ROM to temporary PCM16 WAVs, resample and
   normalize (`--normalize-db -1` or mix-aware headroom), encode with
   `tools/make-sample-bank.mjs` into a BSMP `.bsrom` (bank/offset per Stage 3/4 budget),
   and keep the manifest/entry IDs aligned with the sound project. For non-DMC sampled
   instruments or extra voices, consider short PCM one-shots only if voice budget allows.
5. **Runtime integration**: emit song player/data or standalone blocks plus SFX scheduler
   data (`exportProject` kinds) and a bank allocation map. Call the SFX tick once per
   60 Hz gameplay frame; drive tracker rows at their tick cadence; map gameplay events to
   musical/SFX/PCM trigger IDs including priority; call `smptab` once and trigger DMC
   voices with `smp(...)` / `smpstop(...)`. Document deviations for approximated timbre.
6. **Verification**: deterministic tests comparing generated event schedules to reference
   `APUTrace` frames/cycles within an agreed tolerance; replay alignment tests; live 60
   FPS check with music + SFX + PCM; manual listening at multiple volumes; hash/golden
   checks. Register new suites in Stage 9 (do not assume `tools/run-all-tests.js` picks
   up `tests/punchout-*.mjs` automatically; it has an explicit suite list).

## 6. Risks and open unknowns

- **Polyphony/voice stealing**: only 5 monophonic synth channels exist; 4 SFX slots and
  the per-channel guard only protect SFX-vs-SFX, not music channels (SFX can overwrite
  music notes on the same synth channel). NES music + SFX + crowd/referee events may
  need channel allocation, muting/priority policy, or PCM pre-rendered layers. PCM
  voices (4) are separate but unpitched/one-shot-oriented (loops only whole-sample).
- **Timbre fidelity**: shared presets only (no per-note arbitrary duty/envelope except
  preset switches), 32-harmonic pulse vs NES 4-step duty, no NES triangle linear-counter
  nuance, noise is band-passed white noise (no short-mode metallic LFSR), no sweep or
  vibrato; triangle/saw/square choices on NES channels are approximations.
- **Timing/alignment**: NES CPU cycles/frames (~60.0988 Hz) vs Bssembler 60 Hz `SYN`,
  10 ms SNDC/tracker ticks and 20 ms default rows; SFX scheduler uses `TIME16` ms
  quantized to 10 ms; retrigger crossfade (~10 ms) and attack timing can shift onsets;
  no PCM position/end readback. Agree on tolerance and verify against trace frame/cycle
  timestamps; watch tempo drift over long loops.
- **Sample rate/size budgets**: BSMP rates 8000-65535; DMC rates below 8 kHz need
  resampling; IMA ADPCM ~27 dB SNR (voice plan) may soften DMC speech; 16 kHz IMA is
  8,000 B/s (~8.19 s per 64 KiB bank), directory up to 4,104 B in one bank, max 256
  entries; 16 MB total ROM shared with graphics/code; decoded cache capped at 16 MB;
  no streaming. Estimate total DMC/voice seconds from Stage 1 audio data before locking
  sample rate/quality.
- **ROM bank usage**: sound data blocks must fit one 64 KiB bank (`encodeBsrom`), sample
  directories fit one bank (payloads may span banks), and runtime `romb` switches for
  song/SFX loaders/data must not conflict with graphics/other banks; `smptab` ignores
  `ROMB` but payload placement must avoid overwriting data. Reserve bank allocations in
  the Stage 3/4 map.
- **Open unknowns (need Stage 1/2 data)**: actual song/SFX/DMC inventory, loop points,
  driver tick rate, whether DMC voice clips are usable, exact SFX/music interactions,
  and acceptable listening/alignment tolerances are not yet known from the ROM audit;
  they must be measured from the reference harness traces before conversion.
  *(Resolved in section 7: all items above are now measured/decoded for the boot/title
  path and the cue/SFX/DMC tables; remaining limits are listed in section 7.7.)*

## 7. Stage 2 audio format extraction (2027-01-02)

Status: **implemented and verified**. Tool: `tools/punchout/audio-format.mjs` (library
+ CLI, Node built-ins only); test: `tests/punchout-audio-format-test.mjs` (332 checks,
passes). Generated outputs (git-ignored) live under `punchout-assets/audio/`:
`dmc.json`, `dmc/sample-<0..7>.bin`, `dmc/sample-<0..7>.wav`, `bank6-dac.json`,
`bank6-dac.bin`, `bank6-dac.wav`, `cues.json`, `audio-tables.json`,
`apu-trace-summary.json`, `audio-format-summary.json`, `extract-manifest.json`.
Two consecutive CLI runs (`--extract --tables --trace --summary`) produced byte-identical
files (manifest SHA-256 `7f5ff7559ec0008f44fa6bbcff55ac962ea0752b2fe06de259b7ec3d14d5b83b`).
This section is the authoritative Stage 2 reference for Stage 8; no Bssembler engine
or sound-asset code was changed.

### 7.1 Corrections / clarifications to earlier sections

- **`$06BF-$06C2` are not audio.** They are palette/scroll fade state: `$06C0-$06C2`
  are read/written by palette fade `$A06B` (`$A074/$A07B/$A07F/$A082/$A08C/$A090`) and
  scroll update `$BDB1` (`$BDB7-$BDF9`), and `$A234` clears `$06BF-$06C2`. In the
  240-frame trace they receive only 4 init writes at `$A23F` (frame 3) and are never
  touched by bank 8/6 audio code. Only `$F0-$F7` are audio request/state variables.
- **Bank-6 `$9000` is a blocking direct-load DAC music player**, not a DMC delta
  sample player. It writes `$4011` directly from a 2-bit delta stream (`$9200-$9CFF`)
  and is taken on cold boot via `$A293-$A29A` only while `$013F==0`; it runs for
  frames 4..202 (~199 frames) with bank-8 NMI audio ticks suspended, then returns.
  It uses `$4011` only (`$4010/$4012/$4013` are not driven by this routine).
- **All DMC samples use rate index 15 = 33,143.944 Hz** (`$4010=$4F` for table entry 1
  with loop bit, `$0F` for the others), so no sub-8 kHz DMC resampling is needed.
  The earlier general note in section 4 ("DMC rates below 8 kHz need resampling") does
  not apply to Punch-Out's ROM data.
- **DMC payload region size:** the 7 real samples are $E000-$F3B0 inclusive = 5,041
  bytes, not 5,042. DMC length decoding is `(lenReg<<4)+1`, and adjacent samples share
  one boundary byte (6 overlaps): `$EC00`, `$ECC0`, `$EE80`, `$F000`, `$F140`, `$F2C0`.
  Entry 0 is a 1-byte placeholder at `$C200` (bank 14) and is not part of the region.
- **`$F53C-$F869` table breakdown:** `$F53C-$F5BB` = 64-entry big-endian period table;
  `$F5BC-$F673` = 184-byte duration table; `$F674-$F713` = 160-byte pulse
  control/envelope table; `$F714-$F73B` = 40-byte noise volume-envelope table;
  `$F73A + token` = noise instrument triples (tokens `$02..$2A` step 4; last length byte
  overlaps `$F766`); `$F766-$F775` = DMC sample table; `$F776-$F869` = per-SFX tables.
- **`$F0-$F7` semantics (VERIFIED from handler code + dynamic triggers):**

  | Var | Meaning |
  | --- | --- |
  | `$F0` | Pulse-1 SFX request: 0 none, `1..$18` cue ID, `$80` stop; cleared at `$8013` each tick. |
  | `$F1` | Pulse-2 SFX request: 0 none, `1..$15` cue ID, `$80` stop; cleared at `$8015`. |
  | `$F2` | Music request: 0 none/continue, `1..$1A` / `$1D..$1F` cue ID, `$1B/$1C` or bit 7 set = stop; cleared at `$8017`. |
  | `$F3` | DMC sequence request: 0 none, `1..7` sample index, `$80` stop; cleared at `$8019`. |
  | `$F4` | Active pulse-1 SFX cue/state ID (set by `$F494/$F4EF/$F518`). |
  | `$F5` | Active pulse-2 SFX cue/state ID (set by `$84B1` handler block). |
  | `$F6` | Active music cue ID (set from `$F2` at `$8969`; cleared at `$8902`). |
  | `$F7` | Active DMC sample index (set at `$8040`; 0 idle; 1 is the special looped track). |

### 7.2 DMC sample table and extraction (VERIFIED)

Bank 8 `$8025-$8084` reads `[$F766+2Y]` as `$4012` and `[$F767+2Y]` as `$4013`;
`$4012` decodes to sample address `$C000 + (value<<6)`, `$4013` to length
`(value<<4)+1`. `$4010` is `$4F` for Y=1 else `$0F`; `$4015` is written `$0F` then
`$1F`. Trigger `$F3=1` at fixed `$A8C1`/`$A907` (and scene scripts) plays samples
1..6 in order: each gets `$071E` dwell = 14 ticks and `$071F` gate = 5 ticks (3 if
index 7); at dwell expiry `$801C` advances to the next index, and `$F7>=6` stops with
`$4015=$0F`. Sample index 1 is special: `$F7==1` returns early at `$8084`, so looped
sample 1 plays continuously (matching `$4010=$4F`). Table at `$F766-$F775` (file
offset `0x1f776`):

| # | table | `4012` | `4013` | CPU range (inclusive) | Bank | Bytes | File off | `$4010` | Rate (Hz) | Loop | Dur (s) | SHA-256 (raw payload) |
| ---: | --- | ---: | ---: | --- | ---: | ---: | --- | --- | ---: | --- | ---: | --- |
| 0 | `$F766` | `$08` | `$00` | `$C200-$C200` | 14 | 1 | `0x1c210` | `$0F` | 33143.944 | no | 0.000241 | `452ba1ddef80246c48be7690193c76c1d61185906be9401014fe14f1be64b74f` |
| 1 | `$F768` | `$80` | `$C0` | `$E000-$EC00` | 15 | 3073 | `0x1e010` | `$4F` | 33143.944 | yes | 0.741734 | `64a738772d6c5404411b846ec26c39545759809d03914a119f1f4457c30f4ae3` |
| 2 | `$F76A` | `$B3` | `$1C` | `$ECC0-$EE80` | 15 | 449 | `0x1ecd0` | `$0F` | 33143.944 | no | 0.108376 | `1c7d460ccf0e00ff4d341c7bb859000f2109f2648b2e2e4e70a99674ed9c2c71` |
| 3 | `$F76C` | `$BA` | `$18` | `$EE80-$F000` | 15 | 385 | `0x1ee90` | `$0F` | 33143.944 | no | 0.092928 | `918dab856ede41ede28d946961f3b9ee7b4e31a292db2c5b30b195439073a914` |
| 4 | `$F76E` | `$C0` | `$14` | `$F000-$F140` | 15 | 321 | `0x1f010` | `$0F` | 33143.944 | no | 0.07748 | `57c601d159242859a1247ff012785f2122a0d3b684b6799a2388cc0c49968f5a` |
| 5 | `$F770` | `$C5` | `$18` | `$F140-$F2C0` | 15 | 385 | `0x1f150` | `$0F` | 33143.944 | no | 0.092928 | `1c09d3e10a08b9bc89dd56fa29602f9ff85bf73f89410f67e99366b67c1c99c1` |
| 6 | `$F772` | `$CB` | `$0F` | `$F2C0-$F3B0` | 15 | 241 | `0x1f2d0` | `$0F` | 33143.944 | no | 0.058171 | `55fe924cab0af0d39c62fa6d65724ed7a03708621d4e130260eee9aeee089d97` |
| 7 | `$F774` | `$B0` | `$0C` | `$EC00-$ECC0` | 15 | 193 | `0x1ec10` | `$0F` | 33143.944 | no | 0.046585 | `7a46e54afcac00ea93ed539bf068f3496f6048f5b23fefea4a33bd4d76370b26` |

DMC decode: per byte LSB-first, bit 1 = `+2`, bit 0 = `-2`, accumulator clamped
`0..127` (starts 0); exported WAV uses PCM16 `clamp(-32768,32767,(level-64)*512)` at
rounded rate 33144 Hz. `tools/make-sample-bank.mjs` can consume the exported WAVs
directly (resample to 16 kHz, IMA encode). Entry 0 is a placeholder (`$C200`, 1 byte)
and should be skipped or kept only for table-index alignment.

### 7.3 Bank-6 `$9000` boot DAC player (VERIFIED numerically)

CPU `$9000-$9121` (file offsets `0xd010-0xd131` region; code `$9000-$9121`):
- Init `$9000`: clear `$07E0/$07E1/$07E2`, set `$07C6=8` (delta block 1), call `$9030`.
- Pointer `$FE/$FF` starts `$9200`; wraps at `$9D00` back to `$9200` (11 pages,
  2,816-byte stream at `$9200-$9CFF`, file `0xd210-0xdd0f`, SHA-256
  `b57a50a894f8a22245d2a0355c35eae3776493932e36d707cf7a38f9995b21ed`).
- Each byte yields 4 x 2-bit deltas (LSB pair first). Index =
  `(c4 >= $40 ? 4 : 0) | (nibble & 3) | mode` into signed delta window
  `$911A + index` (blocks 1..15 at offsets `$08..$7F`, i.e. `$9122-$9199`; block 0
  overlaps code and is never used because initial mode is 8). Accumulator `$07C4`
  adds the signed delta, clamps 0..255, and writes `$4011 = acc >> 1`.
- Every 256-byte page wrap (and at init) `$9038` increments `$07E0` and checks:
  - page thresholds table `$90C2-$90DB` (26 bytes) = `[1,2,3,4,6,12,17,20,22,23,24,
    26,28,32,37,40,41,42,43,44,45,46,47,48,49,50]`; a match advances `$07E1`;
  - mode table read as `$90DB+Y` (`Y=$07E1`): index 0 (`$90DB`=`$32`) is unused, modes
    for Y=1..25 are `20 40 60 70 78 70 68 60 58 50 58 60 68 70 68 60 58 50 48 40 38 30
    28 20 10`, and Y=26 reads `$90F5=0` → RTS;
  - pulse-trigger table `$90F6-$90FD` (8 bytes) = `[1,6,11,16,32,37,42,47]`; each match
    increments `$07E2` and calls `$90FF`, which programs fixed pulse registers
    `$4000=$88,$4004=$88,$4001=$7F,$4005=$7F,$4003=$08,$4007=$08,$4002=$96,$4006=$22`.
    Byte `$90FE=$78` is never reached in the 50-page run.
- Termination occurs mid-byte at page 50 after 12,545 bytes / 50,177 `$4011` writes
  (output SHA-256 `98bd799c4ecb7361359e40d306719a20ca3b37abff07e74e23a9fdd6031c91d2`,
  last output level 18, final accumulator 36).
- `simulateBank6Dac()` reproduces **all 50,177** `$4011` values in the reference trace
  frames 4..202 with zero mismatches. `bank6-dac.wav` is written at 15,198 Hz
  (trace-measured average spacing 117.760 CPU cycles ≈ 15,198.47 Hz; WAV uses the same
  `(level-64)*512` PCM mapping).

### 7.4 Music engine, tables, descriptors and sequence grammar (VERIFIED)

Bank-8 data layout (PRG bank 8, file offset `0x10010 + (addr-$8000)`):

| CPU range | File start | Contents |
| --- | --- | --- |
| `$8FFF-$901E` | `0x1100f` | 32-byte cue start-offset table into `$9000` playlist bytes |
| `$9000-$906D` | `0x11010` | playlist bytes: descriptor offsets, 0 terminates playlist |
| `$906E-$9165` | `0x1107e` | 31 contiguous 8-byte descriptors (`base1=$9069+Y` for cue<`$10`, `base2=$90DE+Y` for cue>=$10`) |
| `$9166-$9CFF` | `0x11176` | channel stream data (per descriptor; offsets into this block via descriptor pointer) |
| `$9D00-$9FFF` | `0x11d10` | zeros |

Bank-15 tables (PRG bank 15, file offset `0x1E010 + (addr-$E000)`):

| CPU range | File start | Contents / use |
| --- | --- | --- |
| `$F53C-$F5BB` | `0x1f54c` | 64 big-endian 11-bit period entries (2 zero, then 62 pitches C2..C#7; index n token byte = 2n; pulse Hz = 1789773/(16*(p+1)), triangle = half) |
| `$F5BC-$F673` | `0x1f5cc` | 184-byte duration table; duration command `0x80..0xFF` → `table[desc.durBase + (b&$1F)]` ticks; ROM bases `$17,$45,$5C,$73` |
| `$F674-$F713` | `0x1f684` | 160-byte pulse control/envelope values; pulse stream control byte = `table[envParam + decayIndex]` (env params `$00,$10,$20,$60,$70,$80`; decay index from `$0708/$0709`, see `$8A9B-$8AAE` / `$8B45-$8B5B`) |
| `$F714-$F73B` | `0x1f724` | 40-byte noise volume envelope waterfall (indexed `$0720` from `$27` down) |
| `$F73A+token` | `0x1f74a` | noise instruments: token = byte offset, observed tokens `$02,$06,$0A,$0E,$12,$16,$1A,$1E,$22,$26,$2A` → 3 bytes `[400C ctrl, 400E period, 400F length]`; token `>=$26` also decays via `$F714`; `$2A` length byte reads `$F766=08` |
| `$F766-$F775` | `0x1f776` | DMC table (section 7.2) |
| `$F776-$F869` | `0x1f786` | SFX-specific tables (`$F776` 8-byte pulse1 sweep values; `$F77D` 17 noise values; `$F78D` 11 noise values; `$F797` pulse ctrl; `$F79C` 16 pulse notes; `$F7AC/$F7BC` pulse note tables; `$F7CC/$F7EB` 31 pulse ctrl/period values; `$F809` noise values; `$F80F/$F816/$F81A/$F81E/$F822/$F82E/$F835/$F845/$F854/$F858` pulse2/arpeggio tables) |

Descriptor (8 bytes at `base + playlistByte`):

| Offset | Destination | Meaning |
| ---: | --- | --- |
| +0 | `$070D` | duration-table base offset |
| +1 | `$F8` | stream pointer low byte |
| +2 | `$F9` | stream pointer high byte |
| +3 | `$0722` | triangle stream offset |
| +4 | `$FD` | pulse-1 stream offset |
| +5 | `$0723`/`$070C` | noise stream offset (and noise loop restart offset) |
| +6 | `$071C` | pulse-2 envelope/vibrato parameter |
| +7 | `$071D` | pulse-1 envelope/vibrato parameter |

Channel stream grammar (all streams share pointer `$F8/$F9`; each has its own cursor
and default duration `$0704-$0707`; duration tokens set the channel default; durations
count NMI frames):

- **Pulse 2** (`cursor $FC`, offset 0; master stream, writes `$4004/$4005/$4006/$4007`):
  `0x80..0xFF` = set default duration; `0x00` = end descriptor → advance playlist
  (restart from first descriptor if active cue ID >= `$1A`, else clear `$F6`); `0x02`
  = rest; even `0x04..0x7E` = note (period index token/2). First ROM descriptor
  (`$93E2`) is exactly `83 42 00`.
- **Pulse 1** (`cursor $FD`, descriptor +4; writes `$4000/$4001/$4002/$4003`):
  `0x80..0xFF` duration; `0x00 xx` = set `$070E` sweep byte written to `$4001`
  (no sweep tokens occur in ROM music streams); `0x02` rest; even `0x04..0x7E` note.
- **Triangle** (`cursor $0722`, descriptor +3; writes `$4008/$400A/$400B`): same
  duration/rest/note tokens; `$071D`/pulse gating quirk at `$8B99`; no triangle stream
  uses token `0x00` in ROM. Note frequency is half pulse for the same period.
- **Noise** (`cursor $0723`, descriptor +5; enabled only when non-zero; writes
  `$400C/$400E/$400F`): `0x80..0xFF` duration; `0x00` wraps cursor to descriptor
  noiseOffset (internal loop); other byte = instrument table offset (never 0; observed
  set above). Noise rests are not a special token; silence uses volume/period values.
- **Envelope/vibrato:** for pulse2/pulse1, descriptor bytes `$071C/$071D` select
  envelope control values from `$F674` when `< $80` (counter `$0708/$0709` init `$3F`
  or `$7F`) or the ±1 timer-low vibrato path `$F45E/$F463/$F472` when `>= $40`;
  exact first-tick check: cue 2 descriptor `$909E` (`p2Env=$70`) yields control byte
  `$F674[$70+($3F>>2)] = $9A`, matching trace `$4004=$9A` at frame 207.
- **Tick timing:** bank-8 `$8000` runs once per NMI/PPU frame = 341×262/3 = 29,780.667
  CPU cycles = 60.0988 Hz (16.639 ms). Duration table values are ticks. A new event is
  loaded on the tick its channel counter reaches 0; segment tick count includes the
  end-detection tick (cue 2 = 29 + 449 = 478 ticks; trace clears `$F6` on frame 684
  after request on frame 206/207, i.e. 477 active frame steps + end tick).

Verified cue catalog (active cues; `cues.json` holds full decoded events):
- **Cue `$02` — title/boot music (VERIFIED dynamic):** playlist `[$35,$15]`; descriptors
  `$909E` (`durBase=$17`, ptr `$93E2`, tri 5, p1 3, noise 0, env `$70/$60`) and `$907E`
  (`$9296`, tri `$4B`, p1 `$1A`, noise `$71`, env `$70/$60`); segments 29 + 449 = 478
  ticks (~7.95 s), non-looping. Segment 0 pulse2 `83 42 00` = G4 28 ticks, pulse1 and
  triangle rests; segment 1 has pulse2 18 notes, pulse1 42 events, triangle 35 events,
  noise 29 events (tokens `0x1E`/`0x26`). Trigger: fixed `$A51F LDA #$02; $A523 STA $F2`
  (also `$A521`), first boot only (`$013F==0`); active `$F6=2` at `$8969`.
- **Cue `$03` — menu/attract music (VERIFIED dynamic):** playlist `[$05,$0D,$15]`;
  descriptors `$906E` (`$9166`), `$9076` (`$91EF`), `$907E` (`$9296`); 449+449+449 =
  1347 ticks (~22.4 s), non-looping; per-segment events 37/21/17/8, 20/50/32/32,
  18/42/35/29 (pulse2/pulse1/triangle/noise). Trigger: fixed `$A4CA/$A4DE` (`$A4CC`
  menu/attract sequence sets `$F2=3`).
- **Cue `$1F` (31) — Glass Joe fight music (VERIFIED dynamic):** playlist
  `[$58,$60,$68,$70]`; descriptors `$9136` (`$9C5A`), `$913E` (`$9CCD`), `$9146`
  (`$9D35`), `$914E` (`$9DA3`); segments 529+355+355+705 = 1944 ticks (~32.35 s),
  looping automatically because ID >= `$1A` (`$88FC` restarts at `$8969`). Event counts
  per segment: pulse2/pulse1/triangle = 17/17/48, 21/21/33, 23/23/33, 34/34/66; no
  noise stream; env params `$20/$20`. Dynamic: in both the no-input attract demo and
  a 1P match entry (`$06=1` Glass Joe), scene script opcode `$C70C` requested `$F2=0x1F`
  and the cue restarted about every 1941 frames (script re-trigger just before the
  1944-tick natural loop point).
- **Other verified active cues (ticks, descriptors):** `$01` 4043 (11 descriptors);
  `$04` 577 (`$90A6`/`$93E9`); `$05` 385; `$06` 265; `$07` 289; `$08` 313; `$09` 642
  (2×321); `$0A` 193 (`$90DE`/`$95D4`, requested in Glass Joe match intro; role
  HYPOTHESIS); `$0C` 2696 (8 descriptors); `$0D` 1347; `$0E` 265; `$10` 265; `$11` 385
  (`$90F6`/`$97A0`, requested when entering Glass Joe match; role HYPOTHESIS); `$12` 385;
  `$13` 265; `$14` 385; `$15` 385; `$1A` 1603 (3 descriptors, loop, requested at
  `$AD1F`/`$BD80`; scene context TBD); `$1D` 321 (loop); `$1E` 321 (loop). Empty playlists:
  `$0B,$0F,$16,$17,$18,$19,$1B,$1C`; cue 0 is invalid/no music. Request codes `$1B` and
  `$1C` stop music in `$88E2`; requests >= `$80` also stop.
- **Cue triggers:** fixed `$A51F/$A523` (`F2=2`), `$A4DA/$A4DE` (`F2=3`), `$A47E`
  (`F2=$80` stop), `$A750` (all `F0-F3=$80` stop each NMI while `$04 != $FF` in
  gameplay-mode branch), `$AC43` (`F2=$0E`), `$AC86/$ACA4` (`F2=4`), `$ACF4` (`F2=8`),
  `$AD1D`/`$BD82` (`F2=$1A`), `$AE84` (`F2=$80`). Bank-14 scene script opcode `$C70C`
  (jump target `$C550`): byte = `(id<<2)|channel`, channel 0..3 writes `$F0..$F3`
  with value `id` (or `$80` when bit 7 set); verified writes `$F0=$0C` from byte
  `0x30`, `$F2=$0A` from byte `0x2A`, `$F2=$1F` from byte `0x7E`, `$F3=1` from byte
  `0x07` etc.
- **SFX handlers (VERIFIED routine map, semantics HYPOTHESIS):** pulse-1 handler
  `$80CA-$88E1` switches on `$F0` IDs `0x01..0x18` (routine entry addresses `$8085`,
  `$80EB`, `$8124`, `$8170`, `$8190`, `$81F2`, `$8215`, `$8222`, `$8233`, `$8258`,
  `$8258`, `$82A2`, `$82D0`, `$82F2`, `$82FE`, `$830A`, `$8359`, `$8367`, `$8378`,
  `$8395`, `$83B2`, `$83CD`, `$8423`, `$8440`); pulse-2 handler `$84B1-$88DF`
  switches on `$F1` IDs `0x01..0x15` (`$848A`, `$84DC`, `$8523`, `$8553`, `$8575`,
  `$859D`, `$85DB`, `$85FA`, `$860D`, `$8646`, `$8681`, `$8694`, `$86BC`, `$86FC`,
  `$872B`, `$8753`, `$87F4`, `$8823`, `$885C`, `$887B`, `$88CF`). These are
  code-driven sequencers (not table streams) writing pulse/noise/triangle registers
  and RAM state `$0712-$072C`; helpers `$F494/$F4EF/$F518` initialize families,
  `$F4CD/$F4DD` mirror pulse1 control/timer onto pulse2. Observed in a Glass Joe fight
  trace: `F0=1,2,3,0xC..0x10,0x15`, `F1=9,0xA,0xB,0xC`, `F3=1/$80`; exact meanings
  (menu blip, punch/hit, whistle/bell/crowd, etc.) are not yet assigned.

### 7.5 Reference boot/title APU trace statistics (240 frames, VERIFIED)

Run: `runBootTitleTrace()` from `tools/punchout/audio-format.mjs` on the verified Rev 1
ROM (240 frames, deterministic; trace JSONL SHA-256
`8aafa4a656143882881a8587f0b9034ce2329a40728700c702cb303eb895d111`):
- **Totals:** 50,545 events, all `write` (0 reads, 0 dropped); frame span 2..239.
  By channel: dmc 50,179, frame 40, status 40, pulse1 109, pulse2 167, noise 4,
  triangle 6. By register: `DMC_DIRECT_LOAD` 50,178; `DMC_CTRL` 1; `FRAME_COUNTER` 40;
  `STATUS` 40; `PULSE1_CTRL` 43; `PULSE2_CTRL` 43; `PULSE1_SWEEP` 42; `PULSE2_SWEEP`
  42; `PULSE1_LENGTH_TIMER_HI` 9; `PULSE2_LENGTH_TIMER_HI` 10; `PULSE1_TIMER_LO` 15;
  `PULSE2_TIMER_LO` 72; `NOISE_CTRL` 2; `TRIANGLE_LINEAR_CTRL` 4; `TRIANGLE_TIMER_LO`
  1; `TRIANGLE_LENGTH_TIMER_HI` 1; `NOISE_PERIOD` 1; `NOISE_LENGTH` 1. No writes to
  `$4012/$4013`; `$4010` written once (value 0, fixed init at frame 2).
- **Boot DAC window:** bank-6 `$9000` `$4011` writes cover frames 4..202 (199 frames):
  50,177 writes; first CPU cycle 91,632, last 6,000,363; output levels 0..124;
  consecutive write spacing min 117 / median 117 / max 205 / average 117.760 cycles
  (≈15,198.47 Hz update rate; 205-cycle outliers occur at page wraps). Fixed init also
  writes `$4011=0` at frame 2 (cycle 57,351). `$4017/$4015` writes total 40: frame 2
  is fixed init (`$4017=$40`, `$4015=$0F`); frame 3 is one bank-8 audio tick
  (`$4017=$C0`, `$4015=$0F`); they are absent during frames 4..201 (NMI handler mode
  `$1D=2` while the bank-6 routine runs) and resume every frame 202..239
  (`$4017=$C0`, `$4015=$0F`). Median consecutive NMI spacing from frame-counter
  writes is 29,782 cycles (jitter 29,197..31,324 due to instruction-granular NMI).
- **Title music onset:** fixed `$A51F/$A523` writes `$F2=2` at ppu frame 206
  (completed-frame loop 207, PC `$A523`); bank-8 `$8969` sets `$F6=2` same ppu frame.
  First music control writes at trace frame 206: `$4004=$16`, `$4000=$16`, `$400C=$16`,
  `$4008=0`; first note writes at frame 207: `$4006=$1C` (28), `$4007=$09` (timer high
  1 + length load), `$4006=$1D`, `$4004=$9A`, `$4005=$7F`, `$4017/$4015` tick; first
  pulse1 `$4000=$50`, `$4001=$7F`. These match decoded cue 2 segment 0 (token `0x42`
  = G4, period `$11C`, env ctrl `$F674[$70+15]=$9A`). The 240-frame trace stops inside
  the title song (decoded total 478 ticks); cue 3 is not reached in this trace.
- **Determinism:** a repeated 240-frame run produced the same trace SHA and same
  counts; `apu-trace-summary.json`/`audio-format-summary.json` are byte-identical
  across runs.

### 7.6 Conversion plan to Bssembler audio (no engine change)

Defined in code as `BSSEMBLER_CONVERSION_PLAN` and emitted in
`audio-format-summary.json`; expands section 4 with measured data:

| NES source | Bssembler target | Mapping details |
| --- | --- | --- |
| Pulse 1 (`$4000-$4003`) | Synth channel 0 or 1, `WAVE 0` square | Duty 0..3 via PATCH pulseWidth `32/64/128/191` (~12.5/25/50/75%); `$F674` envelope/decay curves and `$071C/$071D` vibrato baked into PATCH presets + split SNDC notes (no runtime vibrato/sweep) |
| Pulse 2 (`$4004-$4007`) | Synth channel 0 or 1, `WAVE 0` | Same as pulse 1; priority/stealing policy needed when SFX overlays music |
| Triangle (`$4008-$400B`) | Synth channel 2, `WAVE 2` | Period table note n -> MIDI `34+n` (C2..C#7; exact 12-TET table); triangle frequency half pulse; flat volume; rests/gates -> note durations |
| Noise (`$400C-$400F`) | Synth channel 3, `WAVE 3` | Tokens `$02..$2A` map to 11 instrument presets (period/volume/length); note/octave chosen to approximate noise periods; envelope tokens >= `$26` baked into shorter notes |
| DMC (`$4010-$4013`) | PCM voices 0..3 via `SMPTAB`/`SMP`/`SMPSTOP` (BSMP/IMA ADPCM) | Decode delta -> PCM16 -> resample 16 kHz -> `tools/make-sample-bank.mjs --bank B --offset O --rate 16000 --normalize-db -1 --loop <ids> --out bank.bsrom --manifest bank.json dmc/sample-N.wav...`; all 7 real samples = 5,047 DMC bytes ≈ 40.4k source frames (~1.2 s total source; ~20 KB IMA at 16 kHz, easily one bank); BSMP whole-sample loop only, so queue `SMP` at 14-tick dwell / 5-tick gate or pre-bake gate silence; skip entry 0 placeholder or keep as ID 0 |
| Bank-6 `$9000` boot DAC | PCM voices 0..3 via BSMP | Export `bank6-dac.wav` (15,198 Hz, 50,177 samples) or decoded levels; resample to 16 kHz; play once at boot (optional for gameplay-only build) |

- **Sequence conversion:** iterate `decodeCueEvents()` per active cue; one descriptor
  segment -> one tracker pattern (`rowsPerPattern <= 128`), playlist descriptors ->
  order entries; cue ID >= `$1A` sets loop; emit 5-channel `.bssound.json` with
  `WAVE/SNDC` events and PATCH presets per distinct descriptor envelope class. Rests
  become gaps/duration; duration `D` frames -> `round(D*16.639/10)` SNDC ticks
  (min 1, split notes >255 ticks; table values reach 224 frames = 3.73 s > 2.55 s
  limit). Suggested grid: `stepTicks=2` (20 ms rows), `rowsPerPattern=32`; optional
  `stepTicks=1` (10 ms) for tight rhythms. 60 Hz SYN vs 60.0988 Hz NES is 0.164%
  slow (~52 ms per 32 s loop) — accept per loop or resync.
- **SFX conversion:** script `$C70C` audio bytes become trigger events
  (`(id<<2)|channel`; bit 7 stop). Pulse-1 SFX IDs `1..$18` and pulse-2 IDs `1..$15`
  are hand-transcribed from the bank-8 routines into SFX scheduler entries; priorities
  follow NES channel ownership (`$0724-$0726` flags) while Bssembler's scheduler only
  guards SFX-vs-SFX. DMC requests `F3=1..7` map to `SMP` one-shots (sequence 1..6,
  dwell 14 / gate 5) and `F3=$80` to `SMPSTOP`.
- **Runtime integration:** one BSMP bank for DMC samples; `smptab(bank,offset)` once
  at boot; export songs via `exportProject` (`song-player`/`song-data`) and SFX via
  `sfx-scheduler`; tick SFX scheduler once per 60 Hz frame; drive rows at stepTicks
  cadence; call `SNDC` only on note onsets (avoid retrigger fade holes; use PATCH
  attack 0/1 tick).
- **Verification:** compare generated event onsets/durations to `decodeCueEvents()`
  within one 10 ms tick; verify BSMP decode via `tests/sample-bank-test.mjs`; live
  60 FPS music+SFX+PCM check and manual listening. Register
  `tests/punchout-audio-format-test.mjs` in the runner during Stage 9 (explicit suite
  list; not edited in Stage 2).

### 7.7 Open issues / limitations

- **SFX schedules not table-encoded:** only the music engine is fully table/stream
  decoded. SFX IDs are code state machines; their exact event timing/semantics
  (whistle, punch, crowd, bell, menu blips) are HYPOTHESIS and still need either
  manual transcription from `$80CA/$84B1/$8025` or per-event trace capture.
- **Envelope/vibrato approximation:** the pulse envelope table lookup (`$F674`) and
  ±1 timer vibrato path are modeled statically and first-tick validated (cue 2 `$9A`),
  but Bssembler has no per-note envelope or pitch bend; exact timbre/volume decay
  will be approximated by presets and split notes. Triangle linear counter, NES noise
  short mode, and non-linear mixer are not simulated.
- **DMC/voice content unidentified:** sample payload hashes/lengths/rates are exact
  and WAVs are exported, but none of the 7 samples was auditioned or semantically
  named; sample 1's loop is continuous (no natural length boundary heard yet);
  hardware dwell/gate (14/5 ticks) must be reproduced in runtime code if exact timing
  matters. Entry 0 is a 1-byte placeholder.
- **Bank-6 boot DAC:** numerically verified (all 50,177 outputs match), but its
  musical content/title naming and exact playback timing depend on CPU cycle spacing
  (~15.198 kHz, not a standard WAV rate); the WAV export uses rounded 15,198 Hz and
  PCM scaling. It runs only on cold boot and is skipped on warm/other paths.
- **Timing/alignment:** NES NMI 60.0988 Hz vs Bssembler 60 Hz SYN / 10 ms SNDC ticks
  gives 0.164% drift and up to 5 ms row quantization; loop resync needs validation
  against reference frames for each cue. Trace NMI spacing jitters ±~1k cycles.
- **Bssembler resource limits:** 5 synth channels shared with SFX (4 SFX slots,
  per-channel guard only SFX-vs-SFX; no music-steal guard), 4 PCM voices, BSMP whole
  sample loop only, no stereo/pan, IMA ADPCM ~27 dB SNR may soften DMC voices.
- **Not yet measured dynamically:** cues not reached in 240 frames (`$03`, `$1F`,
  `$0A`, `$11`, `$1A`, `$1D`, `$1E` etc.) were decoded statically and only partially
  observed in extended input runs (cue 3/0x0A/0x11/0x1F trigger timing noted above);
  full-loop note-by-note register match vs APU trace is still recommended for each
  song; SFX/music interaction during actual fights is out of scope for this audit.
- **No Bssembler changes/assets:** Stage 2 only added the tool, test, and this section;
  generated audio outputs remain git-ignored under `punchout-assets/audio/`.
