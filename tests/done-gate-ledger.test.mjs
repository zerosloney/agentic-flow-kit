// tests/done-gate-ledger.test.mjs — R10-1：done 前置门认台账凭据（免 approved 中间提交）+ 状态篡改门
// 锁两件事：
//   1) doneGateFor：approved 由 confirm-doc 落账（确认指纹 + 台账行）即可关单；无台账时回退 git 历史（存量）；
//      指纹对不上（手改状态 / 台账残缺）明确拒绝。
//   2) ledgerStateGate R3：状态行超前台账末行（改 approved→done 不落账）= tamper，拒绝后续任何确认。
//   3) scopeGate：无 approved 提交时用台账 approved 行 ts 作时钟锚，关单越界门不退化为静默跳过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { doneGateFor, ledgerStateGate, scopeGate } from '../templates/engine/.agents/scripts/stage-gates.mjs';
import { clearGitCache } from '../templates/engine/.agents/scripts/git-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'flow-kit.mjs');
const REL = 'workflow/plans/2026-12-12-demo.md';
const FP = 'a'.repeat(64);
const FP16 = FP.slice(0, 16);

function git(root, args, env = {}) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r;
}

function repo() {
  const root = makeTmp('flow-kit-done-gate-');
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 't@t']);
  git(root, ['config', 'user.name', 't']);
  return root;
}

function planText({ status = 'draft', fp = '', date = '2026-12-12', declared = 'src/a.js' } = {}) {
  return [
    '---', `状态: ${status}`, '级别: L1', `日期: ${date}`, ...(fp ? [`确认指纹: ${fp}`] : []), '---',
    '# PLAN — demo', '', '## 改动面', `- ${declared}`, '',
  ].join('\n');
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

function ledger(root, rel, rows) {
  const shard = path.join(root, '.agents', 'confirmations.d', `${path.basename(rel, '.md')}.jsonl`);
  fs.mkdirSync(path.dirname(shard), { recursive: true });
  fs.writeFileSync(shard, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const row = (stage, fp, ts) => ({ ts, doc: REL, stage, fingerprint: fp, prev: stage === 'approved' ? 'draft' : 'approved' });

function approvedInHistory(root, rel) {
  // -G 隐含 patch，stdout 是「sha + diff」多行——只取首行 sha（与 stage-gates.approvedTraceHit 同口径）
  return git(root, ['log', '--all', '-G', '^状态:[[:space:]]*approved', '--format=%H', '--', rel]).stdout.split(/\r?\n/)[0].trim();
}

test('[L1-CLOSE-01] done gate：approved 台账行即凭据，approved 不必先进 git 历史', () => {
  const root = repo();
  const abs = write(root, REL, planText());
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft']);
  write(root, REL, planText({ status: 'approved', fp: FP16 }));
  ledger(root, REL, [row('approved', FP, '2026-12-12T00:00:00.000Z')]);

  assert.equal(approvedInHistory(root, REL), '', '前置：approved 态不得已在 git 历史里');
  const g = doneGateFor(root, abs, REL);
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(g.via, 'ledger');
});

test('done gate：确认指纹与台账行不一致 → 明确拒绝，不借历史行蒙混', () => {
  const root = repo();
  const abs = write(root, REL, planText({ status: 'approved', fp: FP16 }));
  ledger(root, REL, [row('approved', 'b'.repeat(64), '2026-12-12T00:00:00.000Z')]);
  const g = doneGateFor(root, abs, REL);
  assert.equal(g.ok, false);
  assert.match(g.reason, /确认指纹与 approved 台账行不一致/);
});

test('done gate：无台账指纹时回退 git 历史（存量件不回归）', () => {
  const root = repo();
  write(root, REL, planText({ status: 'draft' }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft']);
  const abs = write(root, REL, planText({ status: 'approved' })); // 存量形态：无确认指纹
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c1: approved']);
  assert.notEqual(approvedInHistory(root, REL), '');
  const g = doneGateFor(root, abs, REL);
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(g.via, undefined); // 走历史分支，不带 via
});

test('done gate：既无台账行、也无 approved 历史 → 拒绝并给出两条凭据路径', () => {
  const root = repo();
  write(root, 'README.md', 'baseline\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: baseline']); // 有 HEAD 才轮到历史门（空仓按 no-git 豁免）
  const abs = write(root, REL, planText({ status: 'approved', fp: FP16 }));
  const g = doneGateFor(root, abs, REL);
  assert.equal(g.ok, false);
  assert.match(g.reason, /确认台账没有与之指纹对应的 approved 行/);
  assert.match(g.hint, /confirm-doc/);
});

test('[L1-CLOSE-09] ledgerStateGate R3：状态行超前台账末行（手改 approved→done）= tamper', () => {
  const root = repo();
  const g = ledgerStateGate(root, REL, {
    st: 'done',
    hasFingerprint: true,
    rows: [{ ts: '2026-12-12T00:00:00.000Z', doc: REL, stage: 'approved', fingerprint: FP, prev: 'draft' }],
  });
  assert.equal(g.ok, false);
  assert.equal(g.tamper, true);
  assert.match(g.reason, /没有经确认门落账/);
});

test('ledgerStateGate：撤销注记把末态重置为 draft——draft 合法，再手改 approved 仍是 tamper', () => {
  const root = repo();
  const rows = [
    { ts: '2026-12-12T00:00:00.000Z', doc: REL, stage: 'approved', fingerprint: FP, prev: 'draft' },
    { ts: '2026-12-12T01:00:00.000Z', doc: REL, stage: 'revert-draft', fingerprint: 'n/a', prev: 'approved' },
  ];
  assert.equal(ledgerStateGate(root, REL, { st: 'draft', hasFingerprint: false, rows }).ok, true);
  const ahead = ledgerStateGate(root, REL, { st: 'approved', hasFingerprint: true, rows });
  assert.equal(ahead.ok, false);
  assert.equal(ahead.tamper, true);
});

test('ledgerStateGate R1 回归：状态行落后于台账末行仍按回滚拒绝', () => {
  const root = repo();
  const g = ledgerStateGate(root, REL, {
    st: 'draft',
    hasFingerprint: true,
    rows: [{ ts: '2026-12-12T00:00:00.000Z', doc: REL, stage: 'approved', fingerprint: FP, prev: 'draft' }],
  });
  assert.equal(g.ok, false);
  assert.equal(g.tamper, undefined);
  assert.match(g.reason, /台账末行已是 approved/);
});

test('scopeGate：无 approved 提交时用台账 ts 锚定，未声明改动仍被拦', () => {
  const root = repo();
  write(root, '.agents/config/engine.json', JSON.stringify({ policyVersion: 17 }));
  const abs = write(root, REL, planText({ status: 'draft', declared: 'src/a.js' }));
  // 初始提交压到 2 小时前：保证「批准之后」窗口为空，走基线=HEAD + 工作区改动分支
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft'], {
    GIT_AUTHOR_DATE: new Date(Date.now() - 2 * 3600_000).toISOString(),
    GIT_COMMITTER_DATE: new Date(Date.now() - 2 * 3600_000).toISOString(),
  });
  write(root, REL, planText({ status: 'approved', fp: FP16, declared: 'src/a.js' }));
  ledger(root, REL, [row('approved', FP, new Date(Date.now() - 3600_000).toISOString())]);
  write(root, 'src/a.js', 'export const a = 1;\n');
  git(root, ['add', 'src/a.js']);

  const ok = scopeGate(root, abs, REL);
  assert.equal(ok.ok, true, JSON.stringify(ok));

  write(root, 'src/b.js', 'export const b = 1;\n');
  git(root, ['add', 'src/b.js']);
  clearGitCache(); // 同进程二次调用：git-core 结果缓存按 cwd+args 记忆，须清掉才看得到新改动
  const bad = scopeGate(root, abs, REL);
  assert.equal(bad.ok, false, JSON.stringify(bad));
  assert.deepEqual(bad.outOfScope, ['src/b.js']);
  assert.match(bad.reason, /自 approved 锚/);
});

test('集成：confirm-doc 批准后手改状态为 done，再确认被 R3 tamper 拒绝且台账不增行', () => {
  const root = repo();
  const abs = write(root, REL, planText());
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft']);
  const approve = spawnSync(process.execPath, [BIN, 'run', 'confirm-doc.mjs', '--', REL, '--delegated', '原话：这份计划可以批准', '--root', root], { cwd: root, encoding: 'utf8' });
  assert.equal(approve.status, 0, `${approve.stdout}\n${approve.stderr}`);

  const approved = fs.readFileSync(abs, 'utf8');
  assert.match(approved, /^状态: approved$/m);
  assert.match(approved, /^确认指纹: [0-9a-f]{16}$/m);
  fs.writeFileSync(abs, approved.replace(/^状态: approved$/m, '状态: done'));

  const shard = path.join(root, '.agents', 'confirmations.d', `${path.basename(REL, '.md')}.jsonl`);
  const before = fs.readFileSync(shard, 'utf8').trim().split('\n').filter(Boolean).length;
  const r = spawnSync(process.execPath, [BIN, 'run', 'confirm-doc.mjs', '--', REL, '--delegated', '原话：再次确认这份计划', '--root', root], { cwd: root, encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 2, out);
  assert.match(out, /未过台账对账门/);
  assert.match(out, /没有经确认门落账/);
  const after = fs.readFileSync(shard, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(after, before, '被拒的确认不得写台账');
});

test('集成（BACKLOG #82）：approved 后勾选任务并回填独立证据子行与英文 Evidence，无需 --reconfirm 即可直接 done', () => {
  const root = repo();
  const doc = [
    '---',
    '状态: draft',
    '级别: L1',
    '日期: 2026-12-13',
    '---',
    '# PLAN — closeout-norm',
    '',
    '## 改动面',
    '- src/a.js: 最小实现',
    '',
    '## 任务拆解',
    '- [ ] 1. 实现逻辑',
    '  - 留痕：（勾选时回填）',
    '',
    '## 验收标准',
    '- [ ] 1. 功能就绪',
    '- [ ] 2. Tests pass',
    '',
    '## 确认与复核',
    '- Confirmation result: pending',
    '',
  ].join('\n');
  const abs = write(root, REL, doc);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft']);

  const approve = spawnSync(process.execPath, [BIN, 'run', 'confirm-doc.mjs', '--', REL, '--delegated', '批准：按这份计划执行', '--root', root], { cwd: root, encoding: 'utf8' });
  assert.equal(approve.status, 0, `${approve.stdout}\n${approve.stderr}`);

  const approved = fs.readFileSync(abs, 'utf8');
  const checkedOut = approved
    .replace('- [ ] 1. 实现逻辑', '- [x] 1. 实现逻辑')
    .replace('  - 留痕：（勾选时回填）', '  - 留痕：deadbeef\n  - **证据**：node --test tests/a.test.mjs\n  - Evidence: npm test')
    .replace('- [ ] 1. 功能就绪', '- [x] 1. 功能就绪\n  - 证据：node --test tests/a.test.mjs')
    .replace('- [ ] 2. Tests pass', '- [x] 2. Tests pass（证据：npm test）')
    .replace('- Confirmation result: pending', '- Confirmation result: approved (2026-12-13)\n- Confirmation-gate record: reviewed');
  fs.writeFileSync(abs, checkedOut);

  const done = spawnSync(process.execPath, [BIN, 'run', 'confirm-doc.mjs', '--', REL, '--delegated', '确认已完成，可以关单', '--root', root], { cwd: root, encoding: 'utf8' });
  const out = `${done.stdout}\n${done.stderr}`;
  assert.equal(done.status, 0, out);
  assert.match(fs.readFileSync(abs, 'utf8'), /^状态: done$/m);
});
