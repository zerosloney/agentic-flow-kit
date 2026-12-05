import {
  evaluateExecutionAllowed,
  recordCircuitFailure,
} from '../../governance/runtime-defense.mjs';
import { TICKET_STATUS } from '../ticket-router.mjs';
import { MERGE_STRATEGY, CLEANUP_POLICY } from '../worktree-arbiter.mjs';
import { NODE_STATUS, RUN_STATUS } from './constants.mjs';
import { recordNodeBudgetUsage } from './budget.mjs';

function blockNodeWithTicket(engine, nodeId, state, ticket, {
  rejectedByRole,
  code,
  reason,
  fingerprintCode,
  conflicts = null,
}) {
  const now = new Date().toISOString();
  state.status = NODE_STATUS.BLOCKED;
  state.blockReason = reason;
  state.finishedAt = now;
  ticket.status = TICKET_STATUS.REJECTED;
  ticket.rejection = {
    rejectedByRole,
    rejectedByNode: nodeId,
    reason,
    defectFingerprints: [fingerprintCode],
    ...(conflicts ? { conflicts } : {}),
    timestamp: now,
  };
  ticket.updatedAt = now;
  engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
  engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.BLOCKED, {
    code,
    reason,
    ...(conflicts ? { conflicts } : {}),
  });
}

async function tryResolveMergeConflict(engine, nodeId, node, sandbox, execCtx, mergeResult) {
  if (
    engine.isolation.strategy !== MERGE_STRATEGY.RESOLVER
    || !Array.isArray(mergeResult.conflicts)
    || mergeResult.conflicts.length === 0
    || !mergeResult.conflicts.every((c) => c?.type === 'content_conflict')
  ) {
    return { resolved: false };
  }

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
    const resolveRes = await engine.executor(resolverNode, {
      ...execCtx,
      conflicts: mergeResult.conflicts,
    });
    const resolvedMap = resolveRes?.ok ? resolveRes?.outputs?.resolvedFiles : null;
    if (resolvedMap && typeof resolvedMap === 'object' && !Array.isArray(resolvedMap)) {
      const boundaryCheck = engine._enforcePostBoundary(node, Object.keys(resolvedMap));
      if (boundaryCheck.allowed) {
        // 消解结果会直接写入主工作区：resolved 文件内容也属于不可信 AI 输出，
        // 必须先做运行时污点扫描；命中 critical 注入时 fail-closed，禁止落盘。
        const resolvedPaths = Object.keys(resolvedMap);
        const resolvedContent = Object.values(resolvedMap)
          .filter((content) => typeof content === 'string')
          .join('\n');
        const postRuntime = engine._enforcePostRuntimeDefense(
          resolverNode,
          {
            ...resolveRes,
            summary: [resolveRes?.summary, resolvedContent]
              .filter((v) => typeof v === 'string' && v)
              .join('\n'),
            output: [resolveRes?.output, resolvedContent]
              .filter((v) => typeof v === 'string' && v)
              .join('\n'),
          },
          resolvedPaths,
        );
        if (!postRuntime.allowed) {
          return {
            resolved: false,
            blocked: { code: postRuntime.code, reason: postRuntime.reason },
          };
        }
        const applied = engine.mergeArbiter.applyResolvedFiles({
          nodeId,
          role: node.role,
          worktreePath: sandbox.worktreePath,
          resolvedFilesMap: resolvedMap,
          conflicts: mergeResult.conflicts,
        });
        if (applied.ok) {
          return { resolved: true, outcome: applied.outcome };
        }
      }
    }
  } catch {
    // 消解异常回退至标准冲突阻断（fail-closed）
  }

  return { resolved: false };
}

async function cleanupNodeSandbox(engine, nodeId, sandbox, { mergedSuccessfully, mergeConflicted }) {
  if (!sandbox || !engine.worktreeManager) return;
  const policy = engine.isolation.cleanup;
  try {
    if (policy === CLEANUP_POLICY.ALWAYS) {
      await engine.worktreeManager.teardown({
        runId: engine.runId,
        nodeId,
        worktreePath: sandbox.worktreePath,
        status: mergedSuccessfully ? 'merged' : (mergeConflicted ? 'conflicted' : 'removed'),
      });
    } else if (policy === CLEANUP_POLICY.ON_SUCCESS) {
      if (mergedSuccessfully) {
        await engine.worktreeManager.teardown({
          runId: engine.runId,
          nodeId,
          worktreePath: sandbox.worktreePath,
          status: 'merged',
        });
      } else {
        engine.worktreeManager.markSandboxStatus({
          runId: engine.runId,
          nodeId,
          status: mergeConflicted ? 'conflicted' : 'retained',
        });
      }
    } else {
      engine.worktreeManager.markSandboxStatus({
        runId: engine.runId,
        nodeId,
        status: mergeConflicted ? 'conflicted' : 'retained',
      });
    }
  } catch {
    // 清理失败不覆盖主流程状态
  }
}

/**
 * 启动单个节点的异步执行
 */
export async function executeNodeStep(engine, nodeId) {
  const node = engine.dag.nodeMap.get(nodeId);
  const state = engine.nodeStates.get(nodeId);
  if (!node || !state || engine.status !== RUN_STATUS.RUNNING) return;

  state.status = NODE_STATUS.RUNNING;
  state.startedAt = new Date().toISOString();
  state.attempts += 1;
  engine.activeRunners.add(nodeId);
  engine._nodeStartClaims.set(nodeId, new Map(engine._claimedFiles));
  engine._recordTransition(nodeId, NODE_STATUS.READY, NODE_STATUS.RUNNING, { attempt: state.attempts });

  let sandbox = null;
  let mergedSuccessfully = false;
  let mergeConflicted = false;

  try {
    // 1. 收集依赖上游已完成的工单并装配本节点专属工单
    const upstreamNodeIds = node.dependsOn || [];
    const upstreamTickets = upstreamNodeIds
      .map((upId) => engine.tickets.get(upId))
      .filter(Boolean);

    const ticket = engine.ticketRouter.assembleTicket({
      runId: engine.runId,
      node,
      upstreamTickets,
      contracts: engine._resolveContracts(),
      target: engine.target,
      options: { tokenBudget: engine.tokenBudget },
    });
    engine.tickets.set(nodeId, ticket);
    engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);

    // 运行时防御前置拦截：熔断器 OPEN 或高危指令污点直接阻断节点执行
    const runtimeContent = [
      node.description,
      node.command,
      ticket?.intent?.goal,
      ticket?.deliverables?.summary,
    ].filter(Boolean).join('\n') || null;
    const runtimeCheck = evaluateExecutionAllowed(engine.target, {
      taskId: `${engine.runId}:${nodeId}`,
      tool: `dag-node:${node.role || nodeId}`,
      content: runtimeContent,
    });
    if (!runtimeCheck.allowed) {
      const code = runtimeCheck.decision || 'RUNTIME_DEFENSE_BLOCKED';
      blockNodeWithTicket(engine, nodeId, state, ticket, {
        rejectedByRole: 'runtime-defense',
        code,
        reason: runtimeCheck.reason,
        fingerprintCode: code,
      });
      return;
    }

    const contractCheck = engine._verifyNodeContract(node);
    if (!contractCheck.allowed) {
      blockNodeWithTicket(engine, nodeId, state, ticket, {
        rejectedByRole: 'system',
        code: contractCheck.code,
        reason: contractCheck.reason,
        fingerprintCode: contractCheck.code || 'CONTRACT_INVALID',
      });
      return;
    }

    if (node.role === 'reviewer') {
      const heteroCheck = engine._verifyReviewHeterogeneity(node);
      if (!heteroCheck.allowed) {
        blockNodeWithTicket(engine, nodeId, state, ticket, {
          rejectedByRole: 'gateway',
          code: heteroCheck.code,
          reason: heteroCheck.reason,
          fingerprintCode: heteroCheck.code || 'HOMOGENEOUS_REVIEW_PROHIBITED',
        });
        return;
      }
    }

    const handoffCheck = engine._verifyPreHandoff(node);
    if (!handoffCheck.allowed) {
      blockNodeWithTicket(engine, nodeId, state, ticket, {
        rejectedByRole: 'gateway',
        code: handoffCheck.code,
        reason: handoffCheck.reason,
        fingerprintCode: handoffCheck.code || 'HANDOFF_INVALID',
      });
      return;
    }

    if (Array.isArray(handoffCheck.handoffIds) && handoffCheck.handoffIds.length > 0) {
      ticket.handoffRefs = handoffCheck.handoffIds;
      ticket.updatedAt = new Date().toISOString();
      engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
    }

    if (engine._shouldIsolateNode(node) && engine.worktreeManager && engine.worktreeBaseCommit) {
      sandbox = await engine.worktreeManager.provision({
        runId: engine.runId,
        nodeId,
        baseCommit: engine.worktreeBaseCommit,
      });
      state.worktreePath = sandbox.worktreePath;
    }

    const execCtx = {
      ticket,
      runId: engine.runId,
      target: engine.target,
      cwd: sandbox ? sandbox.worktreePath : engine.target,
      worktree: sandbox ? { path: sandbox.worktreePath, baseCommit: engine.worktreeBaseCommit } : null,
      attempts: state.attempts,
      budgetDegraded: Boolean(engine.budgetState?.degraded),
    };
    const nodeExecStartMs = Date.now();
    let execResult;
    try {
      // 人工审批节点始终由引擎内核确定性挂起，不允许任何自定义 executor 旁路自动放行
      execResult = node.action === 'human-approval'
        ? await engine._defaultExecutor(node, execCtx)
        : await engine.executor(node, execCtx);
    } finally {
      // H2：executor 抛出也要先入账节点预算，再向上传播异常。
      recordNodeBudgetUsage(engine.budgetState, nodeId, {
        durationMs: Date.now() - nodeExecStartMs,
        usage: execResult?.usage || null,
      });
    }

    if (engine.status === RUN_STATUS.ABORTED) {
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
      engine.status = RUN_STATUS.SUSPENDED;
      engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.AWAITING_APPROVAL, {
        awaitingApproval: true,
        prompt: state.approval.prompt,
        requiredApprover: state.approval.requiredApprover,
      });
      return;
    }

    if (execResult.suspended) {
      engine.status = RUN_STATUS.SUSPENDED;
      state.status = NODE_STATUS.READY;
      engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.READY, {
        suspended: true,
        reason: execResult.reason,
      });
      return;
    }

    let capturedChanges = null;
    if (sandbox && engine.worktreeManager) {
      capturedChanges = await engine.worktreeManager.captureChanges({
        worktreePath: sandbox.worktreePath,
        baseCommit: engine.worktreeBaseCommit,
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
      const boundaryCheck = engine._enforcePostBoundary(node, touched);
      if (!boundaryCheck.allowed) {
        recordCircuitFailure(engine.target, {
          reason: boundaryCheck.reason,
          details: { runId: engine.runId, nodeId, role: node.role, touchedFiles: touched },
        });
        blockNodeWithTicket(engine, nodeId, state, ticket, {
          rejectedByRole: 'gateway',
          code: boundaryCheck.code,
          reason: boundaryCheck.reason,
          fingerprintCode: boundaryCheck.code || 'PATH_BOUNDARY_VIOLATION',
        });
        return;
      }
    }

    const postRuntime = engine._enforcePostRuntimeDefense(node, execResult, touched);
    if (!postRuntime.allowed) {
      blockNodeWithTicket(engine, nodeId, state, ticket, {
        rejectedByRole: postRuntime.rejectedByRole || 'runtime-defense',
        code: postRuntime.code,
        reason: postRuntime.reason,
        fingerprintCode: postRuntime.code || 'RUNTIME_DEFENSE_BLOCKED',
      });
      return;
    }

    if (postRuntime.sanitized) {
      // 失败脚本的注入片段已在进入 retry / self-healing 前脱敏；留下可审计标记但不产生活跃污点。
      state.taintSanitized = true;
      state.taintRedactedFindings = postRuntime.findings.map((f) => f.id);
      engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.RUNNING, {
        taintSanitized: true,
        findings: state.taintRedactedFindings,
      });
    }

    if (execResult.rejected) {
      engine.ticketRouter.rejectTicket(ticket, execResult.rejection || {});
      engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);

      const maxAttempts = node.retry?.maxAttempts || 0;
      if (!execResult.fatal && state.attempts < maxAttempts) {
        const backoffMs = node.retry?.backoffMs ?? 500;
        if (backoffMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
        if (engine.status === RUN_STATUS.ABORTED) {
          return;
        }
        state.status = NODE_STATUS.READY;
        engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.READY, {
          rejected: true,
          attempts: state.attempts,
          rejection: ticket.rejection,
        });
        return;
      }

      if (engine.selfHeal.enabled) {
        const healOutcome = await engine._attemptSelfHealing(node, state, ticket, {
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
      engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.FAILED, {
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
      engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);

      const maxAttempts = node.retry?.maxAttempts || 0;
      if (!execResult.fatal && state.attempts < maxAttempts) {
        const backoffMs = node.retry?.backoffMs ?? 500;
        if (backoffMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
        if (engine.status === RUN_STATUS.ABORTED) {
          return;
        }
        state.status = NODE_STATUS.READY;
        engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.READY, {
          retryWait: true,
          attempts: state.attempts,
          maxAttempts,
        });
        return;
      }

      if (engine.selfHeal.enabled) {
        const healOutcome = await engine._attemptSelfHealing(node, state, ticket, {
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
      engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.FAILED, {
        error: state.error,
        ...(failureCode ? { code: failureCode } : {}),
      });
      return;
    }

    let mergeOutcome = null;
    if (sandbox && engine.mergeArbiter) {
      const mergeResult = await engine.mergeArbiter.enqueueMerge({
        nodeId,
        role: node.role,
        worktreePath: sandbox.worktreePath,
        changes: capturedChanges || { added: [], modified: [], deleted: [], touchedFiles: [] },
      });
      mergeOutcome = mergeResult.outcome;
      state.mergeOutcome = mergeOutcome;
      if (!mergeResult.ok) {
        const semantic = await tryResolveMergeConflict(engine, nodeId, node, sandbox, execCtx, mergeResult);
        if (semantic.resolved) {
          mergeOutcome = semantic.outcome;
          state.mergeOutcome = mergeOutcome;
          mergedSuccessfully = true;
        } else {
          mergeConflicted = true;
          const blockCode = semantic.blocked?.code || mergeResult.code || 'WORKTREE_MERGE_CONFLICT';
          const blockReason = semantic.blocked?.reason || mergeResult.reason;
          blockNodeWithTicket(engine, nodeId, state, ticket, {
            rejectedByRole: semantic.blocked ? 'runtime-defense' : 'arbiter',
            code: blockCode,
            reason: blockReason,
            fingerprintCode: blockCode,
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
    engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
    engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.COMPLETED, {
      ticketId: ticket.ticketId,
      ...(mergeOutcome ? { mergeOutcome } : {}),
    });
  } catch (err) {
    if (engine.status === RUN_STATUS.ABORTED) {
      return;
    }
    if (engine.tickets.has(nodeId)) {
      const ticket = engine.tickets.get(nodeId);
      ticket.status = TICKET_STATUS.REJECTED;
      ticket.rejection = {
        rejectedByRole: 'system',
        rejectedByNode: nodeId,
        reason: err.message,
        defectFingerprints: ['UNEXPECTED_ERROR'],
        timestamp: new Date().toISOString(),
      };
      ticket.updatedAt = new Date().toISOString();
      engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
    }
    if (engine.selfHeal.enabled) {
      const ticket = engine.tickets.get(nodeId);
      const healOutcome = await engine._attemptSelfHealing(node, state, ticket, {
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
    engine._recordTransition(nodeId, NODE_STATUS.RUNNING, NODE_STATUS.FAILED, { error: err.message });
  } finally {
    await cleanupNodeSandbox(engine, nodeId, sandbox, { mergedSuccessfully, mergeConflicted });
    engine._nodeStartClaims.delete(nodeId);
    engine.activeRunners.delete(nodeId);
  }
}
