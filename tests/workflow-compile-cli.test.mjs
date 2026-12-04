import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function repo() {
  return makeTmp('flow-kit-compile-');
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function writeSpec(dir) {
  const file = path.join(dir, 'workflow.json');
  fs.writeFileSync(file, JSON.stringify({
    name: 'review-flow',
    version: 1,
    nodes: [
      { id: 'review', role: 'reviewer', title: 'Review', instruction: 'Review the change.', action: 'work-order' },
      { id: 'verify', role: 'tester', title: 'Verify', action: 'run-script', command: 'npm test', dependsOn: ['review'] },
    ],
  }, null, 2));
  return file;
}

test('workflow compile dry-run emits JSON and writes nothing', () => {
  const dir = repo();
  const spec = writeSpec(dir);
  const r = run(['workflow', 'compile', spec, '--host', 'zcode', '--dry-run', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.host, 'zcode');
  assert.equal(out.output, '.zcode/workflows/review-flow.dwf.ts');
  assert.match(out.content, /agent\("reviewer_review"/);
  assert.equal(out.capabilityMatrix[0].host, 'zcode');
  assert.deepEqual(out.degradation, { required: [], fallback: null, command: null });
  assert.equal(fs.existsSync(path.join(dir, out.output)), false);
});

test('workflow compile writes native script and protects existing output', () => {
  const dir = repo();
  const spec = writeSpec(dir);
  const first = run(['workflow', 'compile', spec, '--host', 'zcode', '--json'], dir);
  assert.equal(first.status, 0, first.stderr);
  const output = path.join(dir, '.zcode/workflows/review-flow.dwf.ts');
  assert.ok(fs.existsSync(output));
  assert.match(fs.readFileSync(output, 'utf8'), /world\.run\("npm", \["test"\]\)/);

  const second = run(['workflow', 'compile', spec, '--host', 'zcode'], dir);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /--force/);

  const forced = run(['workflow', 'compile', spec, '--host', 'zcode', '--force'], dir);
  assert.equal(forced.status, 0, forced.stderr);
});

test('workflow compile rejects unsupported hosts and missing --host', () => {
  const dir = repo();
  const spec = writeSpec(dir);
  const unsupported = run(['workflow', 'compile', spec, '--host', 'codex'], dir);
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /不支持原生工作流编译|does not support/);

  const missing = run(['workflow', 'compile', spec], dir);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--host/);
});

test('claude install ships Workflow IR schema and wf-dynamic pointer', () => {
  const dir = repo();
  spawnSync('git', ['init', '-q'], { cwd: dir });
  const r = run([
    'install', '--agent', 'claude', '--stack', 'node', '--target', '.',
    '--no-git-config', '--no-mcp', '--no-devcontainer', '--no-baseline', '--scaffold', 'minimal', '--json',
  ], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.agents/config/workflow.schema.json')));
  assert.ok(fs.existsSync(path.join(dir, '.agents/commands/dynamic.md')));
  assert.match(fs.readFileSync(path.join(dir, '.claude/commands/wf-dynamic.md'), 'utf8'), /\.agents\/commands\/dynamic\.md/);
});

test('workflow compile emits a DSH meta/script JSON bundle', () => {
  const dir = repo();
  const spec = path.join(dir, 'dsh.json');
  fs.writeFileSync(spec, JSON.stringify({
    name: 'dsh-review',
    version: 1,
    nodes: [{ id: 'review', role: 'reviewer', title: 'Review', instruction: 'Review the change.', action: 'work-order' }],
  }, null, 2));
  const r = run(['workflow', 'compile', spec, '--host', 'dsh', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.output, '.dsh/workflows/dsh-review.json');
  const bundle = JSON.parse(fs.readFileSync(path.join(dir, out.output), 'utf8'));
  assert.equal(bundle.meta.name, 'dsh-review');
  assert.match(bundle.script, /label: "reviewer_review"/);
});

test('workflow compile reports capability gaps and portable degradation', () => {
  const dir = repo();
  const spec = writeSpec(dir);
  const r = run(['workflow', 'compile', spec, '--host', 'claude', '--all-hosts', '--report', 'compile-report.json', '--json'], dir);
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.capabilityMatrix.length, 3);
  assert.deepEqual(out.degradation.required, ['deterministic-command']);
  assert.equal(out.degradation.fallback, 'portable-dag');
  assert.match(out.degradation.command, /workflow dag run/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'compile-report.json'), 'utf8')), out);
  assert.equal(fs.existsSync(path.join(dir, '.claude/workflows/review-flow.js')), false);
});
