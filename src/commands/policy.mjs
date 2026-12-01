import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSync } from '../install/atomic.mjs';
import { readManifest, writeManifest, sha256Text } from '../install/manifest.mjs';
import {
  readLocalPolicy,
  writeLocalPolicy,
  resolveRemotePolicy,
  checkPolicyDriftSync,
  renderPolicyDiff,
  POLICY_REL,
} from '../install/policy-diff.mjs';
import { resolveInside } from '../install/path-guard.mjs';
import { resolveTarget } from '../install/target.mjs';

export { readLocalPolicy, writeLocalPolicy, resolveRemotePolicy, checkPolicyDriftSync };

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function linkCommand({ args, t, target, asJson }) {
  const url = args._[2] || args.remote;
  if (!url) fail('MISSING_ARG', t('error.policyUsage'));

  let policy = readLocalPolicy(target);
  if (!policy) {
    policy = {
      $schema: 'policy/config@1',
      version: 1,
      surfaces: {
        gates: '.agents/hooks/gates.json',
        gateBudgets: '.agents/config/gate-budgets.json',
        ruleBudgets: '.agents/config/rule-budgets.txt',
        workflowEnums: '.agents/config/workflow-enums.txt',
        pipeline: '.agents/config/pipeline.json',
      },
    };
  }

  const enforce = args.enforce
    ? String(args.enforce).split(',').map((s) => s.trim()).filter(Boolean)
    : policy.remote?.enforce || [];

  policy.remote = {
    url,
    ref: args.ref || policy.remote?.ref || 'main',
    enforce,
  };

  writeLocalPolicy(target, policy);

  const manifest = readManifest(target);
  if (manifest?.files && POLICY_REL in manifest.files) {
    // 与 manifest 其余条目同口径（文本哈希 CRLF→LF 归一，issue #87）：sha256File 原始字节会在 CRLF 检出下产生假阳性。
    manifest.files[POLICY_REL] = sha256Text(fs.readFileSync(path.join(target, POLICY_REL), 'utf8'));
    writeManifest(target, manifest);
  }

  if (asJson) {
    console.log(JSON.stringify({ command: 'policy link', target, remote: policy.remote }, null, 2));
  } else {
    console.log(t('policy.linked', { url: policy.remote.url, ref: policy.remote.ref }));
  }
  return 0;
}

function checkCommand({ args, t, target, asJson }) {
  const policy = readLocalPolicy(target);
  const urlOverride = args._[2] || args.remote;
  const remoteOverride = urlOverride ? { url: urlOverride, ref: args.ref || 'main' } : null;

  if (!remoteOverride && !policy?.remote?.url) {
    fail('NO_REMOTE', t('error.policyNoRemote'));
  }

  const result = checkPolicyDriftSync(target, policy, remoteOverride, t);
  if (!result.ok) {
    if (result.code === 'BAD_ARGS' || result.code === 'BAD_POLICY') fail(result.code, result.error);
    fail('POLICY_FETCH_FAILED', t('error.policyRemoteFetch', { error: result.error }));
  }

  if (asJson) {
    console.log(JSON.stringify({
      command: 'policy check',
      target,
      ok: result.ok,
      synced: result.synced,
      url: result.url,
      ref: result.ref,
      driftCount: result.changes.length,
      changes: result.changes,
    }, null, 2));
  } else if (result.synced) {
    console.log(t('policy.synced', { url: result.url }));
  } else {
    console.log(t('policy.driftTitle', { count: result.changes.length }));
    const lines = renderPolicyDiff(result.changes, t);
    for (const line of lines.slice(1)) {
      console.log(line);
    }
  }

  if (args.flags.has('strict') && !result.synced) return 1;
  return 0;
}

function syncCommand({ args, t, target, asJson }) {
  let policy = readLocalPolicy(target);
  const urlOverride = args._[2] || args.remote;
  const remoteOverride = urlOverride ? { url: urlOverride, ref: args.ref || 'main' } : null;

  if (!remoteOverride && !policy?.remote?.url) {
    fail('NO_REMOTE', t('error.policyNoRemote'));
  }

  const url = remoteOverride?.url || policy?.remote?.url;
  const ref = remoteOverride?.ref || policy?.remote?.ref || 'main';

  const remoteHandle = resolveRemotePolicy({ url, ref, target, t });
  const updatedFiles = [];
  const conflicts = [];

  try {
    const remotePolicy = remoteHandle.policy;
    if (!policy) {
      policy = {
        $schema: 'policy/config@1',
        version: 1,
        surfaces: {},
        remote: { url, ref, enforce: [] },
      };
    }
    const surfaces = remotePolicy.surfaces || policy.surfaces || {};
    const enforce = policy.remote?.enforce;
    let keys = Object.keys(surfaces);
    if (Array.isArray(enforce) && enforce.length > 0) {
      keys = keys.filter((k) => enforce.includes(k));
    }

    const manifest = readManifest(target);

    for (const key of keys) {
      const rel = surfaces[key];
      if (!rel) continue;
      const localPath = resolveInside(target, rel);
      if (!localPath) fail('BAD_POLICY', t('error.policySurfaceOutside', { path: rel }));
      const remoteText = remoteHandle.readText(rel);
      if (typeof remoteText === 'string') {
        const normalized = remoteText.replace(/\r\n/g, '\n');
        const remoteHash = sha256Text(normalized);
        const managedHash = manifest?.files && rel in manifest.files ? manifest.files[rel] : null;

        // 用户改过的托管策略面不静默覆盖：与 manifest 对账后跳过，交由用户解决。
        if (managedHash && fs.existsSync(localPath)) {
          // 与 manifest 同口径（文本哈希 CRLF→LF 归一）：CRLF 检出不算用户修改（issue #87）。
          const localHash = sha256Text(fs.readFileSync(localPath, 'utf8'));
          if (localHash !== managedHash) {
            conflicts.push({
              surface: key,
              rel,
              local: localHash.slice(0, 12),
              remote: remoteHash.slice(0, 12),
            });
            continue;
          }
        }

        fs.mkdirSync(path.dirname(localPath), { recursive: true });
        writeAtomicSync(localPath, normalized);
        updatedFiles.push(rel);

        if (manifest?.files && rel in manifest.files) {
          manifest.files[rel] = remoteHash;
        }
      }
    }

    // 局部更新 local policy.json 核心规则段
    policy.version = remotePolicy.version ?? policy.version;
    policy.surfaces = { ...(policy.surfaces || {}), ...(remotePolicy.surfaces || {}) };
    if (remotePolicy.budgets) policy.budgets = remotePolicy.budgets;
    if (remotePolicy.enums) policy.enums = remotePolicy.enums;
    if (remotePolicy.mechanisms) policy.mechanisms = remotePolicy.mechanisms;
    writeLocalPolicy(target, policy);

    if (manifest?.files) {
      // 与 manifest 其余条目同口径（文本哈希 CRLF→LF 归一，issue #87）：sha256File 原始字节会在 CRLF 检出下产生假阳性。
      manifest.files[POLICY_REL] = sha256Text(fs.readFileSync(path.join(target, POLICY_REL), 'utf8'));
      writeManifest(target, manifest);
    }

    if (asJson) {
      console.log(JSON.stringify({
        command: 'policy sync',
        target,
        url,
        ref,
        updatedCount: updatedFiles.length,
        updatedFiles,
        conflicts,
      }, null, 2));
    } else {
      console.log(t('policy.syncComplete', { count: updatedFiles.length }));
      for (const rel of updatedFiles) {
        console.log(`  ✓ ${rel}`);
      }
      if (conflicts.length > 0) {
        console.log(t('policy.syncConflictTitle', { count: conflicts.length }));
        for (const conflict of conflicts) {
          console.log(t('policy.syncConflictLine', { surface: conflict.surface, rel: conflict.rel }));
        }
        console.log(t('policy.syncConflictHint'));
      }
    }
    if (args.flags.has('strict') && conflicts.length > 0) return 1;
    return 0;
  } finally {
    remoteHandle.cleanup();
  }
}

export function policyCommand({ args, t }) {
  const target = resolveTarget(args);
  const asJson = args.flags.has('json');
  const sub = args._[1] || 'check';

  if (sub === 'link') return linkCommand({ args, t, target, asJson });
  if (sub === 'check') return checkCommand({ args, t, target, asJson });
  if (sub === 'sync') return syncCommand({ args, t, target, asJson });

  fail('BAD_COMMAND', t('error.policyUsage'));
  return 2;
}
