// verify-core 进程内单测：计数捕获与门禁预算判定的真值表。
// verify.mjs 主体（16 门编排、git/fs 取证）仍由 spawn 测试覆盖；此处只钉纯判据边界。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { parseCounts, gateBudgetFromConfig } from '../templates/engine/.agents/scripts/verify-core.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const VERIFY = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'verify.mjs');

test('verify: stack detection degradation is loud, missing engine.json is not', () => {
  const absentDir = makeTmp('flow-kit-verify-stack-');
  const absent = spawnSync(process.execPath, [VERIFY, '--help'], { cwd: absentDir, encoding: 'utf8' });
  assert.equal(absent.status, 0, absent.stderr);
  assert.doesNotMatch(absent.stderr, /engine\.json 读取失败/);
  assert.match(absent.stderr, /未识别技术栈/);

  const brokenDir = makeTmp('flow-kit-verify-stack-broken-');
  fs.mkdirSync(path.join(brokenDir, '.agents', 'config', 'engine.json'), { recursive: true });
  const broken = spawnSync(process.execPath, [VERIFY, '--help'], { cwd: brokenDir, encoding: 'utf8' });
  assert.equal(broken.status, 0, broken.stderr);
  assert.match(broken.stderr, /engine\.json 读取失败/);
});

test('verify-core: parseCounts 优先取「断言合计」汇总行', () => {
  const out = 'noise\n合计: PASS 3 / FAIL 1\n断言合计 PASS 10 / FAIL 2\n';
  assert.deepEqual(parseCounts(out), { passed: 10, failed: 2 });
});

test('verify-core: parseCounts 无汇总行时取末条「合计:」', () => {
  const out = '合计: PASS 1 / FAIL 0\n套件 B\n合计: PASS 4 / FAIL 2\n';
  assert.deepEqual(parseCounts(out), { passed: 4, failed: 2 });
});

test('verify-core: parseCounts 无匹配 / 空输入 → null', () => {
  assert.equal(parseCounts('all good'), null);
  assert.equal(parseCounts(''), null);
  assert.equal(parseCounts(undefined), null);
});

test('verify-core: gateBudgetFromConfig 正整数通过，零/负/非数值/缺键 → null', () => {
  assert.equal(gateBudgetFromConfig({ 'gate-a': 5 }, 'gate-a'), 5);
  assert.equal(gateBudgetFromConfig({ 'gate-a': '7' }, 'gate-a'), 7);
  assert.equal(gateBudgetFromConfig({ 'gate-a': 0 }, 'gate-a'), null);
  assert.equal(gateBudgetFromConfig({ 'gate-a': -3 }, 'gate-a'), null);
  assert.equal(gateBudgetFromConfig({ 'gate-a': 'abc' }, 'gate-a'), null);
  assert.equal(gateBudgetFromConfig({}, 'gate-a'), null);
  assert.equal(gateBudgetFromConfig(null, 'gate-a'), null);
});

test('verify --product --list emits only product cohort gates (no engine or security gates)', () => {
  const dir = makeTmp('flow-kit-verify-product-');
  const run = (args) => spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  const inst = run(['install', '--agent', 'trae', '--stack', 'node', '--target', '.']);
  assert.equal(inst.status, 0, inst.stderr);

  const list = run(['run', 'verify.mjs', '--product', '--list']);
  assert.equal(list.status, 0, list.stdout + list.stderr);
  const ids = list.stdout.split(/\r?\n/).filter(Boolean);
  for (const expectedProduct of ['code-architecture', 'code-audit-fields', 'code-delete-guard', 'wiki-consistency']) {
    assert.ok(ids.includes(expectedProduct), `verify --product must include ${expectedProduct}`);
  }
  for (const excluded of ['scripts-syntax', 'check-loop', 'rule-budget', 'secrets-scan', 'sbom-license', 'devcontainer']) {
    assert.equal(ids.includes(excluded), false, `verify --product must exclude ${excluded}`);
  }
});
