import fs from 'node:fs';
import path from 'node:path';
import { readManifest } from '../install/manifest.mjs';
import { listDagRunSummaries, readDagRun } from './dag/run-store.mjs';
import { WORKFLOW_RUNS_DIR_REL } from './dag/constants.mjs';
import { readWorkflowEvents } from './run-journal.mjs';
import { listPendingApprovals } from './approval-workbench.mjs';
import { listWorkspaceDagRuns, readWorkspaceDagRun } from './workspace-dag.mjs';

export const CONTROL_PLANE_SCHEMA_VERSION = 1;
export const WORKSPACE_REL = '.flow-kit/workspace.json';

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function safeRepoPath(root, rel) {
  const normalized = String(rel || '.').replace(/\\/g, '/');
  const abs = path.resolve(root, normalized);
  const local = path.relative(root, abs).replace(/\\/g, '/');
  if (local === '..' || local.startsWith('../') || path.isAbsolute(local)) {
    throw makeError('BAD_REPO', `repository path escapes workspace: ${normalized}`);
  }
  return { abs, rel: local || '.', normalized };
}

function workspaceConfig(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, WORKSPACE_REL), 'utf8'));
  } catch {
    return null;
  }
}

function inspectRepo(root, entry, kind) {
  const resolved = safeRepoPath(root, entry.path || '.');
  const exists = fs.existsSync(resolved.abs) && fs.statSync(resolved.abs).isDirectory();
  const manifest = exists ? readManifest(resolved.abs) : null;
  const item = {
    ...entry,
    path: resolved.rel,
    kind,
    exists,
    installed: Boolean(manifest),
    kitVersion: manifest?.version || entry.kitVersion || null,
    hosts: manifest?.hosts || entry.hosts || [],
  };
  Object.defineProperty(item, '_abs', { value: resolved.abs, enumerable: false });
  return item;
}

function repoJournalEvents(target, repo, limit) {
  const dir = path.join(target, WORKFLOW_RUNS_DIR_REL);
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.events.jsonl')).sort()) {
    const runId = file.slice(0, -'.events.jsonl'.length);
    try {
      for (const event of readWorkflowEvents(target, runId)) {
        items.push({ repo: repo.path, runId, seq: event.seq, type: event.type, at: event.at, hash: event.hash });
      }
    } catch {
      // Keep the control plane available when one member journal is corrupt.
    }
  }
  return items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, limit);
}

function summarizeWorkspaceRuns(root) {
  return listWorkspaceDagRuns(root).map((run) => ({
    runId: run.runId,
    pipeline: run.name || null,
    status: run.status || 'UNKNOWN',
    startedAt: run.startedAt || null,
    updatedAt: run.updatedAt || null,
    finishedAt: run.finishedAt || null,
    stepCount: Object.keys(run.steps || {}).length,
  }));
}

function resolveRoot(root) {
  const rootAbs = path.resolve(root || process.cwd());
  if (!fs.existsSync(rootAbs) || !fs.statSync(rootAbs).isDirectory()) {
    throw makeError('TARGET_MISSING', `workspace root not found: ${rootAbs}`);
  }
  return rootAbs;
}

function readReposSection(rootAbs, config = workspaceConfig(rootAbs)) {
  const configured = config?.repos?.length
    ? config.repos.map((repo) => inspectRepo(rootAbs, repo, 'member'))
    : [];
  const rootEntry = inspectRepo(rootAbs, {
    path: '.',
    name: path.basename(rootAbs),
    installed: Boolean(readManifest(rootAbs)),
  }, 'workspace');
  return [rootEntry, ...configured.filter((repo) => repo.path !== '.')];
}

function readRunsSection(repos) {
  const runs = [];
  for (const repo of repos) {
    if (!repo.exists) continue;
    for (const run of listDagRunSummaries(repo._abs, 50)) runs.push({ repo: repo.path, ...run });
  }
  runs.sort((a, b) => String(b.updatedAt || b.startedAt || '').localeCompare(String(a.updatedAt || a.startedAt || '')));
  return runs;
}

function readApprovalsSection(repos) {
  const approvals = [];
  for (const repo of repos) {
    if (!repo.exists) continue;
    for (const approval of listPendingApprovals(repo._abs, 50)) approvals.push({ repo: repo.path, ...approval });
  }
  approvals.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return approvals;
}

export function readControlPlaneSection(root, section) {
  const rootAbs = resolveRoot(root);
  switch (section) {
    case 'repos':
      return readReposSection(rootAbs);
    case 'runs':
      return readRunsSection(readReposSection(rootAbs));
    case 'approvals':
      return readApprovalsSection(readReposSection(rootAbs));
    case 'workspaceRuns':
      return summarizeWorkspaceRuns(rootAbs);
    default:
      throw makeError('BAD_ARGS', `unknown control plane section: ${section}`);
  }
}

export function collectControlPlaneSnapshot(root, { eventLimit = 100 } = {}) {
  const rootAbs = resolveRoot(root);
  const config = workspaceConfig(rootAbs);
  const repos = readReposSection(rootAbs, config);
  const runs = readRunsSection(repos);
  const approvals = readApprovalsSection(repos);
  const events = [];
  for (const repo of repos) {
    if (!repo.exists) continue;
    events.push(...repoJournalEvents(repo._abs, repo, eventLimit));
  }
  events.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));

  const workspaceRuns = summarizeWorkspaceRuns(rootAbs);
  const statusCounts = runs.reduce((acc, run) => {
    acc[run.status] = (acc[run.status] || 0) + 1;
    return acc;
  }, {});
  return {
    schemaVersion: CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    root: rootAbs,
    workspace: config ? { path: WORKSPACE_REL, ...config } : null,
    repos,
    workspaceRuns,
    runs,
    approvals,
    events: events.slice(0, eventLimit),
    summary: {
      repos: repos.length,
      installed: repos.filter((repo) => repo.installed).length,
      missing: repos.filter((repo) => !repo.exists).length,
      runs: runs.length,
      running: runs.filter((run) => ['PENDING', 'RUNNING'].includes(run.status)).length,
      suspended: runs.filter((run) => run.status === 'SUSPENDED').length,
      approvals: approvals.length,
      statusCounts,
      workspaceRuns: workspaceRuns.length,
    },
  };
}

export function readControlPlaneRun(root, repoRel, runId) {
  const repo = safeRepoPath(path.resolve(root), repoRel || '.');
  if (repo.rel === '.') {
    try {
      const run = readWorkspaceDagRun(repo.abs, runId);
      return { repo: repo.rel, kind: 'workspace', run };
    } catch (err) {
      if (err?.code !== 'WORKSPACE_RUN_NOT_FOUND') throw err;
      const run = readDagRun(repo.abs, runId);
      return { repo: repo.rel, kind: 'dag', run };
    }
  }
  const run = readDagRun(repo.abs, runId);
  return { repo: repo.rel, kind: 'dag', run };
}

export function readControlPlaneEvents(root, repoRel, runId) {
  const repo = safeRepoPath(path.resolve(root), repoRel || '.');
  return readWorkflowEvents(repo.abs, runId);
}
