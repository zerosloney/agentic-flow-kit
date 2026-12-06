import fs from 'node:fs';
import path from 'node:path';
import { canonical, sha256 } from './notary.mjs';
import { readDeliveryRecords } from './delivery-record.mjs';
import { writeAtomicSync } from './atomic.mjs';
import { acquireLock } from './lock.mjs';

export const DELIVERY_OBSERVATION_SCHEMA = 'flow-kit-delivery-observation/v1';
export const DELIVERY_OBSERVATION_LEDGER_REL = '.agents/delivery/observations.jsonl';
export const DELIVERY_HEALTH_REL = '.agents/config/delivery-health.json';

const DEFAULT_THRESHOLDS = Object.freeze({
  errorRate: Object.freeze({ degraded: 1, failed: 5 }),
  availability: Object.freeze({ degraded: 99, failed: 95 }),
  p95LatencyMs: Object.freeze({ degraded: 1000, failed: 3000 }),
});
const OBSERVATION_KEYS = Object.freeze([
  'schema', 'algorithm', 'ok', 'problems', 'id', 'recordId', 'deploymentId', 'environment',
  'artifact', 'observedAt', 'windowStart', 'windowEnd', 'metrics', 'incidents', 'health', 'thresholds', 'chain',
]);
const METRIC_KEYS = Object.freeze(['errorRate', 'availability', 'p95LatencyMs']);
const THRESHOLD_KEYS = Object.freeze(['errorRate', 'availability', 'p95LatencyMs']);
const HEALTH_STATES = Object.freeze(['healthy', 'degraded', 'failed', 'insufficient-data']);
const ENVIRONMENTS = Object.freeze(['test', 'staging', 'production']);
const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_TIME_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  return isPlainObject(value)
    && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function isSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function isIsoDateTime(value) {
  if (typeof value !== 'string' || !ISO_DATE_TIME_RE.test(value)) return false;
  if (!Number.isFinite(Date.parse(value))) return false;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth;
}

function validThresholds(thresholds) {
  if (!hasExactKeys(thresholds, THRESHOLD_KEYS)) return false;
  for (const key of THRESHOLD_KEYS) {
    const item = thresholds[key];
    if (!hasExactKeys(item, ['degraded', 'failed'])) return false;
    const { degraded, failed } = item;
    if (typeof degraded !== 'number' || typeof failed !== 'number'
      || !Number.isFinite(degraded) || !Number.isFinite(failed)) return false;
    const inRange = key === 'p95LatencyMs'
      ? degraded >= 0 && failed >= 0
      : degraded >= 0 && degraded <= 100 && failed >= 0 && failed <= 100;
    const ordered = key === 'availability' ? degraded >= failed : degraded <= failed;
    if (!inRange || !ordered) return false;
  }
  return true;
}

function validMetrics(metrics) {
  if (!hasExactKeys(metrics, METRIC_KEYS)) return false;
  for (const key of METRIC_KEYS) {
    const value = metrics[key];
    if (value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return false;
    if (key !== 'p95LatencyMs' && value > 100) return false;
  }
  return true;
}

function validObservation(row) {
  if (!hasExactKeys(row, OBSERVATION_KEYS)) return false;
  if (row.schema !== DELIVERY_OBSERVATION_SCHEMA || row.algorithm !== 'sha256-chain/v1') return false;
  if (row.ok !== true || !Array.isArray(row.problems) || row.problems.length !== 0
    || row.problems.some((item) => typeof item !== 'string')) return false;
  if (!isSha256(row.id) || !isSha256(row.recordId)) return false;
  if (typeof row.deploymentId !== 'string' || !row.deploymentId || !ENVIRONMENTS.includes(row.environment)) return false;
  if (!hasExactKeys(row.artifact, ['path', 'sha256', 'bytes'])
    || typeof row.artifact.path !== 'string' || !row.artifact.path || row.artifact.path.includes('\\')
    || !isSha256(row.artifact.sha256) || !Number.isSafeInteger(row.artifact.bytes) || row.artifact.bytes < 0) return false;
  if (!isIsoDateTime(row.observedAt)) return false;
  if (row.windowStart !== null && !isIsoDateTime(row.windowStart)) return false;
  if (row.windowEnd !== null && !isIsoDateTime(row.windowEnd)) return false;
  if (row.windowStart !== null && row.windowEnd !== null && Date.parse(row.windowEnd) < Date.parse(row.windowStart)) return false;
  if (!validMetrics(row.metrics) || !HEALTH_STATES.includes(row.health) || !validThresholds(row.thresholds)) return false;
  const completeMetrics = METRIC_KEYS.every((key) => row.metrics[key] !== null);
  if (completeMetrics !== (row.health !== 'insufficient-data')) return false;
  if (!Array.isArray(row.incidents) || row.incidents.some((item) => typeof item !== 'string' || !item)
    || new Set(row.incidents).size !== row.incidents.length) return false;
  if (!hasExactKeys(row.chain, ['root']) || !isSha256(row.chain.root)) return false;
  return true;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function ledgerFile(target) {
  return path.join(target, DELIVERY_OBSERVATION_LEDGER_REL);
}

export function readDeliveryObservations(target) {
  const file = ledgerFile(target);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const rows = [];
  const lines = text.split(/\r?\n/).map((line, index) => ({ line, index })).filter((item) => item.line.trim());
  for (const { line, index } of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      const err = new Error(`部署观察台账损坏: ${file}:${index + 1}`);
      err.code = 'DELIVERY_OBSERVATION_CORRUPT';
      throw err;
    }
    if (!validObservation(row)) {
      const err = new Error(`部署观察台账条目无效: ${file}:${index + 1}`);
      err.code = 'DELIVERY_OBSERVATION_CORRUPT';
      throw err;
    }
    const expectedRoot = sha256(canonical(observationCore(row)));
    if (row.id !== expectedRoot || row.chain?.root !== expectedRoot) {
      const err = new Error(`部署观察台账条目校验失败: ${file}:${index + 1}`);
      err.code = 'DELIVERY_OBSERVATION_CORRUPT';
      throw err;
    }
    rows.push(row);
  }
  return rows;
}

export function loadDeliveryHealthConfig(target) {
  const file = path.join(target, DELIVERY_HEALTH_REL);
  if (!fs.existsSync(file)) return { thresholds: DEFAULT_THRESHOLDS, problems: [] };
  const config = readJson(file);
  if (!hasExactKeys(config, ['version', 'thresholds']) || config.version !== 1
    || !hasExactKeys(config.thresholds, THRESHOLD_KEYS)) {
    return { thresholds: DEFAULT_THRESHOLDS, problems: ['delivery-health.json 配置无效'] };
  }
  for (const key of THRESHOLD_KEYS) {
    if (!hasExactKeys(config.thresholds[key], ['degraded', 'failed'])) {
      return { thresholds: DEFAULT_THRESHOLDS, problems: [`delivery-health.json 缺少有效阈值: ${key}`] };
    }
  }
  if (!validThresholds(config.thresholds)) {
    return { thresholds: DEFAULT_THRESHOLDS, problems: ['delivery-health.json 阈值范围或顺序无效'] };
  }
  return { thresholds: config.thresholds, problems: [] };
}

function findRecord(records, id) {
  const matches = records.filter((item) => item.id === id || item.id.startsWith(id));
  return matches.length === 1 ? matches[0] : null;
}

function metricValue(value, name, min, max, problems) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    problems.push(`${name} 必须是 ${min}..${max} 之间的数值`);
    return null;
  }
  return n;
}

function evaluateHealth(metrics, incidents, thresholds) {
  if (Object.values(metrics).some((value) => value == null)) return 'insufficient-data';
  let health = 'healthy';
  for (const [key, value] of Object.entries(metrics)) {
    const limit = thresholds[key];
    const failed = key === 'availability' ? value <= limit.failed : value >= limit.failed;
    const degraded = key === 'availability' ? value <= limit.degraded : value >= limit.degraded;
    if (failed) return 'failed';
    if (degraded) health = 'degraded';
  }
  if (incidents.length && health === 'healthy') return 'degraded';
  return health;
}

function buildObservation({ record, artifact, metrics, incidents, observedAt, windowStart, windowEnd, thresholds }) {
  const problems = [];
  const health = evaluateHealth(metrics, incidents, thresholds);
  const core = {
    schema: DELIVERY_OBSERVATION_SCHEMA,
    algorithm: 'sha256-chain/v1',
    ok: problems.length === 0,
    problems,
    recordId: record.id,
    deploymentId: record.deploymentId,
    environment: record.environment,
    artifact,
    observedAt,
    windowStart,
    windowEnd,
    metrics,
    incidents,
    health,
    thresholds,
  };
  const root = sha256(canonical(core));
  return {
    id: root,
    ...core,
    chain: { root },
  };
}

function observationCore(row) {
  return {
    schema: row.schema,
    algorithm: row.algorithm,
    ok: row.ok,
    problems: row.problems,
    recordId: row.recordId,
    deploymentId: row.deploymentId,
    environment: row.environment,
    artifact: row.artifact,
    observedAt: row.observedAt,
    windowStart: row.windowStart,
    windowEnd: row.windowEnd,
    metrics: row.metrics,
    incidents: row.incidents,
    health: row.health,
    thresholds: row.thresholds,
  };
}

export function recordDeliveryObservation(options) {
  const {
    target, recordId, artifactFile, errorRate, p95LatencyMs, availability,
    incidents = [], observedAt = null, windowStart = null, windowEnd = null, out = null,
  } = options;
  const problems = [];
  if (!recordId) problems.push('缺少部署记录 ID');
  const records = readDeliveryRecords(target);
  const record = findRecord(records, recordId);
  if (!record) problems.push('部署记录不存在或 ID 不唯一');
  let artifact = record?.artifact || null;
  if (record && artifactFile) {
    const abs = path.resolve(target, artifactFile);
    let buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      problems.push(`制品缺失: ${artifactFile}`);
    }
    if (buffer) {
      const rel = path.relative(path.resolve(target), abs);
      artifact = {
        path: (!rel || rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(abs) : rel).replace(/\\/g, '/'),
        sha256: sha256(buffer),
        bytes: buffer.length,
      };
      if (artifact.sha256 !== record.artifact?.sha256 || artifact.bytes !== record.artifact?.bytes) {
        problems.push('观察制品与部署记录不一致');
      }
    }
  }
  const config = loadDeliveryHealthConfig(target);
  problems.push(...config.problems);
  const metrics = {
    errorRate: metricValue(errorRate, 'error-rate', 0, 100, problems),
    p95LatencyMs: metricValue(p95LatencyMs, 'p95-latency-ms', 0, Number.MAX_SAFE_INTEGER, problems),
    availability: metricValue(availability, 'availability', 0, 100, problems),
  };
  const timestamp = observedAt || new Date().toISOString();
  if (!isIsoDateTime(timestamp)) problems.push(`observed-at 不是有效 ISO 时间: ${observedAt}`);
  if (windowStart && !isIsoDateTime(windowStart)) problems.push('window-start 不是有效 ISO 时间');
  if (windowEnd && !isIsoDateTime(windowEnd)) problems.push('window-end 不是有效 ISO 时间');
  if (windowStart && windowEnd && isIsoDateTime(windowStart) && isIsoDateTime(windowEnd)
    && Date.parse(windowEnd) < Date.parse(windowStart)) problems.push('window-end 早于 window-start');
  if (problems.length || !record) return { ok: false, problems, observation: null };

  const observation = buildObservation({
    record,
    artifact,
    metrics,
    incidents: [...new Set(incidents.filter(Boolean))].sort(),
    observedAt: timestamp,
    windowStart: windowStart || null,
    windowEnd: windowEnd || null,
    thresholds: config.thresholds,
  });
  const release = acquireLock(path.join(target, '.agents', 'delivery', 'observations.lock'), {
    label: 'delivery-observe',
    errorCode: 'DELIVERY_OBSERVATION_LOCKED',
  });
  try {
    const rows = readDeliveryObservations(target);
    const sameWindow = rows.find((row) => row.recordId === record.id && row.observedAt === observation.observedAt);
    if (sameWindow) {
      const same = sha256(canonical(observationCore(sameWindow))) === sha256(canonical(observationCore(observation)));
      if (same) return { ok: true, observation: sameWindow, idempotent: true, output: null };
      return { ok: false, problems: ['同一部署记录的同一 observed-at 已用于不同观察'], observation: sameWindow };
    }
    fs.mkdirSync(path.dirname(ledgerFile(target)), { recursive: true });
    fs.appendFileSync(ledgerFile(target), `${JSON.stringify(observation)}\n`, 'utf8');
    const output = out ? path.resolve(target, out) : path.join(target, '.agents', 'delivery', `${observation.id}.json`);
    writeAtomicSync(output, `${JSON.stringify(observation, null, 2)}\n`);
    return { ok: true, observation, idempotent: false, output };
  } finally {
    release();
  }
}

export function getDeliveryStatus(target, recordId) {
  const records = readDeliveryRecords(target);
  const record = findRecord(records, recordId);
  if (!record) return { ok: false, problems: ['部署记录不存在或 ID 不唯一'], status: null };
  const observations = readDeliveryObservations(target)
    .filter((row) => row.recordId === record.id)
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  const latest = observations.at(-1) || null;
  const health = latest?.health || 'insufficient-data';
  const incidents = [...new Set(observations.flatMap((row) => row.incidents || []))].sort();
  let rollbackRecommendation = null;
  if (health === 'failed') {
    const candidate = records
      .filter((item) => item.id !== record.id
        && item.ok === true
        && item.environment === record.environment
        && item.status === 'succeeded'
        && ['record', 'promote'].includes(item.action)
        && item.delivery?.root === record.delivery?.root
        && item.artifact?.sha256 === record.artifact?.sha256
        && Date.parse(item.recordedAt) < Date.parse(record.recordedAt))
      .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))[0] || null;
    if (candidate) {
      rollbackRecommendation = {
        advisory: true,
        targetId: candidate.id,
        reason: `部署 ${record.deploymentId} 运行观察失败，建议评估回滚到同证明、同制品的上一成功记录`,
        command: `flow-kit delivery rollback --proof <proof> --artifact <artifact> --env ${record.environment} --rollback-target ${candidate.id} --deployment-id <new-deployment-id> --reason <reason> --approval <approver>`,
      };
    }
  }
  return {
    ok: true,
    problems: [],
    status: {
      record,
      health,
      observationCount: observations.length,
      latestObservation: latest,
      incidents,
      rollbackRecommendation,
    },
  };
}

export function computeDeliveryMetrics(root, { days = 30, now = Date.now() } = {}) {
  const since = now - days * 86400000;
  const records = readDeliveryRecords(root);
  const observations = readDeliveryObservations(root);
  const production = records.filter((record) =>
    record.ok === true
    && record.environment === 'production'
    && ['record', 'promote'].includes(record.action)
    && Date.parse(record.recordedAt) >= since
    && Date.parse(record.recordedAt) <= now);
  const productionById = new Map(production.map((record) => [record.id, record]));
  const windowObservations = observations.filter((row) => {
    const ts = Date.parse(row.observedAt);
    return Number.isFinite(ts) && ts >= since && ts <= now;
  });
  const failedIds = new Set();
  const failureTimes = new Map();
  for (const record of production) {
    if (record.status === 'failed') {
      failedIds.add(record.id);
      failureTimes.set(record.id, Date.parse(record.recordedAt));
    }
  }
  for (const observation of windowObservations) {
    if (observation.health !== 'failed' || !productionById.has(observation.recordId)) continue;
    failedIds.add(observation.recordId);
    const ts = Date.parse(observation.observedAt);
    const previous = failureTimes.get(observation.recordId);
    if (!Number.isFinite(previous) || ts < previous) failureTimes.set(observation.recordId, ts);
  }
  const recoveryTimes = [];
  for (const [recordId, failedAt] of failureTimes) {
    const recoveredAt = windowObservations
      .filter((row) => row.recordId === recordId && row.health === 'healthy' && Date.parse(row.observedAt) >= failedAt)
      .map((row) => Date.parse(row.observedAt))
      .sort((a, b) => a - b)[0];
    const failedRecord = productionById.get(recordId);
    const rollbackAt = records
      .filter((record) => record.action === 'rollback'
        && record.environment === 'production'
        && record.delivery?.root === failedRecord?.delivery?.root
        && record.artifact?.sha256 === failedRecord?.artifact?.sha256
        && Date.parse(record.recordedAt) >= failedAt
        && Date.parse(record.recordedAt) <= now)
      .map((record) => Date.parse(record.recordedAt))
      .sort((a, b) => a - b)[0];
    const recovered = recoveredAt ?? rollbackAt;
    if (Number.isFinite(recovered)) recoveryTimes.push(Math.max(0, (recovered - failedAt) / 1000));
  }
  const total = production.length;
  const successful = production.filter((record) => record.status === 'succeeded').length;
  const failed = failedIds.size;
  return {
    source: total > 0 ? 'deployment-ledger' : 'proxy',
    hasProductionData: total > 0,
    totalProductionDeployments: total,
    successfulProductionDeployments: successful,
    failedProductionDeployments: failed,
    changeFailureRate: total > 0 ? Math.round((failed / total) * 1000) / 10 : null,
    mttrSeconds: recoveryTimes.length ? Math.round(recoveryTimes.reduce((a, b) => a + b, 0) / recoveryTimes.length) : null,
    deploymentsPerDay: total > 0 ? Math.round((successful / Math.max(1, days)) * 10) / 10 : null,
    observationCount: windowObservations.length,
  };
}
