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
import {
  evaluateExecutionAllowed,
  recordCircuitFailure,
} from '../../governance/runtime-defense.mjs';

function guardHealingSubnodePre(engine, subNode, content) {
  const runtimeCheck = evaluateExecutionAllowed(engine.target, {
    taskId: `${engine.runId}:${subNode.id}`,
    tool: `dag-node:${subNode.role || subNode.id}`,
    content: content || null,
  });
  if (!runtimeCheck.allowed) {
    return {
      allowed: false,
      code: runtimeCheck.decision || 'RUNTIME_DEFENSE_BLOCKED',
      reason: runtimeCheck.reason,
      rejectedByRole: 'runtime-defense',
    };
  }
  const contractCheck = engine._verifyNodeContract(subNode);
  if (!contractCheck.allowed) {
    return {
      allowed: false,
      code: contractCheck.code || 'CONTRACT_INVALID',
      reason: contractCheck.reason,
      rejectedByRole: 'system',
    };
  }
  return { allowed: true };
}

function guardHealingSubnodePost(engine, subNode, subResult, touchedFiles = []) {
  if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
    const boundary = engine._enforcePostBoundary(subNode, touchedFiles);
    if (!boundary.allowed) {
      recordCircuitFailure(engine.target, {
        reason: boundary.reason,
        details: { runId: engine.runId, nodeId: subNode.id, role: subNode.role, touchedFiles },
      });
      return {
        allowed: false,
        code: boundary.code || 'PATH_BOUNDARY_VIOLATION',
        reason: boundary.reason,
        rejectedByRole: 'gateway',
      };
    }
  }
  return engine._enforcePostRuntimeDefense(subNode, subResult, touchedFiles);
}

async function captureWorktreeSnapshot(engine, worktreePath) {
  if (!worktreePath || !engine.worktreeManager) return null;
  return engine.worktreeManager.captureChanges({
    worktreePath,
    baseCommit: engine.worktreeBaseCommit,
  });
}

function diffNewPaths(beforeSet, afterCaptured, explicitTouched = []) {
  const out = new Set();
  for (const p of Array.isArray(explicitTouched) ? explicitTouched : []) {
    if (p) out.add(String(p));
  }
  for (const p of afterCaptured?.touchedFiles || []) {
    if (p && !beforeSet?.has(p)) {
      out.add(p);
    }
  }
  return [...out];
}

function finalizeBlockedHealing({
  engine,
  node,
  state,
  ticket,
  plan,
  classification,
  currentAttempt,
  block,
  mergeConflicted = false,
  conflicts = null,
  settlePrescription,
}) {
  state.status = NODE_STATUS.BLOCKED;
  state.blockReason = block.reason;
  state.finishedAt = new Date().toISOString();

  if (ticket) {
    ticket.status = TICKET_STATUS.REJECTED;
    ticket.rejection = {
      rejectedByRole: block.rejectedByRole,
      rejectedByNode: node.id,
      reason: block.reason,
      defectFingerprints: [block.code],
      ...(conflicts ? { conflicts } : {}),
      timestamp: new Date().toISOString(),
    };
    ticket.updatedAt = new Date().toISOString();
    engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
  }

  const healingRecord = {
    targetNodeId: node.id,
    attempt: currentAttempt,
    planId: plan.planId,
    category: classification.category,
    status: HEALING_STATUS.FAILED,
    blockCode: block.code,
    reason: block.reason,
    signatures: classification.signatures,
    failingFiles: classification.failingFiles || [],
    summary: classification.summary || '',
    remediationIntent: plan.remediationIntent || '',
    appliedPrescriptionIds: [],
    createdAt: new Date().toISOString(),
  };
  engine.healingRecords.push(healingRecord);
  saveHealingRecord(engine.target, engine.runId, healingRecord);

  settlePrescription(false);
  engine._recordTransition(node.id, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
    selfHealingBlocked: true,
    code: block.code,
    reason: block.reason,
    ...(conflicts ? { conflicts } : {}),
  });

  return {
    healed: false,
    blocked: true,
    mergeConflicted,
    code: block.code,
    reason: block.reason,
  };
}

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
    target: engine.target,
    runId: engine.runId,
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

  const sandbox = errorContext.sandbox || null;
  const healCwd = sandbox?.worktreePath || state.worktreePath || engine.target;
  const healWorktree = (sandbox?.worktreePath || state.worktreePath)
    ? { path: sandbox?.worktreePath || state.worktreePath, baseCommit: engine.worktreeBaseCommit }
    : null;

  try {
    // 执行诊断子节点（经过运行时防线与角色契约守卫）
    const diagPre = guardHealingSubnodePre(engine, diagNode, plan.remediationPrompt);
    if (!diagPre.allowed) {
      return finalizeBlockedHealing({
        engine, node, state, ticket, plan, classification, currentAttempt,
        block: diagPre, settlePrescription,
      });
    }

    const beforeDiag = healWorktree?.path
      ? new Set((await captureWorktreeSnapshot(engine, healWorktree.path))?.touchedFiles || [])
      : null;

    const diagResult = await engine.executor(diagNode, {
      ticket,
      runId: engine.runId,
      target: engine.target,
      cwd: healCwd,
      worktree: healWorktree,
      attempts: 1,
      healingPlan: plan,
    });

    const afterDiag = healWorktree?.path
      ? await captureWorktreeSnapshot(engine, healWorktree.path)
      : null;
    const diagTouched = diffNewPaths(beforeDiag, afterDiag, diagResult?.touchedFiles);
    const diagPost = guardHealingSubnodePost(engine, diagNode, diagResult, diagTouched);
    if (!diagPost.allowed) {
      return finalizeBlockedHealing({
        engine, node, state, ticket, plan, classification, currentAttempt,
        block: diagPost,
        settlePrescription,
      });
    }

    if (!diagResult?.ok) {
      settlePrescription(false);
      return false;
    }

    // 执行修复子节点（经过运行时防线、角色契约与后置路径边界守卫）
    const fixContent = [plan.remediationPrompt, diagResult?.summary, diagResult?.output]
      .filter(Boolean)
      .join('\n');
    const fixPre = guardHealingSubnodePre(engine, fixNode, fixContent);
    if (!fixPre.allowed) {
      return finalizeBlockedHealing({
        engine, node, state, ticket, plan, classification, currentAttempt,
        block: fixPre, settlePrescription,
      });
    }

    const beforeFix = healWorktree?.path
      ? new Set((await captureWorktreeSnapshot(engine, healWorktree.path))?.touchedFiles || [])
      : null;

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

    const afterFix = healWorktree?.path
      ? await captureWorktreeSnapshot(engine, healWorktree.path)
      : null;
    const fixTouched = diffNewPaths(beforeFix, afterFix, fixResult?.touchedFiles);
    const fixPost = guardHealingSubnodePost(engine, fixNode, fixResult, fixTouched);
    if (!fixPost.allowed) {
      return finalizeBlockedHealing({
        engine, node, state, ticket, plan, classification, currentAttempt,
        block: fixPost,
        settlePrescription,
      });
    }

    if (!fixResult?.ok) {
      settlePrescription(false);
      return false;
    }

    // 6. 执行修复后重新验证（Re-verification）
    const verifyPre = guardHealingSubnodePre(
      engine,
      node,
      [node.description, node.command].filter(Boolean).join('\n'),
    );
    if (!verifyPre.allowed) {
      return finalizeBlockedHealing({
        engine, node, state, ticket, plan, classification, currentAttempt,
        block: verifyPre, settlePrescription,
      });
    }

    const beforeVerify = healWorktree?.path
      ? new Set((await captureWorktreeSnapshot(engine, healWorktree.path))?.touchedFiles || [])
      : null;
    // 非 worktree 模式下默认 run-script 的 touchedFiles 是相对 run 基线的认领差集，
    // 会包含本节点自身已完成边界校验的改动。只减去「本节点已拥有」的路径
    // （原执行 state.touchedFiles + 修复步骤 fixTouched）；绝不能减去全局 _claimedFiles，
    // 否则验证步骤改写其他节点先前认领的文件会被误放行。
    const nodeOwnedFiles = new Set([
      ...(Array.isArray(state.touchedFiles) ? state.touchedFiles.map(String) : []),
      ...fixTouched.map(String),
    ]);

    const verifyResult = await engine.executor(node, {
      ticket,
      runId: engine.runId,
      target: engine.target,
      cwd: healCwd,
      worktree: healWorktree,
      attempts: state.attempts + 1,
      isHealingVerification: true,
    });

    // 验证步骤同样可能被注入污染或越界写：必须在合并/标记 healed 之前过防线。
    const afterVerify = healWorktree?.path
      ? await captureWorktreeSnapshot(engine, healWorktree.path)
      : null;
    let verifyTouched = diffNewPaths(beforeVerify, afterVerify, verifyResult?.touchedFiles);
    if (!healWorktree?.path) {
      // 验证步骤显式上报或本次新改的路径必须保留；只排除本节点已通过边界校验的旧路径。
      verifyTouched = verifyTouched.filter((p) => !nodeOwnedFiles.has(String(p)));
    }
    const verifyPost = guardHealingSubnodePost(engine, node, verifyResult, verifyTouched);
    if (!verifyPost.allowed) {
      return finalizeBlockedHealing({
        engine, node, state, ticket, plan, classification, currentAttempt,
        block: verifyPost,
        settlePrescription,
      });
    }

    if (verifyResult?.ok) {
      let merged = false;
      let finalTouched = [];

      if (healWorktree?.path && engine.mergeArbiter) {
        const finalChanges = (await captureWorktreeSnapshot(engine, healWorktree.path)) || {
          added: [],
          modified: [],
          deleted: [],
          touchedFiles: fixTouched,
        };
        const mergeResult = await engine.mergeArbiter.enqueueMerge({
          nodeId: node.id,
          role: fixNode.role || node.role,
          worktreePath: healWorktree.path,
          changes: finalChanges,
        });
        state.mergeOutcome = mergeResult.outcome;
        if (!mergeResult.ok) {
          return finalizeBlockedHealing({
            engine, node, state, ticket, plan, classification, currentAttempt,
            block: {
              code: mergeResult.code || 'WORKTREE_MERGE_CONFLICT',
              reason: mergeResult.reason,
              rejectedByRole: 'arbiter',
            },
            mergeConflicted: true,
            conflicts: mergeResult.conflicts || [],
            settlePrescription,
          });
        }
        merged = true;
        finalTouched = finalChanges.touchedFiles || fixTouched;
      } else {
        finalTouched = [...new Set([
          ...(state.touchedFiles || []),
          ...fixTouched,
          ...(Array.isArray(verifyResult.touchedFiles) ? verifyResult.touchedFiles : []),
        ])];
      }

      state.touchedFiles = finalTouched;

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

      Object.assign(state, spliced);
      state.status = NODE_STATUS.COMPLETED;
      state.healed = true;
      state.healingPlanId = plan.planId;
      state.finishedAt = new Date().toISOString();
      if (engine.nodeStates && typeof engine.nodeStates.set === 'function') {
        engine.nodeStates.set(node.id, state);
      }
      if (ticket) {
        ticket.status = TICKET_STATUS.COMPLETED;
        ticket.deliverables = {
          summary: `Node ${node.id} healed successfully via plan ${plan.planId}`,
          artifacts: spliced.artifacts,
          evidence: { healed: true, testPassed: true },
          touchedFiles: finalTouched,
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
        ...(state.mergeOutcome ? { mergeOutcome: state.mergeOutcome } : {}),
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
        ...(state.mergeOutcome ? { mergeOutcome: state.mergeOutcome } : {}),
      });

      return { healed: true, merged };
    }

    settlePrescription(false);
    return false;
  } catch {
    settlePrescription(false);
    return false;
  }
}
