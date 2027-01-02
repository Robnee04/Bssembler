#!/usr/bin/env node
/*
 * audio-format.mjs - Punch-Out!! NES Rev 1 audio data format extractor,
 * music/SFX sequence decoder, reference APU trace analyzer, and Bssembler
 * conversion-plan definition (Stage 2 audio format work, Node built-ins only).
 *
 * Library exports:
 *   - DMC sample table ($F766) parsing, raw extraction, delta-PCM decode/WAV
 *   - Bank-6 $9000 blocking 2-bit delta DAC music player ($4011) parser and
 *     cycle-free value simulator (matches the reference trace bit-for-bit)
 *   - Bank-8 music engine tables ($8FFF-$9165) + display/stream grammar
 *     ($9166-$9CFF) and bank-15 note/duration/envelope/noise/DMC tables
 *   - Reference NES boot/title APU trace classification (240-frame default)
 *   - Bssembler audio conversion mapping (no engine/assets changes)
 *
 * CLI:
 *   node tools/punchout/audio-format.mjs --extract [--out DIR]
 *   node tools/punchout/audio-format.mjs --tables  [--out DIR]
 *   node tools/punchout/audio-format.mjs --trace   [--frames N] [--out DIR]
 *   node tools/punchout/audio-format.mjs --summary [--frames N] [--out DIR]
 *   node tools/punchout/audio-format.mjs --help
 *
 * All generated files are written under punchout-assets/audio/ by default
 * (git-ignored). No ROM sample bytes are embedded in this file.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  loadRom,
  DEFAULT_ROM_PATH,
  ROM_IDENTITY,
  cpuAddressToPrgOffset,
} from './rom.mjs';
import {
  NTSC_CPU_HZ,
  DMC_NTSC_RATES,
  DMC_NTSC_CYCLES,
  decodeRegister,
  registerName,
  channelForAddress,
} from './refnes/apu-trace.mjs';
import { NES } from './refnes/nes.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'punchout-assets', 'audio');

/* -------------------------------------------------------------------------- */
/* Address / ROM helpers                                                      */
/* -------------------------------------------------------------------------- */

export const AUDIO_ADDRESSES = Object.freeze({
  // Bank 8 (switchable, CPU $8000-$9FFF, PRG bank 8)
  bank8Base: 0x8000,
  musicCueTable: 0x8fff, // 32 cue start offsets into $9000 playlist bytes
  musicPlaylistTable: 0x9000,
  musicDescriptorBaseLowCue: 0x9069, // used for cue IDs < $10
  musicDescriptorBaseHighCue: 0x90de, // used for cue IDs >= $10
  musicDescriptorFirstRecord: 0x906e, // unified 8-byte record array $906E-$9165
  musicDescriptorLastRecordEnd: 0x9166,
  musicStreamsStart: 0x9166,
  musicStreamsEnd: 0x9d00,
  dmcPlayerCode: 0x8025,
  pulse1SfxHandler: 0x80ca,
  pulse2SfxHandler: 0x84b1,
  musicHandler: 0x88e2,
  // Bank 6 (switchable, CPU $8000-$9FFF, PRG bank 6)
  bank6PlayerEntry: 0x9000,
  bank6PlayerCodeEnd: 0x9122,
  bank6ThresholdTable: 0x90c2,
  bank6ModeTable: 0x90db,
  bank6EventTable: 0x90f6,
  bank6DeltaTable: 0x911a,
  bank6StreamStart: 0x9200,
  bank6StreamEnd: 0x9d00,
  // Fixed bank 15 (CPU $E000-$FFFF)
  periodTable: 0xf53c, // 64 big-endian 11-bit timer periods (2 bytes each)
  durationTable: 0xf5bc, // 184 bytes, indexed by descriptor base + (cmd & $1F)
  controlTable: 0xf674, // 160 bytes pulse control/envelope values
  noiseEnvelopeTable: 0xf714, // 40 bytes noise volume envelope ($0720 down)
  noiseInstrumentBase: 0xf73a, // token is byte offset; used tokens $02..$2A
  dmcTable: 0xf766, // 8 entries x 2 bytes: [4012 addr reg, 4013 len reg]
  sweepTable776: 0xf776, // $F776,Y pulse1 SFX2 sweep modulation (8 bytes)
  noiseTable77d: 0xf77d, // pulse1 SFX6 noise instrument values (17 bytes)
  noiseTable78d: 0xf78d, // pulse1 SFX7 noise instrument values (11 bytes)
  sfxTablesEnd: 0xf869,
  // Fixed bank 13 / 14 code triggers
  fixedMusicCue2Trigger: 0xa523, // $A51F/$A523: request F2=2 (title/boot)
  fixedMusicCue3Trigger: 0xa4de, // $A4DA/$A4DE: request F2=3 (menu/attract)
  sceneScriptAudioOpcode: 0xc70c, // bank-14 scene script: STA $F0,X
  sceneScriptAudioJump: 0xc71d,
});

export const DMC_ENTRY_COUNT = 8;
export const MUSIC_CUE_COUNT = 32;
export const MUSIC_LOOP_MIN_CUE = 0x1a; // F6 >= $1A restarts playlist at end
export const MUSIC_STOP_REQUESTS = Object.freeze([0x1b, 0x1c]); // $F2 stop codes

// NTSC NES PPU frame length: 341 dots/scanline * 262 scanlines / 3 dots per CPU cycle.
export const NES_FRAME_CPU_CYCLES = (341 * 262) / 3;
export const NES_NMI_HZ = NTSC_CPU_HZ / NES_FRAME_CPU_CYCLES;

export function cpuToFileOffset(rom, cpuAddress, switchableBank = 0) {
  return rom.header.prgOffset + cpuAddressToPrgOffset(cpuAddress, switchableBank);
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function readFixed15(rom, addr) {
  if (addr < 0xe000 || addr > 0xffff) {
    throw new RangeError(`readFixed15: $${addr.toString(16)} outside $E000-$FFFF`);
  }
  return rom.prgBanks[15][addr - 0xe000];
}

export function createMusicMemory(rom) {
  return {
    rom,
    read8(addr) {
      if (addr < 0x8000 || addr > 0x9fff) {
        throw new RangeError(`bank8 read $${addr.toString(16)} outside $8000-$9FFF`);
      }
      return rom.prgBanks[8][addr - 0x8000];
    },
    read15(addr) {
      return readFixed15(rom, addr);
    },
  };
}

function makeMem(romOrMem) {
  if (romOrMem && typeof romOrMem.read8 === 'function' && typeof romOrMem.read15 === 'function') {
    return romOrMem;
  }
  return createMusicMemory(romOrMem);
}

/* -------------------------------------------------------------------------- */
/* Generic deterministic writers                                              */
/* -------------------------------------------------------------------------- */

function round(value, digits = 3) {
  const m = 10 ** digits;
  return Math.round(value * m) / m;
}

function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

/** Build a deterministic PCM16 mono RIFF WAVE buffer. */
export function buildWavPcm16(samples, sampleRate) {
  const pcm = samples instanceof Int16Array ? samples : Int16Array.from(samples);
  const dataBytes = pcm.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < pcm.length; i++) buf.writeInt16LE(pcm[i], 44 + i * 2);
  return buf;
}

/* -------------------------------------------------------------------------- */
/* DMC sample table ($F766) and payloads                                      */
/* -------------------------------------------------------------------------- */

/** Decode 1-bit delta DMC payload into 7-bit output levels (0..127). */
export function decodeDmcDelta(raw) {
  const out = new Uint8Array(raw.length * 8);
  let acc = 0;
  let o = 0;
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i];
    for (let bit = 0; bit < 8; bit++) {
      if ((byte >> bit) & 1) acc += 2;
      else acc -= 2;
      if (acc < 0) acc = 0;
      else if (acc > 127) acc = 127;
      out[o++] = acc;
    }
  }
  return out;
}

export function dmcLevelsToPcm16(levels) {
  const pcm = new Int16Array(levels.length);
  for (let i = 0; i < levels.length; i++) {
    // Center the 7-bit unsigned DAC level (0..127) around zero.
    pcm[i] = Math.max(-32768, Math.min(32767, (levels[i] - 64) * 512));
  }
  return pcm;
}

/**
 * Parse the bank-8 DMC sample descriptor table at $F766.
 * The bank-8 player ($8054-$807A) reads (4012 addr reg, 4013 len reg) pairs,
 * writes $4010 = $4F (loop + rate 15) for track index 1 and $0F for the rest,
 * then $4015 = $0F/$1F to enable the DMC channel.
 */
export function parseDmcTable(rom) {
  const tableFileOffset = cpuToFileOffset(rom, AUDIO_ADDRESSES.dmcTable, 0);
  const entries = [];
  for (let i = 0; i < DMC_ENTRY_COUNT; i++) {
    const tableCpu = AUDIO_ADDRESSES.dmcTable + i * 2;
    const tableFileOffset = cpuToFileOffset(rom, tableCpu, 0);
    const sampleAddrReg = rom.bytes[tableFileOffset];
    const lengthReg = rom.bytes[tableFileOffset + 1];
    const startCpu = 0xc000 + (sampleAddrReg << 6);
    const lengthBytes = (lengthReg << 4) + 1;
    const endCpuInclusive = startCpu + lengthBytes - 1;
    const endCpuExclusive = startCpu + lengthBytes;
    const prgOffset = cpuAddressToPrgOffset(startCpu, 0);
    const endPrgOffset = cpuAddressToPrgOffset(endCpuInclusive, 0);
    const prgBank = Math.floor(prgOffset / 8192);
    const fileOffset = rom.header.prgOffset + prgOffset;
    const endFileOffset = rom.header.prgOffset + endPrgOffset;
    const crossesBank = Math.floor(endPrgOffset / 8192) !== prgBank;
    if (prgOffset < 0 || endPrgOffset >= rom.prg.length || endFileOffset >= rom.bytes.length) {
      throw new Error(`DMC entry ${i} ($4012=0x${sampleAddrReg.toString(16)}, $4013=0x${lengthReg.toString(16)}) is outside PRG ROM`);
    }
    const rateByte = i === 1 ? 0x4f : 0x0f;
    const rateIndex = rateByte & 0x0f;
    const rateHz = DMC_NTSC_RATES[rateIndex];
    const rateCycles = DMC_NTSC_CYCLES[rateIndex];
    const raw = rom.bytes.subarray(fileOffset, fileOffset + lengthBytes);
    entries.push({
      index: i,
      tableCpu: '0x' + tableCpu.toString(16).toUpperCase(),
      tableFileOffset: '0x' + tableFileOffset.toString(16),
      sampleAddrRegister: sampleAddrReg,
      lengthRegister: lengthReg,
      startCpu: '0x' + startCpu.toString(16).toUpperCase(),
      endCpuInclusive: '0x' + endCpuInclusive.toString(16).toUpperCase(),
      endCpuExclusive: '0x' + endCpuExclusive.toString(16).toUpperCase(),
      lengthBytes,
      prgBank,
      fileOffset: '0x' + fileOffset.toString(16),
      endFileOffsetExclusive: '0x' + (fileOffset + lengthBytes).toString(16),
      crossesBank,
      rateByte: '0x' + rateByte.toString(16).toUpperCase().padStart(2, '0'),
      rateIndex,
      rateCycles,
      rateHz: round(rateHz, 3),
      loopFlag: !!(rateByte & 0x40),
      durationSeconds: round((lengthBytes * 8) / rateHz, 6),
      sha256: sha256Hex(raw),
      placeholder: i === 0,
    });
  }
  return {
    tableCpu: '0xF766',
    tableFileOffset: '0x' + tableFileOffset.toString(16),
    entryCount: DMC_ENTRY_COUNT,
    entries,
  };
}

export function getDmcSampleData(rom, meta) {
  const fileOffset = Number.parseInt(meta.fileOffset, 16);
  const raw = Buffer.from(rom.bytes.subarray(fileOffset, fileOffset + meta.lengthBytes));
  const levels = decodeDmcDelta(raw);
  const wavRate = Math.round(meta.rateHz);
  const pcm16 = dmcLevelsToPcm16(levels);
  const wav = buildWavPcm16(pcm16, wavRate);
  return { raw, levels, pcm16, wav, wavSampleRate: wavRate };
}

/* -------------------------------------------------------------------------- */
/* Bank 6 $9000 blocking 2-bit delta DAC music player ($4011)                 */
/* -------------------------------------------------------------------------- */

export function parseBank6Player(rom) {
  const b6 = rom.prgBanks[6];
  const m6 = (addr) => {
    if (addr < 0x8000 || addr > 0x9fff) throw new RangeError(`bank6 read $${addr.toString(16)}`);
    return b6[addr - 0x8000];
  };
  const thresholds = [];
  for (let i = 0; i < 26; i++) thresholds.push(m6(AUDIO_ADDRESSES.bank6ThresholdTable + i));
  // $90DB is indexed by $07E1; index 0 ($32) overlaps the threshold table and is unused.
  const modeBytes = [];
  for (let y = 0; y <= 26; y++) modeBytes.push(m6(AUDIO_ADDRESSES.bank6ModeTable + y));
  const eventTable = [];
  for (let i = 0; i < 8; i++) eventTable.push(m6(AUDIO_ADDRESSES.bank6EventTable + i));
  const eventTableTrailingByte = m6(AUDIO_ADDRESSES.bank6EventTable + 8);
  const deltaBlocks = [];
  for (let k = 1; k <= 15; k++) {
    const base = AUDIO_ADDRESSES.bank6DeltaTable + k * 8;
    const block = [];
    for (let j = 0; j < 8; j++) {
      const signed = m6(base + j) << 24 >> 24;
      block.push(signed);
    }
    deltaBlocks.push({ index: k, offset: '0x' + (k * 8).toString(16).toUpperCase(), baseCpu: '0x' + base.toString(16).toUpperCase(), deltas: block });
  }
  const rawStream = Buffer.from(b6.subarray(
    AUDIO_ADDRESSES.bank6StreamStart - 0x8000,
    AUDIO_ADDRESSES.bank6StreamEnd - 0x8000
  ));
  return {
    entryCpu: '0x9000',
    codeRange: '0x9000-0x9121',
    callSite: '$A293-$A29A (fixed bank, gated by $013F==0: cold boot only)',
    streamCpu: '0x9200-0x9CFF',
    streamLengthBytes: rawStream.length,
    streamSha256: sha256Hex(rawStream),
    thresholds,
    modeBytes,
    eventTable,
    eventTableTrailingByte,
    deltaBlocks,
    tables: {
      thresholdTable: '0x90C2-0x90DB (26 page-count thresholds)',
      modeTable: '0x90DB-0x90F5 (indexed $90DB+Y; Y=1..25 modes, Y=26 -> 0 stop)',
      eventTable: '0x90F6-0x90FD (8 pulse-trigger page thresholds)',
      deltaTable: '0x911A-0x9199 (base + 8-byte block index; blocks 1..15 at offsets $08..$7F)',
      stream: '0x9200-0x9CFF (2816 bytes, 4 x 2-bit deltas per byte, loops)',
    },
    rawStream,
  };
}

/**
 * Simulate the bank-6 $9000 player exactly for $4011 output values.
 * Verified to match all 50,177 reference-trace $4011 writes during frames 4..202.
 */
export function simulateBank6Dac(rom, parsed = null) {
  const b6 = rom.prgBanks[6];
  const m6 = (addr) => b6[addr - 0x8000];
  const player = parsed || parseBank6Player(rom);
  let fe = 0x00;
  let ff = 0x92;
  let c0 = 0;
  let c2 = 0;
  let c4 = 0;
  let c6 = 8;
  let e0 = 0;
  let e1 = 0;
  let e2 = 0;
  const outputs = [];
  const modeSequence = [];
  const eventPages = [];
  const pulseTriggers = [];
  function pageUpdate() {
    e0 = (e0 + 1) & 0xff;
    if (e0 === m6(AUDIO_ADDRESSES.bank6ThresholdTable + e1)) e1++;
    if (e0 === m6(AUDIO_ADDRESSES.bank6EventTable + e2)) {
      eventPages.push(e0);
      e2++;
      pulseTriggers.push({
        page: e0,
        $4000: 0x88,
        $4004: 0x88,
        $4001: 0x7f,
        $4005: 0x7f,
        $4003: 0x08,
        $4007: 0x08,
        $4002: 0x96,
        $4006: 0x22,
      });
    }
  }
  function readByte() {
    return m6((ff << 8) | fe);
  }
  function advancePointer() {
    fe = (fe + 1) & 0xff;
    if (fe === 0) {
      ff = (ff + 1) & 0xff;
      if (ff === 0x9d) {
        ff = 0x92;
        fe = 0;
      }
      pageUpdate();
    }
  }
  pageUpdate();
  let modeRecorded = -1;
  let bytesProcessed = 0;
  outer:
  while (outputs.length < 200000) {
    const byte = readByte();
    bytesProcessed++;
    c2 = byte;
    c0 = 4;
    for (let n = 0; n < 4; n++) {
      let idx = c2 & 3;
      if (c4 >= 0x40) idx |= 4;
      idx |= c6;
      let delta = m6(AUDIO_ADDRESSES.bank6DeltaTable + idx);
      if (delta & 0x80) delta -= 256;
      let v = c4 + delta;
      if (v < 0) v = 0;
      else if (v > 255) v = 255;
      c4 = v;
      outputs.push(c4 >> 1);
      c2 >>= 2;
      const nextMode = m6(AUDIO_ADDRESSES.bank6ModeTable + e1);
      if (nextMode === 0) break outer;
      if (e1 !== modeRecorded) {
        modeRecorded = e1;
        modeSequence.push({ page: e0, e1, mode: '0x' + nextMode.toString(16).toUpperCase() });
      }
      c6 = nextMode;
    }
    advancePointer();
  }
  return {
    outputCount: outputs.length,
    outputs: Uint8Array.from(outputs),
    finalAccumulator: c4,
    finalState: { fe, ff, c0, c2, c4, c6, e0, e1, e2 },
    pageCount: e0,
    bytesProcessed,
    eventPages,
    pulseTriggers,
    modeSequence,
    outputSha256: sha256Hex(Uint8Array.from(outputs)),
  };
}

/** Build a playable WAV for the bank-6 DAC stream at the trace-measured rate. */
export function bank6DacWav(rom, parsed = null, sim = null, sampleRate = 15198) {
  const simulation = sim || simulateBank6Dac(rom, parsed);
  const pcm = new Int16Array(simulation.outputs.length);
  for (let i = 0; i < simulation.outputs.length; i++) {
    pcm[i] = Math.max(-32768, Math.min(32767, (simulation.outputs[i] - 64) * 512));
  }
  return { wav: buildWavPcm16(pcm, sampleRate), sampleRate, pcm };
}

/* -------------------------------------------------------------------------- */
/* Bank 15 music tables and bank 8 music engine data                          */
/* -------------------------------------------------------------------------- */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function noteNameFromMidi(midi) {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

export function parseMusicTables(memOrRom) {
  const mem = makeMem(memOrRom);
  const periodTable = [];
  for (let n = 0; n < 64; n++) {
    const high = mem.read15(AUDIO_ADDRESSES.periodTable + n * 2);
    const low = mem.read15(AUDIO_ADDRESSES.periodTable + n * 2 + 1);
    const period = (high << 8) | low;
    const valid = n >= 2 && period > 0;
    const midi = valid ? 34 + n : null;
    periodTable.push({
      index: n,
      tokenByte: n * 2,
      period,
      valid,
      midi,
      name: valid ? noteNameFromMidi(midi) : null,
      pulseHz: valid ? round(NTSC_CPU_HZ / (16 * (period + 1)), 3) : null,
      triangleHz: valid ? round(NTSC_CPU_HZ / (32 * (period + 1)), 3) : null,
    });
  }
  const durationTable = [];
  for (let i = 0; i < 184; i++) durationTable.push(mem.read15(AUDIO_ADDRESSES.durationTable + i));
  const controlTable = [];
  for (let i = 0; i < 160; i++) controlTable.push(mem.read15(AUDIO_ADDRESSES.controlTable + i));
  const noiseEnvelopeTable = [];
  for (let i = 0; i < 40; i++) noiseEnvelopeTable.push(mem.read15(AUDIO_ADDRESSES.noiseEnvelopeTable + i));
  const noiseInstruments = [];
  for (let token = 0x02; token <= 0x2a; token += 4) {
    noiseInstruments.push({
      tokenByte: '0x' + token.toString(16).toUpperCase(),
      ctrl: mem.read15(AUDIO_ADDRESSES.noiseInstrumentBase + token),
      period: mem.read15(AUDIO_ADDRESSES.noiseInstrumentBase + token + 1),
      length: mem.read15(AUDIO_ADDRESSES.noiseInstrumentBase + token + 2),
      usesEnvelope: token >= 0x26,
    });
  }
  return {
    addresses: {
      periodTable: '0xF53C-0xF5BB',
      durationTable: '0xF5BC-0xF673',
      controlTable: '0xF674-0xF713',
      noiseEnvelopeTable: '0xF714-0xF73B',
      noiseInstrumentTable: '0xF73A + token (tokens $02..$2A, stride 4; $F73C-$F766)',
      dmcTable: '0xF766-0xF775',
      sfxTables: '0xF776-0xF869',
    },
    periodTable,
    durationTable,
    controlTable,
    noiseEnvelopeTable,
    noiseInstruments,
    tableSha256: {
      period: sha256Hex(Uint8Array.from(periodTable.flatMap((p) => [p.period >> 8, p.period & 0xff]))),
      duration: sha256Hex(Uint8Array.from(durationTable)),
      control: sha256Hex(Uint8Array.from(controlTable)),
      noiseEnvelope: sha256Hex(Uint8Array.from(noiseEnvelopeTable)),
    },
  };
}

/** Parse one 8-byte music descriptor for a cue ID and playlist byte. */
export function decodeDescriptor(memOrRom, cue, playlistByte) {
  const mem = makeMem(memOrRom);
  const base = cue < 0x10
    ? AUDIO_ADDRESSES.musicDescriptorBaseLowCue
    : AUDIO_ADDRESSES.musicDescriptorBaseHighCue;
  const addr = base + playlistByte;
  const b = [];
  for (let i = 0; i < 8; i++) b.push(mem.read8(addr + i));
  return {
    cue,
    playlistByte,
    address: '0x' + addr.toString(16).toUpperCase(),
    addressInt: addr,
    recordIndex: (addr - AUDIO_ADDRESSES.musicDescriptorFirstRecord) / 8,
    durBase: b[0],
    pointer: (b[2] << 8) | b[1],
    pointerHex: '0x' + ((b[2] << 8) | b[1]).toString(16).toUpperCase(),
    triangleOffset: b[3],
    pulse1Offset: b[4],
    noiseOffset: b[5],
    pulse2Env: b[6],
    pulse1Env: b[7],
  };
}

/** Read the playlist bytes (descriptor offsets) for a cue ID. */
export function parseCuePlaylist(memOrRom, cue) {
  const mem = makeMem(memOrRom);
  if (!Number.isInteger(cue) || cue < 1 || cue >= MUSIC_CUE_COUNT) {
    return { cue, valid: false, startOffset: null, playlistBytes: [], descriptors: [] };
  }
  const startOffset = mem.read8(AUDIO_ADDRESSES.musicCueTable + cue);
  const playlistBytes = [];
  for (let step = 0; step < 64; step++) {
    const v = mem.read8(AUDIO_ADDRESSES.musicPlaylistTable + startOffset + step);
    if (v === 0) break;
    playlistBytes.push(v);
  }
  const descriptors = playlistBytes.map((pb) => decodeDescriptor(mem, cue, pb));
  return { cue, valid: true, startOffset, playlistBytes, descriptors };
}

/**
 * Decode a duration command byte (0x80..0xFF) using descriptor durBase and the
 * 184-byte duration table at $F5BC. Returns duration in NMI ticks (frames).
 */
export function decodeDurationCommand(byte, durBase, durationTable) {
  if (byte < 0x80) throw new RangeError(`decodeDurationCommand: 0x${byte.toString(16)} is not >= 0x80`);
  const index = durBase + (byte & 0x1f);
  if (index < 0 || index >= durationTable.length) {
    throw new RangeError(`duration table index ${index} out of range`);
  }
  return durationTable[index];
}

/** Decode a pulse/triangle note token (0x02 rest or even 0x04..0x7E note). */
export function decodeNoteToken(token, periodTable, channel = 'pulse') {
  if (token === 0x02) return { type: 'rest', token, noteIndex: null, tokenByte: 0x02 };
  if ((token & 1) || token < 0x02 || token > 0x7e) {
    throw new RangeError(`invalid note token 0x${token.toString(16)}`);
  }
  const noteIndex = token / 2;
  const entry = periodTable[noteIndex];
  if (!entry || !entry.valid) throw new RangeError(`note index ${noteIndex} has no period entry`);
  return {
    type: 'note',
    token,
    noteIndex,
    midi: entry.midi,
    noteName: entry.name,
    period: entry.period,
    frequencyHz: channel === 'triangle' ? entry.triangleHz : entry.pulseHz,
  };
}

/** Decode a noise stream token as byte offset into the noise instrument table. */
export function decodeNoiseToken(token, memOrRom) {
  const mem = makeMem(memOrRom);
  if (token === 0) throw new RangeError('decodeNoiseToken: token 0 is a stream-loop marker');
  return {
    token,
    tokenHex: '0x' + token.toString(16).toUpperCase(),
    ctrl: mem.read15(AUDIO_ADDRESSES.noiseInstrumentBase + token),
    period: mem.read15(AUDIO_ADDRESSES.noiseInstrumentBase + token + 1),
    length: mem.read15(AUDIO_ADDRESSES.noiseInstrumentBase + token + 2),
    usesEnvelope: token >= 0x26,
  };
}

/**
 * Decode full music cues into tick-accurate channel events by simulating the
 * bank-8 music handler ($88E2) rules:
 *   - one driver tick per NMI frame (60.0988 Hz)
 *   - pulse2 stream (offset 0) is the master: token 0 ends the descriptor and
 *     advances the cue playlist (restarts when cue ID >= $1A, else stops)
 *   - pulse1 stream offset descriptor.pulse1Offset: 0x00 xx sets $4001 sweep
 *   - triangle stream offset descriptor.triangleOffset: 0x02 rest
 *   - noise stream offset descriptor.noiseOffset: 0x00 wraps to noiseOffset
 *     (and noise is disabled when noiseOffset == 0)
 * Returns one playlist cycle for looping cues (cue >= 0x1A).
 */
export function decodeCueEvents(memOrRom, cue, options = {}) {
  const mem = makeMem(memOrRom);
  const maxTicks = options.maxTicks ?? 200000;
  if (!Number.isInteger(cue) || cue < 1 || cue >= MUSIC_CUE_COUNT) {
    return { cue, valid: false, loops: false, totalTicks: 0, segments: [], status: 'invalid-cue' };
  }
  const playlist = parseCuePlaylist(mem, cue);
  if (!playlist.playlistBytes.length) {
    return { cue, valid: true, loops: cue >= MUSIC_LOOP_MIN_CUE, totalTicks: 0, segments: [], status: 'empty-playlist' };
  }
  const tables = options.tables || parseMusicTables(mem);
  const periodTable = tables.periodTable;
  const durationTable = tables.durationTable;
  const loops = cue >= MUSIC_LOOP_MIN_CUE;
  const segments = [];
  let p2def = 0;
  let p1def = 0;
  let trdef = 0;
  let nodedef = 0;
  let p1sweep = 0x7f;
  let total = 0;
  let segmentIndex = 0;
  while (segmentIndex < playlist.descriptors.length) {
    let desc = playlist.descriptors[segmentIndex++];
    if (segmentIndex > 0 && total >= maxTicks) break;
    const events = { pulse2: [], pulse1: [], triangle: [], noise: [] };
    let p2c = 0;
    let p1c = desc.pulse1Offset;
    let trc = desc.triangleOffset;
    let noc = desc.noiseOffset;
    const timers = [1, 1, 1, 1];
    let segTicks = 0;
    let ended = false;
    let guard = 0;
    while (!ended) {
      if (++guard > maxTicks) throw new Error(`decodeCueEvents: tick guard exceeded for cue 0x${cue.toString(16)}`);
      total++;
      segTicks++;
      if (total > maxTicks) { ended = true; break; }
      // Pulse 2 (master stream, cursor offset 0)
      timers[0]--;
      if (timers[0] === 0) {
        let tokenReads = 0;
        while (true) {
          if (++tokenReads > 4096) throw new Error('pulse2 token guard');
          const b = mem.read8(desc.pointer + p2c); p2c++;
          if (b === 0) { ended = true; break; }
          if (b >= 0x80) {
            p2def = decodeDurationCommand(b, desc.durBase, durationTable);
            continue;
          }
          const note = decodeNoteToken(b, periodTable, 'pulse');
          timers[0] = p2def;
          events.pulse2.push({
            tick: segTicks,
            token: '0x' + b.toString(16).toUpperCase(),
            tokenInt: b,
            durationTicks: p2def,
            ...note,
          });
          break;
        }
      }
      if (ended) break;
      // Pulse 1 (cursor descriptor.pulse1Offset; 0x00 xx = sweep byte)
      timers[1]--;
      if (timers[1] === 0) {
        let tokenReads = 0;
        while (true) {
          if (++tokenReads > 4096) throw new Error('pulse1 token guard');
          const b = mem.read8(desc.pointer + p1c); p1c++;
          if (b >= 0x80) {
            p1def = decodeDurationCommand(b, desc.durBase, durationTable);
            continue;
          }
          if (b === 0) {
            p1sweep = mem.read8(desc.pointer + p1c); p1c++;
            continue;
          }
          const note = decodeNoteToken(b, periodTable, 'pulse');
          timers[1] = p1def;
          events.pulse1.push({
            tick: segTicks,
            token: '0x' + b.toString(16).toUpperCase(),
            tokenInt: b,
            durationTicks: p1def,
            sweep: p1sweep,
            ...note,
          });
          break;
        }
      }
      // Triangle (cursor descriptor.triangleOffset)
      timers[2]--;
      if (timers[2] === 0) {
        let tokenReads = 0;
        while (true) {
          if (++tokenReads > 4096) throw new Error('triangle token guard');
          const b = mem.read8(desc.pointer + trc); trc++;
          if (b >= 0x80) {
            trdef = decodeDurationCommand(b, desc.durBase, durationTable);
            continue;
          }
          timers[2] = trdef;
          if (b === 0) {
            events.triangle.push({
              tick: segTicks,
              token: '0x00',
              tokenInt: 0,
              durationTicks: trdef,
              type: 'gate',
              noteIndex: 0,
              midi: null,
              noteName: null,
              period: 0,
              frequencyHz: null,
            });
          } else {
            const note = decodeNoteToken(b, periodTable, 'triangle');
            events.triangle.push({
              tick: segTicks,
              token: '0x' + b.toString(16).toUpperCase(),
              tokenInt: b,
              durationTicks: trdef,
              ...note,
            });
          }
          break;
        }
      }
      // Noise (cursor descriptor.noiseOffset; 0 wraps to noiseOffset)
      if (desc.noiseOffset !== 0) {
        timers[3]--;
        if (timers[3] === 0) {
          let tokenReads = 0;
          while (true) {
            if (++tokenReads > 4096) throw new Error('noise token guard');
            const b = mem.read8(desc.pointer + noc); noc++;
            if (b >= 0x80) {
              nodedef = decodeDurationCommand(b, desc.durBase, durationTable);
              continue;
            }
            if (b === 0) {
              noc = desc.noiseOffset;
              continue;
            }
            timers[3] = nodedef;
            const info = decodeNoiseToken(b, mem);
            events.noise.push({
              tick: segTicks,
              token: '0x' + b.toString(16).toUpperCase(),
              tokenInt: b,
              durationTicks: nodedef,
              ...info,
            });
            break;
          }
        }
      }
    }
    segments.push({
      descriptor: {
        address: desc.address,
        pointer: desc.pointerHex,
        durBase: '0x' + desc.durBase.toString(16).toUpperCase(),
        triangleOffset: desc.triangleOffset,
        pulse1Offset: desc.pulse1Offset,
        noiseOffset: desc.noiseOffset,
        pulse2Env: '0x' + desc.pulse2Env.toString(16).toUpperCase(),
        pulse1Env: '0x' + desc.pulse1Env.toString(16).toUpperCase(),
      },
      ticks: segTicks,
      eventCounts: {
        pulse2: events.pulse2.length,
        pulse1: events.pulse1.length,
        triangle: events.triangle.length,
        noise: events.noise.length,
      },
      events,
    });
    if (!loops) {
      // A non-looping cue plays each playlist descriptor exactly once.
      if (segmentIndex >= playlist.descriptors.length) break;
    } else if (segments.length >= playlist.descriptors.length) {
      // Return one complete cycle of the looping cue.
      break;
    }
  }
  return {
    cue,
    valid: true,
    loops,
    totalTicks: total,
    segments,
    status: 'ok',
  };
}

/** Summarize one cue without embedding full event arrays. */
export function summarizeCueEvents(decoded) {
  const counts = { pulse2: 0, pulse1: 0, triangle: 0, noise: 0 };
  for (const seg of decoded.segments) {
    for (const ch of Object.keys(counts)) counts[ch] += seg.events[ch].length;
  }
  return {
    cue: decoded.cue,
    cueHex: '0x' + decoded.cue.toString(16).padStart(2, '0').toUpperCase(),
    status: decoded.status,
    loops: decoded.loops,
    descriptorCount: decoded.segments.length,
    totalTicks: decoded.totalTicks,
    segmentTicks: decoded.segments.map((s) => s.ticks),
    descriptorAddresses: decoded.segments.map((s) => s.descriptor.address),
    streamPointers: decoded.segments.map((s) => s.descriptor.pointer),
    eventCounts: counts,
  };
}

/** Decode catalog of all 32 music cue IDs. */
export function parseCueCatalog(memOrRom, options = {}) {
  const mem = makeMem(memOrRom);
  const tables = options.tables || parseMusicTables(mem);
  const cues = [];
  for (let cue = 0; cue < MUSIC_CUE_COUNT; cue++) {
    if (cue === 0) {
      cues.push({
        cue: 0,
        cueHex: '0x00',
        status: 'invalid-no-music',
        loops: false,
        descriptorCount: 0,
        totalTicks: 0,
        segmentTicks: [],
        descriptorAddresses: [],
        streamPointers: [],
        eventCounts: { pulse2: 0, pulse1: 0, triangle: 0, noise: 0 },
      });
      continue;
    }
    const playlist = parseCuePlaylist(mem, cue);
    const base = {
      cue,
      cueHex: '0x' + cue.toString(16).padStart(2, '0').toUpperCase(),
      startOffset: '0x' + playlist.startOffset.toString(16).toUpperCase(),
      playlistBytes: playlist.playlistBytes.map((v) => '0x' + v.toString(16).toUpperCase()),
      loops: cue >= MUSIC_LOOP_MIN_CUE,
      stopRequestCode: MUSIC_STOP_REQUESTS.includes(cue),
    };
    if (!playlist.playlistBytes.length) {
      cues.push({
        ...base,
        status: 'empty-playlist',
        descriptorCount: 0,
        totalTicks: 0,
        segmentTicks: [],
        descriptorAddresses: [],
        streamPointers: [],
        eventCounts: { pulse2: 0, pulse1: 0, triangle: 0, noise: 0 },
      });
      continue;
    }
    const decoded = decodeCueEvents(mem, cue, { tables, maxTicks: options.maxTicks ?? 200000 });
    const sum = summarizeCueEvents(decoded);
    cues.push({
      ...base,
      ...sum,
      descriptors: playlist.descriptors.map((d) => ({
        address: d.address,
        pointer: d.pointerHex,
        durBase: '0x' + d.durBase.toString(16).toUpperCase(),
        triangleOffset: d.triangleOffset,
        pulse1Offset: d.pulse1Offset,
        noiseOffset: d.noiseOffset,
        pulse2Env: '0x' + d.pulse2Env.toString(16).toUpperCase(),
        pulse1Env: '0x' + d.pulse1Env.toString(16).toUpperCase(),
      })),
    });
  }
  return {
    schema: 'punchout-audio-cues/1',
    cueCount: MUSIC_CUE_COUNT,
    loopMinCue: '0x1A',
    stopRequests: ['0x1B', '0x1C', '0x80 (high bit set on F2)'],
    cues,
  };
}

/** Bank-8 dispatch variables and fixed-bank trigger inventory (static). */
export function describeEngine() {
  return {
    timing: {
      driver: 'bank 8 $8000 called once per NMI frame',
      nmiHz: round(NES_NMI_HZ, 4),
      msPerTick: round(1000 / NES_NMI_HZ, 4),
      frameCpuCycles: round(NES_FRAME_CPU_CYCLES, 4),
      tickMeaning: 'one driver tick = one NMI frame; duration table values are ticks',
    },
    variables: {
      $F0: 'pulse1 SFX request (0 none, 1..0x18 cue, $80 stop); cleared by $8013 each tick',
      $F1: 'pulse2 SFX request (0 none, 1..0x15 cue, $80 stop); cleared by $8015 each tick',
      $F2: 'music request (0 none/continue, 1..0x1A/0x1D..0x1F cue ID, 0x1B/0x1C or >=0x80 stop); cleared each tick',
      $F3: 'DMC sample-sequence request (0 none, 1..7 sample index, $80 stop); cleared each tick',
      $F4: 'active pulse1 SFX cue/state ID (set by $F494/$F4EF/$F518)',
      $F5: 'active pulse2 SFX cue/state ID (set by $84B1 handler block)',
      $F6: 'active music cue ID (set from $F2 at $8969; cleared at $8902)',
      $F7: 'active DMC sample index (set at $8040; 0 idle; 1 is special looped sample)',
      $071E: 'DMC sample dwell counter (init 14 ticks; advances to next sample index)',
      $071F: 'DMC sample gate counter (init 5, or 3 when $F7==7; reaching 0 writes $4015=$0F)',
      $0724: 'pulse1 SFX claims noise channel ($400C)',
      $0725: 'pulse1 SFX claims pulse2 ($4004/$4005)',
      $0726: 'pulse1 SFX active/timer gate',
      $0700_0703: 'per-stream duration counters (pulse2, pulse1, triangle, noise)',
      $0704_0707: 'per-stream default durations loaded by 0x80-0xFF commands',
      $0708_0709: 'pulse2/pulse1 envelope decay counters',
      $070A: 'active music cue ID copy',
      $070B: 'playlist step index',
      $070C: 'noise stream loop offset copy',
      $070D: 'duration table base offset for current descriptor',
      $070E: 'pulse1 sweep byte token ($00 xx command; init $7F)',
      $071C: 'pulse2 envelope/vibrato parameter (descriptor byte 6)',
      $071D: 'pulse1 envelope/vibrato parameter (descriptor byte 7)',
      $0722: 'triangle stream cursor',
      $0723: 'noise stream cursor',
      $0720_0721: 'noise envelope counter/current noise token',
      $0712: 'SFX timer/state',
      $0713: 'SFX pitch/timing accumulator',
      $0715_0717: 'SFX pulse2 timers/state',
      $072A_072C: 'triangle gating state',
      '$06BF-$06C2': 'NOT audio: palette/scroll fade state ($06C0-$06C2 used by $A06B palette fade and $BDB1 scroll update)',
    },
    musicStreamGrammar: {
      pulse2: 'offset 0 master stream: 0x80-0xFF set default duration via $F5BC[desc.durBase+(b&0x1F)]; 0x00 ends descriptor/advances playlist; 0x02 rest; even 0x04-0x7E note (period table index b/2)',
      pulse1: 'descriptor.pulse1Offset: same duration/rest/note tokens; 0x00 followed by a byte sets $4001 sweep (no sweep tokens used in ROM data)',
      triangle: 'descriptor.triangleOffset: same duration/rest/note tokens; 0x02 mutes $4008; 0x00 gates at period 0 (no token 00 observed in ROM)',
      noise: 'descriptor.noiseOffset (stream disabled if 0): 0x80-0xFF set default duration; 0x00 wraps cursor to noiseOffset; other byte = offset into instrument table at $F73A (observed 0x02..0x2A step 4); token >= 0x26 also enables volume envelope from $F714/$0720',
    },
    descriptorLayout: {
      bytes: [
        '+0 $070D duration table base (0x17/0x45/0x5C/0x73 in ROM)',
        '+1 pointer low byte ($F8)',
        '+2 pointer high byte ($F9)',
        '+3 $0722 triangle stream offset',
        '+4 $FD pulse1 stream offset',
        '+5 $0723/$070C noise stream offset + noise loop offset',
        '+6 $071C pulse2 envelope/vibrato parameter',
        '+7 $071D pulse1 envelope/vibrato parameter',
      ],
      recordRange: '$906E-$9165 (31 records x 8 bytes); cues < 0x10 select via base $9069 + playlist byte; cues >= 0x10 via base $90DE + playlist byte',
    },
    cueTableLayout: {
      cueStartTable: '$8FFF-$901E (32 bytes; offset into $9000 playlist table)',
      playlistRegion: '$9000-$906D (descriptor offsets; 0 ends playlist)',
      descriptorRegion: '$906E-$9165 (31 x 8-byte records)',
      streamsRegion: '$9166-$9CFF (shared per-descriptor channel streams + overlap/shared tails)',
    },
    triggers: [
      'Fixed $A51F/$A523: $F2=2 title/boot music (first boot only, $013F==0)',
      'Fixed $A4DA/$A4DE: $F2=3 menu/attract sequence ($A4CC)',
      'Fixed $AC43: $F2=0x0E; $AC86/$ACA4: $F2=4; $ACF4: $F2=8; $AD1D/$BD82: $F2=0x1A; $AE84/$A47E: $F2=$80 stop',
      'Fixed $A750: stop all four channels ($F0-$F3=$80) every NMI while $04 != $FF in gameplay mode',
      'Bank-14 scene script opcode at $C70C: byte (id<<2)|channel (0=$F0 pulse1 SFX, 1=$F1 pulse2 SFX, 2=$F2 music, 3=$F3 DMC); bit 7 set writes $80-$83 stop; command exits to $C550',
      'Fixed $A8C1/$A907: $F3=1 starts DMC sample sequence 1..6 (also $F3=1 in scene scripts, e.g. match intro)',
      'Fixed $BC47/$BC49: script/pulse1 SFX trigger writing $F0 (and $F4=0x18 path)',
    ],
    sfxInventory: {
      pulse1Handler: '$80CA-$88E1: request $F0 IDs 0x01..0x18 (0x01 $8085, 0x02 $80EB, 0x03 $8124, 0x04 $8170, 0x05 $8190, 0x06 $81F2, 0x07 $8215, 0x08 $8222, 0x09 $8233, 0x0A $8258, 0x0B $828F->$8258, 0x0C $82A2, 0x0D $82D0, 0x0E $82F2, 0x0F $82FE, 0x10 $830A, 0x11 $8359, 0x12 $8367, 0x13 $8378, 0x14 $8395, 0x15 $83B2, 0x16 $83CD, 0x17 $8423, 0x18 $8440)',
      pulse2Handler: '$84B1-$88E1: request $F1 IDs 0x01..0x15 (0x01 $848A, 0x02 $84DC, 0x03 $8523, 0x04 $8553, 0x05 $8575, 0x06 $859D, 0x07 $85DB, 0x08 $85FA, 0x09 $860D, 0x0A $8646, 0x0B $8681, 0x0C $8694, 0x0D $86BC, 0x0E $86FC, 0x0F $872B, 0x10 $8753, 0x11 $87F4, 0x12 $8823, 0x13 $885C, 0x14 $887B, 0x15 $88CF)',
      dmcHandler: '$8025-$8084: request $F3 1..7 plays sample table entry $F7 ($F766 + 2*Y), dwell 14 ticks, gate 5 ticks (3 ticks if index 7); track 1 uses $4010=$4F (loop+rate 15) and never advances; next sample index queued at $801C; $F7>=6 stops/$4015=$0F',
      note: 'SFX routines are code-driven sequencers writing raw APU registers and RAM state, not table sequences; semantics beyond pulse/noise/triangle/DMC generator usage are HYPOTHESIS',
    },
    resetInit: 'Fixed $A1E5-$A1F7: $4010=0, $4011=0, $4017=$40, $4015=$0F; $A2CB-$A2D1 initializes $F0=$F1=$F3=$80 stop requests',
  };
}

/* -------------------------------------------------------------------------- */
/* Reference APU trace analysis                                               */
/* -------------------------------------------------------------------------- */

/** Run the deterministic reference NES boot/title path and collect APU trace. */
export function runBootTitleTrace(options = {}) {
  const {
    romPath = DEFAULT_ROM_PATH,
    rom = null,
    frames = 240,
  } = options;
  if (!Number.isInteger(frames) || frames < 1) {
    throw new RangeError('runBootTitleTrace: frames must be an integer >= 1');
  }
  const loadedRom = rom || loadRom(romPath);
  const nes = new NES(loadedRom, { traceApu: true });
  let loopFrame = 0;
  const audioRequests = [];
  const fadeRam = { count: 0, frames: [] };
  const origWrite = nes.write.bind(nes);
  nes.write = (addr, value) => {
    const v = value & 0xff;
    if (addr < 0x2000) {
      const a = addr & 0x07ff;
      if (a >= 0xf0 && a <= 0xf7 && v !== 0) {
        audioRequests.push({
          loopFrame,
          ppuFrame: nes.ppu.frame,
          register: 'F' + (a - 0xf0),
          value: '0x' + v.toString(16).toUpperCase(),
          valueInt: v,
          pc: '0x' + nes.cpu.pc.toString(16).toUpperCase(),
        });
      }
      if (a >= 0x06bf && a <= 0x06c2) {
        fadeRam.count++;
        if (fadeRam.frames.length < 8) fadeRam.frames.push({ loopFrame, ppuFrame: nes.ppu.frame, addr: a, value: v, pc: '0x' + nes.cpu.pc.toString(16).toUpperCase() });
      }
    }
    return origWrite(addr, value);
  };
  for (loopFrame = 1; loopFrame <= frames; loopFrame++) {
    nes.stepFrame();
  }
  const events = nes.apuTrace.getEvents();
  const traceSha256 = sha256Hex(nes.apuTrace.toJSONL());
  return {
    rom: loadedRom,
    nes,
    frames,
    events,
    audioRequests,
    fadeRam,
    traceSha256,
    apuSnapshot: nes.apuTrace.toJSONObject(),
  };
}

function numericHexSort(a, b) {
  return Number.parseInt(a, 16) - Number.parseInt(b, 16);
}

/** Classify APU trace events by register/channel/function and extract timing. */
export function classifyApuTrace(traceResult) {
  const { events, frames, audioRequests = [], fadeRam = null, traceSha256 = null } = traceResult;
  const byRegister = {};
  const byAddress = {};
  const byChannel = {};
  const byKind = {};
  let firstFrame = null;
  let lastFrame = null;
  let firstCycle = null;
  let lastCycle = null;
  const framesWithEvents = new Set();
  const e4011 = [];
  for (const e of events) {
    byRegister[e.register] = (byRegister[e.register] || 0) + 1;
    const hex = e.addressHex.toLowerCase();
    byAddress[hex] = (byAddress[hex] || 0) + 1;
    byChannel[e.channel] = (byChannel[e.channel] || 0) + 1;
    byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    if (firstFrame === null) { firstFrame = e.frame; firstCycle = e.cpuCycle; }
    lastFrame = e.frame;
    lastCycle = e.cpuCycle;
    framesWithEvents.add(e.frame);
    if (e.address === 0x4011) e4011.push(e);
  }
  const sortedAddress = {};
  for (const k of Object.keys(byAddress).sort(numericHexSort)) sortedAddress[k] = byAddress[k];
  // Boot DAC player window: bank-6 $9000 $4011 writes from frame 4 onward
  // (the frame-2 $4011=0 write is fixed-bank init $A1ED).
  const bootDacEvents = e4011.filter((e) => e.frame >= 4);
  const bootDac = {
    firstEventFrame: bootDacEvents.length ? bootDacEvents[0].frame : null,
    lastEventFrame: bootDacEvents.length ? bootDacEvents[bootDacEvents.length - 1].frame : null,
    writeCount: bootDacEvents.length,
    firstCycle: bootDacEvents.length ? bootDacEvents[0].cpuCycle : null,
    lastCycle: bootDacEvents.length ? bootDacEvents[bootDacEvents.length - 1].cpuCycle : null,
    levelMin: bootDacEvents.length ? Math.min(...bootDacEvents.map((e) => e.value)) : null,
    levelMax: bootDacEvents.length ? Math.max(...bootDacEvents.map((e) => e.value)) : null,
    initWriteFrame: e4011.length ? e4011[0].frame : null,
  };
  if (bootDacEvents.length > 1) {
    const deltas = [];
    for (let i = 1; i < bootDacEvents.length; i++) {
      deltas.push(bootDacEvents[i].cpuCycle - bootDacEvents[i - 1].cpuCycle);
    }
    const sorted = deltas.slice().sort((a, b) => a - b);
    const sum = deltas.reduce((a, b) => a + b, 0);
    bootDac.cycleInterval = {
      count: deltas.length,
      min: sorted[0],
      median: sorted[Math.floor(sorted.length / 2)],
      max: sorted[sorted.length - 1],
      averageCycles: round(sum / deltas.length, 3),
      approximateHz: round(NTSC_CPU_HZ / (sum / deltas.length), 2),
    };
  }
  // DMC control register writes ($4010/$4012/$4013) and delta start events
  const dmcControlWrites = events
    .filter((e) => e.address === 0x4010 || e.address === 0x4012 || e.address === 0x4013)
    .map((e) => ({
      frame: e.frame,
      cpuCycle: e.cpuCycle,
      address: e.addressHex,
      value: '0x' + e.value.toString(16).toUpperCase(),
    }));
  // Title music onset: after boot DAC ends, first pulse/triangle/noise writes.
  const bootEnd = bootDac.lastEventFrame ?? 0;
  const postBootMusicEvents = events.filter((e) => e.frame > bootEnd && e.channel !== 'dmc' && e.channel !== 'frame' && e.channel !== 'status');
  const firstMusicFrame = postBootMusicEvents.length ? postBootMusicEvents[0].frame : null;
  const firstNoteEvents = postBootMusicEvents.filter((e) =>
    ['PULSE1_TIMER_LO', 'PULSE1_LENGTH_TIMER_HI', 'PULSE2_TIMER_LO', 'PULSE2_LENGTH_TIMER_HI',
      'TRIANGLE_TIMER_LO', 'TRIANGLE_LENGTH_TIMER_HI', 'NOISE_PERIOD', 'NOISE_LENGTH'].includes(e.register)
  );
  const firstNoteFrame = firstNoteEvents.length ? firstNoteEvents[0].frame : null;
  const controlOnlyEvents = postBootMusicEvents.filter((e) =>
    ['PULSE1_CTRL', 'PULSE2_CTRL', 'TRIANGLE_LINEAR_CTRL', 'NOISE_CTRL'].includes(e.register)
  );
  const firstControlFrame = controlOnlyEvents.length ? controlOnlyEvents[0].frame : null;
  const requestF2 = audioRequests.filter((r) => r.register === 'F2' && r.valueInt === 2);
  const requestF6 = audioRequests.filter((r) => r.register === 'F6' && r.valueInt === 2);
  const frameCounterWrites = events.filter((e) => e.address === 0x4017);
  const statusWrites = events.filter((e) => e.address === 0x4015);
  const frameCounterDeltas = [];
  for (let i = 1; i < frameCounterWrites.length; i++) {
    if (frameCounterWrites[i].frame === frameCounterWrites[i - 1].frame + 1) {
      let d = frameCounterWrites[i].cpuCycle - frameCounterWrites[i - 1].cpuCycle;
      if (d > 0) frameCounterDeltas.push(d);
    }
  }
  let frameCounterInterval = null;
  if (frameCounterDeltas.length) {
    const sorted = frameCounterDeltas.slice().sort((a, b) => a - b);
    const sum = frameCounterDeltas.reduce((a, b) => a + b, 0);
    frameCounterInterval = {
      count: frameCounterDeltas.length,
      min: sorted[0],
      median: sorted[Math.floor(sorted.length / 2)],
      max: sorted[sorted.length - 1],
      averageCycles: round(sum / frameCounterDeltas.length, 3),
      approximateHz: round(NTSC_CPU_HZ / (sum / frameCounterDeltas.length), 4),
    };
  }
  const musicEventsThroughEnd = postBootMusicEvents.length;
  const titleMusic = {
    cueId: 2,
    decodedCueTicks: 478,
    decodedSegments: [29, 449],
    requestF2: requestF2.length
      ? {
          ppuFrame: requestF2[0].ppuFrame,
          completedFrame: requestF2[0].loopFrame,
          value: requestF2[0].value,
          pc: requestF2[0].pc,
        }
      : null,
    activeF6: requestF6.length
      ? {
          ppuFrame: requestF6[0].ppuFrame,
          completedFrame: requestF6[0].loopFrame,
          value: requestF6[0].value,
          pc: requestF6[0].pc,
        }
      : null,
    firstMusicControlWriteFrame: firstControlFrame,
    firstMusicNoteWriteFrame: firstNoteFrame,
    firstMusicEvents: firstNoteEvents.slice(0, 8).map((e) => ({
      frame: e.frame,
      cpuCycle: e.cpuCycle,
      address: e.addressHex,
      register: e.register,
      value: e.value,
      decoded: e.decoded,
    })),
    postBootMusicEventCount: musicEventsThroughEnd,
  };
  const dmcSampleStartWrites = events.filter((e) => e.address === 0x4012 || e.address === 0x4013).length;
  return {
    schema: 'punchout-apu-trace-summary/1',
    frames,
    eventCount: events.length,
    dropped: traceResult.apuSnapshot ? traceResult.apuSnapshot.dropped : 0,
    byKind,
    byChannel,
    byRegister,
    byAddress: sortedAddress,
    frameSpan: {
      firstEventFrame: firstFrame,
      lastEventFrame: lastFrame,
      firstEventCycle: firstCycle,
      lastEventCycle: lastCycle,
      framesWithEvents: framesWithEvents.size,
    },
    frameCounterWrites: {
      count: frameCounterWrites.length,
      values: [...new Set(frameCounterWrites.map((e) => e.value))].map((v) => '0x' + v.toString(16).toUpperCase()),
      firstFrames: frameCounterWrites.slice(0, 4).map((e) => e.frame),
      lastFrames: frameCounterWrites.slice(-4).map((e) => e.frame),
      consecutiveFrameCycleInterval: frameCounterInterval,
    },
    statusWrites: {
      count: statusWrites.length,
      values: [...new Set(statusWrites.map((e) => e.value))].map((v) => '0x' + v.toString(16).toUpperCase()),
    },
    dmc: {
      controlRegisterWrites: dmcControlWrites,
      dmcSampleStartWrites,
      note: dmcSampleStartWrites === 0
        ? 'No DMC delta sample starts in the 240-frame boot/title path ($4010/$4012/$4013 only fixed init $4010=0 at frame 2).'
        : 'DMC delta sample start writes present.',
    },
    bootDac,
    titleMusic,
    audioRequests,
    fadeRam,
    traceSha256,
    notes: [
      'All 50,178 $4011 writes are DMC_DIRECT_LOAD writes; 50,177 are the bank-6 $9000 player (frames 4..202), 1 is fixed init ($A1ED, frame 2).',
      'Trace event frames are ppu.frame at bus-access granularity; the F2/F6 request instrumentation records completedFrame (step loop) and ppuFrame separately (differ by 1 at the NMI boundary).',
      'Boot DMC/DAC window frames 4..202 has no bank-8 NMI audio tick ($4017/$4015 writes resume at frame 202).',
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Bssembler conversion plan                                                  */
/* -------------------------------------------------------------------------- */

export const BSSEMBLER_CONVERSION_PLAN = Object.freeze({
  schema: 'punchout-audio-conversion-plan/1',
  sourceMapping: {
    timing: {
      referenceTickHz: 60.0988,
      referenceTickMs: 16.639,
      bssemblerSndcTickMs: 10,
      bssemblerTickRule: 'ticks = clamp(1, 255, round(frames * 16.639 / 10)) = round(frames * 1.6639)',
      longNotes: 'durations > 255 ticks (max 2.55 s; NES table reaches 224 frames = 3.73 s) must be split into consecutive same-pitch SNDC notes (each <=255 ticks) or same-pitch tracker rows',
      drift: 'Bssembler 60 Hz SYN vs NES 60.0988 Hz = 0.164% slow (about 52 ms per 32 s loop); align by row count and accept or resync per loop boundary',
      recommendedStepTicks: 2,
      recommendedRowsPerPattern: 32,
      note: 'row grid at 20 ms rows keeps 128-row bars; a 16.6 ms NES tick quantizes to 10 ms or 20 ms with <= +/-5 ms / +/-3.4 ms timing error; use stepTicks=1/rows=64 for tighter melodies if row budget allows',
    },
    channelMapping: [
      { nes: 'Pulse 1 ($4000-$4003)', bssembler: 'Synth channel 0 or 1, WAVE 0 square', detail: 'duty via PATCH pulseWidth: 0/1/2/3 -> 32/64/128/191 (~12.5/25/50/75%); volume/envelope via PATCH ADSR or per-note duration; sweep/vibrato baked as discrete SNDC pitch steps' },
      { nes: 'Pulse 2 ($4004-$4007)', bssembler: 'Synth channel 0 or 1, WAVE 0 square', detail: 'same as Pulse 1; scheduler priority must protect fight music/SFX channel ownership' },
      { nes: 'Triangle ($4008-$400B)', bssembler: 'Synth channel 2, WAVE 2 triangle', detail: 'flat volume; linear-counter gate mapped to note duration/PATCH sustain; no per-note linear counter' },
      { nes: 'Noise ($400C-$400F)', bssembler: 'Synth channel 3, WAVE 3 noise (band-passed white noise)', detail: 'noise instrument table $F73A tokens 0x02..0x2A map to note/octave presets approximating NES periods 0x03/0x06/0x08/0x0A/0x07/0x00/0x01/0x02; short-mode metallic LFSR unavailable; envelope tokens >=0x26 baked into duration/preset' },
      { nes: 'DMC ($4010-$4013)', bssembler: 'PCM voices 0-3 via SMPTAB/SMP/SMPSTOP', detail: 'decode DMC delta payloads to PCM16, resample 16 kHz, encode IMA ADPCM BSMP bank with tools/make-sample-bank.mjs; BSMP has whole-sample loop flag only (bit 0), no per-sample rate/pitch/IRQ; schedule SMP calls every 14-tick dwell (5-tick gate) if hardware gating is needed' },
      { nes: 'Bank-6 $9000 direct-load DAC ($4011)', bssembler: 'PCM voices 0-3 via BSMP (pre-rendered WAV)', detail: 'session-only boot/title lead-in (~199 frames, 50,177 samples at ~15.2 kHz); offline decode from simulateBank6Dac(), resample to 16 kHz with tools/make-sample-bank.mjs, play once at boot; or omit for gameplay-only build' },
    ],
    sequenceMapping: [
      'Parse cue playlist at $8FFF + playlist bytes at $9000 + descriptors $906E-$9165 + streams $9166-$9CFF with decodeCueEvents().',
      'Emit 5-channel .bssound.json project: notes from pulse/triangle streams -> rows/events with WAVE/SNDC; rests as gaps; duration commands -> row/note duration in 10 ms ticks; pulse1 0x00 xx sweep tokens -> discrete SNDC pitch steps if present (none in current ROM streams).',
      'One descriptor play segment becomes one tracker pattern (rowsPerPattern <=128); playlist descriptors become order entries following sequence order; looping cues (ID >= 0x1A: 0x1A, 0x1D, 0x1E, 0x1F) loop order; non-loop cues end after last descriptor.',
      'Descriptor envelope bytes ($071C/$071D) select pulse control/volume curves in $F674 (envBase + decayCounter>>2) or vibrato (+/-1 timer unit): approximate each distinct curve with PATCH preset (wave 0 duty/ADSR/pulseWidth) keyed by descriptor, or pre-bake volume changes into split notes; record approximation.',
      'SFX requests $F0/$F1 map to named SFX IDs 0x01..0x18 / 0x01..0x15; hand-code sequence data per SFX routine ($80CA/$84B1 states) into SFX scheduler entries with priorities; preserve stop requests ($80) and music-vs-SFX priority policy (NES SFX can overlay music channels; Bssembler SFX scheduler guard only protects SFX-vs-SFX).',
      'Bank-14 scene script audio opcode $C70C decodes to channel 0..3 (F0/F1/F2/F3) + cue ID; use as event trigger table for gameplay: cue 2=title/boot, cue 3=menu/attract, cue 0x1F=Glass Joe fight loop, cue 0x0A=match intro, cue 0x11=opponent/match intro cue, cue 0x1A=ending, F3=1..7 DMC sample sequences.',
    ],
    dmcSampleExport: {
      decode: '1-bit delta per byte LSB-first: 1 -> +2, 0 -> -2, clamp 0..127; output level -> PCM16 (level-64)*512',
      sourceRate: 'all 8 table entries use rate byte 0x0F or 0x4F -> rate index 15 = 33143.944 Hz (1789773/54)',
      outputRate: 16000,
      pipeline: 'tools/make-sample-bank.mjs --bank <bank> --offset <offset> --rate 16000 --normalize-db -1 --loop <ids> --out <name>.bsrom --manifest <name>.json <sample-wavs...>',
      bankBudget: 'IMA ADPCM 4-bit mono = 0.5 B/frame; 33144 Hz source -> 16 kHz target gives 8,000 B/s; all 7 samples total 5047 DMC bytes -> 40376 raw PCM samples (~40.4 k samples at 33144 Hz, ~2.5 s); at 16 kHz IMA <= ~20 KB payload + directory; 64 KiB BSMP bank is ample',
      note: 'DMC loop flag only set for table entry 1 ($4010=$4F); BSMP loop flag is whole-sample only. Sample 0 is a 1-byte $C200 placeholder in bank 14 (skip or encode as silent blip).',
    },
    runtimeIntegration: [
      'Allocate one BSMP sample bank for DMC samples (IDs 0..7 aligned to DMC table indices; optionally append bank-6 boot DAC WAV as an extra one-shot ID).',
      'Call smptab(bank, offset) once at boot; before ROM imports; map F3 request 1..7 / $80 to SMP(voice, id, volume) / SMPSTOP; pre-bake 5-tick gate or schedule SMPSTOP 5 frames after trigger.',
      'Embed title/menu/fight song data via exportProject kinds song-player/data or standalone; tick SFX scheduler once per 60 Hz SYN frame; drive tracker rows at stepTicks cadence; call SNDC only on note onsets to avoid retrigger fade artifacts.',
      'Set per-channel patches from descriptor envelope classes; preserve pulse width duty mapping; noise tracks use wave 3 with note/octave mapping of noise tokens; triangle uses wave 2.',
      'Keep gameplay orchestration mapping from scene script audio commands: music cue requests stop/start at scene boundaries; SFX priority table should reserve channels or steal per NES behavior.',
    ],
    verification: [
      'Compare generated note onset frames/ticks to decodeCueEvents() within one 10 ms tick; compare sustained note durations to duration table * 16.639 ms.',
      'Verify DMC WAV hashes/resampling results match deterministic decode; verify BSMP bank decodes to expected sample count/rate with existing tests/sample-bank-test.mjs.',
      'Live test 60 FPS music + SFX + PCM; manual listening for timbre/volume; watch retrigger fade holes on slow-attack PATCH presets (use attack 0/1 tick).',
    ],
    dependencies: {
      tools: ['tools/make-sample-bank.mjs', 'tools/make-castle-theme.mjs', 'tools/make-bobomb-battlefield-theme.mjs'],
      engine: 'No Bssembler engine changes required; 5 synth channels + 4 PCM voices exist; known limits: 5 monophonic synth channels, no per-note envelope/vibrato/sweep, noise is band-passed white noise, BSMP whole-sample loop only.',
    },
  },
  knownLimitations: [
    'SFX routines are code state machines ($80CA/$84B1/$8025); only music cue streams are fully table-decoded. SFX event schedules need routine-level transcription or trace capture per gameplay event.',
    'Pulse music envelope/vibrato parameter ($071C/$071D) is approximated by shared PATCH presets; no runtime pitch bend in Bssembler.',
    'NES triangle linear counter, noise short-mode LFSR, DMC IRQ/loop points, and pulse sweep are not directly representable.',
    'Timing grid is 10 ms ticks vs 16.639 ms NES frames; tempo drift 0.164% and row quantization must be measured per song.',
    'DMC sample content (voice/crowd/etc.) not auditioned/identified; bank-6 boot DAC music decoded numerically but not named by listening.',
    'No Bssembler assets or engine code were added/changed in Stage 2.',
  ],
});

/* -------------------------------------------------------------------------- */
/* Audio extraction and summaries                                             */
/* -------------------------------------------------------------------------- */

export function extractAudio(rom, outDir = DEFAULT_OUT_DIR) {
  fs.mkdirSync(outDir, { recursive: true });
  const dmc = parseDmcTable(rom);
  const files = [];
  const dmcDir = path.join(outDir, 'dmc');
  fs.mkdirSync(dmcDir, { recursive: true });
  const entries = [];
  for (const meta of dmc.entries) {
    const data = getDmcSampleData(rom, meta);
    const binRel = `dmc/sample-${meta.index}.bin`;
    const wavRel = `dmc/sample-${meta.index}.wav`;
    fs.writeFileSync(path.join(outDir, binRel), data.raw);
    fs.writeFileSync(path.join(outDir, wavRel), data.wav);
    files.push({ path: binRel, bytes: data.raw.length, sha256: sha256Hex(data.raw) });
    files.push({ path: wavRel, bytes: data.wav.length, sha256: sha256Hex(data.wav) });
    entries.push({
      ...meta,
      rawSha256: sha256Hex(data.raw),
      pcmSamples: data.levels.length,
      wavSampleRate: data.wavSampleRate,
      wavSha256: sha256Hex(data.wav),
    });
  }
  const dmcJson = {
    schema: 'punchout-dmc-samples/1',
    tableCpu: dmc.tableCpu,
    tableFileOffset: dmc.tableFileOffset,
    entryCount: DMC_ENTRY_COUNT,
    decode: {
      deltas: '1-bit LSB-first per byte: 1 -> +2, 0 -> -2, clamp 0..127',
      pcm16: 'pcm16 = clamp(-32768, 32767, (level - 64) * 512)',
      wavRate: 'round(rateHz) = 33144 Hz',
    },
    entries,
    files,
  };
  writeJsonFile(path.join(outDir, 'dmc.json'), dmcJson);

  const player = parseBank6Player(rom);
  const sim = simulateBank6Dac(rom, player);
  const dacWav = bank6DacWav(rom, player, sim, 15198);
  fs.writeFileSync(path.join(outDir, 'bank6-dac.bin'), player.rawStream);
  fs.writeFileSync(path.join(outDir, 'bank6-dac.wav'), dacWav.wav);
  files.push({ path: 'bank6-dac.bin', bytes: player.rawStream.length, sha256: sha256Hex(player.rawStream) });
  files.push({ path: 'bank6-dac.wav', bytes: dacWav.wav.length, sha256: sha256Hex(dacWav.wav) });
  const bank6Json = {
    schema: 'punchout-bank6-dac/1',
    entryCpu: player.entryCpu,
    callSite: player.callSite,
    codeRange: player.codeRange,
    streamCpu: player.streamCpu,
    streamLengthBytes: player.streamLengthBytes,
    streamSha256: player.streamSha256,
    thresholds: player.thresholds,
    modeBytes: player.modeBytes,
    eventTable: player.eventTable,
    eventTableTrailingByte: player.eventTableTrailingByte,
    deltaBlocks: player.deltaBlocks,
    simulation: {
      outputCount: sim.outputCount,
      outputSha256: sim.outputSha256,
      pageCount: sim.pageCount,
      bytesProcessed: sim.bytesProcessed,
      eventPages: sim.eventPages,
      pulseTriggers: sim.pulseTriggers,
      modeSequence: sim.modeSequence,
      finalState: sim.finalState,
      matchesReferenceTrace4011Writes: sim.outputCount === 50177,
    },
    wav: {
      path: 'bank6-dac.wav',
      sampleRate: dacWav.sampleRate,
      pcmFormula: 'pcm16 = clamp(-32768, 32767, (level - 64) * 512)',
      sampleRateNote: 'rate estimated from reference trace $4011 cycle spacing (~117.76 CPU cycles -> ~15198.5 Hz; WAV written at rounded 15198 Hz)',
      sha256: sha256Hex(dacWav.wav),
    },
    files,
  };
  writeJsonFile(path.join(outDir, 'bank6-dac.json'), bank6Json);

  // Full decoded cue catalog for downstream Stage 8 importers.
  const mem = createMusicMemory(rom);
  const tables = parseMusicTables(mem);
  const catalog = parseCueCatalog(mem, { tables });
  const decodedCues = {};
  for (const cue of catalog.cues) {
    if (cue.status === 'ok') {
      const decoded = decodeCueEvents(mem, cue.cue, { tables });
      decodedCues[cue.cueHex] = decoded;
    }
  }
  writeJsonFile(path.join(outDir, 'cues.json'), {
    schema: 'punchout-decoded-cues/1',
    catalog,
    decodedCues,
  });

  const manifest = {
    schema: 'punchout-audio-extract-manifest/1',
    generatedBy: 'tools/punchout/audio-format.mjs',
    rom: {
      sha256: rom.sha256,
      prgSha256: rom.prgSha256,
    },
    files,
  };
  writeJsonFile(path.join(outDir, 'extract-manifest.json'), manifest);
  return {
    outDir,
    dmc: dmcJson,
    bank6: bank6Json,
    manifest,
  };
}

export function buildAudioSummary(rom, options = {}) {
  const frames = options.frames ?? 240;
  const mem = createMusicMemory(rom);
  const tables = parseMusicTables(mem);
  const engine = describeEngine();
  const dmc = parseDmcTable(rom);
  const player = parseBank6Player(rom);
  const sim = simulateBank6Dac(rom, player);
  const catalog = parseCueCatalog(mem, { tables });
  const highlights = {};
  for (const cue of [0x02, 0x03, 0x11, 0x0a, 0x1f]) {
    const decoded = decodeCueEvents(mem, cue, { tables });
    highlights['0x' + cue.toString(16).padStart(2, '0').toUpperCase()] = {
      cue,
      loops: decoded.loops,
      totalTicks: decoded.totalTicks,
      secondsAtNmiRate: round(decoded.totalTicks / NES_NMI_HZ, 4),
      segments: decoded.segments.map((seg) => ({
        descriptor: seg.descriptor,
        ticks: seg.ticks,
        eventCounts: seg.eventCounts,
        events: seg.events,
      })),
    };
  }
  const summary = {
    schema: 'punchout-audio-format-summary/1',
    generator: 'tools/punchout/audio-format.mjs',
    createdAt: '2027-01-02',
    status: 'Stage 2 static + dynamic extraction (VERIFIED where marked in MD/game/PUNCHOUT_AUDIO_AUDIT.md)',
    rom: {
      fileName: ROM_IDENTITY.fileName,
      fileSize: rom.bytes.length,
      mapper: rom.header.mapper,
      prgBanks: rom.prgBanks.length,
      sha1: rom.sha1,
      md5: rom.md5,
      sha256: rom.sha256,
      prgSha256: rom.prgSha256,
      chrSha256: rom.chrSha256,
    },
    addresses: AUDIO_ADDRESSES,
    engine,
    tables: {
      addresses: tables.addresses,
      periodTable: tables.periodTable,
      durationTable: tables.durationTable,
      controlTable: tables.controlTable,
      noiseEnvelopeTable: tables.noiseEnvelopeTable,
      noiseInstruments: tables.noiseInstruments,
      tableSha256: tables.tableSha256,
    },
    dmc: {
      tableCpu: dmc.tableCpu,
      tableFileOffset: dmc.tableFileOffset,
      entryCount: dmc.entryCount,
      entries: dmc.entries,
    },
    bank6Dac: {
      entryCpu: player.entryCpu,
      codeRange: player.codeRange,
      streamCpu: player.streamCpu,
      streamLengthBytes: player.streamLengthBytes,
      streamSha256: player.streamSha256,
      thresholds: player.thresholds,
      modeBytes: player.modeBytes,
      eventTable: player.eventTable,
      eventTableTrailingByte: player.eventTableTrailingByte,
      deltaBlocks: player.deltaBlocks,
      simulation: {
        outputCount: sim.outputCount,
        outputSha256: sim.outputSha256,
        pageCount: sim.pageCount,
        bytesProcessed: sim.bytesProcessed,
        eventPages: sim.eventPages,
        pulseTriggers: sim.pulseTriggers,
        modeSequence: sim.modeSequence,
        finalState: sim.finalState,
      },
    },
    cues: catalog,
    cueHighlights: highlights,
    conversionPlan: BSSEMBLER_CONVERSION_PLAN,
  };
  if (options.includeTrace !== false) {
    const trace = runBootTitleTrace({ rom, frames });
    summary.trace = classifyApuTrace(trace);
    delete summary.trace.fadeRam;
    delete summary.trace.audioRequests;
    summary.trace.audioRequests = trace.audioRequests;
    summary.trace.fadeRam = trace.fadeRam;
  }
  return summary;
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

const HELP = `Punch-Out!! NES Rev 1 audio format extractor / decoder / trace analyzer

Usage:
  node tools/punchout/audio-format.mjs [modes] [options]

Modes (combine freely; default if none: --summary):
  --extract          Write DMC table + raw/WAV sample payloads and the bank-6
                     $9000 DAC stream/WAV to OUT; writes dmc.json, bank6-dac.json,
                     cues.json, extract-manifest.json
  --tables           Write OUT/audio-tables.json (music cue catalog + tables)
                     and print a concise summary
  --trace            Run the deterministic reference NES boot/title trace and
                     write OUT/apu-trace-summary.json
  --summary          Write OUT/audio-format-summary.json (tables + DMC metadata
                     + bank-6 simulation + cue summary + trace summary + plan)
  --help, -h         Show this help and exit

Options:
  --out DIR          Output directory (default: punchout-assets/audio)
  --frames N         Number of frames for --trace/--summary (default: 240)
  --rom PATH         iNES ROM path (default: Punch-Out!! Rev 1 source ROM)
  --no-trace         With --summary, skip running the reference NES trace

Outputs go only under OUT (default punchout-assets/audio, git-ignored). All JSON
uses LF line endings and deterministic key ordering. ROM sample bytes are never
written into tracked files.

Library: import { parseDmcTable, decodeCueEvents, classifyApuTrace,
runBootTitleTrace, extractAudio, buildAudioSummary, BSSEMBLER_CONVERSION_PLAN }
from tools/punchout/audio-format.mjs.`;

export function parseCliArgs(argv) {
  const opts = {
    extract: false,
    tables: false,
    trace: false,
    summary: false,
    out: DEFAULT_OUT_DIR,
    outExplicit: false,
    frames: 240,
    rom: DEFAULT_ROM_PATH,
    noTrace: false,
    help: false,
  };
  const args = [];
  for (const raw of argv) {
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      args.push(raw.slice(0, idx), raw.slice(idx + 1));
    } else {
      args.push(raw);
    }
  }
  const parsePositiveInt = (text, name) => {
    if (!/^\d+$/.test(String(text))) throw new Error(`${name} must be a non-negative integer, got "${text}"`);
    return Number(text);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const needValue = () => {
      if (i + 1 >= args.length) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--extract':
        opts.extract = true;
        break;
      case '--tables':
        opts.tables = true;
        break;
      case '--trace':
        opts.trace = true;
        break;
      case '--summary':
        opts.summary = true;
        break;
      case '--no-trace':
        opts.noTrace = true;
        break;
      case '--out':
        opts.out = needValue();
        opts.outExplicit = true;
        break;
      case '--frames':
        opts.frames = parsePositiveInt(needValue(), '--frames');
        if (opts.frames < 1) throw new Error('--frames must be >= 1');
        break;
      case '--rom':
        opts.rom = needValue();
        break;
      default:
        throw new Error(`unknown option "${arg}"`);
    }
  }
  if (!opts.extract && !opts.tables && !opts.trace && !opts.summary && !opts.help) {
    opts.summary = true;
  }
  if (opts.out !== DEFAULT_OUT_DIR && !path.isAbsolute(opts.out)) {
    opts.out = path.resolve(process.cwd(), opts.out);
  }
  return opts;
}

function runCli(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    console.error(`audio-format: ${error.message}`);
    console.error('Run with --help for usage.');
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const rom = loadRom(opts.rom);
  const outDir = opts.out;
  fs.mkdirSync(outDir, { recursive: true });
  const t0 = Date.now();
  if (opts.extract) {
    const result = extractAudio(rom, outDir);
    console.log(`Extracted ${result.dmc.entryCount} DMC table entries and bank-6 DAC stream to ${outDir}`);
    console.log(`  DMC entries: ${result.dmc.entries.map((e) => `#${e.index}=${e.lengthBytes}B@${e.startCpu}/${e.rateHz}Hz`).join(' ')}`);
    console.log(`  bank-6 DAC: ${result.bank6.simulation.outputCount} samples (${result.bank6.streamLengthBytes}B stream, page termination ${result.bank6.simulation.pageCount})`);
    console.log(`  manifest: ${path.join(outDir, 'extract-manifest.json')}`);
  }
  if (opts.tables) {
    const mem = createMusicMemory(rom);
    const tables = parseMusicTables(mem);
    const catalog = parseCueCatalog(mem, { tables });
    const tablesPath = path.join(outDir, 'audio-tables.json');
    writeJsonFile(tablesPath, {
      schema: 'punchout-audio-tables/1',
      addresses: AUDIO_ADDRESSES,
      tables: {
        addresses: tables.addresses,
        periodTable: tables.periodTable,
        durationTable: tables.durationTable,
        controlTable: tables.controlTable,
        noiseEnvelopeTable: tables.noiseEnvelopeTable,
        noiseInstruments: tables.noiseInstruments,
        tableSha256: tables.tableSha256,
      },
      cueCatalog: catalog,
    });
    const active = catalog.cues.filter((c) => c.status === 'ok');
    console.log(`Audio tables written to ${tablesPath}`);
    console.log(`  period entries: 64 (2 zero + 62 pitches C2..C#7), duration table: ${tables.durationTable.length}B, control: ${tables.controlTable.length}B, noise envelopes/instruments: ${tables.noiseInstruments.length}`);
    console.log(`  music cues: ${catalog.cueCount} IDs, active ${active.length}, looping ${active.filter((c) => c.loops).length} (IDs >= 0x1A), empty ${catalog.cues.filter((c) => c.status === 'empty-playlist').length}`);
    for (const c of active) {
      if ([0x02, 0x03, 0x0a, 0x11, 0x1a, 0x1d, 0x1e, 0x1f].includes(c.cue)) {
        console.log(`  cue ${c.cueHex}: ticks=${c.totalTicks} segments=${c.segmentTicks.join('+')} descriptors=${c.descriptorAddresses.join(',')}${c.loops ? ' loop' : ''}`);
      }
    }
  }
  if (opts.trace) {
    const trace = runBootTitleTrace({ rom, frames: opts.frames });
    const summary = classifyApuTrace(trace);
    const tracePath = path.join(outDir, 'apu-trace-summary.json');
    writeJsonFile(tracePath, summary);
    console.log(`APU trace summary written to ${tracePath}`);
    console.log(`  frames=${summary.frames} events=${summary.eventCount} dropped=${summary.dropped} sha256=${summary.traceSha256}`);
    console.log(`  boot DAC $4011 writes=${summary.bootDac.writeCount} frames=${summary.bootDac.firstEventFrame}..${summary.bootDac.lastEventFrame}`);
    console.log(`  title cue 2 request ppuFrame=${summary.titleMusic.requestF2?.ppuFrame} firstNoteFrame=${summary.titleMusic.firstMusicNoteWriteFrame}`);
  }
  if (opts.summary) {
    const summary = buildAudioSummary(rom, { frames: opts.frames, includeTrace: !opts.noTrace });
    const summaryPath = path.join(outDir, 'audio-format-summary.json');
    writeJsonFile(summaryPath, summary);
    console.log(`Audio format summary written to ${summaryPath}`);
    console.log(`  DMC entries=${summary.dmc.entryCount} bank6DacSamples=${summary.bank6Dac.simulation.outputCount} musicCues=${summary.cues.cueCount}`);
    if (summary.trace) {
      console.log(`  trace frames=${summary.trace.frames} events=${summary.trace.eventCount} bootDacWrites=${summary.trace.bootDac.writeCount} titleRequestFrame=${summary.trace.titleMusic.requestF2?.ppuFrame} firstNoteFrame=${summary.trace.titleMusic.firstMusicNoteWriteFrame}`);
      console.log(`  trace sha256=${summary.trace.traceSha256}`);
    }
  }
  if (process.env.PUNCHOUT_AUDIO_VERBOSE) {
    console.log(`elapsed ${Date.now() - t0} ms`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`audio-format: ${error.message}`);
    process.exitCode = 1;
  }
}

export { HELP, runCli };
