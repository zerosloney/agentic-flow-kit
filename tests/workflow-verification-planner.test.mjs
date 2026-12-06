import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectRiskLevel, planVerification } from '../src/workflow/verification-planner.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

test('verification planner detects risk from changed surfaces', () => {
  assert.equal(detectRiskLevel(['docs/guide.md']), 'L0');
  assert.equal(detectRiskLevel(['src/service.js']), 'L1');
  assert.equal(detectRiskLevel(['src/api/routes.js']), 'L2');
  assert.equal(detectRiskLevel(['db/migrations/001.sql']), 'L3');
});

test('verification planner combines TIA, package scripts and review policy', () => {
  const dir = makeTmp('flow-kit-verify-plan-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    scripts: { test: 'node --test', lint: 'eslint .', typecheck: 'tsc --noEmit', build: 'tsc' },
  }));
  const report = planVerification(dir, {
    files: ['src/service.ts'],
    tia: { mode: 'incremental', command: 'node --test tests/service.test.ts', impactedTests: ['tests/service.test.ts'], reason: 'fixture' },
  });
  assert.equal(report.riskLevel, 'L1');
  assert.ok(report.confidence >= 0.75);
  assert.deepEqual(report.plan.map((step) => step.name), ['scripts-syntax', 'tests', 'lint', 'typecheck', 'build']);
  assert.equal(report.plan.find((step) => step.name === 'tests').command, 'npm test');
  assert.equal(report.advisory[0].name, 'test-impact');
  assert.equal(report.advisory[0].command, 'node --test tests/service.test.ts');
  assert.ok(report.skipped.some((item) => item.name === 'independent-review'));

  const risky = planVerification(dir, {
    files: ['src/auth/session.ts'],
    level: 'L3',
    tia: { mode: 'full', command: 'npm test', impactedTests: [], reason: 'core fallback' },
  });
  assert.ok(risky.plan.some((step) => step.name === 'independent-review'));
  assert.ok(risky.plan.some((step) => step.name === 'security-review'));
});

test('workflow verify-plan CLI emits a JSON plan', () => {
  const dir = makeTmp('flow-kit-verify-plan-cli-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const r = spawnSync(process.execPath, [BIN, 'workflow', 'verify-plan', '--files', 'src/api/routes.ts', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.riskLevel, 'L2');
  assert.ok(report.plan.some((step) => step.name === 'tests'));
  assert.ok(report.plan.some((step) => step.name === 'independent-review'));
});
