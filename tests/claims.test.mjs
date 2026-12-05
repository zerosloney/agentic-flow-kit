import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import { fakeClockPreload } from './helpers/fake-clock-preload.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addClaim, recheckClaims } from '../templates/engine/.agents/scripts/claims.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DREAM = path.join(HERE, '..', 'templates', 'engine', '.agents', 'scripts', 'dream-run.mjs');
const CLAIMS = path.join(HERE, '..', 'templates', 'engine', '.agents', 'scripts', 'claims.mjs');

function tmp() {
  return makeTmp('claims-');
}

test('add rejects a quote that is not in the file and writes nothing', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'note.txt'), 'hello world is here now\n');
  assert.throws(
    () => addClaim({ root, claim: 'the note still says hello', path: 'note.txt', quote: 'missing-quote-text' }),
    /quote 不在文件中/,
  );
  assert.equal(fs.existsSync(path.join(root, 'workflow', 'claims.d')), false);
});

test('add then recheck is held; removing the quote makes it broken', () => {
  const root = tmp();
  const quote = 'authority line stays';
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const file = path.join(root, 'docs', 'rule.txt');
  fs.writeFileSync(file, `prefix\n${quote}\nsuffix\n`);
  const row = addClaim({
    root,
    claim: 'future sessions may trust this line',
    path: 'docs/rule.txt',
    quote,
  });
  let report = recheckClaims(root);
  assert.equal(report.broken, 0);
  assert.equal(report.held, 1);
  assert.equal(report.results[0].status, 'held');
  assert.equal(report.results[0].id, row.id);

  fs.writeFileSync(file, 'prefix\nsuffix\n');
  report = recheckClaims(root);
  assert.equal(report.held, 0);
  assert.equal(report.broken, 1);
  assert.equal(report.results[0].status, 'broken');
  assert.equal(report.results[0].reason, 'quote-missing');
  assert.equal(report.results[0].id, row.id);
});

test('dream-run reports a broken claim and does not rewrite the ledger', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  const quote = 'ledger quote text';
  fs.writeFileSync(path.join(root, 'docs', 'a.txt'), `${quote}\n`);
  addClaim({ root, claim: 'this quote remains', path: 'docs/a.txt', quote });
  fs.writeFileSync(path.join(root, 'docs', 'a.txt'), 'gone\n');

  const ledgerDir = path.join(root, 'workflow', 'claims.d');
  const ledgerFile = path.join(ledgerDir, fs.readdirSync(ledgerDir)[0]);
  const before = fs.readFileSync(ledgerFile);

  const r = spawnSync(process.execPath, [DREAM, '--no-judge', '--report', 'tmp/dream-report.md'], {
    cwd: root,
    env: { ...process.env, CHECK_LOOP_ROOT: root },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);

  assert.deepEqual(fs.readFileSync(ledgerFile), before);
  const report = fs.readFileSync(path.join(root, 'tmp', 'dream-report.md'), 'utf8');
  assert.match(report, /主张依据/);
  assert.match(report, /broken 1/);
  assert.match(report, /quote-missing/);
});

// BACKLOG #58 防回归：dream-run 的报告文件名与抬头取本地日历日，不是 UTC 日。
// 预载伪造时钟：UTC 2026-12-04T20:00Z = 本地（UTC+8）2026-12-05 04:00。
test('dream-run report name and header use the local calendar day, not the UTC day', () => {
  const root = tmp();
  const r = spawnSync(process.execPath, ['--import', fakeClockPreload(), DREAM, '--no-judge'], {
    cwd: root,
    env: { ...process.env, CHECK_LOOP_ROOT: root },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const report = path.join(root, 'tmp', 'dream-report-2026-12-05.md');
  assert.ok(fs.existsSync(report), `应生成本地日命名的报告 ${report}\n${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(report, 'utf8'), /^# 离线梦境审计报告 2026-12-05$/m);
});

// 月份键（BACKLOG #60）：claims 分片文件名按本地月命名，不是 UTC 月。
// 预载伪造时钟：UTC 2026-11-30T20:30Z = 本地（UTC+8）2026-12-01 04:30。
test('addClaim names the shard by the local month, not the UTC month', () => {
  const root = tmp();
  const quote = 'authority line stays';
  fs.writeFileSync(path.join(root, 'rule.txt'), `prefix\n${quote}\n`);
  const dir = makeTmp('claims-month-run-');
  const runner = path.join(dir, 'check.mjs');
  fs.writeFileSync(runner, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    const { addClaim } = await import(${JSON.stringify(pathToFileURL(CLAIMS).href)});
    const root = ${JSON.stringify(root)};
    addClaim({
      root,
      claim: 'future sessions may trust this line',
      path: 'rule.txt',
      quote: ${JSON.stringify(quote)},
      now: new Date('2026-11-30T20:30:00Z'),
    });
    assert.deepEqual(fs.readdirSync(path.join(root, 'workflow', 'claims.d')), ['2026-12.jsonl']);
    console.log('claims month ok');
  `);
  const r = spawnSync(process.execPath, ['--import', fakeClockPreload({ instant: '2026-11-30T20:00:00Z', offsetHours: 8 }), runner], {
    cwd: HERE,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});
