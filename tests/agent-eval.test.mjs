import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { skillPassRates } from '../templates/engine/.agents/scripts/agent-eval.mjs';
import { fileURLToPath } from 'node:url';
import { evaluate, recordEval, treeSignature, isSensitive, holdoutSignature } from '../templates/engine/.agents/scripts/agent-eval.mjs';
import { listFiles } from '../src/install/plan.mjs';

const AGENT_EVAL = fileURLToPath(new URL('../templates/engine/.agents/scripts/agent-eval.mjs', import.meta.url));

function tmp() {
  return makeTmp('agent-eval-');
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function writeResults(root, rows) {
  write(root, '.agents/evals/results.jsonl', rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

function cred(signature, extra = {}) {
  return {
    ts: new Date().toISOString(),
    signature,
    passRate: 0.9,
    tasks: 5,
    model: 'opus',
    note: '',
    ...extra,
  };
}

function checkCli(root, args) {
  return spawnSync(process.execPath, [AGENT_EVAL, 'check', '--root', root, ...args], {
    cwd: root, encoding: 'utf8',
  });
}

test('skillPassRates: ts 按数值取最新（9 vs 10 不再按字典序倒挂）', () => {
  const root = makeTmp('agent-eval-ts-');
  write(root, '.agents/evals/eval-log.json', JSON.stringify({
    version: 1,
    threshold: 0.8,
    entries: [
      { skill: 'demo', ts: 10, passRate: 0.9, tasks: 4, outcome: 'pass' },
      { skill: 'demo', ts: 9, passRate: 0.1, tasks: 4, outcome: 'fail' },
    ],
  }));
  const rates = skillPassRates(root);
  assert.equal(rates.length, 1);
  assert.equal(rates[0].skill, 'demo');
  assert.equal(rates[0].passRate, 0.9, 'ts=10 应胜过 ts=9（字典序 String(9)>String(10) 曾倒挂）');

  // ISO 串与数字混排同样按 epoch 取新
  write(root, '.agents/evals/eval-log.json', JSON.stringify({
    version: 1,
    threshold: 0.8,
    entries: [
      { skill: 'demo', ts: '2020-01-01T00:00:00.000Z', passRate: 0.2, tasks: 4, outcome: 'fail' },
      { skill: 'demo', ts: 1700000000000, passRate: 0.8, tasks: 4, outcome: 'pass' },
    ],
  }));
  assert.equal(skillPassRates(root)[0].passRate, 0.8, '可解析的时间戳按 epoch 取新');
});

test('glob matching covers skills recursively', () => {
  assert.equal(isSensitive('.agents/skills/foo/SKILL.md', ['.agents/skills/**']), true);
  assert.equal(isSensitive('.agents/skills/SKILL.md', ['.agents/skills/**']), true);
  assert.equal(isSensitive('src/app.mjs', ['.agents/skills/**']), false);
});

test('no credential -> not ok; record -> ok; changing sensitive content invalidates', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', '---\nname: demo\n---\nbody\n');

  let res = evaluate(root);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-eval-for-tree');

  recordEval(root, { passRate: 0.9, tasks: 5, model: 'opus' });
  res = evaluate(root);
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'pass');

  write(root, '.agents/skills/demo/SKILL.md', '---\nname: demo\n---\nbody v2\n');
  res = evaluate(root);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-eval-for-tree');
});

test('low pass rate is not accepted', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  recordEval(root, { passRate: 0.5, tasks: 5 });
  const res = evaluate(root);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'eval-below-threshold');
});

test('expired credential is rejected', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const old = new Date(Date.now() - 60 * 86400000);
  recordEval(root, { passRate: 0.95, tasks: 5, now: old });
  const res = evaluate(root);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'eval-expired');
});

test('signature ignores non-sensitive files', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const a = treeSignature(root).signature;
  write(root, 'src/app.mjs', 'changed\n');
  const b = treeSignature(root).signature;
  assert.equal(a, b);
});

test('record CLI rejects missing or untraceable credentials', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const run = (args) => spawnSync(process.execPath, [AGENT_EVAL, 'record', ...args], {
    cwd: root, encoding: 'utf8',
  });

  // 裸 --pass-rate 曾被 argOf 解析成 true → 落账 1.0，这是不可接受的“免测开关”。
  assert.notEqual(run(['--pass-rate']).status, 0);
  assert.notEqual(run(['--tasks', '5', '--model', 'opus']).status, 0);
  assert.notEqual(run(['--pass-rate', '0.9', '--tasks', '2', '--model', 'opus']).status, 0);
  assert.notEqual(run(['--pass-rate', '0.9', '--tasks', '5']).status, 0);
  assert.equal(run(['--pass-rate', '0.9', '--tasks', '5', '--model', 'opus']).status, 0);
  assert.equal(evaluate(root).ok, true);
});

test('record CLI stores host and promptVersion when provided', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const res = spawnSync(process.execPath, [
    AGENT_EVAL, 'record', '--pass-rate', '0.9', '--tasks', '5', '--model', 'opus',
    '--host', 'claude', '--prompt-version', '0.4.0',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const log = JSON.parse(fs.readFileSync(path.join(root, '.agents/evals/eval-log.json'), 'utf8'));
  const entry = log.entries.at(-1);
  assert.equal(entry.host, 'claude');
  assert.equal(entry.promptVersion, '0.4.0');
});

test('record CLI without host/prompt-version omits the fields', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const res = spawnSync(process.execPath, [
    AGENT_EVAL, 'record', '--pass-rate', '0.9', '--tasks', '5', '--model', 'opus',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const log = JSON.parse(fs.readFileSync(path.join(root, '.agents/evals/eval-log.json'), 'utf8'));
  const entry = log.entries.at(-1);
  assert.equal('host' in entry, false);
  assert.equal('promptVersion' in entry, false);
});

test('old-style eval-log entries without host/promptVersion still load', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const signature = treeSignature(root).signature;
  writeResults(root, [cred(signature)]);
  const ts = new Date().toISOString();
  const oldEntry = {
    ts, signature, passRate: 0.9, tasks: 5, model: 'opus', note: '', threshold: 0.8, outcome: 'pass',
  };
  write(root, '.agents/evals/eval-log.json',
    `${JSON.stringify({ version: 1, updatedAt: ts, entries: [oldEntry] })}\n`);

  const res = spawnSync(process.execPath, [
    AGENT_EVAL, 'record', '--pass-rate', '0.9', '--tasks', '5', '--model', 'opus',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(evaluate(root).ok, true);

  const log = JSON.parse(fs.readFileSync(path.join(root, '.agents/evals/eval-log.json'), 'utf8'));
  const preserved = log.entries[0];
  assert.equal('host' in preserved, false);
  assert.equal('promptVersion' in preserved, false);
  const schema = JSON.parse(fs.readFileSync(new URL('../schemas/eval-log.schema.json', import.meta.url), 'utf8'));
  for (const key of schema.properties.entries.items.required) {
    assert.ok(key in preserved, `旧条目缺少 schema 必填字段：${key}`);
  }
});

test('check --advisory --block-on-drift without any baseline stays 0', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  writeResults(root, []);
  const res = checkCli(root, ['--advisory', '--block-on-drift']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /WARN/);
});

test('check --advisory on drift without --block-on-drift stays 0', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  writeResults(root, [cred('0'.repeat(64))]);
  const res = checkCli(root, ['--advisory']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /no-eval-for-tree/);
});

test('check --advisory --block-on-drift blocks when a baseline exists but signature drifted', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  writeResults(root, [cred('0'.repeat(64))]);
  const res = checkCli(root, ['--advisory', '--block-on-drift']);
  assert.equal(res.status, 1);
  const out = `${res.stdout}${res.stderr}`;
  assert.match(out, /no-eval-for-tree/);
  assert.match(out, /--block-on-drift/);
});

test('check --advisory --block-on-drift keeps expired matching credentials advisory', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const { signature } = treeSignature(root);
  const old = new Date(Date.now() - 60 * 86400000).toISOString();
  writeResults(root, [cred(signature, { ts: old })]);
  const res = checkCli(root, ['--advisory', '--block-on-drift']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /eval-expired/);
});

test('check --strict overrides advisory config and blocks missing credentials', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  write(root, '.agents/config/agent-eval.json', JSON.stringify({ advisory: true }));
  writeResults(root, []);
  const res = checkCli(root, ['--strict']);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(`${res.stdout}${res.stderr}`, /no-eval-for-tree/);
});

test('strict check still fails on drift with or without --block-on-drift', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  write(root, '.agents/config/agent-eval.json', JSON.stringify({ advisory: false }));
  writeResults(root, [cred('0'.repeat(64))]);
  assert.equal(checkCli(root, []).status, 1);
  assert.equal(checkCli(root, ['--block-on-drift']).status, 1);
});

test('installer never ships runtime state or eval credentials', () => {
  const root = tmp();
  write(root, 'keep.md', 'x\n');
  write(root, '.agents/cache/session.jsonl', 'x\n');
  write(root, '.agents/evals/README.md', 'x\n');
  write(root, '.agents/evals/results.jsonl', 'x\n');
  write(root, '.agents/config/model-roles.local.json', '{}');
  const files = listFiles(root);
  assert.ok(files.includes('keep.md'));
  assert.ok(files.includes('.agents/evals/README.md'));
  assert.ok(!files.includes('.agents/evals/results.jsonl'));
  assert.ok(!files.includes('.agents/config/model-roles.local.json'));
  assert.ok(!files.some((f) => f.startsWith('.agents/cache/')));
});

test('agent-eval config is itself sensitive', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  const before = treeSignature(root).signature;
  write(root, '.agents/config/agent-eval.json', JSON.stringify({ threshold: 0.1 }));
  assert.notEqual(treeSignature(root).signature, before);
});

test('signature ignores CRLF/LF difference, content change still drifts', () => {
  const lfRoot = tmp();
  write(lfRoot, '.agents/skills/demo/SKILL.md', 'x\n');
  const crlfRoot = tmp();
  write(crlfRoot, '.agents/skills/demo/SKILL.md', 'x\r\n');
  assert.equal(treeSignature(lfRoot).signature, treeSignature(crlfRoot).signature);

  write(crlfRoot, '.agents/skills/demo/SKILL.md', 'changed\r\n');
  assert.notEqual(treeSignature(lfRoot).signature, treeSignature(crlfRoot).signature);
});

test('factory eval task pool is well-formed and covers enough tasks', () => {
  const url = new URL('../templates/engine/.agents/evals/tasks.tsv', import.meta.url);
  // 行尾随检出端（Windows autocrlf 检出为 CRLF）：只断言结构，断言前先归一行尾。
  const text = fs.readFileSync(url, 'utf8').replace(/\r\n/g, '\n');

  const lines = text.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
  assert.deepEqual(lines[0].split('\t'), ['task', 'expected']);
  const rows = lines.slice(1);
  assert.ok(rows.length >= 30, `expected at least 30 data rows, got ${rows.length}`);

  const ids = new Set();
  for (const line of lines) {
    const cols = line.split('\t');
    assert.equal(cols.length, 2, `expected 2 tab-separated columns: ${line}`);
  }
  for (const line of rows) {
    const id = line.split('\t')[0];
    assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `invalid kebab-case id: ${id}`);
    assert.equal(ids.has(id), false, `duplicate id: ${id}`);
    ids.add(id);
  }
  assert.equal(ids.size, rows.length);
});

test('v2 record CLI stores runs, holdout, cost and latency', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  write(root, 'holdout/tasks.tsv', 'task\texpected\nh1\tdo x\n');
  const res = spawnSync(process.execPath, [
    AGENT_EVAL, 'record', '--pass-rate', '0.9', '--tasks', '10', '--model', 'opus',
    '--runs', '3', '--cost', '1.5', '--latency', '1200',
    '--holdout', 'holdout/tasks.tsv', '--holdout-pass-rate', '0.8',
  ], { cwd: root, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const row = JSON.parse(fs.readFileSync(path.join(root, '.agents/evals/results.jsonl'), 'utf8').trim());
  assert.equal(row.runs, 3);
  assert.equal(row.costUsd, 1.5);
  assert.equal(row.latencyMs, 1200);
  assert.equal(row.holdoutPassRate, 0.8);
  assert.equal(row.holdoutSignature, holdoutSignature(root, { holdout: 'holdout/tasks.tsv' }));
});

test('v2 check enforces minRuns and accepts a compliant re-run', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  write(root, '.agents/config/agent-eval.json', JSON.stringify({
    threshold: 0.8, minTasks: 1, minRuns: 3,
  }));
  recordEval(root, { passRate: 0.9, tasks: 5, model: 'opus', runs: 1 });
  const single = evaluate(root);
  assert.equal(single.ok, false);
  assert.equal(single.reason, 'credential-incomplete');
  assert.equal(single.problems[0].code, 'insufficient-runs');

  recordEval(root, { passRate: 0.9, tasks: 5, model: 'opus', runs: 3 });
  assert.equal(evaluate(root).ok, true);
});

test('v2 check enforces holdout signature and holdout pass rate', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  write(root, 'holdout/tasks.tsv', 'task\texpected\nh1\tdo x\n');
  write(root, '.agents/config/agent-eval.json', JSON.stringify({
    threshold: 0.8, minTasks: 1, minRuns: 1, holdout: 'holdout/tasks.tsv', requireHoldout: true,
  }));

  recordEval(root, { passRate: 0.9, tasks: 5, model: 'opus' });
  const missing = evaluate(root);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'credential-incomplete');
  assert.ok(missing.problems.some((p) => p.code === 'holdout-mismatch'));
  assert.ok(missing.problems.some((p) => p.code === 'holdout-no-pass-rate'));

  recordEval(root, {
    passRate: 0.9, tasks: 5, model: 'opus',
    holdoutSignature: holdoutSignature(root, { holdout: 'holdout/tasks.tsv' }),
    holdoutPassRate: 0.85,
  });
  assert.equal(evaluate(root).ok, true);

  write(root, 'holdout/tasks.tsv', 'task\texpected\nh1\tdo y\n');
  const drifted = evaluate(root);
  assert.equal(drifted.ok, false);
  assert.ok(drifted.problems.some((p) => p.code === 'holdout-mismatch'));
});

test('v2 check enforces cost and latency budgets when configured', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  write(root, '.agents/config/agent-eval.json', JSON.stringify({
    threshold: 0.8, minTasks: 1, minRuns: 1, maxCostUsd: 1, maxLatencyMs: 1000,
  }));
  recordEval(root, { passRate: 0.9, tasks: 5, model: 'opus', costUsd: 2, latencyMs: 1500 });
  const over = evaluate(root);
  assert.equal(over.ok, false);
  assert.ok(over.problems.some((p) => p.code === 'cost-over-budget'));
  assert.ok(over.problems.some((p) => p.code === 'latency-over-budget'));

  recordEval(root, { passRate: 0.9, tasks: 5, model: 'opus', costUsd: 0.5, latencyMs: 500 });
  assert.equal(evaluate(root).ok, true);
});

test('v2 record CLI rejects runs below minRuns instead of writing a red credential', () => {
  const root = tmp();
  write(root, '.agents/skills/demo/SKILL.md', 'x\n');
  write(root, '.agents/config/agent-eval.json', JSON.stringify({ threshold: 0.8, minTasks: 1, minRuns: 3 }));
  const run = (runs) => spawnSync(process.execPath, [
    AGENT_EVAL, 'record', '--pass-rate', '0.9', '--tasks', '5', '--model', 'opus', '--runs', String(runs),
  ], { cwd: root, encoding: 'utf8' });
  const bad = run(1);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /minRuns|runs/);
  assert.equal(fs.existsSync(path.join(root, '.agents/evals/results.jsonl')), false);
  assert.equal(run(3).status, 0);
});
