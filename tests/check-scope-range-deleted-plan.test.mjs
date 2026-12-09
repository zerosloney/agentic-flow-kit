// check-scope-range.mjs：范围内 plan 被后续提交删除/更名时的裁决口径。
// 回归背景（2026-11-16 实证）：`git mv` 更名 plan 后，推送范围逐提交取 diff-tree（--no-renames）
// 会同时带上 old 路径的删除记录；原实现对该路径 fs.existsSync 失败直接 exit 2，含 plan 更名的分支
// 此后永远推不上去。口径修正为「删除的 plan 不构成承诺来源」跳过并出账，存活 plan 读不到仍 fail-loud。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'check-scope-range.mjs');
const SCOPE_SCRIPT = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'check-scope.mjs');

// matches 边界口径（scope-boundary）：相等 / 目录前缀 / 部分路径段对齐；子串包含不算命中。
test('matches 按路径边界匹配，跨边界子串不算（foo-x.cs 不落在声明 x.cs 上）', async () => {
  const { matches } = await import(`file:///${SCOPE_SCRIPT.replace(/\\/g, '/')}`);
  assert.equal(matches('src/App.tsx', 'src/App.tsx'), true, '相等命中');
  assert.equal(matches('src/App.tsx', 'src'), true, '声明目录 → 其下文件命中');
  assert.equal(matches('frontend/src/App.tsx', 'src/App.tsx'), true, '部分路径尾段对齐命中');
  assert.equal(matches('frontend/src/x.ts', 'src'), true, '中间目录命中');
  assert.equal(matches('foo-x.cs', 'x.cs'), false, '跨边界子串（foo-x.cs 含 x.cs）不算命中');
  assert.equal(matches('srcx/App.tsx', 'src'), false, '目录名前缀不跨边界');
  assert.equal(matches('a/b.txt', 'a/b.txt.bak'), false, '声明是 changed 的加长不再反向包含');
});

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
  return r.stdout.trim();
};

const write = (cwd, rel, text) => {
  const abs = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
};

const PLAN_BODY = [
  '## 改动面',
  '',
  '| 文件 | 改动类型 |',
  '|---|---|',
  '| `src/a.cs` | 新增 |',
  '',
].join('\n');

const TEMPLATE_BODY = [
  '# 改动计划模板',
  '',
  '## 2. 改动方案',
  '',
  '- src/backend/demo.cs：<做什么>',
  '- tests/DemoTests.cs：<场景>',
  '- .agents/commands/stages.md Test 章（涉及页面改动必走）',
  '',
].join('\n');

function repoWithPlanRename() {
  const dir = makeTmp('flow-kit-scope-range-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'workflow/plans/2026-01-01-demo-fix.md', PLAN_BODY);
  write(dir, 'src/a.cs', 'class A {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 plan + code');
  git(dir, 'mv', 'workflow/plans/2026-01-01-demo-fix.md', 'workflow/plans/2026-01-01-demo.md');
  git(dir, 'commit', '-q', '-m', 'c2 rename plan');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  return { dir, c0, c2 };
}

// issue #103 升级批次形态：范围内只改 plans 模板 + 根 .gitignore + 引擎文件，没有任何真 plan。
function repoWithUpgradeBatch() {
  const dir = makeTmp('flow-kit-scope-range-upgrade-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'workflow/plans/_TEMPLATE.md', TEMPLATE_BODY);
  write(dir, '.gitignore', 'node_modules/\n');
  write(dir, '.agents/config/x.json', '{}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 upgrade batch');
  const c1 = git(dir, 'rev-parse', 'HEAD');
  return { dir, c0, c1 };
}

// issue #103 真 plan 与模板同范围：模板不计入 plan 份数，真 plan 照常对账。
function repoWithPlanAndTemplate() {
  const dir = makeTmp('flow-kit-scope-range-plan-template-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'workflow/plans/_TEMPLATE.md', TEMPLATE_BODY);
  write(dir, 'workflow/plans/2026-01-01-demo.md', PLAN_BODY);
  write(dir, 'src/a.cs', 'class A {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 plan + template + code');
  const c1 = git(dir, 'rev-parse', 'HEAD');
  return { dir, c0, c1 };
}

const run = (root, oldSha, newSha, extra = []) =>
  spawnSync(process.execPath, [SCRIPT, oldSha, newSha, ...extra, '--root', root], { encoding: 'utf8' });

test('plan 在范围内被更名：old 路径按「删除不作承诺来源」跳过，存活 plan 正常对账（exit 0）', () => {
  const { dir, c0, c2 } = repoWithPlanRename();
  const r = run(dir, c0, c2, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `应放行，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /已在后续提交删除\/更名，不作承诺来源：workflow\/plans\/2026-01-01-demo-fix\.md/);
  assert.match(out, /双向对齐/);
});

test('存活的 plan 未被删除时仍逐份读取对账（越界件 --strict 照拦 exit 1）', () => {
  const { dir, c0, c2 } = repoWithPlanRename();
  // 追加一个未声明的产品件：存活 plan 声明的 src/a.cs 之外再改 src/b.cs
  write(dir, 'src/b.cs', 'class B {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c3 undeclared');
  const c3 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c3, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1, `越界件应 --strict 拦截，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /越界件/);
  assert.match(out, /src\/b\.cs/);
});

test('范围内 plan 被删除且无存活 plan：不判 exit 2，走「无 plan 变更」skip 分支', () => {
  const { dir, c0 } = repoWithPlanRename();
  git(dir, 'rm', '-q', 'workflow/plans/2026-01-01-demo.md');
  git(dir, 'commit', '-q', '-m', 'c3 drop plan');
  const c3 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c3, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.notEqual(r.status, 2, `删除的 plan 不应触发 fail-loud:\n${out}`);
  assert.match(out, /不作承诺来源/);
  assert.match(out, /推送范围无 plan 新增\/修改——skip/);
});

// check-scope.mjs 补扫节白名单回归（2026-11-16 双轴评审）：plan 节名基线双名并存——
// fill-plan.mjs 生成面为「验证计划」，_TEMPLATE.md 存量为「验证方式」；测试文件只在
// 「验证方式」节点名时也须计入声明，不判越界。
test('plan「验证方式」节声明的测试文件计入声明（--strict exit 0 双向对齐）', () => {
  const dir = makeTmp('flow-kit-scope-verify-sec-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  write(dir, 'workflow/plans/2026-11-16-demo.md', [
    '## 改动面',
    '- src/demo.cs：<做什么>',
    '',
    '## 验证方式',
    '- 新增测试：tests/DemoTests.cs 覆盖 <场景>',
    '',
  ].join('\n'));
  write(dir, 'src/demo.cs', 'class Demo {}\n');
  write(dir, 'tests/DemoTests.cs', 'class DemoTests {}\n');
  const r = spawnSync(process.execPath, [SCOPE_SCRIPT, 'workflow/plans/2026-11-16-demo.md', '--strict', '--root', dir], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `「验证方式」节声明应计入，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /双向对齐/);
});

// issue #56（2026-11-16 装户实证）：模型产出的 plan 常带编号章节（「## 2. 改动面」），机读节标题
// 正则不容忍编号前缀时解析静默失效——声明 0 → --strict 把产品件全判越界、拦推。解析层统一容忍
// `数字[.、)]` 前缀。
test('plan 编号节标题「## 2. 改动面」照常解析声明（--strict exit 0 双向对齐）', () => {
  const dir = makeTmp('fk-scope-numbered-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  write(dir, 'workflow/plans/2026-11-16-num.md', [
    '## 2. 改动面（权威源路径）',
    '- src/demo.cs：<做什么>',
    '',
  ].join('\n'));
  // 工作区口径（默认）：plan 与产品件写盘不提交，与「验证方式」用例同形
  write(dir, 'src/demo.cs', 'class Demo {}\n');
  const r = spawnSync(process.execPath, [SCOPE_SCRIPT, 'workflow/plans/2026-11-16-num.md', '--strict', '--root', dir], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `编号标题应照常解析，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /声明 1/);
  assert.match(out, /双向对齐/);
});

// issue #56 补充建议：声明解析为 0 时显式出账——区分「plan 没写」与「写了但解析没认」，不改退出码。
test('check-scope 声明 0 时出账提示（advisory 路径退出码不变）', () => {
  const dir = makeTmp('fk-scope-empty-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  write(dir, 'workflow/plans/2026-11-16-none.md', '# PLAN\n\n正文无机读节。\n');
  const r = spawnSync(process.execPath, [SCOPE_SCRIPT, 'workflow/plans/2026-11-16-none.md', '--root', dir], { encoding: 'utf8' });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `advisory 退出码应不变，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /未解析到任何声明路径/);
});

// 同款出账在推送级对账（check-scope-range）：范围内 plan 声明 0 也须可见；越界硬判口径不变。
test('check-scope-range 声明 0 时出账提示（越界仍 --strict 判红）', () => {
  const dir = makeTmp('fk-scope-range-empty-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'workflow/plans/2026-01-01-none.md', '# PLAN\n\n正文无机读节。\n');
  write(dir, 'src/a.cs', 'class A {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 plan + code');
  const c1 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c1, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未解析到任何声明路径/);
  assert.match(out, /声明 0：workflow\/plans\/2026-01-01-none\.md 未解析到/); // 逐 plan 口径出账（多 plan 合推时单份静默 0 也可见）
  assert.equal(r.status, 1, `声明 0 时产品件越界判定口径不变，实际 exit ${r.status}:\n${out}`);
});

// issue #79（2026-11-23 装户实证）：「关单即归档」把 plan `git mv` 到 workflow/archive/<月>/plans/ 后，
// HEAD 侧 workflow/plans/ 为空，原实现落进「无 plan 变更」盲面分支——每次正常关单推送都误报 advisory，
// 且与前一行「范围内 plan 已在后续提交删除/更名」自相矛盾。归档 ≠ 删除：同范围归档路径落盘即按已承诺 skip。
test('范围内 plan 随关单归档（mv → workflow/archive）：按已承诺 skip，不打「无 plan 变更」advisory', () => {
  const dir = makeTmp('flow-kit-scope-archived-plan-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'workflow/plans/2026-01-01-archived-fix.md', PLAN_BODY);
  write(dir, 'src/a.cs', 'class A {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 plan + code');
  fs.mkdirSync(path.join(dir, 'workflow/archive/2026-01/plans'), { recursive: true });
  git(dir, 'mv', 'workflow/plans/2026-01-01-archived-fix.md', 'workflow/archive/2026-01/plans/2026-01-01-archived-fix.md');
  git(dir, 'commit', '-q', '-m', 'c2 close + archive');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c2, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `关单归档不应判红，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /已随关单归档，按已承诺处理——skip/);
  assert.doesNotMatch(out, /推送范围无 plan 新增\/修改/);
  assert.doesNotMatch(out, /范围内无 plan 变更/);
});

// issue #103（2026-12-06 装户实证）：升级批次会改 workflow/plans/_TEMPLATE.md 与根 .gitignore（托管块）。
// 原实现把模板收进 plan 集，模板的示例路径被抽成「声明」→ 进入「有 plan」分支 → .gitignore 不在
// WHITELIST_RE 被判越界 → --strict 拦推，每个升级批次都要人工改道。模板不是承诺来源，须与其它引擎脚本
// 同口径排除；排除后该推送走「无 plan 变更」skip 分支。
test('升级批次（只改 plans 模板 + 根 .gitignore + 引擎文件）：--strict 走 skip 分支 exit 0，不报越界', () => {
  const { dir, c0, c1 } = repoWithUpgradeBatch();
  const r = run(dir, c0, c1, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `模板不是 plan，不应判越界，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /推送范围无 plan 新增\/修改——skip/);
  assert.doesNotMatch(out, /越界件/);
  assert.doesNotMatch(out, /范围 plan \d+ 份/);
});

test('真 plan 与模板同范围：模板不计入 plan 份数，声明齐全时双向对齐（--strict exit 0）', () => {
  const { dir, c0, c1 } = repoWithPlanAndTemplate();
  const r = run(dir, c0, c1, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `实际 exit ${r.status}:\n${out}`);
  assert.match(out, /范围 plan 1 份/);
  assert.match(out, /workflow\/plans\/2026-01-01-demo\.md/);
  assert.doesNotMatch(out, /范围 plan 2 份/);
  assert.match(out, /双向对齐/);
});

test('真 plan 与模板同范围：未声明的产品件仍 --strict 硬拦 exit 1（越界口径不放宽）', () => {
  const { dir, c0 } = repoWithPlanAndTemplate();
  write(dir, 'src/b.cs', 'class B {}\n');
  fs.appendFileSync(path.join(dir, 'workflow/plans/_TEMPLATE.md'), '- docs/another.md：<示例>\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c2 undeclared + template');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c2, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1, `越界件应 --strict 拦截，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /越界件/);
  assert.match(out, /src\/b\.cs/);
  assert.match(out, /范围 plan 1 份/);
});

// issue #103 追加（2026-12-07，owner 拍板）：kit 托管块写在根 .gitignore，升级批次与真 plan 同范围推送时
// 原实现要求 plan 声明 .gitignore，否则 --strict 照拦。根 .gitignore 进硬判白名单（单源 WHITELIST_RE，
// check-scope / check-scope-range / flow-kit scope 同口径）；仅根级豁免，子目录 .gitignore 仍须声明。
test('WHITELIST_RE：根 .gitignore / 根 package.json 豁免，子目录同名文件不豁免', async () => {
  const { WHITELIST_RE } = await import(`file:///${SCOPE_SCRIPT.replace(/\\/g, '/')}`);
  assert.equal(WHITELIST_RE.test('.gitignore'), true);
  assert.equal(WHITELIST_RE.test('backend/.gitignore'), false);
  assert.equal(WHITELIST_RE.test('frontend/src/.gitignore'), false);
  assert.equal(WHITELIST_RE.test('package.json'), true);
  assert.equal(WHITELIST_RE.test('frontend/package.json'), false);
});

test('真 plan 与升级批次同范围（含根 .gitignore）：无需 plan 声明，--strict exit 0 双向对齐', () => {
  const { dir, c0 } = repoWithPlanAndTemplate();
  write(dir, '.gitignore', 'node_modules/\n');
  write(dir, '.agents/config/x.json', '{}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c2 upgrade batch rides along');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c2, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `根 .gitignore 在白名单内，不应判越界，实际 exit ${r.status}:\n${out}`);
  assert.doesNotMatch(out, /越界件/);
  assert.match(out, /双向对齐/);
});

test('子目录 .gitignore 未声明仍 --strict 硬拦（豁免只认根级）', () => {
  const { dir, c0 } = repoWithPlanAndTemplate();
  write(dir, '.gitignore', 'node_modules/\n');
  write(dir, 'src/.gitignore', 'bin/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c2 nested gitignore undeclared');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c2, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1, `子目录 .gitignore 未声明应 --strict 拦截，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /越界件[\s\S]*-\s+src\/\.gitignore/);
  assert.doesNotMatch(out, /^\s+- \.gitignore\s*$/m);
});

test('check-scope 工作区口径：根 .gitignore 随行不算越界，子目录 .gitignore 未声明仍 --strict 判红', () => {
  const dir = makeTmp('fk-scope-root-gitignore-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  write(dir, 'workflow/plans/2026-12-07-demo.md', [
    '## 改动面',
    '- src/demo.cs：<做什么>',
    '',
  ].join('\n'));
  write(dir, 'src/demo.cs', 'class Demo {}\n');
  write(dir, '.gitignore', 'node_modules/\n');
  const pass = spawnSync(process.execPath, [SCOPE_SCRIPT, 'workflow/plans/2026-12-07-demo.md', '--strict', '--root', dir], { encoding: 'utf8' });
  const passOut = `${pass.stdout}${pass.stderr}`;
  assert.equal(pass.status, 0, `根 .gitignore 在白名单内，实际 exit ${pass.status}:\n${passOut}`);
  assert.match(passOut, /双向对齐/);

  write(dir, 'src/.gitignore', 'bin/\n');
  const fail = spawnSync(process.execPath, [SCOPE_SCRIPT, 'workflow/plans/2026-12-07-demo.md', '--strict', '--root', dir], { encoding: 'utf8' });
  const failOut = `${fail.stdout}${fail.stderr}`;
  assert.equal(fail.status, 1, `子目录 .gitignore 未声明应 --strict 拦截，实际 exit ${fail.status}:\n${failOut}`);
  assert.match(failOut, /越界件[\s\S]*-\s+src\/\.gitignore/);
});

// issue #103 收口（2026-12-07，owner 拍板）：白名单补「manifest 托管件」（单源 loadWhitelist）——静态名单列不全的
// kit 引擎面文件（CLAUDE.md、.mcp.json、.devcontainer/ 等）由升级批次改动、与真 plan 同范围推送时，原实现一律
// 要求 plan 声明。无 manifest（未装 kit）时回落静态白名单（多拦不少拦）；只认 manifest 登记的整路径。
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

test('loadWhitelist：静态白名单 ∪ manifest 托管件；无 manifest / 坏 manifest 只剩静态白名单；只认整路径', async () => {
  const { loadWhitelist } = await import(`file:///${SCOPE_SCRIPT.replace(/\\/g, '/')}`);
  const dir = makeTmp('fk-scope-load-whitelist-');
  const bare = loadWhitelist(dir);
  assert.equal(bare('.gitignore'), true);
  assert.equal(bare('CLAUDE.md'), false);

  write(dir, '.agents/install-manifest.json', JSON.stringify({ files: { 'CLAUDE.md': 'h1', '.claude/commands/x.md': 'h2' } }));
  const managed = loadWhitelist(dir);
  assert.equal(managed('CLAUDE.md'), true);
  assert.equal(managed('.claude/commands/x.md'), true);
  assert.equal(managed('.claude/commands/y.md'), false);
  assert.equal(managed('docs/CLAUDE.md'), false);

  write(dir, '.agents/install-manifest.json', '{not json');
  const broken = loadWhitelist(dir);
  assert.equal(broken('CLAUDE.md'), false);
  assert.equal(broken('.gitignore'), true);
});

test('真 plan 与升级批次同范围：manifest 托管件（静态名单外的路径）无需 plan 声明（--strict exit 0 双向对齐）', () => {
  const { dir, c0 } = repoWithPlanAndTemplate();
  write(dir, '.agents/install-manifest.json', JSON.stringify({ files: { 'CLAUDE.md': 'h1', '.claude/commands/x.md': 'h2', '.mcp.json': 'h3' } }));
  write(dir, 'CLAUDE.md', '# CLAUDE\n');
  write(dir, '.claude/commands/x.md', 'x\n');
  write(dir, '.mcp.json', '{}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c2 upgrade batch rides along');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c2, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `manifest 托管件不应判越界，实际 exit ${r.status}:\n${out}`);
  assert.doesNotMatch(out, /越界件/);
  assert.match(out, /双向对齐/);
});

test('托管件豁免只认 manifest 登记的整路径；manifest 不在后回落静态白名单照拦', () => {
  const { dir, c0 } = repoWithPlanAndTemplate();
  write(dir, '.agents/install-manifest.json', JSON.stringify({ files: { 'CLAUDE.md': 'h1', '.claude/commands/x.md': 'h2' } }));
  write(dir, 'CLAUDE.md', '# CLAUDE\n');
  write(dir, '.claude/commands/x.md', 'x\n');
  write(dir, '.claude/commands/y.md', 'y\n'); // 同目录但 manifest 未登记
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c2 upgrade batch + undeclared sibling');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  const r = run(dir, c0, c2, ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1, `未登记的同目录文件应 --strict 拦截，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /越界件[\s\S]*-\s+\.claude\/commands\/y\.md/);
  assert.doesNotMatch(out, /^\s+- CLAUDE\.md\s*$/m);
  assert.doesNotMatch(out, /^\s+- \.claude\/commands\/x\.md\s*$/m);

  git(dir, 'rm', '-q', '.agents/install-manifest.json');
  git(dir, 'commit', '-q', '-m', 'c3 drop manifest');
  const c3 = git(dir, 'rev-parse', 'HEAD');
  const dropped = run(dir, c0, c3, ['--strict']);
  const droppedOut = `${dropped.stdout}${dropped.stderr}`;
  assert.equal(dropped.status, 1, `无 manifest 时静态白名单应拦，实际 exit ${dropped.status}:\n${droppedOut}`);
  assert.match(droppedOut, /^\s+- CLAUDE\.md\s*$/m);
  assert.match(droppedOut, /^\s+- \.claude\/commands\/x\.md\s*$/m);
});

test('check-scope 工作区口径：manifest 托管件不算越界，manifest 不在后回落静态白名单照拦', () => {
  const dir = makeTmp('fk-scope-managed-wt-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  write(dir, 'workflow/plans/2026-12-07-demo.md', [
    '## 改动面',
    '- src/demo.cs：<做什么>',
    '',
  ].join('\n'));
  write(dir, 'src/demo.cs', 'class Demo {}\n');
  write(dir, 'CLAUDE.md', '# CLAUDE\n');
  const check = () => spawnSync(process.execPath, [SCOPE_SCRIPT, 'workflow/plans/2026-12-07-demo.md', '--strict', '--root', dir], { encoding: 'utf8' });
  write(dir, '.agents/install-manifest.json', JSON.stringify({ files: { 'CLAUDE.md': 'h' } }));
  const pass = check();
  const passOut = `${pass.stdout}${pass.stderr}`;
  assert.equal(pass.status, 0, `manifest 托管件不应判越界，实际 exit ${pass.status}:\n${passOut}`);
  assert.match(passOut, /双向对齐/);

  fs.rmSync(path.join(dir, '.agents/install-manifest.json'));
  const flagged = check();
  const flaggedOut = `${flagged.stdout}${flagged.stderr}`;
  assert.equal(flagged.status, 1, `无 manifest 时静态白名单应拦，实际 exit ${flagged.status}:\n${flaggedOut}`);
  assert.match(flaggedOut, /越界件[\s\S]*-\s+CLAUDE\.md/);
});

// 端到端：真实安装产出的 manifest + 推送级对账。
test('真实安装：升级批次改动 manifest 托管件 + 真 plan 同范围 → --strict exit 0；manifest 不在后回落静态白名单照拦', async () => {
  const dir = makeTmp('flow-kit-scope-managed-');
  git(dir, 'init', '-q');
  const install = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } });
  assert.equal(install.status, 0, `install 失败:\n${install.stderr}`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'c0 install');
  const c0 = git(dir, 'rev-parse', 'HEAD');

  // 静态白名单没覆盖、但 manifest 托管且已入库的路径 = 本修复要解决的缺口；为空说明静态名单已补全、本用例失去意义
  const { WHITELIST_RE } = await import(`file:///${SCOPE_SCRIPT.replace(/\\/g, '/')}`);
  const tracked = new Set(git(dir, 'ls-files').split(/\r?\n/).filter(Boolean));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, '.agents/install-manifest.json'), 'utf8'));
  const managed = Object.keys(manifest.files).filter((rel) => !WHITELIST_RE.test(rel) && tracked.has(rel));
  assert.ok(managed.length >= 3, `静态名单外应有已入库的 manifest 托管件，实际 ${managed.length}`);
  // 升级批次：每个托管件追加一行（对账只看路径，不看内容）
  for (const rel of managed) fs.appendFileSync(path.join(dir, rel), '\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'c1 upgrade batch');
  // 真 plan 与它声明的产品件
  write(dir, 'backend/demo.cs', 'class Demo {}\n');
  write(dir, 'workflow/plans/2026-12-07-demo.md', '## 改动面\n\n- backend/demo.cs：新增\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'c2 plan + code');
  const c2 = git(dir, 'rev-parse', 'HEAD');

  const pass = run(dir, c0, c2, ['--strict']);
  const passOut = `${pass.stdout}${pass.stderr}`;
  assert.equal(pass.status, 0, `manifest 托管件不应判越界，实际 exit ${pass.status}:\n${passOut}`);
  assert.match(passOut, /双向对齐/);

  // 回落：manifest 不在后（删除并提交），同一批改动按静态白名单判——托管件逐一出现在越界件里
  git(dir, 'rm', '-q', '.agents/install-manifest.json');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'c3 drop manifest');
  const c3 = git(dir, 'rev-parse', 'HEAD');
  const flagged = run(dir, c0, c3, ['--strict']);
  const flaggedOut = `${flagged.stdout}${flagged.stderr}`;
  assert.equal(flagged.status, 1, `无 manifest 时静态白名单应拦，实际 exit ${flagged.status}:\n${flaggedOut}`);
  for (const rel of managed.slice(0, 3)) {
    assert.match(flaggedOut, new RegExp(`^\\s+- ${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm'));
  }
});

// issue #103 收口（2026-12-07，owner 拍板）：根 package.json 进静态白名单——AGENTS.md「引擎面」文字早已把它列为引擎面，
// 而门禁只放行 package-lock.json；对齐后子目录 package.json（workspace 成员）仍须 plan 声明。
test('真 plan 与根 package.json 同范围：无需 plan 声明（--strict exit 0）；子目录 package.json 未声明仍硬拦', () => {
  const { dir, c0 } = repoWithPlanAndTemplate();
  write(dir, 'package.json', '{ "name": "demo", "private": true }\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c2 root package.json');
  const c2 = git(dir, 'rev-parse', 'HEAD');
  const pass = run(dir, c0, c2, ['--strict']);
  const passOut = `${pass.stdout}${pass.stderr}`;
  assert.equal(pass.status, 0, `根 package.json 在白名单内，不应判越界，实际 exit ${pass.status}:\n${passOut}`);
  assert.match(passOut, /双向对齐/);

  write(dir, 'frontend/package.json', '{ "name": "web" }\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c3 nested package.json undeclared');
  const c3 = git(dir, 'rev-parse', 'HEAD');
  const flagged = run(dir, c0, c3, ['--strict']);
  const flaggedOut = `${flagged.stdout}${flagged.stderr}`;
  assert.equal(flagged.status, 1, `子目录 package.json 未声明应 --strict 拦截，实际 exit ${flagged.status}:\n${flaggedOut}`);
  assert.match(flaggedOut, /越界件[\s\S]*-\s+frontend\/package\.json/);
  assert.doesNotMatch(flaggedOut, /^\s+- package\.json\s*$/m);
});

// issue #104：范围采集抽为 rangeChanges 导出（推送面 / 关单面单源），两次 git log 口径的行为钉子。
test('rangeChanges：合并提交只出冲突解决件，合入分支带来的文件不入集', async () => {
  const dir = makeTmp('flow-kit-rangechanges-merge-');
  git(dir, 'init', '-q');
  write(dir, 'src/a.cs', 'class A {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  const mainBranch = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'develop');
  write(dir, 'src/dev.cs', 'class D {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'develop adds dev.cs');
  git(dir, 'checkout', '-q', mainBranch);
  write(dir, 'src/a.cs', 'class A { int X; }\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'main edits a.cs');
  git(dir, 'merge', '--no-ff', '-q', '-m', 'merge develop', 'develop');
  write(dir, 'src/resolved.cs', 'class R {}\n');
  git(dir, 'add', 'src/resolved.cs');
  git(dir, 'commit', '-q', '--amend', '--no-edit');
  const newSha = git(dir, 'rev-parse', 'HEAD');

  const { rangeChanges } = await import(`file:///${SCRIPT.replace(/\\/g, '/')}`);
  const { changed, l0Exempt, error } = rangeChanges(dir, c0, newSha);
  assert.equal(error, '');
  assert.deepEqual([...changed].sort(), ['src/a.cs', 'src/resolved.cs']);
  assert.equal(l0Exempt.size, 0);
});

test('rangeChanges：L0 提交豁免产品路径，被非 L0 提交再碰即收回', async () => {
  const dir = makeTmp('flow-kit-rangechanges-l0-');
  git(dir, 'init', '-q');
  write(dir, 'README.md', 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'backend/ok.cs', 'class Ok {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'feat: tweak', '-m', 'L0: 文案微调');
  const l0Sha = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'backend/ok.cs', 'class Ok { int X; }\n');
  write(dir, 'backend/no.cs', 'class No {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'feat: non-L0');
  const endSha = git(dir, 'rev-parse', 'HEAD');

  const { rangeChanges } = await import(`file:///${SCRIPT.replace(/\\/g, '/')}`);
  const l0Only = rangeChanges(dir, c0, l0Sha);
  assert.equal(l0Only.error, '');
  assert.deepEqual([...l0Only.l0Exempt].sort(), ['backend/ok.cs']);
  const { l0Exempt, error } = rangeChanges(dir, c0, endSha);
  assert.equal(error, '');
  assert.equal(l0Exempt.size, 0);
});

test('rangeChanges：重命名 / 删除 / 非 ASCII 与带空格路径口径不变', async () => {
  const dir = makeTmp('flow-kit-rangechanges-paths-');
  git(dir, 'init', '-q');
  write(dir, 'src/a.cs', 'class A {}\n');
  write(dir, 'src/计划.cs', 'class P {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0');
  const c0 = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'mv', 'src/计划.cs', 'src/计划2.cs');
  git(dir, 'rm', '-q', 'src/a.cs');
  write(dir, 'docs/x y/z.md', 'doc\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'rename/delete/add');
  const c1 = git(dir, 'rev-parse', 'HEAD');

  const { rangeChanges } = await import(`file:///${SCRIPT.replace(/\\/g, '/')}`);
  const { changed, l0Exempt, error } = rangeChanges(dir, c0, c1);
  assert.equal(error, '');
  assert.deepEqual([...changed].sort(), ['docs/x y/z.md', 'src/a.cs', 'src/计划.cs', 'src/计划2.cs']);
  assert.equal(l0Exempt.size, 0);
});

// issue #109：合并提交的机械合并产物不入集——combined diff 的「与所有父都不同」会带出双侧都改过、无冲突
// 自动合并出来的件（两侧改动在各自分支已对账），入集即被推送面 / 关单面误判越界；与机械合并结果有差异的件
// （冲突解决 / 合并时顺手改动）照常入集。夹具对应实证场景：本侧的双侧改动在范围之前（old 已含），
// 合并提交是该范围里唯一带出这些件的提交。
// 布局：src/clean.cs 双侧各改一行（无冲突）；old/big.cs 另一侧改名、本侧改末行（改名 + 修改的机械合并件）；
// src/clash.cs conflict=false 时仅另一侧改过，conflict=true 时双侧改同一行（合并必冲突）。
function twoSidedRepo(prefix, { conflict = false } = {}) {
  const dir = makeTmp(prefix);
  const lines = (word, n) => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join('\n') + '\n';
  const swap = (text, n, repl) => text.split('\n').map((l, i) => (i === n - 1 ? repl : l)).join('\n');
  const clean = lines('line', 10);
  git(dir, 'init', '-q');
  write(dir, 'src/clean.cs', clean);
  write(dir, 'src/clash.cs', conflict ? 'base\n' : 'untouched\n');
  write(dir, 'old/big.cs', lines('big', 200));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'b0 base');
  const mainBranch = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  // 另一侧（第二父）：clean.cs 改首行、old/big.cs 改名、clash.cs 改内容
  git(dir, 'checkout', '-q', '-b', 'feature');
  write(dir, 'src/clean.cs', swap(clean, 1, 'line theirs'));
  fs.mkdirSync(path.join(dir, 'new'));
  git(dir, 'mv', 'old/big.cs', 'new/big.cs');
  write(dir, 'src/clash.cs', 'theirs\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'feature edits');
  // 本侧（第一父）：clean.cs 改末行、old/big.cs 改末行；conflict 时 clash.cs 同改一行
  git(dir, 'checkout', '-q', mainBranch);
  write(dir, 'src/clean.cs', swap(clean, 10, 'line ours'));
  write(dir, 'old/big.cs', swap(lines('big', 200), 200, 'big ours'));
  if (conflict) write(dir, 'src/clash.cs', 'ours\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c0 ours edits');
  return { dir, c0: git(dir, 'rev-parse', 'HEAD') };
}

// 合并 feature：无冲突直接成提交；有冲突时调 resolve 解决后提交
function mergeFeature(dir, resolve) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'merge', '--no-ff', '-m', 'merge feature', 'feature'], { cwd: dir, encoding: 'utf8' });
  if (r.status === 0) return;
  assert.equal(r.status, 1, `git merge 应因冲突 exit 1，实际 ${r.status}: ${r.stdout}${r.stderr}`);
  resolve();
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'merge feature (resolved)');
}

test('rangeChanges：合并提交的机械合并产物不入集（issue #109）', async () => {
  const { dir, c0 } = twoSidedRepo('flow-kit-rangechanges-automerge-');
  write(dir, 'src/own.cs', 'class Own {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 own edit');
  mergeFeature(dir);
  const { rangeChanges } = await import(`file:///${SCRIPT.replace(/\\/g, '/')}`);
  const { changed, l0Exempt, error } = rangeChanges(dir, c0, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(error, '');
  // src/clean.cs（双侧无冲突）与 new/big.cs（一侧改名、另一侧修改）都是机械合并产物；src/clash.cs 仅另一侧改过
  assert.deepEqual([...changed].sort(), ['src/own.cs']);
  assert.equal(l0Exempt.size, 0);
});

test('rangeChanges：合并提交的冲突解决件与合并时顺手改动仍入集', async () => {
  const { dir, c0 } = twoSidedRepo('flow-kit-rangechanges-manual-', { conflict: true });
  mergeFeature(dir, () => {
    write(dir, 'src/clash.cs', 'resolved\n');
    fs.appendFileSync(path.join(dir, 'src/clean.cs'), 'extra line\n');
  });
  const { rangeChanges } = await import(`file:///${SCRIPT.replace(/\\/g, '/')}`);
  const { changed, error } = rangeChanges(dir, c0, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(error, '');
  // src/clash.cs 手工解决冲突、src/clean.cs 合并时被顺手加行 → 入集；new/big.cs 仍是纯机械合并件 → 不入集
  assert.deepEqual([...changed].sort(), ['src/clash.cs', 'src/clean.cs']);
});

test('check-scope-range：合并提交的机械合并产物不再判越界（--strict exit 0）', () => {
  const { dir, c0 } = twoSidedRepo('flow-kit-range-cli-automerge-');
  write(dir, 'workflow/plans/2026-01-01-demo.md', PLAN_BODY);
  write(dir, 'src/a.cs', 'class A {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 plan + code');
  mergeFeature(dir);
  const r = run(dir, c0, git(dir, 'rev-parse', 'HEAD'), ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, `机械合并产物不应判越界，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /双向对齐/);
});

test('check-scope-range：合并提交的冲突解决件未声明仍 --strict 拦截（exit 1）', () => {
  const { dir, c0 } = twoSidedRepo('flow-kit-range-cli-manual-', { conflict: true });
  write(dir, 'workflow/plans/2026-01-01-demo.md', PLAN_BODY);
  write(dir, 'src/a.cs', 'class A {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c1 plan + code');
  mergeFeature(dir, () => write(dir, 'src/clash.cs', 'resolved\n'));
  const r = run(dir, c0, git(dir, 'rev-parse', 'HEAD'), ['--strict']);
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 1, `冲突解决件未声明应 --strict 拦截，实际 exit ${r.status}:\n${out}`);
  assert.match(out, /越界件[\s\S]*-\s+src\/clash\.cs/);
  assert.doesNotMatch(out, /new\/big\.cs|src\/clean\.cs/);
});
