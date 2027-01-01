#!/usr/bin/env node
/* Stage 2/3 regression test: Bob-omb Battlefield production map importer + static renderer.
 *
 * Runs the importer twice into temporary directories and verifies:
 * - US ROM identity + MIO0/RGBA16 extraction sanity
 * - deterministic outputs (overview + spawn scripts, BSROM, manifest)
 * - exact slot/material audit (17 map + 3 props, IA16 shadow excluded)
 * - geometry payload layout + triangle/UV invariants
 * - 8bpp texture blocks, palette keying, hashes
 * - 64 KB RAM budget gate and 32-slot limit
 * - key decomp world metadata (spawn, red coins, hidden star)
 * - Stage 3 sky sampling, fog conversion, fixed cameras, script render order
 */
'use strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  generateBobombMap,
  decompressMio0,
  getAssetBytes,
  decodeRgba16,
  decodeTexture,
  extractSkyboxImage,
  sm64FogToBssembler,
  EXPECTED_ROM_SHA1,
  EXPECTED_ROM_SIZE,
  DEFAULT_DECOMP,
  DEFAULT_ROM,
  RAM_BYTES,
  RUNTIME_RESERVE_BYTES,
  MAX_SLOTS,
} from '../tools/import-bobomb-map.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const AssetCore = require(path.join(ROOT, 'bitmapDrawer', 'core.js'));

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
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

// Expected frozen hashes for the current decomp + supplied US ROM after the
// approved v2 handedness correction (SM64 world X mirrored after quantization).
const EXPECTED = Object.freeze({
  romSha1: '9bef1128717f958171a4afac3ed78ee2bb4e86ce',
  payloadSha256: '21f7737c988c6a5dacf3acd043bcda533307628a1643e08ab6866d493ccb88b0',
  bank0Sha256: '6809387bd7cc2627cb539644bdfccb287c464da133d72ec248438ac942f5e2fa',
  bsromSha256: 'd25db535eb778697eff2cfefba31e06d4fe61655e6e25736744e998dc64e14ef',
  scriptSha256: '092549295e9321840eeef86dda0d5153c8f56ac6aeaf0eea0a4514164d8b428e',
  compiledSha256: 'e1725ed721240d87382c6a1b07c18b4d5cac573a33a16b3dc49d79380cacc6e9',
  spawnScriptSha256: 'd6f0f4c304e7a73c32dac454557b716a6dd9e1286622bdc6fe41635d32846fcd',
  spawnCompiledSha256: 'fbd59a62e16cfc8ec98e15d8085c3d18a47fd5bc8720feb72038c95900da8574',
  probeScriptSha256: '48e9a82af2f49520bd0731b41af73bd4ec615575f6a39ba737154c7dbe254547',
  probeCompiledSha256: 'a78a8bef46ea1eb0aeccfce601cbd0eedf31a6d4e695ab6c6f1ff685b3aa51e7',
  collisionPackageSha256: '892b8eb99084eeb270d22082bc774d56eca922a0fa1b8bec127c38295b549b73',
  skyboxRawSha256: '685f4dff29f16f2819bfc5fe884f04618a73b571cdb5009e61c5dc152c4b61c9',
  skyboxRgbaSha256: '83ec79abe42b26d5b11f13d54b073b247514977d64b87dee4cc632fbb21cb6e5',
  bob0BlockSha256: '5dea5b782215c3c1810fd1d8ba1a44628af9eb9aad7fdd4dac27f391df4da6e4',
  bob0RgbaSha256: 'fd9abfdd8aa9eeef35ab6473a0730eae8f6623033a3723f60bac4969fd587d32',
  fenceBlockSha256: '3312a896144b54e852ff19e9e3cfc58fda1ade051b48ce921add76655807d47a',
  fenceRgbaSha256: '2c3abc6e0d0009c460a4ba3bdd3c41e1315f9d899ff50b9dc08e8ce4d967a501',
  shadowRgbaSha256: '9fa46d17d6ea1a203dd21402f5a5baf7489a56b5c87851b2e7ede2662cffa8cd',
});

function parseBsromText(text) {
  const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let headerSeen = false;
  let bank = -1;
  let bankLen = 0;
  let parts = [];
  const banks = new Map();
  const flush = () => {
    if (bank < 0) return;
    const bytes = Buffer.from(parts.join(''), 'base64');
    const padded = Buffer.alloc(bankLen);
    bytes.copy(padded, 0, 0, Math.min(bytes.length, bankLen));
    banks.set(bank, padded);
    bank = -1;
    parts = [];
  };
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';')) continue;
    if (!headerSeen) {
      eq(trimmed, 'BSROM 1', 'BSROM header');
      headerSeen = true;
      continue;
    }
    const m = /^BANK\s+(\d+)\s+(\d+)$/.exec(trimmed);
    if (m) {
      flush();
      bank = Number(m[1]);
      bankLen = Number(m[2]);
      ok(bankLen >= 0 && bankLen <= 65536, 'bank length within 64 KB');
      continue;
    }
    parts.push(trimmed);
  }
  flush();
  return banks;
}

function readU16LE(buf, off) {
  return buf[off] | (buf[off + 1] << 8);
}
function readS16LE(buf, off) {
  const v = readU16LE(buf, off);
  return v >= 32768 ? v - 65536 : v;
}

async function runOne(outDir) {
  return generateBobombMap({ outDir, quiet: true });
}

async function main() {
  if (!fs.existsSync(DEFAULT_DECOMP) || !fs.existsSync(DEFAULT_ROM) || !fs.existsSync(path.join(DEFAULT_DECOMP, 'assets.json'))) {
    console.log('SKIP bobomb map (SM64 decomp / supplied US ROM not present)');
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bssembler-bobomb-map-'));
  const outA = path.join(tmpRoot, 'a');
  const outB = path.join(tmpRoot, 'b');
  try {
    // ---------------------------------------------------- ROM + decode sanity
    const rom = fs.readFileSync(DEFAULT_ROM);
    eq(rom.length, EXPECTED_ROM_SIZE, 'US ROM size');
    eq(sha1(rom), EXPECTED_ROM_SHA1, 'US ROM SHA-1');
    eq(EXPECTED_ROM_SHA1, EXPECTED.romSha1, 'expected ROM hash constant');

    const assets = JSON.parse(fs.readFileSync(path.join(DEFAULT_DECOMP, 'assets.json'), 'utf8'));
    const mio0 = decompressMio0(rom, assets['levels/bob/0.rgba16.png'][3].us[0]);
    ok(mio0.length > 10240, 'MIO0 decompression produces the bob texture image');
    eq(mio0.subarray(0, 8).toString('hex'), '318c318c318c318c', 'MIO0/MIO0 inner slice starts with bob/0 first texels');
    const bob0Raw = getAssetBytes(rom, assets, 'levels/bob/0.rgba16.png', (base) => decompressMio0(rom, base));
    eq(bob0Raw.raw.subarray(0, 8).toString('hex'), '318c318c318c318c', 'bob/0 inner slice first texels');
    const bob0Decoded = decodeRgba16(bob0Raw.raw, bob0Raw.width, bob0Raw.height);
    eqJson(Array.from(bob0Decoded.subarray(0, 4)), [49, 49, 49, 0], 'RGBA16 first texel decodes via SCALE_5_8');
    eq(sha256(bob0Decoded), EXPECTED.bob0RgbaSha256, 'bob/0 decoded RGBA hash');

    const shadowBytes = getAssetBytes(rom, assets, 'textures/generic/bob_textures.0B000.ia16.png', (base) => decompressMio0(rom, base));
    const shadowDecoded = decodeTexture('textures/generic/bob_textures.0B000.ia16.png', shadowBytes, 'IA');
    eq(sha256(shadowDecoded.rgba), EXPECTED.shadowRgbaSha256, 'IA16 shadow decoded RGBA hash');
    let semiCount = 0;
    for (let i = 0; i < shadowDecoded.rgba.length; i += 4) {
      if (shadowDecoded.rgba[i + 3] > 0 && shadowDecoded.rgba[i + 3] < 255) semiCount++;
    }
    ok(semiCount > 0, 'IA16 soft shadow has non-binary alpha (why it is excluded)');

    // ------------------------------------------------------ first import run
    const resA = await runOne(outA);
    const m = resA.manifest;
    const bsA = fs.readFileSync(resA.paths.bs);
    const spawnBsA = fs.readFileSync(resA.paths.spawnBs);
    const probeBsA = fs.readFileSync(resA.paths.probeBs);
    const bsromA = fs.readFileSync(resA.paths.bsrom);
    const manifestA = fs.readFileSync(resA.paths.manifest);
    eq(m.source.rom.sha1, EXPECTED.romSha1, 'manifest ROM sha1');
    eq(sha256(bsA), m.program.sha256, 'script file hash matches manifest');
    eq(sha256(spawnBsA), m.programs.spawn.sha256, 'spawn script file hash matches manifest');
    eq(sha256(probeBsA), m.programs.probe.sha256, 'probe script file hash matches manifest');
    eq(sha256(bsromA), m.bsrom.sha256, 'bsrom file hash matches manifest');
    eq(manifestA.toString('utf8'), JSON.stringify(m, null, 2) + '\n', 'manifest file is serialized deterministically');

    // ----------------------------------- frozen output hashes (v2 handedness)
    eq(m.payload.bytes, 29040, 'payload byte count');
    eq(m.payload.sha256, EXPECTED.payloadSha256, 'payload SHA-256');
    eq(m.bsrom.bank0Bytes, 31624, 'texture bank byte count');
    eq(m.bsrom.bank0Sha256, EXPECTED.bank0Sha256, 'texture bank SHA-256');
    eq(m.bsrom.sha256, EXPECTED.bsromSha256, 'BSROM SHA-256');
    eq(m.program.sha256, EXPECTED.scriptSha256, 'overview Bscript SHA-256');
    eq(m.program.compiledSha256, EXPECTED.compiledSha256, 'overview compiled program SHA-256');
    eq(m.program.compiledBytes, 886, 'overview compiled program bytes');
    eq(m.program.payloadBase, 2048, 'payload base address');
    eq(m.programs.spawn.sha256, EXPECTED.spawnScriptSha256, 'spawn Bscript SHA-256');
    eq(m.programs.spawn.compiledSha256, EXPECTED.spawnCompiledSha256, 'spawn compiled program SHA-256');
    eq(m.programs.spawn.compiledBytes, 884, 'spawn compiled program bytes');
    eq(m.programs.spawn.payloadBase, 2048, 'spawn payload base address');
    eq(m.programs.probe.file, 'bobomb_collision_probe.bs', 'probe program file');
    eq(m.programs.probe.payloadBase, 2048, 'probe payload base address');
    eq(m.programs.probe.collisionBase, 31232, 'probe collision base address');
    eq(m.programs.probe.compiledBytes, 456, 'probe compiled program bytes');
    eq(m.programs.probe.sha256, EXPECTED.probeScriptSha256, 'probe Bscript SHA-256');
    eq(m.programs.probe.compiledSha256, EXPECTED.probeCompiledSha256, 'probe compiled program SHA-256');
    eq(m.programs.probe.scriptBytes, probeBsA.length, 'probe script byte count matches file');
    eqJson(m.program, m.programs.overview, 'top-level program aliases overview program');
    eq(sha256(resA.payload), EXPECTED.payloadSha256, 'returned payload SHA-256');
    eq(sha256(resA.textureBank), EXPECTED.bank0Sha256, 'returned texture bank SHA-256');
    eq(resA.spawnScript, spawnBsA.toString('utf8'), 'returned spawn script matches file');
    eq(resA.probeScript, probeBsA.toString('utf8'), 'returned probe script matches file');
    eq(sha256(resA.collisionPackage), EXPECTED.collisionPackageSha256, 'returned collision package SHA-256');
    eqJson(m.files, {
      bs: 'bobomb_map.bs',
      spawnBs: 'bobomb_map_spawn.bs',
      probeBs: 'bobomb_collision_probe.bs',
      spawnProbeBs: 'bobomb_spawn_probe.bs',
      spawnViewBs: 'bobomb_spawn_view.bs',
      spawnMarkersBs: 'bobomb_spawn_markers.bs',
      playBs: 'bobomb_play.bs',
      bsrom: 'bobomb_map.bsrom',
      manifest: 'bobomb_map.manifest.json',
    }, 'manifest output files');

    // -------------------------------------------------- manifest / audit counts
    eq(m.schema, 'bssembler-bobomb-map-manifest', 'manifest schema');
    eq(m.version, 5, 'manifest version');
    eq(m.slots.length, 20, 'total slot count');
    eq(m.limits.maxSlots, MAX_SLOTS, 'max slot limit');
    eq(m.limits.slotCount, 20, 'manifest slot count');
    eq(m.limits.slotHeadroom, 12, 'slot headroom');
    ok(m.limits.slotCountOk && m.limits.textureBankOk && m.limits.payloadBankOk, 'manifest limit checks pass');
    eq(m.counts.mapSlots, 17, 'map slot count');
    eq(m.counts.propSlots, 3, 'prop slot count');
    eq(m.counts.includedTextures, 17, 'included texture count');
    eq(m.counts.excludedMaterialSlots, 1, 'excluded material slot count');
    eq(m.counts.sourceTriangles, 1084, 'included source triangle count');
    eq(m.counts.outputTriangles, 1111, 'output triangle count');
    eq(m.counts.excludedTriangles, 34, 'excluded IA16 shadow triangle count');
    eq(m.counts.totalSourceTriangles, 1118, 'total source triangles including shadow');

    // Material audit: 15 opaque + 2 alpha map slots, no untextured map slots.
    const mapSlots = m.slots.filter((s) => s.model === 'bob_omb_battlefield_area1');
    eq(mapSlots.length, 17, 'map slot rows');
    eq(mapSlots.filter((s) => s.layer === 'LAYER_OPAQUE').length, 15, 'map opaque slot count');
    eq(mapSlots.filter((s) => s.layer === 'LAYER_ALPHA').length, 2, 'map alpha slot count');
    eq(mapSlots.filter((s) => s.layer === 'LAYER_TRANSPARENT_DECAL').length, 0, 'shadow decal not included');
    ok(mapSlots.every((s) => s.textured && s.textureEnabled), 'all map slots are textured');
    ok(mapSlots.every((s) => s.materialKey.includes('cc=G_CC_MODULATERGB') || s.materialKey.includes('cc=G_CC_DECALRGBA')), 'map combiners limited to MODULATERGB/DECALRGBA');
    eq(mapSlots.filter((s) => s.twoSided).length, 2, 'map alpha slots are two-sided');
    eq(mapSlots[15].name, 'generic_09008800', 'slot 15 is map alpha fence');
    eq(mapSlots[16].name, 'bob_seg7_texture_07000000', 'slot 16 is bob alpha texture');
    eq(mapSlots[15].sourceTriangles, 4, 'fence source triangles');
    eq(mapSlots[15].triangleCount, 8, 'fence two-sided triangles');
    eq(mapSlots[16].sourceTriangles, 20, 'bob alpha source triangles');
    eq(mapSlots[16].triangleCount, 40, 'bob alpha two-sided triangles');
    eq(mapSlots[1].clampS, true, 'generic 09800 clamp S flagged');
    eq(mapSlots[13].clampS, true, 'bob 4 clamp S flagged');
    eq(mapSlots.filter((s) => s.clampT).length, 0, 'no clamp T slots');

    // Slot key merges: generic_06000 appears in 3 opaque DLs, generic_09000 in 2.
    const byName = Object.fromEntries(mapSlots.map((s) => [s.name, s]));
    eq(byName['generic_09006000'].sourceTriangles, 117, 'generic 06000 merged triangles');
    eq(byName['generic_09006000'].sourceDisplayLists.length, 3, 'generic 06000 merged DLs');
    eq(byName['generic_09009000'].sourceTriangles, 258, 'generic 09000 merged triangles');
    eq(byName['generic_09009000'].sourceDisplayLists.length, 2, 'generic 09000 merged DLs');

    // Excluded shadow details.
    eq(m.excludedMaterials.length, 1, 'one excluded material');
    const shadow = m.excludedMaterials[0];
    eq(shadow.textureSymbol, 'generic_0900B000', 'excluded texture symbol');
    eq(shadow.format, 'IA', 'excluded format');
    eq(shadow.combiner, 'G_CC_MODULATEIA', 'excluded combiner');
    eq(shadow.layer, 'LAYER_TRANSPARENT_DECAL', 'excluded layer');
    eq(shadow.triangles, 34, 'excluded triangles');
    eq(shadow.texture.format, 'IA16', 'excluded texture format');
    eq(shadow.texture.asset, 'textures/generic/bob_textures.0B000.ia16.png', 'excluded texture asset');
    eq(shadow.texture.rgbaSha256, EXPECTED.shadowRgbaSha256, 'excluded shadow RGBA hash');

    // Prop models.
    const modelByName = Object.fromEntries(m.models.map((x) => [x.name, x]));
    eqJson(modelByName.bob_omb_battlefield_area1.slots, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], 'map model slots');
    eq(JSON.stringify(modelByName.chain_chomp_gate.slots), '[17]', 'gate slot');
    eq(JSON.stringify(modelByName.grate_door.slots), '[18]', 'grate slot');
    eq(JSON.stringify(modelByName.seesaw_platform.slots), '[19]', 'seesaw slot');
    eq(m.slots[17].sourceTriangles, 2, 'gate triangles');
    eq(m.slots[17].triangleCount, 2, 'gate output triangles');
    eq(m.slots[17].twoSided, false, 'gate cull state');
    eq(m.slots[18].sourceTriangles, 3, 'grate triangles');
    eq(m.slots[18].triangleCount, 6, 'grate two-sided output triangles');
    eq(m.slots[18].twoSided, true, 'grate two-sided');
    eq(m.slots[19].sourceTriangles, 12, 'seesaw triangles');
    eq(m.slots[19].triangleCount, 12, 'seesaw output triangles');
    eq(modelByName.bob_omb_battlefield_area1.sourceTriangles, 1067, 'map source triangles');
    eq(modelByName.bob_omb_battlefield_area1.triangleCount, 1091, 'map output triangles');
    eq(modelByName.bob_omb_battlefield_area1.vertexCount, 934, 'map deduped vertex count');

    // Bounds.
    eqJson(m.models[0].bounds.rawQ88, { min: [-4096, -191, -4095], max: [4095, 2147, 4096] }, 'map raw bounds');
    eq(m.models[0].bounds.sm64.min[0], -8192, 'spawn bounds SM64 scale');
    eq(m.models[0].bounds.world.max[0], 4095 / 256, 'bounds world scale');

    // World metadata.
    const world = m.models[0].world;
    eqJson(world.spawn.position, [-6558, 0, 6464], 'spawn position');
    eq(world.spawn.yawDegrees, 135, 'spawn yaw degrees');
    eq(world.spawn.yawByte, 160, 'spawn yaw byte');
    eqJson(world.hiddenRedCoinStar.position, [-6000, 1000, 2400], 'hidden red-coin star position');
    eq(world.hiddenRedCoinStar.behavior, 'bhvHiddenRedCoinStar', 'hidden star behavior');
    eq(world.macroObjects.total, 88, 'macro object count');
    eq(world.macroObjects.redCoins.count, 8, 'red coin count');
    eqJson(world.macroObjects.redCoins.positions[0], [-5500, 768, 2400], 'first red coin position');
    eq(world.scriptedObjects.total, 30, 'scripted object count');
    eq(world.warpNodes.total, 7, 'warp node count');

    // Sky/fog/camera metadata (Stage 3).
    eqJson(m.skyColor, [119, 158, 253], 'sampled water-sky flat fallback color');
    eq(m.sky.mode, 'flat-fallback', 'sky mode');
    eqJson(m.sky.color, [119, 158, 253], 'sky.color');
    eq(m.sky.backgroundId, 'BACKGROUND_OCEAN_SKY', 'decomp background id');
    eq(m.sky.backgroundFunc, 'geo_skybox_main', 'decomp background function');
    eq(m.sky.skyboxBin, 'water', 'level.yaml skybox-bin');
    const skybox = m.sky.skybox;
    eq(skybox.asset, 'textures/skyboxes/water.png', 'skybox asset key');
    eq(skybox.width, 256, 'skybox atlas width');
    eq(skybox.height, 256, 'skybox atlas height');
    eq(skybox.tileCols, 8, 'skybox tile cols');
    eq(skybox.tileRows, 8, 'skybox tile rows');
    eq(skybox.tileSize, 32, 'skybox tile size');
    eq(skybox.assetBytes, 131392, 'skybox MIO0 image bytes');
    eq(skybox.textureBytes, 131072, 'skybox 64-tile texture bytes');
    eq(skybox.pointerTableBytes, 320, 'skybox 80-entry pointer table bytes');
    eqJson(skybox.skyRows, [0, 1, 2, 3], 'skybox sky half rows');
    eq(skybox.skyTexels, 32768, 'skybox sampled texel count');
    eqJson(skybox.skyAlphaValues, [255], 'skybox sky half is opaque');
    eq(skybox.rawTextureSha256, EXPECTED.skyboxRawSha256, 'skybox raw texture SHA-256');
    eq(skybox.decodedRgbaSha256, EXPECTED.skyboxRgbaSha256, 'skybox decoded RGBA SHA-256');
    eqJson(skybox.sampledRgb, [119, 158, 253], 'skybox sampled RGB');
    eq(m.sky.panorama.rendered, false, 'skybox panorama not rendered');
    ok(/flat fallback/.test(m.sky.panorama.reason), 'skybox panorama fallback reason recorded');

    const skyDirect = extractSkyboxImage(assets, (base) => decompressMio0(rom, base), 'textures/skyboxes/water.png');
    eq(sha256(skyDirect.rgba), EXPECTED.skyboxRgbaSha256, 'direct water skybox decode hash');
    eq(skyDirect.rawTextureSha256, EXPECTED.skyboxRawSha256, 'direct water skybox raw texture hash');
    eqJson(skyDirect.sampledRgb, [119, 158, 253], 'direct water skybox sampled RGB');
    eq(skyDirect.rgba[3], 255, 'direct water skybox first texel alpha');

    eqJson(m.fog.color, [160, 160, 160], 'fog color');
    eqJson([m.fog.near, m.fog.far], [980, 1000], 'SM64 fog position range');
    eqJson(m.fog.sm64, {
      near: 980,
      far: 1000,
      cameraNear: 100,
      cameraFar: 30000,
      fm: 6400,
      fo: -6144,
      ndcStart: 0.96,
      ndcEnd: 1,
      startDistanceSm64: 4297.994,
      endDistanceSm64: 30000,
    }, 'derived SM64 fog distances');
    eq(m.fog.bssembler.startRawQ88, 2149, 'fog start raw Q8.8');
    eq(m.fog.bssembler.endRawQ88, 15000, 'fog end raw Q8.8');
    eq(m.fog.bssembler.startWorld, 2149 / 256, 'fog start world units');
    eq(m.fog.bssembler.endWorld, 15000 / 256, 'fog end world units');
    eq(m.fog.instruction, 'fog(160, 160, 160, 2149, 15000)', 'fog instruction text');
    const fogDirect = sm64FogToBssembler(980, 1000, 100, 30000);
    eq(fogDirect.sm64.startDistanceSm64, 4297.994, 'direct fog conversion start distance');
    eq(fogDirect.sm64.endDistanceSm64, 30000, 'direct fog conversion end distance');
    eq(fogDirect.bssembler.startRawQ88, 2149, 'direct fog conversion start raw');
    eq(fogDirect.bssembler.endRawQ88, 15000, 'direct fog conversion end raw');

    eq(m.camera.name, 'overview', 'default camera name');
    eqJson(m.camera.positionRawQ88, [0, 3072, 6144], 'default camera raw position');
    eqJson([m.camera.yaw, m.camera.pitch, m.camera.fov], [128, 238, 65], 'default camera angles');
    eqJson(m.cameras.overview, m.camera, 'cameras.overview matches camera alias');
    eqJson(m.cameras.spawn, {
      name: 'spawn',
      position: [12, 3.5, 13],
      positionRawQ88: [3072, 896, 3328],
      yaw: 160,
      pitch: 0,
      fov: 65,
      note: 'fixed low spawn view matching the prototype fixed_spawn.png camera; spawn is (-6558, 0, 6464), yaw 135',
    }, 'fixed spawn camera preset');

    // Budget gate (geometry + collision + spawn + largest program + runtime reserve).
    eq(m.budget.limitBytes, RAM_BYTES, 'RAM budget limit');
    eq(m.budget.payloadBytes, 29040, 'budget payload bytes');
    eq(m.budget.collisionBase, 31232, 'budget collision base');
    eq(m.budget.collisionBytes, 12796, 'budget collision package bytes');
    eq(m.budget.spawnBase, 44032, 'budget spawn base');
    eq(m.budget.spawnBytes, 1372, 'budget spawn package bytes');
    eq(m.budget.programBytes, 1015, 'budget uses largest generated program');
    eq(m.budget.overviewProgramBytes, 886, 'overview program bytes in budget');
    eq(m.budget.spawnProgramBytes, 884, 'spawn program bytes in budget');
    eq(m.budget.probeProgramBytes, 456, 'probe program bytes in budget');
    eq(m.budget.spawnProbeProgramBytes, 1015, 'spawn probe program bytes in budget');
    eq(m.budget.spawnViewProgramBytes, 886, 'spawn view program bytes in budget');
    eq(m.budget.spawnMarkersProgramBytes, 447, 'spawn markers program bytes in budget');
    eq(m.budget.programBytes, Math.max(
      m.budget.overviewProgramBytes, m.budget.spawnProgramBytes, m.budget.probeProgramBytes,
      m.budget.spawnProbeProgramBytes, m.budget.spawnViewProgramBytes, m.budget.spawnMarkersProgramBytes
    ), 'budget programBytes is max of all six programs');
    eq(m.budget.collisionBase, Math.ceil((m.budget.payloadBase + m.budget.payloadBytes) / 256) * 256, 'collision base aligned after geometry payload');
    eq(m.budget.collisionBase % 256, 0, 'collision base 256-aligned');
    eq(m.budget.spawnBase, Math.ceil((m.budget.collisionBase + m.budget.collisionBytes) / 256) * 256, 'spawn base aligned after collision package');
    eq(m.budget.spawnBase % 256, 0, 'spawn base 256-aligned');
    eq(m.budget.requiredBytes, 49500, 'required RAM bytes');
    eq(m.budget.requiredBytes, m.budget.spawnBase + m.budget.spawnBytes + RUNTIME_RESERVE_BYTES, 'required RAM includes collision + spawn + reserve');
    eq(m.budget.headroomBytes, 16036, 'RAM headroom');
    eq(m.budget.headroomBytes, RAM_BYTES - m.budget.requiredBytes, 'headroom matches limit - required');
    eq(m.budget.runtimeReserveBytes, RUNTIME_RESERVE_BYTES, 'runtime reserve bytes');
    eq(m.budget.ok, true, 'budget gate ok');
    ok(m.budget.programBytes <= m.program.payloadBase - 256, 'largest program fits below payload base with 256-byte gap');
    ok(m.budget.requiredBytes <= m.budget.limitBytes, 'required RAM <= 64 KB');
    ok(m.budget.collisionBase + m.budget.collisionBytes <= m.budget.limitBytes, 'collision package fits in 64 KB RAM');
    ok(m.budget.spawnBase + m.budget.spawnBytes <= m.budget.limitBytes, 'spawn package fits in 64 KB RAM');

    // Stage 4 collision package + probe metadata.
    eq(m.collision.schema, 'bssembler-bobomb-collision', 'collision schema');
    eq(m.collision.version, 1, 'collision schema version');
    eq(m.collision.package.magic, 'BCOL', 'collision package magic');
    eq(m.collision.package.version, 1, 'collision package version');
    eq(m.collision.package.datasetCount, 7, 'collision package dataset count');
    eq(m.collision.package.trailer, 'BEND', 'collision package trailer');
    eq(m.collision.package.bank, 2, 'collision package bank');
    eq(m.collision.package.romOffset, 0, 'collision package ROM offset');
    eq(m.collision.package.bytes, 12796, 'collision package bytes');
    eq(m.collision.package.sha256, EXPECTED.collisionPackageSha256, 'collision package SHA-256');
    eq(m.collision.datasets.length, 7, 'collision dataset rows');
    eqJson(m.collision.datasets.map((d) => d.name), [
      'area1', 'seesaw_local', 'grate_local', 'chain_chomp_gate_local',
      'seesaw_placed', 'grate_placed', 'chain_chomp_gate_placed',
    ], 'collision dataset names');
    eq(m.collision.totals.sourceVertices, 597, 'collision source vertices');
    eq(m.collision.totals.sourceTriangles, 1088, 'collision source triangles');
    eq(m.collision.totals.packageBytes, m.collision.package.bytes, 'collision totals package bytes');
    eq(m.collision.totals.datasets, 7, 'collision totals datasets');
    eq(m.collision.specialObjects.count, 17, 'collision special object count');
    eq(m.collision.specialObjects.byPreset.special_bubble_tree, 17, 'bubble tree special object count');
    eq(m.collision.probe.file, 'bobomb_collision_probe.bs', 'collision probe file');
    eq(m.collision.probe.program, 'programs.probe', 'collision probe program reference');
    eq(m.collision.probe.datasetsDefined, 7, 'collision probe defines all 7 datasets');
    eqJson(m.collision.probe.queryCounts, { floor: 5, ceil: 1, wall: 3 }, 'collision probe query counts');
    eq(m.collision.probe.outputCount, 42, 'collision probe output count');
    eq(m.collision.probe.outputBytes, 42, 'collision probe output bytes field');
    eq(m.collision.probe.expected.length, 42, 'collision probe expected value count');
    eq(m.collision.probe.cases.length, 9, 'collision probe case count');
    for (const key of [
      'levels/bob/areas/1/collision.inc.c',
      'levels/bob/seesaw_platform/collision.inc.c',
      'levels/bob/grate_door/collision.inc.c',
      'levels/bob/chain_chomp_gate/collision.inc.c',
      'include/surface_terrains.h',
    ]) {
      ok(typeof m.source.filesSha256[key] === 'string' && m.source.filesSha256[key].length === 64, `bound0 includes collision source ${key}`);
      ok(m.collision.sources.filesSha256[key] === m.source.filesSha256[key], `collision sources hash ${key} matches bound0`);
    }

    // ------------------------------------------------------- texture audit
    eq(m.textures.length, 17, 'texture block count');
    const totalTextureBytes = m.textures.reduce((s, t) => s + t.length, 0);
    eq(totalTextureBytes, 31624, 'texture block bytes sum');
    let nextTexOffset = 0;
    for (const t of m.textures) {
      eq(t.offset, nextTexOffset, `texture ${t.asset} sequential offset`);
      nextTexOffset += t.length;
      ok(t.width === 32 && (t.height === 32 || t.height === 64), `texture ${t.asset} dimensions 32x32/32x64`);
      eq(t.format, 'RGBA16', `texture ${t.asset} format`);
      eq(t.stats.semiTransparentPixels, 0, `texture ${t.asset} has no fractional alpha`);
      if (t.colorKey !== null) {
        eq(t.colorKey, 255, `texture ${t.asset} color key 255`);
        eq(t.headerByte0, 0x83, `texture ${t.asset} header byte0 8bpp+key`);
      } else {
        eq(t.headerByte0, 0x03, `texture ${t.asset} header byte0 8bpp opaque`);
      }
    }
    const texByAsset = Object.fromEntries(m.textures.map((t) => [t.asset, t]));
    eq(texByAsset['levels/bob/0.rgba16.png'].blockSha256, EXPECTED.bob0BlockSha256, 'bob/0 block hash');
    eq(texByAsset['levels/bob/0.rgba16.png'].rgbaSha256, EXPECTED.bob0RgbaSha256, 'bob/0 rgba hash');
    eq(texByAsset['levels/bob/0.rgba16.png'].stats.transparentPixels, 472, 'bob/0 transparent texels');
    eq(texByAsset['levels/bob/0.rgba16.png'].stats.exact, true, 'bob/0 lossless palette');
    eq(texByAsset['textures/generic/bob_textures.08800.rgba16.png'].blockSha256, EXPECTED.fenceBlockSha256, 'fence block hash');
    eq(texByAsset['textures/generic/bob_textures.08800.rgba16.png'].rgbaSha256, EXPECTED.fenceRgbaSha256, 'fence rgba hash');
    eq(texByAsset['textures/generic/bob_textures.08800.rgba16.png'].stats.transparentPixels, 512, 'fence transparent texels');
    eq(texByAsset['textures/generic/bob_textures.08800.rgba16.png'].stats.opaqueColors, 7, 'fence opaque colors');
    eq(texByAsset['levels/bob/2.rgba16.png'].stats.exact, false, 'bob/2 requires quantization');
    eq(texByAsset['levels/bob/2.rgba16.png'].stats.opaqueColors, 318, 'bob/2 opaque color count');
    eq(texByAsset['levels/bob/3.rgba16.png'].stats.exact, false, 'bob/3 requires quantization');
    eq(texByAsset['levels/bob/3.rgba16.png'].stats.opaqueColors, 303, 'bob/3 opaque color count');
    eq(texByAsset['textures/generic/bob_textures.09800.rgba16.png'].stats.exact, false, 'generic 09800 requires quantization');
    eq(texByAsset['textures/generic/bob_textures.06000.rgba16.png'].width, 32, '06000 width');
    eq(texByAsset['textures/generic/bob_textures.06000.rgba16.png'].height, 64, '06000 height');
    eq(texByAsset['textures/generic/bob_textures.06000.rgba16.png'].length, 2824, '32x64 block length');
    ok(!m.textures.some((t) => t.asset.endsWith('.ia16.png')), 'IA16 shadow not packed into map bank');

    // ------------------------------------------------- BSROM + payload decode
    const parsedBanks = parseBsromText(bsromA.toString('utf8'));
    eq(parsedBanks.size, 4, 'BSROM has four non-empty banks');
    const bank0 = parsedBanks.get(0);
    const bank1Stored = parsedBanks.get(1);
    const bank1 = Buffer.alloc(m.payload.bytes);
    bank1Stored.copy(bank1, 0, 0, Math.min(bank1Stored.length, m.payload.bytes));
    ok(bank1Stored.length <= m.payload.bytes, 'stored bank 1 is not longer than payload');
    const bank2 = parsedBanks.get(2);
    const bank3 = parsedBanks.get(3);
    eq(bank0.length, 31624, 'parsed bank 0 length');
    eq(bank1.length, 29040, 'parsed bank 1 logical length');
    eq(bank2.length, m.collision.package.bytes, 'parsed bank 2 length equals full collision package including trailer');
    eq(bank3.length, m.spawnTable.package.bytes, 'parsed bank 3 length equals full spawn package including trailer');
    eq(sha256(bank0), EXPECTED.bank0Sha256, 'parsed bank 0 SHA-256');
    eq(sha256(bank1), EXPECTED.payloadSha256, 'parsed bank 1 SHA-256');
    eq(sha256(bank2), EXPECTED.collisionPackageSha256, 'parsed bank 2 SHA-256');
    eq(sha256(bank3), m.spawnTable.package.sha256, 'parsed bank 3 SHA-256');
    eq(bank2.toString('ascii', 0, 4), 'BCOL', 'parsed bank 2 starts with BCOL');
    eq(bank2.toString('ascii', bank2.length - 4), 'BEND', 'parsed bank 2 ends with BEND');
    eq(bank3.toString('ascii', 0, 4), 'BSPN', 'parsed bank 3 starts with BSPN');
    eq(bank3.toString('ascii', bank3.length - 4), 'BEND', 'parsed bank 3 ends with BEND');
    eq(m.bsrom.bank2Bytes, m.collision.package.bytes, 'manifest bsrom.bank2Bytes');
    eq(m.bsrom.bank2Sha256, m.collision.package.sha256, 'manifest bsrom.bank2Sha256');
    eq(m.bsrom.bank2Bytes, 12796, 'manifest bsrom bank2 bytes');
    eq(m.bsrom.bank2Sha256, EXPECTED.collisionPackageSha256, 'manifest bsrom bank2 SHA-256');
    eq(m.bsrom.bank3Bytes, m.spawnTable.package.bytes, 'manifest bsrom.bank3Bytes');
    eq(m.bsrom.bank3Sha256, m.spawnTable.package.sha256, 'manifest bsrom.bank3Sha256');
    eq(m.bsrom.bank3Bytes, 1372, 'manifest bsrom bank3 bytes');
    eq(m.bsrom.bank3Sha256, '0fa1c4a716fdd9af688580794988dc3b25ed65ab276f1aba6732597c7a4af80a', 'manifest bsrom bank3 SHA-256');
    eq(m.bsrom.sha256, EXPECTED.bsromSha256, 'manifest BSROM SHA-256');
    eq(m.bsrom.banks, 4, 'manifest BSROM bank count');

    // Every texture block parses independently with AssetCore, with key/pixels.
    for (const t of m.textures) {
      const block = bank0.subarray(t.offset, t.offset + t.length);
      const parse = AssetCore.parseTexpolyBlock(bank0, t.offset);
      ok(parse.ok, `AssetCore parses block for ${t.asset}`);
      eq(parse.bpp, 8, `block bpp 8 for ${t.asset}`);
      eq(parse.mode, 3, `block mode 3 for ${t.asset}`);
      eq(parse.width, t.width, `block width for ${t.asset}`);
      eq(parse.height, t.height, `block height for ${t.asset}`);
      eq(parse.transparentIndex, t.colorKey, `block key for ${t.asset}`);
      eq(parse.blockBytes, t.length, `block length for ${t.asset}`);
      eq(sha256(block), t.blockSha256, `block hash for ${t.asset}`);
      if (t.colorKey !== null) {
        let keyed = 0;
        for (const p of parse.pixels) if (p === t.colorKey) keyed++;
        eq(keyed, t.stats.transparentPixels, `block keyed texel count for ${t.asset}`);
      }
    }
    eq(bank0[texByAsset['levels/bob/0.rgba16.png'].offset], 0x83, 'bob/0 header byte 0x83');
    eq(bank0[texByAsset['levels/bob/0.rgba16.png'].offset + 3], 255, 'bob/0 header key byte 255');

    // Geometry payload per-slot invariants.
    let totalTris = 0, totalVerts = 0;
    const covered = [];
    for (const s of m.slots) {
      const a = s.addresses;
      ok(a.vertexOffset >= 0 && a.triangleOffset >= a.vertexOffset + s.vertexCount * 6, `slot ${s.slot} vertex table fits before triangles`);
      ok(a.triangleOffset % 2 === 0, `slot ${s.slot} even triangle offset`);
      eq(a.triangleOffset - a.vertexOffset, s.vertexBytes, `slot ${s.slot} vertex byte count`);
      eq(a.triangleOffset + s.triangleCount * 9, s.textured ? a.triangleOffset + s.triangleBytes : a.endOffset, `slot ${s.slot} triangle table extent`);
      if (s.textured) {
        ok(a.uvOffset >= a.triangleOffset + s.triangleBytes, `slot ${s.slot} UV table follows triangles`);
        ok(a.uvOffset % 2 === 0, `slot ${s.slot} even UV offset`);
        eq(s.uvBytes, s.triangleCount * 12, `slot ${s.slot} UV byte count`);
        eq(a.uvOffset + s.uvBytes, a.endOffset, `slot ${s.slot} UV ends at slot end`);
      } else {
        eq(a.uvOffset, null, `slot ${s.slot} has no UV table`);
        eq(a.endOffset, a.triangleOffset + s.triangleBytes, `slot ${s.slot} end offset`);
      }
      eq(s.triangleBytes, s.triangleCount * 9, `slot ${s.slot} triangle bytes`);
      ok(a.endOffset <= bank1.length, `slot ${s.slot} payload within bank 1`);
      for (const [lo, hi] of [[a.vertexOffset, a.vertexOffset + s.vertexBytes], [a.triangleOffset, a.triangleOffset + s.triangleBytes], ...(s.textured ? [[a.uvOffset, a.uvOffset + s.uvBytes]] : [])]) {
        for (const [plo, phi] of covered) ok(hi <= plo || lo >= phi, `slot ${s.slot} segment does not overlap another segment`);
        covered.push([lo, hi]);
      }
      let maxIndex = -1;
      for (let t = 0; t < s.triangleCount; t++) {
        const toff = a.triangleOffset + t * 9;
        for (let k = 0; k < 3; k++) {
          const idx = readU16LE(bank1, toff + k * 2);
          if (idx >= s.vertexCount) failures.push(`slot ${s.slot} triangle ${t} index ${idx} >= ${s.vertexCount}`);
          if (idx > maxIndex) maxIndex = idx;
        }
      }
      ok(maxIndex < s.vertexCount, `slot ${s.slot} triangle indices reference valid vertices`);
      // Verify vertex records are finite signed values and at least one nonzero.
      let anyVertex = false;
      for (let v = 0; v < s.vertexCount; v++) {
        const voff = a.vertexOffset + v * 6;
        const x = readS16LE(bank1, voff), y = readS16LE(bank1, voff + 2), z = readS16LE(bank1, voff + 4);
        if (x !== 0 || y !== 0 || z !== 0) anyVertex = true;
        ok(x >= -32768 && x <= 32767 && y >= -32768 && y <= 32767 && z >= -32768 && z <= 32767, `slot ${s.slot} vertex ${v} in int16 range`);
      }
      ok(anyVertex, `slot ${s.slot} has nonzero vertices`);
      totalTris += s.triangleCount;
      totalVerts += s.vertexCount;
    }
    eq(totalTris, 1111, 'sum slot triangle counts');
    eq(totalVerts, 951, 'sum slot vertex counts');
    eq(m.slots[0].addresses.vertexOffset, 0, 'first slot starts payload at 0');
    eq(Math.max(...m.slots.map((s) => s.addresses.endOffset)), 29040, 'last slot ends at payload end');

    // Map/alpha/props table spot checks: alpha two-sided UV count matches doubled tris.
    eq(m.slots[15].uvBytes, 8 * 12, 'fence UV bytes');
    eq(m.slots[16].uvBytes, 40 * 12, 'bob alpha UV bytes');
    eq(m.slots[18].uvBytes, 6 * 12, 'grate UV bytes');

    // Deterministic pixel-region geometry check: project alpha slot 15 with the
    // emulator's camera math and confirm it lands inside the fixed reference
    // regions used by the live pixel verifier (alpha slots draw over terrain).
    const projectSlotBBox = (slot, cam) => {
      const yaw = cam.yaw / 256 * Math.PI * 2;
      const pitch = cam.pitch / 256 * Math.PI * 2;
      const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
      const cp = Math.cos(pitch), sp = Math.sin(pitch);
      const v00 = cyaw, v01 = 0, v02 = -syaw;
      const v10 = -sp * syaw, v11 = cp, v12 = -sp * cyaw;
      const v20 = cp * syaw, v21 = sp, v22 = cp * cyaw;
      const focal = 128 / Math.tan((cam.fov * Math.PI / 180) / 2);
      const cx = cam.positionRawQ88[0] / 256;
      const cy = cam.positionRawQ88[1] / 256;
      const cz = cam.positionRawQ88[2] / 256;
      let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity, visible = 0;
      for (let v = 0; v < slot.vertexCount; v++) {
        const off = slot.addresses.vertexOffset + v * 6;
        const dx = readS16LE(bank1, off) / 256 - cx;
        const dy = readS16LE(bank1, off + 2) / 256 - cy;
        const dz = readS16LE(bank1, off + 4) / 256 - cz;
        const vx = v00 * dx + v01 * dy + v02 * dz;
        const vy = v10 * dx + v11 * dy + v12 * dz;
        const vz = v20 * dx + v21 * dy + v22 * dz;
        if (vz < 0.0625) continue;
        visible++;
        const sx = 128 + focal * vx / vz;
        const sy = 128 - focal * vy / vz;
        minx = Math.min(minx, sx); maxx = Math.max(maxx, sx);
        miny = Math.min(miny, sy); maxy = Math.max(maxy, sy);
      }
      return visible ? { minx, miny, maxx, maxy, visible } : null;
    };
    const p15Overview = projectSlotBBox(m.slots[15], m.cameras.overview);
    ok(p15Overview && p15Overview.visible === m.slots[15].vertexCount, 'overview alpha slot 15 vertices all project in front of camera');
    ok(p15Overview.minx >= 90 && p15Overview.maxx <= 120 && p15Overview.miny >= 80 && p15Overview.maxy <= 110, 'overview alpha slot 15 projects inside live reference region');
    const p15Spawn = projectSlotBBox(m.slots[15], m.cameras.spawn);
    ok(p15Spawn && p15Spawn.visible === m.slots[15].vertexCount, 'spawn alpha slot 15 vertices all project in front of camera');
    ok(p15Spawn.minx >= 0 && p15Spawn.maxx <= 75 && p15Spawn.miny >= 125 && p15Spawn.maxy <= 145, 'spawn alpha slot 15 projects inside live reference region');

    // ------------------------------------------------------- generated scripts
    const script = bsA.toString('utf8');
    const spawnScript = spawnBsA.toString('utf8');
    for (const [label, text, program] of [
      ['overview', script, m.programs.overview],
      ['spawn', spawnScript, m.programs.spawn],
    ]) {
      ok(text.includes('ramh16(2048)'), `${label} script sets 64 KB RAM rows`);
      ok(text.includes('romb(1)'), `${label} script selects geometry bank 1`);
      ok(text.includes('ipt16(0u16, 2048u16, 29040u16)'), `${label} script copies payload bank 1 to RAM 2048`);
      eq((text.match(/^texmeshdef\(/gm) || []).length, 20, `${label} script defines all 20 textured slots`);
      eq((text.match(/^mesh\(/gm) || []).length, 17, `${label} script draws the 17 map slots (props loaded, not placed)`);
      eq((text.match(/^meshdef\(/gm) || []).length, 0, `${label} script has no flat mesh draws`);
      ok(!/^mesh\(1[7-9],/m.test(text), `${label} script does not draw unplaced prop slots`);
      ok(text.includes('rgb(119, 158, 253)'), `${label} script uses sampled water-sky flat color`);
      ok(text.includes('fog(160, 160, 160, 2149, 15000)'), `${label} script enables derived linear fog`);
      ok(text.includes('loc:frame') && text.includes('jmp(to:frame)'), `${label} script render loop present`);
      const idx = (needle) => text.indexOf(needle);
      ok(idx('loc:frame') < idx('rgb(119, 158, 253)'), `${label} rgb sets sky before scene`);
      ok(idx('rgb(119, 158, 253)') < idx('scene('), `${label} rgb precedes scene`);
      ok(idx('scene(') < idx('fog(160, 160, 160, 2149, 15000)'), `${label} scene precedes fog`);
      ok(idx('fog(160, 160, 160, 2149, 15000)') < idx('mesh(0,'), `${label} fog precedes mesh draws`);
      ok(idx('mesh(14,') < idx('mesh(15,'), `${label} opaque map slots precede alpha slot 15`);
      ok(idx('mesh(15,') < idx('mesh(16,'), `${label} alpha slot 15 precedes alpha slot 16`);
      ok(idx('mesh(16,') < idx('mshow()'), `${label} alpha slots draw before present`);
      ok(text.length === program.scriptBytes, `${label} manifest script byte count matches file`);
    }
    ok(script.includes('scene(0, 3072, 6144, 128, 238, 65)'), 'overview script uses fixed overview camera');
    ok(spawnScript.includes('scene(3072, 896, 3328, 160, 0, 65)'), 'spawn script uses fixed spawn camera (v2 mirrored Q8.8 raw)');
    const normalizeCamera = (text) => text
      .replace(/^; View:.*$/m, '; View: X')
      .replace(/^scene\(.*$/m, 'scene(X)');
    eq(normalizeCamera(script), normalizeCamera(spawnScript), 'spawn script differs only in view label + scene line');

    // ------------------------------------------------------- determinism check
    const resB = await runOne(outB);
    eq(fs.readFileSync(path.join(outB, 'bobomb_map.bs'), 'utf8'), script, 'second run overview script byte-identical');
    eq(fs.readFileSync(path.join(outB, 'bobomb_map_spawn.bs'), 'utf8'), spawnScript, 'second run spawn script byte-identical');
    eq(fs.readFileSync(path.join(outB, 'bobomb_collision_probe.bs'), 'utf8'), probeBsA.toString('utf8'), 'second run probe script byte-identical');
    eq(fs.readFileSync(path.join(outB, 'bobomb_map.bsrom'), 'utf8'), bsromA.toString('utf8'), 'second run BSROM byte-identical');
    eq(fs.readFileSync(path.join(outB, 'bobomb_map.manifest.json'), 'utf8'), manifestA.toString('utf8'), 'second run manifest byte-identical');
    eq(resB.manifest.bsrom.sha256, m.bsrom.sha256, 'second run BSROM hash stable');

    if (failures.length) {
      console.error('FAIL bobomb map');
      for (const f of failures) console.error('  - ' + f);
      process.exit(1);
    }
    console.log(`PASS bobomb map (${checks} checks)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
