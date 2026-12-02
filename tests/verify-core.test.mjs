// verify-core 进程内单测：计数捕获与门禁预算判定的真值表。
// verify.mjs 主体（16 门编排、git/fs 取证）仍由 spawn 测试覆盖；此处只钉纯判据边界。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCounts, gateBudgetFromConfig } from '../templates/engine/.agents/scripts/verify-core.mjs';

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
