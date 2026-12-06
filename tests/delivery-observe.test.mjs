import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { computeAiDoraMetrics } from '../src/install/metrics.mjs';
import { computeDeliveryMetrics, readDeliveryObservations } from '../src/install/delivery-observe.mjs';
import { canonical, sha256 } from '../src/install/notary.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const EVIDENCE = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'evidence.mjs');
const OBSERVATIONS = '.agents/delivery/observations.jsonl';

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function run(args, cwd) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } });
}

function delivery(root, args) {
  return run([BIN, 'delivery', ...args], root);
}

function json(result) {
  return JSON.parse(result.stdout);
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
  return { prod1Id: json(prod1).record.id, prod2Id: json(prod2).record.id };
}

function observationRows(root) {
  const file = path.join(root, OBSERVATIONS);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

test('observe and status track health, incidents and advisory rollback recommendations', () => {
  const root = makeTmp('flow-kit-delivery-observe-');
  const { prod1Id, prod2Id } = fixture(root);

  const empty = delivery(root, ['status', '--record', prod2Id, '--json']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(json(empty).status.health, 'insufficient-data');

  const healthy = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '0.5', '--availability', '99.9', '--p95-latency-ms', '120', '--observed-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.equal(json(healthy).observation.health, 'healthy');

  const degraded = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '2', '--availability', '99.9', '--p95-latency-ms', '120', '--incident', 'INC-001', '--observed-at', '2026-12-06T00:05:00.000Z', '--json']);
  assert.equal(degraded.status, 0, degraded.stderr);
  assert.equal(json(degraded).observation.health, 'degraded');

  const failed = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '6', '--availability', '98.7', '--p95-latency-ms', '1800', '--incident', 'INC-002', '--observed-at', '2026-12-06T00:06:00.000Z', '--json']);
  assert.equal(failed.status, 0, failed.stderr);
  assert.equal(json(failed).observation.health, 'failed');

  const status = delivery(root, ['status', '--record', prod2Id, '--json']);
  assert.equal(status.status, 0, status.stderr);
  const body = json(status).status;
  assert.equal(body.health, 'failed');
  assert.equal(body.observationCount, 3);
  assert.deepEqual(body.incidents, ['INC-001', 'INC-002']);
  assert.equal(body.rollbackRecommendation.advisory, true);
  assert.equal(body.rollbackRecommendation.targetId, prod1Id);
  assert.match(body.rollbackRecommendation.command, /delivery rollback/);

  const text = delivery(root, ['status', '--record', prod2Id]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /advisory 回滚建议/);
});

test('observe fails closed for missing metrics, artifact mismatch and invalid windows', () => {
  const root = makeTmp('flow-kit-delivery-observe-validation-');
  const { prod2Id } = fixture(root);

  const insufficient = delivery(root, ['observe', '--record', prod2Id, '--incident', 'INC-003', '--observed-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(insufficient.status, 0, insufficient.stderr);
  assert.equal(json(insufficient).observation.health, 'insufficient-data');

  const partial = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '0.1', '--observed-at', '2026-12-06T00:04:30.000Z', '--json']);
  assert.equal(partial.status, 0, partial.stderr);
  assert.equal(json(partial).observation.health, 'insufficient-data');

  const invalidTime = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '0.1', '--availability', '99.9', '--p95-latency-ms', '120', '--observed-at', '0', '--json']);
  assert.equal(invalidTime.status, 1);
  assert.match(json(invalidTime).problems.join('; '), /ISO 时间/);

  write(path.join(root, 'artifact.tgz'), 'artifact-v2\n');
  const mismatch = delivery(root, ['observe', '--record', prod2Id, '--artifact', 'artifact.tgz', '--error-rate', '1', '--observed-at', '2026-12-06T00:05:00.000Z', '--json']);
  assert.equal(mismatch.status, 1);
  assert.match(json(mismatch).problems.join('; '), /制品与部署记录不一致/);

  const invalidMetric = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '101', '--observed-at', '2026-12-06T00:05:00.000Z', '--json']);
  assert.equal(invalidMetric.status, 1);
  assert.match(json(invalidMetric).problems.join('; '), /error-rate/);

  const invalidWindow = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '1', '--window-start', '2026-12-06T00:05:00.000Z', '--window-end', '2026-12-06T00:04:00.000Z', '--observed-at', '2026-12-06T00:06:00.000Z', '--json']);
  assert.equal(invalidWindow.status, 1);
  assert.match(json(invalidWindow).problems.join('; '), /window-end 早于/);
});

test('observe rejects invalid health threshold configuration', () => {
  const root = makeTmp('flow-kit-delivery-observe-config-');
  const { prod2Id } = fixture(root);
  write(path.join(root, '.agents', 'config', 'delivery-health.json'), `${JSON.stringify({
    version: 1,
    thresholds: {
      errorRate: { degraded: null, failed: 5 },
      availability: { degraded: 99, failed: 95 },
      p95LatencyMs: { degraded: 1000, failed: 3000 },
    },
  })}\n`);
  const result = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '1', '--json']);
  assert.equal(result.status, 1);
  assert.match(json(result).problems.join('; '), /delivery-health.json/);
});

test('observe rejects unknown health configuration properties', () => {
  const root = makeTmp('flow-kit-delivery-observe-config-extra-');
  const { prod2Id } = fixture(root);
  write(path.join(root, '.agents', 'config', 'delivery-health.json'), `${JSON.stringify({
    version: 1,
    extra: true,
    thresholds: {
      errorRate: { degraded: 1, failed: 5, extra: true },
      availability: { degraded: 99, failed: 95 },
      p95LatencyMs: { degraded: 1000, failed: 3000 },
    },
  })}\n`);
  const result = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '1', '--json']);
  assert.equal(result.status, 1);
  assert.match(json(result).problems.join('; '), /delivery-health.json/);
});

test('observe is idempotent per record and observed-at, and rejects conflicting retries', () => {
  const root = makeTmp('flow-kit-delivery-observe-idem-');
  const { prod2Id } = fixture(root);
  const args = ['observe', '--record', prod2Id, '--error-rate', '1', '--observed-at', '2026-12-06T00:04:00.000Z', '--json'];
  const first = delivery(root, args);
  const second = delivery(root, args);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(json(second).idempotent, true);
  assert.equal(observationRows(root).length, 1);

  const conflict = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '2', '--observed-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(conflict.status, 1);
  assert.match(json(conflict).problems.join('; '), /同一 observed-at/);
});

test('observe rejects a corrupt ledger and fails closed when locked', () => {
  const root = makeTmp('flow-kit-delivery-observe-corrupt-');
  const { prod2Id } = fixture(root);
  write(path.join(root, OBSERVATIONS), '{not-json}\n');
  const corrupt = delivery(root, ['status', '--record', prod2Id, '--json']);
  assert.equal(corrupt.status, 1);

  fs.unlinkSync(path.join(root, OBSERVATIONS));
  write(path.join(root, '.agents', 'delivery', 'observations.lock'), `${JSON.stringify({ pid: process.pid, ts: Date.now(), command: 'test-lock' })}\n`);
  const locked = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '1', '--json']);
  assert.equal(locked.status, 6);
});

test('observation ledger rejects tampered metadata and schema-invalid rows', () => {
  const root = makeTmp('flow-kit-delivery-observe-tamper-');
  const { prod2Id } = fixture(root);
  const observed = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '0.5', '--availability', '99.9', '--p95-latency-ms', '120', '--observed-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(observed.status, 0, observed.stderr);
  const original = json(observed).observation;
  const mutations = [
    (row) => { row.algorithm = 'tampered'; },
    (row) => { row.ok = false; row.problems = ['tampered']; },
    (row) => { row.extra = true; },
    (row) => { row.observedAt = '0'; },
    (row) => { row.metrics.availability = null; },
  ];
  for (const mutate of mutations) {
    const row = structuredClone(original);
    mutate(row);
    const { id, chain, ...core } = row;
    const rootHash = sha256(canonical(core));
    row.id = rootHash;
    row.chain = { root: rootHash };
    write(path.join(root, OBSERVATIONS), `${JSON.stringify(row)}\n`);
    assert.throws(() => readDeliveryObservations(root), { code: 'DELIVERY_OBSERVATION_CORRUPT' });
  }
});

test('deployment frequency excludes failed production attempts', () => {
  const root = makeTmp('flow-kit-delivery-frequency-');
  fixture(root);
  const failed = delivery(root, ['record', '--proof', 'proof.json', '--artifact', 'artifact.tgz', '--env', 'production', '--status', 'failed', '--deployment-id', 'dep-prod-failed', '--approval', 'owner', '--recorded-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(failed.status, 0, failed.stderr);
  const metrics = computeDeliveryMetrics(root, { days: 1, now: Date.parse('2026-12-06T00:06:00.000Z') });
  assert.equal(metrics.totalProductionDeployments, 3);
  assert.equal(metrics.successfulProductionDeployments, 2);
  assert.equal(metrics.failedProductionDeployments, 1);
  assert.equal(metrics.changeFailureRate, 33.3);
  assert.equal(metrics.deploymentsPerDay, 2);
});

test('AI-DORA preserves proxy MTTR when production recovery data is unavailable', () => {
  const root = makeTmp('flow-kit-delivery-mttr-fallback-');
  fixture(root);
  write(path.join(root, '.agents', 'verifications.jsonl'), `${[
    { ts: '2026-12-06T00:04:00.000Z', command: 'npm test', exitCode: 1 },
    { ts: '2026-12-06T00:05:00.000Z', command: 'npm test', exitCode: 0 },
  ].map((row) => JSON.stringify(row)).join('\n')}\n`);
  const metrics = computeAiDoraMetrics(root, { days: 30, now: Date.parse('2026-12-06T00:06:00.000Z') });
  assert.equal(metrics.delivery.hasProductionData, true);
  assert.equal(metrics.delivery.mttrSeconds, null);
  assert.equal(metrics.dora.mttrSeconds, 60);
});

test('delivery metrics use production records and observations for CFR, MTTR and frequency', () => {
  const root = makeTmp('flow-kit-delivery-metrics-');
  const { prod2Id } = fixture(root);
  const failed = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '6', '--availability', '98.7', '--p95-latency-ms', '1800', '--observed-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(failed.status, 0, failed.stderr);
  const recovered = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '0.2', '--availability', '99.9', '--p95-latency-ms', '120', '--observed-at', '2026-12-06T00:05:00.000Z', '--json']);
  assert.equal(recovered.status, 0, recovered.stderr);

  const now = Date.parse('2026-12-06T00:06:00.000Z');
  const metrics = computeDeliveryMetrics(root, { days: 30, now });
  assert.equal(metrics.source, 'deployment-ledger');
  assert.equal(metrics.totalProductionDeployments, 2);
  assert.equal(metrics.failedProductionDeployments, 1);
  assert.equal(metrics.changeFailureRate, 50);
  assert.equal(metrics.mttrSeconds, 60);
  assert.equal(metrics.deploymentsPerDay, 0.1);

  const aiDora = computeAiDoraMetrics(root, { days: 30, now });
  assert.equal(aiDora.delivery.source, 'deployment-ledger');
  assert.equal(aiDora.dora.changeFailureRate, 50);
  assert.equal(aiDora.dora.mttrSeconds, 60);
  assert.equal(aiDora.dora.deploymentsPerDay, 0.1);
});

test('delivery observation satisfies the closed schema', () => {
  const root = makeTmp('flow-kit-delivery-observe-schema-');
  const { prod2Id } = fixture(root);
  const result = delivery(root, ['observe', '--record', prod2Id, '--error-rate', '1', '--observed-at', '2026-12-06T00:04:00.000Z', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const observation = json(result).observation;
  const schema = JSON.parse(fs.readFileSync(path.join(KIT, 'schemas', 'delivery-observation.schema.json'), 'utf8'));
  assertSchema(observation, schema);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.schema.const, observation.schema);
});
