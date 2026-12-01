import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import {
  AGENT_CONTRACTS_REL,
  AGENT_AUDIT_LOG_REL,
  DEFAULT_AGENT_CONTRACTS,
  STRICT_READONLY_ROLES,
  READONLY_AGENT_ROLES,
  normalizeModelFamily,
  isHeterogeneousModel,
  matchPathGlob,
  readAgentContracts,
  writeAgentContracts,
  initDefaultAgentContracts,
  validateAgentContractsConfig,
  enforceAgentBoundary,
  verifyAgentHandoff,
  detectAgentOscillation,
  auditWorkspaceAgentGateway,
  queryGatewayAudit,
} from '../src/governance/agent-gateway.mjs';

test('agent-gateway: model family normalization & heterogeneous comparison', () => {
  assert.equal(normalizeModelFamily('claude-3-7-sonnet'), 'claude');
  assert.equal(normalizeModelFamily('gpt-4o'), 'openai');
  assert.equal(normalizeModelFamily('o3-mini'), 'openai');
  assert.equal(normalizeModelFamily('gemini-2.0-flash'), 'gemini');
  assert.equal(normalizeModelFamily('deepseek-r1'), 'deepseek');
  assert.equal(normalizeModelFamily('qwen-2.5-coder'), 'qwen');
  assert.equal(normalizeModelFamily(''), 'unknown');

  // 同族系判定为非异构
  assert.equal(isHeterogeneousModel('claude-3-5-sonnet', 'claude-3-7-sonnet'), false);
  assert.equal(isHeterogeneousModel('gpt-4o', 'o1-preview'), false);

  // 跨族系判定为异构
  assert.equal(isHeterogeneousModel('claude-3-7-sonnet', 'gpt-4o'), true);
  assert.equal(isHeterogeneousModel('deepseek-r1', 'gemini-2.0-flash'), true);

  // 未指定或 unknown 放行
  assert.equal(isHeterogeneousModel(null, 'gpt-4o'), true);
});

test('agent-gateway: path glob matching', () => {
  assert.equal(matchPathGlob('src/**', 'src/app.mjs'), true);
  assert.equal(matchPathGlob('src/**', 'src/models/user.mjs'), true);
  assert.equal(matchPathGlob('src/**', 'tests/app.test.mjs'), false);
  assert.equal(matchPathGlob('.env*', '.env.production'), true);
  assert.equal(matchPathGlob('**/.env*', 'services/auth/.env.local'), true);
});

test('agent-gateway: contracts initialization & validation', () => {
  const tmp = makeTmp();
  assert.equal(readAgentContracts(tmp), null);

  const initRes = initDefaultAgentContracts(tmp);
  assert.equal(initRes.applied, true);

  const contracts = readAgentContracts(tmp);
  assert.ok(contracts);
  assert.equal(contracts.version, 1);
  assert.ok(contracts.roles.coder);

  // 重复初始化幂等
  const second = initDefaultAgentContracts(tmp);
  assert.equal(second.applied, false);
  assert.equal(second.reason, 'exists');

  // 配置验证
  const val = validateAgentContractsConfig(contracts);
  assert.equal(val.valid, true);
  assert.equal(val.issues.length, 0);

  // 坏配置检测
  const badVal = validateAgentContractsConfig({ roles: { bad: { writablePaths: 'not-array' } } });
  assert.equal(badVal.valid, false);
  assert.ok(badVal.issues.length > 0);
});

test('agent-gateway: path boundary enforcer blocks overreach & global secrets', () => {
  const tmp = makeTmp();
  initDefaultAgentContracts(tmp);

  // 1. 全局敏感路径拦截（哪怕 governor 试图写 .env 也会被拒）
  const envRes = enforceAgentBoundary(tmp, { role: 'governor', filePath: '.env.local' });
  assert.equal(envRes.allowed, false);
  assert.equal(envRes.code, 'GLOBAL_FORBIDDEN_PATH');

  // 2. 未注册角色拦截
  const unknownRes = enforceAgentBoundary(tmp, { role: 'rogue-bot', filePath: 'src/main.mjs' });
  assert.equal(unknownRes.allowed, false);
  assert.equal(unknownRes.code, 'UNKNOWN_AGENT_ROLE');

  // 3. Tester 角色越权修改业务源码拦截
  const testerLeak = enforceAgentBoundary(tmp, { role: 'tester', filePath: 'src/auth/token.mjs' });
  assert.equal(testerLeak.allowed, false);
  assert.equal(testerLeak.code, 'ROLE_FORBIDDEN_PATH');

  // 4. Coder 角色越权修改安全配置拦截
  const coderConfigLeak = enforceAgentBoundary(tmp, { role: 'coder', filePath: '.agents/config/runtime-defense.json' });
  assert.equal(coderConfigLeak.allowed, false);
  assert.equal(coderConfigLeak.code, 'ROLE_FORBIDDEN_PATH');

  // 5. Coder 角色在其白名单内写入源码放行
  const coderPass = enforceAgentBoundary(tmp, { role: 'coder', filePath: 'src/controllers/user.mjs' });
  assert.equal(coderPass.allowed, true);

  // 6. Reviewer 角色写背书报告放行
  const reviewerPass = enforceAgentBoundary(tmp, { role: 'reviewer', filePath: '.agents/reviews/cr-001.md' });
  assert.equal(reviewerPass.allowed, true);

  // 7. 审计日志已记录
  const audits = queryGatewayAudit(tmp);
  assert.ok(audits.length >= 4);
  const violations = queryGatewayAudit(tmp, { violationsOnly: true });
  assert.ok(violations.length >= 3);
});

test('agent-gateway: verify agent handoff topology & heterogeneous review', () => {
  const tmp = makeTmp();
  initDefaultAgentContracts(tmp);

  // 1. 同角色自交接拦截
  const selfRes = verifyAgentHandoff(tmp, { fromRole: 'coder', toRole: 'coder' });
  assert.equal(selfRes.valid, false);
  assert.equal(selfRes.code, 'SELF_HANDOFF_PROHIBITED');

  // 2. 越级跨角色非法流向拦截（例如 coder 直接跳到 governor）
  const leapRes = verifyAgentHandoff(tmp, { fromRole: 'coder', toRole: 'governor' });
  assert.equal(leapRes.valid, false);
  assert.equal(leapRes.code, 'INVALID_DOWNSTREAM_ROLE');

  // 3. 审查员同质模型自审拦截（同为 claude 模型）
  const homoRes = verifyAgentHandoff(tmp, {
    fromRole: 'coder',
    toRole: 'reviewer',
    fromModel: 'claude-3-5-sonnet',
    toModel: 'claude-3-7-sonnet',
  });
  assert.equal(homoRes.valid, false);
  assert.equal(homoRes.code, 'HOMOGENEOUS_REVIEW_REJECTED');

  // 4. 异构模型审查放行（claude vs gpt）
  const heteroRes = verifyAgentHandoff(tmp, {
    fromRole: 'coder',
    toRole: 'reviewer',
    fromModel: 'claude-3-7-sonnet',
    toModel: 'gpt-4o',
  });
  assert.equal(heteroRes.valid, true);

  // 5. 声明工件缺失拦截
  const missingArtRes = verifyAgentHandoff(tmp, {
    fromRole: 'coder',
    toRole: 'tester',
    artifacts: ['docs/non-existent-spec.md'],
  });
  assert.equal(missingArtRes.valid, false);
  assert.equal(missingArtRes.code, 'MISSING_HANDOFF_ARTIFACTS');
});

test('agent-gateway: detect oscillation and deadlock between agents', () => {
  const tmp = makeTmp();
  initDefaultAgentContracts(tmp);

  const history = [
    { fromRole: 'coder', toRole: 'reviewer' },
    { fromRole: 'reviewer', toRole: 'coder' }, // 往返 1
    { fromRole: 'coder', toRole: 'reviewer' },
    { fromRole: 'reviewer', toRole: 'coder' }, // 往返 2
    { fromRole: 'coder', toRole: 'reviewer' },
    { fromRole: 'reviewer', toRole: 'coder' }, // 往返 3 -> 触发死锁阈值
  ];

  const oscRes = detectAgentOscillation(tmp, { history, roleA: 'coder', roleB: 'reviewer', maxOscillations: 3 });
  assert.equal(oscRes.oscillationDetected, true);
  assert.equal(oscRes.count >= 3, true);
  assert.equal(oscRes.deadlock, true);
  assert.ok(oscRes.reason.includes('Ping-pong oscillation'));

  // 低频交互不触发死锁
  const calmHistory = [
    { fromRole: 'coder', toRole: 'reviewer' },
    { fromRole: 'reviewer', toRole: 'governor' },
  ];
  const calmRes = detectAgentOscillation(tmp, { history: calmHistory, roleA: 'coder', roleB: 'reviewer', maxOscillations: 3 });
  assert.equal(calmRes.deadlock, false);
});

test('agent-gateway: auditWorkspaceAgentGateway reports status and health', () => {
  const tmp = makeTmp();
  const unconfigured = auditWorkspaceAgentGateway(tmp);
  assert.equal(unconfigured.configured, false);

  initDefaultAgentContracts(tmp);
  const audit = auditWorkspaceAgentGateway(tmp);
  assert.equal(audit.configured, true);
  assert.equal(audit.valid, true);
  assert.equal(audit.violations.length, 0);
});

test('agent-gateway: corrupt contracts fail closed', () => {
  const tmp = makeTmp();
  fs.mkdirSync(path.dirname(path.join(tmp, AGENT_CONTRACTS_REL)), { recursive: true });
  fs.writeFileSync(path.join(tmp, AGENT_CONTRACTS_REL), '{bad', 'utf8');

  const boundary = enforceAgentBoundary(tmp, { role: 'coder', action: 'write', filePath: 'src/main.mjs' });
  assert.equal(boundary.allowed, false);
  assert.equal(boundary.code, 'INVALID_CONTRACTS');

  const handoff = verifyAgentHandoff(tmp, { fromRole: 'coder', toRole: 'reviewer' });
  assert.equal(handoff.valid, false);
  assert.equal(handoff.code, 'INVALID_CONTRACTS');

  const audit = auditWorkspaceAgentGateway(tmp);
  assert.equal(audit.configured, true);
  assert.equal(audit.valid, false);
  assert.ok(audit.issues.some((issue) => issue.includes('not valid JSON')));
});

test('agent-gateway: readonly roles enforce write restrictions and heterogeneous independent-reviewer handoff', () => {
  assert.deepEqual(STRICT_READONLY_ROLES, [
    'independent-reviewer',
    'pr-adjudicator',
    'ui-verifier',
  ]);
  assert.deepEqual(READONLY_AGENT_ROLES, [
    'independent-reviewer',
    'pr-adjudicator',
    'ui-verifier',
    'pr-finder',
    'pr-verifier',
  ]);
  assert.equal(Object.isFrozen(STRICT_READONLY_ROLES), true);
  assert.equal(Object.isFrozen(READONLY_AGENT_ROLES), true);

  const tmp = makeTmp();
  initDefaultAgentContracts(tmp);

  for (const role of ['independent-reviewer', 'pr-adjudicator', 'ui-verifier']) {
    for (const filePath of ['README.md', 'src/app.mjs', 'workflow/reviews.d/2026-12.md']) {
      const writeRes = enforceAgentBoundary(tmp, { role, action: 'write', filePath });
      assert.equal(writeRes.allowed, false, `${role} write to ${filePath} must be denied`);
      assert.equal(writeRes.code, 'ROLE_FORBIDDEN_PATH');

      const readRes = enforceAgentBoundary(tmp, { role, action: 'read', filePath });
      assert.equal(readRes.allowed, true, `${role} read to ${filePath} must be allowed`);
    }
  }

  const finderAllow = enforceAgentBoundary(tmp, {
    role: 'pr-finder',
    action: 'write',
    filePath: 'findings/lens.json',
  });
  assert.equal(finderAllow.allowed, true);

  const finderDeny = enforceAgentBoundary(tmp, {
    role: 'pr-finder',
    action: 'write',
    filePath: 'src/app.mjs',
  });
  assert.equal(finderDeny.allowed, false);
  assert.equal(finderDeny.code, 'ROLE_FORBIDDEN_PATH');

  const verifierAllow = enforceAgentBoundary(tmp, {
    role: 'pr-verifier',
    action: 'write',
    filePath: 'votes/v1.json',
  });
  assert.equal(verifierAllow.allowed, true);

  const verifierDeny = enforceAgentBoundary(tmp, {
    role: 'pr-verifier',
    action: 'write',
    filePath: 'tests/a.test.mjs',
  });
  assert.equal(verifierDeny.allowed, false);
  assert.equal(verifierDeny.code, 'ROLE_FORBIDDEN_PATH');

  const homoIndependent = verifyAgentHandoff(tmp, {
    fromRole: 'coder',
    toRole: 'independent-reviewer',
    fromModel: 'claude-3-5-sonnet',
    toModel: 'claude-3-7-sonnet',
  });
  assert.equal(homoIndependent.valid, false);
  assert.equal(homoIndependent.code, 'HOMOGENEOUS_REVIEW_REJECTED');

  const heteroIndependent = verifyAgentHandoff(tmp, {
    fromRole: 'coder',
    toRole: 'independent-reviewer',
    fromModel: 'claude-3-7-sonnet',
    toModel: 'gpt-4o',
  });
  assert.equal(heteroIndependent.valid, true);
});
