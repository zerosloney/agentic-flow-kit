import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { PassThrough } from 'node:stream';
import {
  createGuardGateway, createGuardMcpServer, runGuardHook, serveGuardMcpStdio,
} from '../src/governance/guard-mcp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
let root;

function call(server, name, args = {}) {
  return server.handleRequest({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
}

function payload(reply) {
  return JSON.parse(reply.result.content[0].text);
}

before(() => {
  root = makeTmp('flow-kit-guard-');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  spawnSync('git', ['config', 'user.name', 'Tester'], { cwd: root });
  const installed = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', 'node', '--target', root], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(installed.status, 0, installed.stderr);
  fs.writeFileSync(path.join(root, 'init.txt'), 'init\n');
  spawnSync('git', ['add', '-A'], { cwd: root });
  spawnSync('git', ['commit', '--no-verify', '-q', '-m', 'init'], { cwd: root });
});

after(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test('guard MCP lists the mediated tool surface', async () => {
  const server = createGuardMcpServer({ target: root, role: 'coder' });
  const reply = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const names = reply.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['guard_commit', 'guard_delete', 'guard_patch', 'guard_shell', 'guard_status', 'guard_write']);
});

test('guard_write allows a normal file and denies protected paths / traversal', async () => {
  const server = createGuardMcpServer({ target: root, role: 'coder' });
  const ok = payload(await call(server, 'guard_write', { path: 'src/demo.txt', content: 'hello' }));
  assert.equal(ok.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'src/demo.txt'), 'utf8'), 'hello');

  const protectedWrite = payload(await call(server, 'guard_write', {
    path: '.agents/hooks/gates.json', content: '{}',
  }));
  assert.equal(protectedWrite.ok, false);
  assert.match(protectedWrite.reason, /执法面|gate|protected|deny/i);

  const escape = payload(await call(server, 'guard_write', { path: '../escape.txt', content: 'x' }));
  assert.equal(escape.ok, false);
  assert.match(escape.reason, /escapes target/);
});

test('guard_write is denied for a read-only reviewer role', async () => {
  const server = createGuardMcpServer({ target: root, role: 'reviewer' });
  const denied = payload(await call(server, 'guard_write', { path: 'src/reviewer.txt', content: 'x' }));
  assert.equal(denied.ok, false);
  assert.match(denied.decision, /DENIED/);
});

test('guard_shell runs tokenized read-only commands and denies dangerous ones', async () => {
  const server = createGuardMcpServer({ target: root, role: 'coder' });
  const status = payload(await call(server, 'guard_shell', { command: 'git status --porcelain' }));
  assert.equal(status.ok, true);
  assert.ok(status.status === 0);

  const dangerous = payload(await call(server, 'guard_shell', { command: 'git reset --hard' }));
  assert.equal(dangerous.ok, false);
  assert.equal(dangerous.decision, 'DENY');

  const metachar = payload(await call(server, 'guard_shell', { command: 'echo hi; rm -rf /' }));
  assert.equal(metachar.ok, false);
  assert.match(metachar.reason, /元字符|metachar|prohibited|denied|pattern/i);
});

test('guard_commit does not stage or commit when hooks reject', async () => {
  const server = createGuardMcpServer({ target: root, role: 'coder' });
  fs.writeFileSync(path.join(root, 'commit-me.txt'), 'one\n');
  spawnSync('git', ['add', 'commit-me.txt'], { cwd: root });
  const before = spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const result = payload(await call(server, 'guard_commit', { message: 'guard commit test' }));
  assert.equal(result.ok, false);
  assert.ok(['GIT_FAILED', 'DENY'].includes(result.decision));
  const afterCount = spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  assert.equal(afterCount, before, 'guard_commit must not bypass git hooks or rewrite history');
});

test('guard hooks fail closed when the hook is missing', () => {
  const result = runGuardHook(root, 'missing-hook.cjs', {});
  assert.equal(result.decision, 'deny');
  assert.match(result.reason, /hook missing/);
});

test('guard calls are written to the MCP audit ledger', () => {
  const file = path.join(root, '.agents', 'mcp-audit.jsonl');
  const rows = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.ok(rows.length > 0);
  assert.ok(rows.some((row) => row.server === 'flow-kit-guard' && row.tool === 'guard_write'));
  assert.ok(rows.some((row) => row.decision === 'DENIED' || row.decision === 'DENY'));
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /hello/, 'audit must not copy file contents');
});

test('guard stdio loop speaks JSON-RPC and ignores notifications', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  output.on('data', (chunk) => { raw += chunk.toString(); });
  const done = serveGuardMcpStdio({ target: root, role: 'coder', input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} })}\n`);
  input.end();
  await done;
  const replies = raw.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 7);
  assert.ok(replies[0].result.tools.some((tool) => tool.name === 'guard_write'));
});

test('CLI exposes mcp guard and its mediated tool surface in help', () => {
  const help = spawnSync(process.execPath, [BIN, 'mcp', 'guard', '--help'], {
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /guard_write/);
  assert.match(help.stdout, /guard_shell/);
  assert.match(help.stdout, /guard_commit/);

  const mcpHelp = spawnSync(process.execPath, [BIN, 'mcp', '--help'], {
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(mcpHelp.status, 0, mcpHelp.stderr);
  assert.match(mcpHelp.stdout, /guard/);
});

test('CLI prints a reusable MCP client config for the guard server', () => {
  const r = spawnSync(process.execPath, [BIN, 'mcp', 'guard', '--role', 'coder', '--target', root, '--print-config'], {
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(r.stdout);
  assert.equal(cfg.mcpServers['flow-kit-guard'].command, 'flow-kit');
  assert.deepEqual(cfg.mcpServers['flow-kit-guard'].args.slice(0, 4), ['mcp', 'guard', '--role', 'coder']);
});

test('guard_write rejects empty paths and directory targets without crashing', async () => {
  const server = createGuardMcpServer({ target: root, role: 'coder' });
  const empty = payload(await call(server, 'guard_write', { path: '', content: 'x' }));
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /path is required/);
  const dir = payload(await call(server, 'guard_write', { path: 'src', content: 'x' }));
  assert.equal(dir.ok, false);
  assert.match(dir.reason, /directory/);
});

test('guard_patch applies structured edits, refuses ambiguity and protected paths', async () => {
  const server = createGuardMcpServer({ target: root, role: 'coder' });
  const rel = 'src/patch.txt';
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, rel), 'alpha beta alpha\n', 'utf8');

  const ambiguous = payload(await call(server, 'guard_patch', {
    path: rel, edits: [{ oldText: 'alpha', newText: 'gamma' }],
  }));
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.reason, /ambiguous/);

  const ok = payload(await call(server, 'guard_patch', {
    path: rel,
    edits: [
      { oldText: 'alpha', newText: 'gamma', replaceAll: true },
      { oldText: 'beta', newText: 'delta' },
    ],
  }));
  assert.equal(ok.ok, true);
  assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'gamma delta gamma\n');

  const stale = payload(await call(server, 'guard_patch', {
    path: rel,
    expectedSha256: '0'.repeat(64),
    edits: [{ oldText: 'gamma', newText: 'x' }],
  }));
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /expectedSha256/);

  const gatesText = fs.readFileSync(path.join(root, '.agents/hooks/gates.json'), 'utf8');
  const anchor = gatesText.split(/\r?\n/).find((line) => line.includes('权限与 Hook')) || '_comment';
  const protectedEdit = payload(await call(server, 'guard_patch', {
    path: '.agents/hooks/gates.json',
    edits: [{ oldText: anchor, newText: `${anchor} (edited)` }],
  }));
  assert.equal(protectedEdit.ok, false);
  assert.match(protectedEdit.reason, /执法面|protected|deny|not found/i);
});

test('guard_delete removes one file but refuses protected paths, directories and hash mismatch', async () => {
  const server = createGuardMcpServer({ target: root, role: 'coder' });
  const rel = 'src/delete-me.txt';
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, rel), 'bye\n', 'utf8');

  const stale = payload(await call(server, 'guard_delete', { path: rel, expectedSha256: '0'.repeat(64) }));
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /expectedSha256/);

  const protectedDelete = payload(await call(server, 'guard_delete', { path: '.agents/hooks/gates.json' }));
  assert.equal(protectedDelete.ok, false);
  assert.equal(protectedDelete.decision, 'DENY');

  const dir = payload(await call(server, 'guard_delete', { path: 'src' }));
  assert.equal(dir.ok, false);
  assert.match(dir.reason, /not a file/);

  const ok = payload(await call(server, 'guard_delete', { path: rel }));
  assert.equal(ok.ok, true);
  assert.equal(fs.existsSync(path.join(root, rel)), false);
});

test('guard patch/delete audit rows do not copy file contents', () => {
  const raw = fs.readFileSync(path.join(root, '.agents', 'mcp-audit.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /gamma delta gamma/);
  assert.doesNotMatch(raw, /bye/);
});

test('shared guard gateway enforces policy and audits engine-side calls', () => {
  const gateway = createGuardGateway({ target: root, role: 'coder' });
  const write = gateway.call('guard_write', { path: 'src/gateway.txt', content: 'via gateway' });
  assert.equal(write.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'src/gateway.txt'), 'utf8'), 'via gateway');

  const reviewer = createGuardGateway({ target: root, role: 'reviewer' });
  const denied = reviewer.call('guard_write', { path: 'src/reviewer-gateway.txt', content: 'x' });
  assert.equal(denied.ok, false);
  assert.match(denied.decision, /DENIED/);

  const raw = fs.readFileSync(path.join(root, '.agents', 'mcp-audit.jsonl'), 'utf8');
  assert.match(raw, /"server":"flow-kit-guard"/);
  assert.match(raw, /"tool":"guard_write"/);
});

test('shared guard gateway enforces a per-run quota and audits quota denials', () => {
  const gateway = createGuardGateway({ target: root, role: 'coder', quota: { maxCalls: 1 } });
  const first = gateway.call('guard_write', { path: 'src/quota-1.txt', content: '1' });
  assert.equal(first.ok, true);
  const second = gateway.call('guard_write', { path: 'src/quota-2.txt', content: '2' });
  assert.equal(second.ok, false);
  assert.equal(second.decision, 'DENIED_QUOTA');
  assert.equal(fs.existsSync(path.join(root, 'src/quota-2.txt')), false);
  assert.deepEqual(gateway.usage(), { maxCalls: 1, used: 2, denied: 1 });
  const audit = fs.readFileSync(path.join(root, '.agents', 'mcp-audit.jsonl'), 'utf8');
  assert.match(audit, /"decision":"DENIED_QUOTA"/);
});

test('shared guard gateway stamps runId and step from context or runtime env on every audit row', () => {
  const gateway = createGuardGateway({ target: root, role: 'coder', quota: { maxCalls: 1 } });
  gateway.setContext({ runId: 'run-ctx-1', step: 2 });
  assert.equal(gateway.call('guard_write', { path: 'src/ctx-1.txt', content: 'ok' }).ok, true);
  assert.equal(gateway.call('guard_write', { path: 'src/ctx-2.txt', content: 'no' }).decision, 'DENIED_QUOTA');

  const prevRun = process.env.FLOW_KIT_RUNTIME_RUN_ID;
  const prevStep = process.env.FLOW_KIT_RUNTIME_STEP;
  try {
    process.env.FLOW_KIT_RUNTIME_RUN_ID = 'run-env-2';
    process.env.FLOW_KIT_RUNTIME_STEP = '3';
    const envGw = createGuardGateway({ target: root, role: 'coder' });
    assert.equal(envGw.call('guard_write', { path: 'src/env-3.txt', content: 'ok' }).ok, true);
  } finally {
    if (prevRun === undefined) delete process.env.FLOW_KIT_RUNTIME_RUN_ID;
    else process.env.FLOW_KIT_RUNTIME_RUN_ID = prevRun;
    if (prevStep === undefined) delete process.env.FLOW_KIT_RUNTIME_STEP;
    else process.env.FLOW_KIT_RUNTIME_STEP = prevStep;
  }

  const lines = fs.readFileSync(path.join(root, '.agents', 'mcp-audit.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  const ctxRows = lines.filter((r) => r.runId === 'run-ctx-1');
  assert.equal(ctxRows.length, 2);
  assert.equal(ctxRows[0].step, 2);
  assert.equal(ctxRows[1].step, 2);
  assert.equal(ctxRows[1].decision, 'DENIED_QUOTA');

  const envRows = lines.filter((r) => r.runId === 'run-env-2');
  assert.equal(envRows.length, 1);
  assert.equal(envRows[0].step, 3);
});
