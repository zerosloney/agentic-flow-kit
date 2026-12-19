import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT, exitCodeForError } from '../src/cli/exit.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpWorkspace() {
  const dir = makeTmp('flow-kit-workspace-');
  return dir;
}

function gitRepo(root, rel) {
  const abs = path.join(root, rel);
  fs.mkdirSync(abs, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: abs });
  return abs;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function json(r) {
  assert.equal(r.stdout.trim().startsWith('{'), true, `expected JSON, got: ${r.stdout.slice(0, 300)}`);
  return JSON.parse(r.stdout);
}

test('workspace init records repo install summaries and status aggregates them', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  gitRepo(root, 'web');
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', 'api', '--json'], root).status, 0);

  const init = json(run(['workspace', 'init', '--repos', 'api', 'web', '--target', '.', '--json'], root));
  assert.equal(init.command, 'workspace init');
  assert.equal(init.repos.length, 2);
  const api = init.repos.find((repo) => repo.path === 'api');
  assert.equal(api.installed, true);
  assert.deepEqual(api.hosts, ['claude']);
  assert.equal(api.stack, 'node');
  assert.equal(init.repos.find((repo) => repo.path === 'web').installed, false);

  const configPath = path.join(root, '.flow-kit/workspace.json');
  assert.equal(fs.existsSync(configPath), true);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(config.kit, 'agentic-flow-kit');
  assert.equal(config.createdAt, init.createdAt);

  const status = json(run(['workspace', 'status', '--target', '.', '--json'], root));
  assert.equal(status.command, 'workspace status');
  assert.deepEqual(status.summary, { repos: 2, installed: 1, missing: 1 });
  assert.equal(status.repos.find((repo) => repo.path === 'api').installed, true);
});

test('workspace init is idempotent and preserves createdAt', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  const first = json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));
  const second = json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));
  assert.equal(second.createdAt, first.createdAt);
  assert.equal(second.repos.length, 1);
});

test('workspace status flags a repo path that disappeared after init', () => {
  const root = tmpWorkspace();
  const web = gitRepo(root, 'web');
  json(run(['workspace', 'init', '--repos', 'web', '--target', '.', '--json'], root));
  fs.rmSync(web, { recursive: true, force: true });

  const status = json(run(['workspace', 'status', '--target', '.', '--json'], root));
  assert.equal(status.repos[0].missingPath, true);
  assert.equal(status.repos[0].installed, false);
  assert.equal(status.summary.missing, 1);
});

test('workspace rejects invalid repos and missing configuration', () => {
  const root = tmpWorkspace();
  fs.mkdirSync(path.join(root, 'plain'));
  const noGit = run(['workspace', 'init', '--repos', 'plain', '--target', '.', '--json'], root);
  assert.equal(noGit.status, 2);
  assert.match(noGit.stderr, /git/);

  const outside = run(['workspace', 'init', '--repos', '../outside', '--target', '.', '--json'], root);
  assert.equal(outside.status, 2);

  const noRepos = run(['workspace', 'init', '--target', '.', '--json'], root);
  assert.equal(noRepos.status, 2);

  const missing = run(['workspace', 'status', '--target', '.', '--json'], root);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /workspace/i);
});

test('workspace human output is localized', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  const r = run(['workspace', 'init', '--repos', 'api', '--target', '.', '--lang', 'en'], root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Initialized workspace/);
  assert.match(r.stdout, /api/);
  const status = run(['workspace', 'status', '--target', '.', '--lang', 'en'], root);
  assert.match(status.stdout, /Workspace:/);
});

test('workspace dag runs cross-repo pipelines in topological order, renders graphs, and rejects unknown repos', () => {
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  const web = gitRepo(root, 'web');
  fs.writeFileSync(path.join(api, 'ok.mjs'), 'import fs from "node:fs"; fs.writeFileSync("api-done.txt", "1");\n');
  fs.writeFileSync(path.join(web, 'ok.mjs'), 'import fs from "node:fs"; fs.writeFileSync("web-done.txt", "1");\n');

  assert.equal(run(['workspace', 'init', '--repos', 'api', 'web', '--target', '.', '--json'], root).status, 0);

  const wsDagPath = path.join(root, 'ws-dag.json');
  fs.writeFileSync(wsDagPath, JSON.stringify({
    name: 'cross-repo-release',
    maxConcurrency: 2,
    repos: [
      { id: 'build-api', repo: 'api', command: `${JSON.stringify(process.execPath)} ok.mjs`, dependsOn: [] },
      { id: 'build-web', repo: 'web', command: `${JSON.stringify(process.execPath)} ok.mjs`, dependsOn: ['build-api'] },
    ],
  }, null, 2));

  // 1. Graph rendering (ASCII & Mermaid)
  const rGraph = run(['workspace', 'dag', 'graph', wsDagPath, '--format', 'mermaid', '--target', '.', '--json'], root);
  assert.equal(rGraph.status, 0, rGraph.stderr);
  assert.match(JSON.parse(rGraph.stdout).content, /build-api --> build-web/);

  // 2. Dry-run topology verification
  const rDry = run(['workspace', 'dag', 'run', wsDagPath, '--dry-run', '--target', '.', '--json'], root);
  assert.equal(rDry.status, 0, rDry.stderr);
  assert.deepEqual(JSON.parse(rDry.stdout).topologicalOrder, ['build-api', 'build-web']);

  // 3. Real cross-repo execution
  const rRun = run(['workspace', 'dag', 'run', wsDagPath, '--run', 'ws-run-1', '--target', '.', '--json'], root);
  assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
  const runData = JSON.parse(rRun.stdout);
  assert.equal(runData.ok, true);
  assert.equal(runData.status, 'COMPLETED');
  assert.equal(fs.existsSync(path.join(api, 'api-done.txt')), true);
  assert.equal(fs.existsSync(path.join(web, 'web-done.txt')), true);
  assert.equal(fs.existsSync(path.join(root, '.flow-kit', 'workspace-runs', 'ws-run-1.json')), true);

  // 4. Rejects unregistered repo with exit 2 (UNKNOWN_WORKSPACE_REPO)
  const badDagPath = path.join(root, 'bad-ws-dag.json');
  fs.writeFileSync(badDagPath, JSON.stringify({
    name: 'bad-ws',
    repos: [{ id: 'x', repo: 'unregistered-repo', dependsOn: [] }],
  }));
  const rBad = run(['workspace', 'dag', 'run', badDagPath, '--target', '.'], root);
  assert.equal(rBad.status, 2);
});

test('workspace dag passes upstreamOutputs, enforces joint budget, and supports CLI status & resume', () => {
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  const web = gitRepo(root, 'web');

  // api 输出 JSON outputs + artifacts
  fs.writeFileSync(path.join(api, 'emit.mjs'), `
    console.log(JSON.stringify({ outputs: { apiVersion: 'v2' }, artifacts: ['dist/schema.json'] }));
  `);
  // web 读取 FLOW_KIT_WORKSPACE_UPSTREAM_JSON，并可通过 toggle 文件控制首次失败、续跑成功
  fs.writeFileSync(path.join(web, 'consume.mjs'), `
    import fs from 'node:fs';
    if (fs.existsSync('fail-once.flag')) {
      fs.unlinkSync('fail-once.flag');
      process.exit(1);
    }
    const up = JSON.parse(process.env.FLOW_KIT_WORKSPACE_UPSTREAM_JSON || '{}');
    fs.writeFileSync('web-upstream.json', JSON.stringify(up), 'utf8');
  `);
  fs.writeFileSync(path.join(web, 'fail-once.flag'), '1');

  assert.equal(run(['workspace', 'init', '--repos', 'api', 'web', '--target', '.', '--json'], root).status, 0);

  const wsDagPath = path.join(root, 'ws-resume.json');
  fs.writeFileSync(wsDagPath, JSON.stringify({
    name: 'ws-artifact-resume',
    maxConcurrency: 1,
    budget: { maxDurationMs: 60000 },
    repos: [
      { id: 'build-api', repo: 'api', command: `${JSON.stringify(process.execPath)} emit.mjs`, dependsOn: [] },
      { id: 'build-web', repo: 'web', command: `${JSON.stringify(process.execPath)} consume.mjs`, dependsOn: ['build-api'] },
    ],
  }, null, 2));

  // 1. 首次执行：api 完成并产出 outputs，web 失败
  const rFirst = run(['workspace', 'dag', 'run', wsDagPath, '--run', 'ws-resume-1', '--target', '.', '--json'], root);
  assert.equal(rFirst.status, 1);
  const firstJson = json(rFirst);
  assert.equal(firstJson.status, 'FAILED');
  assert.equal(firstJson.steps['build-api'].status, 'COMPLETED');
  assert.equal(firstJson.steps['build-api'].outputs.apiVersion, 'v2');
  assert.equal(firstJson.steps['build-web'].status, 'FAILED');

  // 2. status 查询
  const rStatus = run(['workspace', 'dag', 'status', 'ws-resume-1', '--target', '.', '--json'], root);
  assert.equal(rStatus.status, 0, rStatus.stderr);
  assert.equal(json(rStatus).run.runId, 'ws-resume-1');

  // 3. 断点续跑：跳过已完成 api，重试 web 并通过环境变量收到 api 的上游产出
  const rResume = run(['workspace', 'dag', 'resume', 'ws-resume-1', '--target', '.', '--json'], root);
  assert.equal(rResume.status, 0, rResume.stderr + rResume.stdout);
  const resumeJson = json(rResume);
  assert.equal(resumeJson.ok, true);
  assert.equal(resumeJson.status, 'COMPLETED');
  const capturedUp = JSON.parse(fs.readFileSync(path.join(web, 'web-upstream.json'), 'utf8'));
  assert.equal(capturedUp['build-api'].outputs.apiVersion, 'v2');
  assert.deepEqual(capturedUp['build-api'].artifacts, ['dist/schema.json']);
});

test('workspace dag rejects repos without .git (dir or file required)', async () => {
  const { parseWorkspaceDag } = await import('../src/workflow/workspace-dag.mjs');
  const root = tmpWorkspace();
  const svc = path.join(root, 'svc-a');
  fs.mkdirSync(svc, { recursive: true });
  fs.writeFileSync(path.join(svc, 'file.txt'), 'x\n');
  const wsConfig = { repos: [{ path: 'svc-a' }] };
  const def = { name: 'ws-nogit', repos: [{ id: 'a', repo: 'svc-a' }] };
  assert.throws(
    () => parseWorkspaceDag(def, wsConfig, root),
    (e) => e.code === 'BAD_REPO' && /\.git/.test(e.message),
  );
  // .git 文件形态（worktree / submodule）应放行
  fs.writeFileSync(path.join(svc, '.git'), 'gitdir: ../elsewhere\n');
  parseWorkspaceDag(def, wsConfig, root);
});

test('workspace dag enforces joint token budget suspension and resumes with budgetOverride', async () => {
  const { runWorkspaceDag, resumeWorkspaceDag } = await import('../src/workflow/workspace-dag.mjs');
  const root = tmpWorkspace();
  gitRepo(root, 'svc-a');
  gitRepo(root, 'svc-b');
  const wsConfig = { repos: [{ path: 'svc-a' }, { path: 'svc-b' }] };
  const def = {
    name: 'ws-budget-test',
    maxConcurrency: 1,
    budget: { maxTokens: 100 },
    repos: [
      { id: 'step-a', repo: 'svc-a', dependsOn: [] },
      { id: 'step-b', repo: 'svc-b', dependsOn: ['step-a'] },
    ],
  };

  let calls = 0;
  const first = await runWorkspaceDag({
    root,
    workspaceConfig: wsConfig,
    definition: def,
    runId: 'ws-budget-1',
    stepExecutor: async (step) => {
      calls += 1;
      return { ok: true, outputs: { step: step.id }, usage: { totalTokens: 150, costUsd: 0.02 } };
    },
  });
  assert.equal(first.status, 'SUSPENDED');
  assert.equal(first.budget.state.exceeded, true);
  assert.equal(calls, 1);

  const resumed = await resumeWorkspaceDag({
    root,
    workspaceConfig: wsConfig,
    runId: 'ws-budget-1',
    budgetOverride: { maxTokens: 500 },
    stepExecutor: async (step, ctx) => {
      calls += 1;
      assert.equal(ctx.upstreamOutputs['step-a'].outputs.step, 'step-a');
      return { ok: true, outputs: { step: step.id }, usage: { totalTokens: 120, costUsd: 0.01 } };
    },
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(calls, 2);
  assert.equal(resumed.budget.state.tokensUsed, 270);
});

test('workspace dag resume excludes suspended wait time from maxDurationMs budget', async () => {
  const { runWorkspaceDag, resumeWorkspaceDag } = await import('../src/workflow/workspace-dag.mjs');
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  const wsConfig = { repos: [{ path: 'api' }] };
  const def = {
    name: 'ws-pause-budget',
    budget: { maxDurationMs: 60000 },
    repos: [{ id: 'gate', repo: 'api', dependsOn: [] }],
  };

  const first = await runWorkspaceDag({
    root,
    workspaceConfig: wsConfig,
    definition: def,
    runId: 'ws-pause-budget-1',
    stepExecutor: async () => ({ ok: false, awaitingApproval: true, error: 'Approve me' }),
  });
  assert.equal(first.status, 'SUSPENDED');
  assert.equal(typeof first.budget.state.suspendedAt, 'string');

  await new Promise((resolve) => setTimeout(resolve, 150));

  const resumed = await resumeWorkspaceDag({
    root,
    workspaceConfig: wsConfig,
    runId: 'ws-pause-budget-1',
    stepExecutor: async () => ({ ok: true, outputs: {} }),
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.status, 'COMPLETED');
  assert.ok(resumed.budget.state.pausedMs >= 100, `pausedMs must capture the wait, got ${resumed.budget.state.pausedMs}`);
  assert.equal(resumed.budget.state.suspendedAt, null);
});

test('workspace dag rejects invalid budget overrides as usage errors', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));

  const dagPath = path.join(root, 'invalid-budget-dag.json');
  fs.writeFileSync(dagPath, JSON.stringify({
    name: 'invalid-budget-dag',
    repos: [{ id: 'noop', repo: 'api', dependsOn: [] }],
  }, null, 2));

  const r = run(['workspace', 'dag', 'run', dagPath, '--budget-tokens', 'abc', '--target', '.', '--lang', 'en'], root);
  assert.equal(r.status, EXIT.USAGE, r.stderr);
  assert.match(r.stderr, /Invalid budget option --budget-tokens='abc'/);
});

test('workspace dag budget suspension exposes WORKSPACE_BUDGET_EXCEEDED and exits with conflict code', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));

  const dagPath = path.join(root, 'over-budget-dag.json');
  fs.writeFileSync(dagPath, JSON.stringify({
    name: 'over-budget-dag',
    budget: { maxDurationMs: 1 },
    repos: [{
      id: 'slow',
      repo: 'api',
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{}, 300)"`,
      dependsOn: [],
    }],
  }, null, 2));

  assert.equal(exitCodeForError({ code: 'WORKSPACE_BUDGET_EXCEEDED' }), EXIT.CONFLICT);

  const r = run(['workspace', 'dag', 'run', dagPath, '--target', '.', '--json'], root);
  assert.equal(r.status, EXIT.CONFLICT, r.stderr + r.stdout);
  const data = json(r);
  assert.equal(data.status, 'SUSPENDED');
  assert.equal(data.code, 'WORKSPACE_BUDGET_EXCEEDED');
  assert.ok(data.budgetExceeded);
  assert.equal(typeof data.budget.state.suspendedAt, 'string');
});

test('workspace dag labels sub-pipeline budget suspension as budget exceeded, not human approval', () => {
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));

  fs.writeFileSync(path.join(api, 'sub-budget.json'), JSON.stringify({
    name: 'sub-budget-pipeline',
    budget: { maxDurationMs: 1 },
    nodes: [{
      id: 'slow',
      role: 'orchestrator',
      action: 'run-script',
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{}, 200)"`,
      dependsOn: [],
    }],
  }, null, 2));

  const dagPath = path.join(root, 'ws-sub-budget.json');
  fs.writeFileSync(dagPath, JSON.stringify({
    name: 'ws-sub-budget',
    repos: [{ id: 'sub', repo: 'api', pipeline: 'sub-budget.json', dependsOn: [] }],
  }, null, 2));

  const r = run(['workspace', 'dag', 'run', dagPath, '--target', '.', '--json'], root);
  assert.equal(r.status, EXIT.CONFLICT, r.stderr + r.stdout);
  const data = json(r);
  assert.equal(data.status, 'SUSPENDED');
  assert.equal(data.steps.sub.budgetExceeded, true);
  assert.match(data.steps.sub.error, /budget exceeded/i);
  assert.doesNotMatch(data.steps.sub.error, /human approval/i);
  assert.doesNotMatch(data.steps.sub.error, /Awaiting/i);
});

test('workspace dag persists subRunId to the snapshot before launching the sub-engine', async () => {
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));

  fs.writeFileSync(path.join(api, 'slow-pipeline.json'), JSON.stringify({
    name: 'slow-pipeline',
    nodes: [{
      id: 'sleep',
      role: 'orchestrator',
      action: 'run-script',
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{}, 4000)"`,
      dependsOn: [],
    }],
  }, null, 2));

  const dagPath = path.join(root, 'ws-slow.json');
  fs.writeFileSync(dagPath, JSON.stringify({
    name: 'ws-slow',
    repos: [{ id: 'slow', repo: 'api', pipeline: 'slow-pipeline.json', dependsOn: [] }],
  }, null, 2));

  const runId = 'ws-subrun-persist-1';
  const child = spawn(process.execPath, [
    BIN, 'workspace', 'dag', 'run', dagPath, '--run', runId, '--target', '.', '--json',
  ], {
    cwd: root,
    env: { ...process.env, FLOW_KIT_TEST: '1' },
    stdio: 'ignore',
  });

  const runFile = path.join(root, '.flow-kit', 'workspace-runs', `${runId}.json`);
  let snapshot = null;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      snapshot = JSON.parse(fs.readFileSync(runFile, 'utf8'));
      // 等稳定观测点：subRunId 已持久化且状态仍为 RUNNING；只认 subRunId 会撞上子引擎
      // 快速失败后的 FAILED 快照（CI 偶发，BACKLOG #85）。
      if (snapshot?.steps?.slow?.subRunId && snapshot.steps.slow.status === 'RUNNING') break;
    } catch {
      // snapshot not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  try {
    assert.ok(snapshot, 'workspace snapshot should be written while the run is active');
    assert.equal(snapshot.steps.slow.status, 'RUNNING');
    assert.match(String(snapshot.steps.slow.subRunId), /^dag-/);
    assert.equal(child.exitCode, null, 'subRunId must be observable while the sub-engine is still running');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

test('workspace dag resume does not double-subtract pausedMs from maxDurationMs', () => {
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));

  fs.writeFileSync(path.join(api, 'ok-pipeline.json'), JSON.stringify({
    name: 'ok-pipeline',
    nodes: [{ id: 'noop', role: 'orchestrator', action: 'noop', dependsOn: [] }],
  }, null, 2));

  const runId = 'ws-paused-single-subtract-1';
  const runsDir = path.join(root, '.flow-kit', 'workspace-runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const now = Date.now();
  // Active elapsed = (now - startedAt) - pausedMs = 150s - 60s = 90s > 80s cap.
  // Double-subtracting pausedMs would falsely compute 30s <= 80s and bypass the cap.
  fs.writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify({
    runId,
    name: 'ws-paused-single-subtract',
    status: 'SUSPENDED',
    startedAt: new Date(now - 150_000).toISOString(),
    updatedAt: new Date(now - 500).toISOString(),
    definition: {
      name: 'ws-paused-single-subtract',
      budget: { maxDurationMs: 80_000 },
      repos: [{ id: 's1', repo: 'api', pipeline: 'ok-pipeline.json', dependsOn: [] }],
    },
    budget: {
      config: { maxDurationMs: 80_000 },
      state: {
        tokensUsed: 0,
        costUsd: 0,
        durationMs: 90_000,
        pausedMs: 60_000,
        suspendedAt: new Date(now - 500).toISOString(),
        degraded: false,
        exceeded: false,
        exceededReasons: [],
        nodeUsage: {},
      },
    },
    steps: {
      s1: { id: 's1', repo: 'api', pipeline: 'ok-pipeline.json', status: 'PENDING', dependsOn: [], subRunId: null },
    },
  }, null, 2));

  const res = run(['workspace', 'dag', 'resume', runId, '--target', '.', '--json'], root);
  assert.equal(res.status, EXIT.CONFLICT, `active 90s must exceed 80s cap: ${res.stdout} ${res.stderr}`);
  const data = JSON.parse(res.stdout);
  assert.equal(data.status, 'SUSPENDED');
  assert.equal(data.code, 'WORKSPACE_BUDGET_EXCEEDED');
  assert.equal(data.steps.s1.status, 'PENDING');
});

test('workspace dag resume keeps completed sub-run outputs and does not double-count its budget', async () => {
  const { resumeWorkspaceDag } = await import('../src/workflow/workspace-dag.mjs');
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  const wsConfig = { repos: [{ path: 'api' }] };
  const runId = 'ws-sub-completed-resume-1';
  const subRunId = 'dag-sub-completed-1';
  const spentTokens = 700;

  const subDef = {
    name: 'sub-completed',
    nodes: [{ id: 'work', role: 'coder', action: 'noop', dependsOn: [] }],
  };
  fs.writeFileSync(path.join(api, 'sub.json'), JSON.stringify(subDef, null, 2));

  const subRunsDir = path.join(api, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(subRunsDir, { recursive: true });
  fs.writeFileSync(path.join(subRunsDir, `${subRunId}.json`), JSON.stringify({
    runId: subRunId,
    name: subDef.name,
    status: 'COMPLETED',
    startedAt: new Date(Date.now() - 4000).toISOString(),
    updatedAt: new Date(Date.now() - 3000).toISOString(),
    finishedAt: new Date(Date.now() - 3000).toISOString(),
    pipelineDefinition: subDef,
    nodes: {
      work: { id: 'work', status: 'COMPLETED', outputs: { deliverable: 'done' }, touchedFiles: ['src/out.js'] },
    },
    budget: {
      config: null,
      state: {
        tokensUsed: spentTokens,
        costUsd: 0,
        durationMs: 10,
        pausedMs: 0,
        suspendedAt: null,
        degraded: false,
        exceeded: false,
        exceededReasons: [],
        nodeUsage: { work: { durationMs: 10, tokens: spentTokens, costUsd: 0 } },
      },
    },
  }, null, 2));

  const wsRunsDir = path.join(root, '.flow-kit', 'workspace-runs');
  fs.mkdirSync(wsRunsDir, { recursive: true });
  fs.writeFileSync(path.join(wsRunsDir, `${runId}.json`), JSON.stringify({
    runId,
    name: 'ws-sub-completed-resume',
    status: 'SUSPENDED',
    startedAt: new Date(Date.now() - 5000).toISOString(),
    updatedAt: new Date(Date.now() - 1000).toISOString(),
    finishedAt: null,
    definition: {
      name: 'ws-sub-completed-resume',
      budget: { maxTokens: 100000 },
      repos: [{ id: 'step-sub', repo: 'api', pipeline: 'sub.json', dependsOn: [] }],
    },
    budget: {
      config: { maxTokens: 100000 },
      state: {
        tokensUsed: spentTokens,
        costUsd: 0,
        durationMs: 0,
        pausedMs: 0,
        suspendedAt: null,
        degraded: false,
        exceeded: false,
        exceededReasons: [],
        nodeUsage: { 'step-sub': { durationMs: 0, tokens: spentTokens, costUsd: 0 } },
      },
    },
    steps: {
      'step-sub': {
        id: 'step-sub',
        repo: 'api',
        pipeline: 'sub.json',
        status: 'AWAITING_APPROVAL',
        dependsOn: [],
        subRunId,
        outputs: {},
        artifacts: [],
        startedAt: new Date(Date.now() - 4000).toISOString(),
        finishedAt: null,
      },
    },
  }, null, 2));

  const resumed = await resumeWorkspaceDag({ root, workspaceConfig: wsConfig, runId });
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(resumed.steps['step-sub'].status, 'COMPLETED');
  assert.deepEqual(resumed.steps['step-sub'].outputs, { work: { deliverable: 'done' } });
  assert.equal(resumed.budget.state.tokensUsed, spentTokens);
});

test('workspace dag run rejects an already existing run id without overwriting its snapshot', () => {
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  fs.writeFileSync(path.join(api, 'ok.mjs'), 'import fs from "node:fs"; fs.writeFileSync("api-done.txt", "1");\n');

  assert.equal(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root).status, 0);

  const wsDagPath = path.join(root, 'ws-dag.json');
  fs.writeFileSync(wsDagPath, JSON.stringify({
    name: 'existing-run-id',
    repos: [{ id: 'build-api', repo: 'api', command: `${JSON.stringify(process.execPath)} ok.mjs`, dependsOn: [] }],
  }, null, 2));

  const first = run(['workspace', 'dag', 'run', wsDagPath, '--run', 'ws-fixed-run', '--target', '.', '--json', '--lang', 'en'], root);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const snapshotPath = path.join(root, '.flow-kit', 'workspace-runs', 'ws-fixed-run.json');
  assert.equal(fs.existsSync(snapshotPath), true);
  const firstSnapshot = fs.readFileSync(snapshotPath, 'utf8');
  assert.equal(JSON.parse(firstSnapshot).status, 'COMPLETED');

  const second = run(['workspace', 'dag', 'run', wsDagPath, '--run', 'ws-fixed-run', '--target', '.', '--json', '--lang', 'en'], root);
  assert.equal(second.status, EXIT.USAGE, second.stderr + second.stdout);
  assert.match(second.stderr, /already exists/);
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), firstSnapshot);
});

test('workspace dag command step scrubs secrets from JSON outputs', async () => {
  const { runWorkspaceDag, readWorkspaceDagRun } = await import('../src/workflow/workspace-dag.mjs');
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  fs.writeFileSync(path.join(api, 'emit.js'), [
    "process.stdout.write(JSON.stringify({ outputs: { api_key: 'sk-abcdefghijklmnopqrstuvwxyz012345', data: 'ok' } }));",
    '',
  ].join('\n'));
  const wsConfig = { repos: [{ path: 'api' }] };
  const def = {
    name: 'ws-scrub-command',
    maxConcurrency: 1,
    repos: [{
      id: 'emit',
      repo: 'api',
      command: `${JSON.stringify(process.execPath)} emit.js`,
      dependsOn: [],
    }],
  };

  const result = await runWorkspaceDag({ root, workspaceConfig: wsConfig, definition: def, runId: 'ws-scrub-1' });
  assert.equal(result.status, 'COMPLETED');
  const snapshot = readWorkspaceDagRun(root, 'ws-scrub-1');
  const outputs = snapshot.steps.emit.outputs;
  assert.match(outputs.api_key, /\[REDACTED\]/);
  assert.equal(outputs.api_key.includes('abcdefghijklmnopqrstuvwxyz012345'), false);
  assert.equal(outputs.data, 'ok');
});

test('workspace dag resume passes outer budgetOverride into a suspended sub-pipeline', async () => {
  const { resumeWorkspaceDag } = await import('../src/workflow/workspace-dag.mjs');
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  const wsRunId = 'ws-sub-budget-resume-1';
  const subRunId = 'dag-sub-budget-1';
  const wsConfig = { repos: [{ path: 'api' }] };
  const subDef = {
    name: 'sub-budget',
    budget: { maxTokens: 50 },
    nodes: [
      { id: 'done', role: 'coder', action: 'noop', dependsOn: [] },
      { id: 'work', role: 'coder', action: 'noop', dependsOn: ['done'] },
    ],
  };
  fs.writeFileSync(path.join(api, 'sub-budget.json'), JSON.stringify(subDef, null, 2));

  const subRunsDir = path.join(api, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(subRunsDir, { recursive: true });
  fs.writeFileSync(path.join(subRunsDir, `${subRunId}.json`), JSON.stringify({
    runId: subRunId,
    name: subDef.name,
    status: 'SUSPENDED',
    startedAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:01.000Z',
    finishedAt: null,
    pipelineDefinition: subDef,
    nodes: {
      done: { id: 'done', status: 'COMPLETED', attempts: 1, outputs: {}, touchedFiles: [] },
      work: { id: 'work', status: 'PENDING', attempts: 0, outputs: {}, touchedFiles: [] },
    },
    budget: {
      config: { maxTokens: 50 },
      state: {
        tokensUsed: 80,
        costUsd: 0,
        durationMs: 10,
        pausedMs: 0,
        suspendedAt: null,
        degraded: false,
        exceeded: true,
        exceededReasons: ['maxTokens exceeded: 80/50'],
        nodeUsage: { done: { durationMs: 10, tokens: 80, costUsd: 0 } },
      },
    },
  }, null, 2));

  const wsRunsDir = path.join(root, '.flow-kit', 'workspace-runs');
  fs.mkdirSync(wsRunsDir, { recursive: true });
  fs.writeFileSync(path.join(wsRunsDir, `${wsRunId}.json`), JSON.stringify({
    runId: wsRunId,
    name: 'ws-sub-budget-resume',
    status: 'SUSPENDED',
    startedAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:01.000Z',
    finishedAt: null,
    definition: {
      name: 'ws-sub-budget-resume',
      maxConcurrency: 1,
      repos: [{ id: 'sub', repo: 'api', pipeline: 'sub-budget.json', dependsOn: [] }],
    },
    topologicalOrder: ['sub'],
    budget: { config: null, state: { tokensUsed: 0, costUsd: 0, durationMs: 0, nodeUsage: {} } },
    steps: {
      sub: {
        id: 'sub',
        repo: 'api',
        status: 'PENDING',
        dependsOn: [],
        subRunId,
        budgetExceeded: true,
        outputs: {},
        artifacts: [],
      },
    },
  }, null, 2));

  const resumed = await resumeWorkspaceDag({
    root,
    workspaceConfig: wsConfig,
    runId: wsRunId,
    budgetOverride: { maxTokens: 500 },
  });
  assert.equal(resumed.status, 'COMPLETED');
  assert.equal(resumed.steps.sub.budgetExceeded, false);
  const subAfter = JSON.parse(fs.readFileSync(path.join(subRunsDir, `${subRunId}.json`), 'utf8'));
  assert.equal(subAfter.status, 'COMPLETED');
  assert.equal(subAfter.budget.config.maxTokens, 500);
});
