// check-confirm-order.test.mjs — 覆盖锚点只认 git 可见的 plan（未跟踪的 approved 正文不授权），
// 路径匹配按路径段边界（`src/a/b.css` 不得覆盖 `src/a/b.cs`）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { activePathOf, decide } from '../templates/engine/.agents/hooks/check-confirm-order.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(KIT, 'templates', 'engine', '.agents', 'hooks', 'check-confirm-order.mjs');

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function repo() {
  const dir = makeTmp('fk-confirm-order-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'kit@example.com']);
  git(dir, ['config', 'user.name', 'kit']);
  write(dir, 'README.md', 'init\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'init']);
  return dir;
}

const plan = (status, body) => `---\n状态: ${status}\n---\n\n${body}\n`;

function commitPlan(dir, rel, body) {
  write(dir, rel, plan('approved', body));
  git(dir, ['add', rel]);
  git(dir, ['commit', '-qm', 'plan']);
}

function run(dir) {
  write(dir, 'msg.txt', 'test: 覆盖判定\n');
  return spawnSync(process.execPath, [HOOK, path.join(dir, 'msg.txt')], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: dir, CHECK_LOOP_NO_LEDGER: '1' },
  });
}

test('an untracked approved plan does not authorize', () => {
  const dir = repo();
  write(dir, 'src/a.js', 'export const a = 1;\n');
  git(dir, ['add', 'src/a.js']);
  write(dir, 'workflow/plans/fake.md', plan('approved', '修改 `src/a.js`'));
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /src\/a\.js/);
});

test('a tracked approved plan still authorizes', () => {
  const dir = repo();
  commitPlan(dir, 'workflow/plans/ok.md', '修改 `src/a.js`');
  write(dir, 'src/a.js', 'export const a = 1;\n');
  git(dir, ['add', 'src/a.js']);
  const r = run(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /已写在 approved plan/);
});

test('path matching is segment aware on the right edge', () => {
  const dir = repo();
  commitPlan(dir, 'workflow/plans/css.md', '修改 `src/a/b.css`');
  write(dir, 'src/a/b.cs', 'class B { }\n');
  git(dir, ['add', 'src/a/b.cs']);
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /src\/a\/b\.cs/);
});

test('path matching is segment aware on the left edge', () => {
  const dir = repo();
  commitPlan(dir, 'workflow/plans/vendor.md', '修改 `vendor/src/a.js`');
  write(dir, 'src/a.js', 'export const a = 1;\n');
  git(dir, ['add', 'src/a.js']);
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /src\/a\.js/);
});

test('a sentence period after the path still authorizes', () => {
  const dir = repo();
  commitPlan(dir, 'workflow/plans/period.md', 'Modified src/a.js.');
  write(dir, 'src/a.js', 'export const a = 1;\n');
  git(dir, ['add', 'src/a.js']);
  const r = run(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('a longer sibling after the path does not authorize', () => {
  const dir = repo();
  commitPlan(dir, 'workflow/plans/bak.md', 'Modified src/a.js.bak');
  write(dir, 'src/a.js', 'export const a = 1;\n');
  git(dir, ['add', 'src/a.js']);
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /src\/a\.js/);
});


// BACKLOG #58 ①：缺 .agents/config/project-faces.json 时，拒绝块末条之后给声明产品面的指引；
// 配置了产品面的项目（code 面 = src/）不把 workflow 文档当产品路径，也不输出该指引。
const FACES_GUIDE = '   本项目没有 .agents/config/project-faces.json：提交门分不清产品路径，暂存的一切路径都按产品路径要求出现在 approved plan 正文——按 .agents/notes/project-configs.md 声明产品面（ui/code/tests/data）后，workflow 文档、确认分片与凭证不再被当作产品路径。';

test('缺 project-faces.json：拒绝提交并指引声明产品面', () => {
  const dir = repo();
  write(dir, 'workflow/INDEX.md', '# INDEX\n');
  git(dir, ['add', 'workflow/INDEX.md']);
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.stderr.replace(/\r\n/g, '\n').includes(FACES_GUIDE), r.stderr);
});

test('已配置 project-faces.json：workflow/INDEX.md 不算产品路径，放行且无指引', () => {
  const dir = repo();
  write(dir, '.agents/config/project-faces.json', JSON.stringify({ code: ['src/'] }));
  write(dir, 'workflow/INDEX.md', '# INDEX\n');
  git(dir, ['add', '.agents/config/project-faces.json', 'workflow/INDEX.md']);
  const r = run(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr.replace(/\r\n/g, '\n'), /本项目没有 \.agents\/config\/project-faces\.json/);
});

// BACKLOG #68：关单即归档——confirm-doc 把刚落终态的 plan/incident git mv 进
// workflow/archive/<终态月>/<类型>/，approved plan 正文写的是活跃路径（归档发生在批准之后）。
// 提交门须把归档路径映射回活跃路径再比对，否则未声明 faces 的仓库关单提交无合规路径。
function archiveAndMove(dir, rels, month = '2026-12') {
  for (const rel of rels) {
    const dest = `workflow/archive/${month}/${rel.split('/')[1]}/${path.basename(rel)}`;
    fs.mkdirSync(path.join(dir, path.dirname(dest)), { recursive: true });
    git(dir, ['mv', rel, dest]);
  }
}

test('关单提交：归档路径按活跃路径被 approved plan 覆盖', () => {
  const dir = repo();
  commitPlan(dir, 'workflow/plans/2026-12-05-x.md',
    '确认 `workflow/plans/2026-12-05-x.md` 与 `workflow/incidents/2026-12-05-x.md`');
  write(dir, 'workflow/incidents/2026-12-05-x.md', plan('done', 'incident 正文'));
  git(dir, ['add', 'workflow/incidents/2026-12-05-x.md']);
  git(dir, ['commit', '-qm', 'incident']);
  archiveAndMove(dir, ['workflow/plans/2026-12-05-x.md', 'workflow/incidents/2026-12-05-x.md']);
  const r = run(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /已写在 approved plan/);
});

test('归档路径的活跃路径未被 approved plan 提及时仍拒绝', () => {
  const dir = repo();
  commitPlan(dir, 'workflow/plans/2026-12-05-y.md', '修改 `src/a.js`');
  archiveAndMove(dir, ['workflow/plans/2026-12-05-y.md']);
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /- workflow\/archive\/2026-12\/plans\/2026-12-05-y\.md/);
});

test('activePathOf 映射归档路径；decide 按活跃路径判覆盖', () => {
  assert.equal(activePathOf('workflow/archive/2026-12/plans/x.md'), 'workflow/plans/x.md');
  assert.equal(activePathOf('workflow/archive/2026-12/incidents/x.md'), 'workflow/incidents/x.md');
  assert.equal(activePathOf('workflow/archive/2026-12/intents/x.md'), 'workflow/intents/x.md');
  assert.equal(activePathOf('workflow/archive/2026-12/specs/x.md'), 'workflow/specs/x.md');
  assert.equal(activePathOf('workflow\\archive\\2026-12\\plans\\x.md'), 'workflow/plans/x.md');
  assert.equal(activePathOf('./workflow/archive/2026-12/plans/x.md'), 'workflow/plans/x.md');
  // 非归档 / 类型不在四类 / archive 根文件一律不映射
  assert.equal(activePathOf('workflow/plans/x.md'), '');
  assert.equal(activePathOf('workflow/archive/2026-12/notes/x.md'), '');
  assert.equal(activePathOf('workflow/archive/README.md'), '');
  assert.equal(activePathOf(''), '');

  const docs = [{ rel: 'workflow/plans/p.md', status: 'approved', text: '改动 `workflow/plans/x.md` 与 `src/a.js`' }];
  // 归档路径在活跃路径被提及时算覆盖
  assert.deepEqual(decide(['workflow/archive/2026-12/plans/x.md'], docs), { uncovered: [] });
  assert.deepEqual(decide(['workflow\\archive\\2026-12\\plans\\x.md'], docs), { uncovered: [] });
  assert.deepEqual(decide(['workflow/archive/2026-12/plans/y.md'], docs),
    { uncovered: ['workflow/archive/2026-12/plans/y.md'] });
  // 非归档路径行为不变
  assert.deepEqual(decide(['src/a.js'], docs), { uncovered: [] });
  assert.deepEqual(decide(['src/b.js'], docs), { uncovered: ['src/b.js'] });
  // notes 类型不映射，仍按原样判定
  assert.deepEqual(decide(['workflow/archive/2026-12/notes/x.md'], docs),
    { uncovered: ['workflow/archive/2026-12/notes/x.md'] });
});
