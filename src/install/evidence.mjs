import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './notary.mjs';

export const EVIDENCE_VERSION = 'flow-kit-evidence/v1';

export function readEvidenceManifest(dir) {
  const file = path.join(path.resolve(dir), 'evidence.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    const err = new Error(`证据包清单不存在: ${file}`);
    err.code = 'EVIDENCE_MANIFEST_MISSING';
    throw err;
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    const err = new Error(`证据包清单不是有效 JSON: ${file}`);
    err.code = 'EVIDENCE_MANIFEST_INVALID';
    throw err;
  }
  if (manifest?.version !== EVIDENCE_VERSION) {
    const err = new Error(`清单版本不受支持: ${JSON.stringify(manifest?.version ?? null)}（期望 ${EVIDENCE_VERSION}）`);
    err.code = 'EVIDENCE_VERSION_UNSUPPORTED';
    throw err;
  }
  if (!Array.isArray(manifest.artifacts)) {
    const err = new Error(`清单缺少 artifacts 数组: ${file}`);
    err.code = 'EVIDENCE_MANIFEST_INVALID';
    throw err;
  }
  return manifest;
}

export function verifyEvidenceBundle(dir) {
  const root = path.resolve(dir);
  const manifest = readEvidenceManifest(root);
  const failures = [];
  for (const artifact of manifest.artifacts) {
    const rel = typeof artifact?.path === 'string' ? artifact.path : '';
    const abs = path.resolve(root, rel);
    const fromDir = path.relative(root, abs);
    if (!rel || fromDir.startsWith('..') || path.isAbsolute(fromDir)) {
      failures.push(rel || '(缺少 path)');
      continue;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      failures.push(rel);
      continue;
    }
    if (sha256(buffer) !== artifact.sha256 || buffer.length !== artifact.bytes) failures.push(rel);
  }
  return { ok: failures.length === 0, checked: manifest.artifacts.length, failures, manifest };
}
