import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doctorCommand, doctorSummaryLine, flowKitVersionDrift } from '../src/commands/doctor.mjs';
import { kitVersionDrift } from '../src/install/version.mjs';
import { parseArgs } from '../src/cli/args.mjs';
import { makeT } from '../src/i18n.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(KIT, 'package.json'), 'utf8')).version;

function tmpRepo() {
  const dir = makeTmp('flow-kit-doctor-cli-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function runIn(args, dir, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1', ...extraEnv },
  });
}

function install(dir, extra = []) {
  // 2026-12-12：enterprise 需 write/shell 保证；claude 满足，trae 不再可作企业档夹具。
  return runIn(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', ...extra], dir);
}

function setManifestVersion(dir, version) {
  const file = path.join(dir, '.agents/install-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.version = version;
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function cliVersionCheck(json) {
  return json.checks.find((check) => check.name === 'cli-version');
}

// 假 flow-kit 命令两种平台都要有（CI 跑 ubuntu 和 windows）：
// Windows 下 doctor 用 shell:true 探测，cmd.exe 按 PATHEXT 解析 .cmd；POSIX 下是无扩展名 sh 脚本。
function writeFakeFlowKit(binDir, output) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'flow-kit.cmd'), `@echo off\r\necho ${output}\r\n`, 'utf8');
  } else {
    const file = path.join(binDir, 'flow-kit');
    fs.writeFileSync(file, `#!/bin/sh\necho ${output}\n`, 'utf8');
    fs.chmodSync(file, 0o755);
  }
}

function doctorJson(dir, binDir) {
  const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
  const r = runIn(['doctor', '--target', '.', '--json'], dir, env);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function flowKitCliCheck(json) {
  return json.checks.find((c) => c.name === 'flow-kit cli');
}

test('flowKitVersionDrift parses cli output and compares against the manifest version', () => {
  assert.deepEqual(flowKitVersionDrift('2.12.1', '9.9.9'), { cli: '2.12.1', manifest: '9.9.9' });
  assert.deepEqual(flowKitVersionDrift('v2.12.1', '9.9.9'), { cli: '2.12.1', manifest: '9.9.9' });
  assert.deepEqual(flowKitVersionDrift('flow-kit 2.12.1', '9.9.9'), { cli: '2.12.1', manifest: '9.9.9' });
  assert.equal(flowKitVersionDrift('abc', '2.12.3'), null);
  assert.equal(flowKitVersionDrift('2.12.3', ''), null, 'an unparseable manifest version must skip the comparison');
  assert.equal(flowKitVersionDrift('2.12.3', '2.12.3'), null, 'equal versions must not drift');
  assert.deepEqual(flowKitVersionDrift('2.12.1', '2.12.3'), { cli: '2.12.1', manifest: '2.12.3' });
});

// 汇总行三态：仅告警不是「全过」；有失败仍走 doctor.fail；无告警保持旧文案。
test('doctor summary line counts warnings only when there are no failures', () => {
  const zh = makeT('zh-CN');
  const en = makeT('en');
  assert.equal(doctorSummaryLine(zh, { failed: 0, warn: 0, total: 40 }), 'doctor 全过（40 项）');
  assert.equal(
    doctorSummaryLine(zh, { failed: 0, warn: 3, total: 40 }),
    'doctor 通过（40 项，其中 3 项提示需留意，见上方 ! 行）',
  );
  assert.equal(doctorSummaryLine(zh, { failed: 2, warn: 3, total: 40 }), 'doctor 失败：2/40 项');
  assert.equal(
    doctorSummaryLine(en, { failed: 0, warn: 3, total: 40 }),
    'doctor passed (40 checks, 3 with warnings; see the ! lines above)',
  );
  assert.equal(doctorSummaryLine(en, { failed: 2, warn: 3, total: 40 }), 'doctor failed: 2/40 checks');
});

// 汇总行端到端：无告警保持旧文案；仅告警点名提示数；有失败保持旧失败文案。
test('doctor keeps the plain pass line when no check warns', () => {
  const dir = tmpRepo();
  const installed = runIn(
    ['install', '--agent', 'claude', '--stack', 'node', '--ci', 'github', '--tier', 'lean', '--target', '.'],
    dir,
  );
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(runIn(['rules', 'init'], dir).status, 0);
  fs.mkdirSync(path.join(dir, '.agents/evals'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents/evals/eval-log.json'), '{"entries":[{}]}\n', 'utf8');

  const binDir = makeTmp('flow-kit-doctor-cli-bin-');
  writeFakeFlowKit(binDir, PKG_VERSION);
  const r = runIn(['doctor', '--target', '.'], dir, { PATH: `${binDir}${path.delimiter}${process.env.PATH}` });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /^! /m);
  assert.match(r.stdout.trimEnd().split(/\r?\n/).at(-1), /^doctor 全过（\d+ 项）$/);
});

test('doctor summary names the warning count when checks pass with warnings', () => {
  const dir = tmpRepo();
  assert.equal(install(dir).status, 0);

  const r = runIn(['doctor', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trimEnd().split(/\r?\n/);
  const warn = lines.filter((line) => line.startsWith('! ')).length;
  assert.ok(warn > 0, r.stdout);
  const total = lines.filter((line) => /^[✓!✗] /.test(line)).length;
  assert.equal(lines.at(-1), `doctor 通过（${total} 项，其中 ${warn} 项提示需留意，见上方 ! 行）`);
});

test('doctor keeps the failure summary when checks fail', () => {
  const dir = tmpRepo();
  const r = runIn(['doctor', '--target', '.'], dir);
  assert.equal(r.status, 1, r.stderr);
  const lines = r.stdout.trimEnd().split(/\r?\n/);
  const failed = lines.filter((line) => line.startsWith('✗ ')).length;
  assert.ok(failed > 0);
  const total = lines.filter((line) => /^[✓!✗] /.test(line)).length;
  assert.equal(lines.at(-1), `doctor 失败：${failed}/${total} 项`);
});

test('doctor warns but stays green when the flow-kit on PATH differs from the manifest version', () => {
  const dir = tmpRepo();
  assert.equal(install(dir).status, 0, 'install must succeed');

  const binDir = makeTmp('flow-kit-doctor-cli-bin-');
  writeFakeFlowKit(binDir, '2.0.0');
  const human = runIn(['doctor', '--target', '.'], dir, { PATH: `${binDir}${path.delimiter}${process.env.PATH}` });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /! flow-kit cli/);

  const json = doctorJson(dir, binDir);
  const item = flowKitCliCheck(json);
  assert.equal(item.ok, true, 'a version mismatch must not fail the check');
  assert.equal(item.warn, true);
  assert.ok(item.detail.includes('2.0.0'), `detail must carry the PATH version: ${item.detail}`);
  assert.ok(item.detail.includes(PKG_VERSION), `detail must carry the manifest version: ${item.detail}`);
  assert.equal(json.ok, true, 'a warn-only check must not turn doctor red');
});

test('enterprise doctor fails when the flow-kit on PATH differs from the manifest version', () => {
  const dir = tmpRepo();
  const installed = install(dir, ['--tier', 'enterprise']);
  assert.equal(installed.status, 0, installed.stderr);

  const binDir = makeTmp('flow-kit-doctor-cli-bin-');
  writeFakeFlowKit(binDir, '2.0.0');
  const r = runIn(['doctor', '--target', '.', '--json'], dir, { PATH: `${binDir}${path.delimiter}${process.env.PATH}` });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const json = JSON.parse(r.stdout);
  const item = flowKitCliCheck(json);
  assert.equal(item.ok, false);
  assert.equal(item.warn, false);
  assert.ok(item.detail.includes('2.0.0'));
  assert.ok(item.detail.includes(PKG_VERSION));
  assert.equal(json.ok, false);
});

test('enterprise doctor fails when the current CLI differs from the manifest version', () => {
  const dir = tmpRepo();
  assert.equal(install(dir, ['--tier', 'enterprise']).status, 0);
  setManifestVersion(dir, '9.9.9');
  const r = runIn(['doctor', '--target', '.', '--json'], dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const item = cliVersionCheck(JSON.parse(r.stdout));
  assert.equal(item.ok, false);
  assert.equal(item.warn, false);
});

test('doctor keeps the plain check when the flow-kit on PATH matches the manifest version', () => {
  const dir = tmpRepo();
  assert.equal(install(dir).status, 0);

  const binDir = makeTmp('flow-kit-doctor-cli-bin-');
  writeFakeFlowKit(binDir, PKG_VERSION);
  const item = flowKitCliCheck(doctorJson(dir, binDir));
  assert.equal(item.ok, true);
  assert.equal(item.warn, false);
  assert.equal(item.detail, PKG_VERSION);
});

test('doctor skips the version comparison when the flow-kit on PATH prints no version', () => {
  const dir = tmpRepo();
  assert.equal(install(dir).status, 0);

  const binDir = makeTmp('flow-kit-doctor-cli-bin-');
  writeFakeFlowKit(binDir, 'unknown');
  const item = flowKitCliCheck(doctorJson(dir, binDir));
  assert.equal(item.ok, true);
  assert.equal(item.warn, false);
});

test('doctorCommand isolates mcpPolicyCache per invocation across different targets', () => {
  const badDir = tmpRepo();
  const cleanDir = tmpRepo();
  assert.equal(runIn(['install', '--agent', 'claude', '--stack', 'node', '--target', '.'], badDir).status, 0);
  assert.equal(runIn(['install', '--agent', 'claude', '--stack', 'node', '--target', '.'], cleanDir).status, 0);

  // Declare an over-broad toolPolicy only in badDir (valid JSON so buildDiff passes, fails runtime tool reconciliation)
  fs.mkdirSync(path.join(badDir, '.flow-kit', 'mcp'), { recursive: true });
  fs.writeFileSync(
    path.join(badDir, '.flow-kit', 'mcp', 'servers.json'),
    JSON.stringify({
      servers: {
        'flow-kit-wiki': { command: 'flow-kit', args: ['run', 'wiki-mcp'] },
      },
      toolPolicy: {
        mode: 'allow',
        servers: { 'flow-kit-wiki': ['wiki_search', 'nonexistent_tool'] },
      },
    }),
    'utf8',
  );

  const t = makeT('en');
  const origLog = console.log;
  const runDoctorInProcess = (target) => {
    let captured = '';
    console.log = (line) => { captured += `${line}\n`; };
    try {
      const code = doctorCommand({ args: parseArgs(['doctor', '--target', target, '--json']), t });
      return { code, json: JSON.parse(captured) };
    } finally {
      console.log = origLog;
    }
  };

  const first = runDoctorInProcess(badDir);
  assert.equal(first.code, 1);
  assert.ok(first.json.checks.some((c) => c.name === 'mcp policy claude' && c.ok === false));

  const second = runDoctorInProcess(cleanDir);
  assert.equal(second.code, 0, `cleanDir must not inherit badDir mcpPolicyCache: ${JSON.stringify(second.json.checks.filter((c) => !c.ok))}`);
});

// 敌意 manifest 条目必须落成一条失败的 doctor 检查；doctor 不能因 buildDiff 抛错而整体中止。
test('doctor reports a manifest entry outside the target as a failed check', () => {
  const dir = tmpRepo();
  const installed = install(dir);
  assert.equal(installed.status, 0, installed.stderr);
  const rel = `../${path.basename(dir)}-victim.txt`;
  const victim = path.resolve(dir, rel);
  try {
    fs.writeFileSync(victim, 'outside\n', 'utf8');
    const manifestPath = path.join(dir, '.agents/install-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.files[rel] = '0'.repeat(64);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const r = runIn(['doctor', '--target', '.', '--json'], dir);
    assert.equal(r.status, 1, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    const failed = out.checks.find((check) => !check.ok && check.detail?.includes(rel));
    assert.ok(failed, `checks: ${JSON.stringify(out.checks.filter((check) => !check.ok))}`);
    assert.ok(out.checks.some((check) => check.ok && check.name !== 'install-manifest'), 'remaining checks must still run');

    const human = runIn(['doctor', '--target', '.'], dir);
    assert.equal(human.status, 1, human.stderr);
    assert.ok(human.stdout.includes(`✗ ${failed.name}`), human.stdout);
    assert.ok(human.stdout.includes(rel), human.stdout);
    assert.match(human.stdout, /doctor 失败/);
    assert.doesNotMatch(`${human.stdout}${human.stderr}`, /^\s+at .+:\d+:\d+/m);
  } finally {
    fs.rmSync(victim, { force: true });
  }
});

test('kitVersionDrift compares numeric segments and reports the stale side', () => {
  assert.deepEqual(kitVersionDrift('2.9.0', '2.10.0'), { cli: '2.9.0', manifest: '2.10.0', cliOlder: true });
  assert.deepEqual(kitVersionDrift('2.15.1', '2.14.3'), { cli: '2.15.1', manifest: '2.14.3', cliOlder: false });
  assert.equal(kitVersionDrift('2.15.1', '2.15.1'), null, 'equal versions must not drift');
  assert.equal(kitVersionDrift('unknown', '2.15.1'), null, 'an unparseable CLI version skips the comparison');
  assert.equal(kitVersionDrift('2.15.1', ''), null, 'an absent manifest version skips the comparison');
});

test('doctor and status point at the CLI upgrade when the manifest is newer', () => {
  const dir = tmpRepo();
  assert.equal(install(dir).status, 0, 'install must succeed');
  setManifestVersion(dir, '9.9.9');

  const json = runIn(['doctor', '--target', '.', '--json'], dir);
  assert.equal(json.status, 0, json.stderr);
  const out = JSON.parse(json.stdout);
  const item = cliVersionCheck(out);
  assert.ok(item, `checks: ${JSON.stringify(out.checks.map((check) => check.name))}`);
  assert.equal(item.ok, true, 'a version mismatch must not fail the check');
  assert.equal(item.warn, true);
  assert.ok(item.detail.includes(`当前 CLI ${PKG_VERSION} ≠ 装户清单 9.9.9`), item.detail);
  assert.ok(item.detail.includes('npm install -g agentic-flow-kit@9.9.9'), item.detail);
  assert.equal(out.ok, true, 'a warn-only check must not turn doctor red');

  const human = runIn(['doctor', '--target', '.'], dir);
  assert.equal(human.status, 0, human.stderr);
  assert.ok(human.stdout.includes(`当前 CLI ${PKG_VERSION} ≠ 装户清单 9.9.9`), human.stdout);
  assert.ok(human.stdout.includes('npm install -g agentic-flow-kit@9.9.9'), human.stdout);

  const status = runIn(['status', '--target', '.'], dir);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes(`当前 CLI ${PKG_VERSION} ≠ 装户清单 9.9.9`), status.stdout);
  assert.ok(status.stdout.includes('npm install -g agentic-flow-kit@9.9.9'), status.stdout);

  const statusJson = runIn(['status', '--target', '.', '--json'], dir);
  assert.equal(statusJson.status, 0, statusJson.stderr);
  const parsed = JSON.parse(statusJson.stdout);
  assert.deepEqual(
    { cli: parsed.versionDrift.cli, manifest: parsed.versionDrift.manifest, cliOlder: parsed.versionDrift.cliOlder },
    { cli: PKG_VERSION, manifest: '9.9.9', cliOlder: true },
  );
  assert.ok(parsed.versionDrift.hint.includes('npm install -g agentic-flow-kit@9.9.9'), parsed.versionDrift.hint);
});

test('doctor and status point at the install upgrade when the manifest is older (en)', () => {
  const dir = tmpRepo();
  assert.equal(install(dir, ['--lang', 'en']).status, 0, 'install must succeed');
  setManifestVersion(dir, '0.0.1');

  const json = runIn(['doctor', '--target', '.', '--lang', 'en', '--json'], dir);
  assert.equal(json.status, 0, json.stderr);
  const item = cliVersionCheck(JSON.parse(json.stdout));
  assert.ok(item);
  assert.equal(item.warn, true);
  assert.ok(item.detail.includes(`Current CLI ${PKG_VERSION} ≠ install manifest 0.0.1`), item.detail);
  assert.ok(item.detail.includes('run flow-kit upgrade'), item.detail);

  const status = runIn(['status', '--target', '.', '--lang', 'en'], dir);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes(`Current CLI ${PKG_VERSION} ≠ install manifest 0.0.1`), status.stdout);
  assert.ok(status.stdout.includes('Upgrade the install: run flow-kit upgrade'), status.stdout);
});

test('doctor and status omit the drift hint when the CLI matches the manifest version', () => {
  const dir = tmpRepo();
  assert.equal(install(dir).status, 0, 'install must succeed');

  const doctor = runIn(['doctor', '--target', '.', '--json'], dir);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(cliVersionCheck(JSON.parse(doctor.stdout)), undefined);

  const status = runIn(['status', '--target', '.', '--json'], dir);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).versionDrift, null);

  const human = runIn(['status', '--target', '.'], dir);
  assert.equal(human.status, 0, human.stderr);
  assert.ok(!human.stdout.includes('≠ 装户清单'), human.stdout);
});

// 并行模板改动下 lean 安装的其余 md 可能自带悬空引用：把源收缩到单个托管 md，
// 让断言只针对本用例追加的引用，而不是全局计数归零。
function isolateDanglingSource(dir) {
  const file = path.join(dir, '.agents/install-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const keep = Object.keys(manifest.files || {})
    .find((rel) => rel.endsWith('.md') && fs.existsSync(path.join(dir, rel)));
  assert.ok(keep, 'lean install must manage at least one markdown file');
  fs.writeFileSync(path.join(dir, keep), '# dangling reference fixture\n', 'utf8');
  manifest.files = { [keep]: manifest.files[keep] };
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return keep.replace(/\\/g, '/');
}

test('doctor reports dangling references when a managed md keeps a removed skill name', () => {
  const dir = tmpRepo();
  assert.equal(install(dir, ['--tier', 'lean']).status, 0, 'lean install must succeed');
  const keep = isolateDanglingSource(dir);
  fs.appendFileSync(path.join(dir, keep), '参见 `tfs-pr` 技能。\n', 'utf8');

  const r = runIn(['doctor', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const line = r.stdout.split('\n').find((out) => out.includes('! dangling references'));
  assert.ok(line, r.stdout);
  const count = Number((line.match(/发现 (\d+) 处悬空引用/) || [])[1]);
  assert.ok(count >= 1, line);
  assert.ok(line.includes(`${keep}:2`), line);
  assert.ok(line.includes('.agents/skills/tfs-pr/SKILL.md'), line);
});

test('doctor does not warn about dangling references when managed md carries no such reference', () => {
  const dir = tmpRepo();
  assert.equal(install(dir, ['--tier', 'lean']).status, 0, 'lean install must succeed');
  isolateDanglingSource(dir);

  const r = runIn(['doctor', '--target', '.'], dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(!r.stdout.includes('! dangling references'), r.stdout);
  assert.match(r.stdout, /✓ dangling references — 无悬空引用/);
});
