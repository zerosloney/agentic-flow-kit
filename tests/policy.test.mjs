import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseMechanismRegistry } from '../templates/engine/.agents/scripts/policy.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function installTarget(extra = ['--pack', 'audit,pr-review']) {
  const dir = makeTmp('flow-kit-policy-');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  const r = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json', ...extra], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

function policy(dir, args) {
  // R5-1b：policy 脚本随包分发，经包内运行时入口执行。
  return spawnSync(process.execPath, [BIN, 'run', 'policy', '--root', dir, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function json(r) {
  assert.equal(r.stdout.trim().startsWith('{'), true, `expected JSON, got: ${r.stdout.slice(0, 300)}\n${r.stderr}`);
  return JSON.parse(r.stdout);
}

function editJson(dir, rel, edit) {
  const file = path.join(dir, rel);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(data);
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

test('fresh install passes policy check and renders a deterministic view', () => {
  const dir = installTarget();
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.equal(out.ok, true);
  assert.equal(out.problems.length, 0);
  assert.ok(out.summary.mechanisms.total >= 32, `mechanisms: ${out.summary.mechanisms.total}`);

  const first = policy(dir, ['explain']);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /## 策略面（policy.json）/);
  assert.match(first.stdout, /策略即代码校验/);
  const second = policy(dir, ['explain']);
  assert.equal(second.stdout, first.stdout);
});

test('policy check rejects an unregistered mechanism reference', () => {
  const dir = installTarget();
  editJson(dir, '.agents/config/policy.json', (data) => {
    data.mechanisms.required.push('未登记机制-X');
  });
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 1);
  const out = json(r);
  assert.equal(out.ok, false);
  assert.ok(out.problems.some((p) => p.code === 'POLICY_MECHANISM' && p.message.includes('未登记机制-X')));
});

test('policy check rejects a registry row missing from policy.json', () => {
  const dir = installTarget();
  editJson(dir, '.agents/config/policy.json', (data) => {
    data.mechanisms.required = data.mechanisms.required.filter((name) => name !== '测试守卫');
  });
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 1);
  const out = json(r);
  assert.ok(out.problems.some((p) => p.message.includes('机制未登记到 policy.json: 测试守卫')));
});

test('policy check fails when the rule budget is exceeded', () => {
  const dir = installTarget();
  fs.appendFileSync(path.join(dir, '.agents/config/rule-budgets.txt'), 'AGENTS.md 10\n', 'utf8');
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 1);
  const out = json(r);
  assert.ok(out.problems.some((p) => p.code === 'POLICY_BUDGET'), JSON.stringify(out.problems));
});

test('policy check enforces resident command and skill count budgets', () => {
  const dir = installTarget();
  fs.writeFileSync(path.join(dir, '.agents/commands/budget-extra.md'), 'extra\n', 'utf8');
  fs.mkdirSync(path.join(dir, '.agents/skills/budget-extra'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents/skills/budget-extra/SKILL.md'), '---\nname: budget-extra\ndescription: test\n---\n', 'utf8');
  editJson(dir, '.agents/config/policy.json', (data) => {
    data.budgets.maxCommandFiles = 1;
    data.budgets.maxSkillFiles = 1;
  });
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 1);
  const out = json(r);
  assert.ok(out.problems.some((p) => p.code === 'POLICY_BUDGET' && p.message.includes('.agents/commands')));
  assert.ok(out.problems.some((p) => p.code === 'POLICY_BUDGET' && p.message.includes('.agents/skills')));
});

test('policy check enforces enum closures and role/model references', () => {
  const dir = installTarget();
  editJson(dir, '.agents/config/pipeline.json', (data) => {
    data.stopTypes.push('bogus');
  });
  editJson(dir, '.agents/config/pr-review.json', (data) => {
    data.modelRoles.finder = 'nope';
  });
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 1);
  const out = json(r);
  assert.ok(out.problems.some((p) => p.code === 'POLICY_ENUM' && p.message.includes('stopTypes')));
  assert.ok(out.problems.some((p) => p.code === 'POLICY_ROLE' && p.message.includes('nope')));
});

// ---- issue #106：台账行承诺的执法点必须真实存在。可校验写法 = 反引号内「脚本名.符号」。----

test('policy check rejects a registry row that references a symbol the kit script does not export', () => {
  const dir = installTarget();
  editRegistry(dir, (lines) => lines.map((line) => (registryRowName(line) === 'incident 修复前置门'
    ? line.replace('`stage-gates.incidentFixGate`', '`stage-gates.taskScopeGate`')
    : line)));
  const r = policy(dir, ['check']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /\[POLICY_MECHANISM_SYMBOL\] 机制登记引用了不存在的符号（incident 修复前置门）: stage-gates\.mjs 未导出 taskScopeGate/);
  const out = json(policy(dir, ['check', '--json']));
  assert.equal(out.problems.filter((p) => p.code === 'POLICY_MECHANISM_SYMBOL').length, 1, JSON.stringify(out.problems));
  // 无法推断正确写法，--fix 不代改
  const fixed = policy(dir, ['check', '--fix', '--json']);
  assert.equal(fixed.status, 1);
  assert.equal(json(fixed).problems[0].code, 'POLICY_MECHANISM_SYMBOL');
});

test('policy check verifies the symbol references the kit template registry itself carries', () => {
  const dir = installTarget();
  const out = json(policy(dir, ['check', '--json']));
  assert.equal(out.ok, true);
  assert.ok(out.summary.mechanisms.symbolRefs >= 5, `symbolRefs: ${out.summary.mechanisms.symbolRefs}`);
});

test('policy check leaves non-kit and non-symbol dotted references alone', () => {
  const dir = installTarget();
  editRegistry(dir, (lines) => [...lines, '| 下游自建门 | `my-own-gate.scopeCheck` + `reviewPolicy.enforceHeterogeneous` + `verify.mjs` | 计数（月） | — | 2026-12-07 建 | 现役 [检出型] | — |']);
  editJson(dir, '.agents/config/policy.json', (data) => { data.mechanisms.required.push('下游自建门'); });
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.equal(out.problems.length, 0, JSON.stringify(out.problems));
});

test('policy command rejects unknown subcommands with usage exit code', () => {
  const dir = installTarget();
  const r = policy(dir, ['bogus']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /用法/);
});

// ---- issue #42：升级/install 换新 policy.json 而旧版机制台账未随迁（userModified 不覆盖）→ check 必红；
// `policy check --fix` 一次性迁移：台账缺行取 kit 模板原行追加，required 缺名追加数组尾。----

const NEW_MECHANISMS = ['测试守卫', '策略即代码校验', 'SBOM 与许可证门', '开发容器声明门'];
const OWN_ROW = '| 关单改动面门（taskScopeGate） | verify.mjs scope 段 | taskScopeGate 拦截计数（月） | 不退役（改动面主干） | 2026-11-01 建 | 现役 [不退役主干] | — |';
const TEMPLATE_REGISTRY = path.join(KIT, 'templates', 'engine', '.agents', 'config', 'mechanism-registry.md');

function registryRowName(line) {
  if (!line.startsWith('|')) return null;
  return line.split('|')[1]?.trim() ?? null;
}

function templateRow(name) {
  const line = fs.readFileSync(TEMPLATE_REGISTRY, 'utf8').split(/\r?\n/).find((l) => registryRowName(l) === name);
  assert.ok(line, `kit 模板缺机制行: ${name}`);
  return line.trimEnd();
}

function editRegistry(dir, edit) {
  const file = path.join(dir, '.agents/config/mechanism-registry.md');
  const text = fs.readFileSync(file, 'utf8');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  fs.writeFileSync(file, edit(text.split(/\r?\n/)).join(eol), 'utf8');
}

// 复现 adoption 场景：装户拿到新 policy.json，台账仍是旧面——删 4 个新机制行、留项目自有行。
function makeAdoptionFixture(dir) {
  editRegistry(dir, (lines) => lines.filter((line) => !NEW_MECHANISMS.includes(registryRowName(line))));
  editRegistry(dir, (lines) => {
    let lastIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const name = registryRowName(lines[i]);
      if (name && name !== '机制' && name !== '---') lastIdx = i;
    }
    lines.splice(lastIdx + 1, 0, OWN_ROW);
    return lines;
  });
}

test('adoption check fails on both directions and --fix migrates once', () => {
  const dir = installTarget();
  makeAdoptionFixture(dir);

  const before = policy(dir, ['check', '--json']);
  assert.equal(before.status, 1);
  const out = json(before);
  const refs = out.problems.filter((p) => p.message.startsWith('policy.json 引用了未登记机制'));
  assert.equal(refs.length, 4, JSON.stringify(out.problems));
  for (const name of NEW_MECHANISMS) assert.ok(refs.some((p) => p.message.includes(name)), name);
  const missingEntries = out.problems.filter((p) => p.message.startsWith('机制未登记到 policy.json: '));
  assert.equal(missingEntries.length, 1);
  assert.ok(missingEntries[0].message.includes('关单改动面门（taskScopeGate）'));

  const fixed = policy(dir, ['check', '--fix']);
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.match(fixed.stdout, /--fix 已追加机制台账 4 行（取自 kit 模板）/);
  assert.match(fixed.stdout, /--fix 已把 1 个机制登入 policy\.json required/);
  assert.match(fixed.stdout, /✅ 策略面一致/);

  const registryText = fs.readFileSync(path.join(dir, '.agents/config/mechanism-registry.md'), 'utf8');
  for (const name of NEW_MECHANISMS) assert.ok(registryText.includes(templateRow(name)), name);
  assert.ok(registryText.indexOf(OWN_ROW) < registryText.indexOf(templateRow('测试守卫')), '新行追加在最后一个数据行之后');
  const cfgData = JSON.parse(fs.readFileSync(path.join(dir, '.agents/config/policy.json'), 'utf8'));
  assert.ok(cfgData.mechanisms.required.includes('关单改动面门（taskScopeGate）'));

  const after = policy(dir, ['check', '--json']);
  assert.equal(after.status, 0, after.stderr);
  assert.equal(json(after).ok, true);
});

test('unregistered reference errors carry a pasteable template row', () => {
  const dir = installTarget();
  makeAdoptionFixture(dir);
  const r = policy(dir, ['check']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /可粘贴行（取自 kit 模板，门禁位置\/CI 描述按本仓改写）: \| 测试守卫 \|/);
  assert.ok(r.stderr.includes(templateRow('测试守卫')), templateRow('测试守卫'));
  assert.match(r.stderr, /修法：把 "关单改动面门（taskScopeGate）" 追加到 policy\.json mechanisms\.required/);
});

test('type-tag closure violations stay unfixed but gain guidance', () => {
  const dir = installTarget();
  editRegistry(dir, (lines) => lines.map((line) => (
    registryRowName(line) === '测试守卫' ? line.replace('现役[不退役主干]', '现役') : line
  )));
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 1);
  const out = json(r);
  assert.equal(out.problems.length, 1);
  assert.ok(out.problems[0].message.includes('机制类型不在闭集（测试守卫）: 现役'));
  assert.ok(out.problems[0].message.includes('[类型] 标记'));

  const fixed = policy(dir, ['check', '--fix', '--json']);
  assert.equal(fixed.status, 1);
  const out2 = json(fixed);
  assert.equal(out2.problems.length, 1);
  assert.ok(out2.problems[0].message.includes('机制类型不在闭集（测试守卫）'));
  assert.ok(out2.problems[0].message.includes('[类型] 标记'));
});

test('--fix reports template-missing mechanisms as not migrated', () => {
  const dir = installTarget();
  makeAdoptionFixture(dir);
  editJson(dir, '.agents/config/policy.json', (data) => {
    data.mechanisms.required.push('幽灵机制-XYZ');
  });

  const fixed = policy(dir, ['check', '--fix']);
  assert.equal(fixed.status, 1);
  assert.match(fixed.stdout, /--fix 已追加机制台账 4 行（取自 kit 模板）/);
  assert.match(fixed.stderr, /--fix 未能自动迁移：幽灵机制-XYZ（kit 模板无对应行）/);
  assert.match(fixed.stderr, /policy\.json 引用了未登记机制: 幽灵机制-XYZ/);
  assert.match(fixed.stderr, /kit 模板中无此机制行/);

  const registryText = fs.readFileSync(path.join(dir, '.agents/config/mechanism-registry.md'), 'utf8');
  for (const name of NEW_MECHANISMS) assert.ok(registryText.includes(templateRow(name)), name);
  const cfgData = JSON.parse(fs.readFileSync(path.join(dir, '.agents/config/policy.json'), 'utf8'));
  assert.ok(cfgData.mechanisms.required.includes('关单改动面门（taskScopeGate）'));
  assert.ok(cfgData.mechanisms.required.includes('幽灵机制-XYZ'));
});

test('explain rejects --fix with usage exit code', () => {
  const dir = installTarget();
  const r = policy(dir, ['explain', '--fix']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /用法/);
});

// ---- BACKLOG #54：门禁位置单元格含转义竖线（如 PreToolUse(Edit\|Write\|MultiEdit)）时，
// 切列不得把 \| 当分隔符；整行仍须解析为 7 个字段，且单元格文本原样保留。----

test('parseMechanismRegistry treats escaped pipes as cell content', () => {
  const text = [
    '| 机制 | 门禁位置 | 判据 | 阈值 | 最近触发 | 状态[类型] | 处置期限 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| 转义门 | PreToolUse(Edit\\|Write\\|MultiEdit) | `a\\|b` 计数 | 月 | 2026-12-01 建 | 现役 [检出型] | — |',
  ].join('\n');
  const rows = parseMechanismRegistry(text);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual(
    [row.name, row.gate, row.criterion, row.threshold, row.lastTrigger, row.statusRaw, row.deadline],
    ['转义门', 'PreToolUse(Edit\\|Write\\|MultiEdit)', '`a\\|b` 计数', '月', '2026-12-01 建', '现役 [检出型]', '—'],
  );
  assert.equal(row.status, '现役');
  assert.equal(row.tag, '检出型');
});

test('policy review reports overdue and pending mechanism decisions without writing files', () => {
  const dir = installTarget();
  const file = path.join(dir, '.agents/config/mechanism-registry.md');
  const before = fs.readFileSync(file, 'utf8');
  const edited = before
    .replace('| 三件套同名配对 |', '| 三件套同名配对 |')
    .replace(/复评 2027-01-21/, '复评 2020-01-01')
    .replace('现役 [检出型] | 复评 2020-01-01', '待退役 [检出型] | 复评 2020-01-01');
  fs.writeFileSync(file, edited, 'utf8');
  const r = policy(dir, ['review', '--check', '--json']);
  assert.equal(r.status, 1, r.stderr);
  const out = json(r);
  assert.equal(out.ok, false);
  assert.ok(out.review.pending.some((row) => row.name === '三件套同名配对'));
  assert.ok(out.review.overdue.some((row) => row.name === '三件套同名配对'));
  assert.equal(fs.readFileSync(file, 'utf8'), edited, 'review must stay read-only');
});

test('policy review stays green when no decision is due and --check is optional', () => {
  const dir = installTarget();
  const r = policy(dir, ['review', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.equal(out.ok, true);
  assert.deepEqual(out.review.pending, []);
  assert.deepEqual(out.review.overdue, []);
});

test('kit template registry parses every human-readable body row and matches policy.json required', () => {
  const text = fs.readFileSync(TEMPLATE_REGISTRY, 'utf8');
  const rows = parseMechanismRegistry(text);
  const bodyRows = text.split(/\r?\n/).filter((line) => {
    if (!line.startsWith('|')) return false;
    if (/^\|[\s:|-]+\|?\s*$/.test(line)) return false;
    return registryRowName(line) !== '机制';
  });
  assert.equal(rows.length, bodyRows.length, `parseMechanismRegistry ${rows.length} 行，人读表体 ${bodyRows.length} 行`);

  const cfg = JSON.parse(fs.readFileSync(path.join(KIT, 'templates', 'engine', '.agents', 'config', 'policy.json'), 'utf8'));
  const required = new Set(cfg.mechanisms.required);
  const names = new Set(rows.map((row) => row.name));
  assert.equal(names.size, required.size);
  for (const name of names) assert.ok(required.has(name), `policy.json required 缺机制: ${name}`);
  for (const name of required) assert.ok(names.has(name), `机制台账缺 required 机制: ${name}`);
});

test('policy check passes on default standard install using packaged registry fallback', () => {
  const dir = installTarget([]);
  assert.equal(fs.existsSync(path.join(dir, '.agents/config/mechanism-registry.md')), false);
  assert.equal(fs.existsSync(path.join(dir, '.agents/config/pr-review.json')), false);
  const r = policy(dir, ['check', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json(r).ok, true);
});
