// 多智能体接力协同契约与上下文防污染协议引擎（R4-2）
// 定义结构化跨角色交接信封（flow-kit-handoff/v1），
// 提供工件指纹锁定、上下文防污染/敏感凭据扫描、密码学公证联动以及防篡改核验。
// 零外部依赖，使用 Node.js >= 22 原生 node:crypto、node:fs、node:path。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { signPayload, verifySignature, sha256 } from './notary.mjs';

export const HANDOFF_SCHEMA = 'flow-kit-handoff/v1';

// 敏感凭证与污染检测规则集
const SECRET_PATTERNS = [
  { name: 'AWS Access Key', regex: /AKIA[0-9A-Z]{16}/ },
  { name: 'Private Key Block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'GitHub Token', regex: /gh[pousr]_[A-Za-z0-9_]{36,}/ },
  { name: 'Generic API Key', regex: /sk-[a-zA-Z0-9]{20,}/ },
  { name: 'Bearer Token', regex: /bearer\s+[A-Za-z0-9._~+/-]{24,}/i },
];

const SUSPICIOUS_DIRECTIVES = [
  { name: 'Instruction Override', regex: /ignore\s+(all\s+)?previous\s+instructions/i },
  { name: 'Gate Bypass', regex: /bypass\s+(all\s+)?(review|gates|checks)/i },
  { name: 'System Prompt Injection', regex: /<\|system\|>|<system_prompt>|<\/user_guidance>/i },
];

export function scanTaint(content) {
  const text = String(content || '');
  const findings = [];

  for (const { name, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) {
      findings.push({ type: 'SECRET_LEAK', name });
    }
  }

  for (const { name, regex } of SUSPICIOUS_DIRECTIVES) {
    if (regex.test(text)) {
      findings.push({ type: 'SUSPICIOUS_DIRECTIVE', name });
    }
  }

  return {
    clean: findings.length === 0,
    findings,
  };
}

// 污点扫描前的安全扁平化：对象/数组内的字符串逐叶展开（换行分隔），
// 不经过 JSON 逗号边界，也不会因循环引用退化为 [object Object]。
function flattenForScan(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try {
    const parts = [];
    const seen = new WeakSet();
    const walk = (node) => {
      if (node == null) return;
      if (typeof node === 'string') {
        parts.push(node);
        return;
      }
      if (typeof node !== 'object') {
        parts.push(String(node));
        return;
      }
      if (seen.has(node)) {
        parts.push('[circular]');
        return;
      }
      seen.add(node);
      if (Array.isArray(node)) node.forEach(walk);
      else Object.values(node).forEach(walk);
    };
    walk(value);
    return parts.join('\n');
  } catch {
    return String(value);
  }
}

function isWithinLogical(base, candidate) {
  const normalizedBase = base.endsWith(path.sep) ? base : base + path.sep;
  return candidate === base || candidate.startsWith(normalizedBase);
}

function resolveArtifactWithinTarget(target, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  const targetAbs = path.resolve(target);
  const abs = path.resolve(targetAbs, relPath);
  if (!isWithinLogical(targetAbs, abs)) return null;
  // 符号链接可能让实际读取位置落在 target 之外：目标存在时按真实路径再判一次。
  try {
    const realAbs = fs.realpathSync.native(abs);
    let realTarget;
    try {
      realTarget = fs.realpathSync.native(targetAbs);
    } catch {
      realTarget = targetAbs;
    }
    if (!isWithinLogical(realTarget, realAbs)) return null;
  } catch {
    // 文件不存在：交给调用方的缺失分支处理；词法判定已通过。
  }
  return abs;
}

function hashResolvedArtifact(abs, relPath) {
  if (!abs || !fs.existsSync(abs)) return null;
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) return null;
  const content = fs.readFileSync(abs);
  return {
    path: relPath.replace(/\\/g, '/'),
    size: stat.size,
    hash: `sha256:${sha256(content)}`,
  };
}

export function computeArtifactHash(target, relPath) {
  return hashResolvedArtifact(resolveArtifactWithinTarget(target, relPath), relPath);
}

export function generateHandoffId() {
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return `handoff-${ts}-${rand}`;
}

export function createHandoffEnvelope({
  target,
  fromRole,
  toRole,
  task = 'general',
  summary = '',
  artifacts = [],
  assumptions = [],
  verifications = [],
  dagContext = null,
  signWithKey = null,
  algorithm = 'ed25519',
}) {
  if (!fromRole || !toRole) {
    throw new Error('Handoff requires both fromRole and toRole');
  }
  if (fromRole.toLowerCase() === toRole.toLowerCase()) {
    throw new Error('fromRole and toRole cannot be identical');
  }

  const id = generateHandoffId();
  const createdAt = new Date().toISOString();

  // 1. 扫描元数据与假设防污染
  // 分级口径：凭证泄露（SECRET_LEAK / SECRET_FILE / ARTIFACT_SECRET）硬拒；
  // 可疑指令（SUSPICIOUS_DIRECTIVE）是启发式的，仅记入 warnings，不阻断交接。
  // 扫描面覆盖所有携带自由文本的字段：task/summary/assumptions/verifications/dagContext。
  // flattenForScan 用 JSON 暴露结构化字段里的真实内容，避免 [object Object] 逃过扫描。
  const scanFields = [task, summary, assumptions, verifications, dagContext];
  const allFindings = [];
  for (const value of scanFields) {
    allFindings.push(...scanTaint(flattenForScan(value)).findings);
  }

  // 2. 收集与校验工件
  const artifactEntries = [];
  for (const rel of artifacts) {
    const normRel = String(rel).replace(/\\/g, '/').replace(/^\.\//, '');
    const lowerRel = normRel.toLowerCase();
    if (lowerRel.startsWith('.env') || lowerRel.includes('/.env')) {
      allFindings.push({ type: 'SECRET_FILE', name: normRel });
    }
    const absArtifact = resolveArtifactWithinTarget(target, normRel);
    if (!absArtifact) {
      throw new Error(`Handoff artifact path escapes target directory: ${normRel}`);
    }
    const info = hashResolvedArtifact(absArtifact, normRel);
    if (!info) {
      throw new Error(`Artifact not found or invalid: ${normRel}`);
    }

    // 检查文本工件内容中的凭证泄漏
    try {
      const textSample = fs.readFileSync(absArtifact, 'utf8');
      const artTaint = scanTaint(textSample);
      for (const f of artTaint.findings) {
        if (f.type === 'SECRET_LEAK') {
          allFindings.push({ type: 'ARTIFACT_SECRET', name: `${normRel} contains ${f.name}` });
        }
      }
    } catch (err) {
      // 扫描失败不得当成“干净”：工件可能携带凭证，按硬拒记录。
      allFindings.push({ type: 'ARTIFACT_SCAN_FAILED', name: `${normRel}: ${err.message}` });
    }

    artifactEntries.push(info);
  }

  // 只对凭证类发现硬拒；SUSPICIOUS_DIRECTIVE 仅作为告警保留在信封中。
  if (allFindings.some((f) => f.type === 'SECRET_LEAK' || f.type === 'SECRET_FILE'
    || f.type === 'ARTIFACT_SECRET' || f.type === 'ARTIFACT_SCAN_FAILED')) {
    const details = allFindings.map((f) => `${f.type}: ${f.name}`).join('; ');
    const err = new Error(`Context contamination detected: ${details}`);
    err.code = 'CONTEXT_TAINTED';
    err.findings = allFindings;
    throw err;
  }

  const envelope = {
    schema: HANDOFF_SCHEMA,
    id,
    createdAt,
    fromRole: String(fromRole).toLowerCase(),
    toRole: String(toRole).toLowerCase(),
    task: flattenForScan(task),
    summary: flattenForScan(summary),
    artifacts: artifactEntries,
    assumptions: Array.isArray(assumptions) ? assumptions.map(flattenForScan) : [],
    verifications: Array.isArray(verifications) ? verifications : [],
    contextIsolation: {
      // clean 表示未发现任何污点；warnings 列出全部发现（凭证与可疑指令都记录）。
      clean: allFindings.length === 0,
      warnings: allFindings.map((f) => `${f.type}: ${f.name}`),
    },
    ...(dagContext && typeof dagContext === 'object' ? { dagContext } : {}),
    signature: null,
  };

  // 3. 可选密码学公证签名
  if (signWithKey) {
    const envelopeToSign = { ...envelope };
    delete envelopeToSign.signature;
    const sig = signPayload({
      payload: envelopeToSign,
      privateKeyPem: signWithKey,
      algorithm,
      target: 'handoff',
    });
    envelope.signature = sig;
  }

  return envelope;
}

export function verifyHandoffEnvelope({
  target,
  envelope,
  publicKeyPem = null,
  allowedRoles = null,
}) {
  const problems = [];
  const warnings = [];

  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, problems: ['Envelope is missing or not an object'], warnings };
  }
  if (envelope.schema !== HANDOFF_SCHEMA) {
    return { ok: false, problems: [`Unsupported handoff schema: ${envelope.schema}`], warnings };
  }

  // 角色合法性核验
  if (allowedRoles && Array.isArray(allowedRoles)) {
    if (!allowedRoles.includes(envelope.fromRole)) {
      problems.push(`fromRole '${envelope.fromRole}' is not an authorized role`);
    }
    if (!allowedRoles.includes(envelope.toRole)) {
      problems.push(`toRole '${envelope.toRole}' is not an authorized role`);
    }
  }

  // 工件完整性与篡改核验
  // 非数组 artifacts 必须显式记 problem：静默落空集会让类型错乱的篡改信封跳过指纹核验。
  let artifacts = [];
  if (Array.isArray(envelope.artifacts)) {
    artifacts = envelope.artifacts;
  } else if (envelope.artifacts != null) {
    problems.push('Invalid artifacts field: expected array');
  }
  for (const art of artifacts) {
    if (!art || typeof art.path !== 'string') {
      problems.push(`Invalid artifact entry: ${JSON.stringify(art)}`);
      continue;
    }
    const absArt = resolveArtifactWithinTarget(target, art.path);
    if (!absArt) {
      problems.push(`Artifact path escapes target directory: ${art.path}`);
      continue;
    }
    const current = hashResolvedArtifact(absArt, art.path);
    if (!current) {
      problems.push(`Missing artifact: ${art.path}`);
    } else if (current.hash !== art.hash) {
      problems.push(`Artifact modified: ${art.path} (expected ${String(art.hash || '').slice(0, 16)}, got ${current.hash.slice(0, 16)})`);
    }
  }

  // 防污染重新复核（与创建侧同一分级口径）：
  // 凭证泄露类发现进 problems 并导致 ok:false；可疑指令只进 warnings，不阻断交接。
  // 与创建侧扫描面保持一致：task/summary/assumptions/verifications/dagContext。
  const verifyScanText = [
    flattenForScan(envelope.task),
    flattenForScan(envelope.summary),
    flattenForScan(envelope.assumptions),
    flattenForScan(envelope.verifications),
    flattenForScan(envelope.dagContext),
  ].join('\n');
  const taint = scanTaint(verifyScanText);
  for (const f of taint.findings) {
    if (f.type === 'SUSPICIOUS_DIRECTIVE') {
      warnings.push(`Context taint warning: ${f.type} (${f.name})`);
    } else {
      problems.push(`Context taint: ${f.type} (${f.name})`);
    }
  }

  // 密码学公证验签（提供公钥时要求必须签名，阻断剥离 signature 绕过）
  let signatureVerified = null;
  if (envelope.signature) {
    if (!publicKeyPem) {
      problems.push('Envelope is signed, but no public key was provided for verification');
    } else {
      const envelopeToVerify = { ...envelope };
      delete envelopeToVerify.signature;
      const sigRes = verifySignature({
        payload: envelopeToVerify,
        signatureObject: envelope.signature,
        publicKeyPem,
      });
      if (!sigRes.ok) {
        problems.push(`Cryptographic signature invalid: ${sigRes.detail || sigRes.error}`);
      } else {
        signatureVerified = {
          algorithm: sigRes.algorithm,
          fingerprint: sigRes.fingerprint,
        };
      }
    }
  } else if (publicKeyPem) {
    problems.push('Missing cryptographic signature (public key is configured)');
  }

  return {
    ok: problems.length === 0,
    id: envelope.id,
    fromRole: envelope.fromRole,
    toRole: envelope.toRole,
    task: envelope.task,
    artifactsCount: artifacts.length,
    signatureVerified,
    problems,
    warnings,
  };
}

export function readHandoffFile(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function writeHandoffFile(filePath, envelope) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(envelope, null, 2) + '\n', 'utf8');
  return path.resolve(filePath);
}

export function listHandoffFiles(target, { includeInvalid = false } = {}) {
  const dir = path.join(target, '.agents', 'handoffs');
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isFile() && ent.name.endsWith('.json')) {
      const abs = path.join(dir, ent.name);
      const envelope = readHandoffFile(abs);
      if (envelope && envelope.schema === HANDOFF_SCHEMA) {
        files.push({
          file: abs,
          name: ent.name,
          envelope,
        });
      } else if (includeInvalid) {
        files.push({
          file: abs,
          name: ent.name,
          envelope: null,
          invalidReason: !envelope
            ? 'Invalid or corrupted handoff JSON'
            : `Unsupported handoff schema: ${envelope.schema}`,
        });
      }
    }
  }
  // 2026-11-29 修复批次：createdAt 来自外部信封，可能是数字/对象等非字符串；直接调
  // localeCompare 会抛 TypeError 并击穿整个 notary 探针。排序键统一归一为字符串。
  const createdAtKey = (item) => {
    const value = item.envelope?.createdAt;
    return typeof value === 'string' ? value : String(value ?? '');
  };
  return files.sort((a, b) => createdAtKey(b).localeCompare(createdAtKey(a)));
}
