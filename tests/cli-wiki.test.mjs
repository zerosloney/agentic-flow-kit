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
  const dir = makeTmp('flow-kit-wiki-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

test('CLI wiki --help and -h display top-level wiki help with exit code 0', () => {
  const r1 = run(['wiki', '--help']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /用法：\s+flow-kit wiki <check\|build\|search>/);
  assert.match(r1.stdout, /check/);
  assert.match(r1.stdout, /build/);
  assert.match(r1.stdout, /search/);

  const r2 = run(['wiki', '-h']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /用法：\s+flow-kit wiki <check\|build\|search>/);

  const r3 = run(['wiki', 'help']);
  assert.equal(r3.status, 0);
  assert.match(r3.stdout, /用法：\s+flow-kit wiki <check\|build\|search>/);

  const r4 = run(['help', 'wiki']);
  assert.equal(r4.status, 0);
  assert.match(r4.stdout, /用法：\s+flow-kit wiki <check\|build\|search>/);
});

test('CLI wiki --help supports English localization via --lang en', () => {
  const r1 = run(['wiki', '--help', '--lang', 'en']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /Usage:\s+flow-kit wiki <check\|build\|search>/);
  assert.match(r1.stdout, /Verify 3-way consistency between disk/);
  assert.match(r1.stdout, /Subcommands:/);

  const r2 = run(['help', 'wiki', '--lang', 'en']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /Usage:\s+flow-kit wiki <check\|build\|search>/);
});

test('CLI wiki subcommands provide specific help messages', () => {
  const checkHelp = run(['wiki', 'check', '--help']);
  assert.equal(checkHelp.status, 0);
  assert.match(checkHelp.stdout, /flow-kit wiki check/);
  assert.match(checkHelp.stdout, /--strict/);

  const buildHelp = run(['wiki', 'build', '--help']);
  assert.equal(buildHelp.status, 0);
  assert.match(buildHelp.stdout, /flow-kit wiki build/);
  assert.match(buildHelp.stdout, /--dry-run/);

  const searchHelp = run(['wiki', 'search', '--help']);
  assert.equal(searchHelp.status, 0);
  assert.match(searchHelp.stdout, /flow-kit wiki search <关键词>/);
  assert.match(searchHelp.stdout, /--limit/);

  const searchHelpEn = run(['wiki', 'search', '--help', '--lang', 'en']);
  assert.equal(searchHelpEn.status, 0);
  assert.match(searchHelpEn.stdout, /flow-kit wiki search <query>/);

  const delegated = run(['wiki', 'help', 'search']);
  assert.equal(delegated.status, 0);
  assert.match(delegated.stdout, /flow-kit wiki search/);
});

test('CLI wiki check handles missing wiki directory gracefully (skip mode)', () => {
  const dir = tmpRepo();

  // Text output (zh-CN)
  const r1 = run(['wiki', 'check', '--target', dir]);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /\[wiki\] 跳过：项目无 wiki\/ 目录/);

  // English output
  const r2 = run(['wiki', 'check', '--target', dir, '--lang', 'en']);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /\[wiki\] Skipped: project has no wiki\/ directory/);

  // JSON output
  const r3 = run(['wiki', 'check', '--target', dir, '--json']);
  assert.equal(r3.status, 0);
  const j3 = JSON.parse(r3.stdout);
  assert.equal(j3.ok, true);
  assert.equal(j3.skipped, true);
});

test('CLI wiki search finds matches and supports --limit and --json', () => {
  const dir = tmpRepo();
  const wikiDir = path.join(dir, 'wiki', '01-architecture');
  fs.mkdirSync(wikiDir, { recursive: true });
  fs.writeFileSync(path.join(wikiDir, 'overview.md'), '# Architecture Overview\nSystem manifest and modules.\n');

  // 1. Search with hits
  const r1 = run(['wiki', 'search', 'manifest', '--target', dir, '--limit', '3']);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /知识库检索：/);
  assert.match(r1.stdout, /overview\.md:2: System manifest/);

  // 2. Search with --json
  const r2 = run(['wiki', 'search', 'manifest', '--target', dir, '--limit', '2', '--json']);
  assert.equal(r2.status, 0);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.ok, true);
  assert.equal(j2.query, 'manifest');
  assert.equal(j2.count, 1);
  assert.ok(Array.isArray(j2.hits));
  assert.equal(j2.hits.length, 1);

  // 3. Search missing query fails with MISSING_ARG (exit code 2)
  const r3 = run(['wiki', 'search', '--target', dir]);
  assert.equal(r3.status, 2);
  assert.match(r3.stderr, /缺少搜索关键词/);

  const r3En = run(['wiki', 'search', '--target', dir, '--lang', 'en']);
  assert.equal(r3En.status, 2);
  assert.match(r3En.stderr, /Missing search query/);

  // 4. Search with no hits
  const r4 = run(['wiki', 'search', 'super_cali_fragilistic_non_existent_token_12345', '--target', dir]);
  assert.equal(r4.status, 0);
  assert.match(r4.stdout, /未找到与/);

  const r4En = run(['wiki', 'search', 'super_cali_fragilistic_non_existent_token_12345', '--target', dir, '--lang', 'en']);
  assert.equal(r4En.status, 0);
  assert.match(r4En.stdout, /No wiki documents found matching/);
});

test('CLI wiki build fails if target has no wiki directory', () => {
  const dir = tmpRepo();
  const r = run(['wiki', 'build', '--target', dir]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /wiki directory not found/);
});

test('CLI wiki unknown subcommand fails with BAD_ARGS', () => {
  const r1 = run(['wiki', 'unknown_cmd']);
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /未知 wiki 子命令/);

  const r2 = run(['wiki', 'unknown_cmd', '--lang', 'en']);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /unknown wiki subcommand/);
});

test('CLI wiki check and build in installed project', () => {
  const dir = tmpRepo();
  const installRes = run(['install', '--agent', 'claude', '--lang', 'zh-CN', '--stack', 'node', '--pack', 'wiki', '--target', dir]);
  assert.equal(installRes.status, 0, installRes.stderr);

  // 1. wiki check on newly installed repo
  const checkRes = run(['wiki', 'check', '--target', dir]);
  assert.equal(checkRes.status, 0, checkRes.stderr);

  // 2. wiki check --json
  const checkJson = run(['wiki', 'check', '--target', dir, '--json']);
  assert.equal(checkJson.status, 0, checkJson.stderr);
  const cj = JSON.parse(checkJson.stdout);
  assert.equal(cj.ok, true);

  // 3. wiki build --dry-run
  const buildDry = run(['wiki', 'build', '--target', dir, '--dry-run']);
  assert.equal(buildDry.status, 0, buildDry.stderr);

  // 4. wiki build --dry-run --json
  const buildDryJson = run(['wiki', 'build', '--target', dir, '--dry-run', '--json']);
  assert.equal(buildDryJson.status, 0, buildDryJson.stderr);
  const bj = JSON.parse(buildDryJson.stdout);
  assert.equal(bj.ok, true);
  assert.equal(bj.dryRun, true);
});

test('CLI wiki check --strict fails on untracked wiki files in text mode', () => {
  const dir = tmpRepo();
  const installRes = run(['install', '--agent', 'claude', '--lang', 'zh-CN', '--stack', 'node', '--pack', 'wiki', '--target', dir]);
  assert.equal(installRes.status, 0, installRes.stderr);

  // 未提交的 wiki md：先 build 登记入库面（否则三方比对判红），check 才只剩「未入库」warning
  fs.writeFileSync(
    path.join(dir, 'wiki', '项目规范', 'uncommitted-note.md'),
    '# 未入库注记\n仅用于触发 verify 的「未入库」⚠️ 注记。\n',
  );
  const buildRes = run(['wiki', 'build', '--target', dir]);
  assert.equal(buildRes.status, 0, buildRes.stderr);

  // 文本模式：未入库注记不阻断 → exit 0，且接通孤儿键 wiki.checkOk（✅ 行）
  const r1 = run(['wiki', 'check', '--target', dir]);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.match(r1.stdout, /✅ wiki 知识库三方一致/);
  assert.match(r1.stdout, /未入库/);

  // --strict：文本模式遇未入库注记判红 → exit 1（且不再打 ✅ 行）
  const r2 = run(['wiki', 'check', '--target', dir, '--strict']);
  assert.equal(r2.status, 1);
  assert.doesNotMatch(r2.stdout, /✅ wiki 知识库三方一致/);

  // en locale：✅ 行取 en 文案（含 3-way consistent），脚本自带输出不随 lang 变
  const r3 = run(['wiki', 'check', '--target', dir, '--lang', 'en']);
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  assert.match(r3.stdout, /3-way consistent/);
});

test('CLI wiki build fails with readable diagnostic on wiki directory without INDEX', () => {
  const dir = tmpRepo();
  fs.mkdirSync(path.join(dir, 'wiki'), { recursive: true });

  const r = run(['wiki', 'build', '--target', dir]);
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /ENOENT/);
  assert.doesNotMatch(r.stderr, /    at /);
  assert.match(r.stderr, /wiki\/INDEX\.md 缺失/);
});
