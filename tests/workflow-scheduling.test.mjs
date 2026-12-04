import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applySchedulingPolicy, buildScheduleAdvice } from '../src/workflow/scheduling-policy.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function spec() {
  return {
    name: 'scheduled-flow',
    version: 1,
    maxConcurrency: 2,
    nodes: [
      { id: 'plan', role: 'architect', action: 'work-order', dependsOn: [] },
      { id: 'implement', role: 'coder', action: 'work-order', dependsOn: ['plan'] },
      { id: 'review', role: 'reviewer', action: 'work-order', dependsOn: ['implement'] },
    ],
  };
}

test('scheduling policy routes by objective while protecting review roles', () => {
  const cost = applySchedulingPolicy({ id: 'implement' }, { canonicalRole: 'coder', tier: 'standard' }, {}, { objective: 'cost' });
  assert.equal(cost.tier, 'fast');
  assert.equal(cost.scheduling.reason, 'cost_objective');

  const latency = applySchedulingPolicy({ id: 'implement' }, { canonicalRole: 'coder', tier: 'standard' }, {}, { objective: 'latency' });
  assert.equal(latency.tier, 'pro');

  const review = applySchedulingPolicy({ id: 'review' }, { canonicalRole: 'reviewer', tier: 'pro' }, {}, { objective: 'cost' });
  assert.equal(review.tier, 'pro');

  const degraded = applySchedulingPolicy({ id: 'implement' }, { canonicalRole: 'coder', tier: 'standard' }, { budgetDegraded: true }, { objective: 'latency' });
  assert.equal(degraded.tier, 'fast');
  assert.equal(degraded.scheduling.reason, 'budget_degraded');
});

test('schedule advice estimates totals and critical path', () => {
  const report = buildScheduleAdvice(spec(), {}, {
    objective: 'balanced',
    resolveDispatchMeta: (node) => ({ canonicalRole: node.role, tier: node.role === 'architect' || node.role === 'reviewer' ? 'pro' : 'standard' }),
  });
  assert.equal(report.nodes.length, 3);
  assert.ok(report.estimatedTokens > 0);
  assert.ok(report.estimatedCostUsd > 0);
  assert.equal(report.estimatedCriticalPathMs, 120000 + 60000 + 120000);
  assert.equal(report.recommendedConcurrency, 1);
});

test('workflow schedule CLI emits JSON advice', () => {
  const dir = makeTmp('flow-kit-schedule-cli-');
  const file = path.join(dir, 'pipeline.json');
  fs.writeFileSync(file, JSON.stringify(spec(), null, 2));
  const r = spawnSync(process.execPath, [BIN, 'workflow', 'schedule', file, '--objective', 'cost', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.objective, 'cost');
  assert.equal(report.nodes.find((node) => node.id === 'implement').tier, 'fast');
});
