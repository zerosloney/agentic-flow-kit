import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { collect, renderMarkdown } from '../templates/engine/.agents/scripts/outcome-metrics.mjs';

function tmp() {
  return makeTmp('outcome-');
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

const now = new Date();
const iso = (d) => d.toISOString();

test('collects verification, eval, review and incident outcomes', () => {
  const root = tmp();
  write(root, '.agents/verifications.jsonl', [
    JSON.stringify({ ts: iso(now), exitCode: 0, suite: 'all-gates', gates: 20 }),
    JSON.stringify({ ts: iso(now), exitCode: 0, suite: 'all-gates', gates: 20 }),
    JSON.stringify({ ts: iso(now), exitCode: 1, suite: 'all-gates' }),
  ].join('\n') + '\n');
  write(root, '.agents/evals/results.jsonl', [
    JSON.stringify({
      ts: iso(now), signature: 'a', passRate: 0.9, runs: 3, variance: 0.01,
      costUsd: 1.5, latencyMs: 900000, holdoutPassRate: 0.85,
    }),
    JSON.stringify({ ts: iso(now), signature: 'b', passRate: 0.6 }),
  ].join('\n') + '\n');
  write(root, '.agents/mcp-audit.jsonl', [
    JSON.stringify({ timestamp: iso(now), server: 'flow-kit-guard', tool: 'guard_write', decision: 'ALLOWED', reason: null }),
    JSON.stringify({ timestamp: iso(now), server: 'flow-kit-guard', tool: 'guard_shell', decision: 'DENIED_POLICY', reason: 'denied' }),
    JSON.stringify({ timestamp: iso(now), server: 'flow-kit-guard', tool: 'guard_write', decision: 'DENY', reason: 'hook exit 1' }),
  ].join('\n') + '\n');
  write(root, 'workflow/incidents/outage.md', '---\n状态: open\n---\n# Outage\n');
  write(root, 'workflow/reviews.d/2026-11.md', '| 意见 | 结论 |\n|---|---|\n| x | 采纳 |\n| y | 拒绝 |\n');

  const m = collect(root, { days: 30 });
  assert.equal(m.verification.recent, 3);
  assert.equal(m.verification.pass, 2);
  assert.equal(m.verification.passRate, 66.7);
  assert.equal(m.evals.signatures, 2);
  assert.equal(m.evals.lastPassRate, 0.9);
  assert.equal(m.evals.runs, 3);
  assert.equal(m.evals.costUsd, 1.5);
  assert.equal(m.evals.latencyMs, 900000);
  assert.equal(m.evals.holdoutPassRate, 0.85);
  assert.equal(m.mcp.total, 3);
  assert.equal(m.mcp.allowed, 1);
  assert.equal(m.mcp.denied, 2);
  assert.equal(m.mcp.failClosed, 1);
  assert.equal(m.mcp.byTool.guard_write, 2);
  assert.equal(m.incidents.open, 1);
  assert.equal(m.review.adopted, 1);
  assert.equal(m.review.rejected, 1);
  assert.equal(m.review.adoptionRate, 50);

  const md = renderMarkdown(m);
  assert.match(md, /验证通过率/);
  assert.match(md, /66.7%/);
});

test('missing sources are reported, not silently zeroed', () => {
  const root = tmp();
  const m = collect(root, { days: 30 });
  assert.ok(m.missing.includes('.agents/verifications.jsonl'));
  assert.ok(m.missing.includes('workflow/incidents/'));
  const md = renderMarkdown(m);
  assert.match(md, /数据缺口/);
});

test('aggregates runtime states and runtime usage ledger rows', () => {
  const root = tmp();
  write(root, '.agents/cache/runtime/r1.json', JSON.stringify({
    runId: 'r1', status: 'done', startedAt: iso(now), finishedAt: iso(now),
    steps: [{}, {}], usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.1 },
    lastVerification: { mode: 'selected' },
  }));
  write(root, '.agents/cache/runtime/r2.json', JSON.stringify({
    runId: 'r2', status: 'blocked', startedAt: iso(now), finishedAt: iso(now),
    steps: [{}], usage: { inputTokens: 4, outputTokens: 2, costUsd: 0.05 },
    lastVerification: { mode: 'fallback-full' }, stopReason: 'DENIED_QUOTA',
  }));
  write(root, '.agents/usage.jsonl', [
    JSON.stringify({ ts: iso(now), role: 'executor', model: 'claude', run: 'r1', ref: 'runtime', outcome: 'pass', inputTokens: 10, outputTokens: 5, costUsd: 0.1 }),
    JSON.stringify({ ts: iso(now), role: 'executor', model: 'claude', run: 'r2', ref: 'runtime', outcome: 'fail', inputTokens: 4, outputTokens: 2, costUsd: 0.05 }),
    JSON.stringify({ ts: iso(now), role: 'verifier', model: 'claude', run: 'other', outcome: 'pass', inputTokens: 99, outputTokens: 1, costUsd: 1 }),
  ].join('\n') + '\n');

  const m = collect(root, { days: 30, now: now.getTime() });
  assert.equal(m.runtime.runs, 2);
  assert.equal(m.runtime.done, 1);
  assert.equal(m.runtime.blocked, 1);
  assert.equal(m.runtime.passRate, 50);
  assert.equal(m.runtime.steps, 3);
  assert.equal(m.runtime.verification.selected, 1);
  assert.equal(m.runtime.verification['fallback-full'], 1);
  assert.equal(m.runtime.usage.rows, 2);
  assert.equal(m.runtime.usage.tokens, 21);
  assert.equal(Math.round(m.runtime.usage.costUsd * 100) / 100, 0.15);
  assert.match(renderMarkdown(m), /Runtime 完成率 \| Leading \| 50%/);
});

test('memory injection hit rate and adoption rate come from records, hits and confirmations', () => {
  const root = tmp();
  const rec = (id, text, state) => ({ id, key: text, text, state, source: { kind: 'manual', ref: '' }, refs: [], tags: [], hits: 0 });
  write(root, '.agents/memory/records.jsonl', [
    JSON.stringify(rec('m-aaaaaaaaaaaa', '先复现失败测试', 'active')),
    JSON.stringify(rec('m-bbbbbbbbbbbb', '提交前跑全量测试', 'active')),
    JSON.stringify(rec('m-cccccccccccc', '候选记忆', 'candidate')),
  ].join('\n') + '\n');
  write(root, '.agents/cache/memory-hits.jsonl', [
    JSON.stringify({ ts: iso(now), query: '测试', results: [{ id: 'm-aaaaaaaaaaaa', kind: 'memory', origin: 'local' }] }),
    JSON.stringify({ ts: iso(now), query: '候选', results: [{ id: 'm-cccccccccccc', kind: 'memory', origin: 'local' }] }),
  ].join('\n') + '\n');
  write(root, '.agents/confirmations.d/demo.jsonl', [
    JSON.stringify({ ts: iso(now), doc: 'workflow/plans/demo.md', stage: 'approved', memory: ['m-aaaaaaaaaaaa'] }),
    JSON.stringify({ ts: iso(now), doc: 'workflow/plans/demo.md', stage: 'done', memory: ['m-bbbbbbbbbbbb'] }),
    JSON.stringify({ ts: iso(now), doc: 'workflow/plans/demo.md', stage: 'draft', memory: ['m-cccccccccccc'] }),
  ].join('\n') + '\n');

  const m = collect(root, { days: 30, now: now.getTime() });
  assert.equal(m.memory.injectedActive, 2);
  assert.equal(m.memory.hitIds, 1);
  assert.equal(m.memory.injectionHitRate, 50);
  assert.equal(m.memory.citedIds, 2);
  assert.equal(m.memory.adoptedIds, 2);
  assert.equal(m.memory.adoptionRate, 100);
  assert.deepEqual(m.memory.insufficient, []);
  const md = renderMarkdown(m);
  assert.match(md, /记忆注入命中率/);
  assert.match(md, /记忆采纳率/);
});

test('memory metrics report insufficient-data instead of zero when nothing is injected', () => {
  const root = tmp();
  const m = collect(root, { days: 30 });
  assert.equal(m.memory.injectedActive, 0);
  assert.equal(m.memory.injectionHitRate, null);
  assert.equal(m.memory.adoptionRate, null);
  assert.ok(m.memory.insufficient.includes('no-injected-memory'));
  assert.match(renderMarkdown(m), /insufficient-data|数据不足/);
});
