// BACKLOG #58 防回归：agg-kb-usage 的「末次命中 / 末次更新」日期取本地日历日，不是 UTC 日。
import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import { fakeClockPreload } from './helpers/fake-clock-preload.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'templates', 'engine', '.agents', 'scripts', 'agg-kb-usage.mjs');

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

test('agg-kb-usage shows local calendar days for last hit and last touch', () => {
  const root = makeTmp('agg-kb-usage-date-');
  // 三个数据月满足下限；命中时刻 UTC 日 2026-08-01 → 本地（UTC+8）2026-08-02。
  write(root, '.agents/cache/kb-usage.jsonl', [
    '{"ts":"2026-06-15T00:00:00Z","docs":["workflow/plans/cold.md"]}',
    '{"ts":"2026-07-15T00:00:00Z","docs":["workflow/plans/cold.md"]}',
    '{"ts":"2026-08-01T20:00:00Z","docs":["workflow/plans/cold.md"]}',
    '',
  ].join('\n'));
  write(root, 'workflow/plans/cold.md', '---\nstatus: approved\n---\n\n# cold\n');
  const touched = new Date('2026-08-01T20:00:00Z');
  fs.utimesSync(path.join(root, 'workflow/plans/cold.md'), touched, touched);

  // 假时钟：UTC 2026-12-04T20:00Z = 本地（UTC+8）2026-12-05 04:00。
  const r = spawnSync(process.execPath, ['--import', fakeClockPreload(), SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /workflow\/plans\/cold\.md {2}末次命中 2026-08-02 {2}末次更新 2026-08-02 {2}命中月数 3/);
});

test('agg-kb-usage counts hit months by the local month, not the UTC month', () => {
  const root = makeTmp('agg-kb-usage-month-');
  // UTC 2026-11-30T20:00Z / 2026-12-01T00:00Z 在本地（UTC+8）同属 2026-12——UTC 口径会算成两个月。
  write(root, '.agents/cache/kb-usage.jsonl', [
    '{"ts":"2026-11-30T20:00:00Z","docs":["workflow/plans/cold.md"]}',
    '{"ts":"2026-12-01T00:00:00Z","docs":["workflow/plans/cold.md"]}',
    '',
  ].join('\n'));
  write(root, 'workflow/plans/cold.md', '---\nstatus: approved\n---\n\n# cold\n');
  const touched = new Date('2026-08-01T00:00:00Z');
  fs.utimesSync(path.join(root, 'workflow/plans/cold.md'), touched, touched);

  const r = spawnSync(process.execPath, ['--import', fakeClockPreload({ instant: '2026-12-04T20:00:00Z', offsetHours: 8 }), SCRIPT, '--months', '1', '--stale-days', '1'], {
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /workflow\/plans\/cold\.md {2}末次命中 2026-12-01 .*命中月数 1/);
});
