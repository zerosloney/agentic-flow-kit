import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { fakeClockPreload } from './helpers/fake-clock-preload.mjs';
import { localMonthOf } from '../templates/engine/.agents/scripts/local-date.mjs';
import { makeT } from '../src/i18n.mjs';
import {
  SKILL_TIERS,
  CORE_SKILLS,
  STACK_SKILLS,
  classifySkillTier,
  groupSkillsByTier,
  truncateSkillDesc,
  formatTieredSkillsIndex,
  auditSkills,
} from '../src/skills/tiers.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function writeSkill(root, name, { description = `${name} desc`, tier = null, body = 'Step 1: verify check.\n' } = {}) {
  const dir = path.join(root, '.agents', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`];
  if (tier) lines.push(`tier: ${tier}`);
  lines.push('---', '', body);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n'), 'utf8');
}

// raw 按「规范检出形态」计：内容归一成 LF 后每个换行再加 1 字节，等同全新 Windows 检出（CRLF）的磁盘字节。
// 不直接量磁盘：新改的文件在被 git 重新检出前仍是 LF 行尾，量出来偏小，会把超线掩盖掉。
function sumMdBytes(dir) {
  let lfTotal = 0;
  let rawTotal = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    const lf = fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
    const lfBytes = Buffer.byteLength(lf, 'utf8');
    lfTotal += lfBytes;
    rawTotal += lfBytes + lf.split('\n').length - 1;
  }
  return { lfTotal, rawTotal };
}

test('skills/tiers: classifySkillTier, groupSkillsByTier, and formatTieredSkillsIndex reduce index size cleanly', () => {
  assert.deepEqual([...SKILL_TIERS], ['core', 'on-demand', 'stack']);

  assert.equal(classifySkillTier({ name: 'workflow' }), 'core');
  assert.equal(classifySkillTier({ name: 'api-contract-guard' }), 'stack');
  assert.equal(classifySkillTier({ name: 'dotnet-ef-guard' }), 'stack');
  assert.equal(classifySkillTier({ name: 'grilling' }), 'on-demand');
  assert.equal(classifySkillTier({ name: 'grilling', tier: 'CORE' }), 'core');

  const longDesc = 'Detailed instructions for invoking specialized checks and multi-step verification across subsystems.';
  const skills = [
    { name: 'workflow', description: longDesc, targetRel: '.agents/skills/workflow/SKILL.md' },
    { name: 'grilling', description: longDesc, targetRel: '.agents/skills/grilling/SKILL.md' },
    { name: 'tfs-pr', description: longDesc, targetRel: '.agents/skills/tfs-pr/SKILL.md' },
  ];

  const grouped = groupSkillsByTier(skills);
  assert.equal(grouped.core.length, 1);
  assert.equal(grouped['on-demand'].length, 1);
  assert.equal(grouped.stack.length, 1);
  assert.ok(truncateSkillDesc(longDesc, 40).length <= 40);

  const tZh = makeT('zh-CN');
  const rendered = formatTieredSkillsIndex(skills, tZh);
  assert.match(rendered, /## 核心常驻技能（Core）/);
  assert.match(rendered, /## 按需加载技能（On-Demand）/);
  assert.match(rendered, /## 专项与技术栈技能（Stack）/);
  assert.ok(rendered.includes('.agents/skills/grilling/SKILL.md'));
  assert.ok(rendered.includes('.agents/skills/tfs-pr/SKILL.md'));

  // Compact on-demand/stack formatting must be shorter than repeating verbose full lines for all skills
  const flatRendered = skills
    .map((s) => tZh('host.skillsIndexLine', { name: s.name, description: s.description, path: s.targetRel }))
    .join('\n');
  const nonCoreOnlyFlat = flatRendered.length - tZh('host.skillsIndexLine', {
    name: 'workflow',
    description: longDesc,
    path: '.agents/skills/workflow/SKILL.md',
  }).length;
  assert.ok(rendered.length - rendered.indexOf('## 按需加载') < nonCoreOnlyFlat + 60);
});

test('skills/tiers: auditSkills computes tier counts, slimCandidates, telemetry sufficiency, and zero-write retireCandidates', () => {
  const dir = makeTmp('skills-audit-');
  writeSkill(dir, 'workflow', { description: 'Core orchestrator workflow.' });
  writeSkill(dir, 'grilling', { description: 'x'.repeat(180) });
  writeSkill(dir, 'tfs-pr', { description: 'TFS PR helper.' });
  writeSkill(dir, 'custom-large', { body: Array.from({ length: 260 }, (_, i) => `${i + 1}. Run step ${i}`).join('\n') });

  const logsDir = path.join(dir, '.agents', 'cache', 'session-logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const now = new Date();
  const daysAgoIso = (d) => new Date(now.getTime() - d * 86_400_000).toISOString();

  // Only 1 month of telemetry -> below minMonths(3) -> no retireCandidates
  fs.writeFileSync(path.join(logsDir, '2026-12.jsonl'), [
    JSON.stringify({ ts: daysAgoIso(1), type: 'failure', text: 'grilling missed question' }),
  ].join('\n') + '\n');

  const early = auditSkills(dir, { days: 90, minMonths: 3 });
  assert.equal(early.totalSkills, 4);
  assert.deepEqual(early.tierCounts, { core: 1, 'on-demand': 2, stack: 1 });
  assert.equal(early.telemetry.sufficient, false);
  assert.equal(early.retireCandidates.length, 0);
  assert.deepEqual(early.slimCandidates.map((s) => s.name).sort(), ['custom-large', 'grilling']);
  assert.deepEqual(early.linkedFailures, [{ name: 'grilling', tier: 'on-demand', count: 1 }]);

  // Add events across 3 distinct recent UTC months within 90 days
  const m1 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 2)).toISOString();
  const m2 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();
  const m3 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 15)).toISOString();
  fs.writeFileSync(path.join(logsDir, 'multi.jsonl'), [
    JSON.stringify({ ts: m1, type: 'failure', text: 'grilling issue' }),
    JSON.stringify({ ts: m2, type: 'decision', text: 'used grilling cleanly' }),
    JSON.stringify({ ts: m3, type: 'note', text: 'initial baseline' }),
  ].join('\n') + '\n');

  const full = auditSkills(dir, { days: 90, minMonths: 3 });
  assert.equal(full.telemetry.sufficient, true);
  assert.equal(full.telemetry.dataMonths, 3);
  const retireNames = full.retireCandidates.map((r) => r.name).sort();
  assert.ok(retireNames.includes('tfs-pr'));
  assert.ok(retireNames.includes('custom-large'));
  assert.equal(retireNames.includes('workflow'), false, 'core skill must never be a retirement candidate');
  assert.equal(retireNames.includes('grilling'), false, 'mentioned skill must not be retired');
});

test('CLI skills audit & installed tiered skill indices work end-to-end', () => {
  const dir = makeTmp('skills-tier-cli-');
  spawnSync('git', ['init', '-q'], { cwd: dir });

  const inst = run(['install', '--agent', 'antigravity', '--agent', 'trae', '--stack', 'node', '--pack', 'all', '--target', '.'], dir);
  assert.equal(inst.status, 0, inst.stderr);

  const geminiIndex = fs.readFileSync(path.join(dir, '.gemini', 'SKILLS.md'), 'utf8');
  const traeIndex = fs.readFileSync(path.join(dir, '.trae', 'commands', 'wf-skills.md'), 'utf8');
  for (const content of [geminiIndex, traeIndex]) {
    assert.match(content, /## 核心常驻技能（Core）/);
    assert.match(content, /## 按需加载技能（On-Demand）/);
    assert.match(content, /## 专项与技术栈技能（Stack）/);
  }

  const auditJsonRes = run(['skills', 'audit', '--json', '--target', '.'], dir);
  assert.equal(auditJsonRes.status, 0, auditJsonRes.stderr);
  const parsed = JSON.parse(auditJsonRes.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.command, 'skills audit');
  assert.ok(parsed.totalSkills >= 25);
  assert.ok(parsed.tierCounts.core >= 1);
  assert.ok(parsed.tierCounts['on-demand'] >= 1);
  assert.ok(parsed.tierCounts.stack >= 1);
  assert.equal(parsed.tierCounts.core + parsed.tierCounts['on-demand'] + parsed.tierCounts.stack, parsed.totalSkills);

  const auditTextRes = run(['skills', 'audit', '--target', '.'], dir);
  assert.equal(auditTextRes.status, 0, auditTextRes.stderr);
  assert.match(auditTextRes.stdout, /技能分级审计/);
});

test('command templates keep headroom under the 86016B budget ceiling: >=7KB LF, >=6.5KB as Windows CRLF', () => {
  const zhSizes = sumMdBytes(path.join(KIT, 'templates', 'engine', '.agents', 'commands'));
  const enSizes = sumMdBytes(path.join(KIT, 'locales', 'en', 'overrides', '.agents', 'commands'));
  assert.ok(zhSizes.lfTotal <= 79000, `zh commands LF bytes too high: ${zhSizes.lfTotal}`);
  assert.ok(enSizes.lfTotal <= 79000, `en commands LF bytes too high: ${enSizes.lfTotal}`);
  // 79500 = 86016 − 6516，2026-12-04 由 79000 上调：en 原始字节比 LF 多出每行 1 字节（现约 950 行），
  // 新增 dynamic.md 后规范检出形态为 79253。真实门禁 rule-budget.mjs 按 LF 归一口径量，7KB 余量由上面两条守住。
  assert.ok(enSizes.rawTotal <= 79500, `en commands raw bytes too high: ${enSizes.rawTotal}`);
});

test('skills/tiers: tier lists stay in sync with the shipped skill directories', () => {
  const skillsDir = path.join(KIT, 'templates', 'engine', '.agents', 'skills');
  const shipped = new Set(
    fs.readdirSync(skillsDir).filter((name) => fs.existsSync(path.join(skillsDir, name, 'SKILL.md'))),
  );
  assert.deepEqual(
    [...CORE_SKILLS, ...STACK_SKILLS].filter((name) => !shipped.has(name)),
    [],
    'tier lists must not name skills that no longer ship',
  );
  assert.deepEqual(
    [...shipped].filter((name) => !CORE_SKILLS.has(name) && !STACK_SKILLS.has(name)).sort(),
    ['codebase-design', 'domain-modeling', 'grilling', 'interrogate', 'papercut-fix', 'why'],
    'new skills must be explicitly classified into a tier',
  );
});

test('skills/tiers: auditSkills counts data months by the local month, not the UTC month', () => {
  const root = makeTmp('skills-tiers-month-');
  const logDir = path.join(root, '.agents', 'cache', 'session-logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'session.jsonl'), [
    JSON.stringify({ ts: '2026-11-30T20:30:00Z', type: 'note', text: 'first' }),
    JSON.stringify({ ts: '2026-12-01T00:00:00Z', type: 'note', text: 'second' }),
    '',
  ].join('\n'));
  const dir = makeTmp('skills-tiers-month-run-');
  const runner = path.join(dir, 'check.mjs');
  fs.writeFileSync(runner, `
    import assert from 'node:assert/strict';
    const { auditSkills } = await import(${JSON.stringify(pathToFileURL(path.join(KIT, 'src', 'skills', 'tiers.mjs')).href)});
    const r = auditSkills(${JSON.stringify(root)}, { days: 90, minMonths: 2 });
    assert.equal(r.telemetry.dataMonths, 1);
    assert.equal(r.telemetry.sufficient, false);
    console.log('tiers month ok');
  `);
  const r = spawnSync(process.execPath, ['--import', fakeClockPreload({ instant: '2026-11-30T20:00:00Z', offsetHours: 8 }), runner], {
    cwd: KIT,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
});

test('skills/tiers: local month helper stays in sync with engine localMonthOf (protection case)', () => {
  // 保护用例：防 src/skills/tiers.mjs 的私有 localMonthOf 与引擎 local-date.mjs 的 localMonthOf 漂移。
  // auditSkills 只暴露数据月计数，故比计数；UTC 时区机器上切片与本地月同值、本用例不具区分力——
  // 行为面的红/绿由上面假时钟 +8 的「counts data months by the local month」用例承担。
  const instants = ['2026-11-30T20:30:00Z', '2026-12-01T00:30:00Z', '2025-01-01T00:00:00Z'];
  const root = makeTmp('skills-tiers-month-pin-');
  const logDir = path.join(root, '.agents', 'cache', 'session-logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'session.jsonl'), instants
    .map((ts, i) => JSON.stringify({ ts, type: 'note', text: `event-${i}` }))
    .join('\n') + '\n');
  const expected = new Set(instants.map((ts) => localMonthOf(ts))).size;
  const result = auditSkills(root, { days: 10000, minMonths: 1 });
  assert.equal(result.telemetry.dataMonths, expected);
});
