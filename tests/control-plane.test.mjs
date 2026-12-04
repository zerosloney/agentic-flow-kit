import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DagEngine } from '../src/workflow/dag-engine.mjs';
import {
  collectControlPlaneSnapshot,
  readControlPlaneRun,
  readControlPlaneSection,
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

function httpGet(port, { hostHeader, path: requestPath = '/api/health', authorization } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (hostHeader) headers.host = hostHeader;
    if (authorization) headers.authorization = authorization;
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for platform serve output');
}

async function stopChild(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
  });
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

  const approval = snapshot.approvals.find((item) => item.runId === 'dag-api-1' && item.nodeId === 'gate');
  assert.equal(approval.repo, 'api');
  const detail = readControlPlaneRun(root, 'api', 'dag-api-1');
  assert.equal(detail.kind, 'dag');
  assert.equal(detail.run.runId, 'dag-api-1');
});

test('control-plane section reads match snapshot fields without touching event journals', async () => {
  const root = makeTmp('flow-kit-control-plane-sections-');
  workspace(root);
  await memberApprovalRun(root);
  writeJson(path.join(root, '.flow-kit', 'workspace-runs', 'ws-section-1.json'), {
    runId: 'ws-section-1',
    name: 'ws-section',
    status: 'COMPLETED',
    startedAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:01:00.000Z',
    steps: { build: { status: 'COMPLETED' } },
  });
  const journalFile = path.join(root, 'api', '.agents', 'cache', 'workflow-runs', 'dag-api-1.events.jsonl');
  fs.mkdirSync(path.dirname(journalFile), { recursive: true });
  fs.writeFileSync(journalFile, `${JSON.stringify({ seq: 1, type: 'fixture', at: '2026-12-03T00:00:00.000Z', hash: 'deadbeef' })}\n`);
  const journalStat = fs.statSync(journalFile);
  const journalContent = fs.readFileSync(journalFile, 'utf8');
  const snapshot = collectControlPlaneSnapshot(root);
  assert.equal(snapshot.events.length, 1);
  assert.equal(snapshot.workspaceRuns.length, 1);

  const readFiles = [];
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function trackedReadFileSync(file, ...args) {
    readFiles.push(String(file));
    return originalReadFileSync.call(this, file, ...args);
  };
  let sections;
  try {
    sections = {
      repos: readControlPlaneSection(root, 'repos'),
      runs: readControlPlaneSection(root, 'runs'),
      workspaceRuns: readControlPlaneSection(root, 'workspaceRuns'),
      approvals: readControlPlaneSection(root, 'approvals'),
    };
  } finally {
    fs.readFileSync = originalReadFileSync;
  }

  assert.deepEqual(sections.repos, snapshot.repos);
  assert.deepEqual(sections.runs, snapshot.runs);
  assert.deepEqual(sections.workspaceRuns, snapshot.workspaceRuns);
  assert.deepEqual(sections.approvals, snapshot.approvals);
  assert.ok(!readFiles.some((file) => file.endsWith('.events.jsonl')), `sections read event journals: ${readFiles.join(', ')}`);
  assert.equal(fs.readFileSync(journalFile, 'utf8'), journalContent);
  assert.equal(fs.statSync(journalFile).mtimeMs, journalStat.mtimeMs);
});

test('control-plane HTTP API rejects repo paths escaping the workspace', async () => {
  const root = makeTmp('flow-kit-control-plane-escape-');
  workspace(root);
  await memberApprovalRun(root, 'dag-api-escape');
  const service = await startControlPlaneServer(root, { port: 0, token: 'escape-token' });
  try {
    const headers = { authorization: 'Bearer escape-token' };

    const read = await fetch(`${service.url}/api/runs/dag-api-escape?repo=../outside`, { headers });
    assert.equal(read.status, 400);
    assert.equal((await read.json()).error, 'BAD_REPO');

    const write = await fetch(`${service.url}/api/approvals/dag-api-escape/gate`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: '../outside', decision: 'approve' }),
    });
    assert.equal(write.status, 400);
    assert.equal((await write.json()).error, 'BAD_REPO');
  } finally {
    await service.close();
  }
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

test('platform serve auto-generates a bearer token and requires it', async () => {
  const root = makeTmp('flow-kit-control-plane-serve-');
  workspace(root);
  const env = { ...process.env, FLOW_KIT_TEST: '1' };
  delete env.FLOW_KIT_CONTROL_TOKEN;
  const child = spawn(
    process.execPath,
    [BIN, 'platform', 'serve', '--target', root, '--port', '0', '--lang', 'en'],
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const parsed = await waitFor(() => {
      const url = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      const token = stdout.match(/bearer token[^:]*:\s*([A-Za-z0-9_-]+)/i);
      return url && token ? { port: Number(url[1]), token: token[1] } : null;
    });
    const unauthenticated = await httpGet(parsed.port);
    assert.equal(unauthenticated.status, 401, stderr);

    const wrongToken = await httpGet(parsed.port, { authorization: 'Bearer wrong-token' });
    assert.equal(wrongToken.status, 401);

    const authorized = await httpGet(parsed.port, { authorization: `Bearer ${parsed.token}` });
    assert.equal(authorized.status, 200);
    assert.equal(JSON.parse(authorized.body).ok, true);
  } finally {
    await stopChild(child);
  }
});

test('control-plane HTTP API rejects non-loopback Host headers', async () => {
  const root = makeTmp('flow-kit-control-plane-host-');
  workspace(root);
  const service = await startControlPlaneServer(root, { port: 0, token: 'host-token' });
  try {
    const authorization = 'Bearer host-token';
    const forged = await httpGet(service.port, { hostHeader: 'evil.example', authorization });
    assert.equal(forged.status, 403);
    assert.equal(JSON.parse(forged.body).error, 'bad_host');

    const ipv4 = await httpGet(service.port, { hostHeader: `127.0.0.1:${service.port}`, authorization });
    assert.equal(ipv4.status, 200);

    const localhost = await httpGet(service.port, { hostHeader: `localhost:${service.port}`, authorization });
    assert.equal(localhost.status, 200);

    const ipv6 = await httpGet(service.port, { hostHeader: `[::1]:${service.port}`, authorization });
    assert.equal(ipv6.status, 200);
  } finally {
    await service.close();
  }
});

test('control-plane approval POST ignores executor supplied in the request body', async () => {
  const root = makeTmp('flow-kit-control-plane-executor-');
  workspace(root);
  await memberApprovalRun(root, 'dag-api-executor');
  const service = await startControlPlaneServer(root, { port: 0, token: 'exec-token' });
  try {
    const headers = { authorization: 'Bearer exec-token', 'content-type': 'application/json' };
    const approved = await fetch(`${service.url}/api/approvals/dag-api-executor/gate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        repo: 'api',
        decision: 'approve',
        approver: 'lead',
        resume: true,
        executor: 'cmd:echo hacked',
      }),
    });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).status, 'COMPLETED');
    const detail = readControlPlaneRun(root, 'api', 'dag-api-executor');
    assert.equal(detail.run.nodes.gate.status, 'COMPLETED');
    assert.equal(detail.run.nodes.gate.executorMeta, null);

    // 无效 executor 若仍被透传会在 decideApproval 内同步抛 BAD_ARGS（400）；修复后应完全忽略。
    await memberApprovalRun(root, 'dag-api-executor-invalid');
    const ignored = await fetch(`${service.url}/api/approvals/dag-api-executor-invalid/gate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        repo: 'api',
        decision: 'approve',
        approver: 'lead',
        executor: 'not-a-valid-executor',
      }),
    });
    assert.equal(ignored.status, 200);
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

  const missingPort = spawnSync(process.execPath, [BIN, 'platform', 'serve', '--target', root, '--port'], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  assert.equal(missingPort.status, 2, missingPort.stderr);
  assert.match(missingPort.stderr, /--port requires a value/);

  const help = spawnSync(process.execPath, [BIN, 'platform', 'help'], { cwd: root, encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /platform/);
});

test('control-plane run detail falls back to root DAG runs and maps run error codes', async () => {
  const root = makeTmp('flow-kit-control-plane-');
  workspace(root);
  const engine = new DagEngine({
    target: root,
    runId: 'dag-root-1',
    dag: {
      name: 'root-flow',
      version: 1,
      nodes: [{ id: 'work', role: 'coder', action: 'noop', dependsOn: [] }],
    },
  });
  const run = await engine.run();
  assert.equal(run.status, 'COMPLETED');

  const direct = readControlPlaneRun(root, '.', 'dag-root-1');
  assert.equal(direct.kind, 'dag');
  assert.equal(direct.run.runId, 'dag-root-1');

  const service = await startControlPlaneServer(root, { port: 0 });
  try {
    const found = await httpGet(service.port, { path: '/api/runs/dag-root-1?repo=.' });
    assert.equal(found.status, 200, found.body);
    const payload = JSON.parse(found.body);
    assert.equal(payload.kind, 'dag');
    assert.equal(payload.run.runId, 'dag-root-1');

    const missing = await httpGet(service.port, { path: '/api/runs/nope-x' });
    assert.equal(missing.status, 404, missing.body);

    const invalid = await httpGet(service.port, { path: '/api/runs/bad%2Fid' });
    assert.equal(invalid.status, 400, invalid.body);
  } finally {
    await service.close();
  }
});
