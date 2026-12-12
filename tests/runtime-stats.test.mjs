import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeRuntimeStats, renderRuntimeStats } from '../src/runtime/runtime-stats.mjs';

function state(overrides = {}) {
  return {
    runId: 'r1', status: 'done', executor: 'claude',
    startedAt: '2026-12-12T10:00:00.000Z', finishedAt: '2026-12-12T10:01:00.000Z',
    steps: [{}, {}], usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.1 },
    lastVerification: { mode: 'selected' }, stopReason: null,
    ...overrides,
  };
}

test('computeRuntimeStats aggregates status, usage, verification modes and executors', () => {
  const stats = computeRuntimeStats([
    state(),
    state({
      runId: 'r2', status: 'blocked', executor: 'codex', steps: [{}],
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, costUsd: 0.2 },
      lastVerification: { mode: 'fallback-full' }, stopReason: 'DENIED_QUOTA',
      finishedAt: '2026-12-12T10:03:00.000Z',
    }),
    state({ runId: 'r3', status: 'running', executors: undefined, steps: [], lastVerification: null }),
  ]);
  assert.equal(stats.runs, 3);
  assert.deepEqual(stats.byStatus, { done: 1, stopped: 0, blocked: 1, running: 1, other: 0 });
  assert.equal(stats.finishedRuns, 2);
  assert.equal(stats.passRate, 50);
  assert.equal(stats.steps.total, 3);
  assert.equal(stats.steps.max, 2);
  assert.equal(stats.usage.totalTokens, 60);
  assert.equal(Math.round(stats.usage.costUsd * 10) / 10, 0.4);
  assert.deepEqual(stats.verification, { selected: 1, full: 0, 'fallback-full': 1, none: 1 });
  assert.deepEqual(stats.stopReasons, [{ reason: 'DENIED_QUOTA', count: 1 }]);
  assert.equal(stats.executors.length, 2);
  assert.equal(stats.executors.find((e) => e.executor === 'codex').runs, 1);
  assert.equal(stats.recent.length, 3);
});

test('computeRuntimeStats handles empty input and missing fields without guessing', () => {
  const stats = computeRuntimeStats([]);
  assert.equal(stats.runs, 0);
  assert.equal(stats.passRate, null);
  assert.equal(stats.steps.avg, null);
  assert.equal(stats.durationMs.avg, null);
  assert.deepEqual(stats.recent, []);
  const bare = computeRuntimeStats([{ runId: 'x' }]);
  assert.equal(bare.byStatus.other, 1);
  assert.equal(bare.verification.none, 1);
  assert.equal(bare.usage.totalTokens, 0);
});

test('renderRuntimeStats prints totals, modes and executor table', () => {
  const text = renderRuntimeStats(computeRuntimeStats([
    state(),
    state({ runId: 'r2', status: 'stopped', stopReason: 'max-steps', lastVerification: { mode: 'full' } }),
  ]));
  assert.match(text, /Runtime stats — 2 runs/);
  assert.match(text, /完成率: 50%/);
  assert.match(text, /verification: selected 1 \/ full 1/);
  assert.match(text, /stop reasons: max-steps×1/);
  assert.match(text, /\| executor \| runs \| done \|/);
});
