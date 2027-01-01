#!/usr/bin/env node
/* v2 handedness correction regression: SM64 right-handed world data mirrored
 * once for Bssembler's left-handed camera/projection.
 *
 * Covers:
 * - raw X / yaw mirroring helpers (round-then-negate, -0 normalization)
 * - geometry vertex mirroring + winding inversion + unchanged UVs
 * - source-SM64 projection mirroring
 * - generated artifact/manifests carry consistent mirrored placement,
 *   camera, collision/probe and orbit-control contracts when present
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  quantizeMirroredXQ88,
  mirrorYawByte,
  buildSlotGeometry,
} from '../tools/sm64/geometry.mjs';
import { projectSm64Point } from '../tools/sm64/convert.mjs';
import { buildGameplayProgram, GAMEPLAY_CONTROLS } from '../tools/sm64/gameplay-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

function syntheticGroup(cullBack) {
  return {
    draws: [{
      verts: [
        { x: 10, y: 0, z: 0, s: 32, t: 0, rgba: [255, 255, 255, 255] },
        { x: 0, y: 0, z: 0, s: 0, t: 0, rgba: [255, 255, 255, 255] },
        { x: 0, y: 0, z: 10, s: 0, t: 32, rgba: [255, 255, 255, 255] },
      ],
      state: { cullBack, clampS: false, clampT: false },
    }],
  };
}

async function main() {
  // Quantization mirrors after rounding, preserving odd-coordinate rounding
  // and normalizing -0 to 0.
  eq(quantizeMirroredXQ88(0), 0, 'raw X mirror normalizes zero');
  ok(Object.is(quantizeMirroredXQ88(0), 0), 'raw X mirror returns +0 not -0');
  eq(quantizeMirroredXQ88(2), -1, 'raw X mirror negates rounded even coordinate');
  eq(quantizeMirroredXQ88(3), -2, 'raw X mirror negates rounded odd coordinate (round(1.5)=2)');
  eq(quantizeMirroredXQ88(-3), 1, 'raw X mirror negates rounded negative odd coordinate (round(-1.5)=-1)');
  eq(quantizeMirroredXQ88(1), -1, 'raw X mirror positive half rounds up then negates');
  eq(quantizeMirroredXQ88(-1), 0, 'raw X mirror negative half rounds to zero');

  // Yaw byte mirroring is exact negation modulo 256.
  eq(mirrorYawByte(0), 0, 'yaw 0 mirrors to 0');
  eq(mirrorYawByte(96), 160, 'yaw 96 mirrors to 160');
  eq(mirrorYawByte(32), 224, 'yaw 32 mirrors to 224');
  eq(mirrorYawByte(128), 128, 'yaw 128 mirrors to itself');
  eq(mirrorYawByte(1), 255, 'yaw 1 mirrors to 255');
  eq(mirrorYawByte(255), 1, 'yaw 255 mirrors to 1');

  // buildSlotGeometry mirrors X after quantization and flips front winding.
  const mirrored = buildSlotGeometry(syntheticGroup(true), null);
  eqJson(mirrored.vertices, [
    { x: -5, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 5 },
  ], 'mirrored slot vertices negate X after Q8.8 rounding');
  eqJson(mirrored.triangles.map((t) => t.indices), [[0, 1, 2]], 'mirrored cullBack triangle keeps source winding as Bssembler front');
  const legacy = buildSlotGeometry(syntheticGroup(true), null, { mirrorX: false });
  eqJson(legacy.vertices[0], { x: 5, y: 0, z: 0 }, 'unmirrored slot keeps source X');
  eqJson(legacy.triangles.map((t) => t.indices), [[0, 2, 1]], 'unmirrored cullBack triangle reverses source winding');
  const twoSided = buildSlotGeometry(syntheticGroup(false), null);
  eqJson(twoSided.triangles.map((t) => t.indices), [[0, 1, 2], [0, 2, 1]], 'two-sided mirrored slot emits both windings');

  // UVs are not flipped; corner order follows the mirrored triangle winding.
  const texturedGroup = {
    draws: [{
      verts: [
        { x: 10, y: 0, z: 0, s: 80, t: 32, rgba: [255, 255, 255, 255] },
        { x: 0, y: 0, z: 0, s: 0, t: 0, rgba: [255, 255, 255, 255] },
        { x: 0, y: 0, z: 10, s: 0, t: 80, rgba: [255, 255, 255, 255] },
      ],
      state: { cullBack: true, clampS: false, clampT: false },
    }],
  };
  const texGeom = buildSlotGeometry(texturedGroup, { width: 32, height: 32 });
  eqJson(texGeom.uvs, [40, 16, 0, 0, 0, 40], 'mirrored textured geometry keeps source UVs in mirrored winding order');

  // Source SM64 points are mirrored on X before projecting into the corrected
  // Bssembler camera. At yaw 0, +X is screen-right.
  const camera = { positionRawQ88: [0, 0, 0], yaw: 0, pitch: 0, fov: 90 };
  const projected = projectSm64Point(camera, [-512, 0, 1024]);
  eq(projected.screenX, 192, 'source -X point projects screen-right after mirroring');
  eq(projected.screenY, 128, 'mirrored point keeps screen Y');
  const unmirroredProjection = projectSm64Point(camera, [-512, 0, 1024], { mirrorX: false });
  eq(unmirroredProjection.screenX, 64, 'projection can opt out of mirroring');

  // Shared runtime generation: Left orbits the camera boom left (+yaw),
  // Right orbits it right (-yaw).
  const runtime = buildGameplayProgram({
    title: 'handedness probe runtime',
    payloadBase: 4096,
    payloadBytes: 64,
    collisionBase: 4352,
    collisionBytes: 64,
    spawnBase: 4608,
    spawnBytes: 32,
    meshBase: 100,
    skyColor: [0, 0, 0],
    spawn: { recordIndex: 0 },
  });
  ok(runtime.source.includes('; --- camera orbit (held): Left +2 yaw, Right -2 yaw (add 254) ---'), 'runtime documents Left +2 / Right -2 orbit');
  eq(GAMEPLAY_CONTROLS.find((c) => c.keys === 'Left').action, 'orbit camera yaw +2 per frame', 'controls doc Left increases yaw');
  eq(GAMEPLAY_CONTROLS.find((c) => c.keys === 'Right').action, 'orbit camera yaw -2 per frame (add 254)', 'controls doc Right decreases yaw');
  const leftBlock = runtime.source.slice(runtime.source.indexOf('loc:no_orbit_l') - 100, runtime.source.indexOf('loc:no_orbit_l'));
  const rightBlock = runtime.source.slice(runtime.source.indexOf('loc:no_orbit_r') - 100, runtime.source.indexOf('loc:no_orbit_r'));
  ok(leftBlock.includes('add(camYaw, 2, camYaw)'), 'runtime Left orbit increases camYaw by 2');
  ok(rightBlock.includes('add(camYaw, 254, camYaw)'), 'runtime Right orbit decreases camYaw by 2');

  // Empirical orbit check using the engine camera convention:
  // camera position = player - D*(sin yaw, cos yaw), view rotation Ry(-yaw).
  // Left (+2 yaw) moves the boom to camera-left (-X at yaw 0) and shifts a
  // forward world point to smaller screen X; Right (-2 yaw) does the inverse.
  const boomAndScreenX = (yawByte) => {
    const yaw = (yawByte & 255) / 256 * Math.PI * 2;
    const D = 100;
    const boomX = -D * Math.sin(yaw);
    const point = [0, 200]; // (x, z) far ahead of player at origin
    const cam = [boomX, -D * Math.cos(yaw)];
    const dx = point[0] - cam[0];
    const dz = point[1] - cam[1];
    const viewX = Math.cos(yaw) * dx - Math.sin(yaw) * dz;
    const viewZ = Math.sin(yaw) * dx + Math.cos(yaw) * dz;
    return { boomX, screenX: 128 + 256 * viewX / viewZ };
  };
  const orbitLeft = boomAndScreenX(2);
  const orbitRight = boomAndScreenX(254);
  ok(orbitLeft.boomX < -1, 'Left orbit moves camera boom to camera-left (negative X at yaw 0)');
  ok(orbitLeft.screenX < 127, 'Left orbit shifts forward world point screen-left');
  ok(orbitRight.boomX > 1, 'Right orbit moves camera boom to camera-right (positive X at yaw 0)');
  ok(orbitRight.screenX > 129, 'Right orbit shifts forward world point screen-right');

  // Generated Bob-omb artifacts: verify correction metadata and mirrored
  // placement/camera/spawn/probe contracts when artifacts are present.
  const mapManifestPath = path.join(ROOT, 'bobomb-assets', 'bobomb_map.manifest.json');
  if (fs.existsSync(mapManifestPath)) {
    const map = JSON.parse(fs.readFileSync(mapManifestPath, 'utf8'));
    eq(map.version, 5, 'map manifest is v5 handedness correction');
    eq(map.coordinateSystem.xMirrored, true, 'map manifest records xMirrored true');
    ok(/world mirrored on X after quantization/.test(map.coordinateSystem.handednessCorrection || ''), 'map manifest documents v2 handedness correction');
    ok(/world X mirrored/.test(map.coordinateSystem.winding || ''), 'map manifest documents mirrored winding');
    eqJson(map.cameras.spawn.positionRawQ88, [3072, 896, 3328], 'spawn camera x mirrored');
    eq(map.cameras.spawn.yaw, 160, 'spawn camera yaw mirrored');
    eq(map.placements[0].yawByte, 160, 'spawn record yaw mirrored');
    eq(map.placements[0].sourceYawByte, 96, 'spawn record retains source yaw byte');
    eqJson(map.placements[0].positionRawQ88, [3279, 0, 3232], 'spawn record raw X mirrored');
    eqJson(map.placements[0].positionSm64, [-6558, 0, 6464], 'spawn record retains source SM64 position');
    eq(map.models[0].bounds.rawQ88.min[0], -4096, 'map raw X min mirrored');
    eq(map.models[0].bounds.rawQ88.max[0], 4095, 'map raw X max mirrored');
    ok(map.collision.probe.cases.every((c) => c.inputs.x !== undefined), 'collision probe cases expose mirrored inputs');
    eq(map.collision.probe.cases.find((c) => c.name === 'spawn').inputs.x, 3279, 'collision spawn probe input X mirrored');
  } else {
    ok(true, 'bobomb map artifacts absent; static handedness checks only');
  }

  const playManifestPath = path.join(ROOT, 'bobomb-assets', 'bobomb_play.manifest.json');
  if (fs.existsSync(playManifestPath)) {
    const play = JSON.parse(fs.readFileSync(playManifestPath, 'utf8'));
    eq(play.version, 2, 'play manifest is v2');
    ok(/mirrored on X/.test(play.source.handednessCorrection || ''), 'play manifest records handedness correction');
    eqJson(play.spawn.positionRawQ88, [3279, 0, 3232], 'play manifest spawn X mirrored');
    eq(play.spawn.yawByte, 160, 'play manifest spawn yaw mirrored');
    eqJson(play.props.seesaw_platform.geometry.placement, { xRaw: 1151, yRaw: 359, zRaw: 512, yawByte: 224 }, 'seesaw placement X and yaw mirrored');
    eq(play.props.checkerboard_lift.xRaw, -806, 'checkerboard lift X mirrored');
    eq(play.props.cannon_launcher.xRaw, 2900, 'cannon launcher X mirrored');
    eq(play.props.cannon_launcher.targetX, -2050, 'cannon target X mirrored');
    eqJson(play.controlsDoc.find((c) => c.keys === 'Left'), { keys: 'Left', codes: [37], action: 'orbit camera yaw +2 per frame', mode: 'held' }, 'play manifest documents Left orbit boom-left');
    eqJson(play.controlsDoc.find((c) => c.keys === 'Right'), { keys: 'Right', codes: [39], action: 'orbit camera yaw -2 per frame (add 254)', mode: 'held' }, 'play manifest documents Right orbit boom-right');
  } else {
    ok(true, 'bobomb play artifacts absent; static handedness checks only');
  }

  const castleManifestPath = path.join(ROOT, 'castle-lobby-assets', 'castle_lobby.manifest.json');
  if (fs.existsSync(castleManifestPath)) {
    const castle = JSON.parse(fs.readFileSync(castleManifestPath, 'utf8'));
    eq(castle.version, 2, 'castle manifest is v2');
    eq(castle.coordinateSystem.xMirrored, true, 'castle manifest records xMirrored true');
    eq(castle.camera.position[0], 2, 'castle camera X mirrored');
    eqJson(castle.camera.positionRawQ88, [512, 1024, 2560], 'castle camera raw X mirrored');
  } else {
    ok(true, 'castle lobby artifacts absent; static handedness checks only');
  }

  if (failures.length) {
    console.error('FAIL bobomb handedness');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(`PASS bobomb handedness (${checks} checks)`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
