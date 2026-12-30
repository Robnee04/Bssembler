/* Headless checks for Bssembler Data Packer & Manifest Studio's model,
 * packing, layout planning, exports, BSROM roundtrips and source patching.
 * Run with: node dataPacker/test-core.js
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('./data-core.js');

function bytesEq(actual, expected, msg) {
  assert.deepEqual(Array.from(actual), Array.from(expected), msg || 'bytes differ');
}

function makeBaseProject(title, layout) {
  const p = core.createProject(title || 'Test Pack');
  p.layout = core.layoutDefaults(Object.assign({
    dataBase: 3200, codeReserve: 3200, alignment: 1, ramLimit: 4096, romBank: 0, romOffset: 0,
  }, layout || {}));
  return p;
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
  function throws(fn, msg) {
    let threw = false;
    try { fn(); } catch (e) { threw = true; }
    assert.ok(threw, msg || 'expected throw');
    checks++;
  }

  // -------------------------------------------------------------------------
  // API surface
  // -------------------------------------------------------------------------
  const apiNames = [
    'createProject', 'createDemoProject', 'normalizeProject', 'addTable', 'duplicateTable',
    'deleteTable', 'moveTable', 'setTableLabel', 'packTable', 'planLayout', 'buildSnippet',
    'buildConstants', 'buildManifestJson', 'buildManifestText', 'encodeBsrom', 'parseBsrom',
    'buildExport', 'patchSourceConstants', 'parseHexBytes', 'bytesToHex', 'encodeUtf8',
  ];
  apiNames.forEach((name) => ok(typeof core[name] === 'function', 'API exports ' + name));
  eq(core.FORMAT, 'bspack');
  eq(core.VERSION, 1);
  eq(core.TABLE_TYPES.length, 8);
  eq(core.TABLE_TYPES.slice().sort(), ['bytes', 'entities', 'lookup', 'palette', 'raw', 'string', 'u16', 'vertices']);

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------
  eq(core.clamp(5, 0, 3), 3);
  eq(core.clamp(-5, 0, 3), 0);
  eq(core.clamp(NaN, 2, 9), 2);
  eq(core.asInt(12.9, 0, 0, 100), 12);
  eq(core.asInt('nope', 7, 0, 100), 7);
  eq(core.asInt('50', 0, 0, 10), 10);
  eq(core.parseNumber('42', 0), 42);
  eq(core.parseNumber('0x1F', 0), 31);
  eq(core.parseNumber('-0x10', 0), -16);
  eq(core.parseNumber('256u16', 0), 256);
  eq(core.parseNumber('12u8', 0), 12);
  eq(core.parseNumber('3.5', 0), 3.5);
  eq(core.parseNumber('bad', -1), -1);
  eq(core.parseNumber(null, 9), 9);
  const nl = core.parseNumberList('1, 2 0x10 -3');
  ok(nl.ok, 'number list parses mixed formats');
  eq(nl.values, [1, 2, 16, -3]);
  const nlBad = core.parseNumberList('1 nope 2');
  ok(!nlBad.ok, 'number list reports invalid tokens');
  eq(nlBad.invalid, ['nope']);
  ok(nlBad.error.indexOf('nope') >= 0, 'number list error names token');
  bytesEq(core.parseHexBytes('DE AD BE EF'), [0xDE, 0xAD, 0xBE, 0xEF]);
  bytesEq(core.parseHexBytes('0xde, 0xad 0102'), [0xDE, 0xAD, 1, 2]);
  bytesEq(core.parseHexBytes(''), []);
  throws(() => core.parseHexBytes('ABC'), 'odd hex digits rejected');
  throws(() => core.parseHexBytes('GG'), 'invalid hex rejected');
  throws(() => core.parseHexBytes('0x'), 'empty 0x token rejected');
  eq(core.bytesToHex(Uint8Array.from([0, 15, 255])), '00 0F FF');
  eq(core.bytesToHex(Uint8Array.from([1, 2]), ','), '01,02');
  const u8 = core.encodeUtf8('Aé😀');
  bytesEq(u8, [0x41, 0xC3, 0xA9, 0xF0, 0x9F, 0x98, 0x80]);
  bytesEq(core.encodeAscii('AZ~'), [65, 90, 126]);
  throws(() => core.encodeAscii('café'), 'ASCII encoder rejects non-ASCII');
  const b64 = core.bytesToBase64(Uint8Array.from([0, 1, 2, 250, 255]));
  bytesEq(core.base64ToBytes(b64), [0, 1, 2, 250, 255]);
  eq(core.bytesToBase64(new Uint8Array(0)), '');
  throws(() => core.base64ToBytes('not base64!'), 'bad base64 rejected');
  eq(core.normalizeHexColor('#ABC'), '#aabbcc');
  eq(core.normalizeHexColor('A1B2C3'), '#a1b2c3');
  eq(core.normalizeHexColor([1, 2, 300]), '#0102ff');
  eq(core.normalizeHexColor('nope', '#123456'), '#123456');
  eq(core.hexColorToRgb('#0b1020'), [11, 16, 32]);
  eq(core.normalizeLabel('hello world!'), 'HELLO_WORLD');
  eq(core.normalizeLabel('2fast'), 'T_2FAST');
  eq(core.normalizeLabel(''), 'TABLE');
  ok(core.normalizeLabel('x'.repeat(60)).length <= 32, 'label truncated to 32');
  eq(core.uniqueLabel('FOO', { FOO: true }), 'FOO_2');
  eq(core.uniqueLabel('FOO', { FOO: true, FOO_2: true }), 'FOO_3');
  eq(core.normalizeAlign(6), 4);
  eq(core.normalizeAlign(0), 1);
  eq(core.normalizeAlign(4096), 4096);
  eq(core.normalizeAlign(3), 2);
  eq(core.alignUp(13, 4), 16);
  eq(core.alignUp(16, 4), 16);
  eq(core.normalizeFieldType('s8'), 'i8');
  eq(core.normalizeFieldType('f8.8'), 'q8.8');
  eq(core.normalizeFieldType('nope', 'u8'), 'u8');
  eq(core.fieldWidth('u8'), 1);
  eq(core.fieldWidth('i8'), 1);
  eq(core.fieldWidth('u16'), 2);
  bytesEq(core.encodeFieldValue('u8', 999), [255]);
  bytesEq(core.encodeFieldValue('i8', -1), [255]);
  bytesEq(core.encodeFieldValue('u16', 0x1234), [0x34, 0x12]);
  bytesEq(core.encodeFieldValue('i16', -2), [0xFE, 0xFF]);
  bytesEq(core.encodeFieldValue('q8.8', 1.5), [0x80, 0x01]);
  eq(core.decodeFieldValue('i8', [255], 0), -1);
  eq(core.decodeFieldValue('u16', [0x34, 0x12], 0), 0x1234);
  eq(core.decodeFieldValue('i16', [0xFE, 0xFF], 0), -2);
  eq(core.decodeFieldValue('q8.8', [0x80, 0x01], 0), 1.5);

  // -------------------------------------------------------------------------
  // Table packing by type
  // -------------------------------------------------------------------------
  const strPack = core.packTable({ type: 'string', value: 'Hié', encoding: 'utf8', nullTerminate: true });
  ok(strPack.ok, 'string packs');
  bytesEq(strPack.bytes, [0x48, 0x69, 0xC3, 0xA9, 0]);
  eq(strPack.meta.encoding, 'utf8');
  eq(strPack.meta.characters, 3);
  const noNull = core.packTable({ type: 'string', value: 'AB', encoding: 'ascii', nullTerminate: false });
  bytesEq(noNull.bytes, [65, 66]);
  const asciiBad = core.packTable({ type: 'string', value: 'é', encoding: 'ascii' });
  ok(!asciiBad.ok, 'ASCII invalid string fails pack');
  ok(asciiBad.errors[0].indexOf('non-ASCII') >= 0, 'ASCII error explains issue');
  const bytesPack = core.packTable({ type: 'bytes', values: [0, 255, 300, -2] });
  bytesEq(bytesPack.bytes, [0, 255, 255, 0]);
  eq(bytesPack.meta.count, 4);
  const u16Pack = core.packTable({ type: 'u16', values: [0x1234, 0xABCD, 1, -1] });
  bytesEq(u16Pack.bytes, [0x34, 0x12, 0xCD, 0xAB, 1, 0, 0xFF, 0xFF]);
  eq(u16Pack.meta.elementSize, 2);
  const palPack = core.packTable({ type: 'palette', colors: ['#010203', '#aabbcc'] });
  eq(palPack.ok, true);
  eq(palPack.bytes.length, 48);
  bytesEq(palPack.bytes.slice(0, 6), [1, 2, 3, 0xAA, 0xBB, 0xCC]);
  eq(palPack.meta.colors, 16);
  const vertPack = core.packTable({
    type: 'vertices',
    fields: [{ name: 'x', type: 'i16' }, { name: 'y', type: 'i16' }, { name: 'v', type: 'q8.8' }],
    rows: [[-1, 2, 0.5], [300, -2, 1.25]],
  });
  ok(vertPack.ok, 'vertex table packs');
  eq(vertPack.meta.rowSize, 6);
  eq(vertPack.meta.rowCount, 2);
  bytesEq(vertPack.bytes, [0xFF, 0xFF, 2, 0, 0x80, 0, 0x2C, 0x01, 0xFE, 0xFF, 0x40, 0x01]);
  const entPack = core.packTable({
    type: 'entities',
    fields: [{ name: 'type', type: 'u8' }, { name: 'x', type: 'i16' }, { name: 'flags', type: 'u8' }, { name: 'data', type: 'u16' }],
    rows: [[1, 512, 3, 10]],
  });
  eq(entPack.meta.rowSize, 6);
  bytesEq(entPack.bytes, [1, 0x00, 0x02, 3, 10, 0]);
  const lutPack = core.packTable({ type: 'lookup', elementType: 'u16', values: [1, 256, 65535] });
  bytesEq(lutPack.bytes, [1, 0, 0, 1, 0xFF, 0xFF]);
  eq(lutPack.meta.elementType, 'u16');
  const lut8 = core.packTable({ type: 'lookup', elementType: 'i8', values: [-1, 2] });
  bytesEq(lut8.bytes, [255, 2]);
  eq(lut8.meta.elementSize, 1);
  const lutQ = core.packTable({ type: 'lookup', elementType: 'q8.8', values: [0.5, -0.5] });
  bytesEq(lutQ.bytes, [0x80, 0, 0x80, 0xFF]);
  const rawPack = core.packTable({ type: 'raw', hex: 'DE AD BE EF' });
  bytesEq(rawPack.bytes, [0xDE, 0xAD, 0xBE, 0xEF]);
  eq(rawPack.meta.count, 4);
  const rawBad = core.packTable({ type: 'raw', hex: 'ZZ' });
  ok(!rawBad.ok, 'raw invalid hex fails pack');
  const unknownPack = core.packTable({ type: 'mystery' });
  ok(!unknownPack.ok, 'unknown table type fails pack');
  const nullPack = core.packTable(null);
  ok(!nullPack.ok, 'null table fails pack');

  // -------------------------------------------------------------------------
  // Normalization
  // -------------------------------------------------------------------------
  const normalized = core.normalizeProject({
    title: '  My   Pack  ',
    layout: { dataBase: -50, codeReserve: 999999, alignment: 6, ramLimit: 999999, romBank: 999, romOffset: -3 },
    tables: [
      { id: 'bad id!', label: 'my label', type: 'STRING', placement: 'ROM', align: 6, fixedAddress: 70000, romBank: 999, romOffset: 70000, value: 'x', encoding: 'ascii', nullTerminate: false },
      { label: 'MY_LABEL', type: 'bytes', values: '1 2 3 999' },
      { label: 'badge', type: 'u16', values: [1.9, -1] },
      { type: 'palette', colors: ['#111', 'zzz'] },
      { type: 'vertices', fields: [{ name: 'x', type: 's8' }, { name: 'x', type: 'f8.8' }], rows: [[-1, 1], { x: 5, x_2: 2 }] },
      { type: 'entities' },
      { type: 'lookup', elementType: 'f8.8', values: '1 2.5' },
      { type: 'raw', hex: '0102' },
      { type: 'nonsense' },
    ],
  });
  eq(normalized.format, 'bspack');
  eq(normalized.version, 1);
  eq(normalized.title, 'My Pack');
  eq(normalized.layout.dataBase, 0);
  eq(normalized.layout.codeReserve, 65536);
  eq(normalized.layout.alignment, 4);
  eq(normalized.layout.ramLimit, 65536);
  eq(normalized.layout.romBank, 255);
  eq(normalized.layout.romOffset, 0);
  eq(normalized.tables.length, 9);
  eq(normalized.tables[0].id, 't1');
  eq(normalized.tables[0].label, 'MY_LABEL');
  eq(normalized.tables[0].type, 'string');
  eq(normalized.tables[0].placement, 'rom');
  eq(normalized.tables[0].align, 4);
  eq(normalized.tables[0].fixedAddress, 65535);
  eq(normalized.tables[0].romBank, 255);
  eq(normalized.tables[0].romOffset, 65535);
  eq(normalized.tables[0].encoding, 'ascii');
  eq(normalized.tables[0].nullTerminate, false);
  eq(normalized.tables[1].label, 'MY_LABEL_2');
  eq(normalized.tables[1].values, [1, 2, 3, 255]);
  eq(normalized.tables[2].label, 'BADGE');
  eq(normalized.tables[2].values, [2, 0]);
  eq(normalized.tables[3].colors[0], '#111111');
  eq(normalized.tables[3].colors[1], core.BUILTIN_PALETTE[1]);
  eq(normalized.tables[3].colors.length, 16);
  eq(normalized.tables[4].fields.length, 2);
  eq(normalized.tables[4].fields[0].type, 'i8');
  eq(normalized.tables[4].fields[1].type, 'q8.8');
  eq(normalized.tables[4].fields[1].name, 'x_2');
  eq(normalized.tables[4].rows.length, 2);
  eq(normalized.tables[4].rows[1], [5, 2]);
  eq(normalized.tables[5].fields.length, 5);
  eq(normalized.tables[5].rows.length, 0);
  eq(normalized.tables[6].elementType, 'q8.8');
  eq(normalized.tables[6].values, [1, 2.5]);
  eq(normalized.tables[7].type, 'raw');
  eq(normalized.tables[8].type, 'bytes');
  ok(core.normalizeProject(null).tables.length === 0, 'null normalizes to empty project');
  const defaults = core.layoutDefaults({});
  eq(defaults.dataBase, core.DEFAULT_DATA_BASE);
  eq(defaults.codeReserve, core.DEFAULT_DATA_BASE);
  eq(defaults.ramLimit, 4096);

  // -------------------------------------------------------------------------
  // Table CRUD
  // -------------------------------------------------------------------------
  let proj = makeBaseProject('CRUD');
  ok(core.newTable(proj, 'bytes').label === 'BYTES_1', 'newTable does not mutate project');
  eq(proj.tables.length, 0);
  const t1 = core.addTable(proj, 'string');
  const t2 = core.addTable(proj, 'u16');
  const t3 = core.addTable(proj, 'palette');
  eq(proj.tables.length, 3);
  eq(t1.label, 'STRING_1');
  eq(t2.label, 'U16_2');
  eq(t3.label, 'PALETTE_3');
  eq(t1.id, 't1');
  eq(t2.id, 't2');
  ok(core.findTable(proj, 't2') === t2, 'findTable by id');
  ok(core.findTable(proj, 'PALETTE_3') === t3, 'findTable by label');
  eq(core.findTable(proj, 'missing'), null);
  eq(core.tableIndex(proj, 't3'), 2);
  const dup1 = core.duplicateTable(proj, 't1');
  eq(proj.tables.length, 4);
  eq(dup1.label, 'STRING_1_COPY');
  eq(proj.tables[1].id, dup1.id);
  eq(core.moveTable(proj, dup1.id, -1), 0);
  eq(proj.tables[0].id, dup1.id);
  eq(core.moveTable(proj, dup1.id, -1), 0);
  eq(core.moveTable(proj, 't3', 1), 3);
  eq(proj.tables[3].id, 't3');
  eq(core.moveTable(proj, 'nope', 1), -1);
  const relabeled = core.setTableLabel(proj, 't2', 'u16 table!');
  eq(relabeled.label, 'U16_TABLE');
  const relabeled2 = core.setTableLabel(proj, 't2', 'U16_TABLE');
  eq(relabeled2.label, 'U16_TABLE');
  const relabeledDup = core.setTableLabel(proj, 't2', 'STRING_1');
  ok(relabeledDup.label !== 'STRING_1', 'duplicate label gets unique suffix');
  eq(core.setTableLabel(proj, 'nope', 'X'), null);
  eq(core.deleteTable(proj, 'nope'), false);
  eq(core.deleteTable(proj, dup1.id), true);
  eq(proj.tables.length, 3);
  const typesAdded = makeBaseProject('All types');
  core.TABLE_TYPES.forEach((type) => core.addTable(typesAdded, type));
  eq(typesAdded.tables.length, 8);
  eq(new Set(typesAdded.tables.map((t) => t.id)).size, 8);
  eq(new Set(typesAdded.tables.map((t) => t.label)).size, 8);

  // -------------------------------------------------------------------------
  // Demo project + example file
  // -------------------------------------------------------------------------
  const demo = core.createDemoProject();
  eq(demo.title, 'Data Packer Demo');
  eq(demo.tables.length, 9);
  eq(new Set(demo.tables.map((t) => t.type)).size, 8);
  ok(demo.tables.some((t) => t.placement === 'ram'), 'demo has RAM tables');
  ok(demo.tables.some((t) => t.placement === 'rom'), 'demo has ROM tables');
  const demoLayout = core.planLayout(demo);
  ok(demoLayout.ok, 'demo layout has no errors: ' + demoLayout.errors.join('; '));
  eq(demoLayout.errors, []);
  eq(demoLayout.warnings, []);
  eq(demoLayout.tables.map((t) => [t.label, t.placement, t.address, t.size, t.end]), [
    ['TITLE_STR', 'ram', 3200, 22, 3221],
    ['HINT_STR', 'ram', 3222, 18, 3239],
    ['SCORE_TABLE', 'ram', 3240, 16, 3255],
    ['UI_PALETTE', 'rom', 0, 48, 47],
    ['QUAD_VERTS', 'ram', 3256, 40, 3295],
    ['ENEMY_TABLE', 'rom', 48, 48, 95],
    ['LEVEL_LUT', 'rom', 96, 24, 119],
    ['BOOT_BYTES', 'ram', 3296, 8, 3303],
    ['SAVE_HEADER', 'ram', 3456, 16, 3471],
  ]);
  eq(demoLayout.summary.ramUsedBytes, 120);
  eq(demoLayout.summary.ramSpanBytes, 272);
  eq(demoLayout.summary.ramEnd, 3471);
  eq(demoLayout.summary.ramFreeToLimit, 4096 - 3472);
  eq(demoLayout.summary.ramFreeBytes, 65536 - 3472);
  eq(demoLayout.summary.romUsedBytes, 120);
  eq(demoLayout.summary.romBankCount, 1);
  eq(demoLayout.summary.loaderCompact, false);
  eq(demoLayout.summary.loaderUniqueBytes, 45);
  eq(demoLayout.summary.constantsCount, 44);
  eq(demoLayout.constants.length, 44);
  ok(demoLayout.warnings.every((w) => w.indexOf('overlap') < 0), 'demo no overlap warnings');
  const examplePath = path.join(__dirname, '..', 'examples', 'data_demo.bspack.json');
  ok(fs.existsSync(examplePath), 'examples/data_demo.bspack.json exists');
  const exampleProject = core.normalizeProject(JSON.parse(fs.readFileSync(examplePath, 'utf8')));
  eq(exampleProject, demo);

  // -------------------------------------------------------------------------
  // Layout planner
  // -------------------------------------------------------------------------
  // Alignment
  proj = makeBaseProject('Align', { dataBase: 1000, codeReserve: 1000, alignment: 4 });
  core.addTable(proj, 'bytes', { values: [1, 2, 3] });
  core.addTable(proj, 'bytes', { values: [4, 5], align: 8 });
  core.addTable(proj, 'u16', { values: [1], align: 2 });
  let lay = core.planLayout(proj);
  ok(lay.ok, 'alignment project ok');
  eq(lay.tables[0].address, 1000);
  eq(lay.tables[1].address, 1008);
  eq(lay.tables[2].address, 1010);
  eq(lay.tables[0].end, 1002);
  eq(lay.tables[1].end, 1009);
  eq(lay.tables[2].end, 1011);
  eq(lay.tables[1].align, 8);
  eq(lay.summary.ramUsedBytes, 7);
  eq(lay.summary.ramSpanBytes, 12);

  // Fixed destination skipped by auto-placed tables
  proj = makeBaseProject('FixedSkip', { dataBase: 1000, codeReserve: 1000 });
  core.addTable(proj, 'bytes', { label: 'A', values: [1, 2, 3, 4] });
  core.addTable(proj, 'bytes', { label: 'F', values: [9, 9, 9, 9], fixedAddress: 1004 });
  core.addTable(proj, 'bytes', { label: 'B', values: [5, 6] });
  lay = core.planLayout(proj);
  ok(lay.ok, 'fixed skip project ok');
  eq(lay.tables[0].address, 1000);
  eq(lay.tables[1].address, 1004);
  eq(lay.tables[2].address, 1008);
  eq(lay.tables[2].end, 1009);
  ok(lay.tables[1].fixed, 'fixed flag set');

  // Fixed overlap, code reserve overlap, fixed below code, 64 KB overflow
  proj = makeBaseProject('Overlap', { dataBase: 1000, codeReserve: 1000 });
  core.addTable(proj, 'bytes', { label: 'F1', values: [1, 2, 3, 4], fixedAddress: 2000 });
  core.addTable(proj, 'bytes', { label: 'F2', values: [1, 2, 3, 4], fixedAddress: 2002 });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'fixed overlap is error');
  ok(lay.errors.some((e) => e.indexOf('overlap') >= 0), 'overlap error message');
  eq(lay.tables[0].overlaps, ['F2']);
  eq(lay.tables[1].overlaps, ['F1']);

  proj = makeBaseProject('CodeGap', { dataBase: 1000, codeReserve: 1200 });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'code reserve past data base is error');
  ok(lay.errors.some((e) => e.indexOf('reserved code') >= 0), 'code reserve error text');

  proj = makeBaseProject('BelowCode', { dataBase: 1000, codeReserve: 1000 });
  core.addTable(proj, 'bytes', { label: 'C', values: [1, 2, 3, 4], fixedAddress: 900 });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'fixed table below code reserve is error');
  eq(lay.tables[0].codeOverlap, true);
  ok(lay.errors.some((e) => e.indexOf('overlaps the reserved code region') >= 0), 'below code error text');

  proj = makeBaseProject('RamOverflow', { dataBase: 65530, codeReserve: 0 });
  core.addTable(proj, 'bytes', { label: 'BIG', values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'RAM over 64 KB is error');
  ok(lay.errors.some((e) => e.indexOf('64 KB') >= 0), 'RAM overflow error text');

  proj = makeBaseProject('FixedOverflow', { dataBase: 1000, codeReserve: 1000 });
  core.addTable(proj, 'bytes', { label: 'F', values: [1, 2, 3, 4], fixedAddress: 65534 });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'fixed RAM over 64 KB is error');
  ok(lay.errors.some((e) => e.indexOf('64 KB') >= 0), 'fixed overflow error text');

  // 4 KB boundary + RAM limit warnings
  proj = makeBaseProject('Over4k', { dataBase: 4000, codeReserve: 4000, ramLimit: 4100 });
  const bigVals = [];
  for (let i = 0; i < 200; i++) bigVals.push(1);
  core.addTable(proj, 'bytes', { label: 'BIG', values: bigVals });
  lay = core.planLayout(proj);
  ok(lay.ok, 'over 4 KB is warning not error');
  eq(lay.summary.ramEndExclusive, 4200);
  eq(lay.summary.ramRows, 132);
  ok(lay.warnings.some((w) => w.indexOf('4 KB') >= 0 && w.indexOf('ramh16(132u16)') >= 0), '4 KB warning mentions ramh16 rows');
  ok(lay.warnings.some((w) => w.indexOf('configured RAM limit of 4100') >= 0), 'RAM limit warning');
  eq(lay.summary.ramLimitExceeded, true);
  const over4kSnippet = core.buildSnippet(proj);
  ok(over4kSnippet.split('\n').some((l) => l.trim() === 'ramh16(132u16)'), 'snippet emits ramh16 before constants');
  ok(over4kSnippet.indexOf('ramh16(132u16)') < over4kSnippet.indexOf('var DATA_BASE'), 'ramh16 appears before loader constants');

  // Loader size warning and compact mode
  proj = makeBaseProject('LowBase', { dataBase: 100, codeReserve: 100 });
  core.addTable(proj, 'bytes', { values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  lay = core.planLayout(proj);
  ok(lay.ok, 'low base is warning');
  ok(lay.warnings.some((w) => w.indexOf('overlap/under-run') >= 0), 'loader-size warning present');
  ok(lay.warnings.some((w) => w.indexOf('RAM data base of at least') >= 0), 'loader-size warning suggests base');

  proj = makeBaseProject('Compact', { dataBase: 4000, codeReserve: 4000 });
  const distinct = [];
  for (let i = 0; i < 160; i++) distinct.push(i);
  core.addTable(proj, 'bytes', { label: 'MANY', values: distinct });
  lay = core.planLayout(proj);
  eq(lay.loader.compact, true);
  eq(lay.summary.loaderCompact, true);
  eq(lay.loader.uniqueBytes, 160);
  const compactSnippet = core.buildSnippet(proj);
  ok(compactSnippet.indexOf('mlt(DP_VAL, 16, DP_VAL)') >= 0, 'compact snippet composes nibbles');
  ok(compactSnippet.indexOf('DP_VAL = 15') >= 0, 'compact snippet uses low nibble literal');

  // Empty table warning
  proj = makeBaseProject('Empty');
  core.addTable(proj, 'string', { label: 'EMPTY', value: '', nullTerminate: false });
  lay = core.planLayout(proj);
  ok(lay.ok, 'empty table is warning');
  ok(lay.warnings.some((w) => w.indexOf('empty (0 bytes)') >= 0), 'empty table warning');
  eq(lay.tables[0].size, 0);
  eq(lay.tables[0].address, 3200);

  // ROM multi-bank placement
  proj = makeBaseProject('RomMulti', { dataBase: 1000, codeReserve: 1000, romBank: 2, romOffset: 100 });
  core.addTable(proj, 'bytes', { label: 'RA', placement: 'rom', values: [1, 2, 3, 4, 5] });
  core.addTable(proj, 'bytes', { label: 'RB', placement: 'rom', align: 8, values: [1, 2, 3, 4] });
  core.addTable(proj, 'bytes', { label: 'RC', placement: 'rom', romBank: 3, romOffset: 10, values: [8, 8, 8, 8] });
  core.addTable(proj, 'bytes', { label: 'RD', placement: 'rom', romBank: 3, values: [9, 9, 9, 9] });
  lay = core.planLayout(proj);
  ok(lay.ok, 'ROM multi-bank ok');
  eq(lay.tables[0].romBank, 2);
  eq(lay.tables[0].romOffset, 100);
  eq(lay.tables[0].romEnd, 104);
  eq(lay.tables[1].romOffset, 112);
  eq(lay.tables[2].romBank, 3);
  eq(lay.tables[2].romOffset, 10);
  eq(lay.tables[3].romBank, 3);
  eq(lay.tables[3].romOffset, 0);
  eq(lay.summary.romUsedBytes, 17);
  eq(lay.summary.romBankCount, 2);
  eq(lay.summary.romBanks.map((b) => b.bank), [2, 3]);
  eq(lay.summary.romBanks[0].start, 100);
  eq(lay.summary.romBanks[0].endExclusive, 116);
  eq(lay.summary.romBanks[1].start, 0);
  eq(lay.summary.romBanks[1].endExclusive, 14);

  // ROM boundary and overlap
  proj = makeBaseProject('RomEdge', { romBank: 1, romOffset: 65534 });
  core.addTable(proj, 'bytes', { placement: 'rom', values: [1, 2, 3, 4] });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'ROM fixed/default boundary overflow error');
  ok(lay.errors.some((e) => e.indexOf('64 KB bank boundary') >= 0), 'ROM boundary message');

  proj = makeBaseProject('RomEdge2', { romBank: 1, romOffset: 65530 });
  core.addTable(proj, 'bytes', { placement: 'rom', align: 1, values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'ROM auto boundary overflow error');

  proj = makeBaseProject('RomOverlap');
  core.addTable(proj, 'bytes', { label: 'R1', placement: 'rom', values: [1, 2, 3, 4], romOffset: 100 });
  core.addTable(proj, 'bytes', { label: 'R2', placement: 'rom', values: [5, 6, 7, 8], romOffset: 102 });
  lay = core.planLayout(proj);
  ok(!lay.ok, 'ROM fixed overlap is error');
  ok(lay.errors.some((e) => e.indexOf('overlap in bank 0') >= 0), 'ROM overlap message');
  eq(lay.tables[0].overlaps, ['R2']);
  eq(lay.tables[1].overlaps, ['R1']);

  // Deterministic layout
  const layA = core.planLayout(core.createDemoProject());
  const layB = core.planLayout(core.createDemoProject());
  eq(layA.tables.map((t) => [t.address, t.size, t.romBank, t.romOffset]), layB.tables.map((t) => [t.address, t.size, t.romBank, t.romOffset]));
  eq(layA.manifest.tables, layB.manifest.tables);

  // -------------------------------------------------------------------------
  // Manifest & constants
  // -------------------------------------------------------------------------
  const manifest = demoLayout.manifest;
  eq(manifest.format, 'bspack-manifest');
  eq(manifest.version, 1);
  eq(manifest.title, 'Data Packer Demo');
  eq(manifest.tables.length, 9);
  eq(manifest.tables[0].label, 'TITLE_STR');
  eq(manifest.tables[0].address, 3200);
  eq(manifest.tables[0].end, 3221);
  eq(manifest.tables[0].size, 22);
  eq(manifest.tables[0].type, 'string');
  eq(manifest.tables[0].typeCode, 1);
  eq(manifest.tables[0].count, 22);
  eq(manifest.tables[0].encoding, 'utf8');
  eq(manifest.tables[0].constants.address, 'TITLE_STR_ADDR');
  eq(manifest.tables[0].note, 'Title text (UTF-8, null-terminated)');
  eq(manifest.tables[3].typeCode, 4);
  eq(manifest.tables[3].count, 16);
  eq(manifest.tables[3].romBank, 1);
  eq(manifest.tables[4].rowSize, 10);
  eq(manifest.tables[4].rowCount, 4);
  eq(manifest.tables[4].fields.length, 5);
  eq(manifest.tables[5].rowSize, 8);
  eq(manifest.tables[5].rowCount, 6);
  eq(manifest.tables[6].elementType, 'u16');
  eq(manifest.tables[6].elementSize, 2);
  eq(manifest.tables[6].count, 12);
  eq(manifest.tables[3].constants.romBank, 'UI_PALETTE_ROMBANK');
  ok(!('romBank' in manifest.tables[0].constants), 'RAM manifest table has no ROMBANK constant');
  const constMap = {};
  demoLayout.constants.forEach((c) => { constMap[c.name] = c.value; });
  eq(constMap.DATA_BASE, 3200);
  eq(constMap.DATA_END, 3471);
  eq(constMap.DATA_BYTES, 120);
  eq(constMap.CODE_RESERVE, 3200);
  eq(constMap.RAM_LIMIT, 4096);
  eq(constMap.TITLE_STR_ADDR, 3200);
  eq(constMap.TITLE_STR_SIZE, 22);
  eq(constMap.TITLE_STR_END, 3221);
  eq(constMap.TITLE_STR_TYPE, 1);
  eq(constMap.UI_PALETTE_ADDR, 0);
  eq(constMap.UI_PALETTE_ROMBANK, 1);
  eq(constMap.LEVEL_LUT_TYPE, 7);
  eq(constMap.SAVE_HEADER_ADDR, 3456);
  ok(demoLayout.constants.every((c) => c.type === 'u16'), 'all constants typed u16');
  ok(demoLayout.constants.every((c) => c.value >= 0), 'all constant values non-negative');
  const derived = core.deriveConstantsFromManifest(manifest);
  eq(derived.length, manifest.constants.length);
  eq(derived.map((c) => c.name), manifest.constants.map((c) => c.name));
  const noConstManifest = Object.assign({}, manifest, { constants: undefined });
  const derivedFresh = core.deriveConstantsFromManifest(noConstManifest);
  eq(derivedFresh.length, 44);
  eq(derivedFresh.find((c) => c.name === 'TITLE_STR_ADDR').value, 3200);
  eq(derivedFresh.find((c) => c.name === 'UI_PALETTE_ROMBANK').value, 1);

  const constantsText = core.buildConstants(demoLayout);
  eq(constantsText, core.buildConstants(manifest));
  ok(constantsText.indexOf('var DATA_BASE:u16 = 3200u16') >= 0, 'constants define DATA_BASE');
  ok(constantsText.indexOf('var TITLE_STR_ADDR:u16 = 3200u16') >= 0, 'constants define table address');
  ok(constantsText.indexOf('var UI_PALETTE_ROMBANK:u16 = 1u16') >= 0, 'constants define ROM bank');
  const constVarLines = constantsText.split('\n').filter((l) => /^\s*var\s/.test(l));
  eq(constVarLines.length, 44);
  ok(constVarLines.every((l) => /^var [A-Z0-9_]+:u16 = \d+u16/.test(l)), 'all constants are valid Bscript u16 var lines');
  eq(core.constantLine({ name: 'X', type: 'u16', value: 5, note: 'hi; there' }), 'var X:u16 = 5u16 ; hi: there');
  const emptyConstants = core.buildConstants({ title: 'Empty', layout: {}, tables: [], constants: [], warnings: [], errors: [], notes: [] });
  ok(emptyConstants.indexOf('No constants') >= 0, 'empty constants notes placeholder');

  const manifestJson = core.buildManifestJson(manifest);
  const parsedManifest = JSON.parse(manifestJson);
  eq(parsedManifest, manifest);
  ok(manifestJson.endsWith('\n'), 'manifest json ends with newline');
  const manifestText = core.buildManifestText(manifest);
  ok(manifestText.indexOf('Bssembler Data Packer Manifest') === 0, 'text manifest title');
  ok(manifestText.indexOf('Title: Data Packer Demo') >= 0, 'text manifest title line');
  ok(manifestText.indexOf('Tables (9):') >= 0, 'text manifest tables count');
  ok(manifestText.indexOf('[1] TITLE_STR  type=string  placement=ram  address=3200  end=3221  size=22') >= 0, 'text manifest lists table');
  ok(manifestText.indexOf('RAM: data base 3200 (0x0C80)') >= 0, 'text manifest RAM summary');
  ok(manifestText.indexOf('[4] UI_PALETTE  type=palette  placement=rom  address=0  end=47  size=48') >= 0, 'text manifest ROM table range');
  ok(manifestText.indexOf('romBank') < 0, 'text manifest does not leak internal fields');
  ok(manifestText.indexOf('Constants (44):') >= 0, 'text manifest constants count');
  ok(manifestText.indexOf('Notes:') >= 0, 'text manifest notes');

  // -------------------------------------------------------------------------
  // Snippet & export bundle
  // -------------------------------------------------------------------------
  const ex = core.buildExport(demo);
  ok(ex.ok, 'demo buildExport ok');
  eq(ex.kind, 'data-pack');
  eq(ex.filename, 'data-packer-demo.bs');
  eq(ex.constantsFilename, 'data-packer-demo-constants.bs');
  eq(ex.romFilename, 'data-packer-demo.bsrom');
  eq(ex.binaryFilename, 'data-packer-demo.bin');
  eq(ex.manifestJsonFilename, 'data-packer-demo.manifest.json');
  eq(ex.manifestTextFilename, 'data-packer-demo.manifest.txt');
  eq(ex.patchedFilename, 'data-packer-demo-patched.bs');
  ok(ex.snippet.indexOf('; Bssembler Data Packer snippet - Data Packer Demo') >= 0, 'snippet header');
  ok(ex.snippet.indexOf('; RAM base 3200 (0x0C80) .. 3471 (0x0D8F)') >= 0, 'snippet RAM header');
  ok(ex.snippet.indexOf('var DP_PTR:u16 = 3200u16') >= 0, 'snippet defines DP_PTR');
  ok(ex.snippet.indexOf('var DP_VAL = 0') >= 0, 'snippet defines DP_VAL');
  ok(ex.snippet.indexOf('DP_PTR = 3200u16') >= 0, 'snippet sets first table pointer');
  ok(ex.snippet.indexOf('DP_PTR = 3456u16') >= 0, 'snippet sets fixed table pointer');
  ok(ex.snippet.indexOf('DP_VAL = 66') >= 0, 'snippet writes first literal byte (B)');
  eq((ex.snippet.match(/put16\(DP_VAL, DP_PTR\)/g) || []).length, 120);
  eq((ex.snippet.match(/inc16\(DP_PTR\)/g) || []).length, 114);
  ok(ex.snippet.indexOf('mlt(DP_VAL') < 0, 'direct loader does not compose nibbles');
  ok(ex.snippet.indexOf('; --- RAM table TITLE_STR (string, 22 B) -> 3200..3221') >= 0, 'snippet RAM table comment');
  ok(ex.snippet.indexOf(';   romb(1)') >= 0, 'snippet ROM comments mention bank');
  ok(ex.snippet.indexOf(';   ipt16(0u16, <ramDest>u16, 48u16)') >= 0, 'snippet ROM comments mention ipt16 range');
  ok(ex.snippet.indexOf('ramh16(') < 0, 'demo snippet needs no ramh16');
  eq(ex.constants, constantsText);
  eq(ex.manifestJson, manifestJson);
  eq(ex.manifestText, manifestText);
  eq(ex.manifest, manifest);
  eq(ex.binaryInfo.kind, 'ram');
  eq(ex.binaryInfo.baseAddress, 3200);
  eq(ex.binary.length, 272);
  eq(ex.binary[0], 66);
  bytesEq(ex.binary.slice(0, 4), [66, 83, 83, 69]);
  bytesEq(ex.binary.slice(256, 260), [0x42, 0x53, 0x50, 0x4B]);
  eq(ex.summary.binaryBytes, 272);
  eq(ex.summary.dataBytes, 240);
  eq(ex.summary.constantsCount, 44);
  ok(ex.summary.snippetBytes > 1000, 'export summary snippet size');

  // Export fails cleanly on layout errors
  const badProj = makeBaseProject('Bad', { dataBase: 1000, codeReserve: 1000 });
  core.addTable(badProj, 'bytes', { values: [1, 2, 3, 4], fixedAddress: 1000 });
  core.addTable(badProj, 'bytes', { values: [1, 2, 3, 4], fixedAddress: 1002 });
  const badEx = core.buildExport(badProj);
  ok(!badEx.ok, 'buildExport fails on overlapping layout');
  ok(badEx.errors.length > 0, 'failed export lists errors');
  ok(badEx.error.indexOf('overlap') >= 0, 'failed export error summary');

  // ROM-only export / binary fallback
  proj = makeBaseProject('RomOnly', { dataBase: 1000, codeReserve: 1000, romBank: 2, romOffset: 100 });
  core.addTable(proj, 'bytes', { label: 'R1', placement: 'rom', values: [1, 2, 3, 4] });
  core.addTable(proj, 'bytes', { label: 'R2', placement: 'rom', values: [5, 6], romBank: 4, romOffset: 8 });
  const romEx = core.buildExport(proj);
  ok(romEx.ok, 'ROM-only export ok');
  ok(romEx.snippet.indexOf('No RAM tables') >= 0, 'ROM-only snippet says no RAM tables');
  eq(romEx.binaryInfo.kind, 'rom');
  eq(romEx.binaryInfo.baseBank, 2);
  eq(romEx.binary.length, 104);
  bytesEq(romEx.binary.slice(0, 100), new Uint8Array(100));
  bytesEq(romEx.binary.slice(100, 104), [1, 2, 3, 4]);
  eq(romEx.romImage.bankCount, 2);
  eq(romEx.romImage.totalUsedBytes, 6);
  eq(romEx.romImage.entries.map((e) => [e.label, e.bank, e.offset, e.size]), [['R1', 2, 100, 4], ['R2', 4, 8, 2]]);

  // Empty project export
  const emptyP = core.createProject('Empty Pack');
  const emptyEx = core.buildExport(emptyP);
  ok(emptyEx.ok, 'empty project exports');
  eq(emptyEx.binaryInfo.kind, 'none');
  eq(emptyEx.binary.length, 0);
  eq(emptyEx.romImage.bankCount, 0);
  ok(emptyEx.snippet.indexOf('No RAM tables') >= 0, 'empty snippet says no RAM tables');
  ok(emptyEx.romText.indexOf('BSROM 1') === 0, 'empty project still emits BSROM header');

  // -------------------------------------------------------------------------
  // BSROM 1 encode / parse
  // -------------------------------------------------------------------------
  const romBytes = Uint8Array.from([0, 1, 2, 3, 0, 0]);
  const bsrom = core.encodeBsrom(romBytes, { bank: 2, offset: 3, comment: 'unit test' });
  ok(bsrom.indexOf('BSROM 1\n') === 0, 'BSROM header');
  ok(bsrom.indexOf('; Bssembler Data Packer & Manifest Studio - unit test') >= 0, 'BSROM comment');
  ok(bsrom.indexOf('BANK 2 7\n') >= 0, 'BSROM bank length includes placed offset + trailing data');
  const b64lines = bsrom.split('\n').slice(3).filter((l) => l.trim().length > 0);
  ok(b64lines.length >= 1 && b64lines.every((l) => l.length <= 76), 'BSROM base64 wraps at 76 columns');
  const parsed = core.parseBsrom(bsrom);
  ok(parsed.ok, 'parseBsrom ok');
  eq(parsed.bankCount, 1);
  eq(parsed.banks[2].length, 7);
  bytesEq(parsed.banks[2].bytes, [0, 0, 0, 0, 1, 2, 3]);
  // offset 3 writes bytes at indices 3..8 = 0,1,2,3,0,0; trailing zeros trimmed -> len 7
  eq(parsed.sections[0].bank, 2);
  eq(parsed.sections[0].declaredLength, 7);
  eq(parsed.warnings, []);
  throws(() => core.encodeBsrom(new Uint8Array(10), { bank: 0, offset: 65530 }), 'encodeBsrom rejects bank overflow');

  const multi = core.encodeBsromBanks([
    { bank: 5, offset: 0, bytes: Uint8Array.from([9, 8, 7]) },
    { bank: 1, offset: 2, bytes: Uint8Array.from([4, 5]) },
    { bank: 5, offset: 10, bytes: Uint8Array.from([6]) },
  ], { comment: 'multi' });
  eq(multi.bankCount, 2);
  ok(multi.text.indexOf('BANK 1 4') >= 0, 'multi bank 1 length 4');
  ok(multi.text.indexOf('BANK 5 11') >= 0, 'multi bank 5 length 11 with gap');
  const multiParsed = core.parseBsrom(multi.text);
  eq(multiParsed.bankCount, 2);
  bytesEq(multiParsed.banks[1].bytes, [0, 0, 4, 5]);
  bytesEq(multiParsed.banks[5].bytes, [9, 8, 7, 0, 0, 0, 0, 0, 0, 0, 6]);
  ok(core.parseBsrom('\uFEFF' + multi.text.replace('\n', '\r\n')).bankCount === 2, 'parseBsrom handles BOM and CRLF');
  throws(() => core.parseBsrom(''), 'empty BSROM rejected');
  throws(() => core.parseBsrom('NOTBSROM\n'), 'bad BSROM header rejected');
  throws(() => core.parseBsrom('BSROM 1\nBANK x 4\n'), 'bad BANK header rejected');
  throws(() => core.parseBsrom('BSROM 1\nAAAA\n'), 'data outside bank rejected');
  throws(() => core.parseBsrom('BSROM 1\nBANK 256 4\nAAAA\n'), 'bank number >255 rejected');
  const mismatch = core.parseBsrom('BSROM 1\nBANK 0 4\nAA==\n');
  ok(mismatch.warnings.length > 0, 'short base64 bank warns');
  bytesEq(mismatch.banks[0].bytes, [0, 0, 0, 0]);
  const dupBank = core.parseBsrom('BSROM 1\nBANK 0 1\nAQ==\nBANK 0 1\nAg==\n');
  ok(dupBank.warnings.some((w) => w.indexOf('more than once') >= 0), 'duplicate bank warns');

  // Project ROM image roundtrip
  const romImage = core.buildRomImage(demoLayout);
  eq(romImage.bankCount, 1);
  eq(romImage.text.indexOf('BSROM 1\n') , 0);
  const romParsed = core.parseBsrom(romImage.text);
  eq(romParsed.bankCount, 1);
  eq(romParsed.banks[1].bytes.length, 120);
  bytesEq(romParsed.banks[1].bytes.slice(0, 3), [11, 16, 32]);
  bytesEq(romParsed.banks[1].bytes.slice(48, 56), [1, 0, 2, 44, 1, 0, 10, 0]);
  bytesEq(romParsed.banks[1].bytes.slice(96, 100), [0, 0, 128, 0]);

  // -------------------------------------------------------------------------
  // Source patching
  // -------------------------------------------------------------------------
  let src = ex.snippet;
  const samePatch = core.patchSourceConstants(src, manifest);
  eq(samePatch.changed, false);
  eq(samePatch.updated.length, 0);
  eq(samePatch.added.length, 0);
  eq(samePatch.text, src);
  ok(samePatch.summary.indexOf('no managed constants change') >= 0 || samePatch.summary.indexOf('already current') >= 0, 'unchanged patch summary');
  const samePatchFromLayout = core.patchSourceConstants(src, demoLayout);
  eq(samePatchFromLayout.changed, false);

  // Size change shifts later table addresses
  const changedProject = core.createDemoProject();
  changedProject.tables[0].value = 'BSSEMBLER DATA PACKER CHANGED';
  const changedLayout = core.planLayout(changedProject);
  eq(changedLayout.tables[0].size, 30);
  const prefixed = '; user header\nvar CUSTOM = 42\n' + src;
  const shifted = core.patchSourceConstants(prefixed, changedLayout.manifest);
  eq(shifted.changed, true);
  ok(shifted.text.indexOf('; user header\nvar CUSTOM = 42\n') === 0, 'unrelated lines preserved');
  ok(shifted.text.indexOf('var TITLE_STR_SIZE:u16 = 30u16') >= 0, 'size constant updated');
  ok(shifted.text.indexOf('var TITLE_STR_ADDR:u16 = 3200u16') >= 0, 'unshifted address kept');
  const hintChange = shifted.changes.find((c) => c.name === 'HINT_STR_ADDR');
  ok(hintChange, 'HINT_STR_ADDR change recorded');
  eq(hintChange.oldValue, 3222);
  eq(hintChange.newValue, 3230);
  eq(hintChange.kind, 'updated');
  ok(hintChange.oldLine.indexOf('3222u16') >= 0 && hintChange.newLine.indexOf('3230u16') >= 0, 'change carries old/new lines');
  ok(shifted.summary.indexOf('updated') >= 0, 'shift summary mentions updates');
  ok(shifted.text.indexOf('var CUSTOM = 42') >= 0, 'custom var untouched');

  // Added table appends missing constants
  const withExtra = core.createDemoProject();
  const extra = core.addTable(withExtra, 'u16', { label: 'EXTRA_TABLE', values: [1, 2, 3] });
  eq(extra.label, 'EXTRA_TABLE');
  const extraLayout = core.planLayout(withExtra);
  const addedPatch = core.patchSourceConstants(src, extraLayout.manifest);
  eq(addedPatch.changed, true);
  ok(addedPatch.added.length >= 4, 'new table constants appended');
  ok(addedPatch.added.some((c) => c.name === 'EXTRA_TABLE_ADDR'), 'new table ADDR appended');
  ok(addedPatch.added.some((c) => c.name === 'EXTRA_TABLE_SIZE'), 'new table SIZE appended');
  ok(addedPatch.text.indexOf('var EXTRA_TABLE_ADDR:u16 = ') >= 0, 'appended ADDR line present');
  ok(addedPatch.text.indexOf('; --- Bssembler Data Packer constants (appended by Patch source) ---') >= 0, 'append header present');
  const addedAgain = core.patchSourceConstants(addedPatch.text, extraLayout.manifest);
  eq(addedAgain.changed, false);
  eq(addedAgain.added.length, 0);

  // appendMissing false does not append
  const partialSrc = 'var TITLE_STR_ADDR:u16 = 3200u16\n';
  const noAppend = core.patchSourceConstants(partialSrc, extraLayout.manifest, { appendMissing: false });
  eq(noAppend.changed, false);
  eq(noAppend.added.length, 0);
  eq(noAppend.text, partialSrc);
  eq(noAppend.missing.length, extraLayout.constants.length - 1);
  ok(noAppend.warnings.length === 1 && noAppend.warnings[0].indexOf('not present') >= 0, 'missing constants warning with append disabled');

  // Marked block replacement
  const markedSrc = '; before\n' + core.CONST_START_MARKER + '\nvar OLD:u16 = 1u16\nvar TITLE_STR_ADDR:u16 = 1u16\n' + core.CONST_END_MARKER + '\n; after\n';
  const blockPatch = core.patchSourceConstants(markedSrc, manifest);
  eq(blockPatch.blockReplaced, true);
  eq(blockPatch.blockChanged, true);
  eq(blockPatch.changed, true);
  ok(blockPatch.text.indexOf('var OLD:u16') < 0, 'old marked block body removed');
  ok(blockPatch.text.indexOf(core.CONST_START_MARKER) === blockPatch.text.indexOf('; before\n') + '; before\n'.length, 'start marker preserved in place');
  ok(blockPatch.text.indexOf(core.CONST_END_MARKER) > blockPatch.text.indexOf('var TITLE_STR_ADDR'), 'end marker stays after constants');
  ok(blockPatch.text.indexOf('; after\n') > blockPatch.text.indexOf(core.CONST_END_MARKER), 'trailing text preserved');
  const blockTypes = blockPatch.changes.map((c) => c.kind);
  eq(blockTypes, ['block']);
  const blockAgain = core.patchSourceConstants(blockPatch.text, manifest);
  eq(blockAgain.blockReplaced, true);
  eq(blockAgain.blockChanged, false);
  eq(blockAgain.changed, false);
  eq(blockAgain.text, blockPatch.text);

  // Unmatched markers
  const badStart = '; hi\n' + core.CONST_START_MARKER + '\nvar X = 1\n';
  const badStartPatch = core.patchSourceConstants(badStart, manifest, { appendMissing: false });
  eq(badStartPatch.blockReplaced, false);
  ok(badStartPatch.warnings.some((w) => w.indexOf('without a matching end marker') >= 0), 'orphan start marker warning');
  const badEnd = '; hi\n' + core.CONST_END_MARKER + '\n';
  const badEndPatch = core.patchSourceConstants(badEnd, manifest, { appendMissing: false });
  eq(badEndPatch.blockReplaced, false);
  ok(badEndPatch.warnings.some((w) => w.indexOf('without a matching start marker') >= 0), 'orphan end marker warning');

  // Untyped managed var and hex values
  const untypedSrc = 'var TITLE_STR_ADDR = 1\n';
  const untypedPatch = core.patchSourceConstants(untypedSrc, manifest, { appendMissing: false });
  eq(untypedPatch.changed, true);
  eq(untypedPatch.updated.length, 1);
  eq(untypedPatch.updated[0].oldValue, 1);
  eq(untypedPatch.updated[0].newValue, 3200);
  ok(untypedPatch.text.indexOf('var TITLE_STR_ADDR = 3200') === 0, 'untyped var updated while preserving syntax');
  const hexSrc = 'var TITLE_STR_ADDR:u16 = 0x0C80u16\nvar HINT_STR_ADDR:u16 = 0x0C81u16\n';
  const hexPatch = core.patchSourceConstants(hexSrc, manifest, { appendMissing: false });
  eq(hexPatch.unchanged, ['TITLE_STR_ADDR']);
  eq(hexPatch.updated.length, 1);
  eq(hexPatch.updated[0].name, 'HINT_STR_ADDR');
  eq(hexPatch.updated[0].oldValue, 3201);
  eq(hexPatch.updated[0].newValue, 3222);
  ok(hexPatch.text.indexOf('var HINT_STR_ADDR:u16 = 3222u16') >= 0, 'hex constant rewritten as decimal');

  // Empty source
  const emptyPatch = core.patchSourceConstants('', manifest);
  eq(emptyPatch.changed, true);
  eq(emptyPatch.added.length, 44);
  ok(emptyPatch.text.endsWith('\n'), 'empty source append ends with newline');
  ok(emptyPatch.text.indexOf('var DATA_BASE:u16 = 3200u16') >= 0, 'empty source gets constants');
  const emptyNoAppend = core.patchSourceConstants('', manifest, { appendMissing: false });
  eq(emptyNoAppend.changed, false);
  eq(emptyNoAppend.text, '');
  eq(emptyNoAppend.missing.length, 44);

  // No trailing newline preserved when no append
  const noTrailSrc = '; comment\nvar TITLE_STR_ADDR:u16 = 3200u16';
  const noTrailPatch = core.patchSourceConstants(noTrailSrc, manifest, { appendMissing: false });
  eq(noTrailPatch.changed, false);
  eq(noTrailPatch.text, noTrailSrc);

  // CRLF preserved
  const crlfSrc = '; head\r\n' + core.CONST_START_MARKER + '\r\nvar OLD:u16 = 1u16\r\n' + core.CONST_END_MARKER + '\r\nvar TITLE_STR_ADDR:u16 = 1u16\r\n';
  const crlfPatch = core.patchSourceConstants(crlfSrc, manifest, { appendMissing: false });
  ok(crlfPatch.changed, 'CRLF source patched');
  ok(crlfPatch.text.indexOf('\r\n') >= 0, 'CRLF preserved');
  ok(crlfPatch.text.replace(/\r\n/g, '').indexOf('\n') < 0, 'no bare LF in CRLF output');
  ok(crlfPatch.text.indexOf('var TITLE_STR_ADDR:u16 = 3200u16\r\n') >= 0, 'CRLF line updated');

  // -------------------------------------------------------------------------
  // Layout warnings for many constants (register pressure)
  // -------------------------------------------------------------------------
  proj = makeBaseProject('ManyTables', { dataBase: 40000, codeReserve: 40000 });
  for (let i = 0; i < 25; i++) core.addTable(proj, 'bytes', { label: 'R' + i, placement: 'rom', values: [i, 1] });
  lay = core.planLayout(proj);
  ok(lay.constants.length >= 25 * 5, 'many tables produce many constants');
  ok(lay.warnings.some((w) => w.indexOf('registers') >= 0), 'register pressure warning fires');

  // -------------------------------------------------------------------------
  // Async Bscript compilation smoke (soundEditor/sound-core.js)
  // -------------------------------------------------------------------------
  const soundPath = path.join(__dirname, '..', 'soundEditor', 'sound-core.js');
  if (fs.existsSync(soundPath)) {
    const soundCore = require(soundPath);
    const demoCompiled = await soundCore.assembleBscript(ex.snippet);
    ok(demoCompiled.bytes.length > 0, 'demo snippet compiles with Bscript compiler');
    ok(demoCompiled.bssembly.indexOf('SET16') >= 0, 'compiled snippet contains SET16 instructions');

    const constantsCompiled = await soundCore.assembleBscript(constantsText);
    ok(constantsCompiled.bytes.length > 0, 'constants snippet compiles standalone');

    const compactCompiled = await soundCore.assembleBscript(compactSnippet);
    ok(compactCompiled.bytes.length > 0, 'compact nibble loader compiles');

    const over4kCompiled = await soundCore.assembleBscript(over4kSnippet);
    ok(over4kCompiled.bytes.length > 0, 'ramh16 over-4KB snippet compiles');

    const patchedCompiled = await soundCore.assembleBscript(shifted.text);
    ok(patchedCompiled.bytes.length > 0, 'patched source compiles');

    const addedCompiled = await soundCore.assembleBscript(addedPatch.text);
    ok(addedCompiled.bytes.length > 0, 'source patched with appended table constants compiles');

    const romOnlySnippet = romEx.snippet;
    const romCompiled = await soundCore.assembleBscript(romOnlySnippet);
    ok(romCompiled.bytes.length > 0, 'ROM-only snippet compiles');

    const emptyCompiled = await soundCore.assembleBscript(emptyEx.snippet);
    ok(emptyCompiled.bytes.length > 0, 'empty-project snippet compiles');
  } else {
    ok(true, 'soundEditor/sound-core.js not available, skipped compiler smoke');
  }

  console.log('Data Packer core tests passed: ' + checks + ' checks');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
