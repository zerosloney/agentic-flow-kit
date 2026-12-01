import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTmp } from './helpers/tmp.mjs';
import { DagEngine, RUN_STATUS, NODE_STATUS } from '../src/workflow/dag-engine.mjs';
import { FAILURE_CATEGORIES, saveHealingRecord } from '../src/workflow/self-healing.mjs';
import { DEFAULT_AGENT_CONTRACTS } from '../src/governance/agent-gateway.mjs';
import {
  PRESCRIPTION_STORE_REL,
  mapFailureCategoryToPrescription,
  createPrescription,
  calculateDecayedConfidence,
  loadPrescriptionStore,
  savePrescriptionStore,
  matchPrescriptionsForFailure,
  recordDagHealingOutcome,
  syncDagRunsToPrescriptions,
} from '../src/workflow/prescription-flywheel.mjs';
import { extractDefectPatterns } from '../templates/engine/.agents/scripts/skill-optimizer.mjs';

function tmpRepo() {
  const dir = makeTmp('flow-kit-rx-flywheel-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

test('mapFailureCategoryToPrescription prevents transient env errors from polluting store', () => {
  assert.equal(mapFailureCategoryToPrescription(FAILURE_CATEGORIES.SYNTAX_OR_TYPE_ERROR), 'syntax');
  assert.equal(mapFailureCategoryToPrescription(FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE), 'test-failure');
  assert.equal(mapFailureCategoryToPrescription(FAILURE_CATEGORIES.LINT_OR_STYLE_VIOLATION), 'template-lint');
  assert.equal(mapFailureCategoryToPrescription(FAILURE_CATEGORIES.GATEWAY_OR_BOUNDARY_VIOLATION), 'touch-set');
  assert.equal(mapFailureCategoryToPrescription(FAILURE_CATEGORIES.TRANSIENT_OR_ENVIRONMENT), null);

  const repo = tmpRepo();
  const res = recordDagHealingOutcome(repo, {
    classification: { category: FAILURE_CATEGORIES.TRANSIENT_OR_ENVIRONMENT, signatures: ['ETIMEDOUT'] },
    succeeded: true,
  });
  assert.equal(res.updated, false);
  assert.equal(res.skippedTransient, true);
  assert.equal(fs.existsSync(path.join(repo, PRESCRIPTION_STORE_REL)), false);
});

test('calculateDecayedConfidence applies 14-day half-life and matchPrescriptionsForFailure ranks Top-K', () => {
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  const freshRx = createPrescription({
    category: 'syntax',
    failurePattern: 'Cannot find module foo.mjs',
    actionableFix: 'Add .mjs extension in ESM import for src/foo.mjs',
    targetFiles: ['src/foo.mjs'],
    confidence: 0.9,
    createdAt: '2026-11-25T00:00:00.000Z',
  });
  const staleRx = createPrescription({
    category: 'syntax',
    failurePattern: 'Unexpected token in bar.mjs',
    actionableFix: 'Fix syntax error in src/bar.mjs',
    targetFiles: ['src/bar.mjs'],
    confidence: 0.9,
    createdAt: '2026-10-01T00:00:00.000Z',
  });

  assert.equal(calculateDecayedConfidence(freshRx, { now }), 0.9);
  assert.ok(calculateDecayedConfidence(staleRx, { now }) < 0.3);

  const matches = matchPrescriptionsForFailure([staleRx, freshRx], {
    classification: {
      category: FAILURE_CATEGORIES.SYNTAX_OR_TYPE_ERROR,
      signatures: ['Cannot find module foo.mjs'],
      failingFiles: ['src/foo.mjs'],
      summary: 'Missing module import',
    },
    failingFiles: ['src/foo.mjs'],
    now,
    threshold: 0.2,
  });

  assert.equal(matches.length, 1);
  assert.equal(matches[0].id, freshRx.id);
  assert.ok(matches[0].matchScore > 0.7);
});

test('recordDagHealingOutcome reinforces on success and penalizes on failure', () => {
  const repo = tmpRepo();
  const rx = createPrescription({
    category: 'test-failure',
    failurePattern: 'AssertionError expected 1 to equal 2',
    actionableFix: 'Return 2 instead of 1',
    targetFiles: ['src/math.mjs'],
    confidence: 0.7,
  });
  savePrescriptionStore(repo, [rx]);

  // 1. 自愈成功强化 (+0.1)
  recordDagHealingOutcome(repo, {
    classification: {
      category: FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE,
      signatures: ['AssertionError expected 1 to equal 2'],
      failingFiles: ['src/math.mjs'],
    },
    succeeded: true,
    matchedPrescriptionIds: [rx.id],
  });
  let loaded = loadPrescriptionStore(repo);
  assert.equal(loaded[0].confidence, 0.8);
  assert.equal(loaded[0].successCount, 1);

  // 2. 自愈失败降权 (-0.2)
  recordDagHealingOutcome(repo, {
    classification: {
      category: FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE,
      signatures: ['AssertionError expected 1 to equal 2'],
      failingFiles: ['src/math.mjs'],
    },
    succeeded: false,
    matchedPrescriptionIds: [rx.id],
  });
  loaded = loadPrescriptionStore(repo);
  assert.equal(loaded[0].confidence, 0.6);
  assert.equal(loaded[0].failureCount, 1);
});

test('End-to-End Flywheel: DagEngine run 1 heals & persists prescription -> run 2 injects it -> skill-optimizer extracts it', async () => {
  const repo = tmpRepo();

  const dag = {
    name: 'flywheel-e2e',
    nodes: [
      { id: 'test-node', role: 'tester', action: 'run-script', command: 'npm test', dependsOn: [] },
    ],
  };

  // Run 1：首次遇到测试断言失败，自愈成功后应沉淀至 .agents/notes/prescriptions.json
  let fixedRun1 = false;
  const engine1 = new DagEngine({
    target: repo,
    dag,
    contracts: DEFAULT_AGENT_CONTRACTS,
    selfHeal: { enabled: true, maxDepth: 1, maxBudget: 2 },
    executor: async (node, ctx) => {
      if (node.id === 'test-node') {
        if (ctx.isHealingVerification || fixedRun1) return { ok: true };
        return {
          ok: false,
          stderr: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal at src/calc.mjs:10',
        };
      }
      if (node.action === 'diagnose') return { ok: true };
      if (node.id.startsWith('heal-fix-')) {
        fixedRun1 = true;
        return { ok: true, touchedFiles: [] };
      }
      return { ok: true };
    },
  });

  const res1 = await engine1.run();
  assert.equal(res1.status, RUN_STATUS.COMPLETED);
  assert.equal(res1.nodes['test-node'].status, NODE_STATUS.COMPLETED);
  assert.equal(res1.nodes['test-node'].healed, true);

  const store = loadPrescriptionStore(repo);
  assert.equal(store.length, 1);
  assert.equal(store[0].category, 'test-failure');

  // Run 2：再次遇到同类故障，HealingPlanGenerator 应自动注入 Run 1 沉淀的历史处方
  let capturedPrompt = '';
  let capturedAppliedIds = [];
  let fixedRun2 = false;
  const engine2 = new DagEngine({
    target: repo,
    dag,
    contracts: DEFAULT_AGENT_CONTRACTS,
    selfHeal: { enabled: true, maxDepth: 1, maxBudget: 2 },
    executor: async (node, ctx) => {
      if (node.id === 'test-node') {
        if (ctx.isHealingVerification || fixedRun2) return { ok: true };
        return {
          ok: false,
          stderr: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal at src/calc.mjs:10',
        };
      }
      if (node.action === 'diagnose') {
        capturedPrompt = ctx.healingPlan?.remediationPrompt || '';
        capturedAppliedIds = ctx.healingPlan?.appliedPrescriptionIds || [];
        return { ok: true };
      }
      if (node.id.startsWith('heal-fix-')) {
        fixedRun2 = true;
        return { ok: true, touchedFiles: [] };
      }
      return { ok: true };
    },
  });

  const res2 = await engine2.run();
  assert.equal(res2.status, RUN_STATUS.COMPLETED);
  assert.ok(capturedAppliedIds.includes(store[0].id), 'Run 2 should match and apply prescription from Run 1');
  assert.match(capturedPrompt, /历史验证处方参考/);
  assert.match(capturedPrompt, new RegExp(store[0].id));

  // 验证置信度因 Run 2 再次验证成功从 0.8 提升至 0.9
  const updatedStore = loadPrescriptionStore(repo);
  assert.equal(updatedStore[0].confidence, 0.9);
  assert.equal(updatedStore[0].successCount, 2);

  // 验证与 evolution.mjs / skill-optimizer.mjs 完全互通：extractDefectPatterns 可直接提取该处方
  const defectPatterns = extractDefectPatterns({ prescriptions: updatedStore });
  assert.ok(defectPatterns.length > 0);
  assert.ok(defectPatterns.some((d) => d.category === 'test-failure'));
});

test('syncDagRunsToPrescriptions is idempotent across historical DAG self-healing records', () => {
  const repo = tmpRepo();
  saveHealingRecord(repo, 'dag-hist-1', {
    targetNodeId: 'lint-step',
    attempt: 1,
    status: 'healed',
    category: 'LINT_OR_STYLE_VIOLATION',
    signatures: ['ESLint unused-vars error in src/index.mjs'],
    failingFiles: ['src/index.mjs'],
    remediationIntent: 'Remove unused imports in src/index.mjs',
    planId: 'heal-lint-1',
    createdAt: '2026-12-01T09:00:00.000Z',
  });

  const s1 = syncDagRunsToPrescriptions(repo);
  assert.equal(s1.syncedCount, 1);
  assert.equal(s1.totalPrescriptions, 1);

  const s2 = syncDagRunsToPrescriptions(repo);
  assert.equal(s2.syncedCount, 1);
  assert.equal(s2.totalPrescriptions, 1);
});
