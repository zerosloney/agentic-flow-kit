// 进程内单元测试：覆盖 8 个此前没有被测试直接 import 的底层 src/ 模块。
// 只依赖 Node 内置模块；所有落盘都在 os.tmpdir() 的临时目录内并即时清理。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeTmp } from './helpers/tmp.mjs';

import {
  readInstalledAt,
  planInputsFromManifest,
  varsInputsFromManifest,
} from '../src/commands/replay.mjs';
import {
  MCP_PROJECT_REL,
  readMcpServers,
  containerKey,
  compileServer,
  mergeMcpInto,
  stripMcpFromRoot,
  mergeMcpFile,
  mcpPolicyFail,
} from '../src/install/mcp.mjs';
import { resolveInside } from '../src/install/path-guard.mjs';
import { readToolPolicy, toolAllowed } from '../src/install/tool-policy.mjs';
import {
  HOOKS_PATH,
  JSONL_UNION_DRIVER,
  isGitRepo,
  getConfig,
  setConfig,
  readLocalHooksPath,
  setLocalHooksPath,
  unsetLocalHooksPath,
  configureGit,
  doctorGit,
} from '../src/git/config.mjs';
import { adaptLegacy } from '../src/rules/adapters.mjs';
import {
  DESCRIPTION_BUDGET,
  BODY_BUDGET_LINES,
  readEvalTaskIds,
  lintSkillDir,
  lintSkills,
} from '../src/skills/lint.mjs';
import {
  classifySkillSource,
  skillNameOf,
  resolveSkillSource,
  copySkillDir,
} from '../src/skills/source.mjs';
import { hashSkillDir, readLock, writeLock } from '../src/skills/lock.mjs';

// ---- 临时目录与写文件helpers ----

function mkTmp(prefix = 'flow-kit-core-unit-') {
  return makeTmp(prefix);
}

function withTmp(fn, prefix) {
  const dir = mkTmp(prefix);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

function findRule(rules, id) {
  return rules.find((r) => r.id === id);
}

function rulesError(re) {
  return (err) => err.code === 'RULES_CONFIG' && re.test(err.message);
}

// ---- src/commands/replay.mjs ----

describe('commands/replay', () => {
  test('readInstalledAt reads engine.json createdAt, null otherwise', () => {
    withTmp((dir) => {
      assert.equal(readInstalledAt(dir), null);
      write(dir, '.agents/config/engine.json', JSON.stringify({ createdAt: '2025-01-02T03:04:05.000Z' }));
      assert.equal(readInstalledAt(dir), '2025-01-02T03:04:05.000Z');
      write(dir, '.agents/config/engine.json', JSON.stringify({ createdAt: '' }));
      assert.equal(readInstalledAt(dir), null, '空 createdAt 视为缺失');
      write(dir, '.agents/config/engine.json', '{}');
      assert.equal(readInstalledAt(dir), null);
      write(dir, '.agents/config/engine.json', '{not json');
      assert.equal(readInstalledAt(dir), null, '损坏文件不抛错');
    });
  });

  test('planInputsFromManifest fills defaults for an empty manifest', () => {
    withTmp((dir) => {
      const target = path.join(dir, 'my-project');
      const inputs = planInputsFromManifest({ target, manifest: {}, hosts: ['claude'], lang: 'zh-CN' });
      assert.deepEqual(inputs, {
        target,
        hosts: ['claude'],
        lang: 'zh-CN',
        stack: 'empty',
        stacks: null,
        projectName: 'my-project',
        categories: null,
        models: null,
        tier: 'standard',
        packs: [],
        hardened: false,
        mcp: true,
        guardMcp: null,
        guardStrict: false,
        surfaces: [],
        managedPermissions: {},
        devcontainer: true,
        ci: null,
        scaffold: 'full',
      });
    });
  });

  test('planInputsFromManifest replays every stored option', () => {
    withTmp((dir) => {
      const target = path.join(dir, 'ignored-basename');
      const manifest = {
        stack: 'node',
        stacks: ['api', 'web'],
        projectName: 'custom-name',
        tier: 'hardened',
        hardened: 1,
        mcp: false,
        guardMcp: { role: 'reviewer' },
        guardStrict: false,
        surfaces: ['web'],
        managedPermissions: { 'tool.x': true },
        devcontainer: false,
        ci: { provider: 'github' },
        scaffold: 'minimal',
      };
      const inputs = planInputsFromManifest({
        target,
        manifest,
        hosts: ['claude', 'codex'],
        lang: 'en',
        models: { fast: 'm1' },
        categories: { core: true },
      });
      assert.equal(inputs.projectName, 'custom-name');
      assert.equal(inputs.stack, 'node');
      assert.deepEqual(inputs.stacks, ['api', 'web']);
      assert.equal(inputs.tier, 'hardened');
      assert.equal(inputs.hardened, true);
      assert.equal(inputs.mcp, false);
      assert.deepEqual(inputs.guardMcp, { role: 'reviewer' });
      assert.equal(inputs.guardStrict, false);
      assert.deepEqual(inputs.surfaces, ['web']);
      assert.deepEqual(inputs.managedPermissions, { 'tool.x': true });
      assert.equal(inputs.devcontainer, false);
      assert.deepEqual(inputs.ci, { provider: 'github' });
      assert.equal(inputs.scaffold, 'minimal');
      assert.deepEqual(inputs.models, { fast: 'm1' });
      assert.deepEqual(inputs.categories, { core: true });
    });
  });

  test('varsInputsFromManifest replays installedAt precedence and ports/product', () => {
    withTmp((dir) => {
      const target = path.join(dir, 'proj');
      // 无 engine.json、无 manifest.installedAt → 空字符串
      assert.equal(
        varsInputsFromManifest({ target, manifest: {}, hosts: ['claude'], lang: 'zh-CN', kitVersion: '1.0.0' }).installedAt,
        '',
      );
      // manifest.installedAt 兜底
      assert.equal(
        varsInputsFromManifest({ target, manifest: { installedAt: 'manifest-ts' }, hosts: [], lang: 'en', kitVersion: '1.0.0' })
          .installedAt,
        'manifest-ts',
      );
      // engine.json 的 createdAt 优先于 manifest.installedAt
      write(target, '.agents/config/engine.json', JSON.stringify({ createdAt: 'engine-ts' }));
      const vars = varsInputsFromManifest({
        target,
        manifest: { installedAt: 'manifest-ts', ports: { web: 3000 }, product: 'web-app', trackHosts: true },
        hosts: ['claude'],
        lang: 'zh-CN',
        kitVersion: '2.0.0',
      });
      assert.equal(vars.installedAt, 'engine-ts');
      assert.equal(vars.projectName, 'proj');
      assert.equal(vars.stack, 'empty');
      assert.equal(vars.stacks, null);
      assert.equal(vars.language, 'zh-CN');
      assert.equal(vars.kitVersion, '2.0.0');
      assert.equal(vars.trackHosts, true);
      assert.deepEqual(vars.ports, { web: 3000 });
      assert.equal(vars.product, 'web-app');
      // trackHosts 只认显式 true
      assert.equal(
        varsInputsFromManifest({ target, manifest: { trackHosts: 'yes' }, hosts: [], lang: 'en', kitVersion: '1' }).trackHosts,
        false,
      );
    });
  });
});

// ---- src/install/mcp.mjs ----

describe('install/mcp', () => {
  test('containerKey maps host formats and rejects unknown ones', () => {
    assert.equal(containerKey('opencode'), 'mcp');
    assert.equal(containerKey('claude'), 'mcpServers');
    assert.throws(
      () => containerKey('codex'),
      (e) => e.code === 'MCP_CONFIG' && /unknown host MCP format: codex/.test(e.message),
    );
  });

  test('mcpPolicyFail throws MCP_CONFIG', () => {
    assert.throws(
      () => mcpPolicyFail('oops'),
      (e) => e.code === 'MCP_CONFIG' && e.message === 'invalid MCP tool policy declaration: oops',
    );
  });

  test('readMcpServers falls back to kit template and prefers project file', () => {
    withTmp((dir) => {
      const templateServers = readMcpServers(dir);
      assert.ok(Object.prototype.hasOwnProperty.call(templateServers, 'flow-kit-wiki'));
      assert.equal(templateServers['flow-kit-wiki'].command, 'flow-kit');
      write(dir, MCP_PROJECT_REL, JSON.stringify({ servers: { mine: { command: 'x' } } }));
      assert.deepEqual(readMcpServers(dir), { mine: { command: 'x' } });
    });
  });

  test('readMcpServers fails loud on broken project declarations', () => {
    withTmp((dir) => {
      write(dir, MCP_PROJECT_REL, '{not json');
      assert.throws(
        () => readMcpServers(dir),
        (e) => e.code === 'MCP_CONFIG' && /invalid MCP server declaration: .*servers\.json: /.test(e.message),
      );
      write(dir, MCP_PROJECT_REL, JSON.stringify({ servers: [] }));
      assert.throws(
        () => readMcpServers(dir),
        (e) => e.code === 'MCP_CONFIG' && /`servers` must be an object/.test(e.message),
      );
    });
  });

  test('compileServer builds opencode remote/local declarations', () => {
    assert.deepEqual(
      compileServer('remote', { url: 'https://example.test/mcp', headers: { Authorization: 'x' } }, 'opencode'),
      { type: 'remote', url: 'https://example.test/mcp', enabled: true, headers: { Authorization: 'x' } },
    );
    assert.deepEqual(compileServer('remote', { url: 'https://example.test/mcp' }, 'opencode'), {
      type: 'remote',
      url: 'https://example.test/mcp',
      enabled: true,
    });
    assert.deepEqual(
      compileServer('local', { command: 'npx', args: ['-y', 'pkg'], env: { K: 'V' } }, 'opencode'),
      { type: 'local', command: ['npx', '-y', 'pkg'], enabled: true, environment: { K: 'V' } },
    );
    // 非数组 args → 空；非对象 env → 不注入
    assert.deepEqual(compileServer('local', { command: 'run', args: 'nope', env: 'nope' }, 'opencode'), {
      type: 'local',
      command: ['run'],
      enabled: true,
    });
    assert.throws(
      () => compileServer('bad', { foo: 1 }, 'opencode'),
      (e) => e.code === 'MCP_CONFIG' && /needs `command` or `url`/.test(e.message),
    );
    assert.throws(
      () => compileServer('bad', null, 'opencode'),
      (e) => e.code === 'MCP_CONFIG' && /must be an object/.test(e.message),
    );
  });

  test('compileServer builds claude remote/local declarations', () => {
    assert.deepEqual(compileServer('r', { url: 'https://example.test/sse' }, 'claude'), {
      type: 'http',
      url: 'https://example.test/sse',
    });
    assert.deepEqual(compileServer('r', { url: 'https://example.test/sse', type: 'sse' }, 'claude'), {
      type: 'sse',
      url: 'https://example.test/sse',
    });
    assert.deepEqual(
      compileServer('r', { url: 'https://example.test/r', headers: { A: '1' } }, 'claude'),
      { type: 'http', url: 'https://example.test/r', headers: { A: '1' } },
    );
    assert.deepEqual(
      compileServer('l', { command: 'node', args: ['a.mjs'], env: { X: '1' } }, 'claude'),
      { command: 'node', args: ['a.mjs'], env: { X: '1' } },
    );
    assert.deepEqual(compileServer('l', { command: 'node' }, 'claude'), { command: 'node' });
    assert.throws(
      () => compileServer('bad', {}, 'claude'),
      (e) => e.code === 'MCP_CONFIG' && /needs `command` or `url`/.test(e.message),
    );
  });

  test('mergeMcpInto only fills missing servers', () => {
    const root = {};
    const first = mergeMcpInto(root, { a: { command: 'x' }, b: { url: 'https://e.test' } }, 'claude');
    assert.deepEqual(first, { changed: true, names: ['a', 'b'] });
    assert.deepEqual(root, {
      mcpServers: {
        a: { command: 'x' },
        b: { type: 'http', url: 'https://e.test' },
      },
    });
    // 用户同名 server 不被覆盖；缺失的才补
    const second = mergeMcpInto(root, { a: { command: 'other' }, c: { command: 'y' } }, 'claude');
    assert.deepEqual(second, { changed: true, names: ['a', 'c'] });
    assert.deepEqual(root.mcpServers.a, { command: 'x' });
    assert.deepEqual(root.mcpServers.c, { command: 'y' });
    // 空声明不落键
    const emptyRoot = {};
    assert.deepEqual(mergeMcpInto(emptyRoot, undefined, 'opencode'), { changed: false, names: [] });
    assert.deepEqual(emptyRoot, {});
    // 非对象容器 = 用户内容形态异常：fail-closed，不覆盖用户内容（I2 契约）
    assert.throws(
      () => mergeMcpInto({ mcpServers: 'nope' }, { s: { command: 'z' } }, 'claude'),
      (e) => e.code === 'CONFIG_CONTAINER_SHAPE',
    );
    assert.throws(
      () => mergeMcpInto({}, {}, 'unknown'),
      (e) => e.code === 'MCP_CONFIG' && /unknown host MCP format/.test(e.message),
    );
  });

  test('stripMcpFromRoot removes managed names and empty containers', () => {
    assert.deepEqual(stripMcpFromRoot({}, ['a'], 'unknown'), { changed: false, removed: [] });
    assert.deepEqual(stripMcpFromRoot({}, ['a'], 'claude'), { changed: false, removed: [] });
    const root = { mcpServers: { a: {}, b: {} }, other: 1 };
    assert.deepEqual(stripMcpFromRoot(root, ['a', 'missing'], 'claude'), { changed: true, removed: ['a'] });
    assert.deepEqual(root, { mcpServers: { b: {} }, other: 1 });
    assert.deepEqual(stripMcpFromRoot(root, ['b'], 'claude'), { changed: true, removed: ['b'] });
    assert.deepEqual(root, { other: 1 }, '容器清空后删除键');
    const empty = { mcp: {} };
    assert.deepEqual(stripMcpFromRoot(empty, [], 'opencode'), { changed: false, removed: [] });
    assert.deepEqual(empty, {}, '空容器即使未删条目也收敛为无键');
  });

  test('mergeMcpFile creates, merges and preserves content', () => {
    withTmp((dir) => {
      const abs = path.join(dir, 'mcp.json');
      // 文件不存在且无待写 server → 不产生文件
      assert.deepEqual(mergeMcpFile(abs, {}, 'claude'), { text: null, names: [] });
      // 文件不存在 + baseText：以模板为底稿合入
      const fromBase = mergeMcpFile(
        abs,
        { a: { command: 'x' } },
        'claude',
        JSON.stringify({ mcpServers: { keep: { command: 'k' } }, extra: true }),
      );
      assert.deepEqual(fromBase.names, ['a']);
      const parsedBase = JSON.parse(fromBase.text);
      assert.deepEqual(parsedBase.mcpServers.keep, { command: 'k' });
      assert.deepEqual(parsedBase.mcpServers.a, { command: 'x' });
      assert.equal(parsedBase.extra, true);
      // baseText 非法 JSON → 以空对象为底稿
      const badBase = mergeMcpFile(abs, { b: { command: 'y' } }, 'claude', '[not json');
      assert.deepEqual(Object.keys(JSON.parse(badBase.text).mcpServers), ['b']);
      // baseText 是数组（非对象）→ 以空对象为底稿
      const arrBase = mergeMcpFile(abs, { c: { command: 'z' } }, 'claude', '[]');
      assert.deepEqual(Object.keys(JSON.parse(arrBase.text).mcpServers), ['c']);
      // 现有文件损坏 → null（调用方跳过）
      fs.writeFileSync(abs, '{oops');
      assert.equal(mergeMcpFile(abs, { a: { command: 'x' } }, 'claude'), null);
      fs.writeFileSync(abs, '[]');
      assert.equal(mergeMcpFile(abs, { a: { command: 'x' } }, 'claude'), null);
      // 现有文件已是期望状态 → 原样返回
      const existing = `${JSON.stringify({ mcpServers: { a: { command: 'x' } } }, null, 2)}\n`;
      fs.writeFileSync(abs, existing);
      assert.deepEqual(mergeMcpFile(abs, { a: { command: 'x' } }, 'claude'), { text: existing, names: ['a'] });
      // 现有空文件 → 生成配置
      fs.writeFileSync(abs, '');
      const filled = mergeMcpFile(abs, { a: { command: 'x' } }, 'claude');
      assert.deepEqual(JSON.parse(filled.text), { mcpServers: { a: { command: 'x' } } });
      // 现有文件有其它键 / 用户 server → 保留
      fs.writeFileSync(abs, JSON.stringify({ custom: 1, mcpServers: { user: { command: 'u' } } }));
      const merged = mergeMcpFile(abs, { a: { command: 'x' } }, 'claude');
      const mergedParsed = JSON.parse(merged.text);
      assert.equal(mergedParsed.custom, 1);
      assert.deepEqual(mergedParsed.mcpServers.user, { command: 'u' });
      assert.deepEqual(mergedParsed.mcpServers.a, { command: 'x' });
    });
  });
});

// ---- src/install/path-guard.mjs ----

describe('install/path-guard', () => {
  test('resolveInside accepts paths inside the root', () => {
    const root = path.join(os.tmpdir(), 'flow-kit-path-guard');
    assert.equal(resolveInside(root, 'a/b.txt'), path.resolve(root, 'a/b.txt'));
    assert.equal(resolveInside(root, 'sub/../file.txt'), path.resolve(root, 'file.txt'));
    assert.equal(resolveInside(root, 'nested/deep.txt'), path.resolve(root, 'nested/deep.txt'));
    // 尾部分隔符的根目录同样按根处理
    assert.equal(resolveInside(`${root}${path.sep}`, 'a.txt'), path.resolve(root, 'a.txt'));
  });

  test('resolveInside rejects escapes and absolute paths', () => {
    const root = path.join(os.tmpdir(), 'flow-kit-path-guard');
    assert.equal(resolveInside(root, ''), null);
    assert.equal(resolveInside(root, null), null);
    assert.equal(resolveInside(root, 42), null);
    assert.equal(resolveInside(root, '../evil.txt'), null);
    assert.equal(resolveInside(root, 'a/../../evil.txt'), null);
    assert.equal(resolveInside(root, '..'), null);
    assert.equal(resolveInside(root, '.'), null);
    assert.equal(resolveInside(root, '/etc/passwd'), null);
    assert.equal(resolveInside(root, 'C:\\Windows\\system32\\x.dll'), null);
    assert.equal(resolveInside(root, '\\\\server\\share\\x.txt'), null);
  });
});

// ---- src/install/tool-policy.mjs ----

describe('install/tool-policy', () => {
  const writePolicy = (dir, value) => write(dir, MCP_PROJECT_REL, JSON.stringify(value));

  test('readToolPolicy falls back to the kit template policy', () => {
    withTmp((dir) => {
      const policy = readToolPolicy(dir);
      assert.equal(policy.mode, 'allow');
      assert.ok(policy.servers['flow-kit-wiki'] instanceof Set);
      assert.equal(policy.servers['flow-kit-wiki'].has('wiki_search'), true);
    });
  });

  test('readToolPolicy parses a valid declaration into Sets', () => {
    withTmp((dir) => {
      writePolicy(dir, { toolPolicy: { mode: 'allow', servers: { srv: ['a', 'b'] } } });
      const policy = readToolPolicy(dir);
      assert.deepEqual([...policy.servers.srv].sort(), ['a', 'b']);
      assert.equal(policy.mode, 'allow');
    });
  });

  test('readToolPolicy returns null when no policy is declared', () => {
    withTmp((dir) => {
      writePolicy(dir, { servers: {} });
      assert.equal(readToolPolicy(dir), null);
      writePolicy(dir, { toolPolicy: null });
      assert.equal(readToolPolicy(dir), null);
    });
  });

  test('readToolPolicy fails loud on malformed declarations', () => {
    const cases = [
      ['{broken', /: /],
      ['[]', /root must be an object/],
      ['null', /root must be an object/],
      [{ toolPolicy: true }, /`toolPolicy` must be an object/],
      [{ toolPolicy: { mode: 'deny', servers: {} } }, /`toolPolicy.mode` must be "allow"/],
      [{ toolPolicy: { mode: 'allow' } }, /`toolPolicy.servers` must be an object/],
      [{ toolPolicy: { mode: 'allow', servers: [] } }, /`toolPolicy.servers` must be an object/],
      [{ toolPolicy: { mode: 'allow', servers: { s: 'x' } } }, /`toolPolicy.servers.s` must be an array/],
      [{ toolPolicy: { mode: 'allow', servers: { s: ['ok', ''] } } }, /must contain non-empty tool names/],
      [{ toolPolicy: { mode: 'allow', servers: { s: [1] } } }, /must contain non-empty tool names/],
    ];
    for (const [payload, re] of cases) {
      withTmp((dir) => {
        write(dir, MCP_PROJECT_REL, typeof payload === 'string' ? payload : JSON.stringify(payload));
        assert.throws(
          () => readToolPolicy(dir),
          (e) => e.code === 'MCP_CONFIG' && re.test(e.message),
          `case ${JSON.stringify(payload)}`,
        );
      });
    }
  });

  test('toolAllowed defaults open and enforces declared allow-lists', () => {
    const policy = { mode: 'allow', servers: { srv: new Set(['read']) } };
    assert.equal(toolAllowed(null, 'srv', 'read'), true);
    assert.equal(toolAllowed(undefined, 'srv', 'read'), true);
    assert.equal(toolAllowed({}, 'srv', 'read'), true);
    assert.equal(toolAllowed(policy, 'other', 'read'), true);
    assert.equal(toolAllowed(policy, 'srv', 'read'), true);
    assert.equal(toolAllowed(policy, 'srv', 'write'), false);
  });
});

// ---- src/git/config.mjs ----

describe('git/config', () => {
  test('helpers work against a real temporary git repo', () => {
    const base = mkTmp('flow-kit-gitcfg-');
    const repo = path.join(base, 'repo');
    const plain = path.join(base, 'plain');
    fs.mkdirSync(repo);
    fs.mkdirSync(plain);
    // 隔离用户全局/系统配置，保证断言只看到本测试写入的值。
    const overrides = {
      GIT_CONFIG_GLOBAL: path.join(base, 'no-global-config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: base,
    };
    const saved = {};
    for (const [k, v] of Object.entries(overrides)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });

      assert.equal(isGitRepo(repo), true);
      assert.equal(isGitRepo(plain), false);

      assert.equal(getConfig(repo, 'core.hooksPath'), '');
      setConfig(repo, 'user.email', 'unit@example.invalid');
      assert.equal(getConfig(repo, 'user.email'), 'unit@example.invalid');

      assert.equal(readLocalHooksPath(repo), null);
      setLocalHooksPath(repo, '.githooks');
      assert.equal(readLocalHooksPath(repo), '.githooks');
      unsetLocalHooksPath(repo);
      assert.equal(readLocalHooksPath(repo), null);
      // 键不存在时再次 unset 属预期结果，不抛错
      unsetLocalHooksPath(repo);

      const before = doctorGit(repo);
      assert.deepEqual(before.map((c) => c.name), ['core.hooksPath', 'merge.ours.driver', 'merge.jsonl-union.driver']);
      assert.ok(before.every((c) => c.ok === false));
      assert.equal(before[0].detail, '未配置');
      assert.match(before[0].fix, /config core\.hooksPath \.githooks/);
      assert.match(before[1].fix, /config merge\.ours\.driver true/);
      assert.match(before[2].fix, /config merge\.jsonl-union\.driver/);

      configureGit(repo);
      assert.equal(getConfig(repo, 'core.hooksPath'), HOOKS_PATH);
      assert.equal(getConfig(repo, 'merge.ours.driver'), 'true');
      assert.equal(getConfig(repo, 'merge.jsonl-union.driver'), JSONL_UNION_DRIVER);
      const after = doctorGit(repo);
      assert.ok(after.every((c) => c.ok), JSON.stringify(after));

      assert.deepEqual(doctorGit(plain), [
        { ok: false, name: 'git repository', detail: '目标不是 git 仓库，无法配置/校验 git 门禁' },
      ]);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

// ---- src/rules/adapters.mjs ----

describe('rules/adapters', () => {
  test('adaptLegacy on an empty target projects no rules (notify guard unconfigured = SKIP)', () => {
    withTmp((dir) => {
      const empty = adaptLegacy(dir);
      assert.equal(empty.name, 'legacy');
      assert.deepEqual(empty.waivers, []);
      assert.deepEqual(empty.faces, {});
      assert.deepEqual(empty.unsupported, []);
      assert.deepEqual(empty.warnings, []);
      // notify 守卫未配置 = 与 check-notify-guard.mjs 同口径 SKIP；local-gates 无 testDb 段则无规则
      assert.deepEqual(empty.rules.map((r) => r.id), []);
      write(dir, '.agents/config/local-gates.json', JSON.stringify({ other: 1 }));
      assert.deepEqual(adaptLegacy(dir).rules.map((r) => r.id), []);
    });
  });

  test('adaptLegacy projects faces, local gates and configured notify guard', () => {
    withTmp((dir) => {
      write(dir, '.agents/config/project-faces.json', JSON.stringify({ ui: ['web'], code: ['src'], tests: 'nope' }));
      write(
        dir,
        '.agents/config/local-gates.json',
        JSON.stringify({ testDb: { env: 'TEST_DB', forbiddenDatabases: ['prod'] }, unrelated: true }),
      );
      const notifyConfig = {
        targets: ['web/src'],
        ext: ['.ts', '.vue'],
        pattern: 'message\\.(error|warning|warn|info)\\s*\\(',
        allowFiles: ['web/src/utils/notify.ts'],
      };
      write(dir, '.agents/hooks/notify-guard.json', JSON.stringify(notifyConfig));
      const res = adaptLegacy(dir);
      assert.deepEqual(res.faces, { ui: ['web'], code: ['src'], tests: [], data: [] });

      const local = findRule(res.rules, 'local.test-db-env');
      assert.equal(local.phase, 'local');
      assert.equal(local.scope, 'repo');
      assert.deepEqual(local.assert, { kind: 'env', args: { name: 'TEST_DB', forbiddenValues: ['prod'] } });
      assert.deepEqual(local.message, { zh: 'TEST_DB 必须已设置且不指向禁用库', en: 'TEST_DB 必须已设置且不指向禁用库' });

      // 配置存在 → 按配置投影，不随包内置技术栈默认
      const notify = findRule(res.rules, 'notify.message-guard');
      assert.equal(notify.face, 'ui');
      assert.deepEqual(notify.assert.args.targets, notifyConfig.targets);
      assert.deepEqual(notify.assert.args.ext, notifyConfig.ext);
      assert.equal(notify.assert.args.pattern, notifyConfig.pattern);
      assert.deepEqual(notify.assert.args.allow, notifyConfig.allowFiles.map((glob) => ({ glob })));
      assert.equal(notify.assert.args.optional, true);
    });
  });

  test('adaptLegacy projects architecture redline sections', () => {
    withTmp((dir) => {
      write(
        dir,
        '.agents/hooks/architecture-redlines.json',
        JSON.stringify({
          forbidden: [
            { id: 'no-console', targets: ['src/**'], message: '禁止 console', contains: ['console.log'], once: true },
            { id: 'no-fs', targets: ['src/**'], message: '禁止 fs', matches: 'fs\\.', _note: '注释键' },
          ],
          noNavigationProperties: [{ id: 'nav', dir: 'src/models', message: '禁止导航属性', extraTypeNames: ['Entity'] }],
          catchRequires: [{ id: 'log', files: ['src/**/*.cs'], catch: 'catch', require: 'Log', message: '必须记日志' }],
        }),
      );
      const rules = adaptLegacy(dir).rules;
      const consoleRule = findRule(rules, 'arch.no-console');
      assert.equal(consoleRule.face, 'code');
      assert.equal(consoleRule.phase, 'pre-commit');
      assert.equal(consoleRule.severity, 'block');
      assert.equal(consoleRule.scope, 'repo');
      assert.deepEqual(consoleRule.assert, {
        kind: 'content',
        args: { targets: ['src/**'], ext: ['.cs'], contains: ['console.log'], once: true },
      });
      assert.deepEqual(consoleRule.message, { zh: '禁止 console', en: '禁止 console' });
      assert.deepEqual(findRule(rules, 'arch.no-fs').assert.args, {
        targets: ['src/**'],
        ext: ['.cs'],
        matches: 'fs\\.',
      });
      assert.deepEqual(findRule(rules, 'arch.nav.nav').assert, {
        kind: 'navProperties',
        args: { dir: 'src/models', extraTypeNames: ['Entity'] },
      });
      assert.deepEqual(findRule(rules, 'arch.catch.log').assert, {
        kind: 'require',
        args: { files: ['src/**/*.cs'], trigger: 'catch', require: 'Log' },
      });
    });
  });

  test('adaptLegacy rejects malformed architecture configs', () => {
    const cases = [
      [{ forbidden: [], bogus: 1 }, /未知字段「bogus」/],
      [{ _note: 1 }, /_note 必须是字符串/],
      [{ forbidden: 'x' }, /必须是数组/],
      [{ forbidden: [null] }, /必须是对象/],
      [{ forbidden: [{ id: 'Bad_Id', targets: ['a'], message: 'm' }] }, /不符合 \[a-z0-9-\]/],
      [{ forbidden: [{ id: 'x', targets: [], message: 'm' }] }, /「targets」必须是非空字符串数组/],
      [{ forbidden: [{ id: 'x', targets: ['a'] }] }, /缺必填字段「message」/],
      [
        { noNavigationProperties: [{ id: 'y', dir: 'd', message: 'm' }, { id: 'y', dir: 'd', message: 'm' }] },
        /「id」y 重复/,
      ],
    ];
    for (const [config, re] of cases) {
      withTmp((dir) => {
        write(dir, '.agents/hooks/architecture-redlines.json', JSON.stringify(config));
        assert.throws(() => adaptLegacy(dir), rulesError(re), JSON.stringify(config));
      });
    }
  });

  test('adaptLegacy projects delete-guard and rejects malformed configs', () => {
    withTmp((dir) => {
      const scan = [{ dir: 'src', ext: ['.ts'], ignore: ['**/*.test.ts'] }];
      write(dir, '.agents/hooks/delete-guard.json', JSON.stringify({ scan }));
      const rule = findRule(adaptLegacy(dir).rules, 'delete.call-sites');
      assert.equal(rule.assert.kind, 'inventory');
      assert.deepEqual(rule.assert.args, { scan, baseline: '.agents/hooks/delete-guard-allowlist.txt' });
    });
    const bad = [
      [{}, /scan 缺失或为空/],
      [{ scan: [] }, /scan 缺失或为空/],
      [{ scan: [{ ext: ['.ts'] }] }, /缺必填字段「dir」/],
      [{ scan: [{ dir: 'src', wat: 1 }] }, /未知字段「wat」/],
    ];
    for (const [config, re] of bad) {
      withTmp((dir) => {
        write(dir, '.agents/hooks/delete-guard.json', JSON.stringify(config));
        assert.throws(() => adaptLegacy(dir), rulesError(re), JSON.stringify(config));
      });
    }
  });

  test('adaptLegacy projects audit fields and rejects malformed configs', () => {
    withTmp((dir) => {
      const fields = ['createdAt', 'updatedBy'];
      write(
        dir,
        '.agents/hooks/audit-fields.json',
        JSON.stringify({ fields, ext: ['.ts'], allowFiles: ['src/a.ts'], allowLines: ['// ok'] }),
      );
      const rule = findRule(adaptLegacy(dir).rules, 'audit.protected-fields');
      assert.equal(rule.face, 'code');
      assert.equal(rule.scope, 'diff');
      assert.deepEqual(rule.files, { ext: ['.ts'] });
      assert.equal(rule.assert.kind, 'content');
      assert.equal(rule.assert.args.pattern, `(?<![A-Za-z0-9_])(${fields.join('|')})\\s*(\\?\\?=|=[^=])`);
      assert.match(rule.assert.args.copyPattern, /\(createdAt\|updatedBy\)/);
      assert.deepEqual(rule.assert.args.ext, ['.ts']);
      assert.deepEqual(rule.assert.args.allowFiles, ['src/a.ts']);
      assert.deepEqual(rule.assert.args.allowLines, ['// ok']);
    });
    const bad = [
      [{}, /fields 缺失或为空/],
      [{ fields: [] }, /fields 缺失或为空/],
      [{ fields: ['1bad'] }, /必须是合法字段名/],
      [{ fields: ['ok'], wat: 1 }, /未知字段「wat」/],
    ];
    for (const [config, re] of bad) {
      withTmp((dir) => {
        write(dir, '.agents/hooks/audit-fields.json', JSON.stringify(config));
        assert.throws(() => adaptLegacy(dir), rulesError(re), JSON.stringify(config));
      });
    }
  });

  test('adaptLegacy projects custom notify guard and rejects malformed configs', () => {
    withTmp((dir) => {
      write(
        dir,
        '.agents/hooks/notify-guard.json',
        JSON.stringify({ targets: ['web/src'], ext: ['.tsx'], pattern: 'toast\\(', allowFiles: ['web/src/notify.ts'] }),
      );
      const args = findRule(adaptLegacy(dir).rules, 'notify.message-guard').assert.args;
      assert.deepEqual(args.targets, ['web/src']);
      assert.deepEqual(args.ext, ['.tsx']);
      assert.equal(args.pattern, 'toast\\(');
      assert.deepEqual(args.allow, [{ glob: 'web/src/notify.ts' }]);
    });
    // 空数组与 hook 的 arr() 同口径合法（无匹配面/无操作）：targets/ext 键在、值为 []
    withTmp((dir) => {
      write(dir, '.agents/hooks/notify-guard.json', JSON.stringify({ targets: [], ext: [], pattern: 'toast\\(' }));
      const rule = findRule(adaptLegacy(dir).rules, 'notify.message-guard');
      assert.deepEqual(rule.assert.args.targets, []);
      assert.deepEqual(rule.assert.args.ext, []);
    });
    const base = { targets: ['web/src'], ext: ['.tsx'], pattern: 'toast\\(' };
    const bad = [
      [{ ...base, targets: 'web/src' }, /「targets」必须是非空字符串数组/],
      [{ ...base, ext: [''] }, /「ext」必须是非空字符串数组/],
      [{ ...base, pattern: 5 }, /「pattern」必须是非空字符串/],
      [{ ...base, pattern: '(' }, /正则非法/],
      [{ ...base, wat: 1 }, /未知字段「wat」/],
      [{ ext: ['.tsx'], pattern: 'toast\\(' }, /「targets」为必填项/],
    ];
    for (const [config, re] of bad) {
      withTmp((dir) => {
        write(dir, '.agents/hooks/notify-guard.json', JSON.stringify(config));
        assert.throws(() => adaptLegacy(dir), rulesError(re), JSON.stringify(config));
      });
    }
  });

  test('adaptLegacy projects commit-check gates and rejects malformed entries', () => {
    withTmp((dir) => {
      write(
        dir,
        '.agents/hooks/commit-check.config.json',
        JSON.stringify({
          builds: [
            {
              name: 'build',
              command: 'npm run build',
              ext: ['.ts'],
              prefix: 'src/',
              when: ['file', 'manual'],
              whenEnv: 'CI=1',
              timeoutMs: 1000,
            },
          ],
          checks: [{ command: 'npm test' }],
          pushTests: [{ command: 'npm run push-test', prefix: ['src/'], when: 'manual', whenEnv: null }],
        }),
      );
      const rules = adaptLegacy(dir).rules;
      const build = findRule(rules, 'commit.build.0');
      assert.equal(build.phase, 'pre-commit');
      assert.deepEqual(build.when, ['file', 'manual']);
      assert.equal(build.whenEnv, 'CI=1');
      assert.equal(build.timeoutMs, 1000);
      assert.deepEqual(build.files, { ext: ['.ts'], prefix: ['src/'], exclude: ['.agents/', '.githooks/'] });
      assert.deepEqual(build.assert, {
        kind: 'command',
        args: { run: 'npm run build', name: 'build' },
      });
      assert.deepEqual(build.message, { zh: 'build 未通过', en: 'build 未通过' });

      const check = findRule(rules, 'commit.check.0');
      assert.deepEqual(check.files, { exclude: ['.githooks/'] });
      assert.equal('timeoutMs' in check, false);
      assert.deepEqual(check.assert.args, { run: 'npm test', name: 'item0' });

      const push = findRule(rules, 'commit.push.0');
      assert.equal(push.phase, 'pre-push');
      assert.deepEqual(push.when, ['manual']);
      assert.equal(push.whenEnv, undefined);
    });
    const bad = [
      [{ wat: 1 }, /未知字段「wat」/],
      [{ builds: {} }, /必须是数组/],
      [{ builds: [{}] }, /缺必填字段「command」/],
      [{ builds: [{ command: 'x', ext: 'ts' }] }, /「ext」必须是非空字符串数组/],
      [{ builds: [{ command: 'x', ext: [] }] }, /「ext」必须是非空字符串数组/],
      [{ checks: [{ command: 'x', prefix: [] }] }, /「prefix」必须是字符串或非空字符串数组/],
      [{ checks: [{ command: 'x', prefix: [1] }] }, /「prefix」必须是字符串或非空字符串数组/],
    ];
    for (const [config, re] of bad) {
      withTmp((dir) => {
        write(dir, '.agents/hooks/commit-check.config.json', JSON.stringify(config));
        assert.throws(() => adaptLegacy(dir), rulesError(re), JSON.stringify(config));
      });
    }
  });

  test('adaptLegacy projects product gates from both file shapes', () => {
    withTmp((dir) => {
      write(
        dir,
        '.agents/config/product-gates.json',
        JSON.stringify({
          gates: [
            {
              id: 'Web E2E',
              name: 'e2e',
              cmd: 'npm run e2e',
              deps: ['Unit Test'],
              folder: 'web',
              env: { A: '1' },
              when: 'manual',
              timeoutMs: 5000,
            },
          ],
        }),
      );
      write(
        dir,
        '.agents/config/product-gates.extra.json',
        JSON.stringify([{ id: 'lint', name: 'lint', cmd: 'npm run lint' }]),
      );
      const rules = adaptLegacy(dir).rules;
      const e2e = findRule(rules, 'product.web-e2e');
      assert.equal(e2e.face, 'any');
      assert.equal(e2e.phase, 'verify');
      assert.equal(e2e.timeoutMs, 5000);
      assert.deepEqual(e2e.when, ['manual']);
      assert.deepEqual(e2e.assert.args, {
        run: 'npm run e2e',
        cwd: 'web',
        env: { A: '1' },
        name: 'e2e',
        deps: ['product.unit-test'],
      });
      const lint = findRule(rules, 'product.lint');
      assert.equal(lint.timeoutMs, null);
      assert.deepEqual(lint.assert.args, { run: 'npm run lint', name: 'lint' });
    });
  });

  test('adaptLegacy rejects malformed product gates', () => {
    const cases = [
      [{ files: { 'product-gates.json': JSON.stringify({ gates: {} }) } }, /顶层须为数组或/],
      [{ files: { 'product-gates.json': JSON.stringify({ gates: [], wat: 1 }) } }, /未知字段「wat」/],
      [{ files: { 'product-gates.json': JSON.stringify([{ id: 'x', cmd: 'c' }]) } }, /缺必填字段「name」/],
      [
        { files: { 'product-gates.json': JSON.stringify([{ id: 'x', name: 'x', cmd: 'c', deps: ['ok', 5] }]) } },
        /「deps」须为 id 数组/,
      ],
      [
        {
          files: {
            'product-gates.json': JSON.stringify([{ id: 'dup', name: 'a', cmd: 'c' }]),
            'product-gates.zz.json': JSON.stringify([{ id: 'Dup', name: 'b', cmd: 'c' }]),
          },
        },
        /id 归一后与/,
      ],
    ];
    for (const [cfg, re] of cases) {
      withTmp((dir) => {
        for (const [rel, text] of Object.entries(cfg.files)) write(dir, `.agents/config/${rel}`, text);
        assert.throws(() => adaptLegacy(dir), rulesError(re), JSON.stringify(cfg.files));
      });
    }
  });
});

// ---- src/skills/lint.mjs ----

const LINT_SKILLS_REL = '.agents/skills';

function writeSkill(root, dirName, fields = {}, body = 'Run `npm test`.') {
  const dir = path.join(root, LINT_SKILLS_REL, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const fm = Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${fm}\n---\n${body}`);
  return dir;
}

function validFields(name) {
  return { name, description: `${name} description` };
}

describe('skills/lint', () => {
  test('readEvalTaskIds parses the tsv, returns null when absent', () => {
    withTmp((dir) => {
      assert.equal(readEvalTaskIds(dir), null);
      write(dir, '.agents/evals/tasks.tsv', 'task\tname\nT-1\tfirst\n\n T-2 \tsecond\n');
      const ids = readEvalTaskIds(dir);
      assert.deepEqual([...ids].sort(), ['T-1', 'T-2']);
    });
  });

  test('lintSkillDir reports missing file and missing frontmatter', () => {
    withTmp((dir) => {
      const missing = path.join(dir, 'missing');
      fs.mkdirSync(missing);
      assert.deepEqual(lintSkillDir(missing), { ok: false, errors: ['缺少 SKILL.md'], warnings: [], meta: {} });

      const noFm = path.join(dir, 'no-frontmatter');
      fs.mkdirSync(noFm);
      fs.writeFileSync(path.join(noFm, 'SKILL.md'), '# just a heading\n');
      assert.deepEqual(lintSkillDir(noFm), {
        ok: false,
        errors: ['SKILL.md 缺少 frontmatter'],
        warnings: [],
        meta: {},
      });
    });
  });

  test('lintSkillDir validates name, description and evalTasks references', () => {
    withTmp((dir) => {
      const noName = path.join(dir, 'no-name');
      fs.mkdirSync(noName);
      fs.writeFileSync(path.join(noName, 'SKILL.md'), '---\nunrelated: 1\n---\nbody');
      const noNameRes = lintSkillDir(noName);
      assert.equal(noNameRes.ok, false);
      assert.ok(noNameRes.errors.includes('frontmatter 缺少 name'));
      assert.ok(noNameRes.errors.includes('frontmatter 缺少 description'));

      const badName = writeSkill(dir, 'bad-name', { name: 'Bad_Name', description: 'd' });
      assert.ok(lintSkillDir(badName).errors.some((e) => /name 须为 kebab-case/.test(e)));

      const mismatch = writeSkill(dir, 'actual-dir', validFields('other-name'));
      assert.ok(
        lintSkillDir(mismatch, { expectName: 'actual-dir' }).errors.some((e) => /与目录「actual-dir」不一致/.test(e)),
      );

      const longDesc = writeSkill(dir, 'long-desc', {
        name: 'long-desc',
        description: 'x'.repeat(DESCRIPTION_BUDGET + 1),
      });
      assert.ok(
        lintSkillDir(longDesc).errors.some((e) => e.includes(`description 超出预算 ${DESCRIPTION_BUDGET} 字符`)),
      );

      const evalSkill = writeSkill(dir, 'eval-skill', {
        ...validFields('eval-skill'),
        evalTasks: 'T-1, T-9',
      });
      const evalRes = lintSkillDir(evalSkill, { evalTaskIds: new Set(['T-1']) });
      assert.ok(evalRes.errors.some((e) => e.includes('evalTasks 引用不存在的任务「T-9」')));
    });
  });

  test('lintSkillDir checks body length, fence skipping and step rules', () => {
    withTmp((dir) => {
      const longBody = Array.from({ length: BODY_BUDGET_LINES + 1 }, (_, i) => `plain line ${i}`).join('\n');
      const longDir = writeSkill(dir, 'long-body', validFields('long-body'), longBody);
      const longRes = lintSkillDir(longDir);
      assert.ok(
        longRes.errors.some((e) => e.includes(`${BODY_BUDGET_LINES + 1} 行超出预算 ${BODY_BUDGET_LINES} 行`)),
      );

      const body = [
        'Plain intro line.',
        '```',
        '- 我们执行测试',
        '```',
        '- 我们执行测试',
        '- 执行测试流程',
        '- 运行 `npm test`',
      ].join('\n');
      const stepDir = writeSkill(dir, 'step-rules', validFields('step-rules'), body);
      const stepRes = lintSkillDir(stepDir);
      assert.equal(stepRes.ok, false);
      assert.ok(stepRes.errors.some((e) => e.includes('[BODY_IMPERATIVE]')));
      assert.ok(stepRes.errors.some((e) => e.includes('[BODY_STEP_VERIFIABLE]')));
      assert.ok(!stepRes.errors.some((e) => e.includes('第 3 行')), '围栏代码块内的步骤不检查');

      // 存量技能同一批正文问题降级为 advisory
      const existingRes = lintSkillDir(stepDir, { existing: true });
      assert.equal(existingRes.ok, true);
      assert.ok(existingRes.warnings.some((w) => w.includes('[BODY_IMPERATIVE]')));
      assert.ok(existingRes.warnings.some((w) => w.includes('[BODY_STEP_VERIFIABLE]')));

      const empty = writeSkill(dir, 'empty-body', validFields('empty-body'), '\n   \n');
      const emptyRes = lintSkillDir(empty);
      assert.equal(emptyRes.ok, true);
      assert.ok(emptyRes.warnings.includes('SKILL.md 正文为空'));
    });
  });

  test('lintSkills fails when the skills root is missing', () => {
    withTmp((dir) => {
      const res = lintSkills(dir);
      assert.equal(res.ok, false);
      assert.deepEqual(res.errors, ['技能目录不存在：.agents/skills']);
      assert.deepEqual(res.skills, []);
    });
  });

  test('lintSkills collects skills, skips _ dirs and warns on unregistered lock', () => {
    withTmp((dir) => {
      writeSkill(dir, 'alpha', { ...validFields('alpha'), triggers: 'sync, 同步' });
      writeSkill(dir, 'beta', validFields('beta'));
      writeSkill(dir, '_draft', { name: 'Bad Name', description: '' }, '');
      const res = lintSkills(dir);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.deepEqual(res.skills.map((s) => s.name), ['alpha', 'beta']);
      assert.ok(res.warnings.some((w) => w.startsWith('.agents/skills/alpha: 未登记 lockfile')));
      assert.ok(res.warnings.some((w) => w.startsWith('.agents/skills/beta: 未登记 lockfile')));
      // verifyLock=false 时不校验 lockfile
      const noLock = lintSkills(dir, { verifyLock: false });
      assert.ok(!noLock.warnings.some((w) => w.includes('lockfile')));
    });
  });

  test('lintSkills reports duplicate names and trigger conflicts', () => {
    withTmp((dir) => {
      writeSkill(dir, 'one', { ...validFields('one'), triggers: 'sync, 同步' });
      writeSkill(dir, 'two', { ...validFields('one'), triggers: '同步' });
      const res = lintSkills(dir, { verifyLock: false });
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.includes('name「one」与 .agents/skills/one 重复')));
      assert.ok(res.errors.some((e) => e.includes('触发词「同步」与 .agents/skills/one 冲突')));
    });
  });

  test('lintSkills reports lockfile drift (modified / extra / missing)', () => {
    withTmp((dir) => {
      const skillDir = writeSkill(dir, 'alpha', validFields('alpha'));
      writeLock(dir, { version: 1, skills: { alpha: hashSkillDir(skillDir) } });
      assert.equal(lintSkills(dir).ok, true, 'lock 一致时无错误');

      // 多出文件
      fs.writeFileSync(path.join(skillDir, 'notes.md'), 'note');
      let res = lintSkills(dir);
      assert.ok(res.errors.some((e) => e.includes('alpha/notes.md') && e.includes('extra')));

      // 修改 + lock 里登记了不存在的文件
      fs.rmSync(path.join(skillDir, 'notes.md'));
      const lock = readLock(dir);
      lock.skills.alpha.files['ghost.md'] = 'deadbeef';
      writeLock(dir, lock);
      fs.appendFileSync(path.join(skillDir, 'SKILL.md'), '\n');
      res = lintSkills(dir);
      assert.ok(res.errors.some((e) => e.includes('alpha/SKILL.md') && e.includes('modified')));
      assert.ok(res.errors.some((e) => e.includes('alpha/ghost.md') && e.includes('missing')));

      // verifyLock=false 跳过完整性校验
      assert.equal(lintSkills(dir, { verifyLock: false }).ok, true);
    });
  });

  test('lintSkills treats manifest-registered skills as existing (advisory body)', () => {
    withTmp((dir) => {
      writeSkill(dir, 'legacy', validFields('legacy'), '- 我们执行测试');
      write(dir, '.agents/install-manifest.json', JSON.stringify({
        files: { '.agents/skills/legacy/SKILL.md': 'hash' },
      }));
      const res = lintSkills(dir, { verifyLock: false });
      assert.equal(res.ok, true, JSON.stringify(res.errors));
      assert.ok(res.warnings.some((w) => w.includes('[BODY_IMPERATIVE]')));
    });
  });

  test('lintSkills flags duplicated bodies across skills', () => {
    const sentences = [
      '这是用于跨技能重复检测的第一条正文长句子示例',
      '这是用于跨技能重复检测的第二条正文长句子示例',
      '这是用于跨技能重复检测的第三条正文长句子示例',
    ];
    const body = sentences.join('\n');

    // 两条都是新技能 → error 落在排序靠前者
    withTmp((dir) => {
      writeSkill(dir, 'dup-a', validFields('dup-a'), body);
      writeSkill(dir, 'dup-b', validFields('dup-b'), body);
      const res = lintSkills(dir, { verifyLock: false });
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.startsWith('.agents/skills/dup-a: [BODY_DUPLICATED]')));
    });

    // 两条都已登记 → advisory 落在排序靠后者
    withTmp((dir) => {
      writeSkill(dir, 'dup-a', validFields('dup-a'), body);
      writeSkill(dir, 'dup-b', validFields('dup-b'), body);
      write(dir, '.agents/install-manifest.json', JSON.stringify({
        files: {
          '.agents/skills/dup-a/SKILL.md': 'hash-a',
          '.agents/skills/dup-b/SKILL.md': 'hash-b',
        },
      }));
      const res = lintSkills(dir, { verifyLock: false });
      assert.equal(res.ok, true, JSON.stringify(res.errors));
      assert.ok(res.warnings.some((w) => w.startsWith('.agents/skills/dup-b: [BODY_DUPLICATED]')));
    });
  });
});

// ---- src/skills/source.mjs ----

describe('skills/source', () => {
  test('classifySkillSource distinguishes local / git / npm', () => {
    withTmp((dir) => {
      const localDir = path.join(dir, 'skill-local');
      fs.mkdirSync(localDir);
      assert.equal(classifySkillSource(localDir), 'local');
      assert.equal(classifySkillSource('./no-such-dir'), 'local');
      assert.equal(classifySkillSource('/abs/no-such'), 'local');
      assert.equal(classifySkillSource('C:\\repos\\my.git'), 'local');
      assert.equal(classifySkillSource('git+https://example.test/a/b.git'), 'git');
      assert.equal(classifySkillSource('https://example.test/a/b'), 'git');
      assert.equal(classifySkillSource('ssh://git@example.test/a/b'), 'git');
      assert.equal(classifySkillSource('git@github.com:a/b.git'), 'git');
      assert.equal(classifySkillSource('left-pad'), 'npm');
      assert.equal(classifySkillSource('@scope/pkg@^1.2.3'), 'npm');
      assert.throws(() => classifySkillSource(''), (e) => e.code === 'MISSING_ARG');
      assert.throws(() => classifySkillSource(null), (e) => e.code === 'MISSING_ARG');
    });
  });

  test('skillNameOf prefers explicit name, then frontmatter, then dir basename', () => {
    withTmp((dir) => {
      const withMeta = path.join(dir, 'my-skill');
      fs.mkdirSync(withMeta);
      fs.writeFileSync(path.join(withMeta, 'SKILL.md'), '---\nname: from-meta\n---\nbody');
      assert.equal(skillNameOf(withMeta), 'from-meta');
      assert.equal(skillNameOf(withMeta, 'explicit-name'), 'explicit-name');

      const bare = path.join(dir, 'bare-dir');
      fs.mkdirSync(bare);
      assert.equal(skillNameOf(bare), 'bare-dir');
      assert.throws(
        () => skillNameOf(bare, 'Bad_Name'),
        (e) => e.code === 'SKILL_NAME' && /kebab-case/.test(e.message),
      );
    });
  });

  test('resolveSkillSource resolves local directories and subdirs', () => {
    withTmp((dir) => {
      const src = path.join(dir, 'src-skill');
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: src-skill\n---\nbody');
      const res = resolveSkillSource(src);
      assert.equal(res.type, 'local');
      assert.equal(res.version, 'local');
      assert.equal(res.name, 'src-skill');
      assert.equal(res.dir, path.resolve(src));
      assert.equal(res.resolved, path.resolve(src));
      assert.equal(res.spec, src);
      assert.equal(typeof res.cleanup, 'function');
      res.cleanup();

      const packRoot = path.join(dir, 'pack-root');
      fs.mkdirSync(packRoot);
      const nested = path.join(packRoot, 'nested');
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, 'SKILL.md'), '---\nname: nested-skill\n---\nbody');
      const sub = resolveSkillSource(packRoot, { subdir: 'nested' });
      assert.equal(sub.dir, path.join(packRoot, 'nested'));
      assert.equal(sub.name, 'nested-skill');
    });
  });

  test('resolveSkillSource rejects bad local sources', () => {
    withTmp((dir) => {
      assert.throws(
        () => resolveSkillSource(path.join(dir, 'does-not-exist')),
        (e) => e.code === 'SKILL_SOURCE' && /本地技能目录不存在/.test(e.message),
      );
      const filePath = path.join(dir, 'not-a-dir.txt');
      fs.writeFileSync(filePath, 'x');
      assert.throws(
        () => resolveSkillSource(filePath),
        (e) => e.code === 'SKILL_SOURCE' && /本地技能目录不存在/.test(e.message),
      );
      const empty = path.join(dir, 'empty-skill');
      fs.mkdirSync(empty);
      assert.throws(
        () => resolveSkillSource(empty),
        (e) => /来源目录缺少 SKILL.md/.test(e.message),
      );
      const packRoot = path.join(dir, 'pack-root');
      fs.mkdirSync(packRoot);
      assert.throws(
        () => resolveSkillSource(packRoot, { subdir: 'nope' }),
        (e) => /来源目录缺少 SKILL.md：nope/.test(e.message),
      );
    });
  });

  test('resolveSkillSource blocks network sources unless explicitly allowed', () => {
    assert.throws(
      () => resolveSkillSource('https://example.test/a/b.git'),
      (e) => e.code === 'NETWORK_REQUIRED',
    );
    assert.throws(
      () => resolveSkillSource('left-pad'),
      (e) => e.code === 'NETWORK_REQUIRED',
    );
  });

  test('resolveSkillSource validates git/npm specs before spawning anything', () => {
    assert.throws(
      () => resolveSkillSource('https://example.test/a&b.git', { allowNetwork: true }),
      (e) => e.code === 'SKILL_SOURCE' && /不安全字符/.test(e.message),
    );
    assert.throws(
      () => resolveSkillSource('https://example.test/a/b.git#--evil', { allowNetwork: true }),
      (e) => e.code === 'SKILL_SOURCE' && /git ref 含不安全字符/.test(e.message),
    );
    assert.throws(
      () => resolveSkillSource('pkg@>=1.0.0', { allowNetwork: true }),
      (e) => e.code === 'SKILL_SOURCE' && /不支持 >= 版本范围/.test(e.message),
    );
    assert.throws(
      () => resolveSkillSource('pkg;rm -rf /', { allowNetwork: true }),
      (e) => e.code === 'SKILL_SOURCE' && /不安全字符/.test(e.message),
    );
  });

  test('copySkillDir copies content but skips node_modules and .git', () => {
    withTmp((dir) => {
      const from = path.join(dir, 'from');
      fs.mkdirSync(path.join(from, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(from, 'SKILL.md'), 'skill');
      fs.writeFileSync(path.join(from, 'nested', 'a.txt'), 'a');
      fs.mkdirSync(path.join(from, 'node_modules', 'dep'), { recursive: true });
      fs.writeFileSync(path.join(from, 'node_modules', 'dep', 'index.js'), 'x');
      fs.mkdirSync(path.join(from, '.git'), { recursive: true });
      fs.writeFileSync(path.join(from, '.git', 'config'), 'x');

      const to = path.join(dir, 'to');
      copySkillDir(from, to);
      assert.equal(fs.readFileSync(path.join(to, 'SKILL.md'), 'utf8'), 'skill');
      assert.equal(fs.readFileSync(path.join(to, 'nested', 'a.txt'), 'utf8'), 'a');
      assert.equal(fs.existsSync(path.join(to, 'node_modules')), false);
      assert.equal(fs.existsSync(path.join(to, '.git')), false);
    });
  });
});
