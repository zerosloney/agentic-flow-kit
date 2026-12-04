import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
