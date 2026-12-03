import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = path.join(KIT, '.github', 'workflows');

function read(rel) {
  return fs.readFileSync(path.join(KIT, rel), 'utf8');
}

function workflowFiles() {
  return fs.readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
}

test('all GitHub Actions are pinned to full commit SHAs', () => {
  for (const file of workflowFiles()) {
    const text = read(`.github/workflows/${file}`);
    const uses = [...text.matchAll(/^\s*-\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
    assert.ok(uses.length > 0, `${file} should use at least one action`);
    for (const ref of uses) {
      assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${file} uses unpinned action: ${ref}`);
    }
  }
});

test('CI tests the minimum, current LTS, and latest LTS Node majors', () => {
  const ci = read('.github/workflows/ci.yml');
  const matrix = ci.match(/node-version:\s*\[([^\]]+)\]/);
  assert.ok(matrix, 'ci.yml should declare a node-version matrix');
  const versions = matrix[1].split(',').map((value) => Number(value.trim()));
  for (const major of [22, 24, 26]) {
    assert.ok(versions.includes(major), `ci.yml matrix is missing Node ${major}`);
  }
});

test('CI and release install dependencies reproducibly with npm ci', () => {
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
    const text = read(rel);
    assert.doesNotMatch(text, /\bnpm\s+install\b/, `${rel} should not use npm install`);
    assert.match(text, /\bnpm\s+ci\b/, `${rel} should use npm ci`);
  }
});

test('package-lock matches package metadata and preserves the zero-dependency policy', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.deepEqual(pkg.dependencies || {}, {});
  assert.deepEqual(lock.packages[''].dependencies || {}, {});
  assert.deepEqual(Object.keys(lock.packages), [''], 'zero-dependency project should only lock the root package');
});
