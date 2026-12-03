import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isObject } from '../kernel/is-object.mjs';
import { writeAtomicSync } from '../install/atomic.mjs';
import { buildWorkflowChildEnv } from './child-env.mjs';
import { runCommandAsync } from './dag/exec.mjs';
import {
  parseDag,
  renderAsciiGraph,
  renderMermaidGraph,
  DagEngine,
  RUN_STATUS,
  NODE_STATUS,
} from './dag-engine.mjs';

export const WORKSPACE_RUNS_DIR_REL = path.join('.flow-kit', 'workspace-runs');

function makeErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normPosix(p) {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * 解析跨仓 Workspace DAG 定义并绑定已登记仓库路径与拓扑排序。
 */
export function parseWorkspaceDag(definition, workspaceConfig, root) {
  if (!isObject(definition)) {
    throw makeErr('INVALID_DAG_DEFINITION', 'Workspace DAG definition must be a JSON object');
  }
  const rootAbs = path.resolve(root || process.cwd());
  const rawSteps = Array.isArray(definition.repos)
    ? definition.repos
    : (Array.isArray(definition.nodes) ? definition.nodes : null);
  if (!rawSteps || rawSteps.length === 0) {
    throw makeErr('EMPTY_DAG', 'Workspace DAG must contain a non-empty repos (or nodes) array');
  }

  const registeredRepos = new Map();
  for (const r of workspaceConfig?.repos || []) {
    const norm = normPosix(r?.path);
    if (norm) registeredRepos.set(norm, r);
  }

  const steps = new Map();
  const dagNodes = [];

  for (const raw of rawSteps) {
    if (!isObject(raw)) {
      throw makeErr('INVALID_DAG_DEFINITION', 'Each workspace DAG step must be a JSON object');
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const rawRepo = typeof raw.repo === 'string' ? raw.repo.trim() : '';
    if (!id) {
      throw makeErr('INVALID_NODE_ID', 'Workspace DAG step must specify a non-empty id');
    }
    if (!rawRepo) {
      throw makeErr('BAD_REPO', `Workspace DAG step '${id}' must specify a repo path`);
    }
    const normRepo = normPosix(rawRepo);
    if (!registeredRepos.has(normRepo)) {
      throw makeErr('UNKNOWN_WORKSPACE_REPO', `Repository '${normRepo}' in step '${id}' is not registered in .flow-kit/workspace.json`);
    }

    const repoAbs = path.resolve(rootAbs, normRepo);
    const relFromRoot = path.relative(rootAbs, repoAbs);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      throw makeErr('BAD_REPO', `Repository path '${rawRepo}' escapes workspace root`);
    }
    if (!fs.existsSync(repoAbs) || !fs.statSync(repoAbs).isDirectory()) {
      throw makeErr('BAD_REPO', `Repository directory missing on disk: ${normRepo}`);
    }

    const pipeline = typeof raw.pipeline === 'string' && raw.pipeline.trim() ? raw.pipeline.trim() : null;
    const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : null;
    const dependsOn = Array.isArray(raw.dependsOn)
      ? [...new Set(raw.dependsOn.map((d) => String(d || '').trim()).filter(Boolean))]
      : [];

    steps.set(id, {
      id,
      repo: normRepo,
      repoAbs,
      pipeline,
      command,
      dependsOn,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `${id} (${normRepo})`,
    });

    dagNodes.push({
      id,
      role: 'orchestrator',
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `${id} [${normRepo}]`,
      action: pipeline ? 'work-order' : (command ? 'run-script' : 'noop'),
      command,
      dependsOn,
      meta: { repo: normRepo, ...(pipeline ? { pipeline } : {}) },
    });
  }

  const dag = parseDag({
    name: definition.name || 'workspace-dag',
    version: definition.version || '1.0.0',
    description: definition.description || '',
    maxConcurrency: definition.maxConcurrency || 2,
    defaultRole: 'orchestrator',
    nodes: dagNodes,
  });

  return {
    name: dag.name,
    version: dag.version,
    maxConcurrency: dag.maxConcurrency,
    dag,
    steps,
  };
}

export function renderWorkspaceDagGraph(parsed, { format = 'ascii', labels } = {}) {
  return format === 'mermaid'
    ? renderMermaidGraph(parsed.dag, labels)
    : renderAsciiGraph(parsed.dag, labels);
}

/**
 * 按拓扑序并发编排多仓 Workspace DAG，支持子仓 DAG 流水线或命令执行并持久化跨仓运行快照。
 */
export async function runWorkspaceDag({
  root,
  workspaceConfig,
  definition,
  dryRun = false,
  runId = null,
  stepExecutor = null,
} = {}) {
  const rootAbs = path.resolve(root || process.cwd());
  const parsed = parseWorkspaceDag(definition, workspaceConfig, rootAbs);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      name: parsed.name,
      topologicalOrder: parsed.dag.topologicalOrder,
      steps: parsed.dag.topologicalOrder.map((id) => {
        const s = parsed.steps.get(id);
        return { id: s.id, repo: s.repo, pipeline: s.pipeline, command: s.command, dependsOn: s.dependsOn };
      }),
    };
  }

  const effectiveRunId = runId || `ws-dag-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const stepStates = new Map();
  for (const id of parsed.dag.topologicalOrder) {
    const s = parsed.steps.get(id);
    stepStates.set(id, {
      id,
      repo: s.repo,
      status: NODE_STATUS.PENDING,
      startedAt: null,
      finishedAt: null,
      error: null,
      subRunId: null,
    });
  }

  const active = new Set();
  const inFlight = new Map();

  const executeOne = async (stepId) => {
    const step = parsed.steps.get(stepId);
    const st = stepStates.get(stepId);
    st.status = NODE_STATUS.RUNNING;
    st.startedAt = new Date().toISOString();
    active.add(stepId);

    try {
      let res;
      if (typeof stepExecutor === 'function') {
        res = await stepExecutor(step, { runId: effectiveRunId, root: rootAbs });
      } else if (step.pipeline) {
        const pipeAbs = path.resolve(step.repoAbs, step.pipeline);
        const relPipe = path.relative(step.repoAbs, pipeAbs);
        if (!relPipe || relPipe.startsWith('..') || path.isAbsolute(relPipe)) {
          throw makeErr('INVALID_PATH', `Pipeline '${step.pipeline}' escapes repo '${step.repo}'`);
        }
        if (!fs.existsSync(pipeAbs)) {
          throw makeErr('FILE_NOT_FOUND', `Repo pipeline not found: ${step.repo}/${step.pipeline}`);
        }
        const subDef = JSON.parse(fs.readFileSync(pipeAbs, 'utf8'));
        const engine = new DagEngine({ target: step.repoAbs, dag: subDef });
        const subRes = await engine.run();
        st.subRunId = subRes.runId;
        res = {
          ok: subRes.status === RUN_STATUS.COMPLETED,
          error: subRes.status === RUN_STATUS.COMPLETED ? null : `Sub-pipeline ended with ${subRes.status}`,
        };
      } else if (step.command) {
        const cmdRes = await runCommandAsync(step.command, {
          cwd: step.repoAbs,
          env: buildWorkflowChildEnv({
            target: step.repoAbs,
            executorKind: 'script',
            extraEnv: {
              FLOW_KIT_WORKSPACE_RUN: effectiveRunId,
              FLOW_KIT_WORKSPACE_STEP: stepId,
            },
          }),
        });
        res = { ok: cmdRes.ok, error: cmdRes.ok ? null : (cmdRes.stderr || cmdRes.stdout || `exit ${cmdRes.exitCode}`) };
      } else {
        res = { ok: true };
      }

      st.finishedAt = new Date().toISOString();
      if (res?.ok) {
        st.status = NODE_STATUS.COMPLETED;
      } else {
        st.status = NODE_STATUS.FAILED;
        st.error = res?.error || 'Step failed';
      }
    } catch (err) {
      st.finishedAt = new Date().toISOString();
      st.status = NODE_STATUS.FAILED;
      st.error = err?.message || String(err);
    } finally {
      active.delete(stepId);
    }
  };

  while (true) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of parsed.dag.topologicalOrder) {
        const st = stepStates.get(id);
        if (st.status !== NODE_STATUS.PENDING) continue;
        const deps = parsed.steps.get(id).dependsOn;
        let allOk = true;
        let anyFailed = false;
        for (const depId of deps) {
          const depSt = stepStates.get(depId);
          if (!depSt || depSt.status !== NODE_STATUS.COMPLETED) allOk = false;
          if (depSt && (depSt.status === NODE_STATUS.FAILED || depSt.status === NODE_STATUS.SKIPPED)) anyFailed = true;
        }
        if (anyFailed) {
          st.status = NODE_STATUS.SKIPPED;
          st.error = 'Upstream repository step failed';
          changed = true;
        } else if (allOk) {
          st.status = NODE_STATUS.READY;
          changed = true;
        }
      }
    }

    const readyIds = parsed.dag.topologicalOrder.filter((id) => stepStates.get(id).status === NODE_STATUS.READY);
    const slots = Math.max(0, parsed.maxConcurrency - active.size);
    for (const id of readyIds.slice(0, slots)) {
      const p = executeOne(id).finally(() => inFlight.delete(id));
      inFlight.set(id, p);
    }

    const anyLive = [...stepStates.values()].some(
      (s) => s.status === NODE_STATUS.PENDING || s.status === NODE_STATUS.READY || s.status === NODE_STATUS.RUNNING,
    );
    if (!anyLive && active.size === 0) break;

    if (inFlight.size > 0) {
      await Promise.race(inFlight.values());
    } else {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  const anyFailed = [...stepStates.values()].some((s) => s.status === NODE_STATUS.FAILED);
  const status = anyFailed ? RUN_STATUS.FAILED : RUN_STATUS.COMPLETED;
  const finishedAt = new Date().toISOString();
  const snapshot = {
    runId: effectiveRunId,
    name: parsed.name,
    status,
    startedAt,
    finishedAt,
    topologicalOrder: parsed.dag.topologicalOrder,
    steps: Object.fromEntries(stepStates.entries()),
  };

  const runsDir = path.join(rootAbs, WORKSPACE_RUNS_DIR_REL);
  fs.mkdirSync(runsDir, { recursive: true });
  writeAtomicSync(path.join(runsDir, `${effectiveRunId}.json`), JSON.stringify(snapshot, null, 2) + '\n');

  return {
    ok: status === RUN_STATUS.COMPLETED,
    ...snapshot,
  };
}
