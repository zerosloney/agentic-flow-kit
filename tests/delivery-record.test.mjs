import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const EVIDENCE = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'evidence.mjs');
const LEDGER = '.agents/delivery/deployments.jsonl';

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function run(args, cwd) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } });
}

function fixture(root) {
  write(path.join(root, 'fixtures', 'junit.xml'), '<testsuites tests="1"><testsuite name="s"><testcase name="t"/></testsuite></testsuites>\n');
  write(path.join(root, 'artifact.tgz'), 'artifact-v1\n');
  const pack = run([EVIDENCE, 'pack', '--out', 'evidence', '--test-report', 'fixtures/junit.xml', '--platform', 'local', '--commit', 'abc123', '--run-id', '42'], root);
  assert.equal(pack.status, 0, pack.stderr);
  const attest = run([BIN, 'delivery', 'attest', '--evidence', 'evidence', '--out', 'proof.json', '--artifact', 'artifact.tgz', '--json'], root);
  assert.equal(attest.status, 0, attest.stderr);
}

function ledger(root) {
  const file = path.join(root, LEDGER);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function delivery(root, args) {
  return run([BIN, 'delivery', ...args], root);
}

test('record promotes the same artifact through test, staging and production with approval', () => {
  const root = makeTmp('flow-kit-delivery-record-');
  fixture(root);
  const recorded = delivery(root, ['record', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'test', '--status', 'succeeded', '--deployment-id', 'dep-test', '--actor', 'ci', '--recorded-at', '2026-12-06T00:00:00.000Z', '--json']);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(JSON.parse(recorded.stdout).record.action, 'record');

  const staging = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'test', '--to', 'staging', '--deployment-id', 'dep-staging', '--recorded-at', '2026-12-06T00:01:00.000Z', '--json']);
  assert.equal(staging.status, 0, staging.stderr);
  assert.equal(JSON.parse(staging.stdout).record.previous.environment, 'test');

  const noApproval = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'staging', '--to', 'production', '--deployment-id', 'dep-prod-1', '--json']);
  assert.equal(noApproval.status, 1);
  assert.match(JSON.parse(noApproval.stdout).problems.join('; '), /审批/);

  const prod1 = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'staging', '--to', 'production', '--deployment-id', 'dep-prod-1', '--approval', 'owner', '--recorded-at', '2026-12-06T00:02:00.000Z', '--json']);
  assert.equal(prod1.status, 0, prod1.stderr);
  const prod1Id = JSON.parse(prod1.stdout).record.id;
  const prod2 = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'staging', '--to', 'production', '--deployment-id', 'dep-prod-2', '--approval', 'owner', '--recorded-at', '2026-12-06T00:03:00.000Z', '--json']);
  assert.equal(prod2.status, 0, prod2.stderr);
  const prod2Id = JSON.parse(prod2.stdout).record.id;

  const rollback = delivery(root, ['rollback', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'production', '--rollback-target', prod1Id.slice(0, 16), '--deployment-id', 'dep-rollback', '--reason', 'regression', '--approval', 'owner', '--json']);
  assert.equal(rollback.status, 0, rollback.stderr);
  const rollbackRecord = JSON.parse(rollback.stdout).record;
  assert.equal(rollbackRecord.action, 'rollback');
  assert.equal(rollbackRecord.status, 'rolled-back');
  assert.equal(rollbackRecord.rollback.targetId, prod1Id);
  assert.equal(ledger(root).length, 5);

  const conflictingRetry = delivery(root, ['rollback', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'production', '--rollback-target', prod2Id.slice(0, 16), '--deployment-id', 'dep-rollback', '--reason', 'different-regression', '--approval', 'owner', '--json']);
  assert.equal(conflictingRetry.status, 1);
  assert.match(JSON.parse(conflictingRetry.stdout).problems.join('; '), /deployment-id 已用于不同记录/);
});

test('record is idempotent and rejects a changed artifact digest', () => {
  const root = makeTmp('flow-kit-delivery-record-idem-');
  fixture(root);
  const args = ['record', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'test', '--status', 'succeeded', '--deployment-id', 'dep-test', '--json'];
  const first = delivery(root, args);
  assert.equal(first.status, 0, first.stderr);
  const second = delivery(root, args);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).idempotent, true);
  assert.equal(ledger(root).length, 1);

  write(path.join(root, 'artifact.tgz'), 'artifact-v2\n');
  const changed = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'test', '--to', 'staging', '--deployment-id', 'dep-staging', '--json']);
  assert.equal(changed.status, 1);
  assert.match(JSON.parse(changed.stdout).problems.join('; '), /制品与交付证明不匹配/);
});

test('record rejects a tampered delivery proof root', () => {
  const root = makeTmp('flow-kit-delivery-record-tamper-');
  fixture(root);
  const proof = JSON.parse(fs.readFileSync(path.join(root, 'proof.json'), 'utf8'));
  proof.subject.commit = 'forged-commit';
  write(path.join(root, 'proof.json'), `${JSON.stringify(proof, null, 2)}\n`);
  const result = delivery(root, ['record', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'test', '--status', 'succeeded', '--deployment-id', 'dep-test', '--json']);
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).problems.join('; '), /交付证明链校验失败/);
  assert.equal(ledger(root).length, 0);
});

test('record requires an artifact digest', () => {
  const root = makeTmp('flow-kit-delivery-record-artifact-');
  write(path.join(root, 'fixtures', 'junit.xml'), '<testsuites tests="1"><testsuite name="s"><testcase name="t"/></testsuite></testsuites>\n');
  const pack = run([EVIDENCE, 'pack', '--out', 'evidence', '--test-report', 'fixtures/junit.xml', '--platform', 'local', '--commit', 'abc123', '--run-id', '42'], root);
  assert.equal(pack.status, 0, pack.stderr);
  const attest = run([BIN, 'delivery', 'attest', '--evidence', 'evidence', '--out', 'proof.json', '--json'], root);
  assert.equal(attest.status, 0, attest.stderr);
  const result = delivery(root, ['record', '--proof', 'proof.json', '--env', 'test', '--status', 'succeeded', '--deployment-id', 'dep-test', '--json']);
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).problems.join('; '), /制品摘要/);
});

test('record fails closed when the deployment ledger is locked', () => {
  const root = makeTmp('flow-kit-delivery-record-lock-');
  fixture(root);
  write(path.join(root, '.agents', 'delivery', 'deployments.lock'), `${JSON.stringify({ pid: process.pid, ts: Date.now(), command: 'test-lock' })}\n`);
  const result = delivery(root, ['record', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'test', '--status', 'succeeded', '--deployment-id', 'dep-test', '--json']);
  assert.equal(result.status, 6);
  assert.equal(ledger(root).length, 0);
});

test('production record requires approval and record schema is closed', () => {
  const root = makeTmp('flow-kit-delivery-record-schema-');
  fixture(root);
  const rejected = delivery(root, ['record', '--proof', 'proof.json', '--env', 'production', '--status', 'succeeded', '--deployment-id', 'dep-prod', '--json']);
  assert.equal(rejected.status, 1);
  assert.match(JSON.parse(rejected.stdout).problems.join('; '), /审批/);

  const accepted = delivery(root, ['record', '--proof', 'proof.json', '--env', 'production', '--status', 'succeeded', '--deployment-id', 'dep-prod', '--approval', 'owner', '--json']);
  assert.equal(accepted.status, 0, accepted.stderr);
  const record = JSON.parse(accepted.stdout).record;
  const schema = JSON.parse(fs.readFileSync(path.join(KIT, 'schemas', 'delivery-record.schema.json'), 'utf8'));
  assert.deepEqual(Object.keys(record).filter((key) => !(key in schema.properties)), []);
  assert.equal(schema.additionalProperties, false);
});
