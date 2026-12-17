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
import crypto from 'node:crypto';
import { writeAtomicSync } from '../install/atomic.mjs';
import {
  readAgentContracts,
  DEFAULT_AGENT_CONTRACTS,
} from '../governance/agent-gateway.mjs';
import { writeWorkflowFactsSnapshot } from '../governance/workflow-fact.mjs';
import { TicketRouter, TICKET_STATUS } from './ticket-router.mjs';
import { loadDispatchConfig } from './agent-executor.mjs';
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
  ABORTABLE_RUN_STATUSES,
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
import { symmetricDiffPaths } from './dag/exec.mjs';
import { loadDagEngine } from './dag/engine-load.mjs';
import { scopesMayOverlap, detectWriteScopeConflicts } from './dag/write-scope.mjs';
import {
  normalizeBudgetConfig,
  createBudgetState,
  evaluateBudget,
  markBudgetSuspended,
  markBudgetResumed,
} from './dag/budget.mjs';
import { attemptSelfHealing } from './dag/self-healing-step.mjs';
import { runDefaultNodeExecutor } from './dag/default-executor.mjs';
import {
  verifyNodeContract,
  verifyPreHandoff,
  enforcePostBoundary,
  enforcePostRuntimeDefense,
  verifyReviewHeterogeneity,
} from './dag/guards.mjs';
import {
  getPendingApprovals,
  requireAwaitingApprovalNode,
  approveNode,
  rejectNode,
} from './dag/approval.mjs';
import { executeNodeStep } from './dag/node-execution.mjs';
import {
  expandFanOutNode,
  stepScheduler,
  pollExternalAbort,
  runPipelineLoop,
} from './dag/scheduler.mjs';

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
      // 跨进程审批竞态：先采纳磁盘上已由看板/外部进程落定的人工审批结论，避免被本轮内存状态回写覆盖。
      this._adoptExternalApprovalDecisions();
      // 挂起中的 Run 必须携带 suspendedAt，让预算活跃时钟在挂起期间冻结（覆盖调度器预算熔断挂起路径）。
      if (this.status === RUN_STATUS.SUSPENDED) {
        markBudgetSuspended(this.budgetState, this.updatedAt || Date.now());
      }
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
        // H1：持久化运行选项与振荡守卫完整状态，供 DagEngine.load 断点恢复。
        tokenBudget: this.tokenBudget,
        commandTimeoutMs: this.commandTimeoutMs,
        selfHeal: { ...this.selfHeal },
        healingGuard: {
          nodeAttempts: [...this.healingGuard.nodeAttempts.entries()],
          pipelineAttempts: this.healingGuard.pipelineAttempts,
          seenSignatureHashes: [...this.healingGuard.seenSignatureHashes],
        },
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
      } catch {
        /* mtime 基线读取失败按未知处理，不阻断持久化 */
      }
    } catch (err) {
      this.persistError = err;
    }
  }

  /**
   * 采纳磁盘快照中已由看板/外部进程落定的人工审批结论。
   * 在途兄弟节点触发的持久化不得把人工审批回写成 AWAITING_APPROVAL。
   */
  _adoptExternalApprovalDecisions() {
    let hasAwaiting = false;
    for (const state of this.nodeStates.values()) {
      if (state?.status === NODE_STATUS.AWAITING_APPROVAL) {
        hasAwaiting = true;
        break;
      }
    }
    if (!hasAwaiting) return;

    let disk = null;
    try {
      if (!fs.existsSync(this.runFile)) return;
      disk = JSON.parse(fs.readFileSync(this.runFile, 'utf8'));
    } catch {
      return;
    }
    const diskNodes = disk?.nodes;
    if (!diskNodes || typeof diskNodes !== 'object' || Array.isArray(diskNodes)) return;

    for (const [nodeId, state] of this.nodeStates.entries()) {
      if (state?.status !== NODE_STATUS.AWAITING_APPROVAL) continue;
      const diskState = diskNodes[nodeId];
      if (!diskState || typeof diskState !== 'object') continue;
      if (diskState.status !== NODE_STATUS.COMPLETED && diskState.status !== NODE_STATUS.REJECTED) continue;

      // 兼容标准 approval（approved/rejected + decidedAt）与看板直写的 approvalDecision。
      // H6：approvalDecision 必须带有效 decision（approve/reject[ed]）才算已落定，空对象不算；
      // RUNNING 状态的磁盘节点不采纳（仅 COMPLETED/REJECTED 可回写）。
      const hasApprovalDecision = diskState.approvalDecision
        && typeof diskState.approvalDecision === 'object';
      const decisionValue = hasApprovalDecision ? diskState.approvalDecision.decision : undefined;
      const validDecision = hasApprovalDecision
        && (decisionValue === 'approve' || decisionValue === 'reject'
          || decisionValue === 'approved' || decisionValue === 'rejected');
      const decision = hasApprovalDecision
        ? diskState.approvalDecision
        : (diskState.approval && typeof diskState.approval === 'object' ? diskState.approval : null);
      const decided = Boolean(
        validDecision
        || (!hasApprovalDecision && decision && (
          decision.decidedAt
          || decision.status === 'approved'
          || decision.status === 'rejected'
        )),
      );
      if (!decided) continue;

      state.status = diskState.status;
      if (diskState.approval && typeof diskState.approval === 'object') {
        state.approval = { ...diskState.approval };
      }
      if (hasApprovalDecision) {
        state.approvalDecision = { ...diskState.approvalDecision };
      }
      if (diskState.startedAt) state.startedAt = diskState.startedAt;
      if (diskState.finishedAt) state.finishedAt = diskState.finishedAt;
      if (diskState.error !== undefined) state.error = diskState.error;
      if (diskState.outputs && typeof diskState.outputs === 'object' && !Array.isArray(diskState.outputs)) {
        state.outputs = { ...diskState.outputs };
      }
      if (diskState.executorMeta && typeof diskState.executorMeta === 'object') {
        state.executorMeta = { ...diskState.executorMeta };
      }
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
   * 默认节点执行器（支持 run-script / gate / work-order / human-approval / noop 及可选 agentExecutor 桥接，fail-closed）
   */
  async _defaultExecutor(node, ctx = {}) {
    return runDefaultNodeExecutor(this, node, ctx);
  }

  /**
   * 调度前：契约完整性与角色注册 fail-closed 校验
   */
  _verifyNodeContract(node) {
    return verifyNodeContract(this, node);
  }

  /**
   * 调度前：跨节点角色交接校验与防漂移守卫
   */
  _verifyPreHandoff(node) {
    return verifyPreHandoff(this, node);
  }

  /**
   * 调度后：文件路径沙箱边界校验守卫
   */
  _enforcePostBoundary(node, touchedFiles = []) {
    return enforcePostBoundary(this, node, touchedFiles);
  }

  /**
   * 调度后：运行时动态防御后置校验（输出污点扫描 + 自动熔断 + 高危 Sink 拦截）
   */
  _enforcePostRuntimeDefense(node, execResult, touchedFiles = []) {
    return enforcePostRuntimeDefense(this, node, execResult, touchedFiles);
  }

  /**
   * 检查异构审查约束（仅扫描直接前驱相同的 reviewer 兄弟）
   */
  _verifyReviewHeterogeneity(node) {
    return verifyReviewHeterogeneity(this, node);
  }

  _expandFanOutNode(parentNode, parentState, items) {
    return expandFanOutNode(this, parentNode, parentState, items);
  }

  /**
   * 调度单步推进（按拓扑序循环传播，确保条件跳过、动态 Fan-out 与失败沿链完整传递）
   */
  _step() {
    return stepScheduler(this);
  }

  /**
   * 启动单个节点的异步执行
   */
  async _executeNode(nodeId) {
    return executeNodeStep(this, nodeId);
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
   */
  _pollExternalAbort() {
    return pollExternalAbort(this);
  }

  /**
   * 运行整个 DAG 流水线直至达到终态或挂起
   */
  async run() {
    return runPipelineLoop(this);
  }

  /**
   * 列出当前处于等待人工审批状态的节点列表
   */
  getPendingApprovals() {
    return getPendingApprovals(this);
  }

  _requireAwaitingApprovalNode(nodeId) {
    return requireAwaitingApprovalNode(this, nodeId);
  }

  /**
   * 批准处于 AWAITING_APPROVAL 状态的节点
   */
  approveNode(nodeId, opts = {}) {
    return approveNode(this, nodeId, opts);
  }

  /**
   * 驳回处于 AWAITING_APPROVAL 状态的节点，阻断下游并将流水线置为 REJECTED 终态
   */
  rejectNode(nodeId, opts = {}) {
    return rejectNode(this, nodeId, opts);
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
        nodes: Object.fromEntries(this.nodeStates.entries()),
        budget: {
          config: this.budgetConfig,
          state: this.budgetState,
        },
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

    if (this.status === RUN_STATUS.ABORTED) {
      return {
        runId: this.runId,
        status: this.status,
        message: 'Pipeline was aborted and cannot be resumed',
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

    // 通过人工审批检查后结清挂起等待：审批暂停时长不得计入 maxDurationMs 活跃预算。
    markBudgetResumed(this.budgetState, Date.now());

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
    // 终态快照是历史记录：COMPLETED/FAILED/REJECTED/ABORTED 不可被 abort 改写。
    if (!ABORTABLE_RUN_STATUSES.has(this.status)) {
      return {
        runId: this.runId,
        status: this.status,
        reason: finalReason,
        ignored: true,
      };
    }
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
