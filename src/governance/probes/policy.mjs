import fs from 'node:fs';
import path from 'node:path';
import { checkPolicyDriftSync } from '../../install/policy-diff.mjs';

export default {
  titleKey: 'gate.guardPolicyTitle',
  defaultTitle: 'Central Enterprise Policy Alignment',
  diffTouches: (_target, changedFiles) => changedFiles.some((f) => f.includes('policy.json')),
  diffSkipReason: (count, t) => t('gate.diffPolicyNoChanges', { count })
    || `0 policy definitions modified in diff scope (${count} files changed)`,
  evaluate(target, { policy: policyOpt = {}, t }) {
    const canonicalPolicy = path.join(target, '.agents', 'config', 'policy.json');
    const legacyPolicy = path.join(target, '.agents', 'policy.json');
    const policyFile = fs.existsSync(canonicalPolicy)
      ? canonicalPolicy
      : (fs.existsSync(legacyPolicy) ? legacyPolicy : null);

    if (!policyFile) {
      return {
        status: 'skipped',
        reason: t('gate.policyNoConfig') || 'No .agents/config/policy.json defined',
        doctorChecks: [],
      };
    }

    let policy;
    try {
      policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
      if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
        throw new Error('Invalid policy shape');
      }
    } catch {
      const detail = t('gate.policyInvalid') || 'Invalid policy.json format';
      return {
        status: 'failed',
        reason: detail,
        doctorChecks: [{ ok: false, name: 'policy', detail }],
      };
    }

    const doctorChecks = [];

    // 检查远程基线对账
    if (policy.remote?.url && (policyOpt.remote || policyOpt.sync !== false)) {
      const check = checkPolicyDriftSync(target, policy, null, t);
      if (!check.ok) {
        const detail = t('doctor.policyRemoteError', { error: check.error });
        doctorChecks.push({ ok: true, name: 'policy-remote unreachable', detail, warn: true });
        return { status: 'warned', reason: detail, doctorChecks };
      }
      if (!check.synced) {
        const detail = t('doctor.policyRemoteDrift', { count: check.changes.length, url: policy.remote.url });
        const hint = t('doctor.policyRemoteHint') || '';
        doctorChecks.push({ ok: true, name: 'policy-remote drift', detail, fix: hint, warn: true });
        return { status: 'warned', reason: detail, hint, doctorChecks };
      }
      const detail = t('doctor.policyRemoteOk', { url: policy.remote.url, ref: check.ref });
      doctorChecks.push({ ok: true, name: 'policy-remote', detail });
    }

    if (policy.remotePolicyServer && !policy.lastSyncedAt) {
      const detail = t('gate.policyUnsynced') || 'Central policy server configured but not synced yet';
      const hint = t('gate.policySyncHint') || 'Run flow-kit policy pull to synchronize with central baseline';
      return {
        status: 'warned',
        reason: detail,
        hint,
        doctorChecks,
      };
    }

    const version = String(policy.version ?? '1.0');
    return {
      status: 'passed',
      reason: t('gate.policyPass', { version }) || `Policy configuration valid (version: ${version})`,
      details: { version: policy.version },
      doctorChecks,
    };
  },
};
