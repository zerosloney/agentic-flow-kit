// check-scope.mjs：plan 改动面 ↔ git 变更对账的行为级测试（issue #105）。
// 2026-10-28 测试面随引擎减重退役后本脚本无护栏，匹配规则改错一处就是假绿/假红；
// 本文件全部经 CLI 真实入口 spawn，钉住匹配边界、白名单、三种变更集口径与 exit 码契约。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'check-scope.mjs');
const PLAN = 'workflow/plans/p.md';

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
  return r.stdout.trim();
};

const write = (cwd, rel, text) => {
  const abs = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
};

const run = (root, ...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args, '--root', root], { encoding: 'utf8' });

const planBody = (...files) => ['## 改动面', '', ...files.map((f) => `- ${f}：改动`), ''].join('\n');

function initRepo(plan, files = {}) {
  const dir = makeTmp('flow-kit-scope-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  write(dir, PLAN, plan);
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  return dir;
}

test('只触及声明文件：exit 0，输出双向对齐且无越界件', () => {
  const dir = initRepo(planBody('src/a.cs'));
  write(dir, 'src/a.cs', 'class A {}\n');
  const r = run(dir, PLAN);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `应放行，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /双向对齐/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `不应出现越界件：\n${out}`);
});

test('含声明外文件：默认 advisory 列出越界件并 exit 0，--strict 时 exit 1', () => {
  const dir = initRepo(planBody('src/a.cs'));
  write(dir, 'src/a.cs', 'class A {}\n');
  write(dir, 'src/b.cs', 'class B {}\n');
  const soft = run(dir, PLAN);
  const softOut = `${soft.stdout}${soft.stderr}`;
  assert.equal(soft.status, 0, `默认应 advisory 放行，实际 exit ${soft.status}:\n${softOut}`);
  assert.match(softOut, /越界件（改了未声明）:/);
  assert.match(softOut, /- src\/b\.cs/);
  assert.match(softOut, /advisory/);
  const hard = run(dir, PLAN, '--strict');
  assert.equal(hard.status, 1, `--strict 应拦截越界件，实际 exit ${hard.status}:\n${hard.stdout}${hard.stderr}`);
});

// 现状钉住：extractDeclared 只收带点号的 token，无扩展名的目录声明不进声明集（issue #105 用例 3 的预期与此不符；
// 放开目录 token 会改变推送硬门的覆盖面，须单独决策——改语义时同步改本用例）。
test('无扩展名的目录声明（backend/）不进声明集，其下文件按越界报出', () => {
  const dir = initRepo(['## 改动面', '', '- backend/', ''].join('\n'));
  write(dir, 'backend/src/A.cs', 'class A {}\n');
  const r = run(dir, PLAN, '--strict');
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1, `目录声明不被解析时应判越界，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /声明 0 ｜ 变更 1（工作区）/);
  assert.match(out, /越界件（改了未声明）:/);
  assert.match(out, /- backend\/src\/A\.cs/);
});

test('白名单件（workflow 台账 / confirmations / package-lock）不计越界，--strict 仍 exit 0', () => {
  const dir = initRepo('# p\n');
  write(dir, 'workflow/intents/x.md', '# x\n');
  write(dir, 'workflow/delegations.md', '# d\n');
  write(dir, '.agents/confirmations.jsonl', '{}\n');
  write(dir, '.agents/confirmations.d/2026-12.jsonl', '{}\n');
  write(dir, 'package-lock.json', '{}\n');
  const r = run(dir, PLAN, '--strict');
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `白名单件不应判越界，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /变更 5（工作区）/);
  assert.match(out, /双向对齐/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `不应出现越界件：\n${out}`);
});

test('plan 路径不存在：exit 2，stderr 提示 plan 不可读', () => {
  const dir = initRepo(planBody('src/a.cs'));
  const r = run(dir, 'workflow/plans/nope.md');
  assert.equal(r.status, 2, `plan 缺失应 fail-loud，实际 exit ${r.status}:\n${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /plan 不可读/);
});

test('声明未变更文件：列入未落件，默认与 --strict 均 exit 0', () => {
  const dir = initRepo(planBody('src/missing.cs'));
  const soft = run(dir, PLAN);
  const softOut = `${soft.stdout}${soft.stderr}`;
  assert.equal(soft.status, 0, `未落件应 advisory 放行，实际 exit ${soft.status}:\n${softOut}`);
  assert.match(softOut, /未落件（声明未变更）:/);
  assert.match(softOut, /- src\/missing\.cs/);
  assert.doesNotMatch(softOut, /越界件（改了未声明）:/, `未落件不应判越界：\n${softOut}`);
  const hard = run(dir, PLAN, '--strict');
  assert.equal(hard.status, 0, `strict 只因越界件非零，实际 exit ${hard.status}:\n${hard.stdout}${hard.stderr}`);
});

test('带编号前缀的「## 2. 改动面」仍能解析声明（回归 issue #56）', () => {
  const dir = initRepo(['## 2. 改动面', '', '- src/a.cs：改动', ''].join('\n'));
  write(dir, 'src/a.cs', 'class A {}\n');
  const r = run(dir, PLAN);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `编号前缀节应可解析，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /声明 1 ｜ 变更 1（工作区）/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `不应出现越界件：\n${out}`);
});

// 组合须真正跨边界：`x.cs` 是 `src/foo-x.cs` 的子串——匹配规则一旦退回双向 includes，本用例即变绿失效。
test('路径边界匹配：声明 x.cs 时 src/foo-x.cs 判越界，--strict exit 1', () => {
  const dir = initRepo(planBody('x.cs'));
  write(dir, 'src/foo-x.cs', 'class FooX {}\n');
  const soft = run(dir, PLAN);
  const softOut = `${soft.stdout}${soft.stderr}`;
  assert.equal(soft.status, 0, `默认应 advisory 放行，实际 exit ${soft.status}:\n${softOut}`);
  assert.match(softOut, /声明 1 ｜ 变更 1（工作区）/);
  assert.match(softOut, /越界件（改了未声明）:/);
  assert.match(softOut, /- src\/foo-x\.cs/);
  const hard = run(dir, PLAN, '--strict');
  const hardOut = `${hard.stdout}${hard.stderr}`;
  assert.equal(hard.status, 1, `跨边界子串不应命中声明，实际 exit ${hard.status}:\n${hardOut}`);
  assert.match(hardOut, /- src\/foo-x\.cs/);
});

test('默认工作区口径：已修改与未跟踪文件都计入变更集', () => {
  const dir = initRepo(planBody('src/a.cs', 'src/b.cs'), { 'src/a.cs': 'class A {}\n' });
  write(dir, 'src/a.cs', 'class A2 {}\n');
  write(dir, 'src/b.cs', 'class B {}\n');
  const r = run(dir, PLAN);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `工作区声明件应全部命中，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /声明 2 ｜ 变更 2（工作区）/);
  assert.match(out, /双向对齐/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `不应出现越界件：\n${out}`);
});

test('--base 口径：只统计 sha..HEAD 已提交变更，工作区未提交改动不计', () => {
  const dir = initRepo(planBody('src/a.cs', 'src/b.cs'), { 'src/a.cs': 'class A {}\n' });
  const c0 = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'src/a.cs', 'class A2 {}\n');
  write(dir, 'src/b.cs', 'class B {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1');
  // 改一个已跟踪文件但不提交：若 --base 口径退回「工作区 vs base」，它会混进变更集
  write(dir, 'README.md', 'x2\n');
  const r = run(dir, PLAN, '--base', c0);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `--base 范围声明件应全部命中，实际 exit ${r.status}:\n${out}`);
  assert.ok(out.includes(`声明 2 ｜ 变更 2（${c0}..HEAD）`), `变更集口径不符：\n${out}`);
  assert.match(out, /双向对齐/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `不应出现越界件：\n${out}`);
  assert.doesNotMatch(out, /README\.md/, `--base 口径不应把未提交改动计入：\n${out}`);
});

test('--staged 口径：仅统计暂存区，未 git add 的改动不计', () => {
  const dir = initRepo(planBody('src/a.cs', 'src/b.cs'), { 'src/a.cs': 'class A {}\n' });
  write(dir, 'src/a.cs', 'class A2 {}\n');
  git(dir, 'add', 'src/a.cs');
  write(dir, 'src/b.cs', 'class B {}\n');
  const r = run(dir, PLAN, '--staged', '--strict');
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `暂存区声明件应命中，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /声明 2 ｜ 变更 1（staged）/);
  assert.match(out, /未落件（声明未变更）:/);
  assert.match(out, /- src\/b\.cs/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `未暂存件不应判越界：\n${out}`);
});

test('未跟踪目录按 -uall 逐文件展开对账，输出不出现目录条目', () => {
  const dir = initRepo(planBody('backend/new/F.cs'));
  write(dir, 'backend/new/F.cs', 'class F {}\n');
  const r = run(dir, PLAN, '--strict');
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `未跟踪文件应按文件路径命中声明，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /声明 1 ｜ 变更 1（工作区）/);
  assert.match(out, /双向对齐/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `不应出现越界件：\n${out}`);
  assert.doesNotMatch(out, /^\s+- [^\r\n]*\/\r?$/m, `不应出现以目录结尾的条目：\n${out}`);
});

test('工作区口径下重命名按新路径对账', () => {
  const dir = initRepo(planBody('src/new.cs'), { 'src/old.cs': 'class Old {}\n' });
  git(dir, 'mv', 'src/old.cs', 'src/new.cs');
  const r = run(dir, PLAN);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `重命名应按新路径命中声明，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /声明 1 ｜ 变更 1（工作区）/);
  assert.match(out, /双向对齐/);
  assert.doesNotMatch(out, /越界件（改了未声明）:/, `不应出现越界件：\n${out}`);
  assert.doesNotMatch(out, /src\/old\.cs/, `旧路径不应参与对账：\n${out}`);
});

test('不带 plan 参数：exit 2 并输出用法', () => {
  const dir = initRepo(planBody('src/a.cs'));
  const r = run(dir);
  assert.equal(r.status, 2, `缺 plan 参数应 exit 2，实际 exit ${r.status}:\n${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /用法/);
});

test('plan 路径为目录：按头注契约 exit 2 且提示 plan 不可读', () => {
  const dir = initRepo(planBody('src/a.cs'));
  fs.mkdirSync(path.join(dir, 'workflow/plans/idir'), { recursive: true });
  const r = run(dir, 'workflow/plans/idir');
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 2, `plan 不可读应 fail-loud exit 2，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /plan 不可读/);
});
