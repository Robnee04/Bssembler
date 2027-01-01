#!/usr/bin/env node
/* Headless checks for the Stage 3 PCM sample player in emulator.js:
 * decode cache/lifecycle, retrigger fades, loops, stop/reset, ROM cache
 * invalidation and audio-context failure handling. Run with:
 * node sample-playback-test.js
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require(path.join(__dirname, '..', 'src', 'engine', 'sample-core.js'));

const emulatorSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine', 'emulator.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`could not find function ${name} in emulator.js`);
  let i = source.indexOf('{', start);
  if (i < 0) throw new Error(`could not find body of ${name}`);
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; i++; }
      continue;
    }
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function extractDeclarationBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`could not find ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error(`could not find ${endMarker}`);
  return source.slice(start, end + endMarker.length);
}

const sampleStateSource = extractDeclarationBlock(
  emulatorSource,
  'const SAMPLE_VOICES = 4;',
  'let sampleBufferCacheBytes = 0;'
);

const playbackFunctions = [
  'ensureAudioContext',
  'ensureSoundMaster',
  'setSampleDirectory',
  'isValidPcmVoice',
  'invalidateSampleCache',
  'sampleBufferKey',
  'cacheDecodedSample',
  'getDecodedSampleBuffer',
  'fadeOutSampleVoice',
  'cleanupSampleVoice',
  'startPcmSample',
  'stopPcmSample',
  'stopAllPcmVoices',
  'cloneDefaultPatch',
  'resetSoundVoices',
];
const playbackSource = playbackFunctions
  .map((name) => extractFunction(emulatorSource, name))
  .join('\n\n');

class FakeParam {
  constructor(value) {
    this.value = value;
    this.events = [];
  }
  setValueAtTime(value, time) {
    this.value = value;
    this.events.push({ type: 'set', value, time });
  }
  linearRampToValueAtTime(value, time) {
    this.value = value;
    this.events.push({ type: 'ramp', value, time });
  }
  cancelScheduledValues(time) {
    this.events.push({ type: 'cancel', time });
  }
  cancelAndHoldAtTime(time) {
    this.events.push({ type: 'hold', time });
  }
}

class FakeNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.connections = [];
    this.disconnected = false;
  }
  connect(target) {
    this.connections.push(target);
    return target;
  }
  disconnect() {
    this.disconnected = true;
  }
}

class FakeGainNode extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.gain = new FakeParam(1);
  }
}

class FakeBufferSource extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.buffer = null;
    this.loop = false;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.onended = null;
    this.startedAt = [];
    this.stoppedAt = [];
  }
  start(time) {
    this.startedAt.push(time);
  }
  stop(time) {
    this.stoppedAt.push(time);
  }
}

class FakeAudioContext {
  constructor() {
    this.currentTime = 0;
    this.state = 'running';
    this.sampleRate = 48000;
    this.destination = new FakeNode(this);
    this.gains = [];
    this.sources = [];
    this.buffers = [];
    this.resumeCalls = 0;
    this.failBufferCreation = false;
    FakeAudioContext.instances.push(this);
  }
  createGain() {
    const node = new FakeGainNode(this);
    this.gains.push(node);
    return node;
  }
  createBufferSource() {
    const node = new FakeBufferSource(this);
    this.sources.push(node);
    return node;
  }
  createBuffer(channels, length, sampleRate) {
    if (this.failBufferCreation) throw new Error('unsupported sample rate');
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    const buffer = {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      _data: data,
      copyToChannel(source, channel) {
        data[channel].set(source);
      },
      getChannelData(channel) {
        return data[channel];
      },
    };
    this.buffers.push(buffer);
    return buffer;
  }
  createDynamicsCompressor() {
    const node = new FakeNode(this);
    node.threshold = { value: 0 };
    node.knee = { value: 0 };
    node.ratio = { value: 1 };
    node.attack = { value: 0 };
    node.release = { value: 0 };
    return node;
  }
  resume() {
    this.resumeCalls++;
    return Promise.resolve();
  }
}
FakeAudioContext.instances = [];

function buildRom(sampleSpecs, options) {
  const opts = options || {};
  const bank = opts.bank == null ? 3 : opts.bank;
  const offset = opts.offset == null ? 64 : opts.offset;
  const rom = new Uint8Array(core.ROM_SIZE);
  const directoryAddress = bank * core.ROM_BANK_SIZE + offset;
  rom.set([0x42, 0x53, 0x4d, 0x50], directoryAddress);
  rom[directoryAddress + 4] = core.BSMP_VERSION;
  rom[directoryAddress + 5] = core.BSMP_HEADER_SIZE;
  core.writeU16LE(rom, directoryAddress + 6, sampleSpecs.length);
  let payloadAddress = bank * core.ROM_BANK_SIZE + 0x1000;
  const entries = [];
  for (let i = 0; i < sampleSpecs.length; i++) {
    const spec = sampleSpecs[i];
    const samples = spec.samples;
    const payload = spec.payload || core.encodeImaAdpcm(samples);
    const rate = spec.sampleRate == null ? 16000 : spec.sampleRate;
    const flags = spec.loop ? core.BSMP_FLAG_LOOP : 0;
    payloadAddress = (payloadAddress + 15) & ~15;
    rom.set(payload, payloadAddress);
    const recordAddress = directoryAddress + core.BSMP_HEADER_SIZE + i * core.BSMP_ENTRY_SIZE;
    core.writeU24LE(rom, recordAddress, payloadAddress);
    core.writeU24LE(rom, recordAddress + 3, payload.length);
    core.writeU24LE(rom, recordAddress + 6, samples.length);
    core.writeU16LE(rom, recordAddress + 9, rate);
    rom[recordAddress + 11] = core.BSMP_CODEC_IMA_ADPCM;
    rom[recordAddress + 12] = flags;
    const entry = {
      id: i,
      dataAddr: payloadAddress,
      encodedBytes: payload.length,
      frameCount: samples.length,
      sampleRate: rate,
      flags,
      loop: !!spec.loop,
      payload,
    };
    entries.push(entry);
    payloadAddress += payload.length;
  }
  return { rom, bank, offset, entries };
}

function buildSamples(count, frequency, amplitude) {
  const out = new Float32Array(count);
  const amp = amplitude == null ? 0.5 : amplitude;
  const freq = frequency == null ? 440 : frequency;
  for (let i = 0; i < count; i++) {
    out[i] = Math.sin(2 * Math.PI * freq * i / 16000) * amp;
  }
  return out;
}

function createHarness(romSetup, options) {
  const opts = options || {};
  FakeAudioContext.instances = [];
  const rom = romSetup ? romSetup.rom : new Uint8Array(core.ROM_SIZE);
  const volumeInput = { value: opts.volume == null ? '0.5' : String(opts.volume) };
  const sandbox = {
    BssSampleCore: opts.sampleCore === undefined ? core : opts.sampleCore,
    AudioContext: opts.audioContextClass || FakeAudioContext,
    document: {
      getElementById(id) {
        return id === 'volume' ? volumeInput : null;
      },
    },
    Float32Array,
    Uint8Array,
    Number,
    Math,
    Map,
    Array,
    Promise,
    console,
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  const preamble = `
    let aCtx = null;
    let romImage = null;
    let soundMasterBus = null;
    let soundMasterLimiter = null;
    let soundMasterOut = null;
    let soundVoices = new Array(5).fill(null);
    let soundChannelWaves = [0, 1, 2, 3, 4];
    let soundChannelPatches = Array.from({ length: 5 }, () => ({}));
    let soundPatchTableBase = -1;
    const SOUND_CHANNELS = 5;
    const SOUND_DEFAULT_PATCH = Object.freeze({
      wave: 255, attack: 0, decay: 0, sustain: 255, release: 0,
      volume: 255, pulseWidth: 128
    });
    function fadeOutSoundVoice() {}
  `;
  vm.runInContext(preamble + '\n' + sampleStateSource + '\n' + playbackSource, context, {
    filename: 'emulator-sample-player.js',
  });
  vm.runInContext('romImage = __rom;', Object.assign(context, { __rom: rom }));
  return {
    context,
    rom,
    volumeInput,
    run(code) {
      return vm.runInContext(code, context);
    },
    audioContexts() {
      return FakeAudioContext.instances;
    },
  };
}

async function main() {
  let checks = 0;
  function ok(condition, message) {
    assert.ok(condition, message || 'assertion failed');
    checks++;
  }
  function eq(actual, expected, message) {
    assert.deepEqual(actual, expected, message || 'values differ');
    checks++;
  }

  const samples = buildSamples(320, 440, 0.5);
  const loopSamples = buildSamples(256, 220, 0.4);
  const romSetup = buildRom([
    { samples },
    { samples: loopSamples, loop: true },
  ]);

  // -------------------------------------------------------------------------
  // 1. Invalid triggers create nothing
  // -------------------------------------------------------------------------
  {
    const h = createHarness(romSetup);
    eq(h.run('startPcmSample(0, 0, 255)'), false, 'SMP without SMPTAB is ignored');
    eq(h.audioContexts().length, 0, 'missing directory does not create an AudioContext');
    h.run('setSampleDirectory(3, 64)');
    eq(h.run('startPcmSample(-1, 0, 255)'), false, 'negative voice is ignored');
    eq(h.run('startPcmSample(4, 0, 255)'), false, 'voice >= 4 is ignored');
    eq(h.run('startPcmSample(0, 2, 255)'), false, 'unknown sample ID is ignored');
    eq(h.run('startPcmSample(0, 0, 256)'), false, 'volume > 255 is ignored');
    eq(h.audioContexts().length, 0, 'invalid triggers do not create an AudioContext');
    eq(h.run('stopPcmSample(0)'), false, 'SMPSTOP on an idle voice is a no-op');
    eq(h.run('stopPcmSample(9)'), false, 'SMPSTOP on an invalid voice is a no-op');
    eq(h.run('stopAllPcmVoices()'), false, 'stopping all empty voices creates nothing');
    eq(h.audioContexts().length, 0, 'idle stops do not create an AudioContext');
  }

  // -------------------------------------------------------------------------
  // 2. One-shot playback, master chain, trigger gain, natural end
  // -------------------------------------------------------------------------
  {
    const h = createHarness(romSetup, { volume: 0.5 });
    h.run('setSampleDirectory(3, 64)');
    eq(h.run('startPcmSample(0, 0, 128)'), true, 'valid SMP starts on voice 0');
    eq(h.audioContexts().length, 1, 'first valid sample creates the AudioContext lazily');
    const ctx = h.audioContexts()[0];
    eq(ctx.buffers.length, 1, 'first trigger decodes one AudioBuffer');
    eq(ctx.buffers[0].length, samples.length, 'decoded buffer frame count matches entry');
    eq(ctx.buffers[0].sampleRate, 16000, 'decoded buffer keeps the entry sample rate');
    const expected = core.decodeImaAdpcm(romSetup.entries[0].payload, samples.length);
    ok(ctx.buffers[0].getChannelData(0)[0] === expected[0] &&
       ctx.buffers[0].getChannelData(0)[100] === expected[100],
      'decoded AudioBuffer contains IMA ADPCM samples');
    eq(ctx.sources.length, 1, 'one buffer source created');
    const src = ctx.sources[0];
    eq(src.buffer, ctx.buffers[0], 'source uses the decoded buffer');
    ok(src.connections.includes(ctx.gains[ctx.gains.length - 1]), 'source connects to per-voice gain');
    const voiceGain = ctx.gains[ctx.gains.length - 1];
    ok(voiceGain !== ctx.gains[0] && voiceGain !== ctx.gains[1], 'per-voice gain node exists');
    ok(voiceGain.connections.includes(h.run('soundMasterBus')), 'per-voice gain connects to master bus');
    ok(ctx.gains[0].connections.includes(h.run('soundMasterLimiter')), 'master bus connects to limiter');
    ok(h.run('soundMasterLimiter').connections.includes(h.run('soundMasterOut')), 'limiter connects to master output');
    ok(h.run('soundMasterOut').connections.includes(ctx.destination), 'master output connects to destination');
    eq(h.run('soundMasterOut.gain.value'), 0.85, 'master output headroom gain is unchanged');
    ok(voiceGain.gain.events.some((e) => e.type === 'set' && Math.abs(e.value - 0.5 * 128 / 255) < 1e-12),
      'SMP gain uses UI volume times volume/255 at trigger time');
    eq(src.loop, false, 'one-shot sample does not loop');
    eq(src.startedAt.length, 1, 'source starts once');
    ok(h.run('sampleVoices[0] !== null'), 'voice slot holds the active voice');
    eq(h.run('sampleBufferCache.size'), 1, 'decoded buffer is cached');
    eq(h.run('sampleBufferCacheBytes'), samples.length * 4, 'cache tracks decoded PCM bytes');

    // Natural end clears the slot and disconnects nodes.
    src.onended();
    eq(h.run('sampleVoices[0]'), null, 'natural end clears the voice slot');
    ok(src.disconnected, 'natural end disconnects the source');
    ok(voiceGain.disconnected, 'natural end disconnects the gain');
    eq(h.run('sampleBufferCache.size'), 1, 'natural end keeps the decoded cache');

    // Second trigger on another voice reuses the cached buffer.
    eq(h.run('startPcmSample(1, 0, 255)'), true, 'second voice plays the cached sample');
    eq(ctx.buffers.length, 1, 'cached buffer avoids re-decoding');
    eq(ctx.sources.length, 2, 'second trigger creates a new source');
  }

  // -------------------------------------------------------------------------
  // 3. Loops, retrigger fade and identity-safe cleanup
  // -------------------------------------------------------------------------
  {
    const h = createHarness(romSetup, { volume: 0.5 });
    h.run('setSampleDirectory(3, 64)');
    eq(h.run('startPcmSample(0, 1, 255)'), true, 'looping sample starts');
    const ctx = h.audioContexts()[0];
    const loopSrc = ctx.sources[0];
    eq(loopSrc.loop, true, 'loop flag sets source.loop');
    eq(loopSrc.loopStart, 0, 'loop starts at frame 0');
    eq(loopSrc.loopEnd, loopSamples.length / 16000, 'loop ends at buffer duration');

    const oldVoice = h.run('sampleVoices[0]');
    ctx.currentTime = 0.25;
    eq(h.run('startPcmSample(0, 0, 255)'), true, 'retrigger replaces the active voice');
    const newVoice = h.run('sampleVoices[0]');
    ok(newVoice !== null && newVoice !== oldVoice, 'slot holds the new voice');
    ok(oldVoice.released, 'old voice is released');
    const oldGainParam = oldVoice.gain.gain;
    ok(oldGainParam.events.some((e) => e.type === 'ramp' && e.value === 0 &&
      Math.abs(e.time - (0.25 + 0.01)) < 1e-12), 'old voice ramps to zero over ~10 ms');
    ok(loopSrc.stoppedAt.length === 1 && Math.abs(loopSrc.stoppedAt[0] - (0.25 + 0.01 + 0.002)) < 1e-12,
      'old source stops after the fade');
    eq(ctx.sources.length, 2, 'retrigger creates the new source');
    const newSrc = ctx.sources[1];
    ok(Math.abs(newSrc.startedAt[0] - (0.25 + 0.01)) < 1e-12,
      'new source starts after the old voice fades');
    eq(newVoice.startAt, 0.25 + 0.01, 'new voice records its scheduled start time');
    loopSrc.onended();
    ok(h.run('sampleVoices[0]') === newVoice, 'old onended cleanup does not clear the new voice');
    newSrc.onended();
    eq(h.run('sampleVoices[0]'), null, 'new voice cleans up on its own ended event');
  }

  // -------------------------------------------------------------------------
  // 4. SMPSTOP fade, cached buffer identity, invalidation on ROM mutation
  // -------------------------------------------------------------------------
  {
    const h = createHarness(romSetup, { volume: 1 });
    h.run('setSampleDirectory(3, 64)');
    eq(h.run('startPcmSample(2, 0, 255)'), true, 'voice 2 starts');
    const ctx = h.audioContexts()[0];
    const firstBuffer = ctx.buffers[0];
    const voice = h.run('sampleVoices[2]');
    ctx.currentTime = 0.5;
    eq(h.run('stopPcmSample(2)'), true, 'SMPSTOP stops an active voice');
    eq(h.run('sampleVoices[2]'), null, 'SMPSTOP clears the slot');
    ok(voice.released, 'SMPSTOP releases the voice');
    ok(voice.gain.gain.events.some((e) => e.type === 'ramp' && e.value === 0 &&
      Math.abs(e.time - 0.51) < 1e-12), 'SMPSTOP fades to zero over ~10 ms');
    eq(ctx.sources[0].stoppedAt.length, 1, 'SMPSTOP schedules source.stop');
    eq(h.run('stopPcmSample(2)'), false, 'SMPSTOP is a no-op once the slot is empty');

    h.run('startPcmSample(3, 0, 255)');
    eq(ctx.buffers.length, 1, 'same ROM contents reuse cached buffer');
    eq(ctx.buffers[0], firstBuffer, 'cached buffer object is reused');

    // Simulate XPT16 rewriting the payload and invalidating the decoded cache.
    const replacement = core.encodeImaAdpcm(buildSamples(320, 880, 0.25));
    eq(replacement.length, romSetup.entries[0].encodedBytes, 'replacement payload length fits record');
    h.rom.set(replacement, romSetup.entries[0].dataAddr);
    const beforeVersion = h.run('romAudioVersion');
    h.run('invalidateSampleCache()');
    eq(h.run('romAudioVersion'), beforeVersion + 1, 'invalidation bumps romAudioVersion');
    eq(h.run('sampleBufferCache.size'), 0, 'invalidation clears decoded cache');
    eq(h.run('sampleBufferCacheBytes'), 0, 'invalidation resets cache byte counter');
    eq(h.run('startPcmSample(3, 0, 255)'), true, 'retrigger after invalidation succeeds');
    eq(ctx.buffers.length, 2, 'invalidated sample decodes a fresh buffer');
    const fresh = ctx.buffers[1];
    ok(fresh !== firstBuffer, 'fresh buffer is a different object');
    const freshExpected = core.decodeImaAdpcm(replacement, 320);
    ok(fresh.getChannelData(0)[50] === freshExpected[50], 'fresh buffer reflects modified ROM bytes');
  }

  // -------------------------------------------------------------------------
  // 5. Reset clears directory and voices but keeps cache; cache is bounded
  // -------------------------------------------------------------------------
  {
    const h = createHarness(romSetup);
    h.run('setSampleDirectory(3, 64)');
    h.run('startPcmSample(0, 1, 255)');
    const ctx = h.audioContexts()[0];
    const voice = h.run('sampleVoices[0]');
    h.run('resetSoundVoices()');
    eq(h.run('sampleVoices[0]'), null, 'reset clears active PCM voices');
    eq(h.run('sampleDirectoryBank'), -1, 'reset clears selected sample bank');
    eq(h.run('sampleDirectoryOffset'), 0, 'reset clears selected sample offset');
    ok(voice.released, 'reset fades out the active PCM voice');
    eq(ctx.sources[0].stoppedAt.length, 1, 'reset schedules source.stop');
    eq(h.run('sampleBufferCache.size'), 1, 'reset keeps the decoded sample cache');

    // Bounded insertion-order cache: 16 MB decoded PCM cap.
    h.run("sampleBufferCache.clear(); sampleBufferCacheBytes = 0;");
    h.run("cacheDecodedSample('a', { length: 4 * 1024 * 1024 })");
    eq(h.run('sampleBufferCacheBytes'), 16 * 1024 * 1024, 'cache accepts a buffer at the cap');
    h.run("cacheDecodedSample('b', { length: 1 })");
    eq(h.run('sampleBufferCache.has(\'a\')'), false, 'oldest cache entry is evicted at the cap');
    eq(h.run('sampleBufferCache.has(\'b\')'), true, 'newest cache entry is retained');
    eq(h.run('sampleBufferCacheBytes'), 4, 'cache byte count drops after eviction');
    h.run("cacheDecodedSample('huge', { length: 4 * 1024 * 1024 + 1 })");
    eq(h.run('sampleBufferCache.has(\'huge\')'), false, 'buffer larger than the cap is not cached');
  }

  // -------------------------------------------------------------------------
  // 6. Unsupported sample rate / audio buffer failure leaves no voice
  // -------------------------------------------------------------------------
  {
    const h = createHarness(romSetup);
    h.run('setSampleDirectory(3, 64)');
    h.run('sampleBufferCache.clear(); sampleBufferCacheBytes = 0;');
    // Install a context whose createBuffer fails, then trigger.
    const Original = FakeAudioContext;
    let failContext = null;
    class FailingAudioContext extends Original {
      constructor() {
        super();
        this.failBufferCreation = true;
        failContext = this;
      }
    }
    FakeAudioContext.instances = [];
    // Patch the sandbox AudioContext binding used by ensureAudioContext().
    h.context.AudioContext = FailingAudioContext;
    eq(h.run('startPcmSample(0, 0, 255)'), false, 'buffer creation failure is ignored');
    ok(failContext !== null, 'failing context was created');
    eq(h.run('sampleVoices[0]'), null, 'failed decode leaves the voice empty');
    eq(h.run('sampleBufferCache.size'), 0, 'failed decode caches nothing');
    ok(h.run('soundMasterBus') === null, 'failed decode does not build the master chain');
    eq(h.run('startPcmSample(0, 0, 255)'), false, 'retry still fails cleanly without throwing');
  }

  // -------------------------------------------------------------------------
  // 7. Context resume and master-chain reuse
  // -------------------------------------------------------------------------
  {
    class SuspendedContext extends FakeAudioContext {
      constructor() {
        super();
        this.state = 'suspended';
      }
    }
    const h = createHarness(romSetup, { audioContextClass: SuspendedContext });
    h.run('setSampleDirectory(3, 64)');
    eq(h.run('startPcmSample(0, 0, 255)'), true, 'sample starts with a suspended context');
    const ctx = h.audioContexts()[0];
    eq(ctx.resumeCalls, 1, 'suspended AudioContext is resumed on sample trigger');
    h.run('startPcmSample(1, 0, 255)');
    eq(ctx.resumeCalls, 1, 'resume is only requested when context creation sees suspended state');
  }

  // -------------------------------------------------------------------------
  // 8. Lifecycle wiring in emulator source
  // -------------------------------------------------------------------------
  {
    ok(/function startChannelSound\(channel, wave, note, octave, duration, patch\) \{\s*ensureAudioContext\(\);/.test(emulatorSource),
      'startChannelSound reuses ensureAudioContext without behavior changes');
    ok(/function ensureSoundMaster\(\)[\s\S]*soundMasterLimiter\.connect\(soundMasterOut\);\s*soundMasterOut\.connect\(aCtx\.destination\);/.test(emulatorSource),
      'ensureSoundMaster keeps the limiter/master output chain');
    ok(/function resetSoundVoices\(\)[\s\S]*stopAllPcmVoices\(\);[\s\S]*sampleDirectoryBank = -1;/.test(emulatorSource),
      'resetSoundVoices stops PCM voices and clears directory state');
    ok(/case OP_XPT16:[\s\S]*?invalidateSampleCache\(\);/.test(emulatorSource),
      'XPT16 invalidates the decoded sample cache');
    ok(/function importRomText\(text\)[\s\S]*?invalidateSampleCache\(\);[\s\S]*?return \{ banks: bankCount, legacy: false \};/.test(emulatorSource),
      'ROM import invalidates the decoded sample cache');
    ok(/popup-close[\s\S]*?stopAllPcmVoices\(\);/.test(emulatorSource),
      'popup close stops active PCM voices');
    ok(/emulate-stop[\s\S]*?stopAllPcmVoices\(\);/.test(emulatorSource),
      'Stop button stops active PCM voices');
    ok(!/startPcmSampleStub|stopPcmSampleStub/.test(emulatorSource),
      'Stage 2 playback stubs are replaced by the real player');
  }

  console.log(`sample playback tests passed: ${checks} checks`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
