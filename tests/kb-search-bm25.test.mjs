import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

// R10-3：kb-search BM25 排序 + hit@k 评测（legacy vs BM25）。评测只读语料，
// 不写遥测；无可判查询时显式 insufficient-data。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const KB = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'kb-search.mjs');

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function fixture() {
  const root = makeTmp('flow-kit-kb-bm25-');
  const install = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', 'node', '--target', root], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(install.status, 0, install.stderr);
  write(root, 'wiki/topic/relevant.md', '# 相关\n\nneedle 缓存约定：只写局部本文。\n');
  write(root, 'wiki/topic/other.md', '# 其他\n\nfiller 占位内容。\n');
  return root;
}

function evalRun(root, spec, extra = []) {
  const evalFile = path.join(root, 'eval.json');
  fs.writeFileSync(evalFile, JSON.stringify(spec, null, 2));
  return spawnSync(process.execPath, [KB, '--scope', 'wiki', '--eval', evalFile, '--k', '1', '--json', '--no-telemetry', ...extra], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
}

test('BM25 ranking is used by default and hit@k compares legacy vs BM25', () => {
  const root = fixture();
  const r = evalRun(root, {
    queries: [
      { query: 'needle', expected: ['wiki/topic/relevant.md'] },
      { query: 'absent-term', expected: ['wiki/topic/relevant.md'] },
    ],
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.status, 'ok');
  assert.equal(out.k, 1);
  assert.equal(out.queries, 2);
  assert.equal(out.evaluated, 1);
  assert.equal(out.legacy.hits, 1);
  assert.equal(out.bm25.hits, 1);
  assert.equal(out.legacy.hitAtK, 100);
  assert.equal(out.bm25.hitAtK, 100);
  const absent = out.rows.find((row) => row.query === 'absent-term');
  assert.equal(absent.status, 'no-hits');
});

test('eval reports insufficient-data when nothing is decidable', () => {
  const root = fixture();
  const r = evalRun(root, {
    queries: [
      { query: 'absent-term', expected: ['wiki/topic/relevant.md'] },
      { query: 'needle', expected: [] },
    ],
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.status, 'insufficient-data');
  assert.equal(out.evaluated, 0);
  assert.equal(out.legacy.hitAtK, null);
  assert.equal(out.bm25.hitAtK, null);
});

test('normal search output announces BM25 ranking', () => {
  const root = fixture();
  const r = spawnSync(process.execPath, [KB, '--scope', 'wiki', 'needle', '--no-telemetry'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /排序：BM25/);
  assert.match(r.stdout, /wiki\/topic\/relevant\.md/);
});
