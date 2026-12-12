import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import {
  loadVerifyPlan,
  parseSelectorOutput,
  validateVerifyPlan,
  VERIFY_PLAN_REL,
} from '../src/runtime/verify-plan.mjs';

test('validateVerifyPlan accepts commands and an optional impact selector', () => {
  const plan = validateVerifyPlan({
    commands: ['npm test', ' npm run lint '],
    impact: { command: 'node select.mjs', filesFlag: '--changed', maxFiles: 10, timeoutMs: 5000 },
  });
  assert.deepEqual(plan.commands, ['npm test', 'npm run lint']);
  assert.deepEqual(plan.impact, { command: 'node select.mjs', filesFlag: '--changed', maxFiles: 10, timeoutMs: 5000 });
  assert.equal(validateVerifyPlan({ commands: ['npm test'] }).impact, null);
});

test('validateVerifyPlan rejects malformed plans', () => {
  assert.throws(() => validateVerifyPlan(null), /JSON 对象/);
  assert.throws(() => validateVerifyPlan({ commands: [] }), /commands 不能为空/);
  assert.throws(() => validateVerifyPlan({ commands: ['x'], impact: {} }), /impact\.command/);
  assert.throws(() => validateVerifyPlan({ commands: ['x'], impact: { command: 's', filesFlag: 'files' } }), /filesFlag/);
  assert.throws(() => validateVerifyPlan({ commands: ['x'], impact: { command: 's', maxFiles: 500 } }), /maxFiles/);
});

test('loadVerifyPlan reads relative and default paths', () => {
  const dir = makeTmp('flow-kit-verify-plan-');
  fs.mkdirSync(path.join(dir, path.dirname(VERIFY_PLAN_REL)), { recursive: true });
  fs.writeFileSync(path.join(dir, VERIFY_PLAN_REL), JSON.stringify({ commands: ['npm test'] }), 'utf8');
  assert.deepEqual(loadVerifyPlan(dir).commands, ['npm test']);
  fs.writeFileSync(path.join(dir, 'custom.json'), JSON.stringify({ commands: ['node check.mjs'] }), 'utf8');
  assert.deepEqual(loadVerifyPlan(dir, 'custom.json').commands, ['node check.mjs']);
  assert.throws(() => loadVerifyPlan(dir, 'missing.json'), /无法读取验证计划/);
  fs.writeFileSync(path.join(dir, 'bad.json'), '{', 'utf8');
  assert.throws(() => loadVerifyPlan(dir, 'bad.json'), /不是合法 JSON/);
});

test('parseSelectorOutput maps selected / full / fallback', () => {
  assert.deepEqual(parseSelectorOutput('{"commands":["node check.mjs"]}'), {
    mode: 'selected', reason: 'selector', commands: ['node check.mjs'],
  });
  assert.equal(parseSelectorOutput('{"mode":"full"}').mode, 'full');
  assert.equal(parseSelectorOutput('').mode, 'fallback-full');
  assert.equal(parseSelectorOutput('not json').mode, 'fallback-full');
  assert.equal(parseSelectorOutput('{"commands":[]}').mode, 'fallback-full');
  assert.equal(parseSelectorOutput('{"foo":1}').mode, 'fallback-full');
});
