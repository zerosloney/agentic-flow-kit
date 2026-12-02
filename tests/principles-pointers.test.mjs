// 纠偏短名索引全表指针可指认性守卫：
// 1. 全表每一行必须为三格，短名唯一，且「何时报它」与指针格非空；
// 2. 每一条指针必须指到**安装分发面里真实存在**的正文文件，且引号「」里点名的章节/条目仍在原文中；
// 3. 运行时脚本（`.agents/scripts/**`、`.agents/hooks/*.cjs|mjs`）不安装到目标项目（R5-1b），
//    只能以 `flow-kit run|hook` 调起式出现，且调起的脚本必须随包分发；
// 4. 守卫 5 分组结构、原则回执纪律以及无单栈/单仓目录硬编码噪音。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRINCIPLES = path.join(KIT, 'templates/engine/.agents/config/principles.md');
// 分发面候选根：engine 正文、scaffold 工件、切面 notes、profile 根文档。
const ROOTS = [
  path.join(KIT, 'templates/engine'),
  path.join(KIT, 'templates/scaffold'),
  ...fs.readdirSync(path.join(KIT, 'templates/surfaces')).map((d) => path.join(KIT, 'templates/surfaces', d)),
  ...fs.readdirSync(path.join(KIT, 'templates/profiles')).map((d) => path.join(KIT, 'templates/profiles', d)),
];

const REQUIRED_GROUPS = [
  '## 一、核心设计与减熵（Design）',
  '## 二、架构与边界（Architecture）',
  '## 三、验证与证据（Verification）',
  '## 四、多智能体协同与自愈（Multi-Agent & Self-Healing）',
  '## 五、治理与元原则（Governance & Meta）',
];

const CORE_MULTI_AGENT_ROWS = [
  '类型面纪律',
  '幂等收敛',
  '单写者先分离',
  '测行为不测实现',
  '视差蒸馏',
  '异构双审',
  '自愈防震荡',
];

function rows(text) {
  return text.split(/\r?\n/)
    .filter((line) => line.startsWith('|') && !/^\|[\s-|]+\|$/.test(line) && !line.startsWith('| 短名'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

function resolve(rel, roots = ROOTS) {
  return roots.map((root) => path.join(root, rel)).find((abs) => fs.existsSync(abs)) || null;
}

const isRuntime = (rel) => rel.startsWith('.agents/scripts/')
  || rel.startsWith('.agents/tests/')
  || (/^\.agents\/hooks\//.test(rel) && /\.(cjs|mjs)$/i.test(rel));

function pointers(cell) {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1])
    .filter((token) => token === 'AGENTS.md' || token.startsWith('.agents/') || token.startsWith('workflow/'));
}

function anchors(cell) {
  return [...cell.matchAll(/「([^」]+)」/g)].map((m) => m[1]);
}

test('principles.md defines 5 structured groups, decision receipt rule, and zero stack-specific noise', () => {
  const text = fs.readFileSync(PRINCIPLES, 'utf8');
  for (const heading of REQUIRED_GROUPS) {
    assert.ok(text.includes(heading), `缺少分组标题：${heading}`);
  }
  assert.match(text, /回执纪律/, '顶注须声明原则回执纪律');
  assert.match(text, /改变了哪个具体决定/, '回执纪律须要求写明改变了哪个具体决定');
  // 禁止单栈或单仓目录噪音回流通用 principles.md
  assert.doesNotMatch(text, /csharp-quality-gates/, '通用 principles.md 不得包含仅限 dotnet 的 csharp-quality-gates 噪音');
  assert.doesNotMatch(text, /backend\/AGENTS\.md|frontend\/AGENTS\.md/, '通用 principles.md 不得硬编码特定目录 backend/frontend');

  const parsed = rows(text);
  assert.ok(parsed.length >= 24 && parsed.length <= 32, `原则总数应克制在 24..32 条内，当前 ${parsed.length}`);
  for (const cells of parsed) {
    assert.equal(cells.length, 3, `行不是三格：${cells.join(' | ')}`);
  }
  const names = parsed.map((cells) => cells[0]);
  assert.equal(new Set(names).size, names.length, '短名不得重复（一概念一名）');
  for (const name of CORE_MULTI_AGENT_ROWS) {
    assert.ok(names.includes(name), `缺少核心短名 ${name}`);
  }
});

test('every row in principles.md points at distributed text whose named anchors still exist', () => {
  const parsed = rows(fs.readFileSync(PRINCIPLES, 'utf8'));
  assert.ok(parsed.length > 0);
  for (const [name, when, cell] of parsed) {
    assert.ok(when.length > 0, `${name}: 「何时报它」不得为空`);
    const rels = pointers(cell);
    assert.ok(rels.length > 0, `${name}: 指针格必须有至少一个可指认路径`);
    const bodies = [];
    for (const rel of rels) {
      const abs = resolve(rel);
      assert.ok(abs, `${name}: 指针 ${rel} 在分发面不存在`);
      if (isRuntime(rel)) {
        // 运行时脚本不安装 → 必须以调起式出现，否则目标项目里指不到。
        assert.match(cell, /flow-kit (run|hook)/, `${name}: 运行时指针 ${rel} 须写成 flow-kit run|hook 调起式`);
        continue;
      }
      bodies.push(fs.readFileSync(abs, 'utf8'));
    }
    for (const anchor of anchors(cell)) {
      assert.ok(bodies.some((body) => body.includes(anchor)), `${name}: 指针正文里找不到点名的「${anchor}」`);
    }
    // 调起式里点名的脚本必须随包分发。
    for (const m of cell.matchAll(/flow-kit run ([A-Za-z0-9._-]+\.mjs)/g)) {
      assert.ok(resolve(`.agents/scripts/${m[1]}`), `${name}: 调起的脚本 ${m[1]} 不随包分发`);
    }
  }
});

test('pointer resolution is not vacuous: a missing target and a renamed anchor both fail', () => {
  // 负例一：夹具根里只放 wiki 技能，arena 指针必须解析不到。
  const fixture = makeTmp('principles-pointer-');
  const wikiRel = '.agents/skills/wiki/SKILL.md';
  const target = path.join(fixture, wikiRel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(KIT, 'templates/engine', wikiRel), target);
  assert.ok(resolve(wikiRel, [fixture]));
  assert.equal(resolve('.agents/skills/arena/SKILL.md', [fixture]), null);
  assert.equal(resolve('.agents/skills/ghost-skill/SKILL.md'), null);

  // 负例二：章节被改名（「单写者」消失）时，锚点核对必须失败——证明锚点检查不是空转。
  const original = fs.readFileSync(target, 'utf8');
  const renamed = original.replaceAll('单写者', '并发写');
  const cell = rows(fs.readFileSync(PRINCIPLES, 'utf8')).find((cells) => cells[0] === '单写者先分离')[2];
  const named = anchors(cell);
  assert.ok(named.includes('单写者'));
  const hit = (bodies, anchor) => bodies.some((body) => body.includes(anchor));
  assert.equal(hit([original], '单写者'), true);
  assert.equal(hit([renamed], '单写者'), false);
});
