'use strict';

// 角色单源已收敛至内核层 src/kernel/role-registry.cjs，本文件保留为治理层兼容转发出口。
const {
  STRICT_READONLY_ROLES,
  READONLY_AGENT_ROLES,
  STRICT_READONLY_ROLE_SET,
  READONLY_ROLE_SET,
  MUTATING_GIT_SUBCOMMANDS,
  READONLY_WRITE_ALLOWLIST,
  normalizeRoleName,
  resolveActiveRole,
  isAllowedReadonlyWritePath,
} = require('../kernel/role-registry.cjs');

module.exports = {
  STRICT_READONLY_ROLES,
  READONLY_AGENT_ROLES,
  STRICT_READONLY_ROLE_SET,
  READONLY_ROLE_SET,
  MUTATING_GIT_SUBCOMMANDS,
  READONLY_WRITE_ALLOWLIST,
  normalizeRoleName,
  resolveActiveRole,
  isAllowedReadonlyWritePath,
};
