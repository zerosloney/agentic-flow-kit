import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import { appendEvent, deriveEvents, readEvents } from '../templates/engine/.agents/scripts/session-log.mjs';

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

test('session-log derive maps ledger failures into deduped experience events', () => {
  const root = makeTmp('session-derive-');
  write(root, '.agents/verifications.jsonl', [
    JSON.stringify({ ts: new Date().toISOString(), exitCode: 1, suite: 'all-gates', attribution: 'real' }),
    JSON.stringify({ ts: new Date().toISOString(), exitCode: 0, suite: 'all-gates' }),
  ].join('\n') + '\n');
  write(root, 'workflow/reviews.d/2026-12.md', '| 意见 | 结论 |\n|---|---|\n| token sk-abcdefghijklmnopqrstuvwxyz | 拒绝 |\n');

  const derived = deriveEvents(root, { days: 30 });
  assert.equal(derived.length, 2);
  assert.equal(readEvents(root, { days: 30 }).length, 0, 'derive must not write by itself');
  assert.ok(derived.some((e) => e.type === 'failure' && e.ref === '.agents/verifications.jsonl'));
  const review = derived.find((e) => e.type === 'correction');
  assert.ok(review, 'review rejection should become a correction');
  assert.match(review.text, /\[REDACTED\]/);
  assert.doesNotMatch(review.text, /sk-abcdefghijklmnopqrstuvwxyz/);

  for (const event of derived) appendEvent(root, event);
  assert.equal(readEvents(root, { days: 30 }).length, 2);
  assert.equal(deriveEvents(root, { days: 30 }).length, 0, 'second derive must be idempotent');
});
