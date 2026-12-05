import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { fakeClockPreload } from './helpers/fake-clock-preload.mjs';
import { dateFromFilename } from '../templates/engine/.agents/scripts/local-date.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(KIT, 'templates', 'engine', '.agents', 'scripts');
const LOCAL_DATE = path.join(SCRIPTS, 'local-date.mjs');
const PR_REVIEW = path.join(SCRIPTS, 'pr-review.mjs');
const METRICS_CORE = path.join(SCRIPTS, 'metrics-core.mjs');
const GEN_WORKFLOW_METRICS = path.join(SCRIPTS, 'gen-workflow-metrics.mjs');
const LOCAL_DATE_URL = pathToFileURL(LOCAL_DATE).href;
const PR_REVIEW_URL = pathToFileURL(PR_REVIEW).href;
const METRICS_CORE_URL = pathToFileURL(METRICS_CORE).href;

function runWithFakeClock(code, preload = fakeClockPreload()) {
  const dir = makeTmp('fk-local-date-');
  const script = path.join(dir, 'check.mjs');
  fs.writeFileSync(script, code);
  return spawnSync(process.execPath, ['--import', preload, script], {
    cwd: KIT,
    encoding: 'utf8',
  });
}

const BOUNDARY_PRELOAD = fakeClockPreload({ instant: '2026-11-30T20:00:00Z', offsetHours: 8 });

test('localDateOf/localToday return the local calendar day, not the UTC day', () => {
  const r = runWithFakeClock(`
    import assert from 'node:assert/strict';
    import { localDateOf, localToday } from ${JSON.stringify(LOCAL_DATE_URL)};
    const value = '2026-12-04T20:00:00.123Z';
    assert.equal(localDateOf(value), '2026-12-05');
    assert.equal(localDateOf(new Date(value)), '2026-12-05');
    assert.equal(localToday(), '2026-12-05');
    assert.equal(new Date().toISOString().slice(0, 10), '2026-12-04');
    console.log('local date ok');
  `);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('dateFromFilename accepts paths and rejects invalid or missing prefixes', () => {
  assert.equal(dateFromFilename('/repo/workflow/plans/2026-03-09-foo.md'), '2026-03-09');
  assert.equal(dateFromFilename('C:\\repo\\workflow\\intents\\2026-03-09-foo.md'), '2026-03-09');
  assert.equal(dateFromFilename('2026-03-09-foo'), '2026-03-09');
  assert.equal(dateFromFilename('2026-03-09.md'), '2026-03-09');
  assert.equal(dateFromFilename('foo.md'), null);
  assert.equal(dateFromFilename('2026-01-023-x.md'), null);
  assert.equal(dateFromFilename(''), null);
  assert.equal(dateFromFilename(null), null);
  assert.equal(dateFromFilename(undefined), null);
});

test('pr-review today() equals localToday()', () => {
  const r = runWithFakeClock(`
    import assert from 'node:assert/strict';
    import { localToday } from ${JSON.stringify(LOCAL_DATE_URL)};
    const { today } = await import(${JSON.stringify(PR_REVIEW_URL)});
    assert.equal(today(), localToday());
    console.log('pr-review today ok');
  `);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('localMonthOf returns the local calendar month, not the UTC month', () => {
  const r = runWithFakeClock(`
    import assert from 'node:assert/strict';
    const { localMonthOf } = await import(${JSON.stringify(LOCAL_DATE_URL)});
    assert.equal(localMonthOf('2026-11-30T20:00:00Z'), '2026-12');
    assert.equal(localMonthOf(new Date('2026-11-30T20:00:00Z')), '2026-12');
    assert.equal(localMonthOf(), '2026-12');
    assert.equal(new Date().toISOString().slice(0, 7), '2026-11');
    console.log('local month ok');
  `, BOUNDARY_PRELOAD);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('gen-workflow-metrics defaults to the local month, not the UTC month', () => {
  const root = makeTmp('fk-gwm-month-');
  for (const d of ['intents', 'specs', 'plans', 'incidents']) fs.mkdirSync(path.join(root, 'workflow', d), { recursive: true });
  fs.writeFileSync(path.join(root, 'workflow', 'plans', '2026-12-01-demo.md'), '---\nstatus: approved\n---\n# demo\n');
  fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', 'verifications.jsonl'), `${JSON.stringify({
    ts: '2026-11-30T20:30:00Z',
    exitCode: 0,
    suite: 'all-gates',
    totalMs: 1000,
    durations: { example: 1000 },
  })}\n`);
  const r = spawnSync(process.execPath, ['--import', BOUNDARY_PRELOAD, GEN_WORKFLOW_METRICS, '--dry-run'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /2026-12 快照/);
  assert.match(r.stdout, /\| 2026-12 \|/);
  // 门禁成本行也按本地月归桶：UTC 2026-11-30T20:30Z 的 all-gates 行计入 2026-12。
  assert.match(r.stdout, /\| 2026-12 \| 1 \| [\d.]+ \| example /);
});

test('funnelFromLedger buckets terminal rows by the local month', () => {
  const r = runWithFakeClock(`
    import assert from 'node:assert/strict';
    const { funnelFromLedger } = await import(${JSON.stringify(METRICS_CORE_URL)});
    const rows = [
      { doc: 'workflow/plans/a.md', stage: 'approved', ts: '2026-11-30T20:30:00Z' },
      { doc: 'workflow/plans/a.md', stage: 'done', ts: '2026-11-30T20:30:00Z' },
    ];
    const f = funnelFromLedger(rows, '2026-12', new Map());
    assert.equal(f.ledgerRows, 2);
    assert.equal(f.closed, 1);
    console.log('funnel month ok');
  `, BOUNDARY_PRELOAD);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('pr-review monthOf/ledger row use the local month and day', () => {
  const r = runWithFakeClock(`
    import assert from 'node:assert/strict';
    const { monthOf } = await import(${JSON.stringify(PR_REVIEW_URL)});
    assert.equal(monthOf('2026-11-30T20:30:00Z'), '2026-12');
    console.log('pr-review month ok');
  `, BOUNDARY_PRELOAD);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

  const root = makeTmp('fk-pr-review-month-');
  spawnSync('git', ['init', '-q'], { cwd: root });
  const runDir = path.join(root, '.agents', 'tmp', 'pr-review', 'run-local-month');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
    runId: 'run-local-month',
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    files: ['x.mjs'],
    lenses: [{ id: 'correctness' }],
    createdAt: '2026-11-30T20:30:00Z',
  }));
  fs.writeFileSync(path.join(runDir, 'findings.json'), JSON.stringify({ counts: {}, findings: [], dropped: [] }));
  const summary = spawnSync(process.execPath, ['--import', BOUNDARY_PRELOAD, PR_REVIEW, 'summary', '--run', runDir, '--dry-run'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(summary.status, 0, `${summary.stdout}\n${summary.stderr}`);
  assert.match(summary.stdout, /reviews\.d[\\/]2026-12\.md/);
  assert.match(summary.stdout, /\| 2026-12-01 \|/);
});
