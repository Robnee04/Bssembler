/* Headless checks for the Sprite & Tile Studio core. Run: node spriteEditor/test-core.js */
'use strict';

const core = require('./sprite-core.js');

let soundCore = null;
try { soundCore = require('../soundEditor/sound-core.js'); } catch (e) { soundCore = null; }

let checks = 0;

function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error((msg || 'values differ') + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
  checks++;
}

function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
  checks++;
}

function throws(fn, pattern, msg) {
  let threw = null;
  try { fn(); } catch (e) { threw = e; }
  if (!threw) throw new Error((msg || 'expected throw') + ': did not throw');
  if (pattern && !pattern.test(threw.message)) {
    throw new Error((msg || 'wrong error') + ': ' + threw.message);
  }
  checks++;
}

function arr(bytes) { return Array.from(bytes); }

function u16le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8)) & 0xffff;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function main() {
  // ------------------------------------------------------------------ palette
  const builtin = core.makePresetPalette('builtin');
  eq(builtin.length, 16);
  eq(builtin[0], '#000000');
  eq(builtin[4], '#ffffff');
  eq(core.makePresetPalette('grayscale')[15], '#ffffff');
  eq(core.makePresetPalette('rainbow').length, 16);
  eq(core.parseHexColor('#abc'), [170, 187, 204]);
  eq(core.rgbToHex(1, 2, 255), '#0102ff');
  eq(core.normalizeHexColor('nonsense', '#123456'), '#123456');
  eq(core.normalizePalette(['#fff']).length, 16);
  eq(core.entityTypeLabel(1), 'Coin');
  eq(core.entityTypeLabel(3), 'Gun');
  eq(core.entityTypeLabel(42), 'Type 42');

  // ------------------------------------------------------------ packing helpers
  const contPixels = core.makePixels(10, 2, 0);
  contPixels[0] = 1;
  contPixels[4] = 1;
  contPixels[9] = 1;
  contPixels[10] = 1;
  const cont = core.packContinuous(contPixels, 10, 2);
  eq(cont.length, 3);
  eq(cont[0] & 0x80, 0x80);
  eq(core.unpackContinuous(cont, 10, 2), contPixels);
  eq(arr(core.packPixels(contPixels, 10, 2, 1)), arr(cont));

  const rowPixels = [
    3, 2, 1, 0, 3,
    1, 1, 0, 2, 1
  ];
  const rows = core.packRows(rowPixels, 5, 2, 2);
  eq(rows.length, 4);
  eq(rows[0], 0xE4);
  eq(rows[1], 0xC0);
  eq(rows[2], 0x52);
  eq(rows[3], 0x40);
  eq(core.unpackRows(rows, 5, 2, 2), rowPixels);
  eq(core.packPixels(rowPixels, 5, 2, 2).length, 4);
  eq(core.packedRowBytes(5, 4), 3);
  eq(core.packedBytesFor(10, 2, 1), 3);
  eq(core.packedBytesFor(5, 2, 2), 4);

  const resized = core.resizePixels([1, 2, 3, 4], 2, 2, 3, 3, 0);
  eq(resized.length, 9);
  eq(resized, [1, 2, 0, 3, 4, 0, 0, 0, 0]);

  // --------------------------------------------------------------- project model
  const blank = core.createProject();
  eq(blank.format, 'bssprites');
  eq(blank.sprite.frames.length, 1);
  eq(blank.sprite.animations[0].frames, ['f1']);
  eq(blank.tileset.tiles.length, 2);
  eq(blank.map.width, 16);
  eq(blank.map.cells.length, 256);
  eq(blank.map.entities.length, 0);
  eq(blank.map.spawn, { x16: 40, y16: 120, angle: 0 });

  const demo = core.createDemoProject();
  eq(demo.title, 'Crystal Vault');
  eq(demo.sprite.frames.length, 4);
  eq(demo.sprite.frames.map(f => f.duration), [140, 110, 90, 110]);
  eq(demo.sprite.animations.length, 2);
  eq(demo.sprite.animations[0].frames, ['f1', 'f2', 'f3', 'f4']);
  eq(demo.sprite.animations[1].frames, ['f1', 'f2', 'f1']);
  eq(demo.tileset.tiles.length, 10);
  eq(demo.tileset.tiles.filter(t => t.wall).map(t => t.name), ['Steel Wall', 'Stone Wall', 'Brick Wall', 'Wood Wall', 'Exit Door']);
  eq(demo.tileset.tiles.filter(t => t.door).length, 1);
  eq(demo.map.width, 16);
  eq(demo.map.height, 16);
  eq(demo.map.entities.length, 10);
  eq(demo.map.entities.map(e => e.type), [1, 1, 1, 1, 1, 1, 1, 1, 2, 3]);
  eq(demo.map.spawn, { x16: 40, y16: 120, angle: 0 });
  eq(demo.map.cells[7 * 16 + 15], 9);
  eq(demo.map.cells[0], 1);

  const roundTrip = core.normalizeProject(JSON.parse(JSON.stringify(demo)));
  eq(roundTrip.title, demo.title);
  eq(roundTrip.sprite.frames.length, 4);
  eq(roundTrip.sprite.animations[1].frames, ['f1', 'f2', 'f1']);
  eq(roundTrip.tileset.tiles.length, 10);
  eq(roundTrip.map.cells.length, 256);

  const weird = core.normalizeProject({
    title: '  Ok  ',
    palette: ['#fff'],
    sprite: {
      width: 9999, height: -5, bpp: 9,
      frames: [{ id: 'x', pixels: [99, -3, 1], duration: 1 }],
      animations: [{ id: 'a', frames: ['x', 'missing', 'x', 'x'] }]
    },
    tileset: {
      tileWidth: 1, tileHeight: 500, bpp: 3,
      tiles: []
    },
    map: {
      width: 200, height: 0, cells: [9, 9],
      entities: [{ id: 'e', type: 999, x16: 99999, y16: -4 }],
      spawn: { x16: 99999, y16: -5, angle: 999 }
    }
  });
  eq(weird.title, 'Ok');
  eq(weird.palette.length, 16);
  eq(weird.sprite.width, core.MAX_SPRITE_DIM);
  eq(weird.sprite.height, 1);
  eq(weird.sprite.bpp, 1);
  eq(weird.sprite.frames[0].pixels.length, 255);
  eq(weird.sprite.frames[0].pixels[0], 1);
  eq(weird.sprite.frames[0].pixels[1], 0);
  eq(weird.sprite.frames[0].pixels[2], 1);
  eq(weird.sprite.frames[0].duration, 10);
  eq(weird.sprite.animations[0].frames, ['x', 'x', 'x']);
  eq(weird.tileset.tileWidth, 2);
  eq(weird.tileset.tileHeight, core.MAX_TILE_DIM);
  eq(weird.tileset.bpp, 4);
  eq(weird.tileset.tiles.length, 1);
  eq(weird.tileset.tiles[0].name, 'Empty');
  eq(weird.map.width, core.MAX_MAP_DIM);
  eq(weird.map.height, 1);
  eq(weird.map.cells.length, core.MAX_MAP_DIM);
  eq(weird.map.entities.length, 1);
  eq(weird.map.entities[0].type, 255);
  eq(weird.map.entities[0].x16, core.MAX_MAP_DIM * 16 - 1);
  eq(weird.map.entities[0].y16, 0);
  eq(weird.map.spawn.x16, core.MAX_MAP_DIM * 16 - 1);
  eq(weird.map.spawn.y16, 0);
  eq(weird.map.spawn.angle, 255);

  // ---------------------------------------------------------------- edit helpers
  const p = core.createDemoProject();
  const nf = core.newFrame(p, 'Extra');
  eq(p.sprite.frames.length, 5);
  eq(nf.id, 'f5');
  eq(p.sprite.animations[0].frames.includes('f5'), false);
  const dupF = core.duplicateFrame(p, 'f2');
  eq(p.sprite.frames.map(f => f.id), ['f1', 'f2', 'f6', 'f3', 'f4', 'f5']);
  eq(p.sprite.animations[0].frames, ['f1', 'f2', 'f6', 'f3', 'f4']);
  eq(dupF.pixels, p.sprite.frames[1].pixels);
  ok(core.deleteFrame(p, 'f6'));
  eq(p.sprite.frames.length, 5);
  eq(p.sprite.animations[0].frames.includes('f6'), false);

  const na = core.newAnimation(p);
  eq(na.id, 'a3');
  eq(p.sprite.animations.length, 3);
  ok(core.deleteAnimation(p, 'a3'));
  eq(p.sprite.animations.length, 2);
  ok(core.deleteAnimation(p, 'a1'));
  eq(p.sprite.animations.length, 1);
  eq(core.deleteAnimation(p, p.sprite.animations[0].id), false);

  // Tile delete remaps map cell codes down and turns deleted cells into 0.
  const mapProj = core.createProject();
  mapProj.tileset.tiles = [0, 1, 2, 3, 4].map(i => ({
    id: 't' + i, name: 'T' + i, pixels: core.makePixels(16, 16, i), solid: i > 0, door: false, wall: false
  }));
  mapProj.map.cells = [0, 1, 2, 3, 4, 2, 4];
  ok(core.deleteTile(mapProj, 2));
  eq(mapProj.tileset.tiles.length, 4);
  eq(mapProj.map.cells, [0, 1, 0, 2, 3, 0, 3]);
  eq(core.deleteTile(mapProj, 0), false);
  const dupT = core.duplicateTile(mapProj, 1);
  eq(mapProj.tileset.tiles.length, 5);
  eq(dupT.name, 'T1 copy');
  eq(dupT.pixels, mapProj.tileset.tiles[1].pixels);

  const resizedMap = core.resizeMapCells([1, 2, 3, 4, 5, 6], 3, 2, 2, 3);
  eq(resizedMap, [1, 2, 4, 5, 0, 0]);

  const entProj = core.createProject();
  const e1 = core.newEntity(entProj, 3, 100, 120);
  eq(e1.id, 'e1');
  eq(entProj.map.entities.length, 1);
  ok(core.deleteEntity(entProj, 'e1'));
  eq(entProj.map.entities.length, 0);

  // ------------------------------------------------------------ TEXPOLY/TXCOL
  const pal = core.makePresetPalette('builtin');
  const texPixels = core.makePixels(16, 16, 0);
  texPixels[0] = 15;
  texPixels[1] = 1;
  texPixels[16] = 12;
  const tx = core.packTxcolBlock(texPixels, pal);
  eq(tx.length, 176);
  eq(arr(tx.slice(0, 3)), [0, 0, 0]);
  eq(arr(tx.slice(48, 49)), [0xF1]);
  eq(arr(tx.slice(56, 57)), [0xC0]);
  throws(() => core.packTxcolBlock([0], pal), /16x16/, 'TXCOL requires 16x16');

  const tp = core.buildTexpolyBlock({ width: 16, height: 16, bpp: 4, pixels: texPixels, palette: pal });
  eq(tp.blockBytes, 184);
  eq(tp.bytes[0], 2);
  eq(tp.bytes[1], 4);
  eq(tp.bytes[2], 4);
  eq(tp.bytes[3], 0);
  eq(u16le(tp.bytes, 4), 8);
  eq(u16le(tp.bytes, 6), 56);
  eq(arr(tp.bytes.slice(8, 11)), [0, 0, 0]);
  eq(arr(tp.bytes.slice(56, 57)), [0xF1]);

  const tp2 = core.buildTexpolyBlock({ width: 8, height: 4, bpp: 2, pixels: core.makePixels(32, 1, 0), palette: pal });
  eq(tp2.blockBytes, 8 + 12 + 8);
  eq(tp2.bytes[0], 1);
  eq(tp2.bytes[1], 3);
  eq(tp2.bytes[2], 2);
  eq(u16le(tp2.bytes, 6), 20);
  throws(() => core.buildTexpolyBlock({ width: 12, height: 16, bpp: 4, pixels: texPixels, palette: pal }), /powers of two/);
  throws(() => core.buildTexpolyBlock({ width: 16, height: 16, bpp: 3, pixels: texPixels, palette: pal }), /1, 2 or 4/);

  // ----------------------------------------------------------------- BSROM text
  const rom = core.encodeBsrom(Uint8Array.from([1, 2, 3, 0]), { bank: 2, offset: 3, comment: 'test' });
  const romLines = rom.trim().split('\n');
  eq(romLines[0], 'BSROM 1');
  eq(romLines.some(l => l.includes('Bssembler Sprite & Tile Studio - test')), true);
  eq(romLines[2], 'BANK 2 6');
  const zeroRom = core.encodeBsrom(Uint8Array.from([0, 0, 0]), { bank: 0, offset: 0 });
  eq(zeroRom.includes('BANK'), false);
  throws(() => core.encodeBsrom(new Uint8Array(10), { bank: 1, offset: 65530 }), /exceeds/);

  // --------------------------------------------------------------- sprite pack
  const spritePacked = core.packSpriteSheet(demo.sprite);
  eq(spritePacked.totalBytes, 164);
  eq(spritePacked.frameDataLength, 128);
  eq(spritePacked.frameTableOffset, 128);
  eq(spritePacked.durationTableOffset, 144);
  eq(spritePacked.animationTableOffset, 152);
  eq(spritePacked.animationTableLength, 12);
  eq(spritePacked.frames.map(f => f.length), [32, 32, 32, 32]);
  eq(spritePacked.frames.map(f => f.offset), [0, 32, 64, 96]);
  eq(spritePacked.bytes[128], 0);
  eq(spritePacked.bytes[130], 32);
  eq(u16le(spritePacked.bytes, 144), 140);
  eq(u16le(spritePacked.bytes, 146), 110);
  eq(u16le(spritePacked.bytes, 148), 90);
  eq(u16le(spritePacked.bytes, 150), 110);
  eq(spritePacked.bytes[152], 2);
  eq(spritePacked.bytes[153], 1);
  eq(spritePacked.bytes[154], 4);
  eq(arr(spritePacked.bytes.slice(155, 159)), [0, 1, 2, 3]);
  eq(spritePacked.bytes[159], 0);
  eq(spritePacked.bytes[160], 3);
  eq(arr(spritePacked.bytes.slice(161, 164)), [0, 1, 0]);

  // 2bpp sprite frames use row-aligned packing
  const bppProj = core.createProject();
  bppProj.sprite.width = 5;
  bppProj.sprite.height = 2;
  bppProj.sprite.bpp = 2;
  bppProj.sprite.frames = [{ id: 'f1', name: 'A', pixels: rowPixels.slice(), duration: 100 }];
  bppProj.sprite.animations = [{ id: 'a1', name: 'A', loop: true, frames: ['f1'] }];
  const bppPacked = core.packSpriteSheet(bppProj.sprite);
  eq(bppPacked.frames[0].length, 4);
  eq(arr(bppPacked.bytes.slice(0, 4)), [0xE4, 0xC0, 0x52, 0x40]);

  // --------------------------------------------------------------- tileset pack
  const tsPacked = core.packTileset(demo.tileset, demo.palette);
  eq(tsPacked.totalBytes, 1378);
  eq(tsPacked.paletteBytes, 48);
  eq(tsPacked.tileDataStart, 48);
  eq(tsPacked.tileDataLength, 1280);
  eq(tsPacked.tileTableOffset, 1328);
  eq(tsPacked.tileTableLength, 50);
  eq(arr(tsPacked.bytes.slice(0, 3)), [0, 0, 0]);
  eq(arr(tsPacked.bytes.slice(3 * 4, 3 * 4 + 3)), [255, 255, 255]);
  eq(tsPacked.tiles.map(t => t.flags), [0, 5, 5, 5, 5, 0, 1, 1, 1, 7]);
  eq(u16le(tsPacked.bytes, 1328), 0);
  eq(u16le(tsPacked.bytes, 1330), 128);
  eq(tsPacked.bytes[1332], 0);
  eq(u16le(tsPacked.bytes, 1328 + 5), 128);
  eq(u16le(tsPacked.bytes, 1328 + 5 + 2), 128);
  eq(tsPacked.bytes[1328 + 5 + 4], 5);

  const tsTexpoly = core.packTilesetTexpolyBlocks(demo.tileset, demo.palette);
  eq(tsTexpoly.totalBytes, 1840);
  eq(tsTexpoly.blocks.length, 10);
  eq(tsTexpoly.blocks[0].length, 184);
  eq(tsTexpoly.blocks[1].offset, 184);

  const tsTxcol = core.packTilesetTxcolBlocks(demo.tileset, demo.palette);
  eq(tsTxcol.totalBytes, 1760);
  eq(tsTxcol.blocks.length, 10);
  eq(tsTxcol.blocks[9].offset, 9 * 176);
  const badTs = core.normalizeProject(Object.assign({}, demo, { tileset: Object.assign({}, demo.tileset, { tileWidth: 8 }) }));
  throws(() => core.packTilesetTxcolBlocks(badTs.tileset, badTs.palette), /16x16/);

  // ---------------------------------------------------------------- map packing
  const mapPacked = core.packMapData(demo.map);
  eq(mapPacked.totalBytes, 311);
  eq(mapPacked.cellsLength, 256);
  eq(mapPacked.entityOffset, 256);
  eq(mapPacked.entityLength, 50);
  eq(mapPacked.spawnOffset, 306);
  eq(arr(mapPacked.bytes.slice(0, 3)), [1, 1, 1]);
  eq(arr(mapPacked.bytes.slice(256, 261)), [120, 0, 24, 0, 1]);
  eq(arr(mapPacked.bytes.slice(306, 311)), [40, 0, 120, 0, 0]);

  // -------------------------------------------------------------- raycaster pack
  const ray = core.packRaycaster(demo);
  eq(ray.totalBytes, 1166);
  eq(ray.mapOffset, 0);
  eq(ray.mapLength, 256);
  eq(ray.entityOffset, 256);
  eq(ray.entityLength, 30);
  eq(ray.textureOffset, 286);
  eq(ray.textureLength, 880);
  eq(ray.wallTextures.map(t => [t.tileIndex, t.slot, t.offset]), [[1, 0, 286], [2, 1, 462], [3, 2, 638], [4, 3, 814], [9, 4, 990]]);
  eq(arr(ray.bytes.slice(256, 262)), [120, 24, 1, 56, 72, 1]);
  eq(arr(ray.bytes.slice(259, 261)), [56, 72]);
  eq(ray.spawn, { x16: 40, y16: 120, angle: 0, px: 640, py: 1920 });
  eq(arr(ray.bytes.slice(286, 289)), [0, 0, 0]);
  eq(ray.warnings.length, 0);

  const bigMapProj = core.normalizeProject(JSON.parse(JSON.stringify(demo)));
  bigMapProj.map.width = 32; bigMapProj.map.height = 16;
  bigMapProj.map.cells = core.makePixels(32, 16, 1);
  bigMapProj.map.entities = [{ id: 'e1', type: 1, x16: 260, y16: 20 }];
  throws(() => core.packRaycaster(bigMapProj), /exceeds the 1-byte/, 'raycaster entity coords >255 rejected');
  bigMapProj.map.entities = [];
  const rayWide = core.packRaycaster(bigMapProj);
  eq(rayWide.warnings.length, 1);
  eq(rayWide.warnings[0].includes('16x16'), true);
  eq(rayWide.mapLength, 512);

  const noWallProj = core.normalizeProject(JSON.parse(JSON.stringify(demo)));
  noWallProj.tileset.tiles.forEach(t => { t.wall = false; });
  const rayNoWall = core.packRaycaster(noWallProj);
  eq(rayNoWall.wallTextures.length, 0);
  eq(rayNoWall.textureLength, 0);
  ok(rayNoWall.warnings.some(w => w.includes('No tiles are marked as Wall')));

  // ------------------------------------------------------------------ handoffs
  const handBmp = core.bitmapHandoffForPixels([0, 1, 1, 0], 2, 2, 1, pal, 'F');
  eq(handBmp.mode, 'bmp');
  eq(handBmp.width, 2);
  eq(handBmp.pixels, [0, 1, 1, 0]);
  eq(core.bitmapHandoffForPixels(demo.sprite.frames[0].pixels, 16, 16, 1, pal, 'F').mode, 'bmp');
  const handTx = core.bitmapHandoffForPixels(demo.tileset.tiles[1].pixels, 16, 16, 4, pal, 'Tile');
  eq(handTx.mode, 'txcol');
  eq(handTx.palette.length, 16);
  const handTex = core.bitmapHandoffForPixels(core.makePixels(32, 32, 0), 32, 32, 4, pal, 'Tex');
  eq(handTex.mode, 'texpoly');
  eq(handTex.width, 32);
  ok(core.bitmapHandoffForPixels(core.makePixels(30, 30, 0), 30, 30, 4, pal, 'X').error);

  // ------------------------------------------------------------------- exports
  const fresh = core.createDemoProject();
  const expectedKinds = ['sprites-ram', 'sprites-texpoly', 'tileset-ram', 'tileset-texpoly', 'tileset-txcol', 'map-ram', 'raycaster'];
  eq(core.EXPORT_KINDS, expectedKinds);

  const results = {};
  for (const kind of expectedKinds) {
    const r = core.exportProject(fresh, kind, { base: 3200, bank: 0, romOffset: 0 });
    ok(r.ok, kind + ' export failed: ' + r.error);
    results[kind] = r;
    ok(r.text.length > 100);
    ok(r.romText.startsWith('BSROM 1\n'), kind + ' BSROM header');
    ok(r.romFilename.endsWith('.bsrom'));
    ok(r.filename.endsWith('.bs')) ;
    ok(r.binary instanceof Uint8Array);
    ok(r.manifest && Array.isArray(r.manifest.data), kind + ' manifest data');
    ok(r.manifest.variables.length > 0, kind + ' manifest vars');
    eq(r.summary.ramBase, 3200);
    eq(r.summary.ramEnd, 3200 + r.binary.length - 1);
    eq(r.text.includes('romh'), false); // no typo romh
    ok(r.text.includes('put16('), kind + ' has put16 loader');
    ok(r.text.includes('romb('), kind + ' mentions ROM loader');
    ok(r.text.includes('ipt16('), kind + ' mentions ipt16');
  }

  eq(results['sprites-ram'].binary.length, 164);
  eq(results['sprites-ram'].summary.frameCount, 4);
  eq(results['sprites-ram'].summary.frameTableOffset, 128);
  eq(results['sprites-ram'].summary.durationTableOffset, 144);
  eq(results['sprites-ram'].summary.animationTableOffset, 152);
  eq(results['sprites-ram'].manifest.tables.frames.length, 4);
  eq(results['sprites-ram'].manifest.tables.animations.length, 2);
  eq(results['sprites-ram'].manifest.tables.animations[0].frameIndices, [0, 1, 2, 3]);
  eq(results['sprites-ram'].manifest.tables.animations[1].frameIndices, [0, 1, 0]);
  eq(results['sprites-ram'].warnings.length, 0);
  ok(results['sprites-ram'].text.includes('var SPR_BASE:u16 = 3200u16'));
  ok(results['sprites-ram'].text.includes('var SPR_FRAME_TABLE:u16 = 3328u16'));

  eq(results['sprites-texpoly'].binary.length, 184);
  eq(results['sprites-texpoly'].summary.blockBytes, 46);
  eq(results['sprites-texpoly'].manifest.tables.blocks.length, 4);
  ok(results['sprites-texpoly'].text.includes('var SPR_TEXBASE:u16 = 3200u16'));

  eq(results['tileset-ram'].binary.length, 1378);
  eq(results['tileset-ram'].summary.tileCount, 10);
  eq(results['tileset-ram'].summary.tileDataStart, 48);
  eq(results['tileset-ram'].summary.tileTableOffset, 1328);
  eq(results['tileset-ram'].warnings.length, 2);
  ok(results['tileset-ram'].warnings[0].includes('4 KB'));
  ok(results['tileset-ram'].warnings[1].includes('put16 loader'));
  ok(results['tileset-ram'].text.includes('WARNING: The repeated put16 loader'));
  ok(results['tileset-ram'].text.includes('ramh16(144u16)'));
  ok(results['tileset-ram'].text.includes('TILE_VAL = 0'));
  ok(!results['tileset-ram'].text.includes('composed from nibbles'), 'demo tileset fits direct literals');
  eq(results['tileset-ram'].manifest.tables.tiles[9].flags, 7);

  eq(results['tileset-texpoly'].binary.length, 1840);
  eq(results['tileset-texpoly'].manifest.tables.blocks.length, 10);
  eq(results['tileset-txcol'].binary.length, 1760);
  eq(results['tileset-txcol'].summary.blockBytes, 176);
  eq(results['tileset-txcol'].manifest.tables.blocks[9].offset, 1584);

  eq(results['map-ram'].binary.length, 311);
  eq(results['map-ram'].manifest.tables.entities.length, 10);
  eq(results['map-ram'].summary.entityOffset, 256);
  eq(results['map-ram'].summary.spawnOffset, 306);
  eq(results['map-ram'].warnings.length, 0);
  ok(results['map-ram'].text.includes('var MAP_BASE:u16 = 3200u16'));
  ok(results['map-ram'].text.includes('var MAP_ENTITIES:u16 = 3456u16'));

  eq(results['raycaster'].binary.length, 1166);
  eq(results['raycaster'].summary.mapWidth, 16);
  eq(results['raycaster'].summary.entityCount, 10);
  eq(results['raycaster'].summary.wallTextureCount, 5);
  eq(results['raycaster'].summary.spawnPx, 640);
  eq(results['raycaster'].summary.spawnPy, 1920);
  eq(results['raycaster'].manifest.tables.wallTextures.map(w => w.slot), [0, 1, 2, 3, 4]);
  eq(results['raycaster'].manifest.tables.entities[9], { index: 9, id: 'e10', type: 3, x16: 56, y16: 120, address: 3200 + 256 + 9 * 3 });
  ok(results['raycaster'].text.includes('var RAY_MAPBASE:u16 = 3200u16'));
  ok(results['raycaster'].text.includes('var RAY_TEXBASE:u16 = 3486u16'));
  ok(results['raycaster'].text.includes('var RAY_SPAWNX:u16 = 640u16'));

  // Custom base/bank/offset reflected everywhere
  const custom = core.exportProject(fresh, 'raycaster', { base: 5000, bank: 3, romOffset: 100 });
  eq(custom.ok, true);
  eq(custom.summary.ramBase, 5000);
  eq(custom.summary.ramEnd, 5000 + 1166 - 1);
  eq(custom.summary.romBank, 3);
  eq(custom.summary.romOffset, 100);
  ok(custom.text.includes('var RAY_MAPBASE:u16 = 5000u16'));
  ok(custom.romText.includes('BANK 3 '));
  eq(custom.warnings.length, 2);
  ok(custom.warnings[0].includes('4 KB'));
  ok(custom.warnings[1].includes('at least '));

  // Error cases
  const badSprite = core.normalizeProject(JSON.parse(JSON.stringify(fresh)));
  badSprite.sprite.width = 20; badSprite.sprite.height = 16;
  badSprite.sprite.frames.forEach(f => { f.pixels = core.makePixels(20, 16, 0); });
  let r = core.exportProject(badSprite, 'sprites-texpoly', { base: 3200 });
  eq(r.ok, false);
  ok(/power-of-two/.test(r.error));

  const badTiles = core.normalizeProject(JSON.parse(JSON.stringify(fresh)));
  badTiles.tileset.tileWidth = 8;
  badTiles.tileset.tiles.forEach(t => { t.pixels = core.makePixels(8, 16, 0); });
  r = core.exportProject(badTiles, 'tileset-txcol', { base: 3200 });
  eq(r.ok, false);
  ok(/16x16/.test(r.error));

  r = core.exportProject(fresh, 'map-ram', { base: 65535 });
  eq(r.ok, false);
  ok(/exceeds 64 KB/.test(r.error));
  r = core.exportProject(fresh, 'map-ram', { base: 3200, romOffset: 65535 });
  eq(r.ok, false);
  ok(/exceeds the 64 KB bank/.test(r.error));
  r = core.exportProject(fresh, 'bogus', { base: 3200 });
  eq(r.ok, false);

  // Compact loader threshold: random dense tiles force nibble-composed bytes.
  const dense = core.createProject();
  dense.tileset.tiles = [];
  for (let i = 0; i < 12; i++) {
    const px = core.makePixels(16, 16, 0);
    for (let k = 0; k < px.length; k++) {
      const g = i * 128 + Math.floor(k / 2);
      px[k] = (k % 2 === 0) ? (g & 15) : ((g >> 4) & 15);
    }
    dense.tileset.tiles.push({ id: 't' + i, name: 'D' + i, pixels: px, solid: false, door: false, wall: false });
  }
  const denseExp = core.exportProject(dense, 'tileset-ram', { base: 3200 });
  eq(denseExp.ok, true);
  ok(denseExp.text.includes('composed from nibbles'));
  ok(denseExp.text.includes('mlt('));
  ok(denseExp.text.includes('put16('));

  // ------------------------------------------------------------------ Bscript compile smoke
  if (soundCore && typeof soundCore.assembleBscript === 'function') {
    for (const kind of expectedKinds) {
      const res = core.exportProject(fresh, kind, { base: 3200, bank: 0, romOffset: 0 });
      const compiled = await soundCore.assembleBscript(res.text);
      ok(compiled.bytes.length > 0, kind + ' compiles');
    }
    const compiledDense = await soundCore.assembleBscript(denseExp.text);
    ok(compiledDense.bytes.length > 0, 'dense compact loader compiles');
    // A snippet with base 0 compiles too (registers start at zero on reset).
    const comp0 = await soundCore.assembleBscript(core.exportProject(fresh, 'map-ram', { base: 0 }).text);
    ok(comp0.bytes.length > 0, 'base 0 loader compiles');
  }

  console.log('Sprite & Tile Studio core: ' + checks + ' checks passed.');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
