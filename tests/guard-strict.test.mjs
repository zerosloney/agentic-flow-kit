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
  const r = run(['install', '--agent', 'cursor', '--stack', 'node', '--guard-strict', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /guard-strict|strict/i);
  const manifest = readJson(dir, '.agents/install-manifest.json');
  assert.equal(manifest.guardMcp.strict, true);
  const doctor = run(['doctor', '--json', '--target', '.'], dir);
  const checks = JSON.parse(doctor.stdout).checks;
  const warn = checks.find((c) => c.name === 'guard strict cursor');
  assert.ok(warn);
  assert.equal(warn.ok, true);
  assert.equal(warn.warn, true);
});

test('--guard-strict narrows Qwen native tools and verifies drift / removal', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'qwen', '--stack', 'node', '--guard-strict', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const settings = readJson(dir, '.qwen/settings.json');
  for (const entry of ['write_file', 'edit', 'replace', 'multiedit', 'run_shell_command', 'shell', 'Bash(*)']) {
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
  assert.ok(settings.mcpServers['flow-kit-guard']);

  const ok = run(['doctor', '--json', '--target', '.'], dir);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(JSON.parse(ok.stdout).checks.some((c) => c.name === 'guard strict qwen' && c.ok));

  const file = path.join(dir, '.qwen/settings.json');
  const broken = JSON.parse(fs.readFileSync(file, 'utf8'));
  broken.permissions.deny = broken.permissions.deny.filter((entry) => entry !== 'edit');
  fs.writeFileSync(file, `${JSON.stringify(broken, null, 2)}\n`);
  const bad = run(['doctor', '--json', '--target', '.'], dir);
  assert.notEqual(bad.status, 0);
  assert.ok(JSON.parse(bad.stdout).checks.some((c) => c.name === 'guard strict qwen' && !c.ok));

  const off = run(['upgrade', '--no-guard-strict', '--target', '.'], dir);
  assert.equal(off.status, 0, off.stderr);
  const relaxed = readJson(dir, '.qwen/settings.json');
  assert.equal(relaxed.permissions.deny.includes('edit'), false);
  assert.equal(relaxed.permissions.allow.includes('mcp__flow-kit-guard__guard_write'), false);
  assert.ok(relaxed.mcpServers['flow-kit-guard']);
});

test('--guard-strict configures OpenCode map permissions while keeping user keys and normal installs clean', () => {
  const normal = tmpRepo();
  assert.equal(run(['install', '--agent', 'opencode', '--stack', 'node', '--target', '.'], normal).status, 0);
  const normalCfg = readJson(normal, 'opencode.json');
  assert.equal(normalCfg.permission, undefined, 'normal opencode install must not write permission map');

  const dir = tmpRepo();
  fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify({
    permission: { webfetch: 'ask' },
  }, null, 2));
  const r = run(['install', '--agent', 'opencode', '--stack', 'node', '--guard-strict', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const cfg = readJson(dir, 'opencode.json');
  assert.equal(cfg.permission.webfetch, 'ask');
  assert.equal(cfg.permission.edit, 'deny');
  assert.equal(cfg.permission.bash, 'deny');
  for (const key of [
    'flow-kit-guard_guard_write',
    'flow-kit-guard_guard_patch',
    'flow-kit-guard_guard_delete',
    'flow-kit-guard_guard_shell',
    'flow-kit-guard_guard_commit',
    'flow-kit-guard_guard_status',
  ]) {
    assert.equal(cfg.permission[key], 'allow', `allow ${key}`);
  }
  assert.ok(cfg.mcp['flow-kit-guard']);

  const ok = run(['doctor', '--json', '--target', '.'], dir);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(JSON.parse(ok.stdout).checks.some((c) => c.name === 'guard strict opencode' && c.ok));

  // 修改一个托管键触发漂移
  cfg.permission.edit = 'allow';
  fs.writeFileSync(path.join(dir, 'opencode.json'), `${JSON.stringify(cfg, null, 2)}\n`);
  const bad = run(['doctor', '--json', '--target', '.'], dir);
  assert.notEqual(bad.status, 0);
  assert.ok(JSON.parse(bad.stdout).checks.some((c) => c.name === 'guard strict opencode' && !c.ok));

  // --no-guard-strict 摘除托管键并保留用户自定义键与 MCP
  assert.equal(run(['upgrade', '--no-guard-strict', '--target', '.'], dir).status, 0);
  const relaxed = readJson(dir, 'opencode.json');
  assert.equal(relaxed.permission.webfetch, 'ask');
  assert.equal('edit' in relaxed.permission, false);
  assert.equal('flow-kit-guard_guard_write' in relaxed.permission, false);
  assert.ok(relaxed.mcp['flow-kit-guard']);

  // 重新开启 strict 后 remove-host 仅摘除托管键并保留用户 permission
  assert.equal(run(['upgrade', '--guard-strict', '--target', '.'], dir).status, 0);
  assert.equal(run(['remove-host', 'opencode', '--target', '.'], dir).status, 0);
  const afterRemove = readJson(dir, 'opencode.json');
  assert.equal(afterRemove.permission.webfetch, 'ask');
  assert.equal('edit' in afterRemove.permission, false);
  assert.equal(afterRemove.mcp, undefined);
});

test('--guard-strict cannot be combined with --no-guard-mcp', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--guard-strict', '--no-guard-mcp', '--target', '.'], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /guard-strict|guard-mcp/);
});
