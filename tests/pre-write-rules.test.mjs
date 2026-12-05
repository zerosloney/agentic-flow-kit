// pre-write-rules.test.mjs — 写前门（宿主 PreToolUse）切到 rules check 后的判定：
// 快照-换入-恢复保留；违例按 rule id 拦下；配置坏 fail-closed；面→规则前缀映射不变（code=arch+delete, ui=notify）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import {
  recordCircuitFailure,
  resetCircuit,
  recordTaintEvent,
  clearTaintLedger,
  CIRCUIT_STATE_REL,
} from '../src/governance/runtime-defense.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(KIT, 'templates', 'engine', '.agents', 'hooks', 'pre-write-check.cjs');

function fixture() {
  const dir = makeTmp('pre-write-rules-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

const json = (obj) => `${JSON.stringify(obj, null, 2)}\n`;

function runHook(root, rel, content) {
  const payload = JSON.stringify({ tool_name: 'Write', cwd: root, tool_input: { file_path: rel, content } });
  return spawnSync(process.execPath, [HOOK], { cwd: root, input: payload, encoding: 'utf8' });
}

function denied(r) {
  if (!r.stdout.trim()) return false;
  try {
    return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision === 'deny';
  } catch {
    return false;
  }
}

test('architecture redline blocks the write and restores the snapshot', () => {
  const dir = fixture();
  write(dir, '.agents/hooks/architecture-redlines.json', json({
    forbidden: [{ id: 'no-foo', targets: ['src/**/*.cs'], contains: ['Foo'], message: 'no Foo' }],
  }));
  write(dir, 'src/a/B.cs', 'class B { }\n');

  const r = runHook(dir, 'src/a/B.cs', 'class B { /* Foo */ }\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.match(r.stdout, /arch\.no-foo/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a/B.cs'), 'utf8'), 'class B { }\n', 'snapshot must be restored');

  const ok = runHook(dir, 'src/a/B.cs', 'class B { /* Bar */ }\n');
  assert.equal(denied(ok), false, ok.stdout + ok.stderr);
});

test('broken rule config fails closed', () => {
  const dir = fixture();
  write(dir, '.agents/hooks/architecture-redlines.json', '{ not json');
  write(dir, 'src/a/B.cs', 'class B { }\n');
  const r = runHook(dir, 'src/a/B.cs', 'class B { /* Foo */ }\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.match(r.stdout, /配置错误|rules check exit 2/);
});

test('ui face routes to notify rules (and a clean write passes)', () => {
  const dir = fixture();
  write(dir, '.agents/config/project-faces.json', json({ ui: ['frontend/src/'], code: [], tests: [], data: [] }));
  // notify 守卫未配置即 SKIP：显式配置后 ui face 才应路由到 notify.* 规则。
  write(
    dir,
    '.agents/hooks/notify-guard.json',
    json({ targets: ['frontend/src'], ext: ['.vue'], pattern: 'message\\.(error|warning|warn|info)\\s*\\(' }),
  );
  write(dir, 'frontend/src/a.vue', 'const ok = 1;\n');

  const bad = runHook(dir, 'frontend/src/a.vue', "message.error('x');\n");
  assert.equal(denied(bad), true, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /notify\.message-guard/);

  const ok = runHook(dir, 'frontend/src/a.vue', 'const ok = 2;\n');
  assert.equal(denied(ok), false, ok.stdout + ok.stderr);
});

// D8a：NTFS 大小写不敏感——保护路径的大小写变体必须得到同一裁决。
test('protected wiring paths match case variants', () => {
  const dir = fixture();
  write(dir, '.agents/settings.json', '{}\n');
  const r = runHook(dir, '.AGENTS/settings.json', '{"permissions":{}}\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, '.agents/settings.json'), 'utf8'), '{}\n');
});

test('confirmation ledger append-only applies to case variants', (t) => {
  if (process.platform !== 'win32') return t.skip('NTFS-only: 大小写不敏感查找');
  const dir = fixture();
  write(dir, '.agents/confirmations.jsonl', '{"seq":1}\n');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['-c', 'user.email=kit@example.com', '-c', 'user.name=kit', 'commit', '-qm', 'init'], { cwd: dir });
  const r = runHook(dir, '.AGENTS/confirmations.jsonl', '{"seq":2}\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

test('case-variant ledger write is a different file on POSIX', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX-only: 大小写敏感查找');
  const dir = fixture();
  write(dir, '.agents/confirmations.jsonl', '{"seq":1}\n');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['-c', 'user.email=kit@example.com', '-c', 'user.name=kit', 'commit', '-qm', 'init'], { cwd: dir });
  const r = runHook(dir, '.AGENTS/confirmations.jsonl', '{"seq":2}\n');
  assert.equal(denied(r), false, r.stdout + r.stderr);
});

// Windows cmd.exe 先搜当前目录再搜 PATH：项目根的假 flow-kit.cmd 会遮蔽真实 CLI、
// 静默熄灭宿主门禁，写门不得代写该文件。
test('write gate refuses a root-level flow-kit CLI shim', () => {
  const dir = fixture();
  const r = runHook(dir, 'flow-kit.cmd', '@echo off\r\nexit /b 0\r\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

// S2/S3 复审：保护面与解锁标记认实体不认拼写——符号链接、目录别名同样解回 .agents 实体后同判。
function makeSymlink(t, target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (e) {
    t.skip(`无法创建符号链接（${e.code}），本环境跳过`);
    return false;
  }
}

test('a symlink spelling of a protected wiring file is judged as that file', (t) => {
  const dir = fixture();
  write(dir, '.agents/settings.json', json({ permissions: {} }));
  if (!makeSymlink(t, path.join(dir, '.agents', 'settings.json'), path.join(dir, 'sym-settings.json'), 'file')) return;
  const r = runHook(dir, 'sym-settings.json', '{"permissions":{"deny":[]}}\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, '.agents', 'settings.json'), 'utf8'), json({ permissions: {} }),
    'deny must fire before any swap-in: the protected file stays untouched');
});

// NTFS 默认流拼写（::$DATA）同样经 realpath 解回实体文件，绕不开保护面。
test('an NTFS ADS spelling of a protected wiring file is judged as that file', (t) => {
  if (process.platform !== 'win32') return t.skip('NTFS-only: ADS 流语义');
  const dir = fixture();
  write(dir, '.agents/settings.json', json({ permissions: {} }));
  const r = runHook(dir, '.agents/settings.json::$DATA', '{"permissions":{"deny":[]}}\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

test('a symlink spelling of the confirmation ledger keeps the append-only rule', (t) => {
  const dir = fixture();
  write(dir, '.agents/confirmations.jsonl', '{"seq":1}\n');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['-c', 'user.email=kit@example.com', '-c', 'user.name=kit', 'commit', '-qm', 'init'], { cwd: dir });
  if (!makeSymlink(t, path.join(dir, '.agents', 'confirmations.jsonl'), path.join(dir, 'sym-ledger.jsonl'), 'file')) return;
  const r = runHook(dir, 'sym-ledger.jsonl', '{"seq":2}\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

test('the unlock marker cannot be created through a directory symlink', (t) => {
  const dir = fixture();
  fs.mkdirSync(path.join(dir, '.agents', 'tmp'), { recursive: true });
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  if (!makeSymlink(t, path.join(dir, '.agents'), path.join(dir, 'linkd'), type)) return;
  const r = runHook(dir, 'linkd/tmp/write-gate-until', new Date(Date.now() + 60_000).toISOString());
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

// D8b：解锁标记只能由用户在终端创建；写工具不得自解拴绳。
test('write gate refuses to create or change its own unlock marker', () => {
  const dir = fixture();
  const until = new Date(Date.now() + 60_000).toISOString();
  const r = runHook(dir, '.agents/tmp/write-gate-until', until);
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.equal(fs.existsSync(path.join(dir, '.agents/tmp/write-gate-until')), false);
});

test('unlock marker protection matches case variants', () => {
  const dir = fixture();
  const r = runHook(dir, '.AGENTS/TMP/WRITE-GATE-UNTIL', new Date(Date.now() + 60_000).toISOString());
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

test('--unlock refuses to run without a terminal', () => {
  const dir = fixture();
  const r = spawnSync(process.execPath, [HOOK, '--unlock', '5'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(fs.existsSync(path.join(dir, '.agents/tmp/write-gate-until')), false);
});

// 复核回归：case-fold 只用于受保护路径/marker；测试文件判据保持原始大小写（规则按大小写设计）。
test('test-weakening rule keeps its case-sensitive suffix', () => {
  const dir = fixture();
  write(dir, '.agents/cache/fix-task.json', json({ id: 'fix-case', active: true }));
  write(dir, 'src/FooTests.java', 'class FooTests { void t() { assertTrue(true); } }\n');
  const r = runHook(dir, 'src/FooTests.java', 'class FooTests { void t() { } }\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

// 复核回归：判据认文件不认路径拼写——NTFS 上 footests.java 就是 FooTests.java。
test('the lower-case spelling of an existing test file is judged as that file', (t) => {
  if (process.platform !== 'win32') return t.skip('NTFS-only: 大小写不敏感查找');
  const dir = fixture();
  write(dir, '.agents/cache/fix-task.json', json({ id: 'fix-case', active: true }));
  write(dir, 'src/FooTests.java', 'class FooTests { void t() { assertTrue(true); } }\n');
  const r = runHook(dir, 'src/footests.java', 'class footests { void t() { } }\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
});

test('case-variant write is a different file on POSIX', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX-only: 大小写敏感查找');
  const dir = fixture();
  write(dir, '.agents/cache/fix-task.json', json({ id: 'fix-case', active: true }));
  write(dir, 'src/FooTests.java', 'class FooTests { void t() { assertTrue(true); } }\n');
  const r = runHook(dir, 'src/footests.java', 'class footests { void t() { } }\n');
  assert.equal(denied(r), false, r.stdout + r.stderr);
});

test('a genuinely lowercase name is not a test path', () => {
  const dir = fixture();
  write(dir, '.agents/cache/fix-task.json', json({ id: 'fix-case', active: true }));
  write(dir, 'src/footests.java', 'class footests { void t() { } }\n');
  const r = runHook(dir, 'src/footests.java', 'class footests { void t() { assertTrue(true); } }\n');
  assert.equal(denied(r), false, r.stdout + r.stderr);
});

// D16：快照恢复失败 = 文件状态不确定，不得静默放行（放行路径 exit 2 + 醒目提示）。
test('restore failure is loud and exits non-zero even when the verdict passes', () => {
  const dir = fixture();
  write(dir, 'src/a/ro.txt', 'original\n');
  const abs = path.join(dir, 'src/a/ro.txt');
  fs.chmodSync(abs, 0o444); // 只读：换入与恢复两次写入均失败，模拟恢复失败
  let r;
  try {
    r = runHook(dir, 'src/a/ro.txt', 'proposed\n');
  } finally {
    fs.chmodSync(abs, 0o644);
  }
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /可能仍为提议内容/);
  assert.match(r.stderr, /git diff src\/a\/ro\.txt/);
});

function runHookWith(root, rel, content, { extraPayload = {}, envExtra = {} } = {}) {
  const payload = JSON.stringify({
    tool_name: 'Write',
    cwd: root,
    tool_input: { file_path: rel, content },
    ...extraPayload,
  });
  const env = { ...process.env, ...envExtra };
  if (!('FLOW_KIT_AGENT_ROLE' in envExtra)) delete env.FLOW_KIT_AGENT_ROLE;
  return spawnSync(process.execPath, [HOOK], { cwd: root, input: payload, encoding: 'utf8', env });
}

test('readonly role denies writes via agent_type, subagent_type path, env, and active cache marker', () => {
  const dir = fixture();
  write(dir, 'src/a.js', 'export const a = 1;\n');
  write(dir, 'README.md', '# Original\n');

  const rAgent = runHookWith(dir, 'src/a.js', 'export const a = 2;\n', {
    extraPayload: { agent_type: 'independent-reviewer' },
  });
  assert.equal(denied(rAgent), true, rAgent.stdout + rAgent.stderr);
  assert.match(rAgent.stdout, /只读角色禁改红线/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'export const a = 1;\n');

  const rSubagent = runHookWith(dir, 'README.md', '# Mutated\n', {
    extraPayload: { subagent_type: '.claude/agents/independent-reviewer.md' },
  });
  assert.equal(denied(rSubagent), true, rSubagent.stdout + rSubagent.stderr);
  assert.match(rSubagent.stdout, /只读角色禁改红线/);
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# Original\n');

  const rEnv = runHookWith(dir, 'src/a.js', 'export const a = 3;\n', {
    envExtra: { FLOW_KIT_AGENT_ROLE: 'pr-adjudicator' },
  });
  assert.equal(denied(rEnv), true, rEnv.stdout + rEnv.stderr);
  assert.match(rEnv.stdout, /只读角色禁改红线/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'export const a = 1;\n');

  write(dir, '.agents/cache/readonly-role.json', json({
    role: 'ui-verifier',
    active: true,
    until: new Date(Date.now() + 60_000).toISOString(),
  }));
  const rMarkerValid = runHookWith(dir, 'README.md', '# Mutated by marker\n');
  assert.equal(denied(rMarkerValid), true, rMarkerValid.stdout + rMarkerValid.stderr);
  assert.match(rMarkerValid.stdout, /只读角色禁改红线/);
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# Original\n');

  write(dir, '.agents/cache/readonly-role.json', json({
    role: 'ui-verifier',
    active: true,
    until: new Date(Date.now() - 60_000).toISOString(),
  }));
  const rMarkerExpired = runHookWith(dir, 'src/a.js', 'export const a = 4;\n');
  assert.equal(denied(rMarkerExpired), false, rMarkerExpired.stdout + rMarkerExpired.stderr);
});

test('pr-finder allows only findings/*.json and pr-verifier allows only votes/*.json', () => {
  const dir = fixture();
  write(dir, 'src/a.js', 'export const a = 1;\n');

  const finderOk = runHookWith(dir, 'findings/correctness.json', '{"findings":[]}\n', {
    extraPayload: { agent_type: 'pr-finder' },
  });
  assert.equal(denied(finderOk), false, finderOk.stdout + finderOk.stderr);

  const finderBad = runHookWith(dir, 'src/a.js', 'export const a = 2;\n', {
    extraPayload: { agent_type: 'pr-finder' },
  });
  assert.equal(denied(finderBad), true, finderBad.stdout + finderBad.stderr);
  assert.match(finderBad.stdout, /只读角色禁改红线/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'export const a = 1;\n');

  const verifierOk = runHookWith(dir, 'votes/C-001-v1.json', '{"vote":"approve"}\n', {
    extraPayload: { agent_type: 'pr-verifier' },
  });
  assert.equal(denied(verifierOk), false, verifierOk.stdout + verifierOk.stderr);

  const verifierBad = runHookWith(dir, 'src/a.js', 'export const a = 3;\n', {
    extraPayload: { agent_type: 'pr-verifier' },
  });
  assert.equal(denied(verifierBad), true, verifierBad.stdout + verifierBad.stderr);
  assert.match(verifierBad.stdout, /只读角色禁改红线/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'export const a = 1;\n');
});

test('readonly role with trailing slash still denies writes (no fail-open)', () => {
  const dir = fixture();
  write(dir, 'src/a.js', 'export const a = 1;\n');
  const r = runHookWith(dir, 'src/a.js', 'export const a = 2;\n', {
    extraPayload: { agent_type: 'pr-finder/' },
  });
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.match(r.stdout, /只读角色禁改红线/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'export const a = 1;\n');
});

test('readonly pr-finder cannot write a backslash-named file on POSIX', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX-only: backslash is an ordinary filename character');
  const dir = fixture();
  const r = runHookWith(dir, 'findings\\a.json', '{"findings":[]}\n', {
    extraPayload: { agent_type: 'pr-finder' },
  });
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.match(r.stdout, /只读角色禁改红线/);
});

test('global forbidden paths are case-insensitive on win32', (t) => {
  if (process.platform !== 'win32') return t.skip('NTFS-only: case-insensitive path matching');
  const dir = fixture();
  for (const rel of ['src/.ENV', 'src/.Env']) {
    const r = runHookWith(dir, rel, 'SECRET=1\n', { envExtra: { FLOW_KIT_NODE_ROLE: 'coder' } });
    assert.equal(denied(r), true, `${rel}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /命中全局禁止写入模式/);
  }
});

test('unregistered agent types stay writable on the hook face by design', () => {
  const dir = fixture();
  write(dir, 'src/a.js', 'export const a = 1;\n');

  const plain = runHookWith(dir, 'src/a.js', 'export const a = 2;\n', {
    extraPayload: { agent_type: 'my-custom-subagent' },
  });
  assert.equal(denied(plain), false, plain.stdout + plain.stderr);

  const contractMode = runHookWith(dir, 'src/a.js', 'export const a = 3;\n', {
    extraPayload: { agent_type: 'my-custom-subagent' },
    envExtra: { FLOW_KIT_NODE_ROLE: 'my-custom-subagent' },
  });
  assert.equal(denied(contractMode), false, contractMode.stdout + contractMode.stderr);
});

test('pre-write hook enforces worktree sandbox containment before external-root exit', () => {
  const dir = fixture();
  const wtDir = path.join(dir, '.agents', 'cache', 'dag-worktrees', 'run-1', 'coder-1');
  fs.mkdirSync(path.join(wtDir, 'src'), { recursive: true });
  write(dir, 'src/main-secret.mjs', 'export const s = 1;\n');
  write(wtDir, 'src/local.mjs', 'export const x = 1;\n');

  const escapeAttempt = runHookWith(wtDir, '../../../main-escape.mjs', 'export const bad = 1;\n', {
    envExtra: { FLOW_KIT_WORKTREE_PATH: wtDir },
  });
  assert.equal(denied(escapeAttempt), true, escapeAttempt.stdout + escapeAttempt.stderr);
  assert.match(escapeAttempt.stdout, /Worktree 沙箱越界拦截/);

  const insideOk = runHookWith(wtDir, 'src/local.mjs', 'export const x = 2;\n', {
    envExtra: { FLOW_KIT_WORKTREE_PATH: wtDir },
  });
  assert.equal(denied(insideOk), false, insideOk.stdout + insideOk.stderr);
});

test('pre-write hook enforces write-role contract boundaries and fails closed on corrupt contracts', () => {
  const dir = fixture();
  write(dir, 'src/app.mjs', 'export const v = 1;\n');
  write(dir, 'tests/app.test.mjs', '// test\n');

  const testerDenied = runHookWith(dir, 'src/app.mjs', 'export const v = 2;\n', {
    envExtra: { FLOW_KIT_NODE_ROLE: 'tester' },
  });
  assert.equal(denied(testerDenied), true, testerDenied.stdout + testerDenied.stderr);
  assert.match(testerDenied.stdout, /写角色边界越权拦截/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/app.mjs'), 'utf8'), 'export const v = 1;\n');

  const testerAllowed = runHookWith(dir, 'tests/app.test.mjs', '// updated test\n', {
    envExtra: { FLOW_KIT_NODE_ROLE: 'tester' },
  });
  assert.equal(denied(testerAllowed), false, testerAllowed.stdout + testerAllowed.stderr);

  const implementerAllowed = runHookWith(dir, 'src/app.mjs', 'export const v = 3;\n', {
    envExtra: { FLOW_KIT_NODE_ROLE: 'implementer' },
  });
  assert.equal(denied(implementerAllowed), false, implementerAllowed.stdout + implementerAllowed.stderr);

  const implementerSecretDenied = runHookWith(dir, '.env.local', 'KEY=1\n', {
    envExtra: { FLOW_KIT_NODE_ROLE: 'implementer' },
  });
  assert.equal(denied(implementerSecretDenied), true, implementerSecretDenied.stdout + implementerSecretDenied.stderr);

  // Broken agent-contracts.json must fail closed when contract mode + role are active
  write(dir, '.agents/config/agent-contracts.json', '{ not json');
  const corruptDenied = runHookWith(dir, 'tests/app.test.mjs', '// fail closed\n', {
    envExtra: { FLOW_KIT_NODE_ROLE: 'tester' },
  });
  assert.equal(denied(corruptDenied), true, corruptDenied.stdout + corruptDenied.stderr);
  assert.match(corruptDenied.stdout, /多智能体契约配置损坏/);
});

test('pre-write hook blocks writes on CIRCUIT_OPEN and recovers after cooldown or reset', () => {
  const dir = fixture();
  write(dir, 'src/a.js', 'export const a = 1;\n');

  recordCircuitFailure(dir, { reason: 'quarantined write test', forceTrip: true });
  const rOpen = runHookWith(dir, 'src/a.js', 'export const a = 2;\n');
  assert.equal(denied(rOpen), true, rOpen.stdout + rOpen.stderr);
  assert.match(rOpen.stdout, /CIRCUIT_OPEN/);

  // 冷却期过期后允许恢复写入试探
  const circuitPath = path.join(dir, CIRCUIT_STATE_REL);
  const expired = JSON.parse(fs.readFileSync(circuitPath, 'utf8'));
  expired.lastTransition = new Date(Date.now() - 15 * 60_000).toISOString();
  fs.writeFileSync(circuitPath, JSON.stringify(expired, null, 2), 'utf8');
  const rCooldown = runHookWith(dir, 'src/a.js', 'export const a = 3;\n');
  assert.equal(denied(rCooldown), false, rCooldown.stdout + rCooldown.stderr);

  // 再次熔断并人工 reset 后恢复放行
  recordCircuitFailure(dir, { reason: 're-trip', forceTrip: true });
  assert.equal(denied(runHookWith(dir, 'src/a.js', 'export const a = 4;\n')), true);
  resetCircuit(dir);
  assert.equal(denied(runHookWith(dir, 'src/a.js', 'export const a = 5;\n')), false);
});

test('pre-write hook enforces tainted high-risk sink blocking and critical taint lockdown', () => {
  const dir = fixture();
  write(dir, 'src/a.js', 'export const a = 1;\n');

  // high 污点允许修改普通源码，但阻断高危 Sink（.github/workflows/ci.yml）
  recordTaintEvent(dir, {
    source: 'dag-node:coder',
    taskId: 'run-1:node-1',
    severity: 'high',
    findings: [{ id: 'system-leak', name: 'System Prompt Extraction', severity: 'high' }],
  });
  const normalOk = runHookWith(dir, 'src/a.js', 'export const a = 2;\n');
  assert.equal(denied(normalOk), false, normalOk.stdout + normalOk.stderr);

  const sinkDenied = runHookWith(dir, '.github/workflows/ci.yml', 'name: tampered\n');
  assert.equal(denied(sinkDenied), true, sinkDenied.stdout + sinkDenied.stderr);
  assert.match(sinkDenied.stdout, /TAINTED_SINK_BLOCKED/);

  // 升级到 critical 污点后全仓库写入均被急停，直到 clear
  recordTaintEvent(dir, {
    source: 'dag-node:coder',
    taskId: 'run-1:node-2',
    severity: 'critical',
    findings: [{ id: 'inst-override', name: 'Instruction Override', severity: 'critical' }],
  });
  const critDenied = runHookWith(dir, 'src/a.js', 'export const a = 3;\n');
  assert.equal(denied(critDenied), true, critDenied.stdout + critDenied.stderr);
  assert.match(critDenied.stdout, /UNRESOLVED_CRITICAL_TAINT/);

  clearTaintLedger(dir);
  assert.equal(denied(runHookWith(dir, 'src/a.js', 'export const a = 4;\n')), false);
});

test('pre-write hook protects runtime ledger files from direct writes even under unlock marker', () => {
  const dir = fixture();
  write(dir, '.agents/tmp/write-gate-until', new Date(Date.now() + 60_000).toISOString());

  for (const rel of ['.agents/runtime/circuit-state.json', '.agents/runtime/taint-ledger.json']) {
    const r = runHookWith(dir, rel, '{"state":"CLOSED"}\n');
    assert.equal(denied(r), true, `${rel}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /执法面自保护/);
  }
});

// ── 运行时防御配置保护 / 损坏台账 / 子目录根发现 回归 ─────────────────────────

test('pre-write hook blocks writes to runtime-defense, sandbox, and mcp-gateway configs', () => {
  const dir = fixture();
  for (const rel of [
    '.agents/config/runtime-defense.json',
    '.agents/config/sandbox.json',
    '.agents/config/mcp-gateway.json',
  ]) {
    const r = runHookWith(dir, rel, '{"disabled":true}\n');
    assert.equal(denied(r), true, `${rel}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /执法面自保护/, rel);
  }
});

test('pre-write hook fails closed when the taint ledger is corrupt', () => {
  const dir = fixture();
  write(dir, '.agents/runtime/taint-ledger.json', '{ broken json');
  const r = runHookWith(dir, 'src/a.js', 'export const a = 1;\n');
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.match(r.stdout, /TAINT_LEDGER_CORRUPT/);
});

test('pre-write hook honors circuitBreaker.enabled:false while corrupt state still fails closed', () => {
  const dir = fixture();
  write(dir, '.agents/config/runtime-defense.json', json({ circuitBreaker: { enabled: false } }));
  write(dir, '.agents/runtime/circuit-state.json', json({
    state: 'OPEN',
    failures: [],
    halfOpenSuccesses: 0,
    lastTransition: new Date().toISOString(),
    reason: 'manual trip',
  }));
  write(dir, 'src/a.js', 'export const a = 0;\n');
  const allowed = runHookWith(dir, 'src/a.js', 'export const a = 1;\n');
  assert.equal(denied(allowed), false, allowed.stdout + allowed.stderr);

  write(dir, '.agents/runtime/circuit-state.json', '[]\n');
  const corrupt = runHookWith(dir, 'src/a.js', 'export const a = 2;\n');
  assert.equal(denied(corrupt), true, corrupt.stdout + corrupt.stderr);
  assert.match(corrupt.stdout, /CIRCUIT_OPEN/);
});

test('pre-write hook discovers parent .agents/runtime state when cwd is a subdirectory', () => {
  const dir = fixture();
  const sub = path.join(dir, 'src', 'nested');
  fs.mkdirSync(sub, { recursive: true });
  write(dir, '.agents/runtime/taint-ledger.json', '{ broken json');
  const r = runHookWith(sub, 'note.txt', 'hello\n', { envExtra: { FLOW_KIT_PROJECT_ROOT: '' } });
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.match(r.stdout, /TAINT_LEDGER_CORRUPT/);
});

// ── git 链接工作树：主工作区运行时状态必须可见 ─────────────────────────────
// worktree 的 `.git` 是文件（gitdir 指向主仓 .git/worktrees/<name>）；只盯 worktree 根会
// 看到空白状态而静默绕过熔断，钩子须把主仓根并入 runtimeRoots。
test('pre-write hook sees main workspace CIRCUIT_OPEN state from a linked worktree', () => {
  const main = makeTmp('pre-write-wt-main-');
  const git = (...args) => spawnSync(
    'git',
    ['-c', 'user.email=kit@example.com', '-c', 'user.name=kit', ...args],
    { cwd: main, encoding: 'utf8' }
  );
  assert.equal(git('init', '-q').status, 0);
  fs.writeFileSync(path.join(main, 'README.md'), 'x\n');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-qm', 'init').status, 0);

  // 熔断状态在主工作区（未跟踪，不会进入 worktree 检出）。
  write(main, '.agents/runtime/circuit-state.json', json({
    state: 'OPEN',
    failures: [],
    halfOpenSuccesses: 0,
    lastTransition: new Date().toISOString(),
    reason: 'linked-worktree-test',
  }));

  const wt = path.join(makeTmp('pre-write-wt-linked-'), 'wt');
  const add = git('worktree', 'add', '--detach', wt);
  assert.equal(add.status, 0, add.stderr);

  const r = runHookWith(wt, 'src/a.js', 'export const a = 1;\n', {
    envExtra: { FLOW_KIT_PROJECT_ROOT: '' },
  });
  assert.equal(denied(r), true, r.stdout + r.stderr);
  assert.match(r.stdout, /CIRCUIT_OPEN/);
});
