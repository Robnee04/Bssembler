#!/usr/bin/env node
/* Headless checks for the Stage 2 digital-sample instruction surface:
 * argument-table drift, Bscript/Bssembly compilation, opcode stability and
 * emulator handler wiring. Run with: node sample-instruction-test.js
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require(path.join(__dirname, '..', 'soundEditor', 'sound-core.js'));

function extractSketchArgs() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ide', 'sketch.js'), 'utf8');
  const match = source.match(/const ARGs = \{([\s\S]*?)\n\}\s*\n\s*const CMDs/);
  if (!match) throw new Error('could not locate the ARGs table in sketch.js');
  return vm.runInNewContext('({' + match[1] + '})', {}, { filename: 'sketch-args.js' });
}

async function compile(source) {
  return core.assembleBscript(source);
}

async function expectCompileError(source, pattern, message) {
  let error = null;
  try {
    await compile(source);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `${message} (compiled successfully)`);
  assert.match(String(error.message || error), pattern, message);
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
  function bytes(source) {
    return Array.from(source.bytes || []);
  }

  const editor = await import('../src/ide/editor-intelligence-core.js');
  const sketchEntries = Object.entries(extractSketchArgs());
  const soundEntries = Object.entries(core.ARGS);
  const editorEntries = Object.entries(editor.COMPILER_ARGS);

  // -------------------------------------------------------------------------
  // 1. Opcode table drift and stable append-only order
  // -------------------------------------------------------------------------
  eq(soundEntries, sketchEntries, 'sound-core ARGS matches sketch.js names, order and counts');
  eq(editorEntries, sketchEntries, 'editor COMPILER_ARGS matches sketch.js names, order and counts');
  eq(soundEntries.length, 115, 'opcode table contains all pre-existing plus three sample opcodes');
  const opcode = (name) => soundEntries.findIndex(([entry]) => entry === name);
  eq(opcode('EXT'), 0);
  eq(opcode('SET'), 1);
  eq(opcode('SND'), 43);
  eq(opcode('SNDC'), 71);
  eq(opcode('WAVE'), 72);
  eq(opcode('PATCH'), 106);
  eq(opcode('PTAB'), 107);
  eq(opcode('COLDEF'), 108);
  eq(opcode('COLFLOOR'), 109);
  eq(opcode('COLCEIL'), 110);
  eq(opcode('COLWALL'), 111);
  eq(opcode('SMPTAB'), 112);
  eq(opcode('SMP'), 113);
  eq(opcode('SMPSTOP'), 114);
  eq(soundEntries.slice(-3), [['SMPTAB', 2], ['SMP', 3], ['SMPSTOP', 1]],
    'sample opcodes are appended at the tail with their argument counts');

  // -------------------------------------------------------------------------
  // 2. Bscript compilation: operands, u16 offset forms, cursor-facing bytes
  // -------------------------------------------------------------------------
  eq(bytes(await compile('smp(0, 0, 255)')), [1, 1, 255, 113, 0, 0, 1],
    'smp compiles to SET prefix plus opcode 113 and three register operands');
  eq(bytes(await compile('smp(0, 1, 255)')), [1, 1, 1, 1, 2, 255, 113, 0, 1, 2],
    'smp compiles distinct sample id and volume operands');
  eq(bytes(await compile('smpstop(0)')), [114, 0],
    'smpstop compiles to opcode 114 and one register operand');
  eq(bytes(await compile('smpstop(2)')), [1, 0, 2, 114, 0],
    'smpstop compiles non-zero literal with SET prefix');

  eq(bytes(await compile('smptab(3, 0)')), [1, 0, 3, 112, 0, 2],
    'smptab compiles bank register plus u16 offset pointer register');
  const smptab260 = [1, 0, 3, 44, 2, 1, 4, 112, 0, 2];
  eq(bytes(await compile('smptab(3, 260)')), smptab260,
    'smptab plain literal offset converts to u16');
  eq(bytes(await compile('smptab(3, 260u16)')), smptab260,
    'smptab u16-suffixed literal offset compiles identically');
  eq(bytes(await compile('var off:u16 = 260u16\nsmptab(3, off)')),
    [1, 2, 3, 44, 1, 1, 4, 112, 2, 1],
    'smptab accepts a u16 variable offset');
  eq(bytes(await compile('var bank = 3\nvar off:u16 = 260u16\nsmptab(bank, off)')),
    smptab260,
    'smptab accepts a byte variable bank and u16 variable offset');

  const instance = await compile('smptab(3, 260)\nsmp(0, 1, 255)\nsmpstop(0)');
  eq(bytes(instance),
    [1, 0, 3, 44, 2, 1, 4, 1, 4, 1, 1, 5, 255, 112, 0, 2, 113, 3, 4, 5, 114, 3],
    'combined smptab/smp/smpstop program compiles to expected bytes');
  ok(/\bSMPTAB\b/.test(instance.bssembly) && /\bSMP\b/.test(instance.bssembly) &&
     /\bSMPSTOP\b/.test(instance.bssembly), 'compiled listing contains all three mnemonics');

  // -------------------------------------------------------------------------
  // 3. Hand-written Bssembly forms
  // -------------------------------------------------------------------------
  eq(bytes(core.assembleBssembly('SMPTAB 0 2')), [112, 0, 2],
    'hand-written SMPTAB has opcode 112 and two register operands');
  eq(bytes(core.assembleBssembly('SMP 0 1 2')), [113, 0, 1, 2],
    'hand-written SMP has opcode 113 and three register operands');
  eq(bytes(core.assembleBssembly('SMPSTOP 0')), [114, 0],
    'hand-written SMPSTOP has opcode 114 and one register operand');
  eq(bytes(core.assembleBssembly(
    'SET 0 3\nSET16 2 260u16\nSMPTAB 0 2\nSMP 3 4 5\nSMPSTOP 3')),
    [1, 0, 3, 44, 2, 1, 4, 112, 0, 2, 113, 3, 4, 5, 114, 3],
    'hand-written Bssembly with SET16 offset matches compiled Bscript bytes');

  // -------------------------------------------------------------------------
  // 4. Compile-time validation
  // -------------------------------------------------------------------------
  await expectCompileError('smptab(3)', /Wrong number of arguments for function smptab/,
    'smptab rejects one argument');
  await expectCompileError('smptab(3, 0, 1)', /Wrong number of arguments for function smptab/,
    'smptab rejects three arguments');
  await expectCompileError('smp(0, 1)', /Wrong number of arguments for function smp/,
    'smp rejects two arguments');
  await expectCompileError('smp(0, 1, 2, 3)', /Wrong number of arguments for function smp/,
    'smp rejects four arguments');
  await expectCompileError('smpstop()', /Wrong number of arguments for function smpstop/,
    'smpstop rejects zero arguments');
  await expectCompileError('smpstop(0, 1)', /Wrong number of arguments for function smpstop/,
    'smpstop rejects two arguments');
  await expectCompileError('var off = 5\nsmptab(3, off)',
    /Expected a u16 variable for argument 2 of smptab/,
    'smptab rejects a u8 variable in the offset position');

  // -------------------------------------------------------------------------
  // 5. Pre-existing compiled binaries remain byte-identical
  // -------------------------------------------------------------------------
  eq(bytes(await compile('ptab(3200)\npatch(2, 1)\nsndc(2, 9, 4, 10)\n')),
    [44, 1, 12, 128, 1, 2, 2, 1, 3, 1, 1, 4, 9, 1, 5, 4, 1, 6, 10, 107, 1,
      106, 2, 3, 71, 2, 4, 5, 6],
    'existing PTAB/PATCH/SNDC binary is unchanged');
  eq(bytes(await compile('wave(0, 2)\nsndc(0, 0, 3, 50)\nsnd(4, 9, 4, 25)\n')),
    [1, 1, 2, 1, 2, 3, 1, 3, 50, 1, 4, 4, 1, 5, 9, 1, 6, 25, 72, 0, 1, 71,
      0, 0, 2, 3, 43, 4, 5, 4, 6],
    'existing WAVE/SNDC/SND binary is unchanged');
  eq(bytes(await compile('var x:u16 = 1234\nptab(x)\npatch(0, 0)\n')),
    [44, 1, 4, 210, 107, 1, 106, 2, 2],
    'existing u16 PTAB lowering is unchanged');

  // -------------------------------------------------------------------------
  // 6. Emulator handler and reset wiring
  // -------------------------------------------------------------------------
  const emulatorSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'engine', 'emulator.js'), 'utf8');
  ok(emulatorSource.includes('const OP_SMPTAB = CMDs.indexOf("SMPTAB");'), 'emulator defines OP_SMPTAB');
  ok(emulatorSource.includes('const OP_SMP = CMDs.indexOf("SMP");'), 'emulator defines OP_SMP');
  ok(emulatorSource.includes('const OP_SMPSTOP = CMDs.indexOf("SMPSTOP");'), 'emulator defines OP_SMPSTOP');
  ok(/case OP_SMPTAB:\/\/SMPTAB[\s\S]*?cursor\+=3;/.test(emulatorSource), 'SMPTAB handler advances 3 bytes');
  ok(/case OP_SMP:\/\/SMP[\s\S]*?cursor\+=4;/.test(emulatorSource), 'SMP handler advances 4 bytes');
  ok(/case OP_SMPSTOP:\/\/SMPSTOP[\s\S]*?cursor\+=2;/.test(emulatorSource), 'SMPSTOP handler advances 2 bytes');
  ok(/function setSampleDirectory\(bank, offset\)/.test(emulatorSource), 'emulator stores the selected directory');
  ok(/function resetSoundVoices\(\)[\s\S]*?sampleDirectoryBank = -1;[\s\S]*?sampleDirectoryOffset = 0;/.test(emulatorSource),
    'Reset/Execute clears the selected sample directory');

  console.log(`sample instruction tests passed: ${checks} checks`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
