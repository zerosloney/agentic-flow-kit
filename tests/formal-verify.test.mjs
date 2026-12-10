import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const SKILL_REL = '.agents/skills/formal-verify/SKILL.md';

function tmpRepo() {
  const dir = makeTmp('flow-kit-formal-verify-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

function manifest(dir) {
  return JSON.parse(read(dir, '.agents/install-manifest.json'));
}

function manifestSkillKeys(dir) {
  return Object.keys(manifest(dir).files).filter((rel) => rel.startsWith('.agents/skills/formal-verify/'));
}

// formal-verify 属于统一核心工作流，在 lean / standard / enterprise 三档均一致安装。
test('formal-verify is installed with pointer shell and manifest entry across standard, lean, and enterprise tiers', () => {
  for (const tier of ['standard', 'lean', 'enterprise']) {
    const dir = tmpRepo();
    const r = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', tier, '--target', '.'], dir);
    assert.equal(r.status, 0, `${tier}: ${r.stderr}`);
    const body = read(dir, SKILL_REL);
    assert.match(body, /^name: formal-verify$/m);
    assert.match(body, /形式化验证资产/);
    assert.ok(manifestSkillKeys(dir).includes(SKILL_REL), `${tier}: skill body must be manifest-managed`);
    const pointer = read(dir, '.claude/skills/formal-verify/SKILL.md');
    assert.match(pointer, /formal-verify/);
    assert.ok(manifest(dir).files['.claude/skills/formal-verify/SKILL.md'], `${tier}: pointer shell must be manifest-managed`);
    assert.equal(manifest(dir).tier, tier);
  }
});

test('en install uses the full-file en override for formal-verify across tiers', () => {
  for (const tier of ['standard', 'lean', 'enterprise']) {
    const dir = tmpRepo();
    const r = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', tier, '--lang', 'en', '--target', '.'], dir);
    assert.equal(r.status, 0, `${tier}: ${r.stderr}`);
    const body = read(dir, SKILL_REL);
    assert.match(body, /Formal verification assets/);
    assert.match(body, /Idea source:/);
    assert.ok(!body.includes('形式化验证资产'), 'en tree must not fall back to the zh body');
  }
});

test('skills lint passes on the default zh tree with formal-verify', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.'], dir).status, 0);
  const r = run(['skills', 'lint', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stdout);
  const result = JSON.parse(r.stdout);
  assert.ok(result.skills.some((s) => s.name === 'formal-verify'), 'formal-verify must be discovered');
});

test('skills lint on the default en tree adds no formal-verify error', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--lang', 'en', '--target', '.'], dir).status, 0);
  const r = run(['skills', 'lint', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stdout);
  const result = JSON.parse(r.stdout);
  assert.ok(result.skills.some((s) => s.name === 'formal-verify'), 'formal-verify must be discovered');
});
