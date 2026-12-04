import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function repo() {
  return makeTmp('flow-kit-journal-cli-');
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

test('workflow journal records, lists and annotates native runs', () => {
  const dir = repo();
  const recorded = run([
    'workflow', 'journal', 'record', '--host', 'claude', '--native-run', 'native-1',
    '--workflow', 'review-flow', '--run', 'wf-cli-1', '--state', 'RUNNING', '--json',
  ], dir);
  assert.equal(recorded.status, 0, recorded.stderr);
  const created = JSON.parse(recorded.stdout);
  assert.equal(created.host, 'claude');
  assert.equal(created.nativeRunId, 'native-1');

  const artifact = run([
    'workflow', 'journal', 'artifact', '--run', 'wf-cli-1', '--path', 'workflow/reports/review.json', '--type', 'report', '--json',
  ], dir);
  assert.equal(artifact.status, 0, artifact.stderr);
  assert.equal(JSON.parse(artifact.stdout).artifacts[0].path, 'workflow/reports/review.json');

  const listed = run(['workflow', 'journal', 'list', '--json'], dir);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout)[0].runId, 'wf-cli-1');
});

test('workflow journal syncs portable DAG snapshots', () => {
  const dir = repo();
  const dagDir = path.join(dir, '.agents/cache/dag-runs');
  fs.mkdirSync(dagDir, { recursive: true });
  fs.writeFileSync(path.join(dagDir, 'dag-cli-1.json'), JSON.stringify({
    runId: 'dag-cli-1',
    pipeline: 'portable-flow',
    status: 'COMPLETED',
    nodes: { review: { status: 'COMPLETED', role: 'reviewer', attempts: 1 } },
  }));
  const r = run(['workflow', 'journal', 'sync-dag', '--run', 'dag-cli-1', '--host', 'claude', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.backend, 'portable-dag');
  assert.equal(out.workflow, 'portable-flow');
});

test('workflow journal validates required record fields', () => {
  const dir = repo();
  const r = run(['workflow', 'journal', 'record', '--host', 'claude'], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--native-run/);
});

test('workflow journal exposes append-only events, verification and replay', () => {
  const dir = repo();
  const recorded = run([
    'workflow', 'journal', 'record', '--host', 'claude', '--native-run', 'native-events',
    '--workflow', 'events-flow', '--run', 'wf-events-1', '--json',
  ], dir);
  assert.equal(recorded.status, 0, recorded.stderr);
  const events = run(['workflow', 'journal', 'events', '--run', 'wf-events-1', '--json'], dir);
  assert.equal(events.status, 0, events.stderr);
  assert.equal(JSON.parse(events.stdout)[0].type, 'run-created');
  const verified = run(['workflow', 'journal', 'verify', '--run', 'wf-events-1', '--json'], dir);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).ok, true);
  const replayed = run(['workflow', 'journal', 'replay', '--run', 'wf-events-1', '--json'], dir);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.equal(JSON.parse(replayed.stdout).state.status, 'RUNNING');
});

test('workflow journal evidence CLI records hash-bound node evidence', () => {
  const dir = repo();
  const recorded = run([
    'workflow', 'journal', 'record', '--host', 'claude', '--native-run', 'native-evidence',
    '--workflow', 'evidence-flow', '--run', 'wf-evidence-cli-1', '--json',
  ], dir);
  assert.equal(recorded.status, 0, recorded.stderr);
  fs.mkdirSync(path.join(dir, 'workflow'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'workflow/evidence.txt'), 'proof');
  const r = run([
    'workflow', 'journal', 'evidence', '--run', 'wf-evidence-cli-1', '--node', 'verify',
    '--type', 'test', '--path', 'workflow/evidence.txt', '--command', 'node --test', '--exit-code', '0', '--producer', 'ci', '--json',
  ], dir);
  assert.equal(r.status, 0, r.stderr);
  const evidence = JSON.parse(r.stdout).evidence[0];
  assert.equal(evidence.nodeId, 'verify');
  assert.equal(evidence.command, 'node --test');
  assert.match(evidence.sha256, /^[a-f0-9]{64}$/);
});
