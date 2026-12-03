import fs from 'node:fs';
import path from 'node:path';
import { ARCH_CONFIG_REL } from '../install/arch-guard.mjs';
import { MCP_GATEWAY_CONFIG_REL, MCP_AUDIT_LOG_REL } from '../install/mcp-gateway.mjs';
import { SANDBOX_CONFIG_REL } from '../install/sandbox.mjs';
import archProbe from './probes/arch.mjs';
import skillsProbe from './probes/skills.mjs';
import mcpProbe from './probes/mcp.mjs';
import sandboxProbe from './probes/sandbox.mjs';
import notaryProbe from './probes/notary.mjs';
import policyProbe from './probes/policy.mjs';
import metricsProbe from './probes/metrics.mjs';
import secretsProbe from './probes/secrets.mjs';
import runtimeProbe from './probes/runtime.mjs';
import sbomProbe from './probes/sbom.mjs';
import gatewayProbe from './probes/gateway.mjs';

// 资产触碰判定单源在 probes/touches.mjs；此处 re-export 保持既有对外导出面（src/ci/gate.mjs 等消费者）。
export { hasAiAssets, sbomTouches, gatewayTouches, notaryTouches } from './probes/touches.mjs';

const PROBE_ORDER = ['arch', 'skills', 'mcp', 'sandbox', 'notary', 'policy', 'metrics', 'secrets', 'runtime', 'sbom', 'gateway'];

/**
 * 内部探针描述符表 (Declarative Descriptors)
 */
const PROBE_DEFS = {
  arch: archProbe,
  skills: skillsProbe,
  mcp: mcpProbe,
  sandbox: sandboxProbe,
  notary: notaryProbe,
  policy: policyProbe,
  metrics: metricsProbe,
  secrets: secretsProbe,
  runtime: runtimeProbe,
  sbom: sbomProbe,
  gateway: gatewayProbe,
};

/**
 * 运行治理探针深模块 (Governance Probe Core Runner)
 */
export function runGovernanceProbes({
  target = process.cwd(),
  runtimeRoot = null,
  probes = null,
  rules = null,
  diffScoping = null,
  changedFiles = null,
  thresholds = {},
  notary = {},
  policy = {},
  secrets,
  t = (k) => k,
} = {}) {
  const absTarget = path.resolve(target);

  // 严格校验数值型阈值
  for (const [key, val] of Object.entries(thresholds || {})) {
    if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
      const err = new Error(`Invalid numeric threshold for ${key}: ${val}`);
      err.code = 'BAD_GATE_USAGE';
      throw err;
    }
  }

  const rawProbes = probes ?? rules;
  let selectedSet = null;
  if (rawProbes != null) {
    const normalized = (Array.isArray(rawProbes) ? rawProbes : [rawProbes])
      .map((r) => String(r).trim().toLowerCase())
      .filter(Boolean);
    if (!normalized.length) {
      const err = new Error('`probes` or `rules` must contain at least one non-empty probe name');
      err.code = 'BAD_GATE_USAGE';
      throw err;
    }
    const unknown = normalized.filter((id) => !PROBE_DEFS[id]);
    if (unknown.length) {
      const err = new Error(
        `Unknown governance probe(s): ${unknown.join(', ')} (available: ${PROBE_ORDER.join(', ')})`,
      );
      err.code = 'BAD_GATE_USAGE';
      throw err;
    }
    selectedSet = new Set(normalized);
  }
  const activeProbeIds = PROBE_ORDER.filter((id) => !selectedSet || selectedSet.has(id));

  const startMs = Date.now();
  const results = [];
  const byId = {};
  let collectedHandoffs = null;

  for (const id of activeProbeIds) {
    const def = PROBE_DEFS[id];
    if (!def) continue;

    const probeStart = Date.now();
    let res;

    // 旧 runGateChecks 每个 guard 各自 try/catch：单探针内部 fs 异常只降级该守卫，不击穿调用方。
    try {
      const touches = !changedFiles || def.diffTouches(absTarget, changedFiles);
      if (changedFiles && !touches) {
        res = {
          status: 'passed',
          reason: def.diffSkipReason(changedFiles.length, t),
          doctorChecks: [],
        };
      } else {
        res = def.evaluate(absTarget, {
          thresholds,
          notary,
          policy,
          secrets,
          changedFiles,
          diffScoping,
          t,
          // git worktree 中的门禁读取主工作区的运行时状态（.agents/runtime/）
          runtimeRoot: runtimeRoot ? path.resolve(runtimeRoot) : absTarget,
        });
      }
    } catch (err) {
      res = {
        status: 'failed',
        reason: err.message,
        doctorChecks: [{ ok: false, name: id, detail: err.message, warn: false }],
      };
    }

    if (res.handoffStats) {
      collectedHandoffs = res.handoffStats;
    }

    const durationMs = Date.now() - probeStart;
    const probeResult = {
      id,
      name: id,
      title: t(def.titleKey) || def.defaultTitle,
      status: res.status,
      advisory: Boolean(res.advisory),
      reason: res.reason,
      hint: res.hint,
      details: res.details,
      durationMs,
      doctorChecks: res.doctorChecks || [],
    };

    results.push(probeResult);
    byId[id] = probeResult;
  }

  const passedCount = results.filter((p) => p.status === 'passed').length;
  const failedCount = results.filter((p) => p.status === 'failed').length;
  const warnedCount = results.filter((p) => p.status === 'warned').length;
  const skippedCount = results.filter((p) => p.status === 'skipped').length;

  return {
    target: absTarget,
    durationMs: Date.now() - startMs,
    summary: {
      total: results.length,
      passed: passedCount,
      failed: failedCount,
      warned: warnedCount,
      skipped: skippedCount,
    },
    byId,
    probes: results,
    checks: results.flatMap((p) => p.doctorChecks),
    handoffs: collectedHandoffs || {
      total: 0,
      pending: 0,
      accepted: 0,
      completed: 0,
      rejected: 0,
      tampered: 0,
      warned: 0,
      warnings: [],
      clean: true,
      files: [],
    },
  };
}

/**
 * 解析门禁守卫差距与自愈指引 (Guard-to-Gap Remediation Resolver)
 */
export function resolveGuardRemediation(guard, { t = (k) => k } = {}) {
  const name = guard.name || guard.id;
  const reason = String(guard.reason || '');

  switch (name) {
    case 'arch': {
      if (/violation|违规|循环/.test(reason)) {
        return {
          gapId: 'gap-arch-violation',
          fixable: false,
          command: null,
          instruction: t('gate.remedyArchViolation') || 'Resolve cross-boundary layer violations and circular imports in source code',
        };
      }
      if (/no\s+config|missing.*config|未声明.*配置/i.test(reason)) {
        return {
          gapId: 'gap-arch-config',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-arch-config',
          instruction: t('gate.remedyArchConfig') || 'Initialize layered architecture configuration (.agents/config/architecture.json)',
        };
      }
      // 既有配置损坏/解析失败/内部错误：fixer 对已存在文件只会 skip exists，如实标为人工修复
      return {
        gapId: 'gap-arch-config',
        fixable: false,
        command: null,
        instruction: t('gate.remedyArchConfigInvalid') || `The existing architecture config failed to parse; repair or delete ${ARCH_CONFIG_REL} manually and rerun (or overwrite with --force)`,
      };
    }
    case 'secrets': {
      return {
        gapId: 'gap-secrets-leak',
        fixable: false,
        command: null,
        instruction: t('gate.remedySecretsLeak') || 'Remove hardcoded credentials from source code or append // secrets-lite:allow inline comment',
      };
    }
    case 'notary': {
      if (
        /missing.*key|未配置.*公钥|缺少.*公钥|notaryMissingKey/i.test(reason)
        || (!/tampered|drift|篡改|损坏/i.test(reason) && /missing|缺失|缺少/i.test(reason))
      ) {
        return {
          gapId: 'gap-notary-sign',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-notary-sign',
          instruction: t('gate.remedyNotaryKey') || 'Generate Ed25519 notary keypair (.agents/notary/)',
        };
      }
      return {
        gapId: 'gap-notary-tampered',
        fixable: false,
        command: null,
        instruction: t('gate.remedyNotaryTampered') || 'Verify payload integrity and re-sign artifacts with a valid notary key',
      };
    }
    case 'mcp': {
      if (/invalid|syntax error|parse|语法错误|非法|解析失败|损坏/i.test(reason)) {
        // 既有配置损坏：自动“创建”只会被 fixer 以 exists 跳过，如实标为人工修复（--force 覆盖仍可用）
        return {
          gapId: 'gap-mcp-config',
          fixable: false,
          command: null,
          instruction: t('gate.remedyMcpConfigInvalid') || `The existing MCP gateway config failed to parse; repair or delete ${MCP_GATEWAY_CONFIG_REL} manually and rerun (or overwrite with --force)`,
        };
      }
      if (/no\s+config|missing|未配置/i.test(reason) || (!/denied|anomal|越权/i.test(reason) && /config/i.test(reason))) {
        return {
          gapId: 'gap-mcp-config',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-mcp-config',
          instruction: t('gate.remedyMcpConfig') || `Create MCP tool gateway policy configuration (${MCP_GATEWAY_CONFIG_REL})`,
        };
      }
      return {
        gapId: 'gap-mcp-audit',
        fixable: false,
        command: null,
        instruction: t('gate.remedyMcpAudit') || `Audit MCP gateway audit log (${MCP_AUDIT_LOG_REL}) for unauthorized privilege escalation`,
      };
    }
    case 'sandbox': {
      if (/invalid|parse|解析失败|语法错误|损坏|integrity|完整性/i.test(reason)) {
        // 既有配置损坏或完整性漂移：fixer 不会覆盖已存在文件，如实标为人工修复（--force 覆盖仍可用）
        return {
          gapId: 'gap-sandbox-config',
          fixable: false,
          command: null,
          instruction: t('gate.remedySandboxConfigInvalid') || `The existing sandbox config is invalid or drifted; restore ${SANDBOX_CONFIG_REL} manually and rerun (or overwrite with --force)`,
        };
      }
      if (/no\s+sandbox|missing|未配置/i.test(reason) || (!/runtime|crash|fail/i.test(reason) && /config/i.test(reason))) {
        return {
          gapId: 'gap-sandbox-config',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-sandbox-config',
          instruction: t('gate.remedySandboxConfig') || `Initialize container sandbox configuration (${SANDBOX_CONFIG_REL})`,
        };
      }
      return {
        gapId: 'gap-sandbox-error',
        fixable: false,
        command: null,
        instruction: t('gate.remedySandboxError') || 'Verify local container runtime or configure sandbox fallback',
      };
    }
    case 'skills': {
      if (/no\s+dataset|missing.*dataset|未发现.*数据集/i.test(reason) || (!/fail|stale|未达标/i.test(reason) && /dataset/i.test(reason))) {
        return {
          gapId: 'gap-skills-eval',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-skills-eval',
          instruction: t('gate.remedySkillsDataset') || 'Initialize skills evaluation baseline datasets (.agents/evals/skills/)',
        };
      }
      return {
        gapId: 'gap-skills-regression',
        fixable: false,
        command: null,
        instruction: t('gate.remedySkillsRegression') || 'Fix failing skill test cases or re-evaluate skill datasets',
      };
    }
    case 'policy': {
      if (/invalid|格式错误|解析失败|损坏/i.test(reason)) {
        // 既有策略文件损坏：自动“初始化基线”只会被 fixer 以 exists 跳过，如实标为人工修复
        return {
          gapId: 'gap-policy-config',
          fixable: false,
          command: null,
          instruction: t('gate.remedyPolicyConfigInvalid') || 'The existing policy config is invalid; repair or delete .agents/config/policy.json manually and rerun (or overwrite with --force)',
        };
      }
      // 漂移 / 未同步：策略文件已存在，初始化基线不是有效自愈动作
      return {
        gapId: 'gap-policy-config',
        fixable: false,
        command: null,
        instruction: t('gate.policySyncHint') || 'Run flow-kit policy pull to synchronize with central baseline',
      };
    }
    case 'metrics': {
      return {
        gapId: 'gap-metrics-data',
        fixable: false,
        command: null,
        instruction: t('gate.remedyMetricsData') || 'Record delivery events via workflow commands or adjust declared DORA thresholds',
      };
    }
    case 'runtime': {
      if (/circuit.*open|熔断/i.test(reason)) {
        return {
          gapId: 'gap-circuit-break',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-circuit-break',
          instruction: t('gate.remedyCircuitReset') || 'Inspect recent security events and reset the circuit breaker (flow-kit govern circuit reset)',
        };
      }
      if (/taint|critical|污染/i.test(reason)) {
        return {
          gapId: 'gap-taint-incident',
          fixable: false,
          command: null,
          instruction: t('gate.remedyTaintIncident') || 'Audit taint ledger (.agents/runtime/taint-ledger.json) and clear or resolve critical injection incidents',
        };
      }
      return {
        gapId: 'gap-runtime-config',
        fixable: true,
        command: 'npx agentic-flow-kit govern fix --gap gap-runtime-config',
        instruction: t('gate.remedyRuntimeConfig') || 'Initialize runtime defense and circuit breaker configuration (.agents/config/runtime-defense.json)',
      };
    }
    case 'sbom': {
      if (/poison|exfiltration|injection|投毒|违规|恶意/i.test(reason)) {
        return {
          gapId: 'gap-supply-chain-poison',
          fixable: false,
          command: null,
          instruction: t('gate.remedySupplyChainPoison') || 'Audit and remove untrusted or poisoned skills in .agents/skills/',
        };
      }
      if (/untrusted|signature|签名|未授权/i.test(reason)) {
        return {
          gapId: 'gap-untrusted-skill',
          fixable: false,
          command: null,
          instruction: t('gate.remedyUntrustedSkill') || 'Verify skill signatures or authorize signer public keys in .agents/config/trust-store.json',
        };
      }
      return {
        gapId: 'gap-sbom-drift',
        fixable: true,
        command: 'npx agentic-flow-kit govern fix --gap gap-sbom-drift',
        instruction: t('gate.remedySbomDrift') || 'Synchronize workspace A-SBOM specification (flow-kit govern sbom generate)',
      };
    }
    case 'gateway': {
      if (/breach|violation|越权|边界/i.test(reason)) {
        return {
          gapId: 'gap-agent-boundary-breach',
          fixable: false,
          command: null,
          instruction: t('gate.remedyGatewayBreach') || 'Audit agent boundary breach incidents in agent-gateway-audit.jsonl and adjust role permissions',
        };
      }
      if (/deadlock|oscillation|死锁|振荡/i.test(reason)) {
        return {
          gapId: 'gap-agent-oscillation',
          fixable: false,
          command: null,
          instruction: t('gate.remedyGatewayOscillation') || 'Intervene in agent ping-pong oscillation and escalate for manual arbitration',
        };
      }
      return {
        gapId: 'gap-agent-contracts',
        fixable: true,
        command: 'npx agentic-flow-kit govern fix --gap gap-agent-contracts',
        instruction: t('gate.remedyGatewayContracts') || 'Initialize multi-agent contract and boundary sandbox configuration (.agents/config/agent-contracts.json)',
      };
    }
    case 'dag-pipeline': {
      if (/conflict|冲突|WORKTREE_MERGE_CONFLICT/i.test(reason)) {
        return {
          gapId: 'gap-dag-conflict',
          fixable: false,
          command: 'npx agentic-flow-kit workflow worktree list',
          instruction: t('gate.remedyDagConflict') || 'Inspect and resolve conflicted worktree merges via flow-kit workflow worktree list',
        };
      }
      if (/no\s+dag\s+pipeline\s+runs|DAG_NO_RUNS/i.test(reason)) {
        return {
          gapId: 'gap-dag-no-runs',
          fixable: false,
          command: 'npx agentic-flow-kit workflow dag run <pipeline.json>',
          instruction: t('gate.remedyDagNoRuns') || 'Run a DAG pipeline before strict CI gate verification',
        };
      }
      if (/truncated|token\s+budget|TICKET_CONTEXT_TRUNCATED/i.test(reason)) {
        return {
          gapId: 'gap-dag-ticket-budget',
          fixable: false,
          command: null,
          instruction: t('gate.remedyDagTicketBudget') || 'Reduce ticket payload size or increase --token-budget to avoid truncated handoffs',
        };
      }
      const cmdHint = typeof guard.hint === 'string' && guard.hint.startsWith('flow-kit ')
        ? `npx agentic-flow-kit ${guard.hint.slice('flow-kit '.length)}`
        : null;
      return {
        gapId: 'gap-dag-failed',
        fixable: false,
        command: cmdHint,
        instruction: t('gate.remedyDagFailed') || 'Inspect failed or blocked DAG nodes and resolve before merge',
      };
    }
    default:
      return {
        gapId: null,
        fixable: false,
        command: null,
        instruction: guard.hint || guard.reason || '',
      };
  }
}

/**
 * 将探针批次映射为门禁裁决结构 (Gate Verdict Projection)
 */
export function toGateVerdict(probeBatch, { strict = false, diffScoping = null, durationMs, t = (k) => k } = {}) {
  const guards = (probeBatch.probes || []).map((p) => {
    let status = p.status;
    // advisory 告警（旧 gate 的 ok:true + warn:true）strict 下不升级为失败。
    if (strict && status === 'warned' && !p.advisory) {
      status = 'failed';
    }
    const guardObj = {
      name: p.name || p.id,
      title: p.title,
      status,
      advisory: Boolean(p.advisory),
      reason: p.reason,
      hint: p.hint,
      details: p.details,
      durationMs: p.durationMs,
    };

    if (status === 'failed' || status === 'warned') {
      const rem = resolveGuardRemediation(guardObj, { t });
      guardObj.gapId = rem.gapId;
      guardObj.fixable = rem.fixable;
      guardObj.remedyCommand = rem.command;
      guardObj.remedyInstruction = rem.instruction;
    } else {
      guardObj.gapId = null;
      guardObj.fixable = false;
      guardObj.remedyCommand = null;
      guardObj.remedyInstruction = null;
    }

    return guardObj;
  });

  const passedCount = guards.filter((g) => g.status === 'passed').length;
  const failedCount = guards.filter((g) => g.status === 'failed').length;
  const warnedCount = guards.filter((g) => g.status === 'warned').length;
  const skippedCount = guards.filter((g) => g.status === 'skipped').length;

  const blockingWarned = guards.filter((g) => g.status === 'warned' && !g.advisory).length;
  const passed = failedCount === 0 && (!strict || blockingWarned === 0);
  const verdict = passed ? 'APPROVED' : 'REJECTED';

  // 聚合自愈指引
  const problemGuards = guards.filter((g) => g.status === 'failed' || (strict && g.status === 'warned' && !g.advisory));
  const fixableCount = problemGuards.filter((g) => g.fixable).length;
  const manualCount = problemGuards.filter((g) => !g.fixable).length;
  const autoFixCommand = fixableCount > 0 ? 'npx agentic-flow-kit gate --fix' : null;

  const remediation = {
    fixableCount,
    manualCount,
    autoFixCommand,
    actions: problemGuards.map((g) => ({
      guard: g.name,
      title: g.title,
      status: g.status,
      gapId: g.gapId,
      fixable: Boolean(g.fixable),
      command: g.remedyCommand,
      instruction: g.remedyInstruction,
    })),
  };

  return {
    verdict,
    passed,
    strict: Boolean(strict),
    target: probeBatch.target,
    diffScoping,
    createdAt: new Date().toISOString(),
    durationMs: durationMs ?? probeBatch.durationMs,
    guards,
    summary: {
      total: guards.length,
      passed: passedCount,
      failed: failedCount,
      warned: warnedCount,
      skipped: skippedCount,
    },
    remediation,
  };
}
