import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runWorkflowConformance } from '../src/workflow/conformance.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function spec() {
  return {
    name: 'conformance-review',
    version: 1,
    maxConcurrency: 2,
    nodes: [
      {
        id: 'plan',
        role: 'architect',
        title: 'Plan',
        instruction: 'Plan the work.',
        action: 'work-order',
        outputSchema: { type: 'object', required: ['shards'], properties: { shards: { type: 'array', items: { type: 'string' } }, risk: { type: 'string' } } },
      },
      {
        id: 'review',
        role: 'reviewer',
        title: 'Review',
        instruction: 'Review each shard.',
        action: 'work-order',
        dependsOn: ['plan'],
        fanOut: { from: 'plan', path: 'shards', maxItems: 4 },
        when: { outputs: { node: 'plan', path: 'risk', equals: 'L3' } },
      },
    ],
  };
}

const fixtures = {
  outputs: { plan: { shards: ['a', 'b'], risk: 'L3' } },
};

test('conformance lab executes Claude, ZCode and DSH artifacts with equivalent traces', async () => {
  const report = await runWorkflowConformance(spec(), { fixtures });
  assert.equal(report.ok, true, JSON.stringify(report.hosts, null, 2));
  assert.deepEqual(report.summary, { passed: 3, failed: 0, unsupported: 0 });
  for (const host of report.hosts) {
    assert.equal(host.status, 'passed');
    assert.equal(host.trace.nodes.find((node) => node.id === 'review').value.length, 2);
  }
});

test('conformance lab reports native capability gaps and portable fallback', async () => {
  const commandSpec = spec();
  commandSpec.nodes.push({ id: 'verify', role: 'tester', title: 'Verify', action: 'run-script', command: 'npm test', dependsOn: ['review'] });
  const report = await runWorkflowConformance(commandSpec, { fixtures });
  assert.equal(report.ok, true, JSON.stringify(report.hosts, null, 2));
  assert.deepEqual(report.summary, { passed: 1, failed: 0, unsupported: 2 });
  assert.equal(report.hosts.find((item) => item.host === 'claude').matrix.fallback, 'portable-dag');
  assert.equal(report.hosts.find((item) => item.host === 'dsh').matrix.fallback, 'portable-dag');
  assert.equal(report.hosts.find((item) => item.host === 'zcode').status, 'passed');
});

test('workflow conformance CLI writes a report and supports JSON output', () => {
  const dir = makeTmp('flow-kit-conformance-');
  const file = path.join(dir, 'workflow.json');
  fs.writeFileSync(file, JSON.stringify(spec(), null, 2));
  const fixtureFile = path.join(dir, 'fixtures.json');
  fs.writeFileSync(fixtureFile, JSON.stringify(fixtures, null, 2));
  const r = spawnSync(process.execPath, [BIN, 'workflow', 'conformance', file, '--fixtures', fixtureFile, '--out', 'report.json', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')), report);
});
