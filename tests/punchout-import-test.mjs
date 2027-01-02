#!/usr/bin/env node
// Standalone headless test for the Punch-Out Stage 4 production importer.
// Node built-ins only; does NOT launch Chrome or require the live server
// (live verification is exercised separately through the importer CLI).
//
//   node tests/punchout-import-test.mjs
//
// Covers the combined package build from the real ROM: manifest schema/fields,
// deterministic repeat (in-process build vs CLI --assets-only), bank allocation
// (0..46 frozen Stage 3 dynamic Glass Joe banks unchanged, static screens
// contiguous from bank 47, no overlaps, <= 65536 B/bank, <= 256 banks), BSROM
// parse roundtrip, static screen offline reconstructions + locked reference
// SHA-256 goldens, generated script contents/opcodes (headless compiler check),
// written file hashes, reference PNGs, and CLI help/bad-arg behavior.
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadRom } from '../tools/punchout/rom.mjs';
import { parsePng, decodePngRgba } from '../tools/punchout/png.mjs';
import { parseBsrom, makeBsrom } from '../tools/punchout/title-prototype.mjs';
import { reconstructStaticScreen } from '../tools/punchout/static-screens.mjs';
import { DEFAULT_CHECKPOINTS, DEFAULT_START, DEFAULT_END } from '../tools/punchout/glass-joe-dynamic.mjs';
import {
  SCHEMA_MANIFEST,
  SCHEMA_RESULTS,
  VERSION,
  GENERATOR,
  DEFAULT_OUT_DIR,
  DYNAMIC_BANK_COUNT,
  STATIC_BANK_BASE,
  MAX_BANKS,
  MAX_BANK_BYTES,
  SCREEN_W,
  SCREEN_H,
  STAGE3_FROZEN,
  STATIC_SCREEN_GOLDENS,
  EXISTING_OPCODES,
  buildPunchoutPackage,
  writePunchoutPackage,
  buildOfflineChecks,
  parseArgs,
} from '../tools/punchout/import-punchout.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'tools', 'punchout', 'import-punchout.mjs');
const requireCjs = createRequire(import.meta.url);

const SCREEN_ORDER = ['opening_card', 'title', 'ring_quote', 'profile_card', 'arena_intro', 'fight_arena', 'loss_screen'];

let checks = 0;
const failures = [];
function ok(cond, msg) {
  checks++;
  if (!cond) failures.push(msg);
}
function eq(actual, expected, msg) {
  checks++;
  if (actual !== expected) failures.push(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function eqJson(actual, expected, msg) {
  eq(JSON.stringify(actual), JSON.stringify(expected), msg);
}
function section(name) { console.log(`-- ${name}`); }
function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function declaredBytes(buf) {
  let last = buf.length - 1;
  while (last >= 0 && buf[last] === 0) last--;
  return last + 1;
}

async function compileBscript(compiler, source, label) {
  let result = null;
  let error = null;
  try {
    result = await compiler.assembleBscript(source);
  } catch (err) {
    error = err;
  }
  ok(!error, `${label}: headless Bscript compile throws no error${error ? ' (' + error.message + ')' : ''}`);
  ok(!!result && result.bytes && result.bytes.length > 0, `${label}: headless Bscript compile produces non-empty binary`);
  ok(!!result && typeof result.bits === 'string' && result.bits.replace(/\n/g, '').length === result.bytes.length * 8,
    `${label}: compiled bit length matches byte length`);
  return result;
}

async function main() {
  const started = Date.now();
  const rom = loadRom();
  let tmpDir = null;
  try {
    const compiler = requireCjs('../soundEditor/sound-core.js');
    ok(typeof compiler.assembleBscript === 'function', 'headless Bscript compiler available');

    section('real-ROM combined package build');
    const pkg = buildPunchoutPackage({ rom });
    const m = pkg.manifest;
    eq(m.schema, SCHEMA_MANIFEST, 'manifest schema');
    eq(m.version, VERSION, 'manifest version');
    eq(m.generator, GENERATOR, 'manifest generator');
    eq(m.provisional, true, 'manifest marked provisional');
    eq(m.rom.sha256, rom.sha256, 'manifest records frozen ROM SHA-256');
    eq(m.rom.mapper, 9, 'manifest records mapper 9 (MMC2)');
    eq(m.layout.path, 'A', 'frozen layout path A');
    eq(m.layout.existingOpcodesOnly, true, 'layout existing opcodes only');
    eqJson(m.layout.engineChangesRequired, [], 'layout requires no engine changes');
    eq(m.layout.gateDocument, 'MD/game/PUNCHOUT_STAGE3_GATE.md', 'layout references Stage 3 gate doc');
    eq(m.layout.stage3Constants.dynamicBsromSha256, STAGE3_FROZEN.bsromSha256, 'layout references frozen Stage 3 BSROM hash');
    eq(m.layout.stage3Constants.dynamicBankCount, 47, 'layout references 47 frozen dynamic banks');
    eq(m.layout.bankAllocation.dynamic.start, 0, 'dynamic bank allocation start 0');
    eq(m.layout.bankAllocation.dynamic.end, 46, 'dynamic bank allocation end 46');
    eq(m.layout.bankAllocation.dynamic.count, 47, 'dynamic bank allocation count 47');
    eq(m.layout.bankAllocation.static.start, STATIC_BANK_BASE, 'static bank allocation starts at 47');
    eqJson(m.layout.staticScreenOrder, SCREEN_ORDER, 'static screen order frozen');
    ok(m.provisionalNote.includes('provisional'), 'provisional note present');
    eq(m.live.ran, false, 'offline build manifest live.ran false');

    section('dynamic Glass Joe banks (0..46) match frozen Stage 3 layout');
    const dyn = m.glassJoeDynamic;
    eq(dyn.window.start, DEFAULT_START, 'dynamic window start 2034');
    eq(dyn.window.end, DEFAULT_END, 'dynamic window end 5400');
    eq(dyn.window.frameCount, 3367, 'dynamic frame count 3367');
    eq(dyn.frameCount, 3367, 'dynamic manifest frameCount 3367');
    eqJson(dyn.bankRange, { start: 0, end: 46, count: 47 }, 'dynamic bank range 0..46');
    eq(dyn.checkpoints.length, 31, '31 dynamic checkpoints');
    eqJson(dyn.checkpoints.map((c) => c.frame), DEFAULT_CHECKPOINTS.slice().sort((a, b) => a - b), 'dynamic checkpoint frames match default list');
    eq(dyn.bankRoles.length, 47, 'dynamic bank roles length 47');
    eq(dyn.script.file, 'scripts/glass-joe-dynamic.bs', 'dynamic script file path');
    eq(dyn.script.sha256, STAGE3_FROZEN.scriptSha256, 'dynamic script SHA matches Stage 3 frozen hash');
    eq(dyn.script.bytes, STAGE3_FROZEN.scriptBytes, 'dynamic script bytes match Stage 3');
    eq(dyn.script.lines, STAGE3_FROZEN.scriptLines, 'dynamic script lines match Stage 3');
    eq(dyn.provisional, true, 'dynamic block provisional');
    eq(dyn.offline.frames, 3367, 'dynamic offline frames 3367');
    eq(dyn.offline.frameHashMismatches, 0, 'dynamic offline frame hash mismatches 0');
    eq(dyn.offline.patchEntriesApplied, 29133, 'dynamic offline patch entries applied 29133');
    eq(dyn.offline.checkpoints.length, 31, 'dynamic offline checkpoint results 31');
    eq(dyn.offline.checkpoints.filter((c) => !c.matches || c.mismatchedPixels !== 0 || c.bottomRowsNonBlack !== 0).length, 0,
      'dynamic offline checkpoints all 0 mismatch / 0 bottom bad');
    ok(dyn.offline.milestoneChecks.length === 8 && dyn.offline.milestoneChecks.every((c) => c.ok), 'dynamic locked milestones all match');
    eq(dyn.bankComparison.banksByteIdenticalToStage3, true, 'dynamic banks byte-identical to Stage 3');
    eq(dyn.bankComparison.lockedBanksChecked, 47, 'locked dynamic banks checked 47');
    eq(dyn.bankComparison.mismatchedBanks.length, 0, 'no mismatched dynamic banks');
    eq(dyn.bankComparison.bsrom.sha256, STAGE3_FROZEN.bsromSha256, 'dynamic standalone BSROM sha matches Stage 3 gate');
    eq(dyn.bankComparison.bsrom.matches, true, 'dynamic standalone BSROM metadata matches');
    eq(dyn.bankComparison.standaloneArtifact.byteIdentical !== false, true, 'standalone Stage 3 artifact comparison not contradictory');
    for (let i = 0; i < 47; i++) {
      const role = dyn.bankRoles.find((r) => r.bank === i);
      ok(!!role, `dynamic bank role for bank ${i} present`);
      if (!role) continue;
      const buf = pkg.banks[i];
      ok(!!buf, `dynamic bank ${i} present in combined banks`);
      const decl = declaredBytes(buf);
      eq(role.sha256, STAGE3_FROZEN.bankSha256[i], `dynamic bank ${i} role sha matches frozen lock`);
      eq(role.sha256, sha256(buf.subarray(0, decl)), `dynamic bank ${i} role sha matches actual bank bytes`);
      eq(role.declaredBytes, decl, `dynamic bank ${i} declared bytes match`);
      eq(role.footprintBytes, buf.length, `dynamic bank ${i} footprint matches`);
      ok(buf.length <= MAX_BANK_BYTES, `dynamic bank ${i} fits 64 KiB`);
    }
    eq(dyn.bankRoles[0].sha256, 'abe6d46aefe626cb1cf790098e66f9a534905b3d3aaccd6d1feef4fab02fc44a', 'bank 0 frame-records sha matches gate constant');
    eq(sha256(pkg.banks[0].subarray(0, declaredBytes(pkg.banks[0]))), 'abe6d46aefe626cb1cf790098e66f9a534905b3d3aaccd6d1feef4fab02fc44a', 'combined package bank 0 bytes sha matches gate constant');
    eq(m.bankRoles[0].sha256, 'abe6d46aefe626cb1cf790098e66f9a534905b3d3aaccd6d1feef4fab02fc44a', 'bank 0 frame-records sha');
    eq(m.bankRoles[1].sha256, '23379afff270600377f1d50c349b1788c218610a7ce4cb54d4c7d32e6c2f4042', 'bank 1 bg-atlas-base sha');

    // Standalone Stage 3 artifacts on disk (if generated) must match byte-for-byte.
    const standaloneBsromPath = path.join(ROOT, 'punchout-assets', 'proto', 'glass-joe-dynamic', 'glass-joe-dynamic.bsrom');
    const standaloneManifestPath = path.join(ROOT, 'punchout-assets', 'proto', 'glass-joe-dynamic', 'manifest.json');
    if (fs.existsSync(standaloneBsromPath)) {
      const standaloneParsed = parseBsrom(fs.readFileSync(standaloneBsromPath, 'utf8'));
      eq(Object.keys(standaloneParsed).length, 47, 'standalone Stage 3 BSROM has 47 banks');
      let identical = true;
      for (let b = 0; b < 47; b++) {
        const decl = declaredBytes(pkg.banks[b]);
        if (!standaloneParsed[b] || !standaloneParsed[b].equals(pkg.banks[b].subarray(0, decl))) { identical = false; break; }
      }
      eq(identical, true, 'combined package banks 0..46 byte-identical to standalone Stage 3 glass-joe-dynamic.bsrom');
      if (fs.existsSync(standaloneManifestPath)) {
        const sm = JSON.parse(fs.readFileSync(standaloneManifestPath, 'utf8'));
        eqJson(dyn.bankRoles, sm.banks.roles, 'dynamic bank roles equal standalone Stage 3 manifest.banks.roles');
        eqJson(m.glassJoeDynamic.checkpoints.map((c) => c.frame), sm.checkpoints.map((c) => c.frame), 'dynamic checkpoints match standalone Stage 3 frames');
      }
    }

    section('static screens, bank map, and contiguous allocation');
    eq(m.staticScreens.length, 7, '7 static screens');
    eqJson(m.staticScreens.map((s) => s.id), SCREEN_ORDER, 'static screens in frozen order');
    let expectedBase = STATIC_BANK_BASE;
    for (const s of m.staticScreens) {
      const g = STATIC_SCREEN_GOLDENS[s.id];
      ok(!!g, `golden exists for ${s.id}`);
      ok(typeof s.label === 'string' && s.label.length > 0, `${s.id}: label is a non-empty string`);
      eq(s.scenario, g.scenario, `${s.id}: scenario matches golden`);
      eq(s.frame, g.frame, `${s.id}: frame matches golden`);
      eq(s.bankBase, expectedBase, `${s.id}: bankBase contiguous from ${expectedBase}`);
      ok(Number.isInteger(s.bankCount) && s.bankCount > 0, `${s.id}: bankCount positive`);
      eq(s.bankRange.count, s.bankCount, `${s.id}: bankRange count`);
      eq(s.bankRange.start, s.bankBase, `${s.id}: bankRange start`);
      eq(s.bankRange.end, s.bankBase + s.bankCount - 1, `${s.id}: bankRange end`);
      expectedBase = s.bankBase + s.bankCount;
      eq(s.reference.width, SCREEN_W, `${s.id}: reference width 256`);
      eq(s.reference.height, SCREEN_H, `${s.id}: reference height 240`);
      eq(s.reference.sha256, g.sha256, `${s.id}: reference SHA matches locked golden`);
      eq(s.reference.referenceMatchesLockedGolden, true, `${s.id}: referenceMatchesLockedGolden true`);
      ok(Number.isInteger(s.reference.nonBlankPixels) && s.reference.nonBlankPixels > 0, `${s.id}: nonBlankPixels positive`);
      eq(s.bankRoles.length, s.bankCount, `${s.id}: bankRoles length equals bankCount`);
      const localSeen = new Set();
      for (const r of s.bankRoles) {
        ok(r.localBank >= 0 && r.localBank < s.bankCount, `${s.id}: localBank ${r.localBank} in range`);
        eq(r.bank, s.bankBase + r.localBank, `${s.id}: role bank remapped from localBank ${r.localBank}`);
        ok(r.bank >= s.bankBase && r.bank < s.bankBase + s.bankCount, `${s.id}: absolute bank ${r.bank} inside screen range`);
        localSeen.add(r.localBank);
        ok(r.footprintBytes <= MAX_BANK_BYTES && r.declaredBytes <= r.footprintBytes && r.declaredBytes >= 0, `${s.id}: bank ${r.bank} sizes fit 64 KiB`);
        const buf = pkg.banks[r.bank];
        ok(!!buf, `${s.id}: remapped bank ${r.bank} exists`);
        if (buf) {
          eq(r.sha256, sha256(buf.subarray(0, declaredBytes(buf))), `${s.id}: bank ${r.bank} sha matches combined bank bytes`);
          eq(r.declaredBytes, declaredBytes(buf), `${s.id}: bank ${r.bank} declared bytes match`);
        }
      }
      eq(localSeen.size, s.bankCount, `${s.id}: all local banks 0..${s.bankCount - 1} have roles`);
      eq(s.offline.softwareReconstruction.mismatchedPixels, 0, `${s.id}: offline software reconstruction 0 mismatches`);
      eq(s.offline.assetReconstruction.mismatchedPixels, 0, `${s.id}: offline asset reconstruction 0 mismatches`);
      ok(!!s.offline.decoder, `${s.id}: decoder summary present`);
      ok(s.blocks && typeof s.blocks === 'object', `${s.id}: blocks metadata present`);
      for (const key of ['bgAtlas', 'spriteAtlas', 'base', 'patch']) ok(s.blocks[key] !== undefined, `${s.id}: blocks.${key} metadata present`);
      ok(Array.isArray(s.drawPlan.calls) && s.drawPlan.calls.length > 0, `${s.id}: drawPlan calls present`);
      eq(s.drawPlan.totalCalls, s.drawPlan.calls.length, `${s.id}: drawPlan totalCalls matches calls length`);
      eq(s.drawPlan.totalTriangles, s.drawPlan.calls.reduce((a, c) => a + (c.triCount || 0), 0), `${s.id}: drawPlan totalTriangles sum`);
      eq(s.drawPlan.totalQuads, s.drawPlan.calls.reduce((a, c) => a + (c.quadCount || 0), 0), `${s.id}: drawPlan totalQuads sum`);
      ok(typeof s.drawPlan.ramHeightRows === 'number' && s.drawPlan.ramHeightRows > 0, `${s.id}: drawPlan ramHeightRows present`);
      ok(typeof s.drawPlan.ramEnd === 'number' && s.drawPlan.ramEnd > 0, `${s.id}: drawPlan ramEnd present`);
      for (const c of s.drawPlan.calls) {
        ok(Number.isInteger(c.bank), `${s.id}: draw call order ${c.order} has remapped bank`);
        ok(c.bank === s.bankBase + c.localBank, `${s.id}: draw call order ${c.order} bank remapped from localBank ${c.localBank}`);
        ok(c.bank >= s.bankBase && c.bank < s.bankBase + s.bankCount, `${s.id}: draw call bank inside screen range`);
        if (c.localVertexBank !== undefined) {
          eq(c.vertexBank, s.bankBase + c.localVertexBank, `${s.id}: draw call order ${c.order} vertexBank remapped from localVertexBank`);
        }
        ok(c.triCount > 0 && c.triCount <= 255 && c.triCount % 2 === 0 && c.quadCount * 2 === c.triCount, `${s.id}: draw call order ${c.order} triCount ${c.triCount} valid for TEXPOLY`);
      }
      eq(s.script.file, `scripts/static-${s.id}.bs`, `${s.id}: script file path`);
      eq(s.script.sha256, sha256(pkg.staticScreens.find((x) => x.id === s.id).scriptSource), `${s.id}: script sha matches generated source`);
    }
    eq(expectedBase, m.banksUsed, 'static banks end at banksUsed');
    eq(m.maxBank, m.banksUsed - 1, 'maxBank is banksUsed - 1');
    ok(m.banksUsed <= MAX_BANKS, 'total banks <= 256');
    eq(m.bankRoles.length, m.banksUsed, 'combined bankRoles covers every used bank');
    eqJson(m.bankRoles.map((r) => r.bank), Array.from({ length: m.banksUsed }, (_, i) => i), 'combined bankRoles contiguous 0..maxBank');
    eqJson(m.bankMap.map((r) => r.bank), Array.from({ length: m.banksUsed }, (_, i) => i), 'bankMap contiguous 0..maxBank');
    eq(m.totalFootprintBytes, m.bankRoles.reduce((a, r) => a + r.footprintBytes, 0), 'totalFootprintBytes equals role sum');
    eq(m.totalDeclaredBytes, m.bankRoles.reduce((a, r) => a + r.declaredBytes, 0), 'totalDeclaredBytes equals role sum');
    ok(m.totalFootprintBytes > 1895552, 'combined footprint includes frozen dynamic banks + static banks');
    for (let b = 0; b < m.banksUsed; b++) {
      ok(pkg.banks[b] && pkg.banks[b].length <= MAX_BANK_BYTES, `combined bank ${b} exists and <= 64 KiB`);
    }
    eq(m.offlineChecks.allOk, true, 'manifest offline checks all ok');
    eq(m.offlineChecks.staticScreensAllOk, true, 'manifest static screens offline all ok');
    eqJson(m.offlineChecks.staticScreens.map((s) => s.id), SCREEN_ORDER, 'offline check static summary in order');
    eq(m.scripts.count, 8, 'scripts summary count 8 (dynamic + 7 static)');
    eq(m.scripts.staticScreens.length, 7, 'scripts summary static list length 7');
    eq(m.bsrom.file, 'punchout.bsrom', 'BSROM file name');
    eq(m.bsrom.sha256, sha256(Buffer.from(pkg.bsromText, 'utf8')), 'BSROM sha matches text');
    eq(m.bsrom.bytes, Buffer.byteLength(pkg.bsromText, 'utf8'), 'BSROM bytes match text');
    eq(m.bsrom.banksUsed, m.banksUsed, 'BSROM banksUsed matches manifest');

    section('combined BSROM parse roundtrip');
    ok(pkg.bsromText.startsWith('BSROM 1\n'), 'BSROM starts with BSROM 1');
    const parsed = parseBsrom(pkg.bsromText);
    eq(Object.keys(parsed).length, m.banksUsed, 'parsed BSROM bank count equals banksUsed');
    let parsedBanksOk = true;
    for (let b = 0; b < m.banksUsed; b++) {
      const decl = declaredBytes(pkg.banks[b]);
      const p = parsed[b];
      if (!p || p.length !== decl || !p.equals(pkg.banks[b].subarray(0, decl))) { parsedBanksOk = false; break; }
      if (p.length > MAX_BANK_BYTES) { parsedBanksOk = false; break; }
    }
    eq(parsedBanksOk, true, 'parsed BSROM banks equal declared combined package banks');
    eq(makeBsrom(parsed), pkg.bsromText, 're-serialized parsed BSROM equals original combined BSROM text');
    // Stage 3 dynamic banks from parsed BSROM remain byte-identical.
    let parsedDynOk = true;
    for (let b = 0; b < 47; b++) {
      const decl = declaredBytes(pkg.banks[b]);
      if (!parsed[b].equals(pkg.banks[b].subarray(0, decl))) { parsedDynOk = false; break; }
    }
    eq(parsedDynOk, true, 'parsed BSROM banks 0..46 equal frozen dynamic banks');

    section('static screens: offline reconstruction from combined parsed BSROM + manifest');
    for (const s of m.staticScreens) {
      const localBanks = {};
      for (let lb = 0; lb < s.bankCount; lb++) localBanks[lb] = parsed[s.bankBase + lb];
      const recon = reconstructStaticScreen(localBanks, s);
      eq(recon.length, 256 * 256 * 3, `${s.id}: reconstructStaticScreen emits 256x256 RGB`);
      const top = Buffer.alloc(SCREEN_W * SCREEN_H * 3);
      let bottomBad = 0;
      for (let y = 0; y < 256; y++) {
        for (let x = 0; x < 256; x++) {
          const o = (y * 256 + x) * 3;
          if (y < SCREEN_H) top.set(recon.subarray(o, o + 3), (y * SCREEN_W + x) * 3);
          else if (recon[o] || recon[o + 1] || recon[o + 2]) bottomBad++;
        }
      }
      eq(sha256(top), s.reference.sha256, `${s.id}: combined BSROM + remapped manifest reconstructs reference top frame exactly`);
      eq(bottomBad, 0, `${s.id}: reconstructed bottom 16 rows all black`);
      eq(sha256(top), STATIC_SCREEN_GOLDENS[s.id].sha256, `${s.id}: reconstruction matches locked reference SHA-256 golden`);
    }

    section('generated scripts: contents, remapped banks, opcodes, headless compile');
    const dynScript = pkg.dynamicScriptSource;
    eq(sha256(dynScript), STAGE3_FROZEN.scriptSha256, 'dynamic script text SHA matches Stage 3');
    const dynCompile = await compileBscript(compiler, dynScript, 'dynamic script');
    ok(dynCompile && dynCompile.bytes.length === STAGE3_FROZEN.binaryBytes, 'dynamic script compiles to 1154 B binary');
    for (const s of m.staticScreens) {
      const runtime = pkg.staticScreens.find((x) => x.id === s.id);
      const src = runtime.scriptSource;
      const comp = await compileBscript(compiler, src, `static ${s.id} script`);
      eq(sha256(src), s.script.sha256, `${s.id}: manifest script sha matches source`);
      eq(Buffer.byteLength(src, 'utf8'), s.script.bytes, `${s.id}: manifest script bytes matches source`);
      eq(src.split('\n').length, s.script.lines, `${s.id}: manifest script lines matches source`);
      ok(src.includes('fps16(60)'), `${s.id}: script targets 60 FPS`);
      ok(src.includes('syn()'), `${s.id}: script yields with SYN`);
      ok(src.includes('texpoly('), `${s.id}: script calls TEXPOLY`);
      ok(src.includes('romb('), `${s.id}: script selects ROM banks with ROMB`);
      ok(src.includes('ipt16('), `${s.id}: script copies vertex data with IPT16`);
      ok(src.includes(`ramh16(${s.drawPlan.ramHeightRows})`), `${s.id}: script sets ramh16 from draw plan ramHeightRows`);
      const opcodes = [...src.matchAll(/^\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\(/gm)].map((x) => x[1].toUpperCase());
      const unknown = [...new Set(opcodes)].filter((op) => !EXISTING_OPCODES.has(op));
      eqJson(unknown, [], `${s.id}: script uses only existing opcodes`);
      const rombBanks = [...new Set([...src.matchAll(/\bromb\(\s*(\d+)\s*\)/g)].map((x) => Number(x[1])))].sort((a, b) => a - b);
      ok(rombBanks.length > 0, `${s.id}: script has explicit ROMB bank numbers`);
      ok(rombBanks.every((b) => b >= s.bankBase && b < s.bankBase + s.bankCount), `${s.id}: all ROMB banks are remapped absolute banks in screen range`);
      const callBanks = [...new Set(s.drawPlan.calls.map((c) => c.bank))];
      ok(callBanks.every((b) => rombBanks.includes(b)), `${s.id}: every draw plan bank is selected by ROMB in the script`);
      const texPolyCalls = (src.match(/\btexpoly\(/g) || []).length;
      eq(texPolyCalls, s.drawPlan.totalCalls, `${s.id}: TEXPOLY call count equals draw plan totalCalls`);
      const texPolyLiterals = [...src.matchAll(/\btexpoly\(\s*(\d+)\s*,/g)].map((x) => Number(x[1])).sort((a, b) => a - b);
      if (texPolyLiterals.length === s.drawPlan.calls.length) {
        eqJson(texPolyLiterals, s.drawPlan.calls.map((c) => c.triCount).sort((a, b) => a - b), `${s.id}: TEXPOLY literal triangle counts match draw plan`);
      }
      ok(src.includes('\n') && !src.includes('\r'), `${s.id}: script uses LF line endings`);
      ok(comp && comp.bytes.length > 0, `${s.id}: script compiles headlessly`);
    }

    section('offline checks array');
    const offlineChecks = buildOfflineChecks(pkg);
    ok(offlineChecks.length >= 7, 'buildOfflineChecks returns expected checks');
    for (const c of offlineChecks) ok(c.ok, `offline check failed: ${c.name} (${JSON.stringify(c.detail).slice(0, 180)})`);

    section('file output, PNG references, hashes');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchout-import-test-'));
    const dirA = path.join(tmpDir, 'assets-a');
    const writtenA = writePunchoutPackage({ outDir: dirA, pkg });
    const expectedFiles = [
      'punchout.bsrom',
      'punchout-manifest.json',
      'scripts/glass-joe-dynamic.bs',
      ...SCREEN_ORDER.map((id) => `scripts/static-${id}.bs`),
      ...SCREEN_ORDER.map((id) => `references/${id}.png`),
    ];
    for (const f of expectedFiles) ok(fs.existsSync(path.join(dirA, f)), `writePunchoutPackage writes ${f}`);
    eq(fs.readFileSync(path.join(dirA, 'punchout.bsrom'), 'utf8'), pkg.bsromText, 'written punchout.bsrom matches text');
    eq(sha256(fs.readFileSync(path.join(dirA, 'punchout.bsrom'))), m.bsrom.sha256, 'written BSROM SHA matches manifest');
    eq(fs.readFileSync(path.join(dirA, 'punchout-manifest.json'), 'utf8'), JSON.stringify(m, null, 2) + '\n', 'written manifest matches deterministic JSON');
    eq(fs.readFileSync(path.join(dirA, 'scripts', 'glass-joe-dynamic.bs'), 'utf8'), pkg.dynamicScriptSource, 'written dynamic script matches source');
    eq(sha256(fs.readFileSync(path.join(dirA, 'scripts', 'glass-joe-dynamic.bs'))), m.glassJoeDynamic.script.sha256, 'written dynamic script SHA matches manifest');
    for (const s of m.staticScreens) {
      const srcPath = path.join(dirA, 'scripts', `static-${s.id}.bs`);
      const src = fs.readFileSync(srcPath, 'utf8');
      eq(sha256(src), s.script.sha256, `${s.id}: written script SHA matches manifest`);
      eq(Buffer.byteLength(src, 'utf8'), s.script.bytes, `${s.id}: written script bytes match manifest`);
      eq(src, pkg.staticScreens.find((x) => x.id === s.id).scriptSource, `${s.id}: written script content matches`);
      const pngPath = path.join(dirA, 'references', `${s.id}.png`);
      const png = fs.readFileSync(pngPath);
      const parsedPng = parsePng(png);
      eq(parsedPng.width, SCREEN_W, `${s.id}: reference PNG width 256`);
      eq(parsedPng.height, SCREEN_H, `${s.id}: reference PNG height 240`);
      eq(parsedPng.colorType, 6, `${s.id}: reference PNG RGBA`);
      const dec = decodePngRgba(png);
      const rgb = Buffer.alloc(SCREEN_W * SCREEN_H * 3);
      let alphaOk = true;
      for (let i = 0; i < SCREEN_W * SCREEN_H; i++) {
        rgb[i * 3] = dec.rgba[i * 4];
        rgb[i * 3 + 1] = dec.rgba[i * 4 + 1];
        rgb[i * 3 + 2] = dec.rgba[i * 4 + 2];
        if (dec.rgba[i * 4 + 3] !== 255) alphaOk = false;
      }
      eq(alphaOk, true, `${s.id}: reference PNG alpha opaque`);
      eq(sha256(rgb), s.reference.sha256, `${s.id}: decoded reference PNG RGB SHA matches manifest/golden`);
      let nonBlank = 0;
      for (let i = 0; i < SCREEN_W * SCREEN_H; i++) if (rgb[i * 3] || rgb[i * 3 + 1] || rgb[i * 3 + 2]) nonBlank++;
      eq(nonBlank, s.reference.nonBlankPixels, `${s.id}: decoded reference PNG nonBlankPixels matches manifest`);
    }
    const noPngDir = path.join(tmpDir, 'no-png');
    const writtenNoPng = writePunchoutPackage({ outDir: noPngDir, pkg, writeReferencePngs: false });
    ok(fs.existsSync(path.join(noPngDir, 'punchout.bsrom')), 'writeReferencePngs=false still writes BSROM');
    ok(!fs.existsSync(path.join(noPngDir, 'references')), 'writeReferencePngs=false skips reference PNGs');
    ok(Array.isArray(writtenNoPng.files) && writtenNoPng.files.every((f) => !f.startsWith('references/')), 'writeReferencePngs=false file list has no PNGs');
    ok(Array.isArray(writtenA.files) && writtenA.files.length === expectedFiles.length, 'writePunchoutPackage file list complete');

    section('CLI --help / bad args / --assets-only + deterministic repeat');
    const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
    eq(help.status, 0, 'CLI --help exits 0');
    for (const flag of ['--out', '--live', '--assets-only', '--no-live', '--url', '--scale', '--sample-ms', '--json', '--help']) {
      ok(help.stdout.includes(flag), `CLI help lists ${flag}`);
    }
    ok(help.stdout.includes('Punch-Out Stage 4'), 'CLI help title');
    const badUnknown = spawnSync(process.execPath, [CLI, '--bogus'], { cwd: ROOT, encoding: 'utf8' });
    ok(badUnknown.status !== 0, 'CLI rejects unknown argument');
    const badScale = spawnSync(process.execPath, [CLI, '--scale', '9', '--assets-only'], { cwd: ROOT, encoding: 'utf8' });
    ok(badScale.status !== 0, 'CLI rejects out-of-range scale');
    const badScaleNaN = spawnSync(process.execPath, [CLI, '--scale', 'abc', '--assets-only'], { cwd: ROOT, encoding: 'utf8' });
    ok(badScaleNaN.status !== 0, 'CLI rejects non-numeric scale');
    const badSample = spawnSync(process.execPath, [CLI, '--sample-ms', '0', '--assets-only'], { cwd: ROOT, encoding: 'utf8' });
    ok(badSample.status !== 0, 'CLI rejects non-positive sample-ms');
    const badOut = spawnSync(process.execPath, [CLI, '--out'], { cwd: ROOT, encoding: 'utf8' });
    ok(badOut.status !== 0, 'CLI rejects missing --out value');
    const pars = parseArgs(['--out', 'some-dir', '--assets-only', '--sample-ms', '1500', '--scale', '2', '--json']);
    eq(pars.out, path.resolve('some-dir'), 'parseArgs resolves --out');
    eq(pars.assetsOnly, true, 'parseArgs --assets-only');
    eq(pars.sampleMs, 1500, 'parseArgs --sample-ms');
    eq(pars.scale, 2, 'parseArgs --scale');
    eq(pars.json, true, 'parseArgs --json');
    eq(parseArgs([]).out, DEFAULT_OUT_DIR, 'parseArgs default out dir is punchout-assets/import');
    ok(DEFAULT_OUT_DIR.endsWith(path.join('punchout-assets', 'import')), 'DEFAULT_OUT_DIR under punchout-assets/import');

    const cliDir = path.join(tmpDir, 'cli-assets');
    const cliStarted = Date.now();
    const cli = spawnSync(process.execPath, [CLI, '--assets-only', '--out', cliDir], { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    eq(cli.status, 0, 'CLI --assets-only exits 0');
    ok(/punchout import: banks=\d+\/256/.test(cli.stdout), 'CLI prints bank summary');
    ok(cli.stdout.includes('byteIdenticalToStage3=true'), 'CLI summary reports dynamic banks byte-identical to Stage 3');
    ok(cli.stdout.includes('offline only'), 'CLI reports offline-only mode');
    for (const f of expectedFiles) ok(fs.existsSync(path.join(cliDir, f)), `CLI --assets-only writes ${f}`);
    ok(fs.existsSync(path.join(cliDir, 'results.json')), 'CLI --assets-only writes results.json');
    const results = JSON.parse(fs.readFileSync(path.join(cliDir, 'results.json'), 'utf8'));
    eq(results.schema, SCHEMA_RESULTS, 'results schema');
    eq(results.version, VERSION, 'results version');
    eq(results.generator, GENERATOR, 'results generator');
    eq(results.status, 'assets-only', 'results status assets-only');
    eq(results.mode, 'assets-only', 'results mode assets-only');
    eq(results.live.ran, false, 'results live.ran false offline');
    eq(results.live.reason, '--assets-only', 'results live reason --assets-only');
    ok(results.assets.manifest.bytes > 0 && /^[0-9a-f]{64}$/.test(results.assets.manifest.sha256), 'results manifest hash recorded');
    eq(results.assets.manifest.sha256, sha256(fs.readFileSync(path.join(cliDir, 'punchout-manifest.json'))), 'results manifest hash matches written manifest');
    eq(results.assets.bsrom.sha256, m.bsrom.sha256, 'results BSROM sha matches in-process manifest');
    eq(results.assets.banksUsed, m.banksUsed, 'results banksUsed matches');
    ok(results.checks.length >= 7 && results.checks.every((c) => c.ok), 'results checks all ok');
    ok(Array.isArray(results.reproduction) && results.reproduction.length >= 2, 'results reproduction commands present');

    // Determinism: CLI --assets-only output must be byte-identical to in-process build output.
    const deterministicFiles = [
      'punchout.bsrom',
      'punchout-manifest.json',
      'scripts/glass-joe-dynamic.bs',
      ...SCREEN_ORDER.map((id) => `scripts/static-${id}.bs`),
      ...SCREEN_ORDER.map((id) => `references/${id}.png`),
    ];
    for (const f of deterministicFiles) {
      const a = fs.readFileSync(path.join(dirA, f));
      const b = fs.readFileSync(path.join(cliDir, f));
      ok(a.equals(b), `CLI --assets-only deterministic byte-identical file: ${f}`);
    }
    const cliManifest = JSON.parse(fs.readFileSync(path.join(cliDir, 'punchout-manifest.json'), 'utf8'));
    eq(JSON.stringify(cliManifest), JSON.stringify(m), 'CLI manifest JSON equals in-process manifest');
    eq(sha256(fs.readFileSync(path.join(cliDir, 'punchout.bsrom'))), m.bsrom.sha256, 'CLI BSROM sha equals in-process manifest');

    const cliSecs = ((Date.now() - cliStarted) / 1000).toFixed(1);
    ok(Number(cliSecs) < 120, `CLI --assets-only build time under 120 s (${cliSecs} s)`);
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (_) {}
    }
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (failures.length) {
    console.error(`punchout-import: ${checks - failures.length} checks passed, ${failures.length} failed (${secs} s)`);
    for (const f of failures) console.error('  FAIL: ' + f);
    process.exit(1);
  }
  console.log(`punchout-import: ${checks} checks passed, 0 failed (${secs} s)`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
