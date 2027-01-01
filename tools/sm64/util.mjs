// Shared low-level helpers for the SM64 course toolkit.

import fs from 'node:fs';
import crypto from 'node:crypto';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}
function u16le(n) {
  return [n & 255, (n >> 8) & 255];
}
function align2(n) {
  return (n + 1) & ~1;
}
function align256(n) {
  return Math.ceil(n / 256) * 256;
}
function readU32BE(buf, off) {
  return buf.readUInt32BE(off);
}

export function formatAddr(n) {
  return `${n & 0xffff}u16`;
}

export function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8');
}

export function countSourceMatches(source, regex) {
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
  let count = 0, m;
  while ((m = re.exec(source))) count++;
  return count;
}

export function assetSourceHashes(decompDir, relativePaths) {
  const out = {};
  for (const rel of relativePaths) {
    const p = pathJoin(decompDir, rel);
    if (!fs.existsSync(p)) continue;
    out[rel] = sha256(fs.readFileSync(p));
  }
  return out;
}

function pathJoin(a, b) {
  return a.replace(/[\\/]+$/, '') + '/' + String(b).replace(/^[\\/]+/, '');
}

export { fs, sha256, sha1, u16le, align2, align256, readU32BE };
