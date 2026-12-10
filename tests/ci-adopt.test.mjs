import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const CI_REL = '.github/workflows/ci.yml';
const USER_CI = `name: user-ci\non: [push]\njobs:\n  user-job:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo user\n`;

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } });
}

function installedWithUserCi({ platform = 'github', rel = CI_REL, content = USER_CI } = {}) {
  const dir = makeTmp('flow-kit-ci-adopt-');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  write(path.join(dir, rel), content);
  const install = run(['install', '--agent', 'claude', '--stack', 'node', '--ci', platform, '--target', '.', '--json'], dir);
  assert.equal(install.status, 0, install.stderr);
  return dir;
}

function manifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, '.agents/install-manifest.json'), 'utf8'));
}

test('adopt-ci preserves user CI, is idempotent, upgrade keeps user content, uninstall strips only managed block', () => {
  const dir = installedWithUserCi();
  const adopt = run(['adopt-ci', '--target', '.', '--json'], dir);
  assert.equal(adopt.status, 0, adopt.stderr);
  const result = JSON.parse(adopt.stdout);
  assert.equal(result.conflicts, 0);
  assert.equal(result.items[0].status, 'merged');
  const adopted = fs.readFileSync(path.join(dir, CI_REL), 'utf8');
  assert.match(adopted, /user-job:/);
  assert.match(adopted, /# >>> agentic-flow-kit CI/);
  assert.match(adopted, /flow-kit-gates:/);
  assert.equal(manifest(dir).ciAdopted[CI_REL].platform, 'github');
  assert.equal(manifest(dir).files[CI_REL], undefined);

  const again = run(['adopt-ci', '--target', '.', '--json'], dir);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).items[0].status, 'unchanged');

  fs.appendFileSync(path.join(dir, CI_REL), '\n# user-tail\n');
  const upgrade = run(['upgrade', '--target', '.', '--json'], dir);
  assert.equal(upgrade.status, 0, upgrade.stderr);
  const upgraded = fs.readFileSync(path.join(dir, CI_REL), 'utf8');
  assert.match(upgraded, /user-job:/);
  assert.match(upgraded, /# user-tail/);
  assert.match(upgraded, /flow-kit-gates:/);

  const diff = run(['diff', '--target', '.', '--json'], dir);
  assert.equal(diff.status, 0, diff.stderr);
  const ci = JSON.parse(diff.stdout).items.find((item) => item.targetRel === CI_REL);
  assert.equal(ci.kind, 'unchanged');

  const uninstall = run(['uninstall', '--target', '.', '--json'], dir);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  const stripped = fs.readFileSync(path.join(dir, CI_REL), 'utf8');
  assert.match(stripped, /user-job:/);
  assert.match(stripped, /# user-tail/);
  assert.doesNotMatch(stripped, /agentic-flow-kit CI|flow-kit-gates:/);
});

test('adopt-ci merges Azure root steps while preserving user steps', () => {
  const rel = 'azure-pipelines.yml';
  const content = `trigger:\n  - main\npool:\n  vmImage: ubuntu-latest\nsteps:\n  - script: echo user-azure\n    displayName: User step\n`;
  const dir = installedWithUserCi({ platform: 'azure', rel, content });
  const adopt = run(['adopt-ci', '--target', '.', '--json'], dir);
  assert.equal(adopt.status, 0, adopt.stderr);
  const adopted = fs.readFileSync(path.join(dir, rel), 'utf8');
  assert.match(adopted, /echo user-azure/);
  assert.match(adopted, /# >>> agentic-flow-kit CI/);
  assert.match(adopted, /Static gates \(verify --product\)/);
  assert.equal(manifest(dir).ciAdopted[rel].platform, 'azure');
});

test('adopt-ci merges GitLab job into an existing stage list', () => {
  const rel = '.gitlab-ci.yml';
  const content = `stages:\n  - build\n  - test\nbuild-job:\n  stage: build\n  script:\n    - echo user-gitlab\n`;
  const dir = installedWithUserCi({ platform: 'gitlab', rel, content });
  const adopt = run(['adopt-ci', '--target', '.', '--json'], dir);
  assert.equal(adopt.status, 0, adopt.stderr);
  const adopted = fs.readFileSync(path.join(dir, rel), 'utf8');
  assert.match(adopted, /echo user-gitlab/);
  assert.match(adopted, /# >>> agentic-flow-kit CI/);
  assert.match(adopted, /flow-kit-gates:/);
  assert.match(adopted, /stage: test/);
  assert.equal(manifest(dir).ciAdopted[rel].platform, 'gitlab');
});

test('adopt-ci keeps every adopted platform in upgrade, diff and uninstall lifecycle', () => {
  const dir = installedWithUserCi();
  write(path.join(dir, 'azure-pipelines.yml'), 'steps:\n  - script: echo user-azure\n');
  write(path.join(dir, '.gitlab-ci.yml'), 'stages:\n  - test\nuser-job:\n  stage: test\n  script:\n    - echo user-gitlab\n');
  const adopt = run(['adopt-ci', '--target', '.', '--json'], dir);
  assert.equal(adopt.status, 0, adopt.stderr);
  assert.equal(manifest(dir).ci, 'github');
  assert.deepEqual(Object.keys(manifest(dir).ciAdopted).sort(), ['.github/workflows/ci.yml', '.gitlab-ci.yml', 'azure-pipelines.yml'].sort());

  const diff = run(['diff', '--target', '.', '--json'], dir);
  assert.equal(diff.status, 0, diff.stderr);
  const items = JSON.parse(diff.stdout).items;
  for (const rel of Object.keys(manifest(dir).ciAdopted)) {
    assert.equal(items.find((item) => item.targetRel === rel)?.kind, 'unchanged');
  }

  const upgrade = run(['upgrade', '--target', '.', '--json'], dir);
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.match(fs.readFileSync(path.join(dir, 'azure-pipelines.yml'), 'utf8'), /echo user-azure/);
  assert.match(fs.readFileSync(path.join(dir, '.gitlab-ci.yml'), 'utf8'), /echo user-gitlab/);

  const uninstall = run(['uninstall', '--target', '.', '--json'], dir);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'azure-pipelines.yml'), 'utf8'), /agentic-flow-kit CI/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, '.gitlab-ci.yml'), 'utf8'), /agentic-flow-kit CI/);
});

test('adopt-ci does not treat marker text inside a user script as a managed block', () => {
  const content = `name: user-ci\non: [push]\njobs:\n  user-job:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo keep-me\n          # >>> agentic-flow-kit CI\n          echo user-middle\n          # <<< agentic-flow-kit CI\n`;
  const dir = installedWithUserCi({ content });
  const adopt = run(['adopt-ci', '--target', '.', '--json'], dir);
  assert.equal(adopt.status, 0, adopt.stderr);
  const adopted = fs.readFileSync(path.join(dir, CI_REL), 'utf8');
  assert.match(adopted, /echo keep-me/);
  assert.match(adopted, /echo user-middle/);
  assert.match(adopted, /flow-kit-gates:/);
});

test('adopt-ci reports job-name conflicts without overwriting user CI', () => {
  const dir = installedWithUserCi();
  const conflicting = USER_CI.replace('user-job:', 'flow-kit-gates:');
  write(path.join(dir, CI_REL), conflicting);
  const before = fs.readFileSync(path.join(dir, CI_REL), 'utf8');
  const adopt = run(['adopt-ci', '--target', '.', '--json'], dir);
  assert.equal(adopt.status, 1);
  const result = JSON.parse(adopt.stdout);
  assert.equal(result.conflicts, 1);
  assert.equal(result.items[0].reason, 'job-name-conflict');
  assert.equal(fs.readFileSync(path.join(dir, CI_REL), 'utf8'), before);
});

test('adopt-ci dry-run writes nothing', () => {
  const dir = installedWithUserCi();
  const before = fs.readFileSync(path.join(dir, CI_REL), 'utf8');
  const manifestBefore = fs.readFileSync(path.join(dir, '.agents/install-manifest.json'), 'utf8');
  const adopt = run(['adopt-ci', '--target', '.', '--dry-run', '--json'], dir);
  assert.equal(adopt.status, 0, adopt.stderr);
  assert.equal(fs.readFileSync(path.join(dir, CI_REL), 'utf8'), before);
  assert.equal(fs.readFileSync(path.join(dir, '.agents/install-manifest.json'), 'utf8'), manifestBefore);
});
