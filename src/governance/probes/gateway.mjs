import fs from 'node:fs';
import path from 'node:path';
import { AGENT_CONTRACTS_REL, AGENT_AUDIT_LOG_REL, auditWorkspaceAgentGateway } from '../agent-gateway.mjs';
import { hasAiAssets, gatewayTouches } from './touches.mjs';

export default {
  titleKey: 'gate.guardGatewayTitle',
  defaultTitle: 'Multi-Agent Drift & Boundary Gateway Guard',
  diffTouches: (_target, changedFiles) => gatewayTouches(changedFiles),
  diffSkipReason: (count, t) => t('gate.diffGatewayNoChanges', { count })
    || `0 agent contract or gateway audit files modified in diff scope (${count} files changed)`,
  evaluate(target, { t }) {
    const hasContracts = fs.existsSync(path.join(target, AGENT_CONTRACTS_REL));
    const hasAudit = fs.existsSync(path.join(target, AGENT_AUDIT_LOG_REL));
    const hasPipelines = fs.existsSync(path.join(target, '.agents', 'pipelines'));
    if (!hasAiAssets(target) && !hasContracts && !hasAudit && !hasPipelines) {
      return {
        status: 'skipped',
        reason: t('gate.gatewayNoBaseline') || 'No AI artifacts or multi-agent topology found',
        doctorChecks: [],
      };
    }

    const audit = auditWorkspaceAgentGateway(target);
    if (!audit.configured) {
      const detail = t('gate.gatewayMissing') || 'Missing multi-agent boundary contracts (.agents/config/agent-contracts.json)';
      const hint = t('gate.gatewayMissingHint') || 'Run `flow-kit govern fix --gap gap-agent-contracts` or `flow-kit govern gateway init`';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { audit },
        doctorChecks: [{ ok: false, name: 'agent-gateway', detail, fix: hint, warn: false }],
      };
    }

    if (!audit.valid) {
      const detail = t('gate.gatewayInvalid', { issues: audit.issues.join('; ') })
        || `Invalid agent contracts config: ${audit.issues.join('; ')}`;
      const hint = t('gate.gatewayInvalidHint') || 'Repair .agents/config/agent-contracts.json or run `flow-kit govern gateway init --force`';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { audit },
        doctorChecks: [{ ok: false, name: 'agent-gateway', detail, fix: hint, warn: false }],
      };
    }

    if (audit.violations && audit.violations.length > 0) {
      const latest = audit.violations[0];
      const detail = t('gate.gatewayBreachDetected', { role: latest.role, path: latest.filePath })
        || `Agent role overreach breach detected: role [${latest.role}] attempted to write [${latest.filePath}]`;
      const hint = t('gate.gatewayBreachHint') || 'Audit violations via `flow-kit govern gateway audit` and adjust boundary permissions';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { audit },
        doctorChecks: [{ ok: false, name: 'agent-gateway', detail, fix: hint, warn: false }],
      };
    }

    const roleCount = Object.keys(audit.contracts?.roles || {}).length;
    const detail = t('gate.gatewayVerified', { count: roleCount })
      || `Multi-agent gateway active: ${roleCount} role contract(s) enforced`;
    return {
      status: 'passed',
      reason: detail,
      details: { audit, roleCount },
      doctorChecks: [{ ok: true, name: 'agent-gateway', detail }],
    };
  },
};
