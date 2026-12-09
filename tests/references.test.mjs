import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  REF_LIST_LIMIT,
  findReference,
  formatReferences,
  readReferenceText,
  referenceNeedle,
  scanInboundReferences,
  scanReferences,
  shouldSkipReferenceFile,
} from '../src/install/references.mjs';

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

test('referenceNeedle normalizes separators and extracts skill names', () => {
  assert.deepEqual(referenceNeedle('wiki\\INDEX.md'), { rel: 'wiki/INDEX.md', skillName: null });
  assert.deepEqual(
    referenceNeedle('.agents/skills/wiki/SKILL.md'),
    { rel: '.agents/skills/wiki/SKILL.md', skillName: 'wiki' },
  );
  assert.deepEqual(
    referenceNeedle('profiles\\node\\.agents\\skills\\tfs-pr\\SKILL.md'),
    { rel: 'profiles/node/.agents/skills/tfs-pr/SKILL.md', skillName: 'tfs-pr' },
  );
  assert.deepEqual(referenceNeedle('.agents/AGENTS.md'), { rel: '.agents/AGENTS.md', skillName: null });
});

test('findReference returns the earliest path or backticked skill hit with its line', () => {
  const pathNeedle = referenceNeedle('.agents/commands/review.md');
  assert.deepEqual(
    findReference('intro\nsee .agents/commands/review.md', pathNeedle),
    { index: 10, line: 2 },
  );
  const skillNeedle = referenceNeedle('.agents/skills/wiki/SKILL.md');
  assert.deepEqual(findReference('use `wiki` here', skillNeedle), { index: 4, line: 1 });
  // 两种命中取较早者。
  assert.equal(findReference('`wiki` then .agents/skills/wiki/SKILL.md', skillNeedle).index, 0);
  assert.equal(findReference('.agents/skills/wiki/SKILL.md then `wiki`', skillNeedle).index, 0);
  assert.equal(findReference('nothing here', skillNeedle), null);
  assert.equal(findReference('bare wiki without backticks', skillNeedle), null);
});

test('scanReferences checks every needle against every source in one pass', () => {
  const refs = scanReferences(
    [
      { rel: 'docs/a.md', text: 'line1\n.agents/a.md and `foo`' },
      { rel: 'docs/b.md', text: 'no references' },
    ],
    [
      referenceNeedle('.agents/a.md'),
      referenceNeedle('.agents/skills/foo/SKILL.md'),
      referenceNeedle('.agents/b.md'),
    ],
  );
  assert.deepEqual(refs.get('.agents/a.md'), ['docs/a.md:2']);
  assert.deepEqual(refs.get('.agents/skills/foo/SKILL.md'), ['docs/a.md:2']);
  assert.deepEqual(refs.get('.agents/b.md'), []);
});

test('formatReferences caps the shown locations', () => {
  const t = (key, vars) => (key === 'prune.referencedMore' ? `and ${vars.count} more` : key);
  assert.equal(REF_LIST_LIMIT, 5);
  assert.equal(formatReferences(t, ['a:1', 'b:2']), 'a:1, b:2');
  assert.equal(
    formatReferences(t, ['1:1', '2:1', '3:1', '4:1', '5:1', '6:1']),
    '1:1, 2:1, 3:1, 4:1, 5:1 and 6 more',
  );
});

test('scanInboundReferences skips excluded paths, node_modules, binaries, and the targets themselves', () => {
  const root = makeTmp('flow-kit-refs-');
  write(root, 'docs/use.md', 'x\n.agents/skills/old/SKILL.md and `old`\n');
  write(root, '.agents/skills/old/SKILL.md', 'self reference .agents/skills/old/SKILL.md\n');
  write(root, '.agents/install-manifest.json', '["skills"]\n');
  write(root, 'node_modules/pkg/readme.md', '.agents/skills/old/SKILL.md\n');
  write(root, 'assets/logo.png', '.agents/skills/old/SKILL.md\n');
  const refs = scanInboundReferences(root, ['.agents/skills/old/SKILL.md'], {
    exclude: ['.agents/install-manifest.json'],
  });
  assert.deepEqual(refs.get('.agents/skills/old/SKILL.md'), ['docs/use.md:2']);
});

test('shouldSkipReferenceFile and readReferenceText treat binary content as non-text', () => {
  const root = makeTmp('flow-kit-refs-');
  write(root, 'note.md', 'text');
  write(root, 'image.png', 'text');
  write(root, 'blob.bin', Buffer.from([65, 0, 66]));
  write(root, 'big.txt', 'x'.repeat(2 * 1024 * 1024 + 1));
  assert.equal(shouldSkipReferenceFile(root, 'image.png'), true);
  assert.equal(shouldSkipReferenceFile(root, 'big.txt'), true);
  assert.equal(shouldSkipReferenceFile(root, 'note.md'), false);
  assert.equal(readReferenceText(root, 'blob.bin'), null);
  assert.equal(readReferenceText(root, 'note.md'), 'text');
});
