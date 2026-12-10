import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkReferenceClosure, runLint } from '../tools/lint-templates.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fixture() {
  return makeTmp('flow-kit-lint-');
}

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

test('kit templates pass the full lint', () => {
  const result = runLint({ external: false });
  const failures = result.sections.flatMap((sec) => sec.errors.map((error) => `${sec.name}: ${error}`));
  assert.deepEqual(failures, []);
  assert.equal(result.ok, true);
});

test('lint fails on missing skill frontmatter and pointer drift', () => {
  const root = fixture();
  write(root, 'templates/engine/.agents/skills/broken/SKILL.md', '---\nname: broken\n---\n\n# Broken\n');
  write(root, 'templates/engine/.agents/commands/review.md', '# Review\n');
  write(root, 'templates/engine/.agents/roles/implementer.md', '# Implementer\n');
  write(root, 'templates/hosts/trae/commands/wf-ghost.md', '---\ndescription: ghost\n---\n`.agents/commands/ghost.md`\n');
  write(root, 'templates/hosts/trae/agents/implementer.md', '---\ndescription: role\n---\n`.agents/commands/implementer.md`\n');
  const result = runLint({ root, checks: ['frontmatter'] });
  const errors = result.sections[0].errors.join('\n');
  assert.equal(result.ok, false);
  assert.match(errors, /broken\/SKILL\.md: frontmatter description is required/);
  assert.match(errors, /wf-ghost\.md: engine command \.agents\/commands\/ghost\.md not found/);
  assert.match(errors, /implementer\.md: agent shell must reference \.agents\/roles\/implementer\.md/);
});

test('lint fails when a skill description exceeds the shared budget', () => {
  const root = fixture();
  const long = 'x'.repeat(301);
  write(root, 'templates/engine/.agents/skills/verbose/SKILL.md', `---\nname: verbose\ndescription: ${long}\n---\n\n# Verbose\n`);
  const result = runLint({ root, checks: ['frontmatter'] });
  assert.equal(result.ok, false);
  assert.match(result.sections[0].errors.join('\n'), /verbose\/SKILL\.md: description exceeds 300 chars/);
  // 预算单源（BACKLOG #26）：工具面必须引用 src/skills/lint.mjs 的 DESCRIPTION_BUDGET，不自写数字。
  assert.match(fs.readFileSync(path.join(KIT, 'tools', 'lint-templates.mjs'), 'utf8'), /DESCRIPTION_BUDGET/);
});

test('lint fails when installer locales drift', () => {
  const root = fixture();
  write(root, 'locales/zh-CN/installer.json', JSON.stringify({ a: '1', b: { c: '2' } }));
  write(root, 'locales/en/installer.json', JSON.stringify({ a: '1' }));
  const result = runLint({ root, checks: ['i18n'], external: false });
  assert.equal(result.ok, false);
  const errors = result.sections[0].errors.join('\n');
  assert.match(errors, /missing key "b\.c"/);
});

test('directives check validates markdown markers and rejects them outside .md', () => {
  const root = fixture();
  write(root, 'templates/engine/.agents/notes/unclosed.md', '# Doc\n\n<!-- flow-kit:if pack=wiki -->\nkept\n');
  write(root, 'templates/engine/.agents/config/directives.json', '{"note": "<!-- flow-kit:if pack=wiki -->"}\n');
  write(root, 'templates/engine/.agents/notes/ok.md', [
    '# Doc',
    '',
    '<!-- flow-kit:if pack=evolution -->',
    'Dreaming row',
    '<!-- flow-kit:endif -->',
    '',
  ].join('\n'));
  const result = runLint({ root, checks: ['directives'], external: false });
  assert.equal(result.ok, false);
  const errors = result.sections[0].errors.join('\n');
  assert.match(errors, /unclosed\.md: 第 3 行：条件块未闭合/);
  assert.match(errors, /directives\.json: 条件标记只允许出现在 \.md 文件中/);
  assert.doesNotMatch(errors, /ok\.md/);
});

test('lint fails when the stage loading table loads an undistributed skill', () => {
  const root = fixture();
  write(root, 'templates/engine/.agents/commands/new-task.md', [
    '# New Task',
    '',
    '| 阶段 | 进入即装载 |',
    '|---|---|',
    '| Plan（intent） | `grilling`（追问） |',
    '| Design（spec） | `ghost-skill`；实现委派走 `implementer` 角色 |',
    '',
    '正文其余部分。',
    '',
  ].join('\n'));
  write(root, 'templates/engine/.agents/skills/grilling/SKILL.md', '---\nname: grilling\ndescription: d\n---\n');
  write(root, 'templates/engine/.agents/roles/implementer.md', '# Implementer\n');
  const result = runLint({ root, checks: ['stage-skills'] });
  assert.equal(result.ok, false);
  const errors = result.sections[0].errors.join('\n');
  assert.match(errors, /stage table loads "ghost-skill"/);
  assert.doesNotMatch(errors, /"grilling"/);
  assert.doesNotMatch(errors, /"implementer"/);
});

test('lint fails when the stage loading table is missing', () => {
  const root = fixture();
  write(root, 'templates/engine/.agents/commands/new-task.md', '# New Task\n\n没有装载表。\n');
  const result = runLint({ root, checks: ['stage-skills'] });
  assert.equal(result.ok, false);
  assert.match(result.sections[0].errors.join('\n'), /stage loading table not found/);
});

test('frontmatter lint covers skills that live only in a stack profile', () => {
  const root = fixture();
  // 栈专用技能住在 profile 层：只放 profile 的技能也必须被 frontmatter 检查覆盖。
  write(root, 'templates/profiles/dotnet/.agents/skills/broken/SKILL.md', '---\nname: broken\n---\n\n# Broken\n');
  const result = runLint({ root, checks: ['frontmatter'] });
  assert.equal(result.ok, false);
  assert.match(result.sections[0].errors.join('\n'), /broken\/SKILL\.md: frontmatter description is required/);
});

test('closure check reports uninstalled references in markdown sources only', () => {
  const label = 'zh-CN/standard/none';
  const errors = checkReferenceClosure({
    sources: [
      { rel: 'docs/guide.md', text: 'see .agents/commands/pr-review.md\nuse `wiki`\nplain pr-review.md\n' },
      { rel: '.agents/config/gates.json', text: '.agents/commands/pr-review.md\n' },
      { rel: 'docs/ok.md', text: 'see .agents/notes/installed.md\n' },
    ],
    needles: ['.agents/commands/pr-review.md', '.agents/skills/wiki/SKILL.md'],
    label,
  });
  assert.deepEqual(errors, [
    `[${label}] docs/guide.md → .agents/commands/pr-review.md（未安装：pr-review）@ 1`,
    `[${label}] docs/guide.md → .agents/skills/wiki/SKILL.md（未安装：wiki）@ 2`,
  ]);
});

test('closure check ignores non-skill bare names without backticks', () => {
  const errors = checkReferenceClosure({
    sources: [{ rel: 'docs/plain.md', text: 'pr-review.md without backticks or the full path\n' }],
    needles: ['.agents/commands/pr-review.md'],
    label: 'x',
  });
  assert.deepEqual(errors, []);
});

test('closure check labels non-pack uninstalled paths as 未纳入计划', () => {
  const errors = checkReferenceClosure({
    sources: [{ rel: 'docs/skill.md', text: '`formal-verify`\n' }],
    needles: ['.agents/skills/formal-verify/SKILL.md'],
    label: 'en/lean/none',
  });
  assert.deepEqual(errors, [
    '[en/lean/none] docs/skill.md → .agents/skills/formal-verify/SKILL.md（未安装：未纳入计划）@ 1',
  ]);
});
