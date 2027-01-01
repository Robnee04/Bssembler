// Inside the Castle area 1 (lobby, geo branch castle_geo_000F30) static profile.
// Static geometry/textures only: no collision, spawn, world placements or play
// program are generated for this profile.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateStaticCourse } from '../static-course.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export const DEFAULT_DECOMP = 'J:/thesloppening/sm64-master';
export const DEFAULT_ROM = path.join(DEFAULT_DECOMP, 'Super Mario 64 (USA).z64');
export const DEFAULT_OUT = path.join(ROOT, 'castle-lobby-assets');

export const CASTLE_LOBBY_MODEL = 'castle_inside_area1_lobby';
export const CASTLE_LOBBY_GEO_BRANCH = 'castle_geo_000F30';
export const CASTLE_LOBBY_CAMERA = Object.freeze({
  name: 'lobby',
  // Mirrored SM64 view camera: source x=-2, yaw=128 (yaw 128 mirrors to itself).
  x: 2,
  y: 4,
  z: 10,
  yaw: 128,
  pitch: 238,
  fov: 65,
});

export const CASTLE_LOBBY_PROFILE = Object.freeze({
  id: 'castle-inside-lobby-area1',
  generator: 'tools/import-castle-lobby.mjs',
  modelName: CASTLE_LOBBY_MODEL,
  decompDir: DEFAULT_DECOMP,
  outDir: DEFAULT_OUT,
  geoBranch: CASTLE_LOBBY_GEO_BRANCH,
  paths: Object.freeze({
    geoFile: 'levels/castle_inside/areas/1/geo.inc.c',
    modelFiles: Object.freeze([
      'levels/castle_inside/areas/1/2/model.inc.c',
      'levels/castle_inside/areas/1/3/model.inc.c',
      'levels/castle_inside/areas/1/4/model.inc.c',
      'levels/castle_inside/areas/1/6/model.inc.c',
      'levels/castle_inside/areas/1/7/model.inc.c',
    ]),
    textureIncludes: 'levels/castle_inside/texture.inc.c',
    levelYaml: 'levels/castle_inside/level.yaml',
    extraBoundFiles: Object.freeze([
      'levels/castle_inside/areas/1/geo.inc.c',
      'levels/castle_inside/level.yaml',
    ]),
  }),
  textureVersion: 'us',
  genericTextures: Object.freeze({
    symbolPattern: /^inside_0900([0-9A-Fa-f]{4})$/,
    assetPrefix: 'textures/inside/inside_castle_textures',
  }),
  materialPolicy: Object.freeze({
    excludeIA: true,
    excludeSymbols: Object.freeze([]),
  }),
  skyColor: Object.freeze([18, 16, 26]),
  sky: Object.freeze({
    mode: 'flat-fixed',
    color: Object.freeze([18, 16, 26]),
    note: 'fixed dark background because castle_inside has skybox-bin: null and GEO_BACKGROUND_COLOR(0x0001); static Bssembler background is a single RGB clear color',
  }),
  background: Object.freeze({
    sm64: 'GEO_BACKGROUND_COLOR(0x0001) inside GEO_NODE_ORTHO(100)',
    bssembler: 'fixed RGB clear color',
  }),
  fog: false,
  cameras: Object.freeze([CASTLE_LOBBY_CAMERA]),
  primaryCamera: 'lobby',
  payloadBase: 2048,
  outputBase: 'castle_lobby',
  title: 'Inside the Castle area 1 lobby static render (generated; do not edit by hand)',
  viewNote: 'flat sky',
  regenerateCommand: 'node tools/import-castle-lobby.mjs',
  bsromComment: 'Bssembler banked ROM image (Inside the Castle lobby static profile)',
});

export async function generateCastleLobby(options = {}) {
  return generateStaticCourse(CASTLE_LOBBY_PROFILE, options);
}
