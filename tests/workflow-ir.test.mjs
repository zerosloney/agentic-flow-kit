import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateWorkflow,
  workflowFeatures,
  missingWorkflowFeatures,
  assertWorkflowSupported,
} from '../src/workflow/ir.mjs';
import { hostWorkflowInfo } from '../src/hosts/registry.mjs';

function sample() {
  return {
    name: 'dynamic-review',
    version: 1,
    maxConcurrency: 4,
    budget: { maxTokens: 10000, maxDurationMs: 60000 },
    runtime: { isolate: true, selfHeal: true },
    nodes: [
      { id: 'plan', role: 'architect', action: 'work-order', outputSchema: { type: 'object', properties: { shards: { type: 'array' } } } },
      {
        id: 'review',
        role: 'reviewer',
        action: 'work-order',
        dependsOn: ['plan'],
        fanOut: { from: 'plan', path: 'shards', maxItems: 4 },
        when: { outputs: { node: 'plan', path: 'risk', equals: 'L3' } },
        artifacts: [{ path: 'workflow/reports/review.json', type: 'report', required: true }],
      },
      { id: 'verify', role: 'tester', action: 'run-script', command: 'npm test', dependsOn: ['review'] },
      { id: 'approve', role: 'governor', action: 'human-approval', dependsOn: ['verify'] },
    ],
  };
}

test('workflow IR accepts existing DAG shape and compiler extensions', () => {
  const spec = validateWorkflow(sample());
  assert.equal(spec.name, 'dynamic-review');
  assert.equal(spec.nodes.length, 4);
});

test('workflow IR rejects invalid graph and unsafe artifact paths', () => {
  assert.throws(() => validateWorkflow({ version: 1, nodes: [{ id: 'a', dependsOn: ['missing'] }] }), /undefined|unknown|dependency/i);
  const bad = sample();
  bad.nodes[1].artifacts[0].path = '../escape.json';
  assert.throws(() => validateWorkflow(bad), /must not escape/);
});

test('workflow IR requires commands for run-script nodes', () => {
  const bad = sample();
  delete bad.nodes[2].command;
  assert.throws(() => validateWorkflow(bad), /command is required/);
});

test('workflow feature extraction drives host capability negotiation', () => {
  const features = workflowFeatures(sample());
  for (const feature of ['fanout', 'conditions', 'typed-results', 'deterministic-command', 'mid-run-approval', 'token-budget', 'worktree-isolation', 'self-healing']) {
    assert.ok(features.includes(feature), feature);
  }
  assert.deepEqual(missingWorkflowFeatures(sample(), ['fanout', 'conditions']), [
    'artifacts', 'deterministic-command', 'mid-run-approval', 'parallel', 'self-healing', 'token-budget', 'typed-results', 'worktree-isolation',
  ]);
  assert.throws(() => assertWorkflowSupported(sample(), ['fanout'], 'claude'), /does not support/);
});

test('registry exposes native workflow capabilities for Claude and ZCode', () => {
  assert.equal(hostWorkflowInfo('claude').format, 'js');
  assert.ok(hostWorkflowInfo('claude').features.includes('session-resume'));
  assert.equal(hostWorkflowInfo('zcode').format, 'dwf.ts');
  assert.ok(hostWorkflowInfo('zcode').features.includes('durable-resume'));
  assert.ok(hostWorkflowInfo('zcode').features.includes('deterministic-command'));
  assert.equal(hostWorkflowInfo('dsh').format, 'json');
  assert.ok(hostWorkflowInfo('dsh').features.includes('typed-results'));
  assert.equal(hostWorkflowInfo('codex').mode, 'none');
});
