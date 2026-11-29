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
  const dir = makeTmp('flow-kit-workflow-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

test('CLI workflow --help and -h display top-level workflow help with exit code 0', () => {
  const r1 = run(['workflow', '--help']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /用法：\s+flow-kit workflow <check\|build\|status>/);
  assert.match(r1.stdout, /check/);
  assert.match(r1.stdout, /build/);
  assert.match(r1.stdout, /status/);

  const r2 = run(['workflow', '-h']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /用法：\s+flow-kit workflow <check\|build\|status>/);

  const r3 = run(['workflow', 'help']);
  assert.equal(r3.status, 0);
  assert.match(r3.stdout, /用法：\s+flow-kit workflow <check\|build\|status>/);

  const r4 = run(['help', 'workflow']);
  assert.equal(r4.status, 0);
  assert.match(r4.stdout, /用法：\s+flow-kit workflow <check\|build\|status>/);
});

test('CLI pipeline alias works identically for help', () => {
  const r1 = run(['pipeline', '--help']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /flow-kit pipeline <check\|build\|status>/);

  const r2 = run(['pipeline', '-h']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /flow-kit pipeline <check\|build\|status>/);

  const r3 = run(['pipeline', 'help']);
  assert.equal(r3.status, 0);
  assert.match(r3.stdout, /flow-kit pipeline <check\|build\|status>/);

  const r4 = run(['help', 'pipeline']);
  assert.equal(r4.status, 0);
  assert.match(r4.stdout, /flow-kit pipeline <check\|build\|status>/);
});

test('CLI workflow --help supports English localization via --lang en', () => {
  const r1 = run(['workflow', '--help', '--lang', 'en']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /Usage:\s+flow-kit workflow <check\|build\|status>/);
  assert.match(r1.stdout, /Subcommands:/);

  const r2 = run(['help', 'workflow', '--lang', 'en']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /Usage:\s+flow-kit workflow <check\|build\|status>/);

  const r3 = run(['pipeline', '--help', '--lang', 'en']);
  assert.equal(r3.status, 0);
  assert.match(r3.stdout, /Usage:\s+flow-kit workflow <check\|build\|status>/);
});

test('CLI workflow subcommands provide specific help messages', () => {
  const checkHelp = run(['workflow', 'check', '--help']);
  assert.equal(checkHelp.status, 0);
  assert.match(checkHelp.stdout, /flow-kit workflow check/);
  assert.match(checkHelp.stdout, /--strict/);

  const buildHelp = run(['workflow', 'build', '--help']);
  assert.equal(buildHelp.status, 0);
  assert.match(buildHelp.stdout, /flow-kit workflow build/);
  assert.match(buildHelp.stdout, /--dry-run/);

  const statusHelp = run(['workflow', 'status', '--help']);
  assert.equal(statusHelp.status, 0);
  assert.match(statusHelp.stdout, /flow-kit workflow status/);

  const checkHelpEn = run(['workflow', 'check', '--help', '--lang', 'en']);
  assert.equal(checkHelpEn.status, 0);
  assert.match(checkHelpEn.stdout, /flow-kit workflow check/);
  assert.match(checkHelpEn.stdout, /--strict/);

  const buildHelpEn = run(['workflow', 'build', '--help', '--lang', 'en']);
  assert.equal(buildHelpEn.status, 0);
  assert.match(buildHelpEn.stdout, /flow-kit workflow build/);

  const statusHelpEn = run(['workflow', 'status', '--help', '--lang', 'en']);
  assert.equal(statusHelpEn.status, 0);
  assert.match(statusHelpEn.stdout, /flow-kit workflow status/);

  const delegated = run(['workflow', 'help', 'check']);
  assert.equal(delegated.status, 0);
  assert.match(delegated.stdout, /flow-kit workflow check/);
});

test('CLI workflow check handles missing workflow/pipeline directory gracefully (skip mode)', () => {
  const dir = tmpRepo();

  // Text output (zh-CN)
  const r1 = run(['workflow', 'check', '--target', dir]);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /\[workflow\] 跳过：项目无 workflow\/ 或 \.agents\/pipelines\/ 目录/);

  // English output
  const r2 = run(['workflow', 'check', '--target', dir, '--lang', 'en']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /\[workflow\] Skipped: project has no workflow\/ or \.agents\/pipelines\/ directory/);

  // JSON output
  const r3 = run(['workflow', 'check', '--target', dir, '--json']);
  assert.equal(r3.status, 0);
  const j3 = JSON.parse(r3.stdout);
  assert.equal(j3.ok, true);
  assert.equal(j3.skipped, true);
});

test('CLI workflow status reports documents and runs in text and JSON mode', () => {
  const dir = tmpRepo();

  // 1. In empty repo
  const rEmpty = run(['workflow', 'status', '--target', dir]);
  assert.equal(rEmpty.status, 0);
  assert.match(rEmpty.stdout, /workflow 任务投影与流水线执行状态/);
  assert.match(rEmpty.stdout, /未发现 workflow\/ 目录/);

  const rEmptyJson = run(['workflow', 'status', '--target', dir, '--json']);
  assert.equal(rEmptyJson.status, 0);
  const ej = JSON.parse(rEmptyJson.stdout);
  assert.equal(ej.ok, true);
  assert.equal(ej.workflow, null);
  assert.equal(ej.execution.activeRun, null);

  // 2. Add an active workflow document
  const intentDir = path.join(dir, 'workflow', 'intents');
  fs.mkdirSync(intentDir, { recursive: true });
  fs.writeFileSync(
    path.join(intentDir, '2026-11-29-user-auth.md'),
    '---\nstatus: draft\nlevel: L1\nmodule: auth\n---\n# INTENT — User Authentication\n## 验收标准\n- [ ] JWT supported\n',
  );

  // 3. Add an active pipeline run cache
  const runCacheDir = path.join(dir, '.agents', 'cache', 'pipeline-runs');
  fs.mkdirSync(runCacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(runCacheDir, 'run-20261129-auth.json'),
    JSON.stringify({
      runId: 'run-20261129-auth',
      stage: 'triage',
      stopType: 'work-order',
      inFlight: false,
      requirement: 'Implement user auth JWT flow',
      updatedAt: '2026-11-29T18:00:00.000Z',
    }),
  );

  // 4. Test text output with active items
  const rActive = run(['workflow', 'status', '--target', dir]);
  assert.equal(rActive.status, 0);
  assert.match(rActive.stdout, /活跃 1 篇/);
  assert.match(rActive.stdout, /2026-11-29-user-auth \(L1, draft\) — User Authentication/);
  assert.match(rActive.stdout, /活跃 Run run-20261129-auth/);

  // 5. Test JSON output with active items
  const rActiveJson = run(['workflow', 'status', '--target', dir, '--json']);
  assert.equal(rActiveJson.status, 0);
  const aj = JSON.parse(rActiveJson.stdout);
  assert.equal(aj.ok, true);
  assert.equal(aj.workflow.activeCount, 1);
  assert.equal(aj.workflow.activeDocs[0].name, '2026-11-29-user-auth');
  assert.equal(aj.execution.activeRun.runId, 'run-20261129-auth');
  assert.equal(aj.execution.activeRun.stage, 'triage');

  // 6. Test English text output
  const rActiveEn = run(['workflow', 'status', '--target', dir, '--lang', 'en']);
  assert.equal(rActiveEn.status, 0);
  assert.match(rActiveEn.stdout, /Workflow documents: 1 active/);
  assert.match(rActiveEn.stdout, /Active run run-20261129-auth/);
});

test('CLI workflow build fails if target has no workflow directory', () => {
  const dir = tmpRepo();
  const r = run(['workflow', 'build', '--target', dir]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /未找到 workflow 目录/);

  const rEn = run(['workflow', 'build', '--target', dir, '--lang', 'en']);
  assert.equal(rEn.status, 3);
  assert.match(rEn.stderr, /workflow directory not found/);
});

test('CLI workflow unknown subcommand fails with BAD_ARGS', () => {
  const r1 = run(['workflow', 'invalid_subcommand']);
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /未知 workflow 子命令/);

  const r2 = run(['workflow', 'invalid_subcommand', '--lang', 'en']);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /unknown workflow subcommand/);
});

test('CLI workflow check and build in installed project', () => {
  const dir = tmpRepo();
  const installRes = run(['install', '--agent', 'claude', '--lang', 'zh-CN', '--stack', 'node', '--target', dir]);
  assert.equal(installRes.status, 0, installRes.stderr);

  // 1. workflow check on installed repo
  const checkRes = run(['workflow', 'check', '--target', dir]);
  assert.equal(checkRes.status, 0, checkRes.stderr);

  // 2. workflow check --json
  const checkJson = run(['workflow', 'check', '--target', dir, '--json']);
  assert.equal(checkJson.status, 0, checkJson.stderr);
  const cj = JSON.parse(checkJson.stdout);
  assert.equal(cj.ok, true);

  // 3. pipeline alias check
  const pipeCheck = run(['pipeline', 'check', '--target', dir]);
  assert.equal(pipeCheck.status, 0, pipeCheck.stderr);

  // 4. workflow build --dry-run
  const buildDry = run(['workflow', 'build', '--target', dir, '--dry-run']);
  assert.equal(buildDry.status, 0, buildDry.stderr);

  // 5. workflow build --dry-run --json
  const buildDryJson = run(['workflow', 'build', '--target', dir, '--dry-run', '--json']);
  assert.equal(buildDryJson.status, 0, buildDryJson.stderr);
  const bj = JSON.parse(buildDryJson.stdout);
  assert.equal(bj.ok, true);
  assert.equal(bj.dryRun, true);
});

test('CLI workflow check --strict fails on advisory warnings in text mode', () => {
  const dir = tmpRepo();
  const pipelinesDir = path.join(dir, '.agents', 'pipelines');
  fs.mkdirSync(pipelinesDir, { recursive: true });
  // W3 告警样例：frontmatter 缺 name，其余合法（gate 形态 stage、无 error）——advisory 不阻断，
  // workflows-check 文本输出在告警行与汇总行打 ⚠️（errorCount 0 → exit 0）
  fs.writeFileSync(
    path.join(pipelinesDir, 'demo-pipeline.md'),
    '---\ndescription: demo pipeline\n---\n\n# Demo Pipeline\n\n'
    + '| id | after | role | step | files | gate | retries |\n'
    + '|---|---|---|---|---|---|---|\n'
    + '| ship | — | — | — | — | pnpm test | — |\n',
  );

  // 文本模式：W3 仅告警 → exit 0，但 stdout 带 ⚠️（strict 缺省不判红）
  const r1 = run(['workflow', 'check', '--target', dir]);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /W3 frontmatter 缺 name/);
  assert.match(r1.stdout, /⚠️/);

  // --strict：文本模式遇 ⚠️ 判红 → exit 1
  const r2 = run(['workflow', 'check', '--target', dir, '--strict']);
  assert.equal(r2.status, 1);
  assert.match(r2.stdout, /⚠️/);
});

test('CLI workflow check and build tolerate partial workflow tree without ENOENT stacks', () => {
  const dir = tmpRepo();
  const intentDir = path.join(dir, 'workflow', 'intents');
  fs.mkdirSync(intentDir, { recursive: true });
  fs.writeFileSync(
    path.join(intentDir, '2026-01-01-demo.md'),
    '---\n状态: draft\n级别: L1\n模块: demo\n日期: 2026-01-01\n---\n# INTENT — Demo\n',
  );

  // check：specs/plans/incidents 缺失 → 生成器按无文档处理，INDEX 缺失判漂移（exit 1），不裸崩
  const r1 = run(['workflow', 'check', '--target', dir]);
  assert.ok(r1.status === 0 || r1.status === 1, `exit ${r1.status}`);
  const out1 = r1.stdout + r1.stderr;
  assert.doesNotMatch(out1, /ENOENT/);
  assert.doesNotMatch(out1, /    at /);

  // build（非 dry-run）：实际写盘生成 workflow/INDEX.md，exit 0
  const r2 = run(['workflow', 'build', '--target', dir]);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  const indexText = fs.readFileSync(path.join(dir, 'workflow', 'INDEX.md'), 'utf8');
  assert.match(indexText, /GENERATED:BEGIN/);
  assert.match(indexText, /2026-01-01-demo/);
});

test('CLI workflow status --json derives active statuses from the enum single source', () => {
  const dir = tmpRepo();
  fs.mkdirSync(path.join(dir, 'workflow', 'intents'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workflow', 'incidents'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'workflow', 'intents', '2026-01-01-demo.md'),
    '---\n状态: draft\n级别: L1\n模块: demo\n日期: 2026-01-01\n---\n# INTENT — Demo\n',
  );
  // fixed 不在单源 incident.status.active（=open）内 → 档案；open 活跃
  // （旧硬编码 ACTIVE_STATUSES 含 fixing/fixed，会把 fixed 误判活跃——本用例守住单源口径）
  fs.writeFileSync(
    path.join(dir, 'workflow', 'incidents', '2026-01-02-fixed.md'),
    '---\n状态: fixed\n级别: L1\n模块: demo\n发现: 2026-01-02\n---\n# INCIDENT — Fixed Demo\n',
  );
  fs.writeFileSync(
    path.join(dir, 'workflow', 'incidents', '2026-01-03-open.md'),
    '---\n状态: open\n级别: L1\n模块: demo\n发现: 2026-01-03\n---\n# INCIDENT — Open Demo\n',
  );

  const r = run(['workflow', 'status', '--target', dir, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  const names = j.workflow.activeDocs.map((d) => d.name);
  assert.ok(names.includes('2026-01-03-open'), 'open incident must be active');
  assert.ok(!names.includes('2026-01-02-fixed'), 'fixed incident must be archived');
});
