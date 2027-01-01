/*
 * apu-trace.mjs - reference NES APU register-write trace recorder.
 *
 * Dependency-free ES module (Node built-ins only). Records writes to the NES
 * APU register window ($4000-$4013, $4015, $4017; $4014 OAM DMA is ignored)
 * with per-event decoded fields and deterministic JSON/JSONL serialization.
 *
 * Event shape (stable key order):
 *   {
 *     sequence, kind, cpuCycle, frame,
 *     address, addressHex, register, channel, value, decoded
 *   }
 * - sequence: monotonically increasing APU write/read index (0-based; advances
 *   even when an event is dropped by maxEvents, so dropped events leave a gap
 *   only at the tail because the cap keeps the earliest events).
 * - kind: 'write' or 'read' (readStatus() records a $4015 read).
 * - value: normalized raw byte 0..255.
 * - decoded: fields for that single register write (see decoders below);
 *   writes to the unused $4009/$400D slots decode to { unused: true }.
 *
 * Decoder helpers accept full CPU addresses, e.g.
 *   decodePulse1(0x4000, 0xC3) -> { duty: 3, ... }
 * and return null when the address is not a register of that decoder.
 */

export const NTSC_CPU_HZ = 1789773;
export const PAL_CPU_HZ = 1662607;
// NTSC 4-step APU frame counter cycle: 4 * 7457.5 = 29830 CPU cycles (~60 Hz).
export const NTSC_FRAME_COUNTER_HZ = NTSC_CPU_HZ / 29830;

export const PULSE_CHANNEL_COUNT = 2;
export const PULSE_TIMER_MAX = 0x7ff; // 11-bit period
export const TRIANGLE_TIMER_MAX = 0x7ff; // 11-bit period
export const PULSE_DUTY_PERCENT = Object.freeze([12.5, 25, 50, 75]);

// Standard NTSC 4-bit noise period table (CPU cycles per period).
export const NOISE_NTSC_PERIODS = Object.freeze([
  4, 8, 16, 32, 64, 96, 128, 160,
  202, 254, 380, 508, 762, 1016, 2034, 4068,
]);

// Standard NTSC DMC rate table: CPU cycles per output bit, and Hz = CPU / cycles.
export const DMC_NTSC_CYCLES = Object.freeze([
  428, 380, 340, 320, 286, 254, 226, 214,
  190, 160, 142, 128, 106, 84, 72, 54,
]);

function roundHz(value) {
  return Math.round(value * 1000) / 1000;
}

export const DMC_NTSC_RATES = Object.freeze(
  DMC_NTSC_CYCLES.map((cycles) => roundHz(NTSC_CPU_HZ / cycles))
);

// Standard NTSC APU length counter load table (index = $4003/$4007/$400B/$400F bits 7-3).
export const LENGTH_COUNTER_TABLE = Object.freeze([
  10, 254, 20, 2, 40, 4, 80, 6,
  160, 8, 60, 10, 14, 12, 26, 14,
  12, 16, 24, 18, 48, 20, 96, 22,
  192, 24, 72, 26, 16, 28, 32, 30,
]);

const REGISTER_NAMES = {
  0x4000: 'PULSE1_CTRL',
  0x4001: 'PULSE1_SWEEP',
  0x4002: 'PULSE1_TIMER_LO',
  0x4003: 'PULSE1_LENGTH_TIMER_HI',
  0x4004: 'PULSE2_CTRL',
  0x4005: 'PULSE2_SWEEP',
  0x4006: 'PULSE2_TIMER_LO',
  0x4007: 'PULSE2_LENGTH_TIMER_HI',
  0x4008: 'TRIANGLE_LINEAR_CTRL',
  0x4009: 'TRIANGLE_UNUSED',
  0x400A: 'TRIANGLE_TIMER_LO',
  0x400B: 'TRIANGLE_LENGTH_TIMER_HI',
  0x400C: 'NOISE_CTRL',
  0x400D: 'NOISE_UNUSED',
  0x400E: 'NOISE_PERIOD',
  0x400F: 'NOISE_LENGTH',
  0x4010: 'DMC_CTRL',
  0x4011: 'DMC_DIRECT_LOAD',
  0x4012: 'DMC_SAMPLE_ADDR',
  0x4013: 'DMC_SAMPLE_LENGTH',
  0x4015: 'STATUS',
  0x4017: 'FRAME_COUNTER',
};

const CHANNEL_BY_ADDRESS = {
  0x4000: 'pulse1', 0x4001: 'pulse1', 0x4002: 'pulse1', 0x4003: 'pulse1',
  0x4004: 'pulse2', 0x4005: 'pulse2', 0x4006: 'pulse2', 0x4007: 'pulse2',
  0x4008: 'triangle', 0x4009: 'triangle', 0x400A: 'triangle', 0x400B: 'triangle',
  0x400C: 'noise', 0x400D: 'noise', 0x400E: 'noise', 0x400F: 'noise',
  0x4010: 'dmc', 0x4011: 'dmc', 0x4012: 'dmc', 0x4013: 'dmc',
  0x4015: 'status',
  0x4017: 'frame',
};

function byteValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError('APU register value must be a finite number');
  return Math.trunc(n) & 0xff;
}

function isRegisterAddress(addr) {
  return Number.isInteger(addr) && Object.prototype.hasOwnProperty.call(REGISTER_NAMES, addr);
}

export function registerName(addr) {
  if (!Number.isInteger(addr)) return null;
  return Object.prototype.hasOwnProperty.call(REGISTER_NAMES, addr) ? REGISTER_NAMES[addr] : null;
}

export function channelForAddress(addr) {
  if (!Number.isInteger(addr)) return null;
  return Object.prototype.hasOwnProperty.call(CHANNEL_BY_ADDRESS, addr)
    ? CHANNEL_BY_ADDRESS[addr]
    : null;
}

export function addressHex(addr) {
  return '0x' + (addr & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}

/* -------------------------------------------------------------------------- */
/* Frequency / rate helpers                                                   */
/* -------------------------------------------------------------------------- */

export function pulseFrequencyHz(timerPeriod) {
  const t = Math.max(0, Math.min(PULSE_TIMER_MAX, Math.trunc(Number(timerPeriod) || 0)));
  return NTSC_CPU_HZ / (16 * (t + 1));
}

export function triangleFrequencyHz(timerPeriod) {
  const t = Math.max(0, Math.min(TRIANGLE_TIMER_MAX, Math.trunc(Number(timerPeriod) || 0)));
  return NTSC_CPU_HZ / (32 * (t + 1));
}

export function noiseFrequencyHz(periodIndex) {
  const idx = byteValue(periodIndex) & 0x0f;
  return NTSC_CPU_HZ / NOISE_NTSC_PERIODS[idx];
}

export function dmcRateHz(rateIndex) {
  const idx = byteValue(rateIndex) & 0x0f;
  return DMC_NTSC_RATES[idx];
}

/* -------------------------------------------------------------------------- */
/* Register decoders                                                          */
/* -------------------------------------------------------------------------- */

function decodePulseAt(addr, base, value) {
  if (!Number.isInteger(addr) || addr < base || addr > base + 3) return null;
  const v = byteValue(value);
  switch (addr - base) {
    case 0: {
      const duty = (v >> 6) & 0x03;
      return {
        duty,
        dutyPercent: PULSE_DUTY_PERCENT[duty],
        lengthCounterHalt: !!(v & 0x20),
        loopEnvelope: !!(v & 0x20),
        constantVolume: !!(v & 0x10),
        volume: v & 0x0f,
        envelopePeriod: v & 0x0f,
      };
    }
    case 1:
      return {
        sweepEnabled: !!(v & 0x80),
        sweepPeriod: (v >> 4) & 0x07,
        sweepNegate: !!(v & 0x08),
        sweepShift: v & 0x07,
      };
    case 2:
      return { timerLow: v };
    default:
      return {
        timerHighBits: v & 0x07,
        timerHigh: (v & 0x07) << 8,
        lengthCounterLoad: (v >> 3) & 0x1f,
      };
  }
}

export function decodePulse1(addr, value) {
  return decodePulseAt(addr, 0x4000, value);
}

export function decodePulse2(addr, value) {
  return decodePulseAt(addr, 0x4004, value);
}

export function decodeTriangle(addr, value) {
  if (!Number.isInteger(addr) || addr < 0x4008 || addr > 0x400b) return null;
  const v = byteValue(value);
  switch (addr - 0x4008) {
    case 0:
      return {
        controlFlag: !!(v & 0x80),
        lengthCounterHalt: !!(v & 0x80),
        linearCounterControl: !!(v & 0x80),
        linearCounterReload: v & 0x7f,
      };
    case 1:
      return { unused: true };
    case 2:
      return { timerLow: v };
    default:
      return {
        timerHighBits: v & 0x07,
        timerHigh: (v & 0x07) << 8,
        lengthCounterLoad: (v >> 3) & 0x1f,
      };
  }
}

export function decodeNoise(addr, value) {
  if (!Number.isInteger(addr) || addr < 0x400c || addr > 0x400f) return null;
  const v = byteValue(value);
  switch (addr - 0x400c) {
    case 0:
      return {
        lengthCounterHalt: !!(v & 0x20),
        loopEnvelope: !!(v & 0x20),
        constantVolume: !!(v & 0x10),
        volume: v & 0x0f,
        envelopePeriod: v & 0x0f,
      };
    case 1:
      return { unused: true };
    case 2: {
      const mode = (v >> 7) & 0x01;
      const periodIndex = v & 0x0f;
      const periodCycles = NOISE_NTSC_PERIODS[periodIndex];
      return {
        mode,
        shortMode: mode === 1,
        periodIndex,
        periodCycles,
        frequencyHz: roundHz(NTSC_CPU_HZ / periodCycles),
      };
    }
    default:
      return { lengthCounterLoad: (v >> 3) & 0x1f };
  }
}

export function decodeDmc(addr, value) {
  if (!Number.isInteger(addr) || addr < 0x4010 || addr > 0x4013) return null;
  const v = byteValue(value);
  switch (addr - 0x4010) {
    case 0: {
      const rateIndex = v & 0x0f;
      return {
        irqEnabled: !!(v & 0x80),
        loop: !!(v & 0x40),
        rateIndex,
        rateCycles: DMC_NTSC_CYCLES[rateIndex],
        rateHz: DMC_NTSC_RATES[rateIndex],
      };
    }
    case 1:
      return { directLoad: v & 0x7f };
    case 2:
      return {
        sampleAddressOffset: v,
        sampleAddress: 0xc000 + (v << 6),
      };
    default:
      return {
        sampleLengthOffset: v,
        sampleLength: (v << 4) + 1,
      };
  }
}

export function decodeStatus(value, isRead = false) {
  const v = byteValue(value);
  return {
    pulse1Enable: !!(v & 0x01),
    pulse2Enable: !!(v & 0x02),
    triangleEnable: !!(v & 0x04),
    noiseEnable: !!(v & 0x08),
    dmcEnable: !!(v & 0x10),
    dmcStatus: !!(v & 0x10),
    openBus: !!(v & 0x20),
    frameIRQ: !!(v & 0x40),
    dmcIRQ: !!(v & 0x80),
    read: !!isRead,
  };
}

export function decodeFrameCounter(value) {
  const v = byteValue(value);
  const mode = (v >> 7) & 0x01;
  return {
    mode,
    modeName: mode === 1 ? '5-step' : '4-step',
    irqInhibit: !!(v & 0x40),
  };
}

/**
 * Decode any recorded APU register address/value pair.
 * Returns { channel, register, decoded } or null for non-APU addresses
 * (including $4014 OAM DMA).
 */
export function decodeRegister(addr, value, isRead = false) {
  if (!isRegisterAddress(addr)) return null;
  let decoded;
  if (addr >= 0x4000 && addr <= 0x4003) decoded = decodePulse1(addr, value);
  else if (addr >= 0x4004 && addr <= 0x4007) decoded = decodePulse2(addr, value);
  else if (addr >= 0x4008 && addr <= 0x400b) decoded = decodeTriangle(addr, value);
  else if (addr >= 0x400c && addr <= 0x400f) decoded = decodeNoise(addr, value);
  else if (addr >= 0x4010 && addr <= 0x4013) decoded = decodeDmc(addr, value);
  else if (addr === 0x4015) decoded = decodeStatus(value, !!isRead);
  else if (addr === 0x4017) decoded = decodeFrameCounter(value);
  else return null;
  return {
    channel: CHANNEL_BY_ADDRESS[addr],
    register: REGISTER_NAMES[addr],
    decoded,
  };
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

/* -------------------------------------------------------------------------- */
/* APUTrace recorder                                                          */
/* -------------------------------------------------------------------------- */

export class APUTrace {
  /**
   * @param {{maxEvents?: number, frame?: number}} [options]
   *   maxEvents 0 = unbounded append; >0 keeps the earliest maxEvents events
   *   and counts later ones in dropped. frame is the default frame number.
   */
  constructor({ maxEvents = 0, frame = 0 } = {}) {
    if (!Number.isInteger(maxEvents) || maxEvents < 0) {
      throw new RangeError('maxEvents must be an integer >= 0');
    }
    if (!Number.isInteger(frame)) {
      throw new RangeError('frame must be an integer');
    }
    this.maxEvents = maxEvents;
    this.frame = frame;
    this.events = [];
    this.nextSequence = 0;
    this.dropped = 0;
    this.lastCpuCycle = 0;
  }

  get droppedCount() {
    return this.dropped;
  }

  setFrame(frame) {
    if (!Number.isInteger(frame)) throw new RangeError('frame must be an integer');
    this.frame = frame;
    return this;
  }

  _record(addr, value, cpuCycle, frame, kind, isRead) {
    if (!Number.isInteger(addr)) throw new TypeError('APU address must be an integer');
    if (!Number.isFinite(Number(value))) throw new TypeError('APU value must be a finite number');
    if (cpuCycle === undefined || cpuCycle === null) cpuCycle = 0;
    if (!Number.isInteger(cpuCycle) || cpuCycle < 0) {
      throw new RangeError('cpuCycle must be a non-negative integer');
    }
    if (frame === undefined || frame === null) frame = this.frame;
    if (!Number.isInteger(frame) || frame < 0) {
      throw new RangeError('frame must be a non-negative integer');
    }
    const info = decodeRegister(addr, value, isRead);
    if (info === null) return null;
    const v = byteValue(value);
    this.lastCpuCycle = cpuCycle;
    const sequence = this.nextSequence++;
    const event = {
      sequence,
      kind,
      cpuCycle,
      frame,
      address: addr,
      addressHex: addressHex(addr),
      register: info.register,
      channel: info.channel,
      value: v,
      decoded: info.decoded,
    };
    if (this.maxEvents > 0 && this.events.length >= this.maxEvents) {
      this.dropped++;
      return event;
    }
    this.events.push(event);
    return event;
  }

  /**
   * Record an APU register write. Handles $4000-$4013, $4015 and $4017.
   * $4014 (OAM DMA) and any other address are ignored (returns null).
   * Returns the constructed event (even if it was dropped by maxEvents), or
   * null when the address is not a recorded APU register.
   */
  write(addr, value, cpuCycle = 0, frame = this.frame) {
    return this._record(addr, value, cpuCycle, frame, 'write', false);
  }

  /**
   * Record a $4015 status read. Accepts (value, cpuCycle, frame) or an object
   * { value, cpuCycle, frame }. cpuCycle defaults to the last recorded cycle.
   */
  readStatus(value = 0, cpuCycle = this.lastCpuCycle, frame = this.frame) {
    if (value !== null && typeof value === 'object') {
      const opts = value;
      value = opts.value === undefined ? 0 : opts.value;
      cpuCycle = opts.cpuCycle === undefined ? this.lastCpuCycle : opts.cpuCycle;
      frame = opts.frame === undefined ? this.frame : opts.frame;
    }
    return this._record(0x4015, value, cpuCycle, frame, 'read', true);
  }

  getEvents() {
    return this.events.slice();
  }

  clear() {
    this.events = [];
    this.nextSequence = 0;
    this.dropped = 0;
    this.lastCpuCycle = 0;
    this.frame = 0;
    return this;
  }

  getState() {
    return {
      format: 'punchout-apu-trace-state',
      version: 1,
      maxEvents: this.maxEvents,
      frame: this.frame,
      nextSequence: this.nextSequence,
      dropped: this.dropped,
      lastCpuCycle: this.lastCpuCycle,
      events: deepClone(this.events),
    };
  }

  setState(state) {
    if (state === null || typeof state !== 'object') {
      throw new TypeError('APUTrace state must be an object');
    }
    if (state.version !== undefined && state.version !== 1) {
      throw new RangeError('Unsupported APUTrace state version: ' + state.version);
    }
    if (!Number.isInteger(state.maxEvents) || state.maxEvents < 0) {
      throw new RangeError('state.maxEvents must be an integer >= 0');
    }
    if (!Number.isInteger(state.frame)) throw new RangeError('state.frame must be an integer');
    if (!Number.isInteger(state.nextSequence) || state.nextSequence < 0) {
      throw new RangeError('state.nextSequence must be a non-negative integer');
    }
    if (!Number.isInteger(state.dropped) || state.dropped < 0) {
      throw new RangeError('state.dropped must be a non-negative integer');
    }
    if (!Array.isArray(state.events)) throw new TypeError('state.events must be an array');
    this.maxEvents = state.maxEvents;
    this.frame = state.frame;
    this.nextSequence = state.nextSequence;
    this.dropped = state.dropped;
    this.lastCpuCycle = Number.isInteger(state.lastCpuCycle) && state.lastCpuCycle >= 0
      ? state.lastCpuCycle
      : 0;
    this.events = deepClone(state.events);
    return this;
  }

  toJSONObject() {
    return {
      format: 'punchout-apu-trace',
      version: 1,
      frame: this.frame,
      nextSequence: this.nextSequence,
      dropped: this.dropped,
      maxEvents: this.maxEvents,
      eventCount: this.events.length,
      events: deepClone(this.events),
    };
  }

  /** Deterministic pretty JSON string with LF line endings and trailing LF. */
  toJSON() {
    return JSON.stringify(this.toJSONObject(), null, 2) + '\n';
  }

  /** Deterministic JSON Lines: one compact JSON object per event, LF, trailing LF. */
  toJSONL() {
    if (this.events.length === 0) return '';
    return this.events.map((event) => JSON.stringify(event)).join('\n') + '\n';
  }
}

export default APUTrace;
