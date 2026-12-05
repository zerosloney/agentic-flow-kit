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
import { withLockFile } from './run-lock.mjs';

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
        || state.status === NODE_STATUS.AWAITING_APPROVAL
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
 * 节点状态计数（快照列举与详情共用）。
 */
export function summarizeNodes(nodesObj) {
  const nodes = nodesObj && typeof nodesObj === 'object' ? Object.values(nodesObj) : [];
  const counts = {
    total: nodes.length,
    completed: 0,
    failed: 0,
    rejected: 0,
    awaitingApproval: 0,
    running: 0,
    blocked: 0,
    skipped: 0,
    pending: 0,
    ready: 0,
  };
  for (const n of nodes) {
    const st = String(n?.status || '').toUpperCase();
    if (st === NODE_STATUS.COMPLETED) counts.completed += 1;
    else if (st === NODE_STATUS.FAILED) counts.failed += 1;
    else if (st === NODE_STATUS.REJECTED) counts.rejected += 1;
    else if (st === NODE_STATUS.AWAITING_APPROVAL) counts.awaitingApproval += 1;
    else if (st === NODE_STATUS.RUNNING) counts.running += 1;
    else if (st === NODE_STATUS.BLOCKED) counts.blocked += 1;
    else if (st === NODE_STATUS.SKIPPED) counts.skipped += 1;
    else if (st === NODE_STATUS.READY) counts.ready += 1;
    else counts.pending += 1;
  }
  return counts;
}

/**
 * 列举运行快照摘要：排除 .tmp，按 updatedAt 降序，limit 夹取 1..50。
 */
export function listDagRunSummaries(target, limit = 10) {
  const capped = Math.max(1, Math.min(50, Number(limit) || 10));
  const runsDir = path.resolve(target, DAG_RUNS_DIR_REL);
  if (!fs.existsSync(runsDir)) return [];
  let files;
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && !f.includes('.tmp'));
  } catch {
    return [];
  }
  const items = [];
  for (const file of files) {
    try {
      const snap = JSON.parse(fs.readFileSync(path.join(runsDir, file), 'utf8'));
      if (!snap || typeof snap !== 'object' || Array.isArray(snap)) continue;
      items.push({
        runId: snap.runId || file.replace(/\.json$/, ''),
        pipeline: snap.pipeline || snap.pipelineDefinition?.name || null,
        status: snap.status || 'UNKNOWN',
        startedAt: snap.startedAt || null,
        updatedAt: snap.updatedAt || null,
        finishedAt: snap.finishedAt || null,
        nodeCounts: summarizeNodes(snap.nodes),
      });
    } catch {
      // 跳过损坏快照
    }
  }
  items.sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.startedAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.startedAt || '') || 0;
    return tb - ta;
  });
  return items.slice(0, capped);
}

/**
 * 直接中止磁盘上的 DAG 运行快照（不要求 pipelineDefinition 存在）。
 * H4：读-判-写全程持运行锁并在锁内重读快照；并发中止收敛为一次生效（已中止幂等返回）。
 */
export function abortDagRun(target, runId, reason = 'Aborted by user') {
  const runFile = resolveRunFile(target, runId);
  return withLockFile(`${runFile}.lock`, () => {
    const data = readDagRun(target, runId);
    if (data.status === RUN_STATUS.ABORTED) {
      return { runId, status: data.status, reason: reason || 'Aborted by user', alreadyAborted: true };
    }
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

    writeAtomicSync(runFile, JSON.stringify(data, null, 2));
    return { runId, status: data.status, reason: finalReason };
  });
}
