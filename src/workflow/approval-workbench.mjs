import fs from 'node:fs';
import path from 'node:path';
import { DagEngine } from './dag-engine.mjs';
import { readDagRun } from './dag/run-store.mjs';
import { DAG_RUNS_DIR_REL, NODE_STATUS } from './dag/constants.mjs';
import { createAgentExecutorAdapter } from './agent-executor.mjs';
import { appendWorkflowEvent, importDagRunIntoJournal } from './run-journal.mjs';

function invalid(message, code = 'APPROVAL_NOT_FOUND') {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function packetFromSnapshot(snapshot, nodeId, state) {
  const definition = (snapshot.pipelineDefinition?.nodes || []).find((node) => node.id === nodeId) || {};
  return {
    runId: snapshot.runId,
    pipeline: snapshot.pipeline || snapshot.pipelineDefinition?.name || 'dag',
    nodeId,
    title: definition.title || nodeId,
    role: state.role || definition.role || null,
    status: state.status,
    requiredApprover: state.approval?.requiredApprover || definition.approval?.requiredApprover || null,
    prompt: state.approval?.prompt || definition.approval?.prompt || null,
    comment: state.approval?.comment || null,
    dependsOn: definition.dependsOn || [],
    updatedAt: snapshot.updatedAt || null,
    approval: state.approval || null,
  };
}

export function listPendingApprovals(target, { limit = 50 } = {}) {
  const dir = path.resolve(target, DAG_RUNS_DIR_REL);
  if (!fs.existsSync(dir)) return [];
  const capped = Math.max(1, Math.min(200, Number(limit) || 50));
  const items = [];
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.json') && !name.includes('.tmp'))) {
    const snapshot = readDagRun(target, file.slice(0, -5));
    for (const [nodeId, state] of Object.entries(snapshot.nodes || {})) {
      if (state?.status === NODE_STATUS.AWAITING_APPROVAL) items.push(packetFromSnapshot(snapshot, nodeId, state));
    }
  }
  items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return items.slice(0, capped);
}

export function getApprovalPacket(target, runId, nodeId) {
  const snapshot = readDagRun(target, runId);
  const state = snapshot.nodes?.[nodeId];
  if (!state || state.status !== NODE_STATUS.AWAITING_APPROVAL) invalid(`no pending approval for '${runId}' node '${nodeId}'`);
  return packetFromSnapshot(snapshot, nodeId, state);
}

export async function decideApproval(target, runId, nodeId, {
  decision = 'approve',
  approver = null,
  comment = null,
  executor = null,
  resume = false,
} = {}) {
  if (!['approve', 'reject'].includes(decision)) invalid(`invalid approval decision '${decision}'`, 'BAD_ARGS');
  const agentExecutor = executor ? createAgentExecutorAdapter(String(executor), { target }) : null;
  const engine = DagEngine.load(target, runId, null, agentExecutor ? { agentExecutor } : {});
  if (decision === 'approve') engine.approveNode(nodeId, { approver, comment });
  else engine.rejectNode(nodeId, { approver, comment });
  let result = { runId: engine.runId, status: engine.status, decision, nodeId };
  if (resume && decision === 'approve') result = await engine.resume();
  engine._persist();

  const journal = importDagRunIntoJournal(target, runId, 'portable');
  appendWorkflowEvent(target, journal.runId, {
    type: 'approval-decision',
    decision,
    nodeId,
    approver: approver || 'user',
    comment: comment || null,
    resumed: Boolean(resume && decision === 'approve'),
  });
  return { ...result, journalRunId: journal.runId };
}
