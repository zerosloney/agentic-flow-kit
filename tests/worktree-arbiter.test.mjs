import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTmp } from './helpers/tmp.mjs';
import {
  WorktreeSandboxManager,
  MergeArbiter,
  MERGE_STRATEGY,
  MERGE_OUTCOME,
  readWorktreeRecords,
  listManagedWorktrees,
  pruneManagedWorktrees,
} from '../src/workflow/worktree-arbiter.mjs';

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function makeGitRepo(files = {}) {
  const dir = makeTmp('flow-kit-wt-unit-');
  git(['init', '-q'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'FlowKit Test'], dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (Object.keys(files).length > 0) {
    git(['add', '-A'], dir);
    git(['commit', '-q', '-m', 'init'], dir);
  }
  return dir;
}

test('preflight rejects non-git dir, unborn HEAD, and dirty workspace by default', async () => {
  // 1. 非 Git 目录
  const plainDir = makeTmp('flow-kit-wt-nogit-');
  const mgrPlain = new WorktreeSandboxManager({ target: plainDir, runId: 'run-1' });
  await assert.rejects(() => mgrPlain.preflight(), (err) => err.code === 'WORKTREE_BASE_MISSING');

  // 2. 空 Git 仓库（无 HEAD commit）
  const unbornDir = makeGitRepo({});
  const mgrUnborn = new WorktreeSandboxManager({ target: unbornDir, runId: 'run-2' });
  await assert.rejects(() => mgrUnborn.preflight(), (err) => err.code === 'WORKTREE_BASE_MISSING');

  // 3. 脏工作区默认拒绝，allowDirty: true 放行并给告警
  const dirtyDir = makeGitRepo({ 'src/app.mjs': 'export const v = 1;\n' });
  fs.writeFileSync(path.join(dirtyDir, 'src/app.mjs'), 'export const v = 2;\n', 'utf8');
  const mgrDirty = new WorktreeSandboxManager({ target: dirtyDir, runId: 'run-3' });
  await assert.rejects(() => mgrDirty.preflight(), (err) => err.code === 'WORKTREE_DIRTY_WORKSPACE');

  const okInfo = await mgrDirty.preflight({ allowDirty: true });
  assert.ok(okInfo.baseCommit && okInfo.baseCommit.length >= 7);
  assert.equal(okInfo.dirty, true);
  assert.ok(okInfo.warnings.length > 0);
});

test('provision, captureChanges, and teardown track added/modified/deleted accurately', async () => {
  const repo = makeGitRepo({
    'src/keep.mjs': 'export const keep = true;\n',
    'src/edit.mjs': 'export const x = 1;\n',
    'src/remove.mjs': 'export const old = true;\n',
  });

  const mgr = new WorktreeSandboxManager({ target: repo, runId: 'run-cap-1' });
  const { baseCommit } = await mgr.preflight();
  const sb = await mgr.provision({ nodeId: 'coder-a', baseCommit });

  assert.ok(fs.existsSync(sb.worktreePath));
  fs.writeFileSync(path.join(sb.worktreePath, 'src/added.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(sb.worktreePath, 'src/edit.mjs'), 'export const x = 2;\n', 'utf8');
  fs.unlinkSync(path.join(sb.worktreePath, 'src/remove.mjs'));

  const changes = await mgr.captureChanges({ worktreePath: sb.worktreePath, baseCommit });
  assert.deepEqual(changes.added, ['src/added.mjs']);
  assert.deepEqual(changes.modified, ['src/edit.mjs']);
  assert.deepEqual(changes.deleted, ['src/remove.mjs']);
  assert.deepEqual(changes.touchedFiles, ['src/added.mjs', 'src/edit.mjs', 'src/remove.mjs']);

  // 主工作区仍完好无损
  assert.equal(fs.existsSync(path.join(repo, 'src/added.mjs')), false);
  assert.equal(fs.existsSync(path.join(repo, 'src/remove.mjs')), true);
  assert.equal(fs.readFileSync(path.join(repo, 'src/edit.mjs'), 'utf8'), 'export const x = 1;\n');

  await mgr.teardown({ nodeId: 'coder-a', worktreePath: sb.worktreePath });
  assert.equal(fs.existsSync(sb.worktreePath), false);
});

test('MergeArbiter fast-applies disjoint files and three-way merges non-overlapping edits in same file', async () => {
  const initialShared = [
    '// header',
    'export function alpha() { return 1; }',
    '',
    '// middle spacer 1',
    '// middle spacer 2',
    '// middle spacer 3',
    '// middle spacer 4',
    '',
    'export function beta() { return 2; }',
    '// footer',
    '',
  ].join('\n');

  const repo = makeGitRepo({ 'src/shared.mjs': initialShared });
  const mgr = new WorktreeSandboxManager({ target: repo, runId: 'run-merge-ok' });
  const { baseCommit } = await mgr.preflight();
  const arbiter = new MergeArbiter({ target: repo, runId: 'run-merge-ok', baseCommit });

  const sbA = await mgr.provision({ nodeId: 'coder-a', baseCommit });
  const sbB = await mgr.provision({ nodeId: 'coder-b', baseCommit });

  // coder-a 修改 alpha() 并新增 src/a.mjs
  fs.writeFileSync(path.join(sbA.worktreePath, 'src/a.mjs'), 'export const A = "a";\n', 'utf8');
  fs.writeFileSync(
    path.join(sbA.worktreePath, 'src/shared.mjs'),
    initialShared.replace('return 1;', 'return 100;'),
    'utf8',
  );

  // coder-b 修改 beta() 并新增 src/b.mjs
  fs.writeFileSync(path.join(sbB.worktreePath, 'src/b.mjs'), 'export const B = "b";\n', 'utf8');
  fs.writeFileSync(
    path.join(sbB.worktreePath, 'src/shared.mjs'),
    initialShared.replace('return 2;', 'return 200;'),
    'utf8',
  );

  const changesA = await mgr.captureChanges({ worktreePath: sbA.worktreePath, baseCommit });
  const changesB = await mgr.captureChanges({ worktreePath: sbB.worktreePath, baseCommit });

  const [resA, resB] = await Promise.all([
    arbiter.enqueueMerge({ nodeId: 'coder-a', role: 'coder', worktreePath: sbA.worktreePath, changes: changesA }),
    arbiter.enqueueMerge({ nodeId: 'coder-b', role: 'coder', worktreePath: sbB.worktreePath, changes: changesB }),
  ]);

  assert.equal(resA.ok, true);
  assert.equal(resA.outcome, MERGE_OUTCOME.FAST_APPLY);
  assert.equal(resB.ok, true);
  assert.equal(resB.outcome, MERGE_OUTCOME.THREE_WAY_MERGED);
  assert.deepEqual(resB.autoMergedFiles, ['src/shared.mjs']);

  // 验证主工作区完整合并了两个节点的更改
  assert.equal(fs.readFileSync(path.join(repo, 'src/a.mjs'), 'utf8'), 'export const A = "a";\n');
  assert.equal(fs.readFileSync(path.join(repo, 'src/b.mjs'), 'utf8'), 'export const B = "b";\n');
  const mergedShared = fs.readFileSync(path.join(repo, 'src/shared.mjs'), 'utf8');
  assert.match(mergedShared, /return 100;/);
  assert.match(mergedShared, /return 200;/);
  assert.doesNotMatch(mergedShared, /<<<<<<</);

  const meta = readWorktreeRecords(repo, 'run-merge-ok');
  assert.equal(meta.merges.length, 2);

  await mgr.teardownAll();
});

test('MergeArbiter fail-fast blocks line conflict atomically without polluting main workspace', async () => {
  const repo = makeGitRepo({ 'src/config.mjs': 'export const TIMEOUT = 1000;\n' });
  const mgr = new WorktreeSandboxManager({ target: repo, runId: 'run-conflict-1' });
  const { baseCommit } = await mgr.preflight();
  const arbiter = new MergeArbiter({
    target: repo,
    runId: 'run-conflict-1',
    baseCommit,
    strategy: MERGE_STRATEGY.FAIL_FAST,
  });

  const sbA = await mgr.provision({ nodeId: 'coder-a', baseCommit });
  const sbB = await mgr.provision({ nodeId: 'coder-b', baseCommit });

  fs.writeFileSync(path.join(sbA.worktreePath, 'src/config.mjs'), 'export const TIMEOUT = 2000;\n', 'utf8');
  fs.writeFileSync(path.join(sbB.worktreePath, 'src/config.mjs'), 'export const TIMEOUT = 5000;\n', 'utf8');
  // coder-b 还顺带新增了一个无冲突文件，验证冲突时整批回滚不会半写入
  fs.writeFileSync(path.join(sbB.worktreePath, 'src/extra.mjs'), 'export const extra = 1;\n', 'utf8');

  const resA = await arbiter.enqueueMerge({
    nodeId: 'coder-a',
    role: 'coder',
    worktreePath: sbA.worktreePath,
    changes: await mgr.captureChanges({ worktreePath: sbA.worktreePath, baseCommit }),
  });
  assert.equal(resA.ok, true);

  const resB = await arbiter.enqueueMerge({
    nodeId: 'coder-b',
    role: 'coder',
    worktreePath: sbB.worktreePath,
    changes: await mgr.captureChanges({ worktreePath: sbB.worktreePath, baseCommit }),
  });
  assert.equal(resB.ok, false);
  assert.equal(resB.code, 'WORKTREE_MERGE_CONFLICT');
  assert.equal(resB.outcome, MERGE_OUTCOME.CONFLICT);
  assert.equal(resB.conflicts.length, 1);
  assert.equal(resB.conflicts[0].file, 'src/config.mjs');
  assert.equal(resB.conflicts[0].previousOwner, 'coder-a');

  // 主工作区保持 coder-a 的干净状态：无冲突标记，也没有 coder-b 的半写入文件
  const mainConfig = fs.readFileSync(path.join(repo, 'src/config.mjs'), 'utf8');
  assert.equal(mainConfig, 'export const TIMEOUT = 2000;\n');
  assert.equal(fs.existsSync(path.join(repo, 'src/extra.mjs')), false);

  await mgr.teardownAll();
});

test('MergeArbiter supports ours / theirs strategies and guards delete-modify & binary conflicts', async () => {
  const repo = makeGitRepo({
    'src/val.mjs': 'export const V = 0;\n',
    'assets/bin.dat': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    'src/del.mjs': 'export const DEL = true;\n',
  });
  const mgr = new WorktreeSandboxManager({ target: repo, runId: 'run-strat-1' });
  const { baseCommit } = await mgr.preflight();

  const sbA = await mgr.provision({ nodeId: 'coder-a', baseCommit });
  const sbB = await mgr.provision({ nodeId: 'coder-b', baseCommit });

  fs.writeFileSync(path.join(sbA.worktreePath, 'src/val.mjs'), 'export const V = 1;\n', 'utf8');
  fs.writeFileSync(path.join(sbA.worktreePath, 'assets/bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xaa]));
  fs.writeFileSync(path.join(sbA.worktreePath, 'src/del.mjs'), 'export const DEL = "modified";\n', 'utf8');

  fs.writeFileSync(path.join(sbB.worktreePath, 'src/val.mjs'), 'export const V = 2;\n', 'utf8');
  fs.writeFileSync(path.join(sbB.worktreePath, 'assets/bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xbb]));
  fs.unlinkSync(path.join(sbB.worktreePath, 'src/del.mjs'));

  // 1. fail-fast 识别三种冲突类型
  const failFast = new MergeArbiter({ target: repo, runId: 'run-strat-1', baseCommit, strategy: MERGE_STRATEGY.FAIL_FAST });
  await failFast.enqueueMerge({
    nodeId: 'coder-a',
    role: 'coder',
    worktreePath: sbA.worktreePath,
    changes: await mgr.captureChanges({ worktreePath: sbA.worktreePath, baseCommit }),
  });
  const resFail = await failFast.enqueueMerge({
    nodeId: 'coder-b',
    role: 'coder',
    worktreePath: sbB.worktreePath,
    changes: await mgr.captureChanges({ worktreePath: sbB.worktreePath, baseCommit }),
  });
  assert.equal(resFail.ok, false);
  const types = new Set(resFail.conflicts.map((c) => c.type));
  assert.ok(types.has('content_conflict'));
  assert.ok(types.has('binary_conflict'));
  assert.ok(types.has('delete_modify_conflict'));

  // 2. theirs 策略按 coder-b 覆盖裁决
  const theirsArbiter = new MergeArbiter({ target: repo, runId: 'run-strat-2', baseCommit, strategy: MERGE_STRATEGY.THEIRS });
  const resTheirs = await theirsArbiter.enqueueMerge({
    nodeId: 'coder-b',
    role: 'coder',
    worktreePath: sbB.worktreePath,
    changes: await mgr.captureChanges({ worktreePath: sbB.worktreePath, baseCommit }),
  });
  assert.equal(resTheirs.ok, true);
  assert.equal(resTheirs.outcome, MERGE_OUTCOME.RESOLVED_THEIRS);
  assert.equal(fs.readFileSync(path.join(repo, 'src/val.mjs'), 'utf8'), 'export const V = 2;\n');
  assert.equal(fs.existsSync(path.join(repo, 'src/del.mjs')), false);

  await mgr.teardownAll();
});

test('listManagedWorktrees and pruneManagedWorktrees discover and clean up retained sandboxes', async () => {
  const repo = makeGitRepo({ 'README.md': '# test\n' });
  const mgr = new WorktreeSandboxManager({ target: repo, runId: 'run-prune-1' });
  const { baseCommit } = await mgr.preflight();

  const sb = await mgr.provision({ nodeId: 'coder-z', baseCommit });
  mgr.markSandboxStatus({ nodeId: 'coder-z', status: 'retained' });

  const listed = await listManagedWorktrees(repo);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].runId, 'run-prune-1');
  assert.equal(listed[0].nodeId, 'coder-z');
  assert.equal(listed[0].registeredInGit, true);
  assert.equal(listed[0].status, 'retained');

  // dry-run 不实际删除
  const dry = await pruneManagedWorktrees(repo, { dryRun: true });
  assert.equal(dry.candidates.length, 1);
  assert.equal(dry.pruned.length, 0);
  assert.equal(fs.existsSync(sb.worktreePath), true);

  // 实际清理
  const real = await pruneManagedWorktrees(repo, { all: true });
  assert.equal(real.pruned.length, 1);
  assert.equal(fs.existsSync(sb.worktreePath), false);

  const after = await listManagedWorktrees(repo);
  assert.equal(after.length, 0);
});

test('preflight exempts kit-owned runtime/cache paths but still rejects real dirty files', async () => {
  const repo = makeGitRepo({ 'src/app.mjs': 'export const v = 1;\n' });
  fs.mkdirSync(path.join(repo, '.agents', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'runtime', 'agent-gateway-audit.jsonl'), '{"event":"handoff"}\n', 'utf8');
  fs.mkdirSync(path.join(repo, '.agents', 'cache', 'dag-runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'cache', 'dag-runs', 'run-x.json'), '{"runId":"run-x"}\n', 'utf8');

  const mgr = new WorktreeSandboxManager({ target: repo, runId: 'run-clean-1' });
  const pre = await mgr.preflight();
  assert.equal(pre.dirty, false);
  assert.deepEqual(pre.dirtyFiles, []);
  assert.deepEqual(pre.warnings, []);

  fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export const v = 2;\n', 'utf8');
  await assert.rejects(
    () => mgr.preflight(),
    (err) => err.code === 'WORKTREE_DIRTY_WORKSPACE'
      && err.dirtyFiles.length === 1
      && err.dirtyFiles[0] === 'src/app.mjs',
  );
});

test('pruneManagedWorktrees skips active worktrees of RUNNING runs and reports skippedActive', async () => {
  const repo = makeGitRepo({ 'README.md': '# test\n' });
  const runsDir = path.join(repo, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const snapshotPath = path.join(runsDir, 'run-live-1.json');

  const mgr = new WorktreeSandboxManager({ target: repo, runId: 'run-live-1' });
  const { baseCommit } = await mgr.preflight();
  const sbLive = await mgr.provision({ nodeId: 'coder-live', baseCommit });
  fs.writeFileSync(snapshotPath, JSON.stringify({ runId: 'run-live-1', status: 'RUNNING' }), 'utf8');

  const dry = await pruneManagedWorktrees(repo, { runId: 'run-live-1', dryRun: true });
  assert.equal(dry.candidates.length, 0);
  assert.equal(dry.skippedActive.length, 1);
  assert.equal(dry.skippedActive[0].nodeId, 'coder-live');
  assert.equal(fs.existsSync(sbLive.worktreePath), true);

  const runPrune = await pruneManagedWorktrees(repo, { runId: 'run-live-1' });
  assert.equal(runPrune.pruned.length, 0);
  assert.equal(runPrune.skippedActive.length, 1);
  assert.equal(fs.existsSync(sbLive.worktreePath), true);

  const allPrune = await pruneManagedWorktrees(repo, { all: true });
  assert.equal(allPrune.pruned.length, 0);
  assert.equal(allPrune.skippedActive.length, 1);
  assert.equal(fs.existsSync(sbLive.worktreePath), true);

  fs.writeFileSync(snapshotPath, JSON.stringify({ runId: 'run-live-1', status: 'FAILED' }), 'utf8');
  const afterFail = await pruneManagedWorktrees(repo, { runId: 'run-live-1' });
  assert.equal(afterFail.pruned.length, 1);
  assert.equal(afterFail.skippedActive.length, 0);
  assert.equal(fs.existsSync(sbLive.worktreePath), false);

  const mgrOrphan = new WorktreeSandboxManager({ target: repo, runId: 'run-orphan-2' });
  const sbOrphan = await mgrOrphan.provision({ nodeId: 'coder-x', baseCommit });
  const orphanPrune = await pruneManagedWorktrees(repo, { runId: 'run-orphan-2' });
  assert.equal(orphanPrune.pruned.length, 1);
  assert.equal(orphanPrune.skippedActive.length, 0);
  assert.equal(fs.existsSync(sbOrphan.worktreePath), false);
});
