// DAG 运行快照持久化与跨进程中止

import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSync } from '../../install/atomic.mjs';
import {
  ABORTABLE_RUN_STATUSES,
  DAG_RUNS_DIR_REL,
  NODE_STATUS,
  RUN_STATUS,
} from './constants.mjs';
import { validateRunId } from './definition.mjs';

export function resolveRunFile(target, runId) {
  validateRunId(runId);
  const runsDir = path.resolve(target, DAG_RUNS_DIR_REL);
  const runFile = path.resolve(runsDir, `${runId}.json`);
  const rel = path.relative(runsDir, runFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.dirname(runFile) !== runsDir) {
    const err = new Error(`DAG runId '${runId}' resolves outside '${DAG_RUNS_DIR_REL}'`);
    err.code = 'INVALID_RUN_ID';
    throw err;
  }
  return runFile;
}

export function applyAbortToNodes(states, reason) {
  for (const state of states) {
    if (
      state
      && (
        state.status === NODE_STATUS.PENDING
        || state.status === NODE_STATUS.READY
        || state.status === NODE_STATUS.RUNNING
      )
    ) {
      state.status = NODE_STATUS.SKIPPED;
      state.error = reason;
    }
  }
}

/**
 * 读取指定 runId 的 DAG 运行快照（不要求 pipelineDefinition 存在）
 */
export function readDagRun(target, runId) {
  const runFile = resolveRunFile(target, runId);
  if (!fs.existsSync(runFile)) {
    const err = new Error(`DAG run file not found: ${runFile}`);
    err.code = 'RUN_NOT_FOUND';
    throw err;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  } catch (cause) {
    const err = new Error(`Corrupt DAG run snapshot '${runId}': ${cause.message}`);
    err.code = 'DAG_SNAPSHOT_CORRUPT';
    err.cause = cause;
    throw err;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const err = new Error(`Corrupt DAG run snapshot '${runId}': expected JSON object`);
    err.code = 'DAG_SNAPSHOT_CORRUPT';
    throw err;
  }

  if (data.runId !== undefined) {
    resolveRunFile(target, data.runId);
  }

  return data;
}

/**
 * 直接中止磁盘上的 DAG 运行快照（不要求 pipelineDefinition 存在）
 */
export function abortDagRun(target, runId, reason = 'Aborted by user') {
  const data = readDagRun(target, runId);
  if (!ABORTABLE_RUN_STATUSES.has(data.status)) {
    const err = new Error(`DAG run '${runId}' is already in terminal status '${data.status}' and cannot be aborted (only PENDING/RUNNING/SUSPENDED runs are abortable)`);
    // BAD_ARGS 已在 exit.mjs 注册（BAD_STATE 未注册且 exit.mjs 不在本修复的授权范围）
    err.code = 'BAD_ARGS';
    throw err;
  }
  const finalReason = reason || 'Aborted by user';
  const now = new Date().toISOString();
  data.status = RUN_STATUS.ABORTED;
  data.finishedAt = now;
  data.updatedAt = now;

  if (data.nodes && typeof data.nodes === 'object') {
    applyAbortToNodes(Object.values(data.nodes), finalReason);
  }

  const runFile = resolveRunFile(target, runId);
  writeAtomicSync(runFile, JSON.stringify(data, null, 2));
  return { runId, status: data.status, reason: finalReason };
}
