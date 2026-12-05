import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isObject } from '../kernel/is-object.mjs';
import { writeAtomicSync } from '../install/atomic.mjs';
import { scrubSecrets } from './ticket-router.mjs';
import { buildWorkflowChildEnv } from './child-env.mjs';
import { runCommandAsync } from './dag/exec.mjs';
import { validateRunId } from './dag/definition.mjs';
import {
  normalizeBudgetConfig,
  createBudgetState,
  recordNodeBudgetUsage,
  evaluateBudget,
} from './dag/budget.mjs';
import {
  parseDag,
  renderAsciiGraph,
  renderMermaidGraph,
  DagEngine,
  RUN_STATUS,
  NODE_STATUS,
} from './dag-engine.mjs';

export const WORKSPACE_RUNS_DIR_REL = path.join('.flow-kit', 'workspace-runs');
const MAX_UPSTREAM_ENV_BYTES = 16 * 1024;

function makeErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// 暂停时长与挂起时间点由 workspace 快照预算账本自持（与 budget.mjs 的 pausedMs/suspendedAt 字段同口径）。
function readPausedMs(state) {
  const num = Number(state?.pausedMs);
  return Number.isFinite(num) && num > 0 ? num : 0;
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
  const normalizedRepos = [];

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
    // 与 workspace init 同闸：必须是 git 仓库（.git 目录或 worktree/submodule 的 .git 文件）
    if (!fs.existsSync(path.join(repoAbs, '.git'))) {
      throw makeErr('BAD_REPO', `Repository '${normRepo}' is not a git repository (missing .git)`);
    }

    const pipeline = typeof raw.pipeline === 'string' && raw.pipeline.trim() ? raw.pipeline.trim() : null;
    const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : null;
    const dependsOn = Array.isArray(raw.dependsOn)
      ? [...new Set(raw.dependsOn.map((d) => String(d || '').trim()).filter(Boolean))]
      : [];
    const exportsList = Array.isArray(raw.exports)
      ? raw.exports.map((e) => String(e || '').trim()).filter(Boolean)
      : [];
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `${id} (${normRepo})`;

    steps.set(id, {
      id,
      repo: normRepo,
      repoAbs,
      pipeline,
      command,
      dependsOn,
      exports: exportsList,
      title,
    });
    normalizedRepos.push({
      id,
      repo: normRepo,
      ...(pipeline ? { pipeline } : {}),
      ...(command ? { command } : {}),
      ...(exportsList.length ? { exports: exportsList } : {}),
      title,
      dependsOn,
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

  const budget = normalizeBudgetConfig(definition.budget);
  const dag = parseDag({
    name: definition.name || 'workspace-dag',
    version: definition.version || '1.0.0',
    description: definition.description || '',
    maxConcurrency: definition.maxConcurrency || 2,
    defaultRole: 'orchestrator',
    ...(budget ? { budget } : {}),
    nodes: dagNodes,
  });

  return {
    name: dag.name,
    version: dag.version,
    maxConcurrency: dag.maxConcurrency,
    budget,
    definition: {
      name: dag.name,
      version: dag.version,
      description: dag.description || '',
      maxConcurrency: dag.maxConcurrency,
      ...(budget ? { budget } : {}),
      repos: normalizedRepos,
    },
    dag,
    steps,
  };
}

export function renderWorkspaceDagGraph(parsed, { format = 'ascii', labels } = {}) {
  return format === 'mermaid'
    ? renderMermaidGraph(parsed.dag, labels)
    : renderAsciiGraph(parsed.dag, labels);
}

function resolveWorkspaceRunFile(rootAbs, runId) {
  validateRunId(runId);
  const runsDir = path.join(rootAbs, WORKSPACE_RUNS_DIR_REL);
  const fileAbs = path.resolve(runsDir, `${runId}.json`);
  const rel = path.relative(runsDir, fileAbs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw makeErr('INVALID_RUN_ID', `Workspace runId '${runId}' escapes workspace-runs directory`);
  }
  return { runsDir, fileAbs, runId };
}

function saveWorkspaceSnapshot(rootAbs, snapshot) {
  const { runsDir, fileAbs } = resolveWorkspaceRunFile(rootAbs, snapshot.runId);
  fs.mkdirSync(runsDir, { recursive: true });
  writeAtomicSync(fileAbs, `${JSON.stringify(snapshot, null, 2)}\n`);
}

function serializeUpstreamEnv(upstreamOutputs) {
  const json = scrubSecrets(JSON.stringify(upstreamOutputs || {}));
  if (Buffer.byteLength(json, 'utf8') <= MAX_UPSTREAM_ENV_BYTES) return json;
  return JSON.stringify({ truncated: true, keys: Object.keys(upstreamOutputs || {}) });
}

function collectCommandOutputs(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return { outputs: {}, artifacts: [] };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const safe = JSON.parse(scrubSecrets(JSON.stringify(parsed)));
      return {
        outputs: safe.outputs && typeof safe.outputs === 'object' ? safe.outputs : safe,
        artifacts: Array.isArray(safe.artifacts) ? safe.artifacts : [],
      };
    }
  } catch {
    // 非 JSON 标准输出保留摘要文本
  }
  return { outputs: { stdout: scrubSecrets(trimmed.slice(0, 2000)) }, artifacts: [] };
}

async function executeWorkspaceLoop({
  rootAbs,
  parsed,
  effectiveRunId,
  startedAt,
  stepStates,
  budgetConfig,
  budgetState,
  stepExecutor,
  budgetOverride = null,
}) {
  const active = new Set();
  const inFlight = new Map();
  let pausedByBudget = null;
  let pausedByApproval = false;

  const buildSnapshot = (status, finishedAt = null) => ({
    runId: effectiveRunId,
    name: parsed.name,
    status,
    startedAt,
    updatedAt: new Date().toISOString(),
    finishedAt,
    definition: parsed.definition,
    topologicalOrder: parsed.dag.topologicalOrder,
    budget: {
      config: budgetConfig,
      state: budgetState,
    },
    steps: Object.fromEntries(stepStates.entries()),
  });

  saveWorkspaceSnapshot(rootAbs, buildSnapshot(RUN_STATUS.RUNNING, null));

  const executeOne = async (stepId) => {
    const step = parsed.steps.get(stepId);
    const st = stepStates.get(stepId);
    st.status = NODE_STATUS.RUNNING;
    st.startedAt = st.startedAt || new Date().toISOString();
    st.error = null;
    st.budgetExceeded = false;
    active.add(stepId);

    const upstreamOutputs = {};
    for (const depId of step.dependsOn || []) {
      const depSt = stepStates.get(depId);
      if (!depSt) continue;
      upstreamOutputs[depId] = {
        repo: depSt.repo,
        status: depSt.status,
        subRunId: depSt.subRunId || null,
        outputs: depSt.outputs || {},
        artifacts: Array.isArray(depSt.artifacts) ? depSt.artifacts : [],
      };
    }

    const startMs = Date.now();
    try {
      let res;
      if (typeof stepExecutor === 'function') {
        res = await stepExecutor(step, { runId: effectiveRunId, root: rootAbs, upstreamOutputs });
      } else if (step.pipeline) {
        const pipeAbs = path.resolve(step.repoAbs, step.pipeline);
        const relPipe = path.relative(step.repoAbs, pipeAbs);
        if (!relPipe || relPipe.startsWith('..') || path.isAbsolute(relPipe)) {
          throw makeErr('INVALID_PATH', `Pipeline '${step.pipeline}' escapes repo '${step.repo}'`);
        }
        if (!fs.existsSync(pipeAbs)) {
          throw makeErr('FILE_NOT_FOUND', `Repo pipeline not found: ${step.repo}/${step.pipeline}`);
        }
        let subRes;
        if (st.subRunId) {
          const loaded = DagEngine.load(step.repoAbs, st.subRunId);
          subRes = await loaded.resume(budgetOverride ? { budgetOverride } : {});
        } else {
          const subDef = JSON.parse(fs.readFileSync(pipeAbs, 'utf8'));
          const engine = new DagEngine({ target: step.repoAbs, dag: subDef });
          // 子流水线启动前先落盘 subRunId 与外层快照：子运行中途崩溃仍可按断点恢复。
          st.subRunId = engine.runId;
          saveWorkspaceSnapshot(rootAbs, buildSnapshot(RUN_STATUS.RUNNING, null));
          subRes = await engine.run();
        }
        const subNodes = subRes.nodes || {};
        const stepOut = {};
        const stepArtifacts = new Set();
        for (const [nid, nst] of Object.entries(subNodes)) {
          if (nst?.outputs && Object.keys(nst.outputs).length > 0) stepOut[nid] = nst.outputs;
          for (const f of nst?.touchedFiles || []) stepArtifacts.add(`${step.repo}/${f}`);
        }
        const subBudget = subRes.budget?.state || null;
        const subBudgetExceeded = Boolean(subRes.budgetExceeded || subBudget?.exceeded);
        const subSuspended = subRes.status === RUN_STATUS.SUSPENDED;
        const subAwaitingApproval = subSuspended && !subBudgetExceeded
          && Object.values(subRes.nodes || {}).some((n) => n?.status === NODE_STATUS.AWAITING_APPROVAL);
        // 子运行返回的是累计预算用量；外层账本只记本次新增量，避免恢复时重复累加。
        const prevUsage = budgetState.nodeUsage?.[stepId] || {};
        const prevTokens = Number.isFinite(Number(prevUsage.tokens)) ? Number(prevUsage.tokens) : 0;
        const prevCost = Number.isFinite(Number(prevUsage.costUsd)) ? Number(prevUsage.costUsd) : 0;
        const usage = subBudget
          ? {
              totalTokens: Math.max(0, Number(subBudget.tokensUsed || 0) - prevTokens),
              costUsd: Math.max(0, Number(subBudget.costUsd || 0) - prevCost),
            }
          : null;
        res = {
          ok: subRes.status === RUN_STATUS.COMPLETED,
          awaitingApproval: subAwaitingApproval,
          ...(subBudgetExceeded ? { budgetExceeded: true } : {}),
          error: subBudgetExceeded
            ? `Sub-pipeline suspended: hard budget exceeded${subBudget?.exceededReasons?.length ? ` (${subBudget.exceededReasons.join('; ')})` : ''}`
            : (subSuspended
              ? (subAwaitingApproval ? 'Awaiting sub-pipeline human approval' : 'Sub-pipeline suspended')
              : (subRes.status === RUN_STATUS.COMPLETED ? null : `Sub-pipeline ended with ${subRes.status}`)),
          outputs: stepOut,
          artifacts: [...stepArtifacts],
          usage,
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
              FLOW_KIT_WORKSPACE_UPSTREAM_JSON: serializeUpstreamEnv(upstreamOutputs),
            },
          }),
        });
        const parsedOut = collectCommandOutputs(cmdRes.stdout);
        res = {
          ok: cmdRes.ok,
          error: cmdRes.ok ? null : (cmdRes.stderr || cmdRes.stdout || `exit ${cmdRes.exitCode}`),
          outputs: parsedOut.outputs,
          artifacts: parsedOut.artifacts,
        };
      } else {
        res = { ok: true, outputs: {}, artifacts: [] };
      }

      recordNodeBudgetUsage(budgetState, stepId, {
        durationMs: Date.now() - startMs,
        usage: res?.usage || null,
      });

      st.outputs = res?.outputs && typeof res.outputs === 'object' ? res.outputs : {};
      st.artifacts = Array.isArray(res?.artifacts) ? res.artifacts : [];

      if (res?.budgetExceeded) {
        st.status = NODE_STATUS.BLOCKED;
        st.error = res?.error || 'Sub-pipeline suspended: hard budget exceeded';
        st.budgetExceeded = true;
        pausedByBudget = pausedByBudget || {
          exceeded: true,
          shouldDegrade: false,
          reasons: [st.error],
        };
      } else if (res?.awaitingApproval) {
        st.status = NODE_STATUS.AWAITING_APPROVAL;
        st.error = res?.error || 'Awaiting sub-pipeline human approval';
        pausedByApproval = true;
      } else if (res?.ok) {
        st.finishedAt = new Date().toISOString();
        st.status = NODE_STATUS.COMPLETED;
      } else {
        st.finishedAt = new Date().toISOString();
        st.status = NODE_STATUS.FAILED;
        st.error = res?.error || 'Step failed';
      }
    } catch (err) {
      recordNodeBudgetUsage(budgetState, stepId, {
        durationMs: Date.now() - startMs,
        usage: null,
      });
      st.finishedAt = new Date().toISOString();
      st.status = NODE_STATUS.FAILED;
      st.error = err?.message || String(err);
    } finally {
      active.delete(stepId);
      saveWorkspaceSnapshot(rootAbs, buildSnapshot(RUN_STATUS.RUNNING, null));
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

    // evaluateBudget 内部已扣除 budgetState.pausedMs，不得再手动偏移 nowMs 导致双重扣减。
    const budgetEval = evaluateBudget(budgetConfig, budgetState, { startedAt });
    if (budgetEval.exceeded) {
      budgetState.exceeded = true;
      budgetState.exceededReasons = budgetEval.reasons;
      pausedByBudget = budgetEval;
      if (inFlight.size > 0) {
        await Promise.allSettled(inFlight.values());
      }
      break;
    }
    if (budgetEval.shouldDegrade) {
      budgetState.degraded = true;
    }

    const paused = Boolean(pausedByApproval || pausedByBudget);
    const readyIds = paused
      ? []
      : parsed.dag.topologicalOrder.filter((id) => stepStates.get(id).status === NODE_STATUS.READY);
    const slots = Math.max(0, parsed.maxConcurrency - active.size);
    for (const id of readyIds.slice(0, slots)) {
      const p = executeOne(id).finally(() => inFlight.delete(id));
      inFlight.set(id, p);
    }

    const anyLive = !paused && [...stepStates.values()].some(
      (s) => s.status === NODE_STATUS.PENDING || s.status === NODE_STATUS.READY || s.status === NODE_STATUS.RUNNING,
    );
    if ((!anyLive && active.size === 0) || (paused && active.size === 0)) break;

    if (inFlight.size > 0) {
      await Promise.race(inFlight.values());
    } else {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  const anyAwaiting = [...stepStates.values()].some((s) => s.status === NODE_STATUS.AWAITING_APPROVAL);
  const anyFailed = [...stepStates.values()].some((s) => s.status === NODE_STATUS.FAILED);
  let finalStatus;
  let finishedAt = null;
  if (pausedByBudget || anyAwaiting) {
    finalStatus = RUN_STATUS.SUSPENDED;
  } else if (anyFailed) {
    finalStatus = RUN_STATUS.FAILED;
    finishedAt = new Date().toISOString();
  } else {
    finalStatus = RUN_STATUS.COMPLETED;
    finishedAt = new Date().toISOString();
  }

  if (finalStatus === RUN_STATUS.SUSPENDED && budgetState) {
    budgetState.suspendedAt = new Date().toISOString();
  }
  const snapshot = buildSnapshot(finalStatus, finishedAt);
  saveWorkspaceSnapshot(rootAbs, snapshot);

  return {
    ok: finalStatus === RUN_STATUS.COMPLETED,
    ...(pausedByBudget ? { budgetExceeded: pausedByBudget, code: 'WORKSPACE_BUDGET_EXCEEDED' } : {}),
    ...snapshot,
  };
}

/**
 * 读取指定 runId 的跨仓 Workspace DAG 运行快照。
 */
export function readWorkspaceDagRun(root, runId) {
  const rootAbs = path.resolve(root || process.cwd());
  const { fileAbs } = resolveWorkspaceRunFile(rootAbs, runId);
  if (!fs.existsSync(fileAbs)) {
    throw makeErr('WORKSPACE_RUN_NOT_FOUND', `Workspace DAG run '${runId}' not found`);
  }
  return JSON.parse(fs.readFileSync(fileAbs, 'utf8'));
}

/**
 * 列出所有跨仓 Workspace DAG 运行快照（按更新时间倒序）。
 */
export function listWorkspaceDagRuns(root) {
  const rootAbs = path.resolve(root || process.cwd());
  const runsDir = path.join(rootAbs, WORKSPACE_RUNS_DIR_REL);
  if (!fs.existsSync(runsDir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const items = [];
  for (const f of files) {
    try {
      const snap = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (snap && typeof snap.runId === 'string') items.push(snap);
    } catch {
      // ignore corrupt file
    }
  }
  items.sort((a, b) => String(b.updatedAt || b.startedAt || '').localeCompare(String(a.updatedAt || a.startedAt || '')));
  return items;
}

/**
 * 按拓扑序并发编排多仓 Workspace DAG，支持跨仓产物传递、联合硬预算、子仓 DAG 或命令执行与持久化快照。
 */
export async function runWorkspaceDag({
  root,
  workspaceConfig,
  definition,
  dryRun = false,
  runId = null,
  stepExecutor = null,
  budgetOverride = null,
} = {}) {
  const rootAbs = path.resolve(root || process.cwd());
  const effectiveDef = budgetOverride
    ? { ...definition, budget: { ...(definition?.budget || {}), ...budgetOverride } }
    : definition;
  const parsed = parseWorkspaceDag(effectiveDef, workspaceConfig, rootAbs);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      name: parsed.name,
      ...(parsed.budget ? { budget: parsed.budget } : {}),
      topologicalOrder: parsed.dag.topologicalOrder,
      steps: parsed.dag.topologicalOrder.map((id) => {
        const s = parsed.steps.get(id);
        return { id: s.id, repo: s.repo, pipeline: s.pipeline, command: s.command, dependsOn: s.dependsOn };
      }),
    };
  }

  let effectiveRunId;
  if (runId) {
    validateRunId(runId);
    effectiveRunId = runId;
  } else {
    effectiveRunId = `ws-dag-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  }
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
      budgetExceeded: false,
      outputs: {},
      artifacts: [],
    });
  }

  return executeWorkspaceLoop({
    rootAbs,
    parsed,
    effectiveRunId,
    startedAt,
    stepStates,
    budgetConfig: parsed.budget || null,
    budgetState: createBudgetState(),
    stepExecutor,
  });
}

/**
 * 从持久化快照断点续跑跨仓 Workspace DAG：跳过已完成步骤，恢复挂起/失败步骤并支持预算调整。
 */
export async function resumeWorkspaceDag({
  root,
  workspaceConfig,
  runId,
  stepExecutor = null,
  budgetOverride = null,
} = {}) {
  const rootAbs = path.resolve(root || process.cwd());
  const snapshot = readWorkspaceDagRun(rootAbs, runId);
  if (snapshot.status === RUN_STATUS.COMPLETED) {
    return {
      ok: true,
      alreadyCompleted: true,
      ...snapshot,
    };
  }
  if (!snapshot.definition) {
    throw makeErr('INVALID_DAG_DEFINITION', `Workspace DAG snapshot '${runId}' does not contain a resumable definition`);
  }

  const parsed = parseWorkspaceDag(snapshot.definition, workspaceConfig, rootAbs);
  let budgetConfig = snapshot.budget?.config ? normalizeBudgetConfig(snapshot.budget.config) : parsed.budget;
  const snapshotBudgetState = isObject(snapshot.budget?.state) ? snapshot.budget.state : {};
  const budgetState = createBudgetState({
    ...snapshotBudgetState,
    exceeded: false,
    exceededReasons: [],
  });
  // 续跑时把挂起期间累计为 pausedMs，并清除本次挂起时间点。
  budgetState.pausedMs = readPausedMs(snapshotBudgetState);
  const suspendedAtMs = Date.parse(String(snapshotBudgetState.suspendedAt || ''));
  if (Number.isFinite(suspendedAtMs)) {
    budgetState.pausedMs += Math.max(0, Date.now() - suspendedAtMs);
  }
  budgetState.suspendedAt = null;

  if (budgetOverride && typeof budgetOverride === 'object') {
    budgetConfig = normalizeBudgetConfig({ ...(budgetConfig || {}), ...budgetOverride });
  }

  const startedAt = snapshot.startedAt || new Date().toISOString();
  const initialEval = evaluateBudget(budgetConfig, budgetState, { startedAt });
  if (initialEval.exceeded) {
    budgetState.exceeded = true;
    budgetState.exceededReasons = initialEval.reasons;
    budgetState.suspendedAt = new Date().toISOString();
    const nextSnapshot = {
      ...snapshot,
      status: RUN_STATUS.SUSPENDED,
      updatedAt: new Date().toISOString(),
      budget: { config: budgetConfig, state: budgetState },
    };
    saveWorkspaceSnapshot(rootAbs, nextSnapshot);
    return {
      ok: false,
      budgetExceeded: initialEval,
      code: 'WORKSPACE_BUDGET_EXCEEDED',
      ...nextSnapshot,
    };
  }

  const stepStates = new Map();
  for (const id of parsed.dag.topologicalOrder) {
    const s = parsed.steps.get(id);
    const prev = snapshot.steps?.[id] || {};
    const prevStatus = String(prev.status || NODE_STATUS.PENDING).toUpperCase();
    const shouldKeepDone = prevStatus === NODE_STATUS.COMPLETED;
    stepStates.set(id, {
      id,
      repo: s.repo,
      status: shouldKeepDone ? NODE_STATUS.COMPLETED : NODE_STATUS.PENDING,
      startedAt: prev.startedAt || null,
      finishedAt: shouldKeepDone ? (prev.finishedAt || null) : null,
      error: null,
      subRunId: prev.subRunId || null,
      budgetExceeded: shouldKeepDone ? Boolean(prev.budgetExceeded) : false,
      outputs: shouldKeepDone && prev.outputs ? prev.outputs : {},
      artifacts: shouldKeepDone && Array.isArray(prev.artifacts) ? prev.artifacts : [],
    });
  }

  return executeWorkspaceLoop({
    rootAbs,
    parsed,
    effectiveRunId: snapshot.runId,
    startedAt,
    stepStates,
    budgetConfig,
    budgetState,
    stepExecutor,
    budgetOverride,
  });
}
