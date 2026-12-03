// 多智能体 DAG 流水线引擎与状态机（DAG Pipeline Engine & Task State Machine）
// 核心职责：
//   1. 声明式 DAG 图拓扑解析、完整性校验、Kahn 拓扑排序与循环依赖检测
//   2. 节点生命周期（PENDING -> READY -> RUNNING -> COMPLETED/FAILED/BLOCKED/SKIPPED）
//   3. 流水线运行实例生命周期（PENDING -> RUNNING -> SUSPENDED -> COMPLETED/FAILED/ABORTED）
//   4. 并发度受控异步调度器（Fork 并行分支、Join 汇聚屏障）
//   5. 与多智能体防漂移网关（agent-gateway.mjs）深度咬合（契约校验、交接校验、沙箱边界拦截、异构双审）
//   6. 状态快照持久化与断点续跑（.agents/cache/dag-runs/<run-id>.json）
//   7. 拓扑图可视化渲染（ASCII 字符画 / Mermaid 图表）
// 零外部依赖，使用 Node.js >= 22 原生 node:fs, node:path, node:crypto, node:child_process。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeAtomicSync } from '../install/atomic.mjs';
import { createHandoffEnvelope, writeHandoffFile } from '../install/handoff.mjs';
import { resolvePrivateKeyPath } from '../install/notary.mjs';
import {
  enforceAgentBoundary,
  verifyAgentHandoff,
  isHeterogeneousModel,
  readAgentContracts,
  DEFAULT_AGENT_CONTRACTS,
} from '../governance/agent-gateway.mjs';
import {
  evaluateExecutionAllowed,
  scanContentForTaint,
  isHighRiskSink,
  recordTaintEvent,
  recordCircuitFailure,
  readRuntimeDefenseConfig,
  TAINT_INJECTION_PATTERNS,
} from '../governance/runtime-defense.mjs';
import { writeWorkflowFactsSnapshot } from '../governance/workflow-fact.mjs';
import { runGovernanceProbes, toGateVerdict } from '../governance/probes.mjs';
import { TicketRouter, TICKET_STATUS } from './ticket-router.mjs';
import { loadDispatchConfig } from './agent-executor.mjs';
import { buildWorkflowChildEnv } from './child-env.mjs';
import {
  FAILURE_CATEGORIES,
  HEALING_STATUS,
  FailureClassifier,
  HealingOscillationGuard,
  HealingPlanGenerator,
  HealingSubgraphInjector,
  readSelfHealingRecords,
} from './self-healing.mjs';
import {
  WORKTREE_BASE_DIR_REL,
  MERGE_STRATEGY,
  MERGE_OUTCOME,
  CLEANUP_POLICY,
  normalizeIsolationConfig,
  WorktreeSandboxManager,
  MergeArbiter,
  readWorktreeRecords,
  listManagedWorktrees,
  pruneManagedWorktrees,
} from './worktree-arbiter.mjs';
import {
  DAG_RUNS_DIR_REL,
  NODE_STATUS,
  RUN_STATUS,
  isEngineInternalPath,
  DEFAULT_COMMAND_TIMEOUT_MS,
} from './dag/constants.mjs';
import { parseDag } from './dag/definition.mjs';
import { renderAsciiGraph, renderMermaidGraph } from './dag/render.mjs';
import {
  resolveRunFile,
  applyAbortToNodes,
  readDagRun,
  abortDagRun,
} from './dag/run-store.mjs';
import { getGitStatusPaths, symmetricDiffPaths, runCommandAsync } from './dag/exec.mjs';
import { loadDagEngine } from './dag/engine-load.mjs';
import { evaluateNodeCondition } from './dag/conditions.mjs';
import { resolveFanOutItems, buildFanOutShardNode } from './dag/fan-out.mjs';
import { scopesMayOverlap, detectWriteScopeConflicts } from './dag/write-scope.mjs';
import { resolveTiaCommand } from './dag/test-impact.mjs';
import {
  normalizeBudgetConfig,
  createBudgetState,
  recordNodeBudgetUsage,
  evaluateBudget,
} from './dag/budget.mjs';
import { attemptSelfHealing } from './dag/self-healing-step.mjs';

export {
  TicketRouter,
  TICKET_STATUS,
  FAILURE_CATEGORIES,
  HEALING_STATUS,
  FailureClassifier,
  HealingOscillationGuard,
  HealingPlanGenerator,
  HealingSubgraphInjector,
  readSelfHealingRecords,
  WORKTREE_BASE_DIR_REL,
  MERGE_STRATEGY,
  MERGE_OUTCOME,
  CLEANUP_POLICY,
  WorktreeSandboxManager,
  MergeArbiter,
  readWorktreeRecords,
  listManagedWorktrees,
  pruneManagedWorktrees,
};

export {
  DAG_RUNS_DIR_REL,
  NODE_STATUS,
  RUN_STATUS,
  parseDag,
  renderAsciiGraph,
  renderMermaidGraph,
  readDagRun,
  abortDagRun,
  scopesMayOverlap,
  detectWriteScopeConflicts,
};

// 输出污点扫描窗口：覆盖完整输出（不设尺寸上限），64KiB 窗口且重叠 1536 字符，防止模式被窗口边界截断。
const POST_OUTPUT_SCAN_WINDOW = 65536;
const POST_OUTPUT_SCAN_STEP = 64000;
const TAINT_REDACTION_TOKEN = '[REDACTED_TAINT]';
// 失败脚本输出就地脱敏用的全局正则副本（仅替换命中片段，不保留原始注入文本）。
const TAINT_REDACTION_PATTERNS = TAINT_INJECTION_PATTERNS.map(({ regex }) => {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  return new RegExp(regex.source, flags);
});

function redactTaintedOutput(text) {
  let out = String(text);
  for (const pattern of TAINT_REDACTION_PATTERNS) {
    out = out.replace(pattern, TAINT_REDACTION_TOKEN);
  }
  return out;
}

function scanPostOutputForTaint(text) {
  const findingsById = new Map();
  const total = text.length;
  for (let start = 0; start < total; start += POST_OUTPUT_SCAN_STEP) {
    const windowText = text.slice(start, Math.min(start + POST_OUTPUT_SCAN_WINDOW, total));
    const scan = scanContentForTaint(windowText);
    for (const finding of scan.findings) {
      if (!findingsById.has(finding.id)) {
        findingsById.set(finding.id, finding);
      }
    }
    if (findingsById.size >= TAINT_INJECTION_PATTERNS.length) break;
    if (start + POST_OUTPUT_SCAN_WINDOW >= total) break;
  }
  const findings = [...findingsById.values()];
  return {
    hasTaint: findings.length > 0,
    hasCritical: findings.some((f) => f.severity === 'critical'),
    findings,
  };
}

export class DagEngine {
  constructor({
    target,
    dag,
    runId = null,
    maxConcurrency = null,
    executor = null,
    agentExecutor = null,
    contracts = null,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    tokenBudget = 8000,
    ticketRouter = null,
    selfHeal = null,
    isolation = null,
    budget = null,
  }) {
    this.target = target;
    this.dag = dag && typeof dag.nodeMap !== 'undefined' ? dag : parseDag(dag);
    this.runId = runId == null ? `dag-${Date.now()}-${crypto.randomBytes(3).toString('hex')}` : runId;
    this.runFile = resolveRunFile(this.target, this.runId);

    this.maxConcurrency = maxConcurrency ? Math.max(1, Number(maxConcurrency)) : this.dag.maxConcurrency;
    this._customExecutor = Boolean(executor);
    this._agentExecutor = typeof agentExecutor === 'function' ? agentExecutor : null;
    this.executor = executor || this._defaultExecutor.bind(this);
    this.dispatchConfig = loadDispatchConfig(this.target);
    this.contracts = contracts;
    const parsedTimeout = Number(commandTimeoutMs);
    this.commandTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_COMMAND_TIMEOUT_MS;

    this.tokenBudget = Number(tokenBudget) || 8000;
    this.ticketRouter = ticketRouter || new TicketRouter({ tokenBudget: this.tokenBudget });
    this.tickets = new Map();

    const healOpt = selfHeal === true ? { enabled: true } : (selfHeal || {});
    this.selfHeal = {
      enabled: Boolean(healOpt.enabled || selfHeal === true),
      maxDepth: Number.isInteger(healOpt.maxDepth) && healOpt.maxDepth >= 1 ? healOpt.maxDepth : 1,
      maxBudget: Number.isInteger(healOpt.maxBudget) && healOpt.maxBudget >= 1 ? healOpt.maxBudget : 3,
    };
    this.healingGuard = new HealingOscillationGuard({
      maxDepth: this.selfHeal.maxDepth,
      maxPipelineBudget: this.selfHeal.maxBudget,
    });
    this.healingRecords = [];

    this.isolation = normalizeIsolationConfig(isolation);
    this.worktreeManager = null;
    this.mergeArbiter = null;
    this.worktreeBaseCommit = null;
    this.worktreeWarnings = [];

    this.budgetConfig = budget ? normalizeBudgetConfig(budget) : (this.dag.budget || null);
    this.budgetState = createBudgetState();
    this.writeScopeConflicts = detectWriteScopeConflicts(this.dag);
    this._deferredScopePairs = new Set();

    this.status = RUN_STATUS.PENDING;
    this.startedAt = null;
    this.updatedAt = null;
    this.finishedAt = null;
    this.persistError = null;
    this._lastPersistMtimeMs = null;

    this.nodeStates = new Map();
    this.history = [];
    this.roleHandoffHistory = [];
    this.activeRunners = new Set();
    this.inFlight = new Map();
    this._gitBaseline = null;
    this._claimedFiles = new Map();
    this._nodeStartClaims = new Map();

    this._initNodeStates();
  }

  _initNodeStates() {
    for (const node of this.dag.nodes) {
      this.nodeStates.set(node.id, {
        id: node.id,
        role: node.role,
        status: NODE_STATUS.PENDING,
        attempts: 0,
        startedAt: null,
        finishedAt: null,
        error: null,
        blockReason: null,
        approval: null,
        executorMeta: null,
        skippedByCondition: false,
        skipReason: null,
        conditionEval: null,
        fanOutExpanded: false,
        fanOutChildren: null,
        healed: false,
        healingPlanId: null,
        worktreePath: null,
        mergeOutcome: null,
        touchedFiles: [],
        outputs: {},
      });
    }
  }

  _resolveContracts() {
    if (this.contracts) return this.contracts;
    const loaded = readAgentContracts(this.target);
    if (loaded?.invalid) return loaded;
    return loaded || DEFAULT_AGENT_CONTRACTS;
  }

  /**
   * 记录状态机流转历史与落盘持久化
   */
  _recordTransition(nodeId, from, to, extra = {}) {
    const ts = new Date().toISOString();
    const entry = { timestamp: ts, nodeId, from, to, ...extra };
    this.history.push(entry);
    this.updatedAt = ts;
    this._persist();
  }

  /**
   * 状态持久化到磁盘（原子写，失败可观测）
   */
  _persist() {
    try {
      const snapshot = {
        runId: this.runId,
        pipeline: this.dag.name,
        pipelineVersion: this.dag.version,
        status: this.status,
        startedAt: this.startedAt,
        updatedAt: this.updatedAt,
        finishedAt: this.finishedAt,
        maxConcurrency: this.maxConcurrency,
        pipelineDefinition: {
          name: this.dag.name,
          version: this.dag.version,
          description: this.dag.description,
          defaultRole: this.dag.defaultRole,
          maxConcurrency: this.dag.maxConcurrency,
          ...(this.budgetConfig ? { budget: this.budgetConfig } : {}),
          nodes: this.dag.nodes.map((n) => ({
            id: n.id,
            role: n.role,
            title: n.title,
            ...(n.description ? { description: n.description } : {}),
            action: n.action,
            command: n.command,
            model: n.model,
            ...(n.executor ? { executor: n.executor } : {}),
            ...(n.approval ? { approval: n.approval } : {}),
            ...(n.when ? { when: n.when } : {}),
            ...(n.fanOut ? { fanOut: n.fanOut } : {}),
            ...(n.writeScope ? { writeScope: n.writeScope } : {}),
            ...(n.testImpact ? { testImpact: n.testImpact } : {}),
            ...(n.meta ? { meta: n.meta } : {}),
            ...(n.isolation ? { isolation: n.isolation } : {}),
            ...(n.gate ? { gate: n.gate } : {}),
            retry: {
              maxAttempts: n.retry.maxAttempts,
              backoffMs: n.retry.backoffMs,
            },
            dependsOn: [...n.dependsOn],
          })),
        },
        nodes: Object.fromEntries(this.nodeStates.entries()),
        ticketIds: Object.fromEntries(
          [...this.tickets.entries()].map(([nid, t]) => [nid, t?.ticketId || null])
        ),
        budget: {
          config: this.budgetConfig,
          state: this.budgetState,
        },
        writeScopeConflicts: this.writeScopeConflicts,
        selfHealing: this.getSelfHealingSummary(),
        isolation: this.getIsolationSummary(),
        history: this.history,
        roleHandoffHistory: this.roleHandoffHistory,
      };

      writeAtomicSync(this.runFile, JSON.stringify(snapshot, null, 2));
      try {
        writeWorkflowFactsSnapshot(this.target, snapshot);
      } catch {
        // 事实投影落盘失败不得覆盖主状态持久化信号
      }
      this.persistError = null;
      // 记录本次写盘后的 mtime 基线：跨进程中止检测只 re-read 比该基线新的快照
      try {
        this._lastPersistMtimeMs = fs.statSync(this.runFile).mtimeMs;
      } catch {}
    } catch (err) {
      this.persistError = err;
    }
  }

  /**
   * 从磁盘快照加载恢复 Run
   */
  static load(target, runId, dagDefinition = null, opts = {}) {
    return loadDagEngine(target, runId, dagDefinition, opts, DagEngine);
  }

  _claimTouchedPaths(baselinePaths, afterPaths, priorClaimed = new Map()) {
    const touched = [];
    const rawDiff = symmetricDiffPaths(baselinePaths, afterPaths);

    for (const p of rawDiff) {
      if (isEngineInternalPath(p)) continue;
      const present = afterPaths.has(p);
      if (priorClaimed.has(p) && priorClaimed.get(p) === present) {
        continue;
      }
      this._claimedFiles.set(p, present);
      touched.push(p);
    }

    for (const [p, prevPresent] of priorClaimed.entries()) {
      if (isEngineInternalPath(p)) continue;
      const nowPresent = afterPaths.has(p);
      if (prevPresent !== nowPresent && !touched.includes(p)) {
        this._claimedFiles.set(p, nowPresent);
        touched.push(p);
      }
    }

    return touched;
  }

  /**
   * 获取 Worktree 隔离与合并仲裁摘要
   */
  getIsolationSummary() {
    const records = this.mergeArbiter ? this.mergeArbiter.records : [];
    const conflictsCount = records.filter((r) => r.outcome === MERGE_OUTCOME.CONFLICT).length;
    const autoMergedCount = records.filter((r) => r.outcome === MERGE_OUTCOME.THREE_WAY_MERGED).length;
    return {
      enabled: this.isolation.enabled,
      strategy: this.isolation.strategy,
      cleanup: this.isolation.cleanup,
      allowDirty: this.isolation.allowDirty,
      baseCommit: this.worktreeBaseCommit,
      warnings: this.worktreeWarnings,
      mergesCount: records.length,
      autoMergedCount,
      conflictsCount,
    };
  }

  _shouldIsolateNode(node) {
    if (!this.isolation.enabled) return false;
    if (node.action === 'human-approval') return false;
    if (node.isolation === 'none') return false;
    if (node.isolation === 'worktree') return true;
    if (!this._customExecutor && !this._agentExecutor && (node.action === 'noop' || node.action === 'work-order')) {
      return false;
    }
    return true;
  }

  /**
   * 默认节点执行器（支持 run-script / gate / work-order / noop 及可选 agentExecutor 桥接，fail-closed）
   */
  async _defaultExecutor(node, ctx = {}) {
    if (node.action === 'noop') {
      return { ok: true, exitCode: 0, touchedFiles: [] };
    }

    // 人工审批节点永不派发给 AI 执行器，确保受控挂起
    if (node.action === 'human-approval') {
      return {
        ok: false,
        awaitingApproval: true,
        approvalRequest: {
          prompt: node.approval?.prompt || node.description || node.title,
          requiredApprover: node.approval?.requiredApprover || null,
          artifacts: Array.isArray(node.approval?.artifacts) ? [...node.approval.artifacts] : [],
        },
        reason: 'Awaiting human approval',
        touchedFiles: [],
      };
    }

    if (
      this._agentExecutor
      && (node.action === 'work-order'
        || node.action === 'diagnose'
        || node.action === 'patch'
        || node.isDynamicHealing
        || node.isHealingSubnode)
    ) {
      const res = await this._agentExecutor(node, ctx);
      // 非 worktree 模式下需同步向 _claimedFiles 认领改动，防止下游 run-script 将上游改动误判为自身越权写。
      if (!ctx?.worktree?.path && res) {
        const claimed = new Set(Array.isArray(res.touchedFiles) ? res.touchedFiles : []);
        if (this._gitBaseline?.ok) {
          const afterStatus = await getGitStatusPaths(this.target);
          if (afterStatus.ok) {
            const priorClaimed = this._nodeStartClaims.get(node.id) || new Map();
            for (const p of this._claimTouchedPaths(this._gitBaseline.paths, afterStatus.paths, priorClaimed)) {
              claimed.add(p);
            }
          }
        }
        res.touchedFiles = [...claimed];
      }
      return res;
    }

    if (node.action === 'work-order') {
      return {
        ok: false,
        suspended: true,
        reason: 'Awaiting agent work-order completion',
      };
    }

    if (node.action === 'gate' && node.gate && node.gate.inProcess === true) {
      const gateTarget = ctx?.worktree?.path || this.target;
      let verdict;
      try {
        const probeBatch = runGovernanceProbes({
          target: gateTarget,
          // git worktree 内的门禁需要读取主工作区的 .agents/runtime/ 运行时状态
          runtimeRoot: this.target,
          probes: node.gate.probes || null,
          rules: node.gate.rules || null,
          policy: { sync: false },
        });
        verdict = toGateVerdict(probeBatch, { strict: Boolean(node.gate.strict) });
      } catch (err) {
        if (err?.code === 'BAD_GATE_USAGE') {
          return {
            ok: false,
            fatal: true,
            exitCode: 1,
            stderr: err.message,
            code: err.code,
            touchedFiles: [],
          };
        }
        throw err;
      }
      const failedGuards = (verdict.guards || []).filter(
        (g) => g.status === 'failed' || (node.gate.strict && g.status === 'warned' && !g.advisory),
      );
      const failSummary = failedGuards.length > 0
        ? [
            `GOVERNANCE_GATE_VIOLATION: verdict=${verdict.verdict}`,
            ...failedGuards.map(
              (g) => `  - [${g.name}] (${g.gapId || 'unknown-gap'}, fixable=${Boolean(g.fixable)}): ${g.reason}${g.remedyCommand ? ` | remedy: ${g.remedyCommand}` : ''}`,
            ),
          ].join('\n')
        : '';
      return {
        ok: Boolean(verdict.passed),
        exitCode: verdict.passed ? 0 : 1,
        stdout: JSON.stringify(verdict),
        stderr: verdict.passed ? '' : failSummary,
        outputs: {
          gateVerdict: verdict,
          remediation: verdict.remediation || null,
        },
        touchedFiles: [],
      };
    }

    if (node.action === 'run-script' || node.action === 'gate') {
      let effectiveCommand = node.command;
      let tiaDecision = null;
      if (node.action === 'run-script' && node.testImpact?.enabled) {
        const touchedSet = new Set();
        for (const depId of node.dependsOn || []) {
          const depState = this.nodeStates.get(depId);
          for (const f of depState?.touchedFiles || []) touchedSet.add(f);
        }
        if (touchedSet.size === 0) {
          for (const st of this.nodeStates.values()) {
            if (st?.status === NODE_STATUS.COMPLETED) {
              for (const f of st.touchedFiles || []) touchedSet.add(f);
            }
          }
        }
        tiaDecision = resolveTiaCommand({
          cwd: ctx?.worktree?.path || this.target,
          touchedFiles: [...touchedSet],
          fallbackCommand: node.testImpact.fallbackCommand || node.command,
        });
        if (tiaDecision.mode === 'none' && tiaDecision.skippedByTia) {
          return {
            ok: true,
            exitCode: 0,
            stdout: 'TIA: no tests impacted',
            stderr: '',
            outputs: { tiaDecision },
            touchedFiles: [],
          };
        }
        if (tiaDecision.command) {
          effectiveCommand = tiaDecision.command;
        }
      }

      if (!effectiveCommand) {
        return {
          ok: false,
          fatal: true,
          exitCode: 1,
          stderr: `Node '${node.id}' with action '${node.action}' requires a non-empty command`,
          touchedFiles: [],
        };
      }

      // Worktree 隔离模式：在节点独立 worktree 目录内运行，变更由外部 worktreeManager 精确捕获
      if (ctx?.worktree?.path) {
        const res = await runCommandAsync(effectiveCommand, {
          cwd: ctx.worktree.path,
          timeoutMs: this.commandTimeoutMs,
          env: buildWorkflowChildEnv({
            target: this.target,
            baseEnv: process.env,
            executorKind: 'script',
            extraEnv: {
              FLOW_KIT_DAG_RUN: this.runId,
              FLOW_KIT_NODE_ID: node.id,
              FLOW_KIT_NODE_ROLE: node.role,
              FLOW_KIT_AGENT_ROLE: node.role,
              FLOW_KIT_WORKTREE_PATH: ctx.worktree.path,
            },
          }),
        });
        return {
          ok: res.ok,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          ...(tiaDecision ? { outputs: { tiaDecision } } : {}),
          touchedFiles: [],
        };
      }

      const baselineStatus = this._gitBaseline ?? await getGitStatusPaths(this.target);
      if (!baselineStatus.ok) {
        return {
          ok: false,
          fatal: true,
          exitCode: 1,
          stderr: 'cannot verify file sandbox outside a git repository',
          touchedFiles: [],
        };
      }

      const res = await runCommandAsync(effectiveCommand, {
        cwd: this.target,
        timeoutMs: this.commandTimeoutMs,
        env: buildWorkflowChildEnv({
          target: this.target,
          baseEnv: process.env,
          executorKind: 'script',
          extraEnv: {
            FLOW_KIT_DAG_RUN: this.runId,
            FLOW_KIT_NODE_ID: node.id,
            FLOW_KIT_NODE_ROLE: node.role,
            FLOW_KIT_AGENT_ROLE: node.role,
          },
        }),
      });

      const afterStatus = await getGitStatusPaths(this.target);
      if (!afterStatus.ok) {
        return {
          ok: false,
          fatal: true,
          exitCode: 1,
          stdout: res.stdout,
          stderr: 'cannot verify file sandbox outside a git repository',
          touchedFiles: [],
        };
      }

      const priorClaimed = this._nodeStartClaims.get(node.id) || new Map();

      return {
        ok: res.ok,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        ...(tiaDecision ? { outputs: { tiaDecision } } : {}),
        touchedFiles: this._claimTouchedPaths(baselineStatus.paths, afterStatus.paths, priorClaimed),
      };
    }

    return {
      ok: false,
      fatal: true,
      exitCode: 1,
      stderr: `Unknown DAG node action '${node.action}' on node '${node.id}'`,
      touchedFiles: [],
    };
  }

  /**
   * 调度前：契约完整性与角色注册 fail-closed 校验
   */
  _verifyNodeContract(node) {
    const cfg = this._resolveContracts();
    if (cfg?.invalid) {
      return {
        allowed: false,
        code: 'INVALID_CONTRACTS',
        reason: 'INVALID_CONTRACTS: agent-contracts.json is not valid JSON',
      };
    }
    const roles = cfg?.roles;
    if (!roles || typeof roles !== 'object' || !Object.prototype.hasOwnProperty.call(roles, node.role)) {
      return {
        allowed: false,
        code: 'UNKNOWN_AGENT_ROLE',
        reason: `UNKNOWN_AGENT_ROLE: Agent role '${node.role}' is not registered in agent contracts`,
      };
    }
    return { allowed: true };
  }

  /**
   * 调度前：跨节点角色交接校验与防漂移守卫
   */
  _verifyPreHandoff(node) {
    // 人工审批节点作为人在回路卡点，接受任意上游 AI 角色的产出供人类评审
    if (node.action === 'human-approval') {
      return { allowed: true, handoffIds: [] };
    }

    // 若直接前驱是 human-approval 或条件跳过节点，穿透回溯最近实际执行的 AI 前驱节点，保留 AI-to-AI 边界校验
    const collectEffectivePreds = (startIds) => {
      const resolved = [];
      const seen = new Set();
      const visitedBypass = new Set();
      const stack = [...startIds];
      while (stack.length > 0) {
        const pid = stack.shift();
        const pNode = this.dag.nodeMap.get(pid);
        if (!pNode) continue;
        const pState = this.nodeStates.get(pid);
        const isCondSkipped = pState?.status === NODE_STATUS.SKIPPED && pState?.skippedByCondition === true;
        if (pNode.action === 'human-approval' || isCondSkipped) {
          if (visitedBypass.has(pid)) continue;
          visitedBypass.add(pid);
          const upIds = this.dag.predecessorsMap.get(pid) || [];
          stack.push(...upIds);
        } else if (!seen.has(pid)) {
          seen.add(pid);
          resolved.push(pid);
        }
      }
      return resolved;
    };

    const preds = collectEffectivePreds(this.dag.predecessorsMap.get(node.id) || []);
    const handoffIds = [];
    for (const predId of preds) {
      const predNode = this.dag.nodeMap.get(predId);
      if (predNode && predNode.role !== node.role) {
        const predTicket = this.tickets.get(predId);
        const artifacts = predTicket?.deliverables?.artifacts || [];
        const handoffCheck = verifyAgentHandoff(
          this.target,
          {
            fromRole: predNode.role,
            toRole: node.role,
            fromNodeId: predId,
            toNodeId: node.id,
            fromModel: predNode.model,
            toModel: node.model,
            artifacts,
          },
          this.contracts,
        );

        if (!handoffCheck.valid) {
          return {
            allowed: false,
            code: handoffCheck.code || 'HANDOFF_INVALID',
            reason: `Handoff from '${predNode.role}' (${predId}) to '${node.role}' (${node.id}) rejected: ${handoffCheck.reason}`,
          };
        }

        // 重试/续跑幂等：同一条跨角色边已签发信封时直接复用，不重复落盘与写入历史
        const existingRecord = this.roleHandoffHistory.find(
          (h) => h && h.fromNodeId === predId && h.toNodeId === node.id && h.handoffId,
        );
        if (existingRecord) {
          handoffIds.push(existingRecord.handoffId);
          continue;
        }

        // 只把 target 下真实存在的常规文件装入正式信封：
        // 既有单元测试会给出虚拟工件路径，不能被信封的哈希锁定误伤。
        const targetAbs = path.resolve(this.target);
        const targetBase = targetAbs.endsWith(path.sep) ? targetAbs : targetAbs + path.sep;
        const existingArtifacts = [];
        for (const art of artifacts) {
          const rel = typeof art === 'string' ? art : art?.path;
          if (!rel) continue;
          const abs = path.resolve(targetAbs, rel);
          if (abs === targetAbs || !abs.startsWith(targetBase)) continue;
          try {
            if (fs.statSync(abs).isFile()) existingArtifacts.push(rel);
          } catch {
            /* 不存在的工件跳过 */
          }
        }

        // 若项目已配置公证私钥，自动签名信封以满足 notary 探针验签要求
        const privKeyPath = resolvePrivateKeyPath(this.target);
        let signWithKey = null;
        if (fs.existsSync(privKeyPath)) {
          try {
            signWithKey = fs.readFileSync(privKeyPath, 'utf8');
          } catch {
            /* 私钥不可读时按未签名处理 */
          }
        }

        let envelope;
        try {
          envelope = createHandoffEnvelope({
            target: this.target,
            fromRole: predNode.role,
            toRole: node.role,
            task: `${this.runId}:${predId}->${node.id}`,
            summary: predTicket?.deliverables?.summary || `DAG handoff from ${predId} to ${node.id}`,
            artifacts: existingArtifacts,
            signWithKey,
            dagContext: {
              runId: this.runId,
              fromNodeId: predId,
              toNodeId: node.id,
              fromModel: predNode.model || null,
              toModel: node.model || null,
              gateVerdict: 'ALLOW',
            },
          });
        } catch (err) {
          if (err.code === 'CONTEXT_TAINTED') {
            return { allowed: false, code: 'CONTEXT_TAINTED', reason: err.message };
          }
          throw err;
        }

        writeHandoffFile(
          path.join(this.target, '.agents', 'handoffs', `${envelope.id}.json`),
          envelope,
        );

        this.roleHandoffHistory.push({
          fromRole: predNode.role,
          toRole: node.role,
          timestamp: new Date().toISOString(),
          fromNodeId: predId,
          toNodeId: node.id,
          handoffId: envelope.id,
        });
        handoffIds.push(envelope.id);
      }
    }
    return { allowed: true, handoffIds };
  }

  /**
   * 调度后：文件路径沙箱边界校验守卫
   */
  _enforcePostBoundary(node, touchedFiles = []) {
    if (!touchedFiles || touchedFiles.length === 0) {
      return { allowed: true };
    }

    for (const file of touchedFiles) {
      const boundaryRes = enforceAgentBoundary(this.target, {
        role: node.role,
        action: 'write',
        filePath: file,
        contracts: this.contracts,
      });

      if (!boundaryRes.allowed) {
        return {
          allowed: false,
          code: boundaryRes.code || 'BOUNDARY_VIOLATION',
          reason: `Node '${node.id}' (role: '${node.role}') violated path sandbox on '${file}': ${boundaryRes.reason}`,
        };
      }
    }
    return { allowed: true };
  }

  /**
   * 调度后：运行时动态防御后置校验（输出污点扫描 + 自动熔断 + 高危 Sink 拦截）
   */
  _enforcePostRuntimeDefense(node, execResult, touchedFiles = []) {
    const postParts = [
      execResult?.summary,
      execResult?.output,
      execResult?.stdout,
      execResult?.stderr,
      execResult?.diff,
      execResult?.deliverables?.summary,
    ].filter((v) => typeof v === 'string' && v.length > 0);
    const postText = postParts.join('\n');

    // 非 AI 的 run-script 失败输出（单元测试断言、fixture diff 等）只是失败证据：
    // 仍全量扫描，但命中注入样式时就地脱敏后再交给 retry / self-healing 提示词；
    // 不写活跃污点台账、不熔断全局熔断器，普通测试失败不应锁死整个工作区。
    // 成功的脚本与 AI 输出仍按传播污点处理（记录台账并按严重度熔断）。
    const failedScript = execResult?.ok === false && node.action === 'run-script';
    let sanitizedTaintFindings = null;

    if (postText) {
      const taintScan = scanPostOutputForTaint(postText);
      if (taintScan.hasTaint) {
        if (failedScript) {
          const redactField = (value) => (typeof value === 'string' && value
            ? redactTaintedOutput(value)
            : value);
          execResult.summary = redactField(execResult.summary);
          execResult.output = redactField(execResult.output);
          execResult.stdout = redactField(execResult.stdout);
          execResult.stderr = redactField(execResult.stderr);
          execResult.diff = redactField(execResult.diff);
          if (execResult.deliverables && typeof execResult.deliverables === 'object') {
            execResult.deliverables.summary = redactField(execResult.deliverables.summary);
          }
          execResult.taintSanitized = true;
          execResult.taintRedactedFindings = taintScan.findings.map((f) => f.id);
          sanitizedTaintFindings = taintScan.findings;
        } else {
          recordTaintEvent(this.target, {
            source: `dag-node:${node.role || node.id}`,
            taskId: `${this.runId}:${node.id}`,
            findings: taintScan.findings,
            action: 'blocked_post_output',
          });

          const config = readRuntimeDefenseConfig(this.target);
          if (taintScan.hasCritical && config.taintTracking?.autoQuarantineOnCriticalTaint !== false) {
            const names = taintScan.findings.map((f) => f.name).join(', ');
            recordCircuitFailure(this.target, {
              reason: `Critical prompt injection detected in node '${node.id}' output: ${names}`,
              forceTrip: true,
            });
            return {
              allowed: false,
              code: 'CRITICAL_TAINT_OUTPUT',
              reason: `Execution blocked & circuit breaker tripped: Critical prompt injection detected in node '${node.id}' output (${names})`,
              rejectedByRole: 'runtime-defense',
            };
          }
        }
      }
    }

    const hitSinks = (Array.isArray(touchedFiles) ? touchedFiles : []).filter((f) => isHighRiskSink(f));
    for (const sinkPath of hitSinks) {
      const sinkRes = evaluateExecutionAllowed(this.target, {
        taskId: `${this.runId}:${node.id}`,
        tool: `dag-node:${node.role || node.id}`,
        sinkPath,
      });
      if (!sinkRes.allowed) {
        return {
          allowed: false,
          code: sinkRes.decision || 'TAINTED_SINK_BLOCKED',
          reason: sinkRes.reason,
          rejectedByRole: 'runtime-defense',
        };
      }
    }

    return sanitizedTaintFindings
      ? { allowed: true, sanitized: true, findings: sanitizedTaintFindings }
      : { allowed: true };
  }

  /**
   * 检查异构审查约束（仅扫描直接前驱相同的 reviewer 兄弟）
   */
  _verifyReviewHeterogeneity(node) {
    const cfg = this._resolveContracts();
    if (cfg?.invalid) {
      return {
        allowed: false,
        code: 'INVALID_CONTRACTS',
        reason: 'INVALID_CONTRACTS: agent-contracts.json is not valid JSON',
      };
    }
    const enforceHetero = cfg.enforceHeterogeneousReview ?? true;
    if (!enforceHetero) {
      return { allowed: true };
    }

    const preds = this.dag.predecessorsMap.get(node.id) || [];
    for (const predId of preds) {
      const children = Array.from(this.dag.adjacencyList.get(predId) || []);
      const reviewSiblings = children
        .map((cid) => this.dag.nodeMap.get(cid))
        .filter((n) => n && n.role === 'reviewer' && n.id !== node.id);

      for (const sib of reviewSiblings) {
        const isDiff = isHeterogeneousModel(node.model, sib.model);
        if (!isDiff) {
          return {
            allowed: false,
            code: 'HOMOGENEOUS_REVIEW_PROHIBITED',
            reason: `Reviewer nodes '${node.id}' and '${sib.id}' use homogeneous model family '${node.model}'. Heterogeneous models required for dual review.`,
          };
        }
      }
    }
    return { allowed: true };
  }

  _expandFanOutNode(parentNode, parentState, items) {
    const total = items.length;
    const shardNodes = items.map((item, idx) => buildFanOutShardNode(parentNode, item, idx, total));
    const shardIds = shardNodes.map((s) => s.id);

    const parentIdx = this.dag.topologicalOrder.indexOf(parentNode.id);
    if (parentIdx >= 0) {
      this.dag.topologicalOrder.splice(parentIdx, 0, ...shardIds);
    } else {
      this.dag.topologicalOrder.push(...shardIds);
    }

    for (const origDep of parentNode.dependsOn || []) {
      const childrenSet = this.dag.adjacencyList.get(origDep);
      if (childrenSet) {
        for (const sid of shardIds) childrenSet.add(sid);
      }
    }

    for (const shard of shardNodes) {
      this.dag.nodes.push(shard);
      this.dag.nodeMap.set(shard.id, shard);
      this.dag.predecessorsMap.set(shard.id, [...shard.dependsOn]);
      this.dag.adjacencyList.set(shard.id, new Set([parentNode.id]));
      this.nodeStates.set(shard.id, {
        id: shard.id,
        role: shard.role,
        status: NODE_STATUS.READY,
        attempts: 0,
        startedAt: null,
        finishedAt: null,
        error: null,
        blockReason: null,
        approval: null,
        executorMeta: null,
        skippedByCondition: false,
        skipReason: null,
        conditionEval: null,
        fanOutExpanded: false,
        fanOutChildren: null,
        healed: false,
        healingPlanId: null,
        worktreePath: null,
        mergeOutcome: null,
        touchedFiles: [],
        outputs: {},
      });
    }

    parentNode.dependsOn = [...new Set([...(parentNode.dependsOn || []), ...shardIds])];
    this.dag.predecessorsMap.set(parentNode.id, [...parentNode.dependsOn]);
    parentState.fanOutExpanded = true;
    parentState.fanOutChildren = shardIds;

    this._recordTransition(parentNode.id, NODE_STATUS.PENDING, NODE_STATUS.PENDING, {
      fanOutExpanded: true,
      children: shardIds,
    });
    for (const sid of shardIds) {
      this._recordTransition(sid, NODE_STATUS.PENDING, NODE_STATUS.READY, {
        fanOutParent: parentNode.id,
      });
    }
  }

  /**
   * 调度单步推进（按拓扑序循环传播，确保条件跳过、动态 Fan-out 与失败沿链完整传递）
   */
  _step() {
    let changed = true;
    while (changed) {
      changed = false;
      const orderSnapshot = [...this.dag.topologicalOrder];
      for (const id of orderSnapshot) {
        const state = this.nodeStates.get(id);
        if (!state || state.status !== NODE_STATUS.PENDING) continue;
        const node = this.dag.nodeMap.get(id);

        const preds = this.dag.predecessorsMap.get(id) || [];
        let allSatisfied = true;
        let hasFailed = false;

        for (const predId of preds) {
          const predState = this.nodeStates.get(predId);
          const predCondSkipped = predState?.status === NODE_STATUS.SKIPPED && predState?.skippedByCondition === true;
          if (!predState || (predState.status !== NODE_STATUS.COMPLETED && !predCondSkipped)) {
            allSatisfied = false;
          }
          if (
            predState
            && (
              predState.status === NODE_STATUS.FAILED
              || predState.status === NODE_STATUS.REJECTED
              || predState.status === NODE_STATUS.BLOCKED
              || (predState.status === NODE_STATUS.SKIPPED && !predState.skippedByCondition)
            )
          ) {
            hasFailed = predState.status === NODE_STATUS.REJECTED ? 'rejected' : true;
          }
        }

        if (hasFailed) {
          state.status = NODE_STATUS.SKIPPED;
          state.skippedByCondition = false;
          this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.SKIPPED, {
            reason: hasFailed === 'rejected' ? 'Upstream approval rejected' : 'Upstream dependency failed',
          });
          changed = true;
          continue;
        }

        if (!allSatisfied) continue;

        // 1. 已展开的 Fan-out 父节点在所有分片完成后自动汇聚产出并置 COMPLETED
        if (node?.fanOut && state.fanOutExpanded) {
          const childrenIds = Array.isArray(state.fanOutChildren) ? state.fanOutChildren : [];
          const touchedSet = new Set();
          const fanOutResults = childrenIds.map((cid, index) => {
            const cNode = this.dag.nodeMap.get(cid);
            const cState = this.nodeStates.get(cid);
            for (const f of cState?.touchedFiles || []) touchedSet.add(f);
            return {
              nodeId: cid,
              index: cNode?.meta?.fanOutIndex ?? index,
              item: cNode?.meta?.fanOutItem ?? null,
              status: cState?.status || null,
              outputs: cState?.outputs || {},
              touchedFiles: cState?.touchedFiles || [],
            };
          });
          const now = new Date().toISOString();
          state.status = NODE_STATUS.COMPLETED;
          state.finishedAt = now;
          state.touchedFiles = [...touchedSet];
          state.outputs = {
            ...(state.outputs || {}),
            fanOutResults,
          };
          this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.COMPLETED, {
            fanOutAggregated: true,
            shardCount: childrenIds.length,
          });
          changed = true;
          continue;
        }

        // 2. 条件边求值（不满足条件仅跳过当前节点，不阻断下游汇聚节点）
        if (node?.when) {
          const evalRes = evaluateNodeCondition(node.when, {
            nodeStates: this.nodeStates,
            dag: this.dag,
            node,
          });
          state.conditionEval = evalRes;
          if (!evalRes.matched) {
            state.status = NODE_STATUS.SKIPPED;
            state.skippedByCondition = true;
            state.skipReason = evalRes.reason;
            state.finishedAt = new Date().toISOString();
            this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.SKIPPED, {
              skippedByCondition: true,
              reason: evalRes.reason,
            });
            changed = true;
            continue;
          }
        }

        // 3. 动态 Fan-out 展开
        if (node?.fanOut && !state.fanOutExpanded) {
          const fanRes = resolveFanOutItems(node.fanOut, this.nodeStates);
          if (!fanRes.ok) {
            state.status = NODE_STATUS.FAILED;
            state.error = `${fanRes.code}: ${fanRes.reason}`;
            state.finishedAt = new Date().toISOString();
            this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.FAILED, {
              code: fanRes.code,
              error: state.error,
            });
            changed = true;
            continue;
          }
          if (fanRes.items.length === 0) {
            state.status = NODE_STATUS.SKIPPED;
            state.skippedByCondition = true;
            state.skipReason = 'Fan-out source array is empty';
            state.outputs = { ...(state.outputs || {}), fanOutResults: [] };
            state.finishedAt = new Date().toISOString();
            this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.SKIPPED, {
              skippedByCondition: true,
              fanOutEmpty: true,
            });
            changed = true;
            continue;
          }
          this._expandFanOutNode(node, state, fanRes.items);
          changed = true;
          continue;
        }

        state.status = NODE_STATUS.READY;
        this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.READY);
        changed = true;
      }
    }
  }

  /**
   * 启动单个节点的异步执行
   */
  async _executeNode(nodeId) {
    const node = this.dag.nodeMap.get(nodeId);
    const state = this.nodeStates.get(nodeId);
    if (!node || !state || this.status !== RUN_STATUS.RUNNING) return;

    state.status = NODE_STATUS.RUNNING;
    state.startedAt = new Date().toISOString();
    state.attempts += 1;
    this.activeRunners.add(nodeId);
    this._nodeStartClaims.set(nodeId, new Map(this._claimedFiles));
    this._recordTransition(nodeId, NODE_STATUS.READY, NODE_STATUS.RUNNING, { attempt: state.attempts });

    let sandbox = null;
    let mergedSuccessfully = false;
    let mergeConflicted = false;

    try {
      // 1. 收集依赖上游已完成的工单并装配本节点专属工单
      const upstreamNodeIds = node.dependsOn || [];
      const upstreamTickets = upstreamNodeIds
        .map((upId) => this.tickets.get(upId))
        .filter(Boolean);

      const ticket = this.ticketRouter.assembleTicket({
        runId: this.runId,
        node,
        upstreamTickets,
        contracts: this._resolveContracts(),
        target: this.target,
        options: { tokenBudget: this.tokenBudget },
      });
      this.tickets.set(nodeId, ticket);
      this.ticketRouter.saveTicket(this.target, this.runId, ticket);

      // 运行时防御前置拦截：熔断器 OPEN 或高危指令污点直接阻断节点执行
      const runtimeContent = [
        node.description,
        node.command,
        ticket?.intent?.goal,
        ticket?.deliverables?.summary,
      ].filter(Boolean).join('\n') || null;
      const runtimeCheck = evaluateExecutionAllowed(this.target, {
        taskId: `${this.runId}:${nodeId}`,
        tool: `dag-node:${node.role || nodeId}`,
        content: runtimeContent,
      });
      if (!runtimeCheck.allowed) {
        state.status = NODE_STATUS.BLOCKED;
        state.blockReason = runtimeCheck.reason;
        state.finishedAt = new Date().toISOString();
        ticket.status = TICKET_STATUS.REJECTED;
        ticket.rejection = {
          rejectedByRole: 'runtime-defense',
          rejectedByNode: nodeId,
          reason: runtimeCheck.reason,
          defectFingerprints: [runtimeCheck.decision || 'RUNTIME_DEFENSE_BLOCKED'],
          timestamp: new Date().toISOString(),
        };
        ticket.updatedAt = new Date().toISOString();
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
          code: runtimeCheck.decision || 'RUNTIME_DEFENSE_BLOCKED',
          reason: runtimeCheck.reason,
        });
        return;
      }

      const contractCheck = this._verifyNodeContract(node);
      if (!contractCheck.allowed) {
        state.status = NODE_STATUS.BLOCKED;
        state.blockReason = contractCheck.reason;
        state.finishedAt = new Date().toISOString();
        ticket.status = TICKET_STATUS.REJECTED;
        ticket.rejection = {
          rejectedByRole: 'system',
          rejectedByNode: nodeId,
          reason: contractCheck.reason,
          defectFingerprints: [contractCheck.code || 'CONTRACT_INVALID'],
          timestamp: new Date().toISOString(),
        };
        ticket.updatedAt = new Date().toISOString();
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
          code: contractCheck.code,
          reason: contractCheck.reason,
        });
        return;
      }

      if (node.role === 'reviewer') {
        const heteroCheck = this._verifyReviewHeterogeneity(node);
        if (!heteroCheck.allowed) {
          state.status = NODE_STATUS.BLOCKED;
          state.blockReason = heteroCheck.reason;
          state.finishedAt = new Date().toISOString();
          ticket.status = TICKET_STATUS.REJECTED;
          ticket.rejection = {
            rejectedByRole: 'gateway',
            rejectedByNode: nodeId,
            reason: heteroCheck.reason,
            defectFingerprints: [heteroCheck.code || 'HOMOGENEOUS_REVIEW_PROHIBITED'],
            timestamp: new Date().toISOString(),
          };
          ticket.updatedAt = new Date().toISOString();
          this.ticketRouter.saveTicket(this.target, this.runId, ticket);
          this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
            code: heteroCheck.code,
            reason: heteroCheck.reason,
          });
          return;
        }
      }

      const handoffCheck = this._verifyPreHandoff(node);
      if (!handoffCheck.allowed) {
        state.status = NODE_STATUS.BLOCKED;
        state.blockReason = handoffCheck.reason;
        state.finishedAt = new Date().toISOString();
        ticket.status = TICKET_STATUS.REJECTED;
        ticket.rejection = {
          rejectedByRole: 'gateway',
          rejectedByNode: nodeId,
          reason: handoffCheck.reason,
          defectFingerprints: [handoffCheck.code || 'HANDOFF_INVALID'],
          timestamp: new Date().toISOString(),
        };
        ticket.updatedAt = new Date().toISOString();
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
          code: handoffCheck.code,
          reason: handoffCheck.reason,
        });
        return;
      }

      if (Array.isArray(handoffCheck.handoffIds) && handoffCheck.handoffIds.length > 0) {
        ticket.handoffRefs = handoffCheck.handoffIds;
        ticket.updatedAt = new Date().toISOString();
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);
      }

      if (this._shouldIsolateNode(node) && this.worktreeManager && this.worktreeBaseCommit) {
        sandbox = await this.worktreeManager.provision({
          runId: this.runId,
          nodeId,
          baseCommit: this.worktreeBaseCommit,
        });
        state.worktreePath = sandbox.worktreePath;
      }

      const execCtx = {
        ticket,
        runId: this.runId,
        target: this.target,
        cwd: sandbox ? sandbox.worktreePath : this.target,
        worktree: sandbox ? { path: sandbox.worktreePath, baseCommit: this.worktreeBaseCommit } : null,
        attempts: state.attempts,
        budgetDegraded: Boolean(this.budgetState?.degraded),
      };
      const nodeExecStartMs = Date.now();
      // 人工审批节点始终由引擎内核确定性挂起，不允许任何自定义 executor 旁路自动放行
      const execResult = node.action === 'human-approval'
        ? await this._defaultExecutor(node, execCtx)
        : await this.executor(node, execCtx);
      recordNodeBudgetUsage(this.budgetState, nodeId, {
        durationMs: Date.now() - nodeExecStartMs,
        usage: execResult?.usage || null,
      });

      if (this.status === RUN_STATUS.ABORTED) {
        return;
      }

      if (execResult?.executorMeta) {
        state.executorMeta = execResult.executorMeta;
      }

      if (execResult.awaitingApproval) {
        const requestedAt = new Date().toISOString();
        const req = execResult.approvalRequest || {};
        state.status = NODE_STATUS.AWAITING_APPROVAL;
        state.approval = {
          status: 'pending',
          prompt: req.prompt || node.approval?.prompt || node.description || node.title,
          requiredApprover: req.requiredApprover || node.approval?.requiredApprover || null,
          artifacts: Array.isArray(req.artifacts) ? [...req.artifacts] : (node.approval?.artifacts || []),
          requestedAt,
          approver: null,
          comment: null,
          decidedAt: null,
        };
        this.status = RUN_STATUS.SUSPENDED;
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.AWAITING_APPROVAL, {
          awaitingApproval: true,
          prompt: state.approval.prompt,
          requiredApprover: state.approval.requiredApprover,
        });
        return;
      }

      if (execResult.suspended) {
        this.status = RUN_STATUS.SUSPENDED;
        state.status = NODE_STATUS.READY;
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.READY, {
          suspended: true,
          reason: execResult.reason,
        });
        return;
      }

      let capturedChanges = null;
      if (sandbox && this.worktreeManager) {
        capturedChanges = await this.worktreeManager.captureChanges({
          worktreePath: sandbox.worktreePath,
          baseCommit: this.worktreeBaseCommit,
        });
      }

      const engineHandoffPaths = new Set(
        (handoffCheck.handoffIds || []).map((id) => `.agents/handoffs/${id}.json`),
      );
      const rawTouched = capturedChanges && capturedChanges.touchedFiles.length > 0
        ? capturedChanges.touchedFiles
        : (execResult.touchedFiles || []);
      const touched = engineHandoffPaths.size > 0
        ? rawTouched.filter((f) => !engineHandoffPaths.has(String(f).replace(/\\/g, '/')))
        : rawTouched;
      state.touchedFiles = touched;
      if (touched.length > 0) {
        const boundaryCheck = this._enforcePostBoundary(node, touched);
        if (!boundaryCheck.allowed) {
          recordCircuitFailure(this.target, {
            reason: boundaryCheck.reason,
            details: { runId: this.runId, nodeId, role: node.role, touchedFiles: touched },
          });
          state.status = NODE_STATUS.BLOCKED;
          state.blockReason = boundaryCheck.reason;
          state.finishedAt = new Date().toISOString();
          ticket.status = TICKET_STATUS.REJECTED;
          ticket.rejection = {
            rejectedByRole: 'gateway',
            rejectedByNode: nodeId,
            reason: boundaryCheck.reason,
            defectFingerprints: [boundaryCheck.code || 'PATH_BOUNDARY_VIOLATION'],
            timestamp: new Date().toISOString(),
          };
          ticket.updatedAt = new Date().toISOString();
          this.ticketRouter.saveTicket(this.target, this.runId, ticket);
          this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
            code: boundaryCheck.code,
            reason: boundaryCheck.reason,
          });
          return;
        }
      }

      const postRuntime = this._enforcePostRuntimeDefense(node, execResult, touched);
      if (!postRuntime.allowed) {
        state.status = NODE_STATUS.BLOCKED;
        state.blockReason = postRuntime.reason;
        state.finishedAt = new Date().toISOString();
        ticket.status = TICKET_STATUS.REJECTED;
        ticket.rejection = {
          rejectedByRole: postRuntime.rejectedByRole || 'runtime-defense',
          rejectedByNode: nodeId,
          reason: postRuntime.reason,
          defectFingerprints: [postRuntime.code || 'RUNTIME_DEFENSE_BLOCKED'],
          timestamp: new Date().toISOString(),
        };
        ticket.updatedAt = new Date().toISOString();
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
          code: postRuntime.code,
          reason: postRuntime.reason,
        });
        return;
      }

      if (postRuntime.sanitized) {
        // 失败脚本的注入片段已在进入 retry / self-healing 前脱敏；留下可审计标记但不产生活跃污点。
        state.taintSanitized = true;
        state.taintRedactedFindings = postRuntime.findings.map((f) => f.id);
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.RUNNING, {
          taintSanitized: true,
          findings: state.taintRedactedFindings,
        });
      }

      if (execResult.rejected) {
        this.ticketRouter.rejectTicket(ticket, execResult.rejection || {});
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);

        const maxAttempts = node.retry?.maxAttempts || 0;
        if (!execResult.fatal && state.attempts < maxAttempts) {
          const backoffMs = node.retry?.backoffMs ?? 500;
          if (backoffMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
          }
          if (this.status === RUN_STATUS.ABORTED) {
            return;
          }
          state.status = NODE_STATUS.READY;
          this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.READY, {
            rejected: true,
            attempts: state.attempts,
            rejection: ticket.rejection,
          });
          return;
        }

        if (this.selfHeal.enabled) {
          const healOutcome = await this._attemptSelfHealing(node, state, ticket, {
            stdout: execResult.stdout,
            stderr: execResult.stderr,
            rejectReasons: ticket.rejection?.reason ? [ticket.rejection.reason] : [],
            diff: execResult.diff,
            sandbox,
          });
          if (healOutcome === true || healOutcome?.healed) {
            if (healOutcome?.merged) mergedSuccessfully = true;
            return;
          }
          if (healOutcome?.blocked) {
            if (healOutcome?.mergeConflicted) mergeConflicted = true;
            return;
          }
        }

        state.status = NODE_STATUS.FAILED;
        state.error = ticket.rejection?.reason || 'Ticket rejected by downstream';
        state.finishedAt = new Date().toISOString();
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.FAILED, {
          rejected: true,
          rejection: ticket.rejection,
        });
        return;
      }

      if (!execResult.ok) {
        // 保留执行器返回的错误码（如 BAD_GATE_USAGE），CLI 需要据此映射退出码 2。
        const failureCode = typeof execResult.code === 'string' && execResult.code ? execResult.code : null;
        const failureText = execResult.stderr || execResult.stdout || 'Execution failed';
        const failureError = failureCode && !failureText.includes(failureCode)
          ? `${failureCode}: ${failureText}`
          : failureText;

        ticket.status = TICKET_STATUS.REJECTED;
        ticket.rejection = {
          rejectedByRole: 'system',
          rejectedByNode: nodeId,
          reason: failureText,
          defectFingerprints: failureCode ? [failureCode, 'EXECUTION_FAILURE'] : ['EXECUTION_FAILURE'],
          timestamp: new Date().toISOString(),
        };
        ticket.updatedAt = new Date().toISOString();
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);

        const maxAttempts = node.retry?.maxAttempts || 0;
        if (!execResult.fatal && state.attempts < maxAttempts) {
          const backoffMs = node.retry?.backoffMs ?? 500;
          if (backoffMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
          }
          if (this.status === RUN_STATUS.ABORTED) {
            return;
          }
          state.status = NODE_STATUS.READY;
          this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.READY, {
            retryWait: true,
            attempts: state.attempts,
            maxAttempts,
          });
          return;
        }

        if (this.selfHeal.enabled) {
          const healOutcome = await this._attemptSelfHealing(node, state, ticket, {
            stdout: execResult.stdout,
            stderr: execResult.stderr,
            rejectReasons: ticket.rejection?.reason ? [ticket.rejection.reason] : [],
            diff: execResult.diff,
            sandbox,
          });
          if (healOutcome === true || healOutcome?.healed) {
            if (healOutcome?.merged) mergedSuccessfully = true;
            return;
          }
          if (healOutcome?.blocked) {
            if (healOutcome?.mergeConflicted) mergeConflicted = true;
            return;
          }
        }

        state.status = NODE_STATUS.FAILED;
        state.error = failureError;
        state.finishedAt = new Date().toISOString();
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.FAILED, {
          error: state.error,
          ...(failureCode ? { code: failureCode } : {}),
        });
        return;
      }

      let mergeOutcome = null;
      if (sandbox && this.mergeArbiter) {
        const mergeResult = await this.mergeArbiter.enqueueMerge({
          nodeId,
          role: node.role,
          worktreePath: sandbox.worktreePath,
          changes: capturedChanges || { added: [], modified: [], deleted: [], touchedFiles: [] },
        });
        mergeOutcome = mergeResult.outcome;
        state.mergeOutcome = mergeOutcome;
        if (!mergeResult.ok) {
          let semanticResolved = false;
          if (
            this.isolation.strategy === MERGE_STRATEGY.RESOLVER
            && Array.isArray(mergeResult.conflicts)
            && mergeResult.conflicts.length > 0
            && mergeResult.conflicts.every((c) => c?.type === 'content_conflict')
          ) {
            const resolverNode = {
              id: `${nodeId}__resolve`,
              role: node.role,
              title: `Resolve merge conflict for ${nodeId}`,
              action: 'resolve-conflict',
              command: null,
              model: node.model || null,
              executor: node.executor || null,
              dependsOn: [],
              meta: {
                conflictResolver: true,
                sourceNodeId: nodeId,
                conflicts: mergeResult.conflicts,
              },
            };
            try {
              const resolveRes = await this.executor(resolverNode, {
                ...execCtx,
                conflicts: mergeResult.conflicts,
              });
              const resolvedMap = resolveRes?.ok ? resolveRes?.outputs?.resolvedFiles : null;
              if (resolvedMap && typeof resolvedMap === 'object' && !Array.isArray(resolvedMap)) {
                const boundaryCheck = this._enforcePostBoundary(node, Object.keys(resolvedMap));
                if (boundaryCheck.allowed) {
                  const applied = this.mergeArbiter.applyResolvedFiles({
                    nodeId,
                    role: node.role,
                    worktreePath: sandbox.worktreePath,
                    resolvedFilesMap: resolvedMap,
                    conflicts: mergeResult.conflicts,
                  });
                  if (applied.ok) {
                    mergeOutcome = applied.outcome;
                    state.mergeOutcome = mergeOutcome;
                    mergedSuccessfully = true;
                    semanticResolved = true;
                  }
                }
              }
            } catch {
              // 消解异常回退至标准冲突阻断（fail-closed）
            }
          }

          if (!semanticResolved) {
            mergeConflicted = true;
            state.status = NODE_STATUS.BLOCKED;
            state.blockReason = mergeResult.reason;
            state.finishedAt = new Date().toISOString();
            ticket.status = TICKET_STATUS.REJECTED;
            ticket.rejection = {
              rejectedByRole: 'arbiter',
              rejectedByNode: nodeId,
              reason: mergeResult.reason,
              defectFingerprints: [mergeResult.code || 'WORKTREE_MERGE_CONFLICT'],
              conflicts: mergeResult.conflicts || [],
              timestamp: new Date().toISOString(),
            };
            ticket.updatedAt = new Date().toISOString();
            this.ticketRouter.saveTicket(this.target, this.runId, ticket);
            this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
              code: mergeResult.code || 'WORKTREE_MERGE_CONFLICT',
              reason: mergeResult.reason,
              conflicts: mergeResult.conflicts || [],
            });
            return;
          }
        } else {
          mergedSuccessfully = true;
        }
      }

      state.status = NODE_STATUS.COMPLETED;
      state.finishedAt = new Date().toISOString();
      state.outputs = {
        ...(execResult.outputs || {}),
        ...(Array.isArray(execResult.principleReceipts) && execResult.principleReceipts.length > 0
          ? { principleReceipts: execResult.principleReceipts }
          : {}),
        ...(execResult.receiptMetrics ? { receiptMetrics: execResult.receiptMetrics } : {}),
      };
      ticket.status = TICKET_STATUS.COMPLETED;
      ticket.deliverables = {
        summary: execResult.summary || execResult.deliverables?.summary || `Executed ${node.id} successfully`,
        artifacts: execResult.artifacts || execResult.deliverables?.artifacts || [],
        evidence: execResult.evidence || execResult.deliverables?.evidence || { testsPassed: true },
        touchedFiles: state.touchedFiles || [],
        diff: execResult.diff || execResult.deliverables?.diff || null,
        ...(Array.isArray(execResult.principleReceipts) && execResult.principleReceipts.length > 0
          ? { principleReceipts: execResult.principleReceipts }
          : {}),
        ...(execResult.receiptMetrics ? { receiptMetrics: execResult.receiptMetrics } : {}),
      };
      ticket.updatedAt = new Date().toISOString();
      this.ticketRouter.saveTicket(this.target, this.runId, ticket);
      this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.COMPLETED, {
        ticketId: ticket.ticketId,
        ...(mergeOutcome ? { mergeOutcome } : {}),
      });
    } catch (err) {
      if (this.status === RUN_STATUS.ABORTED) {
        return;
      }
      if (this.tickets.has(nodeId)) {
        const ticket = this.tickets.get(nodeId);
        ticket.status = TICKET_STATUS.REJECTED;
        ticket.rejection = {
          rejectedByRole: 'system',
          rejectedByNode: nodeId,
          reason: err.message,
          defectFingerprints: ['UNEXPECTED_ERROR'],
          timestamp: new Date().toISOString(),
        };
        ticket.updatedAt = new Date().toISOString();
        this.ticketRouter.saveTicket(this.target, this.runId, ticket);
      }
      if (this.selfHeal.enabled) {
        const ticket = this.tickets.get(nodeId);
        const healOutcome = await this._attemptSelfHealing(node, state, ticket, {
          error: err,
          sandbox,
        });
        if (healOutcome === true || healOutcome?.healed) {
          if (healOutcome?.merged) mergedSuccessfully = true;
          return;
        }
        if (healOutcome?.blocked) {
          if (healOutcome?.mergeConflicted) mergeConflicted = true;
          return;
        }
      }
      state.status = NODE_STATUS.FAILED;
      state.error = err.message;
      state.finishedAt = new Date().toISOString();
      this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.FAILED, { error: err.message });
    } finally {
      if (sandbox && this.worktreeManager) {
        const policy = this.isolation.cleanup;
        try {
          if (policy === CLEANUP_POLICY.ALWAYS) {
            await this.worktreeManager.teardown({
              runId: this.runId,
              nodeId,
              worktreePath: sandbox.worktreePath,
              status: mergedSuccessfully ? 'merged' : (mergeConflicted ? 'conflicted' : 'removed'),
            });
          } else if (policy === CLEANUP_POLICY.ON_SUCCESS) {
            if (mergedSuccessfully) {
              await this.worktreeManager.teardown({
                runId: this.runId,
                nodeId,
                worktreePath: sandbox.worktreePath,
                status: 'merged',
              });
            } else {
              this.worktreeManager.markSandboxStatus({
                runId: this.runId,
                nodeId,
                status: mergeConflicted ? 'conflicted' : 'retained',
              });
            }
          } else {
            this.worktreeManager.markSandboxStatus({
              runId: this.runId,
              nodeId,
              status: mergeConflicted ? 'conflicted' : 'retained',
            });
          }
        } catch {
          // 清理失败不覆盖主流程状态
        }
      }
      this._nodeStartClaims.delete(nodeId);
      this.activeRunners.delete(nodeId);
    }
  }

  /**
   * 尝试对失败的节点执行自动化诊断与动态重规划自愈
   */
  async _attemptSelfHealing(node, state, ticket, errorContext = {}) {
    return attemptSelfHealing(this, node, state, ticket, errorContext);
  }

  getSelfHealingRecords() {
    if (this.healingRecords && this.healingRecords.length > 0) return this.healingRecords;
    return readSelfHealingRecords(this.target, this.runId);
  }

  getSelfHealingSummary() {
    return {
      enabled: Boolean(this.selfHeal?.enabled),
      guard: this.healingGuard.getSummary(),
      records: this.getSelfHealingRecords(),
    };
  }

  /**
   * 轮询磁盘快照，采纳其他进程通过 abortDagRun 写入的跨进程中止
   * （mtime 快查过滤自身写盘；读失败静默跳过本轮，不打扰主循环）
   */
  _pollExternalAbort() {
    if (this.status !== RUN_STATUS.RUNNING) return false;
    try {
      const stat = fs.statSync(this.runFile);
      if (this._lastPersistMtimeMs != null && !(stat.mtimeMs > this._lastPersistMtimeMs)) {
        return false;
      }
      const disk = JSON.parse(fs.readFileSync(this.runFile, 'utf8'));
      if (!disk || disk.status !== RUN_STATUS.ABORTED) return false;

      const now = new Date().toISOString();
      const diskNodes = disk.nodes && typeof disk.nodes === 'object' ? Object.values(disk.nodes) : [];
      const reason = diskNodes.find((n) => n && n.error)?.error || 'Aborted externally via run snapshot';
      // 文件 history 若比内存长（其他进程追加过），先采纳再补自己的一条，保证不重不漏
      if (Array.isArray(disk.history) && disk.history.length > this.history.length) {
        this.history = disk.history;
      }
      this.status = RUN_STATUS.ABORTED;
      this.finishedAt = now;
      this.updatedAt = now;
      applyAbortToNodes(this.nodeStates.values(), reason);
      this.history.push({
        timestamp: now,
        nodeId: null,
        from: RUN_STATUS.RUNNING,
        to: RUN_STATUS.ABORTED,
        externalAbort: true,
        reason,
      });
      this._persist();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 运行整个 DAG 流水线直至达到终态或挂起
   */
  async run() {
    this.status = RUN_STATUS.RUNNING;
    this.startedAt = this.startedAt || new Date().toISOString();
    this.updatedAt = new Date().toISOString();

    if (this.isolation.enabled) {
      this.worktreeManager = new WorktreeSandboxManager({
        target: this.target,
        runId: this.runId,
      });
      try {
        const pre = await this.worktreeManager.preflight({
          allowDirty: this.isolation.allowDirty,
        });
        this.worktreeBaseCommit = pre.baseCommit;
        this.worktreeWarnings = pre.warnings;
        this.mergeArbiter = new MergeArbiter({
          target: this.target,
          runId: this.runId,
          baseCommit: this.worktreeBaseCommit,
          strategy: this.isolation.strategy,
        });
      } catch (err) {
        this.status = RUN_STATUS.FAILED;
        this.finishedAt = new Date().toISOString();
        this._persist();
        throw err;
      }
    }

    this._persist();
    this._gitBaseline = await getGitStatusPaths(this.target);
    this._claimedFiles = new Map();
    this._nodeStartClaims = new Map();

    let abortPollTicks = 0;
    while (this.status === RUN_STATUS.RUNNING) {
      this._step();

      const budgetEval = evaluateBudget(this.budgetConfig, this.budgetState, { startedAt: this.startedAt });
      if (budgetEval.exceeded) {
        this.budgetState.exceeded = true;
        this.budgetState.exceededReasons = budgetEval.reasons;
        this.status = RUN_STATUS.SUSPENDED;
        this._recordTransition(null, RUN_STATUS.RUNNING, RUN_STATUS.SUSPENDED, {
          code: 'BUDGET_EXCEEDED',
          reasons: budgetEval.reasons,
          budget: budgetEval,
        });
        break;
      }
      if (budgetEval.shouldDegrade && !this.budgetState.degraded) {
        this.budgetState.degraded = true;
        this._recordTransition(null, RUN_STATUS.RUNNING, RUN_STATUS.RUNNING, {
          budgetDegraded: true,
          maxRatio: budgetEval.maxRatio,
        });
      }

      const readyNodes = [];
      for (const [id, state] of this.nodeStates.entries()) {
        if (state.status === NODE_STATUS.READY) {
          readyNodes.push(id);
        }
      }

      const availableSlots = Math.max(0, this.maxConcurrency - this.activeRunners.size);
      const toDispatch = [];
      const runningIds = [...this.activeRunners];
      for (const candidateId of readyNodes) {
        if (toDispatch.length >= availableSlots) break;
        const candScope = this.dag.nodeMap.get(candidateId)?.writeScope;
        let blockedBy = null;
        if (Array.isArray(candScope) && candScope.length > 0) {
          for (const activeId of [...runningIds, ...toDispatch]) {
            const activeScope = this.dag.nodeMap.get(activeId)?.writeScope;
            if (scopesMayOverlap(candScope, activeScope)) {
              blockedBy = activeId;
              break;
            }
          }
        }
        if (blockedBy) {
          const pairKey = `${candidateId}<-${blockedBy}`;
          if (!this._deferredScopePairs.has(pairKey)) {
            this._deferredScopePairs.add(pairKey);
            this._recordTransition(candidateId, NODE_STATUS.READY, NODE_STATUS.READY, {
              writeScopeSerialized: true,
              blockedBy,
            });
          }
          continue;
        }
        toDispatch.push(candidateId);
      }

      for (const nodeId of toDispatch) {
        if (this.status !== RUN_STATUS.RUNNING) break;
        const p = this._executeNode(nodeId).finally(() => {
          this.inFlight.delete(nodeId);
        });
        this.inFlight.set(nodeId, p);
      }

      if (this.status !== RUN_STATUS.RUNNING) {
        break;
      }

      if (this.activeRunners.size === 0 && readyNodes.length === 0) {
        let hasRejected = false;
        let hasFailedOrBlocked = false;
        let hasAwaitingApproval = false;
        let allTerminal = true;

        for (const state of this.nodeStates.values()) {
          if (state.status === NODE_STATUS.REJECTED) {
            hasRejected = true;
          }
          if (state.status === NODE_STATUS.FAILED || state.status === NODE_STATUS.BLOCKED) {
            hasFailedOrBlocked = true;
          }
          if (state.status === NODE_STATUS.AWAITING_APPROVAL) {
            hasAwaitingApproval = true;
          }
          if (state.status === NODE_STATUS.PENDING || state.status === NODE_STATUS.READY || state.status === NODE_STATUS.RUNNING) {
            allTerminal = false;
          }
        }

        if (hasAwaitingApproval) {
          this.status = RUN_STATUS.SUSPENDED;
        } else if (hasRejected) {
          this.status = RUN_STATUS.REJECTED;
          this.finishedAt = new Date().toISOString();
        } else {
          this.status = allTerminal && !hasFailedOrBlocked ? RUN_STATUS.COMPLETED : RUN_STATUS.FAILED;
          this.finishedAt = new Date().toISOString();
        }
        this._persist();
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));

      abortPollTicks += 1;
      // 每 25 个 20ms 轮询（约 500ms）做一次外部中止快查
      if (abortPollTicks >= 25) {
        abortPollTicks = 0;
        if (this._pollExternalAbort()) break;
      }
    }

    if (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
      this._persist();
    }

    return {
      runId: this.runId,
      status: this.status,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      nodes: Object.fromEntries(this.nodeStates.entries()),
      isolation: this.getIsolationSummary(),
      budget: {
        config: this.budgetConfig,
        state: this.budgetState,
      },
      writeScopeConflicts: this.writeScopeConflicts,
      history: this.history,
      persistError: this.persistError,
    };
  }

  /**
   * 列出当前处于等待人工审批状态的节点列表
   */
  getPendingApprovals() {
    const pending = [];
    for (const [nodeId, state] of this.nodeStates.entries()) {
      if (state?.status === NODE_STATUS.AWAITING_APPROVAL) {
        const node = this.dag.nodeMap.get(nodeId);
        pending.push({
          nodeId,
          title: node?.title || nodeId,
          role: state.role,
          approval: state.approval || null,
        });
      }
    }
    return pending;
  }

  _requireAwaitingApprovalNode(nodeId) {
    const state = this.nodeStates.get(nodeId);
    if (!state) {
      const err = new Error(`Node '${nodeId}' not found in DAG run '${this.runId}'`);
      err.code = 'BAD_ARGS';
      throw err;
    }
    if (state.status !== NODE_STATUS.AWAITING_APPROVAL) {
      const err = new Error(`Node '${nodeId}' is in status '${state.status}', not '${NODE_STATUS.AWAITING_APPROVAL}'`);
      err.code = 'BAD_ARGS';
      throw err;
    }
    return { node: this.dag.nodeMap.get(nodeId), state };
  }

  /**
   * 批准处于 AWAITING_APPROVAL 状态的节点
   */
  approveNode(nodeId, { approver = null, comment = null } = {}) {
    const { node, state } = this._requireAwaitingApprovalNode(nodeId);
    const requiredApprover = state.approval?.requiredApprover || node?.approval?.requiredApprover || null;
    const trimmedApprover = approver ? String(approver).trim() : null;
    if (requiredApprover) {
      if (!trimmedApprover) {
        const err = new Error(`Node '${nodeId}' requires explicit --approver '${requiredApprover}'`);
        err.code = 'BAD_ARGS';
        throw err;
      }
      if (trimmedApprover !== requiredApprover) {
        const err = new Error(`Node '${nodeId}' requires approver '${requiredApprover}', got '${trimmedApprover}'`);
        err.code = 'BAD_ARGS';
        throw err;
      }
    }

    const now = new Date().toISOString();
    const resolvedApprover = trimmedApprover || 'user';
    const resolvedComment = comment ? String(comment).trim() : null;
    state.approval = {
      ...(state.approval || {}),
      status: 'approved',
      approver: resolvedApprover,
      comment: resolvedComment,
      decidedAt: now,
    };
    state.status = NODE_STATUS.COMPLETED;
    state.finishedAt = now;
    state.outputs = {
      ...(state.outputs || {}),
      approval: state.approval,
    };

    const ticket = this.tickets.get(nodeId);
    if (ticket) {
      ticket.status = TICKET_STATUS.COMPLETED;
      ticket.deliverables = {
        summary: resolvedComment
          ? `Approved by ${resolvedApprover}: ${resolvedComment}`
          : `Approved by ${resolvedApprover}`,
        artifacts: state.approval.artifacts || [],
        evidence: { approval: state.approval },
        touchedFiles: [],
        diff: null,
      };
      ticket.updatedAt = now;
      this.ticketRouter.saveTicket(this.target, this.runId, ticket);
    }

    this._recordTransition(nodeId, NODE_STATUS.AWAITING_APPROVAL, NODE_STATUS.COMPLETED, {
      decision: 'approved',
      approver: resolvedApprover,
      ...(resolvedComment ? { comment: resolvedComment } : {}),
    });

    return {
      runId: this.runId,
      nodeId,
      decision: 'approved',
      approval: state.approval,
    };
  }

  /**
   * 驳回处于 AWAITING_APPROVAL 状态的节点，阻断下游并将流水线置为 REJECTED 终态
   */
  rejectNode(nodeId, { approver = null, comment = null } = {}) {
    const { state } = this._requireAwaitingApprovalNode(nodeId);
    const now = new Date().toISOString();
    const resolvedApprover = approver ? String(approver).trim() : 'user';
    const resolvedComment = comment ? String(comment).trim() : null;
    state.approval = {
      ...(state.approval || {}),
      status: 'rejected',
      approver: resolvedApprover,
      comment: resolvedComment,
      decidedAt: now,
    };
    state.status = NODE_STATUS.REJECTED;
    state.error = resolvedComment
      ? `HUMAN_APPROVAL_REJECTED: ${resolvedComment}`
      : 'HUMAN_APPROVAL_REJECTED: Rejected by human approval';
    state.finishedAt = now;
    state.outputs = {
      ...(state.outputs || {}),
      approval: state.approval,
    };

    const ticket = this.tickets.get(nodeId);
    if (ticket) {
      ticket.status = TICKET_STATUS.REJECTED;
      ticket.rejection = {
        rejectedByRole: 'human-approval',
        rejectedByNode: nodeId,
        reason: state.error,
        defectFingerprints: ['HUMAN_APPROVAL_REJECTED'],
        timestamp: now,
      };
      ticket.updatedAt = now;
      this.ticketRouter.saveTicket(this.target, this.runId, ticket);
    }

    this._step();
    this.status = RUN_STATUS.REJECTED;
    this.finishedAt = now;
    this._recordTransition(nodeId, NODE_STATUS.AWAITING_APPROVAL, NODE_STATUS.REJECTED, {
      code: 'HUMAN_APPROVAL_REJECTED',
      decision: 'rejected',
      approver: resolvedApprover,
      ...(resolvedComment ? { comment: resolvedComment } : {}),
    });

    return {
      runId: this.runId,
      nodeId,
      status: this.status,
      decision: 'rejected',
      approval: state.approval,
    };
  }

  /**
   * 断点恢复执行（Resume）
   */
  async resume(opts = {}) {
    if (this.status === RUN_STATUS.COMPLETED) {
      return {
        runId: this.runId,
        status: this.status,
        message: 'Pipeline already completed',
        persistError: this.persistError,
      };
    }

    if (this.status === RUN_STATUS.REJECTED) {
      return {
        runId: this.runId,
        status: this.status,
        message: 'Pipeline was rejected by human approval and cannot be resumed',
        nodes: Object.fromEntries(this.nodeStates.entries()),
        isolation: this.getIsolationSummary(),
        history: this.history,
        persistError: this.persistError,
      };
    }

    const approval = opts?.approval && typeof opts.approval === 'object' ? opts.approval : null;
    if (approval && approval.decision) {
      const pending = this.getPendingApprovals();
      let targetNodeId = approval.nodeId ? String(approval.nodeId).trim() : null;
      if (!targetNodeId) {
        if (pending.length === 1) {
          targetNodeId = pending[0].nodeId;
        } else if (pending.length === 0) {
          const err = new Error(`DAG run '${this.runId}' has no node awaiting human approval`);
          err.code = 'BAD_ARGS';
          throw err;
        } else {
          const err = new Error(`DAG run '${this.runId}' has multiple nodes awaiting approval (${pending.map((p) => p.nodeId).join(', ')}); specify --node <id>`);
          err.code = 'BAD_ARGS';
          throw err;
        }
      }

      if (approval.decision === 'approve') {
        this.approveNode(targetNodeId, { approver: approval.approver, comment: approval.comment });
      } else if (approval.decision === 'reject') {
        this.rejectNode(targetNodeId, { approver: approval.approver, comment: approval.comment });
        return {
          runId: this.runId,
          status: this.status,
          startedAt: this.startedAt,
          finishedAt: this.finishedAt,
          nodes: Object.fromEntries(this.nodeStates.entries()),
          isolation: this.getIsolationSummary(),
          history: this.history,
          persistError: this.persistError,
        };
      } else {
        const err = new Error(`Invalid approval decision '${approval.decision}' (expected: approve | reject)`);
        err.code = 'BAD_ARGS';
        throw err;
      }
    }

    const remainingPending = this.getPendingApprovals();
    if (remainingPending.length > 0) {
      this.status = RUN_STATUS.SUSPENDED;
      this._persist();
      return {
        runId: this.runId,
        status: this.status,
        pendingApprovals: remainingPending,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        nodes: Object.fromEntries(this.nodeStates.entries()),
        isolation: this.getIsolationSummary(),
        history: this.history,
        persistError: this.persistError,
      };
    }

    for (const state of this.nodeStates.values()) {
      if (
        state.status === NODE_STATUS.RUNNING
        || state.status === NODE_STATUS.FAILED
        || state.status === NODE_STATUS.BLOCKED
      ) {
        state.status = NODE_STATUS.PENDING;
        state.error = null;
        state.blockReason = null;
      } else if (state.status === NODE_STATUS.SKIPPED && !state.skippedByCondition) {
        state.status = NODE_STATUS.PENDING;
        state.error = null;
      }
    }

    if (opts?.budgetOverride && typeof opts.budgetOverride === 'object') {
      const mergedBudget = { ...(this.budgetConfig || {}), ...opts.budgetOverride };
      this.budgetConfig = normalizeBudgetConfig(mergedBudget);
      this.budgetState.exceeded = false;
      this.budgetState.exceededReasons = [];
    }

    const budgetCheck = evaluateBudget(this.budgetConfig, this.budgetState, { startedAt: this.startedAt });
    if (budgetCheck.exceeded) {
      this.budgetState.exceeded = true;
      this.budgetState.exceededReasons = budgetCheck.reasons;
      this.status = RUN_STATUS.SUSPENDED;
      this._persist();
      return {
        runId: this.runId,
        status: this.status,
        budgetExceeded: budgetCheck,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        nodes: Object.fromEntries(this.nodeStates.entries()),
        isolation: this.getIsolationSummary(),
        budget: {
          config: this.budgetConfig,
          state: this.budgetState,
        },
        history: this.history,
        persistError: this.persistError,
      };
    }

    this.status = RUN_STATUS.RUNNING;
    this.finishedAt = null;
    return this.run();
  }

  /**
   * 手动终止流水线（Abort）
   */
  abort(reason = 'Aborted by user') {
    const finalReason = reason || 'Aborted by user';
    const now = new Date().toISOString();
    this.status = RUN_STATUS.ABORTED;
    this.finishedAt = now;
    this.updatedAt = now;
    applyAbortToNodes(this.nodeStates.values(), finalReason);
    this._persist();
    return { runId: this.runId, status: this.status, reason: finalReason };
  }

  /**
   * 获取指定节点的工单对象
   */
  getTicket(nodeId) {
    return this.tickets.get(nodeId) || null;
  }

  /**
   * 获取所有已执行/就绪的工单列表
   */
  getTickets() {
    return Array.from(this.tickets.values());
  }

  /**
   * 从持久化存储读取当前运行批次的所有工单
   */
  getRunTickets() {
    return this.ticketRouter.listTicketsForRun(this.target, this.runId);
  }
}
