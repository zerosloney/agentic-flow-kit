import fs from 'node:fs';
import path from 'node:path';
import { resolveHost } from '../hosts/registry.mjs';
import { hashText } from '../kernel/index.mjs';
import {
  createWorkflowRun,
  updateWorkflowRun,
  readWorkflowRun,
  readWorkflowEvents,
  appendWorkflowEvent,
  recordWorkflowArtifact,
  workflowRunExists,
} from './run-journal.mjs';

const STATUS_MAP = new Map([
  ['pending', 'PENDING'], ['queued', 'PENDING'], ['created', 'PENDING'],
  ['running', 'RUNNING'], ['in_progress', 'RUNNING'], ['in-progress', 'RUNNING'],
  ['suspended', 'SUSPENDED'], ['paused', 'SUSPENDED'], ['waiting', 'SUSPENDED'],
  ['awaiting_approval', 'SUSPENDED'], ['awaiting-approval', 'SUSPENDED'],
  ['completed', 'COMPLETED'], ['complete', 'COMPLETED'], ['succeeded', 'COMPLETED'], ['success', 'COMPLETED'], ['done', 'COMPLETED'],
  ['failed', 'FAILED'], ['failure', 'FAILED'], ['error', 'FAILED'],
  ['rejected', 'REJECTED'], ['aborted', 'ABORTED'], ['cancelled', 'ABORTED'], ['canceled', 'ABORTED'],
]);

function invalid(message, code = 'INVALID_NATIVE_RUN') {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function normalizeStatus(value) {
  const key = String(value || 'unknown').trim().toLowerCase();
  return STATUS_MAP.get(key) || 'UNKNOWN';
}

function normalizeNodes(raw) {
  if (Array.isArray(raw)) {
    return Object.fromEntries(raw.map((node, index) => [node.id || node.nodeId || `node-${index + 1}`, {
      status: normalizeStatus(node.status || node.state),
      role: node.role || node.agent || null,
      attempts: Number(node.attempts || 0),
      error: node.error || null,
      startedAt: node.startedAt || null,
      finishedAt: node.finishedAt || null,
    }]));
  }
  if (raw && typeof raw === 'object') {
    return Object.fromEntries(Object.entries(raw).map(([id, node]) => [id, {
      status: normalizeStatus(node?.status || node?.state),
      role: node?.role || node?.agent || null,
      attempts: Number(node?.attempts || 0),
      error: node?.error || null,
      startedAt: node?.startedAt || null,
      finishedAt: node?.finishedAt || null,
    }]));
  }
  return {};
}

function normalizeArtifacts(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => {
    if (typeof item === 'string') return { path: item, type: 'file', required: false };
    return {
      path: item.path || item.file || item.url || `artifact-${index + 1}`,
      type: item.type || 'file',
      required: item.required === true,
    };
  }).filter((item) => item.path);
}

function normalizeUsage(raw, source) {
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : {};
  const inputTokens = Number(usage.inputTokens ?? raw.inputTokens ?? usage.promptTokens ?? 0);
  const outputTokens = Number(usage.outputTokens ?? raw.outputTokens ?? usage.completionTokens ?? 0);
  const explicitTotal = usage.totalTokens ?? raw.spentTokens ?? raw.totalTokens;
  const totalTokens = explicitTotal != null && Number.isFinite(Number(explicitTotal))
    ? Number(explicitTotal)
    : inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd: Number(usage.costUsd ?? raw.costUsd ?? raw.totalCostUsd ?? 0),
    durationMs: Number(usage.durationMs ?? raw.durationMs ?? 0),
    source,
  };
}

export function normalizeNativeRun(hostName, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('native run snapshot must be a JSON object');
  const host = resolveHost(hostName).name;
  const nativeRunId = raw.nativeRunId || raw.runId || raw.id || raw.run_id || null;
  if (!nativeRunId) invalid('native run snapshot is missing run id', 'NATIVE_RUN_ID_MISSING');
  const workflow = raw.workflow || raw.name || raw.pipeline || raw.meta?.name || 'native-workflow';
  const nodes = normalizeNodes(raw.nodes || raw.agents || raw.phases);
  return {
    host,
    nativeRunId: String(nativeRunId),
    workflow: String(workflow),
    status: normalizeStatus(raw.status || raw.state || raw.stopReason),
    scriptPath: raw.scriptPath || raw.script_path || null,
    nodes,
    artifacts: normalizeArtifacts(raw.artifacts || raw.outputs),
    usage: normalizeUsage(raw, host),
    events: Array.isArray(raw.events) ? raw.events : [],
    createdAt: raw.createdAt || raw.startedAt || raw.start_time || null,
    finishedAt: raw.finishedAt || raw.endedAt || raw.end_time || null,
  };
}

export async function importNativeRun(target, hostName, raw, { runId = null } = {}) {
  const normalized = normalizeNativeRun(hostName, raw);
  const finalRunId = runId || normalized.nativeRunId;
  const payload = {
    host: normalized.host,
    backend: `native-${normalized.host}`,
    workflow: normalized.workflow,
    status: normalized.status,
    nativeRunId: normalized.nativeRunId,
    scriptPath: normalized.scriptPath,
    nodes: normalized.nodes,
    usage: normalized.usage,
    createdAt: normalized.createdAt || undefined,
    finishedAt: normalized.finishedAt || null,
  };
  let run = workflowRunExists(target, finalRunId)
    ? updateWorkflowRun(target, finalRunId, payload)
    : createWorkflowRun(target, { ...payload, runId: finalRunId });

  const existingEvents = readWorkflowEvents(target, finalRunId);
  const seen = new Set(existingEvents.map((event) => event.data?.nativeEventId).filter(Boolean));
  for (const [index, event] of normalized.events.entries()) {
    const nativeEventId = event.id || event.eventId || hashText(JSON.stringify(event));
    if (seen.has(nativeEventId)) continue;
    run = appendWorkflowEvent(target, finalRunId, {
      type: 'native-event',
      nativeEventId,
      host: normalized.host,
      eventType: event.type || event.name || 'event',
      nodeId: event.nodeId || event.node_id || null,
      event,
    });
    seen.add(nativeEventId);
  }

  const artifactPaths = new Set((run.artifacts || []).map((item) => item.path));
  for (const artifact of normalized.artifacts) {
    if (artifactPaths.has(artifact.path)) continue;
    run = recordWorkflowArtifact(target, finalRunId, artifact);
    artifactPaths.add(artifact.path);
  }
  return readWorkflowRun(target, finalRunId);
}

export function readNativeRunFile(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) invalid(`native run snapshot not found: ${abs}`, 'FILE_NOT_FOUND');
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (cause) {
    invalid(`invalid native run snapshot '${abs}': ${cause.message}`, 'INVALID_JSON');
  }
}
