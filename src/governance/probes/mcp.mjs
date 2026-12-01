import fs from 'node:fs';
import path from 'node:path';
import { MCP_GATEWAY_CONFIG_REL, MCP_AUDIT_LOG_REL, queryMcpAudit } from '../../install/mcp-gateway.mjs';

export default {
  titleKey: 'gate.guardMcpTitle',
  defaultTitle: 'MCP Gateway & RBAC Audit Guard',
  diffTouches: (_target, changedFiles) => changedFiles.some(
    (f) => f.startsWith('.agents/mcp') || f.includes('mcp.json') || f.includes('mcp-gateway.json'),
  ),
  diffSkipReason: (count, t) => t('gate.diffMcpNoChanges', { count })
    || `0 MCP configurations modified in diff scope (${count} files changed)`,
  evaluate(target, { t }) {
    const configFile = path.join(target, MCP_GATEWAY_CONFIG_REL);
    if (fs.existsSync(configFile)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        if (!cfg || typeof cfg !== 'object') {
          const detail = t('doctor.mcpConfigInvalid', { path: MCP_GATEWAY_CONFIG_REL }) || 'Invalid mcp-gateway.json';
          return {
            status: 'failed',
            reason: detail,
            doctorChecks: [{ ok: false, name: 'mcp-gateway config', detail }],
          };
        }
      } catch {
        const detail = t('doctor.mcpConfigInvalid', { path: MCP_GATEWAY_CONFIG_REL }) || 'Invalid mcp-gateway.json';
        return {
          status: 'failed',
          reason: detail,
          doctorChecks: [{ ok: false, name: 'mcp-gateway config', detail }],
        };
      }
    }

    const auditFile = path.join(target, MCP_AUDIT_LOG_REL);
    if (!fs.existsSync(auditFile)) {
      if (!fs.existsSync(configFile)) {
        return {
          status: 'skipped',
          reason: t('gate.guardMcpPass') || 'No MCP gateway config defined (optional)',
          doctorChecks: [],
        };
      }
      return {
        status: 'passed',
        reason: t('gate.guardMcpPass') || '0 unauthorized or blocked privilege escalations',
        doctorChecks: [],
      };
    }

    const { summary } = queryMcpAudit(target, { days: 1 });
    if (summary.deniedCalls > 5) {
      const detail = t('doctor.mcpAuditAnomalies', { denied: summary.deniedCalls, total: summary.totalCalls });
      const fix = t('doctor.mcpAuditHint') || '';
      return {
        status: 'warned',
        reason: detail,
        hint: fix,
        details: { deniedCalls: summary.deniedCalls, totalCalls: summary.totalCalls },
        doctorChecks: [{ ok: false, warn: true, name: 'mcp-audit anomalies', detail, fix }],
      };
    }

    const detail = t('doctor.mcpAuditOk', { total: summary.totalCalls, denied: summary.deniedCalls });
    return {
      status: 'passed',
      reason: detail,
      details: { deniedCalls: summary.deniedCalls, totalCalls: summary.totalCalls },
      doctorChecks: [{ ok: true, name: 'mcp-audit', detail }],
    };
  },
};
