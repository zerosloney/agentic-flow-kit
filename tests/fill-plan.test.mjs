import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

// BACKLOG #50：fill-plan 的 --dry-run 与未知选项语义。
// --dry-run 只打印将写入的路径与内容，不创建/修改任何文件；未知选项 exit 2 并点名。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'fill-plan.mjs');

function project() {
  return makeTmp('fk-fill-plan-');
}

function run(root, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
}

test('fill-plan --dry-run prints the target path and content without writing', () => {
  const root = project();
  const out = path.join(root, 'out', 'plan.md');
  const r = run(root, ['--topic', 'demo', '--level', 'L1', '--output', out, '--dry-run']);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(r.stdout.includes(out), `stdout 应包含目标路径 ${out}：\n${r.stdout}`);
  assert.match(r.stdout, /# PLAN — demo/, r.stdout);
  assert.equal(fs.existsSync(path.join(root, 'out')), false, '--dry-run 不得创建目标目录');
});

test('fill-plan unknown option exits 2 and names the option', () => {
  const root = project();
  const out = path.join(root, 'out', 'plan.md');
  const r = run(root, ['--topic', 'demo', '--output', out, '--bogus-flag']);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /--bogus-flag/, r.stderr);
  assert.match(r.stderr, /用法/, r.stderr);
  assert.equal(fs.existsSync(out), false, '未知选项不得落盘');
});
