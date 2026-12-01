import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  FAILURE_CATEGORIES,
  HEALING_STATUS,
  FailureClassifier,
  HealingOscillationGuard,
  HealingPlanGenerator,
  HealingSubgraphInjector,
  saveHealingRecord,
  readSelfHealingRecords,
} from '../src/workflow/self-healing.mjs';

test('FailureClassifier: accurately classifies syntax and module errors', () => {
  const stderr = `
    SyntaxError: Unexpected token 'export'
        at wrapSafe (node:internal/modules/cjs/loader:1281:18)
        at Module._compile (node:internal/modules/cjs/loader:1321:27)
  `;
  const result = FailureClassifier.classify({
    error: new Error("Cannot find module './helpers.mjs'"),
    stderr,
  });

  assert.equal(result.category, FAILURE_CATEGORIES.SYNTAX_OR_TYPE_ERROR);
  assert.equal(result.isHealable, true);
  assert.ok(result.signatures.length > 0);
  assert.ok(result.confidence >= 0.9);
});

test('FailureClassifier: accurately classifies test assertion failures', () => {
  const stdout = `
    ✖ test suite > user service > should validate permissions
      AssertionError [ERR_ASSERTION]: Expected 'editor' to strictly equal 'admin'
        at TestContext.<anonymous> (tests/auth.test.mjs:42:12)
  `;
  const result = FailureClassifier.classify({
    stdout,
    error: new Error('Command failed: npm test'),
  });

  assert.equal(result.category, FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE);
  assert.equal(result.isHealable, true);
  assert.ok(result.failingFiles.includes('tests/auth.test.mjs'));
  assert.ok(result.signatures.some(s => s.includes('ERR_ASSERTION')));
});

test('FailureClassifier: accurately classifies gateway drift and boundary violations', () => {
  const result = FailureClassifier.classify({
    error: new Error('GATEWAY_DRIFT_EXCEEDED: agent modified files outside boundary'),
    rejectReasons: ['Modified files [src/secret.mjs] violate role boundary for coder'],
  });

  assert.equal(result.category, FAILURE_CATEGORIES.GATEWAY_OR_BOUNDARY_VIOLATION);
  assert.equal(result.isHealable, true);
  assert.ok(result.signatures.length > 0);
});

test('FailureClassifier: accurately identifies transient network/resource failures as non-healable', () => {
  const stderr = 'connect ETIMEDOUT 192.168.1.1:443';
  const result = FailureClassifier.classify({
    error: new Error('Network request timed out after 30000ms'),
    stderr,
  });

  assert.equal(result.category, FAILURE_CATEGORIES.TRANSIENT_OR_ENVIRONMENT);
  assert.equal(result.isHealable, false); // 不走代码自愈，只走常规重试
});

test('FailureClassifier: falls back to unclassifiable fatal for unknown crashes', () => {
  const result = FailureClassifier.classify({
    error: new Error('Core dump aborted with code 139'),
  });

  assert.equal(result.category, FAILURE_CATEGORIES.UNCLASSIFIABLE_FATAL);
  assert.equal(result.isHealable, false);
});

test('HealingOscillationGuard: enforces maxDepth and pipelineBudget limits', () => {
  const guard = new HealingOscillationGuard({ maxDepth: 2, maxPipelineBudget: 3 });

  // 节点 coder-1 允许前两次自愈
  const check1 = guard.canHeal({ nodeId: 'coder-1' });
  assert.equal(check1.allowed, true);
  guard.recordAttempt({ nodeId: 'coder-1', signatures: ['Error: A'] });

  const check2 = guard.canHeal({ nodeId: 'coder-1' });
  assert.equal(check2.allowed, true);
  guard.recordAttempt({ nodeId: 'coder-1', signatures: ['Error: B'] });

  // 超过 maxDepth 限制
  const check3 = guard.canHeal({ nodeId: 'coder-1' });
  assert.equal(check3.allowed, false);
  assert.ok(check3.reason.includes('NODE_MAX_DEPTH_EXCEEDED'));

  // 另一节点 coder-2 允许第 3 次（流水线累计到达 3）
  const checkOther = guard.canHeal({ nodeId: 'coder-2' });
  assert.equal(checkOther.allowed, true);
  guard.recordAttempt({ nodeId: 'coder-2', signatures: ['Error: C'] });

  // 此时流水线总预算到达 3，任何节点都不再允许
  const checkBudget = guard.canHeal({ nodeId: 'coder-2' });
  assert.equal(checkBudget.allowed, false);
  assert.ok(checkBudget.reason.includes('PIPELINE_BUDGET_EXCEEDED'));
});

test('HealingOscillationGuard: detects identical failure signature stalling', () => {
  const guard = new HealingOscillationGuard({ maxDepth: 3, maxPipelineBudget: 5 });

  guard.recordAttempt({
    nodeId: 'tester-1',
    signatures: ['AssertionError: expected true to be false'],
    diffText: 'diff --git a/index.mjs b/index.mjs\n+ const a = 1;',
  });

  // 第二次报错签名完全一致 -> 判定为无效原地死循环震荡
  const osc = guard.isOscillating({
    nodeId: 'tester-1',
    signatures: ['AssertionError: expected true to be false'],
    diffText: 'diff --git a/index.mjs b/index.mjs\n+ const a = 2;',
  });

  assert.equal(osc.oscillating, true);
  assert.equal(osc.type, 'SAME_SIGNATURE_STALL');
});

test('HealingOscillationGuard: detects duplicate diff patch cycle', () => {
  const guard = new HealingOscillationGuard({ maxDepth: 3, maxPipelineBudget: 5 });

  const diffPatch = 'diff --git a/src/a.mjs b/src/a.mjs\n+ export const val = 42;';
  guard.recordAttempt({
    nodeId: 'tester-1',
    signatures: ['Error 1'],
    diffText: diffPatch,
  });

  // 第二次产生了完全一样的补丁内容
  const osc = guard.isOscillating({
    nodeId: 'tester-1',
    signatures: ['Error 2 different message'],
    diffText: diffPatch,
  });

  assert.equal(osc.oscillating, true);
  assert.equal(osc.type, 'DUPLICATE_DIFF_CYCLE');
});

test('HealingPlanGenerator and HealingSubgraphInjector: generate plans and build dynamic subnodes', () => {
  const node = {
    id: 'test-node',
    role: 'tester',
    dependsOn: ['coder-node'],
  };

  const classification = {
    category: FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE,
    signatures: ['AssertionError: expected foo to equal bar'],
    failingFiles: ['src/foo.mjs', 'tests/foo.test.mjs'],
  };

  const plan = HealingPlanGenerator.generatePlan({
    runId: 'run-123',
    node,
    classification,
    attempt: 1,
  });

  assert.ok(plan.planId.startsWith('heal-test-node-a1'));
  assert.equal(plan.targetNodeId, 'test-node');
  assert.equal(plan.prescribedRole, 'coder');
  assert.ok(plan.remediationPrompt.includes('自愈指令'));

  // 动态构建诊断和修复子节点
  const { diagNode, fixNode } = HealingSubgraphInjector.buildHealingSubnodes({
    targetNode: node,
    plan,
  });

  assert.equal(diagNode.id, 'heal-diag-test-node-a1');
  assert.equal(diagNode.role, 'architect');
  assert.deepEqual(diagNode.dependsOn, ['coder-node']);

  assert.equal(fixNode.id, 'heal-fix-test-node-a1');
  assert.equal(fixNode.role, 'coder');
  assert.deepEqual(fixNode.dependsOn, ['heal-diag-test-node-a1']);

  // 测试结果缝合
  const dagContext = { nodeResults: {} };
  const spliced = HealingSubgraphInjector.spliceResults({
    originalNode: node,
    healingResult: {
      planId: plan.planId,
      attempt: 1,
      artifacts: ['src/foo.mjs'],
      output: 'All tests passed after patch.',
    },
    dagContext,
  });

  assert.equal(spliced.healed, true);
  assert.equal(spliced.status, 'COMPLETED');
  assert.deepEqual(dagContext.nodeResults['test-node'], spliced);

  // Map 载体同样生效（引擎传入的 this.nodeStates 就是 Map）
  const mapContext = { nodeResults: new Map() };
  const splicedIntoMap = HealingSubgraphInjector.spliceResults({
    originalNode: node,
    healingResult: {
      planId: plan.planId,
      attempt: 1,
      artifacts: ['src/foo.mjs'],
    },
    dagContext: mapContext,
  });
  const fromMap = mapContext.nodeResults.get('test-node');
  assert.ok(fromMap, 'Map-backed nodeResults must receive the spliced result via set()');
  assert.equal(fromMap, splicedIntoMap);
  assert.equal(fromMap.healed, true);
  assert.equal(fromMap.healingPlanId, plan.planId);
});

test('saveHealingRecord and readSelfHealingRecords: persists records atomically and loads them back', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-heal-test-'));
  try {
    const record1 = {
      targetNodeId: 'node-a',
      attempt: 1,
      category: FAILURE_CATEGORIES.SYNTAX_OR_TYPE_ERROR,
      createdAt: '2026-12-01T00:00:01.000Z',
    };
    const record2 = {
      targetNodeId: 'node-b',
      attempt: 1,
      category: FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE,
      createdAt: '2026-12-01T00:00:02.000Z',
    };

    saveHealingRecord(tmpDir, 'run-abc', record1);
    saveHealingRecord(tmpDir, 'run-abc', record2);

    const loaded = readSelfHealingRecords(tmpDir, 'run-abc');
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].targetNodeId, 'node-a');
    assert.equal(loaded[1].targetNodeId, 'node-b');

    // 原子写：落盘后不得残留 .tmp 中间文件
    const healingDir = path.join(tmpDir, '.agents', 'cache', 'dag-runs', 'run-abc', 'self-healing');
    assert.deepEqual(
      fs.readdirSync(healingDir).filter((f) => f.endsWith('.tmp')),
      [],
      'atomic write must not leave .tmp leftovers',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
