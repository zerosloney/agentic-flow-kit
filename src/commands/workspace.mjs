import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { exitCodeForError } from '../cli/exit.mjs';
import { readManifest } from '../install/manifest.mjs';
import { readKitVersion } from '../install/version.mjs';
import { WORKSPACE_REL } from '../workflow/control-plane.mjs';
import {
  parseWorkspaceDag,
  renderWorkspaceDagGraph,
  runWorkspaceDag,
  resumeWorkspaceDag,
  readWorkspaceDagRun,
  listWorkspaceDagRuns,
} from '../workflow/workspace-dag.mjs';

// 多仓 Workspace：显式清单 + 各仓安装摘要。只读聚合，不隐式发现仓库，
// 也不把 workspace 配置混入单仓的 install-manifest。
export { WORKSPACE_REL };

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function resolveRoot(args, t) {
  const root = path.resolve(args.target || process.cwd());
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    fail('TARGET_MISSING', t('error.workspaceTargetMissing', { target: root }));
  }
  return root;
}

function repoArgs(args) {
  return (args.repos || [])
    .flatMap((value) => String(value).split(','))
    .map((value) => value.trim())
    .filter(Boolean);
}

export function readWorkspace(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, WORKSPACE_REL), 'utf8'));
  } catch {
    return null;
  }
}

function inspectRepo(root, rel, t) {
  const abs = path.resolve(root, rel);
  const normalized = path.relative(root, abs).replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized)) {
    fail('BAD_REPO', t('error.badRepo', { path: rel }));
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    fail('BAD_REPO', t('error.badRepoMissing', { path: normalized }));
  }
  if (!fs.existsSync(path.join(abs, '.git'))) {
    fail('BAD_REPO', t('error.badRepoGit', { path: normalized }));
  }
  const manifest = readManifest(abs);
  return {
    path: normalized,
    name: path.basename(abs),
    installed: Boolean(manifest),
    kitVersion: manifest?.version || null,
    hosts: manifest?.hosts || [],
    stack: manifest?.stack || null,
    language: manifest?.language || null,
    tier: manifest?.tier || null,
  };
}

function summarize(repos) {
  return {
    repos: repos.length,
    installed: repos.filter((repo) => repo.installed).length,
    missing: repos.filter((repo) => !repo.installed).length,
  };
}

function writeWorkspace(root, config) {
  const abs = path.join(root, WORKSPACE_REL);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function initCommand({ args, t, asJson, root }) {
  const requested = repoArgs(args);
  if (!requested.length) fail('MISSING_ARG', t('error.workspaceUsage'));
  const repos = requested.map((rel) => inspectRepo(root, rel, t));
  const previous = readWorkspace(root);
  const now = new Date().toISOString();
  const config = {
    kit: 'agentic-flow-kit',
    version: readKitVersion(),
    createdAt: previous?.createdAt || now,
    updatedAt: now,
    repos,
  };
  writeWorkspace(root, config);

  if (asJson) {
    console.log(JSON.stringify({ command: 'workspace init', target: root, path: WORKSPACE_REL, ...config }, null, 2));
  } else {
    console.log(t('workspace.init', { path: WORKSPACE_REL, count: repos.length }));
    for (const repo of repos) {
      console.log(t('workspace.repo', {
        path: repo.path,
        status: t(repo.installed ? 'workspace.installed' : 'workspace.notInstalled'),
        hosts: repo.hosts.join(', ') || '-',
      }));
    }
  }
  return 0;
}

function statusCommand({ t, asJson, root }) {
  const config = readWorkspace(root);
  if (!config) fail('NO_WORKSPACE', t('error.noWorkspace', { path: WORKSPACE_REL }));
  const repos = (config.repos || []).map((repo) => {
    try {
      return inspectRepo(root, repo.path, t);
    } catch (err) {
      if (err.code !== 'BAD_REPO') throw err;
      return { ...repo, installed: false, missingPath: true, hosts: [], kitVersion: null, stack: null, language: null, tier: null };
    }
  });
  const summary = summarize(repos);

  if (asJson) {
    console.log(JSON.stringify({
      command: 'workspace status',
      target: root,
      path: WORKSPACE_REL,
      version: config.version,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
      repos,
      summary,
    }, null, 2));
  } else {
    console.log(t('workspace.status', { path: WORKSPACE_REL, count: summary.repos, installed: summary.installed }));
    for (const repo of repos) {
      console.log(t('workspace.repo', {
        path: repo.path,
        status: t(repo.missingPath
          ? 'workspace.missingPath'
          : (repo.installed ? 'workspace.installed' : 'workspace.notInstalled')),
        hosts: repo.hosts.join(', ') || '-',
      }));
    }
  }
  return 0;
}

function parseBudgetOverrides(args, t) {
  const override = {};
  let hasAny = false;
  const parsePositive = (raw, flagName, field) => {
    if (raw === undefined || raw === null) return;
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) {
      fail('BAD_ARGS', t('workflow.dagBadBudgetOption', { flag: flagName, value: String(raw) }));
    }
    hasAny = true;
    override[field] = num;
  };
  parsePositive(args['budget-tokens'], '--budget-tokens', 'maxTokens');
  parsePositive(args['budget-cost'], '--budget-cost', 'maxCostUsd');
  parsePositive(args['budget-ms'], '--budget-ms', 'maxDurationMs');
  return hasAny ? override : null;
}

function workspaceResultExitCode(result) {
  if (result?.budgetExceeded || result?.code === 'WORKSPACE_BUDGET_EXCEEDED') {
    return exitCodeForError({ code: 'WORKSPACE_BUDGET_EXCEEDED' });
  }
  return result?.ok ? 0 : 1;
}

async function dagWorkspaceCommand({ args, t, asJson, root }) {
  const config = readWorkspace(root);
  if (!config) fail('NO_WORKSPACE', t('error.noWorkspace', { path: WORKSPACE_REL }));

  const subAction = String(args._[2] || 'run').toLowerCase();

  if (subAction === 'status') {
    const targetRunId = args._[3] || args.run || null;
    if (targetRunId) {
      const snap = readWorkspaceDagRun(root, String(targetRunId));
      if (asJson) {
        console.log(JSON.stringify({ ok: true, run: snap }, null, 2));
      } else {
        console.log(t('workspace.dagRunSummary', {
          runId: snap.runId,
          name: snap.name,
          status: snap.status,
          updatedAt: snap.updatedAt || snap.startedAt || '-',
        }));
        for (const st of Object.values(snap.steps || {})) {
          console.log(t('workspace.dagStepRow', { id: st.id, repo: st.repo, status: st.status }));
        }
      }
      return 0;
    }

    const runs = listWorkspaceDagRuns(root);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, count: runs.length, runs }, null, 2));
    } else if (runs.length === 0) {
      console.log(t('workspace.dagNoRuns'));
    } else {
      for (const snap of runs) {
        console.log(t('workspace.dagRunSummary', {
          runId: snap.runId,
          name: snap.name,
          status: snap.status,
          updatedAt: snap.updatedAt || snap.startedAt || '-',
        }));
      }
    }
    return 0;
  }

  if (subAction === 'resume') {
    const targetRunId = args._[3] || args.run;
    if (!targetRunId || typeof targetRunId !== 'string' || !targetRunId.trim()) {
      fail('BAD_ARGS', t('workspace.dagMissingRunId'));
    }
    const result = await resumeWorkspaceDag({
      root,
      workspaceConfig: config,
      runId: targetRunId.trim(),
      budgetOverride: parseBudgetOverrides(args, t),
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(t('workspace.dagDone', { runId: result.runId, status: result.status }));
      for (const st of Object.values(result.steps || {})) {
        console.log(t('workspace.dagStepRow', { id: st.id, repo: st.repo, status: st.status }));
      }
    }
    return workspaceResultExitCode(result);
  }

  const rawFile = args._[3] || args.file;
  if (!rawFile || typeof rawFile !== 'string' || !rawFile.trim()) {
    fail('BAD_ARGS', t('workspace.dagMissingFile'));
  }

  let fileAbs = path.resolve(rawFile.trim());
  if (!fs.existsSync(fileAbs)) {
    const alt = path.resolve(root, rawFile.trim());
    if (fs.existsSync(alt)) fileAbs = alt;
  }
  if (!fs.existsSync(fileAbs)) {
    fail('FILE_NOT_FOUND', t('error.fileNotFound', { file: rawFile }));
  }

  let definition;
  try {
    definition = JSON.parse(fs.readFileSync(fileAbs, 'utf8'));
  } catch (cause) {
    fail('INVALID_JSON', `Invalid workspace DAG JSON (${fileAbs}): ${cause.message}`);
  }

  if (subAction === 'graph') {
    const format = String(args.format || 'ascii').toLowerCase();
    if (format !== 'ascii' && format !== 'mermaid') {
      fail('BAD_ARGS', t('workflow.dagInvalidFormat', { format }));
    }
    const parsed = parseWorkspaceDag(definition, config, root);
    const content = renderWorkspaceDagGraph(parsed, { format });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, format, content }, null, 2));
    } else {
      console.log(content);
    }
    return 0;
  }

  if (subAction === 'run') {
    const dryRun = flag(args, 'dry-run');
    const requestedRunId = args.run ? String(args.run) : null;
    if (requestedRunId && !dryRun) {
      let snapshotExists = false;
      try {
        readWorkspaceDagRun(root, requestedRunId);
        snapshotExists = true;
      } catch (err) {
        if (err?.code !== 'WORKSPACE_RUN_NOT_FOUND') throw err;
      }
      if (snapshotExists) {
        const err = new Error(t('workflow.dagRunAlreadyExists', { runId: requestedRunId }));
        err.code = 'BAD_ARGS';
        throw err;
      }
    }
    const result = await runWorkspaceDag({
      root,
      workspaceConfig: config,
      definition,
      dryRun,
      runId: requestedRunId,
      budgetOverride: parseBudgetOverrides(args, t),
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      return workspaceResultExitCode(result);
    }
    if (dryRun) {
      console.log(t('workspace.dagDryRunOk', {
        name: result.name,
        order: result.topologicalOrder.join(' -> '),
      }));
      return 0;
    }
    console.log(t('workspace.dagDone', { runId: result.runId, status: result.status }));
    for (const st of Object.values(result.steps || {})) {
      console.log(t('workspace.dagStepRow', { id: st.id, repo: st.repo, status: st.status }));
    }
    return workspaceResultExitCode(result);
  }

  fail('BAD_COMMAND', t('error.workspaceUsage'));
  return 2;
}

export async function workspaceCommand({ args, t }) {
  const root = resolveRoot(args, t);
  const asJson = args.flags.has('json');
  const sub = args._[1] || 'status';
  if (sub === 'init') return initCommand({ args, t, asJson, root });
  if (sub === 'status') return statusCommand({ t, asJson, root });
  if (sub === 'dag') return dagWorkspaceCommand({ args, t, asJson, root });
  fail('BAD_COMMAND', t('error.workspaceUsage'));
  return 2;
}
