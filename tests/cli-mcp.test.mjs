import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

test('CLI mcp --help and -h display top-level MCP help with exit code 0', () => {
  const r1 = run(['mcp', '--help']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /用法:\s+flow-kit mcp <子命令>/);
  assert.match(r1.stdout, /audit/);
  assert.match(r1.stdout, /check-call/);
  assert.match(r1.stdout, /policy/);
  assert.match(r1.stdout, /stats/);

  const r2 = run(['mcp', '-h']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /用法:\s+flow-kit mcp <子命令>/);

  const r3 = run(['mcp', 'help']);
  assert.equal(r3.status, 0);
  assert.match(r3.stdout, /用法:\s+flow-kit mcp <子命令>/);

  const r4 = run(['help', 'mcp']);
  assert.equal(r4.status, 0);
  assert.match(r4.stdout, /用法:\s+flow-kit mcp <子命令>/);
});

test('CLI mcp --help supports English localization via --lang en', () => {
  const r1 = run(['mcp', '--help', '--lang', 'en']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /Usage:\s+flow-kit mcp <subcommand>/);
  assert.match(r1.stdout, /Model Context Protocol \(MCP\) security gateway/);
  assert.match(r1.stdout, /Subcommands:/);

  const r2 = run(['help', 'mcp', '--lang', 'en']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /Usage:\s+flow-kit mcp <subcommand>/);
});

test('CLI mcp subcommands provide specific help messages', () => {
  const auditHelp = run(['mcp', 'audit', '--help']);
  assert.equal(auditHelp.status, 0);
  assert.match(auditHelp.stdout, /flow-kit mcp audit/);
  assert.match(auditHelp.stdout, /--days/);
  assert.match(auditHelp.stdout, /--decision/);

  const checkHelp = run(['mcp', 'check-call', '--help']);
  assert.equal(checkHelp.status, 0);
  assert.match(checkHelp.stdout, /flow-kit mcp check-call <工具名>/);
  assert.match(checkHelp.stdout, /--record/);

  const checkHelpEn = run(['mcp', 'check-call', '--help', '--lang', 'en']);
  assert.equal(checkHelpEn.status, 0);
  assert.match(checkHelpEn.stdout, /flow-kit mcp check-call <tool>/);

  const policyHelp = run(['mcp', 'policy', '--help']);
  assert.equal(policyHelp.status, 0);
  assert.match(policyHelp.stdout, /flow-kit mcp policy/);
  assert.match(policyHelp.stdout, /--role/);

  const statsHelp = run(['mcp', 'stats', '--help']);
  assert.equal(statsHelp.status, 0);
  assert.match(statsHelp.stdout, /flow-kit mcp stats/);

  const delegated = run(['mcp', 'help', 'check-call']);
  assert.equal(delegated.status, 0);
  assert.match(delegated.stdout, /flow-kit mcp check-call/);
});

test('CLI mcp policy outputs gateway policy and role details', () => {
  // 1. Text output for default policy
  const r1 = run(['mcp', 'policy']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /MCP 工具安全网关策略/);
  assert.match(r1.stdout, /planner:/);
  assert.match(r1.stdout, /reviewer:/);
  assert.match(r1.stdout, /coder:/);
  assert.match(r1.stdout, /Security Levels:/);

  // 2. JSON output for full policy
  const r2 = run(['mcp', 'policy', '--json']);
  assert.equal(r2.status, 0);
  const j2 = JSON.parse(r2.stdout);
  assert.ok(j2.roles.planner);
  assert.ok(j2.roles.coder);
  assert.ok(j2.levels.L0);
  assert.ok(Array.isArray(j2.parameterRules));

  // 3. Specific role query
  const r3 = run(['mcp', 'policy', '--role', 'planner']);
  assert.equal(r3.status, 0);
  assert.match(r3.stdout, /角色 planner 的 MCP 工具权限策略/);
  assert.match(r3.stdout, /wiki_search/);

  // 4. Specific role query JSON
  const r4 = run(['mcp', 'policy', '--role', 'planner', '--json']);
  assert.equal(r4.status, 0);
  const j4 = JSON.parse(r4.stdout);
  assert.equal(j4.role, 'planner');
  assert.ok(j4.allow.includes('wiki_search'));
  assert.ok(j4.deny.includes('write_file'));

  // 5. Unknown role fails with BAD_ARGS (exit code 2)
  const r5 = run(['mcp', 'policy', '--role', 'non_existent_role']);
  assert.equal(r5.status, 2);
  assert.match(r5.stderr, /未知的 MCP 角色/);
});

test('CLI mcp unknown subcommand fails with usage hint', () => {
  // 用法行单源在 locales 的 error.mcpUsage；子命令列表此后新增（serve/guard）不再使本断言漂移
  const mcpUsage = JSON.parse(
    fs.readFileSync(path.join(KIT, 'locales', 'zh-CN', 'installer.json'), 'utf8'),
  )['error.mcpUsage'];
  const r = run(['mcp', 'unknown_cmd']);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes(mcpUsage), `stderr 缺少用法提示: ${r.stderr}`);
});

test('CLI mcp policy tolerates hand-written roles with missing or non-array allow/deny', () => {
  const tmp = makeTmp('flow-kit-cli-mcp-policy-shape-');
  fs.mkdirSync(path.join(tmp, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, '.agents', 'config', 'mcp-gateway.json'),
    JSON.stringify({ roles: { observer: {}, auditor: { allow: 'read_file', deny: 123 } } }),
    'utf8',
  );

  // 回归 858a74b：执法路径（check-call）对缺 allow/deny 的角色 fail-closed 不崩，
  // 显示路径此前 TypeError 崩溃；现在与执法语义一致，空集显示 (none)
  const r1 = run(['mcp', 'policy', '--target', tmp]);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /observer:/);
  assert.doesNotMatch(r1.stderr, /TypeError/);
  assert.match(r1.stdout, /- observer:\s*\n\s*allow: \(none\)/);

  const r2 = run(['mcp', 'policy', '--role', 'observer', '--target', tmp]);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /角色 observer 的 MCP 工具权限策略/);
  assert.doesNotMatch(r2.stderr, /TypeError/);

  const r3 = run(['mcp', 'policy', '--role', 'auditor', '--json', '--target', tmp]);
  assert.equal(r3.status, 0);
  const j3 = JSON.parse(r3.stdout);
  assert.deepEqual(j3.allow, []);
  assert.deepEqual(j3.deny, []);
});

test('CLI mcp audit tolerates corrupt audit lines (trust boundary)', () => {
  const tmp = makeTmp('flow-kit-cli-mcp-audit-corrupt-');
  fs.mkdirSync(path.join(tmp, '.agents'), { recursive: true });
  const auditPath = path.join(tmp, '.agents', 'mcp-audit.jsonl');
  const good = JSON.stringify({
    schema: 'flow-kit-mcp-audit/v1',
    id: 'aud_manual0001',
    timestamp: new Date().toISOString(),
    role: 'coder',
    server: 'fs',
    tool: 'read-file',
    level: 'L0',
    argsSummary: '{}',
    decision: 'ALLOWED',
    reason: null,
    durationMs: 0,
    tokens: 0,
  });
  // 合法记录 + null 行 + 缺 timestamp 行 + 非 JSON 行：修复前 null 行在 queryMcpAudit 抛 TypeError
  fs.writeFileSync(auditPath, `${good}\nnull\n{"role":"x","decision":"ALLOWED"}\nnot json{\n`, 'utf8');

  const text = run(['mcp', 'audit', '--target', tmp]);
  assert.equal(text.status, 0);
  assert.doesNotMatch(text.stderr, /TypeError/);
  assert.match(text.stdout, /read-file/);

  const json = run(['mcp', 'audit', '--target', tmp, '--json']);
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.summary.totalCalls, 1);
  assert.equal(parsed.entries[0].tool, 'read-file');
});
