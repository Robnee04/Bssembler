#!/usr/bin/env node
/* Stage 4 production Punch-Out!! asset importer for Bssembler.
 *
 * Builds the deterministic combined ROM package for the port from the frozen
 * Rev 1 ROM using the Path A (existing opcodes) layout locked by the Stage 3
 * gate:
 *
 *   banks 0..46   frozen dynamic Glass Joe fight playback assets (unchanged
 *                 from tools/punchout/glass-joe-dynamic.mjs, byte-identical to
 *                 the Stage 3 gate artifact, verified against locked bank
 *                 SHA-256 values).
 *   banks 47..N   static screens in STATIC_SCREENS order (opening card, title,
 *                 ring quote, profile card, arena intro, fight arena, loss
 *                 screen) supplied by tools/punchout/static-screens.mjs, each
 *                 screen's local banks remapped by its cumulative bankBase.
 *
 * Outputs (under git-ignored punchout-assets/import/ by default):
 *   punchout.bsrom            combined BSROM 1 image
 *   punchout-manifest.json    deterministic manifest (schema
 *                             punchout-import-manifest, no timestamps/paths)
 *   scripts/glass-joe-dynamic.bs
 *   scripts/static-<id>.bs    generated Bscript per static screen
 *   references/<id>.png       256x240 reference frames (unless disabled)
 *   results.json              run summary / embedded live results
 *
 * Live verification (default unless --assets-only/--no-live) uses the shared
 * isolated headless Chrome harness (tools/lib/live-harness.mjs), loads
 * punchout.bsrom, runs every generated static script in the live Bssembler,
 * compares the 256x240 top region against the reference RGB (0 pixel
 * mismatches), checks bottom 16 rows black, compiler errors empty,
 * deterministic reset repeats, FPS sampling (~60), 0 console errors/dialogs,
 * spot-checks dynamic Glass Joe checkpoints on the combined ROM, and writes
 * screenshots + verification.json under punchout-assets/reference/stage4/.
 *
 * Node built-ins only. Does not modify Bssembler engine/compiler source and
 * never touches the local web server.
 *
 * CLI:
 *   node tools/punchout/import-punchout.mjs [--out DIR] [--live]
 *     [--assets-only] [--no-live] [--url URL] [--scale N] [--sample-ms N]
 *     [--json] [--help]
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadRom } from './rom.mjs';
import {
  makeBsrom,
  parseBsrom,
  compareCanvasToReference,
} from './title-prototype.mjs';
import { encodePngRgba } from './png.mjs';
import { openLiveHarness, findBrowserExecutable, sleep } from '../lib/live-harness.mjs';
import {
  DEFAULT_START,
  DEFAULT_END,
  DEFAULT_CHECKPOINTS,
  SCENARIO_NAME as DYNAMIC_SCENARIO,
  buildDynamicAssetData,
} from './glass-joe-dynamic.mjs';
import {
  STATIC_SCREENS,
  buildStaticScreenAssets,
  buildStaticScreenScript,
} from './static-screens.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..', '..');

export const SCHEMA_MANIFEST = 'punchout-import-manifest';
export const SCHEMA_RESULTS = 'punchout-import-results';
export const SCHEMA_VERIFICATION = 'punchout-import-verification';
export const VERSION = 1;
export const GENERATOR = 'tools/punchout/import-punchout.mjs';
export const DEFAULT_OUT_DIR = path.join(ROOT, 'punchout-assets', 'import');
export const DEFAULT_REFERENCE_OUT_DIR = path.join(ROOT, 'punchout-assets', 'reference', 'stage4');
export const DEFAULT_URL = 'http://127.0.0.1:8000/index.html';
export const DEFAULT_SAMPLE_MS = 1200;
export const MIN_LIVE_FPS = 55;
export const SCREEN_W = 256;
export const SCREEN_H = 240;
export const CANVAS_SIZE = 256;
export const MAX_BANKS = 256;
export const MAX_BANK_BYTES = 65536;

export const DYNAMIC_START = DEFAULT_START; // 2034
export const DYNAMIC_END = DEFAULT_END; // 5400
export const DYNAMIC_FRAME_COUNT = DYNAMIC_END - DYNAMIC_START + 1; // 3367
export const DYNAMIC_BANK_COUNT = 47;
export const STATIC_BANK_BASE = 47;
export const DYNAMIC_VERIFY_KEY_VK = 72; // H
export const DYNAMIC_ADVANCE_KEY_VK = 32; // Space
export const DEFAULT_DYNAMIC_LIVE_CHECKPOINTS = Object.freeze([2034, 2059]);

/* Frozen Stage 3 gate constants (MD/game/PUNCHOUT_STAGE3_GATE.md, Path A). */
export const STAGE3_FROZEN = Object.freeze({
  gateDocument: 'MD/game/PUNCHOUT_STAGE3_GATE.md',
  path: 'A',
  scenario: DYNAMIC_SCENARIO,
  window: Object.freeze({ start: DYNAMIC_START, end: DYNAMIC_END, frameCount: DYNAMIC_FRAME_COUNT }),
  bankCount: DYNAMIC_BANK_COUNT,
  maxBank: 46,
  totalFootprintBytes: 1895552,
  totalDeclaredBytes: 1601898,
  bsromFile: 'glass-joe-dynamic.bsrom',
  bsromBytes: 2164719,
  bsromSha256: '222c1048d02bbb2f5cd890e3228c4e47d4c019fbfb456c21f8770e67f386c59a',
  scriptBytes: 8440,
  scriptLines: 452,
  scriptSha256: 'cdd309a1b1dbcf9abc4a8fa374e160ad72ec71cc4a7db2097e2bc6ca6365f8c1',
  ramBytes: 36848,
  ramRows: 1152,
  binaryBytes: 1154,
  checkpoints: 31,
  framesMatched: 3367,
  patchEntries: 29133,
  paletteStates: 13,
  bgCells: 1073,
  spriteCells: 305,
  spriteDrawStates: 83,
  /* Locked per-bank declared-buffer SHA-256 values (banks 0..46). */
  bankSha256: Object.freeze([
    'abe6d46aefe626cb1cf790098e66f9a534905b3d3aaccd6d1feef4fab02fc44a', // 0 frame-records
    '23379afff270600377f1d50c349b1788c218610a7ce4cb54d4c7d32e6c2f4042', // 1 bg-atlas-base p0
    '23379afff270600377f1d50c349b1788c218610a7ce4cb54d4c7d32e6c2f4042', // 2 bg-atlas-base p1
    'c1d455891ffc6dd31eb483f36849928d91413ccde1502ae182773fea50a45157', // 3 bg-atlas-base p2
    'dfa2a382c4695a126d43037676f1288ba7d0f4bf18f435f6bab16be236d43f42', // 4 bg-atlas-base p3
    'dfa2a382c4695a126d43037676f1288ba7d0f4bf18f435f6bab16be236d43f42', // 5 bg-atlas-base p4
    '88a1ec430e45ed353ae4bd3b8e01f8bdcb10243dde1f89942d38ac6afd16b59a', // 6 bg-atlas-base p5
    '572102e76f90c5caa7582ac0b0e57ef7cae6432cb770a7ba585bda8eb202dbda', // 7 bg-atlas-base p6
    'be174920907f5fe30fd3f72e37b37f210bfdc0e69320d41968b312e93cc2fef5', // 8 bg-atlas-base p7
    '91cf68140df8a350e7a9d4378bb682d4c422889bb0b284c684e79ef65498fdce', // 9 bg-atlas-base p8
    '4beac75bf5b55f7f87dba66d0e1725b92adafad768c4088022320d280a2f1aec', // 10 bg-atlas-base p9
    'c8a437a5f804dbe286f293e4d2f38bcd65e7c57ca0cd4fc9b450c56213dc2135', // 11 bg-atlas-base p10
    'a3866838b75df07dd684884a2e3667a3144f71f3b3507e11a855ad9b4d7bad05', // 12 bg-atlas-base p11
    '9cc7b8368b2787c135a48971322c01926b82a2ecc95afe1eecb88ba8466a6ea2', // 13 bg-atlas-base p12
    'afb9a02cbbc8db9f331586b822ae6122237e678bfe5996dc2e2df97693bef850', // 14 sprite-atlas p0
    'c4f3814e129293f9a962df78e87dbc071329f3c820299988960ec2301ffade76', // 15 sprite-atlas p1
    'afb9a02cbbc8db9f331586b822ae6122237e678bfe5996dc2e2df97693bef850', // 16 sprite-atlas p2
    'afb9a02cbbc8db9f331586b822ae6122237e678bfe5996dc2e2df97693bef850', // 17 sprite-atlas p3
    'c4f3814e129293f9a962df78e87dbc071329f3c820299988960ec2301ffade76', // 18 sprite-atlas p4
    'afb9a02cbbc8db9f331586b822ae6122237e678bfe5996dc2e2df97693bef850', // 19 sprite-atlas p5
    'afb9a02cbbc8db9f331586b822ae6122237e678bfe5996dc2e2df97693bef850', // 20 sprite-atlas p6
    'afb9a02cbbc8db9f331586b822ae6122237e678bfe5996dc2e2df97693bef850', // 21 sprite-atlas p7
    '895c7f4ef5c234b52a8481a1580b67649ad19d7aa88deb52983efd044019c0fa', // 22 sprite-atlas p8
    '9dcbb069f38eaabcb38fc5cbea724733a5cecb8afaa4b3565e8ca727180bd4e8', // 23 sprite-atlas p9
    '6bd88f0ec3bc967b18e0347db2b6412aa315ddfe602dee67c543e25b9a66bee8', // 24 sprite-atlas p10
    'fcdd1047c31ffe0ed5aa5bad714b82bd09e99a3d4a322fea95ea0a1701c5e3c4', // 25 sprite-atlas p11
    '9a1d902adcd0dff7012e61903826b5d4bb74366cb92fd629fc1a771fac0f62ac', // 26 sprite-atlas p12
    '597460b73bcee97e9aa65577ae5835b7eac5b7596e9a81b082089261c2f50c62', // 27 patch blocks/vertices
    '892d67a99120ae83466b75712948c9c0e8b69334043f1b569eafcb1ab0c70ddb', // 28 layout arena A
    'ecb271309fc221a28a3bc1a536bf812b23bf55bb6b59669c8ce103b02a7a8c8b', // 29 layout arena B
    '3b432330191b90e67757ccb4b8e90680956a449b76b5c832dd50594125dc8e61', // 30 layout loss A
    '254ce31098177144e0efb6de1a3d0d555dc47e0dd8af47be48accbd9b614619f', // 31 sprite vertex data
    'ad97d5a5f020032e0aad194f20d0bad09bc7954dd64e0b070a74ce2828bb811b', // 32 sprite vertex data
    '17ea031bcf92fb252f875092126de077c84343e8d5952bbcb1e9807210cc1970', // 33 sprite vertex data
    '6098af6681d840c004a515872983b35c6000d2ac4c2354497f2d681fd3952206', // 34 bg-patch-data
    '32e87826b4951cea543032e8e4e90c71ac8df6d9887a6129cb5fcbfc0ca82d69', // 35 bg-patch-data
    'fed2d3863d130a99dea8de413a45ad22a93621a23becc2f1a94878a43bc89b9a', // 36 bg-patch-data
    'd8c63cc2ef8f521b0755629b4716ad634df2bf0cb627531af53a3a6896afd366', // 37 bg-patch-data
    '96e9316648d753dc6cb2f6a8647d371e707a9979e5b95628caf4db1722af6659', // 38 bg-patch-data
    '019025db9235ca77a2df2fc962eee7e178db71ab33eaba14601cc7687d54675c', // 39 bg-patch-data
    'd5daccd639b953038f5bb5621232751183445e2d5873d18328e9c2046fa987a1', // 40 bg-patch-data
    '01c61e109f4c4485ad3ec9a60704410dc72d922b053b5b8082c70fc1b441b0be', // 41 bg-patch-data
    '58df6687a5484d34fa0133d6c508898efb7021be1981964b72e973ff992d2c3c', // 42 bg-patch-data
    '7c55b64dcb2bc5e57cbd4035fc93a08f47b4f2f26c206d43ab73f96d20720274', // 43 bg-patch-data
    'a908e5a668fa4f76c6b54b8fe53bba98a20b81cc5a46deb13aeeaf849777b780', // 44 bg-patch-data
    'c5fe1a59665be56f10e97af97590c2bb2534cb22a6d32bacb82b0a15bb7e3421', // 45 bg-patch-data
    '54a95c872b5611461f0a21b60081abb72e3029a66abc5ef2e67039881e74bdb6', // 46 bg-patch-data
  ]),
});

/* Locked provisional harness-v1 reference goldens for the seven static screens. */
export const STATIC_SCREEN_GOLDENS = Object.freeze({
  opening_card: Object.freeze({ scenario: 'boot_title', frame: 208, sha256: 'f7ccfd137e7974083afc4a159f5304f531769ab689e5e993cd2e5878ed2f5d01' }),
  title: Object.freeze({ scenario: 'boot_title', frame: 642, sha256: 'ad728d2757a61cdd79cf550d07a453283b570384544d6f31879e12f514fc9def' }),
  ring_quote: Object.freeze({ scenario: 'menu_flow', frame: 790, sha256: '33329a0860d31129172c55322b1daed2f08532ef08ba35e6ccf41dbbb9b416b7' }),
  profile_card: Object.freeze({ scenario: 'menu_flow', frame: 945, sha256: '4f0985940c918d1050ea375b67d9b6ae472714176e51989589d8e96e2f501c6b' }),
  arena_intro: Object.freeze({ scenario: 'menu_flow', frame: 1174, sha256: 'ee76eb5e172a027a879b7ed7ea8e1d96c9434cd4a7a06e1e7cc7fb6ad074c2b5' }),
  fight_arena: Object.freeze({ scenario: 'glass_joe', frame: 2034, sha256: '7270d78b783f9a42dbd76ee70542c531948a95c29b5f28f3e91ec46f8ef3a3d2' }),
  loss_screen: Object.freeze({ scenario: 'glass_joe', frame: 5400, sha256: 'c0bb09b83392d032c3a87549137fd4a9f496828558e93059287f01fa7928e068' }),
});

/* Existing Bssembler opcodes used by generated scripts (Path A). */
export const EXISTING_OPCODES = new Set([
  'OCLK', 'FPS16', 'RAMH16', 'ROMB', 'IPT16', 'TEXPOLY', 'SYN', 'BTN',
  'OUT', 'OUT16', 'PUT', 'PUT16', 'RET', 'RET16', 'CPY', 'CPY16', 'CLR',
  'CLR16', 'ADD', 'ADD16', 'SUB', 'SUB16', 'MLT', 'MLT16', 'DIV', 'MOD',
  'AND', 'OR', 'XOR', 'BSL', 'BSL16', 'BSR', 'INC', 'INC16', 'DEC', 'DEC16',
  'LTH', 'LTH16', 'GTH', 'GTH16', 'EQL', 'EQL16', 'NEQ', 'NEQ16', 'JMP',
  'PSH', 'POP', 'SNDC', 'WAVE', 'RGB', 'COL', 'PNT', 'LFT', 'RECT', 'POLY',
  'POLYAT', 'BMP', 'TEX16', 'TXT', 'TXT16', 'TXCOL', 'DLY', 'EXT', 'INP',
  'PXL', 'MPOS', 'MBTN', 'GPBTN', 'GPJOY', 'BSMP', 'SMP', 'SMPSTOP', 'SMPTAB',
  'PATCH', 'PTAB',
]);

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (Array.isArray(value)) return Buffer.from(value);
  throw new Error('expected binary bank buffer');
}

function declaredInfo(buf) {
  let last = buf.length - 1;
  while (last >= 0 && buf[last] === 0) last--;
  const declaredBytes = Math.max(0, last + 1);
  return {
    footprintBytes: buf.length,
    declaredBytes,
    sha256: sha256(buf.subarray(0, declaredBytes)),
  };
}

function sanitizeJson(value, depth = 0) {
  if (depth > 12) return null;
  if (value === null) return null;
  const t = typeof value;
  if (t === 'number' || t === 'string' || t === 'boolean') return value;
  if (t === 'bigint') return Number(value);
  if (t === 'undefined' || t === 'function') return undefined;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    return { byteLength: value.byteLength };
  }
  if (Array.isArray(value)) {
    if (value.length > 4096) return { length: value.length };
    return value.map((v) => sanitizeJson(v, depth + 1));
  }
  if (t === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'rgb' || k === 'rgba' || k === 'indices' || k === 'image') continue;
      if (k === 'bytes' && v && typeof v === 'object' && (Buffer.isBuffer(v) || ArrayBuffer.isView(v))) continue;
      const sv = sanitizeJson(v, depth + 1);
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  }
  return String(value);
}

function extractScriptOpcodes(source) {
  const found = new Set();
  const re = /^\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\(/gm;
  let m;
  while ((m = re.exec(source))) found.add(m[1].toUpperCase());
  return [...found].sort();
}

function scriptMeta(file, source) {
  return {
    file,
    bytes: Buffer.byteLength(source, 'utf8'),
    lines: source.split('\n').length,
    sha256: sha256(source),
    opcodes: extractScriptOpcodes(source),
  };
}

function romIdentity(rom) {
  return {
    file: rom.path ? path.basename(rom.path) : 'punchout.nes',
    sha256: rom.sha256 || null,
    sha1: rom.sha1 || null,
    md5: rom.md5 || null,
    mapper: rom.header ? rom.header.mapper : null,
    fileSize: rom.bytes ? rom.bytes.length : null,
    prgBanks: rom.prg ? rom.prg.length / 8192 : null,
    chrBanks: rom.chr ? rom.chr.length / 4096 : null,
  };
}

function rgbToRgba(rgb, width, height, padBottomRows = 0) {
  const totalH = height + padBottomRows;
  const rgba = Buffer.alloc(width * totalH * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 3;
      const d = (y * width + x) * 4;
      rgba[d] = rgb[s];
      rgba[d + 1] = rgb[s + 1];
      rgba[d + 2] = rgb[s + 2];
      rgba[d + 3] = 255;
    }
  }
  for (let y = height; y < totalH; y++) {
    for (let x = 0; x < width; x++) {
      const d = (y * width + x) * 4;
      rgba[d] = 0;
      rgba[d + 1] = 0;
      rgba[d + 2] = 0;
      rgba[d + 3] = 255;
    }
  }
  return rgba;
}

function makeCanvasReferenceRgba(referenceRgb) {
  return rgbToRgba(referenceRgb, SCREEN_W, SCREEN_H, CANVAS_SIZE - SCREEN_H);
}

function makeDiffRgba(referenceRgb, liveRgb) {
  const rgba = Buffer.alloc(CANVAS_SIZE * CANVAS_SIZE * 4);
  for (let y = 0; y < CANVAS_SIZE; y++) {
    for (let x = 0; x < CANVAS_SIZE; x++) {
      const d = (y * CANVAS_SIZE + x) * 4;
      if (y < SCREEN_H) {
        const s = (y * SCREEN_W + x) * 3;
        const l = (y * CANVAS_SIZE + x) * 3;
        const same = referenceRgb[s] === liveRgb[l]
          && referenceRgb[s + 1] === liveRgb[l + 1]
          && referenceRgb[s + 2] === liveRgb[l + 2];
        if (same) {
          rgba[d] = referenceRgb[s] >> 2;
          rgba[d + 1] = referenceRgb[s + 1] >> 2;
          rgba[d + 2] = referenceRgb[s + 2] >> 2;
        } else {
          rgba[d] = 255;
          rgba[d + 1] = 0;
          rgba[d + 2] = 0;
        }
      } else {
        const l = (y * CANVAS_SIZE + x) * 3;
        const black = liveRgb[l] === 0 && liveRgb[l + 1] === 0 && liveRgb[l + 2] === 0;
        if (black) {
          rgba[d] = 0;
          rgba[d + 1] = 0;
          rgba[d + 2] = 0;
        } else {
          rgba[d] = 255;
          rgba[d + 1] = 200;
          rgba[d + 2] = 0;
        }
      }
      rgba[d + 3] = 255;
    }
  }
  return rgba;
}

function summaryReconstruction(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return sanitizeJson(obj);
}

// ---------------------------------------------------------------------------
// Frozen Stage 3 dynamic bank comparison
// ---------------------------------------------------------------------------
export function compareDynamicBanksToStage3(dynamicData) {
  const dm = dynamicData.manifest;
  const banks = dynamicData.banks;
  const mismatchedBanks = [];
  const roles = dm.banks.roles;
  const roleByBank = new Map(roles.map((r) => [r.bank, r]));
  for (let bank = 0; bank < DYNAMIC_BANK_COUNT; bank++) {
    const buf = banks[bank];
    const role = roleByBank.get(bank);
    if (!buf || !role) {
      mismatchedBanks.push({ bank, reason: !buf ? 'missing bank data' : 'missing role' });
      continue;
    }
    const info = declaredInfo(buf);
    const expectedSha = STAGE3_FROZEN.bankSha256[bank];
    if (info.sha256 !== expectedSha) {
      mismatchedBanks.push({ bank, reason: 'sha256', expected: expectedSha, actual: info.sha256 });
    }
    if (role.sha256 !== info.sha256) {
      mismatchedBanks.push({ bank, reason: 'role.sha256', expected: role.sha256, actual: info.sha256 });
    }
    if (role.footprintBytes !== info.footprintBytes) {
      mismatchedBanks.push({ bank, reason: 'footprintBytes', expected: role.footprintBytes, actual: info.footprintBytes });
    }
    if (role.declaredBytes !== info.declaredBytes) {
      mismatchedBanks.push({ bank, reason: 'declaredBytes', expected: role.declaredBytes, actual: info.declaredBytes });
    }
  }
  const extraBanks = Object.keys(banks).map(Number).filter((b) => !(b >= 0 && b < DYNAMIC_BANK_COUNT));
  if (extraBanks.length) mismatchedBanks.push({ reason: 'unexpected dynamic banks', banks: extraBanks });
  const rolesTotalFootprint = roles.reduce((a, r) => a + r.footprintBytes, 0);
  const rolesTotalDeclared = roles.reduce((a, r) => a + r.declaredBytes, 0);
  const bsromSha = sha256(Buffer.from(dynamicData.bsromText, 'utf8'));
  const bsromBytes = Buffer.byteLength(dynamicData.bsromText, 'utf8');
  const totalsOk = roles.length === DYNAMIC_BANK_COUNT
    && rolesTotalFootprint === STAGE3_FROZEN.totalFootprintBytes
    && rolesTotalDeclared === STAGE3_FROZEN.totalDeclaredBytes;
  const bsromOk = bsromBytes === STAGE3_FROZEN.bsromBytes && bsromSha === STAGE3_FROZEN.bsromSha256;
  const scriptOk = dm.script && dm.script.sha256 === STAGE3_FROZEN.scriptSha256
    && dm.script.bytes === STAGE3_FROZEN.scriptBytes
    && dm.script.lines === STAGE3_FROZEN.scriptLines;
  const windowOk = dm.window.start === STAGE3_FROZEN.window.start
    && dm.window.end === STAGE3_FROZEN.window.end
    && dm.window.frameCount === STAGE3_FROZEN.window.frameCount;
  const banksByteIdenticalToStage3 = mismatchedBanks.length === 0 && totalsOk && bsromOk && scriptOk && windowOk;

  // Optional byte-for-byte check against an existing standalone Stage 3 artifact.
  let standaloneArtifact = { present: false, compared: false, byteIdentical: null, path: null };
  const standaloneBsromPath = path.join(ROOT, 'punchout-assets', 'proto', 'glass-joe-dynamic', 'glass-joe-dynamic.bsrom');
  try {
    if (fs.existsSync(standaloneBsromPath)) {
      const standaloneText = fs.readFileSync(standaloneBsromPath, 'utf8');
      const parsed = parseBsrom(standaloneText);
      let identical = true;
      const diffs = [];
      const dynBanks = {};
      for (const [k, v] of Object.entries(banks)) dynBanks[Number(k)] = toBuffer(v);
      for (let b = 0; b < DYNAMIC_BANK_COUNT; b++) {
        const a = parsed[b];
        const cur = dynBanks[b];
        if (!a || !cur) { identical = false; diffs.push({ bank: b, reason: 'missing' }); continue; }
        const declared = declaredInfo(cur).declaredBytes;
        if (a.length !== declared || !a.equals(cur.subarray(0, declared))) {
          identical = false;
          diffs.push({ bank: b, reason: 'bytes' });
        }
      }
      if (Object.keys(parsed).length !== DYNAMIC_BANK_COUNT) {
        identical = false;
        diffs.push({ reason: 'bank-count', expected: DYNAMIC_BANK_COUNT, actual: Object.keys(parsed).length });
      }
      standaloneArtifact = {
        present: true,
        compared: true,
        byteIdentical: identical,
        path: 'punchout-assets/proto/glass-joe-dynamic/glass-joe-dynamic.bsrom',
        diffs,
      };
    }
  } catch (_) {
    standaloneArtifact = { present: true, compared: false, byteIdentical: null, path: 'punchout-assets/proto/glass-joe-dynamic/glass-joe-dynamic.bsrom', error: 'artifact could not be parsed' };
  }

  return {
    banksByteIdenticalToStage3,
    lockedBanksChecked: DYNAMIC_BANK_COUNT,
    lockedBankHashesMatched: DYNAMIC_BANK_COUNT - new Set(mismatchedBanks.map((m) => m.bank)).size,
    mismatchedBanks,
    roleTotals: { footprintBytes: rolesTotalFootprint, declaredBytes: rolesTotalDeclared, expectedFootprintBytes: STAGE3_FROZEN.totalFootprintBytes, expectedDeclaredBytes: STAGE3_FROZEN.totalDeclaredBytes, rolesCount: roles.length },
    bsrom: { bytes: bsromBytes, sha256: bsromSha, expectedBytes: STAGE3_FROZEN.bsromBytes, expectedSha256: STAGE3_FROZEN.bsromSha256, matches: bsromOk },
    script: { bytes: dm.script ? dm.script.bytes : null, lines: dm.script ? dm.script.lines : null, sha256: dm.script ? dm.script.sha256 : null, expectedSha256: STAGE3_FROZEN.scriptSha256, matches: !!scriptOk },
    window: { start: dm.window.start, end: dm.window.end, frameCount: dm.window.frameCount, matches: windowOk },
    standaloneArtifact,
    bankSha256: STAGE3_FROZEN.bankSha256.slice(),
  };
}

// ---------------------------------------------------------------------------
// Static screen bank remapping + script generation
// ---------------------------------------------------------------------------
function remapDrawCall(call, bankBase) {
  const out = { ...call };
  const localBank = call.localBank !== undefined && call.localBank !== null
    ? call.localBank
    : (call.bank !== undefined ? call.bank : null);
  if (localBank !== null) {
    out.localBank = localBank;
    out.bank = bankBase + localBank;
  }
  if (call.localVertexBank !== undefined && call.localVertexBank !== null) {
    out.localVertexBank = call.localVertexBank;
    out.vertexBank = bankBase + call.localVertexBank;
  } else if (call.vertexBank !== undefined && call.vertexBank !== null) {
    // Already a local vertex bank in the scene record.
    out.localVertexBank = call.vertexBank;
    out.vertexBank = bankBase + call.vertexBank;
  }
  return out;
}

function buildStaticScreenRecord({ sd, screen, bankBase, scriptSource }) {
  const scene = sd.scene || {};
  const id = sd.id ?? screen.id;
  const label = sd.label ?? screen.label;
  const scenario = sd.scenario ?? screen.scenario;
  const frame = sd.frame ?? screen.frame;
  if (id !== screen.id || label !== screen.label || scenario !== screen.scenario || frame !== screen.frame) {
    throw new Error(`static screen metadata mismatch for ${screen.id}`);
  }
  const golden = STATIC_SCREEN_GOLDENS[id];
  if (!golden) throw new Error(`no locked reference golden for static screen ${id}`);
  if (golden.scenario !== scenario || golden.frame !== frame) {
    throw new Error(`static screen ${id} scenario/frame mismatch: ${scenario}/${frame} expected ${golden.scenario}/${golden.frame}`);
  }

  const ref = sd.reference || scene.reference || {};
  const reference = {
    width: ref.width ?? SCREEN_W,
    height: ref.height ?? SCREEN_H,
    sha256: ref.sha256 ?? null,
    nonBlankPixels: ref.nonBlankPixels ?? null,
  };
  const referenceMatchesLockedGolden = reference.sha256 === golden.sha256;
  if (!referenceMatchesLockedGolden) {
    throw new Error(`static screen ${id} reference SHA ${reference.sha256} != locked golden ${golden.sha256}`);
  }
  let referenceRgb = ref.rgb || null;
  if (referenceRgb) {
    referenceRgb = toBuffer(referenceRgb);
    if (referenceRgb.length !== SCREEN_W * SCREEN_H * 3) throw new Error(`static screen ${id} reference RGB size ${referenceRgb.length}`);
    if (sha256(referenceRgb) !== reference.sha256) throw new Error(`static screen ${id} reference RGB sha mismatch`);
  }

  const rawBanks = sd.banks || {};
  const localKeys = Object.keys(rawBanks).map(Number).filter(Number.isInteger).sort((a, b) => a - b);
  if (!localKeys.length) throw new Error(`static screen ${id} has no banks`);
  const maxLocal = localKeys[localKeys.length - 1];
  const bankCount = scene.bankCount ?? sd.bankCount ?? (maxLocal + 1);
  if (maxLocal >= bankCount) throw new Error(`static screen ${id} local bank ${maxLocal} >= bankCount ${bankCount}`);
  if (localKeys.length !== bankCount) {
    throw new Error(`static screen ${id} local banks not contiguous 0..${bankCount - 1}: [${localKeys.join(',')}]`);
  }
  const localBanks = {};
  for (const lb of localKeys) {
    const buf = toBuffer(rawBanks[lb]);
    if (buf.length > MAX_BANK_BYTES) throw new Error(`static screen ${id} bank ${lb} length ${buf.length} > ${MAX_BANK_BYTES}`);
    localBanks[lb] = buf;
  }

  const rawRoles = sd.bankRoles || scene.bankRoles || [];
  const roleByLocal = new Map();
  for (const r of rawRoles) {
    const lb = r.localBank ?? r.bank;
    if (Number.isInteger(lb)) roleByLocal.set(lb, r);
  }
  const bankRoles = [];
  for (const lb of localKeys) {
    const buf = localBanks[lb];
    const info = declaredInfo(buf);
    const srcRole = roleByLocal.get(lb) || {};
    const roleName = srcRole.role || `static-bank-${lb}`;
    if (srcRole.sha256 && srcRole.sha256 !== info.sha256) {
      throw new Error(`static screen ${id} local bank ${lb} sha256 mismatch: role ${srcRole.sha256} != actual ${info.sha256}`);
    }
    if (srcRole.footprintBytes !== undefined && srcRole.footprintBytes !== info.footprintBytes) {
      throw new Error(`static screen ${id} local bank ${lb} footprint mismatch: role ${srcRole.footprintBytes} != actual ${info.footprintBytes}`);
    }
    if (srcRole.declaredBytes !== undefined && srcRole.declaredBytes !== info.declaredBytes) {
      throw new Error(`static screen ${id} local bank ${lb} declared mismatch: role ${srcRole.declaredBytes} != actual ${info.declaredBytes}`);
    }
    const extra = {};
    for (const [k, v] of Object.entries(srcRole)) {
      if (['bank', 'localBank', 'role', 'footprintBytes', 'declaredBytes', 'sha256'].includes(k)) continue;
      const sv = sanitizeJson(v);
      if (sv !== undefined) extra[k] = sv;
    }
    bankRoles.push({
      ...extra,
      localBank: lb,
      bank: bankBase + lb,
      role: roleName,
      footprintBytes: info.footprintBytes,
      declaredBytes: info.declaredBytes,
      sha256: info.sha256,
    });
  }

  const sceneDrawPlan = scene.drawPlan || sd.drawPlan || {};
  const rawCalls = Array.isArray(sceneDrawPlan.calls) ? sceneDrawPlan.calls : [];
  const calls = rawCalls.map((c) => remapDrawCall(c, bankBase));
  const drawPlan = {
    ...sanitizeJson(sceneDrawPlan),
    calls,
  };
  if (drawPlan.totalCalls === undefined) drawPlan.totalCalls = calls.length;
  if (drawPlan.totalTriangles === undefined) drawPlan.totalTriangles = calls.reduce((a, c) => a + (c.triCount || 0), 0);
  if (drawPlan.totalQuads === undefined) drawPlan.totalQuads = calls.reduce((a, c) => a + (c.quadCount || 0), 0);
  if (drawPlan.ramHeightRows === undefined && scene.ramHeightRows !== undefined) drawPlan.ramHeightRows = scene.ramHeightRows;
  if (drawPlan.ramEnd === undefined && scene.ramEnd !== undefined) drawPlan.ramEnd = scene.ramEnd;

  const offline = scene.offline || sd.offline || {};
  const software = summaryReconstruction(offline.softwareReconstruction || offline.software || null);
  const assetRecon = summaryReconstruction(offline.assetReconstruction || offline.asset || null);
  const decoder = summaryReconstruction(offline.decoder || null);
  const softMismatch = software && typeof software.mismatchedPixels === 'number' ? software.mismatchedPixels : null;
  const assetMismatch = assetRecon && typeof assetRecon.mismatchedPixels === 'number' ? assetRecon.mismatchedPixels : null;
  if (softMismatch === null || softMismatch !== 0) {
    throw new Error(`static screen ${id} software reconstruction mismatchedPixels=${softMismatch}`);
  }
  if (assetMismatch === null || assetMismatch !== 0) {
    throw new Error(`static screen ${id} asset reconstruction mismatchedPixels=${assetMismatch}`);
  }

  const script = scriptMeta(`scripts/static-${id}.bs`, scriptSource);
  const record = {
    schema: 'punchout-static-screen',
    version: VERSION,
    id,
    label,
    scenario,
    frame,
    bankBase,
    bankCount,
    bankRange: { start: bankBase, end: bankBase + bankCount - 1, count: bankCount },
    bankRoles,
    reference: { ...reference, referenceMatchesLockedGolden, lockedGolden: { ...golden } },
    blocks: sanitizeJson(scene.blocks || sd.blocks || {}),
    drawPlan,
    script,
    offline: {
      softwareReconstruction: software,
      assetReconstruction: assetRecon,
      decoder,
    },
    notes: Array.isArray(scene.notes) ? sanitizeJson(scene.notes) : (Array.isArray(sd.notes) ? sanitizeJson(sd.notes) : []),
  };

  return { record, localBanks, referenceRgb, scriptSource };
}

// ---------------------------------------------------------------------------
// Offline package build
// ---------------------------------------------------------------------------
export function buildPunchoutPackage({ rom: romIn = null } = {}) {
  const rom = romIn || loadRom();

  // 1. Frozen dynamic Glass Joe scene (banks 0..46).
  const dynamicData = buildDynamicAssetData({ rom });
  const dynamicComparison = compareDynamicBanksToStage3(dynamicData);
  if (!dynamicComparison.banksByteIdenticalToStage3) {
    throw new Error(`dynamic Glass Joe banks differ from frozen Stage 3 layout: ${JSON.stringify(dynamicComparison.mismatchedBanks.slice(0, 4))}`);
  }
  const dynamicBanks = {};
  for (const [k, v] of Object.entries(dynamicData.banks)) {
    const bank = Number(k);
    if (!Number.isInteger(bank) || bank < 0 || bank >= DYNAMIC_BANK_COUNT) throw new Error(`unexpected dynamic bank ${k}`);
    dynamicBanks[bank] = toBuffer(v);
  }
  const dm = dynamicData.manifest;

  // 2. Static screens in frozen STATIC_SCREENS order (banks 47..N).
  const requestedIds = STATIC_SCREENS.map((s) => s.id);
  const sceneAssets = buildStaticScreenAssets({ rom, ids: requestedIds });
  if (!Array.isArray(sceneAssets) || sceneAssets.length !== STATIC_SCREENS.length) {
    throw new Error(`buildStaticScreenAssets returned ${sceneAssets ? sceneAssets.length : 0} scenes, expected ${STATIC_SCREENS.length}`);
  }
  const sceneById = new Map(sceneAssets.map((sd) => [sd.id ?? (sd.scene && sd.scene.id), sd]));
  const banks = { ...dynamicBanks };
  const staticScreens = [];
  const staticRuntime = [];
  let nextBank = STATIC_BANK_BASE;
  for (const screen of STATIC_SCREENS) {
    const sd = sceneById.get(screen.id);
    if (!sd) throw new Error(`missing static screen asset ${screen.id}`);
    const bankBase = nextBank;
    const scriptSource = buildStaticScreenScript(sd.scene, { bankBase });
    const built = buildStaticScreenRecord({ sd, screen, bankBase, scriptSource });
    const { record, localBanks, referenceRgb } = built;
    // Validate remapped bank range and assign absolute banks.
    for (const lb of Object.keys(localBanks).map(Number).sort((a, b) => a - b)) {
      const abs = bankBase + lb;
      if (abs >= MAX_BANKS) throw new Error(`static screen ${screen.id} bank ${abs} exceeds 256-bank ROM`);
      if (banks[abs] !== undefined) throw new Error(`static screen ${screen.id} bank ${abs} overlaps existing bank`);
      banks[abs] = localBanks[lb];
    }
    nextBank = bankBase + record.bankCount;
    if (nextBank > MAX_BANKS) throw new Error(`ROM bank budget exceeded after ${screen.id}: ${nextBank} > ${MAX_BANKS}`);
    // Script sanity: must reference only banks that exist in the remapped range.
    const rombBanks = [...new Set([...scriptSource.matchAll(/\bromb\(\s*(\d+)\s*\)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    if (rombBanks.length === 0) throw new Error(`static screen ${screen.id} script has no ROMB calls`);
    for (const b of rombBanks) {
      if (b < bankBase || b >= nextBank) {
        throw new Error(`static screen ${screen.id} script references bank ${b} outside mapped range ${bankBase}..${nextBank - 1}`);
      }
    }
    const callBanks = record.drawPlan.calls.map((c) => c.bank).filter((b) => Number.isInteger(b));
    for (const b of callBanks) {
      if (b < bankBase || b >= nextBank) throw new Error(`static screen ${screen.id} draw plan bank ${b} outside mapped range`);
    }
    record.script.rombBanks = rombBanks;
    staticScreens.push(record);
    staticRuntime.push({ id: screen.id, record, localBanks, referenceRgb, scriptSource });
  }
  const banksUsed = nextBank;
  if (banksUsed > MAX_BANKS) throw new Error(`banksUsed ${banksUsed} > ${MAX_BANKS}`);
  for (let b = 0; b < banksUsed; b++) {
    if (!banks[b]) throw new Error(`bank map gap at bank ${b}`);
    if (banks[b].length > MAX_BANK_BYTES) throw new Error(`bank ${b} length ${banks[b].length} > ${MAX_BANK_BYTES}`);
  }
  if (Object.keys(banks).length !== banksUsed) throw new Error('bank map contains banks beyond banksUsed');
  const maxBank = banksUsed - 1;

  // 3. Combined BSROM 1.
  const bsromText = makeBsrom(banks);
  const bsromSha = sha256(Buffer.from(bsromText, 'utf8'));
  const bsromBytes = Buffer.byteLength(bsromText, 'utf8');
  // Parse roundtrip check.
  const parsed = parseBsrom(bsromText);
  const parsedKeys = Object.keys(parsed).map(Number).sort((a, b) => a - b);
  if (parsedKeys.length !== banksUsed) throw new Error(`BSROM parse bank count ${parsedKeys.length} != ${banksUsed}`);
  for (let b = 0; b < banksUsed; b++) {
    const declared = declaredInfo(banks[b]).declaredBytes;
    const p = parsed[b];
    if (!p || p.length !== declared) throw new Error(`BSROM parse bank ${b} declared length mismatch`);
    if (declared > 0 && !p.equals(banks[b].subarray(0, declared))) throw new Error(`BSROM parse bank ${b} bytes mismatch`);
  }

  // 4. Combined bank roles.
  const combinedRoles = [];
  for (const r of dm.banks.roles) {
    combinedRoles.push({ ...r, section: 'glassJoeDynamic', owner: 'glassJoeDynamic' });
  }
  for (const s of staticScreens) {
    for (const r of s.bankRoles) {
      combinedRoles.push({ ...r, section: `staticScreen:${s.id}`, owner: s.id });
    }
  }
  combinedRoles.sort((a, b) => a.bank - b.bank);
  if (combinedRoles.length !== banksUsed) throw new Error(`combined role count ${combinedRoles.length} != banksUsed ${banksUsed}`);
  for (let b = 0; b < banksUsed; b++) {
    if (combinedRoles[b].bank !== b) throw new Error(`combined roles not contiguous at ${b}`);
  }
  const totalFootprintBytes = combinedRoles.reduce((a, r) => a + r.footprintBytes, 0);
  const totalDeclaredBytes = combinedRoles.reduce((a, r) => a + r.declaredBytes, 0);
  const bankMap = combinedRoles.map((r) => ({
    bank: r.bank,
    section: r.section,
    owner: r.owner,
    role: r.role,
    footprintBytes: r.footprintBytes,
    declaredBytes: r.declaredBytes,
    sha256: r.sha256,
  }));

  // 5. Scripts summary + dynamic script metadata.
  const dynamicScriptSource = dynamicData.scriptSource;
  const dynamicScript = {
    file: 'scripts/glass-joe-dynamic.bs',
    bytes: dm.script.bytes,
    lines: dm.script.lines,
    sha256: dm.script.sha256,
    opcodes: dm.script.opcodes || extractScriptOpcodes(dynamicScriptSource),
  };
  if (dynamicScript.sha256 !== sha256(dynamicScriptSource)) {
    throw new Error('dynamic script source SHA does not match dynamic manifest');
  }
  const scripts = {
    glassJoeDynamic: dynamicScript,
    staticScreens: staticScreens.map((s) => ({
      id: s.id,
      file: s.script.file,
      bytes: s.script.bytes,
      lines: s.script.lines,
      sha256: s.script.sha256,
      opcodes: s.script.opcodes,
      rombBanks: s.script.rombBanks,
    })),
    count: 1 + staticScreens.length,
    totalBytes: dynamicScript.bytes + staticScreens.reduce((a, s) => a + s.script.bytes, 0),
  };

  // 6. Offline checks summary.
  const dynPlayback = dynamicData.softwarePlayback;
  const dynOfflineChecks = dynamicData.offlineChecks;
  const dynamicCheckpointMismatches = (dynPlayback.checkpoints || []).filter((c) => !c.matches);
  const dynamicOfflineOk = dynPlayback.allFrameHashMismatches === 0
    && dynPlayback.frameCount === DYNAMIC_FRAME_COUNT
    && dynPlayback.framesRendered === DYNAMIC_FRAME_COUNT
    && dynPlayback.patchEntriesApplied === STAGE3_FROZEN.patchEntries
    && dynamicCheckpointMismatches.length === 0
    && (dynamicData.milestoneChecks || []).every((c) => c.ok);
  const staticSummary = staticScreens.map((s) => ({
    id: s.id,
    referenceSha256: s.reference.sha256,
    referenceMatchesLockedGolden: s.reference.referenceMatchesLockedGolden,
    softwareReconstructionMismatchedPixels: s.offline.softwareReconstruction.mismatchedPixels,
    softwareReconstructionMaxChannelDelta: s.offline.softwareReconstruction.maxChannelDelta ?? null,
    assetReconstructionMismatchedPixels: s.offline.assetReconstruction.mismatchedPixels,
    assetReconstructionMaxChannelDelta: s.offline.assetReconstruction.maxChannelDelta ?? null,
    decoder: s.offline.decoder,
  }));
  const staticOfflineOk = staticSummary.every((s) => s.referenceMatchesLockedGolden
    && s.softwareReconstructionMismatchedPixels === 0
    && s.assetReconstructionMismatchedPixels === 0);
  const offlineChecks = {
    allOk: dynamicOfflineOk && staticOfflineOk,
    glassJoeDynamic: {
      ok: dynamicOfflineOk,
      softwarePlayback: {
        frames: dynPlayback.frameCount,
        framesRendered: dynPlayback.framesRendered,
        frameHashMismatches: dynPlayback.allFrameHashMismatches,
        patchEntriesApplied: dynPlayback.patchEntriesApplied,
        checkpoints: dynPlayback.checkpoints.length,
        checkpointMismatches: dynamicCheckpointMismatches.length,
        checkpointMismatchedPixelsTotal: dynPlayback.checkpoints.reduce((a, c) => a + c.mismatchedPixels, 0),
        checkpointBottomRowsNonBlackTotal: dynPlayback.checkpoints.reduce((a, c) => a + c.bottomRowsNonBlack, 0),
        checkpointResults: dynPlayback.checkpoints.map((c) => ({
          frame: c.frame,
          mismatchedPixels: c.mismatchedPixels,
          maxChannelDelta: c.maxChannelDelta,
          bottomRowsNonBlack: c.bottomRowsNonBlack,
          matches: c.matches,
          topFrameSha256: c.topFrameSha256,
          refSha256: c.refSha256,
        })),
      },
      milestoneChecks: (dynamicData.milestoneChecks || []).map((c) => ({ frame: c.frame, label: c.label, ok: c.ok, sha256: c.sha256 })),
      decoder: dynOfflineChecks.decoder,
    },
    staticScreens: staticSummary,
    staticScreensAllOk: staticOfflineOk,
  };
  if (!offlineChecks.allOk) throw new Error('offline checks failed while building Punch-Out package');

  // 7. Manifest.
  const manifest = {
    schema: SCHEMA_MANIFEST,
    version: VERSION,
    generator: GENERATOR,
    provisional: true,
    rom: romIdentity(rom),
    layout: {
      path: STAGE3_FROZEN.path,
      existingOpcodesOnly: true,
      engineChangesRequired: [],
      frozen: true,
      gateDocument: STAGE3_FROZEN.gateDocument,
      stage3Constants: {
        scenario: STAGE3_FROZEN.scenario,
        window: STAGE3_FROZEN.window,
        checkpoints: STAGE3_FROZEN.checkpoints,
        dynamicBankCount: STAGE3_FROZEN.bankCount,
        dynamicMaxBank: STAGE3_FROZEN.maxBank,
        dynamicTotalFootprintBytes: STAGE3_FROZEN.totalFootprintBytes,
        dynamicTotalDeclaredBytes: STAGE3_FROZEN.totalDeclaredBytes,
        dynamicBsromFile: STAGE3_FROZEN.bsromFile,
        dynamicBsromBytes: STAGE3_FROZEN.bsromBytes,
        dynamicBsromSha256: STAGE3_FROZEN.bsromSha256,
        dynamicScriptBytes: STAGE3_FROZEN.scriptBytes,
        dynamicScriptSha256: STAGE3_FROZEN.scriptSha256,
        dynamicRamBytes: STAGE3_FROZEN.ramBytes,
        dynamicRamRows: STAGE3_FROZEN.ramRows,
        dynamicBinaryBytes: STAGE3_FROZEN.binaryBytes,
        framesMatched: STAGE3_FROZEN.framesMatched,
        patchEntries: STAGE3_FROZEN.patchEntries,
        paletteStates: STAGE3_FROZEN.paletteStates,
        bgCells: STAGE3_FROZEN.bgCells,
        spriteCells: STAGE3_FROZEN.spriteCells,
        spriteDrawStates: STAGE3_FROZEN.spriteDrawStates,
        verifyKeyVk: DYNAMIC_VERIFY_KEY_VK,
        advanceKeyVk: DYNAMIC_ADVANCE_KEY_VK,
      },
      bankAllocation: {
        dynamic: { start: 0, end: DYNAMIC_BANK_COUNT - 1, count: DYNAMIC_BANK_COUNT },
        static: { start: STATIC_BANK_BASE, end: maxBank, count: maxBank - STATIC_BANK_BASE + 1 },
        totalBanks: banksUsed,
        maxBanks: MAX_BANKS,
        maxBankBytes: MAX_BANK_BYTES,
      },
      staticScreenOrder: requestedIds,
      referenceGoldens: {
        set: 'harness-v1',
        provisional: true,
        note: 'PROVISIONAL harness-v1 reference values; not externally calibrated yet.',
        screens: sanitizeJson(STATIC_SCREEN_GOLDENS),
      },
    },
    glassJoeDynamic: {
      scenario: dm.scenario.name,
      window: { start: dm.window.start, end: dm.window.end, frameCount: dm.window.frameCount },
      frameCount: dm.window.frameCount,
      checkpoints: sanitizeJson(dm.checkpoints),
      bankRange: { start: 0, end: DYNAMIC_BANK_COUNT - 1, count: DYNAMIC_BANK_COUNT },
      bankRoles: sanitizeJson(dm.banks.roles),
      runtime: sanitizeJson(dm.runtime),
      assets: {
        blocks: sanitizeJson(dm.blocks),
        paletteStates: sanitizeJson(dm.paletteStates),
        layouts: sanitizeJson(dm.layouts.map((L) => ({
          id: L.id,
          name: L.name,
          slots: L.slots.length,
          bSlots: L.bSlots.length,
          bufA: L.bufA,
          bufB: L.bufB,
          drawCalls: L.drawCalls,
        }))),
        frameRecords: sanitizeJson(dm.frameRecords),
        patchData: sanitizeJson(dm.patchData),
        spriteData: sanitizeJson(dm.spriteData),
        patchQuadVertices: sanitizeJson(dm.patchQuadVertices),
        baseVertices: sanitizeJson(dm.baseVertices),
        analysis: sanitizeJson(dm.analysis),
      },
      script: dynamicScript,
      offline: {
        frames: DYNAMIC_FRAME_COUNT,
        frameHashMismatches: dynPlayback.allFrameHashMismatches,
        patchEntriesApplied: dynPlayback.patchEntriesApplied,
        checkpoints: offlineChecks.glassJoeDynamic.softwarePlayback.checkpointResults,
        milestoneChecks: offlineChecks.glassJoeDynamic.milestoneChecks,
        decoder: offlineChecks.glassJoeDynamic.decoder,
      },
      provisional: true,
      bankComparison: dynamicComparison,
    },
    staticScreens,
    bankRoles: combinedRoles,
    bankMap,
    banksUsed,
    maxBank,
    totalFootprintBytes,
    totalDeclaredBytes,
    bsrom: {
      file: 'punchout.bsrom',
      bytes: bsromBytes,
      sha256: bsromSha,
      banksUsed,
    },
    scripts,
    offlineChecks,
    provisionalNote: 'Reference frames, hashes and goldens are provisional harness-v1 values pending external NES calibration.',
    live: { ran: false, ok: null, reason: 'not run' },
    notes: [
      'Reference harness values and goldens are provisional (harness-v1) and not externally calibrated.',
      'Banks 0..46 are the frozen Stage 3 dynamic Glass Joe playback layout, verified byte-identical to Stage 3 bank SHA-256 locks.',
      'Banks 47..' + maxBank + ' are static screens from tools/punchout/static-screens.mjs in frozen STATIC_SCREENS order.',
      'Path A: existing Bssembler opcodes only; no engine changes.',
    ],
  };

  const pkg = {
    manifest,
    banks,
    bsromText,
    dynamicScriptSource,
    dynamicData,
    staticScreens: staticRuntime,
    referenceRgbById: new Map(staticRuntime.map((s) => [s.id, s.referenceRgb])),
    dynamicReferenceRgbByFrame: dynamicData.referenceCheckpointRgb,
    dynamicComparison,
    builtAtMs: Date.now(),
  };
  return pkg;
}

// ---------------------------------------------------------------------------
// File output
// ---------------------------------------------------------------------------
export function writePunchoutPackage({ outDir = DEFAULT_OUT_DIR, pkg, writeReferencePngs = true } = {}) {
  if (!pkg || !pkg.manifest) throw new Error('writePunchoutPackage requires a package from buildPunchoutPackage');
  fs.mkdirSync(outDir, { recursive: true });
  const scriptsDir = path.join(outDir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  const bsromPath = path.join(outDir, 'punchout.bsrom');
  const manifestPath = path.join(outDir, 'punchout-manifest.json');
  fs.writeFileSync(bsromPath, pkg.bsromText, 'utf8');
  const dynamicScriptPath = path.join(scriptsDir, 'glass-joe-dynamic.bs');
  fs.writeFileSync(dynamicScriptPath, pkg.dynamicScriptSource, 'utf8');
  const staticScriptPaths = {};
  const staticScriptHashes = {};
  for (const s of pkg.staticScreens) {
    const p = path.join(scriptsDir, `static-${s.id}.bs`);
    fs.writeFileSync(p, s.scriptSource, 'utf8');
    staticScriptPaths[s.id] = p;
    staticScriptHashes[s.id] = sha256(s.scriptSource);
  }
  const referencePngPaths = {};
  let referencesDir = null;
  if (writeReferencePngs) {
    referencesDir = path.join(outDir, 'references');
    fs.mkdirSync(referencesDir, { recursive: true });
    for (const s of pkg.staticScreens) {
      const rgb = s.referenceRgb;
      if (!rgb) throw new Error(`missing reference RGB for static screen ${s.id}`);
      const png = encodePngRgba(SCREEN_W, SCREEN_H, rgbToRgba(rgb, SCREEN_W, SCREEN_H, 0));
      const p = path.join(referencesDir, `${s.id}.png`);
      fs.writeFileSync(p, png);
      referencePngPaths[s.id] = p;
    }
  }
  fs.writeFileSync(manifestPath, JSON.stringify(pkg.manifest, null, 2) + '\n', 'utf8');
  const files = [
    'punchout.bsrom',
    'punchout-manifest.json',
    'scripts/glass-joe-dynamic.bs',
    ...pkg.staticScreens.map((s) => `scripts/static-${s.id}.bs`),
    ...(writeReferencePngs ? pkg.staticScreens.map((s) => `references/${s.id}.png`) : []),
  ];
  return {
    outDir,
    bsromPath,
    manifestPath,
    dynamicScriptPath,
    staticScriptPaths,
    staticScriptHashes,
    referencePngPaths,
    referencesDir,
    files,
  };
}

// ---------------------------------------------------------------------------
// Offline checks (reported in results / verification)
// ---------------------------------------------------------------------------
export function buildOfflineChecks(pkg) {
  const checks = [];
  const push = (name, ok, detail = {}) => checks.push({ name, ok: !!ok, detail });
  const m = pkg.manifest;
  push('dynamic banks 0..46 byte-identical to frozen Stage 3 layout',
    pkg.dynamicComparison.banksByteIdenticalToStage3 === true && pkg.dynamicComparison.standaloneArtifact.byteIdentical !== false,
    {
      lockedBanksChecked: pkg.dynamicComparison.lockedBanksChecked,
      mismatchedBanks: pkg.dynamicComparison.mismatchedBanks.length,
      bsromSha256: pkg.dynamicComparison.bsrom.sha256,
      standaloneArtifact: pkg.dynamicComparison.standaloneArtifact,
    });
  push('dynamic software playback matches all 3367 frame hashes with 0 checkpoint mismatches',
    m.offlineChecks.glassJoeDynamic.ok === true
      && m.offlineChecks.glassJoeDynamic.softwarePlayback.frameHashMismatches === 0
      && m.offlineChecks.glassJoeDynamic.softwarePlayback.checkpointMismatches === 0,
    m.offlineChecks.glassJoeDynamic.softwarePlayback);
  push('static screens present in frozen order with contiguous banks from 47',
    m.staticScreens.length > 0
      && m.staticScreens.length === STATIC_SCREENS.length
      && m.staticScreens.every((s, i) => s.id === STATIC_SCREENS[i].id)
      && m.staticScreens[0].bankBase === STATIC_BANK_BASE
      && m.staticScreens.every((s, i) => i === 0 || s.bankBase === m.staticScreens[i - 1].bankBase + m.staticScreens[i - 1].bankCount)
      && m.maxBank === m.staticScreens[m.staticScreens.length - 1].bankBase + m.staticScreens[m.staticScreens.length - 1].bankCount - 1,
    { screens: m.staticScreens.map((s) => ({ id: s.id, bankBase: s.bankBase, bankCount: s.bankCount })), banksUsed: m.banksUsed, maxBank: m.maxBank });
  push('static screen offline reconstructions all 0 mismatch vs locked goldens',
    m.offlineChecks.staticScreensAllOk === true
      && m.offlineChecks.staticScreens.every((s) => s.referenceMatchesLockedGolden
        && s.softwareReconstructionMismatchedPixels === 0
        && s.assetReconstructionMismatchedPixels === 0),
    m.offlineChecks.staticScreens.map((s) => ({
      id: s.id,
      sha256: s.referenceSha256,
      software: s.softwareReconstructionMismatchedPixels,
      asset: s.assetReconstructionMismatchedPixels,
    })));
  const roleBanks = new Set(m.bankRoles.map((r) => r.bank));
  let contiguous = m.bankRoles.length === m.banksUsed;
  for (let b = 0; b < m.banksUsed; b++) if (!roleBanks.has(b)) contiguous = false;
  push('combined bank map covers 0..maxBank with no overlaps and fits 256 banks x 64 KiB',
    contiguous && m.banksUsed === m.maxBank + 1 && m.banksUsed <= MAX_BANKS
      && m.bankRoles.every((r) => r.footprintBytes <= MAX_BANK_BYTES && r.footprintBytes >= r.declaredBytes && r.declaredBytes >= 0)
      && Object.values(pkg.banks).every((b) => b.length <= MAX_BANK_BYTES),
    { banksUsed: m.banksUsed, maxBank: m.maxBank, totalFootprintBytes: m.totalFootprintBytes, totalDeclaredBytes: m.totalDeclaredBytes });
  push('combined BSROM hash and script hashes match manifest',
    m.bsrom.sha256 === sha256(Buffer.from(pkg.bsromText, 'utf8'))
      && m.bsrom.bytes === Buffer.byteLength(pkg.bsromText, 'utf8')
      && pkg.dynamicScriptSource !== ''
      && sha256(pkg.dynamicScriptSource) === m.glassJoeDynamic.script.sha256
      && pkg.staticScreens.every((s) => sha256(s.scriptSource) === m.staticScreens.find((x) => x.id === s.id).script.sha256),
    { bsrom: m.bsrom, scripts: m.scripts });
  const allOpcodes = new Set([
    ...(m.glassJoeDynamic.script.opcodes || []),
    ...m.staticScreens.flatMap((s) => s.script.opcodes || []),
  ]);
  const unknownOpcodes = [...allOpcodes].filter((op) => !EXISTING_OPCODES.has(op));
  push('generated scripts use only existing Path A opcodes',
    unknownOpcodes.length === 0,
    { opcodes: [...allOpcodes].sort(), unknownOpcodes });
  return checks;
}

// ---------------------------------------------------------------------------
// Live verification (isolated headless Chrome via shared harness)
// ---------------------------------------------------------------------------
async function setLiveScale(harness, target) {
  const result = await harness.evaluate((t) => {
    const get = () => ({
      text: document.getElementById('scale-value') ? document.getElementById('scale-value').textContent : '',
      canvasW: document.getElementById('screen').width,
      canvasH: document.getElementById('screen').height,
    });
    let cur = parseInt(document.getElementById('scale-value').textContent, 10);
    if (!Number.isFinite(cur)) cur = document.getElementById('screen').width / 256;
    let guard = 0;
    while (cur !== t && guard < 24) {
      const btn = document.getElementById(cur < t ? 'scale-up' : 'scale-down');
      if (!btn || btn.disabled) break;
      btn.click();
      cur = parseInt(document.getElementById('scale-value').textContent, 10);
      guard++;
    }
    return get();
  }, target);
  if (result.canvasW !== target * 256 || result.canvasH !== target * 256) {
    throw new Error(`scale ${target} not applied: ${JSON.stringify(result)}`);
  }
  return result;
}

function decodeLogicalBase64(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== CANVAS_SIZE * CANVAS_SIZE * 4) throw new Error(`unexpected logical canvas length ${buf.length}`);
  return buf;
}

async function waitStableCanvas(harness, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let prev = null;
  let stableCount = 0;
  for (;;) {
    const st = await harness.readState();
    if (st.run === 'RUNNING' && !st.popupHidden) {
      const b64 = await harness.readLogicalBase64();
      if (b64 === prev) stableCount++;
      else { stableCount = 0; prev = b64; }
      if (stableCount >= 2) return { b64, state: st };
    }
    if (Date.now() >= deadline) throw new Error('timed out waiting for stable running canvas');
    await sleep(80);
  }
}

async function compileAndRead(harness, source) {
  const compileError = await harness.compileSource(source);
  if (compileError) throw new Error('Bscript compile error: ' + compileError);
  const compiled = await harness.evaluate(() => {
    const bits = document.getElementById('binary-code').value.replace(/\n/g, '');
    return {
      binaryBits: bits.length,
      binaryBytes: bits.length / 8,
      asmChars: document.getElementById('bssembly-code').value.length,
      errors: document.getElementById('compiler-errors').innerText,
    };
  });
  if (compiled.errors) throw new Error('compiler-errors not empty: ' + compiled.errors);
  return compiled;
}

async function executeAndWaitStable(harness, timeoutMs = 10000) {
  await harness.evaluate(() => document.getElementById('emulate-execute').click());
  await harness.blurActive();
  await harness.waitFor(() => window.__bssHarness.state().run === 'RUNNING', { timeout: 5000, label: 'emulator running' });
  return waitStableCanvas(harness, timeoutMs);
}

async function sampleScreenFps(harness, sampleMs) {
  const started = Date.now();
  const samples = [];
  await sleep(120);
  while (Date.now() - started < sampleMs) {
    const st = await harness.readState();
    samples.push({ tMs: Date.now() - started, fps: Number(st.fps), run: st.run, cmd: st.cmd });
    await sleep(200);
  }
  const wallMs = Date.now() - started;
  const vals = samples.map((s) => s.fps).filter((n) => Number.isFinite(n) && n > 0);
  const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  return {
    sampleMs: wallMs,
    samples,
    avg: avg === null ? null : +avg.toFixed(2),
    min: vals.length ? Math.min(...vals) : null,
    max: vals.length ? Math.max(...vals) : null,
    last: samples.length ? samples[samples.length - 1].fps : null,
  };
}

export async function runLiveVerification({
  outDir = DEFAULT_OUT_DIR,
  referenceOutDir = DEFAULT_REFERENCE_OUT_DIR,
  url = DEFAULT_URL,
  scale = 1,
  pkg,
  sampleMs = DEFAULT_SAMPLE_MS,
  dynamicCheckpoints = DEFAULT_DYNAMIC_LIVE_CHECKPOINTS,
  options = {},
} = {}) {
  if (!pkg) throw new Error('runLiveVerification requires pkg');
  const bsromPath = path.join(outDir, 'punchout.bsrom');
  if (!fs.existsSync(bsromPath)) throw new Error(`combined BSROM not found at ${bsromPath}; write package first`);
  const browser = findBrowserExecutable();
  if (!browser) throw new Error('No local Chrome/Chromium/Edge executable found for live harness');
  const live = {
    schema: SCHEMA_VERIFICATION,
    version: VERSION,
    generator: GENERATOR,
    ran: false,
    ok: false,
    mode: 'live',
    scale,
    url,
    browser,
    bsrom: { file: 'punchout.bsrom', sha256: pkg.manifest.bsrom.sha256, bytes: pkg.manifest.bsrom.bytes, banksUsed: pkg.manifest.banksUsed },
    canvas: null,
    screens: [],
    staticSummary: { total: 0, matched: 0, repeatIdentical: 0, allOk: false },
    dynamic: { ran: false, ok: null, checkpoints: [] },
    consoleErrors: [],
    dialogs: [],
    activeElement: null,
    state: null,
    cleanup: null,
    files: [],
    verificationFile: null,
    error: null,
  };
  const harness = await openLiveHarness({ url });
  const profileDir = harness.userDataDir;
  let closed = false;
  try {
    await harness.backupStorage();
    await harness.loadRom(bsromPath);
    await harness.ensurePopup();
    await setLiveScale(harness, scale);
    if (!fs.existsSync(referenceOutDir)) fs.mkdirSync(referenceOutDir, { recursive: true });

    // --- Static screens ---
    for (const s of pkg.staticScreens) {
      const record = pkg.manifest.staticScreens.find((x) => x.id === s.id);
      const refRgb = s.referenceRgb;
      if (!refRgb) throw new Error(`missing reference RGB for static screen ${s.id}`);
      const compiled = await compileAndRead(harness, s.scriptSource);
      const stable = await executeAndWaitStable(harness);
      const logical1 = decodeLogicalBase64(stable.b64);
      if (logical1.length !== CANVAS_SIZE * CANVAS_SIZE * 4) throw new Error('unexpected logical canvas length');
      const cmp = compareCanvasToReference(logical1, refRgb);
      const liveHash = sha256(logical1);
      const fps = await sampleScreenFps(harness, sampleMs);
      const canvasInfo = await harness.evaluate(() => {
        const cv = document.getElementById('screen');
        return { canvasW: cv.width, canvasH: cv.height, scaleText: document.getElementById('scale-value').textContent };
      });
      if (!live.canvas) live.canvas = canvasInfo;
      // Deterministic reset repeat.
      const stable2 = await executeAndWaitStable(harness);
      const logical2 = decodeLogicalBase64(stable2.b64);
      const repeatHash = sha256(logical2);
      const cmp2 = compareCanvasToReference(logical2, refRgb);
      const repeat = {
        runs: 2,
        hash1: liveHash,
        hash2: repeatHash,
        identical: logical1.equals(logical2),
        secondMismatchedPixels: cmp2.mismatchedPixels,
        secondBottomRowsNonBlack: cmp2.bottomRowsNonBlack,
      };
      // Screenshot files.
      const screenDir = path.join(referenceOutDir, s.id);
      fs.mkdirSync(screenDir, { recursive: true });
      const refPngRel = `${s.id}/reference.png`;
      const livePngRel = `${s.id}/live.png`;
      const diffPngRel = `${s.id}/diff.png`;
      fs.writeFileSync(path.join(referenceOutDir, refPngRel), encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, makeCanvasReferenceRgba(refRgb)));
      fs.writeFileSync(path.join(referenceOutDir, livePngRel), encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, logical1));
      fs.writeFileSync(path.join(referenceOutDir, diffPngRel), encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, makeDiffRgba(refRgb, cmp.liveRgb)));
      live.files.push(refPngRel, livePngRel, diffPngRel);
      const matches = cmp.mismatchedPixels === 0 && cmp.bottomRowsNonBlack === 0;
      const fpsOk = fps.avg !== null && fps.avg >= MIN_LIVE_FPS;
      const screenOk = matches
        && repeat.identical
        && repeat.secondMismatchedPixels === 0
        && repeat.secondBottomRowsNonBlack === 0
        && compiled.errors === ''
        && fpsOk;
      live.screens.push({
        id: s.id,
        label: record.label,
        scenario: record.scenario,
        frame: record.frame,
        bankBase: record.bankBase,
        bankCount: record.bankCount,
        compiler: compiled,
        canvas: canvasInfo,
        mismatchedPixels: cmp.mismatchedPixels,
        maxChannelDelta: cmp.maxChannelDelta,
        mismatchBBox: cmp.mismatchBBox,
        bottomRowsNonBlack: cmp.bottomRowsNonBlack,
        bottomRowsExactBlack: cmp.bottomRowsExactBlack,
        topFrameSha256: cmp.topFrameSha256,
        refSha256: record.reference.sha256,
        liveCanvasSha256: cmp.liveCanvasSha256,
        liveLogicalSha256: liveHash,
        matches,
        repeat,
        fps,
        files: { reference: refPngRel, live: livePngRel, diff: diffPngRel },
        ok: screenOk,
      });
      live.staticSummary.total++;
      if (matches) live.staticSummary.matched++;
      if (repeat.identical) live.staticSummary.repeatIdentical++;
    }
    live.staticSummary.allOk = live.staticSummary.total === pkg.staticScreens.length
      && live.staticSummary.total > 0
      && live.screens.every((s) => s.ok);

    // --- Optional dynamic Glass Joe spot check on combined ROM banks 0..46 ---
    if (Array.isArray(dynamicCheckpoints) && dynamicCheckpoints.length) {
      const dyn = { ran: false, ok: null, checkpoints: [] };
      try {
        await compileAndRead(harness, pkg.dynamicScriptSource);
        await harness.blurActive();
        await harness.keyDown('H');
        await sleep(60);
        await harness.evaluate(() => document.getElementById('emulate-execute').click());
        await harness.blurActive();
        await harness.waitFor(() => window.__bssHarness.state().run === 'RUNNING', { timeout: 5000, label: 'dynamic run running' });
        for (let i = 0; i < dynamicCheckpoints.length; i++) {
          const frame = dynamicCheckpoints[i];
          await harness.waitFor(
            (f) => window.__bssHarness.readLog().includes(f),
            { args: [frame], timeout: 20000, label: `dynamic checkpoint ${frame}` }
          );
          const b64 = await harness.readLogicalBase64();
          const logical = decodeLogicalBase64(b64);
          const refRgb = pkg.dynamicReferenceRgbByFrame.get(frame);
          if (!refRgb) throw new Error(`missing dynamic reference RGB for frame ${frame}`);
          const cmp = compareCanvasToReference(logical, refRgb);
          const cp = {
            frame,
            mismatchedPixels: cmp.mismatchedPixels,
            maxChannelDelta: cmp.maxChannelDelta,
            mismatchBBox: cmp.mismatchBBox,
            bottomRowsNonBlack: cmp.bottomRowsNonBlack,
            bottomRowsExactBlack: cmp.bottomRowsExactBlack,
            topFrameSha256: cmp.topFrameSha256,
            refSha256: sha256(refRgb),
            liveCanvasSha256: cmp.liveCanvasSha256,
            matches: cmp.mismatchedPixels === 0 && cmp.bottomRowsNonBlack === 0,
            files: null,
          };
          // Save live/diff PNGs as evidence for dynamic spot checks.
          const dynDir = path.join(referenceOutDir, 'dynamic');
          fs.mkdirSync(dynDir, { recursive: true });
          const tag = String(frame).padStart(4, '0');
          const liveRel = `dynamic/frame-${tag}-live.png`;
          const diffRel = `dynamic/frame-${tag}-diff.png`;
          fs.writeFileSync(path.join(referenceOutDir, liveRel), encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, logical));
          fs.writeFileSync(path.join(referenceOutDir, diffRel), encodePngRgba(CANVAS_SIZE, CANVAS_SIZE, makeDiffRgba(refRgb, cmp.liveRgb)));
          cp.files = { live: liveRel, diff: diffRel };
          live.files.push(liveRel, diffRel);
          dyn.checkpoints.push(cp);
          if (i < dynamicCheckpoints.length - 1) {
            await harness.keyDown('Space');
            await sleep(70);
            await harness.keyUp('Space');
          }
        }
        await harness.keyUp('H');
        await sleep(60);
        dyn.ran = true;
        dyn.ok = dyn.checkpoints.length === dynamicCheckpoints.length && dyn.checkpoints.every((c) => c.matches);
      } catch (err) {
        dyn.error = String(err && err.message ? err.message : err);
        dyn.ran = true;
        dyn.ok = false;
        try { await harness.keyUp('H'); } catch (_) {}
        try { await harness.keyUp('Space'); } catch (_) {}
      }
      try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
      live.dynamic = dyn;
    }

    live.state = await harness.readState();
    live.activeElement = await harness.blurActive();
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
    live.consoleErrors = harness.consoleErrors.map((m) => ({ kind: m.kind, type: m.type || null, text: m.text }));
    live.dialogs = harness.dialogs.map((d) => ({ type: d.type, message: d.message }));
    const dynamicOk = !live.dynamic.ran || live.dynamic.ok === true;
    live.ok = live.staticSummary.allOk
      && live.staticSummary.total === pkg.staticScreens.length
      && live.staticSummary.matched === live.staticSummary.total
      && live.screens.every((s) => s.repeat.identical && s.compiler.errors === '')
      && live.consoleErrors.length === 0
      && live.dialogs.length === 0
      && dynamicOk;
    live.ran = true;

    // Release keys/storage and close the isolated browser before recording
    // cleanup state and writing verification evidence.
    try { await harness.keyUp('H'); } catch (_) {}
    try { await harness.keyUp('Space'); } catch (_) {}
    try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
    try { await harness.restoreStorage(); } catch (_) {}
    try { await harness.close(); closed = true; } catch (_) {}
    live.cleanup = { profileDirRemoved: !fs.existsSync(profileDir), browserClosed: closed };
    live.ok = live.ok && live.cleanup.profileDirRemoved && live.cleanup.browserClosed;

    // Write verification.json and embed live summary in manifest.
    live.verificationFile = 'verification.json';
    const embedded = buildEmbeddedLiveSummary(live);
    pkg.manifest.live = embedded;
    const verificationPath = path.join(referenceOutDir, 'verification.json');
    fs.writeFileSync(verificationPath, JSON.stringify(live, null, 2) + '\n', 'utf8');
    // Rewrite package manifest with the embedded live summary.
    const manifestPath = path.join(outDir, 'punchout-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(pkg.manifest, null, 2) + '\n', 'utf8');
    return { live, embedded, verificationPath };
  } finally {
    if (!closed) {
      try { await harness.keyUp('H'); } catch (_) {}
      try { await harness.keyUp('Space'); } catch (_) {}
      try { await harness.evaluate(() => { const b = document.getElementById('emulate-stop'); if (b) b.click(); }); } catch (_) {}
      try { await harness.restoreStorage(); } catch (_) {}
      try { await harness.close(); closed = true; } catch (_) {}
    }
    live.cleanup = { profileDirRemoved: !fs.existsSync(profileDir), browserClosed: closed };
  }
}

export function buildEmbeddedLiveSummary(live) {
  return {
    ran: !!live.ran,
    ok: !!live.ok,
    scale: live.scale,
    url: live.url,
    browser: live.browser,
    bsrom: live.bsrom,
    staticSummary: live.staticSummary,
    screens: (live.screens || []).map((s) => ({
      id: s.id,
      mismatchedPixels: s.mismatchedPixels,
      maxChannelDelta: s.maxChannelDelta,
      bottomRowsNonBlack: s.bottomRowsNonBlack,
      matches: s.matches,
      topFrameSha256: s.topFrameSha256,
      refSha256: s.refSha256,
      repeat: s.repeat ? { identical: s.repeat.identical, secondMismatchedPixels: s.repeat.secondMismatchedPixels, secondBottomRowsNonBlack: s.repeat.secondBottomRowsNonBlack } : null,
      fpsAvg: s.fps ? s.fps.avg : null,
      fpsMin: s.fps ? s.fps.min : null,
      fpsMax: s.fps ? s.fps.max : null,
      compilerErrors: s.compiler ? s.compiler.errors : null,
      binaryBytes: s.compiler ? s.compiler.binaryBytes : null,
      files: s.files,
      ok: s.ok,
    })),
    dynamic: {
      ran: live.dynamic.ran,
      ok: live.dynamic.ok,
      checkpoints: (live.dynamic.checkpoints || []).map((c) => ({
        frame: c.frame,
        mismatchedPixels: c.mismatchedPixels,
        bottomRowsNonBlack: c.bottomRowsNonBlack,
        matches: c.matches,
        topFrameSha256: c.topFrameSha256,
        refSha256: c.refSha256,
      })),
      error: live.dynamic.error || null,
    },
    consoleErrors: live.consoleErrors.length,
    dialogs: live.dialogs.length,
    cleanup: live.cleanup,
    verificationFile: live.verificationFile,
  };
}

// ---------------------------------------------------------------------------
// Results assembly
// ---------------------------------------------------------------------------
export function buildResults({ pkg, written, options, liveEmbedded = null, startedAt, finishedAt = null, status = null }) {
  const m = pkg.manifest;
  const checks = buildOfflineChecks(pkg);
  const offlineOk = checks.every((c) => c.ok);
  let effectiveLive;
  if (liveEmbedded && liveEmbedded.ran) effectiveLive = liveEmbedded;
  else if (m.live && m.live.ran) effectiveLive = m.live;
  else effectiveLive = { ran: false, ok: null, reason: options.assetsOnly ? '--assets-only' : options.noLive ? '--no-live' : 'not run' };
  let computedStatus = status;
  if (!computedStatus) {
    if (!offlineOk) computedStatus = 'failed-checks';
    else if (effectiveLive.ran) computedStatus = effectiveLive.ok ? 'ok' : 'failed-checks';
    else computedStatus = options.assetsOnly ? 'assets-only' : options.noLive ? 'no-live' : (options.live ? 'failed-checks' : 'assets-only');
  }
  const scriptFiles = written ? written.files : [];
  return {
    schema: SCHEMA_RESULTS,
    version: VERSION,
    generator: GENERATOR,
    startedAt,
    finishedAt,
    status: computedStatus,
    mode: effectiveLive.ran ? 'live' : (options.assetsOnly ? 'assets-only' : options.noLive ? 'no-live' : 'assets-only'),
    rom: m.rom,
    assets: {
      outDir: written ? path.relative(ROOT, written.outDir) : null,
      bsrom: m.bsrom,
      manifest: { file: 'punchout-manifest.json' },
      scripts: m.scripts,
      banksUsed: m.banksUsed,
      maxBank: m.maxBank,
      totalFootprintBytes: m.totalFootprintBytes,
      totalDeclaredBytes: m.totalDeclaredBytes,
      staticScreens: m.staticScreens.map((s) => ({
        id: s.id,
        label: s.label,
        scenario: s.scenario,
        frame: s.frame,
        bankBase: s.bankBase,
        bankCount: s.bankCount,
        reference: s.reference,
        script: { file: s.script.file, bytes: s.script.bytes, lines: s.script.lines, sha256: s.script.sha256 },
        drawPlan: { totalCalls: s.drawPlan.totalCalls, totalTriangles: s.drawPlan.totalTriangles, totalQuads: s.drawPlan.totalQuads },
      })),
      files: scriptFiles,
    },
    offline: m.offlineChecks,
    live: effectiveLive,
    checks,
    reproduction: [
      'node tools/punchout/import-punchout.mjs (full offline + live verification)',
      'node tools/punchout/import-punchout.mjs --assets-only',
      'node tests/punchout-import-test.mjs',
    ],
    notes: m.notes,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
export function parseArgs(argv) {
  const opts = {
    out: DEFAULT_OUT_DIR,
    outExplicit: false,
    url: DEFAULT_URL,
    scale: 1,
    assetsOnly: false,
    noLive: false,
    live: false,
    sampleMs: DEFAULT_SAMPLE_MS,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} requires a value`);
      return argv[++i];
    };
    if (a === '--out') { opts.out = path.resolve(need()); opts.outExplicit = true; }
    else if (a === '--url') opts.url = need();
    else if (a === '--scale') {
      const v = Number(need());
      if (!Number.isInteger(v) || v < 1 || v > 8) throw new Error('--scale must be an integer 1..8');
      opts.scale = v;
    } else if (a === '--assets-only') opts.assetsOnly = true;
    else if (a === '--no-live') opts.noLive = true;
    else if (a === '--live') opts.live = true;
    else if (a === '--sample-ms') {
      const v = Number(need());
      if (!Number.isFinite(v) || v <= 0) throw new Error('--sample-ms must be a positive number');
      opts.sampleMs = v;
    } else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error('Unknown argument: ' + a);
  }
  return opts;
}

const HELP = `Punch-Out Stage 4 production importer (Path A combined BSROM + static screens)

Usage:
  node tools/punchout/import-punchout.mjs [options]

Options:
  --out DIR        Output directory (default: punchout-assets/import)
  --assets-only    Offline build only: write assets/manifest/references; no Chrome
  --no-live        Same as --assets-only
  --live           Explicitly run live verification (default unless skipped)
  --url URL        Bssembler page URL for live harness (default: ${DEFAULT_URL})
  --scale N        Canvas scale 1..8 for live verification (default: 1)
  --sample-ms N    Per-screen live FPS sampling window in ms (default: ${DEFAULT_SAMPLE_MS})
  --json           Print the full results JSON to stdout
  --help, -h       Show this help

Outputs under --out: punchout.bsrom, punchout-manifest.json,
scripts/glass-joe-dynamic.bs, scripts/static-<id>.bs, references/<id>.png
and results.json. Live runs also write screenshots + verification.json under
punchout-assets/reference/stage4/ and embed the live summary in the manifest.

Banks 0..46 are the frozen Stage 3 dynamic Glass Joe layout (byte-identical);
banks 47..N are static screens in frozen STATIC_SCREENS order.
`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const wantLive = !(opts.assetsOnly || opts.noLive);
  if (opts.live) {
    opts.assetsOnly = false;
    opts.noLive = false;
  }
  const doLive = opts.live || wantLive;
  const startedAt = new Date().toISOString();
  let exitCode = 0;
  let results = null;
  try {
    const rom = loadRom();
    const pkg = buildPunchoutPackage({ rom });
    const written = writePunchoutPackage({ outDir: opts.out, pkg, writeReferencePngs: true });
    const m = pkg.manifest;
    console.log(`punchout import: banks=${m.banksUsed}/${MAX_BANKS} maxBank=${m.maxBank} footprint=${m.totalFootprintBytes} B declared=${m.totalDeclaredBytes} B bsrom=${m.bsrom.bytes} B sha256=${m.bsrom.sha256}`);
    console.log(`dynamic: Glass Joe ${m.glassJoeDynamic.window.start}..${m.glassJoeDynamic.window.end} (${m.glassJoeDynamic.frameCount} frames), banks 0..${DYNAMIC_BANK_COUNT - 1} byteIdenticalToStage3=${pkg.dynamicComparison.banksByteIdenticalToStage3}, script sha256=${m.glassJoeDynamic.script.sha256}`);
    for (const s of m.staticScreens) {
      console.log(`static ${s.id}: banks ${s.bankBase}..${s.bankRange.end} (${s.bankCount}), ref sha256=${s.reference.sha256.slice(0, 16)}.., offline=${s.offline.softwareReconstruction.mismatchedPixels}/${s.offline.assetReconstruction.mismatchedPixels}, calls=${s.drawPlan.totalCalls} tris=${s.drawPlan.totalTriangles} script=${s.script.bytes} B`);
    }
    console.log(`wrote ${path.relative(ROOT, written.bsromPath)} + manifest + ${m.scripts.count} scripts${written.files.some((f) => f.startsWith('references/')) ? ' + ' + m.staticScreens.length + ' reference PNGs' : ''}`);
    results = buildResults({ pkg, written, options: opts, liveEmbedded: null, startedAt });
    if (doLive) {
      try {
        const liveOut = await runLiveVerification({
          outDir: opts.out,
          referenceOutDir: DEFAULT_REFERENCE_OUT_DIR,
          url: opts.url,
          scale: opts.scale,
          pkg,
          sampleMs: opts.sampleMs,
        });
        const live = liveOut.live;
        results = buildResults({ pkg, written, options: opts, liveEmbedded: liveOut.embedded, startedAt, status: live.ok ? 'ok' : 'failed-checks' });
        results.live = liveOut.embedded;
        results.live.fullVerification = path.relative(ROOT, liveOut.verificationPath);
        for (const s of live.screens) {
          console.log(`live ${s.id}: mismatch=${s.mismatchedPixels} bottomBad=${s.bottomRowsNonBlack} repeat=${s.repeat.identical} fps=${s.fps.avg} (${s.fps.min}-${s.fps.max}) ok=${s.ok}`);
          if (!s.ok) exitCode = 1;
        }
        if (live.dynamic.ran) {
          console.log(`live dynamic: checkpoints=${live.dynamic.checkpoints.filter((c) => c.matches).length}/${live.dynamic.checkpoints.length} ok=${live.dynamic.ok}${live.dynamic.error ? ' error=' + live.dynamic.error : ''}`);
          if (!live.dynamic.ok) exitCode = 1;
        }
        console.log(`live summary: ok=${live.ok} static=${live.staticSummary.matched}/${live.staticSummary.total} repeat=${live.staticSummary.repeatIdentical}/${live.staticSummary.total} consoleErrors=${live.consoleErrors.length} dialogs=${live.dialogs.length} cleanup=${JSON.stringify(live.cleanup)}`);
        console.log(`wrote ${path.relative(ROOT, liveOut.verificationPath)}`);
        if (!live.ok) exitCode = 1;
      } catch (err) {
        results.status = 'blocked';
        results.error = String(err && err.message ? err.message : err);
        console.error('LIVE BLOCKED/FAILED: ' + results.error);
        exitCode = 2;
      }
    } else {
      console.log(`offline only (${opts.assetsOnly ? '--assets-only' : '--no-live'}): skipped live Chrome verification`);
    }
    if (results.status !== 'blocked') {
      const offlineChecks = buildOfflineChecks(pkg);
      if (!offlineChecks.every((c) => c.ok)) { results.status = 'failed-checks'; exitCode = exitCode || 1; }
    }
    results.finishedAt = new Date().toISOString();
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    exitCode = 1;
  }
  if (results) {
    fs.mkdirSync(opts.out, { recursive: true });
    // Refresh manifest hash/bytes now that the final manifest (possibly with embedded live summary) is on disk.
    const manifestBuf = fs.readFileSync(path.join(opts.out, 'punchout-manifest.json'));
    results.assets.manifest = { file: 'punchout-manifest.json', bytes: manifestBuf.length, sha256: sha256(manifestBuf) };
    const resultsPath = path.join(opts.out, 'results.json');
    fs.writeFileSync(resultsPath, JSON.stringify(results, null, 2) + '\n', 'utf8');
    console.log(`wrote ${path.relative(ROOT, resultsPath)} (status ${results.status})`);
    if (opts.json) console.log(JSON.stringify(results, null, 2));
  }
  process.exitCode = exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}
