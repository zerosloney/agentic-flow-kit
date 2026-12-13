import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

// R10-4：「安装 → new-task → 确认」的脚本化等价路径可复现：
// install → workflow new 生成 L1 plan → confirm-doc 委托原话批准。
// 真实上手（含 intent/spec 与模型思考）按 30 分钟预算设计，实测记录在 docs/MODULE_MAP.md。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const BUDGET_MS = 30 * 60 * 1000;

function run(args, cwd, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1', ...extraEnv },
  });
}

test('install → workflow new → delegated confirmation completes within the 30-minute budget', () => {
  const root = makeTmp('flow-kit-quickstart-');
  spawnSync('git', ['init', '-q'], { cwd: root });
  const started = Date.now();

  const install = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.'], root);
  assert.equal(install.status, 0, install.stderr);

  const created = run(['workflow', 'new', '--topic', 'demo-entropy', '--type', 'plan', '--target', '.'], root);
  assert.equal(created.status, 0, created.stderr);
  const plans = fs.readdirSync(path.join(root, 'workflow', 'plans')).filter((n) => n.endsWith('-demo-entropy.md'));
  assert.equal(plans.length, 1);

  const approved = run(['run', 'confirm-doc.mjs', '--', `workflow/plans/${plans[0]}`, '--delegated', '原话：就按这份 demo-entropy 计划做', '--root', '.'], root);
  assert.equal(approved.status, 0, `${approved.stdout}\n${approved.stderr}`);
  const doc = fs.readFileSync(path.join(root, 'workflow', 'plans', plans[0]), 'utf8');
  assert.match(doc, /^状态: approved$/m);

  const ledger = path.join(root, '.agents', 'confirmations.d');
  const rows = fs.readdirSync(ledger).flatMap((name) => fs.readFileSync(path.join(ledger, name), 'utf8')
    .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'approved');
  assert.equal(rows[0].source, 'chat-delegated');

  const elapsed = Date.now() - started;
  assert.ok(elapsed < BUDGET_MS, `path took ${elapsed}ms, budget ${BUDGET_MS}ms`);
});
