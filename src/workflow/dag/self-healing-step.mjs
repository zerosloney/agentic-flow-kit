import {
  HEALING_STATUS,
  FailureClassifier,
  HealingPlanGenerator,
  HealingSubgraphInjector,
  saveHealingRecord,
} from '../self-healing.mjs';
import {
  loadPrescriptionStore,
  matchPrescriptionsForFailure,
  recordDagHealingOutcome,
} from '../prescription-flywheel.mjs';
import { TICKET_STATUS } from '../ticket-router.mjs';
import { NODE_STATUS } from './constants.mjs';

/**
 * 尝试对失败的节点执行自动化诊断与动态重规划自愈（DagEngine._attemptSelfHealing 的实现）
 */
export async function attemptSelfHealing(engine, node, state, ticket, errorContext = {}) {
  if (!engine.selfHeal?.enabled) return false;

  // 默认执行器只认 noop/work-order/run-script/gate，未挂接 customExecutor 或 agentExecutor 时无法执行 diagnose/patch 子节点：
  // 注入必然 fatal 且留下误导记录，改为记录 SKIPPED、不消耗自愈预算，节点按正常失败路径走 FAILED
  if (!engine._customExecutor && !engine._agentExecutor) {
    const healingRecord = {
      targetNodeId: node.id,
      attempt: 1,
      status: HEALING_STATUS.SKIPPED,
      reason: 'Self-healing requires an agent-driven custom executor; the default shell executor cannot run diagnose/patch healing subnodes',
      createdAt: new Date().toISOString(),
    };
    engine.healingRecords.push(healingRecord);
    saveHealingRecord(engine.target, engine.runId, healingRecord);
    engine._recordTransition(node.id, NODE_STATUS.RUNNING, NODE_STATUS.RUNNING, {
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
  const budgetCheck = engine.healingGuard.canHeal({ nodeId: node.id });
  if (!budgetCheck.allowed) {
    state.healingBudgetExceeded = true;
    state.healingBudgetReason = budgetCheck.reason;
    return false;
  }

  // 3. 检查振荡与死循环
  const oscCheck = engine.healingGuard.isOscillating({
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
  const store = loadPrescriptionStore(engine.target);
  const matchedPrescriptions = matchPrescriptionsForFailure(store, {
    classification,
    failingFiles: classification.failingFiles || [],
  });
  const matchedPrescriptionIds = matchedPrescriptions.map((rx) => rx.id);

  // 4. 生成自愈方案（注入历史处方）
  const plan = HealingPlanGenerator.generatePlan({
    runId: engine.runId,
    node,
    classification,
    ticket,
    attempt: currentAttempt,
    matchedPrescriptions,
  });

  engine.healingGuard.recordAttempt({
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

  engine._recordTransition(node.id, NODE_STATUS.RUNNING, NODE_STATUS.RUNNING, {
    selfHealingInjected: true,
    planId: plan.planId,
    attempt: currentAttempt,
    category: classification.category,
  });

  // 处方库回写失败（磁盘只读、路径被占等）不得改变自愈结论
  const settlePrescription = (succeeded) => {
    try {
      recordDagHealingOutcome(engine.target, {
        runId: engine.runId,
        classification,
        plan,
        succeeded,
        matchedPrescriptionIds,
      });
    } catch (err) {
      console.warn(`[dag-engine] 处方回写失败（不影响自愈结论）：${err.message}`);
    }
  };

  const healCwd = state.worktreePath || engine.target;
  const healWorktree = state.worktreePath
    ? { path: state.worktreePath, baseCommit: engine.worktreeBaseCommit }
    : null;

  try {
    // 执行诊断子节点
    const diagResult = await engine.executor(diagNode, {
      ticket,
      runId: engine.runId,
      target: engine.target,
      cwd: healCwd,
      worktree: healWorktree,
      attempts: 1,
      healingPlan: plan,
    });

    if (!diagResult?.ok) {
      settlePrescription(false);
      return false;
    }

    // 执行修复子节点
    const fixResult = await engine.executor(fixNode, {
      ticket,
      runId: engine.runId,
      target: engine.target,
      cwd: healCwd,
      worktree: healWorktree,
      attempts: 1,
      healingPlan: plan,
      diagResult,
    });

    if (!fixResult?.ok) {
      settlePrescription(false);
      return false;
    }

    // 6. 执行修复后重新验证（Re-verification）
    const verifyResult = await engine.executor(node, {
      ticket,
      runId: engine.runId,
      target: engine.target,
      cwd: healCwd,
      worktree: healWorktree,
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
        dagContext: { nodeResults: engine.nodeStates },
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
        engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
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
      engine.healingRecords.push(healingRecord);
      saveHealingRecord(engine.target, engine.runId, healingRecord);

      // 将成功经验与命中反馈沉淀回 .agents/notes/prescriptions.json 进化飞轮
      settlePrescription(true);

      engine._recordTransition(node.id, NODE_STATUS.RUNNING, NODE_STATUS.COMPLETED, {
        healed: true,
        planId: plan.planId,
        attempt: currentAttempt,
      });

      return true;
    }

    settlePrescription(false);
    return false;
  } catch {
    settlePrescription(false);
    return false;
  }
}
