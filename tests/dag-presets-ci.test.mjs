import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { parseDag, DagEngine, RUN_STATUS } from '../src/workflow/dag-engine.mjs';
import { createBudgetState, recordNodeBudgetUsage } from '../src/workflow/dag/budget.mjs';
import { DEFAULT_AGENT_CONTRACTS, AGENT_CONTRACTS_REL } from '../src/governance/agent-gateway.mjs';
import {
  listDagPresets,
  getDagPreset,
  scaffoldDagPipeline,
} from '../src/workflow/dag-presets.mjs';
import {
  evaluateDagRunForCi,
  formatDagCiMarkdown,
  buildDagCiSummarySection,
} from '../src/workflow/dag-ci-bridge.mjs';
import { renderGateMarkdown } from '../src/ci/gate.mjs';
import { makeT } from '../src/i18n.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function runCli(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
    windowsHide: true,
  });
}

function tmpRepo() {
  const dir = makeTmp('flow-kit-dag-presets-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

test('all built-in DAG presets parse cleanly and conform to DEFAULT_AGENT_CONTRACTS', () => {
  const presets = listDagPresets();
  assert.equal(presets.length, 6);
  const names = new Set(presets.map((p) => p.name));
  assert.ok(names.has('feature-delivery'));
  assert.ok(names.has('parallel-refactor'));
  assert.ok(names.has('security-audit'));
  assert.ok(names.has('bugfix-self-heal'));
  assert.ok(names.has('approved-delivery'));
  assert.ok(names.has('smart-delivery'));

  const resolveEffectiveUpstreams = (parsed, startIds) => {
    const res = [];
    const seen = new Set();
    const visitedApproval = new Set();
    const q = [...startIds];
    while (q.length > 0) {
      const pid = q.shift();
      const pn = parsed.nodeMap.get(pid);
      if (!pn) continue;
      if (pn.action === 'human-approval') {
        if (visitedApproval.has(pid)) continue;
        visitedApproval.add(pid);
        q.push(...pn.dependsOn);
      } else if (!seen.has(pid)) {
        seen.add(pid);
        res.push(pn);
      }
    }
    return res;
  };

  const validRoles = new Set(Object.keys(DEFAULT_AGENT_CONTRACTS.roles));
  for (const p of presets) {
    const full = getDagPreset(p.name);
    const parsed = parseDag(full.definition);
    assert.ok(parsed.topologicalOrder.length >= 4);

    // 验证所有节点角色注册以及非审批 AI 上游 -> 下游流转均满足 DEFAULT_AGENT_CONTRACTS
    for (const node of parsed.nodes) {
      assert.ok(validRoles.has(node.role), `Unknown role '${node.role}' in preset '${p.name}'`);
      if (node.action !== 'human-approval') {
        for (const upNode of resolveEffectiveUpstreams(parsed, node.dependsOn)) {
          if (upNode.role === node.role) continue;
          const allowed = DEFAULT_AGENT_CONTRACTS.roles[upNode.role].allowedDownstream || [];
          assert.ok(
            allowed.includes(node.role),
            `Preset '${p.name}': transition ${upNode.role} (${upNode.id}) -> ${node.role} (${node.id}) not in allowedDownstream`,
          );
        }
      }

      // 预设命令必须指向已发布的 npm 包名 agentic-flow-kit（npx 按包名解析，bin 名 flow-kit 不可解析）
      if (!node.command) continue;
      assert.doesNotMatch(node.command, /\bnpx flow-kit\b/, `Preset '${p.name}' node '${node.id}' uses the unresolvable 'npx flow-kit' package name`);
      if (/\b(gate|doctor)\b/.test(node.command)) {
        assert.match(node.command, /^npx --yes agentic-flow-kit\b/, `Preset '${p.name}' node '${node.id}' gate/doctor command must start with 'npx --yes agentic-flow-kit'`);
      }
    }
  }

  assert.throws(() => getDagPreset('nonexistent-preset'), (err) => err.code === 'UNKNOWN_DAG_PRESET');

  const smart = getDagPreset('smart-delivery');
  const smartParsed = parseDag(smart.definition);
  assert.equal(smartParsed.budget.maxTokens, 120000);
  assert.equal(smartParsed.nodeMap.get('implement-modules').fanOut.from, 'plan');
  assert.deepEqual(smartParsed.nodeMap.get('implement-modules').writeScope, ['src/**']);
  assert.equal(smartParsed.nodeMap.get('impact-test').testImpact.enabled, true);
  assert.deepEqual(smartParsed.nodeMap.get('docs-sync').when.changedFiles, ['src/**']);
});

test('scaffoldDagPipeline writes preset safely, guards overwrite and path escape, and optionally writes contracts', () => {
  const repo = tmpRepo();

  // 1. 路径穿越拦截
  assert.throws(
    () => scaffoldDagPipeline({ target: repo, preset: 'feature-delivery', out: '../outside.json' }),
    (err) => err.code === 'INVALID_PATH',
  );

  // 2. 正常脚手架生成 + 契约生成
  const res1 = scaffoldDagPipeline({
    target: repo,
    preset: 'parallel-refactor',
    withContracts: true,
  });
  assert.equal(res1.ok, true);
  assert.equal(fs.existsSync(res1.file), true);
  assert.equal(res1.contractsWritten, true);
  assert.equal(fs.existsSync(path.join(repo, AGENT_CONTRACTS_REL)), true);

  // 3. 重复生成无 --force 应报 CONFIG_EXISTS
  assert.throws(
    () => scaffoldDagPipeline({ target: repo, preset: 'parallel-refactor' }),
    (err) => err.code === 'CONFIG_EXISTS',
  );

  // 4. --force 允许覆盖
  const res2 = scaffoldDagPipeline({ target: repo, preset: 'parallel-refactor', force: true });
  assert.equal(res2.ok, true);
});

test('scaffoldDagPipeline --force no longer cascades into overwriting existing agent contracts', () => {
  const repo = tmpRepo();
  scaffoldDagPipeline({ target: repo, preset: 'parallel-refactor', withContracts: true });
  const contractsFile = path.join(repo, AGENT_CONTRACTS_REL);
  const tampered = JSON.stringify({ ...DEFAULT_AGENT_CONTRACTS, roles: {} }, null, 2) + '\n';
  fs.writeFileSync(contractsFile, tampered, 'utf8');

  // --force 只覆盖流水线定义；已存在的契约按帮助文本口径跳过且内容原样保留
  const res = scaffoldDagPipeline({ target: repo, preset: 'parallel-refactor', withContracts: true, force: true });
  assert.equal(res.ok, true);
  assert.equal(res.contractsWritten, false);
  assert.equal(res.contractsSkipped, true);
  assert.equal(fs.readFileSync(contractsFile, 'utf8'), tampered);

  // 未请求契约时 skip 旗标不得误报
  const resNoContracts = scaffoldDagPipeline({ target: repo, preset: 'parallel-refactor', force: true });
  assert.equal(resNoContracts.ok, true);
  assert.equal(resNoContracts.contractsSkipped, false);
  assert.equal(resNoContracts.contractsWritten, false);
});

test('evaluateDagRunForCi and formatDagCiMarkdown handle empty, passing, and failing runs', async () => {
  const repo = tmpRepo();

  // 1. 无运行记录：普通模式 SKIPPED (0)，strict 模式 FAIL (1)
  const emptyNormal = evaluateDagRunForCi(repo, { strict: false });
  assert.equal(emptyNormal.hasRuns, false);
  assert.equal(emptyNormal.verdict, 'SKIPPED');
  assert.equal(emptyNormal.exitCode, 0);
  assert.equal(buildDagCiSummarySection(repo), '');

  const emptyStrict = evaluateDagRunForCi(repo, { strict: true });
  assert.equal(emptyStrict.ok, false);
  assert.equal(emptyStrict.verdict, 'FAIL');
  assert.equal(emptyStrict.exitCode, 1);
  assert.match(formatDagCiMarkdown(emptyStrict, { lang: 'en' }), /DAG Pipeline Gate Failed/);

  // zh 严格模式：[!CAUTION] 标记独占一行，正文行紧跟且行内不得再嵌标记（重复标记会让 GitHub 渲染崩坏）
  const zhStrict = formatDagCiMarkdown(emptyStrict, { lang: 'zh-CN' });
  const zhStrictLines = zhStrict.split('\n');
  assert.equal(zhStrictLines[0], '> [!CAUTION]');
  assert.match(zhStrictLines[1], /严苛模式 DAG 流水线门禁失败/);
  assert.doesNotMatch(zhStrictLines[1], /\[!CAUTION\]/);
  assert.equal((zhStrict.match(/\[!CAUTION\]/g) || []).length, 1);
  // en 同口径不回归
  const enStrict = formatDagCiMarkdown(emptyStrict, { lang: 'en' });
  assert.equal((enStrict.match(/\[!CAUTION\]/g) || []).length, 1);
  assert.doesNotMatch(enStrict.split('\n')[1], /\[!CAUTION\]/);

  // 2. 执行一条真实通过的 DAG 流水线
  const engineOk = new DagEngine({
    target: repo,
    dag: {
      name: 'ci-pass-flow',
      nodes: [
        { id: 'plan', role: 'architect', action: 'noop', dependsOn: [] },
        { id: 'code', role: 'coder', action: 'noop', dependsOn: ['plan'] },
      ],
    },
    contracts: DEFAULT_AGENT_CONTRACTS,
  });
  const okRun = await engineOk.run();
  assert.equal(okRun.status, RUN_STATUS.COMPLETED);

  const passReport = evaluateDagRunForCi(repo, { runId: okRun.runId });
  assert.equal(passReport.ok, true);
  assert.equal(passReport.verdict, 'PASS');
  assert.equal(passReport.exitCode, 0);
  assert.equal(passReport.metrics.nodesCompleted, 2);
  assert.equal(passReport.metrics.ticketsTotal, 2);

  const md = formatDagCiMarkdown(passReport, { lang: 'zh-CN' });
  assert.match(md, /多智能体 DAG 流水线门禁报告：\*\*PASS\*\*/);
  assert.match(md, /2\/2 完成/);

  // 3. renderGateMarkdown 非侵入式桥接：有 DAG 运行时自动附带段落
  const gateResult = {
    target: repo,
    passed: true,
    strict: false,
    durationMs: 12,
    guards: [],
    summary: { total: 0, passed: 0, failed: 0, warned: 0, skipped: 0 },
  };
  const gateMd = renderGateMarkdown(gateResult);
  assert.match(gateMd, /Multi-Agent DAG Pipeline Gate: \*\*PASS\*\*/);

  // G10：DAG 附加段落跟随 gate 实际语言（从 t 推导），zh 场景不再混排英文段落
  const gateMdZh = renderGateMarkdown(gateResult, makeT('zh-CN'));
  assert.match(gateMdZh, /多智能体 DAG 流水线门禁报告：\*\*PASS\*\*/);
  assert.doesNotMatch(gateMdZh, /Multi-Agent DAG Pipeline Gate/);
  const gateMdEn = renderGateMarkdown(gateResult, makeT('en'));
  assert.match(gateMdEn, /Multi-Agent DAG Pipeline Gate: \*\*PASS\*\*/);
  assert.doesNotMatch(gateMdEn, /多智能体 DAG 流水线门禁报告/);

  // 4. 失败运行应判 FAIL
  const engineFail = new DagEngine({
    target: repo,
    dag: {
      name: 'ci-fail-flow',
      nodes: [
        { id: 'bad', role: 'coder', action: 'run-script', command: 'node -e "process.exit(1)"', dependsOn: [] },
      ],
    },
    contracts: DEFAULT_AGENT_CONTRACTS,
  });
  const failRun = await engineFail.run();
  const failReport = evaluateDagRunForCi(repo, { runId: failRun.runId });
  assert.equal(failReport.ok, false);
  assert.equal(failReport.verdict, 'FAIL');
  assert.equal(failReport.exitCode, 1);
  assert.ok(failReport.findings.some((f) => f.code === 'DAG_NODE_FAILED'));
});

test('CLI workflow dag presets, init, and ci-report work end-to-end', () => {
  const repo = tmpRepo();

  // 1. presets --json
  const rPresets = runCli(['workflow', 'dag', 'presets', '--json'], repo);
  assert.equal(rPresets.status, 0);
  const presetsData = JSON.parse(rPresets.stdout);
  assert.equal(presetsData.ok, true);
  assert.equal(presetsData.count, 6);

  // 2. init --preset bugfix-self-heal
  const rInit = runCli(['workflow', 'dag', 'init', '--preset', 'bugfix-self-heal', '--with-contracts', '--target', repo, '--json'], repo);
  assert.equal(rInit.status, 0, rInit.stderr);
  const initData = JSON.parse(rInit.stdout);
  assert.equal(initData.ok, true);
  assert.equal(initData.preset, 'bugfix-self-heal');
  assert.equal(fs.existsSync(initData.file), true);

  // 未知 preset 退出码 2 (EXIT.USAGE)
  const rBadPreset = runCli(['workflow', 'dag', 'init', '--preset', 'unknown-x', '--target', repo], repo);
  assert.equal(rBadPreset.status, 2);

  // 2b. --force 重跑同一 preset：既有契约不再连带覆盖，输出跳过提示（zh/en），文件内容不变
  const contractsFile = path.join(repo, AGENT_CONTRACTS_REL);
  const contractsBefore = fs.readFileSync(contractsFile, 'utf8');
  const rForceZh = runCli(['workflow', 'dag', 'init', '--preset', 'bugfix-self-heal', '--with-contracts', '--force', '--target', repo], repo);
  assert.equal(rForceZh.status, 0, rForceZh.stderr);
  assert.match(rForceZh.stdout, /多智能体角色契约已存在，跳过初始化/);
  const rForceEn = runCli(['workflow', 'dag', 'init', '--preset', 'bugfix-self-heal', '--with-contracts', '--force', '--target', repo, '--lang', 'en'], repo);
  assert.equal(rForceEn.status, 0, rForceEn.stderr);
  assert.match(rForceEn.stdout, /Multi-agent contracts already exist, skipped initialization/);
  assert.equal(fs.readFileSync(contractsFile, 'utf8'), contractsBefore);

  // 3. ci-report 在无运行记录下：普通退出 0，--strict 退出 1
  const rCiEmpty = runCli(['workflow', 'dag', 'ci-report', '--target', repo, '--json'], repo);
  assert.equal(rCiEmpty.status, 0);
  assert.equal(JSON.parse(rCiEmpty.stdout).verdict, 'SKIPPED');

  const rCiStrict = runCli(['workflow', 'dag', 'ci-report', '--strict', '--target', repo], repo);
  assert.equal(rCiStrict.status, 1);

  // 3b. ci-report --run 不存在：RUN_NOT_FOUND 退出码 3，错误文案按语言本地化
  const rCiMissingZh = runCli(['workflow', 'dag', 'ci-report', '--run', 'dag-missing-1', '--target', repo], repo);
  assert.equal(rCiMissingZh.status, 3);
  assert.match(rCiMissingZh.stderr, /DAG Run 'dag-missing-1' 不存在/);
  const rCiMissingEn = runCli(['workflow', 'dag', 'ci-report', '--run', 'dag-missing-1', '--target', repo, '--lang', 'en'], repo);
  assert.equal(rCiMissingEn.status, 3);
  assert.match(rCiMissingEn.stderr, /DAG run 'dag-missing-1' not found/);

  // 4. 运行一条简单 DAG 后生成 --markdown --out 文件
  const miniDag = path.join(repo, 'mini.json');
  fs.writeFileSync(miniDag, JSON.stringify({
    name: 'mini-ci',
    nodes: [{ id: 'step-1', role: 'architect', action: 'noop', dependsOn: [] }],
  }), 'utf8');
  const rRun = runCli(['workflow', 'dag', 'run', miniDag, '--target', repo, '--json'], repo);
  assert.equal(rRun.status, 0);

  const summaryPath = 'dag-summary.md';
  const rCiOut = runCli(['workflow', 'dag', 'ci-report', '--strict', '--markdown', '--out', summaryPath, '--target', repo], repo);
  assert.equal(rCiOut.status, 0, rCiOut.stderr);
  assert.equal(fs.existsSync(path.join(repo, summaryPath)), true);
  assert.match(fs.readFileSync(path.join(repo, summaryPath), 'utf8'), /PASS/);

  // 5. gate --markdown 桥接段落跟随默认语言 zh-CN，不再混排英文 DAG 段落
  const rGateMd = runCli(['gate', '--markdown', '--target', repo], repo);
  assert.match(rGateMd.stdout, /多智能体 DAG 流水线门禁报告/);
  assert.doesNotMatch(rGateMd.stdout, /Multi-Agent DAG Pipeline Gate/);
});

test('evaluateDagRunForCi reports FAIL with DAG_NODE_REJECTED and DAG_AWAITING_APPROVAL', () => {
  const repo = tmpRepo();
  const runsDir = path.join(repo, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(runsDir, { recursive: true });

  fs.writeFileSync(path.join(runsDir, 'dag-await.json'), JSON.stringify({
    runId: 'dag-await',
    pipeline: 'approved-delivery',
    status: 'SUSPENDED',
    nodes: {
      plan: { id: 'plan', role: 'architect', status: 'COMPLETED' },
      'approve-plan': { id: 'approve-plan', role: 'governor', status: 'AWAITING_APPROVAL' },
    },
  }), 'utf8');
  const awaitReport = evaluateDagRunForCi(repo, { runId: 'dag-await' });
  assert.equal(awaitReport.ok, false);
  assert.equal(awaitReport.verdict, 'FAIL');
  assert.equal(awaitReport.metrics.nodesAwaitingApproval, 1);
  assert.ok(awaitReport.findings.some((f) => f.code === 'DAG_AWAITING_APPROVAL'));

  fs.writeFileSync(path.join(runsDir, 'dag-reject.json'), JSON.stringify({
    runId: 'dag-reject',
    pipeline: 'approved-delivery',
    status: 'REJECTED',
    nodes: {
      plan: { id: 'plan', role: 'architect', status: 'COMPLETED' },
      'approve-plan': { id: 'approve-plan', role: 'governor', status: 'REJECTED', error: 'HUMAN_APPROVAL_REJECTED: scope too wide' },
      implement: { id: 'implement', role: 'coder', status: 'SKIPPED' },
    },
  }), 'utf8');
  const rejectReport = evaluateDagRunForCi(repo, { runId: 'dag-reject' });
  assert.equal(rejectReport.ok, false);
  assert.equal(rejectReport.verdict, 'FAIL');
  assert.equal(rejectReport.metrics.nodesRejected, 1);
  assert.ok(rejectReport.findings.some((f) => f.code === 'DAG_NODE_REJECTED'));

  // 预算降级/熔断、TIA、写集冲突与动态扇出指标及 Markdown 渲染（账本用真实生产者 schema）
  const budgetState = createBudgetState({
    degraded: true,
    exceeded: true,
    exceededReasons: ['tokens 1200 >= maxTokens 1000'],
  });
  recordNodeBudgetUsage(budgetState, 'plan', {
    durationMs: 400,
    usage: { totalTokens: 1200, costUsd: 0.25 },
  });
  fs.writeFileSync(path.join(runsDir, 'dag-budget-tia.json'), JSON.stringify({
    runId: 'dag-budget-tia',
    pipeline: 'smart-delivery',
    status: 'SUSPENDED',
    nodes: {
      plan: { id: 'plan', role: 'architect', status: 'COMPLETED', fanOutExpanded: true, fanOutChildren: ['s0', 's1'] },
      test: { id: 'test', role: 'tester', status: 'COMPLETED', outputs: { tiaDecision: { mode: 'incremental' } } },
    },
    budget: {
      config: { maxTokens: 1000, degradeAtRatio: 0.8 },
      state: budgetState,
    },
    writeScopeConflicts: [{ a: 'coder-a', b: 'coder-b', patterns: ['src/**'] }],
  }), 'utf8');
  const budgetReport = evaluateDagRunForCi(repo, { runId: 'dag-budget-tia' });
  assert.equal(budgetReport.ok, false);
  assert.equal(budgetReport.metrics.budgetTokens, 1200);
  assert.equal(budgetReport.metrics.budgetCostUsd, 0.25);
  assert.equal(budgetReport.metrics.budgetDurationMs, 400);
  assert.equal(budgetReport.metrics.budgetExceeded, true);
  assert.equal(budgetReport.metrics.writeScopeConflicts, 1);
  assert.equal(budgetReport.metrics.tiaIncremental, 1);
  assert.equal(budgetReport.metrics.fanOutShards, 2);
  assert.ok(budgetReport.findings.some((f) => f.code === 'DAG_BUDGET_EXCEEDED'));
  assert.ok(budgetReport.findings.some((f) => f.code === 'DAG_WRITE_SCOPE_CONFLICT'));
  const budgetMd = formatDagCiMarkdown(budgetReport, { lang: 'zh-CN' });
  assert.match(budgetMd, /预算熔断/);
  assert.match(budgetMd, /TIA 增量 1/);

  // 旧快照字段仍作为回退读取
  fs.writeFileSync(path.join(runsDir, 'dag-budget-legacy.json'), JSON.stringify({
    runId: 'dag-budget-legacy',
    pipeline: 'smart-delivery',
    status: 'COMPLETED',
    nodes: { plan: { id: 'plan', role: 'architect', status: 'COMPLETED' } },
    budget: { state: { totalTokens: 77, totalCostUsd: 0.5, totalDurationMs: 9 } },
  }), 'utf8');
  const legacyReport = evaluateDagRunForCi(repo, { runId: 'dag-budget-legacy' });
  assert.equal(legacyReport.metrics.budgetTokens, 77);
  assert.equal(legacyReport.metrics.budgetCostUsd, 0.5);
  assert.equal(legacyReport.metrics.budgetDurationMs, 9);
});
