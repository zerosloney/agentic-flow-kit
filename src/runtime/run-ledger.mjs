// Runtime 台账回流 — 把一次 run 的用量与失败写回项目台账。
//
// 边界：
//   - 只写 `.agents/usage.jsonl` 与 `.agents/cache/session-logs/`，不碰运行态以外的文件。
//   - usage 行按 `run + ref=runtime` 覆盖式去重：续跑后重写同一行，不重复计数。
//   - session-log 只记非 done 的终止原因，按稳定 id 去重；成功不写“失败”。
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSync } from '../install/atomic.mjs';

export const USAGE_REL = path.join('.agents', 'usage.jsonl');
export const SESSION_LOG_DIR_REL = path.join('.agents', 'cache', 'session-logs');

function usagePath(target) {
  return path.join(target, USAGE_REL);
}

function sessionLogDir(target) {
  return path.join(target, SESSION_LOG_DIR_REL);
}

function dropRows(file, predicate) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const kept = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      kept.push(line);
      continue;
    }
    if (!predicate(row)) kept.push(line);
  }
  writeAtomicSync(file, kept.length ? `${kept.join('\n')}\n` : '');
}

export function buildRuntimeUsageRow(state, { now = new Date() } = {}) {
  const outcome = state.status === 'done' ? 'pass' : 'fail';
  const row = {
    ts: now.toISOString(),
    role: 'executor',
    model: String(state.executor || 'unknown'),
    run: String(state.runId),
    ref: 'runtime',
    outcome,
    inputTokens: Number(state.usage?.inputTokens) || 0,
    outputTokens: Number(state.usage?.outputTokens) || 0,
    costUsd: Number(state.usage?.costUsd) || 0,
  };
  return row;
}

function usageKey(row) {
  return `${row.outcome}:${row.inputTokens}:${row.outputTokens}:${row.costUsd}`;
}

export function recordRuntimeUsage(target, state, { now = new Date() } = {}) {
  const row = buildRuntimeUsageRow(state, { now });
  const key = usageKey(row);
  if (state.ledger?.usageKey === key) return { action: 'skipped', reason: 'unchanged', key };
  const file = usagePath(target);
  try {
    dropRows(file, (r) => r?.run === row.run && r?.ref === 'runtime');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return { action: 'written', outcome: row.outcome, key };
  } catch (err) {
    return { action: 'error', error: err.message, key };
  }
}

export function runtimeFailureId(state) {
  const reason = String(state.stopReason || 'unknown').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  return `runtime-${state.runId}-${reason}`;
}

export function buildRuntimeFailureEvent(state, { now = new Date() } = {}) {
  const id = runtimeFailureId(state);
  const verification = state.lastVerification
    ? (state.lastVerification.ok === true ? 'pass' : state.lastVerification.ok === null ? 'skipped' : 'fail')
    : 'none';
  const text = [
    `runtime ${state.runId} ${state.status} (${state.stopReason || 'unknown'}) after ${state.steps?.length || 0} steps`,
    `verification: ${verification}`,
    `state: .agents/cache/runtime/${state.runId}.json`,
  ].join('；').slice(0, 500);
  return {
    ts: now.toISOString(),
    type: 'failure',
    text,
    ref: `.agents/cache/runtime/${state.runId}.json`,
    tag: 'runtime',
    id,
  };
}

function hasSessionEvent(target, id) {
  let names = [];
  try {
    names = fs.readdirSync(sessionLogDir(target)).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
  } catch {
    return false;
  }
  for (const name of names) {
    let raw = '';
    try {
      raw = fs.readFileSync(path.join(sessionLogDir(target), name), 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        if (JSON.parse(line)?.id === id) return true;
      } catch {
        /* 坏行不影响去重 */
      }
    }
  }
  return false;
}

export function recordRuntimeFailure(target, state, { now = new Date() } = {}) {
  if (state.status === 'done') return { action: 'skipped', reason: 'done' };
  const event = buildRuntimeFailureEvent(state, { now });
  if (hasSessionEvent(target, event.id)) return { action: 'skipped', reason: 'present', id: event.id };
  try {
    const dir = sessionLogDir(target);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${event.ts.slice(0, 10)}.jsonl`), `${JSON.stringify(event)}\n`, 'utf8');
    return { action: 'written', id: event.id };
  } catch (err) {
    return { action: 'error', error: err.message, id: event.id };
  }
}

export function recordRuntimeLedgers(target, state, { now = new Date() } = {}) {
  const usage = recordRuntimeUsage(target, state, { now });
  const failure = recordRuntimeFailure(target, state, { now });
  return { usage, failure };
}
