import fs from 'node:fs';
import path from 'node:path';
import { readManifest } from '../install/manifest.mjs';
import { readKitVersion } from '../install/version.mjs';
import { runGovernanceProbes } from './probes.mjs';
import { resolvePublicKeyPath } from '../install/notary.mjs';
import { findSkillDatasets } from '../skills/eval-harness.mjs';
import { SANDBOX_CONFIG_REL } from '../install/sandbox.mjs';
import { RUNTIME_CONFIG_REL } from './runtime-defense.mjs';
import { ASBOM_REL } from './sbom.mjs';
import { AGENT_CONTRACTS_REL } from './agent-gateway.mjs';
import { readWorkflowFactsSnapshot } from './workflow-fact.mjs';

/**
 * 治理成熟度等级定义
 */
export const MATURITY_TIERS = {
  L1: {
    id: 'L1',
    nameKey: 'govern.tierL1Name',
    defaultName: 'Ad-Hoc',
    labelKey: 'govern.tierL1Label',
    defaultLabel: '初始探索级',
    minScore: 0,
  },
  L2: {
    id: 'L2',
    nameKey: 'govern.tierL2Name',
    defaultName: 'Standard',
    labelKey: 'govern.tierL2Label',
    defaultLabel: '规范门禁级',
    minScore: 60,
  },
  L3: {
    id: 'L3',
    nameKey: 'govern.tierL3Name',
    defaultName: 'Automated',
    labelKey: 'govern.tierL3Label',
    defaultLabel: '持续自动化级',
    minScore: 80,
  },
  L4: {
    id: 'L4',
    nameKey: 'govern.tierL4Name',
    defaultName: 'Zero-Trust Hardened',
    labelKey: 'govern.tierL4Label',
    defaultLabel: '零信任闭环级',
    minScore: 95,
  },
};

/**
 * 格式化百分比进度条（如 [██████████░░░░░░░░░░] 50%）
 */
export function formatProgressBar(score, width = 20) {
  const clamped = Math.max(0, Math.min(100, Math.round(score || 0)));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  return `[${'█'.repeat(filled)}${'░'.repeat(empty)}] ${String(clamped).padStart(3)}%`;
}

/**
 * 评估单探针得分与差距项 (0~100)
 */
function probeScoreAndGap(probe, { skippedBaseline = 70, missingConfigHint = '' } = {}) {
  if (!probe) {
    return {
      score: 50,
      gap: missingConfigHint || 'Probe definition missing or skipped',
    };
  }

  switch (probe.status) {
    case 'passed':
      return { score: 100, gap: null };
    case 'skipped':
      return {
        score: skippedBaseline,
        gap: probe.reason || missingConfigHint || null,
      };
    case 'warned':
      return {
        score: 50,
        gap: probe.reason || probe.hint || 'Probe reported warning status',
      };
    case 'failed':
      return {
        score: 0,
        gap: probe.reason || probe.hint || 'Probe evaluation failed',
      };
    default:
      return { score: 50, gap: probe.reason || null };
  }
}

const ASSURANCE_RULES = {
  arch: { config: ['.agents/config/architecture.json'], evidence: ['.agents/verifications.jsonl'], enforce: ['check-architecture'] },
  secrets: { config: ['.agents/config/secrets.json'], evidence: ['.agents/verifications.jsonl'], enforce: ['check-secrets', 'secrets-scan'] },
  notary: { config: ['.agents/keys/flow-kit-key.pub.pem', '.agents/notary/public.pem'], evidence: ['.agents/attestation.sig', '.agents/sbom.sig'], enforce: ['verify-sig', 'sbom verify'] },
  sbom: { config: ['.agents/sbom/a-sbom.json'], evidence: ['.agents/sbom.sig', '.agents/attestation.sig'], enforce: ['sbom-license', 'sbom verify'] },
  mcp: { config: ['.agents/config/mcp-gateway.json'], evidence: ['.agents/mcp-audit.jsonl'], enforce: ['mcp check-call', 'mcp audit'] },
  sandbox: { config: ['.agents/config/sandbox.json'], evidence: ['.agents/verifications.jsonl'], enforce: ['sandbox route', 'sandbox exec'] },
  runtime: { config: ['.agents/config/runtime-defense.json'], evidence: ['.agents/runtime/taint-ledger.json'], enforce: ['govern status', 'runtime-defense'] },
  gateway: { config: ['.agents/config/agent-contracts.json'], evidence: ['.agents/runtime/agent-gateway-audit.jsonl'], enforce: ['govern status', 'gateway validate'] },
  skills: { config: ['.agents/evals/skills/'], evidence: ['.agents/evals/eval-log.json', '.agents/evals/results.jsonl'], enforce: ['agent-eval', 'skills eval'] },
  policy: { config: ['.agents/config/policy.json'], evidence: ['.agents/verifications.jsonl'], enforce: ['policy check', 'policy review'] },
  metrics: { config: [], evidence: ['.agents/usage.jsonl', '.agents/verifications.jsonl'], enforce: ['metrics check', 'govern status'] },
};

const hasNonemptyFile = (root, rel) => {
  try {
    const file = path.join(root, rel);
    if (!fs.statSync(file).isFile()) return false;
    if (file.endsWith('.jsonl')) return fs.readFileSync(file, 'utf8').trim().length > 0;
    if (file.endsWith('.json')) {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(value)) return value.length > 0;
      if (Array.isArray(value?.entries)) return value.entries.length > 0;
      if (Array.isArray(value?.events)) return value.events.length > 0;
      return Boolean(value && Object.keys(value).length);
    }
    return fs.readFileSync(file, 'utf8').trim().length > 0;
  } catch {
    return false;
  }
};

const hasConfig = (root, rel) => {
  try {
    return rel.endsWith('/') ? fs.statSync(path.join(root, rel)).isDirectory() : fs.existsSync(path.join(root, rel));
  } catch {
    return false;
  }
};

function readEnforcementText(root) {
  const files = ['.githooks/pre-commit', '.githooks/pre-push', '.githooks/commit-msg', 'azure-pipelines.yml', '.gitlab-ci.yml'];
  try {
    const workflows = path.join(root, '.github', 'workflows');
    if (fs.existsSync(workflows)) {
      for (const entry of fs.readdirSync(workflows)) {
        if (entry.endsWith('.yml') || entry.endsWith('.yaml')) files.push(`.github/workflows/${entry}`);
      }
    }
  } catch {
    /* CI 文件枚举失败降级：posture 仍基于其余证据判定 */
  }
  return files.map((rel) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; }
  }).join('\n');
}

function assessProbeAssurance(root, probe, enforcementText) {
  const rule = ASSURANCE_RULES[probe.id] || { config: [], evidence: [], enforce: [] };
  const configured = rule.config.some((rel) => hasConfig(root, rel));
  const validated = probe.status === 'passed';
  const enforced = validated && rule.enforce.some((token) => enforcementText.includes(token));
  const evidenced = validated && rule.evidence.some((rel) => hasNonemptyFile(root, rel));
  const level = evidenced ? 'evidenced' : enforced ? 'enforced' : validated ? 'validated' : configured ? 'configured' : 'none';
  return { id: probe.id, status: probe.status, configured, validated, enforced, evidenced, level };
}

function assessOverallAssurance(root, probes) {
  const enforcementText = readEnforcementText(root);
  const rows = probes.map((probe) => assessProbeAssurance(root, probe, enforcementText));
  const applicable = rows.filter((row) => row.status !== 'skipped' || row.configured);
  const hasConfigured = applicable.some((row) => row.configured);
  const allValidated = applicable.length > 0 && applicable.every((row) => row.validated);
  const allEnforced = allValidated && applicable.every((row) => row.enforced);
  const allEvidenced = allEnforced && applicable.every((row) => row.evidenced);
  const level = allEvidenced ? 'evidenced' : allEnforced ? 'enforced' : allValidated && hasConfigured ? 'validated' : hasConfigured ? 'configured' : 'none';
  const count = (key) => rows.filter((row) => row[key]).length;
  return {
    level,
    summary: {
      total: rows.length,
      applicable: applicable.length,
      configured: count('configured'),
      validated: count('validated'),
      enforced: count('enforced'),
      evidenced: count('evidenced'),
    },
    probes: rows,
  };
}

/**
 * 评估治理成熟度态势（四维评分 + 等级定级 + 差距诊断）
 */
export function evaluateGovernancePosture(target, { probesResult = null, manifest = null, t = (k) => k } = {}) {
  const absTarget = path.resolve(target || process.cwd());
  const actualManifest = manifest || readManifest(absTarget) || {};
  let kitVersion = 'unknown';
  try {
    kitVersion = readKitVersion();
  } catch {
    /* 版本读取失败按 unknown，不伪造版本 */
  }

  // 1. 获取探针状态
  const probeBatch = probesResult || runGovernanceProbes({ target: absTarget, policy: { sync: false }, t });
  const byId = probeBatch.byId || {};
  const assurance = assessOverallAssurance(absTarget, probeBatch.probes || []);

  const gaps = [];

  // 工作流事实：最近一次 DAG 运行的失败/阻塞/合流冲突会作用于研发效能维度与等级封顶。
  // 快照缺失（未启用 DAG）时保持既有评分行为不变。
  const workflowSnapshot = readWorkflowFactsSnapshot(absTarget);
  const workflowImpaired = Boolean(workflowSnapshot) && (
    Number(workflowSnapshot.summary?.worktreeConflicts || 0) > 0
    || workflowSnapshot.status === 'FAILED'
    || workflowSnapshot.status === 'REJECTED'
    || workflowSnapshot.status === 'SUSPENDED'
    || Number(workflowSnapshot.summary?.failed || 0) > 0
    || Number(workflowSnapshot.summary?.rejected || 0) > 0
    || Number(workflowSnapshot.summary?.blocked || 0) > 0
  );

  // 维度 1: 架构与边界防线 (Architecture & Boundary Guard) - 25%
  // 关联探针: arch
  const archEval = probeScoreAndGap(byId.arch, {
    skippedBaseline: 70,
    missingConfigHint: t('govern.gapArchNoConfig') || '未声明系统分层架构配置（.agents/config/architecture.json），仅具备默认基线检查',
  });
  if (archEval.gap) {
    gaps.push({
      id: 'gap-arch-config',
      dimension: 'arch',
      probe: 'arch',
      severity: byId.arch?.status === 'failed' ? 'high' : 'medium',
      message: archEval.gap,
      fixable: byId.arch?.status !== 'failed',
    });
  }
  const dim1Score = archEval.score;

  // 维度 2: 凭据与溯源防线 (Secrets & Provenance Trust) - 25%
  // 关联探针: secrets (40%), notary (30%), sbom (30%)
  const secEval = probeScoreAndGap(byId.secrets, {
    skippedBaseline: 100,
    missingConfigHint: '',
  });
  if (secEval.gap) {
    gaps.push({
      id: 'gap-secrets-leak',
      dimension: 'trust',
      probe: 'secrets',
      // 管理员显式禁用的扫描（skipped）不是风险敞口：最多提示为 informational
      severity: byId.secrets?.status === 'skipped' ? 'informational' : 'critical',
      message: secEval.gap,
      fixable: false,
    });
  }

  const hasNotaryKey = fs.existsSync(resolvePublicKeyPath(absTarget)) || Boolean(byId.notary?.hasPublicKey);
  const notaryEval = probeScoreAndGap(byId.notary, {
    skippedBaseline: hasNotaryKey ? 90 : 60,
    missingConfigHint: hasNotaryKey ? '' : (t('govern.gapNotaryNoSign') || '未配置 Ed25519 签名公钥或公证账本，多智能体代码交接信封尚未建立防篡改链'),
  });
  if (notaryEval.gap && (!hasNotaryKey || byId.notary?.status === 'failed')) {
    gaps.push({
      id: 'gap-notary-sign',
      dimension: 'trust',
      probe: 'notary',
      severity: byId.notary?.status === 'failed' ? 'high' : 'low',
      message: notaryEval.gap,
      fixable: true,
    });
  }

  const hasAsbom = fs.existsSync(path.join(absTarget, ASBOM_REL));
  const sbomEval = probeScoreAndGap(byId.sbom, {
    skippedBaseline: hasAsbom ? 90 : 70,
    missingConfigHint: hasAsbom ? '' : (t('govern.gapSbomMissing') || '未生成 AI 软件物料清单（.agents/sbom/a-sbom.json），物料防篡改与供应链追溯未就绪'),
  });
  if (sbomEval.gap && (!hasAsbom || byId.sbom?.status === 'failed')) {
    gaps.push({
      id: 'gap-sbom-drift',
      dimension: 'trust',
      probe: 'sbom',
      severity: byId.sbom?.status === 'failed' ? 'high' : 'medium',
      message: sbomEval.gap,
      fixable: true,
    });
  }
  const dim2Score = Math.round(secEval.score * 0.4 + notaryEval.score * 0.3 + sbomEval.score * 0.3);

  // 维度 3: 网关与沙箱隔离 (Confinement & RBAC) - 25%
  // 关联探针: mcp (25%), sandbox (25%), runtime (25%), gateway (25%)
  const mcpEval = probeScoreAndGap(byId.mcp, {
    skippedBaseline: 80,
    missingConfigHint: t('govern.gapMcpNoConfig') || 'MCP 工具网关未配置自定义规则',
  });
  if (mcpEval.gap) {
    gaps.push({
      id: 'gap-mcp-config',
      dimension: 'confinement',
      probe: 'mcp',
      severity: byId.mcp?.status === 'failed' ? 'high' : 'medium',
      message: mcpEval.gap,
      fixable: true,
    });
  }

  const hasSandboxConfig = fs.existsSync(path.join(absTarget, SANDBOX_CONFIG_REL));
  const sandboxEval = probeScoreAndGap(byId.sandbox, {
    skippedBaseline: hasSandboxConfig ? 85 : 60,
    missingConfigHint: hasSandboxConfig ? '' : (t('govern.gapSandboxNoConfig') || '沙箱容器引擎未配置或降级为本地进程执行'),
  });
  if (sandboxEval.gap && (!hasSandboxConfig || byId.sandbox?.status === 'failed')) {
    gaps.push({
      id: 'gap-sandbox-config',
      dimension: 'confinement',
      probe: 'sandbox',
      severity: byId.sandbox?.status === 'failed' ? 'high' : 'medium',
      message: sandboxEval.gap,
      fixable: true,
    });
  }

  const hasRuntimeConfig = fs.existsSync(path.join(absTarget, RUNTIME_CONFIG_REL));
  const runtimeEval = probeScoreAndGap(byId.runtime, {
    skippedBaseline: hasRuntimeConfig ? 90 : 70,
    missingConfigHint: hasRuntimeConfig ? '' : (t('govern.gapRuntimeNoConfig') || '未声明运行时动态防御与熔断策略配置（.agents/config/runtime-defense.json）'),
  });
  if (runtimeEval.gap) {
    if (byId.runtime?.status === 'failed') {
      const isCircuit = /circuit|熔断/i.test(byId.runtime.reason || '');
      gaps.push({
        id: isCircuit ? 'gap-circuit-break' : 'gap-taint-incident',
        dimension: 'confinement',
        probe: 'runtime',
        severity: 'critical',
        message: runtimeEval.gap,
        fixable: isCircuit,
      });
    } else if (!hasRuntimeConfig) {
      gaps.push({
        id: 'gap-runtime-config',
        dimension: 'confinement',
        probe: 'runtime',
        severity: 'medium',
        message: runtimeEval.gap,
        fixable: true,
      });
    }
  }

  const hasGatewayConfig = fs.existsSync(path.join(absTarget, AGENT_CONTRACTS_REL));
  const gatewayEval = probeScoreAndGap(byId.gateway, {
    skippedBaseline: hasGatewayConfig ? 90 : 70,
    missingConfigHint: hasGatewayConfig ? '' : (t('govern.gapGatewayNoConfig') || '未声明多智能体防漂移契约与沙箱边界（.agents/config/agent-contracts.json）'),
  });
  if (gatewayEval.gap) {
    if (byId.gateway?.status === 'failed') {
      const isBreach = /breach|violation|越权|边界/i.test(byId.gateway.reason || '');
      gaps.push({
        id: isBreach ? 'gap-agent-boundary-breach' : 'gap-agent-contracts',
        dimension: 'confinement',
        probe: 'gateway',
        severity: isBreach ? 'critical' : 'high',
        message: gatewayEval.gap,
        fixable: !isBreach,
      });
    } else if (!hasGatewayConfig) {
      gaps.push({
        id: 'gap-agent-contracts',
        dimension: 'confinement',
        probe: 'gateway',
        severity: 'medium',
        message: gatewayEval.gap,
        fixable: true,
      });
    }
  }

  const dim3Score = Math.round(
    mcpEval.score * 0.25 +
    sandboxEval.score * 0.25 +
    runtimeEval.score * 0.25 +
    gatewayEval.score * 0.25
  );

  // 维度 4: 研发效能与策略基线 (Evolution & Compliance) - 25%
  // 关联探针: skills (35%), policy (35%), metrics (30%)
  const hasSkillDatasets = findSkillDatasets(absTarget).length > 0;
  const skillsEval = probeScoreAndGap(byId.skills, {
    skippedBaseline: hasSkillDatasets ? 90 : 60,
    missingConfigHint: hasSkillDatasets ? '' : (t('govern.gapSkillsNoDataset') || '未发现技能基线评测数据集（.agents/evals/skills/），缺少回归测试保障'),
  });
  if (skillsEval.gap && (!hasSkillDatasets || byId.skills?.status === 'failed')) {
    gaps.push({
      id: 'gap-skills-eval',
      dimension: 'evolution',
      probe: 'skills',
      severity: byId.skills?.status === 'failed' ? 'high' : 'low',
      message: skillsEval.gap,
      fixable: true,
    });
  }

  const policyEval = probeScoreAndGap(byId.policy, {
    skippedBaseline: 70,
    missingConfigHint: t('govern.gapPolicyNoSync') || '企业集中策略未开启或未执行远程同步对账',
  });
  if (policyEval.gap) {
    gaps.push({
      id: 'gap-policy-config',
      dimension: 'evolution',
      probe: 'policy',
      severity: byId.policy?.status === 'failed' ? 'high' : 'low',
      message: policyEval.gap,
      fixable: true,
    });
  }

  const metricsEval = probeScoreAndGap(byId.metrics, {
    skippedBaseline: 80,
    missingConfigHint: t('govern.gapMetricsNoLog') || 'AI DORA 效能指标数据稀疏或尚未产生足量交付样本',
  });
  if (metricsEval.gap) {
    gaps.push({
      id: 'gap-metrics-data',
      dimension: 'evolution',
      probe: 'metrics',
      severity: byId.metrics?.status === 'failed' ? 'high' : 'low',
      message: metricsEval.gap,
      fixable: false,
    });
  }
  const dim4BaseScore = Math.round(skillsEval.score * 0.35 + policyEval.score * 0.35 + metricsEval.score * 0.3);
  // 有界惩罚：最近一次 DAG 运行异常时，研发效能维度固定扣 8 分，不击穿其它维度。
  const dim4Score = Math.max(0, dim4BaseScore - (workflowImpaired ? 8 : 0));

  // 综合总分计算 (等权 25% * 4)
  const compositeScore = Math.round(dim1Score * 0.25 + dim2Score * 0.25 + dim3Score * 0.25 + dim4Score * 0.25);

  // 等级判定
  const hasFailedProbe = (probeBatch.summary?.failed || 0) > 0;
  let tierKey = 'L1';

  if (hasFailedProbe) {
    // 任何失败探针直接一票否决至 L1
    tierKey = 'L1';
  } else if (compositeScore >= MATURITY_TIERS.L4.minScore && (Boolean(actualManifest.hardened) || probeBatch.summary?.warned === 0)) {
    tierKey = 'L4';
  } else if (compositeScore >= MATURITY_TIERS.L3.minScore) {
    tierKey = 'L3';
  } else if (compositeScore >= MATURITY_TIERS.L2.minScore) {
    tierKey = 'L2';
  } else {
    tierKey = 'L1';
  }

  // 等级封顶：评分只描述当前检查结果，不能把「配置已创建」当成「规则已强制」。
  // L3 必须有 CI/钩子执法接线，L4 还必须有持续运行证据。
  if (tierKey === 'L4' && assurance.level !== 'evidenced') tierKey = 'L3';
  if (tierKey === 'L3' && assurance.level !== 'enforced' && assurance.level !== 'evidenced') tierKey = 'L2';

  // 等级封顶：最近一次 DAG 运行失败/阻塞/合流冲突时不得评为 L4，
  // 零信任闭环要求最近一次流水线运行无异常。
  if (workflowImpaired && tierKey === 'L4') {
    tierKey = 'L3';
  }

  const tierMeta = MATURITY_TIERS[tierKey];

  let workflow = null;
  if (workflowSnapshot) {
    workflow = {
      runId: workflowSnapshot.runId,
      pipeline: workflowSnapshot.pipeline,
      status: workflowSnapshot.status,
      updatedAt: workflowSnapshot.updatedAt,
      summary: workflowSnapshot.summary,
      factsCount: workflowSnapshot.facts.length,
    };
    if (workflowSnapshot.summary.worktreeConflicts > 0) {
      gaps.push({
        id: 'gap-dag-conflict',
        dimension: 'evolution',
        probe: 'dag-pipeline',
        severity: 'high',
        message: t('govern.gapDagConflict', {
          runId: workflowSnapshot.runId,
          count: workflowSnapshot.summary.worktreeConflicts,
        }),
        fixable: false,
      });
    } else if (
      workflowSnapshot.status === 'FAILED'
      || workflowSnapshot.status === 'REJECTED'
      || workflowSnapshot.status === 'SUSPENDED'
      || workflowSnapshot.summary.failed > 0
      || workflowSnapshot.summary.rejected > 0
      || workflowSnapshot.summary.blocked > 0
    ) {
      gaps.push({
        id: 'gap-dag-failed',
        dimension: 'evolution',
        probe: 'dag-pipeline',
        severity: 'high',
        message: t('govern.gapDagFailed', {
          runId: workflowSnapshot.runId,
          status: workflowSnapshot.status,
          failed: workflowSnapshot.summary.failed,
          blocked: workflowSnapshot.summary.blocked,
        }),
        fixable: false,
      });
    }
  }

  return {
    target: absTarget,
    projectName: actualManifest.projectName || path.basename(absTarget),
    kitVersion,
    tier: {
      id: tierMeta.id,
      name: t(tierMeta.nameKey) || tierMeta.defaultName,
      label: t(tierMeta.labelKey) || tierMeta.defaultLabel,
      hardened: Boolean(actualManifest.hardened),
    },
    compositeScore,
    assurance,
    dimensions: [
      {
        id: 'arch',
        title: t('govern.dimArchTitle') || '架构与边界防线 (Architecture & Boundary)',
        weight: 0.25,
        score: dim1Score,
        probes: ['arch'],
      },
      {
        id: 'trust',
        title: t('govern.dimTrustTitle') || '凭据与溯源防线 (Secrets & Provenance Trust)',
        weight: 0.25,
        score: dim2Score,
        probes: ['secrets', 'notary', 'sbom'],
      },
      {
        id: 'confinement',
        title: t('govern.dimConfinementTitle') || '网关与沙箱隔离 (Confinement & RBAC)',
        weight: 0.25,
        score: dim3Score,
        probes: ['mcp', 'sandbox', 'runtime', 'gateway'],
      },
      {
        id: 'evolution',
        title: t('govern.dimEvolutionTitle') || '研发效能与策略基线 (Evolution & Compliance)',
        weight: 0.25,
        score: dim4Score,
        probes: ['skills', 'policy', 'metrics'],
      },
    ],
    probesSummary: probeBatch.summary || {},
    gaps,
    workflow,
  };
}

/**
 * 渲染 Markdown 格式合规审计报告
 */
export function renderMarkdownReport({ posture, probeBatch, t = (k) => k, date = new Date() }) {
  const lines = [];
  lines.push(`# 治理合规态势与成熟度审计报告 (Governance Audit Report)`);
  lines.push(``);
  lines.push(`- **审计目标**: \`${posture.projectName}\` (\`${posture.target}\`)`);
  lines.push(`- **评估时间**: ${date.toISOString()}`);
  lines.push(`- **引擎版本**: agentic-flow-kit v${posture.kitVersion}`);
  lines.push(`- **成熟度等级**: **${posture.tier.id} - ${posture.tier.name} (${posture.tier.label})**`);
  lines.push(`- **综合治理得分**: **${posture.compositeScore} / 100**`);
  if (posture.assurance) {
    const s = posture.assurance.summary;
    lines.push(`- **治理保障级别**: **${posture.assurance.level}**（configured=${s.configured} / validated=${s.validated} / enforced=${s.enforced} / evidenced=${s.evidenced}）`);
  }
  lines.push(`- **合规声明**: 本报告只陈述当前探针与保障证据；配置存在不等于规则已强制，也不等于已持续合规。`);
  lines.push(``);

  lines.push(`---`);
  lines.push(``);
  lines.push(`## 一、 四维成熟度大盘 (Maturity Posture)`);
  lines.push(``);
  lines.push(`| 治理维度 | 权重 | 评估得分 | 状态条 | 关联探针 |`);
  lines.push(`| :--- | :---: | :---: | :--- | :--- |`);
  for (const d of posture.dimensions) {
    const bar = formatProgressBar(d.score, 15);
    lines.push(`| **${d.title}** | ${Math.round(d.weight * 100)}% | **${d.score}** | \`${bar}\` | \`${d.probes.join('`, `')}\` |`);
  }
  lines.push(``);

  lines.push(`---`);
  lines.push(``);
  lines.push(`## 二、 ${(probeBatch.probes || []).length} 核心治理探针状态清单 (Probes Matrix)`);
  lines.push(``);
  lines.push(`| # | 探针标识 | 探针名称 | 评估状态 | 耗时 | 说明与诊断 |`);
  lines.push(`| :-: | :--- | :--- | :-: | :-: | :--- |`);
  let idx = 1;
  for (const p of probeBatch.probes || []) {
    let icon = '⚪';
    if (p.status === 'passed') icon = '🟢 PASSED';
    else if (p.status === 'warned') icon = '🟡 WARNED';
    else if (p.status === 'failed') icon = '🔴 FAILED';
    else if (p.status === 'skipped') icon = '⚪ SKIPPED';

    const detail = (p.reason || p.hint || '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(`| ${idx++} | \`${p.id}\` | ${p.title} | ${icon} | ${p.durationMs}ms | ${detail} |`);
  }
  lines.push(``);

  lines.push(`---`);
  lines.push(``);
  lines.push(`## 三、 差距分析与改进指引 (Gap Analysis)`);
  lines.push(``);
  if (posture.gaps.length === 0) {
    lines.push(`> 当前未发现明显治理差距；合规等级仍受治理保障级别约束，配置存在不等于规则已强制。`);
  } else {
    lines.push(`发现 **${posture.gaps.length}** 项可改进差距：`);
    lines.push(``);
    for (const g of posture.gaps) {
      const badge = g.severity === 'critical' ? '🚨 [严重]' : g.severity === 'high' ? '⚠️ [重要]' : 'ℹ️ [建议]';
      lines.push(`- ${badge} **[${g.probe}]**: ${g.message}`);
    }
  }
  lines.push(``);

  if (posture.workflow) {
    const wf = posture.workflow;
    const s = wf.summary || {};
    lines.push(`---`);
    lines.push(``);
    lines.push(`## 四、 工作流运行事实摘要 (Workflow Facts)`);
    lines.push(``);
    lines.push(`- **最近运行**: \`${wf.runId}\` (\`${wf.pipeline}\`) — 状态 **${wf.status}**`);
    lines.push(`- **节点统计**: 完成 ${s.completed || 0}/${s.totalNodes || 0}，失败 ${s.failed || 0}，阻断 ${s.blocked || 0}，自愈 ${s.healed || 0}，Worktree 冲突 ${s.worktreeConflicts || 0}`);
    lines.push(``);
  }

  return lines.join('\n');
}

/**
 * 渲染简易 HTML 格式报告
 */
export function renderHtmlReport({ posture, probeBatch, t = (k) => k, date = new Date() }) {
  const md = renderMarkdownReport({ posture, probeBatch, t, date });
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Governance Audit Report - ${posture.projectName}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace; max-width: 900px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #24292e; background: #fff; }
    h1, h2, h3 { border-bottom: 1px solid #eaecef; padding-bottom: 0.3em; }
    table { border-collapse: collapse; width: 100%; margin: 16px 0; }
    th, td { border: 1px solid #dfe2e5; padding: 8px 12px; text-align: left; }
    th { background: #f6f8fa; }
    code { background: #f6f8fa; padding: 2px 4px; border-radius: 3px; font-size: 85%; }
    pre { background: #f6f8fa; padding: 16px; border-radius: 6px; overflow: auto; }
    blockquote { border-left: 4px solid #0366d6; color: #586069; margin: 0; padding: 0 16px; }
  </style>
</head>
<body>
<pre style="white-space: pre-wrap; font-family: inherit;">${md.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>
</body>
</html>`;
}
