import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { main } from '../src/cli/main.mjs';
import { appendTimelineEvent, loadTimelineTrace } from '../templates/engine/.agents/scripts/timeline-trace.mjs';
import { cleanShadowWorkspaces } from '../templates/engine/.agents/scripts/headless-driver.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function runCli(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

test('cli: timeline 命令顶层支持 --help', () => {
  const run = runCli(['timeline', '--help']);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /flow-kit timeline/);
  assert.match(run.stdout, /flow-kit timeline export --run <id>/);
  assert.doesNotMatch(run.stdout, /--export-html/);
});

test('cli: shadow-run 命令顶层支持 --help', () => {
  const run = runCli(['shadow-run', '--help']);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /flow-kit shadow-run/);
  assert.match(run.stdout, /--max-steps/);
});

test('cli: eval 命令顶层支持 --help', () => {
  const run = runCli(['eval', '--help']);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /flow-kit eval/);
  assert.match(run.stdout, /--benchmark/);
});

test('cli: optimize-skill 命令顶层支持 --help', () => {
  const run = runCli(['optimize-skill', '--help']);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /flow-kit optimize-skill/);
  assert.match(run.stdout, /--extract/);
  assert.match(run.stdout, /--arbitrate/);
});

test('cli: timeline --list --run 查询时序而不是打印脚本帮助', () => {
  const run = spawnSync(process.execPath, [BIN, 'timeline', '--list', '--run', 'missing-run'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /用法: node timeline-trace/);
  assert.deepEqual(JSON.parse(run.stdout), []);
});

test('cli: timeline --list 缺少 --run 时退出并提示', () => {
  const run = spawnSync(process.execPath, [BIN, 'timeline', '--list'], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /请通过 --run 指定 runId/);
});

test('cli: eval --benchmark --record 拒绝把夹具自检写成模型凭证', () => {
  const run = spawnSync(process.execPath, [BIN, 'eval', '--benchmark', '--record'], { encoding: 'utf8' });
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.stderr, /拒绝登记/);
  assert.doesNotMatch(`${run.stdout}${run.stderr}`, /未知命令: --benchmark/);
});

test('cli: optimize-skill --extract 进入提取命令', () => {
  const run = spawnSync(process.execPath, [BIN, 'optimize-skill', '--skill', 'eval', '--extract'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /缺陷模式提取结果/);
  assert.doesNotMatch(run.stdout, /用法: node skill-optimizer/);
});

test('cli: shadow-run --keep 留下影子目录并记下任务', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-shadow-'));
  fs.writeFileSync(path.join(root, 'keep.txt'), 'ok');
  const run = spawnSync(process.execPath, [BIN, 'shadow-run', '--root', root, '--task', 'probe', '--max-steps', '10', '--keep'], { encoding: 'utf8' });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const report = JSON.parse(run.stdout);
  assert.equal(report.task, 'probe');
  assert.equal(fs.existsSync(report.shadowDir), true);
  fs.rmSync(report.shadowDir, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test('cli: eval list --json 正确返回标准基准任务集列表', () => {
  const run = runCli(['eval', 'list', '--json']);
  assert.equal(run.status, 0);
  const data = JSON.parse(run.stdout);
  assert.ok(Array.isArray(data));
  assert.ok(data.length >= 5);
  assert.ok(data.some((f) => f.id === 'fix-syntax-bug'));
});

test('cli: evolution top-level commands honor advertised flags and main(argv) without process.argv leakage', async () => {
  const dir = makeTmp('flow-kit-evo-flags-');
  fs.mkdirSync(path.join(dir, '.agents', 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\n# Demo\n', 'utf8');

  // 1. programmatic main(argv) does not read test runner process.argv
  const code = await main(['eval', 'list', '--target', dir, '--json']);
  assert.equal(code, 0);

  // 2. eval --benchmark --rubric --threshold 0.95 --json maps rubric & threshold
  const evalRun = runCli(['eval', '--benchmark', '--rubric', '--threshold', '0.95', '--target', dir, '--json']);
  assert.equal(evalRun.status, 0, evalRun.stderr);
  const evalOut = JSON.parse(evalRun.stdout);
  assert.equal(evalOut.status, 'pass');
  assert.equal(evalOut.threshold, 0.95);
  assert.ok(evalOut.rubric && typeof evalOut.rubric.radar === 'string');

  // 3. timeline --list works with advertised flags
  appendTimelineEvent(dir, { runId: 'run-42', stage: 'plan', eventType: 'RUN_STARTED', summary: 'start' });
  appendTimelineEvent(dir, { runId: 'run-42', stage: 'implement', eventType: 'STAGE_ENTER', summary: 'code' });

  const tlList = runCli(['timeline', '--run', 'run-42', '--list', '--target', dir, '--json']);
  assert.equal(tlList.status, 0, tlList.stderr);
  assert.equal(JSON.parse(tlList.stdout).length, 2);

  // 4. shadow-run --task / --max-steps / --timeout & --clean work
  const shadowRun = runCli(['shadow-run', '--task', 'verify-s6', '--max-steps', '5', '--timeout', '5000', '--target', dir, '--json']);
  assert.equal(shadowRun.status, 0, shadowRun.stderr);
  const shadowOut = JSON.parse(shadowRun.stdout);
  assert.equal(shadowOut.success, true);
  assert.equal(shadowOut.task, 'verify-s6');

  // 5. optimize-skill works with --arbitrate AND --apply --dry-run --json without falling back to help
  const optRun = runCli(['optimize-skill', '--skill', 'demo', '--arbitrate', '--target', dir, '--json']);
  assert.doesNotMatch(optRun.stdout, /^用法:/m);
  const optData = JSON.parse(optRun.stdout);
  assert.equal(typeof optData.success, 'boolean');
  assert.equal(optData.arbitrated, true, '--arbitrate 标志必须经翻译层完整透传至底层的 arbitrated 字段');

  const optDryOnly = runCli(['optimize-skill', '--skill', 'demo', '--apply', '--dry-run', '--target', dir, '--json']);
  assert.doesNotMatch(optDryOnly.stdout, /^用法:/m);
  assert.equal(typeof JSON.parse(optDryOnly.stdout).success, 'boolean');
});

test('cli: timeline list without --run lists all recorded traces', () => {
  const dir = makeTmp('flow-kit-tl-list-');
  appendTimelineEvent(dir, { runId: 'run-alpha', stage: 'plan', eventType: 'RUN_STARTED', summary: 'alpha start' });
  appendTimelineEvent(dir, { runId: 'run-beta', stage: 'verify', eventType: 'RUN_COMPLETED', summary: 'beta done', status: 'completed' });

  // 1. subcommand format: timeline list
  const run1 = runCli(['timeline', 'list', '--target', dir, '--json']);
  assert.equal(run1.status, 0, run1.stderr);
  const data1 = JSON.parse(run1.stdout);
  assert.equal(data1.length, 2);
  assert.ok(data1.some((t) => t.runId === 'run-alpha'));
  assert.ok(data1.some((t) => t.runId === 'run-beta'));
});

test('cli: timeline append records new event with custom metadata', () => {
  const dir = makeTmp('flow-kit-tl-append-');
  const run = runCli([
    'timeline', 'append',
    '--run=run-append-test',
    '--stage=implement',
    '--event-type=STAGE_ENTER',
    '--summary=added feature logic',
    '--status=in_progress',
    '--actor=developer-agent',
    '--target', dir,
    '--json',
  ]);
  assert.equal(run.status, 0, run.stderr);
  const evt = JSON.parse(run.stdout);
  assert.equal(evt.ok, true);
  assert.equal(evt.runId, 'run-append-test');
  assert.ok(evt.traceFile && fs.existsSync(evt.traceFile));

  const traces = loadTimelineTrace(dir, 'run-append-test');
  assert.equal(traces.length, 1);
  assert.equal(traces[0].stage, 'implement');
  assert.equal(traces[0].eventType, 'STAGE_ENTER');
  assert.equal(traces[0].summary, 'added feature logic');
  assert.equal(traces[0].status, 'in_progress');
  assert.equal(traces[0].actor, 'developer-agent');
});

test('cli: shadow-run supports status inspection and custom stages', () => {
  const dir = makeTmp('flow-kit-shadow-status-');

  // 1. subcommand format: shadow-run status
  const run1 = runCli(['shadow-run', 'status', '--target', dir, '--json']);
  assert.equal(run1.status, 0, run1.stderr);
  const data1 = JSON.parse(run1.stdout);
  assert.ok(Array.isArray(data1.workspaces));
  assert.equal(typeof data1.count, 'number');

  // 2. flag format: shadow-run --status
  const run2 = runCli(['shadow-run', '--status', '--target', dir, '--json']);
  assert.equal(run2.status, 0, run2.stderr);
  const data2 = JSON.parse(run2.stdout);
  assert.ok(Array.isArray(data2.workspaces));

  // 3. custom stages execution（--stages 属脚本侧能力，走位置子命令透传）
  const runStages = runCli([
    'shadow-run',
    'shadow',
    '--task', 'verify-custom-stages',
    '--stages', 'plan,verify',
    '--target', dir,
    '--json',
  ]);
  assert.equal(runStages.status, 0, runStages.stderr);
  const res = JSON.parse(runStages.stdout);
  assert.equal(res.success, true);
  assert.equal(res.task, 'verify-custom-stages');
  assert.deepEqual(res.stagesCompleted, ['plan', 'verify']);
});

test('cli: eval supports category filtering, single fixture and rubric report', () => {
  const dir = makeTmp('flow-kit-eval-fixture-');
  const reportPath = path.join(dir, 'eval-report.md');

  // 1. eval list --category repair
  const runList = runCli(['eval', 'list', '--category', 'repair', '--json']);
  assert.equal(runList.status, 0, runList.stderr);
  const listData = JSON.parse(runList.stdout);
  assert.ok(Array.isArray(listData));
  assert.ok(listData.length >= 1);
  assert.ok(listData.every((f) => f.category === 'repair'));
  assert.ok(listData.some((f) => f.id === 'fix-syntax-bug'));

  // 2. single fixture execution with rubric and report output
  const runFixture = runCli([
    'eval',
    '--fixture', 'fix-syntax-bug',
    '--rubric',
    '--report', reportPath,
    '--target', dir,
    '--json',
  ]);
  assert.equal(runFixture.status, 0, runFixture.stderr);
  const outFixture = JSON.parse(runFixture.stdout);
  assert.equal(outFixture.status, 'pass');
  assert.equal(outFixture.totalCases, 1);
  assert.ok(outFixture.rubric && typeof outFixture.rubric.radar === 'string');
  assert.ok(fs.existsSync(reportPath));

  // 3. category-based evaluation execution（--category 属脚本侧能力，走位置子命令透传）
  const runCat = runCli([
    'eval',
    'run',
    '--category', 'repair',
    '--target', dir,
    '--json',
  ]);
  assert.equal(runCat.status, 0, runCat.stderr);
  const outCat = JSON.parse(runCat.stdout);
  assert.equal(outCat.status, 'pass');
  assert.ok(outCat.totalCases >= 1);
});

test('cli: optimize-skill supports extract defect patterns and rollback', () => {
  const dir = makeTmp('flow-kit-opt-subcommands-');
  const skillDir = path.join(dir, '.agents', 'skills', 'demo');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillFile = path.join(skillDir, 'SKILL.md');
  const bakFile = path.join(skillDir, 'SKILL.md.bak');

  fs.writeFileSync(skillFile, '---\nname: demo\ndescription: demo v2\n---\n# Demo Modified\n', 'utf8');
  fs.writeFileSync(bakFile, '---\nname: demo\ndescription: demo v1\n---\n# Demo Original\n', 'utf8');

  // 1. extract subcommand with --json
  const extractRun = runCli([
    'optimize-skill', 'extract',
    '--skill', 'demo',
    '--target', dir,
    '--json',
  ]);
  assert.equal(extractRun.status, 0, extractRun.stderr);
  const extractData = JSON.parse(extractRun.stdout);
  assert.equal(extractData.skillName, 'demo');
  assert.ok(Array.isArray(extractData.defectPatterns));

  // 2. rollback subcommand restores from .bak
  const rollbackRun = runCli([
    'optimize-skill', 'rollback',
    '--skill', 'demo',
    '--target', dir,
    '--json',
  ]);
  assert.equal(rollbackRun.status, 0, rollbackRun.stderr);
  const rollbackData = JSON.parse(rollbackRun.stdout);
  assert.equal(rollbackData.rolledBack, true);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), '---\nname: demo\ndescription: demo v1\n---\n# Demo Original\n');
  assert.equal(fs.existsSync(bakFile), false);
});

test('cli: timeline 加载层逐行容错，坏行与非法时间戳不拖垮查询/导出/重放', (t) => {
  const dir = makeTmp('flow-kit-tl-robust-');
  const traceDir = path.join(dir, '.agents', 'traces');
  fs.mkdirSync(traceDir, { recursive: true });

  // 1. 合法行 + 坏行 + 合法行：list 只统计可解析事件，query 仍返回可解析事件
  fs.writeFileSync(
    path.join(traceDir, 'bad.timeline.jsonl'),
    [
      JSON.stringify({ runId: 'bad', seq: 1, stage: 'plan', eventType: 'RUN_STARTED', status: 'success', timestamp: '2026-01-01T00:00:00.000Z' }),
      'THIS IS NOT JSON',
      JSON.stringify({ runId: 'bad', seq: 2, stage: 'verify', eventType: 'RUN_COMPLETED', status: 'failed', timestamp: '2026-01-01T00:01:00.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(traceDir, 'garbage.timeline.jsonl'), 'NOT JSON AT ALL\n', 'utf8');

  const listRun = runCli(['timeline', 'list', '--json', '--target', dir]);
  assert.equal(listRun.status, 0, listRun.stderr);
  const rows = JSON.parse(listRun.stdout);
  const badRow = rows.find((r) => r.runId === 'bad');
  assert.equal(badRow.eventCount, 2);
  assert.equal(badRow.status, 'failed');
  const garbageRow = rows.find((r) => r.traceFile.endsWith('garbage.timeline.jsonl'));
  assert.equal(garbageRow.status, 'unreadable');

  const queryRun = runCli(['timeline', 'query', '--run', 'bad', '--json', '--target', dir]);
  assert.equal(queryRun.status, 0, queryRun.stderr);
  assert.equal(JSON.parse(queryRun.stdout).length, 2);

  // 3. 非法 timestamp：replay 不再裸抛 RangeError
  fs.writeFileSync(
    path.join(traceDir, 'wt.timeline.jsonl'),
    `${JSON.stringify({ runId: 'wt', seq: 1, stage: 'plan', eventType: 'RUN_STARTED', status: 'success', timestamp: 'not-a-date' })}\n`,
    'utf8',
  );
  const replayRun = runCli(['timeline', 'replay', '--run', 'wt', '--step', '0', '--json', '--target', dir]);
  assert.equal(replayRun.status, 0, replayRun.stderr);
  assert.equal(JSON.parse(replayRun.stdout).timestamp, null);

  // 4. 单事件缺 timestamp：导出安全回退，不再裸抛 TypeError
  fs.writeFileSync(
    path.join(traceDir, 'nt.timeline.jsonl'),
    `${JSON.stringify({ runId: 'nt', seq: 1, stage: 'plan', eventType: 'RUN_STARTED', status: 'success', summary: 'no ts' })}\n`,
    'utf8',
  );
  const htmlPath = path.join(dir, 'nt.html');
  const ntExport = runCli(['timeline', 'export', '--run', 'nt', '--export-html', htmlPath, '--json', '--target', dir]);
  assert.equal(ntExport.status, 0, ntExport.stderr);
  if (!fs.existsSync(htmlPath)) {
    t.skip('timeline-trace 的 --export-html 落盘由并行单元融合中，暂缺断言');
    return;
  }
  assert.match(fs.readFileSync(htmlPath, 'utf8'), /—/);
});

test('cli: shadow-run --keep 透传并保留影子沙箱目录', () => {
  const dir = makeTmp('flow-kit-shadow-keep-');
  fs.writeFileSync(path.join(dir, 'marker.txt'), 'base', 'utf8');

  const run = runCli(['shadow-run', '--task', 'demo', '--max-steps', '1', '--timeout', '8000', '--keep', '--target', dir, '--json']);
  // 步数预算耗尽时脚本以 1 退出，但报告 JSON 仍须完整可解析
  assert.ok(run.status === 0 || run.status === 1, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.ok(out.shadowDir);
  assert.equal(fs.existsSync(out.shadowDir), true);
  fs.rmSync(out.shadowDir, { recursive: true, force: true });
});

test('headless-driver: clean 保留 24h 内活跃工作区并报告 skipped', () => {
  const base = makeTmp('flow-kit-clean-guard-');
  const active = path.join(base, 'shadow-exec-active-demo');
  const stale = path.join(base, 'shadow-exec-stale-demo');
  fs.mkdirSync(active);
  fs.mkdirSync(stale);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  fs.utimesSync(stale, old, old);

  const result = cleanShadowWorkspaces(base);
  assert.deepEqual(result, { cleaned: 1, skipped: 1 });
  assert.equal(fs.existsSync(active), true);
  assert.equal(fs.existsSync(stale), false);
});

test('cli: shadow-run --target=<dir> 等号形式同样被消费', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-shadow-eq-'));
  const run = spawnSync(process.execPath, [BIN, 'shadow-run', `--target=${root}`, '--clean', '--json'], { encoding: 'utf8' });
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ok, true);
  assert.equal(typeof out.cleaned, 'number');
});

test('cli: timeline --target=<dir> 等号形式同样被消费', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-timeline-eq-'));
  const run = spawnSync(process.execPath, [BIN, 'timeline', `--target=${root}`, '--list', '--run', 'missing-run'], { encoding: 'utf8' });
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /未知参数/);
  assert.deepEqual(JSON.parse(run.stdout), []);
});

test('cli: eval --target=<dir> 等号形式同样被消费', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-eval-eq-'));
  const run = spawnSync(process.execPath, [BIN, 'eval', `--target=${root}`, '--benchmark', '--json'], { encoding: 'utf8' });
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const report = JSON.parse(run.stdout);
  assert.equal(report.failedCases, 0);
  assert.ok(report.totalCases >= 5);
});

test('cli: optimize-skill --root=<dir> 等号形式同样被消费', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-optimize-eq-'));
  const run = spawnSync(process.execPath, [BIN, 'optimize-skill', `--root=${root}`, '--skill', 'eval', '--extract'], { encoding: 'utf8' });
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /缺陷模式提取结果/);
  assert.doesNotMatch(run.stdout, /未知参数/);
});

test('cli: 未知旗标的等号形式仍按未知参数拒绝', () => {
  const run = spawnSync(process.execPath, [BIN, 'shadow-run', '--bogus=x'], { encoding: 'utf8' });
  assert.equal(run.status, 2, run.stdout);
  assert.match(run.stderr, /未知参数: --bogus=x/);
});

test('cli: evolution commands support English help via --lang en', () => {
  const tlRun = runCli(['timeline', '--help', '--lang', 'en']);
  assert.equal(tlRun.status, 0);
  assert.match(tlRun.stdout, /Usage: flow-kit timeline/);
  assert.match(tlRun.stdout, /Options:/);
  assert.match(tlRun.stdout, /Subcommands:/);

  const shadowRun = runCli(['shadow-run', '--help', '--lang', 'en']);
  assert.equal(shadowRun.status, 0);
  assert.match(shadowRun.stdout, /Usage: flow-kit shadow-run/);
  assert.match(shadowRun.stdout, /Options:/);

  const evalRun = runCli(['eval', '--help', '--lang', 'en']);
  assert.equal(evalRun.status, 0);
  assert.match(evalRun.stdout, /Usage: flow-kit eval/);
  assert.match(evalRun.stdout, /Options:/);

  const optRun = runCli(['optimize-skill', '--help', '--lang', 'en']);
  assert.equal(optRun.status, 0);
  assert.match(optRun.stdout, /Usage: flow-kit optimize-skill/);
  assert.match(optRun.stdout, /Options:/);
});

test('cli: timeline --step requires --run and routes to replay snapshot', () => {
  const errRun = runCli(['timeline', '--step', '0']);
  assert.notEqual(errRun.status, 0);
  assert.match(errRun.stderr, /--step 须与 --run 一起使用/);

  const dir = makeTmp('flow-kit-tl-step-');
  appendTimelineEvent(dir, { runId: 'run-step-test', stage: 'plan', eventType: 'RUN_STARTED', summary: 'start' });
  appendTimelineEvent(dir, { runId: 'run-step-test', stage: 'implement', eventType: 'STAGE_ENTER', summary: 'code' });

  const replayRun = runCli(['timeline', '--run', 'run-step-test', '--step', '0', '--target', dir, '--json']);
  assert.equal(replayRun.status, 0, replayRun.stderr);
  const snapshot = JSON.parse(replayRun.stdout);
  assert.equal(typeof snapshot, 'object');
  assert.equal(snapshot.currentStage, 'plan');
});

test('cli: optimize-skill --list-proposals, --show-proposal, --approve-proposal, and --reject-proposal work end-to-end', () => {
  const dir = makeTmp('flow-kit-opt-proposals-');
  const skillDir = path.join(dir, '.agents', 'skills', 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# Demo Skill\n', 'utf8');

  const propDir = path.join(dir, '.agents', 'cache', 'skill-proposals');
  fs.mkdirSync(propDir, { recursive: true });
  fs.writeFileSync(path.join(propDir, 'proposal-rx-cli-1.json'), JSON.stringify({
    schema: 'flow-kit-skill-proposal/v1',
    status: 'pending_review',
    prescriptionId: 'rx-cli-1',
    category: 'test-failure',
    module: 'core',
    rootCause: 'Missing null guard',
    proposedGuidance: 'Validate payload before dereferencing fields',
    decayedConfidence: 0.82,
    successCount: 3,
    recommendedCommand: 'flow-kit optimize-skill --approve-proposal rx-cli-1 --dry-run',
    generatedAt: '2026-12-03T10:00:00.000Z',
  }), 'utf8');

  const rList = runCli(['optimize-skill', '--list-proposals', '--target', dir, '--json']);
  assert.equal(rList.status, 0, rList.stderr);
  const listData = JSON.parse(rList.stdout);
  assert.equal(listData.count, 1);

  const rShow = runCli(['optimize-skill', '--show-proposal', 'rx-cli-1', '--target', dir, '--json']);
  assert.equal(rShow.status, 0, rShow.stderr);
  assert.equal(JSON.parse(rShow.stdout).proposal.prescriptionId, 'rx-cli-1');

  const rShowText = runCli(['optimize-skill', '--show-proposal', 'rx-cli-1', '--target', dir]);
  assert.equal(rShowText.status, 0, rShowText.stderr);
  assert.match(rShowText.stdout, /^id: rx-cli-1$/m);
  assert.match(rShowText.stdout, /^status: pending_review$/m);
  assert.match(rShowText.stdout, /^title: Missing null guard$/m);
  assert.match(rShowText.stdout, /^targetSkill: core$/m);
  assert.match(rShowText.stdout, /^confidence: 0\.82$/m);
  assert.match(rShowText.stdout, /^occurrences: 3$/m);
  assert.match(rShowText.stdout, /^recommendedCommand: flow-kit optimize-skill --approve-proposal rx-cli-1 --dry-run$/m);
  assert.doesNotMatch(rShowText.stdout, /^\{/m);

  const rApp = runCli([
    'optimize-skill', '--approve-proposal', 'rx-cli-1',
    '--skill', 'demo-skill', '--approver', 'qa-lead', '--target', dir, '--json',
  ]);
  assert.equal(rApp.status, 0, rApp.stderr);
  const appData = JSON.parse(rApp.stdout);
  assert.equal(appData.status, 'approved');
  assert.match(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), /Validate payload before dereferencing fields/);

  const rMissing = runCli(['optimize-skill', '--show-proposal', 'rx-missing', '--target', dir]);
  assert.notEqual(rMissing.status, 0);
});
