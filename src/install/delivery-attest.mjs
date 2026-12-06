import fs from 'node:fs';
import path from 'node:path';
import { canonical, sha256 } from './notary.mjs';
import { EVIDENCE_VERSION, verifyEvidenceBundle } from './evidence.mjs';
import { ATTEST_SCHEMA } from './attest.mjs';

export const DELIVERY_ATTEST_SCHEMA = 'flow-kit-delivery-attest/v1';
const PLATFORMS = new Set(['local', 'github', 'azure', 'gitlab']);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function artifactRel(target, file) {
  const abs = path.resolve(target, file);
  const rel = path.relative(path.resolve(target), abs);
  return (!rel || rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(abs) : rel).replace(/\\/g, '/');
}

function collectArtifacts(target, files, problems) {
  const artifacts = [];
  const names = new Set();
  for (const file of files || []) {
    const abs = path.resolve(target, file);
    let buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      problems.push(`制品缺失: ${file}`);
      continue;
    }
    const rel = artifactRel(target, file);
    if (names.has(rel)) {
      problems.push(`制品路径重复: ${rel}`);
      continue;
    }
    names.add(rel);
    artifacts.push({ path: rel, sha256: sha256(buffer), bytes: buffer.length });
  }
  return artifacts;
}

function installationInfo(target, file, problems) {
  if (!file) return null;
  const proof = readJson(path.resolve(target, file));
  if (!proof || proof.schema !== ATTEST_SCHEMA) {
    problems.push(`安装证明无效: ${file}`);
    return null;
  }
  if (proof.ok !== true) problems.push(`安装证明未通过: ${file}`);
  return {
    schema: proof.schema,
    root: proof.chain?.root || null,
    digest: sha256(canonical(proof)),
    ok: proof.ok === true,
  };
}

export function buildDeliveryAttestation({
  target = process.cwd(),
  evidenceDir,
  artifacts = [],
  installAttestation = null,
  subject = {},
} = {}) {
  const problems = [];
  const resolvedEvidenceDir = path.resolve(target, evidenceDir);
  let evidence = null;
  try {
    const result = verifyEvidenceBundle(resolvedEvidenceDir);
    if (!result.ok) problems.push(...result.failures.map((rel) => `证据不一致: ${rel}`));
    evidence = {
      version: EVIDENCE_VERSION,
      digest: result.manifest.digest,
      manifestDigest: sha256(canonical(result.manifest)),
      artifacts: result.manifest.artifacts.length,
    };
  } catch (error) {
    problems.push(error.message);
  }

  const manifestSubject = evidence ? readJson(path.join(resolvedEvidenceDir, 'evidence.json'))?.subject || {} : {};
  const normalizedSubject = {
    platform: PLATFORMS.has(subject.platform) ? subject.platform : (manifestSubject.platform || 'local'),
    ref: subject.ref ?? manifestSubject.ref ?? null,
    commit: subject.commit ?? manifestSubject.commit ?? null,
    runId: subject.runId ?? manifestSubject.runId ?? null,
    event: subject.event ?? manifestSubject.event ?? null,
  };
  const artifactInfos = collectArtifacts(target, artifacts, problems);
  const installation = installationInfo(target, installAttestation, problems);
  const steps = {
    subject: sha256(canonical(normalizedSubject)),
    evidence: evidence ? sha256(canonical(evidence)) : null,
    artifacts: sha256(canonical(artifactInfos)),
    installation: installation ? sha256(canonical(installation)) : null,
  };
  const root = sha256(canonical(steps));
  return {
    schema: DELIVERY_ATTEST_SCHEMA,
    algorithm: 'sha256-chain/v1',
    ok: problems.length === 0,
    problems,
    subject: normalizedSubject,
    evidence,
    artifacts: artifactInfos,
    installation,
    chain: { ...steps, root },
  };
}

export function verifyDeliveryProofIntegrity(proof) {
  const problems = [];
  if (!proof || proof.schema !== DELIVERY_ATTEST_SCHEMA) return ['交付证明无效或 schema 不受支持'];
  if (proof.ok !== true) problems.push('交付证明自身未通过');
  if (!/^[0-9a-f]{64}$/.test(proof.chain?.root || '')) problems.push('交付证明缺少有效 root');
  if (!Array.isArray(proof.artifacts)) problems.push('交付证明缺少 artifacts 数组');
  if (problems.length) return problems;
  const steps = {
    subject: sha256(canonical(proof.subject)),
    evidence: proof.evidence ? sha256(canonical(proof.evidence)) : null,
    artifacts: sha256(canonical(proof.artifacts)),
    installation: proof.installation ? sha256(canonical(proof.installation)) : null,
  };
  for (const [key, value] of Object.entries(steps)) {
    if (proof.chain?.[key] !== value) problems.push(`交付证明链校验失败: ${key}`);
  }
  if (proof.chain?.root !== sha256(canonical(steps))) problems.push('交付证明 root 校验失败');
  return problems;
}

export function verifyDeliveryAttestation({
  target = process.cwd(),
  proofPath,
  evidenceDir,
  artifacts = [],
  installAttestation = null,
} = {}) {
  const proof = readJson(path.resolve(target, proofPath));
  if (!proof || proof.schema !== DELIVERY_ATTEST_SCHEMA) {
    return { ok: false, problems: ['交付证明无效或 schema 不受支持'], proof: null, expected: null };
  }
  const expected = buildDeliveryAttestation({
    target,
    evidenceDir: path.resolve(target, evidenceDir),
    artifacts,
    installAttestation,
    subject: proof.subject || {},
  });
  const problems = [...expected.problems];
  if (proof.ok !== true) problems.push('交付证明自身未通过');
  if (sha256(canonical(proof)) !== sha256(canonical(expected))) problems.push('交付证明与当前证据/制品不一致');
  return { ok: problems.length === 0, problems, proof, expected };
}

export function writeDeliveryAttestation(file, proof) {
  const out = path.resolve(file);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  return out;
}
