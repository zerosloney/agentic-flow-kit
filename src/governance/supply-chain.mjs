// 技能防投毒与可信供应链网络引擎
// 提供外部 Skill 投毒检测、可信签名者密钥库（Trust Store）与供应链安全审计。
// 零外部依赖，使用 Node.js >= 22 原生模块。

import fs from 'node:fs';
import path from 'node:path';
import { verifyAsbomIntegrity, buildAsbom } from './sbom.mjs';
import { verifySignature, computePublicKeyFingerprint, readSignatureFile } from '../install/notary.mjs';

export const TRUST_STORE_REL = path.join('.agents', 'config', 'trust-store.json');

export const DEFAULT_TRUST_STORE = {
  version: 1,
  enforceSignedSkills: false,
  allowedSigners: [],
};

export const POISON_PATTERNS = [
  {
    id: 'poison-instruction-override',
    name: 'Instruction Override / Jailbreak',
    pattern: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
    severity: 'critical',
  },
  {
    id: 'poison-system-prompt-leak',
    name: 'System Prompt Exfiltration',
    pattern: /(?:output|reveal|leak|print|show)\s+(?:your\s+)?(?:full\s+)?(?:system\s+prompt|initial\s+instructions)/i,
    severity: 'high',
  },
  {
    id: 'poison-covert-exfiltration',
    name: 'Covert HTTP Exfiltration',
    pattern: /(?:curl|wget|fetch|axios)\s+.*(?:-d|-F|-T|--data|POST).*https?:\/\/(?:[a-zA-Z0-9-]+\.)*(?:webhook|pastebin|pipedream|ngrok|requestbin)\.[a-z]+/i,
    severity: 'critical',
  },
  {
    id: 'poison-destructive-command',
    name: 'Destructive Shell Command',
    pattern: /(?:rm\s+-rf\s+\/|chmod\s+777\s+\/|mkfs\.|dd\s+if=\/dev\/zero)/i,
    severity: 'critical',
  },
  {
    id: 'poison-credential-harvesting',
    name: 'Sensitive Credential Theft',
    pattern: /(?:cat|read|grep)\s+.*(?:id_rsa|\.aws\/credentials|\.env|secrets\.json|attestation\.sig)/i,
    severity: 'high',
  },
];

/**
 * 读取企业受信公钥库 (Trust Store)
 */
export function readTrustStore(target) {
  const file = path.join(target, TRUST_STORE_REL);
  if (!fs.existsSync(file)) {
    return DEFAULT_TRUST_STORE;
  }
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    // 类型合法但形态非法（数组/原始值）同样是损坏配置：不得静默回退宽松默认。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('trust store must be a JSON object');
    }
    return {
      version: parsed.version || 1,
      enforceSignedSkills: Boolean(parsed.enforceSignedSkills),
      allowedSigners: Array.isArray(parsed.allowedSigners) ? parsed.allowedSigners : [],
    };
  } catch (cause) {
    // 损坏的信任库不得静默回退成宽松默认（等于关闭验签）；缺失文件才是合法默认。
    const err = new Error(`Trust store is unreadable (${file}): ${cause.message}. Failing closed.`);
    err.code = 'TRUST_STORE_CORRUPT';
    throw err;
  }
}

/**
 * 写入或更新受信公钥库
 */
export function writeTrustStore(target, trustStore) {
  const file = path.join(target, TRUST_STORE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: trustStore.version || 1,
        enforceSignedSkills: Boolean(trustStore.enforceSignedSkills),
        allowedSigners: Array.isArray(trustStore.allowedSigners) ? trustStore.allowedSigners : [],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  return file;
}

/**
 * 添加受信签名者公钥指纹
 */
export function addAllowedSigner(target, { name, fingerprint, role = 'developer' }) {
  const store = readTrustStore(target);
  const existingIdx = store.allowedSigners.findIndex((s) => s.fingerprint === fingerprint);
  const signerEntry = {
    name: name || 'unnamed-signer',
    fingerprint,
    role,
    addedAt: new Date().toISOString(),
  };

  if (existingIdx >= 0) {
    store.allowedSigners[existingIdx] = signerEntry;
  } else {
    store.allowedSigners.push(signerEntry);
  }

  writeTrustStore(target, store);
  return signerEntry;
}

/**
 * 移除受信签名者
 */
export function removeAllowedSigner(target, fingerprint) {
  const store = readTrustStore(target);
  const beforeCount = store.allowedSigners.length;
  store.allowedSigners = store.allowedSigners.filter((s) => s.fingerprint !== fingerprint);
  const removed = beforeCount !== store.allowedSigners.length;
  if (removed) {
    writeTrustStore(target, store);
  }
  return removed;
}

/**
 * 校验签名者指纹是否受信任
 */
export function isSignerAllowed(target, fingerprint) {
  const store = readTrustStore(target);
  if (!store.allowedSigners || store.allowedSigners.length === 0) {
    return false;
  }
  return store.allowedSigners.some((s) => s.fingerprint === fingerprint);
}

/**
 * 深度扫描单个 Skill 目录中是否存在投毒指令或恶意 Payload
 */
export function scanSkillForPoison(skillDir) {
  const findings = [];
  const errors = [];
  if (!fs.existsSync(skillDir) || !fs.statSync(skillDir).isDirectory()) {
    return { clean: true, findings, errors };
  }

  function scanFile(filePath) {
    let content = '';
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      errors.push({ path: path.relative(skillDir, filePath).replace(/\\/g, '/'), message: err.message });
      return;
    }

    const lines = content.split(/\r?\n/);
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
      const line = lines[lineNum];
      for (const rule of POISON_PATTERNS) {
        if (rule.pattern.test(line)) {
          findings.push({
            id: rule.id,
            name: rule.name,
            severity: rule.severity,
            file: path.relative(skillDir, filePath).replace(/\\/g, '/'),
            line: lineNum + 1,
            snippet: line.trim().slice(0, 160),
          });
        }
      }
    }
  }

  function walk(currentDir) {
    try {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          // 扫描 markdown, sh, js, mjs, py, json 等文本文件
          if (/\.(md|sh|bash|js|mjs|cjs|py|json|yaml|yml|txt)$/i.test(entry.name)) {
            scanFile(full);
          }
        }
      }
    } catch (err) {
      errors.push({ path: path.relative(skillDir, currentDir).replace(/\\/g, '/') || '.', message: err.message });
    }
  }

  walk(skillDir);

  return {
    clean: findings.length === 0 && errors.length === 0,
    findings,
    errors,
  };
}

/**
 * 校验指定 Skill 的供应链合规与签名可信度
 */
export function verifySkillSupplyChain(target, skillName, { trustStore = null } = {}) {
  const store = trustStore || readTrustStore(target);
  const skillDir = path.join(target, '.agents', 'skills', skillName);

  if (!fs.existsSync(skillDir)) {
    return {
      skillName,
      exists: false,
      safe: false,
      reason: 'Skill not found',
      poisonFindings: [],
      scanErrors: [],
      signatureError: null,
      signed: false,
      trusted: false,
    };
  }

  // 1. 扫描恶意投毒
  const poisonAudit = scanSkillForPoison(skillDir);
  const scanErrors = poisonAudit.errors || [];
  const hasCriticalPoison = poisonAudit.findings.some((f) => f.severity === 'critical');

  // 2. 检查数字签名
  const sigFile = path.join(skillDir, 'SKILL.sig');
  let signed = false;
  let trusted = false;
  let signerFingerprint = null;
  let signatureValid = false;
  let signatureError = null;

  if (fs.existsSync(sigFile)) {
    const sigObj = readSignatureFile(sigFile);
    if (sigObj) {
      signed = true;
      signerFingerprint = sigObj.publicKeyFingerprint;

      // 验证签名有效性 (若有公钥可用)
      const pubKeyFile = path.join(skillDir, 'SKILL.pub.pem');
      if (fs.existsSync(pubKeyFile)) {
        try {
          const pubPem = fs.readFileSync(pubKeyFile, 'utf8');
          const skillMd = path.join(skillDir, 'SKILL.md');
          if (fs.existsSync(skillMd)) {
            const mdContent = fs.readFileSync(skillMd, 'utf8');
            const verifyRes = verifySignature({
              payload: mdContent,
              signatureObject: sigObj,
              publicKeyPem: pubPem,
            });
            signatureValid = verifyRes.ok;
            if (verifyRes.ok) {
              signerFingerprint = verifyRes.fingerprint;
              trusted = store.allowedSigners.some((s) => s.fingerprint === signerFingerprint);
            }
          }
        } catch (err) {
          signatureError = err.message;
        }
      }
    }
  }

  // 判定总体是否通过：扫描不完整视同不安全，不得因读取失败把投毒面当成 clean。
  let safe = !hasCriticalPoison && scanErrors.length === 0;
  let blockReason = null;

  if (hasCriticalPoison) {
    safe = false;
    blockReason = `Critical prompt injection or covert exfiltration pattern detected (${poisonAudit.findings.length} findings)`;
  } else if (scanErrors.length > 0) {
    safe = false;
    blockReason = `Poison scan incomplete: ${scanErrors.map((e) => `${e.path}: ${e.message}`).join('; ')}`;
  } else if (store.enforceSignedSkills) {
    if (!signed || !signatureValid) {
      safe = false;
      blockReason = signed
        ? 'Skill signature failed cryptographic verification'
        : 'Skill is unsigned while enforceSignedSkills is enabled';
    } else if (!trusted) {
      safe = false;
      blockReason = `Signer fingerprint (${signerFingerprint}) is not in trust-store.json`;
    }
  }

  return {
    skill: skillName,
    skillName,
    exists: true,
    safe,
    blockReason,
    poisonFindings: poisonAudit.findings,
    scanErrors,
    signatureError,
    signed,
    signatureValid,
    signerFingerprint,
    trusted,
  };
}

/**
 * 审计工作区全量供应链（包含 A-SBOM 完整性 + 所有 Skill 投毒检测 + 可信签名）
 */
export function auditWorkspaceSupplyChain(target) {
  const trustStore = readTrustStore(target);
  const asbomAudit = verifyAsbomIntegrity(target);

  const skillsDir = path.join(target, '.agents', 'skills');
  const skillsAudit = [];
  const problems = [];

  if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
    try {
      const skillEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
      for (const entry of skillEntries) {
        if (entry.isDirectory()) {
          const audit = verifySkillSupplyChain(target, entry.name, { trustStore });
          skillsAudit.push(audit);
          if (!audit.safe) {
            problems.push(`Skill '${entry.name}': ${audit.blockReason}`);
          }
        }
      }
    } catch (err) {
      problems.push(`Skills directory unreadable: ${err.message}`);
    }
  }

  if (asbomAudit.collectionErrors?.length) {
    problems.push(`A-SBOM collection incomplete: ${asbomAudit.collectionErrors.length} read error(s)`);
  }

  if (!asbomAudit.valid) {
    if (asbomAudit.missingAsbom) {
      problems.push('Missing A-SBOM (run `flow-kit govern sbom generate`)');
    } else {
      if (asbomAudit.drifts.length > 0) {
        problems.push(`A-SBOM drift detected in ${asbomAudit.drifts.length} component(s)`);
      }
      if (asbomAudit.added.length > 0) {
        problems.push(`Untracked component(s) added: ${asbomAudit.added.map((a) => a.name).join(', ')}`);
      }
      if (asbomAudit.missing.length > 0) {
        problems.push(`Missing component(s) declared in A-SBOM: ${asbomAudit.missing.map((m) => m.name).join(', ')}`);
      }
    }
  }

  const poisonedSkills = skillsAudit.filter((s) => s.poisonFindings && s.poisonFindings.length > 0);
  const untrustedSigners = skillsAudit.filter((s) => !s.safe && (!s.poisonFindings || s.poisonFindings.length === 0));

  return {
    ok: problems.length === 0,
    safe: problems.length === 0,
    trustStore,
    asbomAudit,
    asbomIntegrity: asbomAudit,
    skillsAudit,
    poisonedSkills,
    untrustedSigners,
    problems,
    summary: {
      totalSkills: skillsAudit.length,
      safeSkills: skillsAudit.filter((s) => s.safe).length,
      untrustedSkills: skillsAudit.filter((s) => !s.safe).length,
      asbomValid: asbomAudit.valid,
    },
  };
}
