import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { saveHealingRecord } from '../src/workflow/self-healing.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function tmpRepo() {
  const dir = makeTmp('flow-kit-heal-cli-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

test('CLI workflow heal --help displays bilingual heal help and sub-actions', () => {
  const rZh = run(['workflow', 'heal', '--help']);
  assert.equal(rZh.status, 0);
  assert.match(rZh.stdout, /用法：flow-kit workflow heal/);
  assert.match(rZh.stdout, /子动作：/);
  assert.match(rZh.stdout, /diagnose --node <id>/);
  assert.match(rZh.stdout, /inspect \[--run <id>\]/);

  const rEn = run(['workflow', 'heal', '--help', '--lang', 'en']);
  assert.equal(rEn.status, 0);
  assert.match(rEn.stdout, /Usage: flow-kit workflow heal/);
  assert.match(rEn.stdout, /Sub-actions:/);
  assert.match(rEn.stdout, /Autonomous self-healing & dynamic replanning engine/);

  // pipeline heal 别名对称测试
  const rPipe = run(['pipeline', 'heal', '-h']);
  assert.equal(rPipe.status, 0);
  assert.match(rPipe.stdout, /flow-kit pipeline heal/);
});

test('CLI workflow heal inspect handles empty runs gracefully', () => {
  const tmp = tmpRepo();

  // 1. 文本模式：无 DAG 运行
  const rText = run(['workflow', 'heal', 'inspect', '--target', tmp], tmp);
  assert.equal(rText.status, 0);
  assert.match(rText.stdout, /未发现任何流水线运行记录/);

  // 2. JSON 模式：无 DAG 运行
  const rJson = run(['workflow', 'heal', 'inspect', '--target', tmp, '--json'], tmp);
  assert.equal(rJson.status, 0);
  const data = JSON.parse(rJson.stdout);
  assert.equal(data.ok, true);
  assert.deepEqual(data.records, []);
  assert.equal(data.runId, null);
});

test('CLI workflow heal inspect handles runs without healing records', () => {
  const tmp = tmpRepo();
  const dagFile = path.join(tmp, 'pipeline.json');
  fs.writeFileSync(
    dagFile,
    JSON.stringify({
      name: 'clean-dag-flow',
      nodes: [
        { id: 'node-a', role: 'architect', action: 'noop', dependsOn: [] },
        { id: 'node-b', role: 'coder', action: 'noop', dependsOn: ['node-a'] },
      ],
    }),
    'utf8',
  );

  // 执行一次干净的无报错流水线
  const rRun = run(['workflow', 'dag', 'run', dagFile, '--target', tmp, '--json'], tmp);
  assert.equal(rRun.status, 0);
  const runData = JSON.parse(rRun.stdout);
  const runId = runData.runId;
  assert.ok(runId);

  // 文本巡检：未发现任何自愈记录
  const rInspect = run(['workflow', 'heal', 'inspect', '--target', tmp], tmp);
  assert.equal(rInspect.status, 0);
  assert.match(rInspect.stdout, /未发现任何自愈记录/);

  // JSON 巡检
  const rInspectJson = run(['workflow', 'heal', 'inspect', '--target', tmp, '--json'], tmp);
  assert.equal(rInspectJson.status, 0);
  const inspectData = JSON.parse(rInspectJson.stdout);
  assert.equal(inspectData.ok, true);
  assert.equal(inspectData.runId, runId);
  assert.equal(inspectData.count, 0);
  assert.deepEqual(inspectData.records, []);
});

test('CLI workflow heal diagnose analyzes failed node in previous run', () => {
  const tmp = tmpRepo();
  const dagFile = path.join(tmp, 'pipeline-fail.json');
  fs.writeFileSync(
    dagFile,
    JSON.stringify({
      name: 'failing-dag-flow',
      nodes: [
        {
          id: 'test-runner',
          role: 'tester',
          action: 'run-script',
          command: 'node -e "console.error(\'AssertionError: expected foo to equal bar\'); process.exit(1);"',
          dependsOn: [],
        },
      ],
    }),
    'utf8',
  );

  // 运行该流水线（不启用自愈），让节点进入失败状态
  const rRun = run(['workflow', 'dag', 'run', dagFile, '--target', tmp, '--json'], tmp);
  assert.notEqual(rRun.status, 0); // 应该失败
  const runData = JSON.parse(rRun.stdout);
  const runId = runData.runId;
  assert.ok(runId);

  // 1. 缺少 --node 选项时报错退出
  const rMissingNode = run(['workflow', 'heal', 'diagnose', '--target', tmp], tmp);
  assert.notEqual(rMissingNode.status, 0);
  assert.match(rMissingNode.stderr, /必须通过 --node 指定待诊断的失败节点/);

  // 2. 诊断不存在的节点报错退出
  const rBadNode = run(['workflow', 'heal', 'diagnose', '--node', 'nonexistent', '--target', tmp], tmp);
  assert.notEqual(rBadNode.status, 0);
  assert.match(rBadNode.stderr, /未找到节点 nonexistent/);

  // 3. 诊断失败节点（文本输出）
  const rDiagnose = run(['workflow', 'heal', 'diagnose', '--node', 'test-runner', '--target', tmp], tmp);
  assert.equal(rDiagnose.status, 0, rDiagnose.stderr);
  assert.match(rDiagnose.stdout, /失败节点自愈诊断分析: test-runner/);
  assert.match(rDiagnose.stdout, /故障模式分类: ASSERTION_OR_TEST_FAILURE/);
  assert.match(rDiagnose.stdout, /是否支持自动化自愈: 是/);
  assert.match(rDiagnose.stdout, /分类置信度: 94%/);
  assert.match(rDiagnose.stdout, /推荐修复角色: coder/);

  // 4. 诊断失败节点（JSON 输出）
  const rDiagnoseJson = run(['workflow', 'heal', 'diagnose', '--node', 'test-runner', '--target', tmp, '--json'], tmp);
  assert.equal(rDiagnoseJson.status, 0, rDiagnoseJson.stderr);
  const diagData = JSON.parse(rDiagnoseJson.stdout);
  assert.equal(diagData.ok, true);
  assert.equal(diagData.nodeId, 'test-runner');
  assert.equal(diagData.classification.category, 'ASSERTION_OR_TEST_FAILURE');
  assert.equal(diagData.classification.isHealable, true);
  assert.equal(diagData.plan.prescribedRole, 'coder');
  assert.ok(diagData.plan.planId.startsWith('heal-'));
});

test('CLI workflow dag run accepts --self-heal, --max-healing-depth, and --max-healing-budget options', () => {
  const tmp = tmpRepo();
  const dagFile = path.join(tmp, 'pipeline-heal-flags.json');
  fs.writeFileSync(
    dagFile,
    JSON.stringify({
      name: 'self-heal-flag-flow',
      nodes: [
        { id: 'step-a', role: 'architect', action: 'noop', dependsOn: [] },
        { id: 'step-b', role: 'coder', action: 'noop', dependsOn: ['step-a'] },
      ],
    }),
    'utf8',
  );

  const r = run([
    'workflow', 'dag', 'run', dagFile,
    '--self-heal',
    '--max-healing-depth', '2',
    '--max-healing-budget', '4',
    '--target', tmp,
    '--json',
  ], tmp);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.status, 'COMPLETED');
});

test('CLI workflow heal inspect displays recorded self-healing events', () => {
  const tmp = tmpRepo();
  const runId = 'dag-test-run-heal-123';

  // 手动模拟落盘自愈记录
  saveHealingRecord(tmp, runId, {
    targetNodeId: 'test-node-1',
    attempt: 1,
    status: 'healed',
    category: 'ASSERTION_OR_TEST_FAILURE',
    signatures: [{ type: 'assertion_error', message: 'expected 1 to equal 2' }],
    planId: 'heal-plan-20261201-abc12345',
    createdAt: '2026-12-01T10:00:00.000Z',
  });

  // 创建一个匹配的运行快照文件让 listDagRuns 能找到它
  const runsDir = path.join(tmp, '.agents', 'cache', 'dag-runs');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    path.join(runsDir, `${runId}.json`),
    JSON.stringify({
      runId,
      status: 'completed',
      updatedAt: '2026-12-01T10:00:05.000Z',
    }),
    'utf8',
  );

  // 文本 inspect 巡检
  const rInspect = run(['workflow', 'heal', 'inspect', '--run', runId, '--target', tmp], tmp);
  assert.equal(rInspect.status, 0);
  assert.match(rInspect.stdout, /运行 dag-test-run-heal-123 的流水线自愈记录/);
  assert.match(rInspect.stdout, /test-node-1/);
  assert.match(rInspect.stdout, /ASSERTION_OR_TEST_FAILURE/);
  assert.match(rInspect.stdout, /heal-plan-20261201-abc12345/);

  // JSON inspect 巡检
  const rInspectJson = run(['workflow', 'heal', 'inspect', '--run', runId, '--target', tmp, '--json'], tmp);
  assert.equal(rInspectJson.status, 0);
  const inspectData = JSON.parse(rInspectJson.stdout);
  assert.equal(inspectData.ok, true);
  assert.equal(inspectData.runId, runId);
  assert.equal(inspectData.count, 1);
  assert.equal(inspectData.records[0].targetNodeId, 'test-node-1');
  assert.equal(inspectData.records[0].status, 'healed');
});

test('CLI workflow heal prescriptions lists, syncs from DAG runs, and filters by category', () => {
  const tmp = tmpRepo();
  const runId = 'dag-rx-sync-run-1';

  // 1. 空处方库
  const rEmpty = run(['workflow', 'heal', 'prescriptions', '--target', tmp], tmp);
  assert.equal(rEmpty.status, 0);
  assert.match(rEmpty.stdout, /尚无沉淀的自愈经验处方/);

  // 2. 落盘一条已自愈成功的 DAG 自愈记录
  saveHealingRecord(tmp, runId, {
    targetNodeId: 'unit-test',
    attempt: 1,
    status: 'healed',
    category: 'ASSERTION_OR_TEST_FAILURE',
    signatures: ['AssertionError: expected 42 to strictly equal 99'],
    failingFiles: ['src/calc.mjs'],
    summary: 'Test mismatch in calc module',
    remediationIntent: 'Align calc.mjs return value with expected contract',
    planId: 'heal-unit-test-a1-1234abcd',
    createdAt: '2026-12-01T10:00:00.000Z',
  });

  // 3. --sync 从历史 DAG 自愈记录蒸馏同步至 .agents/notes/prescriptions.json
  const rSyncJson = run(['workflow', 'heal', 'prescriptions', '--sync', '--target', tmp, '--json'], tmp);
  assert.equal(rSyncJson.status, 0, rSyncJson.stderr);
  const syncData = JSON.parse(rSyncJson.stdout);
  assert.equal(syncData.ok, true);
  assert.equal(syncData.sync.syncedCount, 1);
  assert.equal(syncData.count, 1);
  assert.equal(syncData.prescriptions[0].category, 'test-failure');

  // 4. --category 过滤
  const rCatEmpty = run(['workflow', 'heal', 'prescriptions', '--category', 'syntax', '--target', tmp, '--json'], tmp);
  assert.equal(rCatEmpty.status, 0);
  assert.equal(JSON.parse(rCatEmpty.stdout).count, 0);

  const rCatMatch = run(['workflow', 'heal', 'prescriptions', '--category', 'test-failure', '--target', tmp], tmp);
  assert.equal(rCatMatch.status, 0);
  assert.match(rCatMatch.stdout, /跨运行自愈经验处方库/);
  assert.match(rCatMatch.stdout, /test-failure/);
});
