import crypto from 'node:crypto';
import path from 'node:path';
import { isObject } from '../kernel/is-object.mjs';
import { scrubSecrets } from './ticket-router.mjs';

function decodeBasicHtmlEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripHtmlToText(html) {
  const withNewlines = String(html || '')
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\/\s*(?:p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');
  return decodeBasicHtmlEntities(withNewlines)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 将标题规范化为纯英文小写 kebab-case（纯中文等无 ASCII 词时回退为稳定短哈希）。
 */
export function slugifyTopic(title) {
  const raw = String(title || '').trim();
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  if (ascii && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(ascii)) {
    return ascii;
  }
  const hash = crypto.createHash('sha256').update(raw || 'requirement').digest('hex').slice(0, 8);
  return `req-${hash}`;
}

function inferRiskLevel(text) {
  const lower = String(text || '').toLowerCase();
  if (/(schema|migration|auth|oauth|jwt|rbac|middleware|session|security|迁移|认证|权限|中间件|鉴权)/.test(lower)) {
    return 'L3';
  }
  if (/(api|contract|breaking|protocol|spec|interface|webhook|契约|接口语义|协议)/.test(lower)) {
    return 'L2';
  }
  return 'L1';
}

function extractChecklistAndBullets(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const criteria = [];
  let inCriteriaSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^#{1,6}\s+/.test(line)) {
      inCriteriaSection = /(acceptance\s+criteria|criteria|验收标准|完成标准)/i.test(line);
      continue;
    }
    const taskMatch = line.match(/^[-*]\s+\[[ xX]\]\s+(.+)$/);
    if (taskMatch) {
      criteria.push(taskMatch[1].trim());
      continue;
    }
    if (inCriteriaSection) {
      const bulletMatch = line.match(/^(?:[-*]|\d+\.)\s+(.+)$/);
      if (bulletMatch) {
        criteria.push(bulletMatch[1].trim());
      }
    }
  }
  return [...new Set(criteria.map((c) => scrubSecrets(c)).filter(Boolean))];
}

function parseJsonSource(parsed, fileName) {
  if (!isObject(parsed)) {
    const err = new Error('Requirement JSON source must be a JSON object');
    err.code = 'INVALID_JSON';
    throw err;
  }

  // 1. Azure DevOps Work Item
  if (isObject(parsed.fields)) {
    const f = parsed.fields;
    const title = scrubSecrets(String(f['System.Title'] || path.basename(fileName || 'work-item', path.extname(fileName || ''))).trim());
    const descText = stripHtmlToText(f['System.Description'] || '');
    const acHtmlText = stripHtmlToText(f['Microsoft.VSTS.Common.AcceptanceCriteria'] || '');
    const acBullets = acHtmlText
      .split('\n')
      .map((l) => l.replace(/^[-*]\s+/, '').trim())
      .filter(Boolean);
    const acFromDesc = extractChecklistAndBullets(descText);
    const acceptanceCriteria = [...new Set([...acBullets, ...acFromDesc])];
    const tagsRaw = typeof f['System.Tags'] === 'string' ? f['System.Tags'] : '';
    const labels = tagsRaw.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    const sourceUrl = parsed._links?.html?.href || parsed.url || null;
    const summary = scrubSecrets(descText || title).slice(0, 1200);
    return {
      sourceFormat: 'azure-devops',
      sourceId: parsed.id != null ? String(parsed.id) : null,
      sourceUrl: sourceUrl ? String(sourceUrl) : null,
      title,
      topic: slugifyTopic(title),
      summary,
      acceptanceCriteria,
      labels,
      suggestedLevel: inferRiskLevel(`${title}\n${summary}\n${labels.join(' ')}`),
    };
  }

  // 2. GitHub Issue / Generic JSON
  const isGithub = Object.prototype.hasOwnProperty.call(parsed, 'html_url')
    || Object.prototype.hasOwnProperty.call(parsed, 'number')
    || Array.isArray(parsed.labels);
  const title = scrubSecrets(String(parsed.title || path.basename(fileName || 'issue', path.extname(fileName || ''))).trim());
  const rawBody = String(parsed.body || parsed.description || parsed.summary || '').trim();
  const body = scrubSecrets(rawBody);
  const explicitAc = Array.isArray(parsed.acceptanceCriteria || parsed.criteria)
    ? (parsed.acceptanceCriteria || parsed.criteria).map((c) => scrubSecrets(String(c || '').trim())).filter(Boolean)
    : [];
  const extractedAc = extractChecklistAndBullets(body);
  const acceptanceCriteria = [...new Set([...explicitAc, ...extractedAc])];
  const labels = Array.isArray(parsed.labels)
    ? parsed.labels.map((l) => (isObject(l) ? String(l.name || '') : String(l || ''))).map((s) => s.trim()).filter(Boolean)
    : [];
  const sourceId = parsed.number != null
    ? String(parsed.number)
    : (parsed.id != null ? String(parsed.id) : null);
  const sourceUrl = parsed.html_url || parsed.sourceUrl || parsed.url || null;
  const explicitLevel = typeof parsed.level === 'string' && /^L[0-3]$/i.test(parsed.level.trim())
    ? parsed.level.trim().toUpperCase()
    : null;
  const explicitTopic = typeof parsed.topic === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(parsed.topic.trim())
    ? parsed.topic.trim()
    : null;

  return {
    sourceFormat: isGithub ? 'github-issue' : 'json',
    sourceId,
    sourceUrl: sourceUrl ? String(sourceUrl) : null,
    title,
    topic: explicitTopic || slugifyTopic(title),
    summary: (body || title).slice(0, 1200),
    acceptanceCriteria,
    labels,
    suggestedLevel: explicitLevel || inferRiskLevel(`${title}\n${body}\n${labels.join(' ')}`),
    ...(typeof parsed.module === 'string' && parsed.module.trim() ? { suggestedModule: parsed.module.trim() } : {}),
  };
}

function parseMarkdownSource(rawText, fileName) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
  const lines = normalized.split('\n');
  let title = '';
  const proseLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!title) {
      const h1 = trimmed.match(/^#\s+(.+)$/);
      if (h1) {
        title = h1[1].trim();
        continue;
      }
    }
    if (!/^#{1,6}\s+/.test(trimmed) && !/^[-*]\s+\[[ xX]\]\s+/.test(trimmed)) {
      if (trimmed) proseLines.push(trimmed);
    }
  }

  if (!title) {
    title = path.basename(fileName || 'imported-requirement', path.extname(fileName || '')) || 'imported-requirement';
  }
  const cleanTitle = scrubSecrets(title);
  const acceptanceCriteria = extractChecklistAndBullets(normalized);
  const summary = scrubSecrets(proseLines.join('\n') || cleanTitle).slice(0, 1200);

  return {
    sourceFormat: 'markdown',
    sourceId: null,
    sourceUrl: null,
    title: cleanTitle,
    topic: slugifyTopic(cleanTitle),
    summary,
    acceptanceCriteria,
    labels: [],
    suggestedLevel: inferRiskLevel(`${cleanTitle}\n${summary}`),
  };
}

/**
 * 解析上游需求源（Markdown PRD / GitHub Issue JSON / Azure DevOps Work Item JSON）。
 */
export function parseRequirementSource(rawText, { fileName = '', format = 'auto' } = {}) {
  const text = String(rawText || '').trim();
  const fmt = String(format || 'auto').toLowerCase();
  if (fmt === 'json' || (fmt === 'auto' && (text.startsWith('{') || String(fileName).toLowerCase().endsWith('.json')))) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      const err = new Error(`Invalid requirement JSON source: ${cause.message}`);
      err.code = 'INVALID_JSON';
      err.cause = cause;
      throw err;
    }
    return parseJsonSource(parsed, fileName);
  }
  return parseMarkdownSource(text, fileName);
}

function yamlStr(val) {
  return JSON.stringify(String(val ?? ''));
}

/**
 * 将解析后的上游需求渲染为标准 workflow/intents 或 workflow/plans 文档。
 */
export function renderImportedWorkflowDoc({
  parsed,
  type = 'plan',
  level = 'L1',
  moduleName = 'pipeline',
  topic,
  date,
  lang = 'zh-CN',
} = {}) {
  const isEn = lang === 'en';
  const docDate = date || new Date().toISOString().slice(0, 10);
  const finalTopic = topic || parsed.topic;
  const acLines = (parsed.acceptanceCriteria && parsed.acceptanceCriteria.length > 0
    ? parsed.acceptanceCriteria
    : [isEn ? 'All acceptance tests pass without regression' : '所有验收测试通过且无回归'])
    .map((item) => `- [ ] ${item}`);

  const fm = [
    '---',
    `type: ${type}`,
    `topic: ${finalTopic}`,
    `level: ${level}`,
    `module: ${moduleName}`,
    'status: draft',
    `created: ${docDate}`,
    `source_format: ${parsed.sourceFormat}`,
    ...(parsed.sourceId ? [`source_id: ${yamlStr(parsed.sourceId)}`] : []),
    ...(parsed.sourceUrl ? [`source_url: ${yamlStr(parsed.sourceUrl)}`] : []),
    '---',
  ];

  const sections = [
    ...fm,
    '',
    `# ${parsed.title}`,
    '',
    isEn ? '## Background & Goal' : '## 背景与目标',
    '',
    parsed.summary || parsed.title,
    '',
    isEn ? '## Acceptance Criteria' : '## 验收标准',
    '',
    ...acLines,
  ];

  if (type === 'plan') {
    sections.push(
      '',
      isEn ? '## Implementation Scope' : '## 改动方案',
      '',
      isEn ? '- TBD (confirm affected files before editing)' : '- 待补充（确认改动文件清单后再开工）',
      '',
      isEn ? '## Verification' : '## 验证口径',
      '',
      isEn ? '- [ ] Run `flow-kit run verify.mjs --scope`' : '- [ ] 运行 `flow-kit run verify.mjs --scope`',
    );
  } else {
    sections.push(
      '',
      isEn ? '## Non-Goals & Constraints' : '## 非目标与约束',
      '',
      isEn ? '- Clarify explicit boundaries before moving to Design/Spec' : '- 进入 Design/Spec 前先确认边界与非目标',
    );
  }

  return `${sections.join('\n')}\n`;
}
