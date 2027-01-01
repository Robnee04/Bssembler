// SM64 -> Bssembler coordinate/projection conversions.

export function cameraViewForProjection(camera) {
  return {
    positionRawQ88: [Math.round(camera.x * 256), Math.round(camera.y * 256), Math.round(camera.z * 256)],
    yaw: camera.yaw,
    pitch: camera.pitch,
    fov: camera.fov,
  };
}

// Camera coordinates are Bssembler world coordinates (already mirrored for
// SM64 imports); sm64Position is source SM64 right-handed world data and is
// mirrored on X here to match the imported geometry/collision.
export function projectSm64Point(camera, sm64Position, options = {}) {
  const mirrorX = options.mirrorX !== false;
  const raw = camera.positionRawQ88 || [
    Math.round(camera.position[0] * 256),
    Math.round(camera.position[1] * 256),
    Math.round(camera.position[2] * 256),
  ];
  const cx = raw[0] / 256, cy = raw[1] / 256, cz = raw[2] / 256;
  const yaw = (camera.yaw & 255) / 256 * Math.PI * 2;
  let pitchUnits = camera.pitch;
  if (pitchUnits >= 128) pitchUnits -= 256;
  const pitch = pitchUnits / 256 * Math.PI * 2;
  const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const v00 = cyaw, v01 = 0, v02 = -syaw;
  const v10 = -sp * syaw, v11 = cp, v12 = -sp * cyaw;
  const v20 = cp * syaw, v21 = sp, v22 = cp * cyaw;
  const focal = 128 / Math.tan((camera.fov * Math.PI / 180) / 2);
  const wx = (mirrorX ? -sm64Position[0] : sm64Position[0]) / 512;
  const wy = sm64Position[1] / 512, wz = sm64Position[2] / 512;
  const dx = wx - cx, dy = wy - cy, dz = wz - cz;
  const vx = v00 * dx + v01 * dy + v02 * dz;
  const vy = v10 * dx + v11 * dy + v12 * dz;
  const vz = v20 * dx + v21 * dy + v22 * dz;
  const floatingX = 128 + focal * vx / vz;
  const floatingY = 128 - focal * vy / vz;
  return {
    viewX: vx, viewY: vy, viewZ: vz,
    floatingX, floatingY,
    screenX: Math.round(floatingX),
    screenY: Math.round(floatingY),
    visible: vz >= 0.0625 && floatingX >= 1 && floatingX <= 254 && floatingY >= 1 && floatingY <= 254,
  };
}
