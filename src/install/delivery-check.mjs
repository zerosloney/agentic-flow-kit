import { readDeliveryRecords } from './delivery-record.mjs';
import { getDeliveryStatus } from './delivery-observe.mjs';

export const DELIVERY_CHECK_SCHEMA = 'flow-kit-delivery-check/v1';
const DECISIONS = new Set(['warn', 'fail']);
const SHA256_RE = /^[0-9a-f]{64}$/;

function badArgs(message) {
  const error = new Error(message);
  error.code = 'BAD_ARGS';
  throw error;
}

function normalizePolicyInput({ onDegraded = 'warn', onInsufficientData = null, maxAgeSeconds = null } = {}) {
  if (!DECISIONS.has(onDegraded)) badArgs('--on-degraded 必须是 warn 或 fail');
  if (onInsufficientData !== null && !DECISIONS.has(onInsufficientData)) {
    badArgs('--on-insufficient-data 必须是 warn 或 fail');
  }
  if (maxAgeSeconds !== null && (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds <= 0)) {
    badArgs('--max-age-seconds 必须是正整数');
  }
  return { onDegraded, onInsufficientData, maxAgeSeconds };
}

function resolvePolicy(environment, policy) {
  return {
    onDegraded: policy.onDegraded,
    onInsufficientData: policy.onInsufficientData
      ?? (environment === 'production' ? 'fail' : 'warn'),
    maxAgeSeconds: policy.maxAgeSeconds,
  };
}

function recordSummary(record) {
  return {
    id: record.id,
    deploymentId: record.deploymentId,
    environment: record.environment,
    deliveryRoot: record.delivery.root,
    artifactSha256: record.artifact.sha256,
  };
}

function observationSummary(status) {
  const latest = status.latestObservation;
  if (!latest) return null;
  return {
    count: status.observationCount,
    latestId: latest.id,
    observedAt: latest.observedAt,
    incidents: status.incidents,
  };
}

function baseResult({ policy, record = null, health = null, observation = null, rollbackRecommendation = null, reasons = [], problems = [] }) {
  const decision = problems.length ? 'fail' : 'pass';
  return {
    schema: DELIVERY_CHECK_SCHEMA,
    ok: decision !== 'fail',
    decision,
    health,
    record,
    observation,
    policy,
    rollbackRecommendation,
    reasons,
    problems,
  };
}

export function buildDeliveryCheckError(error, options = {}) {
  let policy;
  try {
    policy = normalizePolicyInput(options);
  } catch {
    policy = { onDegraded: 'warn', onInsufficientData: null, maxAgeSeconds: null };
  }
  return baseResult({
    policy,
    problems: [error?.message || String(error)],
  });
}

export function checkDelivery(options) {
  const {
    target,
    recordId,
    onDegraded = 'warn',
    onInsufficientData = null,
    maxAgeSeconds = null,
    now = Date.now(),
  } = options;
  const policyInput = normalizePolicyInput({ onDegraded, onInsufficientData, maxAgeSeconds });
  if (!recordId || typeof recordId !== 'string') badArgs('delivery check 需要 --record <record-id>');
  if (!Number.isFinite(now)) badArgs('now 必须是有限时间戳');

  const records = readDeliveryRecords(target);
  const matches = records.filter((record) => record.id === recordId || record.id.startsWith(recordId));
  if (matches.length !== 1) {
    const error = new Error(matches.length ? '部署记录 ID 不唯一' : '部署记录不存在');
    error.code = 'DELIVERY_RECORD_NOT_FOUND';
    error.reason = matches.length ? 'ambiguous' : 'not-found';
    throw error;
  }
  const record = matches[0];
  if (record.ok !== true || !SHA256_RE.test(record.delivery?.root || '') || !SHA256_RE.test(record.artifact?.sha256 || '')) {
    const error = new Error('部署记录缺少有效证明链或制品摘要');
    error.code = 'DELIVERY_LEDGER_CORRUPT';
    throw error;
  }

  const statusResult = getDeliveryStatus(target, record.id);
  if (!statusResult.ok) {
    const error = new Error(statusResult.problems.join('; '));
    error.code = 'DELIVERY_RECORD_NOT_FOUND';
    throw error;
  }
  const status = statusResult.status;
  const policy = resolvePolicy(record.environment, policyInput);
  const latest = status.latestObservation;
  const stale = latest !== null
    && policy.maxAgeSeconds !== null
    && now - Date.parse(latest.observedAt) > policy.maxAgeSeconds * 1000;

  const reasons = [];
  let decision = 'pass';
  if (status.health === 'degraded') {
    reasons.push('health-degraded');
    decision = policy.onDegraded;
  } else if (status.health === 'failed') {
    reasons.push('health-failed');
    decision = 'fail';
  } else if (status.health === 'insufficient-data') {
    reasons.push('insufficient-data');
    decision = policy.onInsufficientData;
  }
  if (stale) {
    reasons.push('stale-observation');
    decision = 'fail';
  }

  return {
    schema: DELIVERY_CHECK_SCHEMA,
    ok: decision !== 'fail',
    decision,
    health: status.health,
    record: recordSummary(record),
    observation: observationSummary(status),
    policy,
    rollbackRecommendation: status.rollbackRecommendation,
    reasons,
    problems: [],
  };
}
