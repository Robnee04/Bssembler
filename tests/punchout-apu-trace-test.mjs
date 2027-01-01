#!/usr/bin/env node
/* Headless checks for tools/punchout/refnes/apu-trace.mjs.
 * Run with: node tests/punchout-apu-trace-test.mjs
 */
import assert from 'node:assert/strict';
import {
  APUTrace,
  NTSC_CPU_HZ,
  PAL_CPU_HZ,
  NTSC_FRAME_COUNTER_HZ,
  PULSE_DUTY_PERCENT,
  NOISE_NTSC_PERIODS,
  DMC_NTSC_CYCLES,
  DMC_NTSC_RATES,
  LENGTH_COUNTER_TABLE,
  pulseFrequencyHz,
  triangleFrequencyHz,
  noiseFrequencyHz,
  dmcRateHz,
  registerName,
  channelForAddress,
  decodePulse1,
  decodePulse2,
  decodeTriangle,
  decodeNoise,
  decodeDmc,
  decodeStatus,
  decodeFrameCounter,
  decodeRegister,
} from '../tools/punchout/refnes/apu-trace.mjs';

let checks = 0;
const failures = [];

function ok(condition, message) {
  checks++;
  if (!condition) failures.push(message);
}

function eq(actual, expected, message) {
  checks++;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (error) {
    failures.push(`${message}: ${String(error.message).split('\n')[0]}`);
  }
}

function near(actual, expected, tolerance, message) {
  checks++;
  if (!(Math.abs(actual - expected) <= tolerance)) {
    failures.push(`${message} (expected ${expected} +/- ${tolerance}, got ${actual})`);
  }
}

function throws(fn, ctor, message) {
  checks++;
  try {
    fn();
    failures.push(`${message} (did not throw)`);
  } catch (error) {
    if (!(error instanceof ctor)) {
      failures.push(`${message} (threw ${error && error.constructor && error.constructor.name}, expected ${ctor.name})`);
    }
  }
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/* -------------------------------------------------------------------------- */
/* Constants, frequency helpers, DMC/noise rate mapping                       */
/* -------------------------------------------------------------------------- */

eq(NTSC_CPU_HZ, 1789773, 'NTSC CPU frequency');
eq(PAL_CPU_HZ, 1662607, 'PAL CPU frequency');
near(NTSC_FRAME_COUNTER_HZ, 1789773 / 29830, 1e-9, 'NTSC frame counter frequency');
near(NTSC_FRAME_COUNTER_HZ, 59.999, 0.01, 'NTSC frame counter ~60 Hz');
eq(PULSE_DUTY_PERCENT, [12.5, 25, 50, 75], 'pulse duty table');

eq(NOISE_NTSC_PERIODS.length, 16, 'noise period table length');
eq(NOISE_NTSC_PERIODS[0], 4, 'noise period index 0');
eq(NOISE_NTSC_PERIODS[8], 202, 'noise period index 8');
eq(NOISE_NTSC_PERIODS[15], 4068, 'noise period index 15');
for (let i = 1; i < NOISE_NTSC_PERIODS.length; i++) {
  ok(NOISE_NTSC_PERIODS[i] > NOISE_NTSC_PERIODS[i - 1], `noise period ${i} increases`);
}

eq(DMC_NTSC_CYCLES.length, 16, 'DMC cycle table length');
eq(DMC_NTSC_CYCLES[0], 428, 'DMC cycle index 0');
eq(DMC_NTSC_CYCLES[5], 254, 'DMC cycle index 5');
eq(DMC_NTSC_CYCLES[13], 84, 'DMC cycle index 13');
eq(DMC_NTSC_CYCLES[15], 54, 'DMC cycle index 15');
eq(DMC_NTSC_RATES.length, 16, 'DMC rate table length');
for (let i = 0; i < 16; i++) {
  near(DMC_NTSC_RATES[i], round3(NTSC_CPU_HZ / DMC_NTSC_CYCLES[i]), 0.00051, `DMC rate ${i} = CPU/cycles`);
  ok(DMC_NTSC_RATES[i] > DMC_NTSC_RATES[i - 1] || i === 0, `DMC rate ${i} increases`);
}
near(DMC_NTSC_RATES[0], 4181.713, 0.001, 'DMC rate 0 Hz');
near(DMC_NTSC_RATES[15], 33143.944, 0.001, 'DMC rate 15 Hz');
eq(dmcRateHz(0), DMC_NTSC_RATES[0], 'dmcRateHz index 0');
eq(dmcRateHz(15), DMC_NTSC_RATES[15], 'dmcRateHz index 15');
eq(dmcRateHz(16), DMC_NTSC_RATES[0], 'dmcRateHz masks to 4 bits');

eq(LENGTH_COUNTER_TABLE.length, 32, 'length counter table length');
eq(LENGTH_COUNTER_TABLE[0], 10, 'length table 0');
eq(LENGTH_COUNTER_TABLE[1], 254, 'length table 1');
eq(LENGTH_COUNTER_TABLE[31], 30, 'length table 31');

near(pulseFrequencyHz(0), NTSC_CPU_HZ / 16, 1e-9, 'pulse timer 0 frequency');
near(pulseFrequencyHz(253), 440.396, 0.01, 'pulse timer 253 is ~A4');
near(pulseFrequencyHz(2047), NTSC_CPU_HZ / (16 * 2048), 1e-9, 'pulse timer 2047 frequency');
near(triangleFrequencyHz(0), NTSC_CPU_HZ / 32, 1e-9, 'triangle timer 0 frequency');
near(triangleFrequencyHz(253), 220.198, 0.01, 'triangle timer 253 is ~A3');
near(triangleFrequencyHz(126), 440.396, 0.01, 'triangle timer 126 is ~A4');
near(noiseFrequencyHz(0), NTSC_CPU_HZ / 4, 1e-9, 'noise frequency index 0');
near(noiseFrequencyHz(15), NTSC_CPU_HZ / 4068, 1e-9, 'noise frequency index 15');
near(noiseFrequencyHz(17), NTSC_CPU_HZ / 8, 1e-9, 'noise frequency index masks to 4 bits');

/* -------------------------------------------------------------------------- */
/* Pulse decoders                                                             */
/* -------------------------------------------------------------------------- */

eq(decodePulse1(0x4000, 0x00), {
  duty: 0,
  dutyPercent: 12.5,
  lengthCounterHalt: false,
  loopEnvelope: false,
  constantVolume: false,
  volume: 0,
  envelopePeriod: 0,
}, 'pulse1 ctrl zero');
eq(decodePulse1(0x4000, 0xff), {
  duty: 3,
  dutyPercent: 75,
  lengthCounterHalt: true,
  loopEnvelope: true,
  constantVolume: true,
  volume: 15,
  envelopePeriod: 15,
}, 'pulse1 ctrl all ones');
eq(decodePulse1(0x4000, 0x80), {
  duty: 2,
  dutyPercent: 50,
  lengthCounterHalt: false,
  loopEnvelope: false,
  constantVolume: false,
  volume: 0,
  envelopePeriod: 0,
}, 'pulse1 ctrl 50% duty');
eq(decodePulse1(0x4000, 0x5e), {
  duty: 1,
  dutyPercent: 25,
  lengthCounterHalt: false,
  loopEnvelope: false,
  constantVolume: true,
  volume: 14,
  envelopePeriod: 14,
}, 'pulse1 ctrl 25% duty constant volume');
eq(decodePulse1(0x4001, 0x9f), {
  sweepEnabled: true,
  sweepPeriod: 1,
  sweepNegate: true,
  sweepShift: 7,
}, 'pulse1 sweep 0x9F');
eq(decodePulse1(0x4001, 0x2b), {
  sweepEnabled: false,
  sweepPeriod: 2,
  sweepNegate: true,
  sweepShift: 3,
}, 'pulse1 sweep 0x2B');
eq(decodePulse1(0x4002, 0xab), { timerLow: 0xab }, 'pulse1 timer low');
eq(decodePulse1(0x4003, 0xab), {
  timerHighBits: 3,
  timerHigh: 0x300,
  lengthCounterLoad: 21,
}, 'pulse1 length/timer high');
eq(decodePulse1(0x4003, 0xff), {
  timerHighBits: 7,
  timerHigh: 0x700,
  lengthCounterLoad: 31,
}, 'pulse1 length/timer high max');
eq(decodePulse1(0x4004, 0xff), null, 'decodePulse1 rejects pulse2 address');
eq(decodePulse1(0x3fff, 0xff), null, 'decodePulse1 rejects low address');
eq(decodePulse1(0x4000, 0x1bf), decodePulse1(0x4000, 0xbf), 'decodePulse1 masks value byte');

eq(decodePulse2(0x4004, 0xbf), {
  duty: 2,
  dutyPercent: 50,
  lengthCounterHalt: true,
  loopEnvelope: true,
  constantVolume: true,
  volume: 15,
  envelopePeriod: 15,
}, 'pulse2 ctrl');
eq(decodePulse2(0x4005, 0x80), {
  sweepEnabled: true,
  sweepPeriod: 0,
  sweepNegate: false,
  sweepShift: 0,
}, 'pulse2 sweep');
eq(decodePulse2(0x4006, 0x12), { timerLow: 0x12 }, 'pulse2 timer low');
eq(decodePulse2(0x4006, 0x112), { timerLow: 0x12 }, 'pulse2 timer low masks byte');
eq(decodePulse2(0x4007, 0x20), {
  timerHighBits: 0,
  timerHigh: 0,
  lengthCounterLoad: 4,
}, 'pulse2 length/timer high');
eq(decodePulse2(0x4000, 0xbf), null, 'decodePulse2 rejects pulse1 address');

/* -------------------------------------------------------------------------- */
/* Triangle decoder                                                           */
/* -------------------------------------------------------------------------- */

eq(decodeTriangle(0x4008, 0xff), {
  controlFlag: true,
  lengthCounterHalt: true,
  linearCounterControl: true,
  linearCounterReload: 0x7f,
}, 'triangle linear counter control');
eq(decodeTriangle(0x4008, 0x05), {
  controlFlag: false,
  lengthCounterHalt: false,
  linearCounterControl: false,
  linearCounterReload: 5,
}, 'triangle linear counter reload');
eq(decodeTriangle(0x4009, 0x99), { unused: true }, 'triangle unused register');
eq(decodeTriangle(0x400a, 0x34), { timerLow: 0x34 }, 'triangle timer low');
eq(decodeTriangle(0x400b, 0x7d), {
  timerHighBits: 5,
  timerHigh: 0x500,
  lengthCounterLoad: 15,
}, 'triangle length/timer high');
eq(decodeTriangle(0x400c, 0x00), null, 'decodeTriangle rejects noise address');

/* -------------------------------------------------------------------------- */
/* Noise decoder                                                              */
/* -------------------------------------------------------------------------- */

eq(decodeNoise(0x400c, 0xff), {
  lengthCounterHalt: true,
  loopEnvelope: true,
  constantVolume: true,
  volume: 15,
  envelopePeriod: 15,
}, 'noise ctrl max');
eq(decodeNoise(0x400c, 0x0a), {
  lengthCounterHalt: false,
  loopEnvelope: false,
  constantVolume: false,
  volume: 10,
  envelopePeriod: 10,
}, 'noise ctrl envelope mode');
eq(decodeNoise(0x400d, 0x00), { unused: true }, 'noise unused register');
eq(decodeNoise(0x400e, 0x8f), {
  mode: 1,
  shortMode: true,
  periodIndex: 15,
  periodCycles: 4068,
  frequencyHz: round3(NTSC_CPU_HZ / 4068),
}, 'noise period short mode max index');
eq(decodeNoise(0x400e, 0x05), {
  mode: 0,
  shortMode: false,
  periodIndex: 5,
  periodCycles: 96,
  frequencyHz: round3(NTSC_CPU_HZ / 96),
}, 'noise period long mode index 5');
eq(decodeNoise(0x400f, 0xae), { lengthCounterLoad: 21 }, 'noise length load');
eq(decodeNoise(0x4010, 0x00), null, 'decodeNoise rejects DMC address');

/* -------------------------------------------------------------------------- */
/* DMC decoder                                                                */
/* -------------------------------------------------------------------------- */

eq(decodeDmc(0x4010, 0xc5), {
  irqEnabled: true,
  loop: true,
  rateIndex: 5,
  rateCycles: 254,
  rateHz: DMC_NTSC_RATES[5],
}, 'DMC ctrl IRQ loop rate');
eq(decodeDmc(0x4010, 0x0a), {
  irqEnabled: false,
  loop: false,
  rateIndex: 10,
  rateCycles: 142,
  rateHz: DMC_NTSC_RATES[10],
}, 'DMC ctrl rate only');
eq(decodeDmc(0x4011, 0xff), { directLoad: 127 }, 'DMC direct load 7-bit');
eq(decodeDmc(0x4011, 0x40), { directLoad: 64 }, 'DMC direct load');
eq(decodeDmc(0x4012, 0x00), { sampleAddressOffset: 0, sampleAddress: 0xc000 }, 'DMC sample address zero');
eq(decodeDmc(0x4012, 0x12), { sampleAddressOffset: 0x12, sampleAddress: 0xc480 }, 'DMC sample address offset');
eq(decodeDmc(0x4012, 0xff), { sampleAddressOffset: 0xff, sampleAddress: 0xffc0 }, 'DMC sample address max');
eq(decodeDmc(0x4013, 0x00), { sampleLengthOffset: 0, sampleLength: 1 }, 'DMC sample length zero');
eq(decodeDmc(0x4013, 0x0f), { sampleLengthOffset: 0x0f, sampleLength: 241 }, 'DMC sample length offset');
eq(decodeDmc(0x4013, 0xff), { sampleLengthOffset: 0xff, sampleLength: 4081 }, 'DMC sample length max');
eq(decodeDmc(0x4014, 0x00), null, 'decodeDmc rejects OAM DMA address');

/* -------------------------------------------------------------------------- */
/* Status and frame counter decoders                                          */
/* -------------------------------------------------------------------------- */

eq(decodeStatus(0x1f, false), {
  pulse1Enable: true,
  pulse2Enable: true,
  triangleEnable: true,
  noiseEnable: true,
  dmcEnable: true,
  dmcStatus: true,
  openBus: false,
  frameIRQ: false,
  dmcIRQ: false,
  read: false,
}, 'status write all enables');
eq(decodeStatus(0x00), {
  pulse1Enable: false,
  pulse2Enable: false,
  triangleEnable: false,
  noiseEnable: false,
  dmcEnable: false,
  dmcStatus: false,
  openBus: false,
  frameIRQ: false,
  dmcIRQ: false,
  read: false,
}, 'status zero');
eq(decodeStatus(0xdf, true), {
  pulse1Enable: true,
  pulse2Enable: true,
  triangleEnable: true,
  noiseEnable: true,
  dmcEnable: true,
  dmcStatus: true,
  openBus: false,
  frameIRQ: true,
  dmcIRQ: true,
  read: true,
}, 'status read flags');
eq(decodeStatus(0x20), {
  pulse1Enable: false,
  pulse2Enable: false,
  triangleEnable: false,
  noiseEnable: false,
  dmcEnable: false,
  dmcStatus: false,
  openBus: true,
  frameIRQ: false,
  dmcIRQ: false,
  read: false,
}, 'status open bus bit');
eq(decodeStatus(0x141), decodeStatus(0x41), 'status masks value byte');

eq(decodeFrameCounter(0x00), { mode: 0, modeName: '4-step', irqInhibit: false }, 'frame counter 4-step IRQ enabled');
eq(decodeFrameCounter(0x40), { mode: 0, modeName: '4-step', irqInhibit: true }, 'frame counter 4-step IRQ inhibited');
eq(decodeFrameCounter(0x80), { mode: 1, modeName: '5-step', irqInhibit: false }, 'frame counter 5-step');
eq(decodeFrameCounter(0xc0), { mode: 1, modeName: '5-step', irqInhibit: true }, 'frame counter 5-step IRQ inhibited');
eq(decodeFrameCounter(0x1c0), decodeFrameCounter(0xc0), 'frame counter masks value byte');

/* -------------------------------------------------------------------------- */
/* decodeRegister / address metadata                                          */
/* -------------------------------------------------------------------------- */

for (let addr = 0x4000; addr <= 0x4013; addr++) {
  const info = decodeRegister(addr, 0x00, false);
  ok(info !== null, `decodeRegister ${addr.toString(16)} is non-null`);
  ok(typeof info.register === 'string' && info.register.length > 0, `register name exists for ${addr.toString(16)}`);
  ok(typeof info.channel === 'string' && info.channel.length > 0, `channel exists for ${addr.toString(16)}`);
  eq(registerName(addr), info.register, `registerName matches for ${addr.toString(16)}`);
  eq(channelForAddress(addr), info.channel, `channelForAddress matches for ${addr.toString(16)}`);
}
eq(decodeRegister(0x4014, 0x02), null, 'decodeRegister ignores OAM DMA');
eq(decodeRegister(0x4016, 0x00), null, 'decodeRegister ignores controller port');
eq(decodeRegister(0x4018, 0x00), null, 'decodeRegister ignores out-of-range');
eq(decodeRegister(0x4015, 0x0f, false), {
  channel: 'status',
  register: 'STATUS',
  decoded: decodeStatus(0x0f, false),
}, 'decodeRegister status write');
eq(decodeRegister(0x4015, 0x0f, true).decoded.read, true, 'decodeRegister status read');
eq(decodeRegister(0x4017, 0xc0), {
  channel: 'frame',
  register: 'FRAME_COUNTER',
  decoded: { mode: 1, modeName: '5-step', irqInhibit: true },
}, 'decodeRegister frame counter');
eq(decodeRegister(0x4009, 0x00), {
  channel: 'triangle',
  register: 'TRIANGLE_UNUSED',
  decoded: { unused: true },
}, 'decodeRegister triangle unused');
eq(decodeRegister(0x400d, 0x00), {
  channel: 'noise',
  register: 'NOISE_UNUSED',
  decoded: { unused: true },
}, 'decodeRegister noise unused');

/* -------------------------------------------------------------------------- */
/* APUTrace recording basics                                                  */
/* -------------------------------------------------------------------------- */

const trace = new APUTrace();
eq(trace.maxEvents, 0, 'default maxEvents');
eq(trace.frame, 0, 'default frame');
eq(trace.events, [], 'fresh events');
eq(trace.dropped, 0, 'fresh dropped');
trace.setFrame(7);
eq(trace.frame, 7, 'setFrame updates frame');

const e1 = trace.write(0x4000, 0xbf, 1000);
eq(e1, {
  sequence: 0,
  kind: 'write',
  cpuCycle: 1000,
  frame: 7,
  address: 0x4000,
  addressHex: '0x4000',
  register: 'PULSE1_CTRL',
  channel: 'pulse1',
  value: 0xbf,
  decoded: decodePulse1(0x4000, 0xbf),
}, 'pulse1 write event');

const e2 = trace.write(0x4004, 0x3f, 1010, 9);
eq(e2.frame, 9, 'explicit frame overrides default');
eq(trace.frame, 7, 'explicit frame does not change default frame');
eq(e2.channel, 'pulse2', 'pulse2 channel');
eq(e2.register, 'PULSE2_CTRL', 'pulse2 register');
eq(e2.sequence, 1, 'second event sequence');

trace.write(0x4008, 0x81, 1020);
trace.write(0x400c, 0x35, 1030);
trace.write(0x4010, 0x0f, 1040);
trace.write(0x4015, 0x0f, 1050);
trace.write(0x4017, 0x40, 1060);
trace.write(0x4009, 0x55, 1070);
trace.write(0x400d, 0x66, 1080);

eq(trace.events.length, 9, 'nine events recorded');
eq(trace.events.map((event) => event.sequence), [0, 1, 2, 3, 4, 5, 6, 7, 8], 'event sequences contiguous');
eq(trace.events.map((event) => event.channel), [
  'pulse1', 'pulse2', 'triangle', 'noise', 'dmc', 'status', 'frame', 'triangle', 'noise',
], 'event channels in write order');
eq(trace.events.map((event) => event.cpuCycle), [
  1000, 1010, 1020, 1030, 1040, 1050, 1060, 1070, 1080,
], 'event cpu cycles in order');
eq(trace.events[2].register, 'TRIANGLE_LINEAR_CTRL', 'triangle register name');
eq(trace.events[3].register, 'NOISE_CTRL', 'noise register name');
eq(trace.events[4].register, 'DMC_CTRL', 'dmc register name');
eq(trace.events[4].decoded.rateIndex, 15, 'dmc decoded rate index');
eq(trace.events[5].register, 'STATUS', 'status register name');
eq(trace.events[5].decoded.read, false, 'status write decoded as write');
eq(trace.events[6].register, 'FRAME_COUNTER', 'frame counter register name');
eq(trace.events[7], {
  sequence: 7,
  kind: 'write',
  cpuCycle: 1070,
  frame: 7,
  address: 0x4009,
  addressHex: '0x4009',
  register: 'TRIANGLE_UNUSED',
  channel: 'triangle',
  value: 0x55,
  decoded: { unused: true },
}, 'triangle unused event');
eq(trace.events[8].register, 'NOISE_UNUSED', 'noise unused event register');
eq(trace.events[8].decoded, { unused: true }, 'noise unused decoded');
eq(e1.addressHex, '0x4000', 'addressHex 0x4000');
eq(trace.events[2].addressHex, '0x4008', 'addressHex 0x4008');
eq(trace.events[8].addressHex, '0x400D', 'addressHex uppercase 0x400D');
eq(registerName(0x400a), 'TRIANGLE_TIMER_LO', 'registerName timer low uppercase address');
eq(channelForAddress(0x4017), 'frame', 'channelForAddress frame');
eq(registerName(0x4014), null, 'registerName ignores DMA');

const ignoredBefore = trace.events.length;
const ignoredSeq = trace.nextSequence;
eq(trace.write(0x4014, 0x02, 5000), null, 'OAM DMA write ignored');
eq(trace.write(0x4016, 0x00, 5000), null, 'controller register ignored');
eq(trace.write(0x3fff, 0x00, 5000), null, 'low address ignored');
eq(trace.write(0x4018, 0x00, 5000), null, 'high address ignored');
eq(trace.events.length, ignoredBefore, 'ignored writes do not append events');
eq(trace.nextSequence, ignoredSeq, 'ignored writes do not advance sequence');
eq(trace.dropped, 0, 'ignored writes do not count as dropped');

const readEvent = trace.readStatus(0xd0, 2000);
eq(readEvent, {
  sequence: 9,
  kind: 'read',
  cpuCycle: 2000,
  frame: 7,
  address: 0x4015,
  addressHex: '0x4015',
  register: 'STATUS',
  channel: 'status',
  value: 0xd0,
  decoded: decodeStatus(0xd0, true),
}, 'status read event');
eq(readEvent.decoded.read, true, 'status read decoded flag');
eq(readEvent.decoded.dmcIRQ, true, 'status read DMC IRQ bit');
eq(readEvent.decoded.frameIRQ, true, 'status read frame IRQ bit');
eq(readEvent.decoded.dmcEnable, true, 'status read DMC status bit');
eq(readEvent.decoded.pulse1Enable, false, 'status read pulse1 bit clear');

trace.write(0x4002, 0x10, 1500);
const defaultRead = trace.readStatus();
eq(defaultRead.cpuCycle, 1500, 'readStatus defaults cpuCycle to last recorded cycle');
eq(defaultRead.frame, 7, 'readStatus defaults to trace frame');
eq(defaultRead.value, 0, 'readStatus defaults value to zero');
const objectRead = trace.readStatus({ value: 0x01, cpuCycle: 2100, frame: 11 });
eq(objectRead.value, 0x01, 'readStatus object value');
eq(objectRead.cpuCycle, 2100, 'readStatus object cpuCycle');
eq(objectRead.frame, 11, 'readStatus object frame');
eq(objectRead.decoded.pulse1Enable, true, 'readStatus object decode');

const copiedEvents = trace.getEvents();
eq(copiedEvents.length, trace.events.length, 'getEvents returns all events');
copiedEvents.push({ fake: true });
eq(copiedEvents.length, trace.events.length + 1, 'getEvents copy is independent');
eq(trace.events.length, trace.events.length, 'trace events unchanged after copy mutation');

/* -------------------------------------------------------------------------- */
/* Validation errors                                                          */
/* -------------------------------------------------------------------------- */

throws(() => new APUTrace({ maxEvents: -1 }), RangeError, 'negative maxEvents rejected');
throws(() => new APUTrace({ maxEvents: 1.5 }), RangeError, 'fractional maxEvents rejected');
throws(() => new APUTrace({ frame: 2.5 }), RangeError, 'fractional frame rejected');
throws(() => trace.setFrame('x'), RangeError, 'non-integer setFrame rejected');
throws(() => trace.write(0x4000 + 0.5, 0, 0), TypeError, 'fractional address rejected');
throws(() => trace.write(0x4000, NaN, 0), TypeError, 'NaN value rejected');
throws(() => trace.write(0x4000, 0, -1), RangeError, 'negative cpuCycle rejected');
throws(() => trace.write(0x4000, 0, 1.5), RangeError, 'fractional cpuCycle rejected');
throws(() => trace.write(0x4000, 0, 0, -1), RangeError, 'negative frame rejected');

/* -------------------------------------------------------------------------- */
/* maxEvents cap and dropped count                                            */
/* -------------------------------------------------------------------------- */

const capped = new APUTrace({ maxEvents: 3, frame: 2 });
const c0 = capped.write(0x4000, 0x00, 1);
const c1 = capped.write(0x4002, 0x11, 2);
const c2 = capped.write(0x4003, 0x08, 3);
const c3 = capped.write(0x4001, 0x00, 4);
const c4 = capped.write(0x4015, 0x01, 5);
eq(capped.events.length, 3, 'cap keeps maxEvents events');
eq(capped.dropped, 2, 'cap counts dropped events');
eq(capped.droppedCount, 2, 'droppedCount getter matches dropped');
eq(capped.nextSequence, 5, 'cap still advances sequence');
eq(capped.events.map((event) => event.sequence), [0, 1, 2], 'cap keeps earliest sequences');
eq(c0.sequence, 0, 'cap first returned sequence');
eq(c1.sequence, 1, 'cap second returned sequence');
eq(c2.sequence, 2, 'cap third returned sequence');
eq(c3.sequence, 3, 'cap dropped fourth still has sequence 3');
eq(c4.sequence, 4, 'cap dropped fifth still has sequence 4');
eq(capped.events.every((event) => event.frame === 2), true, 'cap events keep default frame');
eq(capped.write(0x4014, 0x02, 6), null, 'ignored write does not affect capped dropped');
eq(capped.dropped, 2, 'capped dropped unchanged by ignored write');
eq(capped.write(0x4003, 0x08, 7).sequence, 5, 'capped subsequent write sequence continues');
eq(capped.dropped, 3, 'capped dropped increments for next valid write');

const unbounded = new APUTrace({ maxEvents: 0 });
for (let i = 0; i < 50; i++) {
  unbounded.write(0x4002, i & 0xff, i * 10, Math.floor(i / 10));
}
eq(unbounded.events.length, 50, 'maxEvents 0 is unbounded');
eq(unbounded.dropped, 0, 'unbounded has no dropped events');
eq(unbounded.events[49].sequence, 49, 'unbounded last sequence');
eq(unbounded.events[49].frame, 4, 'unbounded per-write frame');
eq(unbounded.events[49].value, 49, 'unbounded last value');

/* -------------------------------------------------------------------------- */
/* Serialization: JSONL and JSON                                              */
/* -------------------------------------------------------------------------- */

const jsonl = trace.toJSONL();
ok(jsonl.endsWith('\n'), 'toJSONL ends with LF');
ok(!jsonl.includes('\r'), 'toJSONL contains no CR');
const jsonlLines = jsonl.slice(0, -1).split('\n');
eq(jsonlLines.length, trace.events.length, 'toJSONL line count matches events');
let jsonlValid = true;
const parsedLines = [];
for (const line of jsonlLines) {
  try {
    parsedLines.push(JSON.parse(line));
  } catch (error) {
    jsonlValid = false;
  }
}
eq(jsonlValid, true, 'every JSONL line is valid JSON');
eq(parsedLines, trace.events, 'JSONL lines round-trip to events');
eq(Object.keys(parsedLines[0]), [
  'sequence', 'kind', 'cpuCycle', 'frame',
  'address', 'addressHex', 'register', 'channel', 'value', 'decoded',
], 'event key order is stable');
eq(new APUTrace().toJSONL(), '', 'empty trace toJSONL is empty string');
eq(new APUTrace().toJSONObject().eventCount, 0, 'empty trace JSON object eventCount 0');

const jsonText = trace.toJSON();
ok(jsonText.endsWith('\n'), 'toJSON ends with LF');
ok(!jsonText.includes('\r'), 'toJSON contains no CR');
const parsedJson = JSON.parse(jsonText);
eq(Object.keys(parsedJson), [
  'format', 'version', 'frame', 'nextSequence', 'dropped', 'maxEvents', 'eventCount', 'events',
], 'toJSON top-level key order is stable');
eq(parsedJson.format, 'punchout-apu-trace', 'toJSON format tag');
eq(parsedJson.version, 1, 'toJSON version');
eq(parsedJson.frame, trace.frame, 'toJSON frame');
eq(parsedJson.nextSequence, trace.nextSequence, 'toJSON nextSequence');
eq(parsedJson.dropped, trace.dropped, 'toJSON dropped');
eq(parsedJson.maxEvents, trace.maxEvents, 'toJSON maxEvents');
eq(parsedJson.eventCount, trace.events.length, 'toJSON eventCount');
eq(parsedJson.events, trace.events, 'toJSON events round-trip');
eq(JSON.stringify(parsedJson.events[0].decoded), JSON.stringify(trace.events[0].decoded), 'decoded key order stable');
eq(Object.keys(parsedJson.events[0].decoded), Object.keys(decodePulse1(0x4000, 0xbf)), 'decoded field order matches decoder');

const jsonObject = trace.toJSONObject();
jsonObject.events[0].value = 0;
eq(trace.events[0].value, 0xbf, 'toJSONObject returns deep copy');

function buildReferenceTrace() {
  const t = new APUTrace({ maxEvents: 0, frame: 3 });
  t.write(0x4000, 0xbf, 100, 3);
  t.write(0x4001, 0x8a, 110, 3);
  t.write(0x4002, 0x7f, 120, 3);
  t.write(0x4003, 0x08, 130, 3);
  t.write(0x4004, 0x3a, 140, 4);
  t.write(0x4005, 0x08, 150, 4);
  t.write(0x4006, 0x00, 160, 4);
  t.write(0x4007, 0x09, 170, 4);
  t.write(0x4008, 0x81, 180, 4);
  t.write(0x400a, 0x55, 190, 4);
  t.write(0x400b, 0x02, 200, 4);
  t.write(0x400c, 0x30, 210, 5);
  t.write(0x400e, 0x85, 220, 5);
  t.write(0x400f, 0x08, 230, 5);
  t.write(0x4010, 0x4f, 240, 5);
  t.write(0x4011, 0x40, 250, 5);
  t.write(0x4012, 0x10, 260, 5);
  t.write(0x4013, 0x20, 270, 5);
  t.write(0x4015, 0x1f, 280, 5);
  t.write(0x4017, 0xc0, 290, 5);
  t.readStatus(0xc1, 300, 5);
  return t;
}

const refA = buildReferenceTrace();
const refB = buildReferenceTrace();
eq(refA.toJSONL(), refB.toJSONL(), 'identical traces produce identical JSONL');
eq(refA.toJSON(), refB.toJSON(), 'identical traces produce identical JSON');
eq(refA.events.length, 21, 'reference trace event count');
eq(refA.events[20].kind, 'read', 'reference trace includes status read');

/* -------------------------------------------------------------------------- */
/* clear / reset                                                              */
/* -------------------------------------------------------------------------- */

const toClear = new APUTrace({ maxEvents: 4 });
toClear.setFrame(9);
toClear.write(0x4000, 0xff, 50, 9);
toClear.write(0x4001, 0x11, 60, 9);
toClear.readStatus(0x00, 70, 9);
eq(toClear.events.length, 3, 'pre-clear event count');
toClear.clear();
eq(toClear.events, [], 'clear empties events');
eq(toClear.dropped, 0, 'clear resets dropped');
eq(toClear.nextSequence, 0, 'clear resets nextSequence');
eq(toClear.frame, 0, 'clear resets frame');
eq(toClear.lastCpuCycle, 0, 'clear resets lastCpuCycle');
eq(toClear.maxEvents, 4, 'clear preserves maxEvents');
eq(toClear.toJSONL(), '', 'cleared trace JSONL is empty');
const afterClear = toClear.write(0x4002, 0x22, 80);
eq(afterClear.sequence, 0, 'write after clear restarts sequence');
eq(afterClear.frame, 0, 'write after clear uses frame 0 default');
eq(afterClear.cpuCycle, 80, 'write after clear cpuCycle');

const cappedClear = new APUTrace({ maxEvents: 2 });
cappedClear.write(0x4000, 0, 1);
cappedClear.write(0x4001, 0, 2);
cappedClear.write(0x4002, 0, 3);
eq(cappedClear.dropped, 1, 'capped pre-clear dropped');
cappedClear.clear();
eq(cappedClear.maxEvents, 2, 'clear preserves cap');
eq(cappedClear.dropped, 0, 'clear resets capped dropped');
cappedClear.write(0x4000, 0, 1);
cappedClear.write(0x4001, 0, 2);
cappedClear.write(0x4002, 0, 3);
eq(cappedClear.events.length, 2, 'cap still active after clear');
eq(cappedClear.dropped, 1, 'cap counts dropped after clear');

/* -------------------------------------------------------------------------- */
/* getState / setState                                                        */
/* -------------------------------------------------------------------------- */

const stateTrace = buildReferenceTrace();
const savedState = stateTrace.getState();
eq(savedState.format, 'punchout-apu-trace-state', 'state format tag');
eq(savedState.version, 1, 'state version');
eq(savedState.maxEvents, 0, 'state maxEvents');
eq(savedState.frame, 3, 'state frame');
eq(savedState.nextSequence, 21, 'state nextSequence');
eq(savedState.dropped, 0, 'state dropped');
eq(savedState.lastCpuCycle, 300, 'state lastCpuCycle');
eq(savedState.events, stateTrace.events, 'state events snapshot');

savedState.events[0].value = 0;
eq(stateTrace.events[0].value, 0xbf, 'mutating returned state does not mutate trace');

const stateCopy = JSON.parse(JSON.stringify(stateTrace.getState()));
stateTrace.write(0x4000, 0x00, 9999);
stateTrace.clear();
const restored = new APUTrace();
restored.setState(stateCopy);
eq(restored.getState(), stateCopy, 'setState restores identical state');
eq(restored.toJSONL(), refA.toJSONL(), 'restored trace serializes identically');
restored.write(0x4001, 0x22, 4000, 6);
refA.write(0x4001, 0x22, 4000, 6);
eq(restored.toJSONL(), refA.toJSONL(), 'restored trace continues like original');
eq(restored.nextSequence, refA.nextSequence, 'restored trace sequence continues');

const stateCopy2 = JSON.parse(JSON.stringify(stateCopy));
const freshRestored = new APUTrace({ maxEvents: 99 });
freshRestored.setState(stateCopy2);
eq(freshRestored.maxEvents, 0, 'setState restores maxEvents including zero');
eq(freshRestored.frame, 3, 'setState restores frame');
stateCopy2.events[0].value = 123;
eq(freshRestored.events[0].value, 0xbf, 'setState deep copies state events');

const capStateTrace = new APUTrace({ maxEvents: 2, frame: 1 });
capStateTrace.write(0x4000, 0x01, 10);
capStateTrace.write(0x4001, 0x02, 20);
capStateTrace.write(0x4002, 0x03, 30);
const capState = JSON.parse(JSON.stringify(capStateTrace.getState()));
eq(capState.dropped, 1, 'capped state saves dropped');
const capRestored = new APUTrace();
capRestored.setState(capState);
capRestored.write(0x4003, 0x04, 40);
eq(capRestored.events.length, 2, 'restored cap still limits events');
eq(capRestored.dropped, 2, 'restored cap still counts dropped');
eq(capRestored.nextSequence, 4, 'restored cap sequence advances');
eq(capRestored.events.map((event) => event.value), [0x01, 0x02], 'restored cap keeps original events');

throws(() => new APUTrace().setState(null), TypeError, 'setState rejects null');
throws(() => new APUTrace().setState({ version: 2, maxEvents: 0, frame: 0, nextSequence: 0, dropped: 0, events: [] }), RangeError, 'setState rejects unknown version');
throws(() => new APUTrace().setState({ version: 1, maxEvents: -1, frame: 0, nextSequence: 0, dropped: 0, events: [] }), RangeError, 'setState rejects negative maxEvents');
throws(() => new APUTrace().setState({ version: 1, maxEvents: 0, frame: 0, nextSequence: 0, dropped: 0, events: {} }), TypeError, 'setState rejects non-array events');

/* -------------------------------------------------------------------------- */
/* Report                                                                     */
/* -------------------------------------------------------------------------- */

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`);
  process.stderr.write(`PUNCHOUT APU TRACE: ${checks - failures.length}/${checks} checks passed, ${failures.length} failed\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`PUNCHOUT APU TRACE: ${checks} checks passed\n`);
}
