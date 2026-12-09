// rules-collect-diff.test.mjs — collectDiff 的大 diff 缓冲（issue #108）。
// 回归背景（2026-12-09 实证）：collectDiff 两处 spawnSync 未设 maxBuffer，暂存 diff 超过 Node 默认 1MB
// 时返回 status null（ENOBUFS），rules check --staged 报「git diff -U0 失败：」且冒号后为空，pre-commit 四门全红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTmp } from './helpers/tmp.mjs';
import { collectDiff } from '../src/rules/evaluate.mjs';

const LINE = `${'x'.repeat(99)}\n`; // 100 字节/行：行数 × 100 即 diff 体量

// 临时仓写入并暂存一个文件，返回仓根
function stagedRepo(prefix, text) {
  const dir = makeTmp(prefix);
  fs.writeFileSync(path.join(dir, 'big.txt'), text);
  for (const args of [['init', '-q'], ['add', '-A']]) {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  return dir;
}

test('collectDiff：暂存 diff 超过 1MB 仍返回变更文件与新增行（issue #108）', () => {
  const dir = stagedRepo('rules-collect-diff-', LINE.repeat(15000)); // ≈1.5MB，超过 spawnSync 默认 1MB 缓冲
  const { files, added } = collectDiff(dir, { staged: true });
  assert.deepEqual(files, ['big.txt']);
  assert.equal(added.get('big.txt').length, 15000);
});

test('collectDiff：diff 超过缓冲上限时报错带出 spawn 错误原因（issue #108）', () => {
  // ≈36MB，超过 collectDiff 的 32MB 缓冲。git 自身不报错（stderr 为空），失败原因只在 spawnSync 的
  // error 上——不带出来就是冒号后为空的「git diff -U0 失败：」
  const dir = stagedRepo('rules-collect-diff-enobufs-', LINE.repeat(360000));
  assert.throws(() => collectDiff(dir, { staged: true }), (err) => /git diff -U0 失败：.*ENOBUFS/.test(err.message));
});
