'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * 角色别名映射：兼容历史与多宿主角色名，统一收敛到 11 个规范角色。
 */
const ROLE_ALIASES = Object.freeze({
  implementer: 'coder',
  planner: 'architect',
  'test-designer': 'tester',
  admin: 'governor',
});

/**
 * 全局禁止任何角色写入的敏感路径（无论角色契约如何配置）。
 */
const GLOBAL_FORBIDDEN_PATHS = Object.freeze([
  '.env*',
  '**/.env*',
  '**/*id_rsa*',
  '**/*id_ed25519*',
]);

/**
 * 只读角色禁用或写保护场景下禁止的变更型 git 子命令集合。
 */
const MUTATING_GIT_SUBCOMMANDS = Object.freeze(new Set([
  'commit',
  'add',
  'apply',
  'am',
  'checkout',
  'switch',
  'restore',
  'reset',
  'rm',
  'mv',
  'clean',
  'stash',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'tag',
  'push',
]));

/**
 * 受限只读角色允许写入的特定证据路径正则单源。
 */
const READONLY_WRITE_ALLOWLIST = Object.freeze({
  'pr-finder': /(^|\/)findings\/[^/]+\.json$/i,
  'pr-verifier': /(^|\/)votes\/[^/]+\.json$/i,
});

/**
 * 只读工作流 MCP Server（flow-kit-workflow）暴露的只读 L0 工具单源清单。
 */
const WORKFLOW_READONLY_MCP_TOOLS = Object.freeze([
  'dag_status',
  'dag_plan_preview',
  'ticket_distill',
  'heal_diagnose',
  'prescriptions_query',
  'worktree_list',
  'gate_check',
]);

/**
 * 受控工作流审批 MCP 工具：仅 governor / orchestrator 可调用，
 * 其余角色（含 tester）均在各自 mcpDeny 中显式禁用。
 */
const WORKFLOW_APPROVAL_MCP_TOOLS = Object.freeze([
  'dag_approve',
  'dag_reject',
]);

/**
 * 受控工作流交接写入 MCP 工具（仅限非只读编码/编排/治理角色）。
 */
const WORKFLOW_WRITE_MCP_TOOLS = Object.freeze([
  'handoff_create',
]);

/**
 * 11 个规范角色的能力、契约、MCP RBAC 权限、工单视角与 Token 预算单源表。
 */
const ROLE_DEFINITIONS = Object.freeze({
  orchestrator: Object.freeze({
    description: '流水线编排与需求分派智能体',
    allowedDownstream: Object.freeze(['architect', 'coder']),
    writablePaths: Object.freeze(['.agents/cache/**', '.agents/pipelines/**', 'docs/specs/**']),
    forbiddenPaths: Object.freeze(['src/**', 'tests/**', '.agents/config/**']),
    mcpAllow: Object.freeze(['*']),
    mcpDeny: Object.freeze(['dangerous_system_exec']),
    perspective: 'DEFAULT',
    tokenBudget: 6000,
    readonlyLevel: 'none',
  }),
  architect: Object.freeze({
    description: '方案架构与规范设计智能体',
    allowedDownstream: Object.freeze(['coder', 'reviewer', 'independent-reviewer']),
    writablePaths: Object.freeze(['docs/**', 'architecture/**', '.agents/pipelines/**']),
    forbiddenPaths: Object.freeze(['src/**', '.agents/config/**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS]),
    mcpDeny: Object.freeze(['write_file', 'edit_file', 'execute_command', 'shell', 'bash', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'DEFAULT',
    tokenBudget: 6000,
    readonlyLevel: 'none',
  }),
  coder: Object.freeze({
    description: '业务逻辑实现与单元测试编写智能体',
    allowedDownstream: Object.freeze(['tester', 'reviewer', 'independent-reviewer']),
    writablePaths: Object.freeze(['src/**', 'tests/**', 'lib/**']),
    forbiddenPaths: Object.freeze([
      '.agents/config/**',
      '.agents/notary/**',
      '.agents/sbom/**',
      '.agents/reviews/**',
    ]),
    mcpAllow: Object.freeze(['*']),
    mcpDeny: Object.freeze(['dangerous_system_exec', ...WORKFLOW_APPROVAL_MCP_TOOLS]),
    perspective: 'CODER_FOCUS',
    tokenBudget: 8000,
    readonlyLevel: 'none',
  }),
  tester: Object.freeze({
    description: '质量保障与回归验证智能体',
    allowedDownstream: Object.freeze(['reviewer', 'coder', 'independent-reviewer']),
    writablePaths: Object.freeze(['tests/**', '.agents/evals/**']),
    forbiddenPaths: Object.freeze(['src/**', '.agents/config/**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'git_diff', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS, 'execute_command']),
    mcpDeny: Object.freeze(['dangerous_system_exec', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'TESTER_FOCUS',
    tokenBudget: 5000,
    readonlyLevel: 'none',
  }),
  reviewer: Object.freeze({
    description: '代码安全审查与规范背书智能体',
    allowedDownstream: Object.freeze(['governor', 'coder']),
    writablePaths: Object.freeze(['.agents/reviews/**', '.agents/attestations/**']),
    forbiddenPaths: Object.freeze(['src/**', 'tests/**', '.agents/config/**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'git_diff', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS]),
    mcpDeny: Object.freeze(['write_file', 'edit_file', 'execute_command', 'shell', 'bash', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'REVIEWER_FOCUS',
    tokenBudget: 6000,
    readonlyLevel: 'none',
  }),
  'independent-reviewer': Object.freeze({
    description: '独立只读异构审查智能体',
    allowedDownstream: Object.freeze(['governor', 'coder']),
    writablePaths: Object.freeze([]),
    forbiddenPaths: Object.freeze(['**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'git_diff', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS]),
    mcpDeny: Object.freeze(['write_file', 'edit_file', 'execute_command', 'shell', 'bash', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'REVIEWER_FOCUS',
    tokenBudget: 6000,
    readonlyLevel: 'strict',
  }),
  'pr-adjudicator': Object.freeze({
    description: 'PR 发现项只读裁决智能体',
    allowedDownstream: Object.freeze(['coder']),
    writablePaths: Object.freeze([]),
    forbiddenPaths: Object.freeze(['**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'git_diff', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS]),
    mcpDeny: Object.freeze(['write_file', 'edit_file', 'execute_command', 'shell', 'bash', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'REVIEWER_FOCUS',
    tokenBudget: 4000,
    readonlyLevel: 'strict',
  }),
  'ui-verifier': Object.freeze({
    description: 'UI 行为只读核验智能体',
    allowedDownstream: Object.freeze(['coder']),
    writablePaths: Object.freeze([]),
    forbiddenPaths: Object.freeze(['**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS]),
    mcpDeny: Object.freeze(['write_file', 'edit_file', 'execute_command', 'shell', 'bash', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'TESTER_FOCUS',
    tokenBudget: 4000,
    readonlyLevel: 'strict',
  }),
  'pr-finder': Object.freeze({
    description: 'PR 缺陷发现与结构化取证智能体',
    allowedDownstream: Object.freeze(['pr-verifier', 'pr-adjudicator']),
    writablePaths: Object.freeze(['findings/*.json', '**/findings/*.json']),
    forbiddenPaths: Object.freeze(['src/**', 'tests/**', '.agents/config/**', 'workflow/**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'git_diff', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS]),
    mcpDeny: Object.freeze(['write_file', 'edit_file', 'execute_command', 'shell', 'bash', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'REVIEWER_FOCUS',
    tokenBudget: 4000,
    readonlyLevel: 'scoped',
  }),
  'pr-verifier': Object.freeze({
    description: 'PR 候选缺陷独立投票验证智能体',
    allowedDownstream: Object.freeze(['pr-adjudicator', 'coder']),
    writablePaths: Object.freeze(['votes/*.json', '**/votes/*.json']),
    forbiddenPaths: Object.freeze(['src/**', 'tests/**', '.agents/config/**', 'workflow/**']),
    mcpAllow: Object.freeze(['wiki_search', 'read_file', 'list_dir', 'git_diff', 'read_resource', ...WORKFLOW_READONLY_MCP_TOOLS]),
    mcpDeny: Object.freeze(['write_file', 'edit_file', 'execute_command', 'shell', 'bash', ...WORKFLOW_APPROVAL_MCP_TOOLS, ...WORKFLOW_WRITE_MCP_TOOLS]),
    perspective: 'REVIEWER_FOCUS',
    tokenBudget: 4000,
    readonlyLevel: 'scoped',
  }),
  governor: Object.freeze({
    description: '安全策略、公证发布与合规归档智能体',
    allowedDownstream: Object.freeze([]),
    writablePaths: Object.freeze(['.agents/**', 'CHANGELOG.md']),
    forbiddenPaths: Object.freeze([]),
    mcpAllow: Object.freeze(['*']),
    mcpDeny: Object.freeze([]),
    perspective: 'GOVERNOR_FOCUS',
    tokenBudget: 5000,
    readonlyLevel: 'none',
  }),
});

const STRICT_READONLY_ROLES = Object.freeze(
  Object.keys(ROLE_DEFINITIONS).filter((r) => ROLE_DEFINITIONS[r].readonlyLevel === 'strict'),
);

const READONLY_AGENT_ROLES = Object.freeze(
  Object.keys(ROLE_DEFINITIONS).filter(
    (r) => ROLE_DEFINITIONS[r].readonlyLevel === 'strict' || ROLE_DEFINITIONS[r].readonlyLevel === 'scoped',
  ),
);

const STRICT_READONLY_ROLE_SET = new Set(STRICT_READONLY_ROLES);
const READONLY_ROLE_SET = new Set(READONLY_AGENT_ROLES);

/**
 * 规范化角色字符串：剥离目录路径与扩展名，转小写；非法或空值返回空字符串。
 */
function normalizeRoleName(role) {
  if (typeof role !== 'string') return '';
  const trimmed = role.trim();
  if (!trimmed) return '';
  const slashNorm = trimmed.replace(/\\/g, '/');
  const base = slashNorm.split('/').filter(Boolean).pop() || '';
  if (!base) return '';
  return base.replace(/\.(md|yml|yaml|json)$/i, '').trim().toLowerCase();
}

/**
 * 解析到 11 个规范角色名之一；若属于兼容别名则映射回规范名。
 */
function resolveCanonicalRole(role) {
  const norm = normalizeRoleName(role);
  if (!norm) return '';
  return ROLE_ALIASES[norm] || norm;
}

/**
 * 轻量路径 glob 匹配器（纯 Node 内置，支持 `*`、`**`、`?`，与 agent-gateway 语义一致）。
 */
function matchRolePathGlob(pattern, targetPath) {
  if (!pattern || !targetPath) return false;
  const win32 = process.platform === 'win32';
  const normTarget = String(targetPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const normPattern = String(pattern).replace(/\\/g, '/').replace(/^\/+/, '');
  const fold = (value) => (win32 ? value.toLowerCase() : value);
  const target = fold(normTarget);
  const pat = fold(normPattern);
  if (pat === '**') return true;

  let regexStr = '^';
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += '$';
  try {
    return new RegExp(regexStr).test(target);
  } catch {
    return false;
  }
}

/**
 * 从 Hook 载荷、环境变量与缓存标记文件解析当前激活的角色。
 * 优先级：payload (agent_type/subagent_type > agent_role > role) > FLOW_KIT_NODE_ROLE > FLOW_KIT_AGENT_ROLE > 缓存标记
 */
function resolveActiveRole(payload = {}, root = process.cwd()) {
  const candidates = [];
  if (payload && typeof payload === 'object') {
    candidates.push(
      payload.agent_type,
      payload.agentType,
      payload.subagent_type,
      payload.subagentType,
      payload.agent_role,
      payload.agentRole,
      payload.role,
    );
  }
  candidates.push(process.env.FLOW_KIT_NODE_ROLE, process.env.FLOW_KIT_AGENT_ROLE);

  for (const raw of candidates) {
    const norm = normalizeRoleName(raw);
    if (norm) return norm;
  }

  if (root) {
    const markerFiles = [
      path.join(root, '.agents', 'cache', 'readonly-role.json'),
      path.join(root, '.agents', 'cache', 'active-role.json'),
    ];
    for (const markerFile of markerFiles) {
      try {
        if (!fs.existsSync(markerFile)) continue;
        const parsed = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
        if (!parsed || parsed.active === false) continue;
        if (parsed.until) {
          const exp = Date.parse(parsed.until);
          if (Number.isNaN(exp) || exp <= Date.now()) continue;
        }
        const norm = normalizeRoleName(parsed.role || parsed.activeRole || parsed.agent_role);
        if (norm) return norm;
      } catch {
        /* 缓存损坏或不可读时跳过，不阻塞其余判断 */
      }
    }
  }
  return '';
}

/**
 * 检查只读/受限只读角色是否允许写入目标相对路径（若传入 realRel，要求两者同时命中白名单）。
 */
function isAllowedReadonlyWritePath(role, relPath, realRelPath) {
  const canonical = resolveCanonicalRole(role);
  if (!canonical) return false;
  if (STRICT_READONLY_ROLE_SET.has(canonical)) return false;
  const matcher = READONLY_WRITE_ALLOWLIST[canonical];
  if (!(matcher instanceof RegExp)) return false;
  if (typeof relPath !== 'string' || !relPath) return false;
  const normRel = (process.platform === 'win32' ? relPath.replace(/\\/g, '/') : relPath).replace(/^\.\//, '');
  if (!matcher.test(normRel)) return false;
  if (arguments.length >= 3) {
    if (typeof realRelPath !== 'string' || !realRelPath) return false;
    const normReal = (process.platform === 'win32' ? realRelPath.replace(/\\/g, '/') : realRelPath).replace(/^\.\//, '');
    if (!matcher.test(normReal)) return false;
  }
  return true;
}

/**
 * 构建默认多智能体角色契约配置对象（供 agent-gateway 使用）。
 */
function buildDefaultAgentContracts() {
  const roles = {};
  for (const [roleName, def] of Object.entries(ROLE_DEFINITIONS)) {
    roles[roleName] = {
      description: def.description,
      allowedDownstream: [...def.allowedDownstream],
      writablePaths: [...def.writablePaths],
      forbiddenPaths: [...def.forbiddenPaths],
    };
  }
  return {
    $schema: 'flow-kit-agent-contracts/v1',
    version: 1,
    defaultMaxOscillations: 3,
    enforceHeterogeneousReview: true,
    roles,
    globalForbiddenPaths: [...GLOBAL_FORBIDDEN_PATHS],
  };
}

/**
 * 构建默认 MCP RBAC 角色权限映射（保留 planner 与 admin 兼容键名）。
 */
function buildDefaultMcpGatewayRoles() {
  const roles = {};
  for (const [roleName, def] of Object.entries(ROLE_DEFINITIONS)) {
    roles[roleName] = {
      allow: [...def.mcpAllow],
      deny: [...def.mcpDeny],
    };
  }
  roles.planner = {
    allow: [...ROLE_DEFINITIONS.architect.mcpAllow],
    deny: [...ROLE_DEFINITIONS.architect.mcpDeny],
  };
  roles.admin = {
    allow: [...ROLE_DEFINITIONS.governor.mcpAllow],
    deny: [...ROLE_DEFINITIONS.governor.mcpDeny],
  };
  return roles;
}

/**
 * 校验某角色对某相对路径是否拥有写入权限。
 * 返回 { allowed: boolean, reason: string, canonicalRole: string }
 */
function checkRoleWriteBoundary(role, relPath, contracts = null) {
  const canonical = resolveCanonicalRole(role);
  const normPath = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!canonical) {
    return { allowed: true, reason: 'no-active-role', canonicalRole: '' };
  }

  const effectiveContracts = contracts && typeof contracts === 'object' ? contracts : buildDefaultAgentContracts();
  const globalForbidden = Array.isArray(effectiveContracts.globalForbiddenPaths)
    ? effectiveContracts.globalForbiddenPaths
    : GLOBAL_FORBIDDEN_PATHS;

  for (const pat of globalForbidden) {
    if (matchRolePathGlob(pat, normPath)) {
      return {
        allowed: false,
        reason: `路径 "${normPath}" 命中全局禁止写入模式 "${pat}"`,
        canonicalRole: canonical,
      };
    }
  }

  const roleCfg = effectiveContracts.roles && effectiveContracts.roles[canonical];
  if (!roleCfg) {
    return { allowed: true, reason: 'unregistered-role', canonicalRole: canonical };
  }

  const forbidden = Array.isArray(roleCfg.forbiddenPaths) ? roleCfg.forbiddenPaths : [];
  for (const pat of forbidden) {
    if (matchRolePathGlob(pat, normPath)) {
      return {
        allowed: false,
        reason: `角色 "${canonical}" 禁止写入路径 "${normPath}"（命中 forbiddenPaths: "${pat}"）`,
        canonicalRole: canonical,
      };
    }
  }

  const writable = Array.isArray(roleCfg.writablePaths) ? roleCfg.writablePaths : [];
  if (writable.length === 0) {
    return {
      allowed: false,
      reason: `角色 "${canonical}" 的可写路径白名单为空，禁止写入 "${normPath}"`,
      canonicalRole: canonical,
    };
  }

  const matched = writable.some((pat) => matchRolePathGlob(pat, normPath));
  if (!matched) {
    return {
      allowed: false,
      reason: `路径 "${normPath}" 不在角色 "${canonical}" 的 writablePaths 白名单中`,
      canonicalRole: canonical,
    };
  }

  return { allowed: true, reason: 'allowed', canonicalRole: canonical };
}

/**
 * 获取角色对应的工单视角键名。
 */
function getRolePerspective(role) {
  const canonical = resolveCanonicalRole(role);
  const def = ROLE_DEFINITIONS[canonical];
  return def ? def.perspective : 'DEFAULT';
}

/**
 * 获取角色默认工单上下文字符/Token 预算。
 */
function getRoleTokenBudget(role) {
  const canonical = resolveCanonicalRole(role);
  const def = ROLE_DEFINITIONS[canonical];
  return def ? def.tokenBudget : 4000;
}

module.exports = {
  ROLE_DEFINITIONS,
  ROLE_ALIASES,
  STRICT_READONLY_ROLES,
  READONLY_AGENT_ROLES,
  STRICT_READONLY_ROLE_SET,
  READONLY_ROLE_SET,
  MUTATING_GIT_SUBCOMMANDS,
  READONLY_WRITE_ALLOWLIST,
  GLOBAL_FORBIDDEN_PATHS,
  WORKFLOW_READONLY_MCP_TOOLS,
  WORKFLOW_APPROVAL_MCP_TOOLS,
  WORKFLOW_WRITE_MCP_TOOLS,
  normalizeRoleName,
  resolveCanonicalRole,
  resolveActiveRole,
  isAllowedReadonlyWritePath,
  matchRolePathGlob,
  checkRoleWriteBoundary,
  getRolePerspective,
  getRoleTokenBudget,
  buildDefaultAgentContracts,
  buildDefaultMcpGatewayRoles,
};
