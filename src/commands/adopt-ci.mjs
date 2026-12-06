import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { requireManifest, writeManifest } from '../install/manifest.mjs';
import { acquireInstallLock } from '../install/lock.mjs';
import { resolveTarget } from '../install/target.mjs';
import { readKitVersion } from '../install/version.mjs';
import { TEMPLATES } from '../install/plan.mjs';
import { mergeCiFile } from '../install/ci-adopt.mjs';
import { buildVars } from '../render/tokens.mjs';
import { render } from '../render/tokens.mjs';
import { varsInputsFromManifest } from './replay.mjs';
import { writeAtomicSync } from '../install/atomic.mjs';

const PLATFORM_FILES = {
  github: '.github/workflows/ci.yml',
  azure: 'azure-pipelines.yml',
  gitlab: '.gitlab-ci.yml',
};

function normalizePlatforms(value, t) {
  const raw = String(value || '').toLowerCase();
  if (raw === 'both') return ['github', 'azure'];
  const list = raw.split(',').map((item) => item.trim()).filter(Boolean);
  for (const platform of list) {
    if (!PLATFORM_FILES[platform]) {
      const err = new Error(t('error.badCi', { value: raw }));
      err.code = 'BAD_CI';
      throw err;
    }
  }
  return [...new Set(list)];
}

export function adoptCiCommand({ args, t }) {
  const target = resolveTarget(args);
  const release = acquireInstallLock(target, { label: 'adopt-ci', t });
  try {
    const manifest = requireManifest(target, t);
    const dryRun = flag(args, 'dry-run');
    const asJson = flag(args, 'json');
    const requested = args.ci ? normalizePlatforms(args.ci, t) : null;
    const platforms = requested || Object.keys(PLATFORM_FILES).filter((platform) => fs.existsSync(path.join(target, PLATFORM_FILES[platform])));
    if (!platforms.length) {
      const err = new Error(t('adoptCi.none'));
      err.code = 'CI_NOT_FOUND';
      throw err;
    }
    const vars = buildVars(varsInputsFromManifest({
      target,
      manifest,
      hosts: manifest.hosts || [],
      lang: manifest.language || 'zh-CN',
      kitVersion: readKitVersion(),
    }));
    const next = {
      ...manifest,
      files: { ...(manifest.files || {}) },
      mergeOrigins: { ...(manifest.mergeOrigins || {}) },
      ciAdopted: { ...(manifest.ciAdopted || {}) },
    };
    const items = [];
    const pendingWrites = [];
    for (const platform of platforms) {
      const rel = PLATFORM_FILES[platform];
      const abs = path.join(target, rel);
      if (!fs.existsSync(abs)) {
        items.push({ path: rel, platform, status: requested ? 'conflict' : 'missing', reason: requested ? 'file-missing' : undefined });
        continue;
      }
      const templatePath = path.join(TEMPLATES, 'git', rel);
      const templateText = render(fs.readFileSync(templatePath, 'utf8'), vars);
      const existing = fs.readFileSync(abs, 'utf8');
      const merged = mergeCiFile({ platform, existing, templateText });
      if (merged.status === 'conflict') {
        items.push({ path: rel, platform, status: 'conflict', reason: merged.reason });
        continue;
      }
      if (merged.status === 'merged') {
        pendingWrites.push({ abs, text: merged.text });
        next.ciAdopted[rel] = { platform, blockHash: merged.blockHash };
        delete next.files[rel];
        next.mergeOrigins[rel] = 'existing';
      }
      items.push({ path: rel, platform, status: merged.status });
    }
    const conflicts = items.filter((item) => item.status === 'conflict');
    if (!dryRun && !conflicts.length) {
      for (const write of pendingWrites) writeAtomicSync(write.abs, write.text);
      writeManifest(target, next);
    }
    const result = { command: 'adopt-ci', target, dryRun, items, conflicts: conflicts.length, manifest: !dryRun && !conflicts.length ? path.join(target, '.agents/install-manifest.json') : null };
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(t('adoptCi.title', { target }));
      for (const item of items) console.log(`- ${item.path}: ${item.status}${item.reason ? ` (${item.reason})` : ''}`);
      if (dryRun) console.log(t('adoptCi.dryRun'));
      if (result.manifest) console.log(t('adoptCi.manifest', { path: result.manifest }));
    }
    return conflicts.length ? 1 : 0;
  } finally {
    release();
  }
}
