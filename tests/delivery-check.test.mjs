import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { parseArgs } from '../src/cli/args.mjs';
import { sha256 } from '../src/install/notary.mjs';
import { checkDelivery, DELIVERY_CHECK_SCHEMA } from '../src/install/delivery-check.mjs';
import { recordDeliveryObservation } from '../src/install/delivery-observe.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const EVIDENCE = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'evidence.mjs');
const LEDGER = '.agents/delivery/deployments.jsonl';
const OBSERVATIONS = '.agents/delivery/observations.jsonl';
const NOW = Date.parse('2026-12-06T00:10:00.000Z');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function writeIncident(root, id) {
  write(path.join(root, 'workflow', 'incidents', `${id}.md`), `---
状态: open
级别: L1
发现: 2026-12-06
来源: monitor
影响环境: prod
模块: delivery
---
# INCIDENT — ${id}

## 时间线
- 2026-12-06T00:00:00.000Z 发现：测试事故

## 影响面
- 测试

## 根因
待定位

## 为什么之前没拦住
待补

## 复盘三件套（缺一不可）
1. 结构性修复
2. 防复发验证
3. 规范条目
`);
}

function run(args, cwd) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } });
}

function delivery(root, args) {
  return run([BIN, 'delivery', ...args], root);
}

function cliCheck(root, args) {
  return delivery(root, ['check', ...args]);
}

function json(result) {
  return JSON.parse(result.stdout);
}

function fixture(root) {
  write(path.join(root, 'fixtures', 'junit.xml'), '<testsuites tests="1"><testsuite name="s"><testcase name="t"/></testsuite></testsuites>\n');
  write(path.join(root, 'artifact.tgz'), 'artifact-v1\n');
  const pack = run([EVIDENCE, 'pack', '--out', 'evidence', '--test-report', 'fixtures/junit.xml', '--platform', 'local', '--commit', 'abc123', '--run-id', '42'], root);
  assert.equal(pack.status, 0, pack.stderr);
  const attest = delivery(root, ['attest', '--evidence', 'evidence', '--out', 'proof.json', '--artifact', 'artifact.tgz', '--json']);
  assert.equal(attest.status, 0, attest.stderr);

  const recorded = delivery(root, ['record', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'test', '--status', 'succeeded', '--deployment-id', 'dep-test', '--recorded-at', '2026-12-06T00:00:00.000Z', '--json']);
  assert.equal(recorded.status, 0, recorded.stderr);
  const staging = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'test', '--to', 'staging', '--deployment-id', 'dep-staging', '--recorded-at', '2026-12-06T00:01:00.000Z', '--json']);
  assert.equal(staging.status, 0, staging.stderr);
  const prod1 = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'staging', '--to', 'production', '--deployment-id', 'dep-prod-1', '--approval', 'owner', '--recorded-at', '2026-12-06T00:02:00.000Z', '--json']);
  assert.equal(prod1.status, 0, prod1.stderr);
  const prod2 = delivery(root, ['promote', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--from', 'staging', '--to', 'production', '--deployment-id', 'dep-prod-2', '--approval', 'owner', '--recorded-at', '2026-12-06T00:03:00.000Z', '--json']);
  assert.equal(prod2.status, 0, prod2.stderr);
  return {
    testId: json(recorded).record.id,
    stagingId: json(staging).record.id,
    prod1Id: json(prod1).record.id,
    prod2Id: json(prod2).record.id,
  };
}

function observe(root, recordId, observedAt, metrics = {}, incidents = []) {
  const values = { errorRate: 0.2, p95LatencyMs: 100, availability: 99.99, ...metrics };
  const result = recordDeliveryObservation({
    target: root,
    recordId,
    observedAt,
    errorRate: values.errorRate,
    p95LatencyMs: values.p95LatencyMs,
    availability: values.availability,
    incidents,
  });
  assert.equal(result.ok, true, result.problems?.join('; '));
  return result.observation;
}

function check(root, recordId, options = {}) {
  return checkDelivery({ target: root, recordId, now: NOW, ...options });
}

function snapshot(root) {
  const result = {};
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        const rel = path.relative(root, file).replace(/\\/g, '/');
        result[rel] = { hash: sha256(fs.readFileSync(file)), mtimeMs: fs.statSync(file).mtimeMs };
      }
    }
  }
  walk(root);
  return result;
}

function assertSchema(value, schema, rootSchema = schema, location = '$') {
  if (schema.$ref) {
    const target = schema.$ref.slice(2).split('/').reduce((node, key) => node[key], rootSchema);
    return assertSchema(value, target, rootSchema, location);
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = types.some((type) => {
      if (type === 'null') return value === null;
      if (type === 'array') return Array.isArray(value);
      if (type === 'object') return value != null && typeof value === 'object' && !Array.isArray(value);
      if (type === 'integer') return Number.isInteger(value);
      if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
      return typeof value === type;
    });
    assert.ok(matches, `${location} must be ${types.join('|')}`);
  }
  if (Object.hasOwn(schema, 'const')) assert.equal(value, schema.const, `${location} const`);
  if (schema.enum) assert.ok(schema.enum.includes(value), `${location} enum`);
  if (value != null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required || []) assert.ok(Object.hasOwn(value, key), `${location}.${key} required`);
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) assert.ok(Object.hasOwn(schema.properties || {}, key), `${location}.${key} additional`);
    }
    for (const [key, child] of Object.entries(schema.properties || {})) {
      if (Object.hasOwn(value, key)) assertSchema(value[key], child, rootSchema, `${location}.${key}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.items) value.forEach((item, index) => assertSchema(item, schema.items, rootSchema, `${location}[${index}]`));
    if (schema.uniqueItems) assert.equal(new Set(value.map((item) => JSON.stringify(item))).size, value.length, `${location} uniqueItems`);
  }
  if (typeof value === 'string') {
    if (schema.minLength != null) assert.ok(value.length >= schema.minLength, `${location} minLength`);
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern), `${location} pattern`);
    if (schema.format === 'date-time') {
      assert.match(value, /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/, `${location} date-time`);
      assert.ok(Number.isFinite(Date.parse(value)), `${location} date-time`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum != null) assert.ok(value >= schema.minimum, `${location} minimum`);
    if (schema.maximum != null) assert.ok(value <= schema.maximum, `${location} maximum`);
  }
}

test('DC-U01 latest observation is selected by observedAt, not append order', () => {
  const root = makeTmp('flow-kit-delivery-check-u01-');
  const { prod2Id } = fixture(root);
  const later = observe(root, prod2Id, '2026-12-06T00:05:00.000Z');
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z');
  const result = check(root, prod2Id);
  assert.equal(result.observation.latestId, later.id);
});

test('DC-U02 no observation yields insufficient-data and null observation', () => {
  const root = makeTmp('flow-kit-delivery-check-u02-');
  const { prod2Id } = fixture(root);
  const result = check(root, prod2Id);
  assert.equal(result.health, 'insufficient-data');
  assert.equal(result.observation, null);
});

test('DC-U03/04/05 insufficient-data defaults follow environment and explicit policy overrides', () => {
  const root = makeTmp('flow-kit-delivery-check-u03-');
  const { testId, prod2Id } = fixture(root);
  assert.equal(check(root, prod2Id).policy.onInsufficientData, 'fail');
  assert.equal(check(root, prod2Id).decision, 'fail');
  assert.equal(check(root, testId).policy.onInsufficientData, 'warn');
  assert.equal(check(root, testId).decision, 'warn');
  assert.equal(check(root, prod2Id, { onInsufficientData: 'warn' }).decision, 'warn');
  assert.equal(check(root, testId, { onInsufficientData: 'fail' }).decision, 'fail');
});

test('DC-U06 degraded defaults to warn and can explicitly fail', () => {
  const root = makeTmp('flow-kit-delivery-check-u06-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 2 });
  assert.equal(check(root, prod2Id).decision, 'warn');
  const strict = check(root, prod2Id, { onDegraded: 'fail' });
  assert.equal(strict.decision, 'fail');
  assert.deepEqual(strict.reasons, ['health-degraded']);
});

test('DC-U07 failed cannot be downgraded by any policy', () => {
  const root = makeTmp('flow-kit-delivery-check-u07-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 6 });
  const result = check(root, prod2Id, { onDegraded: 'warn', onInsufficientData: 'warn' });
  assert.equal(result.decision, 'fail');
  assert.deepEqual(result.reasons, ['health-failed']);
});

test('DC-U08 healthy cannot be failed by policy flags', () => {
  const root = makeTmp('flow-kit-delivery-check-u08-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z');
  const result = check(root, prod2Id, { onDegraded: 'fail', onInsufficientData: 'fail' });
  assert.equal(result.decision, 'pass');
  assert.deepEqual(result.reasons, []);
});

test('DC-U09/10 max-age boundary is inclusive and older observations fail stale', () => {
  const root = makeTmp('flow-kit-delivery-check-u09-');
  const { prod2Id } = fixture(root);
  const observedAt = '2026-12-06T00:09:00.000Z';
  observe(root, prod2Id, observedAt);
  const boundary = check(root, prod2Id, { maxAgeSeconds: 60, now: Date.parse(observedAt) + 60_000 });
  assert.equal(boundary.decision, 'pass');
  const stale = check(root, prod2Id, { maxAgeSeconds: 60, now: Date.parse(observedAt) + 60_001 });
  assert.equal(stale.decision, 'fail');
  assert.deepEqual(stale.reasons, ['stale-observation']);
});

test('DC-U11 max-age without observation reports insufficient-data, not stale', () => {
  const root = makeTmp('flow-kit-delivery-check-u11-');
  const { prod2Id } = fixture(root);
  const result = check(root, prod2Id, { maxAgeSeconds: 60 });
  assert.equal(result.health, 'insufficient-data');
  assert.deepEqual(result.reasons, ['insufficient-data']);
});

test('DC-U12 reasons contain only current decision causes', () => {
  const root = makeTmp('flow-kit-delivery-check-u12-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 2 });
  const result = check(root, prod2Id, { maxAgeSeconds: 60 });
  assert.deepEqual(result.reasons, ['health-degraded', 'stale-observation']);
});

test('DC-C01/02/03/04 usage errors exit 2 without writes', () => {
  const root = makeTmp('flow-kit-delivery-check-c01-');
  const before = snapshot(root);
  const cases = [
    ['--json'],
    ['--record', 'abc', '--on-degraded', 'maybe', '--json'],
    ['--record', 'abc', '--on-insufficient-data', 'maybe', '--json'],
    ['--record', 'abc', '--max-age-seconds', '0', '--json'],
    ['--record', 'abc', '--max-age-seconds', '-1', '--json'],
    ['--record', 'abc', '--max-age-seconds', 'abc', '--json'],
    ['--record', 'abc', '--max-age-seconds'],
  ];
  for (const args of cases) {
    const result = cliCheck(root, args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, '');
  }
  assert.deepEqual(snapshot(root), before);
});

test('DC-C05/06 full record id and unique prefix are accepted', () => {
  const root = makeTmp('flow-kit-delivery-check-c05-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z');
  const full = cliCheck(root, ['--record', prod2Id, '--json']);
  const prefix = cliCheck(root, ['--record', prod2Id.slice(0, 16), '--json']);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(prefix.status, 0, prefix.stderr);
  assert.equal(json(full).record.id, prod2Id);
  assert.equal(json(prefix).record.id, prod2Id);
});

test('DC-C07 ambiguous record prefix fails closed with exit 3', () => {
  const root = makeTmp('flow-kit-delivery-check-c07-');
  const first = { schema: 'flow-kit-delivery-record/v1', id: 'a'.repeat(64) };
  const second = { schema: 'flow-kit-delivery-record/v1', id: `${'a'.repeat(63)}b` };
  write(path.join(root, LEDGER), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
  const result = cliCheck(root, ['--record', 'a'.repeat(63), '--json']);
  assert.equal(result.status, 3, result.stderr);
  const body = json(result);
  assert.equal(body.ok, false);
  assert.equal(body.decision, 'fail');
  assert.equal(body.record, null);
  assert.equal(body.health, null);
  assert.match(body.problems.join('; '), /不唯一/);
});

test('DC-C08 missing record fails with exit 3 and structured JSON', () => {
  const root = makeTmp('flow-kit-delivery-check-c08-');
  fixture(root);
  const result = cliCheck(root, ['--record', 'f'.repeat(64), '--json']);
  assert.equal(result.status, 3, result.stderr);
  const body = json(result);
  assert.equal(body.schema, DELIVERY_CHECK_SCHEMA);
  assert.equal(body.ok, false);
  assert.equal(body.record, null);
  assert.equal(body.policy.onInsufficientData, null);
  assert.match(body.problems.join('; '), /不存在/);
});

test('DC-C09/10/11 no-observation defaults differ by environment', () => {
  const root = makeTmp('flow-kit-delivery-check-c09-');
  const { testId, stagingId, prod2Id } = fixture(root);
  const production = cliCheck(root, ['--record', prod2Id, '--json']);
  const staging = cliCheck(root, ['--record', stagingId, '--json']);
  const testEnv = cliCheck(root, ['--record', testId, '--json']);
  assert.equal(production.status, 1, production.stderr);
  assert.equal(json(production).decision, 'fail');
  assert.equal(staging.status, 0, staging.stderr);
  assert.equal(json(staging).decision, 'warn');
  assert.equal(testEnv.status, 0, testEnv.stderr);
  assert.equal(json(testEnv).decision, 'warn');
});

test('DC-C12/13/14 healthy and degraded decisions follow policy', () => {
  const root = makeTmp('flow-kit-delivery-check-c12-');
  const { prod1Id, prod2Id } = fixture(root);
  observe(root, prod1Id, '2026-12-06T00:04:00.000Z');
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 2 });
  const healthy = cliCheck(root, ['--record', prod1Id, '--json']);
  const degraded = cliCheck(root, ['--record', prod2Id, '--json']);
  const strict = cliCheck(root, ['--record', prod2Id, '--on-degraded', 'fail', '--json']);
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.equal(json(healthy).decision, 'pass');
  assert.equal(degraded.status, 0, degraded.stderr);
  assert.equal(json(degraded).decision, 'warn');
  assert.deepEqual(json(degraded).reasons, ['health-degraded']);
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(json(strict).decision, 'fail');
});

test('DC-C15/16 failed always blocks even when insufficient-data is allowed', () => {
  const root = makeTmp('flow-kit-delivery-check-c15-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 6 });
  const result = cliCheck(root, ['--record', prod2Id, '--on-insufficient-data', 'warn', '--json']);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(json(result).decision, 'fail');
  assert.deepEqual(json(result).reasons, ['health-failed']);
});

test('DC-C17/18 explicit insufficient-data policy overrides environment defaults', () => {
  const root = makeTmp('flow-kit-delivery-check-c17-');
  const { testId, prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: null, p95LatencyMs: null, availability: null });
  observe(root, testId, '2026-12-06T00:04:00.000Z', { errorRate: null, p95LatencyMs: null, availability: null });
  const productionWarn = cliCheck(root, ['--record', prod2Id, '--on-insufficient-data', 'warn', '--json']);
  const testFail = cliCheck(root, ['--record', testId, '--on-insufficient-data', 'fail', '--json']);
  assert.equal(productionWarn.status, 0, productionWarn.stderr);
  assert.equal(json(productionWarn).decision, 'warn');
  assert.equal(testFail.status, 1, testFail.stderr);
  assert.equal(json(testFail).decision, 'fail');
});

test('DC-C19/20 stale observations fail and the age boundary is inclusive', () => {
  const root = makeTmp('flow-kit-delivery-check-c19-');
  const { prod2Id } = fixture(root);
  const observedAt = '2020-01-01T00:00:00.000Z';
  observe(root, prod2Id, observedAt);
  const stale = cliCheck(root, ['--record', prod2Id, '--max-age-seconds', '60', '--json']);
  assert.equal(stale.status, 1, stale.stderr);
  assert.deepEqual(json(stale).reasons, ['stale-observation']);
  const boundary = check(root, prod2Id, { maxAgeSeconds: 60, now: Date.parse(observedAt) + 60_000 });
  assert.equal(boundary.decision, 'pass');
});

test('DC-C21/22/23 latest observedAt wins and recovery clears failure', () => {
  const root = makeTmp('flow-kit-delivery-check-c21-');
  const { prod2Id } = fixture(root);
  const later = observe(root, prod2Id, '2026-12-06T00:06:00.000Z');
  observe(root, prod2Id, '2026-12-06T00:05:00.000Z', { errorRate: 6 });
  const latest = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(latest.status, 0, latest.stderr);
  assert.equal(json(latest).observation.latestId, later.id);

  observe(root, prod2Id, '2026-12-06T00:07:00.000Z', { errorRate: null, p95LatencyMs: null, availability: null });
  const insufficient = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(insufficient.status, 1, insufficient.stderr);
  assert.equal(json(insufficient).health, 'insufficient-data');

  observe(root, prod2Id, '2026-12-06T00:08:00.000Z');
  const recovered = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(json(recovered).decision, 'pass');
});

test('DC-C24 incident ids are deduplicated and returned', () => {
  const root = makeTmp('flow-kit-delivery-check-c24-');
  const { prod2Id } = fixture(root);
  writeIncident(root, 'INC-1');
  writeIncident(root, 'INC-2');
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', {}, ['INC-2', 'INC-1', 'INC-1']);
  const result = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(json(result).observation.incidents, ['INC-1', 'INC-2']);
});

test('DC-C25/26 rollback recommendation is advisory and never mutates the ledger', () => {
  const root = makeTmp('flow-kit-delivery-check-c25-');
  const { prod1Id, prod2Id } = fixture(root);
  const ledgerBefore = fs.readFileSync(path.join(root, LEDGER), 'utf8');
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 6 });
  const result = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const recommendation = json(result).rollbackRecommendation;
  assert.equal(recommendation.advisory, true);
  assert.equal(recommendation.targetId, prod1Id);
  assert.equal(fs.readFileSync(path.join(root, LEDGER), 'utf8'), ledgerBefore);

  observe(root, prod1Id, '2026-12-06T00:04:00.000Z', { errorRate: 6 });
  const noCandidate = cliCheck(root, ['--record', prod1Id, '--json']);
  assert.equal(noCandidate.status, 1, noCandidate.stderr);
  assert.equal(json(noCandidate).rollbackRecommendation, null);
});

test('DC-C27/28/29 corrupt or tampered ledgers fail closed', () => {
  const root = makeTmp('flow-kit-delivery-check-c27-');
  const { prod2Id } = fixture(root);
  const ledgerFile = path.join(root, LEDGER);
  const observationsFile = path.join(root, OBSERVATIONS);
  const ledgerText = fs.readFileSync(ledgerFile, 'utf8');

  write(ledgerFile, '{not-json}\n');
  const corruptDeployment = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(corruptDeployment.status, 1, corruptDeployment.stderr);
  assert.equal(json(corruptDeployment).ok, false);
  assert.match(json(corruptDeployment).problems.join('; '), /台账损坏/);

  write(ledgerFile, ledgerText);
  write(observationsFile, '{not-json}\n');
  const corruptObservation = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(corruptObservation.status, 1, corruptObservation.stderr);
  assert.equal(json(corruptObservation).ok, false);

  fs.unlinkSync(observationsFile);
  const observation = observe(root, prod2Id, '2026-12-06T00:04:00.000Z');
  observation.health = 'failed';
  write(observationsFile, `${JSON.stringify(observation)}\n`);
  const tampered = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(tampered.status, 1, tampered.stderr);
  assert.equal(json(tampered).ok, false);
});

test('DC-C30/31 check is read-only even when write locks exist', () => {
  const root = makeTmp('flow-kit-delivery-check-c30-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z');
  write(path.join(root, '.agents', 'delivery', 'observations.lock'), `${JSON.stringify({ pid: process.pid, ts: Date.now(), command: 'test-lock' })}\n`);
  write(path.join(root, '.agents', 'delivery', 'deployments.lock'), `${JSON.stringify({ pid: process.pid, ts: Date.now(), command: 'test-lock' })}\n`);
  const before = snapshot(root);
  const result = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(snapshot(root), before);
});

test('DC-C32 check output satisfies the closed schema', () => {
  const root = makeTmp('flow-kit-delivery-check-c32-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z');
  const result = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(result.status, 0, result.stderr);
  const schema = JSON.parse(fs.readFileSync(path.join(KIT, 'schemas', 'delivery-check.schema.json'), 'utf8'));
  assertSchema(json(result), schema);
  assert.equal(schema.additionalProperties, false);
});

test('DC-C33/34 warning and failure text are localized and visible', () => {
  const root = makeTmp('flow-kit-delivery-check-c33-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 2 });
  const zh = cliCheck(root, ['--record', prod2Id]);
  assert.equal(zh.status, 0, zh.stderr);
  assert.match(zh.stdout, /告警/);
  const en = run([BIN, '--lang', 'en', 'delivery', 'check', '--record', prod2Id], root);
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, /warning/);

  observe(root, prod2Id, '2026-12-06T00:05:00.000Z', { errorRate: 6 });
  const failed = cliCheck(root, ['--record', prod2Id]);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /失败/);
});

test('DC-C35/36 existing delivery commands and non-delivery record flag stay compatible', () => {
  const root = makeTmp('flow-kit-delivery-check-c35-');
  const { prod2Id } = fixture(root);
  const status = delivery(root, ['status', '--record', prod2Id, '--json']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(json(status).decision, undefined);
  assert.ok(json(status).status);

  const observed = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '0.2', '--availability', '99.99', '--p95-latency-ms', '100', '--observed-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(observed.status, 0, observed.stderr);
  assert.equal(parseArgs(['skills', 'audit', '--record']).flags.has('record'), true);
});

test('DC-C37 max-age without observation reports only insufficient-data', () => {
  const root = makeTmp('flow-kit-delivery-check-c37-');
  const { prod2Id } = fixture(root);
  const result = cliCheck(root, ['--record', prod2Id, '--max-age-seconds', '60', '--json']);
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(json(result).reasons, ['insufficient-data']);
});

test('DC-C38 JSON failure output is one complete object on stdout', () => {
  const root = makeTmp('flow-kit-delivery-check-c38-');
  const { prod2Id } = fixture(root);
  observe(root, prod2Id, '2026-12-06T00:04:00.000Z', { errorRate: 6 });
  const result = cliCheck(root, ['--record', prod2Id, '--json']);
  assert.equal(result.status, 1, result.stderr);
  const body = json(result);
  assert.equal(body.schema, DELIVERY_CHECK_SCHEMA);
  assert.equal(body.ok, false);
  assert.equal(body.decision, 'fail');
  assert.deepEqual(body.reasons, ['health-failed']);
});
