// CLI 适配器直测：platform 与 workflow 的 schedule / approvals / conformance / verify-plan。
// 正常路径在临时目录里真实读写产物，错误路径钉住 usage 文案与错误码；ctx 形状对齐 src/cli/main.mjs
// 与 src/commands/workflow.mjs 的构造（args / t / target / positionalAfterSub / isJson）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, flag } from '../src/cli/args.mjs';
import { makeT } from '../src/i18n.mjs';
import { DagEngine } from '../src/workflow/dag-engine.mjs';
import { platformCommand } from '../src/commands/platform.mjs';
import { scheduleCommand } from '../src/commands/workflow/schedule.mjs';
import { approvalsCommand } from '../src/commands/workflow/approvals.mjs';
import { conformanceCommand } from '../src/commands/workflow/conformance.mjs';
import { verifyPlanCommand } from '../src/commands/workflow/verify-plan.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const t = makeT('zh-CN');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function capture(fn) {
  const origLog = console.log;
  let out = '';
  console.log = (...parts) => { out += `${parts.join(' ')}\n`; };
  try {
    const code = await fn();
    return { code, out };
  } finally {
    console.log = origLog;
  }
}

function workflowCtx(target, argv, sub) {
  const args = parseArgs(argv);
  const subIdx = args._.indexOf(sub);
  return {
    args,
    t,
    target,
    isJson: flag(args, 'json'),
    positionalAfterSub: subIdx >= 0 ? args._.slice(subIdx + 1) : [],
  };
}

function approvalDag() {
  return {
    name: 'adapter-approval',
    version: 1,
    nodes: [{
      id: 'gate',
      role: 'governor',
      title: 'Approve release',
      action: 'human-approval',
      approval: { prompt: 'Approve release?', requiredApprover: 'lead' },
      dependsOn: [],
    }],
  };
}

async function suspendRun(target, runId) {
  const engine = new DagEngine({ target, dag: approvalDag(), runId });
  const result = await engine.run();
  assert.equal(result.status, 'SUSPENDED');
}

function workspace(root) {
  writeJson(path.join(root, '.flow-kit', 'workspace.json'), {
    kit: 'agentic-flow-kit',
    version: '2.15.1',
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    repos: [{ path: 'api', name: 'api', installed: true, hosts: ['claude'] }],
  });
  writeJson(path.join(root, 'api', '.agents', 'install-manifest.json'), {
    version: '2.15.1',
    hosts: ['claude'],
  });
}

function pipelineSpec() {
  return {
    name: 'scheduled-flow',
    version: 1,
    maxConcurrency: 2,
    nodes: [
      { id: 'plan', role: 'architect', action: 'work-order', dependsOn: [] },
      { id: 'implement', role: 'coder', action: 'work-order', dependsOn: ['plan'] },
      { id: 'review', role: 'reviewer', action: 'work-order', dependsOn: ['implement'] },
    ],
  };
}

function conformanceSpec() {
  return {
    name: 'conformance-review',
    version: 1,
    maxConcurrency: 2,
    nodes: [
      {
        id: 'plan',
        role: 'architect',
        title: 'Plan',
        instruction: 'Plan the work.',
        action: 'work-order',
        outputSchema: {
          type: 'object',
          required: ['shards', 'risk'],
          properties: { shards: { type: 'array', items: { type: 'string' } }, risk: { type: 'string' } },
        },
      },
      {
        id: 'review',
        role: 'reviewer',
        title: 'Review',
        instruction: 'Review each shard.',
        action: 'work-order',
        dependsOn: ['plan'],
        fanOut: { from: 'plan', path: 'shards', maxItems: 4 },
        when: { outputs: { node: 'plan', path: 'risk', equals: 'L3' } },
      },
    ],
  };
}

const conformanceFixtures = {
  outputs: { plan: { shards: ['a', 'b'], risk: 'L3' } },
};

test('platform snapshot renders workspace summary, runs and approvals', async () => {
  const root = makeTmp('flow-kit-adapters-');
  workspace(root);
  await suspendRun(path.join(root, 'api'), 'dag-api-1');

  const { code, out } = await capture(() => platformCommand({
    args: parseArgs(['platform', '--target', root]),
    t,
    lang: 'zh-CN',
  }));
  assert.equal(code, 0);
  assert.match(out, /控制面：仓库=2，已安装=1，运行=1，在飞=0，待审批=1/);
  assert.match(out, /RUN api dag-api-1 SUSPENDED/);
  assert.match(out, /APPROVAL api dag-api-1 \/ gate/);
});

test('platform snapshot --json emits the aggregated control-plane snapshot', async () => {
  const root = makeTmp('flow-kit-adapters-');
  workspace(root);
  await suspendRun(path.join(root, 'api'), 'dag-api-1');

  const { code, out } = await capture(() => platformCommand({
    args: parseArgs(['platform', 'status', '--json', '--target', root]),
    t,
    lang: 'zh-CN',
  }));
  assert.equal(code, 0);
  const snapshot = JSON.parse(out);
  assert.equal(snapshot.summary.repos, 2);
  assert.equal(snapshot.summary.installed, 1);
  assert.equal(snapshot.summary.runs, 1);
  assert.equal(snapshot.summary.approvals, 1);
  assert.equal(snapshot.approvals[0].repo, 'api');
  assert.equal(snapshot.approvals[0].nodeId, 'gate');
});

test('platform help prints usage and bad action / port report their error codes', async () => {
  for (const argv of [['platform', '--help'], ['platform', 'help']]) {
    const { code, out } = await capture(() => platformCommand({ args: parseArgs(argv), t, lang: 'zh-CN' }));
    assert.equal(code, 0);
    assert.match(out, /用法：flow-kit platform <snapshot\|status\|serve>/);
  }

  await assert.rejects(
    () => platformCommand({ args: parseArgs(['platform', 'bogus']), t, lang: 'zh-CN' }),
    (err) => err.code === 'BAD_ARGS' && /用法：flow-kit platform/.test(err.message),
  );
  await assert.rejects(
    () => platformCommand({ args: parseArgs(['platform', 'serve', '--port', '70000']), t, lang: 'zh-CN' }),
    (err) => err.code === 'BAD_PORT',
  );
});

test('workflow schedule emits JSON advice and writes the --out artifact', async () => {
  const dir = makeTmp('flow-kit-adapters-');
  writeJson(path.join(dir, 'pipeline.json'), pipelineSpec());

  const json = await capture(() => scheduleCommand(
    workflowCtx(dir, ['workflow', 'schedule', 'pipeline.json', '--objective', 'cost', '--json', '--target', dir], 'schedule'),
  ));
  assert.equal(json.code, 0);
  const report = JSON.parse(json.out);
  assert.equal(report.objective, 'cost');
  assert.equal(report.nodes.length, 3);
  assert.equal(report.nodes.find((node) => node.id === 'implement').tier, 'fast');
  assert.ok(report.estimatedTokens > 0);

  const text = await capture(() => scheduleCommand(
    workflowCtx(dir, ['workflow', 'schedule', 'pipeline.json', '--out', 'advice.json', '--target', dir], 'schedule'),
  ));
  assert.equal(text.code, 0);
  assert.match(text.out, /调度建议：目标=balanced/);
  assert.match(text.out, /• implement: /);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'advice.json'), 'utf8'));
  assert.equal(written.objective, 'balanced');
  assert.equal(written.nodes.length, 3);
});

test('workflow schedule rejects missing file, invalid objective and malformed JSON', async () => {
  const dir = makeTmp('flow-kit-adapters-');

  await assert.rejects(
    () => scheduleCommand(workflowCtx(dir, ['workflow', 'schedule', '--target', dir], 'schedule')),
    (err) => err.code === 'BAD_ARGS' && /缺少流水线定义路径/.test(err.message),
  );
  await assert.rejects(
    () => scheduleCommand(workflowCtx(dir, ['workflow', 'schedule', 'absent.json', '--target', dir], 'schedule')),
    (err) => err.code === 'FILE_NOT_FOUND' && /文件不存在：absent\.json/.test(err.message),
  );

  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json', 'utf8');
  await assert.rejects(
    () => scheduleCommand(workflowCtx(dir, ['workflow', 'schedule', 'broken.json', '--target', dir], 'schedule')),
    (err) => err.code === 'INVALID_JSON' && /不是有效 JSON/.test(err.message),
  );

  writeJson(path.join(dir, 'pipeline.json'), pipelineSpec());
  await assert.rejects(
    () => scheduleCommand(workflowCtx(dir, ['workflow', 'schedule', 'pipeline.json', '--objective', 'fastest', '--target', dir], 'schedule')),
    (err) => err.code === 'BAD_ARGS' && /无效调度目标：fastest/.test(err.message),
  );
});

test('workflow schedule rejects --out paths escaping the target workspace', async () => {
  const dir = makeTmp('flow-kit-adapters-');
  writeJson(path.join(dir, 'pipeline.json'), pipelineSpec());
  await assert.rejects(
    () => scheduleCommand(workflowCtx(dir, ['workflow', 'schedule', 'pipeline.json', '--out', '../escape.json', '--target', dir], 'schedule')),
    (err) => err.code === 'INVALID_PATH',
  );
});

test('workflow approvals list reports empty and pending workbenches', async () => {
  const emptyDir = makeTmp('flow-kit-adapters-');
  const emptyText = await capture(() => approvalsCommand(
    workflowCtx(emptyDir, ['workflow', 'approvals', 'list', '--target', emptyDir], 'approvals'),
  ));
  assert.equal(emptyText.code, 0);
  assert.match(emptyText.out, /暂无待审批节点/);

  const emptyJson = await capture(() => approvalsCommand(
    workflowCtx(emptyDir, ['workflow', 'approvals', 'list', '--json', '--target', emptyDir], 'approvals'),
  ));
  assert.deepEqual(JSON.parse(emptyJson.out), []);

  const dir = makeTmp('flow-kit-adapters-');
  await suspendRun(dir, 'dag-approval-1');
  const listed = await capture(() => approvalsCommand(
    workflowCtx(dir, ['workflow', 'approvals', 'list', '--target', dir], 'approvals'),
  ));
  assert.equal(listed.code, 0);
  assert.match(listed.out, /dag-approval-1 \| gate \| Approve release \| lead/);
});

test('workflow approvals show and approve drive a suspended run to completion', async () => {
  const dir = makeTmp('flow-kit-adapters-');
  await suspendRun(dir, 'dag-approval-1');

  const shown = await capture(() => approvalsCommand(
    workflowCtx(dir, ['workflow', 'approvals', 'show', '--run', 'dag-approval-1', '--node', 'gate', '--target', dir], 'approvals'),
  ));
  assert.equal(shown.code, 0);
  assert.match(shown.out, /adapter-approval \/ gate — Approve release/);
  assert.match(shown.out, /role: governor/);
  assert.match(shown.out, /approver: lead/);
  assert.match(shown.out, /prompt: Approve release\?/);

  const approved = await capture(() => approvalsCommand(
    workflowCtx(
      dir,
      ['workflow', 'approvals', 'approve', '--run', 'dag-approval-1', '--node', 'gate', '--approver', 'lead', '--resume', '--json', '--target', dir],
      'approvals',
    ),
  ));
  assert.equal(approved.code, 0);
  const result = JSON.parse(approved.out);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.runId, 'dag-approval-1');
  assert.ok(result.journalRunId);

  const remaining = await capture(() => approvalsCommand(
    workflowCtx(dir, ['workflow', 'approvals', 'list', '--json', '--target', dir], 'approvals'),
  ));
  assert.deepEqual(JSON.parse(remaining.out), []);
});

test('workflow approvals rejects missing --run / --node and unknown actions', async () => {
  const dir = makeTmp('flow-kit-adapters-');
  await assert.rejects(
    () => approvalsCommand(workflowCtx(dir, ['workflow', 'approvals', 'show', '--target', dir], 'approvals')),
    (err) => err.code === 'BAD_ARGS' && /缺少 --run/.test(err.message),
  );
  await assert.rejects(
    () => approvalsCommand(workflowCtx(dir, ['workflow', 'approvals', 'approve', '--run', 'dag-1', '--target', dir], 'approvals')),
    (err) => err.code === 'BAD_ARGS' && /缺少 --node/.test(err.message),
  );
  await assert.rejects(
    () => approvalsCommand(workflowCtx(dir, ['workflow', 'approvals', 'bogus', '--target', dir], 'approvals')),
    (err) => err.code === 'BAD_ARGS' && /未知 workflow\/pipeline 子命令：approvals bogus/.test(err.message),
  );
});

test('workflow conformance runs host compilers, filters hosts and writes --out', async () => {
  const dir = makeTmp('flow-kit-adapters-');
  writeJson(path.join(dir, 'workflow.json'), conformanceSpec());
  writeJson(path.join(dir, 'fixtures.json'), conformanceFixtures);

  const json = await capture(() => conformanceCommand(
    workflowCtx(
      dir,
      ['workflow', 'conformance', 'workflow.json', '--fixtures', 'fixtures.json', '--hosts', 'claude,zcode', '--json', '--target', dir],
      'conformance',
    ),
  ));
  assert.equal(json.code, 0);
  const report = JSON.parse(json.out);
  assert.equal(report.ok, true);
  assert.deepEqual(report.summary, { passed: 2, failed: 0, unsupported: 0 });
  assert.deepEqual(report.hosts.map((host) => host.host).sort(), ['claude', 'zcode']);

  const text = await capture(() => conformanceCommand(
    workflowCtx(dir, ['workflow', 'conformance', 'workflow.json', '--out', 'conformance-report.json', '--target', dir], 'conformance'),
  ));
  assert.equal(text.code, 0);
  assert.match(text.out, /工作流一致性检查：conformance-review/);
  assert.match(text.out, /claude: passed/);
  assert.match(text.out, /通过 3，失败 0，不支持 0/);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'conformance-report.json'), 'utf8'));
  assert.equal(written.ok, true);
  assert.equal(written.hosts.length, 3);
});

test('workflow conformance rejects missing or malformed input, fixtures and out paths', async () => {
  const dir = makeTmp('flow-kit-adapters-');

  await assert.rejects(
    () => conformanceCommand(workflowCtx(dir, ['workflow', 'conformance', '--target', dir], 'conformance')),
    (err) => err.code === 'BAD_ARGS' && /缺少 Workflow IR 文件路径/.test(err.message),
  );
  await assert.rejects(
    () => conformanceCommand(workflowCtx(dir, ['workflow', 'conformance', 'absent.json', '--target', dir], 'conformance')),
    (err) => err.code === 'FILE_NOT_FOUND' && /文件不存在：absent\.json/.test(err.message),
  );

  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json', 'utf8');
  await assert.rejects(
    () => conformanceCommand(workflowCtx(dir, ['workflow', 'conformance', 'broken.json', '--target', dir], 'conformance')),
    (err) => err.code === 'INVALID_JSON' && /不是有效 JSON/.test(err.message),
  );

  writeJson(path.join(dir, 'workflow.json'), conformanceSpec());
  await assert.rejects(
    () => conformanceCommand(workflowCtx(
      dir,
      ['workflow', 'conformance', 'workflow.json', '--fixtures', 'absent-fixtures.json', '--target', dir],
      'conformance',
    )),
    (err) => err.code === 'FILE_NOT_FOUND' && /文件不存在：absent-fixtures\.json/.test(err.message),
  );

  fs.writeFileSync(path.join(dir, 'broken-fixtures.json'), 'not json', 'utf8');
  await assert.rejects(
    () => conformanceCommand(workflowCtx(
      dir,
      ['workflow', 'conformance', 'workflow.json', '--fixtures', 'broken-fixtures.json', '--target', dir],
      'conformance',
    )),
    (err) => err.code === 'INVALID_JSON' && /不是有效 JSON/.test(err.message),
  );

  await assert.rejects(
    () => conformanceCommand(workflowCtx(
      dir,
      ['workflow', 'conformance', 'workflow.json', '--out', '../escape.json', '--target', dir],
      'conformance',
    )),
    (err) => err.code === 'INVALID_PATH',
  );
});

test('workflow verify-plan emits JSON plans and writes the --out report', async () => {
  const dir = makeTmp('flow-kit-adapters-');

  const json = await capture(() => verifyPlanCommand({
    args: parseArgs(['workflow', 'verify-plan', '--files', 'src/api/handler.mjs', '--json', '--target', dir]),
    t,
    target: dir,
    isJson: true,
  }));
  assert.equal(json.code, 0);
  const report = JSON.parse(json.out);
  assert.equal(report.riskLevel, 'L2');
  const names = report.plan.map((step) => step.name);
  assert.ok(names.includes('scripts-syntax'));
  assert.ok(names.includes('independent-review'));
  assert.ok(report.skipped.some((item) => item.name === 'workflow-contract'));

  const text = await capture(() => verifyPlanCommand({
    args: parseArgs(['workflow', 'verify-plan', '--files', 'docs/guide.md', '--out', 'plan.json', '--target', dir]),
    t,
    target: dir,
    isJson: false,
  }));
  assert.equal(text.code, 0);
  assert.match(text.out, /验证计划：风险=L0/);
  assert.match(text.out, /• scripts-syntax \[required\]/);
  assert.match(text.out, /- workflow-contract/);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
  assert.equal(written.riskLevel, 'L0');
  assert.equal(written.plan.length, report.plan.length - 1);
});

test('workflow verify-plan rejects invalid risk levels and escaping out paths', async () => {
  const dir = makeTmp('flow-kit-adapters-');

  await assert.rejects(
    () => verifyPlanCommand({
      args: parseArgs(['workflow', 'verify-plan', '--files', 'src/a.mjs', '--level', 'L9', '--target', dir]),
      t,
      target: dir,
      isJson: false,
    }),
    (err) => err.code === 'BAD_ARGS' && /invalid risk level 'L9'/.test(err.message),
  );

  await assert.rejects(
    () => verifyPlanCommand({
      args: parseArgs(['workflow', 'verify-plan', '--files', 'src/a.mjs', '--out', '../escape.json', '--target', dir]),
      t,
      target: dir,
      isJson: true,
    }),
    (err) => err.code === 'INVALID_PATH',
  );
});
