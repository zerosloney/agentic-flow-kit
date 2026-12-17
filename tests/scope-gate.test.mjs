// issue #104：confirm-doc 的 plan→done 前置「关单改动面对账门」（stage-gates.scopeGate）。
// 门内 git 口径（首父链逐提交 / 合并只出冲突解决件 / L0 豁免授予与收回 / 工作区未提交改动 /
// 分支侧批准）经函数面 scopeGate 钉住；confirm-doc 接线经真实 CLI 入口钉住（拒绝 exit 2 不落账 /
// 放行落 done）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { scopeGate } from '../templates/engine/.agents/scripts/stage-gates.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const VERIFY = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'verify.mjs');

const NEW_DATE = '2026-12-10T09:00:00+08:00'; // ≥ scopeSince 锚 2026-12-08
const OLD_DATE = '2026-11-01T09:00:00+08:00'; // < 锚

function git(root, args, date) {
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : { ...process.env };
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：\n${r.stderr}`);
  return r.stdout;
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

function plan(status, declared, date = '2026-12-10') {
  return [
    '---', `状态: ${status}`, '级别: L1', `日期: ${date}`, '---',
    '# PLAN — demo', '', '## 改动面', ...declared.map((f) => `- ${f}`),
    '',
  ].join('\n');
}

function engineJson(root, v) {
  write(root, '.agents/config/engine.json', `{"policyVersion": ${v}}\n`);
}

// 基础仓：git init -b main + .gitignore（.agents/ 按装机约定忽略）+ README + engine.json（未提交）。
function initRepo({ policyVersion = 17 } = {}) {
  const root = makeTmp('fk-scope-gate-');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'tester']);
  write(root, '.gitignore', '.agents/\ntmp/\n');
  write(root, 'README.md', 'x\n');
  engineJson(root, policyVersion);
  return root;
}

function fixture({ date = NEW_DATE, policyVersion = 17 } = {}) {
  const root = initRepo({ policyVersion });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'c0'], date);
  return root;
}

function commit(root, msg, date = NEW_DATE) {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', msg], date);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

// ---- 函数面：scopeGate 的 git 口径 -------------------------------------------------------------

test('锚日前存量件跳过：建档提交早于 scopeSince → legacy-era', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-11-01-legacy.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs'], '2026-11-01'));
  commit(root, 'c1 plan approved', OLD_DATE);
  write(root, 'src/x.cs', 'x\n');
  commit(root, 'c2 undeclared');
  const r = scopeGate(root, abs, rel);
  assert.deepEqual({ ok: r.ok, skipped: r.skipped }, { ok: true, skipped: 'legacy-era' });
});

test('policyVersion 未选入 scopeSince 锚（v16）→ 整门静默跳过', () => {
  const root = fixture({ policyVersion: 16 });
  const rel = 'workflow/plans/2026-12-10-demo.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  commit(root, 'c1 plan approved');
  const r = scopeGate(root, abs, rel);
  assert.deepEqual({ ok: r.ok, skipped: r.skipped }, { ok: true, skipped: 'policy' });
});

test('[L1-CLOSE-04] 批准后一笔提交：声明件放行、未声明件越界，base = 批准提交 sha', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-demo.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  const anchor = commit(root, 'c1 plan approved');
  write(root, 'src/a.cs', 'a\n');
  write(root, 'src/b.cs', 'b\n');
  commit(root, 'c2 code');
  const r = scopeGate(root, abs, rel);
  assert.equal(r.ok, false);
  assert.equal(r.base, anchor);
  assert.deepEqual(r.outOfScope, ['src/b.cs']);
});

test('只改声明件 → 放行且无跳过原因', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-demo.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  commit(root, 'c1 plan approved');
  write(root, 'src/a.cs', 'a\n');
  commit(root, 'c2 declared only');
  const r = scopeGate(root, abs, rel);
  assert.equal(r.ok, true);
  assert.equal(r.skipped, undefined);
});

test('快车道：approved plan 与代码同一笔提交，批准提交本身的改动必须被对账', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-fast.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  write(root, 'src/a.cs', 'a\n');
  write(root, 'src/b.cs', 'b\n');
  const anchor = commit(root, 'c1 fast lane');
  const r = scopeGate(root, abs, rel);
  assert.equal(r.ok, false);
  assert.equal(r.base, anchor);
  assert.deepEqual(r.outOfScope, ['src/b.cs']);
});

test('L0 豁免按文件授予，非 L0 提交碰过即收回', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-l0.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  commit(root, 'c1 plan approved');
  write(root, 'backend/ok.cs', 'ok\n');
  commit(root, 'L0: 单行判据修复\n\nL0: 判据：改一行');
  let r = scopeGate(root, abs, rel);
  assert.equal(r.ok, true, JSON.stringify(r));
  write(root, 'backend/ok.cs', 'ok2\n');
  commit(root, 'c3 普通提交');
  r = scopeGate(root, abs, rel);
  assert.equal(r.ok, false);
  assert.ok(r.outOfScope.includes('backend/ok.cs'), JSON.stringify(r.outOfScope));
});

test('合并：分支侧改动不算越界，合并提交内手工解决件算越界', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-merge.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  commit(root, 'c1 plan approved');
  git(root, ['checkout', '-q', '-b', 'develop']);
  write(root, 'src/dev.cs', 'dev\n');
  commit(root, 'develop work');
  git(root, ['checkout', '-q', 'main']);
  git(root, ['merge', '--no-ff', '--no-commit', 'develop']);
  write(root, 'src/resolved.cs', 'resolved\n');
  commit(root, 'merge develop');
  const r = scopeGate(root, abs, rel);
  assert.equal(r.ok, false);
  assert.deepEqual(r.outOfScope, ['src/resolved.cs']);
});

test('批准提交本身是合并提交（分支侧批准后 --no-ff 合入）→ merge-anchor 跳过', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-branch.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  git(root, ['checkout', '-q', '-b', 'feature']);
  commit(root, 'c1 approved on branch');
  git(root, ['checkout', '-q', 'main']);
  git(root, ['merge', '--no-ff', '-m', 'merge feature', 'feature']);
  const r = scopeGate(root, abs, rel);
  assert.deepEqual({ ok: r.ok, skipped: r.skipped }, { ok: true, skipped: 'merge-anchor' });
});

test('工作区：未跟踪文件不计，已跟踪文件未提交修改计入', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-dirty.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  commit(root, 'c1 plan approved');
  write(root, 'src/stray.cs', 'stray\n'); // 未跟踪：closeout 候选清单不含，不计
  write(root, 'README.md', 'changed\n'); // 已跟踪未提交：计入
  const r = scopeGate(root, abs, rel);
  assert.equal(r.ok, false);
  assert.deepEqual(r.outOfScope, ['README.md']);
});

test('plan 无「改动面」可解析声明路径 → no-declared 跳过', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-empty.md';
  const abs = write(root, rel, plan('approved', []));
  commit(root, 'c1 plan approved');
  const r = scopeGate(root, abs, rel);
  assert.deepEqual({ ok: r.ok, skipped: r.skipped }, { ok: true, skipped: 'no-declared' });
});

test('approved 态从未提交（工作区独有）→ no-anchor 跳过', () => {
  const root = fixture();
  const rel = 'workflow/plans/2026-12-10-uncommitted.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  const r = scopeGate(root, abs, rel);
  assert.deepEqual({ ok: r.ok, skipped: r.skipped }, { ok: true, skipped: 'no-anchor' });
});

test('批准提交是根提交 → root-commit 跳过', () => {
  const root = initRepo();
  const rel = 'workflow/plans/2026-12-10-root.md';
  const abs = write(root, rel, plan('approved', ['src/a.cs']));
  commit(root, 'c0 root approved');
  write(root, 'src/b.cs', 'b\n');
  commit(root, 'c1 undeclared');
  const r = scopeGate(root, abs, rel);
  assert.deepEqual({ ok: r.ok, skipped: r.skipped }, { ok: true, skipped: 'root-commit' });
});

test('范围内其他 plan 已声明的文件不算越界', () => {
  const root = fixture();
  const relA = 'workflow/plans/2026-12-10-a.md';
  const absA = write(root, relA, plan('approved', ['src/a.cs']));
  commit(root, 'c1 approve A');
  const relB = 'workflow/plans/2026-12-10-b.md';
  write(root, relB, plan('approved', ['src/b.cs']));
  commit(root, 'c2 approve B');
  write(root, 'src/b.cs', 'b\n');
  commit(root, 'c3 b code');
  const r = scopeGate(root, absA, relA);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.skipped, undefined);
});

// ---- CLI 接线：confirm-doc 真实入口 ------------------------------------------------------------

function runCli(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

// 关单路径还需 verify 绿凭证（verifyHardSince）与验收节证据（acceptanceEvidenceGate）——
// 造法照 tests/confirm-doc-tasks-path.test.mjs 的 greenFixture / runVerifyTail /
// rewriteGreenWithoutStub 三件套，只把 policyVersion 提到 17（scopeSince 已选入）。
function writePlanDoc(root, rel, status, { acceptance = false, declared = [] } = {}) {
  const lines = [
    '---', `状态: ${status}`, '级别: L1', '日期: 2026-12-10', '---',
    '# PLAN — demo', '', '## 改动面', ...declared.map((f) => `- ${f}`),
  ];
  if (acceptance) {
    lines.push('', '## 验收标准', '- [x] 改动面对账门放行', '  证据：node --test tests/scope-gate.test.mjs');
  }
  write(root, rel, `${lines.join('\n')}\n`);
  return path.join(root, rel);
}

function greenFixture() {
  const root = initRepo();
  write(root, 'workflow/verify-evidence.md', '# 旧摘要（verify 将重生成）\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'c0'], NEW_DATE);
  const rel = 'workflow/plans/2026-12-10-scope-gate.md';
  writePlanDoc(root, rel, 'approved', { acceptance: true, declared: ['src/a.cs'] });
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'c1 plan approved'], NEW_DATE);
  return { root, rel };
}

function runVerifyTail(root) {
  return spawnSync(process.execPath, [VERIFY, '--stub-gate', 'node -e "process.exit(0)"'], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root, CHECK_LOOP_ROOT: root },
  });
}

// --stub-gate 绿行按审计 D39 不算有效凭证——去掉 stub 标记原样写回，消费 verify 实际记录的 dirty 快照。
function rewriteGreenWithoutStub(root) {
  const p = path.join(root, '.agents', 'verifications.jsonl');
  const rows = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const green = rows.filter((r) => r.exitCode === 0 && r.suite === 'all-gates').at(-1);
  assert.ok(green, '应有 all-gates 绿行');
  delete green.stub;
  fs.writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return green;
}

function ledgerRows(root) {
  const shardDir = path.join(root, '.agents', 'confirmations.d');
  if (!fs.existsSync(shardDir)) return [];
  return fs.readdirSync(shardDir).flatMap((f) => fs.readFileSync(path.join(shardDir, f), 'utf8')
    .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)));
}

test('CLI：越界件拒绝关单（exit 2，不落账、文档仍 approved）', () => {
  const { root, rel } = greenFixture();
  assert.equal(runVerifyTail(root).status, 0, 'stub 夹具应全绿');
  rewriteGreenWithoutStub(root);
  write(root, 'src/a.cs', 'a\n');
  write(root, 'src/b.cs', 'b\n');
  commit(root, 'c2 code');
  const r = runCli(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按这份计划关单', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /未过关单改动面对账门/);
  assert.ok(r.stderr.includes('- src/b.cs'), r.stderr);
  assert.ok(!ledgerRows(root).some((e) => e.doc === rel && e.stage === 'done'), '不应有 done 台账行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m);
});

test('CLI：只改声明件放行关单（exit 0，落 done）', () => {
  const { root, rel } = greenFixture();
  assert.equal(runVerifyTail(root).status, 0, 'stub 夹具应全绿');
  rewriteGreenWithoutStub(root);
  write(root, 'src/a.cs', 'a\n');
  commit(root, 'c2 declared only');
  const r = runCli(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按这份计划关单', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: done$/m);
  assert.ok(ledgerRows(root).some((e) => e.doc === rel && e.stage === 'done'), '应有 done 台账行');
});
