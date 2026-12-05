// check-confirm-order.test.mjs — 覆盖锚点只认 git 可见的 plan（未跟踪的 approved 正文不授权），
// 路径匹配按路径段边界（`src/a/b.css` 不得覆盖 `src/a/b.cs`）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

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
