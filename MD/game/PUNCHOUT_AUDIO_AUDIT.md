# Punch-Out!! Audio Capability Audit (Stage 8 Input)

Status: **Stage 0/2 reference audit (2027-01-02)**. Read-only review of Bssembler's audio engine, tooling, and authoring formats to plan the Stage 8 NES APU music/SFX/DMC port. No engine, sound, or asset code was changed for this audit. Companion reference tool: `tools/punchout/refnes/apu-trace.mjs` (NES APU register trace + decoders).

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
