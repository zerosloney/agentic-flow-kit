import { TICKET_STATUS } from '../ticket-router.mjs';
import { NODE_STATUS, RUN_STATUS } from './constants.mjs';

/**
 * 列出当前处于等待人工审批状态的节点列表
 */
export function getPendingApprovals(engine) {
  const pending = [];
  for (const [nodeId, state] of engine.nodeStates.entries()) {
    if (state?.status === NODE_STATUS.AWAITING_APPROVAL) {
      const node = engine.dag.nodeMap.get(nodeId);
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

export function requireAwaitingApprovalNode(engine, nodeId) {
  const state = engine.nodeStates.get(nodeId);
  if (!state) {
    const err = new Error(`Node '${nodeId}' not found in DAG run '${engine.runId}'`);
    err.code = 'BAD_ARGS';
    throw err;
  }
  if (state.status !== NODE_STATUS.AWAITING_APPROVAL) {
    const err = new Error(`Node '${nodeId}' is in status '${state.status}', not '${NODE_STATUS.AWAITING_APPROVAL}'`);
    err.code = 'BAD_ARGS';
    throw err;
  }
  return { node: engine.dag.nodeMap.get(nodeId), state };
}

/**
 * 批准处于 AWAITING_APPROVAL 状态的节点
 */
export function approveNode(engine, nodeId, { approver = null, comment = null } = {}) {
  const { node, state } = engine._requireAwaitingApprovalNode(nodeId);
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

  const ticket = engine.tickets.get(nodeId);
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
    engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
  }

  engine._recordTransition(nodeId, NODE_STATUS.AWAITING_APPROVAL, NODE_STATUS.COMPLETED, {
    decision: 'approved',
    approver: resolvedApprover,
    ...(resolvedComment ? { comment: resolvedComment } : {}),
  });

  return {
    runId: engine.runId,
    nodeId,
    decision: 'approved',
    approval: state.approval,
  };
}

/**
 * 驳回处于 AWAITING_APPROVAL 状态的节点，阻断下游并将流水线置为 REJECTED 终态
 */
export function rejectNode(engine, nodeId, { approver = null, comment = null } = {}) {
  const { state } = engine._requireAwaitingApprovalNode(nodeId);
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

  const ticket = engine.tickets.get(nodeId);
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
    engine.ticketRouter.saveTicket(engine.target, engine.runId, ticket);
  }

  engine._step();
  engine.status = RUN_STATUS.REJECTED;
  engine.finishedAt = now;
  engine._recordTransition(nodeId, NODE_STATUS.AWAITING_APPROVAL, NODE_STATUS.REJECTED, {
    code: 'HUMAN_APPROVAL_REJECTED',
    decision: 'rejected',
    approver: resolvedApprover,
    ...(resolvedComment ? { comment: resolvedComment } : {}),
  });

  return {
    runId: engine.runId,
    nodeId,
    status: engine.status,
    decision: 'rejected',
    approval: state.approval,
  };
}
