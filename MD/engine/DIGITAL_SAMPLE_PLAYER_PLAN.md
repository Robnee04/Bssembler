# Digital Sample Player — Implementation Plan

Status: **Planned** — design decisions locked in this document; no implementation yet.

Goal: add ROM-resident digital audio playback (voice lines and short PCM clips) alongside
Bssembler's existing five-voice synth, with a compact sample format, a small set of new
instructions, and a WAV-to-bank authoring tool.

This plan uses the current repository layout documented in [`MD/README.md`](../README.md).
When the plan is implemented, update this status, the checklists below, and the engine table
in `MD/README.md`.

> **Working-tree warning:** the repository regularly contains unrelated concurrent work in
> `emulator.js`, `documentation.html`, `index.html`, `bitmapDrawer/`, `meshEditor/`, and
> Bob-omb game files. Inspect `git status` and `git diff` before editing, preserve unrelated
> changes, and stage only the files belonging to the current stage. Never commit a ROM or raw
> extracted sound asset; keep extracted samples such as the Peach voice test in temp storage.

---

## 1. Goals and non-goals

### Goals

1. Play mono digital samples from anywhere in the 16 MB ROM without copying the sample into
   RAM and without depending on the active `ROMB` bank.
2. Keep the synth engine and its five channels unchanged. Digital samples use dedicated PCM
   voices so music and effects are never stolen and existing programs behave identically.
3. Use **4-bit IMA ADPCM, mono, 16 kHz** as the v1 sample codec. A 7.041 s Peach voice line is
   about **55.0 KiB** encoded (56,332 bytes) and fits in one 64 KB ROM bank with a directory.
4. Add three appended opcodes: `SMPTAB` (select the ROM sample directory), `SMP` (play a
   sample), and `SMPSTOP` (fade out a PCM voice).
5. Provide a dependency-free Node authoring tool that converts mono PCM16 WAV files into a
   BSMP directory + IMA ADPCM payload and writes a sparse `.bsrom` plus a JSON manifest.
6. Verify decoding at the sample level in Node, verify real playback in the browser, and keep
   all existing binaries, opcode numbers, pixel-hash tests, and 3D/music benchmarks unchanged.

### Non-goals for v1

- Stereo samples, microphone capture, or multi-channel mixing.
- MP3, Opus, Vorbis, or other browser-container codecs in ROM.
- Streaming/chunked decode, random seeking, or arbitrary loop start/end points.
- Pitch shifting, panning, per-sample ADSR envelopes, or runtime playback-position readback.
- Direct AIFF import in the authoring tool (decode to WAV first; the browser/Node app does not
  ship an AIFF decoder).
- Committing the US ROM, raw extracted `.m64`/AIFF assets, or the extracted Peach voice line.
  Repository examples use deterministic synthetic audio only.
- A full Sound Studio sample workstation. Basic authoring starts as a CLI; UI integration is a
  follow-up stage.

---

## 2. Why this shape

| Decision | Choice | Reason |
| --- | --- | --- |
| Voice model | 4 dedicated PCM voices, numbered 0–3 | Keeps `SNDC` channels 0–4, `WAVE`, `PATCH`, and tracker music untouched. Four voices cover a voice line plus several short effects. |
| Sample location | Read directly from ROM by 24-bit absolute address | A Peach-sized sample is ~14× the default 4 KB RAM. Keeping samples in ROM avoids `RAMH16`/`IPT16` copies, bank-size limits, and RAM conflicts with game data. |
| Rom bank rule | Sample reads ignore `ROMB` | `SMPTAB` names its directory bank explicitly; payload offsets are absolute. Music using `ROMB` and samples can coexist without bank-switch ordering bugs. |
| Runtime decode | Decode once to an `AudioBuffer`, cache it, play with `AudioBufferSourceNode` | Decoding happens in JavaScript; Web Audio handles output sample-rate conversion (for example 16 kHz → 48 kHz), looping, gain, and mixing. No custom AudioWorklet or resampler is needed in v1. |
| Mixing | Per-sample gain → existing `soundMasterBus` → limiter → destination | PCM and synth share the existing UI volume, limiter, and output chain. |
| Metadata | ROM directory with fixed 16-byte entries | Programs refer to samples by a one-byte ID rather than embedding 24-bit addresses. Directory contents stay small and can describe payloads anywhere in ROM. |
| Codec | IMA ADPCM, 4-bit mono, 16 kHz default | Best balance of size, quality, and decoder simplicity; see the comparison below. |
| Authoring | Shared pure JS core + Node CLI | The emulator and tools must use the same decoder/format code. A UMD core works in the browser, Node tests, and future editor UIs. |

### Codec comparison for the Peach voice line

Source: US ROM `0E_peach_dear_mario.aiff`, 22.05 kHz mono, 7.041 s, peak-normalized from
−2.75 dBFS to −1 dBFS. Sizes include encoded audio only; directory overhead is 8 + 16 bytes
per sample.

| Option | Size | 64 KB banks | SNR vs source | Verdict |
| --- | ---: | ---: | ---: | --- |
| PCM16, 22.05 kHz | 303.3 KiB | 5 | lossless | Too large for the ROM budget. |
| PCM16, 16 kHz | 220 KiB | 4 | lossless | Still too large for a single voice line. |
| PCM8, 16 kHz | 110 KiB | 2 | 34.6 dB | Dominated by µ-law at the same size. |
| µ-law 8-bit, 16 kHz | 110 KiB | 2 | 37.3 dB | Clean fallback; can be codec ID 2 later. |
| IMA ADPCM, 22.05 kHz | 75.8 KiB | 2 | 29.4 dB | Better fidelity, but needs a second bank. |
| **IMA ADPCM, 16 kHz** | **55.0 KiB** | **1** | **27.3 dB** | **Chosen for v1.** |
| IMA ADPCM, 11.025 kHz | 37.9 KiB | 1 | 25.3 dB | Saves only 17.5 KiB versus 16 kHz and adds more grit. |

At 56,332 payload bytes plus a 24-byte directory, the chosen encoding uses about 86% of one
64 KB bank. The encoder/decoder tables and reset rules are the standard IMA ADPCM ones; no
per-block WAV headers or N64 VADPCM decoding are needed at runtime.

---

## 3. Playback model

### Signal path

```text
SNDC/WAVE/PATCH voices (5 synth channels)
  oscillator / noise -> per-note gain ----------------\
                                                       +--> soundMasterBus
SMP voices (4 PCM channels)                            |
  AudioBufferSource -> per-sample gain ---------------/        |
                                                               v
                                                     soundMasterLimiter
                                                               |
                                                     soundMasterOut (0.85)
                                                               |
                                                       aCtx.destination
```

- `SMP` gain is `uiVolume * (volume / 255)`, sampled at trigger time (the same convention as
  synth notes). Existing master limiter settings stay unchanged.
- The audio context and master chain are created lazily on first sound, reusing the same
  helpers as `startChannelSound`; a suspended context is resumed on a user-triggered play.
- Samples are normalized by the authoring pipeline when requested (default target −1 dBFS),
  leaving the master limiter to handle combined synth + PCM peaks.

### PCM voice lifecycle

| Event | Behavior |
| --- | --- |
| `SMP` on idle/invalid voice | Voices outside 0–3 are ignored. A valid request decodes/loads the sample and starts a `BufferSource` at `currentTime`. |
| `SMP` on an active voice | Fade the old source out over ~10 ms, then start the new source; `onended` cleanup must not clear the new voice (identity check). |
| Natural end | Voice clears and nodes disconnect. The decoded buffer remains cached. |
| `SMPSTOP` | Fade the voice out over ~10 ms, stop/disconnect the source, and clear the slot. No-op for invalid/empty voices. |
| Reset / Execute (`emulate`) | Fade out and clear all PCM voices; clear the selected sample directory (`SMPTAB` state). ROM, decoded cache, and synth settings follow existing reset rules. |
| Stop button / popup close | Fade out active PCM voices so a multi-second line does not continue while the VM is paused or hidden. Existing synth note behavior is intentionally left unchanged in this stage. |
| ROM import / `XPT16` write | Invalidate the decoded sample cache (`romAudioVersion++`, clear cache). An already-started `BufferSource` may finish from its decoded buffer; future `SMP` calls use the new ROM bytes. |
| Loop flag | Set `source.loop = true`, `loopStart = 0`, `loopEnd = buffer.duration`. Whole-sample loop only; assets must be loop-ready. |

Malformed directory tables, unknown codecs, out-of-range records, unsupported sample rates,
and empty payloads are ignored without throwing. Stopping, invalid triggers, and resetting an
empty voice never create audio nodes.

### Decode cache and latency

- Decode synchronously on the first valid `SMP` for a record, then cache the resulting
  `AudioBuffer` keyed by the absolute data address plus the record fields. Directory parsing
  is cheap and happens at trigger time so runtime `XPT16` edits are observed.
- Cache is in memory only (never written to ROM or localStorage). Use a simple insertion-order
  `Map` with a decoded-PCM cap (target 16 MB; Peach at 16 kHz is about 0.43 MB).
- Synchronous decode of 112,663 Peach frames is expected to take only a few milliseconds.
  Measure first-trigger latency in the browser; if it blocks for more than one 30 fps frame
  on the target machine, record the measurement and revisit pre-decoding rather than silently
  accepting a visible hitch.
- If the audio context or buffer creation fails, catch the error, clean up nodes, and leave
  the voice empty. Do not log per-frame or per-trigger noise.

### Voice count

V1 provides **4 PCM voices** (`0..3`). They are entirely separate from synth channels `0..4`
and do not use `WAVE`, `PATCH`, or `PTAB`. `SMP` is fire-and-forget; there is no status
register or readback. Polyphony above four voices is a future extension.

---

## 4. ROM format: BSMP version 1

All multi-byte integers are **little-endian**. Absolute ROM addresses are 24-bit byte offsets
into the 16 MB ROM image (`0x000000`–`0xFFFFFF`). The directory itself must fit inside one
64 KB bank; payloads may start anywhere and may cross bank boundaries.

### Directory header (8 bytes at `bank * 65536 + offset`)

| Offset | Size | Field | Value |
| ---: | ---: | --- | --- |
| 0 | 4 | Magic | ASCII `BSMP` (`42 53 4D 50`) |
| 4 | 1 | Version | `1` |
| 5 | 1 | Header size | `8` |
| 6 | 2 | Entry count | `u16` little-endian, `0..256` |

### Entry record (16 bytes each, starting at header offset 8 + id × 16)

| Offset | Size | Field | Meaning |
| ---: | ---: | --- | --- |
| 0 | 3 | `dataAddr` | Absolute ROM byte address of encoded payload (`0..0xFFFFFF`). |
| 3 | 3 | `encodedBytes` | Encoded payload length in bytes. |
| 6 | 3 | `frameCount` | Decoded mono sample frames. |
| 9 | 2 | `sampleRate` | Native sample rate in Hz (`u16`; require 8000–96000 in v1). |
| 11 | 1 | `codec` | `1` = IMA ADPCM 4-bit mono. `0` invalid; `2` reserved for µ-law. |
| 12 | 1 | `flags` | Bit 0 = loop whole sample. Bits 1–7 reserved and must be zero. |
| 13 | 3 | Reserved | Write zero; ignored by version 1 readers. |

Sample IDs are zero-based: `SMP` with `sampleId = 0` reads the first entry at header + 8.
Names and authoring metadata live in the JSON manifest, not in ROM.

### Validation rules

`parseSampleDirectory(romImage, bank, offset)` must reject a table when any of these fail:

- Header magic is not `BSMP`, version is not `1`, or header size is not `8`.
- Entry count exceeds `256`, or the header plus all records crosses the end of the 64 KB bank.
- A requested `sampleId` is not less than the entry count.
- Payload `dataAddr + encodedBytes` exceeds `0x1000000`.
- Codec is not `1`, flags has reserved bits set, or sample rate is outside 8000–96000.
- `frameCount` is 0, or `encodedBytes !== ceil(frameCount / 2)` for IMA ADPCM.
- Decoded buffer creation fails (for example an unsupported rate on the host) — handled as a
  play-time failure, not a directory write.

`parseSampleDirectory` validates the table/record bounds. Payload contents are streamed into
the decoder at play time; no checksum is required in v1.

### IMA ADPCM payload rules

- Reset state at the start of every sample: `predictor = 0`, `index = 0`.
- Each payload byte holds two nibbles: **low nibble first** (frame 0 in bits 3–0, frame 1 in
  bits 7–4). If `frameCount` is odd, the high nibble of the last byte is ignored.
- Decode each nibble with the standard IMA tables: the 89-entry step table and index table
  `[-1, -1, -1, -1, 2, 4, 6, 8]`.
- Decoder state update:

```js
step = STEP_TABLE[index];
diff = (step >> 3)
     + ((code & 1) ? (step >> 2) : 0)
     + ((code & 2) ? (step >> 1) : 0)
     + ((code & 4) ? step : 0);
predictor = clamp(predictor + ((code & 8) ? -diff : diff), -32768, 32767);
index = clamp(index + INDEX_TABLE[code & 7], 0, 88);
outputFrame = predictor / 32768;
```

- The encoder chooses the nibble whose decoded result is closest to the input sample, then
  advances the same state, so encoder and decoder share the exact update loop. Both directions
  are covered by reference-vector tests.
- There is no per-sample or per-block header in the payload; the 16-byte directory record is
  the entire header. The codec ID leaves room for a µ-law decoder later without changing the
  directory layout.

---

## 5. Instruction set additions

Append the new opcodes **after `PTAB`** at the end of the `ARGs` tables. Never reorder or remove
existing entries: existing opcode numbers, binaries, and music/3D artifacts must stay
byte-for-byte identical. The implementation must confirm the assigned numbers from the final
tables and update the documentation/opcode counts.

| Mnemonic | Bscript form | Operands / bytes | Behavior |
| --- | --- | ---: | --- |
| `SMPTAB` | `smptab(bank, offset)` | 2 operands, 4 bytes | Selects the BSMP directory at `bank` (`0..255`) and `offset` (u16 within that bank). `bank` is explicit and independent of `ROMB`; this instruction does not change `ROMB`. The table is parsed/validated on use, like `PTAB`. Reset clears the selection. |
| `SMP` | `smp(voice, sampleId, volume)` | 3 operands, 4 bytes | Starts sample `sampleId` from the selected directory on PCM voice `0..3`. `volume` is `0..255`; output gain is UI volume × `volume / 255`. Invalid voice/ID, missing table, or malformed record is ignored. Retriggering fades the old voice over ~10 ms. Loop comes from the directory entry flag. |
| `SMPSTOP` | `smpstop(voice)` | 1 operand, 2 bytes | Fades out and clears PCM voice `0..3` (~10 ms). No-op for an invalid or idle voice. |

State owned by the sample player: selected directory location (bank/offset, initially unset),
four voice records (source, gain, cleanup identity), decoded cache, and ROM/cache version.
None of this is stored in guest RAM or registers.

### Compiler and editor surfaces to update together

- `sketch.js`: append `'SMPTAB': 2`, `'SMP': 3`, `'SMPSTOP': 1` to `ARGs` after `PTAB`.
- `soundEditor/sound-core.js`: mirror the **same names, order, and argument counts** in its
  standalone compiler `ARGs` copy. Add a test that compares the opcode name/order list with
  `sketch.js` so the two tables cannot drift.
- `codegen.js`: add `'SMPTAB': [1]` to `U16_ARG_INSTRUCTIONS` so the offset literal accepts
  plain numbers as well as `u16` variables and `1234u16` literals (same convention as
  `MESH`/`TEXPOLY`). `SMP` and `SMPSTOP` arguments remain bytes.
- `emulator.js`: define `OP_SMPTAB`, `OP_SMP`, `OP_SMPSTOP` from `CMDs.indexOf`; implement
  handlers and cursor advances (4, 4, and 2 bytes respectively).
- `editor-intelligence-core.js`: add argument-count, u16-argument, opcode metadata, Bscript
  signature, Bssembly form, description, notes, and reset semantics; update
  `editor-intelligence-test.js` expectations.
- `index.html`: add the three instructions to the compact reference panel.
- `documentation.html`: add entries under the Sound section, update the sound group/index
  counts and the active-opcode hero stat, and document that sample payloads ignore `ROMB`.
- Add the shared core script to `index.html` **before** `emulator.js` and to the service worker
  precache list (bump the cache name to `v16`); update any hard-coded service-worker asset
  expectations in the regression runner.

### Example usage

```bscript
; .bsrom loaded with a BSMP directory at bank 3 offset 0
smptab(3, 0)        ; bank 3, offset 0; does not require romb(3)
smp(0, 0, 255)      ; PCM voice 0, sample ID 0, full sample volume
smp(1, 2, 180)      ; PCM voice 1, sample ID 2, quieter
; ... game loop ...
smpstop(0)          ; optional early stop
```

Reset/Execute fades active PCM voices and forgets the `SMPTAB` selection; importing ROM or
writing ROM with `XPT16` clears the decoded sample cache so subsequent plays decode the new
bytes.

---

## 6. Authoring pipeline

### Shared core: `sample-core.js`

Add a root-level UMD/classic script (exposed as `window.BssSampleCore` in browsers and
`module.exports` in Node) that owns the format and codec:

- BSMP constants, little-endian 24-bit read/write helpers, and format version.
- `parseSampleDirectory` / `readSampleEntry` with the validation rules above.
- `encodeImaAdpcm(samples)` and `decodeImaAdpcm(bytes, frameCount)` plus the standard tables.
- No DOM, Web Audio, or filesystem dependencies, so the emulator, CLI, Node tests, and future
  editor previews share one implementation.

### CLI: `tools/make-sample-bank.mjs`

Node ESM script using only Node built-ins plus `sample-core.js`:

```text
node tools/make-sample-bank.mjs \
  --bank 0 --offset 0 --rate 16000 --normalize-db -1 \
  --out my-voice-bank.bsrom --manifest my-voice-bank.bsmp.json \
  --loop 1 voice_hello.wav effect_chime.wav
```

- Accept RIFF WAV, PCM 16-bit, mono. Reject compressed/float/stereo inputs with a clear error
  (downmixing/re-encoding is out of scope for v1). Allow `--rate keep` when the source is
  already at the target rate.
- Resample to the target rate with an anti-aliased windowed-sinc filter (default 16 kHz), with
  optional peak normalization to the requested dBFS. Do not silently clip.
- Encode each input with IMA ADPCM at state 0/0, allocate payload bytes after the directory
  (16-byte aligned), assign 24-bit absolute addresses, and let payloads span banks when
  needed. The directory must fit in its chosen bank; enforce the 256-entry limit.
- Emit a sparse `.bsrom` containing every touched bank, a JSON manifest (bank/offset, entry
  IDs, names, frame/byte counts, absolute addresses, rates, codec, loop flags, snippet), and
  print the `smptab(bank, offset)` line to stdout.
- Reuse or match `romEditor/rom-core.js` BSROM output so the ROM Editor and emulator import
  the result without format changes; cross-check the generated file with the existing
  parser in tests.
- Do not add package dependencies.

### Repository example

Add a small `examples/sample_player_demo.bs` + `.bsrom` (and gallery entry) using **generated
synthetic audio** (for example a short synthesized tone/speech-like chirp or percussive loop)
that demonstrates table selection, a one-shot, looping playback, a second voice, volume, and
`smptab`/`smp`/`smpstop`. Do not commit Peach audio, raw ROM files, or extracted AIFF data.

For local validation only, run the CLI against the temp Peach WAV and verify in the emulator
that the full intro line plays from one bank. Keep the generated Peach `.bsrom`, WAV, and
analysis outside the repository.

---

## 7. Staged implementation

### Stage 0 — Design lock (complete in this document)

- [x] Choose dedicated PCM voices rather than reusing synth channels.
- [x] Choose BSMP v1 directory layout and 24-bit absolute payload addresses.
- [x] Choose IMA ADPCM 4-bit mono at 16 kHz as v1; reserve codec ID 2 for µ-law.
- [x] Choose `SMPTAB`, `SMP`, `SMPSTOP` appended after `PTAB`.
- [x] Define lifecycle, cache invalidation, tooling, tests, and asset rules.

**Exit:** this plan is present under `MD/engine/` and indexed from `MD/README.md`.

### Stage 1 — Shared sample core and codec tests

- [ ] Add `sample-core.js` with BSMP parsing/validation, LE24 helpers, and IMA ADPCM
      encode/decode.
- [ ] Add `sample-core-test.js` and register it in `tools/run-all-tests.js`.
- [ ] Test encoder/decoder reference vectors, odd frame counts, predictor/index clamping,
      nibble ordering, round-trip SNR sanity, directory bounds, bad magic/version/count,
      invalid codec/flags/rate, and payload end-of-ROM checks.
- [ ] Include `sample-core.js` before `emulator.js` in `index.html`; bump `sw.js` to `v16` and
      precache it; adjust any service-worker assertions.

**Exit:** the new core suite and the full `node tools/run-all-tests.js` pass; no emulator
behavior has changed yet.

### Stage 2 — Instruction and compiler support

- [ ] Append the three opcodes and handlers/stubs: `SMPTAB` stores its table location;
      `SMP`/`SMPSTOP` validate arguments and no-op until playback is wired in Stage 3.
- [ ] Update `sketch.js` and `soundEditor/sound-core.js` argument tables with a drift test.
- [ ] Add `SMPTAB` u16 literal handling in `codegen.js`.
- [ ] Add editor-intelligence metadata/argument maps and tests.
- [ ] Add compile tests for signatures, operand bytes, wrong argument counts, and u16 literal
      conversion; assert existing example/sound binaries compile to the same bytes as before.

**Exit:** Bscript and hand-written Bssembly using the new instructions compile to the
intended bytes; all pre-existing binaries and tests remain unchanged.

### Stage 3 — Emulator playback and lifecycle

- [ ] Refactor the audio-context/master setup into a reusable helper without changing synth
      behavior; keep `ensureSoundMaster()` and the limiter path intact.
- [ ] Add PCM voice slots, directory state, ROM/cache version, decoded-buffer cache with a
      bounded size, and IMA decode-to-`AudioBuffer` playback.
- [ ] Wire `SMP`, `SMPSTOP`, natural end, retrigger fade, whole-sample loops, and error
      handling.
- [ ] Integrate reset (`resetSoundVoices`/new sample reset), Stop, popup close, ROM import,
      and `XPT16` cache invalidation.
- [ ] Verify live in Chrome: import a test `.bsrom`, play one-shots and loops, confirm
      polyphony with two PCM voices and concurrent `SNDC` music, volume changes at trigger,
      stop/reset/popup-close silence, and no console errors.
- [ ] Measure first-trigger decode latency and frame impact; run the temp Peach line end to
      end locally (not committed) and confirm it plays at the expected duration.

**Exit:** sample playback works through the master limiter, all lifecycle cases behave as
specified, and existing synth/music behavior remains unchanged.

### Stage 4 — WAV bank builder, tests, and synthetic example

- [ ] Implement `tools/make-sample-bank.mjs` (WAV PCM16 mono reader, windowed-sinc resampler,
      optional normalization, IMA encode, BSMP directory/payload packing, sparse BSROM writer,
      manifest, snippet output).
- [ ] Add tool tests: generated WAV fixtures in temp, resampling ratios, directory/payload
      layout, payload crossing a bank boundary, bank-overflow and 256-entry errors, BSROM
      parse round-trip, and manifest values matching ROM bytes.
- [ ] Add the synthetic `examples/sample_player_demo.bs` + `.bsrom` and register it in
      `examples/gallery.json`; verify the example compiles through the regression runner and
      runs in the emulator.

**Exit:** one CLI command builds a valid bank from a synthetic WAV, the example plays from it,
and the repository contains no extracted ROM audio.

### Stage 5 — Documentation, integration verification, and sign-off

- [ ] Update `documentation.html` with the sound-guide section, all three opcode cards, index
      links, operand notes, reset/lifecycle notes, and updated counts; update the `index.html`
      reference panel and editor-intelligence descriptions.
- [ ] Add a short authoring walkthrough (CLI command → import `.bsrom` → `smptab`/`smp`).
- [ ] Run `node tools/run-all-tests.js`; verify all groups pass, service-worker cache includes
      the new core, and template/example/ROM checks pass.
- [ ] Confirm existing opcode numbers and compiled binaries are unchanged; confirm 2D pixel
      hashes and 3D benchmark hashes are unchanged. Recheck the Bob-omb and Castle themes for
      tempo/smoothness and no high-volume clipping.
- [ ] Check `git status` and the staged diff: no ROM, raw extracted sample, Peach asset, or
      unrelated concurrent edit is included.

**Exit:** docs, tests, example, and live checks are complete; this plan is marked implemented
with any deviations and measured decode timings recorded.

### Later (not required for v1)

- ROM Editor BSMP scanner/preview and "copy `smptab` snippet" support.
- Sound Studio Samples tab: import WAV, encode, audition, and export a sample bank.
- Optional µ-law codec ID 2 (clean 110 KiB Peach fallback), PCM8/16 support, or selectable
  codecs in the builder.
- Loop start/end points, stereo, pitch/pan, per-sample envelopes, voice streaming, and a
  unified stop/silence path for synth + PCM.

---

## 8. Risks and guardrails

| Risk | Guardrail |
| --- | --- |
| Concurrent edits in shared files | Read current `git diff` first; make small surgical edits; never stage unrelated files/hunks. |
| Opcode tables drift between main app and Sound Studio compiler | Central/duplicated tables must stay identical in order and arg counts; add a Node comparison test. |
| Existing binaries or goldens change | Append only; run compile-hash/binary comparisons and all pixel/benchmark checks before sign-off. |
| Codec variants disagree | One shared `sample-core.js` encoder/decoder, fixed low-nibble-first rule, and reference-vector tests. |
| First-trigger decode hitches | Decode whole short clips synchronously only if measured latency is acceptable; cache decoded buffers; track timing in Stage 3. |
| ROM edits leave stale audio | Clear the decoded cache on every `XPT16` write and ROM import; never cache across a ROM version change. |
| Long samples keep playing during pause | Explicitly fade PCM voices on Stop and popup close; verify reset and stop paths live. |
| Clipping with synth + PCM at 100% volume | Normalize assets to −1 dBFS where requested and route through the existing limiter/master headroom; test at 100%. |
| Copyrighted/raw assets enter git | Only synthetic example audio in the repo; Peach and ROM-derived validation files remain in temp. |
| Audio is hard to assert in Node | Keep codec/format tests sample-exact in Node; use browser live checks for Web Audio lifecycle and audible behavior. |
