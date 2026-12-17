import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import { readJsonOrNull, readJsonSync } from '../templates/engine/.agents/scripts/json-file.mjs';

test('engine json helper: strict parses BOM, tolerant returns null on failure', () => {
  const dir = makeTmp('flow-kit-engine-json-');
  const ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, '\uFEFF{"version":1}', 'utf8');
  assert.deepEqual(readJsonSync(ok), { version: 1 });

  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{"version":', 'utf8');
  assert.throws(() => readJsonSync(bad), /invalid JSON: .*bad\.json/);
  assert.equal(readJsonOrNull(bad), null);
  assert.equal(readJsonOrNull(path.join(dir, 'missing.json')), null);
});
