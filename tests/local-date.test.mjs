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
const LOCAL_DATE = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'local-date.mjs');
const PR_REVIEW = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'pr-review.mjs');
const LOCAL_DATE_URL = pathToFileURL(LOCAL_DATE).href;
const PR_REVIEW_URL = pathToFileURL(PR_REVIEW).href;

function runWithFakeClock(code) {
  const dir = makeTmp('fk-local-date-');
  const script = path.join(dir, 'check.mjs');
  fs.writeFileSync(script, code);
  return spawnSync(process.execPath, ['--import', fakeClockPreload(), script], {
    cwd: KIT,
    encoding: 'utf8',
  });
}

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
