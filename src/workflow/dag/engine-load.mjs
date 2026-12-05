import { readDagRun, resolveRunFile } from './run-store.mjs';
import { parseDag } from './definition.mjs';
import { createBudgetState, normalizeBudgetConfig } from './budget.mjs';

/**
 * 从磁盘快照加载恢复 Run（DagEngine.load 的实现；EngineCtor 由调用方注入以避免循环依赖）
 */
export function loadDagEngine(target, runId, dagDefinition = null, opts = {}, EngineCtor) {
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
    agentExecutor = null,
    contracts = null,
    commandTimeoutMs,
    tokenBudget,
    ticketRouter,
    selfHeal,
    isolation,
    budget,
  } = opts || {};
  const restoredIsolation = isolation !== undefined
    ? isolation
    : (data.isolation?.enabled ? {
        enabled: true,
        strategy: data.isolation.strategy,
        cleanup: data.isolation.cleanup,
        allowDirty: data.isolation.allowDirty,
      } : null);
  const engine = new EngineCtor({
    target,
    dag,
    runId: data.runId,
    maxConcurrency: data.maxConcurrency ?? null,
    executor,
    agentExecutor,
    contracts,
    // H1：调用方未显式传入的运行选项从快照回放，避免 resume 后静默回退默认值。
    ...(commandTimeoutMs !== undefined ? { commandTimeoutMs } : data.commandTimeoutMs !== undefined ? { commandTimeoutMs: data.commandTimeoutMs } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : data.tokenBudget !== undefined ? { tokenBudget: data.tokenBudget } : {}),
    ...(ticketRouter !== undefined ? { ticketRouter } : {}),
    ...(selfHeal !== undefined ? { selfHeal } : data.selfHeal ? { selfHeal: data.selfHeal } : {}),
    ...(restoredIsolation ? { isolation: restoredIsolation } : {}),
    ...(budget !== undefined ? { budget } : (data.budget?.config ? { budget: data.budget.config } : {})),
  });
  engine.status = data.status;
  engine.startedAt = data.startedAt;
  engine.updatedAt = data.updatedAt;
  engine.finishedAt = data.finishedAt;
  engine.history = data.history || [];
  engine.roleHandoffHistory = data.roleHandoffHistory || [];
  if (data.budget?.state) {
    engine.budgetState = createBudgetState(data.budget.state);
  }
  // H1：回放振荡守卫状态（深度计数 / 流水线预算 / 已见签名指纹），resume 后自愈配额不重置。
  if (data.healingGuard && typeof data.healingGuard === 'object') {
    const guard = data.healingGuard;
    if (Array.isArray(guard.nodeAttempts)) engine.healingGuard.nodeAttempts = new Map(guard.nodeAttempts);
    if (Array.isArray(guard.pipelineAttempts)) engine.healingGuard.pipelineAttempts = guard.pipelineAttempts;
    if (Array.isArray(guard.seenSignatureHashes)) engine.healingGuard.seenSignatureHashes = new Set(guard.seenSignatureHashes);
  }
  if (budget !== undefined && budget !== null) {
    engine.budgetConfig = normalizeBudgetConfig(budget);
  }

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
