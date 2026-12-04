import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeNativeRun, importNativeRun } from '../src/workflow/native-bridge.mjs';
import { readWorkflowRun, readWorkflowEvents, verifyWorkflowEventChain } from '../src/workflow/run-journal.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

const claudeSnapshot = {
  runId: 'native-claude-1',
  workflow: 'review-flow',
  status: 'completed',
  scriptPath: '.claude/workflows/review-flow.js',
  nodes: {
    plan: { status: 'COMPLETED', role: 'architect', attempts: 1 },
    review: { status: 'COMPLETED', role: 'reviewer', attempts: 1 },
  },
  artifacts: [{ path: 'workflow/reports/review.json', type: 'report' }],
  usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.02, durationMs: 1200 },
  events: [{ id: 'e1', type: 'phase', nodeId: 'plan' }, { id: 'e2', type: 'phase', nodeId: 'review' }],
};

test('native bridge normalizes Claude snapshots and imports idempotently', async () => {
  const dir = makeTmp('flow-kit-bridge-');
  const normalized = normalizeNativeRun('claude', claudeSnapshot);
  assert.equal(normalized.nativeRunId, 'native-claude-1');
  assert.equal(normalized.status, 'COMPLETED');
  assert.equal(normalized.usage.totalTokens, 150);

  const first = await importNativeRun(dir, 'claude', claudeSnapshot);
  assert.equal(first.host, 'claude');
  assert.equal(first.backend, 'native-claude');
  assert.equal(Object.keys(first.nodes).length, 2);
  assert.equal(first.artifacts[0].path, 'workflow/reports/review.json');
  assert.equal(readWorkflowEvents(dir, first.runId).filter((event) => event.type === 'native-event').length, 2);

  await importNativeRun(dir, 'claude', claudeSnapshot);
  assert.equal(readWorkflowEvents(dir, first.runId).filter((event) => event.type === 'native-event').length, 2);
  assert.equal(verifyWorkflowEventChain(dir, first.runId).ok, true);
});

test('native bridge accepts ZCode and DSH snapshot aliases', () => {
  const zcode = normalizeNativeRun('zcode', {
    id: 'z-1',
    name: 'zcode-flow',
    state: 'running',
    agents: [{ id: 'a1', status: 'running', role: 'coder' }],
    spentTokens: 42,
  });
  assert.equal(zcode.nativeRunId, 'z-1');
  assert.equal(zcode.status, 'RUNNING');
  assert.equal(zcode.usage.totalTokens, 42);

  const dsh = normalizeNativeRun('dsh', {
    runId: 'dsh-1',
    meta: { name: 'dsh-flow' },
    stopReason: 'completed',
    result: { ok: true },
  });
  assert.equal(dsh.workflow, 'dsh-flow');
  assert.equal(dsh.status, 'COMPLETED');
});

test('workflow bridge CLI imports a native snapshot into the journal', () => {
  const dir = makeTmp('flow-kit-bridge-cli-');
  const file = path.join(dir, 'native.json');
  fs.writeFileSync(file, JSON.stringify(claudeSnapshot, null, 2));
  const r = spawnSync(process.execPath, [BIN, 'workflow', 'bridge', 'import', file, '--host', 'claude', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const run = JSON.parse(r.stdout);
  assert.equal(run.nativeRunId, 'native-claude-1');
  assert.equal(readWorkflowRun(dir, run.runId).workflow, 'review-flow');
});

test('native bridge derives totalTokens from input and output when total is absent', () => {
  const withoutTotal = normalizeNativeRun('claude', {
    runId: 'native-usage-1',
    nodes: {},
    usage: { inputTokens: 30, outputTokens: 20 },
  });
  assert.equal(withoutTotal.usage.totalTokens, 50);

  const withTotal = normalizeNativeRun('claude', {
    runId: 'native-usage-2',
    nodes: {},
    usage: { inputTokens: 30, outputTokens: 20, totalTokens: 99 },
  });
  assert.equal(withTotal.usage.totalTokens, 99);
});
