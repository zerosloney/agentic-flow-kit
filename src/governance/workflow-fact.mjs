// 工作流—治理集成契约（WorkflowFact Contract）
// 核心职责：
//   定义工作流生产、治理/CI 消费的单一稳定事实结构，保持 governance -> workflow 零反向依赖。

import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSync } from '../install/atomic.mjs';

export const WORKFLOW_FACT_SCHEMA = 'agentic-flow-kit/workflow-fact/v1';
export const WORKFLOW_FACTS_SNAPSHOT_SCHEMA = 'agentic-flow-kit/workflow-facts-snapshot/v1';
export const WORKFLOW_FACTS_CACHE_REL = path.join('.agents', 'cache', 'workflow-facts.json');

export const GATE_VERDICTS = Object.freeze({
  ALLOW: 'ALLOW',
  BLOCK: 'BLOCK',
  WARN: 'WARN',
  SKIP: 'SKIP',
});

const VALID_VERDICTS = new Set(Object.values(GATE_VERDICTS));

function toUniqueStrings(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((v) => String(v || '').trim()).filter(Boolean))];
}

/**
 * 将快照中的计数字段收敛为非负整数：仅接受有限非负数字或去除空白后的纯十进制整数字符串；
 * 布尔、数组、对象、空白串等一律回退到 fallback，避免隐式类型转换
 * （true -> 1、[7] -> 7、'   ' -> 0）与 NaN 泄漏进治理态势评分。
 */
function toSafeNonNegInt(val, fallback) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Math.floor(val) : fallback;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return /^\d+$/.test(trimmed) ? Number(trimmed) : fallback;
  }
  return fallback;
}

function statusToGateVerdict(status) {
  switch (String(status || '').toUpperCase()) {
    case 'COMPLETED':
      return GATE_VERDICTS.ALLOW;
    case 'FAILED':
    case 'REJECTED':
    case 'BLOCKED':
      return GATE_VERDICTS.BLOCK;
    case 'AWAITING_APPROVAL':
      return GATE_VERDICTS.WARN;
    case 'SKIPPED':
      return GATE_VERDICTS.SKIP;
    default:
      return GATE_VERDICTS.WARN;
  }
}

/**
 * 构造标准 WorkflowFact 事实对象
 */
export function createWorkflowFact({
  runId,
  nodeId,
  role,
  model = null,
  status = 'UNKNOWN',
  artifacts = [],
  gateVerdict = null,
  evidenceRefs = {},
  timestamp = null,
} = {}) {
  const resolvedVerdict = gateVerdict && VALID_VERDICTS.has(gateVerdict)
    ? gateVerdict
    : statusToGateVerdict(status);

  return {
    schema: WORKFLOW_FACT_SCHEMA,
    runId: String(runId || ''),
    nodeId: String(nodeId || ''),
    role: String(role || 'unknown'),
    model: model ? String(model) : null,
    status: String(status || 'UNKNOWN'),
    artifacts: toUniqueStrings(artifacts),
    gateVerdict: resolvedVerdict,
    evidenceRefs: {
      handoffIds: toUniqueStrings(evidenceRefs?.handoffIds),
      ...(evidenceRefs?.ticketPath ? { ticketPath: String(evidenceRefs.ticketPath) } : {}),
      ...(evidenceRefs?.auditRef ? { auditRef: String(evidenceRefs.auditRef) } : {}),
    },
    timestamp: timestamp || new Date().toISOString(),
  };
}

/**
 * 校验对象是否符合 WorkflowFact 契约
 */
export function validateWorkflowFact(fact) {
  const errors = [];
  if (!fact || typeof fact !== 'object') {
    return { ok: false, errors: ['WorkflowFact must be an object'] };
  }
  if (fact.schema !== WORKFLOW_FACT_SCHEMA) {
    errors.push(`Unsupported schema: ${fact.schema}`);
  }
  if (!fact.runId || typeof fact.runId !== 'string') {
    errors.push('Missing required string field: runId');
  }
  if (!fact.nodeId || typeof fact.nodeId !== 'string') {
    errors.push('Missing required string field: nodeId');
  }
  if (!fact.role || typeof fact.role !== 'string') {
    errors.push('Missing required string field: role');
  }
  if (!Array.isArray(fact.artifacts)) {
    errors.push('Field artifacts must be an array');
  }
  if (!VALID_VERDICTS.has(fact.gateVerdict)) {
    errors.push(`Invalid gateVerdict: ${fact.gateVerdict}`);
  }
  if (!fact.evidenceRefs || typeof fact.evidenceRefs !== 'object' || !Array.isArray(fact.evidenceRefs.handoffIds)) {
    errors.push('Field evidenceRefs.handoffIds must be an array');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 从 DAG 运行快照提取标准 WorkflowFact 列表
 */
export function extractWorkflowFactsFromDagRun(runSnapshot) {
  if (!runSnapshot || typeof runSnapshot !== 'object') return [];
  const runId = runSnapshot.runId || '';
  const nodes = runSnapshot.nodes && typeof runSnapshot.nodes === 'object' ? runSnapshot.nodes : {};
  const handoffHistory = Array.isArray(runSnapshot.roleHandoffHistory) ? runSnapshot.roleHandoffHistory : [];

  const facts = [];
  for (const [nodeId, nodeState] of Object.entries(nodes)) {
    if (!nodeState || typeof nodeState !== 'object') continue;
    const handoffIds = handoffHistory
      .filter((h) => h && h.handoffId && (h.toNodeId === nodeId || h.fromNodeId === nodeId))
      .map((h) => h.handoffId);

    const artifacts = Array.isArray(nodeState.artifacts) && nodeState.artifacts.length > 0
      ? nodeState.artifacts
      : (Array.isArray(nodeState.touchedFiles) ? nodeState.touchedFiles : []);

    facts.push(createWorkflowFact({
      runId,
      nodeId,
      role: nodeState.role || 'unknown',
      model: nodeState.model || null,
      status: nodeState.status || 'UNKNOWN',
      artifacts,
      evidenceRefs: { handoffIds },
      timestamp: nodeState.finishedAt || runSnapshot.updatedAt || null,
    }));
  }
  return facts;
}

/**
 * 构造可落盘的工作流事实摘要快照（供治理态势、报告与只读 MCP 零反向依赖消费）
 */
export function buildWorkflowFactsSnapshot(runSnapshot) {
  const facts = extractWorkflowFactsFromDagRun(runSnapshot);
  const rawNodes = runSnapshot?.nodes && typeof runSnapshot.nodes === 'object'
    ? Object.values(runSnapshot.nodes)
    : [];
  const summary = {
    totalNodes: facts.length,
    completed: facts.filter((f) => f.status === 'COMPLETED').length,
    failed: facts.filter((f) => f.status === 'FAILED').length,
    rejected: facts.filter((f) => f.status === 'REJECTED').length,
    awaitingApproval: facts.filter((f) => f.status === 'AWAITING_APPROVAL').length,
    blocked: facts.filter((f) => f.status === 'BLOCKED').length,
    skipped: facts.filter((f) => f.status === 'SKIPPED').length,
    healed: rawNodes.filter((n) => Boolean(n?.healed)).length,
    worktreeConflicts: Number(runSnapshot?.isolation?.conflictsCount || 0),
  };
  return {
    schema: WORKFLOW_FACTS_SNAPSHOT_SCHEMA,
    runId: String(runSnapshot?.runId || ''),
    pipeline: String(runSnapshot?.pipeline || runSnapshot?.pipelineDefinition?.name || runSnapshot?.runId || ''),
    status: String(runSnapshot?.status || 'UNKNOWN').toUpperCase(),
    updatedAt: runSnapshot?.updatedAt || new Date().toISOString(),
    summary,
    facts,
  };
}

/**
 * 原子写入工作区最新 WorkflowFact 快照（.agents/cache/workflow-facts.json）
 */
export function writeWorkflowFactsSnapshot(target, runSnapshot) {
  if (!target || !runSnapshot?.runId) return null;
  const snapshot = buildWorkflowFactsSnapshot(runSnapshot);
  const filePath = path.join(path.resolve(target), WORKFLOW_FACTS_CACHE_REL);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeAtomicSync(filePath, JSON.stringify(snapshot, null, 2) + '\n');
  return snapshot;
}

/**
 * 只读读取并校验工作区最新 WorkflowFact 快照；缺失或格式非法返回 null
 */
export function readWorkflowFactsSnapshot(target) {
  if (!target) return null;
  const filePath = path.join(path.resolve(target), WORKFLOW_FACTS_CACHE_REL);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== WORKFLOW_FACTS_SNAPSHOT_SCHEMA) {
      return null;
    }
    const rawFacts = Array.isArray(parsed.facts) ? parsed.facts : [];
    const facts = rawFacts.filter((f) => validateWorkflowFact(f).ok);
    const s = parsed.summary && typeof parsed.summary === 'object' ? parsed.summary : {};
    return {
      schema: WORKFLOW_FACTS_SNAPSHOT_SCHEMA,
      runId: String(parsed.runId || ''),
      pipeline: String(parsed.pipeline || parsed.runId || ''),
      status: String(parsed.status || 'UNKNOWN').toUpperCase(),
      updatedAt: parsed.updatedAt || null,
      summary: {
        totalNodes: toSafeNonNegInt(s.totalNodes, facts.length),
        completed: toSafeNonNegInt(s.completed, facts.filter((f) => f.status === 'COMPLETED').length),
        failed: toSafeNonNegInt(s.failed, facts.filter((f) => f.status === 'FAILED').length),
        rejected: toSafeNonNegInt(s.rejected, facts.filter((f) => f.status === 'REJECTED').length),
        awaitingApproval: toSafeNonNegInt(s.awaitingApproval, facts.filter((f) => f.status === 'AWAITING_APPROVAL').length),
        blocked: toSafeNonNegInt(s.blocked, facts.filter((f) => f.status === 'BLOCKED').length),
        skipped: toSafeNonNegInt(s.skipped, facts.filter((f) => f.status === 'SKIPPED').length),
        healed: toSafeNonNegInt(s.healed, 0),
        worktreeConflicts: toSafeNonNegInt(s.worktreeConflicts, 0),
      },
      facts,
    };
  } catch {
    return null;
  }
}
