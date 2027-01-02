#!/usr/bin/env node
/* Deterministic scripted reference-NES scenarios (Punch-Out!! Stage 2).
 *
 * Library + CLI. Each scenario boots the real ROM in tools/punchout/refnes/
 * nes.mjs, injects a frame-indexed controller input timeline through the
 * standard NES controller API, captures selected milestone PNG frames, writes
 * a deterministic summary.json and final-state.json, and can verify the
 * locked "harness v1" provisional goldens.
 *
 * IMPORTANT: captures and goldens are PROVISIONAL reference-harness values.
 * They have NOT been calibrated against a trusted external NES emulator /
 * screenshot yet (see tools/punchout/refnes/calibrate.mjs and
 * MD/game/PUNCHOUT_SCENARIO_TRACES.md).
 *
 * Usage: node tools/punchout/refnes/scenario.mjs [options]
 * Run with --help for options.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom, DEFAULT_ROM_PATH } from '../rom.mjs';
import {
  NES,
  SCREEN_WIDTH,
  SCREEN_HEIGHT,
  BUTTON_ORDER,
  buttonsToMask,
  maskToButtons,
  countNonBlankPixels,
} from './nes.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..');

export const SCENARIO_SCHEMA = 'punchout-refnes-scenario/1';
export const HARNESS_VERSION = 'v1';
export const GOLDEN_SET = 'harness-v1';
export const DEFAULT_SCENARIO_OUT_ROOT = path.join(
  REPO_ROOT,
  'punchout-assets',
  'reference',
  'scenarios',
);

/* Selected RAM bytes reported per milestone (hex address keys, decimal values). */
export const MILESTONE_RAM_ADDRESSES = Object.freeze([
  0x00, 0x01, 0x04, 0x1c, 0x1d, 0x1e, 0x22,
  0x50, 0x51, 0x90, 0x91, 0x92, 0x93, 0x9a,
  0x0300, 0x0301, 0x0304, 0x0305, 0x0306, 0x0307,
  0x030a, 0x030b, 0x030c, 0x030d, 0x030e, 0x0311, 0x04c8,
]);

/* ------------------------------------------------------------------------- */
/* Input script parsing (compatible with capture.mjs input formats)          */
/* ------------------------------------------------------------------------- */

export function normalizeInputMask(spec) {
  if (spec === undefined || spec === null) return 0;
  if (typeof spec === 'number') return spec & 0xff;
  if (typeof spec === 'string') {
    const s = spec.trim();
    if (!s || /^(none|release|-)$/i.test(s)) return 0;
    const maskMatch = /^(?:mask=)?(0x[0-9a-f]+)$/i.exec(s);
    if (maskMatch) return parseInt(maskMatch[1], 16) & 0xff;
    const decMaskMatch = /^mask=(\d+)$/i.exec(s);
    if (decMaskMatch) return parseInt(decMaskMatch[1], 10) & 0xff;
    return buttonsToMask(s);
  }
  return buttonsToMask(spec);
}

function normalizeRawEntries(rawEntries, sourceLabel) {
  const entries = [];
  rawEntries.forEach((entry, order) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${sourceLabel}: input entry ${order}: expected an object`);
    }
    const frameRaw = entry.frame !== undefined ? entry.frame : entry.at;
    if (!Number.isInteger(frameRaw) || frameRaw < 0) {
      throw new Error(`${sourceLabel}: input entry ${order}: frame must be a non-negative integer`);
    }
    const port = entry.port === 1 ? 1 : 0;
    let mask;
    if (entry.mask !== undefined) mask = normalizeInputMask(entry.mask);
    else if (entry.buttons !== undefined) mask = normalizeInputMask(entry.buttons);
    else if (entry.pressed !== undefined) mask = normalizeInputMask(entry.pressed);
    else if (entry.state !== undefined) mask = normalizeInputMask(entry.state);
    else mask = 0;
    entries.push({ frame: frameRaw, port, mask, order });
  });
  entries.sort((a, b) => (a.frame - b.frame) || (a.order - b.order));
  return entries.map(({ frame, port, mask }) => ({ frame, port, mask }));
}

function parseInputText(text, sourceLabel = '<text>') {
  const rawEntries = [];
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    let line = lines[lineNo];
    const commentIdx = line.indexOf('#');
    if (commentIdx >= 0) line = line.slice(0, commentIdx);
    line = line.trim();
    if (!line) continue;
    const tokens = line.split(/\s+/);
    let frameToken = tokens.shift();
    if (frameToken.endsWith(':')) frameToken = frameToken.slice(0, -1);
    if (!/^\d+$/.test(frameToken)) {
      throw new Error(`${sourceLabel} line ${lineNo + 1}: bad frame "${frameToken}"`);
    }
    rawEntries.push({ frame: Number(frameToken), buttons: tokens.join(' ') });
  }
  return normalizeRawEntries(rawEntries, sourceLabel);
}

/**
 * Parse a controller input script from JSON-compatible data.
 * Accepts:
 *  - array of entries [{frame, buttons|mask|pressed|state, port?}, ...]
 *  - { frames: [...] } / { entries: [...] } / { "60": { start: true }, ... }
 *  - simple text script: "60 start\n75 start,a\n120 none\n130 mask=0x81"
 */
export function parseInputSpec(spec, sourceLabel = '<input>') {
  if (spec === undefined || spec === null) return [];
  if (typeof spec === 'string') return parseInputText(spec, sourceLabel);
  let rawEntries;
  if (Array.isArray(spec)) rawEntries = spec;
  else if (typeof spec === 'object') {
    if (Array.isArray(spec.frames)) rawEntries = spec.frames;
    else if (Array.isArray(spec.entries)) rawEntries = spec.entries;
    else {
      rawEntries = Object.keys(spec)
        .filter((key) => /^\d+$/.test(key))
        .map((key) => ({ frame: Number(key), buttons: spec[key] }));
    }
  } else {
    throw new Error(`${sourceLabel}: input spec must be an array, object, or text script`);
  }
  return normalizeRawEntries(rawEntries, sourceLabel);
}

/** Parse an input script file (JSON or text), same formats as capture.mjs. */
export function parseInputScript(filePath) {
  const resolved = path.resolve(process.cwd(), filePath);
  const text = fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '');
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.json' || /^\s*[\[{]/.test(text)) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      if (ext === '.json') throw new Error(`invalid JSON input script: ${error.message}`);
      return parseInputText(text, resolved);
    }
    return { filePath: resolved, entries: parseInputSpec(data, resolved) };
  }
  return { filePath: resolved, entries: parseInputText(text, resolved) };
}

/** Mask held on a port at the moment after entries with frame <= frame apply. */
export function timelineMaskAtFrame(entries, frame, port = 0) {
  let mask = 0;
  for (const entry of entries) {
    if (entry.frame > frame) break;
    if (entry.port === port) mask = entry.mask;
  }
  return mask;
}

/** Apply all entries with entry.frame <= frame to the NES; returns next cursor. */
export function applyInputsUpToFrame(nes, entries, cursor, frame) {
  let index = cursor;
  while (index < entries.length && entries[index].frame <= frame) {
    const entry = entries[index++];
    nes.setButtonMask(entry.mask, entry.port);
  }
  return index;
}

export function timelineToSummary(entries) {
  return entries.map((entry) => ({
    frame: entry.frame,
    port: entry.port,
    mask: entry.mask,
    hex: `0x${entry.mask.toString(16).toUpperCase().padStart(2, '0')}`,
    buttons: maskToButtons(entry.mask),
  }));
}

/* ------------------------------------------------------------------------- */
/* Scenario definitions                                                      */
/* ------------------------------------------------------------------------- */

export const SCENARIOS = Object.freeze([
  Object.freeze({
    name: 'boot_title',
    description:
      'Cold boot with no controller input: reset clear, Mike Tyson opening card, then the title/menu screen (NEW / CONTINUE).',
    frames: 720,
    inputs: [],
    milestones: Object.freeze([
      Object.freeze({ frame: 5, label: 'boot_blank' }),
      Object.freeze({ frame: 208, label: 'opening_mike_tyson_card' }),
      Object.freeze({ frame: 642, label: 'title_screen' }),
    ]),
  }),
  Object.freeze({
    name: 'menu_flow',
    description:
      'Boot -> title -> Start (NEW) -> ring quote -> Glass Joe profile/opponent card -> Start -> Glass Joe arena intro.',
    frames: 1220,
    inputs: Object.freeze([
      Object.freeze({ frame: 700, buttons: 'start' }),
      Object.freeze({ frame: 704, buttons: 'none' }),
      Object.freeze({ frame: 1000, buttons: 'start' }),
      Object.freeze({ frame: 1004, buttons: 'none' }),
    ]),
    milestones: Object.freeze([
      Object.freeze({ frame: 208, label: 'opening_mike_tyson_card' }),
      Object.freeze({ frame: 642, label: 'title_screen' }),
      Object.freeze({ frame: 780, label: 'title_start_transition' }),
      Object.freeze({ frame: 790, label: 'ring_quote_screen' }),
      Object.freeze({ frame: 945, label: 'glass_joe_profile_card' }),
      Object.freeze({ frame: 1002, label: 'profile_start_ack' }),
      Object.freeze({ frame: 1026, label: 'profile_transition' }),
      Object.freeze({ frame: 1174, label: 'fight_arena_intro' }),
      Object.freeze({ frame: 1200, label: 'fight_arena_intro_idle' }),
    ]),
  }),
  Object.freeze({
    name: 'glass_joe',
    description:
      'Full verified flow into the Glass Joe bout: title -> profile card -> arena -> round start -> scripted player punch (A) -> Glass Joe idle -> Glass Joe first punch and Little Mac hit reaction/recovery.',
    frames: 3100,
    inputs: Object.freeze([
      Object.freeze({ frame: 700, buttons: 'start' }),
      Object.freeze({ frame: 704, buttons: 'none' }),
      Object.freeze({ frame: 1000, buttons: 'start' }),
      Object.freeze({ frame: 1004, buttons: 'none' }),
      Object.freeze({ frame: 2056, buttons: 'a' }),
      Object.freeze({ frame: 2060, buttons: 'none' }),
    ]),
    milestones: Object.freeze([
      Object.freeze({ frame: 642, label: 'title_screen' }),
      Object.freeze({ frame: 945, label: 'glass_joe_profile_card' }),
      Object.freeze({ frame: 1174, label: 'fight_arena_intro' }),
      Object.freeze({ frame: 1500, label: 'glass_joe_arena_entrance' }),
      Object.freeze({ frame: 2000, label: 'fighters_approach' }),
      Object.freeze({ frame: 2034, label: 'round_start' }),
      Object.freeze({ frame: 2066, label: 'player_control_punch' }),
      Object.freeze({ frame: 2100, label: 'glass_joe_idle_stance' }),
      Object.freeze({ frame: 3004, label: 'glass_joe_first_attack_start' }),
      Object.freeze({ frame: 3020, label: 'glass_joe_first_punch_windup' }),
      Object.freeze({ frame: 3048, label: 'glass_joe_first_punch_contact' }),
      Object.freeze({ frame: 3069, label: 'little_mac_hit_reaction' }),
      Object.freeze({ frame: 3096, label: 'post_hit_idle' }),
    ]),
  }),
]);

const SCENARIO_BY_NAME = new Map(SCENARIOS.map((scenario) => [scenario.name, scenario]));

export function getScenario(name) {
  const scenario = SCENARIO_BY_NAME.get(name);
  if (!scenario) throw new Error(`unknown scenario "${name}"`);
  return scenario;
}

/* ------------------------------------------------------------------------- */
/* Golden locks (PROVISIONAL harness v1)                                     */
/* ------------------------------------------------------------------------- */

/* PROVISIONAL reference-harness "v1" goldens (256x240 RGB24 frame SHA-256,
 * non-blank pixel counts and frame numbers). These are deterministic outputs
 * of tools/punchout/refnes/nes.mjs (v1) for the timelines in SCENARIOS; they
 * are NOT yet calibrated against a trusted external NES emulator/screenshot.
 * See MD/game/PUNCHOUT_SCENARIO_TRACES.md. */
export const GOLDENS = Object.freeze({
  boot_title: Object.freeze({
    framesRun: 720,
    finalStateSha256: 'cc16ec273a397750e1db5010f0032664d86fb968d3ad15bba3d7f1ebd7ea7803',
    milestones: Object.freeze({
      boot_blank: Object.freeze({
        frame: 5,
        sha256: 'dd493585bde88d5307e760b29cdd3a721ad9fa8fa5cb16618c77889c0d6be401',
        nonBlankPixels: 0,
      }),
      opening_mike_tyson_card: Object.freeze({
        frame: 208,
        sha256: 'f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01',
        nonBlankPixels: 49286,
      }),
      title_screen: Object.freeze({
        frame: 642,
        sha256: 'ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def',
        nonBlankPixels: 15233,
      }),
    }),
  }),
  menu_flow: Object.freeze({
    framesRun: 1220,
    finalStateSha256: 'd78b5d21a514647fe599c27f4814620ddacd10da1d22fd5bad8a87b83525b68e',
    milestones: Object.freeze({
      opening_mike_tyson_card: Object.freeze({
        frame: 208,
        sha256: 'f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01',
        nonBlankPixels: 49286,
      }),
      title_screen: Object.freeze({
        frame: 642,
        sha256: 'ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def',
        nonBlankPixels: 15233,
      }),
      title_start_transition: Object.freeze({
        frame: 780,
        sha256: 'e04bf5e870de5b30ca490e5ecba0b9d8d2df07adedf1c3015dff83578cc9bb6f',
        nonBlankPixels: 15854,
      }),
      ring_quote_screen: Object.freeze({
        frame: 790,
        sha256: '33329a0860d31129172c55322b1daed2f08532ef08ba35e6ccf41dbbb9b416b7',
        nonBlankPixels: 51022,
      }),
      glass_joe_profile_card: Object.freeze({
        frame: 945,
        sha256: '4f0985940c918d1050ea375b67d9b6ae472714176e51989589d8e96e2f501c6b',
        nonBlankPixels: 13624,
      }),
      profile_start_ack: Object.freeze({
        frame: 1002,
        sha256: 'fc5219f157a3dc5551134ad125be6ee4475550279e89d0aad015928370266acf',
        nonBlankPixels: 13681,
      }),
      profile_transition: Object.freeze({
        frame: 1026,
        sha256: '1cb153b928dd3da6a4520823288fd4538e32618ee88cc19c37abbdd55d203465',
        nonBlankPixels: 12946,
      }),
      fight_arena_intro: Object.freeze({
        frame: 1174,
        sha256: 'ee76eb5e172a027a879b7ed7ea8e1d96c9434cd4a7a06e1e7cc7fb6ad074c2b5',
        nonBlankPixels: 56537,
      }),
      fight_arena_intro_idle: Object.freeze({
        frame: 1200,
        sha256: '6a9e1ad8e55919145ef07e97e4dfcdb07d977ae3b0417f6acbf146d92accc1a0',
        nonBlankPixels: 56548,
      }),
    }),
  }),
  glass_joe: Object.freeze({
    framesRun: 3100,
    finalStateSha256: '014f699f9646f024dffb1ca6a6962f99d881e4ce55801e79553933ef5ef03650',
    milestones: Object.freeze({
      title_screen: Object.freeze({
        frame: 642,
        sha256: 'ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def',
        nonBlankPixels: 15233,
      }),
      glass_joe_profile_card: Object.freeze({
        frame: 945,
        sha256: '4f0985940c918d1050ea375b67d9b6ae472714176e51989589d8e96e2f501c6b',
        nonBlankPixels: 13624,
      }),
      fight_arena_intro: Object.freeze({
        frame: 1174,
        sha256: 'ee76eb5e172a027a879b7ed7ea8e1d96c9434cd4a7a06e1e7cc7fb6ad074c2b5',
        nonBlankPixels: 56537,
      }),
      glass_joe_arena_entrance: Object.freeze({
        frame: 1500,
        sha256: 'ee262b95a5f1d159bbab62abacfe81259d858c9ceff98914964923a93f21d4f6',
        nonBlankPixels: 56514,
      }),
      fighters_approach: Object.freeze({
        frame: 2000,
        sha256: '4c1063905e2d402378786fee96c8bdd1a54982ab9da93c2e77c3d40fc0fb9d3e',
        nonBlankPixels: 56398,
      }),
      round_start: Object.freeze({
        frame: 2034,
        sha256: '7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2',
        nonBlankPixels: 56542,
      }),
      player_control_punch: Object.freeze({
        frame: 2066,
        sha256: 'f5a9c81bd64d6115ac4d65044295f85ae004d149ffa816fefccd2b53790c7b41',
        nonBlankPixels: 56470,
      }),
      glass_joe_idle_stance: Object.freeze({
        frame: 2100,
        sha256: 'e7983f7613e66b95118e5e1634ffd83d6d8aeadaa1c0fca37b1d87cca9d2ca15',
        nonBlankPixels: 56508,
      }),
      glass_joe_first_attack_start: Object.freeze({
        frame: 3004,
        sha256: 'f23b84f2a8cbbc001b8ffff695d9e0429cf94f7e365832d13571d5978740b06e',
        nonBlankPixels: 56531,
      }),
      glass_joe_first_punch_windup: Object.freeze({
        frame: 3020,
        sha256: '1a085352e0dd3dc7145c0721623288638061a5aed4ed860ad7999aa1b92f7c94',
        nonBlankPixels: 56526,
      }),
      glass_joe_first_punch_contact: Object.freeze({
        frame: 3048,
        sha256: '965af086203acdacafaa2ad23c81e0f3e9be8db5fb5b6f6f53b70842cea79f5a',
        nonBlankPixels: 56521,
      }),
      little_mac_hit_reaction: Object.freeze({
        frame: 3069,
        sha256: '12f8d00ab8a757447ba5f70a9e864f7c41a35b5cb100b362b122e62f70de58f1',
        nonBlankPixels: 57893,
      }),
      post_hit_idle: Object.freeze({
        frame: 3096,
        sha256: '43432d8abf18c57b766b0e69a552877976bbffde2652d148a5c2e87d18a6eb18',
        nonBlankPixels: 56567,
      }),
    }),
  }),
});

/* ------------------------------------------------------------------------- */
/* Execution / output                                                        */
/* ------------------------------------------------------------------------- */

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function romIdentity(rom) {
  return {
    file: rom.path ? path.basename(rom.path) : path.basename(DEFAULT_ROM_PATH),
    format: rom.header ? rom.header.format : null,
    mapper: rom.header ? rom.header.mapper : null,
    headerMirroring: rom.header ? rom.header.mirroring : null,
    fileSize: rom.bytes ? rom.bytes.length : null,
    prgSize: rom.prg.length,
    chrSize: rom.chr.length,
    prgBanks: rom.prg.length / 8192,
    chrBanks: rom.chr.length / 4096,
    sha1: rom.sha1 || null,
    md5: rom.md5 || null,
    sha256: rom.sha256 || null,
    prgSha256: rom.prgSha256 || null,
    chrSha256: rom.chrSha256 || null,
    vectors: rom.info ? rom.info.vectors : null,
  };
}

function milestoneStateSummary(nes) {
  const r = nes.ram;
  const ram = {};
  for (const address of MILESTONE_RAM_ADDRESSES) {
    ram[address.toString(16).toUpperCase().padStart(2, '0')] = r[address];
  }
  return {
    cpuPC: nes.cpu.pc,
    ppu: {
      ctrl: nes.ppu.ctrl,
      mask: nes.ppu.mask,
      status: nes.ppu.status,
      frame: nes.ppu.frame,
      scanline: nes.ppu.scanline,
      dot: nes.ppu.dot,
    },
    ram,
  };
}

/**
 * Run one scenario in memory. Does not write any files.
 * @param {string} name scenario name
 * @param {{rom?: object, romPath?: string|null, captureStates?: boolean}} [options]
 */
export function runScenario(name, options = {}) {
  const scenario = getScenario(name);
  const { romPath = null, captureStates = false } = options;
  const rom = options.rom || (romPath ? loadRom(romPath) : loadRom(DEFAULT_ROM_PATH));
  const entries = parseInputSpec(scenario.inputs, `${scenario.name} inputs`);

  const milestoneByFrame = new Map();
  for (const milestone of scenario.milestones) {
    if (!Number.isInteger(milestone.frame) || milestone.frame < 0 || milestone.frame > scenario.frames) {
      throw new Error(
        `scenario ${scenario.name}: milestone ${milestone.label} frame ${milestone.frame} outside 0..${scenario.frames}`,
      );
    }
    if (milestoneByFrame.has(milestone.frame)) {
      milestoneByFrame.get(milestone.frame).push(milestone);
    } else {
      milestoneByFrame.set(milestone.frame, [milestone]);
    }
  }

  // APU trace event logging is disabled in scenario runs: it is not needed for
  // visual scenarios and would embed ~10 MB of APU events in each state JSON.
  const nes = new NES(rom, { traceApu: false });
  const frameRecords = new Map();
  const stateRecords = new Map();

  const captureAt = (frame) => {
    const cap = nes.captureFrame();
    const pngSha256 = sha256Buffer(cap.png);
    const record = {
      frame,
      rgbSha256: cap.sha256,
      nonBlankPixels: countNonBlankPixels(cap.rgb),
      png: cap.png,
      pngBytes: cap.png.length,
      pngSha256,
      stateSummary: milestoneStateSummary(nes),
    };
    if (captureStates) {
      const stateJson = JSON.stringify(nes.getState()) + '\n';
      record.stateJson = stateJson;
      record.stateSha256 = sha256Buffer(stateJson);
    }
    frameRecords.set(frame, record);
  };

  if (milestoneByFrame.has(0)) captureAt(0);

  let cursor = 0;
  for (let frame = 1; frame <= scenario.frames; frame++) {
    cursor = applyInputsUpToFrame(nes, entries, cursor, frame);
    nes.stepFrame();
    if (milestoneByFrame.has(frame)) captureAt(frame);
  }

  const finalStateJson = JSON.stringify(nes.getState()) + '\n';
  const finalStateSha256 = sha256Buffer(finalStateJson);
  const apuSnapshot = nes.snapshotApuEvents();
  const finalCtrlMask = nes.getButtonMask(0);

  const milestones = scenario.milestones.map(({ frame, label }) => {
    const rec = frameRecords.get(frame);
    if (!rec) throw new Error(`internal: missing milestone capture for frame ${frame}`);
    const file = `frame-${String(frame).padStart(4, '0')}.png`;
    const milestone = {
      label,
      frame,
      file,
      sha256: rec.rgbSha256,
      nonBlankPixels: rec.nonBlankPixels,
      pngBytes: rec.pngBytes,
      pngSha256: rec.pngSha256,
      stateSummary: rec.stateSummary,
    };
    if (captureStates) {
      milestone.stateFile = `states/state-${String(frame).padStart(4, '0')}.json`;
      milestone.stateSha256 = rec.stateSha256;
    }
    return milestone;
  });

  const summary = {
    schema: SCENARIO_SCHEMA,
    provisional: true,
    goldenSet: GOLDEN_SET,
    calibration: {
      status: 'pending',
      note:
        'PROVISIONAL harness-v1 capture; not calibrated against a trusted external NES emulator/screenshot.',
      tool: 'tools/punchout/refnes/calibrate.mjs',
    },
    generator: 'tools/punchout/refnes/scenario.mjs',
    runtime: 'tools/punchout/refnes/nes.mjs (v1)',
    rom: romIdentity(rom),
    scenario: {
      name: scenario.name,
      description: scenario.description,
      framesRun: scenario.frames,
      milestoneCount: milestones.length,
      inputEntryCount: entries.length,
    },
    framesRun: scenario.frames,
    inputTimeline: timelineToSummary(entries),
    milestones,
    finalState: {
      file: 'final-state.json',
      sha256: finalStateSha256,
      bytes: finalStateJson.length,
    },
    final: {
      frame: nes.ppu.frame,
      scanline: nes.ppu.scanline,
      dot: nes.ppu.dot,
      cpuPC: nes.cpu.pc,
      cpuCycle: nes.cpu.cycles,
      cpuInstructions: nes.instructions,
      ppuCtrl: nes.ppu.ctrl,
      ppuMask: nes.ppu.mask,
      ppuStatus: nes.ppu.status,
      mapper: nes.mapper.getDebugState(),
      controllerPort0: {
        mask: finalCtrlMask,
        hex: `0x${finalCtrlMask.toString(16).toUpperCase().padStart(2, '0')}`,
        buttons: maskToButtons(finalCtrlMask),
      },
      apuTrace: {
        traced: false,
        eventCount: apuSnapshot.eventCount,
      },
    },
    stateSnapshots: captureStates
      ? Array.from(new Set(scenario.milestones.map((m) => m.frame)))
        .sort((a, b) => a - b)
        .map((f) => `states/state-${String(f).padStart(4, '0')}.json`)
      : [],
    deterministic: true,
    frameWidth: SCREEN_WIDTH,
    frameHeight: SCREEN_HEIGHT,
    buttonOrder: Array.from(BUTTON_ORDER),
  };

  return {
    name: scenario.name,
    scenario,
    romInfo: romIdentity(rom),
    framesRun: scenario.frames,
    entries,
    summary,
    frameRecords,
    milestoneByFrame,
    finalStateJson,
    finalStateSha256,
  };
}

/** Resolve --out (or default) to an absolute scenario output root directory. */
export function resolveScenarioOutRoot(outOption) {
  if (!outOption) return DEFAULT_SCENARIO_OUT_ROOT;
  if (path.isAbsolute(outOption)) return path.resolve(outOption);
  return path.resolve(process.cwd(), outOption);
}

/** Resolve and containment-check OUT/<scenarioName>. */
export function resolveScenarioOutDir(outRoot, scenarioName) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(scenarioName)) {
    throw new Error(`invalid scenario output name "${scenarioName}"`);
  }
  const root = path.resolve(outRoot);
  const dir = path.resolve(root, scenarioName);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`scenario output path escapes output root: ${dir}`);
  }
  return dir;
}

/** Write a scenario result to OUT/<name>/ deterministically. Returns written paths. */
export function writeScenarioOutput(result, outRoot = DEFAULT_SCENARIO_OUT_ROOT) {
  const outDir = resolveScenarioOutDir(outRoot, result.name);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const written = [];
  // Copy the summary before adding any absolute path; summary stays portable.
  const summaryPath = path.join(outDir, 'summary.json');
  const summaryText = JSON.stringify(result.summary, null, 2) + '\n';
  // PNGs for every captured milestone frame (deduplicated by frame).
  const frames = Array.from(result.frameRecords.keys()).sort((a, b) => a - b);
  for (const frame of frames) {
    const rec = result.frameRecords.get(frame);
    const fileName = `frame-${String(frame).padStart(4, '0')}.png`;
    fs.writeFileSync(path.join(outDir, fileName), rec.png);
    written.push(fileName);
  }
  // Optional milestone state snapshots.
  if (result.summary.stateSnapshots.length) {
    const statesDir = path.join(outDir, 'states');
    fs.mkdirSync(statesDir, { recursive: true });
    for (const frame of frames) {
      const rec = result.frameRecords.get(frame);
      if (!rec.stateJson) continue;
      const rel = `states/state-${String(frame).padStart(4, '0')}.json`;
      fs.writeFileSync(path.join(outDir, rel), rec.stateJson);
      written.push(rel);
    }
  }
  fs.writeFileSync(path.join(outDir, 'final-state.json'), result.finalStateJson);
  written.push('final-state.json');
  fs.writeFileSync(summaryPath, summaryText);
  written.push('summary.json');
  return { outDir, files: written, summaryPath };
}

/** Compare a runtime result with the locked harness-v1 goldens. */
export function verifyScenarioResult(result) {
  const golden = GOLDENS[result.name];
  const errors = [];
  const checks = [];
  if (!golden) {
    return { ok: false, checks, errors: [`${result.name}: no locked golden for scenario`] };
  }
  const check = (name, actual, expected) => {
    const ok = actual === expected;
    checks.push({ name, ok, actual, expected });
    if (!ok) errors.push(`${result.name}: ${name}: expected ${expected}, got ${actual}`);
  };
  check('framesRun', result.summary.framesRun, golden.framesRun);
  if (golden.finalStateSha256) {
    check('finalStateSha256', result.summary.finalState.sha256, golden.finalStateSha256);
  }
  const goldenNames = Object.keys(golden.milestones);
  check('milestoneCount', result.summary.milestones.length, goldenNames.length);
  const byLabel = new Map(result.summary.milestones.map((m) => [m.label, m]));
  for (const label of goldenNames) {
    const expected = golden.milestones[label];
    const actual = byLabel.get(label);
    if (!actual) {
      errors.push(`${result.name}: missing milestone ${label}`);
      checks.push({ name: `milestone:${label}`, ok: false, actual: null, expected });
      continue;
    }
    check(`milestone:${label}:frame`, actual.frame, expected.frame);
    check(`milestone:${label}:sha256`, actual.sha256, expected.sha256);
    check(`milestone:${label}:nonBlankPixels`, actual.nonBlankPixels, expected.nonBlankPixels);
  }
  return { ok: errors.length === 0, checks, errors };
}

/* ------------------------------------------------------------------------- */
/* CLI                                                                       */
/* ------------------------------------------------------------------------- */

const HELP = `Punch-Out!! reference NES scenario runner (PROVISIONAL harness-v1 goldens)

Usage:
  node tools/punchout/refnes/scenario.mjs [options]

Options:
  --list                 List scenarios with frame counts, inputs and milestones
  --scenario NAME|all    Scenario to run (default: all)
  --out DIR              Output root directory; each scenario writes to DIR/<name>/
                         (default: punchout-assets/reference/scenarios)
  --states               Also write full milestone state snapshots under states/
  --verify               Re-run and verify the locked harness-v1 golden hashes
  --rom PATH             iNES ROM path (default: Punch-Out!! Rev 1 source ROM)
  --help, -h             Show this help and exit

Scenarios: ${SCENARIOS.map((s) => s.name).join(', ')}

Outputs per scenario (OUT/<name>/):
  summary.json           deterministic summary (schema ${SCENARIO_SCHEMA})
  frame-<NNNN>.png       milestone frames (RGBA8, alpha 255, 256x240)
  final-state.json       full deterministic NES state at the final frame
  states/state-*.json    optional milestone states (--states)

Captures are PROVISIONAL and NOT calibrated against a trusted external NES
emulator/screenshot yet. Use tools/punchout/refnes/calibrate.mjs with a
trusted reference capture to calibrate.`;

function parseInteger(text, name, { min = 0 } = {}) {
  if (!/^\d+$/.test(String(text))) {
    throw new Error(`${name} must be a non-negative integer, got "${text}"`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`${name} must be an integer >= ${min}, got "${text}"`);
  }
  return n;
}

export function parseCliArgs(argv) {
  const opts = {
    list: false,
    scenario: 'all',
    out: null,
    states: false,
    verify: false,
    rom: null,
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
      case '--list':
        opts.list = true;
        break;
      case '--scenario':
        opts.scenario = needValue();
        break;
      case '--out':
        opts.out = needValue();
        break;
      case '--states':
        opts.states = true;
        break;
      case '--verify':
        opts.verify = true;
        break;
      case '--rom':
        opts.rom = needValue();
        break;
      default:
        throw new Error(`unknown option "${arg}"`);
    }
  }
  return opts;
}

function selectedScenarios(name) {
  if (name === 'all') return SCENARIOS.slice();
  return [getScenario(name)];
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`scenario: ${error.message}`);
    console.error('Run with --help for usage.');
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  if (opts.list) {
    for (const scenario of SCENARIOS) {
      console.log(`${scenario.name}: frames=${scenario.frames} inputs=${scenario.inputs.length} milestones=${scenario.milestones.length}`);
      for (const m of scenario.milestones) {
        console.log(`  ${String(m.frame).padStart(4, '0')} ${m.label}`);
      }
    }
    return;
  }
  let scenarios;
  try {
    scenarios = selectedScenarios(opts.scenario);
  } catch (error) {
    console.error(`scenario: ${error.message}`);
    process.exit(2);
  }

  const outRoot = resolveScenarioOutRoot(opts.out);
  const rom = opts.rom ? loadRom(opts.rom) : loadRom(DEFAULT_ROM_PATH);
  console.log('Punch-Out!! reference scenario runner (PROVISIONAL harness-v1; calibration pending)');
  console.log(`ROM: ${rom.sha256} (mapper ${rom.header ? rom.header.mapper : '?'})`);
  console.log(`Mode: ${opts.verify ? 'run + verify' : 'run'}${opts.states ? ' + milestone states' : ''}`);

  let failed = false;
  for (const scenario of scenarios) {
    let result;
    try {
      result = runScenario(scenario.name, { rom, captureStates: opts.states });
    } catch (error) {
      console.error(`scenario ${scenario.name}: ${error.message}`);
      process.exit(1);
    }
    const written = writeScenarioOutput(result, outRoot);
    console.log(`\n[${scenario.name}] frames=${result.framesRun} milestones=${result.summary.milestones.length} inputs=${result.entries.length}`);
    for (const m of result.summary.milestones) {
      console.log(
        `  ${m.label}: frame=${m.frame} sha256=${m.sha256} nonBlankPixels=${m.nonBlankPixels} file=${m.file}`,
      );
    }
    console.log(`  final-state.json sha256=${result.summary.finalState.sha256}`);
    console.log(`  wrote ${written.outDir}`);
    if (opts.verify) {
      const verification = verifyScenarioResult(result);
      for (const check of verification.checks) {
        if (!check.ok) console.log(`  FAIL ${check.name}: expected ${check.expected}, got ${check.actual}`);
      }
      if (verification.ok) {
        console.log(`  verify: OK (${verification.checks.length} golden checks passed)`);
      } else {
        failed = true;
        for (const error of verification.errors) console.log(`  verify FAIL: ${error}`);
      }
    }
  }
  if (failed) process.exit(1);
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  try {
    main();
  } catch (error) {
    console.error(`scenario: ${error.message}`);
    process.exit(1);
  }
}

export default {
  SCENARIO_SCHEMA,
  HARNESS_VERSION,
  GOLDEN_SET,
  DEFAULT_SCENARIO_OUT_ROOT,
  SCENARIOS,
  GOLDENS,
  getScenario,
  normalizeInputMask,
  parseInputSpec,
  parseInputScript,
  timelineMaskAtFrame,
  applyInputsUpToFrame,
  timelineToSummary,
  runScenario,
  resolveScenarioOutRoot,
  resolveScenarioOutDir,
  writeScenarioOutput,
  verifyScenarioResult,
  parseCliArgs,
};
