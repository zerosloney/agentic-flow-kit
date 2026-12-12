import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRepo() {
  const dir = makeTmp('flow-kit-guard-strict-');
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

function readJson(dir, rel) {
  return JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
}

test('--guard-strict narrows Claude native tools and allows the guard MCP surface', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--guard-strict', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const settings = readJson(dir, '.claude/settings.json');
  for (const entry of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash(*)']) {
    assert.ok(settings.permissions.deny.includes(entry), `deny ${entry}`);
  }
  for (const entry of [
    'mcp__flow-kit-guard__guard_write',
    'mcp__flow-kit-guard__guard_patch',
    'mcp__flow-kit-guard__guard_delete',
    'mcp__flow-kit-guard__guard_shell',
    'mcp__flow-kit-guard__guard_commit',
    'mcp__flow-kit-guard__guard_status',
  ]) {
    assert.ok(settings.permissions.allow.includes(entry), `allow ${entry}`);
  }
  const manifest = readJson(dir, '.agents/install-manifest.json');
  assert.deepEqual(manifest.guardMcp, { role: 'coder', strict: true });
  assert.ok(readJson(dir, '.mcp.json').mcpServers['flow-kit-guard']);
});

test('doctor verifies guard strict entries and fails on drift', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--guard-strict', '--target', '.'], dir).status, 0);
  const ok = run(['doctor', '--json', '--target', '.'], dir);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const okChecks = JSON.parse(ok.stdout).checks;
  assert.ok(okChecks.some((c) => c.name === 'guard strict claude' && c.ok));

  const file = path.join(dir, '.claude/settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  settings.permissions.deny = settings.permissions.deny.filter((entry) => entry !== 'Write');
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  const bad = run(['doctor', '--json', '--target', '.'], dir);
  assert.notEqual(bad.status, 0);
  const badChecks = JSON.parse(bad.stdout).checks;
  assert.ok(badChecks.some((c) => c.name === 'guard strict claude' && !c.ok));
});

test('--no-guard-strict removes the managed strict entries but keeps guard wiring', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--guard-strict', '--target', '.'], dir).status, 0);
  const r = run(['upgrade', '--no-guard-strict', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const settings = readJson(dir, '.claude/settings.json');
  assert.equal(settings.permissions.deny.includes('Write'), false);
  assert.equal(settings.permissions.allow.includes('mcp__flow-kit-guard__guard_write'), false);
  assert.ok(readJson(dir, '.mcp.json').mcpServers['flow-kit-guard']);
  assert.deepEqual(readJson(dir, '.agents/install-manifest.json').guardMcp, { role: 'coder' });
});

test('--guard-strict on a host without a strict permission model warns and does not fake enforcement', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'qwen', '--stack', 'node', '--guard-strict', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /guard-strict|strict/i);
  const manifest = readJson(dir, '.agents/install-manifest.json');
  assert.equal(manifest.guardMcp.strict, true);
  const doctor = run(['doctor', '--json', '--target', '.'], dir);
  const checks = JSON.parse(doctor.stdout).checks;
  const warn = checks.find((c) => c.name === 'guard strict qwen');
  assert.ok(warn);
  assert.equal(warn.ok, true);
  assert.equal(warn.warn, true);
});

test('--guard-strict cannot be combined with --no-guard-mcp', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--guard-strict', '--no-guard-mcp', '--target', '.'], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /guard-strict|guard-mcp/);
});
