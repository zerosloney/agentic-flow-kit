// BACKLOG #58 防回归：lane-surface-audit 的默认 --since（近 30 天）取本地日历日，不是 UTC 日。
import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import { fakeClockPreload } from './helpers/fake-clock-preload.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'templates', 'engine', '.agents', 'scripts', 'lane-surface-audit.mjs');

test('lane-surface-audit default --since is the local calendar day', () => {
  const root = makeTmp('lane-audit-date-');
  // 假时钟：UTC 2026-12-04T20:00Z = 本地（UTC+8）2026-12-05 04:00；
  // 30 天前本地日 = 2026-11-05（UTC 日会是 2026-11-04）。
  const r = spawnSync(process.execPath, ['--import', fakeClockPreload(), SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /窗口（2026-11-05 起）内无 L2\/L3 文档/);
});
