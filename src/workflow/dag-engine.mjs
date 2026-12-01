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
import { spawn } from 'node:child_process';
import { writeAtomicSync } from '../install/atomic.mjs';
import {
  enforceAgentBoundary,
  verifyAgentHandoff,
  isHeterogeneousModel,
  readAgentContracts,
  DEFAULT_AGENT_CONTRACTS,
  AGENT_AUDIT_LOG_REL,
  AGENT_CONTRACTS_REL,
} from '../governance/agent-gateway.mjs';
import { TicketRouter, TICKET_STATUS } from './ticket-router.mjs';
import {
  FAILURE_CATEGORIES,
  HEALING_STATUS,
  FailureClassifier,
  HealingOscillationGuard,
  HealingPlanGenerator,
  HealingSubgraphInjector,
  saveHealingRecord,
  readSelfHealingRecords,
} from './self-healing.mjs';
import {
  loadPrescriptionStore,
  matchPrescriptionsForFailure,
  recordDagHealingOutcome,
} from './prescription-flywheel.mjs';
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

export const DAG_RUNS_DIR_REL = path.join('.agents', 'cache', 'dag-runs');

function normalizeRelPath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

const DAG_RUNS_PREFIX = normalizeRelPath(DAG_RUNS_DIR_REL);
const AGENT_AUDIT_LOG_NORM = normalizeRelPath(AGENT_AUDIT_LOG_REL);
const AGENT_CONTRACTS_NORM = normalizeRelPath(AGENT_CONTRACTS_REL);

function isEngineInternalPath(filePath) {
  const norm = normalizeRelPath(filePath);
  if (!norm) return false;
  if (norm === DAG_RUNS_PREFIX || norm.startsWith(`${DAG_RUNS_PREFIX}/`)) return true;
  if (norm === AGENT_AUDIT_LOG_NORM) return true;
  if (norm === AGENT_CONTRACTS_NORM) return true;
  return false;
}

export const NODE_STATUS = {
  PENDING: 'PENDING',
  READY: 'READY',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  BLOCKED: 'BLOCKED',
  SKIPPED: 'SKIPPED',
};

export const RUN_STATUS = {
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  SUSPENDED: 'SUSPENDED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  ABORTED: 'ABORTED',
};

// 仅活跃 Run 可跨进程中止；终态快照是历史记录，禁止改写（与驾驶舱模板 ABORTABLE_RUN_STATUSES 口径一致）
const ABORTABLE_RUN_STATUSES = new Set([
  RUN_STATUS.PENDING,
  RUN_STATUS.RUNNING,
  RUN_STATUS.SUSPENDED,
]);

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_COMMAND_TIMEOUT_MS = 300000;

const DEFAULT_GRAPH_LABELS = {
  concurrency: '并发度',
  topoOrder: '拓扑执行序',
  topoGraph: '节点依赖拓扑图',
  role: '角色',
  model: '模型',
  action: '动作',
  deps: '依赖',
  triggers: '触发',
  root: '根节点 (Root)',
  end: '终端汇聚 (End)',
  verified: '拓扑检验完毕 (无环，有向无环图结构合规)',
};

function validateRunId(runId) {
  if (typeof runId !== 'string' || !SAFE_ID_RE.test(runId)) {
    const err = new Error(`Invalid DAG runId '${runId}': must match ${SAFE_ID_RE}`);
    err.code = 'INVALID_RUN_ID';
    throw err;
  }
}

function resolveRunFile(target, runId) {
  validateRunId(runId);
  const runsDir = path.resolve(target, DAG_RUNS_DIR_REL);
  const runFile = path.resolve(runsDir, `${runId}.json`);
  const rel = path.relative(runsDir, runFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.dirname(runFile) !== runsDir) {
    const err = new Error(`DAG runId '${runId}' resolves outside '${DAG_RUNS_DIR_REL}'`);
    err.code = 'INVALID_RUN_ID';
    throw err;
  }
  return runFile;
}

function applyAbortToNodes(states, reason) {
  for (const state of states) {
    if (
      state
      && (
        state.status === NODE_STATUS.PENDING
        || state.status === NODE_STATUS.READY
        || state.status === NODE_STATUS.RUNNING
      )
    ) {
      state.status = NODE_STATUS.SKIPPED;
      state.error = reason;
    }
  }
}

function parseGitStatusZ(stdout) {
  const paths = new Set();
  if (!stdout) return paths;
  const entries = stdout.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3).replace(/\\/g, '/');
    if (filePath) paths.add(filePath);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = entries[i + 1];
      if (origPath) paths.add(origPath.replace(/\\/g, '/'));
      i += 1;
    }
  }
  return paths;
}

function getGitStatusPaths(cwd) {
  return new Promise((resolve) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-z', '-uall'], {
      cwd,
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      resolve({ ok: false, stderr: err.message, paths: new Set() });
    });
    child.on('close', (code) => {
      if (code !== 0) {
        resolve({ ok: false, stderr, paths: new Set() });
        return;
      }
      resolve({ ok: true, stderr, paths: parseGitStatusZ(stdout) });
    });
  });
}

function symmetricDiffPaths(before, after) {
  const diff = [];
  for (const p of after) {
    if (!before.has(p)) diff.push(p);
  }
  for (const p of before) {
    if (!after.has(p)) diff.push(p);
  }
  return diff;
}

function runCommandAsync(command, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env,
      // POSIX 下独立进程组：超时可用负 pid 信号击杀整棵进程树；win32 仍走 taskkill /T /F
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let forceKillTimer = null;
    let settleTimer = null;

    const cleanupTimers = () => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (settleTimer) clearTimeout(settleTimer);
      timer = null;
      forceKillTimer = null;
      settleTimer = null;
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
          killer.on('error', () => {});
          try {
            child.kill('SIGTERM');
          } catch {}
        } else if (child.pid) {
          // 负 pid 信号覆盖 detached 进程组，孙进程不再孤儿化
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {}
          forceKillTimer = setTimeout(() => {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {}
          }, 1000);
          forceKillTimer.unref?.();
        }
        settleTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref?.();
          const msg = `Command timed out after ${timeoutMs}ms`;
          finish({
            ok: false,
            exitCode: 1,
            stdout,
            stderr: stderr ? `${stderr}\n${msg}` : msg,
            timedOut: true,
          });
        }, 500);
        settleTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: 1,
        stdout,
        stderr: stderr || err.message,
        timedOut,
      });
    });

    child.on('close', (code) => {
      const msg = timedOut ? `Command timed out after ${timeoutMs}ms` : '';
      finish({
        ok: !timedOut && code === 0,
        exitCode: timedOut ? 1 : (code ?? 1),
        stdout,
        stderr: msg ? (stderr ? `${stderr}\n${msg}` : msg) : stderr,
        timedOut,
      });
    });
  });
}

/**
 * 拓扑图校验与环路检测（基于 DFS 寻找具体环路链）
 */
function findCyclePath(nodesMap, predecessorsMap) {
  const visited = new Set();
  const recursionStack = [];
  const inStack = new Set();

  function dfs(u) {
    visited.add(u);
    inStack.add(u);
    recursionStack.push(u);

    const preds = predecessorsMap.get(u) || [];
    for (const v of preds) {
      if (!visited.has(v)) {
        const found = dfs(v);
        if (found) return found;
      } else if (inStack.has(v)) {
        const cycleStartIndex = recursionStack.indexOf(v);
        return [...recursionStack.slice(cycleStartIndex), v];
      }
    }

    recursionStack.pop();
    inStack.delete(u);
    return null;
  }

  for (const nodeId of nodesMap.keys()) {
    if (!visited.has(nodeId)) {
      const cycle = dfs(nodeId);
      if (cycle) return cycle;
    }
  }
  return null;
}

/**
 * 解析并验证 DAG 拓扑定义
 */
export function parseDag(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    const err = new Error('DAG definition must be a valid JSON object');
    err.code = 'INVALID_DAG_DEFINITION';
    throw err;
  }

  const name = String(definition.name || 'unnamed-pipeline').trim();
  const version = String(definition.version || '1.0.0').trim();
  const description = String(definition.description || '').trim();
  const maxConcurrency = Math.max(1, Number(definition.maxConcurrency) || 4);
  const defaultRole = String(definition.defaultRole || 'orchestrator').trim();

  const rawNodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  if (rawNodes.length === 0) {
    const err = new Error(`DAG '${name}' contains no nodes`);
    err.code = 'EMPTY_DAG';
    throw err;
  }

  const nodeMap = new Map();
  const inDegreeMap = new Map();
  const predecessorsMap = new Map();
  const adjacencyList = new Map();

  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const err = new Error('DAG node must be a valid object with a non-empty string id');
      err.code = 'INVALID_NODE_ID';
      throw err;
    }
    if (typeof raw.id !== 'string') {
      const err = new Error('DAG node must specify a non-empty string id');
      err.code = 'INVALID_NODE_ID';
      throw err;
    }
    const id = raw.id.trim();
    if (!id || !SAFE_ID_RE.test(id)) {
      const err = new Error(`Invalid DAG node ID '${raw.id}': must match ${SAFE_ID_RE}`);
      err.code = 'INVALID_NODE_ID';
      throw err;
    }
    if (nodeMap.has(id)) {
      const err = new Error(`Duplicate node ID '${id}' detected in DAG '${name}'`);
      err.code = 'DUPLICATE_NODE_ID';
      throw err;
    }

    const role = String(raw.role || defaultRole).toLowerCase().trim();
    const dependsOn = Array.isArray(raw.dependsOn)
      ? Array.from(new Set(raw.dependsOn.map((d) => String(d).trim()).filter(Boolean)))
      : [];

    const rawMaxAttempts = raw.retry?.maxAttempts;
    const parsedMaxAttempts = rawMaxAttempts === undefined || rawMaxAttempts === null || rawMaxAttempts === ''
      ? 0
      : Number(rawMaxAttempts);
    const rawBackoffMs = raw.retry?.backoffMs;
    const parsedBackoffMs = rawBackoffMs === undefined || rawBackoffMs === null || rawBackoffMs === ''
      ? 500
      : Number(rawBackoffMs);

    const node = {
      id,
      role,
      title: String(raw.title || id).trim(),
      action: String(raw.action || 'noop').trim(),
      command: raw.command ? String(raw.command).trim() : null,
      model: raw.model ? String(raw.model).trim() : null,
      isolation: raw.isolation ? String(raw.isolation).toLowerCase().trim() : null,
      retry: {
        maxAttempts: Number.isFinite(parsedMaxAttempts) ? Math.max(0, Math.floor(parsedMaxAttempts)) : 0,
        backoffMs: Number.isFinite(parsedBackoffMs) ? Math.max(0, parsedBackoffMs) : 500,
      },
      dependsOn,
    };

    nodeMap.set(id, node);
    predecessorsMap.set(id, [...dependsOn]);
    inDegreeMap.set(id, dependsOn.length);
    adjacencyList.set(id, new Set());
  }

  for (const [id, deps] of predecessorsMap.entries()) {
    for (const depId of deps) {
      if (!nodeMap.has(depId)) {
        const err = new Error(`Node '${id}' depends on undefined node '${depId}'`);
        err.code = 'UNDEFINED_DEPENDENCY';
        throw err;
      }
      adjacencyList.get(depId).add(id);
    }
  }

  const queue = [];
  const workingInDegree = new Map(inDegreeMap);
  for (const [id, deg] of workingInDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const topologicalOrder = [];
  while (queue.length > 0) {
    const u = queue.shift();
    topologicalOrder.push(u);

    const children = adjacencyList.get(u) || new Set();
    for (const v of children) {
      const curDeg = workingInDegree.get(v) - 1;
      workingInDegree.set(v, curDeg);
      if (curDeg === 0) {
        queue.push(v);
      }
    }
  }

  if (topologicalOrder.length < nodeMap.size) {
    const cycle = findCyclePath(nodeMap, predecessorsMap);
    const cycleStr = cycle ? cycle.join(' -> ') : 'unknown loop';
    const err = new Error(`Circular dependency detected in DAG '${name}': ${cycleStr}`);
    err.code = 'CIRCULAR_DEPENDENCY';
    err.cycle = cycle;
    throw err;
  }

  return {
    name,
    version,
    description,
    maxConcurrency,
    defaultRole,
    nodes: Array.from(nodeMap.values()),
    nodeMap,
    inDegreeMap,
    predecessorsMap,
    adjacencyList,
    topologicalOrder,
  };
}

/**
 * 终端 ASCII 拓扑图生成
 */
export function renderAsciiGraph(dag, labels = {}) {
  const L = {
    concurrency: labels?.concurrency ?? DEFAULT_GRAPH_LABELS.concurrency,
    topoOrder: labels?.topoOrder ?? DEFAULT_GRAPH_LABELS.topoOrder,
    topoGraph: labels?.topoGraph ?? DEFAULT_GRAPH_LABELS.topoGraph,
    role: labels?.role ?? DEFAULT_GRAPH_LABELS.role,
    model: labels?.model ?? DEFAULT_GRAPH_LABELS.model,
    action: labels?.action ?? DEFAULT_GRAPH_LABELS.action,
    deps: labels?.deps ?? DEFAULT_GRAPH_LABELS.deps,
    triggers: labels?.triggers ?? DEFAULT_GRAPH_LABELS.triggers,
    root: labels?.root ?? DEFAULT_GRAPH_LABELS.root,
    end: labels?.end ?? DEFAULT_GRAPH_LABELS.end,
    verified: labels?.verified ?? DEFAULT_GRAPH_LABELS.verified,
  };

  const lines = [];
  lines.push(`┌── DAG: ${dag.name} (v${dag.version}) [${L.concurrency}: ${dag.maxConcurrency}]`);
  if (dag.description) lines.push(`│   ${dag.description}`);
  lines.push(`├── ${L.topoOrder}: ${dag.topologicalOrder.join(' ➔ ')}`);
  lines.push(`├── ${L.topoGraph}:`);

  for (const id of dag.topologicalOrder) {
    const node = dag.nodeMap.get(id);
    const preds = dag.predecessorsMap.get(id) || [];
    const children = Array.from(dag.adjacencyList.get(id) || []);

    const depStr = preds.length > 0 ? `${L.deps}: [${preds.join(', ')}]` : L.root;
    const outStr = children.length > 0 ? `➔ ${L.triggers}: [${children.join(', ')}]` : `➔ ${L.end}`;
    const roleStr = `[${L.role}: ${node.role}${node.model ? ` | ${L.model}: ${node.model}` : ''}]`;
    const actionStr = `(${L.action}: ${node.action})`;

    lines.push(`│   • [${node.id}] ${node.title} ${roleStr} ${actionStr}`);
    lines.push(`│     ├── ${depStr}`);
    lines.push(`│     └── ${outStr}`);
  }
  lines.push(`└── ${L.verified}`);
  return lines.join('\n');
}

/**
 * Mermaid 流程图代码生成
 */
export function renderMermaidGraph(dag, labels = {}) {
  const escapeLabel = (text) => String(text ?? '').replace(/"/g, '&quot;');
  const lines = [];
  lines.push('flowchart TD');
  lines.push(`    subgraph DAG_${dag.name.replace(/[^a-zA-Z0-9_]/g, '_')} ["${escapeLabel(dag.name)} (v${escapeLabel(dag.version)})"]`);

  for (const node of dag.nodes) {
    const title = escapeLabel(node.title);
    const role = escapeLabel(node.role);
    const model = node.model ? escapeLabel(node.model) : null;
    const label = `${title}<br/><i>${role}${model ? ` (${model})` : ''}</i>`;
    lines.push(`        ${node.id}["${label}"]`);
  }

  for (const [depId, children] of dag.adjacencyList.entries()) {
    for (const childId of children) {
      lines.push(`        ${depId} --> ${childId}`);
    }
  }

  lines.push('    end');
  return lines.join('\n');
}

/**
 * 读取指定 runId 的 DAG 运行快照（不要求 pipelineDefinition 存在）
 */
export function readDagRun(target, runId) {
  const runFile = resolveRunFile(target, runId);
  if (!fs.existsSync(runFile)) {
    const err = new Error(`DAG run file not found: ${runFile}`);
    err.code = 'RUN_NOT_FOUND';
    throw err;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  } catch (cause) {
    const err = new Error(`Corrupt DAG run snapshot '${runId}': ${cause.message}`);
    err.code = 'DAG_SNAPSHOT_CORRUPT';
    err.cause = cause;
    throw err;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const err = new Error(`Corrupt DAG run snapshot '${runId}': expected JSON object`);
    err.code = 'DAG_SNAPSHOT_CORRUPT';
    throw err;
  }

  if (data.runId !== undefined) {
    resolveRunFile(target, data.runId);
  }

  return data;
}

/**
 * 直接中止磁盘上的 DAG 运行快照（不要求 pipelineDefinition 存在）
 */
export function abortDagRun(target, runId, reason = 'Aborted by user') {
  const data = readDagRun(target, runId);
  if (!ABORTABLE_RUN_STATUSES.has(data.status)) {
    const err = new Error(`DAG run '${runId}' is already in terminal status '${data.status}' and cannot be aborted (only PENDING/RUNNING/SUSPENDED runs are abortable)`);
    // BAD_ARGS 已在 exit.mjs 注册（BAD_STATE 未注册且 exit.mjs 不在本修复的授权范围）
    err.code = 'BAD_ARGS';
    throw err;
  }
  const finalReason = reason || 'Aborted by user';
  const now = new Date().toISOString();
  data.status = RUN_STATUS.ABORTED;
  data.finishedAt = now;
  data.updatedAt = now;

  if (data.nodes && typeof data.nodes === 'object') {
    applyAbortToNodes(Object.values(data.nodes), finalReason);
  }

  const runFile = resolveRunFile(target, runId);
  writeAtomicSync(runFile, JSON.stringify(data, null, 2));
  return { runId, status: data.status, reason: finalReason };
}

/**
 * 多智能体 DAG 状态机与执行调度引擎
 */
export class DagEngine {
  constructor({
    target,
    dag,
    runId = null,
    maxConcurrency = null,
    executor = null,
    contracts = null,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    tokenBudget = 8000,
    ticketRouter = null,
    selfHeal = null,
    isolation = null,
  }) {
    this.target = target;
    this.dag = dag && typeof dag.nodeMap !== 'undefined' ? dag : parseDag(dag);
    this.runId = runId == null ? `dag-${Date.now()}-${crypto.randomBytes(3).toString('hex')}` : runId;
    this.runFile = resolveRunFile(this.target, this.runId);

    this.maxConcurrency = maxConcurrency ? Math.max(1, Number(maxConcurrency)) : this.dag.maxConcurrency;
    this._customExecutor = Boolean(executor);
    this.executor = executor || this._defaultExecutor.bind(this);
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
          nodes: this.dag.nodes.map((n) => ({
            id: n.id,
            role: n.role,
            title: n.title,
            action: n.action,
            command: n.command,
            model: n.model,
            ...(n.isolation ? { isolation: n.isolation } : {}),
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
        selfHealing: this.getSelfHealingSummary(),
        isolation: this.getIsolationSummary(),
        history: this.history,
        roleHandoffHistory: this.roleHandoffHistory,
      };

      writeAtomicSync(this.runFile, JSON.stringify(snapshot, null, 2));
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
    const data = readDagRun(target, runId);
    resolveRunFile(target, data.runId);

    let dag = null;
    if (dagDefinition) {
      dag = parseDag(dagDefinition);
    } else {
      if (!data.pipelineDefinition) {
        const err = new Error(`DAG snapshot '${runId}' is missing pipelineDefinition and no dagDefinition was supplied`);
        err.code = 'MISSING_DAG_DEFINITION';
        throw err;
      }
      try {
        dag = parseDag(data.pipelineDefinition);
      } catch (cause) {
        const err = new Error(`Invalid pipelineDefinition in DAG snapshot '${runId}': ${cause.message}`);
        err.code = 'MISSING_DAG_DEFINITION';
        err.cause = cause;
        throw err;
      }
    }

    const {
      executor = null,
      contracts = null,
      commandTimeoutMs,
      tokenBudget,
      ticketRouter,
      selfHeal,
      isolation,
    } = opts || {};
    const restoredIsolation = isolation !== undefined
      ? isolation
      : (data.isolation?.enabled ? {
          enabled: true,
          strategy: data.isolation.strategy,
          cleanup: data.isolation.cleanup,
          allowDirty: data.isolation.allowDirty,
        } : null);
    const engine = new DagEngine({
      target,
      dag,
      runId: data.runId,
      maxConcurrency: data.maxConcurrency ?? null,
      executor,
      contracts,
      ...(commandTimeoutMs !== undefined ? { commandTimeoutMs } : {}),
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      ...(ticketRouter !== undefined ? { ticketRouter } : {}),
      ...(selfHeal !== undefined ? { selfHeal } : {}),
      ...(restoredIsolation ? { isolation: restoredIsolation } : {}),
    });
    engine.status = data.status;
    engine.startedAt = data.startedAt;
    engine.updatedAt = data.updatedAt;
    engine.finishedAt = data.finishedAt;
    engine.history = data.history || [];
    engine.roleHandoffHistory = data.roleHandoffHistory || [];

    for (const [id, state] of Object.entries(data.nodes || {})) {
      if (engine.nodeStates.has(id)) {
        engine.nodeStates.set(id, state);
      }
    }

    engine.tickets = new Map();
    const diskTickets = engine.ticketRouter.listTicketsForRun(target, data.runId);
    for (const tkt of diskTickets) {
      if (tkt?.nodeId) {
        engine.tickets.set(tkt.nodeId, tkt);
      }
    }

    return engine;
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
    if (node.isolation === 'none') return false;
    if (node.isolation === 'worktree') return true;
    if (!this._customExecutor && (node.action === 'noop' || node.action === 'work-order')) {
      return false;
    }
    return true;
  }

  /**
   * 默认节点执行器（支持 run-script / gate / work-order / noop，fail-closed）
   */
  async _defaultExecutor(node, ctx = {}) {
    if (node.action === 'noop') {
      return { ok: true, exitCode: 0, touchedFiles: [] };
    }

    if (node.action === 'work-order') {
      return {
        ok: false,
        suspended: true,
        reason: 'Awaiting agent work-order completion',
      };
    }

    if (node.action === 'run-script' || node.action === 'gate') {
      if (!node.command) {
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
        const res = await runCommandAsync(node.command, {
          cwd: ctx.worktree.path,
          timeoutMs: this.commandTimeoutMs,
          env: {
            ...process.env,
            FLOW_KIT_DAG_RUN: this.runId,
            FLOW_KIT_NODE_ID: node.id,
            FLOW_KIT_NODE_ROLE: node.role,
            FLOW_KIT_WORKTREE_PATH: ctx.worktree.path,
          },
        });
        return {
          ok: res.ok,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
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

      const res = await runCommandAsync(node.command, {
        cwd: this.target,
        timeoutMs: this.commandTimeoutMs,
        env: {
          ...process.env,
          FLOW_KIT_DAG_RUN: this.runId,
          FLOW_KIT_NODE_ID: node.id,
          FLOW_KIT_NODE_ROLE: node.role,
        },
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
    const preds = this.dag.predecessorsMap.get(node.id) || [];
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

        this.roleHandoffHistory.push({
          fromRole: predNode.role,
          toRole: node.role,
          timestamp: new Date().toISOString(),
        });
      }
    }
    return { allowed: true };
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

  /**
   * 调度单步推进（按拓扑序单趟传播，确保失败/跳过沿链完整传递）
   */
  _step() {
    for (const id of this.dag.topologicalOrder) {
      const state = this.nodeStates.get(id);
      if (!state || state.status !== NODE_STATUS.PENDING) continue;

      const preds = this.dag.predecessorsMap.get(id) || [];
      let allCompleted = true;
      let hasFailed = false;

      for (const predId of preds) {
        const predState = this.nodeStates.get(predId);
        if (!predState || predState.status !== NODE_STATUS.COMPLETED) {
          allCompleted = false;
        }
        if (
          predState
          && (
            predState.status === NODE_STATUS.FAILED
            || predState.status === NODE_STATUS.BLOCKED
            || predState.status === NODE_STATUS.SKIPPED
          )
        ) {
          hasFailed = true;
        }
      }

      if (hasFailed) {
        state.status = NODE_STATUS.SKIPPED;
        this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.SKIPPED, { reason: 'Upstream dependency failed' });
      } else if (allCompleted) {
        state.status = NODE_STATUS.READY;
        this._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.READY);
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

      if (this._shouldIsolateNode(node) && this.worktreeManager && this.worktreeBaseCommit) {
        sandbox = await this.worktreeManager.provision({
          runId: this.runId,
          nodeId,
          baseCommit: this.worktreeBaseCommit,
        });
        state.worktreePath = sandbox.worktreePath;
      }

      const execResult = await this.executor(node, {
        ticket,
        runId: this.runId,
        target: this.target,
        cwd: sandbox ? sandbox.worktreePath : this.target,
        worktree: sandbox ? { path: sandbox.worktreePath, baseCommit: this.worktreeBaseCommit } : null,
        attempts: state.attempts,
      });

      if (this.status === RUN_STATUS.ABORTED) {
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

      const touched = capturedChanges && capturedChanges.touchedFiles.length > 0
        ? capturedChanges.touchedFiles
        : (execResult.touchedFiles || []);
      state.touchedFiles = touched;
      if (touched.length > 0) {
        const boundaryCheck = this._enforcePostBoundary(node, touched);
        if (!boundaryCheck.allowed) {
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
          const healed = await this._attemptSelfHealing(node, state, ticket, {
            stdout: execResult.stdout,
            stderr: execResult.stderr,
            rejectReasons: ticket.rejection?.reason ? [ticket.rejection.reason] : [],
            diff: execResult.diff,
          });
          if (healed) return;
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
        ticket.status = TICKET_STATUS.REJECTED;
        ticket.rejection = {
          rejectedByRole: 'system',
          rejectedByNode: nodeId,
          reason: execResult.stderr || execResult.stdout || 'Execution failed',
          defectFingerprints: ['EXECUTION_FAILURE'],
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
          const healed = await this._attemptSelfHealing(node, state, ticket, {
            stdout: execResult.stdout,
            stderr: execResult.stderr,
            rejectReasons: ticket.rejection?.reason ? [ticket.rejection.reason] : [],
            diff: execResult.diff,
          });
          if (healed) return;
        }

        state.status = NODE_STATUS.FAILED;
        state.error = execResult.stderr || execResult.stdout || 'Execution failed';
        state.finishedAt = new Date().toISOString();
        this._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.FAILED, { error: state.error });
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
        mergedSuccessfully = true;
      }

      state.status = NODE_STATUS.COMPLETED;
      state.finishedAt = new Date().toISOString();
      state.outputs = execResult.outputs || {};
      ticket.status = TICKET_STATUS.COMPLETED;
      ticket.deliverables = {
        summary: execResult.summary || execResult.deliverables?.summary || `Executed ${node.id} successfully`,
        artifacts: execResult.artifacts || execResult.deliverables?.artifacts || [],
        evidence: execResult.evidence || execResult.deliverables?.evidence || { testsPassed: true },
        touchedFiles: state.touchedFiles || [],
        diff: execResult.diff || execResult.deliverables?.diff || null,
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
        const healed = await this._attemptSelfHealing(node, state, ticket, {
          error: err,
        });
        if (healed) return;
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
    if (!this.selfHeal?.enabled) return false;

    // 默认执行器只认 noop/work-order/run-script/gate，语义上无法执行 agent 驱动的 diagnose/patch 提示词子节点：
    // 注入必然 fatal 且留下误导记录，改为记录 SKIPPED、不消耗自愈预算，节点按正常失败路径走 FAILED
    if (!this._customExecutor) {
      const healingRecord = {
        targetNodeId: node.id,
        attempt: 1,
        status: HEALING_STATUS.SKIPPED,
        reason: 'Self-healing requires an agent-driven custom executor; the default shell executor cannot run diagnose/patch healing subnodes',
        createdAt: new Date().toISOString(),
      };
      this.healingRecords.push(healingRecord);
      saveHealingRecord(this.target, this.runId, healingRecord);
      this._recordTransition(node.id, NODE_STATUS.RUNNING, NODE_STATUS.RUNNING, {
        selfHealingSkipped: true,
        reason: healingRecord.reason,
      });
      return false;
    }

    // 1. 故障模式识别与分类
    const classification = FailureClassifier.classify({
      error: errorContext.error || (errorContext.stderr ? new Error(errorContext.stderr) : null),
      stdout: errorContext.stdout || '',
      stderr: errorContext.stderr || '',
      rejectReasons: errorContext.rejectReasons || (ticket?.rejection?.reason ? [ticket.rejection.reason] : []),
      node,
    });

    if (!classification.isHealable) {
      return false;
    }

    // 2. 检查深度与预算
    const budgetCheck = this.healingGuard.canHeal({ nodeId: node.id });
    if (!budgetCheck.allowed) {
      state.healingBudgetExceeded = true;
      state.healingBudgetReason = budgetCheck.reason;
      return false;
    }

    // 3. 检查振荡与死循环
    const oscCheck = this.healingGuard.isOscillating({
      nodeId: node.id,
      signatures: classification.signatures,
      diffText: errorContext.diff || '',
    });
    if (oscCheck.oscillating) {
      state.healingOscillating = true;
      state.healingOscillationReason = oscCheck.reason;
      return false;
    }

    const currentAttempt = (budgetCheck.currentDepth || 0) + 1;

    // 3.5 从跨运行处方库检索高置信度历史避坑处方
    const store = loadPrescriptionStore(this.target);
    const matchedPrescriptions = matchPrescriptionsForFailure(store, {
      classification,
      failingFiles: classification.failingFiles || [],
    });
    const matchedPrescriptionIds = matchedPrescriptions.map((rx) => rx.id);

    // 4. 生成自愈方案（注入历史处方）
    const plan = HealingPlanGenerator.generatePlan({
      runId: this.runId,
      node,
      classification,
      ticket,
      attempt: currentAttempt,
      matchedPrescriptions,
    });

    this.healingGuard.recordAttempt({
      nodeId: node.id,
      category: classification.category,
      signatures: classification.signatures,
      diffText: errorContext.diff || '',
      plan,
    });

    // 5. 动态构建诊断和修复子节点
    const { diagNode, fixNode } = HealingSubgraphInjector.buildHealingSubnodes({
      targetNode: node,
      plan,
    });

    this._recordTransition(node.id, NODE_STATUS.RUNNING, NODE_STATUS.RUNNING, {
      selfHealingInjected: true,
      planId: plan.planId,
      attempt: currentAttempt,
      category: classification.category,
    });

    try {
      // 执行诊断子节点
      const diagResult = await this.executor(diagNode, {
        ticket,
        runId: this.runId,
        target: this.target,
        attempts: 1,
        healingPlan: plan,
      });

      if (!diagResult?.ok) {
        recordDagHealingOutcome(this.target, {
          runId: this.runId,
          classification,
          plan,
          succeeded: false,
          matchedPrescriptionIds,
        });
        return false;
      }

      // 执行修复子节点
      const fixResult = await this.executor(fixNode, {
        ticket,
        runId: this.runId,
        target: this.target,
        attempts: 1,
        healingPlan: plan,
        diagResult,
      });

      if (!fixResult?.ok) {
        recordDagHealingOutcome(this.target, {
          runId: this.runId,
          classification,
          plan,
          succeeded: false,
          matchedPrescriptionIds,
        });
        return false;
      }

      // 6. 执行修复后重新验证（Re-verification）
      const verifyResult = await this.executor(node, {
        ticket,
        runId: this.runId,
        target: this.target,
        attempts: state.attempts + 1,
        isHealingVerification: true,
      });

      if (verifyResult?.ok) {
        const spliced = HealingSubgraphInjector.spliceResults({
          originalNode: node,
          healingResult: {
            planId: plan.planId,
            attempt: currentAttempt,
            artifacts: verifyResult.artifacts || fixResult.artifacts || [],
            output: verifyResult.stdout || fixResult.output || 'Self-healing succeeded and verified',
          },
          dagContext: { nodeResults: this.nodeStates },
        });

        state.status = NODE_STATUS.COMPLETED;
        state.healed = true;
        state.healingPlanId = plan.planId;
        state.finishedAt = new Date().toISOString();
        if (ticket) {
          ticket.status = TICKET_STATUS.COMPLETED;
          ticket.deliverables = {
            summary: `Node ${node.id} healed successfully via plan ${plan.planId}`,
            artifacts: spliced.artifacts,
            evidence: { healed: true, testPassed: true },
            touchedFiles: fixResult.touchedFiles || [],
          };
          this.ticketRouter.saveTicket(this.target, this.runId, ticket);
        }

        const healingRecord = {
          targetNodeId: node.id,
          attempt: currentAttempt,
          planId: plan.planId,
          category: classification.category,
          status: HEALING_STATUS.HEALED,
          signatures: classification.signatures,
          failingFiles: classification.failingFiles || [],
          summary: classification.summary || '',
          remediationIntent: plan.remediationIntent || '',
          appliedPrescriptionIds: matchedPrescriptionIds,
          createdAt: new Date().toISOString(),
        };
        this.healingRecords.push(healingRecord);
        saveHealingRecord(this.target, this.runId, healingRecord);

        // 将成功经验与命中反馈沉淀回 .agents/notes/prescriptions.json 进化飞轮
        recordDagHealingOutcome(this.target, {
          runId: this.runId,
          classification,
          plan,
          succeeded: true,
          matchedPrescriptionIds,
        });

        this._recordTransition(node.id, NODE_STATUS.RUNNING, NODE_STATUS.COMPLETED, {
          healed: true,
          planId: plan.planId,
          attempt: currentAttempt,
        });

        return true;
      }

      recordDagHealingOutcome(this.target, {
        runId: this.runId,
        classification,
        plan,
        succeeded: false,
        matchedPrescriptionIds,
      });
      return false;
    } catch {
      recordDagHealingOutcome(this.target, {
        runId: this.runId,
        classification,
        plan,
        succeeded: false,
        matchedPrescriptionIds,
      });
      return false;
    }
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

      const readyNodes = [];
      for (const [id, state] of this.nodeStates.entries()) {
        if (state.status === NODE_STATUS.READY) {
          readyNodes.push(id);
        }
      }

      const availableSlots = this.maxConcurrency - this.activeRunners.size;
      const toDispatch = readyNodes.slice(0, Math.max(0, availableSlots));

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
        let hasFailedOrBlocked = false;
        let allTerminal = true;

        for (const state of this.nodeStates.values()) {
          if (state.status === NODE_STATUS.FAILED || state.status === NODE_STATUS.BLOCKED) {
            hasFailedOrBlocked = true;
          }
          if (state.status === NODE_STATUS.PENDING || state.status === NODE_STATUS.READY || state.status === NODE_STATUS.RUNNING) {
            allTerminal = false;
          }
        }

        this.status = allTerminal && !hasFailedOrBlocked ? RUN_STATUS.COMPLETED : RUN_STATUS.FAILED;
        this.finishedAt = new Date().toISOString();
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
  }

  /**
   * 断点恢复执行（Resume）
   */
  async resume() {
    if (this.status === RUN_STATUS.COMPLETED) {
      return {
        runId: this.runId,
        status: this.status,
        message: 'Pipeline already completed',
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
      } else if (state.status === NODE_STATUS.SKIPPED) {
        state.status = NODE_STATUS.PENDING;
        state.error = null;
      }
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
