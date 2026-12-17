import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRuntimeHook, resolveRuntimeRoot, resolveRuntimeScript, runtimeEnv } from '../src/commands/runtime-helpers.mjs';
import { stripComments } from '../src/install/arch-guard.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

test('runtime helpers stay single-source: consumers import, never re-implement', () => {
  const commandsDir = path.join(KIT, 'src', 'commands');
  const forbidden = /\b(?:function\s+(?:resolveRuntimeRoot|resolveRuntimeScript|resolveRuntimeHook|runtimeEnv|runChild)\b|(?:const|let)\s+(?:RUNTIME_SCRIPTS|RUNTIME_HOOKS)\s*=)/;
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(abs);
    return entry.isFile() && entry.name.endsWith('.mjs') ? [abs] : [];
  });
  for (const file of walk(commandsDir)) {
    if (path.basename(file) === 'runtime-helpers.mjs') continue;
    const code = stripComments(fs.readFileSync(file, 'utf8'), '.mjs');
    assert.doesNotMatch(
      code,
      forbidden,
      `${path.relative(KIT, file)}: 禁止复制运行时解析实现，请扩展 src/commands/runtime-helpers.mjs 的导出`,
    );
  }
  for (const rel of ['hook.mjs', 'runtime.mjs', 'evolution.mjs']) {
    const code = stripComments(fs.readFileSync(path.join(commandsDir, rel), 'utf8'), '.mjs');
    assert.match(code, /from '\.\/runtime-helpers\.mjs'/, `${rel}: 运行时解析必须经 runtime-helpers.mjs`);
  }
});

function tmpRepo() {
  const dir = makeTmp('flow-kit-runtime-');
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

test('runtime root walks up to the nearest .agents project', () => {
  const dir = tmpRepo();
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  const nested = path.join(dir, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(resolveRuntimeRoot({ cwd: nested, env: {} }), dir);
  assert.equal(resolveRuntimeRoot({ root: dir, env: {} }), dir);
  assert.throws(
    () => resolveRuntimeRoot({ root: path.join(dir, 'missing'), env: {} }),
    (error) => error.code === 'TARGET_MISSING',
  );
});

test('runtimeEnv injects the runtime paths shared by dispatch and hook test', () => {
  const env = runtimeEnv('/tmp/flow-kit-project');
  assert.equal(env.FLOW_KIT_PROJECT_ROOT, '/tmp/flow-kit-project');
  assert.match(env.FLOW_KIT_RUNTIME_ROOT, /[\\/]\.agents$/);
  assert.match(env.FLOW_KIT_RUNTIME_SCRIPTS, /[\\/]scripts$/);
  assert.match(env.FLOW_KIT_RUNTIME_HOOKS, /[\\/]hooks$/);
});

test('runtime script resolution rejects traversal and unknown names', () => {
  assert.match(resolveRuntimeScript('check-loop'), /check-loop\.mjs$/);
  assert.match(resolveRuntimeHook('pre-shell-check'), /pre-shell-check\.cjs$/);
  assert.throws(() => resolveRuntimeScript('../package'), (error) => error.code === 'UNKNOWN_SCRIPT');
  assert.throws(() => resolveRuntimeScript('no-such-script'), (error) => error.code === 'UNKNOWN_SCRIPT');
  assert.throws(() => resolveRuntimeHook('no-such-hook'), (error) => error.code === 'UNKNOWN_HOOK');
});

test('run and hook --list expose package runtime entries', () => {
  const run = cli(KIT, ['run', '--list']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^check-loop$/m);
  assert.match(run.stdout, /^gen-engine-map$/m);

  const hook = cli(KIT, ['hook', '--list']);
  assert.equal(hook.status, 0, hook.stderr);
  assert.match(hook.stdout, /^pre-write-check$/m);
  assert.match(hook.stdout, /^pre-shell-check$/m);
});

test('run executes from the package against the project root found from cwd', () => {
  const dir = installTarget();
  const nested = path.join(dir, 'nested', 'deeper');
  fs.mkdirSync(nested, { recursive: true });

  const r = cli(nested, ['run', 'gen-engine-map']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(dir, '.agents', 'notes', 'engine-map.md')), true);
  // 不得在包目录里生成项目工件。
  assert.equal(fs.existsSync(path.join(KIT, '.agents', 'notes', 'engine-map.md')), false);
});

test('hook dispatch reads the project gates and honors stdin', () => {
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
});

test('unknown or missing runtime entries fail with usage exit code', () => {
  assert.equal(cli(KIT, ['run']).status, 2);
  assert.equal(cli(KIT, ['run', 'no-such-script']).status, 2);
  assert.equal(cli(KIT, ['hook', 'no-such-hook']).status, 2);
  const bad = cli(KIT, ['run', 'no-such-script']);
  assert.match(bad.stderr, /unknown runtime script/);
});

test('git hooks dispatch hook implementations through `flow-kit hook`', () => {
  // R5-1b 后 `run` 只解析 scripts/；hook 实现只能走 `hook`。commit-msg 曾用 `run`
  // 调 check-confirm-order，导致所有触碰产品面的提交被 unknown runtime script 拦死。
  const hookNames = new Set(fs.readdirSync(path.join(KIT, 'templates', 'engine', '.agents', 'hooks'))
    .filter((f) => /\.(mjs|cjs)$/.test(f))
    .map((f) => f.replace(/\.(mjs|cjs)$/, '')));
  const gitDir = path.join(KIT, 'templates', 'git', '.githooks');
  for (const f of fs.readdirSync(gitDir)) {
    const text = fs.readFileSync(path.join(gitDir, f), 'utf8');
    const verbs = new Map();
    for (const m of text.matchAll(/const (\w+) = \([^)]*\) => (?:spawnSync\('flow-kit', \[|flowKit\(\[)'(\w+)'/g)) {
      verbs.set(m[1], m[2]);
    }
    for (const m of text.matchAll(/\b(\w+)\('([a-z][\w-]+)'/g)) {
      const [call, fn, name] = m;
      if (!verbs.has(fn) || !hookNames.has(name)) continue;
      assert.equal(verbs.get(fn), 'hook', `${f}: ${call} 调了 hooks/ 下的实现，必须经 flow-kit hook`);
    }
  }
});

test('flag-first run/hook dispatch still reaches the runtime path', () => {
  // 修复前 argv[0] 是旗标 → 早期分派失明 → switch default 误报 unknown command（exit 2）。
  const enLocale = JSON.parse(fs.readFileSync(path.join(KIT, 'locales', 'en', 'installer.json'), 'utf8'));
  const enHeader = enLocale['hook.listHeaderAdapters'];

  const hook = cli(KIT, ['--lang', 'en', 'hook', 'list']);
  assert.equal(hook.status, 0, hook.stderr);
  assert.doesNotMatch(hook.stderr, /unknown command/);
  assert.match(hook.stdout, /check-confirm-order/);
  assert.ok(hook.stdout.includes(enHeader), `stdout 应含 en 表头（证明 --lang 经转发生效）: ${enHeader}`);

  const run = cli(KIT, ['--lang', 'en', 'run', '--list']);
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /unknown command/);
  assert.ok(run.stdout.length > 0);
});

test('leading value flags are skipped without swallowing the command word', () => {
  const dir = tmpRepo();
  const r = cli(dir, ['--root', dir, 'hook', 'list']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /unknown command/);
});

test('leading --v / --help / --h stay entry-level short-circuits', () => {
  const version = cli(KIT, ['--v', 'hook', 'list']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);

  const help = cli(KIT, ['--help', 'hook', 'list']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /flow-kit install/);

  // 09fd7be 回归：--h 是 flag('h') 认可的 help 别名，扫描器若只把它当可跳过布尔旗标，
  // 会转发给 runtime 解析器 → unknown option（该提交上 exit 2；回归前与 --help 同为 exit 0）。
  const hAlias = cli(KIT, ['--h', 'hook', 'list']);
  assert.equal(hAlias.status, 0, hAlias.stderr);
  assert.match(hAlias.stdout, /flow-kit install/);
});
