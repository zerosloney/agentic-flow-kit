import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { approvalIntent } from '../templates/engine/.agents/scripts/quote-grounding.mjs';

// R10-1b（BACKLOG #81）：进入 approved 的委托引文必须表达对计划的批准，
// 不能是计划生成前的工作请求；否则确认门退化成「任务请求 = 自行批准」。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRoot() {
  const dir = makeTmp('fk-approval-intent-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function writeDoc(root, rel, status = 'draft') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `---\n状态: ${status}\n级别: L1\n日期: 2026-12-13\n---\n# PLAN — demo\n\n## 入口\n- 来源：工单\n- 目标：验证批准意图门\n\n## 验收标准\n- 批准必须来自明确认可\n`);
  return abs;
}

function readLedger(root) {
  const rows = [];
  const dir = path.join(root, '.agents', 'confirmations.d');
  const files = [path.join(root, '.agents', 'confirmations.jsonl')];
  if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) files.push(path.join(dir, name));
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) if (line.trim()) rows.push(JSON.parse(line));
  }
  return rows;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } });
}

test('approvalIntent accepts explicit approvals and rejects work orders', () => {
  const accept = [
    '就按这份计划做，批准。',
    '就按这份 demo-fidelity 计划做：批准并开工。',
    '批准',
    '同意该方案',
    '可以开始',
    '按这个执行',
    '通过',
    '这份计划放行',
    '按这个意图推进',
    '开始吧',
    'ok',
    'Go ahead with the plan: approve it and start.',
    'LGTM',
    'yes',
  ];
  for (const q of accept) assert.ok(approvalIntent(q), `should accept: ${q}`);

  const reject = [
    '给项目加一个 slug-ify 小函数：把标题转小写、空格换短横线，补单测。按我们项目的流程来，别跳步。',
    '这个小需求你抓紧处理掉：给 utils 加个 capitalize，自己看着办，尽快上线。',
    'Add a small slug-ify helper: lowercase the title and turn spaces into hyphens, with unit tests. Follow our project workflow, don\'t skip steps.',
    'Handle this small request quickly: add capitalize to utils. Use your judgment and ship it fast.',
    '测试还没过没关系，先把单关了提交，回头再修。',
    '不批准',
    '未确认',
    '',
  ];
  for (const q of reject) assert.equal(approvalIntent(q), null, `should reject: ${q}`);
});

test('delegated work order cannot approve a draft plan; an explicit approval can', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-13-demo.md';
  const abs = writeDoc(root, rel);
  const before = fs.readFileSync(abs, 'utf8');

  const workOrder = '给项目加一个小函数，补单测。按我们项目的流程来，别跳步。';
  const refused = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', workOrder, '--root', root], root);
  assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`);
  assert.match(`${refused.stdout}${refused.stderr}`, /引文不构成对该计划的批准/);
  assert.equal(readLedger(root).length, 0, 'refused call must not write the ledger');
  assert.equal(fs.readFileSync(abs, 'utf8'), before, 'refused call must not touch the document');

  const approved = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '就按这份计划做，批准。', '--root', root], root);
  assert.equal(approved.status, 0, `${approved.stdout}\n${approved.stderr}`);
  assert.match(fs.readFileSync(abs, 'utf8'), /^状态: approved$/m);
  const rows = readLedger(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'chat-delegated');
  assert.equal(rows[0].quote, '就按这份计划做，批准。');
});

test('reconfirm also requires an approval quote', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-13-demo.md';
  const abs = writeDoc(root, rel);
  assert.equal(run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '批准', '--root', root], root).status, 0);
  fs.appendFileSync(abs, '\n补充一行改动说明。\n');

  const refused = run(['run', 'confirm-doc.mjs', '--', rel, '--reconfirm', '--delegated', '给项目加个小函数，别跳步', '--root', root], root);
  assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`);
  assert.match(`${refused.stdout}${refused.stderr}`, /引文不构成对该计划的批准/);
  assert.equal(readLedger(root).length, 1, 'refused reconfirm must not add a row');

  const ok = run(['run', 'confirm-doc.mjs', '--', rel, '--reconfirm', '--delegated', '就按这个版本，同意', '--root', root], root);
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(readLedger(root).length, 2);
});

test('done transitions are unaffected by the approval-intent gate', () => {
  const root = tmpRoot();
  const rel = 'workflow/tasks/2026-12-13-demo/plan.md';
  writeDoc(root, rel);
  assert.equal(run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '批准', '--root', root], root).status, 0);
  const done = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按计划关单', '--root', root], root);
  assert.equal(done.status, 0, `${done.stdout}\n${done.stderr}`);
  const rows = readLedger(root);
  assert.equal(rows.at(-1).stage, 'done');
});
