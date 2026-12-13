import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { recordId } from '../templates/engine/.agents/scripts/memory-lifecycle.mjs';

// R10-3：确认台账引用 memory id。--memory 只接受 memory-lifecycle 生成的 id；
// 台账行纯增 memory 字段，其余字段口径不变。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRoot() {
  const dir = makeTmp('fk-confirm-memory-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function writeDoc(root, rel, status = 'draft') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `---\n状态: ${status}\n级别: L1\n日期: 2026-11-18\n---\n# PLAN — demo\n\n## 入口\n- 来源：工单\n- 目标：验证 memory id 引用\n`);
  return abs;
}

function writeMemory(root, records) {
  const abs = path.join(root, '.agents', 'memory', 'records.jsonl');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function memoryRecord(id, text, state = 'active') {
  return { id, key: text, text, state, source: { kind: 'manual', ref: '' }, refs: [], tags: [], hits: 0 };
}

function readLedger(root) {
  const rows = [];
  const dir = path.join(root, '.agents', 'confirmations.d');
  const files = [path.join(root, '.agents', 'confirmations.jsonl')];
  if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) files.push(path.join(dir, name));
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      rows.push(JSON.parse(line));
    }
  }
  return rows;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
}

test('delegated confirmation records memory ids on approved and done rows', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-11-18-demo.md';
  const abs = writeDoc(root, rel);
  const id1 = recordId('测试记忆一', '先复现失败再修');
  const id2 = recordId('测试记忆二', '提交前跑全量测试');
  writeMemory(root, [memoryRecord(id1, '先复现失败再修'), memoryRecord(id2, '提交前跑全量测试')]);

  const approve = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：就按这个计划做', '--memory', `${id1},${id2}`, '--root', root], root);
  assert.equal(approve.status, 0, `${approve.stdout}\n${approve.stderr}`);
  let rows = readLedger(root);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].memory, [id1, id2]);

  const done = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按计划关单', '--memory', id1, '--root', root], root);
  assert.equal(done.status, 0, `${done.stdout}\n${done.stderr}`);
  assert.match(fs.readFileSync(abs, 'utf8'), /^状态: done$/m);
  rows = readLedger(root);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].memory, [id1]);
});

test('--memory is repeatable and deduplicates', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-11-18-demo.md';
  writeDoc(root, rel);
  const id1 = recordId('k1', 't1');
  const id2 = recordId('k2', 't2');
  writeMemory(root, [memoryRecord(id1, 't1'), memoryRecord(id2, 't2')]);
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：批准', '--memory', id1, '--memory', `${id2},${id1}`, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.deepEqual(readLedger(root)[0].memory, [id1, id2]);
});

test('unknown or malformed memory ids are refused before any write', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-11-18-demo.md';
  const abs = writeDoc(root, rel);
  const known = recordId('k1', 't1');
  writeMemory(root, [memoryRecord(known, 't1')]);
  const before = fs.readFileSync(abs, 'utf8');

  for (const bad of ['m-000000000000', 'not-a-memory-id']) {
    const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：批准', '--memory', bad, '--root', root], root);
    assert.notEqual(r.status, 0, `${bad}: ${r.stdout}`);
    assert.match(`${r.stdout}${r.stderr}`, /记忆 id|memory/);
    assert.equal(readLedger(root).length, 0, 'refused call must not write the ledger');
    assert.equal(fs.readFileSync(abs, 'utf8'), before, 'refused call must not touch the document');
  }
});

test('no --memory leaves ledger rows byte-compatible (field absent)', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-11-18-demo.md';
  writeDoc(root, rel);
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：批准', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal('memory' in readLedger(root)[0], false);
});
