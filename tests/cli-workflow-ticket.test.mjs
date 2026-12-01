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

function tmpRepo() {
  const dir = makeTmp('flow-kit-tkt-cli-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

test('CLI workflow ticket --help displays bilingual ticket help and sub-actions', () => {
  const rZh = run(['workflow', 'ticket', '--help']);
  assert.equal(rZh.status, 0);
  assert.match(rZh.stdout, /用法：flow-kit workflow ticket/);
  assert.match(rZh.stdout, /子动作：/);
  assert.match(rZh.stdout, /list \[--run <id>\]/);
  assert.match(rZh.stdout, /inspect <ticket-id> \[--run <id>\]/);
  assert.match(rZh.stdout, /distill --node <id> \[--run <id>\]/);

  const rEn = run(['workflow', 'ticket', '--help', '--lang', 'en']);
  assert.equal(rEn.status, 0);
  assert.match(rEn.stdout, /Usage: flow-kit workflow ticket/);
  assert.match(rEn.stdout, /Sub-actions:/);
  assert.match(rEn.stdout, /Agent ticket protocol & dynamic context distillation system/);

  // pipeline ticket 别名对称测试
  const rPipe = run(['pipeline', 'ticket', '-h']);
  assert.equal(rPipe.status, 0);
  assert.match(rPipe.stdout, /flow-kit pipeline ticket/);
});

test('CLI workflow ticket list handles empty runs gracefully', () => {
  const tmp = tmpRepo();

  // 1. 文本模式：无 DAG 运行
  const rText = run(['workflow', 'ticket', 'list', '--target', tmp], tmp);
  assert.equal(rText.status, 0);
  assert.match(rText.stdout, /暂无包含工单的 DAG 运行记录/);

  // 2. JSON 模式：无 DAG 运行
  const rJson = run(['workflow', 'ticket', 'list', '--target', tmp, '--json'], tmp);
  assert.equal(rJson.status, 0);
  const data = JSON.parse(rJson.stdout);
  assert.equal(data.ok, true);
  assert.deepEqual(data.tickets, []);
  assert.equal(data.runId, null);
});

test('CLI workflow ticket list, inspect, and distill work after pipeline execution', () => {
  const tmp = tmpRepo();
  const dagFile = path.join(tmp, 'pipeline.json');
  fs.writeFileSync(
    dagFile,
    JSON.stringify({
      name: 'ticket-cli-flow',
      nodes: [
        { id: 'arch-step', role: 'architect', action: 'noop', dependsOn: [] },
        { id: 'code-step', role: 'coder', action: 'noop', dependsOn: ['arch-step'] },
        { id: 'test-step', role: 'tester', action: 'noop', dependsOn: ['code-step'] },
      ],
    }),
    'utf8',
  );

  // 1. 先执行流水线生成工单
  const rRun = run(['workflow', 'dag', 'run', dagFile, '--target', tmp, '--json'], tmp);
  assert.equal(rRun.status, 0, rRun.stderr);
  const runData = JSON.parse(rRun.stdout);
  const runId = runData.runId;
  assert.ok(runId);

  // 2. ticket list 测试
  const rList = run(['workflow', 'ticket', 'list', '--target', tmp], tmp);
  assert.equal(rList.status, 0);
  assert.match(rList.stdout, /工单列表/);
  assert.match(rList.stdout, /arch-step/);
  assert.match(rList.stdout, /code-step/);
  assert.match(rList.stdout, /test-step/);

  // ticket list --json 测试
  const rListJson = run(['workflow', 'ticket', 'list', '--target', tmp, '--json'], tmp);
  assert.equal(rListJson.status, 0);
  const listJson = JSON.parse(rListJson.stdout);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.runId, runId);
  assert.equal(listJson.tickets.length, 3);
  const archTicket = listJson.tickets.find((t) => t.nodeId === 'arch-step');
  assert.ok(archTicket);
  assert.ok(archTicket.ticketId);

  // 3. ticket inspect 测试
  const rInspect = run(['workflow', 'ticket', 'inspect', archTicket.ticketId, '--target', tmp], tmp);
  assert.equal(rInspect.status, 0);
  assert.match(rInspect.stdout, /工单详情/);
  assert.match(rInspect.stdout, /arch-step/);
  assert.match(rInspect.stdout, /Token 预算/);

  // ticket inspect --json 测试
  const rInspectJson = run(['workflow', 'ticket', 'inspect', archTicket.ticketId, '--target', tmp, '--json'], tmp);
  assert.equal(rInspectJson.status, 0);
  const inspectJson = JSON.parse(rInspectJson.stdout);
  assert.equal(inspectJson.ok, true);
  assert.equal(inspectJson.ticket.ticketId, archTicket.ticketId);
  assert.equal(inspectJson.ticket.nodeId, 'arch-step');

  // ticket inspect 不存在的工单应返回非零退出码 (EXIT.TARGET = 3)
  const rInspectMissing = run(['workflow', 'ticket', 'inspect', 'tkt-nonexistent-id', '--target', tmp], tmp);
  assert.notEqual(rInspectMissing.status, 0);

  // 4. ticket distill 测试
  const rDistill = run(['workflow', 'ticket', 'distill', '--node', 'test-step', '--target', tmp], tmp);
  assert.equal(rDistill.status, 0);
  assert.match(rDistill.stdout, /蒸馏上下文预览/);
  assert.match(rDistill.stdout, /test-step/);
  assert.match(rDistill.stdout, /tester_focus/);

  // ticket distill --json 测试并覆盖角色视差
  const rDistillJson = run([
    'workflow', 'ticket', 'distill',
    '--node', 'test-step',
    '--role', 'reviewer',
    '--target', tmp,
    '--json',
  ], tmp);
  assert.equal(rDistillJson.status, 0);
  const distillJson = JSON.parse(rDistillJson.stdout);
  assert.equal(distillJson.ok, true);
  assert.equal(distillJson.nodeId, 'test-step');
  assert.equal(distillJson.role, 'reviewer');
  assert.equal(distillJson.perspective, 'reviewer_focus');
  assert.ok(distillJson.distilledContext);

  // ticket distill 缺少 --node 选项报错退出
  const rDistillNoNode = run(['workflow', 'ticket', 'distill', '--target', tmp], tmp);
  assert.equal(rDistillNoNode.status, 2);
});
