// 工作流—治理集成契约（WorkflowFact Contract）
// 核心职责：
//   定义工作流生产、治理/CI 消费的单一稳定事实结构，保持 governance -> workflow 零反向依赖。

export const WORKFLOW_FACT_SCHEMA = 'agentic-flow-kit/workflow-fact/v1';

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

function statusToGateVerdict(status) {
  switch (String(status || '').toUpperCase()) {
    case 'COMPLETED':
      return GATE_VERDICTS.ALLOW;
    case 'FAILED':
    case 'BLOCKED':
      return GATE_VERDICTS.BLOCK;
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
