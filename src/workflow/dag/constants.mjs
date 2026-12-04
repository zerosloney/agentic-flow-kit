// DAG 引擎共享常量与路径判定（纯函数层）

import path from 'node:path';
import { AGENT_AUDIT_LOG_REL, AGENT_CONTRACTS_REL } from '../../governance/agent-gateway.mjs';
import { WORKFLOW_FACTS_CACHE_REL } from '../../governance/workflow-fact.mjs';

export const DAG_RUNS_DIR_REL = path.join('.agents', 'cache', 'dag-runs');
export const WORKFLOW_RUNS_DIR_REL = path.join('.agents', 'cache', 'workflow-runs');
export const RUNTIME_STATE_DIR_REL = path.join('.agents', 'runtime');
function normalizeRelPath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

const DAG_RUNS_PREFIX = normalizeRelPath(DAG_RUNS_DIR_REL);
const WORKFLOW_RUNS_PREFIX = normalizeRelPath(WORKFLOW_RUNS_DIR_REL);
const RUNTIME_STATE_PREFIX = normalizeRelPath(RUNTIME_STATE_DIR_REL);
const AGENT_AUDIT_LOG_NORM = normalizeRelPath(AGENT_AUDIT_LOG_REL);
const AGENT_CONTRACTS_NORM = normalizeRelPath(AGENT_CONTRACTS_REL);
const WORKFLOW_FACTS_CACHE_NORM = normalizeRelPath(WORKFLOW_FACTS_CACHE_REL);

export function isEngineInternalPath(filePath) {
  const norm = normalizeRelPath(filePath);
  if (!norm) return false;
  if (norm === DAG_RUNS_PREFIX || norm.startsWith(`${DAG_RUNS_PREFIX}/`)) return true;
  if (norm === WORKFLOW_RUNS_PREFIX || norm.startsWith(`${WORKFLOW_RUNS_PREFIX}/`)) return true;
  // 运行时防御台账/熔断状态/审计日志均由引擎自写，不得算作后续节点的业务改动。
  if (norm === RUNTIME_STATE_PREFIX || norm.startsWith(`${RUNTIME_STATE_PREFIX}/`)) return true;
  if (norm === WORKFLOW_FACTS_CACHE_NORM) return true;
  if (norm === AGENT_AUDIT_LOG_NORM) return true;
  if (norm === AGENT_CONTRACTS_NORM) return true;
  return false;
}

export const NODE_STATUS = {
  PENDING: 'PENDING',
  READY: 'READY',
  RUNNING: 'RUNNING',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
  BLOCKED: 'BLOCKED',
  SKIPPED: 'SKIPPED',
};

export const RUN_STATUS = {
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  SUSPENDED: 'SUSPENDED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
  ABORTED: 'ABORTED',
};

// 仅活跃 Run 可跨进程中止；终态快照是历史记录，禁止改写（与驾驶舱模板 ABORTABLE_RUN_STATUSES 口径一致）
export const ABORTABLE_RUN_STATUSES = new Set([
  RUN_STATUS.PENDING,
  RUN_STATUS.RUNNING,
  RUN_STATUS.SUSPENDED,
]);

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const DEFAULT_COMMAND_TIMEOUT_MS = 300000;

export const DEFAULT_GRAPH_LABELS = {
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
