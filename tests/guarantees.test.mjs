import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import {
  formatGuaranteeMatrix, guaranteeMatrix, hostGuarantees, hostsNeedingAnchor, missingGuarantees, requiredGuarantees,
} from '../src/install/guarantees.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRepo() {
  const dir = makeTmp('flow-kit-guarantees-');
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

function manifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, '.agents/install-manifest.json'), 'utf8'));
}

test('host guarantees derive from registry capabilities, not host names', () => {
  const claude = hostGuarantees('claude');
  assert.equal(claude.write, true);
  assert.equal(claude.shell, true);
  assert.equal(claude.readonly, true);
  assert.equal(claude.session, true);
  assert.equal(claude.model, true);
  assert.equal(claude.usage, true);
  assert.equal(claude.mcp, true);

  const trae = hostGuarantees('trae');
  assert.equal(trae.write, false);
  assert.equal(trae.shell, true);
  assert.equal(trae.readonly, false);

  const codex = hostGuarantees('codex');
  assert.equal(codex.write, false, 'userHooks is user-level/fail-open; not a deterministic write guarantee');
  assert.equal(codex.shell, false);
  assert.equal(codex.userHooks, true);

  assert.deepEqual(requiredGuarantees('enterprise'), ['write', 'shell']);
  assert.deepEqual(missingGuarantees('trae', requiredGuarantees('enterprise')), ['write']);
  assert.deepEqual(missingGuarantees('claude', requiredGuarantees('enterprise')), []);
});

test('matrix formats every host and marks missing required guarantees', () => {
  const matrix = guaranteeMatrix(['claude', 'trae', 'codex'], 'enterprise');
  const text = formatGuaranteeMatrix(matrix);
  assert.match(text, /^host\s+write/);
  assert.match(text, /claude\s+Y/);
  assert.match(text, /trae\s+-\s+Y/);
  assert.match(text, /trae\s+-\s+Y.*write/);
  assert.match(text, /codex\s+-\s+-.*write\+shell/);
});

test('hosts needing an external anchor derive from missing write/shell guarantees', () => {
  const matrix = guaranteeMatrix(['claude', 'trae', 'codex'], 'standard');
  assert.deepEqual(hostsNeedingAnchor(matrix), ['trae', 'codex']);
});

test('standard install summary prints the guarantee matrix and an anchor hint', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--agent', 'trae', '--stack', 'node', '--tier', 'standard', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /保证矩阵（tier=standard/);
  assert.match(r.stdout, /^claude\s+Y/m);
  assert.match(r.stdout, /^trae\s+-\s+Y/m);
  assert.match(r.stdout, /等价锚定：trae/);
  assert.match(r.stdout, /密钥扫描：standard 档 CI 默认不阻断/);
});

test('install --json exposes the guarantee matrix', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'trae', '--stack', 'node', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.guarantees.tier, 'standard');
  const row = out.guarantees.rows.find((item) => item.host === 'trae');
  assert.equal(row.guarantees.write, false);
  assert.equal(row.guarantees.shell, true);
});

test('doctor --require-guarantees turns standard guarantee gaps into failures', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--agent', 'trae', '--stack', 'node', '--target', '.'], dir).status, 0);

  const advisory = run(['doctor', '--target', '.'], dir);
  assert.equal(advisory.status, 0, advisory.stderr);
  assert.match(advisory.stdout, /guarantee-anchor trae.*等价锚定：git hooks/);

  const strict = run(['doctor', '--require-guarantees', '--target', '.'], dir);
  assert.notEqual(strict.status, 0);
  assert.match(strict.stdout + strict.stderr, /trae.*write|write.*trae/);
});

test('install: standard warns on missing write gate but still installs', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'trae', '--stack', 'node', '--tier', 'standard', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr + r.stdout, /write/);
  assert.equal(manifest(dir).tier, 'standard');
});

test('install: enterprise warns on a host without the required write gate but installs by default', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'trae', '--stack', 'node', '--tier', 'enterprise', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr + r.stdout, /write/);
  assert.equal(manifest(dir).tier, 'enterprise');
  assert.ok(manifest(dir).hosts.includes('trae'));
});

test('install: --require-guarantees blocks a host without the required write gate', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'trae', '--stack', 'node', '--tier', 'enterprise', '--require-guarantees', '--target', '.'], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /write|保证|guarantee/);
  assert.equal(fs.existsSync(path.join(dir, '.agents/install-manifest.json')), false);
});

test('install: enterprise still accepts a host that satisfies write and shell', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'enterprise', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(manifest(dir).tier, 'enterprise');
});

test('doctor --matrix --json exposes the derived guarantee matrix', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.'], dir).status, 0);
  const r = run(['doctor', '--matrix', '--json', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(Array.isArray(out.guarantees.rows));
  const row = out.guarantees.rows.find((item) => item.host === 'claude');
  assert.equal(row.guarantees.write, true);
  assert.deepEqual(row.missing, []);
});

test('doctor fails enterprise installs whose host lacks a required guarantee', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'enterprise', '--target', '.'], dir).status, 0);
  const m = manifest(dir);
  m.hosts = [...new Set([...(m.hosts || []), 'trae'])];
  m.enterprise = { ...(m.enterprise || {}), hosts: { ...(m.enterprise?.hosts || {}), trae: 'hooks' } };
  fs.writeFileSync(path.join(dir, '.agents/install-manifest.json'), `${JSON.stringify(m, null, 2)}\n`);
  const r = run(['doctor', '--json', '--target', '.'], dir);
  assert.notEqual(r.status, 0);
  const out = JSON.parse(r.stdout);
  const gap = out.checks.find((c) => c.name === 'guarantee-required trae');
  assert.ok(gap, 'expected a failing guarantee-required check for trae');
  assert.equal(gap.ok, false);
  assert.match(gap.detail, /write/);
});
