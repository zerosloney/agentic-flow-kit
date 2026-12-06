import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import {
  WORKFLOW_MCP_SERVER_NAME,
  WORKFLOW_MCP_TOOLS,
  WORKFLOW_MCP_RESOURCES,
  createWorkflowMcpServer,
  serveWorkflowMcpStdio,
} from '../src/workflow/mcp-server.mjs';
import { TicketRouter, PERSPECTIVES } from '../src/workflow/ticket-router.mjs';
import { createPrescription, savePrescriptionStore } from '../src/workflow/prescription-flywheel.mjs';
import { saveHealingRecord } from '../src/workflow/self-healing.mjs';
import { MCP_GATEWAY_CONFIG_REL, MCP_AUDIT_LOG_REL } from '../src/install/mcp-gateway.mjs';
import { MCP_PROJECT_REL } from '../src/install/mcp.mjs';
import { buildWorkflowChildEnv } from '../src/workflow/child-env.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function setupWorkflowFixture({ withGit = false } = {}) {
  const dir = makeTmp('wf-mcp-');
  if (withGit) {
    spawnSync('git', ['init', '-q'], { cwd: dir });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
    spawnSync('git', ['add', 'README.md'], { cwd: dir });
    spawnSync('git', ['commit', '-qm', 'init'], { cwd: dir });
  }

  const runId = 'run-mcp-001';
  const runsDir = path.join(dir, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, `${runId}.json`),
    JSON.stringify({
      runId,
      pipeline: 'feature-delivery',
      status: 'COMPLETED',
      startedAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:05:00.000Z',
      finishedAt: '2026-12-01T10:05:00.000Z',
      nodes: {
        coder: { id: 'coder', role: 'coder', status: 'COMPLETED', attempts: 1 },
        tester: { id: 'tester', role: 'tester', status: 'COMPLETED', attempts: 1 },
      },
    }, null, 2),
  );

  // Upstream ticket with sensitive credential string to verify scrubbing + distillation
  const router = new TicketRouter();
  const ticket = router.assembleTicket({
    runId,
    node: { id: 'coder', role: 'coder', title: 'Implement auth' },
  });
  ticket.deliverables = {
    summary: 'Implemented token validator with secret ghp_1234567890abcdef1234567890abcdef1234',
    artifacts: ['src/auth.mjs'],
    touchedFiles: ['src/auth.mjs'],
    diff: '+export function verifyToken(t) { return Boolean(t); }\n+const leaked = "sk-abcdefghijklmnop1234567890";\n',
    evidence: { testsPassed: true },
  };
  router.saveTicket(dir, runId, ticket);

  // Prescription + healing record fixtures
  const rx1 = createPrescription({
    category: 'test-failure',
    module: 'auth',
    failurePattern: 'AssertionError Expected auth check strictly equal false',
    rootCause: 'Empty token edge case returned true',
    actionableFix: 'Return false when token string is empty',
    targetFiles: ['src/auth.mjs'],
    confidence: 0.9,
  });
  const rx2 = createPrescription({
    category: 'syntax',
    module: 'billing',
    failurePattern: 'SyntaxError unexpected token in billing',
    rootCause: 'Trailing bracket mismatch',
    actionableFix: 'Fix closing brace',
    targetFiles: ['src/billing.mjs'],
    confidence: 0.45,
  });
  savePrescriptionStore(dir, [rx1, rx2]);

  saveHealingRecord(dir, runId, {
    targetNodeId: 'coder',
    attempt: 1,
    status: 'HEALED',
    category: 'ASSERTION_OR_TEST_FAILURE',
    createdAt: '2026-12-01T10:02:00.000Z',
  });

  return { dir, runId };
}

test('workflow MCP server handles JSON-RPC lifecycle, resources, and all 6 read-only tools', async () => {
  const { dir, runId } = setupWorkflowFixture({ withGit: true });
  const srv = createWorkflowMcpServer({ target: dir, role: 'independent-reviewer' });

  const init = await srv.handleRequest({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  assert.equal(init.id, 0);
  assert.equal(init.result.serverInfo.name, WORKFLOW_MCP_SERVER_NAME);
  assert.ok(init.result.capabilities.tools);
  assert.ok(init.result.capabilities.resources);

  const ping = await srv.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(ping.result, {});

  const badMethod = await srv.handleRequest({ jsonrpc: '2.0', id: 3, method: 'unknown/method' });
  assert.equal(badMethod.error.code, -32601);

  const list = await srv.handleRequest({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.deepEqual(
    list.result.tools.map((t) => t.name).sort(),
    [
      'dag_plan_preview',
      'dag_status',
      'gate_check',
      'heal_diagnose',
      'prescriptions_query',
      'ticket_distill',
      'worktree_list',
    ],
  );
  assert.ok(WORKFLOW_MCP_TOOLS.length >= 10);

  // 1. dag_status (list & runId + path traversal check)
  const dagList = JSON.parse(
    (await srv.handleRequest({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dag_status', arguments: {} } }))
      .result.content[0].text,
  );
  assert.equal(dagList.total, 1);
  assert.equal(dagList.runs[0].runId, runId);

  const dagDetail = JSON.parse(
    (await srv.handleRequest({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'dag_status', arguments: { runId } } }))
      .result.content[0].text,
  );
  assert.equal(dagDetail.nodeCounts.completed, 2);

  const dagBadId = await srv.handleRequest({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'dag_status', arguments: { runId: '../../etc/passwd' } },
  });
  assert.equal(dagBadId.result.isError, true);

  // 2. ticket_distill (perspective projection + secret scrubbing + budget clamping)
  const distilledRes = JSON.parse(
    (await srv.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'ticket_distill', arguments: { runId, role: 'tester', maxChars: 2000 } },
    })).result.content[0].text,
  );
  assert.equal(distilledRes.targetRole, 'tester');
  assert.equal(distilledRes.budgetLimit, 2000);
  assert.equal(distilledRes.distilled.perspective, PERSPECTIVES.TESTER_FOCUS);
  const serializedDistill = JSON.stringify(distilledRes.distilled);
  assert.ok(!serializedDistill.includes('ghp_1234567890abcdef1234567890abcdef1234'), 'secret must be scrubbed');
  assert.ok(!serializedDistill.includes('sk-abcdefghijklmnop1234567890'), 'secret must be scrubbed');

  // 3. heal_diagnose
  const healRes = JSON.parse(
    (await srv.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'heal_diagnose',
        arguments: {
          runId,
          errorText: 'AssertionError: Expected auth check to strictly equal false at src/auth.mjs:1',
          topK: 2,
        },
      },
    })).result.content[0].text,
  );
  assert.equal(healRes.classification.category, 'ASSERTION_OR_TEST_FAILURE');
  assert.equal(healRes.healingRecords.length, 1);
  assert.ok(healRes.matchedPrescriptions.length >= 1);
  assert.equal(healRes.matchedPrescriptions[0].module, 'auth');

  // 4. prescriptions_query
  const rxRes = JSON.parse(
    (await srv.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'prescriptions_query', arguments: { category: 'test-failure', minConfidence: 0.5 } },
    })).result.content[0].text,
  );
  assert.equal(rxRes.total, 1);
  assert.equal(rxRes.prescriptions[0].module, 'auth');

  // 5. worktree_list
  const wtRes = JSON.parse(
    (await srv.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'worktree_list', arguments: { runId } },
    })).result.content[0].text,
  );
  assert.equal(wtRes.runId, runId);
  assert.ok(Array.isArray(wtRes.worktrees));
  assert.ok(wtRes.record);

  // 6. gate_check (verify zero audit writes by default)
  const gateRes = JSON.parse(
    (await srv.handleRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'gate_check', arguments: { runId } },
    })).result.content[0].text,
  );
  assert.equal(typeof gateRes.passed, 'boolean');
  assert.ok(Array.isArray(gateRes.guards));
  assert.equal(gateRes.dagCi.runId, runId);
  assert.equal(fs.existsSync(path.join(dir, MCP_AUDIT_LOG_REL)), false, 'default mode must not write audit log');

  // Unknown probe names must surface as tool errors, not a vacuous APPROVED verdict.
  const badProbeRes = await srv.handleRequest({
    jsonrpc: '2.0',
    id: 16,
    method: 'tools/call',
    params: { name: 'gate_check', arguments: { probes: ['does-not-exist'] } },
  });
  assert.equal(badProbeRes.result.isError, true);
  const badProbeBody = JSON.parse(badProbeRes.result.content[0].text);
  assert.equal(badProbeBody.code, 'BAD_GATE_USAGE');

  // Resources list & read
  const resList = await srv.handleRequest({ jsonrpc: '2.0', id: 13, method: 'resources/list' });
  assert.equal(resList.result.resources.length, WORKFLOW_MCP_RESOURCES.length);

  const rolesRes = await srv.handleRequest({
    jsonrpc: '2.0',
    id: 14,
    method: 'resources/read',
    params: { uri: 'flow-kit://roles' },
  });
  const rolesBody = JSON.parse(rolesRes.result.contents[0].text);
  assert.ok(rolesBody.roles['independent-reviewer']);
  assert.equal(rolesBody.aliases.implementer, 'coder');

  const badRes = await srv.handleRequest({
    jsonrpc: '2.0',
    id: 15,
    method: 'resources/read',
    params: { uri: 'flow-kit://missing' },
  });
  assert.equal(badRes.error.code, -32602);
});

test('dag_status listing excludes .tmp snapshots, sorts by updatedAt desc, and clamps limit', async () => {
  const dir = makeTmp('wf-mcp-dag-list-');
  const runsDir = path.join(dir, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const snapshot = (runId, updatedAt) => JSON.stringify({
    runId,
    status: 'COMPLETED',
    updatedAt,
    nodes: { a: { status: 'COMPLETED' } },
  });
  fs.writeFileSync(path.join(runsDir, 'old.json'), snapshot('run-old', '2026-12-01T09:00:00.000Z'));
  fs.writeFileSync(path.join(runsDir, 'new.json'), snapshot('run-new', '2026-12-01T11:00:00.000Z'));
  fs.writeFileSync(path.join(runsDir, 'mid.json'), snapshot('run-mid', '2026-12-01T10:00:00.000Z'));
  fs.writeFileSync(path.join(runsDir, 'tmp.tmp.json'), snapshot('run-tmp', '2026-12-01T12:00:00.000Z'));

  const srv = createWorkflowMcpServer({ target: dir, role: 'independent-reviewer' });
  const listed = JSON.parse(
    (await srv.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'dag_status', arguments: { limit: 2 } },
    })).result.content[0].text,
  );
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.runs.map((r) => r.runId), ['run-new', 'run-mid']);

  const clamped = JSON.parse(
    (await srv.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'dag_status', arguments: { limit: -1 } },
    })).result.content[0].text,
  );
  assert.equal(clamped.total, 1);
  assert.equal(clamped.runs[0].runId, 'run-new');
});

test('workflow MCP server enforces RBAC, toolPolicy, anti-escalation, and optional audit recording', async () => {
  const { dir, runId } = setupWorkflowFixture();

  // Planner (alias -> architect) allowed all 7 readonly tools
  const plannerSrv = createWorkflowMcpServer({ target: dir, role: 'planner' });
  assert.equal(plannerSrv.role, 'architect');
  assert.equal(plannerSrv.listAllowedTools().length, 7);

  // Project mcp-gateway.json explicit deny on gate_check for reviewer
  fs.mkdirSync(path.join(dir, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, MCP_GATEWAY_CONFIG_REL),
    JSON.stringify({
      roles: {
        reviewer: {
          deny: ['gate_check'],
        },
      },
    }),
  );

  // Even if tool arguments pass role: 'governor', server keeps bound RBAC role 'reviewer'
  const restrictedSrv = createWorkflowMcpServer({ target: dir, role: 'reviewer', record: true });
  const visibleTools = restrictedSrv.listAllowedTools().map((t) => t.name);
  assert.equal(visibleTools.includes('gate_check'), false);

  const deniedCall = await restrictedSrv.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'gate_check', arguments: { role: 'governor', strict: false } },
  });
  assert.equal(deniedCall.error.code, -32604);

  const unknownTool = await restrictedSrv.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'nonexistent_tool', arguments: {} },
  });
  assert.equal(unknownTool.error.code, -32602);

  // Audit log was recorded because record: true was set
  const auditPath = path.join(dir, MCP_AUDIT_LOG_REL);
  assert.equal(fs.existsSync(auditPath), true);
  const auditLines = fs.readFileSync(auditPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(auditLines.length, 1);
  assert.equal(auditLines[0].tool, 'gate_check');
  assert.equal(auditLines[0].role, 'reviewer');

  // FLOW_KIT_MCP_TOOL_POLICY whitelist restricts tools/list and tools/call
  const policyFile = path.join(dir, '.flow-kit-policy.json');
  fs.writeFileSync(policyFile, JSON.stringify({
    toolPolicy: { mode: 'allow', servers: { [WORKFLOW_MCP_SERVER_NAME]: ['dag_status'] } },
  }));
  const prevPolicyEnv = process.env.FLOW_KIT_MCP_TOOL_POLICY;
  try {
    process.env.FLOW_KIT_MCP_TOOL_POLICY = policyFile;
    const policySrv = createWorkflowMcpServer({ target: dir, role: 'coder' });
    assert.deepEqual(policySrv.listAllowedTools().map((t) => t.name), ['dag_status']);
    const blockedByPolicy = await policySrv.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'ticket_distill', arguments: { runId } },
    });
    assert.equal(blockedByPolicy.error.code, -32604);
  } finally {
    if (prevPolicyEnv === undefined) delete process.env.FLOW_KIT_MCP_TOOL_POLICY;
    else process.env.FLOW_KIT_MCP_TOOL_POLICY = prevPolicyEnv;
  }
});

test('serveWorkflowMcpStdio parses JSON lines, handles parse errors, and suppresses notifications', async () => {
  const { dir } = setupWorkflowFixture();
  const input = new PassThrough();
  const output = new PassThrough();
  let stdoutText = '';
  output.on('data', (chunk) => {
    stdoutText += chunk.toString('utf8');
  });

  const done = serveWorkflowMcpStdio({ target: dir, role: 'independent-reviewer', input, output });
  input.write('{bad json\n');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  // 无 id 即 notification：method 不以 notifications/ 开头同样不得回包。
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ping' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  input.end();

  const exitCode = await done;
  assert.equal(exitCode, 0);
  const lines = stdoutText.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].error.code, -32700);
  assert.equal(lines[1].id, 1);
  assert.deepEqual(lines[1].result, {});
});

test('CLI flow-kit mcp serve runs stdio MCP session and provides localized help', () => {
  const { dir, runId } = setupWorkflowFixture();
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dag_status', arguments: { runId } } },
  ].map((r) => JSON.stringify(r)).join('\n');

  const res = spawnSync(process.execPath, [BIN, 'mcp', 'serve', '--target', dir, '--role', 'independent-reviewer'], {
    cwd: dir,
    input: `${requests}\n`,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(res.status, 0, res.stderr);
  const replies = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.length, 3);
  assert.equal(replies[0].result.serverInfo.name, WORKFLOW_MCP_SERVER_NAME);
  assert.equal(replies[1].result.tools.length, 7);
  const dagPayload = JSON.parse(replies[2].result.content[0].text);
  assert.equal(dagPayload.runId, runId);
  assert.equal(dagPayload.status, 'COMPLETED');

  const helpZh = spawnSync(process.execPath, [BIN, 'mcp', 'serve', '--help'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(helpZh.status, 0);
  assert.match(helpZh.stdout, /flow-kit mcp serve/);

  const helpEn = spawnSync(process.execPath, [BIN, 'mcp', 'serve', '--help', '--lang', 'en'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(helpEn.status, 0);
  assert.match(helpEn.stdout, /read-only workflow MCP stdio server/);
  assert.ok(!/[\u4e00-\u9fff]/.test(helpEn.stdout), helpEn.stdout);
});

test('flow-kit mcp serve inherits auto-injected FLOW_KIT_MCP_TOOL_POLICY from buildWorkflowChildEnv', () => {
  const { dir, runId } = setupWorkflowFixture();
  const projectPolicy = path.join(dir, MCP_PROJECT_REL);
  fs.mkdirSync(path.dirname(projectPolicy), { recursive: true });
  fs.writeFileSync(projectPolicy, JSON.stringify({
    servers: {},
    toolPolicy: {
      mode: 'allow',
      servers: {
        [WORKFLOW_MCP_SERVER_NAME]: ['dag_status'],
      },
    },
  }), 'utf8');

  const childEnv = buildWorkflowChildEnv({
    target: dir,
    baseEnv: { ...process.env, FLOW_KIT_MCP_TOOL_POLICY: '' },
    extraEnv: { FLOW_KIT_TEST: '1' },
  });
  assert.equal(childEnv.FLOW_KIT_MCP_TOOL_POLICY, projectPolicy);

  const reqLines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dag_status', arguments: { runId } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gate_check', arguments: {} } }),
  ].join('\n') + '\n';

  const res = spawnSync(process.execPath, [BIN, 'mcp', 'serve', '--role', 'coder', '--target', dir], {
    cwd: dir,
    input: reqLines,
    encoding: 'utf8',
    env: childEnv,
  });
  assert.equal(res.status, 0, res.stderr);
  const replies = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.length, 3);
  assert.equal(replies[1].result.isError, undefined);
  assert.equal(JSON.parse(replies[1].result.content[0].text).runId, runId);
  assert.ok(replies[2].error, 'gate_check must be rejected when toolPolicy allows only dag_status');
  assert.match(replies[2].error.message, /gate_check/);
});

test('workflow MCP server exposes dag_plan_preview and enforces RBAC on dag_approve, dag_reject, and handoff_create', async () => {
  const { dir } = setupWorkflowFixture({ withGit: true });
  const { DagEngine, RUN_STATUS } = await import('../src/workflow/dag-engine.mjs');

  // 1. Create a suspended DAG run awaiting human approval
  const dagDef = {
    name: 'mcp-approval-dag',
    maxConcurrency: 2,
    budget: { maxTokens: 5000 },
    nodes: [
      { id: 'plan', role: 'architect', action: 'noop', dependsOn: [] },
      { id: 'gate', role: 'governor', action: 'human-approval', approval: { prompt: 'Approve via MCP?' }, dependsOn: ['plan'] },
      { id: 'code-a', role: 'coder', action: 'noop', writeScope: ['src/shared/**'], dependsOn: ['gate'] },
      { id: 'code-b', role: 'coder', action: 'noop', writeScope: ['src/shared/index.mjs'], dependsOn: ['gate'] },
    ],
  };

  // Preview via architect (readonly)
  const archSrv = createWorkflowMcpServer({ target: dir, role: 'architect' });
  const previewRes = await archSrv.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dag_plan_preview', arguments: { definition: dagDef } },
  });
  assert.equal(previewRes.result.isError, undefined);
  const previewData = JSON.parse(previewRes.result.content[0].text);
  assert.deepEqual(previewData.approvalNodes, ['gate']);
  assert.equal(previewData.writeScopeConflicts.length, 1);

  const engine = new DagEngine({ target: dir, dag: dagDef, runId: 'run-mcp-approve-1' });
  const susp = await engine.run();
  assert.equal(susp.status, RUN_STATUS.SUSPENDED);

  // 2. RBAC blocks coder & independent-reviewer from calling dag_approve / dag_reject
  const coderSrv = createWorkflowMcpServer({ target: dir, role: 'coder', record: true });
  const coderApprove = await coderSrv.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'dag_approve', arguments: { runId: 'run-mcp-approve-1' } },
  });
  assert.equal(coderApprove.error.code, -32604);

  const revSrv = createWorkflowMcpServer({ target: dir, role: 'independent-reviewer' });
  const revHandoff = await revSrv.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'handoff_create', arguments: { toRole: 'coder', task: 't1', summary: 'nope' } },
  });
  assert.equal(revHandoff.error.code, -32604);

  // 3. coder CAN call handoff_create (fromRole forced to 'coder')
  const handoffRes = await coderSrv.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'handoff_create', arguments: { toRole: 'reviewer', task: 'review-1', summary: 'Implemented feature' } },
  });
  assert.equal(handoffRes.result.isError, undefined);
  const handoffData = JSON.parse(handoffRes.result.content[0].text);
  assert.equal(handoffData.fromRole, 'coder');
  assert.equal(handoffData.toRole, 'reviewer');
  assert.equal(fs.existsSync(path.join(dir, handoffData.file)), true);

  // 4. governor CAN approve via dag_approve, and orchestrator CAN reject via dag_reject
  const govSrv = createWorkflowMcpServer({ target: dir, role: 'governor', record: true });
  const govApprove = await govSrv.handleRequest({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'dag_approve', arguments: { runId: 'run-mcp-approve-1', comment: 'Approved by MCP governor' } },
  });
  assert.equal(govApprove.result.isError, undefined);
  const govData = JSON.parse(govApprove.result.content[0].text);
  assert.equal(govData.decision, 'approved');
  assert.equal(govData.nodeId, 'gate');
  assert.equal(govData.approval.approver, 'governor');

  // Verify audit log recorded both denied and allowed calls
  const auditLines = fs.readFileSync(path.join(dir, MCP_AUDIT_LOG_REL), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(auditLines.some((a) => a.role === 'coder' && a.tool === 'dag_approve' && a.decision !== 'ALLOWED'));
  assert.ok(auditLines.some((a) => a.role === 'governor' && a.tool === 'dag_approve' && a.decision === 'ALLOWED'));

  // Test dag_reject via orchestrator
  const engine2 = new DagEngine({ target: dir, dag: dagDef, runId: 'run-mcp-reject-1' });
  await engine2.run();
  const orchSrv = createWorkflowMcpServer({ target: dir, role: 'orchestrator' });
  const orchReject = await orchSrv.handleRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'dag_reject', arguments: { runId: 'run-mcp-reject-1', comment: 'Blocked by orchestrator' } },
  });
  assert.equal(orchReject.result.isError, undefined);
  const rejData = JSON.parse(orchReject.result.content[0].text);
  assert.equal(rejData.decision, 'rejected');
  assert.equal(rejData.status, RUN_STATUS.REJECTED);
});

test('workflow MCP server arg validators match handler contracts', async () => {
  const { dir, runId } = setupWorkflowFixture({ withGit: true });
  const srv = createWorkflowMcpServer({ target: dir, role: 'independent-reviewer' });
  const call = (id, name, args) => srv.handleRequest({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

  // dag_status: runId '' 是合法的"列出模式"
  const listByEmptyRunId = JSON.parse((await call(1, 'dag_status', { runId: '' })).result.content[0].text);
  assert.equal(listByEmptyRunId.total, 1);
  assert.equal(listByEmptyRunId.runs[0].runId, runId);

  // heal_diagnose: topK 0 可被接受（handler 回退默认，不视为类型违约）
  const healTopK0 = JSON.parse((await call(2, 'heal_diagnose', { runId, errorText: 'boom', topK: 0 })).result.content[0].text);
  assert.ok(healTopK0);
  const healTopKArray = await call(3, 'heal_diagnose', { runId, errorText: 'boom', topK: [5] });
  assert.match(healTopKArray.result.content[0].text, /topK must be a number/);

  // ticket_distill: maxChars 接受数字串（handler Number() 后钳制）
  const distillStr = JSON.parse((await call(4, 'ticket_distill', { runId, maxChars: '4000' })).result.content[0].text);
  assert.equal(distillStr.budgetLimit, 4000);
  const distillBad = await call(5, 'ticket_distill', { runId, maxChars: 'not-a-number' });
  assert.match(distillBad.result.content[0].text, /maxChars must be a positive number/);

  // gate_check: probes 数组元素必须是字符串
  const gateBad = await call(6, 'gate_check', { probes: [42] });
  assert.match(gateBad.result.content[0].text, /probes must be a probe name string/);
});

test('workflow MCP server dag_approve rejects missing nodeId when multiple approvals are pending', async () => {
  const { DagEngine } = await import('../src/workflow/dag-engine.mjs');
  const { dir } = setupWorkflowFixture({ withGit: true });
  const dagDef = {
    name: 'mcp-multi-approval',
    version: '1',
    nodes: [
      { id: 'a', role: 'governor', action: 'human-approval', approval: { prompt: 'A?' } },
      { id: 'b', role: 'governor', action: 'human-approval', approval: { prompt: 'B?' } },
    ],
  };
  const engine = new DagEngine({ target: dir, dag: dagDef, runId: 'run-mcp-multi-approval-1' });
  await engine.run();
  const govSrv = createWorkflowMcpServer({ target: dir, role: 'governor', record: true });
  const res = await govSrv.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dag_approve', arguments: { runId: 'run-mcp-multi-approval-1' } },
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /specify nodeId/);
});
