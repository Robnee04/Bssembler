/* Headless checks for Bssembler Sound Studio's model, packing and exports.
 * Run with: node soundEditor/test-core.js
 */
'use strict';

const assert = require('node:assert/strict');
const core = require('./sound-core.js');

function makeBigProject() {
  let big = core.createProject();
  big.title = 'Big Test';
  big.rowsPerPattern = 64;
  big.patterns = [];
  big.order = [];
  for (let p = 0; p < 8; p++) {
    const pat = core.createPattern('p' + (p + 1), 'P' + (p + 1), 64);
    for (let r = 0; r < 64; r++) {
      for (let c = 0; c < 5; c++) {
        if ((r + c + p) % 2 === 0) {
          pat.rows[r][c] = core.makeCell((r * 3 + p) % 12, 3 + (c % 3), 4 + ((r + p) % 5), (c + r) % 4 === 0 ? (p + c) % 5 : null);
        }
      }
    }
    big.patterns.push(pat);
    big.order.push(pat.id);
  }
  return core.normalizeProject(big);
}

async function main() {
  let checks = 0;
  function ok(cond, msg) {
    assert.ok(cond, msg || 'assertion failed');
    checks++;
  }
  function eq(a, b, msg) {
    assert.deepEqual(a, b, msg || 'values differ');
    checks++;
  }

  // Model / demo
  const demo = core.createDemoProject();
  eq(demo.title, 'Neon Drive');
  eq(demo.patterns.length, 2);
  eq(demo.order, ['p1', 'p2', 'p1', 'p2']);
  eq(demo.sfx.length, 4);
  eq(core.countPatternEvents(demo.patterns[0]), 26);
  eq(core.countProjectEvents(demo), 60);
  ok(Math.abs(core.noteToFrequency(9, 4) - 440) < 1e-9, 'A4 is 440 Hz');
  ok(Math.abs(core.noteToFrequency(0, 4) - 261.6256) < 0.01, 'C4 frequency');
  eq(core.formatNote({ note: 0, octave: 4 }), 'C-4');
  eq(core.formatNote({ note: 1, octave: 4 }), 'C#4');

  // Malformed import normalizes safely
  const normalized = core.normalizeProject({
    title: '  Bad\u0000 title  ',
    rowsPerPattern: 999,
    stepTicks: 0,
    patterns: [{ id: 'bad id!', rows: [[{ note: 99, octave: -2, duration: 9999, wave: 9 }]] }],
    order: ['missing'],
    channelWaves: [99],
    sfx: [{ id: 'x', events: [{ channel: 99, delay: -5, duration: 0, wave: 7 }] }],
    export: { songBase: -100, songBank: 999, songRomOffset: -1 },
  });
  eq(normalized.rowsPerPattern, 128);
  eq(normalized.stepTicks, 1);
  eq(normalized.patterns[0].id, 'p1');
  eq(normalized.order, ['p1']);
  eq(normalized.channelWaves, [4, 1, 2, 3, 4]);
  eq(normalized.export.songBase, 0);
  eq(normalized.export.songBank, 255);
  eq(normalized.sfx[0].events[0].channel, 4);
  eq(normalized.sfx[0].events[0].duration, 1);
  // Cell at row 0 was populated and clamped
  eq(normalized.patterns[0].rows[0][0].note, 11);
  eq(normalized.patterns[0].rows[0][0].wave, 4);

  // Row resizing preserves in-range cells and reports dropped ones
  const resized = core.resizeProjectRows(demo, 8);
  eq(resized.rowsPerPattern, 8);
  eq(core.countEventsBeyondRows(demo, 8), core.countProjectEvents(demo) - core.countProjectEvents(resized));
  ok(core.countEventsBeyondRows(demo, 8) > 0, 'shrinking drops some notes');

  // Ringing map: short note in 12-tick step doesn't ring; long note does
  const ringProj = core.normalizeProject({
    stepTicks: 12,
    rowsPerPattern: 4,
    patterns: [{
      id: 'a', name: 'A', rows: [
        [core.makeCell(0, 4, 60, null), null, null, null, null],
        [null, null, null, null, null],
        [null, null, null, null, null],
        [null, null, null, null, null],
      ],
    }],
    order: ['a'],
  });
  const ring = core.patternRinging(ringProj, ringProj.patterns[0]);
  eq(ring.ringing[0], [false, false, false, false, false]);
  eq(ring.ringing[1][0], true);
  eq(ring.ringing[2][0], true);
  eq(ring.overflow[0][0], true);

  // Pattern packing: two mask bytes, wave changes resolve relative to defaults
  const waveProj = core.normalizeProject({
    rowsPerPattern: 4,
    channelWaves: [0, 1, 2, 3, 4],
    patterns: [{
      id: 'a', name: 'A', rows: [
        [core.makeCell(0, 4, 5, 4), null, null, null, null],
        [core.makeCell(2, 4, 5, null), null, null, null, null],
        [core.makeCell(4, 4, 5, 0), null, null, null, null],
        [null, null, null, null, null],
      ],
    }],
    order: ['a'],
  });
  eq(Array.from(core.packPattern(waveProj, waveProj.patterns[0])), [
    1, 1, 64, 5, 4,
    1, 1, 66, 5, 0,
    1, 0, 68, 5,
    0, 0,
  ]);

  // Song data block layout
  const packed = core.packSong(demo);
  eq(packed.orderLength, 4);
  eq(packed.order, [0, 1, 0, 1]);
  eq(packed.patternCount, 2);
  eq(packed.bytes[0], 4);
  eq(Array.from(packed.bytes.slice(1, 5)), [0, 1, 0, 1]);
  eq(packed.bytes[5], 2);
  eq(packed.patternStreamOffset, 2 + 4 + 2 * 3);
  eq(packed.patternOffsets[0], 0);
  eq(packed.patternOffsets[2], packed.patternOffsets[1] + packed.patterns[1].length);
  eq(packed.patternStreamOffset + packed.patternOffsets[2], packed.bytes.length);
  eq(packed.patterns[0].bytes.length, 84);
  eq(packed.patterns[1].bytes.length, 84);

  // SFX block layout and sorting
  const sfxPacked = core.packSfxBank(demo);
  eq(sfxPacked.count, 4);
  eq(sfxPacked.streamOffset, 1 + 2 * 5);
  eq(sfxPacked.entries.map((e) => e.eventCount), [3, 2, 2, 1]);
  eq(sfxPacked.entries.map((e) => e.length), [15, 10, 10, 5]);
  eq(sfxPacked.entries[0].offset, 0);
  eq(sfxPacked.bytes.length, 51);
  eq(sfxPacked.bytes[0], 4);
  eq(sfxPacked.offsets[0], 0);
  eq(sfxPacked.offsets[1], 15);

  // SFX with first event delayed keeps leading silence in snippets
  const delayed = core.normalizeProject({
    sfx: [{ id: 'x', name: 'Late', events: [{ delay: 5, channel: 1, note: 0, octave: 4, duration: 3, wave: 0 }] }],
  });
  const lateDirect = core.buildDirectSfx(delayed, 'x');
  ok(lateDirect.ok && /dly\(5\)/.test(lateDirect.text), 'direct SFX emits leading delay');
  const lateBank = core.buildSfxBankSnippet(delayed);
  ok(lateBank.ok && /dly\(5\)/.test(lateBank.text), 'SFX bank emits leading delay');

  // BSROM helper
  const rom = core.encodeBsrom(Uint8Array.from([1, 2, 3, 0]), { bank: 2, offset: 3, comment: 'test' });
  ok(rom.startsWith('BSROM 1\n; Bssembler Sound Studio - test\nBANK 2 6\n'), 'BSROM header and trimmed bank length');
  let threw = false;
  try { core.encodeBsrom(new Uint8Array(10), { bank: 0, offset: 65530 }); } catch (e) { threw = true; }
  ok(threw, 'BSROM rejects overflow');

  // All demo exports build and compile
  const kinds = [
    ['direct-pattern', { patternId: 'p1' }],
    ['direct-sfx', { sfxId: 'pickup' }],
    ['sfx-bank', {}],
    ['sfx-data', {}],
    ['song-data', {}],
    ['song-player', {}],
    ['song-standalone', {}],
  ];
  const built = {};
  for (const [kind, opts] of kinds) {
    const result = await core.exportProject(demo, kind, opts);
    ok(result.ok, kind + ' exports: ' + (result.error || ''));
    built[kind] = result;
    if (result.text) {
      const compiled = await core.assembleBscript(result.text);
      ok(compiled.bytes.length > 0, kind + ' compiles');
    }
  }
  eq(built['song-data'].binary.length, packed.bytes.length);
  eq(built['sfx-data'].binary.length, sfxPacked.bytes.length);
  ok(built['song-player'].romText.startsWith('BSROM 1'), 'player includes BSROM');
  ok(/ipt16\(0u16, 3200u16, 180u16\)/.test(built['song-player'].text), 'player initializes from ROM');
  ok(built['song-player'].text.includes('psh(3)'), 'player call idiom documented');

  // Standalone embeds the packed bytes exactly and recomputes addresses
  const standalone = built['song-standalone'];
  eq(standalone.summary.dataBytes, packed.bytes.length);
  eq(standalone.binary.length, standalone.summary.programBytes);
  const start = standalone.summary.dataStart;
  eq(start, standalone.binary.length - packed.bytes.length);
  eq(Array.from(standalone.binary.slice(start)), Array.from(packed.bytes));
  ok(standalone.text.includes('oclk(1)'), 'standalone keeps schedule with overclock');
  ok(standalone.text.includes('bmp(1, 8,'), 'data embedded after EXT/BMP');
  const asmText = await core.assembleBscript(standalone.text);
  // No SET immediate may exceed a byte (regression guard for mask constants).
  const badSets = asmText.bssembly.split('\n').filter((line) => /^SET\s+\d+\s+(\d+)/.test(line) && Number(line.match(/^SET\s+\d+\s+(\d+)/)[1]) > 255);
  eq(badSets.length, 0);

  // Reusable player / data export base + ROM options
  const customPlayer = await core.exportProject(demo, 'song-player', { base: 4000, bank: 2, romOffset: 128 });
  ok(customPlayer.ok, 'custom placement player builds');
  ok(/ramh16\(131u16\)/.test(customPlayer.text), 'player expands RAM when base+data > 4 KB');
  ok(/romb\(2\)/.test(customPlayer.text), 'player selects requested bank');
  ok(/ipt16\(128u16, 4000u16, 180u16\)/.test(customPlayer.text), 'player copies from requested ROM location');
  ok(customPlayer.warnings.some((w) => /beyond the default 4 KB/.test(w)), 'player warns about RAM expansion');

  const overflow = await core.exportProject(demo, 'song-player', { base: 65500 });
  ok(!overflow.ok && /exceeds 64 KB/.test(overflow.error), 'RAM overflow is rejected');
  const romOverflow = await core.exportProject(demo, 'sfx-data', { romOffset: 65500 });
  ok(!romOverflow.ok && /exceeds the 64 KB bank/.test(romOverflow.error), 'ROM overflow is rejected');
  const emptySfx = core.createProject();
  const noSfx = await core.exportProject(emptySfx, 'sfx-bank');
  ok(!noSfx.ok, 'empty SFX bank export fails cleanly');

  // Non-looping standalone still builds; large song expands RAM and relocates data.
  const noLoop = core.clone(demo);
  noLoop.loop = false;
  const noLoopResult = await core.exportProject(noLoop, 'song-standalone');
  ok(noLoopResult.ok, 'non-looping standalone builds');
  const big = makeBigProject();
  const bigResult = await core.exportProject(big, 'song-standalone');
  ok(bigResult.ok, 'large standalone builds: ' + (bigResult.error || ''));
  ok(bigResult.summary.programBytes > 4096, 'large standalone exceeds default RAM');
  ok(/ramh16\(\d+u16\)/.test(bigResult.text), 'large standalone emits ramh16');
  eq(bigResult.summary.dataStart, bigResult.binary.length - bigResult.summary.dataBytes);
  eq(Array.from(bigResult.binary.slice(bigResult.summary.dataStart)), Array.from(core.packSong(big).bytes));
  ok(bigResult.warnings.length > 0, 'large standalone reports RAM expansion');

  console.log('Sound Studio core: ' + checks + ' checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
