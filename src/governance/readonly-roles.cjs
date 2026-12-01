'use strict';

// 只读角色契约单源（CJS）：ESM 网关（src/governance/agent-gateway.mjs）与宿主 hook
// （templates/engine/.agents/hooks/pre-write-check.cjs / pre-shell-check.cjs）共用同一份实现。
// 零外部依赖，仅用 node:fs / node:path；保持 CommonJS 形态，规避 Node 22.0–22.11 的
// CJS require(esm) 兼容差异（ESM 侧走默认导入，CJS 侧走 require）。
const fs = require('node:fs');
const path = require('node:path');

// 严格只读：任何仓库文件都不可写。
const STRICT_READONLY_ROLES = Object.freeze([
  'independent-reviewer',
  'pr-adjudicator',
  'ui-verifier',
]);

// 只读复核角色全集：严格只读 + 仅可写结构化取证白名单的 pr-finder / pr-verifier。
const READONLY_AGENT_ROLES = Object.freeze([
  ...STRICT_READONLY_ROLES,
  'pr-finder',
  'pr-verifier',
]);

const STRICT_READONLY_ROLE_SET = Object.freeze(new Set(STRICT_READONLY_ROLES));
const READONLY_ROLE_SET = Object.freeze(new Set(READONLY_AGENT_ROLES));

// 会改写仓库/远端状态的 git 子命令：只读复核角色一律禁跑。
const MUTATING_GIT_SUBCOMMANDS = Object.freeze(new Set([
  'commit', 'add', 'apply', 'am', 'checkout', 'switch', 'restore', 'reset',
  'rm', 'mv', 'clean', 'stash', 'merge', 'rebase', 'cherry-pick', 'revert',
  'tag', 'push',
]));

// 只读角色可写白名单：请求拼写（rel）与 realpath 实体（realRel）须同时命中。
const READONLY_WRITE_ALLOWLIST = Object.freeze({
  'pr-finder': /(^|\/)findings\/[^/]+\.json$/i,
  'pr-verifier': /(^|\/)votes\/[^/]+\.json$/i,
});

function normalizeRoleName(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parts = trimmed.replace(/\\/g, '/').split('/').filter(Boolean);
  const base = parts.length ? parts[parts.length - 1] : '';
  return base.replace(/\.(md|yml|yaml|json)$/i, '').trim().toLowerCase();
}

// 活跃角色解析优先级：payload 角色字段 → FLOW_KIT_AGENT_ROLE → .agents/cache/readonly-role.json。
function resolveActiveRole(data, rootDir) {
  const d = data && typeof data === 'object' ? data : {};
  for (const candidate of [d.agent_type, d.agentType, d.subagent_type, d.subagentType, d.role]) {
    const norm = normalizeRoleName(candidate);
    if (norm) return norm;
  }
  const envRole = normalizeRoleName(process.env.FLOW_KIT_AGENT_ROLE);
  if (envRole) return envRole;
  if (rootDir) {
    try {
      const markerPath = path.join(rootDir, '.agents', 'cache', 'readonly-role.json');
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      if (marker && typeof marker === 'object' && marker.active !== false) {
        if (marker.until !== undefined && marker.until !== null && marker.until !== '') {
          if (!(Date.now() < Date.parse(marker.until))) return '';
        }
        return normalizeRoleName(marker.role);
      }
    } catch { /* 运行态标记不可读或损坏时静默回退，不输出 stderr 噪音 */ }
  }
  return '';
}

// 只读角色的写路径白名单校验：仅 pr-finder → findings/*.json、pr-verifier → votes/*.json。
function isAllowedReadonlyWritePath(role, rel, realRel) {
  const norm = normalizeRoleName(role);
  if (!Object.prototype.hasOwnProperty.call(READONLY_WRITE_ALLOWLIST, norm)) return false;
  if (typeof rel !== 'string' || typeof realRel !== 'string') return false;
  const pattern = READONLY_WRITE_ALLOWLIST[norm];
  return pattern.test(rel) && pattern.test(realRel);
}

module.exports = {
  STRICT_READONLY_ROLES,
  READONLY_AGENT_ROLES,
  STRICT_READONLY_ROLE_SET,
  READONLY_ROLE_SET,
  MUTATING_GIT_SUBCOMMANDS,
  normalizeRoleName,
  resolveActiveRole,
  isAllowedReadonlyWritePath,
};
