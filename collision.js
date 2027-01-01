/* Bssembler collision query core.
 *
 * Shared by the emulator's collision instructions (COLDEF / COLFLOOR /
 * COLCEIL / COLWALL) and the Node importer/tests. It ports the static-surface
 * query semantics from SM64's src/engine/surface_collision.c and
 * src/engine/surface_load.c to Bssembler's quantized collision format.
 *
 * Inputs (vertices, triangles and query coordinates) are signed 16-bit Q8.8
 * raw values: raw = round(sm64 / 2), 256 = 1 Bssembler world unit. Internally
 * the queries work in SM64-equivalent units (sm64 = raw * 2) so the decomp
 * constants (cell size 1024, level boundary 8192, 78-unit floor/ceil test,
 * 50-unit cell buffer, 200-unit max wall radius) apply directly.
 *
 * This file is a classic UMD module: `window.BssCollision` in the browser,
 * `module.exports` in Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BssCollision = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // SM64 surface_collision.h / surface_load.c constants (SM64 units).
  var LEVEL_BOUNDARY_MAX = 8192;
  var CELL_SIZE = 1024;
  var NUM_CELLS = 16;
  var NUM_CELLS_INDEX = 15;
  var FLOOR_LOWER_LIMIT = -11000;
  var CELL_HEIGHT_LIMIT = 20000;
  var FLOOR_HEIGHT_BUFFER = 78;
  var SURFACE_Y_MARGIN = 5;
  var CELL_BOUNDARY_BUFFER = 50;
  var MAX_WALL_RADIUS = 200;

  // SM64 surface types relevant to flags / queries.
  var SURFACE_HANGABLE = 0x05;
  var SURFACE_CLOSE_CAMERA = 0x0b;
  var SURFACE_INTANGIBLE = 0x12;
  var SURFACE_BOSS_FIGHT_CAMERA = 0x65;
  var SURFACE_CAMERA_ROTATE_LEFT = 0x70;
  var SURFACE_CAMERA_BOUNDARY = 0x72;

  // Stored gameplay flags byte (triangle record byte 7).
  var FLAG_SLIPPERY = 0x01;
  var FLAG_VERY_SLIPPERY = 0x02;
  var FLAG_NOT_SLIPPERY = 0x04;
  var FLAG_HANGABLE = 0x08;
  var FLAG_NO_CAM_COLLISION = 0x10;
  var FLAG_BOSS_FIGHT_CAMERA = 0x20;
  var FLAG_CAMERA_ROTATE_LEFT = 0x40;
  var FLAG_CLOSE_CAMERA = 0x80;

  // Query result sentinels in Q8.8 raw output units.
  var FLOOR_MISS_RAW = FLOOR_LOWER_LIMIT / 2; // -5500
  var CEIL_MISS_RAW = CELL_HEIGHT_LIMIT / 2; // 10000
  var NO_HIT_TYPE_FLAGS = 0xffff;

  // Cell list kinds.
  var KIND_FLOOR = 0;
  var KIND_CEIL = 1;
  var KIND_WALL = 2;

  function s16(v) {
    v = v & 0xffff;
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  function gameplayFlagsForType(type) {
    var t = type & 0xff;
    var flags = 0;
    // Physics classes from mario.c (floorClass).
    if (t === 0x14 || t === 0x2a || t === 0x35 || t === 0x79) flags |= FLAG_SLIPPERY;
    if (t === 0x13 || t === 0x2e || t === 0x36 || t === 0x73 || t === 0x74 || t === 0x75 || t === 0x78) flags |= FLAG_VERY_SLIPPERY;
    if (t === 0x15 || t === 0x37 || t === 0x7a) flags |= FLAG_NOT_SLIPPERY;
    if (t === SURFACE_HANGABLE) flags |= FLAG_HANGABLE;
    // surf_has_no_cam_collision() in surface_load.c.
    if (t === 0x76 || t === 0x77 || t === 0x78 || t === 0x7a) flags |= FLAG_NO_CAM_COLLISION;
    if (t === SURFACE_BOSS_FIGHT_CAMERA) flags |= FLAG_BOSS_FIGHT_CAMERA;
    if (t === SURFACE_CAMERA_ROTATE_LEFT) flags |= FLAG_CAMERA_ROTATE_LEFT;
    if (t === SURFACE_CLOSE_CAMERA) flags |= FLAG_CLOSE_CAMERA;
    return flags;
  }

  // lower_cell_index / upper_cell_index from surface_load.c (SM64 units).
  function lowerCellIndex(coord) {
    coord += LEVEL_BOUNDARY_MAX;
    if (coord < 0) coord = 0;
    var index = Math.trunc(coord / CELL_SIZE);
    if (coord % CELL_SIZE < CELL_BOUNDARY_BUFFER) index--;
    if (index < 0) index = 0;
    return index;
  }

  function upperCellIndex(coord) {
    coord += LEVEL_BOUNDARY_MAX;
    if (coord < 0) coord = 0;
    var index = Math.trunc(coord / CELL_SIZE);
    if (coord % CELL_SIZE > CELL_SIZE - CELL_BOUNDARY_BUFFER) index++;
    if (index > NUM_CELLS_INDEX) index = NUM_CELLS_INDEX;
    return index;
  }

  function queryCellIndex(coord) {
    return Math.trunc((coord + LEVEL_BOUNDARY_MAX) / CELL_SIZE) & NUM_CELLS_INDEX;
  }

  function makeSurface(v1, v2, v3, type, flags) {
    // v1/v2/v3 are raw Q8.8 -> SM64-equivalent (x2).
    var x1 = v1[0] * 2, y1 = v1[1] * 2, z1 = v1[2] * 2;
    var x2 = v2[0] * 2, y2 = v2[1] * 2, z2 = v2[2] * 2;
    var x3 = v3[0] * 2, y3 = v3[1] * 2, z3 = v3[2] * 2;

    // Same cross product as read_surface_data(): (v2-v1) x (v3-v2).
    var nx = (y2 - y1) * (z3 - z2) - (z2 - z1) * (y3 - y2);
    var ny = (z2 - z1) * (x3 - x2) - (x2 - x1) * (z3 - z2);
    var nz = (x2 - x1) * (y3 - y2) - (y2 - y1) * (x3 - x2);
    var mag = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (mag < 0.0001) return null;
    mag = 1.0 / mag;
    nx *= mag; ny *= mag; nz *= mag;

    var minY = Math.min(y1, y2, y3);
    var maxY = Math.max(y1, y2, y3);
    var kind = ny > 0.01 ? KIND_FLOOR : (ny < -0.01 ? KIND_CEIL : KIND_WALL);
    var xProjection = kind === KIND_WALL && (nx < -0.707 || nx > 0.707);

    return {
      v1: [x1, y1, z1],
      v2: [x2, y2, z2],
      v3: [x3, y3, z3],
      v1y: y1,
      nx: nx, ny: ny, nz: nz,
      oo: -(nx * x1 + ny * y1 + nz * z1),
      lowerY: minY - SURFACE_Y_MARGIN,
      upperY: maxY + SURFACE_Y_MARGIN,
      type: type & 0xff,
      flags: flags & 0xff,
      kind: kind,
      xProjection: xProjection,
    };
  }

  // buildDataset(vertices, triangles)
  //   vertices: array of {x,y,z} or [x,y,z] raw signed Q8.8 integers
  //   triangles: array of {v0,v1,v2,type,flags} (type/flags bytes optional)
  function buildDataset(vertices, triangles) {
    var verts = [];
    for (var i = 0; i < vertices.length; i++) {
      var v = vertices[i];
      if (Array.isArray(v)) verts.push([s16(v[0]), s16(v[1]), s16(v[2])]);
      else verts.push([s16(v.x), s16(v.y), s16(v.z)]);
    }

    var surfaces = [];
    var skipped = 0;
    var tris = triangles || [];
    for (var t = 0; t < tris.length; t++) {
      var tri = tris[t];
      var i0 = tri.v0 | 0, i1 = tri.v1 | 0, i2 = tri.v2 | 0;
      if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= verts.length || i1 >= verts.length || i2 >= verts.length) {
        skipped++;
        continue;
      }
      var type = tri.type != null ? (tri.type & 0xff) : 0;
      var flags = tri.flags != null ? (tri.flags & 0xff) : gameplayFlagsForType(type);
      var surface = makeSurface(verts[i0], verts[i1], verts[i2], type, flags);
      if (!surface) {
        skipped++;
        continue;
      }
      surfaces.push(surface);
    }

    // Spatial partition: 16x16 cells (SM64 CELL_SIZE 1024), three sorted
    // lists per cell (floors, ceilings, walls). Order matches add_surface():
    // floors descending by vertex1.y, ceilings ascending by vertex1.y, walls
    // in insertion (source) order; ties keep source order.
    var lists = new Array(NUM_CELLS * NUM_CELLS * 3);
    for (var li = 0; li < lists.length; li++) lists[li] = [];
    for (var s = 0; s < surfaces.length; s++) {
      var sf = surfaces[s];
      var minX = Math.min(sf.v1[0], sf.v2[0], sf.v3[0]);
      var maxX = Math.max(sf.v1[0], sf.v2[0], sf.v3[0]);
      var minZ = Math.min(sf.v1[2], sf.v2[2], sf.v3[2]);
      var maxZ = Math.max(sf.v1[2], sf.v2[2], sf.v3[2]);
      var minCX = lowerCellIndex(minX), maxCX = upperCellIndex(maxX);
      var minCZ = lowerCellIndex(minZ), maxCZ = upperCellIndex(maxZ);
      for (var cz = minCZ; cz <= maxCZ; cz++) {
        for (var cx = minCX; cx <= maxCX; cx++) {
          lists[(cz * NUM_CELLS + cx) * 3 + sf.kind].push(s);
        }
      }
    }
    for (var c = 0; c < NUM_CELLS * NUM_CELLS; c++) {
      var floorList = lists[c * 3 + KIND_FLOOR];
      floorList.sort(function (a, b) {
        var d = surfaces[b].v1y - surfaces[a].v1y;
        return d !== 0 ? d : a - b;
      });
      var ceilList = lists[c * 3 + KIND_CEIL];
      ceilList.sort(function (a, b) {
        var d = surfaces[a].v1y - surfaces[b].v1y;
        return d !== 0 ? d : a - b;
      });
      // Wall lists stay in source insertion order.
    }

    // Flatten into CSR arrays: offsets[cell*3+kind]..offsets[cell*3+kind+1].
    var listCount = NUM_CELLS * NUM_CELLS * 3;
    var offsets = new Uint32Array(listCount + 1);
    var total = 0;
    for (var k = 0; k < listCount; k++) {
      offsets[k] = total;
      total += lists[k].length;
    }
    offsets[listCount] = total;
    var refs = new Uint32Array(total);
    for (var k2 = 0; k2 < listCount; k2++) {
      var arr = lists[k2];
      var at = offsets[k2];
      for (var j = 0; j < arr.length; j++) refs[at + j] = arr[j];
    }

    return {
      vertices: verts,
      triangles: tris,
      triangleCount: tris.length,
      surfaces: surfaces,
      skippedTriangles: skipped,
      offsets: offsets,
      refs: refs,
      refCount: total,
      stats: countKind(surfaces),
    };
  }

  function countKind(surfaces) {
    var floors = 0, ceils = 0, walls = 0;
    for (var i = 0; i < surfaces.length; i++) {
      if (surfaces[i].kind === KIND_FLOOR) floors++;
      else if (surfaces[i].kind === KIND_CEIL) ceils++;
      else walls++;
    }
    return { floors: floors, ceils: ceils, walls: walls };
  }

  function missResult(sentinel) {
    return {
      hit: false,
      heightRaw: sentinel,
      heightSm64: sentinel * 2,
      type: 0xff,
      flags: 0,
      typeFlags: NO_HIT_TYPE_FLAGS,
      nx: 0, ny: 0, nz: 0,
      nxRaw: 0, nyRaw: 0, nzRaw: 0,
    };
  }

  function hitResult(surface, heightSm64) {
    return {
      hit: true,
      heightRaw: Math.round(heightSm64 / 2) || 0,
      heightSm64: heightSm64,
      type: surface.type,
      flags: surface.flags,
      typeFlags: (surface.type & 0xff) | ((surface.flags & 0xff) << 8),
      nx: surface.nx, ny: surface.ny, nz: surface.nz,
      nxRaw: Math.round(surface.nx * 256) || 0,
      nyRaw: Math.round(surface.ny * 256) || 0,
      nzRaw: Math.round(surface.nz * 256) || 0,
    };
  }

  function cellListRange(dataset, cellX, cellZ, kind) {
    var list = (cellZ * NUM_CELLS + cellX) * 3 + kind;
    return [dataset.offsets[list], dataset.offsets[list + 1]];
  }

  // find_floor_from_list(): first passing floor in cell list order.
  function scanFloorList(dataset, X, Y, Z, kind) {
    var cellX = queryCellIndex(X);
    var cellZ = queryCellIndex(Z);
    var range = cellListRange(dataset, cellX, cellZ, kind);
    var surfaces = dataset.surfaces;
    var refs = dataset.refs;
    for (var i = range[0]; i < range[1]; i++) {
      var s = surfaces[refs[i]];
      var x1 = s.v1[0], z1 = s.v1[2];
      var x2 = s.v2[0], z2 = s.v2[2];
      if ((z1 - Z) * (x2 - x1) - (x1 - X) * (z2 - z1) < 0) continue;
      var x3 = s.v3[0], z3 = s.v3[2];
      if ((z2 - Z) * (x3 - x2) - (x2 - X) * (z3 - z2) < 0) continue;
      if ((z3 - Z) * (x1 - x3) - (x3 - X) * (z1 - z3) < 0) continue;
      if (s.type === SURFACE_CAMERA_BOUNDARY) continue;
      if (s.ny === 0) continue;
      var height = -(X * s.nx + Z * s.nz + s.oo) / s.ny;
      if (Y - (height + -FLOOR_HEIGHT_BUFFER) < 0) continue;
      return { surface: s, height: height };
    }
    return null;
  }

  function findFloor(dataset, xRaw, yRaw, zRaw) {
    if (!dataset) return missResult(FLOOR_MISS_RAW);
    var X = s16(xRaw) * 2, Y = s16(yRaw) * 2, Z = s16(zRaw) * 2;
    if (X <= -LEVEL_BOUNDARY_MAX || X >= LEVEL_BOUNDARY_MAX) return missResult(FLOOR_MISS_RAW);
    if (Z <= -LEVEL_BOUNDARY_MAX || Z >= LEVEL_BOUNDARY_MAX) return missResult(FLOOR_MISS_RAW);
    var res = scanFloorList(dataset, X, Y, Z, KIND_FLOOR);
    if (res && res.surface.type === SURFACE_INTANGIBLE) {
      // find_floor(): skip SURFACE_INTANGIBLE by rescanning below it.
      var y2 = Math.trunc(res.height - 200.0);
      var res2 = scanFloorList(dataset, X, y2, Z, KIND_FLOOR);
      if (res2) res = res2;
    }
    if (!res) return missResult(FLOOR_MISS_RAW);
    return hitResult(res.surface, res.height);
  }

  // find_ceil_from_list(): first passing ceiling in cell list order.
  function scanCeilList(dataset, X, Y, Z) {
    var cellX = queryCellIndex(X);
    var cellZ = queryCellIndex(Z);
    var range = cellListRange(dataset, cellX, cellZ, KIND_CEIL);
    var surfaces = dataset.surfaces;
    var refs = dataset.refs;
    for (var i = range[0]; i < range[1]; i++) {
      var s = surfaces[refs[i]];
      var x1 = s.v1[0], z1 = s.v1[2];
      var x2 = s.v2[0], z2 = s.v2[2];
      if ((z1 - Z) * (x2 - x1) - (x1 - X) * (z2 - z1) > 0) continue;
      var x3 = s.v3[0], z3 = s.v3[2];
      if ((z2 - Z) * (x3 - x2) - (x2 - X) * (z3 - z2) > 0) continue;
      if ((z3 - Z) * (x1 - x3) - (x3 - X) * (z1 - z3) > 0) continue;
      if (s.type === SURFACE_CAMERA_BOUNDARY) continue;
      if (s.ny === 0) continue;
      var height = -(X * s.nx + Z * s.nz + s.oo) / s.ny;
      if (Y - (height - -FLOOR_HEIGHT_BUFFER) > 0) continue;
      return { surface: s, height: height };
    }
    return null;
  }

  function findCeil(dataset, xRaw, yRaw, zRaw) {
    if (!dataset) return missResult(CEIL_MISS_RAW);
    var X = s16(xRaw) * 2, Y = s16(yRaw) * 2, Z = s16(zRaw) * 2;
    if (X <= -LEVEL_BOUNDARY_MAX || X >= LEVEL_BOUNDARY_MAX) return missResult(CEIL_MISS_RAW);
    if (Z <= -LEVEL_BOUNDARY_MAX || Z >= LEVEL_BOUNDARY_MAX) return missResult(CEIL_MISS_RAW);
    var res = scanCeilList(dataset, X, Y, Z);
    if (!res) return missResult(CEIL_MISS_RAW);
    return hitResult(res.surface, res.height);
  }

  // find_wall_collisions_from_list() + f32_find_wall_collision().
  function findWall(dataset, xRaw, yRaw, zRaw, offsetYRaw, radiusRaw) {
    var inX = s16(xRaw), inY = s16(yRaw), inZ = s16(zRaw);
    var X = inX * 2, Z = inZ * 2, Y = inY * 2 + s16(offsetYRaw) * 2;
    var radius = s16(radiusRaw) * 2;
    if (radius > MAX_WALL_RADIUS) radius = MAX_WALL_RADIUS;
    if (radius < 0) radius = 0;
    var outX = X, outZ = Z;
    var result = {
      xRaw: inX, zRaw: inZ,
      hitCount: 0, type: 0xff, flags: 0, typeFlags: NO_HIT_TYPE_FLAGS,
      nx: 0, nz: 0,
    };
    if (!dataset) return result;
    if (X <= -LEVEL_BOUNDARY_MAX || X >= LEVEL_BOUNDARY_MAX) return result;
    if (Z <= -LEVEL_BOUNDARY_MAX || Z >= LEVEL_BOUNDARY_MAX) return result;

    var cellX = queryCellIndex(X);
    var cellZ = queryCellIndex(Z);
    var range = cellListRange(dataset, cellX, cellZ, KIND_WALL);
    var surfaces = dataset.surfaces;
    var refs = dataset.refs;
    var px = X, pz = Z;
    var y = Y;
    var count = 0;
    var first = null;

    for (var i = range[0]; i < range[1]; i++) {
      var s = surfaces[refs[i]];
      if (y < s.lowerY || y > s.upperY) continue;
      var offset = s.nx * px + s.ny * y + s.nz * pz + s.oo;
      if (offset < -radius || offset > radius) continue;

      var w1, w2, w3, y1, y2, y3;
      if (s.xProjection) {
        w1 = -s.v1[2]; w2 = -s.v2[2]; w3 = -s.v3[2];
        y1 = s.v1[1]; y2 = s.v2[1]; y3 = s.v3[1];
        if (s.nx > 0) {
          if ((y1 - y) * (w2 - w1) - (w1 - -pz) * (y2 - y1) > 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - -pz) * (y3 - y2) > 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - -pz) * (y1 - y3) > 0) continue;
        } else {
          if ((y1 - y) * (w2 - w1) - (w1 - -pz) * (y2 - y1) < 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - -pz) * (y3 - y2) < 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - -pz) * (y1 - y3) < 0) continue;
        }
      } else {
        w1 = s.v1[0]; w2 = s.v2[0]; w3 = s.v3[0];
        y1 = s.v1[1]; y2 = s.v2[1]; y3 = s.v3[1];
        if (s.nz > 0) {
          if ((y1 - y) * (w2 - w1) - (w1 - px) * (y2 - y1) > 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - px) * (y3 - y2) > 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - px) * (y1 - y3) > 0) continue;
        } else {
          if ((y1 - y) * (w2 - w1) - (w1 - px) * (y2 - y1) < 0) continue;
          if ((y2 - y) * (w3 - w2) - (w2 - px) * (y3 - y2) < 0) continue;
          if ((y3 - y) * (w1 - w3) - (w3 - px) * (y1 - y3) < 0) continue;
        }
      }

      // Player (non-camera) wall collisions ignore camera boundary surfaces.
      if (s.type === SURFACE_CAMERA_BOUNDARY) continue;

      outX += s.nx * (radius - offset);
      outZ += s.nz * (radius - offset);
      if (!first) first = s;
      count++;
    }

    result.xRaw = Math.round(outX / 2) || 0;
    result.zRaw = Math.round(outZ / 2) || 0;
    result.hitCount = count;
    if (first) {
      result.type = first.type;
      result.flags = first.flags;
      result.typeFlags = (first.type & 0xff) | ((first.flags & 0xff) << 8);
      result.nx = first.nx;
      result.nz = first.nz;
    }
    return result;
  }

  function typeFlagsFor(type, flags) {
    return ((type & 0xff) | ((flags & 0xff) << 8)) & 0xffff;
  }

  return {
    // constants
    LEVEL_BOUNDARY_MAX: LEVEL_BOUNDARY_MAX,
    CELL_SIZE: CELL_SIZE,
    NUM_CELLS: NUM_CELLS,
    FLOOR_LOWER_LIMIT: FLOOR_LOWER_LIMIT,
    CELL_HEIGHT_LIMIT: CELL_HEIGHT_LIMIT,
    FLOOR_HEIGHT_BUFFER: FLOOR_HEIGHT_BUFFER,
    MAX_WALL_RADIUS: MAX_WALL_RADIUS,
    FLOOR_MISS_RAW: FLOOR_MISS_RAW,
    CEIL_MISS_RAW: CEIL_MISS_RAW,
    NO_HIT_TYPE_FLAGS: NO_HIT_TYPE_FLAGS,
    SURFACE_CAMERA_BOUNDARY: SURFACE_CAMERA_BOUNDARY,
    SURFACE_INTANGIBLE: SURFACE_INTANGIBLE,
    FLAG_SLIPPERY: FLAG_SLIPPERY,
    FLAG_VERY_SLIPPERY: FLAG_VERY_SLIPPERY,
    FLAG_NOT_SLIPPERY: FLAG_NOT_SLIPPERY,
    FLAG_HANGABLE: FLAG_HANGABLE,
    FLAG_NO_CAM_COLLISION: FLAG_NO_CAM_COLLISION,
    FLAG_BOSS_FIGHT_CAMERA: FLAG_BOSS_FIGHT_CAMERA,
    FLAG_CAMERA_ROTATE_LEFT: FLAG_CAMERA_ROTATE_LEFT,
    FLAG_CLOSE_CAMERA: FLAG_CLOSE_CAMERA,
    // functions
    gameplayFlagsForType: gameplayFlagsForType,
    typeFlagsFor: typeFlagsFor,
    buildDataset: buildDataset,
    findFloor: findFloor,
    findCeil: findCeil,
    findWall: findWall,
  };
});
