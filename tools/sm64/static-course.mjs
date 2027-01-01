// Generic static-render course pipeline for SM64 decomp geometry.
// A profile supplies decomp source paths, texture-bank rules, camera/sky/fog
// metadata and output names; this module emits deterministic BSROM + script +
// manifest using the shared toolkit modules.

import fs from 'node:fs';
import path from 'node:path';
import { assembleBscript } from '../../meshEditor/exporter.js';
import {
  EXPECTED_ROM_SHA1,
  EXPECTED_ROM_SIZE,
  RAM_ROWS,
  RAM_BYTES,
  RUNTIME_RESERVE_BYTES,
  MAX_SLOTS,
  ROM_BANK_SIZE,
} from './constants.mjs';
import { sha256, align256, readText, assetSourceHashes } from './util.mjs';
import {
  verifyRom,
  parseAssetsJson,
  loadMio0Cache,
  extractSkyboxImage,
  sm64FogToBssembler,
} from './assets.mjs';
import { parseTextureIncludes } from './decomp.mjs';
import {
  readModelFromFiles,
  collectExcludedMaterialInfo,
  assignSlots,
  isExcludedDraw,
  buildTextureModels,
  buildSlotGeometry,
  packGeometryPayload,
  buildModelSummary,
} from './geometry.mjs';
import { writeBsrom } from './encoders.mjs';
import {
  cameraView,
  buildStaticRenderScript,
  buildBudgetReport,
  buildLimitsReport,
  makeProgramRecord,
} from './manifest.mjs';

function resolveFog(profile, allDraws, geoSource) {
  if (profile.fog === false || profile.fog === null) return null;
  if (profile.fog && typeof profile.fog === 'object') {
    const f = profile.fog;
    const fogRange = [f.near, f.far];
    let cameraNear = f.cameraNear;
    let cameraFar = f.cameraFar;
    if (cameraNear == null || cameraFar == null) {
      const fm = /GEO_CAMERA_FRUSTUM(?:_WITH_FUNC)?\s*\(\s*([^,]+),\s*([^,]+),\s*([^,]+),/.exec(geoSource);
      if (!fm) throw new Error('Could not find GEO_CAMERA_FRUSTUM for profile fog conversion');
      cameraNear = Number(fm[2]);
      cameraFar = Number(fm[3]);
    }
    const conversion = sm64FogToBssembler(fogRange[0], fogRange[1], cameraNear, cameraFar);
    return {
      near: fogRange[0],
      far: fogRange[1],
      color: f.color.slice(),
      ...conversion,
      instruction: `fog(${f.color[0]}, ${f.color[1]}, ${f.color[2]}, ${conversion.bssembler.startRawQ88}, ${conversion.bssembler.endRawQ88})`,
    };
  }
  const candidates = allDraws.filter((d) =>
    d.state.fog || d.state.fogColor || d.state.fogNear != null || d.state.fogFar != null
  );
  if (!candidates.length) return null;
  for (const d of candidates) {
    if (!Array.isArray(d.state.fogColor) || d.state.fogNear == null || d.state.fogFar == null) {
      throw new Error('Incomplete SM64 fog state in included draw: ' + JSON.stringify(d.state));
    }
  }
  const signatures = new Set(candidates.map((d) => JSON.stringify([
    d.state.fogColor, d.state.fogNear, d.state.fogFar,
  ])));
  if (signatures.size > 1) {
    throw new Error('Inconsistent fog state across draws: ' + [...signatures].join(' / '));
  }
  const draw = candidates[0];
  const fm = /GEO_CAMERA_FRUSTUM(?:_WITH_FUNC)?\s*\(\s*([^,]+),\s*([^,]+),\s*([^,]+),/.exec(geoSource);
  if (!fm) throw new Error('Could not find GEO_CAMERA_FRUSTUM for fog conversion');
  const cameraNear = Number(fm[2]);
  const cameraFar = Number(fm[3]);
  const color = draw.state.fogColor;
  const range = [draw.state.fogNear, draw.state.fogFar];
  const conversion = sm64FogToBssembler(range[0], range[1], cameraNear, cameraFar);
  return {
    near: range[0],
    far: range[1],
    color,
    ...conversion,
    instruction: `fog(${color[0]}, ${color[1]}, ${color[2]}, ${conversion.bssembler.startRawQ88}, ${conversion.bssembler.endRawQ88})`,
  };
}

function resolveSky(profile, assets, getMio0, decompDir) {
  if (Array.isArray(profile.skyColor)) {
    return {
      skyColor: profile.skyColor.slice(),
      skyManifest: {
        mode: (profile.sky && profile.sky.mode) || 'flat-fixed',
        color: profile.skyColor.slice(),
        ...(profile.sky && profile.sky.note ? { note: profile.sky.note } : {}),
      },
      skybox: null,
    };
  }
  const levelYamlRel = profile.paths && profile.paths.levelYaml;
  if (!levelYamlRel) throw new Error('Profile needs skyColor or paths.levelYaml with skybox-bin');
  const levelYamlPath = path.join(decompDir, levelYamlRel);
  const levelYaml = readText(levelYamlPath);
  const skyboxBinMatch = /skybox-bin:\s*([A-Za-z0-9_-]+)/.exec(levelYaml);
  if (!skyboxBinMatch) throw new Error('Could not find skybox-bin in ' + levelYamlPath);
  const skyboxBin = skyboxBinMatch[1];
  const skyboxAsset = `textures/skyboxes/${skyboxBin}.png`;
  const skybox = extractSkyboxImage(assets, getMio0, skyboxAsset);
  const skyColor = skybox.sampledRgb;
  const skyboxManifest = { ...skybox };
  delete skyboxManifest.rgba;
  return {
    skyColor,
    skyManifest: {
      mode: 'flat-fallback',
      color: skyColor,
      skyboxBin,
      skybox: skyboxManifest,
      panorama: {
        rendered: false,
        reason: 'flat fallback selected: the Bssembler software renderer clears the scene to one RGB color and exposes no textured scene background',
      },
    },
    skybox,
  };
}

function buildSlotManifest(orderedGroups, textureResult, textureManifestByAsset, options = {}) {
  const mirrorX = options.mirrorX !== false;
  const slotGroupsById = new Map();
  const slotsManifest = [];
  let slotId = 0;
  for (const group of orderedGroups) {
    let texInfo = null;
    if (group.draws[0].state.texEnabled && group.draws[0].state.texSymbol) {
      const rawInfo = textureResult.materialTextureInfo.get(group.key);
      texInfo = {
        ...rawInfo,
        block: textureResult.textureManifest.find((t) => t.asset === rawInfo.assetKey),
      };
    }
    const geometry = buildSlotGeometry(group, texInfo, { mirrorX });
    group.geometry = geometry;
    group.slot = slotId;
    group.texInfo = texInfo;
    group.meta = textureManifestByAsset.get(texInfo ? texInfo.assetKey : '');
    slotGroupsById.set(slotId, { id: slotId, group, geometry });
    slotId++;
  }

  const layoutList = slotGroupsById.size ? Array.from({ length: slotGroupsById.size }, () => ({})) : [];
  const payload = packGeometryPayload(orderedGroups, layoutList);

  for (let i = 0; i < orderedGroups.length; i++) {
    const group = orderedGroups[i];
    const geom = group.geometry;
    const layout = layoutList[i];
    const texBlock = group.meta;
    const textured = geom.textured;
    const smoothValues = [...group.smoothStates];
    slotsManifest.push({
      slot: i,
      name: group.draws[0].state.texSymbol || 'untextured',
      model: group.model,
      materialKey: group.key,
      layer: group.layer,
      combiner: group.draws[0].state.combiner,
      textureEnabled: !!(group.draws[0].state.texEnabled && group.draws[0].state.texSymbol),
      textured,
      cullBack: group.draws[0].state.cullBack,
      twoSided: !group.draws[0].state.cullBack,
      lighting: group.draws[0].state.lighting,
      fog: group.draws[0].state.fog,
      shading: smoothValues.length === 1 ? (smoothValues[0] ? 'smooth' : 'flat') : 'mixed',
      clampS: group.clampStates.has('S'),
      clampT: group.clampStates.has('T'),
      sourceDisplayLists: [...group.dlNames].sort(),
      sourceTriangles: geom.sourceTriangles,
      vertexCount: geom.vertices.length,
      triangleCount: geom.triangles.length,
      triangleBytes: layout.triangleBytes,
      addresses: {
        payloadOffset: layout.vertexOffset,
        vertexOffset: layout.vertexOffset,
        triangleOffset: layout.triangleOffset,
        uvOffset: layout.uvOffset,
        endOffset: layout.endOffset,
      },
      vertexBytes: geom.vertices.length * 6,
      uvBytes: layout.uvBytes,
      payloadBytes: layout.endOffset - layout.vertexOffset,
      texture: textured ? {
        symbol: group.draws[0].state.texSymbol,
        asset: texBlock.asset,
        bank: 0,
        offset: texBlock.offset,
        length: texBlock.length,
        width: texBlock.width,
        height: texBlock.height,
        format: texBlock.format,
        colorKey: texBlock.colorKey,
        hasTransparency: texBlock.colorKey !== null,
        stats: texBlock.stats,
      } : null,
    });
  }
  return { slotsManifest, slotGroupsById, payload, layoutList };
}

export async function generateStaticCourse(profile, options = {}) {
  const decompDir = path.resolve(options.decompDir || profile.decompDir || 'J:/thesloppening/sm64-master');
  const romPath = path.resolve(options.romPath || path.join(decompDir, 'Super Mario 64 (USA).z64'));
  const outDir = path.resolve(options.outDir || profile.outDir);
  const log = options.quiet ? () => {} : (...args) => console.log(...args);

  const romBuf = fs.readFileSync(romPath);
  const romInfo = verifyRom(romBuf, {
    expectedSize: profile.expectedRomSize ?? EXPECTED_ROM_SIZE,
    expectedSha1: profile.expectedRomSha1 ?? EXPECTED_ROM_SHA1,
  });
  const rom = romBuf;
  const { file: assetsFile, assets } = parseAssetsJson(decompDir);
  const getMio0 = loadMio0Cache(rom);
  const textureIncludePath = path.join(decompDir, profile.paths.textureIncludes);
  const textureIncludes = parseTextureIncludes(readText(textureIncludePath), {
    version: profile.textureVersion || 'us',
  });
  const inputs = {
    decompDir,
    rom,
    assets,
    getMio0,
    textureIncludes,
    textureCache: new Map(),
    genericTextures: profile.genericTextures,
  };

  const geoFile = path.join(decompDir, profile.paths.geoFile);
  const modelFiles = profile.paths.modelFiles.map((rel) => path.join(decompDir, rel));
  const modelData = readModelFromFiles(profile.modelName, {
    modelFiles,
    geoFile,
    geoBranch: profile.geoBranch,
  }, {
    materialPolicy: profile.materialPolicy || { excludeIA: true, excludeSymbols: [] },
  });
  const modelWithDraws = [{
    name: profile.modelName,
    collected: modelData.collected,
    sourceInfo: {
      geo: profile.paths.geoFile,
      geoBranch: profile.geoBranch || null,
      models: profile.paths.modelFiles.slice(),
      textureIncludes: profile.paths.textureIncludes,
      geoEntries: modelData.geoEntries.map((e) => ({ layer: e.layer, displayList: e.dl })),
    },
  }];

  const excludedMaterials = collectExcludedMaterialInfo([{
    name: profile.modelName,
    collected: modelData.collected,
  }], inputs);
  const modelGroups = assignSlots(modelWithDraws, inputs);
  const orderedGroups = [];
  for (const modelGroup of modelGroups) {
    for (const group of modelGroup.groups) {
      if (isExcludedDraw(group.draws[0].state, profile.materialPolicy || { excludeIA: true, excludeSymbols: [] })) continue;
      orderedGroups.push(group);
    }
  }
  if (!orderedGroups.length) throw new Error('Profile produced no drawable slots: ' + profile.id);
  if (orderedGroups.length > MAX_SLOTS) {
    throw new Error(`Material slot count ${orderedGroups.length} exceeds Bssembler limit ${MAX_SLOTS}`);
  }

  const textureResult = buildTextureModels(orderedGroups, inputs);
  const textureManifestByAsset = new Map(textureResult.textureManifest.map((t) => [t.asset, t]));
  const mirrorX = profile.mirrorX !== false;
  const { slotsManifest, slotGroupsById, payload } = buildSlotManifest(
    orderedGroups,
    textureResult,
    textureManifestByAsset,
    { mirrorX }
  );
  if (payload.length > 0xffff) {
    throw new Error(`Geometry payload ${payload.length} exceeds 16-bit IPT16 length`);
  }
  if (textureResult.bank0.length > ROM_BANK_SIZE) {
    throw new Error(`Texture bank ${textureResult.bank0.length} exceeds ${ROM_BANK_SIZE} bytes`);
  }

  const geoSource = readText(geoFile);
  const allDraws = orderedGroups.flatMap((g) => g.draws);
  const fogManifest = resolveFog(profile, allDraws, geoSource);
  const { skyColor, skyManifest } = resolveSky(profile, assets, getMio0, decompDir);

  const modelManifest = [];
  {
    const ids = orderedGroups.map((g, idx) => ({ g, idx }))
      .filter(({ g }) => g.model === profile.modelName)
      .map(({ idx }) => idx);
    const sourceInfo = {
      ...modelWithDraws[0].sourceInfo,
      parsedDisplayLists: modelData.collected.allDisplayLists,
      parsedVtxArrays: modelData.collected.allVtxArrays,
    };
    modelManifest.push(buildModelSummary(profile.modelName, ids, slotsManifest, slotGroupsById, null, sourceInfo));
  }

  const cameraDefs = Array.isArray(profile.cameras) ? profile.cameras : [profile.camera];
  const cameraViews = {};
  for (const cam of cameraDefs) {
    if (!cam || !cam.name) throw new Error('Static course profile needs named camera');
    cameraViews[cam.name] = cameraView(cam, cam.note ? { note: cam.note } : {});
  }
  const primaryCameraName = profile.primaryCamera || cameraDefs[0].name;
  const primaryCamera = cameraViews[primaryCameraName];

  const outputBase = profile.outputBase || profile.id;
  const outputFiles = {
    bs: `${outputBase}.bs`,
    bsrom: `${outputBase}.bsrom`,
    manifest: `${outputBase}.manifest.json`,
  };

  const buildDraft = (payloadBytesForDraft) => ({
    skyColor,
    fog: fogManifest,
    slots: slotsManifest,
    payload: { bytes: payloadBytesForDraft },
    bsrom: {
      bank0Bytes: textureResult.bank0.length,
      bank1Bytes: payloadBytesForDraft,
    },
    models: modelManifest,
  });

  let payloadBase = profile.payloadBase ?? 2048;
  let script = '';
  let compiled = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const draft = buildDraft(payload.length);
    script = buildStaticRenderScript(draft, payloadBase, primaryCamera, {
      modelName: profile.modelName,
      title: profile.title,
      viewNote: profile.viewNote,
      regenerateCommand: profile.regenerateCommand || 'node tools/import-castle-lobby.mjs',
    });
    try {
      compiled = await assembleBscript(script);
    } catch (err) {
      throw new Error(`${profile.id} script compile failed: ${err.message}`);
    }
    if (compiled.bytes.length <= payloadBase - 256) break;
    payloadBase = align256(compiled.bytes.length + 256);
  }
  if (!compiled || compiled.bytes.length > payloadBase - 256) {
    throw new Error('Could not place generated static render program below its payload base');
  }

  for (const s of slotsManifest) {
    s.addresses.ramVertex = payloadBase + s.addresses.vertexOffset;
    s.addresses.ramTriangle = payloadBase + s.addresses.triangleOffset;
    s.addresses.ramUv = s.addresses.uvOffset == null ? null : payloadBase + s.addresses.uvOffset;
  }

  const payloadBytes = payload.length;
  const requiredRamBytes = payloadBase + payloadBytes + RUNTIME_RESERVE_BYTES;
  if (requiredRamBytes > RAM_BYTES) {
    throw new Error(`RAM budget exceeded: ${requiredRamBytes} > ${RAM_BYTES} bytes`);
  }

  const banks = new Map();
  banks.set(0, textureResult.bank0);
  banks.set(1, payload);
  const bsromText = writeBsrom(banks, {
    comment: profile.bsromComment || `${profile.id} static course`,
  });
  const bsromBytes = Buffer.from(bsromText, 'utf8');

  const program = makeProgramRecord({
    file: outputFiles.bs,
    camera: primaryCameraName,
    payloadBase,
    compiledBytes: compiled.bytes.length,
    scriptText: script,
    compiled: compiled.bytes,
  });

  const boundPaths = Array.from(new Set([
    'assets.json',
    profile.paths.textureIncludes,
    profile.paths.geoFile,
    ...profile.paths.modelFiles,
    ...(profile.paths.extraBoundFiles || []),
  ]));
  const fileHashes = assetSourceHashes(decompDir, boundPaths);

  const counts = {
    modelSlots: slotsManifest.length,
    includedTextures: textureResult.textureManifest.length,
    excludedMaterialSlots: excludedMaterials.length,
    sourceTriangles: modelManifest.reduce((s, m) => s + m.sourceTriangles, 0),
    outputTriangles: modelManifest.reduce((s, m) => s + m.triangleCount, 0),
    excludedTriangles: excludedMaterials.reduce((s, m) => s + m.triangles, 0),
    totalSourceTriangles: modelManifest.reduce((s, m) => s + m.sourceTriangles, 0)
      + excludedMaterials.reduce((s, m) => s + m.triangles, 0),
  };

  const manifest = {
    schema: 'bssembler-sm64-static-course-manifest',
    version: 2,
    generator: profile.generator || 'tools/import-castle-lobby.mjs',
    profile: profile.id,
    source: {
      decomp: 'sm64-master (paths relative to decomp root)',
      rom: {
        file: path.basename(romPath),
        bytes: rom.length,
        sha1: romInfo.sha1,
        sha256: sha256(rom),
        expectedSha1: EXPECTED_ROM_SHA1,
        verified: true,
      },
      filesSha256: fileHashes,
      assetsJsonSha256: fileHashes['assets.json'],
    },
    coordinateSystem: {
      worldUnitsPerSm64Unit: 1 / 512,
      rawQ88PerSm64Unit: 0.5,
      yUp: true,
      xMirrored: mirrorX,
      handednessCorrection: mirrorX
        ? 'v2: SM64 right-handed world mirrored on X after quantization; cameras mirrored (x -> -x, yaw byte -> -yaw) for left-handed Bssembler projection'
        : null,
      uv: 'SM64 s/t s10.5 -> Bssembler Q12.4 (raw = round(tc / 2)); top-down rows, no V flip',
      winding: mirrorX
        ? 'world X mirrored; SM64 triangle (a,b,c) -> Bssembler front (a,b,c); two-sided emits both'
        : 'SM64 triangle (a,b,c) -> Bssembler front (a,c,b); two-sided emits both',
      angles: mirrorX
        ? 'degrees -> source byte = round(deg * 256 / 360) & 255; mirrored yaw byte = -source byte & 255'
        : 'degrees -> byte = round(deg * 256 / 360) & 255',
    },
    skyColor,
    sky: {
      ...skyManifest,
      background: profile.background || null,
    },
    fog: fogManifest,
    cameras: cameraViews,
    camera: primaryCamera,
    slots: slotsManifest,
    excludedMaterials,
    models: modelManifest,
    textures: textureResult.textureManifest,
    payload: {
      bytes: payloadBytes,
      bank: 1,
      romOffset: 0,
      sha256: sha256(payload),
      layout: 'per slot: vertices (6 B each), even-aligned triangles (9 B each), even-aligned UVs (12 B/tri, textured only)',
    },
    bsrom: {
      bank0Bytes: textureResult.bank0.length,
      bank0Sha256: sha256(textureResult.bank0),
      bank1Bytes: payload.length,
      bank1Sha256: sha256(payload),
      bytes: bsromBytes.length,
      sha256: sha256(bsromBytes),
      format: 'BSROM 1',
      banks: 2,
    },
    programs: { render: program },
    program,
    budget: {
      ...buildBudgetReport({ requiredBytes: requiredRamBytes, runtimeReserveBytes: RUNTIME_RESERVE_BYTES }),
      programBytes: compiled.bytes.length,
      payloadBase,
      payloadBytes,
      ramRows: RAM_ROWS,
    },
    limits: buildLimitsReport({
      slotCount: slotsManifest.length,
      textureBankBytes: textureResult.bank0.length,
      payloadBankBytes: payloadBytes,
    }),
    counts,
    files: outputFiles,
  };

  fs.mkdirSync(outDir, { recursive: true });
  const bsPath = path.join(outDir, outputFiles.bs);
  const bsromPath = path.join(outDir, outputFiles.bsrom);
  const manifestPath = path.join(outDir, outputFiles.manifest);
  fs.writeFileSync(bsromPath, bsromText, 'utf8');
  fs.writeFileSync(bsPath, script, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  log(`${profile.id} static course importer`);
  log(`  ROM: ${romPath} (${rom.length} bytes, sha1 ${romInfo.sha1})`);
  log(`  slots: ${slotsManifest.length}/${MAX_SLOTS}, excluded: ${excludedMaterials.length}`);
  log(`  triangles: ${counts.sourceTriangles} source -> ${counts.outputTriangles} output`);
  log(`  textures: ${textureResult.textureManifest.length} blocks, bank 0 ${textureResult.bank0.length} bytes`);
  log(`  payload: ${payloadBytes} bytes (bank 1), sha256 ${manifest.payload.sha256.slice(0, 16)}...`);
  log(`  program: ${compiled.bytes.length} bytes, payload base ${payloadBase}, required RAM ${requiredRamBytes}/${RAM_BYTES}`);
  log(`  output: ${outDir}`);

  return {
    manifest,
    script,
    bsromText,
    payload,
    textureBank: textureResult.bank0,
    outDir,
    paths: {
      bs: bsPath,
      bsrom: bsromPath,
      manifest: manifestPath,
    },
  };
}
