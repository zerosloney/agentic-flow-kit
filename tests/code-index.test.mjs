import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import {
  buildCodeIndex, queryCodeIndex, CODE_INDEX_REL,
} from '../src/runtime/code-index.mjs';

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
}

function fixture() {
  const dir = makeTmp('flow-kit-code-index-');
  write(dir, 'src/math.mjs', [
    "import { normalize } from './util.mjs';",
    'export function calculateSum(a, b) {',
    '  return normalize(a) + normalize(b);',
    '}',
  ].join('\n'));
  write(dir, 'src/util.mjs', 'export function normalize(value) { return Number(value) || 0; }\n');
  write(dir, 'src/app.ts', 'export interface OrderPayload { id: string }\nexport class OrderService {}\n');
  write(dir, 'README.md', 'not source\n');
  return dir;
}

test('buildCodeIndex extracts symbols/imports and skips non-source files', () => {
  const dir = fixture();
  const index = buildCodeIndex(dir);
  assert.equal(index.version, 1);
  assert.ok(Object.keys(index.files).includes('src/math.mjs'));
  assert.equal(Object.keys(index.files).includes('README.md'), false);
  const math = index.files['src/math.mjs'];
  assert.ok(math.symbols.some((s) => s.name === 'calculateSum' && s.kind === 'function'));
  assert.deepEqual(math.imports, ['./util.mjs']);
  const ts = index.files['src/app.ts'];
  assert.ok(ts.symbols.some((s) => s.name === 'OrderPayload' && s.kind === 'interface'));
  assert.ok(ts.symbols.some((s) => s.name === 'OrderService' && s.kind === 'class'));
  assert.ok(fs.existsSync(path.join(dir, CODE_INDEX_REL)));
});

test('buildCodeIndex reuses cached entries and refreshes changed files', () => {
  const dir = fixture();
  const first = buildCodeIndex(dir);
  const second = buildCodeIndex(dir);
  assert.equal(second.files['src/math.mjs'].mtimeMs, first.files['src/math.mjs'].mtimeMs);

  write(dir, 'src/util.mjs', 'export function normalizeValue(value) { return Number(value) || 0; }\n');
  const third = buildCodeIndex(dir);
  assert.ok(third.files['src/util.mjs'].symbols.some((s) => s.name === 'normalizeValue'));
  assert.equal(third.files['src/math.mjs'].mtimeMs, first.files['src/math.mjs'].mtimeMs);
});

test('queryCodeIndex ranks symbol/path/changed/import relations', () => {
  const dir = fixture();
  const index = buildCodeIndex(dir);

  const bySymbol = queryCodeIndex(index, { goal: 'fix calculateSum overflow' });
  assert.equal(bySymbol.files[0].path, 'src/math.mjs');
  assert.ok(bySymbol.symbols.some((s) => s.name === 'calculateSum'));
  const math = bySymbol.files[0];
  assert.ok(math.snippets.some((s) => s.name === 'calculateSum' && /return normalize/.test(s.text)));

  const byChange = queryCodeIndex(index, { goal: 'update helper', changedFiles: ['src/util.mjs'] });
  assert.ok(byChange.files.some((f) => f.path === 'src/util.mjs'));
  assert.ok(byChange.files.some((f) => f.path === 'src/math.mjs' && f.reasons.some((r) => r.startsWith('imports-changed:'))));
});
