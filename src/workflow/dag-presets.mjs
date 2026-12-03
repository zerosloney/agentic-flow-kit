import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_AGENT_CONTRACTS,
  AGENT_CONTRACTS_REL,
  writeAgentContracts,
} from '../governance/agent-gateway.mjs';
import { writeAtomicSync } from '../install/atomic.mjs';
import { parseDag } from './dag-engine.mjs';

export const DAG_PIPELINES_DIR_REL = path.join('.agents', 'pipelines');

const DAG_PRESET_DEFS = {
  'feature-delivery': {
    name: 'feature-delivery',
    descriptionZh: '标准新功能端到端交付流水线：架构设计 → 编码实现 → 单元测试 → 异构审查 → 合规门禁',
    descriptionEn: 'Standard end-to-end feature delivery: architecture -> implementation -> unit tests -> heterogeneous review -> governor gate',
    recommendedFlags: ['--isolate', '--self-heal'],
    definition: {
      name: 'feature-delivery',
      version: 1,
      description: 'End-to-end multi-agent feature delivery pipeline with heterogeneous review and governor signoff.',
      defaultRole: 'coder',
      maxConcurrency: 2,
      nodes: [
        {
          id: 'plan',
          role: 'architect',
          title: 'Architecture & Task Spec',
          action: 'work-order',
          dependsOn: [],
        },
        {
          id: 'implement',
          role: 'coder',
          title: 'Implement Feature & Unit Tests',
          action: 'work-order',
          model: 'claude-sonnet',
          retry: { maxAttempts: 1, backoffMs: 500 },
          dependsOn: ['plan'],
        },
        {
          id: 'unit-test',
          role: 'tester',
          title: 'Run Test Suite & Verify Acceptance',
          action: 'run-script',
          command: 'npm test',
          dependsOn: ['implement'],
        },
        {
          id: 'review',
          role: 'reviewer',
          title: 'Heterogeneous Code & Security Review',
          action: 'work-order',
          model: 'gemini-pro',
          dependsOn: ['implement', 'unit-test'],
        },
        {
          id: 'gate-check',
          role: 'governor',
          title: 'Zero-Trust Quality Gate Signoff',
          action: 'gate',
          command: 'npx --yes agentic-flow-kit gate --strict',
          dependsOn: ['review'],
        },
      ],
    },
  },

  'parallel-refactor': {
    name: 'parallel-refactor',
    descriptionZh: '多模块并发重构流水线：架构拆解 → 双路 Worktree 隔离重构 → 集成回归 → 异构审查',
    descriptionEn: 'Concurrent multi-module refactoring with git worktree isolation, integration tests, and heterogeneous review',
    recommendedFlags: ['--isolate', '--merge-strategy', 'fail-fast'],
    definition: {
      name: 'parallel-refactor',
      version: 1,
      description: 'Parallel refactoring DAG utilizing git worktree isolation and deterministic three-way merge arbitration.',
      defaultRole: 'coder',
      maxConcurrency: 2,
      nodes: [
        {
          id: 'plan',
          role: 'architect',
          title: 'Define Refactoring Scope & Module Boundaries',
          action: 'work-order',
          dependsOn: [],
        },
        {
          id: 'refactor-a',
          role: 'coder',
          title: 'Refactor Module Stream A (Isolated Worktree)',
          action: 'work-order',
          model: 'claude-sonnet',
          isolation: 'worktree',
          dependsOn: ['plan'],
        },
        {
          id: 'refactor-b',
          role: 'coder',
          title: 'Refactor Module Stream B (Isolated Worktree)',
          action: 'work-order',
          model: 'claude-sonnet',
          isolation: 'worktree',
          dependsOn: ['plan'],
        },
        {
          id: 'integration-test',
          role: 'tester',
          title: 'Run Integration & Regression Tests',
          action: 'run-script',
          command: 'npm test',
          dependsOn: ['refactor-a', 'refactor-b'],
        },
        {
          id: 'review',
          role: 'reviewer',
          title: 'Heterogeneous Architecture & Diff Review',
          action: 'work-order',
          model: 'gemini-pro',
          dependsOn: ['integration-test'],
        },
      ],
    },
  },

  'security-audit': {
    name: 'security-audit',
    descriptionZh: '安全基线审计与加固流水线：基线扫描 → 规则验证 → 定向修复 → 异构复审 → 治理公证',
    descriptionEn: 'Security baseline audit & remediation: scan -> verify -> remediate -> heterogeneous review -> governor signoff',
    recommendedFlags: ['--self-heal'],
    definition: {
      name: 'security-audit',
      version: 1,
      description: 'Security posture audit and automated remediation workflow.',
      defaultRole: 'coder',
      maxConcurrency: 2,
      nodes: [
        {
          id: 'baseline-scan',
          role: 'coder',
          title: 'Scan Secrets, Supply Chain & Rules Posture',
          action: 'gate',
          command: 'npx --yes agentic-flow-kit doctor --deep',
          model: 'claude-sonnet',
          dependsOn: [],
        },
        {
          id: 'audit-tests',
          role: 'tester',
          title: 'Execute Security & Boundary Test Suite',
          action: 'run-script',
          command: 'npm test',
          dependsOn: ['baseline-scan'],
        },
        {
          id: 'remediate',
          role: 'coder',
          title: 'Apply Minimal Remediation for Audit Findings',
          action: 'work-order',
          model: 'claude-sonnet',
          dependsOn: ['audit-tests'],
        },
        {
          id: 'review',
          role: 'reviewer',
          title: 'Heterogeneous Security Signoff Review',
          action: 'work-order',
          model: 'gemini-pro',
          dependsOn: ['remediate'],
        },
        {
          id: 'governor-signoff',
          role: 'governor',
          title: 'Final Governance & SBOM Gate Check',
          action: 'gate',
          command: 'npx --yes agentic-flow-kit gate --strict',
          dependsOn: ['review'],
        },
      ],
    },
  },

  'bugfix-self-heal': {
    name: 'bugfix-self-heal',
    descriptionZh: '缺陷复现与自愈修复闭环流水线：失败复现 → 自愈定位修复 → 回归验证 → 异构审查',
    descriptionEn: 'Bug reproduction & self-healing remediation loop: reproduce -> fix -> verify -> heterogeneous review',
    recommendedFlags: ['--self-heal', '--max-healing-depth', '2', '--max-healing-budget', '4'],
    definition: {
      name: 'bugfix-self-heal',
      version: 1,
      description: 'Self-healing bugfix pipeline tuned for test-first failure classification and repair subgraphs.',
      defaultRole: 'coder',
      maxConcurrency: 1,
      nodes: [
        {
          id: 'reproduce',
          role: 'tester',
          title: 'Reproduce Failure with Minimal Failing Test',
          action: 'run-script',
          command: 'npm test',
          dependsOn: [],
        },
        {
          id: 'fix',
          role: 'coder',
          title: 'Implement Root-Cause Fix',
          action: 'work-order',
          model: 'claude-sonnet',
          retry: { maxAttempts: 1, backoffMs: 300 },
          dependsOn: ['reproduce'],
        },
        {
          id: 'verify',
          role: 'tester',
          title: 'Verify Fix & Full Regression Suite',
          action: 'run-script',
          command: 'npm test',
          dependsOn: ['fix'],
        },
        {
          id: 'review',
          role: 'reviewer',
          title: 'Heterogeneous Patch Review',
          action: 'work-order',
          model: 'gemini-pro',
          dependsOn: ['verify'],
        },
      ],
    },
  },

  'approved-delivery': {
    name: 'approved-delivery',
    descriptionZh: '人机协同审批交付流水线：架构设计 → 方案人工审批 → 编码实现 → 单元测试 → 异构审查 → 发布人工审批 → 合规门禁',
    descriptionEn: 'Human-in-the-loop gated delivery: architecture -> plan approval -> implementation -> unit tests -> heterogeneous review -> release approval -> governor gate',
    recommendedFlags: ['--executor', 'auto', '--isolate', '--self-heal'],
    definition: {
      name: 'approved-delivery',
      version: 1,
      description: 'Human-in-the-loop gated multi-agent delivery pipeline with plan/release approvals and heterogeneous review.',
      defaultRole: 'coder',
      maxConcurrency: 2,
      nodes: [
        {
          id: 'plan',
          role: 'architect',
          title: 'Architecture & Task Spec',
          action: 'work-order',
          dependsOn: [],
        },
        {
          id: 'approve-plan',
          role: 'governor',
          title: 'Human Plan Approval Gate',
          action: 'human-approval',
          approval: {
            prompt: '确认架构设计与实现范围后放行编码',
            artifacts: [],
          },
          dependsOn: ['plan'],
        },
        {
          id: 'implement',
          role: 'coder',
          title: 'Implement Feature & Unit Tests',
          action: 'work-order',
          model: 'claude-sonnet',
          retry: { maxAttempts: 1, backoffMs: 500 },
          dependsOn: ['approve-plan'],
        },
        {
          id: 'unit-test',
          role: 'tester',
          title: 'Run Test Suite & Verify Acceptance',
          action: 'run-script',
          command: 'npm test',
          dependsOn: ['implement'],
        },
        {
          id: 'review',
          role: 'reviewer',
          title: 'Heterogeneous Code & Security Review',
          action: 'work-order',
          model: 'gemini-pro',
          dependsOn: ['implement', 'unit-test'],
        },
        {
          id: 'approve-release',
          role: 'governor',
          title: 'Human Release Approval Gate',
          action: 'human-approval',
          approval: {
            prompt: '确认测试与异构审查结论后放行最终合规门禁',
            artifacts: [],
          },
          dependsOn: ['review'],
        },
        {
          id: 'gate-check',
          role: 'governor',
          title: 'Zero-Trust Quality Gate Signoff',
          action: 'gate',
          command: 'npx --yes agentic-flow-kit gate --strict',
          dependsOn: ['approve-release'],
        },
      ],
    },
  },
  'smart-delivery': {
    name: 'smart-delivery',
    descriptionZh: '智能全能力交付流水线：架构拆解 → 方案审批 → 动态扇出并行编码（写集护栏）→ TIA 增量测试与条件文档同步 → 异构审查 → 发布审批 → 进程内合规门禁（含硬预算控制）',
    descriptionEn: 'Smart end-to-end delivery: architecture -> plan approval -> dynamic fan-out coding with writeScope -> TIA incremental tests & conditional docs sync -> heterogeneous review -> release approval -> in-process gate with hard budget',
    recommendedFlags: ['--executor', 'auto', '--isolate', '--merge-strategy', 'resolver', '--self-heal', '--budget-tokens', '120000'],
    definition: {
      name: 'smart-delivery',
      version: 1,
      description: 'End-to-end showcase preset combining hard budget, human-approval gates, dynamic fanOut, writeScope guardrails, TIA incremental tests, conditional edges, and heterogeneous review.',
      defaultRole: 'coder',
      maxConcurrency: 3,
      budget: {
        maxTokens: 120000,
        maxCostUsd: 5,
        maxDurationMs: 1800000,
        degradeAtRatio: 0.8,
      },
      nodes: [
        {
          id: 'plan',
          role: 'architect',
          title: 'Architecture & Module Decomposition',
          action: 'work-order',
          dependsOn: [],
        },
        {
          id: 'approve-plan',
          role: 'governor',
          title: 'Human Plan Approval Gate',
          action: 'human-approval',
          approval: {
            prompt: '确认架构设计与动态分片模块列表后放行编码',
            artifacts: [],
          },
          dependsOn: ['plan'],
        },
        {
          id: 'implement-modules',
          role: 'coder',
          title: 'Fan-out Parallel Module Implementation',
          action: 'work-order',
          model: 'claude-sonnet',
          fanOut: {
            from: 'plan',
            path: 'modules',
            maxItems: 8,
            emptyBehavior: 'skip',
          },
          writeScope: ['src/**'],
          retry: { maxAttempts: 1, backoffMs: 500 },
          dependsOn: ['plan', 'approve-plan'],
        },
        {
          id: 'impact-test',
          role: 'tester',
          title: 'TIA Incremental Test Verification',
          action: 'run-script',
          command: 'npm test',
          testImpact: {
            enabled: true,
            fallbackCommand: 'npm test',
          },
          dependsOn: ['implement-modules'],
        },
        {
          id: 'docs-sync',
          role: 'coder',
          title: 'Conditional Docs & Guide Synchronization',
          action: 'work-order',
          writeScope: ['docs/**', 'README.md'],
          when: {
            changedFiles: ['src/**'],
          },
          dependsOn: ['implement-modules'],
        },
        {
          id: 'review',
          role: 'reviewer',
          title: 'Heterogeneous Code & Security Review',
          action: 'work-order',
          model: 'gemini-pro',
          dependsOn: ['implement-modules', 'impact-test', 'docs-sync'],
        },
        {
          id: 'approve-release',
          role: 'governor',
          title: 'Human Release Approval Gate',
          action: 'human-approval',
          approval: {
            prompt: '确认 TIA 测试与异构审查结论后放行最终门禁',
            artifacts: [],
          },
          dependsOn: ['review'],
        },
        {
          id: 'gate-check',
          role: 'governor',
          title: 'In-Process Zero-Trust Quality Gate',
          action: 'gate',
          command: 'npx --yes agentic-flow-kit gate --strict',
          gate: {
            inProcess: true,
            strict: true,
          },
          dependsOn: ['approve-release'],
        },
      ],
    },
  },
};

/**
 * 列出所有内置 DAG 预置模板元数据
 */
export function listDagPresets() {
  return Object.values(DAG_PRESET_DEFS).map((item) => ({
    name: item.name,
    descriptionZh: item.descriptionZh,
    descriptionEn: item.descriptionEn,
    recommendedFlags: [...item.recommendedFlags],
    nodesCount: item.definition.nodes.length,
    maxConcurrency: item.definition.maxConcurrency,
    roles: [...new Set(item.definition.nodes.map((n) => n.role))],
  }));
}

/**
 * 获取指定名称的 DAG 预置模板定义（深拷贝）
 */
export function getDagPreset(name) {
  const key = String(name || '').trim().toLowerCase();
  const entry = DAG_PRESET_DEFS[key];
  if (!entry) {
    const err = new Error(`Unknown DAG preset '${name}'. Available presets: ${Object.keys(DAG_PRESET_DEFS).join(', ')}`);
    err.code = 'UNKNOWN_DAG_PRESET';
    throw err;
  }
  const cloned = JSON.parse(JSON.stringify(entry.definition));
  // 静态保证所有预置模板永远满足 parseDag 拓扑契约
  parseDag(cloned);
  return {
    name: entry.name,
    descriptionZh: entry.descriptionZh,
    descriptionEn: entry.descriptionEn,
    recommendedFlags: [...entry.recommendedFlags],
    definition: cloned,
  };
}

/**
 * 在目标项目脚手架生成标准 DAG 流水线定义（及可选契约初始化）
 */
export function scaffoldDagPipeline({
  target,
  preset = 'feature-delivery',
  out = null,
  withContracts = false,
  force = false,
} = {}) {
  const targetAbs = path.resolve(target || process.cwd());
  const resolved = getDagPreset(preset);

  const defaultRel = path.join(DAG_PIPELINES_DIR_REL, `dag-${resolved.name}.json`);
  const outAbs = out ? path.resolve(targetAbs, out) : path.resolve(targetAbs, defaultRel);
  const relFromTarget = path.relative(targetAbs, outAbs);
  if (relFromTarget.startsWith('..') || path.isAbsolute(relFromTarget)) {
    const err = new Error(`Output path '${out}' escapes target workspace '${targetAbs}'`);
    err.code = 'INVALID_PATH';
    throw err;
  }

  if (fs.existsSync(outAbs) && !force) {
    const err = new Error(`DAG pipeline file already exists: ${relFromTarget.replace(/\\/g, '/')} (pass --force to overwrite)`);
    err.code = 'CONFIG_EXISTS';
    throw err;
  }

  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  writeAtomicSync(outAbs, JSON.stringify(resolved.definition, null, 2) + '\n');

  let contractsWritten = false;
  let contractsSkipped = false;
  const contractsAbs = path.join(targetAbs, AGENT_CONTRACTS_REL);
  if (withContracts && !fs.existsSync(contractsAbs)) {
    writeAgentContracts(targetAbs, DEFAULT_AGENT_CONTRACTS);
    contractsWritten = true;
  } else if (withContracts) {
    contractsSkipped = true;
  }

  return {
    ok: true,
    preset: resolved.name,
    file: outAbs,
    relativePath: relFromTarget.replace(/\\/g, '/'),
    nodesCount: resolved.definition.nodes.length,
    recommendedFlags: resolved.recommendedFlags,
    contractsWritten,
    contractsSkipped,
    contractsPath: contractsWritten ? AGENT_CONTRACTS_REL.replace(/\\/g, '/') : null,
  };
}
