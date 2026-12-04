import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  HOSTS,
  HOST_NAMES,
  UNMANAGED_HOST_PROBES,
  hostTargetRel,
  isAgentTemplate,
  modelRoleForAgent,
  registerHost,
} from '../src/hosts/registry.mjs';
import { buildVars, render } from '../src/render/tokens.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('registry covers all 15 hosts with complete, valid capabilities', () => {
  assert.equal(HOST_NAMES.length, 15);
  assert.deepEqual([...HOST_NAMES].sort(), [
    'antigravity', 'claude', 'cline', 'codeartsdoer', 'codebuddy', 'codex', 'commandcode', 'cursor', 'dsh', 'opencode',
    'pi', 'qoder', 'qwen', 'trae', 'zcode',
  ]);

  for (const name of HOST_NAMES) {
    const h = HOSTS[name];
    assert.ok(h.dir.startsWith('.'), `${name} dir`);
    assert.ok(h.label, `${name} label`);
    if (h.skills) {
      assert.ok(['native', 'shared', 'index'].includes(h.skills.mode), `${name} skills.mode`);
      if (h.skills.mode === 'native') {
        assert.ok(h.skills.dir && h.skills.file, `${name} native skill layout`);
      }
    }
    if (h.agents?.modelField) {
      assert.equal(typeof h.agents.modelField, 'string');
      assert.ok('inheritValue' in h.agents);
    }
    assert.ok(h.modelProbe, `${name} modelProbe`);
    assert.ok(Array.isArray(h.modelProbe.configs));
    assert.ok(Array.isArray(h.modelProbe.env));
    assert.ok(Array.isArray(h.modelProbe.cli));
  }

  // 已核实的 .agents 原生宿主
  assert.equal(HOSTS.antigravity.skills.mode, 'shared');
  assert.equal(HOSTS.qwen.skills.mode, 'shared');
  assert.equal(HOSTS.commandcode.skills.mode, 'shared');
  assert.deepEqual(HOSTS.dsh.detect, ['.dsh']);
  assert.deepEqual(HOSTS.dsh.workflow.features, ['fanout', 'conditions', 'parallel', 'background', 'typed-results']);
  // 已核实的宿主原生 skills 目录
  for (const name of ['claude', 'codebuddy', 'opencode', 'dsh']) {
    assert.equal(HOSTS[name].skills.mode, 'native');
  }
});

// usage 观测腿（2026-11-16 建）：PostToolUse(Agent) 仅 claude 实证支持（官方 hooks 文档），
// 其余宿主无公开证据一律不接——这里守的是「只加 claude」的边界。
test('only claude declares the PostToolUse/Agent usage observation leg', () => {
  const events = HOSTS.claude.hooks.events;
  assert.deepEqual(events.event, ['PreToolUse', 'PostToolUse', 'SessionStart']);
  assert.equal(events.matchers.agent, 'Agent');
  assert.equal(events.timeouts.agent, 10);
  for (const name of HOST_NAMES) {
    if (name === 'claude') continue;
    const declared = HOSTS[name].hooks?.events?.event;
    const list = Array.isArray(declared) ? declared : [declared];
    assert.ok(!list.includes('PostToolUse'), `${name} must not wire PostToolUse`);
    assert.equal(HOSTS[name].hooks?.events?.matchers?.agent, undefined, `${name} must not declare an agent matcher`);
  }
});

// 会话入口路由令（2026-11-17 建，BACKLOG #18）：SessionStart 仅 claude 有官方 hooks reference 实证
// （matcher = 启动方式，Context only 无决策面）；其余宿主未声明 → 编译期过滤 + doctor guarantee advisory。
test('only claude declares the SessionStart routing leg, with the documented source matchers', () => {
  const events = HOSTS.claude.hooks.events;
  assert.equal(events.matchers.session, 'startup|resume|clear|compact|fork');
  assert.equal(events.timeouts.session, 10);
  for (const name of HOST_NAMES) {
    if (name === 'claude') continue;
    const declared = HOSTS[name].hooks?.events?.event;
    const list = Array.isArray(declared) ? declared : [declared];
    assert.ok(!list.includes('SessionStart'), `${name} must not wire SessionStart without evidence`);
    assert.equal(HOSTS[name].hooks?.events?.matchers?.session, undefined, `${name} must not declare a session matcher`);
  }
});

test('hostTargetRel puts root memory at project root and everything else in the host dir', () => {
  assert.equal(hostTargetRel('claude', 'CLAUDE.md'), 'CLAUDE.md');
  assert.equal(hostTargetRel('antigravity', 'GEMINI.md'), 'GEMINI.md');
  assert.equal(hostTargetRel('claude', 'agents/implementer.md'), '.claude/agents/implementer.md');
  assert.equal(hostTargetRel('trae', 'commands/wf-new-task.md'), '.trae/commands/wf-new-task.md');
  assert.throws(() => hostTargetRel('nope', 'x'), /unknown host/);
});

test('agent templates map to model roles and respect each host extension', () => {
  assert.equal(modelRoleForAgent('agents/implementer.md'), 'code');
  assert.equal(modelRoleForAgent('agents/independent-reviewer.md'), 'review');
  assert.equal(modelRoleForAgent('agents/pr-verifier.md'), 'review');
  assert.equal(modelRoleForAgent('agents/ui-verifier.md'), 'judgment');
  assert.equal(modelRoleForAgent('agents/wiki-compiler.yml'), 'judgment');
  assert.equal(modelRoleForAgent('agents/test-designer.md'), 'judgment');

  assert.ok(isAgentTemplate('claude', 'agents/implementer.md'));
  assert.ok(isAgentTemplate('cline', 'agents/implementer.yml'));
  assert.ok(!isAgentTemplate('cline', 'agents/implementer.md'));
  assert.ok(!isAgentTemplate('pi', 'settings.json'));
});

test('every static host agent template exists and maps to a known role', () => {
  for (const name of HOST_NAMES) {
    const h = HOSTS[name];
    if (!h.agents) continue;
    const dir = path.join(KIT, 'templates', 'hosts', name, h.agents.dir);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      assert.ok(h.agents.ext === path.extname(file), `${name}/${file} should end with ${h.agents.ext}`);
      assert.ok(['code', 'judgment', 'review'].includes(modelRoleForAgent(file)), `${name}/${file} role`);
    }
  }
});

// 反向遍历：每个引擎角色在每个带 agents 能力的宿主都有壳（新角色接线防漏枚举）。
test('every engine role has a shell in every agents-capable host', () => {
  const rolesDir = path.join(KIT, 'templates', 'engine', '.agents', 'roles');
  const roles = fs.readdirSync(rolesDir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -'.md'.length));
  for (const name of HOST_NAMES) {
    const h = HOSTS[name];
    if (!h.agents) continue; // codex / codeartsdoer 无 agents 面，自然跳过
    for (const role of roles) {
      const shell = path.join(KIT, 'templates', 'hosts', name, h.agents.dir, `${role}${h.agents.ext}`);
      assert.ok(fs.existsSync(shell), `${name} 缺角色壳 ${h.agents.dir}/${role}${h.agents.ext}`);
    }
  }
});

function renderHostSettings(rel, stack) {
  const raw = fs.readFileSync(path.join(KIT, 'templates', 'hosts', rel), 'utf8');
  const vars = buildVars({
    target: 'demo',
    projectName: 'demo',
    stack,
    language: 'zh-CN',
    hosts: ['claude'],
    kitVersion: '0.0.0',
    installedAt: '2026-01-01T00:00:00.000Z',
  });
  return JSON.parse(render(raw, vars));
}

test('host allow lists follow the selected stack', () => {
  const claudeRust = renderHostSettings('claude/settings.json', 'rust').permissions.allow;
  assert.ok(claudeRust.includes('Bash(cargo build:*)'));
  assert.ok(claudeRust.includes('Bash(cargo test:*)'));
  assert.ok(claudeRust.includes('Bash(npm run:*)'));
  assert.ok(!claudeRust.some((rule) => rule.includes('dotnet')));

  const qwenGo = renderHostSettings('qwen/settings.json', 'go').permissions.allow;
  assert.ok(qwenGo.includes('Bash(go test *)'));
  assert.ok(qwenGo.includes('Bash(go build *)'));
  assert.ok(!qwenGo.some((rule) => rule.includes('dotnet')));

  const commandJava = renderHostSettings('commandcode/settings.json', 'java').permissions.allow;
  assert.ok(commandJava.includes('Shell(mvn -q test *)'));
  assert.ok(commandJava.includes('Shell(./gradlew test *)'));
  assert.ok(commandJava.includes('Shell(npm run *)'));
  assert.ok(!commandJava.some((rule) => rule.includes('dotnet')));

  const qoderNode = renderHostSettings('qoder/settings.json', 'node').permissions.allow;
  assert.ok(qoderNode.includes('Bash(npm run:*)'));
  assert.ok(!qoderNode.some((rule) => rule.includes('dotnet') || rule.includes('cargo') || rule.includes('mvn')));

  const dotnet = renderHostSettings('claude/settings.json', 'dotnet').permissions.allow;
  assert.ok(dotnet.includes('Bash(dotnet build:*)'));
  assert.ok(dotnet.includes('Bash(dotnet run:*)'));
  assert.ok(!dotnet.some((rule) => rule.includes('cargo')));

  const typescript = renderHostSettings('qoder/settings.json', 'typescript').permissions.allow;
  assert.ok(typescript.includes('Bash(npm run:*)'));
  assert.ok(!typescript.some((rule) => rule.includes('dotnet') || rule.includes('cargo')));
});

// issue #41 C 档：list-hosts 人类输出对假 HOME 下的未接管宿主（UNMANAGED_HOST_PROBES）出探测行。
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function runWithHome(args, fakeHome) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: KIT,
    encoding: 'utf8',
    // 同时盖 HOME 与 USERPROFILE：os.homedir() 在 Windows 走 USERPROFILE。
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, FLOW_KIT_TEST: '1' },
  });
}

function seedFakeHome(rel) {
  const home = makeTmp('flow-kit-home-');
  fs.mkdirSync(path.join(home, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(home, rel), '{}');
  return home;
}

test('UNMANAGED_HOST_PROBES is empty now that codex and antigravity/gemini are builtin', () => {
  assert.deepEqual(UNMANAGED_HOST_PROBES, []);
});

test('antigravity is builtin: listed in list-hosts without unmanaged probe line', () => {
  const home = seedFakeHome('.gemini/settings.json');
  const r = runWithHome(['list-hosts'], home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /antigravity\tAntigravity CLI\t\.gemini/);
  assert.doesNotMatch(r.stdout, /\[探测\]/);
});

test('codex is builtin: no probe line even when its user hooks file exists', () => {
  const home = seedFakeHome('.codex/hooks.json');
  const r = runWithHome(['list-hosts'], home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /codex\tCodex \/ ChatGPT/);
  assert.doesNotMatch(r.stdout, /\[探测\]/);
});

test('list-hosts prints no probe line on an empty fake HOME', () => {
  const home = makeTmp('flow-kit-home-');
  const r = runWithHome(['list-hosts'], home);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /\[探测\]/);
});

test('list-hosts --json stays a plain host array without probe output', () => {
  const home = seedFakeHome('.gemini/settings.json');
  const r = runWithHome(['list-hosts', '--json'], home);
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.ok(Array.isArray(parsed));
  assert.doesNotMatch(r.stdout, /探测|Gemini/);
});

test('registerHost rejects a blank host name', () => {
  assert.throws(() => registerHost(''), /host name/);
  assert.throws(() => registerHost('   '), /host name/);
});

test('registerHost rejects a non-object host definition', () => {
  assert.throws(() => registerHost('x', null), /host definition/);
  assert.throws(() => registerHost('x', ['claude']), /host definition/);
});
