// 技能分层装配与退火审计（只读纯模块）：
// 1) 把技能分为 core / on-demand / stack 三层，宿主索引按层分级渲染（on-demand / stack 紧凑一行），降低常驻 Context Tax；
// 2) 只读盘点本地技能描述/正文体积与 .agents/cache/session-logs 提及遥测，产出瘦身候选与退役候选（core 永不列为退役候选）。
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter, splitFrontmatter } from '../install/frontmatter.mjs';
import { SKILLS_REL } from './lock.mjs';

export const SKILL_TIERS = Object.freeze(['core', 'on-demand', 'stack']);

export const CORE_SKILLS = Object.freeze(new Set([
  'workflow',
  'workflow-closeout',
  'session-resume',
  'tdd-cycle',
  'review-spec',
  'diagnose-and-heal',
  'blast-radius',
  'verify-ui',
  'wayfinder',
  'pause-safely',
  'eval',
  'wiki',
]));

export const STACK_SKILLS = Object.freeze(new Set([
  'api-contract-guard',
  'db-migration-guard',
  'tfs-pr',
  'visual-parity',
  'perf',
  'formal-verify',
  'dev-tour',
  'diagnosing-bugs',
  'arena',
  'autonomous-run',
  'dream',
  'model-upgrade',
  'number-vetting',
  'show-me-your-work',
]));

export const COMPACT_DESC_MAX = 72;
export const SLIM_DESC_THRESHOLD = 160;
export const SLIM_BODY_LINES_THRESHOLD = 250;

const STACK_PREFIX_RE = /^(?:dotnet|java|go|rust|python|cpp|node|ts)-/i;
const SESSION_LOGS_REL = path.join('.agents', 'cache', 'session-logs');
const LINKED_EVENT_TYPES = new Set(['correction', 'failure', 'refusal']);

/**
 * 判定单个技能所属层级（显式合法 tier > 内置 core > 内置 stack / 技术栈前缀 > on-demand）。
 */
export function classifySkillTier({ name = '', tier = null, targetRel = '' } = {}) {
  const normTier = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
  if (normTier === 'core' || normTier === 'on-demand' || normTier === 'stack') {
    return normTier;
  }
  const skillName = String(name || path.basename(path.dirname(targetRel || ''))).trim().toLowerCase();
  if (CORE_SKILLS.has(skillName)) return 'core';
  if (STACK_SKILLS.has(skillName) || STACK_PREFIX_RE.test(skillName)) return 'stack';
  return 'on-demand';
}

/**
 * 按 core / on-demand / stack 三层分组并按名称升序排列。
 */
export function groupSkillsByTier(skills = []) {
  const groups = {
    core: [],
    'on-demand': [],
    stack: [],
  };
  for (const s of skills) {
    const tier = classifySkillTier(s);
    groups[tier].push({ ...s, tier });
  }
  for (const tier of SKILL_TIERS) {
    groups[tier].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  }
  return groups;
}

/**
 * 将技能描述归一化为单行并按 maxChars 截断（供 on-demand / stack 紧凑索引使用）。
 */
export function truncateSkillDesc(desc, maxChars = COMPACT_DESC_MAX) {
  const clean = String(desc || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const limit = Math.max(8, Number(maxChars) || COMPACT_DESC_MAX);
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * 渲染分层技能索引文本：core 保留完整描述，on-demand / stack 输出紧凑一行指针。
 */
export function formatTieredSkillsIndex(skills = [], t = (k) => k) {
  if (!Array.isArray(skills) || skills.length === 0) {
    return `- ${t('host.skillsIndexEmpty')}`;
  }

  const groups = groupSkillsByTier(skills);
  const tierHeaders = {
    core: t('host.skillsTierCore'),
    'on-demand': t('host.skillsTierOnDemand'),
    stack: t('host.skillsTierStack'),
  };

  const blocks = [];
  for (const tier of SKILL_TIERS) {
    const items = groups[tier];
    if (!items.length) continue;
    const lines = [tierHeaders[tier]];
    for (const s of items) {
      if (tier === 'core') {
        lines.push(t('host.skillsIndexLine', {
          name: s.name,
          description: s.description,
          path: s.targetRel,
        }));
      } else {
        lines.push(t('host.skillsIndexCompactLine', {
          name: s.name,
          description: truncateSkillDesc(s.description, COMPACT_DESC_MAX),
          path: s.targetRel,
        }));
      }
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 与引擎脚本 local-date.mjs 的 localMonthOf 同值（月键口径见 BACKLOG #60）；两份实现靠测试钉同值。
function localMonthOf(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function readRecentSessionEvents(rootAbs, days) {
  const logDir = path.join(rootAbs, SESSION_LOGS_REL);
  if (!fs.existsSync(logDir)) return [];
  const cutoffMs = Date.now() - Math.max(1, Number(days) || 90) * 86_400_000;
  const events = [];
  let entries = [];
  try {
    entries = fs.readdirSync(logDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
    try {
      const lines = fs.readFileSync(path.join(logDir, ent.name), 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (!row || typeof row !== 'object') continue;
          if (row.ts) {
            const ms = Date.parse(row.ts);
            if (!Number.isNaN(ms) && ms < cutoffMs) continue;
          }
          events.push(row);
        } catch {
          // 跳过损坏行
        }
      }
    } catch {
      // 跳过不可读日志
    }
  }
  return events;
}

/**
 * 只读盘点目标项目下所有技能的分层分布、描述/正文体积与退火候选。
 */
export function auditSkills(target = process.cwd(), { days = 90, minMonths = 3 } = {}) {
  const rootAbs = path.resolve(target || process.cwd());
  const skillsDir = path.join(rootAbs, SKILLS_REL);
  const parsedSkills = [];

  if (fs.existsSync(skillsDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const skillFile = path.join(skillsDir, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      let raw = '';
      try {
        raw = fs.readFileSync(skillFile, 'utf8');
      } catch {
        continue;
      }
      const fm = parseFrontmatter(raw);
      const { body } = splitFrontmatter(raw);
      const name = String(fm.name || ent.name).trim();
      const description = String(fm.description || '').trim();
      const tier = classifySkillTier({ name, tier: fm.tier, targetRel: `${SKILLS_REL}/${ent.name}/SKILL.md` });
      const bodyLinesList = body.split(/\r?\n/);
      let start = 0;
      let end = bodyLinesList.length;
      while (start < end && !bodyLinesList[start].trim()) start += 1;
      while (end > start && !bodyLinesList[end - 1].trim()) end -= 1;
      const bodyLines = end - start;
      parsedSkills.push({
        name,
        tier,
        descriptionChars: description.length,
        bodyLines,
        bytes: Buffer.byteLength(raw, 'utf8'),
        path: `${SKILLS_REL}/${ent.name}/SKILL.md`,
        mentions: 0,
        linkedFailures: 0,
      });
    }
  }

  parsedSkills.sort((a, b) => a.name.localeCompare(b.name));

  const events = readRecentSessionEvents(rootAbs, days);
  const dataMonthsSet = new Set();
  for (const row of events) {
    if (typeof row.ts === 'string' && /^\d{4}-\d{2}/.test(row.ts)) {
      dataMonthsSet.add(localMonthOf(row.ts));
    }
    const text = [row.text, row.ref, row.tag].filter(Boolean).join(' ');
    for (const skill of parsedSkills) {
      const re = new RegExp(`(^|[^a-z0-9-])${escapeRegex(skill.name)}($|[^a-z0-9-])`, 'i');
      if (re.test(text)) {
        skill.mentions += 1;
        if (LINKED_EVENT_TYPES.has(row.type)) {
          skill.linkedFailures += 1;
        }
      }
    }
  }

  const tierCounts = { core: 0, 'on-demand': 0, stack: 0 };
  let totalDescriptionChars = 0;
  let totalBodyLines = 0;
  for (const skill of parsedSkills) {
    tierCounts[skill.tier] += 1;
    totalDescriptionChars += skill.descriptionChars;
    totalBodyLines += skill.bodyLines;
  }

  const minMonthsNum = Math.max(1, Number(minMonths) || 3);
  const sufficient = dataMonthsSet.size >= minMonthsNum;
  const retireCandidates = sufficient
    ? parsedSkills
      .filter((s) => s.tier !== 'core' && s.mentions === 0)
      .map((s) => ({ name: s.name, tier: s.tier, reason: `0 mentions over ${days}d (>=${minMonthsNum} months data)` }))
    : [];

  const slimCandidates = parsedSkills
    .filter((s) => s.descriptionChars > SLIM_DESC_THRESHOLD || s.bodyLines > SLIM_BODY_LINES_THRESHOLD)
    .map((s) => ({
      name: s.name,
      tier: s.tier,
      descriptionChars: s.descriptionChars,
      bodyLines: s.bodyLines,
    }));

  const linkedFailures = parsedSkills
    .filter((s) => s.linkedFailures > 0)
    .map((s) => ({ name: s.name, tier: s.tier, count: s.linkedFailures }));

  return {
    ok: true,
    totalSkills: parsedSkills.length,
    tierCounts,
    totalDescriptionChars,
    totalBodyLines,
    telemetry: {
      days: Math.max(1, Number(days) || 90),
      minMonths: minMonthsNum,
      dataMonths: dataMonthsSet.size,
      sufficient,
      eventCount: events.length,
    },
    retireCandidates,
    slimCandidates,
    linkedFailures,
    skills: parsedSkills,
  };
}
