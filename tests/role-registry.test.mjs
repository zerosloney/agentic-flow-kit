import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import roleRegistry from '../src/kernel/role-registry.cjs';
import { DEFAULT_AGENT_CONTRACTS, STRICT_READONLY_ROLES, READONLY_AGENT_ROLES } from '../src/governance/agent-gateway.mjs';
import { DEFAULT_GATEWAY_POLICY, evaluateMcpCall } from '../src/install/mcp-gateway.mjs';
import { projectRolePerspective, PERSPECTIVES } from '../src/workflow/ticket-router.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const {
  ROLE_DEFINITIONS,
  ROLE_ALIASES,
  MUTATING_GIT_SUBCOMMANDS,
  GLOBAL_FORBIDDEN_PATHS,
  normalizeRoleName,
  resolveCanonicalRole,
  resolveActiveRole,
  checkRoleWriteBoundary,
  isAllowedReadonlyWritePath,
  matchRolePathGlob,
  getRolePerspective,
  getRoleTokenBudget,
  buildDefaultAgentContracts,
  buildDefaultMcpGatewayRoles,
} = roleRegistry;

test('role-registry: exposes 11 canonical roles, frozen sets, and aliases', () => {
  const expectedRoles = [
    'orchestrator',
    'architect',
    'coder',
    'tester',
    'reviewer',
    'independent-reviewer',
    'pr-adjudicator',
    'ui-verifier',
    'pr-finder',
    'pr-verifier',
    'governor',
  ];
  assert.deepEqual(Object.keys(ROLE_DEFINITIONS).sort(), expectedRoles.sort());
  assert.equal(Object.isFrozen(ROLE_DEFINITIONS), true);
  assert.equal(Object.isFrozen(MUTATING_GIT_SUBCOMMANDS), true);
  assert.equal(MUTATING_GIT_SUBCOMMANDS instanceof Set, true);

  assert.equal(resolveCanonicalRole('implementer'), 'coder');
  assert.equal(resolveCanonicalRole('planner'), 'architect');
  assert.equal(resolveCanonicalRole('test-designer'), 'tester');
  assert.equal(resolveCanonicalRole('admin'), 'governor');
  assert.equal(resolveCanonicalRole('.claude/agents/Implementer.md'), 'coder');
  assert.equal(normalizeRoleName('.claude/agents/implementer.md'), 'implementer');
  assert.equal(resolveCanonicalRole(''), '');
});

test('role-registry: path-style role names keep trailing-separator normalization and extension whitelist', () => {
  assert.equal(normalizeRoleName('pr-finder/'), 'pr-finder');
  assert.equal(normalizeRoleName('pr-finder//'), 'pr-finder');
  assert.equal(normalizeRoleName('.claude/agents/pr-finder.md/'), 'pr-finder');
  assert.equal(resolveCanonicalRole('pr-finder/'), 'pr-finder');
  assert.equal(resolveCanonicalRole('.claude/agents/pr-finder.md/'), 'pr-finder');
  assert.equal(normalizeRoleName('admin.txt'), 'admin.txt');
  assert.equal(resolveCanonicalRole('admin.txt'), 'admin.txt');
  assert.equal(normalizeRoleName('pr-finder.md'), 'pr-finder');
  assert.equal(normalizeRoleName('pr-finder.JSON'), 'pr-finder');
  for (const bad of ['///', '\\']) assert.equal(normalizeRoleName(bad), '');
});

test('role-registry: resolveActiveRole prioritizes payload and FLOW_KIT_NODE_ROLE over FLOW_KIT_AGENT_ROLE', () => {
  const tmp = makeTmp('role-reg-');
  const prevNode = process.env.FLOW_KIT_NODE_ROLE;
  const prevAgent = process.env.FLOW_KIT_AGENT_ROLE;
  try {
    process.env.FLOW_KIT_NODE_ROLE = 'tester';
    process.env.FLOW_KIT_AGENT_ROLE = 'coder';
    assert.equal(resolveActiveRole({}, tmp), 'tester');
    assert.equal(resolveActiveRole({ agent_type: 'reviewer' }, tmp), 'reviewer');
    delete process.env.FLOW_KIT_NODE_ROLE;
    assert.equal(resolveActiveRole({}, tmp), 'coder');
    delete process.env.FLOW_KIT_AGENT_ROLE;

    fs.mkdirSync(path.join(tmp, '.agents', 'cache'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.agents', 'cache', 'active-role.json'),
      JSON.stringify({ role: 'architect', active: true }),
    );
    assert.equal(resolveActiveRole({}, tmp), 'architect');
  } finally {
    if (prevNode === undefined) delete process.env.FLOW_KIT_NODE_ROLE;
    else process.env.FLOW_KIT_NODE_ROLE = prevNode;
    if (prevAgent === undefined) delete process.env.FLOW_KIT_AGENT_ROLE;
    else process.env.FLOW_KIT_AGENT_ROLE = prevAgent;
  }
});

test('role-registry: checkRoleWriteBoundary enforces writablePaths, forbiddenPaths, and globalForbiddenPaths', () => {
  assert.equal(checkRoleWriteBoundary('coder', 'src/index.mjs').allowed, true);
  assert.equal(checkRoleWriteBoundary('implementer', 'tests/a.test.mjs').allowed, true);
  assert.equal(checkRoleWriteBoundary('coder', '.agents/config/agent-contracts.json').allowed, false);
  assert.equal(checkRoleWriteBoundary('governor', '.env.production').allowed, false);
  assert.equal(checkRoleWriteBoundary('tester', 'src/core.mjs').allowed, false);
  assert.equal(checkRoleWriteBoundary('tester', 'tests/unit.test.mjs').allowed, true);
  assert.equal(checkRoleWriteBoundary('independent-reviewer', 'docs/a.md').allowed, false);
  assert.equal(checkRoleWriteBoundary('', 'src/anything.mjs').allowed, true);
});

test('role-registry: readonly write allowlist folds backslashes only on win32', (t) => {
  if (process.platform !== 'win32') return t.skip('win32-only: backslash is a path separator');
  assert.equal(isAllowedReadonlyWritePath('pr-finder', '.\\findings\\a.json', '.\\findings\\a.json'), true);
  assert.equal(isAllowedReadonlyWritePath('pr-verifier', '.\\votes\\v1.json', '.\\votes\\v1.json'), true);
});

test('role-registry: readonly write allowlist keeps backslash as a filename character on POSIX', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX-only: backslash is an ordinary filename character');
  assert.equal(isAllowedReadonlyWritePath('pr-finder', 'findings\\a.json', 'findings\\a.json'), false);
  assert.equal(isAllowedReadonlyWritePath('pr-finder', 'findings/a.json', 'findings/a.json'), true);
});

test('role-registry: global forbidden globs case-fold on win32 only', () => {
  if (process.platform === 'win32') {
    assert.equal(matchRolePathGlob('.env*', '.ENV'), true);
    assert.equal(matchRolePathGlob('**/.env*', 'src/.Env'), true);
    assert.equal(checkRoleWriteBoundary('coder', 'src/.ENV').allowed, false);
  } else {
    assert.equal(matchRolePathGlob('.env*', '.ENV'), false);
    assert.equal(checkRoleWriteBoundary('coder', 'src/.ENV').allowed, true);
  }
});

test('role-registry: bare * glob matches within one segment only', () => {
  assert.equal(matchRolePathGlob('*', 'a'), true);
  assert.equal(matchRolePathGlob('*', 'a/b'), false);
  assert.equal(matchRolePathGlob('**', 'a/b'), true);
  assert.equal(matchRolePathGlob('src/*', 'src/a'), true);
  assert.equal(matchRolePathGlob('src/*', 'src/a/b'), false);
});

test('role-registry: default MCP RBAC grants match the intentional widened role matrix', () => {
  const roles = buildDefaultMcpGatewayRoles();
  assert.deepEqual(roles.orchestrator.allow, ['*']);
  assert.equal(roles.orchestrator.deny.includes('dangerous_system_exec'), true);
  assert.equal(roles.tester.allow.includes('execute_command'), true);
  assert.deepEqual([...roles.planner.allow].sort(), [...roles.architect.allow].sort());
  assert.deepEqual([...roles.admin.allow].sort(), [...roles.governor.allow].sort());
});

test('role-registry: downstream consumers match single source exports and aliases', () => {
  assert.deepEqual(DEFAULT_AGENT_CONTRACTS, buildDefaultAgentContracts());
  assert.deepEqual(STRICT_READONLY_ROLES, roleRegistry.STRICT_READONLY_ROLES);
  assert.deepEqual(READONLY_AGENT_ROLES, roleRegistry.READONLY_AGENT_ROLES);
  assert.deepEqual(DEFAULT_GATEWAY_POLICY.roles, buildDefaultMcpGatewayRoles());
  assert.deepEqual(DEFAULT_AGENT_CONTRACTS.globalForbiddenPaths, [...GLOBAL_FORBIDDEN_PATHS]);

  // MCP gateway accepts canonical alias
  const mcpRes = evaluateMcpCall({ role: 'implementer', tool: 'write_file', args: { path: 'src/a.mjs' } });
  assert.equal(mcpRes.allowed, true);

  // Ticket router resolves role perspective & budgets from single source
  assert.equal(getRolePerspective('implementer'), 'CODER_FOCUS');
  assert.equal(getRoleTokenBudget('implementer'), 8000);
  assert.equal(getRoleTokenBudget('tester'), 5000);
  const projected = projectRolePerspective('implementer', []);
  assert.equal(projected.perspective, PERSPECTIVES.CODER_FOCUS);

  // Workflow L0 readonly MCP tools propagate cleanly to gateway L0 & readonly roles
  assert.deepEqual([...roleRegistry.WORKFLOW_READONLY_MCP_TOOLS], [
    'dag_status',
    'dag_plan_preview',
    'ticket_distill',
    'heal_diagnose',
    'prescriptions_query',
    'worktree_list',
    'gate_check',
  ]);
  for (const tool of roleRegistry.WORKFLOW_READONLY_MCP_TOOLS) {
    assert.ok(DEFAULT_GATEWAY_POLICY.levels.L0.includes(tool), `${tool} missing in L0`);
    assert.equal(evaluateMcpCall({ role: 'independent-reviewer', tool }).allowed, true, `independent-reviewer should allow ${tool}`);
    assert.equal(evaluateMcpCall({ role: 'planner', tool }).allowed, true, `planner should allow ${tool}`);
  }

  // Workflow L1 approval & write MCP tools propagate cleanly to gateway L1 & role RBAC
  assert.deepEqual([...roleRegistry.WORKFLOW_APPROVAL_MCP_TOOLS], ['dag_approve', 'dag_reject']);
  assert.deepEqual([...roleRegistry.WORKFLOW_WRITE_MCP_TOOLS], ['handoff_create']);
  for (const tool of [...roleRegistry.WORKFLOW_APPROVAL_MCP_TOOLS, ...roleRegistry.WORKFLOW_WRITE_MCP_TOOLS]) {
    assert.ok(DEFAULT_GATEWAY_POLICY.levels.L1.includes(tool), `${tool} missing in L1`);
  }
  assert.equal(evaluateMcpCall({ role: 'governor', tool: 'dag_approve' }).allowed, true);
  assert.equal(evaluateMcpCall({ role: 'orchestrator', tool: 'dag_reject' }).allowed, true);
  assert.equal(evaluateMcpCall({ role: 'coder', tool: 'dag_approve' }).allowed, false);
  assert.equal(evaluateMcpCall({ role: 'independent-reviewer', tool: 'handoff_create' }).allowed, false);
});
