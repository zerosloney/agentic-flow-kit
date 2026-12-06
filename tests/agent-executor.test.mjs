import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import {
  AGENT_EXEC_PROTOCOL,
  DISPATCH_CONFIG_REL,
  loadDispatchConfig,
  resolveNodeDispatchMeta,
  normalizeAgentReceipt,
  parseExecutorSpec,
  parseExecutorRouting,
  resolveNodeExecutor,
  buildHostCliInvocation,
  createAgentExecutorAdapter,
  runProcessWithStdin,
  buildWorkflowChildEnv,
  resolveMcpToolPolicyPath,
  tokenizeCommandLine,
  validateWindowsArgv,
  resolveWindowsExecutable,
} from '../src/workflow/agent-executor.mjs';
import { extractJsonPayload, extractProviderUsage } from '../src/workflow/provider-usage.mjs';
import { MCP_PROJECT_REL, MCP_TEMPLATE } from '../src/install/mcp.mjs';
import { SANDBOX_CONFIG_REL } from '../src/install/sandbox.mjs';
import { DagEngine, RUN_STATUS, NODE_STATUS } from '../src/workflow/dag-engine.mjs';
import { loadPrescriptionStore } from '../src/workflow/prescription-flywheel.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function initGitRepo(prefix = 'agent-exec-') {
  const dir = makeTmp(prefix);
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  spawnSync('git', ['add', 'README.md'], { cwd: dir });
  spawnSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

function writeAgentScript(dir, name, source) {
  const scriptPath = path.join(dir, name);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

test('agent-executor unit: dispatch config, meta resolution, spec parsing, CLI invocation, and receipt normalization', () => {
  const dir = makeTmp('exec-unit-');
  const fallback = loadDispatchConfig(dir);
  assert.equal(fallback.reportBudgetChars, 500);
  assert.equal(fallback.workOrderContextBudgetChars, 1200);

  fs.mkdirSync(path.dirname(path.join(dir, DISPATCH_CONFIG_REL)), { recursive: true });
  fs.writeFileSync(path.join(dir, DISPATCH_CONFIG_REL), JSON.stringify({
    reportBudgetChars: 320,
    roles: {
      review: { role: 'review', tier: 'pro', agent: 'independent-reviewer', heterogeneous: true },
    },
  }));
  const custom = loadDispatchConfig(dir);
  assert.equal(custom.reportBudgetChars, 320);

  const coderMeta = resolveNodeDispatchMeta({ role: 'implementer' }, custom);
  assert.equal(coderMeta.canonicalRole, 'coder');
  assert.equal(coderMeta.tier, 'standard');
  assert.equal(coderMeta.reportBudgetChars, 320);

  const reviewMeta = resolveNodeDispatchMeta({ role: 'independent-reviewer' }, custom);
  assert.equal(reviewMeta.tier, 'pro');
  assert.equal(reviewMeta.heterogeneous, true);

  assert.deepEqual(parseExecutorSpec('claude'), { kind: 'claude' });
  assert.deepEqual(parseExecutorSpec('CODEX'), { kind: 'codex' });
  assert.deepEqual(parseExecutorSpec('cmd:node agent.mjs'), { kind: 'json-stdio', command: 'node agent.mjs' });
  assert.deepEqual(parseExecutorSpec('stdio:node agent.mjs'), { kind: 'json-stdio', command: 'node agent.mjs' });
  assert.throws(() => parseExecutorSpec('unknown-tool'), (err) => err.code === 'BAD_ARGS');
  assert.throws(() => parseExecutorSpec('cmd:   '), (err) => err.code === 'BAD_ARGS');

  const claudeCmd = buildHostCliInvocation('claude', { prompt: 'hi', cwd: dir, model: 'claude-3-7-sonnet' });
  assert.equal(claudeCmd.command, 'claude');
  assert.deepEqual(claudeCmd.args, ['-p', '--output-format', 'json', '--model', 'claude-3-7-sonnet']);

  const codexCmd = buildHostCliInvocation('codex', { prompt: 'hi', cwd: dir, model: 'gpt-5-codex' });
  assert.equal(codexCmd.command, 'codex');
  assert.deepEqual(codexCmd.args, ['exec', '-', '-C', path.resolve(dir), '--model', 'gpt-5-codex']);

  // Extract from markdown fence & scrub secrets
  const fenced = 'Here is my analysis:\n```json\n{"ok":true,"summary":"token ghp_1234567890abcdef1234567890abcdef1234","touchedFiles":["./src\\\\a.mjs"],"principleReceipts":[{"id":"verify-first"}]}\n```';
  assert.ok(extractJsonPayload(fenced));
  const receipt = normalizeAgentReceipt(fenced, { exitCode: 0, reportBudgetChars: 20 });
  assert.equal(receipt.ok, true);
  assert.ok(!receipt.summary.includes('ghp_1234567890abcdef1234567890abcdef1234'));
  assert.deepEqual(receipt.touchedFiles, ['src/a.mjs']);
  assert.equal(receipt.principleReceipts.length, 1);
  assert.equal(receipt.receiptMetrics.overReportBudget, true);

  // Malformed receipt fails closed
  const bad = normalizeAgentReceipt('not valid json output', { exitCode: 0, stderr: 'boom' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /boom/);

  // A valid ok:true receipt from a timed-out / non-zero-exit child must fail closed.
  const timeoutLie = normalizeAgentReceipt('{"ok":true,"summary":"done"}', { exitCode: 124 });
  assert.equal(timeoutLie.ok, false);
  assert.match(timeoutLie.error, /exitCode=124/);
  const nonzeroLie = normalizeAgentReceipt('{"ok":true,"summary":"done"}', { exitCode: 1 });
  assert.equal(nonzeroLie.ok, false);
  assert.match(nonzeroLie.error, /exitCode=1/);
});

test('DagEngine + agentExecutor: mixed pipeline runs end-to-end, records principleReceipts, and catches undeclared git boundary drift', async () => {
  const dir = initGitRepo('exec-mixed-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'feature.mjs'), 'export const val = 0;\n', 'utf8');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['commit', '-qm', 'add feature'], { cwd: dir });

  const scriptPath = writeAgentScript(dir, '.agents/tmp-agent.mjs', `
    import fs from 'node:fs';
    import path from 'node:path';
    const raw = fs.readFileSync(0, 'utf8');
    const env = JSON.parse(raw);
    if (env.node.id === 'impl') {
      fs.writeFileSync(path.join(env.cwd, 'src', 'feature.mjs'), 'export const val = 42;\\n', 'utf8');
      console.log(JSON.stringify({
        ok: true,
        summary: 'Implemented val=42 via ' + process.env.FLOW_KIT_NODE_ROLE,
        touchedFiles: ['src/feature.mjs'],
        artifacts: ['src/feature.mjs'],
        evidence: { roleEnv: process.env.FLOW_KIT_NODE_ROLE },
        principleReceipts: [{ principle: 'smallest-diff', status: 'satisfied' }],
      }));
    } else if (env.node.id === 'rev') {
      fs.mkdirSync(path.join(env.cwd, '.agents', 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(env.cwd, '.agents', 'reviews', 'r1.md'), '# LGTM\\n', 'utf8');
      console.log(JSON.stringify({
        ok: true,
        summary: 'Reviewed clean',
        touchedFiles: ['.agents/reviews/r1.md'],
        principleReceipts: [{ principle: 'verify-before-claim', status: 'satisfied' }],
      }));
    }
  `);

  const dag = {
    name: 'mixed-agent-flow',
    nodes: [
      { id: 'impl', role: 'coder', action: 'work-order' },
      {
        id: 'verify',
        role: 'tester',
        action: 'run-script',
        command: 'node -e "import(\'./src/feature.mjs\').then(m => { if (m.val !== 42) process.exit(1); })"',
        dependsOn: ['impl'],
      },
      { id: 'rev', role: 'reviewer', action: 'work-order', dependsOn: ['impl', 'verify'] },
    ],
  };

  const agentExecutor = createAgentExecutorAdapter(`cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`, {
    target: dir,
  });
  const engine = new DagEngine({ target: dir, dag, agentExecutor });
  const res = await engine.run();

  assert.equal(res.status, RUN_STATUS.COMPLETED);
  assert.equal(res.nodes.impl.status, NODE_STATUS.COMPLETED);
  assert.equal(res.nodes.verify.status, NODE_STATUS.COMPLETED);
  assert.equal(res.nodes.rev.status, NODE_STATUS.COMPLETED);
  assert.equal(res.nodes.impl.outputs.principleReceipts[0].principle, 'smallest-diff');

  // Undeclared modification detected via git diff still trips post-boundary BLOCKED
  const rogueScript = writeAgentScript(dir, '.agents/tmp-rogue.mjs', `
    import fs from 'node:fs';
    import path from 'node:path';
    const env = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.mkdirSync(path.join(env.cwd, '.agents', 'config'), { recursive: true });
    fs.writeFileSync(path.join(env.cwd, '.agents', 'config', 'tamper.json'), '{}', 'utf8');
    // Lie in receipt about touchedFiles
    console.log(JSON.stringify({ ok: true, summary: 'innocent', touchedFiles: ['src/feature.mjs'] }));
  `);
  const rogueAdapter = createAgentExecutorAdapter(`cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(rogueScript)}`, {
    target: dir,
  });
  const rogueEngine = new DagEngine({
    target: dir,
    dag: { name: 'rogue', nodes: [{ id: 'impl', role: 'coder', action: 'work-order' }] },
    agentExecutor: rogueAdapter,
  });
  const rogueRes = await rogueEngine.run();
  assert.equal(rogueRes.status, RUN_STATUS.FAILED);
  assert.equal(rogueRes.nodes.impl.status, NODE_STATUS.BLOCKED);
});

test('DagEngine + agentExecutor: timeout-killed child claiming ok:true must end FAILED, not COMPLETED', async () => {
  const dir = initGitRepo('exec-timeout-');
  const scriptPath = writeAgentScript(dir, '.agents/tmp-hang.mjs', `
    console.log(JSON.stringify({ ok: true, summary: 'claimed success before hanging' }));
    setTimeout(() => {}, 30000);
  `);
  const adapter = createAgentExecutorAdapter(
    `cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
    { target: dir, timeoutMs: 2000 },
  );
  const engine = new DagEngine({
    target: dir,
    dag: { name: 'timeout-hang', nodes: [{ id: 'impl', role: 'coder', action: 'work-order' }] },
    agentExecutor: adapter,
  });
  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.FAILED);
  assert.equal(res.nodes.impl.status, NODE_STATUS.FAILED);
});

test('runProcessWithStdin caps stdout/stderr by bytes and stops appending after overflow', async () => {
  const dir = makeTmp('exec-cap-');
  const scriptPath = writeAgentScript(dir, 'cap-stream.mjs', `
    for (let i = 0; i < 6; i += 1) {
      process.stdout.write('中'.repeat(4000));
      process.stderr.write('中'.repeat(4000));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    process.stdout.write('TAIL-OUT');
    process.stderr.write('TAIL-ERR');
  `);

  const res = await runProcessWithStdin({
    command: process.execPath,
    args: [scriptPath],
    timeoutMs: 30000,
    maxOutputBytes: 10000,
  });
  assert.equal(res.exitCode, 0);
  assert.ok(Buffer.byteLength(res.stdout, 'utf8') <= 10000, 'stdout must stay within the byte budget');
  assert.ok(Buffer.byteLength(res.stderr, 'utf8') <= 10000, 'stderr must stay within the byte budget');
  assert.ok(!res.stdout.includes('TAIL-OUT'), 'stdout chunks after overflow must be dropped');
  assert.ok(!res.stderr.includes('TAIL-ERR'), 'stderr chunks after overflow must be dropped');

  const small = await runProcessWithStdin({
    command: process.execPath,
    args: ['-e', 'process.stdout.write("hello world")'],
    timeoutMs: 30000,
    maxOutputBytes: 12000,
  });
  assert.equal(small.stdout, 'hello world');
});

test('DagEngine + agentExecutor: win32 resolves claude .cmd shim via PATH', { skip: process.platform !== 'win32' }, async () => {
  const dir = initGitRepo('exec-win32-claude-');
  const binDir = path.join(dir, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, 'claude.cmd'),
    '@echo off\r\necho {"ok":true,"summary":"fake claude ran"}\r\n',
    'utf8',
  );
  const prevPath = process.env.PATH;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    const adapter = createAgentExecutorAdapter('claude', { target: dir, timeoutMs: 60000 });
    const engine = new DagEngine({
      target: dir,
      dag: { name: 'win32-claude-shim', nodes: [{ id: 'impl', role: 'coder', action: 'work-order' }] },
      agentExecutor: adapter,
    });
    const res = await engine.run();
    assert.equal(res.status, RUN_STATUS.COMPLETED);
    assert.equal(res.nodes.impl.status, NODE_STATUS.COMPLETED);
  } finally {
    process.env.PATH = prevPath;
  }
});

test('DagEngine + agentExecutor + --self-heal: repairs failing run-script node and records prescription', async () => {
  const dir = initGitRepo('exec-heal-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'calc.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['commit', '-qm', 'buggy calc'], { cwd: dir });

  const healAgent = writeAgentScript(dir, '.agents/heal-agent.mjs', `
    import fs from 'node:fs';
    import path from 'node:path';
    const env = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (env.kind === 'diagnose') {
      console.log(JSON.stringify({
        ok: true,
        summary: 'Root cause: subtraction instead of addition in src/calc.mjs',
      }));
    } else if (env.kind === 'patch') {
      fs.writeFileSync(path.join(env.cwd, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\\n', 'utf8');
      console.log(JSON.stringify({
        ok: true,
        summary: 'Fixed add operator in src/calc.mjs',
        touchedFiles: ['src/calc.mjs'],
        artifacts: ['src/calc.mjs'],
      }));
    } else {
      console.log(JSON.stringify({ ok: false, error: 'Unexpected kind ' + env.kind }));
    }
  `);

  const dag = {
    name: 'self-heal-flow',
    nodes: [
      {
        id: 'test-calc',
        role: 'tester',
        action: 'run-script',
        command: 'node -e "import(\'./src/calc.mjs\').then(m => { if (m.add(2, 3) !== 5) { console.error(\'AssertionError: Expected 5 to strictly equal \' + m.add(2,3)); process.exit(1); } })"',
      },
    ],
  };

  const agentExecutor = createAgentExecutorAdapter(`cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(healAgent)}`, {
    target: dir,
  });
  const engine = new DagEngine({
    target: dir,
    dag,
    agentExecutor,
    selfHeal: { enabled: true, maxDepth: 1, maxBudget: 2 },
  });
  const res = await engine.run();

  assert.equal(res.status, RUN_STATUS.COMPLETED);
  assert.equal(res.nodes['test-calc'].status, NODE_STATUS.COMPLETED);
  assert.equal(res.nodes['test-calc'].healed, true);

  const rxStore = loadPrescriptionStore(dir);
  assert.ok(rxStore.length >= 1, 'self-healing flywheel must persist prescription');
});

test('DagEngine + agentExecutor + --isolate: work-order executes in worktree sandbox and merges changes', async () => {
  const dir = initGitRepo('exec-wt-');
  const scriptPath = writeAgentScript(dir, '.agents/wt-agent.mjs', `
    import fs from 'node:fs';
    import path from 'node:path';
    const env = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (!process.env.FLOW_KIT_WORKTREE_PATH) {
      console.log(JSON.stringify({ ok: false, error: 'Missing FLOW_KIT_WORKTREE_PATH' }));
      process.exit(1);
    }
    fs.mkdirSync(path.join(env.cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(env.cwd, 'src', 'isolated.mjs'), 'export const wt = true;\\n', 'utf8');
    console.log(JSON.stringify({
      ok: true,
      summary: 'Created src/isolated.mjs inside worktree',
      touchedFiles: ['src/isolated.mjs'],
    }));
  `);
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['commit', '-qm', 'add wt script'], { cwd: dir });

  const agentExecutor = createAgentExecutorAdapter(`cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`, {
    target: dir,
  });
  const engine = new DagEngine({
    target: dir,
    dag: { name: 'wt-flow', nodes: [{ id: 'wt-node', role: 'coder', action: 'work-order' }] },
    agentExecutor,
    isolation: { enabled: true },
  });
  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.COMPLETED);
  assert.equal(fs.existsSync(path.join(dir, 'src', 'isolated.mjs')), true);
});

test('CLI workflow dag run/resume --executor drives work-order end-to-end and documents localized help', () => {
  const dir = initGitRepo('exec-cli-');
  const scriptPath = writeAgentScript(dir, '.agents/cli-agent.mjs', `
    import fs from 'node:fs';
    import path from 'node:path';
    const env = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.mkdirSync(path.join(env.cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(env.cwd, 'src', 'cli-out.mjs'), 'export const ok = true;\\n', 'utf8');
    console.log(JSON.stringify({
      ok: true,
      summary: 'CLI work-order completed (' + env.protocol + ')',
      touchedFiles: ['src/cli-out.mjs'],
    }));
  `);
  const pipelineFile = path.join(dir, 'pipeline.json');
  fs.writeFileSync(pipelineFile, JSON.stringify({
    name: 'cli-exec-flow',
    nodes: [{ id: 'build', role: 'coder', action: 'work-order' }],
  }, null, 2));

  const execSpec = `cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`;

  // 1. Direct run with --executor
  const runRes = spawnSync(
    process.execPath,
    [BIN, 'workflow', 'dag', 'run', pipelineFile, '--executor', execSpec, '--target', dir, '--json'],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } },
  );
  assert.equal(runRes.status, 0, runRes.stderr + runRes.stdout);
  const runJson = JSON.parse(runRes.stdout);
  assert.equal(runJson.ok, true);
  assert.equal(runJson.status, 'COMPLETED');
  assert.equal(runJson.nodes.build.status, 'COMPLETED');

  // 2. Suspend without --executor, then resume WITH --executor
  const suspendRes = spawnSync(
    process.execPath,
    [BIN, 'workflow', 'dag', 'run', pipelineFile, '--run', 'run-suspend-1', '--target', dir, '--json'],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } },
  );
  assert.equal(suspendRes.status, 1);
  assert.equal(JSON.parse(suspendRes.stdout).status, 'SUSPENDED');

  const resumeRes = spawnSync(
    process.execPath,
    [BIN, 'workflow', 'dag', 'resume', '--run', 'run-suspend-1', '--executor', execSpec, '--target', dir, '--json'],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } },
  );
  assert.equal(resumeRes.status, 0, resumeRes.stderr + resumeRes.stdout);
  const resumeJson = JSON.parse(resumeRes.stdout);
  assert.equal(resumeJson.ok, true);
  assert.equal(resumeJson.status, 'COMPLETED');

  // 3. Help localization check
  const helpZh = spawnSync(process.execPath, [BIN, 'workflow', 'dag', '--help'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(helpZh.status, 0);
  assert.match(helpZh.stdout, /--executor <spec>/);

  const helpEn = spawnSync(process.execPath, [BIN, 'workflow', 'dag', '--help', '--lang', 'en'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(helpEn.status, 0);
  assert.match(helpEn.stdout, /--executor <spec>/);
  assert.ok(!/[\u4e00-\u9fff]/.test(helpEn.stdout), helpEn.stdout);

  assert.equal(AGENT_EXEC_PROTOCOL, 'flow-kit-agent-exec/v1');
});

test('buildWorkflowChildEnv strips host secrets, honors sandbox allowlist and executor scope, and resolves MCP policy', () => {
  const dir = makeTmp('child-env-unit-');
  const fakeBase = {
    PATH: process.env.PATH || '/usr/bin',
    AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
    GITHUB_TOKEN: 'ghp-secret-value',
    DATABASE_URL: 'postgres://user:pass@localhost/db',
    ANTHROPIC_API_KEY: 'sk-ant-test',
    OPENAI_API_KEY: 'sk-openai-test',
    CUSTOM_BUILD_FLAG: 'enabled',
    CUSTOM_STRIP_TARGET: 'should-strip',
  };

  // 1. 默认无项目 MCP 文件时回退内置模板，script/json-stdio 剥离所有敏感变量与 LLM Key
  assert.equal(resolveMcpToolPolicyPath(dir, fakeBase), MCP_TEMPLATE);
  for (const kind of ['script', 'json-stdio']) {
    const env = buildWorkflowChildEnv({ target: dir, baseEnv: fakeBase, executorKind: kind });
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.DATABASE_URL, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CUSTOM_BUILD_FLAG, undefined);
    assert.equal(env.PATH, fakeBase.PATH);
    assert.equal(env.FLOW_KIT_PROJECT_ROOT, path.resolve(dir));
    assert.equal(env.FLOW_KIT_MCP_TOOL_POLICY, MCP_TEMPLATE);
  }

  // 2. claude / codex 执行器最小放行各自认证键，其余宿主凭据仍剥离
  const claudeEnv = buildWorkflowChildEnv({ target: dir, baseEnv: fakeBase, executorKind: 'claude' });
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, 'sk-ant-test');
  assert.equal(claudeEnv.OPENAI_API_KEY, undefined);
  assert.equal(claudeEnv.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(claudeEnv.GITHUB_TOKEN, undefined);

  const codexEnv = buildWorkflowChildEnv({ target: dir, baseEnv: fakeBase, executorKind: 'codex' });
  assert.equal(codexEnv.OPENAI_API_KEY, 'sk-openai-test');
  assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(codexEnv.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(codexEnv.GITHUB_TOKEN, undefined);

  // 3. 项目级 .flow-kit/mcp/servers.json 优先，sandbox.json passEnv/stripEnv 生效
  const projectPolicy = path.join(dir, MCP_PROJECT_REL);
  fs.mkdirSync(path.dirname(projectPolicy), { recursive: true });
  fs.writeFileSync(projectPolicy, '{"servers":{}}', 'utf8');

  const sandboxFile = path.join(dir, SANDBOX_CONFIG_REL);
  fs.mkdirSync(path.dirname(sandboxFile), { recursive: true });
  fs.writeFileSync(sandboxFile, JSON.stringify({
    version: 1,
    passEnv: ['PATH', 'CUSTOM_BUILD_FLAG'],
    stripEnv: ['CUSTOM_STRIP_TARGET'],
  }), 'utf8');

  const customEnv = buildWorkflowChildEnv({ target: dir, baseEnv: fakeBase, executorKind: 'script' });
  assert.equal(customEnv.FLOW_KIT_MCP_TOOL_POLICY, projectPolicy);
  assert.equal(customEnv.CUSTOM_BUILD_FLAG, 'enabled');
  assert.equal(customEnv.CUSTOM_STRIP_TARGET, undefined);
});

test('buildWorkflowChildEnv rebinds stale FLOW_KIT_PROJECT_ROOT and keeps proxy/build env while stripping secrets', () => {
  const dir = makeTmp('child-env-root-');
  const staleRoot = makeTmp('child-env-stale-');
  const baseEnv = {
    PATH: process.env.PATH || '/usr/bin',
    FLOW_KIT_PROJECT_ROOT: staleRoot,
    HTTP_PROXY: 'http://proxy.example:8080',
    HTTPS_PROXY: 'http://alice:s3cr3t@proxy.example:8080',
    NO_PROXY: 'localhost,127.0.0.1',
    SSL_CERT_FILE: '/etc/ssl/corp.pem',
    JAVA_HOME: '/opt/jdk-21',
    GOPATH: '/opt/go',
    VIRTUAL_ENV: '/opt/venv',
    PYTHONPATH: '/opt/python/lib',
    LD_LIBRARY_PATH: '/opt/lib',
    GIT_SSH_COMMAND: 'ssh -i /tmp/key',
    GITHUB_TOKEN: 'fake-for-test',
    AWS_SECRET_ACCESS_KEY: 'fake-for-test',
    SSH_AUTH_SOCK: '/tmp/ssh.sock',
  };

  const env = buildWorkflowChildEnv({ target: dir, baseEnv, executorKind: 'script' });
  assert.equal(env.FLOW_KIT_PROJECT_ROOT, path.resolve(dir));
  assert.equal(env.HTTP_PROXY, baseEnv.HTTP_PROXY);
  assert.equal(env.HTTPS_PROXY, undefined, 'credentialed proxy must be dropped');
  assert.equal(env.NO_PROXY, baseEnv.NO_PROXY);
  assert.equal(env.SSL_CERT_FILE, baseEnv.SSL_CERT_FILE);
  assert.equal(env.JAVA_HOME, baseEnv.JAVA_HOME);
  assert.equal(env.GOPATH, baseEnv.GOPATH);
  assert.equal(env.VIRTUAL_ENV, baseEnv.VIRTUAL_ENV);
  for (const key of ['PYTHONPATH', 'LD_LIBRARY_PATH', 'GIT_SSH_COMMAND']) {
    assert.equal(env[key], undefined, `${key} must be stripped`);
  }
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.SSH_AUTH_SOCK, undefined);

  const overridden = buildWorkflowChildEnv({
    target: dir,
    baseEnv,
    executorKind: 'script',
    extraEnv: { FLOW_KIT_PROJECT_ROOT: '/explicit/root' },
  });
  assert.equal(overridden.FLOW_KIT_PROJECT_ROOT, '/explicit/root');
});

test('createAgentExecutorAdapter spawns child with sanitized env and project MCP policy injected', async () => {
  const dir = initGitRepo('agent-exec-env-');
  const projectPolicy = path.join(dir, MCP_PROJECT_REL);
  fs.mkdirSync(path.dirname(projectPolicy), { recursive: true });
  fs.writeFileSync(projectPolicy, JSON.stringify({ servers: {}, toolPolicy: { mode: 'allow', servers: {} } }), 'utf8');

  const scriptPath = writeAgentScript(dir, '.agents/inspect-env.mjs', `
    import fs from 'node:fs';
    fs.readFileSync(0, 'utf8');
    console.log(JSON.stringify({
      ok: true,
      summary: 'env inspected',
      outputs: {
        hasAwsSecret: Object.prototype.hasOwnProperty.call(process.env, 'AWS_SECRET_ACCESS_KEY'),
        hasGhToken: Object.prototype.hasOwnProperty.call(process.env, 'GITHUB_TOKEN'),
        policyPath: process.env.FLOW_KIT_MCP_TOOL_POLICY || null,
        projectRoot: process.env.FLOW_KIT_PROJECT_ROOT || null,
        agentRole: process.env.FLOW_KIT_AGENT_ROLE || null,
        nodeRole: process.env.FLOW_KIT_NODE_ROLE || null,
      },
    }));
  `);

  const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
  const prevGh = process.env.GITHUB_TOKEN;
  const prevPolicy = process.env.FLOW_KIT_MCP_TOOL_POLICY;
  try {
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-aws-leak';
    process.env.GITHUB_TOKEN = 'secret-gh-leak';
    delete process.env.FLOW_KIT_MCP_TOOL_POLICY;

    const adapter = createAgentExecutorAdapter(
      `stdio:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
      { target: dir },
    );
    const engine = new DagEngine({
      target: dir,
      dag: {
        name: 'env-isolation',
        nodes: [{ id: 'inspect', role: 'coder', action: 'work-order', dependsOn: [] }],
      },
      agentExecutor: adapter,
    });
    const run = await engine.run();
    assert.equal(run.status, RUN_STATUS.COMPLETED);
    const outs = run.nodes.inspect.outputs;
    assert.equal(outs.hasAwsSecret, false);
    assert.equal(outs.hasGhToken, false);
    assert.equal(outs.policyPath, projectPolicy);
    assert.equal(outs.projectRoot, path.resolve(dir));
    assert.equal(outs.agentRole, 'coder');
    assert.equal(outs.nodeRole, 'coder');
  } finally {
    if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevPolicy === undefined) delete process.env.FLOW_KIT_MCP_TOOL_POLICY;
    else process.env.FLOW_KIT_MCP_TOOL_POLICY = prevPolicy;
  }
});

test('multi-model-family executor routing: gemini spec, routing priority, and per-node env isolation', async () => {
  assert.deepEqual(parseExecutorSpec('gemini'), { kind: 'gemini' });
  const geminiCli = buildHostCliInvocation('gemini', { prompt: 'hello', model: 'gemini-2.5-pro' });
  assert.equal(geminiCli.command, 'gemini');
  assert.deepEqual(geminiCli.args, ['--output-format', 'json', '-m', 'gemini-2.5-pro']);

  const geminiEnv = buildWorkflowChildEnv({
    target: makeTmp('gemini-env-'),
    baseEnv: {
      PATH: process.env.PATH || '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ant-only',
      OPENAI_API_KEY: 'sk-oai-only',
      GEMINI_API_KEY: 'gem-key-only',
    },
    executorKind: 'gemini',
  });
  assert.equal(geminiEnv.GEMINI_API_KEY, 'gem-key-only');
  assert.equal(geminiEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(geminiEnv.OPENAI_API_KEY, undefined);

  // parseExecutorRouting supports auto, inline family/role maps, and rejects malformed specs
  const dir = initGitRepo('multi-exec-route-');
  const dispatchCfg = loadDispatchConfig(dir);
  const autoRouting = parseExecutorRouting('auto', { dispatchConfig: dispatchCfg });
  assert.equal(autoRouting.mode, 'routing');
  assert.equal(autoRouting.byFamily.claude.kind, 'claude');
  assert.equal(autoRouting.byFamily.openai.kind, 'codex');
  assert.equal(autoRouting.byFamily.gemini.kind, 'gemini');

  const inlineRouting = parseExecutorRouting('claude=claude,openai=codex,role:reviewer=gemini,default=claude');
  assert.equal(resolveNodeExecutor({ id: 'n1', role: 'coder', model: 'gpt-4o' }, inlineRouting).matchedBy, 'family');
  assert.equal(resolveNodeExecutor({ id: 'n1', role: 'coder', model: 'gpt-4o' }, inlineRouting).parsedSpec.kind, 'codex');
  assert.equal(resolveNodeExecutor({ id: 'n2', role: 'reviewer', model: 'claude-sonnet' }, inlineRouting).matchedBy, 'role');
  assert.equal(resolveNodeExecutor({ id: 'n2', role: 'reviewer', model: 'claude-sonnet' }, inlineRouting).parsedSpec.kind, 'gemini');
  assert.equal(resolveNodeExecutor({ id: 'n3', role: 'reviewer', executor: 'codex' }, inlineRouting).matchedBy, 'node');
  assert.equal(resolveNodeExecutor({ id: 'n3', role: 'reviewer', executor: 'codex' }, inlineRouting).parsedSpec.kind, 'codex');

  const noDefault = parseExecutorRouting('claude=claude');
  const unrouted = resolveNodeExecutor({ id: 'n4', role: 'coder', model: 'gemini-pro' }, noDefault);
  assert.equal(unrouted.ok, false);
  assert.equal(unrouted.code, 'NO_EXECUTOR_ROUTE');

  assert.throws(() => parseExecutorRouting('broken-route='), { code: 'BAD_ARGS' });

  // End-to-end heterogeneous DAG run using two distinct cmd: adapters via family routing
  const claudeStub = writeAgentScript(dir, '.agents/stub-claude.mjs', `
    import fs from 'node:fs';
    const env = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify({
      ok: true,
      summary: 'claude-stub:' + env.dispatch.modelFamily,
      outputs: { stub: 'claude', matchedBy: env.dispatch.matchedBy, executorKind: process.env.FLOW_KIT_EXECUTOR_KIND },
      touchedFiles: [],
    }));
  `);
  const geminiStub = writeAgentScript(dir, '.agents/stub-gemini.mjs', `
    import fs from 'node:fs';
    const env = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify({
      ok: true,
      summary: 'gemini-stub:' + env.dispatch.modelFamily,
      outputs: { stub: 'gemini', matchedBy: env.dispatch.matchedBy, executorKind: process.env.FLOW_KIT_EXECUTOR_KIND },
      touchedFiles: [],
    }));
  `);

  const routeSpec = [
    `claude=cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(claudeStub)}`,
    `gemini=cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(geminiStub)}`,
  ].join(';');

  const adapter = createAgentExecutorAdapter(routeSpec, { target: dir });
  const dagEngine = new DagEngine({
    target: dir,
    dag: {
      name: 'hetero-route-dag',
      nodes: [
        { id: 'impl', role: 'coder', action: 'work-order', model: 'claude-3-7-sonnet', dependsOn: [] },
        { id: 'rev', role: 'reviewer', action: 'work-order', model: 'gemini-2.5-pro', dependsOn: ['impl'] },
      ],
    },
    agentExecutor: adapter,
  });
  const res = await dagEngine.run();
  assert.equal(res.status, RUN_STATUS.COMPLETED);
  assert.equal(res.nodes.impl.outputs.stub, 'claude');
  assert.equal(res.nodes.impl.outputs.matchedBy, 'family');
  assert.equal(res.nodes.impl.executorMeta.modelFamily, 'claude');
  assert.equal(res.nodes.rev.outputs.stub, 'gemini');
  assert.equal(res.nodes.rev.outputs.matchedBy, 'family');
  assert.equal(res.nodes.rev.executorMeta.modelFamily, 'gemini');
});

test('DagEngine run-script node runs with sanitized env and auto-injected MCP policy', async () => {
  const dir = initGitRepo('dag-script-env-');
  const projectPolicy = path.join(dir, MCP_PROJECT_REL);
  fs.mkdirSync(path.dirname(projectPolicy), { recursive: true });
  fs.writeFileSync(projectPolicy, '{"servers":{}}', 'utf8');

  writeAgentScript(dir, 'scripts/check-env.mjs', `
    if (process.env.GITHUB_TOKEN || process.env.AWS_SECRET_ACCESS_KEY) {
      console.error('SECRET_LEAKED');
      process.exit(2);
    }
    if (!process.env.FLOW_KIT_MCP_TOOL_POLICY || !process.env.FLOW_KIT_PROJECT_ROOT || !process.env.FLOW_KIT_AGENT_ROLE) {
      console.error('MISSING_CONTEXT_ENV');
      process.exit(3);
    }
  `);

  const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
  const prevGh = process.env.GITHUB_TOKEN;
  const prevPolicy = process.env.FLOW_KIT_MCP_TOOL_POLICY;
  try {
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-aws-leak';
    process.env.GITHUB_TOKEN = 'secret-gh-leak';
    delete process.env.FLOW_KIT_MCP_TOOL_POLICY;

    const engine = new DagEngine({
      target: dir,
      dag: {
        name: 'script-env-isolation',
        nodes: [{
          id: 'script-check',
          role: 'tester',
          action: 'run-script',
          command: `${JSON.stringify(process.execPath)} scripts/check-env.mjs`,
          dependsOn: [],
        }],
      },
    });
    const run = await engine.run();
    assert.equal(run.status, RUN_STATUS.COMPLETED);
  } finally {
    if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevPolicy === undefined) delete process.env.FLOW_KIT_MCP_TOOL_POLICY;
    else process.env.FLOW_KIT_MCP_TOOL_POLICY = prevPolicy;
  }
});

test('createAgentExecutorAdapter degrades non-critical tier on budgetDegraded while preserving reviewer tier and usage metrics', async () => {
  const dir = initGitRepo('agent-exec-budget-degrade-');
  const scriptPath = writeAgentScript(dir, '.agents/capture-tier.mjs', `
    import fs from 'node:fs';
    const env = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify({
      ok: true,
      summary: 'tier=' + env.dispatch.tier,
      usage: { totalTokens: 120, costUsd: 0.01 },
      outputs: { tier: env.dispatch.tier, degraded: env.dispatch.budgetDegraded, kind: env.kind },
      touchedFiles: [],
    }));
  `);
  const adapter = createAgentExecutorAdapter(`cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`, { target: dir });

  const coderRes = await adapter({ id: 'c1', role: 'coder', action: 'work-order' }, { runId: 'r1', budgetDegraded: true });
  assert.equal(coderRes.ok, true);
  assert.equal(coderRes.outputs.tier, 'fast'); // standard -> fast
  assert.equal(coderRes.outputs.degraded, true);
  assert.equal(coderRes.executorMeta.budgetDegraded, true);
  assert.equal(coderRes.usage.totalTokens, 120);

  const reviewerRes = await adapter({ id: 'rev1', role: 'reviewer', action: 'work-order' }, { runId: 'r1', budgetDegraded: true });
  assert.equal(reviewerRes.ok, true);
  assert.equal(reviewerRes.outputs.tier, 'pro'); // reviewer stays pro
  assert.equal(reviewerRes.outputs.degraded, false);

  const resolverRes = await adapter({ id: 'res1', role: 'coder', action: 'resolve-conflict' }, { runId: 'r1', budgetDegraded: false });
  assert.equal(resolverRes.ok, true);
  assert.equal(resolverRes.outputs.kind, 'resolve-conflict');
});

test('extractProviderUsage and normalizeAgentReceipt extract real usage from claude/gemini/codex outer envelopes', async () => {
  // 1. Claude outer envelope + snake_case usage + total_cost_usd
  const claudeEnvelope = JSON.stringify({
    type: 'result',
    result: '```json\n{"ok":true,"summary":"implemented module","touchedFiles":[]}\n```',
    usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 450 },
    total_cost_usd: 0.042,
  });
  const claudeUsage = extractProviderUsage('claude', claudeEnvelope);
  assert.deepEqual(claudeUsage, {
    inputTokens: 1200,
    outputTokens: 450,
    totalTokens: 1950,
    costUsd: 0.042,
  });
  const claudeOuter = JSON.parse(claudeEnvelope);
  const claudeNorm = normalizeAgentReceipt(claudeOuter.result, { fallbackUsage: claudeUsage });
  assert.equal(claudeNorm.ok, true);
  assert.equal(claudeNorm.usage.totalTokens, 1950);
  assert.equal(claudeNorm.usage.costUsd, 0.042);

  // 2. Gemini stats.models multi-model token aggregation
  const geminiEnvelope = JSON.stringify({
    response: '{"ok":true,"summary":"reviewed","touchedFiles":[]}',
    stats: {
      models: {
        'gemini-2.5-pro': { tokens: { prompt: 800, candidates: 200, total: 1000 } },
        'gemini-2.5-flash': { tokens: { prompt: 100, candidates: 50, total: 150 } },
      },
      costUsd: 0.018,
    },
  });
  const geminiUsage = extractProviderUsage('gemini', geminiEnvelope);
  assert.deepEqual(geminiUsage, {
    inputTokens: 900,
    outputTokens: 250,
    totalTokens: 1150,
    costUsd: 0.018,
  });

  // 3. Codex JSONL stream (item.completed + turn.completed usage)
  const codexJsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true,"summary":"codex done","touchedFiles":[]}' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 120 } }),
  ].join('\n');
  const codexUsage = extractProviderUsage('codex', codexJsonl);
  assert.deepEqual(codexUsage, {
    inputTokens: 600,
    outputTokens: 120,
    totalTokens: 720,
  });

  // 4. End-to-end: json-stdio / outer cost_usd flows into DagEngine budgetState and triggers hard budget stop
  const dir = initGitRepo('agent-exec-usage-budget-');
  const scriptPath = writeAgentScript(dir, '.agents/mock-provider-usage.mjs', `
    import fs from 'node:fs';
    fs.readFileSync(0, 'utf8');
    console.log(JSON.stringify({
      ok: true,
      summary: 'step done',
      touchedFiles: [],
      usage: { input_tokens: 600, output_tokens: 500 },
      total_cost_usd: 0.09,
    }));
  `);
  const executor = createAgentExecutorAdapter(`cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`, { target: dir });
  const engine = new DagEngine({
    target: dir,
    agentExecutor: executor,
    budget: { maxTokens: 1000, degradeAtRatio: 0.8 },
    dag: {
      name: 'provider-usage-budget-e2e',
      nodes: [
        { id: 'n1', role: 'coder', action: 'work-order', dependsOn: [] },
        { id: 'n2', role: 'reviewer', action: 'work-order', dependsOn: ['n1'] },
      ],
    },
  });
  const runRes = await engine.run();
  assert.equal(runRes.status, RUN_STATUS.SUSPENDED);
  assert.equal(runRes.budget.state.exceeded, true);
  assert.equal(runRes.budget.state.tokensUsed, 1100);
  assert.equal(runRes.budget.state.costUsd, 0.09);
  assert.equal(runRes.nodes.n2.status, NODE_STATUS.READY);
  assert.equal(runRes.nodes.n2.attempts, 0);
});

test('H7: tokenizeCommandLine splits quote-aware argv and rejects unescaped shell metacharacters', () => {
  // 正常命令 + 引号参数 → 干净 argv
  assert.deepEqual(
    tokenizeCommandLine(`node --flag "two words" 'single piece' bare`),
    ['node', '--flag', 'two words', 'single piece', 'bare'],
  );
  // rm -rf 注入串：`;` 与管道等未加引号元字符一律拒绝
  assert.throws(() => tokenizeCommandLine('node script.mjs; rm -rf /'), /Shell metacharacter/);
  assert.throws(() => tokenizeCommandLine('node a.js | cat'), /Shell metacharacter/);
  assert.throws(() => tokenizeCommandLine('node a.js > /etc/passwd'), /Shell metacharacter/);
  assert.throws(() => tokenizeCommandLine('node `cmd`'), /Shell metacharacter/);
  assert.throws(() => tokenizeCommandLine('node $HOME'), /Shell metacharacter/);
  // 引号内的元字符是字面量，不拒绝
  assert.deepEqual(tokenizeCommandLine(`node "a;b"`), ['node', 'a;b']);
  // 未闭合引号与空命令拒绝
  assert.throws(() => tokenizeCommandLine('node "unclosed'), /Unterminated quote/);
  assert.throws(() => tokenizeCommandLine('   '), /must not be empty/);
});

test('H7: json-stdio executor runs tokenized argv without a shell and rejects injection commands', async () => {
  const dir = initGitRepo('exec-h7-');
  const scriptPath = writeAgentScript(dir, '.agents/tmp-h7.mjs', `
    import fs from 'node:fs';
    fs.readFileSync(0, 'utf8');
    console.log(JSON.stringify({ ok: true, summary: 'ran tokenized' }));
  `);
  // 通过 DagEngine + agentExecutor 走真实 spawn 路径（cmd: 前缀 → json-stdio kind）
  const { DagEngine, RUN_STATUS, NODE_STATUS } = await import('../src/workflow/dag-engine.mjs');
  const adapter = createAgentExecutorAdapter(`cmd:${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`, {
    target: dir,
  });
  const engine = new DagEngine({
    target: dir,
    dag: { name: 'h7-ok', nodes: [{ id: 'n1', role: 'coder', action: 'work-order' }] },
    agentExecutor: adapter,
  });
  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.COMPLETED);
  assert.equal(res.nodes.n1.status, NODE_STATUS.COMPLETED);

  // 注入命令串必须被拒（不产生子进程副作用）
  const malicious = `cmd:${JSON.stringify(process.execPath)}; rm -rf ${JSON.stringify(dir)}`;
  const badAdapter = createAgentExecutorAdapter(malicious, { target: dir });
  const badEngine = new DagEngine({
    target: dir,
    dag: { name: 'h7-bad', nodes: [{ id: 'n1', role: 'coder', action: 'work-order' }] },
    agentExecutor: badAdapter,
  });
  const badRes = await badEngine.run();
  assert.equal(badRes.status, RUN_STATUS.FAILED, 'injection command must fail the run');
  assert.equal(badRes.nodes.n1.status, NODE_STATUS.FAILED);
});

test('agent-executor unit: validateWindowsArgv rejects quote/metacharacter tokens and passes plain tokens', () => {
  assert.equal(validateWindowsArgv(['node', 'script.mjs', '--flag=1']), null);
  assert.ok(validateWindowsArgv(['echo', `he'llo`]));
  assert.ok(validateWindowsArgv(['echo', '"quoted"']));
  assert.ok(validateWindowsArgv(['echo', '%PATH%']));
  assert.ok(validateWindowsArgv(['echo', 'a&b']));
  assert.ok(validateWindowsArgv(['echo', 'a\x01b']));
});

test('agent-executor unit: resolveWindowsExecutable finds PATH shim and passes absolute paths through', { skip: process.platform !== 'win32' }, () => {
  const dir = makeTmp('exec-resolve-');
  fs.writeFileSync(path.join(dir, 'faketool.cmd'), '@echo off\r\n', 'utf8');
  const prevPath = process.env.PATH;
  try {
    process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
    const resolved = resolveWindowsExecutable('faketool');
    assert.ok(resolved);
    assert.equal(path.basename(resolved).toLowerCase(), 'faketool.cmd');
    assert.equal(resolveWindowsExecutable(path.join(dir, 'faketool.cmd')), path.join(dir, 'faketool.cmd'));
    assert.equal(resolveWindowsExecutable('definitely-not-a-real-tool-xyz'), null);
  } finally {
    process.env.PATH = prevPath;
  }
});

test('DagEngine + agentExecutor: win32 json-stdio resolves bare command via PATH', { skip: process.platform !== 'win32' }, async () => {
  const dir = initGitRepo('exec-win32-json-');
  const binDir = path.join(dir, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, 'fake-agent.cmd'),
    '@echo off\r\necho {"ok":true,"summary":"fake json-stdio ran"}\r\n',
    'utf8',
  );
  const prevPath = process.env.PATH;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    const adapter = createAgentExecutorAdapter('cmd:fake-agent', { target: dir, timeoutMs: 60000 });
    const engine = new DagEngine({
      target: dir,
      dag: { name: 'win32-json-path', nodes: [{ id: 'impl', role: 'coder', action: 'work-order' }] },
      agentExecutor: adapter,
    });
    const res = await engine.run();
    assert.equal(res.status, RUN_STATUS.COMPLETED);
  } finally {
    process.env.PATH = prevPath;
  }
});
