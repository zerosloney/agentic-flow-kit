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
  const dir = makeTmp('flow-kit-guard-wiring-');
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

test('install --guard-mcp wires the guard server into every MCP-capable host', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--agent', 'qwen', '--stack', 'node', '--guard-mcp', '--guard-role', 'coder', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const claude = readJson(dir, '.mcp.json');
  assert.deepEqual(claude.mcpServers['flow-kit-guard'].args.slice(0, 4), ['mcp', 'guard', '--role', 'coder']);
  const qwen = readJson(dir, '.qwen/settings.json');
  assert.deepEqual(qwen.mcpServers['flow-kit-guard'].args.slice(0, 4), ['mcp', 'guard', '--role', 'coder']);
  const manifest = readJson(dir, '.agents/install-manifest.json');
  assert.deepEqual(manifest.guardMcp, { role: 'coder' });

  const doctor = run(['doctor', '--json', '--target', '.'], dir);
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  const checks = JSON.parse(doctor.stdout).checks;
  assert.ok(checks.some((c) => c.name === 'guard mcp claude' && c.ok));
  assert.ok(checks.some((c) => c.name === 'guard mcp qwen' && c.ok));
});

test('upgrade replays guard wiring and --no-guard-mcp removes it', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--guard-mcp', '--target', '.'], dir).status, 0);
  assert.equal(readJson(dir, '.agents/install-manifest.json').guardMcp.role, 'coder');

  const replayed = run(['upgrade', '--target', '.'], dir);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.ok(readJson(dir, '.mcp.json').mcpServers['flow-kit-guard']);

  const disabled = run(['upgrade', '--no-guard-mcp', '--target', '.'], dir);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(readJson(dir, '.mcp.json').mcpServers?.['flow-kit-guard'], undefined);
  assert.equal(readJson(dir, '.agents/install-manifest.json').guardMcp, false);
});

test('--guard-mcp warns on hosts without an MCP surface and never silently drops MCP', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'trae', '--stack', 'node', '--guard-mcp', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /MCP|mcp/);
  const noMcp = run(['install', '--agent', 'claude', '--stack', 'node', '--guard-mcp', '--no-mcp', '--target', '.'], dir);
  assert.equal(noMcp.status, 0, noMcp.stderr);
  assert.match(noMcp.stdout + noMcp.stderr, /MCP|mcp/);
  assert.equal(readJson(dir, '.agents/install-manifest.json').guardMcp, false);
});

test('doctor fails when the wired guard server drifts', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--guard-mcp', '--target', '.'], dir).status, 0);
  const file = path.join(dir, '.mcp.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete cfg.mcpServers['flow-kit-guard'];
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  const doctor = run(['doctor', '--json', '--target', '.'], dir);
  assert.notEqual(doctor.status, 0);
  const checks = JSON.parse(doctor.stdout).checks;
  assert.ok(checks.some((c) => c.name === 'guard mcp claude' && !c.ok));
});

test('invalid --guard-role fails before writing the manifest', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--guard-mcp', '--guard-role', 'Bad!', '--target', '.'], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /guard-role/);
  assert.equal(fs.existsSync(path.join(dir, '.agents/install-manifest.json')), false);
});

test('remove-host strips the managed guard server from the host MCP config', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--agent', 'qwen', '--stack', 'node', '--guard-mcp', '--target', '.'], dir).status, 0);
  const removed = run(['remove-host', 'qwen', '--target', '.'], dir);
  assert.equal(removed.status, 0, removed.stderr);
  const qwenPath = path.join(dir, '.qwen/settings.json');
  if (fs.existsSync(qwenPath)) {
    const qwen = JSON.parse(fs.readFileSync(qwenPath, 'utf8'));
    assert.equal(qwen.mcpServers?.['flow-kit-guard'], undefined);
  }
  assert.ok(readJson(dir, '.mcp.json').mcpServers['flow-kit-guard'], 'other host keeps its guard entry');
});

test('doctor fails when the wired guard role drifts from the manifest', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--guard-mcp', '--guard-role', 'coder', '--target', '.'], dir).status, 0);
  const file = path.join(dir, '.mcp.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const args = cfg.mcpServers['flow-kit-guard'].args;
  args[args.indexOf('--role') + 1] = 'reviewer';
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  const doctor = run(['doctor', '--json', '--target', '.'], dir);
  assert.notEqual(doctor.status, 0);
  const checks = JSON.parse(doctor.stdout).checks;
  assert.ok(checks.some((c) => c.name === 'guard mcp claude' && !c.ok));
});

test('install --guard-mcp respects the opencode MCP container format', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'opencode', '--stack', 'node', '--guard-mcp', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const cfg = readJson(dir, 'opencode.json');
  assert.equal(cfg.mcp['flow-kit-guard'].type, 'local');
  assert.deepEqual(cfg.mcp['flow-kit-guard'].command, ['flow-kit', 'mcp', 'guard', '--role', 'coder', '--target', '.']);
});

test('upgrade updates the managed guard role instead of preserving a stale entry', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--guard-mcp', '--guard-role', 'coder', '--target', '.'], dir).status, 0);
  const up = run(['upgrade', '--guard-mcp', '--guard-role', 'reviewer', '--target', '.'], dir);
  assert.equal(up.status, 0, up.stderr);
  const cfg = readJson(dir, '.mcp.json');
  const args = cfg.mcpServers['flow-kit-guard'].args;
  assert.equal(args[args.indexOf('--role') + 1], 'reviewer');
  assert.equal(readJson(dir, '.agents/install-manifest.json').guardMcp.role, 'reviewer');
});

test('add-host replays existing guard wiring for the new host', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--guard-mcp', '--target', '.'], dir).status, 0);
  const added = run(['add-host', 'qwen', '--target', '.'], dir);
  assert.equal(added.status, 0, added.stderr);
  const qwen = readJson(dir, '.qwen/settings.json');
  assert.deepEqual(qwen.mcpServers['flow-kit-guard'].args.slice(0, 4), ['mcp', 'guard', '--role', 'coder']);
  assert.deepEqual(readJson(dir, '.agents/install-manifest.json').guardMcp, { role: 'coder' });
});
