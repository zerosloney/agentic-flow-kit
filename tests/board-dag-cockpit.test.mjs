import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTmp } from './helpers/tmp.mjs';
import {
  isValidDagRunId,
  buildTopologyLayers,
  scanDagRuns,
  getDagRunDetail,
  listDagWorktrees,
  abortDagRunSafe,
  approveDagNodeSafe,
  rejectDagNodeSafe,
  pruneDagWorktreesSafe,
  DAG_RUNS_REL,
  DAG_WORKTREES_REL,
} from '../templates/engine/.agents/scripts/board-dag-cockpit.mjs';
import { createBudgetState, recordNodeBudgetUsage } from '../src/workflow/dag/budget.mjs';

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function makeGitRepo() {
  const dir = makeTmp('flow-kit-cockpit-');
  git(['init', '-q'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Cockpit Test'], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# cockpit\n', 'utf8');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  return dir;
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

test('isValidDagRunId enforces strict whitelist and blocks path traversal', () => {
  assert.equal(isValidDagRunId('dag-1730000-abc123'), true);
  assert.equal(isValidDagRunId('run_2026.12.01-1'), true);
  assert.equal(isValidDagRunId(''), false);
  assert.equal(isValidDagRunId('.'), false);
  assert.equal(isValidDagRunId('..'), false);
  assert.equal(isValidDagRunId('../etc/passwd'), false);
  assert.equal(isValidDagRunId('a/b'), false);
  assert.equal(isValidDagRunId('a\\b'), false);
  assert.equal(isValidDagRunId('bad id'), false);
  assert.equal(isValidDagRunId('a'.repeat(81)), false);
});

test('buildTopologyLayers computes Fork/Join layers cleanly and handles fallback', () => {
  const topo = buildTopologyLayers({
    nodes: [
      { id: 'plan', dependsOn: [] },
      { id: 'coder-a', dependsOn: ['plan'] },
      { id: 'coder-b', dependsOn: ['plan'] },
      { id: 'review', dependsOn: ['coder-a', 'coder-b'] },
    ],
  });
  assert.equal(topo.nodeCount, 4);
  assert.deepEqual(topo.layers, [['plan'], ['coder-a', 'coder-b'], ['review']]);
  assert.equal(topo.edges.length, 4);

  // 兜底损坏环路不死循环
  const cyclic = buildTopologyLayers({
    nodes: [
      { id: 'x', dependsOn: ['y'] },
      { id: 'y', dependsOn: ['x'] },
    ],
  });
  assert.equal(cyclic.layers.length, 1);
  assert.deepEqual(cyclic.layers[0].sort(), ['x', 'y']);
});

test('scanDagRuns and getDagRunDetail aggregate snapshots, tickets, self-healing, and worktrees', async () => {
  const repo = makeGitRepo();
  const runsDir = path.join(repo, DAG_RUNS_REL);
  fs.mkdirSync(runsDir, { recursive: true });

  // 损坏快照应容错跳过
  fs.writeFileSync(path.join(runsDir, 'corrupt.json'), '{not valid json', 'utf8');

  const runId = 'dag-20261201-demo01';
  writeJson(path.join(runsDir, `${runId}.json`), {
    runId,
    pipeline: 'feature-delivery',
    pipelineVersion: 1,
    status: 'FAILED',
    startedAt: '2026-12-01T01:00:00.000Z',
    updatedAt: '2026-12-01T01:05:00.000Z',
    maxConcurrency: 2,
    pipelineDefinition: {
      name: 'feature-delivery',
      version: 1,
      maxConcurrency: 2,
      nodes: [
        { id: 'arch', role: 'architect', title: 'Design', action: 'noop', dependsOn: [] },
        { id: 'code-a', role: 'coder', title: 'Impl A', action: 'run-script', dependsOn: ['arch'] },
        { id: 'code-b', role: 'coder', title: 'Impl B', action: 'run-script', dependsOn: ['arch'] },
      ],
    },
    nodes: {
      arch: { id: 'arch', role: 'architect', status: 'COMPLETED', healed: false, touchedFiles: [] },
      'code-a': { id: 'code-a', role: 'coder', status: 'COMPLETED', healed: true, healingPlanId: 'heal-1', touchedFiles: ['src/a.mjs'], mergeOutcome: 'fast_apply' },
      'code-b': { id: 'code-b', role: 'coder', status: 'BLOCKED', blockReason: 'WORKTREE_MERGE_CONFLICT', touchedFiles: ['src/a.mjs'], mergeOutcome: 'conflict' },
    },
    selfHealing: { enabled: true, totalAttempts: 1 },
    isolation: { enabled: true, strategy: 'fail-fast', mergesCount: 2, conflictsCount: 1 },
    history: [],
  });

  // 工单
  writeJson(path.join(runsDir, runId, 'tickets', 'tkt-code-a.json'), {
    ticketId: 'tkt-code-a',
    nodeId: 'code-a',
    role: 'coder',
    status: 'COMPLETED',
    distilledContext: {
      perspective: 'coder_focus',
      budgetMetrics: { currentChars: 1200, budgetLimit: 8000, truncated: false },
    },
  });

  // 自愈记录
  writeJson(path.join(runsDir, runId, 'self-healing', 'code-a-a1.json'), {
    targetNodeId: 'code-a',
    attempt: 1,
    planId: 'heal-1',
    category: 'ASSERTION_OR_TEST_FAILURE',
    status: 'healed',
    signatures: ['AssertionError: expected 1 to equal 2'],
    createdAt: '2026-12-01T01:02:00.000Z',
  });

  // Worktree 合并账本
  writeJson(path.join(runsDir, runId, 'worktrees', 'merges.json'), {
    runId,
    baseCommit: 'abcdef1234567',
    strategy: 'fail-fast',
    merges: [
      { nodeId: 'code-a', role: 'coder', outcome: 'fast_apply', touchedFiles: ['src/a.mjs'], autoMergedFiles: [], conflicts: [] },
      {
        nodeId: 'code-b',
        role: 'coder',
        outcome: 'conflict',
        touchedFiles: ['src/a.mjs'],
        autoMergedFiles: [],
        conflicts: [{ file: 'src/a.mjs', previousOwner: 'code-a', conflictCount: 1, preview: '<<<<<<< main\n=======\n>>>>>>>' }],
      },
    ],
  });

  const scanned = scanDagRuns(repo);
  assert.equal(scanned.runs.length, 1);
  assert.equal(scanned.summary.total, 1);
  assert.equal(scanned.summary.failed, 1);
  assert.equal(scanned.summary.healedTotal, 1);
  assert.equal(scanned.summary.conflictsTotal, 1);
  assert.equal(scanned.runs[0].ticketsCount, 1);
  assert.equal(scanned.runs[0].healingCount, 1);
  assert.equal(scanned.runs[0].worktreeConflictsCount, 1);

  const detail = await getDagRunDetail(repo, runId);
  assert.ok(detail);
  assert.deepEqual(detail.topology.layers, [['arch'], ['code-a', 'code-b']]);
  assert.equal(detail.tickets.length, 1);
  assert.equal(detail.selfHealing.length, 1);
  assert.equal(detail.worktree.merges.length, 2);
  assert.equal(detail.nodes['code-a'].ticketId, 'tkt-code-a');
  assert.equal(detail.nodes['code-b'].mergeRecord.outcome, 'conflict');
});

test('abortDagRunSafe skips active worktrees for RUNNING snapshots and cleans SUSPENDED ones', async () => {
  const repo = makeGitRepo();
  const baseCommit = git(['rev-parse', 'HEAD'], repo);
  const runsDir = path.join(repo, DAG_RUNS_REL);

  const runId = 'dag-20261201-abort01';
  const wtActive = path.join(repo, DAG_WORKTREES_REL, runId, 'coder-active');
  const wtConflicted = path.join(repo, DAG_WORKTREES_REL, runId, 'coder-conflicted');
  fs.mkdirSync(path.dirname(wtActive), { recursive: true });
  git(['worktree', 'add', '--detach', wtActive, baseCommit], repo);
  git(['worktree', 'add', '--detach', wtConflicted, baseCommit], repo);

  writeJson(path.join(runsDir, `${runId}.json`), {
    runId,
    pipeline: 'abort-test',
    status: 'RUNNING',
    nodes: {
      'coder-active': { id: 'coder-active', role: 'coder', status: 'RUNNING' },
      'coder-conflicted': { id: 'coder-conflicted', role: 'coder', status: 'BLOCKED' },
    },
    history: [],
  });
  writeJson(path.join(runsDir, runId, 'worktrees', 'manifest.json'), {
    runId,
    baseCommit,
    worktrees: {
      'coder-active': { runId, nodeId: 'coder-active', baseCommit, worktreePath: wtActive, status: 'active' },
      'coder-conflicted': { runId, nodeId: 'coder-conflicted', baseCommit, worktreePath: wtConflicted, status: 'conflicted' },
    },
  });

  // 1. 中止 RUNNING Run：快照标为 ABORTED，但引擎可能仍在 active worktree 内执行节点，跳过删除
  const aborted = await abortDagRunSafe(repo, runId, { reason: 'operator stop' });
  assert.equal(aborted.ok, true);
  assert.equal(aborted.status, 'ABORTED');
  assert.equal(aborted.cleanedWorktrees, 0);
  assert.equal(aborted.skippedWorktrees.length, 1);
  assert.equal(aborted.skippedWorktrees[0].nodeId, 'coder-active');
  assert.equal(aborted.skippedWorktrees[0].worktreePath, wtActive);
  assert.ok(aborted.worktreeSkipReason);
  assert.equal(fs.existsSync(wtActive), true);
  assert.equal(fs.existsSync(wtConflicted), true);

  // 2. 对已终态 ABORTED 的 Run 再次中止应返回 409
  const again = await abortDagRunSafe(repo, runId);
  assert.equal(again.ok, false);
  assert.equal(again.statusCode, 409);

  // 3. 中止 SUSPENDED Run：无活引擎持有，active worktree 照常清理
  const suspRunId = 'dag-20261201-susp01';
  const wtSusp = path.join(repo, DAG_WORKTREES_REL, suspRunId, 'coder-susp');
  fs.mkdirSync(path.dirname(wtSusp), { recursive: true });
  git(['worktree', 'add', '--detach', wtSusp, baseCommit], repo);
  writeJson(path.join(runsDir, `${suspRunId}.json`), {
    runId: suspRunId,
    pipeline: 'abort-suspended',
    status: 'SUSPENDED',
    nodes: { 'coder-susp': { id: 'coder-susp', role: 'coder', status: 'RUNNING' } },
    history: [],
  });
  writeJson(path.join(runsDir, suspRunId, 'worktrees', 'manifest.json'), {
    runId: suspRunId,
    baseCommit,
    worktrees: {
      'coder-susp': { runId: suspRunId, nodeId: 'coder-susp', baseCommit, worktreePath: wtSusp, status: 'active' },
    },
  });

  const suspended = await abortDagRunSafe(repo, suspRunId);
  assert.equal(suspended.ok, true);
  assert.equal(suspended.cleanedWorktrees, 1);
  assert.deepEqual(suspended.skippedWorktrees, []);
  assert.equal(fs.existsSync(wtSusp), false);

  // 4. prune 指定 runId：RUNNING 快照的 active worktree 进 skippedActive，不删
  const liveRunId = 'dag-20261201-live01';
  const wtLive = path.join(repo, DAG_WORKTREES_REL, liveRunId, 'coder-live');
  fs.mkdirSync(path.dirname(wtLive), { recursive: true });
  git(['worktree', 'add', '--detach', wtLive, baseCommit], repo);
  writeJson(path.join(runsDir, `${liveRunId}.json`), {
    runId: liveRunId,
    pipeline: 'prune-live',
    status: 'RUNNING',
    nodes: { 'coder-live': { id: 'coder-live', role: 'coder', status: 'RUNNING' } },
    history: [],
  });
  writeJson(path.join(runsDir, liveRunId, 'worktrees', 'manifest.json'), {
    runId: liveRunId,
    baseCommit,
    worktrees: {
      'coder-live': { runId: liveRunId, nodeId: 'coder-live', baseCommit, worktreePath: wtLive, status: 'active' },
    },
  });

  const pruneLive = await pruneDagWorktreesSafe(repo, { runId: liveRunId, all: true });
  assert.equal(pruneLive.ok, true);
  assert.equal(pruneLive.pruned.length, 0);
  assert.equal(pruneLive.skippedActive.length, 1);
  assert.equal(pruneLive.skippedActive[0].nodeId, 'coder-live');
  assert.equal(fs.existsSync(wtLive), true);

  // 5. 同一 run 快照转为 ABORTED 后，残留 active worktree 可被 prune 回收
  writeJson(path.join(runsDir, `${liveRunId}.json`), {
    runId: liveRunId,
    pipeline: 'prune-live',
    status: 'ABORTED',
    nodes: { 'coder-live': { id: 'coder-live', role: 'coder', status: 'SKIPPED' } },
    history: [],
  });
  const pruneAfterAbort = await pruneDagWorktreesSafe(repo, { runId: liveRunId, all: true });
  assert.equal(pruneAfterAbort.ok, true);
  assert.equal(pruneAfterAbort.pruned.length, 1);
  assert.equal(pruneAfterAbort.skippedActive.length, 0);
  assert.equal(fs.existsSync(wtLive), false);

  // 6. dryRun 结果同样携带 skippedActive
  const dry = await pruneDagWorktreesSafe(repo, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.candidates.length, 1);
  assert.equal(dry.candidates[0].nodeId, 'coder-conflicted');
  assert.equal(dry.skippedActive.length, 0);
  assert.equal(fs.existsSync(wtConflicted), true);

  // 7. 实际 prune 彻底清空剩余残留（第 1 步跳过的 coder-active 随快照转 ABORTED 一并回收）
  const pruned = await pruneDagWorktreesSafe(repo, { all: true });
  assert.equal(pruned.ok, true);
  assert.equal(pruned.pruned.length, 2);
  assert.equal(fs.existsSync(wtActive), false);
  assert.equal(fs.existsSync(wtConflicted), false);

  const after = await listDagWorktrees(repo);
  assert.equal(after.length, 0);
});

test('board-dag-cockpit surfaces AWAITING_APPROVAL/REJECTED/budget/writeScope/fanOut and supports approveDagNodeSafe/rejectDagNodeSafe', async () => {
  const repo = makeGitRepo();
  const runsDir = path.join(repo, DAG_RUNS_REL);

  const approveRunId = 'dag-20261203-approve01';
  const budgetState = createBudgetState({ degraded: true });
  recordNodeBudgetUsage(budgetState, 'plan', {
    durationMs: 1200,
    usage: { totalTokens: 8500, costUsd: 0.42 },
  });
  writeJson(path.join(runsDir, `${approveRunId}.json`), {
    runId: approveRunId,
    pipeline: 'approved-delivery',
    status: 'SUSPENDED',
    startedAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:01:00.000Z',
    pipelineDefinition: {
      name: 'approved-delivery',
      version: 1,
      nodes: [
        { id: 'plan', role: 'architect', title: 'Plan', action: 'work-order', dependsOn: [] },
        {
          id: 'gate-human',
          role: 'governor',
          title: 'Human Approval',
          action: 'human-approval',
          approval: { prompt: 'Confirm release', requiredApprover: 'lead-dev' },
          dependsOn: ['plan'],
        },
        { id: 'ship', role: 'coder', title: 'Ship', action: 'work-order', writeScope: ['src/**'], dependsOn: ['gate-human'] },
      ],
    },
    nodes: {
      plan: { id: 'plan', role: 'architect', status: 'COMPLETED', fanOutExpanded: true, fanOutChildren: ['plan__shard_0', 'plan__shard_1'] },
      'gate-human': {
        id: 'gate-human',
        role: 'governor',
        status: 'AWAITING_APPROVAL',
        approval: { status: 'pending', prompt: 'Confirm release', requiredApprover: 'lead-dev' },
      },
      ship: { id: 'ship', role: 'coder', status: 'PENDING', skippedByCondition: false },
    },
    budget: {
      config: { maxTokens: 10000, degradeAtRatio: 0.8 },
      state: budgetState,
    },
    writeScopeConflicts: [{ a: 'ship', b: 'other', patterns: ['src/**'] }],
    ticketIds: { 'gate-human': 'tkt-gate' },
    history: [],
  });
  writeJson(path.join(runsDir, approveRunId, 'tickets', 'tkt-gate.json'), {
    ticketId: 'tkt-gate',
    nodeId: 'gate-human',
    role: 'governor',
    status: 'READY',
  });

  const scan = scanDagRuns(repo);
  assert.equal(scan.summary.awaitingApprovalTotal, 1);
  assert.equal(scan.runs[0].pendingApprovalsCount, 1);
  assert.equal(scan.runs[0].writeScopeConflictsCount, 1);
  assert.equal(scan.runs[0].budget.degraded, true);
  assert.equal(scan.runs[0].budget.totalTokens, 8500);
  assert.equal(scan.runs[0].budget.totalCostUsd, 0.42);
  assert.equal(scan.runs[0].budget.totalDurationMs, 1200);
  assert.equal(scan.runs[0].nodeStats.fanOutShards, 2);

  const detail = await getDagRunDetail(repo, approveRunId);
  assert.equal(detail.pendingApprovals.length, 1);
  assert.equal(detail.pendingApprovals[0].nodeId, 'gate-human');
  assert.equal(detail.writeScopeConflicts.length, 1);
  assert.deepEqual(detail.nodes.ship.writeScope, ['src/**']);

  // 错误审批人应被拦截 (400)
  const wrongApprover = approveDagNodeSafe(repo, approveRunId, 'gate-human', { approver: 'someone-else' });
  assert.equal(wrongApprover.ok, false);
  assert.equal(wrongApprover.statusCode, 400);

  // 正确审批人批准成功并同步工单
  const approved = approveDagNodeSafe(repo, approveRunId, 'gate-human', { approver: 'lead-dev', comment: 'LGTM' });
  assert.equal(approved.ok, true);
  assert.equal(approved.decision, 'approved');
  const updatedTicket = JSON.parse(fs.readFileSync(path.join(runsDir, approveRunId, 'tickets', 'tkt-gate.json'), 'utf8'));
  assert.equal(updatedTicket.status, 'COMPLETED');

  // 驳回分支：节点转 REJECTED，下游 PENDING 节点转 SKIPPED，Run 转 REJECTED 终态
  const rejectRunId = 'dag-20261203-reject01';
  const rejectBudgetState = createBudgetState({ exceeded: true });
  recordNodeBudgetUsage(rejectBudgetState, 'gate-human', {
    usage: { totalTokens: 150, costUsd: 0.1 },
  });
  writeJson(path.join(runsDir, `${rejectRunId}.json`), {
    runId: rejectRunId,
    pipeline: 'approved-delivery',
    status: 'SUSPENDED',
    pipelineDefinition: {
      name: 'approved-delivery',
      version: 1,
      nodes: [
        { id: 'gate-human', role: 'governor', title: 'Gate', action: 'human-approval', dependsOn: [] },
        { id: 'ship', role: 'coder', title: 'Ship', action: 'work-order', dependsOn: ['gate-human'] },
      ],
    },
    nodes: {
      'gate-human': { id: 'gate-human', role: 'governor', status: 'AWAITING_APPROVAL', approval: { status: 'pending' } },
      ship: { id: 'ship', role: 'coder', status: 'PENDING' },
    },
    budget: {
      config: { maxTokens: 100 },
      state: rejectBudgetState,
    },
    history: [],
  });

  const rejected = rejectDagNodeSafe(repo, rejectRunId, 'gate-human', { approver: 'lead-dev', comment: 'Need fix' });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(rejected.decision, 'rejected');

  const scanAfter = scanDagRuns(repo);
  assert.equal(scanAfter.summary.rejected, 1);
  assert.equal(scanAfter.summary.budgetExceededTotal, 1);
  assert.equal(scanAfter.runs.find((r) => r.runId === rejectRunId).budget.totalTokens, 150);

  const rejectDetail = await getDagRunDetail(repo, rejectRunId);
  assert.equal(rejectDetail.snapshot.status, 'REJECTED');
  assert.equal(rejectDetail.nodes['gate-human'].status, 'REJECTED');
  assert.equal(rejectDetail.nodes.ship.status, 'SKIPPED');
});
