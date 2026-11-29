import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRepo() {
  const dir = makeTmp('flow-kit-hook-');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  return dir;
}

function installTarget() {
  const dir = tmpRepo();
  const r = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

function cli(cwd, args, input) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    input,
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

test('flow-kit hook --help prints bilingual help with subcommands and options', () => {
  const zh = cli(KIT, ['hook', '--help']);
  assert.equal(zh.status, 0, zh.stderr);
  assert.match(zh.stdout, /用法：flow-kit hook/);
  assert.match(zh.stdout, /list/);
  assert.match(zh.stdout, /check/);
  assert.match(zh.stdout, /status/);
  assert.match(zh.stdout, /test/);

  const en = cli(KIT, ['hook', '--help', '--lang', 'en']);
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, /Usage: flow-kit hook/);
  assert.match(en.stdout, /Manage, audit, and execute AI-Native gate hooks/);
  assert.match(en.stdout, /list/);
  assert.match(en.stdout, /check/);
  assert.match(en.stdout, /status/);
  assert.match(en.stdout, /test/);
});

test('flow-kit hook --list preserves backward compatible plain text output', () => {
  const r = cli(KIT, ['hook', '--list']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^pre-shell-check$/m);
  assert.match(r.stdout, /^pre-write-check$/m);
  assert.match(r.stdout, /^usage-collect$/m);
  assert.match(r.stdout, /^session-context$/m);
});

test('flow-kit hook list renders table and list --json returns structured data', () => {
  const dir = installTarget();

  const table = cli(dir, ['hook', 'list']);
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /write-gates/);
  assert.match(table.stdout, /shell-gates/);
  assert.match(table.stdout, /pre-shell-check/);

  const jsonRes = cli(dir, ['hook', 'list', '--json']);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const data = JSON.parse(jsonRes.stdout);
  assert.equal(data.ok, true);
  assert.ok(Array.isArray(data.hooks));
  assert.ok(data.hooks.some((h) => h.id === 'shell-gates'));
  assert.ok(Array.isArray(data.adapters));
  assert.ok(data.adapters.includes('pre-shell-check'));
});

test('flow-kit hook check audits project hook wiring and reports results', () => {
  const empty = tmpRepo();
  const rEmpty = cli(empty, ['hook', 'check', '--json']);
  const emptyData = JSON.parse(rEmpty.stdout);
  assert.ok(Array.isArray(emptyData.checks));
  assert.ok(emptyData.checks.some((c) => c.name === 'gates.spec' && !c.pass));

  const dir = installTarget();
  const rInstalled = cli(dir, ['hook', 'check', '--json']);
  assert.equal(rInstalled.status, 0, rInstalled.stderr);
  const installedData = JSON.parse(rInstalled.stdout);
  assert.equal(installedData.ok, true);
  assert.equal(installedData.summary.failed, 0);
  assert.ok(installedData.checks.some((c) => c.name === 'gates.spec' && c.pass));
  assert.ok(installedData.checks.some((c) => c.name === 'hooks.scripts' && c.pass));
  assert.ok(installedData.checks.some((c) => c.name === 'permissions.policy' && c.pass));
});

test('flow-kit hook status displays gates and hook summaries', () => {
  const dir = installTarget();

  const textRes = cli(dir, ['hook', 'status']);
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /gates\.json/);
  assert.match(textRes.stdout, /allow/);
  assert.match(textRes.stdout, /deny/);

  const jsonRes = cli(dir, ['hook', 'status', '--json']);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const data = JSON.parse(jsonRes.stdout);
  assert.equal(data.ok, true);
  assert.ok(data.permissions.allow > 0);
  assert.ok(data.permissions.deny > 0);
  assert.ok(data.hooks.length > 0);
});

test('flow-kit hook test evaluates shell gate decisions against commands', () => {
  const dir = installTarget();

  // 1. git reset --hard -> deny
  const rDeny = cli(dir, ['hook', 'test', 'pre-shell-check', '--command', 'git reset --hard', '--json']);
  assert.equal(rDeny.status, 0, rDeny.stderr);
  const denyData = JSON.parse(rDeny.stdout);
  assert.equal(denyData.decision, 'deny');
  assert.match(denyData.reason, /禁破坏性重置/);

  // 2. npm test -> allow
  const rAllow = cli(dir, ['hook', 'test', 'pre-shell-check', '--command', 'npm test', '--json']);
  assert.equal(rAllow.status, 0, rAllow.stderr);
  const allowData = JSON.parse(rAllow.stdout);
  assert.equal(allowData.decision, 'allow');

  // 3. text mode output
  const rText = cli(dir, ['hook', 'test', 'pre-shell-check', '--command', 'git push -f']);
  assert.equal(rText.status, 0, rText.stderr);
  assert.match(rText.stdout, /DENY/);
  assert.match(rText.stdout, /强制推送/);
});

test('flow-kit hook test evaluates write gate decisions against protected files', () => {
  const dir = installTarget();

  const rWrite = cli(dir, ['hook', 'test', 'pre-write-check', '--file', '.agents/hooks/gates.json', '--json']);
  assert.equal(rWrite.status, 0, rWrite.stderr);
  const writeData = JSON.parse(rWrite.stdout);
  assert.equal(writeData.decision, 'deny');
});

test('flow-kit hook maintains direct hook execution and error exits', () => {
  const dir = installTarget();
  const input = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command: 'git reset --hard HEAD' },
    cwd: dir,
  });

  const r = cli(dir, ['hook', '--root', dir, 'pre-shell-check'], input);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');

  // 支持向直接执行的 hook 透传选项（如 git hooks 中的 --range 旗标）
  const rForward = cli(dir, ['hook', 'commit-check', '--range', '0'.repeat(40), '1'.repeat(40)]);
  assert.notEqual(rForward.status, 2, `should not fail with unknown option\n${rForward.stderr}`);

  assert.equal(cli(KIT, ['hook']).status, 2);
  assert.equal(cli(KIT, ['hook', 'no-such-hook']).status, 2);
});
