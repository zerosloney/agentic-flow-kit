import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  validateWorkflow,
  workflowFeatures,
  missingWorkflowFeatures,
  assertWorkflowSupported,
  WORKFLOW_TOP_LEVEL_KEYS,
} from '../src/workflow/ir.mjs';
import { hostWorkflowInfo } from '../src/hosts/registry.mjs';
import { normalizeBudgetConfig } from '../src/workflow/dag/budget.mjs';
import { WORKFLOW_FEATURES } from '../src/kernel/workflow-features.mjs';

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

test('workflow IR accepts every schema top-level key', () => {
  const spec = validateWorkflow({
    ...sample(),
    $schema: 'https://github.com/zerosloney/agentic-flow-kit/schemas/workflow.schema.json',
    description: 'maximal workflow',
    defaultRole: 'architect',
  });
  assert.equal(spec.defaultRole, 'architect');
});

test('workflow IR rejects unknown top-level keys and names them', () => {
  assert.throws(
    () => validateWorkflow({ ...sample(), node: [] }),
    (err) => err.code === 'INVALID_WORKFLOW' && /unknown top-level key 'node'/.test(err.message),
  );
  assert.throws(() => validateWorkflow({ ...sample(), typoKey: 1 }), /typoKey/);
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

// schema 对拍：schemas/*.json 与运行时是双源，任一侧漂移时在以下用例失败。
test('workflow schema top-level keys stay in sync with runtime', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../schemas/workflow.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), [...WORKFLOW_TOP_LEVEL_KEYS].sort());
});
test('workflow schema budget fields stay in sync with runtime budget support', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../schemas/workflow.schema.json', import.meta.url), 'utf8'));
  const schemaKeys = Object.keys(schema.$defs.budget.properties).sort();
  // normalizeBudgetConfig 是 DAG 运行预算的唯一消费者；浅探全部字段得到其接受集合。
  const runtimeKeys = Object.keys(normalizeBudgetConfig({
    maxDurationMs: 1000,
    maxTokens: 100,
    maxCostUsd: 0.5,
    degradeAtRatio: 0.5,
  })).sort();
  // maxNodes / maxFanOutItems 由 workflow IR 校验（ir.mjs validatePositive），不属于 DAG 运行预算。
  assert.deepEqual(schemaKeys, [...runtimeKeys, 'maxFanOutItems', 'maxNodes'].sort());
});

test('host schema workflow feature enum matches WORKFLOW_FEATURES', () => {
  const schema = JSON.parse(fs.readFileSync(new URL('../schemas/host.schema.json', import.meta.url), 'utf8'));
  const enumValues = schema.properties.workflow.properties.features.items.enum;
  assert.deepEqual([...enumValues].sort(), [...WORKFLOW_FEATURES].sort());
});
