// tests/confirm-revert.test.mjs — R10-1：脚本化撤销 + 同批受控重来（--revert → --batch）
// 锁两件事：
//   1) --revert 只受理机器落账的 approved（确认指纹绑定）、须复用授权该批准的原话；写入 revert-draft
//      注记行并删除确认指纹，approved → draft。
//   2) 撤销后，跨文档引文复用门把被作废的批准行视为不存在——同批文档可用同一句原话一次 --batch 重来；
//      不撤销就换文档复用、或借撤销扩用到无关文档，仍被拦。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { findReusedDelegatedQuote } from '../templates/engine/.agents/scripts/quote-grounding.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'flow-kit.mjs');
const A = 'workflow/plans/2026-12-12-alpha.md';
const B = 'workflow/plans/2026-12-12-beta.md';
const Q = '原话：这两个方案都按这个思路做，可以开始';
const Q2 = '原话：换个说法，这个也批准';

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

function repo() {
  const root = makeTmp('flow-kit-revert-');
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 't@t']);
  git(root, ['config', 'user.name', 't']);
  return root;
}

function planText() {
  return [
    '---', '状态: draft', '级别: L1', '日期: 2026-12-12', '---',
    '# PLAN — demo', '', '## 入口', '- 来源：工单', '- 目标：验证撤销与同批重来',
  ].join('\n') + '\n';
}

function writePlan(root, rel) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, planText());
  return abs;
}

function run(root, args) {
  return spawnSync(process.execPath, [BIN, 'run', 'confirm-doc.mjs', '--', ...args, '--root', root], { cwd: root, encoding: 'utf8' });
}

function rows(root) {
  const out = [];
  const dir = path.join(root, '.agents', 'confirmations.d');
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

function approve(root, rel, quote = Q) {
  return run(root, [rel, '--delegated', quote]);
}

test('撤销 → 同批 --batch 重来：一句原话覆盖的两份 plan 都能被确认', () => {
  const root = repo();
  writePlan(root, A);
  writePlan(root, B);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: drafts']);

  const first = approve(root, A);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);

  // 误逐份：第二份被跨文档复用门拒绝，提示指向 --revert
  const second = approve(root, B);
  const secondOut = `${second.stdout}${second.stderr}`;
  assert.equal(second.status, 2, secondOut);
  assert.match(secondOut, /跨文档引文复用门/);
  assert.match(secondOut, /--revert/);

  // 受控重来：撤销 A，再以同一句原话 --batch 确认 A+B
  const rev = run(root, [A, '--revert', '--delegated', Q]);
  assert.equal(rev.status, 0, `${rev.stdout}\n${rev.stderr}`);
  const aText = fs.readFileSync(path.join(root, A), 'utf8');
  assert.match(aText, /^状态: draft$/m);
  assert.doesNotMatch(aText, /^确认指纹:/m);
  const revRow = rows(root).filter((r) => r.doc === A && r.stage === 'revert-draft');
  assert.equal(revRow.length, 1);
  assert.equal(revRow[0].fingerprint, 'n/a');
  assert.equal(revRow[0].source, 'chat-delegated-revert');

  const batch = run(root, [A, B, '--batch', '--delegated', Q]);
  assert.equal(batch.status, 0, `${batch.stdout}\n${batch.stderr}`);
  for (const rel of [A, B]) {
    assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m, rel);
  }
  const lastBatch = rows(root).filter((r) => r.doc === A && r.stage === 'approved').at(-1);
  assert.match(lastBatch.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(lastBatch.quote, Q);
});

test('撤销须复用授权该批准的原话：换一句 → 拒绝且不写盘/不落账', () => {
  const root = repo();
  writePlan(root, A);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft']);
  assert.equal(approve(root, A).status, 0);
  const before = fs.readFileSync(path.join(root, A), 'utf8');
  const rowsBefore = rows(root).length;

  const r = run(root, [A, '--revert', '--delegated', Q2]);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 2, out);
  assert.match(out, /撤销须复用授权该批准的用户原话/);
  assert.equal(fs.readFileSync(path.join(root, A), 'utf8'), before);
  assert.equal(rows(root).length, rowsBefore);
});

test('撤销前置：非 approved 与无确认指纹的存量件不提供脚本化撤销', () => {
  const root = repo();
  writePlan(root, A);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft']);
  const draft = run(root, [A, '--revert', '--delegated', Q]);
  assert.equal(draft.status, 2, `${draft.stdout}${draft.stderr}`);
  assert.match(`${draft.stdout}${draft.stderr}`, /仅受理 approved/);

  const legacy = 'workflow/plans/2026-12-12-legacy.md';
  const abs = path.join(root, legacy);
  fs.writeFileSync(abs, planText().replace('状态: draft', '状态: approved'));
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c1: legacy approved']);
  const r = run(root, [legacy, '--revert', '--delegated', Q]);
  assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
  assert.match(`${r.stdout}${r.stderr}`, /无「确认指纹」/);
});

test('--revert 与 --batch/--to/--reconfirm 互斥', () => {
  const root = repo();
  writePlan(root, A);
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'c0: draft']);
  for (const extra of [['--batch'], ['--to', 'cancelled'], ['--reconfirm']]) {
    const r = run(root, [A, '--revert', '--delegated', Q, ...extra]);
    assert.equal(r.status, 1, `${extra.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(`${r.stdout}${r.stderr}`, /互斥/);
  }
  const multi = run(root, [A, B, '--revert', '--delegated', Q]);
  assert.equal(multi.status, 1, `${multi.stdout}${multi.stderr}`);
  assert.match(`${multi.stdout}${multi.stderr}`, /一次仅撤销一份/);
});

test('复用门单元：撤销行只有在该文档属于本次调用时才作废旧批准', () => {
  const docA = { doc: A, stage: 'approved', fingerprint: 'a'.repeat(64), ts: '2026-12-12T00:00:00.000Z', source: 'chat-delegated', quote: Q, batch: 'old' };
  const rev = { doc: A, stage: 'revert-draft', fingerprint: 'n/a', ts: '2026-12-12T01:00:00.000Z', source: 'chat-delegated-revert', quote: Q };
  // 同批包含 A → 旧行作废，B 可用同一句
  assert.equal(findReusedDelegatedQuote([docA, rev], { quote: Q, doc: B, batchDocs: [A, B] }), null);
  // 单份确认 B（A 不在本次调用）→ 仍判复用
  assert.notEqual(findReusedDelegatedQuote([docA, rev], { quote: Q, doc: B }), null);
  // 无关文档即使同批也不行
  assert.notEqual(findReusedDelegatedQuote([docA, rev], { quote: Q, doc: B, batchDocs: [B, 'workflow/plans/other.md'] }), null);
  // 无撤销注记 → 一律判复用
  assert.notEqual(findReusedDelegatedQuote([docA], { quote: Q, doc: B, batchDocs: [A, B] }), null);
});
