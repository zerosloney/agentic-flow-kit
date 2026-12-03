import fs from 'node:fs';
import { WorktreeSandboxManager, MergeArbiter } from '../worktree-arbiter.mjs';
import { NODE_STATUS, RUN_STATUS } from './constants.mjs';
import { applyAbortToNodes } from './run-store.mjs';
import { getGitStatusPaths } from './exec.mjs';
import { evaluateNodeCondition } from './conditions.mjs';
import { resolveFanOutItems, buildFanOutShardNode } from './fan-out.mjs';
import { scopesMayOverlap } from './write-scope.mjs';
import { evaluateBudget } from './budget.mjs';

export function expandFanOutNode(engine, parentNode, parentState, items) {
  const total = items.length;
  const shardNodes = items.map((item, idx) => buildFanOutShardNode(parentNode, item, idx, total));
  const shardIds = shardNodes.map((s) => s.id);

  const parentIdx = engine.dag.topologicalOrder.indexOf(parentNode.id);
  if (parentIdx >= 0) {
    engine.dag.topologicalOrder.splice(parentIdx, 0, ...shardIds);
  } else {
    engine.dag.topologicalOrder.push(...shardIds);
  }

  for (const origDep of parentNode.dependsOn || []) {
    const childrenSet = engine.dag.adjacencyList.get(origDep);
    if (childrenSet) {
      for (const sid of shardIds) childrenSet.add(sid);
    }
  }

  for (const shard of shardNodes) {
    engine.dag.nodes.push(shard);
    engine.dag.nodeMap.set(shard.id, shard);
    engine.dag.predecessorsMap.set(shard.id, [...shard.dependsOn]);
    engine.dag.adjacencyList.set(shard.id, new Set([parentNode.id]));
    engine.nodeStates.set(shard.id, {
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
  engine.dag.predecessorsMap.set(parentNode.id, [...parentNode.dependsOn]);
  parentState.fanOutExpanded = true;
  parentState.fanOutChildren = shardIds;

  engine._recordTransition(parentNode.id, NODE_STATUS.PENDING, NODE_STATUS.PENDING, {
    fanOutExpanded: true,
    children: shardIds,
  });
  for (const sid of shardIds) {
    engine._recordTransition(sid, NODE_STATUS.PENDING, NODE_STATUS.READY, {
      fanOutParent: parentNode.id,
    });
  }
}

/**
 * 调度单步推进（按拓扑序循环传播，确保条件跳过、动态 Fan-out 与失败沿链完整传递）
 */
export function stepScheduler(engine) {
  let changed = true;
  while (changed) {
    changed = false;
    const orderSnapshot = [...engine.dag.topologicalOrder];
    for (const id of orderSnapshot) {
      const state = engine.nodeStates.get(id);
      if (!state || state.status !== NODE_STATUS.PENDING) continue;
      const node = engine.dag.nodeMap.get(id);

      const preds = engine.dag.predecessorsMap.get(id) || [];
      let allSatisfied = true;
      let hasFailed = false;

      for (const predId of preds) {
        const predState = engine.nodeStates.get(predId);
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
        engine._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.SKIPPED, {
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
          const cNode = engine.dag.nodeMap.get(cid);
          const cState = engine.nodeStates.get(cid);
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
        engine._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.COMPLETED, {
          fanOutAggregated: true,
          shardCount: childrenIds.length,
        });
        changed = true;
        continue;
      }

      // 2. 条件边求值（不满足条件仅跳过当前节点，不阻断下游汇聚节点）
      if (node?.when) {
        const evalRes = evaluateNodeCondition(node.when, {
          nodeStates: engine.nodeStates,
          dag: engine.dag,
          node,
        });
        state.conditionEval = evalRes;
        if (!evalRes.matched) {
          state.status = NODE_STATUS.SKIPPED;
          state.skippedByCondition = true;
          state.skipReason = evalRes.reason;
          state.finishedAt = new Date().toISOString();
          engine._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.SKIPPED, {
            skippedByCondition: true,
            reason: evalRes.reason,
          });
          changed = true;
          continue;
        }
      }

      // 3. 动态 Fan-out 展开
      if (node?.fanOut && !state.fanOutExpanded) {
        const fanRes = resolveFanOutItems(node.fanOut, engine.nodeStates);
        if (!fanRes.ok) {
          state.status = NODE_STATUS.FAILED;
          state.error = `${fanRes.code}: ${fanRes.reason}`;
          state.finishedAt = new Date().toISOString();
          engine._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.FAILED, {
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
          engine._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.SKIPPED, {
            skippedByCondition: true,
            fanOutEmpty: true,
          });
          changed = true;
          continue;
        }
        engine._expandFanOutNode(node, state, fanRes.items);
        changed = true;
        continue;
      }

      state.status = NODE_STATUS.READY;
      engine._recordTransition(id, NODE_STATUS.PENDING, NODE_STATUS.READY);
      changed = true;
    }
  }
}

/**
 * 轮询磁盘快照，采纳其他进程通过 abortDagRun 写入的跨进程中止
 * （mtime 快查过滤自身写盘；读失败静默跳过本轮，不打扰主循环）
 */
export function pollExternalAbort(engine) {
  if (engine.status !== RUN_STATUS.RUNNING) return false;
  try {
    const stat = fs.statSync(engine.runFile);
    if (engine._lastPersistMtimeMs != null && !(stat.mtimeMs > engine._lastPersistMtimeMs)) {
      return false;
    }
    const disk = JSON.parse(fs.readFileSync(engine.runFile, 'utf8'));
    if (!disk || disk.status !== RUN_STATUS.ABORTED) return false;

    const now = new Date().toISOString();
    const diskNodes = disk.nodes && typeof disk.nodes === 'object' ? Object.values(disk.nodes) : [];
    const reason = diskNodes.find((n) => n && n.error)?.error || 'Aborted externally via run snapshot';
    // 文件 history 若比内存长（其他进程追加过），先采纳再补自己的一条，保证不重不漏
    if (Array.isArray(disk.history) && disk.history.length > engine.history.length) {
      engine.history = disk.history;
    }
    engine.status = RUN_STATUS.ABORTED;
    engine.finishedAt = now;
    engine.updatedAt = now;
    applyAbortToNodes(engine.nodeStates.values(), reason);
    engine.history.push({
      timestamp: now,
      nodeId: null,
      from: RUN_STATUS.RUNNING,
      to: RUN_STATUS.ABORTED,
      externalAbort: true,
      reason,
    });
    engine._persist();
    return true;
  } catch {
    return false;
  }
}

/**
 * 运行整个 DAG 流水线直至达到终态或挂起
 */
export async function runPipelineLoop(engine) {
  engine.status = RUN_STATUS.RUNNING;
  engine.startedAt = engine.startedAt || new Date().toISOString();
  engine.updatedAt = new Date().toISOString();

  if (engine.isolation.enabled) {
    engine.worktreeManager = new WorktreeSandboxManager({
      target: engine.target,
      runId: engine.runId,
    });
    try {
      const pre = await engine.worktreeManager.preflight({
        allowDirty: engine.isolation.allowDirty,
      });
      engine.worktreeBaseCommit = pre.baseCommit;
      engine.worktreeWarnings = pre.warnings;
      engine.mergeArbiter = new MergeArbiter({
        target: engine.target,
        runId: engine.runId,
        baseCommit: engine.worktreeBaseCommit,
        strategy: engine.isolation.strategy,
      });
    } catch (err) {
      engine.status = RUN_STATUS.FAILED;
      engine.finishedAt = new Date().toISOString();
      engine._persist();
      throw err;
    }
  }

  engine._persist();
  engine._gitBaseline = await getGitStatusPaths(engine.target);
  engine._claimedFiles = new Map();
  engine._nodeStartClaims = new Map();

  let abortPollTicks = 0;
  while (engine.status === RUN_STATUS.RUNNING) {
    engine._step();

    const budgetEval = evaluateBudget(engine.budgetConfig, engine.budgetState, { startedAt: engine.startedAt });
    if (budgetEval.exceeded) {
      engine.budgetState.exceeded = true;
      engine.budgetState.exceededReasons = budgetEval.reasons;
      engine.status = RUN_STATUS.SUSPENDED;
      engine._recordTransition(null, RUN_STATUS.RUNNING, RUN_STATUS.SUSPENDED, {
        code: 'BUDGET_EXCEEDED',
        reasons: budgetEval.reasons,
        budget: budgetEval,
      });
      break;
    }
    if (budgetEval.shouldDegrade && !engine.budgetState.degraded) {
      engine.budgetState.degraded = true;
      engine._recordTransition(null, RUN_STATUS.RUNNING, RUN_STATUS.RUNNING, {
        budgetDegraded: true,
        maxRatio: budgetEval.maxRatio,
      });
    }

    const readyNodes = [];
    for (const [id, state] of engine.nodeStates.entries()) {
      if (state.status === NODE_STATUS.READY) {
        readyNodes.push(id);
      }
    }

    const availableSlots = Math.max(0, engine.maxConcurrency - engine.activeRunners.size);
    const toDispatch = [];
    const runningIds = [...engine.activeRunners];
    for (const candidateId of readyNodes) {
      if (toDispatch.length >= availableSlots) break;
      const candScope = engine.dag.nodeMap.get(candidateId)?.writeScope;
      let blockedBy = null;
      if (Array.isArray(candScope) && candScope.length > 0) {
        for (const activeId of [...runningIds, ...toDispatch]) {
          const activeScope = engine.dag.nodeMap.get(activeId)?.writeScope;
          if (scopesMayOverlap(candScope, activeScope)) {
            blockedBy = activeId;
            break;
          }
        }
      }
      if (blockedBy) {
        const pairKey = `${candidateId}<-${blockedBy}`;
        if (!engine._deferredScopePairs.has(pairKey)) {
          engine._deferredScopePairs.add(pairKey);
          engine._recordTransition(candidateId, NODE_STATUS.READY, NODE_STATUS.READY, {
            writeScopeSerialized: true,
            blockedBy,
          });
        }
        continue;
      }
      toDispatch.push(candidateId);
    }

    for (const nodeId of toDispatch) {
      if (engine.status !== RUN_STATUS.RUNNING) break;
      const p = engine._executeNode(nodeId).finally(() => {
        engine.inFlight.delete(nodeId);
      });
      engine.inFlight.set(nodeId, p);
    }

    if (engine.status !== RUN_STATUS.RUNNING) {
      break;
    }

    if (engine.activeRunners.size === 0 && readyNodes.length === 0) {
      let hasRejected = false;
      let hasFailedOrBlocked = false;
      let hasAwaitingApproval = false;
      let allTerminal = true;

      for (const state of engine.nodeStates.values()) {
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
        engine.status = RUN_STATUS.SUSPENDED;
      } else if (hasRejected) {
        engine.status = RUN_STATUS.REJECTED;
        engine.finishedAt = new Date().toISOString();
      } else {
        engine.status = allTerminal && !hasFailedOrBlocked ? RUN_STATUS.COMPLETED : RUN_STATUS.FAILED;
        engine.finishedAt = new Date().toISOString();
      }
      engine._persist();
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 20));

    abortPollTicks += 1;
    // 每 25 个 20ms 轮询（约 500ms）做一次外部中止快查
    if (abortPollTicks >= 25) {
      abortPollTicks = 0;
      if (engine._pollExternalAbort()) break;
    }
  }

  if (engine.inFlight.size > 0) {
    await Promise.allSettled([...engine.inFlight.values()]);
    engine._persist();
  }

  return {
    runId: engine.runId,
    status: engine.status,
    startedAt: engine.startedAt,
    finishedAt: engine.finishedAt,
    nodes: Object.fromEntries(engine.nodeStates.entries()),
    isolation: engine.getIsolationSummary(),
    budget: {
      config: engine.budgetConfig,
      state: engine.budgetState,
    },
    writeScopeConflicts: engine.writeScopeConflicts,
    history: engine.history,
    persistError: engine.persistError,
  };
}
