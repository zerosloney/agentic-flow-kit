// check-lane-surface 的 CI 基准解析：根提交（无父）在 CI main 推送形态下不得被判成「基准不可解」。
// 背景（2026-12-01 CI 实证）：GITHUB_ACTIONS=true + ref=main + 无 CI_PUSH_BEFORE → 退回 HEAD~1；
// 仓库只有首笔提交时 HEAD~1 不存在 → git diff 失败 → fail-closed BLOCK exit 1。
// 根提交没有父是正常事实而非基准损坏，此时全部文件都是本次触达面；误判会让 CI 上任何
// 新建仓库的首笔提交被永久卡死（tests/en.test.mjs 的 en fresh install 用例在 4 个平台全红）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'check-lane-surface.mjs');

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// CI main 推送形态：GitHub Actions、ref=main、未注入可用的 CI_PUSH_BEFORE。
const CI_ENV = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REF_NAME: 'main',
  // 显式清空，模拟 workflow 未透传 before 的情形（零 sha 同样不可用）
  CI_PUSH_BEFORE: '',
};

function runLane(root, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, '--ci', '--root', root], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root, ...env },
  });
}

test('check-lane-surface --ci: root commit on CI main is not a broken baseline (exit 0, not BLOCK)', () => {
  const root = makeTmp('fk-lane-root-');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'kit@example.com']);
  git(root, ['config', 'user.name', 'kit']);
  fs.writeFileSync(path.join(root, 'README.md'), '# fresh\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'init']);

  const r = runLane(root, CI_ENV);
  assert.equal(r.status, 0, `root commit must not be BLOCKed:\n${r.stdout}\n${r.stderr}`);
  assert.doesNotMatch(r.stderr, /基准不可解/, 'root commit is a fact, not a broken baseline');
  assert.doesNotMatch(r.stderr + r.stdout, /BLOCK/, 'must not fail-closed on a root commit');
});

test('check-lane-surface --ci: an explicit but unresolvable --base still fails closed (exit 1)', () => {
  const root = makeTmp('fk-lane-badbase-');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'kit@example.com']);
  git(root, ['config', 'user.name', 'kit']);
  fs.writeFileSync(path.join(root, 'README.md'), '# fresh\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'init']);

  const r = spawnSync(process.execPath, [SCRIPT, '--ci', '--root', root, '--base', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root, ...CI_ENV },
  });
  assert.equal(r.status, 1, 'a genuinely broken --base must keep failing closed');
  assert.match(r.stderr, /基准不可解/);
});

test('check-lane-surface --ci: non-root HEAD on CI main keeps using HEAD~1 (two commits, exit 0)', () => {
  const root = makeTmp('fk-lane-twocommits-');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'kit@example.com']);
  git(root, ['config', 'user.name', 'kit']);
  fs.writeFileSync(path.join(root, 'README.md'), '# fresh\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'x.md'), '# doc\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'docs']);

  const r = runLane(root, CI_ENV);
  assert.equal(r.status, 0, `two-commit history must resolve HEAD~1:\n${r.stdout}\n${r.stderr}`);
  assert.doesNotMatch(r.stderr, /基准不可解/);
});
