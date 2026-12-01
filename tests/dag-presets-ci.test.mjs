import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { parseDag, DagEngine, RUN_STATUS } from '../src/workflow/dag-engine.mjs';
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
  assert.equal(presets.length, 4);
  const names = new Set(presets.map((p) => p.name));
  assert.ok(names.has('feature-delivery'));
  assert.ok(names.has('parallel-refactor'));
  assert.ok(names.has('security-audit'));
  assert.ok(names.has('bugfix-self-heal'));

  const validRoles = new Set(Object.keys(DEFAULT_AGENT_CONTRACTS.roles));
  for (const p of presets) {
    const full = getDagPreset(p.name);
    const parsed = parseDag(full.definition);
    assert.ok(parsed.topologicalOrder.length >= 4);

    // 验证所有节点角色注册以及上游 -> 下游流转均满足 DEFAULT_AGENT_CONTRACTS
    for (const node of parsed.nodes) {
      assert.ok(validRoles.has(node.role), `Unknown role '${node.role}' in preset '${p.name}'`);
      for (const upId of node.dependsOn) {
        const upNode = parsed.nodeMap.get(upId);
        const allowed = DEFAULT_AGENT_CONTRACTS.roles[upNode.role].allowedDownstream || [];
        assert.ok(
          allowed.includes(node.role),
          `Preset '${p.name}': transition ${upNode.role} (${upId}) -> ${node.role} (${node.id}) not in allowedDownstream`,
        );
      }
    }
  }

  assert.throws(() => getDagPreset('nonexistent-preset'), (err) => err.code === 'UNKNOWN_DAG_PRESET');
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
  const gateMd = renderGateMarkdown({
    target: repo,
    passed: true,
    strict: false,
    durationMs: 12,
    guards: [],
    summary: { total: 0, passed: 0, failed: 0, warned: 0, skipped: 0 },
  });
  assert.match(gateMd, /Multi-Agent DAG Pipeline Gate: \*\*PASS\*\*/);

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
  assert.equal(presetsData.count, 4);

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

  // 3. ci-report 在无运行记录下：普通退出 0，--strict 退出 1
  const rCiEmpty = runCli(['workflow', 'dag', 'ci-report', '--target', repo, '--json'], repo);
  assert.equal(rCiEmpty.status, 0);
  assert.equal(JSON.parse(rCiEmpty.stdout).verdict, 'SKIPPED');

  const rCiStrict = runCli(['workflow', 'dag', 'ci-report', '--strict', '--target', repo], repo);
  assert.equal(rCiStrict.status, 1);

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
});
