import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  createWorkflowRun,
  readWorkflowRun,
  listWorkflowRuns,
  updateWorkflowRun,
  appendWorkflowEvent,
  recordWorkflowArtifact,
  recordWorkflowEvidence,
  importDagRunIntoJournal,
  readWorkflowEvents,
  verifyWorkflowEventChain,
  replayWorkflowEvents,
  withRunLock,
} from '../src/workflow/run-journal.mjs';
import { HostRunAdapter, PortableDagRunAdapter } from '../src/workflow/host-run-adapter.mjs';
import { isEngineInternalPath } from '../src/workflow/dag/constants.mjs';
import { makeTmp } from './helpers/tmp.mjs';

test('workflow journal creates, updates, lists and attaches evidence', () => {
  const dir = makeTmp('flow-kit-journal-');
  const created = createWorkflowRun(dir, {
    runId: 'wf-test-1',
    host: 'claude',
    workflow: 'review',
    nativeRunId: 'native-1',
    scriptPath: '.claude/workflows/review.js',
  });
  assert.equal(created.status, 'RUNNING');
  assert.equal(readWorkflowRun(dir, 'wf-test-1').nativeRunId, 'native-1');
  appendWorkflowEvent(dir, 'wf-test-1', { type: 'phase', phase: 'review' });
  recordWorkflowArtifact(dir, 'wf-test-1', { path: 'workflow/reports/review.json', type: 'report' });
  const completed = updateWorkflowRun(dir, 'wf-test-1', { status: 'COMPLETED' });
  assert.equal(completed.events.length, 4);
  assert.equal(completed.artifacts[0].path, 'workflow/reports/review.json');
  assert.equal(listWorkflowRuns(dir)[0].runId, 'wf-test-1');
  const events = readWorkflowEvents(dir, 'wf-test-1');
  assert.deepEqual(events.map((event) => event.type), ['run-created', 'phase', 'artifact', 'run-updated']);
  assert.equal(verifyWorkflowEventChain(dir, 'wf-test-1').ok, true);
  assert.equal(replayWorkflowEvents(dir, 'wf-test-1').state.status, 'COMPLETED');
});

test('workflow journal rejects artifact path escapes and duplicate runs', () => {
  const dir = makeTmp('flow-kit-journal-');
  createWorkflowRun(dir, { runId: 'wf-test-1', workflow: 'review' });
  assert.throws(() => createWorkflowRun(dir, { runId: 'wf-test-1' }), /already exists/);
  assert.throws(() => recordWorkflowArtifact(dir, 'wf-test-1', { path: '../escape.json' }), /escapes workspace/);
});

test('portable DAG snapshots can be imported into the canonical journal', async () => {
  const dir = makeTmp('flow-kit-journal-');
  const dagDir = path.join(dir, '.agents/cache/dag-runs');
  fs.mkdirSync(dagDir, { recursive: true });
  fs.writeFileSync(path.join(dagDir, 'dag-test-1.json'), JSON.stringify({
    runId: 'dag-test-1',
    pipeline: 'portable-review',
    status: 'COMPLETED',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    nodes: {
      review: { status: 'COMPLETED', role: 'reviewer', attempts: 1 },
      verify: { status: 'COMPLETED', role: 'tester', attempts: 1 },
    },
  }));
  const run = await new PortableDagRunAdapter({ host: 'claude' }).import(dir, 'dag-test-1');
  assert.equal(run.backend, 'portable-dag');
  assert.equal(run.workflow, 'portable-review');
  assert.equal(Object.keys(run.nodes).length, 2);
});

test('host run adapter exposes a stable record/status/artifact contract', async () => {
  const dir = makeTmp('flow-kit-journal-');
  const adapter = new HostRunAdapter({ host: 'zcode' });
  const run = await adapter.record(dir, { runId: 'wf-zcode-1', workflow: 'review', nativeRunId: 'z-1' });
  assert.equal((await adapter.status(dir, run.runId)).host, 'zcode');
  await assert.rejects(() => adapter.start(), /does not support programmatic start/);
});

test('workflow journal paths are engine-internal for DAG taint accounting', () => {
  assert.equal(isEngineInternalPath('.agents/cache/workflow-runs/wf-1.json'), true);
  assert.equal(isEngineInternalPath('.agents/cache/workflow-runs'), true);
});

test('workflow event chain detects tampering', () => {
  const dir = makeTmp('flow-kit-journal-');
  createWorkflowRun(dir, { runId: 'wf-chain-1', workflow: 'review' });
  appendWorkflowEvent(dir, 'wf-chain-1', { type: 'phase', phase: 'review' });
  const file = path.join(dir, '.agents/cache/workflow-runs/wf-chain-1.events.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  const first = JSON.parse(lines[0]);
  first.data.workflow = 'tampered';
  lines[0] = JSON.stringify(first);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const verified = verifyWorkflowEventChain(dir, 'wf-chain-1');
  assert.equal(verified.ok, false);
  assert.match(verified.error, /hash mismatch/);
});

test('workflow evidence binds node, command and file hash into the event chain', () => {
  const dir = makeTmp('flow-kit-journal-');
  createWorkflowRun(dir, { runId: 'wf-evidence-1', workflow: 'review' });
  const evidencePath = path.join(dir, 'workflow/reports/review.json');
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
  fs.writeFileSync(evidencePath, '{"ok":true}\n');
  const run = recordWorkflowEvidence(dir, 'wf-evidence-1', {
    nodeId: 'review',
    type: 'test',
    path: 'workflow/reports/review.json',
    command: 'npm test',
    exitCode: 0,
    producer: 'tester',
  });
  const evidence = run.evidence[0];
  assert.equal(evidence.nodeId, 'review');
  assert.equal(evidence.command, 'npm test');
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.sha256, crypto.createHash('sha256').update(fs.readFileSync(evidencePath)).digest('hex'));
  assert.equal(replayWorkflowEvents(dir, 'wf-evidence-1').state.evidence.length, 1);
  assert.equal(verifyWorkflowEventChain(dir, 'wf-evidence-1').ok, true);

  const contentRun = recordWorkflowEvidence(dir, 'wf-evidence-1', { nodeId: 'review', type: 'custom', content: 'hello' });
  assert.equal(contentRun.evidence[1].sha256, crypto.createHash('sha256').update('hello').digest('hex'));
});

test('workflow journal imports DAG budget usage into run usage', () => {
  const dir = makeTmp('flow-kit-journal-');
  const dagDir = path.join(dir, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(dagDir, { recursive: true });
  fs.writeFileSync(path.join(dagDir, 'dag-usage-1.json'), JSON.stringify({
    runId: 'dag-usage-1',
    pipelineDefinition: { name: 'usage-flow', nodes: [] },
    status: 'COMPLETED',
    startedAt: '2026-12-04T00:00:00.000Z',
    nodes: {},
    budget: { config: { maxTokens: 100 }, state: { tokensUsed: 123, costUsd: 0.4, durationMs: 5000 } },
  }));
  const imported = importDagRunIntoJournal(dir, 'dag-usage-1');
  assert.deepEqual(imported.usage, { tokensUsed: 123, costUsd: 0.4, durationMs: 5000 });
  assert.deepEqual(readWorkflowRun(dir, 'dag-usage-1').usage, { tokensUsed: 123, costUsd: 0.4, durationMs: 5000 });

  fs.writeFileSync(path.join(dagDir, 'dag-usage-2.json'), JSON.stringify({
    runId: 'dag-usage-2',
    status: 'COMPLETED',
    nodes: {},
  }));
  const withoutBudget = importDagRunIntoJournal(dir, 'dag-usage-2');
  assert.deepEqual(withoutBudget.usage, {});
});

test('workflow journal run lock releases and takes over stale locks', () => {
  const dir = makeTmp('flow-kit-journal-');
  createWorkflowRun(dir, { runId: 'wf-lock-1', workflow: 'review' });
  const lockFile = path.join(dir, '.agents', 'cache', 'workflow-runs', 'wf-lock-1.json.lock');

  let lockedInside = false;
  const result = withRunLock(dir, 'wf-lock-1', () => {
    lockedInside = fs.existsSync(lockFile);
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(lockedInside, true);
  assert.equal(fs.existsSync(lockFile), false);

  fs.writeFileSync(lockFile, 'stale-lock');
  const stale = new Date(Date.now() - 60_000);
  fs.utimesSync(lockFile, stale, stale);
  const startedAt = Date.now();
  let acquired = false;
  withRunLock(dir, 'wf-lock-1', () => {
    acquired = true;
  });
  assert.equal(acquired, true);
  assert.ok(Date.now() - startedAt < 2_000, 'stale lock should be taken over without waiting for the lock timeout');
  assert.equal(fs.existsSync(lockFile), false);
});

test('workflow journal serializes concurrent appends from separate processes', async () => {
  const dir = makeTmp('flow-kit-journal-');
  const runsDir = path.join(dir, '.agents', 'cache', 'workflow-runs');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(path.join(runsDir, 'wf-concurrent-1.json'), JSON.stringify({
    version: 1,
    runId: 'wf-concurrent-1',
    status: 'RUNNING',
    events: [],
    eventLog: null,
    artifacts: [],
    evidence: [],
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
  }));

  const moduleUrl = new URL('../src/workflow/run-journal.mjs', import.meta.url).href;
  const childScript = `
    const { appendWorkflowEvent } = await import(process.argv[1]);
    const [target, runId, worker] = process.argv.slice(2);
    for (let i = 0; i < 3; i += 1) {
      appendWorkflowEvent(target, runId, { type: 'phase', worker, index: i });
    }
  `;
  const runWorker = (worker) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, moduleUrl, dir, 'wf-concurrent-1', worker], {
      cwd: dir,
      env: { ...process.env, FLOW_KIT_TEST: '1' },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`worker ${worker} exited ${code}: ${stderr}`));
    });
  });

  await Promise.all([runWorker('a'), runWorker('b')]);
  const events = readWorkflowEvents(dir, 'wf-concurrent-1');
  assert.equal(events.length, 6);
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(new Set(events.map((event) => event.hash)).size, 6);
  assert.deepEqual(
    events.map((event) => event.data.worker).sort(),
    ['a', 'a', 'a', 'b', 'b', 'b'],
  );
  assert.equal(verifyWorkflowEventChain(dir, 'wf-concurrent-1').ok, true);
});

test('withRunLock refreshes lock mtime so long operations are not stolen as stale', async () => {
  const dir = makeTmp('flow-kit-journal-refresh-');
  createWorkflowRun(dir, { runId: 'wf-lock-refresh', workflow: 'review' });
  const lockFile = path.join(dir, '.agents', 'cache', 'workflow-runs', 'wf-lock-refresh.json.lock');

  // 持锁运行一个超过刷新间隔（LOCK_STALE_MS/3）的异步操作：
  // mtime 必须前进且锁仍被持有——模拟的第二获取方按陈锁判定会等待而不是立刻抢占。
  const observed = await withRunLock(dir, 'wf-lock-refresh', async () => {
    const mtime1 = fs.statSync(lockFile).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 3_800));
    const mtime2 = fs.statSync(lockFile).mtimeMs;
    return { mtime1, mtime2, lockHeld: fs.existsSync(lockFile) };
  });
  assert.ok(observed.mtime2 > observed.mtime1,
    `lock mtime must advance while fn runs (${observed.mtime1} -> ${observed.mtime2})`);
  assert.equal(observed.lockHeld, true, 'lock must still be held while the async fn runs');
  assert.equal(fs.existsSync(lockFile), false, 'lock must be released after the async fn settles');
});
