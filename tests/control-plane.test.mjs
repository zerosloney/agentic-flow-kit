import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DagEngine } from '../src/workflow/dag-engine.mjs';
import {
  collectControlPlaneSnapshot,
  findControlPlaneApproval,
  readControlPlaneRun,
} from '../src/workflow/control-plane.mjs';
import { startControlPlaneServer } from '../src/workflow/control-plane-server.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function workspace(root) {
  writeJson(path.join(root, '.flow-kit', 'workspace.json'), {
    kit: 'agentic-flow-kit',
    version: '2.15.1',
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    repos: [{ path: 'api', name: 'api', installed: true, hosts: ['claude'] }],
  });
  writeJson(path.join(root, 'api', '.agents', 'install-manifest.json'), {
    version: '2.15.1',
    hosts: ['claude'],
  });
}

function approvalDefinition() {
  return {
    name: 'api-flow',
    version: 1,
    nodes: [{
      id: 'gate',
      role: 'governor',
      title: 'Approve API release',
      action: 'human-approval',
      approval: { prompt: 'Approve release?', requiredApprover: 'lead' },
      dependsOn: [],
    }],
  };
}

async function memberApprovalRun(root, runId = 'dag-api-1') {
  const engine = new DagEngine({ target: path.join(root, 'api'), dag: approvalDefinition(), runId });
  const result = await engine.run();
  assert.equal(result.status, 'SUSPENDED');
  return engine;
}

test('control-plane snapshot aggregates workspace repos, runs and approvals', async () => {
  const root = makeTmp('flow-kit-control-plane-');
  workspace(root);
  await memberApprovalRun(root);

  const snapshot = collectControlPlaneSnapshot(root);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.summary.repos, 2);
  assert.equal(snapshot.summary.installed, 1);
  assert.equal(snapshot.summary.runs, 1);
  assert.equal(snapshot.summary.approvals, 1);
  assert.equal(snapshot.approvals[0].repo, 'api');
  assert.equal(snapshot.approvals[0].requiredApprover, 'lead');

  const approval = findControlPlaneApproval(root, 'dag-api-1', 'gate');
  assert.equal(approval.repo, 'api');
  const detail = readControlPlaneRun(root, 'api', 'dag-api-1');
  assert.equal(detail.kind, 'dag');
  assert.equal(detail.run.runId, 'dag-api-1');
});

test('control-plane HTTP API enforces bearer auth and supports approval writes', async () => {
  const root = makeTmp('flow-kit-control-plane-api-');
  workspace(root);
  await memberApprovalRun(root, 'dag-api-http');
  const service = await startControlPlaneServer(root, { port: 0, token: 'test-token' });
  try {
    const unauthorized = await fetch(`${service.url}/api/health`);
    assert.equal(unauthorized.status, 401);

    const headers = { authorization: 'Bearer test-token' };
    const health = await fetch(`${service.url}/api/health`, { headers });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const approvals = await fetch(`${service.url}/api/approvals`, { headers });
    assert.equal(approvals.status, 200);
    assert.equal((await approvals.json()).approvals.length, 1);

    const invalid = await fetch(`${service.url}/api/approvals/dag-api-http/gate`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'api', decision: 'maybe' }),
    });
    assert.equal(invalid.status, 400);

    const approved = await fetch(`${service.url}/api/approvals/dag-api-http/gate`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'api', decision: 'approve', approver: 'lead', resume: true }),
    });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).status, 'COMPLETED');
  } finally {
    await service.close();
  }
});

test('platform CLI emits snapshots and validates ports', () => {
  const root = makeTmp('flow-kit-control-plane-cli-');
  workspace(root);
  const env = { ...process.env, FLOW_KIT_TEST: '1' };
  const snapshot = spawnSync(process.execPath, [BIN, 'platform', 'snapshot', '--target', root, '--json'], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.equal(JSON.parse(snapshot.stdout).summary.repos, 2);

  const badPort = spawnSync(process.execPath, [BIN, 'platform', 'serve', '--target', root, '--port', 'nope'], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  assert.equal(badPort.status, 2, badPort.stderr);

  const help = spawnSync(process.execPath, [BIN, 'platform', 'help'], { cwd: root, encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /platform/);
});
