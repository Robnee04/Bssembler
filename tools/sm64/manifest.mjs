// Manifest, hashing, alignment, budget, camera and generic static render script helpers.

import fs from 'node:fs';
import path from 'node:path';
import { sha256, sha1, align2, align256, formatAddr, assetSourceHashes } from './util.mjs';
import { RAM_ROWS, RAM_BYTES, RUNTIME_RESERVE_BYTES, MAX_SLOTS, ROM_BANK_SIZE } from './constants.mjs';

export { sha256, sha1, align2, align256, formatAddr, assetSourceHashes };

export function cameraView(cam, options = {}) {
  const raw = [
    Math.round(cam.x * 256),
    Math.round(cam.y * 256),
    Math.round(cam.z * 256),
  ];
  const view = {
    name: cam.name,
    position: [cam.x, cam.y, cam.z],
    positionRawQ88: raw,
    yaw: cam.yaw,
    pitch: cam.pitch,
    fov: cam.fov,
  };
  if (options.note) view.note = options.note;
  return view;
}

export function buildStaticRenderScript(manifestDraft, payloadBase, camera, options = {}) {
  const lines = [];
  const cam = camera;
  const modelName = options.modelName || (manifestDraft.models[0] && manifestDraft.models[0].name);
  const regenerateCommand = options.regenerateCommand || 'node tools/generate-sm64-course.mjs';
  const viewNote = options.viewNote ?? (manifestDraft.fog ? 'flat sky + linear fog' : 'flat sky');
  lines.push('; ' + (options.title || 'SM64 static course render (generated; do not edit by hand)'));
  lines.push(`; View: ${cam.name}; ${viewNote}; regenerate with: ${regenerateCommand}`);
  lines.push(`; ROM bank 0: ${manifestDraft.bsrom.bank0Bytes} bytes of 8bpp texture blocks; bank 1: ${manifestDraft.payload.bytes} bytes of geometry`);
  lines.push('ramh16(' + RAM_ROWS + ')');
  lines.push('oclk(1)');
  lines.push('fps16(30)');
  lines.push('romb(1)');
  lines.push(`ipt16(0u16, ${formatAddr(payloadBase)}, ${formatAddr(manifestDraft.payload.bytes)})`);
  for (const slot of manifestDraft.slots) {
    const s = slot;
    if (s.textured) {
      lines.push(`texmeshdef(${s.slot}, ${formatAddr(payloadBase + s.addresses.vertexOffset)}, ${formatAddr(s.vertexCount)}, ${formatAddr(payloadBase + s.addresses.triangleOffset)}, ${formatAddr(s.triangleCount)}, ${formatAddr(payloadBase + s.addresses.uvOffset)}, ${s.texture.bank}, ${formatAddr(s.texture.offset)})`);
    } else {
      lines.push(`meshdef(${s.slot}, ${formatAddr(payloadBase + s.addresses.vertexOffset)}, ${formatAddr(s.vertexCount)}, ${formatAddr(payloadBase + s.addresses.triangleOffset)}, ${formatAddr(s.triangleCount)})`);
    }
  }
  lines.push('loc:frame');
  lines.push(`rgb(${manifestDraft.skyColor[0]}, ${manifestDraft.skyColor[1]}, ${manifestDraft.skyColor[2]})`);
  const raw = cam.positionRawQ88;
  lines.push(`scene(${raw[0] & 0xffff}, ${raw[1] & 0xffff}, ${raw[2] & 0xffff}, ${cam.yaw}, ${cam.pitch}, ${cam.fov})`);
  const fog = manifestDraft.fog;
  if (fog) {
    lines.push(`fog(${fog.color[0]}, ${fog.color[1]}, ${fog.color[2]}, ${fog.bssembler.startRawQ88}, ${fog.bssembler.endRawQ88})`);
  }
  const mapModel = manifestDraft.models.find((m) => m.name === modelName);
  if (!mapModel) throw new Error('Model not found for render script: ' + modelName);
  for (const slotId of mapModel.slots) {
    lines.push(`mesh(${slotId}, 0, 0, 0, 0, 0, 0, 256)`);
  }
  lines.push('mshow()');
  lines.push('syn()');
  lines.push('jmp(to:frame)');
  lines.push('ext()');
  return lines.join('\n') + '\n';
}

export function buildBudgetReport(options = {}) {
  const requiredBytes = options.requiredBytes ?? 0;
  const runtimeReserveBytes = options.runtimeReserveBytes ?? RUNTIME_RESERVE_BYTES;
  return {
    limitBytes: options.limitBytes ?? RAM_BYTES,
    runtimeReserveBytes,
    requiredBytes,
    headroomBytes: (options.limitBytes ?? RAM_BYTES) - requiredBytes,
    ok: requiredBytes <= (options.limitBytes ?? RAM_BYTES),
  };
}

export function buildLimitsReport(options = {}) {
  const slotCount = options.slotCount ?? 0;
  const textureBankBytes = options.textureBankBytes ?? 0;
  const payloadBankBytes = options.payloadBankBytes ?? 0;
  const maxSlots = options.maxSlots ?? MAX_SLOTS;
  const bankLimit = options.bankLimitBytes ?? ROM_BANK_SIZE;
  return {
    maxSlots,
    slotCount,
    slotHeadroom: maxSlots - slotCount,
    slotCountOk: slotCount <= maxSlots,
    textureBankLimitBytes: bankLimit,
    textureBankOk: textureBankBytes <= bankLimit,
    payloadBankLimitBytes: bankLimit,
    payloadBankOk: payloadBankBytes <= bankLimit,
  };
}

export function makeProgramRecord(options) {
  const scriptText = options.scriptText ?? '';
  const compiledBytes = options.compiledBytes ?? 0;
  const record = {
    file: options.file,
    ...(options.camera ? { camera: options.camera } : {}),
    ramRows: options.ramRows ?? RAM_ROWS,
    ramBytes: options.ramBytes ?? RAM_BYTES,
    ...(options.payloadBase != null ? { payloadBase: options.payloadBase } : {}),
    ...(options.compiledBytes != null ? { compiledBytes } : {}),
    scriptBytes: Buffer.byteLength(scriptText, 'utf8'),
    sha256: sha256(Buffer.from(scriptText, 'utf8')),
    ...(options.compiled ? { compiledSha256: sha256(Buffer.from(options.compiled)) } : {}),
  };
  return record;
}

export function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}
