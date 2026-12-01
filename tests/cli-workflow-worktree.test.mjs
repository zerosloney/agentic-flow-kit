import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
    windowsHide: true,
  });
}

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
}

function makeGitRepo(files = {}) {
  const dir = makeTmp('flow-kit-wt-cli-');
  git(['init', '-q'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'FlowKit Test'], dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  return dir;
}

test('CLI workflow worktree --help renders bilingual help and pipeline alias', () => {
  const rZh = run(['workflow', 'worktree', '--help']);
  assert.equal(rZh.status, 0);
  assert.match(rZh.stdout, /用法：flow-kit workflow worktree/);
  assert.match(rZh.stdout, /list \[--run <id>\]/);
  assert.match(rZh.stdout, /inspect \[--run <id>\]/);
  assert.match(rZh.stdout, /prune \[--run <id>\]/);

  const rEn = run(['workflow', 'worktree', '--help', '--lang', 'en']);
  assert.equal(rEn.status, 0);
  assert.match(rEn.stdout, /Usage: flow-kit workflow worktree/);
  assert.match(rEn.stdout, /Concurrent DAG git worktree sandbox manager/);

  const rPipe = run(['pipeline', 'worktree', '-h']);
  assert.equal(rPipe.status, 0);
  assert.match(rPipe.stdout, /flow-kit pipeline worktree/);
});

test('CLI workflow worktree list / inspect / prune handle empty workspace gracefully', () => {
  const repo = makeGitRepo({ 'README.md': '# empty\n' });

  const rList = run(['workflow', 'worktree', 'list', '--target', repo], repo);
  assert.equal(rList.status, 0);
  assert.match(rList.stdout, /未发现任何托管的 DAG Worktree 沙箱/);

  const rInspectJson = run(['workflow', 'worktree', 'inspect', '--target', repo, '--json'], repo);
  assert.equal(rInspectJson.status, 0);
  const inspectData = JSON.parse(rInspectJson.stdout);
  assert.equal(inspectData.ok, true);
  assert.equal(inspectData.runId, null);

  const rPrune = run(['workflow', 'worktree', 'prune', '--target', repo], repo);
  assert.equal(rPrune.status, 0);
  assert.match(rPrune.stdout, /没有可回收的 DAG Worktree 沙箱/);
});

test('CLI workflow dag run --isolate --keep-worktrees works end-to-end with list, inspect, and prune', () => {
  const repo = makeGitRepo({
    'src/shared.mjs': [
      '// top',
      'export const A = 1;',
      '// s1',
      '// s2',
      '// s3',
      '// s4',
      'export const B = 2;',
      '',
    ].join('\n'),
  });

  // 写入最小契约（与 src/shared.mjs 放同一 commit 确保工作区干净）
  const contractsPath = path.join(repo, '.agents/config/agent-contracts.json');
  fs.mkdirSync(path.dirname(contractsPath), { recursive: true });
  fs.writeFileSync(contractsPath, JSON.stringify({
    version: 1,
    roles: {
      coder: { writablePaths: ['src/**'], allowedDownstream: ['tester'] },
    },
  }, null, 2), 'utf8');

  const dagFile = path.join(repo, 'pipeline-isolate.json');
  fs.writeFileSync(dagFile, JSON.stringify({
    name: 'cli-isolated-dag',
    maxConcurrency: 2,
    nodes: [
      {
        id: 'coder-1',
        role: 'coder',
        action: 'run-script',
        command: 'node -e "const fs=require(\'fs\'); fs.writeFileSync(\'src/out1.mjs\', \'export const X=1;\\n\'); const s=fs.readFileSync(\'src/shared.mjs\',\'utf8\'); fs.writeFileSync(\'src/shared.mjs\', s.replace(\'A = 1\', \'A = 10\'));"',
        dependsOn: [],
      },
      {
        id: 'coder-2',
        role: 'coder',
        action: 'run-script',
        command: 'node -e "const fs=require(\'fs\'); fs.writeFileSync(\'src/out2.mjs\', \'export const Y=2;\\n\'); const s=fs.readFileSync(\'src/shared.mjs\',\'utf8\'); fs.writeFileSync(\'src/shared.mjs\', s.replace(\'B = 2\', \'B = 20\'));"',
        dependsOn: [],
      },
    ],
  }, null, 2), 'utf8');

  git(['add', '-A'], repo);
  git(['commit', '-q', '-m', 'add pipeline'], repo);

  // 1. 非法策略报错 EXIT.USAGE (2)
  const rBad = run(['workflow', 'dag', 'run', dagFile, '--isolate', '--merge-strategy', 'invalid', '--target', repo], repo);
  assert.equal(rBad.status, 2);

  // 2. 运行隔离 DAG 并保留 worktree
  const rRun = run([
    'workflow', 'dag', 'run', dagFile,
    '--isolate',
    '--keep-worktrees',
    '--target', repo,
    '--json',
  ], repo);
  assert.equal(rRun.status, 0, rRun.stderr || rRun.stdout);
  const runData = JSON.parse(rRun.stdout);
  assert.equal(runData.ok, true);
  assert.equal(runData.status, 'COMPLETED');
  assert.equal(runData.isolation.enabled, true);
  assert.equal(runData.isolation.mergesCount, 2);
  assert.equal(runData.isolation.autoMergedCount, 1);

  // 校验主工作区合并结果
  const shared = fs.readFileSync(path.join(repo, 'src/shared.mjs'), 'utf8');
  assert.match(shared, /A = 10/);
  assert.match(shared, /B = 20/);

  // 3. workflow worktree list 应看到 2 个 retained worktree
  const rListJson = run(['workflow', 'worktree', 'list', '--target', repo, '--json'], repo);
  assert.equal(rListJson.status, 0);
  const listData = JSON.parse(rListJson.stdout);
  assert.equal(listData.count, 2);

  // 4. workflow worktree inspect 查看合并账本
  const rInspect = run(['workflow', 'worktree', 'inspect', '--run', runData.runId, '--target', repo], repo);
  assert.equal(rInspect.status, 0);
  assert.match(rInspect.stdout, /Worktree 隔离与合并仲裁账本/);
  assert.match(rInspect.stdout, /coder-1/);
  assert.match(rInspect.stdout, /coder-2/);

  // 5. workflow worktree prune --dry-run 预览不删
  const rPruneDry = run(['workflow', 'worktree', 'prune', '--dry-run', '--target', repo], repo);
  assert.equal(rPruneDry.status, 0);
  assert.match(rPruneDry.stdout, /\[预览\] 将回收 2 个/);

  // 6. workflow worktree prune --all 实际回收
  const rPrune = run(['workflow', 'worktree', 'prune', '--all', '--target', repo, '--json'], repo);
  assert.equal(rPrune.status, 0);
  const pruneData = JSON.parse(rPrune.stdout);
  assert.equal(pruneData.pruned.length, 2);

  const rListAfter = run(['workflow', 'worktree', 'list', '--target', repo, '--json'], repo);
  assert.equal(JSON.parse(rListAfter.stdout).count, 0);
});

test('CLI workflow worktree prune --run keeps active worktrees of RUNNING runs and prints skip notice', () => {
  const repo = makeGitRepo({ 'README.md': '# test\n' });
  const runsDir = path.join(repo, '.agents', 'cache', 'dag-runs');
  const wtPath = path.join(repo, '.agents', 'cache', 'dag-worktrees', 'run-cli-live', 'coder-live');
  fs.mkdirSync(runsDir, { recursive: true });
  git(['worktree', 'add', '--detach', wtPath, 'HEAD'], repo);
  fs.mkdirSync(path.join(runsDir, 'run-cli-live', 'worktrees'), { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, 'run-cli-live', 'worktrees', 'manifest.json'),
    JSON.stringify({
      runId: 'run-cli-live',
      worktrees: {
        'coder-live': { runId: 'run-cli-live', nodeId: 'coder-live', status: 'active' },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(runsDir, 'run-cli-live.json'),
    JSON.stringify({ runId: 'run-cli-live', status: 'RUNNING' }),
    'utf8',
  );

  const rPrune = run(['workflow', 'worktree', 'prune', '--run', 'run-cli-live', '--target', repo], repo);
  assert.equal(rPrune.status, 0, rPrune.stderr || rPrune.stdout);
  assert.match(rPrune.stdout, /已跳过 1 个仍属于 RUNNING 运行的活跃 Worktree 沙箱/);
  assert.match(rPrune.stdout, /run-cli-live\/coder-live \(active\)/);
  assert.equal(fs.existsSync(wtPath), true);

  const rPruneJson = run(['workflow', 'worktree', 'prune', '--run', 'run-cli-live', '--target', repo, '--json'], repo);
  assert.equal(rPruneJson.status, 0);
  const pruneData = JSON.parse(rPruneJson.stdout);
  assert.equal(pruneData.pruned.length, 0);
  assert.equal(pruneData.skippedActive.length, 1);
  assert.equal(pruneData.skippedActive[0].nodeId, 'coder-live');

  fs.writeFileSync(
    path.join(runsDir, 'run-cli-live.json'),
    JSON.stringify({ runId: 'run-cli-live', status: 'ABORTED' }),
    'utf8',
  );
  const rPrune2 = run(['workflow', 'worktree', 'prune', '--run', 'run-cli-live', '--target', repo], repo);
  assert.equal(rPrune2.status, 0, rPrune2.stderr || rPrune2.stdout);
  assert.match(rPrune2.stdout, /已安全回收 1 个/);
  assert.equal(fs.existsSync(wtPath), false);
});
