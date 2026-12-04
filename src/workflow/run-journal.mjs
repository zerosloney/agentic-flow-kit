import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeAtomicSync } from '../install/atomic.mjs';
import { hashText } from '../kernel/index.mjs';
import { readDagRun } from './dag/run-store.mjs';
import { WORKFLOW_RUNS_DIR_REL, SAFE_ID_RE } from './dag/constants.mjs';

export { WORKFLOW_RUNS_DIR_REL } from './dag/constants.mjs';
export const WORKFLOW_RUN_STATUS = Object.freeze({
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  SUSPENDED: 'SUSPENDED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
  ABORTED: 'ABORTED',
  UNKNOWN: 'UNKNOWN',
});
export const WORKFLOW_EVIDENCE_TYPES = Object.freeze([
  'command', 'test', 'review', 'approval', 'artifact', 'file', 'custom',
]);

const VALID_STATUS = new Set(Object.values(WORKFLOW_RUN_STATUS));
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 20;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function invalid(message, code = 'INVALID_WORKFLOW_RUN') {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function now() {
  return new Date().toISOString();
}

function validateRunId(runId) {
  if (typeof runId !== 'string' || !SAFE_ID_RE.test(runId)) invalid(`invalid workflow runId '${runId}'`);
  return runId;
}

function resolveRunFile(target, runId) {
  const safe = validateRunId(runId);
  const dir = path.resolve(target, WORKFLOW_RUNS_DIR_REL);
  const file = path.resolve(dir, `${safe}.json`);
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.dirname(file) !== dir) invalid(`workflow runId '${safe}' escapes journal`);
  return file;
}

function resolveEventLogFile(target, runId) {
  const safe = validateRunId(runId);
  const dir = path.resolve(target, WORKFLOW_RUNS_DIR_REL);
  const file = path.resolve(dir, `${safe}.events.jsonl`);
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.dirname(file) !== dir) invalid(`workflow runId '${safe}' escapes journal`);
  return file;
}

function safeArtifactPath(value) {
  const text = String(value || '').replace(/\\/g, '/');
  if (!text || path.posix.isAbsolute(text) || /^[A-Za-z]:\//.test(text)) invalid(`artifact path must be workspace-relative: ${value}`);
  const normalized = path.posix.normalize(text);
  if (normalized === '..' || normalized.startsWith('../')) invalid(`artifact path escapes workspace: ${value}`);
  return normalized;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function sanitizeJson(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function eventHash(entry) {
  return crypto.createHash('sha256').update(stableStringify({
    seq: entry.seq,
    prevHash: entry.prevHash,
    at: entry.at,
    type: entry.type,
    data: entry.data,
  }), 'utf8').digest('hex');
}

function makeEvent(seq, prevHash, event = {}) {
  const { at, type, ...data } = event;
  const entry = {
    seq,
    prevHash,
    at: at || now(),
    type: String(type || 'info'),
    data: sanitizeJson(data),
  };
  entry.hash = eventHash(entry);
  return entry;
}

/**
 * 跨进程串行化同一 run 的读-改-写。锁文件为 `<runId>.json.lock`；
 * 超过 LOCK_STALE_MS 未更新的锁视为持有进程已退出并强制接管；
 * 等待超过 LOCK_WAIT_MS 则 fail-open 无锁执行，避免 CLI 死锁。
 */
export function withRunLock(target, runId, fn) {
  const lockPath = `${resolveRunFile(target, runId)}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        continue;
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // 其他进程已接管，下一轮重试。
        }
        continue;
      }
      if (Date.now() >= deadline) break;
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭失败，继续清理锁文件。
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 锁已被陈锁接管时可能不存在。
      }
    }
  }
}

function snapshotEvent(entry) {
  return { at: entry.at, type: entry.type, ...entry.data, seq: entry.seq, hash: entry.hash };
}

function eventLogMeta(target, runId, entry) {
  return {
    path: path.relative(target, resolveEventLogFile(target, runId)).split(path.sep).join('/'),
    lastSeq: entry?.seq || 0,
    lastHash: entry?.hash || null,
    updatedAt: now(),
  };
}

function writeSnapshot(target, runId, record) {
  writeAtomicSync(resolveRunFile(target, runId), `${JSON.stringify(record, null, 2)}\n`);
}

export function workflowRunExists(target, runId) {
  return fs.existsSync(resolveRunFile(target, runId));
}

export function readWorkflowRun(target, runId) {
  const file = resolveRunFile(target, runId);
  if (!fs.existsSync(file)) invalid(`workflow run not found: ${runId}`, 'RUN_NOT_FOUND');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (cause) {
    invalid(`corrupt workflow run '${runId}': ${cause.message}`, 'WORKFLOW_RUN_CORRUPT');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) invalid(`corrupt workflow run '${runId}': expected object`, 'WORKFLOW_RUN_CORRUPT');
  return data;
}

export function listWorkflowRuns(target, { limit = 50 } = {}) {
  const dir = path.resolve(target, WORKFLOW_RUNS_DIR_REL);
  if (!fs.existsSync(dir)) return [];
  const capped = Math.max(1, Math.min(200, Number(limit) || 50));
  const runs = fs.readdirSync(dir)
    .filter((file) => file.endsWith('.json') && !file.includes('.tmp'))
    .map((file) => readWorkflowRun(target, file.slice(0, -5)));
  runs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return runs.slice(0, capped);
}

function ensureEventLog(target, runId) {
  const file = resolveEventLogFile(target, runId);
  if (fs.existsSync(file)) return;
  const snapshot = readWorkflowRun(target, runId);
  if (snapshot.eventLog) invalid(`workflow event log missing for '${runId}'`, 'WORKFLOW_RUN_CORRUPT');
  const legacy = Array.isArray(snapshot.events) ? snapshot.events : [];
  let prevHash = null;
  const lines = [];
  legacy.forEach((event, index) => {
    const entry = makeEvent(index + 1, prevHash, event);
    lines.push(JSON.stringify(entry));
    prevHash = entry.hash;
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.length ? `${lines.join('\n')}\n` : '', 'utf8');
  const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  updateWorkflowRunUnlocked(target, runId, { eventLog: eventLogMeta(target, runId, last) }, { appendEvent: false });
}

export function readWorkflowEvents(target, runId) {
  const file = resolveEventLogFile(target, runId);
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return [];
  return text.trim().split(/\r?\n/).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (cause) {
      invalid(`corrupt workflow event log '${runId}' at line ${index + 1}: ${cause.message}`, 'WORKFLOW_RUN_CORRUPT');
    }
  });
}

export function verifyWorkflowEventChain(target, runId) {
  ensureEventLog(target, runId);
  const events = readWorkflowEvents(target, runId);
  let prevHash = null;
  for (let index = 0; index < events.length; index += 1) {
    const entry = events[index];
    if (entry.seq !== index + 1) return { ok: false, count: events.length, error: `sequence mismatch at event ${index + 1}` };
    if (entry.prevHash !== prevHash) return { ok: false, count: events.length, error: `prevHash mismatch at event ${index + 1}` };
    if (eventHash(entry) !== entry.hash) return { ok: false, count: events.length, error: `hash mismatch at event ${index + 1}` };
    prevHash = entry.hash;
  }
  return { ok: true, count: events.length, lastSeq: events.at(-1)?.seq || 0, lastHash: events.at(-1)?.hash || null };
}

export function replayWorkflowEvents(target, runId) {
  const verification = verifyWorkflowEventChain(target, runId);
  if (!verification.ok) invalid(verification.error, 'WORKFLOW_RUN_CORRUPT');
  const events = readWorkflowEvents(target, runId);
  const state = { status: null, artifacts: [], nodes: {}, evidence: [] };
  for (const entry of events) {
    const data = entry.data || {};
    if (entry.type === 'run-created') state.status = data.status || state.status;
    if (entry.type === 'run-updated' && data.patch?.status) state.status = data.patch.status;
    if (entry.type === 'artifact') {
      const artifact = data.artifact || data;
      state.artifacts = [...state.artifacts.filter((item) => item.path !== artifact.path), artifact];
    }
    if (entry.type === 'node' && data.nodeId) state.nodes[data.nodeId] = data;
    if (entry.type === 'evidence') state.evidence.push(data.evidence || data);
  }
  return { runId, state, events };
}

export function createWorkflowRun(target, input = {}) {
  const runId = validateRunId(input.runId || `wf-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  return withRunLock(target, runId, () => createWorkflowRunUnlocked(target, runId, input));
}

function createWorkflowRunUnlocked(target, runId, input) {
  const file = resolveRunFile(target, runId);
  if (fs.existsSync(file)) invalid(`workflow run already exists: ${runId}`, 'WORKFLOW_RUN_EXISTS');
  const status = String(input.status || WORKFLOW_RUN_STATUS.RUNNING).toUpperCase();
  if (!VALID_STATUS.has(status)) invalid(`invalid workflow run status '${status}'`);
  const timestamp = now();
  const record = {
    version: 1,
    runId,
    host: input.host || null,
    backend: input.backend || 'native-record',
    workflow: input.workflow || 'unnamed-workflow',
    status,
    nativeRunId: input.nativeRunId || null,
    scriptPath: input.scriptPath || null,
    irPath: input.irPath || null,
    irHash: input.irHash || null,
    scriptHash: input.scriptHash || null,
    nodes: input.nodes && typeof input.nodes === 'object' ? input.nodes : {},
    artifacts: Array.isArray(input.artifacts) ? input.artifacts : [],
    evidence: Array.isArray(input.evidence) ? input.evidence : [],
    usage: input.usage && typeof input.usage === 'object' ? input.usage : {},
    events: Array.isArray(input.events) ? input.events : [],
    eventLog: null,
    createdAt: input.createdAt || timestamp,
    updatedAt: timestamp,
    finishedAt: input.finishedAt || null,
  };
  writeSnapshot(target, runId, record);
  return appendWorkflowEventUnlocked(target, runId, {
    type: 'run-created',
    status: record.status,
    host: record.host,
    backend: record.backend,
    workflow: record.workflow,
    nativeRunId: record.nativeRunId,
  });
}

export function updateWorkflowRun(target, runId, patch = {}, options = {}) {
  return withRunLock(target, runId, () => updateWorkflowRunUnlocked(target, runId, patch, options));
}

function updateWorkflowRunUnlocked(target, runId, patch = {}, options = {}) {
  const current = readWorkflowRun(target, runId);
  const status = patch.status === undefined ? current.status : String(patch.status).toUpperCase();
  if (!VALID_STATUS.has(status)) invalid(`invalid workflow run status '${status}'`);
  const next = {
    ...current,
    ...patch,
    version: 1,
    runId: current.runId,
    status,
    updatedAt: now(),
  };
  writeSnapshot(target, runId, next);
  const shouldLog = options.appendEvent !== false && Object.keys(patch).some((key) => !['events', 'eventLog'].includes(key));
  if (shouldLog) return appendWorkflowEventUnlocked(target, runId, { type: 'run-updated', patch: sanitizeJson(patch) });
  return next;
}

export function appendWorkflowEvent(target, runId, event = {}) {
  return withRunLock(target, runId, () => appendWorkflowEventUnlocked(target, runId, event));
}

function appendWorkflowEventUnlocked(target, runId, event = {}) {
  const current = readWorkflowRun(target, runId);
  ensureEventLog(target, runId);
  const events = readWorkflowEvents(target, runId);
  const last = events.at(-1) || null;
  const entry = makeEvent((last?.seq || 0) + 1, last?.hash || null, event);
  fs.appendFileSync(resolveEventLogFile(target, runId), `${JSON.stringify(entry)}\n`, 'utf8');
  const snapshotEvents = [...(current.events || []), snapshotEvent(entry)].slice(-500);
  return updateWorkflowRunUnlocked(target, runId, {
    events: snapshotEvents,
    eventLog: eventLogMeta(target, runId, entry),
  }, { appendEvent: false });
}

export function recordWorkflowArtifact(target, runId, artifact = {}) {
  return withRunLock(target, runId, () => recordWorkflowArtifactUnlocked(target, runId, artifact));
}

function recordWorkflowArtifactUnlocked(target, runId, artifact = {}) {
  const artifactPath = safeArtifactPath(artifact.path);
  const current = readWorkflowRun(target, runId);
  const entry = {
    path: artifactPath,
    type: artifact.type || 'file',
    required: artifact.required === true,
    recordedAt: now(),
  };
  appendWorkflowEventUnlocked(target, runId, { type: 'artifact', artifact: entry });
  const artifacts = [...(current.artifacts || []).filter((item) => item.path !== artifactPath), entry];
  return updateWorkflowRunUnlocked(target, runId, { artifacts }, { appendEvent: false });
}

export function recordWorkflowEvidence(target, runId, evidence = {}) {
  return withRunLock(target, runId, () => recordWorkflowEvidenceUnlocked(target, runId, evidence));
}

function recordWorkflowEvidenceUnlocked(target, runId, evidence = {}) {
  const current = readWorkflowRun(target, runId);
  const nodeId = String(evidence.nodeId || '').trim();
  if (!SAFE_ID_RE.test(nodeId)) invalid(`invalid evidence nodeId '${nodeId}'`);
  const type = String(evidence.type || 'custom');
  if (!WORKFLOW_EVIDENCE_TYPES.includes(type)) invalid(`invalid evidence type '${type}'`);
  if (evidence.path && evidence.content !== undefined) invalid('evidence accepts either path or content, not both');

  let evidencePath = null;
  let bytes = null;
  let sha256 = null;
  if (evidence.path) {
    evidencePath = safeArtifactPath(evidence.path);
    const abs = path.resolve(target, evidencePath);
    if (!fs.existsSync(abs)) invalid(`evidence file not found: ${evidencePath}`, 'EVIDENCE_FILE_NOT_FOUND');
    const buffer = fs.readFileSync(abs);
    bytes = buffer.length;
    sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  } else if (evidence.content !== undefined) {
    const buffer = Buffer.from(String(evidence.content), 'utf8');
    bytes = buffer.length;
    sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  }

  if (evidence.exitCode !== undefined && !Number.isInteger(Number(evidence.exitCode))) invalid('evidence.exitCode must be an integer');
  const entry = {
    nodeId,
    type,
    path: evidencePath,
    sha256,
    hashAlgorithm: sha256 ? 'sha256' : null,
    bytes,
    command: evidence.command ? String(evidence.command) : null,
    exitCode: evidence.exitCode === undefined ? null : Number(evidence.exitCode),
    producer: evidence.producer ? String(evidence.producer) : null,
    metadata: evidence.metadata && typeof evidence.metadata === 'object' ? sanitizeJson(evidence.metadata) : {},
    recordedAt: now(),
  };
  appendWorkflowEventUnlocked(target, runId, { type: 'evidence', evidence: entry });
  const items = [...(current.evidence || []), entry].slice(-500);
  return updateWorkflowRunUnlocked(target, runId, { evidence: items }, { appendEvent: false });
}

export function importDagRunIntoJournal(target, dagRunId, host = 'portable') {
  const snapshot = readDagRun(target, dagRunId);
  const runId = snapshot.runId || dagRunId;
  const nodes = Object.fromEntries(Object.entries(snapshot.nodes || {}).map(([id, state]) => [id, {
    status: state?.status || WORKFLOW_RUN_STATUS.UNKNOWN,
    role: state?.role || null,
    attempts: state?.attempts || 0,
    error: state?.error || null,
  }]));
  const budgetState = snapshot.budget?.state;
  const usage = budgetState && typeof budgetState === 'object'
    ? {
        tokensUsed: Number(budgetState.tokensUsed || 0),
        costUsd: Number(budgetState.costUsd || 0),
        durationMs: Number(budgetState.durationMs || 0),
      }
    : (snapshot.metrics && typeof snapshot.metrics === 'object' ? snapshot.metrics : {});
  const payload = {
    host,
    backend: 'portable-dag',
    workflow: snapshot.pipeline || snapshot.pipelineDefinition?.name || 'dag',
    status: snapshot.status || WORKFLOW_RUN_STATUS.UNKNOWN,
    nativeRunId: dagRunId,
    nodes,
    usage,
    createdAt: snapshot.startedAt || now(),
    finishedAt: snapshot.finishedAt || null,
  };
  if (workflowRunExists(target, runId)) return updateWorkflowRun(target, runId, payload);
  return createWorkflowRun(target, { ...payload, runId });
}

export function hashWorkflowText(text) {
  return hashText(text);
}
