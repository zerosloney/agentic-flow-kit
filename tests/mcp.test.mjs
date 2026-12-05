import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeMcpInto, mergeMcpFile } from '../src/install/mcp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRepo() {
  const dir = makeTmp('flow-kit-mcp-');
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

function json(r) {
  assert.equal(r.stdout.trim().startsWith('{'), true, `expected JSON, got: ${r.stdout.slice(0, 300)}`);
  return JSON.parse(r.stdout);
}

function install(dir, hosts, extra = []) {
  const agents = hosts.flatMap((host) => ['--agent', host]);
  const r = run(['install', ...agents, '--stack', 'node', '--lang', 'zh-CN', '--target', '.', '--json', ...extra], dir);
  assert.equal(r.status, 0, r.stderr);
  return json(r);
}

function readJson(dir, rel) {
  return JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
}

test('compiles the neutral server list into Claude, OpenCode and Qwen configs', () => {
  const dir = tmpRepo();
  install(dir, ['claude', 'opencode', 'qwen']);

  const claude = readJson(dir, '.mcp.json');
  assert.equal(claude.mcpServers['flow-kit-wiki'].command, 'flow-kit');
  assert.deepEqual(claude.mcpServers['flow-kit-wiki'].args, ['run', 'wiki-mcp']);

  const opencode = readJson(dir, 'opencode.json');
  assert.deepEqual(opencode.mcp['flow-kit-wiki'], {
    type: 'local',
    command: ['flow-kit', 'run', 'wiki-mcp'],
    enabled: true,
  });

  const qwen = readJson(dir, '.qwen/settings.json');
  assert.equal(qwen.mcpServers['flow-kit-wiki'].command, 'flow-kit');
  // Qwen 的 settings.json 同时承载 hooks/permissions：MCP 合并不能丢掉静态宿主模板。
  assert.ok(qwen.hooks, 'qwen hooks preserved');
  assert.ok(qwen.permissions, 'qwen permissions preserved');

  const manifest = readJson(dir, '.agents/install-manifest.json');
  assert.equal(manifest.mcp, true);
  assert.deepEqual(Object.keys(manifest.mcpServers).sort(), ['.mcp.json', '.qwen/settings.json', 'opencode.json']);

  const diff = json(run(['diff', '--target', '.', '--json'], dir));
  assert.equal(diff.summary.unchanged, diff.summary.total);

  const doctor = json(run(['doctor', '--target', '.', '--json'], dir));
  assert.equal(doctor.summary.failed, 0, JSON.stringify(doctor.checks.filter((c) => !c.ok)));
  assert.ok(doctor.checks.some((c) => c.name === 'mcp claude' && c.ok));
});

// 托管容器键被用户占成数组/null/字符串时 fail-loud（CONFIG_CONTAINER_SHAPE），绝不覆盖用户内容。
test('a non-object mcpServers container fails closed instead of being overwritten', () => {
  const servers = { 'flow-kit-wiki': { command: 'flow-kit', args: ['run', 'wiki-mcp'] } };
  for (const bad of [[], null, 'nope']) {
    const root = { mcpServers: bad };
    assert.throws(
      () => mergeMcpInto(root, servers, 'claude'),
      (err) => err.code === 'CONFIG_CONTAINER_SHAPE',
      `container ${JSON.stringify(bad)} must fail closed`,
    );
    assert.deepEqual(root, { mcpServers: bad }, 'user content must be untouched');
  }
  // 文件形态同样 fail-loud：磁盘内容保持原样
  const dir = tmpRepo();
  const file = path.join(dir, '.mcp.json');
  fs.writeFileSync(file, '{"mcpServers":[]}\n', 'utf8');
  assert.throws(
    () => mergeMcpFile(file, servers, 'claude'),
    (err) => err.code === 'CONFIG_CONTAINER_SHAPE',
  );
  assert.equal(fs.readFileSync(file, 'utf8'), '{"mcpServers":[]}\n', 'file must stay byte-identical');
});

test('repeated install is idempotent and preserves user servers', () => {
  const dir = tmpRepo();
  fs.writeFileSync(path.join(dir, '.mcp.json'), `${JSON.stringify({
    mcpServers: { mine: { command: 'mine', args: ['--flag'] } },
    permissions: { allow: ['Bash'] },
  }, null, 2)}\n`, 'utf8');

  install(dir, ['claude']);
  let claude = readJson(dir, '.mcp.json');
  assert.deepEqual(claude.mcpServers.mine, { command: 'mine', args: ['--flag'] });
  assert.deepEqual(claude.permissions, { allow: ['Bash'] });
  assert.ok(claude.mcpServers['flow-kit-wiki']);

  const before = fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8');
  install(dir, ['claude']);
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), before);

  const diff = json(run(['diff', '--target', '.', '--json'], dir));
  assert.equal(diff.summary.unchanged, diff.summary.total);
});

test('--no-mcp writes no MCP config and records the choice', () => {
  const dir = tmpRepo();
  install(dir, ['claude', 'opencode'], ['--no-mcp']);

  assert.equal(fs.existsSync(path.join(dir, '.mcp.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'opencode.json')), false);

  const manifest = readJson(dir, '.agents/install-manifest.json');
  assert.equal(manifest.mcp, false);
  assert.deepEqual(manifest.mcpServers, {});

  const diff = json(run(['diff', '--target', '.', '--json'], dir));
  assert.equal(diff.summary.missing, 0);
  assert.equal(diff.summary.unchanged, diff.summary.total);

  // upgrade 重放既有选择，不会擅自打开
  const upgrade = json(run(['upgrade', '--target', '.', '--json'], dir));
  assert.equal(upgrade.mcp, false);
  assert.equal(fs.existsSync(path.join(dir, '.mcp.json')), false);
});

test('upgrade wires MCP for manifests created before the feature', () => {
  const dir = tmpRepo();
  install(dir, ['claude']);
  const manifestPath = path.join(dir, '.agents/install-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  delete manifest.mcp;
  delete manifest.mcpServers;
  delete manifest.files['.mcp.json'];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.rmSync(path.join(dir, '.mcp.json'));

  const upgrade = json(run(['upgrade', '--target', '.', '--json'], dir));
  assert.equal(upgrade.mcp, true);
  assert.ok(fs.existsSync(path.join(dir, '.mcp.json')));
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).mcp, true);
});

test('doctor reports missing and malformed MCP configs', () => {
  const dir = tmpRepo();
  install(dir, ['claude']);

  fs.rmSync(path.join(dir, '.mcp.json'));
  let doctor = json(run(['doctor', '--target', '.', '--json'], dir));
  assert.ok(doctor.checks.some((c) => c.name === 'mcp claude' && !c.ok));

  fs.writeFileSync(path.join(dir, '.mcp.json'), '{ nope', 'utf8');
  doctor = json(run(['doctor', '--target', '.', '--json'], dir));
  const invalid = doctor.checks.find((c) => c.name === 'mcp claude');
  assert.equal(invalid.ok, false);
  assert.match(invalid.detail, /JSON/);
});

test('uninstall removes managed MCP configs but keeps user servers', () => {
  const dir = tmpRepo();
  install(dir, ['claude', 'opencode']);
  const claudePath = path.join(dir, '.mcp.json');
  const claude = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  claude.mcpServers.mine = { command: 'mine' };
  fs.writeFileSync(claudePath, `${JSON.stringify(claude, null, 2)}\n`, 'utf8');

  const out = json(run(['uninstall', '--target', '.', '--json'], dir));
  assert.equal(out.skipped, 0);

  const kept = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.deepEqual(kept.mcpServers.mine, { command: 'mine' });
  assert.equal('flow-kit-wiki' in kept.mcpServers, false);
  assert.equal(fs.existsSync(path.join(dir, 'opencode.json')), false);
});

test('wiki MCP server speaks initialize / tools/list / tools/call', () => {
  const dir = tmpRepo();
  install(dir, ['claude']);
  fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'wiki', 'note.md'), '# note\n\nunique-needle\n', 'utf8');

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wiki_search', arguments: { query: 'unique-needle' } } },
  ].map((request) => JSON.stringify(request)).join('\n');

  const r = spawnSync(process.execPath, [BIN, 'run', 'wiki-mcp', '--root', '.'], {
    cwd: dir,
    input: `${requests}\n`,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const replies = r.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 3, 'notifications must not be answered');
  assert.equal(replies.find((m) => m.id === 1).result.serverInfo.name, 'flow-kit-wiki');
  assert.equal(replies.find((m) => m.id === 2).result.tools[0].name, 'wiki_search');
  const text = replies.find((m) => m.id === 3).result.content[0].text;
  assert.match(text, /wiki\/note\.md:3: unique-needle/);
});

test('MCP tool policy: runtime rejects unlisted tools and doctor reconciles the declared surface', () => {
  const dir = tmpRepo();
  install(dir, ['claude']);
  fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'wiki', 'note.md'), '# note\n\nunique-needle\n', 'utf8');

  // 项目覆盖声明：白名单为空 → 未列入策略的 MCP 工具必须被拒。
  const policyRel = '.flow-kit/mcp/servers.json';
  fs.mkdirSync(path.dirname(path.join(dir, policyRel)), { recursive: true });
  fs.writeFileSync(path.join(dir, policyRel), `${JSON.stringify({
    servers: { 'flow-kit-wiki': { command: 'flow-kit', args: ['run', 'wiki-mcp'] } },
    toolPolicy: { mode: 'allow', servers: { 'flow-kit-wiki': [] } },
  }, null, 2)}\n`, 'utf8');

  const call = (name) => spawnSync(process.execPath, [BIN, 'run', 'wiki-mcp', '--root', '.'], {
    cwd: dir,
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { query: 'unique-needle' } } })}\n`,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1', FLOW_KIT_MCP_TOOL_POLICY: path.join(dir, policyRel) },
  });

  const denied = JSON.parse(call('wiki_search').stdout.trim());
  assert.equal(denied.error.code, -32604);
  assert.match(denied.error.message, /tool not allowed by MCP tool policy/);

  // 未设置策略环境时行为不变（向后兼容）。
  const open = spawnSync(process.execPath, [BIN, 'run', 'wiki-mcp', '--root', '.'], {
    cwd: dir,
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wiki_search', arguments: { query: 'unique-needle' } } })}\n`,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  const allowed = JSON.parse(open.stdout.trim());
  assert.equal(allowed.result.content[0].text.includes('unique-needle'), true);

  // tools/list 同样受策略约束：白名单为空 → 不暴露任何工具。
  const listed = spawnSync(process.execPath, [BIN, 'run', 'wiki-mcp', '--root', '.'], {
    cwd: dir,
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1', FLOW_KIT_MCP_TOOL_POLICY: path.join(dir, policyRel) },
  });
  assert.deepEqual(JSON.parse(listed.stdout.trim()).result.tools, []);

  // doctor 对账：空白名单 → 缺口报告；补齐后恢复；幽灵工具 → 未知工具报告。
  const doctor = () => run(['doctor', '--target', '.', '--json'], dir);
  let report = json(doctor());
  let check = report.checks.find((c) => c.name === 'mcp policy claude');
  assert.equal(check.ok, false);
  assert.match(check.detail, /wiki_search/);

  fs.writeFileSync(path.join(dir, policyRel), `${JSON.stringify({
    servers: { 'flow-kit-wiki': { command: 'flow-kit', args: ['run', 'wiki-mcp'] } },
    toolPolicy: { mode: 'allow', servers: { 'flow-kit-wiki': ['wiki_search'] } },
  }, null, 2)}\n`, 'utf8');
  report = json(doctor());
  check = report.checks.find((c) => c.name === 'mcp policy claude');
  assert.equal(check.ok, true, JSON.stringify(check));

  fs.writeFileSync(path.join(dir, policyRel), `${JSON.stringify({
    servers: { 'flow-kit-wiki': { command: 'flow-kit', args: ['run', 'wiki-mcp'] } },
    toolPolicy: { mode: 'allow', servers: { 'flow-kit-wiki': ['wiki_search', 'ghost_tool'] } },
  }, null, 2)}\n`, 'utf8');
  report = json(doctor());
  check = report.checks.find((c) => c.name === 'mcp policy claude');
  assert.equal(check.ok, false);
  assert.match(check.detail, /ghost_tool/);

  // 非法声明 → install 退出码 2（MCP_CONFIG）。
  fs.writeFileSync(path.join(dir, policyRel), `${JSON.stringify({
    servers: { 'flow-kit-wiki': { command: 'flow-kit', args: ['run', 'wiki-mcp'] } },
    toolPolicy: { mode: 'deny', servers: {} },
  }, null, 2)}\n`, 'utf8');
  const bad = run(['install', '--agent', 'claude', '--stack', 'node', '--lang', 'zh-CN', '--target', '.', '--json'], dir);
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /tool policy/i);
});

test('MCP tool policy is optional: template default allows wiki_search and installs stay green', () => {
  const dir = tmpRepo();
  install(dir, ['claude', 'opencode', 'qwen']);
  const report = json(run(['doctor', '--target', '.', '--json'], dir));
  const checks = report.checks.filter((c) => String(c.name).startsWith('mcp policy'));
  assert.equal(checks.length, 3);
  for (const check of checks) assert.equal(check.ok, true, JSON.stringify(check));
});
