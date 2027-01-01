/* Headless checks for the Bssembler project workflow core.
 * Run with: node tests/project-workflow-test.js
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../src/ide/project-workflow-core.js');

function utf8Length(text) {
  return new TextEncoder().encode(text).length;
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
  function throws(fn, pattern, msg) {
    assert.throws(fn, pattern, msg || 'expected throw');
    checks++;
  }
  function bytesEq(a, b, msg) {
    eq(Array.from(a), Array.from(b), msg);
  }

  // -------------------------------------------------------------------------
  // Text / colors / base64
  // -------------------------------------------------------------------------
  eq(core.FORMAT, 'bsproj');
  eq(core.VERSION, 1);
  eq(core.DEFAULT_PALETTE.length, 16);
  eq(core.normalizeHexColor('#abc'), '#AABBCC');
  eq(core.normalizeHexColor(' #12abef '), '#12ABEF');
  eq(core.normalizeHexColor('not-a-color', '#123456'), '#123456');
  eq(core.normalizeHexColor('not-a-color'), '#000000');
  const pal = core.normalizePalette(['#fff', '#000']);
  eq(pal.length, 16);
  eq(pal[0], '#FFFFFF');
  eq(pal[1], '#000000');
  eq(pal[2], core.DEFAULT_PALETTE[2]);
  eq(core.slugify('My Cool Project! 2'), 'my-cool-project-2');
  eq(core.slugify('   '), 'project');
  eq(core.basename('C:\\folder\\main.bs'), 'main.bs');
  eq(core.basename('/a/b/song.bssound.json'), 'song.bssound.json');
  eq(core.cleanText('a\u0000b'), 'ab');
  eq(core.cleanName('a/b:c*d?', 'fallback'), 'a_b_c_d_');
  eq(core.cleanName('', 'fallback'), 'fallback');

  const unicode = 'Hello π ≤ 65535 — line\n2';
  const encoded = core.utf8Encode(unicode);
  eq(core.utf8Decode(encoded), unicode);
  ok(encoded.length > unicode.length, 'UTF-8 multibyte encoding');
  const b64 = core.bytesToBase64(encoded);
  bytesEq(core.base64ToBytes(b64), encoded, 'base64 roundtrip');
  const b64url = core.base64UrlEncode(encoded);
  ok(!/[+/=]/.test(b64url), 'base64url has no + / =');
  bytesEq(core.base64UrlDecode(b64url), encoded, 'base64url roundtrip');

  // -------------------------------------------------------------------------
  // LZ compression
  // -------------------------------------------------------------------------
  const samples = [
    new Uint8Array(0),
    new Uint8Array([0]),
    new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
    core.utf8Encode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
    core.utf8Encode('abcabcabcabcabcabcabcabcabcabcabcabcabcabc'),
    core.utf8Encode(unicode.repeat(40)),
    core.utf8Encode('The quick brown fox jumps over the lazy dog. '.repeat(120)),
  ];
  let seed = 123456789;
  const randomBytes = new Uint8Array(2048);
  for (let i = 0; i < randomBytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    randomBytes[i] = seed >>> 24;
  }
  samples.push(randomBytes);
  for (const sample of samples) {
    const compressed = core.lzCompressBytes(sample);
    const restored = core.lzDecompressBytes(compressed);
    bytesEq(restored, sample, 'LZ roundtrip length ' + sample.length);
  }
  const repeated = core.lzCompressBytes(core.utf8Encode('abcabcabcabcabcabcabcabcabcabcabcabcabcabc'));
  ok(repeated.length < 20, 'repetitive payload compresses small (' + repeated.length + ')');
  const longText = core.utf8Encode('Hello Bssembler! '.repeat(500));
  const longCompressed = core.lzCompressBytes(longText);
  ok(longCompressed.length < longText.length / 4, 'long repetitive text compresses well');
  throws(() => core.lzDecompressBytes(new Uint8Array([1, 2])), /too short/);
  throws(() => core.lzDecompressBytes(new Uint8Array([5, 0, 0, 0, 0, 66])), /Truncated|Invalid/);
  // Back-reference cannot point before start of output.
  throws(() => core.lzDecompressBytes(new Uint8Array([3, 0, 0, 0, 1, 0, 0])), /Invalid back-reference/);

  // -------------------------------------------------------------------------
  // ROM helpers
  // -------------------------------------------------------------------------
  const emptyRom = core.summarizeBsrom('');
  eq(emptyRom.valid, false);
  eq(emptyRom.banks, 0);
  const sampleRom = [
    'BSROM 1',
    '; comment',
    'BANK 0 4',
    'AQIDBA==',
    'BANK 2 3',
    '//8AAAA=',
    '',
  ].join('\n');
  const romSummary = core.summarizeBsrom(sampleRom);
  eq(romSummary.valid, true);
  eq(romSummary.banks, 2);
  eq(romSummary.bytes, 7);
  eq(romSummary.bankNumbers, [0, 2]);
  const legacyRom = core.summarizeBsrom('1010 0101');
  eq(legacyRom.valid, true);
  eq(legacyRom.legacy, true);
  eq(legacyRom.bytes, 1);
  eq(core.summarizeBsrom('not a rom').valid, false);
  const normalizedRom = core.normalizeRom(sampleRom);
  eq(normalizedRom.format, 'BSROM 1');
  eq(normalizedRom.valid, true);
  eq(normalizedRom.bytes, 7);
  eq(core.normalizeRom('   '), null);
  eq(core.normalizeRom({ bsrom: sampleRom }).banks, 2);

  // -------------------------------------------------------------------------
  // Asset inference / normalization
  // -------------------------------------------------------------------------
  eq(core.inferAssetFormat('song.bssound.json', '{}'), { kind: 'sound', format: 'bssound' });
  eq(core.inferAssetFormat('hero.bssprites.json', '{}'), { kind: 'sprite', format: 'bssprites' });
  eq(core.inferAssetFormat('tables.bspack.json', '{}'), { kind: 'data', format: 'bspack' });
  eq(core.inferAssetFormat('rom.bsrom', ''), { kind: 'rom', format: 'bsrom' });
  eq(core.inferAssetFormat('main.bs', ''), { kind: 'source', format: 'bscript' });
  eq(core.inferAssetFormat('palette.json', '["#000000"]'), { kind: 'palette', format: 'palette' });
  eq(core.inferAssetFormat('mystery.json', '{"patterns":[],"sfx":[]}'), { kind: 'sound', format: 'bssound' });
  eq(core.inferAssetFormat('mystery.json', '{"sprite":{},"tileset":{}}'), { kind: 'sprite', format: 'bssprites' });
  eq(core.inferAssetFormat('mystery.json', '{"tables":[]}'), { kind: 'data', format: 'bspack' });
  eq(core.inferAssetFormat('plain.txt', 'hi'), { kind: 'text', format: 'text' });
  eq(core.inferAssetFormat('blob.bin', ''), { kind: 'asset', format: 'binary' });
  const assets = core.normalizeAssets([
    { name: 'dir/a.bssound.json', content: '{"a":1}' },
    { name: 'a.bssound.json', content: '{"a":2}' },
    { name: 'a.bssound.json', content: '{"a":3}' },
    null,
  ]);
  eq(assets.length, 3);
  eq(assets[0].name, 'a.bssound.json');
  eq(assets[0].kind, 'sound');
  eq(assets[1].name, 'a-2.bssound.json');
  eq(assets[2].name, 'a-3.bssound.json');
  eq(assets[0].size, 7);

  // -------------------------------------------------------------------------
  // Project normalization / serialization
  // -------------------------------------------------------------------------
  const base = core.createProject({
    name: '  Demo <Project>  ',
    description: 'A test project',
    source: 'var x = 1\nout(x)',
    rom: { text: sampleRom },
    palette: ['#fff'],
    assets: [{ name: 'snd.bssound.json', content: '{"format":"bssound"}' }],
    tags: ['game', ' test ', ''],
    author: 'Ada',
  });
  eq(base.format, 'bsproj');
  eq(base.version, 1);
  eq(base.name, 'Demo _Project_');
  eq(base.entry, 'main.bs');
  eq(base.source, 'var x = 1\nout(x)');
  eq(base.rom.valid, true);
  eq(base.rom.bytes, 7);
  eq(base.palette[0], '#FFFFFF');
  eq(base.assets.length, 1);
  eq(base.assets[0].name, 'snd.bssound.json');
  eq(base.assets[0].kind, 'sound');
  eq(base.tags, ['game', 'test']);
  eq(base.author, 'Ada');
  ok(base.createdAt && base.updatedAt, 'timestamps present');
  const json = core.projectToJson(base, false);
  ok(json.includes('\n  "source"'), 'pretty JSON by default');
  const parsed = core.parseProjectJson(json);
  eq(parsed.name, base.name);
  eq(parsed.source, base.source);
  eq(parsed.rom.text, base.rom.text);
  eq(parsed.assets[0].content, base.assets[0].content);
  eq(core.projectToJson(base, true).includes('\n'), false, 'compact JSON when requested');
  ok(core.parseProjectJson('\uFEFF' + core.projectToJson(base, true)).name === base.name, 'BOM accepted');
  throws(() => core.parseProjectJson('not json'), /not valid JSON/);
  throws(() => core.parseProjectJson('[]'), /must be a JSON object/);
  throws(() => core.parseProjectJson('{"format":"other"}'), /Unsupported project format/);
  throws(() => core.parseProjectJson('{"version":99}'), /newer than supported/);

  const summary = core.summarizeProject(base);
  eq(summary.name, base.name);
  eq(summary.sourceLines, 2);
  eq(summary.sourceBytes, utf8Length(base.source));
  eq(summary.romBanks, 2);
  eq(summary.assetCount, 1);
  eq(summary.paletteCount, 16);
  ok(summary.assetBytes > 0, 'asset byte count');

  // -------------------------------------------------------------------------
  // Multi-file import
  // -------------------------------------------------------------------------
  const multi = core.buildProjectFromFiles([
    { name: 'main.bs', text: 'out(42)' },
    { name: 'extra.bs', text: '; helper' },
    { name: 'art.bsrom', text: sampleRom },
    { name: 'song.bssound.json', text: '{"format":"bssound"}' },
    { name: 'hero.bssprites.json', text: '{"format":"bssprites"}' },
    { name: 'palette.json', text: '["#010203","#040506"]' },
    { name: 'ignored.pdf', text: 'x' },
  ]);
  ok(multi.project, 'multi-file project built');
  eq(multi.project.name, 'main');
  eq(multi.project.source, 'out(42)');
  eq(multi.project.entry, 'main.bs');
  eq(multi.project.rom.valid, true);
  eq(multi.project.palette[0], '#010203');
  eq(multi.project.assets.length, 3);
  ok(multi.project.assets.some(a => a.name === 'extra.bs' && a.kind === 'source'), 'extra source kept as asset');
  ok(multi.project.assets.some(a => a.name === 'song.bssound.json' && a.kind === 'sound'), 'sound asset detected');
  eq(multi.warnings.length, 1);
  ok(/ignored\.pdf/.test(multi.warnings[0]), 'unsupported warning');
  eq(multi.consumed.length, 6);
  // Exported palette.json object format is accepted on re-import.
  const paletteObjImport = core.buildProjectFromFiles([
    { name: 'main.bs', text: 'ext()' },
    { name: 'palette.json', text: '{"palette":["#010203","#aabbcc"]}' },
  ]);
  eq(paletteObjImport.project.palette[0], '#010203');
  eq(paletteObjImport.project.palette[1], '#AABBCC');
  // Default source name stays main.bs when only one source.
  const single = core.buildProjectFromFiles([{ name: 'game.bs', text: 'ext()' }]);
  eq(single.project.entry, 'game.bs');
  eq(single.project.name, 'game');
  // Existing project bundle takes precedence and merges assets.
  const bundle = core.buildProjectFromFiles([
    { name: 'demo.bsproj.json', text: core.projectToJson(base, true) },
    { name: 'extra.bssound.json', text: '{"format":"bssound"}' },
  ]);
  eq(bundle.project.name, base.name);
  eq(bundle.project.assets.length, 2);
  // Invalid project JSON reports error.
  const badBundle = core.buildProjectFromFiles([{ name: 'bad.bsproj.json', text: '{oops' }]);
  ok(badBundle.errors.length >= 1, 'invalid bundle error');
  eq(badBundle.project, null);
  const emptyBundle = core.buildProjectFromFiles([]);
  ok(emptyBundle.errors.length >= 1, 'empty import error');

  // -------------------------------------------------------------------------
  // Share tokens / URLs
  // -------------------------------------------------------------------------
  const shareProject = core.createProject({
    name: 'Share Me',
    description: 'Self-contained link test',
    author: 'Tester',
    source: '; shared project\n' + 'out(1)\n'.repeat(120),
    assembly: 'OUT 1\n'.repeat(40),
    rom: { text: sampleRom },
    palette: ['#112233', '#445566'],
    assets: [
      { name: 'tune.bssound.json', content: JSON.stringify({ format: 'bssound', patterns: [] }).repeat(8) },
      { name: 'tiles.bssprites.json', content: JSON.stringify({ format: 'bssprites', sprite: {}, tileset: {} }) },
    ],
    tags: ['share', 'roundtrip'],
  });
  const token = core.encodeShareToken(shareProject);
  ok(token.startsWith('LZ1.'), 'token prefix');
  ok(!/[+/=]/.test(token.slice(4)), 'token is URL-safe');
  ok(token.length < core.utf8Encode(core.projectToJson(shareProject, true)).length, 'token shorter than raw JSON');
  const decoded = core.decodeShareToken(token);
  eq(decoded.name, 'Share Me');
  eq(decoded.source, shareProject.source);
  eq(decoded.assembly, shareProject.assembly);
  eq(decoded.rom.text, sampleRom);
  eq(decoded.rom.valid, true);
  eq(decoded.palette[0], '#112233');
  eq(decoded.assets.length, 2);
  eq(decoded.assets[0].content, shareProject.assets[0].content);
  eq(decoded.tags, ['share', 'roundtrip']);
  eq(decoded.author, 'Tester');
  throws(() => core.decodeShareToken(''), /Empty/);
  throws(() => core.decodeShareToken('nope'), /Unsupported/);
  throws(() => core.decodeShareToken('LZ1.%%%%'), /Invalid|Truncated|Compressed|JSON/);
  const url = core.encodeShareUrl(shareProject, 'http://127.0.0.1:8000/index.html?x=1#old');
  ok(url.startsWith('http://127.0.0.1:8000/index.html?x=1#proj='), 'share URL shape');
  eq(core.extractShareTokenFromUrl(url), token);
  eq(core.extractShareTokenFromUrl('http://x/?proj=' + encodeURIComponent(token)), token);
  eq(core.extractShareTokenFromUrl('http://x/?project=' + encodeURIComponent(token) + '#tab'), token);
  eq(core.extractShareTokenFromUrl('#proj=' + encodeURIComponent(token)), token);
  eq(core.extractShareTokenFromUrl('http://x/index.html'), '');
  const fromUrl = core.decodeShareToken(core.extractShareTokenFromUrl(url));
  eq(fromUrl.name, 'Share Me');
  eq(fromUrl.source, shareProject.source);
  // Empty project share
  const emptyProject = core.createProject({});
  eq(core.decodeShareToken(core.encodeShareToken(emptyProject)).name, 'Untitled project');

  // -------------------------------------------------------------------------
  // Export bundle
  // -------------------------------------------------------------------------
  const exported = core.exportFiles(shareProject);
  ok(exported.some(f => f.name === 'share-me.bsproj.json' && f.mime === 'application/json'), 'project bundle exported');
  ok(exported.some(f => f.name === 'main.bs' && f.text === shareProject.source), 'source exported');
  ok(exported.some(f => f.name === 'share-me.bsrom' && f.text === sampleRom), 'rom exported');
  ok(exported.some(f => f.name === 'palette.json' && JSON.parse(f.text).palette.length === 16), 'palette exported');
  ok(exported.some(f => f.name === 'tune.bssound.json'), 'asset exported');
  const bundleFile = exported.find(f => f.name.endsWith('.bsproj.json'));
  eq(core.parseProjectJson(bundleFile.text).assets.length, 2);
  eq(core.exportFiles(core.createProject({})).filter(f => f.name === 'main.bs').length, 0, 'no empty source file');

  // -------------------------------------------------------------------------
  // Recent files
  // -------------------------------------------------------------------------
  let recent = [];
  for (let i = 0; i < 15; i++) {
    recent = core.pushRecent(recent, {
      key: 'example:file' + i,
      name: 'File ' + i,
      kind: 'example',
      source: 'out(' + i + ')',
    });
  }
  eq(recent.length, core.MAX_RECENT);
  eq(recent[0].name, 'File 14');
  eq(recent[recent.length - 1].name, 'File 3');
  // Dedupe updates and moves to front.
  recent = core.pushRecent(recent, { key: 'example:file10', name: 'File 10 updated', kind: 'example', source: 'out(10)' });
  eq(recent.length, core.MAX_RECENT);
  eq(recent[0].name, 'File 10 updated');
  eq(recent.filter(r => r.key === 'example:file10').length, 1);
  eq(recent[1].name, 'File 14');
  // Normalization of bad entries.
  eq(core.normalizeRecentEntry(null), null);
  const norm = core.normalizeRecentEntry({ name: 'Bad\u0000Name', kind: 'local' });
  eq(norm.name, 'BadName');
  ok(norm.updatedAt, 'recent gets timestamp');
  // Budget trimming keeps newest and truncates oversized entries.
  const huge = 'x'.repeat(core.MAX_RECENT_BYTES + 5000);
  const bigList = core.pushRecent([{ key: 'old', name: 'Old', source: 'out(1)' }], { key: 'huge', name: 'Huge', kind: 'project', source: huge, project: { name: 'Huge', source: huge } });
  ok(bigList.length >= 1, 'recent list remains');
  eq(bigList[0].name, 'Huge');
  eq(bigList[0].project, null, 'oversized embedded project dropped');
  ok(JSON.stringify(bigList).length < core.MAX_RECENT_BYTES + 10000, 'recent list bounded');
  // Serialization safety: invalid JSON in localStorage handled by normalize recent.
  eq(core.normalizeRecentEntry({ key: 'k', name: 'n', source: 's', project: { name: 'p', source: 's' } }).source, 's');

  // -------------------------------------------------------------------------
  // Gallery index normalization
  // -------------------------------------------------------------------------
  const gallery = core.normalizeGalleryIndex({ items: [
    { id: 'a', title: 'A', file: 'a.bs', tags: ['x', 'y'], category: 'Games', thumbnail: 'thumbnails/a.svg' },
    { title: 'B', file: 'b.bs' },
    { title: 'no file' },
    null,
  ] });
  eq(gallery.length, 2);
  eq(gallery[0].id, 'a');
  eq(gallery[0].category, 'Games');
  eq(gallery[0].tags, ['x', 'y']);
  eq(gallery[1].title, 'B');
  eq(gallery[1].category, 'example');
  eq(core.normalizeGalleryIndex(['bad']).length, 0);

  // -------------------------------------------------------------------------
  // Direct Sound Studio -> main editor handoff payloads
  // -------------------------------------------------------------------------
  const handoffRom = 'BSROM 1\n; test\nBANK 0 4\nAQIDBA==\n';
  const sourceText = '; line 1\nvar x = 0\nout(x)\n';
  const exportApplied = core.applyMainEditorHandoff({
    v: 1, source: 'soundStudio', kind: 'export', name: 'Scheduler Demo',
    filename: 'scheduler-demo.bs', sourceText: sourceText, romText: handoffRom,
  });
  ok(exportApplied.ok, 'export handoff applies');
  eq(exportApplied.action, 'replace');
  eq(exportApplied.project.name, 'Scheduler Demo');
  eq(exportApplied.project.entry, 'scheduler-demo.bs');
  eq(exportApplied.project.source, sourceText, 'source newlines preserved');
  ok(exportApplied.project.rom && exportApplied.project.rom.valid, 'handoff ROM is valid');
  eq(exportApplied.project.rom.text, handoffRom);
  eq(exportApplied.hasRom, true);
  const sourceOnlyApplied = core.applyMainEditorHandoff({
    v: 1, source: 'soundStudio', kind: 'export', name: 'No ROM', filename: 'n.bs', sourceText: 'ext()\n', romText: null,
  });
  ok(sourceOnlyApplied.ok && !sourceOnlyApplied.project.rom && !sourceOnlyApplied.hasRom, 'source-only handoff has no ROM');
  const withAssetApplied = core.applyMainEditorHandoff({
    v: 1, source: 'soundStudio', kind: 'export', name: 'With Asset', filename: 'a.bs', sourceText: 'ext()\n',
    asset: { name: 'demo.bssound.json', kind: 'sound', format: 'bssound', content: '{"format":"bssound","patterns":[],"sfx":[]}' },
  });
  ok(withAssetApplied.ok, 'export handoff can carry an asset');
  eq(withAssetApplied.project.assets.length, 1);
  eq(withAssetApplied.project.assets[0].kind, 'sound');

  const soundJson = JSON.stringify({ format: 'bssound', version: 1, title: 'Demo', patterns: [], sfx: [{ id: 's', priority: 64, events: [] }] }, null, 2);
  const attachApplied = core.applyMainEditorHandoff({
    v: 1, source: 'soundStudio', kind: 'attach-sound-project', name: 'Demo', filename: 'demo.bssound.json',
    asset: { name: 'demo.bssound.json', kind: 'sound', format: 'bssound', content: soundJson, description: 'desc' },
  });
  ok(attachApplied.ok, 'attach handoff applies');
  eq(attachApplied.action, 'attach');
  eq(attachApplied.asset.name, 'demo.bssound.json');
  eq(attachApplied.asset.kind, 'sound');
  eq(attachApplied.asset.format, 'bssound');
  eq(attachApplied.asset.content, soundJson, 'asset content preserved verbatim');
  eq(attachApplied.asset.description, 'desc');
  const attachNoExt = core.applyMainEditorHandoff({
    v: 1, source: 'soundStudio', kind: 'attach-sound-project', name: 'Mix', filename: 'mix', asset: { name: 'mix', content: soundJson },
  });
  ok(attachNoExt.ok, 'attach handoff normalizes filename');
  eq(attachNoExt.asset.name, 'mix.bssound.json');
  eq(attachNoExt.asset.kind, 'sound');
  eq(attachNoExt.asset.format, 'bssound');

  ok(!core.applyMainEditorHandoff(null).ok, 'missing handoff payload rejected');
  ok(!core.applyMainEditorHandoff({}).ok, 'empty handoff payload rejected');
  ok(!core.applyMainEditorHandoff({ v: 2, source: 'soundStudio', kind: 'export', sourceText: 'x' }).ok, 'future handoff version rejected');
  ok(!core.applyMainEditorHandoff({ v: 1, source: 'other', kind: 'export', sourceText: 'x' }).ok, 'unknown source rejected');
  ok(!core.applyMainEditorHandoff({ v: 1, source: 'soundStudio', kind: 'nope', sourceText: 'x' }).ok, 'unknown handoff kind rejected');
  ok(!core.applyMainEditorHandoff({ v: 1, source: 'soundStudio', kind: 'export', sourceText: '   ' }).ok, 'empty source rejected');
  ok(!core.applyMainEditorHandoff({ v: 1, source: 'soundStudio', kind: 'export', sourceText: 'x', romText: 'not a rom' }).ok, 'invalid ROM rejected');
  ok(!core.applyMainEditorHandoff({ v: 1, source: 'soundStudio', kind: 'attach-sound-project', asset: { name: 'bad.bssound.json', content: '{bad json' } }).ok, 'malformed sound JSON rejected');
  ok(!core.applyMainEditorHandoff({ v: 1, source: 'soundStudio', kind: 'attach-sound-project', asset: { name: 'bad.bssound.json', content: '{"patterns":"nope","sfx":[]}' } }).ok, 'non-sound JSON rejected');
  ok(!core.applyMainEditorHandoff({ v: 1, source: 'soundStudio', kind: 'attach-sound-project', asset: { name: 'bad.bssound.json', content: '' } }).ok, 'empty sound asset rejected');

  // -------------------------------------------------------------------------
  // Repository data checks (gallery metadata and templates)
  // -------------------------------------------------------------------------
  const root = path.resolve(__dirname, '..');
  const galleryFile = JSON.parse(fs.readFileSync(path.join(root, 'examples', 'gallery.json'), 'utf8'));
  const galleryItems = core.normalizeGalleryIndex(galleryFile);
  ok(galleryItems.length >= 12, 'gallery has a substantial set of examples');
  for (const item of galleryItems) {
    ok(fs.existsSync(path.join(root, 'examples', item.file)), 'example file exists: ' + item.file);
    if (item.rom) ok(fs.existsSync(path.join(root, 'examples', item.rom)), 'rom file exists: ' + item.rom);
    if (item.thumbnail) ok(fs.existsSync(path.join(root, 'examples', item.thumbnail)), 'thumbnail exists: ' + item.thumbnail);
    ok(item.title.length > 0 && item.description.length > 0, 'example metadata present: ' + item.file);
  }
  const categories = new Set(galleryItems.map(i => i.category));
  ok(categories.has('Games') && categories.has('3D') && categories.has('Sound'), 'gallery categories cover games/3D/sound');
  const thumbDir = path.join(root, 'examples', 'thumbnails');
  const thumbFiles = fs.readdirSync(thumbDir).filter(f => f.endsWith('.svg'));
  ok(thumbFiles.length >= 12, 'thumbnail files present');
  for (const f of thumbFiles) {
    const svg = fs.readFileSync(path.join(thumbDir, f), 'utf8');
    ok(svg.startsWith('<svg') || svg.startsWith('<?xml'), 'valid SVG start: ' + f);
    ok(svg.includes('</svg>'), 'valid SVG end: ' + f);
  }

  const templateIndex = JSON.parse(fs.readFileSync(path.join(root, 'templates', 'index.json'), 'utf8'));
  ok(Array.isArray(templateIndex.templates) && templateIndex.templates.length >= 4, 'template index entries');
  const templateCats = new Set();
  for (const t of templateIndex.templates) {
    const sourcePath = path.join(root, 'templates', t.file);
    ok(fs.existsSync(sourcePath), 'template file exists: ' + t.file);
    const src = fs.readFileSync(sourcePath, 'utf8');
    ok(src.trim().length > 0, 'template non-empty: ' + t.file);
    templateCats.add(t.category);
  }
  ok(templateCats.has('Games') && templateCats.has('Effects') && templateCats.has('Sound') && templateCats.has('ROM Assets'), 'template categories cover roadmap kinds');

  // Compile every template with the real in-repo compiler if available.
  const compiler = require('../soundEditor/sound-core.js');
  ok(typeof compiler.assembleBscript === 'function', 'compiler smoke available');
  for (const t of templateIndex.templates) {
    const src = fs.readFileSync(path.join(root, 'templates', t.file), 'utf8');
    const result = await compiler.assembleBscript(src);
    ok(result.bytes.length > 0, 'template compiles: ' + t.file);
    ok(result.bits.replace(/\n/g, '').length === result.bytes.length * 8, 'template bits length: ' + t.file);
  }

  // Verify project workflow browser script references expected DOM hooks only
  // statically (no browser needed).
  const browserScript = fs.readFileSync(path.join(root, 'src', 'ide', 'project-workflow.js'), 'utf8');
  ok(browserScript.includes('BssProjectCore'), 'browser script uses core');
  ok(browserScript.includes('project-open'), 'browser script adds Projects button');
  ok(browserScript.includes('#proj='), 'browser script handles share hash');
  ok(browserScript.includes('bsproj.json'), 'browser script mentions project bundle');
  ok(browserScript.includes('bsMainEditorHandoff'), 'browser script consumes main-editor handoff key');
  ok(browserScript.includes('checkHandoff'), 'browser script handles handoff on load');
  ok(browserScript.includes('handoff=1'), 'browser script checks handoff query flag');
  const missingIds = [];
  const mainHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const usedIds = [...browserScript.matchAll(/\$\('([a-z0-9-]+)'\)/gi)].map(m => m[1]);
  // Dynamically created modal IDs: collect those present in the script template.
  for (const id of new Set(usedIds)) {
    const lit = `id="${id}"`;
    if (!browserScript.includes(lit) && !browserScript.includes(`id = '${id}'`) && !browserScript.includes(`toast.id = '${id}'`) && !mainHtml.includes(lit)) missingIds.push(id);
  }
  eq(missingIds, [], 'every $() id is declared in modal markup or main page');
  const idsInTemplate = [...browserScript.matchAll(/\bid="([a-z0-9-]+)"/gi)].map(m => m[1]);
  const seen = new Set();
  const duplicateIds = [];
  for (const id of idsInTemplate) { if (seen.has(id)) duplicateIds.push(id); seen.add(id); }
  eq(duplicateIds, [], 'no duplicate IDs in project modal markup');

  console.log(`Project workflow core: ${checks} checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
