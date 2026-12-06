import fs from 'node:fs';
import path from 'node:path';
import { canonical, sha256 } from './notary.mjs';
import { DELIVERY_ATTEST_SCHEMA, verifyDeliveryProofIntegrity } from './delivery-attest.mjs';
import { writeAtomicSync } from './atomic.mjs';
import { acquireLock } from './lock.mjs';

export const DELIVERY_RECORD_SCHEMA = 'flow-kit-delivery-record/v1';
export const DELIVERY_ENVIRONMENTS = Object.freeze(['test', 'staging', 'production']);
export const DELIVERY_RECORD_STATUSES = Object.freeze(['succeeded', 'failed', 'rolled-back']);
export const DELIVERY_LEDGER_REL = '.agents/delivery/deployments.jsonl';

const PROMOTION_PATHS = Object.freeze({ test: 'staging', staging: 'production' });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function ledgerFile(target) {
  return path.join(target, DELIVERY_LEDGER_REL);
}

export function readDeliveryRecords(target) {
  const file = ledgerFile(target);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const records = [];
  const lines = text.split(/\r?\n/).map((line, index) => ({ line, index })).filter((item) => item.line.trim());
  for (const { line, index } of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      const err = new Error(`部署记录台账损坏: ${file}:${index + 1}`);
      err.code = 'DELIVERY_LEDGER_CORRUPT';
      throw err;
    }
    if (record?.schema !== DELIVERY_RECORD_SCHEMA || typeof record.id !== 'string') {
      const err = new Error(`部署记录台账条目无效: ${file}:${index + 1}`);
      err.code = 'DELIVERY_LEDGER_CORRUPT';
      throw err;
    }
    records.push(record);
  }
  return records;
}

function appendDeliveryRecord(target, record) {
  const file = ledgerFile(target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

export function loadDeliveryProof(target, proofPath) {
  const proof = readJson(path.resolve(target, proofPath));
  const problems = proof ? verifyDeliveryProofIntegrity(proof) : ['交付证明无效或 schema 不受支持'];
  return { proof, problems };
}

function artifactRel(target, file) {
  const abs = path.resolve(target, file);
  const rel = path.relative(path.resolve(target), abs);
  return (!rel || rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(abs) : rel).replace(/\\/g, '/');
}

export function resolveRecordArtifact(target, proof, artifactFile) {
  const problems = [];
  if (artifactFile) {
    const abs = path.resolve(target, artifactFile);
    let buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      return { artifact: null, problems: [`制品缺失: ${artifactFile}`] };
    }
    const artifact = { path: artifactRel(target, artifactFile), sha256: sha256(buffer), bytes: buffer.length };
    const matched = proof.artifacts.some((item) =>
      item?.path === artifact.path && item?.sha256 === artifact.sha256 && item?.bytes === artifact.bytes);
    if (!matched) problems.push(`制品与交付证明不匹配: ${artifact.path}`);
    return { artifact, problems };
  }
  if (proof.artifacts.length === 1) return { artifact: proof.artifacts[0], problems };
  if (proof.artifacts.length > 1) problems.push('交付证明包含多个制品，请用 --artifact 指定');
  return { artifact: null, problems };
}

function buildRecord({
  action, proof, artifact, environment, status, deploymentId, actor, approval, reason,
  previous = null, rollbackTarget = null, recordedAt = null,
}) {
  const problems = [];
  if (!DELIVERY_ENVIRONMENTS.includes(environment)) problems.push(`非法环境: ${environment}`);
  if (!deploymentId) problems.push('缺少 deployment-id');
  if (!artifact) problems.push('部署记录必须绑定一个制品摘要');
  if (action === 'record' && !['succeeded', 'failed'].includes(status)) problems.push(`record 状态非法: ${status}`);
  if (action === 'promote' && status !== 'succeeded') problems.push('promote 状态必须为 succeeded');
  if (action === 'rollback' && status !== 'rolled-back') problems.push('rollback 状态必须为 rolled-back');
  if (environment === 'production' && !approval) problems.push('production 记录必须提供审批人 --approval');
  if (action === 'rollback' && !reason) problems.push('rollback 必须提供原因 --reason');
  if (action === 'promote' && !previous) problems.push('promote 缺少上一环境成功记录');
  if (action === 'rollback' && !rollbackTarget) problems.push('rollback 缺少目标记录');
  const timestamp = recordedAt || new Date().toISOString();
  if (Number.isNaN(Date.parse(timestamp))) problems.push(`recorded-at 不是有效时间: ${recordedAt}`);

  const delivery = { root: proof.chain.root, digest: sha256(canonical(proof)) };
  const approvalInfo = {
    required: environment === 'production',
    approvedBy: approval || null,
    approvedAt: approval ? timestamp : null,
  };
  const previousInfo = previous ? {
    id: previous.id,
    root: previous.chain.root,
    environment: previous.environment,
    artifactSha256: previous.artifact?.sha256 || null,
  } : null;
  const rollbackInfo = action === 'rollback' && rollbackTarget ? {
    targetId: rollbackTarget.id,
    targetRoot: rollbackTarget.chain.root,
  } : null;
  const core = {
    action,
    environment,
    status,
    deploymentId,
    actor: actor || null,
    reason: reason || null,
    recordedAt: timestamp,
    delivery,
    artifact,
    approval: approvalInfo,
    previous: previousInfo,
    rollback: rollbackInfo,
  };
  const root = sha256(canonical(core));
  return {
    schema: DELIVERY_RECORD_SCHEMA,
    algorithm: 'sha256-chain/v1',
    ok: problems.length === 0,
    problems,
    id: root,
    ...core,
    chain: { root },
  };
}

function idempotencyCore(record) {
  return {
    action: record.action,
    environment: record.environment,
    status: record.status,
    deploymentId: record.deploymentId,
    actor: record.actor || null,
    reason: record.reason || null,
    delivery: record.delivery,
    artifact: record.artifact,
    approval: { required: record.approval?.required === true, approvedBy: record.approval?.approvedBy || null },
    previous: record.previous || null,
    rollback: record.rollback || null,
  };
}

export function commitDeliveryRecord({ target, record, out = null }) {
  if (!record.ok) return { ok: false, problems: record.problems, record };
  const release = acquireLock(path.join(target, '.agents', 'delivery', 'deployments.lock'), {
    label: 'delivery-record',
    errorCode: 'DELIVERY_LEDGER_LOCKED',
  });
  try {
    const records = readDeliveryRecords(target);
    const sameDeployment = records.find((item) =>
      item.action === record.action
      && item.environment === record.environment
      && item.deploymentId === record.deploymentId);
    if (sameDeployment) {
      const same = sha256(canonical(idempotencyCore(sameDeployment))) === sha256(canonical(idempotencyCore(record)));
      if (same) return { ok: true, record: sameDeployment, idempotent: true, output: null };
      return { ok: false, problems: ['deployment-id 已用于不同记录'], record: sameDeployment };
    }
    appendDeliveryRecord(target, record);
    const output = out ? path.resolve(target, out) : path.join(target, '.agents', 'delivery', `${record.id}.json`);
    writeAtomicSync(output, `${JSON.stringify(record, null, 2)}\n`);
    return { ok: true, record, idempotent: false, output };
  } finally {
    release();
  }
}

function proofAndArtifact(target, proofPath, artifactFile) {
  const loaded = loadDeliveryProof(target, proofPath);
  if (loaded.problems.length || !loaded.proof) return { ...loaded, artifact: null };
  const artifact = resolveRecordArtifact(target, loaded.proof, artifactFile);
  return { proof: loaded.proof, artifact: artifact.artifact, problems: [...loaded.problems, ...artifact.problems] };
}

export function recordDelivery(options) {
  const { target, proofPath, artifactFile, environment, status, deploymentId, actor, approval, reason, recordedAt, out } = options;
  const resolved = proofAndArtifact(target, proofPath, artifactFile);
  if (resolved.problems.length) return { ok: false, problems: resolved.problems, record: null };
  const record = buildRecord({
    action: 'record', proof: resolved.proof, artifact: resolved.artifact, environment, status,
    deploymentId, actor, approval, reason, recordedAt,
  });
  return commitDeliveryRecord({ target, record, out });
}

export function promoteDelivery(options) {
  const { target, proofPath, artifactFile, from, to, deploymentId, actor, approval, reason, recordedAt, out } = options;
  const problems = [];
  if (PROMOTION_PATHS[from] !== to) problems.push(`非法晋升路径: ${from} -> ${to}`);
  const resolved = proofAndArtifact(target, proofPath, artifactFile);
  problems.push(...resolved.problems);
  if (!resolved.artifact) problems.push('promote 必须绑定一个制品摘要');
  let previous = null;
  if (!problems.length) {
    previous = readDeliveryRecords(target)
      .filter((item) => item.ok === true
        && item.status === 'succeeded'
        && ['record', 'promote'].includes(item.action)
        && item.environment === from
        && item.delivery?.root === resolved.proof.chain.root
        && item.artifact?.sha256 === resolved.artifact.sha256)
      .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))[0] || null;
    if (!previous) problems.push(`未找到 ${from} 环境同交付证明、同制品摘要的成功记录`);
  }
  if (problems.length) return { ok: false, problems, record: null };
  const record = buildRecord({
    action: 'promote', proof: resolved.proof, artifact: resolved.artifact, environment: to, status: 'succeeded',
    deploymentId, actor, approval, reason, previous, recordedAt,
  });
  return commitDeliveryRecord({ target, record, out });
}

export function rollbackDelivery(options) {
  const { target, proofPath, artifactFile, environment, targetId, deploymentId, actor, approval, reason, recordedAt, out } = options;
  const resolved = proofAndArtifact(target, proofPath, artifactFile);
  const problems = [...resolved.problems];
  if (!targetId) problems.push('rollback 缺少目标记录 --target');
  if (!resolved.artifact) problems.push('rollback 必须绑定一个制品摘要');
  let rollbackTarget = null;
  if (!problems.length) {
    const matches = readDeliveryRecords(target).filter((item) => item.id === targetId || item.id.startsWith(targetId));
    if (matches.length !== 1) problems.push(matches.length ? 'rollback 目标记录不唯一' : 'rollback 目标记录不存在');
    else {
      rollbackTarget = matches[0];
      if (rollbackTarget.environment !== environment) problems.push('rollback 目标记录环境不一致');
      if (rollbackTarget.status !== 'succeeded') problems.push('rollback 目标必须是成功记录');
      if (rollbackTarget.delivery?.root !== resolved.proof.chain.root) problems.push('rollback 目标交付证明不一致');
      if (rollbackTarget.artifact?.sha256 !== resolved.artifact.sha256) problems.push('rollback 目标制品摘要不一致');
    }
  }
  if (problems.length) return { ok: false, problems, record: null };
  const record = buildRecord({
    action: 'rollback', proof: resolved.proof, artifact: resolved.artifact, environment, status: 'rolled-back',
    deploymentId, actor, approval, reason, rollbackTarget, recordedAt,
  });
  return commitDeliveryRecord({ target, record, out });
}
