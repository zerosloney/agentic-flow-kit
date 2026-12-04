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

function ciText() {
  return read('.github/workflows/ci.yml');
}

// 按 2 空格缩进的作业名切出单个作业的文本（零依赖，避免为测试引入 YAML 解析器）。
function jobBlock(name) {
  const lines = ciText().split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `ci.yml should declare the ${name} job`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [\w-]+:\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function stepBlock(job, name) {
  const chunk = job.split(/\n(?=      - )/)
    .find((part) => part.startsWith(`      - name: ${name}`));
  assert.ok(chunk, `should declare the "${name}" step`);
  return chunk;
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

test('CI runs PRs on a fast lane and keeps the heavy matrix for main and nightly runs', () => {
  const prTest = jobBlock('pr-test');
  assert.match(prTest, /if:\s*github\.event_name == 'pull_request'/);
  assert.match(prTest, /fail-fast:\s*false/);
  const ubuntuVersions = [...prTest.matchAll(
    /-\s*os:\s*ubuntu-latest\s*\n\s*node-version:\s*(\d+)\s*\n\s*shard:\s*all/g,
  )].map((match) => Number(match[1]));
  assert.deepEqual(
    ubuntuVersions.sort((a, b) => a - b),
    [22, 26],
    'pr-test should run full suites on ubuntu Node 22 and 26',
  );
  const windowsShards = [...prTest.matchAll(
    /-\s*os:\s*windows-latest\s*\n\s*node-version:\s*(\d+)\s*\n\s*shard:\s*(\d+)/g,
  )].map((match) => ({ node: Number(match[1]), shard: Number(match[2]) }));
  assert.equal(windowsShards.length, 8, 'pr-test should shard Windows into 8 jobs');
  assert.deepEqual(
    windowsShards.map((entry) => entry.shard).sort((a, b) => a - b),
    [0, 1, 2, 3, 4, 5, 6, 7],
  );
  assert.ok(windowsShards.every((entry) => entry.node === 22), 'Windows shards should run Node 22');
  assert.ok(
    prTest.includes('files=$(node tools/test-shard.mjs --count 8 --index ${{ matrix.shard }})'),
    'sharded runs should take their test list from test-shard',
  );
  assert.match(prTest, /^\s+node --test \$files$/m, 'sharded runs should expand the list into node --test');
  assert.match(prTest, /^\s+npm test$/m, 'shard=all should still run the full suite');

  const heavy = jobBlock('test');
  assert.match(heavy, /if:\s*github\.event_name != 'pull_request'/);
  assert.match(heavy, /node-version:\s*\[22, 24, 26\]/, 'heavy lane should keep the 22/24/26 matrix');
  assert.match(heavy, /^\s*- run: npm test$/m, 'heavy lane should run the full suite');
});

test('PR fast lane keeps the six fast checks on Windows', () => {
  const checks = jobBlock('pr-checks-windows');
  assert.match(checks, /if:\s*github\.event_name == 'pull_request'/);
  assert.match(checks, /runs-on:\s*windows-latest/);
  for (const command of [
    'npm run check:i18n',
    'npm run lint:templates',
    'npm run policy:check',
    'npm run changelog -- --check',
    'npm run devcontainer:check',
    'npm pack --dry-run',
  ]) {
    assert.ok(checks.includes(command), `pr-checks-windows should run ${command}`);
  }
  assert.doesNotMatch(checks, /^\s*- run: npm test$/m, 'npm test is covered by pr-test shards');
});

test('coverage gate only gates events with a comparable baseline', () => {
  const coverage = jobBlock('coverage-gate');
  assert.match(
    coverage,
    /if:\s*github\.event_name == 'pull_request' \|\| github\.event_name == 'push'/,
    'coverage gate step should skip schedule and workflow_dispatch',
  );
  assert.equal(
    (coverage.match(/if: always\(\)/g) || []).length,
    2,
    'coverage collection evidence and upload should still run always',
  );
});

test('devcontainer-build filters PR builds by changed paths', () => {
  const devcontainer = jobBlock('devcontainer-build');
  assert.match(devcontainer, /id:\s*devcontainer-paths/);
  assert.match(devcontainer, /git rev-parse --verify --quiet origin\/main/);
  assert.match(devcontainer, /git diff --name-only origin\/main\.\.\.HEAD/);
  assert.match(devcontainer, /git diff --name-only HEAD~1\.\.\.HEAD/);
  assert.match(devcontainer, /echo "run=true" >> "\$GITHUB_OUTPUT"/);
  assert.match(devcontainer, /echo "run=false" >> "\$GITHUB_OUTPUT"/);
  assert.match(
    devcontainer,
    /if:\s*github\.event_name != 'pull_request' \|\| steps\.devcontainer-paths\.outputs\.run == 'true'/,
    'build step should honor the path filter only on pull requests',
  );
});

test('TIA shadow runs on the heavy lane, reports without blocking, and uploads its report', () => {
  const tia = jobBlock('tia-shadow');
  assert.match(tia, /if:\s*github\.event_name != 'pull_request'/);
  assert.match(tia, /runs-on:\s*ubuntu-latest/);
  const shadow = stepBlock(tia, 'Run TIA shadow comparison');
  assert.ok(shadow.includes('node tools/tia-shadow.mjs --out evidence-src/tia-shadow.json --concurrency 4'));
  assert.doesNotMatch(shadow, /continue-on-error/, 'shadow tool failure should fail the job');
  assert.match(tia, /name:\s*tia-shadow-report/);
  assert.match(tia, /GITHUB_STEP_SUMMARY/);
  assert.match(tia, /if: always\(\)/);
});

test('ci.yml triggers on main pushes, PRs, nightly schedule, and manual dispatch', () => {
  const text = ciText();
  assert.match(text, /push:\s*\n\s+branches:\s*\n\s+- main/);
  assert.match(text, /pull_request:/);
  assert.match(text, /cron:\s*"0 18 \* \* \*"/);
  assert.match(text, /workflow_dispatch:/);
});

test('ci.yml pins every action to a full commit SHA', () => {
  // 同时覆盖 `- uses:` 步骤与命名步骤下的 `uses:`（upload-artifact 等）。
  const uses = [...ciText().matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 3, 'ci.yml should use actions');
  for (const ref of uses) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `ci.yml uses unpinned action: ${ref}`);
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
