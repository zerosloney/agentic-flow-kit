import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { DagEngine, NODE_STATUS, RUN_STATUS } from '../src/workflow/dag-engine.mjs';
import { FAILURE_CATEGORIES, HEALING_STATUS, readSelfHealingRecords } from '../src/workflow/self-healing.mjs';

function createTempWorkspace() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-dag-heal-'));
  const dotGit = path.join(tmp, '.git');
  fs.mkdirSync(dotGit, { recursive: true });
  fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf-8');

  // 创建必要目录与初始物理工件以通过交接校验
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'docs', 'spec.md'), '# Architecture Spec\n', 'utf-8');
  fs.writeFileSync(path.join(tmp, 'src', 'auth.mjs'), 'export function role() { return "guest"; }\n', 'utf-8');

  return tmp;
}

test('DagEngine + SelfHealing: default executor records SKIPPED instead of injecting doomed diag/fix subnodes', async () => {
  const target = createTempWorkspace();
  try {
    // 默认执行器的 run-script 语义需要真实 git 仓库做文件沙箱校验
    spawnSync('git', ['init', '-q'], { cwd: target });

    const engine = new DagEngine({
      target,
      dag: {
        name: 'default-executor-self-heal',
        version: '1.0.0',
        nodes: [
          {
            id: 'script-node',
            role: 'coder',
            action: 'run-script',
            command: `"${process.execPath}" -e "console.error('AssertionError [ERR_ASSERTION]: Expected 1 to strictly equal 2'); process.exit(1);"`,
          },
        ],
      },
      selfHeal: { enabled: true, maxDepth: 1, maxBudget: 3 },
    });

    const result = await engine.run();

    assert.equal(result.status, RUN_STATUS.FAILED);
    const scriptState = engine.nodeStates.get('script-node');
    assert.equal(scriptState.status, NODE_STATUS.FAILED);
    assert.ok(
      !JSON.stringify(result).includes('Unknown DAG node action'),
      'no misleading unknown-action fatal may remain anywhere in the run result',
    );

    // 自愈记录：SKIPPED、说明需要 agent 驱动执行器、history 有 selfHealingSkipped
    const memoryRecords = engine.getSelfHealingRecords();
    assert.equal(memoryRecords.length, 1);
    assert.equal(memoryRecords[0].status, HEALING_STATUS.SKIPPED);
    assert.match(memoryRecords[0].reason, /agent-driven custom executor/);

    const diskRecords = readSelfHealingRecords(target, engine.runId);
    assert.equal(diskRecords.length, 1);
    assert.equal(diskRecords[0].status, HEALING_STATUS.SKIPPED);

    assert.ok(
      result.history.some((h) => h && h.selfHealingSkipped === true),
      'history must carry a selfHealingSkipped record',
    );

    // 不注入子节点、不消耗自愈预算
    assert.equal(engine.getSelfHealingSummary().guard.totalAttempts, 0);
    assert.ok(!JSON.stringify(result.history).includes('heal-diag-'), 'no diag subnode may be injected');
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('DagEngine + SelfHealing: automatically heals assertion failure and resumes downstream nodes', async () => {
  const target = createTempWorkspace();
  try {
    const dagSpec = {
      name: 'self-healing-e2e',
      version: '1.0.0',
      nodes: [
        {
          id: 'architect-node',
          role: 'architect',
          action: 'design',
          artifacts: ['docs/spec.md'],
        },
        {
          id: 'coder-node',
          role: 'coder',
          action: 'implement',
          dependsOn: ['architect-node'],
          artifacts: ['src/auth.mjs'],
        },
        {
          id: 'tester-node',
          role: 'tester',
          action: 'test',
          dependsOn: ['coder-node'],
          artifacts: ['src/auth.mjs'],
        },
        {
          id: 'reviewer-node',
          role: 'reviewer',
          action: 'review',
          dependsOn: ['coder-node', 'tester-node'],
          model: 'claude-3-7-sonnet',
        },
      ],
    };

    let testerAttempt = 0;
    const executedNodes = [];

    const mockExecutor = async (node, context) => {
      executedNodes.push(node.id);

      if (node.id === 'architect-node') {
        return {
          ok: true,
          artifacts: ['docs/spec.md'],
          summary: 'Designed architecture specification',
        };
      }

      if (node.id === 'coder-node') {
        return {
          ok: true,
          artifacts: ['src/auth.mjs'],
          summary: 'Implemented initial auth role logic',
          diff: 'diff --git a/src/auth.mjs b/src/auth.mjs\n+ export function role() { return "guest"; }',
        };
      }

      if (node.id === 'tester-node') {
        testerAttempt += 1;
        if (!context.isHealingVerification) {
          // 常规初次执行测试失败：单测断言失败
          return {
            ok: false,
            stderr: `
              ✖ tests/auth.test.mjs: should return superadmin
                AssertionError [ERR_ASSERTION]: Expected 'guest' to strictly equal 'superadmin'
                  at TestContext.<anonymous> (tests/auth.test.mjs:15:10)
            `,
          };
        }

        // 自愈验证阶段（isHealingVerification）：断言通过
        fs.writeFileSync(path.join(target, 'src', 'auth.mjs'), 'export function role() { return "superadmin"; }\n', 'utf-8');
        return {
          ok: true,
          stdout: '✔ tests/auth.test.mjs: all 5 tests passed',
          artifacts: ['src/auth.mjs'],
        };
      }

      // 诊断与修复动态子节点
      if (node.id.startsWith('heal-diag-tester-node')) {
        return {
          ok: true,
          output: 'Root cause: auth.mjs returns guest instead of expected superadmin',
        };
      }

      if (node.id.startsWith('heal-fix-tester-node')) {
        fs.writeFileSync(path.join(target, 'src', 'auth.mjs'), 'export function role() { return "superadmin"; }\n', 'utf-8');
        return {
          ok: true,
          artifacts: ['src/auth.mjs'],
          touchedFiles: ['src/auth.mjs'],
          output: 'Patched auth.mjs to return superadmin',
        };
      }

      if (node.id === 'reviewer-node') {
        return {
          ok: true,
          summary: 'Reviewer approved all healed implementations',
        };
      }

      return { ok: true };
    };

    const contracts = {
      $schema: 'flow-kit-agent-contracts/v1',
      version: 1,
      roles: {
        architect: {
          description: '架构设计',
          allowedDownstream: ['coder'],
          writablePaths: ['docs/**'],
          forbiddenPaths: ['src/**'],
        },
        coder: {
          description: '代码实现',
          allowedDownstream: ['tester', 'reviewer'],
          writablePaths: ['src/**', 'tests/**'],
          forbiddenPaths: ['.agents/config/**'],
        },
        tester: {
          description: '测试验证',
          allowedDownstream: ['reviewer'],
          writablePaths: ['src/**', 'tests/**'],
          forbiddenPaths: ['.agents/config/**'],
        },
        reviewer: {
          description: '质量审查',
          allowedDownstream: [],
          writablePaths: ['docs/**'],
          forbiddenPaths: ['src/**'],
        },
      },
    };

    const engine = new DagEngine({
      target,
      dag: dagSpec,
      contracts,
      executor: mockExecutor,
      selfHeal: { enabled: true, maxDepth: 1, maxBudget: 3 },
    });

    const result = await engine.run();

    assert.equal(result.status, RUN_STATUS.COMPLETED);
    const testerState = engine.nodeStates.get('tester-node');
    assert.equal(testerState.status, NODE_STATUS.COMPLETED);
    assert.equal(testerState.healed, true);
    assert.ok(testerState.healingPlanId);

    const reviewerState = engine.nodeStates.get('reviewer-node');
    assert.equal(reviewerState.status, NODE_STATUS.COMPLETED);

    // 验证自愈记录正确记录
    const records = engine.getSelfHealingRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].targetNodeId, 'tester-node');
    assert.equal(records[0].category, FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE);
    assert.equal(records[0].status, HEALING_STATUS.HEALED);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('DagEngine + SelfHealing: skips unhealable fatal failures and exits cleanly', async () => {
  const target = createTempWorkspace();
  try {
    const dagSpec = {
      name: 'unhealable-fatal',
      nodes: [
        {
          id: 'fatal-node',
          role: 'coder',
          action: 'run',
        },
      ],
    };

    const mockExecutor = async () => {
      // 致命段错误或未知系统崩溃
      return {
        ok: false,
        stderr: 'Segmentation fault (core dumped) with exit code 139',
      };
    };

    const engine = new DagEngine({
      target,
      dag: dagSpec,
      executor: mockExecutor,
      selfHeal: { enabled: true, maxDepth: 1, maxBudget: 3 },
    });

    const result = await engine.run();

    assert.equal(result.status, RUN_STATUS.FAILED);
    const state = engine.nodeStates.get('fatal-node');
    assert.equal(state.status, NODE_STATUS.FAILED);
    assert.equal(state.healed, false);
    // 没有生成自愈尝试
    assert.equal(engine.getSelfHealingRecords().length, 0);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('DagEngine + SelfHealing: detects healing oscillation and safely halts', async () => {
  const target = createTempWorkspace();
  try {
    const dagSpec = {
      name: 'oscillation-test',
      nodes: [
        {
          id: 'oscillating-node',
          role: 'coder',
          action: 'test',
        },
      ],
    };

    const mockExecutor = async (node, context) => {
      // 无论怎么修复，始终报一模一样的断言错误
      return {
        ok: false,
        stderr: 'AssertionError [ERR_ASSERTION]: Expected true to strictly equal false',
      };
    };

    const engine = new DagEngine({
      target,
      dag: dagSpec,
      executor: mockExecutor,
      selfHeal: { enabled: true, maxDepth: 2, maxBudget: 3 },
    });

    const result = await engine.run();

    assert.equal(result.status, RUN_STATUS.FAILED);
    const state = engine.nodeStates.get('oscillating-node');
    assert.equal(state.status, NODE_STATUS.FAILED);
    assert.equal(state.healed, false);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('DagEngine + SelfHealing: enforces max pipeline budget and stops healing further nodes', async () => {
  const target = createTempWorkspace();
  try {
    const dagSpec = {
      name: 'budget-test',
      nodes: [
        {
          id: 'fail-node-1',
          role: 'coder',
          action: 'run1',
        },
        {
          id: 'fail-node-2',
          role: 'coder',
          action: 'run2',
          dependsOn: ['fail-node-1'],
        },
      ],
    };

    const mockExecutor = async (node) => {
      // 模拟断言失败
      return {
        ok: false,
        stderr: `AssertionError in ${node.id}`,
      };
    };

    // 全局预算只有 1 次
    const engine = new DagEngine({
      target,
      dag: dagSpec,
      executor: mockExecutor,
      selfHeal: { enabled: true, maxDepth: 1, maxBudget: 1 },
    });

    const result = await engine.run();

    assert.equal(result.status, RUN_STATUS.FAILED);
    const summary = engine.getSelfHealingSummary();
    assert.ok(summary.guard.totalAttempts <= 1);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});
