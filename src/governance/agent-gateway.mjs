// 多智能体协作与工作流防漂移网关（Multi-Agent Drift & Boundary Gateway）核心引擎
// 职责：
//   1. 智能体角色契约注册与配置校验（Agent Contract Registry & Schema Validation）
//   2. 写路径沙箱边界守卫（Path Boundary Enforcer）
//   3. 跨角色交接防漂移核验（Handoff Contract & Heterogeneous Review Enforcement）
//   4. 角色死循环振荡与上下文退化熔断（Oscillation & Deadlock Detector）
//   5. 审计事件台账记录（agent-gateway-audit.jsonl）
// 零外部依赖，使用 Node.js >= 22 原生 node:fs, node:path, node:crypto。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { globToRegExp } from '../rules/glob.mjs';
// 只读角色契约单源（CJS）：ESM 默认导入同时兼容 Node 22.0–22.11 与 26，避免 require(esm)。
import readonlyRoles from './readonly-roles.cjs';

export const AGENT_CONTRACTS_REL = path.join('.agents', 'config', 'agent-contracts.json');
export const AGENT_AUDIT_LOG_REL = path.join('.agents', 'runtime', 'agent-gateway-audit.jsonl');

// 原样转出单源冻结数组（导出名、类型、值与引用均不变）。
export const STRICT_READONLY_ROLES = readonlyRoles.STRICT_READONLY_ROLES;
export const READONLY_AGENT_ROLES = readonlyRoles.READONLY_AGENT_ROLES;

/**
 * 默认多智能体角色契约配置
 */
export const DEFAULT_AGENT_CONTRACTS = {
  $schema: 'flow-kit-agent-contracts/v1',
  version: 1,
  defaultMaxOscillations: 3,
  enforceHeterogeneousReview: true,
  roles: {
    orchestrator: {
      description: '流水线编排与需求分派智能体',
      allowedDownstream: ['architect', 'coder'],
      writablePaths: ['.agents/cache/**', '.agents/pipelines/**', 'docs/specs/**'],
      forbiddenPaths: ['src/**', 'tests/**', '.agents/config/**'],
    },
    architect: {
      description: '方案架构与规范设计智能体',
      allowedDownstream: ['coder', 'reviewer', 'independent-reviewer'],
      writablePaths: ['docs/**', 'architecture/**', '.agents/pipelines/**'],
      forbiddenPaths: ['src/**', '.agents/config/**'],
    },
    coder: {
      description: '业务逻辑实现与单元测试编写智能体',
      allowedDownstream: ['tester', 'reviewer', 'independent-reviewer'],
      writablePaths: ['src/**', 'tests/**', 'lib/**'],
      forbiddenPaths: [
        '.agents/config/**',
        '.agents/notary/**',
        '.agents/sbom/**',
        '.agents/reviews/**',
      ],
    },
    tester: {
      description: '质量保障与回归验证智能体',
      allowedDownstream: ['reviewer', 'coder', 'independent-reviewer'],
      writablePaths: ['tests/**', '.agents/evals/**'],
      forbiddenPaths: ['src/**', '.agents/config/**'],
    },
    reviewer: {
      description: '代码安全审查与规范背书智能体',
      allowedDownstream: ['governor', 'coder'],
      writablePaths: ['.agents/reviews/**', '.agents/attestations/**'],
      forbiddenPaths: ['src/**', 'tests/**', '.agents/config/**'],
    },
    'independent-reviewer': {
      description: '独立只读异构审查智能体',
      allowedDownstream: ['governor', 'coder'],
      writablePaths: [],
      forbiddenPaths: ['**'],
    },
    'pr-adjudicator': {
      description: 'PR 发现项只读裁决智能体',
      allowedDownstream: ['coder'],
      writablePaths: [],
      forbiddenPaths: ['**'],
    },
    'ui-verifier': {
      description: 'UI 行为只读核验智能体',
      allowedDownstream: ['coder'],
      writablePaths: [],
      forbiddenPaths: ['**'],
    },
    'pr-finder': {
      description: 'PR 缺陷发现与结构化取证智能体',
      allowedDownstream: ['pr-verifier', 'pr-adjudicator'],
      writablePaths: ['findings/*.json', '**/findings/*.json'],
      forbiddenPaths: ['src/**', 'tests/**', '.agents/config/**', 'workflow/**'],
    },
    'pr-verifier': {
      description: 'PR 候选缺陷独立投票验证智能体',
      allowedDownstream: ['pr-adjudicator', 'coder'],
      writablePaths: ['votes/*.json', '**/votes/*.json'],
      forbiddenPaths: ['src/**', 'tests/**', '.agents/config/**', 'workflow/**'],
    },
    governor: {
      description: '安全策略、公证发布与合规归档智能体',
      allowedDownstream: [],
      writablePaths: ['.agents/**', 'CHANGELOG.md'],
      forbiddenPaths: [],
    },
  },
  globalForbiddenPaths: [
    '.env*',
    '**/.env*',
    '**/*id_rsa*',
    '**/*id_ed25519*',
  ],
};

/**
 * 规范化模型族系名称（用于异构审查约束校验）
 */
export function normalizeModelFamily(model) {
  const m = String(model || '').toLowerCase().trim();
  if (!m) return 'unknown';
  if (/claude|anthropic/.test(m)) return 'claude';
  if (/gpt|o1|o3|o4|openai/.test(m)) return 'openai';
  if (/gemini|google/.test(m)) return 'gemini';
  if (/deepseek/.test(m)) return 'deepseek';
  if (/qwen|alibaba/.test(m)) return 'qwen';
  if (/llama|meta/.test(m)) return 'llama';
  if (/mistral|codestral/.test(m)) return 'mistral';
  return m.replace(/[-_.:0-9].*$/, '') || m;
}

/**
 * 判断两个模型是否属于异构族系
 */
export function isHeterogeneousModel(modelA, modelB) {
  if (!modelA || !modelB) return true; // 未标注时放行（宽容降级准则）
  const famA = normalizeModelFamily(modelA);
  const famB = normalizeModelFamily(modelB);
  if (famA === 'unknown' || famB === 'unknown') return true;
  return famA !== famB;
}

/**
 * 通用路径 glob 匹配测试
 */
export function matchPathGlob(pattern, filePath) {
  const p = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const pat = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  try {
    return globToRegExp(pat).test(p);
  } catch {
    return false;
  }
}

/**
 * 读取多智能体契约配置
 */
export function readAgentContracts(target) {
  const absPath = path.join(target, AGENT_CONTRACTS_REL);
  if (!fs.existsSync(absPath)) return null;
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { invalid: true };
    return parsed;
  } catch {
    return { invalid: true };
  }
}

function resolveContracts(target, contracts) {
  if (contracts) return contracts;
  const loaded = readAgentContracts(target);
  if (loaded?.invalid) return loaded;
  return loaded || DEFAULT_AGENT_CONTRACTS;
}

/**
 * 写入多智能体契约配置
 */
export function writeAgentContracts(target, contracts) {
  const absPath = path.join(target, AGENT_CONTRACTS_REL);
  const dir = path.dirname(absPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(absPath, JSON.stringify(contracts, null, 2) + '\n', 'utf8');
}

/**
 * 初始化默认多智能体契约配置
 */
export function initDefaultAgentContracts(target, { force = false } = {}) {
  const existing = readAgentContracts(target);
  if (existing?.invalid && !force) return { applied: false, reason: 'invalid' };
  if (existing && !existing.invalid && !force) {
    return { applied: false, reason: 'exists' };
  }
  writeAgentContracts(target, DEFAULT_AGENT_CONTRACTS);
  return { applied: true, contracts: DEFAULT_AGENT_CONTRACTS };
}

/**
 * 校验契约配置合法性与安全性
 */
export function validateAgentContractsConfig(config) {
  const issues = [];
  const warnings = [];

  if (!config || typeof config !== 'object') {
    return { valid: false, issues: ['Config must be an object'], warnings: [] };
  }

  if (!config.roles || typeof config.roles !== 'object' || Object.keys(config.roles).length === 0) {
    issues.push('Missing or empty roles map in contracts config');
  } else {
    for (const [roleName, roleDef] of Object.entries(config.roles)) {
      if (!Array.isArray(roleDef.writablePaths)) {
        issues.push(`Role '${roleName}' must specify writablePaths array`);
      } else if (roleDef.writablePaths.some((p) => p === '**' || p === '*')) {
        warnings.push(`Role '${roleName}' has overly permissive wildcard in writablePaths ('**')`);
      }
      if (roleDef.forbiddenPaths && !Array.isArray(roleDef.forbiddenPaths)) {
        issues.push(`Role '${roleName}' forbiddenPaths must be an array`);
      }
      if (roleDef.allowedDownstream && !Array.isArray(roleDef.allowedDownstream)) {
        issues.push(`Role '${roleName}' allowedDownstream must be an array`);
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    warnings,
  };
}

/**
 * 记录网关事件至运行时审计日志
 */
export function recordGatewayEvent(target, event) {
  try {
    const absLog = path.join(target, AGENT_AUDIT_LOG_REL);
    const dir = path.dirname(absLog);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const entry = {
      timestamp: new Date().toISOString(),
      id: `gw-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      ...event,
    };
    fs.appendFileSync(absLog, JSON.stringify(entry) + '\n', 'utf8');
    return entry;
  } catch {
    return null;
  }
}

/**
 * 查询网关审计日志
 */
export function queryGatewayAudit(target, { limit = 50, violationsOnly = false } = {}) {
  const absLog = path.join(target, AGENT_AUDIT_LOG_REL);
  if (!fs.existsSync(absLog)) return [];
  try {
    const lines = fs.readFileSync(absLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const entries = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      try {
        const item = JSON.parse(lines[i]);
        if (violationsOnly && item.allowed !== false && !item.violation) {
          continue;
        }
        entries.push(item);
      } catch {}
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * 判定 Agent 角色文件操作沙箱边界（Path Boundary Enforcer）
 */
export function enforceAgentBoundary(target, { role, action = 'write', filePath, contracts = null }) {
  const cfg = resolveContracts(target, contracts);
  const normPath = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (cfg?.invalid) {
    const res = {
      allowed: false,
      code: 'INVALID_CONTRACTS',
      role,
      filePath: normPath,
      reason: 'agent-contracts.json is not valid JSON',
    };
    recordGatewayEvent(target, { ...res, action, violation: true });
    return res;
  }

  if (!normPath) {
    return {
      allowed: false,
      code: 'INVALID_PATH',
      role,
      filePath: normPath,
      reason: 'Empty or invalid file path',
    };
  }

  // 1. 全局敏感黑名单校验
  const globalForbidden = cfg.globalForbiddenPaths || [];
  for (const pat of globalForbidden) {
    if (matchPathGlob(pat, normPath)) {
      const res = {
        allowed: false,
        code: 'GLOBAL_FORBIDDEN_PATH',
        role,
        filePath: normPath,
        matchedPattern: pat,
        reason: `Path '${normPath}' violates global forbidden path pattern '${pat}'`,
      };
      recordGatewayEvent(target, { ...res, action, violation: true });
      return res;
    }
  }

  // 2. 角色合法性检验
  const roleName = String(role || '').toLowerCase().trim();
  const roleDef = cfg.roles?.[roleName];
  if (!roleDef) {
    const res = {
      allowed: false,
      code: 'UNKNOWN_AGENT_ROLE',
      role: roleName,
      filePath: normPath,
      reason: `Agent role '${roleName}' is not registered in agent contracts`,
    };
    recordGatewayEvent(target, { ...res, action, violation: true });
    return res;
  }

  // 读操作直接放行（除非有只读黑名单）
  if (action === 'read') {
    return { allowed: true, role: roleName, filePath: normPath };
  }

  // 3. 角色专属黑名单校验
  const roleForbidden = roleDef.forbiddenPaths || [];
  for (const pat of roleForbidden) {
    if (matchPathGlob(pat, normPath)) {
      const res = {
        allowed: false,
        code: 'ROLE_FORBIDDEN_PATH',
        role: roleName,
        filePath: normPath,
        matchedPattern: pat,
        reason: `Role '${roleName}' is strictly prohibited from modifying '${normPath}' (pattern: '${pat}')`,
      };
      recordGatewayEvent(target, { ...res, action, violation: true });
      return res;
    }
  }

  // 4. 角色可写白名单校验
  const writablePatterns = roleDef.writablePaths || [];
  const isWritable = writablePatterns.some((pat) => matchPathGlob(pat, normPath));
  if (!isWritable) {
    const res = {
      allowed: false,
      code: 'PATH_BOUNDARY_VIOLATION',
      role: roleName,
      filePath: normPath,
      reason: `Path '${normPath}' is out of role '${roleName}' writable boundaries`,
    };
    recordGatewayEvent(target, { ...res, action, violation: true });
    return res;
  }

  const passRes = { allowed: true, role: roleName, filePath: normPath };
  recordGatewayEvent(target, { ...passRes, action, violation: false });
  return passRes;
}

/**
 * 核验跨角色交接契约（Handoff Contract Verifier）
 */
export function verifyAgentHandoff(target, handoffData, contracts = null) {
  const cfg = resolveContracts(target, contracts);
  if (cfg?.invalid) {
    return {
      valid: false,
      code: 'INVALID_CONTRACTS',
      reason: 'agent-contracts.json is not valid JSON',
    };
  }
  const fromRole = String(handoffData?.fromRole || '').toLowerCase().trim();
  const toRole = String(handoffData?.toRole || '').toLowerCase().trim();

  if (!fromRole || !toRole) {
    return {
      valid: false,
      code: 'MISSING_HANDOFF_ROLES',
      reason: 'Handoff requires both fromRole and toRole',
    };
  }

  if (fromRole === toRole) {
    return {
      valid: false,
      code: 'SELF_HANDOFF_PROHIBITED',
      reason: `Self-handoff is prohibited for role '${fromRole}'`,
    };
  }

  const fromDef = cfg.roles?.[fromRole];
  if (!fromDef) {
    return {
      valid: false,
      code: 'UNKNOWN_FROM_ROLE',
      reason: `Unknown fromRole '${fromRole}' in contract registry`,
    };
  }

  // 1. 校验流向拓扑
  const allowedDownstream = fromDef.allowedDownstream || [];
  if (allowedDownstream.length > 0 && !allowedDownstream.includes(toRole)) {
    return {
      valid: false,
      code: 'INVALID_DOWNSTREAM_ROLE',
      reason: `Role '${fromRole}' is not permitted to hand off directly to '${toRole}' (allowed: ${allowedDownstream.join(', ')})`,
    };
  }

  // 2. 校验异构审查约束
  const enforceHetero = cfg.enforceHeterogeneousReview ?? true;
  if (enforceHetero && (toRole === 'reviewer' || toRole === 'independent-reviewer')) {
    const fromModel = handoffData.fromModel || handoffData.coderModel;
    const toModel = handoffData.toModel || handoffData.reviewerModel;
    if (fromModel && toModel && !isHeterogeneousModel(fromModel, toModel)) {
      return {
        valid: false,
        code: 'HOMOGENEOUS_REVIEW_REJECTED',
        reason: `Reviewer model '${toModel}' belongs to same family as coder model '${fromModel}'. Independent heterogeneous model review required.`,
      };
    }
  }

  // 3. 校验工件完整性
  const artifacts = handoffData.artifacts || [];
  const missingArtifacts = [];
  for (const art of artifacts) {
    const rel = typeof art === 'string' ? art : art?.path;
    if (rel) {
      const absArt = path.join(target, rel);
      if (!fs.existsSync(absArt)) {
        missingArtifacts.push(rel);
      }
    }
  }

  if (missingArtifacts.length > 0) {
    return {
      valid: false,
      code: 'MISSING_HANDOFF_ARTIFACTS',
      reason: `Required handoff artifacts not found: ${missingArtifacts.join(', ')}`,
      missingArtifacts,
    };
  }

  return { valid: true };
}

/**
 * 检测多角色循环振荡与死锁（Oscillation & Deadlock Detector）
 */
export function detectAgentOscillation(target, {
  history = [],
  roleA = 'coder',
  roleB = 'reviewer',
  maxOscillations = null,
  contracts = null,
} = {}) {
  const cfg = resolveContracts(target, contracts);
  if (cfg?.invalid) {
    return {
      oscillationDetected: false,
      count: 0,
      deadlock: false,
      invalid: true,
      limit: maxOscillations ?? 3,
      roles: [roleA, roleB],
      reason: 'agent-contracts.json is not valid JSON',
    };
  }
  const limit = maxOscillations ?? cfg.defaultMaxOscillations ?? 3;

  let pingPongCount = 0;
  const pairEvents = [];

  // 过滤出涉及 roleA 与 roleB 的事件序列
  for (const ev of history) {
    const from = String(ev.fromRole || ev.role || '').toLowerCase();
    const to = String(ev.toRole || ev.targetRole || '').toLowerCase();
    if ((from === roleA && to === roleB) || (from === roleB && to === roleA)) {
      pairEvents.push({ from, to, timestamp: ev.timestamp, conclusion: ev.conclusion });
    }
  }

  // 统计往返交接振荡次数（例如 B 退回给 A，A 再交接给 B，形成一个往返循环）
  for (let i = 1; i < pairEvents.length; i++) {
    const prev = pairEvents[i - 1];
    const curr = pairEvents[i];
    if (prev.from === curr.to && prev.to === curr.from) {
      pingPongCount += 1;
    }
  }

  const deadlock = pingPongCount >= limit;
  return {
    oscillationDetected: pingPongCount > 1,
    count: pingPongCount,
    deadlock,
    limit,
    roles: [roleA, roleB],
    reason: deadlock
      ? `Ping-pong oscillation between '${roleA}' and '${roleB}' exceeded limit (${pingPongCount}/${limit}). Work order deadlocked; manual escalation required.`
      : null,
  };
}

/**
 * 审计工作区多智能体网关态势与合规性
 */
export function auditWorkspaceAgentGateway(target) {
  const contracts = readAgentContracts(target);
  if (contracts?.invalid) {
    return {
      configured: true,
      valid: false,
      violations: [],
      deadlockFound: false,
      issues: ['agent-contracts.json is not valid JSON'],
      warnings: [],
      contracts: null,
    };
  }
  if (!contracts) {
    return {
      configured: false,
      valid: false,
      violations: [],
      deadlockFound: false,
      issues: ['No agent-contracts.json configuration found'],
      warnings: [],
      contracts: null,
    };
  }

  const { valid, issues, warnings } = validateAgentContractsConfig(contracts);

  // 查询近期违规事件
  const recentViolations = queryGatewayAudit(target, { limit: 10, violationsOnly: true });

  return {
    configured: true,
    valid,
    issues,
    warnings,
    violations: recentViolations,
    deadlockFound: false,
    contracts,
  };
}
